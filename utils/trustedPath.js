'use strict';
// 会話の記録・statusline のファイルを読み書きする前の、置き場のフォルダの確認。標準モジュールだけに頼る（statusline の単独起動からも使うため）。
// 前提: 信頼する起点から対象までの各フォルダが、本人の所有で、ほかの利用者が書き込めない実体（リンクではない）であること。
// 起点より上の祖先も、所有者が本人か root で、ほかの利用者が書き込めない（スティッキービット付きの共有フォルダは可）こと。
// 確かめたら、以後の読み書きは確かめた実体のパスを基準にする。同じ利用者の別プロセスによる差し替え・OS 固有の ACL までは防がない。
const fs = require('node:fs');
const path = require('node:path');

/** directory 自身が、リンクではなく、本人所有で、ほかの利用者が書き込めないフォルダか。 */
function isTrustedDirectory(directory) {
  try {
    const stat = fs.lstatSync(directory);
    return stat.isDirectory() && !stat.isSymbolicLink() && !(stat.mode & 0o022) && (!process.getuid || stat.uid === process.getuid());
  } catch (_) { return false; }
}

/** 起点より上の祖先が、本人か root の所有で、ほかの利用者が書き込めない（スティッキービット付きは可）フォルダか。 */
function isTrustedAncestor(directory) {
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (process.getuid && stat.uid !== 0 && stat.uid !== process.getuid()) return false;
    return !(stat.mode & 0o022) || (stat.mode & 0o1000) !== 0;
  } catch (_) { return false; }
}

/** directory の親から最上位までの祖先をすべて確かめる（実体のパスを渡す）。 */
function hasTrustedAncestors(directory) {
  if (process.platform === 'win32') return true; // 権限のモデルが異なる。従来どおり起点以下の確認だけに頼る。
  let parent = path.dirname(directory);
  for (let depth = 0; depth < 256; depth += 1) {
    if (!isTrustedAncestor(parent)) return false;
    const next = path.dirname(parent);
    if (next === parent) return true;
    parent = next;
  }
  return false;
}

/**
 * 起点（origin。起点自体のリンクは認め、実体を基準にする）から segments を順にたどり、途中の各フォルダを確かめる。
 * @param {string} origin 信頼する起点のフォルダ
 * @param {string[]} segments 起点の下のフォルダ名（1 階層ずつ）
 * @returns {string|null} 確かめた実体のフォルダのパス。外れていれば null
 */
function trustedDirectory(origin, segments = []) {
  let current;
  try { current = fs.realpathSync(origin); } catch (_) { return null; }
  if (!isTrustedDirectory(current) || !hasTrustedAncestors(current)) return null;
  for (const name of segments) {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
    current = path.join(current, name);
    if (!isTrustedDirectory(current)) return null;
  }
  return current;
}

/** trustedDirectory の下の fileName のパス（ファイル自身の確認は、開く側が行う）。 */
function trustedFilePath(origin, segments, fileName) {
  const directory = trustedDirectory(origin, segments);
  if (!directory || typeof fileName !== 'string' || !fileName || fileName.includes('/') || fileName.includes('\0')) return null;
  return path.join(directory, fileName);
}

module.exports = { isTrustedDirectory, hasTrustedAncestors, trustedDirectory, trustedFilePath };
