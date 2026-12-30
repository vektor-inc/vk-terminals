'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore, normalize, nameError, copyName } = require('../utils/residentAgents');
const agent = { id: 'one', engine: 'claude', model: '', name: '和田', role: '実装', persona: '', knowledge: [] };

test('名前の空白・大小文字と複製の採番を検証する', () => {
  assert.ok(nameError({ id: 'two', name: ' wada ' }, [{ id: 'one', name: 'WADA' }]));
  assert.ok(nameError({ id: 'one', name: ' ' }, []));
  assert.equal(nameError(agent, [agent]), '');
  assert.equal(copyName('和田', [{ id: 'x', name: '和田 のコピー' }]), '和田 のコピー 2');
});
test('未知の形とモデル・知識の不正値を拒否する', () => {
  for (const value of [null, [], {}, { ...agent, engine: 'shell' }, { ...agent, model: 'a;pwd' }, { ...agent, knowledge: [null] }, { ...agent, knowledge: [{ name: '', path: 'relative', when: '', alwaysRead: false }] }]) assert.equal(normalize(value), null);
});
test('定義の保存・再読込・更新・削除と破損時の上書き防止', t => {
  // 実際の HOME に触れず、保存権限と原子的置き換えの結果を確認する。
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createStore(directory);
  assert.deepEqual(store.read(), { agents: [], error: '', missing: true }); // ファイルが無いことは、0 件のファイルと区別する。
  assert.equal(store.save(agent).ok, true);
  assert.equal(fs.statSync(path.join(directory, 'resident-agents.json')).mode & 0o777, 0o600);
  assert.deepEqual(createStore(directory).read().agents, [agent]);
  assert.equal(store.save({ ...agent, id: 'two' }).ok, false);
  const knowledge = [{ name: 'ルール', path: path.join(directory, 'missing'), when: '実装', alwaysRead: false }];
  assert.deepEqual(store.save({ ...agent, knowledge }).missing, [true]);
  assert.equal(store.remove(agent.id).ok, true);
  assert.equal(store.read().agents.length, 0);
  for (const value of ['{', 'null', '{"version":1,"agents":[{}]}']) {
    fs.writeFileSync(path.join(directory, 'resident-agents.json'), value);
    assert.ok(store.read().error);
    assert.equal(store.save(agent).ok, false);
    assert.equal(fs.readFileSync(path.join(directory, 'resident-agents.json'), 'utf8'), value);
  }
});

test('既存定義の保存で並び順と先頭の定義を変えない', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-order-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createStore(directory);
  for (const [id, name] of [['one', '先頭'], ['two', '中央'], ['three', '末尾']]) {
    assert.equal(store.save({ ...agent, id, name }).ok, true);
  }
  for (const [id, name] of [['one', '先頭更新'], ['two', '中央更新']]) {
    assert.equal(store.save({ ...agent, id, name }).ok, true);
    assert.deepEqual(createStore(directory).read().agents.map(value => value.id), ['one', 'two', 'three']);
  }
});
