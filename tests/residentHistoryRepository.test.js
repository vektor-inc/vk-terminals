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
