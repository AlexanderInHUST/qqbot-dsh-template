import concurrent.futures
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest import mock

import digest
import memory
import memory_core as core
import migrate_core as migration
import people
import store


class StorageTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = self.root / 'memory.json'
        self.source.write_text('{"entries":[],"episodes":[],"extra":{"v":true}}')
        self.original = migration.migrate(self.root, self.root)
        self.database = self.root / core.DIRECTORY / 'memory.db'
        for target, value in [('store.DATA_DIR', str(self.root)), ('store.EXTRAS_CONFIG', str(self.root / 'cfg')),
                              ('store.BRIDGE_CONFIG', str(self.root / 'bridge')), ('memory.PATH', str(self.source)),
                              ('memory.ARCHIVE_PATH', str(self.root / 'memory-archive.json')),
                              ('people.PATH', str(self.root / 'people.json')),
                              ('digest.PATH', str(self.root / 'digest.json')), ('store.LOCK.root', self.root),
                              ('store.LOCK.database', self.database), ('store.LOCK.enabled', True)]:
            patcher = mock.patch(target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_idempotent_and_refuses_stale_import(self):
        self.assertEqual(self.original, migration.migrate(self.root, self.root))
        memory.note('self', '有新消息')
        with self.assertRaises(ValueError):
            migration.migrate(self.root, self.root)
        self.assertEqual(len(memory._load()['entries']), 1)
        self.assertFalse(json.loads(self.source.read_text())['entries'])

    def test_rejects_broken_source_without_activation(self):
        for value in ('{"entries":[],"entries":[]}', '{', '{"entries":[{"id":"a"},{"id":"a"}]}'):
            with tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                (root / 'memory.json').write_text(value)
                with self.assertRaises(ValueError):
                    migration.migrate(root, root)
                self.assertFalse((root / core.DIRECTORY).exists())

    def test_archive_is_atomic_on_failure(self):
        ident = memory.note('self', '试着画鲸鱼')['added']
        original = memory.save_json

        def failing(path, data):
            if path == memory.PATH:
                raise OSError('disk full')
            original(path, data)

        with mock.patch('memory.save_json', failing), self.assertRaises(OSError):
            memory.forget(ident)
        self.assertTrue(memory.get(ident))
        self.assertEqual(memory.archived(with_forgotten=True), [])

    def test_forgetting_cannot_be_undone_by_stale_write(self):
        ident = memory.note('self', '周六画鲸鱼')['added']
        stale = memory._load()
        memory.forget(ident)
        with self.assertRaises(ValueError):
            store.save_json(memory.PATH, stale)
        self.assertIsNone(memory.get(ident))
        self.assertEqual(memory.archived(), [])
        self.assertEqual(len(memory.archived(with_forgotten=True)), 1)

    def test_revisions_evidence_and_card_references(self):
        ref = {'messageId': 'm1', 'speaker': '12345', 'key': 'private:12345', 'time': 10}
        ident = memory.note('self', '周六见', evidence=[ref])['added']
        memory.update(ident, '改到周日', evidence=[{**ref, 'messageId': 'm2'}])
        card = {'items': [{'sec': '约定', 'from': [ident, 'unknown'], 'text': '周日'}]}
        store.save_json(store.state_path('people.json'), {'people': {'qq:12345': card}})
        with closing(core.connect(self.database)) as conn:
            self.assertEqual(conn.execute('SELECT message FROM evidence').fetchall(), [('m2',)])
            messages = conn.execute("SELECT payload->>'$.evidence[0].messageId' FROM revisions "
                                    "WHERE ident=? ORDER BY generation", (ident,)).fetchall()
            self.assertEqual(messages, [('m1',), ('m2',)])
            self.assertEqual(conn.execute('SELECT subject FROM commitments').fetchone(), ('qq:12345',))
            self.assertEqual(conn.execute('SELECT source_id FROM missing_sources').fetchall(), [('unknown',)])
            self.assertEqual(conn.execute('SELECT count(*) FROM revisions WHERE ident=?', (ident,)).fetchone(), (2,))

    def test_derived_cards_stop_using_old_sources(self):
        subject = 'qq:12345'
        first = memory.note(subject, '周六画画')['added']
        second = memory.note(subject, '喜欢苹果')['added']
        items = [{'id': 'one', 'sec': '约定', 'from': [first], 'text': '周六画画'},
                 {'id': 'two', 'sec': '了解', 'from': [second], 'text': '喜欢苹果'}]
        people.save_items(subject, items)
        people.save_items(subject, items)
        memory.update(first, '周日画画')
        self.assertNotIn('周六', people.get(subject)['card'])
        self.assertIn('苹果', people.get(subject)['card'])
        memory.forget(second)
        self.assertFalse(people.get(subject)['items'])
        self.assertFalse(people.rollback(subject)['card'])

    def test_concurrent_writers(self):
        with concurrent.futures.ThreadPoolExecutor(6) as pool:
            ids = list(pool.map(lambda number: memory.note('self', f'第 {number} 件事')['added'], range(25)))
        self.assertEqual({entry['id'] for entry in memory._load()['entries']}, set(ids))

    def test_wal_snapshot_export_and_cold_history(self):
        with mock.patch('memory._cfg', return_value={**memory._cfg(), 'archiveMax': 1}):
            first = memory.note('self', '周六画画')['added']
            memory.update(first, '周日画画')
            memory.forget(first)
            memory.forget(memory.note('self', '带上颜料')['added'])
        destination = self.root / 'reverse'
        with closing(core.connect(self.database)) as conn:
            conn.execute('BEGIN IMMEDIATE')
            core.write(conn, 'relay.json', {'sent': [1]})
            report = migration.snapshot(self.database, self.root / 'copy')
            conn.rollback()
            self.assertEqual(report, migration.export(conn, destination))
        self.assertFalse((destination / 'relay.json').exists())
        self.assertEqual(report['forgotten'], 2)
        self.assertTrue(list(destination.glob('memory-versions/*.json')))
        self.assertTrue(list(destination.glob('memory-cold/*.json')))
        self.assertEqual(json.loads((destination / 'memory.json').read_text()), memory._load())

    def test_lost_database_never_returns_old_json(self):
        self.database.rename(self.database.with_suffix('.away'))
        with self.assertRaises(sqlite3.OperationalError):
            memory._load()
        with self.assertRaises(RuntimeError):
            core.StateLock(self.root)

    def test_digest_resume_same_second(self):
        key = 'private:12345'
        messages = [{'message_id': number, 'time': 200, 'user_id': '12345', 'message': []} for number in [1, 2]]
        config = {**digest._cfg(), 'maxBatch': 1}
        mark = {'lastTime': 100, 'lastIds': []}
        store.save_json(digest.PATH, {'conversations': {key: mark}})

        def proposal(*args, **kwargs):
            memory.note('self', '当天第%d条' % len(memory._load()['entries']))
            return {'_subjects': []}

        with mock.patch('digest.fetch', return_value=messages), mock.patch('digest._bot_id', return_value='33333'), \
                mock.patch('digest.consolidate.digest_complete', return_value='{"facts":[],"rules":[]}'), \
                mock.patch('digest.apply', proposal), mock.patch('people.enabled', return_value=False):
            with mock.patch('digest.save_json', side_effect=OSError('disk full')):
                self.assertEqual(digest.run_key(key, config, 300, True)[0], 'failed')
            self.assertEqual(memory._load()['entries'], [])
            for attempt in range(2):
                self.assertEqual(digest.run_key(key, config, 300, True)[0], 'done')
            self.assertEqual(store.load_json(digest.PATH, {})['conversations'][key]['lastIds'], [1, 2])
            self.assertEqual(len(memory._load()['entries']), 2)
