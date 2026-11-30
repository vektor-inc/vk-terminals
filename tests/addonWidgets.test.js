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
