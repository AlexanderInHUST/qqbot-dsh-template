import { isMainThread, parentPort, workerData, Worker } from 'node:worker_threads';
import { request } from 'node:http';
import { ensure, machine, rehearse } from './machine.js';

if (!isMainThread && workerData?.workshop === true) {
  try {
    const { spec, cases, state, action, input } = workerData;
    const result = cases !== undefined ? rehearse(spec, cases) : machine(spec)(state, action, input);
    parentPort.postMessage({ result });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
}

async function sandbox(task) {
  const body = Buffer.from(JSON.stringify(task));
  ensure(body.length <= 196608, '程序任务超过限制');
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Docker 沙箱不可用，未执行程序'));
    const client = request({ socketPath: process.env.WORKSHOP_SOCKET || '/run/workshop/run.sock', method: 'POST',
      headers: { 'content-length': body.length }, agent: false, signal: AbortSignal.timeout(3000) }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(response.statusCode === 422 ? '程序失败、超限或演练结果不符' : 'Docker 沙箱忙或不可用'));
      }
      const chunks = [];
      let size = 0;
      response.on('error', fail);
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 20000) response.destroy(new Error('结果超限'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks))); } catch { fail(); }
      });
    });
    client.on('error', fail);
    client.end(body);
  });
}

export async function isolated(task, read) {
  if (Object.hasOwn(task.spec, 'source')) {
    const run = machine(task.spec, async () => sandbox({ ...task, text: await read?.() }));
    if (task.cases === undefined) return run(task.state, task.action, task.input);
    const count = await sandbox(task);
    ensure(Number.isInteger(count) && count >= 2 && count <= 12 && count === task.cases.length);
    return count;
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { ...task, workshop: true }, env: {}, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
    });
    const timer = setTimeout(() => { reject(new Error('工坊执行超时')); void worker.terminate(); }, 2000);
    worker.once('message', ({ result, error }) => error ? reject(new Error(error)) : resolve(result));
    worker.once('error', reject);
    worker.once('exit', () => { clearTimeout(timer); reject(new Error('工坊执行已停止')); });
  });
}
