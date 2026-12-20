'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScreenDocumentTracker } = require('../utils/screenDocumentTracker');

// 事象: S=切り替えの開始, C=確定, R=準備完了の通知, P=読み込みの停止, X=ウィンドウの終了・描画プロセスの異常終了
const run = (sequence, tracker = createScreenDocumentTracker()) => {
  const actions = { S: 'start', C: 'commit', R: 'ready', P: 'stop', X: 'reset' };
  for (const event of sequence) tracker[actions[event]]();
  return tracker;
};

// 開始・確定・準備完了・停止・取りやめの順序の組み合わせ。値は、そのあと画面の要求に答えられるか。
const TABLE = [
  ['', false, '何も起きていない（まだ文書が無い）'],
  ['SCRP', true, '通常の読み込み: 開始 → 確定 → 準備完了 → 停止'],
  ['SCPR', true, '停止のあとに準備完了が来ても答えられる'],
  ['SCR', true, '停止の前でも、確定した文書の準備完了で答えられる'],
  ['SC', false, '確定しただけでは、まだ準備完了ではない'],
  ['SCRSP', true, '確定・準備完了のあと、次の切り替えが確定前に取りやめ → 表示中の文書自身の値（準備完了）に戻る'],
  ['SCRS', false, '次の切り替えの途中は答えない'],
  ['SCRSCP', false, '次の切り替えが確定した → 新しい文書は準備完了の前'],
  ['SCRSCRP', true, '新しい文書の準備完了で答えられる'],
  ['SCSP', false, '準備完了の前の文書で、次の切り替えが取りやめになっても、準備完了にはならない'],
  ['SP', false, '最初の切り替えが取りやめ（一度も確定していない）'],
  ['SCRSSP', true, '切り替えが重なって取りやめになっても、表示中の文書の値に戻る'],
  ['SCRSR', false, '次の切り替えの途中に、表示中の文書から準備完了が届いても、切り替えの間は答えない'],
  ['SCSRP', true, '次の切り替えの途中に届いた準備完了は、表示中の文書に記録され、取りやめで戻ったときに有効'],
  ['SCRSCPSP', false, '新しい文書（準備完了の前）の次の切り替えが取りやめ → 準備完了の前のまま'],
  ['SCRX', false, 'ウィンドウの終了・異常終了で文書が無くなる'],
  ['SCRXSCRP', true, '異常終了のあとに開き直した文書が準備完了になれば答えられる'],
  ['SCRXP', false, '異常終了のあとの停止では、準備完了にならない'],
  ['SCRPSP', true, '読み込みが完了したあとの切り替えの取りやめ'],
];

for (const [sequence, expected, label] of TABLE) {
  test(`文書の状態 ${sequence || '（空）'}: ${label}`, () => {
    assert.equal(run(sequence).isReady(), expected);
  });
}

test('世代は、切り替えの開始と終了（異常終了を含む）だけで進み、確定・準備完了・停止では進まない。取りやめでも戻らない', () => {
  const advanced = [];
  const tracker = createScreenDocumentTracker({ onAdvance: generation => advanced.push(generation) });
  run('SCRP', tracker);
  assert.deepEqual(advanced, [1]);
  run('SP', tracker); // 取りやめ
  assert.equal(tracker.generation(), 2);
  run('X', tracker);
  assert.equal(tracker.generation(), 3);
  assert.deepEqual(advanced, [1, 2, 3]);
});

test('すべての順序（長さ 6 まで）で、表示中の文書自身の値に戻る・切り替えの途中は答えない・開き直した文書だけが答える', () => {
  const events = ['S', 'C', 'R', 'P', 'X'];
  const sequences = [''];
  for (let length = 1; length <= 6; length += 1) {
    const previous = sequences.filter(item => item.length === length - 1);
    for (const prefix of previous) for (const event of events) sequences.push(prefix + event);
  }
  for (const sequence of sequences) {
    // 切り替えの途中（開始のあと、確定も停止もまだ）は、準備完了の通知があっても答えない。
    const afterStart = run(sequence + 'S');
    assert.equal(afterStart.isReady(), false, `${sequence}S`);
    // 開始のあとに取りやめた結果は、その直前に停止した結果と同じ（取りやめは、表示中の文書自身の値を変えない）。
    assert.equal(run(sequence + 'SP').isReady(), run(sequence + 'P').isReady(), `${sequence}SP`);
    // 準備完了の通知は、確定した文書がある（開始のない状態でない）間、その文書に記録される。
    assert.equal(run(sequence + 'RP').isReady(), run(sequence + 'PR').isReady(), `${sequence}RP`);
  }
});
