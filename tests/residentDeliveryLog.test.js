'use strict';
// 常駐の配達と起動し直しを見送った理由の記録（#827）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResidentDeliveryLog, FILE_NAME } = require('../utils/residentDeliveryLog');
const { createResidentRoom } = require('../utils/residentRoom');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createRoomAttachments } = require('../utils/residentRoomAttachments');

function setup(t, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-delivery-log-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, FILE_NAME);
  const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  return { directory, file, lines, log: createResidentDeliveryLog(directory, options) };
}
const summary = lines => lines.map(line => [line.outcome, line.thread, line.reason, line.detail]);

test('同じ常駐・同じスレッドでは、理由か詳細が変わったときと解消したときだけ書く', t => {
  const f = setup(t);
  f.log.resolved('delivery', 'one', 'a'); // 見送っていないものの解消は書かない。
  f.log.deferred('delivery', 'one', 'a', 'starting', 'no-pane');
  f.log.deferred('delivery', 'one', 'a', 'starting', 'no-pane');
  f.log.deferred('delivery', 'one', 'a', 'starting', 'live-unconfirmed');
  f.log.deferred('delivery', 'one', 'b', 'busy', 'running'); // 別のスレッドは別に数える。
  f.log.resolved('delivery', 'one', 'a');
  f.log.resolved('delivery', 'one', 'a');
  f.log.deferred('delivery', 'one', 'a', 'starting', 'live-unconfirmed'); // 解消のあとは、同じ理由でも書く。
  assert.deepEqual(summary(f.lines()), [['deferred', 'a', 'starting', 'no-pane'], ['deferred', 'a', 'starting', 'live-unconfirmed'],
    ['deferred', 'b', 'busy', 'running'], ['resolved', 'a', undefined, undefined], ['deferred', 'a', 'starting', 'live-unconfirmed']]);
});

test('理由はコードの形だけを残し、文章やパスは書かない', t => {
  const f = setup(t);
  f.log.deferred('delivery', 'one', 'a', '本文をここに', '/Users/someone/secret');
  const raw = fs.readFileSync(f.file, 'utf8');
  assert.ok(!raw.includes('本文') && !raw.includes('secret'));
});

test('上限を超えるときは、1 世代だけ残して移す', t => {
  const f = setup(t, { maxBytes: 400 });
  for (let i = 0; i < 20; i++) f.log.deferred('delivery', 'one', 'a', i % 2 ? 'busy' : 'waiting', 'running');
  assert.ok(fs.statSync(f.file).size <= 400);
  assert.ok(fs.statSync(f.file + '.1').size <= 400);
  assert.deepEqual(fs.readdirSync(f.directory).sort(), [FILE_NAME, FILE_NAME + '.1']);
});

test('リンクは辿らず、書けなくても例外を出さない', t => {
  const f = setup(t);
  const target = path.join(f.directory, 'target');
  fs.writeFileSync(target, '');
  fs.symlinkSync(target, f.file);
  t.mock.method(console, 'warn', () => {});
  assert.doesNotThrow(() => f.log.deferred('delivery', 'one', 'a', 'busy', 'running'));
  assert.equal(fs.readFileSync(target, 'utf8'), '');
});

// 追記の回数を数え、指定の間だけ失敗させる。
function failingWrites() {
  const state = { fail: true, writes: 0 };
  return { state, fsImpl: { ...fs, writeSync: (...args) => { state.writes += 1; if (state.fail) throw new Error('disk full'); return fs.writeSync(...args); } } };
}

test('書き直しは最初の失敗でその周期を打ち切り、復旧後も 1 周期の件数を制限する', t => {
  t.mock.method(console, 'warn', () => {});
  const { state, fsImpl } = failingWrites();
  const f = setup(t, { fsImpl });
  for (let i = 0; i < 45; i++) f.log.dropped('delivery', 'one', `t${i}`, 'thread-stopped');
  state.writes = 0;
  f.log.retryUnwritten();
  assert.equal(state.writes, 1);
  state.fail = false;
  f.log.retryUnwritten();
  assert.equal(f.lines().length, 20);
  f.log.retryUnwritten();
  f.log.retryUnwritten();
  assert.deepEqual(f.lines().map(line => line.thread), Array.from({ length: 45 }, (_, i) => `t${i}`));
});

test('控える件数には上限があり、超えた分は件数をまとめて警告する', t => {
  const warnings = [];
  t.mock.method(console, 'warn', message => warnings.push(String(message)));
  const { state, fsImpl } = failingWrites();
  const f = setup(t, { fsImpl });
  for (let i = 0; i < 205; i++) f.log.dropped('delivery', 'one', `t${i}`, 'thread-stopped');
  const discarded = () => warnings.filter(message => message.includes('discarded'));
  for (let i = 0; i < 5; i++) f.log.retryUnwritten();
  assert.deepEqual(discarded(), [], '書けない間は、周期ごとに警告しない');
  state.fail = false;
  for (let i = 0; i < 15; i++) f.log.retryUnwritten();
  assert.deepEqual(discarded(), ['resident delivery log: discarded 5 unwritten records']);
  assert.equal(f.lines().length, 200);
  assert.equal(f.lines()[0].thread, 't5', '古いものから捨てる');
});

// 実物の相談ルームで、配達の結果ごとに記録されること。
async function roomFixture(t, { gate = { ok: true }, outcome = { status: 'delivered' }, log } = {}) {
  const f = setup(t);
  const state = { gate, outcome, stopped: false, stops: 0 };
  const files = createRoomFiles(f.directory);
  const room = createResidentRoom({ files, log: log || f.log, listDefinitions: () => ({ agents: [{ id: 'one', name: '見回り役' }] }),
    isStopped: () => state.stopped, stopMark: () => state.stops, canDeliver: async (id, { onDetail }) => { if (!state.gate.ok) onDetail('recent-output'); return state.gate; },
    deliver: async (id, text, { onDetail }) => { if (state.outcome.status === 'not-sent') onDetail('pane-held'); return state.outcome; },
    maxRounds: () => 10, autoPump: false, warn: () => {} });
  t.after(() => room.close());
  const posted = await room.post({ author: { kind: 'human' }, text: '@見回り役 お願いします' });
  return { ...f, files, room, state, thread: posted.thread };
}

test('配達の直前に見送られた理由と、そのあと届いたことを記録する', async t => {
  const f = await roomFixture(t, { outcome: { status: 'not-sent', reason: 'external-send' } });
  await f.room.pump();
  await f.room.pump();
  f.state.outcome = { status: 'delivered' };
  await f.room.pump();
  assert.deepEqual(summary(f.lines()), [['deferred', f.thread, 'external-send', 'pane-held'], ['resolved', f.thread, undefined, undefined]]);
});

test('届いたか確認できない配達を記録する', async t => {
  const f = await roomFixture(t, { outcome: { status: 'unconfirmed' } });
  await f.room.pump();
  assert.deepEqual(summary(f.lines()), [['unconfirmed', f.thread, 'unconfirmed', undefined]]);
});

test('停止による取り下げを記録する', async t => {
  const f = await roomFixture(t, { gate: { ok: false, reason: 'busy' } });
  await f.room.pump();
  f.state.stopped = true; f.state.stops = 1;
  await f.room.pump();
  assert.deepEqual(summary(f.lines()), [['deferred', f.thread, 'busy', 'recent-output'], ['dropped', f.thread, 'recipient-stopped', undefined]]);
});

test('記録の書き込みに失敗しても、配達は続く', async t => {
  const broken = setup(t, { fsImpl: { ...fs, openSync() { throw new Error('disk full'); } } });
  t.mock.method(console, 'warn', () => {});
  const f = await roomFixture(t, { outcome: { status: 'not-sent', reason: 'busy' }, log: broken.log });
  await f.room.pump();
  f.state.outcome = { status: 'delivered' };
  await f.room.pump();
  const thread = (await f.room.readFull(f.thread)).thread;
  assert.ok(thread.messages.length === 1);
  assert.deepEqual(broken.lines(), []);
});

// 指定した回だけ失敗するファイル操作。
const flaky = (name, fail) => ({ ...fs, [name]: (...args) => { if (fail.now) throw new Error(`${name} failed`); return fs[name](...args); } });

test('書き込みに失敗した理由と解消は、次の機会に書く', t => {
  const fail = { now: false };
  const f = setup(t, { fsImpl: flaky('writeSync', fail) });
  t.mock.method(console, 'warn', () => {});
  fail.now = true;
  f.log.deferred('delivery', 'one', 'a', 'busy', 'running');
  fail.now = false;
  f.log.deferred('delivery', 'one', 'a', 'busy', 'running');
  fail.now = true;
  f.log.resolved('delivery', 'one', 'a');
  fail.now = false;
  f.log.resolved('delivery', 'one', 'a');
  assert.deepEqual(summary(f.lines()), [['deferred', 'a', 'busy', 'running'], ['resolved', 'a', undefined, undefined]]);
});

test('ファイルを閉じるときの失敗を、呼び出し元へ伝えない', t => {
  const fsImpl = { ...fs, closeSync: fd => { fs.closeSync(fd); throw new Error('close failed'); } };
  const f = setup(t, { fsImpl });
  t.mock.method(console, 'warn', () => {});
  assert.doesNotThrow(() => f.log.deferred('delivery', 'one', 'a', 'busy', 'running'));
  assert.doesNotThrow(() => f.log.resolved('delivery', 'one', 'a'));
});

for (const operation of ['pause', 'resume']) {
  test(`スレッドの${operation === 'pause' ? '一時停止' : '再開'}で取り下げた発言を記録する`, async t => {
    const f = await roomFixture(t, { gate: { ok: false, reason: 'busy' } });
    await f.room.pump();
    if (operation === 'resume') {
      // 一時停止のまま未読が残ったスレッドは、再開のときに取り下げる。
      await f.room.close();
      f.files.releaseOwnership();
      const name = fs.readdirSync(f.directory, { recursive: true }).find(item => String(item).endsWith(`room-${f.thread}.json`));
      const file = path.join(f.directory, String(name));
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      saved.stopped = true; saved.stoppedAt = saved.updatedAt;
      fs.writeFileSync(file, JSON.stringify(saved));
      const reopened = createResidentRoom({ files: createRoomFiles(f.directory), log: f.log, listDefinitions: () => ({ agents: [{ id: 'one', name: '見回り役' }] }),
        isStopped: () => false, canDeliver: async () => ({ ok: false, reason: 'busy' }), deliver: async () => ({ status: 'not-sent' }), maxRounds: () => 10, autoPump: false, warn: () => {} });
      t.after(() => reopened.close());
      const resumed = await reopened.resume(f.thread);
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
    } else assert.equal((await f.room.pause(f.thread)).ok, true);
    assert.deepEqual(summary(f.lines()).at(-1), ['dropped', f.thread, 'thread-stopped', undefined]);
  });
}

test('スレッドを削除したら見送りの状態を捨て、削除より前に始まった確認で登録し直さない', async t => {
  const f = setup(t);
  const calls = [];
  const log = Object.fromEntries(['deferred', 'unconfirmed', 'dropped', 'resolved', 'forget', 'retryUnwritten'].map(name => [name, (...args) => { calls.push([name, ...args]); f.log[name]?.(...args); }]));
  let release; let entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const room = createResidentRoom({ files: createRoomFiles(f.directory), log, listDefinitions: () => ({ agents: [{ id: 'one', name: '見回り役' }] }),
    isStopped: () => false, canDeliver: async () => { entered(); await gate; return { ok: false, reason: 'busy' }; }, deliver: async () => ({ status: 'not-sent' }), maxRounds: () => 10, autoPump: false, warn: () => {} });
  t.after(() => room.close());
  const posted = await room.post({ author: { kind: 'human' }, text: '@見回り役 お願いします' });
  const pumping = room.pump();
  await reached;
  assert.equal((await room.remove(posted.thread)).ok, true);
  release();
  await pumping;
  assert.deepEqual(calls.filter(([name]) => name !== 'retryUnwritten'), [['forget', posted.thread]]);
});

test('捨てたスレッドの見送り状態は、残さない', t => {
  const f = setup(t);
  f.log.deferred('delivery', 'one', 'a', 'busy', 'running');
  f.log.deferred('delivery', 'one', 'b', 'busy', 'running');
  f.log.forget('a');
  f.log.resolved('delivery', 'one', 'a');
  f.log.resolved('delivery', 'one', 'b');
  assert.deepEqual(summary(f.lines()).slice(2), [['resolved', 'b', undefined, undefined]]);
});

test('追記の関数は、閉じるときの失敗があっても例外を出さず、追記の成否を返す', t => {
  t.mock.method(console, 'warn', () => {});
  const f = setup(t);
  const { createJsonlLog } = require('../utils/jsonlLog');
  const closing = createJsonlLog(f.file, { fsImpl: { ...fs, closeSync: fd => { fs.closeSync(fd); throw new Error('close failed'); } } });
  assert.equal(closing({ a: 1 }), true);
  const failing = createJsonlLog(f.file, { fsImpl: { ...fs, writeSync() { throw new Error('disk full'); } } });
  assert.equal(failing({ a: 2 }), false);
});

// 確認や送信を待っている間に、スレッドを一時停止（して、すぐ再開）する。
function gatedRoom(t, f, { canDeliver, deliver }) {
  const room = createResidentRoom({ files: createRoomFiles(f.directory), log: f.log, listDefinitions: () => ({ agents: [{ id: 'one', name: '見回り役' }] }),
    isStopped: () => false, canDeliver, deliver, maxRounds: () => 10, autoPump: false, warn: () => {} });
  t.after(() => room.close());
  return room;
}
const waiting = () => {
  let release; let enter;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  return { entered, release: () => release(), hold: async () => { enter(); await gate; } };
};
const PATHS = {
  '配達できるかの確認': wait => ({ canDeliver: async () => { await wait.hold(); return { ok: false, reason: 'busy' }; }, deliver: async () => ({ status: 'not-sent' }) }),
  '例外で終わる確認': wait => ({ canDeliver: async () => { await wait.hold(); throw new Error('screen'); }, deliver: async () => ({ status: 'not-sent' }) }),
  '送信の結果': wait => ({ canDeliver: async () => ({ ok: true }), deliver: async () => { await wait.hold(); return { status: 'not-sent', reason: 'busy' }; } }),
};
for (const [label, options] of Object.entries(PATHS)) {
  for (const resume of [false, true]) {
    test(`${label}を待つ間に一時停止${resume ? 'して再開' : ''}したら、取り下げた発言を見送り中にしない`, async t => {
      const f = setup(t);
      const wait = waiting();
      const room = gatedRoom(t, f, options(wait));
      const posted = await room.post({ author: { kind: 'human' }, text: '@見回り役 お願いします' });
      const pumping = room.pump();
      await wait.entered;
      assert.equal((await room.pause(posted.thread)).ok, true);
      if (resume) assert.equal((await room.resume(posted.thread)).ok, true);
      wait.release();
      await pumping;
      assert.deepEqual(f.lines().filter(line => line.outcome === 'deferred'), []);
    });
  }
}

// 添付の確認（配達の文を組み立てる途中）を待つ間の操作。
const DURING_ATTACHMENTS = {
  '一時停止': async ({ room, thread }) => { assert.equal((await room.pause(thread)).ok, true); },
  '一時停止して再開し、同じ宛先へ新しい発言を投稿': async ({ room, thread }) => {
    assert.equal((await room.pause(thread)).ok, true);
    assert.equal((await room.resume(thread)).ok, true);
    assert.equal((await room.post({ author: { kind: 'human' }, threadId: thread, text: '@見回り役 追加です' })).ok, true);
  },
  '宛先を停止して再開し、同じ宛先へ新しい発言を投稿': async ({ room, thread, state }) => {
    state.stops += 1;
    assert.equal((await room.post({ author: { kind: 'human' }, threadId: thread, text: '@見回り役 追加です' })).ok, true);
  },
  'スレッドを削除': async ({ room, thread }) => { assert.equal((await room.remove(thread)).ok, true); },
};
for (const [label, act] of Object.entries(DURING_ATTACHMENTS)) {
  test(`添付の確認を待つ間に${label}したら、取り下げた発言を見送り中にも配達中にもしない`, async t => {
    const f = setup(t);
    const wait = waiting();
    const state = { stops: 0 };
    const sent = [];
    const real = createRoomAttachments(f.directory);
    let held = false;
    const attachments = { ...real, list: async (...args) => { if (!held) { held = true; await wait.hold(); } return real.list(...args); } };
    const room = createResidentRoom({ files: createRoomFiles(f.directory), log: f.log, attachments, listDefinitions: () => ({ agents: [{ id: 'one', name: '見回り役' }] }),
      isStopped: () => false, stopMark: () => state.stops, canDeliver: async () => ({ ok: true }),
      deliver: async (id, text) => { sent.push(text); return { status: 'delivered' }; }, maxRounds: () => 10, autoPump: false, warn: () => {} });
    t.after(() => room.close());
    const posted = await room.post({ author: { kind: 'human' }, text: '@見回り役 お願いします' });
    const pumping = room.pump();
    await wait.entered;
    await act({ room, thread: posted.thread, state });
    wait.release();
    await pumping;
    assert.deepEqual(f.lines().filter(line => line.outcome === 'deferred'), []);
    assert.deepEqual(sent, []);
  });
}

// 配達の状態を保存する間に宛先が停止された場合。state は、保存しようとしている配達の状態。
for (const [label, stateName, fail] of [['配達中の印の保存に失敗し、その間に', 'sending', true], ['未読へ戻す保存を待つ間に', 'unread', false]]) {
  test(`${label}宛先が停止されたら、見送り中にしない`, async t => {
    const f = setup(t);
    const state = { stops: 0, sending: false };
    const files = createRoomFiles(f.directory);
    const save = files.save;
    files.save = async (thread, options) => {
      const states = thread.deliveries.map(item => item.state);
      if (states.includes('sending')) state.sending = true;
      if (states.includes(stateName) && (stateName !== 'unread' || state.sending)) {
        state.stops += 1;
        if (fail) throw new Error('disk full');
      }
      return save.call(files, thread, options);
    };
    const room = createResidentRoom({ files, log: f.log, listDefinitions: () => ({ agents: [{ id: 'one', name: '見回り役' }] }),
      isStopped: () => false, stopMark: () => state.stops, canDeliver: async () => ({ ok: true }),
      deliver: async () => ({ status: 'not-sent', reason: 'busy' }), maxRounds: () => 10, autoPump: false, warn: () => {} });
    t.after(() => room.close());
    await room.post({ author: { kind: 'human' }, text: '@見回り役 お願いします' });
    await room.pump();
    assert.ok(state.stops > 0);
    assert.deepEqual(f.lines().filter(line => line.outcome === 'deferred'), []);
  });
}

test('届いたあとの解消の記録を書けなかったときは、配達をやり直さずに次の周期で書く', async t => {
  const fail = { now: false };
  const written = setup(t, { fsImpl: flaky('writeSync', fail) });
  t.mock.method(console, 'warn', () => {});
  let deliveries = 0;
  const room = gatedRoom(t, written, { canDeliver: async () => ({ ok: true }),
    deliver: async () => { deliveries += 1; if (deliveries === 1) return { status: 'not-sent', reason: 'busy' }; fail.now = true; return { status: 'delivered' }; } });
  await room.post({ author: { kind: 'human' }, text: '@見回り役 お願いします' });
  await room.pump();
  await room.pump();
  assert.deepEqual(written.lines().map(line => line.outcome), ['deferred']);
  fail.now = false;
  await room.pump();
  await room.pump();
  assert.deepEqual(written.lines().map(line => line.outcome), ['deferred', 'resolved']);
  assert.equal(deliveries, 2);
});

test('書き直しの前に新しい見送り・取り下げ・削除が起きたら、古い記録は書かない', t => {
  const fail = { now: false };
  const f = setup(t, { fsImpl: flaky('writeSync', fail) });
  t.mock.method(console, 'warn', () => {});
  const failResolve = thread => { f.log.deferred('delivery', 'one', thread, 'busy', 'running'); fail.now = true; f.log.resolved('delivery', 'one', thread); fail.now = false; };
  failResolve('a'); f.log.deferred('delivery', 'one', 'a', 'waiting', 'structural');
  failResolve('b'); f.log.dropped('delivery', 'one', 'b', 'thread-stopped');
  failResolve('c'); f.log.forget('c');
  const before = f.lines().length;
  f.log.retryUnwritten();
  assert.equal(f.lines().length, before);
  fail.now = true;
  f.log.dropped('delivery', 'one', 'd', 'thread-stopped');
  fail.now = false;
  f.log.retryUnwritten();
  f.log.retryUnwritten();
  assert.deepEqual(summary(f.lines()).slice(before), [['dropped', 'd', 'thread-stopped', undefined]]);
});
