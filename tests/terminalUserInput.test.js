'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { containsUserTerminalInput } = require('../utils/terminalUserInput');

test('端末の自動応答・通知だけなら利用者入力として扱わない', () => {
  const automaticInputs = [
    '\x1b[12;34R',
    '\x1b[?12;34R',
    '\x1b[?2026;2$y',
    '\x1b[0n',
    '\x1b[?1;2c',
    '\x1b[>0;163;0c',
    '\x1b[=1;2c',
    '\x1b[?0u',
    '\x1b[I\x1b[O',
    '\x1b[<0;10;20M\x1b[<0;10;20m',
    '\x1b[M' + String.fromCharCode(32, 42, 52),
    '\x1b]10;rgb:ffff/ffff/ffff\x07',
    '\x1b]11;rgb:0000/0000/0000\x1b\\',
  ];

  for (const input of automaticInputs) {
    assert.equal(containsUserTerminalInput(input), false, JSON.stringify(input));
  }
  assert.equal(containsUserTerminalInput(automaticInputs.join('')), false);
});

test('キー操作・通常文字・貼り付けは利用者入力として扱う', () => {
  const userInputs = [
    '\x1b[A',
    'a',
    '\r',
    '\x03',
    '\x1b',
    '\x1bOA',
    '\x1b[Z',
    '\x1b[200~hello\x1b[201~',
    '\x1b[Mabcdef',
  ];

  for (const input of userInputs) {
    assert.equal(containsUserTerminalInput(input), true, JSON.stringify(input));
  }
});

test('端末の自動応答と通常文字が混在した入力は利用者入力として扱う', () => {
  assert.equal(containsUserTerminalInput('\x1b[1;1Rhello\x1b]10;rgb:ffff/ffff/ffff\x07'), true);
});

test('issue #517: isTerminalQueryReplyOnly は端末の問い合わせへの応答だけを true にし、マウス・フォーカス通知や利用者入力は false にする', () => {
  const { isTerminalQueryReplyOnly } = require('../utils/terminalUserInput');
  for (const reply of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[12;40R', '\x1b[?12;40R', '\x1b[0n', '\x1b[?2004;2$y', '\x1b[?0u', '\x1b]11;rgb:0000/0000/0000\x07', '\x1b[?1;2c\x1b[0n']) {
    assert.equal(isTerminalQueryReplyOnly(reply), true, JSON.stringify(reply));
  }
  for (const other of ['\x1b[<0;10;5M', '\x1b[<0;10;5m', '\x1b[MAAA', '\x1b[I', '\x1b[O', '\r', 'a', '\x1b[B', '', '\x1b[0n\r', '\x1b[O\x1b[?1;2c']) {
    assert.equal(isTerminalQueryReplyOnly(other), false, JSON.stringify(other));
  }
  assert.equal(isTerminalQueryReplyOnly(undefined), false);
});

test('issue #540: フォーカス通知だけを静止後の採り直し対象とし、マウスやキー入力は除外する', () => {
  const { isTerminalFocusNotificationOnly } = require('../utils/terminalUserInput');
  for (const focus of ['\x1b[I', '\x1b[O', '\x1b[I\x1b[O']) {
    assert.equal(isTerminalFocusNotificationOnly(focus), true, JSON.stringify(focus));
  }
  for (const other of ['\x1b[<0;10;5M', '\x1b[MAAA', '\x1b[I\r', '\x1b[0n', '', null]) {
    assert.equal(isTerminalFocusNotificationOnly(other), false, JSON.stringify(other));
  }
});

// 入力の形と経路を掛け合わせ、既存の利用者入力判定とは独立に確かめる。
for (const [data, kind, expected] of [
  ['\r', undefined, true], ['\n', undefined, true], ['\x1b', undefined, true],
  ['\x03', undefined, true], ['\x04', undefined, true],
  ...['0', '9', 'y', 'Y', 'n', 'N'].map(x => [x, undefined, true]),
  ...['a', 'yes', '12', '日本語', '\x1b[B', '\x1bOA', '\x1b[13;2u', '\x1b[13;2:1u', '\x1b[27;2;13~', '\x1b[I', '\x1b[<0;1;1M', '\x1b[0n'].map(x => [x, undefined, false]),
  ...['\x1b[13u', '\x1b[13;1u', '\x1b[13;1:1u', '\x1b[13:13;1u', '\x1b[27;1;13~', '\x1b[99z'].map(x => [x, undefined, true]),
  ['1', 'paste', false], ['y', 'paste', false], ['文', 'paste', false],
  ['文\n次', 'paste', true], ['\x1b[200~1\x1b[201~', undefined, false],
  ['\x1b[200~文\n次\x1b[201~', undefined, false],
  ['1', 'drop', false], [null, 'api', true], ['', 'api', true],
]) test(`回答入力 ${JSON.stringify(data)} / ${kind}: ${expected}`, () => {
  assert.equal(require('../utils/terminalUserInput').isSubmitTerminalInput(data, { kind }), expected);
});

// 仕様書の全33制御文字を、単独・Alt・拡張キーボードの同じキーで照合する。
// 最後の列はCtrlとの組み合わせで同じ制御文字になる元のキー。
const controlRows = [
  ['@', 0, false, true, 32], ['A', 1, false, true, 97], ['B', 2, false, true, 98],
  ['C', 3, true, true, 99], ['D', 4, true, true, 100], ['E', 5, false, true, 101],
  ['F', 6, false, true, 102], ['G', 7, false, false, 103], ['H', 8, false, false, 104],
  ['I', 9, false, false, 105], ['J', 10, true, false, 106], ['K', 11, false, true, 107],
  ['L', 12, false, false, 108], ['M', 13, true, false, 109], ['N', 14, false, true, 110],
  ['O', 15, true, true, 111], ['P', 16, false, true, 112], ['Q', 17, false, true, 113],
  ['R', 18, false, false, 114], ['S', 19, false, true, 115], ['T', 20, false, true, 116],
  ['U', 21, false, true, 117], ['V', 22, false, true, 118], ['W', 23, false, true, 119],
  ['X', 24, false, true, 120], ['Y', 25, false, false, 121], ['Z', 26, true, true, 122],
  ['[', 27, true, false, 91], ['\\', 28, true, true, 92], [']', 29, false, false, 93],
  ['^', 30, true, true, 94], ['_', 31, false, true, 95], ['Backspace', 127, false, false, 56],
];
for (const [name, code, expected, altExpected, base] of controlRows) {
  const raw = String.fromCharCode(code);
  const variants = [
    ['単独', raw, expected], ['Alt', '\x1b' + raw, altExpected],
    ['kitty単独', `\x1b[${code}u`, expected], ['kitty Alt', `\x1b[${code};3u`, altExpected],
    ['modify単独', `\x1b[27;1;${code}~`, expected], ['modify Alt', `\x1b[27;3;${code}~`, altExpected],
  ];
  for (const mod of [5, 6, 7, 8]) {
    variants.push([`kitty Ctrl修飾${mod}`, `\x1b[${base};${mod}u`, mod >= 7 ? altExpected : expected]);
    variants.push([`modify Ctrl修飾${mod}`, `\x1b[27;${mod};${base}~`, mod >= 7 ? altExpected : expected]);
  }
  for (const [form, data, answer] of variants) test(`分類表 Ctrl+${name} / ${form}`, () => {
    assert.equal(require('../utils/terminalUserInput').isSubmitTerminalInput(data), answer, JSON.stringify(data));
  });
}

// Alt+印字文字は、Readlineに編集の割り当てがあるものだけ除外する。
for (let code = 32; code <= 126; code++) {
  const ch = String.fromCharCode(code);
  const expected = !' bcdflnprtuy0123456789-.&*<=>?~\\_'.includes(ch.toLowerCase());
  for (const data of ['\x1b' + ch, `\x1b[${code};3u`, `\x1b[27;3;${code}~`]) {
    test(`分類表 Alt印字文字 ${JSON.stringify(data)}`, () => {
      assert.equal(require('../utils/terminalUserInput').isSubmitTerminalInput(data), expected);
    });
  }
}

// 移動・編集キーは修飾を変えても回答にはならない。
for (const mod of [1, 2, 3, 4, 5, 6, 7, 8]) {
  const suffix = mod === 1 ? '' : `;${mod}`;
  const keys = [
    ...[...'ABCDHF'].map(key => `\x1b[1${suffix}${key}`),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(key => `\x1b[${key}${suffix}~`),
    `\x1b[1;${mod}Z`, `\x1b[9;${mod}u`, `\x1b[127;${mod}u`,
    ...Array.from({ length: 12 }, (_, i) => `\x1b[${57346 + i};${mod}u`),
    ...Array.from({ length: 11 }, (_, i) => `\x1b[${57417 + i};${mod}u`),
  ];
  for (const data of keys) test(`分類表 移動・編集 ${JSON.stringify(data)}`, () => {
    assert.equal(require('../utils/terminalUserInput').isSubmitTerminalInput(data), false);
  });
}

for (const [data, expected, kind] of [
  ...['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD', '\x1bOH', '\x1bOF', '\x1b[Z', '\x1b\x1b[Z'].map(x => [x, false]),
  ...['\x1b\r', '\x1b\n', '\x1b[13;3u', '\x1b[13;4u', '\x1b[13;6u', '\x1b[27;3;13~', '\x1b[27;4;13~'].map(x => [x, false]),
  ...['\x1b[13;5u', '\x1b[13;65u', '\x1b[13::13;1:2u', '\x1b[57414u', '\x1b[27;5;13~'].map(x => [x, true]),
  ['\x1b[57344u', true], ['\x1b[57344;3u', false], ['\x1b[57345u', true], ['\x1b[57345;2u', false],
  ['\x1b[57345;3u', false], ['\x1b[57345;5u', true],
  ['\x1b[13;1:3u', false], ['\x1b[99;5:3u', false], ['\x1b[13;3:2u', false],
  ['\x1b[119:87:119;5:2u', false], ['\x1b[97;1;97u', false],
  ['\x1b[49u', true], ['\x1b[121;2;89u', true], ['\x1b[110u', true],
  ['\x1b[97u', false], ['\x1b[127;5:2u', false], ['\x1b[27;5;95~', false],
  ['\x7f\x7f\x7f', false], ['a\x7f', false], ['\x7fa', false],
  ['a\x17', false], ['\x1b[I\x7f', false], ['\x1b[0n\x1b[I\x7f', false],
  ['a\r', true], ['\r\x7f', true], ['\x7f\r', true], ['a\n', true],
  ['\x1b[13;2u\r', true], ['\x1b\r\r', true], ['\x7f\x1b[13u', true],
  ['\x1b[200~一\r\n二\x03\x04\x1b[201~', false],
  ['a\x1b[200~一\r二\x1b[201~\x7f', false],
  ['\x1b[200~一\r二\x1b[201~\x1b[200~三\n四\x1b[201~', false],
  ['\x1b[200~一\r二', false],
  ['\x1b[200~一\r二\x1b[201~\r', true], ['\r\x1b[200~一\r二\x1b[201~', true],
  ['\x1b[200~一\r二\x1b[201~\r', true, 'paste'],
  ['\x1b[200~一\r二\x1b[201~', false, 'paste'],
  ['\x1b[200~1\x1b[201~', false, 'paste'],
  ['一\r二', true, 'paste'], ['一\n二', true, 'paste'], ['1', false, 'paste'],
  ['\x1b[15~', true], ['\x1bOP', true], ['\x1b[999u', false], ['\x1b[999;5u', true],
  ['\x1b[99z', true], ['\x1b[', true], ['\x1b[27;5;', true],
  [undefined, false], [null, false], [12, true], ['', false],
]) test(`分類表 複合・経路 ${JSON.stringify(data)} / ${kind}`, () => {
  assert.equal(require('../utils/terminalUserInput').isSubmitTerminalInput(data, { kind }), expected);
});
