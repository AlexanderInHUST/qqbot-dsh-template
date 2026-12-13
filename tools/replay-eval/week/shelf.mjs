import { digest, events, safe, write } from './common.mjs';

const feeds = {
  科学: 'https://www.nasa.gov/feed/', 科技: 'https://www.ithome.com/rss/',
  生活: 'https://sspai.com/feed', 游戏: 'https://www.gcores.com/rss',
};
function field(item, key) {
  const raw = item.match(new RegExp(`<${key}[^>]*>([\\s\\S]*?)</${key}>`, 'i'))?.[1] || '';
  return raw.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#\d+);/g, ' ').replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 1100).toWellFormed();
}
export function articles(category, xml) {
  const result = [];
  for (const item of xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || []) {
    const title = field(item, 'title');
    const text = field(item, 'description') || field(item, 'content:encoded');
    if (!title || !text || !safe(title) || !safe(text)) continue;
    result.push({ id: digest([category, title, text]).slice(0, 6), category, title, text });
    if (result.length >= 8) break;
  }
  return result;
}
async function download([category, url]) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw Error('feed');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 2000000) throw Error('size');
    chunks.push(chunk);
  }
  return articles(category, Buffer.concat(chunks).toString('utf8'));
}
export async function refresh(now) {
  const last = events('/shelf').at(-1);
  if (last && now - Number(last.slice(0, 13)) < 3 * 3600000) return;
  const feedsRead = await Promise.allSettled(Object.entries(feeds).map(download));
  const items = feedsRead.flatMap(result => result.value || []);
  if (new Set(items.map(item => item.category)).size < 2) throw Error('insufficient feeds');
  const at = Date.now();
  write(`/shelf/${at}.json`, { at, items });
  console.log('articles', items.length);
}
