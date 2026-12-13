// 出口关卡（2026-11-08）：往 QQ 发的东西都从 qqOut 出去，二代模式下桥接替她说的话（legacy）一律拦下，
// 系统提示只能去主人通知的地方，白名单外、带会话令牌的都发不出去。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}
const config = { sendDelayMs: 0, socialV2: { nightSleep: { enabled: false } } };
const sentHttp = (h) => h.calls.http.filter((c) => /send_(group|private)_msg$/.test(c.url));

await test('群里正在等回执时私聊独立发送，同一群整组顺序不变', async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const order = [];
  const fetch = async (url, init) => {
    if (/send_(group|private)_msg$/.test(url)) {
      const message = JSON.parse(init.body).message[0].data.text;
      order.push(message);
      if (message === '群一') { started.resolve(); await gate.promise; }
    }
    return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
  };
  const bridge = await bridgeHarness({ config, globals: { fetch } });
  try {
    const batch = bridge.sendMessagesV2('group:456', ['群一', '群二'], [30]);
    await started.promise;
    const next = bridge.sendMessagesV2('group:456', ['群三'], []);
    const direct = bridge.sendMessagesV2('private:123', ['私聊'], []);
    await Promise.race([direct, new Promise((resolve) => setTimeout(resolve, 500))]);
    assert.deepEqual(order, ['群一', '私聊']);
    gate.resolve();
    await Promise.all([batch, next, direct]);
    assert.deepEqual(order, ['群一', '私聊', '群二', '群三']);
  } finally { gate.resolve(); await bridge.close(); }
});

await test('发送失败不堵队列，跨会话起发仍错峰', async () => {
  const bridge = await bridgeHarness({ config: { ...config, sendDelayMs: 100 } });
  try {
    const failed = bridge.enqueueSend('group:456', () => { throw new Error('offline'); });
    const retry = bridge.sendMessagesV2('group:456', ['继续'], []);
    await assert.rejects(failed, /offline/);
    await retry;
    const start = Date.now();
    await bridge.sendMessagesV2('private:123', ['收到'], []);
    assert.ok(Date.now() - start >= 80);
    assert.equal(sentHttp(bridge).length, 2);
  } finally { await bridge.close(); }
});

await test('legacy 发不出去，记进拦下的', async () => {
  const h = await bridgeHarness({ config });
  try {
    await h.sendToQQ('group:456', '⏰ 等待回答超时，已取消该请求', 'legacy');
    assert.deepEqual(h.calls.sent, []);
    const snap = h.outboundSnapshot();
    assert.equal(snap.blocked, 1);
    assert.equal(snap.recent.at(-1).origin, 'legacy');
    assert.match(snap.recent.at(-1).blocked, /不替她说话/);
  } finally { await h.close(); }
});

await test('系统提示只去主人通知的地方', async () => {
  const h = await bridgeHarness({ config });
  try {
    await h.notifyOwnerOnly('group:456', '⚠️ agent 处理出错：x');
    assert.equal(h.calls.sent.length, 1);
    assert.equal(h.calls.sent[0].kind, 'private');
    assert.equal(String(h.calls.sent[0].id), '123');
    await h.sendToQQ('group:456', '⚠️ 冒充系统提示', 'notice');
    assert.equal(h.calls.sent.length, 1, '发到别处的 notice 要拦下');
    assert.match(h.outboundSnapshot().recent.at(-1).blocked, /系统提示只能发到 private:123/);
  } finally { await h.close(); }
});

await test('她的话：走 HTTP，白名单外和带令牌的拦下', async () => {
  const h = await bridgeHarness({ config });
  try {
    await h.onebotSend('group', '456', '在呢', null, null);
    assert.equal(sentHttp(h).length, 1);
    assert.equal(h.outboundSnapshot().recent.at(-1).origin, 'her');
    await assert.rejects(h.qqOut('group:789', [{ type: 'text', data: { text: 'hi' } }], { origin: 'her' }), /白名单/);
    const tok = 'ab'.repeat(20);
    h.rememberAgentToken('group:456', tok);
    await assert.rejects(h.qqOut('group:456', [{ type: 'text', data: { text: `令牌 ${tok}` } }], { origin: 'her' }), /会话令牌/);
    await assert.rejects(h.qqOut('group:456', 'x', { origin: 'whoever' }), /不认识的来路/);
    assert.equal(sentHttp(h).length, 1, '拦下的都没发出去');
    assert.equal(h.outboundSnapshot().blocked, 3);
  } finally { await h.close(); }
});

await test('表情、图走同一个关卡', async () => {
  const h = await bridgeHarness({ config });
  try {
    await h.sendImageBufferV2('group:456', Buffer.from('png'));
    assert.equal(sentHttp(h).length, 1);
    const last = h.outboundSnapshot().recent.at(-1);
    assert.equal(last.origin, 'her');
    assert.equal(last.kinds, 'image');
  } finally { await h.close(); }
});

process.exit(failures ? 1 : 0);
