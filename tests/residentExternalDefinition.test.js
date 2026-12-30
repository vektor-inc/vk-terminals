'use strict';
// 定義ファイルを外で直した・戻したときと、画面の作り直し中のロック（issue #741）。main.js と renderer/app.js の実物を動かす。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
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
  vm.runInNewContext('var residentDefinitionsUnreadable = false;\n'
    + main.match(/^const residentAgents = .*createStore.*$/m)[0].replace('const ', 'var ') + '\n'
    + ['function recordResidentDefinitionsRead', 'function observeResidentDefinitions', 'function scheduleResidentRecovery',
      'function reconcileResidents', 'function releaseUnownedResidentPanes', 'function recordDeferredPane',
      'function isProtectedResidentPane', 'function currentResidentDefinitionIds'].map(marker => block(main, marker)).join(''), context);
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
  Object.assign(context, { ipcMain: { on: (name, callback) => { handlers[name] = callback; } }, ptys: new Map(), cachedStates: {}, residentPaneWatchStates: {},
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
    isProtectedResidentPane: id => id === '7' || id === '9',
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
  vm.runInNewContext(['function adoptResidentPanes', 'function adoptResidentPane(', 'function removeFromPaneLayout'].map(marker => block(renderer, marker)).join(''), context);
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
function refusedWiring({ owns = [], states = [], provisional = [], handingOver = [] } = {}) {
  const handlers = {}; const sent = []; const killed = []; const handover = new Set(handingOver);
  const context = {
    os, console: { warn() {} }, ptys: new Map([['7', {}]]), lastPaneLayout: { panes: [{ paneId: 'pane-b', termId: '7', cwd: '/tmp', apiTitle: '作業' }] },
    acceptedWaitingByTermId: new Map([['7', { lock: { close: true } }]]), isProtectedResidentPane: () => true, killPane: id => killed.push(id),
    provisionalResidentPanes: { has: id => provisional.includes(id) }, residentPaneHandover: { has: id => handover.has(id) },
    residentAdapter: { owns: id => owns.includes(id) }, residentRuntime: { states: () => states },
    win: { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } },
    ipcMain: { on: (name, callback) => { handlers[name] = callback; } },
  };
  vm.runInNewContext(block(main, 'const refusedPaneCloses', ';').replace('const ', 'var ') + block(main, "ipcMain.on('terminal:kill'", '\n});')
    + block(main, 'function rememberRefusedPaneClose') + block(main, 'function restoreRefusedPanes'), context);
  return { context, sent, killed, kill: () => handlers['terminal:kill']({}, '7') };
}

for (const [name, options, resident] of [
  ['引き継ぎの反映前に閉じたペインは、常駐として', { owns: ['7'], states: [{ id: 'one', termId: '7' }] }, true],
  ['カードから開けない保護中のペイン（重複・復元の失敗）は、通常のペインとして', { owns: ['7'], states: [{ id: 'one', termId: null }] }, false],
]) {
  test(`${name}画面に戻るまで画面へ知らせ、終了しない`, () => {
    const w = refusedWiring(options);
    w.kill();
    assert.deepEqual(w.killed, []);
    assert.equal(w.sent.length, 1);
    const [channel, [pane]] = w.sent[0];
    assert.equal(channel, 'resident-agents:close-refused');
    assert.equal(JSON.stringify([pane.id, pane.cwd, pane.apiTitle, pane.resident, pane.lock]), JSON.stringify(['7', '/tmp', '作業', resident, { close: true }]));
    w.context.restoreRefusedPanes({}); // 戻せていない定期報告
    assert.equal(w.sent.length, 2);
    w.context.restoreRefusedPanes({ 'pane-9': { termId: '7' } }); // 戻った
    w.context.restoreRefusedPanes({});
    assert.equal(w.sent.length, 2);
  });
}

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

function restoreScreen(overrides = {}) {
  const sent = []; const placed = [];
  const context = {
    initialRenderDone: true, workPaneCompositionActive: false, handingOverResidentPanes: new Set(), residentSidebar: null, console: { warn() {} },
    tree: { order: [], stashOrder: [] }, terminals: {}, newId: () => 'pane-9', isSafeExternalUrl: () => true,
    createTerminal: async (paneId, _cwd, options, result) => { context.terminals[paneId] = { termId: result.id, resident: options.resident, term: { cols: 80, rows: 24 } }; },
    placeNewPane: id => placed.push(id), render() {}, updatePaneCloseLock() {}, recomputeStatus() {}, fitAll() {}, discardDemotedPane() {},
    requestAnimationFrame: callback => callback(), VKIpc: { send: (...args) => sent.push(args) }, ...overrides,
  };
  vm.runInNewContext(block(renderer, 'async function restoreRefusedPanes'), context);
  return { context, sent, placed };
}

for (const resident of [true, false]) {
  test(`終了を断られたペインは、同じペインへ端末を作り直して${resident ? '常駐の置き場' : '通常の並び'}へ戻す`, async () => {
    const f = restoreScreen();
    const panes = [{ id: '7', cwd: '/tmp', apiTitle: '作業', resident }];
    await f.context.restoreRefusedPanes(panes);
    await f.context.restoreRefusedPanes(panes); // 知らせ直しでは作り直さない
    assert.equal(Object.keys(f.context.terminals).length, 1);
    assert.equal(f.context.terminals['pane-9'].apiTitle, '作業');
    assert.deepEqual(f.placed, resident ? [] : ['pane-9']);
    assert.equal(JSON.stringify(f.sent), JSON.stringify([['terminal:adopt-ready', { id: '7', cols: 80, rows: 24 }]]));
  });
}

test('変換の途中・画面の準備前は作り直さない', async () => {
  for (const overrides of [{ initialRenderDone: false }, { workPaneCompositionActive: true }]) {
    const f = restoreScreen(overrides);
    await f.context.restoreRefusedPanes([{ id: '7', resident: false }]);
    assert.deepEqual(f.context.terminals, {});
  }
});
