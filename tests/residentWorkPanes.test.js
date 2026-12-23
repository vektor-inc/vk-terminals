'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createResidentWorkPanes } = require('../utils/residentWorkPanes');
const request = { cwd: '/tmp', engine: 'claude', text: '作業', purpose: '確認', requestId: 'one' };
function fixture() {
  let saved = []; let calls = 0; let finish;
  const files = { load: () => structuredClone(saved), save: entries => { saved = structuredClone(entries); } };
  const deps = { files, alive: () => true, authorize: () => ({ ok: true, directory: { path: '/tmp' } }), create: async (source, input, directory, entry, bind) => { calls++; bind({ pane: String(calls) }); await new Promise(r => { finish = r; }); return { ok: true }; } };
  return { deps, make: () => createResidentWorkPanes(deps), calls: () => calls, finish: () => finish(), saved: () => saved };
}
test('並行する同じ ID は一度だけ開き、異なる本文を拒否し、再起動でも再作成しない', async () => {
  const f = fixture(); const work = f.make(); const source = { residentId: 'a', name: '名前' };
  const first = work.open(source, request); const second = work.open(source, request);
  assert.equal(f.calls(), 1); assert.equal((await work.open(source, { ...request, text: '別' })).reason, 'request-id-conflict');
  f.finish(); assert.deepEqual(await first, await second);
  assert.equal((await f.make().open(source, request)).pane, '1'); assert.equal(f.calls(), 1);
});
test('起動中も予約に数え、常駐2つ・全体6つの上限を守る', async () => {
  const f = fixture(); f.deps.create = async (source, input, directory, entry, bind) => { bind({ pane: input.requestId }); return { ok: true }; };
  const work = f.make(); const jobs = [];
  for (const owner of ['a', 'b', 'c']) for (let i = 0; i < 2; i++) jobs.push(work.open({ residentId: owner, name: owner }, { ...request, requestId: owner + i }));
  assert.equal((await work.open({ residentId: 'd' }, request)).reason, 'work-pane-limit'); await Promise.all(jobs);
  assert.equal((await f.make().open({ residentId: 'a' }, { ...request, requestId: 'new' })).reason, 'work-pane-limit');
});
test('中断した予約は開き直さず、起動失敗と閉鎖では枠を戻す', async () => {
  const f = fixture(); const work = f.make(); const source = { residentId: 'a', name: 'a' };
  const job = work.open(source, request);
  assert.equal((await f.make().open(source, request)).reason, 'launch-unconfirmed');
  f.finish(); await job;
  f.deps.alive = () => false; f.deps.create = async () => ({ ok: false, reason: 'launch-failed' });
  const restored = f.make(); assert.equal((await restored.open(source, { ...request, requestId: 'two' })).reason, 'launch-failed');
  assert.equal(f.saved()[0].phase, 'closed');
});

test('台帳は0600で保存し、本文を残さず、リンクに差し替えた台帳は拒否する', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'work-ledger-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = require('../utils/residentWorkPanes').createWorkPaneFiles(directory);
  assert.deepEqual(files.load(), []); files.save([]);
  const file = path.join(directory, 'resident-agents/work-panes.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600); assert.deepEqual(files.load(), []);
  const service = createResidentWorkPanes({ files, authorize: () => ({ ok: true, directory: { path: '/tmp' } }), alive: () => true,
    create: async (source, input, directory, entry, bind) => { bind({ pane: '7' }); return { ok: true }; } });
  const result = await service.open({ residentId: 'owner', name: '名前' }, { ...request, text: '保存してはいけない依頼本文' });
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8').includes('保存してはいけない依頼本文'), false);
  assert.equal(files.load()[0].pane, '7');
  fs.renameSync(file, file + '.old'); fs.symlinkSync(file + '.old', file); assert.throws(() => files.load());
});

// 再起動と履歴整理の境界を、保存済みの台帳から再現する。
test('2000件の履歴は古い終了分を整理し、最近のIDと生きたペインを残す', async () => {
  const f = fixture();
  f.deps.create = async (_s, _r, _d, _e, bind) => { bind({ pane: 'live' }); return { ok: true }; };
  const source = { residentId: 'a', name: 'a' };
  await f.make().open(source, request);
  const base = f.saved()[0];
  f.deps.files.save(Array.from({ length: 2000 }, (_, i) => ({ ...base, key: String(i), requestId: String(i), fingerprint: require('../utils/residentWorkPaneRequest').workPaneRequestFingerprint({ ...request, requestId: String(i) }), phase: i === 0 ? 'open' : ['closed', 'failed', 'uncertain'][i % 3], slotReleased: i !== 0, pane: i === 0 ? 'live' : 'gone' })));
  f.deps.alive = e => e.pane === 'live';
  const work = f.make();
  assert.equal((await work.open(source, { ...request, requestId: 'new' })).ok, true);
  assert.ok(work.find('0')); assert.ok(work.find('1999')); assert.equal(work.find('1'), undefined);
  assert.ok(f.saved().length <= 2000);
  assert.equal((await f.make().open(source, { ...request, requestId: '1999' })).pane, 'live');
});
test('復元前の照合では枠を戻さず、復元後に不在の不明予約だけ枠を戻す', async () => {
  const f = fixture(); const source = { residentId: 'a', name: 'a' };
  f.deps.create = async (_s, _r, _d, _e, bind) => { bind({ pane: '7' }); return { ok: true }; };
  await f.make().open(source, request);
  const base = f.saved()[0];
  f.deps.files.save([{ ...base, phase: 'reserved' }, { ...base, key: 'other', requestId: 'other', fingerprint: require('../utils/residentWorkPaneRequest').workPaneRequestFingerprint({ ...request, requestId: 'other' }), phase: 'reserved', pane: '8' }]);
  let restoredLive = false; f.deps.restorationComplete = false; f.deps.alive = e => restoredLive && e.pane === '7';
  const work = f.make(); work.reconcile();
  assert.equal((await work.open(source, { ...request, requestId: 'new' })).reason, 'work-pane-limit');
  restoredLive = true;
  work.finishRestoration();
  assert.equal(work.find(base.key).slotReleased, undefined);
  assert.equal(work.find('other').slotReleased, true);
  assert.equal((await work.open(source, { ...request, requestId: 'other' })).reason, 'launch-unconfirmed');
  assert.equal((await work.open(source, { ...request, requestId: 'new' })).ok, true);
});
test('起動中の例外で不明になっても、ペイン消失後に枠を戻す', async () => {
  const f = fixture(); let live = true; f.deps.alive = () => live;
  f.deps.create = async (_s, _r, _d, _e, bind) => { bind({ pane: '7' }); throw Error('interrupted'); };
  const work = f.make(); const source = { residentId: 'a', name: 'a' };
  await work.open(source, request); live = false; work.reconcile();
  assert.equal(work.entries()[0].slotReleased, true);
  assert.equal((await work.open(source, request)).reason, 'launch-unconfirmed');
});
test('状態の変化と閉鎖だけを通知し、同じ状態の報告では再通知しない', async () => {
  const f = fixture(); let live = true, state = { displayStatus: 'running' }; const changes = [];
  f.deps.alive = () => live; f.deps.paneState = () => state; f.deps.notify = delta => changes.push(delta);
  f.deps.create = async (_s, _r, _d, _e, bind) => { bind({ pane: '7' }); return { ok: true }; };
  const work = f.make(); const result = await work.open({ residentId: 'a', name: 'a' }, request);
  work.reconcile(); const count = changes.length; work.reconcile(); assert.equal(changes.length, count);
  for (const [value, expected] of [[{ displayStatus: 'idle' }, 'idle'], [{ displayStatus: 'waiting' }, 'waiting'], [{ displayStatus: 'idle', backgroundWorkRunning: true }, 'busy']]) {
    state = value; work.reconcile(); assert.equal(changes.at(-1)[0].state, expected);
  }
  live = false; work.reconcile(); assert.deepEqual(changes.at(-1), [{ key: result.workKey, state: 'closed' }]);
});

test('台帳の読み取り失敗とID競合には次の行動を示す応答を返す', async () => {
  const f = fixture(); f.deps.files.load = () => { throw Error('private error'); };
  const result = await f.make().open({ residentId: 'a' }, request);
  assert.equal(result.reason, 'ledger-unavailable'); assert.match(result.message, /利用者/); assert.doesNotMatch(result.message, /private error/);
  const g = fixture(); const work = g.make(); const job = work.open({ residentId: 'a' }, request);
  const conflict = await work.open({ residentId: 'a' }, { ...request, text: 'different' });
  assert.match(conflict.message, /新しい ID/); g.finish(); await job;
});
test('整理済みの鍵を相談ルームから読み直すと閉じた記録として返す', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'work-room-prune-'));
  const files = require('../utils/residentRoomFiles').createRoomFiles(directory);
  t.after(() => { files.releaseOwnership(); files.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const f = fixture(); let live = true; f.deps.alive = () => live;
  f.deps.create = async (_s, _r, _d, _e, bind) => { bind({ pane: '7' }); return { ok: true }; };
  const source = { residentId: 'a', name: 'a' };
  await f.make().open(source, request); const base = f.saved()[0];
  f.deps.files.save([base, ...Array.from({ length: 1001 }, (_, i) => ({ ...base, key: String(i), requestId: String(i), phase: 'closed', pane: 'gone' }))]);
  const work = f.make();
  const room = require('../utils/residentRoom').createResidentRoom({ files, autoPump: false, maxRounds: () => 10, listDefinitions: () => ({ agents: [] }), workPaneState: key => work.state(key) });
  t.after(() => room.close());
  const logged = await room.recordWorkPane(source, base);
  assert.equal((await room.readFull(logged.thread)).thread.messages[0].workPane.state, 'idle');
  live = false;
  await work.open(source, { ...request, requestId: 'new' });
  assert.equal(work.find(base.key), undefined);
  assert.equal((await room.readFull(logged.thread)).thread.messages[0].workPane.state, 'closed');
});

test('開いたペインも復元前には閉鎖せず、生きた状態で戻ったら枠を維持する', async () => {
  const f = fixture(); const job = f.make().open({ residentId: 'a' }, request); f.finish(); await job;
  let live = false; f.deps.alive = () => live; f.deps.restorationComplete = false;
  const restored = f.make(); restored.reconcile();
  assert.equal(restored.entries()[0].phase, 'open');
  live = true; restored.finishRestoration();
  assert.equal(restored.entries()[0].phase, 'open');
});

test('復元未完でも今回開いたペインだけ閉鎖を照合する', async () => {
  const f = fixture(); f.deps.restorationComplete = false;
  let live = true; const notices = []; f.deps.alive = () => live; f.deps.notify = delta => notices.push(...delta);
  f.deps.create = async (_s, _r, _d, _e, bind) => { bind({ pane: '7' }); return { ok: true }; };
  const previous = f.make(); await previous.open({ residentId: 'old' }, request);
  const old = f.saved()[0]; const work = f.make();
  const result = await work.open({ residentId: 'new' }, request);
  live = false; work.reconcile();
  assert.equal(work.find(old.key).phase, 'open'); assert.equal(work.find(result.workKey).phase, 'closed');
  assert.ok(notices.some(n => n.key === result.workKey && n.state === 'closed'));
});
test('失敗しても残ったペインは枠を保持し失敗表示を通知、閉鎖時に戻す', async () => {
  const f = fixture(); let live = true; const notices = []; f.deps.alive = () => live; f.deps.notify = delta => notices.push(...delta);
  f.deps.create = async (_s, _r, _d, entry, bind) => { bind({ pane: '7' }); entry.phase = 'failed'; return { ok: true }; };
  const work = f.make(), source = { residentId: 'a' };
  const first = await work.open(source, request); await work.open(source, { ...request, requestId: 'two' });
  assert.equal(work.state(first.workKey), 'failed'); assert.ok(notices.some(n => n.state === 'failed'));
  assert.equal((await work.open(source, { ...request, requestId: 'three' })).reason, 'work-pane-limit');
  live = false; work.reconcile(); assert.equal(work.state(first.workKey), 'closed');
  assert.equal((await work.open(source, { ...request, requestId: 'three' })).ok, true);
});
