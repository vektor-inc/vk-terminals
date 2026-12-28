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
const { delayBody, notifyRoomDelays } = require('../utils/residentRoomNotification');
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
      canDeliver: async id => {
        if (state.gateError) throw new Error('test readiness failure');
        const reason = state.reasons?.[id] ?? state.reason;
        return { ok: reason === false, reason };
      }, deliver: async () => ({ status: 'delivered' }), maxRounds: () => 10,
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
      const expected = { busy: '処理中', waiting: '入力待ち', 'input-not-empty': '書きかけの文字', handoff: '準備中', starting: '準備中', 'not-found': '準備中', error: '異常が起きている', unknown: '状態を確認できない', 'external-send': 'にはまだ届いていません。' };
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

// R1: 終了中に古くなった発言を、読み込み直後の起動状態だけで通知済みにしない。
async function restartWithOldMessage(t, text = '@ハル 相談') {
  const f = await fixture(t);
  const post = await f.room.post({ author: { kind: 'human' }, text });
  f.state.time = 900000;
  await f.restart();
  await f.room.list();
  return { ...f, get room() { return f.room; }, id: post.thread };
}
for (const reason of ['starting', 'not-found', 'handoff', 'unknown', 'busy', null]) {
  test(`#796 R1 ${reason} → 次周期で配達なら通知も保存もない`, async t => {
    const f = await restartWithOldMessage(t);
    f.state.reason = reason;
    const { saves, reads } = f.state;
    f.state.time += 2000;
    await f.room.pump();
    assert.deepEqual(await f.room.claimDelayNotifications(), []);
    assert.equal(f.state.saves, saves);
    assert.equal(f.state.reads, reads);
    // キャッシュの有無によらず、猶予中は本文を複製しない。
    const originalClone = global.structuredClone;
    let clones = 0;
    global.structuredClone = value => { clones++; return originalClone(value); };
    try { await f.room.claimDelayNotifications(); } finally { global.structuredClone = originalClone; }
    assert.equal(clones, 0);
    assert.equal((await f.room.readFull(f.id)).thread.messages[0].deliveryDelayNotified, undefined);
    f.state.time += 2000; f.state.reason = false; await f.room.pump();
    assert.deepEqual(await f.room.claimDelayNotifications(), []);
    assert.equal((await f.room.readFull(f.id)).thread.messages[0].deliveryDelayNotified, undefined);
  });
}
test('#796 R1 起動中 → 入力待ちになった周期で一度だけ通知する', async t => {
  const f = await restartWithOldMessage(t);
  f.state.reason = 'starting'; await f.room.pump();
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
  f.state.time += 2000; f.state.reason = 'waiting'; await f.room.pump();
  assert.equal((await f.room.claimDelayNotifications()).length, 1);
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
});
test('#796 R1 読み込みから5分ちょうどは待ち、超過した周期で一度だけ通知する', async t => {
  const f = await restartWithOldMessage(t);
  f.state.reason = 'starting';
  f.state.time += Delay.LONG; await f.room.pump();
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
  f.state.time++; await f.room.pump();
  assert.equal((await f.room.claimDelayNotifications()).length, 1);
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
});
for (const reason of ['waiting', 'error', 'input-not-empty']) {
  test(`#796 R1 読み込み直後の ${reason} はすぐ一度通知する`, async t => {
    const f = await restartWithOldMessage(t);
    f.state.reason = reason; await f.room.pump();
    assert.equal((await f.room.claimDelayNotifications()).length, 1);
    assert.deepEqual(await f.room.claimDelayNotifications(), []);
  });
}
test('#796 R1 起動中と入力待ちが混在すれば未配達の全員を本文に含め一度通知する', async t => {
  const f = await restartWithOldMessage(t, '@ハル @ナツ 相談');
  f.state.reasons = { a: 'starting', b: 'waiting' }; await f.room.pump();
  const notices = await f.room.claimDelayNotifications();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].targets.length, 2);
  assert.match(delayBody(notices[0]), /@ナツ ほか1人にまだ届いていません/);
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
});
test('#796 R1 読み込みから5分超過後の常駐だけの再起動には猶予を設けない', async t => {
  const f = await fixture(t);
  await f.room.list();
  f.state.time += Delay.LONG + 1;
  const post = await f.room.post({ author: { kind: 'human' }, text: '@ハル 相談' });
  f.state.reason = 'starting'; f.state.time += Delay.LONG + 1;
  await f.room.pump();
  assert.equal((await f.room.claimDelayNotifications()).length, 1);
  assert.equal((await f.room.readFull(post.thread)).thread.messages[0].deliveryDelayNotified, true);
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
});

test('#796 R1 キャッシュ上限を超える起動待ちでも周期で本文の読み書き・複製が増えない', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 10; i++) await f.room.post({ author: { kind: 'human' }, text: `@ハル 相談${i}` });
  f.state.time = 900000; await f.restart(); await f.room.list();
  f.state.reason = 'starting';
  const { saves, reads } = f.state;
  const originalClone = global.structuredClone;
  let clones = 0;
  global.structuredClone = value => { clones++; return originalClone(value); };
  try {
    for (let i = 0; i < 5; i++) {
      f.state.time += 2000; await f.room.pump();
      assert.deepEqual(await f.room.claimDelayNotifications(), []);
    }
  } finally { global.structuredClone = originalClone; }
  assert.equal(f.state.saves, saves); assert.equal(f.state.reads, reads); assert.equal(clones, 0);
  assert.equal((await f.room.list()).threads.every(thread => thread.deliveryWaitCount === 1), true);
});

// R1: 読み込みから5分未満・ちょうど・超過時の通知件数を先に固定する。
const startupNotificationExpectations = [
  ['starting', 0, 0, 1],
  ['not-found', 0, 0, 1],
  ['handoff', 0, 0, 1],
  ['unknown', 0, 0, 1],
  ['busy', 0, 0, 1],
  [null, 0, 0, 1],
  ['waiting', 1, 1, 1],
  ['error', 1, 1, 1],
  ['input-not-empty', 1, 1, 1],
  ['stopped', 0, 0, 0],
];
for (const [reason, ...counts] of startupNotificationExpectations) {
  for (const [index, elapsed] of [Delay.LONG - 1, Delay.LONG, Delay.LONG + 1].entries()) {
    test(`#796 R1 通知期待表: ${reason} / 読み込みから${elapsed}ms`, async t => {
      const f = await restartWithOldMessage(t);
      f.state.reason = reason; f.state.time += elapsed;
      await f.room.pump();
      const { saves } = f.state;
      assert.equal((await f.room.claimDelayNotifications()).length, counts[index]);
      assert.deepEqual(await f.room.claimDelayNotifications(), []);
      assert.equal(f.state.saves - saves, counts[index]);
      assert.equal((await f.room.readFull(f.id)).thread.messages[0].deliveryDelayNotified, counts[index] ? true : undefined);
    });
  }
}
for (const count of [2, 3]) {
  test(`#796 R1 再起動後に同じ宛先の古い${count}スレッドを1周期1件ずつ配達しても通知済みにしない`, async t => {
    const f = await fixture(t);
    const ids = [];
    for (let i = 0; i < count; i++) {
      const post = await f.room.post({ author: { kind: 'human' }, text: `@ハル 相談${i}` });
      ids.push(post.thread);
    }
    f.state.time = 900000; await f.restart(); await f.room.list();
    f.state.reason = false;
    // 各周期で配達済みが1件だけ増え、残りの順番待ちも通知対象にしない。
    for (let cycle = 1; cycle <= count; cycle++) {
      f.state.time += 2000; await f.room.pump();
      const { saves } = f.state;
      assert.deepEqual(await f.room.claimDelayNotifications(), []);
      assert.equal(f.state.saves, saves);
      const threads = await Promise.all(ids.map(async id => (await f.room.readFull(id)).thread));
      assert.equal(threads.filter(thread => thread.deliveries[0].state === 'delivered').length, cycle);
      assert.ok(threads.every(thread => thread.messages[0].deliveryDelayNotified === undefined));
    }
  });
}

for (const source of ['exception', 'definition-changed', undefined]) {
  test(`#796 R1 ${source} による理由なしも猶予し、5分超過後に一度だけ通知する`, async t => {
    const f = await restartWithOldMessage(t);
    f.state.reason = source; f.state.gateError = source === 'exception';
    await f.room.pump();
    const { saves } = f.state;
    assert.equal((await f.room.readFull(f.id)).thread.deliveries[0].waitReason, null);
    assert.deepEqual(await f.room.claimDelayNotifications(), []);
    assert.equal(f.state.saves, saves);
    assert.equal((await f.room.readFull(f.id)).thread.messages[0].deliveryDelayNotified, undefined);
    // 同じ理由なしが続けば、通知を失わず5分超過後に確定する。
    f.state.time += Delay.LONG + 1; await f.room.pump();
    assert.equal((await f.room.claimDelayNotifications()).length, 1);
    assert.deepEqual(await f.room.claimDelayNotifications(), []);
    assert.equal((await f.room.readFull(f.id)).thread.messages[0].deliveryDelayNotified, true);
  });
}
