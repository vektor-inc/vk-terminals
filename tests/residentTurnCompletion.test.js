'use strict';
// 常駐へ送った文のターンが終わったかを、会話の記録の並びごとに確かめる（#827）。
// 表の expected は起動し直しの側の判定（wait: 待つ / release: 待ちを解く）。watcher は、同じ並びを返事の見張り（residentRoomNoReply）が読んだときの状態。
// 見張りは「返事の本文があるか」を見るため、続きがありうる並びでも missing にする。起動し直しは CLI を終了するので、終わったと言い切れる行がある場合だけ解く。
// 解くのは、今回送った文を受理したターンを一意に確定でき、そのターンの完了を読めた場合だけ。ほかは上限まで待つ。
// 各並びは、追記をまとめて読む場合と、1 行ずつ読む場合の両方で確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPendingTurns } = require('../utils/residentPendingTurn');
const { createTurnObserver } = require('../utils/residentTurnScan');
const { createScan, feed, finishScan } = require('../utils/residentRoomNoReply');

const CONVERSATION = '00000000-0000-4000-8000-000000000001';
const THREAD = '00000000-0000-4000-8000-000000000786';
const NONCE = '123456abcdef';
// 相談ルームが届ける文の形（本文の区切りに、送信ごとの識別子が入る）。
const ROOM = `【相談ルームからの新着】\nスレッド ID: ${THREAD}\n<<<本文 ${NONCE}\n確認してください\n本文 ${NONCE}>>>`;
const PLAIN = '続けてください';
const OTHER_NONCE = 'fedcba654321';
const OTHER_ROOM = ROOM.split(NONCE).join(OTHER_NONCE);

// Claude Code の行。uuid と parentUuid で、入力から続く 1 本の系列を表す。
const user = (uuid, text, parentUuid = null, extra = {}) => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content: text }, ...extra });
const say = (uuid, parentUuid, stop = 'end_turn', id = uuid) => ({ type: 'assistant', uuid, parentUuid, message: { id, stop_reason: stop,
  content: stop === 'tool_use' ? [{ type: 'tool_use', id: `t-${uuid}`, name: 'x', input: {} }] : [{ type: 'text', text: '応答' }] } });
const result = (uuid, parentUuid) => user(uuid, [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }], parentUuid);
const hook = (uuid, parentUuid) => ({ type: 'attachment', uuid, parentUuid, attachment: { type: 'hook_success' } });
const system = (subtype, uuid, parentUuid) => ({ type: 'system', subtype, uuid, parentUuid });
const queued = (uuid, parentUuid, prompt) => ({ type: 'attachment', uuid, parentUuid, attachment: { type: 'queued_command', prompt } });

const queuedNotice = (uuid, parentUuid) => ({ type: 'attachment', uuid, parentUuid, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: '通知' } });
const input = user('u', ROOM);
const answered = [input, say('a', 'u')];
const hooks = [hook('h', 'a'), system('stop_hook_summary', 's', 'h')];
const finished = system('turn_duration', 'd', 'a');

// steps は、Enter のあとに順に追記する行のまとまり。最後のまとまりより前は、どれも「待つ」。
const CLAUDE = [
  { name: '正常に終わった', steps: [[input], [say('a', 'u')], [finished]], expected: 'release', watcher: 'missing' },
  { name: 'Stop フックのあとに完了の行', steps: [answered, hooks, [system('turn_duration', 'd', 's')]], expected: 'release', watcher: 'missing' },
  { name: '終了の行のあと、完了の行が無い', steps: [answered], expected: 'wait', watcher: 'missing' },
  { name: 'Stop フックのあと、完了の行が無い（続きがありうる）', steps: [answered, hooks], expected: 'wait', watcher: 'missing' },
  { name: 'フックの行が遅れて追記され、応答が続く', steps: [answered, hooks, [say('b', 's', 'tool_use')]], expected: 'wait', watcher: 'watching' },
  { name: '続いた応答が終わって完了の行', steps: [answered, hooks, [say('b', 's', 'tool_use'), result('r', 'b'), say('c', 'r')], [system('turn_duration', 'd', 'c')]], expected: 'release', watcher: 'missing' },
  { name: '完了の行のあとに自動の続きがある', steps: [[...answered, finished, user('m', 'hook feedback', 'd', { isMeta: true })]], expected: 'wait', watcher: 'missing' },
  { name: '完了の行が無いまま次の入力', steps: [answered, [user('n', '別の依頼', 'a')]], expected: 'wait', watcher: 'missing' },
  { name: 'ツールの実行中', steps: [[input, say('a', 'u', 'tool_use')]], expected: 'wait', watcher: 'watching' },
  { name: '実行中の中断', steps: [[input, say('a', 'u', 'tool_use'), user('i', '[Request interrupted by user]', 'a')]], expected: 'wait', watcher: 'unknown' },
  { name: '会話の圧縮', steps: [[input, system('compact_boundary', 'k', 'u'), say('a', 'k'), finished]], expected: 'wait', watcher: 'unknown' },
  { name: '終了の行のあとの API エラー', steps: [[...answered, system('api_error', 'e', 'a'), system('turn_duration', 'd', 'e')]], expected: 'wait', watcher: 'watching' },
  { name: 'サブ系列の応答と完了の行', steps: [[input, { ...say('a', 'u'), isSidechain: true }, { ...finished, isSidechain: true }]], expected: 'wait', watcher: 'watching' },
  { name: '系列につながらない完了の行', steps: [[...answered, system('turn_duration', 'd', 'other')]], expected: 'wait', watcher: 'missing' },
  { name: '実行中の会話へ預けた入力', steps: [[say('p', 'old', 'tool_use'), queued('u', 'p', ROOM), say('a', 'u')], [finished]], expected: 'release', watcher: 'missing' },
  { name: '読めない行', steps: [['{broken', input, say('a', 'u'), finished]], expected: 'wait', watcher: null },
  // Enter を書くより前に記録された行は、送った文と同じでも対象にしない。
  { name: '同じ文の直前のターンが Enter の前に記録された', sent: PLAIN, before: [user('o', PLAIN), say('a', 'o'), system('turn_duration', 'd', 'a')], steps: [[user('n', PLAIN, 'd')]], expected: 'wait', watcher: null },
  { name: '送った文を一部に含む別の入力のターン', sent: PLAIN, steps: [[user('o', `${PLAIN}。詳しく`), say('a', 'o'), system('turn_duration', 'd', 'a')]], expected: 'wait', watcher: null },
  { name: '送った文と同じ入力のターン', sent: PLAIN, steps: [[user('u', PLAIN), say('a', 'u')], [finished]], expected: 'release', watcher: null },
  // 完了の行の前後に、同じ系列の自動の入力がある。自動の入力のあとは、新しい終了の行と完了の行を待つ。
  { name: '完了の行のあとの自動の入力に、新しい終了の行が無い', steps: [[...answered, finished, user('m', 'hook feedback', 'd', { isMeta: true }), system('turn_duration', 'd2', 'm')]], expected: 'wait', watcher: 'missing' },
  { name: '完了の行のあとの自動の入力に、新しい終了の行と完了の行がある', steps: [[...answered, finished, user('m', 'hook feedback', 'd', { isMeta: true }), say('b', 'm'), system('turn_duration', 'd2', 'b')]], expected: 'release', watcher: 'missing' },
  { name: '完了の行のあとの自動の通知に、新しい終了の行が無い', steps: [[...answered, finished, queuedNotice('q', 'd'), system('turn_duration', 'd2', 'q')]], expected: 'wait', watcher: 'missing' },
  { name: '終了の行と完了の行の間に自動の入力があり、新しい終了の行が無い', steps: [[...answered, user('m', 'hook feedback', 'a', { isMeta: true }), system('turn_duration', 'd', 'm')]], expected: 'wait', watcher: 'missing' },
  { name: '識別子を含む文を画面から送り、同じ識別子を含む別の入力がある', sent: `これは何ですか ${ROOM}`, nonce: null, steps: [[...answered, finished]], expected: 'wait', watcher: null },
  // 同じ文の連続送信。previous は 1 回目の送信と、そのあと今回の Enter より前に記録された行。
  { name: '同じ文の前の送信が、今回の Enter の前に完了まで記録された', sent: PLAIN, previous: { sent: PLAIN, rows: [user('o', PLAIN), say('a', 'o'), system('turn_duration', 'd', 'a')] },
    steps: [[user('n', PLAIN, 'd'), say('b', 'n')], [system('turn_duration', 'd2', 'b')]], expected: 'release', watcher: null },
  { name: '同じ文の前の送信が、今回の Enter のあとに記録された', sent: PLAIN, previous: { sent: PLAIN, rows: [] },
    steps: [[user('o', PLAIN), say('a', 'o'), system('turn_duration', 'd', 'a')], [user('n', PLAIN, 'd'), say('b', 'n'), system('turn_duration', 'd2', 'b')]], expected: 'wait', watcher: null },
  { name: '同じ文の前の送信は入力だけが今回の Enter の前で、完了はあと', sent: PLAIN, previous: { sent: PLAIN, rows: [user('o', PLAIN)] },
    steps: [[say('a', 'o'), system('turn_duration', 'd', 'a')], [user('n', PLAIN, 'd'), say('b', 'n')], [system('turn_duration', 'd2', 'b')]], expected: 'release', watcher: null },
  { name: '違う文の前の送信が、今回の Enter のあとに記録された', sent: PLAIN, previous: { sent: '別の依頼', rows: [] },
    steps: [[user('o', '別の依頼'), say('a', 'o'), system('turn_duration', 'd', 'a')], [user('n', PLAIN, 'd'), say('b', 'n'), system('turn_duration', 'd2', 'b')]], expected: 'release', watcher: null },
  { name: '相談ルームの前の配達が、今回の Enter のあとに記録された', previous: { sent: OTHER_ROOM, nonce: OTHER_NONCE, rows: [] },
    steps: [[user('o', OTHER_ROOM), say('a', 'o'), system('turn_duration', 'd', 'a')], [user('u', ROOM, 'd'), say('b', 'u'), system('turn_duration', 'd2', 'b')]], expected: 'release', watcher: null },
];

const started = turn => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } });
const asked = text => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const completed = (turn, extra = {}) => ({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turn, last_agent_message: '応答', ...extra } });
const note = { type: 'event_msg', payload: { type: 'agent_message', message: '調べています' } };
const aborted = { type: 'event_msg', payload: { type: 'turn_aborted' } };

const CODEX = [
  { name: '正常に終わった', steps: [[started('t1'), asked(ROOM)], [note], [completed('t1')]], expected: 'release', watcher: 'missing' },
  { name: '処理中', steps: [[started('t1'), asked(ROOM), note]], expected: 'wait', watcher: 'watching' },
  { name: '直前のターンの完了があとから追記された', sent: PLAIN, steps: [[started('t0'), asked(`${PLAIN}。詳しく`), completed('t0')], [started('t1'), asked(PLAIN)]], expected: 'wait', watcher: null },
  { name: '別のターンの完了', steps: [[started('t1'), asked(ROOM), completed('t0')]], expected: 'wait', watcher: 'watching' },
  { name: '開始の行が Enter より前（実行中のターンへの差し込み）', before: [started('t0')], steps: [[asked(ROOM), completed('t0')]], expected: 'wait', watcher: 'watching' },
  { name: '実行中の中断', steps: [[started('t1'), asked(ROOM), aborted]], expected: 'wait', watcher: 'unknown' },
  { name: '失敗した完了', steps: [[started('t1'), asked(ROOM), completed('t1', { error: 'failed' })]], expected: 'wait', watcher: 'unknown' },
  { name: '圧縮をはさんで完了', steps: [[started('t1'), asked(ROOM), { type: 'compacted', payload: {} }], [completed('t1')]], expected: 'release', watcher: 'missing' },
  { name: '完了しないまま次のターン', steps: [[started('t1'), asked(ROOM), started('t2'), completed('t2')]], expected: 'wait', watcher: 'unknown' },
  { name: '読めない行', steps: [['{broken', started('t1'), asked(ROOM), completed('t1')]], expected: 'wait', watcher: null },
  { name: '同じ文の前の送信が、今回の Enter の前に完了まで記録された', sent: PLAIN, previous: { sent: PLAIN, rows: [started('t0'), asked(PLAIN), completed('t0')] },
    steps: [[started('t1'), asked(PLAIN)], [completed('t1')]], expected: 'release', watcher: null },
  { name: '同じ文の前の送信が、今回の Enter のあとに記録された', sent: PLAIN, previous: { sent: PLAIN, rows: [] },
    steps: [[started('t0'), asked(PLAIN), completed('t0')], [started('t1'), asked(PLAIN), completed('t1')]], expected: 'wait', watcher: null },
  { name: '相談ルームの前の配達が、今回の Enter のあとに記録された', previous: { sent: OTHER_ROOM, nonce: OTHER_NONCE, rows: [] },
    steps: [[started('t0'), asked(OTHER_ROOM), completed('t0')], [started('t1'), asked(ROOM), completed('t1')]], expected: 'release', watcher: null },
];

const FILES = {
  claude: directory => path.join(directory, 'projects', 'p', `${CONVERSATION}.jsonl`),
  codex: directory => path.join(directory, '2026', '12', '20', `rollout-2026-12-20T00-00-00-${CONVERSATION}.jsonl`),
};
const text = row => (typeof row === 'string' ? row : JSON.stringify(row)) + '\n';

function harness(t, engine, { create = true, stepBytes } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-turn-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = FILES[engine](directory);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (create) fs.writeFileSync(file, '');
  const turns = createPendingTurns({ observe: createTurnObserver({ claudeDir: () => directory, codexDir: () => directory, ...(stepBytes ? { stepBytes } : {}) }), now: () => 0 });
  const entry = { token: 'first', record: { engine, conversationId: CONVERSATION } };
  const append = rows => fs.appendFileSync(file, rows.map(text).join(''));
  // 追記を読み切るまで、何周期か確かめる。
  const waiting = () => {
    const polls = 3 + (stepBytes && fs.existsSync(file) ? Math.ceil(fs.statSync(file).size / stepBytes) : 0);
    let result = true;
    for (let i = 0; i < polls; i++) result = turns.pending(entry);
    return result;
  };
  // 相談ルームの文は、送信元が識別子を渡す。
  const submit = (sent = ROOM, nonce = sent === ROOM ? NONCE : null) => turns.prepare(entry, sent, nonce);
  return { file, directory, turns, entry, append, waiting, submit };
}

// 1 回の確認で読む量。64 は、どの行よりも短い。
const READS = { 'まとめて読む': undefined, '1 行ずつ読む': 64 };
for (const [engine, cases] of Object.entries({ claude: CLAUDE, codex: CODEX })) {
  for (const row of cases) {
    for (const [read, stepBytes] of Object.entries(READS)) {
      test(`${engine}: ${row.name}は、${row.expected === 'release' ? '待ちを解く' : '待つ'}（${read}）`, t => {
        const f = harness(t, engine, { stepBytes });
        if (row.previous) {
          f.submit(row.previous.sent, row.previous.nonce ?? null)();
          f.append(row.previous.rows);
          f.waiting(); // 次の送信までの周期の確認。
        }
        const submit = f.submit(row.sent || ROOM, row.nonce === null ? null : undefined);
        if (row.before) f.append(row.before); // 送る準備のあと、Enter を書くまでに記録された行。
        submit();
        assert.equal(f.waiting(), true, '記録に現れる前');
        row.steps.forEach((rows, index) => {
          f.append(rows);
          const last = index === row.steps.length - 1;
          assert.equal(f.waiting(), !(last && row.expected === 'release'), `${index + 1} 回目の追記のあと`);
        });
      });
    }

    if (row.watcher) {
      test(`${engine}: 返事の見張りは、${row.name}の並びを ${row.watcher} にする`, () => {
        const scan = createScan(engine);
        row.steps.flat().forEach(entry => feed(scan, entry, { nonce: NONCE }, THREAD));
        finishScan(scan);
        assert.equal(scan.state, row.watcher);
      });
    }
  }
}

test('記録を読めないときは待つ', t => {
  const missing = harness(t, 'claude', { create: false });
  missing.submit()();
  assert.equal(missing.waiting(), true, '記録が無い');
  const linked = harness(t, 'claude', { create: false });
  const target = path.join(linked.directory, 'target');
  fs.writeFileSync(target, [input, say('a', 'u'), finished].map(text).join(''));
  fs.symlinkSync(target, linked.file);
  linked.submit()();
  assert.equal(linked.waiting(), true, 'リンク');
  const unknown = harness(t, 'codex');
  unknown.entry.record.conversationId = null;
  unknown.submit()();
  unknown.append([started('t1'), asked(ROOM), completed('t1')]);
  assert.equal(unknown.waiting(), true, '会話 ID が分からない');
});

test('新しい会話で、記録のファイルが Enter のあとに作られても読む', t => {
  const f = harness(t, 'claude', { create: false });
  f.submit()();
  f.append([input, say('a', 'u'), finished]);
  assert.equal(f.waiting(), false);
});

test('行の途中で Enter を書いたときは、その行を飛ばして読む', t => {
  const f = harness(t, 'claude');
  const old = text(user('o', '前の入力'));
  fs.appendFileSync(f.file, old.slice(0, 10));
  f.submit()();
  fs.appendFileSync(f.file, old.slice(10));
  f.append([input, say('a', 'u'), finished]);
  assert.equal(f.waiting(), false);
});

test('会話 ID があとで分かる CLI は、識別子のある文だけを、記録の先頭から読む', t => {
  for (const [sent, waiting] of [[ROOM, false], [PLAIN, true]]) {
    const f = harness(t, 'codex');
    f.entry.record.conversationId = '';
    f.submit(sent, sent === ROOM ? NONCE : null)();
    f.append([started('t1'), asked(sent), completed('t1')]);
    assert.equal(f.waiting(), true, 'ID が分かる前');
    f.entry.record = { ...f.entry.record, conversationId: CONVERSATION };
    assert.equal(f.waiting(), waiting);
  }
});

test('1 回の確認で読み切れない追記は、続けて読む。途中の記録が置き換わったら待つ', t => {
  const long = say('x', 'u', 'tool_use');
  long.message.content[0].input = { text: 'a'.repeat(600 * 1024) };
  const f = harness(t, 'claude');
  f.submit()();
  f.append([input, long, say('a', 'x'), finished]);
  assert.equal(f.turns.pending(f.entry), true);
  assert.equal(f.waiting(), false);
  const replaced = harness(t, 'claude');
  replaced.submit()();
  replaced.append([input]);
  assert.equal(replaced.waiting(), true);
  fs.writeFileSync(`${replaced.file}.next`, [input, say('a', 'u'), finished].map(text).join(''));
  fs.renameSync(`${replaced.file}.next`, replaced.file);
  assert.equal(replaced.waiting(), true);
});

test('同じ文の送信が重なったあとは、同じ起動の間は区別できないため待つ。起動が変われば確かめ直す', t => {
  const f = harness(t, 'claude');
  f.submit(PLAIN)();
  f.submit(PLAIN)();
  f.append([user('o', PLAIN), say('a', 'o'), system('turn_duration', 'd', 'a'), user('n', PLAIN, 'd'), say('b', 'n'), system('turn_duration', 'd2', 'b')]);
  assert.equal(f.waiting(), true);
  f.submit(PLAIN)();
  f.append([user('m', PLAIN, 'd2'), say('c', 'm'), system('turn_duration', 'd3', 'c')]);
  assert.equal(f.waiting(), true, '3 回目');
  f.entry.token = 'second';
  f.submit(PLAIN)();
  f.append([user('l', PLAIN, 'd3'), say('e', 'l'), system('turn_duration', 'd4', 'e')]);
  assert.equal(f.waiting(), false);
});
