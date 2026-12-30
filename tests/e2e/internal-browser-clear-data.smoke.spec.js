'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { PARTITION } = require('../../utils/internalBrowserPolicy');
const { RESAVE_MARKER_FILE } = require('../../utils/internalBrowserData');

// アプリ内ブラウザのログイン情報を消す機能と、保存済み Cookie の保存し直し（issue #847）。
// Cookie は合成した値だけを使い、保存領域は一時フォルダに作る（利用者の保存領域は消さない・読まない）。
// 他の spec と起動を共有しない（全サイトのデータを消すため）。

const MENU_NAME = 'アプリ内ブラウザのメニュー';
const resaveLauncher = path.resolve(__dirname, '..', 'fixtures', 'embeddedCookieResaveLauncher.js');

async function start(prefix) {
  const launched = await launchAppAndWait({
    port: await getFreePort(), prefix, isolatedProfile: true,
    config: { confirmClose: 'never', openInitialPane: false },
  });
  // 専用セッションの https をアプリ内で応答し、OS 標準のメニューは最初の項目を選んだことにする。
  await launched.app.evaluate(({ session, Menu }, partition) => {
    session.fromPartition(partition).protocol.handle('https', () => new Response(
      '<!doctype html><title>ログイン済みのページ</title><input aria-label="下書き">',
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    ));
    Menu.prototype.popup = function popup() {
      global.__menuLabels = this.items.map(item => item.label);
      this.items[0].click();
    };
  }, PARTITION);
  return launched;
}

const inPage = (app, code) => app.evaluate(({ webContents }, script) => webContents.getAllWebContents()
  .find(contents => contents.getURL().startsWith('https://login.example/')).executeJavaScript(script), code);
const cookieNames = app => app.evaluate(async ({ session }, partition) => (
  (await session.fromPartition(partition).cookies.get({})).map(cookie => cookie.name).sort()
), PARTITION);

// @title 「⋯」からログイン情報をすべて消し、開いているタブを再読み込みする
test('「⋯」からログイン情報をすべて消し、開いているタブを再読み込みする', async () => {
  const launched = await start('vk-terminals-e2e-clear-data-');
  const { app, win } = launched;
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1400, 800));
    // @step アプリ内ブラウザでページを開き、ページに Cookie と保存データを作る
    await win.locator('#internal-browser-toggle').click();
    const address = win.locator('.internal-browser-toolbar').getByRole('textbox', { name: 'URL または検索語を入力' });
    await address.fill('https://login.example/');
    await address.press('Enter');
    await expect.poll(() => app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .some(contents => contents.getURL().startsWith('https://login.example/') && !contents.isLoading()))).toBe(true);
    await inPage(app, `document.cookie = 'token=synthetic; max-age=3600; secure';
      localStorage.setItem('token', 'synthetic'); sessionStorage.setItem('token', 'synthetic');`);
    await expect.poll(() => cookieNames(app)).toEqual(['token']);

    // @step タブの行の「⋯」を押す
    await win.getByRole('button', { name: MENU_NAME }).click();
    // @check メニューの項目は「アプリ内ブラウザのログイン情報を消す…」だけで、消す画面が開く
    const dialog = win.getByRole('alertdialog', { name: 'アプリ内ブラウザのログイン情報を消す' });
    await expect(dialog).toBeVisible();
    expect(await app.evaluate(() => global.__menuLabels)).toEqual(['アプリ内ブラウザのログイン情報を消す…']);
    await expect(dialog).toContainText('Chrome のログイン状態は変わりません');
    await expect(dialog).toContainText('直接ログインしたサイトもログアウトします');
    await expect(dialog.getByRole('button', { name: 'キャンセル' })).toBeFocused();

    // @step 「すべて消す」を押す
    await dialog.getByRole('button', { name: 'すべて消す' }).click();
    // @check 2 回目の確認は出ずに結果になり、Cookie と保存データが消えている
    await expect(dialog).toContainText('ログイン情報を消しました。');
    expect(await cookieNames(app)).toEqual([]);
    expect(await inPage(app, '[localStorage.getItem("token"), sessionStorage.getItem("token")]')).toEqual([null, null]);

    // @step ページの入力欄に書き込んでから「開いているタブを再読み込み」を押す
    await inPage(app, 'document.querySelector("input").value = "再読み込みで消える"');
    await dialog.getByRole('button', { name: '開いているタブを再読み込み' }).click();
    // @check 画面が閉じ、ページが読み込み直される
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => inPage(app, 'document.querySelector("input")?.value')).toBe('');
  } finally {
    await closeApp(launched);
  }
});

// @title サイドバー幅 360px でも「⋯」と消す画面が崩れない
test('サイドバー幅 360px でも「⋯」と消す画面が崩れない', async () => {
  const launched = await start('vk-terminals-e2e-clear-data-narrow-');
  const { app, win } = launched;
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(700, 600));
    await expect.poll(() => win.evaluate(() => innerWidth)).toBe(700);
    await win.evaluate(() => localStorage.setItem('vk-terminals.internalBrowserWidth', '360'));
    await win.reload();
    await win.waitForSelector('#sidebar', { state: 'attached' });
    // @step アプリ内ブラウザを 360px で開き、タブを上限の 10 個にする
    await win.locator('#internal-browser-toggle').click();
    const sidebar = win.locator('#internal-browser-sidebar');
    await expect.poll(async () => Math.round((await sidebar.boundingBox()).width)).toBe(360);
    for (let count = 2; count <= 10; count++) await win.locator('.internal-browser-tab-new').click();
    // @check 「⋯」はタブの行の「＋」の右にあり、サイドバーからはみ出さない
    const box = await sidebar.boundingBox();
    const plus = await win.locator('.internal-browser-tab-new').boundingBox();
    const menu = await win.getByRole('button', { name: MENU_NAME }).boundingBox();
    expect(menu.x).toBeGreaterThanOrEqual(plus.x + plus.width);
    expect(menu.x + menu.width).toBeLessThanOrEqual(box.x + box.width);
    expect(menu.width).toBe(26);
    // @step 「⋯」から消す画面を開く
    await win.getByRole('button', { name: MENU_NAME }).click();
    const dialog = win.getByRole('alertdialog');
    // @check 画面がウィンドウに収まり、2 つのボタンが同じ段に並ぶ
    const modal = await dialog.boundingBox();
    expect(modal.x).toBeGreaterThanOrEqual(0);
    expect(modal.x + modal.width).toBeLessThanOrEqual(700);
    const cancel = await dialog.getByRole('button', { name: 'キャンセル' }).boundingBox();
    const clear = await dialog.getByRole('button', { name: 'すべて消す' }).boundingBox();
    expect(Math.abs(cancel.y - clear.y)).toBeLessThan(1);
  } finally {
    await closeApp(launched);
  }
});

// 属性は区切り（CHIPS）まで比べるため、CDP で読む。
const readCookies = app => app.evaluate(async ({ WebContentsView }, partition) => {
  const view = new WebContentsView({ webPreferences: { partition } });
  await view.webContents.loadURL('about:blank');
  view.webContents.debugger.attach('1.3');
  const { cookies } = await view.webContents.debugger.sendCommand('Network.getAllCookies');
  view.webContents.close();
  return cookies.map(cookie => JSON.stringify(cookie)).sort();
}, PARTITION);

// @title 暗号化を有効にした起動で、保存済みの Cookie が属性を変えずに保存し直される
test('暗号化を有効にした起動で、保存済みの Cookie が属性を変えずに保存し直される', async () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-resave-profile-'));
  const marker = path.join(userData, 'Partitions', PARTITION.replace('persist:', ''), RESAVE_MARKER_FILE);
  const launch = async resave => launchAppAndWait({
    port: await getFreePort(), prefix: 'vk-terminals-e2e-resave-', entry: resaveLauncher,
    config: { confirmClose: 'never', openInitialPane: false },
    env: { VK_TEST_USER_DATA: userData, VK_TEST_RESAVE: resave ? '1' : '' },
  });
  try {
    // @step 保存し直しを有効にせず起動し、属性の異なる Cookie を保存して終了する
    let launched = await launch(false);
    let before;
    try {
      await launched.app.evaluate(async ({ session, WebContentsView }, partition) => {
        const view = new WebContentsView({ webPreferences: { partition } });
        await view.webContents.loadURL('about:blank');
        view.webContents.debugger.attach('1.3');
        const base = { value: 'synthetic', path: '/', expires: Math.floor(Date.now() / 1000) + 86400 };
        for (const cookie of [
          { name: 'host', url: 'https://a.example/', secure: true, httpOnly: true, sameSite: 'Lax' },
          { name: 'domain', url: 'https://a.example/', domain: '.a.example', secure: true, sameSite: 'None' },
          { name: '__Host-id', url: 'https://a.example/', secure: true, sameSite: 'Strict' },
          { name: 'plain', url: 'http://b.example/', secure: false },
          { name: 'chip', url: 'https://c.example/', secure: true, sameSite: 'None', partitionKey: { topLevelSite: 'https://a.example', hasCrossSiteAncestor: true } },
        ]) await view.webContents.debugger.sendCommand('Network.setCookie', { ...base, ...cookie });
        view.webContents.close();
        await session.fromPartition(partition).cookies.flushStore();
      }, PARTITION);
      before = await readCookies(launched.app);
      // @check 有効にしていない起動では、完了の記録を作らない
      expect(fs.existsSync(marker)).toBe(false);
    } finally { await closeApp(launched); }
    expect(before).toHaveLength(5);

    // @step internalBrowserCookieEncryption: true で起動し直す
    launched = await launch(true);
    try {
      // @check 完了の記録ができ、Cookie の数と属性が起動前と同じ
      await expect.poll(() => fs.existsSync(marker)).toBe(true);
      expect(await readCookies(launched.app)).toEqual(before);
    } finally { await closeApp(launched); }
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});
