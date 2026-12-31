'use strict';
// アプリ内ブラウザのログイン情報を消す処理と、保存済み Cookie の保存し直し（issue #847）。値はすべて合成したもの。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  createInternalBrowserData, toSetCookieParams, inspectCookieStore, createStorageLock, canEncrypt,
  RESAVE_MARKER_FILE, STORAGE_LOCK_FILE,
} = require('../utils/internalBrowserData');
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

// 保存ファイルの中身。names の行があり、todo の行は暗号化されていない。暗号化されていない行は plain 件、期限内の行は valid 件。
const rowKey = (name, scheme = 2, port = 443) => JSON.stringify(['a.example', name, '/', '', null, scheme, port]);
const store = (names = ['id'], { todo = [], plain = todo.length, valid = 0 } = {}) => ({
  valid, plain, keys: new Set(names.map(name => rowKey(name))), plainKeys: new Set(todo.map(name => rowKey(name))),
});
// 保存し直す前はすべて暗号化されておらず、書き込んだ後はすべて暗号化されている。
const resaved = (names = ['id']) => [store(names, { todo: names }), store(names)];

// stored は、保存ファイルを確かめるたびに先頭から 1 つずつ返す内容。尽きたら最後の内容を返す。
// left は、消した後の確認のたびに返す残りの Cookie の数。
// pages は保存領域を使っているページの URL。stuck の URL は閉じても残る。running は稼働中の Service Worker の数。
function setup(t, {
  cookies = [cookie()], setResult = () => ({ success: true }), flush = async () => {}, failing = [], hanging = {},
  stored = resaved(cookies.map(item => item.name)), left = [], pages = [], stuck = [], running = 0, openTabs = 0, hold = true, ...options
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
  let touched = 0;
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
    getSession: () => { touched++; return session; }, WebContentsView: View, partition: 'persist:test',
    getLockPath: () => path.join(storagePath, STORAGE_LOCK_FILE), storageWaitMs: 5,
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
  // 同じ保存領域を使う、別のプロセスの代わり。
  const other = createStorageLock(() => path.join(storagePath, STORAGE_LOCK_FILE));
  t.after(() => other.close());
  // 通常の起動と同じく、先に共有を取る。別のプロセスが先に動いている状況は hold: false にして作る。
  if (hold) data.onStorageReady(() => {});
  return { data, calls, warnings, views, marker, sets, named, storagePath, other, touched: () => touched };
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
    stored: resaved(['id']),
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

test('書き込みが返らないまま期限が来たら、通信を待たせたまま、消さずに再起動を案内する', async t => {
  const first = deferred();
  const { data, calls, marker, views } = setup(t, { setResult: () => first.promise, resaveTimeoutMs: 20 });
  let released = false;
  data.startCookieResave().then(() => { released = true; });
  await sleep(40);
  assert.equal(released, false);
  assert.ok(data.pendingCookieResave());
  const before = calls.length;
  assert.deepEqual(await data.clear(), { ok: false, restart: true, tabs: 0 });
  // 消す工程には入らず、ページも開けないままにする
  assert.deepEqual(calls.slice(before).map(call => call[0]), ['resumeTabs']);
  assert.equal(views[0].webContents.isDestroyed(), false);
  assert.ok(data.requestGuard.pageLoad());
  first.resolve({ success: true });
  await sleep(5);
  assert.equal(released, true);
  assert.equal(data.requestGuard.pageLoad(), null);
  assert.equal(views[0].webContents.isDestroyed(), true);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(await data.clear(), cleared);
});

test('書き込みの結果を確かめられなければ、占有とページと通信の停止を保ち、再起動を案内する', async t => {
  const seen = [];
  const context = setup(t, {
    cookies: [cookie(), cookie({ name: 'second' })], pages: ['https://a.example/'],
    setResult: () => { context.views[0].webContents.close(); throw new Error('target closed while handling command'); },
    onStalledChange: () => seen.push(context.data.requestGuard.stalled()),
  });
  const { data, calls, sets, marker, other, views } = context;
  await data.startCookieResave();
  let released = 0;
  data.requestGuard.pageLoad().then(() => { released++; });
  data.requestGuard.pending().then(() => { released++; });
  const before = calls.length;
  for (let count = 0; count < 2; count++) assert.deepEqual(await data.clear(), { ok: false, restart: true, tabs: 0 });
  await data.startCookieResave();
  await sleep(30);
  // 登録の追加、完了の記録、占有の解放、ページと通信の再開のどれも起きない
  assert.deepEqual([sets().length, views.length, fs.existsSync(marker), released], [1, 1, false, 0]);
  assert.equal(other.share(), 'busy');
  assert.deepEqual(calls.slice(before).map(call => call[0]), ['resumeTabs', 'resumeTabs']);
  assert.deepEqual(seen, ['restart']);
});

test('消すときは発行済みの書き込みが返るまで消去も読み戻しもせず、返った後に消してから読み戻す', async t => {
  const first = deferred();
  const { data, calls, sets, marker } = setup(t, {
    cookies: [cookie(), cookie({ name: 'second' })], setResult: () => first.promise,
  });
  data.startCookieResave();
  await sleep(5);
  const pressed = calls.length;
  const clearing = data.clear();
  await sleep(5);
  const destructive = ['suspendTabs', 'clearData', 'clearStorageData', 'clearAuthCache', 'clearCache', 'flushStore'];
  assert.deepEqual(calls.slice(pressed).filter(call => destructive.includes(call[0])), []);
  calls.push(['writeReturned']);
  first.resolve({ success: true });
  assert.deepEqual(await clearing, cleared);
  const order = calls.slice(pressed).map(call => call[0]);
  assert.ok(order.indexOf('writeReturned') < order.indexOf('clearData'));
  assert.ok(order.lastIndexOf('clearData') < order.indexOf('flushStore'));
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

// 起動をまたいで残る保存ファイルの代わり。書き込みは flushStore() で保存ファイルに反映する。
const fakeDisk = names => {
  const plain = new Set(names);
  const written = new Set();
  return {
    plain,
    options: {
      flush: async () => { for (const name of written) plain.delete(name); written.clear(); },
      inspectStore: () => store(names, { todo: [...plain] }),
    },
    write: name => { written.add(name); },
  };
};

test('打ち切られた保存し直しは、次の起動で残りの Cookie から進み、そろったら記録する', async t => {
  const names = ['c0', 'c1', 'c2', 'c3', 'c4'];
  const cookies = names.map(name => cookie({ name }));
  const disk = fakeDisk(names);
  // 3 件目の応答だけを、打ち切りより後に返す。
  const first = setup(t, {
    cookies, ...disk.options, resaveTimeoutMs: 100,
    setResult: async params => {
      if (params.name === 'c2') await sleep(200);
      disk.write(params.name);
      return { success: true };
    },
  });
  await first.data.startCookieResave();
  await sleep(10);
  assert.deepEqual(first.sets().map(params => params.name), ['c0', 'c1', 'c2']);
  assert.deepEqual([...disk.plain], ['c3', 'c4']);
  assert.equal(fs.existsSync(first.marker), false);

  const second = setup(t, {
    cookies, ...disk.options, setResult: params => { disk.write(params.name); return { success: true }; },
  });
  await second.data.startCookieResave();
  assert.deepEqual(second.sets().map(params => params.name), ['c3', 'c4']);
  assert.equal(fs.existsSync(second.marker), true);
});

test('暗号化されていない行は、登録し直す前の保存元の方式と区切りでも対応を取る', async t => {
  const partitionKey = { topLevelSite: 'https://b.example', hasCrossSiteAncestor: true };
  const cookies = [
    cookie({ name: 'done' }),
    cookie({ name: 'source', sourceScheme: 'NonSecure', sourcePort: 80 }),
    cookie({ name: 'part', session: true, expires: -1, partitionKey }),
  ];
  const keys = new Set([rowKey('done'), rowKey('source', 2, 80)]);
  const plainKeys = new Set([rowKey('source', 1, 80),
    JSON.stringify(['a.example', 'part', '/', 'https://b.example', true, 2, 443])]);
  const { data, sets, marker } = setup(t, {
    cookies, stored: [{ valid: 3, plain: 2, keys, plainKeys }, { valid: 3, plain: 0, keys, plainKeys: new Set() }],
  });
  await data.startCookieResave();
  assert.deepEqual(sets().map(params => params.name), ['source', 'part']);
  assert.equal(fs.existsSync(marker), true);
});

test('対応する Cookie が分からない行があれば、残りの Cookie も後に続けて登録し、記録しない', async t => {
  const names = ['id', 'second', 'third'];
  const cookies = names.map(name => cookie({ name }));
  const { data, sets, marker } = setup(t, { cookies, stored: [store(names, { todo: ['second', 'unknown'] })] });
  await data.startCookieResave();
  assert.deepEqual(sets().map(params => params.name), ['second', 'id', 'third']);
  assert.equal(fs.existsSync(marker), false);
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

test('保存ファイルに永続 Cookie の行が無ければ記録せず、後から保存された Cookie を次の起動で処理する', async t => {
  for (const empty of [null, store([])]) {
    const cookies = [];
    let file = [empty];
    let reads = 0;
    const { data, sets, marker } = setup(t, { cookies, inspectStore: () => file[Math.min(reads++, file.length - 1)] });
    await data.startCookieResave();
    assert.equal(fs.existsSync(marker), false);
    cookies.push(cookie());
    [file, reads] = [resaved(), 0];
    await data.startCookieResave();
    assert.deepEqual([sets().length, fs.existsSync(marker)], [1, true]);
  }
});

test('暗号化されていない行が残るときは記録しない', async t => {
  const { data, marker } = setup(t, { stored: [store(['id'], { todo: ['id'] })] });
  await data.startCookieResave();
  assert.equal(fs.existsSync(marker), false);
});

test('件数が同じでも行が入れ替わっていれば、無い Cookie だけを登録し直す', async t => {
  const cookies = [cookie(), cookie({ name: 'soon', expires: Math.floor(Date.now() / 1000) + 30 })];
  const [before, full] = resaved(['id', 'soon']);
  const swapped = store(['id', 'other']);
  for (const [after, recorded] of [[[swapped, full], true], [[swapped], false]]) {
    const { data, sets, marker } = setup(t, { cookies, stored: [before, ...after] });
    await data.startCookieResave();
    assert.deepEqual(sets().map(params => params.name), ['id', 'soon', 'soon']);
    assert.equal(fs.existsSync(marker), recorded);
  }
});

test('行が揃わなければ、同じ起動の中では 1 回だけ登録し直し、残りは次の起動でやり直す', async t => {
  const cookies = [cookie(), cookie({ name: 'second' })];
  const { data, sets, marker } = setup(t, { cookies, stored: resaved(['id']) });
  await data.startCookieResave();
  assert.deepEqual(sets().map(params => params.name), ['id', 'second', 'second']);
  await sleep(20);
  assert.equal(sets().length, 3);
  assert.equal(fs.existsSync(marker), false);
});

test('保存元の方式かポートだけが違う行は、同じ Cookie の行とは数えない', async t => {
  for (const key of [rowKey('id', 1, 443), rowKey('id', 2, 8443), rowKey('id', 0, -1)]) {
    const { data, marker, sets } = setup(t, { stored: [{ valid: 1, plain: 0, keys: new Set([key]) }] });
    await data.startCookieResave();
    assert.equal(fs.existsSync(marker), false, key);
    assert.equal(sets().length, 2, key);
  }
});

test('保存元の値は、登録した後に保存ファイルへ入る値にそろえて照合する', async t => {
  for (const [extra, key] of [
    [{ sourceScheme: 'NonSecure', sourcePort: 80 }, rowKey('id', 2, 80)],
    [{ secure: false, sourceScheme: 'NonSecure', sourcePort: 80 }, rowKey('id', 1, 80)],
    [{ sourceScheme: 'Unset', sourcePort: -1 }, rowKey('id', 0, -1)],
  ]) {
    const { data, marker } = setup(t, { cookies: [cookie(extra)], stored: [{ valid: 1, plain: 0, keys: new Set([key]) }] });
    await data.startCookieResave();
    assert.equal(fs.existsSync(marker), true, key);
  }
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

test('応答が期限を超えた消去は、残りの工程を続け、終わるまで読み込みと通信を止めたままにする', async t => {
  const hung = deferred();
  const { data, calls, named } = setup(t, { hanging: { clearStorageData: hung.promise }, clearTimeoutMs: 20, openTabs: 1 });
  assert.deepEqual(await data.clear(), { ok: false, pending: true, runId: 1, tabs: 1 });
  assert.equal(data.requestGuard.blocked(), true);
  let loadable = false;
  data.requestGuard.pageLoad().then(() => { loadable = true; });
  const before = calls.length;
  assert.deepEqual(await data.clear(), { ok: false, pending: true, runId: 1, tabs: 1 });
  assert.equal(calls.length, before);
  assert.equal(named('resumeTabs').length, 0);
  assert.equal(loadable, false);
  hung.resolve();
  await sleep(5);
  assert.deepEqual(calls.slice(before).map(call => call[0]), ['clearAuthCache', 'clearCache', 'closeAllConnections',
    'flushStorageData', 'flushStore', 'resumeTabs']);
  assert.equal(data.requestGuard.blocked(), false);
  assert.equal(loadable, true);
  assert.deepEqual(await data.clear(), { ok: true, tabs: 1 });
});

test('時間が経っても終わらない消去は再起動を案内し、終わるまで新しい消去を始めない', async t => {
  const hung = deferred();
  const { data, calls } = setup(t, { hanging: { clearStorageData: hung.promise }, clearTimeoutMs: 10, clearRestartAfterMs: 30 });
  assert.deepEqual(await data.clear(), { ok: false, pending: true, runId: 1, tabs: 0 });
  await sleep(40);
  const before = calls.length;
  assert.deepEqual(await data.clear(), { ok: false, pending: true, restart: true, runId: 1, tabs: 0 });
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
  // 起動中に残れば失敗、保存ファイルにだけ残れば再起動の案内を返す。
  for (const [options, result] of [
    [{ left: [1] }, { ok: false, tabs: 0 }],
    [{ left: [1], stored: [store([], { valid: 1 })] }, { ok: false, tabs: 0 }],
    [{ stored: [store([], { valid: 1 })], openTabs: 1 }, { ok: false, restart: true, tabs: 1 }],
  ]) {
    const stuck = setup(t, options);
    assert.deepEqual(await stuck.data.clear(), result);
    assert.equal(stuck.named('clearData').length, 5);
    assert.equal(stuck.named('resumeTabs').length, 1);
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
    await tick();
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

test('保存ファイルから値の列を取り出さず、件数と、期限内の永続 Cookie の行を見分ける項目を読む', t => {
  const { DatabaseSync } = require('node:sqlite');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-cookie-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(inspectCookieStore(directory), null);
  const database = new DatabaseSync(path.join(directory, 'Cookies'));
  database.exec(`CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, top_frame_site_key TEXT,
    has_cross_site_ancestor INTEGER, source_scheme INTEGER, source_port INTEGER,
    value TEXT, encrypted_value BLOB, has_expires INTEGER, expires_utc INTEGER)`);
  const insert = database.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)');
  const at = seconds => (BigInt(seconds) + 11_644_473_600n) * 1_000_000n;
  const now = Math.floor(Date.now() / 1000);
  insert.run('a.example', 'encrypted', '/', '', 2, 443, '', Buffer.from('v10x'), 1, at(now + 30));
  insert.run('a.example', 'plain', '/', 'https://b.example', 1, 80, 'synthetic', Buffer.alloc(0), 1, at(future));
  insert.run('.a.example', 'session', '/', '', 2, 443, '', Buffer.alloc(0), 0, 0n);
  insert.run('a.example', 'expired', '/', '', 2, 443, '', Buffer.from('v10x'), 1, 1n);
  database.close();
  const result = inspectCookieStore(directory);
  assert.deepEqual([result.valid, result.plain], [3, 2]);
  assert.deepEqual([...result.plainKeys].sort(), [
    JSON.stringify(['.a.example', 'session', '/', '', null, 2, 443]),
    JSON.stringify(['a.example', 'plain', '/', 'https://b.example', true, 1, 80]),
  ]);
  assert.deepEqual([...result.keys].sort(), [
    JSON.stringify(['a.example', 'encrypted', '/', '', null, 2, 443]),
    JSON.stringify(['a.example', 'plain', '/', 'https://b.example', true, 1, 80]),
  ]);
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

// 状態と出来事の表。状態ごとに、ページを開く・通信・「すべて消す」・遅れた応答の扱いを確かめる。
//   open    ページの読み込み（now: すぐ始める / wait: 待たせる）
//   network 通信（pass: 通す / wait: 待たせる / cancel: 取り消す）
//   notice  画面に出す案内（waiting: 別のアプリの処理待ち / restart: 再起動 / 省略: 出さない）
//   clear   「すべて消す」の結果（proceed は、遅れた応答が返ってから結果が決まる）
//   after   保留の原因が解けた後の open と network と notice（held は、終了まで待たせ続けて再起動を案内する）
//   steps   保存データを消す工程を実行する回数
//   untouched 専用のセッションに一度も触れない
const ok = { ok: true, tabs: 0 };
const restart = { ok: false, restart: true, tabs: 0 };
const inUse = { ok: false, inUse: true, tabs: 0 };
const writeHeld = async (t, resaveTimeoutMs, wait) => {
  const held = deferred();
  const context = setup(t, { setResult: () => held.promise, resaveTimeoutMs, clearTimeoutMs: 2000 });
  context.data.startCookieResave();
  await sleep(wait);
  return { ...context, respond: () => held.resolve({ success: true }) };
};
const clearHeld = async (t, options, wait) => {
  const held = deferred();
  const context = setup(t, { hanging: { clearStorageData: held.promise }, ...options });
  context.data.clear();
  await sleep(wait);
  return { ...context, respond: () => held.resolve() };
};
// 別のプロセスが占有している間に起動した状態。
const startedWhileOccupied = async (t, options, wait = 0) => {
  const context = setup(t, { hold: false, ...options });
  assert.equal(context.other.occupy(), 'ok');
  context.data.onStorageReady(() => {});
  await context.data.startCookieResave();
  await sleep(wait);
  return { ...context, respond: () => context.other.close() };
};
const STATES = [
  { name: '待機', make: async t => setup(t), open: 'now', network: 'pass', clear: ok, steps: 1 },
  { name: '保存し直し中（書き込みの応答待ち）', make: t => writeHeld(t, 2000, 5), open: 'wait', network: 'wait', clear: 'proceed', steps: 1 },
  { name: '書き込みの応答待ちのまま期限超過', make: t => writeHeld(t, 20, 40), open: 'wait', network: 'wait', notice: 'restart', clear: restart, steps: 0 },
  {
    name: '書き込みの結果が不明',
    make: async t => {
      const context = setup(t, {
        setResult: () => { context.views[0].webContents.close(); throw new Error('target closed'); },
      });
      await context.data.startCookieResave();
      return context;
    },
    open: 'wait', network: 'wait', notice: 'restart', clear: restart, after: 'held', steps: 0,
  },
  {
    name: '次の起動でのやり直し待ち',
    make: async t => {
      const context = setup(t, { setResult: () => ({ success: false }) });
      await context.data.startCookieResave();
      return context;
    },
    open: 'now', network: 'pass', clear: ok, steps: 1,
  },
  { name: '消去中', make: t => clearHeld(t, {}, 5), open: 'wait', network: 'cancel', clear: 'proceed', steps: 1 },
  { name: '消去が 30 秒超過', make: t => clearHeld(t, { clearTimeoutMs: 10 }, 30), open: 'wait', network: 'cancel',
    clear: { ok: false, pending: true, runId: 1, tabs: 0 }, steps: 1 },
  { name: '消去が 5 分超過', make: t => clearHeld(t, { clearTimeoutMs: 10, clearRestartAfterMs: 20 }, 40), open: 'wait', network: 'cancel',
    clear: { ok: false, pending: true, restart: true, runId: 1, tabs: 0 }, steps: 1 },
  {
    name: '別のプロセスが保存領域を使用中',
    make: async t => {
      const context = setup(t);
      assert.equal(context.other.share(), 'ok');
      await context.data.startCookieResave();
      return context;
    },
    open: 'now', network: 'pass', clear: inUse, steps: 0,
  },
  { name: '別のプロセスが保存し直しか消去を実行中', make: t => startedWhileOccupied(t, {}), open: 'wait', network: 'wait', clear: inUse, steps: 0, untouched: true },
  { name: '別のプロセスの処理が長引いている', make: t => startedWhileOccupied(t, { storageNoticeMs: 10 }, 30), open: 'wait', network: 'wait',
    notice: 'waiting', clear: inUse, steps: 0, untouched: true },
  {
    name: 'ロックのファイルを開けない',
    make: async t => {
      const context = setup(t, { hold: false });
      const file = path.join(context.storagePath, STORAGE_LOCK_FILE);
      fs.mkdirSync(file);
      context.data.onStorageReady(() => {});
      await context.data.startCookieResave();
      return { ...context, respond: () => fs.rmdirSync(file) };
    },
    open: 'wait', network: 'wait', notice: 'restart', clear: restart, steps: 0, untouched: true,
  },
];
const opening = data => (data.requestGuard.pageLoad() ? 'wait' : 'now');
const network = data => (data.requestGuard.blocked() ? 'cancel' : data.requestGuard.pending() ? 'wait' : 'pass');

for (const state of STATES) {
  test(`状態と出来事: ${state.name}`, async t => {
    const { data, sets, named, respond, touched } = await state.make(t);
    assert.equal(opening(data), state.open, 'ページを開く');
    assert.equal(network(data), state.network, '通信');
    assert.equal(data.requestGuard.stalled(), state.notice || null, '案内');
    // 時間が経っても、アプリが自分から書き込みを始めることはない。
    const writes = sets().length;
    await sleep(20);
    assert.equal(sets().length, writes, '書き込みの追加');
    const result = data.clear();
    if (state.clear === 'proceed') {
      let settled = false;
      result.then(() => { settled = true; });
      await sleep(5);
      assert.equal(settled, false, '応答が返る前に結果を返さない');
      respond();
      assert.deepEqual(await result, ok);
    } else {
      assert.deepEqual(await result, state.clear, '「すべて消す」');
      if (state.untouched) assert.equal(touched(), 0, '専用のセッション');
      respond?.();
    }
    await sleep(20);
    const held = state.after === 'held';
    assert.equal(opening(data), held ? 'wait' : 'now', '解けた後にページを開く');
    assert.equal(network(data), held ? 'wait' : 'pass', '解けた後の通信');
    assert.equal(data.requestGuard.stalled(), held ? 'restart' : null, '解けた後の案内');
    assert.equal(named('clearStorageData').length, state.steps, '消去の回数');
    assert.equal(sets().length, writes, '消した後の書き込みの追加');
  });
}

// 2 つのプロセスの組み合わせ。切り替えの途中は、ロックのファイルへの命令に割り込んで作る。
const lockPair = t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-storage-pair-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, STORAGE_LOCK_FILE);
  const locks = [createStorageLock(() => file), createStorageLock(() => file)];
  t.after(() => locks.forEach(lock => lock.close()));
  return { file, first: locks[0], second: locks[1] };
};
// statement を実行する直前に、1 回だけ interrupt を呼ぶ。
const interruptBefore = (t, statement, skip, interrupt) => {
  const { DatabaseSync } = require('node:sqlite');
  const exec = DatabaseSync.prototype.exec;
  let seen = 0;
  const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === statement && seen++ === skip) interrupt();
    return exec.call(this, sql);
  });
  return () => mock.mock.restore();
};

test('2 つのプロセスが同時に占有へ切り替えようとしても、どちらも占有できず共有を保つ', t => {
  const { first, second } = lockPair(t);
  assert.deepEqual([first.share(), second.share()], ['ok', 'ok']);
  let answer;
  // 先の側が共有を手放し、占有を取る直前（BEGIN EXCLUSIVE は切り替え用、共有の順で 2 回目）。
  const restore = interruptBefore(t, 'BEGIN EXCLUSIVE', 1, () => { answer = [second.occupy(), second.held()]; });
  assert.equal(first.occupy(), 'busy');
  restore();
  assert.deepEqual(answer, ['busy', 'shared']);
  assert.deepEqual([first.held(), second.held()], ['shared', 'shared']);
});

test('占有している間に起動した側は共有を取れず、占有へも切り替えられない', t => {
  const { first, second } = lockPair(t);
  first.share();
  assert.equal(first.occupy(), 'ok');
  assert.deepEqual([second.share(), second.occupy(), second.held()], ['busy', 'busy', null]);
});

test('占有から共有へ戻る途中で別のプロセスが割り込んでも、占有を取れない', t => {
  const { first, second } = lockPair(t);
  first.share();
  assert.equal(first.occupy(), 'ok');
  let answer;
  // 占有を手放した後、共有を取り直す直前。
  const restore = interruptBefore(t, 'BEGIN', 0, () => { answer = [second.share(), second.occupy(), second.held()]; });
  assert.equal(first.unoccupy(), 'ok');
  restore();
  assert.deepEqual(answer, ['ok', 'busy', 'shared']);
  assert.equal(second.occupy(), 'busy');
  first.close();
  assert.equal(second.occupy(), 'ok');
});

test('ロックのファイルを開けなければ error を返し、開けるようになれば取れる', t => {
  const { file, first } = lockPair(t);
  fs.mkdirSync(file);
  assert.deepEqual([first.share(), first.occupy(), first.held()], ['error', 'error', null]);
  fs.rmdirSync(file);
  assert.equal(first.share(), 'ok');
});

test('共有を取れるまで専用のセッションの準備を呼ばず、取れたら登録の順に呼ぶ', async t => {
  const { data, other } = setup(t, { hold: false });
  assert.equal(other.occupy(), 'ok');
  const order = [];
  data.onStorageReady(() => order.push('help'));
  data.onStorageReady(() => order.push('browser'));
  assert.equal(data.requestGuard.storageReady(), false);
  await sleep(20);
  assert.deepEqual(order, []);
  other.unoccupy();
  await sleep(20);
  assert.deepEqual(order, ['help', 'browser']);
  assert.equal(data.requestGuard.storageReady(), true);
  data.onStorageReady(() => order.push('reopened'));
  assert.deepEqual(order, ['help', 'browser', 'reopened']);
});

test('保存し直しの保留中に始めた読み込みは、続けて消去が始まっても、消去が終わるまで待つ', async t => {
  const write = deferred();
  const clearStep = deferred();
  const { data } = setup(t, { setResult: () => write.promise, hanging: { clearStorageData: clearStep.promise } });
  data.startCookieResave();
  await sleep(5);
  let loadable = false;
  data.requestGuard.pageLoad().then(() => { loadable = true; });
  const clearing = data.clear();
  write.resolve({ success: true });
  await sleep(10);
  assert.equal(data.pendingCookieResave(), null);
  assert.equal(loadable, false);
  clearStep.resolve();
  await clearing;
  await sleep(5);
  assert.equal(loadable, true);
});

test('取り込みが保存し直しを待っている間の終了は、何も書き換えないため待たない', async t => {
  const write = deferred();
  const { data } = setup(t, { setResult: () => write.promise });
  data.startCookieResave();
  await sleep(5);
  const job = data.beginImport();
  let worked = false;
  const replaced = job.replace(async () => { worked = true; });
  let stopped = false;
  data.stopImport().then(() => { stopped = true; });
  await sleep(5);
  assert.equal(stopped, true);
  write.resolve({ success: true });
  assert.deepEqual(await replaced, { reason: 'cancelled' });
  assert.equal(worked, false);
  job.end();
});

test('保存し直しの書き込みが返らない間に取り込みが待っていても、消去は期限で再起動の案内を返す', async t => {
  const write = deferred();
  const { data } = setup(t, { setResult: () => write.promise, resaveTimeoutMs: 20, clearTimeoutMs: 2000 });
  data.startCookieResave();
  await sleep(5);
  const job = data.beginImport();
  const replaced = job.replace(async () => {});
  assert.deepEqual(await data.clear(), { ok: false, restart: true, tabs: 0 });
  write.resolve({ success: true });
  assert.deepEqual(await replaced, { reason: 'cancelled' });
  job.end();
});

test('保存し直しと消去が終われば、保存領域は共有に戻る', async t => {
  for (const action of ['startCookieResave', 'clear']) {
    const { data, other, storagePath } = setup(t);
    await data[action]();
    await sleep(5);
    assert.equal(other.occupy(), 'busy', action);
    assert.equal(other.share(), 'ok', action);
    assert.equal(fs.statSync(path.join(storagePath, STORAGE_LOCK_FILE)).size, 0, action);
  }
});

test('別のプロセスが保存領域を使っている間は保存し直しで何も書き換えず、空いた後の起動で行う', async t => {
  const { data, sets, views, marker, other } = setup(t);
  assert.equal(other.share(), 'ok');
  await data.startCookieResave();
  assert.deepEqual([views.length, sets().length, fs.existsSync(marker)], [0, 0, false]);
  other.close();
  await data.startCookieResave();
  assert.deepEqual([sets().length, fs.existsSync(marker)], [1, true]);
});

test('通知の先は、案内を出すときと消すときに呼ぶ', async t => {
  const held = deferred();
  const seen = [];
  const context = setup(t, {
    setResult: () => held.promise, resaveTimeoutMs: 20,
    onStalledChange: () => seen.push(context.data.requestGuard.stalled()),
  });
  context.data.startCookieResave();
  await sleep(40);
  assert.deepEqual(seen, ['restart']);
  held.resolve({ success: true });
  await sleep(5);
  assert.deepEqual(seen, ['restart', null]);
});

test('鍵の準備は、暗号化して戻した文字列が一致したときだけ使えるとする', async () => {
  let given;
  const storage = (encrypt, decrypt) => ({ encryptStringAsync: encrypt, decryptStringAsync: decrypt });
  const keep = async text => { given = text; return Buffer.from('x'); };
  assert.equal(await canEncrypt(storage(keep, async () => ({ result: given, shouldReEncrypt: false }))), true);
  assert.equal(await canEncrypt(storage(keep, async () => ({ result: 'other', shouldReEncrypt: false }))), false);
  const reject = async () => { throw new Error('synthetic-secret'); };
  assert.equal(await canEncrypt(storage(reject, async () => ({ result: given }))), false);
  assert.equal(await canEncrypt(storage(keep, reject)), false);
});

test('準備の確認で暗号化が拒否されたら、Cookie を登録せず完了の記録も作らない', async t => {
  const safeStorage = {
    encryptStringAsync: async () => { throw new Error('synthetic-secret'); },
    decryptStringAsync: async () => ({ result: '' }),
  };
  const { data, sets, views, marker, warnings } = setup(t, { isEncryptionAvailable: () => canEncrypt(safeStorage) });
  await data.startCookieResave();
  assert.deepEqual([views.length, sets().length, fs.existsSync(marker)], [0, 0, false]);
  assert.doesNotMatch(warnings.join('\n'), /synthetic-secret/);
});

// 保存領域のロックのファイルへの共有の取り直しを失敗させる。戻り値で元に戻す。
const failSharing = t => {
  const { DatabaseSync } = require('node:sqlite');
  const exec = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'BEGIN') throw Object.assign(new Error('disk I/O error'), { errcode: 10 });
    return exec.call(this, sql);
  });
  return () => mock.mock.restore();
};

test('共有を取り直せるまで、切り替え用のロックを放さない', t => {
  // 占有を取れなかった後と、占有を終えた後の両方。
  for (const exclusive of [false, true]) {
    const { first, second } = lockPair(t);
    assert.deepEqual([first.share(), second.share()], ['ok', 'ok']);
    if (exclusive) second.close();
    if (exclusive) assert.equal(first.occupy(), 'ok');
    const restore = failSharing(t);
    if (exclusive) assert.equal(first.unoccupy(), 'error');
    else assert.equal(first.occupy(), 'busy');
    restore();
    assert.equal(first.held(), null);
    assert.equal(second.share(), 'ok');
    assert.equal(second.occupy(), 'busy');
    assert.equal(first.share(), 'ok');
    first.close();
    assert.equal(second.occupy(), 'ok');
    second.close();
  }
});

test('準備の途中で共有を失ったら、残りの準備は取り直すまで待つ', async t => {
  // 先に両方を登録して取り直しで進める場合と、次の登録をきっかけに進める場合。
  for (const onRegister of [false, true]) {
    const { data, other } = setup(t, { hold: false });
    assert.equal(other.occupy(), 'ok');
    const order = [];
    let restore;
    data.onStorageReady(() => {
      order.push('first');
      restore = failSharing(t);
      data.startCookieResave();
    });
    const second = () => data.onStorageReady(() => order.push('second'));
    if (!onRegister) second();
    // 相手は共有を持ったまま残るため、準備の中の占有は成り立たず、共有へ戻るところで失う。
    other.unoccupy();
    if (onRegister) second();
    await sleep(30);
    assert.deepEqual(order, ['first'], String(onRegister));
    assert.equal(data.requestGuard.storageReady(), false);
    restore();
    await sleep(30);
    assert.deepEqual(order, ['first', 'second'], String(onRegister));
  }
});

test('共有をすぐ取れる通常の起動では、準備を登録した順にその場で呼ぶ', t => {
  const { data } = setup(t, { hold: false });
  const order = [];
  data.onStorageReady(() => order.push('help'));
  assert.deepEqual(order, ['help']);
  data.onStorageReady(() => order.push('resave'));
  data.onStorageReady(() => order.push('browser'));
  assert.deepEqual(order, ['help', 'resave', 'browser']);
});

test('実際の 2 つのプロセスで、共有は両立して占有は取れず、強制終了で解放される', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-storage-lock-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, STORAGE_LOCK_FILE);
  const start = async method => {
    const child = spawn(process.execPath, ['--experimental-sqlite', '-e',
      'const { createStorageLock } = require(process.argv[1]); globalThis.lock = createStorageLock(() => process.argv[2]);'
      + 'process.stdout.write(lock[process.argv[3]]()); setInterval(() => {}, 1000);',
      require.resolve('../utils/internalBrowserData'), file, method], { stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => child.kill('SIGKILL'));
    const exited = new Promise(resolve => child.once('exit', resolve));
    const answer = String(await new Promise(resolve => child.stdout.once('data', resolve)));
    return { answer, kill: async () => { child.kill('SIGKILL'); await exited; } };
  };
  const mine = createStorageLock(() => file);
  t.after(() => mine.close());

  const sharing = await start('share');
  assert.equal(sharing.answer, 'ok');
  assert.equal(mine.share(), 'ok');
  assert.equal(mine.occupy(), 'busy');
  // 占有を取れなかった後も、共有は持ち続ける。
  assert.equal(mine.held(), 'shared');
  const second = await start('occupy');
  assert.equal(second.answer, 'busy');
  await second.kill();
  await sharing.kill();
  assert.equal(mine.occupy(), 'ok');
  mine.close();

  const occupying = await start('occupy');
  assert.equal(occupying.answer, 'ok');
  assert.equal(mine.share(), 'busy');
  assert.equal(mine.occupy(), 'busy');
  await occupying.kill();
  assert.equal(mine.share(), 'ok');
  assert.equal(mine.occupy(), 'ok');
});

test('途中経過を返した消去は、時間切れと結果を同じ実行の番号で知らせる', async t => {
  const hung = deferred();
  const states = [];
  const { data } = setup(t, {
    hanging: { clearStorageData: hung.promise }, clearTimeoutMs: 10, clearRestartAfterMs: 30, openTabs: 2,
    onClearStateChange: state => states.push(state),
  });
  assert.deepEqual(await data.clear(), { ok: false, pending: true, runId: 1, tabs: 2 });
  assert.deepEqual(states, []);
  await sleep(40);
  assert.deepEqual(states, [{ ok: false, pending: true, restart: true, runId: 1, tabs: 2 }]);
  hung.resolve();
  await sleep(5);
  assert.deepEqual(states.slice(1), [{ ok: true, runId: 1, tabs: 2 }]);
});

test('途中経過を返した消去が失敗した場合も知らせ、次の実行は別の番号にする', async t => {
  let failFirst;
  const first = new Promise((_, reject) => { failFirst = reject; });
  const hung = [{ promise: first }, deferred()];
  let next = 0;
  const states = [];
  const hanging = { get clearStorageData() { return hung[next].promise; } };
  const { data } = setup(t, { hanging, clearTimeoutMs: 10, onClearStateChange: state => states.push(state) });
  assert.equal((await data.clear()).runId, 1);
  failFirst(new Error('synthetic'));
  await sleep(5);
  next = 1;
  assert.equal((await data.clear()).runId, 2);
  hung[1].resolve();
  await sleep(5);
  assert.deepEqual(states, [{ ok: false, runId: 1, tabs: 0 }, { ok: true, runId: 2, tabs: 0 }]);
});

test('期限内に終わる消去は、状態を知らせない', async t => {
  const states = [];
  const { data } = setup(t, { onClearStateChange: state => states.push(state) });
  assert.deepEqual(await data.clear(), { ok: true, tabs: 0 });
  assert.deepEqual(states, []);
});

test('消去の状態は、アプリの画面にだけ送る', () => {
  const root = path.join(__dirname, '..');
  const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  assert.equal(source.split("'internal-browser:clear-state'").length - 1, 1);
  assert.match(source, /win\.webContents\.send\('internal-browser:clear-state', state\)/);
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  assert.match(preload.match(/const ON_CHANNELS = new Set\(\[([\s\S]*?)\]\)/)[1], /'internal-browser:clear-state'/);
});
