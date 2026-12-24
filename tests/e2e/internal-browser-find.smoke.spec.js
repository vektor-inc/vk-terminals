'use strict';
const { test: base, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { PARTITION } = require('../../utils/internalBrowserPolicy');

const { resetSharedBrowser } = require('./helpers/reset-shared-browser');
// 同じ起動と HTTPS ハンドラーを共有し、検索・タブ・幅・通知は毎回破棄する。
const test = base.extend({
  sharedApp: [async ({}, use) => {
    const launched = await launchAppAndWait({ port: await getFreePort(), prefix: 'browser-find-shared', config: { confirmClose: 'never', openInitialPane: false } });
    try {
      await launched.app.evaluate(({ session }, partition) => {
        session.fromPartition(partition).protocol.handle('https', request => new Response(
          new URL(request.url).pathname === '/focus' ? `<!doctype html><p>${'apple '.repeat(180)}</p>` : '<!doctype html><title>Find</title><p>apple apple apple</p>',
          { headers: { 'Content-Type': 'text/html' } },
        ));
      }, PARTITION);
      await use(launched);
    } finally { await closeApp(launched); }
  }, { scope: 'worker' }],
});
test.describe.configure({ mode: 'serial' });

test('ページ内検索の開閉・件数・移動・タブ保持', async ({ sharedApp: launched }) => {
  const { app, win } = launched;
  try {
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
    // 同一文書の URL 更新後も Electron の検索位置と表示件数を揃える。
    for (const script of ["location.hash = 'section'", "history.replaceState({}, '', '/replaced')", "history.pushState({}, '', '/pushed')"]) {
      await app.evaluate(async ({ webContents }, script) => {
        const page = webContents.getAllWebContents().find(contents => contents.getURL().startsWith('https://find.test/'));
        await page.executeJavaScript(script);
        // URL 更新に続くイベント処理まで待ち、遅延した再検索も検出する。
        await page.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      }, script);
      await expect(input).toBeVisible();
      await expect(win.locator('.internal-browser-find-field span')).toHaveText('2 / 3 件');
      await input.press('Enter');
      await expect(win.locator('.internal-browser-find-field span')).toHaveText('3 / 3 件');
      await input.press('Shift+Enter');
      await expect(win.locator('.internal-browser-find-field span')).toHaveText('2 / 3 件');
    }
    // 再読み込み後の文書でも検索結果が更新されることを確認する。
    await app.evaluate(async ({ webContents }) => {
      const page = webContents.getAllWebContents().find(contents => contents.getURL().startsWith('https://find.test/'));
      globalThis.findReloadResults = [];
      page.on('found-in-page', (_event, result) => { if (result.finalUpdate) globalThis.findReloadResults.push(result); });
      await new Promise(resolve => { page.once('did-finish-load', resolve); page.reload(); });
    });
    await expect.poll(() => app.evaluate(() => globalThis.findReloadResults.length)).toBeGreaterThan(0);
    const reloaded = await app.evaluate(() => globalThis.findReloadResults.at(-1));
    expect(reloaded.matches).toBe(3);
    await expect(input).toBeVisible();
    await expect(win.locator('.internal-browser-find-field span')).toHaveText(`${reloaded.activeMatchOrdinal} / 3 件`);
    await input.fill('');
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
      const page = webContents.getAllWebContents().find(contents => contents.getURL().startsWith('https://find.test/'));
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
  } finally { await resetSharedBrowser(launched); }
});


test('検索欄のフォーカス枠は420px・280pxで件数表示に重ならない', async ({ sharedApp: launched }) => {
  const { win } = launched;
  try {
    // 実際の検索結果で、件数あり・該当なしの両方を確認する。
    await win.evaluate(async () => { setInternalBrowserOpen(true); await VKIpc.invoke('internal-browser:open-tab', 'https://find.test/focus'); });
    await expect.poll(() => win.evaluate(() => internalBrowserHasPage)).toBe(true);
    const address = win.locator('.internal-browser-url');
    await address.focus();
    const reference = await address.evaluate(el => {
      const s = getComputedStyle(el);
      return { outline: s.outline, offset: s.outlineOffset, radius: s.borderRadius };
    });
    await win.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f');
    const input = win.getByRole('textbox', { name: 'ページ内を検索', exact: true });
    for (const width of [420, 280]) {
      await win.locator('#internal-browser-sidebar').evaluate((el, width) => {
        Object.assign(el.style, { width: `${width}px`, minWidth: `${width}px`, maxWidth: `${width}px` });
      }, width);
      await expect(win.locator('#internal-browser-sidebar')).toHaveCSS('width', `${width}px`);
      for (const [query, count] of [['apple', '1 / 180 件'], ['missing', '見つかりません']]) {
        await input.fill(query);
        await expect(input).toBeFocused();
        await expect(win.locator('.internal-browser-find-field span')).toHaveText(count);
        const geometry = await input.evaluate(el => {
          const field = el.parentElement;
          const style = getComputedStyle(field);
          const bounds = field.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(field.querySelector('span'));
          const text = range.getBoundingClientRect();
          return {
            outline: style.outline, offset: style.outlineOffset, radius: style.borderRadius,
            inputOutline: getComputedStyle(el).outlineStyle,
            inside: text.left > bounds.left && text.right < bounds.right && text.top > bounds.top && text.bottom < bounds.bottom,
          };
        });
        expect(geometry).toEqual({ ...reference, inputOutline: 'none', inside: true });
        expect(reference.outline).toContain('2px');
      }
    }
  } finally { await resetSharedBrowser(launched); }
});
