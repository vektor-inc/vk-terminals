// 常駐ペインの表示を、プロセスの終了・復旧にまたがって引き継ぐかどうかの判断（issue #730）。
// 表示操作（常駐の表示・しまう・通常ペインの単独表示・ブラウザの広い表示とその解除）は
// すべて noteDisplayChoice() を通し、世代番号を進める。終了を記録した後に世代が進んでいれば、
// 利用者が次の表示を選んだものとして、復旧しても元の常駐を勝手に表示しない。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKResidentHandoff = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const WAIT_MS = 15000;
  const same = (a, b) => a != null && b != null && String(a) === String(b);

  function create() {
    let generation = 0;
    let pending = null; // { agentId, until, generation }

    return {
      // エリアの見せ方を選ぶ操作が起きたときに呼ぶ。
      noteDisplayChoice() { generation += 1; pending = null; },
      // 表示操作の世代。遅れて実行する処理が、待っている間の利用者の操作を検出するために使う。
      generation() { return generation; },
      // 利用者の停止以外で、表示中の常駐が終了したときに呼ぶ（しまう処理のあとに呼ぶこと）。
      // carry は復旧で表示するときに使う控え。待ちの取り消し・期限切れと一緒に捨てる。
      arm(agentId, now, carry = null) { pending = { agentId, until: now + WAIT_MS, generation, carry }; },
      carried(agentId) { return pending?.agentId === agentId ? pending.carry : null; },
      clear() { pending = null; },
      // 表示の切り替えを取り消すときに、世代と復旧の表示待ちを控えて戻す。
      snapshot() { return { generation, pending }; },
      restore(saved) { ({ generation, pending } = saved); },
      // 状態の通知ごとに呼ぶ。引き継いで表示してよいときだけ、表示する termId を返す。
      take({ id, next, now, canShow }) {
        if (!pending || pending.agentId !== id) return null;
        if (!next || next.status === 'stopped' || next.status === 'stopping' || now > pending.until || pending.generation !== generation) {
          pending = null;
          return null;
        }
        if (next.termId == null || !canShow) return null;
        pending = null;
        return next.termId;
      },
    };
  }

  // 停止が完了した状態か。停止中で、ペインももう無い。renderer/residentSidebar.js の isStopCompleted と同じ条件
  // （読み込みの構成上、別ファイルの関数を共有できないため同じ条件を書き、両方の結果を揃えるテストを置いている）。
  // ペイン番号（termId）が残っている間は停止の完了と扱わないので、しまわない。
  function isStopCompleted(state) {
    return !!state && state.status === 'stopped' && !state.termId;
  }

  // 表示中の常駐ペインの持ち主の状態が変わったときの扱い。
  // hide: 停止が完了して termId が消えた。move: 復旧で別の termId になった（新しいペインへ引き継ぐ）。
  // 削除（next が無い）では何もしない。ペインは、残れば通常のペインとして（demoted）、終了すれば終了の通知で、既存の処理が片付ける。
  function followShown({ shownTermId, previous, next }) {
    if (!same(previous?.termId, shownTermId) || !next) return { action: null };
    if (isStopCompleted(next)) return { action: 'hide' };
    if (next.termId != null && !same(next.termId, shownTermId)) return { action: 'move', termId: next.termId };
    return { action: null };
  }

  return { create, followShown, isStopCompleted, WAIT_MS };
});
