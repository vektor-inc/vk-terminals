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
const SCRIPTS = ['residentRoomDelay.js', 'residentRoomModel.js', 'mobileRoomState.js', 'mobileRoomCompose.js', 'mobileRoom.js']
  .map(name => fs.readFileSync(resolveStaticFilePath(ROOT, STATIC_FILES[`/${name}`]), 'utf8'));

// 本体の rev は sha1 の 16 進 40 文字。
const rev = letter => letter.repeat(40);
// 宛先の確認の結果を左右する状態の版（形は rev と同じ）。
const PREVIEW_REV = rev('e');
const message = (seq, text = `発言 ${seq}`, extra = {}) => ({ seq, at: 1_000_000 + seq, kind: 'resident', name: 'ミナト', tone: 0, text,
  mentions: [], reply: null, replyName: null, limit: false, notes: [], waits: [], noReply: [], images: [], ...extra });
const page = (messages, { rev: revision = rev('a'), otherCount = messages.at(-1).seq, title = '相談の題' } = {}) => ({
  thread: { id: ID, title, paused: false, limitReached: false, messageCount: otherCount, otherCount, replyCount: 0 },
  agents: [{ name: 'ミナト', stopped: false }, { name: 'ソラ', stopped: false }], messages, rev: revision, previewRev: PREVIEW_REV });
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

function screen(t, { height = 500, content = 500, closeWatcher = false, search = '', step = null, app = false, expired = false, viewport = false, list, thread } = {}) {
  const dom = new JSDOM(app ? APP_HTML.replace(/<script[\s\S]*?<\/script>/g, '') : '<!DOCTYPE html><div id="list"></div><button id="room-card" hidden></button><div id="room-view" hidden></div>',
    { url: `http://localhost/${search}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  t.after(() => window.close());
  // extra は、描き直しで増減する要素の高さ。content に足して中身の高さにする。
  // covered は、題・帯・一時停止の案内が増えて表示域が縮む高さ。height から引いた値を表示域の高さにする。
  const size = { height, content, top: 0, extra: () => 0, covered: () => 0 };
  const scrollHeight = () => size.content + size.extra();
  const clientHeight = () => size.height - size.covered();
  Object.defineProperties(window.HTMLElement.prototype, {
    clientHeight: { configurable: true, get: clientHeight },
    scrollHeight: { configurable: true, get: scrollHeight },
    scrollTop: { configurable: true, get: () => size.top, set: value => { size.top = Math.max(0, Math.min(value, scrollHeight() - clientHeight())); } },
  });
  window.Element.prototype.scrollIntoView = () => {};
  // キーボードで縮む表示範囲。jsdom に無いため、求められたテストだけに入れる。
  if (viewport) Object.defineProperty(window, 'visualViewport', { configurable: true, value: Object.assign(new window.EventTarget(), { height: 700, offsetTop: 0, scale: 1 }) });
  // list・thread は、最初の取得から返したい応答があるときに渡す。
  const server = { list: list || (() => [200, threadList(2)]), thread: thread || (() => [200, page([message(1), message(2)])]) };
  server.previewRev = PREVIEW_REV;
  const requests = [];
  // 書き込みの応答。投げると、応答が届かない扱いになる。
  server.write = (route, body) => (route === 'preview' ? [200, { recipients: ['ミナト'], count: 1 }] : [200, { ok: true, seq: 3 }]);
  const writes = [];
  if (!window.crypto?.getRandomValues) Object.defineProperty(window, 'crypto', { configurable: true, value: require('node:crypto').webcrypto });
  const pane = { status: expired ? 401 : 200 };
  window.fetch = async (url, init) => {
    requests.push(String(url));
    if (!String(url).includes('/api/resident-room/')) return { status: pane.status, ok: pane.status < 300, json: async () => ({}) };
    let answer;
    if (init?.method === 'POST') {
      const route = url.split('/').pop(), sent = JSON.parse(init.body);
      writes.push({ route, ...sent });
      answer = server.write(route, sent);
    } else answer = url.includes('/threads') ? server.list(url) : server.thread(url);
    const [status, body] = await answer;
    // 宛先の確認の応答には、指定が無ければ今の版を付ける。
    const sent = String(url).endsWith('/preview') && body.recipients ? { previewRev: server.previewRev, ...body } : body;
    return { status, ok: status < 300, json: async () => JSON.parse(JSON.stringify(sent)) };
  };
  let next = null;
  // 定期更新の予約だけを控え、それ以外（履歴の移動に jsdom が使うものを含む）はそのまま動かす。
  const realTimeout = window.setTimeout.bind(window);
  window.setTimeout = (callback, ms) => {
    if (ms === 2000 || ms === 30000) { next = callback; api.delay = ms; return 0; }
    // popstate を待つのをやめる処理は、テストが giveUp で呼ぶ（並列実行の遅れで勝手に走らないようにする）。
    if (ms === 1000) { api.giveUp = callback; return -1; }
    // 前面に出た直後の待ちは、テストが endShowWait で終える。
    if (ms === 1500) { api.endShowWait = callback; return -2; }
    return ms === 10000 ? 0 : realTimeout(callback, ms);
  };
  const realClear = window.clearTimeout.bind(window);
  window.clearTimeout = id => {
    if (id === -1) api.giveUp = null;
    else if (id === -2) api.endShowWait = null;
    else realClear(id);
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
  // 「再読み込み」は、今の段の history.state を保ったまま開き直す。
  if (step) window.history.replaceState({ vktRoom: step }, '');
  // 認証切れを先に確定させる場合は、呼び出し側が startRoom を呼ぶ。
  if (!expired) startRoom();

  const $ = selector => document.querySelector(selector);
  const view = () => window.history.state?.vktRoom?.view ?? null;
  const api = {
    window, document, size, server, worker, $, view, watchers, requests, pane, startRoom, writes,
    posts: () => writes.filter(item => item.route === 'post'),
    input: () => $('.mroom-input'),
    type(text) { const input = $('.mroom-input'); input.value = text; input.dispatchEvent(new window.Event('input', { bubbles: true })); },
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

// 本文を読み残すと、ブラウザではその通信が終わらないまま残る。
for (const status of [401, 403]) {
  test(`中身を使わない ${status} の応答も、本文を読み切る`, async t => {
    const ui = screen(t);
    await until(() => !ui.$('#room-card').hidden, 'カード');
    ui.window.showAuthExpired = () => {};
    let reads = 0;
    ui.window.fetch = async () => ({ status, ok: false, text: async () => { reads += 1; return ''; } });
    await ui.tick();
    assert.equal(reads, 1);
  });
}

for (const status of [401, 403]) {
  test(`中身を使わない ${status} の応答は、本文を待たずに結果を返し、読み終えてから打ち切りのタイマーを解除する`, async t => {
    const ui = screen(t);
    await until(() => !ui.$('#room-card').hidden, 'カード');
    let expired = 0;
    ui.window.showAuthExpired = () => { expired += 1; };
    const set = ui.window.setTimeout;
    const clear = ui.window.clearTimeout;
    let cleared = false;
    ui.window.setTimeout = (callback, ms) => (ms === 10000 ? -3 : set(callback, ms));
    ui.window.clearTimeout = id => { if (id === -3) cleared = true; else clear(id); };
    let finish;
    ui.window.fetch = async () => ({ status, ok: false, text: () => new Promise(resolve => { finish = resolve; }) });
    let returned = false;
    ui.tick().then(() => { returned = true; });
    await until(() => returned, '結果');
    assert.equal(expired, status === 401 ? 1 : 0);
    assert.equal(ui.$('#room-card').hidden, status === 403);
    assert.equal(cleared, false);
    finish('');
    await until(() => cleared, 'タイマーの解除');
  });
}

// ─── 一覧のスクロール位置（issue #825）──────────────────────────────────────────
// 一覧と会話は同じ要素をスクロールする。会話を開くと末尾（1500）へ動く。
async function scrolledList(t, top) {
  const ui = screen(t, { content: 2000 });
  await until(() => !ui.$('#room-card').hidden, 'カード');
  ui.$('#room-card').click();
  await until(() => ui.$('.mroom-thread'), '一覧');
  ui.scrollTo(top);
  return ui;
}
async function backTo(ui, view) {
  ui.$('.mroom-back').click();
  await until(() => ui.view() === view, `戻った段 ${view}`);
  await settle();
}

for (const [route, open] of [
  ['一覧の行', ui => ui.$('.mroom-thread').click()],
  ['通知', ui => ui.notify({ thread: ID, seq: 1 })],
]) {
  for (const top of [0, 700]) {
    test(`${route}から会話を開いて一覧へ戻ると、離れたときの位置（${top}）に戻る`, async t => {
      const ui = await scrolledList(t, top);
      open(ui);
      await until(() => ui.bubbles().length === 2, '会話');
      ui.scrollTo(1500);
      await backTo(ui, 'list');
      assert.equal(ui.size.top, top);
    });
  }
}

test('一覧を表示したままの定期更新と、一覧への通知では、位置を動かさない', async t => {
  const ui = await scrolledList(t, 700);
  await ui.tick();
  assert.equal(ui.size.top, 700);
  ui.notify({ list: true });
  await settle();
  assert.equal(ui.size.top, 700);
});

test('トップへ戻って開き直した一覧は、先頭から表示する', async t => {
  const ui = await scrolledList(t, 700);
  await backTo(ui, null);
  ui.$('#room-card').click();
  await settle();
  assert.equal(ui.size.top, 0);
});

test('トップから通知で会話を開いて一覧へ戻ると、先頭から表示する', async t => {
  const ui = await scrolledList(t, 700);
  ui.$('.mroom-thread').click();
  await settle();
  await backTo(ui, 'list');
  await backTo(ui, null);
  ui.notify({ thread: ID, seq: 1 });
  await until(() => ui.bubbles().length === 2, '会話');
  ui.scrollTo(1500);
  await backTo(ui, 'list');
  assert.equal(ui.size.top, 0);
});

test('登録が無くなって内容を消した後の一覧は、先頭から表示する', async t => {
  const ui = await scrolledList(t, 700);
  ui.$('.mroom-thread').click();
  await until(() => ui.bubbles().length === 2, '会話');
  ui.server.list = () => [403, {}];
  await ui.tick();
  await backTo(ui, 'list');
  assert.equal(ui.size.top, 0);
});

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
  ui.endShowWait();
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

test('返事を待っている発言には、返事を書く・返事をしないのボタンを出す', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, page([message(1, '質問', { reply: 'waiting', replyName: 'ミナト' })])];
  await ui.openThread();
  assert.equal(ui.$('.mroom-note').textContent, 'あなたの返事を待っています');
  assert.deepEqual(Array.from(ui.document.querySelectorAll('.mroom-replies button'), node => node.textContent), ['ミナトに返事を書く', '返事をしない']);
  // 通知や一覧から開いただけでは、入力欄を開かない。
  assert.notEqual(ui.document.activeElement, ui.input());
  ui.$('[data-action="write"]').click();
  assert.equal(ui.input().value, '@ミナト ');
  assert.equal(ui.document.activeElement, ui.input());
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

test('拡大中に移動先を受け取ったら、すぐ受理を返し、拡大を閉じてから移動先を開く', async t => {
  const ui = screen(t);
  ui.server.thread = () => [200, withImage()];
  await ui.openThread();
  ui.$('.mroom-image').click();
  const replies = [];
  const event = new ui.window.MessageEvent('message', { data: { type: 'vkt-open-room', thread: ID, seq: 1 } });
  Object.defineProperty(event, 'ports', { value: [{ postMessage: () => replies.push(ui.view()) }] });
  ui.worker.dispatchEvent(event);
  assert.deepEqual(replies, ['image'], '戻る前に返す');
  await until(() => ui.view() === 'thread' && ui.window.history.state.vktRoom.seq === 1, '移動先');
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
    assert.equal(replies.length, 1, '受け取った時点で返す');
    await until(() => ui.view() === 'list', '一覧');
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

// 過去の分のボタンは先頭の 54px、失敗の文はその下の 38px として、発言の位置を置き直す。
function olderLayout(ui) {
  layout(ui);
  const messageRect = ui.window.Element.prototype.getBoundingClientRect;
  const errorHeight = () => (ui.$('.mroom-older-error') ? 38 : 0);
  ui.size.extra = errorHeight;
  ui.window.Element.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('mroom-older')) return { top: 10 - ui.size.top, bottom: 54 - ui.size.top };
    const rect = messageRect.call(this);
    const shift = this.dataset.seq ? errorHeight() : 0;
    return { top: rect.top + shift, bottom: rect.bottom + shift };
  };
}
async function failedOlder(t, content, height) {
  const ui = screen(t, { content, height });
  olderLayout(ui);
  const messages = [message(31, 'あ'.repeat(300)), message(32, 'い'.repeat(300))];
  ui.server.list = () => [200, threadList(32)];
  ui.server.thread = () => [200, page(messages)];
  await ui.openThread();
  const fail = () => { ui.server.thread = () => [500, {}]; ui.$('.mroom-older').click(); };
  return { ui, messages, fail };
}
const olderIdle = ui => until(() => ui.$('.mroom-older').getAttribute('aria-disabled') === 'false', '読み込みの終了');

for (const [name, content] of [['長い会話', 2000], ['末尾に近い扱いになる短い会話', 530]]) {
  test(`過去の分の読み込みに失敗しても、見えていたボタンは画面の外へ出ない（${name}）`, async t => {
    const { ui, messages, fail } = await failedOlder(t, content);
    ui.scrollTo(0);
    for (const round of ['1 回目', '押し直し']) {
      fail();
      assert.equal(ui.size.top, 0, `${round}の読み込み中`);
      await olderIdle(ui);
      assert.ok(ui.$('.mroom-older-error'));
      assert.equal(ui.size.top, 0, `${round}の失敗`);
    }
    ui.server.thread = () => [200, page([...messages, message(33, '新しい発言')], { rev: rev('b') })];
    await ui.tick();
    assert.equal(ui.bubbles().length, 3);
    assert.equal(ui.size.top, 0, '定期更新');
  });
}

test('過去の分を待つ間に下へ読み進めていたら、失敗しても読んでいる位置を動かさない', async t => {
  const { ui, fail } = await failedOlder(t, 2000);
  ui.scrollTo(0);
  fail();
  ui.scrollTo(200);
  const before = anchorTop(ui, 31);
  await olderIdle(ui);
  assert.ok(ui.$('.mroom-older-error'));
  assert.equal(anchorTop(ui, 31), before);
});

// 中身 700px・表示 200px。末尾の 48px 以内は、失敗していなければ末尾へ付いていく範囲。
for (const [name, rest] of [['末尾の 40px 手前', 40], ['ちょうど末尾', 0]]) {
  test(`過去の分を待つ間に${name}まで読み進めていたら、失敗しても読んでいる位置を動かさない`, async t => {
    const { ui, fail } = await failedOlder(t, 700, 200);
    ui.scrollTo(0);
    fail();
    ui.scrollTo(500 - rest);
    const before = anchorTop(ui, 32);
    await olderIdle(ui);
    assert.ok(ui.$('.mroom-older-error'));
    assert.equal(anchorTop(ui, 32), before);
  });
}

// 帯は 62px、一時停止の案内は 90px、2 行の題は 1 行の題より 22px 高いものとして、表示域を縮める。
function coverLayout(ui) {
  // 発言が 1 件増えるごとに、中身は 100px 高くなる。
  ui.size.extra = () => Math.max(0, ui.bubbles().length - 2) * 100;
  ui.size.covered = () => (ui.$('.mroom-banner').hidden ? 0 : 62) + (ui.$('.mroom-foot-warning') ? 90 : 0)
    + (ui.$('.mroom-title').textContent.length > 20 ? 22 : 0);
}
const paused = data => ({ ...data, thread: { ...data.thread, paused: true } });
const two = [message(1), message(2)];
const COVERS = [
  ['定期取得の失敗の帯', () => [500, {}]],
  ['一時停止の案内', () => [200, paused(page(two, { rev: rev('b') }))]],
  ['題が長くなった見出し', () => [200, page(two, { rev: rev('b'), title: 'とても長い題'.repeat(6) })]],
];
for (const [name, respond] of COVERS) {
  for (const [place, rest] of [['末尾の 40px 手前', 40], ['ちょうど末尾', 0]]) {
    test(`${place}を読んでいるときに${name}が出ても、末尾が見え続け、新着にも付いていく`, async t => {
      const ui = screen(t, { content: 2000 });
      coverLayout(ui);
      await ui.openThread();
      ui.scrollTo(1500 - rest);
      ui.server.thread = respond;
      await ui.tick();
      assert.ok(ui.size.covered() > 0);
      assert.equal(ui.size.top, 2000 - (500 - ui.size.covered()), '表示域が縮んだ後');
      ui.server.thread = () => [200, page([...two, message(3)], { rev: rev('c') })];
      await ui.tick();
      assert.equal(ui.size.top, 2100 - (500 - ui.size.covered()), '新着');
      assert.equal(ui.read(), 3);
    });
  }
}

for (const [name, respond] of COVERS.slice(0, 2)) {
  test(`途中を読んでいるときに、${name}が消えるのと新着が重なっても、末尾へ飛ばない`, async t => {
    const ui = screen(t, { content: 2000 });
    coverLayout(ui);
    await ui.openThread();
    ui.scrollTo(0);
    ui.server.thread = respond;
    await ui.tick();
    // 末尾まで 80px。案内が消えて表示域が広がると、48px 以内に入る位置。
    const top = 2000 - (500 - ui.size.covered()) - 80;
    ui.scrollTo(top);
    ui.server.thread = () => [200, page([...two, message(3)], { rev: rev('c') })];
    await ui.tick();
    assert.equal(ui.size.covered(), 0);
    assert.equal(ui.size.top, top);
    assert.equal(ui.read(), 0);
  });
}

test('過去の分の失敗の表示中に帯が出ても消えても、見えていたボタンは画面の外へ出ない', async t => {
  const { ui, messages, fail } = await failedOlder(t, 530);
  coverLayout(ui);
  ui.scrollTo(0);
  fail();
  await olderIdle(ui);
  ui.server.thread = () => [500, {}];
  await ui.tick();
  assert.equal(ui.$('.mroom-banner').hidden, false);
  assert.equal(ui.size.top, 0, '帯が出た');
  ui.server.thread = () => [200, page(messages)];
  await ui.tick();
  assert.equal(ui.$('.mroom-banner').hidden, true);
  assert.equal(ui.size.top, 0, '帯が消えた');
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
// 会話 A（ID）と会話 B。戻る移動（history.back）は控えておき、行の出来事を起こした後で 1 段ずつ進める。
// これで「移動の途中」に次の出来事を起こせる。控えた移動が届く先は、2 通りで確かめる。
//   実行時: 届いた時点の位置から 1 段戻る（仕様の順番どおりに処理するブラウザ）
//   呼出時: 呼んだ時点の 1 段前に着く（Chromium。呼んだ後に pushState しても、呼んだ時点の行き先へ移る）
// 段の先頭が「+」付きのものは、先の段（端末の「進む」で行ける段）がある状態から始める。
const MODELS = ['実行時', '呼出時'];
const OTHER = '00000000-0000-4000-8000-000000000009';

async function moves(t, from, model = '実行時') {
  // 「thread+」は、会話の段にいて、先の段（画像の拡大）がある状態。1 つ先の段まで進んでから戻って作る。
  const [base, ahead] = from.split('+');
  const start = ahead === undefined ? base : { list: 'thread', thread: 'image' }[base];
  const ui = screen(t);
  // 呼出時の行き先を求めるために、準備の操作より前から、積んだ段に番号を振り、並びと今の位置を写しておく。
  const keyOf = () => ui.window.history.state?.entry ?? 0;
  const stack = [0];
  let index = 0, entries = 0;
  const realPush = ui.window.history.pushState.bind(ui.window.history);
  ui.window.history.pushState = (state, ...rest) => {
    realPush({ ...state, entry: entries += 1 }, ...rest);
    stack.splice(index + 1, Infinity, entries);
    index += 1;
  };
  const realReplace = ui.window.history.replaceState.bind(ui.window.history);
  ui.window.history.replaceState = (state, ...rest) => realReplace(state && { ...state, entry: keyOf() }, ...rest);
  ui.window.addEventListener('popstate', () => { index = stack.indexOf(keyOf()); }, true);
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
  const travel = async move => {
    const arrived = new Promise(resolve => ui.window.addEventListener('popstate', resolve, { once: true }));
    move();
    await arrived;
    await settle();
  };
  if (ahead !== undefined) await travel(realBack);

  let held = []; // 控えた戻る移動の、呼出時の行き先
  history.back = () => { held.push((held.length ? held.at(-1) : index) - 1); };
  history.go = () => assert.fail('history.go は使わない');
  const realGo = Object.getPrototypeOf(history).go.bind(history);
  const arriveHeld = async () => {
    const target = held.shift();
    if (model === '実行時') await travel(realBack);
    // 先頭より前への戻る移動は、ブラウザと同じく何も起こさない。
    else if (target >= 0 && target !== index) await travel(() => realGo(target - index));
  };
  const release = async () => {
    for (let i = 0; held.length; i += 1) {
      assert.ok(i < 10, '戻る移動が終わらない');
      await arriveHeld();
    }
    await settle();
  };
  const giveUp = async () => {
    const run = ui.giveUp;
    ui.giveUp = null;
    run?.();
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
    端末の戻る: async () => { held = []; await travel(realBack); },
    // 端末の「進む」が、出した戻る移動より先に届いた場合（戻る移動は後で届く）。
    端末の進む: () => travel(() => history.forward()),
    // 端末の「進む」で、出した戻る移動が打ち消された場合（Chromium）。
    進むで打ち消し: async () => { held = []; await travel(() => history.forward()); },
    // 出した戻る移動が届いた後で、端末の「進む」を押した場合。
    届いてから進む: async () => { await release(); await travel(() => history.forward()); },
    // 1 秒たっても popstate が来ない場合。戻る移動は、この後で届きうる。
    時間切れ: giveUp,
    // 出した戻る移動が実行されなかった場合。
    実行されない: async () => { held = []; await giveUp(); },
    戻るが届く: release,
  };
  const where = () => {
    if (ui.$('#room-view').hidden) return 'トップ';
    const step = history.state.vktRoom;
    if (step.view === 'list') return ui.$('.mroom-banner').textContent.includes('削除されています') ? '一覧（削除の知らせ）' : '一覧';
    const name = step.thread === ID ? 'A' : 'B';
    return step.view === 'image' ? `画像${name}` : `会話${name}`;
  };
  return {
    ui, where, events, release,
    replies: () => [accepted, notified],
    // 今の画面と、そこから端末の「戻る」をトップまで押していったときの画面の並び。
    async ladder() {
      const seen = [where()];
      while (seen.at(-1) !== 'トップ') {
        assert.ok(seen.length < 8, `トップへ戻れない: ${seen}`);
        await travel(realBack);
        await release();
        seen.push(where());
      }
      return seen.join(' > ');
    },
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

// 最後の画面から「戻る」で 会話 → 一覧 → トップの順になる並び。
const downFrom = screenName => (screenName.startsWith('会話') ? [screenName, '一覧', 'トップ']
  : screenName === 'トップ' ? ['トップ'] : [screenName, 'トップ']).join(' > ');

for (const model of MODELS) {
  for (const [start, sequence, expected] of MOVES) {
    test(`段の移動（${model}）: ${start} で ${sequence.join(' → ')} の後は ${expected}`, async t => {
      const { where, events, replies, release, ladder } = await moves(t, start, model);
      for (const name of sequence) await events[name]();
      await release();
      assert.equal(where(), expected);
      const [accepted, notified] = replies();
      assert.equal(accepted, notified, 'すべての通知に受理を返す');
      assert.equal(await ladder(), downFrom(expected));
    });
  }
}

// 遅れて届く戻る移動・端末の「進む」との重なり・実行されない戻る移動。
// [始める段, 出来事, 最後の画面から「戻る」を押していった並び, 届く先の形（省略は両方）]
const DEL = '一覧（削除の知らせ）';
const A = '会話A > 一覧 > トップ';
const B = '会話B > 一覧 > トップ';
const DISTURBED = [
  // 1 秒を過ぎてから届く。待っていた通知の移動先は、届いた段で開く。
  ['list', ['‹', '時間切れ', '戻るが届く'], 'トップ'],
  ['thread', ['一覧の通知', '時間切れ', '戻るが届く'], '一覧 > トップ'],
  ['image', ['通知B', '時間切れ', '戻るが届く'], B],
  ['image', ['一覧の通知', '時間切れ', '戻るが届く'], '一覧 > トップ'],
  ['thread', ['404', '時間切れ', '戻るが届く'], `${DEL} > トップ`],
  // 実行されない。履歴は書き換えないので、段は重ならない。
  ['list', ['‹', '実行されない'], '一覧 > トップ'],
  ['thread', ['‹', '実行されない'], A],
  ['image', ['閉じる', '実行されない'], '画像A > 会話A > 一覧 > トップ'],
  ['thread', ['‹', '実行されない', '‹', '戻るが届く'], '一覧 > トップ'],
  ['thread', ['‹', '実行されない', '通知B'], B],
  // 待っている通知は、次に段に着いたときに開く。
  ['thread', ['一覧の通知', '実行されない'], A],
  ['thread', ['一覧の通知', '実行されない', '‹', '戻るが届く'], '一覧 > トップ'],
  ['image', ['通知B', '実行されない', '閉じる', '戻るが届く'], B],
  ['image', ['一覧の通知', '実行されない', '通知B', '戻るが届く'], B],
  // 待っている通知より後に画面の操作で段を開いたら、通知の移動先は開かない。
  ['thread', ['一覧の通知', '実行されない', '画像を押す'], '画像A > 会話A > 一覧 > トップ'],
  // 端末の「進む」との重なり。
  ['thread+', ['‹', '端末の進む', '戻るが届く'], A, '実行時'],
  ['thread+', ['‹', '端末の進む', '戻るが届く'], '一覧 > トップ', '呼出時'],
  ['list+', ['‹', '端末の進む', '戻るが届く'], '一覧 > トップ', '実行時'],
  ['list+', ['‹', '端末の進む', '戻るが届く'], 'トップ', '呼出時'],
  // 「進む」で戻る移動が打ち消される。
  ['thread+', ['‹', '進むで打ち消し', '時間切れ'], '画像A > 会話A > 一覧 > トップ'],
  ['thread+', ['一覧の通知', '進むで打ち消し', '戻るが届く'], '一覧 > トップ'],
  ['thread+', ['404', '進むで打ち消し', '戻るが届く'], `${DEL} > トップ`],
  // 届いた後の「進む」は、利用者の新しい操作。
  ['thread+', ['‹', '届いてから進む'], A],
  ['thread+', ['一覧の通知', '届いてから進む'], A],
];

for (const [start, sequence, expected, only] of DISTURBED) {
  for (const model of only ? [only] : MODELS) {
    test(`段の乱れ（${model}）: ${start} で ${sequence.join(' → ')} の後は ${expected}`, async t => {
      const { events, replies, ladder } = await moves(t, start, model);
      for (const name of sequence) await events[name]();
      // 「戻るが届く」が無い行は、控えた戻る移動が残っていないことが前提。
      const [accepted, notified] = replies();
      assert.equal(accepted, notified, 'すべての通知に受理を返す');
      assert.equal(await ladder(), expected);
    });
  }
}

// popstate が来なくても固まらず、次の通知を開ける（実行されなかった戻る移動の後）。
for (const [start, sequence] of [
  ['list', ['‹']], ['thread', ['‹']], ['image', ['閉じる']],
  ['thread', ['一覧の通知']], ['image', ['通知B']], ['thread', ['404']], ['image', ['404']],
]) {
  test(`段の移動: ${start} で ${sequence.join(' → ')} の戻る移動が実行されなくても、次の通知を開ける`, async t => {
    const { ui, where, events, replies, release } = await moves(t, start);
    for (const name of [...sequence, '実行されない', '通知B']) await events[name]();
    await release();
    assert.equal(where(), '会話B');
    const [accepted, notified] = replies();
    assert.equal(accepted, notified);
    assert.equal(ui.$('.mroom-viewer').hidden, true);
  });
}

test('段の移動: 画像の拡大を閉じる途中で 401 になったら、戻る移動を重ねず、待っていた移動先を URL に残す', async t => {
  const { ui, where, events, replies, release } = await moves(t, 'image');
  for (const name of ['通知B', '401', '時間切れ']) await events[name]();
  assert.equal(ui.window.location.search, `?room=${OTHER}&seq=31`);
  assert.equal(where(), 'トップ');
  // 止まった後の通知には返事をしない（Service Worker が移動先の URL で開き直す）。
  events.通知A();
  assert.deepEqual(replies(), [1, 2]);
  await release();
});

// ─── 通知を押して前面に出たときの既読（issue #825）──────────────────────────
// 会話 A（ID）を末尾まで見た状態で裏に回し、その間に A へ新着が入る。
async function hiddenWithNewMessage(t, { image = false } = {}) {
  const ui = screen(t);
  let count = 2;
  ui.server.list = () => [200, threadList(count)];
  ui.server.thread = url => {
    const id = new URL(url, 'http://localhost').searchParams.get('id');
    const length = id === ID ? count : 1;
    const body = page(Array.from({ length }, (_, i) => message(i + 1, `発言 ${i + 1}`, i ? {} : { images: [{ id: IMAGE, name: 'screen.png' }] })),
      { rev: rev(length === 3 ? 'b' : 'a') });
    body.thread.id = id;
    return [200, body];
  };
  await ui.openThread();
  assert.equal(ui.read(), 2);
  if (image) ui.$('.mroom-image').click();
  let visibility = 'visible';
  Object.defineProperty(ui.document, 'visibilityState', { configurable: true, get: () => visibility });
  ui.setVisibility = value => { visibility = value; ui.document.dispatchEvent(new ui.window.Event('visibilitychange')); };
  ui.setVisibility('hidden');
  count = 3;
  await ui.tick();
  assert.equal(ui.read(), 2, '裏にある間は進まない');
  return ui;
}

test('通知を押さずに戻ったら、少し待ってから表示中の会話の既読を進める', async t => {
  const ui = await hiddenWithNewMessage(t);
  ui.setVisibility('visible');
  await ui.tick();
  ui.scrollTo(0);
  assert.equal(ui.read(), 2, '待っている間は、定期更新とスクロールでも進めない');
  ui.endShowWait();
  assert.equal(ui.read(), 3);
});

test('戻ってすぐ画面を操作したら、移る前に表示中の会話の既読を進める', async t => {
  const ui = await hiddenWithNewMessage(t);
  ui.setVisibility('visible');
  ui.$('.mroom-back').click();
  assert.equal(ui.read(), 3);
  assert.equal(ui.endShowWait, null);
  await until(() => ui.view() === 'list', '一覧');
});

test('待っている間に裏へ回ったら、待ちを取り消して、次に戻ったときに数え直す', async t => {
  const ui = await hiddenWithNewMessage(t);
  ui.setVisibility('visible');
  ui.setVisibility('hidden');
  assert.equal(ui.endShowWait, null);
  assert.equal(ui.read(), 2);
  ui.setVisibility('visible');
  ui.endShowWait();
  assert.equal(ui.read(), 3);
});

for (const [label, target] of [['別の会話', { thread: '00000000-0000-4000-8000-000000000009', seq: 1 }], ['一覧', { list: true }]]) {
  for (const image of [false, true]) {
    test(`${image ? '画像の拡大中' : '会話'}に${label}の通知を押して戻ったら、直前の会話の新着は既読にしない`, async t => {
      const ui = await hiddenWithNewMessage(t, { image });
      ui.setVisibility('visible');
      ui.notify(target);
      await until(() => (target.list ? ui.view() === 'list' : ui.window.history.state?.vktRoom?.thread === target.thread), '移動先');
      await settle();
      assert.equal(ui.endShowWait, null, '移動先を開いたら待ちを終える');
      assert.equal(ui.read(), 2);
      // 開いた会話は、待たずに既読にする。
      if (!target.list) assert.equal(JSON.parse(ui.window.localStorage.getItem('vkt.mobileRoom.read'))[target.thread], 1);
    });
  }
}

test('移動先へ戻っている途中に待ちが終わっても、直前の会話の新着は既読にしない', async t => {
  const ui = await hiddenWithNewMessage(t, { image: true });
  const back = ui.window.history.back.bind(ui.window.history);
  ui.window.history.back = () => {};
  ui.setVisibility('visible');
  ui.notify({ list: true });
  ui.endShowWait();
  await ui.tick();
  assert.equal(ui.read(), 2);
  back();
  await until(() => ui.view() === 'thread', '会話の段');
  assert.equal(ui.read(), 2);
});

// ─── 認証切れで残した移動先（issue #825）────────────────────────────────────
const cancel = ui => ui.worker.dispatchEvent(new ui.window.MessageEvent('message', { data: { type: 'vkt-cancel-room' } }));
const threadOf = url => {
  const id = new URL(url, 'http://localhost').searchParams.get('id');
  const body = page([message(31)]);
  body.thread.id = id;
  return [200, body];
};
// [始める段, 401 までの出来事, 残る移動先の URL]
const STOPPED = [
  ['image', ['通知B'], `?room=${OTHER}&seq=31`],
  ['thread', ['一覧の通知'], '?room=list'],
  ['thread', ['‹', '通知B'], `?room=${OTHER}&seq=31`],
];

for (const model of MODELS) {
  for (const [start, sequence, search] of STOPPED) {
    test(`認証切れ（${model}）: ${start} で ${sequence.join(' → ')} → 401 の後に戻る移動が届いても、移動先の URL を保ち、開き直すと開く`, async t => {
      const { ui, events, release } = await moves(t, start, model);
      for (const name of [...sequence, '401']) await events[name]();
      assert.equal(ui.window.location.search, search);
      await release();
      assert.equal(ui.window.location.search, search);
      const reloaded = screen(t, { search, step: ui.window.history.state?.vktRoom, thread: threadOf });
      if (search === '?room=list') await until(() => reloaded.view() === 'list' && reloaded.$('.mroom-thread'), '一覧');
      else await until(() => reloaded.window.history.state.vktRoom?.thread === OTHER && reloaded.bubbles().length === 1, '会話');
      assert.equal(reloaded.$('#room-view').hidden, false);
      assert.equal(reloaded.window.location.search, '');
    });

    for (const [when, order] of [['届く前', ['cancel', 'release']], ['届いた後', ['release', 'cancel']]]) {
      test(`認証切れ（${model}）: ${start} で ${sequence.join(' → ')} → 401 の後、戻る移動が${when}にペインの通知を押したら、移動先を残さない`, async t => {
        const { ui, events, release } = await moves(t, start, model);
        for (const name of [...sequence, '401']) await events[name]();
        for (const action of order) await (action === 'cancel' ? cancel(ui) : release());
        assert.equal(ui.window.location.search, '');
      });
    }
  }
}

test('認証切れが先に確定して始めなかったページでも、ペインの通知で URL の移動先を消す', async t => {
  const ui = screen(t, { app: true, expired: true, search: `?room=${ID}&seq=1` });
  await until(() => ui.window.authExpired, '認証切れ');
  ui.startRoom();
  cancel(ui);
  assert.equal(ui.window.location.search, '');
});

// ─── Service Worker とページをつないで、通知を押す ───────────────────────────
const SW_SOURCE = fs.readFileSync(path.join(ROOT, 'renderer', 'sw.js'), 'utf8');

// clients はスマホ画面のページ役。log に focus・post・navigate・openWindow を起きた順で控える。
function notifications(clients) {
  const listeners = {}, log = [];
  const self = { location: { origin: 'http://localhost' }, addEventListener: (name, listener) => { listeners[name] = listener; },
    clients: { matchAll: async () => clients.map(client => client(log)), openWindow: async url => { log.push(`open ${url}`); } } };
  vm.runInNewContext(SW_SOURCE, { self, URL, MessageChannel, setTimeout, clearTimeout });
  const click = data => {
    let done;
    listeners.notificationclick({ notification: { data, close() {} }, waitUntil: promise => { done = promise; } });
    return done;
  };
  return { log, click };
}
// ui の画面へメッセージを届けるページ役。ui が null なら、返事をしない古いページ。
const client = (ui, { name = 'page', visibilityState = 'visible', navigate, focus } = {}) => log => {
  const page = {
    url: 'http://localhost/', visibilityState,
    focus: async () => { log.push(`focus ${name}`); await focus?.(); return page; },
    postMessage: (data, ports) => {
      log.push(`post ${data.type}`);
      if (!ui) return;
      const event = new ui.window.MessageEvent('message', { data: { ...data } });
      Object.defineProperty(event, 'ports', { value: (ports || []).map(port => ({ postMessage: reply => port.postMessage(reply) })) });
      ui.worker.dispatchEvent(event);
    },
    navigate: navigate || (async url => { log.push(`navigate ${url}`); return page; }),
  };
  return page;
};
const ROOM_B = { room: { thread: OTHER, seq: 31 } };
const URL_B = `/?room=${OTHER}&seq=31`;
const step = ui => ui.window.history.state?.vktRoom;

// 画像の拡大中の画面。戻る移動は控えて、release で届ける。
async function viewingImage(t) {
  const room = await moves(t, 'image');
  return { ...room, sw: notifications([client(room.ui)]) };
}

test('通知とページ: 拡大中に相談ルーム → ペインの順に押したら、待っていた会話を開かない', async t => {
  const { ui, where, release, sw } = await viewingImage(t);
  await sw.click(ROOM_B);
  await sw.click(null);
  await settle();
  await release();
  assert.equal(where(), '会話A');
  assert.deepEqual(sw.log, ['post vkt-open-room', 'focus page', 'post vkt-cancel-room', 'focus page']);
  assert.equal(step(ui).thread, ID);
});

test('通知とページ: ペインの通知は、開き終えた会話を残す', async t => {
  const { where, release, sw } = await viewingImage(t);
  await sw.click(ROOM_B);
  await release();
  await sw.click(null);
  await settle();
  assert.equal(where(), '会話B');
});

test('通知とページ: 移動を待つページは開き直さず、移動は後で反映する', async t => {
  const { where, events, release, sw } = await viewingImage(t);
  events.閉じる();
  await sw.click(ROOM_B);
  // 返事を待つ時間を過ぎても、navigate() も openWindow() も出さない。
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.deepEqual(sw.log, ['post vkt-open-room', 'focus page']);
  await release();
  assert.equal(where(), '会話B');
});

test('通知とページ: ページが裏にあっても、移動先を渡して前面に出す', async t => {
  const ui = screen(t);
  await until(() => !ui.$('#room-card').hidden, 'カード');
  const sw = notifications([client(ui, { visibilityState: 'hidden' })]);
  await sw.click(ROOM_B);
  await settle();
  assert.deepEqual(sw.log, ['post vkt-open-room', 'focus page']);
  assert.equal(step(ui).thread, OTHER);
});

test('通知とページ: 返事をしない古いページは、前面に出した後で移動先の URL で開き直す', async () => {
  const sw = notifications([client(null)]);
  await sw.click(ROOM_B);
  assert.deepEqual(sw.log, ['post vkt-open-room', 'focus page', `navigate ${URL_B}`]);
});

test('通知とページ: 先の navigate() が終わらなくても、次の通知はすぐ前面に出して処理する', async () => {
  const urls = [];
  const sw = notifications([client(null, { navigate: url => { urls.push(url); return new Promise(() => {}); } })]);
  sw.click({ room: { thread: ID, seq: 31 } });
  while (!urls.length) await settle();
  sw.log.length = 0;
  sw.click(ROOM_B);
  await settle();
  // 開き直している途中は、移る前のページに渡さず、前面に出してから後の移動先で開き直す。
  assert.equal(sw.log[0], 'focus page');
  while (urls.length < 2) await settle();
  assert.equal(urls[1], URL_B);
});

test('通知とページ: 対象のページが無ければ、移動先の URL で開く', async () => {
  const sw = notifications([]);
  await sw.click(ROOM_B);
  assert.deepEqual(sw.log, [`open ${URL_B}`]);
});

test('通知とページ: focus() の完了が遅れても、移動先は先に届き、直前の会話の新着は既読にしない', async t => {
  const ui = await hiddenWithNewMessage(t);
  let release;
  const focus = () => { ui.setVisibility('visible'); return new Promise(resolve => { release = resolve; }); };
  const sw = notifications([client(ui, { focus })]);
  const done = sw.click({ room: { thread: OTHER, seq: 1 } });
  await until(() => release, 'focus()');
  assert.deepEqual(sw.log, ['post vkt-open-room', 'focus page']);
  assert.equal(step(ui).thread, OTHER, 'focus() の完了前に移る');
  // focus() が終わらないうちに、前面に出た後の待ち時間が過ぎる。
  ui.endShowWait?.();
  await ui.tick();
  assert.equal(ui.read(), 2);
  release();
  await done;
  assert.equal(sw.log.length, 2, '受理の返事を使い、開き直さない');
});

// ─── 読み込み中の画面と、ペインの通知（issue #825）──────────────────────────
// openWindow() と navigate() は、finish を呼ぶまで読み込み中。読み込みが終わると、その URL で新しい画面が始まる。
// 同じ画面の後の読み込みは、前の読み込みを打ち切る。読み込み中に届いた知らせは、移る前の画面があればそこへ、無ければ読み込み後に届く。
function browser(t, { listed = true, silent = false } = {}) {
  const listeners = {}, windows = [], loads = [], log = [];
  const deliver = (ui, data, ports) => {
    const event = new ui.window.MessageEvent('message', { data: { ...data } });
    Object.defineProperty(event, 'ports', { value: (ports || []).map(port => ({ postMessage: reply => port.postMessage(reply) })) });
    ui.worker.dispatchEvent(event);
  };
  const createWindow = () => {
    const win = { ui: null, queue: [], latest: 0, silent: false };
    win.client = {
      url: 'http://localhost/', visibilityState: 'visible',
      focus: async () => { log.push('focus'); return win.client; },
      postMessage: (data, ports) => {
        if (win.silent) return;
        if (win.ui) deliver(win.ui, data, ports);
        else win.queue.push([data, ports]);
      },
      navigate: url => { log.push(`navigate ${url}`); return load(win, url); },
    };
    windows.push(win);
    return win;
  };
  const load = (win, url) => new Promise((resolve, reject) => {
    const number = win.latest += 1;
    loads.push(() => {
      if (number !== win.latest) { reject(new Error('superseded')); return; }
      win.silent = false;
      win.ui = screen(t, { search: new URL(url, 'http://localhost').search, thread: threadOf });
      win.queue.splice(0).forEach(([data, ports]) => deliver(win.ui, data, ports));
      resolve(win.client);
    });
  });
  if (silent) createWindow().silent = true;
  const self = { location: { origin: 'http://localhost' }, addEventListener: (name, listener) => { listeners[name] = listener; },
    clients: {
      matchAll: async () => windows.filter(win => listed || win.ui || win.silent).map(win => win.client),
      openWindow: url => { log.push(`open ${url}`); return load(createWindow(), url); },
    } };
  vm.runInNewContext(SW_SOURCE, { self, URL, MessageChannel, setTimeout, clearTimeout });
  return {
    windows, log, loads,
    click: data => {
      let done;
      listeners.notificationclick({ notification: { data, close() {} }, waitUntil: promise => { done = promise; } });
      return done;
    },
    async started(count) { await until(() => loads.length >= count, `読み込みの開始 ${count}`); },
    async finish() {
      await until(() => loads.length, '読み込みの開始');
      loads.shift()();
      await settle();
    },
  };
}

async function assertTop(ui) {
  await until(() => !ui.$('#room-card').hidden, 'トップ');
  assert.equal(ui.view(), null);
  assert.equal(ui.$('#room-view').hidden, true);
}
async function assertRoomB(ui) {
  await until(() => ui.view() === 'thread' && ui.bubbles().length === 1, '会話B');
  assert.equal(ui.window.history.state.vktRoom.thread, OTHER);
  assert.equal(ui.$('#room-view').hidden, false);
}
const ROOM_A = { room: { thread: ID, seq: 31 } };
// [読み込みの始まり方, browser の指定]
const LOADING = [
  ['新しく開いている途中（一覧に出ない画面）', { listed: false }],
  ['新しく開いている途中（一覧に出る画面）', { listed: true }],
  ['開き直している途中', { silent: true }],
];

for (const [label, options] of LOADING) {
  test(`${label}にペインの通知を押すと、読み込みの後はペインの画面になり、次の相談ルームの通知で会話を開く`, async t => {
    const app = browser(t, options);
    app.click(ROOM_A);
    await app.started(1);
    const focused = app.log.filter(entry => entry === 'focus').length;
    app.click(null);
    await settle();
    // 一覧に出る画面は、読み込みを待たずに前面へ出す。
    const listed = options.listed !== false;
    assert.equal(app.log.filter(entry => entry === 'focus').length, focused + (listed ? 1 : 0));
    await app.finish();
    await app.finish();
    await assertTop(app.windows[0].ui);
    await app.click(ROOM_B);
    await assertRoomB(app.windows[0].ui);
    assert.equal(app.windows.length, 1);
  });

  test(`${label}にペイン → 相談ルームの順に押すと、後の会話が開く`, async t => {
    const app = browser(t, options);
    app.click(ROOM_A);
    await app.started(1);
    app.click(null);
    await settle();
    const done = app.click(ROOM_B);
    // 開き終えた後に、返事が無ければ開き直す。
    await app.finish();
    for (let i = 0; i < 40; i += 1) {
      while (app.loads.length) await app.finish();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await done;
    await assertRoomB(app.windows[0].ui);
    assert.equal(app.windows.length, 1);
  });

  test(`${label}にペインの通知を押し、「/」へ開き直している途中で相談ルームの通知を押すと、その会話が開く`, async t => {
    const app = browser(t, options);
    app.click(ROOM_A);
    await app.started(1);
    app.click(null);
    await settle();
    await app.finish();
    await app.started(1);
    assert.equal(app.log.at(-1), 'navigate /');
    const done = app.click(ROOM_B);
    await settle();
    while (app.loads.length) await app.finish();
    for (let i = 0; i < 40; i += 1) {
      while (app.loads.length) await app.finish();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await done;
    await assertRoomB(app.windows[0].ui);
    assert.equal(app.windows.length, 1);
  });
}

test('移動先の URL へ開き直している途中で次の通知を押したら、移る前のページが返事をできても、後の会話が開く', async t => {
  const app = browser(t, { silent: true });
  app.click(ROOM_A);
  await app.started(1);
  // 移る前のページが、返事をできる状態に戻った。
  app.windows[0].silent = false;
  app.windows[0].ui = screen(t, { thread: threadOf });
  const done = app.click(ROOM_B);
  await app.started(2);
  while (app.loads.length) await app.finish();
  await done;
  await assertRoomB(app.windows[0].ui);
});

// ─── 返事（issue #826） ──────────────────────────────────────────────────────
const sendButton = ui => ui.$('.mroom-send');
const status = ui => ui.$('.mroom-send-status').textContent;
const OTHER_THREAD = '00000000-0000-4000-8000-000000000009';
const replyThread = url => {
  const id = new URL(url, 'http://localhost').searchParams.get('id');
  const body = page([message(1), message(2)]);
  return [200, { ...body, thread: { ...body.thread, id } }];
};
async function openReply(t, setup) {
  const ui = screen(t);
  ui.server.thread = replyThread;
  setup?.(ui);
  await ui.openThread();
  return ui;
}

test('返事: 送信中は押せず、二度押しても 1 回だけ送る。成功したら入力欄を空にする', async t => {
  let finish;
  const ui = await openReply(t, ui => { ui.server.write = () => new Promise(resolve => { finish = resolve; }); });
  ui.type('お願いします');
  sendButton(ui).click();
  sendButton(ui).click();
  assert.equal(sendButton(ui).textContent, '送信中…');
  assert.equal(sendButton(ui).getAttribute('aria-disabled'), 'true');
  assert.equal(ui.input().readOnly, true);
  assert.equal(ui.posts().length, 1);
  assert.deepEqual(Object.keys(ui.posts()[0]).sort(), ['requestId', 'route', 'text', 'thread']);
  finish([200, { ok: true, seq: 3 }]);
  await until(() => ui.input().value === '', '入力欄が空');
  assert.equal(sendButton(ui).textContent, '送信');
  assert.equal(status(ui), '');
});

test('返事: 本体が断ったら失敗の文を出し、書いた文を残す', async t => {
  const ui = await openReply(t, ui => { ui.server.write = () => [409, { error: 'save-failed' }]; });
  ui.type('残る文');
  sendButton(ui).click();
  await until(() => status(ui), '失敗の文');
  assert.equal(status(ui), '送信できませんでした。書いた文は残っています。もう一度送信してください。');
  assert.equal(ui.input().value, '残る文');
});

test('返事: 応答が届かないときは自動で送り直さず会話を読み直し、同じ文なら同じ番号で送る', async t => {
  const ui = await openReply(t, ui => { ui.server.write = route => { if (route === 'post') throw new Error('offline'); return [200, { recipients: [], count: 0 }]; }; });
  ui.type('届いたかもしれない文');
  const reads = () => ui.requests.filter(url => url.includes('/thread?')).length;
  const before = reads();
  sendButton(ui).click();
  await until(() => status(ui), '不明の文');
  assert.equal(status(ui), '送信できたか確認できません。先に会話を確かめ、出ていなければもう一度送信してください。');
  await until(() => reads() > before, '読み直し');
  await settle();
  assert.equal(ui.posts().length, 1, '自動では送り直さない');
  sendButton(ui).click();
  await until(() => ui.posts().length === 2 && status(ui), '2 回目');
  assert.equal(ui.posts()[1].requestId, ui.posts()[0].requestId);
  ui.type('直した文');
  sendButton(ui).click();
  await until(() => ui.posts().length === 3 && status(ui), '3 回目');
  assert.notEqual(ui.posts()[2].requestId, ui.posts()[0].requestId);
  // 欄を空にしてから書いた同じ文は、新しい発言にする。
  ui.type('');
  ui.type('直した文');
  sendButton(ui).click();
  await until(() => ui.posts().length === 4 && status(ui), '4 回目');
  assert.notEqual(ui.posts()[3].requestId, ui.posts()[2].requestId);
});

test('返事: 書いた文・カーソル・送信の状態は、定期更新と会話の切り替えをまたいで、スレッドごとに残る', async t => {
  let finish;
  const ui = await openReply(t, ui => { ui.server.write = route => (route === 'post' ? new Promise(resolve => { finish = resolve; }) : [200, { recipients: [], count: 0 }]); });
  const first = ui.input();
  ui.type('1 つ目の下書き');
  first.focus();
  first.setSelectionRange(3, 3);
  ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...body, rev: rev('b'), messages: [...body.messages, message(3)] }]; };
  await ui.tick();
  assert.equal(ui.input(), first);
  assert.equal(ui.document.activeElement, first);
  assert.deepEqual([first.value, first.selectionStart], ['1 つ目の下書き', 3]);
  sendButton(ui).click();

  ui.notify({ thread: OTHER_THREAD, seq: 1 });
  await until(() => ui.input() && ui.input() !== first, '別のスレッドの入力欄');
  assert.equal(ui.input().value, '');
  assert.equal(sendButton(ui).textContent, '送信');
  assert.notEqual(ui.document.activeElement, ui.input(), '通知から開いても入力欄にフォーカスしない');
  ui.type('2 つ目の下書き');

  ui.notify({ thread: ID, seq: 1 });
  await until(() => ui.input() === first, '元の入力欄');
  assert.equal(first.value, '1 つ目の下書き');
  assert.equal(sendButton(ui).textContent, '送信中…');
  finish([200, { ok: true, seq: 4 }]);
  await until(() => first.value === '', '送信の完了');
  ui.notify({ thread: OTHER_THREAD, seq: 1 });
  await until(() => ui.input() && ui.input() !== first, '別のスレッド');
  assert.equal(ui.input().value, '2 つ目の下書き');
});

test('返事: 改行キーでは送らない', async t => {
  const ui = await openReply(t);
  ui.type('改行する文');
  for (const init of [{ key: 'Enter' }, { key: 'Enter', metaKey: true }, { key: 'Enter', isComposing: true }]) {
    const event = new ui.window.KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
    ui.input().dispatchEvent(event);
    assert.equal(event.defaultPrevented, false);
  }
  await settle();
  assert.equal(ui.posts().length, 0);
  assert.equal(ui.input().closest('form'), null);
});

test('返事: 通信が切れたら送信を押せず、書いた文を残すと案内する', async t => {
  const ui = await openReply(t);
  ui.type('書きかけ');
  ui.server.thread = () => { throw new Error('offline'); };
  ui.server.list = () => { throw new Error('offline'); };
  await ui.tick();
  assert.equal(ui.$('.mroom-hint').textContent, 'つながると送信できます。書いた文は残っています。');
  assert.equal(sendButton(ui).getAttribute('aria-disabled'), 'true');
  sendButton(ui).click();
  await settle();
  assert.equal(ui.posts().length, 0);
  assert.equal(ui.input().value, '書きかけ');
  ui.server.thread = replyThread;
  ui.server.list = () => [200, threadList(2)];
  await ui.tick();
  assert.equal(sendButton(ui).getAttribute('aria-disabled'), 'false');
});

test('返事: 一時停止中と届けられる常駐エージェントがいないときは、入力欄の代わりに理由を出す', async t => {
  const variant = patch => url => { const [code, body] = replyThread(url); return [code, patch(body)]; };
  const paused = await openReply(t, ui => { ui.server.thread = variant(body => ({ ...body, thread: { ...body.thread, paused: true },
    messages: [message(1, '質問', { reply: 'waiting', replyName: 'ミナト' })] })); });
  assert.equal(paused.input(), null);
  assert.match(paused.$('.mroom-foot').textContent, /一時停止中です。発言は誰にも届きません。/);
  assert.equal(paused.$('[data-action="write"]'), null);
  assert.ok(paused.$('[data-action="toggle"]'));
  const none = await openReply(t, ui => { ui.server.thread = variant(body => ({ ...body, agents: [] })); });
  assert.equal(none.input(), null);
  assert.equal(none.$('.mroom-foot').textContent, '返事を届けられる常駐エージェントがいません。');
});

test('返事: 停止を確かめていない相手は「停止未確認」と出し、足せないままにする', async t => {
  const ui = await openReply(t, ui => { ui.server.thread = url => { const [code, body] = replyThread(url);
    return [code, { ...body, agents: [{ name: 'ミナト', stopped: false }, { name: 'ソラ', stopped: true, stopUnconfirmed: true }] }]; }; });
  const [, stopped] = ui.document.querySelectorAll('.mroom-to-button');
  assert.equal(stopped.textContent, '@ソラ（停止未確認）');
  stopped.click();
  assert.equal(ui.input().value, '');
});

test('返事: 宛先のボタンで @名前 を出し入れし、停止中の相手は足せない。名前は文字のまま表示する', async t => {
  const ui = await openReply(t, ui => { ui.server.thread = url => { const [code, body] = replyThread(url);
    return [code, { ...body, agents: [{ name: 'ミナト', stopped: false }, { name: '<img src=x>', stopped: true }] }]; }; });
  const [minato, stopped] = ui.document.querySelectorAll('.mroom-to-button');
  assert.equal(stopped.textContent, '@<img src=x>（停止中）');
  assert.equal(ui.document.querySelector('.mroom-to img'), null);
  stopped.click();
  assert.equal(ui.input().value, '');
  minato.click();
  assert.equal(ui.input().value, '@ミナト ');
  assert.equal(minato.getAttribute('aria-pressed'), 'true');
  await until(() => ui.$('.mroom-hint').textContent === 'ミナト に届きます。1 件が返事済みになります。', '案内');
  minato.click();
  assert.equal(ui.input().value, '');
});

test('返事: 「返事をしない」は発言の番号を指定して送り、失敗したら知らせる', async t => {
  const ui = await openReply(t, ui => {
    ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...body, messages: [message(1, '質問', { reply: 'waiting', replyName: 'ミナト' })] }]; };
    ui.server.write = () => [409, { error: 'save-failed' }];
  });
  ui.$('[data-action="toggle"]').click();
  await until(() => ui.$('.mroom-note.is-error'), '失敗の文');
  assert.deepEqual(ui.writes.filter(item => item.route === 'dismiss'), [{ route: 'dismiss', thread: ID, seq: 1, dismissed: true }]);
  assert.equal(ui.$('.mroom-note.is-error').textContent, '保存できませんでした。もう一度操作してください。');
});

test('返事: 送信が 403 になったら、書いた文を含めて内容を消し、登録の案内を出す', async t => {
  const ui = await openReply(t, ui => { ui.server.write = () => [403, { error: 'not-registered' }]; });
  ui.type('秘密の返事');
  sendButton(ui).click();
  await until(() => ui.$('.mroom-state'), '案内');
  assert.match(ui.$('.mroom-state').textContent, /この端末は登録されていない/);
  assert.equal(ui.input(), null);
});

// 本体が断った理由ごとの、画面の文と書いた文の扱い。not-registered は上の 403 のテスト、thread-not-found は下のテスト。
const KEPT = '書いた文は残っています。';
const RETRY = `送信できませんでした。${KEPT}もう一度送信してください。`;
const TOO_LONG = `送信できませんでした。文章が長すぎます。短くするか、分けて送ってください（日本語は約 2,700 文字まで）。${KEPT}`;
const UNKNOWN = '送信できたか確認できません。先に会話を確かめ、出ていなければもう一度送信してください。';
for (const [code, error, expected] of [
  [403, 'forbidden-origin', RETRY],
  [409, 'thread-full', `送信できませんでした。このスレッドには、これ以上記録できません。パソコンの相談ルームで新しい相談を始めてください。${KEPT}`],
  [413, 'payload too large', TOO_LONG],
  [409, 'message-too-large', TOO_LONG],
  [409, 'message-invalid', `送信できませんでした。空でない文章にし、制御文字や不可視の文字（ゼロ幅文字など）を含めないでください。`],
  [409, 'save-failed', RETRY],
  [409, 'thread-paused', RETRY],
  [500, 'write-failed', UNKNOWN],
]) {
  test(`返事: ${code} ${error} で断られたら、理由に合う文を出して書いた文を残す`, async t => {
    const ui = await openReply(t, ui => { ui.server.write = route => (route === 'post' ? [code, { error }] : [200, { recipients: [], count: 0 }]); });
    ui.type('残る文');
    sendButton(ui).click();
    await until(() => status(ui), '失敗の文');
    await settle();
    assert.equal(status(ui), expected);
    assert.equal(ui.input().value, '残る文');
    assert.equal(ui.$('.mroom-state'), null, '登録の案内は出さない');
  });
}

test('返事: 送信の前にスレッドが削除されていたら、一覧へ戻って削除を知らせる', async t => {
  const ui = await openReply(t, ui => { ui.server.write = route => (route === 'post' ? [404, { error: 'thread-not-found' }] : [200, { recipients: [], count: 0 }]); });
  ui.type('届かない文');
  sendButton(ui).click();
  await until(() => ui.view() === 'list', '一覧');
  await settle();
  assert.match(ui.$('.mroom-banner').textContent, /このスレッドは削除されています。/);
  assert.equal(ui.input(), null);
});

test('返事: 「返事をしない」が送信元の検査で断られても、内容と書いた文を消さない', async t => {
  const ui = await openReply(t, ui => {
    ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...body, messages: [message(1, '質問', { reply: 'waiting', replyName: 'ミナト' })] }]; };
    ui.server.write = route => (route === 'dismiss' ? [403, { error: 'forbidden-origin' }] : [200, { recipients: [], count: 0 }]);
  });
  ui.type('書きかけ');
  ui.$('[data-action="toggle"]').click();
  await until(() => ui.$('.mroom-note.is-error'), '失敗の文');
  assert.equal(ui.input().value, '書きかけ');
  assert.equal(ui.$('.mroom-state'), null);
});

test('返事: 長すぎる文は送らずに、書いた文を残して長さを案内する', async t => {
  const ui = await openReply(t);
  const long = 'あ'.repeat(2731);
  ui.type(long);
  sendButton(ui).click();
  await settle();
  assert.equal(status(ui), TOO_LONG);
  assert.equal(ui.input().value, long);
  assert.equal(ui.posts().length, 0);
});

test('返事: 届いたか分からない案内は、編集しても欄を空にしても、次に送るまで残る', async t => {
  let lost = true;
  const ui = await openReply(t, ui => { ui.server.write = route => {
    if (route !== 'post') return [200, { recipients: [], count: 0 }];
    if (lost) throw new Error('offline');
    return [200, { ok: true, seq: 3 }];
  }; });
  ui.type('届いたかもしれない文');
  sendButton(ui).click();
  await until(() => status(ui), '不明の文');
  for (const text of ['直した文', '', 'あ'.repeat(3000)]) {
    ui.type(text);
    assert.equal(status(ui), UNKNOWN, `${text.length} 文字`);
  }
  // 送らずに断る長すぎる文の案内の後も、編集すれば戻る。
  sendButton(ui).click();
  assert.equal(status(ui), TOO_LONG);
  ui.type('短くした文');
  assert.equal(status(ui), UNKNOWN);
  lost = false;
  sendButton(ui).click();
  await until(() => ui.input().value === '', '送信の完了');
  assert.equal(status(ui), '');
  ui.type('次の文');
  assert.equal(status(ui), '');
});

test('返事: 送信中と送信しましたは常設の読み上げ領域に流し、失敗は状態の要素だけで伝える', async t => {
  let finish;
  const ui = await openReply(t, ui => { ui.server.write = route => (route === 'post' ? new Promise(resolve => { finish = resolve; }) : [200, { recipients: [], count: 0 }]); });
  const live = ui.$('[aria-live]');
  const element = ui.$('.mroom-send-status');
  // 読み上げの要素は、文が無いときも隠さない。
  assert.equal(element.hidden, false);
  ui.type('お願いします');
  sendButton(ui).click();
  assert.equal(live.textContent, '送信中');
  finish([409, { error: 'save-failed' }]);
  await until(() => status(ui), '失敗の文');
  assert.equal(live.textContent, '', '失敗を二重に読み上げない');
  sendButton(ui).click();
  assert.equal(live.textContent, '送信中');
  finish([200, { ok: true, seq: 3 }]);
  await until(() => live.textContent === '送信しました', '送信しました');
  assert.equal(element.hidden, false);
});

// 下部の箱が低いと、失敗の文は送信の行の裏に出る。見えていないときだけ、箱を文の先頭まで送る。
for (const [name, statusTop, expected] of [
  ['送信の行の裏に出たら、箱を文の先頭まで送る', 460, 156],
  ['送信の行より上に全部見えていたら、箱を動かさない', 310, 0],
]) {
  test(`返事: 失敗の文が${name}`, async t => {
    const ui = await openReply(t, ui => { ui.server.write = route => (route === 'post' ? [409, { error: 'save-failed' }] : [200, { recipients: [], count: 0 }]); });
    // 箱は 300〜、送信の行は 360〜、文の高さは 40。
    const rects = { 'mroom-foot': [300, 100], 'mroom-compose-row': [360, 48], 'mroom-send-status': [statusTop, 40] };
    ui.window.Element.prototype.getBoundingClientRect = function () {
      const [top, height] = rects[this.className] || [0, 0];
      return { top, bottom: top + height };
    };
    let scrollTop = 0;
    Object.defineProperty(ui.$('.mroom-foot'), 'scrollTop', { get: () => scrollTop, set: value => { scrollTop = value; } });
    ui.type('お願いします');
    sendButton(ui).click();
    await until(() => status(ui), '失敗の文');
    assert.equal(scrollTop, expected);
  });
}

// 案内を読んだ後に箱を戻して宛先を選び直せるように、同じ案内のままなら箱を動かさない。
test('返事: 結果不明の案内が同じまま宛先や本文を変えても、箱のスクロール位置は変わらない', async t => {
  const ui = await openReply(t, ui => { ui.server.write = route => (route === 'post' ? [500, { error: 'write-failed' }] : [200, { recipients: [], count: 0 }]); });
  const rects = { 'mroom-foot': [300, 100], 'mroom-compose-row': [360, 48], 'mroom-send-status': [460, 40] };
  ui.window.Element.prototype.getBoundingClientRect = function () {
    const [top, height] = rects[this.className] || [0, 0];
    return { top, bottom: top + height };
  };
  let scrollTop = 0;
  Object.defineProperty(ui.$('.mroom-foot'), 'scrollTop', { get: () => scrollTop, set: value => { scrollTop = value; } });
  ui.type('お願いします');
  sendButton(ui).click();
  await until(() => status(ui) === UNKNOWN, '結果不明の案内');
  assert.equal(scrollTop, 156, '案内が出た時点では箱を送る');
  scrollTop = 0;
  ui.$('.mroom-to-button').click();
  ui.type('@ミナト 書き直し');
  assert.equal(status(ui), UNKNOWN);
  assert.equal(scrollTop, 0);
  // 送り直すと文がいったん消えるため、同じ結果でも案内をもう一度見せる。
  sendButton(ui).click();
  assert.equal(status(ui), '');
  await until(() => status(ui) === UNKNOWN, '2 回目の案内');
  assert.equal(scrollTop, 156);
});

const hintText = ui => ui.$('.mroom-hint').textContent;
for (const [name, change] of [
  ['宛先の状態の版だけ', body => body],
  ['要返事の件数', body => ({ ...body, thread: { ...body.thread, replyCount: 1 } })],
  ['宛先の停止状態', body => ({ ...body, agents: [{ name: 'ミナト', stopped: true }, { name: 'ソラ', stopped: false }] })],
]) {
  test(`返事: 本文を変えずに${name}が変わったら、応答が届くまで前の宛先の案内を残さない`, async t => {
    let held = null;
    const ui = await openReply(t, ui => { ui.server.write = () => (held ? new Promise(held) : [200, { recipients: ['ミナト'], count: 0 }]); });
    ui.type('@ミナト はい');
    await until(() => hintText(ui) === 'ミナト に届きます。', '最初の案内');
    // 変化の無い定期更新では、確かめ直さない。
    const previews = () => ui.writes.filter(item => item.route === 'preview').length;
    const before = previews();
    await ui.tick();
    assert.equal(previews(), before);
    assert.equal(hintText(ui), 'ミナト に届きます。');
    let answer;
    held = resolve => { answer = resolve; };
    ui.server.previewRev = rev('d');
    ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...change(body), rev: rev('b'), previewRev: rev('d') }]; };
    await ui.tick();
    assert.equal(hintText(ui), '宛先を確認しています…');
    await until(() => answer, '確かめ直し');
    answer([200, { recipients: [], count: 0 }]);
    await until(() => hintText(ui) === 'この発言は誰にも届きません。名前や停止状態を確認してください。', '新しい案内');
  });
}

test('返事: 宛先を書き換えたら、すぐに確認中にする', async t => {
  const ui = await openReply(t);
  ui.type('@ミナト はい');
  await until(() => hintText(ui) === 'ミナト に届きます。1 件が返事済みになります。', '最初の案内');
  ui.type('@ソラ はい');
  assert.equal(hintText(ui), '宛先を確認しています…');
});

// 入力欄を出せない理由ごとの、理由の文と、書きかけがあるときに足す文。
const NO_AGENTS = '返事を届けられる常駐エージェントがいません。';
const stoppedAll = [{ name: 'ミナト', stopped: true }, { name: 'ソラ', stopped: true }];
for (const [name, change, reason, draft] of [
  ['一時停止', body => ({ ...body, thread: { ...body.thread, paused: true } }),
    '一時停止中です。発言は誰にも届きません。再開は、パソコンの相談ルームの「再開する」からできます。', '書いた文は残っています。再開すると表示されます。'],
  ['往復の上限で要返事なし', body => ({ ...body, thread: { ...body.thread, limitReached: true } }),
    '常駐同士の会話は終了しました。続ける場合は、パソコンの相談ルームで新しい相談を始めてください。', '書いた文は残っています。返事を待つ発言があるときに表示されます。'],
  ['常駐エージェントが無い', body => ({ ...body, agents: [] }), NO_AGENTS, '書いた文は残っています。常駐エージェントを追加すると表示されます。'],
  ['全員停止中', body => ({ ...body, agents: stoppedAll }),
    `${NO_AGENTS}常駐エージェントはすべて停止中です。再開は、パソコンの VK Terminals からできます。`, '書いた文は残っています。常駐エージェントを再開すると表示されます。'],
]) {
  test(`返事: ${name}に変わったら、入力欄の代わりに理由を出して読み上げ、書きかけは残す`, async t => {
    const ui = await openReply(t);
    ui.type('書きかけ');
    ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...change(body), rev: rev('b') }]; };
    await ui.tick();
    assert.equal(ui.input(), null);
    assert.equal(ui.$('.mroom-foot').textContent, reason + draft);
    assert.equal(ui.$('[aria-live]').textContent, reason + draft);
    ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...body, rev: rev('c') }]; };
    await ui.tick();
    assert.equal(ui.input().value, '書きかけ');
    assert.equal(ui.$('[aria-live]').textContent, '');
  });

  test(`返事: ${name}の会話を開いたときは、書きかけの案内も読み上げもしない`, async t => {
    const ui = await openReply(t, ui => { ui.server.thread = url => { const [code, body] = replyThread(url); return [code, change(body)]; }; });
    assert.equal(ui.input(), null);
    assert.equal(ui.$('.mroom-foot').textContent, reason);
    assert.equal(ui.$('[aria-live]').textContent, '');
  });
}

test('返事: 入力欄が理由に変わるのと新着が重なっても、両方を読み上げる', async t => {
  const ui = await openReply(t);
  ui.server.thread = url => { const [code, body] = replyThread(url);
    return [code, { ...body, rev: rev('b'), thread: { ...body.thread, limitReached: true }, messages: [...body.messages, message(3, '要点の報告')] }]; };
  await ui.tick();
  assert.match(ui.$('[aria-live]').textContent, /常駐同士の会話は終了しました。.*ミナトの発言: 要点の報告/);
});

test('返事: 往復の上限でも要返事があれば、入力欄を出す', async t => {
  const ui = await openReply(t, ui => { ui.server.thread = url => { const [code, body] = replyThread(url);
    return [code, { ...body, thread: { ...body.thread, limitReached: true, replyCount: 1 } }]; }; });
  assert.ok(ui.input());
});

test('返事: 一部の常駐エージェントが停止中なら、停止中の宛先を書いても送れて、届かなかったことが会話に出る', async t => {
  const ui = await openReply(t, ui => {
    ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...body, agents: [{ name: 'ミナト', stopped: false }, { name: 'ソラ', stopped: true }] }]; };
    ui.server.write = route => (route === 'preview' ? [200, { recipients: [], count: 0 }] : [200, { ok: true, seq: 3 }]);
  });
  ui.type('@ソラ お願いします');
  await until(() => hintText(ui) === 'この発言は誰にも届きません。名前や停止状態を確認してください。', '案内');
  ui.server.thread = url => { const [code, body] = replyThread(url);
    return [code, { ...body, rev: rev('b'), messages: [...body.messages, message(3, '@ソラ お願いします', { kind: 'human', name: '利用者', notes: ['@ソラ は停止中のため届いていません'] })] }]; };
  sendButton(ui).click();
  await until(() => /停止中のため届いていません/.test(ui.text()), '届かなかった表示');
  assert.equal(ui.posts().length, 1);
});

// キーボードで表示範囲が縮むときの位置。見えている範囲は 0〜500、吹き出しの上下は差し込む。
async function openQuestion(t, bubbleTop, bubbleHeight = 80) {
  const ui = screen(t, { viewport: true });
  ui.server.thread = () => [200, page([message(1, '質問', { reply: 'waiting', replyName: 'ミナト' }), message(2, '後の発言')])];
  await ui.openThread();
  const shown = [];
  ui.window.Element.prototype.scrollIntoView = function (options) { shown.push([this.className, options.block]); };
  ui.window.Element.prototype.getBoundingClientRect = function () {
    const top = this.classList.contains('mroom-bubble') ? bubbleTop : 0;
    return { top, bottom: top + (this.classList.contains('mroom-scroll') ? 500 : bubbleHeight) };
  };
  const resize = height => {
    ui.window.visualViewport.height = height;
    ui.window.visualViewport.dispatchEvent(new ui.window.Event('resize'));
  };
  resize(700);
  return { ui, shown, resize };
}

test('返事: 質問が見えている状態で入力欄を押して範囲が縮んだら、吹き出しの末尾に合わせる', async t => {
  const { ui, shown, resize } = await openQuestion(t, 200);
  ui.input().focus();
  resize(400);
  assert.deepEqual(shown, [['mroom-bubble', 'end']]);
  // 範囲が縮まない移動や、広がるときは、合わせ直さない。
  resize(400);
  resize(700);
  assert.equal(shown.length, 1);
});

for (const type of ['pointerdown', 'touchmove', 'wheel']) {
  test(`返事: 利用者が会話を動かした（${type}）後は、範囲が縮んでも位置を戻さない`, async t => {
    const { ui, shown, resize } = await openQuestion(t, 200);
    ui.input().focus();
    resize(400);
    ui.$('.mroom-scroll').dispatchEvent(new ui.window.Event(type));
    resize(300);
    assert.equal(shown.length, 1);
  });
}

test('返事: 質問が見えていなければ、入力欄を押しても位置を合わせない', async t => {
  const { ui, shown, resize } = await openQuestion(t, 900);
  ui.input().focus();
  resize(400);
  assert.deepEqual(shown, []);
});

test('返事: 「返事を書く」で開いた場合も、吹き出しの末尾に合わせる', async t => {
  const { ui, shown, resize } = await openQuestion(t, 900);
  ui.$('[data-action="write"]').click();
  resize(400);
  assert.deepEqual(shown, [['mroom-bubble', 'end'], ['mroom-bubble', 'end']]);
});

// 端末によっては、click の前にボタンへフォーカスが移り、入力欄のフォーカスが外れる（issue #826）。
// 本文の最後の行が隠れていれば末尾に合わせる。画面の高さでは分けない。
test('返事: キーボードが出たままの画面で、ボタンへフォーカスが移ってから「返事を書く」を押しても、隠れた吹き出しを見せる', async t => {
  const { ui, shown, resize } = await openQuestion(t, 900);
  ui.input().focus();
  resize(175);
  const write = ui.$('[data-action="write"]');
  write.focus();
  assert.equal(ui.document.activeElement, write);
  assert.deepEqual(shown, []);
  write.click();
  assert.deepEqual(shown, [['mroom-bubble', 'end']]);
  // 押した質問が返事先として残り、さらに縮んでも末尾に合わせる。
  resize(140);
  assert.equal(shown.length, 2);
});

// 会話の表示域は 0〜500。余白は、吹き出しの下の余白と枠（13px）と行の高さ（22px）を差し込んで確かめる。
for (const [name, top, height, inset, moved] of [
  ['吹き出しの上端と下端がどちらも表示域の外', -100, 700, false, true],
  ['上側だけが隠れて、最後の行は見えている', -100, 400, false, false],
  ['下端が隠れている', 450, 80, false, true],
  ['吹き出し全体が上に外れている', -200, 80, false, true],
  ['下の余白だけが見えている', -70, 80, true, true],
  ['下の余白だけが隠れている', 430, 80, true, false],
]) {
  test(`返事: 「返事を書く」は、本文の最後の行が隠れているときだけ末尾に合わせる（${name}）`, async t => {
    const { ui, shown } = await openQuestion(t, top, height);
    if (inset) Object.assign(ui.$('.mroom-message.needs-reply .mroom-bubble').style, { paddingBottom: '12px', borderBottom: '1px solid', lineHeight: '22px' });
    ui.$('[data-action="write"]').click();
    assert.deepEqual(shown, moved ? [['mroom-bubble', 'end']] : []);
  });
}

// 拡大している間は、利用者が見ている位置を動かさない。
for (const [name, bubbleTop, operate] of [
  ['「返事を書く」を押し', 900, ui => ui.$('[data-action="write"]').click()],
  ['入力欄を直接押し', 200, ui => ui.input().focus()],
]) {
  test(`返事: 拡大中は${name}ても、その後に範囲が縮んでも会話を動かさない`, async t => {
    const { ui, shown, resize } = await openQuestion(t, bubbleTop);
    ui.window.visualViewport.scale = 2;
    operate(ui);
    assert.equal(ui.document.activeElement, ui.input());
    assert.deepEqual(shown, [], '押した直後');
    resize(350);
    resize(200);
    assert.deepEqual(shown, [], '範囲が縮んだ時点');
    // キーボードが出たまま拡大をやめると範囲は広がる。ここでも合わせ直さない。
    ui.window.visualViewport.scale = 1;
    resize(400);
    assert.deepEqual(shown, [], '拡大をやめた時点');
  });
}

// 宛先の確認が失敗した場合。会話の取得は、rev を送ると「変化なし」を返す。
const unchangedThread = url => (url.includes('&rev=') ? [200, { unchanged: true, rev: rev('a') }] : replyThread(url));
const previewCount = ui => ui.writes.filter(item => item.route === 'preview').length;
for (const [name, failure, thread] of [
  ['503', () => [503, { error: 'unavailable' }], unchangedThread],
  ['通信の失敗', () => { throw new Error('offline'); }, unchangedThread],
  ['503（会話の本体が返る更新）', () => [503, { error: 'unavailable' }], replyThread],
]) {
  test(`返事: 宛先の確認が ${name} で一度失敗しても、次の定期更新で確かめ直す`, async t => {
    let failed = false;
    const ui = await openReply(t, ui => {
      ui.server.thread = thread;
      ui.server.write = () => {
        if (failed) return [200, { recipients: ['ミナト'], count: 0 }];
        failed = true;
        return failure();
      };
    });
    ui.type('@ミナト はい');
    await until(() => hintText(ui) === '宛先を確認できません。', '失敗の案内');
    await ui.tick();
    await until(() => hintText(ui) === 'ミナト に届きます。', '回復した案内');
    // 確認できた結果は、変化の無い更新では使い回す。
    await ui.tick();
    await ui.tick();
    assert.equal(previewCount(ui), 2);
  });
}

test('返事: 宛先の確認が失敗し続けるときは、やり直す間隔を広げる', async t => {
  const ui = await openReply(t, ui => { ui.server.thread = unchangedThread; ui.server.write = () => [503, { error: 'unavailable' }]; });
  ui.type('@ミナト はい');
  await until(() => hintText(ui) === '宛先を確認できません。', '失敗の案内');
  const counts = [];
  for (let i = 0; i < 16; i += 1) {
    await ui.tick();
    counts.push(previewCount(ui));
    assert.equal(hintText(ui), '宛先を確認できません。', 'やり直しで表示を往復させない');
  }
  assert.deepEqual(counts, [2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 5]);
});

// 別の会話へ移った後に、前の会話の送信が終わる場合。
for (const [name, answer] of [['成功', [200, { ok: true, seq: 3 }]], ['失敗', [409, { error: 'save-failed' }]]]) {
  test(`返事: 別の会話の送信の${name}は、表示中の会話の読み上げと位置を変えない`, async t => {
    const finish = new Map();
    const ui = await openReply(t, ui => {
      ui.size.content = 1000;
      // 定期更新の描き直しで位置が動かないように、会話は「変化なし」を返す。
      ui.server.thread = unchangedThread;
      ui.server.write = (route, body) => (route === 'post' ? new Promise(resolve => { finish.set(body.thread, resolve); }) : [200, { recipients: [], count: 0 }]);
    });
    const live = ui.$('[aria-live]');
    const first = ui.input();
    ui.type('1 つ目の返事');
    sendButton(ui).click();
    assert.equal(live.textContent, '送信中');
    ui.notify({ thread: OTHER_THREAD, seq: 1 });
    await until(() => ui.input() && ui.input() !== first, '別の会話');
    await settle();
    assert.equal(live.textContent, '', '前の会話の読み上げを持ち越さない');
    ui.type('2 つ目の返事');
    sendButton(ui).click();
    assert.equal(live.textContent, '送信中');
    ui.scrollTo(460);
    finish.get(ID)(answer);
    await settle();
    await settle();
    assert.equal(live.textContent, '送信中');
    assert.equal(ui.size.top, 460);
    finish.get(OTHER_THREAD)([200, { ok: true, seq: 3 }]);
    await until(() => live.textContent === '送信しました', '表示中の会話の送信の完了');
  });
}

// 添付画像のある会話。拡大中の読み上げを確かめる。
const imageThread = url => { const [code, body] = replyThread(url);
  return [code, { ...body, messages: [message(1, '画像', { images: [{ id: IMAGE, name: 'screen.png' }] }), message(2)] }]; };
async function openImage(ui) {
  ui.$('.mroom-image').click();
  await settle();
  assert.equal(ui.view(), 'image');
}
async function closeImage(ui) {
  ui.escape();
  await until(() => ui.view() === 'thread', '会話に戻る');
}

for (const [name, answer, failure] of [['成功', [200, { ok: true, seq: 3 }], ''], ['失敗', [409, { error: 'save-failed' }], RETRY]]) {
  test(`返事: 画像の拡大中に送信が${name}しても読み上げず、会話に戻ると結果が見える`, async t => {
    let finish;
    const ui = await openReply(t, ui => {
      ui.server.thread = imageThread;
      ui.server.write = route => (route === 'post' ? new Promise(resolve => { finish = resolve; }) : [200, { recipients: [], count: 0 }]);
    });
    const live = ui.$('[aria-live]');
    ui.type('お願いします');
    sendButton(ui).click();
    assert.equal(live.textContent, '送信中');
    await openImage(ui);
    assert.equal(live.textContent, '', '拡大するときに前の読み上げを消す');
    finish(answer);
    await settle();
    await settle();
    assert.equal(live.textContent, '');
    await closeImage(ui);
    assert.equal(live.textContent, '');
    assert.equal(status(ui), failure);
    assert.equal(ui.input().value, failure ? 'お願いします' : '');
  });
}

test('返事: 画像の拡大中に入力欄が理由に変わったら、会話に戻ってから読み上げる', async t => {
  const ui = await openReply(t, ui => { ui.server.thread = imageThread; });
  await openImage(ui);
  ui.server.thread = url => { const [code, body] = imageThread(url); return [code, { ...body, rev: rev('b'), thread: { ...body.thread, paused: true } }]; };
  await ui.tick();
  const live = ui.$('[aria-live]');
  assert.equal(live.textContent, '');
  await closeImage(ui);
  assert.match(live.textContent, /^一時停止中です。/);
});

// 会話の取得のたびに版が変わる（新しい発言が続く）場合。
function changingThread(ui) {
  let version = 0;
  return url => {
    const [code, body] = replyThread(url);
    version += 1;
    ui.server.previewRev = version.toString(16).padStart(40, '1');
    return [code, { ...body, rev: version.toString(16).padStart(40, '0'), previewRev: ui.server.previewRev }];
  };
}
async function failingPreview(t) {
  const ui = await openReply(t, ui => { ui.server.write = () => [503, { error: 'unavailable' }]; });
  ui.type('@ミナト はい');
  await until(() => hintText(ui) === '宛先を確認できません。', '失敗の案内');
  return ui;
}

test('返事: 宛先の確認が失敗し続ける間は、会話の版が変わっても待ちを引き継ぐ', async t => {
  const ui = await failingPreview(t);
  ui.server.thread = changingThread(ui);
  const counts = [];
  for (let i = 0; i < 8; i += 1) {
    await ui.tick();
    counts.push(previewCount(ui));
    assert.equal(hintText(ui), '宛先を確認できません。');
  }
  assert.deepEqual(counts, [2, 2, 3, 3, 3, 3, 4, 4]);
});

test('返事: 宛先の確認の失敗中でも、本文の編集はすぐ確かめる', async t => {
  const ui = await failingPreview(t);
  ui.server.thread = changingThread(ui);
  await ui.tick();
  await ui.tick();
  ui.server.write = () => [200, { recipients: ['ソラ'], count: 0 }];
  ui.type('@ソラ はい');
  await until(() => hintText(ui) === 'ソラ に届きます。', '編集後の案内');
});

test('返事: 宛先の確認の失敗中でも、本体に聞かずに決まる案内と通信切れ・回復は待たずに反映する', async t => {
  const ui = await openReply(t, ui => {
    ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...body, thread: { ...body.thread, replyCount: 1 } }]; };
    ui.server.write = () => [503, { error: 'unavailable' }];
  });
  ui.type('はい');
  await until(() => hintText(ui) === '宛先を確認できません。', '失敗の案内');
  ui.server.thread = changingThread(ui);
  await ui.tick();
  assert.equal(hintText(ui), 'この発言には @名前 がないため、誰にも届きません。');
  ui.type('@ミナト はい');
  await until(() => hintText(ui) === '宛先を確認できません。', '再び失敗');
  ui.server.thread = () => { throw new Error('offline'); };
  await ui.tick();
  assert.equal(hintText(ui), 'つながると送信できます。書いた文は残っています。');
  ui.server.write = () => [200, { recipients: ['ミナト'], count: 0 }];
  ui.server.thread = changingThread(ui);
  await ui.tick();
  await until(() => hintText(ui) === 'ミナト に届きます。', '回復後の案内');
});

test('返事: 宛先の状態と違う版の応答は出さず、次の会話の取得で確かめ直す', async t => {
  const ui = await failingPreview(t);
  const answers = [];
  ui.server.write = () => new Promise(resolve => { answers.push(resolve); });
  ui.server.thread = changingThread(ui);
  await ui.tick();
  await until(() => answers.length === 1, 'やり直し');
  await ui.tick();
  assert.equal(previewCount(ui), 2, 'やり直しの応答を待つ間は、重ねて確かめない');
  answers[0]([200, { recipients: ['ミナト'], count: 0, previewRev: PREVIEW_REV }]);
  await settle();
  assert.equal(hintText(ui), '宛先を確認しています…');
  await ui.tick();
  await until(() => answers.length === 2, '確かめ直し');
  answers[1]([200, { recipients: [], count: 0 }]);
  await until(() => hintText(ui) === 'この発言は誰にも届きません。名前や停止状態を確認してください。', '新しい案内');
});

test('返事: 宛先に関係しない更新が続いても、確認の結果を出して確かめ直さない', async t => {
  let answer;
  const ui = await openReply(t, ui => { ui.server.write = () => new Promise(resolve => { answer = resolve; }); });
  ui.type('@ミナト はい');
  await until(() => answer, '確認');
  for (const letter of ['b', 'c', 'd']) {
    ui.server.thread = url => { const [code, body] = replyThread(url); return [code, { ...body, rev: rev(letter), messages: [...body.messages, message(3, letter)] }]; };
    await ui.tick();
  }
  answer([200, { recipients: ['ミナト'], count: 0 }]);
  await until(() => hintText(ui) === 'ミナト に届きます。', '案内');
  await ui.tick();
  assert.equal(previewCount(ui), 1);
});

// ─── 送信と位置 ───
// 送信を押した時点で 1 回だけ末尾へ動かし、送信の結果では動かさない。その後は末尾の近くの追従だけ。
// 表示域は 500、中身は 1000（末尾は 500）。100 にいる状態から送る。
// 会話は 2 番から（「さらに前を読み込む」が出る）。2 番には添付画像がある。
const sentThread = (last, letter, from = 2) => url => { const [code, body] = replyThread(url);
  if (url.includes('&before=')) return [code, { ...body, messages: [message(from - 1)] }];
  return [code, { ...body, rev: rev(letter),
    // 3 番は、送った返事の番号（利用者の発言）。
    messages: Array.from({ length: last - from + 1 }, (_, i) => message(from + i, `発言 ${from + i}`,
      from + i === 3 ? { kind: 'human', name: '利用者' } : i ? {} : { images: [{ id: IMAGE, name: 'screen.png' }] })) }]; };
async function openSending(t, { from = 2, last = 2 } = {}) {
  const finishes = [];
  const ui = await openReply(t, ui => {
    ui.size.content = 1000;
    ui.server.thread = sentThread(last, 'a', from);
    ui.server.write = route => (route === 'post' ? new Promise(resolve => { finishes.push(resolve); }) : [200, { recipients: [], count: 0 }]);
  });
  const send = () => { ui.type('お願いします'); sendButton(ui).click(); };
  const finish = async (answer = [200, { ok: true, seq: 3 }]) => { finishes.shift()(answer); await settle(); await settle(); };
  // 自分の発言が描かれると、中身が 100 増えて末尾は 600 になる。
  ui.size.extra = () => (ui.document.querySelectorAll('.mroom-bubble').length > 1 ? 100 : 0);
  ui.scrollTo(100);
  return { ui, send, finish };
}
// 自分の発言（3 番）を定期更新で届け、位置を返す。
async function deliver(ui) {
  ui.server.thread = sentThread(3, 'b');
  await ui.tick();
  assert.equal(ui.document.querySelectorAll('.mroom-message.is-human').length, 1, '利用者の吹き出し');
  return ui.size.top;
}
const OUTCOMES = [
  ['成功', [200, { ok: true, seq: 3 }]],
  ['失敗', [409, { error: 'save-failed' }]],
  ['結果不明', [503, { error: 'unavailable' }]],
];

test('返事: 位置: 途中を読んでいて送信を押すと、応答を待たずに末尾へ動く', async t => {
  const { ui, send } = await openSending(t);
  send();
  assert.equal(ui.size.top, 500);
});

for (const [name, answer] of OUTCOMES) {
  test(`返事: 位置: 送信の後に離れた位置まで読み返したら、${name}でも発言の取得でも動かさない`, async t => {
    const { ui, send, finish } = await openSending(t);
    send();
    ui.scrollTo(100);
    await finish(answer);
    assert.equal(ui.size.top, 100, '応答');
    assert.equal(await deliver(ui), 100, '発言の取得');
  });
}

test('返事: 位置: 送信の後に何もしなければ、自分の発言を取得した後も末尾にいる', async t => {
  const { ui, send, finish } = await openSending(t);
  send();
  await finish();
  assert.equal(await deliver(ui), 600);
});

// 送信中に画面を移って戻る操作。戻った先で離れた位置を読んでいれば、送信の結果では動かない。
const AWAY = [
  ['一覧へ戻って開き直す', async ui => {
    ui.escape();
    await until(() => ui.view() === 'list' && ui.$('.mroom-thread'), '一覧');
    ui.$('.mroom-thread').click();
    await until(() => ui.input() && ui.bubbles().length, '開き直し');
  }],
  ['通知から開き直す', async ui => {
    ui.notify({ thread: ID, seq: 2 });
    await until(() => ui.bubbles().length, '開き直し');
  }],
  ['画像を開いて閉じる', async ui => { await openImage(ui); await closeImage(ui); }],
];
for (const [name, away] of AWAY) {
  for (const [outcome, answer] of OUTCOMES) {
    test(`返事: 位置: 送信中に${name}と、${outcome}でも発言の取得でも位置を変えない`, async t => {
      const { ui, send, finish } = await openSending(t);
      send();
      await away(ui);
      await settle();
      ui.scrollTo(100);
      await finish(answer);
      assert.equal(ui.size.top, 100, '応答');
      assert.equal(await deliver(ui), 100, '発言の取得');
    });
  }
}

// 末尾の近くにいる理由は問わない（PR #830 の追従のまま）。
test('返事: 位置: 送信中に開き直して末尾にいれば、自分の発言の取得に付いていく', async t => {
  const { ui, send, finish } = await openSending(t);
  send();
  await AWAY[0][1](ui);
  ui.scrollTo(500);
  await finish();
  assert.equal(await deliver(ui), 600);
});

for (const [name, answer] of OUTCOMES.slice(1)) {
  test(`返事: 位置: ${name}の後の再送でも、押した時点で末尾へ動く`, async t => {
    const { ui, send, finish } = await openSending(t);
    send();
    ui.scrollTo(100);
    await finish(answer);
    assert.equal(ui.size.top, 100);
    send();
    assert.equal(ui.size.top, 500);
  });
}

test('返事: 位置: 結果不明の再送で古い番号が返っても動かさない', async t => {
  const { ui, send, finish } = await openSending(t, { from: 31, last: 60 });
  send();
  await finish([503, { error: 'unavailable' }]);
  send();
  ui.scrollTo(100);
  await finish([200, { ok: true, seq: 3 }]);
  assert.equal(ui.size.top, 100);
  ui.server.thread = sentThread(61, 'b', 31);
  await ui.tick();
  assert.equal(ui.size.top, 100);
});

for (const [name, text] of [['空の文', '  '], ['長すぎる文', 'あ'.repeat(4001)]]) {
  test(`返事: 位置: ${name}で送らなかったときは動かさない`, async t => {
    const { ui } = await openSending(t);
    ui.type(text);
    sendButton(ui).click();
    await settle();
    assert.equal(ui.posts().length, 0);
    assert.equal(ui.size.top, 100);
  });
}

// 末尾の近く（35px 手前）まで読み返した後は、高さが変わらない更新では動かさない。
const unchangedAs = thread => url => (url.includes('&rev=') ? [200, { unchanged: true, rev: url.match(/&rev=([^&]+)/)[1] }] : thread(url));

test('返事: 位置: 末尾の近くまで読み返したら、短い文の送信の成功では動かさない', async t => {
  const { ui, send, finish } = await openSending(t);
  ui.server.thread = unchangedAs(sentThread(2, 'a'));
  send();
  ui.scrollTo(465);
  await finish();
  assert.equal(ui.input().value, '');
  assert.equal(ui.size.top, 465);
});

for (const [name, answer] of OUTCOMES) {
  test(`返事: 位置: 送信中に一時停止して入力欄が外れたら、${name}でも末尾の近くの位置を動かさない`, async t => {
    const { ui, send, finish } = await openSending(t);
    send();
    const paused = url => { const [code, body] = sentThread(2, 'c')(url);
      return [code, { ...body, thread: { ...body.thread, paused: true } }]; };
    ui.server.thread = paused;
    await ui.tick();
    assert.equal(ui.input(), null, '入力欄が外れる');
    ui.server.thread = unchangedAs(paused);
    ui.scrollTo(465);
    await finish(answer);
    assert.equal(ui.size.top, 465);
  });
}

test('返事: 位置: 発言も高さも変わらない描き直しでは、末尾の近くの位置を動かさない', async t => {
  const { ui } = await openSending(t);
  ui.scrollTo(465);
  ui.server.thread = sentThread(2, 'b');
  await ui.tick();
  assert.equal(ui.size.top, 465);
});

// 入力欄は 1 行 40、改行ごとに 20 高くなり、その分だけ会話の表示域が縮む。状態の文は 30。
// 高さを読むと、ブラウザと同じように、その時点の表示域で位置が詰められる。
async function openGrowing(t) {
  const opened = await openSending(t);
  const { ui } = opened;
  const input = ui.input();
  ui.size.covered = () => (parseInt(input.style.height, 10) || 40) - 40 + (status(ui) ? 30 : 0);
  Object.defineProperty(input, 'scrollHeight', { configurable: true, get: () => {
    ui.size.top = Math.min(ui.size.top, ui.size.content + ui.size.extra() - (ui.size.height - ui.size.covered()));
    return 38 + 20 * (input.value.split('\n').length - 1);
  } });
  const end = () => ui.size.content + ui.size.extra() - (ui.size.height - ui.size.covered());
  return { ...opened, end };
}

test('返事: 位置: 複数行の返事で入力欄の高さが変わる間は、末尾を見せ続ける', async t => {
  const { ui, finish, end } = await openGrowing(t);
  ui.scrollTo(465);
  ui.type('1\n2\n3\n4\n5');
  assert.equal(ui.size.covered(), 80);
  assert.equal(ui.size.top, end(), '入力欄が伸びる');
  sendButton(ui).click();
  assert.equal(ui.size.top, end(), '送信');
  ui.scrollTo(end() - 35);
  await finish();
  assert.equal(ui.size.covered(), 0);
  assert.equal(ui.size.top, end(), '入力欄が戻る');
});

for (const back of [0, 35, 60]) {
  test(`返事: 位置: 入力欄の高さが変わらない編集では、末尾から ${back}px の位置を動かさない`, async t => {
    const { ui, end } = await openGrowing(t);
    ui.type('1\n2\n3\n4\n5');
    ui.scrollTo(end() - back);
    ui.type('1\n2\n3\n4\n5 追記');
    assert.equal(ui.size.top, end() - back);
  });
}

test('返事: 位置: 失敗の文で高さが変わるときは、末尾を見せ続ける', async t => {
  const { ui, send, finish, end } = await openGrowing(t);
  send();
  ui.scrollTo(465);
  await finish(OUTCOMES[1][1]);
  assert.equal(ui.size.covered(), 30);
  assert.equal(ui.size.top, end());
});

test('返事: 位置: 表示範囲の移動だけでは動かさず、縮むときは末尾を見せ続ける', async t => {
  const ui = screen(t, { viewport: true, content: 1000 });
  ui.server.thread = replyThread;
  await ui.openThread();
  const viewport = ui.window.visualViewport;
  ui.size.covered = () => (ui.$('#room-view').style.height === '400px' ? 100 : 0);
  ui.scrollTo(465);
  viewport.dispatchEvent(new ui.window.Event('scroll'));
  assert.equal(ui.size.top, 465);
  viewport.height = 400;
  viewport.dispatchEvent(new ui.window.Event('resize'));
  assert.equal(ui.size.top, 600);
});

// 「返事を書く」の返事先は、送信を押した時点で解除する。
for (const [name, answer] of OUTCOMES) {
  test(`返事: 送信の後に表示範囲が縮んでも、質問へ戻さない（${name}）`, async t => {
    const { ui, shown, resize } = await openQuestion(t, 900);
    let finish;
    ui.server.write = route => (route === 'post' ? new Promise(resolve => { finish = resolve; }) : [200, { recipients: [], count: 0 }]);
    ui.$('[data-action="write"]').click();
    shown.length = 0; // 押した直後の移動は数えず、範囲が縮んだときの移動だけを見る。
    resize(400);
    assert.equal(shown.length, 1);
    ui.type('@ミナト はい');
    sendButton(ui).click();
    resize(350);
    finish(answer);
    await settle();
    await settle();
    resize(300);
    assert.equal(shown.length, 1);
  });
}

// ─── 「返事をしない」「要返事に戻す」の結果 ───
for (const [label, before, after] of [['返事をしない', 'waiting', 'dismissed'], ['要返事に戻す', 'dismissed', 'waiting']]) {
  const threadOf = (reply, letter) => url => { const [code, body] = replyThread(url);
    return [code, { ...body, rev: rev(letter), messages: [message(1, '質問', { reply, replyName: 'ミナト' })] }]; };
  const failure = ui => ui.$('.mroom-note.is-error');
  async function toggle(t) {
    let finish;
    const ui = await openReply(t, ui => {
      ui.server.thread = threadOf(before, 'a');
      ui.server.write = () => new Promise((resolve, reject) => { finish = { resolve, reject }; });
    });
    ui.$('[data-action="toggle"]').click();
    await settle();
    return { ui, finish };
  }

  test(`返事: 「${label}」が画面に反映された後に応答が途切れても、失敗は出さない`, async t => {
    const { ui, finish } = await toggle(t);
    ui.server.thread = threadOf(after, 'b');
    await ui.tick();
    finish.reject(new Error('offline'));
    await settle();
    await settle();
    assert.equal(failure(ui), null);
  });

  test(`返事: 「${label}」の応答が途切れた後の取得で反映されていたら、失敗の表示を消す`, async t => {
    const { ui, finish } = await toggle(t);
    finish.reject(new Error('offline'));
    await until(() => failure(ui), '失敗の文');
    ui.server.thread = threadOf(after, 'b');
    await ui.tick();
    assert.equal(failure(ui), null);
  });

  test(`返事: 「${label}」を本体が断ったら、状態が同じになっても失敗の表示を残す`, async t => {
    const { ui, finish } = await toggle(t);
    ui.server.thread = threadOf(after, 'b');
    await ui.tick();
    finish.resolve([409, { error: 'save-failed' }]);
    await until(() => failure(ui), '失敗の文');
    await ui.tick();
    assert.ok(failure(ui));
  });
}
