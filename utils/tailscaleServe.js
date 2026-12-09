'use strict';

const { execFile } = require('node:child_process');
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

// 同時取得もまとめ、失敗した検出も短期間キャッシュする。
function createTailscaleServeDetector({ run = execFile, exists = fs.existsSync, now = Date.now, disabled = false } = {}) {
  const cache = new Map();
  return function detect(apiPort) {
    if (disabled) return Promise.resolve('');
    const previous = cache.get(apiPort);
    if (previous && previous.expires > now()) return previous.result;
    const result = new Promise(resolve => {
      const execute = (command, fallback) => {
        run(command, ['serve', 'status', '--json'], { timeout: 3000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
          const appCommand = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
          if (error?.code === 'ENOENT' && fallback && process.platform === 'darwin' && exists(appCommand)) {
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

module.exports = { normalizeMobilePublicUrl, parseTailscaleServeStatus, createTailscaleServeDetector };
