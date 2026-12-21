'use strict';

const { readDiagnostic } = require('./helpers/launch-diagnostics');
const path = require('node:path');

// エラーには画面本文や環境情報も含まれるため、一致した文字列も出力しない。
function classify(error, status) {
  const message = error?.message ?? '';
  if (/\bEPERM\b/.test(message)) {
    const operations = 'listen|bind|connect|spawn|kill|open|mkdir|mkdtemp|unlink|rename|rmdir|rm|chmod|symlink|scandir|stat|lstat|access|copyfile';
    const before = message.match(new RegExp('\\b(' + operations + ') EPERM\\b'));
    const after = message.match(new RegExp('\\bEPERM: operation not permitted, (' + operations + ')\\b'));
    if (before || after) return (before ?? after)[1] + ' EPERM';
  }
  const errno = message.match(/\b(?:EPERM|EACCES|ENOENT|EEXIST|ENOTDIR|EISDIR|ENOTEMPTY|EBUSY|EROFS|ENOSPC|EMFILE|ENFILE|ENAMETOOLONG|EINVAL|EIO|EPIPE|EADDRINUSE|EADDRNOTAVAIL|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN)\b/);
  if (errno) return errno[0];
  if (/worker process exited|worker (?:exited|crashed)/i.test(message)) return 'worker exit';
  if (/target (?:page, context or browser has been )?closed/i.test(message)) return 'target closed';
  if (/process (?:did exit|exited|terminated)|electron exited|\bSIG(?:KILL|TERM|ABRT|SEGV)\b/i.test(message)) return 'process exit';
  if (/cannot find (?:module|package)|MODULE_NOT_FOUND|ERR_DLOPEN_FAILED/i.test(message)) return 'module';
  if (/operation not permitted|permission denied|not authorized/i.test(message)) return 'permission';
  if (/path.*too long|file name too long/i.test(message)) return 'path length';
  if (/socket|DevToolsActivePort/i.test(message)) return 'socket';
  if (/使い切った|意味のある待ち時間|timeout|timed out/i.test(message)) return 'timeout';
  if (/electron\.launch|failed to launch electron|electron failed to open/i.test(message)) return 'Electron launch';
  if (/failed to launch|executable doesn't exist|spawn .*failed/i.test(message)) return 'launch';
  if (/\bpty\b|posix_spawnp/i.test(message)) return 'PTY';
  if (status === 'timedOut') return 'timeout';
  if (/expect\(|AssertionError/i.test(message)) return 'assertion';
  return 'unknown';
}

function diagnosis(error, status) {
  // 経路には通過済みの段も含まれるため、失敗した段だけを拾う。
  const stage = error?.message?.match(/"(electron-launch|first-window|sidebar-ready)" (?:で失敗|に入る前に使い切った)/)?.[1];
  const cause = classify(error, status);
  return stage ? stage + '/' + cause : cause;
}

function failureLine(spec, error) {
  const files = new Map([[spec.file, 'spec']]);
  for (const name of ['boot-budget', 'electron-app']) {
    files.set(path.join(__dirname, 'helpers', name + '.js'), name);
  }

  // 場所が不明なときだけスタックの既知フレームを探す。
  const loc = error?.location;
  if (files.has(loc?.file) && Number.isSafeInteger(loc.line) && loc.line > 0) {
    return ' @' + files.get(loc.file) + ':' + loc.line;
  }
  for (const frame of (error?.stack ?? '').split('\n')) {
    if (!/^\s*at /.test(frame)) continue;
    for (const [file, label] of files) {
      const index = frame.lastIndexOf(file);
      if (index < 1 || !/^\s*at (?:.*\()?$/.test(frame.slice(0, index))) continue;
      const line = frame.slice(index + file.length).match(/^:([1-9]\d{0,6}):\d+\)?\s*$/);
      if (line) return ' @' + label + ':' + line[1];
    }
  }
  return '';
}

function location({ file, line }) {
  const name = path.win32.basename(file);
  const safe = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,100}\.spec\.[jt]s$/.test(name);
  return `${safe ? name : 'unknown'}:${Number.isSafeInteger(line) && line > 0 ? line : '?'}`;
}

module.exports = class FailureReporter {
  failures = new Map();
  globalError;
  launchFailure;

  onStdOut(chunk) {
    if (!this.launchFailure) this.launchFailure = readDiagnostic(chunk);
  }

  onError(error) {
    this.globalError ??= diagnosis(error);
  }

  onTestEnd(test, result) {
    if (result.status === 'skipped' || result.status === test.expectedStatus) return;
    this.failures.set(test, {
      kind: diagnosis(result.error, result.status),
      line: failureLine(test.location, result.error),
    });
  }

  onExit() {
    // Map は最初の失敗順を維持し、同じテストの分類は最新の失敗で更新する。
    let failed;
    let flaky;
    const counts = new Map();
    for (const [test, { kind, line }] of this.failures) {
      const detail = location(test.location) + ' ' + kind + line;
      const outcome = test.outcome();
      if (outcome === 'unexpected') {
        failed ??= detail;
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      }
      if (outcome === 'flaky') flaky ??= detail;
    }
    // 共通する分類の上位3件だけを末尾に添える。
    const common = [...counts].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (common.length) failed += ' | ' + common.map(([kind, n]) => kind + ' x' + n).join(', ');
    if (flaky) console.log('[e2e] flaky', flaky);
    if (this.globalError) console.log('[e2e] global', this.globalError);
    if (failed) console.log('[e2e] failed', failed);
    if (this.launchFailure) console.log('[e2e] electron-launch', this.launchFailure);
  }
};
