'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { agentKey, createResidentFiles, buildResidentArguments } = require('../utils/residentAgentFiles');
const { collectKnowledge, buildResidentInstructions } = require('../utils/residentAgentInstructions');
const UUID = '11111111-1111-4111-8111-111111111111';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const record = (id = '../unsafe') => ({ version: 1, id, engine: 'claude', stopped: true,
  status: 'stopped', termId: null, conversationId: UUID, failures: 2, error: '', definitionHash: 'hash' });

test('状態の保存・復元・置換・削除と専用パスの権限', t => {
  const directory = fixture(t);
  const files = createResidentFiles(directory);
  assert.equal(files.read('../unsafe'), null);
  files.save(record());
  const restored = createResidentFiles(directory);
  assert.deepEqual(restored.read('../unsafe'), record());
  restored.save({ ...record(), stopped: false });
  assert.equal(restored.read('../unsafe').stopped, false);
  const instructions = restored.writeInstructions('../unsafe', '名前\n$(touch sentinel)\u001b');
  assert.equal(path.basename(instructions), `${agentKey('../unsafe')}.md`);
  assert.equal(fs.readFileSync(instructions, 'utf8'), '名前\n$(touch sentinel)\u001b');
  assert.equal(fs.statSync(instructions).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(instructions)).mode & 0o777, 0o700);
  assert.equal(fs.readdirSync(path.dirname(instructions)).some(name => name.endsWith('.tmp')), false);
  restored.remove('../unsafe');
  assert.equal(files.read('../unsafe'), null);
});

test('不正な記録・ディレクトリのリンクを拒否し、外部へ書かない', t => {
  const directory = fixture(t);
  const files = createResidentFiles(directory);
  assert.throws(() => files.save({ ...record(), conversationId: '../escape' }));
  files.save(record());
  const file = path.join(directory, 'resident-agents', `${agentKey('../unsafe')}.json`);
  const linked = path.join(directory, 'linked.json');
  fs.writeFileSync(linked, JSON.stringify(record()), { mode: 0o600 });
  fs.rmSync(file);
  fs.symlinkSync(linked, file);
  assert.throws(() => files.read('../unsafe'));
  fs.rmSync(file);
  fs.writeFileSync(file, '{broken');
  assert.throws(() => files.read('../unsafe'));
  fs.rmSync(path.dirname(file), { recursive: true });
  const outside = path.join(directory, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.dirname(file));
  assert.throws(() => files.writeInstructions('../unsafe', 'secret'));
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('知識は順序を固定し、必要時の知識は中身を含めない', t => {
  const directory = fixture(t);
  fs.writeFileSync(path.join(directory, 'b.txt'), 'SECOND');
  fs.writeFileSync(path.join(directory, 'a.md'), 'FIRST');
  fs.writeFileSync(path.join(directory, 'c.bin'), Buffer.from([0, 1]));
  const whenNeeded = path.join(directory, 'private.txt');
  fs.writeFileSync(whenNeeded, 'DO_NOT_INLINE');
  const agent = { id: 'one', name: '名前\n$(echo data)', role: '実装', persona: '丁寧', knowledge: [
    { name: '常時', path: directory, when: 'いつも', alwaysRead: true },
    { name: '必要時', path: whenNeeded, when: 'レビュー', alwaysRead: false },
  ] };
  const result = collectKnowledge(directory);
  assert.deepEqual(result.documents.map(item => path.basename(item.path)), ['a.md', 'b.txt', 'private.txt']);
  const text = buildResidentInstructions({ ...agent, knowledge: agent.knowledge.slice(1) }, [agent, { id: 'two', name: '司', role: '管理' }]);
  assert.match(text, /名前\n\$\(echo data\)/);
  assert.match(text, /読むべき場面: レビュー/);
  assert.match(text, /名前: 司\n役割: 管理/);
  assert.ok(!text.includes('DO_NOT_INLINE'));
});

test('上限超過・循環リンク・FIFO・不正 UTF-8 の場所を未読として残す', t => {
  const directory = fixture(t);
  fs.writeFileSync(path.join(directory, 'a.md'), '12345');
  fs.writeFileSync(path.join(directory, 'b.md'), '67890');
  fs.writeFileSync(path.join(directory, 'invalid.txt'), Buffer.from([0xff]));
  fs.symlinkSync(directory, path.join(directory, 'loop'));
  if (process.platform !== 'win32') require('node:child_process').execFileSync('mkfifo', [path.join(directory, 'pipe.txt')]);
  const result = collectKnowledge(directory, { maxBytes: 6 });
  assert.equal(result.documents.length, 1);
  assert.ok(result.unread.includes(path.join(directory, 'b.md')));
  assert.ok(result.unread.includes(path.join(directory, 'loop')));
  assert.ok(result.unread.includes(path.join(directory, 'invalid.txt')));
  if (process.platform !== 'win32') assert.ok(result.unread.includes(path.join(directory, 'pipe.txt')));
  const bounded = collectKnowledge(directory, { maxEntries: 2 });
  assert.deepEqual(bounded.documents, []);
  assert.deepEqual(bounded.unread, [directory]);
  const instructions = buildResidentInstructions({ id: 'one', name: '司', role: '', persona: '', knowledge: [
    { name: '常時', path: directory, when: '', alwaysRead: true },
  ] }, [], { maxBytes: 0 });
  assert.match(instructions, /最初に読むこと:/);
});

test('起動引数は既存検証を通し、モデル省略 resume を曖昧にしない', () => {
  const claude = { engine: 'claude', model: '', instructionsFile: '/private/resident.md', supportsSnapshot: true, sessionId: UUID };
  assert.deepEqual(buildResidentArguments(claude), ['--tools=Read,Glob,Grep,WebFetch,WebSearch,AskUserQuestion,ToolSearch', '--system-prompt-snapshot', 'off', '--append-system-prompt-file', '/private/resident.md', '--session-id', UUID]);
  assert.throws(() => buildResidentArguments({ ...claude, supportsSnapshot: false }));
  assert.throws(() => buildResidentArguments({ ...claude, conversationId: UUID }));
  const resumed = buildResidentArguments({ ...claude, conversationId: UUID, defaultModel: 'default' });
  assert.deepEqual(resumed.slice(0, 2), ['--model', 'default']);
  assert.ok(resumed.includes('--resume'));
  const instructions = '名前: $(touch sentinel)\n"quoted"\u001b';
  const args = buildResidentArguments({ engine: 'codex', permissionProfile: 'vkt_resident_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', model: 'gpt-5.4', instructionsFile: '/private/resident.md', instructions });
  assert.equal(args[0], '--model');
  assert.ok(args[3].includes('/private/resident.md'));
  assert.ok(!args.join(' ').includes(instructions));
  assert.throws(() => buildResidentArguments({ engine: 'codex', permissionProfile: 'vkt_resident_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', model: 'bad; echo', instructions }));
  assert.throws(() => buildResidentArguments({ ...claude, conversationId: '../escape' }));
});

test('Codex は指示本文を引数にせず、変更された再開だけに固定通知を渡す', () => {
  const options = { engine: 'codex', permissionProfile: 'vkt_resident_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', model: '', instructionsFile: '/private/resident.md', defaultModel: 'gpt-5.4', conversationId: UUID };
  const unchanged = buildResidentArguments(options);
  const changed = buildResidentArguments({ ...options, definitionChanged: true });
  assert.equal(changed.length, unchanged.length + 1);
  assert.match(changed.at(-1), /Read it again/);
  assert.ok(unchanged.includes('gpt-5.4'));
  assert.ok(unchanged.some(arg => arg.includes('after compaction')));
  assert.ok(!unchanged.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('起動票はリンク・FIFO・過大ファイルを開かず、列挙も安全な記録に限定する', t => {
  const directory = fixture(t);
  const { readPrivateJson } = require('../utils/residentAgentFiles');
  const file = path.join(directory, 'manifest');
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  assert.deepEqual(readPrivateJson(file), {});
  fs.writeFileSync(file, 'x'.repeat(65537));
  assert.throws(() => readPrivateJson(file));
  fs.rmSync(file);
  fs.symlinkSync(path.join(directory, 'outside'), file);
  assert.throws(() => readPrivateJson(file));
  fs.rmSync(file);
  if (process.platform !== 'win32') {
    require('node:child_process').execFileSync('mkfifo', [file]);
    assert.throws(() => readPrivateJson(file));
  }
  const files = createResidentFiles(directory);
  files.save(record());
  assert.deepEqual(files.list().map(value => value.id), ['../unsafe']);
});

test('A8: 直接指定した未対応形式も最初に読む場所に残す', () => {
  const { collectKnowledge } = require('../utils/residentAgentInstructions');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-unread-'));
  try {
    for (const extension of ['html', 'pdf']) {
      const file = path.join(directory, `document.${extension}`);
      fs.writeFileSync(file, 'document');
      assert.deepEqual(collectKnowledge(file).unread, [file]);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('引き継ぎの復旧に使う項目（rollbackToken・discardedTokens・要点の依頼が残っているか確認できない案内）を保存し、不正な値は捨てる', () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const { createResidentFiles } = require('../utils/residentAgentFiles');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-resident-files-'));
  try {
    const files = createResidentFiles(dir);
    const token = '66666666-6666-4666-8666-666666666666';
    const base = { version: 1, id: 'one', engine: 'claude', stopped: true, status: 'stopped', termId: '1', conversationId: null, failures: 0, error: '', definitionHash: '' };
    files.save({ ...base, discardedTokens: [token, 'bad token', token], handoffNotice: 'failed', handoffRequestPending: { requestId: token, token, at: 5 },
      handoff: { phase: 'switching', requestId: token, previousConversationId: null, startedAt: 1, candidateToken: token, rollback: true, rollbackToken: token } });
    const read = files.read('one');
    assert.deepEqual(read.discardedTokens, [token], '不正な値と重複は捨てる');
    assert.equal(read.handoffNotice, 'failed');
    assert.deepEqual(read.handoffRequestPending, { requestId: token, token, at: 5 }, '依頼が残っているか未確認の印は、案内とは別に保存する');
    assert.equal(read.handoff.rollbackToken, token);
    files.save({ ...base, discardedTokens: ['x'], handoffNotice: 'request-unconfirmed', handoffRequestPending: { requestId: 'bad' }, handoff: { phase: 'switching', requestId: token, previousConversationId: null, startedAt: 1, rollbackToken: '../x' } });
    const bad = files.read('one');
    assert.equal(bad.discardedTokens, undefined);
    assert.equal(bad.handoffNotice, undefined, '案内に request-unconfirmed は使わない（別の値から出す）');
    assert.equal(bad.handoffRequestPending, undefined);
    assert.equal(bad.handoff.rollbackToken, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('A4（6 回目）: 引き継ぎの記録の全ての項目（HANDOFF_KEYS と、switching の中の全てのキー）が、保存・読み戻しで落ちない。terminatingToken と candidateDefinitionHash も残る', () => {
  const { validateRecord } = require('../utils/residentAgentFiles');
  const { HANDOFF_KEYS } = require('../utils/residentHandoffSteps');
  const token = '66666666-6666-4666-8666-666666666666';
  const other = '77777777-7777-4777-8777-777777777777';
  const base = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '1', conversationId: token, failures: 0, error: '', definitionHash: 'a'.repeat(64) };
  const handoff = { phase: 'switching', requestId: token, previousConversationId: token, startedAt: 5, candidateToken: token, candidateId: other, terminatingToken: other,
    candidateDefinitionHash: 'b'.repeat(64), rollback: true, rollbackToken: other };
  const full = { ...base, handoff, discardedTokens: [token], discardedGone: true, handoffRequestPending: { requestId: token, token, at: 5 }, handoffFailures: 2, handoffRetryAt: 9,
    handoffNotice: 'failed', handoffHalted: true, handoffHaltedId: other, handoffGuardId: other, handoffSummaryId: token, handoffNoticeAt: 7 };
  const roundTrip = validateRecord(JSON.parse(JSON.stringify(validateRecord(full, 'one'))), 'one');
  for (const key of HANDOFF_KEYS) assert.ok(key in roundTrip, `${key} が保存・読み戻しで落ちない`);
  assert.deepEqual(roundTrip.handoff, handoff, 'switching の中の全てのキーが残る（terminatingToken・candidateDefinitionHash を含む）');
  assert.equal(validateRecord({ ...full, handoff: { ...handoff, candidateDefinitionHash: 'zz' } }, 'one').handoff.candidateDefinitionHash, undefined, '不正な指紋は捨てる');
});

test('運用記録: 停止を受け付けた回数（stopCount）は保存と読み直しで保たれる。不正な値は捨てる', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createResidentFiles } = require('../utils/residentAgentFiles');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-resident-count-'));
  try {
    const files = createResidentFiles(directory);
    const record = { version: 1, id: 'one', engine: 'claude', stopped: true, status: 'stopped', termId: null, conversationId: null, failures: 0, error: '', definitionHash: 'a'.repeat(64), stopCount: 3 };
    files.save(record);
    assert.equal(files.read('one').stopCount, 3);
    for (const bad of [-1, 1.5, '2', null]) { files.save({ ...record, stopCount: bad }); assert.equal(files.read('one').stopCount, undefined, `不正な値 ${JSON.stringify(bad)} は捨てる`); }
    files.save({ ...record, stopCount: undefined });
    assert.equal(files.read('one').stopCount, undefined);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

// 全経路の入力を渡し、MCP と最初の発言が制限を落とさないことを確かめる。
for (const engine of ['claude', 'codex']) {
  for (const route of ['new', 'resume', 'definition', 'summary', 'handoff']) {
    test(`${engine}: ${route} の起動制限と専用ツール`, () => {
      const resumed = ['resume', 'definition', 'summary'].includes(route);
      const args = buildResidentArguments({ engine, permissionProfile: 'vkt_resident_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', model: '', instructionsFile: '/tmp/role.md',
        supportsSnapshot: true, sessionId: UUID, conversationId: resumed ? UUID : null,
        defaultModel: engine === 'claude' ? 'default' : 'gpt-5.4', definitionChanged: route === 'definition',
        handoffFile: route === 'handoff' ? '/tmp/summary.handoff' : null,
        paneAccess: { command: '/usr/bin/node', script: '/tmp/mcp.js', accessFile: '/tmp/launch.access' } });
      if (engine === 'claude') {
        const tools = args.find(arg => arg.startsWith('--tools='));
        assert.deepEqual(tools.slice(8).split(','), ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'AskUserQuestion', 'ToolSearch']);
        assert.ok(args.some(arg => arg.startsWith('--mcp-config=')));
        assert.ok(args.some(arg => arg.includes('mcp__vk_terminals_panes__open_work_pane')));
        assert.ok(!args.includes('--strict-mcp-config'));
      } else {
        assert.ok(!args.includes('--sandbox'));
        assert.ok(args.includes('default_permissions="vkt_resident_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"'));
        assert.ok(args.includes('permissions={vkt_resident_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa={filesystem={":root"="read","/tmp/.codex-resident-denied"="deny"},network={enabled=false}}}'));
        assert.equal(args[args.indexOf('--ask-for-approval') + 1], 'never');
        assert.ok(args.includes('agents.enabled=false'));
        assert.ok(!args.some((arg, i) => arg === '--disable' && args[i + 1] === 'hooks'));
        for (const feature of ['multi_agent', 'multi_agent_v2']) assert.ok(args.some((arg, i) => arg === '--disable' && args[i + 1] === feature));
        assert.ok(args.some(arg => arg.startsWith('mcp_servers.vk_terminals_panes.command=')));
        if (resumed) assert.deepEqual(args.slice(0, 2), ['resume', UUID]);
      }
      if (route === 'handoff') assert.match(args.at(-1), /summary.handoff/);
    });
  }
}

test('運用記録: アプリ内で削除した印（removedInApp）は、片付け中の記録だけに残す', () => {
  const { validateRecord } = require('../utils/residentAgentFiles');
  const value = record('one');
  assert.equal(validateRecord({ ...value, discarding: true, removedInApp: true }, 'one').removedInApp, true);
  assert.equal('removedInApp' in validateRecord({ ...value, removedInApp: true }, 'one'), false);
  assert.equal('removedInApp' in validateRecord({ ...value, discarding: false, removedInApp: true }, 'one'), false);
  assert.equal('removedInApp' in validateRecord({ ...value, discarding: true, removedInApp: 'yes' }, 'one'), false);
});

test('常駐の作業委譲・開始報告・結論の宛先に矛盾がない', () => {
  const text = buildResidentInstructions({ id: 'one', name: '窓口', role: '', persona: '', knowledge: [] }, [], {}, { paneAccess: true });
  assert.match(text, /自分のペインではファイルの変更を伴う作業、テストやビルドなどの実行、サブエージェントの起動をせず/);
  assert.match(text, /「作業を始めました」と post_to_room/);
  assert.match(text, /Codex は読み取り・検索のためのコマンドも使ってよい/);
  assert.match(text, /thread を省いて新しいスレッドへ開始報告/);
  assert.match(text, /thread を省いて新しいスレッドへ結論/);
  assert.match(text, /結論が出たら[\s\S]*post_to_room で依頼元の相談ルームのスレッドへ投稿/);
  assert.match(text, /利用者への確認は post_to_room に awaitUserReply: true を付けて投稿し、応答を終える/);
  assert.ok(!text.includes('相談ルームへの投稿で報告を済ませたことにしない'));
});

// #784: 名前がない場合も不正な場合も、固定値へ戻さない。
test('Codex の権限名を検証する', () => {
  const { codexPermissionArguments } = require('../utils/residentAgentFiles');
  for (const permissionProfile of [undefined, null, '', 'vkt_resident', 'vkt_resident_' + 'A'.repeat(32), 'vkt_resident_' + 'a'.repeat(31), 'vkt_resident_' + 'a'.repeat(32) + '\n']) {
    const options = { engine: 'codex', model: '', instructionsFile: '/tmp/role.md', permissionProfile };
    assert.throws(() => codexPermissionArguments(options), /invalid resident permission profile/);
    assert.throws(() => buildResidentArguments(options), /invalid resident permission profile/);
  }
});

test('#839: 形が不正な previousConversation はその項目だけ捨て、記録は使える。正しい形は保持する', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createResidentFiles } = require('../utils/residentAgentFiles');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-previous-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory);
  const record = { version: 1, id: 'one', engine: 'codex', stopped: false, status: 'starting', termId: null, conversationId: null, failures: 0, error: '', definitionHash: '' };
  const valid = { engine: 'claude', conversationId: '33333333-3333-4333-8333-333333333333', cwd: directory };
  files.save({ ...record, previousConversation: valid });
  assert.deepEqual(files.read('one').previousConversation, valid);
  for (const previousConversation of [null, 'x', { ...valid, engine: 'other' }, { ...valid, conversationId: '../x' }, { ...valid, conversationId: null }, { ...valid, cwd: 'relative' }, { ...valid, cwd: 1 }]) {
    files.save({ ...record, previousConversation });
    assert.deepEqual(files.read('one'), record);
  }
});

test('#839: 取り直した会話 ID の印は、形が不正ならその項目だけを捨て、無い記録もそのまま使う', t => {
  const directory = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'resident-refresh-'));
  t.after(() => require('node:fs').rmSync(directory, { recursive: true, force: true }));
  const { createResidentFiles, validateRecord } = require('../utils/residentAgentFiles');
  const files = createResidentFiles(directory);
  const record = { version: 1, id: 'one', engine: 'codex', stopped: false, status: 'running', termId: null, conversationId: null, failures: 0, error: '', definitionHash: '' };
  const token = '11111111-1111-4111-8111-111111111111';
  const id = '22222222-2222-4222-8222-222222222222';
  files.save(record);
  assert.equal('codexRefresh' in files.read('one'), false);
  for (const staleResultId of [null, id]) {
    files.save({ ...record, codexRefresh: { ownerToken: token, staleResultId } });
    assert.deepEqual(files.read('one').codexRefresh, { ownerToken: token, staleResultId });
  }
  for (const codexRefresh of [null, 'x', {}, { ownerToken: token }, { ownerToken: 'x', staleResultId: null }, { ownerToken: token, staleResultId: 1 }]) {
    const read = validateRecord({ ...record, codexRefresh }, 'one');
    assert.equal('codexRefresh' in read, false);
    assert.equal(read.engine, 'codex');
  }
});
