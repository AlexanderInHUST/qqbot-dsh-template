import { setTimeout as delay } from 'node:timers/promises';
import { agent } from './agent.mjs';
import { collect } from './collect.mjs';
import { refresh } from './shelf.mjs';
import { report } from './report.mjs';
import { day } from './common.mjs';

process.umask(0o077);
const [job, group] = process.argv.slice(2);
const start = Date.parse(process.env.START);
const end = Date.parse(process.env.END);
if (!Number.isFinite(start) || !(end > start && end - start <= 7 * day)) throw Error('invalid window');
const tasks = { collect: now => collect(start, end, now), shelf: refresh, agent: () => agent(group, start, end), report: now => report(start, end, now) };
if (!Object.hasOwn(tasks, job)) throw Error('invalid service');
console.log(job, 'ready');
for (;;) {
  const now = Date.now();
  try {
    if (job === 'report' || (now < end && (job !== 'agent' || now >= start))) await tasks[job](now);
  } catch (error) { console.error(job, error.name, 'cycle failed'); }
  await delay(now >= end ? 300000 : job === 'shelf' ? 600000 : 60000);
}
