import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createWorkshop } from '../src/workshop/service.js';
import { MODEL, registeredOpus } from '../src/workshop/opus.js';
import { machine, rehearse } from '../src/workshop/machine.js';
import { isolated } from '../src/workshop/runner.js';
import { permissions } from '../src/workshop/permissions.js';
import { readPublicText } from '../src/safe-fetch.js';
import { createFiles } from '../src/app/files.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { advanceClock, pinClock, resetClock } from './lib/test-clock.mjs';
import { nativeToolDefs } from '../plugins/qq-agent-presets/qq-native-tools.mjs';

const scope = 'private:123';
const plan = { title: '小花园', summary: '种花和浇水', method: '在本窗口保存花朵和水滴' };
const spec = {
  initial: { water: 0, plants: [] },
  actions: {
    water: { input: { amount: 'num' }, guard: ['lt', 0, ['input', 'amount']],
      set: { water: ['add', ['state', 'water'], ['input', 'amount']] }, output: { water: ['next', 'water'] } },
    plant: { input: { name: 'str' }, guard: ['lt', 0, ['state', 'water']],
      set: { plants: ['append', ['state', 'plants'], ['input', 'name']], water: ['sub', ['state', 'water'], 1] },
      output: { count: ['size', ['next', 'plants']] } },
  },
};
const example = amount => [
  { action: 'water', input: { amount }, expect: { water: amount } },
  { action: 'plant', input: { name: '花' }, expect: { count: 1 } },
];
const draft = { spec, cases: [example(1), example(2)] };
const review = { pass: true, risk: 'low', summary: '复核通过', cases: [example(3), example(4)] };
const learning = { op: 'learn', goal: '做一个可浇水种花的小花园' };
const clue = { op: 'clue', clue: { subject: '游戏状态', friction: '难以接续', need: '记录进度' } };
const practice = { kind: 'create', goal: learning.goal, practice: true };
const automatic = { clues: true, groupClues: true, autoStudy: true };
const water = { op: 'run', action: 'water', input: { amount: 8 } };
const program = {
  initial: { water: 0 }, actions: { water: { input: { amount: 'num' }, output: { water: 'num' } } },
  source: `function step(state, action, input) {
    if ([typeof process,typeof fetch,typeof require,typeof console].some(kind => kind !== 'undefined')) throw Error();
    if (globalThis.ran) throw Error();
    globalThis.ran = true;
    state.water += input.amount;
    return {state,output:state};
  }`,
};
const programCases = amount => [amount, amount+1].map(value => [
  { action: 'water', input: { amount: value }, expect: { water: value } },
  { action: 'water', input: { amount: value }, expect: { water: value * 2 } },
]);

function fixture(context, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'garden-'));
  const messages = [];
  const events = [];
  const mentor = () => {
    const responses = [plan, draft, review];
    return async (prompt, data) => { messages.push({ prompt, data }); return responses.shift(); };
  };
  const create = () => createWorkshop({ directory, allowed: () => true, safe: () => true, mentor,
    emit: event => events.push(event), ...overrides });
  let workshop = create();
  context.after(async () => { await workshop.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const agent = (body, key = scope, session = 'session') => workshop.agent(key, session, body, () => true);
  const admin = (op, row, extra) => workshop.admin({ op, id: row?.id, revision: row?.revision, ...extra });
  const items = async () => (await admin('list')).items;
  const ref = async () => (await agent({ op: 'list' })).skills[0]?.ref;
  const createVersion = async request => {
    const result = await agent(request);
    assert.equal(result.queued, true);
    await workshop.idle();
    return (await items()).find(item => item.id === result.id);
  };
  return { agent, admin, items, ref, createVersion, messages, events, get service() { return workshop; },
    async restart() { await workshop.close(); workshop = create(); } };
}

test('仅已注册的 aiohub-opus 5.5 high；错误模型、截断、异常或缺配置均不切换', async context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opus-fixture-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, 'cordis.patch.yml');
  const provider = { api: 'anthropic-messages', baseURL: 'https://api.aiohub.org', apiKeyEnv: 'AIOHUB_API_KEY', models: [{ id: MODEL }] };
  const save = () => fs.writeFileSync(home, `- id: llm-pi-ai\n  config:\n    providers:\n      aiohub-opus: ${JSON.stringify(provider)}\n- enabled: !!js ctx.webStartup.openBrowser\n`);
  save();
  const calls = [];
  const replies = [
    { model: MODEL, stop_reason: 'end_turn' }, { model: 'other', stop_reason: 'end_turn' },
    { model: MODEL, stop_reason: 'max_tokens' }, null,
  ];
  const env = { AIOHUB_API_KEY: 'fake' };
  const ask = registeredOpus(directory, env, async (url, options) => {
    assert.equal(url, 'https://api.aiohub.org/v1/messages');
    calls.push(JSON.parse(options.body));
    const data = replies.shift();
    if (!data) throw new Error('offline');
    return Response.json({ ...data, content: [{ type: 'thinking', thinking: 'ignore' }, { type: 'text', text: JSON.stringify(plan) }] });
  });
  const send = () => ask('任务', {}, new AbortController().signal);
  assert.deepEqual(await send(), plan);
  for (let index = 0; index < 3; index++) await assert.rejects(send());
  assert.equal(calls.length, 4);
  assert.ok(calls.every(body => body.model === MODEL && body.output_config.effort === 'high' && !body.tools));
  const parse = text => registeredOpus(directory, env, async () => Response.json({ model: MODEL, stop_reason: 'end_turn',
    content: [{ type: 'text', text }] }))('任务', {}, new AbortController().signal);
  const sample = { spec: { source: String.raw`const numbers = /\d+\s*/;` } };
  assert.deepEqual(await parse(JSON.stringify(sample)), sample);
  await assert.rejects(parse(JSON.stringify({ spec: { source: String.raw`\\server\folder` } })), /产物不符合要求/);
  await assert.rejects(parse(JSON.stringify({ cases: [{ password: 'fake-value' }] })), /产物不符合要求/);
  await assert.rejects(parse(String.raw`{"summary":"\u002fhome\u002fdemo"}`), /产物不符合要求/);
  assert.throws(() => registeredOpus(directory, {}));
  provider.models = [];
  save();
  assert.throws(() => registeredOpus(directory, env));
});

test('有状态应用：创作、复核、试用、审批、并发防重、持久化、改版、回退和遗忘', async context => {
  const { agent, admin, items, ref, createVersion, messages, events, restart } = fixture(context);
  const first = await createVersion(learning);
  assert.equal(first.stage, 'pending');
  assert.equal(events[0].status, 'completed');
  assert.equal(messages.length, 3);
  assert.equal(messages[1].data.goal, learning.goal);
  assert.equal(messages[2].data.cases, undefined);
  assert.equal(await ref(), undefined);
  assert.equal((await admin('preview', first, { action: 'water', input: { amount: 1 } })).state.water, 1);
  await admin('publish', first);
  await assert.rejects(admin('publish', first));
  const initial = await ref();
  assert.equal((await agent({ op: 'inspect', ref: initial })).state.water, 0);
  await assert.rejects(agent({ ...water, ref: initial }, 'group:123'));
  await assert.rejects(agent({ ...water, ref: initial }, scope, 'other-session'));
  await assert.rejects(agent({ op: 'status', id: first.id }, 'group:123'));
  const parallel = await Promise.allSettled([agent({ ...water, ref: initial }), agent({ ...water, ref: initial })]);
  assert.equal(parallel.filter(item => item.status === 'fulfilled').length, 1);
  const after = await ref();
  await restart();
  await assert.rejects(agent({ ...water, ref: after }));
  const planted = await agent({ op: 'run', ref: await ref(), action: 'plant', input: { name: '本地存档' } });
  assert.equal(planted.output.count, 1);
  const next = await createVersion({ ...learning, ref: planted.ref });
  assert.equal(next.version, 2);
  assert.ok(!JSON.stringify(messages).includes('本地存档'));
  await admin('publish', next);
  await assert.rejects(agent({ ...water, ref: planted.ref }));
  await admin('publish', (await items()).find(item => item.id === first.id));
  assert.deepEqual((await agent({ op: 'inspect', ref: await ref() })).state, { water: 7, plants: ['本地存档'] });
  await admin('pause', (await items()).find(item => item.id === first.id));
  assert.equal(await ref(), undefined);
  await admin('forget', (await items())[0]);
  assert.deepEqual(await items(), []);
});

test('工坊把多行说明收成一行，不放行其他控制字符；提示与委托共用额度', async context => {
  const replies = [{ ...plan, method: '播种\r\n浇水' }, draft, { ...review, summary: '安全\t可用' }, { ...plan, title: '坏\u0000标题' }];
  const harness = fixture(context, { mentor: () => async () => replies.shift() });
  const pending = await harness.createVersion(learning);
  const { artifact } = await harness.admin('detail', pending);
  assert.equal(artifact.method, '播种 浇水');
  assert.equal(artifact.review, '安全 可用');
  assert.equal(harness.service.learningBlock(scope), null);
  assert.equal((await harness.createVersion(learning)).stage, 'failed');
  assert.match(harness.service.learningBlock(scope), /额度/);
});

test('未经许可的提案、伪造程序、测试未过及服务中断均不能发布', async context => {
  const replies = [plan, draft, { ...review, pass: false }];
  const { agent, admin, createVersion, ref } = fixture(context, { mentor: () => async () => replies.shift() });
  await assert.rejects(agent({ ...learning, spec }));
  await assert.rejects(agent({ op: 'publish' }));
  await assert.rejects(agent({ ...learning, goal: 'token=abcdefghijklmnop' }));
  const failed = await createVersion(learning);
  assert.equal(failed.stage, 'failed');
  await assert.rejects(admin('publish', failed));
  const broken = await createVersion(learning);
  assert.equal(broken.stage, 'failed');
  assert.equal(await ref(), undefined);
  await assert.rejects(agent(learning), /额度/);
});

test('撤销学习权限后即使收到有效回复也不会继续生成', async context => {
  let resolve;
  const response = new Promise(done => { resolve = done; });
  let calls = 0;
  const { agent, service, items } = fixture(context, { mentor: () => async () => { calls++; return response; } });
  await agent(learning);
  service.stop();
  resolve(plan);
  await service.idle();
  assert.equal(calls, 1);
  assert.equal((await items())[0].stage, 'cancelled');
});

test('只有本地演练错误允许一次 Opus 修正，不用聊天模型补救', async context => {
  const replies = [plan, { spec, cases: [] }, draft, review];
  const { createVersion } = fixture(context, { mentor: () => async () => replies.shift() });
  assert.equal((await createVersion(learning)).stage, 'pending');
  assert.equal(replies.length, 0);
});

test('声明式应用不执行程序或未声明数据，错误、越界与无效分支不能改写进度', () => {
  const run = machine(spec);
  assert.throws(() => run(spec.initial, 'plant', { name: '花' }));
  assert.throws(() => run(spec.initial, 'water', { amount: '1' }));
  assert.throws(() => run(spec.initial, 'water', { amount: 1, other: true }));
  assert.throws(() => run(spec.initial, 'water', { amount: Infinity }));
  assert.throws(() => rehearse(spec, [example(1), [example(2)[0]]].map(steps => steps.slice(0, 1))));
  for (const expression of [['if', true, 1, ['fetch', 'url']], ['input', 'constructor'], ['next', 'water'], ['exec', 'text']]) {
    const invalid = structuredClone(spec);
    invalid.actions.water.set.water = expression;
    assert.throws(() => machine(invalid));
  }
  assert.deepEqual(spec.initial, { water: 0, plants: [] });
});

test('程序不能走本地解释器，禁用文件时 Opus 也不能创建程序', async context => {
  assert.throws(() => machine(program));
  const replies = [plan, ...Array(2).fill({ spec: program, cases: programCases(1) })];
  const { createVersion } = fixture(context, { mentor: () => async () => replies.shift() });
  assert.equal((await createVersion(learning)).stage, 'failed');
  await assert.rejects(isolated({ spec: { ...program, source: ' '.repeat(17000) }, ...water }), /16 KB/);
});

const dockerTest = process.env.WORKSHOP_DOCKER_TEST === '1' ? test : test.skip;
test('公网授权拒绝非公开地址和域名越界，Opus 高风险不能待发布', async context => {
  const specFor = url => ({ source: 'program', actions: { check: { feed: { url, sample: '0' } } } });
  for (const url of ['https://127.0.0.1/', 'https://localhost/', 'https://ptt.cc/', 'https://example.org:81/', 'http://example.org/']) {
    assert.throws(() => permissions(specFor(url)));
  }
  assert.throws(() => permissions(specFor('https://example.org/'), { domains: [] }));
  await assert.rejects(readPublicText('https://127.0.0.1/'), /禁止/);
  const replies = [plan, draft, { ...review, risk: 'high' }];
  const { createVersion } = fixture(context, { mentor: () => async () => replies.shift() });
  assert.equal((await createVersion(learning)).stage, 'failed');
});

dockerTest('Docker：公网数据逐版授权，试用只读样本，正式请求无参数、按作用域撤销和限流', async context => {
  const calls = [];
  const url = 'https://example.org/value';
  const online = structuredClone(program);
  online.actions.water.feed = { url, sample: '0' };
  online.source = online.source.replace('input.amount;', 'input.amount + Number(arguments[3]);');
  const replies = [plan, { spec: online, cases: programCases(1) }, { ...review, cases: programCases(3) }];
  const policy = { publicRead: true };
  const { agent, admin, createVersion, ref } = fixture(context, { mentor: () => async () => replies.shift(), programs: () => true,
    policy: () => policy, sourceFile: () => {}, fetchText: async (...args) => { calls.push(args); return '2'; } });
  const row = await createVersion(learning);
  assert.equal((await admin('preview', row, { action: water.action, input: water.input })).output.water, 8);
  const { grants } = await admin('detail', row);
  assert.deepEqual(grants, [{ action: 'water', url }]);
  await assert.rejects(admin('publish', row), /逐项/);
  await admin('publish', row, { grants });
  const request = { ...water, ref: await ref() };
  policy.publicRead = false;
  await assert.rejects(agent(request), /未开放联网/);
  policy.publicRead = true;
  await assert.rejects(agent({ ...request, input: { amount: 'wrong' } }));
  assert.equal(calls.length, 0);
  const result = await agent(request);
  assert.equal(result.output.water, 10);
  await assert.rejects(agent({ ...water, ref: result.ref }), /过于频繁/);
  assert.deepEqual(calls, [[url]]);
});

dockerTest('Docker：独立上下文、死循环、内存和返回值限制，任务失败后仍能运行', async () => {
  const execute = source => isolated({ spec: { ...program, source }, state: program.initial, action: 'water', input: water.input });
  for (const source of ['while(true){}', 'new ArrayBuffer(33554432)', 'function step(){return {state:{water:2},output:{water:"x"}}}',
    'function step(){return "x".repeat(30000)}', 'function step(){throw "private"}']) {
    await assert.rejects(execute(source), /程序失败/);
  }
  assert.deepEqual((await execute(program.source)).output, { water: 8 });
});

dockerTest('Docker：Opus 程序演练、审批、工作区副本不影响执行、禁用与遗忘', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'program-'));
  const old = process.env.FILES_DIR;
  process.env.FILES_DIR = root;
  const { workshopSourceV2 } = createFiles({ cfg: {}, KNOWN_AGENT_TOKENS: new Set() }).exports;
  if (old === undefined) delete process.env.FILES_DIR;
  else process.env.FILES_DIR = old;
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const replies = [plan, { spec: program, cases: programCases(1) }, { ...review, cases: programCases(3) }];
  let enabled = true;
  const { agent, admin, items, service } = fixture(context, { mentor: () => async () => replies.shift(),
    programs: () => enabled, sourceFile: workshopSourceV2 });
  const key = 'private:12567';
  await agent(learning, key);
  await service.idle();
  const [row] = await items();
  assert.equal(row.stage, 'pending');
  const file = path.join(root, 'private-12567', '.workshop', `${row.id}.js`);
  assert.equal(fs.readFileSync(file, 'utf8'), program.source);
  fs.writeFileSync(file, 'throw Error()');
  assert.equal((await agent({ op: 'list' }, key)).skills.length, 0);
  await admin('publish', row);
  const [{ ref }] = (await agent({ op: 'list' }, key)).skills;
  enabled = false;
  await assert.rejects(agent({ ...water, ref }, key), /未开放/);
  enabled = true;
  assert.equal((await agent({ ...water, ref }, key)).output.water, 8);
  await admin('forget', (await items())[0]);
  assert.equal(fs.existsSync(file), false);
});

test('群聊仅可贡献枚举线索；真实插件、夜间调度和审核隔离', async context => {
  pinClock('21:40');
  context.after(resetClock);
  let service;
  const calls = [];
  const replies = [practice, plan, draft, review];
  const harness = await bridgeHarness({ config: { socialV2: { tools: { skills: true }, workshop: automatic,
    nightSleep: { enabled: true, from: '22:00', to: '07:30' } } }, globals: { createWorkshop(options) {
    service = createWorkshop({ ...options, mentor: () => async (prompt, data) => { calls.push(data); return replies.shift(); } });
    return service;
  } } });
  const key = 'group:456';
  harness.getSocialV2State(key).bootstrapSent = true;
  harness.state.sessions[key] = 'clue-session';
  const server = harness.startConsoleServer();
  context.after(async () => { server.close(); await service.close(); await harness.close(); });
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const defs = nativeToolDefs({ side: 'chat', cfg: harness.cfg, base, consoleToken: () => harness.cfg.consoleToken, log: () => {} });
  const tool = defs.find(item => item.name === 'qq_skill_run');
  const call = async body => JSON.parse((await tool.execute(body, { agent: { id: 'clue-session' } })).text);
  assert.match(harness.workshopHints(key), /clue/);
  assert.doesNotMatch(harness.workshopHints(key), /learn/);
  assert.equal(harness.workshopHints('group:999'), '');
  for (const op of ['list', 'inspect', 'learn', 'status', 'study', 'ideas', 'run']) await assert.rejects(call({ op }), /未开放/);
  for (const body of [{ ...clue, goal: '原话' }, { ...clue, clue: { ...clue.clue, extra: '原话' } },
    { ...clue, clue: { ...clue.clue, subject: '群聊原话' } }, { op: 'clue', clue: {} }]) await assert.rejects(call(body));
  assert.equal((await call(clue)).noted, true);
  await assert.rejects(call(clue), /线索已足够/);
  advanceClock(660000);
  assert.equal((await call(clue)).noted, true);
  assert.equal(calls.length, 0);
  advanceClock(660000);
  harness.scheduler.tick();
  await new Promise(resolve => setImmediate(resolve));
  await service.idle();
  assert.deepEqual(calls[0], { tools: [], catalog: [], clues: [{ ...clue.clue, count: 2 }] });
  assert.equal(calls.length, 4);
  const { items, learning: counts, ideas } = await service.admin({ op: 'list' });
  assert.deepEqual(counts, { total: 2, waiting: 0, autoStudy: true });
  assert.equal(ideas.length, 0);
  assert.equal(items[0].scope, 'play:main');
  assert.equal(items[0].stage, 'pending');
  assert.ok(items[0].night && !items[0].active && !items[0].network);
  assert.deepEqual(service.cards('play:main', 'session').skills, []);
  assert.equal(harness.calls.sent.length, 0);
  await assert.rejects(call({ op: 'status', id: items[0].id }), /未开放/);
});

test('关闭线索、撤权、过期、复盘并发新线索和重启均不误发', async context => {
  pinClock('21:40');
  context.after(resetClock);
  const policy = {};
  const group = 'group:456';
  let permitted = true;
  let calls = 0;
  const box = fixture(context, { allowed: key => key === 'play:main', groupAllowed: () => permitted, policy: () => policy,
    mentor: () => async () => { calls++; await box.agent(clue, group); return { kind: 'skip' }; } });
  await assert.rejects(box.agent(clue, group));
  policy.clues = true;
  await assert.rejects(box.agent(clue, group));
  policy.groupClues = true;
  await box.agent(clue, group);
  permitted = false;
  box.service.journal.reflect('night');
  await box.service.idle();
  assert.equal(calls, 0);
  advanceClock(660000);
  permitted = true;
  box.service.journal.reflect('night');
  await box.service.idle();
  await box.restart();
  box.service.journal.reflect('night');
  await box.service.idle();
  assert.equal(calls, 1);
  assert.equal((await box.admin('list')).learning.waiting, 1);
  advanceClock(8 * 86400000);
  box.service.journal.reflect('later');
  await box.service.idle();
  assert.equal((await box.admin('list')).learning.total, 0);
  assert.equal(calls, 1);
});

test('只有线索、明确建议、持续睡眠及低风险复核一起通过才能生成待审版', async context => {
  for (const mode of ['counts', 'idea', 'wake', 'off', 'medium', 'revoked', 'network']) {
    const policy = { ...automatic, autoStudy: mode !== 'off' };
    const replies = [{ ...practice, practice: mode !== 'idea' }, plan, draft, { ...review, risk: mode === 'medium' ? 'medium' : 'low' }];
    if (mode === 'network') {
      const feed = { url: 'https://example.org/data', sample: '[]' };
      const invalid = { ...draft, spec: { ...program, actions: { water: { ...program.actions.water, feed } } } };
      replies.splice(2, 2, invalid, invalid);
    }
    let asleep = true;
    const box = fixture(context, { policy: () => policy, programs: () => true, mentor: () => async () => {
      if (mode === 'wake') asleep = false;
      if (mode === 'revoked' && replies.length === 3) policy.clues = false;
      return replies.shift();
    } });
    if (mode === 'counts') box.service.journal.observe(scope, 'qq_draw', false);
    else await box.agent(clue);
    box.service.journal.reflect('night', () => asleep);
    await box.service.idle();
    const result = await box.admin('list');
    if (['medium', 'revoked', 'network'].includes(mode)) assert.equal(result.items[0].stage, 'failed', mode);
    else {
      assert.equal(result.ideas.length, 1, mode);
      assert.equal(result.items.length, 0, mode);
    }
  }
});

test('自动改版保留旧版和进度；同夜及滚动一天限一次，待审不积压', async context => {
  pinClock('21:40');
  context.after(resetClock);
  const replies = [plan, draft, review, { ...practice, kind: 'improve', target: 1 }, plan, draft, review, practice];
  const box = fixture(context, { policy: () => automatic, mentor: () => async () => replies.shift() });
  const first = await box.createVersion(learning);
  await box.admin('publish', first);
  await box.agent({ ...water, ref: await box.ref() });
  advanceClock(86401000);
  await box.agent(clue);
  await box.agent(clue, 'play:main');
  box.service.journal.reflect('night', () => true);
  await box.service.idle();
  await box.restart();
  box.service.journal.reflect('night', () => true);
  await box.service.idle();
  const result = await box.admin('list');
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].parent, first.id);
  assert.equal(result.items[0].active, first.id);
  assert.equal(result.items[0].stage, 'pending');
  assert.equal(result.ideas[0].scope, 'play:main');
  assert.equal((await box.agent({ op: 'inspect', ref: await box.ref() })).state.water, 8);
  advanceClock(660000);
  await box.agent(clue);
  box.service.journal.reflect('later', () => true);
  await box.service.idle();
  assert.equal((await box.admin('list')).learning.waiting, 1);
});

test('夜间复盘只给 Opus 工具计数，重启不重发，自己选练习也必须审核', async context => {
  const calls = [];
  const answers = [{ kind: 'create', goal: '给花园浇水' }, plan, draft, review];
  const box = fixture(context, { mentor: () => async (prompt, data) => { calls.push(data); return answers.shift(); } });
  const { agent, admin } = box;
  box.service.journal.observe(scope, 'qq_draw', false);
  box.service.journal.observe(scope, 'qq_draw', true);
  box.service.journal.observe(scope, '用户私聊内容', false);
  box.service.journal.reflect('2026-12-14');
  box.service.journal.reflect('2026-12-14');
  await box.service.idle();
  assert.deepEqual(structuredClone(calls), [{ tools: [{ tool: 'qq_draw', total: 2, failures: 1 }], catalog: [] }]);
  const { idea } = await agent({ op: 'ideas' });
  assert.equal(idea.goal, '给花园浇水');
  const study = { op: 'study', id: idea.id };
  assert.equal((await agent({ op: 'ideas' }, 'play:main')).idea, null);
  await assert.rejects(agent(study, 'play:main'));
  await assert.rejects(agent({ ...study, goal: '改写目标' }));
  await agent(study);
  await box.service.idle();
  await assert.rejects(agent(study));
  assert.equal((await admin('list')).items[0].stage, 'pending');
  assert.equal(calls[1].goal, idea.goal);
  await box.restart();
  box.service.journal.observe(scope, 'qq_draw', false);
  box.service.journal.reflect('2026-12-14');
  await box.service.idle();
  assert.equal(calls.length, 4);
});

test('真实夜间调度：清醒、被叫醒时不复盘，重新入睡只处理一次自由时间记录', async context => {
  pinClock('21:50');
  context.after(resetClock);
  let service;
  const requests = [];
  const harness = await bridgeHarness({ config: { socialV2: { tools: { skills: true }, proactive: { enabled: false },
    nightSleep: { enabled: true, from: '22:00', to: '07:30' } } }, globals: { createWorkshop(options) {
    service = createWorkshop({ ...options, mentor: () => async (prompt, data) => {
      requests.push(data);
      return { kind: 'create', goal: '做一个拼图游戏' };
    } });
    return service;
  } } });
  context.after(async () => { await service.close(); await harness.close(); });
  const tick = async minutes => {
    advanceClock(minutes * 60000);
    harness.scheduler.tick();
    await new Promise(resolve => setImmediate(resolve));
    await service.idle();
  };
  harness.noteWorkshopUse('play:main', 'free_time', false);
  await tick(2);
  harness.nightOwnerAwakeUntil.set(scope, Date.now() + 20 * 60000);
  await tick(10);
  assert.equal(harness.sleepStateV2().kind, 'woken');
  assert.equal(requests.length, 0);
  await tick(12);
  await tick(2);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tools[0].tool, 'free_time');
  assert.match(harness.workshopHints('play:main'), /拼图游戏/);
  assert.doesNotMatch(harness.workshopHints(scope), /拼图游戏/);
});

test('空工坊也说明能委托但未学会，按窗口、文件权限和总开关更新', async context => {
  const harness = await bridgeHarness({ config: { socialV2: { tools: { skills: true } } } });
  context.after(() => harness.close());
  const prompt = () => harness.buildWakePromptV2(scope, 'privateMessage');
  assert.match(prompt(), /qq_skill_run.*learn.*Opus 5.5.*独立沙箱.*管理员批准.*还没有已批准/);
  assert.match(harness.buildWakePromptV2('play:main', 'proactiveCheck'), /qq_skill_run.*learn/);
  assert.doesNotMatch(harness.buildWakePromptV2('play:main', 'goPlay'), /qq_skill_run/);
  assert.doesNotMatch(harness.buildWakePromptV2('group:456', 'atMention'), /qq_skill_run/);
  harness.cfg.socialV2.tools.files = false;
  assert.match(prompt(), /qq_skill_run.*learn/);
  assert.doesNotMatch(prompt(), /独立沙箱/);
  harness.cfg.socialV2.tools.skills = false;
  assert.doesNotMatch(prompt(), /qq_skill_run/);
});

test('复盘只能建议整理；不传存档，停用后清理过时建议，停用复盘不再外发', async context => {
  const answers = [plan, draft, review, { kind: 'retire', target: 1, goal: '考虑暂停' }];
  const calls = [];
  const policy = {};
  const { service, agent, admin, createVersion, items, ref } = fixture(context, { policy: () => policy,
    mentor: () => async (prompt, data) => { calls.push(data); return answers.shift(); } });
  await admin('publish', await createVersion(learning));
  await agent({ ...water, ref: await ref() });
  service.journal.observe(scope, 'qq_skill_run', false);
  service.journal.reflect('2026-12-14');
  await service.idle();
  assert.deepEqual(calls[3].catalog, [{ index: 1, title: plan.title, summary: plan.summary, uses: 1 }]);
  const [idea] = (await admin('list')).ideas;
  await assert.rejects(agent({ op: 'study', id: idea.id }));
  assert.ok(await ref());
  await admin('pause', (await items())[0]);
  assert.deepEqual((await admin('list')).ideas, []);
  policy.reflection = false;
  service.journal.observe(scope, 'qq_skill_run', false);
  service.journal.reflect('2026-12-15');
  await service.idle();
  assert.equal(calls.length, 4);
});

test('真实 HTTP 与原生插件：只放行选定会话，Agent 不能审批，关停立即生效', async () => {
  let service;
  const harness = await bridgeHarness({ config: { socialV2: { tools: { skills: true }, workshop: { scopes: ['group:456'] } } },
    globals: { createWorkshop(options) {
      service = createWorkshop({ ...options, mentor: () => { const replies = [plan, draft, review]; return async () => replies.shift(); } });
      return service;
    } } });
  const key = 'group:456';
  harness.getSocialV2State(key).bootstrapSent = true;
  harness.state.sessions[key] = 'garden-session';
  const server = harness.startConsoleServer();
  try {
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const consoleToken = () => 'fixture-console-token';
    const defs = side => nativeToolDefs({ side, cfg: harness.cfg, base, consoleToken, log: () => {} });
    const play = defs('play').find(tool => tool.name === 'qq_skill_run');
    harness.getSocialV2State('play:main').bootstrapSent = true;
    harness.state.sessions['play:main'] = 'play-session';
    const own = () => play.execute({ op: 'list' }, { agent: { id: 'play-session' } });
    await assert.rejects(own(), /未开放/);
    const tool = defs('chat').find(item => item.name === 'qq_skill_run');
    await fetch(`${base}/api/status`, { headers: { 'x-console-token': consoleToken(), 'x-agent-session': 'garden-session',
      'x-qq-native-tools': 'qq_get_prompt' } });
    assert.equal(harness.workshopHints(key), '');
    const call = async body => JSON.parse((await tool.execute(body, { agent: { id: 'garden-session' } })).text);
    const admin = (body, headers = {}) => fetch(`${base}/api/workshop`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': consoleToken(), ...headers }, body: JSON.stringify(body) });
    assert.equal((await admin({ op: 'list' }, { 'x-agent-call': '1', 'x-agent-session': 'garden-session' })).status, 403);
    const job = await call(learning);
    await service.idle();
    const row = (await (await admin({ op: 'list' })).json()).items[0];
    assert.equal(job.id, row.id);
    assert.equal(row.stage, 'pending');
    assert.equal((await admin({ op: 'publish', id: row.id, revision: row.revision })).status, 200);
    assert.match(harness.workshopHints(key), /小花园/);
    harness.cfg.socialV2.workshop.scopes.push('play:main');
    assert.deepEqual(JSON.parse((await own()).text).skills, []);
    assert.equal((await fetch(`${base}/api/socialV2/skills`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': consoleToken(), 'x-agent-session': 'play-session' },
      body: JSON.stringify({ key, op: 'list' }) })).status, 403);
    const { skills } = await call({ op: 'list' });
    const result = await call({ ...water, ref: skills[0].ref });
    assert.equal(result.output.water, 8);
    harness.getSocialV2State(key).wakeConfig.lastWakeAt = Date.now();
    await assert.rejects(call({ ...water, ref: result.ref }), /引用过期/);
    harness.cfg.socialV2.workshop.scopes = [];
    await assert.rejects(call({ op: 'list' }), /未开放/);
    harness.cfg.socialV2.tools.skills = false;
    await assert.rejects(call({ op: 'list' }), /未启用/);
  } finally {
    await service?.close();
    await new Promise(resolve => server.close(resolve));
    await harness.close();
  }
});
