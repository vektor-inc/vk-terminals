'use strict';
// 保持役との接続の状態（つながった・無いと確かめた・確かめられない）と、出来事ごとの扱い。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHolderConnection } = require('../utils/paneHolderConnection');
const { createResidentPaneStop } = require('../utils/residentPaneStop');
const { stopAgentChildren } = require('../utils/restartAgent');

const quiet = t => { const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; }); };

// ソケットの応答は実行ファイルの終了の形で決まるため、状態の組み合わせは保持役の部品を差し替えて確かめる。
function world({ ready = false, presence = 'absent', opens = 'ok', enabled = true } = {}) {
  const calls = [];
  const state = { holder: null, presence, opens, ready };
  const connection = createHolderConnection({
    getHolder: () => state.holder, setHolder: holder => { state.holder = holder; },
    create: ({ create }) => {
      calls.push(create ? 'create' : 'attach');
      if (state.opens !== 'ok') throw Object.assign(new Error(state.opens), { code: state.opens });
      return { active: true, recoverSocket: async () => { calls.push('recover-connected'); } };
    },
    socket: () => '/tmp/none/tmux.sock', enabled: () => enabled, onConnect: () => calls.push('connected'),
    holder: {
      isHolderSocketReady: () => state.ready,
      serverEnvironment: env => env,
      recoverHolderSocket: async () => { calls.push('signal'); return false; },
      holderServerPresence: async () => state.presence,
      holderServerPresenceSync: () => state.presence,
    },
  });
  return { connection, calls, state };
}

test('つながっていないときの状態は、サーバーが無いと確かめたかで決まり、確かめられないときは接続をやり直す', async () => {
  const absent = world({ presence: 'absent' });
  assert.equal(await absent.connection.probe(), 'absent');
  await absent.connection.retry();
  assert.deepEqual(absent.calls, ['signal']);

  const unknown = world({ presence: 'unconfirmed' });
  assert.equal(await unknown.connection.probe(), 'unconfirmed');
  assert.equal(unknown.connection.state, 'unconfirmed');
  unknown.state.presence = 'absent';
  await unknown.connection.retry();
  assert.equal(unknown.connection.state, 'absent');
  assert.deepEqual(unknown.calls, ['signal', 'signal']);
});

test('接続に失敗したときは、候補が残る限り確かめられない状態にする', () => {
  for (const [opens, presence, expected] of [
    ['HOLDER_UNCONFIRMED', 'absent', 'unconfirmed'], // 作る直前の確認で候補があった
    ['HOLDER_ABSENT', 'absent', 'absent'],
    ['TMUX_NOT_FOUND', 'absent', 'absent'],
    ['TMUX_NOT_FOUND', 'unconfirmed', 'unconfirmed'],
    ['EBUSY', 'unconfirmed', 'unconfirmed'], // 別の制御クライアントが残る・応答しない
  ]) {
    const w = world({ opens, presence });
    assert.throws(() => w.connection.open());
    assert.equal(w.connection.state, expected, `${opens}/${presence}`);
  }
});

test('つながった後は、周期の処理でソケットの復旧だけを行う', async () => {
  const w = world();
  w.connection.open();
  assert.equal(await w.connection.probe(), 'connected');
  await w.connection.retry();
  assert.deepEqual(w.calls, ['create', 'connected', 'recover-connected']);
});

test('保持役を使わない起動では、接続も合図もせず、残るサーバーの有無だけを調べる', async () => {
  for (const presence of ['absent', 'unconfirmed']) {
    const w = world({ presence, enabled: false });
    assert.equal(await w.connection.probe(), presence);
    await w.connection.retry();
    assert.deepEqual(w.calls, []);
  }
});

test('起動時は、応答を確かめられないサーバーが残るときだけ接続を始めない', async () => {
  for (const [ready, presence, expected, state] of [[false, 'absent', true, null], [true, 'unconfirmed', false, 'unconfirmed'], [true, 'absent', true, null]]) {
    // 応答を確かめられない状態は、存在しない実行ファイルで作る。
    const connection = createHolderConnection({ getHolder: () => null, setHolder() {}, create: () => null, socket: () => '/tmp/none/tmux.sock', tmux: '/nonexistent/tmux',
      holder: { isHolderSocketReady: () => ready, serverEnvironment: env => env, recoverHolderSocket: async () => false, holderServerPresence: async () => presence } });
    assert.equal(await connection.prepare(), expected, `${ready}/${presence}`);
    assert.equal(connection.state, state);
  }
});

test('配下の記録を保存できない間はシグナルを送らず、保存できるまで直前に毎回やり直す', async () => {
  let failing = true; const events = [];
  const ledger = createResidentPaneStop({ processStartedAt: async () => 'Mon Dec 28 10:00:00 2026',
    save: () => { events.push('save'); if (failing) throw new Error('disk full'); } });
  const pane = { isTmuxPane: true, paneId: '%1', pid: 100, exit() {}, holder: { hasPane: async () => !events.includes('kill'), killPaneConfirmed: async () => {} } };
  ledger.track('7', pane);
  let child = true;
  const table = () => `100 1 Mon Dec 28 10:00:00 2026\n${child ? '101 100 Mon Dec 28 10:00:01 2026\n' : ''}`;
  const stop = () => ledger.stop('7', async (pid, rootStartedAt, tracked) => {
    const done = await stopAgentChildren(pid, { platform: 'darwin', listProcesses: async () => table(), killProcess: () => { events.push('kill'); child = false; }, wait: async () => {} },
      { rootStartedAt, ...tracked });
    if (!done) throw new Error('alive');
  });
  await assert.rejects(stop(), error => error.residentPaneUnconfirmed === true);
  await assert.rejects(stop(), error => error.residentPaneUnconfirmed === true); // 対象が増えない再試行
  assert.deepEqual(events, ['save', 'save']);
  failing = false; events.length = 0;
  await stop();
  assert.deepEqual(events.slice(0, 2), ['save', 'kill']);
});

test('引き渡し待ちを保存できなければ控えず、呼び出し側へ失敗を返す', () => {
  let failing = true; let stored = null;
  const ledger = createResidentPaneStop({ save: records => { if (failing) throw new Error('disk full'); stored = records; } });
  assert.throws(() => ledger.defer('token', { pid: 10, startTime: 1 }));
  assert.deepEqual(ledger.deferred(), []);
  failing = false;
  ledger.defer('token', { pid: 10, startTime: 1 });
  assert.deepEqual(stored.handovers, [{ token: 'token', server: { pid: 10, startTime: 1 } }]);
  ledger.resolveDeferred('token');
  assert.deepEqual(ledger.deferred(), []);
});

test('定義の削除で引き渡しを控えられない間は、起動票を消さず次の調停でやり直す', async t => {
  quiet(t);
  const { createResidentRuntime } = require('../utils/residentAgentRuntime');
  const records = new Map([['one', { version: 1, id: 'one', engine: 'claude', stopped: true, status: 'stopped', termId: null, conversationId: null, failures: 0, error: '', definitionHash: '' }]]);
  const removed = []; let failing = true;
  const runtime = createResidentRuntime({ files: { read: id => records.get(id), save() {}, remove: id => removed.push(id) },
    restore: async () => null, deferUnlisted: () => { if (failing) throw new Error('disk full'); }, stop: async () => {}, alive: async () => null, launch: async () => null, notify() {} });
  await runtime.reconcile({ agents: [{ id: 'one', engine: 'claude', model: '', name: 'one', role: '実装', persona: '', knowledge: [] }], error: '' });
  await runtime.reconcile({ agents: [], error: '' });
  assert.deepEqual(removed, []);
  failing = false;
  await runtime.tick();
  assert.deepEqual(removed, ['one']);
  await runtime.close();
});
