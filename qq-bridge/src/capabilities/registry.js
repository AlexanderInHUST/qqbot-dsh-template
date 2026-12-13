import { CAPABILITIES } from '../qq-capabilities.js';
import { groups } from './domains/qq.js';
import { configured, disabledReason } from './policy.js';

const entries = new Map();
const recheckRoutes = new Map();

function register(name, flag, provider, actors) {
  const group = groups[flag];
  const effects = group.perTool?.[name] ?? group.effects ?? {};
  const entry = entries.get(name) ?? { id: `qq.${name.slice(3)}`, name, flag, provider, actors: [], effects };
  if (entry.flag !== flag || entry.provider !== provider || actors.some(actor => entry.actors.includes(actor))) {
    throw new Error(`Conflicting QQ capability: ${name}`);
  }
  entry.actors.push(...actors);
  entries.set(name, entry);
  if (effects.recheckConversation) for (const route of effects.routes) recheckRoutes.set(route, entry);
}

for (const cap of CAPABILITIES) register(cap.name, cap.flag, 'native', cap.sides);
for (const [flag, group] of Object.entries(groups)) {
  if (group.mcp) register(group.mcp, flag, 'mcp', ['chat']);
  if (group.legacy) register(group.legacy, flag, 'legacy', []);
}

export const catalog = Object.entries(groups).map(([flag, group]) => {
  const tools = [...entries.values()].filter(entry => entry.flag === flag);
  if (!tools.length) throw new Error(`Empty QQ capability group: ${flag}`);
  return { flag, title: group.title, requires: group.requires ?? [], tools };
});

export function lookupTool(name) {
  return entries.get(String(name).replace(/^mcp__snowluma__/, ''));
}

export function hiddenQqTools(role) {
  if (role !== 'chat') return [];
  const hidden = [...entries.values()].filter(entry => entry.provider === 'legacy'
    || (entry.provider === 'native' && groups[entry.flag].nativeHasMcpTwin !== false));
  return ['qq_status', ...hidden.map(entry => entry.name)].map(name => `mcp__snowluma__${name}`);
}

export function guardedAction(pathname) {
  return recheckRoutes.get(pathname);
}

export function jobTool(kind) {
  return catalog.find(group => group.flag === kind)?.tools.find(tool => tool.effects.asyncJob);
}

export function observeNative(reports, actor, header, now = Date.now()) {
  if (typeof header !== 'string' || !header || header.length > 4096) return;
  const names = new Set(header.split(','));
  for (const name of names) {
    const tool = entries.get(name);
    if (tool?.provider !== 'native' || !tool.actors.includes(actor)) return;
  }
  reports.set(actor, { names, at: now });
}

export function toolPanel(cfg, reports, now = Date.now()) {
  return catalog.map(({ flag, title, requires, tools }) => {
    const actors = [...new Set(tools.flatMap(tool => tool.actors))];
    const observations = [];
    for (const actor of actors) {
      const report = reports?.get(actor);
      if (!report || now - report.at >= 600000) continue;
      const native = tools.filter(tool => tool.provider === 'native' && tool.actors.includes(actor));
      if (native.length) observations.push({ actor, at: report.at, count: native.filter(tool => report.names.has(tool.name)).length, total: native.length });
    }
    return { flag, title, requires, names: tools.map(tool => tool.name), actors, observations,
      providers: [...new Set(tools.map(tool => tool.provider))],
      configured: configured(flag, cfg), disabledReason: disabledReason(flag, cfg) };
  });
}
