'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createResidentRoom } = require('../utils/residentRoom');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-no-reply-'));
  const state = { result: 'watching', stopped: false, stop: 0, agents: [{ id: 'haru', name: 'ハル' }, { id: 'aki', name: 'アキ' }], record: { engine: 'claude', conversationId: uuid(99), definitionHash: 'same' }, deliveries: [], serial: 0, hook: null, canDeliver: true };
  let room, files;
  const make = () => createResidentRoom({
    files: (files = createRoomFiles(directory, { worker: false })), autoPump: false,
    listDefinitions: () => ({ agents: state.agents }), isStopped: () => state.stopped, stopMark: () => state.stop,
    canDeliver: async () => ({ ok: state.canDeliver }), maxRounds: () => 10,
    conversation: () => state.record,
    deliver: async (id, text, options) => { state.deliveries.push({ id, text }); await state.beforeSubmit?.(); options.onSubmitted(); await state.hook?.(); return { status: 'delivered' }; },
    responseReader: {
      prepare: (record, nonce, at, attempt) => ({ ...record, nonce, fileIdentity: '1:1', offset: 0, state: 'watching', requestedAt: at, attempt }),
      read: () => ({ state: state.result, text: state.result === 'missing' ? '内緒の最後の応答' : null }),
    }, uuid: () => uuid(++state.serial),
  });
  room = make();
  const f = { state, get files() { return files; }, get room() { return room; }, post: (text, threadId, author = { kind: 'human' }) => room.post({ author, text, threadId }),
    read: async id => (await room.readFull(id)).thread,
    restart: async () => { await room.close(); files.releaseOwnership(); room = make(); },
    action: (id, seq, action, residentId = 'haru') => room.responseAction({ threadId: id, seq, action, residentId }),
  };
  t.after(async () => { await room.close(); files.releaseOwnership(); fs.rmSync(directory, { recursive: true, force: true }); });
  return f;
}
const human = { kind: 'human' };
const haru = { kind: 'resident', id: 'haru', name: 'ハル' };
const tickets = thread => thread.deliveries.filter(d => d.noReply);
test('利用者のまとめ配達は宛先ごとに表示し、同じスレッドへの一投稿でその常駐の全件を解決する', async t => {
  const f = fixture(t); const first = await f.post('@ハル @アキ 相談です'); const id = first.thread;
  assert.ok(id, JSON.stringify(first));
  await f.post('@ハル 次も相談です', id);
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  let thread = await f.read(id); assert.equal(tickets(thread).length, 3);
  assert.equal((await f.room.list()).threads[0].noReplyCount, 3);
  assert.equal(thread.messages.length, 2);
  assert.equal((await f.room.readForResident(id)).messages.some(m => JSON.stringify(m).includes('内緒')), false);
  assert.equal((await f.action(id, 1, 'read')).text, '内緒の最後の応答');
  const other = (await f.post('別スレッド')).thread;
  await f.post('別の相談への返事', other, haru);
  assert.equal((await f.room.list()).threads.find(t => t.id === id).noReplyCount, 3);
  await f.post('相談への返事', id, haru);
  thread = await f.read(id);
  assert.equal(tickets(thread).filter(d => d.noReply.state === 'resolved').length, 2);
  assert.equal((await f.room.list()).threads.find(t => t.id === id).noReplyCount, 1);
});
test('未確定の観測・非表示を復元し、頼み直しは発言・往復・新着を増やさず二重受付しない', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); await f.restart();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.result = 'missing'; await f.room.pump();
  const before = await f.read(id);
  const result = await Promise.all([f.action(id, 1, 'retry'), f.action(id, 1, 'retry')]);
  assert.equal(result.filter(r => r.ok).length, 1);
  let next = await f.read(id);
  assert.equal(next.messages.length, before.messages.length); assert.equal(next.countedMessages, before.countedMessages);
  assert.equal(tickets(next)[0].noReply.state, 'queued');
  assert.equal(tickets(next)[0].noReply.attempt, 2);
  await f.room.pump(); await f.room.pump();
  next = await f.read(id); assert.equal(tickets(next)[0].noReply.state, 'missing'); assert.equal(tickets(next)[0].noReply.attempt, 2);
  assert.equal(f.state.deliveries.length, 2);
  assert.equal((await f.action(id, 1, 'dismiss')).ok, true);
  await f.restart(); assert.equal((await f.room.list()).threads[0].noReplyCount, 0);
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'dismissed');
});
for (const change of ['conversationId', 'engine', 'definitionHash', 'stop']) test(`会話や定義の変更 ${change} は終了を断定しない`, async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  if (change === 'stop') f.state.stop++;
  else f.state.record[change] = change === 'engine' ? 'codex' : 'changed';
  f.state.result = 'missing'; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'unknown');
});
test('処理中の投稿は配達の後なら解決し、常駐同士・システムの発言は観測しない', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread;
  f.state.hook = () => f.post('速い返事', id, haru);
  await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'resolved');
  f.state.hook = null;
  await f.post('@アキ 連絡です', id, haru); await f.room.pump();
  assert.equal(tickets(await f.read(id)).length, 1);
});
test('裏の作業や入力待ちの間は、終了の証拠があっても警告を確定しない', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.canDeliver = false; f.state.result = 'missing'; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.canDeliver = true; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'missing');
});
test('停止中の常駐・停止スレッドでは頼み直せない。IDと発言者を検証する', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread; await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  assert.equal((await f.action(id, 1, 'read', '../arbitrary')).ok, false);
  f.state.stopped = true; assert.equal((await f.action(id, 1, 'retry')).ok, false);
  f.state.stopped = false; await f.room.stop(id); assert.equal((await f.action(id, 1, 'retry')).ok, false);
});

test('Enter より前に受付した投稿は配達後まで保存が遅れても解決に使わない', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread;
  let posting, saved = false;
  f.state.beforeSubmit = () => { posting = f.post('前の作業への返事', id, haru).then(() => { saved = true; }); };
  f.state.hook = async () => { assert.equal(saved, false, 'Enter の後まで保存が待たされている'); await posting; };
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'missing');
});

test('頼み直しの配達前に元の返事が届いたら、再配達せず表示を消す', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.result = 'missing'; await f.room.pump(); await f.action(id, 1, 'retry');
  await f.post('遅れていた返事', id, haru); await f.room.pump();
  assert.equal(f.state.deliveries.length, 1);
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'resolved');
});

test('定義の削除を正常終了とせず、当該宛先だけ確認不能にする', async t => {
  const f = fixture(t); const id = (await f.post('@ハル @アキ 相談')).thread; await f.room.pump();
  f.state.agents = f.state.agents.filter(a => a.id !== 'haru');
  await f.room.pump();
  const ds = tickets(await f.read(id));
  assert.equal(ds.find(d => d.to === 'haru').noReply.state, 'unknown');
  assert.equal(ds.find(d => d.to === 'aki').noReply.state, 'watching');
});

test('観測票がない旧データは起動し直しても遡及せず、本文と索引に応答本文を保存しない', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.result = 'missing'; await f.room.pump();
  const original = await f.files.read(id);
  assert.equal(JSON.stringify(original).includes('内緒'), false);
  for (const d of original.deliveries) delete d.noReply;
  await f.files.save(original); await f.restart(); await f.room.pump();
  assert.equal(tickets(await f.read(id)).length, 0);
  assert.equal((await f.room.list()).threads[0].noReplyCount, 0);
});
