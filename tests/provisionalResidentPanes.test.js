'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createProvisionalResidentPanes } = require('../utils/provisionalResidentPanes');
const { createResidentAdapter } = require('../utils/residentAgentAdapter');
const { createResidentFiles } = require('../utils/residentAgentFiles');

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
  const killed = [];
  const tracked = [];
  let handler;
  const context = {
    workPaneRequests: new Map(), holderConnection: { whenReady: create => create() },
    win: { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } },
    nextNewPaneRequestId: 1, pendingNewPaneCallbacks: callbacks, provisionalResidentPanes,
    setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout: () => {}, Promise,
    ipcMain: { handle: (_name, callback) => { handler = callback; } },
    ptys: new Map(), residentPaneStop: { track: id => tracked.push(id) },
    addonWidgets: {}, loadUserConfig: () => ({}), getLaunchAttemptLedger: () => null, killed, created: [],
    killPane: id => killed.push(id), discardResidentPane: async id => { killed.push(id); }, createTerminalPane: () => { context.created.push(1); return { id: '7' }; },
  };
  vm.runInNewContext(source.slice(source.indexOf('function createAdditionalPane'), source.indexOf('// 常駐処理は最初のペイン')), context);
  const create = source.slice(source.indexOf("ipcMain.handle('terminal:create'"), source.indexOf('// 新規ペインで起動するシェル。'));
  vm.runInNewContext(create, context);
  return { context, sent, callbacks, provisionalResidentPanes, timers, killed, tracked, create: (cwd, options) => handler({}, cwd, options),
    request: options => { const promise = context.createAdditionalPane('/tmp', options); return { promise, requestId: sent.at(-1)[1].requestId }; } };
}

test('常駐ペインの保護を作成の時点から付ける: PTY の登録の直後から保護され、main が出していない・対応する要求が無い番号の作成は PTY を作らず拒否する', async () => {
  const f = mainFlow();
  const { promise, requestId } = f.request({ noClaude: true, resident: true });
  f.create('/tmp', { resident: true }); // 番号の無い作成は今までどおり（画面が resident と言うだけでは印は付かない）
  assert.equal(f.provisionalResidentPanes.has('7'), false);
  assert.deepEqual(f.tracked, []); // 通常のペインは、停止を確かめる対象に控えない
  const createdBefore = f.context.created.length;
  assert.throws(() => f.create('/tmp', { residentRequestId: 'forged' }), /not pending/);
  assert.throws(() => f.create('/tmp', { residentRequestId: 12 }), /not pending/);
  assert.equal(f.context.created.length, createdBefore); // 拒否では PTY を作らない
  f.create('/tmp', { residentRequestId: requestId }); // main が出した要求の番号
  assert.equal(f.provisionalResidentPanes.has('7'), true);
  assert.deepEqual(f.tracked, ['7']); // 常駐の作成要求だけを控える
  assert.throws(() => f.create('/tmp', { residentRequestId: requestId }), /not pending/); // 同じ要求で2枚目は作らない
  f.callbacks.get(requestId)({ termId: '7' });
  assert.equal(JSON.stringify(await promise), '{"termId":"7"}');
  assert.equal(f.provisionalResidentPanes.has('7'), true); // アダプターが所有者になるまで残る
  assert.deepEqual(f.killed, []);
  f.provisionalResidentPanes.release('7');
  assert.equal(f.provisionalResidentPanes.has('7'), false);
});

test('作成の応答の照合を揃える: PTY の登録後に応答が失敗・時間切れ・番号の不一致（文字列でない番号を含む）で終わると、対応づけた PTY を終了して印を外す', async () => {
  for (const outcome of ['error', 'timeout', 'mismatch', 'missing', 'number']) {
    const f = mainFlow();
    const { promise, requestId } = f.request({ resident: true });
    f.create('/tmp', { residentRequestId: requestId });
    assert.equal(f.provisionalResidentPanes.has('7'), true, outcome);
    if (outcome === 'error') f.callbacks.get(requestId)({ error: 'resident pane creation failed' }); // 画面の初期化の失敗
    else if (outcome === 'timeout') f.timers.at(-1)(); // 登録のあとに応答が遅れる
    else if (outcome === 'mismatch') f.callbacks.get(requestId)({ termId: '8' });
    else if (outcome === 'number') f.callbacks.get(requestId)({ termId: 7 }); // 文字列でない番号は、対応づけた番号と同じ値でも失敗として扱う
    else f.callbacks.get(requestId)({});
    assert.ok((await promise).error, outcome);
    assert.deepEqual(f.killed, ['7'], outcome);
    assert.equal(f.provisionalResidentPanes.has('7'), false, outcome);
    assert.equal(f.provisionalResidentPanes.size(), 0, outcome); // 要求の記録も残らない
  }
});

test('作成に失敗した常駐ペインを片付ける: 登録の前に時間切れになると、遅れて届いた作成は PTY を作らず、終了するものも無い。通常の作成要求の番号では印を付けない', async () => {
  const f = mainFlow();
  const slow = f.request({ resident: true });
  f.timers.at(-1)(); // 登録の前に時間切れ
  assert.equal((await slow.promise).error, 'timeout waiting for new pane');
  assert.throws(() => f.create('/tmp', { residentRequestId: slow.requestId }), /not pending/);
  assert.equal(f.context.created.length, 0);
  assert.deepEqual(f.killed, []);
  assert.equal(f.provisionalResidentPanes.has('7'), false);
  const normal = f.request({ noClaude: true });
  assert.throws(() => f.create('/tmp', { residentRequestId: normal.requestId }), /not pending/);
  f.callbacks.get(normal.requestId)({ termId: '7' });
  assert.equal((await normal.promise).termId, '7'); // 通常の作成の結果は変えない
  assert.deepEqual(f.killed, []);
});

test('常駐ペインの保護を作成の時点から付ける: アダプターは所有者になったとき・作成に失敗したときに印を外す', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-provisional-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  const settled = [];
  const created = [];
  let settledWith = () => {};
  const adapter = createResidentAdapter({ dataDirectory: directory, files, listPtys: () => [], getPty: () => ({ cwd: directory }),
    getStartupDir: () => directory, createPane: async () => created.shift(), settleCreatedPane: termId => { settled.push([termId, adapter.owns(termId)]); settledWith(termId); },
    restoreLifecycle: async () => {}, send() {}, shell: () => '/bin/zsh', executable: process.execPath, stopPane: async () => {},
    restart: async () => { throw new Error('staging failed'); } });
  const agent = { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex', model: '' };
  const request = { agent, agents: [], conversationId: null, token: '11111111-1111-4111-8111-111111111111', isCurrent: () => true };
  created.push({ termId: '9' });
  await assert.rejects(adapter.launch(request));
  assert.deepEqual(settled[0], ['9', true]); // 所有者になった時点で外す（直後から所有で保護される）
  // 登録済みの番号で作成が失敗した場合（応答にエラーがある）も、印が消える。
  const marks = createProvisionalResidentPanes();
  marks.issue('3'); marks.claim('3', '10');
  assert.equal(marks.has('10'), true);
  created.push({ termId: '10', error: 'resident pane creation failed' });
  settledWith = termId => marks.release(termId);
  await assert.rejects(adapter.launch({ ...request, token: '22222222-2222-4222-8222-222222222222' }), /creation failed/);
  assert.equal(settled.length, 2);
  assert.equal(marks.has('10'), false);
  assert.equal(adapter.owns('10'), false);
});

test('作業依頼の作成は main の登録だけを使い、呼び出しの直前にフォルダ差し替えを拒否する', t => {
  const f = mainFlow();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'work-create-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const validation = require('../utils/residentWorkPaneRequest');
  f.context.workPaneValidation = validation;
  const permitted = validation.resolveWorkPaneDirectory(directory, { searchPaths: [directory] });
  const work = { source: { isCurrent: () => true }, request: { engine: 'codex', model: 'gpt-5.4' }, directory: permitted.directory };
  f.context.workPaneRequests.set('work', work);
  let created;
  f.context.createTerminalPane = (...args) => { created = args; return { id: '7' }; };
  f.create('/different', { workRequestId: 'work', engine: 'claude' });
  assert.equal(created[0], permitted.directory.path); assert.equal(created[1].engine, 'codex');
  assert.throws(() => f.create(directory, { workRequestId: 'work' }), /expired/);
  f.context.workPaneRequests.set('changed', work);
  fs.renameSync(directory, directory + '-old'); fs.mkdirSync(directory);
  t.after(() => fs.rmSync(directory + '-old', { recursive: true, force: true }));
  assert.throws(() => f.create(directory, { workRequestId: 'changed' }), /changed/);
});
