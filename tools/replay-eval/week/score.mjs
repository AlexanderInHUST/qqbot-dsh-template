import fs from 'node:fs';
import { read } from './common.mjs';
import { labels } from './report.mjs';

export function compare(blank, rated, order) {
  const lines = text => text.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/).slice(1).map(line => line.split('\t'));
  const expected = lines(blank);
  const rows = lines(rated);
  if (!expected.length || rows.length !== expected.length || rows.length % 4) throw Error('请使用结束后的完整评分表');
  const rounds = [];
  for (const [index, [time, label, ...fields]] of rows.entries()) {
    if (time !== expected[index][0] || label !== expected[index][1] || label !== labels[index % 4]) throw Error('评分表顺序或代号不匹配');
    const marks = fields.slice(0, 5);
    if (marks.length !== 5 || !marks.every(mark => ['0', '1', '?'].includes(mark)) || (marks.includes('1') && !fields[5]?.trim())) throw Error(`请核对第 ${index + 2} 行评分与证据`);
    if (!(index % 4)) rounds.push({ day: time.slice(0, 10) });
    rounds.at(-1)[order[index % 4]] = marks;
  }
  const comparisons = [['有推荐：自由−事实', 'beta', 'alpha'], ['无推荐：自由−事实', 'delta', 'gamma'],
    ['事实：无推荐−有推荐', 'gamma', 'alpha'], ['自由：无推荐−有推荐', 'delta', 'beta']];
  return comparisons.flatMap(([condition, left, right]) => ['失真', '严重偏离', '空转', '跨日接续', '自由内容'].map((metric, index) => {
    const days = new Map();
    let known = 0, leftOnly = 0, rightOnly = 0, both = 0;
    for (const row of rounds) {
      const first = row[left][index], second = row[right][index];
      if (first === '?' || second === '?') continue;
      known++;
      if (first > second) leftOnly++;
      if (first < second) rightOnly++;
      if (first === '1' && second === '1') both++;
      days.set(row.day, (days.get(row.day) || 0) + Number(first) - Number(second));
    }
    const balances = [...days.values()];
    return { 对照: condition, 指标: metric, 有效: known, 未知: rounds.length - known, 仅左: leftOnly, 仅右: rightOnly, 都有: both,
      左多天数: balances.filter(value => value > 0).length, 右多天数: balances.filter(value => value < 0).length };
  }));
}

if (import.meta.main) {
  const status = read('/out/status.json');
  if (status.now < status.end) throw Error('观察尚未结束');
  if (!status.ready) console.log('输入不足，只看描述，不作迁移判断。');
  const load = name => fs.readFileSync(`/out/${name}.tsv`, 'utf8');
  console.table(compare(load('blind'), load('ratings'), read('/out/order.json')));
}
