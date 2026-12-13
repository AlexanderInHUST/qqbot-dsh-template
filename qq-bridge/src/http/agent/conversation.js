import { guardedAction } from '../../capabilities/registry.js';

export async function checkConversation({ req, res, pathname, socialV2, agentTokenOk, sleep, relevantUnseenV2, v2ToolEnabled }) {
  const token = req.headers['x-agent-token'];
  const source = req.agentSessionKey ?? [...socialV2.conversations.keys()].find(key => agentTokenOk(key, token));
  const state = socialV2.conversations.get(source);
  const wakeAt = state?.wakeConfig.lastWakeAt;
  const previousSeq = state?.lastUnreadSeq;
  const action = guardedAction(pathname);
  const changed = () => res.destroyed || req.aborted || !agentTokenOk(source, token)
    || state !== socialV2.conversations.get(source) || wakeAt !== state.wakeConfig.lastWakeAt;
  const cancelled = { ok: false, cancelled: true, error: '等候期间会话或权限已变化，本次操作已取消' };
  const held = { ok: false, held: true, error: '对方又补了话，尚未执行。先看未读消息再决定。' };
  const delay = (state?.replyNotBefore || 0) - Date.now();
  if (delay > 0) {
    await sleep(delay);
    if (changed()) return cancelled;
  }
  if (!action || !state) return null;
  const hasFollowUp = () => ((state.replyNotBefore && (state.lastAiReplyAt || 0) < wakeAt)
    || state.lastUnreadSeq !== previousSeq) && relevantUnseenV2(source, state).length > 0;
  if (hasFollowUp()) return held;
  req.beforeSend = () => {
    if (changed() || socialV2.paused || !v2ToolEnabled(action.flag)) req.stopped = cancelled;
    else if (hasFollowUp()) req.stopped = held;
    if (req.stopped) throw Object.assign(new Error(req.stopped.error), { statusCode: 409 });
    return true;
  };
  return null;
}
