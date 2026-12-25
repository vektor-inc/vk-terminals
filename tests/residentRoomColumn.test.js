'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const L = require('../utils/residentRoomLayout');
const C = require('../renderer/residentRoomColumn');

function setup(t, saved) {
  const { window } = new JSDOM('<div id="switch" hidden></div>');
  t.after(() => window.close());
  const { document } = window;
  const store = new Map(saved ? [[C.WIDTH_KEY, saved]] : []);
  const content = document.createElement('section');
  const switcher = document.getElementById('switch');
  let column;
  const state = { rootWidth: 1200, paneOpen: true, browserOpen: false };
  const layout = () => column.apply(L.computeRoomColumns({ ...state, recency: column.recency, wide: column.wide, preferredRoomWidth: column.preferredWidth }));
  column = C.create({ document, content, switcher, onLayout: layout,
    storage: { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) } });
  column.touch('room'); column.touch('pane');
  document.body.append(column.element);
  const key = name => column.resizer.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  return { window, document, store, content, switcher, column, state, layout, key };
}

test('保存した幅で開き、左右キーで16pxずつ変えて保存する', t => {
  const f = setup(t, '420'); f.layout();
  assert.equal(f.column.element.style.flex, '0 0 420px');
  assert.equal(f.column.resizer.getAttribute('role'), 'separator');
  assert.equal(f.column.resizer.getAttribute('aria-valuenow'), '420');
  f.key('ArrowLeft');
  assert.equal(f.store.get(C.WIDTH_KEY), '436');
  f.key('ArrowRight'); f.key('ArrowRight');
  assert.equal(f.store.get(C.WIDTH_KEY), '404');
});

test('最小幅より狭くは保存しない', t => {
  const f = setup(t, '360'); f.layout(); f.key('ArrowRight');
  assert.equal(f.store.get(C.WIDTH_KEY), '360');
});

test('幅が足りず隠れた列は戻るボタンで出し、幅が広がると元の並びに戻す', t => {
  const f = setup(t); f.state.rootWidth = 600; f.layout();
  assert.equal(f.column.element.hidden, true);
  assert.equal(f.switcher.hidden, false);
  assert.equal(f.switcher.textContent, '相談ルームを表示');
  f.switcher.querySelector('button').click();
  assert.equal(f.column.element.hidden, false);
  assert.equal(f.switcher.textContent, '作業ペインを表示');
  f.state.rootWidth = 1200; f.layout();
  assert.equal(f.switcher.hidden, true);
  assert.equal(f.column.element.style.flex, '0 0 500px');
});

test('列を隠して出し直しても、入力欄と書きかけの文字は同じ要素に残る', t => {
  const f = setup(t);
  const input = f.document.createElement('textarea'); f.content.append(input); input.value = '書きかけ';
  f.layout(); f.column.toggleWide('room'); f.layout(); f.column.apply(null); f.layout();
  assert.equal(f.column.element.querySelector('textarea'), input);
  assert.equal(input.value, '書きかけ');
});

test('描き直しは相談ルームの列を DOM から外さず、フォーカス中の入力欄を保つ', t => {
  const f = setup(t);
  const { document, window } = f;
  const root = document.createElement('div'); root.id = 'root'; document.body.append(root);
  const sidebar = document.createElement('nav'), browser = document.createElement('aside');
  const input = document.createElement('textarea'); f.content.append(input);
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const render = source.match(/\nfunction render\(\) \{[^]*?\n\}/)?.[0];
  assert.ok(render);
  const noop = () => {};
  const context = vm.createContext({
    document, sidebarOpen: false, tree: { order: [] }, paneFocusMode: { resident: true, room: true }, setupPanel: null,
    internalBrowserSidebar: browser, terminals: {}, residentSidebar: null, residentHandoffBands: new Map(),
    ensureSidebar: () => sidebar, ensureRoomColumn: () => f.column,
    renderGrid: () => Object.assign(document.createElement('div'), { className: 'grid' }),
    schedulePaneLayoutSave: noop, hideTermLinkTooltip: noop, ensureAddonWidgetView: noop, syncInternalBrowserLayout: noop,
    renderPaneStash: noop, setSidebarWidth: noop, getSidebarWidth: () => 280, getAllLeafIds: () => [],
    attachHiddenResidents: noop, observePanes: noop,
  });
  vm.runInContext(render, context);
  context.render();
  f.column.element.hidden = false;
  input.value = 'へんかんちゅう'; input.focus();
  const removed = [];
  const observer = new window.MutationObserver(noop);
  observer.observe(root, { childList: true });
  context.render();
  // ペインを開くと間のグリッドだけが入れ替わる。
  context.tree.order = ['p1'];
  context.render();
  for (const record of observer.takeRecords()) removed.push(...record.removedNodes);
  observer.disconnect();
  assert.equal(removed.includes(f.column.element), false);
  assert.equal(f.column.element.querySelector('textarea'), input);
  assert.equal(document.activeElement, input);
  assert.equal(input.value, 'へんかんちゅう');
  assert.deepEqual([...root.children], [sidebar, root.querySelector('.grid'), f.column.element, browser]);
});

test('会話を広く表示は、隠れるものが画面に無ければ無効にし、戻る操作を残す', t => {
  const f = setup(t);
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const sync = source.match(/\nfunction syncRoomColumns\(root\) \{[^]*?\n\}/)?.[0];
  assert.ok(sync);
  const root = f.document.createElement('div');
  let rootWidth = 1200, button;
  Object.defineProperty(root, 'clientWidth', { get: () => rootWidth });
  const noop = () => {};
  const context = vm.createContext({
    window: { VKResidentRoomLayout: L }, document: f.document, residentRoomColumn: f.column,
    paneFocusMode: { room: true, selectedId: 'p' }, terminals: { p: {} }, internalBrowserOpen: false,
    internalBrowserSidebar: f.document.createElement('aside'), preferredInternalBrowserWidth: 0,
    roomPaneHidden: false, roomSidebarPinned: false, roomSidebarFolded: false, sidebarOpen: false,
    getSidebarWidth: () => 0, setRoomBrowserHidden: noop, residentSidebar: null, requestAnimationFrame: noop,
    residentRoomView: { restorePosition: noop, setShownWorkPane: noop, setWide: value => { button = value; } },
  });
  vm.runInContext(sync, context);
  const apply = () => context.syncRoomColumns(root);
  const state = () => [button.wide, button.disabled];
  apply();
  assert.deepEqual(state(), [false, false]);
  // 作業ペインが幅不足で隠れ、相談ルームだけが出ている。
  rootWidth = 600; f.column.touch('room'); apply();
  assert.deepEqual(state(), [false, true]);
  assert.equal(f.switcher.textContent, '作業ペインを表示');
  // 広く表示にしたまま狭くなっても、元に戻せて、戻すと隠れた列へのボタンが出る。
  rootWidth = 1200; apply(); f.column.toggleWide('room'); apply();
  rootWidth = 600; apply();
  assert.deepEqual(state(), [true, false]);
  f.column.toggleWide('room'); apply();
  assert.equal(f.switcher.hidden, false);
  assert.equal(f.switcher.textContent, '作業ペインを表示');
});
