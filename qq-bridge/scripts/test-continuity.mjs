import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { pinClock, advanceClock } from './lib/test-clock.mjs';

const key = 'group:456';
const config = { socialV2: { nightSleep: { enabled: true, from: '23:00', to: '08:00' },
  wake: { batchWindowMs: 1000 }, proactive: { enabled: false }, initiate: { enabled: true, targets: [key] } } };

async function restart(bridge) {
  bridge.flushSocialV2State();
  const files = {};
  for (const name of fs.readdirSync(`${bridge.temp}/state/social-v2`, { recursive: true })) {
    if (name.endsWith('.json')) files[`state/social-v2/${name}`] = fs.readFileSync(`${bridge.temp}/state/social-v2/${name}`, 'utf8');
  }
  await bridge.close();
  return bridgeHarness({ config, files });
}

test('夜里被叫、重启、起床补一次；旁人的闲聊不算接话', async () => {
  pinClock('03:00');
  let bridge = await bridgeHarness({ config });
  try {
    bridge.getSocialV2State(key).bootstrapSent = true;
    const record = { key, at: Date.now() - 15000, sent: true };
    bridge.socialV2.life.initiates = [record];
    const incoming = (id, message) => bridge.handleIncoming('group', '456', {
      self_id: 999, user_id: 777, group_id: 456, message_id: id, message, sender: { nickname: 'test' },
    }, bridge.cfg);
    await incoming(1, [{ type: 'text', data: { text: '今晚谁来踢球' } }]);
    assert.equal(record.answeredAt, undefined);
    await incoming(2, [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: '在吗' } }]);
    assert.ok(record.answeredAt);
    bridge = await restart(bridge);
    assert.equal(bridge.calls.prompts.length, 0);
    advanceClock(6 * 3600000);
    bridge.scheduler.tick();
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(bridge.calls.prompts.length, 1);
    assert.ok(bridge.getSocialV2State(key).morningWakeAt);
  } finally { await bridge.close(); }
});

test('已投递未执行的约定重启后核实，确认后再次重启不会重放', async () => {
  pinClock('13:00');
  let bridge = await bridgeHarness({ config });
  try {
    const { id } = bridge.remindMeV2(key, { note: '发拼图截图', minutes: 10 });
    advanceClock(11 * 60000);
    await bridge.reminderTickV2();
    assert.equal(bridge.calls.prompts.length, 1);
    bridge = await restart(bridge);
    advanceClock(11 * 60000);
    await bridge.reminderTickV2();
    assert.match(bridge.calls.prompts[0].content[0].text, /先查最近已发/);
    assert.ok(bridge.remindMeV2(key, { done: id }).ok);
    bridge = await restart(bridge);
    advanceClock(11 * 60000);
    await bridge.reminderTickV2();
    assert.equal(bridge.calls.prompts.length, 0);
    assert.equal(bridge.socialV2.reminderHistory[0].id, id);
  } finally { await bridge.close(); }
});
