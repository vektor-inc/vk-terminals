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

test('形の合わない応答や、別のスレッドの応答は使わない', () => {
  const message = { seq: 1, at: 1, text: 'a', name: 'b', kind: 'human', mentions: [], notes: [], noReply: [], waits: [], images: [] };
  const page = { thread: { id: ID, title: 't', otherCount: 0, messageCount: 1 }, rev: 'r', messages: [message] };
  assert.equal(State.isThreadPage(page, ID), true);
  assert.equal(State.isThreadPage(page, '00000000-0000-4000-8000-000000000002'), false);
  assert.equal(State.isThreadPage({ ...page, messages: [{ ...message, text: null }] }, ID), false);
  assert.equal(State.isThreadPage({}, ID), false);
  assert.equal(State.isThreadList({ available: true, hasAgents: true, total: 0, replyTotal: 0, unreadable: 0, threads: [] }), true);
  for (const bad of [null, {}, { available: true, hasAgents: true }, { available: true, hasAgents: true, total: 1, replyTotal: 0, unreadable: 0, threads: [{}] }]) {
    assert.equal(State.isThreadList(bad), false);
  }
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
      if (accepts) ports[0].postMessage({ type: 'vkt-open-room-accepted' });
    },
    navigate: async target => { if (!navigable) throw new Error('not controlled'); log.navigated.push(target); return client; },
    log,
  };
  return client;
}

function serviceWorker(windows) {
  const listeners = {}, shown = [], opened = [];
  const self = {
    location: { origin: PAGE_ORIGIN },
    addEventListener: (name, listener) => { listeners[name] = listener; },
    registration: { showNotification: async (title, options) => shown.push({ title, ...options }) },
    clients: { matchAll: async () => windows, openWindow: async url => opened.push(url) },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/sw.js'), 'utf8'), { self, URL, MessageChannel, setTimeout, clearTimeout });
  const fire = async (name, event) => { let done; listeners[name]({ ...event, waitUntil: promise => { done = promise; } }); await done; };
  const push = async payload => { await fire('push', { data: { json: () => payload } }); return shown.at(-1); };
  const click = data => fire('notificationclick', { notification: { data, close() {} } });
  return { push, click, opened };
}

const ROOM = { room: { thread: ID, seq: 2 } };
const ROOM_URL = `/?room=${ID}&seq=2`;

test('通知: ページが閉じていれば、検証した番号から同一オリジンの決まった URL を開く', async () => {
  const sw = serviceWorker([]);
  const notice = await sw.push({ title: 't', body: 'b', tag: 'room', room: { thread: ID, seq: 4, url: 'https://example.com/' } });
  assert.deepEqual({ ...notice.data.room }, { thread: ID, seq: 4 });
  await sw.click(notice.data);
  assert.deepEqual(sw.opened, [`/?room=${ID}&seq=4`]);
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
  assert.deepEqual([uncontrolled.log.focused, second.opened], [0, [ROOM_URL]]);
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
    const notice = await sw.push({ title: 't', room });
    assert.equal(notice.data, null, JSON.stringify(room));
    await sw.click({ room });
    assert.deepEqual(sw.opened, ['/']);
  }
});

// 会話の応答の形ごとの扱い。sent は、差分取得で送った rev（送っていなければ空）。
const MESSAGE = { seq: 1, at: 1, text: 'a', name: 'b', kind: 'human', mentions: [], notes: [], noReply: [], waits: [], images: [] };
const PAGE = { thread: { id: ID, title: 't', otherCount: 0, messageCount: 1 }, rev: 'r', messages: [MESSAGE] };
const withAt = at => ({ ...PAGE, messages: [{ ...MESSAGE, at }] });

test('会話の応答は、受け付ける形だけを受け付ける', () => {
  const cases = [
    ['変化なし・rev が一致', { unchanged: true, rev: 'r' }, 'r', 'unchanged'],
    ['変化なし・rev を送っていない', { unchanged: true, rev: 'r' }, '', 'invalid'],
    ['変化なし・rev が違う', { unchanged: true, rev: 'x' }, 'r', 'invalid'],
    ['変化なし・rev が無い', { unchanged: true }, 'r', 'invalid'],
    ['変化なしが文字列', { unchanged: 'true', rev: 'r' }, 'r', 'invalid'],
    ['変化なしが数', { unchanged: 1, rev: 'r' }, 'r', 'invalid'],
    ['変化なしが false で本体が無い', { unchanged: false, rev: 'r' }, 'r', 'invalid'],
    ['空', {}, 'r', 'invalid'],
    ['null', null, 'r', 'invalid'],
    ['本体', PAGE, '', 'page'],
    ['差分取得に本体', PAGE, 'x', 'page'],
    ['日時の上限', withAt(8.64e15), '', 'page'],
    ['日時にできない数', withAt(8.64e15 + 1), '', 'invalid'],
    ['日時が非数', withAt(NaN), '', 'invalid'],
    ['日時が文字列', withAt('1'), '', 'invalid'],
    ['日時が null', withAt(null), '', 'invalid'],
  ];
  for (const [label, data, sent, expected] of cases) assert.equal(State.judgeThreadResponse(data, ID, sent), expected, label);
});

test('一覧の日時も、日時にできる数だけを受け付ける', () => {
  const row = { id: ID, title: 't', updatedAt: 1e20, otherCount: 0, replyCount: 0, deliveryWaitCount: 0, noReplyCount: 0 };
  const list = { available: true, hasAgents: true, total: 1, replyTotal: 0, unreadable: 0, threads: [row] };
  assert.equal(State.isThreadList(list), false);
  assert.equal(State.isThreadList({ ...list, threads: [{ ...row, updatedAt: 1 }] }), true);
});

test('過去の分は持っていない発言だけを足し、末尾の判定は 48px まで', () => {
  const messages = new Map([[2, 'new']]);
  State.mergeOlder(messages, [{ seq: 1 }, { seq: 2 }]);
  assert.deepEqual([...messages.entries()], [[2, 'new'], [1, { seq: 1 }]]);
  const box = scrollTop => ({ scrollHeight: 1000, clientHeight: 500, scrollTop });
  assert.deepEqual([451, 452, 500].map(top => State.atBottom(box(top))), [false, true, true]);
  assert.equal(State.atBottom({ scrollHeight: 300, clientHeight: 500, scrollTop: 0 }), true);
});
