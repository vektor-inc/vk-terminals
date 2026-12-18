'use strict';

const RECHECK_BASE_MS = 4000;
const RECHECK_MAX_MS = 60000;

/**
 * 常駐ペインの保護（閉鎖・保護解除の拒否など）を適用する対象の判定。
 * アダプターが所有するペインに加え、保持役からの復元で常駐と照合できた・照合を確かめられなかったペインも、アダプターへの登録（所有権の復元）が済む前から対象にする。
 * 覚えた番号は、アダプターへ引き継がれたとき・ペインが終了したとき・照合し直して常駐に該当しないと分かったときに消す（番号の使い回しで無関係なペインを保護し続けない）。
 *
 * @param {object} deps isOwned はアダプターの所有判定、isLive(termId, pane) は、その番号で今も同じペインが動いているかの判定。
 *   recheck(termId, pane) は照合し直した結果（'match' | 'none' | 'unknown'）。now は現在時刻（ミリ秒）。
 */
function createResidentProtection({ isOwned, isLive = () => true, recheck = () => 'unknown', now = Date.now }) {
  const restored = new Map(); // 番号 → { pane: 復元したペインそのもの（同じ番号が別のペインに使われても見分けられる）, failures, nextAt }
  return {
    // 保持役からの復元で、常駐と照合できた・確かめられなかったペイン（main が割り当てた現在の番号）を覚える。
    mark(termId, pane) { restored.set(String(termId), { pane, failures: 0, nextAt: 0 }); },
    release(termId) { restored.delete(String(termId)); },
    isProtected(termId) {
      const id = String(termId);
      if (isOwned(id)) { restored.delete(id); return true; } // アダプターへ引き継がれた。以後はアダプターの所有が正。
      const entry = restored.get(id);
      if (!entry) return false;
      if (!isLive(id, entry.pane)) { restored.delete(id); return false; }
      return true;
    },
    // 復元が済んだあと、周期ごとに残っている番号を1件ずつ見直す。
    //   アダプターが所有 → 外す／同じペインがもう動いていない → 外す／照合し直して「該当しない」→ 外す／「一致」「確かめられない」→ 保つ。
    // 残りが0件なら何もしない（保持役へ照会しない）。照会は同期でタイムアウトが長いため、確かめられなかった番号は間隔を空け、
    // 1回の見直しで確かめられなかった照会が出たら、その回はそこで打ち切る（保持役が応答しないとき、複数の照会で連続して塞がない）。
    settle() {
      if (!restored.size) return;
      for (const [id, entry] of [...restored]) if (isOwned(id) || !isLive(id, entry.pane)) restored.delete(id); // 照会なしで外せるもの
      const time = now();
      const due = [...restored].filter(([, entry]) => entry.nextAt <= time).sort((a, b) => a[1].nextAt - b[1].nextAt);
      for (const [id, entry] of due) {
        let state;
        try { state = recheck(id, entry.pane); } catch { state = 'unknown'; }
        if (state === 'none') { restored.delete(id); continue; }
        if (state === 'unknown') {
          entry.failures++;
          entry.nextAt = now() + Math.min(RECHECK_MAX_MS, RECHECK_BASE_MS * 2 ** (entry.failures - 1));
          return;
        }
        entry.failures = 0; entry.nextAt = now() + RECHECK_MAX_MS / 2; // 一致。所有権の引き継ぎまでは、間隔を空けて確かめ直す。
      }
    },
    size: () => restored.size,
  };
}

module.exports = { createResidentProtection, RECHECK_BASE_MS, RECHECK_MAX_MS };
