'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  fetchLoginShellPath,
  applyLoginShellPath,
  appendCommonBinDirectories,
  initializeLoginShellPath,
  extractMarkedPath,
  sanitizePath,
  pickShell,
  defaultRunShell,
} = require('../utils/loginShellPath');

const posixOnly = { skip: process.platform === 'win32' };
const MARKER = '__TEST_MARKER__';
const wrap = (value) => `${MARKER}S${value}${MARKER}E`;
const base = (runShell, extra = {}) => ({
  env: { SHELL: '/bin/zsh', PATH: '/usr/bin' },
  platform: 'darwin',
  marker: MARKER,
  shellExists: () => true,
  runShell,
  ...extra,
});
const HOME = path.join(path.sep, 'home', 'tester');
const USER_LOCAL_BIN = path.join(HOME, '.local', 'bin');

test('マーカーの外の出力（.zprofile の echo など）を除去して PATH だけ取り出す', posixOnly, async () => {
  const run = async () => `welcome!\nnvm loaded\n${wrap('/opt/homebrew/bin:/usr/bin')}\nlogout noise`;
  assert.equal(await fetchLoginShellPath(base(run)), '/opt/homebrew/bin:/usr/bin');
});

test('入力行のエコーで目印が先に現れても、最後の本物の出力を採る', posixOnly, async () => {
  const run = async () => `printf '${MARKER}S' "$PATH" '${MARKER}E'\n${wrap('/opt/bin')}`;
  assert.equal(await fetchLoginShellPath(base(run)), '/opt/bin');
});

test('シェルは -l -i -c で起動し、タイムアウトを渡す', posixOnly, async () => {
  let seen;
  const run = async (shell, args, opts) => { seen = { shell, args, opts }; return wrap('/a'); };
  await fetchLoginShellPath(base(run, { timeoutMs: 1234 }));
  assert.equal(seen.shell, '/bin/zsh');
  assert.deepEqual(seen.args.slice(0, 3), ['-l', '-i', '-c']);
  assert.equal(seen.opts.timeoutMs, 1234);
});

test('失敗（reject）・目印なしでは null を返す', posixOnly, async () => {
  assert.equal(await fetchLoginShellPath(base(async () => { throw new Error('boom'); })), null);
  assert.equal(await fetchLoginShellPath(base(async () => 'no marker here')), null);
  assert.equal(await fetchLoginShellPath(base(async () => `${MARKER}S/usr/bin`)), null);
});

test('不正値（空・制御文字入り・相対パスのみ）を拒否する', posixOnly, async () => {
  assert.equal(await fetchLoginShellPath(base(async () => wrap(''))), null);
  assert.equal(await fetchLoginShellPath(base(async () => wrap('/usr/bin:\u0007/bin'))), null);
  assert.equal(await fetchLoginShellPath(base(async () => wrap('bin:.:relative/dir'))), null);
  assert.equal(await fetchLoginShellPath(base(async () => wrap(`/${'a'.repeat(40000)}`))), null);
});

test('sanitizePath は相対パス・空要素・重複を落とす', posixOnly, () => {
  assert.equal(sanitizePath('/a::.:rel:/b:/a'), '/a:/b');
  assert.equal(sanitizePath(undefined), null);
});

test('Windows では取得しない（子プロセスも起動しない）', async () => {
  let called = false;
  const result = await fetchLoginShellPath(base(async () => { called = true; return wrap('/a'); }, { platform: 'win32' }));
  assert.equal(result, null);
  assert.equal(called, false);
});

test('pickShell: $SHELL が無効なら /bin/zsh（macOS）へ戻す', () => {
  assert.equal(pickShell({ SHELL: '/bin/fish' }, () => true, 'darwin'), '/bin/fish');
  assert.equal(pickShell({ SHELL: '/nope/zsh' }, () => false, 'darwin'), '/bin/zsh');
  assert.equal(pickShell({ SHELL: 'zsh' }, () => true, 'darwin'), '/bin/zsh');
  assert.equal(pickShell({}, () => true, 'linux'), '/bin/bash');
});

test('extractMarkedPath: 終了目印が無ければ null', () => {
  assert.equal(extractMarkedPath(`${MARKER}S/a`, MARKER), null);
});

test('applyLoginShellPath: 成功時は取得値を先頭に、元の PATH にしかない要素を後ろに残す', posixOnly, async () => {
  const env = { SHELL: '/bin/zsh', PATH: '/usr/bin:/only/original' };
  const ok = await applyLoginShellPath({ ...base(async () => wrap('/opt/homebrew/bin:/usr/bin')), env });
  assert.equal(ok, true);
  assert.equal(env.PATH, ['/opt/homebrew/bin', '/usr/bin', '/only/original'].join(path.delimiter));
});

test('applyLoginShellPath: 失敗時は PATH を変えない', posixOnly, async () => {
  const env = { SHELL: '/bin/zsh', PATH: '/usr/bin' };
  const ok = await applyLoginShellPath({ ...base(async () => { throw new Error('x'); }), env });
  assert.equal(ok, false);
  assert.equal(env.PATH, '/usr/bin');
});

test('appendCommonBinDirectories: 実在し PATH に無ければ末尾へ追加する', posixOnly, () => {
  const env = { PATH: '/usr/bin:/bin' };
  assert.equal(appendCommonBinDirectories({ env, homeDir: HOME, dirExists: () => true, platform: 'darwin' }), true);
  assert.equal(env.PATH, `/usr/bin:/bin:${USER_LOCAL_BIN}:/opt/homebrew/bin:/usr/local/bin`);
});

test('appendCommonBinDirectories: 実在し PATH に既にあれば並びを変えない', posixOnly, () => {
  const original = `${USER_LOCAL_BIN}:/usr/bin`;
  const env = { PATH: original };
  assert.equal(appendCommonBinDirectories({ env, homeDir: HOME, dirExists: (dir) => dir === USER_LOCAL_BIN, platform: 'darwin' }), false);
  assert.equal(env.PATH, original);
});

test('appendCommonBinDirectories: 相対 homeDir から生成したパスは追加しない', posixOnly, () => {
  const original = '/usr/bin';
  const env = { PATH: original };
  assert.equal(appendCommonBinDirectories({ env, homeDir: 'rel', dirExists: (dir) => dir === USER_LOCAL_BIN, platform: 'darwin' }), false);
  assert.equal(env.PATH, original);
});

test('appendCommonBinDirectories: 末尾スラッシュ付きで PATH に既にあれば重複させない', posixOnly, () => {
  const original = `${USER_LOCAL_BIN}/:/usr/bin`;
  const env = { PATH: original };
  assert.equal(appendCommonBinDirectories({ env, homeDir: HOME, dirExists: (dir) => dir === USER_LOCAL_BIN, platform: 'darwin' }), false);
  assert.equal(env.PATH, original);
});

test('appendCommonBinDirectories: 実在しなければ PATH を変えない', posixOnly, () => {
  const env = { PATH: '/usr/bin' };
  assert.equal(appendCommonBinDirectories({ env, homeDir: HOME, dirExists: () => false, platform: 'darwin' }), false);
  assert.equal(env.PATH, '/usr/bin');
});

test('appendCommonBinDirectories: 実在せず PATH に既にあっても並びを変えない', posixOnly, () => {
  const original = `/usr/bin:${USER_LOCAL_BIN}`;
  const env = { PATH: original };
  assert.equal(appendCommonBinDirectories({ env, homeDir: HOME, dirExists: () => false, platform: 'darwin' }), false);
  assert.equal(env.PATH, original);
});

test('appendCommonBinDirectories: Windows では実在判定も PATH の変更もしない', () => {
  let called = false;
  const env = { PATH: '/usr/bin' };
  const result = appendCommonBinDirectories({ env, homeDir: HOME, dirExists: () => { called = true; return true; }, platform: 'win32' });
  assert.equal(result, false);
  assert.equal(called, false);
  assert.equal(env.PATH, '/usr/bin');
});

test('appendCommonBinDirectories: PATH が未定義でも空要素を作らない', posixOnly, () => {
  const env = {};
  assert.equal(appendCommonBinDirectories({ env, homeDir: HOME, dirExists: () => true, platform: 'darwin' }), true);
  assert.equal(env.PATH, `${USER_LOCAL_BIN}:/opt/homebrew/bin:/usr/local/bin`);
});

test('補完先は実在するものだけを順に末尾へ追加し、既存の順序と末尾スラッシュ違いを保つ', posixOnly, () => {
  const env = { PATH: '/usr/bin:/opt/homebrew/bin/' };
  const result = appendCommonBinDirectories({ env, homeDir: HOME, platform: 'darwin',
    dirExists: (dir) => dir !== '/usr/local/bin' });
  assert.equal(result, true);
  assert.equal(env.PATH, `/usr/bin:/opt/homebrew/bin/:${USER_LOCAL_BIN}`);
});

test('起動時のタイムアウト時だけ一度長く取り直して PATH に反映する', posixOnly, async () => {
  const env = { PATH: '/usr/bin:/original' };
  const timeouts = [];
  const started = initializeLoginShellPath({ ...base(async (_shell, _args, opts) => {
    timeouts.push(opts.timeoutMs);
    if (timeouts.length === 1) {
      const error = new Error('login shell timed out');
      error.code = 'LOGIN_SHELL_TIMEOUT';
      throw error;
    }
    return wrap('/opt/bin:/usr/bin');
  }), env });
  assert.equal(await started.initial, 'retrying');
  assert.equal(await started.retry, 'ready');
  assert.deepEqual(timeouts, [3000, 15000]);
  assert.equal(env.PATH, '/opt/bin:/usr/bin:/original');
});

test('Windows では取り直さず従来の注記側へ進む', async () => {
  let calls = 0;
  const started = initializeLoginShellPath(base(async () => { calls++; return wrap('/a'); }, { platform: 'win32' }));
  assert.equal(await started.initial, 'ready');
  assert.equal(started.retry, null);
  assert.equal(calls, 0);
});

test('目印なし・起動失敗では取り直さず従来の注記側へ進む', posixOnly, async () => {
  for (const runShell of [async () => 'no marker', async () => { throw new Error('spawn failed'); }]) {
    let calls = 0;
    const started = initializeLoginShellPath(base(async (...args) => { calls++; return runShell(...args); }));
    assert.equal(await started.initial, 'ready');
    assert.equal(started.retry, null);
    assert.equal(calls, 1);
  }
});

test('取り直しも失敗した場合だけ unavailable になる', posixOnly, async () => {
  let calls = 0;
  const started = initializeLoginShellPath(base(async () => {
    calls++;
    if (calls === 1) {
      const error = new Error('login shell timed out');
      error.code = 'LOGIN_SHELL_TIMEOUT';
      throw error;
    }
    return 'no marker';
  }));
  assert.equal(await started.initial, 'retrying');
  assert.equal(await started.retry, 'unavailable');
  assert.equal(calls, 2);
});

test('起動時に成功したら取り直さない', posixOnly, async () => {
  let calls = 0;
  const started = initializeLoginShellPath(base(async () => { calls++; return wrap('/a'); }));
  assert.equal(await started.initial, 'ready');
  assert.equal(started.retry, null);
  assert.equal(calls, 1);
});

test('既定の実行: 入力待ちで固まるシェルはタイムアウトで打ち切る', posixOnly, async () => {
  const started = Date.now();
  await assert.rejects(defaultRunShell('/bin/sh', ['-c', 'read x; sleep 30'], { timeoutMs: 300, env: process.env }),
    { code: 'LOGIN_SHELL_TIMEOUT', message: 'login shell timed out' });
  assert.ok(Date.now() - started < 5000);
});

test('main.js: Codex 側へは起動時の PATH を渡し、PATH の反映は createWindow より前に行う', () => {
  const source = require('node:fs').readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(source, /const APP_ORIGINAL_PATH = typeof process\.env\.PATH === 'string' \? process\.env\.PATH : '';/);
  assert.match(source, /pathEnv: APP_ORIGINAL_PATH,/);
  const apply = source.indexOf('shellPathState = await shellPathInit.initial;');
  const append = source.indexOf('appendCommonBinDirectories();');
  const setupCheck = source.indexOf('startupSetupCheck = setupStatusChecker.check();');
  assert.ok(apply !== -1);
  assert.ok(append > apply);
  assert.ok(append < setupCheck);
  assert.ok(apply < source.indexOf('  createWindow();\n  startWidgetWatcher();'));
});

test('既定の実行: 背景プロセスがパイプを握っていても、目印が揃えばタイムアウトせず PATH が返る', posixOnly, async () => {
  const started = Date.now();
  const script = `sleep 10 & printf '%s%s%s' '${MARKER}S' '/opt/bin' '${MARKER}E'`;
  const out = await defaultRunShell('/bin/sh', ['-c', script], { timeoutMs: 3000, env: process.env, marker: MARKER });
  assert.equal(extractMarkedPath(out, MARKER), '/opt/bin');
  assert.ok(Date.now() - started < 2000);
});

test('既定の実行: 目印が揃っていれば終了コードが 0 以外でも成功にする', posixOnly, async () => {
  const script = `printf '%s%s%s' '${MARKER}S' '/opt/bin' '${MARKER}E'; exit 3`;
  const out = await defaultRunShell('/bin/sh', ['-c', script], { timeoutMs: 3000, env: process.env, marker: MARKER });
  assert.equal(extractMarkedPath(out, MARKER), '/opt/bin');
});

test('既定の実行: タイムアウト時は孫プロセスまで終了する', posixOnly, async () => {
  const pidFile = path.join(require('os').tmpdir(), `vkt-grandchild-${process.pid}-${Date.now()}`);
  const script = `sleep 30 & echo $! > '${pidFile}'; wait`;
  await assert.rejects(defaultRunShell('/bin/sh', ['-c', script], { timeoutMs: 400, env: process.env }), /timed out/);
  const fs = require('node:fs');
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim());
  fs.unlinkSync(pidFile);
  assert.ok(grandchild > 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.throws(() => process.kill(grandchild, 0));
});

test('取り直し中に終了したら子プロセスを停止する', posixOnly, async () => {
  const controller = new AbortController();
  const running = defaultRunShell('/bin/sh', ['-c', 'sleep 30'], {
    timeoutMs: 15000, env: process.env, signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(running, /aborted/);
});

test('既定の実行: exit 1 は reject、正常終了は stdout を返す', posixOnly, async () => {
  await assert.rejects(defaultRunShell('/bin/sh', ['-c', 'echo hi; exit 1'], { timeoutMs: 3000, env: process.env }), /exited with 1/);
  assert.equal(await defaultRunShell('/bin/sh', ['-c', 'printf ok'], { timeoutMs: 3000, env: process.env }), 'ok');
});
