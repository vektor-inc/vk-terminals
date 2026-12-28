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

// 実ファイルの更新時刻を固定し、同じ CLI が複数会話を開く状態を再現する。
function conversationFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-conversation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'sessions/2026/12/18'); fs.mkdirSync(directory, { recursive: true });
  const files = new Map();
  const rollout = (id, source, time = 100) => {
    const file = path.join(directory, `rollout-date-${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, source, base_instructions: { text: 'x'.repeat(24000) } } }) + '\n');
    fs.utimesSync(file, time, time); files.set(id, file);
    return 'n' + file;
  };
  let output = '';
  return { rollout, files, output: value => { output = value; },
    execute: command => command === 'ps' ? '10 1\n11 10\n12 11\n20 1' : output };
}

test('A7: /new 後の初回書き込みがある cli 会話を選ぶ', t => {
  const f = conversationFixture(t);
  f.output(['p11', f.rollout(UUID, 'cli', 100), f.rollout(OTHER, 'cli', 200)].join('\n'));
  assert.equal(ownedCodexConversation(10, f.execute), OTHER);
});

test('A7: 元の会話に戻って書き込むと元の ID を選ぶ', t => {
  const f = conversationFixture(t);
  f.output(['p11', f.rollout(UUID, 'cli', 300), f.rollout(OTHER, 'cli', 200)].join('\n'));
  assert.equal(ownedCodexConversation(10, f.execute), UUID);
});

test('A7: 遅延書き込みで旧会話に戻っても次の書き込みで新会話を選び直す', t => {
  const f = conversationFixture(t);
  f.output(['p11', f.rollout(UUID, 'cli', 100), f.rollout(OTHER, 'cli', 200)].join('\n'));
  assert.equal(ownedCodexConversation(10, f.execute), OTHER);
  fs.utimesSync(f.files.get(UUID), 300, 300);
  assert.equal(ownedCodexConversation(10, f.execute), UUID);
  fs.utimesSync(f.files.get(OTHER), 400, 400);
  assert.equal(ownedCodexConversation(10, f.execute), OTHER);
});

test('A7: 最新時刻が同じなら null、同じファイルの複数 FD は重複候補にしない', t => {
  const f = conversationFixture(t);
  const parent = f.rollout(UUID, 'cli');
  f.output(['p11', parent, parent].join('\n'));
  assert.equal(ownedCodexConversation(10, f.execute), UUID);
  f.output(['p11', parent, f.rollout(OTHER, 'cli')].join('\n'));
  assert.equal(ownedCodexConversation(10, f.execute), null);
});

test('A27: cli と未知の種別が同時に開いていても cli を選ぶ', t => {
  const f = conversationFixture(t);
  const parent = f.rollout(UUID, 'cli');
  for (const source of [{ subagent: { thread_spawn: { parent_thread_id: UUID, depth: 1 } } },
    { subagent: { other: 'guardian' } }, { internal: 'unknown' }, 'future', null,
    { subagent: {} }, { subagent: { thread_spawn: null } }, { subAgent: {} }]) {
    const child = f.rollout(OTHER, source, 500);
    f.output(['p11', parent, child].join('\n'));
    assert.equal(ownedCodexConversation(10, f.execute), UUID);
    f.output(['p11', child].join('\n'));
    assert.equal(ownedCodexConversation(10, f.execute), null);
  }
});

test('A7: 内側の別 Codex と他ペインの新しい cli 会話を選ばない', t => {
  const f = conversationFixture(t);
  const parent = f.rollout(UUID, 'cli', 100);
  const nested = f.rollout(OTHER, 'cli', 500);
  // lsof の列挙順に依存せず、起動 CLI に最も近い保持プロセスを選ぶ。
  for (const output of [[ 'p12', nested, 'p11', parent, 'p20', nested ],
    [ 'p11', parent, 'p12', nested ], [ 'p10', parent, 'p11', nested ]]) {
    f.output(output.join('\n'));
    assert.equal(ownedCodexConversation(10, f.execute), UUID);
  }
});

test('U1: 理由コードから日本語の実行できる復旧手順を返す', () => {
  // #730 でカードから再開できるようになったため、再開で復旧を試せる理由だけ「再開」を案内する。
  for (const code of ['cli-missing', 'claude-outdated', 'launcher-timeout', 'cli-exited', 'ownership-mismatch']) {
    const message = residentMessage(code, 'codex');
    assert.match(message, /サイドバーの「再開」/);
    assert.doesNotMatch(message, /ENOENT|--system-prompt/);
  }
  // 停止の失敗は、自動でやり直す理由（restore-failed と同じ書き方）。
  assert.equal(residentMessage('stop-failed', 'codex'), '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。');
  // 再開しても直らない理由は、従来どおり定義の削除・アプリの起動し直しを案内する。
  for (const code of ['duplicate-panes', 'record-corrupt', 'restore-failed']) {
    const message = residentMessage(code, 'codex');
    assert.match(message, /削除/);
    assert.doesNotMatch(message, /「再開」|ENOENT|--system-prompt/);
  }
});

test('U13・U14: restore-failed と ownership-mismatch の文は「所有権」を使わず、待つ目安と次の操作を案内する', () => {
  const failed = residentMessage('restore-failed', 'codex');
  assert.equal(failed, '前回のペインを引き継げませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。定義の編集と削除はできます。');
  const mismatch = residentMessage('ownership-mismatch', 'codex');
  assert.match(mismatch, /^前回のペインを確認できません。/);
  for (const code of ['restore-failed', 'ownership-mismatch', 'duplicate-panes', 'record-corrupt']) assert.doesNotMatch(residentMessage(code, 'codex'), /所有権/);
});

test('A9: Windows では常駐処理を始めず、状態問い合わせは未対応を返す', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.slice(source.indexOf('function startResidents()'), source.indexOf('let residentDefinitionsUnreadable'));
  vm.runInNewContext(start + '\nstartResidents();', { process: { platform: 'win32' }, residentAdapter: null });
  const handle = source.slice(source.indexOf('async function handleResidentCommand('), source.indexOf("ipcMain.handle('resident-agents:stop'"));
  const sender = {};
  const result = await vm.runInNewContext(handle + "\nhandleResidentCommand({ sender }, 'states');", {
    process: { platform: 'win32' }, assertResidentDefinitionSender: () => {}, sender, residentAgents: { read: () => ({ agents: [{ id: 'one' }] }) },
  });
  assert.equal(result[0].reason, 'platform-unsupported');
  assert.equal(result[0].termId, null);
});

test('S2: 状態の取得・停止・再開も、定義の IPC と同じ送信元の確認を通す（送信元の確認を揃える）', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const assertSender = source.slice(source.indexOf('function assertResidentDefinitionSender('), source.indexOf("ipcMain.handle('resident-agents:read'"));
  const handle = source.slice(source.indexOf('async function handleResidentCommand('), source.indexOf("ipcMain.handle('resident-agents:stop'"));
  const { isInternalBrowserSender } = require('../utils/internalBrowserSender');
  const calls = [];
  const webContents = { mainFrame: { id: 'main' } };
  const win = { webContents, isDestroyed: () => false };
  const context = {
    process: { platform: 'darwin' }, win, calls,
    isInternalBrowserSender: event => isInternalBrowserSender(event, win),
    residentAgents: { read: () => ({ agents: [] }) },
    residentRuntime: { states: () => [], stop: async id => { calls.push(['stop', id]); }, resume: async id => { calls.push(['resume', id]); } },
  };
  vm.createContext(context);
  vm.runInContext(assertSender + handle, context);
  const run = (event, action, id) => { context.event = event; return vm.runInContext(`handleResidentCommand(event, ${JSON.stringify(action)}, ${JSON.stringify(id)})`, context); };
  const rejected = [{ sender: {} }, { sender: webContents, senderFrame: { id: 'child' } }, { sender: webContents }];
  for (const action of ['stop', 'resume', 'states']) {
    for (const event of rejected) await assert.rejects(run(event, action, 'one'), /Invalid resident IPC sender/, action);
    await run({ sender: webContents, senderFrame: webContents.mainFrame }, action, 'one');
  }
  assert.deepEqual(calls, [['stop', 'one'], ['resume', 'one']]);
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
      isProtectedResidentPane: () => true, win: { isDestroyed: () => false, webContents: { send() {} } },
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
    clearInterval: () => events.push('timer'), residentTimer: 1, holderRetryTimer: null,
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
  const execute = command => command === 'ps' ? '10 1' : 'p10\nn' + file(OTHER) + '\nn' + file(UUID);
  for (const bad of ['{', 'x'.repeat(1024 * 1024 + 1), '{}\n', JSON.stringify({ type: 'session_meta', payload: { id: UUID, source: 'future' } }) + '\n']) {
    fs.writeFileSync(file(OTHER), bad);
    assert.equal(ownedCodexConversation(10, execute), null);
  }
});

test('A174: 停止がやり直しへ引き継がれたことを、対象の常駐の状態に付けて画面へ返す', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const handle = source.slice(source.indexOf('async function handleResidentCommand('), source.indexOf("ipcMain.handle('resident-agents:stop'"));
  const run = result => vm.runInNewContext(handle + "\nhandleResidentCommand({}, 'stop', 'one');", {
    process: { platform: 'darwin' }, assertResidentDefinitionSender: () => {}, residentPaneWatch: { panes: () => [] },
    residentRuntime: { stop: async () => result, states: () => [{ id: 'one' }, { id: 'two' }] },
  });
  assert.deepEqual((await run({ superseded: true })).map(state => state.stopSuperseded === true), [true, false]);
  assert.deepEqual((await run(undefined)).map(state => 'stopSuperseded' in state), [false, false]);
});
