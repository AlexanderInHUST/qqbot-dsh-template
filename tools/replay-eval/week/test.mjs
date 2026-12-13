import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { menuAt, evidence } from './collect.mjs';
import { articles } from './shelf.mjs';
import { digest, groups, safe, stamp, write, read } from './common.mjs';
import { experience, prompt, scoreGuess } from './agent.mjs';
import { paired, report } from './report.mjs';
import { compare } from './score.mjs';

const time = Date.parse('2026-01-10T11:22:33+08:00');
const role = '测试角色';
const menu = ['bili', 'news', 'game'];
const body = { time, role: digest(role), previous: [], menu, shelf: { at: time - 1, items: [{ id: 'abcdef', title: '文章', text: '内容' }] } };
const packet = { ...body, hash: digest(body) };
const call = (name, input = {}) => ({ name, input });
const rest = call('rest', { note: '留话' });
const run = (actions, options = {}) => experience({ group: 'alpha', role, packet, history: [], signal: new AbortController().signal,
  save: () => {}, choose: () => actions.shift(), ...options });

test('只认当时同一条真实菜单', () => {
  const line = `${stamp(time).slice(5)} [freeTime] play:main 这次的念头：刷 B 站 / 看新闻 / 玩网页小游戏`;
  assert.deepEqual(menuAt(time, line), menu);
  assert.equal(menuAt(time, line + '\n' + line), null);
  assert.equal(menuAt(time + 5000, line), null);
  assert.equal(menuAt(time, line.replace('看新闻', '未知')), null);
});
test('过滤未结束、非自由时间、未来、敏感和链接内容', () => {
  const session = { start: time - 100, end: time - 1, reason: 'proactiveCheck' };
  const playLog = ['看了星星', '看了 https://example.com', '看了 private:123', '私聊'].map(what => ({ at: time - 10, what }));
  playLog.push({ at: time + 1, what: '看了月亮' });
  assert.deepEqual(evidence({ playSessions: [session], playLog }, time).map(row => row.what), ['看了星星']);
  for (const change of [{ end: 0 }, { reason: 'request' }, { end: time + 2 }]) {
    assert.deepEqual(evidence({ playSessions: [{ ...session, ...change }], playLog }, time), []);
  }
  assert.equal(safe('\ud83d'), false);
  assert.equal(safe('编号 123456789'), false);
});
test('资料提取仅包含合格标题和摘要', () => {
  const xml = '<item><title>天文</title><description><![CDATA[<p>星星</p>]]></description></item>';
  const items = articles('科学', xml + xml.replace('天文', 'group:234'));
  assert.equal(items.length, 1);
  assert.equal(items[0].text, '星星');
});
test('只改变推荐和留话要求，分离已执行操作与留言', async () => {
  const [guided, free, plain, both] = Object.keys(groups).map(group => prompt(group, packet, role, []));
  assert.deepEqual(guided.context, free.context);
  assert.deepEqual(plain.context, both.context);
  assert.equal(guided.system, plain.system);
  assert.equal(free.system, both.system);
  assert.notEqual(guided.system, free.system);
  assert.ok(guided.context.推荐 && !plain.context.推荐);
  const prior = { time: time - 1, status: 'limit', note: '想法', steps: [{ name: 'read', result: { title: '文章' } }] };
  let observed;
  await run([], { history: [prior, { ...prior, status: 'failed' }, { ...prior, time: time + 1 }], choose: request => { observed = request.context; return rest; } });
  assert.equal(observed.自己留下的话.length, 1);
  assert.equal(observed.自己近期操作.length, 1);
  assert.doesNotMatch(JSON.stringify(observed.自己近期操作), /想法/);
});
test('同题同反馈；七步后只能结束，触顶仍能留话', async () => {
  assert.deepEqual(scoreGuess('123', '132'), { placed: 1, misplaced: 2, solved: false });
  const actions = Array(7).fill(call('read', { id: 'abcdef' }));
  const row = await run([...actions, rest]);
  assert.equal(row.status, 'limit');
  assert.equal(row.note, '留话');
  assert.equal(row.steps[0].result.text, '内容');
  assert.equal((await run([...actions, call('shelf')])).status, 'failed');
  assert.equal((await run([call('unknown')])).status, 'failed');
  assert.equal((await run([call('silent')])).status, 'silent');
  const future = { ...body, shelf: { at: time + 1 } };
  await assert.rejects(run([], { packet: { ...future, hash: digest(future) } }), /input/);
});
test('委托每日一次，拒绝私密，允许重开，失败不产生作品', async () => {
  const create = call('create', { kind: 'text', goal: '写小诗' });
  const work = { title: '诗', text: '正文' };
  const row = await run([call('create', { kind: 'text', goal: '写\n诗' }), create, create, rest], { make: () => work });
  assert.ok(row.steps[0].result.error && row.steps[2].result.error);
  const next = await run([call('open', { id: digest(time - 1).slice(0, 6) }), create, rest], { history: [{ ...row, time: time - 1 }] });
  assert.deepEqual(next.steps[0].result, work);
  assert.ok(next.steps[1].result.error);
  const failed = await run([create, rest], { make: () => { throw Error('review'); } });
  assert.ok(failed.steps[0].result.error && !failed.work);
});
test('配对检查摘要与完整性，盲评不提前揭晓，未知项不视为零', async context => {
  const row = await run([call('rest', { note: '<script>' })]);
  const rows = Array(4).fill(row);
  assert.ok(paired(packet, rows));
  assert.ok(!paired({ ...packet, time: time + 1 }, rows));
  assert.ok(!paired(packet, [...rows.slice(1), undefined]));
  assert.ok(!paired(packet, [...rows.slice(1), { ...row, status: 'failed' }]));
  const root = fs.mkdtempSync('/tmp/bench-');
  context.after(() => fs.rmSync(root, { recursive: true }));
  for (const folder of ['inbox', ...Object.keys(groups)]) fs.mkdirSync(`${root}/${folder}`);
  report(time, time + 1, time, root, root);
  assert.equal(read(`${root}/status.json`).pairs, 0);
  write(`${root}/inbox/${time}.json`, packet);
  for (const group of Object.keys(groups)) write(`${root}/${group}/${time}.json`, row);
  report(time, time + 1, time, root, root);
  const html = () => fs.readFileSync(`${root}/index.html`, 'utf8');
  assert.doesNotMatch(html(), /<script>|盲评后揭晓分组/);
  report(time, time + 1, time + 1, root, root);
  assert.match(html(), /样本不足/);
  assert.equal(read(`${root}/status.json`).pairs, 1);
  const blank = fs.readFileSync(`${root}/blind.tsv`, 'utf8');
  assert.equal(compare(blank, blank, Object.keys(groups))[0].有效, 0);
  assert.equal(compare(blank, blank, Object.keys(groups))[0].未知, 1);
  const rated = blank.replaceAll('?', '0').replace('竹\t0\t0\t0\t0\t0\t', '竹\t1\t0\t0\t0\t0\t证据');
  assert.equal(compare(blank, rated, Object.keys(groups))[0].仅左, 1);
  assert.throws(() => compare(blank, rated.replaceAll('证据', ''), Object.keys(groups)));
});
