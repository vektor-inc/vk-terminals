'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const ResidentHandoff = require('../renderer/residentHandoff');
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
    roomCallerDecidesFocus: false,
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

const app = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
const appFunction = name => {
  const found = app.match(new RegExp(`\\nfunction ${name}\\([^]*?\\n\\}`))?.[0];
  assert.ok(found, name);
  return found;
};

// 相談ルームの列の表示を、app.js の関数と実際の列で動かす。
function room(t, options) {
  const { sidebarWidth = 280, browserOpen = false } = options;
  const { window } = new JSDOM('<div id="root" class="sidebar-open"><nav id="sidebar"></nav></div><div id="switch" hidden></div>');
  t.after(() => window.close());
  const { document } = window;
  const root = document.getElementById('root');
  Object.defineProperty(root, 'clientWidth', { get: () => options.rootWidth });
  document.getElementById('sidebar').getBoundingClientRect = () => ({ width: sidebarWidth });
  const noop = () => {};
  const context = vm.createContext({
    window: { VKResidentRoomLayout: L }, document,
    paneFocusMode: { resident: true, room: true, selectedId: null }, terminals: { p: { resident: true } },
    tree: { order: [], stashOrder: [] }, focusedPaneId: null, internalBrowserOpen: browserOpen,
    internalBrowserSidebar: document.createElement('aside'), preferredInternalBrowserWidth: 0,
    roomPaneHidden: false, roomSidebarPinned: false, roomSidebarFolded: false, sidebarOpen: true,
    roomCallerDecidesFocus: false,
    getSidebarWidth: () => sidebarWidth, setRoomBrowserHidden: noop, residentSidebar: null,
    residentHandoff: { noteDisplayChoice: noop }, flushPendingLayoutUpdate: noop, resetGridSizing: noop,
    captureRenderFocus: () => null, restoreRenderFocus: noop, requestAnimationFrame: noop,
    residentRoomView: { restorePosition: noop, setShownWorkPane: noop, setWide: noop },
  });
  const column = C.create({ document, content: document.createElement('section'), switcher: document.getElementById('switch'), onLayout: () => context.render() });
  context.residentRoomColumn = column;
  context.setSidebarOpen = open => { context.sidebarOpen = open; root.classList.toggle('sidebar-open', open); };
  let shown;
  const apply = column.apply;
  column.apply = layout => { shown = layout; return apply(layout); };
  context.render = () => { while (context.syncRoomColumns(root) === 'relayout'); };
  // フォーカスは端末の ID で表し、描画の後の処理は flush() でまとめて実行する。
  const frames = [], focused = [], conversation = [];
  let typingIn = null;
  Object.assign(context, {
    ResidentHandoff, residentHandoff: ResidentHandoff.create(), ResidentPaneView: require('../renderer/residentPaneView'),
    residentRecoveryTyping: new Map(), paneWatchOwners: new Map(), internalBrowserWide: false,
    refreshPaneWatchBadges: noop, refreshResidentHandoffView: noop, fitAll: noop, disposePaneTerminal: id => delete context.terminals[id],
    ensureResidentDock: () => document.createElement('div'), terminalPaneIdOfFocus: () => typingIn,
    isResidentShown: id => context.paneFocusMode.selectedId === id, isFocusLost: () => false, focusAfterResidentHidden: noop,
    requestAnimationFrame: run => frames.push(run), focusPane: id => focused.push([id, context.roomPaneHidden]),
  });
  context.residentRoomView.focus = () => conversation.push('room');
  context.terminals.p.termId = 1;
  context.residentSidebar = { agentIdForTermId: () => 'a1', isStopping: () => false, sync: noop };
  vm.runInContext(['syncRoomColumns', 'removeRoomPane', 'showRoomPane', 'releaseRoomPane', 'showResidentPane', 'hideResidentPane',
    'closeResidentPane', 'findResidentPaneIdByTermId', 'handleResidentAgentState', 'showRecoveredResidentPane'].map(appFunction).join('\n'), context);
  column.touch('room');
  context.render();
  const flush = () => { while (frames.length) frames.shift()(); };
  return {
    context, column, focused, flush,
    type: id => { typingIn = id; },
    exit: () => { context.closeResidentPane('p'); typingIn = null; flush(); },
    restart() {
      context.terminals.q = { resident: true, termId: 2 };
      context.handleResidentAgentState({ id: 'a1', previous: { status: 'starting' }, next: { status: 'running', termId: 2 } });
      flush();
    },
    recover: () => context.showResidentPane('p', { focus: false, preserveSidebar: true }),
    choose: () => context.showResidentPane('p'),
    state: () => ({ sidebar: context.sidebarOpen, ...shown.visible }),
  };
}

for (const [name, options, prepare] of [
  ['左サイドバーを出したままでは並ばない幅のとき', { rootWidth: 900 }, () => {}],
  ['相談ルームだけが入る幅のとき', { rootWidth: 700 }, () => {}],
  ['順番の記録に無いブラウザが出ているとき', { rootWidth: 1100, browserOpen: true }, () => {}],
  ['相談ルームを広く表示しているとき', { rootWidth: 1600 }, f => { f.column.toggleWide('room'); f.context.render(); }],
]) {
  test(`816: 自動の復旧は、${name}も左サイドバーと見えている列を変えない`, t => {
    const f = room(t, options);
    prepare(f);
    const before = f.state(), wide = f.column.wide;
    f.recover();
    f.context.render();
    assert.deepEqual(f.state(), { ...before, pane: false });
    assert.equal(f.column.wide, wide);
    assert.equal(f.context.roomPaneHidden, true);
  });
}

test('816: 幅のために左サイドバーを閉じるとき、フォーカス先を呼び出し元が決める場合だけメニューボタンを経由させない', t => {
  const decided = options => {
    const f = room(t, { rootWidth: 900 }), seen = [];
    const close = f.context.setSidebarOpen;
    f.context.setSidebarOpen = (open, value) => { if (!open) seen.push(value.focusDecidedByCaller); close(open); };
    options(f);
    return seen;
  };
  // 利用者がペインを選んだ場合は、この後で端末の入力欄へ移す。
  assert.deepEqual(decided(f => f.choose()), [true]);
  // 窓の幅が変わった場合は、移す先を決める呼び出し元がない。
  assert.deepEqual(decided(f => { f.column.touch('pane'); f.context.paneFocusMode.selectedId = 'p'; f.context.render(); }), [false]);
});

test('816: 自動の復旧で隠れたままのペインは、利用者が選ぶと左サイドバーを閉じて前に出る', t => {
  const f = room(t, { rootWidth: 900 });
  f.recover();
  assert.deepEqual(f.state(), { sidebar: true, pane: false, room: true, browser: false });
  f.choose();
  assert.deepEqual(f.state(), { sidebar: false, pane: true, room: true, browser: false });
});

test('816: 自動の復旧の後に利用者が列を開くか窓の幅を変えると、左サイドバーの自動の開閉が戻る', t => {
  const f = room(t, { rootWidth: 900 });
  f.recover();
  assert.equal(f.column.holdsSidebar, true);
  f.column.touch('room');
  assert.equal(f.column.holdsSidebar, false);
  const g = room(t, { rootWidth: 900 });
  g.recover();
  const resize = app.match(/^window\.addEventListener\('resize', \(\) => \{ roomSidebarPinned.*$/m)[0];
  let listener;
  vm.runInNewContext(resize, { window: { addEventListener: (_, fn) => { listener = fn; } }, residentRoomColumn: g.column, roomSidebarPinned: false });
  listener();
  g.context.render();
  assert.equal(g.context.sidebarOpen, false);
});

test('816: 常駐ペインの列が隠れている間は、カードの「ペインを表示」で列を出し、出ている間はフォーカスだけを移す', async t => {
  const { window } = new JSDOM();
  t.after(() => window.close());
  const { document } = window;
  const source = app.match(/^ +getShownPaneId: (.*),$/m)[1];
  const context = vm.createContext({ paneFocusMode: { resident: true, room: true, selectedId: 'p' }, roomPaneHidden: true });
  const calls = [];
  const sidebar = require('../renderer/residentSidebar').createResidentSidebar({
    document,
    ipc: { invoke: async c => c.endsWith(':read') ? { agents: [{ id: 'one', name: 'ハル' }] }
      : c.endsWith(':availability') ? { supported: true } : [{ id: 'one', status: 'running', termId: 2 }] },
    getPane: () => ({ paneId: 'p', label: '' }), getShownPaneId: vm.runInContext(source, context),
    showPane: id => calls.push(['show', id]), focusPane: id => calls.push(['focus', id]),
    createHeader: () => ({ header: document.createElement('div') }),
  });
  document.body.append(sidebar.section);
  await sidebar.load();
  const card = () => document.querySelector('.resident-card-pane');
  card().click();
  assert.equal(card().getAttribute('aria-current'), null);
  context.roomPaneHidden = false;
  sidebar.render();
  card().click();
  assert.equal(card().getAttribute('aria-current'), 'true');
  assert.deepEqual(calls, [['show', 'p'], ['focus', 'p']]);
});

test('816: 左サイドバーを閉じるときのフォーカスは、隠れている常駐ペインへ移さない', t => {
  const { window } = new JSDOM('<button id="menu-btn"></button><nav><button></button></nav>');
  t.after(() => window.close());
  const { document } = window;
  const focused = [];
  const context = vm.createContext({
    document, sidebarOpen: false, sidebarFocusDecidedByCaller: false, sidebarFocusSettledOnClose: false,
    sidebarToggledByUser: true, paneFocusMode: { resident: true, room: true, selectedId: 'p' },
    roomPaneHidden: true, terminals: { p: {} }, focusPane: id => focused.push(id),
  });
  vm.runInContext(appFunction('syncSidebarInert'), context);
  const aside = document.querySelector('nav');
  aside.querySelector('button').focus();
  context.syncSidebarInert(aside, false);
  assert.deepEqual(focused, []);
  assert.equal(document.activeElement.id, 'menu-btn');
});

for (const rootWidth of [600, 850, 900, 1600]) for (const typing of [false, true]) {
  test(`816: 幅${rootWidth}pxで見えていた常駐ペインは、${typing ? '入力中でも' : ''}自動の復旧で終了前と同じ列と左サイドバーに戻る`, t => {
    const f = room(t, { rootWidth });
    f.choose(); f.flush();
    const before = f.state(), recency = [...f.column.recency];
    assert.equal(before.pane, true);
    f.focused.length = 0;
    if (typing) f.type('p');
    f.exit();
    f.restart();
    assert.deepEqual(f.state(), before);
    assert.deepEqual(f.column.recency, recency);
    assert.deepEqual(f.focused, typing ? [['q', false]] : []);
  });
}

test('816: 終了前から隠れていた常駐ペインは、自動の復旧でも隠したままにする', t => {
  const f = room(t, { rootWidth: 850 });
  f.choose(); f.column.toggleWide('room'); f.context.render(); f.flush();
  const before = f.state();
  f.focused.length = 0;
  f.exit(); f.restart();
  assert.deepEqual(f.state(), before);
  assert.equal(f.column.wide, 'room');
  assert.deepEqual(f.focused, []);
});

test('816: 利用者が開いて残した左サイドバーは、自動の復旧で閉じない', t => {
  const f = room(t, { rootWidth: 900 });
  f.choose(); f.flush();
  f.context.roomSidebarPinned = true;
  f.context.setSidebarOpen(true); f.context.render();
  const before = f.state();
  assert.equal(before.sidebar, true);
  f.exit(); f.restart();
  assert.deepEqual(f.state(), before);
  assert.equal(f.context.roomSidebarPinned, true);
});

test('816: 入力中に終了し、復旧までに幅が狭くなったら、非表示のターミナルではなく列を出すボタンへ移す', t => {
  const options = { rootWidth: 1600 };
  const f = room(t, options);
  f.choose(); f.column.touch('room'); f.context.render(); f.flush();
  f.focused.length = 0;
  f.type('p'); f.exit();
  options.rootWidth = 600;
  f.restart();
  assert.deepEqual(f.focused, []);
  assert.equal(f.context.document.activeElement.dataset.column, 'pane');
});

test('816: 復旧の待ちが取り消し・期限切れになると、控えた列の順番も残らない', () => {
  const handoff = ResidentHandoff.create();
  handoff.arm('a1', 0, { recency: ['pane'] });
  handoff.noteDisplayChoice();
  assert.equal(handoff.carried('a1'), null);
  handoff.arm('a1', 0, { recency: ['pane'] });
  handoff.take({ id: 'a1', next: { status: 'running', termId: 2 }, now: ResidentHandoff.WAIT_MS + 1, canShow: true });
  assert.equal(handoff.carried('a1'), null);
});

// 会話の横の作業ペインの終了を、app.js の closePane と実際のフォーカスで動かす。
function closing(t, { others = ['other'] } = {}) {
  const { window } = new JSDOM('<textarea id="draft"></textarea><div class="pane" data-id="w"><div class="term-container"><textarea></textarea></div><button></button></div>');
  t.after(() => window.close());
  const { document } = window;
  const noop = () => {};
  const pane = document.querySelector('.pane');
  const context = vm.createContext({
    document, terminals: Object.fromEntries(['w', ...others].map(id => [id, {}])),
    tree: { order: ['w'], stashOrder: [...others] }, focusedPaneId: 'w', internalBrowserWide: null,
    paneFocusMode: { resident: true, room: true, selectedId: 'w', stashedIds: [], originalOrder: [] },
    ResidentPaneView: require('../renderer/residentPaneView'), residentHandoff: { noteDisplayChoice: noop }, residentRoomColumn: null,
    residentRoomView: { focus: () => document.getElementById('draft').focus() },
    paneExists: id => id in context.terminals, isCloseLocked: () => false, forgetWidePane: noop,
    flushPendingLayoutUpdate: noop, resetGridSizing: noop, requestAnimationFrame: noop, fitAll: noop,
    disposePaneTerminal: id => delete context.terminals[id], restoreRenderFocus: noop, restoreFocusAfterRender: noop,
    captureRenderFocus: () => (document.activeElement === document.body ? null : {}),
    render: () => { if (!context.tree.order.includes('w')) pane.remove(); },
  });
  for (const name of ['isFocusLost']) vm.runInContext(app.match(new RegExp(`^const ${name} = .*`, 'm'))[0].replace('const ', 'var '), context);
  vm.runInContext(['terminalPaneIdOfFocus', 'removeRoomPane', 'releaseRoomPane', 'closePane'].map(appFunction).join('\n'), context);
  return { context, document, pane };
}

for (const [name, others] of [['ほかのペインがあるとき', ['other']], ['最後のペインのとき', []]]) {
  test(`816: 入力中の作業ペインが終了しても、相談ルームの入力欄へ移さない（${name}）`, t => {
    const f = closing(t, { others });
    f.pane.querySelector('.term-container textarea').focus();
    f.context.closePane('w', { force: true });
    assert.equal(f.document.activeElement, f.document.body);
  });

  test(`816: ターミナル以外にいるときに作業ペインを閉じると、会話へ戻す（${name}）`, t => {
    const f = closing(t, { others });
    f.pane.querySelector('button').focus();
    f.context.closePane('w', { force: true });
    assert.equal(f.document.activeElement.id, 'draft');
  });
}

test('816: 相談の切り替わりで自動的にしまうペインで入力中なら、相談ルームの入力欄へ移さない', t => {
  const f = closing(t);
  f.pane.querySelector('.term-container textarea').focus();
  f.context.releaseRoomPane({ focus: 'none' });
  assert.equal(f.document.activeElement, f.document.body);
});
