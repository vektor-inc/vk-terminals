'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 実際の開閉・配置処理を組み合わせ、相談ルームへの遷移順を確かめる。
function mount({ overlay, alreadyOpen }) {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const functions = ['showResidentRoom', 'setInternalBrowserOpen', 'syncInternalBrowserLayout', 'syncRoomColumns', 'setRoomBrowserHidden'].map(name => {
    const fn = source.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))?.[0];
    assert.ok(fn, name);
    return fn;
  }).join('\n');
  const frames = [], sent = [], calls = [];
  const classes = new Set(overlay ? ['internal-browser-overlay'] : []);
  const element = { style: {}, dataset: {}, inert: overlay, contains: () => false, getBoundingClientRect: () => ({ width: 300, x: 0, y: 0, height: 500 }) };
  const field = { textContent: '', setAttribute() {} };
  const browser = { ...element, querySelector: selector => selector === '.internal-browser-page' ? null : field, contains: () => false };
  const root = { children: [element, browser], clientWidth: overlay ? 500 : 1200,
    style: { setProperty() {} }, querySelector: () => null,
    classList: { contains: name => classes.has(name), toggle(name, value) { if (value) classes.add(name); else classes.delete(name); } } };
  const document = { activeElement: null, body: { style: { setProperty() {} }, classList: { contains: () => false } }, getElementById: id => id === 'root' ? root : field };
  const origin = { isConnected: true, focus() { document.activeElement = origin; calls.push('old-focus'); } };
  const roomInput = { focus() { assert.equal(element.inert, false, 'フォーカス前に inert が外れる'); document.activeElement = roomInput; } };
  const view = { setVisible(value) { calls.push(['visible', value]); }, focus() { roomInput.focus(); },
    setWide() {}, setShownWorkPane() {}, restorePosition() {} };
  // 列の部品は、開いた順だけを持つ代わりを使う（要素の扱いは residentRoomColumn.test.js）。
  const column = { element: { contains: () => false }, recency: [], wide: null, preferredWidth: 500,
    touch(name) { this.recency = [name, ...this.recency.filter(item => item !== name)]; },
    forget(name) { this.recency = this.recency.filter(item => item !== name); },
    apply() { return false; } };
  const context = vm.createContext({
    getComputedStyle: () => ({ display: 'flex', position: 'static' }),
    document, window: { VKInternalBrowserLayout: require('../utils/internalBrowserLayout'), VKResidentRoomLayout: require('../utils/residentRoomLayout') },
    residentRoomColumn: column, ensureRoomColumn: () => column, roomSidebarPinned: false, roomSidebarFolded: false, roomCallerDecidesFocus: false, roomBrowserHidden: false, roomPaneHidden: false,
    residentSidebar: null, setSidebarOpen() {}, isFocusLost: () => false,
    tree: { order: [] }, residentRoomView: view, paneFocusMode: alreadyOpen ? { resident: true, room: true } : null,
    residentHandoff: { noteDisplayChoice() {} }, terminals: {}, focusedPaneId: null,
    ResidentPaneView: { panesToStash: () => [] }, stashPane() {}, releaseNormalPaneFocusMode() {},
    flushPendingLayoutUpdate() {}, render() { context.syncInternalBrowserLayout(); },
    internalBrowserOpen: true, internalBrowserHasPage: true, internalBrowserSidebar: browser,
    internalBrowserWide: null, internalBrowserOverlayFocusOrigin: origin, internalBrowserHomeRequestGeneration: 0,
    exitInternalBrowserWide() { context.internalBrowserWide = null; },
    setInternalBrowserHomeNotice() {}, syncInternalBrowserEmptyView() {}, syncInternalBrowserWideToggle() {},
    preferredInternalBrowserWidth: 400, displayedInternalBrowserWidth: 0, previousInternalBrowserLayout: null,
    sidebarOpen: false, setupPanel: null, layoutTransition: null,
    gridDims: () => ({ cols: 1 }), getSidebarWidth: () => 240,
    internalBrowserToastReserve: () => 0, fitAll() {}, requestAnimationFrame: fn => frames.push(fn),
    VKIpc: { send: (...args) => sent.push(args) },
  });
  vm.runInContext(functions, context);
  return { context, document, roomInput, element, classes, sent, calls, frames };
}

for (const alreadyOpen of [false, true]) {
  test(`#785 A15: 全面表示を閉じて相談ルームへ移り、遅延したフォーカス復帰を抑える（表示済み=${alreadyOpen}）`, () => {
    const f = mount({ overlay: true, alreadyOpen });
    f.context.showResidentRoom();
    // ブラウザは開いたまま、幅が足りないので隠すだけにする。
    assert.equal(f.context.internalBrowserOpen, true);
    assert.equal(f.context.internalBrowserSidebar.hidden, true);
    assert.equal(f.classes.has('internal-browser-overlay'), false);
    assert.equal(f.element.inert, false);
    assert.deepEqual(f.sent.filter(([name]) => name === 'internal-browser:session-open'), [['internal-browser:session-open', 'hidden']]);
    for (const frame of f.frames) frame();
    assert.equal(f.document.activeElement, f.roomInput);
    assert.equal(f.calls.includes('old-focus'), false);
  });
  test(`#785 A15: 横並びブラウザを開いたまま相談ルームへ移る（表示済み=${alreadyOpen}）`, () => {
    const f = mount({ overlay: false, alreadyOpen });
    f.context.showResidentRoom();
    for (const frame of f.frames) frame();
    assert.equal(f.context.internalBrowserOpen, true);
    assert.equal(f.sent.some(([name]) => name === 'internal-browser:session-open'), false);
    assert.equal(f.document.activeElement, f.roomInput);
  });
}

test('U5: 自動非表示では検索・ホームの作業を保ち、明示終了で片付ける', () => {
  const f = mount({ overlay: true, alreadyOpen: false });
  const state = { open: true, query: '保持する検索' };
  f.context.browserFindStates = new Map([[1, state]]);
  f.context.closeBrowserFind = () => { state.open = false; };
  f.context.internalBrowserHomeRequestGeneration = 9;
  const error = f.context.internalBrowserSidebar.querySelector('.internal-browser-home-error');
  error.textContent = '保持するエラー';
  const notices = [];
  f.context.setInternalBrowserHomeNotice = value => notices.push(value);
  f.context.showResidentRoom();
  assert.equal(state.open, true);
  assert.equal(state.query, '保持する検索');
  assert.equal(f.context.internalBrowserHomeRequestGeneration, 9);
  assert.equal(error.textContent, '保持するエラー');
  assert.deepEqual(notices, []);
  assert.equal(f.context.internalBrowserOpen, true);
  // 非表示中の明示終了も本体へ通知し、保存の中止とリセットを行える。
  f.context.setInternalBrowserOpen(false);
  assert.equal(state.open, false);
  assert.equal(f.context.internalBrowserHomeRequestGeneration, 10);
  assert.equal(error.textContent, '');
  assert.deepEqual(notices, [false]);
  assert.deepEqual(f.sent.filter(([name]) => name === 'internal-browser:session-open'), [
    ['internal-browser:session-open', 'hidden'], ['internal-browser:session-open', false],
  ]);
});

test('U5: セッション IPC は送信元と真偽値・hidden だけを受け付ける', () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const handler = source.split('\n').find(line => line.startsWith("ipcMain.on('internal-browser:session-open'"));
  let receive;
  const calls = [];
  vm.runInNewContext(handler, {
    ipcMain: { on(_name, callback) { receive = callback; } },
    isInternalBrowserSender: event => event.allowed === true,
    internalBrowser: { setSessionOpen(value) { calls.push(value); } },
  });
  for (const allowed of [false, true]) {
    for (const value of [true, false, 'hidden', 'false', '', null, undefined, 0, 1, {}, { open: false }]) receive({ allowed }, value);
  }
  assert.deepEqual(calls, [true, false, 'hidden']);
});

// #787: 本番の入口と「しまう」の配線を使い、通知が古いカードを戻し先にしないことを確かめる。
for (const entry of ['card', 'notification', 'row']) {
  test(`#787 相談ルームをしまうと今回の入口に応じてフォーカスを戻す（${entry}）`, t => {
    const { window } = new (require('jsdom').JSDOM)();
    t.after(() => window.close());
    const { document } = window;
    const makeButton = () => { const button = document.createElement('button'); document.body.append(button); return button; };
    const card = makeButton(), row = makeButton(), menu = makeButton(), elsewhere = makeButton(), hide = makeButton();
    const input = document.createElement('textarea'); document.body.append(input);
    let roomOptions, sidebarOptions;
    const handlers = new Map(), requests = [], callersAtOpen = [], focusedCards = [];
    const context = vm.createContext({
      document, escapeLayers: {}, focusTraps: {}, residentRoomCaller: null, residentRoomView: null, residentSidebar: null, sidebarOpen: true,
      VKIpc: { on: (channel, handler) => handlers.set(channel, handler) }, localStorage: {},
      VKResidentRoomView: { create(options) {
        roomOptions = options; hide.addEventListener('click', options.onHide);
        return { openAgent() {}, openMessage: request => requests.push(request), focusRow() { row.focus(); return true; } };
      } },
      createResidentSidebar(options) {
        sidebarOptions = options;
        return { load() {}, section: document.createElement('section'), focusCard(id) { focusedCards.push(id); card.focus(); return true; } };
      },
      showResidentRoom() { callersAtOpen.push(context.residentRoomCaller); input.focus(); },
      hideResidentPane() {}, residentPaneSnapshot() {}, focusPane() {}, openResidentStopConfirmDialog() {},
      createSidebarSectionHeader() {}, BACKGROUND_WORK_REASON: '', handleResidentAgentState() {}, refreshResidentPaneNames() {},
    });
    menu.id = 'menu-btn';
    const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
    const factory = source.match(/function createResidentAgentsGroup\([^]*?\n\}/)?.[0];
    assert.ok(factory); vm.runInContext(factory, context); context.createResidentAgentsGroup();
    assert.equal(roomOptions.escapeLayers, context.escapeLayers);
    assert.equal(roomOptions.focusTraps, context.focusTraps);

    // カードから開いた履歴を残して別の場所へ移り、今回の入口から開く。
    sidebarOptions.openRoom({ id: 'a' }); elsewhere.focus();
    const request = { threadId: 'thread', messageId: 'message' };
    if (entry === 'notification') handlers.get('resident-room:open-message')(request);
    if (entry === 'row') roomOptions.onOpen();
    assert.equal(document.activeElement, entry === 'card' ? elsewhere : input);
    hide.click();
    assert.equal(document.activeElement, entry === 'card' ? card : row);
    assert.deepEqual(focusedCards, entry === 'card' ? ['a'] : []);
    assert.equal(callersAtOpen.at(-1), entry === 'card' ? 'a' : null);
    assert.deepEqual(requests, entry === 'notification' ? [request] : []);
  });
}
