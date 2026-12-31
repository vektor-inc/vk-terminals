'use strict';
// Chrome からの取り込み（issue #848）。Chrome のデータと鍵は合成し、アプリ内の Cookie は偽の保存先に持つ。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInternalBrowserData, createStorageLock, STORAGE_LOCK_FILE } = require('../utils/internalBrowserData');
const {
  createChromeImport, replaceSiteCookies, buildConfirmDetail, siteUrl, MAX_SITES,
} = require('../utils/internalBrowserChromeImport');
const { siteOfHost, cautionOfSite } = require('../utils/siteDomain');
const { drainForExit } = require('../utils/exitDrain');
const { buildInternalBrowserMenuTemplate } = require('../utils/internalBrowserMenu');
const { KeyError } = require('../utils/chromeImportSources');
const { PASSWORD, encrypt, writeChromeFolder, future } = require('./helpers/chrome-fixture');

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// アプリ内にある Cookie（CDP が返す形）。
const appCookie = (domain, name, extra = {}) => ({
  name, value: `app-secret-${name}`, domain, path: '/', secure: true, httpOnly: true, session: false,
  expires: future(), priority: 'Medium', sourceScheme: 'Secure', sourcePort: 443, ...extra,
});
const hostOf = params => params.domain ?? new URL(params.url).hostname;
const idOf = cookie => JSON.stringify([cookie.name, cookie.domain, cookie.path, cookie.partitionKey ?? null]);

// Chromium の Cookie の保存先の代わり。期限切れの登録は、成功を返して保存しない。
function createJar(initial, hooks) {
  const cookies = new Map(initial.map(cookie => [idOf(cookie), structuredClone(cookie)]));
  const writes = [];
  return {
    writes,
    all: () => [...cookies.values()].map(cookie => structuredClone(cookie)),
    async send(method, params) {
      if (method === 'Network.getAllCookies') {
        await hooks[method]?.(params, this);
        return { cookies: this.all().filter(cookie => cookie.session || cookie.expires * 1000 > Date.now()) };
      }
      writes.push([method, params]);
      const override = await hooks[method]?.(params, this);
      if (override) return override;
      if (method === 'Network.deleteCookies') {
        // 実物（Electron 44）と同じく、partitionKey を渡さない削除は区切りの無い Cookie だけを消す。
        cookies.delete(idOf({ ...params, partitionKey: params.partitionKey }));
        return {};
      }
      const { url: _url, expires, ...rest } = params;
      const cookie = { sourceScheme: 'Secure', ...rest, domain: hostOf(params), session: expires === undefined,
        expires: expires ?? -1 };
      if (cookie.session || expires * 1000 > Date.now()) cookies.set(idOf(cookie), cookie);
      return { success: true };
    },
  };
}

const CHROME = [
  { host: '.google.com', name: 'sid', value: 'chrome-secret-sid' },
  { host: 'accounts.google.com', name: 'login', value: 'chrome-secret-login' },
  { host: 'example.com', name: 'token', value: 'chrome-secret-token' },
  { host: 'example.com', name: 'old', value: 'chrome-secret-old', expires: 1 },
  { host: 'unselected.net', name: 'no', value: 'chrome-secret-no' },
];
const APP = [
  appCookie('example.com', 'previous'),
  appCookie('.example.com', 'domain', { sameSite: 'Lax', priority: 'High', sourceScheme: 'NonSecure', sourcePort: 80, secure: false }),
  appCookie('www.example.com', 'session', { session: true, expires: -1 }),
  appCookie('example.com', 'chip', { partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: true } }),
  // 区切りの無い previous と、名前・ドメイン・パスが同じで区切りだけが違うもの。
  appCookie('example.com', 'previous', { value: 'app-secret-chip-previous', partitionKey: { topLevelSite: 'https://top.example', hasCrossSiteAncestor: true } }),
  appCookie('unselected.net', 'mine'),
  appCookie('keep.org', 'keep'),
];
const SECRETS = /chrome-secret|app-secret|synthetic-chrome-password/;

function setup(t, {
  chrome = CHROME, profile = {}, app = APP, hooks = {}, readKey, confirm = async () => true, available = true,
  openUrls = [], flushStore = async () => {}, ...dataOptions
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-chrome-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const chromeDir = writeChromeFolder(path.join(root, 'chrome'), {
    Default: { name: '仕事用', cookies: chrome, ...profile },
  });
  const jar = createJar(app, hooks);
  const logs = [];
  const log = { warn: (...args) => logs.push(args.join(' ')) };
  const confirms = [];
  const keys = [];
  const steps = async () => {};
  const session = {
    storagePath: root,
    cookies: { flushStore, get: async () => jar.all() },
    serviceWorkers: { getAllRunning: () => ({}) },
    clearData: steps, clearStorageData: steps, clearAuthCache: steps, clearCache: steps,
    closeAllConnections: steps, flushStorageData: steps,
  };
  class View {
    constructor() {
      let closed = false;
      this.webContents = {
        loadURL: async () => {}, getURL: () => 'about:blank', isDestroyed: () => closed, close: () => { closed = true; },
        debugger: { attach() {}, isAttached: () => !closed, sendCommand: (method, params) => jar.send(method, params) },
      };
    }
  }
  const getLockPath = () => path.join(root, STORAGE_LOCK_FILE);
  const data = createInternalBrowserData({
    getSession: () => session, WebContentsView: View, partition: 'persist:test', getLockPath, storageWaitMs: 5,
    isEncryptionAvailable: async () => true, inspectStore: () => ({ valid: 0 }), log, ...dataOptions,
  });
  data.onStorageReady(() => {});
  const other = createStorageLock(getLockPath);
  t.after(() => other.close());
  const importer = createChromeImport({
    available,
    sources: {
      chromeDir,
      readKey: async options => {
        keys.push(1);
        return readKey ? readKey(options) : PASSWORD;
      },
    },
    data, getSession: () => session, getOpenUrls: () => openUrls, log,
    confirm: async summary => { confirms.push(summary); return confirm(summary); },
  });
  const run = (sites, extra = {}) => importer.run({ profileId: 'Default', sites, ...extra });
  // アプリ内の Cookie を「ドメイン 名前」の一覧にする。
  const names = () => jar.all().map(cookie => `${cookie.domain} ${cookie.name}`).sort();
  return { importer, run, jar, names, logs, confirms, keys, data, other, chromeDir };
}
const statuses = result => Object.fromEntries(result.results.map(item => [item.site, item.status]));
const sorted = cookies => cookies.map(cookie => JSON.stringify(cookie, Object.keys(cookie).sort())).sort();
const APP_NAMES = APP.map(cookie => `${cookie.domain} ${cookie.name}`).sort();

test('使えない環境では、一覧も取り込みも受け付けず、何も読まない', async t => {
  const { importer, run, keys, confirms, names } = setup(t, { available: false });
  for (const result of [await importer.listProfiles(), await importer.listSites('Default'), await run(['example.com'])]) {
    assert.deepEqual(result, { ok: false, reason: 'unavailable' });
  }
  assert.deepEqual([keys.length, confirms.length], [0, 0]);
  assert.deepEqual(names(), APP_NAMES);
});

test('メニューの項目は、使えるときだけ消す項目の上に出す', () => {
  const ids = conditions => buildInternalBrowserMenuTemplate(() => {}, conditions).map(item => item.id);
  assert.deepEqual(ids(), ['clear-data']);
  assert.deepEqual(ids({ chromeImport: false }), ['clear-data']);
  assert.deepEqual(ids({ chromeImport: true }), ['chrome-import', 'clear-data']);
});

test('サイトの一覧は鍵を使わず、開いているサイトを先頭にして、Cookie の有無と注意の印を付ける', async t => {
  const { importer, keys } = setup(t, { openUrls: ['https://www.unselected.net/page', 'about:blank', ''] });
  const result = await importer.listSites('Default');
  assert.deepEqual(result.sites, [
    { site: 'unselected.net', caution: null, inApp: true, open: true },
    { site: 'example.com', caution: null, inApp: true, open: false },
    { site: 'google.com', caution: 'sso', inApp: false, open: false },
  ]);
  assert.equal(keys.length, 0);
});

test('選んだサイトだけを置き換え、選ばないサイトと区切りのある Cookie には触れない', async t => {
  const { run, jar, names, confirms, logs } = setup(t);
  const untouched = sorted(jar.all().filter(cookie => cookie.partitionKey || ['unselected.net', 'keep.org'].includes(cookie.domain)));
  const result = await run(['example.com', 'google.com']);
  assert.deepEqual(statuses(result), { 'example.com': 'imported', 'google.com': 'imported' });
  assert.deepEqual(names(), [
    '.google.com sid', 'accounts.google.com login', 'example.com chip', 'example.com previous', 'example.com token',
    'keep.org keep', 'unselected.net mine',
  ]);
  assert.equal(jar.all().find(cookie => cookie.name === 'token').value, 'chrome-secret-token');
  assert.deepEqual(sorted(jar.all().filter(cookie => cookie.partitionKey || ['unselected.net', 'keep.org'].includes(cookie.domain))), untouched);
  assert.deepEqual(result.results.find(item => item.site === 'example.com').excluded, { expired: 1, partitioned: 0 });
  assert.deepEqual(confirms, [{ profileName: '仕事用', sites: ['example.com', 'google.com'] }]);
  // 値と鍵は、戻り値にもログにも出さない。
  assert.doesNotMatch(JSON.stringify(result), SECRETS);
  assert.doesNotMatch(logs.join('\n'), SECRETS);
});

// 失敗の起こし方ごとに、元の Cookie が属性まで元どおり残ることを確かめる。
for (const [title, hooks] of [
  ['登録が失敗を返す', { 'Network.setCookie': params => (params.name === 'token' ? { success: false } : null) }],
  ['登録が例外になる', { 'Network.setCookie': params => { if (params.name === 'token') throw new Error(`synthetic ${params.value}`); } }],
  ['成功を返すのに保存されない', { 'Network.setCookie': params => (params.name === 'token' ? { success: true } : null) }],
]) {
  test(`${title}サイトは元のまま残し、ほかのサイトは取り込む`, async t => {
    const { run, jar, logs } = setup(t, { hooks });
    const before = sorted(jar.all().filter(cookie => cookie.domain.endsWith('example.com')));
    const result = await run(['example.com', 'google.com']);
    assert.deepEqual(statuses(result), { 'example.com': 'failed', 'google.com': 'imported' });
    assert.deepEqual(sorted(jar.all().filter(cookie => cookie.domain.endsWith('example.com'))), before);
    assert.equal(result.results[0].site, 'example.com');
    assert.doesNotMatch(`${JSON.stringify(result)}${logs.join('\n')}`, SECRETS);
  });
}

test('元に戻せないときは、そのことを返し、残りのサイトを書き換えない', async t => {
  const { run, jar } = setup(t, { hooks: { 'Network.setCookie': () => ({ success: false }) } });
  const result = await run(['example.com', 'google.com']);
  assert.deepEqual(statuses(result), { 'example.com': 'restore-failed', 'google.com': 'failed' });
  assert.equal(result.interrupted, true);
  assert.equal(jar.writes.filter(([method, params]) => method === 'Network.setCookie' && hostOf(params).includes('google')).length, 0);
});

test('書き込みが返らないときは、再起動まで通信を待たせる', async t => {
  const { run, data } = setup(t, {
    hooks: { 'Network.deleteCookies': () => new Promise(() => {}) }, importCommandTimeoutMs: 20,
  });
  const result = await run(['example.com']);
  assert.deepEqual(statuses(result), { 'example.com': 'restore-failed' });
  assert.equal(result.restart, true);
  // 残りのサイトが無ければ、中断とは返さない。
  assert.equal(result.interrupted, undefined);
  assert.equal(data.requestGuard.stalled(), 'restart');
  assert.ok(data.requestGuard.pending());
  assert.deepEqual(await run(['google.com']), { ok: false, reason: 'restart' });
  assert.deepEqual((await data.clear()).restart, true);
});

test('復号できないサイトは何も書き換えず、値がすべて期限切れのサイトも残す', async t => {
  const chrome = [
    { host: 'example.com', name: 'token', encrypted: encrypt('chrome-secret', 'example.com', { hashedHost: 'other.com' }) },
    { host: 'keep.org', name: 'old', expires: 1 },
    { host: 'google.com', name: 'sid' },
  ];
  const { run, jar, names } = setup(t, { chrome });
  // keep.org は一覧に出ないため、選ばれた扱いにしない。
  assert.deepEqual(await run(['keep.org']), { ok: false, reason: 'sites-changed' });
  const result = await run(['example.com', 'google.com']);
  assert.deepEqual(statuses(result), { 'example.com': 'failed', 'google.com': 'imported' });
  assert.ok(names().includes('example.com previous'));
  assert.equal(jar.writes.some(([, params]) => params.name === 'previous'), false);
});

test('知らない暗号化の方式が 1 件でもあれば、どのサイトも書き換えない', async t => {
  const chrome = [
    { host: 'example.com', name: 'token' },
    { host: 'google.com', name: 'sid', encrypted: encrypt('x', 'google.com', { prefix: 'v20' }) },
  ];
  const { run, jar, names } = setup(t, { chrome });
  assert.deepEqual(await run(['example.com', 'google.com']), { ok: false, reason: 'unsupported' });
  assert.deepEqual([jar.writes, names()], [[], APP_NAMES]);
});

test('確認で取りやめると、鍵を取得せず、何も書き換えない', async t => {
  const { run, keys, jar } = setup(t, { confirm: async () => false });
  assert.deepEqual(await run(['example.com']), { ok: false, reason: 'declined' });
  assert.deepEqual([keys.length, jar.writes.length], [0, 0]);
});

test('鍵を取得できないときは理由を返し、何も書き換えない', async t => {
  for (const reason of ['key-denied', 'key-timeout', 'key-missing']) {
    const { run, jar } = setup(t, { readKey: () => { throw new KeyError(reason); } });
    assert.deepEqual(await run(['example.com']), { ok: false, reason });
    assert.equal(jar.writes.length, 0);
  }
});

test('画面からの値が形式に合わなければ、確認も出さない', async t => {
  const { importer, confirms, keys } = setup(t);
  for (const request of [
    undefined, {}, { profileId: 'Default' }, { profileId: 'Default', sites: [] }, { profileId: 'Default', sites: [1] },
    { profileId: 'Default', sites: [''] }, { profileId: 1, sites: ['example.com'] },
    { profileId: 'Default', sites: 'example.com' },
  ]) assert.deepEqual(await importer.run(request), { ok: false, reason: 'invalid' });
  assert.deepEqual(await importer.run({ profileId: '../Default', sites: ['example.com'] }),
    { ok: false, reason: 'profile-not-found' });
  assert.deepEqual(await importer.run({ profileId: 'Default', sites: ['evil\nsite'] }), { ok: false, reason: 'sites-changed' });
  assert.deepEqual([confirms.length, keys.length], [0, 0]);
});

test('2 回同時に実行すると、2 回目は断る', async t => {
  const gate = deferred();
  const { run, confirms } = setup(t, { confirm: () => gate.promise });
  const first = run(['example.com']);
  assert.deepEqual(await run(['google.com']), { ok: false, reason: 'busy' });
  gate.resolve(true);
  assert.equal((await first).ok, true);
  assert.equal(confirms.length, 1);
  assert.equal((await run(['google.com'])).ok, true);
});

test('書き換えている間は通信を待たせ、前に送った通信の Set-Cookie を取り除く', async t => {
  const gate = deferred();
  const started = deferred();
  const { run, data } = setup(t, { hooks: { 'Network.deleteCookies': async () => { started.resolve(); await gate.promise; } } });
  data.requestGuard.sent(7);
  const done = run(['example.com']);
  await started.promise;
  assert.ok(data.requestGuard.pending());
  assert.ok(data.requestGuard.pageLoad());
  assert.equal(data.requestGuard.stripsCookies(7), true);
  gate.resolve();
  await done;
  assert.equal(data.requestGuard.pending(), null);
});

test('別のアプリが保存領域を使っているときは、何も書き換えない', async t => {
  const { run, other, jar } = setup(t);
  assert.equal(other.share(), 'ok');
  assert.deepEqual(await run(['example.com']), { ok: false, reason: 'in-use' });
  assert.equal(jar.writes.length, 0);
});

test('消去を始めると取り込みを中止し、書き換え中のサイトが終わってから消す', async t => {
  const gate = deferred();
  const started = deferred();
  const atClear = [];
  let readNames;
  const { run, data, names } = setup(t, {
    hooks: { 'Network.deleteCookies': async () => { started.resolve(); await gate.promise; } },
    // 消し始めた時点の Cookie を控える。
    tabs: { suspend: () => { atClear.push(readNames()); return 0; }, resume: () => {} },
  });
  readNames = names;
  const done = run(['example.com', 'google.com']);
  await started.promise;
  const cleared = data.clear();
  await tick();
  assert.equal(atClear.length, 0);
  gate.resolve();
  assert.deepEqual(statuses(await done), { 'example.com': 'imported', 'google.com': 'failed' });
  await cleared;
  assert.ok(atClear[0].includes('example.com token'));
  assert.equal(names().some(name => name.includes('google')), false);
});

test('終了するときは、書き換え中のサイトが終わるのを待ち、その後は受け付けない', async t => {
  const gate = deferred();
  const started = deferred();
  const { run, data, names } = setup(t, {
    hooks: { 'Network.deleteCookies': async () => { started.resolve(); await gate.promise; } },
  });
  const done = run(['example.com', 'google.com']);
  await started.promise;
  let stopped = false;
  const stopping = data.stopImport().then(() => { stopped = true; });
  await tick();
  assert.equal(stopped, false);
  gate.resolve();
  await stopping;
  await done;
  assert.ok(names().includes('example.com token'));
  assert.equal(names().some(name => name.includes('google')), false);
  assert.deepEqual(await run(['google.com']), { ok: false, reason: 'cancelled' });
});

test('確認の待ち中に終了すると、書き換えずに終わる', async t => {
  const gate = deferred();
  const { run, data, keys, jar } = setup(t, { confirm: () => gate.promise });
  const done = run(['example.com']);
  await tick();
  await data.stopImport();
  gate.resolve(true);
  assert.deepEqual(await done, { ok: false, reason: 'cancelled' });
  assert.deepEqual([keys.length, jar.writes.length], [0, 0]);
});

test('名前・ドメイン・パスが同じで区切りだけが違う Cookie は、置き換えでも元に戻すときも残る', async t => {
  for (const hooks of [{}, { 'Network.setCookie': params => (params.name === 'token' ? { success: false } : null) }]) {
    const { run, jar } = setup(t, { hooks });
    const chips = () => sorted(jar.all().filter(cookie => cookie.partitionKey));
    const before = chips();
    await run(['example.com']);
    assert.deepEqual(chips(), before);
  }
});

// 合成した Cookie で、1 サイトの置き換えだけを呼ぶ。
const planned = (name, expires = future()) => appCookie('example.com', name, { value: `chrome-secret-${name}`, expires });
const unpartitioned = jar => sorted(jar.all().filter(cookie => !cookie.partitionKey && cookie.domain.endsWith('example.com')));
const replace = (jar, cookies, flush = async () => {}) => (
  replaceSiteCookies((method, params) => jar.send(method, params), 'example.com', cookies, flush));
// 時計を進める。期限切れの判定が、途中で変わる状況を作る。
const advance = (t, seconds) => {
  const later = Date.now() + seconds * 1000;
  t.mock.method(Date, 'now', () => later);
};
const soon = () => Math.floor(Date.now() / 1000) + 60;

test('登録する予定が削除の直前にすべて期限切れなら、今の Cookie に触れない', async t => {
  const jar = createJar(APP, { 'Network.getAllCookies': () => { advance(t, 120); } });
  const before = unpartitioned(jar);
  assert.equal(await replace(jar, [planned('token', soon())]), 'no-cookies');
  assert.deepEqual([jar.writes, unpartitioned(jar)], [[], before]);
});

test('登録の途中で期限が切れて欠けたら、取り込んだことにせず元に戻す', async t => {
  let advanced = false;
  const jar = createJar(APP, { 'Network.setCookie': params => {
    if (params.name === 'short' && !advanced) { advanced = true; advance(t, 120); }
  } });
  const before = unpartitioned(jar);
  assert.equal(await replace(jar, [planned('token'), planned('short', soon())]), 'failed');
  assert.deepEqual(unpartitioned(jar), before);
});

test('元に戻した後に取り込み途中の Cookie が残っていたら、元に戻せたことにしない', async t => {
  const jar = createJar(APP, {
    'Network.setCookie': params => (params.name === 'token' ? { success: false } : null),
    'Network.deleteCookies': params => (params.name === 'extra' ? {} : null),
  });
  assert.equal(await replace(jar, [planned('extra'), planned('token')]), 'restore-failed');
  assert.ok(jar.all().some(cookie => cookie.name === 'extra'));
});

test('元の Cookie が同じ値でも属性が違えば、元に戻せたことにしない', async t => {
  let failed = false;
  const jar = createJar(APP, { 'Network.setCookie': (params, target) => {
    if (params.name === 'token') { failed = true; return { success: false }; }
    if (failed && params.name === 'previous') {
      return target.send('Network.setCookie', { ...params, name: 'previous2' });
    }
    return null;
  } });
  assert.equal(await replace(jar, [planned('token')]), 'restore-failed');
});

const numbered = count => Array.from({ length: count }, (_, index) => `site${String(index).padStart(2, '0')}.test`);

test('選べる数は 20 サイトまでで、超える指定は確認を出さない', async t => {
  assert.equal(MAX_SITES, 20);
  const { importer, confirms, keys } = setup(t);
  assert.equal((await importer.listSites('Default')).maxSites, MAX_SITES);
  assert.deepEqual(await importer.run({ profileId: 'Default', sites: numbered(MAX_SITES + 1) }), { ok: false, reason: 'invalid' });
  assert.deepEqual([confirms.length, keys.length], [0, 0]);
});

test('確認の本文は全サイトの名前を出し、注意の印が付くサイトを先頭に並べる', () => {
  const sites = [...numbered(MAX_SITES - 3), 'smbc.co.jp', 'google.com', 'outlook.com'];
  const lines = buildConfirmDetail(sites).split('\n');
  assert.deepEqual(lines.slice(0, 3), ['google.com（共通ログイン）', 'outlook.com（メール）', 'smbc.co.jp（銀行・決済）']);
  assert.deepEqual(lines.slice(3, MAX_SITES), numbered(MAX_SITES - 3));
  assert.doesNotMatch(lines.join('\n'), /ほか/);
});

test('確認へ渡した一覧が書き換えられても、取り込むのは確認を出した時点のサイトだけ', async t => {
  const { run, jar } = setup(t, { confirm: async summary => { summary.sites.push('unselected.net'); return true; } });
  const result = await run(['example.com']);
  assert.deepEqual(statuses(result), { 'example.com': 'imported' });
  assert.ok(jar.all().some(cookie => cookie.name === 'mine'));
});

test('代表的なサイトは、サイトの単位にまとまって注意の印が付く', () => {
  for (const [host, site, kind] of [
    ['accounts.google.co.jp', 'google.co.jp', 'sso'], ['www.youtube.com', 'youtube.com', 'sso'],
    ['www.amazon.co.jp', 'amazon.co.jp', 'bank'], ['www.amazon.com', 'amazon.com', 'bank'],
    ['grp01.id.rakuten.co.jp', 'rakuten.co.jp', 'bank'], ['login.jibunbank.co.jp', 'jibunbank.co.jp', 'bank'],
    ['www.aeon.co.jp', 'aeon.co.jp', 'bank'], ['global.americanexpress.com', 'americanexpress.com', 'bank'],
    ['trade.matsui.co.jp', 'matsui.co.jp', 'bank'], ['hometrade.nomura.co.jp', 'nomura.co.jp', 'bank'],
    ['outlook.cloud.microsoft', 'cloud.microsoft', 'mail'],
  ]) {
    assert.equal(siteOfHost(host), site, host);
    assert.equal(cautionOfSite(site), kind, host);
  }
});

test('終了の待ちは、期限つきの処理が失敗しても、終わるまで待つ処理を打ち切らない', async () => {
  for (const limited of [() => Promise.reject(new Error('room')), () => new Promise(() => {}), () => { throw new Error('sync'); }]) {
    const gate = deferred();
    const errors = [];
    let done = false;
    const draining = drainForExit({ limited, unlimited: () => gate.promise, limitMs: 5, onError: error => errors.push(error) })
      .then(() => { done = true; });
    // 期限つきの処理の期限を過ぎても、取り込みが終わるまでは終わらない。
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(done, false);
    gate.resolve();
    await draining;
    assert.equal(done, true);
  }
  // 終わるまで待つ処理が失敗しても、reject しない。
  await drainForExit({ limited: async () => {}, unlimited: () => Promise.reject(new Error('x')), limitMs: 5, onError: () => {} });
});

test('書き換えの命令が返らなくても、打ち切りで終了の待ちが終わる', async t => {
  const started = deferred();
  const { run, data } = setup(t, {
    hooks: { 'Network.deleteCookies': () => { started.resolve(); return new Promise(() => {}); } },
    importCommandTimeoutMs: 20,
  });
  const done = run(['example.com', 'google.com']);
  await started.promise;
  await data.stopImport();
  const result = await done;
  assert.deepEqual(statuses(result), { 'example.com': 'restore-failed', 'google.com': 'failed' });
  assert.equal(result.interrupted, true);
});

// 開いているページの document.cookie のように、通信を通らずに 1 件が足される状況を作る。
const inject = jar => jar.send('Network.setCookie', {
  url: 'https://example.com/', name: 'by-page', value: 'synthetic-page', path: '/', secure: true, expires: future(),
});

test('登録後の読み戻しに予定外の Cookie が混ざったら、取り込んだことにせず元に戻す', async () => {
  let injected = false;
  const jar = createJar(APP, { 'Network.setCookie': async (params, target) => {
    if (params.name === 'token' && !injected) { injected = true; await inject(target); }
  } });
  const before = unpartitioned(jar);
  assert.equal(await replace(jar, [planned('token')]), 'failed');
  assert.deepEqual(unpartitioned(jar), before);
});

test('元に戻している間にも Cookie が足されたら、元に戻せたことにしない', async () => {
  const jar = createJar(APP, { 'Network.setCookie': async (params, target) => {
    if (params.name === 'token') return { success: false };
    if (params.name === 'previous') await inject(target);
    return null;
  } });
  assert.equal(await replace(jar, [planned('token')]), 'restore-failed');
});

for (const [title, flushStore] of [
  ['拒否される', () => Promise.reject(new Error('synthetic flush'))],
  ['返らない', () => new Promise(() => {})],
]) {
  test(`保存の書き込みが${title}ときは、取り込んだとも元に戻したとも返さず、残りのサイトを書き換えない`, async t => {
    for (const [hooks, expected] of [
      [{}, 'save-unconfirmed'],
      [{ 'Network.setCookie': params => (params.name === 'token' ? { success: false } : null) }, 'restore-unconfirmed'],
      [{ 'Network.setCookie': () => ({ success: false }) }, 'restore-failed'],
    ]) {
      const { run, jar } = setup(t, { hooks, flushStore, importCommandTimeoutMs: 30 });
      const result = await run(['example.com', 'google.com']);
      assert.deepEqual(statuses(result), { 'example.com': expected, 'google.com': 'failed' }, expected);
      assert.equal(result.interrupted, true);
      assert.equal(jar.writes.some(([method, params]) => method === 'Network.setCookie' && hostOf(params).includes('google')), false);
    }
  });
}

test('何も書き換えていないサイトは、保存の確認をせず、残りのサイトも取り込む', async t => {
  let reads = 0;
  let flushes = 0;
  const { run } = setup(t, {
    // 1 サイト目の Cookie の控えを読めない状況。
    hooks: { 'Network.getAllCookies': () => { if (++reads === 1) throw new Error('read'); } },
    flushStore: async () => { flushes++; },
  });
  const result = await run(['example.com', 'google.com']);
  assert.deepEqual(statuses(result), { 'example.com': 'failed', 'google.com': 'imported' });
  assert.equal(flushes, 1);
});

// 保存の書き込みを待つ間に、開いているページが 1 件を足す。reject が true なら、その後に書き込みを拒否する。
const injectingFlush = (jar, plan) => {
  let flushes = 0;
  const flush = async () => {
    const { add, reject } = plan[flushes++] ?? {};
    if (add) await inject(jar);
    if (reject) throw new Error('synthetic flush');
  };
  return { flush, count: () => flushes };
};

test('登録後の保存を待つ間に Cookie が足されたら、取り込んだことにせず元に戻す', async () => {
  for (const [plan, expected] of [
    [[{ add: true }], 'failed'],
    // 登録後の保存を確認できなくても、混ざっていれば元に戻す。戻した内容の保存の結果で返し分ける。
    [[{ add: true, reject: true }], 'failed'],
    [[{ add: true, reject: true }, { reject: true }], 'restore-unconfirmed'],
  ]) {
    const jar = createJar(APP, {});
    const before = unpartitioned(jar);
    const { flush, count } = injectingFlush(jar, plan);
    assert.equal(await replace(jar, [planned('token')], flush), expected);
    assert.deepEqual(unpartitioned(jar), before);
    assert.equal(count(), 2);
  }
});

test('元に戻した後の保存を待つ間に Cookie が足されたら、元に戻せたことにしない', async () => {
  for (const reject of [false, true]) {
    const jar = createJar(APP, { 'Network.setCookie': params => (params.name === 'token' ? { success: false } : null) });
    const { flush, count } = injectingFlush(jar, [{ add: true, reject }]);
    assert.equal(await replace(jar, [planned('token')], flush), 'restore-failed');
    assert.equal(count(), 1);
  }
});

test('保存を終えた後の読み戻しを最後の照合にし、保存は 1 回だけ行う', async () => {
  const order = [];
  const jar = createJar(APP, { 'Network.getAllCookies': () => { order.push('read'); } });
  assert.equal(await replace(jar, [planned('token')], async () => { order.push('flush'); }), 'imported');
  assert.deepEqual(order.slice(-2), ['flush', 'read']);
  assert.equal(order.filter(step => step === 'flush').length, 1);
});

test('取り込みの前に Cookie の暗号化を使えることを確かめ、使えなければ何も書き換えない', async t => {
  for (const isEncryptionAvailable of [
    async () => false,
    () => false,
    async () => { throw new Error('synthetic probe'); },
    () => { throw new Error('synthetic probe'); },
  ]) {
    const { run, jar, confirms, keys } = setup(t, { isEncryptionAvailable });
    assert.deepEqual(await run(['example.com']), { ok: false, reason: 'encryption-unavailable' });
    assert.deepEqual([jar.writes, confirms.length, keys.length], [[], 0, 0]);
  }
});

test('暗号化の確認中に終了すると、確認を出さずに中止する', async t => {
  const gate = deferred();
  const { run, data, confirms, jar } = setup(t, { isEncryptionAvailable: () => gate.promise });
  const done = run(['example.com']);
  await tick();
  await data.stopImport();
  gate.resolve(true);
  assert.deepEqual(await done, { ok: false, reason: 'cancelled' });
  assert.deepEqual([confirms.length, jar.writes], [0, []]);
});

// 「開く」のアドレス。httpOnly は HttpOnly、http は保存元が http、unknown は保存元が分からない Cookie。
const httpOnly = (domain, extra = {}) => ({
  domain, httpOnly: true, secure: true, sourceScheme: 'Secure', sourcePort: 443, updated: 1, ...extra,
});
const script = (domain, extra = {}) => httpOnly(domain, { httpOnly: false, ...extra });
const http = (sourcePort = 80) => ({ secure: false, sourceScheme: 'NonSecure', sourcePort });
const unknown = { secure: false, sourceScheme: 'Unset', sourcePort: -1 };

for (const [title, site, cookies, expected] of [
  ['サイト全体の Cookie だけ', 'example.com', [httpOnly('.example.com')], 'https://example.com/'],
  ['サイト名だけの Cookie', 'example.com', [httpOnly('example.com')], 'https://example.com/'],
  ['ホスト限定だけ', 'example.com', [httpOnly('app.example.com')], 'https://app.example.com/'],
  ['解析用のサイト全体の Cookie とサブドメインの HttpOnly', 'example.com',
    [script('.example.com'), script('.example.com'), httpOnly('app.example.com')], 'https://app.example.com/'],
  ['サイト名へ送る HttpOnly が 1 件でもある', 'example.com',
    [httpOnly('.example.com'), httpOnly('app.example.com'), httpOnly('app.example.com')], 'https://example.com/'],
  ['複数のサブドメインは Cookie が多いホスト', 'example.com',
    [httpOnly('a.example.com'), httpOnly('admin.example.com'), httpOnly('admin.example.com')], 'https://admin.example.com/'],
  ['同数は短いホスト名', 'example.com',
    [httpOnly('admin.example.com'), httpOnly('api.example.com')], 'https://api.example.com/'],
  ['長さも同じなら名前順', 'example.com', [httpOnly('bbb.example.com'), httpOnly('aaa.example.com')], 'https://aaa.example.com/'],
  ['. で始まる Cookie はサブドメインの数にも入る', 'example.com',
    [httpOnly('.app.example.com'), httpOnly('x.app.example.com')], 'https://x.app.example.com/'],
  ['. の無い Cookie はサブドメインの数に入れない', 'example.com',
    [httpOnly('app.example.com'), httpOnly('x.app.example.com')], 'https://app.example.com/'],
  ['localhost の 3000 番', 'localhost', [httpOnly('localhost', http(3000))], 'http://localhost:3000/'],
  ['http 専用の複数ラベルのホスト', 'example.co.jp', [httpOnly('intra.example.co.jp', http())], 'http://intra.example.co.jp/'],
  ['https の 8443 番', 'example.com', [httpOnly('app.example.com', { sourcePort: 8443 })], 'https://app.example.com:8443/'],
  ['HttpOnly が無ければ全部を手がかりにする', 'example.com', [script('app.example.com')], 'https://app.example.com/'],
  ['HttpOnly が無く、サイト全体の Cookie がある', 'example.com',
    [script('.example.com'), script('app.example.com')], 'https://example.com/'],
  ['保存元が不明の複数ラベル', 'example.com', [httpOnly('app.example.com', unknown)], 'https://app.example.com/'],
  ['保存元が不明の localhost', 'localhost', [httpOnly('localhost', unknown)], 'http://localhost/'],
  ['保存元が不明で Secure の localhost', 'localhost',
    [httpOnly('localhost', { ...unknown, secure: true })], 'https://localhost/'],
  ['localhost は保存元が http なら Secure でも http とそのポート', 'localhost',
    [httpOnly('localhost', { ...http(3000), secure: true })], 'http://localhost:3000/'],
  ['localhost のサブドメインも同じ', 'app.localhost',
    [httpOnly('app.localhost', { ...http(3000), secure: true })], 'http://app.localhost:3000/'],
  ['127.0.0.0/8 も同じ', '127.0.1.1',
    [httpOnly('127.0.1.1', { ...http(3000), secure: true })], 'http://127.0.1.1:3000/'],
  ['[::1] も同じ', '[::1]', [httpOnly('[::1]', { ...http(3000), secure: true })], 'http://[::1]:3000/'],
  ['localhost で保存元が不明の Secure と http が混ざれば http', 'localhost',
    [httpOnly('localhost', { ...unknown, secure: true }), httpOnly('localhost', { ...http(3000), secure: true })],
    'http://localhost:3000/'],
  ['localhost でも保存元が https のものがあれば https', 'localhost',
    [httpOnly('localhost', { ...http(3000), secure: true, updated: 2 }), httpOnly('localhost')], 'https://localhost/'],
  ['ループバック以外は保存元が http でも Secure なら https', 'example.com',
    [httpOnly('app.example.com', { ...http(3000), secure: true })], 'https://app.example.com/'],
  ['127 で始まるだけのホスト名はループバックにしない', 'example.com',
    [httpOnly('127.example.com', { ...http(3000), secure: true })], 'https://127.example.com/'],
  ['bot 対策の Cookie はホストの手がかりにしない', 'example.com',
    [httpOnly('.example.com', { name: '__cf_bm' }), httpOnly('.example.com', { name: '_cfuvid' }),
      httpOnly('app.example.com')], 'https://app.example.com/'],
  ['方式は bot 対策の Cookie も含めて決め、手がかりに無い方式のポートは全体から選ぶ', 'example.com',
    [httpOnly('app.example.com', http(8080)), httpOnly('app.example.com', { name: '__cf_bm', sourcePort: 8443, updated: 2 })],
    'https://app.example.com:8443/'],
  ['HttpOnly が bot 対策の Cookie だけなら、ほかの Cookie を手がかりにする', 'example.com',
    [httpOnly('.example.com', { name: '__cf_bm' }), script('app.example.com')], 'https://app.example.com/'],
  ['bot 対策の Cookie だけならそれで決める', 'example.com',
    [httpOnly('app.example.com', { name: '__cf_bm' }), httpOnly('app.example.com', { name: '_cfuvid' })],
    'https://app.example.com/'],
  ['Secure でなくても保存元が https なら https', 'localhost',
    [httpOnly('localhost', { secure: false, sourcePort: 8443 })], 'https://localhost:8443/'],
  ['https と http が混ざれば https のポートを使う', 'localhost',
    [httpOnly('localhost', { ...http(8080), updated: 9 }), httpOnly('localhost', { sourcePort: 8443 })], 'https://localhost:8443/'],
  ['ポートが複数なら最後に更新した Cookie', 'localhost',
    [httpOnly('localhost', { ...http(5173), updated: 2 }), httpOnly('localhost', http(3000))], 'http://localhost:5173/'],
  ['最後に更新した Cookie が既定のポートなら付けない', 'localhost',
    [httpOnly('localhost', http(3000)), httpOnly('localhost', { ...http(80), updated: 2 })], 'http://localhost/'],
  ['ポートが分からなければ付けない', 'localhost', [httpOnly('localhost', http(-1))], 'http://localhost/'],
  ['手がかりに方式が一致するポートがあれば、ほかの Cookie のポートは使わない', 'example.com',
    [httpOnly('app.example.com'), script('app.example.com', { sourcePort: 8443, updated: 2 })], 'https://app.example.com/'],
  ['ほかのホストの方式は使わない', 'example.com',
    [httpOnly('app.example.com', http()), httpOnly('app.example.com', http()), httpOnly('admin.example.com')],
    'http://app.example.com/'],
  ['方式は手がかりでない Cookie の保存元 https も含めて決める', 'example.com',
    [httpOnly('app.example.com', http(8080)), script('app.example.com', { secure: false, sourcePort: 443 })],
    'https://app.example.com/'],
  ['方式は手がかりでない Cookie の Secure も含めて決める', 'example.com',
    [httpOnly('app.example.com', http(8080)), script('app.example.com', { ...http(8080), secure: true })],
    'https://app.example.com/'],
  ['方式は選んだホストへ送られる親ドメインの Cookie も含めて決める', 'example.com',
    [httpOnly('app.example.com', http()), script('.example.com')], 'https://app.example.com/'],
  ['ほかのホストだけへ送られる Cookie は方式に使わない', 'example.com',
    [httpOnly('app.example.com', http(8080)), script('www.example.com')], 'http://app.example.com:8080/'],
  ['全体に Secure も保存元 https も無ければ http', 'example.com',
    [httpOnly('app.example.com', unknown), script('app.example.com', http(8080))], 'http://app.example.com:8080/'],
  ['手がかりの方式にポートが無ければ全体から選ぶ', 'example.com',
    [httpOnly('app.example.com', { sourcePort: -1 }), script('app.example.com', { sourcePort: 8443 })],
    'https://app.example.com:8443/'],
  ['ループバックの方式は手がかりで決める', 'localhost',
    [httpOnly('localhost', { ...http(3000), secure: true }), script('localhost', { sourcePort: 8443, updated: 2 })],
    'http://localhost:3000/'],
  ['IPv4 アドレス', '192.168.0.10', [httpOnly('192.168.0.10', http(8080))], 'http://192.168.0.10:8080/'],
  ['IPv6 の http', '[::1]', [httpOnly('[::1]', http(3000))], 'http://[::1]:3000/'],
  ['IPv6 の https', '[::1]', [httpOnly('[::1]')], 'https://[::1]/'],
  ['1 語のホスト名', 'intranet', [httpOnly('intranet', http())], 'http://intranet/'],
  ['公開サフィックスそのもの', 'github.io', [httpOnly('github.io')], 'https://github.io/'],
  ['取り込む Cookie が無い', 'example.com', [], 'https://example.com/'],
  ['取り込む Cookie が無い localhost', 'localhost', [], 'http://localhost/'],
]) {
  test(`「開く」のアドレス: ${title}`, () => {
    assert.equal(siteUrl(site, cookies), expected);
    assert.equal(new URL(expected).href, expected);
  });
}

test('「開く」は取り込んだ Cookie に合うアドレスを返し、取り込めない Cookie からは決めない', async t => {
  const insecure = { secure: false, sourceScheme: 1 };
  const chrome = [
    { host: 'localhost', name: 'old', ...insecure, sourcePort: 3000, updated: 100 },
    { host: 'localhost', name: 'new', ...insecure, sourcePort: 5173, updated: 200 },
    { host: 'app.example.com', name: 'session' },
    { host: 'app.keep.org', name: 'broken', encrypted: encrypt('chrome-secret', 'app.keep.org', { hashedHost: 'other.com' }) },
  ];
  const { run } = setup(t, { chrome });
  const result = await run(['localhost', 'example.com', 'keep.org']);
  assert.deepEqual(Object.fromEntries(result.results.map(item => [item.site, [item.status, item.url]])), {
    'keep.org': ['failed', 'https://keep.org/'],
    'example.com': ['imported', 'https://app.example.com/'],
    localhost: ['imported', 'http://localhost:5173/'],
  });
  // 画面へ渡すのはアドレスだけで、Cookie の属性は渡さない。
  for (const item of result.results) assert.deepEqual(Object.keys(item).sort(), ['excluded', 'site', 'status', 'url']);
});

// 取り込めたと確かめたサイトだけ、取り込んだ Cookie からアドレスを決める。
const rejectToken = params => (params.name === 'token' ? { success: false } : null);
const failFlush = async () => { throw new Error('synthetic flush'); };
const SITE = 'https://example.com/';
for (const [title, options, status, url] of [
  ['取り込めた', {}, 'imported', 'https://app.example.com:8443/'],
  ['登録に失敗して元に戻した', { hooks: { 'Network.setCookie': rejectToken } }, 'failed', SITE],
  ['元に戻せたと確かめられない', { hooks: { 'Network.setCookie': () => ({ success: false }) } }, 'restore-failed', SITE],
  ['有効な Cookie が無い', { expired: true }, 'no-cookies', SITE],
  ['復号できない', { row: { encrypted: encrypt('chrome-secret', 'app.example.com', { hashedHost: 'other.com' }) } }, 'failed', SITE],
  ['取り込みの保存を確認できない', { flushStore: failFlush }, 'save-unconfirmed', SITE],
  ['元に戻した内容の保存を確認できない',
    { hooks: { 'Network.setCookie': rejectToken }, flushStore: failFlush }, 'restore-unconfirmed', SITE],
]) {
  test(`結果の「開く」のアドレス: ${title}`, async t => {
    const { row, expired, ...rest } = options;
    const chrome = [{ host: 'app.example.com', name: 'token', sourcePort: 8443,
      expires: Math.floor(Date.now() / 1000) + 60, ...row }];
    // 確認の後に時計を進め、登録の予定が空になる状況を作る。
    const { run } = setup(t, { chrome, ...rest,
      ...(expired ? { confirm: async () => { advance(t, 120); return true; } } : {}) });
    const [item] = (await run(['example.com'])).results;
    assert.deepEqual([item.status, item.url], [status, url]);
  });
}

test('未着手のサイトの「開く」は、サイト名のホストを開く', async t => {
  const chrome = [{ host: 'app.example.com', name: 'token' }, { host: 'accounts.google.com', name: 'login', sourcePort: 8443 }];
  const { run } = setup(t, { chrome, hooks: { 'Network.setCookie': () => ({ success: false }) } });
  const result = await run(['example.com', 'google.com']);
  assert.deepEqual(Object.fromEntries(result.results.map(item => [item.site, [item.status, item.url]])), {
    'example.com': ['restore-failed', SITE], 'google.com': ['failed', 'https://google.com/'],
  });
});

// 同じ秒の中の更新も、1 秒より細かい更新時刻で前後を決める。
const SAME_SECOND = [{ updated: 100.000001 }, { updated: 100.000002 }];
for (const [title, order] of [['古い行が先', [0, 1]], ['新しい行が先', [1, 0]]]) {
  test(`同じ秒の更新は、ポートの選択で新しい方を使う: ${title}`, async t => {
    const rows = [
      { host: 'localhost', name: 'a', secure: false, sourceScheme: 1, sourcePort: 3000, ...SAME_SECOND[0] },
      { host: 'localhost', name: 'b', secure: false, sourceScheme: 1, sourcePort: 5173, ...SAME_SECOND[1] },
    ];
    const { run } = setup(t, { chrome: order.map(index => rows[index]) });
    const [item] = (await run(['localhost'])).results;
    assert.equal(item.url, 'http://localhost:5173/');
  });

  test(`同じ秒の更新は、重複の整理で新しい方を使う: ${title}`, async t => {
    const rows = [
      { host: 'example.com', name: 'token', value: 'chrome-secret-older', ...SAME_SECOND[0] },
      { host: 'example.com', name: 'token', value: 'chrome-secret-newer', sourceScheme: 1, ...SAME_SECOND[1] },
    ];
    const { run, jar } = setup(t, { chrome: order.map(index => rows[index]) });
    assert.equal((await run(['example.com'])).results[0].status, 'imported');
    assert.equal(jar.all().find(cookie => cookie.name === 'token').value, 'chrome-secret-newer');
  });
}
