'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { findShortcut, createPageFind } = require('../utils/internalBrowserFind');

test('OS ごとの修飾キーと繰り返しを呼出側で判別できる', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const modifier = platform === 'darwin' ? { meta: true } : { control: true };
    assert.equal(findShortcut({ key: 'f', ...modifier }, platform), 'open');
    for (const extra of [{ alt: true }, { shift: true }, { meta: true, control: true }]) assert.equal(findShortcut({ key: 'f', ...modifier, ...extra }, platform), null);
    assert.equal(findShortcut({ key: 'f', type: 'keyUp', ...modifier }, platform), null);
    assert.equal(findShortcut({ key: platform === 'darwin' ? 'g' : 'F3', ...(platform === 'darwin' ? modifier : {}), shift: true }, platform), 'previous');
  }
});
test('検索セッション、前後、空欄と古い結果の破棄', () => {
  const calls = [], sent = [];
  let id = 0;
  const contents = { getURL: () => 'https://example.test/a', findInPage: (query, options) => { calls.push([query, options]); return ++id; }, stopFindInPage: mode => calls.push(mode) };
  const find = createPageFind(() => contents, result => sent.push(result));
  find.run({ query: '猫', serial: 1, forward: true });
  find.run({ query: '猫', serial: 2, forward: false });
  assert.deepEqual(calls.slice(0, 2), [['猫', { findNext: true, forward: true }], ['猫', { findNext: false, forward: false }]]);
  find.result(contents, { requestId: 1, matches: 3 });
  find.result({}, { requestId: 2, matches: 3 });
  assert.equal(sent.length, 0);
  find.result(contents, { requestId: 2, matches: 3 });
  assert.equal(sent[0].serial, 2);
  find.run({ query: '', serial: 3, forward: true });
  assert.equal(calls.at(-1), 'clearSelection');
  find.result(contents, { requestId: 2 });
  assert.equal(sent.length, 1);
  find.run({ query: '犬', serial: 4, forward: true });
  find.run({ stop: true, serial: 5 });
  assert.equal(calls.at(-1), 'keepSelection');
});
test('再読み込みと hash は保持し別ページで終了', () => {
  const calls = [], sent = [];
  const contents = { getURL: () => 'https://example.test/a', findInPage: (_q, options) => { calls.push(options); return calls.length; }, stopFindInPage: mode => calls.push(mode) };
  const find = createPageFind(() => contents, result => sent.push(result));
  find.run({ query: '猫', serial: 1, forward: true });
  find.navigation('https://example.test/a#b'); find.restart();
  assert.equal(calls.length, 2);
  find.navigation('https://example.test/b');
  assert.deepEqual(sent, [{ closed: true }]);
  assert.equal(calls.at(-1), 'clearSelection');
});

test('renderer は IME の確定後だけ検索し、変換確定 Enter で移動しない', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');
  const handlers = {};
  const calls = [];
  const context = vm.createContext({
    browserFindComposing: false,
    browserFindInput: { addEventListener: (name, handler) => { handlers[name] = handler; } },
    updateBrowserFindQuery: () => calls.push('query'),
    runBrowserFind: forward => calls.push(forward),
    browserFindState: () => ({ query: '猫' }),
  });
  // 実際の登録コードを実行して、変換中・確定・通常 Enter の境界を確認する。
  const composition = source.match(/browserFindInput.addEventListener\('compositionstart',[\s\S]*?(?=function updateBrowserFindQuery)/)[0];
  const inputAndKeys = source.match(/browserFindInput.addEventListener\('input',[\s\S]*?(?=browserFindButtons\[0\])/)[0];
  vm.runInContext(composition + inputAndKeys, context);
  handlers.compositionstart();
  handlers.input({ isComposing: true });
  handlers.keydown({ key: 'Enter', keyCode: 229 });
  assert.deepEqual(calls, []);
  handlers.compositionend();
  assert.deepEqual(calls, ['query']);
  handlers.keydown({ key: 'Enter', keyCode: 229 });
  assert.deepEqual(calls, ['query']);
  handlers.keydown({ key: 'Enter', shiftKey: true, preventDefault() {} });
  assert.deepEqual(calls, ['query', false]);
});

test('renderer の開閉描画は bounds を毎回送り直す', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');
  const state = { open: true, query: '' };
  const row = {}, input = {}, buttons = [{}, {}];
  let bounds = 0;
  const context = vm.createContext({ browserFindState: () => state, browserFindRow: row, browserFindInput: input, browserFindCount: {}, browserFindButtons: buttons, syncInternalBrowserLayout: () => bounds++ });
  vm.runInContext(source.match(/function renderBrowserFind\(\) \{[\s\S]*?\n\}/)[0], context);
  vm.runInContext('renderBrowserFind()', context);
  assert.equal(row.hidden, false);
  assert.equal(buttons[0].disabled, true);
  state.open = false;
  vm.runInContext('renderBrowserFind()', context);
  assert.equal(row.hidden, true);
  assert.equal(bounds, 2);
});
