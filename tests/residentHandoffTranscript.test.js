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
  const user = text => line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
  const toolUse = line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x' } }], stop_reason: 'tool_use' } });
  const toolResult = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });
  assert.equal(t.finalAckSeen('claude', user('依頼') + claude(`読みました\n${mark}`), mark), true);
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
  // Codex: 1 回の依頼の終了（task_complete）の最後の返答、または final_answer の段階の返答だけを最終応答とする。
  const complete = text => line({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: text } });
  const phased = (text, phase) => line({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] } });
  assert.equal(t.finalAckSeen('codex', codex(`読みました\n${mark}`) + complete(`読みました\n${mark}`), mark), true);
  assert.equal(t.finalAckSeen('codex', phased(`読みました\n${mark}`, 'final_answer'), mark), true);
  assert.equal(t.finalAckSeen('codex', phased(`次に書く印です\n${mark}`, 'commentary'), mark), false, '途中経過（commentary）');
  assert.equal(t.finalAckSeen('codex', codex(`引用します\n${mark}`), mark), false, '終了の記録が無い返答');
  assert.equal(t.finalAckSeen('codex', codex(`引用します\n${mark}`) + complete('作業しました'), mark), false, '最後の返答に印が無い');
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
