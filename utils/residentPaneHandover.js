'use strict';

/**
 * 常駐でなくなったペインを、利用者が開いて閉じられる通常のペインとして画面へ渡す。
 * 画面が通常のペインとして登録したと応答する（acknowledge）まで残し、呼ぶたび（settle）に渡し直す。
 * ペインの一覧（ptys）から外れた保持役のペインは、問い合わせが通ってから同じペインを登録し直す。
 *
 * @param {object} deps getPty(id)・ledger（residentPaneStop）・reattach(id, pane)・announce(ids, cause)・
 *   notifyUnconfirmed(count)（終了を確認できないペインの数が変わったとき）。
 */
function createResidentPaneHandover({ getPty, ledger, reattach, announce, notifyUnconfirmed }) {
  const pending = new Map(); // id → { pane, cause, unconfirmed }
  let running = null;
  let reported = 0;
  const report = () => {
    const count = [...pending.values()].filter(item => item.unconfirmed).length;
    if (count === reported) return;
    reported = count;
    notifyUnconfirmed(count);
  };
  const drop = (id, item) => {
    if (pending.get(id) !== item) return;
    pending.delete(id);
    ledger.untrack(id, item.pane);
  };
  async function attempt() {
    const ready = new Map(); // cause → ids
    for (const [id, item] of [...pending]) {
      try {
        if (!getPty(id)) {
          // 消えたと確かめたペインは、渡すものが無い。
          if (!item.pane || !await item.pane.holder.hasPane(item.pane, { signal: ledger.signal })) { drop(id, item); continue; }
          await reattach(id, item.pane);
        }
        item.unconfirmed = false;
        if (!ready.has(item.cause)) ready.set(item.cause, []);
        ready.get(item.cause).push(id);
      } catch (error) {
        if (ledger.signal.aborted) return; // アプリの終了。残りは次の起動の復元が扱う。
        if (!item.unconfirmed) console.warn('Resident pane handover:', error.message);
        item.unconfirmed = true;
      }
    }
    report(); // 結果の案内より先に、確認できない状態の案内を更新する。
    for (const [cause, ids] of ready) announce(ids, cause);
  }
  /** 渡し終えていないペインをやり直す。 */
  function settle() {
    if (!running) running = attempt().finally(() => { running = null; });
    return running;
  }
  return {
    settle,
    /** ids のペインを通常のペインとして渡す。cause は画面の案内の出し分けに使う。 */
    handOver(ids, cause) {
      if (!Array.isArray(ids) || !ids.length) return Promise.resolve();
      for (const id of ids.map(String)) pending.set(id, { pane: ledger.get(id), cause, unconfirmed: false });
      return running ? running.then(settle) : settle();
    },
    /** 画面が通常のペインとして登録した。 */
    acknowledge(id) {
      const item = pending.get(String(id));
      if (item) drop(String(id), item);
    },
  };
}
module.exports = { createResidentPaneHandover };
