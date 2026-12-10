// qqbot_agent：她只有一台电脑（2026-12-04）。聊天和自由时间用同一个浏览器（沙箱 8931，登着 B 站），
// DSH 里还是两条 MCP 连接（sandbox-browser 给 play，sandbox-browser-chat 给聊天），playwright-mcp 给每条连接
// 各记一个“当前页”，标签页两边都看得到。聊天那边的连接一开始、或者她切到别的页以后，当前页可能就是 play 正玩着的那页，
// 这时候 navigate、click 会把 play 的游戏弄没。所以聊天那边要动页面，先新开一页自己的（browser_tabs new），只在那页上动；
// 看、截图哪页都行。
// 判断放在 qq-tool-restrict 的执行期守卫里（DSH 按顺序一个一个执行 MCP 工具，守卫看到的顺序就是执行的顺序）。

export const PLAY_BROWSER_PREFIX = 'mcp__sandbox-browser__';
export const CHAT_BROWSER_PREFIX = 'mcp__sandbox-browser-chat__';

// 只看不动的：哪页都能用（play 正玩着的那页也能看、能截）
export const READ_ONLY_BROWSER_TOOLS = Object.freeze([
  'browser_snapshot', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests',
  'browser_network_request', 'browser_find', 'browser_wait_for'
]);

// 浏览器 3 分钟（--idle-timeout 180000）谁都没用会自己关掉，重开以后聊天那条连接的当前页不知道是哪页，自己开的那页就不算了。
// 只要有一边在用它就开着（2026-12-04 试过：一条连接一直在用，另一条 4 分半没动，它开的页和当前页都还在）。
// 守卫看不到 extras 的 bili_watch 那条连接，算少了只会让她多开一页，不会动到 play 的页。
export const OWN_TAB_IDLE_MS = 170000;

export const SHARED_BROWSER_MSG = Object.freeze({
  newTab: '这台电脑去玩的你也在用，你现在这一页可能是她正开着的，别动它。要开网页、点东西、打字，先 browser_tabs(action: "new") 新开一页你自己的，再在那页上弄；用完 browser_tabs(action: "close") 关掉。只想看看她那页、截给人看，用 browser_snapshot、browser_take_screenshot 或者 qq_send_screenshot 就行。',
  closeAll: '别关整个浏览器，去玩的你也在用。关你自己开的那页：在那页上 browser_tabs(action: "close")，不用填 index。',
  closeOther: '别关不是你开的页，去玩的你也在用这台电脑。关你自己开的那页：在那页上 browser_tabs(action: "close")，不用填 index。'
});

export function sharedBrowserState() {
  // 两个 preset 的守卫行可能各 import 一份模块，状态放在全局，两边看到的是同一份
  const k = Symbol.for('qqbot.sharedBrowser');
  globalThis[k] ??= { chatOwn: null, lastUseAt: 0 };
  return globalThis[k];
}

// 返回拒绝的理由（字符串），放行返回 undefined。放行时顺手改 state（假定这次调用会成功）。
export function sharedBrowserCheck(state, name, args, now = Date.now(), idleMs = OWN_TAB_IDLE_MS) {
  const n = String(name || '');
  let a = args;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = {}; } }
  if (!a || typeof a !== 'object') a = {};
  const isPlay = n.startsWith(PLAY_BROWSER_PREFIX);
  if (!isPlay && !n.startsWith(CHAT_BROWSER_PREFIX)) return undefined;
  if (now - Number(state.lastUseAt || 0) >= idleMs) state.chatOwn = null;
  state.lastUseAt = now;
  if (isPlay) {
    // play 关了标签页或整个浏览器、切到别的页：聊天那边自己开的那页可能没了、或者 play 现在就在那页上，下次要重新开
    const bare = n.slice(PLAY_BROWSER_PREFIX.length);
    if (bare === 'browser_close' || (bare === 'browser_tabs' && (a.action === 'close' || a.action === 'select'))) state.chatOwn = null;
    return undefined;
  }
  const bare = n.slice(CHAT_BROWSER_PREFIX.length);
  const own = state.chatOwn;
  if (bare === 'browser_close') return SHARED_BROWSER_MSG.closeAll;
  if (bare === 'browser_tabs') {
    const action = String(a.action ?? 'list');
    if (action === 'new') { state.chatOwn = { at: now }; return undefined; }
    // 切到别的页（可能是 play 的），当前页就不是自己开的了
    if (action === 'select') { state.chatOwn = null; return undefined; }
    if (action === 'close') {
      if (a.index !== undefined && a.index !== null && String(a.index).trim() !== '') return SHARED_BROWSER_MSG.closeOther;
      if (!own) return SHARED_BROWSER_MSG.closeOther;
      state.chatOwn = null;
      return undefined;
    }
    return undefined;
  }
  if (READ_ONLY_BROWSER_TOOLS.includes(bare)) return undefined;
  if (!own) return SHARED_BROWSER_MSG.newTab;
  return undefined;
}
