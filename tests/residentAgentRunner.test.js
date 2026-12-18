'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { keepStartTime } = require('../utils/residentAgentRunner');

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
