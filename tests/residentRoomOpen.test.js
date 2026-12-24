'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 実際の開閉・配置処理を組み合わせ、相談ルームへの遷移順を確かめる。
function mount({ overlay, alreadyOpen }) {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const functions = ['showResidentRoom', 'setInternalBrowserOpen', 'syncInternalBrowserLayout'].map(name => {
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
  const view = { setVisible(value) { calls.push(['visible', value]); }, focus() { roomInput.focus(); } };
  const context = vm.createContext({
    getComputedStyle: () => ({ display: 'flex', position: 'static' }),
    document, window: { VKInternalBrowserLayout: require('../utils/internalBrowserLayout') },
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
    assert.equal(f.context.internalBrowserOpen, false);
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
