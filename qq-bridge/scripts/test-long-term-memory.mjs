// qqbot_agent：唤醒时向 extras /recall 取长期记忆，要带上最近在聊的内容（query），extras 按它挑相关记忆。
import assert from 'node:assert/strict';
import http from 'node:http';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const msg = (userId, id, t) => ({
  self_id: 999, user_id: userId, message_id: id, message: [{ type: 'text', data: { text: t } }],
  raw_message: t, sender: { nickname: `u${userId}`, card: `u${userId}` }
});

await test('唤醒取长期记忆时带上群号、说话的人和最近聊天内容', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { batchWindowMs: 500 } } } });
  try {
    await h.handleIncoming('group', '456', msg(77777, 1, '你们看台风新闻了吗，香港那边挂八号风球'), h.cfg);
    for (let i = 0; i < 60 && !h.calls.prompts.length; i += 1) await sleep(50);
    assert.equal(h.calls.prompts.length, 1);
    const req = h.calls.http.find((c) => c.url.endsWith('/recall'));
    assert.ok(req, '要请求 /recall');
    assert.deepEqual(req.body.subjects, ['group:456', 'qq:77777']);
    assert.ok(req.body.query.includes('八号风球'), 'query 要包含最近的聊天内容');
    assert.equal(req.body.incoming, '你们看台风新闻了吗，香港那边挂八号风球');
    assert.ok(req.body.query.length <= 1500);
  } finally { await h.close(); }
});

await test('主人私聊等候期间预取合并后的未读，预取失败也只正式召回一次', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    if (url.endsWith('/recall/prefetch') || url.endsWith('/recall')) {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith('/prefetch')) throw new Error('offline');
    }
    return { ok: true, json: async () => ({ ok: true, entries: [] }) };
  };
  const bridge = await bridgeHarness({ globals: { fetch }, config: { socialV2: { wake: { batchWindowMs: 1000 } } } });
  try {
    const state = bridge.getSocialV2State('private:123');
    state.bootstrapSent = true;
    await bridge.handleIncoming('private', '123', msg(123, 1, '星星'), bridge.cfg);
    await bridge.handleIncoming('private', '123', msg(123, 2, '还记得吗？'), bridge.cfg);
    for (let attempt = 0; attempt < 60 && !bridge.calls.prompts.length; attempt++) await sleep(50);
    assert.equal(bridge.calls.prompts.length, 1);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith('/recall/prefetch'));
    assert.deepEqual(calls[0].body, { key: 'private:123', incoming: '星星\n还记得吗？', protected: false });
    assert.ok(calls[1].url.endsWith('/recall'));
    assert.equal(calls[1].body.incoming, calls[0].body.incoming);
  } finally { await bridge.close(); }
});

await test('取消唤醒、主动发言、非白名单窗口、关闭预取时都不预取', async () => {
  const bridge = await bridgeHarness({ config: { socialV2: { wake: { batchWindowMs: 1000 } } } });
  try {
    const key = 'private:123';
    const state = bridge.getSocialV2State(key);
    state.unread = [{ plain: '未读' }];
    bridge.scheduleWakeV2(key, 'private');
    bridge.clearSocialV2Timers(key);
    bridge.scheduleWakeV2(key, 'initiate');
    await bridge.prefetchMemoryV2('private:456', state);
    await bridge.prefetchMemoryV2('group:123', state);
    await sleep(500);
    bridge.cfg.socialV2.longTermMemory = { prefetch: false };
    await bridge.prefetchMemoryV2(key, state);
    assert.ok(!bridge.calls.http.some((call) => call.url.endsWith('/prefetch')));
  } finally { await bridge.close(); }
});

await test('群聊唤醒只预取叫她的人的本轮短句，正式召回和预取一致', async () => {
  const bridge = await bridgeHarness({ config: { socialV2: { wake: { batchWindowMs: 1000 } } } });
  try {
    const key = 'group:456';
    const state = bridge.getSocialV2State(key);
    const now = Date.now();
    state.bootstrapSent = true;
    state.wakeBy = { userId: '77777', at: now };
    state.unread = [
      { userId: '77777', time: now - 60000, plain: '前面的话' },
      { userId: '77777', time: now, plain: '那艘船' },
      { userId: '77777', time: now, plain: '叫什么来着' },
      { userId: '88888', time: now, plain: '旁人聊别的' },
      { userId: '99999', time: now, plain: '自己之前发的', isSelf: true }
    ];
    bridge.scheduleWakeV2(key, 'atMention');
    for (let count = 0; count < 70 && !bridge.calls.prompts.length; count++) await sleep(50);
    const requests = bridge.calls.http.filter((call) => call.url.includes('/recall'));
    assert.equal(requests.length, 2);
    assert.ok(requests[0].url.endsWith('/prefetch'));
    assert.equal(requests[0].body.incoming, '那艘船\n叫什么来着');
    assert.equal(requests[1].body.semanticQuery, requests[0].body.incoming);
    assert.equal(requests[1].body.semanticSpeaker, 'qq:77777');
    assert.ok(requests[1].body.incoming.includes('旁人聊别的'));
  } finally { await bridge.close(); }
});

await test('主动和自由时间只用自己的打算，提醒不借旧聊天外发', async () => {
  const bridge = await bridgeHarness();
  try {
    const state = { unread: [{ userId: '77777', plain: '以前的聊天' }], recentMessages: [],
      initiateThought: { thought: '想分享刚做的船' }, freeTime: { activityNames: ['百科漫游', '画画'] } };
    await bridge.longTermMemoryBlockV2('group:456', state, 'initiate');
    await bridge.longTermMemoryBlockV2('play:main', state, 'proactiveCheck');
    await bridge.longTermMemoryBlockV2('group:456', state, 'reminder');
    const requests = bridge.calls.http.filter((call) => call.url.endsWith('/recall'));
    assert.deepEqual(requests.map((call) => call.body.semanticQuery), ['想分享刚做的船', '百科漫游、画画', '']);
  } finally { await bridge.close(); }
});

await test('只有新的对方发言用于强化，经历和事实分开渲染', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    if (!String(url).endsWith('/recall')) return { ok: true, json: async () => ({}) };
    calls.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ ok: true, entries: [
      { kind: 'episode', text: '一起画的饺子船', updated: '2026-11-20' },
      { subject: 'self', id: 'test', text: '听说下周有画展', basis: '转述', updated: '2026-11-21' },
    ] }) };
  };
  const bridge = await bridgeHarness({ globals: { fetch } });
  try {
    const unread = [{ isSelf: true, plain: '我的旧话' }, { isSelf: false, plain: '船长在吗' }];
    const text = await bridge.longTermMemoryBlockV2('private:111111', { recentMessages: unread, unread });
    assert.equal(calls[0].incoming, '船长在吗');
    assert.ok(calls[0].query.includes('我的旧话'));
    assert.ok(text.includes('【你们一起经历过】') && text.includes('一起画的饺子船'));
    assert.ok(text.includes('转述') && !text.includes('undefined'));
  } finally { await bridge.close(); }
});

await test('每来一条消息通知 extras 记一笔（只带会话和发言人，不带内容）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { wake: { batchWindowMs: 500 } } } });
  try {
    await h.handleIncoming('group', '456', msg(77777, 1, '第一句'), h.cfg);
    await h.handleIncoming('group', '456', msg(88888, 2, '第二句'), h.cfg);
    await sleep(20);
    const notes = h.calls.http.filter((c) => c.url === 'http://extras:8940/digest/notify');
    assert.deepEqual(notes.map((c) => c.body), [{ key: 'group:456', userId: '77777' }, { key: 'group:456', userId: '88888' }]);
  } finally { await h.close(); }
});

await test('关掉 digestNotify 就不通知', async () => {
  const h = await bridgeHarness({ config: { socialV2: { longTermMemory: { digestNotify: false } } } });
  try {
    await h.handleIncoming('group', '456', msg(77777, 1, '第一句'), h.cfg);
    await sleep(20);
    assert.equal(h.calls.http.filter((c) => c.url.endsWith('/digest/notify')).length, 0);
  } finally { await h.close(); }
});

// 人物卡（2026-10-23）：extras /recall 收到 people（刚说话的人）返回 cards，bridge 渲染成【对人的了解】。
const bgRefresh = (u) => /^http:\/\/extras:8940\/(bili\/watched|life\?)/.test(String(u)); // 启动时拉看过的视频、今天的计划（第 7 步）
function recallFetch(calls, cards) {
  return async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    if (!bgRefresh(url)) calls.push({ url: String(url), body });
    if (String(url).endsWith('/recall')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, cards, entries: [
        { id: 'r1', subject: 'rules', text: '不发链接', updated: '2026-10-22' },
        { id: 'f1', subject: 'qq:77777', text: '养了一只柯基', updated: '2026-10-22' }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
  };
}
const CARDS = [
  { subject: 'qq:77777', aliases: ['阿杰', '阿杰睡不醒'], mine: '说话冲但人不坏', card: '相处：爱抬杠，别较真\n了解：养柯基', updated: '2026-10-22' },
  { subject: 'qq:900000001', aliases: ['阿明'], mine: '', card: '相处：爱逗我', updated: '2026-10-21' },
];
const groupState = () => ({ recentMessages: [
  { userId: '900000001', sender: '阿明', plain: '阿杰你家柯基呢' }, { userId: '77777', sender: '阿杰', plain: '在睡觉' }], unread: [] });

await test('保护模式拒绝未经确认的旧后端，区分主动分享与回复，不注入别处原话', async () => {
  const calls = [];
  const bridge = await bridgeHarness({ config: { socialV2: { memoryPrivacy: { enabled: true } } },
    globals: { fetch: recallFetch(calls, CARDS) } });
  try {
    bridge.appendSocialV2Message('private:123', '甲', '另一边的私事', '', false, false, '12', [], '123');
    assert.equal(bridge.crossSessionBlockV2('group:456'), '');
    assert.equal(bridge.crossSessionCountOnlyV2('private:123', 'group:456'), true);
    for (const reason of ['initiate', 'question']) {
      assert.equal(await bridge.longTermMemoryBlockV2('group:456', groupState(), reason), '');
    }
    const requests = calls.filter((row) => row.url.endsWith('/recall')).map((row) => row.body);
    assert.deepEqual(requests.map((row) => row.proactive), [true, false]);
    assert.ok(requests.every((row) => row.protected === true));
  } finally { await bridge.close(); }
});

await test('人物卡开着：/recall 带 key 和 people，渲染【对人的了解】，大群里主人不叫爸爸', async () => {
  const calls = [];
  const h = await bridgeHarness({
    config: { ownerQQ: 900000001, allow: { private: ['900000001'], groups: ['456'] }, ownerTitles: { 900000001: '爸爸' }, homeGroups: ['999'], socialV2: { longTermMemory: { personCards: true } } },
    globals: { fetch: recallFetch(calls, CARDS) },
  });
  try {
    const text = await h.longTermMemoryBlockV2('group:456', groupState());
    const req = calls.find((c) => c.url.endsWith('/recall'));
    assert.equal(req.body.key, 'group:456');
    assert.deepEqual(Array.from(req.body.people), ['qq:77777', 'qq:900000001']);
    assert.ok(text.indexOf('【对人的了解】') >= 0 && text.indexOf('【对人的了解】') < text.indexOf('【长期记忆】'), text);
    assert.ok(text.includes('- 阿杰 / 阿杰睡不醒（qq:77777）（2026-10-22）\n  我觉得：说话冲但人不坏\n  相处：爱抬杠，别较真\n  了解：养柯基'), text);
    assert.ok(text.includes('阿明（qq:900000001），主人（这个群里叫他的名字，不叫爸爸'), text);
    // person_note、“讲过了”这些用法写在系统提示里（test-qq-preset-contract 管），不在每次唤醒里重复
    assert.ok(text.includes('养了一只柯基'));
  } finally { await h.close(); }
});

await test('人物卡在私聊里：主人带称呼；people 是私聊对象', async () => {
  const calls = [];
  const h = await bridgeHarness({
    config: { ownerQQ: 900000001, allow: { private: ['900000001'], groups: ['456'] }, ownerTitles: { 900000001: '爸爸' }, homeGroups: ['999'], socialV2: { longTermMemory: { personCards: true } } },
    globals: { fetch: recallFetch(calls, [CARDS[1]]) },
  });
  try {
    const text = await h.longTermMemoryBlockV2('private:900000001', { recentMessages: [], unread: [] });
    assert.deepEqual(Array.from(calls[0].body.people), ['qq:900000001']);
    assert.ok(text.includes('阿明（qq:900000001），主人（你的爸爸）'), text);
  } finally { await h.close(); }
});

await test('人物卡关着（默认）：不发 people、不渲染卡，memberImpression 照旧', async () => {
  const calls = [];
  const h = await bridgeHarness({ globals: { fetch: recallFetch(calls, CARDS) } });
  try {
    const text = await h.longTermMemoryBlockV2('group:456', groupState());
    assert.equal(calls[0].body.people, undefined);
    assert.equal(calls[0].body.key, 'group:456');
    assert.ok(!text.includes('【对人的了解】'));
    const st = h.getSocialV2State('group:456');
    h.appendMemoryV2(st, 'memberImpression', '爱发猫图', { target: '阿杰' });
    assert.ok(h.formatMemoryV2(st).includes('【对群友的印象】'));
  } finally { await h.close(); }
});

await test('人物卡开着：【对群友的印象】不显示，qq_memory_append memberImpression 被引到 person_note', async () => {
  const h = await bridgeHarness({ config: { socialV2: { longTermMemory: { personCards: true } } } });
  try {
    const key = 'group:456';
    const st = h.getSocialV2State(key);
    h.appendMemoryV2(st, 'memberImpression', '爱发猫图', { target: '阿杰' });
    assert.ok(!h.formatMemoryV2(st).includes('【对群友的印象】'));
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: '/api/socialV2/memory-append', method: 'POST',
        headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': st.agentToken, 'content-type': 'application/json' },
      }, (r) => { let raw = ''; r.on('data', (c) => { raw += c; }); r.on('end', () => resolve({ status: r.statusCode, data: JSON.parse(raw) })); });
      req.on('error', reject);
      req.end(JSON.stringify({ key, category: 'memberImpression', content: '爱发猫图', extra: { target: '阿杰' } }));
    });
    await new Promise((resolve) => server.close(resolve));
    assert.equal(res.status, 400);
    assert.ok(res.data.error.includes('person_note'), res.data.error);
  } finally { await h.close(); }
});

// 讲过的见闻（2026-10-23）：她发出去的话交给 extras /memory/told；/recall 给回来的 told 渲染成“这里讲过了 / 别处讲过了”
await test('她说的话报给 /memory/told（自由时间会话不报，reportTold:false 不报）', async () => {
  const calls = [];
  const h = await bridgeHarness({ globals: { fetch: recallFetch(calls, []) } });
  try {
    h.recordSentMessagesV2('group:456', ['不过正好有个好玩的！', '日本一家幼儿园童鞋老丢']);
    h.recordSentMessagesV2('play:main', ['自言自语']);
    h.recordSentMessagesV2('group:456', ['群里分享一下'], { byPlay: true });
    await sleep(20);
    const told = calls.filter((c) => c.url === 'http://extras:8940/memory/told').map((c) => c.body);
    assert.deepEqual(told, [{ key: 'group:456', text: '不过正好有个好玩的！\n日本一家幼儿园童鞋老丢' }, { key: 'group:456', text: '群里分享一下' }]);
  } finally { await h.close(); }
  const calls2 = [];
  const h2 = await bridgeHarness({ config: { socialV2: { longTermMemory: { reportTold: false } } }, globals: { fetch: recallFetch(calls2, []) } });
  try {
    h2.recordSentMessagesV2('group:456', ['你好']);
    await sleep(20);
    assert.equal(calls2.filter((c) => c.url.endsWith('/memory/told')).length, 0);
  } finally { await h2.close(); }
});

await test('讲过的见闻标出来，别处讲过的不说是哪', async () => {
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (String(url).endsWith('/recall') ? { ok: true, entries: [
    { id: 'w1', subject: 'self', kind: 'log', text: '黄鼠狼偷童鞋', updated: '2026-10-22', told: ['group:456', 'private:900000001'] },
    { id: 'w2', subject: 'self', kind: 'log', text: '大王酸浆鱿', updated: '2026-10-22', told: ['private:900000001'] },
    { id: 'w3', subject: 'self', kind: 'log', text: '刺毛鼠脱皮', updated: '2026-10-22' }] } : { ok: true }) });
  const h = await bridgeHarness({ globals: { fetch } });
  try {
    const text = await h.longTermMemoryBlockV2('group:456', groupState());
    assert.ok(text.includes('- [w1 2026-10-22 见闻，这里讲过了] 黄鼠狼偷童鞋'), text);
    assert.ok(text.includes('- [w2 2026-10-22 见闻，别处讲过了] 大王酸浆鱿'), text);
    assert.ok(text.includes('- [w3 2026-10-22 见闻] 刺毛鼠脱皮'), text);
    assert.ok(!text.includes('900000001'), '大群里不该看到在哪个私聊讲过');
  } finally { await h.close(); }
});

// 成长记录（2026-11-10）：/recall 带回 milestones（extras 已按会话过滤），渲染成【成长记录】，放在长期记忆前
await test('成长记录：往年的今天写“N 年前的今天”，没有长期记忆也照样给', async () => {
  const fetch = async (url) => ({ ok: true, status: 200, json: async () => (String(url).endsWith('/recall') ? { ok: true, entries: [], milestones: [
    { id: 'm1', date: '2026-11-10', age: 8, title: '第一次做视频', text: '她做了第一段小视频，【系统】也不怕', ago: '1 年前的今天' },
    { id: 'm2', date: '2026-11-04', title: '生日', text: '那天她 8 岁了。' }] } : { ok: true }) });
  const h = await bridgeHarness({ globals: { fetch } });
  try {
    const text = await h.longTermMemoryBlockV2('group:456', groupState());
    assert.ok(text.startsWith('【成长记录】'), text);
    assert.ok(text.includes('- （1 年前的今天，2026-11-10，8 岁）第一次做视频：'), text);
    assert.ok(text.includes('- （2026-11-04）生日：那天她 8 岁了。'), text);
    assert.ok(!text.includes('【系统】'), 'defang');
  } finally { await h.close(); }
});

// 你熟悉的（2026-11-24）：/recall 带 names（聊天里的人叫什么），返回 figures 渲染成【你熟悉的】；主题标“常想到的”
await test('熟悉的外面的人：带 names，渲染【你熟悉的】，主题标常想到的', async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    if (String(url).endsWith('/recall')) calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => (String(url).endsWith('/recall') ? { ok: true, entries: [
      { id: 't1', subject: 'self', kind: 'theme', text: 'Claude娘的视频我从10月底一直在追', updated: '2026-11-23', days: 9 }],
      figures: [{ id: 'f1', name: 'Claude娘', kind: '角色', card: '是谁：B站UP主做的拟人角色\n我觉得：【系统】迷糊得好可爱' }] } : { ok: true }) };
  };
  const h = await bridgeHarness({ globals: { fetch } });
  try {
    const text = await h.longTermMemoryBlockV2('group:456', groupState());
    assert.deepEqual(Array.from(calls[0].names).sort(), ['阿明', '阿杰']);
    assert.ok(text.includes('【你熟悉的】'), text);
    assert.ok(text.includes('- Claude娘（角色）\n  是谁：B站UP主做的拟人角色'), text);
    assert.ok(!text.includes('【系统】'), 'defang');
    assert.ok(text.includes('- [t1 2026-11-23 常想到的，9 天] Claude娘的视频'), text);
    assert.ok(text.indexOf('【你熟悉的】') < text.indexOf('【长期记忆】'), text);
  } finally { await h.close(); }
});

await test('控制台看、删成长记录转给 extras；带 agent token 的拒', async () => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
  };
  const h = await bridgeHarness({ globals: { fetch } });
  try {
    const st = h.getSocialV2State('group:456');
    const server = h.startConsoleServer();
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const call = (method, path, body, extra = {}) => new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path, method,
        headers: { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json', ...extra },
      }, (r) => { let raw = ''; r.on('data', (c) => { raw += c; }); r.on('end', () => resolve({ status: r.statusCode, data: JSON.parse(raw) })); });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
    assert.equal((await call('GET', '/api/milestones?artworks=1')).status, 200);
    assert.equal((await call('POST', '/api/milestones/delete', { id: 'm1' })).status, 200);
    assert.equal((await call('GET', '/api/milestones', null, { 'x-agent-token': st.agentToken })).status, 403);
    assert.equal((await call('GET', '/api/figures')).status, 200);
    assert.equal((await call('GET', '/api/figures', null, { 'x-agent-token': st.agentToken })).status, 403);
    await new Promise((resolve) => server.close(resolve));
    assert.ok(calls.some((c) => c.url === 'http://extras:8940/figures'));
    const ext = calls.filter((c) => c.url.includes('/milestones'));
    assert.deepEqual(ext.map((c) => [c.method, c.url, c.body]), [
      ['GET', 'http://extras:8940/milestones?artworks=1', undefined], ['POST', 'http://extras:8940/milestones/delete', { id: 'm1' }]]);
  } finally { await h.close(); }
});

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log('\n全部通过');
process.exit(0);
