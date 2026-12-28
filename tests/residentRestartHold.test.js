'use strict';
// 起動し直しを終了の直前に止める値は、/api/set-status が本体で更新するものを使う（#827）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

const between = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from) + from.length));

// 本体の受け付け・画面の保存・保持役への保存の各処理を取り出して動かす。
function main({ window = true } = {}) {
  const route = between("if (req.method === 'POST' && url.pathname === '/api/set-status')", 'if (req.method === ');
  const hold = source.match(/restartHold: (id => \([\s\S]*?\)),\n\s*canLaunch/)[1];
  const save = between("ipcMain.on('terminal:save-layout'", 'function hasRecentHolderMetadata');
  const holder = between('const acceptedWaitingByTermId', '// 通常 API の認証') + between('function normalizeHolderPane(', 'function fallbackHolderMetadata(')
    + between('let lastPaneLayout = null;', '// 保持役を使わないペインの出力を');
  const context = { url: { pathname: '/api/set-status' }, isForbiddenOrigin: () => false, readJsonBody: (req, res, max, done) => done(req.body),
    ptys: new Map([['5', { isTmuxPane: true, paneId: '%1' }]]), cachedStates: { a: { termId: '5' } }, writeStateFile() {}, getPublicPaneStates: () => [],
    win: window ? { isDestroyed: () => false, webContents: { send() {} } } : null, backgroundWork: { isRunning: () => false },
    PANE_HOLDER: 'tmux', tmuxHolder: { active: true, socket: 's' }, isProtectedResidentPane: () => false, agentGenerations: new Map(), workPaneMark: () => null,
    applyPaneStateToLayout: require('../utils/windowLifecycle').applyPaneStateToLayout, saved: null,
    writePaneMetadata: (socket, value) => { context.saved = value.panes[0]; },
    ipcMain: { on: (channel, handler) => { context.saveLayout = layout => handler({}, layout); } } };
  vm.createContext(context);
  vm.runInContext(`${holder}\n${save}\nfunction handle(req, res) { ${route} }\nvar hold = ${hold};`, context);
  const report = (waiting, suppressWaiting) => context.handle({ method: 'POST', headers: {}, body: JSON.stringify({ termId: '5', waiting, suppressWaiting }) }, { writeHead() {}, end() {} });
  const layout = state => context.saveLayout({ order: ['pane-1'], stashOrder: [], panes: [{ paneId: 'pane-1', termId: '5', ...state }] });
  const stored = () => [context.saved.externalWaiting, context.saved.suppressWaiting];
  return { context, report, layout, stored, hold: () => context.hold('5') };
}

test('入力待ちの受け付けのあとに古い画面の報告が届いても、起動し直しを止める', () => {
  const f = main();
  assert.equal(f.hold(), null);
  const old = JSON.parse(JSON.stringify(f.context.cachedStates));
  f.report(true);
  f.context.cachedStates = old; // 受け付けより前の画面の状態が、定期報告で届く。
  assert.equal(f.hold(), 'external');
  f.report(false);
  f.context.cachedStates = { a: { termId: '5', externalWaiting: true } };
  assert.equal(f.hold(), null);
});

for (const window of [true, false]) {
  const label = window ? '画面がある間' : '画面が無い間';
  test(`${label}に受け付けた値を、画面の保存を待たずに保持役へ保存する`, () => {
    const f = main({ window });
    f.layout({ suppressWaiting: true, externalWaiting: true });
    f.report(false);
    assert.deepEqual(f.stored(), [false, true]);
    f.report(true);
    assert.deepEqual(f.stored(), [true, true]);
    f.report(true, false);
    assert.deepEqual(f.stored(), [false, false], '抑制の指定が無いペインの入力待ちは保存しない');
    f.report(true, true);
    assert.deepEqual(f.stored(), [true, true]);
  });

  test(`${label}に受け付けた値は、古い画面の保存が届いても置き換わらない`, () => {
    const f = main({ window });
    f.layout({ suppressWaiting: false, externalWaiting: false });
    f.report(true, true);
    f.layout({ suppressWaiting: false, externalWaiting: false });
    assert.deepEqual(f.stored(), [true, true]);
    f.report(false);
    f.layout({ suppressWaiting: true, externalWaiting: true });
    assert.deepEqual(f.stored(), [false, true]);
  });
}

test('受け付けたことのないペインと、指定されていない抑制は、画面の値を保存する', () => {
  const f = main();
  f.layout({ suppressWaiting: true, externalWaiting: true });
  assert.deepEqual(f.stored(), [true, true]);
  f.report(false);
  f.layout({ suppressWaiting: false, externalWaiting: true });
  assert.deepEqual(f.stored(), [false, false]);
});

test('画面の保存より前に受け付けた値は、最初の保存に反映する', () => {
  const f = main();
  f.report(true, true);
  f.layout({});
  assert.deepEqual(f.stored(), [true, true]);
});

// 起動時の復元を実際に動かし、裏の作業の復元を待つ間の受け付けを差し込む。
async function restoring(saved, during) {
  const f = main();
  f.context.ptys.clear();
  Object.assign(f.context, {
    reattachLivePanes: false, restoreAttempted: false, SETUP_SHELL: null, tmuxUnavailable: false, path: require('node:path'), os: require('node:os'),
    process: { env: {} }, console, LOG_PREFIX: 'test', EMBEDDED_OPTIONS: null, HOLDER_TMUX: 'tmux', nextId: 1, firstTerminalCreated: false, restoredPaneCount: 0,
    holderConnection: { prepare: async () => true, open() {} }, holderSocketPath: () => '/tmp/holder.sock',
    TmuxHolder: class {}, holderOptions: () => ({}), residentMarks: () => ({}), residentWorkPanes: { finishRestoration() {} }, verifyHolder: () => true,
    resolveHolderPaneAgent: () => ({ hasAgent: false, generation: 1, engine: 'claude' }), missingSavedPaneCount: () => 0,
    registerTerminalProcess: (id, pane) => f.context.ptys.set(id, pane),
    readPaneMetadata: () => ({ panes: [{ paneId: 'pane-1', termId: '5', tmuxPaneId: '%1', cwd: '/tmp', ...saved }], order: ['pane-1'], stashOrder: [] }),
    restoreHolderBackgroundWork: async () => during(f),
  });
  f.context.tmuxHolder = { active: true, socket: 's', reattached: true, listPanes: () => [{ paneId: '%1', termId: '5', windowId: '@1' }],
    attachPane: () => ({ isTmuxPane: true, paneId: '%1', beginReplay() {}, replay: {} }) };
  f.context.ipcMain.handle = (channel, handler) => { f.context.restore = handler; };
  vm.runInContext(between("ipcMain.handle('terminal:restore'", "ipcMain.on('terminal:restore-abandon'"), f.context);
  const response = await f.context.restore({ sender: null });
  return { f, pane: response.panes[0] };
}

for (const [from, to] of [[true, false], [false, true]]) {
  test(`復元を終える前に受け付けた ${from} から ${to} への変更を、保持役の保存と復元の応答へ反映する`, async () => {
    let storedDuring;
    const { f, pane } = await restoring({ suppressWaiting: true, externalWaiting: from }, g => { g.report(to); storedDuring = g.context.saved && g.stored(); });
    assert.deepEqual(storedDuring, [to, true], '待つ間の保存');
    assert.deepEqual([pane.externalWaiting, pane.suppressWaiting], [to, true], '復元の応答');
    assert.equal(f.hold(), to ? 'external' : null);
  });
}

test('抑制の指定が無いペインは、復元中の入力待ちを画面へ渡し、保持役へは保存しない', async () => {
  const { f, pane } = await restoring({}, g => g.report(true));
  assert.equal(pane.externalWaiting, true);
  assert.deepEqual(f.stored(), [false, false]);
});

test('外部指定の入力待ちは、保持役からの復元で引き継ぎ、ペインを外すと消す', () => {
  assert.equal(source.match(/acceptedWaitingByTermId\.delete\(id\)/g)?.length, source.match(/userInputRevisions\.delete\(id\)/g)?.length);
  assert.match(source, /if \(pane\.externalWaiting === true\) acceptedWaitingByTermId\.set\(pane\.id, \{ externalWaiting: true, suppressWaiting: true \}\);/);
});
