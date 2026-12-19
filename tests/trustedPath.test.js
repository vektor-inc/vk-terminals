'use strict';
// 会話の記録・statusline のファイルの境界（A13）: 信頼する起点から対象までの各フォルダが、本人所有でほかの利用者が書き込めない実体であること。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const trusted = require('../utils/trustedPath');
const transcript = require('../utils/residentHandoffTranscript');
const { readStatuslinePercent } = require('../utils/residentHandoffReaders');
const { writeContext } = require('../utils/residentStatusline');

const ID = '11111111-1111-4111-8111-111111111111';
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-trusted-')));

test('起点から対象までの各フォルダを確かめ、確かめた実体のパスを返す。リンク・ほかの利用者が書けるフォルダ・「..」は外す', () => {
  const root = temp();
  try {
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    assert.equal(trusted.trustedDirectory(root, ['a', 'b']), path.join(root, 'a', 'b'));
    assert.equal(trusted.trustedFilePath(root, ['a', 'b'], 'x.jsonl'), path.join(root, 'a', 'b', 'x.jsonl'));
    assert.equal(trusted.trustedDirectory(root, ['a', '..']), null);
    assert.equal(trusted.trustedDirectory(root, ['a/b']), null);
    assert.equal(trusted.trustedDirectory(root, ['none']), null);
    fs.chmodSync(path.join(root, 'a'), 0o775); // 途中のフォルダを、ほかの利用者が書き込める状態にする
    assert.equal(trusted.trustedDirectory(root, ['a', 'b']), null, '途中のフォルダが書き込み可能なら、その下は信頼しない');
    fs.chmodSync(path.join(root, 'a'), 0o755);
    const outside = temp();
    fs.symlinkSync(outside, path.join(root, 'link'));
    assert.equal(trusted.trustedDirectory(root, ['link']), null, '途中のリンクは辿らない');
    const linkedRoot = path.join(os.tmpdir(), `vk-trusted-link-${process.pid}`);
    fs.symlinkSync(root, linkedRoot);
    assert.equal(trusted.trustedDirectory(linkedRoot, ['a']), path.join(root, 'a'), '起点自体のリンクは認め、実体を基準にする');
    fs.rmSync(linkedRoot, { force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.chmodSync(root, 0o777);
    assert.equal(trusted.trustedDirectory(root, ['a']), null, '起点がほかの利用者に書き込める場合も信頼しない');
  } finally { fs.chmodSync(root, 0o755); fs.rmSync(root, { recursive: true, force: true }); }
});

test('会話の記録は、設定フォルダから対象までの途中のフォルダが信頼できないとき、探さない（読まない）', () => {
  const root = temp();
  try {
    const project = path.join(root, 'projects', '-tmp-x');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${ID}.jsonl`), '');
    assert.equal(transcript.claudeTranscriptFile(root, ID), path.join(project, `${ID}.jsonl`));
    fs.chmodSync(path.join(root, 'projects'), 0o777);
    assert.equal(transcript.claudeTranscriptFile(root, ID), null, '途中のフォルダが書き込み可能');
    fs.chmodSync(path.join(root, 'projects'), 0o755);
    fs.chmodSync(project, 0o777);
    assert.equal(transcript.claudeTranscriptFile(root, ID), null, '作業フォルダ名のフォルダが書き込み可能');
    fs.chmodSync(project, 0o755);
    const day = path.join(root, 'sessions', '2026', '12', '19');
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-2026-12-19T10-00-00-${ID}.jsonl`), '');
    assert.equal(transcript.codexRolloutFile(path.join(root, 'sessions'), ID), path.join(day, `rollout-2026-12-19T10-00-00-${ID}.jsonl`));
    fs.chmodSync(path.join(root, 'sessions', '2026'), 0o777);
    assert.equal(transcript.codexRolloutFile(path.join(root, 'sessions'), ID), null, '日付のフォルダの途中が書き込み可能');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('statusline のファイルは、専用フォルダの親から確かめ、親が書き込み可能・専用フォルダがリンクなら読まず、書かない', () => {
  const root = temp();
  try {
    const dir = path.join(root, 'background-work-abc');
    fs.mkdirSync(dir, { mode: 0o700 });
    const target = path.join(dir, 'context.json');
    assert.equal(writeContext(target, { percent: 12, sessionId: 'abc' }), true);
    assert.equal(readStatuslinePercent(target, 'abc'), 12);
    fs.chmodSync(root, 0o777); // 専用フォルダの親が、ほかの利用者に書き込める
    assert.equal(readStatuslinePercent(target, 'abc'), null, '読まない（会話の記録からの計算に切り替わる）');
    assert.equal(writeContext(target, { percent: 99, sessionId: 'abc' }), false, '書かない');
    fs.chmodSync(root, 0o755);
    assert.equal(readStatuslinePercent(target, 'abc'), 12, '書かれていない');
    const real = path.join(root, 'real');
    fs.mkdirSync(real, { mode: 0o700 });
    fs.symlinkSync(real, path.join(root, 'background-work-link'));
    assert.equal(writeContext(path.join(root, 'background-work-link', 'context.json'), { percent: 1 }), false, '専用フォルダがリンクなら書かない');
  } finally { fs.chmodSync(root, 0o755); fs.rmSync(root, { recursive: true, force: true }); }
});

test('A13: 起点より上の祖先も、本人か root の所有で、ほかの利用者が書き込めないこと（スティッキービット付きは可）を確かめる', () => {
  const root = temp();
  try {
    const origin = path.join(root, 'config');
    fs.mkdirSync(path.join(origin, 'sub'), { recursive: true });
    assert.equal(trusted.trustedDirectory(origin, ['sub']), path.join(origin, 'sub'), '通常の置き場（macOS・Linux の一時フォルダ配下）は今までどおり使える');
    fs.chmodSync(root, 0o777); // 起点の親が、ほかの利用者に書き込める
    assert.equal(trusted.trustedDirectory(origin, ['sub']), null, '起点の親が書き込み可能なら信頼しない');
    fs.chmodSync(root, 0o1777); // スティッキービット付き（共有の一時フォルダと同じ）
    assert.equal(trusted.trustedDirectory(origin, ['sub']), path.join(origin, 'sub'), 'スティッキービット付きは認める');
    fs.chmodSync(root, 0o775);
    assert.equal(trusted.trustedDirectory(origin, []), null, 'グループが書き込める祖先も信頼しない');
  } finally { fs.chmodSync(root, 0o755); fs.rmSync(root, { recursive: true, force: true }); }
});
