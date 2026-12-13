"""Freeze a local read-only reference and review recent bridge-recorded speech."""

import argparse
import base64
import collections
import datetime
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path

import persona


HERE = Path(__file__).resolve().parent
PRIVATE = HERE / 'private'
ZONE = datetime.timezone(datetime.timedelta(hours=8))
BRIDGE = r'''
const fs = require('node:fs');
const root = '/opt/qq-bridge/';
const read = name => fs.readFileSync(root + name, 'utf8');
const state = name => JSON.parse(read('state/' + name));
if (state('current-role.json').role !== '鱼妹') throw Error('role');
const folder = 'social-v2/conversations/';
const chats = [];
const captured = Date.now();
for (const file of fs.readdirSync(root + 'state/' + folder).sort()) {
  if (!/^(private|group)-\d+\.json$/.test(file)) continue;
  const recent = state(folder + file).data.recentMessages;
  const place = file.startsWith('private-') ? '私聊' : recent.some(row => !row.isSelf && /你的(爸爸|妈妈)/.test(row.ownerLabel)) ? '家庭群' : '群聊';
  const names = new Map();
  const rows = recent.filter(row => captured - row.time <= 7 * 86400000 && row.time <= captured).map(row => {
    const id = row.userId || row.sender;
    if (!names.has(id)) names.set(id, names.size + 1);
    const who = row.isSelf ? '鱼妹' : /你的(爸爸|妈妈)/.exec(row.ownerLabel)?.[1] || (place === '私聊' ? '对方' : '群友' + names.get(id));
    return {who, time: row.time, self: !!row.isSelf, play: !!row.byPlay, relay: !!row.relayFrom,
      text: row.isSelf ? row.text : row.plain || row.text};
  });
  if (rows.some(row => row.self)) chats.push({place, rows});
}
process.stdout.write(JSON.stringify({captured, chats, raw: read('roles/鱼妹.md'), effective: read('state/role-card-v2.md')}));
'''
EXTRAS = '''
import json, store
with store.LOCK:
    db = store.load_json(store.state_path('self-profile.json'), {})
    prior = store.load_json(store.state_path('voice-samples.json'), {})
print(json.dumps({'born': db['born'], 'items': db['items'], 'prior': prior.get('samples', [])}, ensure_ascii=False))
'''
PRIVATE_TEXT = re.compile(r'https?://|www\.|\d{5,}|[\w.+-]+@[\w.-]+|[a-z0-9_-]{24,}|\[CQ:|令牌|验证码|密码|密钥|token|rkey|/home/|/data/', re.I)
MEDIA = re.compile(r'^[\[【（(](?:图片|表情|语音|视频|文件|动画|贴纸|截图|转发|拍一拍|发送|发了|分享)')


def pull(container, *command):
    result = subprocess.run(['docker', 'exec', container, *command], capture_output=True, timeout=30)
    if result.returncode:
        raise ValueError('只读采集失败：' + container)
    return json.loads(result.stdout)


def clean(value):
    text = str(value or '').strip()
    if not text or len(text) >= 199 or PRIVATE_TEXT.search(text) or MEDIA.search(text):
        return ''
    return re.sub(r'@[^\s，,。！？]+', '@群友', text)


def candidates(chat):
    rows = chat['rows']
    index = 0
    while index < len(rows):
        start = index
        first = rows[index]
        index += 1
        if not first['self']:
            continue
        while index < len(rows) and rows[index]['self'] and rows[index]['play'] == first['play'] \
                and 0 <= rows[index]['time'] - rows[index - 1]['time'] <= 15000:
            index += 1
        group = rows[start:index]
        lines = [clean(row['text']) for row in group]
        if any(row['relay'] for row in group) or not all(lines) or not 3 <= sum(map(len, lines)) <= 220:
            continue
        context = []
        if not first['play']:
            for row in reversed(rows[max(0, start - 4):start]):
                if not 0 <= first['time'] - row['time'] <= 600000:
                    break
                context.insert(0, {'who': row['who'], 'text': clean(row['text']) or '〔内容略〕'})
            if not any(row['who'] != '鱼妹' and row['text'] != '〔内容略〕' for row in context):
                continue
        stamp = datetime.datetime.fromtimestamp(first['time'] / 1000, ZONE)
        yield {'date': stamp.strftime('%Y-%m-%d %H:%M'), 'place': chat['place'], 'context': context,
               'lines': lines, 'play': first['play']}


def bucket(row):
    return '自由时间' if row['play'] else row['place']


def style(row):
    text = ''.join(row['lines'])
    for pattern in ('心疼|没事|难过|别急|休息|辛苦|抱抱', '生气|讨厌|哼|气死|才不', '嘛|求求|好不好',
                    '哈哈|嘿嘿|笑死|嘻嘻', '[？?]|为什么|怎么|啥'):
        if re.search(pattern, text):
            return pattern
    return 'short' if len(text) < 12 else 'long' if len(text) > 40 else 'other'


def pick(chats, prior, limit=16):
    seen = {''.join(row['lines']) for row in prior}
    pool = []
    for chat in chats:
        for row in candidates(chat):
            text = ''.join(row['lines'])
            if text not in seen:
                seen.add(text)
                pool.append(row)
    selected = []
    groups, days, styles, hours = (collections.Counter() for _ in range(4))
    weights = {'家庭群': 6, '群聊': 6, '私聊': 2, '自由时间': 3}
    while pool and len(selected) < limit:
        def rank(row):
            label = bucket(row)
            return (groups[label] / weights[label], hours[row['date'][:13]], styles[style(row)],
                    days[row['date'][:10]], len(row['context']), -int(row['date'][:10].replace('-', '')))
        best = min(pool, key=rank)
        pool.remove(best)
        selected.append(best)
        groups[bucket(best)] += 1
        days[best['date'][:10]] += 1
        hours[best['date'][:13]] += 1
        styles[style(best)] += 1
    return selected


def capture():
    extras = pull('qqbot_agent-extras-1', 'python3', '-B', '-c', EXTRAS)
    bridge = pull('qqbot_agent-bridge-1', 'node', '-e', BRIDGE)
    items = extras['items']
    voice = '\n'.join('- ' + item['text'] for item in items if item['sec'] == '说话')
    if not voice or voice not in bridge['effective'] or any(item['text'] not in bridge['effective'] for item in items if item['sec'] == '性格'):
        raise ValueError('桥接卡与当前说话或性格条目不一致，暂停采集')
    reference = {'captured': bridge['captured'], 'role': '鱼妹', 'raw': bridge['raw'], 'effective': bridge['effective'],
                 'voice': voice, 'growth': {'born': extras['born'], 'items': items}, 'source': 'bridge-file',
                 'systemFileMatches': True, 'degraded': False, 'configured': None}
    reference['hashes'] = {key: hashlib.sha256(reference[key].encode()).hexdigest() for key in ('raw', 'effective', 'voice')}
    reference['growth']['revision'] = persona.digest(reference['growth'])
    previous = [{'date': row['date'], 'place': row['place'], 'verdict': row['verdict'],
                 'lines': [clean(line) or '〔内容略〕' for line in row['lines']],
                 'context': [{'who': '鱼妹' if turn['who'] == '我' else '对方', 'text': clean(turn['text']) or '〔内容略〕'}
                             for turn in row.get('context', [])]} for row in extras['prior'] if row['verdict'] in ('like', 'unlike')]
    samples = pick(bridge['chats'], previous)
    if not samples:
        raise ValueError('没有符合条件的近期样本')
    for row in samples:
        row['id'] = persona.digest(row)[:16]
    stamp = datetime.datetime.fromtimestamp(bridge['captured'] / 1000, ZONE)
    batch = {'date': stamp.date().isoformat(), 'reference': persona.digest(reference),
             'history': persona.digest({'samples': previous}), 'samples': samples}
    batch['id'] = persona.digest(batch)[:16]
    folder = PRIVATE / stamp.strftime('%Y%m%d-%H%M%S')
    folder.mkdir(parents=True, mode=0o700)
    persona.save(folder / 'reference.json', reference)
    persona.save(folder / 'historical.json', {'samples': previous})
    persona.save(folder / 'recent.json', batch)
    render(folder / 'review.html', batch)
    print(folder)
    print('评选数', len(samples), dict(collections.Counter(bucket(row) for row in samples)))
    print('日期', dict(collections.Counter(row['date'][:10] for row in samples)))
    print('历史判断', dict(collections.Counter(row['verdict'] for row in previous)))


def render(path, batch):
    avatar = HERE.parents[1] / 'qq-bridge/assets/deepseek娘.png'
    template = (HERE / 'current_voice.html').read_text(encoding='utf-8')
    payload = json.dumps(batch, ensure_ascii=False).replace('<', '\\u003c')
    with path.open('x', encoding='utf-8') as output:
        output.write(template.replace('__AVATAR__', base64.b64encode(avatar.read_bytes()).decode()).replace('__BATCH__', payload))


def collect(batch, answers):
    if answers['batch'] != batch['id'] or batch['id'] != persona.digest({key: value for key, value in batch.items() if key != 'id'})[:16]:
        raise ValueError('评选结果和样本不属于同一批')
    by_id = {row['id']: row for row in batch['samples']}
    samples = []
    for key, verdict in answers['votes'].items():
        if key not in by_id or verdict not in ('like', 'unlike', 'unsure'):
            raise ValueError('未知的样本或选项')
        if verdict != 'unsure':
            samples.append({**by_id[key], 'verdict': verdict})
    return {'batch': batch['id'], 'reference': batch['reference'], 'samples': samples}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('capture')
    review = commands.add_parser('collect')
    review.add_argument('folder', type=Path)
    review.add_argument('answers', type=Path)
    if (args := parser.parse_args()).action == 'capture':
        capture()
        return
    batch = persona.read(args.folder / 'recent.json')
    if persona.digest(persona.read(args.folder / 'reference.json')) != batch['reference']:
        raise ValueError('参照已变化')
    reviewed = collect(batch, persona.read(args.answers))
    persona.save(args.folder / f"reviewed-{persona.digest(reviewed)[:12]}.json", reviewed)
    print('本地评选', dict(collections.Counter(row['verdict'] for row in reviewed['samples'])))


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except (ValueError, OSError, subprocess.TimeoutExpired, KeyError, TypeError) as error:
        raise SystemExit(str(error) if type(error) is ValueError else '本地采集或评选失败，请核对服务和文件格式') from None
