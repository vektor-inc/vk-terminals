'use strict';
// スマホ画面の相談ルーム（issue #825）の計算と、通知を押したときの Service Worker の動き。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const State = require('../renderer/mobileRoomState');

const ID = '00000000-0000-4000-8000-000000000001';

test('移動先は、スレッドと発言の番号の形が正しいときだけ受け付ける', () => {
  assert.deepEqual(State.targetFromSearch(`?room=${ID}&seq=3`), { thread: ID, seq: 3 });
  assert.deepEqual(State.targetFromSearch('?room=list'), { list: true });
  for (const search of ['', `?room=${ID}`, `?room=${ID}&seq=0`, `?room=${ID}&seq=1e3`, `?room=${ID}&seq=1000000`, '?room=../x&seq=1', '?room=https://example.com&seq=1']) {
    assert.equal(State.targetFromSearch(search), null, search);
  }
});

test('新着は利用者以外の発言数で数え、基準の受け取り前は数えない。壊れた保存値は使わない', () => {
  const thread = { id: ID, otherCount: 5 };
  assert.equal(State.unreadOf(thread, null), 0);
  assert.equal(State.unreadOf(thread, {}), 5, '基準より後にできたスレッドは全件が新着');
  assert.equal(State.unreadOf(thread, { [ID]: 3 }), 2);
  assert.equal(State.unreadOf(thread, { [ID]: 9 }), 0);
  assert.equal(State.parseRead('{'), null);
  assert.equal(State.parseRead('[1]'), null);
  assert.equal(State.parseRead(null), null);
  assert.deepEqual(State.parseRead(`{"${ID}":2,"x":1}`), { [ID]: 2 });
});

test('一覧の時刻は、今日・昨日・それより前で書き分ける', () => {
  const now = new Date(2026, 11, 26, 14, 32).getTime();
  assert.equal(State.listTime(new Date(2026, 11, 26, 9, 5).getTime(), now), '09:05');
  assert.equal(State.listTime(new Date(2026, 11, 25, 18, 4).getTime(), now), '昨日 18:04');
  assert.equal(State.listTime(new Date(2026, 11, 22, 10, 15).getTime(), now), '12/22 10:15');
  assert.equal(State.listTime(new Date(2025, 11, 22, 10, 15).getTime(), now), '2025/12/22 10:15');
});

const PAGE_ORIGIN = 'https://host.example';

// ページ役。accepts が true のときだけ、移動先の受理を返す。
function pageClient(url, { accepts = false, navigable = true, ...extra } = {}) {
  const log = { messages: [], focused: 0, navigated: [] };
  const client = {
    url: PAGE_ORIGIN + url, ...extra,
    focus: async () => { log.focused += 1; return client; },
    postMessage: (message, ports) => {
      log.messages.push({ ...message });
      if (accepts && ports) ports[0].postMessage({ type: 'vkt-open-room-accepted' });
    },
    navigate: async target => { if (!navigable) throw new Error('not controlled'); log.navigated.push(target); return client; },
    log,
  };
  return client;
}

const REF = 'r'.repeat(32);
const NOTICE = { title: 'ミナトがあなたの返事を待っています', body: '題\n質問', tag: 'room-x-4', room: { thread: ID, seq: 4 } };
const respond = body => async () => ({ ok: true, json: async () => body });

// request は本体への問い合わせ役。上限時間の待ちは、すぐに切れるようにする。
function serviceWorker(windows, { request = respond(NOTICE), matchAll, openWindow } = {}) {
  const listeners = {}, shown = [], opened = [], requests = [];
  const self = {
    location: { origin: PAGE_ORIGIN },
    addEventListener: (name, listener) => { listeners[name] = listener; },
    registration: { showNotification: async (title, options) => shown.push({ title, ...options }) },
    clients: { matchAll: matchAll || (async () => windows), openWindow: openWindow || (async url => opened.push(url)) },
  };
  const fetch = (url, options) => { requests.push({ url, ...options }); return request(url, options); };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/sw.js'), 'utf8'),
    { self, URL, MessageChannel, AbortController, fetch, setTimeout: (callback, ms) => setTimeout(callback, ms === 4000 ? 20 : ms), clearTimeout });
  const fire = async (name, event) => { let done; listeners[name]({ ...event, waitUntil: promise => { done = promise; } }); await done; };
  const push = async payload => { await fire('push', { data: { json: () => payload } }); return shown.at(-1); };
  const click = data => fire('notificationclick', { notification: { data, close() {} } });
  return { push, click, opened, shown, requests };
}

const ROOM = { room: { thread: ID, seq: 2 } };
const ROOM_URL = `/?room=${ID}&seq=2`;

test('通知: 参照 ID で本体へ問い合わせ、返った内容を表示して、その移動先を開く', async () => {
  const sw = serviceWorker([]);
  const notice = await sw.push({ kind: 'room', ref: REF });
  const [request] = sw.requests;
  assert.deepEqual([request.url, request.credentials, request.cache], [`/api/resident-room/notification?ref=${REF}`, 'same-origin', 'no-store']);
  assert.deepEqual([notice.title, notice.body, notice.tag], [NOTICE.title, NOTICE.body, NOTICE.tag]);
  await sw.click(notice.data);
  assert.deepEqual(sw.opened, [`/?room=${ID}&seq=4`]);
});

test('通知: 内容を取れないときは固定の文を 1 つ表示し、押すと一覧を開く', async () => {
  const cases = [
    ['拒否', { request: async () => ({ ok: false, json: async () => NOTICE }) }],
    ['通信の失敗', { request: async () => { throw new Error('offline'); } }],
    ['時間切れ', { request: (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('abort')))) }],
    ['JSON でない', { request: async () => ({ ok: true, json: async () => { throw new SyntaxError('x'); } }) }],
    ['null', { request: respond(null) }],
    ['題が無い', { request: respond({ ...NOTICE, title: undefined }) }],
    ['題が空', { request: respond({ ...NOTICE, title: '' }) }],
    ['題が文字列にできない値', { request: respond({ ...NOTICE, title: { toString: null, valueOf: null } }) }],
    ['本文が数', { request: respond({ ...NOTICE, body: 1 }) }],
    ['本文が null', { request: respond({ ...NOTICE, body: null }) }],
    ['タグが無い', { request: respond({ ...NOTICE, tag: undefined }) }],
    ['移動先が無い', { request: respond({ ...NOTICE, room: null }) }],
    ['移動先のスレッドが違う形', { request: respond({ ...NOTICE, room: { thread: 'https://example.com', seq: 1 } }) }],
    ['移動先の番号が文字列', { request: respond({ ...NOTICE, room: { thread: ID, seq: '1' } }) }],
    ['移動先の番号が範囲外', { request: respond({ ...NOTICE, room: { thread: ID, seq: 0 } }) }],
  ];
  for (const [label, options] of cases) {
    const sw = serviceWorker([], options);
    const notice = await sw.push({ kind: 'room', ref: REF });
    assert.equal(sw.shown.length, 1, label);
    assert.deepEqual([notice.title, notice.body], ['相談ルームに新しい知らせがあります', 'パソコンとつないで、スマホ画面で読んでください'], label);
    await sw.click(notice.data);
    assert.deepEqual(sw.opened, ['/?room=list'], label);
  }
});

test('通知: 拒否された応答も、本文を読み切る', async () => {
  let reads = 0;
  const sw = serviceWorker([], { request: async () => ({ ok: false, text: async () => { reads += 1; return ''; } }) });
  await sw.push({ kind: 'room', ref: REF });
  assert.equal(reads, 1);
});

test('通知: 参照 ID の形が違えば、問い合わせずに固定の文を表示する', async () => {
  for (const ref of [undefined, null, 1, '', 'short', `${'r'.repeat(31)}/`, { toString: null, valueOf: null }]) {
    const sw = serviceWorker([]);
    await sw.push({ kind: 'room', ref });
    assert.deepEqual([sw.requests.length, sw.shown.length, sw.shown[0].title], [0, 1, '相談ルームに新しい知らせがあります']);
  }
});

test('通知: ペインの通知は問い合わせずにそのまま表示する', async () => {
  const sw = serviceWorker([]);
  const notice = await sw.push({ title: 't', body: 'b', tag: 'pane', room: { thread: ID, seq: 1 } });
  assert.deepEqual([notice.title, notice.body, notice.data, sw.requests.length], ['t', 'b', null, 0]);
});

test('通知: タグが room- で始まる通知は、受け取った題と本文を使わず固定の文にし、押すと一覧を開く', async () => {
  const { notifyRoomReplies, notifyRoomDelays } = require('../utils/residentRoomNotification');
  // 本体が作る通知（要返事・配達の遅れ）を、そのまま Push の中身として渡す。
  const item = { threadId: ID, seq: 4, name: 'ミナト', title: '題', text: '質問', targets: [{ name: 'ソラ', reason: 'busy' }] };
  const room = { claimNotifications: async () => [item], claimDelayNotifications: async () => [item] };
  const payloads = [];
  const options = { room, enabled: () => true, isVisible: () => false, announce() {},
    Notification: { isSupported: () => false }, push: async payload => payloads.push(payload) };
  await notifyRoomReplies(options);
  await notifyRoomDelays(options);
  assert.deepEqual(payloads.map(p => p.tag), [`room-${ID}-4`, `room-delay-${ID}-4`]);
  for (const payload of payloads) {
    const sw = serviceWorker([]);
    const notice = await sw.push(payload);
    assert.deepEqual([sw.shown.length, sw.requests.length, notice.title, notice.body], [1, 0, '相談ルームに新しい知らせがあります', 'パソコンとつないで、スマホ画面で読んでください']);
    await sw.click(notice.data);
    assert.deepEqual(sw.opened, ['/?room=list']);
  }
});

test('通知: ペインの通知のタグは、固定の文の対象にしない', async () => {
  const { buildNotificationPayload } = require('../utils/notificationTrigger');
  for (const event of [{ termId: '1', kind: 'waiting', paneLabel: 'room-a' }, { termId: 'room-1', kind: 'merge', paneLabel: 'b' }]) {
    const payload = buildNotificationPayload(event);
    const notice = await serviceWorker([]).push(payload);
    assert.deepEqual([notice.title, notice.body, notice.tag], [payload.title, payload.body, payload.tag]);
  }
});

test('通知: 前面に出せなかったときは、受理の後でも開き直した後でも新しく開く', async () => {
  const fail = async () => { throw new Error('not allowed'); };
  const accepted = pageClient('/', { accepts: true });
  accepted.focus = fail;
  // 移動先は focus() の結果を待たずに渡している。前面に出せなければ、開き直さずに新しく開く。
  const message = { type: 'vkt-open-room', thread: ID, seq: 2 };
  const first = serviceWorker([accepted]);
  await first.click(ROOM);
  assert.deepEqual([accepted.log.messages, accepted.log.navigated, first.opened], [[message], [], [ROOM_URL]]);
  const silent = pageClient('/');
  silent.focus = fail;
  const second = serviceWorker([silent]);
  await second.click(ROOM);
  assert.deepEqual([silent.log.messages, silent.log.navigated, second.opened], [[message], [], [ROOM_URL]]);
});

test('通知: 一覧への移動も、開いているページには移動先を渡す', async () => {
  const mobile = pageClient('/', { accepts: true });
  const sw = serviceWorker([mobile]);
  await sw.click({ roomList: true });
  assert.deepEqual(mobile.log.messages, [{ type: 'vkt-open-room', list: true }]);
  assert.deepEqual(sw.opened, []);
});

test('通知: スマホ画面のページだけに移動先を渡し、受理されたらフォーカスする', async () => {
  const api = pageClient('/api/states', { accepts: true, focused: true });
  const file = pageClient('/mobile.js', { accepts: true });
  const other = { ...pageClient('/', { accepts: true }), url: 'https://other.example/' };
  const mobile = pageClient('/index.html', { accepts: true });
  const sw = serviceWorker([api, file, other, mobile]);
  await sw.click(ROOM);
  assert.deepEqual(mobile.log.messages, [{ type: 'vkt-open-room', thread: ID, seq: 2 }]);
  assert.equal(mobile.log.focused, 1);
  assert.equal(api.log.messages.length + file.log.messages.length + other.log.messages.length, 0);
  assert.deepEqual([mobile.log.navigated, sw.opened], [[], []]);
});

test('通知: 表示中のページを先に選ぶ', async () => {
  const hidden = pageClient('/', { accepts: true, visibilityState: 'hidden' });
  const visible = pageClient('/', { accepts: true, visibilityState: 'visible' });
  await serviceWorker([hidden, visible]).click(ROOM);
  assert.deepEqual([hidden.log.focused, visible.log.focused], [0, 1]);
});

test('通知: 受理の返事が無ければ移動先の URL で開き直し、できなければ新しく開く', async () => {
  const silent = pageClient('/');
  const first = serviceWorker([silent]);
  await first.click(ROOM);
  assert.deepEqual([silent.log.navigated, silent.log.focused, first.opened], [[ROOM_URL], 1, []]);
  const uncontrolled = pageClient('/', { navigable: false });
  const second = serviceWorker([uncontrolled]);
  await second.click(ROOM);
  // 前面に出した後の openWindow() は、Chromium では拒否される。その場合も、ページは前面に出ている。
  assert.deepEqual([uncontrolled.log.focused, second.opened], [1, [ROOM_URL]]);
});

test('通知: 対応するページが無ければ、新しく開く', async () => {
  const api = pageClient('/api/health', { accepts: true });
  const sw = serviceWorker([api]);
  await sw.click(ROOM);
  assert.deepEqual([api.log.focused, api.log.messages.length, sw.opened], [0, 0, [ROOM_URL]]);
});

test('通知: 相談ルーム以外は今までどおり、先頭のページにフォーカスする', async () => {
  const api = pageClient('/api/states');
  const mobile = pageClient('/');
  const sw = serviceWorker([api, mobile]);
  await sw.click(null);
  assert.deepEqual([api.log.focused, mobile.log.focused, api.log.messages.length, sw.opened], [1, 0, 0, []]);
});

test('通知: 形の合わない移動先は使わず、トップを開く', async () => {
  for (const room of [{ thread: 'https://example.com', seq: 1 }, { thread: ID, seq: '1' }, { thread: ID, seq: 0 }, { thread: ID }, 'x', undefined]) {
    const sw = serviceWorker([]);
    await sw.click({ room, roomList: 'true' });
    assert.deepEqual(sw.opened, ['/'], JSON.stringify(room));
  }
});

// 応答の形の表。項目ごとに、受け付ける値と受け付けない値を並べる。どの項目も、欠けと「文字列に変換できない値」は受け付けない。
const REV = 'a'.repeat(40);
const HOSTILE = { toString: null, valueOf: null };
const COMMON_BAD = [undefined, HOSTILE];
const TEXT = { good: ['', 'a'], bad: [null, 1, true, [], ['a']] };
const FLAG = { good: [true, false], bad: [null, 0, 1, 'true'] };
const COUNT = { good: [0, 7], bad: [null, -1, 1.5, '1', NaN, Infinity, 2 ** 53] };
const DATE = { good: [1, 8.64e15], bad: [null, '1', NaN, Infinity, 8.64e15 + 1] };
const UUID = { good: [ID], bad: [null, 1, '', 'x', `${ID}x`, ID.toUpperCase().replace(/0/g, 'G'), [ID]] };
const TEXTS = { good: [[], ['a']], bad: [null, 'a', [1], [null], [HOSTILE], {}] };

const MESSAGE = { seq: 1, at: 1, kind: 'human', name: 'b', tone: 0, text: 'a', mentions: [], reply: null, replyName: null, limit: false,
  notes: [], waits: [], noReply: [], images: [] };
const THREAD = { id: ID, title: 't', paused: false, limitReached: false, messageCount: 1, otherCount: 0, replyCount: 0 };
const PAGE = { thread: THREAD, agents: [], rev: REV, previewRev: REV, messages: [MESSAGE] };
const WAIT = { text: 'a', automatic: false, highlight: false };
const IMAGE = { id: ID, name: 'a.png' };
const ROW = { id: ID, title: 't', updatedAt: 1, otherCount: 0, replyCount: 0, deliveryWaitCount: 0, noReplyCount: 0, paused: false, limitReached: false };
const LIST = { available: true, hasAgents: true, total: 1, replyTotal: 0, unreadable: 0, threads: [ROW] };
const UNAVAILABLE = { available: false, hasAgents: true, reason: 'unavailable' };

const inMessage = patch => ({ ...PAGE, messages: [{ ...MESSAGE, ...patch }] });
const page = data => State.isThreadPage(data, ID);
const FIELDS = [
  ['一覧の行', ROW, patch => State.isThreadList({ ...LIST, threads: [{ ...ROW, ...patch }] }), {
    id: UUID, title: TEXT, updatedAt: DATE, otherCount: COUNT, replyCount: COUNT, deliveryWaitCount: COUNT, noReplyCount: COUNT, paused: FLAG, limitReached: FLAG }],
  ['一覧', LIST, patch => State.isThreadList({ ...LIST, ...patch }), {
    available: { good: [true], bad: [false, null, 'true', 1] }, hasAgents: FLAG, total: COUNT, replyTotal: COUNT, unreadable: COUNT,
    threads: { good: [[], [ROW, ROW]], bad: [null, {}, [null], [[]], ['a']] } }],
  ['使えない一覧', UNAVAILABLE, patch => State.isThreadList({ ...UNAVAILABLE, ...patch }), {
    available: { good: [false], bad: [null, 0, 'false'] }, hasAgents: FLAG,
    reason: { good: ['unavailable', 'owned-elsewhere'], bad: [null, '', 'other', 1, ['unavailable']] } }],
  ['会話', PAGE, patch => page({ ...PAGE, ...patch }), {
    rev: { good: [REV, '0123456789'.repeat(4)], bad: [null, '', 'r', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), `${'a'.repeat(39)}&`, [REV]] },
    previewRev: { good: [REV, '0123456789'.repeat(4)], bad: [null, '', 'r', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), `${'a'.repeat(39)}&`, [REV]] },
    messages: { good: [[], [MESSAGE]], bad: [null, {}, [null], [[]], 'a'] },
    thread: { good: [THREAD], bad: [null, {}, [], 'a'] },
    agents: { good: [null, [], [{ name: 'a', stopped: true }]], bad: [{}, 'a', [null], [{}], [{ name: 'a' }]] } }],
  ['会話のスレッド', THREAD, patch => page({ ...PAGE, thread: { ...THREAD, ...patch } }), {
    id: { good: [ID], bad: [null, '', '00000000-0000-4000-8000-000000000002', [ID]] }, title: TEXT, paused: FLAG, limitReached: FLAG, messageCount: COUNT, otherCount: COUNT, replyCount: COUNT }],
  ['発言', MESSAGE, patch => page(inMessage(patch)), {
    seq: { good: [1, 1000], bad: [null, 0, -1, 1.5, '1', 1001] }, at: DATE,
    kind: { good: ['human', 'resident', 'system'], bad: [null, '', 'other', ['human']] }, name: TEXT,
    tone: { good: [0, 7], bad: [null, -1, 8, 1.5, '0'] }, text: TEXT, mentions: TEXTS,
    reply: { good: [null, 'waiting', 'answered', 'dismissed', 'paused', 'ended'], bad: [false, '', 'other', 0, ['waiting']] },
    replyName: { good: [null, 'ミナト'], bad: [false, 0, ['a']] },
    limit: FLAG, notes: TEXTS, noReply: TEXTS,
    waits: { good: [[], [WAIT]], bad: [null, {}, [null], ['a'], [{}]] },
    images: { good: [[], [IMAGE]], bad: [null, {}, [null], ['a'], [{}]] } }],
  ['配達待ち', WAIT, patch => page(inMessage({ waits: [{ ...WAIT, ...patch }] })), { text: TEXT, automatic: FLAG, highlight: FLAG }],
  ['添付画像', IMAGE, patch => page(inMessage({ images: [{ ...IMAGE, ...patch }] })), { id: UUID, name: TEXT }],
];

test('本体の応答は、項目ごとに決めた型と範囲だけを受け付ける（例外にしない）', () => {
  for (const [label, base, accepts, fields] of FIELDS) {
    assert.deepEqual(Object.keys(fields).sort(), Object.keys(base).sort(), `${label}: 表に無い項目`);
    assert.equal(accepts({}), true, `${label}: 基準の形`);
    for (const [name, { good, bad }] of Object.entries(fields)) {
      for (const value of good) assert.equal(accepts({ [name]: value }), true, `${label}.${name} を受け付ける: ${JSON.stringify(value)}`);
      [...bad, ...COMMON_BAD].forEach((value, index) => assert.equal(accepts({ [name]: value }), false, `${label}.${name} を拒否する（${index}）`));
    }
  }
  for (const data of [null, undefined, [], 'a', 1, {}]) assert.deepEqual([State.isThreadList(data), page(data)], [false, false]);
});

test('「変化なし」は、送った rev と同じ rev のときだけ受け付ける', () => {
  const cases = [
    ['rev が一致', { unchanged: true, rev: REV }, REV, 'unchanged'],
    ['rev を送っていない', { unchanged: true, rev: REV }, '', 'invalid'],
    ['rev が違う', { unchanged: true, rev: 'b'.repeat(40) }, REV, 'invalid'],
    ['rev が無い', { unchanged: true }, REV, 'invalid'],
    ['文字列の true', { unchanged: 'true', rev: REV }, REV, 'invalid'],
    ['数の 1', { unchanged: 1, rev: REV }, REV, 'invalid'],
    ['false で本体が無い', { unchanged: false, rev: REV }, REV, 'invalid'],
    ['空', {}, REV, 'invalid'],
    ['null', null, REV, 'invalid'],
    ['本体', PAGE, '', 'page'],
    ['差分取得に本体', PAGE, 'b'.repeat(40), 'page'],
  ];
  for (const [label, data, sent, expected] of cases) assert.equal(State.judgeThreadResponse(data, ID, sent), expected, label);
});

test('画面が受け付ける上限は、本体の上限と色の数に合わせる', () => {
  assert.equal(require('../utils/residentRoomCore').MAX_MESSAGES, 1000);
  const model = require('../renderer/residentRoomModel');
  const tones = new Set(Array.from({ length: 200 }, (_, i) => model.avatar({ id: `id-${i}` }).tone));
  assert.deepEqual([Math.min(...tones), Math.max(...tones)], [0, 7]);
});

test('過去の分は持っていない発言だけを足し、末尾の判定は 48px まで', () => {
  const messages = new Map([[2, 'new']]);
  State.mergeOlder(messages, [{ seq: 1 }, { seq: 2 }]);
  assert.deepEqual([...messages.entries()], [[2, 'new'], [1, { seq: 1 }]]);
  const box = scrollTop => ({ scrollHeight: 1000, clientHeight: 500, scrollTop });
  assert.deepEqual([451, 452, 500].map(top => State.atBottom(box(top))), [false, true, true]);
  assert.equal(State.atBottom({ scrollHeight: 300, clientHeight: 500, scrollTop: 0 }), true);
});

// ─── 通知を続けて押した場合 ──────────────────────────────────────────────────
const SECOND = { room: { thread: ID, seq: 3 } };
const SECOND_URL = `/?room=${ID}&seq=3`;
const turn = () => new Promise(resolve => setTimeout(resolve, 5));
// 呼ばれるたびに控え、テストが解決する非同期の処理。
function controlled() {
  const calls = [];
  const run = (...args) => new Promise((resolve, reject) => calls.push({ args, resolve, reject }));
  return { calls, run };
}

test('通知の順番: 先の通知が返事を待つ間に次を押したら、先の通知は開き直しも前面への表示もしない', async () => {
  const mobile = pageClient('/');
  // 先の通知（seq 2）には返事をせず、後の通知（seq 3）だけを受理する。
  mobile.postMessage = (message, ports) => {
    mobile.log.messages.push({ ...message });
    if (message.seq === 3) ports[0].postMessage({ type: 'vkt-open-room-accepted' });
  };
  const sw = serviceWorker([mobile]);
  const first = sw.click(ROOM);
  await turn();
  await Promise.all([first, sw.click(SECOND)]);
  assert.deepEqual(mobile.log.messages.map(m => m.seq), [2, 3]);
  // どちらの通知も、前面に出すところまでは進む。
  assert.deepEqual([mobile.log.navigated, mobile.log.focused, sw.opened], [[], 2, []]);
});

test('通知の順番: ページの一覧の取得が逆の順に終わっても、最後に押した通知だけを渡す', async () => {
  const mobile = pageClient('/', { accepts: true });
  const list = controlled();
  const sw = serviceWorker([], { matchAll: list.run });
  const first = sw.click(ROOM);
  await turn();
  const second = sw.click(SECOND);
  await turn();
  list.calls[1].resolve([mobile]);
  await second;
  list.calls[0].resolve([mobile]);
  await first;
  assert.deepEqual(mobile.log.messages.map(m => m.seq), [3]);
  assert.equal(mobile.log.focused, 1);
});

test('通知の順番: 先の通知の focus() や navigate() が後から失敗しても、古い移動先を開かない', async () => {
  for (const method of ['focus', 'navigate']) {
    const mobile = pageClient('/');
    const call = controlled();
    const real = mobile[method];
    mobile[method] = () => call.run();
    const sw = serviceWorker([mobile]);
    const first = sw.click(ROOM);
    while (!call.calls.length) await new Promise(resolve => setTimeout(resolve, 20));
    mobile[method] = real;
    mobile.postMessage = (message, ports) => ports[0].postMessage({ type: 'vkt-open-room-accepted' });
    const second = sw.click(SECOND);
    call.calls[0].reject(new Error('failed'));
    await Promise.all([first, second]);
    assert.deepEqual(sw.opened, [], method);
  }
});

test('通知の順番: 相談ルームとペインを続けて押したら、後から押した方だけが前面に出す', async () => {
  for (const [label, clicks, types] of [['相談ルーム → ペイン', [ROOM, null], ['vkt-cancel-room']], ['ペイン → 相談ルーム', [null, ROOM], ['vkt-open-room']]]) {
    const mobile = pageClient('/', { accepts: true });
    const sw = serviceWorker([mobile]);
    await Promise.all(clicks.map(sw.click));
    assert.deepEqual([mobile.log.focused, mobile.log.messages.map(m => m.type), sw.opened], [1, types, []], label);
  }
});

test('通知の順番: ペインの通知の取り消しは、スマホ画面のページだけに送る', async () => {
  const api = pageClient('/api/states');
  const mobile = pageClient('/');
  await serviceWorker([api, mobile]).click(null);
  assert.deepEqual([api.log.messages, mobile.log.messages], [[], [{ type: 'vkt-cancel-room' }]]);
});

// ─── 開いている画面が無いときに、通知を続けて押す ───────────────────────────
function openingWorker() {
  const open = controlled();
  const windows = [];
  const sw = serviceWorker(windows, { openWindow: open.run });
  return { ...sw, open, windows, urls: () => open.calls.map(call => call.args[0]) };
}

for (const [label, clicks, messages] of [
  ['相談ルーム → 相談ルーム', [ROOM, SECOND], [{ type: 'vkt-open-room', thread: ID, seq: 3 }]],
  ['相談ルーム → 一覧', [ROOM, { roomList: true }], [{ type: 'vkt-open-room', list: true }]],
  ['ペイン → 相談ルーム', [null, SECOND], [{ type: 'vkt-open-room', thread: ID, seq: 3 }]],
  ['ペイン → ペイン', [null, null], [{ type: 'vkt-cancel-room' }]],
  ['相談ルーム → ペイン → 相談ルーム', [ROOM, null, SECOND], [{ type: 'vkt-open-room', thread: ID, seq: 3 }]],
]) {
  test(`開いている途中の画面: ${label}の順に押しても 1 枚だけ開き、開き終えた画面へ最後の通知を渡す`, async () => {
    const sw = openingWorker();
    const page = pageClient('/', { accepts: true });
    const done = [];
    for (const data of clicks) { done.push(sw.click(data)); await turn(); }
    assert.equal(sw.open.calls.length, 1);
    assert.deepEqual(page.log.messages, [], '開き終える前は渡さない');
    sw.open.calls[0].resolve(page);
    await Promise.all(done);
    assert.deepEqual([page.log.messages, page.log.navigated, sw.open.calls.length], [messages, [], 1]);
  });
}

test('開いている途中の画面: 相談ルーム → ペインの順に押すと、開き終えた画面を「/」へ開き直す', async () => {
  const sw = openingWorker();
  const page = pageClient('/', { accepts: true });
  const first = sw.click(ROOM);
  await turn();
  const second = sw.click(null);
  await turn();
  assert.deepEqual([sw.open.calls.length, page.log.navigated], [1, []]);
  sw.open.calls[0].resolve(page);
  await Promise.all([first, second]);
  assert.deepEqual([page.log.messages, page.log.navigated, sw.open.calls.length], [[], ['/'], 1]);
});

for (const [label, navigable] of [['開き直せる', true], ['開き直しに失敗する', false]]) {
  test(`開いている途中の画面: ページが一覧にあれば、ペインの通知は待たずに前面へ出す（${label}）`, async () => {
    const sw = openingWorker();
    sw.click(ROOM);
    await turn();
    const page = pageClient('/', { navigable });
    sw.windows.push(page);
    const done = sw.click(null);
    await turn();
    assert.deepEqual([page.log.focused, page.log.navigated], [1, []]);
    sw.open.calls[0].resolve(page);
    await done;
    assert.deepEqual([page.log.navigated, sw.open.calls.length], [navigable ? ['/'] : [], 1]);
  });
}

test('開いている途中の画面: 相談ルームを開けなかったときは、ペインの通知が「/」を開く', async () => {
  const sw = openingWorker();
  const first = sw.click(ROOM);
  await turn();
  const second = sw.click(null);
  await turn();
  sw.open.calls[0].reject(new Error('not allowed'));
  await turn();
  assert.deepEqual(sw.urls(), [ROOM_URL, '/']);
  sw.open.calls[1].resolve(null);
  await Promise.all([first, second]);
});

test('開いている途中の画面: 返事をしなければ、最後に押した移動先の URL で開き直す', async () => {
  const sw = openingWorker();
  const page = pageClient('/');
  const first = sw.click(ROOM);
  await turn();
  const second = sw.click(SECOND);
  await turn();
  assert.equal(sw.open.calls.length, 1);
  sw.open.calls[0].resolve(page);
  await Promise.all([first, second]);
  assert.deepEqual([page.log.navigated, sw.urls()], [[SECOND_URL], [ROOM_URL]]);
});

for (const [label, settleFirst] of [['開けた画面が分からない', call => call.resolve(null)], ['開けなかった', call => call.reject(new Error('not allowed'))]]) {
  test(`開いている途中の画面: ${label}ときは、最後に押した移動先で開く`, async () => {
    const sw = openingWorker();
    const first = sw.click(ROOM);
    await turn();
    const second = sw.click(SECOND);
    await turn();
    settleFirst(sw.open.calls[0]);
    await turn();
    assert.deepEqual(sw.urls(), [ROOM_URL, SECOND_URL]);
    sw.open.calls[1].resolve(null);
    await Promise.all([first, second]);
  });
}

test('開いている途中の画面: 開き終えた後の通知は、また新しく開く', async () => {
  const sw = openingWorker();
  const first = sw.click(ROOM);
  await turn();
  sw.open.calls[0].resolve(null);
  await first;
  const second = sw.click(SECOND);
  await turn();
  assert.deepEqual(sw.urls(), [ROOM_URL, SECOND_URL]);
  sw.open.calls[1].resolve(null);
  await second;
});

test('開いている途中の画面: ページが見つかれば、開き終えるのを待たずに前面へ出す', async () => {
  const sw = openingWorker();
  sw.click(ROOM);
  await turn();
  const page = pageClient('/', { accepts: true });
  sw.windows.push(page);
  await sw.click(SECOND);
  assert.deepEqual([page.log.focused, page.log.messages.map(m => m.seq), sw.open.calls.length], [1, [3], 1]);
  sw.open.calls[0].resolve(page);
});

// ─── 返事の送信（issue #826） ────────────────────────────────────────────────
const webcrypto = require('node:crypto').webcrypto;

test('送信の識別番号は UUID で、同じ文なら同じ番号、文を変えたら新しい番号にする', () => {
  const first = State.sendAttempt(null, '本文', webcrypto);
  assert.match(first.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(State.sendAttempt(first, '本文', webcrypto).id, first.id);
  assert.notEqual(State.sendAttempt(first, '本文。', webcrypto).id, first.id);
  assert.notEqual(State.sendAttempt(null, '本文', webcrypto).id, first.id);
});

test('送信の結果は、本体が断ったと分かるものだけを失敗にし、ほかは届いたか分からないとする', () => {
  const cases = [
    [{ data: { ok: true, seq: 2 } }, 'sent'],
    [{ problem: 'failed', status: 409, code: 'thread-paused' }, 'failed'],
    [{ problem: 'deleted' }, 'unknown'],
    [{ problem: 'failed', status: 400, code: 'invalid-request' }, 'failed'],
    [{ problem: 'failed', status: 413, code: 'payload too large' }, 'too-large'],
    [{ problem: 'failed', status: 409, code: 'message-too-large' }, 'too-large'],
    [{ problem: 'failed', status: 409, code: 'message-invalid' }, 'invalid'],
    [{ problem: 'failed', status: 500, code: 'write-failed' }, 'unknown'],
    [{ problem: 'offline' }, 'unknown'],
    [{ problem: 'failed' }, 'unknown'],
    [{ data: {} }, 'unknown'],
  ];
  for (const [result, expected] of cases) assert.equal(State.sendOutcome(result), expected, JSON.stringify(result));
});

test('届く相手の案内は、聞かずに決まるものと、本体に聞くものを分ける', () => {
  assert.equal(State.localHint('', 0, 2), '届けたい相手を選んでください。');
  assert.equal(State.localHint('', 0, 0), '届けたい相手に @名前 を付けてください。');
  assert.equal(State.localHint('宛先なし', 0, 2), 'この発言には @名前 がないため、誰にも届きません。');
  assert.equal(State.localHint('@ミナト はい', 0, 2), null);
  assert.equal(State.localHint('', 1, 2), null);
  assert.equal(State.previewHint(undefined), '宛先を確認できません。');
  assert.equal(State.previewHint({ recipients: [], count: 0 }), 'この発言は誰にも届きません。名前や停止状態を確認してください。');
  assert.equal(State.previewHint({ recipients: ['ミナト', 'ソラ'], count: 1 }), 'ミナト と ソラ に届きます。1 件が返事済みになります。');
});

test('返事の送信: 上限と削除は、ほかの失敗と分ける', () => {
  assert.equal(State.sendOutcome({ status: 409, code: 'thread-full' }), 'full');
  assert.equal(State.sendOutcome({ status: 404, code: 'thread-not-found' }), 'deleted');
  assert.equal(State.sendOutcome({ status: 403, code: 'forbidden-origin' }), 'failed');
  assert.equal(State.sendOutcome({ status: 413 }), 'too-large');
});

test('長すぎる文は、4,000 文字か UTF-8 の 8,192 バイトを超える文', () => {
  for (const [text, expected] of [
    ['a'.repeat(4000), false], ['a'.repeat(4001), true],
    ['あ'.repeat(2730), false], ['あ'.repeat(2731), true],
    ['é'.repeat(4000), false], [`${'é'.repeat(3999)}あああ`, true],
    ['\u{20000}'.repeat(2048), false], ['\u{20000}'.repeat(2049), true],
  ]) assert.equal(State.tooLong(text), expected, `${text.slice(0, 2)} × ${text.length}`);
});

test('入力欄を出せない理由', () => {
  const on = { name: 'ミナト', stopped: false }, off = { name: 'ソラ', stopped: true };
  for (const [thread, agents, expected] of [
    [{}, [on, off], null],
    [{}, null, null],
    [{}, [], 'no-agents'],
    [{}, [off], 'all-stopped'],
    [{ limitReached: true, replyCount: 0 }, [on], 'limit'],
    [{ limitReached: true, replyCount: 1 }, [on], null],
    [{ paused: true, limitReached: true, replyCount: 0 }, [off], 'paused'],
  ]) assert.equal(State.blockedReason({ paused: false, limitReached: false, replyCount: 0, ...thread }, agents), expected, JSON.stringify([thread, agents]));
});

test('停止を確かめていない常駐があるときは、すべて停止中と言い切らない', () => {
  const thread = { paused: false, limitReached: false, replyCount: 0 };
  assert.equal(State.blockedReason(thread, [{ stopped: true }, { stopped: true, stopUnconfirmed: true }]), 'all-stop-unconfirmed');
  assert.equal(State.blockedReason(thread, [{ stopped: true }]), 'all-stopped');
});
