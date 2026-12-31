'use strict';

// Chrome のデータの場所と鍵の取り方を決める（issue #848）。
// e2e の差し替えは、非パッケージ版で e2e の印があるときだけ効く。
// e2e の印があるときは、指定が無くても利用者の Chrome とキーチェーンは使わない。

const path = require('node:path');

const SECURITY_PATH = '/usr/bin/security';
const KEYCHAIN_ARGS = ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome'];
// macOS の確認に応答が無いときに打ち切る時間。
const KEYCHAIN_TIMEOUT_MS = 120_000;
// security コマンドの終了コード。44: 項目が無い。51: 認証に失敗。128: 利用者が取り消した。
const EXIT_REASONS = { 44: 'key-missing', 51: 'key-denied', 128: 'key-denied' };

class KeyError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * キーチェーンから Chrome の鍵のパスワードを読む。シェルは介さない。
 * 子プロセスの出力と例外は呼び出し元へ渡さない（鍵を含みうるため）。
 *
 * @param {object} deps
 * @param {Function} deps.execFile child_process の execFile
 * @param {AbortSignal} [deps.signal] 中止の指示
 * @param {number} [deps.timeoutMs]
 * @returns {Promise<string>}
 */
function readKeychainPassword({ execFile, signal, timeoutMs = KEYCHAIN_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const done = (error, stdout) => {
      if (!error) {
        const password = String(stdout).replace(/\r?\n$/, '');
        if (password) return resolve(password);
        return reject(new KeyError('key-failed'));
      }
      if (signal?.aborted) return reject(new KeyError('cancelled'));
      if (error.killed) return reject(new KeyError('key-timeout'));
      return reject(new KeyError(EXIT_REASONS[error.code] || 'key-failed'));
    };
    try {
      execFile(SECURITY_PATH, KEYCHAIN_ARGS, { encoding: 'utf8', timeout: timeoutMs, signal }, done);
    } catch (_) {
      reject(new KeyError('key-failed'));
    }
  });
}

/**
 * @param {object} deps
 * @param {object} deps.env process.env
 * @param {boolean} deps.isPackaged app.isPackaged
 * @param {string} deps.homedir 利用者のホームフォルダ
 * @param {Function} deps.execFile child_process の execFile
 * @returns {{chromeDir: string|null, readKey: Function}} readKey は { signal } を受けてパスワードを返す
 */
function resolveChromeImportSources({ env, isPackaged, homedir, execFile }) {
  // 配布版で環境変数から読み取り先を差し替えられないよう、e2e の印と非パッケージ版の両方を必須にする。
  if (env?.VK_TERMINALS_E2E === '1' && isPackaged === false) {
    return {
      chromeDir: env.VK_TERMINALS_E2E_CHROME_DIR || null,
      readKey: async () => {
        if (env.VK_TERMINALS_E2E_CHROME_KEY_ERROR) throw new KeyError(env.VK_TERMINALS_E2E_CHROME_KEY_ERROR);
        if (!env.VK_TERMINALS_E2E_CHROME_KEY) throw new KeyError('key-missing');
        return env.VK_TERMINALS_E2E_CHROME_KEY;
      },
    };
  }
  return {
    chromeDir: path.join(homedir, 'Library', 'Application Support', 'Google', 'Chrome'),
    readKey: ({ signal } = {}) => readKeychainPassword({ execFile, signal }),
  };
}

module.exports = { resolveChromeImportSources, readKeychainPassword, KeyError };
