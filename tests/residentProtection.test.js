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
  const wiring = braceBlock(source, 'function isProtectedResidentPane') + braceBlock(source, 'function currentResidentDefinitionIds') + braceBlock(source, 'function withUnconfirmedHandOffs');
  const context = { require: request => require(request.startsWith('./') ? path.join(__dirname, '..', request) : request), ptys, residentAdapter: { owns: id => owned.has(String(id)) }, DATA_DIR: directory, residentRuntime: null, residentReconcile: { recoveryPending: false },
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
    acceptedWaitingByTermId: new Map(), cachedStates: {}, writeStateFile() {}, getPublicPaneStates: () => ({}),
  });
  const run = vm.runInNewContext(`(function (req, res, url) { ${block} })`, context);
  return async body => {
    const res = { status: null, payload: null, writeHead(status) { this.status = status; }, end(text) { this.payload = text; } };
    run({ method: 'POST', body: JSON.stringify(body) }, res, { pathname: `/api/${name}` });
    return { status: res.status, sent };
  };
}

const TOKEN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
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

// 定義の無い常駐ペインを手放す処理（main の実物）。画面へは、手放した番号をそのまま送る。
function handOffWiring({ ptys, owned = new Set(), directory, definitions = [], provisional = new Set(), adapter = true }) {
  const context = mainWiring({ ptys, owned, directory, definitions, provisional });
  const log = [];
  const sent = [];
  const saved = [];
  const { applyPaneStateToLayout } = require('../utils/windowLifecycle');
  Object.assign(context, { log, sent, saved, applyPaneStateToLayout, saveHolderLayout: layout => saved.push(layout), lastPaneLayout: null, residentRuntime: null,
    residentPaneWatch: { stop() {}, panes: () => [], pump() {} },
    win: { isDestroyed: () => false, webContents: { send: (...args) => { log.push('send'); sent.push(args); } } }, console: { warn() {}, error() {} } });
  if (adapter) {
    context.residentAdapter.notify = state => { log.push('notify'); context.notified.push(state); };
    context.residentAdapter.handOff = termIds => { context.handedOff.push(termIds); return require('../utils/residentAgentAdapter').handOffPanes(id => ptys.get(id), termIds); };
  } else context.residentAdapter = null;
  context.notified = [];
  context.handedOff = [];
  context.residentPaneHandover = require('../utils/residentPaneHandover').createResidentPaneHandover({
    getPty: id => ptys.get(id), ledger: require('../utils/residentPaneStop').createResidentPaneStop(),
    reattach: async () => {}, announce: (ids, cause) => context.announceDemotedResidentPanes(ids, cause), notifyUnconfirmed() {},
  });
  context.residentPaneStop = require('../utils/residentPaneStop').createResidentPaneStop();
  const wiring = ['function notifyResidentState', 'function announceDemotedResidentPanes', 'function recordDeferredPane', 'function releaseUnownedResidentPanes', 'function withUnconfirmedHandOffs', 'function recordResidentDefinitionsRead', 'function observeResidentDefinitions', 'function scheduleResidentRecovery', 'function reconcileResidents', 'function residentMarks']
    .map(marker => braceBlock(source, marker)).join('\n');
  context.setImmediate = setImmediate;
  context.notifyResidentDefinitionsChanged = () => {};
  vm.runInNewContext('var residentReconcile = { revision: 0, cleanupPending: false };', context);
  vm.runInNewContext(wiring, context);
  return context;
}
// 起動時の掃除と同じく、今の定義の一覧を渡して手放す。
const release = context => context.releaseUnownedResidentPanes(context.currentResidentDefinitionIds());
// 定義の保存先の代わり。実物と同じく、読み取りのたびに通知する。
const observedStore = (context, read) => ({ read: () => { const state = read(); context.observeResidentDefinitions(state); return state; } });
const tokenPane = (cleared = []) => ({ residentToken: TOKEN, setResidentToken(value) { cleared.push(value); this.residentToken = value; } });

test('定義の無い常駐ペインを手放す処理を揃える: 削除の通知のあと、手放した番号をそのまま画面へ送る（判定から作り直さない）。通常の通知は先に流し、手放した番号は通知に混ぜない', t => {
  const ptys = new Map([['7', {}], ['9', tokenPane()]]); // 7 は保持役を使わない（トークンを持たない）ペイン
  const c = handOffWiring({ ptys, directory: protectionDirectory(t), definitions: [] });
  c.notifyResidentState({ id: 'one', status: 'running' });
  assert.deepEqual(c.sent, []); // 削除ではない通知では知らせない
  c.notifyResidentState({ id: 'one', deleted: true, demoted: ['7'] });
  assert.deepEqual(c.log, ['notify', 'notify', 'send']); // deleted の通知のあとに demoted
  assert.equal('demoted' in c.notified[1], false);
  assert.equal(JSON.stringify(c.sent), JSON.stringify([['resident-agents:demoted', ['7']]])); // トークンを持たないペインも、受け取った番号で通知される
  c.notifyResidentState({ id: 'one', deleted: true, demoted: [] });
  c.notifyResidentState({ id: 'one', deleted: true });
  assert.equal(c.sent.length, 1);
});

test('定義の無い常駐ペインを手放す処理を揃える: 通知を受けられなくても例外にしない。常駐の保護は印だけで持つので、並びの記録の lock（API・利用者のロック）には触れない', t => {
  const c = handOffWiring({ ptys: new Map(), directory: protectionDirectory(t), definitions: [] });
  c.lastPaneLayout = { order: [], stashOrder: [], focusedPaneId: null, panes: [
    { termId: '7', paneId: 'pane-7', lock: { close: false } }, { termId: '8', paneId: 'pane-8', lock: null } ] };
  const before = JSON.stringify(c.lastPaneLayout);
  c.win = null;
  c.announceDemotedResidentPanes(['7']); // ウィンドウが無くても例外にしない
  assert.equal(JSON.stringify(c.lastPaneLayout), before);
  assert.equal(c.saved.length, 0);
  c.win = { isDestroyed: () => false, webContents: { send: () => { throw new Error('Object has been destroyed'); } } };
  c.announceDemotedResidentPanes(['8']); // 送れなくても例外にしない
  assert.equal(JSON.stringify(c.lastPaneLayout), before);
});

test('定義の無い常駐ペインを手放す処理を揃える: 定義を読めたとき、トークンを持つが、所有も作成の途中でもなく、起動票の鍵がどの定義にも一致しない（または起動票が無い）ペインだけを手放す。トークンを消し、終了しない', t => {
  const cleared = [];
  const ptys = new Map([['7', tokenPane(cleared)], ['8', {}], ['9', tokenPane()], ['10', tokenPane()], ['11', { residentToken: OTHER, setResidentToken(v) { cleared.push(['11', v]); this.residentToken = v; } }]]);
  const c = handOffWiring({ ptys, owned: new Set(['9']), provisional: new Set(['10']), directory: protectionDirectory(t), definitions: [{ id: 'two' }] });
  release(c);
  assert.equal(JSON.stringify(c.handedOff), JSON.stringify([['7', '11']])); // 鍵 one の定義が無い 7、起動票が無い 11
  assert.equal(JSON.stringify(c.sent), JSON.stringify([['resident-agents:demoted', ['7', '11']]]));
  assert.equal(ptys.get('7').residentToken, null);
  assert.equal(ptys.get('9').residentToken, TOKEN); // 所有している
  assert.equal(ptys.get('10').residentToken, TOKEN); // 作成の途中
  assert.equal(ptys.size, 5); // 終了しない
  assert.equal(c.isProtectedResidentPane('7'), false);
  release(c); // もう一度呼んでも、手放したものは対象にならない
  assert.equal(c.sent.length, 1);
});

test('定義の無い常駐ペインを手放す処理を揃える: 手放したあとに同じ ID の定義が戻っても、ペインは通常のまま（トークンが無いので保護も対象にもならない）', t => {
  const ptys = new Map([['7', tokenPane()]]);
  const definitions = [{ id: 'two' }];
  const c = handOffWiring({ ptys, directory: protectionDirectory(t), definitions });
  release(c);
  definitions.push({ id: 'one' }); // 起動票は残っているが、定義が戻る
  assert.equal(c.isProtectedResidentPane('7'), false);
  assert.equal(JSON.stringify(c.residentMarks('7')), '{}');
  release(c);
  assert.equal(c.sent.length, 1);
});

test('定義の無い常駐ペインを手放す処理を揃える: 定義か起動票のフォルダを読めないときは何もしない。手放したあとにフォルダが読めなくなっても通常のまま', t => {
  const unreadableDefinitions = handOffWiring({ ptys: new Map([['7', tokenPane()]]), directory: protectionDirectory(t), definitions: null });
  release(unreadableDefinitions);
  assert.deepEqual(unreadableDefinitions.sent, []);
  const directory = protectionDirectory(t);
  const ptys = new Map([['7', tokenPane()]]);
  const noFolder = handOffWiring({ ptys, directory, definitions: [{ id: 'two' }] });
  fs.rmSync(path.join(directory, 'resident-agents'), { recursive: true });
  release(noFolder);
  assert.deepEqual(noFolder.sent, []);
  assert.equal(ptys.get('7').residentToken, TOKEN);
  const handed = new Map([['7', tokenPane()]]);
  const later = handOffWiring({ ptys: handed, directory: protectionDirectory(t), definitions: [{ id: 'two' }] });
  release(later);
  fs.rmSync(path.join(later.DATA_DIR, 'resident-agents'), { recursive: true });
  assert.equal(later.isProtectedResidentPane('7'), false); // 読めなくなっても、トークンが無いので通常のまま
});

test('定義の無い常駐ペインを手放す処理を揃える: ランタイムが動いていない起動（アダプターが無い）も同じ経路で手放す', t => {
  const ptys = new Map([['7', tokenPane()]]);
  const c = handOffWiring({ ptys, directory: protectionDirectory(t), definitions: [], adapter: false });
  release(c);
  assert.equal(ptys.get('7').residentToken, null);
  assert.equal(JSON.stringify(c.sent), JSON.stringify([['resident-agents:demoted', ['7']]]));
  assert.equal(ptys.has('7'), true); // ペインは終了しない
});

test('定義の無い常駐ペインを手放す処理を揃える: 調停のあと、起動時・定義の削除のあと・定義を読めない状態から読めるようになったあとにだけ掃除する（ランタイムの有無によらない）', async t => {
  for (const withRuntime of [false, true]) {
    const ptys = new Map([['7', tokenPane()]]);
    let state = { agents: [], error: '' };
    const c = handOffWiring({ ptys, directory: protectionDirectory(t), definitions: [] });
    const order = []; let closed = false;
    c.residentAgents = observedStore(c, () => state);
    c.releaseUnownedResidentPanes = () => order.push('release');
    c.residentRuntime = withRuntime ? { reconcile: async (value, { onAccept }) => { if (!value.error) onAccept(value.agents); order.push('reconcile'); }, isClosed: () => closed, observeDefinitions() {} } : null;
    const settle = () => new Promise(resolve => setImmediate(resolve));
    c.reconcileResidents(); await settle();
    assert.deepEqual(order, withRuntime ? ['reconcile'] : []); // 保存などの通常の調停では掃除しない
    c.reconcileResidents({ cleanup: true }); await settle();
    assert.deepEqual(order, withRuntime ? ['reconcile', 'reconcile', 'release'] : ['release']); // 調停（削除によるペインの終了を含む）のあと
    state = { agents: [], error: '壊れている' };
    c.reconcileResidents({ cleanup: true }); await settle();
    order.length = 0;
    state = { agents: [], error: '' };
    c.reconcileResidents(); await settle(); await settle();
    assert.deepEqual(order, withRuntime ? ['reconcile', 'release'] : ['release']); // 読めるようになった最初の調停が掃除まで行う（予約した回復の調停は何もしない）
    order.length = 0;
    c.reconcileResidents(); await settle();
    assert.deepEqual(order, withRuntime ? ['reconcile'] : []);
    if (withRuntime) {
      // アプリの終了が始まったあとは、調停が終わっても掃除（同期の tmux 呼び出し）へ進まない（次の起動の掃除に任せる）。
      closed = true; order.length = 0;
      c.reconcileResidents({ cleanup: true }); await settle();
      assert.deepEqual(order, ['reconcile']);
    }
  }
});

test('定義の無い常駐ペインを手放す処理を揃える: 「再読み込み」の読み取りも同じ記録を通し、起動のあとに初めて起きた読み取りエラーを記録して、回復したときだけ調停と掃除をする', async t => {
  const handlers = new Map();
  let state = { agents: [], error: '' };
  let reads = 0;
  const c = handOffWiring({ ptys: new Map(), directory: protectionDirectory(t), definitions: [] });
  const calls = [];
  Object.assign(c, { ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, assertResidentDefinitionSender() {},
    residentTemplateApi: require('../utils/residentAgentTemplates'),
    residentAgents: observedStore(c, () => { reads++; return state; }), reconcileResidents: options => { calls.push({ ...options, pending: c.residentReconcile.recoveryPending }); c.residentReconcile.recoveryPending = false; }, // 実物と同じく、受け付けたら回復待ちを解除する。
    notifyResidentDefinitionsChanged() {} });
  const start = source.indexOf("ipcMain.handle('resident-agents:read'");
  vm.runInNewContext(source.slice(start, source.indexOf("ipcMain.handle('resident-agents:save'", start)), c);
  const read = handlers.get('resident-agents:read');
  assert.equal(read({}).templates.length, 4); read({}); // 普通の読み取り: 調停も掃除もしない
  assert.equal(calls.length, 0);
  state = { agents: [], error: '壊れている' }; // 起動のあとに初めて起きた読み取りエラー
  assert.equal(read({}).error, '壊れている');
  assert.equal(calls.length, 0); // エラー自体では調停しない
  state = { agents: [{ id: 'one' }], error: '' }; // 修復して「再読み込み」
  const result = read({});
  assert.equal(result.agents.length, 1);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  assert.equal(reads, 5); // 画面への応答の4回と、回復の調停が読む1回
  assert.equal(calls.length, 1);
  assert.equal(calls[0].state, state);
  assert.equal(calls[0].pending, true); // 回復待ちの間に呼ぶ
  read({}); await settle();
  assert.equal(calls.length, 1); // 回復は1回だけ
  // 回復待ちの調停は、渡された state を使い、定義を読み直さずに掃除まで行う。
  const ptys = new Map([['7', tokenPane()]]);
  const d = handOffWiring({ ptys, directory: protectionDirectory(t), definitions: [{ id: 'two' }] });
  let ownReads = 0;
  d.residentAgents.read = () => { ownReads++; return { agents: [{ id: 'two' }], error: '' }; };
  d.residentReconcile.recoveryPending = true;
  d.reconcileResidents({ state: { agents: [{ id: 'two' }], error: '' } });
  assert.equal(ptys.get('7').residentToken, null);
  assert.equal(JSON.stringify(d.sent), JSON.stringify([['resident-agents:demoted', ['7']]]));
  assert.equal(ownReads, 0);
});

test('定義の無い常駐ペインを手放す処理を揃える: 定義の削除の保存の直後に、調停のあとの掃除を要求し、ランタイムが無い起動ではその定義の運用記録と起動票を片付ける（失敗は警告だけで続ける）', async t => {
  const directory = protectionDirectory(t);
  const { createResidentFiles } = require('../utils/residentAgentFiles');
  const files = createResidentFiles(directory);
  files.save({ version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: null, conversationId: null, failures: 0, error: '', definitionHash: '' });
  const launch = path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  const recordFile = path.join(directory, 'resident-agents', `${agentKey('one')}.json`);
  for (const runtime of [null, {}]) {
    const handlers = new Map();
    const calls = [];
    const context = { ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, assertResidentDefinitionSender() {}, DATA_DIR: directory, residentRuntime: runtime, console,
      require: request => require(request.startsWith('./') ? path.join(__dirname, '..', request) : request),
      residentAgents: { remove: () => ({ ok: true, agents: [] }) }, reconcileResidents: options => calls.push(options), processRoomNotifications: async () => calls.push('replies'), notifyResidentDefinitionsChanged: () => calls.push('definitions') };
    const start = source.indexOf("ipcMain.handle('resident-agents:remove'");
    vm.runInNewContext(source.slice(start, source.indexOf('// サイドバーの一覧が、再起動しなくても', start)), context);
    await handlers.get('resident-agents:remove')({}, 'one');
    assert.equal(JSON.stringify(calls), JSON.stringify([{ state: { agents: [], error: '' }, cleanup: true, removedId: 'one' }, 'replies', 'definitions']));
    assert.equal(fs.existsSync(launch) || fs.existsSync(recordFile), runtime !== null); // ランタイムが無ければ片付ける（あれば、ランタイムの削除処理に任せる）
    if (runtime === null) {
      files.save({ version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: null, conversationId: null, failures: 0, error: '', definitionHash: '' });
      fs.writeFileSync(launch, '{}');
    }
  }
  // 片付けに失敗しても、手放しと通知は続ける。
  const handlers = new Map();
  const calls = [];
  const warned = [];
  const context = { ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, assertResidentDefinitionSender() {}, DATA_DIR: directory, residentRuntime: null, console: { warn: (...args) => warned.push(args) },
    require: request => { if (request.endsWith('residentAgentFiles')) throw new Error('EACCES'); return require(request.startsWith('./') ? path.join(__dirname, '..', request) : request); },
    residentAgents: { remove: () => ({ ok: true, agents: [] }) }, reconcileResidents: options => calls.push(options), processRoomNotifications: async () => calls.push('replies'), notifyResidentDefinitionsChanged: () => calls.push('definitions') };
  const start = source.indexOf("ipcMain.handle('resident-agents:remove'");
  vm.runInNewContext(source.slice(start, source.indexOf('// サイドバーの一覧が、再起動しなくても', start)), context);
  await handlers.get('resident-agents:remove')({}, 'one');
  assert.equal(calls.length, 3);
  assert.equal(warned.length, 1);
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
    createBoundedSpawnSync: require('../utils/paneLaunchRun').createBoundedSpawnSync, RESTART_AGENT_MIN_BEFORE_STOP_MS: 10000,
    resolveCodexLaunchOptions: () => { calls.policy++; return { ok: true }; },
    locateResumeConversation: async () => ({ ok: true }),
    githubReachabilityCheck: () => {},
    runGitHubReachabilityGate: async (_policy, { proceed }) => { onGate(); return proceed(); },
    ptyShutdownGate: { isPaneCreationBlocked: () => false }, win: { isDestroyed: () => false },
    restartAgentOperations: new Map(), RESTART_AGENT_QUEUE_TIMEOUT_MS: 1000,
    claimPaneRestartSlot: () => { calls.slot++; return { slot: {}, release() {} }; },
    createDeadline: require('../utils/paneLaunchRun').createDeadline, RESTART_AGENT_DEADLINE_MS: 25000,
    RESTART_AGENT_MIN_BEFORE_STOP_MS: 10000, GITHUB_REACHABILITY_TIMEOUT_MS: 10000,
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

test('端末の変換（IME）の通知: 送信元の確認を隣の引き継ぎの処理と揃え、正しい送信元だけが状態を更新する', () => {
  const handlers = new Map();
  const imeStarts = new Map();
  const imeComposing = new Set();
  const noted = [];
  const context = { ipcMain: { on: (name, callback) => handlers.set(name, callback) }, ptys: new Map([['7', {}]]), imeStarts, imeComposing,
    residentRuntime: { handoff: { noteComposition: (id, composing) => noted.push([id, composing]) } }, isInternalBrowserSender: event => event.trusted === true };
  const start = source.indexOf("ipcMain.on('terminal:composition'");
  vm.runInNewContext(source.slice(start, source.indexOf('// 「今すぐやり直す」', start)), context);
  const composition = handlers.get('terminal:composition');
  assert.doesNotThrow(() => composition({ trusted: false }, '7', true)); // 合わない送信元は、落とさず何もしない
  assert.equal(imeComposing.size, 0);
  assert.equal(imeStarts.size, 0);
  assert.equal(noted.length, 0);
  composition({ trusted: true }, '7', true);
  assert.equal(imeComposing.has('7'), true);
  assert.equal(imeStarts.get('7'), 1);
  assert.deepEqual(noted, [['7', true]]);
  composition({ trusted: true }, '7', false);
  assert.equal(imeComposing.has('7'), false);
});

test('端末の入力とペイン画面の応答: 送信元の確認を隣の処理と揃え、正しい送信元だけが働く', () => {
  const handlers = new Map();
  const writes = [];
  const finished = [];
  const frame = { processId: 1, routingId: 2 };
  const requests = new Map([['req', { sender: 'main-sender', frame, generation: 0, finish: state => finished.push(state) }], ['old', { sender: 'main-sender', frame, generation: -1, finish: state => finished.push(state) }]]);
  const context = { ipcMain: { on: (name, callback) => handlers.set(name, callback) }, isInternalBrowserSender: event => event.trusted === true,
    ptys: new Map([['7', { write: data => writes.push(data) }]]), paneScreenRequests: requests, getRenderGeneration: () => 0, sameFrame: (a, b) => !!a && !!b && a.processId === b.processId && a.routingId === b.routingId, residentRuntime: null,
    disarmTrustAutomationForUserInput() {}, paneLaunchRuns: { noteInput() {} }, userInputRevisions: { note() {} }, launchInputQuiet: { shouldDrop: () => false },
    silentWriteRefresher: { noteWrite() {} }, isTerminalQueryReplyOnly: () => false, isTerminalFocusNotificationOnly: () => false };
  const response = source.indexOf("ipcMain.on('terminal:pane-screen-response'");
  vm.runInNewContext(source.slice(response, source.indexOf('function requestPaneScreen', response)), context);
  const input = source.indexOf("ipcMain.on('terminal:input'");
  vm.runInNewContext(source.slice(input, source.indexOf("ipcMain.handle('terminal:format-dropped-paths'", input)), context);
  const screen = handlers.get('terminal:pane-screen-response');
  assert.doesNotThrow(() => screen({ trusted: false, sender: 'main-sender', senderFrame: frame }, 'req', { ok: 1 }));
  assert.equal(finished.length, 0);
  screen({ trusted: true, sender: 'other', senderFrame: frame }, 'req', { ok: 1 }); // 問い合わせた送信元でなければ、これまでどおり受け付けない
  assert.equal(finished.length, 0);
  screen({ trusted: true, sender: 'main-sender', senderFrame: frame }, 'old', { ok: 1 });
  screen({ trusted: true, sender: 'main-sender', senderFrame: { processId: 1, routingId: 3 } }, 'req', { ok: 1 }); // 別のフレームからの応答は受け付けない
  assert.equal(finished.length, 0); // 消えた文書への要求の応答は、受け付けない
  assert.equal(finished.length, 0);
  screen({ trusted: true, sender: 'main-sender', senderFrame: frame }, 'req', { ok: 1 });
  assert.deepEqual(finished, [{ ok: 1 }]);
  const terminalInput = handlers.get('terminal:input');
  assert.doesNotThrow(() => terminalInput({ trusted: false }, '7', 'a'));
  assert.deepEqual(writes, []);
  terminalInput({ trusted: true }, '7', 'a');
  assert.deepEqual(writes, ['a']);
});
