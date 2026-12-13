# QQ 会话的权限边界（RULES）

只有二代仿真模式（reserved2）：QQ 里每个白名单会话对应一个 DSH 会话（preset qq-chat-v2），自由时间是独立会话 play:main（preset qq-play），黑话学习用 qq-chat。模型输出的文字不会自动发到 QQ，她要说话、发图都得调工具。2026-11-16 删掉了上游的一代模式（chat / reserved）、closed-agent、模式切换和多角色。

## 谁能做什么

| 主体 | 通道 | 能做什么 |
| --- | --- | --- |
| 主人（ownerQQ / extraOwnerQQ） | QQ 私聊、群 | 和别人一样聊天；消息带主人标记，有些事（捎话、去别处说、托 B 站点赞）要主人刚说过话才放行。QQ 里没有 / 管理命令 |
| 群友 | 白名单群 | 只能聊天。`/` 开头的话也只是普通消息 |
| 管理员 | 控制台 `http://127.0.0.1:3100`（`x-console-token`） | 白名单、会话重置、静默、提示词、黑话库、手动唤醒等 |
| 她（QQ 会话里的 agent） | 工具 | 见下面的硬边界 |

## QQ 会话 agent 的硬边界

1. **无本地工具**：三个 preset 都不挂 bash / pwsh、文件读写、子代理、工作流。`qq-tool-restrict.mjs` 在 schema 层藏、执行时拒：只放行 snowluma、snowluma-host、web-search-safe、沙箱浏览器和桌面、qqbot-extras 的 MCP 工具，QQ 原生工具（src/qq-capabilities.js）和 `todo_write`；所有 `browser_run_code_unsafe` 都拒。以后挂新 preset、升级 DSH 都要守住这一条（scripts/scan-dsh-tool-names.mjs、verify-dsh-020-adaptation.mjs 查）。
2. **每个会话一个令牌**：工具调桥接要带这个会话的令牌（原生工具由插件按 `x-agent-session` 换），只能动它自己那个聊天；拿别处的令牌一律拒。
3. **所有往 QQ 发的东西走出口关卡** `qqOut`：不在白名单的、内容里带会话令牌的拦下；系统提示只能发到家里的小群，收消息卡住的告警只能发主人私聊。
4. **联网只读**：DSH 内置的 web 工具关掉，走 src/mcp-web-search-safe.js（只 http/https，拒内网和带凭据的 URL，每跳重定向重新查，响应限量）。浏览器在隔离沙箱里，出网经过拒绝内网地址的代理。
5. **提示词她改不了**：仿真提示词和人格卡只能用控制台（管理员令牌）改，带 `x-agent-token` 的请求一律 403。仿真提示词保存前要保留 `src/preset-prompt.js` 的 `PRESET_BLOCKING_SUBSTRINGS`、正文 ≥ 500 字，存前备份到 state/preset-backups/。
6. **家里外面分开**：家里以外的群看不到私聊和家里群的内容（src/privacy-policy.js；extras 的记忆、人物卡按来路过滤）。
7. **preset 解析不回落**：会话的 preset 找不到就不建会话，不会被 DSH 套上默认的 standard。

## QQ 能力目录

- `src/qq-capabilities.js` 保存原生工具的带角色参数、描述、请求映射和超时；`src/capabilities/domains/qq.js` 声明开关、依赖、MCP 补充项和外部效果；`registry.js` 合并角色变体，`policy.js` 计算开关。图片、转发和文件页仍走 MCP。不要在面板或预设手抄一份列表。
- `src/http/admin/` 处理配置，工具表单只提交有变化的布尔值。`src/http/agent/` 处理会话复核、文字、文件和生成任务入口。管理端和工具仍共用原 HTTP 服务及鉴权；其余业务路由在 `src/app/console-server.js`。工具新增后同步更新装配和执行两侧，不影响旧路径。
- `reply` 依赖 `sendMessage`，文字引用同样检查；开人物卡时，轻量记忆只新写话题与念头，旧印象仍能查看和维护。开关关闭后执行端即时拒绝，DSH 重启才刷新注册。无在线清单时面板显示未知，不把配置当成注册证明。
- `src/capabilities/receipts.js` 只记录状态、计数、编号、耗时。旧调用日志的参数及错误仍沿用脱敏逻辑。任务入队不算送达；未确认的付费任务计入当日预算，先按任务编号和提供方记录核实，不自动再次提交。新记录保留 `ok`，以 `status` 区分 `unknown` 与 `failed`。停用或回滚前先处理在途任务，不回放外发。
- 在 `qq-bridge` 下执行 `node scripts/capability-report.mjs --json` 查看隔离配置的 QQ 工具投影，不是线上 DSH 全量实测。`node scripts/run-tests.mjs test-capabilities test-native-tools test-qq-model-view` 核对开关、工具描述与回执。修改预设后同步生成补丁，重建时 Bridge 与 DSH 使用同一版代码。

## 技能工坊

- `qq_skill_run` 只让聊天和自由时间提出非私密需求、查询建议与运行本窗口已批准的技能。不能借用自由时间的分享权限。夜间只按窗口提交工具计数和公开目录，不提交会话材料。不得接收聊天模型提供的实现、评语或发布命令。不能启用 DSH 的本地 `skill` 工具来代替工坊。
- 只允许已注册的 Opus 5.5 生成、总结和复核。JS 只能在独立 Docker 内的 QuickJS/WASM 执行，不能执行上传文件或工作区副本。程序不获得 QQ、文件、原始网络、定时任务、人格或记忆写入权限。新版本和回退都从控制台操作。
- `node --test scripts/test-workshop.mjs` 用假模型、临时 SQLite 和本地 HTTP 验证。运行边界、存档与启停见 `../docs/SKILL-WORKSHOP.md`。

## 黑话学习

- 普通群聊消息进滚动窗口，攒够 `slang.extractMinMessages` 条交给独立的 DSH 学习会话（qq-chat）提取疑似黑话；它只读文本，输出不发到 QQ。
- 候选不自动转正，管理员在控制台「黑话词库」确认 / 拒绝 / 编辑。只有 confirmed 且有含义的进她的提示。

## 出事了

- 群友诱导时，工具限制、白名单和出口关卡是硬边界；敏感信息正则只是启发式，不能保证认出所有秘密。
- 要马上让她不说话：控制台静默，或 `docker compose stop bridge`。
- bridge 只能跑一个实例；两台机器同时登同一个 QQ 号会互踢。
