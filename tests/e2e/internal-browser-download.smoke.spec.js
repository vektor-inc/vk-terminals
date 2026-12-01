'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

test('アプリ内ブラウザのダウンロードを重複名なしで保存し Finder で表示する', async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="sample.txt"',
    });
    response.end('downloaded');
  });
  let launched;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    launched = await launchAppAndWait({ port: await getFreePort(), prefix: 'vk-e2e-download-',
      config: { confirmClose: 'never', openInitialPane: false } });
    const downloads = path.join(launched.tmpRoot, 'Downloads');
    fs.mkdirSync(downloads);
    fs.writeFileSync(path.join(downloads, 'sample.txt'), 'existing');
    await launched.app.evaluate(({ app, shell }, folder) => {
      app.setPath('downloads', folder);
      globalThis.__shownDownloads = [];
      shell.showItemInFolder = target => globalThis.__shownDownloads.push(target);
    }, downloads);
    const address = launched.win.locator('.internal-browser-toolbar .internal-browser-url');
    await launched.win.locator('#internal-browser-toggle').click();
    await address.fill(`http://127.0.0.1:${server.address().port}/download`);
    await address.press('Enter');
    const toast = launched.win.locator('.vk-toast');
    await expect(toast).toContainText('sample.txt をダウンロードしました。');
    await expect(toast.getByRole('button', { name: 'Finder で表示' })).toBeVisible();
    await toast.getByRole('button', { name: 'Finder で表示' }).click();
    await expect.poll(() => launched.app.evaluate(() => globalThis.__shownDownloads.length)).toBe(1);
    expect(await launched.app.evaluate(() => globalThis.__shownDownloads[0])).toBe(path.join(downloads, 'sample (1).txt'));
    expect(fs.readFileSync(path.join(downloads, 'sample.txt'), 'utf8')).toBe('existing');
    expect(fs.readFileSync(path.join(downloads, 'sample (1).txt'), 'utf8')).toBe('downloaded');
    // 明示的に閉じて開き直すと、次のダウンロードは新しい初回保存枠を使う。
    await launched.win.locator('#internal-browser-toggle').click();
    await launched.win.locator('#internal-browser-toggle').click();
    await address.fill(`http://127.0.0.1:${server.address().port}/download`);
    await address.press('Enter');
    await expect.poll(() => fs.existsSync(path.join(downloads, 'sample (2).txt'))).toBe(true);
    expect(fs.readFileSync(path.join(downloads, 'sample (2).txt'), 'utf8')).toBe('downloaded');
    if (process.platform === 'darwin') {
      expect(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path.join(downloads, 'sample (1).txt')])).toBeTruthy();
    }
  } finally {
    try { if (launched) await closeApp(launched); }
    finally { if (server.listening) await new Promise(resolve => server.close(resolve)); }
  }
});
