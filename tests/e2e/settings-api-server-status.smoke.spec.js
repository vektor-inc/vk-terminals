const net = require('net');
const { test, expect } = require('@playwright/test');
const {
  closeApp,
  getFreePort,
  launchAppAndWait,
} = require('./helpers/electron-app');

async function openApiServerStatus(win) {
  await win.evaluate(() => window.openSettingsModal());
  await win.waitForSelector('.settings-modal', { state: 'visible' });
  // 「モバイルから確認」タブを開き、実行時データが差し込まれた status ブロックを見る。
  await win.locator('#settings-tab-1').click();
  return win.locator('#settings-panel-1 [data-status-source="apiServer"]');
}

async function listenOn(port) {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function closeServer(server) {
  if (!server) return;
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

// ポートが使用中（EADDRINUSE）のケースだけは、Electron の起動そのもの（API サーバーの
// bind 失敗）が検証対象のため、起動を他のテストと共有できない（起動後にブロッカーを
// 立てても、既に bind が済んだ後では意味がない）。このテストだけは独立起動を保つ。
test('ポートが使用中なら API サーバーが起動していないエラーを表示する', async () => {
  const port = await getFreePort();
  let blocker;
  let launched;
  try {
    // Electron より先に同じアドレスとポートを確保し、EADDRINUSE を決定論的に発生させる。
    blocker = await listenOn(port);
    launched = await launchAppAndWait({
      port,
      prefix: 'vk-terminals-e2e-api-status-in-use-',
    });

    const status = await openApiServerStatus(launched.win);
    await expect(status).toHaveAttribute('data-tone', 'error');
    await expect(status.locator('.settings-content-status-label')).toHaveText('エラー');
    await expect(status).toContainText(
      `API サーバーが使うポート番号 ${port} を別のプログラムが使用している`
    );
    await expect(status).toContainText('起動時の設定値（環境変数）VK_TERMINALS_API_PORT');
    await expect(status).toContainText('別のポート番号を指定してから、vk-terminals を再起動');
    // 起動していない状態ではコピー可能なアドレスを提示しない。
    await expect(status.locator('.settings-content-copy')).toHaveCount(0);
  } finally {
    if (launched) await closeApp(launched);
    if (blocker) await closeServer(blocker);
  }
});
