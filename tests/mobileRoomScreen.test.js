'use strict';
// スマホ画面の相談ルーム（issue #825）の画面の状態の移り方。mobileRoom.js を jsdom 上で実際に動かす。
// 大きさを持つ表示とスクロールは jsdom に無いため、高さは値を差し込む。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const { STATIC_FILES, resolveStaticFilePath } = require('../utils/staticRoutes');

const ROOT = path.join(__dirname, '..');
const ID = '00000000-0000-4000-8000-000000000001';
const IMAGE = '00000000-0000-4000-8000-000000000002';
const SCRIPTS = ['residentRoomDelay.js', 'residentRoomModel.js', 'mobileRoomState.js', 'mobileRoom.js']
  .map(name => fs.readFileSync(resolveStaticFilePath(ROOT, STATIC_FILES[`/${name}`]), 'utf8'));

// 本体の rev は sha1 の 16 進 40 文字。
const rev = letter => letter.repeat(40);
const message = (seq, text = `発言 ${seq}`, extra = {}) => ({ seq, at: 1_000_000 + seq, kind: 'resident', name: 'ミナト', tone: 0, text,
  mentions: [], reply: null, limit: false, notes: [], waits: [], noReply: [], images: [], ...extra });
const page = (messages, { rev: revision = rev('a'), otherCount = messages.at(-1).seq, title = '相談の題' } = {}) => ({
  thread: { id: ID, title, paused: false, limitReached: false, messageCount: otherCount, otherCount }, messages, rev: revision });
const threadList = otherCount => ({ available: true, hasAgents: true, total: 1, replyTotal: 0, unreadable: 0,
  threads: [{ id: ID, title: '相談の題', updatedAt: 1_000_000, otherCount, replyCount: 0, deliveryWaitCount: 0, noReplyCount: 0, paused: false, limitReached: false }] });

// 条件を満たすまで、非同期の処理（fetch の応答・履歴の移動）を進める。
async function until(check, label) {
  // 回数ではなく時間で打ち切る（並列実行で処理が遅れても、待ち切れるようにする）。
  for (const limit = Date.now() + 10000; Date.now() < limit;) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail(`条件を満たさない: ${label}`);
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

// app には、実際の mobile.html の骨組みと、相談ルームより前に読む mobile.js 側のスクリプトを使う。
const APP_HTML = fs.readFileSync(path.join(ROOT, 'renderer', 'mobile.html'), 'utf8');
const APP_SCRIPTS = Array.from(APP_HTML.matchAll(/<script src="\/([^"]+)"><\/script>/g), match => match[1]);
const BEFORE_ROOM = APP_SCRIPTS.slice(0, APP_SCRIPTS.indexOf('mobile.js') + 1)
  .map(name => fs.readFileSync(resolveStaticFilePath(ROOT, STATIC_FILES[`/${name}`]), 'utf8'));

function screen(t, { height = 500, content = 500, closeWatcher = false, search = '', app = false, expired = false, list, thread } = {}) {
  const dom = new JSDOM(app ? APP_HTML.replace(/<script[\s\S]*?<\/script>/g, '') : '<!DOCTYPE html><div id="list"></div><button id="room-card" hidden></button><div id="room-view" hidden></div>',
    { url: `http://localhost/${search}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  t.after(() => window.close());
  const size = { height, content, top: 0 };
  Object.defineProperties(window.HTMLElement.prototype, {
    clientHeight: { configurable: true, get: () => size.height },
    scrollHeight: { configurable: true, get: () => size.content },
    scrollTop: { configurable: true, get: () => size.top, set: value => { size.top = Math.max(0, Math.min(value, size.content - size.height)); } },
  });
  window.Element.prototype.scrollIntoView = () => {};
  // list・thread は、最初の取得から返したい応答があるときに渡す。
  const server = { list: list || (() => [200, threadList(2)]), thread: thread || (() => [200, page([message(1), message(2)])]) };
  const requests = [];
  const pane = { status: expired ? 401 : 200 };
  window.fetch = async url => {
    requests.push(String(url));
    if (!String(url).includes('/api/resident-room/')) return { status: pane.status, ok: pane.status < 300, json: async () => ({}) };
    const [status, body] = await (url.includes('/threads') ? server.list(url) : server.thread(url));
    return { status, ok: status < 300, json: async () => JSON.parse(JSON.stringify(body)) };
  };
  let next = null;
  // 定期更新の予約だけを控え、それ以外（履歴の移動に jsdom が使うものを含む）はそのまま動かす。
  const realTimeout = window.setTimeout.bind(window);
  window.setTimeout = (callback, ms) => {
    if (ms === 2000 || ms === 30000) { next = callback; api.delay = ms; return 0; }
    // popstate が来ないときの処理は、テストが giveUp で呼ぶ（並列実行の遅れで勝手に走らないようにする）。
    if (ms === 1000) { api.giveUp = callback; return 0; }
    return ms === 10000 ? 0 : realTimeout(callback, ms);
  };
  const worker = new window.EventTarget();
  Object.defineProperty(window.navigator, 'serviceWorker', { configurable: true, value: worker });
  window.localStorage.setItem('vkt.mobileRoom.read', '{}');
  // jsdom に無い CloseWatcher の代わり。破棄も close もされていないものを watchers に持つ。
  const watchers = new Set();
  if (closeWatcher) window.CloseWatcher = class {
    constructor() { watchers.add(this); }
    destroy() { watchers.delete(this); }
  };
  const startRoom = () => SCRIPTS.forEach(source => window.eval(source));
  // mobile.js は "use strict" で、eval では authExpired や poll がグローバルにならないため、ページと同じ通常のスクリプトとして実行する。
  if (app) BEFORE_ROOM.forEach(source => new vm.Script(source).runInContext(dom.getInternalVMContext()));
  // 認証切れを先に確定させる場合は、呼び出し側が startRoom を呼ぶ。
  if (!expired) startRoom();

  const $ = selector => document.querySelector(selector);
  const view = () => window.history.state?.vktRoom?.view ?? null;
  const api = {
    window, document, size, server, worker, $, view, watchers, requests, pane, startRoom,
    // 端末の「戻る」（close request）。受け取る CloseWatcher があれば閉じ、無ければ false。
    closeRequest: () => {
      const watcher = [...watchers].at(-1);
      if (!watcher) return false;
      watchers.delete(watcher);
      watcher.onclose();
      return true;
    },
    notify: data => worker.dispatchEvent(new window.MessageEvent('message', { data: { type: 'vkt-open-room', ...data } })),
    escape: () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    text: () => $('#room-view').textContent + $('#room-card').textContent,
    read: () => JSON.parse(window.localStorage.getItem('vkt.mobileRoom.read'))[ID] || 0,
    bubbles: () => Array.from(document.querySelectorAll('.mroom-bubble'), node => node.textContent),
    // 次の定期更新を 1 回だけ走らせる。
    async tick() { await settle(); const run = next; next = null; assert.ok(run, '定期更新が予約されていない'); await run(); await settle(); },
    scrollTo(top) { size.top = top; $('.mroom-scroll').dispatchEvent(new window.Event('scroll')); },
    async openThread() {
      await until(() => !$('#room-card').hidden, 'カード');
      $('#room-card').click();
      await until(() => $('.mroom-thread'), '一覧');
      $('.mroom-thread').click();
      await settle();
    },
  };
  return api;
}

const withImage = () => page([message(1, '秘密の本文', { images: [{ id: IMAGE, name: 'screen.png' }] })]);

for (const [route, forbid] of [
  ['一覧', ui => { ui.server.list = () => [403, {}]; return () => ui.tick(); }],
  ['会話', ui => { ui.server.thread = () => [403, {}]; return () => ui.tick(); }],
  ['過去の発言', ui => { ui.server.thread = () => [403, {}]; return async () => { ui.$('.mroom-older').click(); await settle(); }; }],
]) {
  test(`${route}の取得が 403 になったら、拡大画像・本文・一覧を消して登録の案内を出す`, async t => {
    const ui = screen(t);
    ui.server.thread = () => [200, page([message(31, '秘密の本文', { images: [{ id: IMAGE, name: 'screen.png' }] })])];
    await ui.openThread();
    const run = forbid(ui);
    // 過去の発言の読み込みは、画像を開く前に始める（拡大中はボタンを押せない）。
    if (route !== '過去の発言') { ui.$('.mroom-image').click(); assert.ok(ui.$('.mroom-viewer-image').getAttribute('src')); }
    await run();
    await until(() => ui.view() === 'thread', '会話の段');
    await settle();
    assert.equal(ui.$('.mroom-viewer').hidden, true);
    assert.equal(ui.$('.mroom-viewer-image').hasAttribute('src'), false);
    assert.equal(ui.$('.mroom-viewer-image').alt, '');
    assert.doesNotMatch(ui.text(), /秘密の本文|相談の題/);
    assert.equal(ui.document.querySelectorAll('img[src]').length, 0);
    assert.match(ui.$('.mroom-state').textContent, /この端末は登録されていない/);
    assert.equal(ui.$('.mroom-scroll').inert, false);
  });
}

test('403 を受けた時点で拡大画像を外す（履歴の移動を待たない）', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, withImage()];
  await ui.openThread();
  ui.$('.mroom-image').click();
  ui.window.history.back = () => {};
  ui.server.list = () => [403, {}];
  await ui.tick();
  assert.equal(ui.$('.mroom-viewer').hidden, true);
  assert.equal(ui.$('.mroom-viewer-image').hasAttribute('src'), false);
});

test('403 より前に送った応答が後から届いても、内容を戻さない', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, page([message(31, '秘密の本文')], { rev: rev('b') })];
  await ui.openThread();
  let release;
  const realFetch = ui.window.fetch;
  ui.window.fetch = url => (url.includes('before=') ? new Promise(resolve => { release = () => resolve({ status: 200, ok: true, json: async () => page([message(1, '遅れた本文')]) }); }) : realFetch(url));
  ui.$('.mroom-older').click();
  ui.server.list = () => [403, {}];
  await ui.tick();
  release();
  await settle();
  assert.doesNotMatch(ui.text(), /秘密の本文|遅れた本文/);
});

const long = () => [200, page(Array.from({ length: 30 }, (_, i) => message(i + 1)))];

test('既読は末尾まで見たときだけ進む。古い発言への移動・差分なし・別タブからの復帰では進まない', async t => {
  const ui = screen(t, { content: 2000 });
  ui.server.list = () => [200, threadList(30)];
  ui.server.thread = long;
  await until(() => !ui.$('#room-card').hidden, 'カード');
  ui.worker.dispatchEvent(new ui.window.MessageEvent('message', { data: { type: 'vkt-open-room', thread: ID, seq: 5 } }));
  await until(() => ui.bubbles().length === 30, '会話');
  assert.equal(ui.read(), 0, '古い発言を開いただけ');
  ui.server.thread = () => [200, { unchanged: true, rev: rev('a') }];
  await ui.tick();
  ui.document.dispatchEvent(new ui.window.Event('visibilitychange'));
  ui.scrollTo(1451);
  assert.equal(ui.read(), 0, '末尾から 49px');
  ui.scrollTo(1452);
  assert.equal(ui.read(), 30, '末尾から 48px');
});

test('スクロールの要らない短い会話は、開いた時点で既読になる', async t => {
  const ui = screen(t);
  await ui.openThread();
  assert.equal(ui.read(), 2);
});

test('過去の分の応答は発言を足すだけで、持っている発言・スレッドの状態を戻さない。次の差分取得は広がった範囲を読む', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, page([message(31, '新しい内容')], { rev: rev('a'), title: '今の題' })];
  await ui.openThread();
  ui.server.thread = () => [200, page([message(30, '過去の発言'), message(31, '古い内容')], { rev: rev('e'), title: '古い題' })];
  ui.$('.mroom-older').click();
  await until(() => ui.bubbles().length === 2, '過去の発言');
  assert.deepEqual(ui.bubbles(), ['過去の発言', '新しい内容']);
  assert.equal(ui.$('.mroom-title').textContent, '今の題');
  const urls = [];
  ui.server.thread = url => { urls.push(url); return [200, { unchanged: true, rev: rev('a') }]; };
  await ui.tick();
  assert.match(urls[0], /&from=30&rev=a{40}$/);
});

test('形を確かめられない応答は読み込み失敗として扱い、直前の表示を保つ', async t => {
  const ui = screen(t);
  await ui.openThread();
  const broken = [
    { unchanged: true, rev: rev('c') },
    { unchanged: 'true', rev: rev('a') },
    {},
    page([message(1, '壊れた日時', { at: 1e20 })], { rev: rev('b') }),
  ];
  for (const body of broken) {
    ui.server.thread = () => [200, body];
    await ui.tick();
    assert.deepEqual(ui.bubbles(), ['発言 1', '発言 2'], JSON.stringify(body));
    assert.match(ui.$('.mroom-banner').textContent, /読み込めませんでした/);
    ui.server.thread = () => [200, { unchanged: true, rev: rev('a') }];
    await ui.tick();
    assert.equal(ui.$('.mroom-banner').hidden, true);
  }
});

test('最初の取得に「変化なし」が返っても、読み込み失敗として扱う', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, { unchanged: true, rev: rev('a') }];
  await ui.openThread();
  assert.match(ui.$('.mroom-state').textContent, /読み込めませんでした。/);
});

test('返事を待っている発言には、返事ができる場所を書く', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, page([message(1, '質問', { reply: 'waiting' })])];
  await ui.openThread();
  assert.equal(ui.$('.mroom-note').textContent, 'あなたの返事を待っています。返事は、パソコンの相談ルームでできます。');
});

test('拡大画像は読み込み中と失敗を知らせ、もう一度読み込める', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, withImage()];
  await ui.openThread();
  ui.$('.mroom-image').click();
  const image = ui.$('.mroom-viewer-image');
  const state = ui.$('.mroom-viewer-state');
  const retry = state.querySelector('button');
  const src = image.getAttribute('src');
  assert.deepEqual([state.querySelector('p').textContent, retry.hidden, image.hidden], ['読み込んでいます…', true, true]);
  image.dispatchEvent(new ui.window.Event('error'));
  assert.deepEqual([state.querySelector('p').textContent, retry.hidden, image.hidden], ['画像を読み込めませんでした。', false, true]);
  retry.click();
  assert.deepEqual([state.querySelector('p').textContent, image.getAttribute('src')], ['読み込んでいます…', src]);
  image.dispatchEvent(new ui.window.Event('load'));
  assert.deepEqual([state.hidden, image.hidden], [true, false]);
});

test('会話の取得が失敗から回復したら、読めなかったサムネイルだけ作り直す', async t => {
  const ui = screen(t);
  const second = '00000000-0000-4000-8000-000000000003';
  ui.server.thread = () => [200, page([message(1, '画像', { images: [{ id: IMAGE, name: 'a.png' }, { id: second, name: 'b.png' }] })])];
  await ui.openThread();
  const [failed, loaded] = ui.document.querySelectorAll('.mroom-image');
  const kept = loaded.querySelector('img');
  failed.querySelector('img').dispatchEvent(new ui.window.Event('error'));
  ui.server.thread = () => [503, {}];
  await ui.tick();
  assert.equal(failed.textContent, '画像を表示できません');
  ui.server.thread = () => [200, { unchanged: true, rev: rev('a') }];
  await ui.tick();
  assert.ok(failed.querySelector('img'));
  assert.equal(loaded.querySelector('img'), kept);
});

test('通知の移動先を受け取ったら、受理したことを返す。形の合わない移動先には返さない', async t => {
  const ui = screen(t);
  await until(() => !ui.$('#room-card').hidden, 'カード');
  const replies = [];
  const send = data => {
    const event = new ui.window.MessageEvent('message', { data });
    Object.defineProperty(event, 'ports', { value: [{ postMessage: reply => replies.push(reply.type) }] });
    ui.worker.dispatchEvent(event);
  };
  send({ type: 'vkt-open-room', thread: '../x', seq: 1 });
  assert.deepEqual(replies, []);
  send({ type: 'vkt-open-room', thread: ID, seq: 1 });
  assert.deepEqual(replies, ['vkt-open-room-accepted']);
  await settle();
});

test('末尾から 49px の位置では、新しい発言や過去の分を反映しても末尾へ動かず、既読も進まない', async t => {
  const ui = screen(t, { content: 2000 });
  const messages = Array.from({ length: 30 }, (_, i) => message(i + 31));
  ui.server.list = () => [200, threadList(60)];
  ui.server.thread = () => [200, page(messages)];
  await ui.openThread();
  ui.window.localStorage.setItem('vkt.mobileRoom.read', '{}');
  ui.scrollTo(2000 - 500 - 49);
  ui.server.thread = () => [200, page([...messages, message(61, '新しい発言')], { rev: rev('b') })];
  await ui.tick();
  assert.equal(ui.bubbles().length, 31);
  assert.deepEqual([ui.size.top, ui.read()], [1451, 0]);
  ui.server.thread = () => [200, page([message(30, '過去の発言')], { rev: rev('e') })];
  ui.$('.mroom-older').click();
  await until(() => ui.bubbles().length === 32, '過去の発言');
  assert.deepEqual([ui.size.top, ui.read()], [1451, 0]);
  ui.size.top = 2000 - 500 - 48;
  ui.server.thread = () => [200, page([...messages, message(62, 'さらに新しい発言')], { rev: rev('c') })];
  await ui.tick();
  assert.equal(ui.size.top, 1500, '48px なら末尾へ付いていく');
});

test('拡大中に移動先を受け取ったら、移動先を履歴へ反映してから受理を返す', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, withImage()];
  await ui.openThread();
  ui.$('.mroom-image').click();
  const replies = [];
  const event = new ui.window.MessageEvent('message', { data: { type: 'vkt-open-room', thread: ID, seq: 1 } });
  Object.defineProperty(event, 'ports', { value: [{ postMessage: () => replies.push(ui.view()) }] });
  ui.worker.dispatchEvent(event);
  assert.deepEqual(replies, [], '戻る前には返さない');
  await until(() => replies.length, '受理');
  assert.deepEqual(replies, ['thread']);
  await settle();
});

for (const from of ['トップ', '会話', '拡大画像']) {
  test(`${from}から一覧への移動先を受け取ったら、一覧を開いて受理を返し、戻るとトップになる`, async t => {
    const ui = screen(t);
    ui.server.thread = () => [200, withImage()];
    await until(() => !ui.$('#room-card').hidden, 'カード');
    if (from !== 'トップ') await ui.openThread();
    if (from === '拡大画像') ui.$('.mroom-image').click();
    const replies = [];
    const event = new ui.window.MessageEvent('message', { data: { type: 'vkt-open-room', list: true } });
    Object.defineProperty(event, 'ports', { value: [{ postMessage: () => replies.push(ui.view()) }] });
    ui.worker.dispatchEvent(event);
    await until(() => replies.length, '受理');
    assert.deepEqual(replies, ['list']);
    ui.window.history.back();
    await until(() => ui.view() === null, 'トップ');
    await settle();
  });
}

test('配達の状況や注記だけの更新では、添付画像の要素をそのまま使い、画像が変わったら作り直す', async t => {
  const ui = screen(t);
  const images = [{ id: IMAGE, name: 'a.png' }, { id: '00000000-0000-4000-8000-000000000003', name: 'b.png' }];
  const wait = text => [{ text, automatic: true, highlight: false }];
  let revision = 0;
  // 次の定期更新で、発言の内容を差し替える。
  const update = async extra => {
    const next = page([message(1, '画像', { images, ...extra })], { rev: rev(String(++revision)) });
    ui.server.thread = () => [200, next];
    await ui.tick();
  };
  ui.server.thread = () => [200, page([message(1, '画像', { images, waits: wait('配達待ち 1分') })])];
  await ui.openThread();
  const elements = () => Array.from(ui.document.querySelectorAll('.mroom-image, .mroom-image img'));
  const before = elements();
  assert.equal(before.length, 4);
  // 読めなかったサムネイルは、状況の更新では取り直さない（通信が回復したときに作り直す）。
  before[2].dispatchEvent(new ui.window.Event('error'));
  const kept = elements();
  before[0].focus();
  for (const waits of [wait('配達待ち 2分'), []]) {
    await update({ waits });
    assert.equal(elements().length, kept.length);
    assert.ok(elements().every((node, index) => node === kept[index]));
    assert.equal(ui.$('.mroom-images').closest('.mroom-message'), ui.document.activeElement);
  }
  assert.doesNotMatch(ui.text(), /配達待ち/);
  await update({ images: [images[0], { ...images[1], name: 'c.png' }] });
  assert.ok(!elements().includes(kept[0]));
});

// 高さは本文の文字数にする。発言の上端は、前にある要素の高さの合計から、スクロール量を引いた値。
function layout(ui) {
  ui.window.Element.prototype.getBoundingClientRect = function () {
    if (!this.dataset.seq || !this.isConnected) return { top: 0, bottom: 0 };
    let top = -ui.size.top;
    for (let node = this.previousElementSibling; node; node = node.previousElementSibling) {
      if (node.dataset.seq) top += node.textContent.length;
    }
    return { top, bottom: top + this.textContent.length };
  };
}
const anchorTop = (ui, seq) => ui.document.querySelector(`.mroom-message[data-seq="${seq}"]`).getBoundingClientRect().top;

test('基準にした発言と、それより上の発言の高さが同じ更新で変わっても、読んでいる位置を保つ', async t => {
  const ui = screen(t, { content: 2000 });
  layout(ui);
  const messages = [message(1), message(2), message(3)];
  ui.server.list = () => [200, threadList(3)];
  ui.server.thread = () => [200, page(messages)];
  await ui.openThread();
  // 2 番目の発言が画面の上端にまたがる位置。
  const first = ui.document.querySelector('.mroom-message[data-seq="1"]').textContent.length;
  ui.scrollTo(first + 5);
  assert.equal(anchorTop(ui, 2), -5);
  const before = ui.document.querySelector('.mroom-message[data-seq="2"]');
  ui.server.thread = () => [200, page([message(1, 'あ'.repeat(80)), message(2, '状態が変わった発言'), message(3)], { rev: rev('b') })];
  await ui.tick();
  assert.notEqual(ui.document.querySelector('.mroom-message[data-seq="2"]'), before, '基準の発言も差し替わる');
  assert.equal(anchorTop(ui, 2), -5);
});

test('「さらに前を読み込む」で基準の発言が差し替わっても、読んでいる位置を保つ', async t => {
  const ui = screen(t, { content: 2000 });
  layout(ui);
  const messages = [message(31, '続きの発言', { at: 1_000_031 }), message(32)];
  ui.server.list = () => [200, threadList(32)];
  ui.server.thread = () => [200, page(messages)];
  await ui.openThread();
  ui.scrollTo(3);
  ui.server.thread = () => [200, page([message(30, '過去の発言')], { rev: rev('e') })];
  ui.$('.mroom-older').click();
  await until(() => ui.bubbles().length === 3, '過去の発言');
  assert.equal(anchorTop(ui, 31), -3);
});

// ─── 操作を受ける前の端末の「戻る」（issue #825）──────────────────────────
const closed = async (ui, expected) => {
  assert.equal(ui.watchers.size, 1, '受け取る CloseWatcher は 1 つ');
  assert.equal(ui.closeRequest(), true);
  await until(() => ui.view() === expected, `戻った先 ${expected}`);
  await settle();
};

for (const [route, options, arrive] of [
  ['閉じた状態で通知から開いた', { search: `?room=${ID}&seq=1` }, () => {}],
  ['開いているページへ通知の移動先を渡した', {}, ui => ui.notify({ thread: ID, seq: 1 })],
]) {
  test(`${route}会話は、操作の前の「戻る」で一覧、トップの順に 1 段ずつ戻る`, async t => {
    const ui = screen(t, { closeWatcher: true, ...options });
    await until(() => !ui.$('#room-card').hidden, 'カード');
    arrive(ui);
    await until(() => ui.bubbles().length === 2, '会話');
    await closed(ui, 'list');
    await closed(ui, null);
    assert.equal(ui.watchers.size, 0, 'トップでは持たない');
  });
}

for (const [route, options, arrive] of [
  ['閉じた状態で固定の文の通知から開いた', { search: '?room=list' }, () => {}],
  ['開いているページへ固定の文の通知を渡した', {}, ui => ui.notify({ list: true })],
]) {
  test(`${route}一覧は、操作の前の「戻る」でトップへ戻る`, async t => {
    const ui = screen(t, { closeWatcher: true, ...options });
    await until(() => !ui.$('#room-card').hidden, 'カード');
    arrive(ui);
    assert.equal(ui.view(), 'list');
    await closed(ui, null);
    assert.equal(ui.watchers.size, 0);
  });
}

test('CloseWatcher があるときの Escape は、close の 1 回だけで戻る', async t => {
  const ui = screen(t, { closeWatcher: true, search: `?room=${ID}&seq=1` });
  await until(() => ui.bubbles().length === 2, '会話');
  // Chromium は keydown の後で close watcher を閉じる。keydown の側では戻らない。
  ui.escape();
  await settle();
  assert.equal(ui.view(), 'thread');
  await closed(ui, 'list');
});

test('操作を受けたら CloseWatcher を破棄し、Escape は今までどおり 1 段戻る', async t => {
  const ui = screen(t, { closeWatcher: true, search: `?room=${ID}&seq=1` });
  await until(() => ui.bubbles().length === 2, '会話');
  ui.$('.mroom-messages').click();
  assert.equal(ui.watchers.size, 0);
  ui.escape();
  await until(() => ui.view() === 'list', '一覧');
  await settle();
});

test('操作の後に端末の「戻る」で履歴を移動したら、次の通知の移動先でも CloseWatcher を持つ', async t => {
  const ui = screen(t, { closeWatcher: true });
  await ui.openThread();
  assert.equal(ui.watchers.size, 0);
  // ブラウザが処理する「戻る」で、一覧、トップへ移る。
  ui.window.history.back();
  await until(() => ui.view() === 'list', '一覧');
  ui.window.history.back();
  await until(() => ui.view() === null, 'トップ');
  ui.notify({ thread: ID, seq: 1 });
  await until(() => ui.bubbles().length === 2, '会話');
  await closed(ui, 'list');
  await closed(ui, null);
});

test('通知の移動先へ向かって戻っている途中の「戻る」は、重ねて戻らない', async t => {
  const ui = screen(t, { closeWatcher: true, search: `?room=${ID}&seq=1` });
  await until(() => ui.bubbles().length === 2, '会話');
  // jsdom は続けて呼んだ back() を同じ移動先にまとめるため、呼んだ回数で確かめる。
  let backs = 0;
  const back = ui.window.history.back.bind(ui.window.history);
  ui.window.history.back = () => { backs += 1; back(); };
  // 会話から一覧への移動先は、1 段戻ってから反映する。戻り終える前に close request が届く。
  ui.notify({ list: true });
  assert.equal(ui.closeRequest(), true);
  assert.equal(backs, 1);
  await until(() => ui.view() === 'list', '一覧');
  await settle();
  assert.equal(ui.view(), 'list', 'トップまで戻らない');
  assert.equal(ui.watchers.size, 1);
});

test('操作の前に拡大画像の段にいるときの「戻る」は、画像だけを閉じる', async t => {
  const ui = screen(t, { closeWatcher: true });
  ui.server.thread = () => [200, withImage()];
  await ui.openThread();
  ui.$('.mroom-image').click();
  // 端末の「戻る」と「進む」で、操作しないまま拡大画像の段にいる状態を作る。
  ui.window.history.back();
  await until(() => ui.view() === 'thread', '会話');
  ui.window.history.forward();
  await until(() => ui.view() === 'image', '拡大画像');
  await closed(ui, 'thread');
  assert.equal(ui.$('.mroom-viewer').hidden, true);
});

test('認証切れで止めたら、CloseWatcher を破棄する', async t => {
  const ui = screen(t, { closeWatcher: true, search: '?room=list' });
  assert.equal(ui.watchers.size, 1);
  ui.window.VKMobileRoom.stop();
  assert.equal(ui.watchers.size, 0);
});

test('CloseWatcher が無いブラウザでは、Escape で 1 段戻る', async t => {
  const ui = screen(t, { search: `?room=${ID}&seq=1` });
  await until(() => ui.bubbles().length === 2, '会話');
  ui.escape();
  await until(() => ui.view() === 'list', '一覧');
  await settle();
  assert.equal(ui.view(), 'list');
});

// ─── 認証切れ（issue #825）─────────────────────────────────────────────────
// 通知の移動先を受け取り、受理の返事の数を返す。
const offer = (ui, data) => {
  let replies = 0;
  const event = new ui.window.MessageEvent('message', { data: { type: 'vkt-open-room', ...data } });
  Object.defineProperty(event, 'ports', { value: [{ postMessage: () => { replies += 1; } }] });
  ui.worker.dispatchEvent(event);
  return replies;
};
function assertExpiredScreen(ui) {
  assert.equal(ui.$('#room-view').hidden, true);
  assert.equal(ui.$('#room-card').hidden, true);
  assert.equal(ui.document.body.classList.contains('mroom-open'), false);
  assert.equal(ui.$('#auth-expired').hidden, false);
  assert.equal(ui.$('#auth-expired-reload').closest('[inert]'), null);
  assert.equal(Array.from(ui.document.body.children).some(node => node.inert), false);
  assert.equal(ui.watchers.size, 0);
}

for (const [route, search] of [['会話の通知', `?room=${ID}&seq=1`], ['固定の文の通知', '?room=list'], ['通知なし', '']]) {
  test(`認証切れが先に確定したら、${route}で開いても相談ルームを始めない`, async t => {
    const ui = screen(t, { app: true, expired: true, closeWatcher: true, search });
    await until(() => ui.window.authExpired, '認証切れ');
    ui.startRoom();
    await settle();
    assertExpiredScreen(ui);
    assert.equal(ui.view(), null);
    assert.deepEqual(ui.requests.filter(url => url.includes('/api/resident-room/')), []);
    // 移動先は URL に残り、認証が通る状態で再読み込みすると開ける。
    assert.equal(ui.window.location.search, search);
    // 受理を返さないため、Service Worker はこのページを移動先の URL で開き直す。
    assert.equal(offer(ui, { thread: ID, seq: 1 }), 0);
    assert.equal(offer(ui, { list: true }), 0);
  });
}

for (const [route, search, arrived] of [
  ['会話の通知', `?room=${ID}&seq=1`, ui => ui.bubbles().length === 2],
  ['固定の文の通知', '?room=list', ui => !!ui.$('.mroom-thread')],
  ['通知なし', '', ui => !ui.$('#room-card').hidden],
]) {
  test(`${route}で開いた後に 401 が届いたら閉じて、後からの応答・戻る・通知でも開かない`, async t => {
    const ui = screen(t, { app: true, closeWatcher: true, search });
    await until(() => arrived(ui), '表示');
    // 相談ルームの応答を止めておき、認証切れの後で返す。
    const realFetch = ui.window.fetch;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    ui.window.fetch = async url => {
      const response = await realFetch(url);
      if (String(url).includes('/api/resident-room/')) await gate;
      return response;
    };
    const waiting = ui.tick();
    ui.pane.status = 401;
    await ui.window.poll();
    assertExpiredScreen(ui);
    release();
    await waiting;
    ui.window.history.back();
    await settle();
    assert.equal(offer(ui, { thread: ID, seq: 1 }), 0);
    await settle();
    assertExpiredScreen(ui);
    assert.doesNotMatch(ui.text(), /発言 1|相談の題/);
  });
}

// ─── 一覧を一度も受け取れていないときの入口カード（issue #825）──────────────────
const offline = () => { throw new TypeError('Failed to fetch'); };
const LIST_FAILURES = [
  ['HTTP 500', () => [500, {}]],
  ['形の合わない応答', () => [200, { available: true }]],
  ['通信エラー', offline],
];
const noAgents = () => [200, { available: true, hasAgents: false, total: 0, replyTotal: 0, unreadable: 0, threads: [] }];
const unavailable = (hasAgents, reason) => () => [200, { available: false, reason, hasAgents }];
function assertFailedCard(ui) {
  assert.equal(ui.$('#room-card').hidden, false);
  assert.equal(ui.$('.mroom-card-text').textContent, '読み込めませんでした');
  assert.equal(ui.document.querySelectorAll('#room-card .mroom-badge').length, 0);
  assert.equal(ui.$('#room-card').classList.contains('needs-reply'), false);
}
const listMessage = ui => ui.$('.mroom-state p').textContent;

for (const [kind, fail] of LIST_FAILURES) {
  for (const [after, succeed, visible] of [['常駐あり', () => [200, threadList(2)], true], ['常駐も記録も無い', noAgents, false]]) {
    test(`最初の一覧の取得が${kind}ならカードで知らせ、次の成功（${after}）で今の条件に戻る`, async t => {
      const ui = screen(t, { list: fail });
      await settle();
      assertFailedCard(ui);
      ui.server.list = succeed;
      await ui.tick();
      assert.equal(ui.$('#room-card').hidden, !visible);
      if (visible) assert.equal(ui.$('.mroom-card-text').textContent, '');
    });
  }

  test(`${kind}のカードを押すと一覧が開き、「もう一度読み込む」で読み直せる`, async t => {
    const ui = screen(t, { list: fail });
    await settle();
    ui.$('#room-card').click();
    await settle();
    assert.equal(listMessage(ui), '相談ルームを読み込めませんでした。');
    // 読み直しがまた失敗しても、一覧の案内とカードは残る。
    ui.$('.mroom-state button').click();
    await settle();
    assert.equal(listMessage(ui), '相談ルームを読み込めませんでした。');
    assertFailedCard(ui);
    ui.server.list = () => [200, threadList(2)];
    ui.$('.mroom-state button').click();
    await until(() => ui.$('.mroom-thread'), '一覧');
    assert.equal(ui.$('#room-card').hidden, false);
    assert.equal(ui.$('.mroom-card-text').textContent, '');
  });
}

test('「もう一度読み込む」の応答を待つ間にトップへ戻っても、カードは残る', async t => {
  const ui = screen(t, { list: () => [500, {}] });
  await settle();
  ui.$('#room-card').click();
  await settle();
  ui.window.fetch = () => new Promise(() => {});
  ui.$('.mroom-state button').click();
  assert.equal(listMessage(ui), '読み込んでいます…');
  ui.window.history.back();
  await until(() => ui.view() === null, 'トップ');
  assertFailedCard(ui);
  assert.equal(ui.document.activeElement, ui.$('#room-card'));
});

test('最初の応答を待っている間は、カードを出さない', async t => {
  const ui = screen(t, { list: () => new Promise(() => {}) });
  await settle();
  assert.equal(ui.$('#room-card').hidden, true);
});

test('403 の後は通信エラーや 500 でもカードを出さず、登録を確かめた後の失敗では残す', async t => {
  const ui = screen(t, { list: () => [403, {}] });
  await settle();
  assert.equal(ui.$('#room-card').hidden, true);
  for (const [kind, fail] of LIST_FAILURES) {
    ui.server.list = fail;
    await ui.tick();
    assert.equal(ui.$('#room-card').hidden, true, kind);
  }
  ui.server.list = () => [200, threadList(2)];
  await ui.tick();
  assert.equal(ui.$('#room-card').hidden, false);
  ui.server.list = offline;
  await ui.tick();
  assert.equal(ui.$('#room-card').hidden, false);
});

test('失敗のカードを出した後に 403 になったら、カードを消す', async t => {
  const ui = screen(t, { list: () => [500, {}] });
  await settle();
  assertFailedCard(ui);
  ui.server.list = () => [403, {}];
  await ui.tick();
  assert.equal(ui.$('#room-card').hidden, true);
  ui.server.list = offline;
  await ui.tick();
  assert.equal(ui.$('#room-card').hidden, true);
});

test('最初の一覧の取得が 401 なら、失敗のカードは出さない', async t => {
  const ui = screen(t, { app: true, list: () => [401, {}] });
  await until(() => !ui.$('#auth-expired').hidden, '認証切れ');
  assert.equal(ui.$('#room-card').hidden, true);
});

for (const [reason, text] of [['unavailable', '読み込めませんでした'], ['owned-elsewhere', '別の VK Terminals が使用中です']]) {
  test(`本体が読めないと返した（${reason}）ときの仮の一覧は、常駐の有無を最新の応答に合わせる`, async t => {
    const ui = screen(t, { list: unavailable(false, reason) });
    await settle();
    assert.equal(ui.$('#room-card').hidden, true);
    ui.server.list = unavailable(true, reason);
    await ui.tick();
    assert.equal(ui.$('#room-card').hidden, false);
    assert.equal(ui.$('.mroom-card-text').textContent, text);
    ui.server.list = unavailable(false, reason);
    await ui.tick();
    assert.equal(ui.$('#room-card').hidden, true);
  });
}

test('通知から直接開いて一覧も会話も読めなかったときは、トップへ戻るとカードがある', async t => {
  const ui = screen(t, { search: `?room=${ID}&seq=1`, list: offline, thread: offline });
  await settle();
  assert.equal(listMessage(ui), '相談ルームを読み込めませんでした。');
  ui.window.history.back();
  await until(() => ui.view() === 'list', '一覧');
  assert.equal(listMessage(ui), '相談ルームを読み込めませんでした。');
  ui.window.history.back();
  await until(() => ui.view() === null, 'トップ');
  assertFailedCard(ui);
});

test('失敗のカードは、ペインの画面を操作できるままにする', async t => {
  const ui = screen(t, { app: true, list: () => [500, {}] });
  await settle();
  assertFailedCard(ui);
  assert.equal(ui.document.body.classList.contains('mroom-open'), false);
  assert.equal(Array.from(ui.document.body.children).some(node => node.inert), false);
  assert.equal(ui.$('#auth-expired').hidden, true);
});

// ─── 状態の組み合わせ（持っている一覧 × 直近の結果）───────────────────────────
const listed = () => [200, threadList(2)];
const emptyList = hasAgents => () => [200, { available: true, hasAgents, total: 0, replyTotal: 0, unreadable: 0, threads: [] }];
const HELD = {
  'なし': () => [500, {}],
  '仮（常駐あり）': unavailable(true, 'unavailable'),
  '仮（常駐なし）': unavailable(false, 'unavailable'),
  '空（常駐あり）': emptyList(true),
  '空（常駐なし）': emptyList(false),
  '記録あり': listed,
};
const RESULTS = {
  '成功': listed,
  'HTTP 500': () => [500, {}],
  '形の不正': () => [200, { available: true }],
  '通信エラー': offline,
  '別起動（常駐あり）': unavailable(true, 'owned-elsewhere'),
  '別起動（常駐なし）': unavailable(false, 'owned-elsewhere'),
  '読めない（常駐あり）': unavailable(true, 'unavailable'),
  '読めない（常駐なし）': unavailable(false, 'unavailable'),
};
// カード: ×=出さない、失=読み込めませんでした、別=別の VK Terminals が使用中、空=まだ相談はありません、件=件数だけ。
// 並びは RESULTS の順。
const CARD = {
  'なし': '件失失失別×失×',
  '仮（常駐あり）': '件失失失別×失×',
  '仮（常駐なし）': '件×××別×失×',
  '空（常駐あり）': '件空空空別×失×',
  '空（常駐なし）': '件×××別×失×',
  '記録あり': '件件件件件件件件',
};
// 一覧: 行=スレッド、無=「まだ相談はありません」、失=読み込み失敗と再読み込み、別=別起動の案内。2 文字目は上の帯（切=通信切れ）。
const LIST_VIEW = {
  'なし': ['行', '失', '失', '失', '別', '別', '失', '失'],
  '仮（常駐あり）': ['行', '失', '失', '失', '別', '別', '失', '失'],
  '仮（常駐なし）': ['行', '失', '失', '失', '別', '別', '失', '失'],
  '空（常駐あり）': ['行', '無失', '無失', '無切', '別', '別', '失', '失'],
  '空（常駐なし）': ['行', '無失', '無失', '無切', '別', '別', '失', '失'],
  '記録あり': ['行', '行失', '行失', '行切', '行別', '行別', '行失', '行失'],
};
const OWNED_TEXT = /^パソコンで別に起動している VK Terminals/;
function cardCode(ui) {
  if (ui.$('#room-card').hidden) return '×';
  const text = ui.$('.mroom-card-text');
  if (text.hidden) return '件';
  return { '読み込めませんでした': '失', '別の VK Terminals が使用中です': '別', 'まだ相談はありません': '空' }[text.textContent];
}
function bannerCode(ui) {
  const banner = ui.$('.mroom-banner');
  if (banner.hidden) return '';
  if (/^パソコンとつながっていません。/.test(banner.textContent)) return '切';
  if (OWNED_TEXT.test(banner.textContent)) return '別';
  return /^相談ルームを読み込めませんでした。/.test(banner.textContent) ? '失' : banner.textContent;
}
function listCode(ui) {
  const state = ui.$('.mroom-state p');
  if (state && state.textContent === '相談ルームを読み込めませんでした。') return '失' + bannerCode(ui);
  if (state) return (OWNED_TEXT.test(state.textContent) ? '別' : state.textContent) + bannerCode(ui);
  if (ui.$('.mroom-thread')) return '行' + bannerCode(ui);
  return (ui.$('.mroom-list-foot').textContent.startsWith('まだ相談はありません。') ? '無' : '?') + bannerCode(ui);
}

for (const [held, first] of Object.entries(HELD)) {
  Object.entries(RESULTS).forEach(([result, next], index) => {
    test(`持っている一覧「${held}」に「${result}」が返ったときの、カードと一覧`, async t => {
      const ui = screen(t, { list: first });
      await settle();
      ui.server.list = next;
      await ui.tick();
      assert.equal(cardCode(ui), Array.from(CARD[held])[index], 'カード');
      ui.notify({ list: true });
      await settle();
      assert.equal(listCode(ui), LIST_VIEW[held][index], '一覧');
    });
  });
}

// 会話は、会話の取得の結果で決まる。並びは、本文が無いときの表示と、本文があるときの上の帯。
for (const [result, respond, withoutBody, withBody] of [
  ['500', () => [500, {}], '失', '失'],
  ['形の不正', () => [200, {}], '失', '失'],
  ['通信エラー', offline, '失', '切'],
  ['別起動', () => [409, { error: 'owned-elsewhere' }], '別', '別'],
  ['読めない', () => [503, { error: 'unavailable' }], '失', '失'],
]) {
  test(`会話の取得が「${result}」のとき、本文が無ければ状態の表示、あれば本文を残して帯を出す`, async t => {
    const empty = screen(t, { search: `?room=${ID}&seq=1`, thread: respond });
    await settle();
    assert.equal(listCode(empty), withoutBody);
    const ui = screen(t);
    await ui.openThread();
    ui.server.thread = respond;
    await ui.tick();
    assert.equal(ui.bubbles().length, 2);
    assert.equal(bannerCode(ui), withBody);
  });
}

// ─── 403 の後（issue #825）────────────────────────────────────────────────────
const forbidden = () => [403, {}];
function assertRegistrationGuide(ui) {
  assert.match(ui.$('.mroom-state p').textContent, /^この端末は登録されていない/);
  assert.equal(ui.$('.mroom-state button').hidden, true);
  assert.equal(ui.$('.mroom-banner').hidden, true);
  assert.equal(ui.$('#room-card').hidden, true);
  assert.equal(ui.$('.mroom-viewer').hidden, true);
  assert.equal(ui.$('.mroom-viewer-image').hasAttribute('src'), false);
  assert.equal(ui.bubbles().length, 0);
}
const threadRequests = ui => ui.requests.filter(url => url.includes('/api/resident-room/thread?')).length;

for (const [route, forbid] of [
  ['一覧', async ui => { ui.server.list = forbidden; await ui.tick(); }],
  ['会話', async ui => { ui.server.thread = forbidden; await ui.tick(); }],
  ['過去の発言', async ui => { ui.server.thread = forbidden; ui.$('.mroom-older').click(); }],
]) {
  for (const [kind, fail] of LIST_FAILURES) {
    test(`${route}の取得が 403 になった後に${kind}が続いても、登録の案内を保ち、確かめるまで会話を取らない`, async t => {
      const ui = screen(t);
      ui.server.thread = () => [200, page([message(31, '本文')])];
      await ui.openThread();
      await forbid(ui);
      await settle();
      const sent = threadRequests(ui);
      // 会話の取得は通る状態にしても、一覧で登録を確かめるまで取りに行かない。
      ui.server.thread = () => [200, page([message(31, '本文')])];
      ui.server.list = fail;
      await ui.tick();
      assertRegistrationGuide(ui);
      assert.equal(ui.delay, 30000);
      ui.notify({ thread: ID, seq: 31 });
      await settle();
      assertRegistrationGuide(ui);
      ui.window.history.back();
      await until(() => ui.view() === 'list', '一覧');
      assertRegistrationGuide(ui);
      ui.window.history.forward();
      await until(() => ui.view() === 'thread', '会話');
      await settle();
      assertRegistrationGuide(ui);
      assert.equal(threadRequests(ui), sent);
      ui.server.list = listed;
      await ui.tick();
      assert.deepEqual(ui.bubbles(), ['本文']);
      assert.equal(ui.delay, 2000);
    });
  }
}

test('403 と通信エラーの後に画像の段へ進んでも、画像を開かない', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, withImage()];
  await ui.openThread();
  ui.$('.mroom-image').click();
  ui.server.list = forbidden;
  await ui.tick();
  await until(() => ui.view() === 'thread', '会話の段');
  ui.server.list = offline;
  await ui.tick();
  ui.window.history.forward();
  await until(() => ui.view() === 'thread' && ui.$('.mroom-state'), '会話の段へ戻る');
  await settle();
  assertRegistrationGuide(ui);
});

test('成功、失敗、403 の順では、残していた内容を消して登録の案内を出す', async t => {
  const ui = screen(t);
  await ui.openThread();
  ui.server.list = offline;
  ui.server.thread = offline;
  await ui.tick();
  assert.equal(ui.bubbles().length, 2);
  ui.server.list = forbidden;
  await ui.tick();
  assertRegistrationGuide(ui);
});

test('403 の後に本体が読めないと返したら、登録を確かめたものとしてカードを出す', async t => {
  const ui = screen(t, { list: forbidden });
  await settle();
  ui.server.list = unavailable(true, 'unavailable');
  await ui.tick();
  assert.equal(cardCode(ui), '失');
});

test('仮の一覧と空の一覧を行き来しても、カードは最新の応答に合わせる', async t => {
  const ui = screen(t, { list: unavailable(true, 'owned-elsewhere') });
  await settle();
  for (const [next, code] of [[emptyList(false), '×'], [unavailable(true, 'unavailable'), '失'], [emptyList(true), '空'], [unavailable(false, 'owned-elsewhere'), '×']]) {
    ui.server.list = next;
    await ui.tick();
    assert.equal(cardCode(ui), code);
  }
});

test('別起動のカードは、会話の「もう一度読み込む」の応答を待つ間も変えない', async t => {
  const ui = screen(t, { search: `?room=${ID}&seq=1`, list: unavailable(true, 'owned-elsewhere'), thread: () => [500, {}] });
  await settle();
  ui.window.fetch = () => new Promise(() => {});
  ui.$('.mroom-state button').click();
  ui.window.history.back();
  await until(() => ui.view() === 'list', '一覧');
  ui.window.history.back();
  await until(() => ui.view() === null, 'トップ');
  assert.equal(cardCode(ui), '別');
});

// 通知の移動先（seq 5）が最新の 30 件（31〜60）より古い会話。from 付きの取得は、その番号からを返す。
const range = (from, to) => page(Array.from({ length: to - from + 1 }, (_, i) => message(from + i)), { otherCount: 60 });
const deep = url => {
  const from = Number(new URL(url, 'http://localhost').searchParams.get('from'));
  return [200, range(from || 31, 60)];
};
const deepList = () => [200, threadList(60)];
// 通知の 2 経路。
const NOTIFIED = [
  ['通知の URL で開いた', (t, server) => screen(t, { search: `?room=${ID}&seq=5`, ...server }), () => {}],
  ['開いているページが通知を受け取った', (t, server) => screen(t, server), ui => ui.notify({ thread: ID, seq: 5 })],
];
// 発言や区切りへスクロールで移動した先を控える。
function recordMoves(ui) {
  const moved = [];
  ui.window.Element.prototype.scrollIntoView = function () { moved.push(this.dataset.seq); };
  return moved;
}

for (const [route, start, notify] of NOTIFIED) {
  for (const source of ['一覧', '会話']) {
    test(`${route}後、移動する前に${source}の取得が 403 になっても、登録の確認後に古い発言を取得して移動する`, async t => {
      // 一覧の 403 では、会話の応答が 403 より後に届く順にする（先に届くと、移動した後になる）。
      let release = () => {};
      const ui = start(t, source === '一覧'
        ? { list: forbidden, thread: () => new Promise(resolve => { release = () => resolve([403, {}]); }) }
        : { list: deepList, thread: forbidden });
      const moved = recordMoves(ui);
      notify(ui);
      await settle();
      release();
      await settle();
      assert.equal(ui.view(), 'thread');
      assert.equal(ui.bubbles().length, 0);
      ui.server.list = deepList;
      ui.server.thread = deep;
      await ui.tick();
      await until(() => ui.$('.mroom-message.is-target'), '移動先');
      assert.equal(ui.$('.mroom-message.is-target').dataset.seq, '5');
      assert.deepEqual(moved, ['5']);
      assert.ok(ui.requests.some(url => url.includes('&from=2')));
    });

    test(`${route}後、移動した後に${source}の取得が 403 になったら、登録の確認後は古い移動先へ戻さない`, async t => {
      const ui = start(t, { list: deepList, thread: deep });
      const moved = recordMoves(ui);
      notify(ui);
      await until(() => ui.$('.mroom-message.is-target'), '移動先');
      if (source === '一覧') ui.server.list = forbidden;
      else ui.server.thread = forbidden;
      await ui.tick();
      assert.equal(ui.bubbles().length, 0);
      const sent = ui.requests.length;
      moved.length = 0;
      ui.size.top = 0;
      ui.size.content = 2000;
      // 新着も返事待ちも無い状態にして、末尾へ開くことを確かめる。
      ui.window.localStorage.setItem('vkt.mobileRoom.read', JSON.stringify({ [ID]: 60 }));
      ui.server.list = deepList;
      ui.server.thread = deep;
      await ui.tick();
      await until(() => ui.bubbles().length === 30, '会話');
      assert.equal(ui.$('.mroom-message.is-target'), null);
      assert.deepEqual(moved, []);
      assert.equal(ui.size.top, 1500, '末尾');
      assert.ok(!ui.requests.slice(sent).some(url => url.includes('&from=')));
    });
  }
}

test('拡大画像を閉じて通知の移動先へ向かう途中で 403 になっても、移動先を捨てない', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, page([message(60, '画像', { images: [{ id: IMAGE, name: 'screen.png' }] })])];
  await ui.openThread();
  ui.$('.mroom-image').click();
  // 履歴の移動が終わる前に 403 が届く順にする。
  const back = ui.window.history.back.bind(ui.window.history);
  ui.window.history.back = () => {};
  ui.notify({ thread: ID, seq: 5 });
  ui.server.list = forbidden;
  ui.server.thread = forbidden;
  await ui.tick();
  back();
  await until(() => ui.view() === 'thread' && ui.window.history.state.vktRoom.seq === 5, '移動先を反映した会話の段');
  await settle();
  ui.server.list = deepList;
  ui.server.thread = deep;
  await ui.tick();
  await until(() => ui.$('.mroom-message.is-target'), '移動先');
  assert.equal(ui.$('.mroom-message.is-target').dataset.seq, '5');
});

// ─── 段の移動の表 ────────────────────────────────────────────────────────────
// 会話 A（ID）と会話 B。戻る移動（history.back）は呼ばれた回数だけ控え、行の出来事を起こした後で 1 段ずつ進める。
// これで「移動の途中」に次の出来事を起こせる。
const OTHER = '00000000-0000-4000-8000-000000000009';

async function moves(t, start) {
  const ui = screen(t);
  const deleted = new Set();
  const pageOf = url => {
    const id = new URL(url, 'http://localhost').searchParams.get('id');
    if (deleted.has(id)) return [404, { error: 'thread-not-found' }];
    const body = page([message(31, '画像', { images: [{ id: IMAGE, name: 'screen.png' }] })]);
    body.thread.id = id;
    return [200, body];
  };
  ui.server.thread = pageOf;
  if (start !== 'top') {
    await until(() => !ui.$('#room-card').hidden, 'カード');
    ui.$('#room-card').click();
    await until(() => ui.$('.mroom-thread'), '一覧');
    if (start !== 'list') {
      ui.$('.mroom-thread').click();
      await until(() => ui.$('.mroom-image'), '会話');
    }
    if (start === 'image') ui.$('.mroom-image').click();
  } else await until(() => !ui.$('#room-card').hidden, 'カード');
  await settle();

  const history = ui.window.history;
  const realBack = history.back.bind(history);
  let held = 0;
  history.back = () => { held += 1; };
  history.go = () => assert.fail('history.go は使わない');
  const travel = async move => {
    const arrived = new Promise(resolve => ui.window.addEventListener('popstate', resolve, { once: true }));
    move();
    await arrived;
    await settle();
  };
  let notified = 0, accepted = 0;
  const notify = data => {
    notified += 1;
    const event = new ui.window.MessageEvent('message', { data: { type: 'vkt-open-room', ...data } });
    Object.defineProperty(event, 'ports', { value: [{ postMessage: () => { accepted += 1; } }] });
    ui.worker.dispatchEvent(event);
  };
  const events = {
    通知A: () => notify({ thread: ID, seq: 31 }),
    通知B: () => notify({ thread: OTHER, seq: 31 }),
    一覧の通知: () => notify({ list: true }),
    '404': async () => { deleted.add(ID); await ui.tick(); },
    過去の404: async () => { deleted.add(ID); ui.$('.mroom-older').click(); await settle(); },
    '403': async () => { ui.server.list = forbidden; ui.server.thread = forbidden; await ui.tick(); },
    '401': () => ui.window.VKMobileRoom.stop(),
    '‹': () => ui.$('.mroom-back').click(),
    閉じる: () => ui.$('.mroom-viewer button').click(),
    Escape: () => ui.escape(),
    行を押す: () => ui.$('.mroom-thread').click(),
    画像を押す: () => ui.$('.mroom-image').click(),
    // 端末の「戻る」が、出した戻る移動と重なって 1 回の移動になった場合。
    端末の戻る: async () => { held = 0; await travel(realBack); },
    // 出した戻る移動の popstate が来ない場合。
    popstateなし: async () => {
      while (ui.giveUp) {
        const run = ui.giveUp;
        ui.giveUp = null;
        held = 0;
        run();
        await settle();
      }
    },
  };
  const where = () => {
    if (ui.$('#room-view').hidden) return 'トップ';
    const step = history.state.vktRoom;
    if (step.view === 'list') return ui.$('.mroom-banner').textContent.includes('削除されています') ? '一覧（削除の知らせ）' : '一覧';
    const name = step.thread === ID ? 'A' : 'B';
    return step.view === 'image' ? `画像${name}` : `会話${name}`;
  };
  return {
    ui, where, events,
    replies: () => [accepted, notified],
    async release() { while (held) { held -= 1; await travel(realBack); } await settle(); },
    async back() { await travel(realBack); },
  };
}

// [今いる段, 出来事（左から順。移動の途中に次が起きる）, 最後の画面]
const MOVES = [
  // 通知だけ。後の通知が勝つ。
  ['top', ['通知B'], '会話B'], ['top', ['一覧の通知'], '一覧'],
  ['list', ['通知B'], '会話B'], ['list', ['一覧の通知'], '一覧'],
  ['thread', ['通知B'], '会話B'], ['thread', ['一覧の通知'], '一覧'],
  ['image', ['通知B'], '会話B'], ['image', ['一覧の通知'], '一覧'],
  ['thread', ['一覧の通知', '通知B'], '会話B'],
  ['image', ['通知B', '一覧の通知'], '一覧'],
  ['image', ['一覧の通知', '通知B'], '会話B'],
  ['image', ['通知B', '通知A'], '会話A'],
  // 削除済みの会話の段には留まらない。通知の移動先があれば、そちらが勝つ。
  ['thread', ['404'], '一覧（削除の知らせ）'], ['image', ['404'], '一覧（削除の知らせ）'],
  ['thread', ['過去の404'], '一覧（削除の知らせ）'],
  ['thread', ['一覧の通知', '404'], '一覧（削除の知らせ）'], ['image', ['一覧の通知', '404'], '一覧（削除の知らせ）'],
  ['thread', ['一覧の通知', '過去の404'], '一覧（削除の知らせ）'],
  ['image', ['通知B', '404'], '会話B'],
  ['thread', ['404', '一覧の通知'], '一覧（削除の知らせ）'], ['image', ['404', '一覧の通知'], '一覧（削除の知らせ）'],
  ['thread', ['404', '通知B'], '会話B'], ['image', ['404', '通知B'], '会話B'],
  ['image', ['404', '通知A'], '一覧（削除の知らせ）'], // 移動先そのものが削除済み
  ['image', ['通知A', '404'], '一覧（削除の知らせ）'],
  ['thread', ['‹', '404'], '一覧（削除の知らせ）'], ['image', ['‹', '404'], '一覧（削除の知らせ）'],
  ['thread', ['404', '‹'], '一覧（削除の知らせ）'], ['image', ['404', '閉じる'], '一覧（削除の知らせ）'],
  // 1 回の戻る操作は 1 段。移動の途中の画面の操作は受けない。
  ['list', ['‹'], 'トップ'], ['thread', ['‹'], '一覧'], ['image', ['閉じる'], '会話A'],
  ['thread', ['‹', '‹'], '一覧'], ['thread', ['Escape', 'Escape'], '一覧'], ['image', ['閉じる', 'Escape'], '会話A'],
  ['thread', ['‹', '画像を押す'], '一覧'], ['list', ['‹', '行を押す'], 'トップ'],
  // 戻る移動の途中の通知は、着いてから開く。
  ['list', ['‹', '通知B'], '会話B'], ['list', ['‹', '一覧の通知'], '一覧'],
  ['thread', ['‹', '通知B'], '会話B'], ['image', ['閉じる', '一覧の通知'], '一覧'],
  // 403。移動先は今の仕様のまま。
  ['image', ['403'], '会話A'],
  ['thread', ['一覧の通知', '403'], '一覧'], ['thread', ['403', '一覧の通知'], '一覧'],
  ['image', ['一覧の通知', '403'], '一覧'], ['image', ['通知B', '403'], '会話B'], ['image', ['403', '通知B'], '会話B'],
  // 端末の「戻る」と重なった場合。
  ['thread', ['一覧の通知', '端末の戻る'], '一覧'], ['image', ['通知B', '端末の戻る'], '会話B'],
  ['image', ['404', '端末の戻る'], '一覧（削除の知らせ）'],
];

for (const [start, sequence, expected] of MOVES) {
  test(`段の移動: ${start} で ${sequence.join(' → ')} の後は ${expected}`, async t => {
    const { where, events, replies, release, back } = await moves(t, start);
    for (const name of sequence) await events[name]();
    await release();
    assert.equal(where(), expected);
    const [accepted, notified] = replies();
    assert.equal(accepted, notified, 'すべての通知に受理を返す');
    // 積んだ段は 会話 → 一覧 → トップの順に戻れる。
    if (expected.startsWith('会話')) { await back(); assert.match(where(), /^一覧/); }
    if (expected !== 'トップ') { await back(); assert.equal(where(), 'トップ'); }
  });
}

// popstate が来なくても固まらず、次の操作を受ける。
for (const [start, sequence, expected] of [
  ['list', ['‹'], 'トップ'], ['thread', ['‹'], '一覧'], ['image', ['閉じる'], '会話A'],
  ['thread', ['一覧の通知'], '一覧'], ['image', ['通知B'], '会話B'], ['image', ['一覧の通知'], '一覧'],
  ['thread', ['404'], '一覧（削除の知らせ）'], ['image', ['404'], '一覧（削除の知らせ）'],
]) {
  test(`段の移動: ${start} で ${sequence.join(' → ')} の popstate が来なくても ${expected}`, async t => {
    const { ui, where, events, replies } = await moves(t, start);
    for (const name of [...sequence, 'popstateなし']) await events[name]();
    assert.equal(where(), expected);
    const [accepted, notified] = replies();
    assert.equal(accepted, notified);
    events.通知B();
    await settle();
    assert.equal(where(), '会話B');
    assert.equal(ui.$('.mroom-viewer').hidden, true);
  });
}

test('段の移動: 画像の拡大を閉じる途中で 401 になったら、閉じたまま戻る移動も受理も出さない', async t => {
  const { where, events, replies, release } = await moves(t, 'image');
  for (const name of ['通知B', '401', 'popstateなし']) await events[name]();
  await release();
  assert.equal(where(), 'トップ');
  assert.deepEqual(replies(), [0, 1]);
});
