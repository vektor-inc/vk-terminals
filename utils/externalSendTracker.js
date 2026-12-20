'use strict';
// ペインへの文の送信（POST /api/send など、利用者の入力ではなく外部から来る送信）が進行中かを覚える（#732）。
// 常駐エージェントの送信（paneSend）が、本体の別の経路で送っている最中のペインへ、重ねて送らないために使う。
// 送信の開始から終了（本文と Enter を書き終えるまで）と、終了のあとの短い余韻（画面にまだ映っていない間）は「送信中」とみなす。
function createExternalSendTracker({ now = Date.now, graceMs = 1500 } = {}) {
  const active = new Map(); // ペイン番号 → 進行中の数
  const graceUntil = new Map(); // ペイン番号 → 余韻の終わりの時刻
  return {
    /** 送信の開始を記録し、終了を知らせる関数を返す（終了は 1 回だけ有効）。 */
    begin(termId) {
      const id = String(termId);
      active.set(id, (active.get(id) || 0) + 1);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        const left = (active.get(id) || 1) - 1;
        if (left > 0) active.set(id, left); else active.delete(id);
        graceUntil.set(id, now() + graceMs);
      };
    },
    isActive(termId) {
      const id = String(termId);
      if (active.has(id)) return true;
      const until = graceUntil.get(id);
      if (until === undefined) return false;
      if (now() < until) return true;
      graceUntil.delete(id);
      return false;
    },
  };
}
module.exports = { createExternalSendTracker };
