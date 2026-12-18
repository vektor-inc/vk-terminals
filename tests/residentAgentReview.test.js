'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { ownedCodexConversation } = require('../utils/residentAgentRunner');
const { residentMessage } = require('../utils/residentAgentErrors');
const UUID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

test('A7: Codex の会話切替を追跡し、子会話・曖昧な分岐では推測しない', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-conversation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'sessions/2026/12/18'); fs.mkdirSync(directory, { recursive: true });
  function rollout(id, source) {
    const file = path.join(directory, `rollout-date-${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, source } }) + '\n');
    return 'n' + file;
  }
  const parent = rollout(UUID, 'cli');
  const child = rollout(OTHER, { subagent: { thread_spawn: { parent_thread_id: UUID } } });
  let output = [parent, child].join('\n');
  const execute = command => command === 'ps' ? '10 1\n11 10' : output;
  assert.equal(ownedCodexConversation(10, execute), UUID);
  output = rollout(OTHER, 'cli');
  assert.equal(ownedCodexConversation(10, execute), OTHER);
  output += '\n' + parent;
  assert.equal(ownedCodexConversation(10, execute), null);
});

test('U1: 理由コードから日本語の実行できる復旧手順を返す', () => {
  for (const code of ['cli-missing', 'claude-outdated', 'duplicate-panes', 'launcher-timeout', 'cli-exited']) {
    const message = residentMessage(code, 'codex');
    assert.match(message, /保存|起動し直/);
    assert.doesNotMatch(message, /「再開」|ENOENT|--system-prompt/);
  }
});

test('A9: Windows では常駐処理を始めず、状態問い合わせは未対応を返す', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.slice(source.indexOf('function startResidents()'), source.indexOf('function reconcileResidents()'));
  vm.runInNewContext(start + '\nstartResidents();', { process: { platform: 'win32' }, residentAdapter: null });
  const handle = source.slice(source.indexOf('async function handleResidentCommand('), source.indexOf("ipcMain.handle('resident-agents:stop'"));
  const sender = {};
  const result = await vm.runInNewContext(handle + "\nhandleResidentCommand({ sender }, 'states');", {
    process: { platform: 'win32' }, win: { webContents: sender }, sender, residentAgents: { read: () => ({ agents: [{ id: 'one' }] }) },
  });
  assert.equal(result[0].reason, 'platform-unsupported');
  assert.equal(result[0].termId, null);
});
