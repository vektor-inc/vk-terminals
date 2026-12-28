'use strict';

/**
 * 保持役（tmux）の常駐ペインを終了し、tmux から消えたことを確かめる。
 * 制御クライアントが落ちると、実物が残っていてもペインの一覧（ptys）から外れるため、消えたと確かめるまで別に控える。
 *
 * @param {object} [deps] processStartedAt(pid): そのプロセスの起動時刻（ps の lstart の値）。
 */
function createResidentPaneStop({ processStartedAt = async () => undefined } = {}) {
  const panes = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  const aborted = new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('resident stop check aborted')), { once: true }));
  aborted.catch(() => {});
  const untrack = (id, pane) => { if (panes.get(String(id)) === pane) panes.delete(String(id)); };
  return {
    /** 常駐のペインを控える。保持役のペインでないものは控えない。 */
    track(id, pane) { if (pane?.isTmuxPane) panes.set(String(id), pane); },
    /** 控えているペインが同じもののときだけ、控えを外す。 */
    untrack,
    get: id => panes.get(String(id)),
    tracks: id => panes.has(String(id)),
    signal,
    /** アプリの終了が始まった。以後の確認は待たずに失敗にする。 */
    abort: () => controller.abort(),
    /**
     * 残っていれば、配下の終了（stopChildren(pid, 起動時刻)）とペインの終了を行う。
     * 途中で失敗しても、照会し直して消えていれば成功にする。
     * 確かめられないときは residentPaneUnconfirmed の印を付けた例外にする（アプリの終了で打ち切ったときは residentStopAborted も付ける）。
     * すでに消えたペインには、何もせず成功にする。
     */
    async stop(id, stopChildren = async () => {}) {
      const pane = panes.get(String(id));
      if (!pane) return;
      const exists = () => pane.holder.hasPane(pane, { signal });
      try {
        signal.throwIfAborted();
        // 起動時刻は、ペインの照会より前に控える。
        const startedAt = await Promise.race([processStartedAt(pane.pid), aborted]);
        if (await exists()) {
          try {
            signal.throwIfAborted();
            await stopChildren(pane.pid, startedAt);
            await pane.holder.killPaneConfirmed(pane, { signal });
          } catch (error) {
            if (signal.aborted || await exists()) throw error;
          }
        }
      } catch (error) {
        throw Object.assign(new Error(error.message), { residentPaneUnconfirmed: true, residentStopAborted: signal.aborted });
      }
      pane.exit();
      untrack(id, pane);
    },
  };
}
module.exports = { createResidentPaneStop };
