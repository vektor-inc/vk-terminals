'use strict';

/**
 * 常駐ペインの保護（閉鎖・保護解除の拒否など）を適用する対象の判定。
 * アダプターが所有するペインに加え、保持役からの復元で常駐と照合できたペインも、アダプターへの登録（所有権の復元）が済む前から対象にする。
 * 復元で覚えた番号は、アダプターへ引き継がれたとき・ペインが終了したとき・復元で所有権が無いと分かったときに消す（番号の使い回しで無関係なペインを保護し続けない）。
 *
 * @param {object} deps isOwned はアダプターの所有判定、isLive(termId, pane) は、その番号で今も同じペインが動いているかの判定。
 */
function createResidentProtection({ isOwned, isLive = () => true }) {
  const restored = new Map(); // 番号 → 復元したペインそのもの（同じ番号が別のペインに使われても見分けられる）
  return {
    // 保持役からの復元で、常駐と照合できたペイン（main が割り当てた現在の番号）を覚える。
    mark(termId, pane) { restored.set(String(termId), pane); },
    release(termId) { restored.delete(String(termId)); },
    isProtected(termId) {
      const id = String(termId);
      if (isOwned(id)) { restored.delete(id); return true; } // アダプターへ引き継がれた。以後はアダプターの所有が正。
      if (!restored.has(id)) return false;
      if (!isLive(id, restored.get(id))) { restored.delete(id); return false; }
      return true;
    },
    // 復元が全て済んだ。覚えた番号のうちアダプターが所有していないものは、所有権が無いと分かったため片付ける。
    settle() { restored.clear(); },
    size: () => restored.size,
  };
}

module.exports = { createResidentProtection };
