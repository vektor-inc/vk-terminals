'use strict';

// #753 ホスト調査用。worker から reporter へは固定分類と終了状態のみ渡す。
const { channel } = require('node:diagnostics_channel');
const { basename } = require('node:path');
const { signals } = require('node:os').constants;

const categories = {
  sandbox: /sandbox|seatbelt|deny\(1\)/i,
  EPERM: /operation not permitted|\bEPERM\b/i,
  crashpad: /crashpad/i,
  mach: /mach[_ ]|bootstrap_look_up|bootstrap_check_in|NSMach/i,
  launchServices: /LaunchServices|LSOpen|kLS\w+Err/i,
  singleton: /process_?singleton|Singleton(?:Lock|Socket|Cookie)|single.instance.lock/i,
  userData: /user[- ]?data/i,
  tmpdir: /TMPDIR|temporary directory|mkdtemp/i,
  socket: /socket|AF_UNIX|DevToolsActivePort|EADDRINUSE/i,
  pathLength: /ENAMETOOLONG|(?:path|name).*too long/i,
  dyld: /dyld|library not loaded/i,
  fatal: /FATAL:|\bD?CHECK failed/i,
  signature: /code sign|codesign|Team ID|signature invalid/i,
  profile: /profile/i,
  denied: /permission denied|EACCES|not authorized/i,
  require: /cannot find (module|package)|MODULE_NOT_FOUND|ERR_REQUIRE_ESM|require is not defined/i,
  dlopen: /ERR_DLOPEN_FAILED|dlopen\(|NODE_MODULE_VERSION/i,
};
const source = /\b(process_singleton_posix\.cc|mach_port_rendezvous_mac\.cc|bootstrap\.cc|crashpad_client_mac\.cc|sandbox_mac\.mm|electron_main_delegate\.cc)[:(]([1-9]\d{0,5})\b/;

function readDiagnostic(message) {
  const match = message.toString().match(/^VK_LAUNCH \[electron exit=(-?\d{1,10}|unknown) signal=(SIG[A-Z0-9]+|none) stderr=([a-zA-Z,]{1,256})(?: @([a-z_.]+:\d{1,6}))?\]\n$/);
  if (!match) return '';
  const [, code, signal, labels, location] = match;
  if (signal !== 'none' && !Object.hasOwn(signals, signal)) return '';
  if (labels !== 'unknown' && !labels.split(',').every(key => Object.hasOwn(categories, key))) return '';
  if (location && source.exec(location)?.[0] !== location) return '';
  return '[electron exit=' + code + ' signal=' + signal + ' stderr=' + labels + (location ? ' @' + location : '') + ']';
}

async function observeLaunch(launch) {
  const children = channel('child_process');
  const pending = new Map();
  const found = new Set();
  let electron;
  let tail = '';
  let location = '';

  function inspect(chunk) {
    const text = tail + chunk.toString();
    tail = text.slice(-128);
    for (const [label, pattern] of Object.entries(categories)) {
      if (pattern.test(text)) found.add(label);
    }
    const frame = source.exec(text);
    if (frame && !location) location = ' @' + frame[1] + ':' + frame[2];
  }

  // exit 後に届く stderr も含め、子プロセスの close で確定する。
  function reportExit(code, signal) {
    electron.stderr?.off('data', inspect);
    const labels = Object.keys(categories).filter(key => found.has(key)).join(',') || 'unknown';
    console.log(`VK_LAUNCH [electron exit=${code ?? 'unknown'} signal=${signal ?? 'none'} stderr=${labels}${location}]`);
  }

  function watch({ process: child }) {
    // 通知時には spawnfile と stderr がまだ設定されていない。
    function spawned() {
      pending.delete(child);
      if (electron || !/^electron(?:\.exe)?$/i.test(basename(child.spawnfile))) return;
      if (!child.spawnargs.includes('--inspect=0') || !child.spawnargs.includes('--remote-debugging-port=0')) return;
      electron = child;
      child.once('close', reportExit);
      // Playwright が既に読み取っているストリームだけを購読する。
      if (child.stderr?.readableFlowing === true) child.stderr.on('data', inspect);
    }
    pending.set(child, spawned);
    child.once('spawn', spawned);
  }

  children.subscribe(watch);
  try {
    // reject が close より早くても、例外を遅らせず監視だけを残す。
    const result = await launch();
    electron?.off('close', reportExit);
    electron?.stderr?.off('data', inspect);
    return result;
  } finally {
    children.unsubscribe(watch);
    for (const [child, spawned] of pending) child.off('spawn', spawned);
  }
}

module.exports = { observeLaunch, readDiagnostic };
