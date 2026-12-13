import { isDeepStrictEqual } from 'node:util';

export function ensure(condition, message = '工坊数据不符合约定') {
  if (!condition) throw new Error(message);
}

export function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function fields(value, keys) {
  ensure(record(value) && Object.keys(value).every(key => keys.includes(key)), '存在未声明字段');
}

function entries(value, limit = 24) {
  ensure(record(value) && Object.keys(value).length <= limit);
  for (const key of Object.keys(value)) ensure(/^[a-z][a-zA-Z0-9_]{0,31}$/.test(key) && !(key in Object.prototype));
  return Object.entries(value);
}

function type(value) {
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12) return 'num';
  if (typeof value === 'string' && value.length <= 1024) return 'str';
  if (Array.isArray(value) && value.length <= 128 && value.every(item => !Array.isArray(item) && type(item))) return 'list';
  throw new Error('数值、文本或列表超限');
}

const operators = new Map(Object.entries({
  add: ['num num', (left, right) => left + right], sub: ['num num', (left, right) => left - right],
  mul: ['num num', (left, right) => left * right], div: ['num num', (left, right) => left / right],
  mod: ['num num', (left, right) => left % right], round: ['num', Math.round],
  min: ['num num', Math.min], max: ['num num', Math.max],
  eq: ['any any', isDeepStrictEqual], lt: ['num num', (left, right) => left < right],
  and: ['bool bool', (left, right) => left && right], or: ['bool bool', (left, right) => left || right],
  not: ['bool', value => !value], concat: ['str str', (left, right) => left + right],
  text: ['any', value => String(value)], size: ['list', list => list.length],
  at: ['list num', (list, index) => list[index]], has: ['list any', (list, item) => list.includes(item)],
  append: ['list any', (list, item) => [...list, item]], drop: ['list num', (list, index) => list.filter((_, position) => position !== index)],
  tail: ['list num', (list, count) => { ensure(Number.isInteger(count) && count >= 0); return count ? list.slice(-count) : []; }],
  unique: ['list', list => [...new Set(list)]],
  sum: ['list', list => list.reduce((total, item) => { ensure(type(item) === 'num'); return total + item; }, 0)],
  sort: ['list', list => { ensure(list.every(item => type(item) === 'num')); return [...list].sort((left, right) => left - right); }],
}));

export const language = `表达式：数值、字符串、布尔常量；数组必须是前缀表达式。读取 ["state","字段"]（更新前）、["input","字段"]、["next","字段"]（更新后，仅 output 可用），常量列表 ["list",1,2]。惰性 ["if",条件,真值,假值]。其他算子及参数：${[...operators].map(([name, [args]]) => `${name}(${args})`).join('、')}。列表最多128个标量，文本最多1024字符，数值绝对值≤1e12。字段及动作名为小写英文开头的英文数字下划线，至多32字符。`;

function compile(expression, context, depth = 0) {
  ensure(depth <= 16 && ++context.nodes <= 512, '表达式过于复杂');
  if (!Array.isArray(expression)) {
    type(expression);
    return () => expression;
  }
  const [name, ...args] = expression;
  if (name === 'list') {
    type(args);
    return () => args;
  }
  if (['state', 'input', 'next'].includes(name)) {
    const [key] = args;
    ensure(args.length === 1 && typeof key === 'string' && Object.hasOwn(context[name], key), '引用未声明的字段');
    return env => env[name][key];
  }
  const children = args.map(arg => compile(arg, context, depth + 1));
  if (name === 'if') {
    ensure(children.length === 3);
    return env => {
      const condition = children[0](env);
      ensure(type(condition) === 'bool');
      return children[condition ? 1 : 2](env);
    };
  }
  ensure(operators.has(name), '未登记的算子');
  const [signature, apply] = operators.get(name);
  const types = signature.split(' ');
  ensure(types.length === children.length, '算子参数个数不符');
  return env => {
    const values = children.map(child => child(env));
    ensure(types.every((expected, index) => expected === 'any' || type(values[index]) === expected), '算子参数类型不符');
    const result = apply(...values);
    type(result);
    return result;
  };
}

function checkData(data, schema) {
  fields(data, Object.keys(schema));
  for (const [key, expected] of entries(schema)) ensure(Object.hasOwn(data, key) && type(data[key]) === expected, '数据和声明类型不符');
  ensure(Buffer.byteLength(JSON.stringify(data)) <= 8192, '数据超过 8 KB');
}

export function machine(spec, execute) {
  fields(spec, execute ? ['initial', 'actions', 'source'] : ['initial', 'actions']);
  if (execute) ensure(typeof spec.source === 'string' && spec.source.trim() && Buffer.byteLength(spec.source) <= 16384, '程序超过 16 KB 或为空');
  const state = Object.fromEntries(entries(spec.initial).map(([name, value]) => [name, type(value)]));
  checkData(spec.initial, state);
  const actions = new Map();
  for (const [name, action] of entries(spec.actions, 12)) {
    fields(action, execute ? ['input', 'output', 'feed'] : ['input', 'guard', 'set', 'output']);
    for (const [, kind] of entries(action.input, 12)) ensure(['num', 'str', 'bool', 'list'].includes(kind));
    if (execute) {
      const outputs = entries(action.output, 12);
      ensure(outputs.length && outputs.every(([, kind]) => ['num', 'str', 'bool', 'list'].includes(kind)));
      actions.set(name, (previous, input) => {
        checkData(previous, state);
        checkData(input, action.input);
        const check = result => {
          fields(result, ['state', 'output']);
          checkData(result.state, state);
          checkData(result.output, action.output);
          return result;
        };
        const result = execute(previous, name, input);
        return result instanceof Promise ? result.then(check) : check(result);
      });
      continue;
    }
    const context = { state, input: action.input, next: {}, nodes: 0 };
    const guard = compile(action.guard, context);
    fields(action.set, Object.keys(state));
    const updates = entries(action.set).map(([key, expression]) => [key, compile(expression, context)]);
    context.next = state;
    const outputs = entries(action.output, 12).map(([key, expression]) => [key, compile(expression, context)]);
    ensure(outputs.length > 0);
    actions.set(name, (previous, input) => {
      checkData(previous, state);
      checkData(input, action.input);
      const env = { state: previous, input, next: { ...previous } };
      ensure(guard(env) === true, '当前状态不允许这个操作');
      for (const [key, compute] of updates) env.next[key] = compute(env);
      checkData(env.next, state);
      const output = Object.fromEntries(outputs.map(([key, compute]) => [key, compute(env)]));
      ensure(Buffer.byteLength(JSON.stringify(output)) <= 8192, '结果超过 8 KB');
      return { state: env.next, output };
    });
  }
  ensure(actions.size > 0);
  return (previous, name, input) => {
    ensure(actions.has(name), '没有这个动作');
    return actions.get(name)(previous, input);
  };
}

export function rehearse(spec, cases, execute) {
  const run = machine(spec, execute);
  ensure(Array.isArray(cases) && cases.length >= 2 && cases.length <= 12, '演练用例数量不符');
  const covered = new Set();
  let changed = false;
  let continued = false;
  for (const steps of cases) {
    ensure(Array.isArray(steps) && steps.length > 0 && steps.length <= 16);
    let state = spec.initial;
    for (const step of steps) {
      fields(step, ['action', 'input', 'expect']);
      const result = run(state, step.action, step.input);
      ensure(isDeepStrictEqual(result.output, step.expect), '演练输出与预期不符');
      covered.add(step.action);
      if (!isDeepStrictEqual(state, spec.initial)) continued = true;
      if (!isDeepStrictEqual(state, result.state)) changed = true;
      state = result.state;
    }
  }
  ensure(covered.size === Object.keys(spec.actions).length, '演练没有覆盖全部动作');
  ensure(!Object.keys(spec.initial).length || (changed && continued), '有状态应用缺少连续操作测试');
  return cases.length;
}
