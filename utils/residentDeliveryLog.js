'use strict';
// 常駐エージェントへの相談ルームの配達と、常駐の起動し直しを見送った理由の記録（#827）。
// 残すのは、時刻・常駐の定義 ID・スレッド ID・結果と理由のコードだけ。発言の本文・スレッド名・ファイルのパス・合言葉・トークンは受け取らない。
// 確認は 2 秒おきのため、同じ常駐・同じスレッドでは、理由が変わったときと解消したときだけ書く。
const path = require('node:path');
const { createJsonlLog } = require('./jsonlLog');

const FILE_NAME = 'resident-delivery-log.jsonl';
// 理由はコードの形のものだけを残す（文章が混ざらないようにする）。
const code = value => (typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : undefined);
const identifier = value => (typeof value === 'string' && value ? value.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 100) : undefined);

/**
 * @returns {{deferred: Function, unconfirmed: Function, dropped: Function, resolved: Function, forget: Function}}
 *   kind は 'delivery'（相談ルームの配達）か 'restart'（定義・制限の版を反映する起動し直し。thread は無し）。
 */
function createResidentDeliveryLog(dataDir, { maxBytes, fsImpl, now = Date.now } = {}) {
  const write = createJsonlLog(path.join(dataDir, FILE_NAME), { maxBytes, fsImpl, label: 'resident delivery' });
  const pending = new Map(); // 見送り中の常駐・スレッドごとの、最後に観測した理由と停止回数、見送りを一度でも書けたか。
  const keyOf = (kind, resident, thread) => `${kind}\n${resident}\n${thread || ''}`;
  const entryOf = (kind, resident, thread, outcome, reason, detail) => ({ time: new Date(now()).toISOString(), kind, resident: identifier(resident), thread: identifier(thread), outcome, reason: code(reason), detail: code(detail) });
  const append = entry => {
    try { return write(entry); }
    catch (error) { console.warn('resident delivery log failed:', error.message); return false; } // 記録の失敗で配達を止めない。
  };
  // 届けないと決まった・確かめられない（このあと自動では送らない）。
  // before は、停止の前に受け付けた項目だけを取り下げたときの停止回数の境界。その回数以降に観測した見送りは残す。
  const finish = outcome => (kind, resident, thread, reason, detail, before) => {
    const key = keyOf(kind, resident, thread);
    if (before === undefined || !(pending.get(key)?.stops >= before)) pending.delete(key);
    append(entryOf(kind, resident, thread, outcome, reason, detail));
  };
  return {
    deferred(kind, resident, thread, reason, detail, stops) {
      const key = keyOf(kind, resident, thread);
      const signature = `${reason}\n${detail || ''}`;
      const known = pending.get(key);
      if (known?.signature === signature) { known.stops = stops; return; }
      // 追記の成否にかかわらず理由を覚える（書けない間、同じ理由を周期ごとに書き直さない）。
      const written = append(entryOf(kind, resident, thread, 'deferred', reason, detail));
      pending.set(key, { signature, stops, written: written || known?.written === true });
    },
    unconfirmed: finish('unconfirmed'),
    dropped: finish('dropped'),
    // 見送りを記録していたものが解消したときだけ書く。
    resolved(kind, resident, thread) {
      const key = keyOf(kind, resident, thread);
      const written = pending.get(key)?.written;
      pending.delete(key);
      if (written) append(entryOf(kind, resident, thread, 'resolved'));
    },
    // 削除したスレッドの見送りの状態を捨てる。
    forget(thread) {
      for (const key of pending.keys()) if (key.split('\n')[2] === thread) pending.delete(key);
    },
  };
}
// 記録を使わない構成（テストなど）の既定。
const NO_DELIVERY_LOG = Object.freeze({ deferred() {}, unconfirmed() {}, dropped() {}, resolved() {}, forget() {} });

module.exports = { createResidentDeliveryLog, NO_DELIVERY_LOG, FILE_NAME };
