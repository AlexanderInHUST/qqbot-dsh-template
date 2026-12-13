import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { SENSITIVE_RE } from './src/sensitive.js';

export const groups = {
  alpha: { menu: true, free: false }, beta: { menu: true, free: true },
  gamma: { menu: false, free: false }, delta: { menu: false, free: true },
};
export const day = 86400000;
export const stamp = time => new Date(time + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
export const dateOf = time => stamp(time).slice(0, 10);
export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const safe = text => typeof text === 'string' && text.isWellFormed() && !SENSITIVE_RE.test(text)
  && !/(?:group|private):\d|会话令牌|[\da-f]{32}|sk-[\w-]{12,}|\b\d{7,}\b|[\u0000-\u0008\u000b-\u001f]/i.test(text);
export const read = (file, otherwise) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : otherwise;
export function write(file, data) {
  fs.writeFileSync(file + '.part', typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(file + '.part', file);
}
export const events = dir => fs.readdirSync(dir).filter(file => /^\d{13}\.json$/.test(file)).sort();
