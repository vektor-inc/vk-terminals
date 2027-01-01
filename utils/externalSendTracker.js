'use strict';
// ペインへの文の送信の宛先ごとの予約（#732）。次の 2 つの送信が、同じ入力欄へ同時に書き込まないように、双方向で排他する。
//   - 本体の別の経路（POST /api/send など、利用者の入力ではなく外部から来る送信）: begin / isActive
//   - paneSend（常駐エージェント・Codex タスクからの送信。本文の貼り付けから到達確認まで）: holdForPaneSend
// どちらかが進行中の宛先へは、もう片方は何も書き込まずに断る（待たせない）。
// 外部の送信は、終了のあとの短い余韻（画面にまだ映っていない間）も「送信中」とみなす。paneSend の予約には余韻を付けない。
function createExternalSendTracker({ now = Date.now, graceMs = 1500 } = {}) {
  const active = new Map(); // ペイン番号 → 進行中の外部の送信の数
  const graceUntil = new Map(); // ペイン番号 → 余韻の終わりの時刻
  const paneSends = new Set(); // paneSend が予約中のペイン番号
  const blocked = new Map(); // ペイン番号 → 起動を始めるために新しい送信を断っている数（issue #843）
  const doneWaiters = new Map(); // ペイン番号 → 進行中の送信が終わるのを待つ関数
  const notifyDone = id => {
    if (active.has(id) || paneSends.has(id)) return;
    for (const resolve of doneWaiters.get(id) || []) resolve();
    doneWaiters.delete(id);
  };
  const isActive = termId => {
    const id = String(termId);
    if (active.has(id)) return true;
    const until = graceUntil.get(id);
    if (until === undefined) return false;
    if (now() < until) return true;
    graceUntil.delete(id);
    return false;
  };
  return {
    /** 外部の送信の開始を記録し、終了を知らせる関数を返す（終了は 1 回だけ有効）。paneSend が予約中の宛先には始められず、null を返す。 */
    begin(termId) {
      const id = String(termId);
      if (paneSends.has(id) || blocked.has(id)) return null;
      active.set(id, (active.get(id) || 0) + 1);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        const left = (active.get(id) || 1) - 1;
        if (left > 0) active.set(id, left); else active.delete(id);
        graceUntil.set(id, now() + graceMs);
        notifyDone(id);
      };
    },
    /** 起動を始める前に、新しい送信を断る。解除する関数を返す（解除は 1 回だけ有効）。 */
    block(termId) {
      const id = String(termId);
      blocked.set(id, (blocked.get(id) || 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (blocked.get(id) || 1) - 1;
        if (left > 0) blocked.set(id, left); else blocked.delete(id);
      };
    },
    isBlocked: termId => blocked.has(String(termId)),
    /** 本文を書いて Enter を待っている送信があれば、終わったら解決する Promise を返す。無ければ null。 */
    whenDone(termId) {
      const id = String(termId);
      if (!active.has(id) && !paneSends.has(id)) return null;
      return new Promise(resolve => doneWaiters.set(id, [...(doneWaiters.get(id) || []), resolve]));
    },
    isActive,
    /** paneSend の宛先を予約し、解除する関数を返す（解除は 1 回だけ有効）。外部の送信が進行中・余韻の間、または予約済みなら null。 */
    holdForPaneSend(termId) {
      const id = String(termId);
      if (paneSends.has(id) || blocked.has(id) || isActive(id)) return null;
      paneSends.add(id);
      let released = false;
      return () => { if (!released) { released = true; paneSends.delete(id); notifyDone(id); } };
    },
    isPaneSendActive: termId => paneSends.has(String(termId)),
  };
}
module.exports = { createExternalSendTracker };
