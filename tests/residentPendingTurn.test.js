'use strict';
// 常駐へ送った文の応答を待つ間の扱い（#827）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPendingTurns, createTurnObserver, TURN_LIMIT_MS, TURN_TOTAL_LIMIT_MS } = require('../utils/residentPendingTurn');
const { createResponseReader } = require('../utils/residentRoomNoReply');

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

// 実物の読み取りで、会話の記録から完了を確かめる。
const CONVERSATION = '00000000-0000-4000-8000-000000000001';
const SENT = '【相談ルームからの通知】\nスレッド ID: x\n確認してください';
const TRANSCRIPTS = {
  claude: {
    file: directory => path.join(directory, 'projects', 'p', `${CONVERSATION}.jsonl`),
    start: [{ type: 'user', uuid: 'u1', message: { role: 'user', content: SENT } }],
    working: [{ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { id: 'm1', content: [{ type: 'tool_use', id: 't', name: 'x', input: {} }], stop_reason: 'tool_use' } }],
    done: [{ type: 'assistant', uuid: 'a2', parentUuid: 'a1', message: { id: 'm2', content: [{ type: 'text', text: '確認しました' }], stop_reason: 'end_turn' } }],
  },
  codex: {
    file: directory => path.join(directory, '2026', '12', '20', `rollout-2026-12-20T00-00-00-${CONVERSATION}.jsonl`),
    start: [{ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: SENT }] } }],
    working: [{ type: 'event_msg', payload: { type: 'agent_message', message: '調べています' } }],
    done: [{ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: '確認しました' } }],
  },
};
for (const [engine, transcript] of Object.entries(TRANSCRIPTS)) {
  test(`${engine}: 送った文のターンが終わるまで、完了にしない`, t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-turn-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = transcript.file(directory);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    const append = rows => fs.appendFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''));
    const reader = createResponseReader({ claudeDir: () => directory, codexDir: () => directory });
    const completed = createTurnObserver(reader)({ engine, conversationId: CONVERSATION }, SENT);
    const twice = () => { completed(); return completed(); };
    assert.equal(twice(), false, '記録に現れる前');
    append(transcript.start);
    append(transcript.working);
    assert.equal(twice(), false, '処理中');
    append(transcript.done);
    assert.equal(twice(), true);
  });
}
