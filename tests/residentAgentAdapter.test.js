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
  return { adapter, add, notifications };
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
  assert.equal(f.adapter.owns('2'), false);
});
