// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import * as toolPolicy from '../src/capabilities/policy.js';
import * as toolRegistry from '../src/capabilities/registry.js';
import * as toolReceipts from '../src/capabilities/receipts.js';
import * as adminTools from '../src/http/admin/tools.js';
import { checkConversation } from '../src/http/agent/conversation.js';
import { agentActions } from '../src/http/agent/actions.js';
import { createWorkshop } from '../src/workshop/service.js';
import { saveSocialConfig } from '../src/http/admin/social-config.js';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as sensitive from '../src/sensitive.js';
import * as wait from '../src/v2-wait.js';
import * as safeFetch from '../src/safe-fetch.js';
import * as forward from '../src/forward.js';
import * as slang from '../src/slang-learner.js';
import * as sticker from '../src/sticker-lib.js';
import * as modelPrices from '../src/model-prices.js';
import * as tokenLedger from '../src/token-ledger.js';
import * as voiceLib from '../src/send-voice-lib.js';
import * as presetPrompt from '../src/preset-prompt.js';
import * as stateAcl from '../src/state-acl.mjs';
import * as freeTimeLib from '../src/free-time.js';
import * as roleCardLib from '../src/role-card.js';
import * as speechContractLib from '../src/speech-contract.js';
import * as geminiSpeechLib from '../src/gemini-speech.js';
import * as stateBlocksLib from '../src/state-blocks.js';
import * as privacyLib from '../src/privacy-policy.js';
import * as replyGateLib from '../src/reply-gate.js';
import * as innerLifeLib from '../src/inner-life.js';
import * as repeatPhrasesLib from '../src/repeat-phrases.js';
import * as browserTabsLib from '../src/browser-tabs.js';
import { sheetNote } from '../src/gif-frames.js';
import { unwrap, createTurnCollector } from '../src/dsh-client.js';
import { createScheduler as realCreateScheduler } from '../src/scheduler.js';
import { clockNow, clockPinned, makeClockDate } from './lib/test-clock.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export async function bridgeHarness({ config = {}, savedState, files = {}, globals = {} } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-'));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'state'));
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
    dsh: { authToken: 'fixture-only' }, ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] }, consolePort: 0,
    consoleToken: 'fixture-console-token', slang: { enabled: false }, ...config,
    // 成长档案（src/app/growth.js）启动时会去 extras 取一次，别的测试数 fetch 次数时会多出来；要测它的自己开
    socialV2: { ...(config.socialV2 ?? {}), growth: { enabled: false, ...(config.socialV2?.growth ?? {}) } },
  }));
  if (savedState) fs.writeFileSync(path.join(temp, 'state/sessions.json'), JSON.stringify(savedState));
  // 额外状态文件（用于测试"启动时读到损坏/旧版文件"这类路径）。
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(temp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const calls = { created: [], archived: [], sent: [], prompts: [], follows: [], cancelled: [], images: [], faces: [], http: [], forks: [] };
  const fakeFetch = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    calls.http.push({ url: String(url), body });
    const action = String(url).split('/').pop();
    if (action === 'fetch_ptt_text') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { text: 'fixture-transcript' } }) };
    }
    // get_msg：语音落地校验用 —— 回一个带 record 段的消息，模拟真实网关
    if (action === 'get_msg') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: { message_id: 9001, message: [{ type: 'record', data: { file: 'fixture-record.amr', duration: 3 } }] }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const success = (value) => ({ result: { ok: true, value } });
  const api = {
    events: { follow: (id) => calls.follows.push(id) },
    // settings.describe 的默认桩：没有 qq-mode 命名空间 ⇒ refreshMode() 回退到本地 mode.json。
    // 测试可覆盖它来验证「DSH 设置里的空 ownerQQ 不得覆盖 config.json」等契约。
    settings: {
      describe: async () => success({ namespaces: [] }),
      update: async () => success({ updated: true })
    },
    workspace: {
      create: async () => success({ created: false, workspace: { workspaceId: 'fixture-workspace' } }),
      archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); return success({}); },
    },
    sessions: {
      create: async (params) => { calls.created.push(params); return success({ sessionId: `fixture-${calls.created.length}` }); },
      selectModel: async () => success({ selected: { provider: 'fixture', model: 'fixture' } }),
      prompt: async (params) => { calls.prompts.push(params); return success({}); },
      fork: async (params) => { calls.forks.push(params); return success({ sessionId: `fixture-fork-${calls.forks.length}` }); },
    },
    respond: async () => success({}),
    stopSessionWork: async (sessionId) => { calls.cancelled.push(sessionId); return { removed: 0 }; },
    callUnary: async (method, params) => { calls.cancelled.push({ method, params }); return success({ accepted: true }); },
  };
  class FakeBot {
    async sendPrivateMessage(id, text) { calls.sent.push({ kind: 'private', id, text }); }
    async sendGroupMessage(id, text) { calls.sent.push({ kind: 'group', id, text }); }
    async getImage({ file }) {
      calls.images.push(file);
      // Valid 1 × 1 PNG, supplied entirely in memory by the fixture gateway.
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    }
    async fetchFaceEntity(id) { calls.faces.push(id); return null; }
    async request() { return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] }; }
  }
  let source = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  // 去掉顶层 import（VM 里靠 context 注入提供这些绑定）。
  // 必须按行处理：这些 import 有**多行**写法，用单行正则（/^import[\s\S]*?;/gm）会在
  // 第一个分号处停下，把紧跟其后的正常代码一起删掉（曾把 `cfg.socialV2.voice = {…}`
  // 整段吞掉，导致语音相关断言在虚拟环境里悄悄失真）。
  const stripImports = (text) => text.split(/\r?\n/).reduce((acc, line) => {
    if (acc.droppingImport) {
      if (/;\s*$/.test(line)) acc.droppingImport = false;
      return acc;
    }
    if (/^import[\s{*]/.test(line) || /^import\s+['"]/.test(line)) {
      if (!/;\s*$/.test(line)) acc.droppingImport = true;
      return acc;
    }
    acc.out.push(line);
    return acc;
  }, { out: [], droppingImport: false }).out.join('\n');
  source = stripImports(source);
  source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(temp, 'src/bridge.js')).href));
  source = source.slice(0, source.indexOf("process.on('SIGINT'"));
  // 2026-10-24：main() 里的大部分代码拆到了 src/app/*.js（每个文件一个 createX(app) 工厂），
  // 去掉 import 和 export 一起放进 VM，bridge.js 里的 createX(...) 就能找到它们。
  const appDir = path.join(root, 'src/app');
  const appSources = fs.readdirSync(appDir).filter((f) => f.endsWith('.js')).sort()
    .map((f) => stripImports(fs.readFileSync(path.join(appDir, f), 'utf8')).replace(/^export function /m, 'function '));
  source = appSources.join('\n') + '\n' + source;
  source = source.replace('  bot.onPrivateMessage(async (event) => {', `
  return {
    // 拆到 src/app/*.js 里的都在 app 上；下面是还留在 bridge.js 里的
    ...app,
    app, // 展开后 getter/setter 变成了死值；要改模块里的 let（slangLearnerSessionId 等）走 h.app
    ensureSession, resolvePresetName, deliverPrompt, drainPromptQueue, sendToQQ, handleIncoming, cfg, state,
    api, promptQueues, allowed, trackTurnEvent, collectors, pendingWakeKeys,
    extractMediaFromSegments, segmentsToText, bot, v2TurnStartAt, turnLeaseNoted, TURN_BUSY_LEASE_MS,
    handlePokeNotice, pokeWakeOkV2, sessionContextTokens, log, idleSeqs, turnCuts,
    setSelfIdentity(display, id) {
      selfDisplayName = String(display ?? '');
      selfUserId = String(id ?? '');
      selfNickname = selfDisplayName.toLowerCase() || 'deepseek';
    },
    flushQueue, retireSession, assertOutboundAuditOk,
    setReady(value) { dshReady = value; },
    setPresets(value) { dshPresetIds = value; },
    resetEpoch() { sessionEpoch++; },
  };
  bot.onPrivateMessage(async (event) => {`);
  const timers = new Set();
  let schedulerRef = null;
  const context = vm.createContext({
    ...toolPolicy, ...toolRegistry, ...toolReceipts, ...adminTools, checkConversation, agentActions, saveSocialConfig,
    createWorkshop: options => createWorkshop({ ...options, mentor: () => { throw new Error('离线环境'); } }),
    fs, os, path, http, crypto, fileURLToPath, URL, Buffer, AbortSignal, TextDecoder, console: process.env.HARNESS_LOG ? console : { log() {}, error() {} },
    fetch: fakeFetch,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    // process 桩要带 env：voice-core / bridge 会读 process.env.FFMPEG_PATH、FFPROBE_PATH 等。
    // 之前只给 pid/platform/kill/exit，导致 `process.env.FFMPEG_PATH` 直接抛 TypeError。
    process: { pid: process.pid, platform: process.platform, kill: process.kill, env: {}, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => ({ unref() {} }), clearInterval: () => {},
    // 定时任务照常登记（firstDelayMs 0 的照样马上跑一次），但心跳不走：要跑哪一拍，测试里自己调 scheduler.tick()
    // 钉了测试钟（scripts/lib/test-clock.mjs 的 pinClock）就跟着它走
    createScheduler: (opts) => { schedulerRef = realCreateScheduler({ ...opts, now: clockNow, heartbeatMs: 2 ** 31 - 1 }); return schedulerRef; },
    NodeApiClient: class { constructor() { return api; } },
    SnowLumaWebSocketClient: FakeBot, text: (s) => s,
    discoverDshLaunchToken: () => '', unwrap, createTurnCollector,
    ...markdown, ...sensitive, ...wait, ...safeFetch, ...forward, ...slang, ...sticker,
    ...modelPrices, ...tokenLedger, ...voiceLib, ...stateAcl, ...presetPrompt,
    ...freeTimeLib, freeTimeActivities: freeTimeLib.activities,
    // qqbot_agent：人格卡处理（每次唤醒都会同步一次 state/role-card-v2.md）
    ...roleCardLib,
    ...speechContractLib,
    ...geminiSpeechLib,
    // 二代状态分块存盘（src/state-blocks.js）
    ...stateBlocksLib,
    // 家里 / 外面的分寸（src/privacy-policy.js）
    ...privacyLib,
    // qqbot_agent：群聊回复门控
    ...replyGateLib,
    // qqbot_agent：心情、生活、主动找人的纯函数
    ...innerLifeLib,
    // 她老用的说法（src/repeat-phrases.js）
    ...repeatPhrasesLib,
    // 她那台电脑上的标签页（src/browser-tabs.js）
    ...browserTabsLib,
    // qqbot_agent：动图拼宫格要 spawn ffmpeg，测试里当静态图处理
    animatedSheet: async () => null, toJpeg: async () => null, shrinkForModel: async () => null, sheetNote,
    // ACL 收紧会 spawn icacls 去改**真实**文件系统；测试不该做这件事（同理见下面的
    // cleanupTemp / processAudioVolume 桩）。桩成成功，让 hardenStateDirAcl 走正常分支。
    hardenDir: () => ({ ok: true, detail: 'stub' }),
    // 音量靠 ffmpeg；测试环境不该真跑 ffmpeg（也不该在沙箱里 spawn）。
    // 默认桩成"按倍数记账但不转码"，调用方可用 globals 覆盖来断言真实行为。
    processAudioVolume: async (file, { volume = 1, normalize = false, loudness = 'normal' } = {}) => {
      const v = Number(volume);
      const changed = normalize === true || Math.abs(v - 1) > 1e-9;
      return {
        path: changed ? `${file}.vol` : file,
        converted: changed,
        applied: changed,
        volume: normalize ? 1 : v,
        loudness: normalize ? -16 : null,
        mode: normalize ? 'loudnorm' : (changed ? 'volume' : 'original'),
        detail: normalize ? `智能音量（响度归一 ${loudness === 'loud' ? -13 : loudness === 'quiet' ? -20 : -16} LUFS）`
          : (changed ? `音量 ${Math.round(v * 100)}%` : '原始音量')
      };
    },
    cleanupTemp: () => {},
    ...globals,
  });
  // 钉了测试钟：vm 里的 Date 也换成跟着钟走的（用 vm 自己的 Date 做底，instanceof 照旧）
  if (clockPinned()) context.Date = makeClockDate(vm.runInContext('Date', context), clockNow);
  // Execute the pure model view in the bridge realm. Its plain-object checks
  // should see the same prototypes as real bridge messages, just as in Node.
  const modelViewSource = fs.readFileSync(path.join(root, 'src/qq-model-view.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${modelViewSource}\nreturn { compactModelMessage, compactModelData, serializeModelData, isStickerMedia, stickerSummaryText, defang, dateTimeText }; })());`, context);
  // qqbot_agent：bridge.js 的顶层 import 被去掉了，作息表函数和 qq-model-view 一样注入进 context
  const scheduleSource = fs.readFileSync(path.join(root, 'src/proactive-schedule.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${scheduleSource}\nreturn { inNightSleep, proactiveSlot, nextClockTime, minutesUntilClock, nightPlan, sleepVaryCfg, localDay, shiftDay }; })());`, context);
  vm.runInContext(source + '\nglobalThis.auditReady = main();', context);
  const bridge = await context.auditReady;
  bridge.setPresets(['standard', 'qq-chat', 'qq-chat-v2', 'qq-play']);
  bridge.setReady(true);
  return { ...bridge, calls, temp, scheduler: schedulerRef, async close() {
    for (const timer of timers) clearTimeout(timer);
    schedulerRef?.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  } };
}
