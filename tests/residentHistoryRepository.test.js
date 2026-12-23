'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createResidentHistory } = require('../utils/residentHistory');

// 構成の受理表。native は同じ cwd での rev-parse / log の期待結果。
// 不完全な .git がある境界は、Git が親を読む場合も別履歴の成功を防ぐため拒否する。
const cases = [
  // 名前, 構成, 親リポジトリの内側か, ツールの結果, native の履歴
  ['通常の直下', 'normal', true, 'ok', 'parent'],
  ['サブフォルダ', 'subfolder', true, 'ok', 'parent'],
  ['.git がどこにも無い', 'absent', false, 'git-read-failed', 'error'],
  ['内側の worktree', 'worktree', true, 'ok', 'child'],
  ['外側の worktree', 'worktree', false, 'ok', 'child'],
  ['内側の移動で壊れた worktree', 'broken-worktree', true, 'git-read-failed', 'error'],
  ['外側の移動で壊れた worktree', 'broken-worktree', false, 'git-read-failed', 'error'],
  ['不正な gitdir ファイル', 'invalid-file', true, 'git-read-failed', 'error'],
  ['空の gitdir ファイル', 'empty-file', true, 'git-read-failed', 'error'],
  ['有効な .git symlink', 'valid-link', true, 'ok', 'child'],
  ['内側のリンク切れ', 'broken-link', true, 'git-read-failed', 'parent'],
  ['外側のリンク切れ', 'broken-link', false, 'git-read-failed', 'error'],
  ['内側の空 .git フォルダ', 'empty-directory', true, 'git-read-failed', 'parent'],
  ['外側の空 .git フォルダ', 'empty-directory', false, 'git-read-failed', 'error'],
  ['内側の存在しない commondir', 'missing-common', true, 'git-read-failed', 'parent'],
  ['外側の存在しない commondir', 'missing-common', false, 'git-read-failed', 'error'],
  ['worktree の存在しない commondir', 'worktree-common', true, 'git-read-failed', 'error'],
  ['内側の HEAD 欠落', 'missing-HEAD', true, 'git-read-failed', 'parent'],
  ['外側の HEAD 欠落', 'missing-HEAD', false, 'git-read-failed', 'error'],
  ['内側の objects 欠落', 'missing-objects', true, 'git-read-failed', 'parent'],
  ['外側の objects 欠落', 'missing-objects', false, 'git-read-failed', 'error'],
  ['サブモジュール', 'submodule', true, 'ok', 'child'],
];

for (const [name, kind, inside, expected, native] of cases) {
  test(`リポジトリ受理表: ${name}`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-history-layout-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const parent = path.join(root, 'parent');
    const child = path.join(inside ? parent : root, 'child');
    const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (cwd, ...args) => spawnSync('/usr/bin/git', ['-C', cwd, ...args], { encoding: 'utf8', env });
    const run = (cwd, ...args) => {
      const result = git(cwd, ...args);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const init = (cwd, subject) => {
      fs.mkdirSync(cwd, { recursive: true });
      run(cwd, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(cwd, 'file.txt'), subject + '\n');
      run(cwd, 'add', 'file.txt');
      run(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', subject);
      return run(cwd, 'rev-parse', 'HEAD');
    };
    const parentHead = init(parent, 'parent-history');
    let childHead;
    let cwd = child;
    const dot = path.join(child, '.git');
    // 各ケース専用の管理情報を作り、既存リポジトリを変更しない。
    if (kind === 'normal') cwd = parent;
    else if (['worktree', 'broken-worktree', 'worktree-common'].includes(kind)) {
      run(parent, 'worktree', 'add', '-qb', 'child', child);
      fs.writeFileSync(path.join(child, 'file.txt'), 'child-history\n');
      run(child, 'add', 'file.txt');
      run(child, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'child-history');
      childHead = run(child, 'rev-parse', 'HEAD');
      if (kind === 'broken-worktree') {
        // 親の内側に移した古い worktree の gitdir が消える状態を再現する。
        const admin = run(child, 'rev-parse', '--absolute-git-dir');
        fs.renameSync(admin, admin + '-moved');
      }
      if (kind === 'worktree-common') fs.writeFileSync(path.join(run(child, 'rev-parse', '--absolute-git-dir'), 'commondir'), 'missing\n');
    } else if (kind === 'submodule') {
      const origin = path.join(root, 'origin');
      childHead = init(origin, 'child-history');
      run(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', origin, 'child');
    } else if (['valid-link', 'missing-common', 'missing-HEAD', 'missing-objects'].includes(kind)) {
      childHead = init(child, 'child-history');
      if (kind === 'valid-link') {
        const metadata = path.join(root, 'metadata');
        fs.renameSync(dot, metadata); fs.symlinkSync(metadata, dot);
      } else if (kind === 'missing-common') fs.writeFileSync(path.join(dot, 'commondir'), 'missing\n');
      else fs.rmSync(path.join(dot, kind.slice('missing-'.length)), { recursive: true, force: true });
    } else {
      fs.mkdirSync(child, { recursive: true });
      if (kind === 'invalid-file' || kind === 'empty-file') fs.writeFileSync(dot, kind === 'empty-file' ? '' : 'invalid\n');
      if (kind === 'broken-link') fs.symlinkSync(path.join(root, 'missing'), dot);
      if (kind === 'empty-directory') fs.mkdirSync(dot);
    }

    // 本物の Git を同じ cwd で照合し、親と子の履歴を区別する。
    const rev = git(cwd, 'rev-parse', '--verify', 'HEAD');
    const log = git(cwd, 'log', '--format=%H');
    if (native === 'error') {
      assert.notEqual(rev.status, 0); assert.notEqual(log.status, 0);
    } else {
      assert.equal(rev.status, 0, rev.stderr); assert.equal(log.status, 0, log.stderr);
      assert.equal(rev.stdout.trim(), native === 'parent' ? parentHead : childHead);
    }
    const history = createResidentHistory({ registration: () => ({ searchPaths: [root] }), executable: () => '/usr/bin/git' });
    t.after(() => history.close());
    const result = await history.read('history', { cwd }, { owner: 'layout', isCurrent: () => true });
    assert.equal(result.ok, expected === 'ok', JSON.stringify(result));
    if (expected === 'ok') {
      assert.equal(result.revision, rev.stdout.trim());
      assert.deepEqual([...result.text.matchAll(/^commit ([0-9a-f]{40})$/gm)].map(match => match[1]), log.stdout.trim().split('\n'));
    } else assert.equal(result.reason, expected);
    if (kind === 'broken-worktree') {
      // 同じ探索を共有する差分と blame も、親のコミットを成功として返さない。
      for (const operation of ['diff', 'blame']) {
        const failed = await history.read(operation, { cwd, path: 'file.txt' }, { owner: 'layout', isCurrent: () => true });
        assert.equal(failed.ok, false);
        assert.equal(failed.reason, 'git-read-failed');
      }
    }
  });
}

// alternates の受理表: 名前 / 入力の形 / 判定 / 結果 / native log が読む履歴。
// 空行と行頭 # だけを飛ばす。空白はパスの一部。二重引用符・CR・タブは安全側で拒否する。
const alternateCases = [
  ['絶対パス', 'absolute', '受理', 'ok', 'borrowed'],
  ['相対パス', 'relative', '受理', 'ok', 'borrowed'],
  ['空行と有効なパス', 'blank', '空行を飛ばす', 'ok', 'borrowed'],
  ['空ファイル', 'empty', '飛ばす', 'ok', 'own'],
  ['空行だけ', 'blank-only', '飛ばす', 'ok', 'own'],
  ['末尾改行なし', 'no-newline', '受理', 'ok', 'borrowed'],
  ['行頭 # だけ', 'comment-only', '飛ばす', 'ok', 'own'],
  ['末尾改行のない行頭 #', 'comment-no-newline', '飛ばす', 'ok', 'own'],
  ['コメントと有効なパス', 'comment', 'コメントを飛ばす', 'ok', 'borrowed'],
  ['CRLF のコメントと LF のパス', 'comment-crlf', 'コメントを飛ばす', 'ok', 'borrowed'],
  ['空白の後の # は存在するパス', 'space-hash', '受理', 'ok', 'borrowed'],
  ['空白の後の # は存在しないパス', 'missing-space-hash', '拒否', 'git-read-failed', 'error'],
  ['タブの後の # は存在するパス', 'tab-hash', '拒否', 'history-directory-not-registered', 'borrowed'],
  ['パス途中の #', 'middle-hash', '受理', 'ok', 'borrowed'],
  ['二重引用符で始まるパス', 'quoted', '拒否', 'git-read-failed', 'borrowed'],
  ['閉じない二重引用符', 'unclosed-quote', '拒否', 'git-read-failed', 'error'],
  ['一重引用符で始まるパス', 'single-quote', '受理', 'ok', 'borrowed'],
  ['CRLF のパス', 'crlf', '拒否', 'git-read-failed', 'error'],
  ['先頭の空白', 'leading-space', '受理', 'ok', 'borrowed'],
  ['末尾の空白', 'trailing-space', '受理', 'ok', 'borrowed'],
  ['前後の空白', 'surrounding-space', '受理', 'ok', 'borrowed'],
  ['空白だけの存在するパス', 'space-only', '受理', 'ok', 'borrowed'],
  ['存在しない参照先', 'missing', '拒否', 'git-read-failed', 'error'],
  ['登録外の参照先', 'outside', '拒否', 'history-directory-not-registered', 'borrowed'],
  ['コメントと登録外の参照先', 'comment-outside', '拒否', 'history-directory-not-registered', 'borrowed'],
  ['連鎖先のコメントと有効なパス', 'chain-comment', 'コメントを飛ばす', 'ok', 'borrowed'],
  ['連鎖先のコメントと登録外の参照先', 'chain-outside', '拒否', 'history-directory-not-registered', 'borrowed'],
];

for (const [name, kind, decision, expected, native] of alternateCases) {
  test(`alternates 受理表: ${name} (${decision})`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-history-alternates-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const registered = path.join(root, 'registered');
    const repo = path.join(registered, 'repo');
    const donor = path.join(registered, 'donor');
    const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (cwd, ...args) => spawnSync('/usr/bin/git', ['-C', cwd, ...args], { encoding: 'utf8', env });
    const run = (cwd, ...args) => {
      const result = git(cwd, ...args);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const init = (cwd, subject) => {
      fs.mkdirSync(cwd, { recursive: true });
      run(cwd, 'init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(cwd, 'file.txt'), subject + '\n');
      run(cwd, 'add', '.');
      run(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', subject);
      return run(cwd, 'rev-parse', 'HEAD');
    };
    const own = init(repo, 'own-history');
    const borrowed = init(donor, 'borrowed-history');
    const objects = path.join(repo, '.git', 'objects');
    const names = { 'space-hash': ' #store', 'missing-space-hash': ' #missing', 'tab-hash': '\t#store', 'middle-hash': 'store#name', 'single-quote': "'store", 'leading-space': ' store', 'trailing-space': 'store ', 'surrounding-space': ' store ', 'space-only': ' ' };
    const outside = ['outside', 'comment-outside', 'chain-outside'].includes(kind);
    const store = outside ? path.join(root, 'outside') : path.join(objects, names[kind] || 'store');
    if (!['missing', 'missing-space-hash'].includes(kind)) fs.cpSync(path.join(donor, '.git', 'objects'), store, { recursive: true });
    const relative = path.relative(objects, store);
    let content = store + '\n';
    if (kind === 'relative' || Object.hasOwn(names, kind)) content = relative + '\n';
    if (kind === 'blank') content = '\n' + content + '\n';
    if (kind === 'empty') content = '';
    if (kind === 'blank-only') content = '\n\n';
    if (kind === 'no-newline') content = store;
    if (kind === 'comment-only') content = '# ignored\n';
    if (kind === 'comment-no-newline') content = '# ignored';
    if (kind === 'comment' || kind === 'comment-outside') content = '# ignored\n' + content;
    if (kind === 'comment-crlf') content = '# ignored\r\n' + content;
    if (kind === 'quoted') content = JSON.stringify(store) + '\n';
    if (kind === 'unclosed-quote') content = '"' + store + '\n';
    if (kind === 'crlf') content = store + '\r\n';
    if (kind.startsWith('chain-')) {
      const chain = path.join(objects, 'chain'); fs.mkdirSync(path.join(chain, 'info'), { recursive: true });
      fs.writeFileSync(path.join(chain, 'info', 'alternates'), '# ignored in chain\n' + store + '\n');
      content = chain + '\n';
    }
    fs.writeFileSync(path.join(objects, 'info', 'alternates'), content);
    // 借用ケースはローカルに無いコミットを指す。Git が行を読まなければ log は必ず失敗する。
    const head = native === 'own' ? own : borrowed;
    fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), head + '\n');
    const log = git(repo, 'log', '--format=%H');
    if (native === 'error') assert.notEqual(log.status, 0, log.stdout);
    else { assert.equal(log.status, 0, log.stderr); assert.equal(log.stdout.trim(), head); }

    const history = createResidentHistory({ registration: () => ({ searchPaths: [registered] }), executable: () => '/usr/bin/git' });
    t.after(() => history.close());
    const result = await history.read('history', { cwd: repo }, { owner: 'alternates', isCurrent: () => true });
    assert.equal(result.ok, expected === 'ok', JSON.stringify(result));
    if (expected === 'ok') assert.match(result.text, new RegExp(`^commit ${head}$`, 'm'));
    else { assert.equal(result.reason, expected); assert.equal(result.text, undefined); }
  });
}
