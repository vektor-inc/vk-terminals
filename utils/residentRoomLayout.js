'use strict';
// 相談ルーム表示中の列（ペイン・相談ルーム・ブラウザ）の出し分けと幅の割り振り。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKResidentRoomLayout = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const MIN_WIDTHS = { pane: 320, room: 360, browser: 360 };
  const DEFAULT_ROOM_WIDTH = 500;

  const isOpen = (name, { paneOpen, browserOpen }) => name === 'room' || (name === 'pane' ? paneOpen : browserOpen);

  // 開いている列を、後から開いた順に並べる。順番の記録に無い列は末尾に足す。
  function openColumns({ paneOpen = false, browserOpen = false, recency = [], wide = null }) {
    if (wide) return [wide];
    const open = { paneOpen, browserOpen };
    return [...new Set([...recency, 'room', 'pane', 'browser'])].filter(name => isOpen(name, open));
  }

  // 左サイドバーを出したままでは、開いている列が最小幅で並ばないか。
  function shouldFoldSidebar(options) {
    const needed = openColumns(options).reduce((sum, name) => sum + MIN_WIDTHS[name], 0);
    return options.rootWidth - options.sidebarWidth < needed;
  }

  const clamp = (value, min, max) => Math.max(min, Math.min(Math.max(min, max), Math.round(value)));

  /**
   * 出す列と、相談ルーム・ブラウザの幅を返す。ペインは残りの幅を使う。
   * 最小幅で並ばないときは、後から開いた列から順に入る分だけを出す（先頭の1列は必ず出す）。
   */
  function computeRoomColumns({ rootWidth, sidebarWidth = 0, preferredRoomWidth, preferredBrowserWidth, ...state }) {
    const available = Math.max(0, Math.floor(rootWidth - sidebarWidth));
    const order = openColumns(state);
    const shown = [];
    let used = 0;
    for (const name of order) {
      if (shown.length && used + MIN_WIDTHS[name] > available) break;
      shown.push(name);
      used += MIN_WIDTHS[name];
    }
    const visible = { pane: shown.includes('pane'), room: shown.includes('room'), browser: shown.includes('browser') };
    // 広く表示で隠した列は、戻る操作が広く表示のボタンになるため、ここには含めない。
    const hidden = state.wide ? [] : order.filter(name => !shown.includes(name));
    const others = name => shown.filter(item => item !== name).reduce((sum, item) => sum + MIN_WIDTHS[item], 0);

    let browserWidth = 0, browserMax = 0;
    if (visible.browser) {
      if (shown.length === 1) browserWidth = browserMax = available;
      else {
        browserMax = Math.max(MIN_WIDTHS.browser, available - others('browser'));
        const fallback = available * (shown.length === 3 ? 1 / 3 : 0.45);
        browserWidth = clamp(Number.isFinite(preferredBrowserWidth) && preferredBrowserWidth > 0 ? preferredBrowserWidth : fallback, MIN_WIDTHS.browser, browserMax);
      }
    }

    let roomWidth = 0, roomMax = 0;
    if (visible.room) {
      if (!visible.pane) roomWidth = roomMax = Math.max(0, available - browserWidth);
      else {
        roomMax = Math.max(MIN_WIDTHS.room, available - browserWidth - MIN_WIDTHS.pane);
        roomWidth = clamp(Number.isFinite(preferredRoomWidth) && preferredRoomWidth > 0 ? preferredRoomWidth : DEFAULT_ROOM_WIDTH, MIN_WIDTHS.room, roomMax);
      }
    }
    return { visible, hidden, roomWidth, roomMax, browserWidth, browserMax };
  }

  return { computeRoomColumns, shouldFoldSidebar, openColumns, MIN_WIDTHS, DEFAULT_ROOM_WIDTH };
});
