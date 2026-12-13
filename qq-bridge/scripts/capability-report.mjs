import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import yaml from 'js-yaml';
import { nativeToolDefs } from '../plugins/qq-agent-presets/qq-native-tools.mjs';
import { hiddenQqTools, lookupTool, toolPanel } from '../src/capabilities/registry.js';
import { toolDefaults } from '../src/capabilities/policy.js';
import { openToolFixture } from './lib/qq-tool-fixture.mjs';

const cfg = { socialV2: { longTermMemory: { personCards: true }, speech: { mode: 'off' } } };
const fixture = await openToolFixture(cfg);
const roles = {};
try {
  const { tools } = await fixture.client.listTools();
  for (const preset of ['qq-chat-v2', 'qq-play', 'qq-chat']) {
    const rows = yaml.load(fs.readFileSync(new URL(`../dsh/agent-presets/${preset}/agent.cordis.yml`, import.meta.url), 'utf8'));
    const guard = rows.find(row => row.id === 'qq-tool-restrict').config;
    const side = rows.find(row => row.id === 'qq-native-tools')?.config.side;
    const native = side ? nativeToolDefs({ side, cfg }).map(({ name, description, parameters }) => ({ name, description, parameters })) : [];
    const hidden = new Set([...hiddenQqTools(guard.qqRole), ...(guard.hideTools ?? [])]);
    const mcp = tools.map(({ name, description, inputSchema }) => ({ name: `mcp__snowluma__${name}`, description, parameters: inputSchema }))
      .filter(tool => guard.qqRole !== 'learn' && !hidden.has(tool.name) && !guard.hidePrefixes?.some(prefix => tool.name.startsWith(prefix)));
    const view = [...native, ...mcp];
    const expected = toolPanel(cfg).filter(row => !row.disabledReason && row.actors.includes(side)).flatMap(row => row.names);
    assert.deepEqual(view.map(tool => lookupTool(tool.name).name).sort(), expected.sort());
    roles[preset] = view;
  }
} finally {
  await fixture.close();
}

const fixed = roles['qq-chat-v2'];
const packs = { files: ['files'], art: ['draw', 'video'] };
const discover = { name: 'discover_specialty', description: '按需要查看文件管理与看页（files）或画画与视频（art）的工具。只展开，不执行。',
  parameters: { type: 'object', properties: { pack: { type: 'string', enum: Object.keys(packs) } }, required: ['pack'], additionalProperties: false } };
const packOf = tool => Object.keys(packs).find(pack => packs[pack].includes(lookupTool(tool.name).flag));
const expand = selected => [...fixed.filter(tool => !packOf(tool) || selected.includes(packOf(tool))), discover];
assert.deepEqual(expand(Object.keys(packs)).slice(0, -1), fixed);
const experiment = { fixed, initial: expand([]), files: expand(['files']), art: expand(['art']) };
if (process.argv.includes('--skills')) {
  const enabled = { socialV2: { ...cfg.socialV2, tools: { skills: true } } };
  const { name, description, parameters } = nativeToolDefs({ side: 'chat', cfg: enabled }).find(tool => tool.name === 'qq_skill_run');
  const shared = { name, description, parameters };
  const individual = index => ({
    name: `qq_skill_${String(index + 1).padStart(4, '0')}`,
    description: '从输入色块中挑选一个与主色差异明显的点缀色。没有合适的颜色时返回空值。',
    parameters: { type: 'object', properties: { input: { type: 'object', description: '颜色直方图，最多 32 种颜色。' } },
      required: ['input'], additionalProperties: false },
  });
  const measure = view => {
    assert.equal(new Set(view.map(tool => tool.name)).size, view.length);
    return { count: view.length, chars: [...JSON.stringify(view)].length };
  };
  const common = measure([...fixed, shared]);
  const rows = [1, 10, 50, 100, 500, 1000].map(skills => ({
    skills, individual: measure([...fixed, ...Array.from({ length: skills }, (_, index) => individual(index))]), shared: common,
  }));
  const report = { simulation: 'QQ schema only, synthetic skills, no runtime registration', baseline: measure(fixed), shared, rows };
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.simulation, report.baseline);
    console.table(rows.map(row => ({ skills: row.skills, tools: row.individual.count, chars: row.individual.chars,
      sharedTools: row.shared.count, sharedChars: row.shared.chars })));
  }
} else if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ defaults: toolDefaults, roles, experiment }, null, 2));
} else {
  for (const [name, view] of Object.entries({ ...roles, ...experiment })) {
    const serialized = JSON.stringify(view);
    console.log(`${name}: ${view.length} tools, ${[...serialized].length} chars, sha256 ${createHash('sha256').update(serialized).digest('hex')}`);
  }
}
