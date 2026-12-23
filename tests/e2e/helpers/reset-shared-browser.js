// 共有起動のケース間で、main のタブ・PTY と renderer の差し替え・保存値を破棄する。
async function resetSharedBrowser({ win }) {
  await win.emulateMedia({ reducedMotion: 'no-preference' });
  await win.evaluate(async () => {
    cancelLayoutTransition();
    for (const tab of [...internalBrowserTabs]) await VKIpc.invoke('internal-browser:tab-close', tab.id);
    for (const id of Object.keys(terminals)) closePane(id, { force: true });
    localStorage.clear();
  });
  // 再読込で IPC・遷移・fit の計測ラッパー、通知、モーダル、フォーカスを初期化する。
  await win.reload();
  await win.waitForFunction(() => typeof closePane === 'function' && !!document.getElementById('sidebar'));
}
module.exports = { resetSharedBrowser };
