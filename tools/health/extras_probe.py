"""在 extras 容器里跑（tools/health/check.py 用 stdin 喂进来），看她的记忆各处离上限多远、挤掉了什么、人物卡丢了几条。

只读，不改任何数据。打印一个 JSON：{pools, evicted, cards, profile, figures, warn, info}。
上限、半衰期、谁来挤的说明在 docs/MEMORY-BUDGETS.md，这里照着那张表一项一项算。
"""
import collections
import json
import sys
import time

sys.path.insert(0, '/opt/extras')
import memory  # noqa: E402
import people  # noqa: E402
import selfprofile  # noqa: E402
from store import home_groups, load_json, owner_subjects, state_path  # noqa: E402

DAY = 86400
now = time.time()
warn, info = [], []
mc = memory._cfg()
pc = people._cfg()
owners = set(owner_subjects())
entries = memory._load()["entries"]
archive = memory._load_archive()['entries']
pending = load_json(state_path('digest.json'), {}).get('pending', {})
if pending:
    oldest = max(now - item.get('first', now) for item in pending.values())
    failed = sum(1 for item in pending.values() if item.get('fails'))
    total = sum(item.get('count', 0) for item in pending.values())
    info.append(f'聊天整理待处理 {len(pending)} 处、{total} 条，最早 {int(oldest / 60)} 分钟前')
    if failed:
        warn.append(f'聊天整理有 {failed} 处在失败重试，检查翻页和模型服务')


def kind(e):
    return e.get('kind') or 'fact'


def pool_of(e):
    """和 memory.note 挤人时用的是同一种分法（见 memory.py 的 near / same）。"""
    s, k = e.get('subject', '?'), kind(e)
    if s == 'rules':
        return 'rules'
    if k == 'file':
        return 'files:' + s
    if k == 'theme':
        return 'themes'
    if k == 'log':
        return 'logs'
    if s == 'self':
        return 'traits' if k == 'trait' else 'self'
    if s in owners:
        return 'owner:' + s
    return ('friend:' if s.startswith('qq:') else 'group:') + s


CAPS = {'rules': mc['maxRules'], 'themes': mc['maxThemes'], 'logs': mc['maxLogs'], 'self': mc['maxSelf'],
        'traits': mc['maxTraits']}


def cap_of(pool):
    if pool in CAPS:
        return int(CAPS[pool])
    if pool.startswith('owner:'):
        return int(mc['maxPerOwner'])
    if pool.startswith('files:'):
        return int(mc['maxFiles'])
    return int(mc['maxPerSubject'])


count = collections.Counter(pool_of(e) for e in entries)
pools = []
for name in ['self', 'traits', 'logs', 'themes', 'rules'] + sorted(p for p in count if p.startswith('owner:')):
    pools.append({'pool': name, 'n': count.get(name, 0), 'cap': cap_of(name)})
for prefix in ('friend:', 'group:', 'files:'):
    rows = [(count[p], p) for p in count if p.startswith(prefix)]
    if rows:
        n, p = max(rows)
        pools.append({'pool': prefix + '*', 'n': n, 'cap': cap_of(p), 'fullest': p.split(':', 1)[1], 'subjects': len(rows)})
pools.append({'pool': 'archive', 'n': len(archive), 'cap': int(mc.get('archiveMax') or 50000)})
for p in pools:
    if p['cap'] and p['n'] >= p['cap'] * 0.95 and p['pool'] not in ('logs',):
        info.append(f"{p['pool']} {p['n']}/{p['cap']} 快满了")

# 这一天挤掉的：见闻按设计每天挤掉几十条（满了就挤最淡的），只看有用的
recent = [e for e in archive if e.get('archiveReason') == 'evicted' and float(e.get('archivedAt') or 0) > now - DAY]
by = collections.Counter(pool_of(e) for e in recent)
valuable = [e for e in recent if pool_of(e) in ('self', 'traits', 'rules', 'themes') or pool_of(e).startswith('owner:')
            or (pool_of(e) == 'logs' and e.get('keep') == 2)]
evicted = {'byPool': dict(by), 'valuable': [{'pool': pool_of(e), 'text': e['text'][:40]} for e in valuable[:8]]}
if valuable:
    warn.append(f"挤掉了 {len(valuable)} 条有用的（{'、'.join(sorted({pool_of(e) for e in valuable}))}）")

# 人物卡：唤醒时真正给她的那份丢了几条（主人在私聊、群友在家里的群里看，看得最全的地方）
cards = []
db = people.all_people()
available = {row['id'] for row in entries + archive if row.get('archiveReason') != 'forgot'}
references = [set(item['from']) for card in db.values() for item in card.get('items', [])
              if item.get('from') and people.alive(item, pc, now)]
partial = sum(not refs <= available for refs in references)
missing = sum(refs.isdisjoint(available) for refs in references)
if partial:
    info.append(f'人物卡依据不全 {partial} 条，其中 {missing} 条无法从活跃库或常规存档追溯')
homes = home_groups()
home_key = f"group:{sorted(homes)[0]}" if homes else None
for subject, p in db.items():
    if not p.get('items'):
        continue
    owner = subject in owners
    key = f"private:{subject[3:]}" if owner else home_key
    its = [i for i in p['items'] if people.alive(i, pc, now) and people.visible(i, key, homes)]
    if not its:
        continue
    out = people.render(p, key, owner=owner, cfg=pc, now=now, homes=homes)
    lost = collections.Counter(i['sec'] for i in its if i['text'] not in out)
    if owner or lost:
        cards.append({'subject': subject, 'owner': owner, 'chars': len(out), 'limit': int(pc['ownerMaxChars'] if owner else pc['maxChars']),
                      'items': len(its), 'lost': dict(lost)})
    if owner and (lost.get('在做') or lost.get('约定') or lost.get('最近')):
        warn.append(f"{subject} 的卡在做 / 约定 / 最近 有 {lost.get('在做', 0) + lost.get('约定', 0) + lost.get('最近', 0)} 条没给她")
    known = sum(1 for i in its if i['sec'] == '了解')
    if owner and known and lost.get('了解', 0) > known * 0.25:
        warn.append(f"{subject} 的卡了解丢了 {lost['了解']}/{known} 条")
friend_lost = sum(sum(c['lost'].values()) for c in cards if not c['owner'])
if friend_lost:
    info.append(f"群友的卡一共 {friend_lost} 条放不下")

# 成长档案：每栏字数、条数离上限
sc = selfprofile._cfg()
prof = load_json(state_path('self-profile.json'), {})
profile = []
for sec, lim in sc['secChars'].items():
    live = [i for i in prof.get('items', []) if i.get('sec') == sec and i.get('status') not in ('faded', 'removed')]
    chars = sum(len(i.get('text', '')) for i in live)
    row = {'sec': sec, 'chars': chars, 'charCap': int(lim), 'items': len(live), 'itemCap': sc['maxItems'].get(sec)}
    profile.append(row)
    if chars > lim:
        warn.append(f"成长档案 {sec} {chars}/{lim} 字，超了")
    elif chars >= lim * float(sc['trimFrom']):
        info.append(f"成长档案 {sec} {chars}/{lim} 字（到了能精简的线）")

fig = load_json(state_path('figures.json'), {})
fcards = fig.get('cards') or {}
fl = list(fcards.values()) if isinstance(fcards, dict) else fcards
figures = {'cards': len(fl), 'faded': sum(1 for c in fl if c.get('faded')),
           'love': dict(collections.Counter(str(c.get('love', 0)) for c in fl if not c.get('faded')))}

print(json.dumps({'pools': pools, 'evicted': evicted, 'cards': cards, 'profile': profile, 'figures': figures,
                  'warn': warn, 'info': info}, ensure_ascii=False))
