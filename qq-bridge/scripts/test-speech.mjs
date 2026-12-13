import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { capabilitiesFor, checkArgs, parametersOf } from '../src/qq-capabilities.js';
import { checkSpeech, makeSpeechPlan } from '../src/speech-contract.js';
import { deliveryError } from '../src/qq-model-view.js';
import { neonCandidate, neonRequest } from '../src/gemini-speech.js';

const key = 'group:456';
const endpoint = 'https://example.invalid/v1/chat/completions';
const card = '不发送的身份信息<!-- grow:voice -->有时说呀<!-- /grow:voice -->不发送的经历';
const draft = '我刚才看见了';
const spoken = '我刚刚看到了呀';

async function fixture(context, mode, model, onSend, review = () => true) {
  const requests = [];
  const reviews = [];
  const sent = [];
  const mock = async (url, init = {}) => {
    const body = JSON.parse(init.body || '{}');
    if (url === 'https://api.aiohub.org/v1beta/models/gemini-4-neon:generateContent') {
      requests.push({ body, auth: init.headers['x-goog-api-key'] === 'test-key', redirect: init.redirect });
      const parts = [{ thought: true, text: '内部' }, { text: JSON.stringify([spoken]) }];
      return { ok: true, json: async () => ({ candidates: [{ finishReason: 'STOP', content: { parts } }] }) };
    }
    if (String(url) === 'http://extras:8940/speech/render') {
      requests.push({ ...body, auth: !!init.headers.authorization });
      return { ok: true, json: async () => ({ candidate: [spoken] }) };
    }
    if (String(url).endsWith('/speech/review')) {
      reviews.push(body);
      const allow = await review(body);
      return { ok: true, json: async () => ({ allow }) };
    }
    if (url === endpoint) {
      requests.push(body);
      const content = model ? await model(init) : JSON.stringify([spoken]);
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    }
    if (String(url).endsWith('/self/card')) return { ok: true, json: async () => ({ ok: true, regions: { voice: '现在的语气', likes: '私下的爱好' } }) };
    if (String(url).endsWith('/self/profile/decision')) return { status: 200, json: async () => ({ ok: true, status: body.action }) };
    if (String(url).endsWith('/send_group_msg')) {
      sent.push(body.message);
      if (onSend?.(sent.length) === false) return { ok: true, json: async () => ({ status: 'failed', retcode: 1200, message: '未投递' }) };
    }
    return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 20 } }) };
  };
  const harness = await bridgeHarness({
    globals: { fetch: mock, process: { pid: process.pid, platform: process.platform, env: { AIOHUB_API_KEY: 'test-key' } } },
    files: { 'roles/测试鱼.md': card, 'state/current-role.json': { role: '测试鱼', mode: 'active' } },
    config: { socialV2: { growth: { enabled: true }, proactive: { enabled: false },
      speech: { mode, targets: [key], endpoint, model: 'speaker', timeoutMs: 250, keepSamples: true } } },
  });
  const state = harness.getSocialV2State(key);
  harness.appendSocialV2Message(key, '群友甲', '不发送的聊天记录', '', false, false, '10', [], '6789');
  await harness.refreshGrowthV2();
  await harness.sendWakePromptV2(key, 'question');
  const server = harness.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await harness.close();
  });
  const call = async (path, body, agent = true) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?key=${key}`, {
      headers: { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json',
        ...(agent ? { 'x-agent-token': state.agentToken } : {}) },
      ...(body ? { method: 'POST', body: JSON.stringify({ key, ...body }) } : {}),
    });
    return response.json();
  };
  const send = (extra = {}) => call('/api/socialV2/send-message', { messages: [draft], ...extra });
  return { requests, reviews, sent, harness, state, send, call };
}

test('同模型只走内部表达接口，改写仍复核；备用、混配或未通过时保留原稿', async (context) => {
  const { harness, requests, reviews } = await fixture(context, 'live', null, null, () => reviews.length === 1);
  Object.assign(harness.cfg.dsh, { provider: 'deepseek-official', model: 'deepseek-flash' });
  const config = harness.cfg.socialV2.speech = { mode: 'live', provider: 'thinking', targets: [key] };
  assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [spoken]);
  assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [draft]);
  config.endpoint = endpoint;
  assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [draft]);
  delete config.endpoint;
  harness.app.chatRouteV2 = () => ({ provider: 'fallback' });
  assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [draft]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], { model: 'deepseek-flash', payload: { voice: '现在的语气', drafts: [draft] }, auth: false });
  assert.deepEqual(reviews.map((row) => row.phase), ['compare', 'compare']);
});

test('Gemini 只走固定地址，外发和改写分别复核，拒绝时不换稿', async (context) => {
  const approvals = [false, true, false, true, true];
  const { harness, requests, reviews } = await fixture(context, 'live', null, null, () => approvals.shift());
  const config = harness.cfg.socialV2.speech = { mode: 'live', provider: 'aiohub-gemini', model: 'gemini-4-neon', targets: [key] };
  assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [draft]);
  assert.equal(requests.length, 0);
  assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [draft]);
  config.thinkingLevel = 'LOW';
  assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [spoken]);
  config.endpoint = endpoint;
  assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [draft]);
  assert.deepEqual(reviews.map((row) => row.phase), ['disclose', 'disclose', 'compare', 'disclose', 'compare']);
  assert.deepEqual(requests.map(({ body }) => body.generationConfig.thinkingConfig), [{ thinkingLevel: 'MEDIUM' }, { thinkingLevel: 'LOW' }]);
  const { body, auth, redirect } = requests[0];
  assert.ok(auth);
  assert.equal(redirect, 'error');
  assert.match(body.systemInstruction.parts[0].text, /现在的语气/);
  assert.doesNotMatch(JSON.stringify(body), /不发送|私下的爱好|group:456|群友甲/);
  assert.deepEqual(JSON.parse(body.contents.at(-1).parts[0].text), { drafts: [draft] });
  assert.deepEqual(body.safetySettings, [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }]);
});

test('Gemini 固定前缀不含草稿，意图不带原稿，截断和拦截不可采用', () => {
  const prefix = (text) => neonRequest({ voice: '随意', drafts: [text] }).contents.slice(0, -1);
  assert.deepEqual(prefix(draft), prefix(spoken));
  const plan = { intent: '打招呼' };
  const request = neonRequest({ voice: '随意', plan, drafts: [draft] });
  assert.equal(request.contents.length, 1);
  assert.deepEqual(JSON.parse(request.contents[0].parts[0].text), { plan });
  for (const finishReason of ['SAFETY', 'MAX_TOKENS']) {
    assert.throws(() => neonCandidate({ candidates: [{ finishReason, content: { parts: [{ text: '["你好"]' }] } }] }));
  }
});

test('参照和审阅仅供控制台，拒绝会话令牌', async (context) => {
  const { call } = await fixture(context, 'off');
  assert.equal((await call('/api/personaSnapshot')).ok, false);
  assert.equal((await call('/api/selfProfile/decision', { action: 'approve' })).ok, false);
  assert.equal((await call('/api/personaSnapshot', null, false)).snapshot.voice, '现在的语气');
  assert.equal((await call('/api/selfProfile/decision', { action: 'approve' }, false)).status, 'approve');
});

test('关闭、其他会话、逐字、引用、链接和数字不请求表达模型', async (context) => {
  const { harness, send, requests } = await fixture(context, 'off');
  assert.equal((await send()).ok, true);
  harness.cfg.socialV2.speech.mode = 'live';
  assert.equal((await send({ verbatim: true })).ok, true);
  await harness.renderSpeechV2('private:123', [draft]);
  await harness.renderSpeechV2(key, [draft], { replyToMessageId: 10 });
  await harness.renderSpeechV2(key, [draft], { atUserId: 100 });
  await harness.renderSpeechV2(key, ['看 https://example.invalid']);
  await harness.renderSpeechV2(key, ['明天 10 点']);
  assert.equal(requests.length, 0);
});

test('只带当前语气和草稿，QQ、工具回执和聊天记录都是最终文本', async (context) => {
  const { send, requests, sent, state } = await fixture(context, 'live');
  const result = await send();
  assert.deepEqual(result.spoken, [spoken], JSON.stringify(result));
  assert.deepEqual(JSON.parse(requests[0].messages[1].content), { voice: '现在的语气', drafts: [draft] });
  assert.doesNotMatch(JSON.stringify(requests), /不发送|私下的爱好|group:456|群友甲/);
  assert.equal(requests[0].model, 'speaker');
  assert.equal(sent.length, 1);
  assert.ok(JSON.stringify(sent).includes(spoken));
  assert.equal(state.recentMessages.at(-1).text, spoken);
});

test('旁路只发原话，试说的样本仅供控制台查看', async (context) => {
  const { call, send, sent, state } = await fixture(context, 'shadow');
  assert.equal((await send()).spoken, undefined);
  assert.ok(JSON.stringify(sent).includes(draft));
  assert.equal(state.recentMessages.at(-1).text, draft);
  assert.equal((await call('/api/speech')).ok, false);
  assert.deepEqual((await call('/api/speech', null, false)).samples[0].candidate, [spoken]);
  assert.equal((await call('/api/continuity')).ok, false);
  const snapshot = await call('/api/continuity', null, false);
  assert.equal(snapshot.reminders.active, 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /群友甲|group:456|我刚才/);
});

test('意图旁路不发原稿给表达服务，候选绝不发送或写入聊天', async (context) => {
  const { harness, requests, send, call, sent, state } = await fixture(context, 'shadow', () => '["明天给你看"]',
    null, ({ phase }) => phase === 'disclose');
  const tool = capabilitiesFor('chat').find((cap) => cap.name === 'qq_send_message');
  assert.equal(parametersOf(tool, harness.cfg).properties.speechPlan, undefined);
  harness.cfg.socialV2.speech.intentShadow = true;
  assert.ok(parametersOf(tool, harness.cfg).properties.speechPlan);
  const speechPlan = { intent: '确认看见', tone: '随意', avoid: ['约定时间'], extra: '不应该带上' };
  await send();
  await send({ speechPlan: { ...speechPlan, facts: ['带数字123456'] } });
  assert.equal(requests.length, 0);
  assert.ok((await send({ speechPlan })).ok);
  const payload = JSON.parse(requests[0].messages[1].content);
  assert.equal(payload.plan.intent, speechPlan.intent);
  assert.equal(payload.plan.extra, undefined);
  assert.equal(payload.drafts, undefined);
  assert.equal((await call('/api/speech', null, false)).samples[0].candidate[0], '明天给你看');
  assert.equal((await call('/api/speech', null, false)).samples[0].verdict, 'compare');
  assert.equal(state.recentMessages.at(-1).text, draft);
  harness.cfg.socialV2.speech.mode = 'live';
  await send({ speechPlan });
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(sent), /明天/);
});

test('改口、额外承诺、多条、非 JSON 和超时都退回草稿', async (context) => {
  const outputs = ['["我刚才没看见"]', '["明天给你看"]', '["我刚才看见了","好"]', 'bad'];
  const { harness, send, state } = await fixture(context, 'live', ({ signal }) => outputs.shift() ??
    new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    null, ({ phase }) => phase === 'disclose');
  for (let index = 0; index < 5; index++) {
    const result = await send();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(state.recentMessages.at(-1).text, draft);
  }
  const { counts } = harness.speechSnapshotV2();
  assert.equal(counts.rejected, 3);
  assert.equal(counts.failed, 2);
});

test('等待表达时暂停，不能发出旧回复', async (context) => {
  const { harness, send, sent } = await fixture(context, 'live', () => {
    harness.socialV2.paused = true;
    return JSON.stringify([spoken]);
  });
  assert.equal((await send()).ok, false);
  assert.equal(sent.length, 0);
});

const plan = { intent: '确认看见', tone: '随意', facts: ['已经看见'], avoid: ['约定时间'] };

test('Gemini 意图模式只发送公开语气和计划，后端复核时才补全当前语气', async (context) => {
  const { harness, requests, reviews, send } = await fixture(context, 'live');
  harness.cfg.socialV2.speech = { mode: 'live', provider: 'aiohub-gemini', model: 'gemini-4-neon',
    targets: [key], strategy: 'intent', publicVoice: '简短轻快', thinkingLevel: 'LOW', timeoutMs: 15000 };
  await send();
  assert.equal(requests.length, 0);
  assert.deepEqual((await send({ speechPlan: plan })).spoken, [spoken]);
  assert.match(requests[0].body.systemInstruction.parts[0].text, /简短轻快/);
  assert.doesNotMatch(JSON.stringify(requests), /现在的语气|不发送|群友|我刚才看见了|group:456/);
  assert.equal(reviews[0].referenceVoice, undefined);
  assert.equal(reviews[1].referenceVoice, '现在的语气');
  harness.cfg.socialV2.speech.publicVoice = '';
  await send({ speechPlan: plan });
  assert.equal(requests.length, 1);
});

test('单窗口意图模式只交付意图，后端按实际回执记住说法', async (context) => {
  const { harness, send, requests, state } = await fixture(context, 'live');
  const tool = capabilitiesFor('chat').find((cap) => cap.name === 'qq_send_message');
  const args = { messages: [draft], speechPlan: plan };
  assert.ok(checkArgs(tool, args, harness.cfg));
  harness.cfg.socialV2.speech.strategy = 'intent';
  assert.ok(parametersOf(tool, harness.cfg).properties.speechPlan);
  assert.equal(checkArgs(tool, args, harness.cfg), null);
  const result = await send(tool.call(args, { key }).body);
  assert.deepEqual(result.spoken, [spoken]);
  assert.equal(state.recentMessages.at(-1).text, spoken);
  assert.deepEqual(JSON.parse(requests[0].messages[1].content), { voice: '现在的语气', plan: makeSpeechPlan(plan, [draft]) });
  assert.doesNotMatch(JSON.stringify(requests), /群友|我刚才看见了|私下|group:456/);
  assert.equal(harness.speechSnapshotV2().samples.length, 0);
});

test('无意图、额外承诺、模型不批准称呼、配置误写、多窗口试用均不传原稿', async (context) => {
  const { harness, send, requests, state, reviews } = await fixture(context, 'live', null, null, () => false);
  const config = harness.cfg.socialV2.speech;
  config.strategy = 'intent';
  for (const speechPlan of [null, { ...plan, newPromises: ['明天去'] }, { ...plan, allowedAddress: ['妈妈'] }]) {
    await send({ speechPlan });
  }
  config.targets.push('private:123');
  await send({ speechPlan: plan });
  config.strategy = 'typo';
  await send();
  config.strategy = 'polish';
  await send({ speechPlan: plan });
  assert.deepEqual(reviews.map((row) => row.payload.plan.allowedAddress), [['妈妈']]);
  assert.equal(requests.length, 0);
  assert.equal(state.recentMessages.at(-1).text, draft);
});

test('结构检查从不批准改写，任何措辞都交给后端模型', () => {
  const options = { plan: makeSpeechPlan(plan, [draft]) };
  for (const text of ['我刚才没看见', '我刚才看见了？', '爸爸我刚才看见了', '我刚才看见了明天去', '我刚才看见了呢', '我刚才，看见了', '好\n']) {
    assert.notEqual(checkSpeech([draft], [text], options), 'accepted');
  }
  assert.equal(checkSpeech([draft], [draft], options), 'unchanged');
  assert.equal(checkSpeech([draft], [spoken], options), 'needsReview');
  assert.equal(checkSpeech([draft], ['刚才我瞧见了'], options), 'needsReview');
});

test('双气泡允许六个事实，不扩展称呼、单气泡或总长度', () => {
  const facts = Array(6).fill('已经看见');
  assert.ok(makeSpeechPlan({ ...plan, facts }, [draft, spoken]));
  assert.equal(makeSpeechPlan({ ...plan, facts }, [draft]), null);
  assert.equal(makeSpeechPlan({ ...plan, allowedAddress: facts }, [draft, spoken]), null);
  assert.equal(makeSpeechPlan({ ...plan, facts: [...facts, draft] }, [draft, spoken]), null);
  assert.equal(makeSpeechPlan({ ...plan, facts: Array(6).fill('已经看见'.repeat(20)) }, [draft, spoken]), null);
});

test('外发明确拒绝、返回异常和两阶段超时分开统计，均保留原话', async (context) => {
  const decisions = [false, 'true', new DOMException('timeout', 'TimeoutError'), true, new DOMException('timeout', 'TimeoutError')];
  const { harness, requests } = await fixture(context, 'live', null, null, () => {
    const outcome = decisions.shift();
    if (typeof outcome === 'object') throw outcome;
    return outcome;
  });
  for (let index = 0; index < 4; index++) assert.deepEqual(await harness.renderSpeechV2(key, [draft]), [draft]);
  assert.equal(requests.length, 1);
  const { counts, reasons } = harness.speechSnapshotV2();
  assert.equal(counts.failed, 3);
  assert.equal(counts.rejected, 1);
  assert.deepEqual({ ...reasons }, { disclose: 1, discloseError: 1, discloseTimeout: 1, compareTimeout: 1 });
});

test('同一草稿和候选由上下文复核决定，发给表达服务前也必须明确获准', async (context) => {
  const decisions = [false, 'true', true, false, true, true, true, new Error('timeout')];
  const { send, requests, reviews, state } = await fixture(context, 'live', () => '["刚才我瞧见了"]', null, () => {
    const decision = decisions.shift();
    if (decision instanceof Error) throw decision;
    return decision;
  });
  for (const expected of [draft, draft, draft, '刚才我瞧见了', draft]) {
    await send();
    assert.equal(state.recentMessages.at(-1).text, expected);
  }
  assert.equal(requests.length, 3);
  assert.equal(reviews[0].context.at(-1).text, '不发送的聊天记录');
  assert.notDeepEqual(reviews[3].context, reviews[5].context);
  assert.deepEqual(reviews[3].candidate, reviews[5].candidate);
  assert.doesNotMatch(JSON.stringify(requests), /不发送的聊天记录/);
});

test('表达中插话或换版本，三个接口均放弃原回复且不占用额度', async (context) => {
  let step = 0;
  const { harness, state, call, send, sent } = await fixture(context, 'live', () => {
    if (step++ === 0) harness.appendSocialV2Message(key, '群友甲', '等等', '', false, false, '11', [], '6789');
    else if (step === 2) harness.cfg.socialV2.speech.model = 'new';
    else harness.growthV2().regions.voice = '别的语气';
    return JSON.stringify([spoken]);
  });
  const results = [await send(), await call('/api/socialV2/send-burst', { messages: [draft] }),
    await call('/api/send/group', { groupId: '456', token: state.agentToken, message: draft })];
  for (const result of results) {
    assert.equal(result.held, true, JSON.stringify(result));
    assert.deepEqual(result.notSent, [draft]);
    assert.deepEqual(result.spoken, []);
  }
  assert.equal(sent.length, 0);
  assert.equal(state.sendTimes.length, 0);
  assert.equal(state.recentMessages.filter((row) => row.isSelf).length, 0);
});

test('同窗口并发不抢发，排队中插话仍取消，下一次可以正常发', async (context) => {
  const waiting = Promise.withResolvers();
  const queue = Promise.withResolvers();
  const { harness, send, sent, state } = await fixture(context, 'live', () => {
    waiting.resolve();
    return JSON.stringify([spoken]);
  });
  void harness.enqueueSend(key, () => queue.promise);
  const first = send();
  await waiting.promise;
  try {
    assert.equal((await send()).ok, false);
    harness.appendSocialV2Message(key, '群友甲', '先别发了', '', false, false, '11', [], '6789');
  } finally { queue.resolve(); }
  assert.equal((await first).held, true);
  assert.equal(sent.length, 0);
  assert.equal(state.sendTimes.length, 0);
  assert.deepEqual((await send()).spoken, [spoken]);
});

test('第二条失败，只确认改写后实发的第一条，回执传回工具且不重复记账', async (context) => {
  const { send, state } = await fixture(context, 'live', () => JSON.stringify([spoken, '我不知道呀']), (count) => count === 1);
  const result = await send({ messages: [draft, '我不知道'], gapMode: 'fixed', gapMs: 10 });
  assert.equal(result.ok, false);
  assert.deepEqual(result.spoken, [spoken]);
  assert.deepEqual(result.notSent, ['我不知道']);
  assert.match(deliveryError(result, '失败'), /"spoken":\["我刚刚看到了呀"\]/);
  assert.equal(state.sendTimes.length, 1);
  assert.equal(state.recentMessages.filter((row) => row.isSelf).length, 1);
  assert.equal(state.recentMessages.at(-1).text, spoken);
});

test('网关没有回执，区分送达未知和未尝试，不提示直接重发', async (context) => {
  const { send, state, sent } = await fixture(context, 'live', () => JSON.stringify([spoken, '我不知道呀']), () => {
    throw new Error('timeout');
  });
  const result = await send({ messages: [draft, '我不知道'] });
  assert.equal(result.ok, false);
  assert.match(result.error, /送达情况未知/);
  assert.deepEqual(result.spoken, []);
  assert.deepEqual(result.uncertain, [spoken]);
  assert.deepEqual(result.notSent, ['我不知道']);
  assert.match(deliveryError(result, '未确认'), /"uncertain"/);
  assert.equal(sent.length, 1);
  assert.equal(state.recentMessages.filter((row) => row.isSelf).length, 0);
});

test('分条间插话只记首条，额度只扣一条', async (context) => {
  const { harness, send, state, sent } = await fixture(context, 'live', () => JSON.stringify([spoken, '好的呀']), () => {
    harness.appendSocialV2Message(key, '群友甲', '停一下', '', false, false, '11', [], '6789');
  });
  const result = await send({ messages: [draft, '好的'], gapMode: 'fixed', gapMs: 10 });
  assert.equal(result.interrupted, true);
  assert.deepEqual(result.spoken, [spoken]);
  assert.deepEqual(result.notSent, ['好的']);
  assert.equal(state.sendTimes.length, 1);
  assert.equal(sent.length, 1);
});
