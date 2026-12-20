'use strict';
// 相談ルーム（#734）の、待ちの途中の割り込みを確かめる。保存・本文の読み取り・配達を「解決の時点をテストが決める」偽の入口に差し替え、順番を固定して再現する。
const nodeTest = require('node:test');
// 修正を外したときに、待ちが終わらず固まるのではなく、失敗として終わるよう、各テストに期限を付ける。
const test = (name, fn) => nodeTest(name, { timeout: 8000 }, fn);
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createResidentRoom } = require('../utils/residentRoom');

const AGENTS = [{ id: 'wada', name: '和田' }, { id: 'ueki', name: 'Ueki' }, { id: 'ando', name: '安藤' }];
const uuidOf = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const until = async (condition, limit = 3000) => { const end = Date.now() + limit; while (!condition()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(resolve => setTimeout(resolve, 2)); } };
const flushTurns = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)); };

function build(t, { agents = AGENTS } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-room-race-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const state = { agents, stopped: new Set(), stops: {}, delivered: [], uuid: 0, time: 1000, current: true, definitionHook: null };
  const f = { directory, state, files: createRoomFiles(directory) };
  // 保存・本文の読み取り・配達の「待ち」を、テストが解決する。manual が偽の間は、実際の入口へそのまま渡す。
  const control = { manual: false, saves: [], reads: [], deliveries: [], summaries: [], summarizeManual: false, readFail: false, readManual: false, readSnapshot: false, deliverManual: false, failSave: null };
  const make = () => {
    const files = f.files;
    const realSave = files.save.bind(files);
    const realRead = files.read.bind(files);
    files.save = (thread, options) => {
      if (!control.manual) return realSave(thread, options);
      return new Promise((resolve, reject) => {
        const call = { id: thread.id, thread: structuredClone(thread), options,
          pass: () => realSave(thread, options).then(resolve, reject), fail: error => reject(error || new Error('disk full')) };
        control.saves.push(call);
      });
    };
    const realSummarize = files.summarize.bind(files);
    files.summarize = thread => {
      if (!control.summarizeManual) return realSummarize(thread);
      return new Promise((resolve, reject) => { control.summaries.push({ pass: () => realSummarize(thread).then(resolve, reject) }); });
    };
    files.read = id => {
      if (control.readFail) return Promise.reject(Object.assign(new Error('read failed'), { kind: 'temporary' }));
      if (!control.readManual) return realRead(id);
      // snapshot: 読み始めた時点の中身を、あとで返す（読み取りの途中で確定した保存を、結果に含めない）。
      const early = control.readSnapshot ? realRead(id) : null;
      if (early) early.catch(() => {});
      return new Promise((resolve, reject) => { control.reads.push({ id, pass: () => (early || realRead(id)).then(resolve, reject), fail: error => reject(error) }); });
    };
    return createResidentRoom({
      files, retryOwnershipMs: 0,
      listDefinitions: () => { f.state.definitionHook?.(); return { agents: f.state.agents }; },
      isStopped: id => state.stopped.has(id),
      canDeliver: async () => ({ ok: true, reason: null, message: '' }),
      deliver: (id, text, options) => {
        if (!control.deliverManual) {
          if (options.shouldContinue() !== true) return Promise.resolve({ status: 'not-sent' }); // 実際の配達と同じく、書き込む前に続けてよいかを確かめる
          state.delivered.push({ id, text });
          return Promise.resolve({ status: 'delivered' });
        }
        state.delivered.push({ id, text });
        return new Promise(resolve => { control.deliveries.push({ id, options, finish: outcome => resolve(outcome) }); });
      },
      maxRounds: () => 10, stopMark: id => state.stops[id] || 0, now: () => (state.time += 1), uuid: () => uuidOf(++state.uuid), autoPump: false, warn: () => {},
    });
  };
  f.room = make();
  f.restart = () => { f.files.releaseOwnership(); f.files.close(); f.files = createRoomFiles(directory); f.room = make(); return f.room; };
  f.control = control;
  f.resident = (id, name) => ({ kind: 'resident', id, name });
  f.human = { kind: 'human' };
  f.stored = id => JSON.parse(fs.readFileSync(path.join(directory, 'resident-agents', `room-${id}.json`), 'utf8'));
  f.temporaryFiles = () => fs.readdirSync(path.join(directory, 'resident-agents')).filter(name => name.endsWith('.tmp'));
  t.after(async () => { control.manual = false; f.files.releaseOwnership(); await f.files.close(); });
  return f;
}

// ---- 書き込みの経路は 1 つ（保存の再試行・終了時の保存が、確定済みの投稿を消さない） ----

test('保存の再試行: 配達の結果の保存に失敗したスレッドで、先行する返信の保存が成功したあとの再試行は、古い本文を保存し直さない', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  // 配達の結果（delivered）の保存だけを失敗させる。
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].pass(); // sending
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].fail(new Error('disk full')); // 配達の結果
  await pumping;
  // 返信の保存を待っている間に、周期の再試行が順番待ちに入る。
  const reply = f.room.post({ author: f.human, threadId: first.thread, text: '返信です' });
  await until(() => f.control.saves.length === 3);
  const retrying = f.room.pump();
  await flushTurns();
  f.control.saves[2].pass(); // 返信が確定する（先に成功し、再試行の対象は消える）
  assert.equal((await reply).ok, true);
  await retrying;
  assert.equal(f.control.saves.length, 3, '消えた対象を、再試行が保存し直さない');
  f.control.manual = false;
  assert.deepEqual(f.stored(first.thread).messages.map(item => item.text), ['@和田 お願い', '返信です']);
  assert.equal(f.stored(first.thread).deliveries[0].state, 'delivered', '配達の結果も、返信の保存に含まれる');
  const restarted = f.restart();
  assert.equal((await restarted.readFull(first.thread)).thread.messages.length, 2, '再起動のあとも、成功を返した返信が残る');
});

test('保存の再試行: 順番が来た時点の最新の本文を保存する（待っている間に別の更新が済んでいても、その内容を含める）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].pass();
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].fail(new Error('disk full'));
  await pumping;
  // 保存できずにメモリだけに残る状態へ、停止が加わる（失敗した保存は、メモリの状態を進める）。続けて、再試行が最新を保存する。
  const stopping = f.room.stop(first.thread);
  await until(() => f.control.saves.length === 3);
  f.control.saves[2].fail(new Error('disk full')); // 停止の保存も失敗する（厳密な保存のため、拒否される）
  assert.equal((await stopping).reason, 'save-failed');
  f.control.manual = false;
  await f.room.pump(); // 再試行
  const stored = f.stored(first.thread);
  assert.equal(stored.deliveries[0].state, 'delivered');
  assert.equal(stored.stopped, false, '拒否された停止は、保存に含まれない');
});

test('終了: 保存に失敗して残った分は、順番待ちを通し、そのときの最新の本文で保存する。待っていた投稿が成功していれば、古い本文で上書きしない', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].pass();
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].fail(new Error('disk full'));
  await pumping;
  const reply = f.room.post({ author: f.human, threadId: first.thread, text: '終了の直前の返信' });
  await until(() => f.control.saves.length === 3);
  const closing = f.room.close();
  await flushTurns();
  f.control.saves[2].pass();
  assert.equal((await reply).ok, true);
  await closing;
  assert.equal(f.control.saves.length, 3, '成功済みの返信を、古い本文で上書きしない');
  f.control.manual = false;
  assert.deepEqual(f.stored(first.thread).messages.map(item => item.text), ['@和田 お願い', '終了の直前の返信']);
});

test('終了: 保存に失敗して残った分を、終了の手続きで保存し直す。同じ手続きは、何度呼んでも 1 回だけ行う', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].pass();
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].fail(new Error('disk full'));
  await pumping;
  assert.equal(f.stored(first.thread).deliveries[0].state, 'sending', 'ディスクには、配達中のまま');
  f.control.manual = false;
  const closing = f.room.close();
  assert.equal(f.room.close(), closing, '共有する Promise');
  await closing;
  assert.equal(f.stored(first.thread).deliveries[0].state, 'delivered', '終了の手続きで、結果を保存する');
});

// ---- 終了と配達（sending の保存と結果の保存の間） ----

test('終了: 始めた配達の結果の保存まで待ってから閉じる。新しい受け付けは止める', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.deliverManual = true;
  const pumping = f.room.pump();
  await until(() => f.control.deliveries.length === 1);
  const closing = f.room.close();
  let closed = false;
  closing.then(() => { closed = true; });
  await flushTurns();
  assert.equal(closed, false, '配達の結果を保存するまで、閉じない');
  assert.equal((await f.room.post({ author: f.human, text: '終了のあとの投稿' })).reason, 'room-unavailable', '新しい受け付けは止める');
  assert.equal(f.control.deliveries[0].options.shouldContinue(), false, '進行中の配達には、続けないことを伝える');
  f.control.deliveries[0].finish({ status: 'not-sent' }); // 書き込み前に取りやめた
  await closing;
  await pumping;
  assert.equal(closed, true);
  assert.equal(f.stored(first.thread).deliveries[0].state, 'unread', '書き込み前に取りやめた分は、次の起動で届ける');
});

test('終了: 配達が届いていれば、結果（delivered）を保存してから閉じる', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.deliverManual = true;
  const pumping = f.room.pump();
  await until(() => f.control.deliveries.length === 1);
  const closing = f.room.close();
  f.control.deliveries[0].finish({ status: 'delivered' });
  await closing;
  await pumping;
  assert.equal(f.stored(first.thread).deliveries[0].state, 'delivered');
});

test('終了: sending を保存したあとで終了した分は、再起動後に unconfirmed になる（自動では送り直さない）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.deliverManual = true;
  f.room.pump();
  await until(() => f.control.deliveries.length === 1);
  // 終了を待たずに、プロセスが終わった（OS の終了など）。ディスクには sending が残る。
  assert.equal(f.stored(first.thread).deliveries[0].state, 'sending');
  f.control.deliverManual = false;
  const restarted = f.restart();
  await restarted.pump();
  const item = (await restarted.readFull(first.thread)).thread.deliveries[0];
  assert.deepEqual([item.state, item.reason], ['unconfirmed', 'restarted']);
  assert.equal(f.state.delivered.length, 1, '送り直さない');
});

// ---- 投稿の確定の直前に、前提を確かめ直す ----

test('投稿: 保存の準備を待っている間に送信元が失効したら、何も公開しない（新しいスレッドも作らない）。一時ファイルは残さない', async t => {
  const f = build(t);
  f.control.manual = true;
  const posting = f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 新しい相談', isCurrent: () => f.state.current });
  await until(() => f.control.saves.length === 1);
  f.state.current = false; // 待っている間に、送信元が停止・失効した
  f.control.saves[0].pass();
  const result = await posting;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source-expired');
  const names = fs.readdirSync(path.join(f.directory, 'resident-agents'));
  assert.deepEqual(names.filter(name => name.startsWith('room-') && !name.startsWith('room-owner')), [], '本文も要約も作らない');
  assert.deepEqual(f.temporaryFiles(), [], '一時ファイルを片付ける');
  assert.equal((await f.room.list()).threads.length, 0);
});

test('投稿: 既存のスレッドへの返信も、公開の直前に送信元が失効していたら、記録しない（本文は変わらない）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.manual = true;
  const posting = f.room.post({ author: f.resident('ueki', 'Ueki'), threadId: first.thread, text: '追記', isCurrent: () => f.state.current });
  await until(() => f.control.saves.length === 1);
  f.state.current = false;
  f.control.saves[0].pass();
  assert.equal((await posting).reason, 'source-expired');
  f.control.manual = false;
  assert.equal(f.stored(first.thread).messages.length, 1);
  assert.equal((await f.room.readFull(first.thread)).thread.messages.length, 1, 'メモリにも残さない');
  assert.deepEqual(f.temporaryFiles(), []);
});

test('投稿: 公開の直前の確認は、待ちを挟まずに行う（確認から公開までの間に、ほかの処理が入らない）', async t => {
  const f = build(t);
  const events = [];
  const realSave = f.files.save.bind(f.files);
  f.files.save = async (thread, options) => {
    const guard = options.guard;
    return realSave(thread, { ...options, guard: () => { events.push('guard'); setImmediate(() => events.push('other')); return guard(); } });
  };
  const result = await f.room.post({ author: f.human, text: '確認' });
  assert.equal(result.ok, true);
  await flushTurns();
  assert.deepEqual(events, ['guard', 'other'], '確認のあと、公開まで同じ区間で進む');
  assert.equal(f.stored(result.thread).messages.length, 1);
});

// ---- 定義の読み取りと、宛先の解釈 ----

test('投稿: 既存のスレッドの本文を読んでいる間に宛先の定義が削除されたら、その宛先を受け付けたことにしない（宛先なしを返す）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.human, text: '最初の発言' });
  const restarted = f.restart(); // 本文は、読み直す
  f.control.readManual = true;
  const posting = restarted.post({ author: f.resident('ueki', 'Ueki'), threadId: first.thread, text: '@和田 お願い' });
  await until(() => f.control.reads.length === 1);
  f.state.agents = AGENTS.filter(agent => agent.id !== 'wada'); // 読んでいる間に、和田の定義が削除された
  f.control.reads[0].pass();
  const result = await posting;
  assert.equal(result.ok, true);
  assert.deepEqual(result.mentions.map(item => [item.name, item.status]), [['和田', 'not-found']], '確定の時点の定義で解釈する');
  assert.equal((await restarted.readFull(first.thread)).thread.deliveries.length, 0, '配達の項目も作らない');
});

test('投稿: 保存の準備を待っている間に宛先の定義が削除されたら、解釈をやり直して保存する（受け付けた応答と確定の宛先が一致する）', async t => {
  const f = build(t);
  f.control.manual = true;
  const posting = f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  await until(() => f.control.saves.length === 1);
  f.state.agents = AGENTS.filter(agent => agent.id !== 'wada');
  f.control.saves[0].pass(); // 公開の直前に、定義が変わったことを検出して、公開しない
  await until(() => f.control.saves.length === 2);
  assert.equal(f.control.saves[1].thread.deliveries.length, 0, '作り直した候補には、削除された宛先の項目が無い');
  f.control.saves[1].pass();
  const result = await posting;
  assert.deepEqual(result.mentions.map(item => item.status), ['not-found']);
  f.control.manual = false;
  assert.equal(f.stored(result.thread).deliveries.length, 0);
  assert.equal(f.stored(result.thread).messages.length, 1, '1 件だけ記録する');
  assert.deepEqual(f.temporaryFiles(), []);
});

test('投稿: 同じスレッドへの別の投稿は、順番に処理し、あとの投稿は先の投稿が確定した本文に追記する', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.human, text: '最初' });
  f.control.manual = true;
  const second = f.room.post({ author: f.human, threadId: first.thread, text: '二番目' });
  const third = f.room.post({ author: f.human, threadId: first.thread, text: '三番目' });
  await until(() => f.control.saves.length === 1);
  await flushTurns();
  assert.equal(f.control.saves.length, 1, '先の保存が終わるまで、あとの投稿は進まない');
  f.control.saves[0].pass();
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].pass();
  assert.deepEqual([(await second).seq, (await third).seq], [2, 3]);
  f.control.manual = false;
  assert.deepEqual(f.stored(first.thread).messages.map(item => item.text), ['最初', '二番目', '三番目']);
});

// ---- 停止と再開・保存の失敗 ----

test('配達: sending の保存を待っている間に、宛先が停止されて再開されたら、書き込まず、停止の前に受け付けた分は届かない', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.state.stops.wada = 1; // 停止と再開が済んだ
  f.control.saves[0].pass(); // sending
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].pass(); // 配達の結果（書き込み前に、停止をまたいだと分かって断られた）
  await pumping;
  f.control.manual = false;
  assert.equal(f.state.delivered.length, 0, '書き込まない');
  assert.deepEqual([f.stored(first.thread).deliveries[0].state, f.stored(first.thread).deliveries[0].reason], ['dropped', 'recipient-stopped']);
  await f.room.pump();
  assert.equal(f.state.delivered.length, 0, '再開のあとに届けない');
});

test('停止: スレッドの停止の保存を待っている間に配達の周期が来ても、停止が確定するまで項目を動かさない（順番に処理する）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.manual = true;
  const stopping = f.room.stop(first.thread);
  await until(() => f.control.saves.length === 1);
  const pumping = f.room.pump();
  await flushTurns();
  assert.equal(f.control.saves.length, 1);
  f.control.saves[0].pass();
  await stopping;
  await pumping;
  f.control.manual = false;
  assert.equal(f.state.delivered.length, 0, '止めたスレッドの未配達は届かない');
  assert.equal(f.stored(first.thread).deliveries[0].reason, 'thread-stopped');
});

test('保存の失敗: 配達の予約（sending）を保存できなければ、届けない。未読のまま残り、保存できるようになれば届く', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].fail(new Error('disk full'));
  await pumping;
  f.control.manual = false;
  assert.equal(f.state.delivered.length, 0);
  await f.room.pump();
  assert.equal(f.state.delivered.length, 1);
  assert.equal(f.stored(first.thread).deliveries[0].state, 'delivered');
});

test('保存の失敗: 本文の保存に失敗した投稿は、受け付けたことにしない（メモリにも残さない）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.human, text: '最初' });
  f.control.manual = true;
  const posting = f.room.post({ author: f.human, threadId: first.thread, text: '失敗する投稿' });
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].fail(new Error('disk full'));
  assert.equal((await posting).reason, 'save-failed');
  f.control.manual = false;
  assert.equal((await f.room.readFull(first.thread)).thread.messages.length, 1);
});

// ---- 読み取り ----

test('読み取り: 同じスレッドの本文の並行読み取りは 1 つにまとめる', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.human, text: '最初' });
  const restarted = f.restart();
  f.control.readManual = true;
  const readings = [restarted.readFull(first.thread), restarted.readForResident(first.thread), restarted.readFull(first.thread)];
  await until(() => f.control.reads.length >= 1);
  await flushTurns();
  assert.equal(f.control.reads.length, 1, 'ワーカーへの読み取りは 1 件');
  f.control.reads[0].pass();
  const results = await Promise.all(readings);
  assert.deepEqual(results.map(item => item.ok), [true, true, true]);
});

test('配達の周期: 定義の取得は 1 回、要約の走査は 1 回（宛先が多くても、宛先ごとに繰り返さない）', async t => {
  const many = Array.from({ length: 30 }, (_, index) => ({ id: `agent-${index}`, name: `常駐${index}` }));
  const f = build(t, { agents: [...AGENTS, ...many] });
  const mentions = many.map(agent => `@${agent.name}`).join(' ');
  await f.room.post({ author: f.human, text: `${mentions} 全員へ` });
  let reads = 0;
  f.state.definitionHook = () => { reads += 1; };
  await f.room.pump();
  assert.equal(f.state.delivered.length, 30, '30 人の宛先へ届く');
  assert.equal(reads, 1, '周期ごとに 1 回だけ読む');
});

test('保存に失敗している間の要約の更新は、ワーカーで行い、本体で作らない', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  let offloaded = 0;
  const realSummarize = f.files.summarize.bind(f.files);
  f.files.summarize = thread => { offloaded += 1; return realSummarize(thread); };
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].pass();
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].fail(new Error('disk full'));
  await pumping;
  f.control.manual = false;
  assert.ok(offloaded >= 1, '保存の失敗で、メモリの要約を作り直すとき、ワーカーを使う');
  assert.equal((await f.room.list()).threads.find(item => item.id === first.thread).sending, undefined);
});

// ---- 定義の編集・読み取り・停止と終了・取り下げの保存の失敗 ----

test('投稿: 保存の準備を待っている間に宛先の定義の名前が編集されたら、新しい名前で解釈し直す（古い名前は宛先にならない）', async t => {
  const f = build(t);
  f.control.manual = true;
  const posting = f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  await until(() => f.control.saves.length === 1);
  f.state.agents = AGENTS.map(agent => (agent.id === 'wada' ? { id: 'wada', name: '和田の新しい名前' } : agent));
  f.control.saves[0].pass();
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].pass();
  const result = await posting;
  assert.deepEqual(result.mentions.map(item => [item.name, item.status]), [['和田', 'not-found']]);
  f.control.manual = false;
  assert.equal(f.stored(result.thread).deliveries.length, 0);
});

test('読み取り: 保存の準備を待っている投稿は、確定するまで読み取りに現れない（確定後に現れる）。読み取りは本文を書き換えない', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.human, text: '最初' });
  f.control.manual = true;
  const posting = f.room.post({ author: f.human, threadId: first.thread, text: '二番目' });
  await until(() => f.control.saves.length === 1);
  assert.equal((await f.room.readFull(first.thread)).thread.messages.length, 1);
  assert.equal((await f.room.readForResident(first.thread)).messages.length, 1);
  f.control.saves[0].pass();
  await posting;
  f.control.manual = false;
  assert.equal((await f.room.readForResident(first.thread)).messages.length, 2);
});

test('終了: スレッドの停止の保存を待っている間に終了の手続きが始まっても、停止の保存まで待ってから閉じる', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.human, text: '最初' });
  f.control.manual = true;
  const stopping = f.room.stop(first.thread);
  await until(() => f.control.saves.length === 1);
  const closing = f.room.close();
  let closed = false;
  closing.then(() => { closed = true; });
  await flushTurns();
  assert.equal(closed, false);
  f.control.saves[0].pass();
  assert.equal((await stopping).ok, true);
  await closing;
  f.control.manual = false;
  assert.equal(f.stored(first.thread).stopped, true);
});

test('取り下げの保存の失敗: 宛先の停止による取り下げをメモリだけで行い、保存できないまま終了しても、再起動と再開のあとに、停止の前の未読は届かない', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 停止の前の発言' });
  f.state.stopped.add('wada');
  f.state.stops.wada = 1; // 停止すると、停止回数が増える
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].fail(new Error('disk full')); // 取り下げの保存が失敗する（メモリだけ）
  await pumping;
  f.control.manual = false;
  assert.equal((await f.room.readFull(first.thread)).thread.deliveries[0].state, 'dropped', 'メモリでは取り下げ済み');
  assert.equal(f.stored(first.thread).deliveries[0].state, 'unread', 'ディスクは未読のまま（保存できないまま終了する）');
  f.state.stopped.delete('wada');
  f.state.stops.wada = 1; // 停止と再開が済んだ
  const restarted = f.restart();
  await restarted.pump();
  assert.equal(f.state.delivered.length, 0, '再開のあとに届かない');
  assert.equal((await restarted.readFull(first.thread)).thread.deliveries[0].state, 'dropped');
});

test('配達: 宛先の定義が削除されたら、周期の定義の取得で届けない記録にする。待機の確認の途中で削除されたとき（not-found）も同じ', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.state.agents = AGENTS.filter(agent => agent.id !== 'wada');
  await f.room.pump();
  assert.equal(f.state.delivered.length, 0);
  assert.deepEqual([f.stored(first.thread).deliveries[0].state, f.stored(first.thread).deliveries[0].reason], ['dropped', 'recipient-removed']);
  // 待機の確認（canDeliver）の途中で消えた場合。ランタイムは not-found を返す。
  const g = build(t);
  const second = await g.room.post({ author: g.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  const real = createResidentRoom;
  const files = g.files;
  const room = real({ files, retryOwnershipMs: 0, listDefinitions: () => ({ agents: AGENTS }), isStopped: () => false, canDeliver: async () => ({ ok: false, reason: 'not-found' }),
    deliver: async () => ({ status: 'delivered' }), maxRounds: () => 10, autoPump: false, warn: () => {} });
  await room.pump();
  assert.deepEqual([g.stored(second.thread).deliveries[0].state, g.stored(second.thread).deliveries[0].reason], ['dropped', 'recipient-removed']);
});

// ---- 項目ごとの停止回数・要約の反映・保存の確定点 ----

test('配達: 取り下げの読み取りが一時的に失敗しても、停止の前に受け付けた分は届かない（本文を取れない周期は、届けも取り下げもしない）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 停止の前の発言' });
  f.state.stops.wada = 1; // 停止と再開が済んだ
  const restarted = f.restart(); // 本文を覚えていない状態から始める
  f.control.readFail = true;
  await restarted.pump();
  assert.equal(f.state.delivered.length, 0, '本文を取れない周期は、届けない');
  assert.equal(f.stored(first.thread).deliveries[0].state, 'unread', '取り下げもしない（次の周期に回す）');
  f.control.readFail = false;
  await restarted.pump();
  assert.equal(f.state.delivered.length, 0, '次の周期でも、停止の前の分は届かない');
  assert.deepEqual([f.stored(first.thread).deliveries[0].state, f.stored(first.thread).deliveries[0].reason], ['dropped', 'recipient-stopped']);
});

test('配達: 取り下げを保存できなくても、停止の前に受け付けた項目は配達の計画に入らない。再開後に受け付けた項目だけが届く', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 停止の前の発言' });
  f.state.stops.wada = 1;
  const second = await f.room.post({ author: f.human, threadId: first.thread, text: '@和田 再開のあとの発言' });
  assert.equal(second.ok, true);
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1);
  f.control.saves[0].fail(new Error('disk full')); // 取り下げの保存に失敗（メモリだけ）
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].pass(); // sending
  await until(() => f.control.saves.length === 3);
  f.control.saves[2].pass(); // 結果
  await pumping;
  f.control.manual = false;
  assert.equal(f.state.delivered.length, 1);
  assert.ok(f.state.delivered[0].text.includes('再開のあとの発言'));
  assert.ok(!f.state.delivered[0].text.includes('停止の前の発言'), '停止の前の項目を、同じ配達に混ぜない');
});

test('取り下げ: 宛先の停止による一括の取り下げの保存を待っている間に再開され、次のスレッドへ返信が届いても、再開後の項目は取り下げない', async t => {
  const f = build(t);
  const one = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 一つ目' });
  const two = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 二つ目（停止の前）' });
  f.state.stopped.add('wada');
  f.state.stops.wada = 1;
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1); // 一つ目のスレッドの取り下げ
  f.state.stopped.delete('wada'); // 再開
  const reply = f.room.post({ author: f.human, threadId: two.thread, text: '@和田 再開のあとの返信' });
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].pass(); // 返信が確定（停止回数 1 の項目として）
  assert.equal((await reply).ok, true);
  f.control.saves[0].pass();
  await until(() => f.control.saves.length === 3);
  f.control.saves[2].pass(); // 二つ目のスレッドの取り下げ
  await pumping;
  f.control.manual = false;
  const states = f.stored(two.thread).deliveries.map(item => item.state);
  assert.deepEqual(states, ['dropped', 'unread'], '停止の前の分だけ取り下げ、再開のあとの返信は未読のまま');
  assert.equal(f.stored(one.thread).deliveries[0].state, 'dropped');
  await f.room.pump();
  assert.equal(f.state.delivered.length, 1);
  assert.ok(f.state.delivered[0].text.includes('再開のあとの返信'));
});

test('要約: 配達の周期が本文から要約を直している間に返信が確定しても、古い要約で上書きしない', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 停止の前の発言' });
  f.state.stops.wada = 1; // 取り下げだけが残り、配達の計画が空になる（要約を本文から直す）
  f.control.summarizeManual = true;
  const pumping = f.room.pump();
  await until(() => f.control.summaries.length >= 1);
  const reply = f.room.post({ author: f.human, threadId: first.thread, text: '@和田 返信です' });
  await flushTurns();
  while (f.control.summaries.length) f.control.summaries.shift().pass();
  f.control.summarizeManual = false;
  await Promise.all([pumping, reply]);
  const listed = (await f.room.list()).threads.find(item => item.id === first.thread);
  assert.equal(listed.messageCount, 2, '一覧に、返信まで数える');
  await f.room.pump();
  assert.equal(f.state.delivered.length, 1, '返信の未読が、索引に残り、届く');
  assert.ok(f.state.delivered[0].text.includes('返信です'));
});

test('要約: 周期をまたいで重なった読み直しの古い結果が、先に回復して確定した返信の要約を上書きしない（読み直しも順番待ちを通る）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.state.stopped.add('wada'); // 配達はしない。要約の読み直しだけを見る
  f.files.releaseOwnership(); await f.files.close();
  f.files = createRoomFiles(f.directory);
  const realLoadIndex = f.files.loadIndex.bind(f.files);
  f.files.loadIndex = async () => { const result = await realLoadIndex(); return { ...result, threads: result.threads.filter(item => item.id !== first.thread), temporary: [first.thread] }; };
  const realLoadOne = f.files.loadOne.bind(f.files);
  const loads = [];
  f.files.loadOne = id => { const result = realLoadOne(id); return new Promise((resolve, reject) => loads.push({ pass: () => result.then(resolve, reject) })); }; // 読んだ時点の結果を、あとで返す
  const room = createResidentRoom({ files: f.files, retryOwnershipMs: 0, listDefinitions: () => ({ agents: AGENTS }), isStopped: id => f.state.stopped.has(id), canDeliver: async () => ({ ok: true, reason: null, message: '' }),
    deliver: async () => ({ status: 'not-sent' }), maxRounds: () => 10, stopMark: id => f.state.stops[id] || 0, now: () => (f.state.time += 1), uuid: () => uuidOf(++f.state.uuid), autoPump: false, warn: () => {} });
  const first_pump = room.pump();
  await until(() => loads.length >= 1);
  const second_pump = room.pump();
  await flushTurns();
  loads.shift().pass(); // 1 回目の読み直しが済み、読めるようになる
  await first_pump;
  const reply = await room.post({ author: f.human, threadId: first.thread, text: '返信です' });
  assert.equal(reply.ok, true);
  await flushTurns();
  while (loads.length) { loads.shift().pass(); await flushTurns(); }
  await second_pump;
  assert.equal((await room.list()).threads.find(item => item.id === first.thread).messageCount, 2, '古い読み直しの結果で、一覧を戻さない');
  await room.close();
});

for (const mode of ['要約の名前の付け替えが失敗する', '要約の一時ファイルの片付けも失敗する']) {
  test(`保存の確定点: ${mode}場合でも、本文の保存が成功していれば、投稿・配達の予約と結果・取り下げ・停止の応答と、ディスクとメモリが一致する`, async t => {
    const f = build(t);
    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    t.mock.method(fs, 'renameSync', (from, to) => { if (String(to).endsWith('.index.json')) throw new Error('rename failed'); return realRename(from, to); });
    if (mode.includes('片付け')) t.mock.method(fs, 'rmSync', (target, options) => { if (String(target).includes('index.json')) throw new Error('remove failed'); return realRm(target, options); });
    const posted = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
    assert.equal(posted.ok, true, '本文が保存できたので、受け付けた応答を返す');
    assert.equal(f.stored(posted.thread).messages.length, 1);
    await f.room.pump(); // 予約（sending）と結果（delivered）
    assert.equal(f.state.delivered.length, 1, '予約が保存済みとして扱われ、配達に進む');
    assert.equal(f.stored(posted.thread).deliveries[0].state, 'delivered');
    assert.equal((await f.room.readFull(posted.thread)).thread.deliveries[0].state, 'delivered', 'メモリも同じ');
    const other = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@安藤 取り下げる分' });
    f.state.stopped.add('ando');
    f.state.stops.ando = 1;
    await f.room.pump(); // 取り下げ
    assert.equal(f.stored(other.thread).deliveries[0].state, 'dropped');
    const stopped = await f.room.stop(other.thread);
    assert.equal(stopped.ok, true, '停止の応答も、ディスクと一致する');
    assert.equal(f.stored(other.thread).stopped, true);
  });
}

test('配達: sending への変更の順番を待っている間に宛先が停止されて再開されたら、停止の前に受け付けた項目は sending にしない（未読のまま、次の周期で取り下げる）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 停止の前の発言' });
  f.control.manual = true;
  const other = f.room.post({ author: f.human, threadId: first.thread, text: '別の返信（宛先なし）' }); // 順番を先に取る保存
  await until(() => f.control.saves.length === 1);
  const pumping = f.room.pump();
  await flushTurns();
  f.state.stops.wada = 1; // 停止と再開が済んだ（周期の最初の控えには入らない）
  f.control.saves[0].pass();
  await other;
  await pumping;
  assert.equal(f.control.saves.length, 1, 'sending の保存を始めない');
  f.control.manual = false;
  assert.equal(f.state.delivered.length, 0);
  assert.equal(f.stored(first.thread).deliveries[0].state, 'unread');
  await f.room.pump();
  assert.equal(f.stored(first.thread).deliveries[0].state, 'dropped');
  assert.equal(f.state.delivered.length, 0);
});

// ---- 読み取りの結果は、読み始めてから反映するまでの間にそのスレッドの状態が変わっていないときだけ反映する ----

// 返信の保存を待っている間に対象がキャッシュから外れ、閲覧の読み取り（読み始めの中身）が、返信の確定後に、再びキャッシュから外れてから終わる状況を作る。
async function evictedReadAcrossCommit(t, { second = false } = {}) {
  const f = build(t);
  const target = await f.room.post({ author: f.human, text: '最初' });
  const evict = async () => { for (let i = 0; i < 8; i += 1) await f.room.post({ author: f.human, text: `別のスレッド ${i}` }); };
  f.control.manual = true;
  const reply = f.room.post({ author: f.human, threadId: target.thread, text: '返信一' });
  await until(() => f.control.saves.length === 1);
  const held = f.control.saves[0];
  f.control.manual = false;
  await evict(); // 保存の準備中に、対象がキャッシュから外れる
  f.control.readManual = true;
  f.control.readSnapshot = true;
  const viewing = f.room.readFull(target.thread);
  await until(() => f.control.reads.length === 1);
  const joined = second ? f.room.readFull(target.thread) : null; // 並行読み取りへの相乗り
  await flushTurns();
  held.pass();
  assert.equal((await reply).ok, true);
  await evict(); // 返信が確定したあとで、再びキャッシュから外れる
  f.control.readManual = false;
  f.control.readSnapshot = false;
  return { f, target, viewing, joined, stale: f.control.reads[0] };
}

test('読み取り: 閲覧の読み取り中に返信が確定し、キャッシュから外れたあとで古い読み取りが終わっても、次の返信のあとに全発言が残る。相乗りした読み取りも古い本文を受け取らない', async t => {
  const { f, target, viewing, joined, stale } = await evictedReadAcrossCommit(t, { second: true });
  stale.pass(); // 返信が確定する前の本文
  const seen = await viewing;
  assert.deepEqual(seen.thread.messages.map(item => item.text), ['最初', '返信一'], '閲覧も最新の本文を返す');
  assert.deepEqual((await joined).thread.messages.map(item => item.text), ['最初', '返信一'], '相乗りした呼び出しも同じ');
  assert.equal((await f.room.post({ author: f.human, threadId: target.thread, text: '返信二' })).ok, true);
  assert.deepEqual(f.stored(target.thread).messages.map(item => item.text), ['最初', '返信一', '返信二']);
});

for (const kind of ['missing', 'corrupt']) {
  test(`読み取り: 読み取りが ${kind} で遅れて終わっても、確定済みのスレッドを一覧から外さない（要約・壊れた扱いを変えない）`, async t => {
    const { f, target, viewing, stale } = await evictedReadAcrossCommit(t);
    stale.fail(Object.assign(new Error(kind), { kind }));
    const seen = await viewing;
    assert.equal(seen.ok, true, '状態が変わっていたので読み直し、確定済みの本文を返す');
    const listed = await f.room.list();
    assert.ok(listed.threads.some(item => item.id === target.thread), '一覧に残る');
    assert.deepEqual(listed.corrupt, []);
    assert.equal(listed.threads.find(item => item.id === target.thread).messageCount, 2);
  });
}

// ---- 1 回の本文の読み取りの結果は 1 回だけ反映し、相乗りした全員が同じ結果を受け取る ----

for (const kind of ['missing', 'corrupt', 'temporary', 'ok']) {
  test(`読み取り: 同じスレッドの読み取りを 4 件重ねると、結果が ${kind} でも読み取りは 1 回で、全件が同じ結果になる`, async t => {
    const f = build(t);
    const first = await f.room.post({ author: f.human, text: '最初' });
    const restarted = f.restart();
    f.control.readManual = true;
    const calls = [restarted.readFull(first.thread), restarted.readForResident(first.thread), restarted.readFull(first.thread), restarted.readForResident(first.thread)];
    await until(() => f.control.reads.length >= 1);
    await flushTurns();
    assert.equal(f.control.reads.length, 1);
    const file = path.join(f.directory, 'resident-agents', `room-${first.thread}.json`);
    if (kind === 'missing') { fs.rmSync(file); f.control.reads[0].pass(); }
    else if (kind === 'corrupt') { fs.writeFileSync(file, '{broken'); f.control.reads[0].pass(); }
    else if (kind === 'temporary') f.control.reads[0].fail(Object.assign(new Error('busy'), { kind: 'temporary' }));
    else f.control.reads[0].pass();
    const results = await Promise.all(calls);
    assert.equal(f.control.reads.length, 1, '読み直さない');
    const expectedReason = { missing: 'thread-not-found', corrupt: 'thread-corrupt', temporary: 'thread-unavailable' }[kind];
    if (kind === 'ok') {
      assert.deepEqual(results.map(item => item.ok), [true, true, true, true]);
      assert.deepEqual(results.map(item => item.messageCount ?? item.thread.messages.length), [1, 1, 1, 1]);
    } else {
      assert.deepEqual(results.map(item => item.ok), [false, false, false, false]);
      assert.deepEqual(results.map(item => item.reason), [expectedReason, expectedReason, expectedReason, expectedReason]);
    }
  });
}

// ---- 停止を理由にした取り下げは、項目自身の停止回数で判定する ----

test('配達: 古い未読の取り下げを待っている間に停止と再開があり、別のスレッドへ返信が届いても、その周期は見送り、再開後の返信は次の周期で届く', async t => {
  const f = build(t);
  const one = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 一つ目（停止の前）' });
  const two = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 二つ目（停止の前）' });
  f.state.stops.wada = 1; // 停止と再開が済んだあとの周期
  f.control.manual = true;
  const pumping = f.room.pump();
  await until(() => f.control.saves.length === 1); // 一つ目のスレッドの古い未読の取り下げ
  f.state.stops.wada = 2; // さらに停止と再開
  const reply = f.room.post({ author: f.human, threadId: two.thread, text: '@和田 再開のあとの返信' });
  await until(() => f.control.saves.length === 2);
  f.control.saves[1].pass();
  assert.equal((await reply).ok, true);
  f.control.saves[0].pass();
  await flushTurns();
  f.control.manual = false;
  await pumping;
  assert.equal(f.state.delivered.length, 0, '古い控えの周期では配達しない');
  const replyItem = f.stored(two.thread).deliveries.find(item => item.seq === 2 || item.stop === 2);
  assert.equal(replyItem.state, 'unread', '再開後に受け付けた項目を取り下げない');
  await f.room.pump();
  assert.equal(f.state.delivered.length, 1);
  assert.ok(f.state.delivered[0].text.includes('再開のあとの返信'));
  assert.equal(f.stored(one.thread).deliveries[0].state, 'dropped');
});

test('配達: 配達の結果の記録で、1 回の計画に停止前と再開後の項目が混ざるときは、項目ごとに分ける（停止前は取り下げ、再開後は未読に戻して次の周期で届ける）', async t => {
  const f = build(t);
  // 停止前の項目（停止回数 0）と、停止回数 1 で受け付けた項目を、同じ計画に入れる（回数が 0 のときに、1 の項目も計画に入る形を作る）。
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 停止の前' });
  f.state.stops.wada = 1;
  await f.room.post({ author: f.human, threadId: first.thread, text: '@和田 停止回数 1 で受け付け' });
  f.state.stops.wada = 0;
  f.control.deliverManual = true;
  const pumping = f.room.pump();
  await until(() => f.control.deliveries.length === 1);
  f.state.stops.wada = 1; // 配達中に停止と再開が済んだ
  f.control.deliveries[0].finish({ status: 'not-sent', reason: 'stopped' });
  await pumping;
  f.control.deliverManual = false;
  const items = f.stored(first.thread).deliveries;
  assert.equal(items.length, 2);
  assert.deepEqual(items.map(item => item.state), ['dropped', 'unread']);
  assert.equal(items[0].reason, 'recipient-stopped');
  await f.room.pump();
  assert.equal(f.stored(first.thread).deliveries[1].state, 'delivered');
});

test('配達: 配達の結果の記録の時点で宛先がいまも停止中なら、計画の項目はすべて取り下げる（sending のまま残さない）', async t => {
  const f = build(t);
  const first = await f.room.post({ author: f.resident('ueki', 'Ueki'), text: '@和田 お願い' });
  f.control.deliverManual = true;
  const pumping = f.room.pump();
  await until(() => f.control.deliveries.length === 1);
  f.state.stops.wada = 1;
  f.state.stopped.add('wada');
  f.control.deliveries[0].finish({ status: 'not-sent', reason: 'stopped' });
  await pumping;
  f.control.deliverManual = false;
  assert.equal(f.stored(first.thread).deliveries[0].state, 'dropped');
});
