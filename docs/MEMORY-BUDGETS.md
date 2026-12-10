# 她记得的东西放在哪、各有多大

2026-12-10 写的。她对自己、对人、对外面的了解分在好几处，每处有自己的上限、淡掉的快慢、满了以后谁被挤掉。
以前出的事几乎都在两处的交界上：trait 和她自己的事共用一个上限，满了先挤掉她答应别人的事；人物卡按栏的顺序装字数，
了解先占满，在做、最近一条都没给她。这张表把它们摆在一起，`tools/health/check.py`（每天 06:30）照着它查哪处满了、
挤掉了什么、卡上丢了几条，结果在 `scripts/yumei-power.sh status` 的“每天自检”那行。

改上限前先看这张表：一处放大了，唤醒提示变长（花费），或者它和别的东西抢的位置也跟着变。
括号里是代码默认，前面是 config/extras.json 里现在的值。

## extras 的 memory.json（`memory.*`）

挤人只在同一个池子里挑最淡的一条（强度 = 0.5^(天数/半衰期)，聊到了算 hit，半衰期变长），挤掉的挪进存档，不删。

| 池子 | 里面是什么 | 上限 | 半衰期 | 唤醒时给多少 |
|---|---|---|---|---|
| 她自己的事 | subject self 的事实、印象（summary） | `maxSelf` 80 | 7 天，印象 ×4 | 和别的主体一起按相关度，每个主体 `recallPerSubject` 15 |
| 她说过的自己 | kind=trait（digest 记的“我说过我……”） | `maxTraits` 60（12-10 起单独） | `traitHalfLifeDays` 60 天 | 同上 |
| 见闻 | kind=log | `maxLogs` 300（30） | 夜里定 keep 0/1/2 → 1/4/14 天；没定的按 interest 2/5/14 天 | `recallLogs` 8，其中最新的 `recallRecentLogs` 4 |
| 主题 | kind=theme | `maxThemes` 200（80） | 21 天 × (1 + 0.5×(天数−1))，最多 6 倍 | `recallThemes` 3 |
| 主人叮嘱 | subject rules | `maxRules` 60，满了报错不挤 | 不淡 | 总给（按 scope） |
| 每个主人 | 阿明、阿红各一池 | `maxPerOwner` 300（100） | 180 天 | 每个主体 15 |
| 每个群友 | 只进人物卡，不给原文 | `maxPerSubject` 40 | 30 天；进了卡 `inboxDays` 4 天、没进卡 `inboxMaxDays` 14 天挪进存档 | 不给原文 |
| 每个群 | subject group:… | `maxPerSubject` 40 | 30 天 | 每个主体 15 |
| 每个聊天的文件 | kind=file | `maxFiles` 30 | `fileHalfLifeDays` 7 天 | `recallFiles` 3 |
| 存档 | 淡掉、挤掉、折成印象、进了卡、她自己忘掉的 | `archiveMax` 50000 | — | 不给；夜里主题、外面的人、成长记录回看时读 |

强度低于 0.03 的每晚挪进存档；她自己的事和群里强度低于 0.5 的折成印象（人和见闻不折）。

## 卡（每次唤醒按字数装）

| 卡 | 上限 | 字数不够时 |
|---|---|---|
| 主人的人物卡（extras/people.py） | 每栏条数 `people.sections`：了解 20 / 在做 6 / 约定 8 / 最近 8 / 相处 3；每条 `itemChars` 150；整张 `ownerMaxChars` 3000（700） | 按 相处 → 约定 → 在做 → 最近 → 了解 装（`KEEP_ORDER`），一栏里先丢旧的 |
| 群友的人物卡 | 了解 5 / 最近 2 / 相处 1；整张 `maxChars` 450，一次最多 `maxCards` 3 张、合计 `maxTotalChars` 1350 | 同上 |
| 熟悉的外面的人（figures.py） | 每栏 `secChars` 300；一次最多 `maxCards` 2 张、每张 `cardChars` 400 | 超了截断；`60 + 15×天数 + 15×上心的天数` 天没碰到挪进 faded |
| 成长档案（selfprofile.py） | 每栏 `secChars`（兴趣 1600、喜欢 800、说话 700…）、条数 `maxItems`（兴趣 16） | 改动让这栏超了就作废；到 80%（`trimFrom`）可以精简 |

## 一直留着的

- 成长记录 milestones.json、作品集（`artworksMax` 0）、日记和计划 life.json（`diaryKeep` / `planKeep` 0）。

## bridge 里的

- 她说过的自己的事 `selfClaims`（自洽核对用）：36 小时、最多 60 条。
- 留话 `socialV2.notes`：一共 60 条，每处画画 / 视频 5 条、捎话 3 条。
- 每个聊天的 recentMessages：存 200 条。

## DSH

- 会话压缩笔记：上下文 ≥10 万 token、安静 2 分钟压一次（`idleCompact`，技术群 15 万），笔记里只留聊天里有人交代的规矩、她说过什么事（不抄原话）。
- 会话记录文件（session.v4.jsonl.zstd）只往后加，压缩以后旧内容也留着，play 的一个会话两百来 MB，每天的备份因此变大。
