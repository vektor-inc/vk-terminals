'use strict';
// 常駐へ送った文の応答を待つ間の扱い（#827）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPendingTurns, TURN_LIMIT_MS, TURN_TOTAL_LIMIT_MS } = require('../utils/residentPendingTurn');

function setup() {
  const state = { now: 1000, done: false };
  const turns = createPendingTurns({ now: () => state.now, observe: () => () => state.done });
  const entry = { token: 'first', record: {} };
  return { state, turns, entry, submit: () => turns.prepare(entry, '依頼')() };
}

test('送る準備をしただけ（Enter を書いていない）では、応答を待たない', () => {
  const f = setup();
  f.turns.prepare(f.entry, '依頼');
  assert.equal(f.turns.pending(f.entry), false);
});

const RELEASES = {
  '応答の完了を確かめた': f => { f.state.done = true; },
  '起動（持ち主のトークン）が変わった': f => { f.entry.token = 'second'; },
  '送信からの上限を超えた': f => { f.state.now += TURN_LIMIT_MS; },
};
for (const [label, release] of Object.entries(RELEASES)) {
  test(`${label}ら、待つのをやめる`, () => {
    const f = setup();
    f.submit();
    assert.equal(f.turns.pending(f.entry), true);
    release(f);
    assert.equal(f.turns.pending(f.entry), false);
  });
}

test('完了を確かめないまま送信が続いても、最初の送信からの上限で待つのをやめる', () => {
  const f = setup();
  const start = f.state.now;
  const step = TURN_LIMIT_MS - 1;
  f.submit();
  while (f.state.now + step < start + TURN_TOTAL_LIMIT_MS) {
    f.state.now += step;
    f.submit();
    assert.equal(f.turns.pending(f.entry), true);
  }
  f.state.now = start + TURN_TOTAL_LIMIT_MS;
  assert.equal(f.turns.pending(f.entry), false);
});

test('前の応答の完了を確かめたあとの送信は、上限を数え直す', () => {
  const f = setup();
  f.submit();
  f.state.done = true;
  f.turns.pending(f.entry);
  f.state.done = false;
  f.state.now += TURN_TOTAL_LIMIT_MS;
  f.submit();
  assert.equal(f.turns.pending(f.entry), true);
});

test('完了の確認で例外が出ても、上限までは待つ', t => {
  t.mock.method(console, 'warn', () => {});
  const turns = createPendingTurns({ now: () => 0, observe: () => () => { throw new Error('unreadable'); } });
  const entry = { token: 'first', record: {} };
  turns.prepare(entry, '依頼')();
  assert.equal(turns.pending(entry), true);
});

