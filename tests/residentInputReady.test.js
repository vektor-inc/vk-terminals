'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isInputAccepted, checkInputAccepted } = require('../utils/residentInputReady');
const { inputField } = require('../utils/paneSend');

const claude = { engine: 'claude', bracketedPaste: true, cursorX: 2, cursorY: 1,
  lines: [{ text: '────' }, { text: '❯ ' }, { text: '────' }, { text: '? for shortcuts' }] };
const codex = text => ({ engine: 'codex', bracketedPaste: true, cursorX: 2, cursorY: 0,
  lines: [{ text: `› ${text}` }, { text: '' }, { text: '  ? for shortcuts' }] });

test('起動したエンジンの入力欄が出ていれば、受け付けたと確かめる', () => {
  assert.equal(isInputAccepted(claude, 'claude'), true);
  assert.equal(isInputAccepted(codex(''), 'codex'), true);
});

test('画面が無い・別のエンジン・貼り付けモードが無効・確認待ち・選択肢・入力欄なしは、確かめられない', () => {
  assert.equal(isInputAccepted(null, 'claude'), false);
  assert.equal(isInputAccepted(claude, 'codex'), false);
  assert.equal(isInputAccepted({ ...claude, bracketedPaste: false }, 'claude'), false);
  assert.equal(isInputAccepted({ ...claude, structuralWaiting: true }, 'claude'), false);
  assert.equal(isInputAccepted({ ...claude, externalWaiting: true }, 'claude'), false);
  assert.equal(isInputAccepted({ ...claude, lines: [{ text: 'Sign in' }] }, 'claude'), false);
  assert.equal(isInputAccepted(codex('1. Sign in with ChatGPT'), 'codex'), false);
});

test('画面を取れないときは false', async () => {
  assert.equal(await checkInputAccepted({ screen: async () => { throw new Error('gone'); }, termId: '1', engine: 'claude' }), false);
  assert.equal(await checkInputAccepted({ screen: async () => claude, termId: '1', engine: 'claude' }), true);
});

// Codex の入力欄の判定の表。定義: 「›」の行の内容が番号で始まれば「確かめられていない」、それ以外（空欄を含む）は受け付けた。
// 土台の画面は実機で採取した fixture（モデル行の無い codex-draft、モデル行のある codex-short-request-80）。
// 入力の文と周囲の行は、想定で差し替えている（実機で採取した内容ではない）。
const BASES = {
  'モデル行の無い画面': { fixture: require('./fixtures/pane-send/codex-draft.json'), start: 31, end: 32 },
  'モデル行のある画面': { fixture: require('./fixtures/pane-send/codex-short-request-80.json'), start: 16, end: 20 },
};
// 入力: [入力欄の行, 受け付けたと扱うか]
const INPUTS = {
  '空欄': [['› '], true],
  '普通の 1 行': [['› README を直してください'], true],
  '番号付きの 1 行': [['› 3. テストを足す'], false],
  '番号で始まる複数行': [['› 1. 調べる', '  直し方も書く'], false],
};
// 周囲: 入力欄の上（過去の応答の側）と下（操作案内の側）に置く行
const SURROUNDINGS = {
  '過去の応答に番号の行がある': { above: ['  2. 依存を入れる', '• 完了しました'] },
  '番号の行との間に空行がある': { above: ['  2. 依存を入れる', ''] },
  '番号の行が隣り合う': { above: ['  2. 依存を入れる'] },
  '下に操作案内がある': { below: '  Press enter to continue' },
  '過去の応答にモデル行に似た文字列がある': { above: ['  GPT-5 high · ~/sample', ''] },
};
function screenOf(base, input, { above = [], below } = {}) {
  const { fixture, start, end } = BASES[base];
  const snapshot = structuredClone({ ...fixture, engine: 'codex', bracketedPaste: true });
  const rows = input.map(text => ({ text }));
  snapshot.lines.splice(start - above.length, above.length + end - start, ...above.map(text => ({ text })), ...rows);
  snapshot.cursorY = start + rows.length - 1;
  snapshot.cursorX = input.at(-1).length;
  // 操作案内は、画面の下端の空行に置く（モデル行のある画面では、モデル行より下）。
  if (below) snapshot.lines[snapshot.lines.length - 1] = { text: below };
  return snapshot;
}

for (const base of Object.keys(BASES)) {
  for (const [inputLabel, [input, expected]] of Object.entries(INPUTS)) {
    for (const [aroundLabel, around] of Object.entries(SURROUNDINGS)) {
      test(`A2: ${base}・${inputLabel}・${aroundLabel}は、${expected ? '入力欄' : '確かめられていない'}と扱う`, () => {
        const snapshot = screenOf(base, input, around);
        assert.notEqual(inputField(snapshot), null, '入力欄の位置は読める（番号の有無の判定を確かめる）');
        assert.equal(isInputAccepted(snapshot, 'codex'), expected);
      });
    }
  }
}

test('A2: 実機で採取した下書きと、入力の案内が出ている空欄は、受け付けたと扱う', () => {
  for (const name of ['codex-draft', 'codex-empty', 'codex-short-request-80']) {
    assert.equal(isInputAccepted({ ...require(`./fixtures/pane-send/${name}.json`), engine: 'codex', bracketedPaste: true }, 'codex'), true, name);
  }
});

// 以下の選択画面の形は、想定で作った例。
const menu = (lines, cursorY) => ({ engine: 'codex', bracketedPaste: true, cursorY, cursorX: lines[cursorY].length,
  lines: [...lines, '', ''].map(text => ({ text })) });
for (const [label, lines, cursorY] of [
  ['先頭を選んでいる画面', ['› 1. Sign in with ChatGPT', '  2. Sign in with Device Code'], 0],
  ['空行を挟んで次を選んでいる画面', ['  1. Sign in with ChatGPT', '', '› 2. Provide your own API key'], 2],
  ['説明の行を挟んで選択肢が並ぶ画面', ['› 1. Yes, continue', '     Keeps the current settings', '  2. No, quit'], 0],
  ['番号だけで折り返した画面', ['› 1.', '  Sign in'], 1],
]) {
  test(`A2: Codex の選択画面（${label}）は、確かめられていないと扱う`, () => {
    const snapshot = menu(lines, cursorY);
    assert.notEqual(inputField(snapshot), null);
    assert.equal(isInputAccepted(snapshot, 'codex'), false);
  });
}

test('A2: 小数で始まる入力文は、番号付きと数えない', () => {
  assert.equal(isInputAccepted(menu(['› 1.5 倍にしてください'], 0), 'codex'), true);
});
