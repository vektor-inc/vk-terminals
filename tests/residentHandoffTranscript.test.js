'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const t = require('../utils/residentHandoffTranscript');

const ID = '11111111-1111-4111-8111-111111111111';
const line = value => JSON.stringify(value) + '\n';
const claude = text => line({ type: 'assistant', message: { content: [{ type: 'text', text }], usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 70 } } });
const codex = text => line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });

test('要点は、依頼ごとの識別子で囲まれた返答だけから、新しい返答を優先して取り出す', () => {
  const body = ['古い', `前置き\n${t.BEGIN('req')}\n決まったこと\n${t.END('req')}\n後ろ`, `${t.BEGIN('other')}別の依頼${t.END('other')}`];
  assert.deepEqual(t.extractSummary(body, 'req'), { ok: true, text: '決まったこと' });
  assert.deepEqual(t.extractSummary(['古い', `${t.BEGIN('req')}旧${t.END('req')}`, `${t.BEGIN('req')}新${t.END('req')}`], 'req'), { ok: true, text: '新' });
});

test('囲みが欠けている・空・大きすぎる要点は失敗にする', () => {
  assert.deepEqual(t.extractSummary([`${t.BEGIN('r')}終わりが無い`], 'r'), { ok: false, reason: 'missing' });
  assert.deepEqual(t.extractSummary([`${t.END('r')} ${t.BEGIN('r')}`], 'r'), { ok: false, reason: 'missing' });
  assert.deepEqual(t.extractSummary([`${t.BEGIN('r')}  ${t.END('r')}`], 'r'), { ok: false, reason: 'missing' });
  assert.deepEqual(t.extractSummary([], 'r'), { ok: false, reason: 'missing' });
  assert.deepEqual(t.extractSummary([`${t.BEGIN('r')}${'あ'.repeat(10)}${t.END('r')}`], 'r', 20), { ok: false, reason: 'too-large' });
});

test('返答の文章だけを読み、利用者の発言（依頼文の中の囲み）・ツールの結果は要点にしない', () => {
  const user = line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `${t.BEGIN('r')}偽${t.END('r')}` }] } });
  assert.deepEqual(t.assistantTexts('claude', user + claude('こんにちは')), ['こんにちは']);
  const userCodex = line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x' }] } });
  assert.deepEqual(t.assistantTexts('codex', userCodex + codex('返答') + 'broken{'), ['返答']);
  assert.deepEqual(t.assistantTexts('codex', claude('Claude の形')), []);
});

test('使用量: Claude Code は最後の返答の入力 + キャッシュ、Codex は最後の token_count', () => {
  assert.equal(t.claudeLastTokens(claude('a') + claude('b')), 100);
  assert.equal(t.claudeLastTokens(line({ type: 'assistant', message: { content: [] } })), null);
  const count = (last, window) => line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: last }, model_context_window: window } } });
  assert.deepEqual(t.codexLastUsage(count(10, 100) + count(20, 100) + line({ type: 'event_msg', payload: { type: 'token_count', info: null } })), { lastTokens: 20, contextWindow: 100 });
  assert.equal(t.codexLastUsage(line({ type: 'event_msg', payload: { type: 'token_count', info: null } })), null);
});

test('完了印は、最終応答の末尾の行が完全に一致するときだけ確かめる（途中経過・引用・ツール呼び出し・利用者の発言・別の印では確定しない）', () => {
  const mark = '（引き継ぎ済み 1a2b3c4d）';
  const claude = text => line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '依頼' }] } }) + line({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
  const user = text => line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
  const toolUse = line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x' } }], stop_reason: 'tool_use' } });
  const toolResult = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
  assert.equal(t.finalAckSeen('claude', claude(`読みました\n${mark}`), mark), true);
  assert.equal(t.finalAckSeen('claude', claude(`読みました\n${mark}\n`), mark), true, '末尾の空行は無視する');
  assert.equal(t.finalAckSeen('claude', claude('要点を読み込みます'), mark), false, '読み取り前の途中経過');
  assert.equal(t.finalAckSeen('claude', claude('要点を読めませんでした'), mark), false, '読み取れなかった旨');
  assert.equal(t.finalAckSeen('claude', toolUse, mark), false, 'ツール呼び出しだけ');
  assert.equal(t.finalAckSeen('claude', line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: mark }] } }), mark), false, '思考だけ');
  assert.equal(t.finalAckSeen('claude', user(mark), mark), false, '利用者の発言');
  assert.equal(t.finalAckSeen('claude', claude('（引き継ぎ済み 00000000）'), mark), false, '別の依頼の印');
  assert.equal(t.finalAckSeen('claude', '', mark), false);
  // 途中経過が印を引用しただけ（そのあとツールを呼んで続く）の記録は、最終応答ではない。
  assert.equal(t.finalAckSeen('claude', claude(`次の印を書きます\n${mark}`) + toolUse + toolResult, mark), false, 'ツール呼び出しが続く途中の文章');
  assert.equal(t.finalAckSeen('claude', claude(`次の印を書きます\n${mark}`) + toolUse, mark), false);
  assert.equal(t.finalAckSeen('claude', claude(`印は ${mark} と書きます`), mark), false, '文中の言及');
  assert.equal(t.finalAckSeen('claude', claude(`${mark}\n以上です`), mark), false, '末尾の行が印ではない');
  assert.equal(t.finalAckSeen('claude', claude(`読みました\n ${mark}`), mark), false, '前後の空白を足した行は一致としない');
  // Codex: 最初のターンの終了（task_complete）の最後の返答だけを最終応答とする。
  const complete = text => line({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: text } });
  const phased = (text, phase) => line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] } });
  const begin = line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } });
  assert.equal(t.finalAckSeen('codex', begin + codex(`読みました\n${mark}`) + complete(`読みました\n${mark}`), mark), true);
  assert.equal(t.finalAckSeen('codex', begin + phased(`読みました\n${mark}`, 'final_answer'), mark), false, '終了（task_complete）が無い最終応答の候補は確定しない');
  assert.equal(t.finalAckSeen('codex', phased(`次に書く印です\n${mark}`, 'commentary'), mark), false, '途中経過（commentary）');
  assert.equal(t.finalAckSeen('codex', codex(`引用します\n${mark}`), mark), false, '終了の記録が無い返答');
  assert.equal(t.finalAckSeen('codex', begin + codex(`引用します\n${mark}`) + complete('作業しました'), mark), false, '最後の返答に印が無い');
});

test('記録のファイルは、末尾だけを・通常ファイルだけを読み、リンクは辿らない', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-'));
  try {
    const file = path.join(dir, 'a.jsonl');
    fs.writeFileSync(file, `${'x'.repeat(100)}\n${claude('末尾')}`);
    assert.ok(t.readTail(file, 50).includes('末尾') || t.readTail(file, 400).includes('末尾'));
    assert.equal(t.readTail(file, 20).includes('x'), false, '途中から始まる最初の行は捨てる');
    fs.symlinkSync(file, path.join(dir, 'link.jsonl'));
    assert.equal(t.readTail(path.join(dir, 'link.jsonl')), null);
    assert.equal(t.readTail(dir), null);
    assert.equal(t.readTail(path.join(dir, 'none.jsonl')), null);
    fs.mkdirSync(path.join(dir, 'projects', '-tmp-x'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'projects', '-tmp-x', `${ID}.jsonl`), '');
    const real = fs.realpathSync(dir); // 確かめた実体のパスを返す
    assert.equal(t.claudeTranscriptFile(dir, ID), path.join(real, 'projects', '-tmp-x', `${ID}.jsonl`));
    assert.equal(t.claudeTranscriptFile(dir, '../x'), null);
    const day = path.join(dir, 'sessions', '2026', '12', '19');
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-2026-12-19T10-00-00-${ID}.jsonl`), '');
    assert.equal(t.codexRolloutFile(path.join(dir, 'sessions'), ID), path.join(real, 'sessions', '2026', '12', '19', `rollout-2026-12-19T10-00-00-${ID}.jsonl`));
    assert.equal(t.codexRolloutFile(path.join(dir, 'sessions'), '22222222-2222-4222-8222-222222222222'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 3 回目の指摘（A3）: 最初のターンの終了と、その最終本文だけで判定する。
const MARK3 = '（引き継ぎ済み 1a2b3c4d）';
const userTurn = text => line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const claudeEnd = (text, extra = {}) => line({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text }], stop_reason: 'end_turn', ...extra } });
const claudeStreaming = text => line({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text }], stop_reason: null } });
const claudeToolUse = line({ type: 'assistant', message: { id: 't', content: [{ type: 'tool_use', name: 'Read', input: {} }], stop_reason: 'tool_use' } });
const claudeToolResult = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
const taskStarted = id => line({ type: 'event_msg', payload: { type: 'task_started', turn_id: id } });
const taskComplete = (id, text) => line({ type: 'event_msg', payload: { type: 'task_complete', turn_id: id, last_agent_message: text } });

test('A3: Claude Code は、ターンの終了を示す値（end_turn）がある本文だけを最終応答とし、書きかけ・ツール呼び出しが続きうる時点は確定しない', () => {
  assert.equal(t.finalAckSeen('claude', userTurn('依頼') + claudeEnd(`読みました\n${MARK3}`), MARK3), true);
  assert.equal(t.finalAckSeen('claude', userTurn('依頼') + claudeStreaming(`読みました\n${MARK3}`), MARK3), false, '終了を示す値が無い版・書きかけは確定しない');
  assert.equal(t.finalAckSeen('claude', userTurn('依頼') + line({ type: 'assistant', message: { content: [{ type: 'text', text: `読みました\n${MARK3}` }] } }), MARK3), false, 'stop_reason の無い記録');
  assert.equal(t.finalAckSeen('claude', userTurn('依頼') + claudeEnd(`印です\n${MARK3}`) + claudeToolUse, MARK3), false, '文章のあとにツール呼び出しが追記された');
});

test('A3: 最初のターンの最終本文だけを見る。後続のターンの印では確定しない（Claude Code・Codex）', () => {
  assert.equal(t.finalAckSeen('claude', userTurn('依頼') + claudeToolUse + claudeToolResult + claudeEnd('読めませんでした') + userTurn('次の話') + claudeEnd(`印\n${MARK3}`), MARK3), false, '後続のターンの印');
  assert.equal(t.finalAckSeen('claude', userTurn('依頼') + claudeToolUse + claudeToolResult + claudeEnd(`読みました\n${MARK3}`) + userTurn('次の話') + claudeEnd('はい'), MARK3), true, '最初のターンに印があれば、後続のターンがあっても確定する');
  const turn1 = taskStarted('t1') + taskComplete('t1', '読めませんでした');
  const turn2 = taskStarted('t2') + taskComplete('t2', `印\n${MARK3}`);
  assert.equal(t.finalAckSeen('codex', turn1 + turn2, MARK3), false, 'Codex の後続のターンの印');
  assert.equal(t.finalAckSeen('codex', taskStarted('t1') + taskComplete('t1', `読みました\n${MARK3}`) + turn2, MARK3), true);
  assert.equal(t.finalAckSeen('codex', taskStarted('t1') + codex(`印\n${MARK3}`), MARK3), false, '終了（task_complete）が無い最初のターン');
  assert.equal(t.finalAckSeen('codex', taskComplete('t1', `印\n${MARK3}`), MARK3), false, '開始の記録が無い版は確定しない側へ倒す');
});

test('A13: 開いた会話の記録は、所有者に加えて、ほかの利用者が書き込める権限が無いことも確かめる', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-perm-'));
  try {
    const file = path.join(dir, 'a.jsonl');
    fs.writeFileSync(file, claude('本文'), { mode: 0o600 });
    assert.ok(t.readTail(file).includes('本文'));
    fs.chmodSync(file, 0o666);
    assert.equal(t.readTail(file), null, 'ほかの利用者が書き込める記録は読まない');
    fs.chmodSync(file, 0o620);
    assert.equal(t.readTail(file), null, 'グループが書き込める記録も読まない');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- 4 回目の指摘（A3）: Codex は空でない turn_id の完全一致と、エラーの無い完了だけ。読み取りは先頭から行単位で、上限は明示的に扱う ----
const taskCompleteWith = (id, text, extra = {}) => line({ type: 'event_msg', payload: { type: 'task_complete', turn_id: id, last_agent_message: text, ...extra } });
test('A3（4 回目）: Codex は、最初の task_started に空でない turn_id が無い記録・完了にエラーがある記録・別の turn_id の完了では確定しない', () => {
  const started = line({ type: 'event_msg', payload: { type: 'task_started' } });
  assert.equal(t.finalAckSeen('codex', started + taskCompleteWith('t2', `印\n${MARK3}`), MARK3), false, 'turn_id が無い開始は、後続のターンの完了と対応づけない');
  assert.equal(t.finalAckSeen('codex', line({ type: 'event_msg', payload: { type: 'task_started', turn_id: '' } }) + taskCompleteWith('', `印\n${MARK3}`), MARK3), false, '空の turn_id');
  assert.equal(t.finalAckSeen('codex', taskStarted('t1') + taskCompleteWith('t1', `印\n${MARK3}`, { error: { message: 'failed' } }), MARK3), false, '完了にエラーがある');
  assert.equal(t.finalAckSeen('codex', taskStarted('t1') + taskCompleteWith('t9', `印\n${MARK3}`), MARK3), false, '別の turn_id');
  assert.equal(t.finalAckSeen('codex', taskStarted('t1') + taskCompleteWith('t1', `印\n${MARK3}`, { error: null }), MARK3), true, 'エラーが null の完了は確定できる');
  assert.equal(t.finalAckSeen('codex', taskStarted('t1') + taskCompleteWith('t1', `印\n${MARK3}`), MARK3), true);
});

function scanFixture(t0, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-scan-'));
  t0.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, 'a.jsonl');
  fs.writeFileSync(file, entries, { mode: 0o600 });
  return { dir, file };
}
test('A3（4 回目）: 最初のターンは先頭から行単位で読み進め、1 回の読み取り量を抑えて続きを次の回に読み、最初のターンの終わりで止まる', t0 => {
  const filler = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(2000) }] } });
  const first = userTurn('依頼') + filler.repeat(40) + claudeEnd(`読みました\n${MARK3}`);
  const after = userTurn('次の話') + claudeEnd('はい');
  const { file } = scanFixture(t0, first + after);
  const scan = t.createFirstTurnScan('claude');
  const options = { stepBytes: 10 * 1024, maxBytes: 1024 * 1024 };
  let result;
  let calls = 0;
  do { result = t.advanceFirstTurn(file, scan, options); calls += 1; } while (result.state === 'pending' && calls < 50 && result.final === null);
  assert.ok(calls > 1, '1 回では読み切らない（続きを次の回に読む）');
  assert.equal(result.state === 'done' || result.final !== null, true);
  assert.equal(t.bodyEndsWithMark(result.final, MARK3), true);
  assert.ok(scan.offset < fs.statSync(file).size || scan.done, '最初のターンの終わりで止まる');
});
test('A3（4 回目）: 読み取りの上限まで読んでも最初のターンが終わらないときは、黙って失敗にせず limit を返す。上限内なら長い最初のターンも確定できる', t0 => {
  const filler = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(2000) }] } });
  const { file } = scanFixture(t0, userTurn('依頼') + filler.repeat(60) + claudeToolUse);
  const scan = t.createFirstTurnScan('claude');
  const small = { stepBytes: 8 * 1024, maxBytes: 32 * 1024 };
  let result;
  for (let i = 0; i < 20; i += 1) { result = t.advanceFirstTurn(file, scan, small); if (result.state !== 'pending') break; }
  assert.equal(result.state, 'limit');
  assert.equal(t.advanceFirstTurn(path.join(path.dirname(file), 'none.jsonl'), t.createFirstTurnScan('claude')).state, 'unreadable');
});
test('A3（4 回目）: 知識の読み込みで 2 MiB を超えた通常の最初のターンも、完了印を確かめられる（以前の先頭 2 MiB の上限では読めなかった）', t0 => {
  const { createHandoffReaders } = require('../utils/residentHandoffReaders');
  const policy = require('../utils/residentHandoffPolicy');
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-long-'));
  t0.after(() => fs.rmSync(config, { recursive: true, force: true }));
  fs.chmodSync(config, 0o700);
  const project = path.join(config, 'projects', '-tmp-x');
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  const requestId = '0a0b0c0d-0e0f-4a0b-8c0d-0e0f0a0b0c0d';
  const mark = policy.ackMark(requestId);
  const filler = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(100 * 1024) }] } });
  fs.writeFileSync(path.join(project, `${ID}.jsonl`), userTurn('依頼') + claudeToolUse + filler.repeat(50) + claudeEnd(`読みました\n${mark}`), { mode: 0o600 });
  const readers = createHandoffReaders({ claudeConfigDir: () => config });
  const record = { engine: 'claude', conversationId: ID };
  const results = [];
  for (let i = 0; i < 4; i += 1) { results.push(readers.completionSeen(record, requestId)); if (results.at(-1) === 'ack') break; }
  assert.equal(results.at(-1), 'ack', `5 MiB を超える最初のターンの印を、数回の周期で確かめられる（${results.join(',')}）`);
  assert.ok(results.length >= 2, '1 回の周期で読む量は抑える');
  const limited = createHandoffReaders({ claudeConfigDir: () => config, firstTurnStepBytes: 1024 * 1024, firstTurnMaxBytes: 2 * 1024 * 1024 });
  const outcomes = [];
  for (let i = 0; i < 6; i += 1) outcomes.push(limited.completionSeen(record, requestId));
  assert.ok(outcomes.includes('limit'), `上限を超えたら、確かめられない旨を明示する（${outcomes.join(',')}）`);
});

test('A3（6 回目）: completionSeen は、読み途中（reading）と、記録の終わりまで読んでも応答が無い・記録がまだ無い（unanswered）と、一時的に読めない（unreadable）を分ける', t0 => {
  const { createHandoffReaders } = require('../utils/residentHandoffReaders');
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-seen-'));
  t0.after(() => fs.rmSync(config, { recursive: true, force: true }));
  fs.chmodSync(config, 0o700);
  const project = path.join(config, 'projects', '-tmp-x');
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });
  const requestId = '0a0b0c0d-0e0f-4a0b-8c0d-0e0f0a0b0c0d';
  const record = { engine: 'claude', conversationId: ID };
  const readers = createHandoffReaders({ claudeConfigDir: () => config });
  assert.equal(readers.completionSeen(record, requestId), 'unanswered', '記録のファイルがまだ無い');
  assert.equal(readers.completionSeen({ engine: 'claude', conversationId: null }, requestId), 'unanswered', '会話 ID が未定');
  const file = path.join(project, `${ID}.jsonl`);
  fs.writeFileSync(file, userTurn('依頼') + claudeToolUse, { mode: 0o600 });
  assert.equal(readers.completionSeen(record, requestId), 'unanswered', '記録の終わりまで読んでも、最初のターンが終わっていない');
  const filler = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(100 * 1024) }] } });
  fs.writeFileSync(file, userTurn('依頼') + claudeToolUse + filler.repeat(20), { mode: 0o600 });
  const small = createHandoffReaders({ claudeConfigDir: () => config, firstTurnStepBytes: 64 * 1024 });
  assert.equal(small.completionSeen(record, requestId), 'reading', '読み取りの枠で途中まで読んだ');
  fs.chmodSync(file, 0o000);
  try { assert.equal(readers.completionSeen({ ...record }, requestId), 'unreadable', 'ファイルはあるが開けない'); } finally { fs.chmodSync(file, 0o600); }
});

test('A3（6 回目）: 記録の探索は、見つかった（found）・記録が無い（missing）・探しきれなかった（unreadable）を分ける（Claude・Codex の両方。一覧・lstat の失敗を含む）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-locate-'));
  fs.chmodSync(dir, 0o700);
  const restore = [];
  try {
    const projects = path.join(dir, 'projects', '-tmp-x');
    fs.mkdirSync(projects, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(dir, 'projects'), 0o700);
    const day = path.join(dir, 'sessions', '2026', '12', '19');
    fs.mkdirSync(day, { recursive: true, mode: 0o700 });
    for (const sub of ['sessions', 'sessions/2026', 'sessions/2026/12', 'sessions/2026/12/19']) fs.chmodSync(path.join(dir, sub), 0o700);
    const sessions = path.join(dir, 'sessions');
    assert.equal(t.locateClaudeTranscript(dir, ID).state, 'missing', 'Claude: 記録が無い');
    assert.equal(t.locateCodexRollout(sessions, ID).state, 'missing', 'Codex: 記録が無い');
    fs.writeFileSync(path.join(projects, `${ID}.jsonl`), '', { mode: 0o600 });
    fs.writeFileSync(path.join(day, `rollout-2026-12-19T10-00-00-${ID}.jsonl`), '', { mode: 0o600 });
    assert.equal(t.locateClaudeTranscript(dir, ID).state, 'found');
    assert.equal(t.locateCodexRollout(sessions, ID).state, 'found');
    // 探しきれなかった: 記録を置くフォルダを一覧できない（Claude: 作業フォルダ。Codex: 日付のフォルダの上）。見つからなかったことと混同しない。
    const other = '22222222-2222-4222-8222-222222222222';
    fs.chmodSync(path.join(dir, 'projects'), 0o000); restore.push(() => fs.chmodSync(path.join(dir, 'projects'), 0o700));
    assert.equal(t.locateClaudeTranscript(dir, other).state === 'unreadable' || t.locateClaudeTranscript(dir, other).state === 'missing', true);
    assert.notEqual(t.locateClaudeTranscript(dir, other).state, 'found');
    fs.chmodSync(path.join(dir, 'projects'), 0o700);
    fs.chmodSync(path.join(dir, 'sessions', '2026', '12'), 0o000); restore.push(() => fs.chmodSync(path.join(dir, 'sessions', '2026', '12'), 0o700));
    assert.equal(t.locateCodexRollout(sessions, other).state, 'unreadable', 'Codex: 日付のフォルダを一覧できないときは、探しきれなかった');
    fs.chmodSync(path.join(dir, 'sessions', '2026', '12'), 0o700);
    fs.chmodSync(projects, 0o000); restore.push(() => fs.chmodSync(projects, 0o700));
    assert.equal(t.locateClaudeTranscript(dir, other).state, 'unreadable', 'Claude: 作業フォルダの中を調べられないときは、探しきれなかった');
    fs.chmodSync(projects, 0o700);
    // グループ書き込みのフォルダは、グループの所属によらず、信頼せず読まない。
    fs.chmodSync(projects, 0o775);
    assert.notEqual(t.locateClaudeTranscript(dir, ID).state, 'found', 'グループ書き込みのフォルダの記録は読まない');
    assert.equal(t.claudeTranscriptFile(dir, ID), null);
  } finally {
    for (const undo of restore.reverse()) { try { undo(); } catch (_) { /* 既に戻した */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A3（7 回目）: 起点・途中・末端のどのフォルダの lstat が 1 度失敗しても、「無い」と判定せず、読み直して候補が見つかる（Claude・Codex の両方）', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-lstat-')));
  const original = fs.lstatSync;
  try {
    fs.chmodSync(dir, 0o700);
    const project = path.join(dir, 'projects', '-tmp-x');
    const day = path.join(dir, 'sessions', '2026', '12', '19');
    fs.mkdirSync(project, { recursive: true, mode: 0o700 });
    fs.mkdirSync(day, { recursive: true, mode: 0o700 });
    for (const sub of ['projects', 'projects/-tmp-x', 'sessions', 'sessions/2026', 'sessions/2026/12', 'sessions/2026/12/19']) fs.chmodSync(path.join(dir, sub), 0o700);
    fs.writeFileSync(path.join(project, `${ID}.jsonl`), '', { mode: 0o600 });
    fs.writeFileSync(path.join(day, `rollout-2026-12-19T10-00-00-${ID}.jsonl`), '', { mode: 0o600 });
    const sessions = path.join(dir, 'sessions');
    const cases = [
      ['Claude 起点', dir, () => t.locateClaudeTranscript(dir, ID)],
      ['Claude 途中（projects）', path.join(dir, 'projects'), () => t.locateClaudeTranscript(dir, ID)],
      ['Claude 末端（作業フォルダ）', project, () => t.locateClaudeTranscript(dir, ID)],
      ['Codex 起点', sessions, () => t.locateCodexRollout(sessions, ID)],
      ['Codex 途中（年）', path.join(sessions, '2026'), () => t.locateCodexRollout(sessions, ID)],
      ['Codex 途中（月）', path.join(sessions, '2026', '12'), () => t.locateCodexRollout(sessions, ID)],
      ['Codex 末端（日）', day, () => t.locateCodexRollout(sessions, ID)],
    ];
    for (const [label, target, locate] of cases) {
      let failed = 0;
      fs.lstatSync = (file, ...rest) => { if (failed === 0 && String(file) === target) { failed += 1; throw Object.assign(new Error('EIO'), { code: 'EIO' }); } return original(file, ...rest); };
      const first = locate();
      assert.equal(failed, 1, `${label}: 失敗を注入できた`);
      assert.equal(first.state, 'unreadable', `${label}: 1 度目は、「無い」ではなく、探しきれなかった（${first.state}）`);
      const second = locate();
      assert.equal(second.state, 'found', `${label}: 読み直せば見つかる`);
      fs.lstatSync = original;
    }
  } finally { fs.lstatSync = original; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('A3（7 回目）: 信頼性の検査は、信頼できる・無い・調べられなかった・信頼できないを区別して返す。真偽値の関数は、その結果から変換する', () => {
  const trusted = require('../utils/trustedPath');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-state-')));
  try {
    fs.chmodSync(dir, 0o700);
    fs.mkdirSync(path.join(dir, 'a'), { mode: 0o700 });
    fs.chmodSync(path.join(dir, 'a'), 0o700);
    assert.equal(trusted.trustedDirectoryState(dir, ['a']).state, 'trusted');
    assert.equal(trusted.trustedDirectoryState(dir, ['none']).state, 'missing');
    assert.equal(trusted.trustedDirectoryState(path.join(dir, 'none'), []).state, 'missing');
    fs.chmodSync(path.join(dir, 'a'), 0o707); // ほかの利用者が書き込める
    assert.equal(trusted.trustedDirectoryState(dir, ['a']).state, 'untrusted');
    fs.chmodSync(path.join(dir, 'a'), 0o700);
    const original = fs.lstatSync;
    fs.lstatSync = (file, ...rest) => { if (String(file) === path.join(dir, 'a')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return original(file, ...rest); };
    try { assert.equal(trusted.trustedDirectoryState(dir, ['a']).state, 'unreadable'); assert.equal(trusted.trustedDirectory(dir, ['a']), null, '真偽値の関数は、信頼できる以外を null にする'); } finally { fs.lstatSync = original; }
    assert.equal(trusted.trustedDirectory(dir, ['a']), path.join(dir, 'a'));
    assert.equal(trusted.isTrustedDirectory(path.join(dir, 'a')), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('A34: Codex の記録の探索は、年・月・日のどのフォルダも、信頼できると確かめてから一覧を取る。信頼できないものは一覧を取らず、調べられなかったものは探しきれなかった（unreadable）として伝える', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-codex-trust-')));
  const originalReaddir = fs.readdirSync;
  const originalLstat = fs.lstatSync;
  try {
    fs.chmodSync(dir, 0o700);
    const sessions = path.join(dir, 'sessions');
    const day = path.join(sessions, '2026', '12', '19');
    fs.mkdirSync(day, { recursive: true, mode: 0o700 });
    for (const sub of ['sessions', 'sessions/2026', 'sessions/2026/12', 'sessions/2026/12/19']) fs.chmodSync(path.join(dir, sub), 0o700);
    fs.writeFileSync(path.join(day, `rollout-2026-12-19T10-00-00-${ID}.jsonl`), '', { mode: 0o600 });
    const listed = [];
    fs.readdirSync = (target, ...rest) => { listed.push(String(target)); return originalReaddir(target, ...rest); };
    assert.equal(t.locateCodexRollout(sessions, ID).state, 'found');
    // 年・月・日のどれかが信頼できない（グループが書き込める）と、そのフォルダの一覧は取らない。
    for (const [label, folder] of [['年', path.join(sessions, '2026')], ['月', path.join(sessions, '2026', '12')], ['日', day]]) {
      fs.chmodSync(folder, 0o775);
      listed.length = 0;
      const result = t.locateCodexRollout(sessions, ID);
      assert.equal(result.state, 'missing', `${label}: 信頼できないフォルダの下は探さない`);
      assert.equal(listed.includes(folder), false, `${label}: 信頼できないフォルダの一覧を取らない`);
      fs.chmodSync(folder, 0o700);
    }
    // 年・月・日のフォルダを調べられなかったときは、探しきれなかった（unreadable）。
    for (const [label, folder] of [['年', path.join(sessions, '2026')], ['月', path.join(sessions, '2026', '12')], ['日', day]]) {
      let failed = 0;
      fs.lstatSync = (file, ...rest) => { if (failed === 0 && String(file) === folder) { failed += 1; throw Object.assign(new Error('EIO'), { code: 'EIO' }); } return originalLstat(file, ...rest); };
      listed.length = 0;
      assert.equal(t.locateCodexRollout(sessions, ID).state, 'unreadable', `${label}: 調べられなかったら unreadable`);
      assert.equal(listed.includes(folder), false, `${label}: 調べられなかったフォルダの一覧を取らない`);
      fs.lstatSync = originalLstat;
      assert.equal(t.locateCodexRollout(sessions, ID).state, 'found', `${label}: 読み直せば見つかる`);
    }
  } finally { fs.readdirSync = originalReaddir; fs.lstatSync = originalLstat; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('A27: 引き継ぎを始めてよいかの判定（canStart）は、いまの記録を実際の読み取りと同じ条件で開けることと、アプリの umask が安全なことの両方を満たすときだけ真', () => {
  const { createHandoffReaders } = require('../utils/residentHandoffReaders');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-canstart-')));
  const before = process.umask();
  try {
    fs.chmodSync(dir, 0o700);
    const project = path.join(dir, 'projects', '-tmp-x');
    const day = path.join(dir, 'sessions', '2026', '12', '19');
    fs.mkdirSync(project, { recursive: true, mode: 0o700 });
    fs.mkdirSync(day, { recursive: true, mode: 0o700 });
    for (const sub of ['projects', 'projects/-tmp-x', 'sessions', 'sessions/2026', 'sessions/2026/12', 'sessions/2026/12/19']) fs.chmodSync(path.join(dir, sub), 0o700);
    const claudeFile = path.join(project, `${ID}.jsonl`);
    const codexFile = path.join(day, `rollout-2026-12-19T10-00-00-${ID}.jsonl`);
    fs.writeFileSync(claudeFile, '', { mode: 0o600 });
    fs.writeFileSync(codexFile, '', { mode: 0o600 });
    const readers = createHandoffReaders({ claudeConfigDir: () => dir, codexSessionsDir: () => path.join(dir, 'sessions') });
    const claude = { engine: 'claude', conversationId: ID };
    const codexRecord = { engine: 'codex', conversationId: ID };
    process.umask(0o022);
    assert.equal(readers.canStart(claude), true);
    assert.equal(readers.canStart(codexRecord), true);
    assert.equal(readers.canStart({ engine: 'claude', conversationId: '22222222-2222-4222-8222-222222222222' }), false, '記録が無い');
    // 記録のフォルダは通っても、記録のファイルが実際の読み取りの条件を満たさなければ、始めない（探索の結果だけでは足りない）。
    fs.chmodSync(claudeFile, 0o664);
    assert.equal(readers.canStart(claude), false, '0664 の記録は開けない');
    fs.chmodSync(claudeFile, 0o600);
    fs.chmodSync(codexFile, 0o000);
    assert.equal(readers.canStart(codexRecord), false, '開けない記録');
    fs.chmodSync(codexFile, 0o600);
    // 今の記録が開けても、umask がグループやほかの利用者の書き込みを許す値なら、次の日付のフォルダを読めなくなるため始めない。
    for (const mask of [0o002, 0o000, 0o020]) {
      process.umask(mask);
      assert.equal(readers.canStart(claude), false, `umask ${mask.toString(8)}`);
      assert.equal(readers.canStart(codexRecord), false, `umask ${mask.toString(8)}`);
    }
    process.umask(0o027);
    assert.equal(readers.canStart(claude), true, 'umask 027 は安全');
    // 一時的に探しきれないとき（unreadable）は偽。次の周期で読めれば真に戻る。
    process.umask(0o022);
    const originalLstat = fs.lstatSync;
    let failed = 0;
    fs.lstatSync = (file, ...rest) => { if (failed === 0 && String(file) === project) { failed += 1; throw Object.assign(new Error('EIO'), { code: 'EIO' }); } return originalLstat(file, ...rest); };
    try { assert.equal(readers.canStart(claude), false, '一時的な失敗'); assert.equal(readers.canStart(claude), true, '次に見直せば始められる'); } finally { fs.lstatSync = originalLstat; }
  } finally { process.umask(before); fs.rmSync(dir, { recursive: true, force: true }); }
});
