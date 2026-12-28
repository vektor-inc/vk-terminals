'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createResidentRoom } = require('../utils/residentRoom');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function fixture(t, realEngine) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-no-reply-'));
  const state = { result: 'watching', stopped: false, stop: 0, agents: [{ id: 'haru', name: 'ハル' }, { id: 'aki', name: 'アキ' }], record: { engine: 'claude', conversationId: uuid(99), definitionHash: 'same' }, deliveries: [], serial: 0, hook: null, canDeliver: true };
  let room, files;
  const make = () => createResidentRoom({
    now: () => state.clock || Date.now(),
    files: (files = createRoomFiles(directory, { worker: false })), autoPump: false,
    listDefinitions: () => state.definitionsUnavailable ? null : ({ agents: state.agents }), isStopped: () => state.stopped, stopMark: () => state.stop,
    canDeliver: async () => ({ ok: state.canDeliver, reason: state.deliveryReason || null }), maxRounds: () => 10,
    conversation: id => state.agents.some(a => a.id === id) ? state.record : null,
    deliver: async (id, text, options) => { state.deliveries.push({ id, text }); await state.beforeSubmit?.(); if (state.outcome?.status !== 'not-sent') options.onSubmitted(); await state.hook?.(); return state.outcome || { status: 'delivered' }; },
    responseReader: realEngine ? require('../utils/residentRoomNoReply').createResponseReader({ claudeDir: () => directory, codexDir: () => directory }) : {
      prepare: (record, nonce, at, attempt) => ({ ...record, nonce, fileIdentity: '1:1', offset: 0, state: 'watching', requestedAt: at, attempt }),
      read: () => { state.watch?.('read'); return { caughtUp: state.caughtUp, retrying: state.retrying, state: state.result, text: state.result === 'missing' ? '内緒の最後の応答' : null }; },
      available: () => { state.watch?.('available'); return true; },
    }, uuid: () => uuid(++state.serial),
  });
  room = make();
  const f = { directory, state, get files() { return files; }, get room() { return room; }, post: (text, threadId, author = { kind: 'human' }) => room.post({ author, text, threadId }),
    read: async id => (await room.readFull(id)).thread,
    watch: listener => { state.watch = listener; },
    restart: async edit => { await room.close(); if (edit) await edit(files); files.releaseOwnership(); room = make(); },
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
  f.state.stopped = false; await f.room.pause(id); assert.equal((await f.action(id, 1, 'retry')).ok, false);
});

test('#817 一時停止・再開の応答は、頼み直しの可否を読み直しと同じ内容で返す', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread; await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  for (const [operation, allowed] of [['pause', false], ['resume', true]]) {
    const { snapshot } = await f.room[operation](id);
    assert.equal(tickets(snapshot.thread)[0].retryAllowed, allowed);
    // 応答を開けるかは会話ログから分かる値で、操作の応答には含めない。
    const read = await f.read(id);
    for (const d of tickets(read)) delete d.canReadResponse;
    assert.deepEqual(snapshot.thread, read);
    assert.deepEqual(snapshot.summary, (await f.room.list()).threads[0]);
  }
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

test('定義を一時的に読めなくても観測を継続する', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.definitionsUnavailable = true; f.state.result = 'missing'; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.definitionsUnavailable = false; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'missing');
});
for (const stop of ['thread', 'resident']) test(`頼み直しの取り下げ ${stop} は以前の表示に戻す`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  await f.action(id, 1, 'retry');
  if (stop === 'thread') await f.room.pause(id); else { f.state.stopped = true; f.state.stop++; await f.room.pump(); }
  const d = tickets(await f.read(id))[0]; assert.equal(d.state, 'dropped'); assert.equal(d.noReply.state, 'missing');
  assert.equal((await f.action(id, 1, 'dismiss')).ok, true);
});
test('送信できず未読に戻った頼み直しは、遅れた投稿で取り消す', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  await f.action(id, 1, 'retry'); f.state.outcome = { status: 'not-sent' }; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'queued');
  await f.post('遅れた返事', id, haru); await f.room.pump();
  const d = tickets(await f.read(id))[0]; assert.equal(d.state, 'delivered'); assert.equal(d.noReply.state, 'resolved');
  assert.equal(f.state.deliveries.length, 2);
});
for (const engine of ['claude', 'codex']) test(`${engine}: 実読取で初回配達後の記録作成・再起動後の400KB・正常終了後のerrorを確認（A11）`, async t => {
  const f = fixture(t, engine); f.state.record = { engine, conversationId: null, definitionHash: 'same' };
  const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  const d = tickets(await f.read(id))[0]; assert.equal(d.noReply.state, 'watching');
  f.state.clock = Date.now() + 60000; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  const cid = uuid(99); f.state.record.conversationId = cid;
  const dir = engine === 'claude' ? path.join(f.directory, 'projects', 'dummy') : path.join(f.directory, '2026', '12', '24');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/room-response', `${engine}.jsonl`), 'utf8')
    .replaceAll('123456abcdef', d.noReply.nonce).replaceAll(uuid(786), id);
  fs.writeFileSync(path.join(dir, engine === 'claude' ? `${cid}.jsonl` : `rollout-test-${cid}.jsonl`), JSON.stringify({ type: 'padding', text: 'x'.repeat(400000) }) + '\n' + rows, { mode: 0o600 });
  // A19: 復元後の最初の256 KiBに証拠がなくても確定しない。
  f.state.record.status = 'error'; f.state.canDeliver = false; f.state.deliveryReason = 'error';
  await f.restart(); await f.room.pump(); assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  await f.room.pump();
  if (engine === 'claude') await f.room.pump();
  const final = tickets(await f.read(id))[0].noReply;
  assert.equal(final.state, 'missing'); assert.equal(final.conversationId, cid); assert.ok(final.fileIdentity);
  assert.ok((await f.action(id, 1, 'read')).text);
});

test('create_issue は開始では解決せず、結果の発言を保存するときに解決する', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  let finish, started;
  const running = new Promise(r => { started = r; });
  const task = f.room.createIssue({ threadId: id, author: haru, isCurrent: () => true, canSend: () => true, notSent: () => ({ ok: false }), prepare: async () => ({ ok: true, run: () => { started(); return new Promise(r => { finish = r; }); } }) });
  await running; assert.equal(tickets(await f.read(id))[0].noReply.state, 'missing');
  finish({ ok: true, url: 'https://github.com/dummy/repo/issues/1', number: 1 }); await task;
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'resolved');
});
// 配達状態 × 観測状態 × 試行回数を同じ表から検証する（90通り）。
for (const attempt of [1, 2, 3]) for (const target of ['unread', 'sending', 'delivered', 'dropped', 'unconfirmed']) for (const state of ['queued', 'watching', 'missing', 'unknown', 'resolved', 'dismissed']) {
  test(`配達状態表: 試行${attempt} ${state} → ${target}`, () => {
    const { transition, visible } = require('../utils/residentRoomNoReply');
    const previous = { state: 'missing', attempt: attempt - 1 };
    const d = { state: 'sending', noReply: { state, attempt, ...(attempt > 1 ? { previous } : {}) } };
    const activeRetry = attempt > 1 && !['resolved', 'dismissed'].includes(state);
    const expected = attempt === 1 && state === 'watching' && target === 'dropped' ? 'unknown' : activeRetry && target === 'unread' ? 'queued' : activeRetry && target === 'dropped' ? 'missing' : !['resolved', 'dismissed'].includes(state) && target === 'unconfirmed' ? 'unknown' : state;
    const delivery = state === 'resolved' && target === 'unread' ? 'delivered' : target;
    transition(d, target); assert.equal(d.state, delivery); assert.equal(d.noReply.state, expected);
    assert.equal(!!visible(d), ['delivered', 'dropped', 'unconfirmed'].includes(delivery) && ['missing', 'unknown'].includes(expected));
  });
}

// #786 再差し戻し Q1〜Q6。時刻だけを進め、実際の配達・投稿・復元の入口を通す。
for (const mode of ['missing-file', 'unreadable', 'retrying', 'missing-record', 'missing-definitions']) test(`Q1/Q2: ${mode} は入力待ちが5分続いたら確認不能`, async t => {
  const f = fixture(t, mode === 'missing-file' ? 'claude' : undefined);
  f.state.clock = Date.now();
  const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  if (mode === 'retrying') f.state.retrying = true;
  if (mode === 'missing-record') f.state.record = null;
  if (mode === 'missing-definitions') f.state.definitionsUnavailable = true;
  if (mode === 'unreadable') f.state.caughtUp = false;
  await f.room.pump(); f.state.clock += 299999; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.clock++; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'unknown');
});
test('Q3: 定義削除で運用記録も消えた場合は即時に確認不能', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.agents = []; f.state.record = null; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'unknown');
});
test('Q4: 頼み直し送信中の強制終了を復元し、表示を消せる', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.result = 'missing'; await f.room.pump(); await f.action(id, 1, 'retry'); await f.room.pump();
  await f.restart(async files => {
    const thread = await files.read(id); thread.deliveries[0].state = 'sending'; thread.deliveries[0].noReply.state = 'watching'; await files.save(thread);
  });
  const d = tickets(await f.read(id))[0]; assert.equal(d.state, 'unconfirmed'); assert.equal(d.noReply.state, 'unknown');
  assert.equal((await f.action(id, 1, 'dismiss')).ok, true);
});
test('Q5: 初回未送信の復元後、別の報告で相談の配達を取り消さない', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  f.state.outcome = { status: 'not-sent' }; await f.room.pump(); await f.restart();
  await f.post('別の報告', id, haru);
  assert.equal(tickets(await f.read(id))[0].state, 'unread');
  f.state.outcome = null; await f.room.pump();
  assert.equal(f.state.deliveries.length, 2); assert.equal(tickets(await f.read(id))[0].state, 'delivered');
});
test('Q6: 頼み直し送信中の返事を未送信結果で巻き戻さない', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.result = 'missing'; await f.room.pump(); await f.action(id, 1, 'retry');
  f.state.outcome = { status: 'not-sent' }; f.state.beforeSubmit = () => f.post('遅れた返事', id, haru);
  await f.room.pump();
  const d = tickets(await f.read(id))[0]; assert.equal(d.state, 'delivered'); assert.equal(d.noReply.state, 'resolved');
  f.state.outcome = null; f.state.beforeSubmit = null; await f.room.pump(); assert.equal(f.state.deliveries.length, 2);
});
test('処理中の24時間を期限に含めず、入力待ちが途切れたら5分を数え直す', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.clock = Date.now(); await f.room.pump(); f.state.clock += 240000; await f.room.pump();
  f.state.canDeliver = false; await f.room.pump(); f.state.clock += 86400000; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.canDeliver = true; await f.room.pump(); f.state.clock += 299999; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.clock++; await f.room.pump(); assert.equal(tickets(await f.read(id))[0].noReply.state, 'unknown');
});
for (const retry of [false, true]) for (const status of ['delivered', 'not-sent', 'unconfirmed']) test(`配達入口の状態表: ${retry ? '頼み直し' : '初回'} / ${status}`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  if (retry) { await f.room.pump(); f.state.result = 'missing'; await f.room.pump(); await f.action(id, 1, 'retry'); }
  f.state.outcome = { status }; await f.room.pump();
  const d = tickets(await f.read(id))[0];
  assert.equal(d.state, status === 'not-sent' ? 'unread' : status);
  assert.equal(d.noReply.state, retry && status === 'not-sent' ? 'queued' : status === 'unconfirmed' ? 'unknown' : 'watching');
});
test('入力待ちの期限は復元後に数え直し、休止時間を含めない', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  f.state.clock = Date.now(); await f.room.pump(); f.state.clock += 240000; await f.room.pump();
  await f.restart(); f.state.clock += 86400000; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.clock += 300000; await f.room.pump(); assert.equal(tickets(await f.read(id))[0].noReply.state, 'unknown');
});
for (const retry of [false, true]) for (const cause of ['thread', 'resident', 'deleted']) test(`停止の入口表: ${retry ? '頼み直し' : '初回'} / ${cause}`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  if (retry) { await f.room.pump(); f.state.result = 'missing'; await f.room.pump(); await f.action(id, 1, 'retry'); }
  if (cause === 'thread') await f.room.pause(id);
  else if (cause === 'resident') { f.state.stopped = true; f.state.stop++; }
  else f.state.agents = [];
  await f.room.pump(); const d = (await f.read(id)).deliveries[0];
  assert.equal(d.state, 'dropped'); assert.equal(f.state.deliveries.length, retry ? 1 : 0);
  if (retry) assert.equal(d.noReply.state, 'missing');
});
test('初回送信中の復元も確認不能になり、観測票が残り続けない', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  await f.restart(async files => {
    const thread = await files.read(id); thread.deliveries[0].state = 'sending'; await files.save(thread);
  });
  const d = tickets(await f.read(id))[0]; assert.equal(d.state, 'unconfirmed'); assert.equal(d.noReply.state, 'unknown');
  assert.equal((await f.action(id, 1, 'dismiss')).ok, true);
});

// #786 A11: 復元失敗を含む異常のままでも、配達済みの観測票を終える。
for (const retry of [false, true]) for (const reason of ['launch-failed', 'restore-failed', 'duplicate-panes']) for (const evidence of ['watching', 'missing', 'unknown']) test(`A11: ${retry ? '頼み直し' : '初回'} / ${reason} / 終了証拠 ${evidence}`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump();
  if (retry) {
    f.state.result = 'missing'; await f.room.pump();
    assert.equal((await f.action(id, 1, 'retry')).ok, true);
    f.state.result = 'watching'; await f.room.pump();
  }
  f.state.clock = Date.now();
  f.state.record.status = 'error'; f.state.record.reason = reason;
  f.state.record.ownershipPending = reason !== 'launch-failed';
  f.state.canDeliver = false; f.state.deliveryReason = 'error'; f.state.result = evidence;
  await f.room.pump();
  if (evidence === 'watching') {
    assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
    f.state.clock += 299999; await f.room.pump();
    assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
    f.state.clock += 1; await f.room.pump();
  }
  const expected = evidence === 'missing' ? 'missing' : 'unknown';
  let d = tickets(await f.read(id))[0];
  assert.equal(d.state, 'delivered'); assert.equal(d.noReply.state, expected);
  assert.equal(d.noReply.attempt, retry ? 2 : 1);
  assert.equal(f.state.record.status, 'error');
  if (evidence === 'missing') assert.equal((await f.action(id, 1, 'read')).text, '内緒の最後の応答');
  await f.room.pump(); d = tickets(await f.read(id))[0];
  assert.equal(d.noReply.state, expected);
  assert.equal((await f.action(id, 1, 'dismiss')).ok, true);
});

// #786 A15: スレッド停止は応答処理の中断ではない。stop・配達・観測を順に通す。
for (const retry of [false, true]) for (const timing of ['responding', 'after-submit']) test(`A15: ${retry ? '頼み直し' : '初回'} / ${timing} で停止しても正常終了を読める`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  if (retry) {
    await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
    assert.equal((await f.action(id, 1, 'retry')).ok, true); f.state.result = 'watching';
  }
  if (timing === 'after-submit') f.state.hook = () => f.room.pause(id);
  await f.room.pump();
  if (timing === 'responding') assert.equal((await f.room.pause(id)).ok, true);
  f.state.canDeliver = false; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.result = 'missing'; f.state.canDeliver = true; await f.room.pump();
  const d = tickets(await f.read(id))[0];
  assert.equal(d.state, 'delivered'); assert.equal(d.noReply.state, 'missing');
  assert.equal((await f.action(id, 1, 'read')).text, '内緒の最後の応答');
  assert.equal((await f.action(id, 1, 'retry')).ok, false);
  assert.equal(f.state.deliveries.length, retry ? 2 : 1);
});
test('A15: 頼み直し送信前の停止は配達を取り下げ、以前の案内へ戻す', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  assert.equal((await f.action(id, 1, 'retry')).ok, true);
  assert.equal((await f.room.pause(id)).ok, true); await f.room.pump();
  const d = tickets(await f.read(id))[0];
  assert.equal(d.state, 'dropped'); assert.equal(d.noReply.state, 'missing');
  assert.equal(f.state.deliveries.length, 1);
  assert.equal((await f.action(id, 1, 'retry')).ok, false);
  assert.equal((await f.action(id, 1, 'dismiss')).ok, true);
});

for (const reason of ['not-found', 'starting', 'handoff', 'busy', 'waiting', 'input-not-empty', 'unknown']) test(`A11: ${reason}は長時間でも待ち、解消後に終了証拠で確定する`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.clock = Date.now();
  f.state.canDeliver = false; f.state.deliveryReason = reason; f.state.result = 'missing';
  await f.room.pump(); f.state.clock += 86400000; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.canDeliver = true; f.state.deliveryReason = null; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'missing');
});
test('A15: 停止スレッドでも配達済み応答の終了証拠が無ければ入力待ち5分で確認不能', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); await f.room.pause(id);
  f.state.clock = Date.now(); await f.room.pump();
  f.state.clock += 299999; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  f.state.clock++; await f.room.pump();
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'unknown');
  assert.equal((await f.action(id, 1, 'retry')).ok, false);
  assert.equal((await f.action(id, 1, 'dismiss')).ok, true);
});

// #786 A19: 仕様書の周期表。各周期の時刻・常駐状態・終了証拠から結果を確かめる。
const cycle = (ms, status, idle, expected, evidence = 'watching') => ({ ms, status, idle, expected, evidence });
const responseCycles = [
  ['errorから処理中へ復帰して正常終了', [cycle(0, 'error', false, 'watching'), cycle(60000, 'running', false, 'watching'), cycle(60001, 'running', true, 'missing', 'missing')]],
  ['error継続5分', [cycle(0, 'error', false, 'watching'), cycle(299999, 'error', false, 'watching'), cycle(300000, 'error', false, 'unknown')]],
  ['入力待ちからerrorを経て入力待ち', [cycle(0, 'running', true, 'watching'), cycle(240000, 'error', false, 'watching'), cycle(300000, 'running', true, 'unknown')]],
  ['errorから入力待ちを経てerror', [cycle(0, 'error', false, 'watching'), cycle(240000, 'running', true, 'watching'), cycle(300000, 'error', false, 'unknown')]],
  ['処理中をはさんでerrorの期限を数え直す', [cycle(0, 'error', false, 'watching'), cycle(240000, 'error', false, 'watching'), cycle(240001, 'running', false, 'watching'), cycle(86640001, 'running', false, 'watching'), cycle(86640002, 'error', false, 'watching'), cycle(86940001, 'error', false, 'watching'), cycle(86940002, 'error', false, 'unknown')]],
  ['errorの期限ちょうどに正常終了', [cycle(0, 'error', false, 'watching'), cycle(300000, 'error', false, 'missing', 'missing')]],
];
for (const [name, cycles] of responseCycles) test(`A19周期表: ${name}`, async t => {
  const f = fixture(t); f.state.clock = Date.now();
  const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  // 配達周期の入力待ち時間を持ち越さず、表の最初を起点にする。
  f.state.canDeliver = false; await f.room.pump();
  const start = f.state.clock;
  for (const c of cycles) {
    f.state.clock = start + c.ms; f.state.record.status = c.status;
    f.state.canDeliver = c.idle; f.state.result = c.evidence;
    await f.room.pump();
    assert.equal(tickets(await f.read(id))[0].noReply.state, c.expected, `${c.ms}ms / ${c.status}`);
  }
  if (cycles.at(-1).expected === 'missing') assert.equal((await f.action(id, 1, 'read')).text, '内緒の最後の応答');
});

for (const engine of ['claude', 'codex']) for (const mode of ['read-failure', 'partial-completed', 'partial-timeout']) test(`A19実読取: ${engine} / errorと${mode}`, async t => {
  const f = fixture(t, engine); const cid = uuid(99);
  f.state.clock = Date.now(); f.state.record = { engine, conversationId: cid, definitionHash: 'same' };
  const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  const d = tickets(await f.read(id))[0];
  const dir = engine === 'claude' ? path.join(f.directory, 'projects', 'dummy') : path.join(f.directory, '2026', '12', '24');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/room-response', `${engine}.jsonl`), 'utf8')
    .replaceAll('123456abcdef', d.noReply.nonce).replaceAll(uuid(786), id);
  const file = path.join(dir, engine === 'claude' ? `${cid}.jsonl` : `rollout-test-${cid}.jsonl`);
  // 正常終了を示す行の途中で止め、後続の添付行だけが未完になるのを避ける。
  const boundary = rows.indexOf(engine === 'claude' ? '"stop_reason": "end_turn"' : '"type": "task_complete"');
  assert.ok(boundary > 0);
  fs.writeFileSync(file, mode === 'read-failure' ? rows : rows.slice(0, boundary), { mode: 0o600 });
  f.state.record.status = 'error'; f.state.canDeliver = false;
  const failingRead = mode === 'read-failure' ? t.mock.method(fs, 'readSync', () => { throw new Error('一時的な読取失敗'); }) : null;
  await f.room.pump();
  if (failingRead) { assert.equal(failingRead.mock.callCount(), 1); failingRead.mock.restore(); }
  assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  if (mode === 'partial-timeout') {
    f.state.clock += 299999; await f.room.pump();
    assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
    f.state.clock++; await f.room.pump();
    assert.equal(tickets(await f.read(id))[0].noReply.state, 'unknown');
  } else {
    if (mode === 'partial-completed') fs.appendFileSync(file, rows.slice(boundary));
    await f.room.pump();
    if (engine === 'claude') {
      assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
      await f.room.pump();
    }
    assert.equal(tickets(await f.read(id))[0].noReply.state, 'missing');
    assert.ok((await f.action(id, 1, 'read')).text);
  }
});

// #786 / A20: 共有する期限は、まとめ配達の全票で同じ周期に満了する。
for (const status of ['idle', 'error']) test(`A20まとめ配達: ${status}は299.999秒で全票watching、300秒で全票unknown`, async t => {
  const f = fixture(t); f.state.clock = Date.now();
  const id = (await f.post('@ハル 一つ目の相談')).thread;
  await f.post('@ハル 二つ目の相談', id); await f.room.pump();
  const initial = tickets(await f.read(id));
  assert.equal(initial.length, 2); assert.equal(initial[0].noReply.nonce, initial[1].noReply.nonce);
  assert.equal(f.state.deliveries.length, 1);
  // 終了証拠の無い再起動を挟み、運用時と同じpump入口から確認する。
  await f.restart(); f.state.canDeliver = status === 'idle'; f.state.record.status = status;
  await f.room.pump();
  f.state.clock += 299999; await f.room.pump();
  assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), ['watching', 'watching']);
  f.state.clock++; await f.room.pump();
  assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), ['unknown', 'unknown']);
});

for (const engine of ['claude', 'codex']) for (const outcome of ['missing', 'unknown']) test(`A20まとめ実読取: ${engine} / 400KBの後の${outcome}を全票へ同周期に反映`, async t => {
  const f = fixture(t, engine), cid = uuid(99);
  f.state.record = { engine, conversationId: cid, definitionHash: 'same' };
  const id = (await f.post('@ハル 一つ目の相談')).thread;
  await f.post('@ハル 二つ目の相談', id); await f.room.pump();
  const original = tickets(await f.read(id));
  assert.equal(original.length, 2); assert.equal(original[0].noReply.nonce, original[1].noReply.nonce);
  const dir = engine === 'claude' ? path.join(f.directory, 'projects', 'dummy') : path.join(f.directory, '2026', '12', '24');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/room-response', `${engine}.jsonl`), 'utf8')
    .replaceAll('123456abcdef', original[0].noReply.nonce).replaceAll(uuid(786), id);
  const file = path.join(dir, engine === 'claude' ? `${cid}.jsonl` : `rollout-test-${cid}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'padding', text: 'x'.repeat(400000) }) + '\n' + (outcome === 'missing' ? rows : '{broken\n'), { mode: 0o600 });
  await f.restart();
  // 一周期256 KiBを票数倍にせず、次周期で両票を一緒に確定する。
  await f.room.pump();
  assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), ['watching', 'watching']);
  await f.room.pump();
  if (engine === 'claude' && outcome === 'missing') {
    assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), ['watching', 'watching']);
    await f.room.pump();
  }
  const finished = tickets(await f.read(id));
  assert.deepEqual(finished.map(d => d.noReply.state), [outcome, outcome]);
  if (outcome === 'missing') {
    assert.ok(finished.every(d => d.noReply.conversationId === cid && d.noReply.fileIdentity));
    assert.equal(finished[0].noReply.fileIdentity, finished[1].noReply.fileIdentity);
    assert.ok((await f.action(id, 1, 'read')).text); assert.ok((await f.action(id, 2, 'read')).text);
  }
});

for (const seqs of [[1], [1, 2]]) test(`A20まとめ配達: ${seqs.join(',')}だけ頼み直しても他票と新しい相談を混同しない`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 一つ目の相談')).thread;
  await f.post('@ハル 二つ目の相談', id); await f.room.pump();
  f.state.result = 'missing'; await f.room.pump();
  const oldNonce = tickets(await f.read(id))[0].noReply.nonce;
  for (const seq of seqs) assert.equal((await f.action(id, seq, 'retry')).ok, true);
  assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), [ 'queued', seqs.length === 2 ? 'queued' : 'missing' ]);
  f.state.result = 'watching';
  for (const seq of seqs) {
    await f.room.pump();
    const ds = tickets(await f.read(id));
    assert.equal(ds[seq - 1].noReply.state, 'watching');
    assert.notEqual(ds[seq - 1].noReply.nonce, oldNonce);
    assert.equal(ds[seq - 1].noReply.attempt, 2);
    if (seqs.length === 1) { assert.equal(ds[1].noReply.state, 'missing'); assert.equal(ds[1].noReply.nonce, oldNonce); assert.equal(ds[1].noReply.attempt, 1); }
  }
  if (seqs.length === 2) assert.notEqual(tickets(await f.read(id))[0].noReply.nonce, tickets(await f.read(id))[1].noReply.nonce);
  // 前の投稿を保存しても、まだ配達していない別世代の相談は解決しない。
  await f.post('@ハル 三つ目の相談', id);
  await f.post('まとめて相談への返事', id, haru);
  assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), ['resolved', 'resolved']);
  await f.room.pump();
  assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), ['resolved', 'resolved', 'watching']);
  assert.equal(f.state.deliveries.length, 2 + seqs.length);
});

test('A20まとめ配達: Enter前の投稿では全票を解決せず、送信後の投稿で全票を解決する', async t => {
  const f = fixture(t), id = (await f.post('@ハル 一つ目の相談')).thread;
  await f.post('@ハル 二つ目の相談', id);
  let posting;
  f.state.beforeSubmit = () => { posting = f.post('前の作業への返事', id, haru); };
  f.state.hook = () => posting;
  await f.room.pump();
  assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), ['watching', 'watching']);
  await f.post('今回の相談への返事', id, haru);
  assert.deepEqual(tickets(await f.read(id)).map(d => d.noReply.state), ['resolved', 'resolved']);
});

// #786 C2: 画面の古い操作と保存失敗を、投稿の失敗として案内しない。
for (const action of ['read', 'retry', 'dismiss', 'pane']) test(`C2: 解決済みの${action}は状態変更を伝える`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  await f.post('返事', id, haru);
  const result = await f.action(id, 1, action);
  assert.equal(result.ok, false);
  assert.equal(result.message, '操作できませんでした。表示の内容が変わりました。');
});
for (const action of ['retry', 'dismiss']) test(`C2: ${action}の保存失敗は操作の失敗を伝える`, async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  const mock = t.mock.method(f.files, 'save', async () => { throw new Error('保存失敗'); });
  const result = await f.action(id, 1, action); mock.mock.restore();
  assert.equal(result.ok, false);
  assert.equal(result.message, '操作できませんでした。記録を保存できませんでした。もう一度試してください。');
});

for (const ending of ['text', 'thinking-only', 'thinking-null']) test(`C1観測票: ${ending}を全票へ反映しhasTextを早まって保存しない`, async t => {
  const f = fixture(t, 'claude'), cid = uuid(99);
  f.state.clock = Date.now();
  const id = (await f.post('@ハル 一件目')).thread; await f.post('@ハル 二件目', id); await f.room.pump();
  const ticket = tickets(await f.read(id))[0].noReply;
  const dir = path.join(f.directory, 'projects', 'dummy'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${cid}.jsonl`);
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/room-response/claude.jsonl'), 'utf8')
    .replaceAll('123456abcdef', ticket.nonce).replaceAll(uuid(786), id).trim().split('\n').map(JSON.parse);
  const index = rows.findIndex(e => e.uuid === 'id-thinking');
  if (ending === 'thinking-null') rows[index].message.stop_reason = null;
  fs.writeFileSync(file, rows.slice(0, index + 1).map(JSON.stringify).join('\n') + '\n', { mode: 0o600 });
  f.state.canDeliver = false; await f.room.pump(); await f.room.pump();
  assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'watching' && !d.noReply.hasText));
  if (ending === 'text') {
    const suffix = rows.slice(index + 1).map(JSON.stringify).join('\n') + '\n';
    fs.appendFileSync(file, suffix.slice(0, -10));
    f.state.canDeliver = true; await f.room.pump(); await f.room.pump();
    assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'watching' && !d.noReply.hasText));
    fs.appendFileSync(file, suffix.slice(-10)); await f.room.pump();
    assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'watching'));
  }
  f.state.canDeliver = true; await f.room.pump();
  if (ending === 'thinking-only') { f.state.clock += 5000; await f.room.pump(); }
  const expected = ending === 'thinking-null' ? 'watching' : 'missing';
  assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === expected && !!d.noReply.hasText === (ending === 'text')));
  assert.equal((await f.action(id, 1, 'read')).text || null, ending === 'text' ? 'ダミーの応答です。' : null);
});

test('C1/A19: 5分の期限ちょうどに読めた終了候補は次周期の確定を一度待つ', async t => {
  const f = fixture(t, 'claude'), cid = uuid(99);
  f.state.clock = Date.now(); const id = (await f.post('@ハル 相談')).thread; await f.room.pump();
  await f.room.pump(); const ticket = tickets(await f.read(id))[0].noReply;
  f.state.clock += 300000;
  const dir = path.join(f.directory, 'projects', 'dummy'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/room-response/claude.jsonl'), 'utf8')
    .replaceAll('123456abcdef', ticket.nonce).replaceAll(uuid(786), id);
  fs.writeFileSync(path.join(dir, `${cid}.jsonl`), rows, { mode: 0o600 });
  await f.room.pump(); assert.equal(tickets(await f.read(id))[0].noReply.state, 'watching');
  await f.room.pump(); assert.equal(tickets(await f.read(id))[0].noReply.state, 'missing');
  assert.equal(tickets(await f.read(id))[0].noReply.hasText, true);
});

// #786 C3: 実際の配達・観測・展開の入口を、同じ会話ファイルにつなぐ。
function responseLog(f) {
  const dir = path.join(f.directory, 'projects', 'dummy'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${uuid(99)}.jsonl`); fs.writeFileSync(file, '', { mode: 0o600 });
  let serial = 0, parentUuid = null;
  const append = entry => {
    const next = { uuid: `c3-${++serial}`, parentUuid, ...entry }; parentUuid = next.uuid;
    fs.appendFileSync(file, JSON.stringify(next) + '\n');
  };
  return {
    append,
    prompt: text => append({ type: 'user', message: { content: text } }),
    answer: (text, stop_reason = 'end_turn') => append({ type: 'assistant', message: { id: `answer-${serial}`, stop_reason, content: [{ type: 'text', text }] } }),
  };
}
test('C3実入口: 別スレッドの連続配達で最初の本文を確定し、次の相談・手入力後も展開できる', async t => {
  const f = fixture(t, 'claude'), log = responseLog(f);
  f.state.clock = Date.now();
  const first = (await f.post('@ハル 最初の相談')).thread;
  f.state.clock++;
  const second = (await f.post('@ハル 別スレッドの相談')).thread;
  let delivery = 0;
  f.state.hook = () => { log.prompt(f.state.deliveries.at(-1).text); log.answer(++delivery === 1 ? '最初だけの本文' : '次の相談の本文'); };
  await f.room.pump(); assert.equal(f.state.deliveries.length, 1);
  await f.room.pump(); assert.equal(f.state.deliveries.length, 2);
  assert.notEqual(tickets(await f.read(first))[0].noReply.nonce, tickets(await f.read(second))[0].noReply.nonce);
  await f.room.pump();
  const initial = tickets(await f.read(first))[0];
  assert.equal(initial.noReply.state, 'missing'); assert.equal(initial.noReply.hasText, true);
  assert.equal((await f.action(first, 1, 'read')).text, '最初だけの本文');
  // missing の確定後にも、別相談と手入力を追記する。
  f.state.clock++; await f.post('@ハル さらに別の相談'); await f.room.pump();
  log.prompt('手入力の相談'); log.answer('手入力への返事'); await f.room.pump();
  assert.equal((await f.action(first, 1, 'read')).text, '最初だけの本文');
  await f.restart();
  assert.equal((await f.action(first, 1, 'read')).text, '最初だけの本文');
});

for (const candidate of [false, true]) for (const boundary of ['user', 'queued_command', 'assistant', 'compact_boundary', 'api_error']) test(`C3実入口: 処理中の${boundary} / 終了候補=${candidate}`, async t => {
  const f = fixture(t, 'claude'), log = responseLog(f);
  const id = (await f.post('@ハル 相談')).thread;
  f.state.hook = () => { log.prompt(f.state.deliveries.at(-1).text); log.answer('対象の本文', candidate ? 'end_turn' : null); };
  await f.room.pump();
  f.state.canDeliver = false;
  if (boundary === 'user') log.prompt('別の相談');
  else if (boundary === 'queued_command') log.append({ type: 'attachment', attachment: { type: 'queued_command', prompt: '別の相談' } });
  else if (boundary === 'assistant') log.answer('別IDの本文');
  else log.append({ type: 'system', subtype: boundary });
  await f.room.pump(); await f.room.pump();
  // 終了候補があっても処理中には観測票を missing にしない。
  const waiting = candidate || ['api_error', 'assistant'].includes(boundary);
  assert.equal(tickets(await f.read(id))[0].noReply.state, waiting ? 'watching' : 'unknown');
  f.state.canDeliver = true;
  await f.room.pump(); await f.room.pump();
  const expected = boundary === 'api_error' ? 'watching' : candidate || boundary === 'assistant' ? 'missing' : 'unknown';
  assert.equal(tickets(await f.read(id))[0].noReply.state, expected);
  if (candidate && expected === 'missing') assert.equal((await f.action(id, 1, 'read')).text, boundary === 'assistant' ? '別IDの本文' : '対象の本文');
});

// A22: 実際の配達入口から、CLIの継続・Stopフック・裏の完了通知を再現する。
for (const route of ['thinking', 'stop-hook', 'notification']) for (const late of [false, true]) test(`A22実入口: ${route} / 確定後の追記=${late}`, async t => {
  const f = fixture(t, 'claude'), log = responseLog(f);
  f.state.clock = Date.now();
  const id = (await f.post('@ハル 一件目')).thread; await f.post('@ハル 二件目', id);
  f.state.hook = () => {
    log.prompt(f.state.deliveries.at(-1).text);
    if (route === 'thinking') log.append({ type: 'assistant', message: { id: 'thought', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'ダミー' }] } });
    else log.answer('途中の本文');
  };
  await f.room.pump(); await f.room.pump();
  if (late) {
    f.state.clock += 5000; await f.room.pump();
    assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'missing'));
    if (route === 'thinking') assert.ok(tickets(await f.read(id)).every(d => !d.canReadResponse));
  }
  f.state.canDeliver = false;
  if (route === 'thinking') {
    log.append({ type: 'attachment', attachment: { type: 'hook_success' } });
    log.append({ type: 'system', subtype: 'stop_hook_summary' });
  } else if (route === 'stop-hook') log.append({ type: 'user', isMeta: true, message: { content: '差し戻し' } });
  else log.append({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: '完了' } });
  await f.room.pump(); await f.room.pump();
  if (!late) assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'watching'));
  // Stopフック中に入力欄が一瞬待機と判定されても、5秒の猶予を取る。
  if (!late && route !== 'notification') {
    f.state.canDeliver = true; await f.room.pump(); await f.room.pump();
    assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'watching'));
    f.state.canDeliver = false;
  }
  log.answer('最後の本文'); await f.room.pump();
  f.state.canDeliver = true; await f.room.pump(); await f.room.pump();
  assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'missing' && d.noReply.hasText && d.canReadResponse));
  assert.equal((await f.action(id, 1, 'read')).text, '最後の本文');
  // 次の相談・手入力を足しても対象の本文は変わらない。
  f.state.clock++; await f.post('@ハル 別スレッド'); await f.room.pump();
  log.prompt('手入力'); log.answer('手入力への返事'); await f.room.pump();
  assert.equal((await f.action(id, 1, 'read')).text, '最後の本文');
  await f.restart(); assert.ok(tickets(await f.read(id)).every(d => d.canReadResponse));
  assert.equal((await f.action(id, 2, 'read')).text, '最後の本文');
});

test('A22思考のみ: 4999msは待ち、5000msで全票を確定する', async t => {
  const f = fixture(t, 'claude'), log = responseLog(f); f.state.clock = Date.now();
  const id = (await f.post('@ハル 一件目')).thread; await f.post('@ハル 二件目', id);
  f.state.hook = () => { log.prompt(f.state.deliveries.at(-1).text); log.append({ type: 'assistant', message: { id: 'only', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'ダミー' }] } }); };
  await f.room.pump(); await f.room.pump();
  f.state.clock += 4999; await f.room.pump(); assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'watching'));
  f.state.clock++; await f.room.pump(); assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'missing' && !d.noReply.hasText));
});
test('A22 API失敗: 終了候補を取り消し、5分後は全票unknown', async t => {
  const f = fixture(t, 'claude'), log = responseLog(f); f.state.clock = Date.now();
  const id = (await f.post('@ハル 一件目')).thread; await f.post('@ハル 二件目', id);
  f.state.hook = () => { log.prompt(f.state.deliveries.at(-1).text); log.answer('途中'); log.append({ type: 'system', subtype: 'api_error' }); };
  await f.room.pump(); await f.room.pump();
  f.state.clock += 299999; await f.room.pump(); assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'watching'));
  f.state.clock++; await f.room.pump(); assert.ok(tickets(await f.read(id)).every(d => d.noReply.state === 'unknown' && !d.canReadResponse));
});

// #786 U5: 仕様の理由表を組み合わせ、優先順位と以前の可否を同時に検証する。
const retryMessages = {
  blocked: '常駐に停止の指示を出しているか、スレッドが一時停止中か、上限のため頼み直せません。',
  deleted: name => `${name}は登録から削除されているため、頼み直せません。`,
  restarted: name => `${name}の停止前の発言には、返事を頼み直せません。ペインで様子を確かめるか、@${name} を付けて新しく発言してください。`,
};
for (let mask = 0; mask < 128; mask++) test(`U5: 理由表と重複優先順 ${mask}`, async t => {
  const [threadStopped, limited, stopped, atLimit, unreadable, deleted, mismatched] = Array.from({ length: 7 }, (_, i) => !!(mask & (1 << i)));
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  await f.restart(async files => {
    const thread = await files.read(id);
    thread.stopped = threadStopped; thread.limitReached = limited;
    if (threadStopped) thread.stoppedAt = Date.now();
    if (limited) thread.limitReachedAtRounds = 10;
    if (atLimit) thread.deliveries[0].noReply.attempt = 99;
    await files.save(thread);
  });
  f.state.stopped = stopped; f.state.definitionsUnavailable = unreadable;
  if (deleted) f.state.agents = [];
  if (mismatched) f.state.stop++;
  const expected = threadStopped || limited || atLimit || unreadable || (!deleted && stopped) ? retryMessages.blocked
    : deleted ? retryMessages.deleted('ハル') : mismatched ? retryMessages.restarted('ハル') : '';
  // 人向けデータを読む前の画面からの操作でも、最新の理由を返す。
  const action = await f.action(id, 1, 'retry');
  const previouslyAllowed = !threadStopped && !limited && !stopped && !atLimit && !unreadable && !deleted && !mismatched;
  assert.equal(action.ok, previouslyAllowed);
  if (action.ok) return;
  assert.equal(action.message, expected);
  const d = tickets(await f.read(id))[0];
  assert.equal(d.retryAllowed, previouslyAllowed); assert.equal(d.retryReason, expected);
  // 人向けの付加情報が保存・常駐向けの読み取りや一覧へ漏れない。
  for (const result of [await f.files.read(id), await f.room.readForResident(id), await f.room.listForResident()]) {
    assert.doesNotMatch(JSON.stringify(result), /retryReason|retryAllowed|頼み直せません/);
  }
});
test('U5: 頼める発言には理由が無く、現在の表示名を拒否文でも使う', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  let d = tickets(await f.read(id))[0]; assert.equal(d.retryAllowed, true); assert.equal(d.retryReason, '');
  f.state.agents[0].name = '<ハル>&"'; f.state.stop++;
  d = tickets(await f.read(id))[0];
  assert.equal(d.residentName, '<ハル>&"'); assert.equal(d.retryReason, retryMessages.restarted(d.residentName));
  assert.equal((await f.action(id, 1, 'retry')).message, d.retryReason);
});
test('U5: 受付済みの読み取り・頼み直しも終了処理中なら理由1を優先する', async t => {
  const f = fixture(t), id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  f.state.stop++; f.state.agents = [];
  const reading = f.read(id), action = f.action(id, 1, 'retry'), closing = f.room.close();
  const d = tickets(await reading)[0];
  assert.equal(d.retryAllowed, false); assert.equal(d.retryReason, retryMessages.blocked);
  assert.deepEqual(await action, { ok: false, message: retryMessages.blocked }); await closing;
  assert.deepEqual(await f.action(id, 1, 'retry'), { ok: false, message: retryMessages.blocked });
});

test('#796 再依頼の専用起点は送信直前の観測更新と未送信復帰で動かず、通知済みも保持する', async t => {
  const f = fixture(t); f.state.clock = 1000;
  const id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  const original = (await f.read(id)).deliveries[0].at;
  f.state.clock = 900000;
  assert.equal((await f.action(id, 1, 'retry')).ok, true);
  f.state.canDeliver = false; f.state.deliveryReason = 'waiting'; await f.room.pump();
  let d = (await f.read(id)).deliveries[0];
  assert.equal(d.at, original); assert.equal(d.deliveryWaitAt, 900000);
  f.state.clock = 1200000; assert.deepEqual(await f.room.claimDelayNotifications(), []);
  f.state.clock++; assert.equal((await f.room.claimDelayNotifications()).length, 1);
  f.state.clock += 1000; f.state.canDeliver = true; f.state.outcome = { status: 'not-sent', reason: 'input-not-empty' };
  await f.room.pump(); d = (await f.read(id)).deliveries[0];
  assert.equal(d.deliveryWaitAt, 900000); assert.notEqual(d.noReply.requestedAt, d.deliveryWaitAt);
  assert.equal(d.waitReason, 'input-not-empty'); assert.deepEqual(await f.room.claimDelayNotifications(), []);
  await f.restart(); f.state.canDeliver = false; await f.room.pump();
  assert.deepEqual(await f.room.claimDelayNotifications(), []);
});

test('#817 一時停止・再開の応答は会話ログを読まず、本文の読み取りでだけ読む', async t => {
  const f = fixture(t); const id = (await f.post('@ハル 相談')).thread;
  await f.room.pump(); f.state.result = 'missing'; await f.room.pump();
  const logs = [];
  const thread = await f.read(id);
  assert.equal(tickets(thread)[0].canReadResponse, true);
  f.watch(name => logs.push(name));
  for (const operation of ['pause', 'resume', 'resume']) {
    const { snapshot } = await f.room[operation](id);
    assert.equal(tickets(snapshot.thread)[0].noReply.hasText, true);
    assert.equal('canReadResponse' in tickets(snapshot.thread)[0], false);
    assert.deepEqual(logs, [], operation);
  }
  assert.equal(tickets(await f.read(id))[0].canReadResponse, true);
  assert.deepEqual(logs, ['read', 'available']);
});
