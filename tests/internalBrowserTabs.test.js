'use strict';
// アプリ内ブラウザをタブ単位に分けた作り（issue #643）の検証。
// タブの追加・選択、表示するページの付け替え、タブ番号つきの IPC 操作、
// タブ全体で通しの操作番号、ダウンロード案内のタブへの振り分けを確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createInternalBrowser } = require('../utils/internalBrowser');
const { installBrowserLoad, flushBrowserLoads } = require('./helpers/browserLoad');

function setup({ fetchFavicon, ...deps } = {}) {
  const sent = [];
  const calls = [];
  const views = [];
  const session = new EventEmitter();
  session.setPermissionRequestHandler = () => {};
  session.setPermissionCheckHandler = () => {};
  session.webRequest = {
    onBeforeRequest(listener) { session.beforeRequest = listener; },
    onHeadersReceived(listener) { session.headersReceived = listener; },
    onCompleted(listener) { session.completed = listener; },
    onErrorOccurred(listener) { session.errorOccurred = listener; },
  };
  class View {
    constructor() {
      const contents = new EventEmitter();
      installBrowserLoad(contents);
      contents.isLoading = () => false;
      contents.isFocused = () => false;
      contents.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
      contents.setWindowOpenHandler = handler => { contents.openHandler = handler; };
      contents.closed = false;
      contents.close = () => { contents.closed = true; };
      this.webContents = contents;
      views.push(this);
    }
    setBounds(rect) { calls.push(['bounds', this, rect]); }
  }
  const win = {
    isDestroyed: () => false,
    isFocused: () => true,
    getContentBounds: () => ({ width: 1000, height: 800 }),
    webContents: { send(channel, payload) { sent.push({ channel, payload }); }, focus() {} },
    contentView: {
      addChildView(view) { calls.push(['add', view]); },
      removeChildView(view) { calls.push(['remove', view]); },
    },
  };
  const browser = createInternalBrowser(win, {
    WebContentsView: View, session: { fromPartition: () => session }, dialog: { showMessageBoxSync: () => 1 },
    fetchFavicon: fetchFavicon || (async () => ''), ...deps,
  });
  const states = () => sent.filter(entry => entry.channel === 'internal-browser:state').map(entry => entry.payload);
  const tabLists = () => sent.filter(entry => entry.channel === 'internal-browser:tabs').map(entry => entry.payload);
  return { browser, win, session, sent, calls, views, states, tabLists };
}

test('作成時はタブ 1 つを選んだ状態で始まり、状態にタブ番号と選択中かを載せる', () => {
  const { browser, states } = setup();
  // 作成直後のタブ一覧と選んでいるタブ
  assert.deepEqual(browser.getTabIds(), [1]);
  assert.equal(browser.getActiveTabId(), 1);
  // tabId を省略した遷移は選んでいるタブに入る
  assert.equal(browser.navigate('https://example.com/a', false, 1), true);
  assert.equal(states().at(-1).tabId, 1);
  assert.equal(states().at(-1).active, true);
});

test('タブを足しても選択は変わらず、選び直すと表示するページを付け替えて状態を送り直す', async () => {
  const { browser, calls, views, states } = setup();
  browser.setBounds({ x: 500, y: 40, width: 480, height: 700 });
  browser.setVisible(true);
  browser.navigate('https://example.com/first', false, 1);
  const [firstView] = views;
  assert.deepEqual(calls.filter(call => call[0] === 'add'), [['add', firstView]]);

  // 足したタブは末尾に並び、選ばれない
  const secondId = browser.addTab();
  assert.equal(secondId, 2);
  assert.deepEqual(browser.getTabIds(), [1, 2]);
  assert.equal(browser.getActiveTabId(), 1);

  // 選んでいないタブで開いたページは画面に付けず、状態は選択外として送る
  assert.equal(browser.navigate('https://example.com/second', false, 2, { tabId: secondId }), true);
  await flushBrowserLoads();
  const secondView = views[1];
  assert.ok(secondView);
  assert.equal(calls.some(call => call[0] === 'add' && call[1] === secondView), false);
  assert.deepEqual([states().at(-1).tabId, states().at(-1).active], [2, false]);

  // 選び直すと前のページを外して新しいページを付け、選んだタブの状態を送る
  const before = calls.length;
  assert.equal(browser.selectTab(secondId), true);
  assert.deepEqual(calls.slice(before).map(call => [call[0], call[1]]), [
    ['remove', firstView], ['bounds', secondView], ['add', secondView],
  ]);
  assert.equal(browser.getActiveTabId(), 2);
  assert.deepEqual([states().at(-1).tabId, states().at(-1).active, states().at(-1).pendingUrl],
    [2, true, 'https://example.com/second']);

  // 選んでいるタブを選び直しても何もしない
  const unchanged = calls.length;
  assert.equal(browser.selectTab(secondId), true);
  assert.equal(calls.length, unchanged);

  // 元のタブへ戻すと元のページを付け直す
  assert.equal(browser.selectTab(1), true);
  assert.deepEqual(calls.slice(unchanged).map(call => [call[0], call[1]]), [
    ['remove', secondView], ['bounds', firstView], ['add', firstView],
  ]);
});

test('存在しない・不正なタブ番号の操作は受け付けない', () => {
  const { browser, views } = setup();
  for (const tabId of [0, -1, 1.5, '1', null, 99, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    assert.equal(browser.navigate('https://example.com', false, 1, { tabId }), false);
    assert.equal(browser.action('reload', { tabId }), false);
    assert.equal(browser.externalUrl('current', { tabId }), null);
    assert.equal(browser.openHelp({ tabId }), false);
    assert.equal(browser.selectTab(tabId), false);
  }
  assert.equal(views.length, 0);
  assert.equal(browser.getActiveTabId(), 1);
});

test('古い通知を捨てる操作番号は、タブをまたいで 1 つの通し番号になる', async () => {
  const { browser, states } = setup();
  const secondId = browser.addTab();
  browser.navigate('https://example.com/a', false, 1);
  const first = states().at(-1).navigationOperationId;
  browser.navigate('https://example.com/b', false, 2, { tabId: secondId });
  const second = states().at(-1).navigationOperationId;
  browser.navigate('https://example.com/c', false, 3);
  const third = states().at(-1).navigationOperationId;
  assert.deepEqual([second - first, third - second], [1, 1]);
  await flushBrowserLoads();
});

test('破棄するとすべてのタブのページを閉じ、ダウンロードの受け付けを外す', () => {
  const { browser, session, views } = setup();
  const secondId = browser.addTab();
  browser.navigate('https://example.com/a', false, 1);
  browser.navigate('https://example.com/b', false, 2, { tabId: secondId });
  assert.equal(session.listenerCount('will-download'), 1);
  browser.destroy();
  assert.deepEqual(views.map(view => view.webContents.closed), [true, true]);
  assert.equal(session.listenerCount('will-download'), 0);
});

test('ウィンドウ破棄後はビューを外さず、全タブのページとダウンロード登録を片付ける', () => {
  const { browser, win, session, calls, views } = setup();
  browser.setBounds({ x: 500, y: 40, width: 480, height: 700 });
  browser.setVisible(true);
  browser.navigate('https://example.com/a', false, 1);
  const secondId = browser.addTab();
  browser.navigate('https://example.com/b', false, 2, { tabId: secondId });
  assert.equal(calls.filter(call => call[0] === 'add').length, 1);

  // closed の時点を再現し、contentView に触れれば失敗させる。
  win.isDestroyed = () => true;
  win.contentView.removeChildView = () => { throw new Error('Object has been destroyed'); };
  browser.destroy();
  browser.destroy();
  assert.equal(calls.filter(call => call[0] === 'remove').length, 0);
  assert.deepEqual(views.map(view => view.webContents.closed), [true, true]);
  assert.equal(session.listenerCount('will-download'), 0);
});

// ─── タブの UI と動き（issue #644）─────────────────────────────────────────

test('「＋」の新しいタブは末尾に足して選び、タブの一覧を状態より先に送る', () => {
  const { browser, sent, tabLists } = setup();
  browser.navigate('https://example.com/a', false, 1);
  const before = sent.length;
  assert.equal(browser.newTab(), 2);
  assert.deepEqual(browser.getTabIds(), [1, 2]);
  assert.equal(browser.getActiveTabId(), 2);
  // 画面が表示するタブを切り替えてから状態を受け取れるよう、一覧 → 状態の順に届く
  const channels = sent.slice(before).map(entry => entry.channel);
  assert.ok(channels.lastIndexOf('internal-browser:tabs') < channels.lastIndexOf('internal-browser:state'));
  const list = tabLists().at(-1);
  assert.equal(list.activeTabId, 2);
  assert.equal(list.maxTabs, 10);
  assert.deepEqual(list.tabs.map(tab => [tab.id, tab.empty, tab.url]), [[1, false, 'https://example.com/a'], [2, true, '']]);
  assert.deepEqual(browser.getTabsState(), list);
});

test('タブは 10 個まで。上限では新しいタブを作らない', () => {
  const { browser } = setup();
  for (let index = 2; index <= 10; index++) assert.equal(browser.newTab(), index);
  assert.equal(browser.getTabIds().length, 10);
  assert.equal(browser.newTab(), null);
  assert.equal(browser.addTab(), null);
  assert.equal(browser.getTabIds().length, 10);
  assert.equal(browser.getActiveTabId(), 10);
});

test('選んでいるタブを閉じると右隣、右が無ければ左隣を選び、閉じたタブのページを破棄する', () => {
  const { browser, views } = setup();
  browser.navigate('https://example.com/1', false, 1);
  browser.newTab();
  browser.navigate('https://example.com/2', false, 2);
  browser.newTab();
  browser.navigate('https://example.com/3', false, 3);
  browser.selectTab(2);
  // 真ん中を閉じると右隣
  assert.deepEqual(browser.closeTab(2), { closedLast: false });
  assert.deepEqual([browser.getTabIds(), browser.getActiveTabId()], [[1, 3], 3]);
  assert.equal(views[1].webContents.closed, true);
  // 右端を閉じると左隣
  assert.deepEqual(browser.closeTab(3), { closedLast: false });
  assert.deepEqual([browser.getTabIds(), browser.getActiveTabId()], [[1], 1]);
  // 選んでいないタブを閉じても選択は変わらない
  browser.newTab();
  browser.selectTab(1);
  assert.deepEqual(browser.closeTab(4), { closedLast: false });
  assert.equal(browser.getActiveTabId(), 1);
  // 番号の無い・未知の番号は閉じない
  assert.equal(browser.closeTab(undefined), false);
  assert.equal(browser.closeTab(99), false);
});

test('最後のタブを閉じると、空の新しいタブ 1 つに置き換えて closedLast を返す', () => {
  const { browser, views, tabLists } = setup();
  browser.navigate('https://example.com/a', false, 1);
  assert.deepEqual(browser.closeTab(1), { closedLast: true });
  assert.equal(views[0].webContents.closed, true);
  assert.deepEqual(browser.getTabIds(), [2]);
  assert.equal(browser.getActiveTabId(), 2);
  assert.deepEqual(tabLists().at(-1).tabs.map(tab => [tab.id, tab.empty]), [[2, true]]);
});

test('「アプリ内で開く」は同じページのタブへ切り替え（読み込み直さない）、末尾の / と # 以降は無視する', async () => {
  const { browser, views } = setup();
  browser.navigate('https://github.com/vektor-inc/vk-terminals/pull/1/', false, 1);
  await flushBrowserLoads();
  await views[0].webContents.complete('https://github.com/vektor-inc/vk-terminals/pull/1/');
  browser.newTab();
  const commands = views[0].webContents.commands.length;
  assert.deepEqual(browser.openUrl('https://github.com/vektor-inc/vk-terminals/pull/1#discussion'), { result: 'switched', tabId: 1 });
  assert.equal(browser.getActiveTabId(), 1);
  assert.equal(views[0].webContents.commands.length, commands);
  // 検索条件が違えば別のページとして扱う
  const opened = browser.openUrl('https://github.com/vektor-inc/vk-terminals/pull/1?tab=files');
  assert.equal(opened.result, 'opened');
  assert.equal(opened.tabId, 3);
  // HTTP(S) 以外は受け付けない
  assert.equal(browser.openUrl('file:///etc/passwd'), false);
  assert.equal(browser.openUrl('javascript:alert(1)'), false);
});

test('「アプリ内で開く」は選んでいるタブが空の新規タブならそのタブに、そうでなければ末尾の新しいタブに開く', () => {
  const { browser, states } = setup();
  // 起動直後の空のタブにはそのまま開く
  assert.deepEqual(browser.openUrl('https://example.com/a'), { result: 'opened', tabId: 1 });
  assert.deepEqual(browser.getTabIds(), [1]);
  assert.equal(states().at(-1).pendingUrl, 'https://example.com/a');
  // 表示中のページがあれば、末尾に新しいタブを開いて前に出す
  browser.newTab();
  browser.navigate('https://example.com/b', false, 2);
  browser.selectTab(1);
  assert.deepEqual(browser.openUrl('https://example.com/c'), { result: 'opened', tabId: 3 });
  assert.deepEqual([browser.getTabIds(), browser.getActiveTabId()], [[1, 2, 3], 3]);
  assert.deepEqual([states().at(-1).tabId, states().at(-1).active, states().at(-1).pendingUrl], [3, true, 'https://example.com/c']);
});

test('「アプリ内で開く」は上限では開かず、選んでいるタブを limit として返す', () => {
  const { browser } = setup();
  browser.navigate('https://example.com/0', false, 1);
  for (let index = 1; index < 10; index++) {
    browser.newTab();
    browser.navigate(`https://example.com/${index}`, false, 1);
  }
  browser.selectTab(4);
  assert.deepEqual(browser.openUrl('https://example.com/new'), { result: 'limit', tabId: 4 });
  assert.equal(browser.getTabIds().length, 10);
  // 上限でも、同じページのタブへの切り替えはできる
  assert.deepEqual(browser.openUrl('https://example.com/7/'), { result: 'switched', tabId: 8 });
});

// 「開く」で一致したタブを読み込むのは、指定があるときだけ（取り込みの結果から開くとき）。
const PAGE = 'https://example.com/';
for (const [title, current, options, expected] of [
  ['指定なし × 同じ URL', PAGE, undefined, { result: 'switched', loaded: false }],
  ['指定なし × ハッシュ違い', `${PAGE}#/login`, undefined, { result: 'switched', loaded: false }],
  ['指定なし × 一致なし', 'https://example.com/other', undefined, { result: 'opened', loaded: true }],
  ['指定あり × 同じ URL', PAGE, { reload: true }, { result: 'switched', loaded: true }],
  ['指定あり × ハッシュ違い', `${PAGE}#/login`, { reload: true }, { result: 'switched', loaded: true }],
  ['指定あり × 一致なし', 'https://example.com/other', { reload: true }, { result: 'opened', loaded: true }],
  ['true でない指定は指定なし', PAGE, { reload: 'true' }, { result: 'switched', loaded: false }],
]) {
  test(`「アプリ内で開く」の読み込み: ${title}`, async () => {
    const { browser, views } = setup();
    browser.navigate(current, false, 1);
    await flushBrowserLoads();
    await views[0].webContents.complete(current);
    browser.newTab();
    browser.navigate('https://example.com/second', false, 2);
    await flushBrowserLoads();
    const before = views.map(view => view.webContents.loads.length);
    const opened = browser.openUrl(PAGE, options);
    await flushBrowserLoads();
    assert.equal(opened.result, expected.result);
    assert.equal(browser.getActiveTabId(), opened.tabId);
    const loads = views.flatMap((view, index) => view.webContents.loads.slice(before[index] || 0));
    assert.deepEqual(loads.map(load => load.url), expected.loaded ? [PAGE] : []);
  });
}

for (const options of [undefined, { reload: true }]) {
  test(`「アプリ内で開く」の上限: ${options ? '指定あり' : '指定なし'}`, async () => {
    const { browser } = setup();
    browser.navigate('https://example.com/0', false, 1);
    for (let index = 1; index < 10; index++) {
      browser.newTab();
      browser.navigate(`https://example.com/${index}`, false, 1);
    }
    browser.selectTab(4);
    assert.deepEqual(browser.openUrl('https://example.com/new', options), { result: 'limit', tabId: 4 });
    assert.equal(browser.getTabIds().length, 10);
    await flushBrowserLoads();
  });
}

test('ページの target="_blank"・window.open は押したタブのすぐ右に開き、Cmd を押しながらのクリックだけ後ろに開く', async () => {
  const { browser, views, states } = setup();
  browser.navigate('https://example.com/a', false, 1);
  browser.newTab();
  browser.navigate('https://example.com/b', false, 2);
  browser.selectTab(1);
  const source = views[0].webContents;
  // 前に出す（通常のクリック）
  assert.deepEqual(source.openHandler({ url: 'https://example.com/front', disposition: 'foreground-tab' }), { action: 'deny' });
  assert.deepEqual([browser.getTabIds(), browser.getActiveTabId()], [[1, 3, 2], 3]);
  assert.deepEqual([states().at(-1).tabId, states().at(-1).pendingUrl], [3, 'https://example.com/front']);
  // window.open も新しいタブで開く
  browser.selectTab(1);
  source.openHandler({ url: 'https://example.com/popup', disposition: 'new-window' });
  assert.deepEqual([browser.getTabIds(), browser.getActiveTabId()], [[1, 4, 3, 2], 4]);
  // 後ろに開く（Cmd / Ctrl を押しながらのクリック）
  browser.selectTab(1);
  source.openHandler({ url: 'https://example.com/back', disposition: 'background-tab' });
  assert.deepEqual([browser.getTabIds(), browser.getActiveTabId()], [[1, 5, 4, 3, 2], 1]);
  // HTTP(S)・案内ページ以外は開かない
  assert.deepEqual(source.openHandler({ url: 'file:///tmp/a', disposition: 'foreground-tab' }), { action: 'deny' });
  assert.equal(browser.getTabIds().length, 5);
  await flushBrowserLoads();
});

test('ページの新しいタブ要求が上限に当たったら、開かずに要求したタブへ上限の案内を送る', () => {
  const { browser, views, sent } = setup();
  browser.navigate('https://example.com/a', false, 1);
  for (let index = 2; index <= 10; index++) browser.newTab();
  browser.selectTab(1);
  views[0].webContents.openHandler({ url: 'https://example.com/over', disposition: 'foreground-tab' });
  assert.equal(browser.getTabIds().length, 10);
  assert.equal(browser.getActiveTabId(), 1);
  assert.deepEqual(sent.at(-1), { channel: 'internal-browser:tab-limit', payload: { tabId: 1, url: 'https://example.com/over', active: true } });
});

test('ページタイトルとファビコンをタブの一覧に載せ、ファビコンは画像データにしてから渡す', async () => {
  const requested = [];
  const pending = new Map();
  const fetchFavicon = url => {
    requested.push(url);
    return new Promise(resolve => pending.set(url, resolve));
  };
  const { browser, views, tabLists } = setup({ fetchFavicon });
  browser.navigate('https://example.com/a', false, 1);
  const contents = views[0].webContents;
  const tab = () => tabLists().at(-1).tabs[0];
  contents.emit('page-title-updated', {}, 'ページ A');
  assert.equal(tab().title, 'ページ A');
  // HTTP(S) の先頭の候補だけを取得する
  contents.emit('page-favicon-updated', {}, ['data:image/png;base64,AAAA', 'https://example.com/a.ico', 'https://example.com/b.ico']);
  assert.deepEqual(requested, ['https://example.com/a.ico']);
  assert.equal(tab().favicon, '');
  // 取得中に別のアイコンへ替わったら、古い取得結果は使わない
  contents.emit('page-favicon-updated', {}, ['https://example.com/c.png']);
  pending.get('https://example.com/a.ico')('data:image/x-icon;base64,b2xk');
  await flushBrowserLoads();
  assert.equal(tab().favicon, '');
  pending.get('https://example.com/c.png')('data:image/png;base64,bmV3');
  await flushBrowserLoads();
  assert.equal(tab().favicon, 'data:image/png;base64,bmV3');
  // 同じアイコンは取得し直さない
  contents.emit('page-favicon-updated', {}, ['https://example.com/c.png']);
  assert.deepEqual(requested, ['https://example.com/a.ico', 'https://example.com/c.png']);
  // 別の文書へ移ったら、前のページのタイトルとファビコンを消す
  contents.emit('did-navigate', {}, 'https://example.com/next');
  assert.deepEqual([tab().title, tab().favicon], ['', '']);
});

test('取得に失敗したファビコンは覚えず、次に知らされたときに取り直す', async () => {
  const requested = [];
  const { browser, views, tabLists } = setup({ fetchFavicon: async url => { requested.push(url); return ''; } });
  browser.navigate('https://example.com/a', false, 1);
  const contents = views[0].webContents;
  contents.emit('page-favicon-updated', {}, ['https://example.com/a.ico']);
  await flushBrowserLoads();
  contents.emit('did-navigate', {}, 'https://example.com/b');
  contents.emit('page-favicon-updated', {}, ['https://example.com/a.ico']);
  await flushBrowserLoads();
  assert.deepEqual(requested, ['https://example.com/a.ico', 'https://example.com/a.ico']);
  assert.equal(tabLists().at(-1).tabs[0].favicon, '');
});

// ─── レビュー指摘への対応（issue #644）──────────────────────────────────────

test('「アプリ内で開く」はタブを代表する URL だけで同じページか比べる（移動中のタブの移動元では一致させない）', async () => {
  const { browser, views } = setup();
  browser.navigate('https://example.com/a', false, 1);
  await flushBrowserLoads();
  await views[0].webContents.complete('https://example.com/a');
  // A から B へ移動中
  browser.navigate('https://example.com/b', false, 2);
  browser.newTab();
  browser.navigate('https://example.com/c', false, 3);
  const opened = browser.openUrl('https://example.com/a');
  assert.equal(opened.result, 'opened');
  assert.equal(opened.tabId, 3);
  // 移動先の B なら切り替える
  assert.deepEqual(browser.openUrl('https://example.com/b'), { result: 'switched', tabId: 1 });
});

test('タブを選んだときの送り直しにだけ selected を付ける', () => {
  const { browser, states } = setup();
  browser.navigate('https://example.com/a', false, 1);
  assert.equal(states().at(-1).selected, undefined);
  browser.newTab();
  assert.equal(states().at(-1).selected, true);
  browser.navigate('https://example.com/b', false, 2);
  assert.equal(states().at(-1).selected, undefined);
  browser.selectTab(1);
  assert.deepEqual([states().at(-1).tabId, states().at(-1).selected], [1, true]);
  browser.publish();
  assert.equal(states().at(-1).selected, undefined);
});

test('ファビコンの取得にはページの URL を渡し、外部のページから端末・社内側のアイコンは取りに行かない', async () => {
  const requested = [];
  const { browser, views } = setup({ fetchFavicon: async (url, pageUrl) => { requested.push([url, pageUrl]); return ''; } });
  browser.navigate('https://example.com/a', false, 1);
  await flushBrowserLoads();
  await views[0].webContents.complete('https://example.com/a');
  const contents = views[0].webContents;
  contents.emit('page-favicon-updated', {}, ['http://127.0.0.1:8080/icon.png']);
  contents.emit('page-favicon-updated', {}, ['https://example.com/icon.png']);
  await flushBrowserLoads();
  assert.deepEqual(requested, [['https://example.com/icon.png', 'https://example.com/a']]);
});


test('リンク以外では popup せず、リンクメニューから要求元の右・前面に開き、上限を案内する', () => {
  const menus = [];
  const popups = [];
  const { browser, views, sent, win } = setup({
    Menu: { buildFromTemplate(template) { menus.push(template); return { popup: options => popups.push(options) }; } },
    shell: { openExternal() {} }, clipboard: { writeText() {} },
  });
  browser.navigate('https://example.com/a');
  const contents = views[0].webContents;
  // ページ本文の右クリックはメニューを作らない。
  contents.emit('context-menu', {}, { linkURL: '' });
  assert.equal(popups.length, 0);
  assert.equal(menus.length, 0);
  browser.addTab();
  contents.emit('context-menu', {}, { linkURL: 'https://example.com/b' });
  assert.deepEqual(popups, [{ window: win }]);
  menus[0][0].click();
  assert.deepEqual(browser.getTabIds(), [1, 3, 2]);
  assert.equal(browser.getActiveTabId(), 3);
  // 最大数でも同じ操作を呼び、既存の案内へ接続する。
  while (browser.getTabIds().length < 10) browser.addTab();
  menus[0][0].click();
  assert.equal(browser.getTabIds().length, 10);
  assert.equal(sent.at(-1).channel, 'internal-browser:tab-limit');
  assert.equal(sent.at(-1).payload.tabId, 1);
});

test('検索は切替・破棄・セッション終了で停止し、一時非表示では停止しない', async () => {
  const { browser, views } = setup();
  browser.setSessionOpen(true);
  browser.navigate('https://example.com/find');
  await flushBrowserLoads();
  const contents = views[0].webContents;
  const stopped = [];
  contents.findInPage = () => 1;
  contents.stopFindInPage = mode => stopped.push(mode);
  const operation = { query: 'cat', serial: 1, forward: true };
  assert.equal(browser.find(-1, operation), false);
  assert.equal(browser.find(1, operation), true);
  browser.setVisible(false);
  assert.deepEqual(stopped, []);
  const nextId = browser.newTab();
  assert.deepEqual(stopped, ['clearSelection']);
  assert.equal(browser.find(1, operation), false);
  browser.selectTab(1);
  browser.find(1, operation);
  browser.setSessionOpen(false);
  assert.equal(stopped.at(-1), 'clearSelection');
  browser.closeTab(1);
  assert.equal(contents.closed, true);
  assert.equal(stopped.length, 3);
  browser.closeTab(nextId);
});


test('同一文書の URL 更新と読み込み停止は再検索せず、文書の再読み込み完了は再検索する', async () => {
  const { browser, views, sent } = setup();
  browser.setSessionOpen(true);
  browser.navigate('https://example.com/find');
  await flushBrowserLoads();
  const contents = views[0].webContents;
  const searches = [];
  contents.findInPage = (query, options) => { searches.push({ query, options }); return searches.length; };
  browser.find(1, { query: 'cat', serial: 1, forward: true });
  browser.find(1, { query: 'cat', serial: 2, forward: true });
  // hash と History API が通知する同一文書の遷移を通す。
  for (const url of ['https://example.com/find#section', 'https://example.com/replaced', 'https://example.com/pushed']) {
    contents.commitInPage(url);
    contents.emit('did-stop-loading');
    assert.equal(searches.length, 2);
    contents.emit('found-in-page', {}, { requestId: 2, matches: 3, activeMatchOrdinal: 2, finalUpdate: true });
    const result = sent.filter(entry => entry.channel === 'internal-browser:find-result').at(-1).payload;
    assert.equal(result.activeMatchOrdinal, 2);
    assert.equal(result.matches, 3);
    assert.equal(result.closed, undefined);
  }
  // 再読み込みでは同じ URL で文書の読み込みが完了する。
  contents.emit('did-navigate', {}, contents.getURL());
  contents.emit('did-finish-load');
  assert.equal(searches.length, 3);
  assert.equal(searches.at(-1).options.findNext, true);
});

// ─── ログイン情報と Cookie の保存し直し（issue #847）───────────────────────
const guard = (overrides = {}) => ({
  pending: () => null, pageLoad: () => null, blocked: () => false, stalled: () => null, sent() {}, finished() {}, stripsCookies: () => false,
  storageReady: () => true, onStorageReady: ready => ready(), ...overrides,
});

test('Cookie の保存し直しの間は通信の判定を待たせ、終わったら通常どおり判定する', async () => {
  let release;
  let pending = new Promise(resolve => { release = resolve; });
  const { session } = setup({ requestGuard: guard({ pending: () => pending }) });
  const answers = [];
  session.beforeRequest({ resourceType: 'mainFrame', url: 'https://example.com/' }, answer => answers.push(answer));
  session.beforeRequest({ resourceType: 'mainFrame', url: 'file:///etc/hosts' }, answer => answers.push(answer));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(answers, []);
  release();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(answers, [{ cancel: false }, { cancel: true }]);
  // 保存し直しが無いときは、その場で判定する
  pending = null;
  session.beforeRequest({ resourceType: 'xhr', url: 'https://example.com/api' }, answer => answers.push(answer));
  assert.equal(answers.length, 3);
});

test('消している間は新しい通信を止め、消す前の通信の応答からは Set-Cookie を取り除く', () => {
  let blocked = true;
  const sent = [];
  const finished = [];
  const { session } = setup({ requestGuard: guard({
    blocked: () => blocked, sent: id => sent.push(id), finished: id => finished.push(id), stripsCookies: id => id === 1,
  }) });
  const answers = [];
  const answer = value => answers.push(value);
  session.beforeRequest({ id: 1, resourceType: 'xhr', url: 'https://example.com/api' }, answer);
  blocked = false;
  session.beforeRequest({ id: 2, resourceType: 'xhr', url: 'https://example.com/api' }, answer);
  assert.deepEqual(answers, [{ cancel: true }, { cancel: false }]);
  assert.deepEqual(sent, [2]);
  const responseHeaders = { 'Set-Cookie': ['id=synthetic'], 'content-type': ['text/html'] };
  answers.length = 0;
  session.headersReceived({ id: 1, responseHeaders }, answer);
  session.headersReceived({ id: 2, responseHeaders }, answer);
  assert.deepEqual(answers, [{ responseHeaders: { 'content-type': ['text/html'] } }, {}]);
  session.completed({ id: 1 });
  session.errorOccurred({ id: 2 });
  assert.deepEqual(finished, [1, 2]);
});

test('保存し直しや消去が終わるまで、ページの読み込みを始めない', async () => {
  let release;
  let pending = new Promise(resolve => { release = resolve; });
  const { browser, views } = setup({ requestGuard: guard({ pageLoad: () => pending }) });
  browser.navigate('https://example.com/a', false, 1);
  await flushBrowserLoads();
  assert.equal(views[0].webContents.loads.length, 0);
  release();
  pending = null;
  await flushBrowserLoads();
  assert.equal(views[0].webContents.loads.length, 1);
});

test('ログイン情報を消すときは全タブのページを閉じ、並び・選択・URL を保って読み込み直す', async () => {
  const { browser, views, sent } = setup();
  browser.navigate('https://example.com/a', false, 1);
  browser.newTab();
  browser.navigate('https://example.com/b', false, 2);
  // 何も開いていないタブは対象にしない
  browser.newTab();
  browser.selectTab(2);
  await flushBrowserLoads();
  for (const view of views) {
    const load = view.webContents.loads[0];
    load.resolve({ frameId: 'main', loaderId: load.loaderId });
    view.webContents.commitDocument(load.url, load.loaderId);
    view.webContents.loadDocument(load.loaderId);
  }
  await flushBrowserLoads();
  const summary = () => browser.getTabsState().tabs.map(tab => [tab.id, tab.url]);
  const expected = [[1, 'https://example.com/a'], [2, 'https://example.com/b'], [3, '']];

  assert.equal(browser.suspendTabs(), 2);
  assert.equal(views.every(view => view.webContents.closed), true);
  assert.deepEqual(summary(), expected);
  assert.equal(browser.getActiveTabId(), 2);
  assert.ok(sent.length);
  // 閉じたページの終了通知は後から届く。読み込み直すページの状態には反映しない
  for (const view of views) {
    view.webContents.debugger.emit('detach');
    view.webContents.emit('destroyed');
  }

  browser.resumeTabs();
  await flushBrowserLoads();
  assert.deepEqual(views.slice(2).map(view => view.webContents.loads[0].url), ['https://example.com/a', 'https://example.com/b']);
  assert.deepEqual(summary().map(([id]) => id), [1, 2, 3]);
  assert.equal(browser.getActiveTabId(), 2);
});

test('ページを閉じている間に別のページを開いたタブは、そのページを残す', async () => {
  const { browser, views } = setup();
  browser.navigate('https://example.com/a', false, 1);
  await flushBrowserLoads();
  browser.suspendTabs();
  browser.navigate('https://example.com/new', false, 2);
  browser.resumeTabs();
  await flushBrowserLoads();
  assert.equal(views.length, 2);
  assert.deepEqual(views[1].webContents.loads.map(load => load.url), ['https://example.com/new']);
});

test('消すためにページを閉じている間の再読み込みは、読み込み中として受け付け、終わってから読み込む', async () => {
  let release;
  let pending = null;
  const { browser, views, states } = setup({ requestGuard: guard({ pageLoad: () => pending }) });
  browser.navigate('https://example.com/a', false, 1);
  await flushBrowserLoads();
  browser.suspendTabs();
  pending = new Promise(resolve => { release = resolve; });
  assert.equal(browser.action('reload'), true);
  await flushBrowserLoads();
  assert.equal(views.length, 2);
  assert.equal(views[1].webContents.loads.length, 0);
  assert.equal(states().at(-1).loading, true);
  release();
  pending = null;
  browser.resumeTabs();
  await flushBrowserLoads();
  assert.deepEqual(views[1].webContents.loads.map(load => load.url), ['https://example.com/a']);
});

test('読み込みを止めている間は、URL の入力も読み込み中として表示し、案内ページも開かない', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let gate = pending;
  const { browser, views, states } = setup({ requestGuard: guard({ pageLoad: () => gate }) });
  browser.navigate('https://example.com/a', false, 1);
  await flushBrowserLoads();
  assert.equal(states().at(-1).loading, true);
  assert.equal(states().at(-1).pendingUrl, 'https://example.com/a');
  browser.newTab();
  const loaded = [];
  browser.navigate('vk-terminals-help://guide/', true);
  const help = views.at(-1).webContents;
  const original = help.loadURL.bind(help);
  help.loadURL = url => { loaded.push(url); return original(url); };
  await flushBrowserLoads();
  assert.deepEqual(loaded, []);
  assert.equal(states().at(-1).loading, true);
  release();
  gate = null;
  await flushBrowserLoads();
  assert.deepEqual(loaded, ['vk-terminals-help://guide/']);
});

// 読み込みを止めたタブを作る。release() で停止を解く。
async function heldTab() {
  let resolve;
  let gate = null;
  const context = setup({ requestGuard: guard({ pageLoad: () => gate }) });
  context.browser.navigate('https://example.com/a', false, 1);
  await flushBrowserLoads();
  context.browser.suspendTabs();
  gate = new Promise(done => { resolve = done; });
  const loads = () => context.views.slice(1).flatMap(view => view.webContents.loads.map(load => load.url));
  const release = async () => { resolve(); gate = null; context.browser.resumeTabs(); await flushBrowserLoads(); };
  return { ...context, loads, release };
}

test('停止中に再読み込みを続けて押しても、停止を解いた後に 1 回だけ読み込む', async () => {
  const { browser, views, loads, release, states } = await heldTab();
  let reloads = 0;
  for (let count = 0; count < 3; count++) assert.equal(browser.action('reload'), true);
  views[1].webContents.reload = () => { reloads++; };
  assert.equal(browser.action('reload'), true);
  assert.equal(states().at(-1).loading, true);
  await release();
  assert.deepEqual(loads(), ['https://example.com/a']);
  assert.equal(reloads, 0);
});

test('停止中に URL を入力してすぐ再読み込みを押しても、入力した URL を 1 回だけ読み込む', async () => {
  const { browser, loads, release, states } = await heldTab();
  browser.navigate('https://example.com/new', false, 2);
  assert.equal(browser.action('reload'), true);
  assert.equal(states().at(-1).pendingUrl, 'https://example.com/new');
  assert.equal(states().at(-1).navigationRequestId, 2);
  await release();
  assert.deepEqual(loads(), ['https://example.com/new']);
});

test('停止中の戻る・進むと別のタブへの切り替えでは待機中の読み込みを保ち、タブを閉じると取り消す', async () => {
  const kept = await heldTab();
  kept.browser.navigate('https://example.com/new', false, 2);
  assert.equal(kept.browser.action('back'), false);
  assert.equal(kept.browser.action('forward'), false);
  const second = kept.browser.addTab();
  kept.browser.selectTab(second);
  kept.browser.selectTab(1);
  await kept.release();
  assert.deepEqual(kept.loads(), ['https://example.com/new']);

  const closed = await heldTab();
  closed.browser.navigate('https://example.com/new', false, 2);
  closed.browser.addTab();
  closed.browser.closeTab(1);
  await closed.release();
  assert.deepEqual(closed.loads(), []);
});

test('画面の案内の種類は、タブの一覧に載せて画面へ送る', () => {
  let notice = null;
  const { browser, tabLists } = setup({ requestGuard: guard({ stalled: () => notice }) });
  assert.equal('stalled' in browser.getTabsState(), false);
  for (const kind of ['waiting', 'restart']) {
    notice = kind;
    browser.refreshTabs();
    assert.equal(tabLists().at(-1).stalled, kind);
    assert.equal(browser.getTabsState().stalled, kind);
  }
  notice = null;
  browser.refreshTabs();
  assert.equal('stalled' in tabLists().at(-1), false);
});

test('保存領域の共有を取るまではセッションもページも作らず、取れたら待っていた読み込みを同じ要求番号で始める', async () => {
  let ready = null;
  let sessions = 0;
  const session = new EventEmitter();
  session.setPermissionRequestHandler = () => {};
  session.setPermissionCheckHandler = () => {};
  session.webRequest = { onBeforeRequest() {}, onHeadersReceived() {}, onCompleted() {}, onErrorOccurred() {} };
  const context = setup({
    session: { fromPartition: () => { sessions++; return session; } },
    requestGuard: guard({ storageReady: () => sessions > 0 || ready === 'done', onStorageReady: run => { ready = run; } }),
  });
  const { browser, views, states } = context;
  assert.equal(browser.navigate('https://example.com/a', false, 7), true);
  assert.equal(browser.action('reload'), true);
  browser.resumeTabs();
  assert.equal(await browser.openHelp({ tabId: browser.addTab() }), true);
  assert.deepEqual([sessions, views.length], [0, 0]);
  const held = states().filter(state => state.tabId === 1).at(-1);
  assert.deepEqual([held.pendingUrl, held.navigationRequestId, held.loading], ['https://example.com/a', 7, true]);
  const run = ready;
  ready = 'done';
  run();
  await flushBrowserLoads();
  assert.equal(sessions, 1);
  assert.deepEqual(views[0].webContents.loads.map(load => load.url), ['https://example.com/a']);
  assert.equal(states().filter(state => state.tabId === 1).at(-1).navigationRequestId, 7);
  browser.destroy();
});

// 画面の操作列が、要求番号の要求をどう受け取るか。app.js の状態の受け口をそのまま動かす。
function toolbarWaitingFor(requestId) {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const handler = source.match(/VKIpc\.on\('internal-browser:state', state => \{[\s\S]*?\n\}\);/)[0];
  const element = () => ({ dataset: {}, querySelector: element, querySelectorAll: () => [], getAttribute() {}, setAttribute() {}, contains: () => false, replaceChildren() {} });
  const announced = [];
  let handle;
  const context = require('node:vm').createContext({
    VKIpc: { on: (_channel, listener) => { handle = listener; } }, internalBrowserSidebar: { querySelector: element },
    setInternalBrowserNavigationStatus: message => announced.push(message), hideInternalBrowserContent() {},
    syncInternalBrowserLayout() {}, syncInternalBrowserEmptyView() {}, syncInternalBrowserExternalTarget() {},
    focusInternalBrowserToolbar() {}, formatInternalBrowserDestination: url => url,
    internalBrowserAddress: { value: '' }, document: { activeElement: null }, URL,
  });
  require('node:vm').runInContext(`var internalBrowserUrl = '', internalBrowserPendingUrl = '', internalBrowserFailedUrl = '',
    internalBrowserAddressHasDraft = false, internalBrowserHasPage = true, internalBrowserNavigationActive = true,
    internalBrowserActiveRequestId = ${requestId}, internalBrowserOperationId = 0, internalBrowserFinishedOperationId = 0,
    internalBrowserSubmittedUrl = 'submitted'; ${handler}`, context);
  let fed = 0;
  return {
    // まだ渡していない状態を順に渡し、終了の読み上げだけを返す。
    receive(states) {
      for (const state of states.slice(fed)) handle(state);
      fed = states.length;
      return announced.filter(message => message !== 'ページを読み込み中' && message !== '');
    },
    next(id) {
      context.internalBrowserNavigationActive = true;
      context.internalBrowserActiveRequestId = id;
    },
    active: () => context.internalBrowserNavigationActive,
  };
}

const completed = 'ページの読み込みが完了しました';
const superseded = '別の操作で読み込みが置き換えられました';
// その要求番号で終了を知らせた操作の一覧（同じ操作の送り直しは 1 件に数える）。
const endings = (states, requestId) => [...new Map(states
  .filter(state => state.navigationRequestId === requestId && state.navigationResult !== null)
  .map(state => [state.navigationOperationId, state.navigationResult])).values()];

// 消去と同じ順に、止めてからページを閉じ、後で読み込み直す。
function suspendable() {
  let gate = null;
  let open = null;
  const context = setup({ requestGuard: guard({ pageLoad: () => gate }) });
  return {
    ...context,
    suspend() {
      context.browser.suspendTabs();
      gate = new Promise(resolve => { open = resolve; });
    },
    async resume() {
      open();
      gate = null;
      context.browser.resumeTabs();
      await flushBrowserLoads();
    },
    page: () => context.views.at(-1).webContents,
  };
}

test('応答待ちのページを閉じて読み込み直しても、完了と失敗を操作列が同じ要求番号で受け取る', async () => {
  for (const [settle, result] of [
    [page => page.complete('https://example.com/a'), [completed]],
    [page => page.fail(-105, 'https://example.com/a'), ['']],
  ]) {
    for (const reload of [false, true]) {
      const { browser, states, suspend, resume, page } = suspendable();
      const toolbar = toolbarWaitingFor(5);
      browser.navigate('https://example.com/a', false, 5);
      await flushBrowserLoads();
      suspend();
      toolbar.receive(states());
      assert.equal(toolbar.active(), true);
      if (reload) assert.equal(browser.action('reload'), true);
      await resume();
      await settle(page());
      toolbar.receive(states());
      assert.equal(toolbar.active(), false);
      assert.deepEqual(endings(states(), 5), [result[0] ? 'completed' : 'failed']);
    }
  }
});

test('閉じたページを読み込み直す前に別の操作をしたら、元の要求の終了を 1 回知らせる', async () => {
  for (const replace of [browser => browser.navigate('https://example.com/b', false, 6), browser => browser.openHelp()]) {
    const { browser, states, suspend } = suspendable();
    browser.navigate('https://example.com/a', false, 5);
    await flushBrowserLoads();
    suspend();
    replace(browser)?.catch?.(() => {});
    assert.deepEqual(endings(states(), 5), ['superseded']);
  }
});

const PAGE_A = 'https://example.com/a';
const PAGE_B = 'https://example.com/b';
const PAGE_C = 'https://example.com/c';

// ページ内のリンクやスクリプトによる移動を始める。commit を呼ぶまで表示は切り替わらない。
function startFromPage(page, url, loaderId) {
  page.emit('will-navigate', { url, preventDefault() {} });
  page.startNative(url, loaderId);
}

// 表示中のページを閉じて読み込み直し、開き直した URL を返す。
async function reopenedUrl({ suspend, resume, page }) {
  suspend();
  await resume();
  return page().requestedUrl;
}

async function opened() {
  const context = suspendable();
  context.browser.navigate(PAGE_A, false, 1);
  await context.page().complete(PAGE_A);
  return context;
}

test('リンクの移動先は、表示が切り替わる前なら移動元を、切り替わった後なら読み込み完了前でも移動先を開き直す', async () => {
  for (const [committed, expected] of [[false, PAGE_A], [true, PAGE_B]]) {
    const context = await opened();
    startFromPage(context.page(), PAGE_B, 'link');
    if (committed) context.page().commitDocument(PAGE_B, 'link');
    assert.equal(await reopenedUrl(context), expected);
  }
});

test('URL 欄からのリダイレクトは、表示が切り替わった後なら読み込み完了前でもリダイレクト先を開き直し、要求番号を引き継ぐ', async () => {
  // コマンドの応答と、表示の切り替えの通知は、どちらが先でもよい。
  for (const [committed, responded, expected] of [[false, false, PAGE_B], [true, false, PAGE_C], [true, true, PAGE_C]]) {
    const context = await opened();
    const toolbar = toolbarWaitingFor(5);
    context.browser.navigate(PAGE_B, false, 5);
    await flushBrowserLoads();
    const pending = context.page().loads.at(-1);
    if (committed) context.page().commitDocument(PAGE_C, pending.loaderId);
    if (responded) pending.resolve({ frameId: 'main', loaderId: pending.loaderId });
    await flushBrowserLoads();
    assert.equal(await reopenedUrl(context), expected);
    await context.page().complete(expected);
    toolbar.receive(context.states());
    assert.equal(toolbar.active(), false);
    assert.deepEqual(endings(context.states(), 5), ['completed']);
  }
});

test('表示が切り替わったページの読み込み中に次の移動が始まったら、表示中のページを開き直す', async () => {
  const context = await opened();
  startFromPage(context.page(), PAGE_B, 'first');
  context.page().commitDocument(PAGE_B, 'first');
  startFromPage(context.page(), PAGE_C, 'second');
  assert.equal(await reopenedUrl(context), PAGE_B);
});

test('次のページを待つ間に表示中の URL が書き換わったら、書き換わった URL を開き直す', async () => {
  const context = await opened();
  startFromPage(context.page(), PAGE_B, 'link');
  context.page().commitInPage(`${PAGE_A}#section`);
  assert.equal(await reopenedUrl(context), `${PAGE_A}#section`);
});

test('失敗したページを再読み込みしている間は、そのページを開き直す', async () => {
  const context = await opened();
  context.browser.navigate(PAGE_B, false, 5);
  await context.page().fail(-105, PAGE_B);
  context.page().setDocumentUrl(PAGE_B);
  assert.equal(context.browser.action('reload'), true);
  await flushBrowserLoads();
  assert.equal(await reopenedUrl(context), PAGE_B);
});

test('表示中の URL が開けない形式なら、読み込みで追跡している URL を開き直す', async () => {
  for (const url of ['', 'about:blank', 'chrome-error://chromewebdata/']) {
    const context = await opened();
    startFromPage(context.page(), PAGE_B, 'link');
    context.page().commitDocument(PAGE_B, 'link');
    context.page().getURL = () => url;
    assert.equal(await reopenedUrl(context), PAGE_A, url);
  }
});

// URL 欄に入力できる長さを超える URL。
const LONG_URL = `${PAGE_C}?${'x'.repeat(2048)}`;

test('入力の上限より長いリダイレクト先も開き直し、完了と失敗を元の要求番号で受け取る', async () => {
  for (const [settle, result] of [['complete', 'completed'], ['fail', 'failed']]) {
    for (const reload of [false, true]) {
      const context = await opened();
      const { browser, states, page } = context;
      const toolbar = toolbarWaitingFor(5);
      browser.navigate(PAGE_B, false, 5);
      await flushBrowserLoads();
      page().commitDocument(LONG_URL, page().loads.at(-1).loaderId);
      context.suspend();
      toolbar.receive(states());
      assert.equal(toolbar.active(), true);
      // 閉じている間の手動の再読み込みでも、同じページを開く。
      if (reload) assert.equal(browser.action('reload'), true);
      await context.resume();
      assert.equal(page().requestedUrl, LONG_URL);
      if (settle === 'complete') await page().complete(LONG_URL);
      else await page().fail(-105, LONG_URL);
      toolbar.receive(states());
      assert.equal(toolbar.active(), false);
      assert.deepEqual(endings(states(), 5), [result]);
    }
  }
});

test('ページから開いた新しいタブは、表示前に閉じても読み込み先を開き直す', async () => {
  for (const url of [PAGE_B, LONG_URL]) {
    const context = await opened();
    context.page().openHandler({ url, disposition: 'foreground-tab' });
    await flushBrowserLoads();
    assert.equal(await reopenedUrl(context), url);
  }
});

test('保存領域の共有を待ってから開き直す場合も、長い URL を開く', async () => {
  let ready = true;
  const context = setup({ requestGuard: guard({ storageReady: () => ready }) });
  const page = () => context.views.at(-1).webContents;
  context.browser.navigate(PAGE_A, false, 1);
  await flushBrowserLoads();
  page().commitDocument(LONG_URL, page().loads.at(-1).loaderId);
  context.browser.suspendTabs();
  ready = false;
  context.browser.resumeTabs();
  assert.equal(context.browser.action('reload'), true);
  assert.equal(context.views.length, 1);
  ready = true;
  context.browser.resumeTabs();
  await flushBrowserLoads();
  assert.equal(page().requestedUrl, LONG_URL);
});

test('長さの制限を外す指定は、アプリ内ブラウザの操作の入口からは渡せない', async () => {
  const context = await opened();
  assert.equal(context.browser.navigate(LONG_URL, false, 5, { restore: true }), false);
});

// 保存領域の共有を待っている状態。ready() で共有を取れたことにする。
function waitingStorage() {
  let run = null;
  let ready = false;
  let gate = null;
  let open = null;
  const context = setup({ requestGuard: guard({ storageReady: () => ready, onStorageReady: callback => { run = callback; }, pageLoad: () => gate }) });
  return {
    ...context,
    async ready(prepare) {
      gate = new Promise(resolve => { open = resolve; });
      ready = true;
      run();
      prepare?.(context.views[0]?.webContents);
      open();
      gate = null;
      await flushBrowserLoads();
    },
  };
}

test('共有の取得待ちで URL を入力してから使い方ガイドを開くと、元の要求が終わり、ガイドの結果が操作列に届く', async () => {
  const { browser, states, views, ready } = waitingStorage();
  const toolbar = toolbarWaitingFor(5);
  browser.navigate('https://example.com/a', false, 5);
  browser.openHelp();
  assert.deepEqual(toolbar.receive(states()), [superseded]);
  assert.deepEqual(endings(states(), 5), ['superseded']);
  await ready(page => {
    const loadURL = page.loadURL;
    page.loadURL = async url => {
      if (url === 'about:blank') return loadURL(url);
      page.setDocumentUrl(url);
      page.emit('did-finish-load');
    };
  });
  assert.equal(views.length, 1);
  assert.deepEqual(toolbar.receive(states()), [superseded, completed]);
  assert.equal(toolbar.active(), false);
  assert.equal(states().at(-1).url, 'vk-terminals-help://guide/');
});

test('共有の取得待ちで URL を続けて入力すると、元の要求が終わり、後の要求の結果が操作列に届く', async () => {
  const { browser, states, views, ready } = waitingStorage();
  const toolbar = toolbarWaitingFor(5);
  browser.navigate('https://example.com/a', false, 5);
  toolbar.next(6);
  browser.navigate('https://example.com/b', false, 6);
  await ready();
  await views[0].webContents.complete('https://example.com/b');
  assert.deepEqual(toolbar.receive(states()), [completed]);
  assert.equal(toolbar.active(), false);
  assert.deepEqual([endings(states(), 5), endings(states(), 6)], [['superseded'], ['completed']]);
});

test('共有の取得待ちのタブを閉じたら読み込まず、残ったタブの要求は結果まで届く', async () => {
  const { browser, states, views, ready } = waitingStorage();
  browser.navigate('https://example.com/a', false, 5);
  const other = browser.newTab();
  browser.navigate('https://example.com/b', false, 6);
  browser.closeTab(1);
  const sent = states().length;
  await ready();
  assert.equal(views.length, 1);
  await views[0].webContents.complete('https://example.com/b');
  assert.deepEqual(views[0].webContents.loads.map(load => load.url), ['https://example.com/b']);
  assert.equal(states().slice(sent).every(state => state.tabId === other), true);
  assert.deepEqual(endings(states(), 6), ['completed']);
});

test('開き直す URL からユーザー名とパスワードを除く（自動の開き直しと手動の再読み込み）', async () => {
  const withUserInfo = 'https://user:secret@example.com/a?mail=a@example.com#top';
  const expected = 'https://example.com/a?mail=a@example.com#top';
  const cases = {
    表示したページ: async ({ browser, page }) => {
      browser.navigate(withUserInfo, false, 5);
      await page().complete(withUserInfo);
    },
    読み込み中のページ: async ({ browser }) => {
      browser.navigate(withUserInfo, false, 5);
      await flushBrowserLoads();
    },
    表示できなかったページ: async ({ browser, page }) => {
      browser.navigate(withUserInfo, false, 5);
      await page().fail(-105, withUserInfo);
    },
  };
  for (const [name, prepare] of Object.entries(cases)) {
    for (const reload of [false, true]) {
      const context = suspendable();
      const { browser, states, suspend, resume, page } = context;
      await prepare(context);
      const sent = states().length;
      suspend();
      // 閉じている間の手動の再読み込みでも、同じ URL を使う。
      if (reload) assert.equal(browser.action('reload'), true, name);
      await resume();
      assert.equal(page().requestedUrl, expected, name);
      assert.equal(browser.getTabsState().tabs[0].url, expected, name);
      assert.equal(states().slice(sent).some(state => [state.url, state.pendingUrl, state.failedUrl]
        .some(url => url.includes('secret'))), false, name);
    }
  }
});

test('ユーザー名もパスワードも無い URL は、文字列を変えずに開き直す', async () => {
  for (const url of ['https://EXAMPLE.com', 'https://example.com:443/a b?mail=a@example.com']) {
    const context = suspendable();
    context.browser.navigate(url, false, 5);
    await flushBrowserLoads();
    assert.equal(await reopenedUrl(context), url);
  }
});

test('使い方ガイドの戻り先と進み先は、開き直したページへ持ち越さない', async () => {
  for (const reload of [false, true]) {
    const { browser, states, suspend, resume, page } = await opened();
    const loadURL = page().loadURL;
    page().loadURL = async url => {
      if (url === 'about:blank') return loadURL(url);
      page().setDocumentUrl(url);
      page().emit('did-finish-load');
    };
    await browser.openHelp();
    assert.equal(states().at(-1).canGoBack, true);
    suspend();
    if (reload) assert.equal(browser.action('reload'), true);
    await resume();
    assert.deepEqual([states().at(-1).canGoBack, states().at(-1).canGoForward], [false, false]);
    assert.equal(browser.action('back'), false);
    assert.equal(browser.action('forward'), false);
    browser.destroy();
  }
});

test('開き直す URL から対象の項目を除く（表示・読み込み中・失敗の各状態と、自動の開き直し・手動の再読み込み）', async () => {
  const before = 'https://example.com/a;jsessionid=synthetic/(S(synthetic))/b'
    + '?q=a%20b+c&token=synthetic&private_token=synthetic#access_token=synthetic&page=2';
  const expected = 'https://example.com/a/b?q=a%20b+c#page=2';
  const cases = {
    表示したページ: async ({ browser, page }) => {
      browser.navigate(before, false, 5);
      await page().complete(before);
    },
    読み込み中のページ: async ({ browser }) => {
      browser.navigate(before, false, 5);
      await flushBrowserLoads();
    },
    表示できなかったページ: async ({ browser, page }) => {
      browser.navigate(before, false, 5);
      await page().fail(-105, before);
    },
  };
  for (const [name, prepare] of Object.entries(cases)) {
    for (const reload of [false, true]) {
      const context = suspendable();
      const { browser, states, suspend, resume, page } = context;
      await prepare(context);
      const sent = states().length;
      suspend();
      if (reload) assert.equal(browser.action('reload'), true, name);
      await resume();
      assert.equal(page().requestedUrl, expected, name);
      assert.equal(browser.getTabsState().tabs[0].url, expected, name);
      assert.equal(states().slice(sent).some(state => [state.url, state.pendingUrl, state.failedUrl]
        .some(url => url.includes('synthetic'))), false, name);
    }
  }
});

// 開き直す URL の表。1 件は [入力, 開き直す URL]。1 要素だけの件は、1 文字も変えない URL。
// 値はすべて合成の値。
const HEX_KEY = '0123456789abcdef0123456789abcdef';
const HEX_64 = HEX_KEY + HEX_KEY;
const UUID = '01234567-89ab-cdef-0123-456789abcdef';
const JWT = 'eyJhbGciOiJub25lIn0.eyJzeW50aGV0aWMiOjF9.synthetic';
const SITE = 'https://example.com';
const siteRows = rows => rows.map(([input, expected = input]) => [SITE + input, SITE + expected]);
const joinParams = params => Object.entries(params).map(([name, value]) => `${name}=${value}`).join('&');

// 署名付き URL の正規の形。
const V4 = (prefix, algorithm, service, request, signature) => ({
  [`${prefix}-Algorithm`]: algorithm,
  [`${prefix}-Credential`]: `synthetic%2F20260101%2Fregion${service}%2F${request}`,
  [`${prefix}-Date`]: '20260101T000000Z',
  [`${prefix}-Expires`]: '900',
  [`${prefix}-SignedHeaders`]: 'host%3Bx-synthetic',
  [`${prefix}-Signature`]: signature,
});
const AWS_V4 = V4('X-Amz', 'AWS4-HMAC-SHA256', '%2Fs3', 'aws4_request', HEX_64);
const AWS_V4A = {
  ...V4('X-Amz', 'AWS4-ECDSA-P256-SHA256', '', 'aws4_request', HEX_64 + HEX_64 + HEX_KEY.slice(0, 12)),
  'X-Amz-Region-Set': 'us-east-1%2C%2A',
};
const GOOG_HMAC = V4('X-Goog', 'GOOG4-HMAC-SHA256', '%2Fstorage', 'goog4_request', HEX_64);
const GOOG_RSA = V4('X-Goog', 'GOOG4-RSA-SHA256', '%2Fstorage', 'goog4_request', HEX_64.repeat(8));
const AWS_V2 = { AWSAccessKeyId: 'SYNTHETICKEYID000000', Expires: '1767290400', Signature: `${'A'.repeat(27)}%3D` };
const CDN_CANNED = { Expires: '1767290400', Signature: `${'A'.repeat(342)}__`, 'Key-Pair-Id': 'KSYNTHETIC0000' };
// 配信用の鍵のカスタムポリシー。URL で使えない文字は置き換える。
const cdnPolicy = policy => Buffer.from(typeof policy === 'string' ? policy : JSON.stringify(policy)).toString('base64')
  .replace(/\+/g, '-').replace(/=/g, '_').replace(/\//g, '~');
const CDN_LIMIT = { DateLessThan: { 'AWS:EpochTime': 1767290400 } };
const CDN_STATEMENT = { Resource: 'https://example.com/a*', Condition: CDN_LIMIT };
const CDN_CUSTOM = { Policy: cdnPolicy({ Statement: [CDN_STATEMENT] }), Signature: `${'A'.repeat(96)}`, 'Key-Pair-Id': 'KSYNTHETIC0000' };
const AWS_V2_TEMPORARY = { ...AWS_V2, AWSAccessKeyId: 'ASIASYNTHETIC0000000' };
const S3_HOST = 'https://bucket.s3.region.amazonaws.com';

// 署名付きと判定する形は、ほかの対象の項目が混ざっていても変えない。
const signedRows = (params, origin = SITE) => [
  [`${origin}/a.pdf?${joinParams(params)}`],
  [`${origin}/a;jsessionid=1?token=1&${joinParams(params)}&X-Amz-Security-Token=a%2Fb%3D`],
];
// 必須の項目が 1 つ欠けた形と、値の形が違う形は、対象の項目を除く。
const brokenRows = (params, wrong, origin = SITE) => [
  ...Object.keys(params).map(name => {
    const rest = { ...params };
    delete rest[name];
    return rest;
  }),
  ...wrong.map(([name, value]) => ({ ...params, [name]: value })),
].map(broken => [`${origin}/a?token=1&${joinParams(broken)}`, `${origin}/a?${joinParams(broken)}`]);

const v4Wrong = prefix => [
  [`${prefix}-Algorithm`, '1'],
  [`${prefix}-Credential`, 'synthetic'],
  [`${prefix}-Credential`, 'synthetic%2F20260101%2Fregion%2Fs3%2Fother'],
  [`${prefix}-Date`, '2026-01-01'],
  [`${prefix}-Expires`, 'never'],
  [`${prefix}-SignedHeaders`, 'x-synthetic'],
  [`${prefix}-Signature`, ''],
  [`${prefix}-Signature`, 'synthetic'],
  [`${prefix}-Signature`, HEX_64.slice(1)],
];

const STORAGE_OBJECT = 'https://firebasestorage.googleapis.com/v0/b/synthetic.appspot.com/o/a%2Fb.png';
const MAP_IMAGE = 'https://api.mapbox.com/styles/v1/user/style/static/0,0,1/10x10@2x';
const MAP_TOKEN = 'pk.eyJzeW50aGV0aWMiOjF9.synthetic';
const RAW_FILE = 'https://raw.githubusercontent.com/owner/repo/main/dir/a.png';
const RAW_TOKEN = 'SYNTHETIC0000000000000000';
const ATTACHMENT = 'https://private-user-images.githubusercontent.com/10001/20002-synthetic.png';
const MEDIA_IMAGE = 'https://image.mux.com/synthetic/thumbnail.png';
const STORED_FILE = 'https://synthetic.supabase.co/storage/v1/object/sign/bucket/dir/a.png';
const DIRECT_STORED_FILE = STORED_FILE.replace('.supabase.co', '.storage.supabase.co');
const STREAM = 'https://stream.mux.com/synthetic';
const MAPBOX = 'https://api.mapbox.com';
const MAP_FILES = [
  '/styles/v1/user/style/tiles/1/0/0', '/styles/v1/user/style/tiles/512/1/0/0@2x', '/styles/v1/user/style/tiles/256/1/0/0.png',
  '/v4/user.tileset/1/0/0.png', '/v4/user.a,user.b/1/0/0@2x.jpg90', '/v4/user.tileset/1/0/0.grid.json', '/v4/user.tileset/1/0/0.mvt',
  '/v4/user.tileset/1/0/0.vector.pbf', '/v4/user.tileset/1/0/0.webp',
  '/styles/v1/user/style/sprite', '/styles/v1/user/style/sprite@2x.png', '/styles/v1/user/style/synthetic/sprite.json',
  '/fonts/v1/user/Font%20Regular,Other/0-255.pbf',
].map(path => MAPBOX + path);

const REOPEN_URL_TABLE = {
  '項目の名前で除く': siteRows([
    // 名前全体で判定する。大文字と小文字は区別せず、同じ名前は全部除く。
    ['/a?token=1&access_token=2&id_token=3&refresh_token=4&auth_token=5', '/a'],
    ['/a?Token=1&x=1&TOKEN=2&token=3', '/a?x=1'],
    ['/a?token', '/a'],
    ['/a?%74oken=1&y=%2F+%20&empty=&flag', '/a?y=%2F+%20&empty=&flag'],
    ['/a?token=1&&x=1', '/a?&x=1'],
    ['/a?x=1&token=1#section', '/a?x=1#section'],
    ['/a?oauth_token=1&id_token_hint=2&jwt=3&private_token=4&job_token=5&feed_token=6&x=1', '/a?x=1'],
    ['/a?PHPSESSID=1&jsessionid=2&CGISESSID=3&CFTOKEN=4&wstoken=5&X-Amz-Security-Token=6&x=1', '/a?x=1'],
    ['/a?Private_Token=1&private_token=2', '/a'],
    ['/a?zenid=1&x=1', '/a?x=1'],
    ['/a?ZenID=1&zenid=2', '/a'],
    ['/a?osCsid=1&x=1', '/a?x=1'],
    ['/a?OSCSID=1', '/a'],
  ]),
  'フラグメント': siteRows([
    ['/a#access_token=1&token_type=bearer&expires_in=60', '/a#token_type=bearer&expires_in=60'],
    ['/a#state=a%20b&id_token=1', '/a#state=a%20b'],
    ['/a#token=1', '/a'],
    ['/a#/path?token=1', '/a#/path'],
    ['/a#!/path?x=1&token=1', '/a#!/path?x=1'],
    ['/a#/access_token=1&state=2', '/a#/state=2'],
    ['/a#/access_token=1', '/a#/'],
    ['/a#/callback#access_token=1', '/a#/callback'],
    ['/a#redirect=/b?x=1&access_token=1', '/a#redirect=/b?x=1'],
    ['/a?token=1#/path?token=2&x=1', '/a#/path?x=1'],
    ['/a#phpsessid=1&x=1', '/a#x=1'],
    ['/a#/path?jwt=1', '/a#/path'],
    ['/a#zenid=1&osCsid=2&x=1', '/a#x=1'],
  ]),
  'ユーザー名とパスワード': [
    ['https://user:synthetic@example.com/a?token=1&x=1', `${SITE}/a?x=1`],
  ],
  'パスの区切り': siteRows([
    ['/a;jsessionid=1', '/a'],
    ['/a;JSessionID=1/b;jsessionid=2?x=%2F', '/a/b?x=%2F'],
    ['/a;v=1;jsessionid=2;w=3/b%20c;x', '/a;v=1;w=3/b%20c;x'],
    ['/a;jsessionid=1;jsessionid=2#section', '/a#section'],
    ['/a;jsessionid', '/a'],
    ['/;jsessionid=1', '/'],
    ['/;jsessionid=1/other.example/a', '//other.example/a'],
    ['/(S(abc))/other.example', '/other.example'],
    ['/(S(abc))//other.example', '//other.example'],
    ['/app/(S(abc))/page.aspx?x=1', '/app/page.aspx?x=1'],
    ['/(F(abc-_1))/a', '/a'],
    ['/(A(a)S(b)F(c))/a', '/a'],
    ['/(X(1)s(b))/a', '/a'],
    ['/%28S%28abc%29%29/a', '/a'],
    ['/(S(abc))', '/'],
    ['/a/..;jsessionid=1/b', '/a/..;/b'],
    ['/a/.;jsessionid=1/b', '/a/.;/b'],
  ]),
  'クエリの sid': siteRows([
    ['/secur/frontdoor.jsp?sid=1&retURL=%2Fhome', '/secur/frontdoor.jsp?retURL=%2Fhome'],
    ['/site/secur/frontdoor.jsp?SID=1', '/site/secur/frontdoor.jsp'],
    // 値が 32 桁の 16 進数なら、パスを問わず除く。
    [`/forum/index.php?sid=${HEX_KEY}`, '/forum/index.php'],
    [`/forum/search.php?search_id=1&sid=${HEX_KEY}`, '/forum/search.php?search_id=1'],
    [`/forum/faq.php?sid=${HEX_KEY}#f`, '/forum/faq.php#f'],
    [`/forum/ucp.php?i=1&sid=${HEX_KEY}`, '/forum/ucp.php?i=1'],
    [`/forum/?sid=${HEX_KEY}`, '/forum/'],
    [`/app.php/help?sid=${HEX_KEY}&x=1`, '/app.php/help?x=1'],
    [`/a?SID=${HEX_KEY.toUpperCase()}`, '/a'],
    // 形式の合う値が 1 つでもあれば、同じ名前は全部除く。
    [`/a?sid=1&sid=${HEX_KEY}&x=1`, '/a?x=1'],
  ]),
  'cfid': siteRows([
    [`/a.cfm?CFID=${UUID}&x=1`, '/a.cfm?x=1'],
    [`/a.cfm?cfid=${UUID.toUpperCase()}`, '/a.cfm'],
    // CFTOKEN と組の場合は、値の形を問わない。
    ['/a.cfm?CFID=123&CFTOKEN=456&x=1', '/a.cfm?x=1'],
    ['/a.cfm?cftoken=0&cfid=abc', '/a.cfm'],
    ['/a.cfm?cfid=1&cfid=2&CFTOKEN', '/a.cfm'],
    [`/a.cfm?cfid=1&cfid=${UUID}`, '/a.cfm'],
    ['/a#CFID=123&CFTOKEN=456&x=1', '/a#x=1'],
    [`/a#/path?cfid=${UUID}`, '/a#/path'],
  ]),
  'パスに含むキー': siteRows([
    [`/tokenpluginfile.php/${HEX_KEY}/12/component/content/1/a%20b.pdf`, '/pluginfile.php/12/component/content/1/a%20b.pdf'],
    [`/lms/tokenpluginfile.php/${HEX_KEY}/12/user/icon/f1?forcedownload=1#p`, '/lms/pluginfile.php/12/user/icon/f1?forcedownload=1#p'],
    [`/tokenpluginfile.php/${HEX_KEY}/12/a/b?token=1&x=1`, '/pluginfile.php/12/a/b?x=1'],
    // スラッシュ引数を使わない形。キーはクエリの token にある。
    [`/tokenpluginfile.php?token=${HEX_KEY}&file=%2F12%2Fcomponent%2Fcontent%2Fa.pdf`, '/pluginfile.php?file=%2F12%2Fcomponent%2Fcontent%2Fa.pdf'],
    [`/lms/tokenpluginfile.php?file=/12/a/b/c.png&token=${HEX_KEY}`, '/lms/pluginfile.php?file=/12/a/b/c.png'],
    // キーの形が合わない値は、項目だけを除く。
    ['/tokenpluginfile.php?token=1&file=%2F12%2Fa', '/tokenpluginfile.php?file=%2F12%2Fa'],
  ]),
  // 署名付き URL。必須の項目がすべてそろい、値の形が合うものは、パスとクエリを変えない。
  '署名付き（V4）': [
    ...[AWS_V4, AWS_V4A, GOOG_HMAC, GOOG_RSA].flatMap(params => signedRows(params)),
    // 項目の名前の大文字と小文字は区別しない。
    [`${SITE}/a?${joinParams(AWS_V4).replace(/X-Amz-/g, 'x-amz-')}&x-amz-security-token=4`],
    // フラグメントはサーバーへ送らないので、対象の項目を除き、ページ内の位置は残す。
    [`${SITE}/a?${joinParams(AWS_V4)}#access_token=1`, `${SITE}/a?${joinParams(AWS_V4)}`],
    [`${SITE}/a?${joinParams(AWS_V4)}#section`],
    [`https://user:synthetic@example.com/a?${joinParams(AWS_V4)}&X-Amz-Security-Token=1`, `${SITE}/a?${joinParams(AWS_V4)}&X-Amz-Security-Token=1`],
  ],
  '署名付き（V4）の形が合わない': [
    ...brokenRows(AWS_V4, [...v4Wrong('X-Amz'), ['X-Amz-Signature', HEX_64 + HEX_64]]),
    ...brokenRows(AWS_V4A, [['X-Amz-Signature', HEX_64]]),
    ...brokenRows(GOOG_HMAC, [...v4Wrong('X-Goog'), ['X-Goog-Credential', 'synthetic%2F20260101%2Fregion%2Fs3%2Faws4_request']]),
    ...brokenRows(GOOG_RSA, [['X-Goog-Signature', HEX_64]]),
    // 同じ項目が 2 つある形。
    [`${SITE}/a?${joinParams(AWS_V4)}&X-Amz-Date=20260101T000000Z&token=1`, `${SITE}/a?${joinParams(AWS_V4)}&X-Amz-Date=20260101T000000Z`],
    // フラグメントにある署名の項目は、署名付きとみなさない。
    [`${SITE}/a?token=1#${joinParams(AWS_V4)}`, `${SITE}/a#${joinParams(AWS_V4)}`],
  ],
  '署名付き（旧形式）': [
    ...signedRows(AWS_V2, S3_HOST),
    ...signedRows(AWS_V2, 'https://s3.amazonaws.com'),
    ...signedRows(AWS_V2, 'https://bucket.s3.cn-north-1.amazonaws.com.cn'),
  ],
  '署名付き（旧形式）の形かホストが合わない': [
    ...brokenRows(AWS_V2, [
      ['AWSAccessKeyId', '1'], ['Expires', 'never'], ['Signature', 'synthetic'], ['Signature', ''],
    ], S3_HOST),
    ...[SITE, 'https://amazonaws.com.example.com', 'https://notamazonaws.com', 'https://amazonaws.com.cn.example.com']
      .map(origin => [`${origin}/a?token=1&${joinParams(AWS_V2)}`, `${origin}/a?${joinParams(AWS_V2)}`]),
  ],
  '署名付き（配信用の鍵）': [
    ...signedRows(CDN_CANNED),
    ...signedRows(CDN_CUSTOM),
  ],
  '署名付き（配信用の鍵）の形が合わない': [
    ...brokenRows(CDN_CANNED, [
      ['Expires', 'never'], ['Signature', 'synthetic'], ['Signature', 'A'.repeat(800)], ['Key-Pair-Id', '4'],
    ]),
    ...brokenRows(CDN_CUSTOM, [
      ['Policy', 'synthetic'],
      ['Policy', `eyJ${'A'.repeat(101)}__`],
      ['Policy', cdnPolicy('synthetic '.repeat(10))],
      ['Policy', cdnPolicy(`null${' '.repeat(80)}`)],
      ['Policy', cdnPolicy({ Statement: CDN_STATEMENT, padding: 'a'.repeat(40) })],
      ['Policy', cdnPolicy({ Statement: [null], padding: 'a'.repeat(60) })],
      ['Policy', cdnPolicy({ Statement: [CDN_STATEMENT, CDN_STATEMENT] })],
      ['Policy', cdnPolicy({ Statement: [{ Resource: 'https://example.com/a', Condition: {} }] })],
      ['Policy', cdnPolicy({ Statement: [{ ...CDN_STATEMENT, Condition: { DateLessThan: { 'AWS:EpochTime': '1767290400' } } }] })],
      ['Policy', cdnPolicy({ Statement: [{ ...CDN_STATEMENT, Resource: 1 }] })],
      ['Policy', cdnPolicy({ Statement: [{ ...CDN_STATEMENT, Resource: 'synthetic' }] })],
    ]),
  ],
  // 対象のリソースは省略できる。
  '署名付き（配信用の鍵）の対象を省いた形': signedRows({ ...CDN_CUSTOM, Policy: cdnPolicy({ Statement: [{ Condition: CDN_LIMIT }] }) }),
  // 独自のドメインの旧形式で一時的な鍵を使う場合は、セッションの項目だけを残す。
  '旧形式の一時的な鍵で残す項目': [
    [`${SITE}/a;jsessionid=1?token=2&${joinParams(AWS_V2_TEMPORARY)}&X-Amz-Security-Token=a%2Fb%3D`,
      `${SITE}/a?${joinParams(AWS_V2_TEMPORARY)}&X-Amz-Security-Token=a%2Fb%3D`],
    [`${SITE}/a?${joinParams(AWS_V2_TEMPORARY)}&x-amz-security-token=1#X-Amz-Security-Token=2`,
      `${SITE}/a?${joinParams(AWS_V2_TEMPORARY)}&x-amz-security-token=1`],
    ...[
      [AWS_V2, 'X-Amz-Security-Token=1'],
      [AWS_V2_TEMPORARY, 'X-Amz-Security-Token=1&X-Amz-Security-Token=2'],
      [{ ...AWS_V2_TEMPORARY, Signature: 'synthetic' }, 'X-Amz-Security-Token=1'],
      [{ ...AWS_V2_TEMPORARY, Expires: 'never' }, 'X-Amz-Security-Token=1'],
    ].map(([params, extra]) => [`${SITE}/a?${joinParams(params)}&${extra}`, `${SITE}/a?${joinParams(params)}`]),
  ],
  // 配信や公開のための値で、ログインの状態を持たないもの。
  '公開のファイルを開く値は残す': [
    [`${STORAGE_OBJECT}?alt=media&token=${UUID}`],
    [`${STORAGE_OBJECT}?alt=media&token=${UUID}&access_token=1`, `${STORAGE_OBJECT}?alt=media&token=${UUID}`],
    [`${MAP_IMAGE}?access_token=${MAP_TOKEN}`],
    [`${MAP_IMAGE}?access_token=${MAP_TOKEN}&token=1&logo=false`, `${MAP_IMAGE}?access_token=${MAP_TOKEN}&logo=false`],
    [`${MEDIA_IMAGE}?token=${JWT}`],
    [`https://image.mux.com/synthetic/animated.gif?token=${JWT}`],
    [`https://stream.mux.com/synthetic.m3u8?token=${JWT}`],
    [`${STORED_FILE}?token=${JWT}`],
    [`https://synthetic.supabase.co/storage/v1/render/image/sign/bucket/a.png?token=${JWT}`],
    [`${STORED_FILE}?token=${JWT}&download=a.png`],
    ...['highest.mp4', 'audio.m4a', 'capped-1080p.mp4', 'highest.mp4?download=a'].map(name => [
      `${STREAM}/${name}${name.includes('?') ? '&' : '?'}token=${JWT}`,
    ]),
    [`${STREAM}/text/track-1.vtt?token=${JWT}`],
    [`${STREAM}/text/track-1.txt?token=${JWT}`],
    [`https://image.mux.com/synthetic/storyboard.vtt?format=webp&token=${JWT}`],
    [`https://image.mux.com/synthetic/storyboard.json?token=${JWT}`],
    ...MAP_FILES.map(file => [`${file}?access_token=${MAP_TOKEN}`]),
    // 公開用のトークンは、パスを問わず残す。
    ...[
      '/v4/mapbox.terrain-rgb/1/0/0.pngraw', '/rasterarrays/v1/user.tileset/1/0/0.mrt', '/styles/v1/user/style.html',
      '/styles/v1/user/style/wmts', '/styles/v1/user/style', '/v4/user.tileset.json', '/v4/user.tileset/tilequery/0,0.json',
      '/v4/user.tileset/1/0/0', '/fonts/v1/user/Font/a.pbf', '/tokens/v2',
    ].map(path => [`${MAPBOX}${path}?access_token=${MAP_TOKEN}`]),
    [`${MAPBOX}/styles/v1/user/style.html?title=false&access_token=${MAP_TOKEN}#2/0/0`],
  ],
  '公開のファイルを開く値の条件に合わなければ除く': [
    [`${STORAGE_OBJECT}?token=${UUID}`, STORAGE_OBJECT],
    [`${STORAGE_OBJECT}?alt=media&token=1`, `${STORAGE_OBJECT}?alt=media`],
    [`${STORAGE_OBJECT}?alt=media&token=${UUID}&token=1`, `${STORAGE_OBJECT}?alt=media`],
    ...siteRows([['/v0/b/a/o/b?alt=media&token=' + UUID, '/v0/b/a/o/b?alt=media']]),
    [`${MAP_IMAGE}?access_token=sk.synthetic`, MAP_IMAGE],
    [`${MAP_IMAGE}?access_token=tk.synthetic`, MAP_IMAGE],
    [`${MAP_IMAGE}?access_token=synthetic`, MAP_IMAGE],
    [`${MAP_IMAGE.replace('api.mapbox.com', 'api.mapbox.com.example.com')}?access_token=${MAP_TOKEN}`, MAP_IMAGE.replace('api.mapbox.com', 'api.mapbox.com.example.com')],
    [`${RAW_FILE}?token=${RAW_TOKEN}`, RAW_FILE],
    [`https://github.com/owner/repo/raw/main/a.png?token=${RAW_TOKEN}`, 'https://github.com/owner/repo/raw/main/a.png'],
    // 添付ファイル用の値は、通常どおり除く。
    [`${ATTACHMENT}?jwt=${JWT}`, ATTACHMENT],
    [`${ATTACHMENT}?jwt=synthetic`, ATTACHMENT],
    [`${ATTACHMENT}?token=${JWT}`, ATTACHMENT],
    ...siteRows([['/10001/20002.png?jwt=' + JWT, '/10001/20002.png']]),
    [`https://image.mux.com/synthetic?token=${JWT}`, 'https://image.mux.com/synthetic'],
    [`${MEDIA_IMAGE}?token=synthetic`, MEDIA_IMAGE],
    [`https://synthetic.supabase.co/storage/v1/object/authenticated/bucket/a.png?token=${JWT}`, 'https://synthetic.supabase.co/storage/v1/object/authenticated/bucket/a.png'],
    [`${STORED_FILE}?token=synthetic`, STORED_FILE],
    // 一覧にあるホストの形でなければ、ファイルも変換画像も除く。
    ...[DIRECT_STORED_FILE, DIRECT_STORED_FILE.replace('/object/', '/render/image/')].map(file => [
      `${file}?token=${JWT}`, file,
    ]),
    [`${STORED_FILE.replace('.supabase.co', '.other.supabase.co')}?token=${JWT}`, STORED_FILE.replace('.supabase.co', '.other.supabase.co')],
    ...['.mp4', '/dir/highest.mp4', '/highest.mp3', '/text/track-1.json', '/highest.mp4/a'].map(path => [
      `${STREAM}${path}?token=${JWT}`, `${STREAM}${path}`,
    ]),
    [`${STREAM}/highest.mp4?token=synthetic`, `${STREAM}/highest.mp4`],
    ...MAP_FILES.map(file => [`${file}?access_token=sk.synthetic`, file]),
    ...['/v4/user.tileset.json', '/styles/v1/user/style/wmts'].flatMap(path => [
      // 公開用でない値と、同じ名前に公開用でない値が混じる形。
      ...['sk.synthetic', 'tk.synthetic', 'synthetic'].map(value => [`${MAPBOX}${path}?access_token=${value}`, MAPBOX + path]),
      [`${MAPBOX}${path}?access_token=${MAP_TOKEN}&access_token=sk.synthetic`, MAPBOX + path],
    ]),
    // ホストが違えば、公開用の形でも除く。
    ...['https://events.mapbox.com', 'https://a.tiles.mapbox.com', SITE].map(origin => [
      `${origin}/v4/user.tileset.json?access_token=${MAP_TOKEN}`, `${origin}/v4/user.tileset.json`,
    ]),
    [`${STORED_FILE.replace('.supabase.co', '.supabase.co.example.com')}?token=${JWT}`, STORED_FILE.replace('.supabase.co', '.supabase.co.example.com')],
  ],
  // 独自のドメインの配信と、一覧に無い配信サービスの値は除く。
  '一覧に無いホストの配信の値は除く': [
    ...['/synthetic.m3u8', '/synthetic/thumbnail.png', '/storage/v1/object/sign/bucket/a.png', '/storage/v1/render/image/sign/bucket/a.png']
      .map(path => [`${SITE}${path}?token=${JWT}`, `${SITE}${path}`]),
    ...['https://static-map-tiles-api.arcgis.com/arcgis/rest/services/static-basemap-tiles-service/v1/arcgis/streets/static/tile/1/0/0']
      .map(file => [`${file}?token=synthetic`, file]),
  ],
  '除かない形': siteRows([
    ['/a?pageToken=1&token_type=a&tokens=2&my_access_token=3&q=token'],
    ['/a??token=1'],
    ['/a?q=a%20b+c&&x='],
    ['/a?code=1&key=2&ticket=3&sid=4&session=5&api_key=6&apikey=7&SAMLart=8&SAMLResponse=9&cfid=10'],
    ['/a?zenids=1&xoscsid=2&cftokens=3&cfid=4'],
    ['/a?'],
    ['/a#'],
    ['/a#section'],
    ['/a#token'],
    ['/a#/token'],
    ['/a#/path?pageToken=1'],
    ['/a#/users/token=1'],
    ['/a/token=1'],
    ['//other.example/a'],
    ['/a%3Bjsessionid=1'],
    ['/a;%6Asessionid=1'],
    ['/a;jsessionids=1;xjsessionid=2'],
    ['/a/jsessionid=1'],
    ['/(X(1))/a'],
    ['/(abc)/a'],
    ['/(S(abc))x/a'],
    ['/(Q(abc))/a'],
    ['/f(S(abc))/a'],
    ['/wiki/A_(B(c))'],
    ['/page.jsp?sid=1'],
    ['/frontdoor.jsp?sid=1'],
    // sid は、値が 32 桁の 16 進数でなければ残す。フラグメントの sid も残す。
    ['/ucp.php?sid=1'],
    [`/ucp.php?sid=${HEX_KEY}0`],
    [`/ucp.php?sid=${HEX_KEY.slice(1)}`],
    [`/ucp.php?sid=g${HEX_KEY.slice(1)}`],
    [`/a?sid=${UUID}`],
    [`/a?xsid=${HEX_KEY}`],
    [`/a#sid=${HEX_KEY}`],
    [`/a#/ucp.php?sid=${HEX_KEY}`],
    // cfid は、UUID の形でも CFTOKEN との組でもなければ残す。
    ['/a.cfm?cfid=123'],
    [`/a.cfm?cfid=${HEX_KEY}`],
    [`/a.cfm?cfid=${UUID}0`],
    // キーの形が合わない URL と、ファイルのパスが続かない URL。
    ['/tokenpluginfile.php/12/component/content/a.pdf'],
    [`/tokenpluginfile.php/${HEX_KEY}0/12/a`],
    [`/tokenpluginfile.php/${HEX_KEY}`],
    [`/tokenpluginfile.php/${HEX_KEY}/`],
    [`/mytokenpluginfile.php/${HEX_KEY}/12/a`],
    [`/pluginfile.php/${HEX_KEY}/12/a`],
    ['/tokenpluginfile.php?file=%2F12%2Fa'],
    // パスの括弧にアプリの名前が付く形。
    ['/app(c3ludGhldGlj)/a'],
  ]),
};

test('開き直す URL を表の通りにする', async t => {
  for (const [group, rows] of Object.entries(REOPEN_URL_TABLE)) {
    await t.test(group, async () => {
      const failures = [];
      for (const [input, expected = input] of rows) {
        const context = suspendable();
        context.browser.navigate(input, false, 5);
        await flushBrowserLoads();
        const actual = await reopenedUrl(context);
        if (actual !== expected) failures.push({ input, expected, actual });
        else if (new URL(actual).host !== new URL(input).host) failures.push({ input, actual, host: true });
      }
      assert.deepEqual(failures, []);
    });
  }
});
