"""只差提示词里的几段（2026-12-10，看删了 7 段以后说话口气变没变）。

两边都用记录里那一轮当时的系统提示（人格卡、别的规矩都一样）：PD=old 原样，PD=new 去掉 prune.py 里上线的那 7 段。
提示词里找不到的那段（记录比那段规矩还早）就不删，跑完在 stderr 里报一次有几轮少删了。
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import prune  # noqa: E402

SIDE = os.environ.get('PD', 'new')
EDITS = [e for e in prune.EDITS[:prune.DEAD] if 'qq_send_voice' not in e[0]]  # 上线的 7 段（语音那段留着）
_warned = set()


def system(ctx):
    if (ctx.get('preset') or 'qq-chat-v2') != 'qq-chat-v2':
        return None
    rp = sys.modules['__main__']  # replay.py
    hist = rp.project(rp.load(ctx['session']), ctx['scenario']['cut'])
    texts = [rp.text_of(m['content']) for _, m in hist if m['role'] == 'system']
    if not texts:
        return None
    text = texts[-1]
    if SIDE == 'old':
        return text
    missing = 0
    for old, new in EDITS:
        if text.count(old) == 1:
            text = text.replace(old, new)
        else:
            missing += 1
    if missing and ctx['scenario']['id'] not in _warned:
        _warned.add(ctx['scenario']['id'])
        print(f"  {ctx['scenario']['id']}：记录里的提示词少了 {missing} 段，没删", file=sys.stderr)
    return text
