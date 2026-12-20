'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createInputReader } = require('./e2e/helpers/resident-room-cli');

// 相談ルームの偽 CLI の入力の読み取り。貼り付けの印や多バイト文字が、チャンクの途中で分かれても読めること。
const START = '\x1b[200~';
const END = '\x1b[201~';
const body = '調査をお願いします。\n結果を教えてください。😀';
const stream = Buffer.from(`${START}${body}${END}\r`);

function read(chunks) {
  const events = [];
  const feed = createInputReader({ onPaste: text => events.push({ paste: text }), onKey: ch => events.push({ key: ch }) });
  for (const chunk of chunks) feed(chunk);
  return events;
}
const expected = [{ paste: body }, { key: '\r' }];

test('貼り付けの本文と Enter は、どのバイトの位置で 2 つに分かれても、元の本文が 1 回だけ読める', () => {
  for (let at = 1; at < stream.length; at += 1) assert.deepEqual(read([stream.subarray(0, at), stream.subarray(at)]), expected, `${at} バイト目で分割`);
});

test('1 バイトずつ届いても、元の本文が 1 回だけ読める（印の各バイト・日本語の文字の途中を含む）', () => {
  assert.deepEqual(read([...stream].map(byte => Buffer.from([byte]))), expected);
});

test('3 つに分かれる（印の途中と本文の途中）場合も読める', () => {
  for (let first = 1; first < stream.length - 1; first += 3) for (let second = first + 1; second < stream.length; second += 4) {
    assert.deepEqual(read([stream.subarray(0, first), stream.subarray(first, second), stream.subarray(second)]), expected, `${first}/${second}`);
  }
});

test('貼り付けの前の文字は、キーとして順に読める。分割の位置によらない', () => {
  const data = Buffer.from(`あa${START}x${END}`);
  for (let at = 1; at < data.length; at += 1) assert.deepEqual(read([data.subarray(0, at), data.subarray(at)]), [{ key: 'あ' }, { key: 'a' }, { paste: 'x' }], `${at}`);
});

test('印に見えて違う並び（Esc だけ・矢印キー・途中までの印）は、持ち越したままにせず、次の入力でふつうのキーとして流す', () => {
  assert.deepEqual(read(['\x1b', 'a']), [{ key: '\x1b' }, { key: 'a' }], 'Esc のあとに別の文字');
  assert.deepEqual(read(['\x1b[', 'A']), [{ key: '\x1b' }, { key: '[' }, { key: 'A' }], '矢印キーが分かれて届く');
  assert.deepEqual(read(['\x1b[A']), [{ key: '\x1b' }, { key: '[' }, { key: 'A' }], '矢印キーがまとまって届く');
  assert.deepEqual(read(['\x1b[20', '1~x\r']), [{ key: '\x1b' }, { key: '[' }, { key: '2' }, { key: '0' }, { key: '1' }, { key: '~' }, { key: 'x' }, { key: '\r' }], '開始の印ではない 201~');
  assert.deepEqual(read(['\x1b', '\r']), [{ key: '\x1b' }, { key: '\r' }], 'Esc のあとの Enter も止まらない');
  assert.deepEqual(read(['\x1b', START + 'x' + END]), [{ key: '\x1b' }, { paste: 'x' }], 'Esc のあとの貼り付け');
});

test('貼り付けの本文に、終了の印に見えて違う並びがあっても、本文として残る', () => {
  assert.deepEqual(read([`${START}a\x1b[20`, `0b${END}`]), [{ paste: 'a\x1b[200b' }]);
  assert.deepEqual(read([`${START}a\x1b`, `[Ab${END}`]), [{ paste: 'a\x1b[Ab' }]);
});
