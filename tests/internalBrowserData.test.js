'use strict';
// アプリ内ブラウザのログイン情報を消す処理と、保存済み Cookie の保存し直し（issue #847）。値はすべて合成したもの。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInternalBrowserData, toSetCookieParams, inspectCookieStore, RESAVE_MARKER_FILE } = require('../utils/internalBrowserData');
const { buildInternalBrowserMenuTemplate } = require('../utils/internalBrowserMenu');

const future = Math.floor(Date.now() / 1000) + 86400;
const cookie = (extra = {}) => ({
  name: 'id', value: 'synthetic-secret', domain: 'a.example', path: '/', secure: true, httpOnly: true,
  session: false, expires: future, priority: 'Medium', sourceScheme: 'Secure', sourcePort: 443, ...extra,
});
const tick = () => new Promise(resolve => setImmediate(resolve));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// 保存ファイルの中身。names の行があり、暗号化されていない行は plain 件、期限内の行は valid 件。
const store = (names = ['id'], { plain = 0, valid = 0 } = {}) => ({
  valid, plain, keys: new Set(names.map(name => JSON.stringify(['a.example', name, '/', '', null]))),
});

// stored は、保存ファイルを確かめるたびに先頭から 1 つずつ返す内容。尽きたら最後の内容を返す。
// left は、消した後の確認のたびに返す残りの Cookie の数。
// pages は保存領域を使っているページの URL。stuck の URL は閉じても残る。running は稼働中の Service Worker の数。
function setup(t, {
  cookies = [cookie()], setResult = () => ({ success: true }), flush = async () => {}, failing = [], hanging = {},
  stored = [store(cookies.map(item => item.name))], left = [], pages = [], stuck = [], running = 0, openTabs = 0, ...options
} = {}) {
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-browser-data-'));
  t.after(() => fs.rmSync(storagePath, { recursive: true, force: true }));
  const calls = [];
  const warnings = [];
  const views = [];
  const step = name => async (...args) => {
    calls.push([name, ...args]);
    if (failing.includes(name)) throw new Error(`synthetic-secret ${name}`);
    await hanging[name];
  };
  let inspected = 0;
  let verified = 0;
  const session = {
    storagePath,
    cookies: {
      flushStore: async () => { calls.push(['flushStore']); await flush(); },
      get: async () => Array.from({ length: left[Math.min(verified++, left.length - 1)] || 0 }, () => cookie()),
    },
    serviceWorkers: { getAllRunning: () => Object.fromEntries(Array.from({ length: running }, (_, id) => [id, {}])) },
    clearData: step('clearData'), clearStorageData: step('clearStorageData'), clearAuthCache: step('clearAuthCache'),
    clearCache: step('clearCache'), closeAllConnections: step('closeAllConnections'), flushStorageData: step('flushStorageData'),
  };
  const openPages = pages.map(url => {
    let closed = false;
    return {
      getURL: () => url,
      isDestroyed: () => closed,
      close: options => { calls.push(['closePage', url, options]); closed = !stuck.includes(url); },
    };
  });
  class View {
    constructor() {
      let closed = false;
      this.webContents = {
        loadURL: async () => {},
        getURL: () => 'about:blank',
        isDestroyed: () => closed,
        close: () => { closed = true; },
        debugger: {
          attach() {},
          isAttached: () => !closed,
          sendCommand: async (method, params) => {
            calls.push([method, params]);
            if (method === 'Network.getAllCookies') return { cookies };
            return setResult(params);
          },
        },
      };
      views.push(this);
    }
  }
  const data = createInternalBrowserData({
    getSession: () => session, WebContentsView: View, partition: 'persist:test',
    isEncryptionAvailable: async () => true,
    inspectStore: () => stored[Math.min(inspected++, stored.length - 1)],
    getPages: () => [...openPages, ...views.map(view => view.webContents)],
    tabs: {
      suspend: () => { calls.push(['suspendTabs']); return openTabs; },
      resume: () => { calls.push(['resumeTabs']); },
    },
    log: { warn: message => warnings.push(message) }, pageStopTimeoutMs: 40, ...options,
  });
  const marker = path.join(storagePath, RESAVE_MARKER_FILE);
  const sets = () => calls.filter(call => call[0] === 'Network.setCookie').map(call => call[1]);
  const named = name => calls.filter(call => call[0] === name);
  return { data, calls, warnings, views, marker, sets, named };
}
const cleared = { ok: true, tabs: 0 };

test('hostOnly の Cookie はドメインを渡さず、ドメイン Cookie はドメインを渡す', () => {
  assert.equal('domain' in toSetCookieParams(cookie()), false);
  assert.equal(toSetCookieParams(cookie({ domain: '.a.example' })).domain, '.a.example');
  assert.equal(toSetCookieParams(cookie({ domain: '.a.example' })).url, 'https://a.example/');
});

test('URL の方式は Secure 属性に合わせ、属性・期限・区切りを引き継ぐ', () => {
  const plain = toSetCookieParams(cookie({ secure: false }));
  assert.equal(plain.url, 'http://a.example/');
  assert.equal(plain.secure, false);
  const partitionKey = { topLevelSite: 'https://b.example', hasCrossSiteAncestor: true };
  assert.deepEqual(toSetCookieParams(cookie({ sameSite: 'None', partitionKey })), {
    url: 'https://a.example/', name: 'id', value: 'synthetic-secret', path: '/', secure: true, httpOnly: true,
    priority: 'Medium', sameSite: 'None', expires: future, partitionKey, sourceScheme: 'Secure', sourcePort: 443,
  });
});

test('期限の無い Cookie は期限を渡さず、指定の無い SameSite は指定しないままにする', () => {
  const params = toSetCookieParams(cookie({ session: true, expires: -1 }));
  assert.equal('expires' in params, false);
  assert.equal('sameSite' in params, false);
});

test('Secure なのに保存元が http の Cookie は、保存元の方式だけを省き、ポートは引き継ぐ', () => {
  const params = toSetCookieParams(cookie({ sourceScheme: 'NonSecure', sourcePort: 80 }));
  assert.equal('sourceScheme' in params, false);
  assert.equal(params.sourcePort, 80);
});

test('保存し直しはディスクへの書き込みを待ってから記録し、次の起動では何もしない', async t => {
  let release;
  const flushed = new Promise(resolve => { release = resolve; });
  const { data, marker, sets, views } = setup(t, { flush: () => flushed });
  const done = data.startCookieResave();
  assert.equal(data.pendingCookieResave(), done);
  await tick();
  assert.equal(fs.existsSync(marker), false);
  release();
  await done;
  assert.equal(sets().length, 1);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.existsSync(`${marker}.tmp`), false);
  assert.equal(data.pendingCookieResave(), null);
  assert.equal(views[0].webContents.isDestroyed(), true);
  await data.startCookieResave();
  assert.equal(views.length, 1);
});

test('期限切れと、区切りを復元できない Cookie は登録し直さない', async t => {
  const { data, sets, marker } = setup(t, {
    cookies: [cookie(), cookie({ name: 'old', expires: 1 }), cookie({ name: 'opaque', partitionKeyOpaque: true })],
    stored: [store(['id'])],
  });
  await data.startCookieResave();
  assert.deepEqual(sets().map(params => params.name), ['id']);
  assert.equal(fs.existsSync(marker), true);
});

test('登録や書き込みに失敗したら記録せず、値をログに出さない', async t => {
  const failures = [
    { setResult: () => ({ success: false }) },
    { setResult: () => { throw new Error('synthetic-secret'); } },
    { flush: async () => { throw new Error('synthetic-secret'); } },
  ];
  for (const options of failures) {
    const { data, marker, warnings } = setup(t, options);
    await data.startCookieResave();
    assert.equal(fs.existsSync(marker), false);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /synthetic-secret/);
  }
});

test('応答が返らないときは通信の保留を解き、書き込みの結果を待てるようページは閉じない', async t => {
  const first = deferred();
  const { data, marker, views } = setup(t, { setResult: () => first.promise, resaveTimeoutMs: 20 });
  await data.startCookieResave();
  assert.equal(data.pendingCookieResave(), null);
  assert.equal(views[0].webContents.isDestroyed(), false);
  assert.equal(fs.existsSync(marker), false);
  // 書き込みの結果が分からないうちは、消去を成功にせず再起動を案内する
  assert.deepEqual(await data.clear(), { ok: false, restart: true, tabs: 0 });
  assert.equal(views[0].webContents.isDestroyed(), false);
  first.resolve({ success: true });
  await sleep(5);
  assert.equal(views[0].webContents.isDestroyed(), true);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(await data.clear(), cleared);
});

test('書き込みの結果を確かめられなければ、その後の消去も成功にしない', async t => {
  const { data, views } = setup(t, {
    setResult: () => { views[0].webContents.close(); throw new Error('target closed while handling command'); },
  });
  await data.startCookieResave();
  for (let count = 0; count < 2; count++) assert.deepEqual(await data.clear(), { ok: false, restart: true, tabs: 0 });
});

test('消すときは保存し直しを止めてから消し、消した Cookie を登録し直さない', async t => {
  const first = deferred();
  const { data, calls, sets, marker } = setup(t, {
    cookies: [cookie(), cookie({ name: 'second' })], setResult: () => first.promise,
  });
  data.startCookieResave();
  await sleep(5);
  const clearing = data.clear();
  await sleep(5);
  assert.equal(calls.some(call => call[0] === 'clearData'), false);
  first.resolve({ success: true });
  assert.deepEqual(await clearing, cleared);
  assert.equal(sets().length, 1);
  assert.equal(fs.existsSync(marker), false);
});

test('打ち切った後や消した後に書き込みの完了が返っても、記録しない', async t => {
  for (const interrupt of ['timeout', 'clear']) {
    const flushed = deferred();
    let flushes = 0;
    // 2 回目の書き込みの完了（登録し直した後）だけを遅らせる。
    const { data, sets, marker } = setup(t, {
      flush: () => (++flushes === 2 ? flushed.promise : Promise.resolve()), resaveTimeoutMs: 30,
    });
    const done = data.startCookieResave();
    await sleep(5);
    assert.equal(sets().length, 1);
    const clearing = interrupt === 'clear' ? data.clear() : null;
    await done;
    if (clearing) assert.deepEqual(await clearing, cleared);
    flushed.resolve();
    await sleep(5);
    assert.equal(fs.existsSync(marker), false, interrupt);
  }
});

test('消すときは、タブとページと Service Worker を止めてから消し、確かめてから読み込み直す', async t => {
  const { data, calls, named } = setup(t, {
    pages: ['https://a.example/popup', 'about:blank'], openTabs: 2,
  });
  assert.deepEqual(await data.clear(), { ok: true, tabs: 2 });
  assert.deepEqual(calls.map(call => call[0]), ['suspendTabs', 'closePage', 'clearData', 'closeAllConnections',
    'clearData', 'clearStorageData', 'clearAuthCache', 'clearCache', 'closeAllConnections', 'flushStorageData',
    'flushStore', 'resumeTabs']);
  assert.deepEqual(named('closePage')[0].slice(1), ['https://a.example/popup', { waitForBeforeUnload: false }]);
  assert.deepEqual(named('clearData')[0][1], { dataTypes: ['serviceWorkers'] });
  assert.ok(named('clearData')[1][1].dataTypes.includes('cookies'));
  assert.equal(named('clearData')[1][1].dataTypes.includes('downloads'), false);
});

test('ページや Service Worker が止まらなければ、消したうえで失敗を返し、タブは読み込み直す', async t => {
  for (const options of [{ pages: ['https://a.example/'], stuck: ['https://a.example/'] }, { running: 1 }]) {
    const { data, named } = setup(t, options);
    assert.deepEqual(await data.clear(), { ok: false, tabs: 0 });
    assert.equal(named('clearStorageData').length, 1);
    assert.equal(named('resumeTabs').length, 1);
  }
});

test('一部の工程が失敗しても残りを消し、失敗を返してタブを読み込み直す', async t => {
  const { data, named, warnings } = setup(t, { failing: ['clearData'] });
  assert.deepEqual(await data.clear(), { ok: false, tabs: 0 });
  assert.equal(named('flushStorageData').length, 1);
  assert.equal(named('resumeTabs').length, 1);
  assert.doesNotMatch(warnings.join('\n'), /synthetic-secret/);
});

test('暗号化の鍵が使えないときは、何も書き換えず記録もしない', async t => {
  const { data, calls, views, marker, warnings } = setup(t, { isEncryptionAvailable: async () => false });
  await data.startCookieResave();
  assert.equal(views.length, 0);
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(warnings.length, 1);
});

test('書き換える前に保存ファイルを読めないときは、書き換えない', async t => {
  for (const inspectStore of [() => null, () => { throw new Error('synthetic-secret'); }]) {
    const { data, sets, marker, warnings } = setup(t, { inspectStore });
    await data.startCookieResave();
    assert.equal(sets().length, 0);
    assert.equal(fs.existsSync(marker), false);
    assert.doesNotMatch(warnings.join('\n'), /synthetic-secret/);
  }
});

test('暗号化されていない行が残るときは記録しない', async t => {
  const { data, marker } = setup(t, { stored: [store(['id'], { plain: 1 })] });
  await data.startCookieResave();
  assert.equal(fs.existsSync(marker), false);
});

test('件数が同じでも行が入れ替わっていれば、無い Cookie だけを登録し直す', async t => {
  const cookies = [cookie(), cookie({ name: 'soon', expires: Math.floor(Date.now() / 1000) + 30 })];
  const full = store(['id', 'soon']);
  const swapped = store(['id', 'other']);
  for (const [after, recorded] of [[[swapped, full], true], [[swapped], false]]) {
    const { data, sets, marker } = setup(t, { cookies, stored: [full, ...after] });
    await data.startCookieResave();
    assert.deepEqual(sets().map(params => params.name), ['id', 'soon', 'soon']);
    assert.equal(fs.existsSync(marker), recorded);
  }
});

test('行が揃わなければ、アプリが動いている間は無い Cookie だけを登録し直す', async t => {
  const cookies = [cookie(), cookie({ name: 'second' })];
  const partial = store(['id']);
  const { data, sets, marker } = setup(t, {
    cookies, stored: [partial, partial, partial, partial, store(['id', 'second'])], resaveRetryMs: 10,
  });
  await data.startCookieResave();
  assert.equal(fs.existsSync(marker), false);
  await sleep(40);
  assert.deepEqual(sets().map(params => params.name), ['id', 'second', 'second', 'second']);
  assert.equal(fs.existsSync(marker), true);
});

test('消した後は、登録し直しの予定を取り消す', async t => {
  const { data, sets } = setup(t, { cookies: [cookie()], stored: [store([])], resaveRetryMs: 20 });
  await data.startCookieResave();
  const before = sets().length;
  await data.clear();
  await sleep(40);
  assert.equal(sets().length, before);
});

test('空や壊れた完了の記録は未完了として扱う', async t => {
  for (const [content, redo] of [['', true], ['{"version":', true], ['{}', true], ['{"version":2}', true], ['null', true], ['{"version":1}\n', false]]) {
    const { data, sets, marker } = setup(t);
    fs.writeFileSync(marker, content);
    await data.startCookieResave();
    assert.equal(sets().length, redo ? 1 : 0, JSON.stringify(content));
  }
});

test('期限が来たら取り消し、発行済みの書き込みが返るのを待ってから通信を再開する', async t => {
  const first = deferred();
  const { data, sets, marker } = setup(t, {
    cookies: [cookie(), cookie({ name: 'second' })], setResult: () => first.promise, resaveTimeoutMs: 100,
  });
  let released = false;
  data.startCookieResave().then(() => { released = true; });
  await sleep(90);
  assert.equal(released, false);
  first.resolve({ success: true });
  await sleep(1);
  assert.equal(released, true);
  assert.equal(sets().length, 1);
  assert.equal(fs.existsSync(marker), false);
});

test('応答が期限を超えた消去は、後から次の工程へ進まず、終わってからタブを読み込み直す', async t => {
  const hung = deferred();
  const { data, calls, named } = setup(t, { hanging: { clearStorageData: hung.promise }, clearTimeoutMs: 20, openTabs: 1 });
  assert.deepEqual(await data.clear(), { ok: false, pending: true, tabs: 1 });
  assert.equal(data.requestGuard.blocked(), false);
  const before = calls.length;
  assert.deepEqual(await data.clear(), { ok: false, pending: true, tabs: 1 });
  assert.equal(calls.length, before);
  assert.equal(named('resumeTabs').length, 0);
  hung.resolve();
  await sleep(5);
  assert.deepEqual(calls.slice(before).map(call => call[0]), ['resumeTabs']);
  assert.deepEqual(await data.clear(), { ok: true, tabs: 1 });
});

test('時間が経っても終わらない消去は再起動を案内し、終わるまで新しい消去を始めない', async t => {
  const hung = deferred();
  const { data, calls } = setup(t, { hanging: { clearStorageData: hung.promise }, clearTimeoutMs: 10, clearRestartAfterMs: 30 });
  assert.deepEqual(await data.clear(), { ok: false, pending: true, tabs: 0 });
  await sleep(40);
  const before = calls.length;
  assert.deepEqual(await data.clear(), { ok: false, pending: true, restart: true, tabs: 0 });
  assert.equal(calls.length, before);
  hung.resolve();
  await sleep(5);
  assert.deepEqual(await data.clear(), cleared);
});

test('起動中か保存ファイルに Cookie が残れば消し直し、上限まで残れば失敗を返す', async t => {
  for (const options of [{ left: [2, 0] }, { stored: [store([], { valid: 1 }), store([])] }]) {
    const retried = setup(t, options);
    assert.deepEqual(await retried.data.clear(), cleared);
    assert.equal(retried.named('clearData').length, 3);
    assert.deepEqual(retried.named('clearData')[2][1], { dataTypes: ['cookies'] });
  }
  for (const options of [{ left: [1] }, { stored: [store([], { valid: 1 })] }]) {
    const stuck = setup(t, options);
    assert.deepEqual(await stuck.data.clear(), { ok: false, tabs: 0 });
    assert.equal(stuck.named('clearData').length, 5);
  }
});

test('保存ファイルを読めなければ、空とは扱わず失敗を返す', async t => {
  for (const inspectStore of [() => null, () => { throw new Error('synthetic-secret'); }]) {
    const { data, warnings } = setup(t, { inspectStore });
    assert.deepEqual(await data.clear(), { ok: false, tabs: 0 });
    assert.doesNotMatch(warnings.join('\n'), /synthetic-secret/);
  }
});

test('消している間だけ通信と読み込みを止め、失敗しても解除する', async t => {
  for (const failing of [[], ['clearData', 'flushStorageData']]) {
    const { data } = setup(t, { failing });
    assert.equal(data.requestGuard.blocked(), false);
    assert.equal(data.requestGuard.pageLoad(), null);
    const clearing = data.clear();
    assert.equal(data.requestGuard.blocked(), true);
    let loadable = false;
    data.requestGuard.pageLoad().then(() => { loadable = true; });
    await clearing;
    assert.equal(data.requestGuard.blocked(), false);
    assert.equal(data.requestGuard.pageLoad(), null);
    assert.equal(loadable, true);
  }
});

test('消す前に送った通信だけ、応答の Cookie を保存させない', async t => {
  const { data } = setup(t);
  const { requestGuard } = data;
  requestGuard.sent(1);
  requestGuard.sent(2);
  requestGuard.finished(2);
  assert.equal(requestGuard.stripsCookies(1), false);
  await data.clear();
  requestGuard.sent(3);
  assert.deepEqual([1, 2, 3].map(requestGuard.stripsCookies), [true, false, false]);
  requestGuard.finished(1);
  assert.equal(requestGuard.stripsCookies(1), false);
});

test('保存ファイルから値の列を取り出さず、件数と Cookie を見分ける項目を読む', t => {
  const { DatabaseSync } = require('node:sqlite');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-cookie-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(inspectCookieStore(directory), null);
  const database = new DatabaseSync(path.join(directory, 'Cookies'));
  database.exec(`CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, top_frame_site_key TEXT,
    has_cross_site_ancestor INTEGER, value TEXT, encrypted_value BLOB, has_expires INTEGER, expires_utc INTEGER)`);
  const insert = database.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)');
  const at = seconds => (BigInt(seconds) + 11_644_473_600n) * 1_000_000n;
  const now = Math.floor(Date.now() / 1000);
  insert.run('a.example', 'encrypted', '/', '', '', Buffer.from('v10x'), 1, at(now + 30));
  insert.run('a.example', 'plain', '/', '', 'synthetic', Buffer.alloc(0), 1, at(future));
  insert.run('.a.example', 'session', '/', 'https://b.example', '', Buffer.alloc(0), 0, 0n);
  insert.run('a.example', 'expired', '/', '', '', Buffer.from('v10x'), 1, 1n);
  database.close();
  const result = inspectCookieStore(directory);
  assert.deepEqual([result.valid, result.plain, result.keys.size], [3, 2, 4]);
  assert.ok(result.keys.has(JSON.stringify(['a.example', 'encrypted', '/', '', null])));
  assert.ok(result.keys.has(JSON.stringify(['.a.example', 'session', '/', 'https://b.example', true])));
});

test('メニューは項目の id を選択の処理へ渡す', () => {
  const selected = [];
  const template = buildInternalBrowserMenuTemplate(id => selected.push(id));
  assert.deepEqual(template.map(item => item.label), ['アプリ内ブラウザのログイン情報を消す…']);
  template[0].click();
  assert.deepEqual(selected, ['clear-data']);
});

test('メニュー・消す・再読み込みの IPC は、どれも送信元を確かめてから処理する', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  for (const channel of ['menu', 'clear-data']) {
    assert.match(source, new RegExp(`ipcMain\\.handle\\('internal-browser:${channel}', \\(event[^\\n]*\\n\\s+if \\(!isInternalBrowserSender\\(event\\)`));
  }
});
