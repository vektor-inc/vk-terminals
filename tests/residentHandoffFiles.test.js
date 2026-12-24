'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createHandoffFiles, MAX_PENDING_FILE_BYTES } = require('../utils/residentHandoffFiles');
const { createResidentFiles } = require('../utils/residentAgentFiles');
const { ackMark } = require('../utils/residentHandoffPolicy');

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
  const body = files.readSummary('one', REQUEST);
  assert.ok(body.startsWith('決まったこと'));
  assert.ok(body.includes(ackMark(REQUEST)), '完了印の案内は要点のファイルの中だけにある');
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

test('預かる文: 4,000 文字の日本語・補助平面文字・JSON のエスケープを含む 10 件が、保存・再読み込み・削除までできる（書き込みと読み込みの上限が同じ）', () => withDir(dir => {
  const files = createHandoffFiles(dir);
  const texts = [
    'あ'.repeat(4000), '😀'.repeat(4000), '"\\'.repeat(2000), '\n'.repeat(1999) + 'x', 'い'.repeat(4000),
    '😀'.repeat(3999) + 'a', 'う'.repeat(4000), '"'.repeat(4000), '𠮷'.repeat(4000), 'え'.repeat(4000),
  ];
  for (const text of texts) assert.equal(files.addPending('one', text).ok, true);
  assert.equal(files.addPending('one', 'もう 1 件').reason, 'full');
  const size = fs.statSync(path.join(dir, 'resident-agents', fs.readdirSync(path.join(dir, 'resident-agents')).find(name => name.endsWith('.pending')))).size;
  assert.ok(size > 64 * 1024, '旧い 64 KiB の上限を超える大きさ');
  assert.ok(size <= MAX_PENDING_FILE_BYTES);
  const listed = files.listPending('one');
  assert.equal(listed.length, 10, '再読み込みしても全件ある');
  assert.deepEqual(listed.map(item => item.text), texts);
  files.setPendingState('one', listed[0].id, 'unknown');
  assert.equal(files.listPending('one')[0].state, 'unknown');
  for (const item of listed) files.removePending('one', item.id);
  assert.deepEqual(files.listPending('one'), []);
}));

test('預かる文: 読み込みでも登録と同じ検査を通し、制御文字を含む項目は届けない', () => withDir(dir => {
  const files = createHandoffFiles(dir);
  const ok = files.addPending('one', '普通の文').item;
  const file = path.join(dir, 'resident-agents', fs.readdirSync(path.join(dir, 'resident-agents')).find(name => name.endsWith('.pending')));
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  value.items.push({ id: OTHER, text: 'ls\x1b[201~\r', at: 1 }, { id: REQUEST, text: '\u202e反転', at: 1 });
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  assert.deepEqual(files.listPending('one').map(item => item.id), [ok.id]);
}));

test('定義の無い要点・預かった文のファイルは、状態ファイルが無くても回収する。定義があるもの・他人のファイル・リンクは消さない', () => withDir(dir => {
  const files = createHandoffFiles(dir);
  files.saveSummary('gone', REQUEST, 'a');
  files.addPending('gone', '残り');
  const kept = files.saveSummary('one', REQUEST, 'b');
  const directory = path.join(dir, 'resident-agents');
  const outside = path.join(dir, 'outside.txt');
  fs.writeFileSync(outside, 'x');
  const key = createHash('sha256').update('linked').digest('hex');
  fs.symlinkSync(outside, path.join(directory, `${key}-${REQUEST}.handoff`));
  fs.writeFileSync(path.join(directory, 'unrelated.txt'), 'y');
  assert.equal(files.sweepOrphans(['one']), 2);
  assert.equal(fs.existsSync(kept), true);
  assert.equal(fs.existsSync(outside), true, 'リンクは辿らず、消さない');
  assert.equal(fs.existsSync(path.join(directory, 'unrelated.txt')), true);
  assert.deepEqual(files.listPending('gone'), []);
}));

test('保存先のフォルダを、会話の記録と同じ条件で確かめ、確かめた実体のパスを保存・読み取り・削除・回収・CLI への受け渡しで使う（別名のフォルダでも止まらない）', () => withDir(dir => {
  const real = fs.realpathSync(dir);
  const alias = path.join(real, 'alias-data');
  fs.mkdirSync(path.join(real, 'actual-data'));
  fs.symlinkSync(path.join(real, 'actual-data'), alias);
  for (const origin of [dir, alias]) { // os.tmpdir()（/var → /private/var の別名を含む）と、データフォルダ自体が別名のとき
    const files = createHandoffFiles(origin);
    assert.equal(files.canUse(), true);
    const file = files.saveSummary('one', REQUEST, '要点');
    const folder = path.dirname(file);
    assert.equal(folder, fs.realpathSync(folder), '渡すパスは確かめた実体のパス');
    assert.equal(path.basename(folder), 'resident-agents');
    assert.equal(fs.readFileSync(file, 'utf8').startsWith('要点'), true);
    assert.equal(files.readSummary('one', REQUEST).startsWith('要点'), true);
    files.addPending('one', '文');
    assert.equal(files.listPending('one').length, 1);
    files.removeSummaries('one', null);
    assert.equal(fs.existsSync(file), false, '削除も同じ実体のパスで行う');
    assert.equal(files.sweepOrphans([]), 1, '回収も同じ実体のパスで行う（預けた文のファイル）');
  }
}));

test('保存先のフォルダを確かめられない構成では、引き継ぎを始めず（canUse が偽）、保存は例外になる（既存の失敗の扱いに乗る）', () => withDir(dir => {
  const files = createHandoffFiles(dir);
  assert.equal(files.canUse(), true);
  fs.chmodSync(dir, 0o777);
  assert.equal(files.canUse(), false);
  assert.throws(() => files.saveSummary('one', REQUEST, '要点'));
  assert.throws(() => files.addPending('one', '文'));
  assert.equal(files.sweepOrphans([]), 0);
  fs.chmodSync(dir, 0o700);
  assert.equal(files.canUse(), true);
}));

// #784: 依頼ファイルも同じ保護と回収を通し、リンク先に書き込まない。
test('要約依頼は 0600 の新規ファイルに保存し、完了・定義削除で回収する', () => withDir(dir => {
  const files = createHandoffFiles(dir);
  const file = files.saveRequest('one', REQUEST);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(file, 'utf8'), /<<<VK_HANDOFF_BEGIN /);
  files.removeRequest('one', REQUEST);
  assert.equal(fs.existsSync(file), false);
  const outside = path.join(dir, 'outside');
  fs.writeFileSync(outside, 'unchanged');
  fs.symlinkSync(outside, file);
  files.saveRequest('one', REQUEST);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'unchanged');
  files.removeSummaries('one');
  assert.equal(fs.existsSync(file), false);
  files.saveRequest('gone', REQUEST);
  assert.equal(files.sweepOrphans(['one']), 1);
}));
