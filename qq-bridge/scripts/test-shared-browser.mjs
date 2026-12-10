// 一台电脑（2026-12-04，src/shared-browser.js）：聊天那条连接要动页面先新开一页自己的，不能关 play 的页、不能关整个浏览器
import assert from 'node:assert/strict';
import { SHARED_BROWSER_MSG as MSG, sharedBrowserCheck, sharedBrowserState } from '../src/shared-browser.js';

const C = (n) => `mcp__sandbox-browser-chat__${n}`;
const P = (n) => `mcp__sandbox-browser__${n}`;
let now = 1_000_000;
const st = { chatOwn: null, lastUseAt: 0 };
const check = (name, args, step = 1000) => { now += step; return sharedBrowserCheck(st, name, args, now); };

// 不是浏览器的工具不管，也不算用过浏览器
assert.equal(check('mcp__qqbot-extras__memory_note', {}), undefined);
assert.equal(st.lastUseAt, 0);

// 一开始当前页可能是 play 的：看、截图都行，动不行
assert.equal(check(C('browser_snapshot'), {}), undefined);
assert.equal(check(C('browser_take_screenshot'), '{}'), undefined);
assert.equal(check(C('browser_navigate'), { url: 'https://a.com' }), MSG.newTab);
assert.equal(check(C('browser_click'), '{"ref":"e1"}'), MSG.newTab);
assert.equal(check(C('browser_tabs'), { action: 'list' }), undefined);
assert.equal(check(C('browser_tabs'), {}), undefined, '不填 action 是 list');
assert.equal(check(C('browser_close'), {}), MSG.closeAll);
assert.equal(check(C('browser_tabs'), { action: 'close' }), MSG.closeOther, '不是自己开的页不能关');

// 新开一页以后就能动了
assert.equal(check(C('browser_tabs'), '{"action":"new"}'), undefined);
assert.equal(check(C('browser_navigate'), { url: 'https://a.com' }), undefined);
assert.equal(check(C('browser_type'), { ref: 'e2', text: 'hi' }), undefined);
assert.equal(check(C('browser_close'), {}), MSG.closeAll, '自己开了页也不能关整个浏览器');
assert.equal(check(C('browser_tabs'), { action: 'close', index: 0 }), MSG.closeOther, '填了 index 的不让关');
assert.equal(check(C('browser_tabs'), { action: 'close', index: '' }), undefined, '空 index 当没填，关自己那页');
assert.equal(check(C('browser_navigate'), { url: 'https://b.com' }), MSG.newTab, '关掉以后又得新开');

// 切到别的页：当前页不是自己的了
check(C('browser_tabs'), { action: 'new' });
assert.equal(check(C('browser_tabs'), { action: 'select', index: 0 }), undefined);
assert.equal(check(C('browser_click'), { ref: 'e1' }), MSG.newTab);

// play 关页、切页：聊天那边自己开的页作废；play 别的操作不影响
check(C('browser_tabs'), { action: 'new' });
assert.equal(check(P('browser_click'), { ref: 'e9' }), undefined);
assert.equal(check(C('browser_click'), { ref: 'e1' }), undefined);
assert.equal(check(P('browser_tabs'), { action: 'close' }), undefined);
assert.equal(check(C('browser_click'), { ref: 'e1' }), MSG.newTab);
check(C('browser_tabs'), { action: 'new' });
check(P('browser_close'), {});
assert.equal(check(C('browser_click'), { ref: 'e1' }), MSG.newTab);
// play 什么都能做
assert.equal(check(P('browser_navigate'), { url: 'https://c.com' }), undefined);
assert.equal(check(P('browser_close'), {}), undefined);

// 谁都没用满 170 秒：浏览器多半关过，自己那页不算了；有一边一直在用就还算
check(C('browser_tabs'), { action: 'new' });
assert.equal(check(C('browser_click'), { ref: 'e1' }, 169_000), undefined);
for (let i = 0; i < 4; i += 1) check(P('browser_snapshot'), {}, 100_000);
assert.equal(check(C('browser_click'), { ref: 'e1' }, 100_000), undefined, 'play 一直在用，浏览器没关');
assert.equal(check(C('browser_click'), { ref: 'e1' }, 170_000), MSG.newTab);

// 坏参数不出错
assert.equal(check(C('browser_navigate'), 'not json'), MSG.newTab);
assert.equal(check(C('browser_tabs'), null), undefined);

// 两个 preset 的守卫拿到的是同一份状态
assert.equal(sharedBrowserState(), sharedBrowserState());

console.log('test-shared-browser: ok');
