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
