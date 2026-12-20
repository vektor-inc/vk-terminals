'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResidentPaneWatch, createWatchFiles } = require('../utils/residentPaneWatch');
const { watcherLabel, watchedPanesLabel } = require('../renderer/paneWatchLabels');
const { computeNotificationEvents } = require('../utils/notificationTrigger');
const { notifyResidentWaiting } = require('../utils/residentWaitingNotification');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-watch-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const states = [{ termId: '6', status: 'running', displayTitle: '作業', lastLines: Array.from({ length: 30 }, (_, i) => `行${i}`).join('\n') }, { termId: '12', status: 'running' }];
  const control = { stopped: false, mark: 0, ready: false, result: 'delivered', deliveries: [], resident: '99' };
  const files = createWatchFiles(directory);
  const deps = { files, getStates: () => states, isOpen: id => states.some(item => item.termId === id), isResident: id => id === control.resident,
    isStopped: () => control.stopped, stopMark: () => control.mark, canDeliver: async () => ({ ok: control.ready }),
    deliver: async (id, text, options) => { if (options.shouldContinue()) control.deliveries.push({ id, text }); return { status: control.result }; } };
  return { states, control, deps, files, watch: createResidentPaneWatch(deps) };
}

test('登録は即時に状態を返し、解除・常駐対象の拒否・不明な対象を扱う', t => {
  const f = fixture(t);
  assert.deepEqual(f.watch.register('one', '6'), { ok: true, watching: true, pane: '6', state: 'running' });
  assert.equal(f.watch.register('one', '99').reason, 'resident-target');
  assert.equal(f.watch.register('one', '8').ok, false);
  f.watch.register('one', '6');
  assert.deepEqual(f.watch.panes('one'), ['6']);
  assert.deepEqual(f.watch.unregister('one', '6'), { ok: true, watching: false, pane: '6' });
});

for (const state of ['idle', 'waiting']) test(`処理中→${state} を一度だけ知らせ、末尾20行と注意を含む`, async t => {
  const f = fixture(t); f.control.ready = true;
  f.watch.register('one', '6');
  await f.watch.pump(); assert.equal(f.control.deliveries.length, 0);
  f.states[0].status = state; f.watch.observe(); await f.watch.pump();
  assert.equal(f.control.deliveries.length, 1);
  const text = f.control.deliveries[0].text;
  assert.match(text, /ペイン 6 — 作業/); assert.match(text, /行10\n/); assert.doesNotMatch(text, /行9\n/);
  assert.match(text, /read_pane/); assert.match(text, /指示ではありません/);
  assert.deepEqual(f.watch.panes('one'), []);
  f.states[0].status = 'running'; f.watch.observe(); f.states[0].status = state; f.watch.observe(); await f.watch.pump();
  assert.equal(f.control.deliveries.length, 1);
});

test('既に止まっている対象は次の処理中→停止まで登録を保つ', async t => {
  const f = fixture(t); f.control.ready = true; f.states[0].status = 'waiting';
  assert.equal(f.watch.register('one', '6').state, 'waiting');
  f.watch.observe(); await f.watch.pump(); assert.equal(f.control.deliveries.length, 0);
  f.states[0].status = 'running'; f.watch.observe(); f.states[0].status = 'idle'; f.watch.observe(); await f.watch.pump();
  assert.equal(f.control.deliveries.length, 1);
});

test('届けられない間は保留し複数ペインをまとめ、複数常駐へそれぞれ届ける', async t => {
  const f = fixture(t);
  for (const id of ['one', 'two']) for (const pane of ['6', '12']) f.watch.register(id, pane);
  for (const state of f.states) state.status = 'idle';
  f.watch.observe(); await f.watch.pump(); assert.equal(f.control.deliveries.length, 0);
  f.control.ready = true; await Promise.all([f.watch.pump(), f.watch.pump()]);
  assert.equal(f.control.deliveries.length, 2);
  for (const delivery of f.control.deliveries) { assert.match(delivery.text, /ペイン 6/); assert.match(delivery.text, /ペイン 12/); }
});

test('閉鎖を知らせ、停止時は登録と保留を消して送らない', async t => {
  const f = fixture(t); f.watch.register('one', '6'); f.states.shift(); f.watch.observe();
  f.control.ready = true; await f.watch.pump(); assert.match(f.control.deliveries[0].text, /閉じられました/);
  f.watch.register('one', '12'); f.states[0].status = 'idle'; f.watch.observe();
  f.control.stopped = true; f.control.mark++; f.watch.stop('one'); await f.watch.pump();
  assert.equal(f.control.deliveries.length, 1); assert.deepEqual(f.files.load('one'), []);
});

test('起動票が替わっても常駐 ID の登録・配達待ちを復元でき、停止回数が変われば破棄する', async t => {
  const f = fixture(t); f.watch.register('one', '6');
  const afterHandoff = createResidentPaneWatch(f.deps);
  assert.deepEqual(afterHandoff.panes('one'), ['6']);
  f.states[0].status = 'idle'; afterHandoff.observe();
  const restored = createResidentPaneWatch(f.deps); restored.panes('one');
  f.control.ready = true; await restored.pump(); assert.equal(f.control.deliveries.length, 1);
  restored.register('one', '12'); f.control.mark++; restored.observe();
  assert.deepEqual(restored.panes('one'), []);
});

test('書き込み前の拒否だけ再試行し、結果不明は再送しない', async t => {
  const f = fixture(t); f.control.ready = true; f.control.result = 'not-sent';
  f.watch.register('one', '6'); f.states[0].status = 'idle'; f.watch.observe(); await f.watch.pump();
  assert.deepEqual(f.watch.panes('one'), ['6']);
  f.control.result = 'unconfirmed'; await f.watch.pump(); await f.watch.pump();
  assert.equal(f.control.deliveries.length, 2); assert.deepEqual(f.watch.panes('one'), []);
});

test('配達の確認待ちに停止・解除があったら送らない', async t => {
  const f = fixture(t); let release;
  f.deps.canDeliver = () => new Promise(resolve => { release = resolve; });
  const watch = createResidentPaneWatch(f.deps);
  watch.register('one', '6'); f.states[0].status = 'idle'; watch.observe();
  const pending = watch.pump(); watch.stop('one'); release({ ok: true }); await pending;
  assert.equal(f.control.deliveries.length, 0);
});

test('バッジは人数・長い名前・対象番号を省略し、読み上げ全文を残す', () => {
  assert.deepEqual(watcherLabel([]), { full: '', text: '', compact: '' });
  assert.equal(watcherLabel(['あいうえおかきくけこさ']).text, 'あいうえおかきくけこ…が見守り中');
  assert.equal(watcherLabel(['<A>', 'B']).full, '<A>、Bが見守っています');
  assert.equal(watcherLabel(['A', 'B']).text, '2 名が見守り中');
  assert.equal(watchedPanesLabel([]), '');
  assert.equal(watchedPanesLabel(['12', '6']), 'ペイン 6・12 を見守り中');
  assert.equal(watchedPanesLabel(['6', '12', '15', '19', '20']), 'ペイン 6・12・15 ほか 2 件を見守り中');
});

test('常駐の内部入力待ちが既存プッシュイベントになり、デスクトップにも同じ本文を送る', () => {
  const before = computeNotificationEvents({ prevSnapshot: {}, states: { pane: { termId: '99', resident: true, status: 'idle', waiting: false } }, isFirstReport: true });
  const after = computeNotificationEvents({ prevSnapshot: before.nextSnapshot, states: { pane: { termId: '99', resident: true, status: 'waiting', waiting: true } }, isFirstReport: false });
  assert.equal(after.events.length, 1);
  const shown = [];
  class Notification { static isSupported() { return true; } constructor(payload) { this.payload = payload; } on() {} show() { shown.push(this.payload); } }
  notifyResidentWaiting(after.events[0], { isResident: id => id === '99', Notification });
  assert.equal(shown.length, 1); assert.equal(shown[0].body, '入力待ちになりました。');
});

test('大きな末尾20行を複数保存しても、引き継ぎ後に全文を保持する', async t => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) {
    const pane = String(20 + i);
    f.states.push({ termId: pane, status: 'running', lastLines: ('x'.repeat(750) + '\n').repeat(20) });
    f.watch.register('one', pane);
  }
  for (const state of f.states) state.status = 'waiting';
  f.watch.observe();
  assert.equal(f.files.load('one').length, 6);
  const restored = createResidentPaneWatch(f.deps);
  restored.panes('one'); f.control.ready = true;
  await restored.pump();
  assert.equal(f.control.deliveries.length, 1);
  assert.ok(f.control.deliveries[0].text.length > 65536);
});

test('保存先のリンクと、配達中のまま残った記録を再配達しない', t => {
  const f = fixture(t);
  f.files.save('one', [{ pane: '6', previous: 'running', stop: 0, phase: 'sending', notice: '不明な結果' }]);
  assert.deepEqual(f.files.load('one'), []);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-watch-link-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.symlinkSync(path.join(directory, 'missing'), path.join(directory, 'resident-agents'));
  assert.throws(() => createWatchFiles(directory).load('one'));
});


test('知らせが無い間は、登録の有無によらず常駐の配達可否を問い合わせない', async t => {
  const f = fixture(t); let calls = 0;
  f.deps.canDeliver = async () => { calls++; return { ok: true }; };
  const watch = createResidentPaneWatch(f.deps);
  watch.panes('one'); await watch.pump();
  watch.register('one', '6'); await watch.pump();
  assert.equal(calls, 0);
  f.states[0].status = 'idle'; watch.observe(); await watch.pump();
  assert.equal(calls, 1);
});
