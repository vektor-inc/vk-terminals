'use strict';

/**
 * 保持役（tmux）の常駐ペインを終了し、ペインと配下のプロセスの両方が消えたことを確かめる。
 * 制御クライアントが落ちると、実物が残っていてもペインの一覧（ptys）から外れるため、消えたと確かめるまで別に控える。
 *
 * @param {object} [deps] processStartedAt(pid, { signal }): そのプロセスの起動時刻（ps の lstart の値）。
 */
function createResidentPaneStop({ processStartedAt = async () => undefined } = {}) {
  const panes = new Map(); // id → { pane, children: Map(pid → 起動時刻) }。children は停止の指示を始めて、終了を確かめていない配下。
  const controller = new AbortController();
  const { signal } = controller;
  return {
    /** 常駐のペインを控える。保持役のペインでないものは控えない。 */
    track(id, pane) {
      const item = panes.get(String(id));
      if (pane?.isTmuxPane && item?.pane !== pane) panes.set(String(id), { pane, children: item?.children || new Map() });
    },
    /** 控えているペインが同じもののときだけ、控えを外す。 */
    untrack(id, pane) { if (panes.get(String(id))?.pane === pane) panes.delete(String(id)); },
    /** ペインの終了が確定した。終了を確かめていない配下が残っている控えは保つ。 */
    exited(id, pane) {
      const item = panes.get(String(id));
      if (item?.pane === pane && !item.children.size) panes.delete(String(id));
    },
    get: id => panes.get(String(id))?.pane,
    tracks: id => panes.has(String(id)),
    signal,
    /** アプリの終了が始まった。以後の確認は待たずに失敗にする。 */
    abort: () => controller.abort(),
    /**
     * 残っていれば、配下の終了（stopChildren(pid, 起動時刻, { targets, rootGone, signal })）とペインの終了を行う。
     * ペインが消えていても、終了を確かめていない配下があれば、その終了を続ける。両方が消えたと確かめたときだけ成功にする。
     * 確かめられないときは residentPaneUnconfirmed の印を付けた例外にする（アプリの終了で打ち切ったときは residentStopAborted も付ける）。
     */
    async stop(id, stopChildren = async () => {}) {
      const item = panes.get(String(id));
      if (!item) return;
      const { pane, children } = item;
      const exists = () => pane.holder.hasPane(pane, { signal });
      try {
        signal.throwIfAborted();
        // 起動時刻は、ペインの照会より前に控える。取得の失敗で、ペインの照会を止めない。
        let startedAt;
        try { startedAt = await processStartedAt(pane.pid, { signal }); }
        catch (error) { console.warn('Resident shell start time:', error.message); }
        let present = await exists();
        if (present || children.size) {
          try {
            signal.throwIfAborted();
            // 起点を照合できる値が無いときは、配下への指示を保留する。
            if (present && !Number.isFinite(Date.parse(startedAt))) throw new Error('Resident shell start time is unavailable');
            await stopChildren(pane.pid, startedAt, { targets: children, rootGone: !present, signal });
            children.clear();
            if (present) await pane.holder.killPaneConfirmed(pane, { signal });
          } catch (error) {
            if (signal.aborted) throw error;
            present = await exists();
            if (present || children.size) throw error;
          }
        }
      } catch (error) {
        throw Object.assign(new Error(error.message), { residentPaneUnconfirmed: true, residentStopAborted: signal.aborted });
      }
      pane.exit();
      if (panes.get(String(id)) === item) panes.delete(String(id));
    },
  };
}
module.exports = { createResidentPaneStop };
