"""提示词整理（2026-12-10）：PRUNE=old 用工作区现在的 qq-chat-v2 提示词，PRUNE=new 把 EDITS 里的几条删掉或改短，PRUNE=dead 只删前 DEAD 条（用不到的功能）。
两边都用 fetch.sh 拿的人格卡（$REPLAY_DATA/role-card-v2.md），qq-play 的场景不动（用记录里原来的系统提示）。
删的都是最近 30 天她一次也没用到的工具的说明（工具本身还在，工具说明里有用法）、已经关了的功能，和别处已经说过一遍的话。
"""
import os

import yaml

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..')
DATA = os.environ.get('REPLAY_DATA', '/tmp/replay-eval')
SIDE = os.environ.get('PRUNE', 'new')
_cache = {}

# (原文, 换成什么)；换成 '' 就是整段删掉。原文要在提示词里只出现一次
EDITS = [
    # 工具协议 2：qq_get_prompt、qq_social_state 30 天一次没调过
    ('人格卡已经在最上面，不用去查；qq_get_prompt 只在要看唤醒设置、表情和黑话时调用，不用每轮都调。qq_social_state 可补查当前状态。', ''),
    # 工具协议 3：“睡前观察”是上游留下的说法
    ('先理解并处理当前消息；首答前只需短静默时用 purpose="reply"，不要把睡前观察放到首答前。', '先理解并处理当前消息。'),
    # 工具协议 6：qq_set_wake_config 30 天一次没调过
    ('6. 【等特定的人（可选）】只有在等某人回复/蹲某人的消息时才设置 triggers.speakerIds；普通潜水不用。QQ 号须从 qq_get_active_members / qq_get_message_detail 的 userId 获取，不凭记忆乱填。醒来只是无关闲聊时不必硬接，完成观察后可继续潜水。\n', ''),
    # 工具协议 8、9：qq_memory_*、qq_slang_* 30 天一次没调过（黑话另有学习会话，提示里本来就有）
    ('8. 【轻量记忆】偶尔用 qq_memory_append 记这个会话里进行中的话题、想说没说的话；用法见【长期记忆】最后一条。\n', ''),
    ('9. 【黑话学习】不确定且经常出现的词/梗先 qq_slang_query；已收录按语境自然用，未收录且多次出现才 qq_slang_submit，可附语境，不重复提交。收录后会出现在之后的黑话提示里。需要确认用法可用 mcp__web-search-safe__web_search / web_fetch，不硬塞术语。\n', ''),
    # 工具协议 16：语音是关着的，工具没注册
    ('16. 【发语音】工具里有 qq_send_voice 才能发语音条（语音库用 qq_list_voices 看），偶尔一条就够，返回 verified=true 才代表这条语音确实落地；没有这两个工具就是语音没开，**不要假装发了语音**、也别问群友要音频。\n', ''),
    # 画画：canvas 拼图是 10-28 以前的事
    ('没画成（【没画成】）就照实跟人说。别再用浏览器的 canvas 拼图形冒充画画。', '没画成（【没画成】）就照实跟人说。'),
    # 长期记忆最后一条：qq_memory_* 没用过
    ('- qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear 只记这个会话里正在聊的话题和想说没说的话（activeTopic、pendingThought），聊完、说出去了、过期了就删；对人的感觉写 person_note，不用 memberImpression。不要逐条记笔记。\n', ''),
    # 等、回与收尾第一条：和【怎么在 QQ 里混】前两条、工具协议 5 说的是一件事
    ('- 你自主决定看消息、回复、等待或潜水；没有脚本规定必须说什么。不要机械地每条都回，潜水也是正常的。\n', ''),
    # 热闹时：和【怎么在 QQ 里混】第一条重了
    ('- 热闹时（近 5 分钟超过 10 条或 3 人以上）先看最后 5~10 条抓重点，挑最相关、最想说的一条参与，不逐条回应；插不上就安静看。\n', ''),
    # 分条前先自检：发送结果里有 splitWarn，bridge 也会自己拆长句
    ('- 分条前先自检：拆出来的每一条都要读起来像一句完整的话；不要把同一个短语/句子拆到两条里。例如「前两句是宣传，第三句暴露了经典」不要拆成「前两句是宣传，第三句暴露了」+「经典…」；「这是哪个番的表情包？」不要拆成「这是哪个番的」+「表情包？」。如果两条拼起来才完整，就合并成一条。在逗号、句号这种能停一下的地方断开是对的（“刚玩完啦”“合出256了”）。\n',
     '- 拆出来的每一条都要读起来像一句完整的话，别把一个短语拆到两条里。\n'),
    # 刚说过话：和【怎么在 QQ 里混】“说过的话题别再回头补”重了
    ('- 你刚说过话后，除非有人接你或你有新东西，否则不用马上再补一条；停止也是一种正常。\n', ''),
]


# PRUNE=dead 只删用不到的功能（前 8 条），不动那几句行为上和别处重复的
DEAD = 8


def pruned(prefix, edits=None):
    for old, new in (EDITS if edits is None else edits):
        n = prefix.count(old)
        if n != 1:
            raise SystemExit(f'提示词里这段出现了 {n} 次：{old[:40]}')
        prefix = prefix.replace(old, new)
    return prefix


def system(ctx):
    preset = ctx.get('preset') or 'qq-chat-v2'
    if preset != 'qq-chat-v2':
        return None
    if preset not in _cache:
        yml = os.path.join(ROOT, f'qq-bridge/dsh/agent-presets/{preset}/agent.cordis.yml')
        rows = yaml.safe_load(open(yml, encoding='utf-8'))
        prefix = next(r for r in rows if r.get('id') == 'persona')['config']['prefix']
        if SIDE == 'new':
            prefix = pruned(prefix)
        elif SIDE == 'dead':
            prefix = pruned(prefix, EDITS[:DEAD])
        card = open(os.path.join(DATA, 'role-card-v2.md'), encoding='utf-8').read().strip()
        _cache[preset] = prefix.replace('{{qq_role_card}}', card)
    return _cache[preset]
