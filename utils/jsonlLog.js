'use strict';
const fs = require('node:fs');
const path = require('node:path');

/**
 * 1 行 1 件の記録を、上限付きのファイルへ追記する関数を作る（pane send の記録と、常駐の配達の記録で共用）。
 * 本人だけが読める権限（0600）で作り、リンクは辿らず、通常ファイル以外には書かない。上限を超えるときは、今のファイルを .1 へ移す（1 世代だけ残す）。
 * 書き込みの失敗は警告にして、呼び出し元の処理は止めない。返す関数の戻り値は、追記できたか。
 */
function createJsonlLog(file, { maxBytes = 1024 * 1024, fsImpl = fs, label = 'jsonl' } = {}) {
  return record => {
    let fd;
    // リンクを辿らず、FIFO でも main プロセスを待たせない。
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
      | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const openRegular = () => {
      fd = fsImpl.openSync(file, flags, 0o600);
      const stat = fsImpl.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${label} log is not a regular file`);
      fsImpl.fchmodSync(fd, 0o600);
      return stat;
    };
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true });
      const line = JSON.stringify(record) + '\n';
      // サイズと権限は開いた通常ファイルで確認する。
      if (openRegular().size + Buffer.byteLength(line) > maxBytes) {
        fsImpl.renameSync(file, file + '.1');
        fsImpl.closeSync(fd);
        fd = undefined;
        openRegular();
      }
      fsImpl.writeSync(fd, line);
      return true;
    } catch (error) {
      console.warn(`${label} log failed:`, error.message);
      return false;
    } finally {
      // 閉じるときの失敗も、呼び出し元へ伝えない。
      try { if (fd !== undefined) fsImpl.closeSync(fd); } catch (error) { console.warn(`${label} log close failed:`, error.message); }
    }
  };
}
module.exports = { createJsonlLog };
