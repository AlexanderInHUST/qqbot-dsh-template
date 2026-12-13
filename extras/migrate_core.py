"""Offline, fail-closed import, audit, snapshot and reverse export for extras."""

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile

import memory_core as core


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Duplicate JSON key')
    return result


def sources(root):
    paths = [root / name for name in core.FILES if (root / name).exists()]
    for directory in core.HISTORY:
        paths.extend((root / directory).glob('*.json'))
    for path in sorted(paths):
        if path.is_symlink() or path.parent.is_symlink():
            raise ValueError('Symlinked input')
        raw = path.read_bytes()
        yield str(path.relative_to(root)), hashlib.sha256(raw).hexdigest(), json.loads(raw, object_pairs_hook=unique)


def audit(conn):
    if conn.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or conn.execute('PRAGMA foreign_key_check').fetchone():
        raise ValueError('SQLite integrity failure')
    core.check_active(conn)
    counts = {}
    for name, checksum in conn.execute('SELECT name,digest FROM documents ORDER BY name'):
        if not core.managed(name) or core.digest(core.read(conn, name)) != checksum:
            raise ValueError(f'Invalid document: {name}')
        counts[name] = conn.execute('SELECT count(*) FROM records WHERE doc=?', (name,)).fetchone()[0]
    if 'memory.json' not in counts:
        raise ValueError('Missing memory.json')
    return {'documents': len(counts), 'records': sum(counts.values()),
            'active': counts['memory.json'], 'archive': counts.get('memory-archive.json', 0),
            'forgotten': conn.execute('SELECT count(*) FROM forgotten').fetchone()[0],
            'missing': conn.execute('SELECT count(DISTINCT source_id) FROM missing_sources').fetchone()[0],
            'revisions': conn.execute('SELECT count(*) FROM revisions').fetchone()[0]}


def compare(conn, root):
    imported = dict(conn.execute('SELECT name,sha256 FROM imports'))
    if len(imported) != conn.execute('SELECT count(*) FROM documents').fetchone()[0]:
        raise ValueError('Database has changed since import')
    for name, checksum, document in sources(root):
        if imported.pop(name, None) != checksum or core.encode(core.read(conn, name)) != core.encode(document):
            raise ValueError(f'Source mismatch: {name}')
    if imported:
        raise ValueError('Incomplete input')


def sync_dir(path):
    descriptor = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def migrate(root, destination, require_all=False):
    target = destination / core.DIRECTORY
    if (destination / core.MARKER).exists() and not target.exists():
        raise ValueError('Refusing to rebuild a missing active database from stale JSON')
    if require_all and any(not (root / name).is_file() for name in core.FILES):
        raise ValueError('Incomplete production input')
    if target.exists():
        with closing(core.connect(target / 'memory.db')) as conn:
            conn.execute('BEGIN')
            compare(conn, root)
            return audit(conn)
    with tempfile.TemporaryDirectory(dir=destination, prefix='.import-') as temporary:
        stage = Path(temporary) / 'stage'
        stage.mkdir(mode=0o700)
        with closing(core.connect(stage / 'memory.db', create=True)) as conn:
            conn.execute('BEGIN IMMEDIATE')
            for name, checksum, document in sources(root):
                core.write(conn, name, document)
                conn.execute('INSERT INTO imports VALUES(?,?)', (name, checksum))
            conn.commit()
            report = audit(conn)
            compare(conn, root)
            conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        sync_dir(stage)
        stage.rename(target)
        (destination / core.MARKER).touch(mode=0o600)
        sync_dir(destination)
        return report


def export(conn, destination):
    if destination.exists():
        raise FileExistsError(destination)
    conn.execute('BEGIN')
    report = audit(conn)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        stage = Path(temporary) / 'stage'
        stage.mkdir(mode=0o700)
        for name, checksum in conn.execute('SELECT name,digest FROM documents'):
            path = stage / name
            path.parent.mkdir(mode=0o700, exist_ok=True)
            with path.open('x', encoding='utf-8') as output:
                output.write(core.encode(core.read(conn, name)))
                output.flush()
                os.fsync(output.fileno())
            if core.digest(json.loads(path.read_bytes())) != checksum:
                raise ValueError('Reverse export mismatch')
        stage.rename(destination)
        sync_dir(destination.parent)
    return report


def snapshot(database, destination):
    destination.mkdir(mode=0o700)
    output = destination / 'memory.db'
    with closing(sqlite3.connect(database.absolute().as_uri() + '?mode=ro', uri=True, timeout=4)) as source, \
            closing(sqlite3.connect(output)) as target:
        os.chmod(output, 0o600)
        source.backup(target, pages=256)
    with closing(core.connect(output)) as conn:
        return audit(conn)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['import', 'check', 'export', 'snapshot'])
    parser.add_argument('--root', type=Path, default=Path(os.environ.get('EXTRAS_DATA_DIR', '/data')))
    parser.add_argument('--out', type=Path)
    parser.add_argument('--require-all', action='store_true')
    args = parser.parse_args()
    database = args.root / core.DIRECTORY / 'memory.db'
    if args.action == 'import':
        report = migrate(args.root, args.out or args.root, args.require_all)
    elif args.action == 'check':
        with closing(core.connect(database)) as conn:
            conn.execute('BEGIN')
            report = audit(conn)
    elif not args.out:
        parser.error('--out required')
    elif args.action == 'snapshot':
        report = snapshot(database, args.out)
    else:
        with closing(core.connect(database)) as conn:
            report = export(conn, args.out)
    print(json.dumps(report))


if __name__ == '__main__':
    main()
