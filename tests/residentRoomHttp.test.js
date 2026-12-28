'use strict';
// スマホ画面の相談ルームの HTTP の入口（issue #825）。認証・返す項目・ページ送り・添付画像の照合を、実際の相談ルームと HTTP サーバーで確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const os = require('node:os');
const path = require('node:path');
const { createRoomHttp, rejectTooLarge } = require('../utils/residentRoomHttp');
const { createResidentRoom } = require('../utils/residentRoom');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createRoomAttachments } = require('../utils/residentRoomAttachments');
const { inspectImage } = require('../utils/residentRoomImageHeader');
const auth = require('../utils/apiAuth');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR4nO3PsQkAAAzDsPz/dHpFliLwbFCaTBvvu94DAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPAAcuOzw4j9XSHcAAAAASUVORK5CYII=', 'base64');
const AGENTS = [{ id: 'resident-minato', name: 'ミナト' }, { id: 'resident-sora', name: 'ソラ' }];
const TOKEN = 'a'.repeat(64);
const registeredCookie = token => `${auth.AUTH_COOKIE_NAME}=${auth.deriveCookieToken(token)}`;

const MAIN = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function mainHelper(name, context) {
  const start = MAIN.indexOf(`const ${name} = (`);
  const end = MAIN.indexOf('\n  };\n', start) + '\n  };'.length;
  assert.ok(start !== -1 && end > start);
  return vm.runInNewContext(`${MAIN.slice(start, end)}; ${name}`, context);
}
function mainHelpers(state) {
  const context = { URL, Buffer, console, LOG_PREFIX: '' };
  const read = mainHelper('readJsonBody', context);
  return { isForbiddenOrigin: mainHelper('isForbiddenOrigin', context),
    readJsonBody: (req, res, max, onBody, onTooLarge) => read(req, res, max, body => { state.afterBody?.(); return onBody(body); }, onTooLarge) };
}

async function fixture(t, { files } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-room-http-'));
  const state = { token: TOKEN, agents: AGENTS, warnings: [], reads: 0, clock: null, stopped: new Set(), stops: new Map(), busy: 'busy', ready: false,
    response: 'watching', listed: 0, results: [], writes: 0, definitionReads: 0 };
  const now = () => state.clock ?? Date.now();
  const roomFiles = files || createRoomFiles(directory);
  const attachments = createRoomAttachments(directory, { decode: async bytes => ({ ...inspectImage(bytes), thumbnail: PNG.toString('base64') }) });
  // 本文を組み立てるときだけ呼ぶ、添付の対応表の読み取りを数える。
  const list = attachments.list;
  attachments.list = (...args) => { state.listed += 1; return list(...args); };
  const room = createResidentRoom({
    files: roomFiles, attachments, autoPump: false, warn: () => {}, now,
    listDefinitions: () => { state.definitionReads += 1; return { agents: state.agents }; }, isStopped: id => state.stopped.has(id), stopMark: id => state.stops.get(id) || 0,
    canDeliver: async () => ({ ok: state.ready, reason: state.ready ? null : state.busy }),
    deliver: async (id, text, options) => { options.onSubmitted(); return { status: 'delivered' }; }, maxRounds: () => 10,
    conversation: () => ({ engine: 'claude', conversationId: '00000000-0000-4000-8000-000000000099', definitionHash: 'same' }),
    responseReader: {
      prepare: (record, nonce, at, attempt) => ({ ...record, nonce, fileIdentity: '1:1', offset: 0, state: 'watching', requestedAt: at, attempt }),
      read: () => ({ state: state.response, text: null }), available: () => false,
    },
  });
  const counted = { list: (...args) => { state.reads += 1; return room.list(...args); },
    readWindow: async (...args) => { state.reads += 1; const result = await room.readWindow(...args); state.results.push(result); state.afterRead?.(); return result; },
    attachmentImage: async (...args) => { state.reads += 1; const result = await room.attachmentImage(...args); state.afterRead?.(); return result; } };
  Object.assign(counted, { recipientChoices: room.recipientChoices, preview: room.preview,
    post: request => { state.writes += 1; return room.post(request); }, dismiss: (...args) => { state.writes += 1; return room.dismiss(...args); } });
  // 本文の受信と Origin の検査は、main.js の実装をそのまま使う。
  const handle = createRoomHttp({ room: counted, listDefinitions: () => { state.definitionReads += 1; return { agents: state.agents }; }, getToken: () => state.token, now, warn: (...args) => state.warnings.push(args), ...mainHelpers(state) });
  const server = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://127.0.0.1')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await room.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/resident-room/`;
  const get = (route, headers = { cookie: registeredCookie(TOKEN) }, method = 'GET') => fetch(base + route, { headers, method });
  const json = async (route, headers) => (await get(route, headers)).json();
  const post = (author, text, threadId, extra = {}) => room.post({ author, threadId, text, ...extra });
  const send = (route, body, headers = { cookie: registeredCookie(TOKEN) }) => fetch(base + route, { method: 'POST',
    headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { base, directory, roomFiles, state, room, get, json, post, send, resident: { kind: 'resident', id: 'resident-minato', name: 'ミナト' }, human: { kind: 'human' } };
}

const ROUTES = ['threads', 'thread?id=00000000-0000-4000-8000-000000000001', 'image?thread=00000000-0000-4000-8000-000000000001&seq=1&id=00000000-0000-4000-8000-000000000002&size=full'];

test('認証: 認証が不要な接続元でも、登録の Cookie が無ければ 3 つの入口とも拒否し、記録を読まない', async t => {
  const f = await fixture(t);
  await f.post(f.human, '秘密の相談');
  // 通常の設定（ループバック待ち受け・apiRequireAuthAlways なし）では、本体の認証ゲートは素通りする。
  assert.equal(auth.shouldRequireAuth({ actualHost: '127.0.0.1', requireAlways: false }), false);
  const cases = [
    {},
    { cookie: `${auth.AUTH_COOKIE_NAME}=` },
    { cookie: `${auth.AUTH_COOKIE_NAME}=wrong` },
    { cookie: registeredCookie('b'.repeat(64)) },
    // 本体トークンそのもの・Authorization ヘッダは、端末の登録を示さない。
    { cookie: `${auth.AUTH_COOKIE_NAME}=${TOKEN}` },
    { authorization: `Bearer ${TOKEN}` },
    { authorization: `Bearer ${auth.deriveCookieToken(TOKEN)}` },
  ];
  for (const headers of cases) {
    for (const route of ROUTES) {
      const response = await f.get(route, headers);
      assert.equal(response.status, 403, `${route} ${JSON.stringify(headers)}`);
      assert.deepEqual(await response.json(), { error: 'not-registered' });
    }
  }
  assert.equal(f.state.reads, 0, '拒否した要求は記録を読まない');
  assert.equal((await f.get('threads')).status, 200, '登録済みの端末は読める');
});

test('認証: トークンを再発行すると直ちに通らなくなる。読み取り中の再発行でも内容を返さない', async t => {
  const f = await fixture(t);
  const posted = await f.post(f.human, '秘密の相談');
  assert.equal((await f.get(`thread?id=${posted.thread}`)).status, 200);
  f.state.afterRead = () => { f.state.token = 'c'.repeat(64); };
  const during = await f.get(`thread?id=${posted.thread}`);
  assert.equal(during.status, 403);
  assert.doesNotMatch(await during.text(), /秘密/);
  f.state.afterRead = null;
  for (const route of ROUTES) assert.equal((await f.get(route)).status, 403);
  f.state.token = '';
  assert.equal((await f.get('threads', { cookie: registeredCookie(TOKEN) })).status, 403, 'トークンが無いときは拒否に倒す');
});

test('認証: isRegisteredDevice は確かめられない値をすべて拒否する', () => {
  const req = { headers: { cookie: registeredCookie(TOKEN) } };
  assert.equal(auth.isRegisteredDevice(req, TOKEN), true);
  for (const token of ['', undefined, null, '1234', TOKEN.toUpperCase()]) assert.equal(auth.isRegisteredDevice(req, token), false);
  for (const value of [undefined, {}, { headers: {} }, { headers: { cookie: 1 } }]) assert.equal(auth.isRegisteredDevice(value, TOKEN), false);
});

test('一覧: 要返事を先に、その中は新しい順で 30 件と総数を返し、許可した項目だけを含む', async t => {
  const f = await fixture(t);
  const asked = await f.post(f.resident, '確認です', undefined, { awaitUserReply: true });
  for (let i = 0; i < 31; i++) await f.post(f.human, `相談 ${i}`);
  const data = await f.json('threads?marks=1');
  assert.equal(data.total, 32);
  assert.equal(data.threads.length, 30);
  assert.equal(data.replyTotal, 1);
  assert.equal(data.threads[0].id, asked.thread);
  const times = data.threads.slice(1).map(item => item.updatedAt);
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  assert.deepEqual(Object.keys(data).sort(), ['available', 'hasAgents', 'marks', 'replyTotal', 'threads', 'total', 'unreadable']);
  assert.deepEqual(Object.keys(data.threads[0]).sort(), ['deliveryWaitCount', 'id', 'limitReached', 'noReplyCount', 'otherCount', 'paused', 'replyCount', 'title', 'updatedAt']);
  assert.equal(Object.keys(data.marks).length, 32, '初回の既読の基準は、一覧に出ないスレッドも含む');
  assert.equal(data.marks[asked.thread], 1);
  assert.equal(data.threads[1].otherCount, 0, '利用者の発言は新着に数えない');
  assert.equal((await f.json('threads')).marks, undefined);
  for (const query of ['marks=2', 'marks=1&marks=1', 'drafts=1']) assert.equal((await f.get(`threads?${query}`)).status, 400, query);
});

test('会話: 内部の記録（配達・参加者の ID・パスなど）を返さず、発言の項目は許可したものだけ', async t => {
  const f = await fixture(t);
  const posted = await f.post(f.human, '@ミナト <img src=x onerror=alert(1)> お願いします');
  await f.post(f.resident, '確認してください', posted.thread, { awaitUserReply: true });
  const response = await f.get(`thread?id=${posted.thread}`);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const raw = await response.text();
  assert.doesNotMatch(raw, /resident-minato|deliveries|participants|countedMessages|draft|sessionId|conversation/);
  assert.equal(raw.includes(f.directory), false);
  const data = JSON.parse(raw);
  assert.deepEqual(Object.keys(data.thread).sort(), ['id', 'limitReached', 'messageCount', 'otherCount', 'paused', 'replyCount', 'title']);
  assert.deepEqual(data.agents, [{ name: 'ミナト', stopped: false }, { name: 'ソラ', stopped: false }]);
  for (const message of data.messages) {
    assert.deepEqual(Object.keys(message).sort(), ['at', 'images', 'kind', 'limit', 'mentions', 'name', 'noReply', 'notes', 'reply', 'replyName', 'seq', 'text', 'tone', 'waits']);
  }
  assert.equal(data.messages[0].text, '@ミナト <img src=x onerror=alert(1)> お願いします');
  assert.equal(data.messages[1].reply, 'waiting');
  assert.equal(data.thread.otherCount, 1);
});

test('会話: 最新 30 件から番号で過去へ。途中で発言が増えても重複・抜けが出ず、読み込み済みの状態も更新できる', async t => {
  const f = await fixture(t);
  const first = await f.post(f.resident, '発言 1', undefined, { awaitUserReply: true });
  // 利用者の発言は要返事への返事になるため、続きは常駐の発言にする。
  for (let i = 2; i <= 70; i++) await f.post(f.resident, `発言 ${i}`, first.thread);
  const route = `thread?id=${first.thread}`;
  const latest = await f.json(route);
  assert.deepEqual(latest.messages.map(m => m.seq), Array.from({ length: 30 }, (_, i) => 41 + i));
  await f.post(f.resident, '追加の発言', first.thread);
  const middle = await f.json(`${route}&before=41`);
  assert.deepEqual(middle.messages.map(m => m.seq), Array.from({ length: 30 }, (_, i) => 11 + i));
  const oldest = await f.json(`${route}&before=11`);
  assert.deepEqual(oldest.messages.map(m => m.seq), Array.from({ length: 10 }, (_, i) => 1 + i));
  const loaded = await f.json(`${route}&from=1`);
  assert.deepEqual(loaded.messages.map(m => m.seq), Array.from({ length: 71 }, (_, i) => 1 + i));
  assert.equal(loaded.messages[0].reply, 'waiting');
  assert.deepEqual(await f.json(`${route}&from=1&rev=${loaded.rev}`), { unchanged: true, rev: loaded.rev });
  await f.room.dismiss({ threadId: first.thread, seq: 1, dismissed: true });
  const changed = await f.json(`${route}&from=1&rev=${loaded.rev}`);
  assert.equal(changed.messages[0].reply, 'dismissed');
  await f.room.pause(first.thread);
  assert.equal((await f.json(route)).thread.paused, true);
});

test('入力の検証: 番号・件数・パラメータが不正なら、記録を読まずに 400', async t => {
  const f = await fixture(t);
  const id = '00000000-0000-4000-8000-000000000001';
  const bad = ['thread', 'thread?id=../x', `thread?id=${id}&before=0`, `thread?id=${id}&before=-1`, `thread?id=${id}&before=1.5`, `thread?id=${id}&before=9999999`,
    `thread?id=${id}&before=1002`, `thread?id=${id}&limit=51`, `thread?id=${id}&limit=0`, `thread?id=${id}&from=1&before=2`, `thread?id=${id}&from=1&limit=2`,
    `thread?id=${id}&rev=zz`, `thread?id=${id}&id=${id}`, `thread?id=${id}&path=/etc/passwd`,
    `image?thread=${id}&seq=1&id=../../secret&size=full`, `image?thread=${id}&seq=1&id=${id}`, `image?thread=${id}&seq=0&id=${id}&size=full`,
    `image?thread=${id}&seq=1&id=${id}&size=raw`, `image?thread=${id}&seq=1&id=${id}&size=full&name=a.png`];
  for (const route of bad) {
    const response = await f.get(route);
    assert.equal(response.status, 400, route);
    assert.deepEqual(await response.json(), { error: 'invalid-query' });
  }
  assert.equal(f.state.reads, 0);
  assert.equal((await f.get('threads', undefined, 'POST')).status, 405);
  assert.equal((await f.get('unknown')).status, 404);
  assert.equal((await f.get(`thread?id=${id}`)).status, 404);
});

test('添付画像: その発言に属する画像だけを、固定の種類と nosniff・no-store で返す', async t => {
  const f = await fixture(t);
  const imported = await f.room.importAttachment({ name: 'screen.png', thread: null, bytes: PNG });
  assert.equal(imported.ok, true, imported.message);
  const posted = await f.post(f.human, '画像です', undefined, { attachmentIds: [imported.attachment.id] });
  await f.post(f.human, '画像なし', posted.thread);
  const other = await f.post(f.human, '別のスレッド');
  const data = await f.json(`thread?id=${posted.thread}`);
  assert.deepEqual(data.messages[0].images, [{ id: imported.attachment.id, name: 'screen.png' }]);
  assert.doesNotMatch(JSON.stringify(data), /room-attachments|data:image/);
  const url = (thread, seq, id, size) => `image?thread=${thread}&seq=${seq}&id=${id}&size=${size}`;
  for (const size of ['full', 'thumb']) {
    const response = await f.get(url(posted.thread, 1, imported.attachment.id, size));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
  }
  for (const route of [url(posted.thread, 2, imported.attachment.id, 'full'), url(other.thread, 1, imported.attachment.id, 'full'), url(posted.thread, 1, other.thread, 'full')]) {
    const response = await f.get(route);
    assert.equal(response.status, 404, route);
    assert.deepEqual(await response.json(), { error: 'image-not-found' });
  }
});

test('失敗の応答: 例外の文やパスを出さない。別の起動が使用中なら理由だけを返す', async t => {
  const f = await fixture(t);
  f.state.afterRead = () => { throw new Error(`/Users/someone/secret ${f.directory}`); };
  const response = await f.get('thread?id=00000000-0000-4000-8000-000000000001');
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'read-failed' });
  const busy = await fixture(t, { files: { acquireOwnership: () => ({ ok: false, reason: 'owned-elsewhere' }) } });
  assert.deepEqual(await busy.json('threads'), { available: false, reason: 'owned-elsewhere', hasAgents: true });
  const detail = await busy.get('thread?id=00000000-0000-4000-8000-000000000001');
  assert.equal(detail.status, 503);
  assert.deepEqual(await detail.json(), { error: 'owned-elsewhere' });
});

test('利用者以外の発言数を持たない古い索引は、本文から作り直す', async t => {
  const f = await fixture(t);
  const posted = await f.post(f.resident, '記録');
  await f.room.close();
  const sidecar = path.join(f.directory, 'resident-agents', `room-${posted.thread}.index.json`);
  const value = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
  assert.equal(value.otherCount, 1);
  delete value.otherCount;
  fs.writeFileSync(sidecar, JSON.stringify(value) + '\n');
  const files = createRoomFiles(f.directory, { worker: false });
  assert.equal((await files.loadIndex()).threads[0].otherCount, 1);
  await files.close();
});

test('認証: 配下の未知のパスやメソッドも、登録を先に確かめる', async t => {
  const f = await fixture(t);
  for (const [route, method] of [['unknown', 'GET'], ['', 'GET'], ['threads/extra', 'GET'], ['threads', 'POST'], ['thread', 'DELETE'], ['image', 'PUT'], ['unknown', 'OPTIONS']]) {
    const response = await f.get(route, {}, method);
    assert.equal(response.status, 403, `${method} ${route}`);
  }
  assert.equal(f.state.reads, 0);
  assert.equal((await f.get('unknown')).status, 404);
  assert.equal((await f.get('threads', undefined, 'POST')).status, 405);
});

test('返事の投稿が無いときの文: 本体が頼んでいる最中でなければ、次にすることを添える', async t => {
  const NoReply = require('../utils/residentRoomNoReply');
  const visible = NoReply.visible;
  NoReply.visible = () => true;
  t.after(() => { NoReply.visible = visible; });
  const states = [{ state: 'queued' }, { state: 'watching' }, { state: 'unknown' }, { state: 'missing', attempt: 2 }, { state: 'missing', attempt: 1 }];
  const thread = { id: 'x', title: 't', deliveries: states.map(noReply => ({ kind: 'message', seq: 1, residentName: 'ミナト', noReply })),
    messages: [{ seq: 1, at: 1, author: { kind: 'human' }, text: 'a', mentions: [] }] };
  const handle = createRoomHttp({ room: { recipientChoices: () => null, readWindow: async () => ({ ok: true, thread, messageCount: 1, otherCount: 0, recipientState: '' }) }, listDefinitions: () => null, getToken: () => TOKEN });
  let body;
  await handle({ method: 'GET', headers: { cookie: registeredCookie(TOKEN) } }, { writeHead() {}, end: text => { body = JSON.parse(text); } },
    new URL('http://127.0.0.1/api/resident-room/thread?id=00000000-0000-4000-8000-000000000001'));
  const next = 'パソコンの相談ルームで確認してください。';
  assert.deepEqual(body.messages[0].noReply, [
    'ミナトに、返事の投稿をもう一度頼みました。',
    'ミナトに、返事の投稿をもう一度頼みました。',
    `ミナトの応答を確認できませんでした。${next}`,
    `もう一度頼みましたが、返事が投稿されていません（2 回目）。${next}`,
    `ミナトの応答は終わりましたが、返事が投稿されていません。${next}`,
  ]);
});

test('通知の内容: 登録・期限・世代がそろうときだけ、保持した題・本文・タグ・移動先を返す', async t => {
  const { createRoomPushRefs } = require('../utils/residentRoomPushRefs');
  let time = 0, token = TOKEN;
  const refs = createRoomPushRefs({ ttlMs: 1000, now: () => time, monotonic: () => 0 });
  const handle = createRoomHttp({ room: {}, listDefinitions: () => null, getToken: () => token, notificationRefs: refs });
  const get = async (ref, headers = { cookie: registeredCookie(token) }) => {
    let status, body;
    await handle({ method: 'GET', headers }, { writeHead: code => { status = code; }, end: text => { body = JSON.parse(text); } },
      new URL(`http://127.0.0.1/api/resident-room/notification?ref=${ref}`));
    return [status, body];
  };
  const content = { title: '題', body: '本文', tag: 'room-a-1', room: { thread: 'a', seq: 1 } };
  const add = () => refs.add({ ...content, extra: '返さない' }, auth.deriveRegistrationGeneration(token));
  const ref = add();
  assert.deepEqual(await get(ref), [200, content]);
  assert.deepEqual(await get(ref, {}), [403, { error: 'not-registered' }]);
  assert.deepEqual(await get(ref, { authorization: `Bearer ${token}` }), [403, { error: 'not-registered' }]);
  assert.equal((await get('x'))[0], 400);
  assert.equal((await get('z'.repeat(32)))[0], 404);
  time = 999;
  assert.equal((await get(ref))[0], 200);
  time = 1000;
  assert.deepEqual(await get(ref), [404, { error: 'notification-not-found' }]);
  assert.equal(refs.size, 0, '期限を過ぎた参照は消す');
  const before = add();
  token = 'b'.repeat(64);
  assert.equal((await get(before))[0], 404, '記録した世代が今と違う');
});

test('通知の内容の参照は、件数の上限を超えると古いものから消し、まとめて無効にできる', () => {
  const { createRoomPushRefs, REF_ID, MAX_REFS } = require('../utils/residentRoomPushRefs');
  const refs = createRoomPushRefs({ ttlMs: 1000 });
  const ids = Array.from({ length: MAX_REFS + 1 }, (_, i) => refs.add({ i }, 'g'));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => REF_ID.test(id)));
  assert.deepEqual([refs.size, refs.get(ids[0], 'g'), refs.get(ids[1], 'g').i], [MAX_REFS, null, 1]);
  refs.clear();
  assert.equal(refs.get(ids[1], 'g'), null);
});

test('通知の内容は、追加や問い合わせが無くても期限で消し、次の期限を予約する', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { createRoomPushRefs } = require('../utils/residentRoomPushRefs');
  const refs = createRoomPushRefs({ ttlMs: 1000 });
  refs.add({}, 'g');
  t.mock.timers.tick(400);
  refs.add({}, 'g');
  t.mock.timers.tick(599);
  assert.equal(refs.size, 2);
  t.mock.timers.tick(1);
  assert.equal(refs.size, 1);
  t.mock.timers.tick(400);
  assert.equal(refs.size, 0);
  refs.add({}, 'g');
  t.mock.timers.tick(1000);
  assert.equal(refs.size, 0, '空になった後の追加も予約する');
});

test('通知の内容をまとめて無効にすると予約も解除し、後の追加は新しい期限で消す', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  const { createRoomPushRefs } = require('../utils/residentRoomPushRefs');
  const refs = createRoomPushRefs({ ttlMs: 1000 });
  refs.add({}, 'g');
  refs.clear();
  assert.equal(cleared.mock.calls.filter(call => call.arguments[0]).length, 1);
  t.mock.timers.tick(500);
  refs.add({}, 'g');
  t.mock.timers.tick(999);
  assert.equal(refs.size, 1);
  t.mock.timers.tick(1);
  assert.equal(refs.size, 0);
});

// 2 つの時計を別々に動かせる保管場所。
function clockedRefs(options) {
  const { createRoomPushRefs } = require('../utils/residentRoomPushRefs');
  const clock = { wall: 1_000_000, monotonic: 0 };
  const refs = createRoomPushRefs({ ttlMs: 1000, now: () => clock.wall, monotonic: () => clock.monotonic, ...options });
  return { refs, clock, add: () => refs.add({ title: '題' }, 'g'), found: id => !!refs.get(id, 'g') };
}

test('通知の内容は、壁時計と単調時計のどちらかが期限に達したら返さず、消す', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cases = [['両方', 1, 1], ['壁時計だけ（スリープを含む）', 1, 0], ['単調時計だけ', 0, 1]];
  for (const [label, wall, monotonic] of cases) {
    const { refs, clock, add, found } = clockedRefs();
    const id = add();
    clock.wall += 999 * wall;
    clock.monotonic += 999 * monotonic;
    assert.equal(found(id), true, `${label}: 期限の直前`);
    clock.wall += wall;
    clock.monotonic += monotonic;
    assert.equal(found(id), false, `${label}: ちょうど期限`);
    assert.equal(refs.size, 0, label);
  }
});

test('通知の内容は、時計を大きく進めると返さず、時計を戻しても持つ時間は延びない', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const forward = clockedRefs();
  const early = forward.add();
  forward.clock.wall += 86_400_000;
  assert.equal(forward.found(early), false);
  const back = clockedRefs();
  const id = back.add();
  back.clock.wall -= 86_400_000;
  back.clock.monotonic += 999;
  assert.equal(back.found(id), true);
  back.clock.monotonic += 1;
  assert.equal(back.found(id), false);
});

test('通知の内容は、後から追加した参照が先に期限を迎えても、個別に判定して消し、予約を最短に合わせる', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { refs, clock, add, found } = clockedRefs();
  const first = add();
  clock.wall -= 5000;
  const second = add();
  // 予約した処理だけで消えることを、問い合わせずに確かめる。
  clock.wall += 1000;
  clock.monotonic += 500;
  t.mock.timers.tick(999);
  assert.equal(refs.size, 2);
  t.mock.timers.tick(1);
  assert.equal(refs.size, 1);
  assert.deepEqual([found(first), found(second)], [true, false]);
  clock.monotonic += 500;
  t.mock.timers.tick(500);
  assert.equal(refs.size, 0);
});

test('通知の内容は、件数の上限で追い出した後と、まとめて無効にした後も、残りを期限で消す', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { refs, clock, add, found } = clockedRefs({ max: 2 });
  const advance = ms => { clock.wall += ms; clock.monotonic += ms; t.mock.timers.tick(ms); };
  const ids = [add()];
  advance(100);
  ids.push(add());
  advance(100);
  ids.push(add());
  assert.deepEqual(ids.map(found), [false, true, true]);
  advance(900);
  assert.equal(refs.size, 1);
  advance(100);
  assert.equal(refs.size, 0);
  const before = add();
  refs.clear();
  assert.deepEqual([refs.size, found(before)], [0, false]);
  const after = add();
  advance(999);
  assert.equal(found(after), true);
  advance(1);
  assert.equal(refs.size, 0);
});

test('通知の内容の消去の予約は、プロセスの終了を待たせない', () => {
  const { execFileSync } = require('node:child_process');
  const script = `require(${JSON.stringify(require.resolve('../utils/residentRoomPushRefs'))}).createRoomPushRefs({ ttlMs: 600000 }).add({}, 'g')`;
  assert.doesNotThrow(() => execFileSync(process.execPath, ['-e', script], { timeout: 30000 }));
});

// Linux の時計（/proc/uptime）と壁時計を別々に動かせる保管場所。スリープの合図は使わない。
function uptimeRefs(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { createRoomPushRefs, sleepInclusiveClock } = require('../utils/residentRoomPushRefs');
  const clock = { wall: 1_000_000_000, uptime: '5000.00 100.00\n', error: null };
  const monotonic = sleepInclusiveClock({ platform: 'linux', readUptime: () => { if (clock.error) throw clock.error; return clock.uptime; } });
  const refs = createRoomPushRefs({ ttlMs: 900_000, now: () => clock.wall, monotonic });
  return { refs, clock, add: () => refs.add({ title: '題' }, 'g'), found: id => !!refs.get(id, 'g') };
}

test('通知の内容は、Linux では起動からの経過時間が 900 秒に達したら、壁時計が進まなくても戻っても返さない', t => {
  const { refs, clock, add, found } = uptimeRefs(t);
  for (const [label, wall] of [['壁時計が進まない', 0], ['壁時計が戻る', -3_600_000], ['壁時計が進む', 899_000]]) {
    clock.wall = 1_000_000_000;
    clock.uptime = '5000.00 100.00\n';
    const id = add();
    clock.wall += wall;
    clock.uptime = '5899.99 100.00\n';
    assert.equal(found(id), true, `${label}: 期限の直前`);
    clock.uptime = '5900.00 100.00\n';
    assert.equal(found(id), false, `${label}: ちょうど期限`);
    assert.equal(refs.size, 0, label);
  }
});

test('通知の内容は、時計を読めない・値が不正なときは返さず、読めるようになった後の参照は返す', t => {
  const { refs, clock, add, found } = uptimeRefs(t);
  const valid = clock.uptime;
  const broken = [['読めない', () => { clock.error = new Error('ENOENT'); }],
    ...['', 'abc 1\n', '-1.0 1\n', 'NaN 1\n', 'Infinity 1\n', '1e9 1\n', ' 5000.00 1\n', '5000.00'].map(text => [JSON.stringify(text), () => { clock.uptime = text; }])];
  for (const [label, breakClock] of broken) {
    const recover = () => { clock.error = null; clock.uptime = valid; };
    // 問い合わせるときに読めない。
    const asked = add();
    assert.equal(found(asked), true, label);
    breakClock();
    assert.equal(found(asked), false, `問い合わせ時: ${label}`);
    recover();
    assert.equal(found(asked), false, `読めるようになっても戻らない: ${label}`);
    // 追加するときに読めない。
    breakClock();
    const added = add();
    assert.equal(found(added), false, `追加時: ${label}`);
    assert.equal(refs.size, 0, label);
    recover();
    assert.equal(found(added), false, label);
    assert.equal(found(add()), true, `復旧した後の新しい参照: ${label}`);
    refs.clear();
  }
});

test('通知の内容の時計は、Linux 以外では performance.now() を使う', t => {
  const { sleepInclusiveClock } = require('../utils/residentRoomPushRefs');
  t.mock.method(performance, 'now', () => 1234);
  for (const platform of ['darwin', 'win32']) {
    assert.equal(sleepInclusiveClock({ platform, readUptime: () => assert.fail('読まない') })(), 1234, platform);
  }
});

test('本体が実際に返す一覧と会話の形は、画面の定義をすべて通る', async t => {
  const State = require('../renderer/mobileRoomState');
  const f = await fixture(t);
  const asked = await f.post(f.human, '@ソラ 見てください');
  await f.post(f.resident, '返事をください', asked.thread, { awaitUserReply: true });
  const list = await f.json('threads');
  assert.equal(State.isThreadList(list), true, JSON.stringify(list));
  const loaded = await f.json(`thread?id=${asked.thread}`);
  assert.equal(State.judgeThreadResponse(loaded, asked.thread, ''), 'page', JSON.stringify(loaded));
  const same = await f.json(`thread?id=${asked.thread}&from=1&rev=${loaded.rev}`);
  assert.equal(State.judgeThreadResponse(same, asked.thread, loaded.rev), 'unchanged');
  f.state.agents = [];
  const ended = await f.json(`thread?id=${asked.thread}`);
  assert.equal(State.judgeThreadResponse(ended, asked.thread, ''), 'page', JSON.stringify(ended));
});

// 同じ版の取得は本文を組み立てない（issue #825）。応答を左右する値ごとに、変われば新しい本文が返ることを確かめる。
/** 読み込んで同じ版なら「変化なし」になることを確かめ、取得する関数を返す。 */
async function loaded(f, route) {
  const before = await f.json(route);
  assert.ok(before.messages, JSON.stringify(before));
  const again = () => f.json(`${route}&rev=${before.rev}`);
  assert.deepEqual(await again(), { unchanged: true, rev: before.rev });
  return { before, changed: async label => {
    const after = await again();
    assert.ok(after.messages, `${label}: 新しい本文が返る`);
    assert.notEqual(after.rev, before.rev, label);
    return after;
  } };
}
async function withImagePost(t, text = '@ミナト 画像です') {
  const f = await fixture(t);
  const imported = await f.room.importAttachment({ name: 'screen.png', thread: null, bytes: PNG });
  const posted = await f.post(f.human, text, undefined, { attachmentIds: [imported.attachment.id] });
  const binding = path.join(f.directory, 'resident-agents', 'room-attachments', `${posted.thread}-1.binding.json`);
  return { f, posted, binding, route: `thread?id=${posted.thread}` };
}

test('版: 同じ版の連続取得では、添付の対応表を開き直さず、本文を組み立てない', async t => {
  const { f, route } = await withImagePost(t);
  const first = await f.json(route);
  const listed = f.state.listed;
  assert.ok(listed > 0);
  for (const query of ['', '&from=1', '', '&from=1']) {
    assert.deepEqual(await f.json(`${route}${query}&rev=${first.rev}`), { unchanged: true, rev: first.rev }, query);
    assert.equal(f.state.results.at(-1).thread, undefined);
  }
  assert.equal(f.state.listed, listed);
});

test('版: 発言の追加・返事の状態・一時停止と再開・上限到達で、新しい本文が返る', async t => {
  const f = await fixture(t);
  const asked = await f.post(f.resident, '確認です', undefined, { awaitUserReply: true });
  const route = `thread?id=${asked.thread}&from=1`;
  let view = await loaded(f, route);
  await f.post(f.resident, '続きです', asked.thread);
  assert.equal((await view.changed('発言の追加')).messages.length, 2);
  view = await loaded(f, route);
  await f.room.dismiss({ threadId: asked.thread, seq: 1, dismissed: true });
  assert.equal((await view.changed('返事の状態')).messages[0].reply, 'dismissed');
  view = await loaded(f, route);
  await f.room.pause(asked.thread);
  assert.equal((await view.changed('一時停止')).thread.paused, true);
  view = await loaded(f, route);
  await f.room.resume(asked.thread);
  assert.equal((await view.changed('再開')).thread.paused, false);
  view = await loaded(f, route);
  // 上限に達するまで往復させる（到達した発言も新しい本文になる）。
  let reached = false;
  for (let i = 0; i < 100 && !reached; i += 1) reached = (await f.post(f.resident, `@ソラ ${i}`, asked.thread)).limit.reached;
  assert.equal(reached, true);
  assert.equal((await view.changed('上限到達')).thread.limitReached, true);
});

test('版: 常駐の定義の名前と削除・停止・停止回数・配達待ちの理由が変われば、新しい本文が返る', async t => {
  const f = await fixture(t);
  const asked = await f.post(f.resident, '確認です', undefined, { awaitUserReply: true });
  await f.post(f.human, '@ソラ お願いします', asked.thread);
  const route = `thread?id=${asked.thread}&from=1`;
  await f.room.pump();
  f.state.clock = Date.now() + 10000;
  let view = await loaded(f, route);
  assert.match(view.before.messages[1].waits[0].text, /処理中/);
  f.state.busy = 'waiting';
  await f.room.pump();
  assert.match((await view.changed('配達待ちの理由')).messages[1].waits[0].text, /入力待ち/);
  view = await loaded(f, route);
  f.state.agents = [AGENTS[0], { id: 'resident-sora', name: 'そら' }];
  assert.match((await view.changed('定義の名前')).messages[1].waits[0].text, /@そら/);
  view = await loaded(f, route);
  f.state.stopped = new Set(['resident-sora']);
  assert.deepEqual((await view.changed('宛先の停止')).messages[1].waits, []);
  f.state.stopped = new Set();
  view = await loaded(f, route);
  f.state.stops = new Map([['resident-sora', 1]]);
  assert.deepEqual((await view.changed('停止回数')).messages[1].waits, []);
  view = await loaded(f, route);
  f.state.stopped = new Set(['resident-minato']);
  assert.equal(view.before.messages[0].reply, 'waiting');
  assert.equal((await view.changed('発言者の停止')).messages[0].reply, 'paused');
  f.state.stopped = new Set();
  view = await loaded(f, route);
  f.state.agents = [f.state.agents[1]];
  assert.equal((await view.changed('定義の削除')).messages[0].reply, 'ended');
});

test('版: 配達待ちの出始め・5分の超過・経過の分数で、新しい本文が返る', async t => {
  const f = await fixture(t);
  const start = f.state.clock = Date.now();
  const posted = await f.post(f.human, '@ソラ お願いします');
  await f.room.pump();
  const route = `thread?id=${posted.thread}&from=1`;
  let view = await loaded(f, route);
  assert.deepEqual(view.before.messages[0].waits, []);
  for (const [elapsed, expected] of [[3000, /^配達待ち: /], [300001, /^配達待ち（5分経過）: /], [360000, /^配達待ち（6分経過）: /]]) {
    f.state.clock = start + elapsed - 1;
    if (elapsed === 360000) assert.equal((await f.json(`${route}&rev=${view.before.rev}`)).unchanged, true, '同じ分の間は変化なし');
    f.state.clock = start + elapsed;
    assert.match((await view.changed(`${elapsed}ms`)).messages[0].waits[0].text, expected);
    view = await loaded(f, route);
  }
});

test('版: 配達の状態と、返事の投稿なしの判定が変われば、新しい本文が返る', async t => {
  const f = await fixture(t);
  f.state.clock = Date.now();
  const posted = await f.post(f.human, '@ソラ お願いします');
  await f.room.pump();
  f.state.clock += 10000;
  const route = `thread?id=${posted.thread}&from=1`;
  let view = await loaded(f, route);
  f.state.ready = true;
  await f.room.pump();
  assert.deepEqual((await view.changed('配達の状態')).messages[0].waits, []);
  view = await loaded(f, route);
  assert.deepEqual(view.before.messages[0].noReply, []);
  f.state.response = 'missing';
  await f.room.pump();
  assert.equal((await view.changed('返事の投稿なし')).messages[0].noReply.length, 1);
});

test('版: 添付の対応表の書き換え・削除があれば、組み立て直す。読めない間は組み立てた本文で比べ、直れば新しい本文が返る', async t => {
  const { f, binding, route } = await withImagePost(t);
  const view = await loaded(f, route);
  assert.equal(view.before.messages[0].images.length, 1);
  const original = fs.readFileSync(binding);
  fs.writeFileSync(binding, '{broken');
  const broken = await view.changed('対応表の書き換え');
  assert.deepEqual(broken.messages[0].images, []);
  const listed = f.state.listed;
  assert.deepEqual(await f.json(`${route}&rev=${broken.rev}`), { unchanged: true, rev: broken.rev });
  assert.ok(f.state.listed > listed, '読めない間は毎回確かめる');
  fs.writeFileSync(binding, original);
  assert.equal((await f.json(`${route}&rev=${broken.rev}`)).messages[0].images.length, 1);
  const restored = await loaded(f, route);
  fs.rmSync(binding);
  assert.deepEqual((await restored.changed('対応表の削除')).messages[0].images, []);
});

test('版: 取得する範囲が変われば本文が返り、本体を起動し直した後は前の版を使わず、削除後は 404', async t => {
  const f = await fixture(t);
  const posted = await f.post(f.human, '相談 1');
  await f.post(f.human, '相談 2', posted.thread);
  const route = `thread?id=${posted.thread}`;
  const view = await loaded(f, `${route}&from=2`);
  assert.equal((await f.json(`${route}&from=1&rev=${view.before.rev}`)).messages.length, 2);
  assert.equal((await f.json(`${route}&limit=2&rev=${view.before.rev}`)).messages.length, 2);
  await f.room.close();
  f.roomFiles.releaseOwnership();
  // 起動し直した直後は改訂番号がどちらも 0 になる。保存内容が同じでも、版は一致しない。
  const start = () => {
    const files = createRoomFiles(f.directory);
    const started = createResidentRoom({ files, autoPump: false, warn: () => {}, listDefinitions: () => ({ agents: f.state.agents }), isStopped: () => false,
      canDeliver: async () => ({ ok: false, reason: 'busy' }), deliver: async () => ({ status: 'delivered' }), maxRounds: () => 10 });
    return { files, room: started, close: async () => { await started.close(); files.releaseOwnership(); } };
  };
  const earlier = start();
  const previous = await earlier.room.readWindow(posted.thread, { from: 2 });
  await earlier.close();
  const later = start();
  t.after(later.close);
  const room = later.room;
  const restarted = await room.readWindow(posted.thread, { from: 2, isUnchanged: stamp => stamp === previous.stamp });
  assert.equal(restarted.unchanged, undefined);
  assert.equal(restarted.thread.messages.length, 1);
  await room.remove(posted.thread);
  assert.equal((await room.readWindow(posted.thread, { isUnchanged: () => true })).reason, 'thread-not-found');
});

test('版: 別のスレッドの rev を付けても、指定したスレッドの本文を返す', async t => {
  const f = await fixture(t);
  f.state.clock = Date.now();
  const first = await f.post(f.human, '相談 A');
  const second = await f.post(f.human, '相談 B');
  const a = await f.json(`thread?id=${first.thread}`);
  const other = await f.json(`thread?id=${second.thread}&rev=${a.rev}`);
  assert.equal(other.thread?.id, second.thread);
  assert.notEqual(other.rev, a.rev);
});

test('版: 保存フォルダと親フォルダの権限が変わると添付が消え、戻すと再び返る。同じ版の間は対応表を開かない', { skip: process.platform === 'win32' }, async t => {
  const { f, route } = await withImagePost(t);
  const room = path.join(f.directory, 'resident-agents', 'room-attachments');
  for (const directory of [room, path.dirname(room)]) {
    const view = await loaded(f, route);
    assert.equal(view.before.messages[0].images.length, 1);
    const listed = f.state.listed;
    assert.equal((await f.json(`${route}&rev=${view.before.rev}`)).unchanged, true);
    assert.equal(f.state.listed, listed);
    // 親フォルダの権限は本文の記録の読み取りにも使うため、読み込み済みの会話で確かめる。
    fs.chmodSync(directory, 0o755);
    t.after(() => { if (fs.existsSync(directory)) fs.chmodSync(directory, 0o700); });
    const changed = await view.changed(directory);
    assert.deepEqual(changed.messages[0].images, [], directory);
    assert.deepEqual(await f.json(`${route}&rev=${changed.rev}`), { unchanged: true, rev: changed.rev });
    assert.equal(fs.statSync(directory).mode & 0o777, 0o755, '版の確認はフォルダを変えない');
    fs.chmodSync(directory, 0o700);
    assert.equal((await f.json(`${route}&rev=${changed.rev}`)).messages[0].images.length, 1, directory);
  }
});

test('版: 対応表のファイルの権限やリンク数が変わっても、組み立て直す', { skip: process.platform === 'win32' }, async t => {
  const { f, binding, route } = await withImagePost(t);
  for (const [label, change, restore] of [
    ['権限', () => fs.chmodSync(binding, 0o644), () => fs.chmodSync(binding, 0o600)],
    ['リンク数', () => fs.linkSync(binding, `${binding}.link`), () => fs.rmSync(`${binding}.link`)],
  ]) {
    const view = await loaded(f, route);
    change();
    const changed = await view.changed(label);
    assert.deepEqual(changed.messages[0].images, [], label);
    restore();
    assert.equal((await f.json(`${route}&rev=${changed.rev}`)).messages[0].images.length, 1, label);
  }
});

// ─── 返事の投稿（issue #826） ────────────────────────────────────────────────
const REQUEST = '11111111-1111-4111-8111-111111111111';
async function asked(t, options) {
  const f = await fixture(t, options);
  const { thread } = await f.post(f.resident, '確認してください', undefined, { awaitUserReply: true });
  const messages = async () => (await f.room.readFull(thread)).thread.messages;
  const reply = (patch = {}, headers) => f.send('post', { thread, text: 'はい', requestId: REQUEST, ...patch }, headers);
  return { ...f, thread, messages, reply };
}

test('返事: 発言者を利用者にして投稿し、要返事は返事済みになる', async t => {
  const f = await asked(t);
  const preview = await (await f.send('preview', { thread: f.thread, text: 'はい' })).json();
  const { previewRev, ...recipients } = preview;
  assert.deepEqual(recipients, { recipients: ['ミナト'], count: 1 });
  assert.match(previewRev, /^[a-f0-9]{40}$/);
  const response = await f.reply();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, seq: 2 });
  const [, posted] = await f.messages();
  assert.deepEqual([posted.author.kind, posted.text], ['human', 'はい']);
  assert.equal((await f.json(`thread?id=${f.thread}`)).messages[0].reply, 'answered');
});

test('返事: 登録の無い端末・別のサイトからの要求は、本文を読む前に断る', async t => {
  const f = await asked(t);
  let bodies = 0;
  f.state.afterBody = () => { bodies += 1; };
  assert.equal((await f.reply({}, {})).status, 403);
  assert.equal((await f.reply({}, { authorization: `Bearer ${TOKEN}` })).status, 403);
  for (const route of ['preview', 'post', 'dismiss']) {
    const response = await f.send(route, {}, { cookie: registeredCookie(TOKEN), origin: 'http://evil.example' });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'forbidden-origin' });
    assert.equal((await f.get(route)).status, 405);
  }
  assert.deepEqual([bodies, f.state.writes], [0, 0]);
  assert.equal((await f.send('threads', {})).status, 405);
});

test('返事: 本文を受け取る間や保存の直前にトークンが再発行されたら、投稿しない', async t => {
  const f = await asked(t);
  f.state.afterBody = () => { f.state.token = 'c'.repeat(64); };
  assert.equal((await f.reply()).status, 403);
  assert.equal(f.state.writes, 0);
  f.state.afterBody = null;
  f.state.token = TOKEN;
  // 本体の投稿が始まった後の再発行は、公開の直前の確認で止まる。
  const running = f.reply();
  while (!f.state.writes) await new Promise(resolve => setImmediate(resolve));
  f.state.token = 'c'.repeat(64);
  assert.equal((await running).status, 403);
  assert.equal((await f.messages()).length, 1);
});

test('返事: 決まった項目以外は拒否し、新しいスレッドは作れない。32 KiB を超える本文は受け取らない', async t => {
  const f = await asked(t);
  const good = { thread: f.thread, text: 'はい', requestId: REQUEST };
  for (const body of [
    { ...good, author: { kind: 'resident', id: 'resident-sora', name: 'ソラ' } }, { ...good, attachmentIds: [] }, { ...good, awaitUserReply: true },
    { text: 'はい', requestId: REQUEST }, { ...good, thread: null }, { ...good, thread: '' }, { ...good, requestId: '1' }, { ...good, text: 1 }, [good], 'null', '{',
  ]) assert.equal((await f.send('post', body)).status, 400, JSON.stringify(body));
  assert.equal((await f.send('post', { ...good, thread: '00000000-0000-4000-8000-000000000001' })).status, 404);
  const writes = f.state.writes;
  for (const [route, body] of [
    ['preview', { thread: f.thread, text: 'a'.repeat(33 * 1024) }],
    ['post', { ...good, text: 'a'.repeat(33 * 1024) }],
    ['post', { ...good, text: 'a'.repeat(300 * 1024) }],
    ['dismiss', { thread: f.thread, seq: 1, dismissed: 'a'.repeat(33 * 1024) }],
  ]) {
    // 接続が切れた場合は、send が失敗してテストも失敗する。
    const response = await f.send(route, body);
    assert.equal(response.status, 413, route);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('connection'), 'close');
    assert.deepEqual(await response.json(), { error: 'payload too large' });
  }
  assert.equal(f.state.writes, writes, '上限を超えた本文は、書き込みへ渡さない');
  assert.equal((await f.messages()).length, 1);
  assert.equal((await f.room.list()).threads.length, 1);
});

test('返事: 同じ番号は、同時・後からの再送でも発言を増やさず、最初の結果を返す。違う文章は断る', async t => {
  const f = await asked(t);
  const both = await Promise.all([f.reply(), f.reply()]);
  for (const response of both) assert.deepEqual(await response.json(), { ok: true, seq: 2 });
  // 一時停止の後の再送でも、記録できた送信は成功を返す。
  await f.room.pause(f.thread);
  assert.deepEqual(await (await f.reply()).json(), { ok: true, seq: 2 });
  const conflict = await f.reply({ text: '違う文' });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'request-conflict' });
  assert.equal((await f.messages()).length, 2);
  const paused = await f.reply({ requestId: '22222222-2222-4222-8222-222222222222' });
  assert.deepEqual(await paused.json(), { error: 'thread-paused' });
});

test('返事: 投稿に失敗した番号は、再送で投稿できる', async t => {
  const f = await asked(t);
  const save = f.roomFiles.save;
  f.roomFiles.save = async () => { throw new Error('disk'); };
  const failed = await f.reply();
  assert.deepEqual([failed.status, await failed.json()], [409, { error: 'save-failed' }]);
  f.roomFiles.save = save;
  assert.deepEqual(await (await f.reply()).json(), { ok: true, seq: 2 });
});

test('返事: 識別番号は記録に残り、アプリを起動し直した後の再送でも増えない', async t => {
  const f = await asked(t);
  await f.reply();
  await f.room.close();
  f.roomFiles.releaseOwnership();
  const restarted = createResidentRoom({ files: createRoomFiles(f.directory), listDefinitions: () => ({ agents: AGENTS }), isStopped: () => false,
    canDeliver: async () => ({ ok: false, reason: 'busy' }), deliver: async () => ({ status: 'not-sent' }), maxRounds: () => 10, autoPump: false, warn: () => {} });
  t.after(() => restarted.close());
  const again = await restarted.post({ author: f.human, threadId: f.thread, text: 'はい', requestId: REQUEST });
  assert.deepEqual([again.ok, again.seq, again.duplicate], [true, 2, true]);
  assert.equal((await restarted.readFull(f.thread)).thread.messages.length, 2);
});

test('返事: 宛先が停止中なら記録だけされ、届かなかったことが会話に出る', async t => {
  const f = await asked(t);
  f.state.stopped.add('resident-minato');
  const { previewRev, ...recipients } = await (await f.send('preview', { thread: f.thread, text: '@ミナト はい' })).json();
  assert.deepEqual(recipients, { recipients: [], count: 0 });
  assert.equal((await f.json(`thread?id=${f.thread}`)).previewRev, previewRev);
  assert.equal((await f.reply({ text: '@ミナト はい' })).status, 200);
  const data = await f.json(`thread?id=${f.thread}`);
  assert.deepEqual(data.messages[1].notes, ['@ミナト は停止の指示を出したため届いていません']);
  assert.equal(data.agents[0].stopped, true);
});

test('返事をしない・要返事に戻す: 状態を切り替え、対象でない発言は断る', async t => {
  const f = await asked(t);
  const toggle = (patch = {}) => f.send('dismiss', { thread: f.thread, seq: 1, dismissed: true, ...patch });
  const state = async () => (await f.json(`thread?id=${f.thread}`)).messages[0].reply;
  assert.equal((await toggle()).status, 200);
  assert.equal(await state(), 'dismissed');
  assert.equal((await toggle({ dismissed: false })).status, 200);
  assert.equal(await state(), 'waiting');
  assert.equal((await toggle({ seq: 9 })).status, 409);
  for (const patch of [{ seq: '1' }, { seq: 0 }, { dismissed: 'true' }, { extra: 1 }]) assert.equal((await toggle(patch)).status, 400, JSON.stringify(patch));
  // 保存の直前にトークンが再発行されたら、変えない。
  const running = toggle();
  const writes = f.state.writes;
  while (f.state.writes === writes) await new Promise(resolve => setImmediate(resolve));
  f.state.token = 'c'.repeat(64);
  assert.equal((await running).status, 403);
  f.state.token = TOKEN;
  assert.equal(await state(), 'waiting');
});

test('会話: 宛先の候補が変わると版が変わり、「変化なし」にしない', async t => {
  const f = await asked(t);
  const route = `thread?id=${f.thread}`;
  const first = await f.json(route);
  assert.equal((await f.json(`${route}&from=1&rev=${first.rev}`)).unchanged, true);
  f.state.stopped.add('resident-sora');
  const next = await f.json(`${route}&from=1&rev=${first.rev}`);
  assert.equal(next.unchanged, undefined);
  assert.equal(next.agents[1].stopped, true);
});

test('会話: 常駐の定義を読む回数は、発言の数に比例しない', async t => {
  const f = await fixture(t);
  const one = await f.post(f.human, '1 件目');
  const many = await f.post(f.human, '1 件目');
  for (let i = 2; i <= 20; i += 1) await f.post(f.human, `${i} 件目`, many.thread);
  const reads = async thread => {
    f.state.definitionReads = 0;
    await f.json(`thread?id=${thread}`);
    return f.state.definitionReads;
  };
  assert.equal(await reads(many.thread), await reads(one.thread));
});

test('受信の上限: 本文を送り続けても、413 を届けてから接続を閉じる', async t => {
  const f = await asked(t);
  const url = new URL(`${f.base}post`);
  const request = http.request(url, { method: 'POST', headers: { cookie: registeredCookie(TOKEN) } });
  t.after(() => request.destroy());
  request.on('error', () => {});
  const answered = new Promise(resolve => request.on('response', resolve));
  const closed = new Promise(resolve => request.on('close', resolve));
  request.write(Buffer.alloc(40 * 1024, 'a')); // 終わりは送らない
  const response = await answered;
  assert.equal(response.statusCode, 413);
  response.resume();
  await closed;
  assert.equal(f.state.writes, 0);
});

test('受信の上限: 読み捨てる量と時間の上限で、接続を閉じる', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const exchange = () => {
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), { writableEnded: false, writeHead() {}, write() {}, end() { this.writableEnded = true; } });
    rejectTooLarge(req, res);
    return { req, res };
  };
  const bytes = exchange();
  bytes.req.emit('data', Buffer.alloc(1024 * 1024));
  assert.equal(bytes.res.writableEnded, false);
  bytes.req.emit('data', Buffer.alloc(1));
  assert.equal(bytes.res.writableEnded, true);
  const slow = exchange();
  t.mock.timers.tick(1999);
  assert.equal(slow.res.writableEnded, false);
  t.mock.timers.tick(1);
  assert.equal(slow.res.writableEnded, true);
});

test('宛先の確認の版: 会話の取得と確認で一致し、宛先の結果に関係する変化だけで変わる', async t => {
  const f = await asked(t);
  const current = async () => {
    const preview = await (await f.send('preview', { thread: f.thread, text: 'はい' })).json();
    const data = await f.json(`thread?id=${f.thread}`);
    assert.equal(data.previewRev, preview.previewRev);
    return data;
  };
  let last = await current();
  const step = async (label, change, changed) => {
    await change();
    const next = await current();
    assert[changed ? 'notEqual' : 'equal'](next.previewRev, last.previewRev, label);
    assert.notEqual(next.rev, last.rev, `${label}: 会話は更新されている`);
    last = next;
  };
  await step('返事を求めない発言', () => f.post(f.resident, '途中の報告', f.thread), false);
  await step('返事を求める発言', () => f.post(f.resident, 'もう一つ確認してください', f.thread, { awaitUserReply: true }), true);
  await step('返事をしない', () => f.send('dismiss', { thread: f.thread, seq: 1, dismissed: true }), true);
  await step('要返事に戻す', () => f.send('dismiss', { thread: f.thread, seq: 1, dismissed: false }), true);
  await step('常駐の停止', () => f.state.stopped.add('resident-minato'), true);
});
