'use strict';
// 自分で作成した会話の構造を使い、配達の識別と終了の証拠を確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResponseReader, createScan, feed, finishScan, normalize, safeText } = require('../utils/residentRoomNoReply');
const threadId = '00000000-0000-4000-8000-000000000786';
const conversationId = '00000000-0000-4000-8000-000000000001';
const nonce = '123456abcdef';
const entries = engine => fs.readFileSync(path.join(__dirname, 'fixtures/room-response', `${engine}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
const run = (engine, rows, ticket = { nonce }) => { const scan = createScan(engine); rows.forEach(e => feed(scan, e, ticket, threadId)); finishScan(scan); return scan; };
// 既存ケースは追記のない次周期まで通す。周期間の追記は下の C1 ケースで確認する。
function settledReader(options) {
  const reader = createResponseReader(options);
  const read = reader.read;
  reader.read = (...args) => { const result = read(...args); return result.state === 'watching' && result.caughtUp ? read(...args) : result; };
  return reader;
}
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
    const reader = settledReader(options);
    const ticket = reader.prepare({ engine, conversationId }, nonce, 1);
    const text = entries(engine).map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.appendFileSync(file, text.slice(0, 42)); assert.equal(reader.read(ticket, threadId).state, 'watching');
    fs.appendFileSync(file, text.slice(42)); assert.equal(reader.read(ticket, threadId).state, 'missing');
    assert.equal(reader.read(ticket, threadId).text, 'ダミーの応答です。');
    assert.equal(settledReader(options).read(normalize(ticket), threadId).state, 'missing');
    fs.renameSync(file, file + '.old'); fs.writeFileSync(file, text, { mode: 0o600 });
    assert.equal(reader.read(ticket, threadId).state, 'unknown');
    fs.unlinkSync(file); fs.symlinkSync(file + '.old', file);
    assert.equal(reader.read(ticket, threadId).state, 'watching');
  });
}
test('Claude Code: ツール呼び出し・思考は最終応答に含めず、圧縮は確認不能とする', () => {
  const rows = entries('claude'); const end = rows.find(e => e.type === 'assistant' && e.message?.content?.some(b => b.type === 'text'));
  const tool = { ...end, parentUuid: 'id-7', message: { content: [{ type: 'tool_use', id: 'tool' }], stop_reason: 'tool_use' } };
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
  const reader = settledReader(options);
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
  assert.equal(settledReader(options).read(ticket, threadId, { fresh: true }).text, 'ダミーの応答です。');
});
for (const commandMode of ['prompt', undefined, 'task-notification']) test(`Claude Code: queued_command ${commandMode} の合流判定`, () => {
  const rows = entries('claude').filter(e => e.uuid !== 'id-9');
  const queued = { type: 'attachment', isMeta: true, attachment: { type: 'queued_command', commandMode, prompt: '手入力の相談' } };
  const result = run('claude', [...rows.slice(0, -1), queued, rows.at(-1)]);
  assert.equal(result.state, 'missing');
  assert.equal(result.final, commandMode === 'task-notification' ? 'ダミーの応答です。' : null);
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
  const reader = settledReader({ claudeDir: () => root, codexDir: () => root });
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

// #786 C1: 仕様書の受理表を feed と実ファイルの両方へ同じ形で渡す。
const claudePrompt = entries('claude')[0];
const block = text => ({ type: 'text', text });
const thought = { type: 'thinking', thinking: 'ダミー' };
const toolBlock = { type: 'tool_use', id: 'tool' };
const row = (content, stop_reason = 'end_turn', id = 'same', uuid = 'a', parentUuid = claudePrompt.uuid) => ({ type: 'assistant', uuid, parentUuid, message: { id, content, stop_reason } });
const thinking = row([thought]);
const textA = row([block('A')]);
const textB = row([block('B')], 'end_turn', 'same', 'b');
const shapes = [
  ['本文のみ', [textA], 'missing', 'A'],
  ['思考→本文', [thinking, textA], 'missing', 'A'],
  ['思考のみ', [thinking], 'missing', null],
  ['本文→本文', [textA, textB], 'missing', 'A\nB'],
  ['思考→ツール', [thinking, row([toolBlock], 'tool_use')], 'watching', null],
  ['本文→ツール→結果→思考→本文', [row([block('途中')], null), row([toolBlock], 'tool_use'),
    { type: 'user', uuid: 'result', parentUuid: 'a', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: '結果' }] } },
    row([thought], 'end_turn', 'next', 'c', 'result'), row([block('B')], 'end_turn', 'next', 'd', 'c')], 'missing', 'B'],
  ['思考→system→attachment→本文', [thinking, { type: 'system', subtype: 'notice' }, { type: 'attachment', uuid: 'attach', parentUuid: 'a' }, textA], 'missing', 'A'],
  ['思考→別ID', [thinking, row([block('別の応答')], 'end_turn', 'other', 'b', 'a')], 'missing', '別の応答'],
  ['思考→利用者', [thinking, { type: 'user', message: { content: '別の相談' } }, textA], 'missing', null],
  ['思考→queued_command', [thinking, { type: 'attachment', attachment: { type: 'queued_command', prompt: '別の相談' } }, textA], 'missing', null],
  ['思考→通知', [thinking, { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: '通知' } }, textA], 'missing', 'A'],
  ...['compact_boundary'].map(subtype => [`思考→${subtype}`, [thinking, { type: 'system', subtype }, textA], 'missing', null]),
  ['サブ系列混在', [thinking, { type: 'user', isSidechain: true, message: { content: '別件' } }, { ...textB, isSidechain: true }, textA], 'missing', 'A'],
  ['思考nullのみ', [row([thought], null)], 'watching', null],
  ['思考null→本文', [row([thought], null), textA], 'missing', 'A'],
  ['空本文', [row([block('')])], 'missing', null],
  ['思考→空本文', [thinking, row([block('')])], 'missing', null],
  ['空白本文', [row([block(' \n')])], 'missing', null],
];
// A22: 実測された中間行の組み合わせを、同じ受理表の全入口へ渡す。
const bridges = [
  ['間の行なし', []],
  ['hookとsummary', [{ type: 'attachment', uuid: 'hook', parentUuid: 'a', attachment: { type: 'hook_success' } }, { type: 'system', subtype: 'stop_hook_summary', uuid: 'summary', parentUuid: 'hook' }]],
  ['isMeta', [{ type: 'user', uuid: 'meta', parentUuid: 'a', isMeta: true, message: { content: '差し戻し' } }]],
  ['通知', [{ type: 'attachment', uuid: 'notify', parentUuid: 'a', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: '完了' } }]],
  ['turn_duration', [{ type: 'system', subtype: 'turn_duration', uuid: 'duration', parentUuid: 'a' }]],
];
// 実測の複合行（hookとmeta、metaと期間行、通知と期間行）も連結を保つ。
for (const [name, left, right] of [['hookとmeta', bridges[1][1], bridges[2][1]], ['metaと期間', bridges[2][1], bridges[4][1]], ['通知と期間', bridges[3][1], bridges[4][1]]]) {
  const tail = structuredClone(right); tail[0].parentUuid = left.at(-1).uuid;
  bridges.push([name, [...left, ...tail]]);
}
for (const [name, bridge] of bridges) for (const before of [thinking, textA]) {
  const parent = bridge.at(-1)?.uuid || 'a';
  for (const [ending, content, stop, state, text] of [
    ['本文', [block('最後')], 'end_turn', 'missing', '最後'],
    ['思考', [thought], 'end_turn', 'missing', null],
    ['ツール', [toolBlock], 'tool_use', 'watching', null],
  ]) shapes.push([`A22 ${before === thinking ? '思考' : '本文'}→${name}→別ID${ending}`, [before, ...bridge, row(content, stop, 'next', 'last', parent)], state, text]);
}
for (const before of [thinking, textA]) {
  shapes.push(['A22 候補→APIエラー', [before, { type: 'system', subtype: 'api_error' }], 'watching', null]);
  shapes.push(['A22 候補→APIエラー→別ID本文', [before, { type: 'system', subtype: 'api_error' }, row([block('復帰')], 'end_turn', 'retry', 'r', 'a')], 'missing', '復帰']);
}
function readerFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-c1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'projects', 'dummy'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${conversationId}.jsonl`); fs.writeFileSync(file, '', { mode: 0o600 });
  const reader = createResponseReader({ claudeDir: () => root });
  const ticket = reader.prepare({ engine: 'claude', conversationId }, nonce, 1);
  return { file, reader, ticket, read: options => reader.read(ticket, threadId, options) };
}
const jsonLines = rows => rows.map(JSON.stringify).join('\n') + '\n';
const boundaries = [
  ['利用者', { type: 'user', uuid: 'next-input', message: { content: '手入力' } }],
  ['queued_command', { type: 'attachment', attachment: { type: 'queued_command', prompt: '手入力' } }],
  ['別ID', row([block('別応答')], 'end_turn', 'other', 'other', 'unrelated')],
  ['主系列外ツール結果', { type: 'user', uuid: 'outside-result', parentUuid: 'outside', message: { content: [{ type: 'tool_result', tool_use_id: 'outside', content: '別件' }] } }],
  ['IDなし', row([block('IDなし')], 'end_turn', undefined)],
  ...['compact_boundary'].map(subtype => [subtype, { type: 'system', subtype }]),
];
// IDなしは既定引数で補わず、記録自体から取り除く。
delete boundaries.find(([name]) => name === 'IDなし')[1].message.id;
for (const [name, boundary] of boundaries) {
  shapes.push([`本文→${name}`, [textA, boundary, textB], 'missing', 'A']);
  if (name === '利用者' || name === 'queued_command' || name === 'compact_boundary') {
    shapes.push([`終了候補前→${name}`, [row([thought], null), boundary, textA], 'unknown', null]);
  }
}
shapes.push(['終了候補前→API再試行', [row([thought], null), { type: 'system', subtype: 'api_error' }, textA], 'missing', 'A']);
const nextConsultation = [
  { type: 'user', uuid: 'next-prompt', message: { content: '本文 abcdef123456 00000000-0000-4000-8000-000000000787 別スレッドの相談' } },
  row([block('次の相談への返事')], 'end_turn', 'next-answer', 'next-answer', 'next-prompt'),
];
for (const [name, rows, state, text] of shapes) for (const following of [false, true]) test(`C1/C3受理表: ${name} / 次の相談=${following} / feed・read・fresh`, t => {
  const expected = following && state === 'watching' ? 'unknown' : state;
  const all = [claudePrompt, ...rows, ...(following ? nextConsultation : [])];
  const scan = createScan('claude');
  all.forEach(e => feed(scan, e, { nonce }, threadId));
  const endedAtBoundary = scan.state === 'missing';
  finishScan(scan); assert.equal(scan.state, expected); assert.equal(scan.final, text);
  const f = readerFile(t); fs.appendFileSync(f.file, jsonLines(all));
  const first = f.read();
  if (expected === 'missing' && !endedAtBoundary) { assert.equal(first.state, 'watching'); assert.equal(first.text, null); }
  const result = f.read(); assert.equal(result.state, expected); assert.equal(result.text, text);
  const fresh = f.read({ fresh: true }); assert.equal(fresh.state, expected); assert.equal(fresh.text, text);
  // 周期間に次の相談が追記された場合も、確定済みの本文を失わない。
  if (!following && state === 'missing') {
    fs.appendFileSync(f.file, jsonLines(nextConsultation));
    assert.equal(f.read().text, text); assert.equal(f.read({ fresh: true }).text, text);
  }
});

for (const [name, boundary] of boundaries) test(`C3: ${name}で確定した後の不正行・巨大な未完行を読まない`, t => {
  const f = readerFile(t);
  fs.appendFileSync(f.file, jsonLines([claudePrompt, textA, boundary]) + 'invalid json\n' + 'x'.repeat(5 * 1024 * 1024));
  for (const options of [{ settled: false }, { fresh: true }]) {
    const result = f.read(options); assert.equal(result.state, 'missing'); assert.equal(result.text, 'A');
  }
});

for (const [name, before, after, expected] of [
  ['思考→本文', thinking, textA, 'A'], ['本文→本文', textA, textB, 'A\nB'],
  ['思考→空本文', thinking, row([block('')]), null],
]) for (const mode of ['cycle', '256KiB', 'partial']) test(`C1境界: ${name} / ${mode}`, t => {
  const f = readerFile(t), prefix = jsonLines([claudePrompt, before]), suffix = jsonLines([after]);
  // 各読み取りの間には常駐が処理中で、末尾を読んでも確定しない。
  if (mode === '256KiB') {
    const paddingSize = 256 * 1024 - Buffer.byteLength(prefix) - Buffer.byteLength(jsonLines([{ type: 'padding', text: '' }]));
    fs.appendFileSync(f.file, prefix + jsonLines([{ type: 'padding', text: 'x'.repeat(paddingSize) }]) + suffix);
    assert.equal(f.read().state, 'watching');
  } else {
    fs.appendFileSync(f.file, prefix + (mode === 'partial' ? suffix.slice(0, -3) : ''));
    assert.equal(f.read({ settled: false }).state, 'watching');
    if (mode === 'partial') assert.equal(f.read().state, 'watching', '未完行は追記がなくても確定しない');
    else assert.equal(f.read({ settled: false }).state, 'watching', '処理中の思考だけで確定しない');
    fs.appendFileSync(f.file, mode === 'partial' ? suffix.slice(-3) : suffix);
  }
  assert.equal(f.read().state, 'watching', '本文を読んだ周期も続きを待つ');
  const result = f.read(); assert.equal(result.state, 'missing'); assert.equal(result.text, expected);
  assert.equal(f.read({ fresh: true }).text, expected);
});

// A22: 仮の末尾確定後も、境界の前に届いた続きだけを再開する。
for (const before of [thinking, textA]) for (const following of [false, true]) for (const [ending, continuation, state, text] of [
  ['本文', row([block('遅い本文')], 'end_turn', 'late', 'late', 'a'), 'missing', '遅い本文'],
  ['思考', row([thought], 'end_turn', 'late', 'late', 'a'), 'missing', null],
  ['ツール', row([toolBlock], 'tool_use', 'late', 'late', 'a'), 'watching', null],
  ['APIエラー', { type: 'system', subtype: 'api_error' }, 'watching', null],
]) test(`A22末尾確定後: 本文あり=${before === textA} / 続き=${ending} / 次相談=${following}`, t => {
  const f = readerFile(t);
  const prefix = [claudePrompt, before];
  fs.appendFileSync(f.file, jsonLines(prefix)); f.read();
  assert.equal(f.read().state, 'missing');
  const suffix = [continuation, ...(following ? nextConsultation : [])];
  const expected = following && state === 'watching' ? 'unknown' : state;
  fs.appendFileSync(f.file, jsonLines(suffix)); f.read();
  const result = f.read(); assert.equal(result.state, expected); assert.equal(result.text, text);
  const fresh = f.read({ fresh: true }); assert.equal(fresh.state, expected); assert.equal(fresh.text, text);
  const scan = createScan('claude'); [...prefix, ...suffix].forEach(e => feed(scan, e, { nonce }, threadId)); finishScan(scan);
  assert.equal(scan.state, expected); assert.equal(scan.final, text);
});
for (const [name, bridge] of bridges) for (const mode of ['cycle', 'partial', '256KiB']) test(`A22途中の読み取り: ${name}/${mode}`, t => {
  const f = readerFile(t), prefix = jsonLines([claudePrompt, thinking, ...bridge]);
  const suffix = jsonLines([row([block('最後')], 'end_turn', 'next', 'last', bridge.at(-1)?.uuid || 'a')]);
  if (mode === '256KiB') {
    const padding = 256 * 1024 - Buffer.byteLength(prefix) - Buffer.byteLength(jsonLines([{ type: 'padding', text: '' }]));
    fs.appendFileSync(f.file, prefix + jsonLines([{ type: 'padding', text: 'x'.repeat(padding) }]) + suffix);
    assert.equal(f.read({ settled: false }).state, 'watching');
  } else {
    fs.appendFileSync(f.file, prefix + (mode === 'partial' ? suffix.slice(0, -4) : ''));
    assert.equal(f.read({ settled: false }).state, 'watching');
    assert.equal(f.read({ settled: false }).state, 'watching');
    fs.appendFileSync(f.file, mode === 'partial' ? suffix.slice(-4) : suffix);
  }
  f.read(); assert.equal(f.read().text, '最後'); assert.equal(f.read({ fresh: true }).text, '最後');
});
