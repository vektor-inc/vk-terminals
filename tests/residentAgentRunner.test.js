'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { keepStartTime, createPersist } = require('../utils/residentAgentRunner');

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

// 結果ファイルの保存を記録し、保存のたびに待っている側へ知らせる（固定時間の待ちを使わない）。
function fixture(list, state = {}) {
  const saves = [];
  const waiters = [];
  const full = { pid: 4321, token: 't', conversationId: null, exited: false, error: '', ...state };
  const save = () => { saves.push({ ...full }); waiters.splice(0).forEach(resolve => resolve()); };
  const nextSave = () => new Promise(resolve => waiters.push(resolve));
  const retry = keepStartTime(full, save, { list, interval: 1 });
  return { state: full, saves, nextSave, retry };
}

test('最初のプロセス表の取得に失敗しても、取れるまでランナー自身が取り直して lstart を保存する', async () => {
  let calls = 0;
  const list = async () => {
    calls++;
    if (calls === 1) throw new Error('ps timeout');
    if (calls === 2) return new Map([[1, { lstart: 'other' }]]); // 表にまだ自分が載らない
    return new Map([[4321, { lstart: 'Fri Dec 18 21:00:00 2026' }]]);
  };
  const f = fixture(list);
  const saved = f.nextSave();
  f.retry.start();
  await saved;
  assert.equal(f.state.lstart, 'Fri Dec 18 21:00:00 2026');
  assert.equal(f.saves.length, 1);
  assert.equal(f.saves[0].lstart, 'Fri Dec 18 21:00:00 2026');
  assert.equal(calls, 3);
  // 取れたあとは取り直さない。
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 3);
});

test('会話 ID の保存と競合しても、lstart も会話 ID も失わない', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const list = async () => { await gate; return new Map([[4321, { lstart: 'L1' }]]); };
  const f = fixture(list);
  const saved = f.nextSave();
  f.retry.start();
  // 取得の待ち中に、poll が会話 ID を保存する（同じ state を書く）。
  f.state.conversationId = 'conv-1';
  release();
  await saved;
  assert.equal(f.state.lstart, 'L1');
  assert.equal(f.state.conversationId, 'conv-1');
  assert.deepEqual(f.saves.at(-1), { ...f.state });
});

test('CLI が終了したら取り直しを打ち切り、終了後には保存しない', async () => {
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const list = async () => { calls++; if (calls === 1) throw new Error('busy'); await gate; return new Map([[4321, { lstart: 'late' }]]); };
  const f = fixture(list);
  f.retry.start();
  // 2回目の取得が待ち中のときに終了する。
  await new Promise(resolve => { const timer = setInterval(() => { if (calls >= 2) { clearInterval(timer); resolve(); } }, 1); });
  f.state.exited = true;
  f.retry.stop();
  release();
  await flush();
  assert.equal(f.state.lstart, undefined);
  assert.equal(f.saves.length, 0);
  assert.equal(calls, 2);
});

test('すでに lstart があれば何もしない', async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; return new Map(); }, { lstart: 'known' });
  f.retry.start();
  await flush();
  assert.equal(calls, 0);
});

test('起動時刻が取れたあとに保存が失敗しても、取り直さずに書き込みだけを再試行し、成功した時点で終える', { timeout: 5000 }, async () => {
  let calls = 0;
  const list = async () => { calls++; return new Map([[4321, { lstart: 'L1' }]]); };
  const saves = [];
  const waiters = [];
  const state = { pid: 4321, token: 't', conversationId: null, exited: false, error: '' };
  let failures = 2;
  const save = () => {
    if (failures-- > 0) throw new Error('ENOSPC');
    saves.push({ ...state }); waiters.splice(0).forEach(resolve => resolve());
  };
  const retry = keepStartTime(state, save, { list, interval: 1 });
  const done = new Promise(resolve => waiters.push(resolve));
  retry.start();
  await done;
  assert.equal(saves.length, 1);
  assert.equal(saves[0].lstart, 'L1');
  assert.equal(calls, 1); // 取得済みの時刻を使い、プロセス表は取り直さない。
  await flush();
  assert.equal(failures, -1);
  assert.equal(saves.length, 1); // 成功したあとは書かない。
});

test('起動時刻の保存を再試行している間に CLI が終了したら打ち切る', { timeout: 5000 }, async () => {
  let saves = 0;
  const state = { pid: 4321, token: 't', exited: false };
  const gate = {};
  const retry = keepStartTime(state, () => { saves++; if (saves === 2) { state.exited = true; gate.resolve(); } throw new Error('ENOSPC'); },
    { list: async () => new Map([[4321, { lstart: 'L1' }]]), interval: 1 });
  const done = new Promise(resolve => { gate.resolve = resolve; });
  retry.start();
  await done;
  await flush();
  assert.equal(saves, 2);
});

test('保存の失敗は例外にせず、成功するまで再試行して最新の state を書く。上限を超えたら諦める', async () => {
  const written = [];
  const waiters = [];
  const state = { conversationId: 'a' };
  let failures = 2;
  const persist = createPersist(() => {
    if (failures-- > 0) throw new Error('ENOSPC');
    written.push(state.conversationId); waiters.splice(0).forEach(resolve => resolve());
  }, { interval: 1 });
  const done = new Promise(resolve => waiters.push(resolve));
  assert.equal(persist(), false); // 例外にならない
  state.conversationId = 'b'; // 失敗中に state が更新されても、再試行は最新を書く
  await done;
  assert.deepEqual(written, ['b']);
  await flush();
  assert.deepEqual(written, ['b']);
  let attempts = 0;
  const last = {};
  const lastTry = new Promise(resolve => { last.resolve = resolve; });
  const hopeless = createPersist(() => { attempts++; if (attempts === 4) last.resolve(); throw new Error('EIO'); }, { interval: 1, limit: 3, exited: () => true });
  hopeless();
  await lastTry;
  await new Promise(resolve => setTimeout(resolve, 5)); // 4回目の後にタイマーが残らないことを確かめる
  assert.equal(attempts, 4); // 最初の1回 + 再試行3回
});

test('A16: 稼働中は上限を越えて失敗しても再試行を続け、書き込みが戻れば、頼み直さなくても同じ ID を保存する', { timeout: 5000 }, async () => {
  const state = { conversationId: 'a', exited: false };
  let attempts = 0;
  let recovered;
  const done = new Promise(resolve => { recovered = resolve; });
  const written = [];
  // 上限（3）の3倍を越える失敗のあと、書き込みが戻る。
  const persist = createPersist(() => {
    attempts++;
    if (attempts <= 10) throw new Error('ENOSPC');
    written.push(state.conversationId); recovered();
  }, { interval: 1, limit: 3, exited: () => state.exited });
  persist(); // poll が頼むのはこの1回だけ（同じ ID では頼み直さない）
  await done;
  assert.deepEqual(written, ['a']);
  assert.equal(attempts, 11);
});

test('A16: 終了後の上限は、稼働中の失敗の回数に影響されず、終了の時点から数える', { timeout: 5000 }, async () => {
  const state = { exited: false };
  let attempts = 0;
  let atExit = 0;
  const last = {};
  const lastTry = new Promise(resolve => { last.resolve = resolve; });
  const persist = createPersist(() => {
    attempts++;
    if (state.exited && attempts - atExit === 4) last.resolve();
    throw new Error('EIO');
  }, { interval: 1, limit: 3, exited: () => state.exited });
  persist();
  // 稼働中に上限を越えて失敗してから、CLI が終了する。
  await new Promise(resolve => { const watch = setInterval(() => { if (attempts >= 10) { clearInterval(watch); resolve(); } }, 1); });
  state.exited = true; atExit = attempts;
  persist.settleExit();
  await lastTry;
  await new Promise(resolve => setTimeout(resolve, 5)); // 上限のあとにタイマーが残らないことを確かめる
  assert.equal(attempts - atExit, 4); // 終了後は、再試行の上限（3）まで試して諦める
});

test('#839: CLI は、PATH のフォルダを OS と同じ規則で解決した場所から探し、CLI 自体のリンクはそのまま使う', { skip: process.platform === 'win32' }, t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { resolveCommand } = require('../utils/residentAgentRunner');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vk-command-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const folder of ['real/sub', 'entry']) fs.mkdirSync(path.join(dir, folder), { recursive: true });
  fs.symlinkSync(path.join(dir, 'real', 'sub'), path.join(dir, 'entry', 'link'));
  fs.writeFileSync(path.join(dir, 'target'), '#!/bin/sh\n', { mode: 0o755 });
  fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'real', 'claude'));
  fs.writeFileSync(path.join(dir, 'entry', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const PATH = `${dir}/entry/link/..`;
  const env = { PATH };
  assert.equal(resolveCommand('claude', env), path.join(dir, 'real', 'claude'));
  assert.equal(env.PATH, PATH);
  // 解決できないフォルダは飛ばす。
  assert.throws(() => resolveCommand('claude', { PATH: `${dir}/missing/../entry` }), { code: 'ENOENT' });
});
