'use strict';

// Chrome のプロファイルと Cookie の保存ファイルを読む（issue #848）。
// Chrome 側のファイルは変えない。一時コピーも作らない。
// 読む場所は呼び出し側が必ず渡す（既定の場所は持たず、渡し忘れても利用者の Chrome へは届かない）。
// 例外には理由の符号だけを持たせる（Cookie の値、鍵、ファイルの中身を含めないため）。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { siteOfHost } = require('./siteDomain');

// 読める保存形式の版。hostHash は、復号した値の先頭にホスト名の SHA-256 が付く版。
const VERSIONS = { 23: { hostHash: false }, 24: { hostHash: true } };
const ENCRYPTION_PREFIX = 'v10';
// Chromium の時刻（1601 年からのマイクロ秒）と UNIX 時刻の差（秒）。
const CHROMIUM_EPOCH_OFFSET_SECONDS = 11_644_473_600;
const CHROMIUM_EPOCH_OFFSET_MICROSECONDS = BigInt(CHROMIUM_EPOCH_OFFSET_SECONDS) * 1_000_000n;
const PRIORITIES = { 0: 'Low', 1: 'Medium', 2: 'High' };
// -1 と 3（廃止）は指定なし。
const SAME_SITES = { '-1': undefined, 0: 'None', 1: 'Lax', 2: 'Strict', 3: undefined };
const SOURCE_SCHEMES = { 0: 'Unset', 1: 'NonSecure', 2: 'Secure' };
const BUSY_RETRIES = 5;
const BUSY_WAIT_MS = 150;

class ChromeReadError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// プロファイルのフォルダ名として使える文字列か（パスの組み立てで外へ出ないようにする）。
const isFolderName = name => typeof name === 'string' && name !== '' && name !== '.' && name !== '..'
  && !/[/\\\0]/.test(name);

const sizeOf = file => {
  try { return fs.statSync(file).size; }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

/**
 * 保存ファイルを読み取り専用で開くための URL を作る。
 * WAL のファイルは、普通の読み取り専用で開くと付随ファイルを作る・書き換えるため、開き方を分ける。
 *
 * @param {string} file 保存ファイル
 * @returns {URL}
 */
function readOnlyUrl(file) {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header, 0, header.length, 0); }
  finally { fs.closeSync(fd); }
  if (header.toString('latin1', 0, 16) !== 'SQLite format 3\0') throw new ChromeReadError('unsupported');
  const url = pathToFileURL(file);
  // ヘッダーの 18・19 バイト目が 2 なら WAL。
  if (header[18] === 2 || header[19] === 2) {
    const wal = sizeOf(`${file}-wal`);
    // readonly_shm は、共有メモリのファイル（-shm）へ書き込まずに読む指定。
    if (wal !== null && sizeOf(`${file}-shm`) !== null) url.search = 'readonly_shm=1';
    // 反映前の内容が無ければ、本体だけを読む。
    else if (!wal) url.search = 'immutable=1';
    else throw new ChromeReadError('unreadable');
  }
  return url;
}

/**
 * @param {object} deps
 * @param {string|null} deps.chromeDir Chrome のデータのフォルダ
 * @returns {object} { listProfiles, listSites, readCookies }
 */
function createChromeCookieReader({ chromeDir }) {
  // プロファイルの一覧は、Local State のフォルダ名と表示名だけを取り出す。
  function listProfiles() {
    if (!chromeDir) throw new ChromeReadError('chrome-not-found');
    let cache;
    try {
      cache = JSON.parse(fs.readFileSync(path.join(chromeDir, 'Local State'), 'utf8'))?.profile?.info_cache;
    } catch (error) {
      throw new ChromeReadError(error.code === 'ENOENT' ? 'chrome-not-found' : 'unreadable');
    }
    if (!cache || typeof cache !== 'object') throw new ChromeReadError('unsupported');
    const profiles = Object.keys(cache).filter(isFolderName)
      .map(id => ({ id, name: typeof cache[id]?.name === 'string' && cache[id].name ? cache[id].name : id }));
    // 同じ表示名が並ぶと選び分けられないため、フォルダ名を添える。
    const count = new Map();
    for (const { name } of profiles) count.set(name, (count.get(name) || 0) + 1);
    return profiles
      .map(({ id, name }) => ({ id, name: count.get(name) > 1 ? `${name}（${id}）` : name }))
      .sort((a, b) => (b.id === 'Default') - (a.id === 'Default') || a.name.localeCompare(b.name, 'ja'));
  }

  // 一覧にあるプロファイルの保存ファイル。Cookie が 1 件も無いプロファイルは null。
  function cookieFile(profileId) {
    if (!listProfiles().some(profile => profile.id === profileId)) throw new ChromeReadError('profile-not-found');
    const files = [['Network', 'Cookies'], ['Cookies']].map(parts => path.join(chromeDir, profileId, ...parts));
    return files.find(file => fs.existsSync(file)) || null;
  }

  // 版を確かめて、1 つの取引の中で読む。Chrome が書き込み中なら、少し待って読み直す。
  async function withDatabase(file, read) {
    for (let attempt = 1; ; attempt++) {
      let database = null;
      try {
        const { DatabaseSync } = require('node:sqlite');
        database = new DatabaseSync(readOnlyUrl(file), { readOnly: true, timeout: 200 });
        database.exec('BEGIN');
        const version = Number(database.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value);
        if (!VERSIONS[version]) throw new ChromeReadError('unsupported');
        return read(database, VERSIONS[version]);
      } catch (error) {
        if (error instanceof ChromeReadError) throw error;
        // 5: busy、6: locked、15: protocol。
        const busy = [5, 6, 15].includes(error?.errcode & 0xff);
        if (!busy || attempt >= BUSY_RETRIES) throw new ChromeReadError('unreadable');
      } finally {
        try { database?.close(); } catch (_) { /* 開けなかったときは何もしない */ }
      }
      await new Promise(resolve => setTimeout(resolve, BUSY_WAIT_MS));
    }
  }

  // 値の列を含まない列だけで、行を分類する。
  function classify(database) {
    const rows = database.prepare(`SELECT rowid AS id, host_key AS host, top_frame_site_key AS partition,
      has_expires AS hasExpires, expires_utc / 1000000 - ${CHROMIUM_EPOCH_OFFSET_SECONDS} AS expires
      FROM cookies`).all();
    const now = Date.now() / 1000;
    return rows.filter(row => row.host).map(row => ({
      id: row.id,
      site: siteOfHost(row.host),
      excluded: row.partition ? 'partitioned' : (row.hasExpires && row.expires <= now ? 'expired' : null),
    }));
  }

  /**
   * 取り込める Cookie があるサイトの一覧。鍵は使わず、Cookie の値も読まない。
   *
   * @param {string} profileId
   * @returns {Promise<string[]>}
   */
  async function listSites(profileId) {
    const file = cookieFile(profileId);
    if (!file) return [];
    return withDatabase(file, database => [...new Set(classify(database)
      .filter(row => !row.excluded).map(row => row.site))]);
  }

  /**
   * 選んだサイトの Cookie を読む。値は暗号化されたまま返す。選んでいないサイトの値は読まない。
   *
   * @param {string} profileId
   * @param {string[]} sites
   * @returns {Promise<{hostHash: boolean, sites: Map<string, {rows: object[], expired: number, partitioned: number}>}>}
   */
  async function readCookies(profileId, sites) {
    const result = new Map(sites.map(site => [site, { rows: [], expired: 0, partitioned: 0 }]));
    const file = cookieFile(profileId);
    if (!file) return { hostHash: false, sites: result };
    return withDatabase(file, (database, format) => {
      // 更新時刻は、同じ秒の中の前後も分かるようにマイクロ秒で取り出す。Chromium の値のままでは
      // 安全な整数の範囲を超えるため、UNIX 起点にする（記録の無い 0 は 0 のまま）。
      const select = database.prepare(`SELECT host_key AS host, name, path, value, encrypted_value AS encrypted,
        has_expires AS hasExpires, expires_utc / 1000000 - ${CHROMIUM_EPOCH_OFFSET_SECONDS} AS expires,
        is_secure AS secure, is_httponly AS httpOnly, priority, samesite, source_scheme AS sourceScheme,
        source_port AS sourcePort, MAX(last_update_utc - ${CHROMIUM_EPOCH_OFFSET_MICROSECONDS}, 0) AS updated
        FROM cookies WHERE rowid = ?`);
      for (const row of classify(database)) {
        const entry = result.get(row.site);
        if (!entry) continue;
        if (row.excluded) entry[row.excluded]++;
        else entry.rows.push(select.get(row.id));
      }
      return { hostHash: format.hostHash, sites: result };
    });
  }

  return { listProfiles, listSites, readCookies };
}

/** 暗号化の方式が読めるものか。読めない方式は、推測で読まずに取り込み全体を中止する。 */
function isKnownEncryption(row) {
  const encrypted = Buffer.from(row.encrypted || []);
  return encrypted.length === 0 || encrypted.toString('latin1', 0, 3) === ENCRYPTION_PREFIX;
}

/**
 * Chrome の鍵のパスワードから、Cookie の復号に使う鍵を作る（macOS の Chrome の方式）。
 *
 * @param {string} password
 * @returns {Buffer}
 */
function deriveCookieKey(password) {
  return crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
}

/**
 * 1 行分の値を、CDP の Cookie の形にする。
 *
 * @param {object} row readCookies() の行
 * @param {Buffer} key deriveCookieKey() の鍵
 * @param {boolean} hostHash 値の先頭にホスト名の SHA-256 が付く版か
 * @returns {object} toSetCookieParams() に渡せる Cookie
 * @throws {ChromeReadError} 復号できない、ホスト名が一致しない、知らない属性の値がある
 */
function toCookie(row, key, hostHash) {
  if (!(row.priority in PRIORITIES) || !(row.samesite in SAME_SITES) || !(row.sourceScheme in SOURCE_SCHEMES)) {
    throw new ChromeReadError('unsupported');
  }
  let value = row.value;
  const encrypted = Buffer.from(row.encrypted || []);
  if (encrypted.length) {
    if (row.value || !isKnownEncryption(row)) throw new ChromeReadError('unsupported');
    try {
      const decipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
      let plain = Buffer.concat([decipher.update(encrypted.subarray(ENCRYPTION_PREFIX.length)), decipher.final()]);
      if (hostHash) {
        const expected = crypto.createHash('sha256').update(row.host).digest();
        if (plain.length < expected.length || !plain.subarray(0, expected.length).equals(expected)) {
          throw new ChromeReadError('decrypt-failed');
        }
        plain = plain.subarray(expected.length);
      }
      // 文字列にできない値は、別の値に化けさせずに失敗にする。
      value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain);
    } catch (_) {
      throw new ChromeReadError('decrypt-failed');
    }
  }
  return {
    domain: row.host,
    name: row.name,
    value,
    path: row.path,
    secure: !!row.secure,
    httpOnly: !!row.httpOnly,
    priority: PRIORITIES[row.priority],
    sameSite: SAME_SITES[row.samesite],
    session: !row.hasExpires,
    expires: row.expires,
    sourceScheme: SOURCE_SCHEMES[row.sourceScheme],
    sourcePort: row.sourcePort,
  };
}

module.exports = {
  createChromeCookieReader, deriveCookieKey, toCookie, isKnownEncryption, ChromeReadError,
};
