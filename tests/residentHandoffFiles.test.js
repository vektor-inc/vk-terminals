'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHandoffFiles } = require('../utils/residentHandoffFiles');
const { createResidentFiles } = require('../utils/residentAgentFiles');

const REQUEST = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const withDir = body => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-files-'));
  try { return body(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

test('要点は 0600 で保存し、サイズの上限を超える・空の要点は保存しない。リンクは読まない', () => withDir(dir => {
  const files = createHandoffFiles(dir);
  const file = files.saveSummary('one', REQUEST, '決まったこと');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(files.readSummary('one', REQUEST), '決まったこと');
  assert.throws(() => files.saveSummary('one', REQUEST, '   '));
  assert.throws(() => files.saveSummary('one', REQUEST, 'あ'.repeat(9000)));
  assert.throws(() => files.saveSummary('one', '../x', 'a'));
  const link = files.summaryFile('one', OTHER);
  fs.symlinkSync(file, link);
  assert.throws(() => files.readSummary('one', OTHER));
  fs.chmodSync(file, 0o644);
  assert.throws(() => files.readSummary('one', REQUEST));
}));

test('使わなかった要点は消し、いまの会話が参照している要点だけ残す', () => withDir(dir => {
  const files = createHandoffFiles(dir);
  const kept = files.saveSummary('one', REQUEST, 'a');
  const dropped = files.saveSummary('one', OTHER, 'b');
  const alien = files.saveSummary('two', OTHER, 'c');
  files.removeSummaries('one', REQUEST);
  assert.equal(fs.existsSync(kept), true);
  assert.equal(fs.existsSync(dropped), false);
  assert.equal(fs.existsSync(alien), true, '別の常駐エージェントのものには触れない');
  files.removeSummaries('one');
  assert.equal(fs.existsSync(kept), false);
}));

test('預かった文は 0600 で保存し、上限・制御文字を拒否し、取り消せる。定義の削除で要点と一緒に消える', () => withDir(dir => {
  const files = createHandoffFiles(dir);
  const added = files.addPending('one', '終わったら送って\n2 行目');
  assert.equal(added.ok, true);
  assert.equal(fs.statSync(path.join(dir, 'resident-agents')).isDirectory(), true);
  assert.deepEqual(files.listPending('one').map(item => item.text), ['終わったら送って\n2 行目']);
  for (const bad of ['', '  ', 'a\x00b', 'a\x1b[31mb', 'あ'.repeat(4001), null, 5]) assert.equal(files.addPending('one', bad).ok, false, String(bad));
  for (let i = 0; i < 9; i += 1) assert.equal(files.addPending('one', `n${i}`).ok, true);
  assert.deepEqual(files.addPending('one', 'あふれ'), { ok: false, reason: 'full' });
  files.removePending('one', added.item.id);
  assert.equal(files.listPending('one').length, 9);
  const summary = files.saveSummary('one', REQUEST, 'a');
  createResidentFiles(dir).remove('one');
  assert.equal(fs.existsSync(summary), false);
  assert.deepEqual(files.listPending('one'), []);
}));

test('記録は引き継ぎの項目を残し、不正な値はその項目だけ捨てる（記録全体は壊さない）', () => withDir(dir => {
  const files = createResidentFiles(dir);
  const base = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '1', conversationId: REQUEST, failures: 0, error: '', definitionHash: 'x' };
  files.save({ ...base, handoff: { phase: 'switching', requestId: OTHER, previousConversationId: REQUEST, startedAt: 5 }, handoffFailures: 2, handoffRetryAt: 99, handoffNotice: 'failed', handoffHalted: true, handoffSummaryId: OTHER });
  assert.deepEqual(files.read('one').handoff, { phase: 'switching', requestId: OTHER, previousConversationId: REQUEST, startedAt: 5 });
  assert.equal(files.read('one').handoffFailures, 2);
  assert.equal(files.read('one').handoffNotice, 'failed');
  assert.equal(files.read('one').handoffHalted, true);
  files.save({ ...base, handoff: { phase: 'bogus' }, handoffFailures: 9, handoffRetryAt: 'x', handoffNotice: 'weird', handoffHalted: 'yes', handoffSummaryId: '../x' });
  const read = files.read('one');
  for (const key of ['handoff', 'handoffFailures', 'handoffRetryAt', 'handoffNotice', 'handoffHalted', 'handoffSummaryId']) assert.equal(key in read, false, key);
}));
