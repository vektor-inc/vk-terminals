'use strict';

/**
 * 非同期の状態ファイル書き込みを直列化する関数を返す。
 * @param {Function} write - 本文と完了コールバックを受け取る書き込み処理。
 * @returns {Function} 書き込む本文を受け取る関数。
 */
function createLatestStateWriter(write) {
  let writing = false;
  let pending = null;
  function drain() {
    if (writing || pending === null) return;
    const payload = pending;
    pending = null;
    writing = true;
    // 完了までは次を書かず、失敗した場合も最新の更新へ進む。
    write(payload, () => {
      writing = false;
      drain();
    });
  }
  return (payload) => {
    // 中間の更新は捨て、最後に受け取った内容だけを次に保存する。
    pending = payload;
    drain();
  };
}

module.exports = { createLatestStateWriter };
