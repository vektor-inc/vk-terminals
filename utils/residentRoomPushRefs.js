'use strict';
// 相談ルームの通知の内容を、本体で短い間だけ持つ（issue #825）。Push には、ここで発行する参照 ID だけを入れる。
// 保存はメモリだけで、本体を終了すると失われる。
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');

const REF_ID = /^[A-Za-z0-9_-]{32}$/;
const MAX_REFS = 100;

/**
 * スリープ中の時間も進む単調時計（ミリ秒）。macOS と Windows の performance.now() はスリープ中の時間を含む。
 * Linux の performance.now() は含まないため、含む値の /proc/uptime（1 つ目の値。秒）を使う。
 * 読めない・数値でないときは NaN を返し、呼び出し側は期限切れとして扱う。
 */
function sleepInclusiveClock({ platform = process.platform, readUptime = () => readFileSync('/proc/uptime', 'utf8') } = {}) {
  if (platform !== 'linux') return () => performance.now();
  return () => {
    try {
      const match = /^([0-9]+(?:\.[0-9]+)?)\s/.exec(readUptime());
      return match ? Number(match[1]) * 1000 : NaN;
    } catch { return NaN; }
  };
}

/**
 * 参照を返してよいのは、壁時計と単調時計のどちらの期限にも達していない間だけ。
 * 返す・消す・消去の予約は、すべてこの判定（remaining）を使う。
 * 壁時計と単調時計はどちらもスリープ中の時間を数え、単調時計は時刻の変更の影響を受けない。
 * @param {object} options
 * @param {number} options.ttlMs 参照を持つ時間（通知の有効時間）
 */
function createRoomPushRefs({ ttlMs, max = MAX_REFS, now = Date.now, monotonic = sleepInclusiveClock() }) {
  const entries = new Map(); // 追加した順
  let timer = null;
  /** 残り時間。0 以下と、時計を読めないとき（NaN）は返さない。 */
  const remaining = entry => Math.min(entry.wallDeadline - now(), entry.monotonicDeadline - monotonic());
  // 期限に達した参照を全件から消し、残り時間が最短の参照に合わせて予約し直す。
  // 追加や問い合わせが無くても、予約した処理で消える。
  function sweep() {
    clearTimeout(timer);
    timer = null;
    let next = Infinity;
    for (const [id, entry] of entries) {
      const rest = remaining(entry);
      if (rest > 0) next = Math.min(next, rest);
      else entries.delete(id);
    }
    if (next === Infinity) return;
    timer = setTimeout(sweep, Math.ceil(next));
    timer.unref?.(); // アプリの終了を待たせない
  }
  return {
    /** @returns {string} 推測できない参照 ID */
    add(payload, generation) {
      sweep();
      while (entries.size >= max) entries.delete(entries.keys().next().value);
      const id = randomBytes(24).toString('base64url');
      entries.set(id, { payload, generation, wallDeadline: now() + ttlMs, monotonicDeadline: monotonic() + ttlMs });
      sweep();
      return id;
    },
    /** 期限内で、記録した登録の世代が今の世代と同じときだけ内容を返す。それ以外は null。 */
    get(id, generation) {
      sweep();
      const entry = entries.get(id);
      return entry && generation && entry.generation === generation ? entry.payload : null;
    },
    clear() {
      entries.clear();
      sweep();
    },
    get size() { return entries.size; },
  };
}

module.exports = { createRoomPushRefs, sleepInclusiveClock, REF_ID, MAX_REFS };
