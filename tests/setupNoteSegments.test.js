const test = require('node:test');
const assert = require('node:assert/strict');
const { splitSetupNote } = require('../utils/setupNoteSegments');

test('短いボタン名とかっこ書きをそれぞれ一つのまとまりにする', () => {
  assert.deepEqual(splitSetupNote('少し待ってから「もう一度確認」を押す'), [
    { text: '少し待ってから', nowrap: false },
    { text: '「もう一度確認」', nowrap: true },
    { text: 'を押す', nowrap: false },
  ]);
  assert.deepEqual(splitSetupNote('処理（nvm の読み込みなど）を確認'), [
    { text: '処理', nowrap: false },
    { text: '（nvm の読み込みなど）', nowrap: true },
    { text: 'を確認', nowrap: false },
  ]);
});

test('長い括弧書きと括弧のない文は通常の折り返しを保つ', () => {
  assert.deepEqual(splitSetupNote('処理（これは最小幅の一行には収まらない長い説明文です）を確認'), [
    { text: '処理', nowrap: false },
    { text: '（これは最小幅の一行には収まらない長い説明文です）', nowrap: false },
    { text: 'を確認', nowrap: false },
  ]);
  assert.deepEqual(splitSetupNote('括弧のない説明文'), [{ text: '括弧のない説明文', nowrap: false }]);
});
