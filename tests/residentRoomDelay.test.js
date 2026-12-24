'use strict';
// #796: 実時間を待たず、配達の状態と時計を操作する。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Delay = require('../utils/residentRoomDelay');
const Model = require('../renderer/residentRoomModel');
const { createResidentRoom } = require('../utils/residentRoom');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { notifyRoomDelays } = require('../utils/residentRoomNotification');
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-delay-'));
  const state = { time: 1000, reason: 'busy', saves: 0, reads: 0, changes: [] };
  let room, storage;
  const start = () => {
    const files = createRoomFiles(directory); storage = files;
    for (const [method, counter] of [['save', 'saves'], ['read', 'reads']]) {
      const original = files[method].bind(files);
      files[method] = (...args) => { state[counter]++; if (method === 'save' && state.failSave) throw new Error('test save failure'); return original(...args); };
    }
    room = createResidentRoom({ files, listDefinitions: () => ({ agents: [{ id: 'a', name: 'ハル' }, { id: 'b', name: 'ナツ' }] }), isStopped: () => false,
      canDeliver: async () => ({ ok: state.reason === false, reason: state.reason }), deliver: async () => ({ status: 'delivered' }), maxRounds: () => 10,
      now: () => state.time, autoPump: false, notify: event => state.changes.push(event.threadId) });
    return room;
  };
  start();
  t.after(async () => { storage.releaseOwnership(); await room.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { state, directory, get room() { return room; }, async restart() { storage.releaseOwnership(); await room.close(); return start(); } };
}
test('理由9コード・理由不明、3秒と5分の境界、送信中の保持、内部通知の除外', () => {
  const m = { seq: 1, author: { kind: 'human' }, mentions: [] };
  const d = { kind: 'message', seq: 1, to: 'a', at: 1000, state: 'unread', waitChecked: true, residentName: 'ハル' };
  for (const reason of ['busy', 'waiting', 'input-not-empty', 'handoff', 'starting', 'not-found', 'error', 'unknown', 'stopped', 'external-send']) {
    d.waitReason = reason;
    assert.equal(Model.deliveryWaits(m, [d], 3999).length, 0);
    const rows = Model.deliveryWaits(m, [d], 4000);
    assert.equal(rows.length, reason === 'stopped' ? 0 : 1);
    if (reason !== 'stopped') {
      const expected = { busy: '処理中', waiting: '入力待ち', 'input-not-empty': '書きかけの文字', handoff: '準備中', starting: '準備中', 'not-found': '準備中', error: '異常で停止', unknown: '状態を確認できない', 'external-send': 'にはまだ届いていません。' };
      assert.ok(rows[0].text.includes(expected[reason]), rows[0].text);
    }
  }
  d.waitReason = 'unknown';
  for (const delta of [299999, 300000, 300001]) {
    const row = Model.deliveryWaits(m, [d], d.at + delta)[0];
    assert.equal(row.action, delta > 300000);
    assert.equal(row.label.includes('経過'), delta > 300000);
  }
  d.state = 'sending';
  assert.equal(Model.deliveryWaits(m, [d], 4000).length, 0);
  assert.equal(Model.deliveryWaits(m, [d], 4000, new Set(['a'])).length, 1);
  d.kind = 'limit'; assert.equal(Model.deliveryWaits(m, [d], 999999, new Set(['a'])).length, 0);
  assert.equal(Delay.label({ at: 1 }, 4320001), '配達待ち（1時間12分経過）');
});
test('理由の変化と破棄、複数宛先を1件に集計、周期で本文の読み書きを増やさない', async t => {
  const f = await fixture(t);
  const post = await f.room.post({ author: { kind: 'human' }, text: '@ハル @ナツ 相談' });
  assert.equal(post.ok, true, JSON.stringify(post));
  const id = post.thread;
  await f.room.pump();
  let full = await f.room.readFull(id);
  assert.equal(full.thread.deliveries[0].waitReason, 'busy');
  f.state.reason = 'waiting'; await f.room.pump();
  full = await f.room.readFull(id); assert.equal(full.thread.deliveries[0].waitReason, 'waiting');
  f.state.reason = 'external-send'; await f.room.pump();
  full = await f.room.readFull(id); assert.equal(full.thread.deliveries[0].waitReason, null);
  const { saves, reads } = f.state;
  f.state.time = 301001; f.state.changes.length = 0;
  await f.room.pump();
  assert.equal((await f.room.list()).threads[0].deliveryWaitCount, 1);
  assert.ok(f.state.changes.includes(id));
  f.state.changes.length = 0;
  for (let i = 0; i < 5; i++) await f.room.pump();
  assert.equal(f.state.saves, saves); assert.equal(f.state.reads, reads);
  assert.deepEqual(f.state.changes, []);
  const claims = await f.room.claimDelayNotifications(); assert.equal(claims.length, 1); assert.equal(claims[0].targets.length, 2);
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
  await f.restart(); assert.deepEqual(await f.room.claimDelayNotifications(), []);
  await f.room.pump(); assert.deepEqual(await f.room.claimDelayNotifications(), []);
  f.state.reason = false; await f.room.pump();
  assert.equal((await f.room.list()).threads[0].deliveryWaitCount, 0);
  assert.ok((await f.room.readFull(id)).thread.deliveries.every(d => !Object.hasOwn(d, 'waitReason')));
});
test('再起動直後には通知せず、配達を確認してすぐ届いた古い発言は通知しない', async t => {
  const f = await fixture(t);
  await f.room.post({ author: { kind: 'human' }, text: '@ハル 相談' });
  await f.restart(); f.state.time = 900000;
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
  assert.equal((await f.room.list()).threads[0].deliveryWaitCount, 0);
  f.state.reason = false; await f.room.pump();
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
});
test('指名なしの返信も配達待ちとなり、常駐同士の発言は通知しない', async t => {
  const f = await fixture(t);
  const question = await f.room.post({ author: { kind: 'resident', id: 'a', name: 'ハル' }, text: '確認をお願いします', awaitUserReply: true });
  await f.room.post({ author: { kind: 'human' }, threadId: question.thread, text: 'お願いします' });
  await f.room.post({ author: { kind: 'resident', id: 'b', name: 'ナツ' }, text: '@ハル 質問' });
  f.state.time = 301001; await f.room.pump();
  const notices = await f.room.claimDelayNotifications();
  assert.equal(notices.length, 1); assert.equal(notices[0].seq, 2);
  assert.equal((await f.room.readFull(question.thread)).thread.deliveries.find(d => d.seq === 2).waitReason, 'busy');
});
test('ペイン操作は本人の未配達、猶予、理由、宛先、最新の配達可否を検査する', async t => {
  const f = await fixture(t);
  const post = await f.room.post({ author: { kind: 'human' }, text: '@ハル 質問' });
  const request = { threadId: post.thread, seq: 1, residentId: 'a' };
  f.state.reason = 'waiting'; await f.room.pump();
  assert.equal((await f.room.deliveryWaitAction(request)).ok, false);
  f.state.time = 4000; assert.equal((await f.room.deliveryWaitAction(request)).ok, true);
  assert.equal((await f.room.deliveryWaitAction({ ...request, residentId: 'b' })).ok, false);
  f.state.reason = 'input-not-empty'; assert.equal((await f.room.deliveryWaitAction(request)).ok, false);
  f.state.time = 301001; assert.equal((await f.room.deliveryWaitAction(request)).ok, true);
  f.state.reason = false; assert.equal((await f.room.deliveryWaitAction(request)).ok, false);
});
test('通知は設定オフ・前面表示で抑止し、複数宛先の操作対象を先に出し、クリック先とスマートフォンへ渡す', async () => {
  for (const [enabled, visible] of [[false, false], [true, true], [true, false]]) {
    const notices = [], pushes = [], opens = [];
    const item = { threadId: 't', seq: 2, title: '題', targets: [{ name: 'ナツ', reason: 'busy' }, { name: 'ハル', reason: 'waiting' }] };
    class Notification {
      static isSupported() { return true; }
      constructor(options) { this.options = options; notices.push(this); }
      on(name, handler) { if (name === 'click') this.click = handler; }
      show() {}
    }
    let claimed = false;
    await notifyRoomDelays({ room: { async claimDelayNotifications() { claimed = true; return [item]; } }, Notification, enabled: () => enabled, isVisible: () => visible, announce() {}, open: n => opens.push(n), push: n => pushes.push(n) });
    assert.equal(claimed, true);
    assert.equal(notices.length, enabled && !visible ? 1 : 0);
    assert.equal(pushes.length, notices.length);
    if (notices.length) { assert.match(notices[0].options.body, /@ハル ほか1人/); notices[0].click(); assert.equal(opens[0], item); }
  }
});


test('通知済みの保存失敗は次周期に再試行し、並行確認でも一発言に一度だけ確定する', async t => {
  const f = await fixture(t);
  await f.room.post({ author: { kind: 'human' }, text: '@ハル 相談' });
  f.state.time = 301001; await f.room.pump(); f.state.failSave = true;
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
  f.state.failSave = false;
  const claims = await Promise.all([f.room.claimDelayNotifications(), f.room.claimDelayNotifications()]);
  assert.equal(claims.flat().length, 1);
});
