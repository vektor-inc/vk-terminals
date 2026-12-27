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

// 実物の相談ルームで、配達の結果ごとに記録されること。
async function roomFixture(t, { gate = { ok: true }, outcome = { status: 'delivered' }, log } = {}) {
  const f = setup(t);
  const state = { gate, outcome, stopped: false, stops: 0 };
  const room = createResidentRoom({ files: createRoomFiles(f.directory), log: log || f.log, listDefinitions: () => ({ agents: [{ id: 'one', name: '見回り役' }] }),
    isStopped: () => state.stopped, stopMark: () => state.stops, canDeliver: async (id, { onDetail }) => { if (!state.gate.ok) onDetail('recent-output'); return state.gate; },
    deliver: async (id, text, { onDetail }) => { if (state.outcome.status === 'not-sent') onDetail('pane-held'); return state.outcome; },
    maxRounds: () => 10, autoPump: false, warn: () => {} });
  t.after(() => room.close());
  const posted = await room.post({ author: { kind: 'human' }, text: '@見回り役 お願いします' });
  return { ...f, room, state, thread: posted.thread };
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
