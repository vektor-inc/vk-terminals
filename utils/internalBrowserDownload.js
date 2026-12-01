'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runFile = promisify(execFile);

// DownloadItem.getFilename() はサーバー由来なので、保存先のディレクトリ成分を捨てる。
function safeFilename(filename) {
  const name = String(filename || '').split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return name && name !== '.' && name !== '..' ? name : 'download';
}

// Electron の setSavePath は既存ファイルを上書きするため、先に排他的に名前を確保する。
function reserveDownloadPath(directory, filename, fileSystem = fs) {
  const safe = safeFilename(filename);
  const extension = path.extname(safe);
  const stem = safe.slice(0, safe.length - extension.length);
  for (let number = 0; number < 10000; number++) {
    const name = number ? `${stem} (${number})${extension}` : safe;
    const target = path.join(directory, name);
    try {
      fileSystem.closeSync(fileSystem.openSync(target, 'wx', 0o600));
      return target;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('No available download filename');
}

// macOS/Electron が既に付けた quarantine は保持し、存在しない場合だけ補う。
async function ensureQuarantine(filePath, run = runFile) {
  if (process.platform !== 'darwin') return;
  try {
    await run('/usr/bin/xattr', ['-p', 'com.apple.quarantine', filePath]);
    return;
  } catch (error) {
    // 属性が無い以外の失敗も書き込みを試し、最終的な失敗は呼び出し側に返す。
  }
  const value = `0083;${Math.floor(Date.now() / 1000).toString(16)};vk-terminals;`;
  await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, filePath]);
  await run('/usr/bin/xattr', ['-p', 'com.apple.quarantine', filePath]);
}

module.exports = { safeFilename, reserveDownloadPath, ensureQuarantine };
