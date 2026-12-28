'use strict';
// 常駐へ最後に文を送って（Enter を書いて）から 10 分間は、自動の起動し直しを始めない（#827）。
// 送った直後は入力欄が空になり、出力が無いまま前の画面が残ることがあるため、画面だけでは応答の途中かを判断しない。
const TURN_LIMIT_MS = 10 * 60_000;

function createPendingTurns({ now = Date.now } = {}) {
  return {
    // 送信から 10 分たったか、起動（持ち主のトークン）が変わったら、忘れて false。
    pending(entry) {
      const turn = entry.pendingTurn;
      if (turn && (turn.token !== entry.token || now() - turn.at >= TURN_LIMIT_MS)) entry.pendingTurn = null;
      return !!entry.pendingTurn;
    },
    /** 文を書く前に呼ぶ。返した関数を、Enter を書いたときに呼ぶ（呼ばなければ、何も覚えない）。 */
    prepare: entry => () => { entry.pendingTurn = { token: entry.token, at: now() }; },
  };
}

module.exports = { createPendingTurns, TURN_LIMIT_MS };
