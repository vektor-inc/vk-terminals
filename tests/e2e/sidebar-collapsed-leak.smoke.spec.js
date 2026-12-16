const { test, expect } = require('@playwright/test');
// 起動〜初期描画待ちは共通ヘルパーへ集約している（issue #263 / #269）。
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

async function launchCollapsedLeakApp(port) {
  return await launchAppAndWait({ port, prefix: 'vk-terminals-e2e-sidebar-collapsed-leak-' });
}

test('閉じたサイドバーの使用量カードはビューポートへ漏れず、開くと表示される', async () => {
  const port = await getFreePort();
  const { app, win, tmpRoot } = await launchCollapsedLeakApp(port);
  try {
    // 起動時・定期取得の応答を固定し、直接描画したカードが遅い応答で消える競合を防ぐ。
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('usage:get');
      ipcMain.handle('usage:get', () => ({
        source: 'oauth',
        session: {
          percent: 81,
          resetAtMs: Date.now() + 2 * 60 * 60 * 1000,
        },
        weekly: {
          percent: 40,
          resetAtMs: Date.now() + 3 * 24 * 60 * 60 * 1000,
        },
      }));
      ipcMain.removeHandler('codex-usage:get');
      ipcMain.handle('codex-usage:get', () => null);
    });
    // 差し替え前の取得を破棄し、新しい応答が描画された状態から検証を始める。
    await win.reload();
    await win.waitForSelector('#sidebar', { state: 'attached' });
    // 固定応答は初回の DOM 作成より先に返ることがあるため、カード作成後にも取得する。
    await win.evaluate(() => refreshUsageAndBadge());
    const usage = win.locator('#sidebar-usage');
    await expect(usage).toContainText('81%');
    await expect(usage).toContainText('40%');

    // issue #169 以降は起動直後にサイドバーが開くため、明示的に閉じる。
    await win.evaluate(() => window.setSidebarOpen(false, { focusFirst: false }));
    await win.waitForFunction(() => !document.getElementById('root').classList.contains('sidebar-open'));

    // 空・hidden のカードで漏れの検証が素通りしないことも、閉状態で確かめる。
    await expect(usage).toHaveJSProperty('hidden', false);
    await expect(usage).toContainText('81%');
    await expect(usage).toContainText('40%');
    await expect(usage).not.toBeInViewport();

    // サイドバーを開いたときは、同じ使用量カードが通常どおり見えることも担保する。
    await win.locator('#menu-btn').click();
    await win.waitForFunction(() => document.getElementById('root').classList.contains('sidebar-open'));
    await expect(usage).toBeInViewport();
  } finally {
    await closeApp({ app, tmpRoot });
  }
});
