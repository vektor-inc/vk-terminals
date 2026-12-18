'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createResidentAdapter } = require('../utils/residentAgentAdapter');
const { createResidentFiles, agentKey, atomicWrite } = require('../utils/residentAgentFiles');
const TOKEN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-adapter-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory);
  files.writeInstructions('one', 'ROLE');
  const panes = new Map();
  const tokens = new Map();
  const notifications = [];
  const adapter = createResidentAdapter({ dataDirectory: directory, files,
    listPtys: () => [...panes], getPty: id => panes.get(id),
    holder: () => ({ command: args => tokens.get(args[args.indexOf('-t') + 1]) || '' }),
    restoreLifecycle: async () => {}, send: (...args) => notifications.push(args),
  });
  function add(id, token) {
    panes.set(id, { isTmuxPane: true, windowId: '@' + id }); tokens.set('@' + id, token);
    const file = path.join(directory, 'resident-agents', `${agentKey('one')}-${token}.launch`);
    atomicWrite(file, JSON.stringify({ id: 'one', token, engine: 'codex', definitionHash: 'hash', conversationId: OTHER }));
    atomicWrite(file + '.result', JSON.stringify({ token, pid: 123, exited: true, conversationId: OTHER }));
  }
  return { adapter, add, notifications, directory };
}

test('保持役の token と起動票を照合し、保存前に変わったペイン番号も復元する', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  const restored = await f.adapter.restore({ id: 'one', termId: '2', ownerToken: OTHER });
  assert.equal(restored.termId, '9');
  assert.equal(restored.token, TOKEN);
  assert.equal(restored.conversationId, OTHER);
  assert.equal(f.adapter.owns('9'), true);
  assert.deepEqual(f.notifications[0], ['terminal:set-lock', '9', { close: false }]);
});

test('同じ定義を名乗る保持ペインが複数なら推測で1件を選ばない', async t => {
  const f = fixture(t);
  f.add('2', TOKEN); f.add('3', OTHER);
  await assert.rejects(f.adapter.restore({ id: 'one' }), /Multiple resident panes/);
  assert.equal(f.adapter.owns('2'), true);
});

test('A3: 所有者が一致しない停止は成功として返さない', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  await f.adapter.restore({ id: 'one' });
  await assert.rejects(f.adapter.stop({ termId: '9', token: OTHER }), /ownership mismatch/);
});

test('A2: 非同期プロセス表の取得失敗は不明、PIDの消失だけを死亡とする', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-生存-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  const file = path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  atomicWrite(file, JSON.stringify({ id: 'one', token: TOKEN, engine: 'codex' }));
  atomicWrite(file + '.result', JSON.stringify({ token: TOKEN, pid: 123, lstart: 'Fri Dec 18 10:00:00 2026' }));
  let table;
  const adapter = createResidentAdapter({ dataDirectory: directory, files, listPtys: () => [['9', { isTmuxPane: true, windowId: '@9' }]],
    holder: () => ({ command: () => TOKEN }), getPty: () => ({}), restoreLifecycle: async () => { throw new Error('timeout'); }, send() {},
    listProcesses: async () => { if (!table) throw new Error('timeout'); return table; } });
  await adapter.restore({ id: 'one' });
  assert.equal(await adapter.alive({ termId: '9', token: TOKEN }), null);
  // ランナーだけが動いていて、CLI（子プロセス）がまだ無いあいだは、生存とは言わない（起動に失敗しているかもしれない）。
  table = new Map([[123, { pid: 123, ppid: 1, lstart: 'Fri Dec 18 10:00:00 2026' }]]);
  assert.equal(await adapter.alive({ termId: '9', token: TOKEN }), null);
  table.set(124, { pid: 124, ppid: 123, lstart: 'Fri Dec 18 10:00:01 2026' });
  assert.equal(await adapter.alive({ termId: '9', token: TOKEN }), true);
  table.clear();
  assert.equal(await adapter.alive({ termId: '9', token: TOKEN }), false);
});

test('A5/A6: 所有権の移行前の失敗では旧ペインを解放せず、実際の開始フォルダを記録する', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-replace-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  const file = path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  atomicWrite(file, JSON.stringify({ id: 'one', token: TOKEN, engine: 'codex', cwd: directory }));
  let stopped = 0;
  const adapter = createResidentAdapter({ dataDirectory: directory, files,
    listPtys: () => [['9', { isTmuxPane: true, windowId: '@9' }]],
    getPty: () => ({ cwd: directory }), getStartupDir: () => '/does/not/exist',
    holder: () => ({ command: () => TOKEN }), restoreLifecycle: async () => {}, send() {},
    shell: () => '/bin/zsh', executable: process.execPath,
    stopPane: async () => { stopped++; }, restart: async () => { throw new Error('staging failed'); } });
  await adapter.restore({ id: 'one' });
  await assert.rejects(adapter.launch({ agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex', model: '' }, agents: [],
    conversationId: null, token: OTHER, termId: '9', isCurrent: () => true }), error => !error.residentPaneReleased);
  assert.equal(stopped, 0);
  assert.equal(adapter.owns('9'), true);
  const config = JSON.parse(fs.readFileSync(path.join(directory, 'resident-agents', `${agentKey('one')}-${OTHER}.launch`)));
  assert.equal(config.cwd, fs.realpathSync(directory));
  await adapter.stop({ termId: '9', token: TOKEN });
  assert.equal(stopped, 1);
});


test('A7: Claude Code のフックで更新した ID をランナーの古い ID で戻さない', async t => {
  const f = fixture(t); f.add('9', TOKEN);
  await f.adapter.restore({ id: 'one', conversationId: OTHER });
  const launchPath = path.join(f.directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  const config = JSON.parse(fs.readFileSync(launchPath));
  atomicWrite(launchPath, JSON.stringify({ ...config, engine: 'claude' }));
  const remembered = [];
  f.adapter.setRuntime({ rememberConversation: (...args) => remembered.push(args) });
  f.adapter.rememberSession('9', TOKEN);
  await f.adapter.alive({ termId: '9', token: TOKEN, engine: 'claude' });
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0][2], TOKEN);
  const restored = await f.adapter.restore({ id: 'one', conversationId: OTHER });
  // 起動票も更新され、復元後に元の ID へ戻らない。
  assert.equal(restored.conversationId, TOKEN);
});

test('A5: 初回起動と後始末が両方失敗してもペインの所有権を調停側へ渡す', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-initial-failure-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  let registered;
  const adapter = createResidentAdapter({ dataDirectory: directory, files, getPty: () => ({}), getStartupDir: () => directory,
    createPane: async () => ({ termId: '9' }), send() {}, shell: () => '/bin/zsh', executable: process.execPath,
    restart: async () => { throw new Error('prepare failed'); }, stopPane: async () => { throw new Error('stop failed'); } });
  await assert.rejects(adapter.launch({ agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex' }, agents: [],
    token: TOKEN, isCurrent: () => true, onPane: id => { registered = id; } }));
  assert.equal(registered, '9');
  assert.equal(adapter.owns('9'), true);
});

for (const conversationId of [null, OTHER]) {
  test(`A17: 新規会話では古いcwdを捨てて設定の開始フォルダを使う (${conversationId})`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-cwd-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const files = createResidentFiles(directory);
    let created;
    const adapter = createResidentAdapter({ dataDirectory: directory, files, getPty: () => null, getStartupDir: () => directory,
      createPane: async cwd => { created = cwd; return { termId: '9' }; }, send() {}, shell: () => '/bin/zsh', executable: process.execPath,
      restart: async (id, engine, cmd, current, prepare) => { prepare({}); return true; } });
    await adapter.launch({ agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex' }, agents: [],
      cwd: os.tmpdir(), conversationId, token: TOKEN, isCurrent: () => true, onPane() {} });
    assert.equal(created, fs.realpathSync(directory));
  });
}
for (const cleanupFails of [false, true]) {
  test(`A18: 異常表示ペインの書き込み失敗も所有権を登録して回収する (${cleanupFails})`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-error-pane-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    let stopped = 0, registered;
    const adapter = createResidentAdapter({ dataDirectory: directory, getStartupDir: () => directory,
      createPane: async () => ({ termId: '9' }), stopPane: async () => { stopped++; if (cleanupFails) throw new Error('cleanup failed'); } });
    // 専用フォルダを用意しないことで atomicWrite を必ず失敗させる。
    await assert.rejects(adapter.retainErrorPane({ id: 'one' }, owned => { registered = owned; }));
    assert.equal(registered.termId, '9'); assert.equal(stopped, 1);
    assert.equal(adapter.owns('9'), cleanupFails);
  });
}
