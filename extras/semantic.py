"""Disposable, content-addressed retrieval index. Never rewrite the memory documents."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import math
import os
import struct
import threading
import time

import httpx

import discretion
import memory
import memory_core as core
import store


MODEL = 'gemini-embedding-2'
DIM = 768
VECTOR = struct.Struct(f'<{DIM}f')
DOCUMENT = 'title: none | text: '
QUERY = 'task: search result | query: '
SCHEMA = '''
CREATE TABLE IF NOT EXISTS memory_embeddings(
    id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, model TEXT NOT NULL,
    dimensions INTEGER NOT NULL, vector BLOB CHECK(length(vector)=4*dimensions),
    attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT(unixepoch()), embedded_at INTEGER);
CREATE TABLE IF NOT EXISTS memory_index(
    doc TEXT NOT NULL, section TEXT NOT NULL, ident TEXT NOT NULL, part TEXT NOT NULL,
    fingerprint TEXT NOT NULL REFERENCES memory_embeddings(fingerprint),
    PRIMARY KEY(doc,section,ident,part)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS by_embedding ON memory_index(fingerprint);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(terms);
CREATE TRIGGER IF NOT EXISTS drop_terms AFTER DELETE ON memory_embeddings BEGIN
    DELETE FROM memory_fts WHERE rowid=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS drop_forgotten AFTER INSERT ON forgotten BEGIN
    DELETE FROM memory_index WHERE ident=NEW.ident AND section='entries';
    DELETE FROM memory_embeddings WHERE NOT EXISTS (
        SELECT 1 FROM memory_index WHERE fingerprint=memory_embeddings.fingerprint);
END;
'''


def fingerprint(text, namespace='memory'):
    return core.digest([MODEL, DIM, DOCUMENT, namespace, text.strip()])


def allowed(row):
    if 'privacy' not in row:
        return True
    policy = discretion.policy(row)
    return policy['use'] != 'silent' and bool(policy['audience']) and policy['level'] < 3


def provenance(row):
    if row.get('seen'):
        return all(store.source_key(source) != '?' or source == 'play:main' for source in row['seen'])
    source = row.get('source')
    return (store.source_key(source) != '?' or source == 'play:main'
            or (source == 'consolidate' and row.get('kind') == 'theme'))


def parts(doc, section, row):
    if doc in ('memory.json', 'memory-archive.json'):
        if section in ('entries', 'episodes') and provenance(row):
            yield '', row.get('text')
    elif doc == 'people.json' and section == 'people':
        for item in row.get('items', []):
            if item.get('id') and allowed(item) and item.get('seen') and provenance(item):
                yield item['id'], item.get('text')
        if row.get('mine'):
            yield 'mine', row['mine']
    elif doc == 'life.json':
        if section == 'diaries':
            yield '', row.get('text')
        elif section == 'plans':
            yield '', '\n'.join(item for item in row.get('items', []) if isinstance(item, str))
        elif section == 'threads':
            yield '', '\n'.join(str(row.get(field) or '') for field in ('title', 'next', 'best'))
    elif doc == 'milestones.json':
        if section in ('items', 'artworks'):
            fields = ('title', 'text') if section == 'items' else ('caption', 'prompt')
            yield '', '\n'.join(str(row.get(field) or '') for field in fields)
    elif doc == 'self-profile.json' and section == 'items':
        yield '', row.get('text')
    elif doc == 'figures.json' and section == 'figures':
        yield '', '\n'.join([row.get('name', ''), *[value for value in row.get('sections', {}).values()
                                                   if isinstance(value, str)]])
    elif doc == 'voice-samples.json' and section == 'samples':
        yield '', '\n'.join(line for line in row.get('lines', []) if isinstance(line, str))


def revision(conn):
    return (conn.execute("SELECT max(sequence) FROM revisions WHERE doc NOT IN ('digest.json','relay.json')").fetchone()[0],
            conn.execute('SELECT count(*) FROM forgotten').fetchone()[0])


def manifest(conn):
    denied = {ident for ident, in conn.execute('SELECT ident FROM forgotten')}
    rows = [(doc, section, ident, json.loads(payload)) for doc, section, ident, payload in conn.execute(
        """SELECT doc,section,ident,payload FROM records WHERE doc IN
        ('memory.json','memory-archive.json','people.json','self-profile.json','milestones.json',
         'life.json','figures.json','voice-samples.json')""")]
    for doc, section, ident, row in rows:
        if section == 'entries' and (not allowed(row) or row.get('archiveReason') == 'forgot'):
            denied.add(ident)
    links, texts = {}, {}
    for doc, section, ident, row in rows:
        if not isinstance(row, dict) or not allowed(row) or ident in denied:
            continue
        if denied.intersection(str(ref) for field in ('from', 'members') for ref in row.get(field) or []):
            continue
        if doc == 'people.json' and section == 'people':
            row['items'] = [item for item in row.get('items', []) if not denied.intersection(item.get('from') or [])]
        for part, raw in parts(doc, section, row):
            if not isinstance(raw, str) or not raw.strip() or store.secret_reason(raw):
                continue
            text = raw.strip()
            digest = fingerprint(text, 'voice' if doc == 'voice-samples.json' else 'memory')
            links[doc, section, ident, part] = digest
            texts[digest] = text
    return links, texts


def synchronize(conn, links, texts):
    old = {tuple(row[:4]): row[4] for row in conn.execute('SELECT * FROM memory_index')}
    hashes = {digest for digest, in conn.execute('SELECT fingerprint FROM memory_embeddings')}
    for digest in texts.keys() - hashes:
        result = conn.execute('INSERT INTO memory_embeddings(fingerprint,model,dimensions) VALUES(?,?,?)',
                              (digest, MODEL, DIM))
        terms = ' '.join(sorted(memory.tokens(texts[digest])))
        conn.execute('INSERT INTO memory_fts(rowid,terms) VALUES(?,?)', (result.lastrowid, terms))
    conn.executemany('DELETE FROM memory_index WHERE doc=? AND section=? AND ident=? AND part=?', old.keys() - links.keys())
    conn.executemany('INSERT OR REPLACE INTO memory_index VALUES(?,?,?,?,?)',
                     ((*key, digest) for key, digest in links.items() if old.get(key) != digest))
    conn.executemany('DELETE FROM memory_embeddings WHERE fingerprint=?', ((digest,) for digest in hashes - texts.keys()))


def embed(client, prompt):
    response = client.post('https://api.aiohub.org/v1/embeddings',
                           headers={'Authorization': 'Bearer ' + os.environ['AIOHUB_API_KEY']},
                           json={'model': MODEL, 'dimensions': DIM, 'input': prompt})
    response.raise_for_status()
    data = response.json()['data']
    values = data[0]['embedding']
    norm = math.hypot(*values)
    if len(data) != 1 or len(values) != DIM or not math.isfinite(norm) or not norm:
        raise ValueError('Invalid embedding')
    return VECTOR.pack(*(value / norm for value in values))


def attempt(client, text):
    try:
        return embed(client, DOCUMENT + text), None
    except httpx.HTTPStatusError as error:
        return None, error.response.status_code
    except Exception as error:
        return None, type(error).__name__


def sync(conn, client, workers=3, verbose=False, background=False):
    conn.executescript(SCHEMA)
    errors = Counter()
    completed = 0
    failed_batches = 0
    with ThreadPoolExecutor(max_workers=workers) as pool:
        while True:
            with conn:
                conn.execute('BEGIN')
                stamp = revision(conn)
                links, texts = manifest(conn)
            with conn:
                conn.execute('BEGIN IMMEDIATE')
                if stamp != revision(conn):
                    continue
                synchronize(conn, links, texts)
                pending = [digest for digest, in conn.execute('''SELECT fingerprint FROM memory_embeddings
                    WHERE vector IS NULL AND retry_at<=unixepoch() ORDER BY attempts,id''')]
            if verbose:
                print('eligible', len(links), 'unique', len(texts), 'due', len(pending), flush=True)
            for offset in range(0, len(pending), workers):
                if background and mode() == 'off':
                    return None
                if revision(conn) != stamp:
                    break
                batch = pending[offset:offset + workers]
                results = list(pool.map(lambda digest: attempt(client, texts[digest]), batch))
                with conn:
                    conn.execute('BEGIN IMMEDIATE')
                    for digest, (vector, error) in zip(batch, results):
                        if error is None:
                            conn.execute('''UPDATE memory_embeddings SET vector=?, embedded_at=unixepoch(),
                                attempts=0,retry_at=0 WHERE fingerprint=?''', (vector, digest))
                            completed += 1
                        else:
                            errors[error] += 1
                            conn.execute('''UPDATE memory_embeddings SET attempts=attempts+1,
                                retry_at=unixepoch()+min(3600,30*(1<<min(attempts,7))) WHERE fingerprint=?''', (digest,))
                failed_batches = failed_batches + 1 if all(error for vector, error in results) else 0
                if verbose and (offset % (workers * 25) == 0 or failed_batches):
                    print('completed', completed, 'errors', dict(errors), flush=True)
                if errors[401] or errors[403]:
                    raise RuntimeError('Embedding service authorization failed')
                if failed_batches >= 3 or errors[429]:
                    return None
                if failed_batches:
                    time.sleep(2 ** failed_batches)
            else:
                if revision(conn) == stamp:
                    return stamp


def report(conn, check=False):
    conn.execute('BEGIN')
    links, texts = manifest(conn)
    result = {'eligible': len(links), 'unique': len(texts), 'groups': dict(Counter(
        f'{doc}/{section}' for doc, section, ident, part in links))}
    if check:
        indexed = {tuple(row[:4]): row[4] for row in conn.execute('SELECT * FROM memory_index')}
        if indexed != links:
            raise ValueError('Index manifest out of date')
        checked = set()
        if conn.execute('SELECT count(*) FROM memory_fts').fetchone()[0] != len(texts):
            raise ValueError('Full text index out of date')
        for digest, model, dimensions, vector, terms in conn.execute('''SELECT fingerprint,model,dimensions,vector,terms
                FROM memory_embeddings LEFT JOIN memory_fts ON memory_fts.rowid=memory_embeddings.id'''):
            if (digest not in texts or model != MODEL or dimensions != DIM
                    or terms != ' '.join(sorted(memory.tokens(texts[digest])))):
                raise ValueError('Index mismatch')
            if vector is not None:
                if not math.isclose(math.hypot(*VECTOR.unpack(vector)), 1, abs_tol=1e-5):
                    raise ValueError('Invalid vector')
                checked.add(digest)
        result.update(ready=len(checked), missing=len(texts) - len(checked))
    conn.rollback()
    return result


def mode():
    if store.LOCK.enabled:
        try:
            setting = store.load_json(store.state_path('.semantic-v1.json'), {}).get('mode')
            if setting in ('shadow', 'on'):
                return setting
        except (OSError, ValueError, AttributeError):
            pass
    return 'off'


def maintain():
    stamp = None
    while True:
        try:
            if mode() != 'off' and os.environ.get('AIOHUB_API_KEY'):
                with closing(core.connect(store.LOCK.database)) as conn:
                    if stamp != revision(conn) or conn.execute('''SELECT 1 FROM memory_embeddings
                            WHERE vector IS NULL AND retry_at<=unixepoch() LIMIT 1''').fetchone():
                        with httpx.Client(timeout=12) as client:
                            stamp = sync(conn, client, background=True)
                        if stamp is None:
                            time.sleep(60)
        except Exception as error:
            print('[semantic] sync deferred:', type(error).__name__, flush=True)
            stamp = None
            time.sleep(60)
        time.sleep(20)


def start():
    if store.LOCK.enabled:
        threading.Thread(target=maintain, daemon=True, name='memory-index').start()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('plan', 'build', 'check', 'shadow', 'on', 'off'))
    args = parser.parse_args()
    flag = store.state_path('.semantic-v1.json')
    if args.action == 'off':
        store.save_json(flag, {'mode': 'off'})
        return
    with closing(core.connect(store.LOCK.database)) as conn:
        if args.action == 'build':
            if not os.environ.get('AIOHUB_API_KEY'):
                raise SystemExit('AIOHub not configured')
            with httpx.Client(timeout=12) as client:
                for cycle in range(10):
                    stamp = sync(conn, client, verbose=True)
                    missing = conn.execute('SELECT count(*) FROM memory_embeddings WHERE vector IS NULL').fetchone()[0]
                    if not missing and stamp == revision(conn):
                        break
                    print('waiting to resume, outstanding', missing, flush=True)
                    time.sleep(min(120, 30 * (cycle + 1)))
        result = report(conn, args.action != 'plan')
        print(json.dumps({**result, 'mode': mode()}))
        if result.get('missing'):
            raise SystemExit(1)
        if args.action in ('shadow', 'on'):
            if not os.environ.get('AIOHUB_API_KEY'):
                raise SystemExit('AIOHub not configured')
            store.save_json(flag, {'mode': args.action})
            print('mode', mode())


if __name__ == '__main__':
    main()
