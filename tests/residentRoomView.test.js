const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createResidentRoom } = require('../utils/residentRoom');
const { createRefreshQueue, create } = require('../renderer/residentRoomView');
const { createFocusTrapStack } = require('../renderer/focusTrap');

test('通知をまとめ、読み取り中は重ねず、最後に一度だけ取り直す', async () => {
  const scheduled = []; let calls = 0, finish;
  const request = createRefreshQueue(() => { calls++; return new Promise(resolve => { finish = resolve; }); }, fn => scheduled.push(fn));
  request(); request(); request(); assert.equal(scheduled.length, 1);
  const run = scheduled.shift()(); request(); request(); assert.equal(calls, 1); assert.equal(scheduled.length, 0);
  finish(); await run; assert.equal(scheduled.length, 1);
  const again = scheduled.shift()(); assert.equal(calls, 2); finish(); await again;
});

// IPC の応答順序と入力の保持を、ブラウザに依存せず確認する。
function fixture(saved = null, overrides = {}) {
  const nodes = [];
  const doc = { activeElement: null, createElement(tag) {
    const node = { tag, className: '', textContent: '', children: [], attrs: {}, dataset: {}, style: {}, listeners: {}, value: '', hidden: false,
      classList: { add() {}, remove() {}, toggle(name, force) { (node.toggled ||= {})[name] = force; } },
      contains(target) { return this === target || this.children.some(child => child.contains(target)); },
      get childNodes() { return [...this.children]; },
      append(...items) { for (const item of items) { if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(n => n !== item); item.parentNode = this; this.children.push(item); } },
      prepend(item) { item.parentNode = this; this.children.unshift(item); },
      replaceChildren(...items) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...items); },
      getAttribute(k) { return this.attrs[k]; },
      insertBefore(item, before) {
        if (before != null && before.parentNode !== this) throw new DOMException('Reference is not a child', 'NotFoundError');
        if (item === before) return item;
        if (item.parentNode) item.parentNode.children = item.parentNode.children.filter(n => n !== item);
        item.parentNode = this;
        const i = this.children.indexOf(before); this.children.splice(i < 0 ? this.children.length : i, 0, item);
        return item;
      },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(n => n !== this); this.parentNode = null; },
      setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; },
      addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); },
      scrollIntoView() { this.scrolled = true; },
      clientTop: 0,
      getBoundingClientRect() { return { top: this.parentNode?.className === 'resident-room-messages' ? this.parentNode.children.indexOf(this) * 100 - (this.parentNode.scrollTop || 0) : 0 }; },
      focus(options) { this.focusOptions = options; this.focusCalls = (this.focusCalls || 0) + 1; doc.activeElement = this; },
      querySelectorAll(selector) {
        const matches = [];
        for (const child of this.children) {
          if (selector === 'button' ? child.tag === 'button' : child.attrs['aria-current'] === 'true') matches.push(child);
          matches.push(...child.querySelectorAll(selector));
        }
        return matches;
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      async fire(k, event = {}) { for (const fn of this.listeners[k] || []) await fn(event); },
    }; nodes.push(node); return node;
  } };
  doc.defaultView = overrides.defaultView;
  doc.body = doc.createElement('body');
  const pending = [], handlers = {}, sent = []; let ticks = 0, cleared = 0, intervalCallback;
  const view = create({ document: doc, ipc: { send: (name, value) => sent.push({ name, value }), on: (name, fn) => { handlers[name] = fn; }, invoke: (name, value) => name === 'resident-room:preview' ? Promise.resolve(overrides.preview ? overrides.preview(value) : { ok: true, recipients: [], count: 0 }) : new Promise(resolve => pending.push({ name, value, resolve })) },
    escapeLayers: { register: () => () => {} },
    focusTraps: { activate: (_dialog, { initialFocus }) => { initialFocus.focus(); return () => {}; } },
    storage: { getItem() { return saved; }, setItem() {} }, onOpen() {}, onHide() {}, confirmDelete: async () => true,
    setInterval(fn) { intervalCallback = fn; ticks++; return ticks; }, clearInterval() { cleared++; }, ...overrides,
  });
  return { view, nodes, pending, handlers, sent, doc, tick: () => intervalCallback(), counters: () => ({ ticks, cleared }) };
}

test('画像の読み込み中にスレッドを切り替えても、取り込み先と文章の下書きを保持する', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  const input = f.nodes.find(n => n.tag === 'textarea');
  let finish;
  const file = { name: 'screen.png', size: 10, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) };
  let prevented = false;
  await input.fire('paste', { clipboardData: { getData: () => '', files: [file] }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(f.nodes.find(n => n.tag === 'button' && n.textContent === '送信').attrs['aria-disabled'], 'true');
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click'); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  input.value = 'Bの下書き'; await input.fire('input');
  finish(new ArrayBuffer(10)); await pause();
  const pending = f.pending.find(item => item.name === 'resident-room:attachment-import');
  f.pending.splice(f.pending.indexOf(pending), 1);
  assert.equal(pending.value.thread, 'a');
  pending.resolve({ ok: true, attachment: { id: 'image-a', name: 'screen.png', thumbnail: 'data:image/png;base64,AA==' } }); await pause();
  assert.equal(input.value, 'Bの下書き');
  await f.nodes.find(n => n.dataset.threadId === 'a').fire('click'); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  assert.ok(f.nodes.some(n => n.tag === 'button' && n.attrs['aria-label'] === '画像1（screen.png）の添付を取り消す'));
});
const pause = () => new Promise(resolve => setTimeout(resolve, 110));
test('表示中だけ5秒の再確認を持ち、閉じた後の読み取りは画面へ反映しない', async () => {
  const f = fixture(); f.view.setVisible(true); f.view.setVisible(true);
  assert.equal(f.counters().ticks, 1);
  await pause(); assert.equal(f.pending[0].name, 'resident-room:list');
  f.view.setVisible(false); assert.equal(f.counters().cleared, 1);
  f.pending.shift().resolve({ ok: true, threads: [] }); await pause();
  const latest = f.pending.shift(); latest.resolve({ ok: true, threads: [] }); await pause();
  assert.equal(f.nodes.some(n => n.textContent === 'まだ相談はありません。常駐エージェントに相談してほしいことを、@名前 を付けて書き込むと、スレッドが始まります。'), false);
});
test('変換中の送信キーを無視し、Enter単独は改行に任せる', async () => {
  const f = fixture(); const input = f.nodes.find(n => n.tag === 'textarea'); let prevented = 0;
  for (const event of [{ key: 'Enter' }, { key: 'Enter', ctrlKey: true, isComposing: true }, { key: 'Enter', metaKey: true, keyCode: 229 }]) {
    await input.fire('keydown', { ...event, preventDefault() { prevented++; }, stopPropagation() {} });
  }
  assert.equal(prevented, 0);
  await pause(); f.pending.shift().resolve({ ok: true, threads: [] });
});

const thread = (id, text = id) => ({ id, title: id, messages: [{ seq: 1, at: 1, author: { kind: 'resident', name: id }, text, mentions: [] }], deliveries: [] });
const listing = { ok: true, threads: ['a', 'b'].map(id => ({ id, title: id, updatedAt: 1, messageCount: 1 })), corrupt: [], unavailable: [] };
async function answer(f, name, response) {
  const item = f.pending.shift(); assert.equal(item?.name, name); item.resolve(response); await pause();
}
test('選択変更を追い越した古い本文は描画せず、後から選んだ本文を表示する', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  assert.equal(f.pending[0].value, 'a');
  const target = f.nodes.find(n => n.dataset.threadId === 'b'); await target.fire('click');
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a', '古い応答') });
  assert.equal(f.nodes.some(n => n.textContent === '古い応答'), false);
  await answer(f, 'resident-room:list', listing);
  assert.equal(f.pending[0].value, 'b');
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b', '新しい応答') });
  assert.equal(f.nodes.some(n => n.textContent === '新しい応答'), true);
  f.view.setVisible(false);
});
test('投稿の応答待ちに別スレッドへ移っても、別の下書きを消さない', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = 'Aへの下書き'; await input.fire('input');
  const posted = f.nodes.find(n => n.tag === 'button' && n.textContent === '送信').fire('click');
  const post = f.pending.shift(); assert.equal(post.name, 'resident-room:post');
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click'); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  input.value = 'Bへの下書き'; await input.fire('input');
  post.resolve({ ok: true, thread: 'a', seq: 2 }); await posted;
  assert.equal(input.value, 'Bへの下書き');
  f.view.setVisible(false); await pause();
  await answer(f, 'resident-room:list', listing);
});

test('#817 外から一時停止されたスレッドは入力欄の代わりに案内と再開ボタンを出し、再開で下書きが戻る', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '残したい文章'; await input.fire('input'); input.focus();
  await refreshThread(f, listing, { ...thread('a'), stopped: true, limitReached: true, maxRounds: 10 });
  const bar = byClass(f, 'resident-room-paused'), form = f.nodes.find(n => n.tag === 'form');
  assert.equal(form.hidden, true);
  assert.equal(bar.hidden, false);
  assert.equal(bar.children[0].textContent, '一時停止中です。発言は誰にも届きません。');
  assert.equal(bar.children[1].textContent, '再開する');
  assert.equal(f.doc.activeElement, bar.children[1]);
  assert.equal(byClass(f, 'resident-room-band').hidden, true, '上限より一時停止を優先する');
  assert.equal(input.value, '残したい文章');
  assert.equal(f.nodes.filter(n => n.tag === 'article').length, 1, '更新で発言ノードを作り直さない');
  await refreshThread(f, listing, { ...thread('a'), limitReached: true, maxRounds: 10, stopped: false });
  assert.equal(bar.hidden, true);
  assert.equal(byClass(f, 'resident-room-band').hidden, false, '再開後は上限の表示へ戻す');
  f.view.setVisible(false);
});

const actionItems = f => f.nodes.filter(n => n.tag === 'button' && n.className.startsWith('resident-room-action-item'));
const actionsToggle = f => f.nodes.find(n => n.tag === 'button' && n.attrs['aria-label'] === 'スレッドの操作');
test('#817 メニュー: 一時停止と再開を確認なしで切り替え、新しい相談の画面では出さない', async () => {
  const announcements = [];
  const f = fixture(null, { announce: text => announcements.push(text), confirmDelete: () => assert.fail('確認しない') });
  await openThread(f);
  const toggle = actionsToggle(f), [pauseItem, deleteItem] = actionItems(f);
  assert.equal(toggle.hidden, false);
  assert.deepEqual(pauseItem.children.map(n => n.textContent), ['一時停止', 'あとで再開できます']);
  assert.deepEqual(deleteItem.children.map(n => n.textContent), ['スレッドを削除', 'やりとりを完全に消します']);
  for (const [channel, stopped, title, text] of [['resident-room:pause', true, '再開する', 'スレッドを一時停止しました'], ['resident-room:resume', false, '一時停止', 'スレッドを再開しました']]) {
    const clicking = pauseItem.fire('click'); await pause();
    assert.equal(f.pending[0].value, 'a');
    await answer(f, channel, { ok: true }); await clicking;
    await answer(f, 'resident-room:list', listing);
    await answer(f, 'resident-room:read', { ok: true, thread: { ...thread('a'), stopped } });
    assert.equal(pauseItem.children[0].textContent, title);
    assert.ok(announcements.includes(text));
  }
  await f.nodes.find(n => n.tag === 'button' && n.textContent === '新しいスレッドを始める').fire('click'); await pause();
  assert.equal(toggle.hidden, true);
  await answer(f, 'resident-room:list', listing);
  f.view.setVisible(false);
});

test('#817 削除: キャンセルは何も呼ばず、確認中に切り替えても開いたときのスレッドだけを消し、下書きを忘れる', async () => {
  let confirm; const announcements = [];
  const f = fixture(null, { confirmDelete: () => new Promise(resolve => { confirm = resolve; }), announce: text => announcements.push(text) });
  await openThread(f);
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = 'Aの下書き'; await input.fire('input');
  const [, deleteItem] = actionItems(f);
  const cancelled = deleteItem.fire('click'); confirm(false); await cancelled;
  assert.equal(f.pending.length, 0);
  assert.equal(f.doc.activeElement, actionsToggle(f));
  const deleting = deleteItem.fire('click');
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click'); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  confirm(true); await pause();
  assert.equal(f.pending[0].value, 'a');
  await answer(f, 'resident-room:delete', { ok: true }); await deleting;
  assert.ok(announcements.includes('スレッドを削除しました'));
  assert.equal(byClass(f, 'resident-room-title-text').textContent, 'b');
  await answer(f, 'resident-room:list', { ...listing, threads: [listing.threads[1]] });
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  assert.equal(f.nodes.some(n => n.dataset.threadId === 'a' && n.parentNode), false);
  f.view.setVisible(false);
});

test('#817 削除: 表示中のスレッドを消すと次のスレッドへ移り、作業ペインの所属が外れる。失敗はスレッドを残して画面に出す', async () => {
  const workKeys = [], f = fixture(null, { onWorkPanesChange: keys => workKeys.push(keys) });
  const work = { seq: 1, at: 1, author: { kind: 'system', name: 'アプリ' }, text: '', mentions: [], workPane: { key: 'work-a', pane: '7', purpose: '実装', state: 'busy' } };
  await openThread(f, listing, { ...thread('a'), messages: [work] });
  assert.deepEqual(workKeys.at(-1), ['work-a']);
  const [, deleteItem] = actionItems(f);
  const failing = deleteItem.fire('click'); await pause();
  await answer(f, 'resident-room:delete', { ok: false, message: 'ファイルを消せません' }); await failing;
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  assert.equal(byClass(f, 'resident-room-error').textContent, 'ファイルを消せません');
  assert.equal(byClass(f, 'resident-room-title-text').textContent, 'a');
  const deleting = deleteItem.fire('click'); await pause();
  await answer(f, 'resident-room:delete', { ok: true }); await deleting; await pause();
  const rest = { ...listing, threads: [listing.threads[1]] };
  await answer(f, 'resident-room:list', rest);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  assert.equal(byClass(f, 'resident-room-title-text').textContent, 'b');
  // 所属が外れたペインは、左の「ほかのペイン」に出る。
  assert.deepEqual(workKeys.at(-1), []);
  f.view.setVisible(false);
});

test('#817 一時停止中も「返事を書く」を出し、押すと「再開する」へ移って案内する', async () => {
  const announcements = [], f = fixture(null, { announce: text => announcements.push(text) });
  const question = { seq: 1, at: 1, author: { kind: 'resident', id: 'r', name: 'ハル' }, text: '質問', mentions: [], awaitUserReply: true, userReplyState: 'waiting' };
  await openThread(f, listing, { ...thread('a'), messages: [question], stopped: true });
  const resume = byClass(f, 'resident-room-paused').children[1], classes = new Set();
  resume.classList = { add: name => classes.add(name), remove: name => classes.delete(name), toggle() {} };
  await f.nodes.find(n => n.tag === 'button' && n.textContent === 'ハルに返事を書く').fire('click');
  assert.equal(f.doc.activeElement, resume);
  assert.deepEqual([...classes], ['is-guided'], '案内先に枠を付ける');
  await resume.fire('blur');
  assert.deepEqual([...classes], [], 'フォーカスが外れたら枠を外す');
  assert.ok(announcements.includes('一時停止中です。再開すると返事を書けます。'));
  f.view.setVisible(false);
});

// 応答を待っている依頼を、順序に関係なく取り出して返す。
async function answerNamed(f, name, response) {
  const index = f.pending.findIndex(item => item.name === name);
  assert.notEqual(index, -1, name);
  f.pending.splice(index, 1)[0].resolve(response); await pause();
}

test('#817 削除: 削除前に取り始めた一覧が後から届いても、消した行は戻らない', async () => {
  const f = fixture();
  await openThread(f);
  const [, deleteItem] = actionItems(f);
  const deleting = deleteItem.fire('click'); await pause();
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click'); await pause();
  assert.deepEqual(f.pending.map(item => item.name), ['resident-room:delete', 'resident-room:list']);
  await answerNamed(f, 'resident-room:delete', { ok: true }); await deleting;
  await answerNamed(f, 'resident-room:list', listing);
  assert.equal(f.nodes.some(n => n.dataset.threadId === 'a' && n.parentNode), false);
  f.view.setVisible(false);
});

test('#817 削除: しまっている間に成功しても、本文と入力欄の内容を残さない', async () => {
  const f = fixture();
  await openThread(f, listing, thread('a', '消える本文'));
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = 'Aの下書き'; await input.fire('input');
  const [, deleteItem] = actionItems(f);
  const deleting = deleteItem.fire('click'); await pause();
  f.view.setVisible(false);
  await answerNamed(f, 'resident-room:delete', { ok: true }); await deleting;
  const attached = node => !!node && (node.className === 'resident-room' || attached(node.parentNode));
  assert.equal(f.nodes.some(n => n.textContent === '消える本文' && attached(n)), false);
  assert.equal(input.value, '');
});

test('#817 削除: 削除のあとに届いた添付の取り込みの応答は反映しない', async () => {
  const announcements = [], f = fixture(null, { announce: text => announcements.push(text) });
  await openThread(f);
  const input = f.nodes.find(n => n.tag === 'textarea');
  const file = { name: 'screen.png', size: 10, arrayBuffer: async () => new ArrayBuffer(10) };
  await input.fire('paste', { clipboardData: { getData: () => '', files: [file] }, preventDefault() {} }); await pause();
  const [, deleteItem] = actionItems(f);
  const deleting = deleteItem.fire('click'); await pause();
  await answerNamed(f, 'resident-room:delete', { ok: true }); await deleting;
  await answerNamed(f, 'resident-room:attachment-import', { ok: true, attachment: { id: 'image-a', name: 'screen.png', thumbnail: 'data:image/png;base64,AA==' } });
  assert.equal(announcements.some(text => text.startsWith('画像を ')), false);
  f.view.setVisible(false);
});

test('停止中候補はaria-disabledを持ち、上下キーとTabで選ばれない', async () => {
  const f = fixture();
  f.view.syncSidebar({ body: f.doc.createElement('div'), summary: f.doc.createElement('span'), availability: { supported: true },
    definitions: [{ id: 'stop', name: '停止役' }, { id: 'run', name: '稼働役' }], states: new Map([['stop', { status: 'stopped' }]]) });
  f.view.setVisible(true); await pause(); await answer(f, 'resident-room:list', { ok: true, threads: [] });
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '@'; input.selectionStart = 1; await input.fire('input');
  const stopped = f.nodes.find(n => n.attrs.role === 'option' && n.attrs['aria-disabled'] === 'true');
  assert.equal(stopped.textContent, '停止役（停止中）');
  const event = key => ({ key, preventDefault() {}, stopPropagation() {} });
  assert.equal(input.attrs['aria-activedescendant'], 'resident-room-option-1');
  await input.fire('keydown', event('ArrowDown')); assert.equal(input.attrs['aria-activedescendant'], 'resident-room-option-1');
  input.setSelectionRange = () => {}; await input.fire('keydown', event('Tab'));
  assert.equal(input.value, '@稼働役 ');
  f.view.setVisible(false);
});


test('候補を開いたまま相手が停止しても候補の選択可否を更新する', async () => {
  const f = fixture();
  const snapshot = { body: f.doc.createElement('div'), summary: f.doc.createElement('span'), availability: { supported: true }, definitions: [{ id: 'a', name: '担当' }], states: new Map() };
  f.view.syncSidebar(snapshot); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', { ok: true, threads: [] });
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '@'; input.selectionStart = 1; await input.fire('input');
  assert.equal(input.attrs['aria-activedescendant'], 'resident-room-option-0');
  f.view.syncSidebar({ ...snapshot, states: new Map([['a', { status: 'stopped' }]]) });
  assert.equal(input.attrs['aria-activedescendant'], undefined);
  const list = f.nodes.find(n => n.attrs.role === 'listbox');
  assert.equal(list.children[0].attrs['aria-disabled'], 'true');
  f.view.setVisible(false);
});

// 各更新では同じ IPC を往復させ、再描画による退行を検出する。
test('#840: 起動し直しの固定中の異常は、相談ルームに再開を出さず、ペインの確認は残す', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  f.view.openAgent({ id: 'r', name: 'ハル' }); await pause();
  const sync = extra => f.view.syncSidebar({ body: f.doc.createElement('div'), summary: f.doc.createElement('span'), availability: { supported: true },
    definitions: [{ id: 'r', name: 'ハル' }], states: new Map([['r', { id: 'r', status: 'error', reason: 'pane-unconfirmed', roomPane: true, ...extra }]]) });
  const shown = () => f.nodes.filter(node => node.className === 'resident-room-actions' && node.parentNode).flatMap(node => node.children).map(node => node.textContent);
  sync({ restartHold: { stage: 'slow', cause: 'definition' } });
  assert.ok(!shown().includes('ハルを再開'));
  assert.ok(shown().includes('ペインを表示して確認'));
  sync({});
  assert.ok(shown().includes('ハルを再開'));
  f.view.setVisible(false);
});

async function openThread(f, data = listing, body = thread('a')) {
  f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', data);
  await answer(f, 'resident-room:read', { ok: true, thread: body });
}
async function refreshThread(f, data = listing, body = thread('a')) {
  f.handlers['resident-room:changed'](); await pause();
  await answer(f, 'resident-room:list', data);
  await answer(f, 'resident-room:read', { ok: true, thread: body });
}
const byClass = (f, name) => f.nodes.find(n => n.className.split(' ').includes(name));
test('A2: 末尾を追う連続新着には区切りを増やさず、離れた後の区切りは1本だけ', async () => {
  const f = fixture(JSON.stringify({ a: 1, b: 1 }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 500, clientHeight: 500, scrollTop: 0 });
  await openThread(f);
  const body = thread('a');
  for (let seq = 2; seq <= 4; seq++) {
    body.messages.push({ ...thread('a').messages[0], seq });
    await refreshThread(f, { ...listing, threads: [{ ...listing.threads[0], messageCount: seq }] }, structuredClone(body));
  }
  assert.equal(messages.children.filter(n => n.textContent === 'ここから新着').length, 0);
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 100 }); await messages.fire('scroll');
  for (let seq = 5; seq <= 6; seq++) {
    body.messages.push({ ...thread('a').messages[0], seq });
    await refreshThread(f, { ...listing, threads: [{ ...listing.threads[0], messageCount: seq }] }, structuredClone(body));
  }
  assert.equal(messages.children.filter(n => n.textContent === 'ここから新着').length, 1);
  f.view.setVisible(false);
});
// 区切りの本数だけでなく、直後の発言番号まで検証する。
function assertUnreadBoundary(messages, seq) {
  const dividers = messages.children.filter(n => n.textContent === 'ここから新着');
  assert.equal(dividers.length, seq === null ? 0 : 1);
  if (seq !== null) assert.equal(messages.children[messages.children.indexOf(dividers[0]) + 1].dataset.seq, seq);
}
function roomBody(count) {
  const body = thread('a');
  body.messages = Array.from({ length: count }, (_, index) => ({ ...body.messages[0], seq: index + 1 }));
  return body;
}
const roomListing = count => ({ ...listing, threads: [{ ...listing.threads[0], messageCount: count }] });
for (const initialRead of [1, 0]) test(`A9: 開き直しで最初の未読へ区切りを移す（前の区切り${initialRead ? 'なし' : 'あり'}）`, async () => {
  const f = fixture(JSON.stringify({ a: initialRead }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  await openThread(f, roomListing(1), roomBody(1));
  assertUnreadBoundary(messages, initialRead ? null : 1);
  messages.scrollTop = 900; await messages.fire('scroll');
  f.view.setVisible(false);
  // 非表示中の通知では本文を読まず、開き直してから区切りを決める。
  f.handlers['resident-room:changed'](); await pause();
  await answer(f, 'resident-room:list', roomListing(3));
  await openThread(f, roomListing(3), roomBody(3));
  assertUnreadBoundary(messages, 2);
  await refreshThread(f, roomListing(3), roomBody(3));
  assertUnreadBoundary(messages, 2);
  f.view.setVisible(false);
});
test('A9: 読み終えて上へ戻った後の新着へ区切りを移す', async () => {
  const f = fixture(JSON.stringify({ a: 0 }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  await openThread(f, roomListing(1), roomBody(1));
  assertUnreadBoundary(messages, 1);
  messages.scrollTop = 900; await messages.fire('scroll');
  messages.scrollTop = 100; await messages.fire('scroll');
  await refreshThread(f, roomListing(2), roomBody(2));
  assertUnreadBoundary(messages, 2);
  await refreshThread(f, roomListing(3), roomBody(3));
  assertUnreadBoundary(messages, 2);
  f.view.setVisible(false);
});
test('A9: 開いたときの区切りを読んで末尾を追い続けても増やさない', async () => {
  const f = fixture(JSON.stringify({ a: 0 }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  await openThread(f, roomListing(1), roomBody(1));
  assertUnreadBoundary(messages, 1);
  messages.scrollTop = 900; await messages.fire('scroll');
  for (let count = 2; count <= 4; count++) {
    await refreshThread(f, roomListing(count), roomBody(count));
    assertUnreadBoundary(messages, null);
  }
  f.view.setVisible(false);
});
test('A9: 本文非表示中の新着に区切りを置き、描画済みの未読も開き直しで保持する', async () => {
  const f = fixture(JSON.stringify({ a: 1 }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  await openThread(f, roomListing(1), roomBody(1));
  messages.getClientRects = () => [];
  await refreshThread(f, roomListing(3), roomBody(3));
  assertUnreadBoundary(messages, 2);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 2 件');
  f.view.setVisible(false);
  messages.getClientRects = () => [{}];
  await openThread(f, roomListing(3), roomBody(3));
  assertUnreadBoundary(messages, 2);
  f.view.setVisible(false);
});
test('A9: 途中の位置で開き直しても区切りと表示位置を保つ', async () => {
  const f = fixture(JSON.stringify({ a: 0 }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  await openThread(f, roomListing(2), roomBody(2));
  messages.scrollTop = 900; await messages.fire('scroll');
  messages.scrollTop = 120; await messages.fire('scroll');
  await refreshThread(f, roomListing(3), roomBody(3));
  assertUnreadBoundary(messages, 3);
  f.view.setVisible(false); messages.scrollTop = 0;
  await openThread(f, roomListing(3), roomBody(3));
  assert.equal(messages.scrollTop, 120);
  assertUnreadBoundary(messages, 3);
  f.view.setVisible(false);
});
test('A9: 自分の投稿とスレッド切替で区切りを持ち越さない', async () => {
  const f = fixture(JSON.stringify({ a: 0, b: 0 }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  await openThread(f);
  assertUnreadBoundary(messages, 1);
  messages.scrollTop = 900; await messages.fire('scroll');
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '返事';
  const posting = f.nodes.find(n => n.tag === 'button' && n.textContent === '送信').fire('click');
  await answer(f, 'resident-room:post', { ok: true, thread: 'a', seq: 2 }); await posting;
  const body = roomBody(2); body.messages[1].author = { kind: 'human' };
  const data = { ...listing, threads: [{ ...listing.threads[0], messageCount: 2 }, listing.threads[1]] };
  await answer(f, 'resident-room:list', data);
  await answer(f, 'resident-room:read', { ok: true, thread: body });
  assertUnreadBoundary(messages, null);
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click'); await pause();
  await answer(f, 'resident-room:list', data);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  assertUnreadBoundary(messages, 1);
  f.view.setVisible(false);
});
// 30件を読んで上へ戻り、他者の新着を残して返事する状況を作る。
async function unreadReplyFixture(count = 31) {
  const f = fixture(JSON.stringify({ a: 30, b: 1 }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  f.body = roomBody(count);
  f.data = { ...listing, threads: [{ ...listing.threads[0], messageCount: count }, listing.threads[1]] };
  await openThread(f, { ...f.data, threads: [{ ...f.data.threads[0], messageCount: 30 }, listing.threads[1]] }, roomBody(30));
  messages.scrollTop = 100; await messages.fire('scroll');
  await refreshThread(f, f.data, structuredClone(f.body));
  return f;
}
function startReply(f) {
  f.nodes.find(n => n.tag === 'textarea').value = '返事';
  return f.nodes.find(n => n.tag === 'button' && n.textContent === '送信').fire('click');
}
async function finishReply(f, posting) {
  const seq = f.body.messages.length + 1;
  f.body.messages.push({ ...f.body.messages[0], seq, author: { kind: 'human' } });
  f.data.threads[0].messageCount = seq;
  await answer(f, 'resident-room:post', { ok: true, thread: 'a', seq }); await posting;
}
async function answerRoom(f) {
  await answer(f, 'resident-room:list', f.data);
  await answer(f, 'resident-room:read', { ok: true, thread: structuredClone(f.body) });
}
test('A11: 上へ戻っていても未読が無ければ送った返事を末尾で見せる', async () => {
  const f = await unreadReplyFixture(30);
  const messages = byClass(f, 'resident-room-messages');
  await finishReply(f, startReply(f)); await answerRoom(f);
  assert.equal(messages.scrollTop, messages.scrollHeight);
  assert.equal(messages.children.at(-1).dataset.seq, 31);
  assertUnreadBoundary(messages, null);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム');
  f.view.setVisible(false);
});
for (const count of [31, 33]) for (const action of ['ボタン', 'スクロール']) test(`A11: 未読${count - 30}件は返事後も位置と件数を保ち、${action}で読了すると送信表示を解除する`, async () => {
  const f = await unreadReplyFixture(count);
  const messages = byClass(f, 'resident-room-messages');
  const jump = f.nodes.find(n => n.tag === 'button' && n.textContent === `新しい発言 ${count - 30} 件 ↓`);
  await finishReply(f, startReply(f)); await answerRoom(f);
  assert.equal(messages.scrollTop, 100);
  assertUnreadBoundary(messages, 31);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], `相談ルーム、新着 ${count - 30} 件`);
  assert.equal(f.nodes.find(n => n.dataset.threadId === 'a').children[2].textContent, `新着 ${count - 30}`);
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent, `送った返事と新しい発言 ${count - 30} 件 ↓`);
  // ボタンと手動スクロールのどちらでも、その場で既読にする。
  if (action === 'ボタン') await jump.fire('click');
  else { messages.scrollTop = 900; await messages.fire('scroll'); }
  assert.equal(jump.hidden, true);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム');
  assert.equal(f.nodes.find(n => n.dataset.threadId === 'a').children[2].textContent, '');
  // 読了後の新着に、過去の送信表示と区切りを持ち越さない。
  messages.scrollTop = 100; await messages.fire('scroll');
  f.body.messages.push({ ...f.body.messages[0], seq: count + 2 }); f.data.threads[0].messageCount = count + 2;
  await refreshThread(f, f.data, structuredClone(f.body));
  assertUnreadBoundary(messages, count + 2);
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent, '新しい発言 1 件 ↓');
  f.view.setVisible(false);
});
test('A11: 末尾で送った返事は末尾に表示し、区切りや新着ボタンを増やさない', async () => {
  const f = await unreadReplyFixture(30);
  const messages = byClass(f, 'resident-room-messages');
  messages.scrollTop = 900; await messages.fire('scroll');
  await finishReply(f, startReply(f)); await answerRoom(f);
  assert.equal(messages.scrollTop, messages.scrollHeight);
  assertUnreadBoundary(messages, null);
  assert.equal(f.nodes.some(n => n.tag === 'button' && !n.hidden && n.textContent.includes('件 ↓')), false);
  f.view.setVisible(false);
});
test('A11: 新しいスレッドの投稿は案内文を外して自分の発言を表示する', async () => {
  const f = fixture(JSON.stringify({}));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', { ok: true, threads: [] });
  const posting = startReply(f);
  assert.deepEqual(f.pending[0].value, { text: '返事' });
  await answer(f, 'resident-room:post', { ok: true, thread: 'a', seq: 1 }); await posting;
  const body = roomBody(1); body.messages[0].author = { kind: 'human' };
  await answer(f, 'resident-room:list', roomListing(1));
  await answer(f, 'resident-room:read', { ok: true, thread: body });
  assert.equal(messages.children.filter(n => n.tag === 'article').length, 1);
  assert.equal(messages.children.some(n => n.textContent.includes('まだ相談はありません')), false);
  assert.equal(messages.scrollTop, messages.scrollHeight);
  assertUnreadBoundary(messages, null);
  f.view.setVisible(false);
});
for (const count of [30, 31]) test(`A11: 未読${count - 30}件で送信に失敗しても位置と入力と新着表示を変えない`, async () => {
  const f = await unreadReplyFixture(count);
  const messages = byClass(f, 'resident-room-messages');
  const posting = startReply(f);
  await answer(f, 'resident-room:post', { ok: false, message: '送信失敗' }); await posting; await answerRoom(f);
  assert.equal(messages.scrollTop, 100);
  assert.equal(f.nodes.find(n => n.tag === 'textarea').value, '返事');
  assert.equal(byClass(f, 'resident-room-error').textContent, '送信失敗');
  assertUnreadBoundary(messages, count === 31 ? 31 : null);
  assert.equal(f.nodes.some(n => n.tag === 'button' && !n.hidden && n.textContent.startsWith('送った返事と')), false);
  if (count === 31) assert.equal(f.nodes.find(n => n.tag === 'button' && n.textContent === '新しい発言 1 件 ↓').hidden, false);
  f.view.setVisible(false);
});
for (const count of [30, 31]) test(`A11: 未読${count - 30}件の送信応答前に別スレッドへ移ったら移動先の表示位置を動かさない`, async () => {
  const f = await unreadReplyFixture(count);
  const messages = byClass(f, 'resident-room-messages');
  const posting = startReply(f), post = f.pending.shift();
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click'); await pause();
  await answer(f, 'resident-room:list', f.data);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  messages.scrollTop = 120; await messages.fire('scroll');
  post.resolve({ ok: true, thread: 'a', seq: count + 1 }); await posting; await pause();
  await answer(f, 'resident-room:list', f.data);
  assert.equal(f.pending[0].value, 'b');
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  assert.equal(messages.scrollTop, 120);
  assertUnreadBoundary(messages, null);
  assert.equal(f.nodes.some(n => n.tag === 'button' && !n.hidden && n.textContent.startsWith('送った返事と')), false);
  f.view.setVisible(false);
});
for (const count of [31, 33]) test(`A10: 未読${count - 30}件を残して返事しても31番目の前に区切る`, async () => {
  const f = await unreadReplyFixture(count);
  await finishReply(f, startReply(f)); await answerRoom(f);
  assertUnreadBoundary(byClass(f, 'resident-room-messages'), 31);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], `相談ルーム、新着 ${count - 30} 件`);
  f.view.setVisible(false);
});
test('A10: 送信応答前に別スレッドへ移動しても戻ると31番目の前に区切る', async () => {
  const f = await unreadReplyFixture();
  const posting = startReply(f);
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click');
  await finishReply(f, posting);
  await answer(f, 'resident-room:list', f.data);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  assertUnreadBoundary(byClass(f, 'resident-room-messages'), null);
  await f.nodes.find(n => n.dataset.threadId === 'a').fire('click'); await pause(); await answerRoom(f);
  assertUnreadBoundary(byClass(f, 'resident-room-messages'), 31);
  f.view.setVisible(false);
});
test('A10: 連続投稿と開き直しで未読位置を保ち、読了後の新着は新しい位置に区切る', async () => {
  const f = await unreadReplyFixture();
  const messages = byClass(f, 'resident-room-messages');
  for (let i = 0; i < 2; i++) {
    await finishReply(f, startReply(f)); await answerRoom(f);
    assertUnreadBoundary(messages, 31);
    assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 1 件');
  }
  f.view.setVisible(false);
  await openThread(f, f.data, structuredClone(f.body)); assertUnreadBoundary(messages, 31);
  messages.scrollTop = 900; await messages.fire('scroll');
  messages.scrollTop = 100; await messages.fire('scroll');
  f.body.messages.push({ ...f.body.messages[0], seq: 34 }); f.data.threads[0].messageCount = 34;
  await refreshThread(f, f.data, structuredClone(f.body)); assertUnreadBoundary(messages, 34);
  f.view.setVisible(false);
  await openThread(f, f.data, structuredClone(f.body)); assertUnreadBoundary(messages, 34);
  f.view.setVisible(false);
});
test('A10: 投稿失敗で未読件数と位置を変えず、再送成功でも最初の未読を保つ', async () => {
  const f = await unreadReplyFixture();
  const posting = startReply(f);
  await answer(f, 'resident-room:post', { ok: false, message: '送信失敗' }); await posting; await answerRoom(f);
  assertUnreadBoundary(byClass(f, 'resident-room-messages'), 31);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 1 件');
  await finishReply(f, startReply(f)); await answerRoom(f);
  assertUnreadBoundary(byClass(f, 'resident-room-messages'), 31);
  f.view.setVisible(false);
});
test('A10: 消えたスレッドの控えは同じIDのスレッドにも残さない', async () => {
  const f = await unreadReplyFixture();
  await finishReply(f, startReply(f)); await answerRoom(f);
  await refreshThread(f, { ...listing, threads: [listing.threads[1]] }, thread('b'));
  f.handlers['resident-room:changed'](); await pause();
  await answer(f, 'resident-room:list', f.data);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  await f.nodes.find(n => n.dataset.threadId === 'a').fire('click'); await pause(); await answerRoom(f);
  assertUnreadBoundary(byClass(f, 'resident-room-messages'), 1);
  f.view.setVisible(false);
});
test('A3: 本文が非表示なら末尾判定が真でも未読を減らさない', async () => {
  const f = fixture(JSON.stringify({ a: 0, b: 0 }));
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 0, scrollTop: 0, clientHeight: 0, getClientRects: () => [] });
  await openThread(f);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 2 件');
  await messages.fire('scroll');
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 2 件');
  f.view.setVisible(false);
});
test('A4: 空で開いた画面には最初の相談を自動選択する', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', { ...listing, threads: [] });
  await refreshThread(f);
  assert.equal(byClass(f, 'resident-room-messages').children.some(n => n.tag === 'article'), true);
  assertUnreadBoundary(byClass(f, 'resident-room-messages'), 1);
  f.view.setVisible(false);
});
for (const mode of ['explicit', 'draft']) test(`A4: ${mode} の新規入力は相談到着後も保持する`, async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', { ...listing, threads: [] });
  if (mode === 'explicit') {
    await f.nodes.find(n => n.tag === 'button' && n.textContent === '新しいスレッドを始める').fire('click'); await pause();
    await answer(f, 'resident-room:list', { ...listing, threads: [] });
  } else {
    const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '下書き'; await input.fire('input');
  }
  f.view.refresh(); await pause(); await answer(f, 'resident-room:list', listing);
  assert.equal(f.pending.length, 0);
  assert.equal(byClass(f, 'resident-room-messages').children[0].textContent, '新しいスレッドを始めます。相談してほしい相手を @名前 で指定して書き込んでください');
  f.view.setVisible(false);
});
test('A6: 一時停止の失敗を更新・選択変更後も保持し、次の操作で消す', async () => {
  const f = fixture(); await openThread(f);
  const [stop] = actionItems(f);
  const stopping = stop.fire('click'); await pause(); await answer(f, 'resident-room:pause', { ok: false, message: '停止を保存できません' }); await stopping;
  await answer(f, 'resident-room:list', listing); await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  assert.equal(byClass(f, 'resident-room-error').textContent, '停止を保存できません');
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click'); await pause();
  await answer(f, 'resident-room:list', listing); await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  assert.equal(byClass(f, 'resident-room-error').hidden, true);
  await f.nodes.find(n => n.dataset.threadId === 'a').fire('click'); await pause();
  await answer(f, 'resident-room:list', listing); await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  assert.equal(byClass(f, 'resident-room-error').textContent, '停止を保存できません');
  const retry = stop.fire('click'); await pause(); assert.equal(byClass(f, 'resident-room-error').hidden, true);
  await answer(f, 'resident-room:pause', { ok: true }); await retry;
  f.view.setVisible(false); await pause(); await answer(f, 'resident-room:list', listing);
});
test('A7: 同じ一覧・注記・停止帯ではDOMを保ち、更新でフォーカスし直さない', async () => {
  const f = fixture(), data = { ...listing, corrupt: ['broken'], unavailable: ['busy'] };
  await openThread(f, data, { ...thread('a'), stopped: true });
  const list = byClass(f, 'resident-room-thread-list'), note = byClass(f, 'resident-room-list-note'), band = byClass(f, 'resident-room-band');
  const rows = [...list.children], disclosure = note.children[0], bandButton = band.children.at(-1);
  disclosure.open = true; rows[0].focus(); const calls = rows[0].focusCalls;
  await refreshThread(f, data, { ...thread('a'), stopped: true });
  assert.deepEqual(list.children, rows); assert.equal(note.children[0], disclosure); assert.equal(disclosure.open, true);
  assert.equal(band.children.at(-1), bandButton); assert.equal(rows[0].focusCalls, calls);
  const changed = { ...data, threads: [{ ...listing.threads[1], messageCount: 2 }, listing.threads[0]] };
  await refreshThread(f, changed, { ...thread('a'), stopped: true });
  assert.equal(list.children[1], rows[0]); assert.equal(list.children[0], rows[1]);
  assert.equal(f.doc.activeElement, rows[0]); assert.equal(rows[0].focusCalls, calls);
  f.view.setVisible(false);
});
test('A7: 使用中の再確認に初回だけフォーカスし、エラーの更新で要素を替えない', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  const response = { ok: false, reason: 'room-owned-elsewhere' };
  await answer(f, 'resident-room:list', response);
  const messages = byClass(f, 'resident-room-messages'), retry = messages.children[1];
  assert.equal(f.doc.activeElement, retry);
  const calls = retry.focusCalls;
  f.view.refresh(); await pause(); await answer(f, 'resident-room:list', response);
  assert.equal(messages.children[1], retry); assert.equal(retry.focusCalls, calls);
  f.view.setVisible(false);
});

test('A1: しまって戻すと一覧と本文の途中の位置を復元する', async () => {
  const f = fixture(); await openThread(f);
  const messages = byClass(f, 'resident-room-messages'), aside = byClass(f, 'resident-room-threads');
  Object.assign(messages, { scrollHeight: 1000, clientHeight: 100, scrollTop: 150 }); aside.scrollTop = 80;
  await messages.fire('scroll'); await aside.fire('scroll');
  f.view.setVisible(false); messages.scrollTop = 0; aside.scrollTop = 0;
  f.view.setVisible(true); f.view.restorePosition?.();
  assert.equal(messages.scrollTop, 150); assert.equal(aside.scrollTop, 80);
  await pause(); await answer(f, 'resident-room:list', listing); await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  assert.equal(messages.scrollTop, 150);
  f.view.setVisible(false);
});

test('A1: 変換中の入力値とキャレットを再確認で上書きしない', async () => {
  const f = fixture(); await openThread(f);
  const input = f.nodes.find(n => n.tag === 'textarea');
  input.value = '確定済み'; await input.fire('input'); input.focus();
  await input.fire('compositionstart'); input.value = '確定済みとちゅう'; input.selectionStart = 5; input.selectionEnd = 7;
  await refreshThread(f);
  assert.equal(input.value, '確定済みとちゅう'); assert.equal(f.doc.activeElement, input);
  assert.deepEqual([input.selectionStart, input.selectionEnd], [5, 7]);
  f.view.setVisible(false);
});

test('A7: 一覧の読み取り失敗と本文の読み取り失敗も同じ表示を入れ替えない', async () => {
  const f = fixture(); await openThread(f);
  f.view.refresh(); await pause(); await answer(f, 'resident-room:list', { ok: false, message: '一時的な読み取り失敗' });
  const note = byClass(f, 'resident-room-list-note'), messages = byClass(f, 'resident-room-messages');
  const noteChildren = [...note.children], errorChildren = [...messages.children];
  f.view.refresh(); await pause(); await answer(f, 'resident-room:list', { ok: false, message: '一時的な読み取り失敗' });
  assert.deepEqual(note.children, noteChildren); assert.deepEqual(messages.children, errorChildren);
  for (let i = 0; i < 2; i++) {
    f.view.refresh(); await pause(); await answer(f, 'resident-room:list', listing);
    await answer(f, 'resident-room:read', { ok: false, message: '本文を読めません' });
    if (i === 0) { errorChildren.splice(0, errorChildren.length, ...messages.children); errorChildren[0].focus(); }
    else { assert.deepEqual(messages.children, errorChildren); assert.equal(f.doc.activeElement, errorChildren[0]); }
  }
  f.view.setVisible(false);
});


test('A7: 新規入力へ即時移動した後の更新ではフォーカスを取り戻さない', async () => {
  const f = fixture(); await openThread(f);
  const newButton = f.nodes.find(n => n.tag === 'button' && n.textContent === '新しいスレッドを始める');
  await newButton.fire('click');
  const input = f.nodes.find(n => n.tag === 'textarea'); assert.equal(f.doc.activeElement, input);
  newButton.focus(); await pause(); await answer(f, 'resident-room:list', listing);
  assert.equal(f.doc.activeElement, newButton);
  f.view.setVisible(false);
});

// C1: ブラウザのスクロール範囲を再現し、イベントなしの位置合わせも検証する。
function openingFixture(readCount = 5, count = 30) {
  const f = fixture(JSON.stringify({ a: readCount }));
  const messages = byClass(f, 'resident-room-messages');
  let top = 0, displayed = true;
  const writes = [];
  Object.assign(messages, { scrollHeight: count * 100 + 200, clientHeight: 300 });
  messages.getClientRects = () => displayed ? [{}] : [];
  // DOM から外れた本文と display:none の本文は位置を読めず、代入も効かない。
  Object.defineProperty(messages, 'scrollTop', { get: () => displayed ? top : 0, set: value => {
    writes.push(value);
    if (displayed) top = Math.max(0, Math.min(value, messages.scrollHeight - messages.clientHeight));
  } });
  f.setMessagesDisplayed = value => { displayed = value; };
  // ブラウザのアンカー補正はアプリからの scrollTop 代入と区別する。
  f.adjustMessagesPosition = delta => { top += delta; };
  f.positionWrites = writes;
  f.data = roomListing(count); f.body = roomBody(count);
  return f;
}
function assertOpeningUnread(f, count) {
  const messages = byClass(f, 'resident-room-messages');
  const divider = messages.children.find(n => n.textContent === 'ここから新着');
  assert.equal(divider.getBoundingClientRect().top, 0);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], `相談ルーム、新着 ${count} 件`);
  assert.equal(f.nodes.find(n => n.dataset.threadId === 'a').children[2].textContent, `新着 ${count}`);
  assert.equal(f.nodes.find(n => n.textContent === `新しい発言 ${count} 件 ↓`).hidden, false);
}
test('C1-1: 初回・自動選択・一覧選択で未読の区切りから開く', async () => {
  const f = openingFixture(); await openThread(f, f.data, f.body);
  assertOpeningUnread(f, 25);
  await f.nodes.find(n => n.dataset.threadId === 'a').fire('click'); await pause(); await answerRoom(f);
  assertOpeningUnread(f, 25);
  f.view.setVisible(false);
});
test('C1-2: 短い未読はscrollイベントなしで既読になり、長い未読はボタンまたは読了で既読になる', async () => {
  for (const action of ['short', 'button', 'scroll']) {
    const f = openingFixture(action === 'short' ? 29 : 5);
    await openThread(f, f.data, f.body);
    const messages = byClass(f, 'resident-room-messages');
    if (action === 'button') await f.nodes.find(n => n.textContent === '新しい発言 25 件 ↓').fire('click');
    if (action === 'scroll') { messages.scrollTop = messages.scrollHeight; await messages.fire('scroll'); }
    assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム');
    f.view.setVisible(false);
  }
});
test('C1-3: 未読が無い場合は末尾を開く', async () => {
  const f = openingFixture(30); await openThread(f, f.data, f.body);
  const messages = byClass(f, 'resident-room-messages');
  assert.equal(messages.scrollTop, messages.scrollHeight - messages.clientHeight);
  f.view.setVisible(false);
});
test('C1-残: 短い未読を操作なしで既読にした後の新着にも末尾追従する', async () => {
  for (const route of ['initial', 'select', 'reopen']) {
    const f = openingFixture(29);
    await openThread(f, f.data, f.body);
    if (route === 'select') {
      await f.nodes.find(n => n.dataset.threadId === 'a').fire('click'); await pause();
      await answer(f, 'resident-room:list', roomListing(31)); await answer(f, 'resident-room:read', { ok: true, thread: roomBody(31) });
    } else if (route === 'reopen') {
      f.view.setVisible(false);
      await openThread(f, roomListing(31), roomBody(31));
    }
    const messages = byClass(f, 'resident-room-messages');
    assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム');
    // scroll イベントを挟まず、枠に収まらない長さの新着を続けて届ける。
    messages.scrollHeight = 4200;
    await refreshThread(f, roomListing(40), roomBody(40));
    assert.equal(messages.scrollTop, messages.scrollHeight - messages.clientHeight, route);
    assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム');
    f.view.setVisible(false);
  }
});
test('C1-残: 長い未読を開いた後の新着では位置と未読を保つ', async () => {
  const f = openingFixture(); await openThread(f, f.data, f.body);
  const messages = byClass(f, 'resident-room-messages'), position = messages.scrollTop;
  messages.scrollHeight = 4200;
  await refreshThread(f, roomListing(40), roomBody(40));
  assert.equal(messages.scrollTop, position);
  assertOpeningUnread(f, 35);
  f.view.setVisible(false);
});
test('C1-残: 本文が非表示で高さ0の位置合わせでは追従を有効にしない', async () => {
  const f = openingFixture(29), messages = byClass(f, 'resident-room-messages');
  messages.getClientRects = () => [];
  Object.assign(messages, { scrollHeight: 0, clientHeight: 0 });
  await openThread(f, f.data, f.body);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 1 件');
  // 幅を広げて本文を再表示しても、未読の途中から末尾へ飛ばさない。
  messages.getClientRects = () => [{}];
  Object.assign(messages, { scrollHeight: 4200, clientHeight: 300 });
  f.view.restorePosition();
  await refreshThread(f, roomListing(40), roomBody(40));
  assert.equal(messages.scrollTop, 0);
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 11 件');
  f.view.setVisible(false);
});
test('C1-4: 末尾から開き直した場合だけ閉じた間の未読へ合わせる', async () => {
  for (const mid of [false, true]) {
    const f = openingFixture(30); await openThread(f, f.data, f.body);
    const messages = byClass(f, 'resident-room-messages');
    if (mid) { messages.scrollTop = 120; await messages.fire('scroll'); }
    f.view.setVisible(false);
    messages.scrollHeight = 6200; f.data = roomListing(60); f.body = roomBody(60);
    await openThread(f, f.data, f.body);
    if (mid) assert.equal(messages.scrollTop, 120); else assertOpeningUnread(f, 30);
    f.view.setVisible(false);
  }
});
test('C1-5: 最終の本文高で区切りへ合わせ、定期更新・帯の高さ変更と復元でも追従しない', async () => {
  const f = openingFixture(5, 10);
  const messages = byClass(f, 'resident-room-messages');
  messages.scrollHeight = 1000;
  const compose = f.nodes.find(n => n.tag === 'form');
  let hidden = false;
  Object.defineProperty(compose, 'hidden', { get: () => hidden, set: value => { hidden = value; messages.clientHeight = value ? 500 : 300; } });
  await openThread(f, f.data, f.body); assertOpeningUnread(f, 5);
  const position = messages.scrollTop;
  await messages.fire('scroll');
  f.tick(); await pause();
  await answer(f, 'resident-room:list', f.data);
  await answer(f, 'resident-room:read', { ok: true, thread: { ...f.body, stopped: true } });
  f.view.restorePosition();
  assert.equal(messages.scrollTop, Math.min(position, messages.scrollHeight - messages.clientHeight));
  await messages.fire('scroll');
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 5 件');
  f.view.setVisible(false);
});

// A1: アプリは表示フラグを立てた後に DOM へ付けて位置を復元する。
test('A1: DOMへ付ける前にsetVisibleしても途中の位置を失わない', async () => {
  const f = openingFixture(30), messages = byClass(f, 'resident-room-messages');
  const host = f.doc.createElement('main'); host.append(f.view.element);
  await openThread(f, f.data, f.body);
  messages.scrollTop = 500; await messages.fire('scroll');
  f.view.setVisible(false); f.view.element.remove(); f.setMessagesDisplayed(false);
  messages.scrollTop = 900;
  assert.equal(messages.scrollTop, 0);
  f.view.setVisible(true);
  host.append(f.view.element); f.setMessagesDisplayed(true); f.view.restorePosition();
  assert.equal(messages.scrollTop, 500);
  await pause(); await answerRoom(f);
  assert.equal(messages.scrollTop, 500);
  f.view.setVisible(false);
});
test('A1: 狭い幅で本文を隠して読み直しても途中の控えを失わない', async () => {
  const f = openingFixture(30), messages = byClass(f, 'resident-room-messages');
  await openThread(f, f.data, f.body);
  messages.scrollTop = 500; await messages.fire('scroll');
  f.setMessagesDisplayed(false); messages.scrollTop = 900;
  assert.equal(messages.scrollTop, 0);
  await refreshThread(f, f.data, structuredClone(f.body));
  f.setMessagesDisplayed(true); f.view.restorePosition();
  assert.equal(messages.scrollTop, 500);
  f.view.setVisible(false);
});
for (const route of ['古い区切りの削除', '配達注記の追加']) test(`A12: ${route}によるブラウザの位置補正を書き戻しで打ち消さない`, async () => {
  const f = openingFixture(), messages = byClass(f, 'resident-room-messages');
  await openThread(f, f.data, f.body);
  messages.scrollTop = messages.scrollHeight; await messages.fire('scroll');
  messages.scrollTop = 1000; await messages.fire('scroll');
  const body = roomBody(31), delta = route === '古い区切りの削除' ? -66 : 72;
  if (delta < 0) {
    const divider = messages.children.find(n => n.textContent === 'ここから新着'), remove = divider.remove;
    divider.remove = function () { remove.call(this); f.adjustMessagesPosition(delta); };
  } else {
    const notes = messages.children.find(n => n.dataset.seq === 1).children[2], replace = notes.replaceChildren;
    notes.replaceChildren = function (...items) { replace.apply(this, items); f.adjustMessagesPosition(delta); };
    body.messages[0].mentions = [{ id: 'advisor', name: '相談役', status: 'queued' }];
    body.deliveries = [{ kind: 'message', seq: 1, to: 'advisor', state: 'unconfirmed' }];
  }
  f.positionWrites.length = 0;
  await refreshThread(f, roomListing(31), body);
  assert.deepEqual(f.positionWrites, []);
  assert.equal(messages.scrollTop, 1000 + delta);
  f.view.restorePosition();
  assert.equal(messages.scrollTop, 1000 + delta);
  f.view.setVisible(false);
});
for (const channel of ['resident-room:list', 'resident-room:read']) test(`L12: ${channel}の失敗表示を末尾まで見ても未読を既読にしない`, async () => {
  const f = openingFixture(), messages = byClass(f, 'resident-room-messages');
  await openThread(f, f.data, f.body);
  f.view.refresh(); await pause();
  if (channel.endsWith(':read')) await answer(f, 'resident-room:list', f.data);
  await answer(f, channel, { ok: false, message: '読み取り失敗' });
  // 短いエラー表示で発生する scroll を再現する。
  messages.scrollHeight = 300; messages.scrollTop = 0; await messages.fire('scroll');
  assert.equal(f.nodes.find(n => n.id === 'resident-room-open').attrs['aria-label'], '相談ルーム、新着 25 件');
  messages.scrollHeight = 3200;
  await refreshThread(f, f.data, structuredClone(f.body));
  assertOpeningUnread(f, 25);
  f.view.setVisible(false);
});

// hidden の setter を数え、値が同じでも発生する属性通知を検出する。
test('サイドバーの同じ状態の再通知ではhiddenを書き換えず、変化した値だけ反映する', async () => {
  const f = fixture('{}');
  const body = f.doc.createElement('div'), summary = f.doc.createElement('span');
  const snapshot = { body, summary, availability: { supported: true }, definitions: [{ id: 'a', name: '担当' }], states: new Map() };
  f.view.syncSidebar(snapshot);
  const row = f.view.row;
  const badge = row.children[0].children[0].children[2];
  const summaryBadge = summary.children[1];
  const writes = [0, 0, 0];
  [row, badge, summaryBadge].forEach((node, index) => {
    let hidden = node.hidden;
    Object.defineProperty(node, 'hidden', { get: () => hidden, set(value) { writes[index]++; hidden = value; } });
  });
  const unchanged = () => {
    writes.fill(0);
    f.view.syncSidebar(snapshot); f.view.syncSidebar(snapshot);
    assert.deepEqual(writes, [0, 0, 0]);
    assert.equal(body.children[0], row);
    assert.equal(summary.children[1], summaryBadge);
  };
  unchanged();
  // 非表示中の新着と、ルームを開いた際の表示中ラベルをそれぞれ反映する。
  await pause(); await answer(f, 'resident-room:list', listing);
  assert.deepEqual(writes, [0, 1, 1]);
  assert.equal(badge.hidden, false); assert.equal(summaryBadge.hidden, false);
  unchanged();
  f.view.setVisible(true);
  assert.deepEqual(writes, [0, 0, 0]); assert.equal(row.children[0].getAttribute('aria-current'), 'true');
  unchanged();
  f.view.setVisible(false);
  assert.deepEqual(writes, [0, 0, 0]); assert.equal(row.children[0].getAttribute('aria-current'), 'false');
  unchanged();
  f.view.syncSidebar({ ...snapshot, availability: { supported: false } });
  assert.deepEqual(writes, [1, 0, 0]); assert.equal(row.hidden, true);
  writes.fill(0);
  f.view.syncSidebar({ ...snapshot, availability: { supported: false } });
  assert.deepEqual(writes, [0, 0, 0]);
});

// 読み取りの各失敗経路で、選択した題と下書きの所属を保つ。
for (const mode of ['read', 'same', 'list', 'owned']) test(`R3: ${mode}失敗で前のスレッドを表示しない`, async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = 'Aの下書き'; await input.fire('input');
  if (mode !== 'same') await f.nodes.find(n => n.dataset.threadId === 'b').fire('click');
  else f.handlers['resident-room:changed']();
  await pause();
  if (mode === 'list' || mode === 'owned') await answer(f, 'resident-room:list', { ok: false, reason: mode === 'owned' ? 'room-owned-elsewhere' : 'read-failed', message: '失敗' });
  else {
    await answer(f, 'resident-room:list', listing);
    await answer(f, 'resident-room:read', { ok: false, message: '失敗' });
  }
  const expected = mode === 'same' ? 'a' : 'b';
  assert.equal(byClass(f, 'resident-room-title-text').textContent, expected);
  const messages = f.nodes.find(n => n.className === 'resident-room-messages');
  assert.equal(messages.attrs['aria-label'], `スレッド「${expected}」の発言`);
  assert.equal(messages.children.some(n => n.tag === 'article'), false);
  assert.equal(f.nodes.find(n => n.tag === 'form').hidden, true);
  assert.equal(f.nodes.find(n => n.className === 'resident-room-band').hidden, true);
  assert.equal(actionsToggle(f).hidden, true);
  // 回復後の選択と、元のスレッドへ戻った下書きを確かめる。
  f.handlers['resident-room:changed'](); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread(expected) });
  assert.equal(input.value, expected === 'a' ? 'Aの下書き' : '');
  if (expected !== 'a') {
    await f.nodes.find(n => n.dataset.threadId === 'a').fire('click'); await pause();
    await answer(f, 'resident-room:list', listing);
    await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
    assert.equal(input.value, 'Aの下書き');
  }
  f.view.setVisible(false);
});

// A13: 確認・送信の待機中に本文が読めなくなっても、応答は失敗表示を壊さない。
for (const action of ['pause', 'post']) for (const ok of [true, false]) test(`A13: ${action}の${ok ? '成功' : '失敗'}が読み取り失敗中に届く`, async () => {
  const announcements = [];
  const f = fixture(null, { announce: text => announcements.push(text) });
  f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '残す下書き'; await input.fire('input');
  const operation = (action === 'pause' ? actionItems(f)[0] : f.nodes.find(n => n.tag === 'button' && n.textContent === '送信')).fire('click');
  const pendingPost = f.pending.shift();
  f.view.refresh(); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: false, message: '本文の失敗' });
  const response = pendingPost;
  assert.equal(response.name, `resident-room:${action}`);
  response.resolve(ok ? { ok: true, thread: 'a', seq: 2 } : { ok: false, message: '操作の失敗' });
  await operation;
  assert.equal(byClass(f, 'resident-room-title-text').textContent, 'a');
  assert.equal(f.nodes.find(n => n.tag === 'form').hidden, true);
  assert.equal(byClass(f, 'resident-room-messages').attrs['aria-label'], 'スレッド「a」の発言');
  if (ok) assert.ok(announcements.includes(action === 'pause' ? 'スレッドを一時停止しました' : '送信しました'));
  await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: { ...thread('a'), stopped: action === 'pause' && ok } });
  if (!ok) assert.equal(byClass(f, 'resident-room-error').textContent, '操作の失敗');
  f.view.setVisible(false);
});

for (const target of ['b', null]) test(`A13: 失敗中から${target || '新規'}へ選び直すと通常表示へ戻る`, async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  f.view.refresh(); await pause(); await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: false, message: '失敗' });
  await f.nodes.find(n => target ? n.dataset.threadId === target : n.tag === 'button' && n.textContent === '新しいスレッドを始める').fire('click');
  await pause(); await answer(f, 'resident-room:list', listing);
  if (target) await answer(f, 'resident-room:read', { ok: true, thread: thread(target) });
  assert.equal(byClass(f, 'resident-room-title-text').textContent, target || '新しいスレッドを始める');
  assert.equal(f.nodes.find(n => n.tag === 'form').hidden, false);
  f.view.setVisible(false);
});

test('アプリの作業記録は発言者と区別し、実体キーで表示を要求し、閉鎖後はボタンを除く', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', { ok: true, threads: [{ id: 'a', title: '作業', messageCount: 1, updatedAt: Date.now() }] });
  const msg = { seq: 1, at: Date.now(), author: { kind: 'system', name: 'アプリ' }, text: '<img src=x onerror=alert(1)>', mentions: [], counted: false, workPane: { key: 'unique-key', pane: '7', purpose: '確認', state: 'busy' } };
  await answer(f, 'resident-room:read', { ok: true, thread: { id: 'a', title: '作業', messages: [msg], deliveries: [], participants: [], stopped: false } });
  const show = f.nodes.find(n => n.tag === 'button' && n.textContent === 'ペイン 7 を表示');
  assert.ok(show); assert.ok(f.nodes.some(n => n.textContent === 'アプリの記録'));
  const click = show.fire('click');
  const call = f.pending.shift();
  assert.equal(call.name, 'resident-room:show-work-pane'); assert.equal(call.value, 'unique-key');
  call.resolve({ ok: false }); await click;
  const summary = f.nodes.find(n => n.className === 'resident-room-work-summary');
  assert.equal(summary.children.map(n => n.textContent).join(''), 'ペイン 7「確認」・閉じました');
  f.view.setVisible(false);
});

test('作業ペインの状態通知は開いた記録を直接更新し、閉鎖でボタンを外す', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  const body = thread('a'); body.messages[0].workPane = { key: 'work', pane: '7', purpose: '<目的>', state: 'busy' };
  await answer(f, 'resident-room:list', { ...listing, threads: [listing.threads[0]] });
  await answer(f, 'resident-room:read', { ok: true, thread: body });
  const article = f.nodes.find(n => n.dataset.seq === 1);
  const notes = article.children.at(-1);
  // 簡易 DOM は子要素の textContent を集約しないため、表示用の3要素を連結する。
  const summaryText = () => notes.children[0].children.map(n => n.textContent).join('');
  assert.equal(summaryText(), 'ペイン 7「<目的>」・処理中');
  const show = notes.children[1]; show.focus();
  for (const [state, label] of [['idle', '待機中'], ['waiting', '入力待ち'], ['failed', '起動に失敗しました'], ['closed', '閉じました']]) {
    f.handlers['resident-room:work-panes-changed']([{  key: 'work', state }]);
    assert.equal(summaryText(), `ペイン 7「<目的>」・${label}`);
    assert.equal(notes.children.filter(n => n.tag === 'button').length, state === 'closed' ? 0 : 1);
    assert.equal(f.pending.length, 0);
    assert.equal(f.doc.activeElement, state === 'closed' ? article : show);
    if (state !== 'closed') assert.equal(notes.children[1], show);
  }
  f.view.setVisible(false);
});

test('要返事: 件数の読み上げ・返事を書く下書き保持・辞退と戻す操作のフォーカス', async () => {
  const f = fixture('{}'); setReplyAgents(f); f.view.setVisible(true); await pause();
  const listed = { ok: true, threads: [{ id: 'a', title: '確認', updatedAt: 1, messageCount: 1, replyCount: 1 }] };
  await answer(f, 'resident-room:list', listed);
  const body = { ...thread('a'), replyCount: 1 };
  Object.assign(body.messages[0], { awaitUserReply: true, userReplyState: 'waiting', author: { kind: 'resident', id: 'haru', name: 'ハル' } });
  await answer(f, 'resident-room:read', { ok: true, thread: body });
  const row = f.nodes.find(n => n.attrs['aria-label']?.startsWith('相談ルーム、要返事'));
  assert.ok(row.attrs['aria-label'].includes('要返事 1 件'));
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '書きかけ'; await input.fire('input');
  const reply = f.nodes.find(n => n.textContent === 'ハルに返事を書く'); await reply.fire('click');
  assert.equal(input.value, '@ハル 書きかけ'); await reply.fire('click'); assert.equal(input.value, '@ハル 書きかけ'); assert.equal(f.doc.activeElement, input);
  const dismiss = f.nodes.find(n => n.textContent === '返事をしない');
  dismiss.focus();
  const operation = dismiss.fire('click'); const call = f.pending.shift(); assert.equal(call.name, 'resident-room:dismiss');
  assert.deepEqual(call.value, { threadId: 'a', seq: 1, dismissed: true }); call.resolve({ ok: true }); await operation;
  assert.equal(f.doc.activeElement.textContent, '要返事に戻す');
  const restore = f.doc.activeElement.fire('click'); const undo = f.pending.shift(); assert.equal(undo.value.dismissed, false); undo.resolve({ ok: true }); await restore;
  assert.equal(f.doc.activeElement.textContent, '返事をしない');
  f.view.setVisible(false); await pause();
  f.pending.splice(0).forEach(p => p.resolve(listed));
});

test('要返事: 相談ルームをしまったまま常駐を停止しても件数を取り直す', async () => {
  const f = fixture('{}');
  const snapshot = { body: f.doc.createElement('div'), summary: f.doc.createElement('span'), availability: { supported: true }, definitions: [{ id: 'haru', name: 'ハル' }], states: new Map() };
  f.view.syncSidebar(snapshot); await pause();
  const listed = { ok: true, threads: [{ id: 'a', title: '確認', updatedAt: 1, messageCount: 1, replyCount: 1 }] };
  await answer(f, 'resident-room:list', listed);
  const row = f.view.row.children[0]; assert.ok(row.attrs['aria-label'].includes('要返事 1 件'));
  snapshot.states.set('haru', { stopped: true }); f.view.syncSidebar(snapshot); await pause();
  await answer(f, 'resident-room:list', { ...listed, threads: [{ ...listed.threads[0], replyCount: 0 }] });
  assert.ok(!row.attrs['aria-label'].includes('要返事'));
});

// #785 のレビュー再現は、既読・宛先・上限・通知を画面の IPC 境界で確かめる。
function setReplyAgents(f, names = ['ハル', 'ハルカ', 'ハル カ']) {
  f.view.syncSidebar({ body: f.doc.createElement('div'), summary: f.doc.createElement('span'), availability: { supported: true },
    definitions: names.map((name, i) => ({ id: i ? `other-${i}` : 'haru', name })), states: new Map() });
}
function replyBody(extra = {}) {
  const body = { ...thread('a'), replyCount: 1, ...extra };
  Object.assign(body.messages[0], { awaitUserReply: true, userReplyState: 'waiting', author: { kind: 'resident', id: 'haru', name: 'ハル' } });
  return body;
}
const replyListing = { ...listing, threads: [{ ...listing.threads[0], replyCount: 1 }] };
const attached = node => { while (node.parentNode) node = node.parentNode; return node.tag === 'section'; };
// 通知先の読み取りが失敗した状態から、利用者の選択と一覧更新を別々に再現する。
for (const route of ['手動選択', '一覧からの消失', '新規スレッド経由']) {
  for (const waiting of [false, true]) test(`#785 A13: 通知先の読み取り失敗後に${route}で移った別スレッドへ発言番号を持ち越さない（要返事${waiting ? 'あり' : 'なし'}）`, async () => {
    const f = fixture(JSON.stringify({ a: 3, b: 3 }));
    const data = { ...listing, threads: listing.threads.map(t => ({ ...t, messageCount: 3 })) };
    const messages = byClass(f, 'resident-room-messages');
    Object.assign(messages, { scrollHeight: 900, clientHeight: 100, scrollTop: 0 });
    await openThread(f, data, roomBody(3));
    f.view.openMessage({ threadId: 'a', seq: 3 }); await pause();
    await answer(f, 'resident-room:list', data);
    await answer(f, 'resident-room:read', { ok: false, message: '読み取り失敗' });

    // 通知先と同じ発言番号を持つ別スレッドを開く。
    const body = { ...roomBody(3), id: 'b', title: 'b' };
    if (waiting) Object.assign(body.messages[0], { awaitUserReply: true, userReplyState: 'waiting' });
    if (route === '新規スレッド経由') {
      await f.nodes.find(n => n.tag === 'button' && n.textContent === '新しいスレッドを始める').fire('click');
      await pause(); await answer(f, 'resident-room:list', data);
    }
    if (route === '一覧からの消失') f.view.refresh();
    else await f.nodes.find(n => n.dataset.threadId === 'b').fire('click');
    await pause();
    await answer(f, 'resident-room:list', { ...data, threads: [data.threads[1]] });
    assert.equal(f.pending[0].value, 'b');
    messages.scrollTop = 0;
    await answer(f, 'resident-room:read', { ok: true, thread: body });
    if (waiting) assert.equal(messages.scrollTop, messages.children.findIndex(n => n.tag === 'article') * 100);
    if (!waiting) assert.equal(messages.scrollTop, 900);
    f.view.setVisible(false);
  });
}
for (const retry of [false, true]) test(`#785 A13: openMessageは最古の要返事より通知の発言を優先する（読み取り${retry ? '再試行' : '成功'}）`, async () => {
  const f = fixture(JSON.stringify({ a: 3 }));
  const body = roomBody(3);
  Object.assign(body.messages[0], { awaitUserReply: true, userReplyState: 'waiting' });
  Object.assign(byClass(f, 'resident-room-messages'), { scrollHeight: 900, clientHeight: 100, scrollTop: 0 });
  await openThread(f, roomListing(3), body);
  f.view.openMessage({ threadId: 'a', seq: 3 }); await pause();
  await answer(f, 'resident-room:list', roomListing(3));
  if (retry) {
    await answer(f, 'resident-room:read', { ok: false, message: '読み取り失敗' });
    await f.nodes.find(n => n.tag === 'button' && n.textContent === 'もう一度読み込む').fire('click');
    await pause(); await answer(f, 'resident-room:list', roomListing(3));
  }
  await answer(f, 'resident-room:read', { ok: true, thread: body });
  const messages = byClass(f, 'resident-room-messages');
  assert.equal(messages.scrollTop, messages.children.findIndex(n => n.tag === 'article' && n.dataset.seq === 3) * 100);
  assert.deepEqual(f.doc.activeElement.focusOptions, { preventScroll: true });
  f.view.setVisible(false);
});
test('#785 A1: 短い要返事を開くと既読になり、続く新着にも追従する。非表示では既読にしない', async () => {
  for (const shown of [true, false]) {
    const f = fixture('{}'); setReplyAgents(f);
    const messages = byClass(f, 'resident-room-messages');
    Object.assign(messages, { scrollHeight: 100, clientHeight: shown ? 300 : 0, scrollTop: 0, getClientRects: () => shown ? [{}] : [] });
    await openThread(f, replyListing, replyBody());
    assert.equal(f.view.row.children[0].attrs['aria-label'].includes('新着'), !shown);
    const body = replyBody(); body.messages.push({ ...thread('a').messages[0], seq: 2 });
    messages.scrollHeight = 600;
    await refreshThread(f, { ...replyListing, threads: [{ ...replyListing.threads[0], messageCount: 2 }] }, body);
    assert.equal(f.view.row.children[0].attrs['aria-label'].includes('新着'), !shown);
    if (shown) assert.equal(messages.scrollTop, 600);
    f.view.setVisible(false);
  }
});
for (const [draft, expected] of [
  ['@ハルカ 下書き', '@ハル @ハルカ 下書き'], ['@ハル カ 下書き', '@ハル @ハル カ 下書き'],
  ['@ハル 下書き', '@ハル 下書き'], ['（@ハル）下書き', '（@ハル）下書き'],
  ['a@ハル 下書き', '@ハル a@ハル 下書き'], ['@ハル\n下書き', '@ハル\n下書き'],
]) test(`#785 A2/U1: 最長一致の宛先を保って返事を書く ${JSON.stringify(draft)}`, async () => {
  const f = fixture(); setReplyAgents(f); await openThread(f, replyListing, replyBody());
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = draft; await input.fire('input');
  await f.nodes.find(n => n.textContent === 'ハルに返事を書く').fire('click');
  assert.equal(input.value, expected); assert.equal(f.doc.activeElement, input);
  f.view.setVisible(false);
});
test('#785 A3: 上限後の最後の辞退で返事を書くを消し、戻すと入力と操作が復帰する', async () => {
  const f = fixture(); setReplyAgents(f);
  const limitedBody = () => {
    const body = replyBody({ limitReached: true, maxRounds: 3 });
    body.messages.push({ ...body.messages[0], seq: 2, userReplyState: 'dismissed', author: { kind: 'resident', id: 'other-1', name: 'ハルカ' } });
    return body;
  };
  await openThread(f, replyListing, limitedBody());
  await refreshThread(f, replyListing, limitedBody());
  // #785 A18 / U6: 入力欄の復帰で隠れるボタンと、フォーカス枠の寸法を与える。
  const messages = byClass(f, 'resident-room-messages'), form = f.nodes.find(n => n.tag === 'form');
  Object.assign(messages, { scrollTop: 100, scrollHeight: 2000, clientHeight: 200,
    getBoundingClientRect: () => ({ top: 0, bottom: form.hidden ? 400 : 200 }) });
  f.doc.defaultView = { getComputedStyle: () => ({ outlineWidth: '2px', outlineOffset: '2px' }) };
  const createElement = f.doc.createElement.bind(f.doc);
  f.doc.createElement = tag => {
    const node = createElement(tag);
    if (tag === 'button') node.getBoundingClientRect = () => ({ top: 400 - messages.scrollTop, bottom: 430 - messages.scrollTop });
    return node;
  };
  await messages.fire('scroll');
  const change = async (text, dismissed) => {
    const button = f.nodes.find(n => attached(n) && n.textContent === text);
    button.focus();
    const operation = button.fire('click'); const call = f.pending.shift(); call.resolve({ ok: true }); await operation;
    const body = limitedBody(); body.replyCount = dismissed ? 0 : 1;
    body.messages[0].userReplyState = dismissed ? 'dismissed' : 'waiting';
    await pause(); await answer(f, 'resident-room:list', { ...replyListing, threads: [{ ...replyListing.threads[0], replyCount: body.replyCount }] });
    await answer(f, 'resident-room:read', { ok: true, thread: body });
  };
  await change('返事をしない', true);
  assert.equal(f.nodes.find(n => n.tag === 'form').hidden, true);
  assert.equal(f.nodes.some(n => attached(n) && n.textContent.endsWith('に返事を書く')), false);
  assert.equal(f.doc.activeElement.textContent, '要返事に戻す');
  assert.equal(messages.scrollTop, 100, '一覧が広がる辞退では位置を変えない');
  await change('要返事に戻す', false);
  assert.equal(messages.scrollTop, 234, '再描画後もフォーカス枠の下端まで見える最小量だけ動く');
  assert.deepEqual(f.doc.activeElement.focusOptions, { preventScroll: true });
  assert.equal(f.nodes.find(n => n.tag === 'form').hidden, false);
  assert.ok(f.nodes.some(n => attached(n) && n.textContent === 'ハルに返事を書く'));
  f.view.setVisible(false);
});
test('#785 U2: 上限後の返事を記録だけと表示せず、届かない宛先へ理由を出す', async () => {
  const f = fixture(); setReplyAgents(f); const body = replyBody({ limitReached: true, maxRounds: 3 });
  body.messages.push({ seq: 2, at: 2, author: { kind: 'human' }, text: '@ハル @ハルカ 回答',
    mentions: [{ id: 'haru', name: 'ハル', status: 'queued' }, { id: 'other-1', name: 'ハルカ', status: 'limit-reached' }] });
  await openThread(f, replyListing, body);
  assert.ok(f.nodes.some(n => attached(n) && n.textContent.includes('常駐同士の会話は終了しました')));
  assert.equal(f.nodes.some(n => attached(n) && n.className === 'resident-room-divider' && n.textContent.includes('誰にも届きません')), false);
  assert.equal(byClass(f, 'resident-room-band').children.some(n => n.textContent.includes('誰にも届きません')), false);
  assert.ok(f.nodes.some(n => attached(n) && n.textContent === '@ハルカ は常駐同士の会話が終了し、要返事もないため届いていません'));
  f.view.setVisible(false);
});
test('#785 A6: 要返事を先頭に表示しても最終時刻は全スレッドの最大値', async () => {
  const f = fixture();
  const threads = [{ ...listing.threads[0], replyCount: 1, updatedAt: 1 }, { ...listing.threads[1], updatedAt: 3600000 }];
  await openThread(f, { ...listing, threads }, thread('a'));
  assert.ok(byClass(f, 'resident-room-row-sub').textContent.endsWith(new Date(3600000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })));
  f.view.setVisible(false);
});
test('#785 U3: 入力が落ち着いた宛先と件数だけ読み上げ、再確認と古い応答は繰り返さない', async () => {
  const spoken = [], scheduled = new Map(); let nextTimer = 0, preview = { ok: true, recipients: [{ name: 'ハル' }], count: 1 };
  const f = fixture('{}', { announce: text => spoken.push(text), preview: () => preview,
    setTimeout(fn) { scheduled.set(++nextTimer, fn); return nextTimer; }, clearTimeout(id) { scheduled.delete(id); } });
  const settle = () => { const jobs = [...scheduled.values()]; scheduled.clear(); jobs.forEach(fn => fn()); };
  setReplyAgents(f); await openThread(f, replyListing, replyBody()); spoken.length = 0;
  const input = f.nodes.find(n => n.tag === 'textarea');
  input.value = '返'; await input.fire('input'); input.value = '返事'; await input.fire('input');
  assert.deepEqual(spoken, []); settle();
  assert.deepEqual(spoken, ['ハル に届きます。1 件が返事済みになります。']);
  await refreshThread(f, replyListing, replyBody()); settle(); assert.equal(spoken.length, 1);
  preview = { ok: true, recipients: [{ name: 'ハル' }], count: 2 }; input.value = '返事追加'; await input.fire('input'); settle();
  assert.equal(spoken.at(-1), 'ハル に届きます。2 件が返事済みになります。');
  preview = { ok: true, recipients: [{ name: 'ハルカ' }], count: 0 }; input.value = '@ハルカ 返事'; await input.fire('input'); settle();
  assert.equal(spoken.at(-1), 'ハルカ に届きます。');
  preview = { ok: true, recipients: [], count: 0 }; input.value = '@不明'; await input.fire('input'); settle();
  assert.ok(spoken.at(-1).includes('誰にも届きません'));
  const count = spoken.length; let resolveOld;
  preview = new Promise(resolve => { resolveOld = resolve; }); input.value = '古い返事'; await input.fire('input');
  preview = { ok: true, recipients: [{ name: 'ハルカ' }], count: 3 }; input.value = '新しい返事'; await input.fire('input');
  resolveOld({ ok: true, recipients: [{ name: '古い宛先' }], count: 9 }); await Promise.resolve(); await Promise.resolve(); settle();
  assert.equal(spoken.length, count + 1); assert.equal(spoken.at(-1), 'ハルカ に届きます。3 件が返事済みになります。');
  await input.fire('compositionstart'); input.value = '変換中'; await input.fire('input'); settle(); assert.equal(spoken.length, count + 1);
  await input.fire('compositionend'); f.view.setVisible(false); await Promise.resolve(); settle(); assert.equal(spoken.length, count + 1);
});
test('#785 U4: 読み取り失敗中は通知し、復旧しても同じ発言を再通知しない', async () => {
  const { notifyRoomReplies } = require('../utils/residentRoomNotification');
  const f = fixture(); setReplyAgents(f); await openThread(f, replyListing, replyBody());
  const visible = () => f.sent.filter(s => s.name === 'resident-room:visible').at(-1)?.value;
  assert.equal(visible(), 'a');
  f.view.refresh(); await pause(); await answer(f, 'resident-room:list', replyListing);
  await answer(f, 'resident-room:read', { ok: false, message: '一時的な失敗' });
  assert.equal(visible(), null);
  let claimed = false; const shown = [];
  const deps = { room: { async claimNotifications() { if (claimed) return []; claimed = true; return [{ threadId: 'a', seq: 2, name: 'ハル', title: '相談', text: '質問' }]; } },
    Notification: class { static isSupported() { return true; } on() {} show() { shown.push(1); } }, enabled: () => true, isVisible: id => visible() === id, announce() {}, open() {}, push: async () => {} };
  await notifyRoomReplies(deps); assert.equal(shown.length, 1);
  await refreshThread(f, replyListing, replyBody()); assert.equal(visible(), 'a');
  await notifyRoomReplies(deps); assert.equal(shown.length, 1);
  f.view.setVisible(false);
});

// #785 W1: 寸法が変わらない覆いも、属性変更だけで通知抑止を解除する。
for (const coveredBy of ['設定・確認ダイアログ', 'アプリ内ブラウザの全面表示']) {
  test(`#785 W1: ${coveredBy}の背後は通知を抑止せず、解除時に表示と既読を更新する`, async () => {
    let mutate, resize; const observations = [], saved = [];
    const f = fixture(JSON.stringify({ a: 0 }), {
      defaultView: { ResizeObserver: class { constructor(callback) { resize = callback; } observe() {} }, MutationObserver: class {
        constructor(callback) { mutate = callback; }
        observe(target, options) { observations.push({ target, options }); }
      } },
      storage: { getItem: () => JSON.stringify({ a: 0 }), setItem: (_, value) => saved.push(JSON.parse(value)) },
    });
    const ancestor = f.doc.createElement('div');
    f.doc.body.append(ancestor); ancestor.append(f.view.element);
    // モーダルは #root、全面ブラウザはその直下の相談ルームを inert にする。
    const coverTarget = coveredBy === '設定・確認ダイアログ' ? ancestor : f.view.element;
    ancestor.contains = node => node === f.view.element;
    f.view.element.closest = () => ancestor.inert || f.view.element.inert ? coverTarget : null;
    const messages = byClass(f, 'resident-room-messages');
    Object.assign(messages, { scrollHeight: 100, clientHeight: 100, scrollTop: 0 });
    await openThread(f);
    const reported = () => f.sent.filter(s => s.name === 'resident-room:visible').at(-1).value;
    assert.equal(reported(), 'a');
    coverTarget.inert = true;
    assert.ok(mutate, 'inert の変更を監視する');
    assert.ok(observations.some(o => o.target === f.doc.body && o.options.subtree && o.options.attributeFilter.includes('inert')));
    mutate([{ target: coverTarget, attributeName: 'inert' }]);
    assert.equal(reported(), null);
    const before = saved.at(-1).a;
    await refreshThread(f, roomListing(2), roomBody(2));
    assert.equal(reported(), null);
    assert.equal(saved.at(-1).a, before, '覆われている間の新着を既読にしない');
    // 途中を読んでいるときは、覆いが外れても未読を残す。
    Object.assign(messages, { scrollHeight: 1000, scrollTop: 100 });
    coverTarget.inert = false;
    mutate([{ target: coverTarget, attributeName: 'inert' }]);
    assert.equal(reported(), 'a');
    assert.equal(saved.at(-1).a, before);
    coverTarget.inert = true; mutate([{ target: coverTarget, attributeName: 'inert' }]);
    Object.assign(messages, { scrollHeight: 100, scrollTop: 0 });
    coverTarget.inert = false; mutate([{ target: coverTarget, attributeName: 'inert' }]);
    assert.equal(reported(), 'a');
    assert.equal(saved.at(-1).a, 2, '末尾を見ていた場合は解除時に既読にする');
    // 一覧への切り替えなど、本文自体が非表示のときも通知を抑止しない。
    messages.getClientRects = () => []; resize(); assert.equal(reported(), null);
    messages.getClientRects = () => [{}]; resize(); assert.equal(reported(), 'a');
    // 別の層の変化と、しまった後の変化では表示中に戻さない。
    const count = f.sent.length;
    mutate([{ target: f.doc.createElement('div'), attributeName: 'inert' }]);
    assert.equal(f.sent.length, count);
    f.view.setVisible(false);
    mutate([{ target: coverTarget, attributeName: 'inert' }]);
    assert.equal(reported(), null);
  });
}
test('A1 開いているスレッドで開始の次に追加された作成結果の URL を描画する', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  const started = thread('a', 'issue の作成を開始しました。');
  await answer(f, 'resident-room:read', {ok: true, thread: started});
  assert.ok(f.nodes.some(n => n.textContent === started.messages[0].text));
  const url = 'https://github.com/owner/repo/issues/42';
  const result = { ...started, messages: [...started.messages, {...started.messages[0], seq: 2, text: `issue を作成しました。${url}`}] };
  f.handlers['resident-room:changed'](); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', {ok: true, thread: result});
  assert.ok(f.nodes.some(n => n.textContent.includes(url)));
  f.view.setVisible(false);
});

// #785 E1: IPC の応答と再読み込みの順序を制御し、両方向・上限前後を網羅する。
for (const limited of [false, true]) for (const dismissed of [false, true]) {
  for (const order of ['read-before-response', 'response-before-read', 'read-after-response']) for (const moveAway of [false, true]) {
    test(`#785 E1: ${limited ? '上限後' : '上限前'}・${dismissed ? '戻す' : '辞退'}・${order}・別へ移動${moveAway}`, async () => {
      const f = fixture(); setReplyAgents(f);
      // 実 DOM と同じく、選択中の子孫が取り除かれたら BODY へフォーカスを落とす。
      const createElement = f.doc.createElement.bind(f.doc);
      f.doc.createElement = tag => {
        const node = createElement(tag), replace = node.replaceChildren;
        node.replaceChildren = function (...items) {
          let active = f.doc.activeElement;
          while (active && active !== this) active = active.parentNode;
          if (active === this && f.doc.activeElement !== this) f.doc.activeElement = f.doc.body;
          replace.call(this, ...items);
        };
        return node;
      };
      const body = (next = false) => {
        const value = replyBody({ limitReached: limited, maxRounds: 3 });
        value.messages[0].userReplyState = (next ? !dismissed : dismissed) ? 'dismissed' : 'waiting';
        value.replyCount = value.messages[0].userReplyState === 'waiting' ? 1 : 0;
        return value;
      };
      const initial = body();
      if (limited && order === 'read-after-response') initial.limitReached = false;
      await openThread(f, replyListing, initial);
      const toggle = () => f.nodes.find(n => attached(n) && n.textContent === (dismissed ? '返事をしない' : '要返事に戻す'));
      const original = f.nodes.find(n => attached(n) && n.textContent === (dismissed ? '要返事に戻す' : '返事をしない'));
      original.focus();
      const operation = original.fire('click');
      const call = f.pending.shift(); assert.equal(call.name, 'resident-room:dismiss');
      const other = f.nodes.find(n => n.textContent === '新しいスレッドを始める');
      if (moveAway) other.focus();
      if (order !== 'read-after-response') {
        f.tick(); await pause(); await answer(f, 'resident-room:list', replyListing);
      }
      if (order === 'read-before-response') {
        await answer(f, 'resident-room:read', { ok: true, thread: body(true) });
        const pendingToggle = toggle();
        assert.ok(f.doc.activeElement === (moveAway ? other : pendingToggle), '応答待ちの再描画でも選択先を保つ');
        const duplicate = pendingToggle.fire('click');
        assert.equal(f.pending.filter(p => p.name === 'resident-room:dismiss').length, 0, '再描画中の二重操作を防ぐ');
        await duplicate;
      }
      call.resolve({ ok: true }); await operation;
      if (order === 'response-before-read') await answer(f, 'resident-room:read', { ok: true, thread: body(true) });
      else await refreshThread(f, replyListing, body(true));
      assert.ok(f.doc.activeElement === (moveAway ? other : toggle()), '操作中の選択先を保持する');
      assert.ok(moveAway || attached(f.doc.activeElement), 'フォーカスは表示中のボタンに残る');
      assert.notEqual(toggle().getAttribute('aria-disabled'), 'true');
      f.view.setVisible(false); await pause();
      f.pending.splice(0).forEach(p => p.resolve(replyListing));
    });
  }
}

// #785 E2: 実寸法の代わりに、スクロールと再描画で変わるボタン座標を与える。
for (const scenario of ['offscreen', 'bottom', 'bottom-visible', 'visible']) test(`#785 E2: 更新時のフォーカス補正は読む位置と末尾追従を優先する ${scenario}`, async () => {
  const f = fixture('{}'); setReplyAgents(f);
  const messages = byClass(f, 'resident-room-messages');
  Object.assign(messages, { scrollHeight: 2000, clientHeight: 200, scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: 200 }) });
  const body = replyBody();
  await openThread(f, replyListing, body);
  const toggle = f.nodes.find(n => attached(n) && n.textContent === '返事をしない');
  toggle.focus();
  const operation = toggle.fire('click'); f.pending.shift().resolve({ ok: true }); await operation;
  const dismissed = structuredClone(body); dismissed.messages[0].userReplyState = 'dismissed'; dismissed.replyCount = 0;
  await refreshThread(f, replyListing, dismissed);
  const following = scenario.startsWith('bottom');
  const buttonTop = scenario === 'bottom-visible' ? 1850 : 100;
  const target = f.doc.activeElement;
  target.getBoundingClientRect = () => ({ top: buttonTop - messages.scrollTop, bottom: buttonTop + 30 - messages.scrollTop });
  messages.scrollTop = following ? 1800 : scenario === 'offscreen' ? 800 : 50;
  await messages.fire('scroll');
  const before = messages.scrollTop;
  // 読み取りの応答を待っている間に、次の描画だけボタンの位置を変える。
  f.view.refresh(); await pause(); await answer(f, 'resident-room:list', replyListing);
  const response = f.pending.find(p => p.name === 'resident-room:read');
  const next = structuredClone(dismissed);
  if (following) { messages.scrollHeight = 2400; next.messages.push({ ...next.messages[0], seq: 2, awaitUserReply: false }); }
  if (scenario === 'visible') {
    next.messages[0].userReplyState = 'waiting'; next.replyCount = 1;
    const createElement = f.doc.createElement.bind(f.doc);
    f.doc.createElement = tag => {
      const node = createElement(tag);
      if (tag === 'button') node.getBoundingClientRect = () => ({ top: 300 - messages.scrollTop, bottom: 330 - messages.scrollTop });
      return node;
    };
  }
  response.resolve({ ok: true, thread: next }); f.pending.splice(f.pending.indexOf(response), 1); await pause();
  if (scenario === 'offscreen') assert.equal(messages.scrollTop, before);
  if (following) assert.equal(messages.scrollTop, 2400);
  if (scenario === 'visible') assert.equal(messages.scrollTop, 130);
  // 後続更新でも保存位置や末尾追従を変更しない。
  const position = messages.scrollTop;
  await refreshThread(f, replyListing, structuredClone(next));
  assert.equal(messages.scrollTop, position);
  f.view.setVisible(false);
});

// #785 U7: 消える操作の種類と遷移先は単体テストで網羅する。
for (const initial of ['waiting', 'dismissed']) for (const state of ['paused', 'answered', 'ended']) {
  for (const control of ['toggle', 'write', 'elsewhere']) test(`#785 U7: ${initial}→${state} の ${control} のフォーカス`, async () => {
    const f = fixture('{}'); setReplyAgents(f);
    const body = replyBody(); body.messages[0].userReplyState = initial;
    await openThread(f, replyListing, body);
    const article = f.nodes.find(n => n.tag === 'article');
    const target = f.nodes.find(n => attached(n) && n.textContent === (control === 'write' ? 'ハルに返事を書く' : initial === 'waiting' ? '返事をしない' : '要返事に戻す'));
    const input = f.nodes.find(n => n.tag === 'textarea');
    (control === 'elsewhere' ? input : target).focus();
    const next = replyBody(); next.messages[0].userReplyState = state;
    f.view.refresh(); await pause(); await answer(f, 'resident-room:list', replyListing);
    await answer(f, 'resident-room:read', { ok: true, thread: next });
    assert.equal(f.doc.activeElement, control === 'elsewhere' ? input : article);
    if (control !== 'elsewhere') {
      assert.equal(article.attrs.tabindex, '-1'); assert.deepEqual(article.focusOptions, { preventScroll: true });
    }
    f.view.setVisible(false);
  });
}
for (const initial of ['waiting', 'dismissed']) test(`#785 A22: ${initial}の保存失敗を更新で保持し、再操作と状態変更で消す`, async () => {
  const f = fixture('{}'); setReplyAgents(f);
  const makeBody = () => { const body = replyBody(); body.messages[0].userReplyState = initial; return body; };
  await openThread(f, listing, makeBody());
  const toggle = () => f.nodes.find(n => attached(n) && n.textContent === (initial === 'waiting' ? '返事をしない' : '要返事に戻す'));
  const alert = byClass(f, 'resident-room-error');
  const fail = async () => {
    const operation = toggle().fire('click');
    await answer(f, 'resident-room:dismiss', { ok: false, message: '保存できません。もう一度操作してください。' }); await operation;
  };
  const refresh = async (body = makeBody(), data = listing) => {
    f.view.refresh(); await pause(); await answer(f, 'resident-room:list', data);
    if (data.threads.length) await answer(f, 'resident-room:read', { ok: true, thread: body });
  };
  await fail(); const errorText = alert.textContent;
  // 同文の再代入は aria-live の読み上げを繰り返すため検知する。
  let writes = 0, text = alert.textContent;
  Object.defineProperty(alert, 'textContent', { get: () => text, set: value => { writes++; text = value; } });
  await refresh(); assert.equal(alert.textContent, errorText); assert.equal(alert.hidden, false); assert.equal(writes, 0);
  await f.nodes.find(n => n.dataset.threadId === 'b').fire('click'); await pause();
  await answer(f, 'resident-room:list', listing); await answer(f, 'resident-room:read', { ok: true, thread: thread('b') });
  assert.equal(alert.hidden, true);
  await f.nodes.find(n => n.dataset.threadId === 'a').fire('click'); await pause();
  await answer(f, 'resident-room:list', listing); await answer(f, 'resident-room:read', { ok: true, thread: makeBody() });
  assert.equal(alert.textContent, errorText);
  const retry = toggle().fire('click'); assert.equal(alert.hidden, true);
  await answer(f, 'resident-room:dismiss', { ok: false, message: errorText }); await retry;
  const changed = makeBody(); changed.messages[0].userReplyState = 'answered';
  await refresh(changed); assert.equal(alert.hidden, true);
  await refresh(); assert.equal(alert.hidden, true, '古い状態に戻っても失敗を復活させない');
  await fail(); await refresh(null, { ok: true, threads: [] }); assert.equal(alert.hidden, true);
  await refresh(); assert.equal(alert.hidden, true, 'スレッド消失で失敗を破棄する');
  f.view.setVisible(false);
});

test('#785 U7: 返事を書くボタンを作り直しても同じ操作へフォーカスを保つ', async () => {
  const f = fixture('{}'); setReplyAgents(f); await openThread(f, replyListing, replyBody());
  f.nodes.find(n => attached(n) && n.textContent === 'ハルに返事を書く').focus();
  const next = replyBody(); next.messages[0].userReplyState = 'dismissed';
  await refreshThread(f, replyListing, next);
  assert.equal(f.doc.activeElement.textContent, 'ハルに返事を書く'); assert.ok(attached(f.doc.activeElement));
  assert.deepEqual(f.doc.activeElement.focusOptions, { preventScroll: true });
  f.view.setVisible(false);
});

async function addReviewDraft(f, name) {
  const input = f.nodes.find(n => n.tag === 'textarea');
  await input.fire('paste', { clipboardData: { getData: () => '', files: [{ name, size: 10, arrayBuffer: async () => new ArrayBuffer(10) }] }, preventDefault() {} });
  await pause();
  await answer(f, 'resident-room:attachment-import', { ok: true, attachment: { id: name, name, thumbnail: 'data:image/png;base64,AA==' } });
}

// #813: 待ち時間中の連続操作と、画面の作り直しを含めて状態を確認する。
test('#813 A2/U5: 復元した画像と連続した貼り付け・選択・ドロップを順番に取り込む', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  await addReviewDraft(f, 'restored.png');
  const input = f.nodes.find(n => n.tag === 'textarea'), picker = f.nodes.find(n => n.type === 'file');
  const detail = f.nodes.find(n => n.className === 'resident-room-detail');
  const submit = f.nodes.find(n => n.textContent === '送信');
  let finish;
  const file = name => ({ name, size: 10, arrayBuffer: async () => new ArrayBuffer(10) });
  const first = { ...file('one.png'), arrayBuffer: () => new Promise(resolve => { finish = resolve; }) };
  await input.fire('paste', { clipboardData: { getData: () => '', files: [first] }, preventDefault() {} });
  picker.files = [file('two.png')]; await picker.fire('change');
  await detail.fire('drop', { dataTransfer: { types: ['Files'], files: [file('three.png'), file('over.png')] }, preventDefault() {} });
  assert.equal(submit.attrs['aria-disabled'], 'true');
  assert.equal(f.nodes.find(n => n.textContent === '画像を添付').disabled, false);
  finish(new ArrayBuffer(10)); await pause();
  for (const name of ['one.png', 'two.png', 'three.png']) {
    const item = f.pending.shift(); assert.equal(item.name, 'resident-room:attachment-import'); assert.equal(item.value.name, name); assert.equal(item.value.thread, 'a');
    item.resolve({ ok: true, attachment: { id: name, name, thumbnail: 'data:image/png;base64,AA==' } }); await pause();
  }
  assert.equal(f.pending.some(n => n.name === 'resident-room:attachment-import'), false);
  assert.equal(submit.attrs['aria-disabled'], 'false');
  assert.ok(f.nodes.some(n => n.textContent.includes('上限を超えた画像')));
  assert.equal(f.nodes.find(n => n.className === 'resident-room-draft-images').children.length, 4);
});

for (const removeLast of [false, true]) for (const closed of [{ limitReached: true, maxRounds: 10 }]) test(`#813 A12/U18: 停止帯の再描画と取消後のフォーカス ${JSON.stringify(closed)}・末尾取消${removeLast}`, async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  await addReviewDraft(f, 'one.png'); await addReviewDraft(f, 'two.png');
  f.nodes.find(n => n.tag === 'textarea').focus();
  f.view.refresh(); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: { ...thread('a'), ...closed } });
  const band = f.nodes.find(n => n.className === 'resident-room-band');
  const gallery = f.nodes.find(n => n.className === 'resident-room-draft-images');
  const note = f.nodes.find(n => n.textContent === '添付した画像 2 枚（未送信）');
  const start = band.children.find(n => n.tag === 'button');
  assert.equal(f.doc.activeElement, start);
  await refreshThread(f, listing, { ...thread('a'), ...closed });
  assert.equal(band.querySelector('button'), gallery.querySelector('button'));
  assert.equal(f.doc.activeElement, start);
  const grouped = band.children.indexOf(note) < band.children.indexOf(gallery) && band.children.indexOf(gallery) < band.children.indexOf(start);
  for (const remaining of [1, 0]) {
    const remove = gallery.children[removeLast ? gallery.children.length - 1 : 0].children.find(n => n.tag === 'button');
    const cancelling = remove.fire('click'); await pause();
    await answer(f, 'resident-room:attachment-cancel', { ok: true }); await cancelling;
    if (remaining) {
      assert.equal(note.textContent, '添付した画像 1 枚（未送信）');
      assert.equal(f.doc.activeElement, gallery.querySelector('button'));
    }
  }
  assert.equal(note.parentNode, null); assert.equal(gallery.hidden, true); assert.equal(f.doc.activeElement, start); assert.equal(grouped, true);
  // 帯の再作成後も、新しい帯のボタンへ戻る。
  await refreshThread(f, listing, { ...thread('a'), ...closed, maxRounds: 11 });
  const rebuilt = band.children.find(n => n.tag === 'button');
  assert.notEqual(rebuilt, start);
  f.nodes.find(n => n.tag === 'textarea').focus();
  await refreshThread(f, listing, { ...thread('a'), ...closed, maxRounds: 11 });
  assert.equal(f.doc.activeElement, rebuilt);
});

test('#813 U1/U2/U3/U4/U9/U10: 案内・送信操作・番号・配達注意の順序と単一画像の拡大', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  const drop = f.nodes.find(n => n.className === 'resident-room-drop-hint');
  assert.deepEqual(drop.children.map(n => n.textContent), ['ここで離すと、返事に画像を添付します', 'まだ送信はされません']);
  const actions = f.nodes.find(n => n.className === 'resident-room-actions');
  assert.deepEqual(actions.children.map(n => n.textContent), ['画像を添付', '送信']);
  assert.match(f.nodes.find(n => n.tag === 'textarea').placeholder, /^メッセージを入力（(⌘|Ctrl) \+ Enter で送信）$/);
  await answer(f, 'resident-room:list', listing);
  const body = thread('a'); body.messages[0].attachments = [{ id: 'one', name: 'screen.png' }];
  await answer(f, 'resident-room:read', { ok: true, thread: body });
  const tile = f.nodes.find(n => n.className.includes('resident-room-sent-image') && n.tag === 'button');
  const article = f.nodes.find(n => n.tag === 'article');
  assert.ok(article.children.findIndex(n => n.className === 'resident-room-sent-images') < article.children.findIndex(n => n.className === 'resident-room-warning'));
  await answer(f, 'resident-room:attachment-image', { ok: true, data: 'data:image/png;base64,AA==' });
  assert.equal(tile.parentNode.children[1].textContent, '画像1');
  // 実ブラウザを起動せず dialog の呼び出しとフォーカス先を記録する。
  const createElement = f.doc.createElement;
  f.doc.createElement = tag => { const node = createElement(tag); if (tag === 'dialog') node.showModal = () => {}; return node; };
  await tile.fire('click');
  assert.equal(f.nodes.find(n => n.textContent === '前の画像').hidden, true);
  assert.equal(f.nodes.find(n => n.textContent === '次の画像').hidden, true);
  assert.equal(f.doc.activeElement.textContent, '閉じる');
});

test('#814 利用者の操作が必要か5分超の配達待ちは時刻の上も黄色にし、外れたら戻す', async () => {
  let time = 100000;
  const f = fixture(null, { now: () => time }); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  const body = thread('a');
  const wait = (to, waitReason) => ({ kind: 'message', seq: 1, to, residentName: to, state: 'unread', at: 90000, waitChecked: true, waitReason });
  const read = async (...deliveries) => {
    body.deliveries = deliveries;
    await answer(f, 'resident-room:read', { ok: true, thread: structuredClone(body) });
    const mark = f.nodes.find(n => n.attrs['aria-hidden'] === 'true' && n.textContent === '配達待ち');
    return mark.toggled['resident-room-warning'];
  };
  const again = async (...deliveries) => { f.tick(); await pause(); await answer(f, 'resident-room:list', listing); return read(...deliveries); };
  assert.equal(await read(wait('和田', 'waiting')), true);
  assert.equal(await again(wait('和田', 'busy')), false);
  assert.equal(await again(wait('和田', 'busy'), wait('植草', 'error')), true);
  assert.equal(await again(wait('和田', 'busy')), false);
  time += 600000;
  assert.equal(await again(wait('和田', 'busy')), true);
});

test('#813 U8: 画像だけの拒否理由は入力欄付近の alert に一度だけ出す', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  await addReviewDraft(f, 'one.png');
  const sending = f.nodes.find(n => n.textContent === '送信').fire('click'); await pause();
  const message = '画像だけでは誰にも届きません。届けたい相手を @名前 で書いてください。';
  await answer(f, 'resident-room:post', { ok: false, message }); await sending;
  const alerts = f.nodes.filter(n => n.attrs.role === 'alert' && !n.hidden && n.textContent === message);
  assert.equal(alerts.length, 1); assert.equal(alerts[0].parentNode.tag, 'form');
  assert.equal(f.doc.activeElement.tag, 'textarea');
});


test('#813 A1: 画面の準備後に main の画像下書きをスレッドへ復元する', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', { ...listing, draftAttachments: [{ id: 'one', thread: 'a', name: 'one.png', thumbnail: 'data:image/png;base64,AA==' }] });
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  assert.equal(f.nodes.find(n => n.className === 'resident-room-draft-images').children.length, 1);
});

for (const check of ['U9', 'U10']) test(`#813 ${check}: 画像の表示順と拡大時の操作`, async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  const body = thread('a'); body.messages[0].attachments = [{ id: 'one', name: 'screen.png' }];
  await answer(f, 'resident-room:read', { ok: true, thread: body });
  const tile = f.nodes.find(n => n.tag === 'button' && n.className.includes('resident-room-sent-image'));
  if (check === 'U10') {
    const article = f.nodes.find(n => n.tag === 'article');
    assert.equal(article.children[2].className, 'resident-room-sent-images');
  } else {
    const createElement = f.doc.createElement;
    f.doc.createElement = tag => { const node = createElement(tag); if (tag === 'dialog') node.showModal = () => {}; return node; };
    await tile.fire('click');
    assert.equal(f.nodes.find(n => n.textContent === '前の画像').hidden, true);
    assert.equal(f.nodes.find(n => n.textContent === '次の画像').hidden, true);
    assert.equal(f.doc.activeElement.textContent, '閉じる');
  }
});

for (const via of ['Escape', '閉じる']) test(`#813 E1/A19: ${via} で画像を閉じ、共通モーダル管理を解除して元の画像へ戻る`, async () => {
  let onEscape = null;
  const counts = [];
  let focusTraps;
  const f = fixture(null, {
    escapeLayers: { register(handler) { onEscape = handler; return () => { onEscape = null; }; } },
    focusTraps: { activate: (...args) => focusTraps.activate(...args) },
  });
  // 実際の共通管理で、モーダル数の通知と背後の無効化も確認する。
  f.doc.addEventListener = () => {};
  f.doc.removeEventListener = () => {};
  focusTraps = createFocusTrapStack(f.doc, count => counts.push(count));
  f.doc.body.append(f.view.element);
  f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  const body = thread('a'); body.messages[0].attachments = [{ id: 'one', name: 'screen.png' }];
  await answer(f, 'resident-room:read', { ok: true, thread: body });
  await answer(f, 'resident-room:attachment-image', { ok: true, data: 'data:image/png;base64,AA==' });
  // ブラウザの close イベントを模して、両方の終了操作が同じ後片付けを通ることを確かめる。
  const createElement = f.doc.createElement;
  let dialog;
  f.doc.createElement = tag => {
    const node = createElement(tag);
    if (tag === 'dialog') {
      dialog = node;
      node.contains = target => { for (; target; target = target.parentNode) if (target === node) return true; return false; };
      node.showModal = () => { node.open = true; };
      node.close = () => node.fire('close');
    }
    return node;
  };
  const tile = f.nodes.find(n => n.tag === 'button' && n.className.includes('resident-room-sent-image'));
  const focusTile = tile.focus.bind(tile);
  tile.focus = () => {
    assert.deepEqual(counts, [1, 0]);
    assert.equal(onEscape, null);
    assert.notEqual(f.view.element.inert, true);
    focusTile();
  };
  await tile.fire('click');
  assert.equal(dialog.open, true);
  assert.deepEqual(counts, [1]);
  assert.equal(f.view.element.inert, true);
  assert.equal(typeof onEscape, 'function');
  assert.equal(f.doc.activeElement.textContent, '閉じる');
  if (via === 'Escape') await onEscape();
  else await f.doc.activeElement.fire('click');
  assert.equal(onEscape, null);
  assert.deepEqual(counts, [1, 0]);
  assert.equal(dialog.parentNode, null);
  assert.equal(f.doc.activeElement, tile);
  f.view.setVisible(false);
});

// #814: チャット風の表示と宛先ボタン。
const chatAgents = [{ id: 'wada', name: '和田' }, { id: 'wada2', name: '和田2' }, { id: 'ueda', name: '植草' }];
async function chatFixture(messages, states = new Map(), saved = '{}') {
  const f = fixture(saved);
  f.view.syncSidebar({ body: f.doc.createElement('div'), summary: f.doc.createElement('span'), definitions: chatAgents, availability: { supported: true }, states });
  f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', { ok: true, threads: [{ id: 'a', title: 'a', messageCount: messages.length, updatedAt: 1 }] });
  await answer(f, 'resident-room:read', { ok: true, thread: { id: 'a', title: 'a', messages, deliveries: [] } });
  return f;
}
const toButton = (f, label) => f.nodes.find(n => n.className === 'resident-room-to-button' && n.children.map(child => child.textContent).join('') === label);
const resident = (seq, name, extra = {}) => ({ seq, at: 1, author: { kind: 'resident', id: name, name }, text: '本文', mentions: [], ...extra });

test('#814 宛先ボタンは手入力と押下状態を同期し、前方一致する別の宛先を残して付け外しする', async () => {
  const f = await chatFixture([resident(1, '和田')]);
  const input = f.nodes.find(n => n.tag === 'textarea');
  input.value = '@和田2 確認'; await input.fire('input');
  assert.equal(toButton(f, '@和田2').attrs['aria-pressed'], 'true');
  assert.equal(toButton(f, '@和田').attrs['aria-pressed'], 'false');
  await toButton(f, '@和田').fire('click', { detail: 1 });
  assert.equal(input.value, '@和田2 @和田 確認');
  assert.equal(toButton(f, '@和田').attrs['aria-pressed'], 'true');
  assert.equal(f.doc.activeElement, input);
  await toButton(f, '@和田').fire('click', { detail: 0 });
  assert.equal(input.value, '@和田2 確認');
});

test('#814 宛先の見出しは常駐の増減に合わせて人数を示し、読み上げのグループ名は変えない', async () => {
  const f = await chatFixture([resident(1, '和田')]);
  const group = f.nodes.find(n => n.className === 'resident-room-to-buttons');
  const label = group.parentNode.children[0];
  const sync = definitions => f.view.syncSidebar({ body: f.doc.createElement('div'), summary: f.doc.createElement('span'), definitions, availability: { supported: true }, states: new Map() });
  assert.equal(label.textContent, '宛先（全3人）');
  sync(chatAgents.slice(0, 2));
  assert.equal(label.textContent, '宛先（全2人）');
  sync(chatAgents.slice(0, 1));
  assert.equal(label.textContent, '宛先');
  sync(chatAgents);
  assert.equal(label.textContent, '宛先（全3人）');
  assert.equal(group.attrs['aria-label'], '宛先');
});

test('#814 宛先ボタンは変換中と送信中に本文を書き換えない', async () => {
  const f = await chatFixture([resident(1, '和田')]);
  const input = f.nodes.find(n => n.tag === 'textarea');
  input.value = '相談'; await input.fire('input');
  await input.fire('compositionstart');
  await toButton(f, '@植草').fire('click', { detail: 1 });
  assert.equal(input.value, '相談');
  await input.fire('compositionend');
  const sending = f.nodes.find(n => n.textContent === '送信').fire('click'); await pause();
  assert.equal(toButton(f, '@植草').attrs['aria-disabled'], 'true');
  await toButton(f, '@植草').fire('click', { detail: 1 });
  assert.equal(input.value, '相談');
  await answer(f, 'resident-room:post', { ok: false, message: '失敗' }); await sending;
});

test('#814 停止中の常駐は追加できず、本文に入っていれば外せる', async () => {
  const f = await chatFixture([resident(1, '和田')], new Map([['ueda', { status: 'stopped' }]]));
  const input = f.nodes.find(n => n.tag === 'textarea');
  const button = toButton(f, '@植草（停止中）');
  assert.equal(button.attrs['aria-disabled'], 'true');
  await button.fire('click', { detail: 1 });
  assert.equal(input.value, '');
  input.value = '@植草 相談'; await input.fire('input');
  assert.equal(button.attrs['aria-disabled'], 'false');
  await button.fire('click', { detail: 1 });
  assert.equal(input.value, '相談');
});

test('#814 連続した発言の判定は区切りの挿入と撤去に追従する', async () => {
  const messages = [resident(1, '和田'), resident(2, '和田')];
  const f = await chatFixture(messages, new Map(), JSON.stringify({ a: 2 }));
  const articles = () => f.nodes.filter(n => n.tag === 'article' && n.parentNode).map(n => n.dataset.continued);
  assert.deepEqual(articles(), ['false', 'true']);
  // 末尾から離れて新着を受けると、区切りの直後の発言は名前を省かない。
  const list = f.nodes.find(n => n.className === 'resident-room-messages');
  Object.assign(list, { scrollHeight: 1000, clientHeight: 100, scrollTop: 0 });
  await list.fire('scroll');
  list.scrollTop = 1; await list.fire('scroll');
  await refreshThread(f, { ok: true, threads: [{ id: 'a', title: 'a', messageCount: 3, updatedAt: 2 }] }, { id: 'a', title: 'a', messages: [...messages, resident(3, '和田')], deliveries: [] });
  assert.equal(list.children.some(n => n.textContent === 'ここから新着'), true);
  assert.equal(articles().at(-1), 'false');
});

test('#814 宛先の無い利用者の発言は記録だけと案内し、空行は段落に分ける', async () => {
  const f = await chatFixture([{ seq: 1, at: 1, author: { kind: 'human' }, text: '一段落\n続き\n\n二段落', mentions: [] }]);
  assert.ok(f.nodes.some(n => n.textContent === '宛先がないため、記録だけ残しました。'));
  const body = f.nodes.find(n => n.className === 'resident-room-message-text');
  assert.deepEqual(body.children.map(p => p.children.map(n => n.textContent).join('')), ['一段落\n続き', '二段落']);
});

// 操作の成功より前に始まった一覧・本文の応答は、画面へ反映しない。
for (const [label, channel, paused] of [['一時停止', 'resident-room:pause', true], ['再開', 'resident-room:resume', false]]) {
  for (const stale of ['resident-room:list', 'resident-room:read']) {
    test(`#817 ${label}の成功前に始まった${stale === 'resident-room:list' ? '一覧' : '本文'}の応答は、画面へ反映しない`, async () => {
      const f = fixture(); await openThread(f, listing, { ...thread('a'), stopped: !paused });
      const [pauseItem] = actionItems(f);
      f.view.refresh(); await pause();
      if (stale === 'resident-room:read') await answer(f, 'resident-room:list', listing);
      const clicking = pauseItem.fire('click'); await pause();
      await answerNamed(f, channel, { ok: true }); await clicking;
      await answerNamed(f, stale, stale === 'resident-room:list' ? listing : { ok: true, thread: { ...thread('a'), stopped: !paused } });
      assert.equal(pauseItem.children[0].textContent, paused ? '再開する' : '一時停止');
      // 古い応答は使わず、一覧から読み直す。
      assert.deepEqual(f.pending.map(item => item.name), ['resident-room:list']);
      await answer(f, 'resident-room:list', listing);
      await answer(f, 'resident-room:read', { ok: true, thread: { ...thread('a'), stopped: paused } });
      assert.equal(pauseItem.children[0].textContent, paused ? '再開する' : '一時停止');
      f.view.setVisible(false);
    });
  }
}

// 本文の応答を保留したまま、成功した操作が保持中の一覧と入力欄へ反映されることを確かめる。
const rowOf = (f, id) => byClass(f, 'resident-room-thread-list').children.find(n => n.dataset.threadId === id);
function assertPauseShown(f, stopped) {
  assert.equal(rowOf(f, 'a').children[3].textContent, stopped ? '一時停止中' : '');
  assert.equal(byClass(f, 'resident-room-paused').hidden, !stopped);
  assert.equal(f.nodes.find(n => n.tag === 'form').hidden, stopped);
  assert.equal(actionItems(f)[0].children[0].textContent, stopped ? '再開する' : '一時停止');
}
// 一覧と本文を同じ停止状態で開き、次の本文の応答を保留する。
async function openWithHeldRead(f, stopped, body = {}) {
  const data = { ...listing, threads: listing.threads.map(item => item.id === 'a' ? { ...item, stopped } : item) };
  await openThread(f, data, { ...thread('a'), ...body, stopped });
  f.view.refresh(); await pause();
  await answer(f, 'resident-room:list', data);
}
for (const [label, channel, paused] of [['一時停止', 'resident-room:pause', true], ['再開', 'resident-room:resume', false]]) {
  test(`#817 本文の応答待ちに${label}が成功したら、一覧の行と入力欄をすぐ切り替える`, async () => {
    const f = fixture(); await openWithHeldRead(f, !paused);
    const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '残したい下書き'; await input.fire('input');
    const clicking = actionItems(f)[0].fire('click'); await pause();
    await answerNamed(f, channel, { ok: true }); await clicking;
    assert.deepEqual(f.pending.map(item => item.name), ['resident-room:read']);
    assertPauseShown(f, paused);
    assert.equal(input.value, '残したい下書き');
    f.view.setVisible(false);
  });

  test(`#817 しまっている間に${label}が成功したら、開き直した直後から保持している状態で描く`, async () => {
    const f = fixture(); await openWithHeldRead(f, !paused);
    const clicking = actionItems(f)[0].fire('click'); await pause();
    f.view.setVisible(false);
    await answerNamed(f, channel, { ok: true }); await clicking;
    f.view.setVisible(true);
    assert.deepEqual(f.pending.map(item => item.name), ['resident-room:read']);
    assertPauseShown(f, paused);
    f.view.setVisible(false);
  });

  test(`#817 別のスレッドへ移った後に${label}が成功したら、元の行だけを切り替える`, async () => {
    const f = fixture();
    const data = { ...listing, threads: listing.threads.map(item => item.id === 'a' ? { ...item, stopped: !paused } : item) };
    await openThread(f, data, { ...thread('a'), stopped: !paused });
    const clicking = actionItems(f)[0].fire('click'); await pause();
    await rowOf(f, 'b').fire('click'); await pause();
    await answerNamed(f, 'resident-room:list', data);
    await answerNamed(f, 'resident-room:read', { ok: true, thread: thread('b') });
    const input = f.nodes.find(n => n.tag === 'textarea'); input.value = 'Bの下書き'; await input.fire('input'); input.focus();
    await answerNamed(f, channel, { ok: true }); await clicking;
    assert.equal(rowOf(f, 'a').children[3].textContent, paused ? '一時停止中' : '');
    assert.equal(rowOf(f, 'b').children[3].textContent, '');
    assert.equal(byClass(f, 'resident-room-paused').hidden, true);
    assert.equal(f.nodes.find(n => n.tag === 'form').hidden, false);
    assert.equal(input.value, 'Bの下書き');
    assert.equal(f.doc.activeElement, input);
    f.view.setVisible(false);
  });
}

test('#817 上限に達したスレッドの再開が成功したら、本文を待たずに「返事を書く」を外す', async () => {
  const note = { seq: 1, at: 1, author: { kind: 'resident', id: 'r', name: 'ハル' }, text: '質問', mentions: [], awaitUserReply: true, userReplyState: 'dismissed' };
  const f = fixture(); await openWithHeldRead(f, true, { messages: [note], limitReached: true, maxRounds: 10 });
  const write = () => f.nodes.filter(n => n.tag === 'button' && n.textContent === 'ハルに返事を書く' && n.parentNode?.parentNode?.children.includes(n.parentNode));
  assert.equal(write().length, 1);
  const clicking = actionItems(f)[0].fire('click'); await pause();
  await answerNamed(f, 'resident-room:resume', { ok: true }); await clicking;
  assert.equal(write().length, 0);
  f.view.setVisible(false);
});

for (const [label, moved] of [['表示中のスレッド', false], ['別のスレッドへ移った後', true]]) {
  test(`#817 削除の成功時（${label}）は、一覧の応答を待たずに行を消す`, async () => {
    const f = fixture(); await openThread(f);
    const deleting = actionItems(f)[1].fire('click'); await pause();
    // 本文の応答を保留し、次の一覧の読み取りを待たせる。
    if (moved) await rowOf(f, 'b').fire('click'); else f.view.refresh();
    await pause();
    await answerNamed(f, 'resident-room:list', listing);
    await answerNamed(f, 'resident-room:delete', { ok: true }); await deleting;
    assert.equal(rowOf(f, 'a'), undefined);
    assert.ok(rowOf(f, 'b'));
    f.view.setVisible(false);
  });
}

// 一時停止・再開の応答に載る、保存後の状態。一覧の行と本文を同じ内容にする。
const savedState = (stopped, body, summary = {}) => ({ ok: true, thread: 'a', stopped,
  snapshot: { summary: { ...listing.threads[0], stopped, ...summary }, thread: { ...thread('a'), ...body, stopped } } });
// 本文と一覧の応答を保留したまま、操作の応答だけを返す。
async function operate(f, stopped, response) {
  const clicking = actionItems(f)[0].fire('click'); await pause();
  await answerNamed(f, stopped ? 'resident-room:pause' : 'resident-room:resume', response); await clicking;
  assert.deepEqual(f.pending.map(item => item.name), ['resident-room:read']);
}
const byExactClass = (f, name) => f.nodes.filter(n => n.className === name && n.parentNode);
const message = { seq: 1, at: 1, author: { kind: 'human' }, text: '@ハル 相談', mentions: [{ id: 'r', name: 'ハル', status: 'queued' }] };
const delivery = extra => ({ kind: 'message', seq: 1, to: 'r', residentName: 'ハル', at: 0, ...extra });

test('#817 一時停止の成功で、本文を待たずに配達待ちの案内と件数を外し、届けない理由を出す', async () => {
  const waiting = { messages: [message], deliveries: [delivery({ state: 'unread', waitChecked: true, waitReason: 'busy' })] };
  const f = fixture(); await openWithHeldRead(f, false, waiting);
  const data = { ...listing, threads: listing.threads.map(item => item.id === 'a' ? { ...item, deliveryWaitCount: 1 } : item) };
  const auto = byClass(f, 'resident-room-delivery-auto');
  assert.equal(auto.hidden, false);
  await operate(f, true, savedState(true, { messages: [message], deliveries: [delivery({ state: 'dropped', reason: 'thread-stopped' })] }, { deliveryWaitCount: 0 }));
  assert.equal(auto.hidden, true);
  assert.equal(rowOf(f, 'a').children[6].hidden, true);
  assert.ok(byClass(f, 'resident-room-message').contains(f.nodes.find(n => n.textContent === '@ハル はスレッドを一時停止したため届いていません')));
  assert.equal(data.threads[0].deliveryWaitCount, 1);
  f.view.setVisible(false);
});

test('#817 再開の成功で、本文を待たずに配達の処理中の発言へ配達待ちを戻す', async () => {
  const f = fixture(); await openWithHeldRead(f, true, { messages: [message], deliveries: [delivery({ state: 'sending' })] });
  await operate(f, false, savedState(false, { messages: [message], deliveries: [delivery({ state: 'unread', waitChecked: true, waitReason: 'busy' })] }, { deliveryWaitCount: 1 }));
  assert.equal(byClass(f, 'resident-room-delivery-auto').hidden, false);
  assert.equal(rowOf(f, 'a').children[6].textContent, '配達待ち 1');
  f.view.setVisible(false);
});

test('#817 上限に達したスレッドは、一時停止と再開の確定した要返事へ本文を待たずに合わせる', async () => {
  const note = state => ({ seq: 1, at: 1, author: { kind: 'resident', id: 'r', name: 'ハル' }, text: '質問', mentions: [], awaitUserReply: true, userReplyState: state });
  const limit = { limitReached: true, maxRounds: 10 };
  const f = fixture(); await openWithHeldRead(f, false, { ...limit, messages: [note('answered')], replyCount: 0 });
  const form = f.nodes.find(n => n.tag === 'form');
  const has = text => byClass(f, 'resident-room-messages').children.some(article => article.contains(f.nodes.find(n => n.textContent === text && article.contains(n))));
  assert.equal(form.hidden, true);
  const restored = { ...limit, messages: [note('waiting')], replyCount: 1 };
  await operate(f, true, savedState(true, restored, { replyCount: 1 }));
  assert.equal(has('返事済み'), false);
  assert.equal(has('あなたの返事を待っています'), true);
  assert.equal(rowOf(f, 'a').children[4].textContent, '要返事 1');
  await operate(f, false, savedState(false, restored, { replyCount: 1 }));
  assert.equal(form.hidden, false);
  assert.equal(has('ハルに返事を書く'), true);
  assert.equal(byClass(f, 'resident-room-band').children[0].textContent, '常駐同士の会話は終了しました。要返事のある常駐への返事は届きます。');
  f.view.setVisible(false);
});

test('#817 一時停止と再開の成功で、本文を待たずに「もう一度返事を頼む」の可否を切り替える', async () => {
  const ticket = retryAllowed => delivery({ state: 'delivered', retryAllowed, retryReason: retryAllowed ? '' : '頼み直せません', noReply: { state: 'missing', attempt: 1, nonce: 'n', requestedAt: 1 } });
  const body = retryAllowed => ({ messages: [message], deliveries: [ticket(retryAllowed)] });
  const f = fixture(); await openWithHeldRead(f, false, body(true));
  const retry = f.nodes.find(n => n.tag === 'button' && n.dataset.responseRetry);
  assert.equal(retry.attrs['aria-disabled'], undefined);
  await operate(f, true, savedState(true, body(false)));
  assert.equal(retry.attrs['aria-disabled'], 'true');
  await operate(f, false, savedState(false, body(true)));
  assert.equal(retry.attrs['aria-disabled'], undefined);
  f.view.setVisible(false);
});

test('#817 操作の応答に含めない添付と、画面にまだ無い発言の扱いを保つ', async () => {
  const image = { id: 'i', name: 'screen.png' };
  const f = fixture(); await openThread(f, listing, { ...thread('a'), messages: [{ ...message, attachments: [image] }] });
  const tiles = () => byExactClass(f, 'settings-secondary-button resident-room-sent-image').length;
  assert.equal(tiles(), 1);
  await answerNamed(f, 'resident-room:attachment-image', { ok: true, data: 'data:image/png;base64,AA==' });
  f.view.refresh(); await pause(); await answer(f, 'resident-room:list', listing);
  await operate(f, true, savedState(true, { messages: [message, { ...message, seq: 2, text: '新しい発言' }] }));
  assert.equal(tiles(), 1);
  assert.equal(f.nodes.filter(n => n.tag === 'article' && n.parentNode).length, 1);
  f.view.setVisible(false);
});

test('#817 新しい相談へ移った後に削除が成功したら、続きの候補からも消す', async () => {
  const f = fixture(); await openThread(f);
  const data = { ...listing, threads: listing.threads.map(item => ({ ...item, participants: [{ id: 'r' }] })) };
  await refreshThread(f, data);
  const deleting = actionItems(f)[1].fire('click'); await pause();
  f.view.openAgent({ id: 'r', name: 'ハル' }); await pause();
  await answerNamed(f, 'resident-room:list', data);
  const recent = () => byClass(f, 'resident-room-messages').children.flatMap(n => n.children).filter(n => n.tag === 'button').map(n => n.dataset.threadId);
  assert.deepEqual(recent(), ['a', 'b']);
  await answerNamed(f, 'resident-room:delete', { ok: true }); await deleting;
  assert.deepEqual(recent(), ['b']);
  f.view.setVisible(false);
});

// 本体（utils/residentRoom.js）が実際に返した応答を画面へ渡す。配達と会話ログの読み取りだけを差し替える。
function realRoom(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-room-view-'));
  const files = createRoomFiles(directory, { worker: false });
  const state = { time: Date.now(), ids: 0, gate: { ok: true, reason: null }, deliver: async () => ({ status: 'delivered' }), response: 'watching', logs: 0, warnings: [] };
  const room = createResidentRoom({
    files, autoPump: false, maxRounds: () => 10, now: () => ++state.time, warn: (...args) => state.warnings.push(args),
    uuid: () => `00000000-0000-4000-8000-${String(++state.ids).padStart(12, '0')}`,
    listDefinitions: () => ({ agents: [{ id: 'haru', name: 'ハル' }] }), isStopped: () => false,
    canDeliver: async () => state.gate, deliver: (...args) => state.deliver(...args),
    conversation: () => ({ engine: 'claude', conversationId: '00000000-0000-4000-8000-000000000099', definitionHash: 'same' }),
    responseReader: {
      prepare: (record, nonce, at, attempt) => ({ ...record, nonce, fileIdentity: '1:1', offset: 0, state: 'watching', requestedAt: at, attempt }),
      read: () => { state.logs += 1; return { caughtUp: true, state: state.response, text: state.response === 'missing' ? '最後の応答' : null }; },
      available: () => { state.logs += 1; return true; },
    },
  });
  t.after(async () => { await room.close(); files.releaseOwnership(); fs.rmSync(directory, { recursive: true, force: true }); });
  const post = async (text, threadId) => (await room.post({ author: { kind: 'human' }, text, threadId })).thread;
  return { room, state, post };
}
// 画面が待っている要求に、本体の応答を返す。
async function serve(f, real, name) {
  const index = f.pending.findIndex(item => item.name === name);
  assert.notEqual(index, -1, name);
  const [item] = f.pending.splice(index, 1);
  const operation = { 'resident-room:list': 'list', 'resident-room:read': 'readFull', 'resident-room:pause': 'pause', 'resident-room:resume': 'resume' }[name];
  const response = await real.room[operation](item.value);
  item.resolve(response); await pause();
  return response;
}
async function openReal(f, real) {
  f.view.setVisible(true); await pause();
  await serve(f, real, 'resident-room:list'); await serve(f, real, 'resident-room:read');
}
// 本文の応答を保留したまま、一時停止か再開を実行する。
async function operateReal(f, real, stopped) {
  const channel = stopped ? 'resident-room:pause' : 'resident-room:resume';
  const clicking = actionItems(f)[0].fire('click'); await pause();
  const response = await serve(f, real, channel); await clicking;
  assert.equal(response.ok, true);
  return response;
}

test('#817 一時停止と再開は会話ログを読まず、画面にある「最後の応答を読む」を保つ', async t => {
  const real = realRoom(t); await real.post('@ハル 相談');
  await real.room.pump(); real.state.response = 'missing'; await real.room.pump();
  const f = fixture(); await openReal(f, real);
  const details = () => f.nodes.filter(n => n.tag === 'details' && n.parentNode && n.children.some(child => child.textContent === 'ペインでの最後の応答を読む'));
  const [before] = details();
  assert.ok(before);
  f.view.refresh(); await pause(); await serve(f, real, 'resident-room:list');
  const logs = real.state.logs;
  for (const stopped of [true, false]) {
    const response = await operateReal(f, real, stopped);
    assert.equal(response.snapshot.thread.stopped, stopped);
    assert.equal(real.state.logs, logs);
    assert.deepEqual(details(), [before]);
  }
  f.view.setVisible(false);
});

test('#817 操作の応答の観測票が別の nonce に変わっていれば、応答を開けるかを引き継がない', async () => {
  const ticket = (nonce, extra) => ({ messages: [message], deliveries: [delivery({ state: 'delivered', retryAllowed: true, retryReason: '', noReply: { state: 'missing', attempt: 1, nonce, requestedAt: 1, hasText: true }, ...extra })] });
  const f = fixture(); await openWithHeldRead(f, false, ticket('old', { canReadResponse: true }));
  const shown = () => f.nodes.some(n => n.tag === 'details' && n.parentNode && n.children.some(child => child.textContent === 'ペインでの最後の応答を読む'));
  assert.equal(shown(), true);
  await operate(f, true, savedState(true, ticket('new')));
  assert.equal(shown(), false);
  f.view.setVisible(false);
});

test('#817 一時停止と再開の成功で、本文を待たずに要返事を優先した更新順へ並べ直し、行のフォーカスを保つ', async t => {
  const real = realRoom(t);
  const asked = (await real.room.post({ author: { kind: 'resident', id: 'haru', name: 'ハル' }, text: '確認の質問', awaitUserReply: true })).thread;
  const older = await real.post('先の相談');
  const newer = await real.post('後の相談');
  const f = fixture(); await openReal(f, real);
  const order = () => byClass(f, 'resident-room-thread-list').children.map(node => node.dataset.threadId);
  assert.deepEqual(order(), [asked, newer, older]);
  await rowOf(f, older).fire('click'); await pause();
  await serve(f, real, 'resident-room:list'); await serve(f, real, 'resident-room:read');
  const row = rowOf(f, older);
  f.view.refresh(); await pause(); await serve(f, real, 'resident-room:list');
  row.focus();
  await operateReal(f, real, true);
  assert.deepEqual(order(), [asked, older, newer]);
  assert.equal(f.doc.activeElement, row);
  // 画面の並びは、本体の一覧と同じになる。
  assert.deepEqual(order(), (await real.room.list()).threads.map(item => item.id));
  f.view.setVisible(false);
});

for (const [label, outcome, notice] of [['Enter の後の受理確認中', 'delivered', '@ハル の配達待ちが解消しました。'], ['Enter の前の取りやめ待ち', 'not-sent', '@ハル には届きませんでした。']]) {
  test(`#817 配達の処理中（${label}）に一時停止と再開を続けても、本文に配達待ちを戻し、結果が決まれば外す`, async t => {
    const real = realRoom(t);
    real.state.gate = { ok: false, reason: 'busy' };
    const id = await real.post('@ハル 相談');
    await real.room.pump();
    // 5分を超えた配達待ちにして、一覧とサイドバーの件数にも出す。
    real.state.time += 6 * 60 * 1000;
    const announcements = [];
    const f = fixture(null, { now: () => real.state.time, announce: text => announcements.push(text) });
    await openReal(f, real);
    // 作り直す前の要素を数えないよう、いま発言の一覧に付いているものだけを見る。
    const attached = name => f.nodes.filter(n => n.className.split(' ').includes(name) && byClass(f, 'resident-room-messages').contains(n));
    const waits = () => attached('resident-room-delivery-wait');
    const autoShown = () => attached('resident-room-delivery-auto').some(n => !n.hidden);
    assert.equal(waits().length, 1);
    assert.equal(autoShown(), true);
    // 常駐が空いて送信が始まり、結果はまだ保存されない。
    let settle, started;
    const sending = new Promise(resolve => { started = resolve; });
    real.state.gate = { ok: true, reason: null };
    real.state.deliver = () => new Promise(resolve => { settle = resolve; started(); });
    const pumping = real.room.pump(); await sending;
    f.view.refresh(); await pause(); await serve(f, real, 'resident-room:list');
    await operateReal(f, real, true);
    assert.equal(waits().length, 0);
    const resumed = await operateReal(f, real, false);
    assert.equal(resumed.snapshot.thread.deliveries[0].state, 'sending');
    assert.equal(resumed.snapshot.summary.deliveryWaitCount, 1);
    const shown = () => {
      assert.equal(rowOf(f, id).children[6].textContent, '配達待ち 1');
      assert.equal(f.nodes.find(n => n.textContent === '配達待ち 1' && n !== rowOf(f, id).children[6]).hidden, false);
      assert.equal(waits().length, 1);
      assert.equal(waits()[0].children[0].children[1].textContent, '@ハル への配達結果を確認中です。');
      assert.equal(autoShown(), false);
      assert.equal(f.nodes.find(n => n.tag === 'form').hidden, false);
    };
    shown();
    // 戻した表示のまま、もう一度続けて切り替えても残る。
    await operateReal(f, real, true);
    assert.equal(waits().length, 0);
    await operateReal(f, real, false);
    shown();
    // 続く読み直し、別のスレッドを経た開き直しでも、結果が決まるまで示す。
    await serve(f, real, 'resident-room:read');
    await serve(f, real, 'resident-room:list'); await serve(f, real, 'resident-room:read');
    shown();
    await f.nodes.find(n => n.tag === 'button' && n.textContent === '新しいスレッドを始める').fire('click'); await pause();
    await serve(f, real, 'resident-room:list');
    await rowOf(f, id).fire('click'); await pause();
    await serve(f, real, 'resident-room:list'); await serve(f, real, 'resident-room:read');
    shown();
    settle({ status: outcome }); await pumping;
    announcements.length = 0;
    f.view.refresh(); await pause(); await serve(f, real, 'resident-room:list'); await serve(f, real, 'resident-room:read');
    assert.equal(rowOf(f, id).children[6].hidden, true);
    assert.equal(waits().length, 0);
    assert.ok(announcements.includes(notice), JSON.stringify(announcements));
    f.view.setVisible(false);
  });
}

for (const [label, action, stopped] of [['非表示にして一時停止', 'dismiss', true], ['非表示にして再開', 'dismiss', false], ['再依頼して一時停止', 'retry', true]]) {
  test(`#817 まとめて届いた発言の後の1件を${label}しても、先の発言の「最後の応答を読む」は開いたまま残る`, async t => {
    const real = realRoom(t); const id = await real.post('@ハル 1件目');
    await real.post('@ハル 2件目', id);
    await real.room.pump(); real.state.response = 'missing'; await real.room.pump();
    if (!stopped) assert.equal((await real.room.pause(id)).ok, true);
    const f = fixture(); await openReal(f, real);
    const details = () => f.nodes.filter(n => n.tag === 'details' && byClass(f, 'resident-room-messages').contains(n));
    assert.equal(details().length, 2);
    const [first] = details(); first.open = true;
    const { deliveries } = (await real.room.readFull(id)).thread;
    assert.equal(deliveries[0].noReply.nonce, deliveries[1].noReply.nonce);
    assert.equal((await real.room.responseAction({ threadId: id, seq: 2, residentId: 'haru', action })).ok, true);
    f.view.refresh(); await pause(); await serve(f, real, 'resident-room:list'); await serve(f, real, 'resident-room:read');
    assert.deepEqual(details(), [first]);
    f.view.refresh(); await pause(); await serve(f, real, 'resident-room:list');
    await operateReal(f, real, stopped);
    assert.deepEqual(details(), [first]);
    assert.equal(first.open, true);
    f.view.setVisible(false);
  });
}

test('停止を確かめていない常駐は、宛先とカードで停止中・停止したと表示しない', async () => {
  const f = fixture();
  const summary = f.doc.createElement('span');
  f.view.syncSidebar({ body: f.doc.createElement('div'), summary, availability: { supported: true },
    definitions: [{ id: 'a', name: '担当' }], states: new Map([['a', { status: 'error', stopped: true, reason: 'stop-failed', error: '停止できませんでした。' }]]) });
  f.view.setVisible(true); await pause(); await answer(f, 'resident-room:list', { ok: true, threads: [] });
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '@'; input.selectionStart = 1; await input.fire('input');
  const option = f.nodes.find(n => n.attrs.role === 'option');
  assert.equal(option.textContent, '担当（停止未確認）');
  assert.equal(option.attrs['aria-disabled'], 'true'); // 発言を届けない判定は変えない
  f.view.setVisible(false);
});
