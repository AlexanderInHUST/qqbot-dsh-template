export const speechPlanDescription = '可选。只写可交给表达服务的意思、语气、事实、允许的称呼和要避开的措辞，不写私事、身份、内部推理或新承诺。messages 必须是能直接发送的完整原话；以回执 spoken 为准。';

export function intentEnabled(config) {
  if (config?.intentShadow === true) return config.mode === 'shadow' && config.keepSamples === true;
  return config?.strategy === 'intent' && (config.mode === 'shadow' || (config.mode === 'live' && config.targets?.length === 1));
}

export function plainSpeech(text) {
  return typeof text === 'string' && text.length <= 160 && text === text.trim()
    && /\p{Script=Han}/u.test(text) && /^[\p{Script=Han}，。！？、…～~,.!? ]+$/u.test(text);
}

export function makeSpeechPlan(input, drafts, plain = plainSpeech) {
  if (!input || !plain(input.intent) || !plain(input.tone) || !drafts.length || drafts.length > 2) return null;
  const plan = { intent: input.intent, tone: input.tone, maxBubbles: drafts.length };
  for (const field of ['allowedAddress', 'facts', 'newPromises', 'avoid']) {
    const values = input[field] ?? [];
    const limit = field === 'facts' && drafts.length === 2 ? 6 : 4;
    if (!Array.isArray(values) || values.length > limit || !values.every(plain)) return null;
    plan[field] = [...values];
  }
  if (plan.newPromises.length) return null;
  return JSON.stringify(plan).length <= 480 ? plan : null;
}

export function checkSpeech(drafts, candidate, { plan, maxChars = 500, plain = plainSpeech } = {}) {
  if (!Array.isArray(candidate) || !candidate.length || candidate.length > (plan?.maxBubbles ?? drafts.length)
      || candidate.some((text) => !plain(text) || text.length > maxChars) || candidate.join('').length > 240) return 'format';
  if (candidate.length !== drafts.length) return 'bubbles';
  if (candidate.every((text, index) => text === drafts[index])) return 'unchanged';
  return 'needsReview';
}
