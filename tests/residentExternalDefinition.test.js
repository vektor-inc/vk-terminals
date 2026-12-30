'use strict';
// 定義ファイルを外で直した・戻したときと、画面の作り直し中のロック（issue #741）。main.js と renderer/app.js の実物を動かす。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { agentKey } = require('../utils/residentAgentFiles');
const { applyPaneStateToLayout, planLivePaneReattach } = require('../utils/windowLifecycle');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
const TOKEN = '11111111-1111-4111-8111-111111111111';

// 行頭から始まる宣言を、閉じ括弧の行まで取り出す。無ければ空文字（修正前のコードでは無い関数がある）。
function block(source, marker, end = '\n}') {
  const start = source.indexOf(`\n${marker}`);
  if (start < 0) return '';
  return source.slice(start + 1, source.indexOf(`${end}\n`, start + 1) + end.length) + '\n';
}
const load = request => require(request.startsWith('./') ? path.join(__dirname, '..', request) : request);
const tick = () => new Promise(resolve => setImmediate(resolve));

const agent = (id, name) => ({ id, name, role: '役割', persona: '', knowledge: [], engine: 'claude', model: '' });

// 定義の保存先・保護の判定・手放しを、実物のままつなぐ。
function definitionWiring(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-external-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'resident-agents'));
  fs.writeFileSync(path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`), '{}');
  const file = path.join(directory, 'resident-agents.json');
  const write = agents => fs.writeFileSync(file, JSON.stringify({ version: 1, agents }));
  const pane = { residentToken: TOKEN, setResidentToken(value) { this.residentToken = value; } };
  const sent = [];
  const ptys = new Map([['7', pane]]);
  const context = {
    require: load, ptys, DATA_DIR: directory, console: { warn() {}, error() {} }, setImmediate,
    residentAdapter: null, residentRuntime: null, provisionalResidentPanes: { has: () => false },
    lastPaneLayout: null, win: { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } },
    residentPaneStop: require('../utils/residentPaneStop').createResidentPaneStop(),
    residentPaneHandover: { has: () => false, handOver: async ids => { if (ids?.length) sent.push(['handOver', ids]); } },
  };
  vm.runInNewContext('var residentReconcile = { revision: 0, cleanupPending: false };\n'
    + main.match(/^const residentAgents = .*createStore.*$/m)[0].replace('const ', 'var ') + '\n'
    + ['function recordResidentDefinitionsRead', 'function observeResidentDefinitions', 'function scheduleResidentRecovery',
      'function reconcileResidents', 'function releaseUnownedResidentPanes', 'function recordDeferredPane',
      'function isProtectedResidentPane', 'function currentResidentDefinitionIds', 'function withUnconfirmedHandOffs', 'function notifyResidentDefinitionsChanged', 'function startResidents'].map(marker => block(main, marker)).join(''), context);
  return { context, pane, sent, write, file };
}

const ENTRIES = {
  '閉じてよいかの判定': c => c.isProtectedResidentPane('7'),
  '定義の保存': c => c.residentAgents.save(agent('two', '二番')),
  '定義の削除': c => c.residentAgents.remove('two'),
};
for (const [name, enter] of Object.entries(ENTRIES)) {
  test(`定義ファイルが壊れたことに${name}だけが気づいても、直したあとの読み取りで定義の無いペインを通常のペインにする`, async t => {
    const w = definitionWiring(t);
    fs.writeFileSync(w.file, '{ broken');
    enter(w.context);
    await tick();
    assert.equal(w.pane.residentToken, TOKEN); // 読めない間は手放さない
    w.write([agent('two', '二番')]);
    enter(w.context);
    await tick(); await tick();
    assert.equal(w.pane.residentToken, null);
    assert.equal(JSON.stringify(w.sent.filter(args => args[0] === 'handOver')), JSON.stringify([['handOver', ['7']]]));
  });
}

test('調停に使った一覧に定義の無いペインは、手放す前に定義が戻っても読み直さずに通常のペインにする（保護だけが戻って、引き継ぎ手の無いペインを作らない）', async t => {
  const w = definitionWiring(t);
  w.write([agent('one', '一番')]); // ファイルには戻っている
  w.context.reconcileResidents({ state: { agents: [], error: '' }, cleanup: true });
  assert.equal(w.pane.residentToken, null);
});

// 引き継いだペインを画面へ知らせる側。
function adoptionWiring({ owns = ['7'], states = [{ id: 'one', termId: '7' }], handingOver = [] } = {}) {
  const sent = [];
  const context = {
    require: load, console: { warn() {} }, win: { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } },
    residentAdapter: { owns: id => owns.includes(String(id)), notify() {} }, residentRuntime: { states: () => states },
    residentPaneWatch: { stop() {}, panes: () => [], pump() {}, observe() {} },
    residentPaneHandover: { has: id => handingOver.includes(String(id)), handOver: async () => {} },
  };
  vm.runInNewContext(block(main, 'function announceAdoptedResidentPanes') + block(main, 'function notifyResidentState'), context);
  return { context, sent };
}
const reportStates = (context, states) => {
  const handlers = {};
  Object.assign(context, { ipcMain: { on: (name, callback) => { handlers[name] = callback; } }, ptys: new Map(), cachedStates: {}, residentPaneWatchStates: {}, residentTimer: 1,
    reportedScreenSnapshots: new Map(), residentWorkPanes: { reconcile() {} }, writeStateFile() {}, getPublicPaneStates: () => ({}), handleNotificationTriggers() {}, restoreRefusedPanes() {} });
  vm.runInNewContext(block(main, "ipcMain.on('terminal:report-states'", '\n});'), context);
  handlers['terminal:report-states']({ sender: { send() {} } }, states);
  return context.cachedStates;
};

test('本体が引き継いだペインは、引き継ぎの通知と、画面が常駐でないと報告するたびに画面へ知らせる。報告の印は公開しない', () => {
  const notified = adoptionWiring();
  notified.context.notifyResidentState({ id: 'one', termId: '7', status: 'running' });
  assert.equal(JSON.stringify(notified.sent), JSON.stringify([['resident-agents:adopted', ['7']]]));

  const reported = adoptionWiring();
  const shown = reportStates(reported.context, { 'pane-1': { termId: '7', resident: false }, 'pane-2': { termId: '8', resident: false }, 'pane-3': { termId: '9', resident: true } });
  assert.equal(JSON.stringify(reported.sent), JSON.stringify([['resident-agents:adopted', ['7']]]));
  assert.equal(Object.values(shown).some(state => 'resident' in state), false);
});

test('カードから開けないペイン（状態に番号が無い・引き渡し中・所有していない）は、隠すための通知を送らない', () => {
  for (const options of [{ states: [{ id: 'one', termId: null }] }, { handingOver: ['7'] }, { owns: [] }]) {
    const w = adoptionWiring(options);
    reportStates(w.context, { 'pane-1': { termId: '7', resident: false } });
    assert.deepEqual(w.sent, []);
  }
});

test('状態を返す API と状態ファイルは、画面の報告が古くても、常駐のペインのロックを閉じられないと返す', () => {
  const context = {
    publicPaneStates: value => value, mergeConditionalScreenIdentifiers: value => value, mergeAgentLifecycleStates: value => value,
    agentGenerations: new Map(), agentLifecycles: new Map(), reportedScreenSnapshots: new Map(), conditionalTerminalInput: {},
    cachedStates: { 'pane-1': { termId: '7', lock: { close: true } }, 'pane-2': { termId: '8', lock: { close: true } }, 'pane-3': { termId: '9', lock: null } },
    isProtectedResidentPane: id => id === '7' || id === '9', acceptedWaitingByTermId: new Map(),
  };
  vm.runInNewContext(block(main, 'function getPublicPaneStates'), context);
  assert.equal(JSON.stringify(Object.values(context.getPublicPaneStates()).map(state => state.lock)),
    JSON.stringify([{ close: false }, { close: true }, { close: false }]));
});

// 画面側の引き継ぎ。並びの操作は実物を使い、描画と表示の切り替えだけを差し替える。
function screen(overrides = {}) {
  const calls = [];
  const context = {
    initialRenderDone: true, workPaneCompositionActive: false, handingOverResidentPanes: new Set(), residentSidebar: null,
    tree: { order: ['pane-a', 'pane-b'], stashOrder: ['pane-c'] }, paneFocusMode: null, internalBrowserWide: null, focusedPaneId: 'pane-a',
    terminals: { 'pane-a': { termId: '1', resident: false }, 'pane-b': { termId: '7', resident: false }, 'pane-c': { termId: '8', resident: false } },
    flushPendingLayoutUpdate() {}, terminalPaneIdOfFocus: () => null, captureRenderFocus: () => null, restoreRenderFocus() {}, isFocusLost: () => false,
    releaseNormalPaneFocusMode: () => { context.paneFocusMode = null; calls.push('release'); }, resetGridSizing() {}, render: () => calls.push('render'),
    updatePaneCloseLock() {}, fitAll() {}, requestAnimationFrame: callback => callback(), focusPane: id => calls.push(['focus', id]),
    showResidentPane: (id, options) => calls.push(['show', id, options.focus]), ...overrides,
  };
  context.residentSidebar ||= { canOpenTermId: () => true, reloadIfIdle() {}, sync() {}, agentIdForTermId: () => null };
  vm.runInNewContext(['function residentPlacement', 'function adoptResidentPanes', 'function adoptResidentPane(', 'function removeFromPaneLayout'].map(marker => block(renderer, marker)).join(''), context);
  return { context, calls };
}

test('引き継いだペインは、グリッドと格納一覧の並びから外して常駐にする', () => {
  const { context } = screen();
  context.adoptResidentPanes(['7', '8', '99']);
  assert.equal(JSON.stringify([context.tree.order, context.tree.stashOrder]), JSON.stringify([['pane-a'], []]));
  assert.deepEqual(Object.values(context.terminals).map(t => t.resident), [false, true, true]);
});

test('入力中・拡大表示中のペインは、常駐の全面表示に切り替えて見せ続ける', () => {
  const typing = screen({ terminalPaneIdOfFocus: () => 'pane-b' });
  typing.context.adoptResidentPanes(['7']);
  assert.equal(JSON.stringify(typing.calls.at(-1)), JSON.stringify(['show', 'pane-b', true]));
  const expanded = screen({ paneFocusMode: { selectedId: 'pane-b', stashedIds: [] } });
  expanded.context.adoptResidentPanes(['7']);
  assert.equal(expanded.calls[0], 'release');
  assert.equal(JSON.stringify(expanded.calls.at(-1)), JSON.stringify(['show', 'pane-b', false]));
});

test('相談ルームの横に出しているペインは、その場所のまま常駐にする', () => {
  const { context, calls } = screen({ paneFocusMode: { resident: true, room: true, selectedId: 'pane-b', stashedIds: [] } });
  context.tree = { order: ['pane-b'], stashOrder: ['pane-c'] };
  context.adoptResidentPanes(['7']);
  assert.equal(context.terminals['pane-b'].resident, true);
  assert.equal(JSON.stringify(context.tree.order), JSON.stringify(['pane-b']));
  assert.deepEqual(calls, ['render']);
});

test('変換の途中・画面の準備前は描き直さず、次の知らせで反映する', () => {
  for (const overrides of [{ initialRenderDone: false }, { workPaneCompositionActive: true }]) {
    const { context, calls } = screen(overrides);
    context.adoptResidentPanes(['7']);
    assert.equal(context.terminals['pane-b'].resident, false);
    assert.deepEqual(calls, []);
  }
  const { context } = screen();
  context.terminals['pane-a'].composing = true;
  context.adoptResidentPanes(['7']);
  assert.equal(context.terminals['pane-b'].resident, false);
  context.terminals['pane-a'].composing = false;
  context.adoptResidentPanes(['7']);
  assert.equal(context.terminals['pane-b'].resident, true);
});

// POST /api/set-lock と、控えを重ねる画面の保存。ウィンドウはあるが、画面は通知を受け取れない状態。
function lockWiring() {
  const handlers = {};
  const context = {
    ptys: new Map([['1', {}]]), win: { isDestroyed: () => false, webContents: { send() {} } }, applyPaneStateToLayout,
    cachedStates: { 'pane-1': { termId: '1', lock: null } }, writeStateFile() {}, getPublicPaneStates: () => ({}), isProtectedResidentPane: () => false,
    isForbiddenOrigin: () => false, readJsonBody: (req, res, limit, callback) => callback(req.body), saveHolderLayout() {}, LOG_PREFIX: 'test', console,
    ipcMain: { on: (name, callback) => { handlers[name] = callback; } },
  };
  const route = main.slice(main.indexOf("    if (req.method === 'POST' && url.pathname === '/api/set-lock')"), main.indexOf('    // POST /api/agentroom'));
  vm.runInNewContext('var lastPaneLayout = null;\n' + block(main, 'const acceptedWaitingByTermId', ';').replace('const ', 'var ')
    + block(main, 'function withAcceptedWaiting') + block(main, "ipcMain.on('terminal:save-layout'", '\n});'), context);
  const run = vm.runInNewContext(`(function (req, res, url) { ${route} })`, context);
  const post = lock => run({ method: 'POST', body: JSON.stringify({ termId: '1', lock }) }, { writeHead() {}, end() {} }, { pathname: '/api/set-lock' });
  const save = lock => handlers['terminal:save-layout'](null, { panes: [{ paneId: 'pane-1', termId: '1', lock }], order: ['pane-1'], stashOrder: [] });
  const reattached = () => planLivePaneReattach({ liveIds: ['1'], layout: context.lastPaneLayout, defaultCwd: '/tmp' }).panes[0].lock;
  return { context, post, save, reattached };
}

test('画面の準備前に付けたロックと解除は、並びの記録に反映し、古い画面の保存で巻き戻らない', () => {
  const w = lockWiring();
  w.save(null);
  w.post({ close: false });
  assert.equal(JSON.stringify(w.reattached()), JSON.stringify({ close: false }));
  assert.equal(JSON.stringify(w.context.cachedStates['pane-1'].lock), JSON.stringify({ close: false }));
  w.save(null); // 作り直す前の画面の保存
  assert.equal(JSON.stringify(w.reattached()), JSON.stringify({ close: false }));
  for (const released of [null, { close: true }]) {
    w.post(released);
    w.save({ close: false });
    assert.equal(JSON.stringify(w.context.lastPaneLayout.panes[0].lock), JSON.stringify(released));
  }
});

test('作り直した画面へ戻す一覧には、並びの記録に無いペインにも、受け付けたロックを重ねる', () => {
  const context = {
    ptys: new Map([['1', {}]]), lastPaneLayout: null, os, planLivePaneReattach, backgroundWork: { isRunning: () => false },
    residentMarks: () => ({}), workPaneMark: () => null, outputReplay: { hold() {} }, restoredPaneCount: 0,
    acceptedWaitingByTermId: new Map([['1', { lock: { close: false } }]]),
  };
  vm.runInNewContext(block(main, 'function reattachLiveTerminalPanes'), context);
  assert.equal(JSON.stringify(context.reattachLiveTerminalPanes().panes[0].lock), JSON.stringify({ close: false }));
});

test('画面の復元中に届いたロックは、控えて作成時に適用する', () => {
  const handlers = {};
  const context = { VKIpc: { on: (name, callback) => { handlers[name] = callback; } }, terminals: {}, restoreWaitingUpdates: new Map(), updatePaneCloseLock() {}, schedulePaneLayoutSave() {} };
  vm.runInNewContext(block(renderer, "VKIpc.on('terminal:set-lock'", '\n});'), context);
  handlers['terminal:set-lock']('1', { close: false });
  assert.equal(JSON.stringify(context.restoreWaitingUpdates.get('1')), JSON.stringify({ lock: { close: false } }));
  handlers['terminal:set-lock']('1', null);
  assert.equal(JSON.stringify(context.restoreWaitingUpdates.get('1')), JSON.stringify({ lock: null }));
});

// 画面が閉じたペインの終了を、本体が常駐の保護で断ったとき。
function refusedWiring({ provisional = [], handingOver = [] } = {}) {
  const handlers = {}; const sent = []; const killed = []; const handover = new Set(handingOver); const guard = { protected: true };
  const context = {
    os, console: { warn() {} }, isInternalBrowserSender: event => event.main !== false, ptys: new Map([['7', {}]]), lastPaneLayout: { panes: [{ paneId: 'pane-b', termId: '7', cwd: '/tmp', apiTitle: '作業' }] },
    acceptedWaitingByTermId: new Map([['7', { lock: { close: true } }]]), isProtectedResidentPane: () => guard.protected, killPane: id => killed.push(id),
    provisionalResidentPanes: { has: id => provisional.includes(id) }, residentPaneHandover: { has: id => handover.has(id) },
    win: { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } },
    ipcMain: { on: (name, callback) => { handlers[name] = callback; } },
  };
  vm.runInNewContext(block(main, 'const refusedPaneCloses', ';').replace('const ', 'var ') + block(main, "ipcMain.on('terminal:kill'", '\n});')
    + block(main, 'function savedPaneOf') + block(main, 'function rememberRefusedPaneClose') + block(main, 'function restoreRefusedPanes'), context);
  return { context, sent, killed, guard, kill: (event = {}) => handlers['terminal:kill'](event, '7') };
}

test('終了を断ったペインは、正しい置き場に戻ったと報告されるまで知らせ直し、終了しない', () => {
  for (const placed of [{ resident: true }, { residentCloseHeld: true }]) {
    const w = refusedWiring();
    w.kill();
    assert.deepEqual(w.killed, []);
    const [channel, [pane]] = w.sent[0];
    assert.equal(channel, 'resident-agents:close-refused');
    assert.equal(JSON.stringify([pane.id, pane.cwd, pane.apiTitle, pane.residentProtected, pane.lock]), JSON.stringify(['7', '/tmp', '作業', true, { close: true }]));
    w.context.restoreRefusedPanes({}); // 戻せていない定期報告
    w.context.restoreRefusedPanes({ 'pane-9': { termId: '7', resident: false } }); // 閉じられる状態で出ている間は残す
    assert.equal(w.sent.length, 3);
    w.context.restoreRefusedPanes({ 'pane-9': { termId: '7', ...placed } });
    w.context.restoreRefusedPanes({});
    assert.equal(w.sent.length, 3);
  }
});

test('保護が無くなったペインは、画面に戻ったら記録を消す', () => {
  const w = refusedWiring();
  w.kill();
  w.guard.protected = false;
  w.context.restoreRefusedPanes({ 'pane-9': { termId: '7', resident: false } });
  w.context.restoreRefusedPanes({});
  assert.equal(w.sent.length, 1);
});

test('終了したペイン・引き渡すペイン・作成の途中のペインは、閉じたあとに戻さない', () => {
  for (const options of [{ provisional: ['7'] }, { handingOver: ['7'] }]) {
    const w = refusedWiring(options);
    w.kill();
    assert.deepEqual(w.sent, []);
  }
  const exited = refusedWiring();
  exited.context.ptys.clear();
  exited.kill();
  assert.deepEqual(exited.sent, []);
});

// 画面側の判定と 4 つの経路。並びの操作と判定は実物を使い、端末の作成・描画・サイドバーを差し替える。
function paneScreen({ openable = true, ...overrides } = {}) {
  const sent = []; const toasts = []; const calls = []; let reloads = 0;
  const context = {
    initialRenderDone: true, workPaneCompositionActive: false, handingOverResidentPanes: new Set(), console: { warn() {} },
    tree: { order: [], stashOrder: [] }, terminals: {}, paneFocusMode: null, internalBrowserWide: null, focusedPaneId: null,
    residentSidebar: { canOpenTermId: () => openable, reloadIfIdle: () => { reloads++; }, isFirstLoadPending: () => false, sync() {}, agentIdForTermId: () => null },
    newId: () => 'pane-9', isSafeExternalUrl: () => true, residentUnconfirmedCount: 0, RESIDENT_UNCONFIRMED_TOAST: 'unconfirmed',
    createTerminal: async (paneId, _cwd, options, result) => { calls.push('create'); context.terminals[paneId] = { termId: result.id, resident: options.resident === true, term: { cols: 80, rows: 24 } }; },
    placeNewPane: id => context.tree.order.push(id), resetGridSizing() {}, render: () => calls.push('render'), updatePaneCloseLock() {}, recomputeStatus() {}, fitAll() {},
    flushPendingLayoutUpdate: () => calls.push('flush'), captureRenderFocus: () => { calls.push('capture'); return 'focused'; }, restoreRenderFocus: saved => calls.push(['restore', saved]),
    terminalPaneIdOfFocus: () => null, isFocusLost: () => false, discardDemotedPane() {}, showResidentPane() {}, focusPane() {},
    showGenericToast: message => toasts.push(message), demotedPaneMessage: () => 'demoted', schedulePaneLayoutSave() {},
    showDemotedPane: paneId => { context.terminals[paneId].resident = false; context.tree.order.push(paneId); return true; },
    requestAnimationFrame: callback => callback(), VKIpc: { send: (...args) => sent.push(args), invoke: async () => null }, ...overrides,
  };
  vm.runInNewContext(['function residentPlacement', 'function placeRestoredResidentPanes', 'async function restoreRefusedPanes',
    'function adoptResidentPanes', 'function adoptResidentPane(', 'function removeFromPaneLayout', 'async function demoteResidentPanes'].map(marker => block(renderer, marker)).join('')
    + renderer.match(/^function isCloseLocked.*$/m)[0], context);
  const addPane = extra => { context.terminals['pane-9'] = { termId: '7', resident: false, ...extra }; context.tree.order.push('pane-9'); };
  // 置き場（card: カードから開く常駐、grid: 通常の並び）と、閉じるボタンがロックされるか。
  const result = () => {
    const t = context.terminals['pane-9'];
    return [t.resident ? 'card' : 'grid', context.isCloseLocked(t)];
  };
  return { context, sent, toasts, calls, addPane, result, reloads: () => reloads };
}

const PATHS = {
  '引き継ぎの通知': async (f) => { f.addPane(); f.context.adoptResidentPanes(['7']); },
  '拒否後の復元': async (f, residentProtected) => { await f.context.restoreRefusedPanes([{ id: '7', cwd: '/tmp', residentProtected }]); },
  'ウィンドウの作り直し': async (f, residentProtected) => {
    const pane = { id: '7', paneId: 'pane-9', ...(residentProtected ? { resident: true, residentCheckCard: true } : {}) };
    await f.context.placeRestoredResidentPanes([pane]);
    f.addPane({ resident: pane.resident === true, residentCloseHeld: pane.residentCloseHeld === true });
    if (pane.resident === true) f.context.tree.order.length = 0; // 常駐は並びに置かない
  },
  '通常ペインへの引き渡し': async (f, _residentProtected, openable) => {
    f.addPane(openable ? { resident: true } : { residentCloseHeld: true });
    await f.context.demoteResidentPanes(['7']);
  },
};
const CARD_TOAST = '常駐エージェントのペインのため閉じていません。サイドバーのカードから開けます';
const HELD_TOAST = '常駐エージェントのペインとして保護されているため、閉じられません';
// [経路, 保護中か, カードから開けるか, 置き場, 閉じるボタンのロック, 案内]
const TABLE = [
  ['引き継ぎの通知', true, true, 'card', true, []],
  ['引き継ぎの通知', true, false, 'grid', true, []],
  ['拒否後の復元', true, true, 'card', true, [CARD_TOAST]],
  ['拒否後の復元', true, false, 'grid', true, [HELD_TOAST]],
  ['拒否後の復元', false, true, 'grid', false, []],
  ['拒否後の復元', false, false, 'grid', false, []],
  ['ウィンドウの作り直し', true, true, 'card', true, []],
  ['ウィンドウの作り直し', true, false, 'grid', true, []],
  ['ウィンドウの作り直し', false, true, 'grid', false, []],
  ['ウィンドウの作り直し', false, false, 'grid', false, []],
  ['通常ペインへの引き渡し', false, true, 'grid', false, ['demoted']],
  ['通常ペインへの引き渡し', false, false, 'grid', false, ['demoted']],
];
for (const [route, residentProtected, openable, place, locked, toasts] of TABLE) {
  test(`${route}: 保護中=${residentProtected}・カードから開ける=${openable} は、置き場=${place}・閉じるボタンのロック=${locked}`, async () => {
    const f = paneScreen({ openable });
    await PATHS[route](f, residentProtected, openable);
    assert.deepEqual(f.result(), [place, locked]);
    assert.deepEqual(f.toasts, toasts);
    assert.equal(f.context.tree.order.includes('pane-9'), place === 'grid');
    if (residentProtected && !openable) assert.equal(f.reloads() > 0, true); // サイドバーを読み直す
  });
}

test('カードから開けず通常の並びに残したペインは、開けるようになった次の知らせで常駐にする', () => {
  let openable = false;
  const f = paneScreen();
  f.context.residentSidebar.canOpenTermId = () => openable;
  f.addPane();
  f.context.adoptResidentPanes(['7']);
  assert.deepEqual(f.result(), ['grid', true]);
  openable = true;
  f.context.adoptResidentPanes(['7']);
  assert.deepEqual(f.result(), ['card', true]);
  assert.equal(f.context.terminals['pane-9'].residentCloseHeld, false);
});

test('通常ペインへ引き渡しても、API が付けたロックは残す', async () => {
  const f = paneScreen();
  f.addPane({ residentCloseHeld: true, lock: { close: false } });
  await f.context.demoteResidentPanes(['7']);
  assert.deepEqual(f.result(), ['grid', true]);
});

test('画面に端末の無いペインを引き渡すときは、本体が受け付けたロックを付ける', async () => {
  const f = paneScreen({ VKIpc: { send() {}, invoke: async () => ({ id: '7', cwd: '/tmp', lock: { close: false } }) } });
  await f.context.demoteResidentPanes(['7']);
  assert.equal(JSON.stringify(f.context.terminals['pane-9'].lock), JSON.stringify({ close: false }));
});

test('終了を断られたペインは、知らせ直しでは作り直さず、案内も出し直さない', async () => {
  const f = paneScreen({ openable: false });
  const panes = [{ id: '7', cwd: '/tmp', apiTitle: '作業', residentProtected: true }];
  await f.context.restoreRefusedPanes(panes);
  await f.context.restoreRefusedPanes(panes);
  assert.equal(Object.keys(f.context.terminals).length, 1);
  assert.equal(f.context.terminals['pane-9'].apiTitle, '作業');
  assert.deepEqual(f.toasts, [HELD_TOAST]);
  assert.equal(JSON.stringify(f.sent), JSON.stringify([['terminal:adopt-ready', { id: '7', cols: 80, rows: 24 }]]));
});

test('終了を断られたペインを戻す描画は、端末の作成の後にフォーカスを控えて戻す', async () => {
  const f = paneScreen();
  await f.context.restoreRefusedPanes([{ id: '7', residentProtected: true }]);
  assert.deepEqual(f.calls, ['create', 'flush', 'capture', 'render', ['restore', 'focused']]);
});

test('起動時の復元は、カードを確かめずに常駐のままにする', () => {
  const f = paneScreen({ openable: false });
  const startup = { id: '7', resident: true };
  f.context.placeRestoredResidentPanes([startup]);
  assert.equal(startup.resident, true);
});

// 画面の起動処理のうち復元の部分と、読み込み後の判定し直しを、実物のまま動かす。サイドバーの一覧の読み込みは、finishLoad を呼ぶまで終わらない。
// panes は本体で生きているペイン。openable は、読み込みが終わったあとにカードから開けるペイン番号。
function restoreScreen({ panes = [['7', true], ['8', false]], openable = [] } = {}) {
  const sent = []; const handlers = {}; const frames = []; const timers = [];
  let loaded = false; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const live = new Map(panes.map(([id, resident]) => [id, { paneId: `pane-${id}`, ...(resident ? { resident: true, residentCheckCard: true } : {}) }]));
  const context = {
    console: { warn() {} }, initialRestorePending: true, initialRenderDone: false, restoreWaitingUpdates: null, _idCounter: 0, DEFAULT_SIDEBAR_WIDTH: 280,
    terminals: {}, tree: null, paneFocusMode: null, internalBrowserWide: null, focusedPaneId: null,
    workPaneCompositionActive: false, handingOverResidentPanes: new Set(),
    ResidentPaneView: require('../renderer/residentPaneView'),
    residentSidebar: {
      canOpenTermId: id => loaded && openable.includes(id), reloadIfIdle() {}, sync() {}, agentIdForTermId: () => null,
      load: () => gate, isFirstLoadPending: () => !loaded, whenLoadsSettled: () => gate,
    },
    VKIpc: {
      on: (name, callback) => { handlers[name] = callback; },
      invoke: async () => ({ panes: [...live].map(([id, pane]) => ({ id, ...pane })), order: [...live.values()].filter(pane => !pane.resident).map(pane => pane.paneId), stashOrder: [] }),
      send: (...args) => sent.push(args),
    },
    createTerminal: async (paneId, _cwd, options, result) => { context.terminals[paneId] = { termId: result.id, resident: options.resident, residentCloseHeld: options.residentCloseHeld, term: { cols: 80, rows: 24, focus() {} } }; },
    closePane: paneId => { delete context.terminals[paneId]; context.tree.order = context.tree.order.filter(id => id !== paneId); },
    placeNewPane: paneId => context.tree.order.push(paneId), isResidentShown: () => false, capturePaneScreen: () => () => {},
    flushPendingLayoutUpdate() {}, terminalPaneIdOfFocus: () => null, captureRenderFocus: () => null, restoreRenderFocus() {}, isFocusLost: () => false,
    isSafeExternalUrl: () => true, render() {}, updatePaneCloseLock() {}, recomputeStatus() {}, fitTerminal() {}, fitAll() {}, markRestoredPaneRedraw() {}, schedulePaneLayoutSave() {},
    showGenericToast() {}, showRestoreWarning() {}, requestAnimationFrame: callback => frames.push(callback), setTimeout: callback => timers.push(callback),
  };
  const start = renderer.indexOf('  if (initialRestorePending && Object.keys(terminals).length === 0) {');
  const restore = renderer.slice(start, renderer.indexOf('  // 起動時に既存端末が残っていた場合の防御', start));
  vm.runInNewContext(['function residentPlacement', 'function placeRestoredResidentPanes', 'async function placeRestoredResidentPanes',
    'function recheckRestoredResidentPanes', 'function showDemotedPane'].map(marker => block(renderer, marker)).join('')
    + block(renderer, "VKIpc.on('terminal:exit'", '\n});') + `async function restoreStep() {\n${restore}\nreturn 'initial-pane';\n}`, context);
  const paint = () => frames.splice(0).forEach(callback => callback());
  return {
    context, sent, timers, paint,
    // 読み込みを待って復元が止まっていれば 'blocked'。
    run: () => Promise.race([context.restoreStep(), tick().then(tick).then(() => 'blocked')]),
    exit: id => { live.delete(id); handlers['terminal:exit'](id); },
    finishLoad: async () => { loaded = true; release(); await tick(); paint(); },
    ready: () => sent.filter(args => args[0] === 'terminal:restore-ready').map(args => args[1].map(pane => pane.id).join()),
    placed: () => Object.values(context.terminals).map(t => [t.termId, t.resident ? 'card' : 'grid', !!t.residentCloseHeld, context.tree.order.includes(`pane-${t.termId}`)]),
  };
}

test('一覧の読み込みが終わらなくても、復元0件の起動は最初の描画へ進む', async () => {
  const f = restoreScreen({ panes: [] });
  assert.equal(await f.run(), 'initial-pane');
});

test('一覧の読み込みが終わらなくても、生きているペインの準備完了を送り、保護中のペインはいったん常駐にする', async () => {
  const f = restoreScreen();
  assert.equal(await f.run(), undefined);
  f.paint();
  assert.deepEqual(f.ready(), ['7,8']);
  assert.equal(JSON.stringify(f.placed()), JSON.stringify([['7', 'card', false, false], ['8', 'grid', false, true]]));
});

for (const [name, openable, expected] of [
  ['正常に終わり、開ける', ['7'], ['7', 'card', false, false]],
  ['読み取りエラー・例外で終わるか、カードが無く、開けない', [], ['7', 'grid', true, true]],
]) {
  test(`後から一覧の読み込みが${name}ペインは、置き場=${expected[1]}・閉じるボタンのロック=${expected[2]}`, async () => {
    const f = restoreScreen({ openable });
    await f.run(); f.paint();
    await f.finishLoad();
    assert.equal(JSON.stringify(f.placed()[0]), JSON.stringify(expected));
    assert.equal(f.timers.length, 0);
  });
}

test('判定し直しは、変換中は終わってから行う', async () => {
  const f = restoreScreen();
  await f.run(); f.paint();
  f.context.workPaneCompositionActive = true;
  await f.finishLoad();
  assert.equal(f.placed()[0][1], 'card');
  f.context.workPaneCompositionActive = false;
  f.timers.shift()();
  assert.equal(JSON.stringify(f.placed()[0]), JSON.stringify(['7', 'grid', true, true]));
});

test('判定し直しは、引き渡しの最中は待ち、通常のペインになっていれば触らない', async () => {
  const f = restoreScreen();
  await f.run(); f.paint();
  f.context.handingOverResidentPanes.add('7');
  await f.finishLoad();
  assert.equal(f.placed()[0][1], 'card');
  f.context.handingOverResidentPanes.clear();
  f.context.terminals['pane-7'].resident = false;
  f.timers.shift()();
  assert.equal(f.context.terminals['pane-7'].residentCloseHeld, false);
  assert.equal(f.timers.length, 0);
});

for (const [name, exited, remaining] of [['通常ペイン', ['8'], ['7']], ['常駐ペイン自身', ['7'], ['8']], ['すべてのペイン', ['7', '8'], []]]) {
  test(`一覧を読み込む間に${name}が終了しても、終了したペインの端末が残らない`, async () => {
    const f = restoreScreen();
    await f.run(); f.paint();
    for (const id of exited) f.exit(id);
    await f.finishLoad();
    assert.equal(JSON.stringify(Object.values(f.context.terminals).map(t => t.termId)), JSON.stringify(remaining));
    assert.equal(f.context.tree.order.length, remaining.length);
  });
}

for (const [name, exited, remaining] of [['1つ', ['8'], '7'], ['すべて', ['7', '8'], '']]) {
  test(`最初の描画を待つ間にペインが${name}終了しても、残りのペインの準備完了を送る`, async () => {
    const f = restoreScreen();
    await f.run();
    for (const id of exited) f.exit(id);
    f.paint();
    assert.deepEqual(f.ready(), [remaining]);
  });
}

// 実物のサイドバーで、最初の読み込みの終わり方ごとに、待ちの解決とカードから開けるかを確かめる。
for (const [name, read, openable] of [
  ['正常', () => ({ agents: [agent('one', '一番')] }), true],
  ['読み取りエラー', () => ({ agents: [], error: '読めません' }), false],
  ['描画の例外', () => ({ agents: [agent('one', '一番')] }), false],
]) {
  test(`サイドバーの最初の読み込みが${name}で終わると、待ちが解決し、カードから開ける=${openable}`, async t => {
    const { window } = new JSDOM();
    t.after(() => window.close());
    const sidebar = require('../renderer/residentSidebar').createResidentSidebar({
      document: window.document,
      ipc: { invoke: async channel => (channel === 'resident-agents:read' ? read() : channel === 'resident-agents:states' ? [{ id: 'one', status: 'running', termId: '7' }] : { supported: true }) },
      getPane: () => { if (name === '描画の例外') throw new Error('render failed'); return null; },
      getShownPaneId: () => null, showPane() {}, focusPane() {}, hideShownPane() {}, confirmStop: async () => true, openEditor() {},
      createHeader: () => ({ header: window.document.createElement('div') }), backgroundReason: '',
    });
    const loading = sidebar.load().catch(() => {});
    assert.equal(sidebar.isFirstLoadPending(), true);
    await sidebar.whenLoadsSettled();
    await loading;
    assert.equal(sidebar.isFirstLoadPending(), false);
    assert.equal(sidebar.canOpenTermId('7'), openable);
  });
}

test('変換の途中・画面の準備前は作り直さない', async () => {
  for (const overrides of [{ initialRenderDone: false }, { workPaneCompositionActive: true }]) {
    const f = paneScreen(overrides);
    await f.context.restoreRefusedPanes([{ id: '7', residentProtected: true }]);
    assert.deepEqual(f.context.terminals, {});
  }
});

test('カードから開けるのは、一覧が読み込み済みでエラーが無く、状態の番号に定義のカードがあるときだけ', () => {
  const { canOpenTerm } = require('../renderer/residentSidebar');
  const view = { loaded: true, readError: '', supported: true, definitions: [{ id: 'one' }], states: new Map([['one', { termId: '7' }], ['gone', { termId: '8' }]]) };
  assert.equal(canOpenTerm(view, '7'), true);
  assert.equal(canOpenTerm(view, '8'), false); // 一覧が古く、定義のカードが無い
  for (const patch of [{ loaded: false }, { readError: '読めません' }, { renderFailed: true }, { supported: false }, { definitions: [] }, { states: new Map([['one', { termId: null }]]) }]) {
    assert.equal(canOpenTerm({ ...view, ...patch }, '7'), false);
  }
});

test('画面を作り直すとき、カードを確かめる印は、常駐が動いていて作成の途中でない保護中のペインにだけ付ける', () => {
  for (const [residentRuntime, provisional, marked] of [[{}, false, true], [null, false, undefined], [{}, true, undefined]]) {
    const context = {
      ptys: new Map([['1', {}]]), lastPaneLayout: null, os, planLivePaneReattach, backgroundWork: { isRunning: () => false },
      residentMarks: () => ({ resident: true }), workPaneMark: () => null, outputReplay: { hold() {} }, restoredPaneCount: 0,
      acceptedWaitingByTermId: new Map(), residentRuntime, provisionalResidentPanes: { has: () => provisional },
    };
    vm.runInNewContext(block(main, 'function reattachLiveTerminalPanes'), context);
    assert.equal(context.reattachLiveTerminalPanes().panes[0].residentCheckCard, marked);
  }
});

// 調停の完了を手で進められるようにする。
function reconcileWiring(t) {
  const w = definitionWiring(t);
  const finishes = [];
  w.context.residentRuntime = { isClosed: () => false, observeDefinitions() {}, unconfirmedHandOffIds: () => [], reconcile: () => new Promise(resolve => finishes.push(resolve)) };
  return { ...w, finish: async index => { finishes[index](); await tick(); await tick(); } };
}

test('後の調停に置き換わった古い一覧では手放さず、掃除は後の調停が引き継ぐ', async t => {
  const w = reconcileWiring(t);
  w.context.reconcileResidents({ state: { agents: [], error: '' }, cleanup: true });
  w.context.reconcileResidents({ state: { agents: [agent('one', '一番')], error: '' } });
  await w.finish(0);
  assert.equal(w.pane.residentToken, TOKEN);
  await w.finish(1);
  assert.equal(w.pane.residentToken, TOKEN);
  const carried = reconcileWiring(t);
  carried.context.reconcileResidents({ state: { agents: [], error: '' }, cleanup: true });
  carried.context.reconcileResidents({ state: { agents: [], error: '' } });
  await carried.finish(0);
  assert.equal(carried.pane.residentToken, TOKEN);
  await carried.finish(1);
  assert.equal(carried.pane.residentToken, null);
});

test('調停の完了を待つ間に定義が読めなくなったら手放さず、直ったあとの調停で掃除する', async t => {
  const w = reconcileWiring(t);
  w.context.reconcileResidents({ state: { agents: [], error: '' }, cleanup: true });
  w.context.observeResidentDefinitions({ agents: [], error: '読めません' });
  await w.finish(0);
  assert.equal(w.pane.residentToken, TOKEN);
  w.write([agent('two', '二番')]);
  w.context.observeResidentDefinitions({ agents: [], error: '' });
  await tick();
  await w.finish(1);
  assert.equal(w.pane.residentToken, null);
});

test('画面の準備ができたら、常駐が動かない起動でも、引き渡しを渡し直す', async () => {
  const handlers = {}; let settled = 0;
  const context = {
    ipcMain: { on: (name, callback) => { handlers[name] = callback; } }, markScreenDocumentReady() {}, pushMenuUpdate() {}, pushWidgetUpdate() {},
    residentPaneHandover: { unconfirmed: () => 0, settle: async () => { settled++; } }, startResidents() {}, SETUP_SHELL: true,
  };
  vm.runInNewContext(block(main, "ipcMain.on('terminal:renderer-ready'", '\n});'), context);
  await handlers['terminal:renderer-ready']({ sender: {} });
  assert.equal(settled, 1);
});

test('常駐の周期処理が無い起動は、画面の定期報告のたびに引き渡しを渡し直す。復元を確かめる印は公開しない', () => {
  for (const [residentTimer, expected] of [[null, 1], [1, 0]]) {
    let settled = 0;
    const w = adoptionWiring({ owns: [] });
    w.context.residentPaneHandover.settle = async () => { settled++; };
    const handlers = {};
    Object.assign(w.context, { ipcMain: { on: (name, callback) => { handlers[name] = callback; } }, ptys: new Map(), cachedStates: {}, residentPaneWatchStates: {}, residentTimer,
      reportedScreenSnapshots: new Map(), residentWorkPanes: { reconcile() {} }, writeStateFile() {}, getPublicPaneStates: () => ({}), handleNotificationTriggers() {}, restoreRefusedPanes() {} });
    vm.runInNewContext(block(main, "ipcMain.on('terminal:report-states'", '\n});'), w.context);
    handlers['terminal:report-states']({ sender: { send() {} } }, { 'pane-1': { termId: '7', resident: false, residentCloseHeld: true } });
    assert.equal(settled, expected);
    assert.equal('residentCloseHeld' in w.context.cachedStates['pane-1'], false);
  }
});

test('画面の古い報告が後から届いても、状態を返す API は受け付けたロックと解除を返す', () => {
  const context = {
    publicPaneStates: value => value, mergeConditionalScreenIdentifiers: value => value, mergeAgentLifecycleStates: value => value,
    agentGenerations: new Map(), agentLifecycles: new Map(), reportedScreenSnapshots: new Map(), conditionalTerminalInput: {},
    cachedStates: { 'pane-1': { termId: '7', lock: null }, 'pane-2': { termId: '8', lock: { close: false } } }, isProtectedResidentPane: () => false,
    acceptedWaitingByTermId: new Map([['7', { lock: { close: false } }], ['8', { lock: null }]]),
  };
  vm.runInNewContext(block(main, 'function getPublicPaneStates'), context);
  assert.equal(JSON.stringify(Object.values(context.getPublicPaneStates()).map(state => state.lock)), JSON.stringify([{ close: false }, null]));
});

test('引き渡すペインの情報は、保存した並びの作業フォルダと、受け付けたロックを返す', () => {
  const handlers = {};
  const context = {
    os, ptys: new Map([['7', {}]]), lastPaneLayout: { panes: [{ paneId: 'pane-1', termId: '7', cwd: '/work' }] }, isInternalBrowserSender: () => true,
    isProtectedResidentPane: () => false, acceptedWaitingByTermId: new Map([['7', { lock: { close: false } }]]),
    ipcMain: { handle: (name, callback) => { handlers[name] = callback; } },
  };
  vm.runInNewContext(block(main, 'function savedPaneOf') + block(main, "ipcMain.handle('resident-agents:demoted-pane'", '\n});'), context);
  assert.equal(JSON.stringify(handlers['resident-agents:demoted-pane']({}, '7')), JSON.stringify({ id: '7', cwd: '/work', lock: { close: false } }));
});

// 本体の定義の読み取りと調停（実物）と、実物のサイドバーをつなぐ。知らせは app.js の受け口の実物で受ける。
function connectedSidebar(t, agents) {
  const w = definitionWiring(t);
  const { window } = new JSDOM();
  t.after(() => window.close());
  if (agents === null) fs.writeFileSync(w.file, '{ broken');
  else w.write(agents);
  const counts = { notices: 0, reads: 0 };
  const shown = [];
  const states = [];
  let gate = null;
  let availabilityGate = null;
  const sidebar = require('../renderer/residentSidebar').createResidentSidebar({
    document: window.document,
    ipc: {
      invoke: async channel => {
        if (channel === 'resident-agents:states') return states.slice();
        if (channel !== 'resident-agents:read') { await availabilityGate; return { supported: true }; }
        counts.reads++;
        await gate?.before;
        const state = w.context.residentAgents.read();
        await gate?.after;
        return state;
      },
    },
    getPane: id => (id === '7' ? { paneId: '7' } : null), getShownPaneId: () => null, showPane: id => shown.push(id), focusPane() {}, hideShownPane() {}, confirmStop: async () => true, openEditor() {},
    createHeader: () => ({ header: window.document.createElement('div') }), backgroundReason: '',
  });
  window.document.body.append(sidebar.section);
  const handlers = {};
  let latest;
  vm.runInNewContext(renderer.match(/^VKIpc\.on\('resident-agents:definitions-changed'.*$/m)[0], {
    VKIpc: { on: (channel, callback) => { handlers[channel] = callback; } },
    residentSidebar: { load: options => (latest = sidebar.load(options)) },
  });
  // IPC と同じく、画面へは一覧の複製を渡す。
  const notice = list => { handlers['resident-agents:definitions-changed'](structuredClone(list)); return latest; };
  // beforeScreen は、本体が知らせを送ったあと、画面が処理する前の外の操作。
  const hooks = { beforeScreen: null };
  w.context.win.webContents.send = (channel, list) => {
    if (channel !== 'resident-agents:definitions-changed') return;
    counts.notices++;
    hooks.beforeScreen?.();
    void notice(list);
  };
  Object.assign(w.context, { process: { platform: 'darwin' }, SETUP_SHELL: false, globalPlainMode: true });
  const settle = async () => { for (let i = 0; i < 4; i++) await tick(); await sidebar.whenLoadsSettled(); };
  // 'before' は本体が読む前、'after' は本体が読んだあとで、画面の読み取りを止める。
  const hold = (at = 'after') => { let release; gate = { [at]: new Promise(resolve => { release = resolve; }) }; return () => { gate = null; release(); }; };
  const holdAvailability = () => { let release; availabilityGate = new Promise(resolve => { release = resolve; }); return () => { availabilityGate = null; release(); }; };
  return { ...w, window, sidebar, counts, states, shown, settle, hold, holdAvailability, notice, hooks };
}
// 常駐の引き継ぎで届く状態。
const adopt = c => { const state = { id: 'one', status: 'running', termId: '7' }; c.states.push(state); c.sidebar.applyChanged(state); };
// 外部の編集のあと、本体の読み取りを1回起こす。
const mainReads = c => c.context.isProtectedResidentPane('7');
const breakFile = c => { fs.writeFileSync(c.file, '{ broken'); mainReads(c); };
const openFromCard = c => {
  const button = c.sidebar.section.querySelector('.resident-card-pane');
  assert.ok(button, 'カードが残っている');
  button.click();
  assert.deepEqual(c.shown.splice(0), ['7']);
  assert.equal(c.sidebar.canOpenTermId('7'), true);
};
const cardNames = c => [...c.sidebar.section.querySelectorAll('.resident-card-name')].map(node => node.textContent);
const errorShown = c => !!c.sidebar.section.querySelector('.resident-agents-error');

for (const [name, before] of [['定義を外した一覧', []], ['読み取りエラー', null]]) {
  test(`サイドバーが${name}を読んだあと起動の途中で定義を戻すと、起動時の調停の知らせで読み直し、カードからペインを開ける`, async t => {
    const c = connectedSidebar(t, before);
    await c.sidebar.load();
    c.write([agent('one', '一番')]);
    c.context.startResidents();
    await c.settle();
    adopt(c);
    openFromCard(c);
  });
}

test('起動時の調停の知らせは、先に始まって古い一覧を受け取った読み込みより後勝ちになる', async t => {
  const c = connectedSidebar(t, []);
  await c.sidebar.load();
  const release = c.hold();
  const older = c.sidebar.load();
  await tick();
  c.write([agent('one', '一番')]);
  c.context.startResidents();
  release();
  await older;
  await c.settle();
  adopt(c);
  openFromCard(c);
});

test('画面の受け口ができる前の知らせが捨てられても、初回の読み込みが新しい一覧になる', async t => {
  const c = connectedSidebar(t, []);
  c.context.win.webContents.send = () => {};
  c.write([agent('one', '一番')]);
  c.context.startResidents();
  await c.sidebar.load();
  adopt(c);
  openFromCard(c);
});

test('壊れた定義を直すと、回復の調停の知らせで読み直し、カードから開ける', async t => {
  const c = connectedSidebar(t, null);
  await c.sidebar.load();
  assert.equal(errorShown(c), true);
  c.write([agent('one', '一番')]);
  mainReads(c);
  await c.settle();
  adopt(c);
  assert.equal(c.counts.notices, 1);
  openFromCard(c);
});

for (const [name, edit] of [['定義ファイルを削除した', c => fs.rmSync(c.file)], ['定義を一部だけ外した', c => c.write([agent('two', '二番')])]]) {
  test(`起動中に外で${name}内容を本体が読んでも知らせず、カードが残ってペインを開ける`, async t => {
    const c = connectedSidebar(t, [agent('one', '一番'), agent('two', '二番')]);
    await c.sidebar.load();
    adopt(c);
    edit(c);
    mainReads(c);
    c.context.residentAgents.read();
    await c.settle();
    assert.equal(c.counts.notices, 0);
    assert.equal(c.pane.residentToken, TOKEN);
    openFromCard(c);
  });
}

test('開けないペインがあるときの読み直しは、外で外された定義のカードを残し、増えたカードを足す', async t => {
  const c = connectedSidebar(t, [agent('one', '一番')]);
  await c.sidebar.load();
  adopt(c);
  c.write([agent('two', '二番')]);
  c.sidebar.reloadIfIdle();
  await c.settle();
  assert.deepEqual(cardNames(c), ['一番', '二番']);
  openFromCard(c);
});

test('壊れたあと定義を外した内容で直ると、回復の調停でペインが通常の並びへ出て、そのあとにカードが消える', async t => {
  const c = connectedSidebar(t, [agent('one', '一番')]);
  await c.sidebar.load();
  adopt(c);
  breakFile(c);
  await c.settle();
  assert.equal(c.counts.notices, 0);
  c.write([agent('two', '二番')]);
  mainReads(c);
  await c.settle();
  assert.equal(c.pane.residentToken, null);
  assert.equal(JSON.stringify(c.sent.filter(args => args[0] === 'handOver')), JSON.stringify([['handOver', ['7']]]));
  assert.equal(c.counts.notices, 1);
  assert.deepEqual(cardNames(c), ['二番']);
});

test('開けないペインの読み直しで画面が読むまでに定義が壊れても、カードが残ってペインを開ける', async t => {
  const c = connectedSidebar(t, [agent('one', '一番')]);
  await c.sidebar.load();
  adopt(c);
  const release = c.hold('before');
  c.sidebar.reloadIfIdle();
  fs.writeFileSync(c.file, '{ broken');
  release();
  await c.settle();
  assert.equal(errorShown(c), false);
  openFromCard(c);
});

// アプリ内の操作の IPC を、実物の受け口でつなぐ。
function appOperations(c) {
  const handlers = {};
  Object.assign(c.context, {
    ipcMain: { handle: (name, callback) => { handlers[name] = callback; } },
    assertResidentDefinitionSender() {}, processRoomNotifications: async () => {},
    residentTemplateApi: require('../utils/residentAgentTemplates'),
  });
  vm.runInNewContext(["ipcMain.handle('resident-agents:register-templates'", "ipcMain.handle('resident-agents:save'", "ipcMain.handle('resident-agents:remove'"]
    .map(marker => block(main, marker, '\n});')).join(''), c.context);
  return (name, value) => handlers[`resident-agents:${name}`]({}, value);
}

// 稼働中の定義 one を画面に出したあと、本体の知らせを起こす。起動時と回復の調停は、実物の入口を通す。
const listed = () => [agent('one', '一番'), agent('two', '二番')];
const NOTICES = [
  ['起動時の調停', listed(), async c => { c.context.startResidents(); }],
  ['回復の調停', null, async c => { c.write(listed()); mainReads(c); await tick(); }],
  ['アプリ内の保存', listed(), async c => { appOperations(c)('save', agent('two', '二番改')); }],
  ['アプリ内の削除', listed(), async c => { await appOperations(c)('remove', 'two'); }],
  ['テンプレート登録', listed(), async c => { appOperations(c)('register-templates', ['marketing']); }],
];
const EDITS = [
  ['有効な一覧から定義が外れて', c => c.write([agent('two', '二番')])],
  ['定義ファイルが消えて', c => fs.rmSync(c.file)],
  ['定義ファイルが壊れて', c => fs.writeFileSync(c.file, '{ broken')],
];
for (const [name, before, operate] of NOTICES) {
  for (const [editName, edit] of EDITS) {
    test(`${name}の知らせを画面が処理する前に${editName}も、カードからペインを開ける`, async t => {
      const c = connectedSidebar(t, before);
      await c.sidebar.load();
      c.hooks.beforeScreen = () => edit(c);
      await operate(c);
      await c.settle();
      adopt(c);
      assert.equal(c.counts.notices, 1);
      assert.equal(errorShown(c), false);
      assert.ok(cardNames(c).includes('一番'));
      openFromCard(c);
    });
  }
}

test('知らせの一覧は画面の読み取りと同じ項目で、画面はファイルを読まない', async t => {
  const c = connectedSidebar(t, listed());
  const sent = [];
  c.context.win.webContents.send = (channel, list) => sent.push(list);
  c.context.reconcileResidents({ announce: true });
  c.context.reconcileResidents({ cleanup: true, announce: true });
  assert.deepEqual(structuredClone(sent.at(-1)), structuredClone(c.context.residentAgents.read().agents));
  const reads = c.counts.reads;
  await c.notice(sent.at(-1));
  assert.equal(c.counts.reads, reads);
  assert.deepEqual(cardNames(c), ['一番', '二番']);
});

test('控えた一覧が無い知らせは、画面がファイルを読む', async t => {
  const c = connectedSidebar(t, listed());
  await c.notice(null);
  assert.equal(c.counts.reads, 1);
  assert.deepEqual(cardNames(c), ['一番', '二番']);
});

for (const [name, load] of [['初回の読み込み', c => c.sidebar.load()], ['利用者の操作による読み込み', c => c.sidebar.afterEditorClosed()]]) {
  for (const [order, noticeFirst] of [['知らせの反映が先', true], ['古い応答が先', false]]) {
    test(`先に始まった${name}と知らせが重なると、${order}でも本体が調停した一覧になる`, async t => {
      const c = connectedSidebar(t, [agent('two', '二番')]);
      const release = c.hold();
      const older = load(c);
      await tick();
      const newer = c.notice(listed());
      if (noticeFirst) await newer;
      release();
      await Promise.all([older, newer]);
      assert.deepEqual(cardNames(c), ['一番', '二番']);
    });
  }
}

test('知らせが続けて届き、古い知らせの取得が後で終わっても、古い一覧は反映しない', async t => {
  const c = connectedSidebar(t, listed());
  const release = c.holdAvailability();
  const older = c.notice([agent('one', '一番')]); // 取得が後で終わる古い知らせ
  await tick();
  c.holdAvailability()(); // 後の知らせの取得は止めない
  await c.notice(listed());
  release();
  await older;
  assert.deepEqual(cardNames(c), ['一番', '二番']);
});

test('調停が断った定義の一覧は知らせず、控えは前に受け付けた一覧のままにする', async t => {
  const c = connectedSidebar(t, listed());
  const sent = [];
  c.context.win.webContents.send = (channel, list) => sent.push(list);
  let reject = false;
  c.context.residentRuntime = {
    isClosed: () => false, observeDefinitions() {}, unconfirmedHandOffIds: () => [],
    reconcile: async (state, { onAccept }) => { if (reject) throw new Error('invalid resident definitions'); onAccept(state.agents); },
  };
  c.context.reconcileResidents({ cleanup: true, announce: true });
  await c.settle();
  assert.equal(sent.length, 1);
  reject = true;
  c.context.reconcileResidents({ state: { agents: [agent('bad', '断る')], error: '' }, cleanup: true, announce: true });
  await c.settle();
  assert.equal(sent.length, 1);
  c.context.reconcileResidents({ state: { agents: [], error: '読めません' }, announce: true });
  await c.settle();
  assert.equal(sent.length, 1);
  c.context.notifyResidentDefinitionsChanged();
  assert.deepEqual(sent.at(-1).map(item => item.id), ['one', 'two']);
});

test('起動時の調停の知らせは、調停が終わってから送り、後の調停に置き換わった調停では送らない', async t => {
  const c = connectedSidebar(t, [agent('one', '一番')]);
  const pending = [];
  c.context.residentRuntime = { reconcile: () => new Promise(resolve => pending.push(resolve)), isClosed: () => false, observeDefinitions() {}, unconfirmedHandOffIds: () => [] };
  c.context.reconcileResidents({ cleanup: true, announce: true });
  await c.settle();
  assert.equal(c.counts.notices, 0);
  c.context.reconcileResidents({ cleanup: true, announce: true });
  pending[0]();
  await c.settle();
  assert.equal(c.counts.notices, 0);
  pending[1]();
  await c.settle();
  assert.equal(c.counts.notices, 1);
});

test('起動時の調停は2か所とも知らせを指定する', () => {
  assert.equal(block(main, 'function startResidents').split('reconcileResidents({ cleanup: true, announce: true })').length - 1, 2);
});

for (const [name, agents, expected] of [['定義がある', [agent('one', '一番')], 'resident-card-main'], ['定義が0件', [], 'resident-agents-add']]) {
  test(`自動の読み直しで「再読み込み」が消えても、フォーカスはサイドバーに残る（${name}）`, async t => {
    const c = connectedSidebar(t, null);
    await c.sidebar.load();
    c.sidebar.section.querySelector('.resident-agents-reload').focus();
    c.write(agents);
    mainReads(c);
    await c.settle();
    assert.equal(c.counts.notices, 1);
    assert.equal(c.window.document.activeElement.classList.contains(expected), true);
  });
}

test('自動の読み直しでエラー表示が消えても、サイドバーの外で入力中のフォーカスは奪わない', async t => {
  const c = connectedSidebar(t, null);
  await c.sidebar.load();
  const input = c.window.document.createElement('input');
  c.window.document.body.append(input);
  input.focus();
  c.write([agent('one', '一番')]);
  mainReads(c);
  await c.settle();
  assert.equal(c.sidebar.section.querySelector('.resident-agents-reload'), null);
  assert.equal(c.window.document.activeElement, input);
});

test('戻し先を持つ読み込みが知らせの読み込みに置き換わっても、フォーカスを戻す', async t => {
  for (const [list, expected] of [[[agent('one', '一番')], 'resident-card-main'], [[], 'resident-agents-add']]) {
    const c = connectedSidebar(t, null);
    await c.sidebar.load();
    const release = c.hold();
    c.sidebar.section.querySelector('.resident-agents-reload').focus();
    c.sidebar.section.querySelector('.resident-agents-reload').click(); // 再読み込み（戻し先を持つ読み込み）
    const newer = c.notice(list); // 知らせの読み込み
    release();
    await newer;
    await c.settle();
    assert.equal(errorShown(c), false);
    assert.equal(c.window.document.activeElement.classList.contains(expected), true);
  }
});

// A21: 定義を戻す途中の一覧で、動いている AI を終了しない。本体の読み取り・調停と、ランタイムは実物。終了の指示は stops に残る。
const TOKEN_ONE = TOKEN;
async function runningResident(t, { overrides = {}, stored = null, beforeStart = null } = {}) {
  const c = connectedSidebar(t, listed());
  const records = new Map(stored ? [['one', stored]] : []);
  const calls = { launches: [], stops: [], shutdownStops: [] };
  const runtime = require('../utils/residentAgentRuntime').createResidentRuntime({
    files: { read: id => (records.has(id) ? { ...records.get(id) } : null), save: record => records.set(record.id, { ...record }), remove: id => records.delete(id), list: () => [...records.values()] },
    launch: async request => {
      const termId = request.agent.id === 'one' ? '7' : '8';
      calls.launches.push(request.agent.id);
      request.onPane?.(termId);
      return { termId, conversationId: request.conversationId || '22222222-2222-4222-8222-222222222222' };
    },
    stop: async request => { calls.stops.push(request.termId); },
    stopForShutdown: async request => { calls.shutdownStops.push(request.termId); },
    restore: async () => null, screen: async () => null, alive: async () => true,
    // アダプターの手放し（所有を外し、トークンを消す）の代わり。
    forget: id => { if (id !== 'one' || !c.pane.residentToken) return []; c.pane.setResidentToken(null); return ['7']; },
    notify: state => { if (state.deleted) void c.context.residentPaneHandover.handOver(state.demoted); },
    ...(typeof overrides === 'function' ? overrides(c) : overrides),
  });
  c.context.residentRuntime = runtime;
  Object.assign(c.context, { process: { platform: 'darwin' } });
  const settle = async () => { for (let i = 0; i < 4; i++) { await tick(); await runtime.tick(); } await c.sidebar.whenLoadsSettled(); };
  beforeStart?.(c);
  c.context.reconcileResidents({ cleanup: true, announce: true });
  await settle();
  const handedOver = () => c.sent.filter(args => args[0] === 'handOver').flatMap(args => args[1]);
  return { ...c, runtime, records, calls, settle, handedOver };
}
const onlyTwo = () => [agent('two', '二番')];
// 本体のどの読み取りからも、回復の調停が始まる。サイドバー以外の入口。
const READS = [
  ['ペインの保護の判定', c => mainReads(c)],
  ['起動票の照合に使う ID の読み取り', c => c.context.currentResidentDefinitionIds()],
  ['サイドバーの読み取り', c => c.context.residentAgents.read()],
];

for (const [name, read] of READS) {
  test(`壊れた定義を戻す途中でファイルが無くなっても、AI を終了せず常駐のまま、カードから開ける（${name}）`, async t => {
    const c = await runningResident(t);
    fs.writeFileSync(c.file, '{ broken');
    read(c);
    await c.settle();
    fs.rmSync(c.file);
    read(c);
    await c.settle();
    assert.equal(c.records.has('one'), true);
    c.write(listed());
    read(c);
    await c.settle();
    assert.deepEqual(c.calls.stops, []);
    assert.equal(c.calls.launches.filter(id => id === 'one').length, 1);
    assert.equal(c.pane.residentToken, TOKEN_ONE);
    assert.deepEqual(c.handedOver(), []);
    c.states.push(...c.runtime.states());
    await c.notice(listed());
    openFromCard(c);
  });

  test(`壊れた定義が稼働中の定義の抜けた一覧に直ると、AI を終了せず通常のペインにする（${name}）`, async t => {
    const c = await runningResident(t);
    fs.writeFileSync(c.file, '{ broken');
    read(c);
    await c.settle();
    c.write(onlyTwo());
    read(c);
    await c.settle();
    assert.deepEqual(c.calls.stops, []);
    assert.equal(c.pane.residentToken, null);
    assert.equal(c.context.isProtectedResidentPane('7'), false); // 通常のペインとして閉じられる。
    assert.ok(c.handedOver().includes('7'));
    assert.deepEqual(c.runtime.states().map(state => state.id), ['two']);
  });
}

test('直ったことに気づく前にファイルがまた無くなっても、読めるファイルが戻るまで待つ', async t => {
  const c = await runningResident(t);
  fs.writeFileSync(c.file, '{ broken');
  mainReads(c);
  await c.settle();
  c.write(onlyTwo());
  mainReads(c); // 回復の調停を予約する。
  fs.rmSync(c.file);
  await c.settle();
  assert.deepEqual(c.runtime.states().map(state => state.id).sort(), ['one', 'two']);
  c.write(listed());
  mainReads(c);
  await c.settle();
  assert.deepEqual(c.calls.stops, []);
  assert.equal(c.pane.residentToken, TOKEN_ONE);
});

test('手放したあとに定義が戻ると、新しい会話が起動し、手放したペインは通常のペインのまま残る', async t => {
  const c = await runningResident(t);
  fs.writeFileSync(c.file, '{ broken');
  mainReads(c);
  await c.settle();
  c.write(onlyTwo());
  mainReads(c);
  await c.settle();
  c.write(listed());
  c.context.reconcileResidents();
  await c.settle();
  assert.deepEqual(c.calls.stops, []);
  assert.equal(c.calls.launches.filter(id => id === 'one').length, 2);
  assert.equal(c.pane.residentToken, null);
});

// 壊れたあとに最初に受け付ける一覧が、アプリ内の操作で届く場合。
for (const [name, operate, expected] of [
  ['アプリ内の保存', c => appOperations(c)('save', agent('two', '二番改')), []],
  ['テンプレート登録', c => appOperations(c)('register-templates', ['marketing']), []],
  ['ほかの定義のアプリ内の削除', c => appOperations(c)('remove', 'two'), ['8']],
  ['その定義のアプリ内の削除', c => appOperations(c)('remove', 'one'), ['7']],
]) {
  test(`壊れた定義を直したあとの最初の調停が${name}でも、削除していない定義の AI は終了しない`, async t => {
    const c = await runningResident(t);
    fs.writeFileSync(c.file, '{ broken');
    mainReads(c);
    await c.settle();
    c.write(name === 'ほかの定義のアプリ内の削除' ? onlyTwo() : name === 'その定義のアプリ内の削除' ? listed() : onlyTwo());
    await operate(c);
    await c.settle();
    assert.deepEqual(c.calls.stops, expected);
  });
}

test('壊れた定義のファイルを消して、アプリから新しく定義を保存できる', async t => {
  const c = await runningResident(t);
  fs.writeFileSync(c.file, '{ broken');
  mainReads(c);
  await c.settle();
  fs.rmSync(c.file);
  const result = appOperations(c)('save', agent('three', '三番'));
  await c.settle();
  assert.equal(result.ok, true);
  assert.deepEqual(c.runtime.states().map(state => state.id), ['three']);
  assert.deepEqual(c.calls.stops, []);
  assert.equal(c.pane.residentToken, null);
});

test('壊れていない状態のアプリ内の削除は、今までどおり AI を終了する', async t => {
  const c = await runningResident(t);
  await appOperations(c)('remove', 'one');
  await c.settle();
  assert.deepEqual(c.calls.stops, ['7']);
});

test('回復の調停が順番を待つ間にアプリ内で削除したら、AI を終了する', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let hold = false;
  const c = await runningResident(t, { overrides: { alive: async () => { if (hold) await gate; return true; } } });
  hold = true;
  const busy = c.runtime.tick();
  await tick();
  c.context.observeResidentDefinitions({ agents: [], error: '読めません' });
  c.context.reconcileResidents({ state: { agents: onlyTwo(), error: '' } });
  c.write(listed());
  const removing = appOperations(c)('remove', 'one');
  release();
  await Promise.all([busy, removing]);
  await c.settle();
  assert.deepEqual(c.calls.stops, ['7']);
});

test('手放しが済む前に定義が戻れば、常駐のまま続ける', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let hold = false;
  const c = await runningResident(t, { overrides: { alive: async () => { if (hold) await gate; return true; } } });
  hold = true;
  const busy = c.runtime.tick();
  await tick();
  c.context.observeResidentDefinitions({ agents: [], error: '読めません' });
  c.context.reconcileResidents({ state: { agents: onlyTwo(), error: '' } });
  c.context.reconcileResidents({ state: { agents: listed(), error: '' } });
  release();
  await busy;
  await c.settle();
  assert.deepEqual(c.calls.stops, []);
  assert.equal(c.calls.launches.filter(id => id === 'one').length, 1);
  assert.equal(c.pane.residentToken, TOKEN_ONE);
});

test('回復のあとアプリが終了しても、手放す予定のペインは終了しない', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let hold = false;
  const c = await runningResident(t, { overrides: { alive: async () => { if (hold) await gate; return true; } } });
  hold = true;
  const busy = c.runtime.tick();
  await tick();
  c.context.observeResidentDefinitions({ agents: [], error: '読めません' });
  c.context.reconcileResidents({ state: { agents: onlyTwo(), error: '' } });
  const closing = c.runtime.close();
  release();
  await Promise.all([busy, closing]);
  assert.deepEqual([c.calls.stops, c.calls.shutdownStops], [[], []]);
});

// A21: 回復待ちの印は本体の1か所だけに置く。読み取りの結果 × 回復待ちの有無 × 呼び出し元の表。
// 稼働中の定義 one のペイン 7 について、kept: 常駐のまま / handed: 終了せず手放す / stopped: 終了の指示を出す。
const CALLERS = {
  起動時の調停: c => c.context.reconcileResidents({ cleanup: true, announce: true }),
  回復の調停: c => mainReads(c), // 読み取りだけを起こす。回復待ちで、読める定義なら予約される。
  保存: c => appOperations(c)('save', agent('two', '二番改')),
  テンプレート登録: c => appOperations(c)('register-templates', ['marketing']),
  別の定義の削除: c => appOperations(c)('remove', 'two'),
  その定義の削除: c => appOperations(c)('remove', 'one'),
};
const FILES = {
  定義あり: c => c.write(listed()),
  定義が抜けた一覧: c => c.write(onlyTwo()),
  ファイルが無い: c => fs.rmSync(c.file, { force: true }),
  読めない: c => fs.writeFileSync(c.file, '{ broken'),
};
const row = (起動時の調停, 回復の調停, 保存, テンプレート登録, 別の定義の削除, その定義の削除) => ({ 起動時の調停, 回復の調停, 保存, テンプレート登録, 別の定義の削除, その定義の削除 });
const KEPT = row('kept', 'kept', 'kept', 'kept', 'kept', 'kept'); // 読めないときは、アプリ内の操作も失敗する。
// 回復待ちの行に stopped があるのは、利用者がその定義を削除した列だけ。
const WAITING = {
  定義あり: row('kept', 'kept', 'kept', 'kept', 'kept', 'stopped'),
  定義が抜けた一覧: row('handed', 'handed', 'handed', 'handed', 'handed', 'stopped'),
  ファイルが無い: row('kept', 'kept', 'handed', 'handed', 'handed', 'stopped'),
  読めない: KEPT,
};
// 回復待ちで無いときは、今までどおり（一覧に無い定義は削除とみなす）。読み取りだけでは調停しない。
const NOT_WAITING = {
  定義あり: row('kept', 'kept', 'kept', 'kept', 'kept', 'stopped'),
  定義が抜けた一覧: row('stopped', 'kept', 'stopped', 'stopped', 'stopped', 'stopped'),
  ファイルが無い: row('stopped', 'kept', 'stopped', 'stopped', 'stopped', 'stopped'),
  読めない: KEPT,
};
const outcome = c => (c.calls.stops.includes('7') ? 'stopped' : c.pane.residentToken === TOKEN_ONE ? 'kept' : 'handed');
for (const [waiting, table] of [[true, WAITING], [false, NOT_WAITING]]) {
  for (const [fileName, expected] of Object.entries(table)) {
    for (const [caller, call] of Object.entries(CALLERS)) {
      test(`調停の表: 回復待ち${waiting ? 'あり' : 'なし'}・${fileName}・${caller} → ${expected[caller]}`, async t => {
        const c = await runningResident(t);
        if (waiting) { breakFile(c); await c.settle(); }
        FILES[fileName](c);
        await call(c);
        await c.settle();
        assert.equal(outcome(c), expected[caller]);
        assert.equal(c.records.has('one'), expected[caller] === 'kept');
        assert.equal(c.calls.launches.filter(id => id === 'one').length, 1);
      });
    }
  }
}

// 回復の調停が一覧を受け付けたあと、順番待ちの間（手放しが終わる前）に定義ファイルがまた変わる場合。
// pending は、読めないまま・無いままなので確定せず、記録もペインも残す。
for (const [name, changes, expected] of [
  ['読めなくなる', ['読めない'], 'pending'],
  ['無くなる', ['ファイルが無い'], 'pending'],
  ['読めなくなってから無くなる', ['読めない', 'ファイルが無い'], 'pending'],
  ['読めなくなってから、定義の抜けた一覧に直る', ['読めない', '定義が抜けた一覧'], 'handed'],
  ['読めなくなってから、定義が戻る', ['読めない', '定義あり'], 'kept'],
  ['無くなったあとに起動時の調停が来る', ['ファイルが無い', '起動時の調停'], 'pending'],
]) {
  test(`手放しが終わる前に定義ファイルが${name}と、終了の指示を出さない（${expected}）`, async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let hold = false;
    const c = await runningResident(t, { overrides: { alive: async () => { if (hold) await gate; return true; } } });
    hold = true;
    const busy = c.runtime.tick();
    await tick();
    breakFile(c);
    c.write(onlyTwo());
    mainReads(c); // 回復の調停を予約する。
    await tick();
    for (const change of changes) {
      if (FILES[change]) { FILES[change](c); mainReads(c); } else CALLERS[change](c);
      await tick();
    }
    release();
    await busy;
    await c.settle();
    assert.equal(c.calls.stops.includes('7'), false);
    assert.equal(outcome(c), expected === 'pending' ? 'kept' : expected);
    assert.equal(c.records.has('one'), expected !== 'handed');
    if (expected !== 'pending') return;
    // 読める一覧が届いたら、候補は残り続けずに確定する。
    c.write(onlyTwo());
    mainReads(c);
    await c.settle();
    assert.deepEqual(c.calls.stops, []);
    assert.equal(outcome(c), 'handed');
    assert.equal(c.records.has('one'), false);
  });
}

// A21 の指摘の経路 1: アプリ内の操作が回復後の一覧を先に受け付けたあと、予約済みの回復処理の読み直しで定義が抜けている。
for (const caller of ['保存', 'テンプレート登録', '別の定義の削除']) {
  test(`回復の調停を予約したあと${caller}が先に一覧を受け付けたら、予約済みの処理は何もしない`, async t => {
    const c = await runningResident(t);
    breakFile(c);
    await c.settle();
    c.write(listed());
    mainReads(c); // 回復の調停を予約する。
    const operated = CALLERS[caller](c);
    c.write(onlyTwo()); // 予約した処理が読み直す前に、定義が一時的に抜ける。
    await operated;
    await c.settle();
    assert.deepEqual(c.calls.stops.filter(id => id === '7'), []);
    assert.equal(c.pane.residentToken, TOKEN_ONE);
  });
}

// 経路 2: 予約済みの読み直しがファイル無しになり、そのあと定義の抜けた読めるファイルが届く。
for (const operate of [false, true]) {
  test(`予約済みの回復処理の読み直しでファイルが無くても、そのあとの定義の抜けた一覧で AI を終了しない（先の保存: ${operate ? 'あり' : 'なし'}）`, async t => {
    const c = await runningResident(t);
    breakFile(c);
    await c.settle();
    c.write(listed());
    mainReads(c);
    if (operate) CALLERS.保存(c);
    fs.rmSync(c.file);
    await c.settle();
    c.write(onlyTwo());
    mainReads(c);
    await c.settle();
    assert.deepEqual(c.calls.stops, []);
    assert.equal(outcome(c), operate ? 'kept' : 'handed'); // 保存が受け付けたあとは回復待ちで無いため、読み取りだけでは調停しない。
  });
}

// 経路 3: 予約済みの処理の読み直し自身が、別の読み取りエラーからの回復を検知する。
test('予約済みの回復処理が読み直す前にもう一度壊れて直っても、回復の調停は重ねて予約せず、次の一覧で AI を終了しない', async t => {
  const c = await runningResident(t);
  breakFile(c);
  await c.settle();
  c.write(listed());
  mainReads(c); // 回復の調停を予約する。
  breakFile(c);
  c.write(listed()); // 次に読むのは、予約した処理。
  setImmediate(() => c.write(onlyTwo())); // 予約した処理の直後に、定義が一時的に抜ける。
  await c.settle();
  assert.deepEqual(c.calls.stops, []);
  assert.equal(c.pane.residentToken, TOKEN_ONE);
});

// 経路 4: 回復待ちの間にファイルが無くなってから、起動時の調停が走る。
test('回復待ちでファイルが無いときの起動時の調停は、運用記録・起動票・ペインに触れず、読めるファイルが戻ると引き継ぐ', async t => {
  const token = '33333333-3333-4333-8333-333333333333';
  const stored = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '7', ownerToken: token, conversationId: '22222222-2222-4222-8222-222222222222', failures: 0, error: '', definitionHash: '' };
  let restored = 0;
  const c = await runningResident(t, {
    stored,
    overrides: { restore: async record => { if (record.id !== 'one') return null; restored++; return { termId: '7', token }; } },
    beforeStart: w => { breakFile(w); fs.rmSync(w.file); },
  });
  assert.equal(c.records.has('one'), true);
  assert.equal(c.pane.residentToken, TOKEN_ONE);
  assert.deepEqual(c.handedOver(), []);
  c.write(listed());
  mainReads(c);
  await c.settle();
  assert.equal(restored, 1);
  assert.deepEqual(c.calls.stops, []);
  assert.equal(c.records.has('one'), true);
});

test('回復待ちでファイルが無いときの --plain の起動は、ペインを手放さず、読めるファイルが戻ると掃除する', async t => {
  const c = connectedSidebar(t, null);
  mainReads(c);
  fs.rmSync(c.file);
  c.context.startResidents();
  await c.settle();
  assert.equal(c.pane.residentToken, TOKEN_ONE);
  c.write(onlyTwo());
  mainReads(c);
  await c.settle();
  assert.equal(c.pane.residentToken, null);
});

test('初めから定義ファイルが無い起動は、今までどおり調停して掃除する', async t => {
  const c = connectedSidebar(t, []);
  fs.rmSync(c.file);
  c.context.startResidents();
  await c.settle();
  assert.equal(c.pane.residentToken, null);
});

// A22: 回復の一覧に無い常駐は、確定するまで記録・起動票・要点・預かった文を残す。預かった文のファイルは実物を使う。
const PENDING_TEXT = '預かった文';
function handoffStub(files) {
  return {
    sweepOrphans: ids => files.sweepOrphans(ids), removeSummaries() {}, threshold: () => 80, measure: async () => null,
    pending: { list: id => files.listPending(id), add: (id, text) => files.addPending(id, text), remove() {}, setState() {} },
    humanInput: { mark: () => 0, changedSince: () => false },
  };
}
// 定義の保存先と同じ場所に、定義 one の預かった文を置く。
function pendingFiles(c) {
  const directory = path.dirname(c.file);
  fs.chmodSync(path.join(directory, 'resident-agents'), 0o700);
  return require('../utils/residentHandoffFiles').createHandoffFiles(directory);
}
const pendingCount = files => files.listPending('one').length;
// 本体がランタイムへ渡している、確定のあとの引き渡し。
const confirmedByMain = c => ids => vm.runInNewContext(main.match(/^ +handOffConfirmed: (.*),$/m)[1], c.context)(ids);
const gateOf = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };

// 稼働中の定義 one を回復の一覧から外し、手放しの順番が来る前で止める。
async function heldCandidate(t) {
  const gate = gateOf();
  let hold = false;
  let files;
  const c = await runningResident(t, {
    overrides: w => { files = pendingFiles(w); return { handoff: handoffStub(files), alive: async () => { if (hold) await gate.promise; return true; } }; },
  });
  assert.equal(files.addPending('one', PENDING_TEXT).ok, true);
  hold = true;
  const busy = c.runtime.tick();
  await tick();
  breakFile(c);
  c.write(onlyTwo());
  mainReads(c);
  await tick();
  const release = async () => { gate.open(); await busy; await c.settle(); };
  return { c, files, release };
}

// 保護の判定は、常駐のトークンのあるペインがあるときだけ定義を読む。one を手放したあとは、残っている別の常駐のペインで判定する。
const protectionReads = c => {
  if (!c.pane.residentToken) c.context.ptys.set('9', { residentToken: TOKEN, setResidentToken(value) { this.residentToken = value; } });
  c.context.isProtectedResidentPane(c.pane.residentToken ? '7' : '9');
};
const RETURNS = {
  ペインの保護の判定の読み取り: protectionReads,
  起動票の照合に使うIDの読み取り: c => c.context.currentResidentDefinitionIds(),
  サイドバーの読み取り: c => c.context.residentAgents.read(),
  アプリ内の保存: c => appOperations(c)('save', agent('two', '二番改')),
};
for (const [name, read] of Object.entries(RETURNS)) {
  test(`候補の定義が確定の前に戻ると、記録・預かった文を残して常駐のまま続ける（${name}）`, async t => {
    const { c, files, release } = await heldCandidate(t);
    c.write(listed());
    read(c);
    await tick();
    await release();
    assert.deepEqual(c.calls.stops, []);
    assert.equal(c.records.has('one'), true);
    assert.equal(pendingCount(files), 1);
    assert.equal(c.pane.residentToken, TOKEN_ONE);
    assert.equal(c.calls.launches.filter(id => id === 'one').length, 1);
    assert.deepEqual(c.handedOver(), []);
    assert.deepEqual(c.runtime.states().map(state => state.id).sort(), ['one', 'two']);
  });

  test(`候補の定義が確定の後に戻ると、記録・預かった文は片付いていて、新しい会話で起動する（${name}）`, async t => {
    const { c, files, release } = await heldCandidate(t);
    await release();
    assert.equal(c.records.has('one'), false);
    assert.equal(pendingCount(files), 0);
    assert.equal(c.sidebar.section.textContent.includes('一番'), false);
    c.write(listed());
    read(c); // 調停は呼ばない。定義の読み取りだけで起動する。
    await c.settle();
    assert.deepEqual(c.calls.stops, []);
    assert.equal(c.calls.launches.filter(id => id === 'one').length, 2);
    assert.equal(c.pane.residentToken, null);
    assert.equal(c.sidebar.section.textContent.includes('一番'), true);
  });
}

// A31: 回復で手放して片付けを終えた常駐が、あとから保存された定義に戻ったら、定義の読み取りだけで起動する。
const sidebarReads = c => c.context.residentAgents.read();
const launchedOne = c => c.calls.launches.filter(id => id === 'one').length;

test('片付けの完了後に定義が戻り、別の常駐が抜けていても、その AI は終了せず手放す', async t => {
  const { c, release } = await heldCandidate(t);
  await release();
  c.write([agent('one', '一番')]); // one が戻り、two が抜けた。
  sidebarReads(c);
  await c.settle();
  assert.deepEqual(c.calls.stops, []);
  assert.equal(launchedOne(c), 2);
  assert.equal(c.records.has('two'), false);
  assert.deepEqual(c.runtime.states().map(state => state.id), ['one']);
});

test('片付けの完了後にファイルが無い時間を挟んで定義が戻っても、読み取りだけで起動する', async t => {
  const { c, release } = await heldCandidate(t);
  await release();
  fs.rmSync(c.file);
  sidebarReads(c);
  await c.settle();
  c.write(listed());
  sidebarReads(c);
  await c.settle();
  assert.deepEqual(c.calls.stops, []);
  assert.equal(launchedOne(c), 2);
});

test('定義が戻って起動し、また手放して戻すことを繰り返しても、起動は戻すたびに1回だけ', async t => {
  const { c, release } = await heldCandidate(t);
  await release();
  const readRepeatedly = async () => {
    for (let i = 0; i < 3; i++) { sidebarReads(c); await c.settle(); }
  };
  for (const launches of [2, 3]) {
    c.write(listed());
    await readRepeatedly();
    assert.equal(launchedOne(c), launches);
    fs.writeFileSync(c.file, '{ broken');
    sidebarReads(c);
    c.write(onlyTwo());
    await readRepeatedly();
    assert.equal(launchedOne(c), launches);
    assert.deepEqual(c.runtime.states().map(state => state.id), ['two']);
  }
  assert.deepEqual(c.calls.stops, []);
});

test('候補の定義が戻ってから調停する前にまた抜けると、確定する', async t => {
  const { c, files, release } = await heldCandidate(t);
  c.write(listed());
  mainReads(c);
  c.write(onlyTwo());
  mainReads(c);
  await release();
  assert.deepEqual(c.calls.stops, []);
  assert.equal(c.records.has('one'), false);
  assert.equal(pendingCount(files), 0);
});

test('候補が戻る読み取りで回復待ちに戻り、同じ時に別の定義が抜けていても、その AI を終了しない', async t => {
  const { c, release } = await heldCandidate(t);
  c.write([agent('one', '一番')]); // one が戻り、two が抜けた。
  mainReads(c);
  await release();
  assert.deepEqual(c.calls.stops, []);
  assert.equal(c.records.has('one'), true);
});

test('候補をアプリ内で削除すると、AI を終了して片付ける', async t => {
  const { c, release } = await heldCandidate(t);
  const removing = appOperations(c)('remove', 'one');
  await release();
  await removing;
  assert.deepEqual(c.calls.stops, ['7']);
  assert.equal(c.records.has('one'), false);
});

// 起動時: 記録だけがある未登録の常駐 one が回復の一覧に無く、別の常駐の復元を待っている。
async function startupCandidate(t, { stopped = false, overrides = {} } = {}) {
  const gate = gateOf();
  const token = '33333333-3333-4333-8333-333333333333';
  const record = (id, termId) => ({ version: 1, id, engine: 'claude', stopped: false, status: 'running', termId, ownerToken: token, conversationId: '22222222-2222-4222-8222-222222222222', failures: 0, error: '', definitionHash: '' });
  const records = new Map([['one', { ...record('one', '7'), stopped }], ['two', record('two', '8')]]);
  const restored = [];
  const c = connectedSidebar(t, listed());
  const files = pendingFiles(c);
  const handoff = handoffStub(files);
  assert.equal(files.addPending('one', PENDING_TEXT).ok, true);
  const calls = { launches: [], stops: [] };
  const create = () => require('../utils/residentAgentRuntime').createResidentRuntime({
    files: { read: id => (records.has(id) ? { ...records.get(id) } : null), save: value => records.set(value.id, { ...value }), remove: id => records.delete(id), list: () => [...records.values()] },
    launch: async request => { calls.launches.push(request.agent.id); return { termId: '9', conversationId: record('x').conversationId }; },
    stop: async request => { calls.stops.push(request.termId); },
    restore: async value => { restored.push(value.id); if (value.id === 'two') await gate.promise; return { termId: value.id === 'one' ? '7' : '8', token }; },
    screen: async () => null, alive: async () => true, handoff,
    // 確定のあとの引き渡しは、本体の実物を渡す。
    handOffConfirmed: confirmedByMain(c),
    ...overrides,
  });
  c.context.residentRuntime = create();
  Object.assign(c.context, { process: { platform: 'darwin' } });
  const settle = async () => { for (let i = 0; i < 6; i++) await tick(); await c.sidebar.whenLoadsSettled(); };
  breakFile(c);
  c.write(onlyTwo());
  c.context.reconcileResidents({ cleanup: true, announce: true }); // 起動時の調停。
  await settle();
  assert.deepEqual(restored, ['two']); // two の復元を待っている。
  return { c, files, records, restored, calls, create, settle, release: async () => { gate.open(); await settle(); } };
}

test('起動時の未登録の候補は、ほかの常駐の復元を待つ間に戻ると、記録・預かった文を残して会話を引き継ぐ', async t => {
  const s = await startupCandidate(t);
  assert.equal(s.records.has('one'), true);
  assert.equal(pendingCount(s.files), 1);
  s.c.write(listed());
  appOperations(s.c)('save', agent('two', '二番'));
  await s.release();
  assert.deepEqual(s.restored, ['two', 'one']);
  assert.equal(s.records.get('one').conversationId, '22222222-2222-4222-8222-222222222222');
  assert.equal(pendingCount(s.files), 1);
  assert.equal(s.c.pane.residentToken, TOKEN_ONE);
  assert.deepEqual([s.calls.launches, s.calls.stops], [[], []]);
});

test('起動時の未登録の候補は、戻らなければ復元を終えたあとに記録と預かった文を片付ける', async t => {
  const s = await startupCandidate(t);
  await s.release();
  assert.equal(s.records.has('one'), false);
  assert.equal(pendingCount(s.files), 0);
  assert.equal(s.c.pane.residentToken, null);
  assert.deepEqual(s.calls.stops, []);
});

for (const [name, returns, expected] of [['定義がある', true, true], ['定義が無い', false, false]]) {
  test(`候補のままアプリを終了し、次の起動で${name}と、記録は${expected ? '引き継ぐ' : '片付ける'}`, async t => {
    const s = await startupCandidate(t);
    const closing = s.c.context.residentRuntime.close();
    await s.release();
    await closing;
    assert.equal(s.records.has('one'), true);
    assert.equal(pendingCount(s.files), 1);
    if (returns) s.c.write(listed());
    s.c.context.residentRuntime = s.create(); // 次の起動。
    s.c.context.reconcileResidents({ cleanup: true, announce: true });
    await s.settle();
    assert.equal(s.records.has('one'), expected);
    assert.equal(pendingCount(s.files), expected ? 1 : 0);
  });
}

test('利用者が停止を求めた候補は、停止を進め、記録と預かった文は確定まで残す', async t => {
  const gate = gateOf();
  let hold = false;
  let files;
  const c = await runningResident(t, {
    overrides: w => { files = pendingFiles(w); return { handoff: handoffStub(files), alive: async () => { if (hold) await gate.promise; return true; } }; },
  });
  assert.equal(files.addPending('one', PENDING_TEXT).ok, true);
  hold = true;
  const busy = c.runtime.tick();
  await tick();
  const stopping = c.runtime.stop('one');
  breakFile(c);
  c.write(onlyTwo());
  mainReads(c);
  await tick();
  c.write(listed()); // 確定の前に戻る。
  mainReads(c);
  gate.open();
  await Promise.all([busy, stopping]);
  await c.settle();
  assert.ok(c.calls.stops.includes('7'));
  assert.equal(c.records.get('one').stopped, true);
  assert.equal(pendingCount(files), 1);
});

// A23: アプリ内の操作が定義を書き込んだあと、調停の前にファイルが変わる。
const AFTER_WRITE = { 無くなる: c => fs.rmSync(c.file), 壊れる: c => fs.writeFileSync(c.file, '{ broken') };
const afterWrite = (c, method, change) => {
  const original = c.context.residentAgents[method];
  c.context.residentAgents[method] = (...args) => { const result = original(...args); change(c); return result; };
};
for (const [name, change] of Object.entries(AFTER_WRITE)) {
  test(`アプリ内の削除の書き込み直後にファイルが${name}と、削除した定義の AI は終了する`, async t => {
    const c = await runningResident(t);
    afterWrite(c, 'remove', change);
    const result = await appOperations(c)('remove', 'one');
    await c.settle();
    assert.equal(JSON.stringify(result), JSON.stringify({ ok: true }));
    assert.deepEqual(c.calls.stops, ['7']);
  });

  test(`アプリ内の保存の書き込み直後にファイルが${name}と、書き込んだ一覧で調停し、ほかの AI を終了しない`, async t => {
    const c = await runningResident(t);
    afterWrite(c, 'save', change);
    const result = appOperations(c)('save', agent('three', '三番'));
    await c.settle();
    assert.equal(result.ok, true);
    assert.equal('agents' in result, false);
    assert.deepEqual(c.calls.stops, []);
    assert.ok(c.calls.launches.includes('three'));
  });

  test(`テンプレート登録の書き込み直後にファイルが${name}と、書き込んだ一覧で調停し、ほかの AI を終了しない`, async t => {
    const c = await runningResident(t);
    afterWrite(c, 'addMany', change);
    const result = appOperations(c)('register-templates', ['marketing']);
    await c.settle();
    assert.equal(result.ok, true);
    assert.deepEqual(c.calls.stops, []);
    assert.equal(c.runtime.states().length, 3);
  });
}

// A24
test('定義を読めなかったあとにファイルが無い間も、起動票で常駐ペインと判定する', async t => {
  const c = connectedSidebar(t, null);
  mainReads(c);
  fs.rmSync(c.file);
  assert.equal(c.context.isProtectedResidentPane('7'), true);
  c.write(onlyTwo());
  assert.equal(c.context.isProtectedResidentPane('7'), true); // 読める一覧を調停が受け付けるまでは、起動票で判定する。
  await tick(); await tick();
  assert.equal(c.context.isProtectedResidentPane('7'), false);
});

test('読めなかったことが無く、定義ファイルが無いときは、定義 0 件として判定する', async t => {
  const c = connectedSidebar(t, []);
  fs.rmSync(c.file);
  assert.equal(c.context.isProtectedResidentPane('7'), false);
});

// A22 / A25: 確定は、最後に受け付けた一覧の調停が終わり、そのあと何も検知していないときだけ。
const CONVERSATION = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const listedThree = () => [...listed(), agent('three', '三番')];
const withoutOne = () => [agent('two', '二番'), agent('three', '三番')];

// 起動の調停（先行。定義 one・two）が two の復元を待つ間に、回復の調停（後続。one が抜けて three が増えた一覧）が届く。
// 後続は three の復元を待つ。回復の調停の予約は scheduled に控え、テストが実行するまで動かさない。
async function twoReconciles(t, { stopped = false } = {}) {
  const gates = { two: gateOf(), three: gateOf() };
  const record = (id, termId) => ({ version: 1, id, engine: 'claude', stopped: id === 'one' && stopped, status: 'running', termId, ownerToken: OWNER, conversationId: CONVERSATION, failures: 0, error: '', definitionHash: '' });
  const records = new Map([['one', record('one', '7')], ['two', record('two', '8')]]);
  const c = connectedSidebar(t, listed());
  const scheduled = [];
  c.context.setImmediate = callback => scheduled.push(callback);
  const files = pendingFiles(c);
  assert.equal(files.addPending('one', PENDING_TEXT).ok, true);
  const calls = { launches: [], stops: [] };
  const runtime = require('../utils/residentAgentRuntime').createResidentRuntime({
    files: { read: id => (records.has(id) ? { ...records.get(id) } : null), save: value => records.set(value.id, { ...value }), remove: id => records.delete(id), list: () => [...records.values()] },
    launch: async request => { calls.launches.push(request.agent.id); return { termId: '9', conversationId: CONVERSATION }; },
    stop: async request => { calls.stops.push(request.termId); },
    restore: async value => { await gates[value.id]?.promise; return value.id === 'three' ? null : { termId: value.termId, token: OWNER }; },
    screen: async () => null, alive: async () => true, handoff: handoffStub(files),
    handOffConfirmed: ids => c.context.releaseUnownedResidentPanes(ids),
  });
  c.context.residentRuntime = runtime;
  Object.assign(c.context, { process: { platform: 'darwin' } });
  const settle = async () => { for (let i = 0; i < 6; i++) { await tick(); await runtime.tick(); } await c.sidebar.whenLoadsSettled(); };
  c.context.reconcileResidents({ cleanup: true, announce: true });
  await tick(); await tick();
  breakFile(c);
  c.write(withoutOne());
  c.context.reconcileResidents({ state: c.context.residentAgents.read() });
  const open = async id => { gates[id].open(); for (let i = 0; i < 6; i++) await tick(); };
  const runScheduled = async () => { while (scheduled.length) scheduled.shift()(); await settle(); };
  return { c, files, records, calls, runtime, open, settle, runScheduled };
}
const assertKept = (s, stopped) => {
  assert.equal(s.records.get('one')?.conversationId, CONVERSATION);
  assert.equal(s.records.get('one').stopped, stopped);
  assert.equal(pendingCount(s.files), 1);
  assert.equal(s.calls.launches.includes('one'), false);
  // 利用者が停止を求めた常駐だけ、終了の指示を 1 回出す。
  assert.deepEqual(s.calls.stops, stopped ? ['7'] : []);
  assert.equal(s.runtime.states().find(state => state.id === 'one')?.id, 'one');
};
const assertDiscarded = (s, stopped) => {
  assert.equal(s.records.has('one'), false);
  assert.equal(pendingCount(s.files), 0);
  assert.deepEqual(s.calls.stops, stopped ? ['7'] : []);
  assert.equal(s.calls.launches.includes('one'), false);
  if (!stopped) assert.equal(s.c.pane.residentToken, null);
};

// 調停 2 つと読み取り 1 つの割り込みの順序。読み取りが入る時点 × その前の乱れ × 定義が戻るか × 停止の要求。
const DISTURBANCES = {
  乱れなし: () => {},
  壊れて直る: s => { breakFile(s.c); s.c.write(withoutOne()); mainReads(s.c); },
  無くなって戻る: s => { fs.rmSync(s.c.file); mainReads(s.c); s.c.write(withoutOne()); mainReads(s.c); },
};
for (const position of ['先行の調停の復元待ち', '後続の調停の復元待ち']) {
  for (const [name, disturb] of Object.entries(DISTURBANCES)) {
    for (const returns of [true, false]) {
      for (const stopped of [false, true]) {
        test(`割り込みの表: ${position}・${name}・定義が${returns ? '戻る' : '戻らない'}・停止の要求${stopped ? 'あり' : 'なし'} → ${returns ? '残る' : '片付く'}`, async t => {
          const s = await twoReconciles(t, { stopped });
          if (position === '後続の調停の復元待ち') await s.open('two');
          disturb(s);
          if (returns) { s.c.write(listedThree()); mainReads(s.c); }
          if (position === '先行の調停の復元待ち') await s.open('two');
          await s.open('three');
          await s.runtime.tick();
          // 予約した回復の調停が一覧を受け付ける前は、乱れか戻りを検知していれば確定しない。
          if (returns || name !== '乱れなし') assert.equal(pendingCount(s.files), 1);
          await s.runScheduled();
          if (returns) assertKept(s, stopped); else assertDiscarded(s, stopped);
        });
      }
    }
  }
}

test('先行の調停の末尾は、後続の回復の調停が足した候補を確定しない', async t => {
  const s = await twoReconciles(t);
  await s.open('two');
  assert.equal(s.records.has('one'), true);
  assert.equal(pendingCount(s.files), 1);
  await s.open('three');
  await s.settle();
  assertDiscarded(s, false);
});

test('利用者が停止を求めた候補の終了を待つ間に定義が戻ると、停止の状態と預かった文を残し、起動し直さない', async t => {
  const queue = gateOf();
  const stopGate = gateOf();
  let hold = false;
  let files;
  const requests = [];
  const c = await runningResident(t, {
    overrides: w => { files = pendingFiles(w); return { handoff: handoffStub(files),
      alive: async () => { if (hold) await queue.promise; return true; },
      stop: async request => { requests.push(request); await stopGate.promise; } }; },
  });
  assert.equal(files.addPending('one', PENDING_TEXT).ok, true);
  hold = true;
  const busy = c.runtime.tick();
  await tick();
  const stopping = c.runtime.stop('one');
  breakFile(c);
  c.write(onlyTwo());
  mainReads(c);
  await tick();
  hold = false;
  queue.open();
  await tick(); await tick(); await tick();
  assert.equal(requests.length, 1); // 手放しの候補の停止の結果を待っている。
  assert.equal(requests[0].keepLaunch, true);
  c.write(listed());
  mainReads(c);
  await tick(); await tick();
  stopGate.open();
  await Promise.all([busy, stopping]);
  await c.settle();
  assert.equal(requests.length, 1);
  assert.equal(c.records.get('one').stopped, true);
  assert.equal(c.records.get('one').termId, null);
  assert.equal(c.records.get('one').conversationId, CONVERSATION);
  assert.equal(pendingCount(files), 1);
  assert.deepEqual(c.calls.launches.filter(id => id === 'one'), ['one']);
  assert.equal(c.runtime.states().find(state => state.id === 'one').status, 'stopped');
});

// A25: 記録の削除に失敗した候補。
async function unremovableCandidate(t, { stopped = false } = {}) {
  const store = new Map();
  const failing = { remove: true };
  const launches = [];
  const c = await runningResident(t, { overrides: {
    files: { read: id => (store.has(id) ? { ...store.get(id) } : null), save: record => store.set(record.id, { ...record }),
      remove: id => { if (failing.remove) throw new Error('permission denied'); store.delete(id); }, list: () => [...store.values()] },
    launch: async request => { launches.push([request.agent.id, request.conversationId]); const termId = request.agent.id === 'one' ? (launches.filter(([id]) => id === 'one').length > 1 ? '9' : '7') : '8'; request.onPane?.(termId); return { termId, conversationId: request.conversationId || CONVERSATION }; },
  } });
  if (stopped) { await c.runtime.stop('one'); await c.settle(); }
  breakFile(c);
  c.write(onlyTwo());
  mainReads(c);
  await c.settle();
  return { c, store, failing, launches };
}

test('登録済みの候補の記録を削除できないうちは片付けを終えず、直ってから残りをやり直す', async t => {
  const s = await unremovableCandidate(t);
  assert.equal(s.store.has('one'), true);
  assert.equal(s.store.get('one').conversationId, null); // 残った記録は、次の起動の復元元にしない。
  assert.equal(s.c.pane.residentToken, null);
  assert.deepEqual(s.c.handedOver(), ['7']);
  s.failing.remove = false;
  await s.c.settle();
  assert.equal(s.store.has('one'), false);
  assert.deepEqual(s.c.handedOver(), ['7']);
  assert.deepEqual(s.c.calls.stops, []);
});

// A24: 未確定の候補も、起動票で常駐ペインと判定する。
test('起動時の未登録の候補は、確定するまで保護の判定に含めて手放さず、確定のあとは通常のペインにする', async t => {
  const s = await startupCandidate(t);
  assert.equal(s.c.context.isProtectedResidentPane('7'), true);
  assert.ok(s.c.context.currentResidentDefinitionIds().includes('one'));
  s.c.context.releaseUnownedResidentPanes(['two']);
  assert.equal(s.c.pane.residentToken, TOKEN_ONE);
  await s.release();
  assert.equal(s.c.context.isProtectedResidentPane('7'), false);
  assert.equal(s.c.pane.residentToken, null);
});

test('登録済みの候補は、確定するまで保護の判定に含め、確定のあとは含めない', async t => {
  const { c, release } = await heldCandidate(t);
  assert.equal(c.context.isProtectedResidentPane('7'), true);
  await release();
  assert.equal(c.context.isProtectedResidentPane('7'), false);
});

test('手放しの確定のあとに、残ったペインを手放す処理を本体が渡している', () => {
  assert.match(block(main, 'function startResidents') + main, /handOffConfirmed: ids => releaseUnownedResidentPanes\(ids\),/);
});

test('画面のメインフレーム以外からのペインを閉じる要求は受け付けない', () => {
  const w = refusedWiring();
  w.guard.protected = false;
  w.kill({ main: false });
  assert.deepEqual(w.killed, []);
  w.kill();
  assert.deepEqual(w.killed, ['7']);
});

// A25: 実際のファイルと削除の順で、定義 one の片付けの 1 か所だけを失敗させる。
// record は印の付いた記録の削除と、空の記録への置き換え。mark は印の保存。
const CLEANUP_TARGETS = {
  pending: name => name.endsWith('.pending'), ticket: name => name.endsWith('.launch'),
  instructions: name => name.endsWith('.md'), summary: name => name.endsWith('.handoff'), record: name => name.endsWith('.json'),
};
function failCleanupOf(t, kind) {
  const { rmSync, renameSync, readdirSync } = fs;
  const failing = { on: true };
  const ofOne = file => path.basename(String(file)).startsWith(agentKey('one'));
  const marking = temporary => fs.readFileSync(temporary, 'utf8').includes('"discarding":true');
  fs.readdirSync = (folder, options) => {
    if (failing.on && kind === 'scan' && path.basename(String(folder)) === 'resident-agents') throw new Error('permission denied');
    return readdirSync(folder, options);
  };
  fs.rmSync = (file, options) => {
    if (failing.on && ofOne(file) && CLEANUP_TARGETS[kind]?.(String(file))) throw new Error('permission denied');
    return rmSync(file, options);
  };
  fs.renameSync = (from, to) => {
    if (failing.removedMark && ofOne(to) && fs.readFileSync(from, 'utf8').includes('"removedInApp":true')) throw new Error('disk full');
    if (failing.on && ofOne(to) && String(to).endsWith('.json') && (kind === 'mark' ? marking(from) : kind === 'record' && !marking(from))) throw new Error('disk full');
    return renameSync(from, to);
  };
  t.after(() => { Object.assign(fs, { rmSync, renameSync, readdirSync }); });
  return failing;
}

async function cleanupWaiting(t, { registered, stopped, kind = 'pending', alive = async () => true }) {
  const c = connectedSidebar(t, listed());
  const directory = path.dirname(c.file);
  const pendingStore = pendingFiles(c);
  const files = require('../utils/residentAgentFiles').createResidentFiles(directory);
  const launches = [];
  const create = () => require('../utils/residentAgentRuntime').createResidentRuntime({
    files,
    launch: async request => { launches.push([request.agent.id, request.conversationId]); const termId = request.agent.id === 'one' ? '7' : '8'; request.onPane?.(termId); return { termId, conversationId: request.conversationId || CONVERSATION }; },
    stop: async () => {}, restore: async () => null, screen: async () => null, alive,
    handoff: handoffStub(pendingStore), handOffConfirmed: confirmedByMain(c),
  });
  let runtime = create();
  c.context.residentRuntime = runtime;
  Object.assign(c.context, { process: { platform: 'darwin' } });
  const settle = async () => { for (let i = 0; i < 4; i++) { await tick(); await runtime.tick(); } await c.sidebar.whenLoadsSettled(); };
  if (registered) {
    c.context.reconcileResidents({ cleanup: true, announce: true });
    await settle();
    if (stopped) { await runtime.stop('one'); await settle(); }
  } else {
    for (const id of ['one', 'two']) {
      files.save({ version: 1, id, engine: 'claude', stopped: id === 'one' && stopped, stopCount: 1, status: 'stopped', termId: null, conversationId: CONVERSATION, failures: 0, error: '', definitionHash: '' });
    }
  }
  assert.equal(pendingStore.addPending('one', PENDING_TEXT).ok, true);
  files.writeInstructions('one', 'ROLE');
  fs.writeFileSync(path.join(directory, 'resident-agents', `${agentKey('one')}-${OWNER}.handoff`), '要点', { mode: 0o600 });
  const failing = failCleanupOf(t, kind);
  breakFile(c);
  c.write(onlyTwo());
  if (registered) mainReads(c); else c.context.reconcileResidents({ cleanup: true, announce: true });
  await settle();
  const before = launches.filter(([id]) => id === 'one').length;
  const added = () => launches.filter(([id]) => id === 'one').slice(before);
  const state = () => runtime.states().find(item => item.id === 'one');
  const returnDefinition = async () => { c.write(listed()); c.context.residentAgents.read(); await settle(); };
  const restart = async ({ reconcile = true } = {}) => { await runtime.close(); runtime = create(); c.context.residentRuntime = runtime; if (!reconcile) return; c.context.reconcileResidents({ cleanup: true, announce: true }); await settle(); };
  return { c, files, pendingStore, failing, settle, added, state, returnDefinition, restart, runtime: () => runtime };
}

const assertWaiting = (s, stopped) => {
  assert.deepEqual(s.added(), []);
  assert.equal(s.state().status, stopped ? 'stopped' : 'starting');
  assert.equal(s.state().ownershipPending, true);
  assert.equal(s.state().termId, null);
  assert.equal(s.runtime().isStopped('one'), stopped);
  assert.equal(s.files.read('one').conversationId, null);
};
const assertRenewed = (s, stopped) => {
  assert.equal(pendingCount(s.pendingStore), 0);
  assert.deepEqual(s.added(), stopped ? [] : [['one', null]]);
  assert.equal(s.state().status === 'stopped', stopped);
  assert.equal(s.state().ownershipPending, false);
  assert.equal(s.files.read('one').stopped, stopped);
  assert.equal(s.files.read('one').discarding, undefined);
};

for (const registered of [true, false]) {
  for (const stopped of [false, true]) {
    const name = `${registered ? '登録済み' : '未登録'}・${stopped ? '停止済み' : '動作中'}`;
    test(`片付けの途中で定義が戻っても、削除が済むまで起動せず、停止の要求を引き継ぐ（${name}）`, async t => {
      const s = await cleanupWaiting(t, { registered, stopped });
      await s.returnDefinition();
      assertWaiting(s, stopped);
      s.failing.on = false;
      await s.settle();
      assertRenewed(s, stopped);
    });

    test(`片付けの途中でアプリを起動し直しても、古い預かった文を読み込まず、片付けを先に終える（${name}）`, async t => {
      const s = await cleanupWaiting(t, { registered, stopped });
      await s.returnDefinition();
      await s.restart();
      assertWaiting(s, stopped);
      s.failing.on = false;
      await s.settle();
      assertRenewed(s, stopped);
    });
  }
}

test('片付けを待つ間の保存・停止・再開・預かり・削除は、起動も片付けの取り消しもしない', async t => {
  const s = await cleanupWaiting(t, { registered: true, stopped: false });
  await s.returnDefinition();
  appOperations(s.c)('save', agent('one', '一番改'));
  await s.settle();
  assertWaiting(s, false);
  await assert.rejects(s.runtime().stop('one'), /not found/);
  await assert.rejects(s.runtime().resume('one'), /not found/);
  assert.equal(s.runtime().handoff.addPending('one', PENDING_TEXT).ok, false);
  await appOperations(s.c)('remove', 'one');
  await s.settle();
  assert.equal(s.state(), undefined);
  s.failing.on = false;
  await s.settle();
  assert.equal(pendingCount(s.pendingStore), 0);
  assert.equal(s.files.read('one'), null);
  assert.deepEqual(s.added(), []);
});

// A31: 片付けの完了後に戻った常駐は、停止していれば停止のまま登録し、動作中なら新しい会話で起動する。
const assertResumes = async s => {
  const revision = s.runtime().stopRevision('one');
  await s.runtime().resume('one');
  await s.settle();
  assert.deepEqual(s.added(), [['one', null]]);
  assert.equal(s.files.read('one').stopped, false);
  assert.equal(s.runtime().stopRevision('one'), revision);
};

for (const registered of [true, false]) {
  for (const stopped of [false, true]) {
    for (const restarted of [false, true]) {
      const name = `${registered ? '登録済み' : '未登録'}・${stopped ? '停止済み' : '動作中'}${restarted ? '・片付けの途中で起動し直す' : ''}`;
      test(`片付けの完了後に定義が戻ると、定義の読み取りだけで、停止していれば停止中として登録し、動作中なら1回だけ起動する（${name}）`, async t => {
        const s = await cleanupWaiting(t, { registered, stopped });
        if (restarted) await s.restart();
        const revision = s.runtime().stopRevision('one');
        s.failing.on = false;
        await s.settle();
        assert.equal(s.files.read('one'), null);
        assert.deepEqual(s.added(), []);
        assert.equal(s.runtime().stopRevision('one'), revision);
        assert.equal(s.runtime().isStopped('one'), stopped);
        await s.returnDefinition();
        await s.returnDefinition();
        assertRenewed(s, stopped);
        assert.equal(s.runtime().stopRevision('one'), revision);
        if (stopped) await assertResumes(s);
      });
    }
  }
}

// 停止済みの常駐の片付けを終えた状態。
async function cleanedStopped(t, options = {}) {
  const s = await cleanupWaiting(t, { registered: true, stopped: true, ...options });
  const revision = s.runtime().stopRevision('one');
  assert.ok(revision > 0);
  s.failing.on = false;
  await s.settle();
  return { ...s, revision };
}
const assertStillStopped = async s => {
  assertRenewed(s, true);
  assert.equal(s.runtime().stopRevision('one'), s.revision);
  s.c.states.splice(0, s.c.states.length, ...s.runtime().states().filter(state => state.id === 'one'));
  await s.c.sidebar.load();
  assert.equal(s.c.sidebar.section.textContent.includes('停止中'), true);
};

// 戻った定義を受け付けてから登録するまでの間（前の周期の確認が終わらない）に、定義がまた使えなくなる。
// 手放したあとは常駐のペインが無く、保護の判定は定義を読まないため、サイドバーの読み取りを使う。
const breakRead = s => { fs.writeFileSync(s.c.file, '{ broken'); s.c.context.residentAgents.read(); };
const INTERRUPTIONS = {
  また抜ける: [async s => { breakRead(s); s.c.write(onlyTwo()); s.c.context.residentAgents.read(); await tick(); }, false],
  読めなくなる: [async s => { breakRead(s); await tick(); }, true],
  読めないまま調停される: [async s => { breakRead(s); void s.runtime().reconcile({ agents: [], error: '読めません' }); await tick(); }, false],
};
for (const [name, [interrupt, registers]] of Object.entries(INTERRUPTIONS)) {
  test(`停止済みの常駐の定義を受け付けた直後に${name}と、戻ったあとも停止のまま登録する`, async t => {
    const gate = gateOf();
    let hold = false;
    const s = await cleanedStopped(t, { alive: async () => { if (hold) await gate.promise; return true; } });
    hold = true;
    const busy = s.runtime().tick();
    await tick();
    s.c.write(listed());
    s.c.context.residentAgents.read();
    await tick();
    assert.equal(s.state(), undefined); // 登録はまだ。
    await interrupt(s);
    assert.equal(s.runtime().stopRevision('one'), s.revision);
    hold = false;
    gate.open();
    await busy;
    await s.settle();
    assert.equal(!!s.state(), registers);
    assert.deepEqual(s.added(), []);
    await s.returnDefinition();
    await assertStillStopped(s);
    await assertResumes(s);
  });
}

test('停止済みの常駐の定義をアプリ内の保存で戻すと、停止のまま登録し、再開すると新しい会話で起動する', async t => {
  const s = await cleanedStopped(t);
  await appOperations(s.c)('save', agent('one', '一番'));
  await s.settle();
  await assertStillStopped(s);
  await assertResumes(s);
});

test('停止済みの常駐を停止のまま登録したあと、アプリを起動し直しても停止のまま', async t => {
  const s = await cleanedStopped(t);
  await s.returnDefinition();
  await s.restart();
  await assertStillStopped(s);
  await assertResumes(s);
});

test('停止済みの常駐の定義が戻って登録を待つ間にアプリ内で削除すると、停止の状態を捨てる', async t => {
  const gate = gateOf();
  let hold = false;
  const s = await cleanedStopped(t, { alive: async () => { if (hold) await gate.promise; return true; } });
  hold = true;
  const busy = s.runtime().tick();
  await tick();
  s.c.write(listed());
  s.c.context.residentAgents.read();
  await tick();
  const removing = appOperations(s.c)('remove', 'one');
  await tick();
  assert.equal(s.runtime().isStopped('one'), false);
  assert.equal(s.runtime().stopRevision('one'), 0);
  hold = false;
  gate.open();
  await Promise.all([busy, removing]);
  await s.settle();
  await appOperations(s.c)('save', agent('one', '一番'));
  await s.settle();
  assertRenewed(s, false);
});

// A32: アプリ内で削除した印は、片付け中の記録に残り、再起動のあとも効く。
const assertNotReturned = async s => {
  s.failing.on = false;
  await s.settle();
  assert.equal(s.files.read('one'), null);
  await s.returnDefinition();
  assert.deepEqual(s.added(), []);
  assert.equal(s.state(), undefined);
  assert.equal(s.runtime().isStopped('one'), false);
  assert.equal(s.runtime().stopRevision('one'), 0);
};

for (const stopped of [false, true]) {
  for (const restarted of [false, true]) {
    test(`片付けを待つ間にアプリ内で削除した定義は、片付けのあとに外で戻しても、読み取りだけでは起動しない（${stopped ? '停止済み' : '動作中'}${restarted ? '・片付けの途中で起動し直す' : ''}）`, async t => {
      const s = await cleanupWaiting(t, { registered: true, stopped });
      await s.returnDefinition();
      await appOperations(s.c)('remove', 'one');
      await s.settle();
      assert.equal(s.files.read('one').removedInApp, true);
      if (restarted) await s.restart();
      await assertNotReturned(s);
    });
  }
}

test('アプリ内で削除した印を保存できないときも削除は成功し、次の片付けで保存し直して、再起動のあとも効く', async t => {
  const s = await cleanupWaiting(t, { registered: true, stopped: true });
  await s.returnDefinition();
  s.failing.removedMark = true;
  await appOperations(s.c)('remove', 'one');
  await s.settle();
  assert.equal(s.files.read('one').removedInApp, undefined);
  assert.equal(s.state(), undefined);
  s.failing.removedMark = false;
  await s.settle();
  assert.equal(s.files.read('one').removedInApp, true);
  await s.restart();
  await assertNotReturned(s);
});

test('起動の直後、片付け中の記録を候補に戻す前にアプリ内で削除しても、印を残す', async t => {
  const s = await cleanupWaiting(t, { registered: true, stopped: true });
  await s.returnDefinition();
  await s.restart({ reconcile: false });
  void s.runtime().reconcile({ agents: listed(), error: '' });
  void s.runtime().reconcile({ agents: onlyTwo(), error: '' }, { removedId: 'one' });
  assert.equal(s.files.read('one').removedInApp, true);
  s.c.write(onlyTwo());
  await s.settle();
  await assertNotReturned(s);
});

for (const when of ['片付けの途中', '片付けの完了後']) {
  test(`アプリ内で削除した定義を${when}にアプリ内で保存し直すと、印は新しい記録に残らない`, async t => {
    const s = await cleanupWaiting(t, { registered: true, stopped: false });
    await s.returnDefinition();
    await appOperations(s.c)('remove', 'one');
    await s.settle();
    if (when === '片付けの完了後') { s.failing.on = false; await s.settle(); }
    await appOperations(s.c)('save', agent('one', '一番'));
    await s.settle();
    s.failing.on = false;
    await s.settle();
    assert.deepEqual(s.added(), [['one', null]]);
    assert.equal(s.files.read('one').removedInApp, undefined);
    assert.equal(s.files.read('one').discarding, undefined);
  });
}

// A26: 確定のあとの引き渡しは、定義を読み直さない。
for (const path_ of ['調停の末尾', '周期の処理']) {
  test(`復元を待つ間にファイルがまた壊れても、確定したペインを通常のペインにする（${path_}で確定）`, async t => {
    let failures = path_ === '周期の処理' ? 1 : 0;
    const s = await startupCandidate(t, { overrides: { deferUnlisted: () => { if (failures > 0) { failures--; throw new Error('disk full'); } } } });
    let reads = 0;
    const store = s.c.context.residentAgents;
    const read = store.read;
    store.read = () => { reads++; return read(); };
    fs.writeFileSync(s.c.file, '{ broken'); // まだ誰も読んでいない。
    await s.release();
    if (path_ === '周期の処理') {
      assert.equal(s.c.pane.residentToken, TOKEN_ONE);
      await s.c.context.residentRuntime.tick();
      await s.settle();
    }
    assert.equal(s.records.has('one'), false);
    assert.equal(s.c.pane.residentToken, null);
    assert.equal(reads, 0);
  });
}

test('片付けを待つ間に、定義が読めなくなる・もう一度抜けても、停止の要求を失わず、起動しない', async t => {
  const s = await cleanupWaiting(t, { registered: true, stopped: true });
  await s.returnDefinition();
  breakFile(s.c);
  s.c.context.residentAgents.read();
  s.failing.on = false;
  await s.settle();
  assert.equal(pendingCount(s.pendingStore), 1); // 読めない間は、片付けも進めない。
  s.failing.on = true;
  await s.returnDefinition();
  assertWaiting(s, true);
  s.c.write(onlyTwo());
  s.c.context.residentAgents.read();
  s.c.context.reconcileResidents({ cleanup: true, announce: true });
  await s.settle();
  await s.returnDefinition();
  assertWaiting(s, true);
  s.failing.on = false;
  await s.settle();
  assertRenewed(s, true);
});

// A25: 定義を戻す前にアプリを起動し直しても、印と停止の要求を失わない。
const AT_RESTART = { '定義だけが抜けている': () => {}, '定義ファイルが無い': c => fs.rmSync(c.file) };
for (const kind of Object.keys(CLEANUP_TARGETS)) {
  for (const [missing, remove] of Object.entries(AT_RESTART)) {
    for (const registered of [true, false]) {
      for (const stopped of [false, true]) {
        test(`片付けの途中で、定義を戻す前に再起動する（${kind} が消せない・${missing}・${registered ? '登録済み' : '未登録'}・${stopped ? '停止済み' : '動作中'}）`, async t => {
          const s = await cleanupWaiting(t, { registered, stopped, kind });
          remove(s.c);
          await s.restart();
          await s.restart(); // 何度起動し直しても同じ。
          assert.equal(s.files.read('one')?.discarding, true);
          assert.equal(s.files.read('one').stopped, stopped);
          assert.deepEqual(s.added(), []);
          await s.returnDefinition();
          assertWaiting(s, stopped);
          s.failing.on = false;
          await s.settle();
          assertRenewed(s, stopped);
        });
      }
    }
  }
}

for (const stopped of [false, true]) {
  for (const restarts of [false, true]) {
    test(`片付け中の印を保存できない間は確定せず、${restarts ? '再起動して' : 'そのまま'}定義を戻すと常駐のまま続ける（${stopped ? '停止済み' : '動作中'}）`, async t => {
      const s = await cleanupWaiting(t, { registered: true, stopped, kind: 'mark' });
      assert.equal(s.files.read('one').discarding, undefined);
      assert.equal(s.files.read('one').conversationId, CONVERSATION);
      assert.equal(pendingCount(s.pendingStore), 1);
      assert.equal(s.c.context.isProtectedResidentPane('7'), true);
      // 定義を戻してから起動し直す（定義が無いままの起動は、今までどおり孤立した記録として片付ける）。
      if (restarts) { await s.runtime().close(); s.c.write(listed()); await s.restart(); }
      else await s.returnDefinition();
      s.failing.on = false;
      await s.settle();
      assert.equal(s.files.read('one').stopped, stopped);
      assert.equal(s.files.read('one').conversationId, CONVERSATION);
      assert.equal(pendingCount(s.pendingStore), 1);
      assert.equal(s.state().status === 'stopped', stopped);
    });
  }
}

// A25: 印の付いた記録を消したあとに、失敗しうる片付けを残さない（残すと、終了して定義を戻したときに停止の要求を復元できない）。
for (const after of ['付属ファイルの削除', 'ディレクトリの走査']) {
  for (const stopped of [false, true]) {
    test(`片付けの記録の削除は最後の 1 回で、そのあとの${after}の失敗に左右されない（${stopped ? '停止済み' : '動作中'}）`, async t => {
      const s = await cleanupWaiting(t, { registered: true, stopped });
      const record = path.join(path.dirname(s.c.file), 'resident-agents', `${agentKey('one')}.json`);
      const { rmSync, readdirSync } = fs;
      t.after(() => { Object.assign(fs, { rmSync, readdirSync }); });
      const gone = () => !fs.existsSync(record);
      if (after === '付属ファイルの削除') fs.rmSync = (file, options) => { if (gone() && String(file).endsWith('.pending')) throw new Error('permission denied'); return rmSync(file, options); };
      else fs.readdirSync = (folder, options) => { if (gone() && path.basename(String(folder)) === 'resident-agents') throw new Error('permission denied'); return readdirSync(folder, options); };
      s.failing.on = false;
      await s.settle();
      assert.equal(s.files.read('one'), null);
      await s.returnDefinition();
      assertRenewed(s, stopped); // 片付けは終わっていて、戻った定義は停止の状態だけを引き継いで登録する。
    });
  }
}

// 走査に失敗すると記録の一覧も取れないため、定義を戻してから起動し直す順で確かめる（未登録の常駐は一覧が取れないと候補にならないため、登録済みだけ）。
for (const registered of [true]) {
  for (const stopped of [false, true]) {
    test(`片付けの途中でディレクトリを走査できないまま、定義を戻して再起動しても、停止の要求を引き継ぐ（${registered ? '登録済み' : '未登録'}・${stopped ? '停止済み' : '動作中'}）`, async t => {
      const s = await cleanupWaiting(t, { registered, stopped, kind: 'scan' });
      await s.runtime().close();
      s.c.write(listed());
      await s.restart();
      assertWaiting(s, stopped);
      s.failing.on = false;
      await s.settle();
      assertRenewed(s, stopped);
    });
  }
}

// A28: 定義ファイルが無いまま起動して片付けを抱えたら、次に読めた一覧に候補の ID が無くても調停する。
const FIRST_LISTS = { '空': [], '別の定義だけ': onlyTwo(), '候補を含む': listed() };
for (const [name, list] of Object.entries(FIRST_LISTS)) {
  for (const stopped of [false, true]) {
    test(`定義ファイルが無い起動のあと最初に読む一覧が${name}でも、片付けを再開する（${stopped ? '停止済み' : '動作中'}）`, async t => {
      const s = await cleanupWaiting(t, { registered: true, stopped });
      fs.rmSync(s.c.file);
      await s.restart();
      s.failing.on = false;
      await s.settle();
      assert.equal(s.files.read('one').discarding, true); // ファイルが無い間は、片付けを進めない。
      s.c.write(list);
      s.c.context.residentAgents.read();
      await s.settle();
      assert.equal(pendingCount(s.pendingStore), 0);
      assert.equal(s.files.read('one')?.discarding, undefined);
      assert.deepEqual(s.runtime().states().map(item => item.id).sort(), list.map(item => item.id).sort());
      if (name === '候補を含む') assert.equal(s.files.read('one').stopped, stopped);
      else assert.equal(s.files.read('one'), null);
    });
  }
}

test('片付けを抱えていない定義ファイルの無い起動は、読めた一覧だけでは調停を求めない', async t => {
  const s = await cleanupWaiting(t, { registered: true, stopped: false });
  s.failing.on = false;
  await s.settle();
  fs.rmSync(s.c.file);
  await s.restart();
  assert.equal(s.runtime().observeDefinitions({ agents: onlyTwo(), error: '' }), false);
});

// A32: 削除のときに片付け中の記録を読めなくても、読めるようになった時点で削除の印を引き継ぐ。
const oneStateFile = s => path.join(path.dirname(s.c.file), 'resident-agents', `${agentKey('one')}.json`);
const unreadable = s => fs.chmodSync(oneStateFile(s), 0o644); // 権限が広い記録は、読み取りも一覧も拒む。
const readable = s => fs.chmodSync(oneStateFile(s), 0o600);
async function startedUnreadable(t, stopped) {
  const s = await cleanupWaiting(t, { registered: true, stopped });
  await s.runtime().close();
  unreadable(s);
  await s.restart();
  return s;
}

for (const stopped of [false, true]) {
  test(`起動時に読めない片付け中の記録がある定義を、外で戻してアプリ内で削除したら、読めたあとに外で戻しても起動しない（${stopped ? '停止済み' : '動作中'}）`, async t => {
    const s = await startedUnreadable(t, stopped);
    await s.returnDefinition();
    await appOperations(s.c)('remove', 'one');
    await s.settle();
    readable(s);
    await appOperations(s.c)('save', agent('two', '二番の改名'));
    await s.settle();
    await assertNotReturned(s);
  });

  test(`読めない記録の削除の控えがある ID をアプリ内で保存し直したら、通常どおり登録し、停止の状態を引き継ぐ（${stopped ? '停止済み' : '動作中'}）`, async t => {
    const s = await startedUnreadable(t, stopped);
    await s.returnDefinition();
    await appOperations(s.c)('remove', 'one');
    await s.settle();
    s.failing.on = false;
    readable(s);
    await appOperations(s.c)('save', agent('one', '一番'));
    await s.settle();
    assertRenewed(s, stopped);
    assert.equal(s.files.read('one').removedInApp, undefined);
  });

  test(`控えがある ID を保存し直したあと片付けの途中で外で抜けても、古い控えで停止の状態を捨てない（${stopped ? '停止済み' : '動作中'}）`, async t => {
    const s = await startedUnreadable(t, stopped);
    await s.returnDefinition();
    await appOperations(s.c)('remove', 'one');
    await s.settle();
    readable(s);
    await appOperations(s.c)('save', agent('one', '一番'));
    await s.settle();
    s.c.write(onlyTwo());
    s.c.context.reconcileResidents({ state: { agents: onlyTwo(), error: '' }, cleanup: true });
    await s.settle();
    s.failing.on = false;
    await s.settle();
    assert.equal(s.files.read('one'), null);
    await s.returnDefinition();
    assert.equal(s.state()?.id, 'one');
    assert.equal(s.runtime().isStopped('one'), stopped);
  });
}

// 削除を受け付けてから片付けが終わるまでの、記録の読み取り・一覧の取得・印の保存の失敗の総当たり。失敗はあとで直る。
for (const atStart of [false, true]) for (const read of [false, true]) for (const list of [false, true]) for (const save of [false, true]) {
  for (const order of [['read', 'list', 'save'], ['list', 'save', 'read'], ['save', 'read', 'list']]) {
    test(`削除の印の総当たり（起動時に未復元=${atStart} 読み取り=${read} 一覧=${list} 保存=${save} 直る順=${order.join('>')}）`, async t => {
      const s = await cleanupWaiting(t, { registered: true, stopped: false });
      const { read: realRead, list: realList } = s.files;
      const failing = { read: atStart, list: atStart };
      s.files.read = id => { if (failing.read && id === 'one') throw new Error('unsafe resident record'); return realRead.call(s.files, id); };
      s.files.list = () => { if (failing.list) throw new Error('permission denied'); return realList.call(s.files); };
      if (atStart) await s.restart();
      await s.returnDefinition();
      Object.assign(failing, { read, list });
      s.failing.removedMark = save;
      await appOperations(s.c)('remove', 'one');
      await s.settle();
      const repair = { read: () => { failing.read = false; }, list: () => { failing.list = false; }, save: () => { s.failing.removedMark = false; } };
      let revision = 0;
      for (const name of order) {
        repair[name]();
        await appOperations(s.c)('save', agent('two', `二番${++revision}`));
        await s.settle();
      }
      await assertNotReturned(s);
    });
  }
}

// A32: アプリ内の削除の意思は、削除を受け付けた時点の状態と、そのあとの出来事によらず途切れない。
async function intentWorld(t) {
  const c = connectedSidebar(t, listed());
  const directory = path.dirname(c.file);
  const pendingStore = pendingFiles(c);
  const files = require('../utils/residentAgentFiles').createResidentFiles(directory);
  const gates = { launch: null, stop: null };
  const failing = { stop: false };
  const launches = [];
  const stops = [];
  const create = () => require('../utils/residentAgentRuntime').createResidentRuntime({
    files,
    launch: async request => {
      if (request.agent.id === 'one') await gates.launch?.promise;
      launches.push(request.agent.id);
      const termId = request.agent.id === 'one' ? '7' : '8';
      request.onPane?.(termId);
      return { termId, conversationId: request.conversationId || CONVERSATION };
    },
    stop: async request => {
      stops.push(request.termId);
      await gates.stop?.promise;
      if (failing.stop) throw new Error('stop failed');
    },
    restore: async () => null, screen: async () => null, alive: async () => true,
    handoff: handoffStub(pendingStore), handOffConfirmed: confirmedByMain(c),
  });
  const w = { c, files, gates, failing, launches, stops, runtime: create() };
  c.context.residentRuntime = w.runtime;
  Object.assign(c.context, { process: { platform: 'darwin' } });
  // 起動・終了を待たせている間は、順番待ちの処理を待たない。
  w.pause = async () => { for (let i = 0; i < 20; i++) await tick(); };
  w.settle = async () => { for (let i = 0; i < 4; i++) { await tick(); await w.runtime.tick(); } await c.sidebar.whenLoadsSettled(); };
  w.boot = () => c.context.reconcileResidents({ cleanup: true, announce: true });
  w.newRuntime = () => { w.runtime = create(); c.context.residentRuntime = w.runtime; };
  w.ones = () => launches.filter(id => id === 'one').length;
  w.boot();
  await w.settle();
  return w;
}
const ignore = promise => { promise.catch(() => {}); };
// 常駐の印のあるペインが無いと保護の判定は定義を読まないため、サイドバーの読み取りも起こす。
const readDefinitions = c => { mainReads(c); c.context.residentAgents.read(); };
// 削除を受け付ける時点の状態。
const AT_DELETE = {
  動作中: async () => {},
  停止中: async w => { await w.runtime.stop('one'); await w.settle(); },
  停止の失敗中: async w => { w.failing.stop = true; await w.runtime.stop('one').catch(() => {}); await w.settle(); },
  停止の途中: async w => { w.gates.stop = gateOf(); ignore(w.runtime.stop('one')); await w.pause(); },
  起動の途中: async w => {
    await w.runtime.stop('one'); await w.settle();
    w.gates.launch = gateOf(); ignore(w.runtime.resume('one')); await w.pause();
  },
  引き継ぎの途中: async w => {
    await w.runtime.close();
    w.files.save({ ...w.files.read('one'), handoff: { phase: 'summarizing', requestId: OWNER, previousConversationId: CONVERSATION, startedAt: Date.now() } });
    w.newRuntime(); w.boot(); await w.settle();
  },
  起動直後の未復元: async w => { await w.runtime.close(); w.newRuntime(); w.boot(); },
};
// 削除を受け付けたあと、終了を待つ間に起きること。
const AFTER_DELETE = {
  定義が壊れて直る: async w => { breakFile(w.c); await w.pause(); w.c.write(onlyTwo()); readDefinitions(w.c); },
  壊れてファイルが無くなって戻る: async w => {
    breakFile(w.c); await w.pause(); fs.rmSync(w.c.file); readDefinitions(w.c); await w.pause(); w.c.write(onlyTwo()); readDefinitions(w.c);
  },
  別の定義の保存: async w => { ignore(Promise.resolve(appOperations(w.c)('save', agent('two', '二番改')))); },
  アプリの再起動: async w => { w.newRuntime(); w.boot(); },
  壊れたまま再起動して直る: async w => {
    breakFile(w.c); w.newRuntime(); w.boot(); await w.pause(); w.c.write(onlyTwo()); readDefinitions(w.c);
  },
};
async function deletedInApp(t, atDelete, afterDelete, stopFails) {
  const w = await intentWorld(t);
  await AT_DELETE[atDelete](w);
  w.gates.stop ||= gateOf();
  await appOperations(w.c)('remove', 'one');
  await w.pause();
  await AFTER_DELETE[afterDelete](w);
  await w.pause();
  w.failing.stop = stopFails;
  w.gates.stop.open();
  w.gates.launch?.open();
  await w.settle();
  w.failing.stop = false;
  await w.settle();
  return w;
}
const intentNames = new Set();
for (const atDelete of Object.keys(AT_DELETE)) {
  for (const afterDelete of Object.keys(AFTER_DELETE)) {
    for (const stopFails of [false, true]) {
      const name = `削除時=${atDelete} その後=${afterDelete} 終了の失敗=${stopFails}`;
      intentNames.add(name);
      test(`アプリ内の削除の意思（${name}）: 外で戻しても読み取りだけでは起動せず、アプリ内の保存では起動する`, async t => {
        const w = await deletedInApp(t, atDelete, afterDelete, stopFails);
        const before = w.ones();
        w.c.write(listed());
        w.c.context.residentAgents.read();
        await w.settle();
        assert.equal(w.ones(), before, '読み取りだけでは起動しない');
        assert.equal(w.runtime.states().find(item => item.id === 'one'), undefined);
        assert.equal(w.runtime.isStopped('one'), false);
        await appOperations(w.c)('save', agent('one', '一番'));
        await w.settle();
        assert.equal(w.ones(), before + 1, 'アプリ内の保存では起動する');
        assert.equal(w.runtime.isStopped('one'), false);
        assert.equal(w.files.read('one').removedInApp, undefined);
      });
    }
  }
}

// 削除の印を捨てたあとは、停止の状態を今までどおり控える。
for (const stopped of [false, true]) {
  test(`片付けを待つ間にアプリ内で削除して保存し直し、外で抜けて片付けても、停止の状態を失わない（${stopped ? '停止済み' : '動作中'}）`, async t => {
    const s = await cleanupWaiting(t, { registered: true, stopped });
    await s.returnDefinition();
    await appOperations(s.c)('remove', 'one');
    await s.settle();
    await appOperations(s.c)('save', agent('one', '一番'));
    await s.settle();
    assert.equal(s.files.read('one').removedInApp, undefined);
    s.c.write(onlyTwo());
    s.c.context.reconcileResidents({ state: { agents: onlyTwo(), error: '' }, cleanup: true });
    await s.settle();
    s.failing.on = false;
    await s.settle();
    await s.returnDefinition();
    assert.equal(s.state()?.id, 'one');
    assert.equal(s.runtime().isStopped('one'), stopped);
  });
}

for (const [name, comeBack] of Object.entries({
  アプリ内の保存: async w => { await appOperations(w.c)('save', agent('one', '一番')); },
  外で足して調停: async w => {
    w.c.write(listed());
    w.c.context.reconcileResidents({ state: { agents: listed(), error: '' } });
  },
})) {
  test(`AI の終了を待つ間に削除した定義が${name}で戻ったら、削除の印を捨て、そのあと抜けても停止の状態を控える`, async t => {
    const w = await intentWorld(t);
    w.gates.stop = gateOf();
    await appOperations(w.c)('remove', 'one');
    await w.pause();
    assert.equal(w.files.read('one').removedInApp, true);
    await comeBack(w);
    await w.pause();
    w.gates.stop.open();
    await w.settle();
    await w.runtime.stop('one');
    await w.settle();
    assert.equal(w.files.read('one').removedInApp, undefined);
    breakFile(w.c);
    await w.pause();
    w.c.write(onlyTwo());
    readDefinitions(w.c);
    await w.settle();
    w.c.write(listed());
    w.c.context.residentAgents.read();
    await w.settle();
    assert.equal(w.runtime.states().find(item => item.id === 'one')?.stopped, true);
  });
}

// 削除時=片付け中。出来事は上の総当たりと同じ。
for (const [name, happen] of Object.entries({
  定義が壊れて直る: async s => { breakFile(s.c); await s.settle(); s.c.write(onlyTwo()); readDefinitions(s.c); },
  壊れてファイルが無くなって戻る: async s => {
    breakFile(s.c); await s.settle(); fs.rmSync(s.c.file); readDefinitions(s.c); await s.settle(); s.c.write(onlyTwo()); readDefinitions(s.c);
  },
  別の定義の保存: async s => { await appOperations(s.c)('save', agent('two', '二番改')); },
  アプリの再起動: async s => { await s.restart(); },
  壊れたまま再起動して直る: async s => {
    breakFile(s.c); await s.restart(); s.c.write(onlyTwo()); readDefinitions(s.c);
  },
})) {
  for (const stopped of [false, true]) {
    test(`アプリ内の削除の意思（削除時=片付け中 その後=${name} ${stopped ? '停止済み' : '動作中'}）: 外で戻しても読み取りだけでは起動せず、アプリ内の保存では起動する`, async t => {
      const s = await cleanupWaiting(t, { registered: true, stopped });
      await s.returnDefinition();
      await appOperations(s.c)('remove', 'one');
      await s.settle();
      await happen(s);
      await s.settle();
      await assertNotReturned(s);
      await appOperations(s.c)('save', agent('one', '一番'));
      await s.settle();
      assert.equal(s.state()?.id, 'one');
      assert.equal(s.runtime().isStopped('one'), false);
      assert.equal(s.files.read('one').removedInApp, undefined);
    });
  }
}

// A33: アプリ内で保存し直した意思は、解除する相手が無い・印を書き込めないときも失わない。
const recordOfOne = file => path.basename(String(file)) === `${agentKey('one')}.json`;
// 定義ファイルの外で定義 one を抜いて回復の調停を通し、片付けを終えてから戻す。
const dropAndReturn = async s => {
  breakRead(s);
  await tick();
  s.c.write(onlyTwo());
  s.c.context.residentAgents.read();
  await s.settle();
  s.failing.on = false;
  await s.settle();
  await s.returnDefinition();
};
// 停止済みの常駐を片付け待ちの間にアプリ内で削除し、同じ定義を外から戻した状態。
async function removedAndRestored(t, { stopped = true } = {}) {
  const s = await cleanupWaiting(t, { registered: true, stopped });
  const revision = s.runtime().stopRevision('one');
  await s.returnDefinition();
  await appOperations(s.c)('remove', 'one');
  await s.settle();
  assert.equal(s.files.read('one').removedInApp, true);
  s.c.write(listed());
  s.c.context.residentAgents.read();
  await s.settle();
  return { ...s, revision };
}
const appSaveOne = async s => { await appOperations(s.c)('save', agent('one', '一番')); await s.settle(); };
function unreadableRecord(t) {
  const { openSync } = fs;
  const fault = { on: true };
  fs.openSync = (file, ...rest) => {
    if (fault.on && recordOfOne(file)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return openSync(file, ...rest);
  };
  t.after(() => { fs.openSync = openSync; });
  return fault;
}
function unwritableMark(t) {
  const { renameSync } = fs;
  const fault = { on: true };
  fs.renameSync = (from, to) => {
    if (fault.on && recordOfOne(to) && !fs.readFileSync(from, 'utf8').includes('"removedInApp":true') && fs.readFileSync(to, 'utf8').includes('"removedInApp":true')) throw new Error('disk full');
    return renameSync(from, to);
  };
  t.after(() => { fs.renameSync = renameSync; });
  return fault;
}

test('起動時に記録を読めず解除する相手が無いまま保存し直しても、読めた記録の古い削除の印で停止の状態を捨てない', async t => {
  const s = await removedAndRestored(t);
  s.c.write(onlyTwo());
  const fault = unreadableRecord(t);
  await s.restart();
  assert.equal(s.state(), undefined);
  fault.on = false;
  await appSaveOne(s);
  assert.equal(s.files.read('one').removedInApp, undefined);
  await dropAndReturn(s);
  assertRenewed(s, true);
  assert.equal(s.runtime().stopRevision('one'), s.revision);
});

test('削除の印の解除を書き込めなくても保存は成功し、直ったあとに保存し直して、再起動のあとも停止の状態を捨てない', async t => {
  const s = await removedAndRestored(t);
  const fault = unwritableMark(t);
  const saved = await appOperations(s.c)('save', agent('one', '一番'));
  await s.settle();
  assert.equal(saved.ok, true);
  assert.equal(s.files.read('one').removedInApp, true);
  fault.on = false;
  await s.settle(); // 片付けは止まったまま。
  assert.equal(s.files.read('one').removedInApp, undefined);
  s.c.write(onlyTwo());
  await s.restart();
  s.failing.on = false;
  await s.settle();
  await s.returnDefinition();
  assertRenewed(s, true);
  assert.equal(s.runtime().stopRevision('one'), s.revision);
});

test('保存の時点だけ記録を読めず、登録で古い削除の印の付いた記録を読んでも、印を残さない', async t => {
  const s = await cleanupWaiting(t, { registered: true, stopped: false });
  s.failing.on = false;
  await s.settle();
  await s.restart({ reconcile: false });
  s.files.save({ version: 1, id: 'one', engine: 'claude', stopped: true, stopCount: 1, status: 'stopped', termId: null, conversationId: CONVERSATION, failures: 0, error: '', definitionHash: '', removedInApp: true });
  s.c.write(listed());
  const fault = unreadableRecord(t);
  const done = s.runtime().reconcile({ agents: listed(), error: '' }, { retryId: 'one' });
  fault.on = false;
  await done;
  await s.settle();
  assert.equal(s.state().status, 'stopped');
  await s.runtime().resume('one'); // 次に記録を保存しても、古い印を書き戻さない。
  await s.settle();
  assert.equal(s.files.read('one').removedInApp, undefined);
});

// A33 の組み合わせの代表: 最後の操作が保存なら、書けるようになって起動し直したあとに定義が抜けて戻っても、停止の状態を保つ。
for (const stopped of [false, true]) {
  for (const restarted of [false, true]) {
    for (const [name, inject] of [['記録を読めない', unreadableRecord], ['印を保存できない', unwritableMark]]) {
      test(`削除→外で戻す→保存の保存の時点で${name}（${stopped ? '停止済み' : '動作中'}${restarted ? '・直ったあとに起動し直す' : ''}）`, async t => {
        const s = await removedAndRestored(t, { stopped });
        const fault = inject(t);
        await appSaveOne(s);
        fault.on = false;
        await s.settle();
        if (restarted) await s.restart();
        await dropAndReturn(s);
        assert.equal(s.state().status === 'stopped', stopped);
        assert.equal(s.files.read('one').stopped, stopped);
        assert.equal(s.files.read('one').removedInApp, undefined);
        assert.equal(s.runtime().stopRevision('one'), s.revision);
      });
    }
  }
}

// 削除 → 保存 → 削除は、最後の削除が効く。
for (const stopped of [false, true]) {
  test(`削除→保存→削除の最後の削除を保存できなくても、直ったあとに保存し直して、外で戻しただけでは起動しない（${stopped ? '停止済み' : '動作中'}）`, async t => {
    const s = await removedAndRestored(t, { stopped });
    await appSaveOne(s);
    s.failing.removedMark = true;
    await appOperations(s.c)('remove', 'one');
    await s.settle();
    s.failing.removedMark = false;
    await s.settle();
    await s.restart();
    await assertNotReturned(s);
  });
}

// A33: 起動時に記録を読めず仮の記録で登録した常駐は、手放すときに読み直した停止の状態を使う。
// 記録を読めないまま起動して登録したあと、定義が壊れて、その定義を抜いた一覧に直った状態。
async function droppedUnreadable(t, record, { recovers = true } = {}) {
  const s = await cleanupWaiting(t, { registered: true, stopped: false });
  s.failing.on = false;
  await s.settle();
  await s.restart({ reconcile: false });
  s.files.save({ version: 1, id: 'one', engine: 'claude', status: 'stopped', termId: null, conversationId: CONVERSATION, failures: 0, error: '', definitionHash: '', stopCount: 1, ...record });
  s.c.write(listed());
  const fault = unreadableRecord(t);
  s.c.context.reconcileResidents({ cleanup: true, announce: true });
  await s.settle();
  assert.equal(s.state().reason, 'record-corrupt');
  const before = s.added().length;
  if (recovers) fault.on = false;
  s.c.pane.setResidentToken(TOKEN_ONE);
  breakRead(s);
  await tick();
  s.c.write(onlyTwo());
  s.c.context.residentAgents.read();
  await s.settle();
  return { ...s, before };
}
for (const [kind, marks] of [['ふつうの記録', {}], ['削除の印の付いた片付け中の記録', { discarding: true, removedInApp: true }]]) {
  for (const stopped of [false, true]) {
    test(`起動時に読めなかった${kind}を手放したあとに定義を戻すと、${stopped ? '停止の状態と回数を保つ' : '1回だけ起動する'}`, async t => {
      const s = await droppedUnreadable(t, { ...marks, stopped });
      await s.returnDefinition();
      await s.returnDefinition();
      assert.equal(s.added().length - s.before, stopped ? 0 : 1);
      assert.equal(s.state().status === 'stopped', stopped);
      assert.equal(s.files.read('one').stopped, stopped);
      assert.equal(s.runtime().stopRevision('one'), 1);
    });
  }
}

test('記録が最後まで読めなくても手放しを終え、ペインを通常の並びに出す', async t => {
  const s = await droppedUnreadable(t, { stopped: true }, { recovers: false });
  assert.equal(s.state(), undefined);
  assert.equal(s.c.pane.residentToken, null);
});

// A35: 記録を読めず仮の記録で登録した場合も、外から戻って登録した意思を控え、読めるようになってから古い削除の印を外す。
for (const stopped of [false, true]) {
  for (const restartedBeforeRead of [false, true]) {
    test(`削除の印の付いた記録を読めないまま登録し、読めたあとに読み取りなしで定義が抜けても、停止の状態を保つ（${stopped ? '停止済み' : '動作中'}${restartedBeforeRead ? '・起動し直してから読める' : ''}）`, async t => {
      const s = await removedAndRestored(t, { stopped });
      const fault = unreadableRecord(t);
      await s.restart();
      assert.equal(s.state().reason, 'record-corrupt');
      if (restartedBeforeRead) await s.restart();
      fault.on = false;
      await s.settle();
      assert.equal(s.files.read('one').removedInApp, undefined);
      s.c.write(onlyTwo());
      await s.restart();
      s.failing.on = false;
      await s.settle();
      const before = s.added().length;
      await s.returnDefinition();
      assert.equal(s.added().length - before, stopped ? 0 : 1);
      assert.equal(s.files.read('one').stopped, stopped);
      assert.equal(s.runtime().stopRevision('one'), s.revision);
    });
  }
}

test('記録を読めないままの常駐は、周期の確認を重ねても、印を保存できない警告を1回だけ出す', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const s = await cleanupWaiting(t, { registered: true, stopped: false });
  s.failing.on = false;
  await s.settle();
  await s.restart({ reconcile: false });
  s.c.write(listed());
  const fault = unreadableRecord(t);
  const marks = () => warn.mock.calls.filter(call => call.arguments[0] === 'Resident deletion mark could not be saved:').length;
  s.c.context.reconcileResidents({ cleanup: true, announce: true });
  await s.settle();
  await s.settle();
  assert.equal(s.state().reason, 'record-corrupt');
  assert.equal(marks(), 1);
  fault.on = false;
});
