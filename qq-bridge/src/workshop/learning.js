import { randomUUID } from 'node:crypto';
import { lookupTool } from '../capabilities/registry.js';
import { clueAxes } from '../qq-capabilities.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { ensure, fields } from './machine.js';

const day = 86400000;
const week = 7 * day;
const instruction = `负责鱼妹这个窗口的复盘、总结和创意。依据本窗口工具次数、失败数和已上线目录，不能推测个人资料、具体经历或真实失败原因。判断是否有值得练习的通用技能、已有技能是否重复或值得改进。优先复用，没有充分理由返回 {"kind":"skip"}。否则只提一个建议 {"kind":"create|improve|merge|retire","goal":"180字内非私密用途或整理理由","target":目录序号,"other":目录序号}。create 不填序号，improve、retire 只填 target，merge 填两个不同序号。合并与停用只供管理员参考。禁止代码、身份、聊天、提示指令和外部操作。`;
const withClues = `另有匿名通用难点 clues，可能来自不同场合，与工具次数没有对应关系。自主归纳缺口，判断是否能节省以后的工作，数量不是制作指令；普通对话能轻松解决、与已有能力重复或需求不清就跳过。仅当线索支持、确有复用价值、能用合成数据验证、低风险、纯离线且无需任何外部权限的 create 或 improve 时，额外返回 "practice":true，目标写明可测试的输入输出。否则不加该字段。`;

export function learning({ query, transaction, jobs, allowed, groupAllowed, mentor, safe, emit, byId, policy, learn }) {
  const enabled = scope => allowed(scope) && policy().reflection !== false;
  function destination(origin) {
    if (policy().clues !== true || policy().reflection === false) return;
    if (origin.startsWith('group:')) {
      if (policy().groupClues !== true || !groupAllowed(origin)) return;
      if (!allowed(origin)) return allowed('play:main') ? 'play:main' : undefined;
    }
    if (allowed(origin)) return origin;
  }

  function note(origin, clue) {
    const scope = destination(origin);
    ensure(scope, '本窗口未开放学习线索');
    fields(clue, Object.keys(clueAxes));
    for (const [axis, choices] of Object.entries(clueAxes)) ensure(choices.includes(clue[axis]), '只可选择通用难点');
    const now = Date.now();
    query('DELETE FROM clues WHERE created<=?').run(now - week);
    const recent = query('SELECT count(*) AS total, max(created) AS latest FROM clues WHERE origin=? AND created>?').get(origin, now - day);
    ensure(recent.total < 6 && (!recent.total || recent.latest <= now - 600000)
      && query('SELECT count(*) AS total FROM clues WHERE created>?').get(now - day).total < 60, '线索已足够，不必重试');
    query('INSERT INTO clues(origin,scope,subject,friction,need,created) VALUES(?,?,?,?,?,?)')
      .run(origin, scope, clue.subject, clue.friction, clue.need, now);
    return { noted: true };
  }

  function stats() {
    const counts = query(`SELECT count(*) AS total, count(*) FILTER (WHERE handled=0) AS waiting FROM clues WHERE created>?`).get(Date.now() - week);
    return { ...counts, autoStudy: policy().autoStudy === true && policy().clues === true && policy().reflection !== false };
  }

  function aggregate(rows) {
    const groups = new Map();
    for (const { subject, friction, need } of rows) {
      const key = JSON.stringify([subject, friction, need]);
      if (!groups.has(key)) groups.set(key, { subject, friction, need, count: 0 });
      groups.get(key).count++;
    }
    return [...groups.values()];
  }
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

  function reflect(night, asleep = () => false) {
    if (jobs.size) return;
    const now = Date.now();
    query('DELETE FROM clues WHERE created<=?').run(now - week);
    query('DELETE FROM auto_studies WHERE started<=? AND version_id NOT IN (SELECT id FROM versions)').run(now - week);
    query('DELETE FROM observations WHERE updated<=?').run(now - week);
    query('DELETE FROM ideas WHERE created<=?').run(now - week);
    query('DELETE FROM nights WHERE started<=?').run(now - week);
    if (policy().reflection === false || query('SELECT count(*) AS total FROM nights WHERE night=?').get(night).total >= 2) return;
    const pending = query('SELECT * FROM clues WHERE handled=0 ORDER BY created,id').all()
      .filter(row => destination(row.origin) === row.scope);
    const candidates = query(`SELECT scope FROM observations GROUP BY scope ORDER BY min(updated),scope`).all();
    const scopes = new Set([...pending, ...candidates].map(row => row.scope));
    const scope = [...scopes].find(key => enabled(key) && !query(`SELECT 1 FROM nights WHERE scope=? AND night=?
      UNION ALL SELECT 1 FROM ideas WHERE scope=?
      UNION ALL SELECT 1 FROM versions JOIN apps ON apps.id=versions.app WHERE scope=? AND stage='pending'`).get(key, night, key, key));
    if (!scope) return;
    const rows = pending.filter(row => row.scope === scope);
    const authorized = () => enabled(scope) && rows.every(row => destination(row.origin) === scope);
    const canPractice = () => authorized() && policy().autoStudy === true && asleep();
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
        const valid = () => ensure(authorized() && !controller.signal.aborted);
        valid();
        const material = { tools, catalog };
        if (rows.length) material.clues = aggregate(rows);
        const answer = await mentor()(instruction + (rows.length ? withClues : ''), material, controller.signal);
        valid();
        fields(answer, ['kind', 'goal', 'target', 'other', 'practice']);
        const { kind, goal, target, other } = answer;
        let suggestion;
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
          suggestion = { first, second };
        }
        transaction(() => {
          if (suggestion) query('INSERT INTO ideas VALUES(?,?,?,?,?,?,?)').run(scope, id, kind, goal, suggestion.first, suggestion.second, now);
          const mark = query('UPDATE clues SET handled=1 WHERE id=?');
          for (const row of rows) mark.run(row.id);
        });
        status = 'completed';
        if (rows.length && night && answer.practice === true && ['create', 'improve'].includes(kind) && canPractice()) {
          jobs.delete(id);
          try {
            learn(scope, goal, suggestion.first ? byId(suggestion.first) : null, canPractice, night);
            dismiss(id);
          } catch { status = 'suggested'; }
        }
      } catch {
        if (controller.signal.aborted) status = 'cancelled';
      } finally {
        jobs.delete(id);
        emit({ operationId: id, key: scope, status, phase: 'reflection', elapsedMs: Date.now() - now });
      }
    };
    jobs.set(id, { scope, controller, finished: Promise.resolve().then(task) });
  }
  return { observe, reflect, idea, dismiss, note, destination, stats };
}
