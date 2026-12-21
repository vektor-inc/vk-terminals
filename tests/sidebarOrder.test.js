'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { read, write, merge, move } = require('../utils/sidebarOrder');

test('未保存は既定順、新要素は直前の既定要素の後へ入る', () => {
  assert.deepEqual(merge([], ['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(merge(['c', 'a', 'missing'], ['a', 'b', 'c']), ['c', 'a', 'b', 'missing']);
});
test('非表示要素を保存位置に残して表示中の隣と交換する', () => {
  const order = ['task', 'hidden', 'settings', 'addon'];
  assert.deepEqual(move(order, ['task', 'settings', 'addon'], 'task', 1), ['settings', 'hidden', 'task', 'addon']);
  assert.deepEqual(order, ['task', 'hidden', 'settings', 'addon']);
  assert.deepEqual(move(order, ['task', 'addon'], 'task', -1), order);
  assert.deepEqual(move(order, ['task', 'addon'], 'addon', 1), order);
});
test('使用量の固定領域だけを交換し、不在 ID も保持する', () => {
  assert.deepEqual(move(['task', 'claude', 'gone', 'codex'], ['claude', 'codex'], 'codex', -1), ['task', 'codex', 'gone', 'claude']);
});
test('壊れた保存、重複、不正型、保存領域の例外を処理する', () => {
  for (const value of ['oops', '{}', 'null']) assert.deepEqual(read({ getItem: () => value }), []);
  assert.deepEqual(read({ getItem: () => '["a","a",null,"b"]' }), ['a', 'b']);
  const storage = { getItem() { throw Error('blocked'); }, setItem() { throw Error('full'); } };
  assert.deepEqual(read(storage), []);
  assert.equal(write(['a'], storage), false);
  let stored;
  assert.equal(write(['a'], { setItem(key, value) { stored = value; } }), true);
  assert.equal(stored, '["a"]');
});
