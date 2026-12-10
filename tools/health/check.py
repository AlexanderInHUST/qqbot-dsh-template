#!/usr/bin/env python3
"""每天看一次鱼妹这套东西有没有悄悄变差（2026-12-10）。

  python3 tools/health/check.py run       # 查一遍，写状态和明细
  python3 tools/health/check.py status    # 一行：上次查的结果（scripts/yumei-power.sh status 也带着）
  python3 tools/health/check.py install   # 装 systemd 用户定时器 yumei-health（每天 06:30，Persistent）

现有的告警只管“坏了”（收不到消息、报错私聊阿明），这个管“满了、被截掉了、在变大、一直在重启”：
  容器：有没有不在跑、在 Restarting 的（12-10 egress-proxy 被旧 pid 文件卡住一直重启）。
  记忆：各个池子离上限多远，这一天挤掉的有没有有用的；人物卡唤醒时丢了几条、丢的哪栏（12-10 阿明卡的在做、最近
        两周多一条都没给她）；成长档案每栏字数。在 extras 里跑 tools/health/extras_probe.py，只读。
        上限、半衰期、谁挤谁的那张表在 docs/MEMORY-BUDGETS.md。
  日志：bridge、extras 这一天里的换备用模型、看门狗、收消息卡住、拒答、发送失败、digest 失败、夜里整理没跑。
  备份：每天的超过 36 小时没备上、有失败；每天备份和会话记录的大小（只记，越过 1GB 才提）。
  花费：昨天比前 7 天的平均贵一倍以上（而且超过 ¥20）。
只记状态和明细，不往群里说、不私聊、不告诉她。状态在 ~/.config/yumei-health/status，明细（带记忆原文，600 权限）
在 ~/.cache/yumei-health/report-日期.json，留 30 份；history.jsonl 一天一行，看趋势用。
"""
import datetime
import json
import os
import re
import shlex
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
CONF = os.path.expanduser('~/.config/yumei-health')
CACHE = os.path.expanduser('~/.cache/yumei-health')
STATUS = os.path.join(CONF, 'status')
HISTORY = os.path.join(CONF, 'history.jsonl')
BACKUP_STATUS = os.path.expanduser('~/.config/yumei-backup/status')
KEEP_REPORTS = 30

# bridge 日志里这一天出现就要提的（模式, 说法）；数字是为了少报：偶尔一次的写 info
BRIDGE_WARN = [
    (r'换备用模型', '换过备用模型'),
    (r'\[看门狗\]', '看门狗动过手'),
    (r'\[收消息\]', '收消息卡住过'),
    (r'\[拒答\]', '被内容审核掐断过'),
    (r'Session not found', 'MCP 会话丢了（Session not found，要重建 dsh）'),
    (r'闲时压缩失败', '闲时压缩失败'),
    (r'分块存盘.*(失败|坏)', '分块存盘出错'),
]
BRIDGE_INFO = [
    (r'QQ 发送失败|部分成功', 'QQ 发送失败'),
    (r'自动重试', '工具参数写坏自动重试'),
    (r'秒没出字', '模型长时间没出字'),
    (r'图太大', '图太大缩过'),
    (r'话写成了文字没发出去', '话写成文字没发出去'),
]
EXTRAS_WARN = [(r'Traceback', 'extras 有未接住的异常')]
EXTRAS_INFO = [
    (r'\[digest\].*失败', 'digest 失败'),
    (r'换回默认模型', '维护模型调不通、换回 DeepSeek'),
    (r'再试一次长大', '长大那步重试过'),
]


def dc(*args, timeout=180, stdin=None):
    """docker compose，走 sg docker（定时器起的会话里 docker 组不一定生效，和 tools/replay-eval/fetch.sh 一样）。"""
    cmd = 'docker compose ' + ' '.join(shlex.quote(a) for a in args)
    return subprocess.run(['sg', 'docker', '-c', cmd], cwd=ROOT, capture_output=True, text=True, timeout=timeout,
                          input=stdin)


def within_day(lines, now):
    """日志行开头是“MM-DD HH:MM:SS”，没有年份：按今年算，比现在还晚的当去年。"""
    out = []
    for line in lines:
        m = re.match(r'(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)', line)
        if not m:
            continue
        mo, d, h, mi, s = map(int, m.groups())
        t = datetime.datetime(now.year, mo, d, h, mi, s)
        if t > now + datetime.timedelta(minutes=5):
            t = t.replace(year=now.year - 1)
        if now - t <= datetime.timedelta(days=1):
            out.append(line)
    return out


def count_patterns(lines, table):
    got = []
    for pat, label in table:
        n = sum(1 for x in lines if re.search(pat, x))
        if n:
            got.append(f'{label} {n} 次')
    return got


def read_logs(svc, path_fmt, now):
    days = [(now - datetime.timedelta(days=1)).strftime('%Y-%m-%d'), now.strftime('%Y-%m-%d')]
    paths = ' '.join(path_fmt.format(d) for d in days)
    r = dc('exec', '-T', svc, 'sh', '-c', f'cat {paths} 2>/dev/null', timeout=120)
    return within_day(r.stdout.splitlines(), now)


def check_containers(warn, info, rep):
    r = dc('ps', '-a', '--format', '{{.Service}}\t{{.State}}\t{{.Status}}')
    rows = [x.split('\t') for x in r.stdout.splitlines() if x.strip()]
    rep['containers'] = rows
    if r.returncode or not rows:
        warn.append('看不到容器（Docker 没开？）')
        return False
    for svc, state, status in rows:
        if state != 'running' or 'Restarting' in status:
            warn.append(f'{svc} {status}')
    return True


def check_memory(warn, info, rep):
    probe = open(os.path.join(HERE, 'extras_probe.py'), encoding='utf-8').read()
    r = dc('exec', '-T', 'extras', '/opt/extras/venv/bin/python', '-', stdin=probe, timeout=180)
    if r.returncode:
        warn.append('记忆没查成：' + (r.stderr or r.stdout).strip()[-160:])
        return
    data = json.loads(r.stdout)
    rep['memory'] = data
    warn += data['warn']
    info += data['info']


def check_logs(warn, info, rep, now):
    b = read_logs('bridge', '/opt/qq-bridge/state/logs/bridge-{}.log', now)
    e = read_logs('extras', '/data/logs/extras-{}.log', now)
    rep['logLines'] = {'bridge': len(b), 'extras': len(e)}
    warn += count_patterns(b, BRIDGE_WARN) + count_patterns(e, EXTRAS_WARN)
    info += count_patterns(b, BRIDGE_INFO) + count_patterns(e, EXTRAS_INFO)
    # 夜里 3 点的整理：今天 04:30 以后还没有这一行就是没跑（电脑关着的晚上第二天开机会补，那天也算没跑）
    if now.hour * 60 + now.minute >= 270:
        tag = f"[consolidate] {now.strftime('%Y-%m-%d')}:"
        if not any(tag in x for x in e):
            warn.append('今天夜里的整理没跑（extras 日志里没有 consolidate）')
    if not b:
        warn.append('bridge 这一天一行日志都没有')


def check_backups(warn, info, rep, now):
    rows = {}
    if os.path.exists(BACKUP_STATUS):
        for line in open(BACKUP_STATUS, encoding='utf-8'):
            p = line.split(' ', 4)
            if len(p) >= 4:
                rows[p[0]] = {'state': p[1], 'at': f'{p[2]} {p[3]}', 'rest': p[4].strip() if len(p) > 4 else ''}
    rep['backups'] = rows
    for kind, r in rows.items():
        if r['state'] == 'fail':
            warn.append(f'备份 {kind} 失败（{r["at"]}）')
    d = rows.get('daily')
    if not d:
        warn.append('没有每天备份的记录')
    else:
        age = now - datetime.datetime.strptime(d['at'], '%Y-%m-%d %H:%M')
        if age > datetime.timedelta(hours=36):
            warn.append(f'每天的备份 {int(age.total_seconds() // 3600)} 小时没备上了')


def du_mb(path):
    r = subprocess.run(['du', '-sm', path], capture_output=True, text=True)
    return int(r.stdout.split()[0]) if r.returncode == 0 and r.stdout else None


def check_sizes(warn, info, rep):
    sizes = {}
    daily = os.path.join(ROOT, 'backups/auto/每天')
    if os.path.isdir(daily):
        stamps = sorted(x for x in os.listdir(daily) if re.match(r'^\d{8}-\d{6}$', x))
        if stamps:
            sizes['dailyBackupMB'] = du_mb(os.path.join(daily, stamps[-1]))
    r = dc('exec', '-T', 'dsh', 'du', '-sm', '/data/dsh/sessions')
    if r.returncode == 0 and r.stdout.split():
        sizes['dshSessionsMB'] = int(r.stdout.split()[0])
    rep['sizes'] = sizes
    if (sizes.get('dailyBackupMB') or 0) > 1024:
        warn.append(f"每天的备份 {sizes['dailyBackupMB']}MB，过 1GB 了")


COST_JS = r'''
const ct=require("fs").readFileSync("/opt/qq-bridge/state/console-token","utf8").trim();
fetch("http://127.0.0.1:3100/api/tokens/series?hours=216&buckets=120",{headers:{"x-console-token":ct}})
 .then(r=>r.json()).then(d=>{const day={};for(const b of d.buckets||[]){const k=new Date(b.t+8*3600e3).toISOString().slice(0,10);
  day[k]=(day[k]||0)+b.cost;} console.log(JSON.stringify(day));}).catch(e=>{console.error(String(e));process.exit(1);});
'''


def check_cost(warn, info, rep, now):
    r = dc('exec', '-T', 'bridge', 'node', '-e', COST_JS, timeout=60)
    if r.returncode:
        info.append('花费没查成')
        return
    day = json.loads(r.stdout or '{}')
    y = (now - datetime.timedelta(days=1)).strftime('%Y-%m-%d')
    before = [v for k, v in day.items() if k < y][-7:]
    rep['cost'] = {'byDay': {k: round(v, 2) for k, v in day.items()}}
    if y in day and before:
        avg = sum(before) / len(before)
        rep['cost'].update(yesterday=round(day[y], 2), avg7=round(avg, 2))
        if day[y] > max(20, avg * 2):
            warn.append(f'昨天花了 ¥{day[y]:.1f}，前几天平均 ¥{avg:.1f}')


def write_status(state, warn, info, detail):
    os.makedirs(CONF, exist_ok=True)
    s = {'state': state, 'at': time.strftime('%Y-%m-%d %H:%M'), 'warn': warn, 'info': info, 'detail': detail}
    with open(STATUS, 'w', encoding='utf-8') as f:
        json.dump(s, f, ensure_ascii=False)
    return s


def run():
    now = datetime.datetime.now()
    warn, info, rep = [], [], {}
    if check_containers(warn, info, rep):
        for step in (lambda: check_memory(warn, info, rep), lambda: check_logs(warn, info, rep, now),
                     lambda: check_sizes(warn, info, rep), lambda: check_cost(warn, info, rep, now)):
            try:
                step()
            except Exception as e:  # noqa: BLE001 - 一项查不了别耽误别的
                warn.append(f'有一项没查成：{type(e).__name__} {str(e)[:120]}')
    check_backups(warn, info, rep, now)
    os.makedirs(CONF, exist_ok=True)
    os.makedirs(CACHE, mode=0o700, exist_ok=True)
    os.chmod(CACHE, 0o700)
    detail = os.path.join(CACHE, f"report-{now.strftime('%Y%m%d')}.json")
    fd = os.open(detail, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump({'at': now.isoformat(timespec='minutes'), 'warn': warn, 'info': info, **rep}, f, ensure_ascii=False, indent=1)
    reports = sorted(x for x in os.listdir(CACHE) if x.startswith('report-'))
    for old in reports[:-KEEP_REPORTS]:
        os.remove(os.path.join(CACHE, old))
    pools = {p['pool']: f"{p['n']}/{p['cap']}" for p in rep.get('memory', {}).get('pools', [])}
    with open(HISTORY, 'a', encoding='utf-8') as f:
        f.write(json.dumps({'at': now.strftime('%Y-%m-%d'), 'warn': len(warn), 'pools': pools, **rep.get('sizes', {}),
                            'cost': rep.get('cost', {}).get('yesterday')}, ensure_ascii=False) + '\n')
    s = write_status('warn' if warn else 'ok', warn, info, detail)
    print_status(s)
    for x in warn:
        print('  注意：' + x)
    for x in info:
        print('  记一下：' + x)
    return 0


def print_status(s):
    if s['state'] == 'ok':
        tail = f"都正常（{len(s['info'])} 件小事）" if s['info'] else '都正常'
        print(f"每天自检：{s['at']}  {tail}；细看 {s['detail']}")
    else:
        head = '；'.join(s['warn'][:3]) + ('…' if len(s['warn']) > 3 else '')
        print(f"每天自检（注意 {len(s['warn'])} 项）：{s['at']}  {head}；细看 {s['detail']}")


def status():
    if not os.path.exists(STATUS):
        print('每天自检：还没查过')
        return 0
    print_status(json.load(open(STATUS, encoding='utf-8')))
    return 0


def install():
    unit = os.path.expanduser('~/.config/systemd/user')
    os.makedirs(unit, exist_ok=True)
    open(os.path.join(unit, 'yumei-health.service'), 'w').write(
        f'[Unit]\nDescription=鱼妹每天自检\n[Service]\nType=oneshot\nWorkingDirectory={ROOT}\n'
        f'ExecStart=/usr/bin/python3 {HERE}/check.py run\nNice=10\n')
    # 06:30：3 点的整理、05:20 的备份和传网盘都完了；Persistent：WSL 关着错过了下次开机补跑
    open(os.path.join(unit, 'yumei-health.timer'), 'w').write(
        '[Unit]\nDescription=鱼妹每天自检\n[Timer]\nOnCalendar=*-*-* 06:30\nPersistent=true\n'
        'RandomizedDelaySec=300\n[Install]\nWantedBy=timers.target\n')
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', '--user', 'enable', '--now', 'yumei-health.timer'], check=True)
    subprocess.run(['systemctl', '--user', 'list-timers', 'yumei-health*', '--no-pager'])
    return 0


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if cmd not in ('run', 'status', 'install'):
        sys.exit('用法：python3 tools/health/check.py run|status|install')
    sys.exit({'run': run, 'status': status, 'install': install}[cmd]())
