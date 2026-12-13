"""Rank eligible candidates for one wake, never use the index as a source of truth."""

from collections import Counter
from contextlib import closing
import json
import operator
import sqlite3
import time

import httpx

import discretion
import memory
import milestones
import people
import semantic
import store


def scope(key, proactive=False):
    settings = store.extras_config().get('memory', {})
    if settings.get('associations') is not True:
        return None
    scopes = settings.get('semanticScopes', [])
    if not isinstance(scopes, list):
        scopes = []
    if key == 'play:main':
        return 'play' if proactive and 'play' in scopes else None
    if not isinstance(key, str) or not store._SOURCE_RE.fullmatch(key):
        return None
    bridge = store.bridge_config()
    kind, number = key.split(':')
    owner = kind == 'private' and 'qq:' + number in store.owner_subjects(bridge)
    if owner and not proactive:
        return 'owner'
    allowed = bridge.get('allow', {}).get('groups' if kind == 'group' else 'private', [])
    if not isinstance(allowed, list) or number not in {str(value) for value in allowed}:
        return None
    channel = 'home' if key in store.home_groups(bridge) else kind
    if not owner and channel not in scopes:
        return None
    if proactive:
        return 'initiate' if 'initiate' in scopes else None
    return channel


class Audience:
    def __init__(self, key, subjects=(), proactive=False):
        self.key = key
        self.proactive = proactive
        self.protected = discretion.enabled()
        self.homes = store.home_groups()
        self.cfg = memory._cfg()
        self.terms = []
        self.outside = store.outside(key, self.homes) or (key.startswith('private:')
                       and 'qq:' + key.split(':')[1] not in self.cfg['_owners'])
        if self.outside:
            self.terms = store.owner_words(aliases=memory._owner_aliases()) + ['爸爸', '妈妈']
        if key.startswith('group:'):
            self.people = {subject for subject in subjects if subject.startswith('qq:')}
        elif key.startswith('private:'):
            self.people = {'qq:' + key.split(':')[1]}
        else:
            self.people = set()

    def permits(self, row):
        if not semantic.allowed(row) or (self.proactive and row.get('told')):
            return False
        if 'privacy' in row or self.protected:
            if not discretion.permits(row, self.key, self.proactive):
                return False
        elif row.get('subject') and not memory._legacy_visible(row, self.key, self.homes, self.terms):
            return False
        if row.get('source') == 'play:main' and row.get('kind') == 'log' and row.get('subject') == 'self':
            return (not row.get('seen') and row.get('archiveReason') in (None, 'backfill-session', 'evicted', 'faded')
                    and not any(term in row['text'] for term in self.terms)
                    and not (self.proactive and row.get('archiveReason')))
        if row.get('archiveReason') or not discretion.permits(row, self.key, self.proactive):
            return False
        if row.get('kind') == 'episode':
            return (not self.proactive and not self.outside and self.key.startswith('private:')
                    and row.get('source') == self.key)
        return (row.get('subject') in {'self', self.key, *self.people}
                and row.get('kind') in (None, 'trait', 'summary', 'log')
                and set(memory.heard_in(row)) == {self.key} and not memory._inbox(row, self.cfg))

    def supplements(self):
        rows = {}
        if self.people and people.enabled():
            cards = people.all_people()
            cfg, now = people._cfg(), time.time()
            for subject in self.people:
                for item in people.current_items(cards.get(subject, {}).get('items') or []):
                    if (not item.get('id') or item.get('sec') not in people.SECTIONS or not semantic.allowed(item)
                            or set(item.get('seen') or []) != {self.key} or not people.alive(item, cfg, now)
                            or not discretion.permits(item, self.key, self.proactive)):
                        continue
                    rows['people.json', subject, item['id']] = {
                        'kind': 'card', 'subject': subject, 'text': item['text'], 'item': item}
        if milestones.enabled():
            with store.LOCK:
                moments = milestones._load()['items']
            for item in moments:
                seen = set(item.get('seen') or [])
                if (not seen or not seen <= {self.key, 'play:main'} or not semantic.allowed(item)
                        or not milestones.shown_in(item, self.key, self.homes, self.terms,
                                                   protected=self.protected, proactive=self.proactive)):
                    continue
                rows['milestones.json', item['id'], ''] = {
                    'kind': 'milestone', 'text': item['title'] + '\n' + item['text'], 'item': item}
        return rows


def permitted(row, key):
    return Audience(key).permits(row)


def ranked(conn, key, query, vector, limit=12, *, subjects=(), proactive=False):
    audience = Audience(key, subjects, proactive)
    words = sorted(memory.tokens(query[-120:]))[:96]
    lexical = []
    if words:
        match = ' OR '.join('"' + word.replace('"', '""') + '"' for word in words)
        lexical = [ident for ident, in conn.execute('SELECT rowid FROM memory_fts WHERE memory_fts MATCH ? ORDER BY rank',
                                                    (match,))]
    candidates, similarities = {}, {}
    for ident, digest, packed, doc, payload in conn.execute('''
            SELECT emb.id,emb.fingerprint,emb.vector,idx.doc,rec.payload FROM memory_index idx
            JOIN records rec USING(doc,section,ident) JOIN memory_embeddings emb USING(fingerprint)
            WHERE idx.doc IN ('memory.json','memory-archive.json') AND idx.section IN ('entries','episodes')
              AND idx.ident NOT IN (SELECT ident FROM forgotten) AND emb.model=? AND emb.dimensions=?
              AND emb.vector IS NOT NULL AND (rec.payload->>'$.source'='play:main'
                OR rec.payload->>'$.source' IN (?,?) OR rec.payload->>'$.seen' IS NOT NULL)''',
            (semantic.MODEL, semantic.DIM, key, 'digest:' + key)):
        row = json.loads(payload)
        if (doc == 'memory-archive.json') != bool(row.get('archiveReason')):
            continue
        if not audience.permits(row) or semantic.fingerprint(row['text']) != digest:
            continue
        candidates[ident] = row
        similarities[ident] = sum(map(operator.mul, vector, semantic.VECTOR.unpack(packed)))
    extra = audience.supplements()
    if extra:
        for doc, subject, part, ident, digest, packed in conn.execute('''
                SELECT idx.doc,idx.ident,idx.part,emb.id,emb.fingerprint,emb.vector FROM memory_index idx
                JOIN memory_embeddings emb USING(fingerprint)
                WHERE ((idx.doc='people.json' AND idx.section='people') OR
                       (idx.doc='milestones.json' AND idx.section='items'))
                  AND emb.model=? AND emb.dimensions=? AND emb.vector IS NOT NULL''', (semantic.MODEL, semantic.DIM)):
            row = extra.get((doc, subject, part))
            if not row or ident in candidates or semantic.fingerprint(row['text']) != digest:
                continue
            candidates[ident] = row
            similarities[ident] = sum(map(operator.mul, vector, semantic.VECTOR.unpack(packed)))
    dense = sorted(similarities, key=similarities.get, reverse=True)
    sparse = [ident for ident in lexical if ident in candidates]
    scores = Counter()
    for ranking in (dense, sparse):
        for position, ident in enumerate(ranking[:limit * 2], start=1):
            scores[ident] += 1 / (20 + position)
    return [candidates[ident] for ident, score in scores.most_common(limit)]


def query_for(key, incoming, proactive=False):
    if not incoming.strip() or store.secret_reason(incoming) or not scope(key, proactive):
        return None
    return incoming[-600:]


def embed_query(query):
    with httpx.Client(timeout=1.5) as client:
        return semantic.embed(client, semantic.QUERY + query)


def search(key, incoming, packed=None, *, subjects=(), proactive=False):
    query = query_for(key, incoming, proactive)
    if not query:
        return []
    vector = semantic.VECTOR.unpack(packed if packed is not None else embed_query(query))
    uri = store.LOCK.database.absolute().as_uri() + '?mode=ro'
    with closing(sqlite3.connect(uri, uri=True, timeout=0.25)) as conn:
        conn.execute('BEGIN')
        return ranked(conn, key, query, vector, subjects=subjects, proactive=proactive)
