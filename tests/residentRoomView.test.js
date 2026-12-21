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
