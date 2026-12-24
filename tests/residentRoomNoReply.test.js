'use strict';
// 自分で作成した会話の構造を使い、配達の識別と終了の証拠を確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResponseReader, createScan, feed, normalize, safeText } = require('../utils/residentRoomNoReply');
const threadId = '00000000-0000-4000-8000-000000000786';
const conversationId = '00000000-0000-4000-8000-000000000001';
const nonce = '123456abcdef';
const entries = engine => fs.readFileSync(path.join(__dirname, 'fixtures/room-response', `${engine}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
const run = (engine, rows, ticket = { nonce }) => { const scan = createScan(engine); rows.forEach(e => feed(scan, e, ticket, threadId)); return scan; };
for (const engine of ['claude', 'codex']) {
  test(`${engine}: 短い応答の終了を識別し、別の配達・別スレッド・サブ記録を採用しない`, () => {
    assert.equal(run(engine, entries(engine)).state, 'missing');
    assert.equal(run(engine, entries(engine)).final, 'ダミーの応答です。');
    assert.equal(run(engine, entries(engine), { nonce: '000000000000' }).state, 'watching');
    assert.equal(run(engine, entries(engine).map(e => ({ ...e, isSidechain: true }))).state, 'watching');
    assert.equal(run(engine, JSON.parse(JSON.stringify(entries(engine)).replaceAll(threadId, 'other-thread'))).state, 'watching');
  });
  test(`${engine}: 中断や処理中の別入力の合流を、正常終了と取り違えない`, () => {
    const rows = entries(engine); const last = rows.findIndex(e => e.type === 'assistant' || e.payload?.type === 'task_complete');
    const other = engine === 'claude' ? { type: 'user', message: { content: '別の相談' } } : { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '別の相談' }] } };
    assert.equal(run(engine, [...rows.slice(0, last), other, ...rows.slice(last)]).state, 'unknown');
    assert.equal(run(engine, rows.slice(0, last)).state, 'watching');
  });
  test(`${engine}: 追記だけを読み、再起動・分割行・不正な記録・置き換えを扱う`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-response-test-')); fs.chmodSync(root, 0o700);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = engine === 'claude' ? path.join(root, 'projects', 'dummy') : path.join(root, '2026', '12', '24');
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, engine === 'claude' ? `${conversationId}.jsonl` : `rollout-test-${conversationId}.jsonl`);
    fs.writeFileSync(file, '', { mode: 0o600 });
    const options = { claudeDir: () => root, codexDir: () => root };
    const reader = createResponseReader(options);
    const ticket = reader.prepare({ engine, conversationId }, nonce, 1);
    const text = entries(engine).map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.appendFileSync(file, text.slice(0, 42)); assert.equal(reader.read(ticket, threadId).state, 'watching');
    fs.appendFileSync(file, text.slice(42)); assert.equal(reader.read(ticket, threadId).state, 'missing');
    assert.equal(reader.read(ticket, threadId).text, 'ダミーの応答です。');
    assert.equal(createResponseReader(options).read(normalize(ticket), threadId).state, 'missing');
    fs.renameSync(file, file + '.old'); fs.writeFileSync(file, text, { mode: 0o600 });
    assert.equal(reader.read(ticket, threadId).state, 'unknown');
    fs.unlinkSync(file); fs.symlinkSync(file + '.old', file);
    assert.equal(reader.read(ticket, threadId).state, 'watching');
  });
}
test('Claude Code: ツール呼び出し・思考は最終応答に含めず、圧縮は確認不能とする', () => {
  const rows = entries('claude'); const end = rows.find(e => e.type === 'assistant');
  const tool = { ...end, message: { content: [{ type: 'tool_use', id: 'tool' }], stop_reason: 'tool_use' } };
  assert.equal(run('claude', [...rows.filter(e => e.type !== 'assistant'), tool]).state, 'watching');
  assert.equal(run('claude', [...rows.slice(0, 1), { type: 'system', subtype: 'compact_boundary' }, end]).state, 'unknown');
});
test('Codex: 別 turn_id の終了や中断を正常終了としない', () => {
  const rows = entries('codex');
  rows.at(-1).payload.turn_id = 'other'; assert.equal(run('codex', rows).state, 'watching');
  assert.equal(run('codex', [...rows, { type: 'event_msg', payload: { type: 'turn_aborted' } }]).state, 'unknown');
});
test('最後の応答の制御文字と長さを制限する', () => {
  assert.equal(safeText('a\x1bb\u202ec'), 'abc');
  assert.equal(safeText('a'.repeat(24001)).length, 24000);
});

for (const engine of ['claude', 'codex']) test(`${engine}: 同じ区切りを含む別入力との一対一対応を断定しない`, () => {
  const rows = entries(engine); const prompt = rows.find(e => e.type === 'user' || e.payload?.content?.some(b => b.text?.includes(nonce)));
  const last = rows.findIndex(e => e.type === 'assistant' || e.payload?.type === 'task_complete');
  assert.equal(run(engine, [...rows.slice(0, last), structuredClone(prompt), ...rows.slice(last)]).state, 'unknown');
});

// 配達前に記録が存在しない場合も、実際の探索・読み取りを通す。
for (const engine of ['claude', 'codex']) test(`${engine}: 遅れて作られる記録を目印一致後に固定し、大きい記録を末尾まで読む`, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-late-response-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = { claudeDir: () => root, codexDir: () => root };
  const reader = createResponseReader(options);
  const ticket = reader.prepare({ engine, conversationId: null }, nonce, 1);
  assert.equal(ticket.state, 'watching');
  assert.equal(reader.read(ticket, threadId).caughtUp, false);
  const folder = engine === 'claude' ? path.join(root, 'projects', 'dummy') : path.join(root, '2026', '12', '24');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, engine === 'claude' ? `${conversationId}.jsonl` : `rollout-test-${conversationId}.jsonl`);
  const padding = JSON.stringify({ type: 'padding', text: 'x'.repeat(400000) }) + '\n';
  fs.writeFileSync(file, padding, { mode: 0o600 });
  const read = () => reader.read(ticket, threadId, { conversationId });
  assert.equal(read().caughtUp, false);
  assert.equal(read().binding, undefined, '別入力だけでは固定しない');
  fs.appendFileSync(file, entries(engine).map(JSON.stringify).join('\n') + '\n');
  const result = read();
  assert.equal(result.state, 'missing'); assert.equal(result.binding.conversationId, conversationId);
  Object.assign(ticket, result.binding);
  assert.equal(createResponseReader(options).read(ticket, threadId, { fresh: true }).text, 'ダミーの応答です。');
});
for (const commandMode of ['prompt', undefined, 'task-notification']) test(`Claude Code: queued_command ${commandMode} の合流判定`, () => {
  const rows = entries('claude').filter(e => e.uuid !== 'id-9');
  const queued = { type: 'attachment', isMeta: true, attachment: { type: 'queued_command', commandMode, prompt: '手入力の相談' } };
  assert.equal(run('claude', [...rows.slice(0, -1), queued, rows.at(-1)]).state, commandMode === 'task-notification' ? 'missing' : 'unknown');
});
test('Claude Code: API 再試行と並列ツール結果、同じ応答の複数行を扱う', () => {
  const prompt = entries('claude')[0];
  const assistant = (uuid, parentUuid, id, content, stop_reason = null) => ({ type: 'assistant', uuid, parentUuid, message: { id, content, stop_reason } });
  const tool = id => ({ type: 'tool_use', id });
  const result = (uuid, parentUuid) => ({ type: 'user', uuid, parentUuid, message: { content: [{ type: 'tool_result', content: '結果' }] } });
  const rows = [prompt, { type: 'system', subtype: 'api_error', uuid: 'error', parentUuid: prompt.uuid },
    assistant('a', 'error', 'tools', [tool('one')]), assistant('b', 'error', 'tools', [tool('two')], 'tool_use'),
    result('c', 'a'), result('d', 'b'), assistant('e', 'd', 'final', [{ type: 'text', text: '前半' }]),
    assistant('f', 'd', 'final', [{ type: 'text', text: '後半' }], 'end_turn')];
  assert.equal(run('claude', rows).state, 'missing'); assert.equal(run('claude', rows).final, '前半\n後半');
});

for (const engine of ['claude', 'codex']) test(`${engine}: 既知の会話でファイル未作成・探索不能でも復旧後に読める`, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-unreadable-response-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const reader = createResponseReader({ claudeDir: () => root, codexDir: () => root });
  const ticket = reader.prepare({ engine, conversationId }, nonce, 1);
  assert.equal(ticket.state, 'watching'); assert.equal(ticket.offset, 0);
  const folder = engine === 'claude' ? path.join(root, 'projects', 'dummy') : path.join(root, '2026', '12', '24');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, engine === 'claude' ? `${conversationId}.jsonl` : `rollout-test-${conversationId}.jsonl`);
  fs.writeFileSync(file + '.data', entries(engine).map(JSON.stringify).join('\n') + '\n', { mode: 0o600 });
  fs.symlinkSync(file + '.data', file);
  assert.equal(reader.read(ticket, threadId).caughtUp, false);
  fs.unlinkSync(file); fs.renameSync(file + '.data', file);
  assert.equal(reader.read(ticket, threadId).state, 'missing');
});

test('Claude Code: 同一message.idの前の行にツール呼び出しがあれば終了扱いにしない', () => {
  const prompt = entries('claude')[0];
  const rows = [prompt, { type: 'assistant', uuid: 'a', parentUuid: prompt.uuid, message: { id: 'same', content: [{ type: 'tool_use', id: 'tool' }] } },
    { type: 'assistant', uuid: 'b', parentUuid: prompt.uuid, message: { id: 'same', stop_reason: 'end_turn', content: [{ type: 'text', text: '処理中' }] } }];
  assert.equal(run('claude', rows).state, 'watching');
});

test('Claude Code: API再試行を読んだ末尾では30秒の確認不能判定を許さない', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-api-retry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'projects', 'dummy'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${conversationId}.jsonl`); fs.writeFileSync(file, '', { mode: 0o600 });
  const reader = createResponseReader({ claudeDir: () => root }), ticket = reader.prepare({ engine: 'claude', conversationId }, nonce, 1);
  fs.appendFileSync(file, [entries('claude')[0], { type: 'system', subtype: 'api_error' }].map(JSON.stringify).join('\n') + '\n');
  const result = reader.read(ticket, threadId); assert.equal(result.state, 'watching'); assert.equal(result.caughtUp, true); assert.equal(result.retrying, true);
});
