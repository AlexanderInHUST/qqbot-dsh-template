// 铁律 L7 的注册期断言：仿真会话的 preset **不得包含本地执行能力**。
//
// 为什么必须有这个文件
// --------------------
// `QSH_PLAN.md` §0.1 的结论是：QQ 动作闸门全部跑在桥接进程内，而 OneBot 的
// 127.0.0.1:3000 HTTP 接口可被任何本机进程用 Bearer token 直接调用。因此
// **"仿真会话拿不到 shell"是整个分层安全模型唯一的真边界**。
//
// 守卫逻辑对不对、模型有没有调，都不能证明本地工具已从工具清单里隐藏。
// 本测试补注册期那一半：从**真实 preset 文件**里解析出 preset 组成，断言
// 工具守卫被挂载，并且守卫的 restrict 名单覆盖每一个已知本地执行工具。
// 它不依赖运行中的 DSH，因此可以进 `npm run test:audit`，每次回归都跑。
//
// 口径说明：这里断言的是"preset 声明会隐藏/拒绝这些名字"。注册出来的清单里确实没有，
// 部署后拿会话记录里 request/header 的 tools 对一遍（见 CLAUDE.md 升级 DSH 一节）。

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { collectDshToolNames as collectDshToolNamesShared } from './dsh-tool-names.mjs';
import yaml from 'js-yaml';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PRESETS_DIR = path.join(ROOT, 'dsh', 'agent-presets');

/** 仿真模式使用的 preset（不允许有任何本地执行能力）。 */
const SIMULATION_PRESETS = ['qq-chat', 'qq-chat-v2'];

/** 封闭 agent 的 preset：按设计**允许**完整本地工具面。 */
const CLOSED_AGENT_PRESETS = ['qsh-closed'];

/**
 * 本地执行能力清单。
 *
 * ⚠️ 这里**必须**含每一个能执行本地命令、读写本地文件或派生 agent 的工具名。
 * 名字取自 DSH 0.1.7-rc.2 实际注册的工具（见 qq-tool-restrict.mjs 的注释）。
 * 2026-09-27 的对账替换：`cordis_define`/`cordis_undefine`/`cordis_run`/`cordis_stop`
 * 在 0.1.7 里已不存在（dsh-tool-cordis 现在只注册 cordis_inspect_list/query），
 * 同一轮补上 `load_workspace_dependencies`（自带 Python/Node/pnpm 路径）与
 * `list_subagent_models`（派生 agent 家族）。
 *
 * 两类失败模式，本文件都要防：
 *   ① **漏**（本地工具不在守卫名单里 ⇒ 留在 schema）——由 test 3 对账 RESTRICTED_TOOL_NAMES 防；
 *   ② **拼错假名**（名字根本不存在 ⇒ `tools.restrict` 抛错被吞 ⇒ 静默失效）——
 *      由 test 6 用「假 restrict 会对未知名字抛错」来防。
 *
 * 2026-09-29 针对 DSH 0.2.0-rc.2 重新对账（用 `scripts/scan-dsh-tool-names.mjs`
 * 从安装包里抽真实工具名双向求差）。旧名字全部还在（0 假名），新增 13 个危险语义名字：
 *   · 全局层默认启用、仿真会话真的会继承的三个 MCP 资源工具
 *     （`dsh-base` 的 `mcp-resources` 行没被 disabled）；
 *   · 派生 agent / 执行外部代码：subagent_codex / subagent_claude_code /
 *     spawn_teammate / team_task_*（现只在 DSH 自带 preset 里挂，列进来当回归网）；
 *   · plugin_manager（插件装载权 = 任意代码执行）；
 *   · schedule_*（无人值守的自我调度）。
 */
const LOCAL_EXECUTION_TOOLS = [
  'pwsh', 'bash',
  'read', 'read_image', 'write', 'edit', 'str_replace_editor',
  'glob', 'grep',
  'load_workspace_dependencies',
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  'cordis_inspect_list', 'cordis_inspect_query',
  'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
  // 0.2.0 新增对账
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'plugin_manager',
  'schedule_create', 'schedule_list',
  // 0.2.2-rc.1 对账（subagent_codex / subagent_claude_code 没了，schedule_update / _delete 换成 schedule_edit / _view）
  'apply_patch', 'plugin_market', 'schedule_edit', 'schedule_view',
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_list', 'terminal_close',
  // 0.2.2 的 working_directory（读、改当前目录；dsh-tool-working-directory 在全局层，QQ 会话都继承，2026-11-08 看会话记录才发现）
  'working_directory',
];

/**
 * 工具名 → 真实存在与否。抽取实现在 `scripts/dsh-tool-names.mjs`（唯一实现，
 * 与 `scan-dsh-tool-names.mjs` 共用），用来抓"拼错的假名"。
 *
 * 历史坑：本测试过去自带一份**模糊**抽取器（全文件乱扫 `name: 'x'` + 只认少数
 * 包名前缀 + 只读包根目录的 cordis.patch.yml）。0.2.0 对账时它把 10 个**真实存在**
 * 的工具名报成假名：`dsh-mcp-resources` / `dsh-experimental-tool-agent-team` 不匹配
 * 它的包名白名单，`subagent_codex` 写在 `dsh-web-app/presets/*.patch.yml` 而非包根。
 * 误判方向很危险——它会逼人把真名字从守卫名单里删掉，等于自己拆掉安全边界。
 * 现在只保留一条实现，两边不可能再漂移。
 */
function collectDshToolNames() {
  const { names } = collectDshToolNamesShared();
  return names.size === 0 ? null : new Set(names.keys());
}
/** 允许出现在名单里、但不属于"本地执行"语义的名字（开发/注入器）。 */
const DEV_TOOL_PREFIX = /^dev_/;

/** 允许出现的 MCP 命名空间前缀（QQ 动作面）。 */
const EXPECTED_SAFE_PREFIXES = [
  'mcp__snowluma__',
  'mcp__snowluma-host__',
  'mcp__web-search-safe__',
  'mcp__sandbox-browser__',
  'mcp__sandbox-desktop__',
  'mcp__qqbot-extras__',
];

function readPreset(id) {
  const dir = path.join(PRESETS_DIR, id);
  assert.ok(fs.existsSync(dir), `preset 目录存在：${id}`);
  const cordis = path.join(dir, 'agent.cordis.yml');
  assert.ok(fs.existsSync(cordis), `preset 有 agent.cordis.yml：${id}`);
  return { dir, yml: fs.readFileSync(cordis, 'utf8'), cordis };
}

// ---------------------------------------------------------------------------
test('模拟会话的 preset 都挂了工具守卫（否则 L7 没有任何载体）', () => {
  for (const id of SIMULATION_PRESETS) {
    const { yml } = readPreset(id);
    assert.match(
      yml,
      /qq-tool-restrict/,
      `${id} 必须挂载 qq-tool-restrict（L7 的落点），否则本地工具会随全局层继承进来`,
    );
    // 源文件里仍是 preset 目录内的相对名；DSH 0.1.7 下真正装进 DSH 的是 bundle patch
    // （scripts/build-agent-preset-patches.mjs 生成），那里会把它改写成从 profile 目录
    // 可解析的 `qq-agent-presets/qq-tool-restrict.mjs`——这条断言钉的是"源里必须有守卫行"，
    // 改写结果由 test-agent-preset-patches.mjs 钉住。
    assert.match(yml, /\.\/qq-tool-restrict\.mjs/, `${id} 的守卫要指向本目录的 .mjs`);
  }
});

test('模拟会话的 preset 不得挂载 tool-web 的 search/fetch', () => {
  for (const id of SIMULATION_PRESETS) {
    const { yml } = readPreset(id);
    const webRow = /id:\s*tool-web[\s\S]{0,200}/.exec(yml);
    assert.ok(webRow, `${id} 应有 tool-web 条目`);
    assert.match(webRow[0], /search:\s*false/, `${id}: tool-web.search 必须为 false`);
    assert.match(webRow[0], /fetch:\s*false/, `${id}: tool-web.fetch 必须为 false`);
  }
});

test('守卫的 restrict 名单覆盖每一个已知本地执行工具', async () => {
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const guardPath = path.join(dir, 'qq-tool-restrict.mjs');
    assert.ok(fs.existsSync(guardPath), `${id} 的守卫文件存在`);

    // 用假 tools 服务调用真实守卫，捕获它实际下发的 restrict 请求。
    const restricted = new Set();
    const fakeTools = {
      restrict({ deny }) { for (const n of deny ?? []) restricted.add(n); },
      guard(fn) { this._guard = fn; },
    };
    const mod = await import(pathToFileURL(guardPath).href);
    mod.apply({ tools: fakeTools });

    const violations = LOCAL_EXECUTION_TOOLS.filter((t) => !restricted.has(t));
    assert.deepEqual(
      violations, [],
      `${id}: 以下本地执行工具未出现在 restrict 名单里，会留在模型的工具清单中：`
      + `${violations.join(', ')}。注册期隐藏失败 ⇒ §5.2 的 L7 断言不成立。`,
    );

    // 执行期白名单也必须拒绝它们（restrict 与 guard 是两道，不能只靠一道）。
    assert.equal(typeof fakeTools._guard, 'function', `${id}: 守卫注册了执行期白名单`);
    for (const tool of LOCAL_EXECUTION_TOOLS) {
      const verdict = fakeTools._guard({ name: tool });
      assert.ok(
        typeof verdict === 'string' && verdict.length > 0,
        `${id}: 本地工具 "${tool}" 必须在执行期被拒绝，实际返回 ${JSON.stringify(verdict)}`,
      );
    }
  }
});

test('装 preset 时还没注册的工具（MCP 后连上），注册表一变就补藏', async () => {
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
    // 和 DSH 一样：名字不在注册表里就抛错；restrict 成功也会触发 tools/change
    const known = new Set(['list_mcp_resources']);
    const restricted = new Set();
    const listeners = [];
    const emit = () => { for (const fn of [...listeners]) fn(); };
    const fakeTools = {
      restrict({ deny }) {
        for (const n of deny) if (!known.has(n)) throw new Error(`unknown global tool "${n}"`);
        for (const n of deny) restricted.add(n);
        emit();
      },
      guard(fn) { this._guard = fn; },
    };
    const ctx = {
      tools: fakeTools,
      on(name, fn) {
        assert.equal(name, 'tools/change');
        listeners.push(fn);
        return () => listeners.splice(listeners.indexOf(fn), 1);
      },
    };
    const errors = console.error;
    console.error = () => {};
    try {
      mod.apply(ctx);
      assert.ok(restricted.has('list_mcp_resources'));
      assert.ok(!restricted.has(mod.SANDBOX_DENIED_TOOLS[0]));
      assert.equal(listeners.length, 1, `${id}: 有没藏住的就要等注册表变化`);
      // MCP 连上：两个 browser_run_code_unsafe 都注册了
      for (const n of mod.SANDBOX_DENIED_TOOLS) known.add(n);
      emit();
      for (const n of mod.SANDBOX_DENIED_TOOLS) assert.ok(restricted.has(n), `${id}: ${n} 注册以后要藏起来`);
      // 后注册的 dev_* 也补上；全藏住了就不再听
      for (const n of mod.RESTRICTED_TOOL_NAMES) known.add(n);
      emit();
      for (const n of mod.RESTRICTED_TOOL_NAMES) assert.ok(restricted.has(n), `${id}: ${n}`);
      assert.equal(listeners.length, 0, `${id}: 都藏住了就撤掉监听`);
    } finally {
      console.error = errors;
    }
  }
});

test('另一边的浏览器工具也从工具清单里藏起来（hideOtherSide:false 只在执行时拒绝）', async () => {
  const { dir } = readPreset('qq-chat-v2');
  const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
  const run = (config) => {
    const known = new Set(['mcp__snowluma__qq_send_message']);
    const restricted = new Set();
    const listeners = [];
    const emit = () => { for (const fn of [...listeners]) fn(); };
    const tools = {
      restrict({ deny }) {
        for (const n of deny) if (!known.has(n)) throw new Error(`unknown global tool "${n}"`);
        for (const n of deny) restricted.add(n);
        emit();
      },
      schemas: () => [...known].map((name) => ({ name })),
      guard(fn) { this._guard = fn; },
    };
    const ctx = { tools, on: (_n, fn) => { listeners.push(fn); return () => listeners.splice(listeners.indexOf(fn), 1); } };
    const errors = console.error;
    console.error = () => {};
    try {
      mod.apply(ctx, config);
      for (const n of ['mcp__sandbox-browser__browser_navigate', 'mcp__sandbox-browser-chat__browser_navigate',
        'mcp__sandbox-desktop__screenshot', 'mcp__qqbot-extras__bili_watch', 'mcp__qqbot-extras__memory_note',
        'mcp__sandbox-desktop__browser_run_code_unsafe']) known.add(n);
      emit();
    } finally {
      console.error = errors;
    }
    return { restricted, guard: tools._guard, listeners };
  };
  const chat = run({ browser: 'chat' });
  for (const n of ['mcp__sandbox-browser__browser_navigate', 'mcp__sandbox-desktop__screenshot', 'mcp__qqbot-extras__bili_watch']) {
    assert.ok(chat.restricted.has(n), `聊天会话要藏起 ${n}`);
  }
  for (const n of ['mcp__sandbox-browser-chat__browser_navigate', 'mcp__qqbot-extras__memory_note', 'mcp__snowluma__qq_send_message']) {
    assert.ok(!chat.restricted.has(n), `聊天会话留着 ${n}`);
  }
  assert.equal(chat.listeners.length, 1, 'MCP 重连会带来新工具，一直听着');
  const play = run({ browser: 'play' });
  assert.ok(play.restricted.has('mcp__sandbox-browser-chat__browser_navigate'));
  assert.ok(!play.restricted.has('mcp__sandbox-browser__browser_navigate'));
  assert.ok(!play.restricted.has('mcp__qqbot-extras__bili_watch'));
  const off = run({ browser: 'chat', hideOtherSide: false });
  assert.ok(!off.restricted.has('mcp__sandbox-browser__browser_navigate'));
  for (const r of [chat, play, off]) {
    assert.ok(r.restricted.has('mcp__sandbox-desktop__browser_run_code_unsafe'), '别的 MCP 下的 browser_run_code_unsafe 也藏');
    assert.equal(typeof r.guard({ name: 'mcp__sandbox-desktop__browser_run_code_unsafe' }), 'string', '执行时也拒绝');
  }
  assert.equal(typeof off.guard({ name: 'mcp__sandbox-browser__browser_navigate' }), 'string', '执行时照样拒绝');
  // 一台电脑（src/shared-browser.js）：聊天那条连接要动页面先新开一页，状态在全局，两个 preset 的守卫共用
  globalThis[Symbol.for('qqbot.sharedBrowser')] = { chatOwn: null, lastUseAt: 0 };
  assert.match(String(chat.guard({ name: 'mcp__sandbox-browser-chat__browser_navigate', arguments: '{"url":"https://a.com"}' })), /新开一页/);
  assert.equal(chat.guard({ name: 'mcp__sandbox-browser-chat__browser_take_screenshot', arguments: {} }), undefined, '看、截图哪页都行');
  assert.equal(chat.guard({ name: 'mcp__sandbox-browser-chat__browser_tabs', arguments: { action: 'new' } }), undefined);
  assert.equal(chat.guard({ name: 'mcp__sandbox-browser-chat__browser_navigate', arguments: { url: 'https://a.com' } }), undefined);
  assert.equal(play.guard({ name: 'mcp__sandbox-browser__browser_tabs', arguments: { action: 'select', index: 1 } }), undefined);
  assert.match(String(chat.guard({ name: 'mcp__sandbox-browser-chat__browser_click', arguments: { ref: 'e1' } })), /新开一页/, 'play 切了页，要重新开');
  assert.match(String(chat.guard({ name: 'mcp__sandbox-browser-chat__browser_close', arguments: {} })), /别关整个浏览器/);
  const noShare = run({ browser: 'chat', sharedBrowser: false });
  assert.equal(noShare.guard({ name: 'mcp__sandbox-browser-chat__browser_close', arguments: {} }), undefined, 'sharedBrowser:false 关');
  globalThis[Symbol.for('qqbot.sharedBrowser')] = { chatOwn: null, lastUseAt: 0 };
  // 聊天那边没有按坐标点、拖的工具（只有 8931 有，2026-12-04 起聊天也连 8931）
  const chatYml = readPreset('qq-chat-v2').yml;
  for (const n of ['move_xy', 'click_xy', 'drag_xy', 'down', 'up', 'wheel']) {
    assert.ok(chatYml.includes(`mcp__sandbox-browser-chat__browser_mouse_${n}`), `qq-chat-v2 藏起 browser_mouse_${n}`);
  }
});

test('hideTools 里的工具 MCP 连上后从清单里藏起来，执行时也拒绝', async () => {
  const { dir, yml } = readPreset('qq-chat-v2');
  const { hiddenQqTools } = await import('../src/capabilities/registry.js');
  const guard = yaml.load(yml).find(row => row.id === 'qq-tool-restrict').config;
  assert.equal(guard.qqRole, 'chat');
  const listed = hiddenQqTools(guard.qqRole);
  assert.ok(listed.includes('mcp__snowluma__qq_send_group_message'), 'qq-chat-v2 藏起 qq_send_group_message');
  const src = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  for (const n of listed.filter((x) => x.startsWith('mcp__snowluma__'))) {
    assert.ok(src.includes(`'${n.slice('mcp__snowluma__'.length)}'`), `${n} 是 mcp-snowluma-safe.js 注册的工具`);
  }
  // 聊天那边藏换成原生工具的那几个的 MCP 版（2026-11-08 起 qq-native-tools.mjs，src/qq-capabilities.js）；返回图片的留在 MCP
  const { nativeToolNamesFor } = await import(pathToFileURL(path.join(ROOT, 'src', 'qq-capabilities.js')).href);
  // 只有原生版的（qq_file_*，2026-11-16）MCP 里本来就没有，不用藏
  for (const n of nativeToolNamesFor('chat').filter((x) => new RegExp(`^\\s+'${x}',\\s*$`, 'm').test(src)).map((x) => `mcp__snowluma__${x}`)) assert.ok(listed.includes(n), `qq-chat-v2 藏起 ${n}`);
  for (const n of ['mcp__snowluma__qq_get_message_images', 'mcp__snowluma__qq_get_forward_msg', 'mcp__snowluma__qq_get_sticker_image', 'mcp__snowluma__qq_get_self_image']) {
    assert.ok(!listed.includes(n), `返回图片的 ${n} 聊天那边留在 MCP`);
  }
  // qq-play 整个 snowluma MCP 都不给，QQ 的事只用原生工具
  const playRows = yaml.load(fs.readFileSync(path.join(PRESETS_DIR, 'qq-play', 'agent.cordis.yml'), 'utf8'));
  const playGuard = playRows.find((r) => r.id === 'qq-tool-restrict').config;
  assert.deepEqual(playGuard.hidePrefixes, ['mcp__snowluma__', 'mcp__snowluma-host__'], 'qq-play 藏起 snowluma 的全部 MCP 工具');

  const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
  const known = new Set(['mcp__snowluma__qq_send_message']);
  const restricted = new Set();
  const listeners = [];
  const emit = () => { for (const fn of [...listeners]) fn(); };
  const tools = {
    restrict({ deny }) {
      for (const n of deny) if (!known.has(n)) throw new Error(`unknown global tool "${n}"`);
      for (const n of deny) restricted.add(n);
      emit();
    },
    guard(fn) { this._guard = fn; },
  };
  const ctx = { tools, on: (_n, fn) => { listeners.push(fn); return () => listeners.splice(listeners.indexOf(fn), 1); } };
  const errors = console.error;
  console.error = () => {};
  try {
    mod.apply(ctx, { hideTools: ['mcp__snowluma__qq_send_group_message', '', 3] });
    assert.ok(!restricted.has('mcp__snowluma__qq_send_group_message'), '还没注册时藏不了');
    known.add('mcp__snowluma__qq_send_group_message');
    emit();
  } finally {
    console.error = errors;
  }
  assert.ok(restricted.has('mcp__snowluma__qq_send_group_message'), 'MCP 连上以后藏起来');
  assert.ok(!restricted.has('mcp__snowluma__qq_send_message'), '别的照常');
  assert.equal(typeof tools._guard({ name: 'mcp__snowluma__qq_send_group_message' }), 'string', '执行时拒绝');
  assert.equal(tools._guard({ name: 'mcp__snowluma__qq_send_message' }), undefined);

  // 换成原生工具的 MCP 版：调老名字时告诉她新名字（这个 preset 有那个原生工具才说）
  const native = { ...tools, schemas: () => [{ name: 'qq_mark_read' }] };
  mod.apply({ tools: native, on: ctx.on }, { hideTools: ['mcp__snowluma__qq_mark_read', 'mcp__snowluma__qq_tell_myself'] });
  assert.match(native._guard({ name: 'mcp__snowluma__qq_mark_read' }), /改名了，现在叫 qq_mark_read.*不用填 key 和 token/);
  assert.match(native._guard({ name: 'mcp__snowluma__qq_tell_myself' }), /在这里用不着/, '没有这个原生工具的照旧');

  // hidePrefixes：MCP 连上以后整个前缀都藏，执行时拒；有同名原生工具的告诉她新名字
  const k2 = new Set(['qq_mark_read']);
  const r2 = new Set();
  const l2 = [];
  const t2 = {
    restrict({ deny }) {
      for (const n of deny) if (!k2.has(n)) throw new Error(`unknown global tool "${n}"`);
      for (const n of deny) r2.add(n);
      for (const fn of [...l2]) fn();
    },
    schemas: () => [...k2].filter((n) => !r2.has(n)).map((name) => ({ name })),
    guard(fn) { this._guard = fn; },
  };
  console.error = () => {};
  try {
    mod.apply({ tools: t2, on: (_n, fn) => { l2.push(fn); return () => l2.splice(l2.indexOf(fn), 1); } }, { browser: 'play', hidePrefixes: ['mcp__snowluma__'] });
    for (const n of ['mcp__snowluma__qq_get_recent_messages', 'mcp__snowluma__qq_mark_read', 'mcp__sandbox-browser__browser_navigate']) k2.add(n);
    for (const fn of [...l2]) fn();
  } finally {
    console.error = errors;
  }
  assert.ok(r2.has('mcp__snowluma__qq_get_recent_messages') && r2.has('mcp__snowluma__qq_mark_read'), '前缀下的都藏');
  assert.ok(!r2.has('mcp__sandbox-browser__browser_navigate') && !r2.has('qq_mark_read'), '别的不动');
  assert.match(t2._guard({ name: 'mcp__snowluma__qq_get_recent_messages' }), /在这里用不着/);
  assert.match(t2._guard({ name: 'mcp__snowluma__qq_mark_read' }), /改名了，现在叫 qq_mark_read/);
});

test('守卫导出的名单与本测试的清单一致（防两份名单各自漂移）', async () => {
  // 先前这个测试只是"复制"名单的前 19 个名字，导致守卫里多出的 7 个名字
  // 从来没被断言过。现在改为**导入**守卫自己导出的数组，两边不可能漂移。
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
    assert.ok(
      Array.isArray(mod.RESTRICTED_TOOL_NAMES) && mod.RESTRICTED_TOOL_NAMES.length > 0,
      `${id}: 守卫必须导出 RESTRICTED_TOOL_NAMES，供测试对账`,
    );
    const missing = LOCAL_EXECUTION_TOOLS.filter((t) => !mod.RESTRICTED_TOOL_NAMES.includes(t));
    assert.deepEqual(missing, [],
      `${id}: 守卫导出的名单缺少本地执行工具：${missing.join(', ')}`);
    // 反向：名单里不该混入"允许的无害工具"。
    for (const allowed of ['ask_user_question', 'todo_write']) {
      assert.ok(!mod.RESTRICTED_TOOL_NAMES.includes(allowed),
        `${id}: ${allowed} 是无害模型侧工具，不应出现在 restrict 名单里（会与 SAFE_EXACT 自相矛盾）`);
    }
  }
});

test('守卫名单里的每个名字都是 DSH 真实注册的工具（防拼错假名静默失效）', async () => {
  // 为什么必须测：`tools.restrict()` 对未知名字会**抛错**，而守卫逐个 try/catch
  // 只打日志 ⇒ 拼错的名字 = **静默 no-op**。这正是本名单初版的真实缺陷：
  // pwsh_persistent / bash_persistent / cordis / goal_write / goal_read 五个假名
  // 让整批限制悄悄少生效，而套件当时全绿。
  const dshNames = collectDshToolNames();
  if (dshNames === null) {
    console.log('  ⏭  跳过：未找到 DSH 工具包（设 DSH_TOOL_PACKAGES 指向 @deepseek-ai 目录即可启用）');
    return;
  }
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const mod = await import(pathToFileURL(path.join(dir, 'qq-tool-restrict.mjs')).href);
    // dsh-plugin-guard 是 web profile 才装的包，0.2.0-rc.2 的 npm 安装里没有；名字是对的，留着防它哪天被装上
    const OPTIONAL_PLUGIN_TOOLS = new Set(['dsh_snapshot', 'dsh_rollback', 'incident_resolved']);
    const fabricated = mod.RESTRICTED_TOOL_NAMES
      .filter((n) => !DEV_TOOL_PREFIX.test(n) && !dshNames.has(n) && !OPTIONAL_PLUGIN_TOOLS.has(n));
    assert.deepEqual(fabricated, [],
      `${id}: 以下名字在 DSH 已安装的工具包里找不到 ⇒ restrict 会抛错并被吞掉，`
      + `限制静默失效：${fabricated.join(', ')}`);
  }
});

test('守卫仍放行 QQ MCP 命名空间与无害模型侧工具', async () => {
  for (const id of SIMULATION_PRESETS) {
    const { dir } = readPreset(id);
    const guardPath = path.join(dir, 'qq-tool-restrict.mjs');
    const fakeTools = { restrict() {}, guard(fn) { this._guard = fn; } };
    const mod = await import(pathToFileURL(guardPath).href);
    mod.apply({ tools: fakeTools });

    for (const prefix of EXPECTED_SAFE_PREFIXES) {
      assert.equal(
        fakeTools._guard({ name: `${prefix}some_tool` }), undefined,
        `${id}: MCP 前缀 ${prefix} 应放行`,
      );
    }
    assert.equal(
      typeof fakeTools._guard({ name: 'mcp__sandbox-browser__browser_run_code_unsafe' }), 'string',
      `${id}: 沙箱里的 browser_run_code_unsafe 必须被拒绝`,
    );
    for (const name of ['ask_user_question', 'todo_write']) {
      assert.equal(fakeTools._guard({ name }), undefined, `${id}: ${name} 应放行`);
    }
    // 未知工具名必须 fail-closed。
    for (const name of ['', null, undefined, 'mcp__unknown__x', 'totally_new_tool']) {
      assert.ok(
        typeof fakeTools._guard({ name }) === 'string',
        `${id}: 未知工具 ${JSON.stringify(name)} 必须被拒绝（fail-closed）`,
      );
    }
  }
});

test('封闭 agent 的预设在创建后必须与仿真 preset 明确区分', () => {
  // qsh-closed 由 ADR 0003 定义为**故意**拥有完整本地工具面：它的守卫只负责
  // "哪些 QQ 动作可见"，不负责"本地工具权限边界"。
  //
  // ⚠️ 这条断言初版是**恒真**的：qsh-closed 还不存在，`if (!exists) continue`
  // 直接跳过整个函数体，永远不会失败——一个永远不会失败的测试不如没有。
  // 现在改为显式记录"尚未创建"，并且一旦创建就执行真实断言。
  const present = CLOSED_AGENT_PRESETS.filter((id) => fs.existsSync(path.join(PRESETS_DIR, id)));
  if (present.length === 0) {
    // 不是失败，但必须让人看见"这条闸门还没被真正覆盖"。
    console.log('  ⏭  qsh-closed 尚未创建（ADR 0003 待落地）；此项覆盖暂为空，不是通过。');
    return;
  }
  for (const id of present) {
    const yml = fs.readFileSync(path.join(PRESETS_DIR, id, 'agent.cordis.yml'), 'utf8');
    assert.match(yml, /qq-tool-restrict/, `${id} 也应挂守卫（用于 QQ 动作可见性）`);
    // 与仿真 preset 的关键区别：封闭 agent 必须能拿到本地工具 ⇒
    // 它的守卫不得把本地执行工具写进 restrict 名单。
    const guard = fs.readFileSync(path.join(PRESETS_DIR, id, 'qq-tool-restrict.mjs'), 'utf8');
    for (const tool of ['pwsh', 'read', 'write']) {
      assert.ok(
        !new RegExp(`['"]${tool}['"]`).test(guard),
        `${id}: 封闭 agent 需要本地工具，守卫不应把 "${tool}" 列入 restrict`,
      );
    }
  }
});
