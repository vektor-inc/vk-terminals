'use strict';
// 常駐へ最後に文を送ってから 10 分間は、起動し直しを始めない（#827）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPendingTurns, TURN_LIMIT_MS } = require('../utils/residentPendingTurn');

function setup() {
  const state = { now: 1000 };
  const turns = createPendingTurns({ now: () => state.now });
  const entry = { token: 'first' };
  return { state, turns, entry, submit: () => turns.prepare(entry)() };
}

test('送る準備をしただけ（Enter を書いていない）では、待たない', () => {
  const f = setup();
  f.turns.prepare(f.entry);
  assert.equal(f.turns.pending(f.entry), false);
});

test('送ってから 10 分たつまで待つ', () => {
  const f = setup();
  assert.equal(TURN_LIMIT_MS, 10 * 60_000);
  f.submit();
  f.state.now += TURN_LIMIT_MS - 1;
  assert.equal(f.turns.pending(f.entry), true);
  f.state.now += 1;
  assert.equal(f.turns.pending(f.entry), false);
});

test('続けて送ると、最後の送信から数える。合計の上限は無い', () => {
  const f = setup();
  for (let i = 0; i < 12; i++) {
    f.submit();
    f.state.now += TURN_LIMIT_MS - 1;
    assert.equal(f.turns.pending(f.entry), true, `${i + 1} 回目`);
  }
});

test('起動（持ち主のトークン）が変わったら、忘れる', () => {
  const f = setup();
  f.submit();
  f.entry.token = 'second';
  assert.equal(f.turns.pending(f.entry), false);
  f.entry.token = 'first';
  assert.equal(f.turns.pending(f.entry), false);
});
