import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import release from '@jitl/quickjs-wasmfile-release-sync';
import { ensure, machine, rehearse } from './machine.js';

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { spec, state, action, input, cases, text } = JSON.parse(Buffer.concat(chunks));
  const engine = await newQuickJSWASMModuleFromVariant(release);
  function execute(previous, name, args) {
    const runtime = engine.newRuntime();
    runtime.setMemoryLimit(8 * 1024 * 1024);
    runtime.setMaxStackSize(256 * 1024);
    const context = runtime.newContext();
    const started = process.cpuUsage();
    runtime.setInterruptHandler(() => {
      const used = process.cpuUsage(started);
      return used.user + used.system > 60000;
    });
    try {
      const data = cases === undefined && text !== undefined ? text : spec.actions[name].feed?.sample;
      const params = JSON.stringify(JSON.stringify([previous, name, args, data ?? null]));
      const evaluation = context.evalCode(`"use strict";\n${spec.source}\n;JSON.stringify(step(...JSON.parse(${params})))`, 'skill.js', { type: 'global' });
      if (evaluation.error) {
        evaluation.error.dispose();
        throw new Error('程序运行失败');
      }
      return evaluation.value.consume(handle => {
        ensure(context.typeof(handle) === 'string');
        const json = context.getString(handle);
        ensure(Buffer.byteLength(json) <= 17000);
        return JSON.parse(json);
      });
    } finally {
      context.dispose();
      runtime.dispose();
    }
  }
  const result = cases === undefined ? machine(spec, execute)(state, action, input) : rehearse(spec, cases, execute);
  process.stdout.write(JSON.stringify(result));
}

main().catch(() => { process.exitCode = 1; });
