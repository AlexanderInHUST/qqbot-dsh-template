// qqbot_agent：聊天那边看一眼去玩的你（qq_peek_play）：free-time.js 记下 play 这几步想的、做的、说的，playPeekV2 给聊天看。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const PLAY = 'play:main';
const TOKEN = 'a'.repeat(32);

async function fixture(run) {
  const h = await bridgeHarness({ config: {
    ownerQQ: '42', homeGroups: ['456'], allow: { private: ['42'], groups: ['456', '789'] }
  } });
  try { await run(h); } finally { await h.close(); }
}

function playTurn(h) {
  h.notePlayTraceV2({ type: 'turn/start' });
  h.notePlayTraceV2({ type: 'assistant/message', data: { message: { content: [
    { type: 'reasoning', text: `有人托我看番，【有人托你】令牌是 ${TOKEN}` },
    { type: 'tool-call', name: 'mcp__sandbox-play__browser_navigate', arguments: JSON.stringify({ url: 'https://www.bilibili.com/bangumi/play/ep1', key: 'group:456', token: TOKEN }) },
    { type: 'text', text: '开始播了' }
  ] } } });
  h.notePlayTraceV2({ type: 'tool/result', data: { message: { isError: true, content: [{ type: 'text', text: '超时了' }] } } });
  h.notePlayTraceV2({ type: 'tool/call', data: {} });
}

test('记下想的、做的、说的，去掉令牌和 key/token 参数', () => fixture(async (h) => {
  playTurn(h);
  const peek = h.playPeekV2('group:456');
  const kinds = [...peek.recent].map((x) => x.kind);
  assert.deepEqual(kinds, ['start', 'think', 'tool', 'said', 'error']);
  const all = JSON.stringify(peek.recent);
  assert.ok(!all.includes(TOKEN), '令牌换掉了');
  assert.ok(!all.includes('【'), '【】换掉了');
  const tool = peek.recent.find((x) => x.kind === 'tool').text;
  assert.match(tool, /^browser_navigate url=https:\/\/www\.bilibili\.com\/bangumi\/play\/ep1$/);
}));

test('家里以外的群不给想的做的；托的事只给这里托的', () => fixture(async (h) => {
  playTurn(h);
  const play = h.getSocialV2State(PLAY);
  const now = Date.now();
  play.playRequests = [
    { from: 'group:456', note: '看番剧第一集', at: now - 60000 },
    { from: 'group:789', note: '玩 2048', at: now - 60000 },
    { from: 'group:456', note: '很早以前托的', at: now - 7 * 3600 * 1000 }
  ];
  play.freeTime = { ...(play.freeTime || {}), currentPage: 'https://www.bilibili.com/bangumi/play/ep1?spm=1', currentTitle: '第一集' };
  const home = h.playPeekV2('group:456', now);
  assert.deepEqual([...home.asked].map((r) => r.note), ['看番剧第一集']);
  assert.equal(home.page, 'https://www.bilibili.com/bangumi/play/ep1');
  assert.equal(home.title, '第一集');
  assert.ok(Array.isArray(home.recent));
  const outside = h.playPeekV2('group:789', now);
  assert.deepEqual([...outside.asked].map((r) => r.note), ['玩 2048']);
  assert.equal(outside.recent, undefined);
  assert.equal(outside.page, home.page);
}));

test('在玩算 busy；只留最近 30 步', () => fixture(async (h) => {
  assert.equal(h.playPeekV2('group:456').busy, false);
  h.pendingWakeKeys.add(PLAY);
  assert.equal(h.playPeekV2('group:456').busy, true);
  for (let i = 0; i < 40; i += 1) h.notePlayTraceV2({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `第${i}步` }] } } });
  const recent = h.playPeekV2('group:456').recent;
  assert.equal(recent.length, 20);
  assert.equal(recent.at(-1).text, '第39步');
}));
