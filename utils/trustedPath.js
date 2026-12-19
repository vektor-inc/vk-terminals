'use strict';
// 会話の記録・statusline のファイルを読み書きする前の、置き場のフォルダの確認。標準モジュールだけに頼る（statusline の単独起動からも使うため）。
// 前提: 信頼する起点から対象までの各フォルダが、本人の所有で、ほかの利用者が書き込めない実体（リンクではない）であること。
// 起点を指す別名（シンボリックリンク）の経路も、たどる各フォルダを同じ条件で確かめてから解決する。リンク自体は、本人か root の所有であること（OS 標準の別名は root 所有）。
// 起点より上の祖先も、所有者が本人か root で、ほかの利用者が書き込めない（スティッキービット付きの共有フォルダは可）こと。
// グループに書き込み権限があるものは、Linux で本人専用のグループと確かめられたときだけ受け入れる（確かめ方は isPrivateGroup）。確かめられない・macOS などは拒否する。
// 確かめたら、以後の読み書きは確かめた実体のパスを基準にする。同じ利用者の別プロセスによる差し替え・OS 固有の ACL までは防がない。
const fs = require('node:fs');
const path = require('node:path');

const MAX_LINK_DEPTH = 40;

/**
 * 実行している利用者の識別。テストで差し替えられるよう、引数で受ける。
 * @returns {{platform: string, uid: number|undefined, gid: number|undefined}}
 */
function currentIdentity() {
  return { platform: process.platform, uid: process.getuid ? process.getuid() : undefined, gid: process.getgid ? process.getgid() : undefined };
}

/** アカウント情報のファイルを読む（読めなければ null）。ディレクトリサービス（NSS）だけにある利用者は、ここでは読めない。 */
function readAccountFile(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
}

/**
 * gid が、本人だけのグループか。/etc/group に gid の行があり、メンバー欄が空か本人だけで、/etc/passwd に同じ主グループのほかの利用者が居ないとき true。
 * 行が無い・ファイルを読めない（NSS など）ときは false（確かめられないため拒否する）。Linux だけで呼ぶ。
 * @param {{uid: number|undefined, gid: number|undefined, readAccountFile?: (file: string) => string|null}} identity
 */
function isPrivateGroup(identity) {
  if (identity.uid === undefined || identity.gid === undefined) return false;
  const read = identity.readAccountFile || readAccountFile;
  const groups = read('/etc/group');
  const passwd = read('/etc/passwd');
  if (typeof groups !== 'string' || typeof passwd !== 'string') return false;
  const users = passwd.split('\n').map(line => line.split(':')).filter(fields => fields.length >= 4 && !fields[0].startsWith('#'));
  const self = users.find(fields => Number(fields[2]) === identity.uid);
  if (!self) return false;
  const rows = groups.split('\n').map(line => line.split(':')).filter(fields => fields.length >= 4 && Number(fields[2]) === identity.gid);
  if (rows.length !== 1) return false;
  const members = rows[0][3].split(',').map(name => name.trim()).filter(Boolean);
  if (members.some(name => name !== self[0])) return false;
  return !users.some(fields => Number(fields[3]) === identity.gid && Number(fields[2]) !== identity.uid);
}

/**
 * ほかの利用者が書き込める権限があるか。ほかの利用者（others）の書き込みは常に不可。グループの書き込みは、Linux で、そのグループが
 * 本人の主グループであり、本人だけのグループと確かめられたとき（isPrivateGroup）だけ許す。UID と GID の値が同じというだけでは決めない。
 * @param {fs.Stats} stat
 * @param {{platform: string, uid: number|undefined, gid: number|undefined, readAccountFile?: Function}} [identity]
 */
function writableByOthers(stat, identity = currentIdentity()) {
  if (stat.mode & 0o002) return true;
  if (!(stat.mode & 0o020)) return false;
  const privateGroup = identity.platform === 'linux' && identity.gid !== undefined && stat.gid === identity.gid && isPrivateGroup(identity);
  return !privateGroup;
}

/** directory 自身が、リンクではなく、本人所有で、ほかの利用者が書き込めないフォルダか。 */
function isTrustedDirectory(directory, identity = currentIdentity()) {
  try {
    const stat = fs.lstatSync(directory);
    return stat.isDirectory() && !stat.isSymbolicLink() && !writableByOthers(stat, identity) && (identity.uid === undefined || stat.uid === identity.uid);
  } catch (_) { return false; }
}

/** 起点より上の祖先が、本人か root の所有で、ほかの利用者が書き込めない（スティッキービット付きは可）フォルダか。 */
function isTrustedAncestor(directory, identity = currentIdentity()) {
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (identity.uid !== undefined && stat.uid !== 0 && stat.uid !== identity.uid) return false;
    return !writableByOthers(stat, identity) || (stat.mode & 0o1000) !== 0;
  } catch (_) { return false; }
}

/** directory の親から最上位までの祖先をすべて確かめる（実体のパスを渡す）。 */
function hasTrustedAncestors(directory, identity = currentIdentity()) {
  if (identity.platform === 'win32') return true; // 権限のモデルが異なる。従来どおり起点以下の確認だけに頼る。
  let parent = path.dirname(directory);
  for (let depth = 0; depth < 256; depth += 1) {
    if (!isTrustedAncestor(parent, identity)) return false;
    const next = path.dirname(parent);
    if (next === parent) return true;
    parent = next;
  }
  return false;
}

/**
 * 起点のパスを、別名（シンボリックリンク）を 1 つずつたどりながら実体へ解決する。通り抜ける各フォルダは、起点より上の祖先と同じ条件で確かめる。
 * リンク自体は、本人か root の所有のものだけたどる（ほかの利用者が置いたリンクは通さない）。
 * @returns {string|null} 実体のパス。確かめられなければ null
 */
function resolveTrustedPath(origin, identity = currentIdentity()) {
  if (typeof origin !== 'string' || !path.isAbsolute(origin)) return null;
  if (identity.platform === 'win32') { try { return fs.realpathSync(origin); } catch (_) { return null; } } // 権限のモデルが異なる。従来どおり。
  const root = path.parse(origin).root;
  let pending = origin.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  let links = 0;
  while (pending.length) {
    const part = pending.shift();
    if (part === '.') continue;
    if (part === '..') { current = path.dirname(current); continue; } // current は実体のパスなので、親へ戻るだけでよい。
    if (!isTrustedAncestor(current, identity)) return null; // この先へ通り抜けるフォルダ
    const next = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(next); } catch (_) { return null; }
    if (stat.isSymbolicLink()) {
      links += 1;
      if (links > MAX_LINK_DEPTH || (identity.uid !== undefined && stat.uid !== 0 && stat.uid !== identity.uid)) return null;
      let target;
      try { target = fs.readlinkSync(next); } catch (_) { return null; }
      if (path.isAbsolute(target)) current = path.parse(target).root;
      pending = target.slice(path.isAbsolute(target) ? path.parse(target).root.length : 0).split(path.sep).filter(Boolean).concat(pending);
      continue;
    }
    current = next;
  }
  return current;
}

/**
 * 起点（origin。起点を指す別名は、途中の各フォルダを確かめたうえで実体へ解決する）から segments を順にたどり、途中の各フォルダを確かめる。
 * @param {string} origin 信頼する起点のフォルダ
 * @param {string[]} segments 起点の下のフォルダ名（1 階層ずつ）
 * @returns {string|null} 確かめた実体のフォルダのパス。外れていれば null
 */
function trustedDirectory(origin, segments = [], identity = currentIdentity()) {
  let current = resolveTrustedPath(origin, identity);
  if (!current || !isTrustedDirectory(current, identity) || !hasTrustedAncestors(current, identity)) return null;
  for (const name of segments) {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
    current = path.join(current, name);
    if (!isTrustedDirectory(current, identity)) return null;
  }
  return current;
}

/** trustedDirectory の下の fileName のパス（ファイル自身の確認は、開く側が行う）。 */
function trustedFilePath(origin, segments, fileName) {
  const directory = trustedDirectory(origin, segments);
  if (!directory || typeof fileName !== 'string' || !fileName || fileName.includes('/') || fileName.includes('\0')) return null;
  return path.join(directory, fileName);
}

module.exports = { isPrivateGroup, isTrustedDirectory, isTrustedAncestor, hasTrustedAncestors, resolveTrustedPath, writableByOthers, trustedDirectory, trustedFilePath };
