"""Ordered, versioned records for extras. The legacy shape is the import/export contract."""

import hashlib
import json
import os
from pathlib import Path
import sqlite3
import threading
from contextlib import closing, contextmanager


DIRECTORY = 'memory-core'
MARKER = '.memory-sqlite-v1'
FILES = frozenset(name + '.json' for name in (
    'memory', 'memory-archive', 'people', 'life', 'milestones', 'figures', 'self-profile',
    'feedback', 'voice-samples', 'bili-watched', 'digest', 'consolidate', 'themes-night', 'relay'))
HISTORY = ('memory-cold', 'memory-versions')
SCHEMA = '''
PRAGMA user_version=1;
CREATE TABLE documents(name TEXT PRIMARY KEY NOT NULL, layout TEXT NOT NULL, digest TEXT NOT NULL,
                       generation INTEGER NOT NULL DEFAULT 1);
CREATE TABLE imports(name TEXT PRIMARY KEY REFERENCES documents, sha256 TEXT NOT NULL);
CREATE TABLE records(
    doc TEXT NOT NULL REFERENCES documents, section TEXT NOT NULL, ident TEXT NOT NULL,
    position INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
    PRIMARY KEY(doc,section,ident)
) WITHOUT ROWID;
CREATE INDEX ordered ON records(doc,section,position);
CREATE TABLE revisions(
    sequence INTEGER PRIMARY KEY, doc TEXT NOT NULL REFERENCES documents,
    section TEXT NOT NULL, ident TEXT NOT NULL, generation INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL DEFAULT(unixepoch()), payload TEXT,
    UNIQUE(doc,section,ident,generation)
);
CREATE TABLE forgotten(ident TEXT PRIMARY KEY NOT NULL, recorded_at INTEGER NOT NULL DEFAULT(unixepoch()));
CREATE TRIGGER added AFTER INSERT ON records BEGIN
    INSERT INTO revisions(doc,section,ident,generation,payload)
    SELECT NEW.doc,NEW.section,NEW.ident,generation,NEW.payload FROM documents WHERE name=NEW.doc;
END;
CREATE TRIGGER changed AFTER UPDATE OF payload ON records WHEN OLD.payload<>NEW.payload BEGIN
    INSERT INTO revisions(doc,section,ident,generation,payload)
    SELECT NEW.doc,NEW.section,NEW.ident,generation,NEW.payload FROM documents WHERE name=NEW.doc;
END;
CREATE TRIGGER removed AFTER DELETE ON records BEGIN
    INSERT INTO revisions(doc,section,ident,generation)
    SELECT OLD.doc,OLD.section,OLD.ident,generation FROM documents WHERE name=OLD.doc;
END;
CREATE VIEW facts AS SELECT ident AS id, payload->>'$.subject' AS subject,
    coalesce(payload->>'$.kind','fact') AS kind, payload->>'$.text' AS body,
    payload->>'$.source' AS source, payload->>'$.basis' AS basis, payload->>'$.updated' AS updated,
    payload->'$.privacy' AS privacy, doc, payload FROM records
    WHERE section='entries' AND doc IN ('memory.json','memory-archive.json') AND ident NOT IN (SELECT ident FROM forgotten);
CREATE VIEW evidence AS SELECT facts.id, part.value->>'$.key' AS window,
    part.value->>'$.messageId' AS message, part.value->>'$.speaker' AS speaker,
    part.value->>'$.time' AS stamp FROM facts, json_each(facts.payload,'$.evidence') AS part;
CREATE VIEW cards AS SELECT ident AS subject, item.key AS position, item.value->>'$.sec' AS section,
    item.value AS payload FROM records, json_each(records.payload,'$.items') AS item
    WHERE doc='people.json' AND records.section='people';
CREATE VIEW card_sources AS SELECT subject,position,ref.value AS source_id
    FROM cards,json_each(cards.payload,'$.from') AS ref;
CREATE VIEW missing_sources AS SELECT * FROM card_sources
    WHERE NOT EXISTS(SELECT 1 FROM facts WHERE id=source_id);
CREATE VIEW commitments AS SELECT subject,position,payload FROM cards WHERE section='约定';
CREATE VIEW relationships AS SELECT subject,position,payload FROM cards WHERE section='相处';
CREATE VIEW links AS SELECT facts.id,ref.value AS source_id FROM facts,json_each(facts.payload,'$.from') AS ref
    UNION ALL SELECT facts.id,ref.value FROM facts,json_each(facts.payload,'$.members') AS ref;
'''


def managed(name):
    path = Path(name)
    return name in FILES or (len(path.parts) == 2 and path.parts[0] in HISTORY and path.suffix == '.json')


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def connect(path, create=False):
    mode = 'rwc' if create else 'rw'
    conn = sqlite3.connect(Path(path).absolute().as_uri() + '?mode=' + mode, uri=True, timeout=4,
                           isolation_level=None)
    try:
        conn.execute('PRAGMA foreign_keys=ON')
        conn.execute('PRAGMA synchronous=FULL')
        if create:
            os.chmod(path, 0o600)
            if conn.execute('PRAGMA journal_mode=WAL').fetchone() != ('wal',):
                raise RuntimeError('WAL unavailable')
            conn.executescript(SCHEMA)
        if conn.execute('PRAGMA user_version').fetchone() != (1,):
            raise RuntimeError('Unknown memory schema')
        return conn
    except BaseException:
        conn.close()
        raise


def flatten(name, document):
    layout, rows = {}, []
    sections = {'': document} if name == 'bili-watched.json' else document
    for section, value in sections.items():
        if isinstance(value, dict):
            layout[section] = 'map'
            pairs = value.items()
        elif isinstance(value, list):
            layout[section] = 'list'
            pairs = enumerate(value)
        else:
            layout[section] = 'scalar'
            pairs = [('', value)]
        seen = set()
        for position, (key, item) in enumerate(pairs):
            if layout[section] == 'list':
                ident = item.get('id') if isinstance(item, dict) else None
                if section in ('entries', 'episodes') and (not ident or str(ident) in seen):
                    raise ValueError(f'{name}: duplicate or missing {section} ID')
                key = str(ident) if ident is not None else '#' + digest(item)
                if key in seen:
                    key = f'{key}:{position}'
            seen.add(key)
            rows.append((name, section, key, position, encode(item)))
    return encode(layout), rows


def read(conn, name, default=None):
    info = conn.execute('SELECT layout FROM documents WHERE name=?', (name,)).fetchone()
    if not info:
        return default
    layout = json.loads(info[0])
    result = {key: [] if kind == 'list' else {} for key, kind in layout.items()}
    rows = conn.execute('SELECT section,ident,payload FROM records WHERE doc=? ORDER BY section,position', (name,))
    for section, ident, payload in rows:
        value = json.loads(payload)
        if layout[section] == 'list':
            result[section].append(value)
        elif layout[section] == 'map':
            result[section][ident] = value
        else:
            result[section] = value
    return result[''] if name == 'bili-watched.json' else result


def write(conn, name, document):
    if not conn.in_transaction or not managed(name) or not isinstance(document, dict):
        raise ValueError('Invalid memory write')
    checksum = digest(document)
    prior = conn.execute('SELECT digest FROM documents WHERE name=?', (name,)).fetchone()
    if prior == (checksum,):
        return
    layout, rows = flatten(name, document)
    conn.execute('''INSERT INTO documents(name,layout,digest) VALUES(?,?,?) ON CONFLICT(name)
                    DO UPDATE SET layout=excluded.layout,digest=excluded.digest,generation=generation+1''',
                 (name, layout, checksum))
    old = {(section, ident): (position, payload) for section, ident, position, payload in conn.execute(
        'SELECT section,ident,position,payload FROM records WHERE doc=?', (name,))} if prior else {}
    updates = [row for row in rows if old.pop(row[1:3], None) != row[3:]]
    conn.executemany('DELETE FROM records WHERE doc=? AND section=? AND ident=?',
                     ((name, section, ident) for section, ident in old))
    conn.executemany('''INSERT INTO records VALUES(?,?,?,?,?) ON CONFLICT(doc,section,ident)
                        DO UPDATE SET position=excluded.position,payload=excluded.payload''', updates)
    if name == 'memory-archive.json' or name.startswith('memory-cold/'):
        conn.executemany('INSERT OR IGNORE INTO forgotten(ident) VALUES(?)',
                         [(item['id'],) for item in document['entries'] if item.get('archiveReason') == 'forgot'])
    if name.startswith('memory-versions/') and document.get('reason') == 'forget':
        conn.execute('INSERT OR IGNORE INTO forgotten(ident) VALUES(?)', (document['before']['id'],))


def check_active(conn):
    if conn.execute('''SELECT 1 FROM records WHERE doc='memory.json' AND section='entries' AND
        (ident IN (SELECT ident FROM forgotten) OR EXISTS (SELECT 1 FROM records AS other
        WHERE other.doc='memory-archive.json' AND other.section='entries' AND other.ident=records.ident)) LIMIT 1''').fetchone():
        raise ValueError('Forgotten or archived ID is still active')


class StateLock:
    def __init__(self, root):
        self.root = Path(root).absolute()
        self.directory = self.root / DIRECTORY
        self.database = self.directory / 'memory.db'
        self.enabled = self.directory.exists()
        if (self.root / MARKER).exists() and not self.database.is_file():
            raise RuntimeError('Missing active SQLite memory database')
        self.lock = threading.RLock()
        self.local = threading.local()

    def route(self, path):
        name = os.path.relpath(path, self.root)
        if not managed(name):
            return None
        if not self.enabled and (self.directory.exists() or (self.root / MARKER).exists()):
            raise RuntimeError('Memory backend changed; restart required')
        return name if self.enabled else None

    def __enter__(self):
        self.lock.acquire()
        self.local.depth = getattr(self.local, 'depth', 0) + 1
        return self

    def __exit__(self, error, value, trace):
        self.local.depth -= 1
        try:
            if self.local.depth == 0 and getattr(self.local, 'conn', None) is not None:
                with closing(self.local.conn) as conn:
                    self.local.conn = None
                    if error is None:
                        if conn.total_changes:
                            check_active(conn)
                        conn.commit()
        finally:
            self.lock.release()

    @contextmanager
    def transaction(self):
        with self:
            if getattr(self.local, 'conn', None) is None:
                self.local.conn = connect(self.database)
                self.local.conn.execute('BEGIN IMMEDIATE')
            yield self.local.conn
