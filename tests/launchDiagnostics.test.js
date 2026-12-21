'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { observeLaunch, readDiagnostic } = require('./e2e/helpers/launch-diagnostics');
const Reporter = require('./e2e/failure-reporter');

test('合成子プロセスの起動失敗から固定分類と終了状態だけを末尾に伝える', { skip: process.platform === 'win32' }, async (t) => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executablePath = path.join(dir, 'Electron');
  const log = t.mock.method(console, 'log', () => {});
  for (const [command, expected] of [['exit 23', 'exit=23 signal=none'], ['kill -TERM $$', 'exit=unknown signal=SIGTERM']]) {
    fs.writeFileSync(executablePath, `#!/bin/sh
echo '/SECRET/FATAL:process_singleton_posix.cc(123) Sandbox Operation not permitted' >&2
echo 'SECRET.cc:999 Crashpad' >&2
${command}
`, { mode: 0o700 });
    let child;
    const launch = () => new Promise((resolve, reject) => {
      child = spawn(executablePath, ['--inspect=0', '--remote-debugging-port=0']);
      child.stderr.resume();
      child.once('error', reject);
      child.once('close', () => reject(new Error('electron.launch: Process failed to launch!')));
    });
    await assert.rejects(observeLaunch(launch), { message: 'electron.launch: Process failed to launch!' });
    const reporter = new Reporter();
    reporter.onError({ message: 'Failed to launch SECRET' });
    reporter.onStdOut(Buffer.from(log.mock.calls.at(-1).arguments[0] + '\n'));
    reporter.onStdOut('VK_LAUNCH [electron exit=1 signal=none stderr=unknown]\n');
    reporter.onExit();
    assert.deepEqual(log.mock.calls.at(-1).arguments, [
      '[e2e] electron-launch',
      `[electron ${expected} stderr=sandbox,EPERM,crashpad,singleton,fatal @process_singleton_posix.cc:123]`,
    ]);
    assert.equal(child.stderr.listenerCount('data'), 0);
  }
});

test('成功時は戻り値を維持し、未知の診断値は出力しない', async () => {
  assert.equal(await observeLaunch(async () => 42), 42);
  const valid = 'VK_LAUNCH [electron exit=1 signal=none stderr=fatal]\n';
  assert.equal(readDiagnostic(valid), '[electron exit=1 signal=none stderr=fatal]');
  assert.equal(readDiagnostic('SECRET' + valid), '');
  assert.equal(readDiagnostic(valid + 'SECRET'), '');
  assert.equal(readDiagnostic(valid.replace('none', 'SIGSECRET')), '');
  for (const value of ['SECRET', 'socket @secret.cc:42', 'fatal /SECRET']) {
    assert.equal(readDiagnostic(valid.replace('fatal', value)), '');
  }
});

function spawnSyntheticElectron() {
  const { EventEmitter } = require('node:events');
  const child = new EventEmitter();
  child.spawnfile = 'Electron';
  child.spawnargs = ['--inspect=0', '--remote-debugging-port=0'];
  child.stderr = new EventEmitter();
  child.stderr.readableFlowing = true;
  require('node:diagnostics_channel').channel('child_process').publish({ process: child });
  child.emit('spawn');
  return child;
}

for (const stderrFirst of [true, false]) {
  test(stderrFirst ? 'stderr 終了で先に reject しても close で診断する' : 'exit 後の最終チャンクも close で診断する', async (t) => {
    const log = t.mock.method(console, 'log', () => {});
    const error = new Error('launch failed');
    let child;
    const result = observeLaunch(() => new Promise((resolve, reject) => {
      child = spawnSyntheticElectron();
      child.stderr.once('end', () => reject(error));
    }));
    if (!stderrFirst) child.emit('exit', 42, null);
    child.stderr.emit('data', Buffer.from('FATAL: SingletonLock'));
    child.stderr.emit('end');
    await assert.rejects(result, reason => reason === error);
    if (stderrFirst) child.emit('exit', 42, null);
    assert.equal(log.mock.callCount(), 0);
    child.emit('close', 42, null);
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [
      ['VK_LAUNCH [electron exit=42 signal=none stderr=singleton,fatal]'],
    ]);
    assert.equal(child.stderr.listenerCount('data'), 0);
  });
}

test('起動成功時は子プロセスの監視を解除する', async () => {
  const child = await observeLaunch(spawnSyntheticElectron);
  assert.equal(child.listenerCount('close'), 0);
  assert.equal(child.stderr.listenerCount('data'), 0);
});
