'use strict';

const path = require('node:path');

// エラーには画面本文や環境情報も含まれるため、一致した文字列も出力しない。
function classify(error, status) {
  const message = error?.message ?? '';
  if (/\blisten EPERM\b/.test(message)) return 'listen EPERM';
  if (/\bEPERM\b/.test(message)) return 'EPERM';
  if (/\bEACCES\b/.test(message)) return 'EACCES';
  if (/\bENOENT\b/.test(message)) return 'ENOENT';
  if (/electron\.launch|failed to launch electron/i.test(message)) return 'Electron launch';
  if (/\bpty\b|posix_spawnp/i.test(message)) return 'PTY';
  if (status === 'timedOut' || /timeout|timed out/i.test(message)) return 'timeout';
  if (/expect\(|AssertionError/i.test(message)) return 'assertion';
  return 'unknown';
}

function location({ file, line }) {
  const name = path.win32.basename(file);
  const safe = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,100}\.spec\.[jt]s$/.test(name);
  return `${safe ? name : 'unknown'}:${Number.isSafeInteger(line) && line > 0 ? line : '?'}`;
}

module.exports = class FailureReporter {
  failures = new Map();
  globalError;

  onError(error) {
    this.globalError ??= classify(error);
  }

  onTestEnd(test, result) {
    if (result.status === 'skipped' || result.status === test.expectedStatus) return;
    this.failures.set(test, classify(result.error, result.status));
  }

  onExit() {
    // Map は最初の失敗順を維持し、同じテストの分類は最新の失敗で更新する。
    let failed;
    let flaky;
    for (const [test, kind] of this.failures) {
      if (test.outcome() === 'unexpected') failed ??= `${location(test.location)} ${kind}`;
      if (test.outcome() === 'flaky') flaky ??= `${location(test.location)} ${kind}`;
    }
    if (flaky) console.log('[e2e] flaky', flaky);
    if (this.globalError) console.log('[e2e] global', this.globalError);
    if (failed) console.log('[e2e] failed', failed);
  }
};
