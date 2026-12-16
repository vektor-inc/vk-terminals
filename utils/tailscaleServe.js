'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { normalizeOptionalHttpUrl } = require('../renderer/urlSafety');
const { isLoopbackDisplayValue } = require('./loopbackHost');

// 登録 URL には認証情報やパスを持ち込まず、オリジンだけを使う。
function normalizeMobilePublicUrl(value) {
  const normalized = normalizeOptionalHttpUrl(value);
  return normalized ? new URL(normalized).origin : '';
}

// 外部コマンドの結果は信頼せず、ルートからこのアプリへの転送だけを採用する。
function parseTailscaleServeStatus(json, apiPort) {
  try {
    const status = typeof json === 'string' ? JSON.parse(json) : json;
    for (const [address, web] of Object.entries(status?.Web || {})) {
      const match = address.match(/^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?):(\d+)$/i);
      if (!match || status.AllowFunnel?.[address] === true) continue;
      const [, host, portText] = match;
      const port = Number(portText);
      if (host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) || port < 1 || port > 65535) continue;
      const proxy = web?.Handlers?.['/']?.Proxy;
      if (typeof proxy !== 'string') continue;
      let target;
      try {
        if (/^\d+$/.test(proxy)) {
          target = new URL(`http://127.0.0.1:${proxy}`);
        } else {
          target = new URL(proxy.includes('://') ? proxy : `http://${proxy}`);
        }
      } catch { continue; }
      if (target.protocol !== 'http:' || !isLoopbackDisplayValue(target.hostname.replace(/^\[|\]$/g, ''))
        || Number(target.port || 80) !== Number(apiPort) || target.pathname !== '/'
        || target.search || target.hash || target.username || target.password) continue;
      const scheme = status.TCP?.[portText]?.HTTPS === true ? 'https' : 'http';
      return `${scheme}://${host}${(scheme === 'https' && port === 443) || (scheme === 'http' && port === 80) ? '' : `:${port}`}`;
    }
  } catch { /* JSON 不正や想定外の構造は検出なしにする。 */ }
  return '';
}

// execFile は detached を反映しないため、spawn で専用のプロセスグループを作る。
function runTailscaleCommand(command, args, { timeout, maxBuffer, signal }, callback, {
  spawnProcess = spawn, platform = process.platform, kill = process.kill,
} = {}) {
  if (signal?.aborted) {
    callback(new Error('Tailscale detection aborted'));
    return;
  }
  let child;
  try {
    child = spawnProcess(command, args, { detached: platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    callback(error);
    return;
  }
  let settled = false;
  let running = true;
  let stdoutSize = 0;
  let stderrSize = 0;
  const chunks = [];
  // exit 後は PID が再利用されうるため、終了済みのプロセスには送らない。
  const killTree = () => {
    if (!running || !child.pid) return;
    try {
      if (platform === 'win32') child.kill('SIGKILL');
      else kill(-child.pid, 'SIGKILL');
    } catch { /* 終了との競合で対象が消えた場合は後始末不要。 */ }
  };
  function finish(error) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    child.stdout.destroy();
    child.stderr.destroy();
    callback(error, Buffer.concat(chunks).toString('utf8'));
  }
  const stop = (error) => {
    if (settled) return;
    killTree();
    finish(error);
  };
  const onAbort = () => stop(new Error('Tailscale detection aborted'));
  const timer = setTimeout(() => stop(new Error('Tailscale detection timed out')), timeout);
  signal?.addEventListener('abort', onAbort, { once: true });
  child.once('error', finish);
  child.once('exit', () => { running = false; });
  child.once('close', (code) => finish(code === 0 ? null : new Error(`Tailscale exited with ${code}`)));
  // stdout と stderr はそれぞれ 1MB まで。stderr も読み捨ててパイプ詰まりを防ぐ。
  child.stdout.on('data', (chunk) => {
    stdoutSize += chunk.length;
    if (stdoutSize > maxBuffer) stop(new Error('Tailscale output too large'));
    else if (!settled) chunks.push(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderrSize += chunk.length;
    if (stderrSize > maxBuffer) stop(new Error('Tailscale output too large'));
  });
  if (signal?.aborted) onAbort();
}

// 同時取得もまとめ、失敗した検出も短期間キャッシュする。
function createTailscaleServeDetector({ run = runTailscaleCommand, signal, exists = fs.existsSync, now = Date.now, disabled = false } = {}) {
  const cache = new Map();
  return function detect(apiPort) {
    if (disabled || signal?.aborted) return Promise.resolve('');
    const previous = cache.get(apiPort);
    if (previous && previous.expires > now()) return previous.result;
    const result = new Promise(resolve => {
      const execute = (command, fallback) => {
        run(command, ['serve', 'status', '--json'], { timeout: 3000, maxBuffer: 1024 * 1024, signal }, (error, stdout) => {
          const appCommand = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
          if (!signal?.aborted && error?.code === 'ENOENT' && fallback && process.platform === 'darwin' && exists(appCommand)) {
            execute(appCommand, false);
          } else {
            resolve(error ? '' : parseTailscaleServeStatus(stdout, apiPort));
          }
        });
      };
      execute('tailscale', true);
    }).catch(() => '');
    cache.set(apiPort, { result, expires: now() + 45_000 });
    return result;
  };
}

module.exports = { runTailscaleCommand, normalizeMobilePublicUrl, parseTailscaleServeStatus, createTailscaleServeDetector };
