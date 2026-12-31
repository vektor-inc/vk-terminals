'use strict';
// e2e 用の起動ファイル（issue #847）。保存済み Cookie の保存し直しの指定を付けて、組み込み用の入口から起動する。
//
// 環境変数:
//   VK_TEST_USER_DATA  保存領域にする一時フォルダ（絶対パス）。利用者の保存領域に触れないよう、無ければ起動しない。
//   VK_TEST_RESAVE     '1' なら internalBrowserCookieEncryption: true を渡す。
// 保存し直しの終了を spec が待てるように、警告は保存領域の warnings.log にも書く。

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const userData = process.env.VK_TEST_USER_DATA;
if (!userData || !path.isAbsolute(userData)) throw new Error('VK_TEST_USER_DATA is required');
app.setPath('userData', userData);
// 利用者のキーチェーンに触れない。
app.commandLine.appendSwitch('use-mock-keychain');
const warn = console.warn;
console.warn = (...args) => {
  fs.appendFileSync(path.join(userData, 'warnings.log'), `${args.join(' ')}\n`);
  warn(...args);
};

const repoRoot = path.resolve(__dirname, '..', '..');
require(path.join(repoRoot, 'embedded')).start({
  appTitle: 'VK Orchestrator',
  resourceRoot: repoRoot,
  selfUpdate: false,
  // 保存し直しは二重起動を止める指定が必要。ロックは保存領域（一時フォルダ）ごと。
  singleInstance: true,
  internalBrowserCookieEncryption: process.env.VK_TEST_RESAVE === '1',
});
