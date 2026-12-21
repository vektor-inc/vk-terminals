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
  for (const name of ['markPaneInput', 'fitTerminal']) {
    vm.runInContext(source.match(new RegExp(`function ${name}\\([^]*?\\n}`))[0], context);
  }
  vm.runInContext(source.match(/  function sendTerminalInput\([^]*?\n  }/)[0], context);
  vm.runInContext('const paneId = "p", termId = "6";', context);
  vm.runInContext(source.match(/VKIpc.on\('terminal:data', [^]*?\n}\);/)[0], context);
  const deliveries = [];
  const watch = createResidentPaneWatch({ files: createWatchFiles(directory), getStates: () => [pane],
    isOpen: () => true, isResident: () => false, isStopped: () => false, stopMark: () => 0,
    canDeliver: async () => ({ ok: true }), deliver: async () => { deliveries.push(1); return { status: 'delivered' }; } });
  const advance = ms => { now += ms; recompute(); };
  return { pane, watch, deliveries, advance, fit: () => context.fitTerminal('p'),
    input: data => context.sendTerminalInput(data), output: () => handlers['terminal:data']('6', 'work'),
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
  for (const states of [null, undefined, { a: null, b: 1, c: 'x', d: { status: 'idle', resizeRedrawOnly: true } }]) {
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
