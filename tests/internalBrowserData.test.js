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

// stored は、保存ファイルを数えるたびに先頭から 1 つずつ返す件数。尽きたら最後の値を返す。
// left は、消した後の確認のたびに返す残りの Cookie の数。
function setup(t, {
  cookies = [cookie()], setResult = () => ({ success: true }), flush = async () => {}, failing = [], hanging = {},
  stored = [{ kept: cookies.length, plain: 0 }], left = [], ...options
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
    clearData: step('clearData'), clearStorageData: step('clearStorageData'), clearAuthCache: step('clearAuthCache'),
    clearCache: step('clearCache'), closeAllConnections: step('closeAllConnections'), flushStorageData: step('flushStorageData'),
  };
  class View {
    constructor() {
      let closed = false;
      this.webContents = {
        loadURL: async () => {},
        isDestroyed: () => closed,
        close: () => { closed = true; },
        debugger: {
          attach() {},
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
    log: { warn: message => warnings.push(message) }, ...options,
  });
  const marker = path.join(storagePath, RESAVE_MARKER_FILE);
  const sets = () => calls.filter(call => call[0] === 'Network.setCookie').map(call => call[1]);
  return { data, calls, warnings, views, marker, sets };
}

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

test('応答が返らないときは打ち切ってページを閉じ、通信の保留を解く', async t => {
  const { data, marker, views } = setup(t, { setResult: () => new Promise(() => {}), resaveTimeoutMs: 20 });
  await data.startCookieResave();
  assert.equal(data.pendingCookieResave(), null);
  assert.equal(views[0].webContents.isDestroyed(), true);
  assert.equal(fs.existsSync(marker), false);
});

test('消すときは保存し直しを止めてから消し、消した Cookie を登録し直さない', async t => {
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const { data, calls, sets, marker } = setup(t, {
    cookies: [cookie(), cookie({ name: 'second' })], setResult: () => first,
  });
  data.startCookieResave();
  await sleep(5);
  const cleared = data.clear();
  await tick();
  assert.equal(calls.some(call => call[0] === 'clearData'), false);
  release({ success: true });
  assert.deepEqual(await cleared, { ok: true });
  assert.equal(sets().length, 1);
  assert.equal(fs.existsSync(marker), false);
});

test('消すときは Cookie・保存データ・HTTP 認証・キャッシュを消して書き込みまで行う', async t => {
  const { data, calls } = setup(t);
  assert.deepEqual(await data.clear(), { ok: true });
  assert.deepEqual(calls.map(call => call[0]), ['closeAllConnections', 'clearData', 'clearStorageData',
    'clearAuthCache', 'clearCache', 'closeAllConnections', 'flushStorageData', 'flushStore']);
  assert.ok(calls[1][1].dataTypes.includes('cookies'));
  assert.equal(calls[1][1].dataTypes.includes('downloads'), false);
});

test('一部の工程が失敗しても残りを消し、失敗を返す', async t => {
  const { data, calls, warnings } = setup(t, { failing: ['clearData'] });
  assert.deepEqual(await data.clear(), { ok: false });
  assert.equal(calls.at(-1)[0], 'flushStore');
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

test('書き換える前に件数を数えられないときは、書き換えない', async t => {
  for (const inspectStore of [() => null, () => { throw new Error('synthetic-secret'); }]) {
    const { data, sets, marker, warnings } = setup(t, { inspectStore });
    await data.startCookieResave();
    assert.equal(sets().length, 0);
    assert.equal(fs.existsSync(marker), false);
    assert.doesNotMatch(warnings.join('\n'), /synthetic-secret/);
  }
});

test('暗号化されていない行が残るときは記録しない', async t => {
  const { data, marker } = setup(t, { stored: [{ kept: 1, plain: 1 }] });
  await data.startCookieResave();
  assert.equal(fs.existsSync(marker), false);
});

test('保存ファイルの行が欠けたら登録し直し、揃ったときだけ記録する', async t => {
  const full = { kept: 1, plain: 0 };
  for (const [after, recorded] of [[[{ kept: 0, plain: 0 }, full], true], [[{ kept: 0, plain: 0 }], false], [[null], false]]) {
    const { data, sets, marker } = setup(t, { stored: [full, ...after] });
    await data.startCookieResave();
    assert.equal(sets().length, 2);
    assert.equal(fs.existsSync(marker), recorded);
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
    const cleared = interrupt === 'clear' ? data.clear() : null;
    await done;
    // 書き込みが終わったと確かめられないうちは、消去を成功にしない。
    assert.deepEqual(await (cleared || data.clear()), { ok: false });
    flushed.resolve();
    await sleep(5);
    assert.equal(fs.existsSync(marker), false, interrupt);
    assert.deepEqual(await data.clear(), { ok: true });
  }
});

test('応答が期限を超えた消去は、後から次の工程へ進まず、終わるまで新しい消去を始めない', async t => {
  const hung = deferred();
  const { data, calls } = setup(t, { hanging: { clearData: hung.promise }, clearTimeoutMs: 20 });
  assert.deepEqual(await data.clear(), { ok: false, pending: true });
  assert.equal(data.requestGuard.blocked(), false);
  const before = calls.length;
  assert.deepEqual(await data.clear(), { ok: false, pending: true });
  assert.equal(calls.length, before);
  hung.resolve();
  await sleep(5);
  assert.equal(calls.length, before);
  assert.deepEqual(await data.clear(), { ok: true });
});

test('終わらない消去があっても、時間が経てばもう一度消せる', async t => {
  const hanging = { clearData: new Promise(() => {}) };
  const { data } = setup(t, { hanging, clearTimeoutMs: 10, clearAbandonMs: 30 });
  assert.deepEqual(await data.clear(), { ok: false, pending: true });
  await sleep(40);
  delete hanging.clearData;
  assert.deepEqual(await data.clear(), { ok: true });
});

test('消した後に Cookie が残れば消し直し、上限まで残れば失敗を返す', async t => {
  const count = calls => calls.filter(call => call[0] === 'clearData').length;
  const retried = setup(t, { left: [2, 0] });
  assert.deepEqual(await retried.data.clear(), { ok: true });
  assert.equal(count(retried.calls), 2);
  assert.deepEqual(retried.calls.filter(call => call[0] === 'clearData')[1][1], { dataTypes: ['cookies'] });
  const stuck = setup(t, { left: [1] });
  assert.deepEqual(await stuck.data.clear(), { ok: false });
  assert.equal(count(stuck.calls), 4);
});

test('消している間だけ通信を止め、失敗しても解除する', async t => {
  for (const failing of [[], ['clearData', 'flushStore']]) {
    const { data } = setup(t, { failing });
    assert.equal(data.requestGuard.blocked(), false);
    const cleared = data.clear();
    assert.equal(data.requestGuard.blocked(), true);
    await cleared;
    assert.equal(data.requestGuard.blocked(), false);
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

test('保存ファイルは件数だけを数え、期限切れと暗号化されていない行を区別する', t => {
  const { DatabaseSync } = require('node:sqlite');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-cookie-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(inspectCookieStore(directory), null);
  const database = new DatabaseSync(path.join(directory, 'Cookies'));
  database.exec('CREATE TABLE cookies (value TEXT, encrypted_value BLOB, has_expires INTEGER, expires_utc INTEGER)');
  const insert = database.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?)');
  const later = (BigInt(future) + 11_644_473_600n) * 1_000_000n;
  insert.run('', Buffer.from('v10x'), 1, later);
  insert.run('synthetic', Buffer.alloc(0), 1, later);
  insert.run('', Buffer.alloc(0), 0, 0n);
  insert.run('', Buffer.from('v10x'), 1, 1n);
  database.close();
  assert.deepEqual(inspectCookieStore(directory), { kept: 3, plain: 2 });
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
  for (const channel of ['menu', 'clear-data', 'reload-tabs']) {
    assert.match(source, new RegExp(`ipcMain\\.handle\\('internal-browser:${channel}', \\(event[^\\n]*\\n\\s+if \\(!isInternalBrowserSender\\(event\\)`));
  }
});
