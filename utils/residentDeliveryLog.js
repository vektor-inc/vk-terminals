'use strict';
// 常駐エージェントへの相談ルームの配達と、常駐の起動し直しを見送った理由の記録（#827）。
// 残すのは、時刻・常駐の定義 ID・スレッド ID・結果と理由のコードだけ。発言の本文・スレッド名・ファイルのパス・合言葉・トークンは受け取らない。
// 確認は 2 秒おきのため、同じ常駐・同じスレッドでは、理由が変わったときと解消したときだけ書く。
const path = require('node:path');
const { createJsonlLog } = require('./jsonlLog');

const FILE_NAME = 'resident-delivery-log.jsonl';
// 書けなかった記録を控える件数と、1 周期に書き直す件数の上限（同期の書き込みで本体を待たせない）。
const MAX_UNWRITTEN = 200;
const RETRY_PER_CYCLE = 20;
// 理由はコードの形のものだけを残す（文章が混ざらないようにする）。
const code = value => (typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : undefined);
const identifier = value => (typeof value === 'string' && value ? value.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 100) : undefined);

/**
 * @returns {{deferred: Function, unconfirmed: Function, dropped: Function, resolved: Function, forget: Function, retryUnwritten: Function}}
 *   kind は 'delivery'（相談ルームの配達）か 'restart'（定義・制限の版を反映する起動し直し。thread は無し）。
 */
function createResidentDeliveryLog(dataDir, { maxBytes, fsImpl, now = Date.now } = {}) {
  const write = createJsonlLog(path.join(dataDir, FILE_NAME), { maxBytes, fsImpl, label: 'resident delivery' });
  const pending = new Map(); // 見送り中の常駐・スレッドと、最後に書いた理由。
  const keyOf = (kind, resident, thread) => `${kind}\n${resident}\n${thread || ''}`;
  const unwritten = new Map(); // 書けなかった解消・取り下げ・未確認の記録。一度しか起きないため、控えて書き直す。
  const entryOf = (kind, resident, thread, outcome, reason, detail) => ({ time: new Date(now()).toISOString(), kind, resident: identifier(resident), thread: identifier(thread), outcome, reason: code(reason), detail: code(detail) });
  const append = entry => {
    try { return write(entry); }
    catch (error) { console.warn('resident delivery log failed:', error.message); return false; } // 記録の失敗で配達を止めない。
  };
  let discarded = 0; // 上限を超えて捨てた件数。書けるようになったときに、まとめて警告する。
  // 書けなければ控える。同じ常駐・スレッドの新しい記録が起きたら、古い控えは捨てる。上限を超えたら、古いものから捨てる。
  const once = (key, entry) => {
    const written = append(entry);
    unwritten.delete(key);
    if (written) return true;
    unwritten.set(key, entry);
    if (unwritten.size > MAX_UNWRITTEN) {
      const [oldest, dropped] = unwritten.entries().next().value;
      unwritten.delete(oldest);
      if (dropped.outcome === 'resolved') pending.delete(oldest);
      discarded += 1;
    }
    return false;
  };
  // 届けないと決まった・確かめられない（このあと自動では送らない）。
  const finish = outcome => (kind, resident, thread, reason, detail) => {
    const key = keyOf(kind, resident, thread);
    pending.delete(key);
    once(key, entryOf(kind, resident, thread, outcome, reason, detail));
  };
  return {
    deferred(kind, resident, thread, reason, detail) {
      const key = keyOf(kind, resident, thread);
      const signature = `${reason}\n${detail || ''}`;
      unwritten.delete(key);
      if (pending.get(key) === signature) return;
      // 書けたときだけ覚える。書けなかった理由は、次の確認で書き直す。
      if (append(entryOf(kind, resident, thread, 'deferred', reason, detail))) pending.set(key, signature);
    },
    unconfirmed: finish('unconfirmed'),
    dropped: finish('dropped'),
    // 見送りを記録していたものが解消したときだけ書く。
    resolved(kind, resident, thread) {
      const key = keyOf(kind, resident, thread);
      if (!pending.has(key)) return;
      if (once(key, entryOf(kind, resident, thread, 'resolved'))) pending.delete(key);
      else pending.set(key, null); // 解消は次の機会に書き直す。その前に見送りが再び起きたら、理由も書く。
    },
    // 削除したスレッドの見送りの状態を捨てる。
    forget(thread) {
      for (const map of [pending, unwritten]) for (const key of map.keys()) if (key.split('\n')[2] === thread) map.delete(key);
    },
    // 最初の失敗でこの周期を打ち切る。
    retryUnwritten() {
      let count = 0;
      for (const [key, entry] of unwritten) {
        if (count >= RETRY_PER_CYCLE || !append(entry)) break;
        count += 1;
        unwritten.delete(key);
        if (entry.outcome === 'resolved') pending.delete(key);
      }
      if (count && discarded) {
        console.warn(`resident delivery log: discarded ${discarded} unwritten records`);
        discarded = 0;
      }
    },
  };
}
// 記録を使わない構成（テストなど）の既定。
const NO_DELIVERY_LOG = Object.freeze({ deferred() {}, unconfirmed() {}, dropped() {}, resolved() {}, forget() {}, retryUnwritten() {} });

module.exports = { createResidentDeliveryLog, NO_DELIVERY_LOG, FILE_NAME };
