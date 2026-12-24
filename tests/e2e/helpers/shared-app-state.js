const viewports = new WeakMap();
const { expect } = require('@playwright/test');

// 起動を共有する spec 用。差し替えと寸法は起動直後の値を閉包に退避する。
async function rememberAppState({ app, win }) {
  viewports.set(app, await win.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  await app.evaluate(({ app, BrowserWindow, shell, clipboard, Menu }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const bounds = window.getBounds();
    const minimum = window.getMinimumSize();
    const downloads = app.getPath('downloads');
    const showItemInFolder = shell.showItemInFolder;
    const openExternal = shell.openExternal;
    const writeText = clipboard.writeText;
    const menu = Menu.getApplicationMenu();
    globalThis.__restoreSharedApp = () => {
      shell.showItemInFolder = showItemInFolder;
      shell.openExternal = openExternal;
      clipboard.writeText = writeText;
      app.setPath('downloads', downloads);
      Menu.setApplicationMenu(menu);
      delete globalThis.__shownDownloads;
      delete globalThis.__copiedSettingsUrl;
      delete globalThis.__copiedToastUrl;
      const current = BrowserWindow.getAllWindows()[0];
      current.setMinimumSize(...minimum);
      current.setBounds(bounds);
    };
  });
  await win.waitForFunction(() => typeof initialRenderDone !== 'undefined' && initialRenderDone);
  await win.evaluate(async () => {
    await initAppSettled;
    const storage = Object.entries(localStorage);
    const invoke = VKIpc.invoke;
    const sidebarWidth = getSidebarWidth();
    const browserWidth = preferredInternalBrowserWidth;
    window.__restoreSharedLayout = () => {
      preferredInternalBrowserWidth = browserWidth;
      setSidebarWidth(sidebarWidth);
    };
    window.__restoreSharedRenderer = () => {
      VKIpc.invoke = invoke;
      localStorage.clear();
      for (const [key, value] of storage) localStorage.setItem(key, value);
    };
  });
}

async function resetAppState(launched, { panes = true, viewport = false } = {}) {
  const { app, win } = launched;
  // モーダルを先に閉じ、通知の正規の閉じる操作でダウンロード ID も解放する。
  await win.evaluate(() => window.__restoreSharedRenderer());
  for (let count = 0; count < 10 && await win.locator('.settings-modal, .confirm-modal').count(); count++) {
    await win.keyboard.press('Escape');
  }
  await expect(win.locator('.settings-modal, .confirm-modal')).toHaveCount(0);
  await win.evaluate(async () => {
    const invoke = VKIpc.invoke;
    const releases = [];
    VKIpc.invoke = (channel, ...args) => {
      const result = invoke(channel, ...args);
      if (channel === 'internal-browser:release-download') releases.push(result);
      return result;
    };
    try {
      const completed = '.vk-download-notice:not([data-status="started"]) .vk-toast-close';
      const generic = '.vk-toast:not(.vk-download-notice) .vk-toast-close';
      for (const button of document.querySelectorAll(`${completed}, ${generic}`)) button.click();
      await Promise.all(releases);
    } finally {
      VKIpc.invoke = invoke;
    }
    // 進行中通知には閉じるボタンが無いため、ブラウザセッションの終了で片付ける。
    if (document.querySelector('.vk-download-notice[data-status="started"]') && !internalBrowserOpen) setInternalBrowserOpen(true);
    if (internalBrowserOpen) setInternalBrowserOpen(false);
  });
  await expect(win.locator('#root')).not.toHaveClass(/\binternal-browser-open\b/);
  await expect(win.locator('.vk-download-notice')).toHaveCount(0);
  // ページ履歴とタブ選択も、空の新規タブへ戻す。
  await win.evaluate(async () => {
    const state = await VKIpc.invoke('internal-browser:get-tabs');
    for (const tab of state?.tabs || []) await VKIpc.invoke('internal-browser:tab-close', tab.id);
    const empty = await VKIpc.invoke('internal-browser:get-tabs');
    if (empty) applyInternalBrowserTabs(empty);
  });
  if (panes) {
    const termIds = await win.evaluate(() => {
      const ids = Object.values(terminals).map(t => t.termId);
      for (const id of Object.keys(terminals)) closePane(id, { force: true });
      return ids;
    });
    // 終了したペインが API の報告からも消えるまで待つ。
    await expect.poll(async () => {
      const response = await fetch(`http://127.0.0.1:${launched.port}/api/states`);
      const state = await response.json();
      return Object.values(state.terminals || {}).some(t => termIds.includes(t.termId));
    }).toBe(false);
    await win.waitForFunction(() => Object.keys(terminals).length === 0);
  }
  await win.evaluate(() => {
    setSidebarOpen(true, { focusFirst: false });
    resetGridSizing();
    document.getElementById('sidebar-menu').scrollTop = 0;
    const layer = document.querySelector('.vk-toast-layer');
    if (layer) layer.scrollTop = 0;
    document.activeElement?.blur();
  });
  await win.evaluate(() => window.__restoreSharedRenderer());
  await app.evaluate(() => globalThis.__restoreSharedApp());
  const size = viewports.get(app);
  if (viewport) await win.setViewportSize(size);
  await expect.poll(() => win.evaluate(() => [innerWidth, innerHeight])).toEqual([size.width, size.height]);
  await win.evaluate(() => window.__restoreSharedLayout());
}

module.exports = { rememberAppState, resetAppState };
