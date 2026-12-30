'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { TmuxHolder } = require('../utils/paneHolder');
const { createResidentPaneStop } = require('../utils/residentPaneStop');
const { createResidentPaneHandover } = require('../utils/residentPaneHandover');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
const block = (source, marker) => source.slice(source.indexOf(marker), source.indexOf('\n}\n', source.indexOf(marker)) + 2);
// 引き渡しを受ける画面側の定数と関数。
const adoption = () => block(renderer, 'function demotedPaneMessage') + '\n'
  + renderer.slice(renderer.indexOf('// 終了を確認できないペインの案内を出すトーストの鍵'), renderer.indexOf('// 常駐ペインを閉じる（プロセスの終了・停止・削除）'));
// 端末の配置と片付けは実物を使い、描画・フォーカス・本体との通信だけを差し替える。
function screen(overrides = {}) {
  const sent = []; const toasts = []; const disposed = [];
  const context = { initialRenderDone: true, residentRoomColumn: null, sidebarOpen: true, roomSidebarFolded: false, residentHandoff: require('../renderer/residentHandoff').create(), terminals: {}, tree: { order: [], stashOrder: [] }, paneFocusMode: null, internalBrowserWide: null,
    focusedPaneId: null, workPaneCompositionActive: false, residentSidebar: null, console: { warn() {} },
    document: { querySelector: () => null, activeElement: null, body: null },
    VKIpc: { invoke: async (_channel, id) => ({ id, cwd: '/tmp' }), send: (...args) => sent.push(args) },
    newId: (() => { let n = 8; return () => `pane-${++n}`; })(),
    createTerminal: async (paneId, _cwd, _options, result) => { context.terminals[paneId] = { termId: result.id, resident: false, term: { cols: 80, rows: 24, dispose() { disposed.push(paneId); } } }; },
    resetGridSizing() {}, updatePaneCloseLock() {}, render() {}, fitAll() {}, schedulePaneLayoutSave() {}, flushPendingLayoutUpdate() {},
    terminalPaneIdOfFocus: () => null, captureRenderFocus: () => null, restoreRenderFocus() {}, isFocusLost: () => false, isResidentShown: () => false,
    clearRunningIdleTimer() {}, clearWaitingCheckTimer() {}, hideTermLinkTooltip() {}, clearTimeout,
    requestAnimationFrame: callback => callback(), showGenericToast: (...args) => toasts.push(args), ...overrides };
  vm.runInNewContext(adoption() + '\n' + block(renderer, 'function placeNewPane') + '\n' + block(renderer, 'function disposePaneTerminal'), context);
  return { context, sent, toasts, disposed };
}

function fixture({ getPty = () => undefined, hasPane = async () => true } = {}) {
  const ledger = createResidentPaneStop(); const calls = [];
  const handover = createResidentPaneHandover({ getPty, ledger,
    reattach: async id => calls.push(['reattach', id]), announce: (ids, cause) => calls.push(['announce', ids, cause]), notifyUnconfirmed: count => calls.push(['unconfirmed', count]) });
  const hold = id => { const pane = { isTmuxPane: true, holder: { hasPane: (...args) => hasPane(...args) } }; ledger.track(id, pane); return pane; };
  return { ledger, handover, hold, calls };
}

test('一覧から外れたペインは、同じペインを登録し直してから知らせ、画面の応答まで控えと引き渡し待ちを保つ', async () => {
  const f = fixture();
  f.hold('7');
  await f.handover.handOver(['7'], 'cleanup');
  assert.deepEqual(f.calls, [['reattach', '7'], ['announce', ['7'], 'cleanup']]);
  assert.equal(f.ledger.tracks('7'), true);
  f.handover.acknowledge('7');
  assert.equal(f.ledger.tracks('7'), false);
  await f.handover.settle();
  assert.equal(f.calls.length, 2);
});

test('照会できない間は、確かめられていない数の変化だけを知らせて残し、通ったら数を戻してから引き渡す', async t => {
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  let down = true;
  const f = fixture({ hasPane: async () => { if (down) throw new Error('no answer'); return true; } });
  f.hold('7');
  await f.handover.handOver(['7']);
  await f.handover.settle();
  assert.deepEqual(f.calls, [['unconfirmed', 1]]);
  assert.equal(f.ledger.tracks('7'), true);
  down = false;
  await f.handover.settle();
  assert.deepEqual(f.calls.slice(1), [['reattach', '7'], ['unconfirmed', 0], ['announce', ['7'], undefined]]);
});

test('確かめられていなかったペインが消えていたら、数を戻して控えを外す', async t => {
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  let answer = null;
  const f = fixture({ hasPane: async () => { if (answer === null) throw new Error('no answer'); return answer; } });
  f.hold('7');
  await f.handover.handOver(['7']);
  answer = false;
  await f.handover.settle();
  assert.deepEqual(f.calls, [['unconfirmed', 1], ['unconfirmed', 0]]);
  assert.equal(f.ledger.tracks('7'), false);
});

test('画面の応答が無いペインは渡し直し、一覧にあるペインは登録し直さない', async () => {
  const f = fixture({ getPty: id => (id === '1' ? {} : undefined), hasPane: async () => false });
  f.hold('1'); f.hold('2');
  await f.handover.handOver(['1', '2']);
  await f.handover.settle();
  assert.deepEqual(f.calls, [['announce', ['1'], undefined], ['announce', ['1'], undefined]]);
  assert.equal(f.ledger.tracks('2'), false);
  f.handover.acknowledge('1');
  await f.handover.settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.ledger.tracks('1'), false);
});

test('常駐ペインの片付けに失敗したら通常のペインとして引き渡し、アプリの終了で打ち切ったときは引き渡さない', async () => {
  for (const aborted of [false, true]) {
    const handed = [];
    const context = { console: { warn() {} }, killPane() {},
      residentPaneStop: { tracks: () => true, stop: async () => { throw Object.assign(new Error('unknown'), { residentStopAborted: aborted }); } },
      residentPaneHandover: { handOver: async (ids, cause) => handed.push([ids, cause]) } };
    vm.runInNewContext(block(main, 'async function discardResidentPane'), context);
    await context.discardResidentPane('7');
    assert.equal(JSON.stringify(handed), JSON.stringify(aborted ? [] : [[['7'], 'cleanup']]));
  }
});

test('画面に端末の無いペインは端末を作ってつなぎ、作成の失敗では定義の削除と別の案内を出す', async () => {
  for (const [cause, expected] of [['cleanup', /作れず、片付けも確認できませんでした/], [undefined, /定義を削除した/]]) {
    const f = screen();
    await f.context.demoteResidentPanes(['7'], cause);
    await f.context.demoteResidentPanes(['7'], cause); // 端末があれば作り直さない
    assert.equal(Object.keys(f.context.terminals).length, 1);
    // 端末を作って描いたあとと、描き終えた端末への渡し直しで、受け取りを応答する。
    assert.equal(JSON.stringify(f.sent), JSON.stringify([['resident-agents:demoted-ack', '7'], ['terminal:adopt-ready', { id: '7', cols: 80, rows: 24 }], ['resident-agents:demoted-ack', '7']]));
    assert.equal(f.toasts.length, 1);
    assert.match(f.toasts[0][0], expected);
  }
});

// 引き渡しの各段階。fail はその段階で失敗させる。
const STAGES = {
  '端末の作成': (context, fail) => { const create = context.createTerminal; context.createTerminal = async (...args) => { await create(...args); if (fail()) throw new Error('create'); }; },
  '配置': (context, fail) => { const place = context.placeNewPane; context.placeNewPane = id => { place(id); if (fail()) throw new Error('place'); }; },
  '閉じる保護の反映': (context, fail) => { context.updatePaneCloseLock = () => { if (fail()) throw new Error('lock'); }; },
  '描画': (context, fail) => { context.render = () => { if (fail()) throw new Error('render'); }; },
};
const layoutOf = context => JSON.stringify([context.tree.order, context.tree.stashOrder, context.paneFocusMode?.stashedIds, context.internalBrowserWide?.stashedIds]);
const VIEWS = {
  'グリッド': () => ({}),
  '常駐の表示中': () => ({ paneFocusMode: { resident: true, stashedIds: [] } }),
  '内蔵ブラウザを広げた表示': () => ({ internalBrowserWide: { stashedIds: [] } }),
};
for (const existing of [true, false]) {
  for (const [stage, inject] of Object.entries(STAGES)) {
    if (existing && stage === '端末の作成') continue;
    for (const [view, state] of Object.entries(VIEWS)) {
      test(`${existing ? '端末のある' : '端末を作る'}ペインの引き渡しは、${view}で${stage}が失敗したら元へ戻して応答せず、次の引き渡しでやり直す`, async () => {
        const f = screen(state());
        if (existing) f.context.terminals['pane-1'] = { termId: '7', resident: true, term: { cols: 80, rows: 24, dispose() {} } };
        let failing = true;
        inject(f.context, () => { const now = failing; failing = false; return now; });
        const before = layoutOf(f.context);
        await f.context.demoteResidentPanes(['7']);
        assert.deepEqual(f.sent, []);
        assert.deepEqual(f.toasts, []);
        assert.equal(layoutOf(f.context), before);
        assert.equal(JSON.stringify(Object.values(f.context.terminals).map(t => t.resident)), existing ? '[true]' : '[]');
        await f.context.demoteResidentPanes(['7']);
        assert.equal(JSON.stringify(f.sent[0]), JSON.stringify(['resident-agents:demoted-ack', '7']));
        assert.equal(f.toasts.length, 1);
      });
    }
  }
}

// 常駐を表示中の画面。しまう処理と格納の戻しは実物を使う。
function shownScreen({ existing }) {
  const f = screen({ ResidentPaneView: require('../renderer/residentPaneView'), orderBeforeFocusMode: require('../renderer/paneFocusMode').orderBeforeFocusMode,
    captureRenderFocus: () => null, restoreRenderFocus() {}, focusAfterResidentHidden() {} });
  const context = f.context;
  vm.runInNewContext(['function hideResidentPane', 'function unstashPane', 'function isResidentShown', 'function resetGridSizing']
    .map(marker => block(renderer, marker)).join('\n'), context);
  const term = { cols: 80, rows: 24, dispose() {} };
  context.terminals['pane-a'] = { termId: '1', resident: false, term };
  context.terminals['pane-b'] = { termId: '2', resident: false, term };
  context.terminals['pane-shown'] = { termId: existing ? '7' : '6', resident: true, term };
  context.tree = { order: ['pane-shown'], stashOrder: ['pane-a', 'pane-b'], colFr: null, rowFr: null };
  context.paneFocusMode = { resident: true, selectedId: 'pane-shown', stashedIds: ['pane-a', 'pane-b'], originalOrder: ['pane-a', 'pane-b'], colFr: [2, 1], rowFr: [1], focusedPaneId: 'pane-b' };
  context.focusedPaneId = 'pane-shown';
  return f;
}
const screenOf = context => JSON.stringify([context.tree.order, context.tree.stashOrder, context.tree.colFr, context.tree.rowFr, context.paneFocusMode, context.focusedPaneId,
  Object.entries(context.terminals).map(([id, t]) => [id, t.resident])]);

for (const [where, failAt] of [['しまう途中の描画', 1], ['配置の後の描画', 2]]) {
  test(`表示中の常駐ペインの引き渡しは、${where}が失敗したら表示を配置の前へ戻して応答しない`, async () => {
    const f = shownScreen({ existing: true });
    let renders = 0;
    f.context.render = () => { if (++renders === failAt) throw new Error('render'); };
    const before = screenOf(f.context);
    await f.context.demoteResidentPanes(['7']);
    assert.ok(renders >= failAt);
    assert.equal(screenOf(f.context), before);
    assert.deepEqual(f.sent, []);
    await f.context.demoteResidentPanes(['7']);
    assert.equal(f.sent.length, 1);
  });

  test(`端末を作るペインの引き渡しは、常駐の表示中に${where === 'しまう途中の描画' ? '配置の描画' : '配置の後の閉じる保護の反映'}が失敗しても表示を変えない`, async () => {
    const f = shownScreen({ existing: false });
    let failing = true;
    const fail = () => { const now = failing; failing = false; if (now) throw new Error('fail'); };
    if (failAt === 1) f.context.render = fail; else f.context.updatePaneCloseLock = fail;
    const before = screenOf(f.context);
    await f.context.demoteResidentPanes(['7']);
    assert.equal(screenOf(f.context), before);
    assert.deepEqual(f.sent, []);
  });
}

for (const existing of [true, false]) {
  test(`${existing ? '端末のある' : '端末を作る'}ペインの配置の後で失敗しても、グリッドの手動の行と列の比率を保つ`, async () => {
    const f = screen();
    vm.runInNewContext(block(renderer, 'function resetGridSizing'), f.context);
    if (existing) f.context.terminals['pane-1'] = { termId: '7', resident: true, term: { cols: 80, rows: 24, dispose() {} } };
    f.context.tree = { order: ['x', 'y'], stashOrder: [], colFr: [3, 1], rowFr: [2] };
    let failing = true;
    f.context.render = () => { const now = failing; failing = false; if (now) throw new Error('render'); };
    await f.context.demoteResidentPanes(['7']);
    assert.equal(JSON.stringify(f.context.tree), JSON.stringify({ order: ['x', 'y'], stashOrder: [], colFr: [3, 1], rowFr: [2] }));
  });
}

test('描画が終わるまで応答せず、変換の途中は描き直さない', async () => {
  const order = [];
  const f = screen();
  f.context.render = () => order.push('render');
  f.context.VKIpc.send = channel => order.push(channel);
  f.context.terminals['pane-1'] = { termId: '7', resident: true, term: {} };
  f.context.workPaneCompositionActive = true;
  await f.context.demoteResidentPanes(['7', '8']);
  assert.deepEqual(order, []);
  f.context.workPaneCompositionActive = false;
  await f.context.demoteResidentPanes(['7']);
  assert.deepEqual(order, ['render', 'resident-agents:demoted-ack']);
});

test('終了を確認できないペインが残る間は、結果の案内で警告を置き換えない', async () => {
  for (const [count, replaces] of [[1, ''], [0, 'resident-pane-unconfirmed']]) {
    const f = screen({ externalUrlToastEl: null });
    f.context.showUnconfirmedResidentPanes(count);
    f.toasts.length = 0;
    await f.context.demoteResidentPanes(['7']);
    assert.equal(f.toasts[0][2].replaces, replaces);
  }
});

test('画面へ渡すペインの値は、常駐として保護しているペインには返さない', () => {
  const handlers = new Map();
  const sender = {};
  const context = { ipcMain: { handle: (name, callback) => handlers.set(name, callback), on: (name, callback) => handlers.set(name, callback) },
    ptys: new Map([['7', {}], ['8', {}]]), lastPaneLayout: null, os, isProtectedResidentPane: id => id === '8', savedPaneOf: () => undefined, acceptedWaitingByTermId: new Map(),
    isInternalBrowserSender: event => event.sender === sender && event.frame === 'main' };
  const start = main.indexOf("ipcMain.handle('resident-agents:demoted-pane'");
  vm.runInNewContext(main.slice(start, main.indexOf('\n/**', start)), context);
  const ask = (id, from = sender, frame = 'main') => handlers.get('resident-agents:demoted-pane')({ sender: from, frame }, id);
  assert.equal(ask('7').id, '7');
  assert.equal(ask('8'), null);
  assert.equal(ask('9'), null);
  assert.equal(ask('7', {}), null);
  assert.equal(ask('7', sender, 'sub'), null);
});

test('制御クライアントが落ちて一覧から外れたペインを、同じペインのまま登録し直す', { skip: tmux ? false : 'tmux is unavailable' }, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-hand-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  const options = { env, home: dir, tmux };
  const holder = new TmuxHolder({ ...options, presence: 'absent' });
  const context = { tmuxHolder: holder, TmuxHolder, holderOptions: () => options, HOLDER_TMUX: tmux, verifyHolder: () => true,
    resolveHolderPaneAgent: () => ({ hasAgent: false, generation: 0 }), process, console,
    ptys: new Map(), registerTerminalProcess: (id, pane) => context.ptys.set(id, pane) };
  t.after(() => {
    const current = context.tmuxHolder;
    try { current.command(['set-option', '-s', 'exit-empty', 'on']); current.command(['kill-session', '-t', current.session]); } catch (_) {}
    try { current.disconnect(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  context.holderConnection = require('../utils/paneHolderConnection').createHolderConnection({
    getHolder: () => context.tmuxHolder, setHolder: value => { context.tmuxHolder = value; }, create: () => new TmuxHolder(context.holderOptions()),
    socket: () => holder.socket, env, tmux });
  context.residentPaneStop = createResidentPaneStop();
  vm.runInNewContext(block(main, 'function recordDeferredPane') + '\n' + block(main, 'async function reattachHeldPane'), context);
  const pane = holder.createPane({ shell: '/bin/sh', cwd: dir, env: { HOME: dir, PATH: env.PATH, TERM: 'xterm-256color' }, termId: '7' });
  // ウィンドウを残したまま、制御クライアントだけを落とす。
  const command = holder.command;
  holder.command = () => { throw new Error('tmux timed out'); };
  const exited = new Promise(resolve => holder.control.on('exit', resolve));
  holder.control.kill();
  await exited;
  holder.command = command;
  assert.equal(holder.active, false);
  // 引き渡しの周期の処理はつながない。次のペインの作成でつながったあとに登録し直す。
  context.residentPaneStop.track('7', pane);
  await assert.rejects(context.reattachHeldPane('7', pane), /not connected/);
  context.holderConnection.open();
  await context.reattachHeldPane('7', pane);
  const next = context.ptys.get('7');
  assert.equal(next.paneId, pane.paneId);
  assert.equal(next.pid, pane.pid);
  assert.equal(context.tmuxHolder.active, true);
  assert.equal(await context.tmuxHolder.hasPane(next), true);
});

test('アプリの終了が始まったら、引き渡しの再照会を打ち切り、知らせを出さない', async () => {
  let received;
  const f = fixture({ hasPane: async (_pane, options) => { received = options.signal; received.throwIfAborted(); return true; } });
  f.hold('7');
  f.ledger.abort();
  await f.handover.handOver(['7']);
  assert.equal(received.aborted, true);
  assert.deepEqual(f.calls, []);
});

test('本体からの終了通知では画面だけを片付け、登録し直したペインへ終了の指示を返さない', () => {
  const handlers = new Map(); const sent = [];
  const terminals = { 'pane-1': { termId: '7', term: { dispose() {} } } };
  const context = { terminals, VKIpc: { on: (name, callback) => handlers.set(name, callback), send: (...args) => sent.push(args) },
    clearRunningIdleTimer() {}, clearWaitingCheckTimer() {}, hideTermLinkTooltip() {}, document: { querySelector: () => null }, clearTimeout,
    closePane: (paneId, options) => context.disposePaneTerminal(paneId, options) };
  const start = renderer.indexOf("VKIpc.on('terminal:exit'");
  vm.runInNewContext(block(renderer, 'function disposePaneTerminal') + '\n' + renderer.slice(start, renderer.indexOf('\n});', start) + 4), context);
  handlers.get('terminal:exit')('7');
  assert.equal(terminals['pane-1'], undefined);
  assert.deepEqual(sent, []);
  // 利用者が閉じる操作では、今までどおり終了の指示を送る。
  terminals['pane-2'] = { termId: '8', term: { dispose() {} } };
  context.disposePaneTerminal('pane-2');
  assert.deepEqual(sent, [['terminal:kill', '8']]);
  // 閉じる処理は、指定を端末の片付けまで引き継ぐ。
  for (const marker of ['function closePane(', 'function closeResidentPane(']) assert.match(block(renderer, marker), /disposePaneTerminal\(paneId, \{ terminateBackend \}\)/);
});

test('確認できない案内は、件数がゼロになると閉じ、結果の案内で置き換えられる', () => {
  const toast = { dataset: {}, hidden: true, classList: { toggle() {} }, querySelector: () => null };
  const shown = [];
  const context = { ensureExternalUrlToast: () => toast, externalUrlToastEl: toast, externalUrlToastCopyUrl: '',
    focusTraps: { restoreFocusFrom() {} }, setExternalUrlToastInteractive() {}, reconsiderExternalUrlToastTimer() {},
    setExternalUrlToastMessage: message => shown.push(message),
    hideExternalUrlToast: () => { toast.hidden = true; delete toast.dataset.persistent; delete toast.dataset.key; } };
  vm.runInNewContext(block(renderer, 'function showGenericToast') + '\n'
    + renderer.slice(renderer.indexOf('const RESIDENT_UNCONFIRMED_TOAST'), renderer.indexOf('// 通常のペインへ引き渡している最中のペインの番号'))
    + '\nglobalThis.KEY = RESIDENT_UNCONFIRMED_TOAST;', context);
  context.showUnconfirmedResidentPanes(1);
  assert.match(shown[0], /アプリを起動し直してください/);
  assert.doesNotMatch(shown[0], /新しい常駐エージェントのペインは作りません/);
  assert.equal(context.showGenericToast('別の案内'), false);
  assert.equal(context.showGenericToast('通常のペインとして残しました', 'default', { replaces: context.KEY }), true);
  context.showUnconfirmedResidentPanes(1);
  context.showUnconfirmedResidentPanes(0);
  assert.equal(toast.hidden, true);
  // 別の案内が出ているときは、閉じない。
  context.showGenericToast('別の案内');
  context.showUnconfirmedResidentPanes(0);
  assert.equal(toast.hidden, false);
});

test('引き渡し待ちがあっても、常駐のペインの作成は止めない', () => {
  const start = main.indexOf('    createPane: cwd =>');
  assert.ok(start > 0);
  const calls = [];
  const context = { createAdditionalPane: (cwd, options) => { calls.push([cwd, options.resident]); return 'created'; } };
  const wiring = vm.runInNewContext(`({${main.slice(start, main.indexOf('\n', start))}})`, context);
  assert.equal(wiring.createPane('/tmp'), 'created');
  assert.deepEqual(calls, [['/tmp', true]]);
});

// 相談ルームで、ペインの列を優先して表示している画面。列の部品・しまう処理は実物を使う。
function roomScreen() {
  const element = () => ({ append() {}, setAttribute() {}, addEventListener() {}, remove() {}, style: {}, dataset: {}, classList: { add() {}, remove() {} } });
  const column = require('../renderer/residentRoomColumn').create({ document: { createElement: element }, content: element(), onLayout() {} });
  const f = screen({ residentRoomColumn: column, ResidentPaneView: require('../renderer/residentPaneView'), residentRoomView: { focus() {} }, focusAfterResidentHidden() {},
    setSidebarOpen: open => { f.context.sidebarOpen = open; } });
  const context = f.context;
  vm.runInNewContext(['function hideResidentPane', 'function releaseRoomPane', 'function removeRoomPane', 'function isResidentShown', 'function resetGridSizing']
    .map(marker => block(renderer, marker)).join('\n'), context);
  context.terminals['pane-shown'] = { termId: '7', resident: true, term: { cols: 80, rows: 24, dispose() {} } };
  context.tree = { order: ['pane-shown'], stashOrder: [], colFr: null, rowFr: null };
  context.paneFocusMode = { resident: true, room: true, selectedId: 'pane-shown', stashedIds: [], originalOrder: [], focusedPaneId: null };
  context.focusedPaneId = 'pane-shown';
  context.sidebarOpen = false; context.roomSidebarFolded = true;
  column.touch('browser'); column.touch('room'); column.append('pane'); column.touch('pane');
  context.residentHandoff.arm('other', Date.now(), { kept: true });
  return { ...f, column };
}

for (const [where, failAt] of [['しまう途中の描画', 1], ['配置の後の描画', 2]]) {
  test(`相談ルームでペインの列を優先している引き渡しは、${where}が失敗したら列の順番と左サイドバーと復旧の表示待ちも戻す`, async () => {
    const f = roomScreen();
    const state = () => JSON.stringify([screenOf(f.context), f.column.snapshot(), f.context.sidebarOpen, f.context.roomSidebarFolded, f.context.residentHandoff.carried('other')]);
    const before = state();
    let renders = 0;
    // 列を外した描画では、本体と同じように左サイドバーが開き直す。
    f.context.render = () => {
      if (!f.column.recency.includes('pane')) { f.context.sidebarOpen = true; f.context.roomSidebarFolded = false; }
      if (++renders === failAt) throw new Error('render');
    };
    await f.context.demoteResidentPanes(['7']);
    assert.ok(renders >= failAt);
    assert.equal(state(), before);
    assert.deepEqual(f.sent, []);
    await f.context.demoteResidentPanes(['7']);
    assert.equal(f.sent.length, 1);
  });
}

test('登録し直しの照会を待つ間に、接続の変化・終了・登録・停止が起きたら、二重に登録せず、トークンも解除しない', async t => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const events = {
    '別の接続を試した': w => { w.changed = true; },
    '制御クライアントが止まった': w => { w.changed = true; },
    'アプリの終了': w => { w.controller.abort(); },
    '同じ番号を登録した': w => { w.context.ptys.set('7', { isTmuxPane: true }); },
    '同じペインを別の番号で登録した': w => { w.context.ptys.set('8', { isTmuxPane: true, paneId: '%1', pid: 100 }); },
    'ペインを停止して控えを外した': w => { w.tracked = false; },
    'ウィンドウの終了が通知された': w => { w.holder.closedWindows.add('@1'); },
  };
  for (const [name, happen] of Object.entries(events)) {
    await t.test(name, async () => {
      let answer;
      const w = { changed: false, tracked: true, controller: new AbortController(), ran: [] };
      w.holder = { active: true, closedWindows: new Set(), listPanesConfirmed: () => new Promise(resolve => { answer = resolve; }),
        run: async args => w.ran.push(args), attachPane: () => ({}) };
      w.context = { tmuxHolder: w.holder, ptys: new Map(), holderConnection: { mark: () => () => !w.changed },
        residentPaneStop: { signal: w.controller.signal, tracks: () => w.tracked }, verifyHolder: () => true, HOLDER_TMUX: 'tmux',
        registerTerminalProcess: () => assert.fail('登録しない'), recordDeferredPane() {}, resolveHolderPaneAgent: () => ({}), process };
      vm.runInNewContext(block(main, 'async function reattachHeldPane'), w.context);
      const done = w.context.reattachHeldPane('7', { paneId: '%1', pid: 100 });
      happen(w);
      answer({ server: { pid: 1, startTime: 1 }, panes: [{ paneId: '%1', pid: 100, windowId: '@1', residentToken: 'token' }] });
      // 同じ番号を登録済みのときは、何もせず成功にする。
      if (name === '同じ番号を登録した') await done;
      else await assert.rejects(done);
      assert.deepEqual(w.ran, []);
    });
  }
});
