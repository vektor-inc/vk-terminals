'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const addons = require('../utils/addonWidgets');

const valid = () => ({
  schemaVersion: 1, kind: 'addon-list', updatedAt: new Date().toISOString(), staleThresholdMs: 120000,
  title: '追加リスト', emptyText: '項目なし',
  cards: [{ id: 'card', title: 'カード', url: 'https://example.org/', openPane: { label: '開く', ariaLabel: '作業を開く', cwd: os.tmpdir(), initialPrompt: '確認する' } }],
});

test('登録 ID と宣言の型・上限・制御文字を検査する', () => {
  for (const id of ['abc', 'a-1', 'a'.repeat(64)]) assert.equal(addons.validId(id), true);
  for (const id of ['-a', 'a-', 'a--b', '../x', 'A', 'a'.repeat(65), 3]) assert.equal(addons.validId(id), false);
  assert.equal(addons.validateDeclaration(valid()).cards.length, 1);
  const invalid = [
    (w) => { w.schemaVersion = 2; }, (w) => { w.kind = 'tasks'; },
    (w) => { w.title = 'x'.repeat(201); }, (w) => { w.emptyText = '\u202e'; },
    (w) => { w.cards = Array(101).fill({ id: 'a', title: 'a' }); },
    (w) => { w.cards[0].id = '\n'; }, (w) => { w.cards[0].title = 4; },
    (w) => { w.cards[0].url = 'javascript:alert(1)'; },
    (w) => { w.cards[0].url = 'https://u:p@example.org/'; },
    (w) => { w.cards[0].openPane.cwd = 'relative'; },
    (w) => { w.cards[0].openPane.initialPrompt = '\u0001'; },
    (w) => { w.cards[0].openPane.initialPrompt = 'x'.repeat(8001); },
    (w) => { w.cards[0].openPane.label = ''; },
    (w) => { w.cards[0].openPane.ariaLabel = 'x'.repeat(201); },
  ];
  for (const mutate of invalid) {
    const value = valid(); mutate(value);
    assert.throws(() => addons.validateDeclaration(value));
  }
  const multiline = valid(); multiline.cards[0].openPane.initialPrompt = '一行目\n\t二行目';
  assert.doesNotThrow(() => addons.validateDeclaration(multiline));
});

test('設定なし・ファイルなし・無効な ID は表示にも起動にも使わない', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-addons-test-'));
  try {
    assert.deepEqual(addons.readDeclarations({}), []);
    assert.deepEqual(addons.readDeclarations({ addonWidgetsPath: directory, addonWidgetIds: ['missing'] }), []);
    const config = { addonWidgetsPath: directory, addonWidgetIds: ['good', '../bad'] };
    fs.writeFileSync(path.join(directory, 'good.json'), JSON.stringify(valid()));
    assert.deepEqual(addons.readDeclarations(config).map((entry) => entry.id), ['good']);
    assert.equal(addons.resolveCard(config, '../bad', 'card'), null);
    assert.equal(addons.resolveCard(config, 'unregistered', 'card'), null);
    assert.equal(addons.resolveCard(config, 'good', 'arbitrary'), null);
    assert.equal(addons.resolveCard(config, 'good', 'card').card.openPane.cwd, os.tmpdir());
    fs.writeFileSync(path.join(directory, 'good.json'), '{');
    assert.equal(addons.resolveCard(config, 'good', 'card'), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('再読込後の不正値と存在しない作業フォルダを拒否する', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-addons-test-'));
  try {
    const config = { addonWidgetsPath: directory, addonWidgetIds: ['good'] };
    const file = path.join(directory, 'good.json');
    fs.writeFileSync(file, JSON.stringify(valid()));
    assert.equal(addons.resolveCard(config, 'good', 'card').exists, true);
    const changed = valid(); changed.cards[0].openPane.cwd = path.join(directory, 'not-found');
    fs.writeFileSync(file, JSON.stringify(changed));
    assert.equal(addons.resolveCard(config, 'good', 'card').exists, false);
    changed.cards[0].openPane.initialPrompt = '\u0000';
    fs.writeFileSync(file, JSON.stringify(changed));
    assert.equal(addons.resolveCard(config, 'good', 'card'), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('確認後に宣言の起動内容が変わると digest が変わる', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-addons-test-'));
  try {
    const config = { addonWidgetsPath: directory, addonWidgetIds: ['good'] };
    const file = path.join(directory, 'good.json');
    const declaration = valid();
    fs.writeFileSync(file, JSON.stringify(declaration));
    const previewDigest = addons.resolveCard(config, 'good', 'card').digest;
    declaration.cards[0].openPane.initialPrompt = '変更した内容';
    fs.writeFileSync(file, JSON.stringify(declaration));
    const current = addons.resolveCard(config, 'good', 'card');
    assert.notEqual(current.digest, previewDigest);
    assert.equal(addons.matchesDigest({ digest: previewDigest }, current), false);
    assert.equal(addons.matchesDigest({}, current), false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

const choice = (id = 'publish', options = [
  { value: 'manual', label: '手動', prompt: '' },
  { value: 'auto', label: '自動', prompt: '--publish=auto' },
]) => ({ id, label: '記事の公開', options });
const withChoices = (choices) => {
  const value = valid();
  value.cards[0].openPane.choices = choices;
  return value;
};
const openPaneOf = (declaration) => addons.validateDeclaration(declaration).cards[0].openPane;
const option = (value, prompt = '') => ({ value, label: value, prompt });

test('choices が無い宣言と空配列は、項目を残さない', () => {
  assert.equal('choices' in openPaneOf(valid()), false);
  assert.equal('choices' in openPaneOf(withChoices([])), false);
  assert.deepEqual(openPaneOf(withChoices([choice()])).choices, [choice()]);
});

test('choices の件数・文字数は上限まで受け付ける', () => {
  const options = Array.from({ length: 20 }, (_, i) => option(`v${i}`));
  const choices = Array.from({ length: 10 }, (_, i) => choice(`c${i}`, options));
  assert.equal(openPaneOf(withChoices(choices)).choices.length, 10);
  const long = 'x'.repeat(200);
  assert.doesNotThrow(() => openPaneOf(withChoices([{ id: long, label: long, options: [{ value: long, label: long, prompt: '一行目\n\t二行目' }] }])));
  // 別の選択欄であれば、同じ value を使える。
  assert.doesNotThrow(() => openPaneOf(withChoices([choice('a'), choice('b')])));
});

test('不正な choices を含む一覧は全体を不正にする', () => {
  const invalid = [
    null, {}, 'x', [null], [[]], Array(1),
    Array.from({ length: 11 }, (_, i) => choice(`c${i}`)),
    [choice('a'), choice('a')],
    [choice('a', [])], [choice('a', {})], [choice('a', [null])], [choice('a', Array(1))],
    [choice('a', Array.from({ length: 21 }, (_, i) => option(`v${i}`)))],
    [choice('a', [option('v'), option('v')])],
    [choice('')], [choice('x'.repeat(201))], [choice('a\nb')],
    [{ ...choice(), label: ' ' }], [{ ...choice(), label: 'x'.repeat(201) }], [{ ...choice(), label: '\u202e' }],
    [choice('a', [option('')])], [choice('a', [option('x'.repeat(201))])], [choice('a', [option('a\tb')])],
    [choice('a', [{ ...option('v'), label: '' }])], [choice('a', [{ ...option('v'), label: '\u0001' }])],
    [choice('a', [{ value: 'v', label: 'v' }])], [choice('a', [option('v', 1)])],
    [choice('a', [option('v', ' \n ')])], [choice('a', [option('v', '\u0001')])], [choice('a', [option('v', 'a\rb')])],
  ];
  for (const choices of invalid) assert.throws(() => addons.validateDeclaration(withChoices(choices)), JSON.stringify(choices));
});

test('どの組み合わせでも指示が 8,000 文字に収まることを読み込み時に確かめる', () => {
  // 元の指示 7,990 文字に、区切りの空白 2 つと最長の指示（3 文字と 5 文字）を足すと 8,000 文字。
  const build = (secondLength) => {
    const value = withChoices([
      choice('a', [option('short', 'x'), option('long', 'xxx')]),
      choice('b', [option('long', 'y'.repeat(secondLength)), option('none')]),
    ]);
    value.cards[0].openPane.initialPrompt = 'p'.repeat(7990);
    return value;
  };
  const openPane = openPaneOf(build(5));
  const applied = addons.applySelections(openPane, [{ id: 'a', value: 'long' }, { id: 'b', value: 'long' }]);
  assert.equal(applied.initialPrompt.length, 8000);
  const { file } = addons.writePromptArgument(applied.initialPrompt);
  addons.discardPromptArgument(file);
  assert.throws(() => openPaneOf(build(6)));
});

test('選んだ指示を choices の順に空白でつなぎ、空文字列は足さない', () => {
  const openPane = openPaneOf(withChoices([
    choice('first', [option('on', '--a'), option('off')]),
    choice('second', [option('off'), option('on', '--b')]),
    choice('third', [option('on', '--c')]),
  ]));
  // 選択の送信順ではなく、宣言の順で組み立てる。
  const applied = addons.applySelections(openPane, [{ id: 'third', value: 'on' }, { id: 'second', value: 'on' }, { id: 'first', value: 'on' }]);
  assert.equal(applied.initialPrompt, '確認する --a --b --c');
  assert.equal(applied.cwd, openPane.cwd);
  assert.equal(openPane.initialPrompt, '確認する');
  const skipped = addons.applySelections(openPane, [{ id: 'first', value: 'off' }, { id: 'second', value: 'off' }, { id: 'third', value: 'on' }]);
  assert.equal(skipped.initialPrompt, '確認する --c');
});

test('選択の不足・重複・未知の値・型の不正は拒否する', () => {
  const openPane = openPaneOf(withChoices([choice('a'), choice('__proto__')]));
  const a = { id: 'a', value: 'auto' };
  const proto = { id: '__proto__', value: 'manual' };
  assert.equal(addons.applySelections(openPane, [a, proto]).initialPrompt, '確認する --publish=auto');
  const invalid = [
    undefined, null, {}, 'a', [], [a], [a, a], [a, proto, proto], Array(2), [a, null], [a, 'x'],
    [a, { id: 'unknown', value: 'auto' }], [a, { id: 'constructor', value: 'auto' }],
    [a, { id: '__proto__', value: 'unknown' }], [a, { id: '__proto__' }], [a, { id: 1, value: 'auto' }], [a, { id: '__proto__', value: 1 }],
  ];
  for (const selections of invalid) assert.equal(addons.applySelections(openPane, selections), null, JSON.stringify(selections));
});

test('選択欄が無いカードは、選択の無い要求だけを受け付ける', () => {
  const openPane = openPaneOf(valid());
  assert.deepEqual(addons.applySelections(openPane, undefined), openPane);
  for (const selections of [null, [], [{ id: 'a', value: 'b' }]]) assert.equal(addons.applySelections(openPane, selections), null);
});

test('画面から送った指示の文章は使わない', () => {
  const openPane = openPaneOf(withChoices([choice()]));
  const applied = addons.applySelections(openPane, [{ id: 'publish', value: 'auto', prompt: 'EVIL', label: 'EVIL' }]);
  assert.equal(applied.initialPrompt, '確認する --publish=auto');
});

test('確認後に選択肢が変わると digest が変わる', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-addons-test-'));
  try {
    const config = { addonWidgetsPath: directory, addonWidgetIds: ['good'] };
    const digestOf = (declaration) => {
      fs.writeFileSync(path.join(directory, 'good.json'), JSON.stringify(declaration));
      return addons.resolveCard(config, 'good', 'card').digest;
    };
    const before = digestOf(withChoices([choice()]));
    assert.equal(digestOf(withChoices([choice()])), before);
    const changes = [
      (c) => { c.id = 'other'; }, (c) => { c.label = '変更'; },
      (c) => { c.options[0].value = 'other'; }, (c) => { c.options[0].label = '変更'; },
      (c) => { c.options[1].prompt = '--publish=all'; }, (c) => { c.options.reverse(); },
    ];
    for (const mutate of changes) {
      const changed = choice(); mutate(changed);
      assert.notEqual(digestOf(withChoices([changed])), before);
    }
    assert.notEqual(digestOf(valid()), before);
    assert.equal(digestOf(withChoices([])), digestOf(valid()));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('確定した選択だけを起動へ渡し、選択欄が無ければ何も渡さない', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'addonWidgetView.js'), 'utf8');
  const openPaneSource = source.slice(source.indexOf('    async function openPane('), source.indexOf('    function render()'));
  for (const [confirmed, expected] of [[true, undefined], [[{ id: 'a', value: 'b' }], [{ id: 'a', value: 'b' }]]]) {
    const launched = [];
    const deps = {
      engineOptions: () => ({}),
      preview: async () => ({ ok: true, digest: 'ok' }),
      confirm: async () => confirmed,
      launch: async (...args) => { launched.push(args[4]); return 1; },
      error: () => {},
    };
    const context = vm.createContext({ deps, busy: false, focusTarget: () => null });
    vm.runInContext(`${openPaneSource}\nthis.openPane = openPane;`, context);
    await context.openPane('list', 'card', 'card');
    assert.deepEqual(launched, [expected]);
  }
});

test('シェル記号を含む本文はファイルへ書き、コマンド文字列には入れない', () => {
  const prompt = '$(touch /tmp/never) `echo wrong`; echo wrong\n次の行';
  const { argument, file } = addons.writePromptArgument(prompt);
  assert.equal(fs.readFileSync(file, 'utf8'), prompt);
  assert.equal(argument.includes(prompt), false);
  assert.equal(argument.includes('$(cat '), true);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test('ペイン作成失敗時は初期プロンプトの一時ディレクトリを削除する', () => {
  const { file } = addons.writePromptArgument('初期指示');
  const directory = path.dirname(file);
  assert.equal(fs.existsSync(file), true);
  addons.discardPromptArgument(file);
  assert.equal(fs.existsSync(directory), false);
  assert.doesNotThrow(() => addons.discardPromptArgument(file));

  // 例外と失敗戻り値のどちらも同じ catch で回収する。
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const creation = source.slice(source.indexOf('function createTerminalPane('), source.indexOf('function createTerminalPane(') + 14000);
  assert.match(creation, /if \(!ptyProcess\) throw new Error\('PTY creation failed\.'\);\s*} catch \(error\) \{\s*if \(addonPromptFile\) addonWidgets\.discardPromptArgument\(addonPromptFile\)/);
});

test('追加リストの通知はプレビュー失敗・通知済みの保持失敗・未通知の失敗で一度だけ出る', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'addonWidgetView.js'), 'utf8');
  const openPaneSource = source.slice(source.indexOf('    async function openPane('), source.indexOf('    function render()'));
  for (const scenario of [
    { preview: { ok: false, error: 'invalid' }, result: undefined, expected: ['invalid'] },
    { preview: { ok: true, digest: 'ok' }, result: null, expected: [] },
    { preview: { ok: true, digest: 'ok' }, result: undefined, expected: ['invalid'] },
    { preview: { ok: true, digest: 'ok' }, thrown: new Error('create failed'), expected: ['create failed'] },
  ]) {
    const errors = [];
    let focused = 0;
    const deps = {
      engineOptions: () => ({ engine: 'claude' }),
      preview: async () => scenario.preview,
      confirm: async () => true,
      launch: async () => { if (scenario.thrown) throw scenario.thrown; return scenario.result; },
      error: (value) => errors.push(value.error),
      container: { querySelectorAll: () => [{ dataset: { focusKey: 'card' }, focus: () => { focused++; } }] },
    };
    const context = vm.createContext({ deps, busy: false, focusTarget: (key) => deps.container.querySelectorAll().find((node) => node.dataset.focusKey === key) });
    vm.runInContext(`${openPaneSource}\nthis.openPane = openPane;`, context);
    await context.openPane('list', 'card', 'card');
    assert.deepEqual(errors, scenario.expected);
    assert.equal(focused, 1);
  }
});
