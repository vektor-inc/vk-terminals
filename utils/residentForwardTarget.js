'use strict';
// 預かった打鍵を、預かり始めたときの CLI にだけ戻すための、入力先の控えと照合（#731 の要点の依頼・#734 の相談ルームの配達が共用する）。
// 控え: 常駐の定義 ID・CLI の持ち主トークン・ペイン番号・端末（PTY）のオブジェクト・CLI の世代。
// 照合: 戻す直前に、いまのアダプターの持ち主・端末・世代・CLI の生存を控えと比べる。ひとつでも確かめられなければ戻さない（呼び出し側が、書く欄へ回す）。

/**
 * @param {object} deps
 * @param {(who: {residentId: string, ownerToken: string}) => string|null} deps.paneOf いま、その定義・持ち主トークンが持っているペイン番号（CLI が終了した起動・手放した起動・別の持ち主は null）
 * @param {(termId: string) => object|undefined} deps.getPty いまのペインの端末
 * @param {(termId: string) => number|undefined} deps.getGeneration いまのペインの CLI の世代
 */
function createForwardTargets({ paneOf, getPty, getGeneration }) {
  return {
    /** 入力を預かり始めるときに、入力先を控える。 */
    capture({ residentId, token, termId }) {
      const id = String(termId);
      return { residentId, ownerToken: token, termId: id, pty: getPty(id) || null, generation: getGeneration(id) };
    },
    /** 預かった入力を戻してよいか。確かめられないときは false。 */
    verify(target) {
      if (!target || !target.pty || typeof target.residentId !== 'string' || typeof target.ownerToken !== 'string') return false;
      let owned;
      try { owned = paneOf({ residentId: target.residentId, ownerToken: target.ownerToken }); } catch (_) { return false; }
      if (owned === null || owned === undefined || String(owned) !== target.termId) return false;
      if (getPty(target.termId) !== target.pty) return false;
      const generation = getGeneration(target.termId);
      return generation !== undefined && generation === target.generation;
    },
  };
}

module.exports = { createForwardTargets };
