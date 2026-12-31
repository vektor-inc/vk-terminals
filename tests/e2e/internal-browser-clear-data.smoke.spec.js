'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { createCookieEncryptionElectron } = require('./helpers/cookie-encryption-electron');
const { PARTITION } = require('../../utils/internalBrowserPolicy');
const { RESAVE_MARKER_FILE, inspectCookieStore } = require('../../utils/internalBrowserData');

// アプリ内ブラウザのログイン情報を消す機能と、保存済み Cookie の保存し直し（issue #847）。
// Cookie は合成した値だけを使い、保存領域は一時フォルダに作る（利用者の保存領域は消さない・読まない）。
// 他の spec と起動を共有しない（全サイトのデータを消すため）。

const MENU_NAME = 'アプリ内ブラウザのメニュー';
// 消す処理は負荷が高いと時間がかかるため、結果の表示は、アプリが途中経過に切り替える 30 秒まで待つ。
const CLEAR_RESULT = { timeout: 30_000 };
const resaveLauncher = path.resolve(__dirname, '..', 'fixtures', 'embeddedCookieResaveLauncher.js');

async function start(prefix) {
  const launched = await launchAppAndWait({
    port: await getFreePort(), prefix, isolatedProfile: true,
    config: { confirmClose: 'never', openInitialPane: false },
  });
  try {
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
  } catch (error) {
    await closeApp(launched);
    throw error;
  }
  return launched;
}

const inPage = (app, code) => app.evaluate(({ webContents }, script) => webContents.getAllWebContents()
  .find(contents => contents.getURL().startsWith('https://login.example/')).executeJavaScript(script), code);
// ページの入力欄の中央を実際にクリックして、文字を打つ。
// 負荷が高いと打った文字が入力欄に届かないことがあるため、届くまで空にしてから打ち直す。
async function typeInPage(app, selector, text) {
  const input = `document.querySelector(${JSON.stringify(selector)})`;
  const point = await inPage(app, `(() => {
    const box = ${input}.getBoundingClientRect();
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  })()`);
  const send = (events) => app.evaluate(({ webContents }, list) => {
    const contents = webContents.getAllWebContents()
      .find(candidate => candidate.getURL().startsWith('https://login.example/'));
    contents.focus();
    for (const event of list) contents.sendInputEvent(event);
  }, events);
  await expect(async () => {
    await inPage(app, `${input}.value = ''; true`);
    await send(['mouseDown', 'mouseUp'].map(type => ({ type, ...point, button: 'left', clickCount: 1 })));
    await expect.poll(() => inPage(app, `document.activeElement === ${input}`), { timeout: 1000 }).toBe(true);
    await send([...text].flatMap(keyCode => ['keyDown', 'char', 'keyUp'].map(type => ({ type, keyCode }))));
    await expect.poll(() => inPage(app, `${input}.value`), { timeout: 1000 }).toBe(text);
  }).toPass({ timeout: 15_000 });
}

const cookieNames = app => app.evaluate(async ({ session }, partition) => (
  (await session.fromPartition(partition).cookies.get({})).map(cookie => cookie.name).sort()
), PARTITION);

// 属性は区切り（CHIPS）まで比べるため、CDP で読む。
const readCookies = app => app.evaluate(async ({ WebContentsView }, partition) => {
  const view = new WebContentsView({ webPreferences: { partition } });
  await view.webContents.loadURL('about:blank');
  view.webContents.debugger.attach('1.3');
  const { cookies } = await view.webContents.debugger.sendCommand('Network.getAllCookies');
  view.webContents.close();
  return cookies.map(cookie => JSON.stringify(cookie)).sort();
}, PARTITION);

// 保存し直しの検証で使う、一時フォルダの保存領域と起動。
function resaveProfile() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-resave-profile-'));
  const storagePath = path.join(userData, 'Partitions', PARTITION.replace('persist:', ''));
  return {
    userData,
    storagePath,
    marker: path.join(storagePath, RESAVE_MARKER_FILE),
    warnings: () => {
      try { return fs.readFileSync(path.join(userData, 'warnings.log'), 'utf8'); }
      catch (_) { return ''; }
    },
    launch: async (resave, executablePath) => launchAppAndWait({
      port: await getFreePort(), prefix: 'vk-terminals-e2e-resave-', entry: resaveLauncher, executablePath, findRenderer: true,
      config: { confirmClose: 'never', openInitialPane: false },
      env: { VK_TEST_USER_DATA: userData, VK_TEST_RESAVE: resave ? '1' : '' },
    }),
  };
}

// 属性の異なる合成 Cookie を保存して、読み戻した内容を返す。
async function writeCookies(app) {
  await app.evaluate(async ({ session, WebContentsView }, partition) => {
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
  return readCookies(app);
}

// @title 「⋯」からログイン情報をすべて消し、開いているタブが読み込み直される
test('「⋯」からログイン情報をすべて消し、開いているタブが読み込み直される', async () => {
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
    // 離れる前の確認を出すページでも、閉じて消せることを確かめる。
    // 代入した関数は呼び出し元へ受け渡せないため、戻り値を true にする。
    await inPage(app, `window.onbeforeunload = event => { event.preventDefault(); return 'x'; }; true`);
    // 離脱確認は、利用者がページを操作した後にだけ出る。入力欄を実際にクリックして文字を打つ。
    await typeInPage(app, 'input', 'draft');
    await expect.poll(() => inPage(app, 'navigator.userActivation.hasBeenActive')).toBe(true);

    // @step タブの行の「⋯」を押す
    await win.getByRole('button', { name: MENU_NAME }).click();
    // @check メニューの項目は「アプリ内ブラウザのログイン情報を消す…」だけで、消す画面が開く
    const dialog = win.getByRole('alertdialog', { name: 'アプリ内ブラウザのログイン情報を消す' });
    await expect(dialog).toBeVisible();
    expect(await app.evaluate(() => global.__menuLabels)).toEqual(['アプリ内ブラウザのログイン情報を消す…']);
    await expect(dialog).toContainText('Chrome のログイン状態は変わりません');
    await expect(dialog).toContainText('直接ログインしたサイトもログアウトします');
    await expect(dialog).toContainText('開いているタブは、消した後に自動で読み込み直します。入力中の内容は失われます。');
    await expect(dialog).toContainText('URL にログイン用の情報が含まれるサイトでは、読み込み直すとログイン状態に戻ることがあります。');
    await expect(dialog.getByRole('button', { name: 'キャンセル' })).toBeFocused();

    // @step 「すべて消す」を押す
    await dialog.getByRole('button', { name: 'すべて消す' }).click();
    // @check 2 回目の確認は出ずに結果になり、ボタンは「閉じる」だけになる
    await expect(dialog).toContainText('アプリ内ブラウザに保存されていたログイン情報を消しました。開いていたタブは自動で読み込み直します。', CLEAR_RESULT);
    await expect(dialog.getByRole('button')).toHaveText(['閉じる']);
    // @check Cookie と保存データが消え、ページは読み込み直されている
    expect(await cookieNames(app)).toEqual([]);
    await expect.poll(() => app.evaluate(({ webContents }) => webContents.getAllWebContents()
      .some(contents => contents.getURL() === 'https://login.example/' && !contents.isLoading()))).toBe(true);
    expect(await inPage(app, '[localStorage.getItem("token"), sessionStorage.getItem("token"), document.querySelector("input").value]'))
      .toEqual([null, null, '']);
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
    // 開く切り替えは View Transition の更新コールバックで反映されるため、クリック直後はまだ隠れていることがある。
    // boundingBox() は隠れた要素に null を返し、expect.poll は例外を再試行しないので、表示を待ってから測る。
    await expect(sidebar).toBeVisible();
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

// @title 暗号化が無効な Electron では、保存し直しても完了を記録せず、Cookie は変わらない
test('暗号化が無効な Electron では、保存し直しても完了を記録せず、Cookie は変わらない', async () => {
  test.skip(process.platform === 'linux', '鍵の確認を伴う起動のため、Linux では実行しない');
  const profile = resaveProfile();
  try {
    // @step 保存し直しを有効にせず起動し、属性の異なる Cookie を保存して終了する
    let launched = await profile.launch(false);
    let before;
    try { before = await writeCookies(launched.app); }
    finally { await closeApp(launched); }
    expect(before).toHaveLength(5);

    // @step 同じ Electron で internalBrowserCookieEncryption: true を指定して起動し直す
    launched = await profile.launch(true);
    try {
      // @check 未完了の警告が出て完了の記録は作られず、Cookie の数と属性が起動前と同じ
      await expect.poll(profile.warnings).toContain('cookie re-save incomplete');
      expect(fs.existsSync(profile.marker)).toBe(false);
      expect(await readCookies(launched.app)).toEqual(before);
    } finally { await closeApp(launched); }
  } finally {
    fs.rmSync(profile.userData, { recursive: true, force: true });
  }
});

// @title 暗号化を有効にした Electron で、保存済みの Cookie が暗号化され、再起動後も属性が変わらない
test('暗号化を有効にした Electron で、保存済みの Cookie が暗号化され、再起動後も属性が変わらない', async () => {
  test.skip(process.platform !== 'darwin', '暗号化を有効にした Electron の複製は、macOS の署名の手順で作る');
  test.setTimeout(5 * 60_000);
  const profile = resaveProfile();
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-fused-electron-'));
  try {
    const encrypting = createCookieEncryptionElectron(copy);
    // @step 暗号化が無効な Electron で、属性の異なる Cookie を保存して終了する
    let launched = await profile.launch(false);
    let before;
    try { before = await writeCookies(launched.app); }
    finally { await closeApp(launched); }
    const stored = inspectCookieStore(profile.storagePath);
    expect(stored).toMatchObject({ valid: 5, plain: 5 });
    expect(stored.keys.size).toBe(5);

    // @step 暗号化を有効にした Electron で、同じ保存領域を internalBrowserCookieEncryption: true で起動する
    launched = await profile.launch(true, encrypting);
    try {
      // @check 完了の記録ができる
      await expect.poll(() => fs.existsSync(profile.marker)).toBe(true);
    } finally { await closeApp(launched); }
    // @check 保存ファイルの行は減らず、暗号化されていない行が無い
    const encrypted = inspectCookieStore(profile.storagePath);
    expect(encrypted).toMatchObject({ valid: 5, plain: 0 });
    expect([...encrypted.keys].sort()).toEqual([...stored.keys].sort());

    // @step もう一度起動する
    launched = await profile.launch(true, encrypting);
    try {
      // @check Cookie の値と属性が、移行前と同じ
      expect(await readCookies(launched.app)).toEqual(before);
    } finally { await closeApp(launched); }
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
    fs.rmSync(profile.userData, { recursive: true, force: true });
  }
});

// @title 消したログイン情報は、アプリを再起動しても戻らない
test('消したログイン情報は、アプリを再起動しても戻らない', async () => {
  const profile = resaveProfile();
  try {
    // @step Cookie を保存してから、「⋯」の画面で消して終了する
    let launched = await profile.launch(false);
    try {
      expect(await writeCookies(launched.app)).toHaveLength(5);
      await launched.app.evaluate(({ Menu }) => { Menu.prototype.popup = function popup() { this.items[0].click(); }; });
      await launched.win.locator('#internal-browser-toggle').click();
      await launched.win.getByRole('button', { name: MENU_NAME }).click();
      const dialog = launched.win.getByRole('alertdialog');
      await dialog.getByRole('button', { name: 'すべて消す' }).click();
      await expect(dialog).toContainText('アプリ内ブラウザに保存されていたログイン情報を消しました。', CLEAR_RESULT);
    } finally { await closeApp(launched); }
    // @check 保存ファイルに行が無い
    expect(inspectCookieStore(profile.storagePath).valid).toBe(0);

    // @step 同じ保存領域で起動し直す
    launched = await profile.launch(false);
    try {
      // @check Cookie は戻らない
      expect(await readCookies(launched.app)).toEqual([]);
    } finally { await closeApp(launched); }
  } finally {
    fs.rmSync(profile.userData, { recursive: true, force: true });
  }
});

// @title 消すと開いているページを閉じるため、応答待ちの通信があっても Cookie は残らない
test('消すと開いているページを閉じるため、応答待ちの通信があっても Cookie は残らない', async () => {
  let respond;
  const server = http.createServer((request, response) => {
    if (request.url !== '/slow') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end('<!doctype html><title>応答が遅いページ</title>');
      return;
    }
    respond = () => {
      response.setHeader('Set-Cookie', 'late=synthetic; Max-Age=3600');
      response.end('ok');
    };
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let launched;
  try {
    const origin = `http://127.0.0.1:${server.address().port}/`;
    launched = await start('vk-terminals-e2e-clear-data-late-');
    const { app, win } = launched;
    const loaded = () => app.evaluate(({ webContents }, url) => webContents.getAllWebContents()
      .some(contents => contents.getURL() === url && !contents.isLoading()), origin);
    // @step ページを開き、応答を返さないままの通信を始める
    await win.locator('#internal-browser-toggle').click();
    const address = win.locator('.internal-browser-toolbar').getByRole('textbox', { name: 'URL または検索語を入力' });
    await address.fill(origin);
    await address.press('Enter');
    await expect.poll(loaded).toBe(true);
    await app.evaluate(({ webContents }, url) => webContents.getAllWebContents()
      .find(contents => contents.getURL() === url).executeJavaScript('fetch("/slow").catch(() => {}); true'), origin);
    await expect.poll(() => typeof respond).toBe('function');

    // @step ログイン情報を消してから、Cookie を付けた応答を返す
    await win.getByRole('button', { name: MENU_NAME }).click();
    const dialog = win.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'すべて消す' }).click();
    await expect(dialog).toContainText('アプリ内ブラウザに保存されていたログイン情報を消しました。開いていたタブは自動で読み込み直します。', CLEAR_RESULT);
    respond();
    // @check ページは読み込み直され、Cookie は保存されない
    await expect.poll(loaded).toBe(true);
    expect(await cookieNames(app)).toEqual([]);
  } finally {
    try {
      if (launched) await closeApp(launched);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
});

// @title ダウンロード中にログイン情報を消しても、ダウンロードは完了まで続く
test('ダウンロード中にログイン情報を消しても、ダウンロードは完了まで続く', async () => {
  const half = 100_000;
  let finish;
  const server = http.createServer((request, response) => {
    if (request.url !== '/download') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end('<!doctype html><title>ダウンロード元のページ</title><a href="/download">ダウンロード</a>');
      return;
    }
    // 半分だけ返して、残りは消した後に返す。
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="slow.bin"',
      'Content-Length': half * 2,
    });
    response.write(Buffer.alloc(half));
    finish = () => response.end(Buffer.alloc(half));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  let launched;
  try {
    const origin = `http://127.0.0.1:${server.address().port}/`;
    launched = await start('vk-terminals-e2e-clear-data-download-');
    const { app, win } = launched;
    // 保存先は一時フォルダにする。
    const downloads = path.join(launched.tmpRoot, 'Downloads');
    fs.mkdirSync(downloads);
    await app.evaluate(({ app: electronApp }, folder) => electronApp.setPath('downloads', folder), downloads);
    const loaded = () => app.evaluate(({ webContents }, url) => webContents.getAllWebContents()
      .some(contents => contents.getURL() === url && !contents.isLoading()), origin);
    // @step ページのリンクから、応答の遅いダウンロードを始める
    await win.locator('#internal-browser-toggle').click();
    const address = win.locator('.internal-browser-toolbar').getByRole('textbox', { name: 'URL または検索語を入力' });
    await address.fill(origin);
    await address.press('Enter');
    await expect.poll(loaded).toBe(true);
    await app.evaluate(({ webContents }, url) => webContents.getAllWebContents()
      .find(contents => contents.getURL() === url)
      .executeJavaScript('document.querySelector("a").click(); true', true), origin);
    const notice = win.locator('.vk-download-notice');
    await expect(notice).toContainText('slow.bin をダウンロード中です。');

    // @step ダウンロードが終わる前に、ログイン情報をすべて消す
    await win.getByRole('button', { name: MENU_NAME }).click();
    const dialog = win.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'すべて消す' }).click();
    await expect(dialog).toContainText('アプリ内ブラウザに保存されていたログイン情報を消しました。', CLEAR_RESULT);
    await expect.poll(loaded).toBe(true);
    await expect(notice).toContainText('slow.bin をダウンロード中です。');

    // @step 残りの応答を返す
    finish();
    // @check ダウンロードは完了し、表示が完了に変わり、ファイルは全体が保存される
    await expect(notice).toContainText('slow.bin をダウンロードしました。');
    expect(fs.statSync(path.join(downloads, 'slow.bin')).size).toBe(half * 2);
  } finally {
    try {
      if (launched) await closeApp(launched);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
});
