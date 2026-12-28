'use strict';
// 相談ルーム（#734）の保存: 一覧と未読の索引・容量の予約・相談ルームの所有権を確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createRoomFiles, MAX_WRITE_BYTES } = require('../utils/residentRoomFiles');
const { createResidentRoom } = require('../utils/residentRoom');

const AGENTS = [{ id: 'wada', name: '和田' }, { id: 'ueki', name: 'Ueki' }, { id: 'ando', name: '安藤' }];
const uuidOf = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const resident = (id, name) => ({ kind: 'resident', id, name });
const human = { kind: 'human' };

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-room-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// 起動のたびに保存先から読み直す相談ルーム。read の回数を数えられる。
function launcher(t, directory = tempDirectory(t)) {
  const state = { stopped: new Set(), delivered: [], outcome: { status: 'delivered' }, time: 1_000, uuid: 0, reads: [], files: null };
  const start = (overrides = {}) => {
    state.files?.releaseOwnership();
    state.files?.close();
    const files = createRoomFiles(directory);
    const read = files.read;
    files.read = id => { state.reads.push(id); return read(id); };
    state.files = files;
    return createResidentRoom({ files, listDefinitions: () => ({ agents: AGENTS }), isStopped: id => state.stopped.has(id), canDeliver: async () => ({ ok: true, reason: null }),
      deliver: async (id, text) => { state.delivered.push({ id, text }); return state.outcome; }, maxRounds: () => 10, now: () => (state.time += 1), uuid: () => uuidOf(++state.uuid),
      autoPump: false, warn: () => {}, retryOwnershipMs: 0, ...overrides });
  };
  t.after(async () => { state.files?.releaseOwnership(); await state.files?.close(); });
  return { state, start, directory, folder: path.join(directory, 'resident-agents') };
}
const countedBytes = (folder, id) => fs.statSync(path.join(folder, `room-${id}.json`)).size;

// ---- 容量の予約 -------------------------------------------------------------------------------

// スレッドを、受け付けられる限界まで埋める。大きい発言から小さい発言へ順に試し、最後は 1 文字の発言まで受け付ける（空きを最小にする）。
async function fillToLimit(room, threadId, { author, mention }) {
  let accepted = 0;
  for (let size = 2650; size >= 1; size = Math.floor(size / 2)) {
    for (let guard = 0; guard < 700; guard += 1) {
      const result = await room.post({ author, threadId, text: `${mention} ${'あ'.repeat(size)}` });
      if (!result.ok) { assert.equal(result.reason, 'thread-full'); break; }
      accepted += 1;
    }
  }
  return accepted;
}

test('容量: 上限の直前まで投稿を受け付けても、受け付けた発言の配達の遷移・結果の保存・再起動後の読み直しができる', async t => {
  const L = launcher(t);
  const room = L.start();
  const first = await room.post({ author: human, text: '@和田 @安藤 最初の発言' });
  assert.equal(first.ok, true);
  const accepted = await fillToLimit(room, first.thread, { author: resident('ueki', 'Ueki'), mention: '@和田 @安藤' });
  assert.ok(accepted > 100);
  assert.equal((await room.post({ author: human, threadId: first.thread, text: '@和田 ' + 'あ'.repeat(500) })).reason, 'thread-full', '上限で断る');
  assert.ok(countedBytes(L.folder, first.thread) <= MAX_WRITE_BYTES);
  // 受け付けた発言は、未読のまま配達を塞がない。保存の失敗（メモリだけの状態・再試行）が出ない。
  const warnings = [];
  const again = L.start({ warn: message => warnings.push(message) });
  for (let round = 0; round < 40; round += 1) await again.pump();
  const afterDelivery = (await again.readFull(first.thread)).thread;
  assert.equal(warnings.length, 0, `配達の遷移・結果の保存が失敗しない: ${warnings.join(',')}`);
  assert.ok(afterDelivery.deliveries.every(item => item.state === 'delivered'), '受け付けた発言がすべて届いた');
  assert.equal(afterDelivery.messages.length, accepted + 1);
  const restarted = L.start();
  assert.ok((await restarted.readFull(first.thread)).thread.deliveries.every(item => item.state === 'delivered'), '再起動後も読み直せる');
});

test('容量: 上限の直前でも、人はスレッドを止められる。止めた結果も、再起動後に読み直せる', async t => {
  const L = launcher(t);
  const room = L.start();
  const first = await room.post({ author: human, text: '@和田 @Ueki @安藤 最初の発言' });
  await fillToLimit(room, first.thread, { author: resident('ueki', 'Ueki'), mention: '@和田 @安藤' });
  const stopped = await room.pause(first.thread);
  assert.deepEqual([stopped.ok, stopped.stopped], [true, true], '上限の直前でも停止を保存できる');
  assert.ok(countedBytes(L.folder, first.thread) <= MAX_WRITE_BYTES);
  const restarted = L.start();
  const thread = (await restarted.readFull(first.thread)).thread;
  assert.equal(thread.stopped, true);
  assert.ok(thread.deliveries.every(item => item.state === 'dropped' && item.reason === 'thread-stopped'));
});

test('容量: 配達の結果（unconfirmed・理由・時刻）も、上限の直前で保存できる', async t => {
  const L = launcher(t);
  const room = L.start();
  const first = await room.post({ author: human, text: '@和田 最初の発言' });
  await fillToLimit(room, first.thread, { author: human, mention: '@和田' });
  L.state.outcome = { status: 'unconfirmed' };
  await room.pump();
  const thread = (await room.readFull(first.thread)).thread;
  assert.ok(thread.deliveries.some(item => item.state === 'unconfirmed' && item.reason === 'unconfirmed'), '結果を保存できた');
  assert.ok(countedBytes(L.folder, first.thread) <= MAX_WRITE_BYTES);
});

// ---- 一覧と未読の索引 --------------------------------------------------------------------------

async function seedThreads(L, count, { unreadIn = [] } = {}) {
  const room = L.start();
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const unread = unreadIn.includes(index);
    const result = await room.post({ author: unread ? resident('ueki', 'Ueki') : human, text: `${unread ? '@和田 ' : ''}スレッド ${index}` });
    ids.push(result.thread);
    await room.post({ author: human, threadId: result.thread, text: `追記 ${index}` });
  }
  return ids;
}

test('索引: 再起動後の一覧と、未読の無い周期の配達は、スレッドの本文を読まない', async t => {
  const L = launcher(t);
  await seedThreads(L, 6);
  const room = L.start();
  L.state.reads.length = 0;
  const listed = await room.list();
  assert.equal(listed.threads.length, 6);
  assert.deepEqual(listed.threads.map(item => item.messageCount), [2, 2, 2, 2, 2, 2]);
  for (let round = 0; round < 3; round += 1) await room.pump();
  assert.deepEqual(L.state.reads, [], '一覧・周期の配達（未読なし）は本文を読まない');
  assert.equal(L.state.delivered.length, 0);
});

test('索引: 未読の発言は、起動し直したあとも自動で届く。届けるスレッドの本文だけを読み、無関係なスレッドは展開しない', async t => {
  const L = launcher(t);
  const ids = await seedThreads(L, 5, { unreadIn: [3] });
  const room = L.start();
  L.state.reads.length = 0;
  await room.pump();
  assert.deepEqual(L.state.delivered.map(item => item.id), ['wada'], '再起動後、人が操作しなくても未読が届く');
  assert.ok(L.state.delivered[0].text.includes('スレッド 3'));
  assert.deepEqual([...new Set(L.state.reads)], [ids[3]], '届けたスレッドだけを読む');
  // 1 件の閲覧・投稿でも、そのスレッドだけを読む。
  const other = L.start();
  L.state.reads.length = 0;
  assert.equal((await other.readFull(ids[1])).ok, true);
  assert.equal((await other.post({ author: human, threadId: ids[2], text: '追記' })).ok, true);
  assert.deepEqual([...new Set(L.state.reads)].sort(), [ids[1], ids[2]].sort());
});

const sidecarOf = (L, id) => path.join(L.folder, `room-${id}.index.json`);

test('索引: スレッドごとの要約が無い・壊れている・古い（保存のあとで要約の更新前に終了した）ときは、本文から作り直し、未読を失わない', async t => {
  const L = launcher(t);
  const ids = await seedThreads(L, 4, { unreadIn: [1] });
  assert.ok(fs.existsSync(sidecarOf(L, ids[1])));
  assert.equal(fs.statSync(sidecarOf(L, ids[1])).mode & 0o777, 0o600);
  // 1) 要約が無い。
  for (const id of ids) fs.rmSync(sidecarOf(L, id));
  let room = L.start();
  assert.equal((await room.list()).threads.length, 4);
  await room.pump();
  assert.deepEqual(L.state.delivered.map(item => item.id), ['wada']);
  assert.ok(fs.existsSync(sidecarOf(L, ids[1])), '作り直した要約を保存する');
  // 2) 要約が壊れている（JSON でない・形が違う）。
  for (const broken of ['{壊れた', JSON.stringify({ version: 1, id: ids[1], unread: 5 }), JSON.stringify({ version: 2 })]) {
    fs.writeFileSync(sidecarOf(L, ids[1]), broken, { mode: 0o600 });
    room = L.start();
    assert.equal((await room.list()).threads.length, 4, broken.slice(0, 20));
  }
  // 3) 古い: スレッドを別の方法で書き換えた（要約の指紋と合わない）。
  const file = path.join(L.folder, `room-${ids[0]}.json`);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.messages.push({ seq: 3, at: 99_999, author: { kind: 'human', name: '利用者' }, text: '要約より新しい', mentions: [{ name: '安藤', id: 'ando', status: 'queued' }], counted: false });
  stored.deliveries.push({ key: 'm3:ando', to: 'ando', kind: 'message', seq: 3, state: 'unread', at: 99_999 });
  stored.updatedAt = 99_999;
  fs.writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
  L.state.delivered.length = 0;
  room = L.start();
  assert.equal((await room.list()).threads.find(item => item.id === ids[0]).messageCount, 3, '指紋の合わないスレッドは本文から作り直す');
  await room.pump();
  assert.deepEqual(L.state.delivered.map(item => item.id), ['ando'], '要約より新しい未読も届く');
  // 4) 本文が無くなったスレッドは外し、残った要約は片付ける。
  fs.rmSync(path.join(L.folder, `room-${ids[2]}.json`));
  assert.equal((await L.start().list()).threads.some(item => item.id === ids[2]), false);
  assert.equal(fs.existsSync(sidecarOf(L, ids[2])), false);
});

test('索引: 要約は本文の写しにすぎない。未読があると書かれていても、本文に未読が無ければ何も届けず、本文を正として直す', async t => {
  const L = launcher(t);
  const ids = await seedThreads(L, 2);
  const file = sidecarOf(L, ids[0]);
  const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
  summary.unread = [{ to: 'wada', at: 5 }];
  fs.writeFileSync(file, JSON.stringify(summary), { mode: 0o600 });
  const room = L.start();
  await room.pump();
  await room.pump();
  assert.equal(L.state.delivered.length, 0, '本文に無い未読は届けない');
});

test('索引: 本文に未読が無い古い要約が先頭にあっても、あとの宛先の未読は待たされない（宛先・状態は本文で確かめる）', async t => {
  const L = launcher(t);
  const ids = await seedThreads(L, 3, { unreadIn: [2] });
  const file = sidecarOf(L, ids[0]);
  const summary = JSON.parse(fs.readFileSync(file, 'utf8'));
  summary.unread = [{ to: 'wada', at: 1 }]; // 本文には無い未読（宛先は同じ wada、時刻は一番古い）
  fs.writeFileSync(file, JSON.stringify(summary), { mode: 0o600 });
  const room = L.start();
  await room.pump();
  assert.deepEqual(L.state.delivered.map(item => item.id), ['wada'], '本文で確かめた未読が、同じ周期で届く');
  assert.ok(L.state.delivered[0].text.includes('スレッド 2'));
});

test('索引: 要約を採用する前にも、スレッドのファイルの形式・持ち主・アクセス権を確かめる。保存のあとで権限が広がったスレッドは、再起動後の一覧にも配達にも出ない', async t => {
  const L = launcher(t);
  const ids = await seedThreads(L, 3, { unreadIn: [1] });
  fs.chmodSync(path.join(L.folder, `room-${ids[1]}.json`), 0o644); // 未読のあるスレッドの権限を広げる
  let room = L.start();
  const listed = await room.list();
  assert.deepEqual(listed.threads.map(item => item.id).sort(), [ids[0], ids[2]].sort());
  assert.deepEqual(listed.corrupt, [ids[1]]);
  await room.pump();
  assert.equal(L.state.delivered.length, 0, '権限の広いスレッドの未読は届けない');
  assert.equal((await room.readFull(ids[1])).reason, 'thread-corrupt');
  // 通常のファイルでないもの（リンク）も同じ。
  fs.chmodSync(path.join(L.folder, `room-${ids[1]}.json`), 0o600);
  fs.rmSync(path.join(L.folder, `room-${ids[2]}.json`));
  fs.symlinkSync(path.join(L.folder, `room-${ids[0]}.json`), path.join(L.folder, `room-${ids[2]}.json`));
  room = L.start();
  assert.deepEqual((await room.list()).threads.map(item => item.id).sort(), [ids[0], ids[1]].sort());
  // 要約のファイルが他人に読める・リンクのときは、要約を使わず本文から作り直す。
  fs.chmodSync(sidecarOf(L, ids[0]), 0o644);
  fs.rmSync(sidecarOf(L, ids[1]));
  fs.writeFileSync(path.join(L.directory, 'outside.json'), '{}');
  fs.symlinkSync(path.join(L.directory, 'outside.json'), sidecarOf(L, ids[1]));
  assert.deepEqual((await L.start().list()).threads.map(item => item.id).sort(), [ids[0], ids[1]].sort());
});

// ---- 所有権 ------------------------------------------------------------------------------------

test('所有権: 二つの起動が同じ保存先を使うとき、取れなかった起動は、すべての入口が理由つきの利用不可を返し、配達を始めない。取れた起動の記録は壊れない', async t => {
  const directory = tempDirectory(t);
  const firstLauncher = launcher(t, directory);
  const secondLauncher = launcher(t, directory);
  const owner = firstLauncher.start();
  const posted = await owner.post({ author: human, text: '@和田 最初の発言' });
  assert.equal(posted.ok, true);
  const other = secondLauncher.start();
  const unavailable = (result, operation) => { assert.equal(result.ok, false, operation); assert.equal(result.reason, 'room-owned-elsewhere', operation); assert.ok(result.message.includes('別に起動している'), operation); };
  unavailable((await other.post({ author: human, text: '二つ目の起動からの投稿' })), 'post');
  unavailable((await other.post({ author: resident('ueki', 'Ueki'), threadId: posted.thread, text: '返事' })), 'post (resident)');
  unavailable((await other.list()), 'list');
  unavailable((await other.listForResident()), 'listForResident');
  unavailable((await other.readFull(posted.thread)), 'readFull');
  unavailable((await other.readForResident(posted.thread)), 'readForResident');
  unavailable((await other.pause(posted.thread)), 'pause');
  await other.pump();
  assert.equal(secondLauncher.state.delivered.length, 0, '取れなかった起動は配達を始めない');
  assert.equal((await owner.readFull(posted.thread)).thread.messages.length, 1);
  await owner.pump();
  assert.deepEqual(firstLauncher.state.delivered.map(item => item.id), ['wada'], '取れた起動は配達する');
  assert.equal((await owner.readFull(posted.thread)).thread.deliveries[0].state, 'delivered');
  // 取れた起動が手放せば（終了すれば）、もう一方が取り直して使える。
  firstLauncher.state.files.releaseOwnership();
  assert.equal((await other.readFull(posted.thread)).ok, true);
  assert.equal((await other.post({ author: human, threadId: posted.thread, text: '引き継いだ起動の投稿' })).ok, true);
});

// 別プロセスが所有権を握る。標準入力が閉じる・終了させられるまで握り続け、子プロセス（ペインの CLI に当たる）を残して終われる。
const HOLDER = `
const { createRoomFiles } = require(process.argv[1]);
const files = createRoomFiles(process.argv[2]);
const result = files.acquireOwnership();
console.log(JSON.stringify(result));
if (process.argv[3] === 'child') { const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true }); child.unref(); console.log('CHILD ' + child.pid); }
setInterval(() => {}, 1000);
`;

function hold(directory, mode = '') {
  const child = spawn(process.execPath, ['-e', HOLDER, path.resolve(__dirname, '../utils/residentRoomFiles.js'), directory, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = [];
  let waiting = null;
  child.stdout.on('data', chunk => { lines.push(...chunk.toString().split('\n').filter(Boolean)); waiting?.(); });
  const line = index => new Promise(resolve => { const check = () => { if (lines.length > index) resolve(lines[index]); else waiting = check; }; check(); });
  return { child, line };
}
const exited = child => new Promise(resolve => { if (child.exitCode !== null || child.signalCode) resolve(); else child.once('exit', resolve); });

test('所有権: 別プロセスが握っている間は取れない（待たない）。異常終了（強制終了）すれば OS が放し、古いロックは残らない。子プロセスが残っていても放される', { skip: process.platform === 'win32' && '子プロセスの扱いが異なるため、Windows では別の確認が要る' }, async t => {
  const directory = tempDirectory(t);
  const holder = hold(directory, 'child');
  t.after(() => { try { holder.child.kill('SIGKILL'); } catch (_) { /* すでに終了 */ } });
  assert.deepEqual(JSON.parse(await holder.line(0)), { ok: true });
  const childPid = Number((await holder.line(1)).split(' ')[1]);
  t.after(() => { try { process.kill(childPid, 'SIGKILL'); } catch (_) { /* すでに終了 */ } });
  const mine = createRoomFiles(directory);
  t.after(() => mine.releaseOwnership());
  const startedAt = Date.now();
  assert.deepEqual(mine.acquireOwnership(), { ok: false, reason: 'owned-elsewhere' });
  assert.ok(Date.now() - startedAt < 1000, '待たずに断る');
  // 相談ルームとしても、別プロセスが握っている間は使えない。
  const L = launcher(t, directory);
  assert.equal((await L.start().post({ author: human, text: '投稿' })).reason, 'room-owned-elsewhere');
  assert.deepEqual(fs.existsSync(path.join(directory, 'resident-agents')) ? fs.readdirSync(path.join(directory, 'resident-agents')).filter(name => name.startsWith('room-') && name !== 'room-owner.lock') : [], [], '取れなかった起動は何も書かない');
  // 強制終了。握っていたプロセスの子（ペインの CLI に当たる）は生き残るが、ロックは受け継がれない。
  holder.child.kill('SIGKILL');
  await exited(holder.child);
  assert.doesNotThrow(() => process.kill(childPid, 0), '子プロセスは生きている');
  assert.deepEqual(mine.acquireOwnership(), { ok: true }, '異常終了のあとは、すぐ引き継げる');
  const next = hold(directory);
  t.after(() => { try { next.child.kill('SIGKILL'); } catch (_) { /* すでに終了 */ } });
  assert.deepEqual(JSON.parse(await next.line(0)), { ok: false, reason: 'owned-elsewhere' }, '今度は自分が握っている');
});

test('所有権: 二つの起動からの保存が競合しない。握れなかった起動が、握っている起動の保存済みの発言・停止を書き戻して消さない', async t => {
  const directory = tempDirectory(t);
  const first = launcher(t, directory);
  const second = launcher(t, directory);
  const a = first.start();
  const posted = await a.post({ author: resident('ueki', 'Ueki'), text: '@和田 相談です' });
  const b = second.start();
  // 取れなかった側の周期処理（pump）と、人向けの入口からの保存は、何も書かない。
  await b.pump();
  await b.pause(posted.thread);
  await b.post({ author: human, threadId: posted.thread, text: '取れなかった側からの投稿' });
  await a.post({ author: resident('wada', '和田'), threadId: posted.thread, text: '@Ueki 了解です' });
  assert.equal((await a.pause(posted.thread)).ok, true);
  await b.pump();
  const stored = JSON.parse(fs.readFileSync(path.join(first.folder, `room-${posted.thread}.json`), 'utf8'));
  assert.deepEqual(stored.messages.map(item => item.text), ['@和田 相談です', '@Ueki 了解です']);
  assert.equal(stored.stopped, true);
  assert.equal(second.state.delivered.length, 0);
});

// ---- 要約の再構築・保存の準備と公開 ------------------------------------------------------------

test('#817 要返事の数え方の版を持たない以前の要約は、本文から作り直す', async t => {
  const L = launcher(t);
  const room = L.start();
  const posted = await room.post({ author: resident('ueki', 'Ueki'), text: '質問です', awaitUserReply: true });
  assert.equal((await room.pause(posted.thread)).ok, true);
  const { replyWaitsVersion, ...legacy } = JSON.parse(fs.readFileSync(sidecarOf(L, posted.thread), 'utf8'));
  assert.equal(replyWaitsVersion, 2);
  // 以前の版は、停止したスレッドの要返事を数えなかった。
  fs.writeFileSync(sidecarOf(L, posted.thread), JSON.stringify({ ...legacy, replyWaits: [] }));
  const next = L.start();
  assert.equal((await next.list()).threads[0].replyCount, 1);
});

test('索引の作り直し: 本文を正常に読めたあとで、指紋の取得だけが一時的に失敗しても、壊れたものとは扱わず、一覧と配達の候補に戻す', async t => {
  const L = launcher(t);
  const room = L.start();
  const posted = await room.post({ author: resident('ueki', 'Ueki'), text: '@和田 お願い' });
  fs.rmSync(path.join(L.folder, `room-${posted.thread}.index.json`)); // 要約が無いので、本文から作り直す
  L.state.files.releaseOwnership();
  const files = createRoomFiles(L.directory, { worker: false }); // 本体で処理する（ファイルの操作を差し替えるため）
  const realStat = fs.statSync;
  let failing = true;
  fs.statSync = (target, ...rest) => {
    if (failing && String(target).endsWith(`room-${posted.thread}.json`)) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    return realStat(target, ...rest);
  };
  try {
    assert.equal(files.acquireOwnership().ok, true);
    const result = await files.loadIndex();
    assert.deepEqual(result.threads.map(item => item.id), [posted.thread], '本文は検証済みのため、メモリ用の要約を返す');
    assert.deepEqual([result.corrupt, result.temporary], [[], []], '壊れたものにも、読めないものにも数えない');
    assert.equal(fs.existsSync(path.join(L.folder, `room-${posted.thread}.index.json`)), false, '指紋を取れないため、要約の写しは書かない');
    failing = false;
    assert.equal((await files.loadIndex()).threads.length, 1);
    assert.equal(fs.existsSync(path.join(L.folder, `room-${posted.thread}.index.json`)), true, '直ったあとの読み込みで、要約の写しを書く');
  } finally { fs.statSync = realStat; files.releaseOwnership(); await files.close(); }
});

test('索引の作り直し: 本文の読み取りが一時的に失敗したときは temporary、検査を通らないときは corrupt に分ける（種類のない例外も分類する）', async t => {
  const L = launcher(t);
  const room = L.start();
  const posted = await room.post({ author: resident('ueki', 'Ueki'), text: '@和田 お願い' });
  const other = await room.post({ author: resident('ueki', 'Ueki'), text: '別の相談' });
  fs.rmSync(path.join(L.folder, `room-${posted.thread}.index.json`));
  fs.rmSync(path.join(L.folder, `room-${other.thread}.index.json`));
  fs.chmodSync(path.join(L.folder, `room-${posted.thread}.json`), 0o000);
  fs.writeFileSync(path.join(L.folder, `room-${other.thread}.json`), '{"version":1}', { mode: 0o600 });
  L.state.files.releaseOwnership();
  const files = createRoomFiles(L.directory);
  try {
    assert.equal(files.acquireOwnership().ok, true);
    const result = await files.loadIndex();
    assert.deepEqual([result.temporary, result.corrupt], [[posted.thread], [other.thread]]);
  } finally { fs.chmodSync(path.join(L.folder, `room-${posted.thread}.json`), 0o600); files.releaseOwnership(); await files.close(); }
});

test('保存: 公開の直前の確認（guard）が通らなければ、何も公開せず、一時ファイルも残さない。通れば公開する', async t => {
  const directory = tempDirectory(t);
  const files = createRoomFiles(directory);
  t.after(async () => { files.releaseOwnership(); await files.close(); });
  assert.equal(files.acquireOwnership().ok, true);
  const thread = { version: 1, id: uuidOf(1), title: 't', createdAt: 1, updatedAt: 1, stopped: false, limitReached: false, countedMessages: 0, participants: [],
    messages: [{ seq: 1, at: 1, author: { kind: 'human', name: '利用者' }, text: '本文', mentions: [], counted: false }], deliveries: [] };
  const folder = path.join(directory, 'resident-agents');
  await assert.rejects(files.save(thread, { guard: () => false }), error => error.code === 'guard-rejected');
  assert.deepEqual(fs.readdirSync(folder).filter(name => name.startsWith('room-') && !name.startsWith('room-owner')), [], '何も公開しない（一時ファイルも残さない）');
  let calls = 0;
  const summary = await files.save(thread, { guard: () => { calls += 1; return true; } });
  assert.equal(calls, 1);
  assert.equal(summary.messageCount, 1);
  assert.deepEqual(fs.readdirSync(folder).filter(name => name.startsWith('room-') && !name.startsWith('room-owner')).sort(), [`room-${thread.id}.index.json`, `room-${thread.id}.json`]);
  // 公開された要約は、本文の指紋と合う（読み直しで本文を読まない）。
  const loaded = await files.loadIndex();
  assert.equal(loaded.rebuilt, 0);
});

test('保存: 要約の作成は本体を使わず、ワーカーで行える（summarize）', async t => {
  const directory = tempDirectory(t);
  const files = createRoomFiles(directory);
  t.after(async () => { files.releaseOwnership(); await files.close(); });
  files.acquireOwnership();
  const thread = { version: 1, id: uuidOf(2), title: 't', createdAt: 1, updatedAt: 1, stopped: false, limitReached: false, countedMessages: 0, participants: ['wada'],
    messages: [{ seq: 1, at: 1, author: { kind: 'resident', id: 'ueki', name: 'Ueki' }, text: '@和田', mentions: [{ name: '和田', id: 'wada', status: 'queued' }], counted: true }],
    deliveries: [{ key: 'm1:wada', to: 'wada', kind: 'message', seq: 1, state: 'unread', at: 5 }] };
  const summary = await files.summarize(thread);
  assert.deepEqual(summary.unread, [{ to: 'wada', at: 5, stop: 0 }]);
  assert.equal(summary.messageCount, 1);
});

test('#796 旧本文の通知印なしを読み、古い索引だけを再構築し、通知印と再依頼の起点を保存する', async t => {
  const f = launcher(t), room = f.start({ canDeliver: async () => ({ ok: false, reason: 'busy' }) });
  const id = (await room.post({ author: human, text: '@和田 相談' })).thread;
  const file = path.join(f.folder, `room-${id}.json`), index = path.join(f.folder, `room-${id}.index.json`);
  await room.close(); f.state.files.releaseOwnership();
  const body = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(body.version, 1); assert.equal(body.messages[0].deliveryDelayNotified, undefined);
  // 古い索引を再現し、起動時の既存の再構築を通す。
  const old = JSON.parse(fs.readFileSync(index, 'utf8'));
  delete old.deliveryWaits; delete old.oldestDeliveryWaitAt; delete old.oldestDeliveryUnnotifiedAt;
  fs.writeFileSync(index, JSON.stringify(old), { mode: 0o600 });
  const restored = f.start({ canDeliver: async () => ({ ok: false, reason: 'busy' }) });
  await restored.list();
  const rebuilt = JSON.parse(fs.readFileSync(index, 'utf8'));
  assert.equal(rebuilt.oldestDeliveryWaitAt, body.deliveries[0].at);
  f.state.time = 900000; await restored.pump();
  assert.equal((await restored.claimDelayNotifications()).length, 1);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.messages[0].deliveryDelayNotified, true); assert.equal(saved.updatedAt, body.updatedAt);
  assert.equal(saved.deliveries[0].waitReason, undefined);
});
