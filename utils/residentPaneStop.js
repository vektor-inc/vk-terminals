'use strict';
const { residentError } = require('./residentAgentErrors');

/**
 * 保持役（tmux）のペインを終了し、tmux から消えたことを確かめる。
 * 制御クライアントが落ちると、実物が残っていてもペインの一覧（ptys）から外れるため、消えたと確かめるまで別に控える。
 */
function createResidentPaneStop() {
  const panes = new Map();
  return {
    track(id, pane) {
      if (pane?.isTmuxPane) panes.set(String(id), pane);
      else panes.delete(String(id));
    },
    tracks: id => panes.has(String(id)),
    /**
     * 残っていれば、配下の終了（stopChildren）とペインの終了を行う。確かめられなければ理由 stop-failed の例外にする。
     * すでに消えたペインは、pid が使い回されている場合があるため、何もせず成功にする。
     */
    async stop(id, stopChildren = async () => {}) {
      const pane = panes.get(String(id));
      if (!pane) return;
      try {
        if (await pane.holder.hasPane(pane)) {
          await stopChildren(pane.pid);
          await pane.holder.killPaneConfirmed(pane);
        }
      } catch (error) { throw residentError('stop-failed', error.message); }
      pane.exit();
      panes.delete(String(id));
    },
  };
}
module.exports = { createResidentPaneStop };
