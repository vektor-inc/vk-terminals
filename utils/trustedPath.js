'use strict';
// 会話の記録・statusline のファイルを読み書きする前の、置き場のフォルダの確認。標準モジュールだけに頼る（statusline の単独起動からも使うため）。
// 前提: 信頼する起点から対象までの各フォルダが、本人の所有で、ほかの利用者が書き込めない実体（リンクではない）であること。
// 確かめたら、以後の読み書きは確かめた実体のパスを基準にする。同じ利用者の別プロセスによる差し替えまでは防がない。
const fs = require('node:fs');
const path = require('node:path');

/** directory 自身が、リンクではなく、本人所有で、ほかの利用者が書き込めないフォルダか。 */
function isTrustedDirectory(directory) {
  try {
    const stat = fs.lstatSync(directory);
    return stat.isDirectory() && !stat.isSymbolicLink() && !(stat.mode & 0o022) && (!process.getuid || stat.uid === process.getuid());
  } catch (_) { return false; }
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
  if (!isTrustedDirectory(current)) return null;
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

module.exports = { isTrustedDirectory, trustedDirectory, trustedFilePath };
