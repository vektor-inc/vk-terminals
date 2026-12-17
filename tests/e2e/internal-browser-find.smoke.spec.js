'use strict';
const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { PARTITION } = require('../../utils/internalBrowserPolicy');

test('ページ内検索の開閉・件数・移動・タブ保持', async () => {
  const launched = await launchAppAndWait({ port: await getFreePort(), prefix: 'browser-find', config: { confirmClose: 'never', openInitialPane: false } });
  const { app, win } = launched;
  try {
    await app.evaluate(({ session }, partition) => {
      session.fromPartition(partition).protocol.handle('https', () => new Response('<!doctype html><title>Find</title><p>apple apple apple</p>', { headers: { 'Content-Type': 'text/html' } }));
    }, PARTITION);
    await win.evaluate(async () => { setInternalBrowserOpen(true); await VKIpc.invoke('internal-browser:open-tab', 'https://find.test/a'); });
    await expect.poll(() => win.evaluate(() => internalBrowserHasPage)).toBe(true);
    const address = win.locator('.internal-browser-url');
    const closedBounds = await win.locator('.internal-browser-page').boundingBox();
    await address.focus();
    await win.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f');
    const input = win.getByRole('textbox', { name: 'ページ内を検索', exact: true });
    await expect(input).toBeVisible();
    const openBounds = await win.locator('.internal-browser-page').boundingBox();
    expect(openBounds.y - closedBounds.y).toBe(40);
    await input.fill('apple');
    await expect(win.locator('.internal-browser-find-field span')).toHaveText('1 / 3 件');
    await input.press('Enter');
    await expect(win.locator('.internal-browser-find-field span')).toHaveText('2 / 3 件');
    await input.press('Shift+Enter');
    await expect(win.locator('.internal-browser-find-field span')).toHaveText('1 / 3 件');
    await input.fill('missing');
    await expect(win.locator('.internal-browser-find-field span')).toHaveText('見つかりません');
    await input.press('Escape');
    await expect(input).toBeHidden();
    await address.focus(); await win.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f');
    await expect(input).toHaveValue('missing');
    const firstTab = await win.evaluate(() => internalBrowserDisplayedTabId);
    await win.evaluate(async () => { await VKIpc.invoke('internal-browser:tab-new'); await VKIpc.invoke('internal-browser:open-tab', 'https://find.test/b'); });
    await expect(input).toBeHidden();
    await win.evaluate(id => VKIpc.invoke('internal-browser:tab-select', id), firstTab);
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('missing');
    // WebContentsView で押したショートカットも、ページ独自の検索より優先される。
    await win.evaluate(() => closeBrowserFind(false));
    await app.evaluate(({ webContents }) => {
      const page = webContents.getAllWebContents().find(contents => contents.getURL() === 'https://find.test/a');
      page.focus();
      page.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
      page.sendInputEvent({ type: 'keyUp', keyCode: 'F', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
    });
    await expect(input).toBeVisible();
    await win.evaluate(() => VKIpc.invoke('internal-browser:open', 'https://find.test/c', undefined, internalBrowserDisplayedTabId));
    await expect(input).toBeHidden();
    // 作業ペインの端末入力は検索行を開かない。
    await win.evaluate(async () => { await addPane(null, { noClaude: true }); });
    await win.locator('.xterm-helper-textarea').first().focus();
    await win.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f');
    await expect(input).toBeHidden();
  } finally { await closeApp(launched); }
});
