'use strict';
// 常駐エージェントのペインの状態と出来事の組み合わせ表。
// ランタイム・停止の控え・通常ペインへの引き渡しは実物を動かし、tmux・画面・アダプターだけを差し替える。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResidentRuntime } = require('../utils/residentAgentRuntime');
const { createResidentPaneStop } = require('../utils/residentPaneStop');
const { createResidentPaneHandover } = require('../utils/residentPaneHandover');
const { residentError } = require('../utils/residentAgentErrors');

const UUID = '11111111-1111-4111-8111-111111111111';
const agent = (role = '実装') => ({ id: 'one', engine: 'claude', model: '', name: 'one', role, persona: '', knowledge: [] });
const definitions = list => ({ agents: list, error: '' });
const flush = () => new Promise(resolve => setImmediate(resolve));

function createWorld() {
  const stored = new Map();
  const w = { reachable: true, oldServer: false, renderer: true, createFails: false, panes: new Map(), shown: new Set(), launches: 0, nextId: 0 };
  const files = { read: id => (stored.has(id) ? { ...stored.get(id) } : null), save: record => stored.set(record.id, { ...record }), remove: id => stored.delete(id) };
  w.live = () => [...w.panes.values()].filter(pane => pane.alive).length;
  // 1 回分のアプリ。再起動は、同じ tmux（w.panes）と記録（stored）から作り直す。
  w.boot = () => {
    const ptys = new Map();
    const ledger = createResidentPaneStop({ processStartedAt: async () => 'Mon Dec 28 10:00:00 2026' });
    const register = pane => { ptys.set(pane.id, pane); };
    for (const pane of w.panes.values()) {
      pane.exit = () => { if (w.app.ptys.get(pane.id) === pane) w.app.ptys.delete(pane.id); };
      pane.holder = {
        hasPane: async () => { if (!w.reachable) throw new Error('no answer'); return pane.alive; },
        killPaneConfirmed: async () => { if (!w.reachable) throw new Error('no answer'); pane.alive = false; },
      };
      if (pane.alive && !w.oldServer) register(pane);
    }
    const handover = createResidentPaneHandover({ getPty: id => ptys.get(id), ledger,
      reattach: async (_id, pane) => register(pane),
      announce: ids => { if (w.renderer) for (const id of ids) { w.shown.add(id); handover.acknowledge(id); } },
      notifyUnconfirmed: () => {} });
    const stop = async ({ termId }) => {
      if (ledger.tracks(termId)) await ledger.stop(termId);
      else { const pane = ptys.get(termId); if (pane) { pane.alive = false; pane.exit(); } }
    };
    const createPane = () => {
      const pane = { id: String(++w.nextId), pid: 100 + w.nextId, isTmuxPane: true, alive: true };
      pane.exit = () => { if (w.app.ptys.get(pane.id) === pane) w.app.ptys.delete(pane.id); };
      pane.holder = {
        hasPane: async () => { if (!w.reachable) throw new Error('no answer'); return pane.alive; },
        killPaneConfirmed: async () => { if (!w.reachable) throw new Error('no answer'); pane.alive = false; },
      };
      w.panes.set(pane.id, pane); register(pane); ledger.track(pane.id, pane);
      return pane;
    };
    const runtime = createResidentRuntime({ files, stop,
      launch: async ({ agent: definition, termId, token, onPane, onPaneReleased }) => {
        let pane = termId ? ptys.get(termId) : null;
        if (termId && !pane) {
          const old = w.panes.get(termId).token;
          try { await stop({ termId }); } catch (error) { throw Object.assign(error, { reason: 'pane-unconfirmed' }); }
          onPaneReleased(termId, old);
        }
        if (!pane) { if (w.createFails) throw new Error('no pane'); pane = createPane(); }
        Object.assign(pane, { token, definition: definition.id });
        w.launches += 1;
        onPane(pane.id);
        return { termId: pane.id, conversationId: UUID };
      },
      restore: async record => {
        const pane = [...ptys.values()].find(item => item.token === record.ownerToken);
        if (pane) { ledger.track(pane.id, pane); return { token: pane.token, termId: pane.id, engine: 'claude', conversationId: UUID, definitionHash: record.definitionHash }; }
        if (w.oldServer) throw residentError('holder-unreachable', 'not reachable');
        return null;
      },
      alive: async record => (ptys.has(record.termId) ? true : { exited: true, paneLost: true, reason: 'cli-exited' }),
      screen: async () => null,
      forget: id => [...w.panes.values()].filter(pane => pane.definition === id && (ptys.has(pane.id) || ledger.tracks(pane.id))).map(pane => { pane.token = null; return pane.id; }),
      abortStopChecks: () => ledger.abort(),
      notify: state => { if (state.deleted) void handover.handOver(state.demoted); },
    });
    w.app = { runtime, ledger, handover, ptys };
    return w.app;
  };
  w.tick = async () => { await w.app.runtime.tick(); await w.app.handover.settle(); await flush(); };
  w.reconcile = async list => { await w.app.runtime.reconcile(definitions(list)); await flush(); };
  w.restart = async () => { await w.app.runtime.close(); w.boot(); await w.reconcile(w.definitions); await w.tick(); };
  return w;
}

// 状態（行）の作り方。
const STATES = {
  '稼働': async () => {},
  '停止要求済み・未確認': async w => { w.reachable = false; await w.app.runtime.stop('one').catch(() => {}); },
  '消失確認済み': async w => { await w.app.runtime.stop('one'); },
  '照会不能': async w => { w.oldServer = true; w.reachable = false; await w.restart(); },
  // 引き渡しは、定義の削除でペインの終了を確かめられなかったときに起きる。
  '引き渡し待ち': async w => { w.renderer = false; w.reachable = false; w.definitions = []; await w.reconcile([]); },
  '引き渡し済み': async w => { w.reachable = false; w.definitions = []; await w.reconcile([]); },
};
// 出来事（列）。
const EVENTS = {
  '停止': async w => { await w.app.runtime.stop('one').catch(() => {}); },
  '再開': async w => { await w.app.runtime.resume('one').catch(() => {}); await w.tick(); },
  '保存': async w => { if (!w.definitions.length) return w.reconcile([]); w.definitions = [agent('変更')]; await w.reconcile(w.definitions); },
  '定義の削除': async w => { w.definitions = []; await w.reconcile([]); },
  '作成失敗': async w => { w.createFails = true; for (const pane of w.panes.values()) { pane.alive = false; pane.exit(); } await w.tick(); await w.tick(); },
  '自然終了': async w => { for (const pane of w.panes.values()) { pane.alive = false; pane.exit(); w.app.ledger.exited(pane.id, pane); } await w.tick(); await w.tick(); },
  '制御の切断と再接続': async w => { w.app.ptys.clear(); await w.tick(); w.reachable = !w.oldServer; await w.tick(); },
  'ソケット消失': async w => { w.reachable = false; w.app.ptys.clear(); await w.tick(); },
  '画面の未準備': async w => { w.renderer = false; await w.tick(); },
  '画面の準備完了': async w => { w.renderer = true; await w.tick(); },
  'アプリの終了': async w => { await w.app.runtime.close(); },
  'アプリの再起動': async w => { if (!w.oldServer) w.reachable = true; w.renderer = true; await w.restart(); },
};

// 期待する結果。'状態(理由) ペイン数 起動回数' の順。定義を削除したあとは '削除 ペイン数 起動回数 画面に出した数'。
const EXPECTED = {
  '稼働': {
    '停止': 'stopped 0 1', '再開': 'running 1 1', '保存': 'running 1 1', '定義の削除': '削除 0 1 0',
    '作成失敗': 'error(launch-failed) 0 1', '自然終了': 'running 1 2', '制御の切断と再接続': 'running 1 2',
    'ソケット消失': 'error(pane-unconfirmed) 1 1', '画面の未準備': 'running 1 1', '画面の準備完了': 'running 1 1', 'アプリの終了': 'running 1 1', 'アプリの再起動': 'running 1 1',
  },
  '停止要求済み・未確認': {
    '停止': 'error(stop-failed) 1 1', '再開': 'running 1 1', '保存': 'error(stop-failed) 1 1', '定義の削除': '削除 1 1 1',
    '作成失敗': 'error(stop-failed) 0 1', '自然終了': 'stopped 0 1', '制御の切断と再接続': 'stopped 0 1',
    'ソケット消失': 'error(stop-failed) 1 1', '画面の未準備': 'error(stop-failed) 1 1', '画面の準備完了': 'error(stop-failed) 1 1', 'アプリの終了': 'error(stop-failed) 1 1', 'アプリの再起動': 'stopped 0 1',
  },
  '消失確認済み': {
    '停止': 'stopped 0 1', '再開': 'running 1 2', '保存': 'stopped 0 1', '定義の削除': '削除 0 1 0',
    '作成失敗': 'stopped 0 1', '自然終了': 'stopped 0 1', '制御の切断と再接続': 'stopped 0 1',
    'ソケット消失': 'stopped 0 1', '画面の未準備': 'stopped 0 1', '画面の準備完了': 'stopped 0 1', 'アプリの終了': 'stopped 0 1', 'アプリの再起動': 'stopped 0 1',
  },
  // 旧サーバーが動いている間は、ペインが残っているかを判別できないため、起動しない。
  '照会不能': {
    '停止': 'error(holder-unreachable) 1 1', '再開': 'error(holder-unreachable) 1 1', '保存': 'error(holder-unreachable) 1 1', '定義の削除': '削除 1 1 0',
    '作成失敗': 'error(holder-unreachable) 0 1', '自然終了': 'error(holder-unreachable) 0 1', '制御の切断と再接続': 'error(holder-unreachable) 1 1',
    'ソケット消失': 'error(holder-unreachable) 1 1', '画面の未準備': 'error(holder-unreachable) 1 1', '画面の準備完了': 'error(holder-unreachable) 1 1', 'アプリの終了': 'error(holder-unreachable) 1 1', 'アプリの再起動': 'error(holder-unreachable) 1 1',
  },
  // 引き渡し待ちはメモリだけに持つ。再起動後は、起動時の復元が通常のペインとして扱う。
  '引き渡し待ち': {
    '停止': '削除 1 1 0', '再開': '削除 1 1 0', '保存': '削除 1 1 0', '定義の削除': '削除 1 1 0',
    '作成失敗': '削除 0 1 0', '自然終了': '削除 0 1 0', '制御の切断と再接続': '削除 1 1 0',
    'ソケット消失': '削除 1 1 0', '画面の未準備': '削除 1 1 0', '画面の準備完了': '削除 1 1 1', 'アプリの終了': '削除 1 1 0', 'アプリの再起動': '削除 1 1 0',
  },
  '引き渡し済み': {
    '停止': '削除 1 1 1', '再開': '削除 1 1 1', '保存': '削除 1 1 1', '定義の削除': '削除 1 1 1',
    '作成失敗': '削除 0 1 1', '自然終了': '削除 0 1 1', '制御の切断と再接続': '削除 1 1 1',
    'ソケット消失': '削除 1 1 1', '画面の未準備': '削除 1 1 1', '画面の準備完了': '削除 1 1 1', 'アプリの終了': '削除 1 1 1', 'アプリの再起動': '削除 1 1 1',
  },
};

function describe(w) {
  const state = w.app.runtime.states()[0];
  if (!state) return `削除 ${w.live()} ${w.launches} ${w.shown.size}`;
  return `${state.status}${state.reason ? `(${state.reason})` : ''} ${w.live()} ${w.launches}`;
}

for (const [stateName, setup] of Object.entries(STATES)) {
  for (const [eventName, run] of Object.entries(EVENTS)) {
    test(`ペインが「${stateName}」のときの「${eventName}」`, async t => {
      const warn = console.warn; const error = console.error; console.warn = () => {}; console.error = () => {};
      t.after(() => { console.warn = warn; console.error = error; });
      const w = createWorld();
      w.definitions = [agent()];
      w.boot();
      await w.reconcile(w.definitions);
      await setup(w);
      await run(w);
      assert.equal(describe(w), EXPECTED[stateName][eventName]);
      // どの組み合わせでも、同じ定義のペインは 2 つ動かさず、ペインが残っている間は停止中と表示しない。
      assert.ok(w.live() <= 1, `live panes: ${w.live()}`);
      if (w.app.runtime.states()[0]?.status === 'stopped') assert.equal(w.live(), 0);
      await w.app.runtime.close();
    });
  }
}
