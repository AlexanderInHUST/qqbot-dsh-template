import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import yaml from 'js-yaml';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { CAPABILITIES, capabilitiesFor, checkArgs, parametersOf } from '../src/qq-capabilities.js';
import { catalog, guardedAction, hiddenQqTools, lookupTool, observeNative, toolPanel } from '../src/capabilities/registry.js';
import { disabledReason, mergeToolSettings, toolDefaults } from '../src/capabilities/policy.js';
import { finishToolCall, toolReceipt } from '../src/capabilities/receipts.js';
import { apply } from '../plugins/qq-agent-presets/qq-tool-restrict.mjs';

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const preset = name => yaml.load(read(`dsh/agent-presets/${name}/agent.cordis.yml`));

test('原生完整清单：冻结顺序、工具名、模型描述与参数；只按配置裁剪', () => {
  const baseline = {
    chat: '8e6dc6e29a543e9030016ea718be8200054e54aecdfe6cad5a5aa5a9571fda95',
    play: '044183bb77d5b48e96c21afa2593ef5646aa058954db721db9c4dc5cd1e18275',
  };
  for (const [side, digest] of Object.entries(baseline)) {
    const view = capabilitiesFor(side).filter(cap => cap.flag !== 'skills').map(cap => [cap.name, cap.description({}), parametersOf(cap, {})]);
    assert.equal(createHash('sha256').update(JSON.stringify(view)).digest('hex'), digest);
  }
  const cards = { socialV2: { longTermMemory: { personCards: true } } };
  const append = CAPABILITIES.find(cap => cap.name === 'qq_memory_append');
  const old = { category: 'memberImpression', content: '旧印象', extra: { target: '某人' } };
  assert.match(checkArgs(append, old, cards), /category/);
  assert.doesNotMatch(append.description(cards) + JSON.stringify(parametersOf(append, cards)), /memberImpression/);
  for (const cap of CAPABILITIES.filter(cap => cap.flag === 'memory' && cap !== append)) {
    assert.ok(parametersOf(cap, cards).properties.category.enum.includes('memberImpression'));
  }
  cards.socialV2.longTermMemory.enabled = false;
  assert.equal(checkArgs(append, old, cards), null);
});

test('43 个开关与 MCP 注册、角色投影和补话检查对齐', () => {
  const mcp = [...read('src/mcp-snowluma-safe.js').matchAll(/server\.tool\(\s*'(qq_\w+)'/g)].map(match => match[1]);
  const hidden = hiddenQqTools('chat');
  assert.equal(mcp.length, 47);
  assert.equal(hidden.length, 41);
  const visible = mcp.filter(name => !hidden.includes(`mcp__snowluma__${name}`));
  const tools = catalog.flatMap(group => group.tools);
  assert.deepEqual(visible.sort(), tools.filter(tool => tool.provider === 'mcp').map(tool => tool.name).sort());
  assert.equal(new Set(tools.map(tool => tool.id)).size, tools.length);
  assert.equal(Object.keys(toolDefaults).length, 43);
  assert.equal(toolDefaults.skills, false);
  assert.equal(toolPanel({}).filter(row => row.actors.includes('play')).length, 8);
  for (const cap of CAPABILITIES) {
    const tool = lookupTool(cap.name);
    assert.equal(tool.flag, cap.flag);
    assert.equal(lookupTool(`mcp__snowluma__${cap.name}`), tool);
    if (tool.effects.visibleToOthers) {
      const request = cap.call({ messages: ['测试'], to: 'group:456' }, { key: 'group:456' });
      assert.equal(guardedAction(request.path), tool.effects.recheckConversation ? tool : undefined, cap.name);
    }
  }
  assert.equal(lookupTool('mcp__other__qq_send_message'), undefined);
  assert.equal(guardedAction('/api/socialV2/files/list'), undefined);
  assert.equal(guardedAction('/api/send/voice').flag, 'sendVoice');
  assert.equal(lookupTool('qq_list_voices').effects.visibleToOthers, undefined);
  assert.equal(lookupTool('qq_send_elsewhere').effects.countsAsTextReply, undefined);
});

test('三个实际预设：旧别名、图片通道、学习任务分别处理', () => {
  for (const role of ['qq-chat-v2', 'qq-play', 'qq-chat']) {
    const rows = preset(role);
    const config = rows.find(row => row.id === 'qq-tool-restrict').config;
    let guard;
    apply({ tools: { restrict() {}, schemas: () => [{ name: 'qq_send_message' }], guard(fn) { guard = fn; } } }, config);
    assert.ok(guard({ name: 'mcp__snowluma__qq_send_message' }));
    assert.equal(!guard({ name: 'mcp__snowluma__qq_get_message_images' }), role === 'qq-chat-v2');
    assert.equal(!guard({ name: 'qq_send_message' }), role !== 'qq-chat');
    assert.equal(!guard({ name: 'mcp__web-search-safe__web_search' }), true);
  }
});

test('面板只保存修改项，旧设置与未知扩展保留，依赖开关不被顺带开启', async () => {
  const original = { customOld: false, draw: false };
  const workshop = { scopes: [], reflection: false, publicRead: false, groupClues: false };
  const harness = await bridgeHarness({ config: { socialV2: { tools: original, workshop, speech: { mode: 'off' } } } });
  const server = harness.startConsoleServer();
  try {
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/socialV2/config`;
    const headers = { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json' };
    const before = await (await fetch(url, { headers })).json();
    assert.equal(before.toolPanel.length, 43);
    assert.ok(before.toolPanel.every(row => row.observations.length === 0));
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({
      tools: { getRecent: false, sendVoice: 'true', bogus: true, draw: null },
      workshop: { clues: true, scopes: null, reflection: 'true', groupClues: 1 },
    }) });
    assert.equal(response.status, 200);
    const saved = JSON.parse(fs.readFileSync(`${harness.temp}/config.json`, 'utf8')).socialV2;
    assert.deepEqual(saved.tools, { ...original, getRecent: false });
    assert.deepEqual(saved.workshop, { ...workshop, clues: true });
    assert.equal(saved.speech.mode, 'off');
    assert.equal(harness.v2ToolEnabled('sendVoice'), false);
    assert.equal(harness.v2ToolEnabled('setStickerRemark'), false);
    assert.equal(harness.v2ToolEnabled('getRecent'), false);
    assert.deepEqual(mergeToolSettings(original, []), original);
    assert.ok(disabledReason('collectSticker', { socialV2: { sticker: { collect: { enabled: false } } } }));
  } finally {
    await new Promise(resolve => server.close(resolve));
    await harness.close();
  }
});

test('角色观测有时效，不能据此开启工具或混淆角色', () => {
  const reports = new Map();
  observeNative(reports, 'play', 'qq_reply', 0);
  assert.equal(reports.size, 0);
  observeNative(reports, 'chat', 'qq_reply,qq_send_message', 0);
  const row = toolPanel({ socialV2: { tools: { sendMessage: false } } }, reports, 15).find(item => item.flag === 'reply');
  assert.deepEqual(row.observations, [{ actor: 'chat', at: 0, count: 1, total: 1 }]);
  assert.ok(row.disabledReason);
  assert.ok(toolPanel({}, reports, 600000).every(item => !item.observations.length));
});

test('回执不记录原文；部分送达、排队、断线、拒绝和只读结果不混淆', () => {
  const text = 'qq_send_message';
  const queued = toolReceipt('qq_draw', { ok: true, queued: true, id: 'draw1' });
  assert.deepEqual(queued, { status: 'queued', operationId: 'draw1' });
  assert.equal(toolReceipt('qq_make_video', { ok: true, queued: true }).status, 'unknown');
  assert.equal(toolReceipt('qq_send_sticker', { ok: false, held: true }, 409).status, 'held');
  assert.equal(toolReceipt(text, { ok: false, cancelled: true }, 409).status, 'cancelled');
  assert.equal(toolReceipt('qq_wait_for_messages', { waiting: true }).status, 'waiting');
  assert.equal(toolReceipt('qq_get_recent_messages', { ok: true, sent: 2 }).status, 'completed');
  assert.equal(toolReceipt(text, { ok: false }, 403).status, 'failed');
  assert.equal(toolReceipt(text, { ok: true }).status, 'unknown');
  assert.equal(finishToolCall({ name: text, startedAt: 0 }, 'timeout', true, 51).status, 'unknown');
  const outcome = toolReceipt(text, { ok: false, sent: 1, uncertain: ['内容'], notSent: ['原文'] }, 500);
  assert.deepEqual(finishToolCall({ name: text, startedAt: 1, outcome }, '', true, 50), {
    elapsedMs: 49, status: 'unknown', receipt: { sent: 1, uncertain: 1, remaining: 1 },
  });
  assert.equal(finishToolCall({ name: text, startedAt: 0 }, '{"ok":true,"sent":1}', false, 5).status, 'delivered');
});
