'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describeTemplates, registerTemplates } = require('../utils/residentAgentTemplates');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-template-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = require('../utils/residentAgents').createStore(dir);
  const records = [];
  return { store, records, run: (ids, files = { save: value => { assert.equal(store.read().agents.length, 0); records.push(value); } }) => registerTemplates({ ids, store, files, reconcile() {}, notify() {} }) };
}
test('4人の本文・モデル・エンジン・知識と停止記録の先行保存', t => {
  const f = fixture(t); const templates = describeTemplates();
  assert.deepEqual(templates.map(t => t.name), ['開発担当', 'デザイナー', '進行管理', 'マーケティング担当']);
  const result = f.run(templates.map(t => t.id));
  assert.equal(result.ok, true); assert.equal(result.added.length, 4); assert.equal(f.records.length, 4);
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
