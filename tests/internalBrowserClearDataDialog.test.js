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

const messageOf = document => document.querySelector('.confirm-message').textContent;
const visible = buttons => buttons().filter(button => !button.hidden).map(button => button.textContent);

test('「すべて消す」は 2 回目の確認なしで消し、消している間は閉じられず、終わったら「閉じる」だけを出す', async () => {
  const { document, calls, open, opener, buttons, escape } = setup([{ ok: true, tabs: 2 }]);
  open(opener);
  assert.match(messageOf(document), /開いているタブは、消した後に自動で読み込み直します。入力中の内容は失われます。/);
  buttons()[1].click();
  assert.deepEqual(calls, ['internal-browser:clear-data']);
  assert.equal(buttons().every(button => button.disabled), true);
  escape();
  assert.ok(document.querySelector('.confirm-overlay'));
  await settle();
  assert.deepEqual([...document.querySelectorAll('.confirm-message p')].map(node => node.textContent),
    ['ログイン情報を消しました。', '開いていたタブは自動で読み込み直します。']);
  assert.deepEqual(visible(buttons), ['閉じる']);
  assert.equal(document.activeElement, buttons()[0]);
  buttons()[0].click();
  assert.equal(document.querySelector('.confirm-overlay'), null);
  assert.deepEqual(calls, ['internal-browser:clear-data']);
});

test('開いているタブが無ければ、読み込み直したとは書かない', async () => {
  for (const [result, expected] of [[{ ok: true, tabs: 0 }, /^ログイン情報を消しました。$/],
    [{ ok: false, tabs: 0 }, /消せなかった可能性/], [{ ok: false, pending: true, tabs: 0 }, /まだ終わっていません/]]) {
    const { document, open, opener, buttons } = setup([result]);
    open(opener);
    buttons()[1].click();
    await settle();
    assert.match(messageOf(document), expected);
    assert.doesNotMatch(messageOf(document), /読み込み直/);
  }
});

test('失敗したら自動で読み込み直すことと次の行動を出し、もう一度消せる', async () => {
  for (const failure of [{ ok: false, tabs: 1 }, new Error('ipc')]) {
    const { document, calls, open, opener, buttons } = setup([failure, { ok: true, tabs: 1 }]);
    open(opener);
    buttons()[1].click();
    await settle();
    assert.match(messageOf(document), /消せなかった可能性があります/);
    assert.match(messageOf(document), /もう一度「すべて消す」を押してください/);
    assert.equal(/開いていたタブは自動で読み込み直します。/.test(messageOf(document)), !(failure instanceof Error));
    assert.doesNotMatch(messageOf(document), /読み込み直しました/);
    assert.deepEqual(visible(buttons), ['閉じる', 'すべて消す']);
    buttons()[1].click();
    await settle();
    assert.deepEqual(calls, ['internal-browser:clear-data', 'internal-browser:clear-data']);
    assert.deepEqual(visible(buttons), ['閉じる']);
  }
});

test('消去がまだ終わっていないときは、終わったら読み込み直すことと次の行動を出す', async () => {
  const { document, open, opener, buttons } = setup([{ ok: false, pending: true, tabs: 1 }]);
  open(opener);
  buttons()[1].click();
  await settle();
  assert.match(messageOf(document), /消去がまだ終わっていません/);
  assert.match(messageOf(document), /消去が終わると読み込み直します/);
  assert.match(messageOf(document), /消去が終わるまで、アプリ内ブラウザのページは開けません。/);
  assert.deepEqual(visible(buttons), ['閉じる', 'すべて消す']);
});

test('再起動が必要なときは、再起動を案内して「閉じる」だけを出す', async () => {
  for (const result of [{ ok: false, restart: true, tabs: 1 }, { ok: false, pending: true, restart: true, tabs: 1 }]) {
    const { document, open, opener, buttons } = setup([result]);
    open(opener);
    buttons()[1].click();
    await settle();
    assert.match(messageOf(document), /アプリを再起動してから、もう一度消してください/);
    assert.deepEqual(visible(buttons), ['閉じる']);
  }
});

test('別に起動しているアプリが使っているときは、消していないことと次の行動を出し、もう一度消せる', async () => {
  const { document, open, opener, buttons } = setup([{ ok: false, inUse: true, tabs: 0 }]);
  open(opener);
  buttons()[1].click();
  await settle();
  assert.deepEqual([...document.querySelectorAll('.confirm-message p')].map(node => node.textContent), [
    'ログイン情報は消していません。',
    '別に起動しているアプリが、アプリ内ブラウザの保存データを使っています。そちらを終了してから、もう一度「すべて消す」を押してください。',
  ]);
  assert.deepEqual(visible(buttons), ['閉じる', 'すべて消す']);
});
