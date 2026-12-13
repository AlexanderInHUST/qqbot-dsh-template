import { lookupTool } from './registry.js';

export function toolReceipt(name, data, httpStatus) {
  const tool = lookupTool(name);
  const effects = tool?.effects;
  const external = effects?.visibleToOthers;
  const sent = external && Number.isSafeInteger(data?.sent) && data.sent > 0 ? data.sent : 0;
  const uncertain = Array.isArray(data?.uncertain) ? data.uncertain.length : 0;
  const receipt = { sent, uncertain, remaining: Array.isArray(data?.notSent) ? data.notSent.length : 0 };
  const result = status => external ? { status, receipt } : { status };
  if (uncertain) return result('unknown');
  if (sent) return result('delivered');
  if (data?.held === true) return result('held');
  if (data?.cancelled === true) return result('cancelled');
  if (data?.ok === false || httpStatus >= 400) {
    return result(external && httpStatus >= 500 ? 'unknown' : 'failed');
  }
  if (data?.queued === true) {
    if (!effects?.asyncJob) return result('queued');
    if (!data.ok || !/^[\w-]{1,80}$/.test(String(data.id ?? ''))) return result('unknown');
    return { status: 'queued', operationId: String(data.id) };
  }
  if (data?.waiting === true) return result('waiting');
  if (!external || data?.dryRun === true) return result('completed');
  if (data?.ok && (data.messageId || (tool.name === 'qq_file_send' && typeof data.sent === 'string' && data.sent))) {
    return { status: 'delivered', receipt: { ...receipt, sent: 1 } };
  }
  if (data?.ok && tool.name === 'qq_send_poke') return result('completed');
  return result('unknown');
}

export function finishToolCall(call, text, isError, now = Date.now()) {
  const elapsedMs = Math.max(0, now - call.startedAt);
  if (call.outcome) return { ...call.outcome, elapsedMs };
  const tool = lookupTool(call.name);
  if (!tool) return { elapsedMs };
  if (isError) return { status: tool.effects.visibleToOthers ? 'unknown' : 'failed', elapsedMs };
  let data;
  if (typeof text === 'string' && text.startsWith('{')) {
    try { data = JSON.parse(text); } catch {}
  }
  return { ...toolReceipt(call.name, data), elapsedMs };
}
