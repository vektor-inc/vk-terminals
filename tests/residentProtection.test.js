'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { agentKey } = require('../utils/residentAgentFiles');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

// main.js の、保護の対象の判定（アダプターの所有 または 復元で照合済み）と、HTTP の閉鎖・保護解除の入口を、実物のまま動かす。
function braceBlock(text, startMarker) {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, startMarker);
  let depth = 0;
  for (let i = text.indexOf('{', start); i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  throw new Error('unbalanced');
}
// definitions: 今の定義（既定は one だけ）。null は定義を読めない状態。provisional: 作成の途中の保護の印を持つ番号。
function mainWiring({ ptys, owned, directory, definitions = [{ id: 'one' }], provisional = new Set() }) {
  const wiring = braceBlock(source, 'function isProtectedResidentPane') + braceBlock(source, 'function currentResidentDefinitionIds');
  const context = { require: request => require(request.startsWith('./') ? path.join(__dirname, '..', request) : request), ptys, residentAdapter: { owns: id => owned.has(String(id)) }, DATA_DIR: directory,
    residentAgents: { read: () => definitions ? { agents: definitions, error: '' } : { agents: [], error: '読めません' } },
    provisionalResidentPanes: { has: id => provisional.has(String(id)) } };
  vm.runInNewContext(wiring, context);
  return context;
}
function endpoint(name, context) {
  const block = braceBlock(source, `if (req.method === 'POST' && url.pathname === '/api/${name}')`);
  const sent = [];
  Object.assign(context, {
    isForbiddenOrigin: () => false,
    readJsonBody: (req, res, limit, callback) => callback(req.body),
    win: { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } },
    pendingClosePaneCallbacks: new Map(), nextClosePaneRequestId: 1, setTimeout: () => 0, clearTimeout: () => {},
    lastPaneLayout: null, applyPaneStateToLayout: layout => layout, LOG_PREFIX: 'test',
  });
  const run = vm.runInNewContext(`(function (req, res, url) { ${block} })`, context);
  return async body => {
    const res = { status: null, payload: null, writeHead(status) { this.status = status; }, end(text) { this.payload = text; } };
    run({ method: 'POST', body: JSON.stringify(body) }, res, { pathname: `/api/${name}` });
    return { status: res.status, sent };
  };
}

const TOKEN = '11111111-1111-4111-8111-111111111111';
function protectionDirectory(t, { ticket = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-protect-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'resident-agents'));
  if (ticket) fs.writeFileSync(path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`), '{}');
  return directory;
}

test('常駐ペインの保護の判定を揃える: トークンと起動票の名前を持つペインは、アダプターへの登録の前から HTTP の閉鎖と保護解除を409で拒否する', async t => {
  const ptys = new Map([['7', { residentToken: TOKEN }], ['8', { residentToken: null }], ['9', { residentToken: TOKEN }]]);
  const owned = new Set();
  const directory = protectionDirectory(t);
  const context = mainWiring({ ptys, owned, directory });
  const close = endpoint('close-pane', context);
  const lock = endpoint('set-lock', context);
  assert.equal((await close({ termId: '7' })).status, 409);
  assert.equal((await close({ termId: 7 })).status, 409);
  assert.equal((await lock({ termId: '7', lock: null })).status, 409);
  assert.equal((await lock({ termId: '7', lock: { close: true } })).status, 409);
  assert.equal((await lock({ termId: '7', lock: { close: false } })).status, 200);
  // トークンの無いペインは通常のペインと同じ。
  assert.notEqual((await close({ termId: '8' })).status, 409);
  assert.equal((await lock({ termId: '8', lock: null })).status, 200);
  // アダプターが所有するペインは、トークンが無くても拒否する。
  owned.add('8');
  assert.equal((await close({ termId: '8' })).status, 409);
});

test('常駐ペインの保護の判定を揃える: 起動票が無くなった・ペインが終了した番号は、保護が残らない（その場の計算で、覚えた表を持たない）', async t => {
  const pane7 = { residentToken: TOKEN };
  const ptys = new Map([['7', pane7]]);
  const directory = protectionDirectory(t);
  const context = mainWiring({ ptys, owned: new Set(), directory });
  const lock = endpoint('set-lock', context);
  assert.equal((await lock({ termId: '7', lock: null })).status, 409);
  fs.rmSync(path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`)); // 停止・削除で起動票が消えた
  assert.equal((await lock({ termId: '7', lock: null })).status, 200);
  ptys.delete('7'); ptys.set('7', {}); // 終了して、同じ番号が別のペインへ使い回された
  assert.equal((await lock({ termId: '7', lock: null })).status, 200);
});

test('常駐ペインの保護を作成の時点から付ける: 作成の途中の印があるペインは、アダプターの所有の前から HTTP の閉鎖を409で拒否し、印が消えれば通常ペイン', async t => {
  const ptys = new Map([['7', {}]]);
  const provisional = new Set(['7']);
  const context = mainWiring({ ptys, owned: new Set(), directory: protectionDirectory(t, { ticket: false }), provisional });
  const close = endpoint('close-pane', context);
  assert.equal((await close({ termId: '7' })).status, 409);
  provisional.delete('7'); // 所有者になった・作成に失敗した・終了した
  assert.notEqual((await close({ termId: '7' })).status, 409);
});

test('定義の無い常駐ペインは通常のペイン: 起動票の鍵が今の定義のどれにも一致しなければ、トークンがあっても保護しない。アダプターが所有している間は保護する', async t => {
  const ptys = new Map([['7', { residentToken: TOKEN }]]);
  const owned = new Set();
  const definitions = [{ id: 'two' }];
  const context = mainWiring({ ptys, owned, directory: protectionDirectory(t), definitions });
  const close = endpoint('close-pane', context);
  const lock = endpoint('set-lock', context);
  assert.notEqual((await close({ termId: '7' })).status, 409); // 鍵 one の定義が無い
  assert.equal((await lock({ termId: '7', lock: null })).status, 200);
  owned.add('7');
  assert.equal((await close({ termId: '7' })).status, 409); // 所有している間は常駐のまま
  owned.delete('7');
  definitions.push({ id: 'one' }); // 定義が戻れば常駐
  assert.equal((await close({ termId: '7' })).status, 409);
});

test('定義の無い常駐ペインは通常のペイン: 定義を読めないときは、今までどおり起動票の名前だけで常駐とする', async t => {
  const ptys = new Map([['7', { residentToken: TOKEN }]]);
  const context = mainWiring({ ptys, owned: new Set(), directory: protectionDirectory(t), definitions: null });
  const close = endpoint('close-pane', context);
  assert.equal((await close({ termId: '7' })).status, 409);
});

// 定義の削除が済んだ通知のあとに、常駐でなくなったペインを画面へ知らせる（main の実物）。
function demotionWiring({ ptys, owned, directory, definitions = [], sent = [] }) {
  const context = mainWiring({ ptys, owned, directory, definitions });
  const wiring = braceBlock(source, 'function notifyResidentState') + braceBlock(source, 'function announceDemotedResidentPanes');
  const notified = [];
  context.residentAdapter.notify = state => notified.push(state);
  context.win = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } };
  vm.runInNewContext(wiring, context);
  return { context, sent, notified };
}

test('定義の無い常駐ペインは通常のペイン: 定義の削除が済んだ通知のあと、まだ動いていて常駐でなくなったペイン（トークンを持つもの）だけを画面へ知らせる', t => {
  const ptys = new Map([['7', { residentToken: TOKEN }], ['8', { residentToken: null }], ['9', { residentToken: TOKEN }]]);
  const f = demotionWiring({ ptys, owned: new Set(['9']), directory: protectionDirectory(t), definitions: [] });
  f.context.notifyResidentState({ id: 'one', status: 'running' }); // 削除ではない通知では知らせない
  assert.deepEqual(f.sent, []);
  f.context.notifyResidentState({ id: 'one', deleted: true });
  assert.equal(f.notified.length, 2); // 通常の通知も必ず流す
  assert.equal(JSON.stringify(f.sent), JSON.stringify([['resident-agents:demoted', ['7']]])); // 元から通常のペイン（8）・所有しているペイン（9）は送らない
});

test('定義の無い常駐ペインは通常のペイン: 正常な削除でペインが終了した後、所有しているペイン・定義が読めない間は知らせない（一度も通常ペインとして出ない）', t => {
  const ptys = new Map([['7', { residentToken: TOKEN }]]);
  const owned = new Set(['7']);
  const f = demotionWiring({ ptys, owned, directory: protectionDirectory(t), definitions: [] });
  f.context.notifyResidentState({ id: 'one', deleted: true });
  assert.deepEqual(f.sent, []); // 所有している間は常駐のまま
  owned.delete('7'); ptys.delete('7'); // ランタイムがペインを終了し終えた
  f.context.notifyResidentState({ id: 'one', deleted: true });
  assert.deepEqual(f.sent, []);
  const unreadable = demotionWiring({ ptys: new Map([['7', { residentToken: TOKEN }]]), owned: new Set(), directory: protectionDirectory(t), definitions: null });
  unreadable.context.notifyResidentState({ id: 'one', deleted: true });
  assert.deepEqual(unreadable.sent, []); // 定義を読めない間は常駐のまま
  const noWindow = demotionWiring({ ptys: new Map([['7', { residentToken: TOKEN }]]), owned: new Set(), directory: protectionDirectory(t), definitions: [] });
  noWindow.context.win = null;
  noWindow.context.notifyResidentState({ id: 'one', deleted: true }); // ウィンドウが無くても例外にしない
  assert.equal(noWindow.notified.length, 1);
  const failing = demotionWiring({ ptys: new Map([['7', { residentToken: TOKEN }]]), owned: new Set(), directory: protectionDirectory(t), definitions: [] });
  failing.context.console = { warn: () => {} };
  failing.context.win = { isDestroyed: () => false, webContents: { send: () => { throw new Error('Object has been destroyed'); } } };
  failing.context.notifyResidentState({ id: 'one', deleted: true }); // 送れなくても、削除の処理を失敗にしない
  assert.equal(failing.notified.length, 1);
});

test('定義の無い常駐ペインの扱いを揃える: ランタイムが動いていない起動では、定義の削除の保存の直後に main が同じ判定をして知らせる（ペインは終了しない）', t => {
  for (const runtime of [null, {}]) {
    const ptys = new Map([['7', { residentToken: TOKEN }]]);
    const f = demotionWiring({ ptys, owned: new Set(), directory: protectionDirectory(t), definitions: [] });
    const handlers = new Map();
    const calls = [];
    Object.assign(f.context, { ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, assertResidentDefinitionSender() {}, residentRuntime: runtime,
      residentAgents: { read: () => ({ agents: [], error: '' }), remove: () => ({ ok: true }) }, reconcileResidents: () => calls.push('reconcile'), notifyResidentDefinitionsChanged: () => calls.push('definitions') });
    const start = source.indexOf("ipcMain.handle('resident-agents:remove'");
    vm.runInNewContext(source.slice(start, source.indexOf('// サイドバーの一覧が、再起動しなくても', start)), f.context);
    assert.equal(f.context.ipcMain.handle !== undefined, true);
    handlers.get('resident-agents:remove')({}, 'one');
    assert.equal(f.sent.length, runtime ? 0 : 1); // ランタイムがあれば、ランタイムの削除処理のあとの通知に任せる
    assert.equal(ptys.has('7'), true); // ペインは終了しない
  }
});

// 保存・復元で、常駐の保護のロックを利用者・API のロックとして残さない（ウィンドウの作り直し）。
test('定義の無い常駐ペインの扱いを揃える: ウィンドウの作り直しで、トークンを持ち常駐でなくなったペインは以前保存されたロックを外し、利用者・API のロックは残す', t => {
  const ptys = new Map([['7', { residentToken: TOKEN }], ['8', {}], ['9', { residentToken: TOKEN }]]);
  const owned = new Set(['9']);
  const definitions = [];
  const context = mainWiring({ ptys, owned, directory: protectionDirectory(t), definitions });
  const { planLivePaneReattach } = require('../utils/windowLifecycle');
  context.planLivePaneReattach = planLivePaneReattach;
  context.os = os;
  context.backgroundWork = { isRunning: () => false };
  context.outputReplay = { hold() {} };
  context.lastPaneLayout = { order: [], stashOrder: [], focusedPaneId: null, panes: [
    { termId: '7', paneId: 'pane-7', lock: { close: false } }, // 以前の版が保存した常駐のロック
    { termId: '8', paneId: 'pane-8', lock: { close: false } }, // 利用者・API が付けたロック
    { termId: '9', paneId: 'pane-9', lock: { close: false } },
  ] };
  for (const pane of ptys.values()) pane.isTmuxPane = false;
  vm.runInNewContext(braceBlock(source, 'function residentMarks') + braceBlock(source, 'function reattachLiveTerminalPanes'), context);
  const plan = context.reattachLiveTerminalPanes();
  const lockOf = id => plan.panes.find(pane => pane.id === id).lock;
  assert.equal(lockOf('7'), null); // 定義が無く、所有もしていない: 外す
  assert.equal(lockOf('8').close, false); // トークンの無いペインのロックは残す
  assert.equal(lockOf('9').close, false); // 所有している常駐は、保護のロックを付ける
  assert.equal(plan.panes.find(pane => pane.id === '9').resident, true);
  assert.equal(plan.panes.find(pane => pane.id === '7').resident, undefined);
});

// 通常ペイン用の再起動 API は、常駐ペインを対象にしない（常駐ペインの保護の判定を揃える）。
function restartEndpoint({ protectedNow, onGate = () => {} }) {
  const block = braceBlock(source, "if (req.method === 'POST' && url.pathname === '/api/restart-agent')");
  const calls = { policy: 0, slot: 0 };
  const request = { ok: true, termId: '7', engine: 'claude', expectedGeneration: 1 };
  const context = {
    isForbiddenOrigin: () => false,
    readJsonBody: (req, res, limit, callback) => { context.pending = callback(JSON.stringify(request)); },
    validateRestartAgentRequest: () => ({ ...request }), isValidEngine: () => true, isValidModelForEngine: () => true,
    validateCodexLaunchOptions: () => true, validateClaudeSettingsPresetForEngine: () => true, isValidConversationId: () => true,
    isExistingDirectory: async () => true, ptys: new Map([['7', {}]]), agentGenerations: new Map([['7', 1]]),
    isProtectedResidentPane: () => protectedNow.value,
    resolveCodexLaunchOptions: () => { calls.policy++; return { ok: true }; },
    locateResumeConversation: async () => ({ ok: true }),
    githubReachabilityCheck: () => {},
    runGitHubReachabilityGate: async (_policy, { proceed }) => { onGate(); return proceed(); },
    ptyShutdownGate: { isPaneCreationBlocked: () => false }, win: { isDestroyed: () => false },
    restartAgentOperations: new Map(), RESTART_AGENT_QUEUE_TIMEOUT_MS: 1000,
    claimPaneRestartSlot: () => { calls.slot++; return { slot: {}, release() {} }; },
    Date, Promise, setTimeout, clearTimeout, console: { error() {}, warn() {} }, LOG_PREFIX: 'test',
  };
  const run = vm.runInNewContext(`(function (req, res, url) { ${block} })`, context);
  return async () => {
    const res = { status: null, headersSent: false, writeHead(status) { this.status = status; }, end() {} };
    run({ method: 'POST' }, res, { pathname: '/api/restart-agent' });
    await context.pending;
    return { status: res.status, calls };
  };
}

test('常駐ペインの保護の判定を揃える: 通常ペイン用の再起動 API は、対象の取得直後と直列化の待ちのあとの両方で、常駐ペインを409で拒否する', async () => {
  const atStart = { value: true };
  const first = await restartEndpoint({ protectedNow: atStart })();
  assert.equal(first.status, 409);
  assert.equal(first.calls.policy, 0); // 外部通信・準備の前に断る
  // 待ちの間に常駐ペインになった場合（到達確認のあと）も、起動の準備へ進まず断る。
  const later = { value: false };
  const second = await restartEndpoint({ protectedNow: later, onGate: () => { later.value = true; } })();
  assert.equal(second.status, 409);
  assert.equal(second.calls.slot, 0);
  // 常駐ペインでなければ従来どおり進む（409 にならない）。
  const normal = await restartEndpoint({ protectedNow: { value: false } })();
  assert.notEqual(normal.status, 409);
});
