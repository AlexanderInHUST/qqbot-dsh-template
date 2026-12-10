// 截图默认截她正用着的标签页（src/browser-tabs.js）
import assert from 'node:assert/strict';
import { browserAwake, browserOfTool, labelTabs, matchTab, notePageFromResult, pickLastPage, pickScreenshotTab } from '../src/browser-tabs.js';

assert.equal(browserOfTool('mcp__sandbox-browser__browser_navigate'), 'play');
assert.equal(browserOfTool('mcp__sandbox-browser-chat__browser_click'), 'chat');
assert.equal(browserOfTool('mcp__extras__bili_watch'), null);

// 2026-10-23 11:23：她新开 about:blank 画小游戏，旁边开着 tophub、下厨房、Poki
const newTab = `### Result
- 0: [今日热榜官网](https://tophub.today/)
- 1: [下厨房](https://www.xiachufang.com/category/51761/)
- 2: [Bubble Storm - 免费在线玩! | Poki (宝玩)](https://poki.com/zh/g/bubble-storm)
- 3: (current) [](about:blank)
### Ran Playwright code
\`\`\`js
await page.goto('about:blank');
\`\`\``;
let last = notePageFromResult(null, newTab, 1);
assert.deepEqual(last, { index: 3, title: '', url: 'about:blank', at: 1 });

// 截图、evaluate 的结果里没有标签列表：不变
last = notePageFromResult(last, '### Result\n- [Screenshot of viewport](../../tmp/pw-out/x.png)', 2);
assert.equal(last.index, 3);
assert.equal(last.at, 1);

// 只有 Page URL（在当前页里跳转）：沿用序号
const nav = notePageFromResult({ index: 2, title: 'a', url: 'https://a.com/', at: 1 }, '### Page\n- Page URL: https://b.com/x\n- Page Title: B 站\n', 5);
assert.deepEqual(nav, { index: 2, title: 'B 站', url: 'https://b.com/x', at: 5 });
assert.equal(notePageFromResult(null, '- Page URL: https://c.com/').index, null);

const tabs = [
  { index: 0, title: '今日热榜官网', url: 'https://tophub.today/' },
  { index: 1, title: '下厨房', url: 'https://www.xiachufang.com/category/51761/' },
  { index: 2, title: 'Poki', url: 'https://poki.com/zh/g/bubble-storm' },
  { index: 3, title: '', url: 'about:blank' }
];
// 以前截的是 Poki，现在截她的 about:blank
assert.equal(pickScreenshotTab(tabs, last).index, 3);
// 没记录时按老规矩
assert.equal(pickScreenshotTab(tabs, null).index, 2);
// 序号变了（前面的页关掉了），按网址找
assert.equal(pickScreenshotTab(tabs, { index: 5, url: 'https://tophub.today/' }).index, 0);
// 她那页已经关了：老规矩
assert.equal(pickScreenshotTab(tabs, { index: 4, url: 'https://gone.example/' }).index, 2);
// 同一网址开了两页：序号对上的优先，否则最后一个
const dup = [...tabs, { index: 4, title: '', url: 'about:blank' }];
assert.equal(pickScreenshotTab(dup, { index: 3, url: 'about:blank' }).index, 3);
assert.equal(pickScreenshotTab(dup, { index: 9, url: 'about:blank' }).index, 4);
// 只有空白页
assert.equal(pickScreenshotTab([{ index: 0, title: '', url: 'about:blank' }], null).index, 0);
assert.equal(pickScreenshotTab([], last), null);

// 一台电脑（2026-12-04）：聊天这边 10 分钟内看过的页优先，不然截 play 正看着的
const now = 1_000_000_000;
const pages = {
  play: { index: 2, url: 'https://poki.com/zh/g/bubble-storm', at: now - 3600_000 },
  chat: { index: 0, url: 'https://tophub.today/', at: now - 60_000 }
};
assert.deepEqual(pickLastPage(pages, 'chat', now).map((p) => p.index), [0, 2]);
assert.deepEqual(pickLastPage(pages, 'play', now).map((p) => p.index), [2], 'play 自己截不看聊天那边');
assert.deepEqual(pickLastPage({ ...pages, chat: { ...pages.chat, at: now - 11 * 60_000 } }, 'chat', now).map((p) => p.index), [2], '聊天那页过时了');
assert.deepEqual(pickLastPage({}, 'chat', now), []);
assert.equal(pickScreenshotTab(tabs, pickLastPage(pages, 'chat', now)).index, 0);
// 聊天那页关了：截 play 的
assert.equal(pickScreenshotTab(tabs, [{ index: 7, url: 'https://gone.example/' }, pages.play]).index, 2);
assert.equal(matchTab(tabs, null), null);
assert.equal(matchTab(tabs, { index: 9, url: 'https://tophub.today/' }).index, 0);

// 浏览器开着吗：play 在玩，或者 3 分钟内哪边用过
assert.equal(browserAwake(pages, true, now), true);
assert.equal(browserAwake(pages, false, now), true);
assert.equal(browserAwake({ chat: { at: now - 200_000 } }, false, now), false);
assert.equal(browserAwake({}, false, now), false);

// 给 peek 的标签页：去掉网址参数，标出两边各在哪页
const labeled = labelTabs([...tabs.slice(0, 3), { index: 3, title: 'x'.repeat(80), url: 'https://www.bilibili.com/video/BV1?spm=abc' }], pages);
assert.deepEqual(labeled[0], { index: 0, title: '今日热榜官网', url: 'https://tophub.today/', youAreHere: true });
assert.deepEqual(labeled[2], { index: 2, title: 'Poki', url: 'https://poki.com/zh/g/bubble-storm', playIsHere: true });
assert.equal(labeled[3].url, 'https://www.bilibili.com/video/BV1');
assert.equal(labeled[3].title.length, 60);
assert.equal(labeled[1].playIsHere, undefined);
assert.deepEqual(labelTabs(null, pages), []);

console.log('test-browser-tabs: ok');
