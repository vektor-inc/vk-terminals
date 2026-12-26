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

function serviceWorker(windows) {
  const listeners = {}, shown = [], opened = [];
  const self = {
    addEventListener: (name, listener) => { listeners[name] = listener; },
    registration: { showNotification: async (title, options) => shown.push({ title, ...options }) },
    clients: { matchAll: async () => windows, openWindow: async url => opened.push(url) },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/sw.js'), 'utf8'), { self });
  const fire = async (name, event) => { let done; listeners[name]({ ...event, waitUntil: promise => { done = promise; } }); await done; };
  const push = async payload => { await fire('push', { data: { json: () => payload } }); return shown.at(-1); };
  const click = data => fire('notificationclick', { notification: { data, close() {} } });
  return { push, click, opened };
}

test('通知: ページが閉じていれば、検証した番号から同一オリジンの決まった URL を開く', async () => {
  const sw = serviceWorker([]);
  const notice = await sw.push({ title: 't', body: 'b', tag: 'room', room: { thread: ID, seq: 4, url: 'https://example.com/' } });
  assert.deepEqual({ ...notice.data.room }, { thread: ID, seq: 4 });
  await sw.click(notice.data);
  assert.deepEqual(sw.opened, [`/?room=${ID}&seq=4`]);
});

test('通知: ページが開いていれば、移動先を渡してフォーカスする。相談ルーム以外の通知は今までどおり', async () => {
  const messages = [];
  let focused = 0;
  const sw = serviceWorker([{ focus: async () => { focused += 1; }, postMessage: message => messages.push({ ...message }) }]);
  await sw.click({ room: { thread: ID, seq: 2 } });
  assert.deepEqual(messages, [{ type: 'vkt-open-room', thread: ID, seq: 2 }]);
  await sw.click(null);
  assert.equal(messages.length, 1);
  assert.equal(focused, 2);
  assert.deepEqual(sw.opened, []);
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
