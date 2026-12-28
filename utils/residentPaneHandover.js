'use strict';

/**
 * 常駐でなくなったペインを、利用者が開いて閉じられる通常のペインとして画面へ渡す。
 * ペインの一覧（ptys）から外れた保持役のペインは、問い合わせが通ってから同じペインを登録し直す。
 *
 * @param {object} deps getPty(id)・ledger（residentPaneStop）・reattach(id, pane)・announce(ids, cause)・notifyUnconfirmed()。
 */
function createResidentPaneHandover({ getPty, ledger, reattach, announce, notifyUnconfirmed }) {
  const pending = new Map(); // id → { pane, cause, notified }
  let running = null;
  async function attempt() {
    for (const [id, item] of [...pending]) {
      try {
        if (await item.pane.holder.hasPane(item.pane, { signal: ledger.signal })) {
          await reattach(id, item.pane);
          announce([id], item.cause);
        }
        pending.delete(id);
        ledger.untrack(id, item.pane);
      } catch (error) {
        if (ledger.signal.aborted) break; // アプリの終了。残りは次の起動の復元が扱う。
        console.warn('Resident pane handover:', error.message);
        if (!item.notified) { item.notified = true; notifyUnconfirmed(); }
      }
    }
    return pending.size === 0;
  }
  /** 渡し終えていないペインをやり直す。残りが無ければ true。 */
  function settle() {
    if (!running) running = attempt().finally(() => { running = null; });
    return running;
  }
  return {
    settle,
    /** ids のペインを通常のペインとして渡す。cause は画面の案内の出し分けに使う。 */
    handOver(ids, cause) {
      if (!Array.isArray(ids) || !ids.length) return Promise.resolve(true);
      const ready = [];
      for (const id of ids.map(String)) {
        const pane = ledger.get(id);
        if (!getPty(id) && pane) { pending.set(id, { pane, cause, notified: false }); continue; }
        ledger.untrack(id, pane);
        ready.push(id);
      }
      if (ready.length) announce(ready, cause);
      return pending.size ? settle() : Promise.resolve(true);
    },
  };
}
module.exports = { createResidentPaneHandover };
