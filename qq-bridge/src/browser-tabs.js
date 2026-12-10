// qqbot_agent：记住她在沙箱浏览器里正用着哪个标签页，截图时默认截那一页。
// playwright-mcp 的工具结果里有“### Open tabs”（她那边的当前页标着 (current)）和“- Page URL: …”。
// 截图用的是 bridge 临时连上的客户端，它自己的“当前页”和她的不是一回事，所以只能从她的工具结果里记。

const PLAY_PREFIX = 'mcp__sandbox-browser__';
const CHAT_PREFIX = 'mcp__sandbox-browser-chat__';

// 工具名是哪条连接的：'play' / 'chat' / null。2026-12-04 起两条连的是同一个浏览器（8931），各记各的当前页
export function browserOfTool(toolName) {
  const name = String(toolName || '');
  if (name.startsWith(CHAT_PREFIX)) return 'chat';
  if (name.startsWith(PLAY_PREFIX)) return 'play';
  return null;
}

// 从一次工具结果里读出她的当前页；读不出就返回 prev（不变）。
// 只有 Page URL 没有标签列表时（navigate 是在当前页里跳转），沿用上次记的序号。
export function notePageFromResult(prev, text, now = Date.now()) {
  const s = String(text || '');
  const cur = /^- (\d+): \(current\) \[(.*?)\]\((.*?)\)\s*$/m.exec(s);
  if (cur) return { index: Number(cur[1]), title: cur[2], url: cur[3], at: now };
  const page = /Page URL:\s*(\S+)/.exec(s);
  if (page) {
    const title = /Page Title:[ \t]*(.*)$/m.exec(s)?.[1]?.trim() ?? '';
    const index = prev && Number.isInteger(prev.index) ? prev.index : null;
    return { index, title, url: page[1], at: now };
  }
  return prev ?? null;
}

// 没指定标签页时截“她正看着的”那页：聊天这边最近 freshMs 里自己在电脑上看过、动过，就是聊天这边的当前页；
// 不然（还有 play 自己截）就是 play 正看着的那页（2026-12-04，一台电脑以后）。返回按先后试的候选。
export const CHAT_PAGE_FRESH_MS = 10 * 60 * 1000;
export function pickLastPage(pages, side, now = Date.now(), freshMs = CHAT_PAGE_FRESH_MS) {
  const chat = pages?.chat;
  const play = pages?.play;
  const out = [];
  if (side !== 'play' && chat && chat.url && now - Number(chat.at || 0) < freshMs) out.push(chat);
  if (play && play.url) out.push(play);
  return out;
}

// 先挨个找候选（序号和网址都对上；对不上就按网址找最后一个），
// 找不到再用老规矩：最后一个不是 about:blank 的网页，都没有就截最后一页（画画用的 about:blank）。
export function matchTab(tabs, page) {
  if (!Array.isArray(tabs) || !page || !page.url) return null;
  const exact = tabs.find((t) => t.index === page.index && t.url === page.url);
  if (exact) return exact;
  const sameUrl = tabs.filter((t) => t.url === page.url);
  return sameUrl.length ? sameUrl[sameUrl.length - 1] : null;
}

export function pickScreenshotTab(tabs, last) {
  if (!Array.isArray(tabs) || !tabs.length) return null;
  for (const p of (Array.isArray(last) ? last : [last])) {
    const hit = matchTab(tabs, p);
    if (hit) return hit;
  }
  const open = tabs.filter((t) => t.url && t.url !== 'about:blank');
  return open[open.length - 1] ?? tabs[tabs.length - 1];
}

// 浏览器多半还开着吗：play 在玩，或者 3 分钟内哪边用过（--idle-timeout 180000，谁都不用就自己关了）。
// 关着的时候别去连：截图、列标签页会把它重新开起来，截到的是空白页。
export const BROWSER_IDLE_MS = 170000;
export function browserAwake(pages, playBusy, now = Date.now(), idleMs = BROWSER_IDLE_MS) {
  if (playBusy) return true;
  return ['play', 'chat'].some((k) => pages?.[k] && now - Number(pages[k].at || 0) < idleMs);
}

// 给 qq_peek_play 列的标签页：哪页是去玩的你正看着的、哪页是你这边正看着的
export function labelTabs(tabs, pages) {
  if (!Array.isArray(tabs)) return [];
  const play = matchTab(tabs, pages?.play);
  const chat = matchTab(tabs, pages?.chat);
  return tabs.map((t) => ({
    index: t.index,
    title: String(t.title || '').slice(0, 60),
    url: String(t.url || '').split('?')[0].slice(0, 100),
    ...(play && t.index === play.index ? { playIsHere: true } : {}),
    ...(chat && t.index === chat.index ? { youAreHere: true } : {})
  }));
}
