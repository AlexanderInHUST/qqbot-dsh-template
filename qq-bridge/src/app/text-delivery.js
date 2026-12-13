import { SENSITIVE_RE } from '../sensitive.js';

export function createTextDelivery(app) {
  const { cfg } = app;
  const busy = new Set();
  const fail = (status, error, details = {}) => ({ status, data: { ok: false, error, ...details } });
  const ok = (data) => ({ status: 200, data });

  function parseMessages(raw) {
    if (typeof raw === 'string' && /^[\["]/.test(raw.trim())) {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed === 'string' || Array.isArray(parsed)) raw = parsed;
      } catch {}
    }
    return (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [])
      .map((text) => String(text ?? '').trim()).filter(Boolean);
  }

  function validate(messages, send) {
    if (!messages.length) return fail(400, 'key 和 messages 不能为空');
    if (send.burstEnabled === false && messages.length > 1) return fail(403, '已禁用多条发送，请合并为一条消息');
    const maxMsgs = Math.max(1, Number(send.burstMaxMessages) || 8);
    const maxChars = Math.max(1, Number(send.maxMessageChars) || 500);
    if (messages.length > maxMsgs) return fail(400, `最多发送 ${maxMsgs} 条`);
    for (const text of messages) {
      if (text.length > maxChars) return fail(400, `单条消息不能超过 ${maxChars} 字`);
      if (SENSITIVE_RE.test(text)) return fail(403, '消息含敏感信息，已阻止发送');
    }
    return null;
  }

  function reserve(state, send, count, now) {
    const exceeds = (limit, period) => Number(limit) > 0 && state.sendTimes.filter((time) => now - time < period).length + count > Number(limit);
    if (exceeds(send.maxSendPerMinute, 60000) || exceeds(send.maxSendPerHour, 3600000)) return false;
    state.sendTimes.push(...Array(count).fill(now));
    return true;
  }

  function settle(state, now, unused) {
    for (let index = 0; index < unused; index++) {
      const slot = state.sendTimes.lastIndexOf(now);
      if (slot >= 0) state.sendTimes.splice(slot, 1);
    }
    if (state.sendTimes.length > 500) state.sendTimes = state.sendTimes.slice(-500);
  }

  async function deliverTextV2({ key, body, flag, byPlay, authorized }) {
    const burst = flag === 'sendBurst';
    const legacy = !burst && flag !== 'sendMessage';
    const [kind, id] = key.split(':');
    const quote = String(body.replyToMessageId ?? '').trim();
    const quotedText = flag === 'sendMessage' && !!quote;
    if (quotedText && !app.v2ToolEnabled('reply')) return fail(403, '工具未启用：qq_reply');
    const at = burst ? null : body.atUserId ?? null;
    if (burst && quote) return fail(400, 'qq_send_burst 暂不支持引用，请使用 qq_reply');
    if (quote && !/^-?[1-9]\d*$/.test(quote)) return fail(400, 'replyToMessageId 必须是非零整数（消息 id 可能为负数）');
    if (kind === 'private' && at) return fail(400, '私聊不需要 @');
    const asked = legacy ? [body.message] : parseMessages(body.messages);
    const drafts = legacy ? asked : app.mergeBubblesV2(asked, app.bubbleCapV2(key));
    const send = cfg.socialV2?.send ?? {};
    const invalid = validate(drafts, send);
    if (invalid) return invalid;
    const state = app.getSocialV2State(key);
    const guard = app.captureSendGuard(key);
    const permitted = () => {
      guard();
      if (!authorized() || app.socialV2.paused || app.shouldBlockSilentReply(key) || !app.v2ToolEnabled(flag)
        || (quotedText && !app.v2ToolEnabled('reply'))) {
        throw Object.assign(new Error('发送已取消：会话或发言权限已变化'), { statusCode: 403 });
      }
    };
    const speech = cfg.socialV2?.speech;
    const live = !byPlay && speech?.mode === 'live' && Array.isArray(speech.targets) && speech.targets.includes(key);
    if (busy.has(key)) return fail(409, '上一条仍在准备发送，请先等回执再决定是否继续');
    if (live) busy.add(key);
    try {
      const seq = state.lastUnreadSeq;
      const last = state.recentMessages.at(-1);
      const version = live ? app.speechVersionV2() : null;
      const changed = () => live && (seq !== state.lastUnreadSeq || last !== state.recentMessages.at(-1) || version !== app.speechVersionV2());
      const holdOptions = { drafts, replyToMessageId: quote, atUserId: at, byPlay };
      const held = await app.preSendHoldV2(key, holdOptions);
      if (held) return ok(held);
      permitted();
      if (byPlay) {
        const denied = app.playShareGateV2(key, true, { big: body.big === true });
        if (denied) return fail(429, denied, { playShareLimited: true });
        const looked = app.playLookFirstV2(key, drafts);
        if (looked) return ok(looked);
      }
      const now = Date.now();
      if (!reserve(state, send, drafts.length, now)) return fail(429, '发送频率超限，请稍后再试');
      let messages = drafts;
      let sent = [];
      let failure = null;
      let resolved;
      let delays;
      let stale = false;
      let lateHold = null;
      const ready = (index) => {
        permitted();
        stale ||= changed();
        if (!stale && index === 0 && seq !== state.lastUnreadSeq) lateHold = app.preSendHoldV2(key, holdOptions);
        return !stale && !lateHold;
      };
      try {
        if (quote) {
          resolved = await app.resolveReplyTargetV2(state, kind, Number(id), quote);
          if (!resolved) return fail(400, '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）');
        }
        if (ready() && !byPlay) {
          const result = await app.renderSpeechV2(key, drafts, body);
          if (result !== drafts && !validate(result, send)) messages = result;
        }
        if (ready()) {
          delays = app.computeGapsV2(messages, burst ? 'auto' : body.gapMode, body.gapMs, body.gaps, send);
          sent = await app.sendMessagesV2(key, messages, delays, resolved?.messageId, at, ready);
        }
      } catch (error) {
        failure = error;
        sent = error.sent ?? [];
      } finally {
        settle(state, now, drafts.length - sent.length);
        if (!sent.length) app.saveSocialV2State();
      }
      if (lateHold) return ok(await lateHold);
      const uncertain = failure?.uncertain ? [failure.uncertain] : [];
      const notSent = (failure || stale || sent.notSent) ? drafts.slice(sent.length + uncertain.length) : [];
      const receipt = { key, sent: sent.length, failed: failure ? notSent.length : 0,
        ...(uncertain.length ? { uncertain } : {}),
        ...(messages !== drafts || failure || stale ? { spoken: [...sent] } : {}),
        ...(notSent.length ? { notSent } : {}), ...(!burst ? { quoted: resolved?.info ?? null } : {}),
        ...(flag === 'sendMessage' ? { delays } : {}) };
      const hints = [];
      if (stale) {
        receipt.held = !sent.length;
        receipt.interrupted = true;
        hints.push('发言前会话或人格设置有变化。先查看最新消息，重新决定是否还要说，别重复已发的部分。');
      } else if (!failure && notSent.length) {
        receipt.interrupted = true;
        hints.push(app.interruptHintV2(sent.length, notSent));
      } else if (!failure && drafts.merged) hints.push(app.mergedHintV2(asked.length, app.bubbleCapV2(key)));
      else if (!failure && asked.length >= 4) hints.push('你已经连发了多条，确认是必要的吗？真人很少一口气补完。');
      if (sent.length) {
        state.lastAiReplyAt = Date.now();
        state.lastActionAt = state.lastAiReplyAt;
        state.wakeConfig.noActionCount = 0;
        try {
          app.recordSentMessagesV2(key, sent, { byPlay, toUserIds: app.toUserIdsV2(resolved?.info, at) });
          app.afterSentV2(key);
          app.appendActivity(`${key} [reserved2] 文字发送：成功 ${sent.length}/${messages.length} 条`);
          if (!byPlay) hints.push(app.promiseHintV2(key, sent));
          hints.push(app.showHintV2(key, sent, { byPlay }), app.repeatHintV2(key, sent));
          receipt.warn = app.findCjkSpaceWarning(sent) || undefined;
          receipt.splitWarn = app.findSplitBoundaryWarning(sent) || undefined;
        } catch (error) {
          app.log(`[reserved2] ${key} 发送后处理失败：${error.message}`);
          receipt.spoken = [...sent];
          hints.push('已发部分的本地记录或提示处理异常，不要重发。');
        }
      }
      receipt.hint = hints.filter(Boolean).join('\n') || undefined;
      return failure ? fail(failure.statusCode || 500, failure.message, receipt) : ok({ ok: true, ...receipt });
    } finally {
      if (live) busy.delete(key);
    }
  }

  return { exports: { deliverTextV2 }, link() {}, start() {} };
}
