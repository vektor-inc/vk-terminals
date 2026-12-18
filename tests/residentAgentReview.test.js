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
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, source, base_instructions: { text: 'x'.repeat(24000) } } }) + '\n');
    return 'n' + file;
  }
  const parent = rollout(UUID, 'cli');
  const child = rollout(OTHER, { subagent: { thread_spawn: { parent_thread_id: UUID, depth: 1, agent_path: '/child', agent_nickname: 'Child', agent_role: null } } });
  let output = [parent, child].join('\n');
  const execute = command => command === 'ps' ? '10 1\n11 10' : output;
  assert.equal(ownedCodexConversation(10, execute), UUID);
  output = child;
  assert.equal(ownedCodexConversation(10, execute), null);
  // 未確認の内部種別や壊れた形では既存 ID を維持する。
  for (const source of [{ subagent: { other: 'guardian' } }, { internal: 'unknown' },
    { subagent: {} }, { subagent: { thread_spawn: null } }, { subagent: { future: {} } },
    { subAgent: { thread_spawn: {} } }, { subagent: { thread_spawn: { parent_thread_id: UUID, depth: 1 } }, future: true }]) {
    output = [parent, rollout(OTHER, source)].join('\n');
    assert.equal(ownedCodexConversation(10, execute), null);
  }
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

test('A1: HTTP の閉じる・保護解除は常駐ペインだけ409で拒否する', () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  for (const endpoint of ['close-pane', 'set-lock']) {
    const begin = source.indexOf(`    if (req.method === 'POST' && url.pathname === '/api/${endpoint}')`);
    const end = endpoint === 'close-pane' ? source.indexOf('\n    res.writeHead(404', begin) : source.indexOf("\n    if (req.method === 'POST'", begin + 5);
    let status;
    const body = { termId: '9', lock: null };
    vm.runInNewContext(`(function(){${source.slice(begin, end)}\n})()`, {
      req: { method: 'POST' }, url: { pathname: `/api/${endpoint}` },
      isForbiddenOrigin: () => false, readJsonBody: (_req, _res, _limit, callback) => callback(JSON.stringify(body)),
      res: { writeHead: code => { status = code; }, end() {} }, ptys: new Map([['9', {}]]),
      residentAdapter: { owns: () => true }, win: { isDestroyed: () => false, webContents: { send() {} } },
      nextClosePaneRequestId: 1, setTimeout: () => 0, pendingClosePaneCallbacks: new Map(),
    });
    assert.equal(status, 409, endpoint);
  }
});

test('A4: 共通のPTY終了処理は最初に常駐監視を閉じる', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const begin = source.indexOf('async function cleanupPtys()');
  const end = source.indexOf('async function checkAndUpdate()', begin);
  const events = [];
  await vm.runInNewContext(source.slice(begin, end) + '\ncleanupPtys()', {
    clearInterval: () => events.push('timer'), residentTimer: 1,
    residentRuntime: { close: async () => events.push('resident') },
    saveHolderBackgroundWorkOwners: () => events.push('save'), lastPaneLayout: null,
    tmuxHolder: null, ptys: new Map(), exitingPtys: new Map(),
    terminateAllPtysAndWaitIncludingExiting: async () => events.push('pty'), agentLifecycles: { close: async () => {} },
  });
  assert.deepEqual(events.slice(0, 2), ['timer', 'resident']);
});

test('U1: 古い Claude Code の恒久エラーを表示文ではなくコードで返す', () => {
  const { buildResidentArguments } = require('../utils/residentAgentFiles');
  assert.throws(() => buildResidentArguments({ engine: 'claude', model: '', supportsSnapshot: false }), error => error.reason === 'claude-outdated');
});


test('A7: 途中・上限超過・壊れた候補が混じると既存IDを上書きしない', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-large-header-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'sessions/2026/12/18'); fs.mkdirSync(dir, { recursive: true });
  const file = id => path.join(dir, `rollout-date-${id}.jsonl`);
  fs.writeFileSync(file(UUID), JSON.stringify({ type: 'session_meta', payload: { id: UUID, source: 'cli', base_instructions: { text: 'x'.repeat(24000) } } }) + '\n');
  const execute = command => command === 'ps' ? '10 1' : 'n' + file(OTHER) + '\nn' + file(UUID);
  for (const bad of ['{', 'x'.repeat(1024 * 1024 + 1), '{}\n']) {
    fs.writeFileSync(file(OTHER), bad);
    assert.equal(ownedCodexConversation(10, execute), null);
  }
});
