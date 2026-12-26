'use strict';
// スマホ画面の相談ルームの HTTP の入口（issue #825）。認証・返す項目・ページ送り・添付画像の照合を、実際の相談ルームと HTTP サーバーで確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRoomHttp } = require('../utils/residentRoomHttp');
const { createResidentRoom } = require('../utils/residentRoom');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createRoomAttachments } = require('../utils/residentRoomAttachments');
const { inspectImage } = require('../utils/residentRoomImageHeader');
const auth = require('../utils/apiAuth');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR4nO3PsQkAAAzDsPz/dHpFliLwbFCaTBvvu94DAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPAAcuOzw4j9XSHcAAAAASUVORK5CYII=', 'base64');
const AGENTS = [{ id: 'resident-minato', name: 'ミナト' }, { id: 'resident-sora', name: 'ソラ' }];
const TOKEN = 'a'.repeat(64);
const registeredCookie = token => `${auth.AUTH_COOKIE_NAME}=${auth.deriveCookieToken(token)}`;

async function fixture(t, { files } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-room-http-'));
  const state = { token: TOKEN, agents: AGENTS, warnings: [], reads: 0 };
  const roomFiles = files || createRoomFiles(directory);
  const attachments = createRoomAttachments(directory, { decode: async bytes => ({ ...inspectImage(bytes), thumbnail: PNG.toString('base64') }) });
  const room = createResidentRoom({
    files: roomFiles, attachments, autoPump: false, warn: () => {},
    listDefinitions: () => ({ agents: state.agents }), isStopped: () => false,
    canDeliver: async () => ({ ok: false, reason: 'busy' }), deliver: async () => ({ status: 'delivered' }), maxRounds: () => 10,
  });
  const counted = { list: (...args) => { state.reads += 1; return room.list(...args); },
    readWindow: async (...args) => { state.reads += 1; const result = await room.readWindow(...args); state.afterRead?.(); return result; },
    attachmentImage: async (...args) => { state.reads += 1; const result = await room.attachmentImage(...args); state.afterRead?.(); return result; } };
  const handle = createRoomHttp({ room: counted, listDefinitions: () => ({ agents: state.agents }), getToken: () => state.token, warn: (...args) => state.warnings.push(args) });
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
  return { directory, state, room, get, json, post, resident: { kind: 'resident', id: 'resident-minato', name: 'ミナト' }, human: { kind: 'human' } };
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
  assert.deepEqual(Object.keys(data.thread).sort(), ['id', 'limitReached', 'messageCount', 'otherCount', 'paused', 'title']);
  for (const message of data.messages) {
    assert.deepEqual(Object.keys(message).sort(), ['at', 'images', 'kind', 'limit', 'mentions', 'name', 'noReply', 'notes', 'reply', 'seq', 'text', 'tone', 'waits']);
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
  const handle = createRoomHttp({ room: { readWindow: async () => ({ ok: true, thread, messageCount: 1, otherCount: 0 }) }, listDefinitions: () => null, getToken: () => TOKEN });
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
