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

// Codex の「›」の行がある画面。カーソルは、モデル行の 2 行上（入力の最後の行の末尾）に置く。
const numbered = lines => ({ engine: 'codex', bracketedPaste: true, cursorY: lines.length - 1, cursorX: lines.at(-1).length,
  lines: [...lines, '', '  GPT-5 high · ~/work'].map(text => ({ text })) });
const INPUT_FORMS = {
  '番号で始まる 1 行の入力文': [['› 1. README を直してください'], true],
  '2 以降の番号で始まる 1 行の入力文': [['› 3. テストを足す'], true],
  '番号の無い複数行の入力文': [['› 直してください', '  お願いします'], true],
  '前の発言に番号があるだけの入力文': [['  1. 以前の回答', '', '› 1. 続きです'], true],
  '選択肢が並ぶ画面': [['› 1. Sign in with ChatGPT', '  2. Sign in with Device Code'], false],
  '説明を挟んで選択肢が並ぶ画面': [['› 1. Sign in with ChatGPT', '     Usage included', '', '  2. Provide your own API key'], false],
  '2 番目を選んでいる画面': [['  1. Yes, continue', '› 2. No, quit'], false],
  '操作案内のある画面': [['› 1. Continue', '', '  Press enter to continue'], false],
  '番号付きの複数行の入力文（区別できないため、確かめられていない）': [['› 1. 調べる', '  2. 直す'], false],
  '過去の応答の番号の行と空行を挟んだ 1 行の入力文': [['• 次の手順です', '  2. 依存を入れる', '', '› 3. テストを足す'], true],
  '過去の応答の番号の行と別の出力を挟んだ 1 行の入力文': [['  2. 依存を入れる', '• 完了しました', '› 3. テストを足す'], true],
  '直前の番号の選択肢が隣り合い、3 番目を選んでいる画面': [['  2. Always approve', '› 3. No, quit'], false],
  '直前の選択肢の説明を挟んで、次を選んでいる画面': [['  1. Yes, continue', '     Keeps the current settings', '› 2. No, quit'], false],
  '空行を挟む選択肢の最後を選び、操作案内のある画面': [['  1. Sign in with ChatGPT', '', '› 2. Provide your own API key', '', '  Press enter to continue'], false],
};
test('A2: Codex のモデル行の無い画面では、空行を挟んで直前の選択肢があれば、確かめられていないと扱う', () => {
  const lines = ['  1. Sign in with ChatGPT', '     Usage included', '', '› 2. Provide your own API key', '', ''];
  const snapshot = { engine: 'codex', bracketedPaste: true, cursorY: 3, cursorX: lines[3].length, lines: lines.map(text => ({ text })) };
  assert.notEqual(inputField(snapshot), null);
  assert.equal(isInputAccepted(snapshot, 'codex'), false);
});

test('A2: Codex のモデル行より下の番号の行（会話名）は、選択肢と数えない', () => {
  const lines = ['› 1. README を直してください', '', '  GPT-5 high · ~/work', '  2. 手順の整理', '  ← for agents'];
  const snapshot = { engine: 'codex', bracketedPaste: true, cursorY: 0, cursorX: lines[0].length, lines: lines.map(text => ({ text })) };
  assert.notEqual(inputField(snapshot), null);
  assert.equal(isInputAccepted(snapshot, 'codex'), true);
});

for (const [label, [lines, expected]] of Object.entries(INPUT_FORMS)) {
  test(`A2: Codex の${label}は、${expected ? '入力欄' : '確かめられていない'}と扱う`, () => {
    const snapshot = numbered(lines);
    assert.notEqual(inputField(snapshot), null, '入力欄の位置は読める（番号の有無の判定を確かめる）');
    assert.equal(isInputAccepted(snapshot, 'codex'), expected);
  });
}
