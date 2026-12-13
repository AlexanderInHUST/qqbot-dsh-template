import { mergeToolSettings, toolDefaults } from '../../capabilities/policy.js';
import { applyToolPatch } from './tools.js';

export function saveSocialConfig(body, { configFile, cfg, readConfigObject, atomicWriteJson, refreshAllDefaultWakeConfigsV2, log }) {
  const file = readConfigObject(configFile);
  const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2))
    ? file.socialV2
    : null;
  const current = fileV2 ?? {};
  const merged = { ...current, ...body };
  if (body.workshop !== undefined) {
    const patch = body.workshop;
    merged.workshop = { ...current.workshop };
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
      for (const [key, value] of Object.entries(patch)) {
        if (['clues', 'groupClues', 'autoStudy', 'reflection', 'publicRead'].includes(key) && typeof value !== 'boolean') continue;
        if (['scopes', 'domains'].includes(key) && !Array.isArray(value)) continue;
        if (key !== '__proto__') merged.workshop[key] = value;
      }
    }
  }
  for (const sub of ['tools', 'wake', 'send', 'wait', 'proactive', 'sticker', 'feedback', 'context']) {
    if (body[sub] !== undefined && (body[sub] === null || typeof body[sub] !== 'object' || Array.isArray(body[sub]))) {
      merged[sub] = current[sub] ?? {};
    }
  }
  applyToolPatch(merged, fileV2, body);
  if (body.wake && typeof body.wake === 'object') {
    merged.wake = { ...(current.wake ?? {}), ...body.wake };
    for (const k of ['sleepMinMs', 'sleepMaxMs', 'recommendedSleepMinMs', 'recommendedSleepMaxMs', 'recommendedProbability', 'batchWindowMs', 'maxWakePerMinute', 'maxWakePerHour', 'noActionLimit', 'maxWakeConfigReminders']) {
      if (merged.wake[k] !== undefined) {
        const n = Number(merged.wake[k]);
        merged.wake[k] = Number.isFinite(n) ? n : current.wake?.[k] ?? 0;
        if (k !== 'recommendedProbability') merged.wake[k] = Math.max(0, Math.round(merged.wake[k]));
      }
    }
    if (merged.wake.recommendedProbability !== undefined) merged.wake.recommendedProbability = Math.min(1, Math.max(0, Number(merged.wake.recommendedProbability) || 0));
    if (merged.wake.recommendedDefaultInfinite !== undefined) merged.wake.recommendedDefaultInfinite = merged.wake.recommendedDefaultInfinite === true;
    if (merged.wake.recommendedPoke !== undefined) merged.wake.recommendedPoke = merged.wake.recommendedPoke === true;
    if (merged.wake.recommendedKeywords !== undefined) {
      merged.wake.recommendedKeywords = (Array.isArray(merged.wake.recommendedKeywords) ? merged.wake.recommendedKeywords : String(merged.wake.recommendedKeywords).split(/[,，\s]+/)).map(String).filter(Boolean);
    }
    if (merged.wake.selfAliases !== undefined) {
      merged.wake.selfAliases = (Array.isArray(merged.wake.selfAliases) ? merged.wake.selfAliases : String(merged.wake.selfAliases).split(/[,，\s]+/)).map(String).filter(Boolean);
    }
    if (merged.wake.defaultMode !== 'active') merged.wake.defaultMode = 'diving';
    if (merged.wake.recommendedHint !== undefined) merged.wake.recommendedHint = String(merged.wake.recommendedHint ?? '');
  }
  if (body.send && typeof body.send === 'object') {
    merged.send = { ...(current.send ?? {}), ...body.send };
    for (const k of ['burstMaxMessages', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapProbability', 'longGapMinMs', 'longGapMaxMs', 'maxSendPerMinute', 'maxSendPerHour', 'maxMessageChars', 'maxGapMs', 'gapBaseMs', 'gapPerCharMs']) {
      if (merged.send[k] !== undefined) {
        const n = Number(merged.send[k]);
        merged.send[k] = Number.isFinite(n) ? n : current.send?.[k] ?? 0;
        if (k !== 'longGapProbability') merged.send[k] = Math.max(0, Math.round(merged.send[k]));
      }
    }
    if (merged.send.longGapProbability !== undefined) merged.send.longGapProbability = Math.min(1, Math.max(0, Number(merged.send.longGapProbability) || 0));
    if (merged.send.burstEnabled !== undefined) merged.send.burstEnabled = merged.send.burstEnabled === true;
    if (merged.send.recommendedHint !== undefined) merged.send.recommendedHint = String(merged.send.recommendedHint ?? '');
  }
  if (body.wait && typeof body.wait === 'object') {
    merged.wait = { ...(current.wait ?? {}), ...body.wait };
    for (const k of ['defaultMs', 'minMs', 'maxMs', 'defaultQuietMs', 'minQuietAfterNewMs', 'busyQuietMs', 'addressedQuietMs', 'maxExtendAfterNewMs']) {
      if (merged.wait[k] !== undefined) {
        const n = Number(merged.wait[k]);
        merged.wait[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.wait?.[k] ?? 5000;
      }
    }
  }
  if (body.proactive && typeof body.proactive === 'object') {
    merged.proactive = { ...(current.proactive ?? {}), ...body.proactive };
    for (const k of ['checkIntervalMinMs', 'checkIntervalMaxMs', 'idleThresholdMs', 'probability']) {
      if (merged.proactive[k] !== undefined) {
        const n = Number(merged.proactive[k]);
        merged.proactive[k] = Number.isFinite(n) ? n : current.proactive?.[k] ?? 0;
        if (k !== 'probability') merged.proactive[k] = Math.max(0, Math.round(merged.proactive[k]));
      }
    }
    if (merged.proactive.enabled !== undefined) merged.proactive.enabled = merged.proactive.enabled === true;
    if (merged.proactive.probability !== undefined) merged.proactive.probability = Math.min(1, Math.max(0, Number(merged.proactive.probability) || 0));
  }
  if (body.sticker && typeof body.sticker === 'object') {
    merged.sticker = { ...(current.sticker ?? {}), ...body.sticker };
    if (merged.sticker.enabled !== undefined) merged.sticker.enabled = merged.sticker.enabled === true;
    for (const k of ['syncTtlMs', 'maxListCount', 'promptMaxStickers']) {
      if (merged.sticker[k] !== undefined) {
        const n = Number(merged.sticker[k]);
        merged.sticker[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.[k] ?? 0;
      }
    }
    if (merged.sticker.maxListCount !== undefined) merged.sticker.maxListCount = Math.min(500, Math.max(1, merged.sticker.maxListCount));
    if (merged.sticker.promptMaxStickers !== undefined) merged.sticker.promptMaxStickers = Math.min(30, Math.max(1, merged.sticker.promptMaxStickers));
    if (merged.sticker.includeInPrompt !== undefined) merged.sticker.includeInPrompt = merged.sticker.includeInPrompt === true;
    if (body.sticker.collect && typeof body.sticker.collect === 'object') {
      merged.sticker.collect = { ...(current.sticker?.collect ?? {}), ...body.sticker.collect };
      if (merged.sticker.collect.enabled !== undefined) merged.sticker.collect.enabled = merged.sticker.collect.enabled === true;
      for (const k of ['maxPerMinute', 'maxPerHour', 'maxRemarkChars']) {
        if (merged.sticker.collect[k] !== undefined) {
          const n = Number(merged.sticker.collect[k]);
          merged.sticker.collect[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.collect?.[k] ?? 0;
        }
      }
    }
  }
  if (body.feedback && typeof body.feedback === 'object') {
    merged.feedback = { ...(current.feedback ?? {}), ...body.feedback };
    if (merged.feedback.maxLength !== undefined) {
      const n = Number(merged.feedback.maxLength);
      merged.feedback.maxLength = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.feedback?.maxLength ?? 500;
    }
    if (merged.feedback.notifyOwnerOnError !== undefined) merged.feedback.notifyOwnerOnError = merged.feedback.notifyOwnerOnError === true;
  }
  if (body.context && typeof body.context === 'object') {
    merged.context = { ...(current.context ?? {}), ...body.context };
    for (const k of ['recentLimit', 'unreadLimit', 'contextWindow']) {
      if (merged.context[k] !== undefined) {
        const n = Number(merged.context[k]);
        merged.context[k] = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.context?.[k] ?? 20;
      }
    }
    for (const [name, fallback, min, max] of [['wakeMessageLimit', 12, 1, 100], ['wakeRecentLimit', 4, 0, 20], ['wakeMaxChars', 6000, 500, 20000]]) {
      const n = Number(merged.context[name] ?? fallback);
      merged.context[name] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    }
    if (merged.context.inlineWakeMessages !== undefined) merged.context.inlineWakeMessages = merged.context.inlineWakeMessages === true;
  }
  if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
  if (merged.provideRecommendations !== undefined) merged.provideRecommendations = merged.provideRecommendations === true;
  if (merged.agentPreset !== undefined) merged.agentPreset = String(merged.agentPreset ?? '');
  file.socialV2 = merged;
  atomicWriteJson(configFile, file);
  cfg.socialV2 = { ...(cfg.socialV2 ?? {}), ...merged, tools: mergeToolSettings(toolDefaults, merged.tools) };
  const WAKE_DEFAULT_KEYS = [
    'defaultMode', 'recommendedDefaultInfinite',
    'recommendedSleepMinMs', 'recommendedSleepMaxMs',
    'recommendedProbability', 'recommendedKeywords',
    'recommendedAtMention', 'recommendedNameMention', 'recommendedQuestion', 'recommendedPoke',
    'sleepMinMs', 'sleepMaxMs', 'batchWindowMs'
  ];
  const wakeDefaultChanged = body.wake && typeof body.wake === 'object' &&
    WAKE_DEFAULT_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body.wake, k));
  if (wakeDefaultChanged) refreshAllDefaultWakeConfigsV2();
  log('控制台：二代仿真配置已更新');
}
