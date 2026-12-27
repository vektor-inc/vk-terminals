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
  const pending = new Map(); // 見送り中の常駐・スレッドと、最後に書いた理由。
  const keyOf = (kind, resident, thread) => `${kind}\n${resident}\n${thread || ''}`;
  const append = (kind, resident, thread, outcome, reason, detail) => {
    try {
      return write({ time: new Date(now()).toISOString(), kind, resident: identifier(resident), thread: identifier(thread), outcome, reason: code(reason), detail: code(detail) });
    } catch (error) { console.warn('resident delivery log failed:', error.message); return false; } // 記録の失敗で配達を止めない。
  };
  // 届けないと決まった・確かめられない（このあと自動では送らない）。
  const finish = outcome => (kind, resident, thread, reason, detail) => {
    pending.delete(keyOf(kind, resident, thread));
    append(kind, resident, thread, outcome, reason, detail);
  };
  return {
    deferred(kind, resident, thread, reason, detail) {
      const key = keyOf(kind, resident, thread);
      const signature = `${reason}\n${detail || ''}`;
      if (pending.get(key) === signature) return;
      // 書けたときだけ覚える。書けなかった理由は、次の確認で書き直す。
      if (append(kind, resident, thread, 'deferred', reason, detail)) pending.set(key, signature);
    },
    unconfirmed: finish('unconfirmed'),
    dropped: finish('dropped'),
    // 見送りを記録していたものが解消したときだけ書く。
    resolved(kind, resident, thread) {
      const key = keyOf(kind, resident, thread);
      if (!pending.has(key)) return;
      if (append(kind, resident, thread, 'resolved')) pending.delete(key);
      else pending.set(key, null); // 解消は次の機会に書き直す。その前に見送りが再び起きたら、理由も書く。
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
