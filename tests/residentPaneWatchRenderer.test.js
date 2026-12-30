'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const os = require('node:os');
const path = require('node:path');
const { createResidentPaneWatch, createWatchFiles } = require('../utils/residentPaneWatch');
const status = require('../renderer/statusState');
const input = require('../utils/terminalUserInput');

// 実際の renderer の関数・IPC ハンドラを読み、時計と描画先だけを差し替える。
function fixture(t) {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-renderer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const pane = { termId: '6', status: 'idle', lastInputTime: 0, lastOutputTime: 0,
    term: { cols: 80, rows: 24, write() {}, resize(cols, rows) { this.cols = cols; this.rows = rows; } },
    fitAddon: { proposeDimensions: () => ({ cols: pane.term.cols + 4, rows: 24 }) },
    cwdReportReader: { feed() {} } };
  const handlers = {};
  const recompute = () => { pane.status = status.deriveStatus({ ...pane, now, runningIdleTimeoutMs: 1500, runningInputGuardMs: 200 }); };
  const context = vm.createContext({ Date, terminals: { p: pane }, window: { VKTerminalUserInput: input },
    RUNNING_IDLE_TIMEOUT_MS: 1500, RUNNING_INPUT_GUARD_MS: 200, FIT_MIN_COLS: 2, FIT_SAFETY_MARGIN_COLS: 3,
    WAITING_SCAN_MAX_LINES: 20, WAITING_SCAN_MAX_CHARS: 1000, isResizeRedrawOnly: status.isResizeRedrawOnly,
    VKIpc: { on: (name, fn) => { handlers[name] = fn; }, send() {} },
    clearWaitingCheckTimer() {}, recomputeStatus: recompute, appendScreenBuffer: () => '',
    updateLinesBeforeInput() {}, scheduleWaitingCheck() {}, bumpRunning: recompute });
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  for (const name of ['markPaneInput', 'fitTerminal', 'markRestoredPaneRedraw']) {
    vm.runInContext(source.match(new RegExp(`function ${name}\\([^]*?\\n}`))[0], context);
  }
  vm.runInContext(source.match(/  function sendTerminalInput\([^]*?\n  }/)[0], context);
  vm.runInContext('const paneId = "p", termId = "6";', context);
  vm.runInContext(source.match(/VKIpc.on\('terminal:data', [^]*?\n}\);/)[0], context);
  const replayHandler = source.match(/VKIpc.on\('terminal:replay-start', [^]*?\n}\);/);
  if (replayHandler) vm.runInContext(replayHandler[0], context);
  const deliveries = [];
  const watch = createResidentPaneWatch({ files: createWatchFiles(directory), getStates: () => [pane],
    isOpen: () => true, isResident: () => false, isStopped: () => false, stopMark: () => 0,
    canDeliver: async () => ({ ok: true }), deliver: async () => { deliveries.push(1); return { status: 'delivered' }; } });
  const advance = ms => { now += ms; recompute(); };
  return { pane, watch, deliveries, advance, fit: () => context.fitTerminal('p'),
    restore: () => context.markRestoredPaneRedraw(pane, true),
    replay: () => handlers['terminal:replay-start']('6'),
    input: (data, kind) => context.sendTerminalInput(data, kind), output: () => handlers['terminal:data']('6', 'work'),
    async report() { recompute(); watch.observe(); await watch.pump(); } };
}

for (const automatic of ['\x1b[I', '\x1b[O', '\x1b[<0;1;1M', '\x1b[0n']) {
  test(`待機中の fit → 自動入力 ${JSON.stringify(automatic)} → 250ms後の出力で登録を残す`, async t => {
    const f = fixture(t); f.watch.register('one', '6');
    f.fit(); f.input(automatic); f.advance(250); f.output(); await f.report();
    f.advance(3000); await f.report();
    assert.equal(f.deliveries.length, 0); assert.deepEqual(f.watch.panes('one'), ['6']);
  });
}

test('作業中のフォーカス通知 → 100ms後のfit → 出力継続では知らせず、本当の停止を一度知らせる', async t => {
  const f = fixture(t); f.output(); f.watch.register('one', '6');
  f.input('\x1b[O'); f.advance(100); f.fit();
  for (let n = 0; n < 30; n++) { f.advance(100); f.output(); await f.report(); assert.equal(f.deliveries.length, 0); }
  f.advance(3000); await f.report(); await f.report(); assert.equal(f.deliveries.length, 1);
});

for (const earlyFit of [false, true]) test(`fit後の利用者入力で始まる作業の停止を知らせる（入力直後fit=${earlyFit}）`, async t => {
  const f = fixture(t); f.watch.register('one', '6'); f.fit(); f.input('a');
  if (earlyFit) f.fit();
  for (let n = 0; n < 30; n++) { f.advance(100); f.output(); await f.report(); }
  f.advance(3000); await f.report(); assert.equal(f.deliveries.length, 1);
});

test('作業中および停止直後で報告前のfitで本当の停止を見落とさない', async t => {
  const f = fixture(t); f.output(); f.watch.register('one', '6'); f.fit();
  f.advance(1600); f.fit(); f.output(); await f.report();
  f.advance(3000); await f.report(); assert.equal(f.deliveries.length, 1);
});

test('描き直し期間を超えて続く作業の停止を知らせる', async t => {
  const f = fixture(t); f.watch.register('one', '6'); f.fit();
  for (let n = 0; n < 30; n++) { f.advance(100); f.output(); await f.report(); }
  f.advance(3000); await f.report(); assert.equal(f.deliveries.length, 1);
});

test('状態報告の公開用変換はnullと非オブジェクトをそのまま通す', () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const transform = source.match(/  states = Object.fromEntries\([^]*?\n  cachedStates = states;/)[0];
  for (const states of [null, undefined, { a: null, b: 1, c: 'x', d: { status: 'idle', resizeRedrawOnly: true, restoreReplayPending: true } }]) {
    const context = vm.createContext({ states }); vm.runInContext(transform, context);
    assert.deepEqual(JSON.parse(JSON.stringify(context.cachedStates)), states == null ? {} : { a: null, b: 1, c: 'x', d: { status: 'idle' } });
  }
});

test('共有入力判定はブラウザでも同じ自動応答を除外する', () => {
  const context = vm.createContext({ self: {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../utils/terminalUserInput.js'), 'utf8'), context);
  for (const data of ['\x1b[I', '\x1b[O', '\x1b[0n', 'a', '\x1b[Ia']) {
    assert.equal(context.self.VKTerminalUserInput.containsUserTerminalInput(data), input.containsUserTerminalInput(data));
  }
});

test('利用者入力直後のfitでも1500ms未満の本当の作業を見落とさない', async t => {
  const f = fixture(t); f.watch.register('one', '6'); f.input('a'); f.advance(100); f.fit();
  for (let n = 0; n < 6; n++) { f.advance(100); f.output(); await f.report(); }
  f.advance(3000); await f.report(); assert.equal(f.deliveries.length, 1);
});

for (const stoppedWhileClosed of [false, true]) test(`作業中の画面を作り直しても停止を一度知らせる（閉鎖中に静止=${stoppedWhileClosed}）`, async t => {
  const f = fixture(t); f.output(); f.watch.register('one', '6');
  // main の running を残し、作り直した画面だけ作業出力の記憶を失う。
  delete f.pane.lastWorkOutputAt;
  f.fit(); f.replay(); f.output(); await f.report();
  assert.equal(f.deliveries.length, 0); assert.deepEqual(f.watch.panes('one'), ['6']);
  if (!stoppedWhileClosed) {
    for (let n = 0; n < 30; n++) {
      f.advance(100); f.output(); await f.report(); assert.equal(f.deliveries.length, 0);
    }
  }
  f.advance(3000); await f.report(); await f.report();
  assert.equal(f.deliveries.length, 1); assert.deepEqual(f.watch.panes('one'), []);
});

test('格納中の遅れた流し直しは到着時から除外し、その後の作業停止は知らせる', async t => {
  const f = fixture(t); f.watch.register('one', '6');
  // 他のペインの tmux 履歴取得を待ち、最初の印から1500ms以上経って届く。
  f.replay(); f.advance(4000); f.replay();
  assert.equal(f.pane.lastOutputTime, 0); assert.equal(f.pane.lastInputTime, 0);
  f.output(); await f.report();
  f.advance(3000); await f.report();
  assert.equal(f.deliveries.length, 0); assert.deepEqual(f.watch.panes('one'), ['6']);
  for (let n = 0; n < 20; n++) { f.advance(100); f.output(); await f.report(); }
  f.advance(3000); await f.report(); assert.equal(f.deliveries.length, 1);
});

test('復元準備完了前に格納・常駐を含む全ペインへ印を付ける', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const block = source.slice(source.indexOf('async function initApp()')).match(/requestAnimationFrame\(\(\) => \{[^]*?\n      }\);/)[0];
  const terminals = Object.fromEntries(['grid', 'stash', 'resident'].map((paneId, i) => [paneId, { termId: String(i + 1), term: { cols: 80, rows: 24 } }]));
  let ready = false;
  vm.runInNewContext(block, { terminals, Date, tree: { order: ['grid'], stashOrder: ['stash'] },
    validPanes: Object.keys(terminals).map((paneId, i) => ({ paneId, id: String(i + 1) })),
    markRestoredPaneRedraw: vm.runInNewContext(`(${source.match(/function markRestoredPaneRedraw\([^]*?\n}/)[0]})`, { Date }),
    requestAnimationFrame: fn => fn(), fitTerminal: id => { assert.equal(id, 'grid'); },
    VKIpc: { send: name => {
      assert.equal(name, 'terminal:restore-ready'); ready = true;
      for (const terminal of Object.values(terminals)) {
        assert.equal(terminal.resizeRedrawOnly, true); assert.equal(terminal.restoreReplayPending, true); assert.ok(terminal.resizeRedrawAt > 0);
      }
    } } });
  assert.equal(ready, true);
});

test('描画の一部失敗後も、復元するペインは準備完了前に印を付ける', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const block = source.match(/if \(result.ready.length\) VKIpc.send\('terminal:restore-ready', result.ready.map\([^]*?\n          }\)\);/)[0];
  const terminal = { termId: '6', term: { cols: 80, rows: 24 } };
  vm.runInNewContext(block, { terminals: { stash: terminal }, result: { ready: ['6'] },
    markRestoredPaneRedraw: vm.runInNewContext(`(${source.match(/function markRestoredPaneRedraw\([^]*?\n}/)[0]})`, { Date }),
    VKIpc: { send: () => { assert.equal(terminal.resizeRedrawOnly, true); assert.equal(terminal.restoreReplayPending, true); assert.ok(terminal.resizeRedrawAt > 0); } } });
});

test('保持役なしの履歴も、流し直しの直前に印の起点を知らせる', () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const messages = [];
  const replay = vm.runInNewContext(`(${source.match(/function finishOutputReplay\([^]*?\n}/)[0]})`, {
    outputReplay: { read: () => 'history', release() {} },
    win: { isDestroyed: () => false, webContents: { send: (...args) => messages.push(args) } },
  });
  replay('6', {}, {});
  assert.deepEqual(messages.map(args => args[0]), ['terminal:replay-start', 'terminal:data']);
  assert.deepEqual(messages[0], ['terminal:replay-start', '6']);
});

for (const failed of [false, true]) test(`tmuxの順番待ち後、流し直し直前に各ペインの印を取り直す（取得失敗=${failed}）`, async () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  let handler, tick = 0;
  const steps = [];
  const sender = { send: (name, id) => steps.push([name, id, tick]) };
  const panes = new Map(['6', '7'].map(id => [id, { pendingReplay: {},
    finishReplay: () => steps.push(['output', id, tick]) }]));
  vm.runInNewContext(source.match(/ipcMain.on\('terminal:restore-ready', [^]*?\n}\);/)[0], {
    ipcMain: { on: (_name, fn) => { handler = fn; } }, win: { webContents: sender },
    reportedPaneSizes: new Map(), ptys: panes, resolveReplaySize: () => null,
    outputReplay: { isHeld: () => false },
    MODE_FORMAT: '', LOG_PREFIX: '', lastPaneLayout: null,
    console: { warn() {} }, buildInputModeSequence: () => '',
    tmuxHolder: { capturePaneWithMode: async () => {
      tick += 4000;
      if (failed) throw new Error('capture failed');
      return { history: 'history', screen: '', modeOutput: '' };
    } },
  });
  await handler({ sender }, [{ id: '6' }, { id: '7' }]);
  assert.deepEqual(steps, [
    ['terminal:replay-start', '6', 4000], ['output', '6', 4000],
    ['terminal:replay-start', '7', 8000], ['output', '7', 8000],
  ]);
});

for (const working of [false, true]) test(`復元出力が遅れても到着前は判定せず、静止後だけ知らせる（作業中=${working}）`, async t => {
  const f = fixture(t);
  if (working) f.output();
  f.watch.register('one', '6'); f.restore();
  // 復元出力の順番待ち中は、画面のidleを作業停止と取り違えない。
  for (let n = 0; n < 4; n++) { f.advance(2000); await f.report(); }
  assert.equal(f.deliveries.length, 0); assert.deepEqual(f.watch.panes('one'), ['6']);
  f.replay(); f.output(); await f.report();
  assert.equal(f.pane.restoreReplayPending, false); assert.equal(f.deliveries.length, 0);
  f.advance(3000); await f.report();
  assert.equal(f.deliveries.length, working ? 1 : 0);
  assert.deepEqual(f.watch.panes('one'), working ? [] : ['6']);
});

test('空の履歴でも復元待ちを終え、判定不能のまま残さない', () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const messages = [];
  const replay = vm.runInNewContext(`(${source.match(/function finishOutputReplay\([^]*?\n}/)[0]})`, {
    outputReplay: { read: () => '', release() {} },
    win: { isDestroyed: () => false, webContents: { send: (...args) => messages.push(args) } },
  });
  replay('6', {}, {});
  assert.deepEqual(messages, [['terminal:replay-start', '6']]);
});

// 実際の2秒報告と main の受け渡しを通し、短い出力の時刻で次の停止を拾う。
test('見守り専用の時刻が見守りに届き、公開状態と状態ファイルに出ない', async t => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const report = source.slice(source.indexOf('// ─── State reporting')).match(/setInterval\([^]*?\n}, 2000\);/)[0];
  let tick, payload;
  const pane = { termId: '6', status: 'waiting', lastInputTime: 0, lastWorkOutputAt: 0, lastSubmitInputAt: 0 };
  vm.runInNewContext(report, { setInterval: fn => { tick = fn; }, terminals: { p: pane }, agentRoomEnabled: false,
    buildReportedScreen: () => ({ lastLines: 'Do you want to proceed?' }), isPaneDisplayWaiting: () => true,
    readBackgroundAgents: () => null, getDisplayTitle: () => '作業', tree: null, VKIpc: { send: (name, states) => {
      assert.equal(name, 'terminal:report-states'); payload = states;
    } } });
  let clock = 10000;
  const got = [];
  let incoming, published, stateFile;
  const watch = createResidentPaneWatch({ files: { load: () => [], save() {} }, getStates: () => Object.values(incoming || {}),
    now: () => clock, isOpen: () => true, isResident: () => false, isStopped: () => false, stopMark: () => 0,
    canDeliver: async () => ({ ok: true }), deliver: async () => { got.push(1); return { status: 'delivered' }; } });
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const receive = main.match(/  residentPaneWatchStates = states;[^]*?\n  cachedStates = states;/)[0];
  const forward = () => {
    tick();
    const context = { states: payload };
    vm.runInNewContext(receive, context);
    incoming = context.residentPaneWatchStates; published = context.cachedStates;
    // 実際の状態ファイル作成部分も通し、書き込み先だけを差し替える。
    Object.assign(context, { mergeConditionalScreenIdentifiers: value => value, mergeAgentLifecycleStates: value => value,
      publicPaneStates: require('../renderer/statusState').publicPaneStates,
      reportedScreenSnapshots: new Map(), conditionalTerminalInput: {}, isProtectedResidentPane: () => false, acceptedWaitingByTermId: new Map(),
      writeStateFile: body => { stateFile = JSON.parse(body); } });
    vm.runInNewContext(main.match(/function getPublicPaneStates\(\) \{[^]*?\n\}/)[0], context);
    vm.runInNewContext(main.match(/  writeStateFile\(JSON.stringify\([^]*?\n/)[0], context);
    watch.observe();
  };
  watch.registerWork('one', '6'); forward(); await watch.pump();
  clock = 14000; pane.lastInputTime = 12000; pane.lastWorkOutputAt = 12300; pane.lastSubmitInputAt = 12000;
  forward(); await watch.pump(); forward(); await watch.pump();
  assert.equal(incoming.p.lastWorkOutputAt, 12300);
  assert.equal(incoming.p.lastSubmitInputAt, 12000);
  assert.equal('lastWorkOutputAt' in published.p, false);
  assert.equal('lastSubmitInputAt' in published.p, false);
  assert.equal('lastWorkOutputAt' in stateFile.terminals.p, false);
  assert.equal('lastSubmitInputAt' in stateFile.terminals.p, false);
  assert.equal(got.length, 2);
});

for (const redraw of ['fit', 'restore']) test(`作業ペインの${redraw}再生で次の停止を作らない`, async t => {
  const f = fixture(t);
  f.watch.registerWork('one', '6');
  f.pane.status = 'waiting'; f.pane.lastLines = 'Do you want to proceed?';
  f.watch.observe(); await f.watch.pump();
  if (redraw === 'fit') f.fit(); else { f.restore(); f.replay(); }
  const worked = f.pane.lastWorkOutputAt;
  f.output(); f.pane.lastLines = 'Do you want to proceed?';
  await f.report(); f.advance(4000); await f.report();
  assert.equal(f.pane.lastWorkOutputAt, worked);
  assert.equal(f.deliveries.length, 1);
});

for (const data of ['\x1b[I', 'a']) test(`終了後の入力だけで作業ペインの次の停止を作らない ${JSON.stringify(data)}`, async t => {
  const f = fixture(t); f.watch.registerWork('one', '6');
  f.output(); f.advance(4000); await f.report();
  assert.equal(f.deliveries.length, 1);
  f.input(data); f.advance(4000); await f.report();
  assert.equal(f.deliveries.length, 1);
});

test('実際の端末入力ヘルパーは回答の時刻だけを進める', t => {
  const f = fixture(t);
  for (const data of ['a', '\x1b[B', '\x1b[13;2u', '\x1b[I']) {
    f.input(data); assert.equal(f.pane.lastSubmitInputAt, undefined);
  }
  f.input('1', 'paste'); assert.equal(f.pane.lastSubmitInputAt, undefined);
  f.input('\r'); const submitted = f.pane.lastSubmitInputAt;
  assert.ok(submitted > 0);
  f.advance(500); f.input('b'); assert.equal(f.pane.lastSubmitInputAt, submitted);
});

test('ドロップは回答時刻を保ち、API通知は回答時刻を進める', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const pane = { termId: '6', lastSubmitInputAt: 5 };
  const handlers = {};
  const context = vm.createContext({ terminals: { p: pane }, Date, window: { VKTerminalUserInput: input },
    clearWaitingCheckTimer() {}, recomputeStatus() {}, document: { querySelector: () => null },
    VKIpc: { invoke: async () => ({ text: 'file', rejectedCount: 0 }), send() {}, on: (name, fn) => { handlers[name] = fn; } } });
  vm.runInContext(source.match(/function markPaneInput\([^]*?\n}/)[0], context);
  vm.runInContext(source.match(/async function insertDroppedPaths\([^]*?\n}/)[0], context);
  await context.insertDroppedPaths('p', '6', ['/tmp/example']);
  assert.equal(pane.lastSubmitInputAt, 5);
  vm.runInContext(source.match(/VKIpc.on\('terminal:auto-input', [^]*?\n}\);/)[0], context);
  handlers['terminal:auto-input']('6');
  assert.ok(pane.lastSubmitInputAt > 5);
});
