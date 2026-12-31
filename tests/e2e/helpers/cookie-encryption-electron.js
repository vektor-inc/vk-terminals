'use strict';

// Cookie の暗号化を有効にした Electron の複製を、一時フォルダに作る（issue #847）。
// 暗号化するかはバイナリの設定（fuse）で決まるため、配布元の Electron では暗号化を確かめられない。
// 複製を書き換えるだけで、node_modules の Electron は変えない。複製は macOS でだけ作れる。

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Electron の fuse の位置を示す目印（https://www.electronjs.org/docs/latest/tutorial/fuses）。
// 目印の後ろは、版（1 バイト）、個数（1 バイト）、fuse の値の並び。
const SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
const COOKIE_ENCRYPTION_INDEX = 1;

/**
 * @param {string} directory 複製を置く一時フォルダ
 * @returns {string} 複製した Electron の実行ファイルのパス
 */
function createCookieEncryptionElectron(directory) {
  const executable = require('electron');
  const source = path.resolve(executable, '..', '..', '..');
  const copy = path.join(directory, 'Electron.app');
  execFileSync('cp', ['-R', source, copy]);
  const framework = path.join(copy, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework');
  const binary = fs.readFileSync(framework);
  let found = 0;
  for (let at = binary.indexOf(SENTINEL); at !== -1; at = binary.indexOf(SENTINEL, at + SENTINEL.length)) {
    binary[at + SENTINEL.length + 2 + COOKIE_ENCRYPTION_INDEX] = '1'.charCodeAt(0);
    found++;
  }
  if (!found) throw new Error('Electron fuse was not found');
  fs.writeFileSync(framework, binary);
  // 書き換えると署名が合わなくなるため、手元だけで使う署名を付け直す。
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', copy], { stdio: 'ignore' });
  return path.join(copy, 'Contents', 'MacOS', path.basename(executable));
}

module.exports = { createCookieEncryptionElectron };
