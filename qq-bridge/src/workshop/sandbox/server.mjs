import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';

const socket = '/run/workshop/run.sock';
process.umask(0o077);
rmSync(socket, { force: true });
let busy = false;
const server = createServer({ maxHeaderSize: 2048 }, async (request, response) => {
  const finish = (status, body = '') => response.writeHead(status, { connection: 'close' }).end(body);
  const length = Number(request.headers['content-length']);
  if (request.method !== 'POST' || request.url !== '/' || !(length > 0 && length <= 196608)) return finish(400);
  if (busy) return finish(503);
  busy = true;
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (response.destroyed) return;
    await new Promise(resolve => {
      const child = execFile(process.execPath, ['--max-old-space-size=32', 'execute.mjs'], {
        env: {}, timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 20000,
      }, (error, stdout) => {
        if (!response.destroyed) error ? finish(422) : finish(200, stdout);
        resolve();
      });
      response.once('close', () => { if (!response.writableEnded) child.kill('SIGKILL'); });
      child.stdin.on('error', () => {});
      child.stdin.end(Buffer.concat(chunks));
    });
  } catch {
    response.destroy();
  } finally {
    busy = false;
  }
});
server.maxConnections = 6;
server.setTimeout(3000, connection => connection.destroy());
server.listen(socket);
