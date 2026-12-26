'use strict';
// 相談ルームの通知の内容を、本体で短い間だけ持つ（issue #825）。Push には、ここで発行する参照 ID だけを入れる。
// 保存はメモリだけで、本体を終了すると失われる。
const { randomBytes } = require('node:crypto');

const REF_ID = /^[A-Za-z0-9_-]{32}$/;
const MAX_REFS = 100;

/**
 * @param {object} options
 * @param {number} options.ttlMs 参照を持つ時間（通知の有効時間）
 */
function createRoomPushRefs({ ttlMs, max = MAX_REFS, now = Date.now }) {
  const entries = new Map(); // 追加した順（＝期限の早い順）
  function prune() {
    for (const [id, entry] of entries) {
      if (entry.expiresAt > now()) break;
      entries.delete(id);
    }
  }
  return {
    /** @returns {string} 推測できない参照 ID */
    add(payload, generation) {
      prune();
      while (entries.size >= max) entries.delete(entries.keys().next().value);
      const id = randomBytes(24).toString('base64url');
      entries.set(id, { payload, generation, expiresAt: now() + ttlMs });
      return id;
    },
    /** 期限内で、記録した登録の世代が今の世代と同じときだけ内容を返す。それ以外は null。 */
    get(id, generation) {
      prune();
      const entry = entries.get(id);
      return entry && generation && entry.generation === generation ? entry.payload : null;
    },
    clear() { entries.clear(); },
    get size() { return entries.size; },
  };
}

module.exports = { createRoomPushRefs, REF_ID, MAX_REFS };
