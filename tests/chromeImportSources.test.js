'use strict';
// Chrome のデータの場所と鍵の取り方（issue #848）。実際のキーチェーンは呼ばない（execFile は必ず差し替える）。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { resolveChromeImportSources, readKeychainPassword } = require('../utils/chromeImportSources');

const homedir = '/synthetic/home';
const realDir = path.join(homedir, 'Library', 'Application Support', 'Google', 'Chrome');
const overrides = {
  VK_TERMINALS_E2E: '1',
  VK_TERMINALS_E2E_CHROME_DIR: '/synthetic/fixture',
  VK_TERMINALS_E2E_CHROME_KEY: 'synthetic-override',
  VK_TERMINALS_E2E_CHROME_KEY_ERROR: '',
};
const fakeExec = (calls, error = null, stdout = 'synthetic-password\n') => (file, args, options, done) => {
  calls.push({ file, args, options });
  done(error, stdout, 'synthetic-stderr');
};

test('配布版（同梱版を含む）では、環境変数で読み取り先と鍵を差し替えられない', async () => {
  for (const isPackaged of [true, undefined]) {
    const calls = [];
    const sources = resolveChromeImportSources({ env: overrides, isPackaged, homedir, execFile: fakeExec(calls) });
    assert.equal(sources.chromeDir, realDir);
    assert.equal(await sources.readKey(), 'synthetic-password');
    assert.equal(calls.length, 1);
  }
});

test('e2e の印が無ければ、開発版でも差し替えない', () => {
  const env = { ...overrides, VK_TERMINALS_E2E: '' };
  assert.equal(resolveChromeImportSources({ env, isPackaged: false, homedir, execFile: fakeExec([]) }).chromeDir, realDir);
});

test('e2e では差し替えた値だけを使い、指定が無くても利用者の Chrome とキーチェーンを使わない', async () => {
  const calls = [];
  const fixture = resolveChromeImportSources({ env: overrides, isPackaged: false, homedir, execFile: fakeExec(calls) });
  assert.equal(fixture.chromeDir, '/synthetic/fixture');
  assert.equal(await fixture.readKey(), 'synthetic-override');
  const bare = resolveChromeImportSources({ env: { VK_TERMINALS_E2E: '1' }, isPackaged: false, homedir, execFile: fakeExec(calls) });
  assert.equal(bare.chromeDir, null);
  await assert.rejects(bare.readKey(), error => error.reason === 'key-missing');
  assert.deepEqual(calls, []);
});

test('security はシェルを介さず絶対パスで呼び、引数に秘密の値を含めない', async () => {
  const calls = [];
  await readKeychainPassword({ execFile: fakeExec(calls) });
  assert.equal(calls[0].file, '/usr/bin/security');
  assert.deepEqual(calls[0].args, ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome']);
  assert.equal(calls[0].options.shell, undefined);
  assert.ok(calls[0].options.timeout > 0);
});

test('失敗は理由の符号だけにし、子プロセスの出力を例外に含めない', async () => {
  for (const [failure, reason] of [
    [{ code: 44 }, 'key-missing'], [{ code: 51 }, 'key-denied'], [{ code: 128 }, 'key-denied'],
    [{ killed: true }, 'key-timeout'], [{ code: 36 }, 'key-failed'],
  ]) {
    const error = Object.assign(new Error('synthetic-stdout synthetic-stderr'), failure, { stdout: 'synthetic-stdout' });
    await assert.rejects(readKeychainPassword({ execFile: fakeExec([], error, 'synthetic-stdout') }), thrown => {
      assert.equal(thrown.reason, reason);
      assert.equal(thrown.cause, undefined);
      assert.doesNotMatch(`${thrown.message}${thrown.stack}${JSON.stringify(thrown)}`, /synthetic-std/);
      return true;
    });
  }
});

test('中止の指示は取り消しとして扱う', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readKeychainPassword({
    execFile: fakeExec([], Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })), signal: controller.signal,
  }), error => error.reason === 'cancelled');
});
