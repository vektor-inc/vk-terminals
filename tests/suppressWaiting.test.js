'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const status = require('../renderer/statusState');
const { findWaitingMatch } = require('../renderer/waitingState');
test('記録文の通常判定を保ち、指定中は表示と通知音を抑える', () => {
  const line = '[stale-task-entry] 承認待ち／実行待ち 4 件を対象 issue の close 状況で再チェック';
  assert.ok(findWaitingMatch(line));
  const state = { localWaiting: true, structuralWaiting: true, externalWaiting: true };
  assert.equal(status.deriveDisplayWaiting(state), true);
  assert.equal(status.deriveDisplayWaiting({ ...state, suppressWaiting: true }), false);
  assert.equal(status.shouldBeepForPaneWaiting({ waiting: true, suppressWaiting: true }), false);
  assert.equal(status.deriveStatus({ ...state, suppressWaiting: true, now: 100, lastOutputTime: 99, runningIdleTimeoutMs: 10, runningInputGuardMs: 0 }), 'running');
});
const fs = require('node:fs');
const vm = require('node:vm');
const main = fs.readFileSync(require.resolve('../main.js'), 'utf8');
const app = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');
function statusApi(body, windowOpen = true, overrides = {}) {
  const sent = [];
  const res = { writeHead(code) { this.code = code; }, end(value) { this.body = JSON.parse(value); } };
  const context = { req: { method: 'POST' }, url: { pathname: '/api/set-status' }, res,
    isForbiddenOrigin: () => false, readJsonBody: (_req, _res, _max, callback) => callback(JSON.stringify(body)),
    agentGenerations: { get: () => 0 }, agentLifecycles: { get: () => 'unknown' },
    reportedScreenSnapshots: new Map(), conditionalTerminalInput: { isCurrent: () => true },
    mergeAgentLifecycleStates: require('../utils/agentLifecycle').mergeAgentLifecycleStates,
    mergeConditionalScreenIdentifiers: require('../utils/conditionalTerminalInput').mergeConditionalScreenIdentifiers,
    writeStateFile: () => {}, cachedStates: {}, acceptedWaitingByTermId: new Map(), isProtectedResidentPane: () => false, publicPaneStates: status.publicPaneStates, ptys: new Map([['1', {}]]), win: windowOpen ? { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } } : null,
    lastPaneLayout: { panes: [{ paneId: 'pane-1', termId: '1', suppressWaiting: true }] },
    applyPaneStateToLayout: require('../utils/windowLifecycle').applyPaneStateToLayout, saveHolderLayout: () => {} };
  const route = main.slice(main.indexOf("    if (req.method === 'POST' && url.pathname === '/api/set-status')"), main.indexOf('    // POST /api/set-lock'));
  Object.assign(context, overrides);
  // API が使う共通公開処理も実際の実装を通す。
  const publication = main.match(/function getPublicPaneStates\(\) \{[^]*?\n\}/);
  vm.runInNewContext(publication[0], context);
  vm.runInNewContext(`(function(){${route}})()`, context);
  return { res, sent, context };
}
test('API は非真偽値を副作用なしで拒否し、waiting を必須にする', () => {
  for (const suppressWaiting of [null, 'true', 0, 1, {}, []]) {
    const result = statusApi({ termId: '1', waiting: true, suppressWaiting });
    assert.equal(result.res.code, 400);
    assert.equal(result.sent.length, 0);
  }
  assert.equal(statusApi({ termId: '1', suppressWaiting: true }).res.code, 400);
});
test('ウィンドウ不在時の指定省略・解除と並びの復元', () => {
  const { planLivePaneReattach } = require('../utils/windowLifecycle');
  for (const extra of [{}, { suppressWaiting: false }, { suppressWaiting: true }]) {
    const result = statusApi({ termId: '1', waiting: true, ...extra }, false);
    assert.equal(result.res.code, 200);
    const plan = planLivePaneReattach({ liveIds: ['1'], layout: result.context.lastPaneLayout, defaultCwd: '/tmp' });
    assert.equal(plan.panes[0].suppressWaiting, extra.suppressWaiting ?? true);
    assert.equal(plan.panes[0].externalWaiting, true);
  }
});
test('renderer は指定を即時反映し、省略時に保持して解除時に最新の waiting を使う', () => {
  const pane = { termId: '1', waiting: true };
  let handler;
  const source = app.slice(app.indexOf("VKIpc.on('terminal:set-status'"), app.indexOf('// ─── Lock update from main'));
  vm.runInNewContext(source, { VKIpc: { on: (_name, callback) => { handler = callback; } }, terminals: { p: pane },
    restoreWaitingUpdates: null, recomputeStatus: () => { pane.displayWaiting = status.deriveDisplayWaiting({ ...pane, localWaiting: pane.waiting }); }, schedulePaneLayoutSave: () => {} });
  handler('1', true, true);
  assert.equal(pane.displayWaiting, false);
  handler('1', false);
  assert.equal(pane.suppressWaiting, true);
  handler('1', true, false);
  assert.equal(pane.externalWaiting, true);
  assert.equal(pane.displayWaiting, true);
});
test('保持役のディスク保存用正規化は起動し直し用の指定を保持する', () => {
  const source = main.slice(main.indexOf('function normalizeHolderPane('), main.indexOf('function fallbackHolderMetadata('));
  const context = { isProtectedResidentPane: () => false, agentGenerations: { get: () => 0 }, workPaneMark: () => null };
  vm.runInNewContext(source, context);
  const saved = JSON.parse(JSON.stringify(context.normalizeHolderPane({ termId: '1', paneId: 'pane-1', suppressWaiting: true, externalWaiting: true }, '%1')));
  assert.equal(saved.suppressWaiting, true);
  assert.equal(saved.externalWaiting, true);
});
test('公開状態だけを抑え、送信確認用の元情報を保持する', () => {
  const raw = { waiting: true, externalWaiting: true, structuralWaiting: true, displayWaiting: true, suppressWaiting: true, status: 'running' };
  const published = status.publicPaneStates({ p: raw }).p;
  for (const key of ['waiting', 'externalWaiting', 'structuralWaiting', 'displayWaiting']) assert.equal(published[key], false);
  assert.equal(published.status, 'running');
  assert.equal(raw.waiting, true);
});
test('指定中と解除直後は通知せず、新しい待機への遷移では通知する', () => {
  const { computeNotificationEvents } = require('../utils/notificationTrigger');
  let prevSnapshot = {};
  const step = (suppressWaiting, waiting) => {
    const result = computeNotificationEvents({ prevSnapshot, states: { p: { termId: '1', waiting, suppressWaiting } }, excludePatterns: [] });
    prevSnapshot = result.nextSnapshot;
    return result.events;
  };
  assert.equal(step(true, true).length, 0);
  assert.equal(step(false, true).length, 0);
  assert.equal(step(false, false).length, 0);
  assert.equal(step(false, true).length, 1);
});

// #808 A1: 指定のないペインを再起動後の入力待ちへ変えない。
test('保持役は抑制中だけ外部待機をディスクへ保存する', () => {
  const source = main.slice(main.indexOf('function normalizeHolderPane('), main.indexOf('function fallbackHolderMetadata('));
  const context = { isProtectedResidentPane: () => false, agentGenerations: { get: () => 0 }, workPaneMark: () => null };
  vm.runInNewContext(source, context);
  for (const suppressWaiting of [undefined, false, true]) {
    for (const externalWaiting of [false, true]) {
      const saved = context.normalizeHolderPane({ termId: '1', suppressWaiting, externalWaiting }, '%1');
      assert.equal(saved.externalWaiting, suppressWaiting === true && externalWaiting);
    }
  }
});

// #808 A2: 指定省略でも全ペインの世代・生存状態と画面識別値の失効を保つ。
test('set-status の状態ファイルも公開用の統合と抑制を通す', () => {
  let written;
  const result = statusApi({ termId: '1', waiting: true }, true, {
    cachedStates: {
      p: { termId: '1', screenIdentifier: 'old' },
      q: { termId: '2', screenIdentifier: 'old', suppressWaiting: true, waiting: true },
    },
    agentGenerations: { get: () => 4 }, agentLifecycles: { get: () => 'running' },
    reportedScreenSnapshots: new Map(['1', '2'].map(id => [id, { agentGeneration: 4, screenIdentifier: 'old' }])),
    conditionalTerminalInput: { isCurrent: () => false },
    mergeAgentLifecycleStates: require('../utils/agentLifecycle').mergeAgentLifecycleStates,
    mergeConditionalScreenIdentifiers: require('../utils/conditionalTerminalInput').mergeConditionalScreenIdentifiers,
    writeStateFile: payload => { written = JSON.parse(payload); },
  });
  assert.equal(result.res.code, 200);
  for (const pane of Object.values(written.terminals)) {
    assert.equal(pane.agentGeneration, 4);
    assert.equal(pane.agentCommandState, 'running');
    assert.equal(pane.screenIdentifierStale, true);
    assert.equal(pane.screenIdentifier, null);
  }
  assert.equal(written.terminals.q.waiting, false);
  assert.equal(result.context.cachedStates.q.waiting, true);
});

// #808 A3: 保存に失敗しても反映済みの更新は成功として返す。
test('ウィンドウ不在時の保持役保存失敗は警告し200を返す', () => {
  const warnings = [];
  const result = statusApi({ termId: '1', waiting: true, suppressWaiting: false }, false, {
    saveHolderLayout: () => { throw new Error('disk failure'); },
    LOG_PREFIX: '[test]', console: { warn: (...args) => warnings.push(args) },
  });
  assert.equal(result.res.code, 200);
  assert.equal(result.context.lastPaneLayout.panes[0].suppressWaiting, false);
  assert.equal(result.context.lastPaneLayout.panes[0].externalWaiting, true);
  assert.match(warnings[0][0], /holder metadata save failed/);
});

test('復元でペインを作る前と作る途中に届いた指定は、保存値を戻したあとに適用する', async () => {
  const source = app.slice(app.indexOf("VKIpc.on('terminal:set-status'"), app.indexOf('// ─── Lock update from main'));
  const loop = app.match(/for \(const saved of validPanes\) \{\n        if \(saved\.resident[^]*?\n      \}(?=\n      focusedPaneId)/)[0];
  const validPanes = [['pane-1', '1', false], ['pane-2', '2', true]].map(([paneId, id, externalWaiting]) => ({ paneId, id, cwd: '/tmp', externalWaiting, suppressWaiting: true }));
  let handler;
  const context = vm.createContext({ VKIpc: { on: (_name, callback) => { handler = callback; } }, terminals: {}, validPanes, tree: { order: [], stashOrder: [] },
    restoreWaitingUpdates: new Map(), isSafeExternalUrl: () => true, _idCounter: 0, recomputeStatus() {}, schedulePaneLayoutSave() {},
    createTerminal: async (paneId, cwd, options, created) => {
      if (created.id === '1') handler('2', false); // 2 つ目のペインを作る前
      context.terminals[paneId] = { termId: created.id };
      if (created.id === '1') handler('1', true); // 作ったペインへ保存値を戻す前
    } });
  vm.runInContext(source, context);
  await vm.runInContext(`(async () => { ${loop} })()`, context);
  assert.equal(context.terminals['pane-1'].externalWaiting, true);
  assert.equal(context.terminals['pane-2'].externalWaiting, false);
  assert.equal(context.terminals['pane-2'].suppressWaiting, true);
  assert.match(app, /restoreWaitingUpdates = new Map\(\);\n\s*try \{ restored = await VKIpc\.invoke\('terminal:restore'\)/);
});
