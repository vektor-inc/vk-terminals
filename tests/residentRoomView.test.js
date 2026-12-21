const test = require('node:test');
const assert = require('node:assert/strict');
const { createRefreshQueue, create } = require('../renderer/residentRoomView');

test('通知をまとめ、読み取り中は重ねず、最後に一度だけ取り直す', async () => {
  const scheduled = []; let calls = 0, finish;
  const request = createRefreshQueue(() => { calls++; return new Promise(resolve => { finish = resolve; }); }, fn => scheduled.push(fn));
  request(); request(); request(); assert.equal(scheduled.length, 1);
  const run = scheduled.shift()(); request(); request(); assert.equal(calls, 1); assert.equal(scheduled.length, 0);
  finish(); await run; assert.equal(scheduled.length, 1);
  const again = scheduled.shift()(); assert.equal(calls, 2); finish(); await again;
});

// IPC の応答順序と入力の保持を、ブラウザに依存せず確認する。
function fixture() {
  const nodes = [];
  const doc = { activeElement: null, createElement(tag) {
    const node = { tag, className: '', textContent: '', children: [], attrs: {}, dataset: {}, style: {}, listeners: {}, value: '', hidden: false,
      classList: { add() {}, remove() {}, toggle() {} },
      append(...items) { for (const item of items) { item.parentNode = this; this.children.push(item); } },
      prepend(item) { item.parentNode = this; this.children.unshift(item); },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; },
      addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); },
      focus() { doc.activeElement = this; }, querySelector() { return null; },
      async fire(k, event = {}) { for (const fn of this.listeners[k] || []) await fn(event); },
    }; nodes.push(node); return node;
  } };
  const pending = [], handlers = {}; let ticks = 0, cleared = 0;
  const view = create({ document: doc, ipc: { on: (name, fn) => { handlers[name] = fn; }, invoke: (name, value) => new Promise(resolve => pending.push({ name, value, resolve })) },
    storage: { getItem() { return null; }, setItem() {} }, onOpen() {}, onHide() {}, confirmStop: async () => true,
    setInterval() { ticks++; return ticks; }, clearInterval() { cleared++; },
  });
  return { view, nodes, pending, handlers, doc, counters: () => ({ ticks, cleared }) };
}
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

test('外から止まったスレッドは入力と停止操作を隠し、未送信の下書きを読める形で残す', async () => {
  const f = fixture(); f.view.setVisible(true); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: thread('a') });
  const input = f.nodes.find(n => n.tag === 'textarea'); input.value = '残したい文章'; await input.fire('input');
  f.handlers['resident-room:changed'](); await pause();
  await answer(f, 'resident-room:list', listing);
  await answer(f, 'resident-room:read', { ok: true, thread: { ...thread('a'), stopped: true } });
  assert.equal(f.nodes.find(n => n.tag === 'form').hidden, true);
  assert.equal(f.nodes.find(n => n.tag === 'button' && n.textContent === 'スレッドを止める').hidden, true);
  assert.equal(f.nodes.some(n => n.textContent === '下書き（未送信）: 残したい文章'), true);
  assert.equal(input.value, '残したい文章');
  assert.equal(f.nodes.filter(n => n.tag === 'article').length, 1, '更新で発言ノードを作り直さない');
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
