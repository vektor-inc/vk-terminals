'use strict';

/**
 * 常駐ペインの作成の途中（main が PTY を登録してから、アダプターが所有者になるまで）の印。
 * main 自身が出した常駐の作成要求の番号（requestId）だけを受け付け、画面から届いた値だけでは印を付けない。
 * 要求の番号ごとに1回だけ PTY の番号へ対応づけ、所有者になったとき・作成に失敗したとき・ペインが終了したときに消す。
 */
function createProvisionalResidentPanes() {
  const requests = new Map(); // requestId → 対応づけた termId（まだ無ければ null）
  const panes = new Set();
  return {
    /** main が常駐の作成要求を出すときに呼ぶ。 */
    issue(requestId) { requests.set(String(requestId), null); },
    /** PTY を登録した直後に呼ぶ。main が出した要求の番号で、まだ対応づけていないときだけ印を付ける。 */
    claim(requestId, termId) {
      const key = String(requestId);
      if (typeof requestId !== 'string' || !requests.has(key) || requests.get(key) !== null) return false;
      if (!/^\d+$/.test(String(termId))) return false;
      requests.set(key, String(termId));
      panes.add(String(termId));
      return true;
    },
    /** 作成要求が失敗・時間切れで終わったとき。要求の番号と、対応づけた印を消し、対応づけていた PTY の番号（無ければ null）を返す。 */
    fail(requestId) {
      const key = String(requestId);
      const termId = requests.get(key) || null;
      requests.delete(key);
      if (termId) panes.delete(termId);
      return termId;
    },
    /** main が出した要求で、まだ PTY を対応づけていないか（対応する要求がもう無い・対応づけ済みの番号は false）。 */
    isPending(requestId) { return typeof requestId === 'string' && requests.get(requestId) === null; },
    /** 要求に対応づけた PTY の番号。無ければ null。 */
    termIdFor(requestId) { return requests.get(String(requestId)) || null; },
    /** 作成要求が成功で終わったとき。要求の番号だけ消し、印はアダプターが所有者になるまで残す。 */
    succeed(requestId) { requests.delete(String(requestId)); },
    /** アダプターが所有者になった・作成に失敗した・ペインが終了したとき。 */
    release(termId) {
      panes.delete(String(termId)); // 要求の記録は残す（同じ要求の番号で、もう一度印を付けさせない）。
    },
    has(termId) { return panes.has(String(termId)); },
    size() { return panes.size + requests.size; },
  };
}
module.exports = { createProvisionalResidentPanes };
