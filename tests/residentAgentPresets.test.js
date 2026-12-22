'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createStore } = require('../utils/residentAgents');
const { validateResidentAgentPresets: validate, describePresets, registerPresets } = require('../utils/residentAgentPresets');
const { MAX_KNOWLEDGE_BYTES } = require('../utils/residentAgentInstructions');
function fixture(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'presets-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'knowledge'); fs.mkdirSync(root);
  const file = path.join(root, 'role.md'); fs.writeFileSync(file, '# Role');
  const value = { id: 'team', buttonLabel: 'チームを追加', groupLabel: 'チーム', knowledgeRoot: root,
    agents: Array.from({ length: 5 }, (_, i) => ({ name: `Member ${i}`, role: '担当', persona: '丁寧\nに話す', knowledge: [{ name: '元の定義', path: file, when: '必要なとき', alwaysRead: false }] })) };
  return { directory, root, file, value, store: createStore(path.join(directory, 'data')) };
}
test('一部同名・確認後の競合・再実行でも既存の内容を残し、起動と通知は一回', t => {
  const { value, store } = fixture(t);
  const presets = validate(value); assert.ok(presets);
  let starts = 0, notices = 0;
  const run = id => registerPresets({ presets, id, store, reconcile: () => starts++, notify: () => notices++ });
  // 確認が開いた後に、別の入口から同名が追加された場合を再現する。
  store.save({ ...presets.agents[0], id: 'manual', name: '  MEMBER 0  ', persona: '手入力を残す' });
  const result = run('team');
  assert.equal(result.ok, true); assert.equal(result.added.length, 4);
  assert.equal(store.read().agents[0].persona, '手入力を残す');
  assert.equal(new Set(store.read().agents.map(a => a.id)).size, 5);
  assert.deepEqual([starts, notices], [1, 1]);
  assert.equal(run('team').added.length, 0);
  assert.equal(run({ id: 'team', agents: value.agents }).ok, false);
  assert.deepEqual([starts, notices], [1, 1]);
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
  for (const candidate of cases) assert.equal(validate(candidate), null, JSON.stringify(candidate).slice(0, 80));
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
    assert.equal(validate(next), null, candidate);
  }
  assert.equal(validate({ ...value, knowledgeRoot: linkedDir }), null);
});
test('見つからない知識は登録し、後続の危険な知識の検証も省かない', t => {
  const { value, root, store, file } = fixture(t);
  value.agents[0].knowledge[0].path = path.join(root, 'missing.md');
  const presets = validate(value); assert.ok(presets);
  fs.unlinkSync(file); fs.symlinkSync('/etc/hosts', file);
  assert.equal(registerPresets({ presets, id: 'team', store }).ok, false);
  assert.equal(store.read().agents.length, 0);
  fs.unlinkSync(file); fs.writeFileSync(file, 'safe');
  const result = registerPresets({ presets, id: 'team', store, reconcile() {}, notify() {} });
  assert.equal(result.ok, true); assert.equal(result.missing, true); assert.equal(result.added.length, 5);
});
test('登録直前の途中のフォルダのリンク差し替えを拒否する', t => {
  const { value, root, store } = fixture(t);
  const nested = path.join(root, 'nested'); fs.mkdirSync(nested); fs.writeFileSync(path.join(nested, 'role.md'), 'safe');
  value.agents[0].knowledge[0].path = path.join(nested, 'role.md');
  const presets = validate(value); assert.ok(presets);
  fs.renameSync(nested, nested + '-moved'); fs.symlinkSync(nested + '-moved', nested);
  assert.equal(registerPresets({ presets, id: 'team', store }).ok, false);
  assert.equal(store.read().agents.length, 0);
});
test('保存失敗では一人も増えず起動と通知も行わない', t => {
  const { value, directory, store } = fixture(t);
  const presets = validate(value);
  store.save({ ...presets.agents[0], id: 'manual' });
  const file = path.join(directory, 'data/resident-agents.json');
  const before = fs.readFileSync(file, 'utf8');
  // rename 失敗を注入し、実際の一時書き込み後も元の全件が残ることを調べる。
  const original = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === file) throw new Error('disk failure'); return original(from, to); });
  const result = registerPresets({ presets, id: 'team', store, reconcile() { assert.fail('起動しない'); }, notify() { assert.fail('通知しない'); } });
  assert.equal(result.ok, false); assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['resident-agents.json']);
});
test('受け取った定義の変更は起動時に保持した一覧へ反映しない', t => {
  const { value, store } = fixture(t);
  const presets = validate(value);
  value.agents[0].name = 'Changed'; value.agents[0].knowledge[0].path = '/etc/hosts';
  const result = registerPresets({ presets, id: 'team', store, reconcile() {}, notify() {} });
  assert.equal(result.ok, true); assert.equal(result.added[0].name, 'Member 0');
});
test('一括追加は一回だけファイルを置換し、二回目は書き込まない', t => {
  const { directory, value, store } = fixture(t);
  const original = fs.renameSync;
  let writes = 0;
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === path.join(directory, 'data/resident-agents.json')) writes++; return original(from, to); });
  const presets = validate(value);
  const run = () => registerPresets({ presets, id: 'team', store, reconcile() {}, notify() {} });
  assert.equal(run().added.length, 5); assert.equal(writes, 1);
  assert.equal(run().added.length, 0); assert.equal(writes, 1);
});
test('知識の項目の型と上限、ルート差し替えを拒否する', t => {
  const { value, root, store } = fixture(t);
  for (const patch of [{ name: 'x'.repeat(121) }, { when: 'x'.repeat(4001) }, { when: '\x7f' }, { path: 'x'.repeat(4097) }, { alwaysRead: 'false' }]) {
    const next = structuredClone(value); Object.assign(next.agents[0].knowledge[0], patch); assert.equal(validate(next), null);
  }
  const presets = validate(value);
  fs.renameSync(root, root + '-old'); fs.mkdirSync(root);
  assert.equal(registerPresets({ presets, id: 'team', store }).ok, false);
  assert.equal(store.read().agents.length, 0);
});
