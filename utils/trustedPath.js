'use strict';
// 会話の記録・statusline のファイルを読み書きする前の、置き場のフォルダの確認。標準モジュールだけに頼る（statusline の単独起動からも使うため）。
// 前提: 信頼する起点から対象までの各フォルダが、本人の所有で、ほかの利用者が書き込めない実体（リンクではない）であること。
// 起点を指す別名（シンボリックリンク）の経路も、たどる各フォルダを同じ条件で確かめてから解決する。リンク自体は、本人か root の所有であること（OS 標準の別名は root 所有）。
// 起点より上の祖先も、所有者が本人か root で、ほかの利用者が書き込めない（スティッキービット付きの共有フォルダは可）こと。
// ほかの利用者の書き込み権限があるものは受け入れない。グループの書き込み権限は、Linux で、本人だけの主グループと確かめられたときだけ受け入れる（条件は isPrivateGroup の上）。
// 確かめたら、以後の読み書きは確かめた実体のパスを基準にする。同じ利用者の別プロセスによる差し替え・OS 固有の ACL までは防がない。
const fs = require('node:fs');
const path = require('node:path');

const MAX_LINK_DEPTH = 40;
const DEFAULT_ACCOUNT_FILES = Object.freeze({ nsswitch: '/etc/nsswitch.conf', passwd: '/etc/passwd', group: '/etc/group' });
const ACCOUNT_CACHE_MS = 10_000;
let accountCache = null;

/**
 * 実行している利用者の識別。テストで差し替えられるよう、引数で受ける。accountFiles は、利用者・グループの設定ファイルの場所（テスト用に差し替える）。
 * @returns {{platform: string, uid: number|undefined, accountFiles?: object}}
 */
let identityOverride = null;
function currentIdentity() {
  return { platform: process.platform, uid: process.getuid ? process.getuid() : undefined, ...(identityOverride || {}) };
}
/** テスト用。識別（platform・uid・accountFiles）の一部を差し替える。null で戻す。判定の結果の保持（cache）も捨てる。 */
function overrideIdentityForTest(value) { identityOverride = value || null; accountCache = null; }

// 存在しない（ENOENT・ENOTDIR）は「無い」。それ以外の失敗（権限・I/O など）は「確かめられなかった」。
const isAbsent = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

// ---- グループの書き込み権限を受け入れる条件（Linux のみ）----
// 次のすべてを確かめられたときだけ受け入れる。1 つでも確かめられない・読めない・書式が想定外なら受け入れない。
//   1. Linux である
//   2. /etc/nsswitch.conf の passwd と group（initgroups の行があればそれも）の参照先が files と systemd だけ（動作指定の [ ] があれば受け入れない）
//   3. そのグループが本人の主グループで、/etc/group に 1 行だけあり、メンバー欄が空か本人だけ
//   4. /etc/passwd に、同じ主グループのほかの利用者がいない
function readLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  return text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
}
function nssSourcesOk(lines, database, required) {
  const matches = lines.filter(line => line.split(':')[0].trim() === database);
  if (matches.length === 0) return !required;
  if (matches.length > 1) return false;
  const rest = matches[0].slice(matches[0].indexOf(':') + 1);
  if (/[[\]]/.test(rest)) return false; // 動作指定（[NOTFOUND=return] など）は想定しない。
  const sources = rest.split(/\s+/).filter(Boolean);
  return sources.length > 0 && sources.every(source => source === 'files' || source === 'systemd');
}
function evaluatePrivateGroup(uid, gid, files) {
  try {
    const nss = readLines(files.nsswitch);
    if (!nssSourcesOk(nss, 'passwd', true) || !nssSourcesOk(nss, 'group', true) || !nssSourcesOk(nss, 'initgroups', false)) return false;
    const users = readLines(files.passwd).map(line => {
      const fields = line.split(':');
      if (fields.length !== 7 || !/^\d+$/.test(fields[2]) || !/^\d+$/.test(fields[3]) || !fields[0]) throw new Error('unexpected passwd line');
      return { name: fields[0], uid: Number(fields[2]), gid: Number(fields[3]) };
    });
    const self = users.filter(user => user.uid === uid);
    if (self.length !== 1 || self[0].gid !== gid) return false; // 本人の主グループであること
    if (users.some(user => user.gid === gid && user.uid !== uid)) return false; // 同じ主グループのほかの利用者がいない
    const groups = readLines(files.group).map(line => {
      const fields = line.split(':');
      if (fields.length !== 4 || !/^\d+$/.test(fields[2]) || !fields[0]) throw new Error('unexpected group line');
      return { gid: Number(fields[2]), members: fields[3].split(',').map(name => name.trim()).filter(Boolean) };
    });
    const entries = groups.filter(group => group.gid === gid);
    if (entries.length !== 1) return false;
    return entries[0].members.every(member => member === self[0].name);
  } catch (_) { return false; }
}
/** stat の持ち主・グループが、本人だけの主グループか（グループの書き込み権限を受け入れてよいか）。 */
function isPrivateGroup(stat, identity) {
  if (identity.platform !== 'linux' || identity.uid === undefined || stat.uid !== identity.uid || !Number.isInteger(stat.gid)) return false;
  if (identity.accountFiles) return evaluatePrivateGroup(identity.uid, stat.gid, { ...DEFAULT_ACCOUNT_FILES, ...identity.accountFiles });
  const now = Date.now();
  const key = `${identity.uid}:${stat.gid}`;
  if (accountCache && accountCache.key === key && now - accountCache.at < ACCOUNT_CACHE_MS) return accountCache.value;
  const value = evaluatePrivateGroup(identity.uid, stat.gid, DEFAULT_ACCOUNT_FILES);
  accountCache = { key, at: now, value };
  return value;
}

/**
 * ほかの利用者が書き込める権限があるか。ほかの利用者（others）の書き込み権限は常に書き込めるものとして扱う。
 * グループの書き込み権限は、上の条件（Linux・参照先が files と systemd だけ・本人だけの主グループ）をすべて確かめられたときだけ受け入れる。
 * @param {fs.Stats} stat
 */
function writableByOthers(stat, identity = currentIdentity()) {
  if ((stat.mode & 0o002) !== 0) return true;
  if ((stat.mode & 0o020) !== 0) return !isPrivateGroup(stat, identity);
  return false;
}

// ---- フォルダの確認。結果は 'trusted'（信頼できる）・'missing'（無い）・'unreadable'（調べられなかった）・'untrusted'（調べられたが、信頼できない）----
function lstatState(target) {
  try { return { stat: fs.lstatSync(target) }; } catch (error) { return { state: isAbsent(error) ? 'missing' : 'unreadable' }; }
}

/** directory 自身が、リンクではなく、本人所有で、ほかの利用者が書き込めないフォルダか（結果を 4 つに分ける）。 */
function directoryState(directory, identity = currentIdentity()) {
  const { stat, state } = lstatState(directory);
  if (state) return state;
  return stat.isDirectory() && !stat.isSymbolicLink() && !writableByOthers(stat, identity) && (identity.uid === undefined || stat.uid === identity.uid) ? 'trusted' : 'untrusted';
}

/** 起点より上の祖先が、本人か root の所有で、ほかの利用者が書き込めない（スティッキービット付きは可）フォルダか（結果を 4 つに分ける）。 */
function ancestorState(directory, identity = currentIdentity()) {
  const { stat, state } = lstatState(directory);
  if (state) return state;
  if (!stat.isDirectory() || stat.isSymbolicLink()) return 'untrusted';
  if (identity.uid !== undefined && stat.uid !== 0 && stat.uid !== identity.uid) return 'untrusted';
  return !writableByOthers(stat, identity) || (stat.mode & 0o1000) !== 0 ? 'trusted' : 'untrusted';
}

/** directory の親から最上位までの祖先をすべて確かめる（実体のパスを渡す）。信頼できる以外は、最初に見つけた結果を返す。 */
function ancestorsState(directory, identity = currentIdentity()) {
  if (identity.platform === 'win32') return 'trusted'; // 権限のモデルが異なる。従来どおり起点以下の確認だけに頼る。
  let parent = path.dirname(directory);
  for (let depth = 0; depth < 256; depth += 1) {
    const state = ancestorState(parent, identity);
    if (state !== 'trusted') return state;
    const next = path.dirname(parent);
    if (next === parent) return 'trusted';
    parent = next;
  }
  return 'untrusted';
}

/**
 * 起点のパスを、別名（シンボリックリンク）を 1 つずつたどりながら実体へ解決する。通り抜ける各フォルダは、起点より上の祖先と同じ条件で確かめる。
 * リンク自体は、本人か root の所有のものだけたどる（ほかの利用者が置いたリンクは通さない）。
 * @returns {{state: 'trusted'|'missing'|'unreadable'|'untrusted', path: string|null}}
 */
function resolveTrustedPathState(origin, identity = currentIdentity()) {
  const fail = state => ({ state, path: null });
  if (typeof origin !== 'string' || !path.isAbsolute(origin)) return fail('untrusted');
  if (identity.platform === 'win32') {
    try { return { state: 'trusted', path: fs.realpathSync(origin) }; } catch (error) { return fail(isAbsent(error) ? 'missing' : 'unreadable'); } // 権限のモデルが異なる。従来どおり。
  }
  const root = path.parse(origin).root;
  let pending = origin.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  let links = 0;
  while (pending.length) {
    const part = pending.shift();
    if (part === '.') continue;
    if (part === '..') { current = path.dirname(current); continue; } // current は実体のパスなので、親へ戻るだけでよい。
    const through = ancestorState(current, identity); // この先へ通り抜けるフォルダ
    if (through !== 'trusted') return fail(through);
    const next = path.join(current, part);
    const { stat, state } = lstatState(next);
    if (state) return fail(state);
    if (stat.isSymbolicLink()) {
      links += 1;
      if (links > MAX_LINK_DEPTH || (identity.uid !== undefined && stat.uid !== 0 && stat.uid !== identity.uid)) return fail('untrusted');
      let target;
      try { target = fs.readlinkSync(next); } catch (error) { return fail(isAbsent(error) ? 'missing' : 'unreadable'); }
      if (path.isAbsolute(target)) current = path.parse(target).root;
      pending = target.slice(path.isAbsolute(target) ? path.parse(target).root.length : 0).split(path.sep).filter(Boolean).concat(pending);
      continue;
    }
    current = next;
  }
  return { state: 'trusted', path: current };
}

/**
 * 起点（origin。起点を指す別名は、途中の各フォルダを確かめたうえで実体へ解決する）から segments を順にたどり、途中の各フォルダを確かめる。
 * 結果は、起点・途中・末端のどのフォルダでも、無い（missing）・調べられなかった（unreadable）・信頼できない（untrusted）を区別して返す。
 * @param {string} origin 信頼する起点のフォルダ
 * @param {string[]} segments 起点の下のフォルダ名（1 階層ずつ）
 * @returns {{state: 'trusted'|'missing'|'unreadable'|'untrusted', path: string|null}} trusted のとき path は確かめた実体のフォルダのパス
 */
function trustedDirectoryState(origin, segments = [], identity = currentIdentity()) {
  const resolved = resolveTrustedPathState(origin, identity);
  if (resolved.state !== 'trusted') return resolved;
  let current = resolved.path;
  let state = directoryState(current, identity);
  if (state === 'trusted') state = ancestorsState(current, identity);
  if (state !== 'trusted') return { state, path: null };
  for (const name of segments) {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) return { state: 'untrusted', path: null };
    current = path.join(current, name);
    state = directoryState(current, identity);
    if (state !== 'trusted') return { state, path: null };
  }
  return { state: 'trusted', path: current };
}

// 真偽値を使う呼び出しは、結果（4 つの状態）から変換する。
const isTrustedDirectory = (directory, identity = currentIdentity()) => directoryState(directory, identity) === 'trusted';
const isTrustedAncestor = (directory, identity = currentIdentity()) => ancestorState(directory, identity) === 'trusted';
const hasTrustedAncestors = (directory, identity = currentIdentity()) => ancestorsState(directory, identity) === 'trusted';
const resolveTrustedPath = (origin, identity = currentIdentity()) => resolveTrustedPathState(origin, identity).path;
const trustedDirectory = (origin, segments = [], identity = currentIdentity()) => trustedDirectoryState(origin, segments, identity).path;

/** trustedDirectory の下の fileName のパス（ファイル自身の確認は、開く側が行う）。 */
function trustedFilePath(origin, segments, fileName) {
  const directory = trustedDirectory(origin, segments);
  if (!directory || typeof fileName !== 'string' || !fileName || fileName.includes('/') || fileName.includes('\0')) return null;
  return path.join(directory, fileName);
}

module.exports = { isTrustedDirectory, isTrustedAncestor, hasTrustedAncestors, resolveTrustedPath, writableByOthers, trustedDirectory, trustedDirectoryState, trustedFilePath, isPrivateGroup, overrideIdentityForTest };
