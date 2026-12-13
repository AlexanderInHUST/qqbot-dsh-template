import { mergeToolSettings } from '../../capabilities/policy.js';
import { toolPanel } from '../../capabilities/registry.js';

export function applyToolPatch(merged, file, body) {
  const saved = mergeToolSettings(file?.tools, body.tools);
  if (Object.keys(saved).length || file?.tools) merged.tools = saved;
  else delete merged.tools;
}

export function enabledToolNames(cfg) {
  return toolPanel(cfg).filter(row => !row.disabledReason && row.actors.includes('chat'))
    .map(row => row.names.join(' / '));
}
