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
