import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../../', import.meta.url));

export async function openToolFixture(config) {
  const dir = await fs.mkdtemp(path.join(root, '.tmp-model-view-test-'));
  const client = new Client({ name: 'qq-model-view-test', version: '1.0.0' });
  async function close() {
    try { await client.close(); }
    finally { await fs.rm(dir, { recursive: true, force: true }); }
  }
  try {
    const sources = ['mcp-snowluma-safe.js', 'qq-model-view.js', 'sensitive.js', 'speech-contract.js', 'qq-capabilities.js', 'capabilities'];
    await fs.mkdir(path.join(dir, 'src'));
    for (const name of sources) {
      await fs.cp(path.join(root, 'src', name), path.join(dir, 'src', name), { recursive: true });
    }
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(config));
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [path.join(dir, 'src', 'mcp-snowluma-safe.js')], cwd: dir, stderr: 'pipe' }));
    return { client, close };
  } catch (error) {
    await close();
    throw error;
  }
}
