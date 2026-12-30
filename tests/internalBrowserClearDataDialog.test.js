'use strict';
// ログイン情報を消す画面（issue #847）の表示の切り替えと操作。
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createClearDataDialog } = require('../renderer/internalBrowserClearDataDialog');
const { createEscapeLayerStack } = require('../renderer/escapeLayer');

function setup(results = [{ ok: true }]) {
  const { window } = new JSDOM('<button id="opener">⋯</button>');
  const { document } = window;
  const calls = [];
  const open = createClearDataDialog({
    document,
    focusTraps: { activate: (_modal, { initialFocus }) => { initialFocus.focus(); return () => {}; } },
    escapeLayers: createEscapeLayerStack(document),
    canRestoreFocus: element => element.isConnected,
    invoke: (channel) => {
      calls.push(channel);
      const result = channel === 'internal-browser:clear-data' ? results.shift() : true;
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  });
  const opener = document.getElementById('opener');
  const buttons = () => [...document.querySelectorAll('.confirm-actions button')];
  const texts = () => buttons().map(button => button.textContent);
  const escape = () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return { document, calls, open, opener, buttons, texts, escape };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('確認の画面は影響の範囲を書き、キャンセルを既定にする。キャンセルでは何も消さない', () => {
  const { document, calls, open, opener, buttons, texts } = setup();
  open(opener);
  open(opener);
  assert.equal(document.querySelectorAll('.confirm-overlay').length, 1);
  const text = document.querySelector('.clear-data-modal').textContent;
  assert.match(text, /Chrome のログイン状態は変わりません/);
  assert.match(text, /GitHub など、アプリ内ブラウザで直接ログインしたサイトもログアウトします/);
  assert.deepEqual(texts(), ['キャンセル', 'すべて消す']);
  assert.equal(document.activeElement, buttons()[0]);
  buttons()[0].click();
  assert.equal(document.querySelector('.confirm-overlay'), null);
  assert.equal(document.activeElement, opener);
  assert.deepEqual(calls, []);
});

test('「すべて消す」は 2 回目の確認なしで消し、消している間は閉じられない', async () => {
  const { document, calls, open, opener, buttons, texts, escape } = setup();
  open(opener);
  buttons()[1].click();
  assert.deepEqual(calls, ['internal-browser:clear-data']);
  assert.equal(buttons().every(button => button.disabled), true);
  escape();
  assert.ok(document.querySelector('.confirm-overlay'));
  await settle();
  assert.deepEqual(texts(), ['閉じる', '開いているタブを再読み込み']);
  // 再読み込みは自動では行わない
  assert.deepEqual(calls, ['internal-browser:clear-data']);
  buttons()[1].click();
  assert.deepEqual(calls, ['internal-browser:clear-data', 'internal-browser:reload-tabs']);
  assert.equal(document.querySelector('.confirm-overlay'), null);
});

test('消去がまだ終わっていないときは、そのことと次の行動を出す', async () => {
  const { document, open, opener, buttons, texts } = setup([{ ok: false, pending: true }]);
  open(opener);
  buttons()[1].click();
  await settle();
  assert.match(document.querySelector('.confirm-message').textContent, /消去がまだ終わっていません/);
  assert.match(document.querySelector('.confirm-message').textContent, /アプリを再起動してから消してください/);
  assert.deepEqual(texts(), ['閉じる', 'すべて消す']);
});

test('失敗したら消えていない可能性と次の行動を出し、もう一度消せる', async () => {
  for (const failure of [{ ok: false }, new Error('ipc')]) {
    const { document, calls, open, opener, buttons, texts } = setup([failure, { ok: true }]);
    open(opener);
    buttons()[1].click();
    await settle();
    assert.match(document.querySelector('.confirm-message').textContent, /消せなかった可能性があります/);
    assert.match(document.querySelector('.confirm-message').textContent, /もう一度「すべて消す」を押してください/);
    assert.deepEqual(texts(), ['閉じる', 'すべて消す']);
    buttons()[1].click();
    await settle();
    assert.deepEqual(calls, ['internal-browser:clear-data', 'internal-browser:clear-data']);
    assert.equal(texts()[1], '開いているタブを再読み込み');
  }
});
