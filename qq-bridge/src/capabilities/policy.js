import { groups } from './domains/qq.js';

export const toolDefaults = Object.freeze(Object.fromEntries(
  Object.entries(groups).map(([flag, group]) => [flag, group.defaultOn !== false]),
));

export function mergeToolSettings(current, patch) {
  const result = { ...current };
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const [flag, value] of Object.entries(patch)) {
      if (Object.hasOwn(groups, flag) && typeof value === 'boolean') result[flag] = value;
    }
  }
  return result;
}

export function configured(flag, cfg) {
  const setting = cfg?.socialV2?.tools?.[flag];
  return typeof setting === 'boolean' ? setting : toolDefaults[flag] === true;
}

export function disabledReason(flag, cfg) {
  if (!Object.hasOwn(groups, flag)) return '未知工具';
  if (!configured(flag, cfg)) return '开关关闭';
  const settings = cfg?.socialV2;
  for (const requirement of groups[flag].requires ?? []) {
    switch (requirement) {
      case 'stickerLibrary': if (settings?.sticker?.enabled === false) return '表情体系关闭'; break;
      case 'collection': if (settings?.sticker?.collect?.enabled === false) return '表情收藏关闭'; break;
      case 'voiceLibrary': if (settings?.voice?.enabled !== true) return '语音库关闭'; break;
      default: {
        const enabled = requirement.endsWith('.enabled')
          ? settings?.[requirement.split('.')[0]]?.enabled !== false : configured(requirement, cfg);
        if (!enabled) return `依赖 ${requirement} 未开启`;
      }
    }
  }
  return null;
}

export function personCardsEnabled(cfg) {
  const memory = cfg?.socialV2?.longTermMemory;
  return memory?.enabled !== false && memory?.personCards === true;
}
