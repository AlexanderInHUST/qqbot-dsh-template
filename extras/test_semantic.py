import asyncio
from contextlib import closing
import json
import math
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock

import associations
import memory
import memory_core as core
import milestones
import migrate_core
import people
import recall_index
import semantic
import server
import store


def axis(index):
    values = [0.0] * semantic.DIM
    values[index] = 1.0
    return semantic.VECTOR.pack(*values)


class RetrievalTest(unittest.TestCase):
    key = 'private:111111'
    other = 'private:222222'

    def setUp(self):
        self.addCleanup(server._warm_queries.clear)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.database = self.root / core.DIRECTORY / 'memory.db'
        self.database.parent.mkdir()
        self.conn = core.connect(self.database, create=True)
        self.addCleanup(self.conn.close)
        for target, value in [('store.DATA_DIR', str(self.root)), ('store.EXTRAS_CONFIG', str(self.root / 'extra')),
                              ('store.BRIDGE_CONFIG', str(self.root / 'bridge')), ('store.LOCK.database', self.database),
                              ('store.LOCK.root', self.root), ('store.LOCK.enabled', True),
                              ('memory.PATH', str(self.root / 'memory.json')),
                              ('memory.ARCHIVE_PATH', str(self.root / 'memory-archive.json')),
                              ('people.PATH', str(self.root / 'people.json')),
                              ('milestones.PATH', str(self.root / 'milestones.json'))]:
            patcher = mock.patch(target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        store.save_json(store.EXTRAS_CONFIG, {'memory': {'associations': True}})
        store.save_json(store.BRIDGE_CONFIG, {'ownerQQ': 111111, 'extraOwnerQQ': [222222]})
        store.save_json(memory.PATH, {'entries': []})

    def sync(self, responses=None):
        with mock.patch('semantic.embed', return_value=axis(0), side_effect=responses) as request:
            semantic.sync(self.conn, None, workers=1)
        return request

    def ranked(self, query='星星的摇篮'):
        return recall_index.ranked(self.conn, self.key, query, semantic.VECTOR.unpack(axis(0)))

    def expand(self, scopes=('home', 'group', 'private', 'initiate', 'play')):
        store.save_json(store.EXTRAS_CONFIG, {'memory': {'associations': True, 'semanticScopes': list(scopes)},
                        'people': {'enabled': True, 'sections': {'了解': {'friend': 1}}}})
        store.save_json(store.BRIDGE_CONFIG, {'ownerQQ': 111111, 'homeGroups': [333333],
                        'allow': {'groups': [333333, 555555], 'private': [111111, 444444]}})
        store.save_json(store.state_path('.semantic-v1.json'), {'mode': 'on'})

    def test_expanded_queries_require_both_opt_in_and_window(self):
        self.expand(['home'])
        self.assertEqual(recall_index.scope('group:333333'), 'home')
        self.assertFalse(recall_index.scope('group:555555'))
        self.assertFalse(recall_index.scope('group:333333', True))
        self.expand()
        self.assertEqual(recall_index.scope('group:555555'), 'group')
        self.assertEqual(recall_index.scope('private:444444'), 'private')
        self.assertFalse(associations.enabled('group:333333'))
        self.assertFalse(associations.enabled('private:444444'))
        with mock.patch('semantic.embed') as embed, mock.patch('consolidate.complete') as model:
            for key, text in [('group:999999', '船'), ('private:999999', '船'), ('group:555555', '验证码'),
                              ('group:555555', ''), ('play:main', '旧聊天')]:
                self.assertFalse(asyncio.run(server.select_memories(key, text)))
            embed.assert_not_called()
            model.assert_not_called()

    def test_group_shared_prefetch_same_window_only_and_no_raw_friend_inbox(self):
        self.expand()
        key = 'group:555555'
        friend = 'qq:444444'
        fact = memory.note(key, '这里的船叫云帆', key)['added']
        memory.note('self', '家里画了一艘船', 'group:333333')
        memory.note('self', '另一个窗口的记忆', self.key)
        memory.note(friend, '仅供人物卡整理', key)
        memory.note('self', '拒绝分享', key, privacy={'level': 2, 'use': 'reply', 'audience': [self.key]})
        memory.note('self', '爸爸的手账', 'play:main')
        self.sync()

        async def exercise():
            self.assertTrue(server.prefetch_query(key, '船名'))
            return await server.select_memories(key, '船名', (key, friend))

        with mock.patch('recall_index.embed_query', return_value=axis(0)) as embed, \
             mock.patch('consolidate.complete', return_value='{"pick":"M1","quote":"云帆"}') as model:
            selected = asyncio.run(exercise())
            embed.assert_called_once_with('船名')
            self.assertEqual([row['id'] for row in selected], [fact])
            for excluded in ('家里', '另一个窗口', '仅供人物卡', '拒绝分享', '手账'):
                self.assertNotIn(excluded, model.call_args.args[0])

    def test_card_and_milestone_share_ranking_but_return_only_via_current_renderers(self):
        self.expand()
        key, subject = 'group:555555', 'qq:444444'
        items = [{'id': 'one', 'text': '星船叫云帆', 'sec': '了解', 'date': '2026-11-01', 'seen': [key]},
                 {'id': 'two', 'text': '喜欢拼图', 'sec': '了解', 'date': '2026-11-02', 'seen': [key]},
                 {'id': 'three', 'text': '别的群的印象', 'sec': '了解', 'date': '2026-11-03', 'seen': ['group:333333']}]
        store.save_json(people.PATH, {'people': {subject: {'items': items}}})
        moment = {'id': 'first', 'title': '出航', 'text': '大海上的一次旅行', 'seen': [key], 'date': '2026-11-10'}
        store.save_json(milestones.PATH, {'items': [moment]})
        self.sync()
        request = mock.Mock(json=mock.AsyncMock(return_value={'key': key, 'subjects': [key, subject],
                            'people': [subject], 'semanticSpeaker': subject, 'semanticQuery': '船的名字', 'incoming': '无关群消息'}))
        for target in ('云帆', '出航'):
            def choose(prompt, **kwargs):
                self.assertNotIn('别的群的印象', prompt)
                self.assertNotIn('无关群消息', prompt)
                choices = json.loads(prompt.split('\n', 1)[1])['候选']
                return json.dumps({'pick': next(label for label, text in choices.items() if target in text), 'quote': target})

            with mock.patch('recall_index.embed_query', return_value=axis(0)) as embed, \
                 mock.patch('consolidate.complete', side_effect=choose):
                result = json.loads(asyncio.run(server.recall_http(request)).body)
                embed.assert_called_once_with('船的名字')
            self.assertTrue(result['ok'])
            self.assertFalse(result['entries'])
            self.assertEqual('云帆' in result['cards'][0]['card'], target == '云帆')
            self.assertEqual(bool(result['milestones']), target == '出航')

    def test_initiative_uses_own_cue_never_reply_only_or_untagged_chat(self):
        self.expand()
        key = 'group:333333'
        memory.note('self', '画了一条鲸鱼', 'play:main')
        memory.note('self', '只能回复', key, privacy={'level': 1, 'use': 'reply', 'audience': [key]})
        memory.note('self', '旧群聊', key)
        self.sync()
        for channel in [key, 'play:main']:
            with mock.patch('recall_index.embed_query', return_value=axis(0)), \
                 mock.patch('consolidate.complete', return_value='{"pick":"M1","quote":"鲸鱼"}') as model:
                rows = asyncio.run(server.select_memories(channel, '画画', proactive=True))
                self.assertEqual(len(rows), 1)
                self.assertNotIn('只能回复', model.call_args.args[0])
                self.assertNotIn('旧群聊', model.call_args.args[0])

    def test_group_timeout_and_old_bridge_keep_ordinary_recall(self):
        self.expand()
        key = 'group:333333'
        memory.note(key, '这里的船叫云帆', key)
        self.sync()
        with mock.patch('recall_index.embed_query', side_effect=TimeoutError()) as embed, \
             mock.patch('consolidate.complete') as model:
            for fields in [{}, {'semanticQuery': '船名'}]:
                request = mock.Mock(json=mock.AsyncMock(return_value={'key': key, 'incoming': '旧聊天',
                                                                      'subjects': [key], **fields}))
                result = json.loads(asyncio.run(server.recall_http(request)).body)
                self.assertTrue(result['ok'])
                self.assertIn('云帆', result['entries'][0]['text'])
            embed.assert_called_once_with('船名')
            model.assert_not_called()

    def test_disable_after_prefetch_or_selection_keeps_private_and_group_isolated(self):
        self.expand()
        key = 'group:555555'
        memory.note('self', '船叫云帆', 'play:main')
        self.sync()

        async def exercise():
            self.assertTrue(server.prefetch_query(key, '船名'))
            await server._warm_queries[key][1]
            self.expand([])
            self.assertFalse(await server.select_memories(key, '船名'))
            self.assertNotIn(key, server._warm_queries)
            self.expand()
            self.assertFalse(await server.select_memories('private:444444', '船名'))

        def change_mode(*args, **kwargs):
            store.save_json(store.state_path('.semantic-v1.json'), {'mode': 'off'})
            return '{"pick":"M1","quote":"云帆"}'

        with mock.patch('recall_index.embed_query', return_value=axis(0)) as embed, \
             mock.patch('consolidate.complete', side_effect=change_mode) as model:
            asyncio.run(exercise())
            self.assertEqual(embed.call_count, 2)
            model.assert_called_once()

    def test_idempotent_edits_hits_and_archive_move(self):
        ident = memory.note('self', '鲸鱼会唱歌', 'play:main')['added']
        self.assertEqual(self.sync().call_count, 1)
        memory.recall([], '鲸鱼会唱歌', self.key, incoming='鲸鱼会唱歌')
        self.assertEqual(self.sync().call_count, 0)
        memory.update(ident, '座头鲸会唱歌')
        self.assertEqual(self.ranked(), [])
        self.assertEqual(self.sync().call_count, 1)
        memory.archive([ident], 'evicted')
        self.assertEqual(self.sync().call_count, 0)
        self.assertEqual(self.ranked()[0]['archiveReason'], 'evicted')
        self.assertEqual(semantic.report(self.conn, True)['ready'], 1)

    def test_forget_purges_vector_and_terms_in_same_transaction(self):
        ident = memory.note('self', '想吃桂花糕', self.key)['added']
        self.sync()
        memory.forget(ident)
        for table in ['memory_index', 'memory_embeddings', 'memory_fts']:
            self.assertEqual(self.conn.execute('SELECT count(*) FROM ' + table).fetchone(), (0,))
        self.assertEqual(self.sync().call_count, 0)
        self.assertEqual(self.ranked(), [])

    def test_provenance_sealed_hidden_and_history_not_exported(self):
        entries = [{'subject': 'self', 'id': 'unknown', 'text': '旧消息', 'source': '?'},
                   {'subject': 'self', 'id': 'blocked', 'text': '封存', 'source': self.key,
                    'privacy': {'level': 2, 'audience': [], 'use': 'silent'}},
                   {'subject': 'self', 'id': 'sensitive', 'text': '不转述', 'source': self.key,
                    'privacy': {'level': 3, 'audience': [self.key], 'use': 'reply'}},
                   {'subject': 'self', 'id': 'bad', 'text': '含有验证码', 'source': self.key}]
        store.save_json(memory.PATH, {'entries': entries})
        store.save_json(store.state_path('memory-versions/old.json'), {'before': entries[0]})
        store.save_json(people.PATH, {'people': {'qq:111111': {'items': [
            {'id': 'test', 'text': '封存的片段', 'from': ['blocked'], 'seen': [self.key]}]}}})
        self.assertEqual(self.sync().call_count, 0)

    def test_same_text_voice_and_facts_are_separate(self):
        text = '鲸鱼会唱歌'
        memory.note('self', text, 'play:main')
        store.save_json(store.state_path('voice-samples.json'), {'samples': [
            {'id': 'one', 'lines': [text], 'context': [{'text': '对方消息'}]}]})
        store.save_json(store.state_path('life.json'), {'diaries': {'date': {'text': text}}})
        calls = self.sync()
        self.assertEqual(calls.call_count, 2)
        self.assertNotIn('对方消息', str(calls.call_args_list))
        self.assertEqual(semantic.report(self.conn, True)['eligible'], 3)
        self.assertEqual(len(self.ranked()), 1)

    def test_pending_retry_and_restart(self):
        memory.note('self', '鲸鱼会唱歌', 'play:main')
        self.sync([TimeoutError()])
        self.assertEqual(semantic.report(self.conn, True)['missing'], 1)
        self.assertEqual(self.sync().call_count, 0)
        self.conn.execute('UPDATE memory_embeddings SET retry_at=0')
        self.assertEqual(self.sync().call_count, 1)
        self.assertEqual(semantic.report(self.conn, True)['ready'], 1)

    def test_mutation_during_remote_call_does_not_hold_lock_or_leave_stale_data(self):
        ident = memory.note('self', '旧消息', self.key)['added']

        def mutate(client, prompt):
            memory.forget(ident)
            return axis(0)

        self.sync(mutate)
        self.assertEqual(semantic.report(self.conn, True)['ready'], 0)
        self.assertEqual(self.ranked(), [])

    def test_fts_and_dense_both_contribute(self):
        target = memory.note('self', '水母漂浮在大海里', 'play:main')['added']
        memory.note('self', '猎户座星云', 'play:main')
        self.sync(lambda client, text: axis(int('水母' in text)))
        self.assertNotEqual(self.ranked('星星')[0]['id'], target)
        self.assertEqual(self.ranked('水母')[0]['id'], target)

    def test_archive_owner_scope_and_no_reactivation(self):
        ident = memory.note('self', '猎户座星云', 'play:main')['added']
        memory.archive([ident], 'backfill-session')
        memory.note('self', '别处的消息', self.other, privacy={'level': 2, 'audience': [self.other], 'use': 'reply'})
        carded = memory.note('qq:111111', '卡里的话', self.key)['added']
        memory.archive([carded], 'carded')
        self.sync()
        related = self.ranked()
        self.assertEqual([row['id'] for row in related], [ident])
        model = mock.Mock(return_value='{"pick":"M1","quote":"并不存在"}')
        self.assertFalse(associations.select(self.key, '星星的摇篮', model, related))
        model.return_value = '{"pick":"M1","quote":"猎户座星云"}'
        selected = associations.select(self.key, '星星的摇篮', model, related)
        self.assertNotIn('别处的消息', model.call_args.args[0])
        self.assertNotIn('卡里的话', model.call_args.args[0])
        self.assertEqual(memory.recall([], key='group:123456', selected=selected), [])
        self.assertEqual(memory.recall([], key=self.key, selected=selected, proactive=True), [])
        self.assertIn('旧见闻', memory.recall([], key=self.key, selected=selected)[0]['text'])
        self.assertIsNone(memory.get(ident))
        self.assertEqual(memory.forget(ident)['removed'], 1)
        self.assertEqual(memory.forget(ident)['removed'], 0)
        self.assertEqual(self.ranked(), [])
        self.assertFalse(memory.recall([], key=self.key, selected=selected))

    def test_query_never_calls_remote_for_group_other_or_secret(self):
        with mock.patch('semantic.embed') as embed:
            for key, query in [('group:111111', '话题'), ('private:444444', '旧事'), (self.key, '验证码'),
                               (self.key, ''), ('play:main', '想想')]:
                self.assertFalse(recall_index.search(key, query))
            embed.assert_not_called()

    def test_prefetch_joins_inflight_once_without_reading_or_refreshing_memory(self):
        ident = memory.note('self', '鲸鱼会唱歌', 'play:main')['added']
        self.sync()
        store.save_json(store.state_path('.semantic-v1.json'), {'mode': 'on'})
        started, release = threading.Event(), threading.Event()

        def embed(query):
            started.set()
            if not release.wait(2):
                raise TimeoutError()
            return axis(0)

        async def exercise():
            incoming = '鲸鱼会唱歌'
            self.assertTrue(server.prefetch_query(self.key, incoming))
            self.assertTrue(server.prefetch_query(self.key, incoming))
            self.assertTrue(await asyncio.to_thread(started.wait, 1))
            self.assertEqual(memory.get(ident)['hits'], 0)
            self.assertFalse(rank.called)
            pending = asyncio.create_task(server.search_memories(self.key, incoming, 'on'))
            await asyncio.sleep(0)
            release.set()
            self.assertEqual([row['id'] for row in await pending], [ident])
            self.assertEqual(memory.get(ident)['hits'], 0)
            self.assertNotIn(self.key, server._warm_queries)

        with mock.patch('recall_index.embed_query', side_effect=embed) as request, \
             mock.patch('recall_index.ranked', wraps=recall_index.ranked) as rank:
            asyncio.run(exercise())
            request.assert_called_once_with('鲸鱼会唱歌')
            rank.assert_called_once()

    def test_prefetch_binds_window_and_unread_and_rechecks_current_database(self):
        ident = memory.note('self', '鲸鱼会唱歌', 'play:main')['added']
        self.sync()
        store.save_json(store.state_path('.semantic-v1.json'), {'mode': 'on'})

        async def exercise():
            self.assertTrue(server.prefetch_query(self.key, '大海'))
            await server.search_memories(self.other, '大海', 'on')
            await server.search_memories(self.key, '大海里的歌手', 'on')
            self.assertEqual(request.call_count, 3)
            self.assertTrue(server.prefetch_query(self.key, '鲸鱼'))
            await server._warm_queries[self.key][1]
            memory.forget(ident)
            self.assertFalse(await server.search_memories(self.key, '鲸鱼', 'on'))
            self.assertEqual(request.call_count, 4)

        with mock.patch('recall_index.embed_query', return_value=axis(0)) as request:
            asyncio.run(exercise())

    def test_prefetch_rejects_ineligible_and_recovers_from_failure(self):
        self.sync()
        async def exercise():
            for mode in ['off', 'shadow', 'on']:
                store.save_json(store.state_path('.semantic-v1.json'), {'mode': mode})
                for body in [{'key': self.other, 'proactive': True}, {'key': self.key, 'protected': True},
                             {'key': 'group:111111'}, {'key': 'private:444444'}, {'key': 'play:main'},
                             {'key': self.key, 'incoming': '验证码'}, {'key': self.key, 'incoming': ''}]:
                    request = mock.Mock(json=mock.AsyncMock(return_value={'incoming': '星星', **body}))
                    self.assertFalse(json.loads((await server.prefetch_http(request)).body)['ok'])
                if mode != 'on':
                    self.assertFalse(server.prefetch_query(self.key, '星星'))
            embed.assert_not_called()
            self.assertTrue(server.prefetch_query(self.key, '星星'))
            await server.search_memories(self.key, '星星', 'on')
            self.assertEqual(embed.call_count, 2)

        with mock.patch('recall_index.embed_query', side_effect=[TimeoutError(), axis(0)]) as embed:
            asyncio.run(exercise())

    def test_recall_parallel_branches_join_before_single_refresh(self):
        barrier = threading.Barrier(4, timeout=2)

        def branch(result):
            def run(*args, **kwargs):
                barrier.wait()
                return result
            return run

        request = mock.Mock(json=mock.AsyncMock(return_value={'key': self.key, 'incoming': '星星'}))
        card = {'subject': 'qq:111111', 'owner': True}
        with mock.patch('people.enabled', return_value=True), mock.patch('people.pick', side_effect=branch([card])), \
             mock.patch('milestones.recall', side_effect=branch(['moment'])), \
             mock.patch('figures.pick', side_effect=branch(['figure'])), \
             mock.patch('associations.select', side_effect=branch(['selected'])), \
             mock.patch('memory.recall', return_value=['entry']) as recall:
            response = json.loads(asyncio.run(server.recall_http(request)).body)
        self.assertEqual(response, {'ok': True, 'protected': False, 'cards': [card], 'entries': ['entry'],
                                    'milestones': ['moment'], 'figures': ['figure']})
        recall.assert_called_once()
        self.assertEqual(recall.call_args.args[0], [card['subject']])
        self.assertEqual(recall.call_args.kwargs['selected'], ['selected'])

    def test_shadow_does_not_change_choice_timeout_falls_back(self):
        memory.note('self', '猎户座星云', 'play:main')
        self.sync()
        self.assertEqual(semantic.mode(), 'off')
        for mode, failure, expected in [('shadow', None, False), ('on', TimeoutError(), False), ('on', None, True)]:
            store.save_json(store.state_path('.semantic-v1.json'), {'mode': mode})
            with mock.patch('semantic.embed', return_value=axis(0), side_effect=failure), \
                 mock.patch('consolidate.complete', return_value='{"pick":"M1","quote":"猎户座星云"}'):
                selected = asyncio.run(server.select_memories(self.key, '恒星诞生'))
                self.assertEqual(bool(selected), expected)

    def test_invalid_vectors_refused(self):
        client = mock.Mock()
        with mock.patch.dict(os.environ, AIOHUB_API_KEY='unit'):
            for values in ([], [1.0], [0.0] * semantic.DIM, [math.nan] * semantic.DIM):
                client.post.return_value.json.return_value = {'data': [{'embedding': values}]}
                self.assertRaises(ValueError, semantic.embed, client, 'test')

    def test_snapshot_includes_index_and_detects_corruption(self):
        memory.note('self', '鲸鱼会唱歌', 'play:main')
        self.sync()
        snapshot = self.root / 'snapshot'
        migrate_core.snapshot(self.database, snapshot)
        with closing(core.connect(snapshot / 'memory.db')) as conn:
            self.assertEqual(semantic.report(conn, True)['ready'], 1)
            conn.execute('UPDATE memory_embeddings SET vector=zeroblob(3072)')
            self.assertRaises(ValueError, semantic.report, conn, True)
