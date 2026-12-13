import { lookupTool } from '../../capabilities/registry.js';

export function agentActions({ cfg, allowed, agentTokenOk, agentTokenOkSend, sentByPlay, tokenErrorV2,
  v2SessionAllowed, v2ToolEnabled, shouldBlockSilentReply, playShareGateV2, PLAY_KEY,
  deliver, drawV2, makeVideoV2, filesOpV2, workshop, sessionFor, wakeFor, log }) {
  const routes = new Map();
  function bind(path, name, execute) {
    const tool = lookupTool(name);
    const ownWorkshop = name === 'qq_skill_run';
    const canShare = !ownWorkshop && tool.actors.includes('play');
    routes.set(`/api/socialV2/${path}`, async (body, token, sendJson, beforeSend) => {
      const key = String(body.key ?? '').trim();
      const reject = (error, status = 403) => sendJson({ ok: false, error }, status);
      if (!key) return reject('key 不能为空', 400);
      if (!token) return reject('reserved2 模式必须携带 agent token');
      const authorize = canShare ? agentTokenOkSend : agentTokenOk;
      if (!authorize(key, token) || (key === PLAY_KEY && !ownWorkshop)) return reject(tokenErrorV2(key, token));
      if (!v2SessionAllowed(key)) return reject('目标不在白名单内');
      if (!v2ToolEnabled(tool.flag)) return reject(`工具未启用：${name}`);
      if (tool.effects.visibleToOthers && shouldBlockSilentReply(key)) return reject('静默模式已开启，当前不允许发送');
      return execute({ key, token, body, sendJson, reject, tool, beforeSend });
    });
  }

  async function text({ key, token, body, tool, sendJson, reject }) {
    const match = /^(group|private):(\d+)$/.exec(key);
    if (!match) return reject('key 格式应为 group:群号 或 private:QQ号', 400);
    const id = Number(match[2]);
    if (!Number.isFinite(id) || id <= 0 || !allowed(match[1], id, cfg)) return reject('目标不在白名单内');
    await deliver(key, body, tool.flag, token, sendJson);
  }
  bind('send-message', 'qq_send_message', text);
  bind('send-burst', 'qq_send_burst', text);

  bind('skills', 'qq_skill_run', async ({ key, body, token, reject, sendJson }) => {
    const session = sessionFor(key);
    const wake = wakeFor(key);
    try {
      const live = () => session && sessionFor(key) === session && agentTokenOk(key, token)
        && (['learn', 'study'].includes(body.op) || wakeFor(key) === wake);
      const result = await workshop.agent(key, `${session}:${wake}`, body, live);
      sendJson({ ok: true, ...result });
    } catch (error) {
      reject(error.code ? '工坊暂不可用，请稍后查看状态' : error.message, 400);
    }
  });

  function submit(create) {
    return ({ key, token, body, sendJson, beforeSend }) => {
      const fromPlay = sentByPlay(key, token);
      const options = { big: body.big === true };
      if (fromPlay) {
        const denied = playShareGateV2(key, false, options);
        if (denied) return sendJson({ ok: false, error: denied, playShareLimited: true }, 429);
      }
      beforeSend?.();
      const result = create(key, fromPlay ? PLAY_KEY : key, body);
      if (fromPlay && result.ok) playShareGateV2(key, true, options);
      sendJson(result, result.ok ? 200 : result.status || 400);
    };
  }
  bind('draw', 'qq_draw', submit(drawV2));
  bind('video', 'qq_make_video', submit(makeVideoV2));

  for (const operation of ['save', 'list', 'read', 'write', 'send', 'delete', 'page']) {
    const name = operation === 'page' ? 'qq_get_file_page' : `qq_file_${operation}`;
    bind(`files/${operation}`, name, async ({ key, body, sendJson, reject, beforeSend }) => {
      try {
        const { status, ...result } = await filesOpV2(operation, key, body, beforeSend);
        sendJson(result, result.ok ? 200 : status || 400);
      } catch (error) {
        log(`[文件] ${key} ${operation} 出错：${error?.stack ?? error}`);
        reject('出了点问题，没弄成', 500);
      }
    });
  }
  return routes;
}
