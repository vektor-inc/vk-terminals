'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Reporter = require('./e2e/failure-reporter');

test('末尾には再試行成功・全体エラー・先頭の最終失敗だけを安全に表示する', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const reporter = new Reporter();
  const fail = (file, outcome, message) => reporter.onTestEnd({
    title: 'SECRET', location: { file, line: 42 }, outcome: () => outcome,
  }, { status: 'failed', error: { message: message + ' SECRET' } });
  fail('/SECRET/retry.spec.js', 'flaky', 'expect(');
  fail('C:\\SECRET\\first.smoke.spec.js', 'unexpected', 'listen EPERM');
  fail('second.spec.js', 'unexpected', 'timeout');
  reporter.onError({ message: 'ENOENT SECRET' });
  reporter.onError({ message: 'EACCES SECRET' });
  assert.equal(reporter.onExit(), undefined);
  assert.deepEqual(log.mock.calls.map(call => call.arguments.join(' ')), [
    '[e2e] flaky retry.spec.js:42 assertion',
    '[e2e] global ENOENT',
    '[e2e] failed first.smoke.spec.js:42 listen EPERM',
  ]);
});

test('成功時は無出力、不正なファイル名や未知のエラーは伏せる', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const reporter = new Reporter();
  reporter.onExit();
  assert.equal(log.mock.callCount(), 0);
  reporter.onTestEnd({
    location: { file: 'SECRET\n.spec.js', line: 'SECRET' }, outcome: () => 'unexpected',
  }, { status: 'failed', error: { message: 'SECRET' } });
  reporter.onExit();
  assert.deepEqual(log.mock.calls[0].arguments, ['[e2e] failed', 'unknown:? unknown']);
});

test('起動段と原因、既知の失敗行、重複する最終失敗を表示する', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const reporter = new Reporter();
  const file = __dirname + '/e2e/app.spec.js';
  const helper = require.resolve('./e2e/helpers/boot-budget');
  const fail = (stage, message, extra, outcome = 'unexpected') => reporter.onTestEnd({
    location: { file, line: 18 }, outcome: () => outcome,
  }, { status: 'failed', error: {
    message: '起動シーケンスが "' + stage + '" で失敗（経路: electron-launch@1ms）: ' + message,
    ...extra,
  } });
  fail('electron-launch', 'connect ECONNREFUSED SECRET', { location: { file, line: 21 } }, 'flaky');
  for (let i = 0; i < 20; i++) {
    fail('first-window', 'Target page, context or browser has been closed SECRET', {
      location: { file: '/SECRET/app.spec.js', line: 999 },
      stack: 'SECRET\n at /SECRET/app.spec.js:999:1\n at runStage (' + helper + ':72:5)',
    });
  }
  reporter.onError({ message: '起動シーケンスの総予算 10ms を "sidebar-ready" に入る前に使い切った' });
  reporter.onExit();
  assert.deepEqual(log.mock.calls.map(call => call.arguments.join(' ')), [
    '[e2e] flaky app.spec.js:18 electron-launch/ECONNREFUSED @spec:21',
    '[e2e] global sidebar-ready/timeout',
    '[e2e] failed app.spec.js:18 first-window/target closed @boot-budget:72 | first-window/target closed x20',
  ]);
});

test('起動に関連する既知の原因だけを出力する', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  for (const [message, kind] of [
    ['Worker process exited unexpectedly', 'worker exit'],
    ['electron.launch: Process exited', 'process exit'],
    ['Cannot find module', 'module'],
    ['Operation not permitted', 'permission'],
    ['Socket path too long', 'path length'],
    ['socket hang up', 'socket'],
    ['Failed to launch Electron', 'Electron launch'],
    ['EPERM: operation not permitted, unlink /SECRET', 'unlink EPERM'],
    ['kill EPERM', 'kill EPERM'],
    ['SECRET EPERM', 'EPERM'],
    ['unlink EBUSY', 'EBUSY'],
  ]) {
    const reporter = new Reporter();
    reporter.onError({ message: message + ' /SECRET' });
    reporter.onExit();
    assert.deepEqual(log.mock.calls.at(-1).arguments, ['[e2e] global', kind]);
  }
});
