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
// 既定では、グループの書き込み権限を受け入れない（実機の /etc に頼らず、どの環境でも同じ結果にする）。受け入れる条件は、下の専用のテストで識別を渡して確かめる。
test.before(() => trusted.overrideIdentityForTest({ platform: 'linux', accountFiles: { nsswitch: '/nonexistent/nsswitch.conf', passwd: '/nonexistent/passwd', group: '/nonexistent/group' } }));
test.after(() => trusted.overrideIdentityForTest(null));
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

// ---- 4 回目の指摘（A13）: 起点を指す別名の経路も途中の各フォルダを確かめる。Linux のユーザー専用グループの書き込みは受け入れる ----
test('A13（4 回目）: 起点を指す別名は、途中の各フォルダが信頼できるときだけ解決する（OS 標準の別名・本人のリンクは通す）', () => {
  if (process.platform === 'win32') return;
  const root = temp();
  try {
    fs.mkdirSync(path.join(root, 'real', 'config'), { recursive: true });
    fs.mkdirSync(path.join(root, 'shared'), { recursive: true });
    // 本人のリンク（信頼できるフォルダの中）は通す。
    fs.symlinkSync(path.join(root, 'real', 'config'), path.join(root, 'alias'));
    assert.equal(trusted.trustedDirectory(path.join(root, 'alias'), []), path.join(root, 'real', 'config'));
    // OS 標準の別名（root 所有のリンク）を含む一時フォルダの経路は通る。
    // 標準の別名（macOS の /tmp・/var など）が実際に解決される。一時フォルダ配下の本人所有のフォルダは、別名の経路でも通る。
    const viaTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted-alias-'));
    try {
      assert.equal(trusted.trustedDirectory(viaTmp, []), fs.realpathSync(viaTmp));
      assert.equal(trusted.resolveTrustedPath(os.tmpdir()), fs.realpathSync(os.tmpdir()));
    } finally { fs.rmSync(viaTmp, { recursive: true, force: true }); }
    // 別名の経路の途中に、ほかの利用者が書き込めるフォルダがあれば、実体が信頼できても通さない。
    fs.chmodSync(path.join(root, 'shared'), 0o777);
    fs.symlinkSync(path.join(root, 'real', 'config'), path.join(root, 'shared', 'via'));
    assert.equal(trusted.trustedDirectory(path.join(root, 'shared', 'via'), []), null, '別名の経路の途中のフォルダが書き込み可能');
    fs.chmodSync(path.join(root, 'shared'), 0o755);
    assert.equal(trusted.trustedDirectory(path.join(root, 'shared', 'via'), []), path.join(root, 'real', 'config'));
    // 別名の連鎖が深すぎる（ループ）ときは解決しない。
    fs.symlinkSync(path.join(root, 'loop-b'), path.join(root, 'loop-a'));
    fs.symlinkSync(path.join(root, 'loop-a'), path.join(root, 'loop-b'));
    assert.equal(trusted.trustedDirectory(path.join(root, 'loop-a'), []), null);
    assert.equal(trusted.trustedDirectory('relative/path', []), null);
  } finally { fs.chmodSync(root, 0o755); fs.rmSync(root, { recursive: true, force: true }); }
});

test('A13（6 回目）: グループまたはほかの利用者に書き込み権限があるものは、一律に書き込み可能として扱う', () => {
  for (const mode of [0o40775, 0o40777, 0o40770, 0o40772, 0o100664, 0o100666]) assert.equal(trusted.writableByOthers({ mode }), true, mode.toString(8));
  for (const mode of [0o40755, 0o40700, 0o40750, 0o100644, 0o100600]) assert.equal(trusted.writableByOthers({ mode }), false, mode.toString(8));
});

test('A13（6 回目）: 実際のフォルダでは、0775（グループ書き込み）のフォルダは、どの環境でも信頼しない', () => {
  if (process.platform === 'win32') return;
  const root = temp();
  try {
    fs.mkdirSync(path.join(root, 'a'));
    fs.chmodSync(path.join(root, 'a'), 0o775);
    assert.equal(trusted.trustedDirectory(root, ['a']), null, 'グループ書き込みのフォルダ');
    fs.chmodSync(path.join(root, 'a'), 0o755);
    assert.equal(trusted.trustedDirectory(root, ['a']), path.join(fs.realpathSync(root), 'a'));
    fs.chmodSync(root, 0o775);
    assert.equal(trusted.trustedDirectory(root, ['a']), null, '起点がグループ書き込み');
  } finally { fs.chmodSync(root, 0o755); fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- 7 回目の指摘（A27）: グループ書き込みは、Linux で本人だけの主グループと確かめられたときだけ受け入れる ----
function accountFixture(root, { nsswitch = 'passwd: files systemd\ngroup: files systemd\n', passwd, group, uid, gid, name = 'me' } = {}) {
  const base = fs.mkdtempSync(path.join(root, 'acct-'));
  const files = { nsswitch: path.join(base, 'nsswitch.conf'), passwd: path.join(base, 'passwd'), group: path.join(base, 'group') };
  if (nsswitch !== null) fs.writeFileSync(files.nsswitch, nsswitch);
  fs.writeFileSync(files.passwd, passwd ?? `root:x:0:0:root:/root:/bin/sh\n${name}:x:${uid}:${gid}::/home/${name}:/bin/sh\n`);
  fs.writeFileSync(files.group, group ?? `root:x:0:\n${name}:x:${gid}:\n`);
  return { platform: 'linux', uid, accountFiles: files };
}
function groupWritableFolder() {
  const root = temp();
  fs.chmodSync(root, 0o755);
  fs.mkdirSync(path.join(root, 'a'));
  fs.chmodSync(path.join(root, 'a'), 0o775);
  const stat = fs.statSync(path.join(root, 'a'));
  return { root, stat, dir: path.join(root, 'a'), uid: stat.uid, gid: stat.gid };
}

test('A27: グループ書き込みの受け入れ — ローカルだけ（files・files systemd）で、本人だけの主グループなら受け入れる', () => {
  const f = groupWritableFolder();
  try {
    for (const nsswitch of ['passwd: files\ngroup: files\n', 'passwd: files systemd\ngroup: files systemd\n', 'passwd:   files   systemd\ngroup: systemd files\ninitgroups: files\n']) {
      const identity = accountFixture(f.root, { nsswitch, uid: f.uid, gid: f.gid });
      assert.equal(trusted.isPrivateGroup(f.stat, identity), true, nsswitch);
      assert.equal(trusted.writableByOthers(f.stat, identity), false);
      assert.equal(trusted.trustedDirectory(f.root, ['a'], identity), path.join(f.root, 'a'), 'フォルダも信頼する');
    }
    const memberSelf = accountFixture(f.root, { uid: f.uid, gid: f.gid, group: `me:x:${f.gid}:me\n` });
    assert.equal(trusted.isPrivateGroup(f.stat, memberSelf), true, 'メンバー欄が本人だけ');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('A27: グループ書き込みの受け入れ — 外部の参照先がある・動作指定がある・読めない・書式が想定外なら、受け入れない', () => {
  const f = groupWritableFolder();
  try {
    const refuse = (label, options) => assert.equal(trusted.isPrivateGroup(f.stat, accountFixture(f.root, { uid: f.uid, gid: f.gid, ...options })), false, label);
    refuse('外部の参照先（sss）', { nsswitch: 'passwd: files sss\ngroup: files systemd\n' });
    refuse('外部の参照先（ldap・group）', { nsswitch: 'passwd: files systemd\ngroup: files ldap\n' });
    refuse('外部の参照先（compat・nis）', { nsswitch: 'passwd: compat\ngroup: compat\n' });
    refuse('initgroups が外部', { nsswitch: 'passwd: files\ngroup: files\ninitgroups: files sss\n' });
    refuse('動作指定', { nsswitch: 'passwd: files [NOTFOUND=return] systemd\ngroup: files systemd\n' });
    refuse('passwd の行が無い', { nsswitch: 'group: files systemd\n' });
    refuse('group の行が無い', { nsswitch: 'passwd: files systemd\n' });
    refuse('nsswitch.conf が読めない', { nsswitch: null });
    refuse('passwd の書式が想定外', { passwd: `me:x:${f.uid}\n` });
    refuse('group の書式が想定外', { group: 'broken line\n' });
    refuse('passwd に NIS の行', { passwd: `+::::::\nme:x:${f.uid}:${f.gid}::/home/me:/bin/sh\n` });
    // 設定ファイルそのものが無い・読めない。
    assert.equal(trusted.isPrivateGroup(f.stat, { platform: 'linux', uid: f.uid, accountFiles: { nsswitch: '/nonexistent/a', passwd: '/nonexistent/b', group: '/nonexistent/c' } }), false);
    // Linux 以外は、どんな設定でも受け入れない。
    assert.equal(trusted.isPrivateGroup(f.stat, { ...accountFixture(f.root, { uid: f.uid, gid: f.gid }), platform: 'darwin' }), false);
    assert.equal(trusted.writableByOthers(f.stat, { ...accountFixture(f.root, { uid: f.uid, gid: f.gid }), platform: 'darwin' }), true, 'macOS などは、一律に書き込み可能として扱う');
    assert.equal(trusted.trustedDirectory(f.root, ['a'], { ...accountFixture(f.root, { uid: f.uid, gid: f.gid, nsswitch: 'passwd: files sss\ngroup: files\n' }) }), null, 'フォルダも信頼しない');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('A27: グループ書き込みの受け入れ — 共有グループ・主グループ以外は、受け入れない', () => {
  const f = groupWritableFolder();
  try {
    const refuse = (label, options) => assert.equal(trusted.isPrivateGroup(f.stat, accountFixture(f.root, { uid: f.uid, gid: f.gid, ...options })), false, label);
    refuse('同じ主グループのほかの利用者がいる', { passwd: `me:x:${f.uid}:${f.gid}::/home/me:/bin/sh\nother:x:${f.uid + 1}:${f.gid}::/home/other:/bin/sh\n` });
    refuse('グループのメンバー欄にほかの利用者がいる', { group: `me:x:${f.gid}:me,other\n` });
    refuse('グループのメンバー欄が、ほかの利用者だけ', { group: `me:x:${f.gid}:other\n` });
    refuse('グループが /etc/group に 2 行ある', { group: `me:x:${f.gid}:\nshared:x:${f.gid}:\n` });
    refuse('グループが /etc/group に無い', { group: 'root:x:0:\n' });
    refuse('そのグループが本人の主グループではない（補助グループ）', { passwd: `me:x:${f.uid}:${f.gid + 1000}::/home/me:/bin/sh\n` });
    refuse('本人の行が 2 つある', { passwd: `me:x:${f.uid}:${f.gid}::/home/me:/bin/sh\nme2:x:${f.uid}:${f.gid}::/home/me:/bin/sh\n` });
    refuse('本人の行が無い', { passwd: 'root:x:0:0:root:/root:/bin/sh\n' });
    // 本人の所有でないフォルダは、本人だけのグループでも受け入れない。
    const identity = accountFixture(f.root, { uid: f.uid + 5, gid: f.gid });
    assert.equal(trusted.isPrivateGroup(f.stat, identity), false, '所有者が本人ではない');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('A27: グループ書き込みなしのフォルダは、設定ファイルを読めなくても信頼する。ほかの利用者（others）の書き込みは、どの構成でも信頼しない', () => {
  const f = groupWritableFolder();
  try {
    fs.chmodSync(f.dir, 0o755);
    const unreadable = { platform: 'linux', uid: f.uid, accountFiles: { nsswitch: '/nonexistent/a', passwd: '/nonexistent/b', group: '/nonexistent/c' } };
    assert.equal(trusted.trustedDirectory(f.root, ['a'], unreadable), path.join(f.root, 'a'));
    const good = accountFixture(f.root, { uid: f.uid, gid: f.gid });
    for (const mode of [0o707, 0o777, 0o772]) {
      fs.chmodSync(f.dir, mode);
      assert.equal(trusted.trustedDirectory(f.root, ['a'], good), null, `モード ${mode.toString(8)}`);
    }
    fs.chmodSync(f.dir, 0o775);
    assert.equal(trusted.trustedDirectory(f.root, ['a'], good), path.join(f.root, 'a'), '本人だけの主グループなら、0775 は受け入れる');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('A27: 会話の記録のファイル（0664）とフォルダ（0775）も、本人だけの主グループなら読める。そうでなければ読まない', () => {
  const f = groupWritableFolder();
  try {
    const file = path.join(f.dir, `${ID}.jsonl`);
    fs.writeFileSync(file, '');
    fs.chmodSync(file, 0o664);
    const config = path.join(f.root, 'config');
    fs.mkdirSync(path.join(config, 'projects', 'p'), { recursive: true });
    for (const sub of [config, path.join(config, 'projects'), path.join(config, 'projects', 'p')]) fs.chmodSync(sub, 0o775);
    fs.writeFileSync(path.join(config, 'projects', 'p', `${ID}.jsonl`), '');
    fs.chmodSync(path.join(config, 'projects', 'p', `${ID}.jsonl`), 0o664);
    trusted.overrideIdentityForTest(accountFixture(f.root, { uid: f.uid, gid: f.gid }));
    assert.equal(transcript.locateClaudeTranscript(config, ID).state, 'found', '本人だけの主グループ');
    assert.notEqual(transcript.readTail(path.join(config, 'projects', 'p', `${ID}.jsonl`)), null, '0664 の記録のファイルも読める');
    trusted.overrideIdentityForTest(accountFixture(f.root, { uid: f.uid, gid: f.gid, group: `me:x:${f.gid}:me,other\n` }));
    assert.notEqual(transcript.locateClaudeTranscript(config, ID).state, 'found', '共有グループ');
    assert.equal(transcript.readTail(path.join(config, 'projects', 'p', `${ID}.jsonl`)), null, '共有グループの 0664 の記録は読まない');
  } finally {
    trusted.overrideIdentityForTest({ platform: 'linux', accountFiles: { nsswitch: '/nonexistent/nsswitch.conf', passwd: '/nonexistent/passwd', group: '/nonexistent/group' } });
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
