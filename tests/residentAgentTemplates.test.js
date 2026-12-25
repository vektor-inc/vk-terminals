'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describeTemplates, registerTemplates } = require('../utils/residentAgentTemplates');
const { createResidentFiles } = require('../utils/residentAgentFiles');
const { createResidentRuntime } = require('../utils/residentAgentRuntime');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-template-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = require('../utils/residentAgents').createStore(dir);
  const records = [];
  // 停止記録を保存した時点で公開済みだった定義の数。
  const published = [];
  return { store, records, published, run: (ids, files = { save: value => { published.push(store.read().agents.length); records.push(value); } }) => registerTemplates({ ids, store, files, reconcile() {}, notify() {} }) };
}
test('4人の本文・モデル・エンジン・知識と停止記録の先行保存', t => {
  const f = fixture(t); const templates = describeTemplates();
  assert.deepEqual(templates.map(t => t.name), ['開発担当', 'デザイナー', '進行管理', 'マーケティング担当']);
  const result = f.run(templates.map(t => t.id));
  assert.equal(result.ok, true); assert.equal(result.added.length, 4); assert.equal(f.records.length, 4);
  assert.deepEqual(f.published, [0, 0, 0, 0]);
  for (const agent of result.added) {
    assert.equal(agent.model, ''); assert.equal(agent.engine, 'claude'); assert.deepEqual(agent.knowledge, []);
    assert.match(agent.persona, /観点を必ず確認する/); assert.match(agent.persona, /環境にスキルやプロジェクトのルールがあれば、そちらを優先する。/);
    assert.equal(f.records.find(r => r.id === agent.id).stopped, true);
  }
});
test('選んだ人だけ追加し、最新の同名を除外する', t => {
  const f = fixture(t); const first = f.run(['development']); assert.equal(first.added.length, 1);
  f.store.save({ ...first.added[0], name: ' 開発担当 ' });
  const result = f.run(['development', 'design'], { save() {} });
  assert.deepEqual(result.added.map(a => a.name), ['デザイナー']); assert.deepEqual(result.skipped, ['開発担当']);
});
for (const ids of [null, {}, '', [], ['unknown'], ['design', 'design'], Array(5).fill('design'), [{ id: 'design' }]]) test(`不正入力を保存前に拒否 ${JSON.stringify(ids)}`, t => {
  const f = fixture(t); assert.equal(f.run(ids).ok, false); assert.deepEqual(f.store.read().agents, []); assert.equal(f.records.length, 0);
});
test('停止記録の途中失敗では定義を一切公開しない', t => {
  const f = fixture(t); let n = 0;
  assert.equal(f.run(['development', 'design'], { save() { if (++n === 2) throw Error('disk'); } }).ok, false);
  assert.equal(n, 2); assert.deepEqual(f.store.read().agents, []);
});
test('定義の保存失敗でも既存定義を維持する', t => {
  const f = fixture(t); const old = f.run(['development']).added[0];
  const original = fs.renameSync;
  try {
    fs.renameSync = () => { throw Error('disk'); };
    assert.equal(f.run(['design'], { save() {} }).ok, false);
  } finally { fs.renameSync = original; }
  assert.deepEqual(f.store.read().agents, [old]);
});
test('IPC の登録と読取は送信元検証を通す', () => {
  const source = fs.readFileSync(require.resolve('../main'), 'utf8');
  for (const channel of ['read', 'register-templates']) assert.match(source, new RegExp(`ipcMain.handle\\('resident-agents:${channel}', [^]*?assertResidentDefinitionSender\\(event\\)`));
  assert.doesNotMatch(source, /residentAgentPresets|register-presets/);
});
test('旧ディスクリプタ項目は未知の値として他の設定を妨げない', () => {
  const { isValidSettingsDescriptor } = require('../settingsTargets');
  for (const value of [null, 'invalid', { agents: [] }]) assert.equal(isValidSettingsDescriptor({ groups: [{ targetPath: '/unused.json', fields: [{ key: 'theme' }] }], residentAgentPresets: value }), true);
});
test('送信元が不正な登録要求は main が処理前に拒否する', () => {
  const vm = require('node:vm'); const source = fs.readFileSync(require.resolve('../main'), 'utf8');
  const start = source.indexOf("ipcMain.handle('resident-agents:register-templates'");
  const handlers = new Map(); let validated = false;
  vm.runInNewContext(source.slice(start, source.indexOf("ipcMain.handle('resident-agents:save'", start)), {
    ipcMain: { handle: (key, value) => handlers.set(key, value) },
    assertResidentDefinitionSender() { validated = true; throw Error('sender'); },
  });
  assert.throws(() => handlers.get('resident-agents:register-templates')({}, ['design']), /sender/); assert.equal(validated, true);
});

// 実際の運用記録と起動管理を一時フォルダで使い、停止の維持と既存データを確かめる（#780）。
function realFixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resident-template-real-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = require('../utils/residentAgents').createStore(directory);
  const files = createResidentFiles(directory);
  const existing = { id: 'existing', name: '手動', engine: 'claude', model: '', role: '担当', persona: '丁寧', knowledge: [] };
  assert.equal(store.save(existing).ok, true);
  const record = { version: 1, id: existing.id, engine: 'claude', stopped: true, status: 'stopped',
    termId: null, conversationId: '11111111-1111-4111-8111-111111111111', failures: 0, error: '', definitionHash: '' };
  files.save(record);
  const launches = [];
  const options = { files, launch: async request => { launches.push(request); return { termId: String(launches.length), conversationId: null }; },
    stop: async () => {}, restore: async () => null, screen: async () => null, alive: async () => false };
  const definition = store.read().agents[0];
  const assertExistingKept = () => {
    assert.deepEqual(store.read().agents[0], definition);
    assert.deepEqual(files.read(existing.id), record);
  };
  return { directory, store, files, launches, options, assertExistingKept };
}

test('登録直後・再起動後・編集保存後も「再開」まで起動せず、既存の記録を変えない', async t => {
  const { store, files, launches, options, assertExistingKept } = realFixture(t);
  let runtime = createResidentRuntime(options);
  let pending, reconciles = 0, notices = 0;
  const run = () => registerTemplates({ ids: ['development', 'design'], store, files,
    reconcile: () => { reconciles++; pending = runtime.reconcile(store.read()); }, notify: () => notices++ });
  const result = run();
  assert.equal(result.ok, true); await pending;
  assert.deepEqual([reconciles, notices], [1, 1]);
  assert.equal(launches.length, 0);
  assertExistingKept();
  // 追加する人がいない再実行では、調停も通知もしない。
  assert.equal(run().added.length, 0);
  assert.deepEqual([reconciles, notices], [1, 1]);
  // アプリの再起動に相当する作り直しと調停。
  await runtime.close();
  runtime = createResidentRuntime(options);
  await runtime.reconcile(store.read());
  const edited = { ...result.added[0], role: '編集後' };
  assert.equal(store.save(edited).ok, true);
  await runtime.reconcile(store.read(), { retryId: edited.id });
  await runtime.tick();
  assert.equal(launches.length, 0);
  assertExistingKept();
  await runtime.resume(edited.id);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].agent.id, edited.id);
  assert.equal(launches[0].agent.role, '編集後');
  assertExistingKept();
  await runtime.close();
});

for (const failure of ['停止記録', '定義']) test(`${failure}の書き込みに失敗したら調停も通知もせず、既存の定義と記録を変えない`, t => {
  const { directory, store, files, assertExistingKept } = realFixture(t);
  const original = fs.renameSync;
  const states = path.join(directory, 'resident-agents');
  const definitions = path.join(directory, 'resident-agents.json');
  let stateWrites = 0, injected = 0;
  // 停止記録は2人目で失敗させ、途中まで書けた場合を再現する。
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if ((failure === '停止記録' && path.dirname(to) === states && ++stateWrites === 2) || (failure === '定義' && to === definitions)) {
      injected++; throw new Error('disk failure');
    }
    return original(from, to);
  });
  let reconciles = 0, notices = 0;
  const result = registerTemplates({ ids: ['development', 'design'], store, files,
    reconcile: () => reconciles++, notify: () => notices++ });
  mock.mock.restore();
  assert.equal(injected, 1);
  assert.equal(result.ok, false);
  assert.deepEqual([reconciles, notices], [0, 0]);
  assert.equal(store.read().agents.length, 1);
  assertExistingKept();
});
