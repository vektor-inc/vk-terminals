'use strict';
const { installBrowserLoad, flushBrowserLoads } = require('./helpers/browserLoad');
const test = require('node:test');
const assert = require('node:assert/strict');
const { PARTITION, HELP_URL, isHelpUrl, clampBrowserWidth, validateBrowserBounds, isBrowserUrl, isNavigationUrl, isAllowedFrameNavigation } = require('../utils/internalBrowserPolicy');
const { createInternalBrowser } = require('../utils/internalBrowser');
const { browserAvailableWidth, shouldFoldSetupPanel, browserWidthMax, wideBrowserWidth, shouldWrapToastPhrase, shouldSeparateSidebars, shouldOverlayBrowser, MIN_TERMINAL_WIDTH } = require('../utils/internalBrowserLayout');

test('blob サブフレームは親オリジンと完全一致する場合だけ許可する', () => {
  const navigation = { url: 'blob:https://example.com/editor', isMainFrame: false, parentOrigin: 'https://example.com' };
  assert.equal(isAllowedFrameNavigation(navigation), true);
  for (const parentOrigin of ['https://other.example', 'http://example.com', 'https://example.com:444',
    'https://example.com/path', '', 'invalid', 'null', null, undefined]) {
    assert.equal(isAllowedFrameNavigation({ ...navigation, parentOrigin }), false);
  }
  assert.equal(isAllowedFrameNavigation({ ...navigation, isMainFrame: true }), false);
  assert.equal(isAllowedFrameNavigation({ ...navigation, url: 'blob:invalid' }), false);
  assert.equal(isAllowedFrameNavigation({ ...navigation, url: 'blob:null/editor' }), false);
  for (const url of ['http://example.com/frame', 'https://example.com/frame', HELP_URL]) {
    assert.equal(isAllowedFrameNavigation({ url, isMainFrame: false }), true);
  }
});

test('親フレームの origin getter が例外を投げても blob 移動を拒否する', () => {
  const { EventEmitter } = require('node:events');
  const browserSession = new EventEmitter();
  browserSession.webRequest = { onBeforeRequest() {}, onCompleted() {} };
  browserSession.setPermissionRequestHandler = () => {};
  browserSession.setPermissionCheckHandler = () => {};
  let contents;
  class FakeView {
    constructor() {
      contents = new EventEmitter();
      contents.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      contents.isLoading = () => false;
      contents.getURL = () => '';
      contents.setWindowOpenHandler = () => {};
      contents.close = () => {};
      this.webContents = contents;
    }
    setBounds() {}
  }
  const win = { isDestroyed: () => false, webContents: { send() {} }, contentView: { addChildView() {}, removeChildView() {} } };
  const browser = createInternalBrowser(win, { WebContentsView: FakeView, session: { fromPartition: () => browserSession } });
  try {
    browser.navigate('https://example.com');
    // 破棄済みフレームの getter を再現し、拒否処理まで到達することを確かめる。
    const event = { url: 'blob:https://example.com/editor', isMainFrame: false,
      frame: { parent: { get origin() { throw new Error('Render frame was disposed'); } } },
      blocked: false, preventDefault() { this.blocked = true; } };
    contents.emit('will-frame-navigate', event);
    assert.equal(event.blocked, true);
  } finally {
    browser.destroy();
  }
});

test('案内のハッシュを外部 URL に引き継ぎ、読み込み失敗は拒否する', async () => {
  const { EventEmitter } = require('node:events');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-help-browser-'));
  fs.writeFileSync(path.join(root, 'help.html'), '<html></html>');
  const documentPath = fs.realpathSync(path.join(root, 'help.html'));
  const browserSession = new EventEmitter();
  browserSession.webRequest = { onBeforeRequest() {}, onCompleted() {} };
  browserSession.setPermissionRequestHandler = () => {};
  browserSession.setPermissionCheckHandler = () => {};
  let contents;
  class FakeView {
    constructor() {
      contents = new EventEmitter();
      contents.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      contents.isLoading = () => false;
      contents.setWindowOpenHandler = () => {};
      contents.getURL = () => contents.currentUrl || '';
      contents.loadURL = () => Promise.reject(new Error('previous load aborted'));
      contents.close = () => {};
      this.webContents = contents;
    }
    setBounds() {}
  }
  const win = { isDestroyed: () => false, webContents: { send() {} }, contentView: { addChildView() {}, removeChildView() {} } };
  const browser = createInternalBrowser(win, { WebContentsView: FakeView, session: { fromPartition: () => browserSession }, helpDocumentPath: documentPath });
  try {
    const failedHelp = browser.openHelp();
    contents.emit('did-fail-load', {}, -3, 'aborted', 'https://example.com/previous', true);
    contents.emit('did-fail-load', {}, -105, 'failed', HELP_URL, true);
    await assert.rejects(failedHelp, /Help document load failed/);
    assert.equal(browser.externalUrl('failed'), require('node:url').pathToFileURL(documentPath).href);
    contents.currentUrl = `${HELP_URL}#section`;
    contents.emit('did-navigate', {}, `${HELP_URL}#section`);
    assert.equal(browser.externalUrl('current'), require('node:url').pathToFileURL(documentPath).href + '#section');
    assert.equal(browser.externalUrl('failed'), null);
  } finally {
    browser.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('案内の待機は前ページの中断を無視し、案内完了または破棄で解除する', async () => {
  const { EventEmitter } = require('node:events');
  const browserSession = new EventEmitter();
  browserSession.webRequest = { onBeforeRequest() {}, onCompleted() {} };
  browserSession.setPermissionRequestHandler = () => {};
  browserSession.setPermissionCheckHandler = () => {};
  let contents;
  class FakeView {
    constructor() {
      contents = new EventEmitter();
      contents.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      contents.isLoading = () => false;
      contents.setWindowOpenHandler = () => {};
      contents.getURL = () => contents.currentUrl || '';
      contents.loadURL = () => Promise.reject(new Error('previous load aborted'));
      contents.close = () => {};
      this.webContents = contents;
    }
    setBounds() {}
  }
  const win = { isDestroyed: () => false, webContents: { send() {} }, contentView: { addChildView() {}, removeChildView() {} } };
  const browser = createInternalBrowser(win, { WebContentsView: FakeView, session: { fromPartition: () => browserSession } });
  try {
    // 別 URL の中断と案内以外の完了は、案内の成否を決めない。
    const succeeded = browser.openHelp();
    contents.emit('did-fail-load', {}, -3, 'aborted', 'https://example.com/previous', true);
    contents.currentUrl = 'https://example.com/previous';
    contents.emit('did-finish-load');
    // 検索の常設リスナーに加え、案内待機のリスナーだけが残る。
    assert.equal(contents.listenerCount('did-finish-load'), 2);
    contents.currentUrl = `${HELP_URL}#section`;
    contents.emit('did-finish-load');
    assert.equal(await succeeded, true);
    // 案内待機を解除すると、検索の常設リスナーだけが残る。
    assert.equal(contents.listenerCount('did-finish-load'), 1);
    assert.equal(contents.listenerCount('destroyed'), 0);
    const destroyed = browser.openHelp();
    contents.emit('destroyed');
    await assert.rejects(destroyed, /destroyed/);
    assert.equal(contents.listenerCount('did-fail-load'), 0);
    assert.equal(contents.listenerCount('destroyed'), 0);
  } finally {
    browser.destroy();
  }
});

test('未確定の案内へ別ナビゲーションが割り込むと待機を解除する', async () => {
  const { EventEmitter } = require('node:events');
  const browserSession = new EventEmitter();
  browserSession.webRequest = { onBeforeRequest() {}, onCompleted() {} };
  browserSession.setPermissionRequestHandler = () => {};
  browserSession.setPermissionCheckHandler = () => {};
  let contents;
  class FakeView {
    constructor() {
      contents = new EventEmitter();
      contents.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      contents.isLoading = () => false;
      contents.getURL = () => contents.currentUrl || '';
      contents.setWindowOpenHandler = () => {};
      contents.loadURL = () => Promise.resolve();
      contents.close = () => {};
      this.webContents = contents;
    }
    setBounds() {}
  }
  const win = { isDestroyed: () => false, webContents: { send() {} }, contentView: { addChildView() {}, removeChildView() {} } };
  const browser = createInternalBrowser(win, { WebContentsView: FakeView, session: { fromPartition: () => browserSession } });
  try {
    const pending = browser.openHelp();
    browser.navigate('https://example.com/other');
    contents.currentUrl = 'https://example.com/other';
    contents.emit('did-stop-loading');
    await assert.rejects(Promise.race([pending, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 100))]), /Help document/);
    // 案内待機を解除すると、検索の常設リスナーだけが残る。
    assert.equal(contents.listenerCount('did-finish-load'), 1);
    assert.equal(contents.listenerCount('did-fail-load'), 0);
    assert.equal(contents.listenerCount('did-stop-loading'), 1);
    // HTTP navigation installs a persistent CDP destruction watcher.
    assert.equal(contents.listenerCount('destroyed'), 1);
  } finally {
    browser.destroy();
  }
});

test('読み込み中の案内を開き直しても中断を失敗としない', async () => {
  const { EventEmitter } = require('node:events');
  const browserSession = new EventEmitter();
  browserSession.webRequest = { onBeforeRequest() {}, onCompleted() {} };
  browserSession.setPermissionRequestHandler = () => {};
  browserSession.setPermissionCheckHandler = () => {};
  let contents;
  class FakeView {
    constructor() {
      contents = new EventEmitter();
      contents.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      contents.isLoading = () => false;
      contents.getURL = () => contents.currentUrl || '';
      contents.setWindowOpenHandler = () => {};
      contents.loadURL = () => Promise.resolve();
      contents.close = () => {};
      this.webContents = contents;
    }
    setBounds() {}
  }
  const win = { isDestroyed: () => false, webContents: { send() {} }, contentView: { addChildView() {}, removeChildView() {} } };
  const browser = createInternalBrowser(win, { WebContentsView: FakeView, session: { fromPartition: () => browserSession } });
  try {
    const first = browser.openHelp();
    contents.currentUrl = HELP_URL;
    contents.emit('did-navigate', {}, HELP_URL);
    const second = browser.openHelp();
    contents.emit('did-fail-load', {}, -3, 'aborted', HELP_URL, true);
    contents.emit('did-stop-loading');
    assert.equal(await first, true);
    assert.equal(await second, true);
    // 案内待機を解除すると、検索の常設リスナーだけが残る。
    assert.equal(contents.listenerCount('did-finish-load'), 1);
    assert.equal(contents.listenerCount('did-fail-load'), 0);
    assert.equal(contents.listenerCount('did-stop-loading'), 1);
    assert.equal(contents.listenerCount('destroyed'), 0);
  } finally {
    browser.destroy();
  }
});

test('専用 persist パーティションと HTTP(S) URL の制限', () => {
  assert.equal(PARTITION, 'persist:vk-terminals-internal-browser');
  assert.equal(isBrowserUrl('https://github.com/login'), true);
  assert.equal(isBrowserUrl('http://example.com'), true);
  assert.equal(isBrowserUrl('file:///etc/passwd'), false);
  assert.equal(isBrowserUrl('javascript:alert(1)'), false);
});

test('固定案内 URL のみページ遷移で受け付ける', () => {
  assert.equal(isBrowserUrl(HELP_URL), false);
  assert.equal(isNavigationUrl(HELP_URL), true);
  assert.equal(isHelpUrl(HELP_URL + '#section'), true);
  for (const url of [HELP_URL + '?x=1', HELP_URL + 'other', 'vk-terminals-help://other/', 'vk-terminals-help://guide/../', 'file:///tmp/help.html']) {
    assert.equal(isHelpUrl(url), false);
    assert.equal(isNavigationUrl(url), false);
  }
});

test('アプリから開く URL だけ長さを制限する', () => {
  const longUrl = `https://example.com/${'a'.repeat(2048)}`;
  assert.equal(isBrowserUrl(longUrl), false);
  assert.equal(isNavigationUrl(longUrl), true);
  assert.equal(isNavigationUrl('file:///tmp/test'), false);
});

test('幅は既定値とペイン残幅でクランプする', () => {
  assert.equal(clampBrowserWidth(NaN, 1400), 630);
  assert.equal(clampBrowserWidth(100, 1400), 360);
  assert.equal(clampBrowserWidth(1500, 800), 480);
});

test('ペインの列数に応じて見出しの操作幅を確保する', () => {
  assert.equal(browserWidthMax(1400, 2), 856);
  assert.equal(clampBrowserWidth(750, 1100, 2), 556);
  assert.equal(clampBrowserWidth(750, 1100, 3), 360);
  assert.equal(clampBrowserWidth(750, 800, 3), 360);
});

test('ウィンドウ全体からトースト用の 96px を残す', () => {
  assert.equal(browserWidthMax(1400, 2, 1400), 856);
  assert.equal(browserWidthMax(600, 1, 600), 360);
  assert.equal(browserWidthMax(570, 1, 600), 360);
  assert.equal(browserWidthMax(370, 1, 450), 354);
  assert.equal(clampBrowserWidth(750, 370, 1, 450), 354);
  assert.equal(browserWidthMax(455, 1, 455), 359);
  assert.equal(browserWidthMax(456, 1, 456), 360);
  assert.equal(browserWidthMax(360, 1, 600, MIN_TERMINAL_WIDTH), 40);
});

test('広く表示はペイン用の幅もトースト用の 96px も残さず、使用可能幅をそのまま使う', () => {
  // 左サイドバーを開いているときは、サイドバーを除いた使用可能幅をそのまま使う。
  assert.equal(wideBrowserWidth(1100), 1100);
  // 左サイドバーを閉じているときも 96px を残さない（トーストは右下に出してページを詰める。issue #613）。
  assert.equal(wideBrowserWidth(1400), 1400);
  // ペインを何列並べていても、通常時の上限（列数 × 272px の予約）より広い。
  assert.ok(wideBrowserWidth(1400) > browserWidthMax(1400, 3, 1400));
  // 小数と負の値は丸めて 0 未満にしない。
  assert.equal(wideBrowserWidth(1100.7), 1100);
  assert.equal(wideBrowserWidth(-5), 0);
});

test('トーストを置ける幅が 200px 未満のときだけ語句を折り返す', () => {
  assert.equal(shouldWrapToastPhrase(600, 368), false);
  assert.equal(shouldWrapToastPhrase(600, 369), true);
  assert.equal(shouldWrapToastPhrase(450, clampBrowserWidth(750, 370, 1, 450)), true);
  assert.equal(shouldWrapToastPhrase(1400, clampBrowserWidth(750, 1400)), false);
});

test('ブラウザ操作幅と中央ペインを横並びにできない極狭幅では全面表示する', () => {
  assert.equal(shouldOverlayBrowser(559), true);
  assert.equal(shouldOverlayBrowser(560), false);
});

test('パネルの最小幅とペイン幅を一度だけ確保する', () => {
  assert.equal(browserAvailableWidth(1400, 0), 1400);
  assert.equal(browserWidthMax(1400, 1, 1400, 320), 1080);
  assert.equal(clampBrowserWidth(NaN, 1400, 1, 1400, 320), 630);
  assert.equal(browserAvailableWidth(1000, 330, [240]), 430);
  assert.equal(shouldFoldSetupPanel(1000, 330, 320, 240), true);
  assert.equal(shouldFoldSetupPanel(1400, 0, 320, 240, 1, true), false);
  assert.equal(shouldFoldSetupPanel(1920, 330, 320, 240, 1, true), false);
  assert.equal(shouldFoldSetupPanel(600, 0, 320, 240, 1, true), true);
  assert.equal(shouldFoldSetupPanel(1920, 0, 320, 240, 1, true), false);
  assert.equal(shouldFoldSetupPanel(999, 0, 320, 240, 1, false), true);
  assert.equal(shouldFoldSetupPanel(1000, 0, 320, 240, 1, false), false);
});

test('左右の排他処理後にセットアップの配置とブラウザ幅を決め、中央320pxを残す', () => {
  // app.js と同じ順序で、左右排他 → 帯判定 → 横並び幅の控除 → 表示幅を計算する。
  // 左を手動で開いたときの右の閉鎖・保存幅の維持は renderer テストでも検証する。
  const layout = ({ root, left = 300, browserOpen = true, panel = true, overlay = false, columns = 1, preferred = NaN }) => {
    const sidebarWidth = browserOpen && shouldSeparateSidebars(root, left) ? 0 : left;
    const fold = panel && shouldFoldSetupPanel(root, sidebarWidth, MIN_TERMINAL_WIDTH, 240, columns, browserOpen);
    const mode = !panel ? 'none' : fold ? (overlay ? 'overlay' : 'band') : 'side';
    const available = browserAvailableWidth(root, sidebarWidth, mode === 'side' ? [240] : []);
    const width = browserOpen ? clampBrowserWidth(preferred, available, columns, root, MIN_TERMINAL_WIDTH) : 0;
    return { sidebarWidth, mode, width, terminalWidth: available - width };
  };
  const cases = [
    // 旧モデルの「左330pxとブラウザ258pxの併存」にはならない。
    [{ root: 600, left: 330 }, { sidebarWidth: 0, mode: 'band', width: 280, terminalWidth: 320 }],
    [{ root: 600, overlay: true }, { sidebarWidth: 0, mode: 'overlay', width: 280, terminalWidth: 320 }],
    [{ root: 600, panel: false }, { sidebarWidth: 0, mode: 'none', width: 280, terminalWidth: 320 }],
    // 左300pxでは980pxが左右併存の境界。パネルの帯判定とは一致しない。
    [{ root: 979 }, { sidebarWidth: 0, mode: 'side', width: 419, terminalWidth: 320 }],
    [{ root: 980 }, { sidebarWidth: 300, mode: 'band', width: 360, terminalWidth: 320 }],
    [{ root: 1000, left: 330 }, { sidebarWidth: 0, mode: 'side', width: 440, terminalWidth: 320 }],
    // 左300px・1列のパネル横並び境界は1220px、2列なら1444px。
    [{ root: 1219 }, { sidebarWidth: 300, mode: 'band', width: 480, terminalWidth: 439 }],
    [{ root: 1220 }, { sidebarWidth: 300, mode: 'side', width: 360, terminalWidth: 320 }],
    [{ root: 1443, columns: 2 }, { sidebarWidth: 300, mode: 'band', width: 514, terminalWidth: 629 }],
    [{ root: 1444, columns: 2 }, { sidebarWidth: 300, mode: 'side', width: 360, terminalWidth: 544 }],
    [{ root: 1400, left: 0 }, { sidebarWidth: 0, mode: 'side', width: 522, terminalWidth: 638 }],
    [{ root: 1400, left: 0, panel: false }, { sidebarWidth: 0, mode: 'none', width: 630, terminalWidth: 770 }],
    // ブラウザを閉じると左右排他を行わず、root幅1000pxで帯を判定する。
    [{ root: 999, browserOpen: false }, { sidebarWidth: 300, mode: 'band', width: 0, terminalWidth: 699 }],
    [{ root: 999, browserOpen: false, overlay: true }, { sidebarWidth: 300, mode: 'overlay', width: 0, terminalWidth: 699 }],
    [{ root: 1000, browserOpen: false }, { sidebarWidth: 300, mode: 'side', width: 0, terminalWidth: 460 }],
    [{ root: 1000, browserOpen: false, panel: false }, { sidebarWidth: 300, mode: 'none', width: 0, terminalWidth: 700 }],
  ];
  for (const [input, expected] of cases) {
    const actual = layout(input);
    assert.deepEqual(actual, expected, JSON.stringify(input));
    assert.ok(actual.terminalWidth >= MIN_TERMINAL_WIDTH, JSON.stringify(input));
  }
  // 保存幅を変えても排他・帯判定は変わらず、狭幅では中央の幅を優先する。
  for (const preferred of [NaN, 360, 720]) {
    assert.deepEqual(layout({ root: 600, preferred }), cases[0][1]);
    assert.deepEqual(layout({ root: 980, preferred }), cases[4][1]);
    assert.equal(layout({ root: 1220, preferred }).mode, 'side');
  }
});

test('WebContentsView の座標は有限なウィンドウ内の矩形だけを受け入れる', () => {
  const windowBounds = { width: 800, height: 600 };
  assert.deepEqual(validateBrowserBounds({ x: 400, y: 40, width: 400, height: 560 }, windowBounds), { x: 400, y: 40, width: 400, height: 560 });
  assert.equal(validateBrowserBounds({ x: 400, y: 40, width: 402, height: 560 }, windowBounds), null);
  assert.equal(validateBrowserBounds({ x: NaN, y: 40, width: 400, height: 560 }, windowBounds), null);
  assert.equal(validateBrowserBounds({ x: -1, y: 40, width: 400, height: 560 }, windowBounds), null);
  assert.equal(validateBrowserBounds({ x: 799, y: 599, width: 3, height: 1 }, windowBounds), null);
  assert.equal(validateBrowserBounds({ x: 1, y: 1, width: -1, height: 1 }, windowBounds), null);
  assert.equal(validateBrowserBounds({ x: 1, y: 1, width: Infinity, height: 1 }, windowBounds), null);
  assert.equal(validateBrowserBounds({ x: 1, y: 1, width: 1, height: 1 }, { width: NaN, height: 600 }), null);
});

test('右端と下端の 1px 以下のはみ出しだけをウィンドウ内へ収める', () => {
  const windowBounds = { width: 1200, height: 800 };
  assert.deepEqual(validateBrowserBounds({ x: 840.6, y: 440.6, width: 359.6, height: 359.6 }, windowBounds),
    { x: 841, y: 441, width: 359, height: 359 });
  assert.equal(validateBrowserBounds({ x: 840.6, y: 440.6, width: 360.9, height: 359.6 }, windowBounds), null);
  assert.equal(validateBrowserBounds({ x: 840.6, y: 440.6, width: 359.6, height: 360.9 }, windowBounds), null);
});

test('拡大表示で右端と下端に接する小数の矩形をウィンドウ内へ収める', () => {
  const windowBounds = { width: 800, height: 600 };
  const zoom = 1.1;
  const rect = {
    x: 455 * zoom, y: 455 * zoom,
    width: (windowBounds.width / zoom - 455) * zoom,
    height: (windowBounds.height / zoom - 455) * zoom,
  };
  assert.deepEqual(validateBrowserBounds(rect, windowBounds), { x: 501, y: 501, width: 299, height: 99 });
});

test('専用ビューの遷移と権限、ダウンロード、確定 URL を制御する', async () => {
  const { EventEmitter } = require('node:events');
  const sent = [];
  const browserSession = new EventEmitter();
  browserSession.webRequest = {
    onBeforeRequest(handler) { browserSession.request = handler; },
    onCompleted(handler) { browserSession.completed = handler; },
  };
  browserSession.setPermissionRequestHandler = handler => { browserSession.permissionRequest = handler; };
  browserSession.setPermissionCheckHandler = handler => { browserSession.permissionCheck = handler; };
  const history = { canGoBack: () => false, canGoForward: () => false, goBack() { contents.emit('did-start-navigation', {}, 'https://example.com/back', false, true); }, goForward() { contents.emit('did-start-navigation', {}, 'https://example.com/forward', false, true); } };
  let contents;
  class FakeView {
    constructor(options) {
      assert.equal(options.webPreferences.sandbox, true);
      contents = new EventEmitter();
      contents.id = 42;
      contents.navigationHistory = history;
      contents.isLoading = () => false;
      installBrowserLoad(contents);
      contents.setWindowOpenHandler = handler => { contents.openHandler = handler; };
      contents.close = () => {};
      this.webContents = contents;
    }
    setBounds() {}
  }
  const win = {
    isDestroyed: () => false,
    webContents: { send: (...args) => sent.push(args) },
    contentView: { addChildView() {}, removeChildView() {} },
    getContentBounds: () => ({ width: 1000, height: 800 }),
  };
  let dialogChoice = 1;
  const browser = createInternalBrowser(win, {
    WebContentsView: FakeView,
    session: { fromPartition: () => browserSession },
    dialog: { showMessageBoxSync(parent, options) { assert.equal(parent, win); assert.equal(options.defaultId, 1); assert.equal(options.cancelId, 1); assert.equal(options.message, 'このページを離れますか？'); assert.equal(options.detail, '入力中の内容は保存されない可能性があります。'); return dialogChoice; } },
  });
  browserSession.permissionRequest(null, 'camera', allowed => assert.equal(allowed, false));
  assert.equal(browserSession.permissionCheck(), false);
  browserSession.request({ resourceType: 'mainFrame', url: 'file:///tmp/a' }, result => assert.deepEqual(result, { cancel: true }));
  browserSession.request({ resourceType: 'mainFrame', url: 'https://example.com' }, result => assert.deepEqual(result, { cancel: false }));
  assert.equal(browser.externalUrl('other'), null);
  assert.equal(browser.externalUrl('current'), null);
  assert.equal(browser.action('reload'), false);
  assert.equal(browser.navigate('file:///tmp/unsafe', true), false);
  assert.equal(browser.action('reload'), false);
  assert.equal(browser.navigate('https://example.com/first'), true);
  assert.equal(sent.at(-1)[1].navigationRequestId, null);
  assert.equal(sent.at(-1)[1].url, '');
  assert.equal(sent.at(-1)[1].navigationResult, null);
  await contents.complete('https://example.com/first');
  assert.equal(sent.at(-1)[1].url, 'https://example.com/first');
  assert.equal(sent.at(-1)[1].navigationResult, 'completed');
  contents.emit('did-navigate-in-page', {}, 'https://evil.example/', false);
  assert.equal(sent.at(-1)[1].url, 'https://example.com/first');
  contents.commitInPage('https://example.com/first#part');
  assert.equal(sent.at(-1)[1].url, 'https://example.com/first#part');
  assert.equal(sent.at(-1)[1].pendingUrl, '');
  assert.equal(sent.at(-1)[1].navigationResult, 'completed');
  // WordPress の本文 iframe は、実際の親フレームと同じオリジンの blob だけ許可する。
  const blobUrl = 'blob:http://localhost:8888/editor';
  for (const [url, isMainFrame, parentOrigin, allowed] of [
    [blobUrl, false, 'http://localhost:8888', true],
    [blobUrl, false, 'http://localhost:9999', false],
    [blobUrl, true, 'http://localhost:8888', false],
    [blobUrl, undefined, 'http://localhost:8888', false],
    [blobUrl, false, undefined, false],
    [blobUrl, false, 'null', false],
    [blobUrl, false, 'invalid', false],
    ['blob:null/editor', false, 'null', false],
    ['blob:invalid', false, 'http://localhost:8888', false],
    ['http://example.com/frame', false, undefined, true],
    ['https://example.com/frame', false, undefined, true],
    ['data:text/html,test', false, 'http://localhost:8888', false],
  ]) {
    const event = { url, isMainFrame, frame: { parent: { origin: parentOrigin } },
      blocked: false, preventDefault() { this.blocked = true; } };
    contents.emit('will-frame-navigate', event);
    assert.equal(event.blocked, !allowed, `frame navigation: ${url}, main=${isMainFrame}, parent=${parentOrigin}`);
  }
  const missingFrame = { url: blobUrl, isMainFrame: false, preventDefault() { this.blocked = true; } };
  contents.emit('will-frame-navigate', missingFrame);
  assert.equal(missingFrame.blocked, true);
  for (const name of ['will-navigate', 'will-redirect']) {
    const event = { url: blobUrl, preventDefault() { this.blocked = true; } };
    contents.emit(name, event);
    assert.equal(event.blocked, true);
  }
  browserSession.request({ resourceType: 'mainFrame', url: blobUrl }, result => assert.deepEqual(result, { cancel: true }));
  browserSession.request({ resourceType: 'subFrame', url: blobUrl }, result => assert.deepEqual(result, { cancel: false }));
  assert.deepEqual(contents.openHandler({ url: blobUrl }), { action: 'deny' });
  const blocked = { url: 'file:///tmp/a', preventDefault() { this.blocked = true; } };
  contents.emit('will-navigate', blocked);
  assert.equal(blocked.blocked, true);
  contents.emit('will-redirect', blocked);
  assert.equal(blocked.blocked, true);
  assert.deepEqual(contents.openHandler({ url: 'file:///tmp/a' }), { action: 'deny' });
  // ページ起点の遷移を同じタブで続ける（新しいタブの要求は tests/internalBrowserTabs.test.js で確かめる）。
  browser.navigate('https://example.com/failed', true);
  await flushBrowserLoads();
  assert.equal(contents.requestedUrl, 'https://example.com/failed');
  assert.equal(sent.at(-1)[1].url, 'https://example.com/first#part');
  await contents.fail(-105, 'https://example.com/failed');
  assert.equal(sent.at(-1)[1].failedUrl, 'https://example.com/failed');
  assert.equal(sent.at(-1)[1].navigationResult, 'failed');
  // An uncorrelated unsafe failure cannot replace the failed HTTP operation.
  contents.emit('did-fail-load', {}, -105, 'failed', 'file:///tmp/unsafe', true);
  assert.equal(sent.at(-1)[1].failedUrl, 'https://example.com/failed');
  assert.equal(browser.action('reload'), true);
  assert.equal(contents.requestedUrl, 'https://example.com/failed');
  await contents.fail(-105, 'https://example.com/failed');
  contents.emit('did-start-loading');
  assert.equal(sent.at(-1)[1].failedUrl, 'https://example.com/failed');
  contents.emit('will-navigate', { url: 'https://example.com/failed' });
  contents.startNative('https://example.com/failed', 'native-failed-retry');
  assert.equal(sent.at(-1)[1].failedUrl, '');
  assert.equal(sent.at(-1)[1].navigationResult, null);
  contents.commitDocument('https://example.com/failed', 'native-failed-retry');
  contents.loadDocument('native-failed-retry');
  assert.equal(sent.at(-1)[1].url, 'https://example.com/failed');
  assert.equal(sent.at(-1)[1].failedUrl, '');
  contents.emit('did-fail-load', {}, -3, 'aborted', 'https://example.com/failed', true);
  assert.equal(sent.at(-1)[1].failedUrl, '');
  contents.emit('will-navigate', { url: 'https://github.com/missing' });
  contents.startNative('https://github.com/missing', 'native-404');
  contents.respond('native-404', 'https://github.com/missing', 404);
  contents.commitDocument('https://github.com/missing', 'native-404');
  contents.loadDocument('native-404');
  assert.equal(sent.at(-1)[1].github404Url, 'https://github.com/missing');
  contents.emit('did-start-loading');
  assert.equal(sent.at(-1)[1].github404Url, 'https://github.com/missing');
  contents.emit('will-navigate', { url: 'https://github.com/next' });
  assert.equal(sent.at(-1)[1].github404Url, '');
  let allowed = false;
  contents.emit('will-prevent-unload', { preventDefault() { allowed = true; } });
  assert.equal(allowed, false);
  assert.equal(sent.at(-1)[1].navigationResult, 'cancelled');
  dialogChoice = 0;
  contents.emit('will-prevent-unload', { preventDefault() { allowed = true; } });
  assert.equal(allowed, true);
  let canceled = false;
  await flushBrowserLoads();
  browser.setSessionOpen(true);
  browser.setVisible(true);
  browserSession.emit('will-download', { preventDefault() { canceled = true; } }, {});
  assert.equal(canceled, true);
  assert.equal(sent.at(-1)[0], 'internal-browser:download');
  assert.deepEqual(sent.at(-1)[1], { status: 'failed', filename: 'download' });
  browser.navigate('https://example.com/download', false, 7);
  await flushBrowserLoads();
  await contents.download();
  assert.equal(sent.at(-1)[1].navigationResult, 'download-started');
  for (const action of ['back', 'forward']) {
    browser.navigate(`https://example.com/${action}`);
    await flushBrowserLoads();
    browserSession.emit('will-download', { preventDefault() {} }, { getURLChain: () => [`https://example.com/${action}`] });
    await contents.download();
    history[`canGo${action[0].toUpperCase()}${action.slice(1)}`] = () => true;
    browser.action(action);
  }
  browser.navigate('https://example.com/next');
  const beforeInvalidOpen = sent.length;
  assert.equal(browser.navigate('file:///tmp/blocked', false, 9), false);
  assert.equal(browser.navigate('https://example.com/blocked', false, 0), false);
  assert.equal(sent.length, beforeInvalidOpen);
  browser.navigate('https://example.com/redirect', false, 8);
  contents.emit('did-start-navigation', {}, 'https://example.com/redirect', false, true);
  contents.emit('will-redirect', { url: 'https://example.com/redirected', preventDefault() { throw new Error('unexpected block'); } });
  contents.emit('did-start-navigation', {}, 'https://example.com/redirected', false, true);
  assert.equal(sent.at(-1)[1].navigationRequestId, 8);
  await contents.complete('https://example.com/redirected');
  assert.equal(sent.at(-1)[1].navigationRequestId, 8);
  assert.equal(sent.at(-1)[1].navigationResult, 'completed');
  contents.emit('will-navigate', { url: 'https://example.com/page-link' });
  contents.emit('did-start-navigation', {}, 'https://example.com/page-link', false, true);
  assert.equal(sent.at(-1)[1].navigationRequestId, null);

  // B の保留中に届いた A の終了イベントは、B の結果へ流用しない。
  contents.emit('did-navigate', {}, 'https://old.example/page');
  browser.navigate('https://bücher.example:443/next?q=1#part', false, 10);
  const pendingB = sent.at(-1)[1].pendingUrl;
  contents.emit('did-navigate-in-page', {}, 'https://old.example/page#changed', true);
  assert.equal(sent.at(-1)[1].url, 'https://example.com/redirected');
  assert.equal(sent.at(-1)[1].pendingUrl, pendingB);
  assert.equal(sent.at(-1)[1].navigationRequestId, 10);
  assert.equal(sent.at(-1)[1].navigationResult, null);
  contents.emit('did-fail-load', {}, -105, 'old failure', 'https://old.example/page', true);
  assert.equal(sent.at(-1)[1].pendingUrl, pendingB);
  assert.equal(sent.at(-1)[1].failedUrl, '');
  contents.emit('did-navigate', {}, 'https://old.example/page');
  assert.equal(sent.at(-1)[1].navigationResult, null);
  assert.equal(sent.at(-1)[1].navigationRequestId, 10);
  contents.emit('did-fail-load', {}, -105, 'bad url', 'invalid', true);
  assert.equal(sent.at(-1)[1].pendingUrl, pendingB);
  contents.emit('did-start-navigation', {}, 'https://xn--bcher-kva.example/next?q=1#part', false, true);
  await contents.complete('https://xn--bcher-kva.example/next?q=1#part');
  assert.equal(sent.at(-1)[1].navigationResult, 'completed');
  assert.equal(sent.at(-1)[1].navigationRequestId, 10);

  browser.navigate('https://example.com/source', false, 11);
  contents.emit('will-redirect', { url: 'https://old.example/redirect', isMainFrame: true, preventDefault() { throw new Error('unexpected block'); } });
  contents.emit('did-navigate', {}, 'https://old.example/redirect');
  assert.equal(sent.at(-1)[1].pendingUrl, 'https://example.com/source');
  assert.equal(sent.at(-1)[1].navigationResult, null);
  contents.emit('did-start-navigation', {}, 'https://example.com/source', false, true);
  contents.emit('will-redirect', { url: 'https://example.com/subframe', isMainFrame: false, preventDefault() { throw new Error('unexpected block'); } });
  contents.emit('did-navigate', {}, 'https://example.com/subframe');
  assert.equal(sent.at(-1)[1].navigationResult, null);
  contents.emit('will-redirect', { url: 'https://example.com/target?x=1', preventDefault() { throw new Error('unexpected block'); } });
  contents.emit('did-fail-load', {}, -105, 'old failure', 'https://old.example/page', true);
  assert.equal(sent.at(-1)[1].navigationResult, null);
  await contents.complete('https://example.com/target?x=1');
  assert.equal(sent.at(-1)[1].navigationResult, 'completed');
  assert.equal(sent.at(-1)[1].navigationRequestId, 11);
  browser.navigate('https://example.com/failing?q=2', false, 12);
  contents.emit('did-fail-load', {}, -105, 'old failure', 'https://old.example/page', true);
  assert.equal(sent.at(-1)[1].navigationResult, null);
  await contents.fail(-105, 'HTTPS://EXAMPLE.COM:443/failing?q=2');
  assert.equal(sent.at(-1)[1].navigationResult, 'failed');
  assert.equal(sent.at(-1)[1].navigationRequestId, 12);
});

test('ブラウザ IPC はメインウィンドウのメインフレームだけを受け付ける', () => {
  const { isInternalBrowserSender } = require('../utils/internalBrowserSender');
  const frame = {};
  const contents = { mainFrame: frame };
  const win = { isDestroyed: () => false, webContents: contents };
  assert.equal(isInternalBrowserSender({ sender: contents, senderFrame: frame }, win), true);
  assert.equal(isInternalBrowserSender({ sender: contents, senderFrame: {} }, win), false);
  assert.equal(isInternalBrowserSender({ sender: {}, senderFrame: frame }, win), false);
  assert.equal(isInternalBrowserSender({ sender: contents, senderFrame: frame }, null), false);
  assert.equal(isInternalBrowserSender({ sender: contents, senderFrame: frame }, { ...win, isDestroyed: () => true }), false);
});

test('open IPC は sender と正の安全な request ID を検証し、URL-only を許可する', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../main.js'), 'utf8');
  const handlerSource = source.match(/ipcMain\.handle\('internal-browser:open',[\s\S]*?\n\}\);/)?.[0];
  assert.ok(handlerSource);
  let handler;
  const calls = [];
  require('node:vm').runInNewContext(handlerSource, {
    ipcMain: { handle(_channel, callback) { handler = callback; } },
    isInternalBrowserSender: event => event.allowed === true,
    internalBrowser: { navigate(...args) { calls.push(args); return true; } },
    Number,
  });
  assert.equal(handler({ allowed: false }, 'https://example.com', 1), false);
  for (const id of [null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    assert.equal(handler({ allowed: true }, 'https://example.com', id), false);
  }
  assert.equal(calls.length, 0);
  assert.equal(handler({ allowed: true }, 'https://example.com'), true);
  assert.equal(handler({ allowed: true }, 'https://example.com', 1), true);
  assert.equal(handler({ allowed: true }, 'https://example.com', Number.MAX_SAFE_INTEGER), true);
  // tabId は省略時も含めてそのまま internalBrowser へ渡し、番号の検証は internalBrowser 側で行う。
  assert.equal(handler({ allowed: true }, 'https://example.com', 1, 2), true);
  // vm の中で作った引数オブジェクトは別 realm のため、比較できる形に直してから比べる。
  assert.deepEqual(calls.map(([url, fromPage, requestId, options]) => [url, fromPage, requestId, { ...options }]), [
    ['https://example.com', false, undefined, { tabId: undefined }],
    ['https://example.com', false, 1, { tabId: undefined }],
    ['https://example.com', false, Number.MAX_SAFE_INTEGER, { tabId: undefined }],
    ['https://example.com', false, 1, { tabId: 2 }],
  ]);
});

test('開き先メニューは単一の通常クリックだけを受け付ける', () => {
  const { shouldShowBrowserChoice } = require('../renderer/internalBrowserChoicePolicy');
  assert.equal(shouldShowBrowserChoice({ button: 0, detail: 1 }, false), true);
  for (const event of [{ button: 1, detail: 1 }, { button: 2, detail: 1 }, { button: 0, detail: 2 }]) {
    assert.equal(shouldShowBrowserChoice(event, false), false);
  }
  assert.equal(shouldShowBrowserChoice({ button: 0, detail: 1 }, true), false);
});

test('非表示とモーダル中はビューを外し、再表示では同じビューを戻す', () => {
  const { EventEmitter } = require('node:events');
  const browserSession = new EventEmitter();
  browserSession.webRequest = { onBeforeRequest() {}, onCompleted() {} };
  browserSession.setPermissionRequestHandler = () => {};
  browserSession.setPermissionCheckHandler = () => {};
  const calls = [];
  let focused = true;
  let windowFocused = true;
  class FakeView {
    constructor() {
      this.webContents = new EventEmitter();
      installBrowserLoad(this.webContents);
      this.webContents.isLoading = () => false;
      this.webContents.isFocused = () => focused;
      this.webContents.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.close = () => {};
    }
    setBounds(rect) { calls.push(['bounds', rect]); }
  }
  const win = { isDestroyed: () => false, isFocused: () => windowFocused, webContents: { send() {}, focus() { calls.push(['focus']); } }, getContentBounds: () => ({ width: 1000, height: 800 }), contentView: {
    addChildView(view) { calls.push(['add', view]); }, removeChildView(view) { calls.push(['remove', view]); },
  } };
  const browser = createInternalBrowser(win, { WebContentsView: FakeView, session: { fromPartition: () => browserSession } });
  browser.setBounds({ x: 500, y: 40, width: 480, height: 700 });
  browser.setVisible(true);
  browser.navigate('https://example.com');
  const view = calls.find(call => call[0] === 'add')[1];
  browser.setVisible(false);
  assert.deepEqual(calls.slice(-2), [['remove', view], ['focus']]);
  focused = true;
  windowFocused = false;
  browser.setVisible(true);
  browser.setVisible(false);
  assert.deepEqual(calls.at(-1), ['remove', view]);
  focused = false;
  browser.setVisible(true);
  assert.deepEqual(calls.at(-1), ['add', view]);
  browser.setModalCount(1);
  assert.deepEqual(calls.at(-1), ['remove', view]);
  browser.setModalCount(0);
  assert.deepEqual(calls.at(-1), ['add', view]);
  assert.deepEqual(calls.at(-2), ['bounds', { x: 500, y: 40, width: 480, height: 700 }]);
});

test('案内の外部IPCはsenderを検証し、mainで解決したURLだけを開く', async () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../main.js'), 'utf8');
  const handlerSource = source.match(/ipcMain\.handle\('internal-browser:external',[\s\S]*?\n\}\);/)?.[0];
  assert.ok(handlerSource);
  let handler;
  const opened = [];
  const requested = [];
  require('node:vm').runInNewContext(handlerSource, {
    ipcMain: { handle(_channel, callback) { handler = callback; } },
    isInternalBrowserSender: event => event.allowed === true,
    internalBrowser: { externalUrl(source) { requested.push(source); return source === 'current' ? 'file:///safe/help.html#section' : null; } },
    electronShell: { async openExternal(url) { opened.push(url); } },
  });
  assert.equal(await handler({ allowed: false }, 'current'), false);
  assert.deepEqual(requested, []);
  assert.equal(await handler({ allowed: true }, 'file:///unsafe'), false);
  assert.equal(await handler({ allowed: true }, 'failed'), false);
  assert.equal(await handler({ allowed: true }, 'current'), true);
  assert.deepEqual(opened, ['file:///safe/help.html#section']);
});
