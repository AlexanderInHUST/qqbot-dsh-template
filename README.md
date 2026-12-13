<p align="center"><img src="docs/yumei.svg" width="100%" alt="星空下，小鱼游过一串对话气泡"></p>
<h1 align="center">鱼妹 · QQ 群友模板</h1>
<p align="center">自己决定什么时候开口，记得上次聊到哪儿，闲下来还能做个小游戏。</p>
<p align="center">
  <a href="docs/HANDBOOK.md">使用手册</a> ·
  <a href="docs/CONTINUITY.md">人格与分寸</a> ·
  <a href="docs/MEMORY-SQLITE.md">记忆与迁移</a> ·
  <a href="docs/SKILL-WORKSHOP.md">技能工坊</a> ·
  <a href="docs/PERSONA-REVIEW.md">语气盲评</a>
</p>

这是一个可以换角色的 QQ 群友模板。仓库提供示例人格、配置和测试数据，账号与称呼都是示例。想换个角色，从 [角色卡](roles/鱼妹.md) 和 [配置手册](docs/HANDBOOK.md#换人设) 开始。

> “上次那盆小花还活着吗？”
>
> 聊天时，鱼妹可以想起你们聊过的花。要是你们做过一个种花小游戏，她还能打开**这个聊天窗口**里的存档，看看还剩几滴水。前者来自记忆，后者来自已批准的技能，换个群不会带走这份存档。

## 从一条消息到一句回复

```mermaid
flowchart LR
    QQ[QQ 小号] <--> Gateway[SnowLuma]
    Gateway <--> Bridge[Bridge · 白名单与唤醒]
    Bridge <--> DSH[DSH · DeepSeek]
    Bridge <--> Memory[extras · 记忆与成长]
    DSH --> Browser[浏览器与桌面]
    Bridge --> Send[发前检查与排队]
    Send --> Gateway
    Bridge -. 委托与复核 .-> Opus[Opus 5.5]
    Bridge -. 已批准的程序 .-> JS[独立断网沙箱]
```

| 功能 | 新样例的设置 | 谁能看到什么 |
| :--- | :--- | :--- |
| 聊天与表达 | DeepSeek `high`，`speech.mode: off` | 聊天模型直接说话。不做二次改写；另开旁路比较也会产生模型请求。 |
| 记忆保密 | `memoryPrivacy.enabled: true` | 模型判断 0–4 级、听众与用途，程序核对范围。不会自动清除旧会话和备份。 |
| 长期记忆 | JSON 起步，SQLite 手动迁移 | extras 管理 14 类资料；角色卡、聊天会话、附件和技能存档各自保留。 |
| 语义召回 | 默认 `off` | 可选全文与向量混合召回。建索引会向 AIOHub 发送合格正文，`shadow` 和 `on` 还会发送查询。 |
| 技能工坊 | `tools.skills: false` | 开启后默认仅主人私聊与自由时间可用，目录和进度分开。群聊需显式授权，同群共用进度。 |

表中开关位于 `config/qq-bridge/config.json` 的 `socialV2` 下，存储与语义索引由 extras 单独控制。**旧实例不会自动套用新样例。** 聊天、记忆整理和会话压缩也可能把内容发给配置的模型服务。先确认参与者知情、供应商和费用，再开白名单。

## 首次部署

需要 Docker Compose v2、QQ 小号、DeepSeek Key，以及可合法使用的 SnowLuma `v1.14.22` 官方镜像。**先确认能取得 Compose 锁定的镜像**，上游镜像可能已不可用，本仓库不分发。第三方协议有账号风险，勿用主号，勿两处同时登录。

**1 · 准备配置** — 在仓库根目录执行。已有实例请跳到[升级与备份](#升级与备份)。

```bash
cp -n .env.example .env
cp -n config/qq-bridge/config.example.json config/qq-bridge/config.json
```

在 `.env` 填 `DEEPSEEK_API_KEY` 和 `SNOWLUMA_VNC_PASSWD`。工坊和向量索引还需要 `AIOHUB_API_KEY`；不使用中转服务时，也要核对记忆整理、压缩和备用模型的配置。不要提交 `.env`、本地配置、聊天回放或备份。

**2 · QQ 登录** — 先只启动协议端。

```bash
docker compose build
docker compose up -d snowluma
```

打开本机 `127.0.0.1:6081` 扫码，在 `127.0.0.1:5099` 设置 OneBot v11 的 accessToken。[登录详情](docs/HANDBOOK.md#qq-登录snowluma) · [配置清单](docs/HANDBOOK.md#配置)

**3 · 限定聊天范围** — 将 `config/qq-bridge/config.json` 中的 `__FILL_SNOWLUMA_TOKEN__` 换成刚设置的值。逐项核对 `ownerQQ`、`extraOwnerQQ`、`allow`、`homeGroups`、称呼和主动联系目标，按需填 `webSearch.apiKey`。检查 `config/extras.json` 与 `roles/鱼妹.md`，先只留自己的私聊。

```bash
scripts/preflight.sh --fix
docker compose up -d
docker compose ps
```

在本机 `127.0.0.1:3100` 选角色卡，确认模式为 `reserved2`。令牌获取见[访问说明](docs/HANDBOOK.md#访问)。DSH 在 `3080`，自由时间和聊天桌面分别在 `6080`、`6082`。这些入口只供本机使用，不要暴露到公网。

## 让她学一项技能

1. 确认 DSH 已注册 `aiohub-opus / claude-opus-5-5`，在控制台启用工坊并重启 DSH。JavaScript 程序还需开启文件功能。
2. 在主人私聊试试：“做个能攒水滴、下次接着种花的小花园？” DeepSeek 决定是否提出目标。工坊的总结、设计、实现、修正和复核只委托 Opus，失败不换模型。
3. 在「技能工坊」检查演练，自己试玩一步再批准。所有技能共用 `qq_skill_run`，不替换已有工具。
4. 想让她自己发现值得改进的地方？按[主动学习说明](docs/SKILL-WORKSHOP.md#主动学习)选择是否收集抽象难点、是否允许群聊贡献、是否夜间制作。默认只提建议，开启自动制作也只生成离线待审版，不自动发布。

**代码沙箱和浏览器是两套环境。** JS 在独立容器中运行，没有网络、密钥或聊天数据卷，限 0.5 CPU、192 MiB、32 个进程，每个任务最多 2 秒。公开数据只能由 Bridge 代读逐项批准的固定 HTTPS 地址。设 `workshop.publicRead: false` 可禁止申请，`workshop.domains` 可限制域名。详见[授权、限额与回退](docs/SKILL-WORKSHOP.md)。

## 升级与备份

- **先备份**：选维护窗口，停止写入，运行 `scripts/backup.sh`。保护八个持久卷、配置和登录态，确认能在隔离环境恢复。不要执行 `docker compose down -v`。
- **再升级**：保留原配置和角色卡，按差异合并，运行 `docker compose build && docker compose up -d`。检查称呼、旧记忆和未完成提醒，再单独决定是否[切换 SQLite](docs/MEMORY-SQLITE.md)。切换后不能用旧 JSON 直接回退。
- **避免串用**：模板与运行版的默认 Compose 项目名都是 `qqbot_agent`，还共用镜像标签和本机端口。不要在同一 Docker 环境直接并排启动。迁机看 [WSL 手册](docs/MIGRATION-WSL.md)。

## 开发与验证

在独立开发环境准备 Node.js、npm 和 Docker。首次运行会构建镜像、安装依赖；测试使用模拟数据，不需要 QQ 登录或真实 Key。

```bash
SNOWLUMA_VNC_PASSWD=offline-test DEEPSEEK_API_KEY=offline-test bash scripts/test-all.sh
(cd tools/replay-eval && python3 -m unittest test_persona)
(cd qq-bridge && node scripts/capability-report.mjs --skills)
```

[开发地图](CLAUDE.md) · [记忆预算](docs/MEMORY-BUDGETS.md) · [人格连续性设计](docs/PERSONA-CONTINUITY-DESIGN.md) · [升级细节](docs/HANDBOOK.md#升级和回滚)

<details>
<summary>离线交互设计稿 · 下载 HTML 后用浏览器打开</summary>

[记忆系统](docs/MEMORY-CORE-REVIEW.html) · [工具目录](docs/CAPABILITY-SYSTEM-REVIEW.html) · [技能工坊](docs/SKILL-WORKSHOP-REVIEW.html)

这些是设计时的方案和演示，不代表当前开关、已发布功能或实际用量。实际行为以代码、配置和操作手册为准。

</details>

基于 [qq-bridge](https://github.com/Derpyu520/qq-bridge)、[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 与 [Playwright MCP](https://github.com/microsoft/playwright-mcp)。 [许可和致谢](docs/HANDBOOK.md#许可和致谢)
