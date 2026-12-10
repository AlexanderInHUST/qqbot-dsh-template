// qqbot_agent：黑话学习会话学完一次上下文太大就换新会话（slang.rotateContextTokens，默认 6 万，0 = 不换）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

async function fixture(slang, run) {
  const h = await bridgeHarness({ config: { slang: { enabled: true, ...slang } } });
  try { await run(h); } finally { await h.close(); }
}

test('超过 6 万就换新会话，没超过照旧用', () => fixture({}, async (h) => {
  h.app.slangLearnerSessionId = 'slang-1';
  h.learnerSessions.add('slang-1');
  h.sessionContextTokens.set('slang-1', 59000);
  h.rotateSlangLearnerIfBig('slang-1');
  assert.equal(h.app.slangLearnerSessionId, 'slang-1', '没到 6 万不换');
  h.sessionContextTokens.set('slang-1', 61000);
  h.rotateSlangLearnerIfBig('slang-1');
  assert.equal(h.app.slangLearnerSessionId, null, '下次学的时候建新会话');
  assert.equal(h.learnerSessions.has('slang-1'), false);
  assert.equal(h.sessionContextTokens.has('slang-1'), false);
}));

test('不是当前学习会话的不管；rotateContextTokens 0 不换', () => fixture({ rotateContextTokens: 0 }, async (h) => {
  h.app.slangLearnerSessionId = 'slang-2';
  h.sessionContextTokens.set('slang-2', 500000);
  h.rotateSlangLearnerIfBig('slang-2');
  assert.equal(h.app.slangLearnerSessionId, 'slang-2');
  h.cfg.slang.rotateContextTokens = 60000;
  h.sessionContextTokens.set('other', 500000);
  h.rotateSlangLearnerIfBig('other');
  assert.equal(h.app.slangLearnerSessionId, 'slang-2', '别的会话不算');
}));
