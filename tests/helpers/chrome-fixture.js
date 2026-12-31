'use strict';
// 合成した Chrome のデータ（issue #848）。単体テストと E2E テストで使う。利用者の Chrome は読まない。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PASSWORD = 'synthetic-chrome-password';
const EPOCH_OFFSET = 11_644_473_600;
// 秒の小数部は、マイクロ秒として残す。
const chromeTime = seconds => BigInt(Math.floor(seconds) + EPOCH_OFFSET) * 1_000_000n
  + BigInt(Math.round((seconds - Math.floor(seconds)) * 1e6));
const future = () => Math.floor(Date.now() / 1000) + 86400;

// macOS の Chrome と同じ方式で、合成した値を暗号化する。
function encrypt(value, host, { password = PASSWORD, hostHash = true, prefix = 'v10', hashedHost = host } = {}) {
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  const plain = Buffer.concat([
    hostHash ? crypto.createHash('sha256').update(hashedHost).digest() : Buffer.alloc(0), Buffer.from(value),
  ]);
  return Buffer.concat([Buffer.from(prefix), cipher.update(plain), cipher.final()]);
}

/**
 * Cookie の保存ファイルを作る。
 *
 * @param {string} file
 * @param {object[]} cookies host と name は必須。ほかは省略できる
 * @param {object} [options] version（保存形式の版）と journal（'DELETE' か 'WAL'）
 */
function writeCookieDatabase(file, cookies, { version = 24, journal = 'DELETE' } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const database = new DatabaseSync(file);
  database.exec(`PRAGMA journal_mode=${journal};
    CREATE TABLE meta(key TEXT NOT NULL UNIQUE PRIMARY KEY, value TEXT);
    CREATE TABLE cookies(creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT,
      encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER,
      last_access_utc INTEGER, has_expires INTEGER, is_persistent INTEGER, priority INTEGER, samesite INTEGER,
      source_scheme INTEGER, source_port INTEGER, last_update_utc INTEGER, source_type INTEGER,
      has_cross_site_ancestor INTEGER)`);
  database.prepare('INSERT INTO meta VALUES (?, ?)').run('version', String(version));
  insertCookies(database, cookies, { version });
  database.close();
}

function insertCookies(database, cookies, { version = 24 } = {}) {
  const insert = database.prepare(`INSERT INTO cookies (creation_utc, host_key, top_frame_site_key, name, value,
    encrypted_value, path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires, is_persistent,
    priority, samesite, source_scheme, source_port, last_update_utc, source_type, has_cross_site_ancestor)
    VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 0)`);
  for (const cookie of cookies) {
    const {
      host, name, value = `synthetic-${name}`, plain = false, cookiePath = '/', expires = future(), session = false,
      secure = true, httpOnly = true, priority = 1, sameSite = -1, sourceScheme = 2, sourcePort = 443,
      partition = '', updated = 1, encrypted,
    } = cookie;
    insert.run(host, partition, name, plain ? value : '',
      encrypted ?? (plain ? Buffer.alloc(0) : encrypt(value, host, { hostHash: version >= 24 })),
      cookiePath, session ? 0n : chromeTime(expires), secure ? 1 : 0, httpOnly ? 1 : 0, session ? 0 : 1,
      session ? 0 : 1, priority, sameSite, sourceScheme, sourcePort, chromeTime(updated));
  }
}

/**
 * Chrome のデータのフォルダを作る。
 *
 * @param {string} directory
 * @param {object} profiles { フォルダ名: { name, cookies, version, journal } }
 */
function writeChromeFolder(directory, profiles) {
  fs.mkdirSync(directory, { recursive: true });
  const cache = Object.fromEntries(Object.entries(profiles)
    .map(([id, profile]) => [id, { name: profile.name, user_name: 'unused@example.com' }]));
  fs.writeFileSync(path.join(directory, 'Local State'), JSON.stringify({ profile: { info_cache: cache } }));
  for (const [id, profile] of Object.entries(profiles)) {
    fs.mkdirSync(path.join(directory, id), { recursive: true });
    if (profile.cookies) writeCookieDatabase(path.join(directory, id, 'Network', 'Cookies'), profile.cookies, profile);
  }
  return directory;
}

module.exports = { PASSWORD, encrypt, writeCookieDatabase, insertCookies, writeChromeFolder, future };
