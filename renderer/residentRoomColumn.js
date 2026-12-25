// 相談ルームの列。画面の中身を一度も DOM から外さずに持ち、幅と出し分けを反映する。
(function (root, factory) {
  const api = factory(typeof module === 'object' && module.exports ? require('../utils/residentRoomLayout') : root.VKResidentRoomLayout);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKResidentRoomColumn = api;
})(typeof window !== 'undefined' ? window : globalThis, function (L) {
  'use strict';
  const WIDTH_KEY = 'vk-terminals.residentRoomWidth';
  const RETURN_LABELS = { room: '相談ルームを表示', pane: '作業ペインを表示', browser: 'ブラウザを表示' };

  /**
   * @param {object} deps content は相談ルームの要素、switcher は隠れた列へ戻るボタンの置き場、
   *   onLayout は配置の取り直し、onReturn は戻るボタンで列を出した後の処理。
   */
  function create({ document, content, switcher, storage, onLayout, onReturn = () => {} }) {
    const element = document.createElement('div');
    element.className = 'resident-room-column';
    element.hidden = true;
    const resizer = document.createElement('div');
    resizer.className = 'resident-room-resizer';
    resizer.tabIndex = 0;
    resizer.hidden = true;
    for (const [name, value] of Object.entries({ role: 'separator', 'aria-label': '相談ルームの幅を変更', 'aria-orientation': 'vertical', 'aria-valuemin': L.MIN_WIDTHS.room, 'aria-valuemax': L.DEFAULT_ROOM_WIDTH, 'aria-valuenow': L.DEFAULT_ROOM_WIDTH })) resizer.setAttribute(name, String(value));
    element.append(resizer, content);

    let recency = [], wide = null, width = 0, dragRight = 0, holdsSidebar = false;
    let preferredWidth = NaN;
    try { preferredWidth = Number(storage?.getItem(WIDTH_KEY)); } catch (_) { /* 読めない場合は既定の幅を使う。 */ }
    const save = () => { try { storage?.setItem(WIDTH_KEY, String(preferredWidth)); } catch (_) { /* 保存できない場合はこの起動の間だけ覚える。 */ } };

    // 開いた列を最も新しいものにする。広く表示は解除する。
    function touch(name) {
      recency = [name, ...recency.filter(item => item !== name)];
      wide = null;
      holdsSidebar = false;
    }
    // 利用者の操作ではない表示で使う。順番の記録に無い列は、相談ルームとブラウザの後ろに置いて
    // 見えている列と広く表示を変えず、次の利用者の操作まで左サイドバーも閉じない。記録にあれば何もしない。
    function append(name) {
      if (recency.includes(name)) return;
      recency = [...new Set([...recency, 'room', 'browser', name])];
      holdsSidebar = true;
    }
    function forget(name) {
      if (name === 'pane') holdsSidebar = false;
      recency = recency.filter(item => item !== name);
      if (wide === name) wide = null;
    }
    const returnButtons = new Map();
    function renderSwitcher(names) {
      if (!switcher) return;
      for (const [name, button] of returnButtons) if (!names.includes(name)) { button.remove(); returnButtons.delete(name); }
      for (const name of names) {
        if (returnButtons.has(name)) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'room-layout-switch-button';
        button.dataset.column = name;
        button.textContent = RETURN_LABELS[name];
        button.addEventListener('click', () => { touch(name); onLayout(); onReturn(name); });
        returnButtons.set(name, button);
        switcher.append(button);
      }
      switcher.hidden = !names.length;
    }

    // computeRoomColumns の結果を反映する。null は相談ルームを閉じている状態。
    function apply(layout) {
      const visible = !!layout?.visible.room;
      const appeared = visible && element.hidden;
      element.hidden = !visible;
      const sized = visible && layout.visible.pane;
      width = visible ? layout.roomWidth : 0;
      element.style.flex = sized ? `0 0 ${width}px` : '1 1 0';
      resizer.hidden = !sized;
      if (sized) {
        resizer.setAttribute('aria-valuemax', String(layout.roomMax));
        resizer.setAttribute('aria-valuenow', String(width));
      }
      renderSwitcher(layout?.hidden || []);
      return appeared;
    }

    // ドラッグ中と矢印キーは、割り振りで丸めた後の幅を保存の値にする。
    function resize(next) {
      preferredWidth = next;
      onLayout();
      preferredWidth = width;
    }
    resizer.addEventListener('pointerdown', event => {
      event.preventDefault();
      resizer.setPointerCapture(event.pointerId);
      dragRight = element.getBoundingClientRect().right;
      document.body.classList.add('resizing-resident-room');
    });
    resizer.addEventListener('pointermove', event => {
      if (resizer.hasPointerCapture(event.pointerId)) resize(dragRight - event.clientX);
    });
    function finish(event) {
      if (resizer.hasPointerCapture(event.pointerId)) resizer.releasePointerCapture(event.pointerId);
      if (!document.body.classList.contains('resizing-resident-room')) return;
      document.body.classList.remove('resizing-resident-room');
      save();
      onLayout();
    }
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) resizer.addEventListener(type, finish);
    resizer.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      resize(width + (event.key === 'ArrowLeft' ? 16 : -16));
      save();
    });

    return {
      element, resizer, apply, touch, append, forget,
      releaseSidebar() { holdsSidebar = false; },
      // 自動でしまって出し直すときに、列の順番を控えて戻す。
      snapshot() { return { recency: [...recency], holdsSidebar }; },
      restore(saved) { recency = [...saved.recency]; holdsSidebar = saved.holdsSidebar; },
      get holdsSidebar() { return holdsSidebar; },
      toggleWide(name) { wide = wide === name ? null : name; },
      get wide() { return wide; },
      get recency() { return recency; },
      get preferredWidth() { return preferredWidth; },
    };
  }
  return { create, WIDTH_KEY };
});
