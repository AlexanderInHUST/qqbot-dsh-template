import fs from 'node:fs';
import { DEFAULT_ACTIVITIES } from './src/free-time.js';
import { dateOf, day, digest, events, read, safe, stamp, write } from './common.mjs';

export function menuAt(start, log) {
  const match = log.split('\n').filter(line => line.includes('[freeTime] play:main 这次的念头：')
    && [0, 1000, 2000].some(delay => line.startsWith(stamp(start + delay).slice(5) + ' ')));
  if (match.length !== 1) return null;
  const names = match[0].split('这次的念头：')[1].trim().split(' / ');
  const ids = names.map(name => DEFAULT_ACTIVITIES.find(item => item.name === name)?.id);
  return ids.length === 3 && ids.every(Boolean) ? ids : null;
}

export function evidence(play, start) {
  const sessions = play.playSessions.filter(row => row.reason === 'proactiveCheck' && row.end > row.start && row.end < start);
  return play.playLog.filter(item => item.at < start && item.at > start - 3 * day
    && sessions.some(row => row.start <= item.at && row.end >= item.at)
    && safe(item.what) && !/https?:|[/?@]|[\r\n]/.test(item.what)
    && /^(看了|在 |翻了 Telegram|上网查)/.test(item.what)).slice(-12)
    .map(item => ({ at: stamp(item.at), what: item.what.slice(0, 120).toWellFormed() }));
}

export function collect(start, end, now) {
  const roleFile = '/inbox/role.json';
  if (!fs.existsSync(roleFile)) {
    const card = fs.readFileSync('/live/role-card-v2.md', 'utf8').trim().replace(/\d{7,}/g, '（编号已隐去）');
    if (!safe(card) || card.length < 200 || card.length > 20000) throw Error('role');
    write(roleFile, { card, hash: digest(card), start, end });
  }
  const role = read(roleFile);
  if (role.start !== start || role.end !== end || role.hash !== digest(role.card)) throw Error('stale experiment');
  const block = read('/live/social-v2/play.json');
  if (block.block !== 'play' || block.version !== 1) throw Error('unexpected state');
  if (read('/live/social-v2/runtime.json').data.paused) return;
  const play = block.data;
  const stored = events('/inbox');
  const shelves = events('/shelf');
  const skipped = {};
  for (const row of play.playSessions) {
    const time = row.start;
    if (row.reason !== 'proactiveCheck' || !Number.isSafeInteger(time) || time < start || time >= end || time > now) continue;
    const file = `${time}.json`;
    if (stored.includes(file)) continue;
    if (stored.filter(name => dateOf(Number(name.slice(0, 13))) === dateOf(time)).length >= 12) { skipped[time] = 'quota'; continue; }
    const log = `/live/logs/bridge-${dateOf(time)}.log`;
    const menu = fs.existsSync(log) && menuAt(time, fs.readFileSync(log, 'utf8'));
    if (!menu) { skipped[time] = 'menu'; continue; }
    const shelf = shelves.findLast(name => name <= file);
    if (!shelf || time - Number(shelf.slice(0, 13)) > day) { skipped[time] = 'shelf'; continue; }
    const packet = { time, menu, previous: evidence(play, time), role: role.hash, shelf: read(`/shelf/${shelf}`) };
    write(`/inbox/${file}`, { ...packet, hash: digest(packet) });
    stored.push(file);
  }
  write('/inbox/status.json', { checked: now, skipped: { ...read('/inbox/status.json', {}).skipped, ...skipped } });
}
