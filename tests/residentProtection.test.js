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
function mainWiring({ ptys, owned, directory }) {
  const wiring = braceBlock(source, 'function isProtectedResidentPane');
  const context = { require: request => require(request.startsWith('./') ? path.join(__dirname, '..', request) : request), ptys, residentAdapter: { owns: id => owned.has(String(id)) }, DATA_DIR: directory };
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
