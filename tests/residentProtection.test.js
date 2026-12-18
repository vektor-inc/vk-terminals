'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createResidentProtection } = require('../utils/residentProtection');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function protection({ owned = new Set(), live = new Map(), results = new Map(), clock = { value: 1000 } } = {}) {
  const queries = [];
  const subject = createResidentProtection({ isOwned: id => owned.has(id), isLive: (id, pane) => live.get(id) === pane,
    recheck: id => { queries.push(id); const result = results.get(id) ?? 'match'; if (result instanceof Error) throw result; return result; }, now: () => clock.value });
  return { subject, owned, live, results, queries, clock };
}
const paneA = { name: 'a' };

test('復元直後も閉鎖の保護を適用する: 復元で照合できたペインは、アダプターへの登録の前から保護の対象', () => {
  const { subject, live } = protection();
  live.set('7', paneA);
  assert.equal(subject.isProtected('7'), false);
  subject.mark(7, paneA);
  assert.equal(subject.isProtected('7'), true);
  assert.equal(subject.isProtected(7), true);
  assert.equal(subject.isProtected('8'), false);
});

test('復元直後の保護の記録は、アダプターへ引き継がれたとき・ペインが終了したとき・所有権が無いと分かったときに消える', () => {
  const { subject, owned, live, results } = protection();
  for (const id of ['7', '8', '9']) { live.set(id, { id }); subject.mark(id, live.get(id)); }
  // アダプターへ引き継がれた: 以後はアダプターの所有が正で、覚えた番号は消える。
  owned.add('7');
  assert.equal(subject.isProtected('7'), true);
  assert.equal(subject.size(), 2);
  owned.delete('7');
  assert.equal(subject.isProtected('7'), false);
  // ペインが終了した: 同じ番号が別のペインに使われても保護し続けない。
  live.delete('8');
  live.set('8', { other: true }); // 判定の前に、同じ番号が別のペインに使われた
  assert.equal(subject.isProtected('8'), false);
  // 復元が済み、照合し直して常駐に該当しないと分かった。
  results.set('9', 'none');
  subject.settle();
  assert.equal(subject.isProtected('9'), false);
  assert.equal(subject.size(), 0);
  // 明示的な解放（ペインの終了通知）。
  live.set('10', paneA); subject.mark('10', paneA);
  subject.release('10');
  assert.equal(subject.isProtected('10'), false);
});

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
function mainWiring({ ptys, owned }) {
  const wiring = source.slice(source.indexOf('const residentProtection = '), source.indexOf('function startResidents() {'));
  const context = { require: request => require(request.startsWith('./') ? path.join(__dirname, '..', request) : request), ptys, residentAdapter: { owns: id => owned.has(String(id)) }, residentProtection: null,
    residentAgents: { read: () => ({ agents: [], error: '' }) }, DATA_DIR: require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'resident-protection-')), tmuxHolder: null, LOG_PREFIX: 'test' };
  vm.runInNewContext(wiring.replace('const residentProtection =', 'residentProtection ='), context);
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

test('復元直後（アダプターへの登録の前）の常駐ペインは、HTTP の閉鎖と保護解除を409で拒否する', async () => {
  const pane7 = {};
  const ptys = new Map([['7', pane7], ['8', {}]]);
  const owned = new Set();
  const context = mainWiring({ ptys, owned });
  const close = endpoint('close-pane', context);
  const lock = endpoint('set-lock', context);
  // 照合されていないペインは、通常のペインと同じ（拒否しない）。
  assert.notEqual((await close({ termId: '7' })).status, 409);
  context.residentProtection.mark('7', pane7);
  assert.equal((await close({ termId: '7' })).status, 409);
  assert.equal((await close({ termId: 7 })).status, 409);
  assert.equal((await lock({ termId: '7', lock: null })).status, 409);
  assert.equal((await lock({ termId: '7', lock: { close: true } })).status, 409);
  assert.equal((await lock({ termId: '7', lock: { close: false } })).status, 200);
  // 照合できていない別のペインは拒否しない。
  assert.notEqual((await close({ termId: '8' })).status, 409);
  assert.equal((await lock({ termId: '8', lock: null })).status, 200);
  // アダプターへ引き継がれたあとも、拒否は続く。
  owned.add('7');
  assert.equal((await close({ termId: '7' })).status, 409);
  assert.equal(context.residentProtection.size(), 0);
});

test('復元直後の保護は、ペインの終了・所有権が無いと分かったあとは使い回しの番号に残らない', async () => {
  const pane7 = {}; const pane9 = {};
  const ptys = new Map([['7', pane7], ['9', pane9]]);
  const context = mainWiring({ ptys, owned: new Set() });
  const lock = endpoint('set-lock', context);
  context.residentProtection.mark('7', pane7); context.residentProtection.mark('9', pane9);
  assert.equal((await lock({ termId: '7', lock: null })).status, 409);
  ptys.delete('7'); // 終了
  ptys.set('7', {}); // 同じ番号が別のペインへ使い回された
  assert.equal((await lock({ termId: '7', lock: null })).status, 200);
  context.residentProtection.settle(); // 復元が済み、照合し直しても常駐の起動票と一致しない
  // （この配線では候補が無いため照合は「該当しない」になる）
  assert.equal((await lock({ termId: '9', lock: null })).status, 200);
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

test('常駐ペインの保護の判定を揃える: 見直しは残った番号だけを1件ずつ照合し、残りが0件なら照会しない', () => {
  const { subject, live, results, queries, clock } = protection();
  subject.settle();
  assert.deepEqual(queries, []);
  live.set('7', { n: 7 }); live.set('8', { n: 8 });
  subject.mark('7', live.get('7')); subject.mark('8', live.get('8'));
  results.set('8', 'none');
  subject.settle();
  assert.deepEqual(queries.sort(), ['7', '8']); // 初回は両方を見直す
  assert.equal(subject.isProtected('7'), true); // 一致は保つ
  assert.equal(subject.isProtected('8'), false); // 該当しないは外す
  queries.length = 0;
  subject.settle(); // 一致した番号は間隔を空けて確かめ直す
  assert.deepEqual(queries, []);
  clock.value += 60000;
  subject.settle();
  assert.deepEqual(queries, ['7']);
});

test('常駐ペインの保護の判定を揃える: 確かめられない照会が続くときは、1回の見直しを打ち切り、間隔を空ける', () => {
  const { subject, live, results, queries, clock } = protection();
  for (const id of ['7', '8', '9']) { live.set(id, { id }); subject.mark(id, live.get(id)); results.set(id, 'unknown'); }
  subject.settle();
  assert.equal(queries.length, 1); // 最初の失敗でその回は終える（照会は同期で、保持役が応答しないと長く塞ぐ）
  subject.settle();
  assert.equal(queries.length, 2); // 次の回は、まだ間隔が空いていない別の番号
  subject.settle();
  assert.equal(queries.length, 3);
  subject.settle();
  assert.equal(queries.length, 3); // 全て間隔の途中
  clock.value += 4000;
  subject.settle();
  assert.equal(queries.length, 4);
  assert.equal(['7', '8', '9'].every(id => subject.isProtected(id)), true); // 確かめられないあいだは保つ
  for (const id of ['7', '8', '9']) results.set(id, 'none');
  clock.value += 120000;
  for (let i = 0; i < 3; i++) subject.settle();
  assert.equal(subject.size(), 0);
});

test('常駐ペインの保護の判定を揃える: 照合が例外になっても確かめられない扱いで保ち、アダプターの所有・ペインの終了は照会なしで外す', () => {
  const { subject, live, owned, results, queries } = protection();
  live.set('7', { id: 7 }); live.set('8', { id: 8 }); live.set('9', { id: 9 });
  for (const id of ['7', '8', '9']) subject.mark(id, live.get(id));
  results.set('7', new Error('boom'));
  owned.add('8'); live.delete('9');
  subject.settle();
  assert.deepEqual(queries, ['7']);
  assert.equal(subject.size(), 1);
  assert.equal(subject.isProtected('7'), true);
});
