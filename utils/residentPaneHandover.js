'use strict';

/**
 * 常駐でなくなったペインを、利用者が開いて閉じられる通常のペインとして画面へ渡す。
 * 画面が通常のペインとして登録したと応答する（acknowledge）まで残し、呼ぶたび（settle）に渡し直す。
 * ペインの一覧（ptys）から外れた保持役のペインは、問い合わせが通ってから同じペインを登録し直す。
 * 終了を確かめていない配下がある控えは、画面の応答のあとも残し、ペインが消えたら配下の終了を確かめる。
 *
 * @param {object} deps getPty(id)・ledger（residentPaneStop）・reattach(id, pane)・announce(ids, cause)・
 *   notifyUnconfirmed(count)（終了を確認できないペインの数が変わったとき）・stopChildren(id)（ledger.stop に渡す配下の終了）・
 *   listed(entry)（引き渡し待ちのペインが一覧にあれば番号、無ければ null）・locate(entry)（一覧に無いペインを探す。
 *   見つかれば { termId }、無いと確かめれば null、確かめられなければ例外）。
 */
function createResidentPaneHandover({ getPty, ledger, reattach, announce, notifyUnconfirmed, stopChildren = () => undefined, listed = () => null, locate = async () => null }) {
  const pending = new Map(); // id → { pane, cause, unconfirmed, delivered, token（引き渡し待ちのもの） }
  let running = null;
  let reported = 0;
  const report = () => {
    const count = [...pending.values()].filter(item => item.unconfirmed).length;
    if (count === reported) return;
    reported = count;
    notifyUnconfirmed(count);
  };
  // 画面が受け取ったか、ペインが無いと確かめたときに呼ぶ。引き渡し待ちの記録は、ここでだけ消す。
  const resolve = item => { if (item.token) ledger.resolveDeferred(item.token); };
  const drop = (id, item) => {
    if (pending.get(id) !== item) return;
    pending.delete(id);
    ledger.untrack(id, item.pane);
  };
  // 定義を削除した時点で一覧に無かったペイン。見つかれば引き渡し、引き渡しを終えるか、無いと確かめるまで記録を残す。
  async function findDeferred() {
    for (const entry of ledger.deferred()) {
      if ([...pending.values()].some(item => item.token === entry.token)) continue;
      try {
        const id = listed(entry) || (await locate(entry))?.termId;
        if (!id) { ledger.resolveDeferred(entry.token); continue; }
        const item = pending.get(String(id));
        if (item) item.token = entry.token;
        else pending.set(String(id), { pane: ledger.get(id), cause: undefined, unconfirmed: false, delivered: false, token: entry.token });
      } catch (error) {
        if (ledger.signal.aborted) return;
      }
    }
  }
  async function attempt() {
    if (ledger.deferred().length) await findDeferred();
    const ready = new Map(); // cause → ids
    for (const [id, item] of [...pending]) {
      try {
        if (!getPty(id)) {
          // 消えたと確かめたペインは、渡すものが無い。控えている配下があれば、終了を確かめてから外す。
          if (!item.pane || !await item.pane.holder.hasPane(item.pane, { signal: ledger.signal })) {
            if (ledger.hasChildren(id)) await ledger.stop(id, stopChildren(id));
            if (item.pane) resolve(item); // 控えの無いペインは不在を確かめていないため、記録を残して探し直す。
            drop(id, item);
            continue;
          }
          await reattach(id, item.pane);
          item.delivered = false;
        }
        if (item.delivered) continue;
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
      for (const id of ids.map(String)) pending.set(id, { pane: ledger.get(id), cause, unconfirmed: false, delivered: false, token: pending.get(id)?.token });
      return running ? running.then(settle) : settle();
    },
    /** 画面が通常のペインとして登録した。 */
    acknowledge(id) {
      const item = pending.get(String(id));
      if (!item) return;
      resolve(item);
      item.token = undefined;
      if (ledger.hasChildren(id)) item.delivered = true;
      else drop(String(id), item);
    },
    has: id => pending.has(String(id)),
    /** 画面へ知らせた、終了を確認できないペインの数。 */
    unconfirmed: () => reported,
  };
}
module.exports = { createResidentPaneHandover };
