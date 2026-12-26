'use strict';
// 相談ルームの通知の宛先と、相談ルームの入口の認証（issue #825）。
// main.js は require できないため、対象の関数・分岐をソースから切り出して、そのまま実行する。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const auth = require('../utils/apiAuth');
const push = require('../utils/webPushSubscriptions');
const { createRoomPushRefs, REF_ID } = require('../utils/residentRoomPushRefs');

const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
function block(signature) {
  const start = source.indexOf(signature);
  assert.ok(start !== -1, `main.js に無い: ${signature}`);
  let depth = 0;
  // signature は、本体を開く中括弧で終わる。
  for (let i = start + signature.length - 1; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && (depth -= 1) === 0) return source.slice(start, i + 1);
  }
  throw new Error(`閉じ括弧が無い: ${signature}`);
}

const TOKEN = 'a'.repeat(64);
const NEXT_TOKEN = 'b'.repeat(64);
const cookie = token => `${auth.AUTH_COOKIE_NAME}=${auth.deriveCookieToken(token)}`;
const keys = { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url') };
const subscription = name => ({ endpoint: `https://push.example.com/${name}`, keys });
const plain = value => JSON.parse(JSON.stringify(value));

function host() {
  const state = { saved: '[]', sent: [], expired: new Set() };
  const context = vm.createContext({
    ...auth, ...push, API_TOKEN: TOKEN, pushSubscriptions: [], LOG_PREFIX: '', PUSH_TTL_SECONDS: 1, PUSH_TIMEOUT_MS: 1,
    console: { warn() {}, error() {} }, WEBPUSH_SUBSCRIPTIONS_FILE: 'subscriptions.json',
    fs: { existsSync: () => true, readFileSync: () => state.saved },
    writeJsonFileSecure: (_file, list) => { state.saved = JSON.stringify(list); return true; },
    ensurePushReady: () => true, isForbiddenOrigin: () => false, sanitizeFileReadErrorForLog: e => e,
    readJsonBody: (req, _res, _limit, done) => done(req.body),
    webpush: { sendNotification: async target => {
      state.sent.push(target.endpoint.split('/').at(-1));
      if (state.expired.has(target.endpoint)) throw Object.assign(new Error('gone'), { statusCode: 410 });
    } },
  });
  vm.runInContext([
    block('function loadPushSubscriptions() {'),
    block('function savePushSubscriptions(list) {'),
    block('async function sendPushNotificationToAllSubscriptions(payload, { registeredOnly = false } = {}) {'),
    `function subscribe(req, res, url) { ${block("if (req.method === 'POST' && url.pathname === '/api/push-subscribe') {")} }`,
  ].join('\n'), context);
  const response = { writeHead() {}, end() {} };
  return {
    state, context,
    subscribe(name, headers = {}, extra = {}, body = {}) {
      context.subscribe({ method: 'POST', headers, body: JSON.stringify({ subscription: { ...subscription(name), ...extra }, ...body }) }, response, { pathname: '/api/push-subscribe' });
    },
    // 画面の登録と同じ順序（登録してから refresh で確かめる）。
    register(name, headers = {}, extra = {}) {
      this.subscribe(name, headers, extra);
      this.subscribe(name, headers, {}, { refresh: true });
    },
    async send(options) {
      state.sent.length = 0;
      await context.sendPushNotificationToAllSubscriptions({ title: 't' }, options);
      return [...state.sent].sort();
    },
  };
}

test('相談ルームの通知は、今の登録を確かめた端末だけに送る。本文で送った世代は使わない', async () => {
  const h = host();
  const generation = auth.deriveRegistrationGeneration(TOKEN);
  h.register('registered', { cookie: cookie(TOKEN) });
  h.register('plain', {}, { registration: generation });
  h.register('token-cookie', { cookie: `${auth.AUTH_COOKIE_NAME}=${TOKEN}` });
  h.register('header', { authorization: `Bearer ${TOKEN}` });
  assert.deepEqual(plain(h.context.pushSubscriptions.map(s => s.registration ?? null)), [generation, null, null, null]);
  assert.deepEqual(await h.send({ registeredOnly: true }), ['registered']);
  // ペインの通知の配信先は変えない。
  assert.deepEqual(await h.send(), ['header', 'plain', 'registered', 'token-cookie']);
});

test('再発行の後は前の世代へ送らず、登録済みの端末が送り直すと引き継ぐ。保存と読み込みで世代は落ちない', async () => {
  const h = host();
  h.state.saved = JSON.stringify([subscription('old')]);
  h.context.pushSubscriptions = h.context.loadPushSubscriptions();
  assert.deepEqual(await h.send({ registeredOnly: true }), [], '世代の記録が無い宛先');
  h.register('old', { cookie: cookie(TOKEN) });
  h.context.pushSubscriptions = h.context.loadPushSubscriptions();
  assert.deepEqual(await h.send({ registeredOnly: true }), ['old']);
  h.context.API_TOKEN = NEXT_TOKEN;
  assert.deepEqual(await h.send({ registeredOnly: true }), []);
  h.register('old', { cookie: cookie(TOKEN) });
  assert.deepEqual(await h.send({ registeredOnly: true }), [], '前の登録の Cookie では引き継がない');
  h.register('old', { cookie: cookie(NEXT_TOKEN) });
  assert.deepEqual(await h.send({ registeredOnly: true }), ['old']);
});

test('期限切れの宛先は、相談ルームの通知でも削除し、送らなかった宛先は残す', async () => {
  const h = host();
  h.subscribe('plain');
  h.register('registered', { cookie: cookie(TOKEN) });
  h.state.expired.add(subscription('registered').endpoint);
  await h.send({ registeredOnly: true });
  assert.deepEqual(h.context.pushSubscriptions.map(s => s.endpoint), [subscription('plain').endpoint]);
  assert.deepEqual(JSON.parse(h.state.saved).map(s => s.endpoint), [subscription('plain').endpoint]);
});

test('登録だけでは相談ルームの通知の宛先にせず、ペインの通知の宛先にする', async () => {
  const h = host();
  h.subscribe('new', { cookie: cookie(TOKEN) });
  assert.deepEqual(await h.send({ registeredOnly: true }), []);
  assert.deepEqual(await h.send(), ['new']);
});

test('ページを開いたときの再確認は、保存済みの同じ宛先へ世代を付けるだけで、宛先を作らない', async () => {
  const h = host();
  const registered = { cookie: cookie(TOKEN) };
  const refresh = (name, headers, extra) => h.subscribe(name, headers, extra, { refresh: true });
  refresh('removed', registered);
  assert.deepEqual(plain(h.context.pushSubscriptions), []);
  h.subscribe('kept');
  const before = plain(h.context.pushSubscriptions);
  refresh('kept');
  refresh('kept', registered, { keys: { ...keys, auth: Buffer.alloc(16, 3).toString('base64url') } });
  assert.deepEqual(plain(h.context.pushSubscriptions), before, '登録が無い・鍵が違う');
  refresh('kept', registered);
  assert.equal(h.context.pushSubscriptions[0].registration, auth.deriveRegistrationGeneration(TOKEN));
  assert.deepEqual(await h.send({ registeredOnly: true }), ['kept']);
  assert.deepEqual(JSON.parse(h.state.saved).length, 1);
});

test('相談ルームの通知（要返事・配達の遅れ）の Push には、種別と参照 ID だけを入れる', async () => {
  const calls = [];
  const refs = createRoomPushRefs({ ttlMs: 1000 });
  const content = tag => ({ title: '題', body: '抜粋', tag, room: { thread: 'x', seq: 1 } });
  const context = vm.createContext({ ...auth, API_TOKEN: TOKEN, roomPushRefs: refs,
    require: () => ({ notifyRoomReplies: o => o.push(content('reply')), notifyRoomDelays: o => o.push(content('delay')) }),
    residentRoom: {}, Notification: {}, sendPushNotificationToAllSubscriptions: (payload, options) => calls.push([payload, options]),
  });
  vm.runInContext(`${block('function sendRoomPushNotification(payload) {')}\n${block('async function processRoomNotifications(delay = false) {')}`, context);
  await context.processRoomNotifications();
  await context.processRoomNotifications(true);
  assert.equal(calls.length, 2);
  for (const [index, tag] of ['reply', 'delay'].entries()) {
    const [payload, options] = plain(calls[index]);
    assert.deepEqual(Object.keys(payload).sort(), ['kind', 'ref']);
    assert.equal(payload.kind, 'room');
    assert.match(payload.ref, REF_ID);
    assert.deepEqual(options, { registeredOnly: true });
    assert.equal(refs.get(payload.ref, auth.deriveRegistrationGeneration(TOKEN)).tag, tag);
  }
});

test('トークンを再発行すると、本体に持つ通知の内容を全部無効にする', () => {
  const handler = source.slice(source.indexOf("ipcMain.handle('settings:reissue-api-token'"));
  assert.match(handler.slice(0, handler.indexOf('\n});')), /API_TOKEN = newToken;\s*apiTokenPersisted = true;\s*roomPushRefs\.clear\(\);/);
  assert.match(source, /createRoomPushRefs\(\{ ttlMs: PUSH_TTL_SECONDS \* 1000 \}\)/);
  assert.match(source, /notificationRefs: roomPushRefs \}\);/);
});

test('スリープに入る合図と復帰の合図で、本体に持つ通知の内容を全部無効にする', async () => {
  const { EventEmitter } = require('node:events');
  const { createRoomHttp } = require('../utils/residentRoomHttp');
  const refs = createRoomPushRefs({ ttlMs: 60000 });
  const powerMonitor = new EventEmitter();
  const context = vm.createContext({ roomPushRefs: refs });
  vm.runInContext(block('function clearRoomPushRefsAcrossSleep(powerMonitor) {'), context);
  context.clearRoomPushRefsAcrossSleep(powerMonitor);
  const handle = createRoomHttp({ room: {}, listDefinitions: () => null, getToken: () => TOKEN, notificationRefs: refs });
  const status = async ref => {
    let code;
    await handle({ method: 'GET', headers: { cookie: cookie(TOKEN) } }, { writeHead: value => { code = value; }, end() {} },
      new URL(`http://127.0.0.1/api/resident-room/notification?ref=${ref}`));
    return code;
  };
  const add = () => refs.add({ title: '題', body: '本文', tag: 'room-a-1', room: { thread: 'a', seq: 1 } }, auth.deriveRegistrationGeneration(TOKEN));
  for (const signals of [['suspend'], ['resume'], ['suspend', 'resume']]) {
    const before = add();
    signals.forEach(signal => powerMonitor.emit(signal));
    assert.equal(await status(before), 404, signals.join());
    assert.equal(await status(add()), 200, '合図の後に追加した内容は返す');
  }
  // 登録は app の ready の後。powerMonitor は ready の前に読み込まない。
  const ready = source.indexOf('app.whenReady().then(async () => {');
  const call = source.indexOf("clearRoomPushRefsAcrossSleep(require('electron').powerMonitor);");
  assert.ok(ready !== -1 && call > ready && call < source.indexOf('await ', ready));
  assert.doesNotMatch(source, /\{[^}]*powerMonitor[^}]*\} = require\('electron'\)/);
});

test('認証ゲートが Cookie の期限を付け直すのは、登録の Cookie で通った要求だけ', () => {
  const context = vm.createContext({ ...auth, API_TOKEN: TOKEN, LOG_PREFIX: '', console: { warn() {} }, authRequired: true });
  vm.runInContext(`function gate(req, res, url) { ${block('if (!isAuthExemptPath(req.method, url.pathname) && authRequired) {')} }`, context);
  const refreshed = headers => {
    const set = [];
    context.gate({ headers, method: 'GET', socket: {} }, { setHeader: name => set.push(name), writeHead() {}, end() {} }, { pathname: '/api/states' });
    return set.length > 0;
  };
  assert.equal(refreshed({ cookie: cookie(TOKEN) }), true);
  assert.equal(refreshed({ cookie: `${auth.AUTH_COOKIE_NAME}=${TOKEN}` }), false);
  assert.equal(refreshed({ authorization: `Bearer ${TOKEN}`, cookie: cookie(TOKEN) }), false);
});

test('相談ルームは Host の検査の後、共通の認証ゲートより前に専用の処理へ振り分ける', () => {
  const hostCheck = source.indexOf('if (!isAllowedApiHost({');
  const room = source.indexOf("if (url.pathname.startsWith('/api/resident-room/')) {");
  const gate = source.indexOf('if (!isAuthExemptPath(req.method, url.pathname) && authRequired) {');
  assert.ok(hostCheck !== -1 && room !== -1 && gate !== -1);
  assert.ok(hostCheck < room && room < gate);
  assert.equal(source.indexOf("startsWith('/api/resident-room/')", room + 40), -1);
});
