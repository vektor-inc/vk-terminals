'use strict';
// アプリ内ブラウザのログイン情報を消す処理と、保存済み Cookie の保存し直し（issue #847）。値はすべて合成したもの。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInternalBrowserData, toSetCookieParams, RESAVE_MARKER_FILE } = require('../utils/internalBrowserData');
const { buildInternalBrowserMenuTemplate } = require('../utils/internalBrowserMenu');

const future = Math.floor(Date.now() / 1000) + 86400;
const cookie = (extra = {}) => ({
  name: 'id', value: 'synthetic-secret', domain: 'a.example', path: '/', secure: true, httpOnly: true,
  session: false, expires: future, priority: 'Medium', sourceScheme: 'Secure', sourcePort: 443, ...extra,
});
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(t, { cookies = [cookie()], setResult = () => ({ success: true }), flush = async () => {}, failing = [], ...options } = {}) {
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-browser-data-'));
  t.after(() => fs.rmSync(storagePath, { recursive: true, force: true }));
  const calls = [];
  const warnings = [];
  const views = [];
  const step = name => async (...args) => {
    calls.push([name, ...args]);
    if (failing.includes(name)) throw new Error(`synthetic-secret ${name}`);
  };
  const session = {
    storagePath,
    cookies: { flushStore: async () => { calls.push(['flushStore']); await flush(); } },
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

test('Secure なのに保存元が http の Cookie は、保存元の記録を渡さない', () => {
  const params = toSetCookieParams(cookie({ sourceScheme: 'NonSecure', sourcePort: 80 }));
  assert.equal('sourceScheme' in params, false);
  assert.equal('sourcePort' in params, false);
});

test('保存し直しはディスクへの書き込みを待ってから記録し、次の起動では何もしない', async t => {
  let release;
  const flushed = new Promise(resolve => { release = resolve; });
  const { data, marker, sets, views } = setup(t, { flush: () => flushed });
  const done = data.startCookieResave();
  assert.equal(data.pendingCookieResave(), done);
  await tick();
  assert.equal(sets().length, 1);
  assert.equal(fs.existsSync(marker), false);
  release();
  await done;
  assert.equal(fs.existsSync(marker), true);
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
  await tick();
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
  assert.deepEqual(calls.map(call => call[0]),
    ['clearData', 'clearStorageData', 'clearAuthCache', 'clearCache', 'closeAllConnections', 'flushStore', 'flushStorageData']);
  assert.ok(calls[0][1].dataTypes.includes('cookies'));
  assert.equal(calls[0][1].dataTypes.includes('downloads'), false);
});

test('一部の工程が失敗しても残りを消し、失敗を返す', async t => {
  const { data, calls, warnings } = setup(t, { failing: ['clearData'] });
  assert.deepEqual(await data.clear(), { ok: false });
  assert.equal(calls.at(-1)[0], 'flushStorageData');
  assert.doesNotMatch(warnings.join('\n'), /synthetic-secret/);
});

test('消す処理が終わらないときは失敗を返す', async t => {
  const { data } = setup(t, { flush: () => new Promise(() => {}), clearTimeoutMs: 20 });
  assert.deepEqual(await data.clear(), { ok: false });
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
