'use strict';
// 常駐へ文を送ったあと、その応答が終わるまでを覚える（#827）。起動し直しは、覚えている間は始めない。
// 送った直後は入力欄が空になり、出力が無いまま前の画面が残ることがあるため、画面だけでは応答の完了を判断しない。
// 完了を観測できないまま待つ上限。直近の送信からの時間と、完了を確かめないまま送信が続いた場合の、最初の送信からの時間。
// 短くすると、会話の記録を読めない CLI の応答を途中で終了させる。無くすと、起動し直しが始まらなくなる。
const TURN_LIMIT_MS = 10 * 60_000;
const TURN_TOTAL_LIMIT_MS = 60 * 60_000;

/**
 * @param {object} context
 * @param {(record: object, text: string) => ((record: object) => boolean)|null} context.observe Enter を書いたときに呼び、応答の完了を確かめる関数を返す。観測できなければ null。
 * @param {() => number} context.now
 */
function createPendingTurns({ observe = () => null, now = Date.now } = {}) {
  // 応答を待っているか。起動（持ち主のトークン）が変わった・上限を超えた・完了を確かめたら、忘れて false。
  function pending(entry) {
    const turn = entry.pendingTurn;
    if (!turn) return false;
    let done = turn.token !== entry.token || now() - turn.at >= TURN_LIMIT_MS || now() - turn.since >= TURN_TOTAL_LIMIT_MS;
    if (!done && turn.completed) {
      try { done = turn.completed(entry.record) === true; } catch (error) { console.warn('Resident turn observation:', error.message); }
    }
    if (done) entry.pendingTurn = null;
    return !done;
  }
  return {
    pending,
    /**
     * 文を書く前に呼ぶ。返した関数を、Enter を書いたときに呼ぶ（呼ばなければ、何も覚えない）。
     * @returns {() => void}
     */
    prepare(entry, text) {
      return () => {
        let completed = null;
        try { completed = observe(entry.record, text); } catch (error) { console.warn('Resident turn observation:', error.message); }
        const since = pending(entry) ? entry.pendingTurn.since : now();
        entry.pendingTurn = { token: entry.token, at: now(), since, completed };
      };
    },
  };
}

module.exports = { createPendingTurns, TURN_LIMIT_MS, TURN_TOTAL_LIMIT_MS };
