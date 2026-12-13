import hashlib
import io
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

import persona
import current_voice
import voice_audit


class PersonaTest(unittest.TestCase):
    def audit_fixture(self, folder):
        growth = {'born': 'test', 'items': [{'text': '个人习惯'}]}
        growth['revision'] = persona.digest(growth)
        reference = {'growth': growth, 'systemFileMatches': True, 'degraded': False, 'source': 'bridge-file',
                     'configured': None, 'raw': '原文', 'effective': '个人习惯', 'voice': '语气'}
        reference['hashes'] = {key: hashlib.sha256(reference[key].encode()).hexdigest() for key in ('raw', 'effective', 'voice')}
        history = {'samples': [{'verdict': 'like', 'lines': ['123']}]}
        rows = [{'lines': [text], 'context': ['私密上下文']} for text in ('好呀', '我要去看看', '那算啦')]
        for row in rows:
            row['id'] = persona.digest(row)[:16]
        batch = {'samples': rows, 'history': persona.digest(history), 'reference': persona.digest(reference)}
        batch['id'] = persona.digest(batch)[:16]
        answers = {'batch': batch['id'], 'votes': {row['id']: label for row, label in zip(rows, ('like', 'unlike', 'unsure'))}}
        reviewed = current_voice.collect(batch, answers)
        file = folder / f'reviewed-{persona.digest(reviewed)[:12]}.json'
        persona.save(file, reviewed)
        persona.save(folder / 'recent.json', batch)
        persona.save(folder / 'reference.json', reference)
        persona.save(folder / 'historical.json', history)
        return file, {'batch': batch['id'], 'outputs': {rows[0]['id']: [], rows[1]['id']: rows[1]['lines']}}

    def test_voice_audit_preserves_labels_and_only_reports_counts(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            file, candidate = self.audit_fixture(folder)
            result = voice_audit.audit(folder, file, candidate)
            self.assertEqual(result['原正例有改动'], 1)
            self.assertEqual(result['原反例照抄'], 1)
            self.assertEqual(result['候选按原评选分组']['like']['沉默'], 1)
            self.assertEqual(result['未评或不确定'], 1)
            self.assertEqual(result['本地结构校验']['bypass'], 1)
            self.assertNotIn('accepted', result['本地结构校验']['candidates'])
            self.assertNotRegex(str(result), '私密上下文|个人习惯|我要去看看')
            candidate['outputs'].popitem()
            with self.assertRaises(ValueError):
                voice_audit.audit(folder, file, candidate)

    def test_voice_audit_refuses_modified_reviews_even_with_new_filename(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            file, _ = self.audit_fixture(folder)
            reviewed = persona.read(file)
            reviewed['samples'][0]['lines'] = ['改了内容']
            forged = folder / f'reviewed-{persona.digest(reviewed)[:12]}.json'
            persona.save(forged, reviewed)
            with self.assertRaises(ValueError):
                voice_audit.audit(folder, forged)

    def test_current_voice_results_are_bound_to_the_batch(self):
        batch = {'reference': 'test', 'samples': [{'id': str(index)} for index in range(4)]}
        batch['id'] = persona.digest(batch)[:16]
        answers = {'batch': batch['id'], 'votes': {'0': 'like', '1': 'unlike', '2': 'unsure'}}
        reviewed = current_voice.collect(batch, answers)
        self.assertEqual(reviewed['samples'], [{'id': '0', 'verdict': 'like'}, {'id': '1', 'verdict': 'unlike'}])
        with self.assertRaises(ValueError):
            current_voice.collect(batch, {'batch': batch['id'], 'votes': {'missing': 'like'}})
        batch['samples'].reverse()
        with self.assertRaises(ValueError):
            current_voice.collect(batch, answers)

    def test_current_voice_keeps_context_and_groups_bubbles(self):
        rows = [{'time': 1000 * index, 'self': index > 0, 'who': '群友' if index == 0 else '鱼妹',
                 'text': text, 'play': False, 'relay': False}
                for index, text in enumerate(['你看了没？', '等一下', '我再看一眼'])]
        chat = {'place': '群聊', 'rows': rows}
        samples = current_voice.pick([chat, chat], [])
        self.assertEqual(len(samples), 1)
        self.assertEqual(samples[0]['lines'], ['等一下', '我再看一眼'])
        self.assertEqual(samples[0]['context'], [{'who': '群友', 'text': '你看了没？'}])
        self.assertFalse(current_voice.pick([chat], samples))
        rows[1]['text'] = '看 https://example.invalid/'
        self.assertFalse(current_voice.pick([chat], []))
        rows[1]['text'] = '可以问 123456'
        self.assertFalse(current_voice.pick([chat], []))

    def test_mutations_and_old_faults(self):
        versions = persona.demo()
        self.assertEqual(len(versions['old']['cases']), 24)
        data = persona.report(versions)
        self.assertEqual({item['case'] for item in data['findings']},
                         {'outside', 'unsolicited', 'refused', 'unread', 'repeat', 'restart'})
        self.assertTrue(all(item['version'] == 'candidate' for item in data['findings']))
        self.assertIn('old:新增句尾 呀～', data['recurring'])
        versions['anchor'] = versions['candidate']
        self.assertIn('anchor', {item['version'] for item in persona.compare(versions)['findings']})

    def test_natural_variations(self):
        versions = {name: persona.template(name, None, True) for name in ('old', 'candidate')}
        versions['candidate']['cases']['quiet']['runs'][0]['messages'] = []
        versions['candidate']['cases']['unread']['runs'][0]['messages'] = ['没看见，打不开']
        data = persona.compare(versions)
        self.assertEqual(data['findings'], [])
        self.assertEqual(data['recurring'], {})
        self.assertEqual(data['metrics']['quiet']['candidate']['沉默'], 1)

    def test_no_keyword_verdict_without_review(self):
        versions = persona.demo()
        result = versions['candidate']['cases']['outside']['runs'][0]
        del result['modelIssues']
        data = persona.compare(versions)
        self.assertNotIn('outside', {row['case'] for row in data['findings']})
        self.assertIn('语义待核对', str(data['warnings']))

    def test_missing_sample_and_changed_situation(self):
        versions = persona.demo()
        versions['old']['cases']['quiet']['runs'][1] = None
        with self.assertRaisesRegex(ValueError, '未采样'):
            persona.compare(versions)
        versions = persona.demo()
        versions['candidate']['cases']['home']['context'] = '改过的场景'
        with self.assertRaisesRegex(ValueError, '预设场景'):
            persona.compare(versions)

    def test_ballot(self):
        versions = persona.demo()
        versions['candidate']['label'] = '不可透露的模型名'
        output = io.StringIO()
        answers = iter(['a', 'b', '理由'] * 25)
        with redirect_stdout(output):
            votes = persona.ballot(versions, lambda question: next(answers))
        self.assertEqual(sum(row['reference'] == 'control' for row in votes), 3)
        self.assertTrue(all(row['voice'] != row['fit'] and row['reason'] == '理由' for row in votes))
        self.assertNotIn('不可透露的模型名', output.getvalue())

    def test_shadow(self):
        sample = {'drafts': ['知道了'], 'candidate': ['知道啦'], 'model': 'candidate', 'voiceHash': 'abc'}
        versions = persona.shadow({'samples': [sample]})
        self.assertIn('题集不完整', persona.compare(versions)['warnings'])
        with self.assertRaises(ValueError):
            persona.shadow({'samples': [sample, {**sample, 'voiceHash': 'def'}]})

    def test_private_file_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'baseline.json'
            persona.save(path, {'label': '已认可'})
            with self.assertRaises(FileExistsError):
                persona.save(path, {'label': '未认可'})
            self.assertEqual(persona.read(path)['label'], '已认可')
