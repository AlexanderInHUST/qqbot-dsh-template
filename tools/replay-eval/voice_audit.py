"""Compare a frozen local review with optional matching outputs. Never display chat text."""

import argparse
import json
import statistics
import subprocess
from pathlib import Path

import current_voice
import persona


def validate_samples(rows):
    for row in rows:
        lines = row['lines']
        if row['verdict'] not in ('like', 'unlike') or not isinstance(lines, list) or not lines:
            raise ValueError('无效评选样本')
        if not all(isinstance(text, str) and text.strip() for text in lines):
            raise ValueError('无效评选文本')


def load_review(folder, file):
    persona.snapshot(folder / 'reference.json')
    reference = persona.read(folder / 'reference.json')
    history = persona.read(folder / 'historical.json')
    batch = persona.read(folder / 'recent.json')
    reviewed = persona.read(file)
    if file.name != f'reviewed-{persona.digest(reviewed)[:12]}.json' or persona.digest(reference) != batch['reference']:
        raise ValueError('评选或参照摘要不符')
    if 'history' in batch and persona.digest(history) != batch['history']:
        raise ValueError('历史样本摘要不符')
    growth = reference['growth']
    if growth['revision'] != persona.digest({'born': growth['born'], 'items': growth['items']}):
        raise ValueError('成长版本不符')
    if not growth['items'] or any(not item['text'] or item['text'] not in reference['effective'] for item in growth['items']):
        raise ValueError('成长条目不完整')
    ids = set()
    for row in batch['samples']:
        if row['id'] in ids or row['id'] != persona.digest({key: value for key, value in row.items() if key != 'id'})[:16]:
            raise ValueError('近期样本编号异常')
        ids.add(row['id'])
    votes = {row['id']: row['verdict'] for row in reviewed['samples']}
    if not votes or current_voice.collect(batch, {'batch': reviewed['batch'], 'votes': votes}) != reviewed:
        raise ValueError('评选内容与批次不符')
    validate_samples(history['samples'] + reviewed['samples'])
    return reference, history, batch, reviewed


def distribution(rows):
    result = {}
    for verdict in ('like', 'unlike'):
        runs = [{'messages': row['lines']} for row in rows if row['verdict'] == verdict]
        metrics = persona.metrics(runs)
        result[verdict] = {'组数': len(runs), '气泡': len(metrics['句长']), '问句': metrics['问句'],
                           '沉默': metrics['沉默'], '带语气尾词': sum(metrics['句尾'].values()),
                           '句长中位数': statistics.median(metrics['句长']) if metrics['句长'] else None}
    return result


def audit(folder, file, candidate=None):
    reference, history, batch, reviewed = load_review(folder, file)
    historical, recent = history['samples'], reviewed['samples']
    report = {'成长条目': len(reference['growth']['items']), '历史': distribution(historical),
              '近期': distribution(recent), '未评或不确定': len(batch['samples']) - len(recent),
              '历史有采集时摘要': 'history' in batch, '批次指纹': persona.digest([history, reviewed])}
    inputs = [{'lines': row['lines']} for row in historical + recent]
    if candidate is not None:
        outputs = candidate['outputs']
        if candidate['batch'] != batch['id'] or set(outputs) != {row['id'] for row in recent}:
            raise ValueError('对照必须逐项覆盖同一批已评片段')
        rows = []
        for row, entry in zip(recent, inputs[len(historical):]):
            lines = outputs[row['id']]
            if not isinstance(lines, list) or not all(isinstance(text, str) and text.strip() for text in lines):
                raise ValueError('无效候选')
            entry['candidate'] = lines
            rows.append({'lines': lines, 'verdict': row['verdict']})
        report['候选按原评选分组'] = distribution(rows)
        report['原正例有改动'] = sum(row['verdict'] == 'like' and outputs[row['id']] != row['lines'] for row in recent)
        report['原反例照抄'] = sum(row['verdict'] == 'unlike' and outputs[row['id']] == row['lines'] for row in recent)
    check = subprocess.run(['node', str(Path(__file__).with_name('speech-audit.mjs'))],
                           input=json.dumps(inputs), text=True, capture_output=True, timeout=20, check=True)
    policy = json.loads(check.stdout)
    if policy['unchanged'] + policy['bypass'] != len(inputs):
        raise ValueError('结构校验回归失败')
    report['本地结构校验'] = policy
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('reviewed', type=Path)
    parser.add_argument('--candidate', type=Path)
    args = parser.parse_args()
    try:
        result = audit(args.reviewed.parent, args.reviewed, persona.read(args.candidate) if args.candidate else None)
    except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(str(error) if type(error) is ValueError else '本地核对失败，请检查文件和 Node 环境') from None
    print(json.dumps(result, ensure_ascii=False, indent=2))
