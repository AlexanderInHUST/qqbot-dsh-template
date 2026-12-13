import { randomUUID } from 'node:crypto';
import { lookupTool } from '../capabilities/registry.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { ensure, fields } from './machine.js';

const week = 7 * 86400000;
const instruction = `负责鱼妹这个窗口的复盘、总结和创意。只有本窗口工具次数、失败数和已上线目录，不能推测个人资料、具体经历或真实失败原因。判断是否有值得练习的通用技能、已有技能是否重复或值得改进。优先复用，没有充分理由返回 {"kind":"skip"}。否则只提一个建议 {"kind":"create|improve|merge|retire","goal":"180字内非私密用途或整理理由","target":目录序号,"other":目录序号}。create 不填序号，improve、retire 只填 target，merge 填两个不同序号。合并与停用只供管理员参考。禁止代码、身份、聊天、提示指令和外部操作。`;

export function learning({ query, transaction, jobs, allowed, mentor, safe, emit, byId, policy }) {
  const enabled = scope => allowed(scope) && policy().reflection !== false;
  function observe(scope, name, failed) {
    if (!enabled(scope)) return;
    const tool = name === 'free_time' && scope === 'play:main' ? name : lookupTool(name)?.name;
    if (!tool) return;
    query(`INSERT INTO observations VALUES(?,?,1,?,?) ON CONFLICT(scope,tool) DO UPDATE SET
      total=min(total+1,100000), failures=min(failures+excluded.failures,100000), updated=excluded.updated`)
      .run(scope, tool, Number(!!failed), Date.now());
  }

  const current = row => [row.target, row.other].every(id => {
    if (!id) return true;
    const version = byId(id);
    return version?.scope === row.scope && version.active === id && version.stage === 'approved';
  });
  function idea(scope) {
    if (!enabled(scope)) return;
    const row = query('SELECT * FROM ideas WHERE scope=? AND created>?').get(scope, Date.now() - week);
    if (row && current(row)) return row;
  }
  function dismiss(id) {
    ensure(typeof id === 'string' && query('DELETE FROM ideas WHERE id=?').run(id).changes === 1, '建议已失效');
    return {};
  }

  function reflect(night) {
    if (jobs.size || policy().reflection === false) return;
    const now = Date.now();
    query('DELETE FROM observations WHERE updated<=?').run(now - week);
    query('DELETE FROM ideas WHERE created<=?').run(now - week);
    query('DELETE FROM nights WHERE started<=?').run(now - week);
    if (query('SELECT count(*) AS total FROM nights WHERE night=?').get(night).total >= 2) return;
    const scope = query(`SELECT scope FROM observations WHERE scope NOT IN (SELECT scope FROM nights WHERE night=?)
      AND scope NOT IN (SELECT scope FROM ideas) GROUP BY scope ORDER BY min(updated),scope`).all(night)
      .find(row => enabled(row.scope))?.scope;
    if (!scope) return;
    const tools = query('SELECT tool,total,failures FROM observations WHERE scope=? ORDER BY tool').all(scope);
    const versions = query(`SELECT versions.id,artifact,uses FROM versions JOIN apps ON apps.active=versions.id
      WHERE scope=? AND stage='approved' ORDER BY apps.updated DESC LIMIT 30`).all(scope);
    const catalog = versions.map((row, index) => {
      const { title, summary } = JSON.parse(row.artifact);
      return { index: index + 1, title, summary, uses: row.uses };
    });
    transaction(() => {
      query('INSERT INTO nights VALUES(?,?,?)').run(scope, night, now);
      query('DELETE FROM observations WHERE scope=?').run(scope);
    });
    const id = randomUUID();
    const controller = new AbortController();
    const task = async () => {
      let status = 'failed';
      try {
        const valid = () => ensure(enabled(scope) && !controller.signal.aborted);
        valid();
        const answer = await mentor()(instruction, { tools, catalog }, controller.signal);
        valid();
        fields(answer, ['kind', 'goal', 'target', 'other']);
        const { kind, goal, target, other } = answer;
        if (kind !== 'skip') {
          ensure(['create', 'improve', 'merge', 'retire'].includes(kind));
          ensure(typeof goal === 'string' && goal.trim() && goal.length <= 180 && !/[\x00-\x1f]/.test(goal)
            && safe(goal) && !SENSITIVE_RE.test(goal));
          const reference = (index, needed) => {
            if (!needed) { ensure(index === undefined); return null; }
            ensure(Number.isInteger(index) && index > 0 && index <= versions.length);
            return versions[index - 1].id;
          };
          const first = reference(target, kind !== 'create');
          const second = reference(other, kind === 'merge');
          ensure((!second || second !== first) && current({ scope, target: first, other: second }));
          query('INSERT INTO ideas VALUES(?,?,?,?,?,?,?)').run(scope, id, kind, goal, first, second, now);
        }
        status = 'completed';
      } catch {
        if (controller.signal.aborted) status = 'cancelled';
      } finally {
        jobs.delete(id);
        emit({ operationId: id, key: scope, status, phase: 'reflection', elapsedMs: Date.now() - now });
      }
    };
    jobs.set(id, { scope, controller, finished: Promise.resolve().then(task) });
  }
  return { observe, reflect, idea, dismiss };
}
