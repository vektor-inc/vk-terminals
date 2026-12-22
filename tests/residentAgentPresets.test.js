'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createStore } = require('../utils/residentAgents');
const { validateResidentAgentPresets: validate, describePresets, registerPresets } = require('../utils/residentAgentPresets');
const { createResidentFiles } = require('../utils/residentAgentFiles');
const { createResidentRuntime } = require('../utils/residentAgentRuntime');
const { MAX_KNOWLEDGE_BYTES } = require('../utils/residentAgentInstructions');
function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'presets-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'knowledge'); fs.mkdirSync(root);
  const file = path.join(root, 'role.md'); fs.writeFileSync(file, '# Role');
  const value = { id: 'team', buttonLabel: 'チームを追加', groupLabel: 'チーム', knowledgeRoot: root,
    agents: Array.from({ length: 5 }, (_, i) => ({ name: `Member ${i}`, role: '担当', persona: '丁寧\nに話す', knowledge: [{ name: '元の定義', path: file, when: '必要なとき', alwaysRead: false }] })) };
  return { directory, root, file, value, files: createResidentFiles(path.join(directory, 'data')), store: createStore(path.join(directory, 'data')) };
}
test('一部同名・確認後の競合・再実行でも既存の内容を残し、調停と通知は一回', t => {
  const { value, store, files } = fixture(t);
  const presets = validate(value); assert.ok(presets);
  let reconciles = 0, notices = 0;
  const run = id => registerPresets({ presets, id, store, files, reconcile: () => reconciles++, notify: () => notices++ });
  // 確認が開いた後に、別の入口から同名が追加された場合を再現する。
  store.save({ ...presets.agents[0], id: 'manual', name: '  MEMBER 0  ', persona: '手入力を残す' });
  const result = run('team');
  assert.equal(result.ok, true); assert.equal(result.added.length, 4);
  assert.equal(store.read().agents[0].persona, '手入力を残す');
  assert.equal(new Set(store.read().agents.map(a => a.id)).size, 5);
  assert.deepEqual([reconciles, notices], [1, 1]);
  assert.equal(run('team').added.length, 0);
  assert.equal(run({ id: 'team', agents: value.agents }).ok, false);
  assert.deepEqual([reconciles, notices], [1, 1]);
  assert.equal(describePresets(presets).agents[0].knowledge, undefined);
});
test('型・文字数・件数・制御文字・一部不正を一覧全体として拒否する', t => {
  const { value } = fixture(t);
  const cases = [null, {}, { ...value, id: 'bad/id' }, { ...value, id: 1 }, { ...value, groupLabel: '' },
    { ...value, buttonLabel: 'a'.repeat(121) }, { ...value, groupLabel: 'x\n' }, { ...value, agents: [] },
    { ...value, agents: Array(33).fill(value.agents[0]) }, { ...value, knowledgeRoot: 'relative' }];
  for (const patch of [{ name: 1 }, { name: '' }, { name: 'x'.repeat(121) }, { role: 'x'.repeat(4001) }, { persona: 'x'.repeat(16001) }, { persona: 'x\x1b' }, { knowledge: [null] }, { knowledge: Array(33).fill(value.agents[0].knowledge[0]) }]) {
    cases.push({ ...value, agents: [value.agents[0], { ...value.agents[1], ...patch }] });
  }
  cases.push({ ...value, agents: [value.agents[0], { ...value.agents[0], name: ' MEMBER 0 ' }] });
  for (const candidate of cases) {
    const warnings = [];
    assert.equal(validate(candidate, warning => warnings.push(warning)), null, JSON.stringify(candidate).slice(0, 80));
    assert.equal(warnings.length, 1);
  }
});
test('リンク・途中のリンク・領域外・特殊ファイル・サイズ超過を拒否する', t => {
  const { value, directory, root, file } = fixture(t);
  const linked = path.join(root, 'link.md'); fs.symlinkSync(file, linked);
  const linkedDir = path.join(root, 'linked'); fs.symlinkSync(root, linkedDir);
  const outside = path.join(directory, 'outside.md'); fs.writeFileSync(outside, 'outside');
  const huge = path.join(root, 'huge.md'); fs.writeFileSync(huge, Buffer.alloc(MAX_KNOWLEDGE_BYTES + 1));
  const folder = path.join(root, 'folder.md'); fs.mkdirSync(folder);
  const fifo = path.join(root, 'pipe.md'); execFileSync('mkfifo', [fifo]);
  const invalid = [linked, path.join(linkedDir, 'role.md'), outside, path.join(root, '..', 'outside.md'), folder, fifo, huge, file + '\0', path.join(root, 'role.txt')];
  for (const candidate of invalid) {
    const next = structuredClone(value); next.agents[1].knowledge[0].path = candidate;
    const warnings = [];
    assert.equal(validate(next, warning => warnings.push(warning)), null, candidate);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /at agents\[1\]\.knowledge\[0\]:/);
  }
  assert.equal(validate({ ...value, knowledgeRoot: linkedDir }), null);
});
test('見つからない知識は登録し、後続の危険な知識の検証も省かない', t => {
  const { value, root, store, files, file } = fixture(t);
  value.agents[0].knowledge[0].path = path.join(root, 'missing.md');
  const presets = validate(value); assert.ok(presets);
  fs.unlinkSync(file); fs.symlinkSync('/etc/hosts', file);
  assert.equal(registerPresets({ presets, id: 'team', store, files }).ok, false);
  assert.equal(store.read().agents.length, 0);
  fs.unlinkSync(file); fs.writeFileSync(file, 'safe');
  const result = registerPresets({ presets, id: 'team', store, files, reconcile() {}, notify() {} });
  assert.equal(result.ok, true); assert.equal(result.missing, true); assert.equal(result.added.length, 5);
});
test('登録直前の途中のフォルダのリンク差し替えを拒否する', t => {
  const { value, root, store, files } = fixture(t);
  const nested = path.join(root, 'nested'); fs.mkdirSync(nested); fs.writeFileSync(path.join(nested, 'role.md'), 'safe');
  value.agents[0].knowledge[0].path = path.join(nested, 'role.md');
  const presets = validate(value); assert.ok(presets);
  fs.renameSync(nested, nested + '-moved'); fs.symlinkSync(nested + '-moved', nested);
  assert.equal(registerPresets({ presets, id: 'team', store, files }).ok, false);
  assert.equal(store.read().agents.length, 0);
});
test('保存失敗では一人も増えず起動と通知も行わない', t => {
  const { value, directory, store, files } = fixture(t);
  const presets = validate(value);
  store.save({ ...presets.agents[0], id: 'manual' });
  const file = path.join(directory, 'data/resident-agents.json');
  const before = fs.readFileSync(file, 'utf8');
  // rename 失敗を注入し、実際の一時書き込み後も元の全件が残ることを調べる。
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === file) throw new Error('disk failure'); return original(from, to); });
  const result = registerPresets({ presets, id: 'team', store, files, reconcile() { assert.fail('起動しない'); }, notify() { assert.fail('通知しない'); } });
  assert.equal(result.ok, false); assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['resident-agents', 'resident-agents.json']);
  assert.ok(files.list().every(record => record.stopped));
});
test('受け取った定義の変更は起動時に保持した一覧へ反映しない', t => {
  const { value, store, files } = fixture(t);
  const presets = validate(value);
  value.agents[0].name = 'Changed'; value.agents[0].knowledge[0].path = '/etc/hosts';
  const result = registerPresets({ presets, id: 'team', store, files, reconcile() {}, notify() {} });
  assert.equal(result.ok, true); assert.equal(result.added[0].name, 'Member 0');
});
test('一括追加は一回だけファイルを置換し、二回目は書き込まない', t => {
  const { directory, value, store, files } = fixture(t);
  const original = fs.renameSync;
  let writes = 0;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === path.join(directory, 'data/resident-agents.json')) writes++; return original(from, to); });
  const presets = validate(value);
  const run = () => registerPresets({ presets, id: 'team', store, files, reconcile() {}, notify() {} });
  assert.equal(run().added.length, 5); assert.equal(writes, 1);
  assert.equal(run().added.length, 0); assert.equal(writes, 1);
});
test('知識の項目の型と上限、ルート差し替えを拒否する', t => {
  const { value, root, store, files } = fixture(t);
  for (const patch of [{ name: 'x'.repeat(121) }, { when: 'x'.repeat(4001) }, { when: '\x7f' }, { path: 'x'.repeat(4097) }, { alwaysRead: 'false' }]) {
    const next = structuredClone(value); Object.assign(next.agents[0].knowledge[0], patch); assert.equal(validate(next), null);
  }
  const presets = validate(value);
  fs.renameSync(root, root + '-old'); fs.mkdirSync(root);
  assert.equal(registerPresets({ presets, id: 'team', store, files }).ok, false);
  assert.equal(store.read().agents.length, 0);
});

// 実際の運用記録を使い、再起動・保存・復旧でも停止を保ち、最初の再開だけで起動する。
test('一括登録は一度も起動せず、再起動・ライブ反映・編集・復旧後も再開まで停止する', async t => {
  const { value, store, files } = fixture(t);
  const launches = [];
  const runtimeOptions = { files, launch: async request => {
    launches.push(request); return { termId: String(launches.length), conversationId: null };
  }, stop: async () => {}, restore: async () => null, screen: async () => null, alive: async () => false };
  let runtime = createResidentRuntime(runtimeOptions);
  let pending, notices = 0;
  const result = registerPresets({ presets: validate(value), id: 'team', store, files,
    reconcile() { pending = runtime.reconcile(store.read()); }, notify() { notices++; } });
  assert.equal(result.ok, true); await pending;
  assert.equal(notices, 1); assert.equal(launches.length, 0);
  assert.ok(runtime.states().every(record => record.stopped && record.status === 'stopped' && record.conversationId === null));
  await runtime.close();
  runtime = createResidentRuntime(runtimeOptions);
  await runtime.reconcile(store.read());
  await runtime.reconcile(store.read()); // 設定のライブ反映と同じ再調停。
  const edited = { ...result.added[0], role: '編集後' };
  assert.equal(store.save(edited).ok, true);
  await runtime.reconcile(store.read(), { retryId: edited.id });
  await runtime.reconcile({ agents: [], error: '読めない' });
  await runtime.reconcile(store.read()); // 定義読み取りの異常から復旧。
  await runtime.tick();
  assert.equal(launches.length, 0);
  await runtime.resume(edited.id);
  assert.equal(launches.length, 1); assert.equal(launches[0].conversationId, null);
  assert.equal(launches[0].agent.role, '編集後');
  // 手動の追加保存は、停止記録を作らず起動する。
  assert.equal(store.save({ ...edited, id: 'manual', name: 'Manual' }).ok, true);
  await runtime.reconcile(store.read(), { retryId: 'manual' });
  assert.equal(launches.length, 2);
  assert.equal(launches[1].agent.id, 'manual');
  await runtime.close();
});

test('全員の停止記録が定義の置換より先に保存される', t => {
  const { directory, value, store, files } = fixture(t);
  const original = fs.renameSync;
  let checked = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(directory, 'data/resident-agents.json')) {
      const next = JSON.parse(fs.readFileSync(from, 'utf8'));
      assert.equal(next.agents.length, 5);
      for (const agent of next.agents) assert.equal(files.read(agent.id).stopped, true);
      assert.equal(store.read().agents.length, 0);
      checked = true;
    }
    return original(from, to);
  });
  assert.equal(registerPresets({ presets: validate(value), id: 'team', store, files, reconcile() {}, notify() {} }).ok, true);
  assert.equal(checked, true);
});

for (const failure of ['first-state', 'middle-state', 'definitions']) test(`${failure} の書き込み失敗は定義と既存記録を残し、後の追加へ影響しない`, async t => {
  const { directory, value, store, files } = fixture(t);
  const presets = validate(value);
  const existing = { ...presets.agents[0], id: 'existing', name: 'Existing' };
  store.save(existing);
  const record = { version: 1, id: existing.id, engine: 'claude', stopped: true, status: 'stopped',
    termId: null, conversationId: '11111111-1111-4111-8111-111111111111', failures: 0, error: '', definitionHash: '' };
  files.save(record);
  const definitionFile = path.join(directory, 'data/resident-agents.json');
  const before = fs.readFileSync(definitionFile, 'utf8');
  const original = fs.renameSync;
  let stateWrites = 0;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.dirname(to) === path.join(directory, 'data/resident-agents')) {
      stateWrites++;
      if (stateWrites === (failure === 'first-state' ? 1 : failure === 'middle-state' ? 3 : -1)) throw new Error('state disk failure');
    }
    if (failure === 'definitions' && to === definitionFile) throw new Error('definition disk failure');
    return original(from, to);
  });
  const failed = registerPresets({ presets, id: 'team', store, files,
    reconcile() { assert.fail('調停しない'); }, notify() { assert.fail('通知しない'); } });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /空き容量と書き込み権限/);
  assert.equal(fs.readFileSync(definitionFile, 'utf8'), before);
  assert.deepEqual(files.read(existing.id), record);
  const abandonedIds = files.list().map(record => record.id);
  const launches = [];
  const runtime = createResidentRuntime({ files, launch: async request => { launches.push(request); return { termId: '1', conversationId: null }; },
    stop: async () => {}, restore: async () => null, screen: async () => null, alive: async () => false });
  await runtime.reconcile(store.read()); await runtime.tick();
  assert.equal(launches.length, 0);
  mock.mock.restore();
  // 残った停止記録が同じ名前での手動作成にも次の一括登録にも効かない。
  const manual = { ...presets.agents[0], id: 'later-manual' };
  store.save(manual); await runtime.reconcile(store.read());
  assert.equal(launches.length, 1); assert.equal(launches[0].agent.id, manual.id);
  const next = registerPresets({ presets, id: 'team', store, files, reconcile() {}, notify() {} });
  assert.equal(next.ok, true);
  assert.ok(next.added.every(agent => !abandonedIds.includes(agent.id)));
  assert.deepEqual(files.read(existing.id), record);
  await runtime.close();
});

test('検証の全拒否経路は位置と理由を一度だけ警告し、本文と制御文字を出さない', t => {
  const { value, root } = fixture(t);
  const huge = path.join(root, 'huge.md'); fs.writeFileSync(huge, Buffer.alloc(MAX_KNOWLEDGE_BYTES + 1));
  const cases = [[null, 'residentAgentPresets'], [{ ...value, id: 'bad\nSECRET' }, 'id'],
    [{ ...value, agents: [] }, 'agents'], [{ ...value, knowledgeRoot: path.join(root, 'absent') }, 'knowledgeRoot']];
  const next = structuredClone(value); next.agents[1].knowledge[0].path = huge;
  cases.push([next, 'agents[1].knowledge[0]']);
  for (const [candidate, location] of cases) {
    const warnings = [];
    assert.equal(validate(candidate, warning => warnings.push(warning)), null);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(`at ${location}: `));
    assert.doesNotMatch(warnings[0], /[\x00-\x1f\x7f-\x9f]|SECRET|丁寧|huge\.md/);
    if (candidate === next) assert.match(warnings[0], /Knowledge too large/);
  }
  const warnings = [];
  assert.equal(validate(undefined, w => warnings.push(w)), null);
  assert.ok(validate(value, w => warnings.push(w)));
  assert.deepEqual(warnings, []);
});

for (const missingAdded of [false, true]) test(`知識の不在は実際に追加した人だけで判定（追加対象の不在=${missingAdded}）`, t => {
  const { value, root, store, files } = fixture(t);
  value.agents[0].knowledge[0].path = path.join(root, 'missing-skipped.md');
  if (missingAdded) value.agents[1].knowledge[0].path = path.join(root, 'missing-added.md');
  const presets = validate(value);
  store.save({ ...presets.agents[0], id: 'manual', name: ' MEMBER 0 ' });
  const run = () => registerPresets({ presets, id: 'team', store, files, reconcile() {}, notify() {} });
  const result = run();
  assert.equal(result.added.length, 4); assert.equal(result.missing, missingAdded);
  assert.equal(run().missing, false);
});

test('再検証失敗・定義読み取り失敗・保存失敗を区別して案内する', t => {
  const { value, root, directory, store, files } = fixture(t);
  const presets = validate(value);
  const run = () => registerPresets({ presets, id: 'team', store, files, reconcile() {}, notify() {} });
  fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'data/resident-agents.json'), 'broken', { flag: 'w' });
  assert.equal(run().error, store.read().error);
  fs.rmSync(path.join(directory, 'data/resident-agents.json'));
  const save = t.mock.method(files, 'save', () => { throw new Error('disk full'); });
  assert.match(run().error, /空き容量と書き込み権限/); save.mock.restore();
  fs.renameSync(root, root + '-old'); fs.mkdirSync(root);
  assert.match(run().error, /アプリを再起動.*「追加」から1人ずつ登録/);
});
