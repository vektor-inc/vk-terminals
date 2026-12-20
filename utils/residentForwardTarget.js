'use strict';
// 預かった打鍵を、預かり始めたときの CLI にだけ戻すための、入力先の控えと照合（#731 の要点の依頼・#734 の相談ルームの配達が共用する）。
// 控え: 常駐の定義 ID・CLI の持ち主トークン・ペイン番号・端末（PTY）のオブジェクト・CLI の世代。
// 照合: 戻す直前に、いまのアダプターの持ち主・端末・世代を控えと比べ、預かり始めたときと同じ CLI が生きていてペインを持っていることを、結果ファイルとプロセスで確かめる。ひとつでも確かめられなければ戻さない（呼び出し側が、書く欄へ回す）。

/**
 * @param {object} deps
 * @param {(who: {residentId: string, ownerToken: string}) => object|null} deps.identifyCli いまの CLI の識別（PID と起動時刻）。確かめられなければ null
 * @param {(who: {residentId: string, ownerToken: string, identity: object}) => string|null} deps.confirmCli 識別と同じ CLI が、いま生きていてペインを持っているときだけ、そのペイン番号。結果ファイルが読めない・古い・別の CLI・確かめられないときは null
 * @param {(termId: string) => object|undefined} deps.getPty いまのペインの端末
 * @param {(termId: string) => number|undefined} deps.getGeneration いまのペインの CLI の世代
 */
function createForwardTargets({ identifyCli, confirmCli, getPty, getGeneration }) {
  return {
    /** 入力を預かり始めるときに、入力先を控える。 */
    capture({ residentId, token, termId }) {
      const id = String(termId);
      let identity = null;
      try { identity = identifyCli({ residentId, ownerToken: token }); } catch (_) { identity = null; }
      return { residentId, ownerToken: token, termId: id, pty: getPty(id) || null, generation: getGeneration(id), identity };
    },
    /** 預かった入力を戻してよいか。確かめられないときは false。 */
    verify(target) {
      if (!target || !target.pty || typeof target.residentId !== 'string' || typeof target.ownerToken !== 'string') return false;
      if (!target.identity) return false;
      let owned;
      try { owned = confirmCli({ residentId: target.residentId, ownerToken: target.ownerToken, identity: target.identity }); } catch (_) { return false; }
      if (owned === null || owned === undefined || String(owned) !== target.termId) return false;
      if (getPty(target.termId) !== target.pty) return false;
      const generation = getGeneration(target.termId);
      return generation !== undefined && generation === target.generation;
    },
  };
}

module.exports = { createForwardTargets };
