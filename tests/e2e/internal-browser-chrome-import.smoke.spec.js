'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { writeChromeFolder, PASSWORD } = require('../helpers/chrome-fixture');
const { PARTITION } = require('../../utils/internalBrowserPolicy');

// Chrome のログイン状態をアプリ内ブラウザへ取り込む（issue #848）。
// Chrome のデータと鍵は合成し、差し替えの口（VK_TERMINALS_E2E_CHROME_*）から渡す。利用者の Chrome とキーチェーンは読まない。
// 保存領域は一時フォルダに作り、他の spec と起動を共有しない。

const MENU_NAME = 'アプリ内ブラウザのメニュー';
const IMPORT_TITLE = 'Chrome のログイン状態を取り込む';
const launcher = path.resolve(__dirname, '..', 'fixtures', 'embeddedCookieResaveLauncher.js');

// extra は、一覧に足す合成のサイトの数。
async function start({ extra = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-chrome-import-data-'));
  const chromeDir = writeChromeFolder(path.join(root, 'chrome'), {
    Default: { name: '仕事用', cookies: [
      { host: '.example.com', name: 'session' }, { host: '.google.com', name: 'sid' },
      { host: 'unselected.net', name: 'other' },
      ...Array.from({ length: extra }, (_, index) => ({ host: `site${String(index).padStart(2, '0')}.test`, name: 'sid' })),
    ] },
    'Profile 1': { name: '空', cookies: [] },
  });
  const launched = await launchAppAndWait({
    port: await getFreePort(), prefix: 'vk-terminals-e2e-chrome-import-', entry: launcher, findRenderer: true,
    config: { confirmClose: 'never', openInitialPane: false },
    env: {
      VK_TERMINALS_E2E: '1', VK_TEST_USER_DATA: path.join(root, 'profile'), VK_TEST_RESAVE: '1',
      VK_TERMINALS_E2E_CHROME_DIR: chromeDir, VK_TERMINALS_E2E_CHROME_KEY: PASSWORD, VK_TERMINALS_E2E_CHROME_KEY_ERROR: '',
    },
  });
  const close = async () => {
    await closeApp(launched);
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    // 専用セッションの https はアプリ内で応答し、OS 標準のメニューは最初の項目、確認は「取り込む」を選んだことにする。
    await launched.app.evaluate(async ({ session, Menu, dialog }, partition) => {
      const target = session.fromPartition(partition);
      global.__pageRequests = 0;
      target.protocol.handle('https', request => {
        // request.url にはハッシュが付くため、除いてから同じ文書の読み込みを数える。
        if (request.url.split('#')[0] === 'https://example.com/') global.__pageRequests++;
        return new Response('<!doctype html><title>取り込み先</title>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      });
      await target.cookies.set({ url: 'https://example.com/', name: 'previous', value: 'synthetic',
        expirationDate: Math.floor(Date.now() / 1000) + 3600 });
      Menu.prototype.popup = function popup() {
        global.__menuLabels = this.items.map(item => item.label);
        this.items[0].click();
      };
      global.__confirms = [];
      dialog.showMessageBox = async (_window, options) => {
        global.__confirms.push(options);
        return { response: 0 };
      };
    }, PARTITION);
  } catch (error) {
    await close();
    throw error;
  }
  return { ...launched, chromeDir, close };
}

const cookieKeys = app => app.evaluate(async ({ session }, partition) => (
  (await session.fromPartition(partition).cookies.get({})).map(cookie => `${cookie.domain} ${cookie.name}`).sort()
), PARTITION);

// モーダルの名前は段階の見出しで変わるため、段階をまたいで同じ要素を指す Locator を返し、段階は見出しで確かめる。
const heading = (dialog, name) => dialog.getByRole('heading', { name, exact: true });
async function openImport(win, { sidebarOpen = false } = {}) {
  if (!sidebarOpen) await win.locator('#internal-browser-toggle').click();
  await win.getByRole('button', { name: MENU_NAME }).click();
  const dialog = win.locator('.chrome-import-modal');
  await expect(heading(dialog, IMPORT_TITLE)).toBeVisible();
  return dialog;
}

// 区切り（CHIPS）のある Cookie を、アプリ内の previous と同じ名前・ドメイン・パスで登録し、区切りのあるものの値を返す。
const chips = (app, seed) => app.evaluate(async ({ WebContentsView }, { partition, seed }) => {
  const view = new WebContentsView({ webPreferences: { partition } });
  const contents = view.webContents;
  try {
    await contents.loadURL('about:blank');
    contents.debugger.attach('1.3');
    if (seed) {
      await contents.debugger.sendCommand('Network.setCookie', {
        url: 'https://example.com/', name: 'previous', value: 'synthetic-chip', path: '/', secure: true, sameSite: 'None',
        expires: Math.floor(Date.now() / 1000) + 3600,
        partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: true },
      });
    }
    const { cookies } = await contents.debugger.sendCommand('Network.getAllCookies');
    return cookies.filter(cookie => cookie.partitionKey).map(cookie => `${cookie.domain} ${cookie.name}=${cookie.value}`);
  } finally {
    contents.close();
  }
}, { partition: PARTITION, seed });

// @title 「⋯」から選んだサイトだけを取り込み、「開く」でそのサイトを開ける
test('「⋯」から選んだサイトだけを Chrome から取り込み、「開く」でそのサイトを開ける', async () => {
  test.skip(process.platform !== 'darwin', '取り込みは macOS だけの機能');
  const { app, win, close } = await start();
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1400, 800));
    expect(await chips(app, true)).toEqual(['example.com previous=synthetic-chip']);
    // @step アプリ内ブラウザで、取り込むサイトのページを開いておく
    await win.locator('#internal-browser-toggle').click();
    const address = win.getByRole('textbox', { name: 'URL または検索語を入力' });
    await address.fill('https://example.com/#/login');
    await address.press('Enter');
    await expect.poll(() => app.evaluate(() => global.__pageRequests)).toBe(1);
    // @step アプリ内ブラウザの「⋯」から取り込む画面を開く
    const dialog = await openImport(win, { sidebarOpen: true });
    // @check メニューは「取り込む」「消す」の順で、どのサイトも選ばれていない
    expect(await app.evaluate(() => global.__menuLabels))
      .toEqual(['Chrome のログイン状態を取り込む…', 'アプリ内ブラウザのログイン情報を消す…']);
    await expect(dialog.getByRole('checkbox')).toHaveCount(3);
    await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await expect(dialog).toContainText('ペインで動く AI エージェントが使える可能性があります');
    await expect(dialog.getByRole('button', { name: '次へ' })).toBeDisabled();

    // @step 2 サイトを選んで確認の画面へ進む
    await dialog.getByRole('checkbox', { name: /example\.com/ }).check();
    await dialog.getByRole('checkbox', { name: /google\.com/ }).check();
    await dialog.getByRole('button', { name: '次へ（2 サイト）' }).click();
    // @check 置き換わるサイトと、macOS の確認の手順が出る
    await expect(heading(dialog, '取り込む内容の確認')).toBeVisible();
    await expect(dialog).toContainText('アプリ内の今のログイン状態は置き換わります');
    await expect(dialog).toContainText('「常に許可」ではなく「許可」を押します');

    // @step 「取り込む」を押す
    await dialog.getByRole('button', { name: '取り込む', exact: true }).click();
    // @check OS 標準の確認が 1 回出て、結果の画面になる
    await expect(dialog).toContainText('2 サイトを取り込みました。', { timeout: 30_000 });
    expect(await app.evaluate(() => global.__confirms.length)).toBe(1);
    await expect(heading(dialog, '取り込みの結果')).toBeVisible();
    // @check 選んだサイトは置き換わり、選ばないサイトは入らない。区切りのある Cookie は残る
    expect(await cookieKeys(app)).toEqual(['.example.com session', '.google.com sid', 'example.com previous']);
    expect(await chips(app, false)).toEqual(['example.com previous=synthetic-chip']);

    // @step 「開く」を押す
    const selectedTab = win.locator('.internal-browser-tablist [role="tab"][aria-selected="true"]');
    const tabId = await selectedTab.getAttribute('data-tab-id');
    expect(tabId).toBeTruthy();
    await dialog.getByRole('button', { name: 'example.com を開く' }).click();
    // @check 画面が閉じ、開いていたタブで、そのサイトが読み直される
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .some(contents => contents.getURL() === 'https://example.com/'))).toBe(true);
    await expect.poll(() => app.evaluate(() => global.__pageRequests)).toBe(2);
    await expect(selectedTab).toHaveAttribute('data-tab-id', tabId);
  } finally {
    await close();
  }
});

// @title macOS の確認を拒否すると理由を出し、アプリは使い続けられる
test('macOS の確認を拒否すると理由を出して何も変えず、もう一度取り込める', async () => {
  test.skip(process.platform !== 'darwin', '取り込みは macOS だけの機能');
  const { app, win, close } = await start();
  try {
    await app.evaluate(() => { process.env.VK_TERMINALS_E2E_CHROME_KEY_ERROR = 'key-denied'; });
    // @step 1 サイトを選んで取り込み、鍵の取得を拒否した状態にする
    const dialog = await openImport(win);
    await dialog.getByRole('checkbox', { name: /google\.com/ }).check();
    await dialog.getByRole('button', { name: '次へ（1 サイト）' }).click();
    await dialog.getByRole('button', { name: '取り込む', exact: true }).click();
    // @check 中止の理由とやり直し方が出て、Cookie は変わらない
    await expect(heading(dialog, '取り込む内容の確認')).toBeVisible();
    await expect(dialog.getByRole('status')).toContainText('キーチェーンの使用が許可されなかったため、取り込みを中止しました。');
    expect(await cookieKeys(app)).toEqual(['example.com previous']);

    // @step 許可した状態にして、もう一度取り込む
    await app.evaluate(() => { process.env.VK_TERMINALS_E2E_CHROME_KEY_ERROR = ''; });
    await dialog.getByRole('button', { name: 'もう一度取り込む' }).click();
    // @check 取り込める
    await expect(dialog).toContainText('1 サイトを取り込みました。', { timeout: 30_000 });
    expect(await cookieKeys(app)).toEqual(['.google.com sid', 'example.com previous']);
  } finally {
    await close();
  }
});

// @title サイドバー幅 360px の狭いウィンドウでも、取り込む画面が収まる
test('狭いウィンドウでも取り込む画面が収まり、本文をスクロールしてもボタンが見える', async () => {
  test.skip(process.platform !== 'darwin', '取り込みは macOS だけの機能');
  const { app, win, close } = await start();
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(700, 600));
    await expect.poll(() => win.evaluate(() => innerWidth)).toBe(700);
    // @step 取り込む画面を開く
    const dialog = await openImport(win);
    await expect(dialog.getByRole('checkbox')).toHaveCount(3);
    // @check 画面とボタンがウィンドウに収まり、横にはみ出さない
    const modal = await dialog.boundingBox();
    expect(modal.x).toBeGreaterThanOrEqual(0);
    expect(modal.x + modal.width).toBeLessThanOrEqual(700);
    expect(modal.y + modal.height).toBeLessThanOrEqual(600);
    const next = await dialog.getByRole('button', { name: '次へ' }).boundingBox();
    expect(next.y + next.height).toBeLessThanOrEqual(modal.y + modal.height);
    expect(await dialog.locator('.chrome-import-body').evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    // @check 一覧の枠の内側の余白は、サイトどうしの見た目の間隔以上で、見出し行と本体の左端は揃う
    const spacing = await dialog.locator('.chrome-import-list').evaluate(list => {
      const [first, second] = [...list.querySelectorAll('.chrome-import-site-text')];
      const style = getComputedStyle(first);
      // 文字の行の高さのうち、字面（文字の約 9 割）の外側は、見た目の間隔に含まれる。
      const leading = parseFloat(style.lineHeight) - parseFloat(style.fontSize) * 0.9;
      return {
        inset: first.closest('label').querySelector('input').getBoundingClientRect().left - list.getBoundingClientRect().left - list.clientLeft,
        gap: second.getBoundingClientRect().top - first.getBoundingClientRect().bottom + leading,
      };
    });
    expect(spacing.inset).toBeGreaterThanOrEqual(spacing.gap);
    const title = await dialog.getByRole('heading', { name: IMPORT_TITLE }).boundingBox();
    const profile = await dialog.getByRole('combobox').boundingBox();
    expect(profile.x).toBe(title.x);

    // @step 幅を 360px にする
    // ウィンドウの最小幅は 600px のため、360px にする前に下げる。
    await app.evaluate(({ BrowserWindow }) => {
      const target = BrowserWindow.getAllWindows()[0];
      target.setMinimumSize(300, 300);
      target.setContentSize(360, 640);
    });
    await expect.poll(() => win.evaluate(() => innerWidth)).toBe(360);
    // @check 注意の箱は、ラベルの下に本文が箱の幅いっぱいで並ぶ
    const stacked = await dialog.locator('.chrome-import-notice').first().evaluate(box => {
      const [label, body] = [...box.children].map(node => node.getBoundingClientRect());
      const style = getComputedStyle(box);
      const inner = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return { below: body.top - label.bottom, widthShortfall: inner - body.width };
    });
    expect(stacked.below).toBeGreaterThanOrEqual(0);
    expect(stacked.widthShortfall).toBeLessThan(1);

    // @step 注意の付く 1 サイトを選んで、確認の画面へ進む
    await dialog.getByRole('checkbox', { name: /google\.com/ }).check();
    await dialog.getByRole('button', { name: '次へ（1 サイト）' }).click();
    // @check 1 サイトの一覧はスクロールしない
    const single = dialog.getByRole('list', { name: '取り込むサイトの一覧' });
    expect(await single.evaluate(node => node.scrollHeight - node.clientHeight)).toBe(0);
  } finally {
    await close();
  }
});

// @title 20 サイトを選んでも、確認の画面の macOS の手順がスクロール前に見える
test('20 サイトを選んでも、確認の画面の macOS の手順がスクロール前に見える', async () => {
  test.skip(process.platform !== 'darwin', '取り込みは macOS だけの機能');
  const { app, win, close } = await start({ extra: 17 });
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800));
    const dialog = await openImport(win);
    // @step 20 サイトをすべて選んで、確認の画面へ進む
    await expect(dialog.getByRole('checkbox')).toHaveCount(20);
    for (const box of await dialog.getByRole('checkbox').all()) await box.check();
    await dialog.getByRole('button', { name: '次へ（20 サイト）' }).click();
    // @check 手順の見出しが見え、サイトの一覧は中でスクロールする
    await expect(heading(dialog, 'このあと macOS の確認が出ます')).toBeInViewport({ ratio: 1 });
    const list = dialog.getByRole('list', { name: '取り込むサイトの一覧' });
    expect(await list.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(0);

    // @step 高さ 640px の狭いウィンドウにする
    // ウィンドウの最小幅は 600px のため、360px にする前に下げる。
    await app.evaluate(({ BrowserWindow }) => {
      const target = BrowserWindow.getAllWindows()[0];
      target.setMinimumSize(300, 300);
      target.setContentSize(360, 640);
    });
    await expect.poll(() => win.evaluate(() => [innerWidth, innerHeight])).toEqual([360, 640]);
    // @check 一覧はスクロールでき、続きがあることを示すスクロールバーが出て、手順がスクロール前に見える
    const overflow = await list.evaluate(node => ({
      hidden: node.scrollHeight - node.clientHeight,
      // 左右の枠線を除いた幅の減り分が、スクロールバーの幅になる。
      scrollbar: node.offsetWidth - node.clientWidth - 2 * node.clientLeft,
    }));
    expect(overflow.hidden).toBeGreaterThan(0);
    expect(overflow.scrollbar).toBe(8);
    for (const step of await dialog.locator('.chrome-import-steps li').all()) {
      await expect(step).toBeInViewport({ ratio: 1 });
    }
  } finally {
    await close();
  }
});
