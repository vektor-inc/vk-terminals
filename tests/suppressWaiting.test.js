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
function statusApi(body, windowOpen = true) {
  const sent = [];
  const res = { writeHead(code) { this.code = code; }, end(value) { this.body = JSON.parse(value); } };
  const context = { req: { method: 'POST' }, url: { pathname: '/api/set-status' }, res,
    isForbiddenOrigin: () => false, readJsonBody: (_req, _res, _max, callback) => callback(JSON.stringify(body)),
    cachedStates: {}, publicPaneStates: status.publicPaneStates, fs: { writeFile: () => {} }, STATE_FILE: '/unused', ptys: new Map([['1', {}]]), win: windowOpen ? { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } } : null,
    lastPaneLayout: { panes: [{ paneId: 'pane-1', termId: '1', suppressWaiting: true }] },
    applyPaneStateToLayout: require('../utils/windowLifecycle').applyPaneStateToLayout, saveHolderLayout: () => {} };
  const route = main.slice(main.indexOf("    if (req.method === 'POST' && url.pathname === '/api/set-status')"), main.indexOf('    // POST /api/set-lock'));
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
    recomputeStatus: () => { pane.displayWaiting = status.deriveDisplayWaiting({ ...pane, localWaiting: pane.waiting }); }, schedulePaneLayoutSave: () => {} });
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
