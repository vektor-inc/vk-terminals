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
  const listeners = [];
  const open = createClearDataDialog({
    document,
    focusTraps: { activate: (_modal, { initialFocus }) => { initialFocus.focus(); return () => {}; } },
    escapeLayers: createEscapeLayerStack(document),
    canRestoreFocus: element => element.isConnected,
    on: (channel, listener) => { assert.equal(channel, 'internal-browser:clear-state'); listeners.push(listener); },
    invoke: (channel) => {
      calls.push(channel);
      const result = channel === 'internal-browser:clear-data' ? results.shift() : true;
      if (result instanceof Error) return Promise.reject(result);
      // 関数は、応答の時期をテストから決める場合に使う。
      return typeof result === 'function' ? result() : Promise.resolve(result);
    },
  });
  const opener = document.getElementById('opener');
  const buttons = () => [...document.querySelectorAll('.confirm-actions button')];
  const texts = () => buttons().map(button => button.textContent);
  const escape = () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const notify = state => listeners.forEach(listener => listener(state));
  return { document, calls, open, opener, buttons, texts, escape, notify, listeners };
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
  assert.equal([...document.querySelectorAll('.confirm-message p')].at(-1).textContent,
    'URL にログイン用の情報が含まれるサイトでは、読み込み直すとログイン状態に戻ることがあります。');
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
    ['アプリ内ブラウザに保存されていたログイン情報を消しました。', '開いていたタブは自動で読み込み直します。']);
  assert.deepEqual(visible(buttons), ['閉じる']);
  assert.equal(document.activeElement, buttons()[0]);
  buttons()[0].click();
  assert.equal(document.querySelector('.confirm-overlay'), null);
  assert.deepEqual(calls, ['internal-browser:clear-data']);
});

test('開いているタブが無ければ、読み込み直したとは書かない', async () => {
  for (const [result, expected] of [[{ ok: true, tabs: 0 }, /^アプリ内ブラウザに保存されていたログイン情報を消しました。$/],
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
  assert.match(messageOf(document), /終わったら、この画面に結果を表示します。/);
  assert.deepEqual(visible(buttons), ['閉じる']);
  assert.equal(document.activeElement, buttons()[0]);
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

const pending = { ok: false, pending: true, runId: 1, tabs: 1 };
const openPending = async (results = [pending]) => {
  const context = setup(results);
  context.open(context.opener);
  context.buttons()[1].click();
  await settle();
  return context;
};
const titleOf = document => document.querySelector('.confirm-message p').textContent;

test('途中経過の画面は、同じ実行の通知で結果の画面へ切り替わる', async () => {
  const cases = [
    [{ ok: true }, /^アプリ内ブラウザに保存されていたログイン情報を消しました。開いていたタブは自動で読み込み直します。$/, ['閉じる']],
    [{ ok: false }, /消せなかった可能性があります。開いていたタブは/, ['閉じる', 'すべて消す']],
    [{ ok: false, inUse: true }, /^ログイン情報は消していません。/, ['閉じる', 'すべて消す']],
    [{ ok: false, restart: true }, /アプリを再起動してから/, ['閉じる']],
    [{ ok: false, pending: true, restart: true }, /アプリを再起動してから/, ['閉じる']],
  ];
  for (const [state, expected, labels] of cases) {
    const { document, buttons, notify } = await openPending();
    const live = document.querySelector('[aria-live="polite"]');
    notify({ ...state, runId: 1, tabs: 1 });
    assert.equal(document.querySelector('[aria-live="polite"]'), live);
    assert.match(live.textContent, expected);
    assert.deepEqual(visible(buttons), labels);
    assert.equal(document.activeElement, buttons()[0]);
  }
});

test('時間切れで再起動の画面になった後に消去が終わったら、結果の画面にする。結果の後の通知は使わない', async () => {
  const { document, notify } = await openPending();
  notify({ ...pending, restart: true });
  assert.match(messageOf(document), /アプリを再起動してから/);
  notify({ ok: true, runId: 1, tabs: 1 });
  assert.equal(titleOf(document), 'アプリ内ブラウザに保存されていたログイン情報を消しました。');
  notify({ ...pending, restart: true });
  notify({ ok: false, runId: 1, tabs: 1 });
  assert.equal(titleOf(document), 'アプリ内ブラウザに保存されていたログイン情報を消しました。');
});

test('別の実行の通知では、画面を変えない', async () => {
  const { document, notify } = await openPending([{ ...pending, runId: 2 }]);
  const before = messageOf(document);
  notify({ ok: true, runId: 1, tabs: 1 });
  notify({ ok: false, pending: true, restart: true, runId: 3, tabs: 1 });
  assert.equal(messageOf(document), before);
});

test('閉じた後と、開き直して確認の画面にいる間の通知では、画面を開かず、フォーカスも変えない', async () => {
  const { document, open, opener, buttons, notify, listeners } = await openPending();
  buttons()[0].click();
  opener.blur();
  notify({ ok: true, runId: 1, tabs: 1 });
  assert.equal(document.querySelector('.confirm-overlay'), null);
  assert.equal(document.activeElement, document.body);
  open(opener);
  const before = messageOf(document);
  buttons()[1].focus();
  notify({ ok: true, runId: 1, tabs: 1 });
  assert.equal(messageOf(document), before);
  assert.equal(document.activeElement, buttons()[1]);
  assert.equal(listeners.length, 1);
});

test('開き直して「すべて消す」を押すと実行中の消去の途中経過を出し、その後の結果を受け取る', async () => {
  const { document, open, opener, buttons, notify } = await openPending([pending, pending]);
  buttons()[0].click();
  open(opener);
  buttons()[1].click();
  await settle();
  assert.match(messageOf(document), /消去がまだ終わっていません/);
  notify({ ok: true, runId: 1, tabs: 1 });
  assert.equal(titleOf(document), 'アプリ内ブラウザに保存されていたログイン情報を消しました。');
});

test('消去の応答より先に通知が届いた場合も、後の状態を出す', async () => {
  const restart = { ...pending, restart: true };
  const done = { ok: true, runId: 1, tabs: 1 };
  for (const [states, expected] of [
    [[done], 'アプリ内ブラウザに保存されていたログイン情報を消しました。'],
    [[restart, done], 'アプリ内ブラウザに保存されていたログイン情報を消しました。'],
    [[done, restart], 'アプリ内ブラウザに保存されていたログイン情報を消しました。'],
    [[{ ok: true, runId: 9, tabs: 1 }], '消去がまだ終わっていません。'],
  ]) {
    let respond;
    const { document, open, opener, buttons, notify } = setup([() => new Promise(resolve => { respond = resolve; })]);
    open(opener);
    buttons()[1].click();
    states.forEach(notify);
    assert.match(messageOf(document), /開いているタブは、消した後に/);
    respond(pending);
    await settle();
    assert.equal(titleOf(document), expected);
    assert.equal(document.activeElement, buttons()[0]);
  }
});
