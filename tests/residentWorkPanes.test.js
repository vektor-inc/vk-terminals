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
