'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createProvisionalResidentPanes } = require('../utils/provisionalResidentPanes');
const { createResidentAdapter } = require('../utils/residentAgentAdapter');
const { createResidentFiles, agentKey } = require('../utils/residentAgentFiles');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
test('常駐ペインの保護を作成の時点から付ける: main が出した要求の番号にだけ、1回だけ印を付ける', () => {
  const panes = createProvisionalResidentPanes();
  panes.issue('5');
  assert.equal(panes.claim('99', '7'), false); // main が出していない番号
  assert.equal(panes.claim(5, '7'), false); // 文字列の番号だけ
  assert.equal(panes.claim('5', 'abc'), false);
  assert.equal(panes.has('7'), false);
  assert.equal(panes.claim('5', '7'), true);
  assert.equal(panes.has('7'), true);
  assert.equal(panes.claim('5', '8'), false); // 同じ要求で2枚目には付けない
  assert.equal(panes.has('8'), false);
});

test('常駐ペインの保護を作成の時点から付ける: 失敗・所有・終了で印が消え、成功の通知だけでは消えない', () => {
  const panes = createProvisionalResidentPanes();
  panes.issue('1'); panes.claim('1', '7'); panes.fail('1');
  assert.equal(panes.has('7'), false);
  assert.equal(panes.claim('1', '7'), false); // 失敗した要求には、もう付けない
  panes.issue('2'); panes.claim('2', '8'); panes.succeed('2');
  assert.equal(panes.has('8'), true); // アダプターが所有者になるまで残る
  panes.release('8');
  assert.equal(panes.has('8'), false);
  assert.equal(panes.claim('2', '9'), false);
  assert.equal(panes.size(), 0);
  panes.issue('3'); panes.claim('3', '10'); panes.release('10'); // ペインの終了
  assert.equal(panes.has('10'), false);
});

// main.js の createAdditionalPane と terminal:create の入口を実物のまま動かし、画面との往復の途中の保護を確かめる。
function mainFlow() {
  const sent = [];
  const callbacks = new Map();
  const provisionalResidentPanes = createProvisionalResidentPanes();
  const timers = [];
  let handler;
  const context = {
    win: { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } },
    nextNewPaneRequestId: 1, pendingNewPaneCallbacks: callbacks, provisionalResidentPanes,
    setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout: () => {}, Promise,
    ipcMain: { handle: (_name, callback) => { handler = callback; } },
    addonWidgets: {}, loadUserConfig: () => ({}), getLaunchAttemptLedger: () => null, createTerminalPane: () => ({ id: '7' }),
  };
  vm.runInNewContext(source.slice(source.indexOf('function createAdditionalPane'), source.indexOf('// 常駐処理は最初のペイン')), context);
  const create = source.slice(source.indexOf("ipcMain.handle('terminal:create'"), source.indexOf('// 新規ペインで起動するシェル。'));
  vm.runInNewContext(create, context);
  return { context, sent, callbacks, provisionalResidentPanes, timers, create: (cwd, options) => handler({}, cwd, options),
    request: options => { const promise = context.createAdditionalPane('/tmp', options); return { promise, requestId: sent.at(-1)[1].requestId }; } };
}

test('常駐ペインの保護を作成の時点から付ける: PTY の登録の直後（画面の返事の前）から保護され、画面から来た値だけでは付かない', async () => {
  const f = mainFlow();
  const { promise, requestId } = f.request({ noClaude: true, resident: true });
  f.create('/tmp', { resident: true }); // 画面が resident と言うだけでは付かない
  assert.equal(f.provisionalResidentPanes.has('7'), false);
  f.create('/tmp', { residentRequestId: 'forged' });
  assert.equal(f.provisionalResidentPanes.has('7'), false);
  f.create('/tmp', { residentRequestId: requestId }); // main が出した要求の番号
  assert.equal(f.provisionalResidentPanes.has('7'), true);
  f.callbacks.get(requestId)({ termId: '7' });
  assert.deepEqual(await promise, { termId: '7' });
  assert.equal(f.provisionalResidentPanes.has('7'), true); // アダプターが所有者になるまで残る
  f.provisionalResidentPanes.release('7');
  assert.equal(f.provisionalResidentPanes.has('7'), false);
});

test('常駐ペインの保護を作成の時点から付ける: 通常の作成要求の番号では付かず、失敗・時間切れでは印を外す', async () => {
  const f = mainFlow();
  const normal = f.request({ noClaude: true });
  f.create('/tmp', { residentRequestId: normal.requestId });
  assert.equal(f.provisionalResidentPanes.has('7'), false);
  f.callbacks.get(normal.requestId)({ termId: '7' }); await normal.promise;
  const failing = f.request({ resident: true });
  f.create('/tmp', { residentRequestId: failing.requestId });
  assert.equal(f.provisionalResidentPanes.has('7'), true);
  f.callbacks.get(failing.requestId)({ error: 'resident pane creation failed' });
  assert.equal((await failing.promise).error, 'resident pane creation failed');
  assert.equal(f.provisionalResidentPanes.has('7'), false);
  const slow = f.request({ resident: true });
  f.create('/tmp', { residentRequestId: slow.requestId });
  assert.equal(f.provisionalResidentPanes.has('7'), true);
  f.timers.at(-1)(); // 時間切れ
  assert.equal((await slow.promise).error, 'timeout waiting for new pane');
  assert.equal(f.provisionalResidentPanes.has('7'), false);
});

test('常駐ペインの保護を作成の時点から付ける: アダプターは所有者になったとき・作成に失敗したときに印を外す', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-provisional-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  const settled = [];
  const created = [];
  const adapter = createResidentAdapter({ dataDirectory: directory, files, listPtys: () => [], getPty: () => ({ cwd: directory }),
    getStartupDir: () => directory, createPane: async () => created.shift(), settleCreatedPane: termId => settled.push([termId, adapter.owns(termId)]),
    restoreLifecycle: async () => {}, send() {}, shell: () => '/bin/zsh', executable: process.execPath, stopPane: async () => {},
    restart: async () => { throw new Error('staging failed'); } });
  const agent = { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex', model: '' };
  const request = { agent, agents: [], conversationId: null, token: '11111111-1111-4111-8111-111111111111', isCurrent: () => true };
  created.push({ termId: '9' });
  await assert.rejects(adapter.launch(request));
  assert.deepEqual(settled[0], ['9', true]); // 所有者になった時点で外す（直後から所有で保護される）
  created.push({ error: 'resident pane creation failed' });
  await assert.rejects(adapter.launch({ ...request, token: '22222222-2222-4222-8222-222222222222' }), /creation failed/);
  assert.equal(settled.length, 2); // 失敗でも必ず外す
  assert.equal(adapter.owns(''), false);
  assert.ok(agentKey('one'));
});
