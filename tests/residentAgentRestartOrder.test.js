'use strict';
// 既存のペインでの常駐の起動し直しの順序（準備 → 終了の直前の確認 → 終了 → 持ち主の切り替え → 起動、成功しなければすべて元へ戻す）を、
// 実物のアダプター・ランタイム・stopAgentChildren をつないで確かめる（#730）。
// 本体（main.js）の restart は、同じ順序の模擬（restart 関数）で置き換える。プロセス表・シグナル・ペインの書き込みだけが偽物。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHandoffSteps } = require('../utils/residentHandoffSteps');
const { createResidentAdapter } = require('../utils/residentAgentAdapter');
const { createResidentRuntime, definitionHash, decideStop } = require('../utils/residentAgentRuntime');
const { createResidentFiles, RESTRICTION_VERSION, agentKey } = require('../utils/residentAgentFiles');
const { NO_DELIVERY_LOG, createResidentDeliveryLog, FILE_NAME: DELIVERY_LOG_FILE } = require('../utils/residentDeliveryLog');
const { stopAgentChildren, STOP_GUARDED } = require('../utils/restartAgent');
const { encodeClaudeProjectDirName } = require('../utils/resumeConversation');
const vm = require('node:vm');
const { TmuxHolder } = require('../utils/paneHolder');
const { createResidentPaneStop, readStopRecords, restoredStopPane, writeStopRecords } = require('../utils/residentPaneStop');
const { terminatePtyAndWait } = require('../utils/ptyShutdown');
const { createAgentLifecycleStore } = require('../utils/agentLifecycle');

const agent = (role = '実装', engine = 'claude') => ({ id: 'one', engine, model: '', name: 'one', role, persona: '', knowledge: [] });
const idle = gen => ({ engine: 'claude', status: 'idle', lastOutputTime: 0, bracketedPaste: true, cursorX: 2, cursorY: 1,
  lines: [{ text: '────' }, { text: '❯ ' }, { text: '────' }, { text: '? for shortcuts' }], gen });
const gate = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };
const SHELL = 100;

// 1つのアプリの起動に当たるもの。shared を渡すと、同じフォルダ・ペインのまま、ランタイムとアダプターだけを作り直す（アプリの終了のあとの起動）。
function world(t, shared = null, handoffDeps = null) {
  const directory = shared?.directory || fs.mkdtempSync(path.join(os.tmpdir(), 'resident-order-'));
  if (!shared) t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(directory, 'codex');
  t.after(() => { if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome; });
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(directory, 'claude');
  t.after(() => { if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfigDir; });
  const panes = shared?.panes || new Map();
  const state = { gen: 1, cli: false, stops: [], signals: [], written: [], tokenSets: [], marks: 0, screens: 0, restarts: 0,
    hook: null, deferred: [], revoked: [], locate: null, notes: [], failStops: 0, afterStopHook: null, failAfterStop: null, cancelAfterStop: false, onRestart: null, screenGate: null };
  const files = createResidentFiles(directory);
  // 本体と同じく、終了の指示を始めた印と配下は stops.json に保存し、開き直したアプリが読む。
  state.ledger = createResidentPaneStop({ save: records => {
    if (state.failLedger) throw new Error('disk full');
    writeStopRecords(directory, records);
  } });
  state.ledger.load(readStopRecords(directory));
  const stopMarks = Object.fromEntries(['markStarted', 'isStarted', 'mayHaveStarted', 'clearStarted', 'settleLegacy'].map(name => [name, (...args) => state.ledger[name](...args)]));
  const table = () => `${SHELL} 1 Fri Dec 18 09:00:00 2026\n${state.cli ? `200 ${SHELL} Fri Dec 18 10:00:00 2026\n` : ''}`;
  // 本体の startResidents の restart と同じ順序。確認が通ったときだけ画面の識別値を更新する。
  const restart = async (termId, engine, command, isCurrent, configure, canRestart, afterStop, beforeTerminate, onSignal, options) => {
    if (state.mainRestart) return state.mainRestart(termId, engine, command, isCurrent, configure, canRestart, afterStop, beforeTerminate, onSignal, options);
    if (!isCurrent()) return false;
    if (!canRestart()) return 'deferred';
    state.restarts++;
    state.onRestart?.();
    configure({ backgroundWorkSettingsPath: path.join(directory, 'background.json') });
    let guarded = false; let passed = false;
    const guard = willSignal => {
      if (!isCurrent()) { guarded = false; return false; }
      if (!canRestart()) { guarded = 'deferred'; return false; }
      if (beforeTerminate && beforeTerminate({ willSignal }) !== true) { guarded = 'deferred'; return false; }
      state.marks++; passed = true; return true;
    };
    const stopped = await stopAgentChildren(SHELL, {
      platform: 'darwin',
      listProcesses: async () => { const hook = state.hook; state.hook = null; await hook?.(); return table(); },
      killProcess: (pid, signal) => { onSignal?.(); state.signals.push([pid, signal]); if (!state.unkillable) state.cli = false; },
      beforeFirstSignal: () => guard(true),
    }, { pollIntervalMs: 1, termGraceMs: 50, timeoutMs: state.stopTimeout || 2000 });
    if (stopped === STOP_GUARDED) return guarded;
    if (!stopped) return false;
    if (!passed && !guard(false)) return guarded;
    if (afterStop() === false) return 'exhausted';
    const hook = state.afterStopHook; state.afterStopHook = null; hook?.();
    if (state.hangAfterStop) { state.hangAfterStop(); return new Promise(() => {}); } // 起動コマンドを書く前に、アプリを閉じる。
    if (state.failAfterStop) { const error = state.failAfterStop; state.failAfterStop = null; throw error; }
    if (state.cancelAfterStop) { state.cancelAfterStop = false; return false; }
    state.written.push(command); state.cli = true;
    return true;
  };
  const adapter = createResidentAdapter({ dataDirectory: directory, files, holdPane: id => state.ledger.track(id, panes.get(id)),
    listPtys: () => [...panes], getPty: id => panes.get(id),
    createPane: async cwd => {
      panes.set('5', { cwd: state.startupDir ? cwd : directory, isTmuxPane: true, windowId: '@5', paneId: '%1', pid: SHELL, residentToken: null,
        setResidentToken(value) { if (state.refuseToken?.(value)) throw new Error('tmux failed'); state.tokenSets.push(value); this.residentToken = value; } });
      return { termId: '5' };
    },
    getStartupDir: () => state.startupDir || directory, waitForReplay: id => state.waitForReplay?.(id), restart, pendingStop: token => state.ledger.pending().find(([, owner]) => owner === token)?.[0] || null, confirmStopped: async (id, options) => state.mainConfirmStopped?.(id, options), stopPane: async (id, { beforeSignal, onSignal, ownerToken } = {}) => {
      if (state.failStops > 0) { state.failStops--; throw new Error('cannot stop'); }
      if (state.mainStopPane) return state.mainStopPane(id, { beforeSignal, onSignal, ownerToken });
      await state.onStopPane?.();
      if (beforeSignal && beforeSignal() !== true) return 'deferred'; // 本体と同じく、終了の指示の直前に確かめる。
      onSignal?.(); state.stops.push(id); panes.delete(id);
    }, restoreLifecycle: async () => {}, send() {},
    shell: () => '/bin/zsh', executable: process.execPath, listProcesses: async () => state.processes || new Map(),
    locatePane: async ({ token }) => state.locate?.(token) || null,
    findConversation: async () => state.found || null,
    paneAccess: shared?.paneAccess || { available: () => false, issue() {}, revoke: token => state.revoked.push(token) } });
  const runtime = createResidentRuntime({ files, ...adapter, stopMarks, log: { ...NO_DELIVERY_LOG, deferred: (...args) => { state.deferred.push(args); state.deliveryLog?.deferred(...args); }, resolved: (...args) => state.deliveryLog?.resolved(...args) }, ...(handoffDeps && !handoffDeps.realAlive ? { alive: async () => { state.onAlive?.(); return state.live === undefined ? !state.exited : state.live; } } : {}), handoff: handoffDeps, now: () => state.time || Date.now(), notify: value => state.notes.push({ status: value.status, stopped: value.stopped, termId: value.termId, deleted: value.deleted === true, reason: value.reason, error: value.error }),
    screen: async () => { state.screens++; await state.screenGate?.promise; return state.noScreen || state.screenAvailable?.() === false ? null : state.snapshot || idle(state.gen); },
    isScreenCurrent: (id, snapshot) => snapshot?.gen === state.gen });
  adapter.setRuntime(runtime);
  const launchFiles = () => fs.readdirSync(path.join(directory, 'resident-agents')).filter(name => name.endsWith('.launch'));
  const seedConversation = id => {
    const dir = path.join(directory, 'claude', 'projects', encodeClaudeProjectDirName(fs.realpathSync(directory)));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{}\n');
  };
  const view = () => runtime.states()[0];
  return { directory, panes, state, files, adapter, runtime, launchFiles, seedConversation, view };
}

// 最初の起動（新しいペイン）。元の持ち主・会話 ID を返す。
async function boot(w) {
  await w.runtime.reconcile({ agents: [agent()], error: '' });
  const view = w.view();
  assert.equal(view.status, 'running');
  w.seedConversation(view.conversationId);
  return { token: view.ownerToken, conversationId: view.conversationId };
}
// 元の状態のまま（持ち主・会話 ID・エンジン・ペインのトークン・旧起動票）。
function assertOriginal(w, original, { engine = 'claude' } = {}) {
  const view = w.view();
  assert.equal(view.termId, '5');
  assert.equal(view.ownerToken, original.token);
  assert.equal(view.conversationId, original.conversationId);
  assert.equal(view.engine, engine);
  assert.equal(w.panes.get('5').residentToken, original.token);
  assert.equal(w.adapter.owns('5'), true);
  assert.ok(w.launchFiles().some(name => name.endsWith(`-${original.token}.launch`)), '旧起動票が残っている');
  assert.equal(w.runtime.rememberConversation('one', original.token, original.conversationId), true); // ランタイムの token も元のまま
}

test('終了の直前に画面の識別値が変わったら、シグナルを1つも送らず、旧起動票・トークン・会話 ID はそのまま。入力枠が空いたら起動し直す', async t => {
  const w = world(t);
  const original = await boot(w);
  const tokenSets = w.state.tokenSets.length;
  w.state.hook = () => { w.state.gen++; }; // プロセス表の取得の間に、利用者が入力を始めた
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.deepEqual(w.state.signals, []);
  assert.equal(w.state.marks, 1); // 識別値を更新したのは最初の起動だけ（確認が通らなかった起動し直しでは更新しない）
  assert.equal(w.state.tokenSets.length, tokenSets);
  assert.equal(w.state.written.length, 1);
  assert.equal(w.launchFiles().length, 1); // 候補の起動票は消えている
  assertOriginal(w, original);
  assert.equal(w.view().failures, 0);
  assert.equal(w.view().definitionHash !== definitionHash(agent('変更')), true);
  await w.runtime.tick(); // 入力枠が空いた（画面の識別値を採り直した）
  assert.ok(w.state.signals.length > 0);
  assert.equal(w.state.written.length, 2);
  assert.equal(w.view().definitionHash, definitionHash(agent('変更')));
  assert.equal(w.view().status, 'running');
});

test('終了の直前に改訂が変わったら、シグナルを1つも送らず、旧起動票・トークン・会話 ID はそのまま。新しい定義はあとの調停で起動する', async t => {
  const w = world(t);
  const original = await boot(w);
  const tokenSets = w.state.tokenSets.length;
  let second;
  w.state.hook = () => { w.state.screenGate = gate(); second = w.runtime.reconcile({ agents: [agent('さらに変更')], error: '' }); };
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.deepEqual(w.state.signals, []);
  assert.equal(w.state.tokenSets.length, tokenSets);
  assert.equal(w.state.written.length, 1);
  assertOriginal(w, original);
  assert.equal(w.launchFiles().length, 1); // 改訂の変更による取り消しでも、候補の起動票は残らない（A84）
  assert.equal(w.view().failures, 0);
  assert.notEqual(w.view().status, 'error');
  w.state.screenGate.open();
  await second;
  assert.equal(w.state.written.length, 2);
  assert.equal(w.view().definitionHash, definitionHash(agent('さらに変更')));
  assert.equal(w.view().conversationId, original.conversationId);
});

test('旧 CLI の終了のあとに起動に失敗したら、持ち主・トークン・engine・会話 ID が元へ戻り、アプリを起動し直しても元の会話 ID で起動する', async t => {
  const w = world(t);
  const original = await boot(w);
  w.state.failAfterStop = Object.assign(new Error('write failed'), { reason: 'cli-missing' });
  await w.runtime.reconcile({ agents: [agent('変更', 'codex')], error: '' }); // エンジンも切り替える起動
  assert.ok(w.state.signals.length > 0); // 旧 CLI は終了した
  assert.equal(w.state.written.length, 1);
  assertOriginal(w, original); // engine は claude、会話 ID も元
  assert.deepEqual(w.state.tokenSets.map(value => value === original.token), [true, false, true]); // 切り替えて、元へ戻した
  assert.equal(w.launchFiles().length, 1); // 候補の起動票は消えている
  assert.equal(w.view().failures, 1);
  assert.match(w.view().error, /Codex/); // 失敗の理由の文は、定義の engine を指す
  await w.runtime.close();

  // アプリの終了のあと（旧 CLI は居ない）: 復元して、元の会話 ID を渡し、最新の定義で起動し直す。
  const next = world(t, { directory: w.directory, panes: w.panes });
  await next.runtime.reconcile({ agents: [agent('最新')], error: '' });
  assert.equal(next.state.written.length, 1);
  const view = next.view();
  assert.equal(view.definitionHash, definitionHash(agent('最新')));
  assert.equal(view.conversationId, original.conversationId);
  const fresh = next.launchFiles().find(name => !name.endsWith(`-${original.token}.launch`));
  const config = JSON.parse(fs.readFileSync(path.join(next.directory, 'resident-agents', fresh), 'utf8'));
  assert.equal(config.conversationId, original.conversationId);
  assert.equal(config.engine, 'claude');
});

test('旧 CLI の終了のあとに取り消されたら、失敗に数えず、元へ戻してから、入力枠を待たず起動し直す', async t => {
  const w = world(t);
  const original = await boot(w);
  let second; let snapshot;
  w.state.afterStopHook = () => { second = w.runtime.reconcile({ agents: [agent('さらに変更')], error: '' }); };
  w.state.cancelAfterStop = true;
  w.state.onRestart = () => { if (w.state.restarts === 3) snapshot = { owner: w.view().ownerToken, conversationId: w.view().conversationId, paneToken: w.panes.get('5').residentToken, failures: w.view().failures }; };
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  await second;
  assert.deepEqual(snapshot, { owner: original.token, conversationId: original.conversationId, paneToken: original.token, failures: 0 }); // 取り消しの直後は元の持ち主
  assert.equal(w.state.written.length, 2);
  assert.equal(w.state.screens, 1); // 入力枠を待たない（最初の settle の画面の確認だけ）
  assert.equal(w.view().failures, 0);
  assert.equal(w.view().definitionHash, definitionHash(agent('さらに変更')));
});

test('失敗のあと、自動の再試行までの間に定義を保存しても、入力枠を待たず（画面を呼ばずに）起動する', async t => {
  const w = world(t);
  await boot(w);
  w.state.failAfterStop = Object.assign(new Error('write failed'), { reason: 'launch-failed' });
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.equal(w.state.written.length, 1);
  const screens = w.state.screens;
  w.state.screenGate = gate(); // 画面を呼んだら、ここで止まって気づく（開かないと入力枠を待つ起動は進まない）
  await w.runtime.reconcile({ agents: [agent('保存し直し')], error: '' });
  await w.runtime.tick();
  assert.equal(w.state.screens, screens);
  assert.equal(w.state.written.length, 2);
  assert.equal(w.view().definitionHash, definitionHash(agent('保存し直し')));
});

test('起動に成功してペインを使うときは、新しい持ち主へ切り替わり、旧起動票を消す', async t => {
  const w = world(t);
  const original = await boot(w);
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  const view = w.view();
  assert.notEqual(view.ownerToken, original.token);
  assert.equal(w.panes.get('5').residentToken, view.ownerToken);
  assert.equal(w.launchFiles().length, 1);
  assert.ok(w.launchFiles()[0].endsWith(`-${view.ownerToken}.launch`));
  assert.equal(view.conversationId, original.conversationId);
});

test('ペインの解放が確定したら、番号・ランタイムの token・記録の ownerToken を一緒に消す', async t => {
  const w = world(t);
  const original = await boot(w);
  assert.equal(w.view().ownerToken, original.token);
  await w.runtime.stop('one');
  const view = w.view();
  assert.equal(view.status, 'stopped');
  assert.equal(view.termId, null);
  assert.ok(!view.ownerToken);
  assert.equal('ownerToken' in w.files.read('one'), false); // 保存された記録にも残らない（null で保存すると、記録の検証で読めなくなる）
  assert.equal(w.runtime.rememberConversation('one', original.token, original.conversationId), false); // ランタイムの token も消えている
});

test('A87: エンジンの切り替えの準備中に旧 CLI の会話 ID が届き、その起動が取り消されたら、届いた会話 ID が戻る先になり、次の起動へ渡る', async t => {
  const w = world(t);
  const original = await boot(w);
  const arrived = '33333333-3333-4333-8333-333333333333';
  w.seedConversation(arrived);
  let second; let during;
  w.state.onRestart = () => {
    if (w.state.restarts !== 2) return;
    assert.equal(w.runtime.rememberConversation('one', original.token, arrived), true); // 旧トークンで受理される
    during = { engine: w.view().engine, conversationId: w.view().conversationId, saved: w.files.read('one') };
    second = w.runtime.reconcile({ agents: [agent('さらに変更')], error: '' }); // 改訂が変わり、この起動は取り消される
  };
  await w.runtime.reconcile({ agents: [agent('変更', 'codex')], error: '' });
  // 準備中の記録は、元のエンジンと会話 ID の組のまま（新しいエンジンと旧エンジンの会話 ID が組み合わさって保存されない）。
  assert.equal(during.engine, 'claude');
  assert.equal(during.conversationId, arrived);
  assert.equal(during.saved.engine, 'claude');
  await second;
  const view = w.view();
  assert.equal(view.engine, 'claude');
  assert.equal(view.conversationId, arrived);
  assert.equal(w.state.written.length, 2);
  const fresh = w.launchFiles().find(name => name.endsWith(`-${view.ownerToken}.launch`));
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.directory, 'resident-agents', fresh), 'utf8')).conversationId, arrived);
});

test('A87: エンジンを変えない起動では、準備中に旧トークンで届いた会話 ID が記録へ書かれ、取り消しても残る', async t => {
  const w = world(t);
  const original = await boot(w);
  const other = '44444444-4444-4444-8444-444444444444';
  // エンジンを変えない起動: 準備中に旧トークンで届いた ID は記録へ書かれ、取り消しても残る。
  w.state.onRestart = () => {
    if (w.state.restarts !== 2) return;
    w.runtime.rememberConversation('one', original.token, other);
    w.state.hook = () => { w.state.gen++; };
  };
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.equal(w.view().conversationId, other);
});

test('A91: エンジンを切り替える起動で、新しいトークンで届いた会話 ID は、起動が取り消されたとき捨てられ、旧エンジンの会話 ID と組み合わさらない', async t => {
  const w = world(t);
  const original = await boot(w);
  const thrown = '55555555-5555-4555-8555-555555555555';
  w.seedConversation(thrown);
  let accepted = null;
  w.state.afterStopHook = () => {
    const next = w.view().ownerToken; // 旧 CLI を終了したあと、持ち主が新しいトークンへ切り替わっている
    assert.notEqual(next, original.token);
    accepted = w.runtime.rememberConversation('one', next, thrown);
    w.state.cancelAfterStop = true; // 続いて起動が取り消される
  };
  await w.runtime.reconcile({ agents: [agent('変更', 'codex')], error: '' });
  assert.equal(accepted, true); // 新しいトークンでは、記録へ受理される
  const view = w.view();
  assert.equal(view.engine, 'claude'); // 取り消しで、エンジンと会話 ID は元の組へ戻る
  assert.equal(view.conversationId, original.conversationId);
  assert.notEqual(view.conversationId, thrown);
  assert.equal(w.files.read('one').conversationId, original.conversationId);
});

test('停止の要求が失敗し、自動のやり直しが失敗（異常）してから成功する間、通知の記録の停止の印は付いたまま。完了は停止中・ペイン無しで届く', async t => {
  const w = world(t);
  await boot(w);
  w.state.notes.length = 0;
  w.state.failStops = 2;
  await assert.rejects(w.runtime.stop('one'), /cannot stop/);
  await w.runtime.tick(); // 自動のやり直しの失敗 → 異常
  assert.equal(w.view().status, 'error');
  await w.runtime.tick(); // 成功
  assert.ok(w.state.notes.length >= 2);
  assert.ok(w.state.notes.some(note => note.status === 'error'));
  assert.ok(w.state.notes.every(note => note.stopped === true), '停止の要求のあとの通知は、停止の印が付いたまま');
  const done = note => note.status === 'stopped' && !note.termId;
  const first = w.state.notes.findIndex(done);
  assert.ok(first > 1); // 動作中のまま（停止の印だけ）→ 異常 → 完了の順
  assert.deepEqual(w.state.notes.slice(0, first).map(note => note.status), ['running', 'error']);
  assert.ok(w.state.notes.slice(first).every(done), '完了のあとに完了でない通知は来ない');
});

test('A89: 停止を求められた常駐のペインを終了できないときは、理由が stop-failed になり、やり直しが続いても通知は増えない。停止が完了したら理由が消える', async t => {
  const w = world(t);
  await boot(w);
  w.state.notes.length = 0;
  w.state.failStops = 3;
  await assert.rejects(w.runtime.stop('one'), /cannot stop/);
  await w.runtime.tick(); // 自動のやり直しの失敗
  const failed = w.view();
  assert.equal(failed.status, 'error');
  assert.equal(failed.reason, 'stop-failed');
  assert.equal(failed.error, '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。');
  assert.equal(failed.stopped, true);
  assert.equal(failed.failures, 0); // 失敗回数は数えない
  const count = w.state.notes.length;
  await w.runtime.tick(); // 同じ失敗の繰り返し
  assert.equal(w.view().reason, 'stop-failed');
  assert.equal(w.state.notes.length, count, '同じ失敗の繰り返しでは通知しない');
  await w.runtime.tick(); // 成功
  const done = w.view();
  assert.equal(done.status, 'stopped');
  assert.equal(done.termId, null);
  assert.equal(done.reason, '');
  assert.equal(done.error, '');
});

test('A89: アプリの起動のあとで、停止済みの常駐のペインが残っていて停止に失敗しても、理由は stop-failed になる', async t => {
  const first = world(t);
  await boot(first);
  first.state.failStops = 1;
  await assert.rejects(first.runtime.stop('one'), /cannot stop/); // 停止の要求は保存され、ペインは残る
  const second = world(t, first);
  second.state.failStops = 1;
  await second.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(second.view().status, 'error');
  assert.equal(second.view().reason, 'stop-failed');
  await second.runtime.tick();
  assert.equal(second.view().status, 'stopped');
});

test('A89: 停止に失敗して「stop-failed」の間に「再開」を押すと、停止の要求を取り消し、CLI を終了も起動もせず起動中に戻る（実行中へは次の生存確認）', async t => {
  const w = world(t);
  await boot(w);
  w.state.failStops = 2;
  await assert.rejects(w.runtime.stop('one'), /cannot stop/);
  await w.runtime.tick();
  assert.equal(w.view().reason, 'stop-failed');
  const restartsBefore = w.state.restarts;
  await w.runtime.resume('one');
  assert.equal(w.state.restarts, restartsBefore); // 再開の時点では CLI を終了も起動もしない（A153）
  const view = w.view();
  assert.equal(view.stopped, false);
  assert.equal(view.reason, '');
  assert.equal(view.error, '');
  assert.equal(view.status, 'starting'); // 次の生存確認で決める
  assert.equal(view.termId, '5');
  // 実行中へ戻るのは次の生存確認（生きていれば実行中、終了していれば起動し直す）。その流れは residentAgentRuntime.test.js の A153 で確かめる。
  assert.equal(w.view().termId, '5');
});

test('A89: 起動の失敗が3回に達したあとに停止を求めて失敗しても、停止の失敗の文に「自動の起動を止めました」は付かない', async t => {
  const w = world(t);
  await boot(w);
  const fail = () => { w.state.failAfterStop = new Error('write failed'); };
  fail();
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' }); // 失敗 1
  fail(); await w.runtime.tick(); // 失敗 2
  fail(); await w.runtime.tick(); // 失敗 3
  assert.equal(w.view().status, 'error');
  assert.equal(w.view().failures, 3);
  assert.match(w.view().error, /自動の起動を止めました/); // 起動の失敗には付く
  w.state.failStops = 2;
  await assert.rejects(w.runtime.stop('one'), /cannot stop/);
  await w.runtime.tick();
  const view = w.view();
  assert.equal(view.status, 'error');
  assert.equal(view.reason, 'stop-failed');
  assert.equal(view.failures, 3); // 失敗回数は変えない
  assert.equal(view.error, '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。');
});

// A89 の続き: 停止の失敗のやり直しが続いているあいだ（停止を求められている・ペインが残っている・理由が stop-failed）は、定義の保存で状態と理由を変えない。
async function failStopTwice(w) {
  await boot(w);
  w.state.failStops = 10;
  await assert.rejects(w.runtime.stop('one'), /cannot stop/);
  await w.runtime.tick(); // 自動のやり直しの失敗 → 異常（stop-failed）
  assert.equal(w.view().status, 'error');
  assert.equal(w.view().reason, 'stop-failed');
  w.state.notes.length = 0;
}

test('A89: 停止のやり直しの途中で、同じ内容の保存・内容を変えた保存をしても、状態と理由は変わらず通知も増えない（停止中に戻らない）', async t => {
  const w = world(t);
  await failStopTwice(w);
  await w.runtime.reconcile({ agents: [agent()], error: '' }, { retryId: 'one' }); // 同じ内容での保存
  assert.deepEqual([w.view().status, w.view().reason, w.view().stopped, w.view().termId], ['error', 'stop-failed', true, '5']);
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' }, { retryId: 'one' }); // 内容を変えた保存
  assert.deepEqual([w.view().status, w.view().reason, w.view().stopped, w.view().termId], ['error', 'stop-failed', true, '5']);
  await w.runtime.tick(); // さらに失敗
  assert.deepEqual([w.view().status, w.view().reason], ['error', 'stop-failed']);
  assert.equal(w.view().failures, 0);
  assert.deepEqual(w.state.notes, [], '保存を挟んでも、同じ失敗の通知は増えない（「停止中」の通知も出ない）');
});

test('A89: 停止のやり直しが続いているあいだの保存は、停止の完了・再開・削除では今までどおり解除される', async t => {
  // 停止の完了: 保存のあとにやり直しが成功すると、理由が消えて停止中。完了の通知に stop-failed は残らない。
  const done = world(t);
  await failStopTwice(done);
  done.state.failStops = 0;
  await done.runtime.reconcile({ agents: [agent('変更')], error: '' }, { retryId: 'one' });
  assert.deepEqual([done.view().status, done.view().termId, done.view().reason, done.view().error], ['stopped', null, '', '']);
  assert.ok(done.state.notes.every(note => !(note.status === 'stopped' && !note.termId && note.reason)), '完了の通知に前回の失敗の理由は残らない');
  // 再開: 停止の要求を取り消し、理由を消して動作中へ戻る。
  const resumed = world(t);
  await failStopTwice(resumed);
  await resumed.runtime.reconcile({ agents: [agent('変更')], error: '' }, { retryId: 'one' });
  await resumed.runtime.resume('one');
  assert.deepEqual([resumed.view().stopped, resumed.view().reason, resumed.view().status], [false, '', 'running']);
  // 削除: 削除の通知が出る（定義が無くなった常駐の状態は出口で止まる）。
  const removed = world(t);
  await failStopTwice(removed);
  await removed.runtime.reconcile({ agents: [], error: '' });
  assert.equal(removed.state.notes.at(-1).deleted, true);
});

test('A89: 停止のやり直しが成功したとき、完了の通知（停止中・ペイン無し）に前回の停止の失敗の理由を残さない', async t => {
  const w = world(t);
  await failStopTwice(w);
  w.state.failStops = 0;
  await w.runtime.tick(); // 成功
  const completed = w.state.notes.filter(note => note.status === 'stopped' && !note.termId);
  assert.ok(completed.length >= 1);
  assert.ok(completed.every(note => !note.reason && !note.error), JSON.stringify(completed));
});

// A89 の続き: 停止の失敗（stop-failed）を保存したままアプリを終了し、起動し直したときの通知の順と理由。
// 停止の要求（stopped）とペイン番号は残し、前回の異常は引き継がない（復元完了の通知に載せない）。
async function savedStopFailure(t) {
  const first = world(t);
  await failStopTwice(first);
  assert.equal(first.files.read('one').reason, 'stop-failed'); // 保存されている
  assert.equal(first.files.read('one').stopped, true);
  return first;
}
const errorNotes = w => w.state.notes.filter(note => note.status === 'error' || note.reason);

test('A89: 停止の失敗を保存して起動し直したとき、ペインが消えていれば、前回の理由を通知せず、停止中に落ち着く', async t => {
  const first = await savedStopFailure(t);
  first.panes.delete('5');
  const second = world(t, first);
  await second.runtime.reconcile({ agents: [agent()], error: '' });
  assert.deepEqual(errorNotes(second), [], '異常の通知も理由の通知も出ない');
  assert.deepEqual([second.view().status, second.view().termId, second.view().reason, second.view().stopped], ['stopped', null, '', true]);
  assert.equal(second.files.read('one').reason ?? '', ''); // 保存も戻る
});

test('A89: 停止の失敗を保存して起動し直したとき、ペインが残っていて停止が成功すれば、異常を経ずに停止中になる', async t => {
  const first = await savedStopFailure(t);
  const second = world(t, first);
  await second.runtime.reconcile({ agents: [agent()], error: '' });
  assert.deepEqual(errorNotes(second), []);
  assert.deepEqual([second.view().status, second.view().termId, second.view().reason], ['stopped', null, '']);
});

test('A89: 停止の失敗を保存して起動し直したとき、ペインが残っていて停止がまた失敗したら、そのときに stop-failed を1回だけ通知する', async t => {
  const first = await savedStopFailure(t);
  const second = world(t, first);
  second.state.failStops = 1;
  await second.runtime.reconcile({ agents: [agent()], error: '' });
  const firstError = second.state.notes.findIndex(note => note.status === 'error');
  assert.ok(firstError > 0, '復元の通知（停止中）が先に出る');
  assert.ok(second.state.notes.slice(0, firstError).every(note => note.status !== 'error' && !note.reason));
  assert.deepEqual(errorNotes(second).map(note => note.reason), ['stop-failed']);
  assert.equal(second.view().termId, '5');
  await second.runtime.tick();
  assert.deepEqual([second.view().status, second.view().termId, second.view().reason], ['stopped', null, '']);
});

test('A89: 停止の失敗を保存して起動し直したとき、復元に失敗したら、その復元の失敗の理由を出す（stop-failed は出さない）', async t => {
  const first = await savedStopFailure(t);
  first.panes.set('6', { ...first.panes.get('5'), residentToken: first.panes.get('5').residentToken }); // 同じ持ち主を名乗るペインが2つ
  const second = world(t, first);
  await second.runtime.reconcile({ agents: [agent()], error: '' });
  assert.deepEqual(errorNotes(second).map(note => note.reason).filter((reason, index, all) => all.indexOf(reason) === index), ['duplicate-panes']);
  assert.equal(second.view().reason, 'duplicate-panes');
});

test('A89: 停止済みの記録にほかの理由（起動の失敗・復元の失敗）が保存されていても、ペインが見つからなければ停止中に落ち着く', async t => {
  for (const reason of ['launch-failed', 'restore-failed', 'ownership-mismatch']) {
    const first = world(t);
    await boot(first);
    first.state.failStops = 0;
    await first.runtime.stop('one');
    first.panes.clear();
    first.files.save({ ...first.files.read('one'), stopped: true, status: 'error', reason, error: '前回の異常', failures: 3 });
    const second = world(t, first);
    await second.runtime.reconcile({ agents: [agent()], error: '' });
    assert.deepEqual(errorNotes(second), [], reason);
    assert.deepEqual([second.view().status, second.view().termId, second.view().reason, second.view().error], ['stopped', null, '', ''], reason);
  }
});

for (const restrictionVersion of [undefined, 1]) {
  test(`制限版 ${restrictionVersion} の旧起動票は会話を保ち一度だけ制限付きに移行する`, async t => {
    const w = world(t);
    const original = await boot(w);
    // 版がない起動票と版1の起動票を復元する。
    const ticket = path.join(w.directory, 'resident-agents', w.launchFiles()[0]);
    const config = JSON.parse(fs.readFileSync(ticket, 'utf8'));
    config.restrictionVersion = restrictionVersion;
    fs.writeFileSync(ticket, JSON.stringify(config), { mode: 0o600 });
    const restored = world(t, w);
    await restored.runtime.reconcile({ agents: [agent()], error: '' });
    await restored.runtime.tick();
    assert.equal(restored.state.restarts, 1);
    assert.equal(restored.view().conversationId, original.conversationId);
    const next = JSON.parse(fs.readFileSync(path.join(w.directory, 'resident-agents', restored.launchFiles()[0]), 'utf8'));
    assert.equal(next.restrictionVersion, RESTRICTION_VERSION);
    await restored.runtime.tick();
    assert.equal(restored.state.restarts, 1);
  });
}

// 書きかけ・処理中・変換中には、更新前の CLI も終了させない。
for (const mode of ['draft', 'running', 'composing']) {
  test(`旧常駐の制限移行は ${mode} が終わるまで待つ`, async t => {
    const w = world(t);
    await boot(w);
    const ticket = path.join(w.directory, 'resident-agents', w.launchFiles()[0]);
    const config = JSON.parse(fs.readFileSync(ticket, 'utf8'));
    delete config.restrictionVersion;
    fs.writeFileSync(ticket, JSON.stringify(config), { mode: 0o600 });
    const restored = world(t, w);
    const snapshot = idle(1);
    if (mode === 'draft') { snapshot.lines[1].text = '❯ draft'; snapshot.cursorX = 7; }
    if (mode === 'running') snapshot.status = 'running';
    if (mode === 'composing') snapshot.composing = true;
    restored.state.snapshot = snapshot;
    await restored.runtime.reconcile({ agents: [agent()], error: '' });
    await restored.runtime.tick();
    assert.equal(restored.state.restarts, 0);
    restored.state.snapshot = null;
    await restored.runtime.tick();
    assert.equal(restored.state.restarts, 1);
  });
}

// #784 A1: 保存済みの確認待ちは、書きかけの保護と分けて移行する。
for (const draft of [false, true]) {
  test(`確認待ちあり・${draft ? '書きかけありなら延期' : '入力欄が空なら1回だけ移行'}し、移行後に引き継ぎを再開する`, async t => {
    const w = world(t);
    const original = await boot(w);
    const ticket = path.join(w.directory, 'resident-agents', w.launchFiles()[0]);
    const config = JSON.parse(fs.readFileSync(ticket, 'utf8'));
    delete config.restrictionVersion;
    fs.writeFileSync(ticket, JSON.stringify(config), { mode: 0o600 });
    w.files.save({ ...w.files.read('one'), handoffRequestPending: {
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', token: original.token, at: 1,
    } });
    const requests = [];
    let percent = 10;
    const restored = world(t, w, {
      measure: async () => ({ percent }), threshold: () => 50, removeSummaries() {},
      requestSummary: async request => { requests.push(request); return 'delivered'; },
      readSummary: async () => ({ ok: false, reason: 'missing' }), humanInput: { mark: () => 0, changedSince: () => false },
    });
    restored.state.time = 200_000;
    if (draft) {
      restored.state.snapshot = idle(1);
      restored.state.snapshot.lines[1].text = '❯ draft';
      restored.state.snapshot.cursorX = 7;
    }
    await restored.runtime.reconcile({ agents: [agent()], error: '' });
    for (let i = 0; i < 20; i++) await restored.runtime.tick();
    assert.equal(restored.state.restarts, draft ? 0 : 1);
    assert.equal(requests.length, 0, '確認待ちの間も移行直後も、要約を勝手に再送しない');
    if (draft) {
      assert.ok(restored.files.read('one').handoffRequestPending);
      await restored.runtime.reconcile({ agents: [agent('変更')], error: '' });
      assert.equal(restored.state.restarts, 0, '定義編集でも書きかけを保護する');
      restored.state.snapshot = null;
      await restored.runtime.tick();
      await restored.runtime.tick();
    }
    // 起動し直しの固定が解けてから、引き継ぎの確認待ちを照合する（#840）。
    await releaseHold(restored);
    await restored.runtime.tick();
    assert.equal(restored.state.restarts, 1);
    assert.equal(restored.view().conversationId, original.conversationId);
    assert.equal(restored.files.read('one').handoffRequestPending, undefined, '新しい CLI の世代を照合し確認待ちを外す');
    // 次に基準へ達したときは、新しい依頼を1回だけ送れる。
    percent = 60;
    restored.state.time += 31_000;
    await restored.runtime.tick();
    assert.equal(requests.length, 1);
    await restored.runtime.tick();
    assert.equal(requests.length, 1);
    assert.equal(restored.state.restarts, 1);
  });
}

// ─── エンジンの切り替え・失敗の数え方・起動票（#839） ─────────────────────────
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const ENGINES = [['claude', 'codex'], ['codex', 'claude']];
const ticketDir = w => path.join(w.directory, 'resident-agents');
const ticketPath = (w, token) => path.join(ticketDir(w), w.launchFiles().find(name => name.endsWith(`-${token}.launch`)) || `missing-${token}`);
const readTicket = (w, token) => JSON.parse(fs.readFileSync(ticketPath(w, token), 'utf8'));
const stored = w => w.files.read('one');
const screenOf = engine => engine === 'claude' ? idle(1)
  : { engine: 'codex', status: 'idle', lastOutputTime: 0, bracketedPaste: true, cursorX: 2, cursorY: 0, lines: [{ text: '› ' }, { text: '' }, { text: '  ? for shortcuts' }] };
function seedCodex(w, id) {
  const dir = path.join(w.directory, 'codex', 'sessions', '2026', '12', '29');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-12-29T00-00-00-${id}.jsonl`), '{}\n');
}
// 最初の起動。どちらのエンジンでも、再開できる会話を持たせる。
async function bootAs(w, engine) {
  await w.runtime.reconcile({ agents: [agent('実装', engine)], error: '' });
  if (engine === 'codex') { assert.equal(w.runtime.rememberConversation('one', w.view().ownerToken, CONVERSATION), true); seedCodex(w, CONVERSATION); }
  else w.seedConversation(w.view().conversationId);
  return { token: w.view().ownerToken, conversationId: w.view().conversationId };
}
// 起動コマンドのあと、ランナーが CLI の終了を記録した状態（CLI が見つからないなど）。
function exitCli(w, reason = 'cli-missing') {
  const token = w.view().ownerToken;
  w.state.cli = false;
  fs.writeFileSync(ticketPath(w, token) + '.result', JSON.stringify({ token, exited: true, reason }), { mode: 0o600 });
}
// いまの起動の CLI が動いていると、生存確認で分かる状態にする。
function runCli(w) {
  const token = w.view().ownerToken;
  const lstart = 'Fri Dec 18 10:00:00 2026';
  fs.writeFileSync(ticketPath(w, token) + '.result', JSON.stringify({ token, pid: 300, lstart, exited: false }), { mode: 0o600 });
  w.state.processes = new Map([[300, { pid: 300, ppid: 1, lstart }], [301, { pid: 301, ppid: 300, lstart }]]);
}
const define = (w, engine, role = '実装') => w.runtime.reconcile({ agents: [agent(role, engine)], error: '' });
function assertResumed(w, engine, original) {
  assert.equal(w.view().engine, engine);
  assert.equal(w.view().conversationId, original.conversationId, '元の会話 ID');
  assert.equal(readTicket(w, w.view().ownerToken).conversationId, original.conversationId, '起動票に元の会話 ID が渡る');
}

for (const [from, to] of ENGINES) {
  test(`#839 困ること2: ${from} から起動できない ${to} へ切り替えて戻すと、元の会話を再開する`, async t => {
    const w = world(t);
    const original = await bootAs(w, from);
    await define(w, to);
    exitCli(w);
    await define(w, from);
    assertResumed(w, from, original);
  });

  test(`#839 困ること2: ${from} から ${to} へ切り替えた途中でアプリを開き直しても、戻すと元の会話を再開する`, async t => {
    const w = world(t);
    const original = await bootAs(w, from);
    await define(w, to);
    exitCli(w);
    const next = world(t, { directory: w.directory, panes: w.panes });
    await define(next, to);
    await define(next, from);
    assertResumed(next, from, original);
  });
}

test('#839 困ること2: 切り替え先の設定だけを変えて失敗を繰り返し、異常になったあとで戻しても、元の会話を再開する', async t => {
  const w = world(t);
  const original = await bootAs(w, 'claude');
  await define(w, 'codex');
  for (const role of ['変更1', '変更2', '変更3', '変更4']) { exitCli(w); await w.runtime.tick(); await define(w, 'codex', role); }
  for (let i = 0; i < 4; i++) { exitCli(w); await w.runtime.tick(); }
  assert.equal(w.view().status, 'error');
  await define(w, 'claude');
  assertResumed(w, 'claude', original);
});

test('#839 困ること2: 停止している間にエンジンを切り替えて失敗し、戻しても、元の会話を再開する', async t => {
  const w = world(t);
  const original = await bootAs(w, 'claude');
  await w.runtime.stop('one');
  await define(w, 'codex');
  await w.runtime.resume('one');
  exitCli(w);
  await define(w, 'claude');
  await w.runtime.tick();
  assertResumed(w, 'claude', original);
});

test('#839: 切り替える前の会話は記録にだけ残し、画面への通知と states() には出さない', async t => {
  const w = world(t);
  const original = await bootAs(w, 'claude');
  await define(w, 'codex');
  assert.deepEqual(stored(w).previousConversation, { engine: 'claude', conversationId: original.conversationId, cwd: fs.realpathSync(w.directory) });
  assert.equal('previousConversation' in w.view(), false);
});

test('#839: 終了の指示を送る直前には、切り替える前の会話が保存されている', async t => {
  const w = world(t);
  const original = await bootAs(w, 'claude');
  let atSignal;
  const push = w.state.signals.push.bind(w.state.signals);
  w.state.signals.push = value => { atSignal ??= stored(w).previousConversation?.conversationId; return push(value); };
  await define(w, 'codex');
  assert.equal(atSignal, original.conversationId);
});

test('#839: 切り替える前の会話を保存できないときは、AI を終了せず、失敗にも数えない。保存できるようになれば切り替える', async t => {
  const w = world(t);
  const original = await bootAs(w, 'claude');
  const save = w.files.save;
  w.files.save = value => { if (value.previousConversation) throw new Error('disk full'); return save(value); };
  await define(w, 'codex');
  assert.deepEqual(w.state.signals, []);
  assert.equal(w.view().failures, 0);
  assertOriginal(w, original);
  w.files.save = save;
  await w.runtime.tick();
  assert.ok(w.state.signals.length > 0);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
});

for (const visible of [true, false]) {
  test(`#839: 切り替えた AI が 60 秒動き続けたとき、入力欄が${visible ? '見えれば、切り替える前の会話を消す' : '見えなければ、切り替える前の会話を残す'}`, async t => {
    const w = world(t);
    w.state.time = 1000;
    const original = await bootAs(w, 'claude');
    await define(w, 'codex');
    runCli(w);
    w.state.snapshot = visible ? screenOf('codex') : { ...screenOf('codex'), lines: [{ text: 'Sign in' }] };
    await w.runtime.tick();
    assert.ok(stored(w).previousConversation, '60 秒より前は残る');
    w.state.time += 61_000;
    await w.runtime.tick();
    assert.equal(stored(w).previousConversation?.conversationId, visible ? undefined : original.conversationId);
  });
}

test('#839: 定義を元のエンジンへ戻して起動し直しを待つ間は、切り替えた AI が動き続けても、切り替える前の会話を消さない', async t => {
  const w = world(t);
  w.state.time = 1000;
  await bootAs(w, 'claude');
  await define(w, 'codex');
  runCli(w);
  w.state.snapshot = { ...screenOf('codex'), externalWaiting: true };
  await define(w, 'claude');
  w.state.snapshot = screenOf('codex');
  w.state.snapshot.lastOutputTime = Infinity; // 起動し直しは、画面の条件で見送られる
  w.state.time += 61_000;
  await w.runtime.tick();
  assert.ok(stored(w).previousConversation);
});

test('#839: 切り替えの途中の記録の会話 ID を、別のエンジンの起動票の会話として使わない', async t => {
  const w = world(t);
  await bootAs(w, 'codex');
  await w.runtime.stop('one');
  await define(w, 'claude');
  await w.runtime.resume('one');
  const claudeToken = w.view().ownerToken;
  const restored = await w.adapter.restore({ ...stored(w), engine: 'codex', conversationId: CONVERSATION, ownerToken: claudeToken });
  assert.notEqual(restored.conversationId, CONVERSATION);
  assert.equal(restored.conversationId, readTicket(w, claudeToken).sessionId);
});

test('#839 困ること3: 終了の指示を送る前の失敗は数えず、AI はそのままで、次の周期でやり直す', async t => {
  const w = world(t);
  const original = await boot(w);
  w.state.hook = async () => { throw new Error('ps failed'); };
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.deepEqual(w.state.signals, []);
  assert.equal(w.view().failures, 0);
  assertOriginal(w, original);
  await w.runtime.tick();
  assert.equal(w.state.written.length, 2);
  assert.equal(w.view().failures, 0);
});

for (const mode of ['exception', 'timeout']) {
  test(`#839 困ること3: 終了の指示を送ったあとに終了を確かめられない（${mode}）失敗は、数えず、次の周期で終了からやり直して1回で起動する`, async t => {
    const w = world(t);
    await boot(w);
    if (mode === 'exception') {
      const push = w.state.signals.push.bind(w.state.signals);
      w.state.signals.push = value => { w.state.hook = async () => { throw new Error('ps failed'); }; w.state.signals.push = push; return push(value); };
    } else { w.state.unkillable = true; w.state.stopTimeout = 20; }
    await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
    assert.ok(w.state.signals.length > 0);
    assert.equal(w.view().failures, 0);
    assert.equal(w.view().reason, 'pane-unconfirmed');
    w.state.unkillable = false;
    await w.runtime.tick();
    assert.equal(w.state.written.length, 2);
    assert.equal(w.view().failures, 0);
    assert.equal(w.view().status, 'running');
  });
}

test('#839 困ること3: 起動の失敗が3回続いたときだけ異常になる', async t => {
  const w = world(t);
  await boot(w);
  w.state.hook = async () => { throw new Error('ps failed'); };
  await w.runtime.reconcile({ agents: [agent('実装', 'codex')], error: '' });
  await w.runtime.tick();
  assert.equal(w.view().failures, 0);
  assert.equal(w.state.written.length, 2);
  for (const failures of [1, 2, 3]) {
    exitCli(w, 'cli-exited'); await w.runtime.tick();
    assert.equal(w.view().failures, failures);
    assert.equal(w.view().status === 'error', failures === 3);
  }
});

// 持ち主を新しい起動へ切り替えたあとに起動へ至らず、tmux の持ち主を元へ戻せない状態を作る。
async function strand(w, engine = 'codex') {
  const original = await boot(w);
  w.state.refuseToken = value => value === original.token;
  w.state.failAfterStop = new Error('write failed');
  await define(w, engine, '変更');
  w.state.refuseToken = null;
  const candidate = w.panes.get('5').residentToken;
  assert.notEqual(candidate, original.token);
  return { original, candidate };
}

test('#839 困ること4: 持ち主を元へ戻せないと新旧の起動票が残り、開き直すと元のペインと会話を引き継ぐ', async t => {
  const w = world(t);
  const { original, candidate } = await strand(w);
  assert.ok(w.launchFiles().some(name => name.endsWith(`-${original.token}.launch`)), '元の起動票');
  assert.ok(w.launchFiles().some(name => name.endsWith(`-${candidate}.launch`)), '新しい起動票');
  assert.equal(readTicket(w, candidate).previousToken, original.token);
  await w.runtime.close();
  const next = world(t, { directory: w.directory, panes: w.panes });
  await define(next, 'claude', '実装');
  assert.equal(next.view().termId, '5', '元のペイン');
  assertResumed(next, 'claude', original);
  assert.equal(next.state.written.length, 1, '入力欄を待たず起動し直す');
  assert.equal(next.state.screens, 0);
  assert.equal(next.launchFiles().length, 1, '残った起動票は消える');
});

test('#839: 持ち主を元へ戻せないときは、新しい起動の資格情報をすぐ失効させる', async t => {
  const w = world(t);
  const revoked = [];
  const access = { available: () => true, issue: ({ file }) => fs.writeFileSync(file, '{}', { mode: 0o600 }), revoke: token => revoked.push(token) };
  const next = world(t, { directory: w.directory, panes: w.panes, paneAccess: access });
  const { original, candidate } = await strand(next);
  assert.ok(revoked.includes(candidate));
  assert.equal(revoked.includes(original.token), false);
  assert.equal(fs.existsSync(ticketPath(next, candidate) + '.access'), false);
});

test('#839: 切り替えの途中でアプリが終了し、新しい起動の結果があれば、新しい方を使って元の起動票を消す', async t => {
  const w = world(t);
  const { original, candidate } = await strand(w);
  fs.writeFileSync(ticketPath(w, candidate) + '.result', JSON.stringify({ token: candidate, exited: true, reason: 'cli-missing' }), { mode: 0o600 });
  const next = world(t, { directory: w.directory, panes: w.panes });
  const restored = await next.adapter.restore({ ...stored(w), ownerToken: original.token });
  assert.equal(restored.token, candidate);
  assert.equal(restored.relaunch, undefined);
  restored.cleanup(); // 片付けは、採用した記録を保存できてから呼び出し側が行う。
  assert.equal(next.launchFiles().length, 1);
  assert.equal(next.launchFiles()[0].endsWith(`-${candidate}.launch`), true);
});

test('#839: 持ち主を次の起動でも元へ戻せなくても、元の起動票で引き継ぎ、両方の起動票を残す', async t => {
  const w = world(t);
  const { original, candidate } = await strand(w);
  const next = world(t, { directory: w.directory, panes: w.panes });
  w.state.refuseToken = () => true;
  const restored = await next.adapter.restore({ ...stored(w) });
  assert.equal(restored.token, original.token);
  assert.equal(restored.relaunch, true);
  assert.equal(w.panes.get('5').residentToken, candidate);
  assert.equal(next.launchFiles().length, 2);
});

test('#839: 次の起動が成功したら、結び付いた起動票だけが消える', async t => {
  const w = world(t);
  const { original } = await strand(w);
  const unrelated = '44444444-4444-4444-8444-444444444444';
  const sample = ticketPath(w, original.token);
  const unrelatedPath = sample.replace(original.token, unrelated);
  fs.writeFileSync(unrelatedPath, JSON.stringify({ id: 'one', token: unrelated, engine: 'claude' }), { mode: 0o600 });
  await w.runtime.tick();
  assert.equal(w.state.written.length, 2);
  assert.deepEqual(w.launchFiles().map(name => name.slice(65, -7)).sort(), [w.view().ownerToken, unrelated].sort());
});

test('#839: 持ち主を新しい起動へ切り替えた直後にアプリが終了し、起動の結果が無ければ、元の起動票でペインと会話を引き継ぐ', async t => {
  const w = world(t);
  const original = await boot(w);
  const held = gate();
  let reopened;
  // 持ち主を切り替えた直後（起動コマンドを書く前）で止め、そのままアプリが終了したことにする。
  w.state.afterStopHook = () => {
    const files = new Map(fs.readdirSync(ticketDir(w)).map(name => [name, fs.readFileSync(path.join(ticketDir(w), name))]));
    reopened = { files, token: w.panes.get('5').residentToken };
    held.open();
  };
  await define(w, 'codex');
  await held.promise;
  await w.runtime.close();
  for (const name of fs.readdirSync(ticketDir(w))) fs.rmSync(path.join(ticketDir(w), name), { force: true });
  for (const [name, content] of reopened.files) fs.writeFileSync(path.join(ticketDir(w), name), content, { mode: 0o600 });
  w.panes.get('5').residentToken = reopened.token;
  const next = world(t, { directory: w.directory, panes: w.panes });
  await define(next, 'claude');
  assert.equal(next.view().termId, '5');
  assertResumed(next, 'claude', original);
});

test('#839: 一覧に無いペインの tmux の持ち主が新しい起動票を指していても、見つけて新しいペインを作らない', async t => {
  const w = world(t);
  const { original, candidate } = await strand(w);
  const asked = [];
  const adapter = createResidentAdapter({ dataDirectory: w.directory, files: w.files, listPtys: () => [], getPty: () => undefined,
    locatePane: async ({ token }) => { asked.push(token); return token === candidate ? { termId: '5' } : null; }, send() {} });
  await assert.rejects(adapter.restore(stored(w)), error => error.reason === 'restore-failed' && error.matchedToken === candidate);
  assert.deepEqual(asked, [original.token, candidate]);
});

// ここから #839 のレビュー指摘の回帰テスト。
const codexAgent = (role = '実装') => agent(role, 'codex');
const writePrivate = (file, value) => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
const settled = () => new Promise(resolve => setImmediate(resolve));
// 記録の保存のうち、条件に合うものだけを失敗させる。戻り値を呼ぶと、元に戻す。
function failSaves(w, predicate) {
  const save = w.files.save;
  w.files.save = value => { if (predicate(value)) throw new Error('disk full'); return save(value); };
  return () => { w.files.save = save; };
}
// Claude から Codex へ切り替えて成功させ、控えがある状態にする。
async function switched(t) {
  const w = world(t);
  const original = await boot(w);
  await w.runtime.reconcile({ agents: [codexAgent()], error: '' });
  assert.equal(w.files.read('one').previousConversation.conversationId, original.conversationId);
  return { w, original };
}
const ID = '66666666-6666-4666-8666-666666666666';
const OTHER = '77777777-7777-4777-8777-777777777777';

test('A1: Codex の最初の会話 ID が起動結果にだけある状態で切り替えても、控えに残り、戻すとその会話で起動する', async t => {
  const w = world(t);
  seedCodex(w, ID);
  await w.runtime.reconcile({ agents: [codexAgent()], error: '' });
  const token = w.view().ownerToken;
  writePrivate(ticketPath(w, token) + '.result', { token, pid: 300, exited: false, conversationId: ID }); // 次の生存確認の前
  await w.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(w.files.read('one').previousConversation?.conversationId, ID);
  await w.runtime.reconcile({ agents: [codexAgent()], error: '' });
  assert.equal(readTicket(w, w.view().ownerToken).conversationId, ID);
});

test('A1: 切り替えの準備中に「停止」を保存しても、記録には元のエンジンと会話 ID の組が残る', async t => {
  const w = world(t);
  const original = await boot(w);
  let saved; let stopping;
  w.state.onRestart = () => {
    if (w.state.restarts !== 2) return;
    stopping = w.runtime.stop('one');
    saved = w.files.read('one');
  };
  await w.runtime.reconcile({ agents: [codexAgent()], error: '' });
  await stopping;
  assert.deepEqual([saved.engine, saved.conversationId], ['claude', original.conversationId]);
});

test('A2: 起動コマンドから 60 秒以上たっていても、生存を確かめてから 60 秒動き続けるまで控えを残す', async t => {
  const { w } = await switched(t);
  w.state.snapshot = screenOf('codex');
  runCli(w);
  w.state.time = Date.now() + 120_000;
  const kept = () => !!w.files.read('one').previousConversation;
  await w.runtime.tick(); await settled();
  await w.runtime.tick();
  assert.equal(kept(), true);
  w.state.processes = new Map([[300, { pid: 300, ppid: 1, lstart: 'Fri Dec 18 10:00:00 2026' }]]); // 生存を確かめられない周期で数え直す
  w.state.time += 59_000;
  await w.runtime.tick();
  runCli(w);
  w.state.time += 2_000;
  await w.runtime.tick();
  assert.equal(kept(), true);
  w.state.time += 60_000;
  await w.runtime.tick();
  assert.equal(kept(), false);
});

test('A12: 生存確認が例外で終わった周期があれば、控えを消すまでの 60 秒を数え直す', async t => {
  const { w } = await switched(t);
  w.state.snapshot = screenOf('codex');
  runCli(w);
  w.state.time = Date.now() + 120_000;
  const kept = () => !!w.files.read('one').previousConversation;
  await w.runtime.tick(); await settled();
  await w.runtime.tick();
  fs.writeFileSync(ticketPath(w, w.view().ownerToken) + '.result', '{', { mode: 0o600 }); // 起動結果を一時的に読めない
  w.state.time += 59_000;
  await w.runtime.tick();
  runCli(w);
  w.state.time += 2_000;
  await w.runtime.tick();
  assert.equal(kept(), true, '回復の直後は残る');
  w.state.time += 59_000;
  await w.runtime.tick();
  assert.equal(kept(), true);
  w.state.time += 1_000;
  await w.runtime.tick();
  assert.equal(kept(), false);
});

test('A2: 元の会話を一時的に読めないときは、その会話 ID で起動し、控えを残す', { skip: process.getuid?.() === 0 }, async t => {
  const { w, original } = await switched(t);
  const projects = path.join(w.directory, 'claude', 'projects');
  fs.chmodSync(projects, 0o000);
  try { await w.runtime.reconcile({ agents: [agent()], error: '' }); } finally { fs.chmodSync(projects, 0o700); }
  assert.equal(readTicket(w, w.view().ownerToken).conversationId, original.conversationId);
  assert.equal(w.files.read('one').previousConversation?.conversationId, original.conversationId);
});

test('A2: 元の会話が無いときは、新しい会話で起動する', async t => {
  const { w, original } = await switched(t);
  fs.rmSync(path.join(w.directory, 'claude', 'projects'), { recursive: true });
  await w.runtime.reconcile({ agents: [agent()], error: '' });
  const config = readTicket(w, w.view().ownerToken);
  assert.equal(config.conversationId, null);
  assert.notEqual(config.sessionId, original.conversationId);
});

test('A3: 新しい持ち主を記録へ保存できないうちは旧起動票を残し、保存できたら消す', async t => {
  const w = world(t);
  const original = await boot(w);
  const restoreSave = failSaves(w, value => value.ownerToken !== original.token);
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.equal(w.files.read('one').ownerToken, original.token);
  assert.ok(fs.existsSync(ticketPath(w, original.token)));
  // この時点で終了して、ペインが一覧に無くても、新しい起動票から見つけて二重に作らない。
  const next = world(t, { directory: w.directory, panes: new Map() });
  const current = w.panes.get('5').residentToken;
  next.state.locate = token => (token === current ? { termId: '5' } : null);
  const unblock = failSaves(next, () => true);
  await next.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.equal(next.view().reason, 'restore-failed');
  assert.equal(next.state.written.length, 0);
  unblock(); restoreSave();
  await w.runtime.tick();
  assert.equal(w.files.read('one').ownerToken, current);
  assert.equal(w.launchFiles().length, 1);
});

test('A3: 持ち主を元へ戻した直後に終了しても、記録が指す起動票が残り、元のペインを見失わない', async t => {
  const w = world(t);
  const original = await boot(w);
  let block = false;
  failSaves(w, value => block && value.ownerToken === original.token);
  w.state.afterStopHook = () => { block = true; };
  w.state.failAfterStop = new Error('write failed');
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.equal(w.panes.get('5').residentToken, original.token);
  const recorded = w.files.read('one').ownerToken;
  assert.notEqual(recorded, original.token);
  assert.ok(fs.existsSync(ticketPath(w, recorded)), '記録が指す起動票が残っている');
  const next = world(t, { directory: w.directory, panes: new Map() });
  next.state.locate = token => (token === original.token ? { termId: '5' } : null);
  await next.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.equal(next.view().reason, 'restore-failed');
  assert.equal(next.state.written.length, 0);
});

test('A4: 終了の指示の前に作業フォルダの解決が失敗したら、数えずに次の周期でやり直し、A5: 見送りに固定コードを残す', async t => {
  const w = world(t);
  await boot(w);
  const real = fs.realpathSync;
  const mock = t.mock.method(fs, 'realpathSync', (target, ...rest) => {
    if (target === w.directory) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return real(target, ...rest);
  });
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  mock.mock.restore();
  assert.deepEqual(w.state.signals, []);
  assert.deepEqual([w.view().failures, w.view().status, w.view().reason], [0, 'running', '']);
  assert.ok(w.state.deferred.some(args => args[0] === 'restart' && args[3] === 'unknown' && args[4] === 'pre-stop-failed'));
  await w.runtime.tick();
  assert.equal(w.view().definitionHash, definitionHash(agent('変更')));
});

test('A6: 画面の応答が返らなくても、周期の確認は終わり、同じ起動への画面の取得は重ねない', async t => {
  const { w } = await switched(t);
  runCli(w);
  w.state.screenGate = gate();
  const screens = w.state.screens;
  const limit = new Promise((_, reject) => setTimeout(() => reject(new Error('tick blocked')), 3000).unref());
  await Promise.race([w.runtime.tick().then(() => w.runtime.tick()), limit]);
  assert.equal(w.state.screens, screens + 1);
  w.state.screenGate.open();
});

// 持ち主を新しい起動票へ切り替えた直後に終了した状態（記録は元の持ち主のまま）を作る。
async function interrupted(t) {
  const w = world(t);
  const original = await boot(w);
  const token = OTHER;
  const config = { ...readTicket(w, original.token), token, previousToken: original.token };
  const candidate = path.join(w.directory, 'resident-agents', path.basename(ticketPath(w, original.token)).replace(original.token, token));
  writePrivate(candidate, config);
  w.panes.get('5').residentToken = token;
  await w.runtime.close();
  return { w, original, token, candidate, next: () => world(t, { directory: w.directory, panes: w.panes }) };
}

for (const [label, body] of [['壊れている', '{'], ['持ち主が違う', { token: ID }]]) {
  test(`A7: 新しい起動の結果が${label}ときは、元の起動票を消さず、復元を保留する`, async t => {
    const f = await interrupted(t);
    writePrivate(f.candidate + '.result', body);
    const next = f.next();
    await next.runtime.reconcile({ agents: [agent()], error: '' });
    assert.equal(next.view().reason, 'restore-failed');
    assert.ok(fs.existsSync(ticketPath(next, f.original.token)));
    assert.ok(fs.existsSync(ticketPath(next, f.token)));
  });
}

test('A7: 元の起動票を読めないときは「無い」と扱わず、復元を保留する', async t => {
  const f = await interrupted(t);
  fs.chmodSync(ticketPath(f.w, f.original.token), 0o644);
  const next = f.next();
  await next.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(next.view().reason, 'restore-failed');
  assert.equal(next.state.written.length, 0);
  assert.ok(fs.existsSync(ticketPath(next, f.token)));
});

test('A7: 元の起動の結果を検証できないうちは、新しい起動票を消さない', async t => {
  const f = await interrupted(t);
  writePrivate(ticketPath(f.w, f.original.token) + '.result', { token: ID });
  const next = f.next();
  await next.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(next.view().reason, 'restore-failed');
  assert.ok(fs.existsSync(ticketPath(next, f.token)));
});

test('A7: 持ち主を元へ戻せないときは起動票を残し、新しい起動の資格情報を失効させる', async t => {
  const f = await interrupted(t);
  const next = f.next();
  f.w.state.refuseToken = value => value === f.original.token; // ペインは最初の起動が作ったもの。
  await next.adapter.restore(next.files.read('one')); // 起動し直しの成功による片付けを挟まずに確かめる。
  assert.ok(next.state.revoked.includes(f.token));
});

test('A5: 終了の指示の前の準備が失敗したら、状態を変えず、見送りに固定コードを残す', async t => {
  const w = world(t);
  await boot(w);
  const write = w.files.writeInstructions;
  w.files.writeInstructions = () => { throw new Error('disk full'); };
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  w.files.writeInstructions = write;
  assert.deepEqual([w.view().failures, w.view().status, w.view().reason], [0, 'running', '']);
  assert.deepEqual(w.state.deferred.map(args => [args[0], args[3], args[4]]), [['restart', 'unknown', 'pre-stop-failed']]);
});

test('A5: 起動し直しの保存に失敗したら、シグナルを送らず数えず、見送りに固定コードを残す', async t => {
  const w = world(t);
  await boot(w);
  w.state.failLedger = true; // 終了の指示を始めた印を保存できない。
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.deepEqual(w.state.signals, []);
  assert.deepEqual([w.view().failures, w.view().status, w.view().reason], [0, 'running', '']);
  assert.deepEqual(w.state.deferred.map(args => [args[0], args[3], args[4]]), [['restart', 'unknown', 'pre-stop-failed']]);
});

test('A5: 終了の確認をやり直す周期の、終了の指示の前の失敗も、見送りに固定コードを残す', async t => {
  const w = world(t);
  await boot(w);
  w.state.unkillable = true;
  w.state.stopTimeout = 60;
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.equal(w.view().reason, 'pane-unconfirmed');
  w.state.unkillable = false;
  w.state.deferred.length = 0;
  const signals = w.state.signals.length;
  w.files.writeInstructions = () => { throw new Error('disk full'); };
  await w.runtime.tick();
  assert.equal(w.state.signals.length, signals);
  assert.equal(w.view().failures, 0);
  assert.deepEqual(w.state.deferred.map(args => [args[0], args[3], args[4]]), [['restart', 'unknown', 'pre-stop-failed']]);
});

// 停止して、別の newPaneStartupDir のもとで再開する。
async function restartElsewhere(w) {
  await w.runtime.stop('one');
  w.state.startupDir = path.join(w.directory, 'elsewhere');
  fs.mkdirSync(w.state.startupDir, { recursive: true });
  await w.runtime.resume('one');
}
const UNFOUND = '44444444-4444-4444-8444-444444444444';

for (const [from, to] of ENGINES) {
  test(`#839: ${from} の控えがある間は、${to} の会話が見つからず新しい会話にしても、控えのフォルダで開き、戻すと元の会話を再開する`, async t => {
    const w = world(t);
    const original = await bootAs(w, from);
    const cwd = fs.realpathSync(w.directory);
    await define(w, to);
    // 会話の記録が無い（アーカイブした）状態にする。Claude Code は起動の時点の会話 ID の記録を書かなければ無い。
    if (to === 'codex') w.runtime.rememberConversation('one', w.view().ownerToken, UNFOUND);
    await restartElsewhere(w);
    assert.equal(readTicket(w, w.view().ownerToken).conversationId ?? null, null, '新しい会話');
    assert.equal(readTicket(w, w.view().ownerToken).cwd, cwd);
    await define(w, from);
    assertResumed(w, from, original);
    assert.equal(readTicket(w, w.view().ownerToken).cwd, cwd);
  });
}

test('#839: 控えが無いときは、会話が見つからなければ、今までどおり newPaneStartupDir で新しい会話を開く', async t => {
  const w = world(t);
  await w.runtime.reconcile({ agents: [agent('実装', 'codex')], error: '' });
  w.runtime.rememberConversation('one', w.view().ownerToken, UNFOUND);
  await restartElsewhere(w);
  assert.equal(readTicket(w, w.view().ownerToken).cwd, fs.realpathSync(w.state.startupDir));
});

test('#839: 確かめる前に2回続けて切り替えて戻しても、元の会話を再開する', async t => {
  const w = world(t);
  const original = await bootAs(w, 'claude');
  for (const engine of ['codex', 'claude', 'codex', 'claude']) await define(w, engine);
  assertResumed(w, 'claude', original);
});

test('#839: 切り替えたあとにペインが消えても、戻すと元の会話を再開する', async t => {
  const w = world(t);
  const original = await bootAs(w, 'claude');
  await define(w, 'codex');
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  await define(w, 'claude');
  assertResumed(w, 'claude', original);
});

// Codex の最初の会話 ID が、起動結果にだけある状態にする。
async function bootCodexUnrecorded(w) {
  await w.runtime.reconcile({ agents: [agent('実装', 'codex')], error: '' });
  const token = w.view().ownerToken;
  const file = ticketPath(w, token) + '.result';
  const lstart = 'Fri Dec 18 10:00:00 2026';
  const result = JSON.stringify({ token, pid: 300, lstart, exited: false, conversationId: CONVERSATION });
  fs.writeFileSync(file, result, { mode: 0o600 });
  w.state.processes = new Map([[300, { pid: 300, ppid: 1, lstart }], [301, { pid: 301, ppid: 300, lstart }]]);
  seedCodex(w, CONVERSATION);
  assert.equal(w.view().conversationId, null);
  return { file, result, token };
}

for (const [name, body] of [['読み取り', '{'], ['検証', 'null']]) {
  test(`#839: Codex の会話 ID が記録に無いまま起動結果の${name}に失敗したら、終了せず数えず、読めてから切り替える`, async t => {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    fs.writeFileSync(codex.file, body);
    await define(w, 'claude');
    assert.deepEqual(w.state.signals, []);
    assert.deepEqual([w.view().failures, w.view().engine, w.view().ownerToken], [0, 'codex', codex.token]);
    assert.deepEqual(w.state.deferred.map(args => args[4]), ['pre-stop-failed']);
    fs.writeFileSync(codex.file, codex.result);
    await w.runtime.tick();
    assert.equal(w.view().engine, 'claude');
    assert.equal(stored(w).previousConversation.conversationId, CONVERSATION);
    await define(w, 'codex');
    assertResumed(w, 'codex', { conversationId: CONVERSATION });
  });
}

test('#839: 起動結果を読めない間は回数にかかわらず終了せず、読めるようになってから元の会話 ID を控える', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  fs.writeFileSync(codex.file, '{');
  await define(w, 'claude');
  for (let i = 0; i < 12; i++) await w.runtime.tick();
  assert.deepEqual(w.state.signals, []);
  assert.deepEqual([w.view().failures, w.view().engine, w.view().ownerToken], [0, 'codex', codex.token]);
  fs.writeFileSync(codex.file, codex.result);
  await w.runtime.tick();
  assert.equal(w.view().engine, 'claude');
  await define(w, 'codex');
  assertResumed(w, 'codex', { conversationId: CONVERSATION });
});

test('#839: 一度確かめた起動結果が見つからない間は、終了しない', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  fs.writeFileSync(codex.file, JSON.stringify({ token: codex.token, pid: 300, lstart: 'Fri Dec 18 10:00:00 2026', exited: false }));
  await w.runtime.tick();
  fs.rmSync(codex.file);
  await define(w, 'claude');
  for (let i = 0; i < 6; i++) await w.runtime.tick();
  assert.deepEqual(w.state.signals, []);
  assert.equal(w.view().engine, 'codex');
  fs.writeFileSync(codex.file, codex.result, { mode: 0o600 });
  await w.runtime.tick();
  assert.equal(w.view().engine, 'claude');
  assert.equal(stored(w).previousConversation.conversationId, CONVERSATION);
});

for (const [state, breakResult] of [['読めない', file => fs.writeFileSync(file, '{')], ['見つからない', file => fs.rmSync(file)]]) {
  async function waiting(t) {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    // 一度読んでから壊す（会話 ID はまだ書かれていない）。
    fs.writeFileSync(codex.file, JSON.stringify({ token: codex.token, pid: 300, lstart: 'Fri Dec 18 10:00:00 2026', exited: false }));
    await w.runtime.tick();
    breakResult(codex.file);
    await define(w, 'claude');
    await w.runtime.tick();
    assert.deepEqual(w.state.signals, []);
    return { w, codex };
  }
  test(`#839: 起動結果が${state}ために切り替えを待つ間も、停止できる`, async t => {
    const { w } = await waiting(t);
    await w.runtime.stop('one');
    assert.deepEqual([w.view().status, w.view().termId], ['stopped', null]);
  });
  test(`#839: 起動結果が${state}ために切り替えを待つ間も、定義を削除できる`, async t => {
    const { w } = await waiting(t);
    await w.runtime.reconcile({ agents: [], error: '' });
    assert.deepEqual(w.runtime.states(), []);
  });
  test(`#839: 起動結果が${state}ために切り替えを待つ間に元のエンジンへ戻すと、終了せず同じ起動を続ける`, async t => {
    const { w, codex } = await waiting(t);
    await define(w, 'codex');
    await w.runtime.tick();
    await w.runtime.tick();
    assert.deepEqual(w.state.signals, []);
    assert.deepEqual([w.view().engine, w.view().ownerToken, w.view().failures], ['codex', codex.token, 0]);
  });
}

// Codex の最初の会話 ID が起動結果にだけあり、切り替えが画面の条件で待っている状態。
async function waitingForScreen(t) {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  w.state.snapshot = { ...idle(1), externalWaiting: true };
  await define(w, 'claude');
  assert.equal(w.view().engine, 'codex');
  return { w, codex };
}
async function assertKept(w) {
  assert.deepEqual([stored(w).previousConversation?.engine, stored(w).previousConversation?.conversationId], ['codex', CONVERSATION]);
  w.state.snapshot = null;
  await define(w, 'codex');
  assertResumed(w, 'codex', { conversationId: CONVERSATION });
}

test('#839: 切り替えを待つ間にペインが消えても、起動結果にだけある会話 ID を控える（生存確認）', async t => {
  const { w } = await waitingForScreen(t);
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.equal(w.view().engine, 'claude');
  await assertKept(w);
});

test('#839: 切り替えを待つ間にペインが消えても、起動結果にだけある会話 ID を控える（定義の保存）', async t => {
  const { w } = await waitingForScreen(t);
  w.panes.delete('5');
  w.state.snapshot = null;
  await define(w, 'claude', '変更');
  assert.equal(w.view().engine, 'claude');
  await assertKept(w);
});

test('#839: 切り替えを待つ間にアプリを終了し、ペインが消えていても、起動結果にだけある会話 ID を控える', async t => {
  const { w } = await waitingForScreen(t);
  const next = world(t, { directory: w.directory, panes: new Map() });
  await define(next, 'claude');
  await next.runtime.tick();
  assert.equal(next.view().engine, 'claude');
  await assertKept(next);
});

test('#839: 切り替えを待つ間に停止しても、起動結果にだけある会話 ID を控える', async t => {
  const { w } = await waitingForScreen(t);
  await w.runtime.stop('one');
  w.state.snapshot = null;
  await w.runtime.resume('one');
  assert.equal(w.view().engine, 'claude');
  await assertKept(w);
});

test('#839: 消えたペインの会話 ID を保存できない間は起動結果を残し、保存できてから手放す', async t => {
  const { w, codex } = await waitingForScreen(t);
  const save = w.files.save;
  failSaves(w, value => value.conversationId === CONVERSATION);
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.equal(fs.existsSync(codex.file), true);
  assert.equal(w.view().engine, 'codex');
  w.files.save = save;
  await w.runtime.tick();
  await w.runtime.tick();
  await assertKept(w);
});

// 作業フォルダを、アプリのデータフォルダと分けて起動する。
async function bootInFolder(t, engine) {
  const w = world(t);
  const folder = path.join(fs.realpathSync(w.directory), 'work');
  fs.mkdirSync(folder);
  w.state.startupDir = folder;
  await w.runtime.reconcile({ agents: [agent('実装', engine)], error: '' });
  if (engine === 'codex') { w.runtime.rememberConversation('one', w.view().ownerToken, CONVERSATION); seedCodex(w, CONVERSATION); }
  else {
    const dir = path.join(w.directory, 'claude', 'projects', encodeClaudeProjectDirName(folder));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${w.view().conversationId}.jsonl`), '{}\n');
  }
  const original = { token: w.view().ownerToken, conversationId: w.view().conversationId };
  return { w, folder, original };
}
const current = w => readTicket(w, w.view().ownerToken);
function assertResumedIn(w, engine, original, folder) {
  assertResumed(w, engine, original);
  assert.deepEqual([current(w).cwd, current(w).resumeFolder], [folder, folder]);
}

for (const [from, to] of ENGINES) {
  test(`#839: ${from} の控えへ戻す起動は、ペインのフォルダが違っても、控えのフォルダで開く（${to} から）`, async t => {
    const { w, folder, original } = await bootInFolder(t, from);
    await define(w, to);
    exitCli(w);
    w.panes.get('5').cwd = fs.realpathSync(w.directory);
    await define(w, from);
    assertResumedIn(w, from, original, folder);
  });
}

test('#839: 控えへ戻したあと、控えを消す前の起動し直しも控えのフォルダで開く', async t => {
  const { w, folder, original } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  await define(w, 'claude');
  w.panes.get('5').cwd = fs.realpathSync(w.directory);
  await define(w, 'claude', '変更');
  assertResumedIn(w, 'claude', original, folder);
});

test('#839: 控えから戻す起動でない起動し直しは、ペインのフォルダで開く', async t => {
  const { w } = await bootInFolder(t, 'claude');
  w.panes.get('5').cwd = fs.realpathSync(w.directory);
  await define(w, 'claude', '変更');
  assert.deepEqual([current(w).cwd, current(w).resumeFolder], [fs.realpathSync(w.directory), undefined]);
});

test('#839: 控えのフォルダを確かめられない間は、動いている AI を終了せず数えず、確かめられたら戻す', async t => {
  const { w, folder, original } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  const signals = w.state.signals.length;
  const token = w.view().ownerToken;
  fs.renameSync(folder, folder + '-away');
  await define(w, 'claude');
  for (let i = 0; i < 4; i++) await w.runtime.tick();
  assert.equal(w.state.signals.length, signals);
  assert.deepEqual([w.view().failures, w.view().engine, w.view().ownerToken], [0, 'codex', token]);
  assert.equal(stored(w).previousConversation.cwd, folder);
  fs.renameSync(folder + '-away', folder);
  await w.runtime.tick();
  assertResumedIn(w, 'claude', original, folder);
});

async function stoppedWithoutFolder(t) {
  const context = await bootInFolder(t, 'claude');
  const { w, folder } = context;
  await define(w, 'codex');
  await w.runtime.stop('one');
  await define(w, 'claude');
  fs.renameSync(folder, folder + '-away');
  await w.runtime.resume('one');
  return context;
}

test('#839: 残すペインが無い起動で控えのフォルダを確かめられなければ、ホームで開かず起動の失敗に数え、控えを保つ', async t => {
  const { w, folder, original } = await stoppedWithoutFolder(t);
  assert.deepEqual([w.view().failures, w.view().termId], [1, null]);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
  fs.renameSync(folder + '-away', folder);
  await w.runtime.tick();
  assertResumedIn(w, 'claude', original, folder);
});

test('#839: 控えのフォルダが失われたままでも、定義のエンジンの変更・停止・削除で抜けられる', async t => {
  const { w } = await stoppedWithoutFolder(t);
  await w.runtime.stop('one');
  assert.equal(w.view().status, 'stopped');
  await define(w, 'codex');
  await w.runtime.resume('one');
  assert.deepEqual([w.view().engine, w.view().failures, w.view().termId], ['codex', 0, '5']);
  await w.runtime.reconcile({ agents: [], error: '' });
  assert.deepEqual(w.runtime.states(), []);
});

for (const [name, arrange] of [
  ['起動結果がまだ無い', w => bootCodexUnrecorded(w).then(codex => fs.rmSync(codex.file))],
  ['読めた起動結果に会話 ID がまだ無い', w => bootCodexUnrecorded(w).then(codex => fs.writeFileSync(codex.file, JSON.stringify({ token: codex.token, pid: 300, exited: false })))],
  ['会話 ID が記録にある', w => bootCodexUnrecorded(w).then(codex => { w.runtime.rememberConversation('one', codex.token, CONVERSATION); fs.writeFileSync(codex.file, '{'); })],
]) {
  test(`#839: ${name}ときは、見送らずに切り替える`, async t => {
    const w = world(t);
    await arrange(w);
    await define(w, 'claude');
    assert.equal(w.view().engine, 'claude');
    assert.deepEqual(w.state.deferred, []);
  });
}

// 起動結果の状態が続けて変わる場合。観測（ファイルが見えたこと）は、内容の検証の成否と読んだ経路によらず残る。
const NO_ID = token => JSON.stringify({ token, pid: 300, lstart: 'Fri Dec 18 10:00:00 2026', exited: false });

for (const [name, body] of [['解析できない', '{'], ['検証に失敗する', 'null']]) {
  test(`#839: 最初の読み取りで内容が${name}起動結果が次に見つからなくなっても、終了しない`, async t => {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    fs.writeFileSync(codex.file, body);
    await define(w, 'claude');
    fs.rmSync(codex.file);
    for (let i = 0; i < 4; i++) await w.runtime.tick();
    assert.deepEqual(w.state.signals, []);
    assert.deepEqual([w.view().engine, w.view().ownerToken, w.view().failures], ['codex', codex.token, 0]);
    fs.writeFileSync(codex.file, codex.result, { mode: 0o600 });
    await w.runtime.tick();
    assert.equal(w.view().engine, 'claude');
    assert.equal(stored(w).previousConversation.conversationId, CONVERSATION);
  });
}

test('#839: 起動の前の先読みで会話 ID の無い起動結果を読み、終了の直前に見つからなければ、終了しない', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  fs.writeFileSync(codex.file, NO_ID(codex.token));
  w.state.onRestart = () => fs.rmSync(codex.file, { force: true });
  await define(w, 'claude');
  assert.deepEqual(w.state.signals, []);
  assert.deepEqual([w.view().engine, w.view().ownerToken, w.view().failures], ['codex', codex.token, 0]);
});

test('#839: 起動結果を観測した記録はアプリを開き直すと消え、ファイルが無ければ未作成として切り替える', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  fs.writeFileSync(codex.file, '{');
  await define(w, 'claude');
  fs.rmSync(codex.file);
  const next = world(t, { directory: w.directory, panes: w.panes });
  await define(next, 'claude');
  await next.runtime.tick();
  assert.equal(next.view().engine, 'claude');
});

// 切り替えを画面の条件で待つ間に、起動結果が読めなくなってペインが消える。4 つの経路。
const ROUTES = {
  '周期の手放し': async w => { w.panes.delete('5'); await w.runtime.tick(); await w.runtime.tick(); return w; },
  '定義の保存からの起動': async w => { w.panes.delete('5'); w.state.snapshot = null; await define(w, 'claude', '変更'); return w; },
  '初回の復元': async (w, t) => {
    const next = world(t, { directory: w.directory, panes: new Map() });
    await define(next, 'claude');
    await next.runtime.tick();
    return next;
  },
  '復元の再試行': async (w, t) => {
    const next = world(t, { directory: w.directory, panes: new Map() });
    next.state.locate = () => { throw new Error('tmux is busy'); };
    await define(next, 'claude');
    next.state.locate = null;
    await next.runtime.tick();
    await next.runtime.tick();
    return next;
  },
};
// written は、そのアプリの起動で書いた起動コマンドの数（開き直した側は 0）。
function assertHeld(w, codex, written) {
  assert.deepEqual([stored(w).ownerToken, stored(w).engine, stored(w).conversationId], [codex.token, 'codex', null]);
  assert.equal(fs.existsSync(codex.file), true);
  assert.equal(fs.existsSync(codex.file.replace(/\.result$/, '')), true);
  assert.equal(w.state.written.length, written, '次の AI は起動しない');
}

for (const [route, go] of Object.entries(ROUTES)) {
  test(`#839: 消えたペインの起動結果を読めない間は手放さず、読めてから会話 ID を控える（${route}）`, async t => {
    const { w, codex } = await waitingForScreen(t);
    fs.writeFileSync(codex.file, '{');
    const x = await go(w, t);
    assertHeld(x, codex, x === w ? 1 : 0);
    assert.equal(x.view().failures, 0);
    fs.writeFileSync(codex.file, codex.result);
    await x.runtime.tick();
    await x.runtime.tick();
    assert.equal(x.view().engine, 'claude');
    await assertKept(x);
  });

  test(`#839: 消えたペインの会話 ID は、記録へ保存できるまで手放さない（${route}）`, async t => {
    const { w, codex } = await waitingForScreen(t);
    const save = w.files.save;
    failSaves(w, value => value.conversationId === CONVERSATION);
    // 開き直す経路は、保存の関数を作り直すため、記録のファイルへの書き込みも失敗させる。
    const rename = fs.renameSync;
    let failing = true;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (failing && to.endsWith('.json') && fs.readFileSync(from, 'utf8').includes(`"conversationId":"${CONVERSATION}"`)) throw new Error('disk full');
      return rename(from, to);
    });
    const x = await go(w, t);
    assertHeld(x, codex, x === w ? 1 : 0);
    failing = false;
    w.files.save = save;
    await x.runtime.tick();
    await x.runtime.tick();
    assert.equal(x.view().engine, 'claude');
    await assertKept(x);
  });
}

async function heldLostPane(t, route) {
  const { w, codex } = await waitingForScreen(t);
  fs.writeFileSync(codex.file, '{');
  const x = await ROUTES[route](w, t);
  return { x, codex };
}
for (const route of ['周期の手放し', '初回の復元']) {
  test(`#839: 起動結果が読めないまま手放しを待つ間も、停止できる（${route}）`, async t => {
    const { x } = await heldLostPane(t, route);
    await x.runtime.stop('one');
    assert.deepEqual([x.view().status, x.view().termId, stored(x).ownerToken], ['stopped', null, undefined]);
  });
  test(`#839: 起動結果が読めないまま手放しを待つ間も、定義を削除できる（${route}）`, async t => {
    const { x } = await heldLostPane(t, route);
    await x.runtime.reconcile({ agents: [], error: '' });
    assert.deepEqual(x.runtime.states(), []);
  });
  test(`#839: 起動結果が読めないまま手放しを待つ間に元のエンジンへ戻すと、手放して起動する（${route}）`, async t => {
    const { x } = await heldLostPane(t, route);
    x.state.snapshot = null;
    await define(x, 'codex');
    await x.runtime.tick();
    await x.runtime.tick();
    assert.deepEqual([x.view().engine, x.view().status, x.view().termId], ['codex', 'running', '5']);
  });
  test(`#839: 手放しを待つ間に元のエンジンへ戻したとき、起動結果が読めれば元の会話で起動する（${route}）`, async t => {
    const { x, codex } = await heldLostPane(t, route);
    fs.writeFileSync(codex.file, codex.result);
    x.state.snapshot = null;
    await define(x, 'codex');
    await x.runtime.tick();
    assert.equal(current(x).conversationId, CONVERSATION);
  });
}

test('#839: 起動の途中でペインが消えていて会話 ID を回収できなければ、起動票と起動結果を片付けない', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  w.panes.delete('5');
  await assert.rejects(w.adapter.launch({ agent: agent(), agents: [agent()], conversationId: null, token: ID, termId: '5', isCurrent: () => true,
    onPane() {}, canRestart: () => true, beforePaneRelease: () => false }), error => error.residentNotSignaled === true);
  assert.equal(fs.existsSync(codex.file), true);
  assert.equal(w.launchFiles().length, 1);
});

// 切り替えを取り消す前に起動結果を読めなくなっても、動いている AI は起動し直さない。
for (const [name, arrange] of [
  ['切り替えを待つ間に読めなくなる', async (w, codex) => {
    w.state.snapshot = { ...idle(1), externalWaiting: true };
    await define(w, 'claude');
    fs.writeFileSync(codex.file, '{');
    await w.runtime.tick();
  }],
  ['読めなくなったあとに切り替える', async (w, codex) => {
    fs.writeFileSync(codex.file, '{');
    await w.runtime.tick();
    await define(w, 'claude');
  }],
]) {
  test(`#839: ${name}場合も、元のエンジンへ戻すと同じ AI が動き続ける`, async t => {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    await arrange(w, codex);
    w.state.snapshot = null;
    await define(w, 'codex');
    await w.runtime.tick();
    fs.writeFileSync(codex.file, codex.result);
    await w.runtime.tick();
    await w.runtime.tick();
    assert.deepEqual(w.state.signals, []);
    assert.equal(w.state.written.length, 1);
    assert.deepEqual([w.view().engine, w.view().ownerToken, w.view().status], ['codex', codex.token, 'running']);
  });
}

test('#839: 切り替えを伴わない保存し直しは、起動結果を読めない異常から今までどおり起動し直す', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  fs.writeFileSync(codex.file, '{');
  await w.runtime.tick();
  assert.equal(w.view().status, 'error');
  await w.runtime.reconcile({ agents: [codexAgent()], error: '' }, { retryId: 'one' });
  assert.ok(w.state.signals.length > 0);
});

test('#839: 控えのフォルダへ入れない間は、動いている AI を終了せず数えない', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async t => {
  const { w, folder, original } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  const signals = w.state.signals.length;
  const token = w.view().ownerToken;
  fs.chmodSync(folder, 0o600);
  t.after(() => { try { fs.chmodSync(folder, 0o700); } catch { /* 片付け済み。 */ } });
  await define(w, 'claude');
  await w.runtime.tick();
  assert.equal(w.state.signals.length, signals);
  assert.deepEqual([w.view().failures, w.view().engine, w.view().ownerToken], [0, 'codex', token]);
  fs.chmodSync(folder, 0o700);
  await w.runtime.tick();
  assertResumedIn(w, 'claude', original, folder);
});

// 読めた事実は、そのあとのファイルの照会に頼らず残る。
for (const [name, body] of [['解析', '{'], ['検証', 'null']]) {
  test(`#839: 起動結果の${name}に失敗した直後にファイルを照会できなくなっても、観測として残る`, async t => {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    fs.writeFileSync(codex.file, body);
    const lstat = fs.lstatSync;
    const mocked = t.mock.method(fs, 'lstatSync', (file, ...rest) => {
      if (String(file).endsWith('.result')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return lstat(file, ...rest);
    });
    await define(w, 'claude');
    mocked.mock.restore();
    fs.rmSync(codex.file);
    await w.runtime.tick();
    assert.deepEqual(w.state.signals, []);
    assert.deepEqual([w.view().engine, w.view().ownerToken], ['codex', codex.token]);
  });
}

for (const [from, to] of ENGINES) {
  test(`#839: 終了の準備を待つ間に控えのフォルダを使えなくなったら、${to} の AI を終了せず数えない`, async t => {
    const { w, folder, original } = await bootInFolder(t, from);
    await define(w, to);
    const signals = w.state.signals.length;
    const token = w.view().ownerToken;
    w.state.deferred.length = 0;
    w.state.hook = () => fs.renameSync(folder, folder + '-away');
    await define(w, from);
    assert.equal(w.state.signals.length, signals);
    assert.deepEqual([w.view().failures, w.view().engine, w.view().ownerToken], [0, to, token]);
    assert.deepEqual(w.state.deferred.map(args => args[4]), ['pre-stop-failed']);
    fs.renameSync(folder + '-away', folder);
    await w.runtime.tick();
    assertResumedIn(w, from, original, folder);
  });
}

// 会話 ID を記録へ書けない状態にする。戻り値を呼ぶと、書けるようになる。アプリを開き直した側の保存にも効く。
function failConversationWrites(t, id) {
  const rename = fs.renameSync;
  let failing = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (failing && to.endsWith('.json') && fs.readFileSync(from, 'utf8').includes(`"conversationId":"${id}"`)) throw new Error('disk full');
    return rename(from, to);
  });
  return () => { failing = false; };
}

for (const [route, go] of Object.entries(ROUTES)) {
  test(`#839: 会話 ID を保存できないまま元のエンジンへ戻しても、保存できてから手放して元の会話で起動する（${route}）`, async t => {
    const { w, codex } = await waitingForScreen(t);
    const recover = failConversationWrites(t, CONVERSATION);
    const x = await go(w, t);
    x.state.snapshot = null;
    await define(x, 'codex');
    await x.runtime.tick();
    assert.equal(stored(x).ownerToken, codex.token, '保存できるまで手放さない');
    assert.equal(fs.existsSync(codex.file), true);
    recover();
    await x.runtime.tick();
    await x.runtime.tick();
    assertResumed(x, 'codex', { conversationId: CONVERSATION });
  });
}

// claude から codex へ切り替え、控えのフォルダの確認の直後（起動の途中）にペインが消える。
async function lostWhileLaunching(t, atTop, meanwhile) {
  const context = await bootInFolder(t, 'claude');
  const { w, folder } = context;
  await define(w, 'codex');
  const token = w.view().ownerToken;
  const file = ticketPath(w, token) + '.result';
  writePrivate(file, atTop(token));
  seedCodex(w, ID);
  const realpath = fs.realpathSync;
  const mocked = t.mock.method(fs, 'realpathSync', (target, ...rest) => {
    const result = realpath(target, ...rest);
    if (target === folder) { w.panes.delete('5'); meanwhile?.(token, file); meanwhile = null; } // 照合のたびに呼ばれるため、割り込みは 1 回だけ。
    return result;
  });
  await define(w, 'claude');
  mocked.mock.restore();
  return { ...context, token, file };
}

test('#839: 起動の途中でペインが消えて起動結果を読めなければ、起動票と起動結果を残す', async t => {
  const { w, token, file } = await lostWhileLaunching(t, () => '{');
  assert.equal(stored(w).ownerToken, token);
  assert.equal(fs.existsSync(file), true);
  await w.runtime.tick();
  assert.equal(stored(w).ownerToken, token);
});

test('#839: 起動の途中で消えたペインの会話 ID を保存できなければ、元のエンジンへ戻しても保存してから手放す', async t => {
  let recover;
  const { w, token, file } = await lostWhileLaunching(t, owner => ({ token: owner, pid: 300, exited: false }), (owner, result) => {
    writePrivate(result, { token: owner, pid: 300, exited: false, conversationId: ID });
    recover = failConversationWrites(t, ID);
  });
  await define(w, 'codex');
  await w.runtime.tick();
  assert.equal(stored(w).ownerToken, token);
  assert.equal(fs.existsSync(file), true);
  recover();
  await w.runtime.tick();
  await w.runtime.tick();
  assertResumed(w, 'codex', { conversationId: ID });
});

test('#839: 終了の直前に届いた会話 ID を保存できなければ、AI を終了せず、元のエンジンへ戻したあとのペイン消失でも保存する', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  fs.writeFileSync(codex.file, NO_ID(codex.token));
  let recover;
  w.state.onRestart = () => { w.state.onRestart = null; fs.writeFileSync(codex.file, codex.result); recover = failConversationWrites(t, CONVERSATION); };
  await define(w, 'claude');
  assert.deepEqual(w.state.signals, []);
  await define(w, 'codex');
  recover();
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assertResumed(w, 'codex', { conversationId: CONVERSATION });
});

test('#839: 終了の直前に起動結果を読めず見送った起動は、元のエンジンへ戻したあとのペイン消失でも会話 ID を保存する', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  fs.writeFileSync(codex.file, '{');
  await define(w, 'claude');
  await define(w, 'codex');
  fs.writeFileSync(codex.file, codex.result);
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assertResumed(w, 'codex', { conversationId: CONVERSATION });
});

// claude から codex へ切り替えた起動（元の持ち主を持つ起動票）のペインと起動結果を、アプリを開き直す前後で失う。
async function lostAfterRestart(t, engine) {
  const w = world(t);
  await bootAs(w, 'claude');
  await define(w, 'codex');
  const token = w.view().ownerToken;
  const file = ticketPath(w, token) + '.result';
  writePrivate(file, '{');
  const next = world(t, { directory: w.directory, panes: new Map() });
  next.state.locate = () => { throw new Error('tmux is busy'); };
  await define(next, engine);
  assert.equal(next.view().ownershipPending, true, 'ペインの所在を確かめられない間は保留する');
  fs.writeFileSync(file, JSON.stringify({ token, pid: 300, lstart: 'Fri Dec 18 10:00:00 2026', exited: false }));
  next.state.locate = null;
  return { next, token, file };
}

test('#839: 復元で起動結果を読めなくても、ペインがすべて無ければ停止できる', async t => {
  const w = world(t);
  await bootAs(w, 'claude');
  await define(w, 'codex');
  const file = ticketPath(w, w.view().ownerToken) + '.result';
  writePrivate(file, '{');
  const next = world(t, { directory: w.directory, panes: new Map() });
  await define(next, 'claude');
  assert.equal(next.view().ownershipPending, false);
  assert.equal(next.view().termId, null);
  await next.runtime.stop('one');
  assert.deepEqual([next.view().status, stored(next).ownerToken], ['stopped', undefined]);
});

for (const [name, act, expected] of [
  ['元のエンジンへ戻す', async next => { await define(next, 'codex'); await next.runtime.tick(); }, next => assert.deepEqual([next.view().engine, next.view().status], ['codex', 'running'])],
  ['定義を削除する', next => next.runtime.reconcile({ agents: [], error: '' }), next => assert.deepEqual(next.runtime.states(), [])],
  ['停止する', async next => { await next.runtime.tick(); await next.runtime.stop('one'); }, next => assert.equal(next.view().status, 'stopped')],
]) {
  test(`#839: 復元の再試行までに起動結果とペインが消えても、${name}操作を受け付ける`, async t => {
    const { next } = await lostAfterRestart(t, 'claude');
    await next.runtime.tick();
    assert.equal(next.view().ownershipPending, false);
    await act(next);
    expected(next);
  });
}

test('#839: 会話 ID が記録にあれば、切り替えを待つ間に起動結果が読めなくなっても、画面が空けば切り替える', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  w.runtime.rememberConversation('one', codex.token, CONVERSATION);
  w.state.snapshot = { ...idle(1), externalWaiting: true };
  await define(w, 'claude');
  fs.writeFileSync(codex.file, '{');
  await w.runtime.tick();
  assert.equal(w.view().engine, 'codex');
  w.state.snapshot = null;
  await w.runtime.tick();
  assert.equal(w.view().engine, 'claude');
  assert.equal(stored(w).previousConversation.conversationId, CONVERSATION);
});

// ─── 前のエンジンの終了結果（A26）・消えたペインの会話 ID（A17） ───
const SCREENS = [
  ['画面を取れない', () => null],
  ['応答中', engine => ({ ...screenOf(engine), externalWaiting: true })],
  ['入力欄が空', engine => screenOf(engine)],
];
function showScreen(w, engine, make) {
  const snapshot = make(engine);
  w.state.noScreen = !snapshot;
  w.state.snapshot = snapshot && { ...snapshot, gen: w.state.gen }; // 同じ世代の画面（終了の直前の確認を通る）。
}
function assertStarted(w, engine, original) {
  assertResumed(w, engine, original);
  assert.deepEqual([w.view().failures, w.view().reason, w.view().error], [0, '', '']);
  assert.notEqual(w.view().status, 'error');
}

for (const [from, to] of ENGINES) {
  for (const [screenName, make] of SCREENS) {
    for (const reason of ['cli-missing', 'cli-exited']) {
      test(`#839 A26: ${to} の終了結果（${reason}）が残ったまま定義を ${from} に戻して保存すると、失敗に数えず ${from} を起動する（${screenName}）`, async t => {
        const w = world(t);
        const original = await bootAs(w, from);
        await define(w, to);
        exitCli(w, reason);
        showScreen(w, to, make);
        await define(w, from);
        await w.runtime.tick();
        assertStarted(w, from, original);
      });

      test(`#839 A26: ${to} の終了結果（${reason}）が残ったまま ${from} に戻してアプリを開き直すと、失敗に数えず ${from} を起動する（${screenName}）`, async t => {
        const w = world(t);
        const original = await bootAs(w, from);
        await define(w, to);
        exitCli(w, reason);
        await w.runtime.close();
        const next = world(t, { directory: w.directory, panes: w.panes });
        showScreen(next, to, make);
        await define(next, from);
        await next.runtime.tick();
        assertStarted(next, from, original);
      });
    }
  }
}

// 起動の準備の間（ペインの有無を確かめる前）に旧ペインが消える。作業フォルダを解決した直後にペインを外す。
function loseDuringPreparation(t, w) {
  const realpath = fs.realpathSync;
  let armed = true;
  const restore = () => { fs.realpathSync = realpath; };
  t.after(restore);
  fs.realpathSync = (...args) => {
    const result = realpath(...args);
    if (armed) { armed = false; restore(); w.panes.delete('5'); }
    return result;
  };
}

test('#839 A27: 起動の準備の間に旧ペインが消えたら、その回は作らず数えず、次の周期で控えのフォルダに開く', async t => {
  const { w, folder } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  assert.equal(w.runtime.rememberConversation('one', w.view().ownerToken, ID), true); // 会話の記録は無い
  w.panes.get('5').cwd = fs.realpathSync(w.directory);
  let created = 0;
  const set = w.panes.set.bind(w.panes);
  w.panes.set = (id, pane) => { created++; return set(id, pane); };
  loseDuringPreparation(t, w);
  await define(w, 'codex', '変更');
  assert.deepEqual([created, w.view().termId, w.view().failures, w.view().status], [0, null, 0, 'starting']);
  await w.runtime.tick();
  assert.equal(created, 1);
  assert.equal(readTicket(w, w.view().ownerToken).cwd, folder);
  assert.equal(w.view().failures, 0);
});

test('#839 A27: 切り替えと関係の無い起動し直しで準備の間に旧ペインが消えても、次の周期で同じ会話を起動する', async t => {
  const w = world(t);
  const original = await boot(w);
  loseDuringPreparation(t, w);
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.deepEqual([w.view().termId, w.view().failures], [null, 0]);
  await w.runtime.tick();
  assert.deepEqual([w.view().termId, w.view().status, w.view().conversationId, w.view().failures], ['5', 'running', original.conversationId, 0]);
});

test('#839 A26: いまの定義と同じエンジンの cli-missing は、1回で上限になる', async t => {
  const w = world(t);
  await bootAs(w, 'claude');
  await define(w, 'codex');
  exitCli(w);
  w.state.snapshot = null;
  await w.runtime.tick();
  assert.deepEqual([w.view().failures, w.view().status, w.view().reason], [3, 'error', 'cli-missing']);
});

test('#839 A26: 引き継ぎの途中で閉じ、定義のエンジンを変えて開き直したときも、前のエンジンの終了結果は失敗に数えない', async t => {
  const w = world(t);
  const original = await boot(w);
  w.files.save({ ...stored(w), handoff: { phase: 'summarizing', requestId: ID, previousConversationId: original.conversationId, startedAt: Date.now() } });
  await w.runtime.close();
  exitCli(w);
  const next = world(t, { directory: w.directory, panes: w.panes }, { realAlive: true });
  next.state.noScreen = true;
  await define(next, 'codex');
  await next.runtime.tick();
  assert.deepEqual([next.view().engine, next.view().failures, next.view().reason], ['codex', 0, '']);
  assert.equal(stored(next).previousConversation.conversationId, original.conversationId);
});

for (const [label, gone] of [['ペインがある', false], ['ペインが消えた', true]]) {
  test(`#839 A26: 所有権の復元に失敗している間に定義のエンジンを戻すと、復元後に前のエンジンの失敗回数を持ち越さない（${label}）`, async t => {
    const w = world(t);
    const original = await bootAs(w, 'claude');
    await define(w, 'codex');
    w.files.save({ ...stored(w), failures: 2 });
    const token = w.view().ownerToken;
    await w.runtime.close();
    const panes = gone ? new Map() : w.panes;
    const next = world(t, { directory: w.directory, panes });
    const file = ticketPath(next, token);
    const ticket = fs.readFileSync(file, 'utf8');
    if (gone) next.state.locate = () => { throw new Error('tmux unavailable'); };
    else fs.writeFileSync(file, '{');
    next.state.noScreen = true;
    await define(next, 'claude');
    assert.equal(next.view().ownershipPending, true);
    next.state.locate = null;
    fs.writeFileSync(file, ticket);
    await next.runtime.tick();
    assert.equal(next.view().failures, 0);
    showScreen(next, gone ? 'claude' : 'codex', engine => screenOf(engine)); // 旧 Codex の入力欄が空けば、終了して切り替える。
    await next.runtime.tick();
    assertStarted(next, 'claude', original);
  });
}

// 会話 ID が起動結果にだけあり、保存に失敗したままペインが消え、定義を Codex に戻した状態。
async function revertedUnsaved(t) {
  const { w, codex } = await waitingForScreen(t);
  failSaves(w, value => value.conversationId === CONVERSATION);
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  await define(w, 'codex');
  await w.runtime.tick();
  assert.equal(stored(w).ownerToken, codex.token);
  assert.equal(stored(w).conversationId, null);
  await w.runtime.close();
  return { w, codex };
}

test('#839 A17: 会話 ID を保存できないまま定義を戻してアプリを開き直しても、初回の復元で会話を回収する', async t => {
  const { w } = await revertedUnsaved(t);
  const next = world(t, { directory: w.directory, panes: new Map() });
  await define(next, 'codex');
  await next.runtime.tick();
  assertResumed(next, 'codex', { conversationId: CONVERSATION });
});

test('#839 A17: 会話 ID を保存できないまま定義を戻してアプリを開き直し、復元をやり直しても会話を回収する', async t => {
  const { w, codex } = await revertedUnsaved(t);
  const next = world(t, { directory: w.directory, panes: new Map() });
  next.state.locate = () => { throw new Error('tmux unavailable'); };
  await define(next, 'codex');
  assert.equal(next.view().ownershipPending, true);
  assert.equal(stored(next).ownerToken, codex.token);
  next.state.locate = null;
  await next.runtime.tick();
  await next.runtime.tick();
  assertResumed(next, 'codex', { conversationId: CONVERSATION });
});

test('#839 A17: 開き直したあとも保存できない間は、起動結果を残して待ち、保存できてから同じ会話で起動する', async t => {
  const { w, codex } = await revertedUnsaved(t);
  const next = world(t, { directory: w.directory, panes: new Map() });
  const restoreSave = failSaves(next, value => value.conversationId === CONVERSATION);
  await define(next, 'codex');
  await next.runtime.tick();
  assert.equal(stored(next).ownerToken, codex.token);
  assert.equal(fs.existsSync(codex.file), true);
  restoreSave();
  await next.runtime.tick();
  await next.runtime.tick();
  assertResumed(next, 'codex', { conversationId: CONVERSATION });
});

test('#839 A17: 切り替えと関係なくペインが消えても、起動結果にだけある会話 ID で起動し直す', async t => {
  const w = world(t);
  await bootCodexUnrecorded(w);
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assertResumed(w, 'codex', { conversationId: CONVERSATION });
});

test('#839 A17: 切り替えと関係の無い消失は、起動結果を読めなくても待たせない', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  await w.runtime.tick();
  fs.writeFileSync(codex.file, '{');
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.notEqual(w.view().ownerToken, codex.token);
  assert.equal(w.view().engine, 'codex');
  assert.equal(w.view().termId, '5');
});

// ─── 起動の情報を手放す前の、最新の会話 ID の確認（A17） ───
const OLD = '44444444-4444-4444-8444-444444444444';
const NEW = '55555555-5555-4555-8555-555555555555';
const RECORDS = [['記録に無い', null, false], ['メモリだけに古い ID', OLD, true], ['メモリだけに最新の ID', NEW, true], ['古い ID を保存済み', OLD, false], ['最新の ID を保存済み', NEW, false]];
const RESULTS = ['最新の ID', 'ID なし', 'missing', 'unreadable'];
const PATHS = ['周期の確認', '定義の保存からの起動', '起動の準備の間', '初回の復元', '復元の再試行'];
function writeResult(codex, kind) {
  if (kind === 'missing') { fs.rmSync(codex.file); return; }
  if (kind === 'unreadable') { fs.writeFileSync(codex.file, '{'); return; }
  fs.writeFileSync(codex.file, JSON.stringify({ token: codex.token, pid: 300, lstart: 'Fri Dec 18 10:00:00 2026', exited: false, ...(kind === '最新の ID' ? { conversationId: NEW } : {}) }));
}
// 持ち主が token の間に、最後に保存に成功した会話 ID を控える。
function watchSaved(w, token) {
  const seen = { id: stored(w).conversationId };
  const save = w.files.save;
  w.files.save = value => { const result = save(value); if (value.ownerToken === token) seen.id = value.conversationId; return result; };
  return seen;
}
for (const [recordName, recorded, memoryOnly] of RECORDS) {
  for (const result of RESULTS) {
    for (const switching of [false, true]) {
      for (const route of PATHS) {
        const restarting = route === '初回の復元' || route === '復元の再試行';
        if (restarting && memoryOnly) continue; // 開き直すとメモリの値は残らない（記録に無い場合と同じ）。
        test(`#839 A17 表: ${recordName} × 起動結果 ${result} × ${switching ? '切り替え中' : '同じエンジン'} × ${route}`, async t => {
          const w = world(t);
          const codex = await bootCodexUnrecorded(w);
          seedCodex(w, OLD); seedCodex(w, NEW);
          const engine = switching ? 'claude' : 'codex';
          if (switching) {
            w.state.snapshot = { ...screenOf('codex'), externalWaiting: true };
            await define(w, 'claude');
          }
          const allow = memoryOnly ? failSaves(w, value => value.conversationId === recorded) : () => {};
          if (recorded) assert.equal(w.runtime.rememberConversation('one', codex.token, recorded), true);
          allow();
          writeResult(codex, result);
          w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
          let target = w;
          let seen;
          if (restarting) {
            await w.runtime.close();
            target = world(t, { directory: w.directory, panes: new Map() });
            seen = watchSaved(target, codex.token);
            if (route === '復元の再試行') target.state.locate = () => { throw new Error('tmux unavailable'); };
            await define(target, engine);
            if (route === '復元の再試行') {
              assert.equal(stored(target).ownerToken, codex.token);
              target.state.locate = null;
              await target.runtime.tick();
            }
          } else {
            seen = watchSaved(w, codex.token);
            if (route === '起動の準備の間') {
              loseDuringPreparation(t, w);
              await define(w, engine, '変更');
              // 起動結果を読めない切り替えは、終了の準備へ進まず待つため、ここでペインを失う。
              if (w.panes.has('5')) { w.panes.delete('5'); await w.runtime.tick(); }
            } else {
              w.panes.delete('5');
              if (route === '周期の確認') await w.runtime.tick();
              else await define(w, engine, '変更');
            }
          }
          const latest = result === '最新の ID' ? NEW : recorded;
          if (switching && result === 'unreadable' && !recorded) {
            assert.equal(stored(target).ownerToken, codex.token, '手放さず待つ');
            return;
          }
          assert.notEqual(stored(target).ownerToken, codex.token, '手放す');
          assert.equal(seen.id, latest, '手放す前に保存した会話 ID');
        });
      }
    }
  }
}

test('#839 A17: 復元でメモリに取り込んだだけの会話 ID は保存済みとみなさず、保存できるまで手放さない', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  await w.runtime.close();
  const next = world(t, { directory: w.directory, panes: w.panes });
  next.state.processes = w.state.processes;
  const allow = failSaves(next, value => value.conversationId === CONVERSATION);
  await define(next, 'codex');
  await next.runtime.tick();
  w.panes.delete('5');
  await next.runtime.tick();
  await define(next, 'codex', '変更');
  assert.equal(stored(next).ownerToken, codex.token);
  assert.equal(fs.existsSync(codex.file), true);
  allow();
  await next.runtime.tick();
  await next.runtime.tick();
  assertResumed(next, 'codex', { conversationId: CONVERSATION });
});

test('#839 A17: 停止の前に取り直した会話 ID を、古い起動結果で上書きしない', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  seedCodex(w, NEW);
  await w.runtime.tick();
  w.state.found = NEW;
  w.state.failStops = 1;
  w.state.unkillable = true;
  w.state.stopTimeout = 20;
  await assert.rejects(w.runtime.stop('one'));
  assert.equal(stored(w).conversationId, NEW);
  const seen = watchSaved(w, codex.token);
  w.panes.delete('5');
  await w.runtime.tick();
  assert.notEqual(stored(w).ownerToken, codex.token);
  assert.equal(seen.id, NEW);
});

for (const [label, handoffOf] of [
  ['取りやめた候補', token => ({ discardedTokens: [token] })],
  ['確定していない候補', token => ({ handoff: { phase: 'switching', requestId: ID, previousConversationId: OLD, startedAt: Date.now(), candidateToken: token } })],
]) {
  test(`#839 A17: 引き継ぎの${label}の会話は、ペインが消えても元の会話の ID にしない`, async t => {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    w.runtime.rememberConversation('one', codex.token, OLD);
    seedCodex(w, OLD);
    writeResult(codex, '最新の ID');
    w.files.save({ ...stored(w), ...handoffOf(codex.token) });
    await w.runtime.close();
    const next = world(t, { directory: w.directory, panes: new Map() }, { realAlive: true });
    const seen = watchSaved(next, codex.token);
    await define(next, 'codex');
    assert.notEqual(stored(next).ownerToken, codex.token);
    assert.equal(seen.id, OLD);
  });
}

test('#839 A17: Claude の起動結果にある起動時の ID で、通知で更新した会話 ID を上書きしない', async t => {
  const w = world(t);
  const original = await boot(w);
  const token = w.view().ownerToken;
  writePrivate(ticketPath(w, token) + '.result', { token, pid: 300, exited: false, conversationId: original.conversationId });
  w.seedConversation(NEW);
  const allow = failSaves(w, value => value.conversationId === NEW);
  w.adapter.rememberSession('5', NEW); // 通知は起動票にも書く。記録の保存は失敗する。
  await w.runtime.close();
  allow();
  const next = world(t, { directory: w.directory, panes: new Map() });
  await define(next, 'claude');
  await next.runtime.tick();
  assertResumed(next, 'claude', { conversationId: NEW });
});

// ─── 終了・消失を確かめている間の変化と、停止の前に取り直した会話 ID（A17 表の追加の列・A32） ───
// Codex の会話 ID（CONVERSATION）が記録に保存された状態。
async function bootCodexRecorded(w) {
  const codex = await bootCodexUnrecorded(w);
  await w.runtime.tick();
  assert.equal(stored(w).conversationId, CONVERSATION);
  seedCodex(w, NEW);
  return codex;
}
for (const switching of [false, true]) {
  for (const route of ['周期の確認', '定義の保存からの起動', '起動の準備の間', '停止の要求', '停止のやり直し']) {
    test(`#839 A17 表: 終了・消失を確かめている間に起動結果の ID が変わる × ${switching ? '切り替え中' : '同じエンジン'} × ${route}`, async t => {
      const w = world(t);
      const codex = await bootCodexRecorded(w);
      const engine = switching ? 'claude' : 'codex';
      if (switching) {
        w.state.snapshot = { ...screenOf('codex'), externalWaiting: true };
        await define(w, 'claude');
      }
      // 画面は空いていて、起動し直せる。
      w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
      const seen = watchSaved(w, codex.token);
      w.state.onStopPane = () => { w.state.onStopPane = null; writeResult(codex, '最新の ID'); };
      if (route === '停止の要求') await w.runtime.stop('one');
      else if (route === '停止のやり直し') {
        w.state.failStops = 1;
        await assert.rejects(w.runtime.stop('one'));
        await w.runtime.tick();
      } else if (route === '起動の準備の間') {
        loseDuringPreparation(t, w);
        await define(w, engine, '変更');
      } else {
        w.panes.delete('5');
        if (route === '周期の確認') await w.runtime.tick();
        else await define(w, engine, '変更');
      }
      assert.notEqual(stored(w).ownerToken, codex.token, '手放す');
      assert.equal(seen.id, NEW, '手放す前に保存した会話 ID');
      // 次の Codex の起動は、最新の会話で始める。
      if (route.startsWith('停止')) await w.runtime.resume('one');
      await w.runtime.tick();
      w.state.snapshot = null;
      if (switching) await define(w, 'codex');
      assertResumed(w, 'codex', { conversationId: NEW });
    });
  }
}

for (const switching of [false, true]) {
  test(`#839 A17 表: 停止で取り直した ID の保存に失敗する × ${switching ? '切り替え中' : '同じエンジン'}: AI は終了し、起動の情報は保存できるまで残す`, async t => {
    const w = world(t);
    const codex = await bootCodexRecorded(w);
    if (switching) {
      w.state.snapshot = { ...screenOf('codex'), externalWaiting: true };
      await define(w, 'claude');
    }
    w.state.found = NEW;
    const allow = failSaves(w, value => value.conversationId === NEW);
    await w.runtime.stop('one');
    await w.runtime.tick();
    assert.equal(w.panes.has('5'), false, '終了は進める');
    assert.equal(stored(w).ownerToken, codex.token);
    assert.equal(stored(w).conversationId, CONVERSATION);
    assert.equal(fs.existsSync(codex.file), true, '起動結果を残す');
    assert.equal(w.adapter.owns('5'), true, '所有を残す');
    assert.equal(w.view().status, 'stopping');
    w.state.found = null;
    allow();
    const seen = watchSaved(w, codex.token);
    await w.runtime.tick();
    assert.equal(stored(w).ownerToken, undefined);
    assert.equal(fs.existsSync(codex.file), false);
    assert.equal(seen.id, NEW);
    assert.equal(stored(w).codexRefresh, undefined);
    await w.runtime.resume('one');
    w.state.snapshot = null;
    if (switching) await define(w, 'codex');
    assertResumed(w, 'codex', { conversationId: NEW });
  });
}

// 停止の前に取り直した ID を保存し、ペインの終了を待っている間にアプリを閉じる。
async function closedWhileStopping(w) {
  const codex = await bootCodexRecorded(w);
  const reached = gate();
  w.state.found = NEW;
  w.state.onStopPane = () => { reached.open(); return new Promise(() => {}); };
  void w.runtime.stop('one');
  await reached.promise;
  w.state.onStopPane = null;
  assert.equal(stored(w).conversationId, NEW);
  assert.deepEqual(stored(w).codexRefresh, { ownerToken: codex.token, staleResultId: CONVERSATION });
  return codex;
}
for (const [label, pane, retryRestore] of [['ペインあり', true, false], ['ペインなし・初回の復元', false, false], ['ペインなし・復元の再試行', false, true]]) {
  test(`#839 A17 表: 停止の途中でアプリを開き直す × ${label}: 取り直した会話 ID を古い起動結果へ戻さない`, async t => {
    const w = world(t);
    const codex = await closedWhileStopping(w);
    const next = world(t, { directory: w.directory, panes: pane ? w.panes : new Map() });
    if (retryRestore) next.state.locate = () => { throw new Error('tmux unavailable'); };
    const seen = watchSaved(next, codex.token);
    await define(next, 'codex');
    if (retryRestore) next.state.locate = null;
    await next.runtime.tick();
    assert.equal(stored(next).ownerToken, undefined);
    assert.equal(seen.id, NEW);
    assert.equal(stored(next).conversationId, NEW);
    await next.runtime.resume('one');
    assertResumed(next, 'codex', { conversationId: NEW });
  });
}

test('#839 A17: 取り直した ID の印は、起動結果が更新されたら消し、そのあとは起動結果に従う', async t => {
  const w = world(t);
  const codex = await closedWhileStopping(w);
  const next = world(t, { directory: w.directory, panes: w.panes });
  next.state.failStops = 1;
  await define(next, 'codex');
  assert.equal(stored(next).conversationId, NEW);
  assert.ok(stored(next).codexRefresh);
  writePrivate(codex.file, { token: codex.token, pid: 300, lstart: 'Fri Dec 18 10:00:00 2026', exited: false, conversationId: OTHER });
  const seen = watchSaved(next, codex.token);
  await next.runtime.tick();
  assert.equal(seen.id, OTHER);
  assert.equal(stored(next).codexRefresh, undefined);
});

// ─── 新しい会話になる起動は、控えのフォルダへ固定しない（A29） ───
for (const gone of [false, true]) {
  test(`#839 A29: 控えの会話が無くなっていたら、控えのフォルダへ固定せずに開く（${gone ? '新しいペイン' : 'いまのペイン'}）`, async t => {
    const { w, folder, original } = await bootInFolder(t, 'claude');
    await define(w, 'codex');
    const other = fs.realpathSync(w.directory);
    fs.rmSync(path.join(w.directory, 'claude', 'projects', encodeClaudeProjectDirName(folder), `${original.conversationId}.jsonl`));
    if (gone) { await w.runtime.stop('one'); await w.runtime.resume('one'); } else w.panes.get('5').cwd = other;
    await define(w, 'claude');
    const ticket = readTicket(w, w.view().ownerToken);
    assert.equal(ticket.engine, 'claude');
    assert.equal(ticket.conversationId, null);
    assert.equal(ticket.resumeFolder, undefined);
    assert.equal(ticket.cwd, gone ? folder : other);
  });
}
test('#839 A29: 控えの会話を一時的に確かめられないだけなら、控えのフォルダへの固定を保つ', { skip: process.getuid?.() === 0 }, async t => {
  const { w, folder, original } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  const projects = path.join(w.directory, 'claude', 'projects');
  fs.chmodSync(projects, 0o000);
  t.after(() => fs.rmSync(w.directory, { recursive: true, force: true }));
  w.panes.get('5').cwd = fs.realpathSync(w.directory);
  await define(w, 'claude');
  const ticket = readTicket(w, w.view().ownerToken);
  fs.chmodSync(projects, 0o700);
  assert.deepEqual([ticket.conversationId, ticket.resumeFolder, ticket.cwd], [original.conversationId, folder, folder]);
});

// ─── 一覧から外れたペインの自動の終了（A35） ───
// Codex の会話 ID が記録に無く、起動結果を読めないまま、切り替えを待っている状態。
async function waitingUnreadable(t) {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  w.state.snapshot = { ...screenOf('codex'), externalWaiting: true };
  await define(w, 'claude');
  writeResult(codex, 'unreadable');
  return { w, codex };
}
function assertNotStopped(w, codex) {
  assert.deepEqual(w.state.stops, [], '終了の指示を送らない');
  assert.equal(stored(w).ownerToken, codex.token);
  assert.equal(fs.existsSync(codex.file), true);
  assert.equal(w.view().failures, 0);
}
for (const route of ['周期の確認', '定義の保存からの起動', '起動の準備の間']) {
  test(`#839 A35: 会話 ID が無く起動結果を読めない切り替え中は、一覧から外れたペインへ終了の指示を送らない（${route}）`, async t => {
    const { w, codex } = await waitingUnreadable(t);
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
    if (route === '起動の準備の間') {
      loseDuringPreparation(t, w);
      await define(w, 'claude', '変更');
      assert.equal(w.panes.has('5'), false);
    } else {
      w.panes.delete('5');
      if (route === '定義の保存からの起動') await define(w, 'claude', '変更');
    }
    for (let i = 0; i < 3; i++) await w.runtime.tick();
    assertNotStopped(w, codex);
    // 読めるようになれば、終了して切り替え、元の会話を控える。
    fs.writeFileSync(codex.file, codex.result);
    await w.runtime.tick();
    await w.runtime.tick();
    assert.deepEqual(w.state.stops, ['5']);
    assert.equal(w.view().engine, 'claude');
    assert.equal(stored(w).previousConversation.conversationId, CONVERSATION);
  });
}

test('#839 A35: 終了の指示の直前に起動結果を読めなくなったら、送らず次の調停へ回す', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  w.state.snapshot = { ...screenOf('codex'), externalWaiting: true };
  await define(w, 'claude');
  w.panes.delete('5');
  w.state.onStopPane = () => { w.state.onStopPane = null; writeResult(codex, 'unreadable'); };
  await w.runtime.tick();
  assertNotStopped(w, codex);
});

for (const [label, leave] of [
  ['停止', w => w.runtime.stop('one')],
  ['定義の削除', w => w.runtime.reconcile({ agents: [], error: '' })],
  ['元のエンジンへの戻し', async w => { await define(w, 'codex'); await w.runtime.tick(); }],
]) {
  test(`#839 A35: 終了の指示を待っている間も、${label}で抜けられる`, async t => {
    const { w, codex } = await waitingUnreadable(t);
    w.panes.delete('5');
    await w.runtime.tick();
    assertNotStopped(w, codex);
    await leave(w);
    assert.deepEqual(w.state.stops, ['5']);
    assert.equal(fs.existsSync(codex.file), false);
  });
}

// ─── 予約した片付け（A36） ───
test('#839 A36: 保存を待つ片付けは、次の起動の準備中に保存が回復しても、あとの起動で採用した起動票を消さない', async t => {
  const w = world(t);
  const original = await boot(w);
  // 起動コマンドの書き込みに失敗して持ち主を元へ戻し、そのあとの記録の保存にも失敗する。
  let allow;
  w.state.afterStopHook = () => { allow = failSaves(w, () => true); };
  w.state.failAfterStop = new Error('write failed');
  await define(w, 'claude', '変更');
  assert.equal(w.view().ownerToken, original.token);
  // 次の起動の準備の間に、保存できるようになる。
  w.state.onRestart = () => { w.state.onRestart = null; allow(); };
  await w.runtime.tick();
  const token = w.view().ownerToken;
  assert.notEqual(token, original.token);
  assert.equal(w.panes.get('5').residentToken, token);
  assert.deepEqual(w.launchFiles().map(name => name.slice(65, -'.launch'.length)), [token], '採用した起動票だけが残る');
  // アプリを開き直しても、同じペインを引き継ぐ。
  await w.runtime.close();
  const next = world(t, { directory: w.directory, panes: w.panes });
  await define(next, 'claude', '変更');
  assert.deepEqual([next.view().termId, next.view().ownerToken, next.view().ownershipPending], ['5', token, false]);
  assert.equal(next.state.restarts, 0);
});

// ─── 回収で会話 ID が変わった回（A37） ───
test('#839 A37: 消えたペインの回収で会話 ID が分かったら、その回は起動せず、次の調停で控えのフォルダに開く', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  const folder = fs.realpathSync(w.directory);
  w.state.startupDir = path.join(w.directory, 'elsewhere');
  fs.mkdirSync(w.state.startupDir);
  writeResult(codex, 'ID なし');
  seedCodex(w, NEW);
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  w.panes.delete('5');
  w.state.onStopPane = () => { w.state.onStopPane = null; writeResult(codex, '最新の ID'); };
  await define(w, 'claude');
  assert.deepEqual([w.view().termId, w.view().failures, w.view().status], [null, 0, 'starting']);
  await w.runtime.tick();
  assert.deepEqual([w.view().termId, w.view().engine, w.view().failures], ['5', 'claude', 0]);
  assert.equal(readTicket(w, w.view().ownerToken).cwd, folder);
  assert.deepEqual(stored(w).previousConversation, { engine: 'codex', conversationId: NEW, cwd: folder });
});

// ─── 旧 AI を終了する直前の関門 ───
// 本体（main.js）の stopPane・控えのある停止・killPaneConfirmed を実物のままつなぐ。tmux への指示と照会、プロセス表とシグナルだけが偽物。
function holdOnTmux(w, { carry = false, present = true } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const kills = []; const signals = [];
  const tmux = { present, onHasPane: null };
  const pane = w.panes.get('5') || {};
  const holder = { active: true, server: { pid: 9, startTime: 1 }, hasPane: async () => { await tmux.onHasPane?.(); return tmux.present; },
    run: async () => { kills.push('%1'); tmux.present = false; }, killPaneConfirmed: TmuxHolder.prototype.killPaneConfirmed };
  Object.assign(pane, { paneId: '%1', pid: SHELL, exit() {}, holder });
  let saved = null;
  const ledger = createResidentPaneStop({ processStartedAt: async () => { if (w.state.failStartedAt) throw new Error('ps failed'); return 'Fri Dec 18 09:00:00 2026'; }, save: records => {
    if (w.state.failLedger || w.state.failLedgerIf?.(records)) throw new Error('disk full');
    saved = JSON.stringify(records);
    writeStopRecords(w.directory, records);
  } });
  const records = readStopRecords(w.directory);
  ledger.load(records);
  if (carry) for (const record of records.panes) ledger.carry(record, restoredStopPane(record, () => holder));
  if (w.panes.has('5')) ledger.track('5', pane);
  w.state.ledger = ledger;
  const table = () => `${SHELL} 1 Fri Dec 18 09:00:00 2026\n${w.state.cli ? `200 ${SHELL} Fri Dec 18 10:00:00 2026\n` : ''}`;
  const context = {
    ptys: w.panes, residentPaneStop: ledger, terminatePtyAndWait, STOP_GUARDED,
    // シグナルだけが偽物。本体が渡す killProcess は、そのまま通す。
    process: { platform: process.platform, kill: (target, signal) => {
      if (w.state.refuseSignals) throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      signals.push([target, signal]); if (!w.state.unkillable) w.state.cli = false;
      const hook = w.state.onSignal; w.state.onSignal = null; hook?.();
    } },
    agentLifecycles: { cancelPending() {} }, agentGenerations: new Map(), listProcessesForRestart: async () => { await w.state.onList?.(); return table(); },
    stopAgentChildren: (pid, deps, options) => stopAgentChildren(pid, { ...deps, platform: 'darwin', ...(w.state.stopNow ? { now: w.state.stopNow } : {}) },
      { ...options, pollIntervalMs: 1, ...(w.state.stopTimeout ? { timeoutMs: w.state.stopTimeout, termGraceMs: 10 } : {}) }),
  };
  const stopper = source.indexOf('function residentChildStopper');
  vm.runInNewContext(source.slice(stopper, source.indexOf('\n}\n', stopper) + 2), context);
  const start = source.indexOf('    stopPane: async');
  w.state.mainStopPane = vm.runInNewContext(`({${source.slice(start, source.indexOf('    send: (channel', start))}})`, context).stopPane;
  w.state.mainConfirmStopped = vm.runInNewContext(`(${source.match(/^ *confirmStopped: (.*),$/m)[1]})`, context);
  return { kills, signals, tmux, ledger, context, saved: () => saved };
}
// 旧 Claude は動いたまま、Codex への切り替えが画面の入力欄を待っている状態。
async function waitingSwitch(t, handoffDeps = null) {
  const w = world(t, null, handoffDeps);
  const original = await boot(w);
  w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
  await define(w, 'codex');
  return { w, original };
}
function assertNotSent(w, held, original, launched) {
  assert.deepEqual([w.state.signals, held.signals, held.kills], [[], [], []], '配下にも tmux にも終了の指示を送らない');
  assert.equal(w.state.cli, true);
  assert.deepEqual(w.state.written, launched, '代わりの AI を起動しない');
  assert.deepEqual([w.view().engine, w.view().ownerToken, w.view().failures], ['claude', original.token, 0]);
}
async function assertSwitched(w, original) {
  for (let i = 0; i < 3 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
  assert.equal(w.view().engine, 'codex');
  assert.equal(w.state.written.length, 2);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
}

for (const route of ['周期の確認', '定義の保存からの起動', '起動の準備の間']) {
  test(`#839: 記録を保存できない間は、一覧から外れた旧 AI を終了せず、保存できたら控えを残して切り替える（${route}）`, async t => {
    const { w, original } = await waitingSwitch(t);
    const launched = [...w.state.written];
    const held = holdOnTmux(w);
    const allow = failSaves(w, () => true);
    w.state.snapshot = null; // 入力欄が空いた。
    if (route === '起動の準備の間') {
      loseDuringPreparation(t, w);
      await define(w, 'codex', '変更');
      assert.equal(w.panes.has('5'), false);
    } else {
      w.panes.delete('5');
      if (route === '定義の保存からの起動') await define(w, 'codex', '変更');
    }
    for (let i = 0; i < 3; i++) await w.runtime.tick();
    assertNotSent(w, held, original, launched);
    allow();
    // 一覧から外れたペインを終了したあとは、新しいペインで起動する。
    await assertSwitched(w, original);
    assert.ok(held.signals.length > 0);
    assert.deepEqual(held.kills, ['%1']);
  });
}

// 引き継ぎの要点を頼んだあと、元の会話を終了する直前まで進める依存。
const handoffDeps = () => ({
  threshold: () => 50, measure: async () => ({ percent: 60, source: 'test' }), requestSummary: async () => 'delivered',
  readSummary: async () => ({ ok: true, text: '要点' }), saveSummary: () => '/tmp/unused.handoff', removeSummaries() {},
  completionSeen: async () => false, deliverText: async () => 'not-sent', humanInput: { mark: () => 0, changedSince: () => false },
  sweepOrphans() {}, pending: { setState() {}, list: () => [], add: () => ({ ok: false }), remove() {} }, retryWait: async () => {},
});
for (const [label, leave] of [['停止', w => w.runtime.stop('one')], ['定義の削除', w => w.runtime.reconcile({ agents: [], error: '' })]]) {
  test(`#839: 記録を保存できなくても、利用者の${label}は一覧から外れた旧 AI を終了する`, async t => {
    const { w } = await waitingSwitch(t);
    const held = holdOnTmux(w);
    w.panes.delete('5');
    failSaves(w, value => !!value.previousConversation || !value.stopped);
    await leave(w);
    assert.ok(held.signals.length > 0);
    assert.deepEqual(held.kills, ['%1']);
  });
}

test('#839: 配下が先に終了し、ペインの終了の照会を待つ間に起動結果を読めなくなったら、kill-pane を送らない', async t => {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  w.state.snapshot = { ...screenOf('codex'), externalWaiting: true };
  await define(w, 'claude');
  const held = holdOnTmux(w);
  w.state.cli = false; // 配下は先に自然終了していて、配下の側では関門を通らない。
  w.panes.delete('5');
  let lookups = 0;
  // 1 回目は停止の入口の照会、2 回目は killPaneConfirmed の最初の照会。
  held.tmux.onHasPane = () => { if (++lookups === 2) writeResult(codex, 'unreadable'); };
  await w.runtime.tick();
  assert.ok(lookups >= 2);
  assert.deepEqual([held.signals, held.kills], [[], []]);
  assert.deepEqual([stored(w).ownerToken, w.view().failures, fs.existsSync(codex.file)], [codex.token, 0, true]);
  fs.writeFileSync(codex.file, codex.result);
  for (let i = 0; i < 3 && w.view().engine !== 'claude'; i++) await w.runtime.tick();
  assert.deepEqual(held.kills, ['%1']);
  assert.equal(stored(w).previousConversation.conversationId, CONVERSATION);
});

// ─── 停止で控えた配下の終了（同じペインで起動し直す前）と、引き継ぎの失敗の数え方 ───
// 「停止」で配下を控えたあと終了を確かめられず、「再開」した状態にする。
async function stopFailedThenResumed(w, { ledgerFails = false } = {}) {
  const held = holdOnTmux(w);
  w.state.failLedger = ledgerFails; // 配下の控えを保存できないまま停止が失敗すると、控えはメモリにだけ残る。
  w.state.refuseSignals = true;
  await assert.rejects(w.runtime.stop('one'));
  w.state.refuseSignals = false;
  assert.equal(held.ledger.hasChildren('5'), true, '配下を控えている');
  await w.runtime.resume('one');
  assert.deepEqual([held.signals, held.kills], [[], []]);
  return held;
}
function watchKept(w) {
  const save = w.files.save; const kept = [];
  w.files.save = value => { const result = save(value); if (value.previousConversation) kept.push(JSON.stringify(value.previousConversation)); return result; };
  return kept;
}

test('#839: 停止で控えた配下がある状態で再開してエンジンを切り替えても、記録を保存できない間は配下へ指示を送らない（通常の切り替え）', async t => {
  const w = world(t);
  const original = await boot(w);
  const held = await stopFailedThenResumed(w);
  w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
  await define(w, 'codex');
  const launched = [...w.state.written];
  const saved = held.saved();
  const allow = failSaves(w, value => !!value.previousConversation);
  w.state.snapshot = null;
  for (let i = 0; i < 3; i++) await w.runtime.tick();
  assertNotSent(w, held, original, launched);
  assert.equal(held.ledger.hasChildren('5'), true, '配下の控えを残す');
  assert.equal(held.saved(), saved, '保存した控えを変えない');
  assert.notEqual(w.view().status, 'error');
  allow();
  const kept = watchKept(w);
  w.state.time = Date.now() + 1;
  for (let i = 0; i < 3 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
  assert.equal(w.view().engine, 'codex');
  assert.ok(held.signals.length > 0);
  assert.equal(held.ledger.hasChildren('5'), false);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
  assert.equal(new Set(kept).size, 1, '関門を同じ回にもう一度通っても、控えは変わらない');
});

test('#839: 停止で控えた配下がある状態で再開し、エンジンを切り替えない起動し直しは、記録を保存できなくても配下の終了を進める', async t => {
  const w = world(t);
  await boot(w);
  const held = await stopFailedThenResumed(w);
  failSaves(w, value => !!value.previousConversation);
  await define(w, 'claude', '変更');
  await w.runtime.tick();
  assert.ok(held.signals.length > 0);
  assert.equal(held.ledger.hasChildren('5'), false);
});

// ─── 控えた配下の終了と、今の AI の終了を、1 回の終了として扱う ───
// 控えた配下がある状態で再開し、Codex への切り替えが入力欄の空きを待っている状態。
async function recordedSwitch(t, deps = null, stopOptions = {}) {
  const w = world(t, null, deps);
  const original = await boot(w);
  const held = await stopFailedThenResumed(w, stopOptions);
  w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
  await define(w, 'codex');
  if (deps?.realAlive) runCli(w); // 生存確認を実物で行う場合は、動いている起動結果を置く。
  w.state.snapshot = null;
  return { w, original, held, launched: [...w.state.written] };
}
// 1 回だけ、プロセス表を待つ間に割り込む。
function duringList(w, action) {
  w.state.onList = () => { w.state.onList = null; return action(); };
}
test('#839: 控えた配下へ指示を送る前、プロセス表を待つ間に定義を戻したら、指示を送らない（通常の切り替え）', async t => {
  const { w, original, held, launched } = await recordedSwitch(t);
  let reverted;
  duringList(w, () => { reverted = define(w, 'claude'); });
  await w.runtime.tick();
  await reverted;
  assert.ok(reverted, '割り込んだ');
  assertNotSent(w, held, original, launched);
  assert.equal(held.ledger.hasChildren('5'), true, '配下の控えを残す');
  assert.notEqual(w.view().status, 'error');
});

test('#839: 控えた配下を終了したあとは、2 回目の保存の確認をせず、同じ回で起動する（保存に失敗するようになっても。通常の切り替え）', async t => {
  const { w, original, held, launched } = await recordedSwitch(t);
  const kept = watchKept(w);
  let allow;
  w.state.onSignal = () => { allow = failSaves(w, value => !!value.previousConversation); };
  await w.runtime.tick();
  assert.ok(held.signals.length > 0);
  assert.equal(w.state.written.length, launched.length + 1, '同じ回で起動する');
  assert.equal(w.view().failures, 0);
  assert.notEqual(w.view().status, 'error');
  allow();
  await w.runtime.tick();
  assert.equal(w.view().engine, 'codex');
  assert.ok(kept.length > 0);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId, '保存した控えは消さない');
});

test('#839: 控えた配下を終了している間に定義を戻したら、失敗に数えず、入力欄を待たず元の会話で起動し直す（通常の切り替え）', async t => {
  const { w, original, held, launched } = await recordedSwitch(t, { realAlive: true });
  let reverted;
  w.state.onSignal = () => {
    exitCli(w, 'cli-exited'); // 終了させた旧 AI の起動結果。元の定義の起動失敗として数えてはいけない。
    w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true }; // 入力欄は現れない。
    reverted = define(w, 'claude');
  };
  await w.runtime.tick();
  await reverted;
  assert.ok(held.signals.length > 0);
  for (let i = 0; i < 3 && w.state.written.length === launched.length; i++) await w.runtime.tick();
  assert.equal(w.state.written.length, launched.length + 1, '入力欄を待たずに起動する');
  assert.deepEqual([w.view().engine, w.view().failures], ['claude', 0]);
  assert.equal(readTicket(w, w.view().ownerToken).conversationId, original.conversationId);
  assert.notEqual(w.view().status, 'error');
});

test('#839: 控えた配下へ指示を送る前にプロセス表を取れなければ、前のペインの終了の未確認にせず、次の周期でやり直す（通常の切り替え）', async t => {
  const { w, original, held, launched } = await recordedSwitch(t);
  duringList(w, () => { throw new Error('ps failed'); });
  await w.runtime.tick();
  assertNotSent(w, held, original, launched);
  assert.equal(held.ledger.hasChildren('5'), true);
  assert.notEqual(w.view().reason, 'pane-unconfirmed');
  await w.runtime.tick();
  assert.equal(w.view().engine, 'codex', '次の調停で切り替える');
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
});

test('#839: 控えた配下が指示の前にすべて自然に終了していれば、今の AI の終了の直前の確認を通して切り替える（通常の切り替え）', async t => {
  const { w, original, held } = await recordedSwitch(t);
  w.state.cli = false;
  for (let i = 0; i < 3 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
  assert.deepEqual(held.signals, []);
  assert.equal(held.ledger.hasChildren('5'), false);
  assert.equal(w.view().engine, 'codex');
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
});

test('#839: 控えた配下へ指示を送る前、プロセス表を待つ間に画面が変わったら、指示を送らず、引き継ぎの失敗にもしない（通常の切り替え）', async t => {
  const { w, original, held, launched } = await recordedSwitch(t);
  duringList(w, () => { w.state.gen++; });
  await w.runtime.tick();
  assert.equal(w.state.onList, null, '割り込んだ');
  assertNotSent(w, held, original, launched);
  assert.equal(held.ledger.hasChildren('5'), true);
});

test('#839: 控えた配下へ指示を送ったあと終了を確かめられなければ、pane-unconfirmed にして失敗に数えず、次は入力欄を待たず終了からやり直す（通常の切り替え）', async t => {
  const { w, original, held, launched } = await recordedSwitch(t);
  duringList(w, () => { w.state.refuseSignals = true; });
  await w.runtime.tick();
  assert.deepEqual(w.state.written, launched);
  assert.equal(w.view().failures, 0);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId, '保存した控えは消さない');
  assert.equal(held.ledger.hasChildren('5'), true);
  w.state.refuseSignals = false;
  w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true }; // 入力欄は現れない。
  for (let i = 0; i < 4 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
  assert.deepEqual([w.view().engine, w.view().failures], ['codex', 0]);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
});

// 控えた配下の終了と今の CLI の終了は 1 回の終了のため、あとの側の確認まで済まなければ、終了を確かめたことにしない。
test('#839: 控えた配下を終了したあと、今の AI の側の終了の確認に失敗したら、起動の失敗に数えず、入力欄を待たず終了からやり直す（通常の切り替え）', async t => {
  const { w, original, held, launched } = await recordedSwitch(t);
  w.state.onSignal = () => { w.state.hook = () => { throw new Error('ps failed'); }; };
  await w.runtime.tick();
  assert.ok(held.signals.length > 0);
  assert.equal(w.state.hook, null, '今の AI の側の確認まで進んだ');
  assert.deepEqual(w.state.written, launched);
  assert.equal(w.view().failures, 0);
  w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true }; // 入力欄は現れない。
  for (let i = 0; i < 4 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
  assert.deepEqual([w.view().engine, w.view().failures], ['codex', 0]);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
});

test('#839: 控えた配下へ指示を送る前、プロセス表を待つ間に控えのフォルダを使えなくなったら、指示を送らない', async t => {
  const { w, folder, original } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  assert.equal(w.view().engine, 'codex');
  w.panes.get('5').cwd = fs.realpathSync(w.directory);
  const held = await stopFailedThenResumed(w);
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen, externalWaiting: true };
  await define(w, 'claude');
  const launched = [...w.state.written];
  const token = w.view().ownerToken;
  duringList(w, () => fs.renameSync(folder, `${folder}-moved`));
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  await w.runtime.tick();
  assert.equal(w.state.onList, null, '割り込んだ');
  assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched], '動いている AI を終了しない');
  assert.equal(w.state.cli, true);
  assert.equal(held.ledger.hasChildren('5'), true);
  assert.deepEqual([w.view().engine, w.view().ownerToken, w.view().failures], ['codex', token, 0]);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
  fs.renameSync(`${folder}-moved`, folder);
  for (let i = 0; i < 3 && w.view().engine !== 'claude'; i++) await w.runtime.tick();
  assertResumedIn(w, 'claude', original, folder);
});

// ─── 指示の前に終わった回は、旧 AI を何も変えずに残す ───
// 本体の residentChildStopper の配線へ、本物のプロセス追跡をつなぐ。画面は、追跡が running の間だけ取れる（本体の requestPaneScreen と同じ）。
const AGENT_START = 'Fri Dec 18 10:00:00 2026';
function trackLifecycle(w, held) {
  const row = (pid, ppid, pgid, lstart) => [pid, { pid, ppid, pgid, tpgid: 200, stat: 'S', lstart }];
  const table = new Map([row(SHELL, 1, SHELL, 'Fri Dec 18 09:00:00 2026'), row(200, SHELL, 200, AGENT_START)]);
  const store = createAgentLifecycleStore({ listProcesses: async () => table, setTimer: () => 0, clearTimer() {} });
  store.initialize('5', 1);
  assert.equal(store.restore('5', 1, SHELL, table, [[200, AGENT_START]]), true);
  held.context.agentLifecycles = store;
  held.context.agentGenerations = new Map([['5', 1]]);
  const tracked = () => store.get('5', 1) === 'running';
  w.state.screenAvailable = tracked;
  return tracked;
}
for (const [cause, interrupt] of [['画面が変わって見送った', w => { w.state.gen++; }], ['プロセス表を取れなかった', () => { throw new Error('ps failed'); }]]) {
  test(`#839: 控えた配下への指示の前に${cause}回は、旧 AI のプロセス追跡を残し、次の調停で切り替える（通常の切り替え）`, async t => {
    const { w, held, launched } = await recordedSwitch(t);
    const tracked = trackLifecycle(w, held);
    duringList(w, () => interrupt(w));
    await w.runtime.tick();
    assert.equal(w.state.onList, null, '割り込んだ');
    assert.deepEqual([held.signals, w.state.written], [[], launched]);
    assert.equal(tracked(), true, '追跡を残す');
    for (let i = 0; i < 3 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
    assert.equal(w.view().engine, 'codex');
    assert.ok(held.signals.length > 0);
    assert.equal(tracked(), false, '指示を送った回は追跡を止める');
  });
}

test(`#839: 配下の控えを保存できなければ、指示を送らず、指示の後の扱いにもせず、保存できたら画面の条件を確かめてから切り替える（通常の切り替え）`, async t => {
  const { w, original, held, launched } = await recordedSwitch(t, null, { ledgerFails: true });
  const tracked = trackLifecycle(w, held);
  await w.runtime.tick();
  assert.deepEqual([held.signals, w.state.written], [[], launched]);
  assert.equal(tracked(), true);
  assert.equal(held.ledger.hasChildren('5'), true);
  assert.notEqual(w.view().status, 'error');
  w.state.failLedger = false;
  w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true }; // 利用者が入力を始めた。
  for (let i = 0; i < 2; i++) await w.runtime.tick();
  assert.deepEqual(held.signals, [], '画面の条件を確かめる');
  w.state.snapshot = null;
  for (let i = 0; i < 3 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
  assert.equal(w.view().engine, 'codex');
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
});

test('#839: 引き継ぎで、起動の準備（起動票の用意）に失敗した回は、今までどおり引き継ぎの失敗として数える', async t => {
  const { w } = await ordinaryHandoff(t);
  w.state.onRestart = () => { throw new Error('staging failed'); };
  await w.runtime.tick();
  assert.deepEqual([stored(w).handoffNotice, stored(w).handoffFailures], ['failed', 1]);
});

test('#839: 利用者の停止では、配下がある場合もペインだけの場合もプロセス追跡を止め、プロセス表を取れない停止では残す', async t => {
  for (const [label, prepare, expected] of [['配下がある', () => {}, false], ['ペインだけ', w => { w.state.cli = false; }, false],
    ['プロセス表を取れない', w => { w.state.onList = () => { throw new Error('ps failed'); }; }, true]]) {
    const w = world(t);
    await boot(w);
    const held = holdOnTmux(w);
    const tracked = trackLifecycle(w, held);
    prepare(w);
    await w.runtime.stop('one').catch(() => {});
    assert.equal(tracked(), expected, label);
  }
});

test('#839: 控えた配下と印は、最初の指示の直前に 1 回の書き込みで保存し、指示の直前に書き直さない', async () => {
  const saved = [];
  const ledger = createResidentPaneStop({ save: records => saved.push(records) });
  ledger.carry({ id: '5', token: 'token', children: [[200, 'Fri Dec 18 10:00:00 2026']] }, { isTmuxPane: true, paneId: '%1', pid: SHELL });
  await ledger.stopRecorded('5', async (pid, startedAt, { onTargets }) => {
    assert.equal(saved.length, 0, '関門より前には書かない');
    ledger.markStarted('5', 'token');
    assert.deepEqual([saved.length, saved[0].marks.map(mark => [mark.token, mark.id, mark.pid]), saved[0].panes[0].children.length], [1, [['token', '5', SHELL]], 1]);
    onTargets();
    assert.equal(saved.length, 1, '指示の直前に書き直さない');
  });
});

// ─── 旧 AI の終了の段階（指示の前・指示のあと未確認・終了確認済み）と、扱い ───

test('#839: 終了の段階・理由・入口の全部の組み合わせの扱い', () => {
  // 1 マスは「立つ印 引き継ぎの扱い」。P=pane-unconfirmed R=起動し直しの印 C=起動の失敗に数える。
  const ENTRANCES = ['switch', 'handoff', 'release'];
  const REASONS = ['cancelled', 'screen', 'gate', 'stop-failed', 'prepare-failed', 'conversation-pending', 'launch-failed'];
  const unconfirmed = ['PR', 'PR rollback', 'PR'];
  const skipped = ['', 'keep', ''];
  const stoppedCancel = ['R', 'R rollback', ''];
  const stoppedFailure = ['RC', 'RC rollback', ''];
  const table = {
    'before-signal': {
      cancelled: skipped, screen: skipped, gate: skipped, 'stop-failed': ['', 'count', ''],
      'prepare-failed': ['', 'count', ''], 'conversation-pending': skipped, 'launch-failed': ['C', 'C count', ''],
    },
    unconfirmed: Object.fromEntries(REASONS.map(reason => [reason, unconfirmed])),
    confirmed: {
      cancelled: stoppedCancel, screen: stoppedCancel, gate: stoppedCancel, 'stop-failed': stoppedFailure,
      'prepare-failed': stoppedFailure, 'conversation-pending': ['', 'count', ''], 'launch-failed': stoppedFailure,
    },
  };
  for (const [stage, rows] of Object.entries(table)) {
    assert.deepEqual(Object.keys(rows).sort(), [...REASONS].sort(), stage);
    for (const reason of REASONS) {
      ENTRANCES.forEach((entrance, index) => {
        const action = decideStop({ stage, reason, entrance });
        const flags = [['P', action.paneUnconfirmed], ['R', action.needsRestart], ['C', action.count]]
          .filter(([, on]) => on).map(([flag]) => flag).join('');
        assert.equal([flags, action.handoff].filter(Boolean).join(' '), rows[reason][index], `${stage} × ${reason} × ${entrance}`);
      });
    }
  }
});

// 本体の restart と restartAgentInTerminal を、そのままつなぐ。プロセス表・シグナル・ペインの書き込みだけが偽物。
function wireMainRestart(w) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const cut = name => { const from = source.indexOf(name); assert.ok(from >= 0, name); return source.slice(from, source.indexOf('\n}\n', from) + 2); };
  const table = () => `${SHELL} 1 Fri Dec 18 09:00:00 2026\n${w.state.cli ? `200 ${SHELL} Fri Dec 18 10:00:00 2026\n` : ''}`;
  const pane = w.panes.get('5');
  pane.pid = SHELL;
  pane.write = data => {
    // 起動コマンドの前に書きかけを消す Ctrl+C は、起動ではないので分けて数える。
    if (data === '\x03') { w.state.clears = (w.state.clears || 0) + 1; return; }
    w.state.written.push(data.replace(/\r$/, '').replace(/^env -u TMUX -u TMUX_PANE /, '')); w.state.cli = true;
  };
  const context = {
    setTimeout, RESIDENT_CLEAR_INPUT_DELAY_MS: 1,
    PANE_REPLAY_WAIT_MS: 30, waitForPaneReplay: require('../utils/windowLifecycle').waitForPaneReplay,
    ptys: w.panes, console, performance, STOP_GUARDED, RESTART_GUARDED: 'guarded', RESTART_HANDOVER_FAILED: 'handover-failed', LOG_PREFIX: '',
    supportsPromptHook: () => false, externalSends: { whenDone: () => null, block: () => () => {} }, notifyLaunchCancelled() {},
    RESTART_SHELL_UNREAD: 'shell-unread', RESTART_MOVE_FAILED: 'move-failed', RESTART_MOVE_UNCONFIRMED: 'move-unconfirmed',
    RESTART_EXPIRED_AFTER_STOP: 'expired-after-stop', AGENT_START_CONFIRM_TIMEOUT_MS: 5,
    RESTART_SHELL_NOT_READY: 'shell-not-ready', SHELL_READY: require('../utils/agentLifecycle').SHELL_READY, paneLaunchGates: new Map(),
    restartAgentOperations: new Map(), restartTrustResponders: new Map(), paneCreationTrustWatchers: new Map(), shellStartupReadiness: new WeakMap(),
    paneLaunchRuns: require('../utils/paneLaunchRun').createPaneLaunchRuns(), createDeadline: require('../utils/paneLaunchRun').createDeadline,
    RESTART_AGENT_MIN_BEFORE_STOP_MS: 10000, RESTART_INPUT_CANCELLED: 'input-cancelled', RESTART_OUT_OF_TIME: 'out-of-time',
    claimPaneRestartSlot: () => ({ slot: null, release() {} }), stagePaneBackgroundWork: () => ({ options: {}, commit() {}, discard() {} }),
    bindHolderBackgroundWork() {}, win: null, conditionalTerminalInput: { markChanged() {} }, ptyShellExecutables: new Map(),
    agentGenerations: { get: () => 1, increment: () => 2 },
    agentLifecycles: { cancelPending() {}, noteInput() {}, initialize: () => 'launch', prepare: async (id, generation, token, pid, command) => ({ status: 'skipped', command }), activate: async () => {}, isCurrent: () => true },
    RESOLVED_TRUST_WINDOW_MS: 0, RESOLVED_READY_GRACE_MS: 0, workPaneMark: () => null, attachTrustAutoResponder: () => ({ dispose() {} }), isTaskPolicyCodexLaunch: () => false, launchInputQuiet: { begin() {} },
    process: { platform: 'darwin', kill: (target, signal) => {
      w.state.signals.push([target, signal]); if (!w.state.unkillable) w.state.cli = false;
      const hook = w.state.onSignal; w.state.onSignal = null; hook?.();
    } },
    listProcessesForRestart: async () => { const hook = w.state.hook; w.state.hook = null; await hook?.(); return table(); },
    stopAgentChildren: (pid, deps) => stopAgentChildren(pid, { ...deps, platform: 'darwin', ...(w.state.stopNow ? { now: w.state.stopNow } : {}) },
      { pollIntervalMs: 1, termGraceMs: 10, timeoutMs: w.state.stopTimeout || 2000 }),
  };
  w.state.mainContext = context;
  vm.createContext(context);
  vm.runInContext(cut('function createPaneAgentLaunch') + cut('async function restartAgentInTerminal'), context);
  const start = source.indexOf('    restart: async (termId');
  w.state.mainRestart = vm.runInContext(`({${source.slice(start, source.indexOf('    stopPane: async', start))}})`, context).restart;
}
// 最初のプロセス表を返す時点で、停止の上限を超えるまで時計を進める。
function jumpClock(w) {
  let offset = 0;
  w.state.stopNow = () => Date.now() + offset;
  const jump = () => { offset += 10 * 60_000; };
  w.state.hook = jump;
  w.state.onList = () => { w.state.onList = null; jump(); };
}
// ふだんの引き継ぎ（定義の変更を待っていない）の要点を頼んだところまで進める。
async function ordinaryHandoff(t, deps = handoffDeps(), prepare = async () => null) {
  const w = world(t, null, deps);
  const original = await boot(w);
  const held = await prepare(w);
  w.state.snapshot = null;
  await w.runtime.tick();
  assert.equal(stored(w).handoff?.phase, 'summarizing');
  return { w, original, held };
}
test('#843: 画面の復元が終わらない回は、常駐の旧 AI を終了せず失敗に数えず、終わった後の周期で切り替える', async t => {
  const { w, original } = await waitingSwitch(t);
  wireMainRestart(w);
  const launched = [...w.state.written];
  const pane = w.panes.get('5');
  pane.replay = { phase: 'capturing' };
  w.state.snapshot = null;
  await w.runtime.tick();
  assertNotSent(w, { signals: [], kills: [] }, original, launched);
  assert.equal(w.state.clears || 0, 0);
  assert.notEqual(w.view().status, 'error');
  pane.replay = null;
  await assertSwitched(w, original);
});

// 本体が常駐アダプターへ渡す復元の待ちを、そのまま動かす。
function wireMainReplayWait(w, waitMs = 30) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const from = source.indexOf('function whenPaneReplayed');
  const context = vm.createContext({ ptys: w.panes, PANE_REPLAY_WAIT_MS: waitMs, waitForPaneReplay: require('../utils/windowLifecycle').waitForPaneReplay });
  vm.runInContext(source.slice(from, source.indexOf('\n}\n', from) + 2), context);
  w.state.waitForReplay = vm.runInContext(`(${source.match(/^ *waitForReplay: (id => .*),$/m)[1]})`, context);
}

test('#843: 画面の復元が終わらない回は、控えた配下への指示も送らず、失敗に数えない', async t => {
  const w = world(t);
  await boot(w);
  wireMainReplayWait(w);
  const stops = [];
  w.state.mainConfirmStopped = async id => { stops.push(id); };
  const pane = w.panes.get('5');
  pane.replay = { phase: 'capturing' };
  await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
  assert.deepEqual([stops, w.state.written.length, w.view().failures], [[], 1, 0]);
  pane.replay = null;
  await w.runtime.tick();
  assert.deepEqual([stops, w.state.written.length], [['5'], 2]);
});

for (const [signaled, code] of [[true, 'pre-stop-failed'], [false, 'guard-deferred']]) {
  test(`#843: 起動し直しが見送りになっても、控えた配下へ指示を${signaled ? '送った回は見送りにせず起動できなかった扱いにする' : '送っていない回は見送る'}`, async t => {
    const w = world(t);
    await boot(w);
    w.state.mainConfirmStopped = async (id, { beforeSignal }) => { if (signaled) beforeSignal(); };
    w.state.mainRestart = async () => 'deferred';
    await w.runtime.reconcile({ agents: [agent('変更')], error: '' });
    assert.deepEqual(w.state.deferred.map(args => args[4]), [code]);
  });
}

const handoffState = w => [stored(w).handoffNotice, stored(w).handoffFailures];
const unhandled = [undefined, undefined];

test('#839: 今の AI の停止が指示の前に false で終わった回は、状態も回数も変えず、次の周期で切り替える（通常の切り替え）', async t => {
  const { w, original } = await waitingSwitch(t);
  wireMainRestart(w);
  const launched = [...w.state.written];
  w.state.snapshot = null;
  jumpClock(w);
  await w.runtime.tick();
  assert.equal(w.state.hook, null, '停止の処理まで進んだ');
  assertNotSent(w, { signals: [], kills: [] }, original, launched);
  assert.notEqual(w.view().status, 'error');
  w.state.stopNow = null;
  await assertSwitched(w, original);
});

for (const [cause, arrange] of [['指示の前に false で終わる', jumpClock], ['プロセス表を取れない', w => { w.state.hook = () => { throw new Error('ps failed'); }; }]]) {
  test(`#839: ふだんの引き継ぎで停止を始められない（${cause}）回は、引き継ぎの失敗に数え、旧 AI はそのまま`, async t => {
    const { w, original } = await ordinaryHandoff(t);
    wireMainRestart(w);
    const launched = [...w.state.written];
    arrange(w);
    await w.runtime.tick();
    assert.equal(w.state.hook, null);
    assert.deepEqual([w.state.signals, w.state.written, w.state.cli], [[], launched, true]);
    assert.deepEqual([stored(w).handoff, ...handoffState(w)], [undefined, 'failed', 1]);
    assert.deepEqual([w.view().ownerToken, w.view().failures], [original.token, 0]);
  });
}

// ─── 一覧から外れたペインの、指示の前の失敗 ───
const UNLISTED_FAILURES = [
  ['控えを保存できない', w => { w.state.failLedger = true; }, w => { w.state.failLedger = false; }],
  ['シェルの起動時刻を取れない', w => { w.state.failStartedAt = true; }, w => { w.state.failStartedAt = false; }],
  ['最初のプロセス表を取れない', w => { w.state.onList = () => { throw new Error('ps failed'); }; }, w => { w.state.onList = null; }],
];
for (const [cause, arrange, recover] of UNLISTED_FAILURES) {
  test(`#839: 一覧から外れた旧 AI の停止が指示の前に失敗した回は、前のペインの終了の未確認にしない（通常の切り替え × ${cause}）`, async t => {
    const { w, original } = await waitingSwitch(t);
    const held = holdOnTmux(w);
    const launched = [...w.state.written];
    w.panes.delete('5');
    arrange(w);
    w.state.snapshot = null;
    await define(w, 'codex', '変更');
    assertNotSent(w, held, original, launched);
    assert.deepEqual([w.view().status, w.view().reason], ['running', '']);
    recover(w);
    for (let i = 0; i < 4 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
    assert.equal(w.view().engine, 'codex');
    assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
  });

  test(`#839: 一覧から外れた旧 AI の停止が指示の前に失敗した回は、状態を変えない（周期の監視 × ${cause}）`, async t => {
    const w = world(t);
    const original = await boot(w);
    const held = holdOnTmux(w);
    const launched = [...w.state.written];
    w.panes.delete('5');
    arrange(w);
    await w.runtime.tick();
    assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
    assert.deepEqual([w.view().status, w.view().reason, w.view().failures, w.view().ownerToken], ['running', '', 0, original.token]);
    recover(w);
    for (let i = 0; i < 4 && w.state.written.length === launched.length; i++) await w.runtime.tick();
    assert.ok(held.signals.length > 0);
    assert.equal(w.state.written.length, launched.length + 1);
  });
}

test('#839: 終了を待つペインが一覧に無い間の起動の準備の失敗は、起動の失敗に数えない', async t => {
  const { w, original } = await waitingSwitch(t);
  const held = holdOnTmux(w);
  w.panes.delete('5');
  w.state.unkillable = true;
  w.state.stopTimeout = 40;
  w.state.snapshot = null;
  await define(w, 'codex', '変更');
  assert.deepEqual([w.view().reason, w.view().failures], ['pane-unconfirmed', 0]);
  const write = w.files.writeInstructions;
  w.files.writeInstructions = () => { throw new Error('disk full'); };
  await w.runtime.tick();
  await w.runtime.tick();
  assert.deepEqual([w.view().reason, w.view().failures], ['pane-unconfirmed', 0]);
  w.files.writeInstructions = write;
  w.state.unkillable = false;
  for (let i = 0; i < 4 && w.view().engine !== 'codex'; i++) await w.runtime.tick();
  assert.deepEqual([w.view().engine, w.view().failures], ['codex', 0]);
  assert.ok(held.signals.length > 0);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
});

// ─── 引き継ぎで、指示のあと終了を確かめられない ───
const STOP_ROUTES = [
  ['今の AI', async () => null, w => wireMainRestart(w)],
  ['控えた配下', w => stopFailedThenResumed(w), () => {}],
  ['一覧から外れたペイン', async () => null, w => { const held = holdOnTmux(w); w.panes.delete('5'); return held; }],
];
for (const [route, prepare, arrange] of STOP_ROUTES) {
  for (const kind of ['例外', '時間切れ']) {
    test(`#839: 引き継ぎで指示のあと終了を確かめられなければ、pane-unconfirmed にして失敗を確定せず、終了からやり直して元の会話へ戻す（${route} × ${kind}）`, async t => {
      const { w, held: recorded } = await ordinaryHandoff(t, handoffDeps(), prepare);
      const held = arrange(w) || recorded;
      const signals = () => [...w.state.signals, ...(held?.signals || [])];
      const launched = [...w.state.written];
      if (kind === '時間切れ') { w.state.unkillable = true; w.state.stopTimeout = 40; } else {
        const fail = () => { throw new Error('ps failed'); };
        w.state.onSignal = () => {
          if (route === '一覧から外れたペイン') { w.state.failTmux = true; held.tmux.onHasPane = () => { if (w.state.failTmux) throw new Error('tmux failed'); }; } else { w.state.hook = fail; w.state.onList = fail; }
        };
      }
      await w.runtime.tick();
      assert.ok(signals().length > 0, '指示を送った');
      assert.deepEqual(w.state.written, launched);
      assert.deepEqual([w.view().status, w.view().reason, w.view().failures], ['error', 'pane-unconfirmed', 0]);
      assert.equal(stored(w).handoff?.rollback, true, '元の会話へ戻す途中');
      assert.deepEqual(handoffState(w), unhandled);
      w.state.unkillable = false; w.state.stopTimeout = 0; w.state.failTmux = false; w.state.hook = null; w.state.onList = null;
      w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true }; // 入力欄は現れない。
      for (let i = 0; i < 6 && stored(w).handoff; i++) await w.runtime.tick();
      assert.equal(stored(w).handoff, undefined);
      assert.equal(w.state.written.length, launched.length + 1, '元の会話を開き直す');
      assert.deepEqual(handoffState(w), ['failed', 1]);
      assert.equal(w.view().failures, 0);
    });
  }
}

test('#839: 一覧から外れた旧 AI の終了を確かめたあとに起動に失敗した引き継ぎは、元の会話へ戻す', async t => {
  const { w } = await ordinaryHandoff(t);
  holdOnTmux(w);
  w.panes.delete('5');
  w.state.onRestart = () => { w.state.onRestart = null; throw new Error('launch failed'); };
  await w.runtime.tick();
  assert.equal(stored(w).handoff?.rollback, true);
  assert.deepEqual(handoffState(w), unhandled);
});

test('#839: 画面が変わっただけの見送りは、同じ引き継ぎを次の調停で進める', async t => {
  const { w } = await ordinaryHandoff(t);
  const written = w.state.written.length;
  w.state.hook = () => { w.state.gen++; };
  await w.runtime.tick();
  assert.equal(stored(w).handoff?.phase, 'summarizing');
  await w.runtime.tick();
  assert.equal(w.state.written.length, written + 1);
  assert.equal(stored(w).handoff?.phase, 'switching');
});


// ─── 定義の変更の反映を待つ間は、引き継ぎを始めない ───

test('#839 A53: エンジンの切り替えを待つ間は、基準を超えても要点を頼まずに切り替え、戻すと元の会話で開き、そのあとで引き継ぎを始める', async t => {
  let requests = 0;
  const w = world(t, null, { ...handoffDeps(), requestSummary: async () => { requests++; return 'delivered'; } });
  const original = await boot(w);
  w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
  await define(w, 'codex');
  w.state.snapshot = null;
  await w.runtime.tick();
  assert.deepEqual([requests, w.view().engine, stored(w).handoff], [0, 'codex', undefined]);
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  await define(w, 'claude');
  w.state.snapshot = null;
  for (let i = 0; i < 3 && w.view().engine !== 'claude'; i++) await w.runtime.tick();
  assert.deepEqual([w.view().engine, w.view().conversationId], ['claude', original.conversationId]);
  await releaseHold(w); // 起動し直しの固定が解けるまで、引き継ぎは始めない（#840）。
  await w.runtime.tick();
  assert.equal(requests, 1, '切り替えのあとは、引き継ぎを始める');
});

test('#839 A53: 元の会話へ戻す途中で閉じ、定義のエンジンを変えて開き直したら、復旧にせず、元の会話を控えて切り替える', async t => {
  const { w, original } = await ordinaryHandoff(t);
  w.state.failAfterStop = new Error('launch failed');
  await w.runtime.tick();
  assert.equal(stored(w).handoff?.rollback, true);
  await w.runtime.close();
  const next = world(t, { directory: w.directory, panes: w.panes }, { ...handoffDeps(), measure: async () => ({ percent: 0, source: 'test' }) });
  await define(next, 'codex');
  for (let i = 0; i < 4; i++) await next.runtime.tick();
  assert.equal(next.view().engine, 'codex');
  assert.deepEqual([stored(next).handoff, ...handoffState(next)], [undefined, ...unhandled]);
  assert.deepEqual([stored(next).previousConversation.engine, stored(next).previousConversation.conversationId], ['claude', original.conversationId]);
});

test('#839 A59: 旧 AI の終了を確かめたあとに起動を取りやめた引き継ぎは、元の会話へ戻す', async t => {
  const { w } = await ordinaryHandoff(t);
  holdOnTmux(w);
  const launched = [...w.state.written];
  loseDuringPreparation(t, w);
  await w.runtime.tick();
  assert.equal(stored(w).handoff?.rollback, true);
  for (let i = 0; i < 4 && stored(w).handoff; i++) await w.runtime.tick();
  assert.equal(w.state.written.length, launched.length + 1, '元の会話を開き直す');
  assert.deepEqual(handoffState(w), ['failed', 1]);
});

// ─── 一覧から外れた旧 AI の、周期の監視などからの終了 ───

for (const route of ['周期の監視', '起動の準備']) {
  test(`#839 A58: 控えのフォルダを使えない間は、一覧から外れた旧 AI へ指示を送らない（${route}）`, async t => {
    const { w, folder, original } = await bootInFolder(t, 'claude');
    await define(w, 'codex');
    w.panes.get('5').cwd = fs.realpathSync(w.directory);
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen, externalWaiting: true };
    await define(w, 'claude');
    const held = holdOnTmux(w);
    const launched = [...w.state.written];
    w.panes.delete('5');
    const move = () => fs.renameSync(folder, `${folder}-moved`);
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
    if (route === '周期の監視') move(); else duringList(w, move);
    // 起動の準備の経路は、生存確認を通さず、定義の保存からの起動で入る。
    if (route === '周期の監視') await w.runtime.tick(); else await define(w, 'claude', '変更');
    assert.ok(!w.state.onList, '割り込んだ');
    for (let i = 0; i < 2; i++) await w.runtime.tick();
    assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
    assert.equal(w.view().failures, 0);
    fs.renameSync(`${folder}-moved`, folder);
    for (let i = 0; i < 4 && w.view().engine !== 'claude'; i++) await w.runtime.tick();
    assert.ok(held.signals.length > 0);
    assert.equal(w.view().conversationId, original.conversationId);
  });
}

for (const [label, gone, failures] of [['動いていた旧 AI を終了できた回は、起動の失敗に数えない', false, 0], ['ペインがもう無く AI が終了していた回は、1 回と数える', true, 1]]) {
  test(`#839 A60: 一覧から外れた${label}`, async t => {
    const w = world(t);
    await boot(w);
    const held = holdOnTmux(w);
    const launched = [...w.state.written];
    w.panes.delete('5');
    if (gone) { held.tmux.present = false; w.state.cli = false; }
    await w.runtime.tick();
    assert.equal(held.kills.length, gone ? 0 : 1);
    assert.equal(w.view().failures, failures);
    assert.equal(w.state.written.length, launched.length + 1);
  });
}

test('#839 A57: 旧 AI の終了を確かめたあと、起動コマンドを書く前の取り消しは、起動の失敗に数えない', async t => {
  const { w, original } = await waitingSwitch(t);
  wireMainRestart(w);
  const launched = [...w.state.written];
  const { prepare } = w.state.mainContext.agentLifecycles;
  w.state.mainContext.agentLifecycles.prepare = async () => ({ status: 'cancelled' });
  w.state.snapshot = null;
  await w.runtime.tick();
  assert.ok(w.state.signals.length > 0);
  assert.deepEqual(w.state.written, launched);
  assert.equal(w.view().failures, 0);
  assert.notEqual(w.view().status, 'error');
  w.state.mainContext.agentLifecycles.prepare = prepare;
  await assertSwitched(w, original);
});

// ─── 指示を送らずに終わった停止で見つけた配下 ───

for (const [cause, interrupt] of [['控えの保存に失敗した', (state, onTargets) => { state.fail = true; onTargets(); }], ['停止の上限を超えた', () => { throw new Error('timeout'); }]]) {
  for (const method of ['stop', 'stopRecorded']) {
    test(`#839 A51: ${cause}ため指示を送らなかった回に見つけた配下は、保存も pending もしない（${method}）`, async () => {
      const state = { fail: false, saved: [] };
      const ledger = createResidentPaneStop({ processStartedAt: async () => 'Fri Dec 18 09:00:00 2026',
        save: records => { if (state.fail) throw new Error('disk full'); state.saved = records.panes.map(pane => pane.children); } });
      const pane = { isTmuxPane: true, paneId: '%1', pid: SHELL, exit() {}, holder: { hasPane: async () => true } };
      // stopRecorded は、前の停止で指示を送った配下を控えている状態から始める。
      const before = method === 'stop' ? [] : [[100, 'a']];
      if (before.length) ledger.carry({ id: '5', token: 'token', children: before }, pane); else ledger.track('5', pane);
      ledger.flush();
      await assert.rejects(ledger[method]('5', async (pid, startedAt, { targets, onTargets }) => { targets.set(200, 'b'); interrupt(state, onTargets); }));
      state.fail = false;
      ledger.flush();
      assert.deepEqual(state.saved, before.length ? [before] : []);
      assert.equal(ledger.pending().length, before.length);
      assert.equal(ledger.hasChildren('5'), true, 'メモリでは追い続ける');
      await assert.rejects(ledger[method]('5', async (pid, startedAt, { onTargets }) => { onTargets(); throw new Error('no answer'); }));
      assert.deepEqual(state.saved, [[...before, [200, 'b']]], '指示を送った回は保存する');
      assert.equal(ledger.pending().length, 1);
    });
  }
}

test('#839: 控えを消す前の起動し直しでも、終了の直前に控えのフォルダを使えなくなったら、指示を送らない', async t => {
  const { w, folder, original } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  exitCli(w);
  await define(w, 'claude');
  assertResumedIn(w, 'claude', original, folder);
  assert.ok(stored(w).previousConversation, '控えはまだ消していない');
  const held = holdOnTmux(w);
  const launched = [...w.state.written];
  w.state.hook = () => fs.renameSync(folder, `${folder}-moved`);
  await define(w, 'claude', '変更');
  assert.equal(w.state.hook, null, '割り込んだ');
  assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
  assert.equal(w.view().failures, 0);
  fs.renameSync(`${folder}-moved`, folder);
  for (let i = 0; i < 3 && w.state.written.length === launched.length; i++) await w.runtime.tick();
  assert.equal(w.state.written.length, launched.length + 1);
  assert.equal(w.view().conversationId, original.conversationId);
});

// ─── 一覧から外れた旧 AI の終わり方ごとの、失敗の数え方 ───

// 旧 AI の起動結果（Codex。会話 ID は記録に無く、結果にだけある）を、終了の記録に書き換える。
const writeExit = (codex, reason) => fs.writeFileSync(codex.file, JSON.stringify({ token: codex.token, exited: true, reason, conversationId: CONVERSATION }));
const ENDINGS = [
  // [最初に気づいた時点の旧 AI, ペインは残っているか, 終了の記録, 失敗回数, 理由]
  ['動いていた', true, null, 0, ''],
  ['起動に失敗して終了していた（ペインは残る）', true, 'cli-missing', 3, 'cli-missing'],
  ['ふつうに終了していた（ペインは残る）', true, 'cli-exited', 1, 'cli-exited'],
  ['起動に失敗して終了していた（ペインも無い）', false, 'cli-missing', 3, 'cli-missing'],
];
for (const [label, present, exit, failures, reason] of ENDINGS) {
  for (const delayed of [false, true]) {
    test(`#839 A60 表: 周期の監視 × ${label} × 会話の保存が${delayed ? '次の周期' : '同じ周期'}`, async t => {
      const w = world(t);
      const codex = await bootCodexUnrecorded(w);
      const held = holdOnTmux(w);
      const launched = w.state.written.length;
      if (exit) { writeExit(codex, exit); w.state.cli = false; }
      if (!present) held.tmux.present = false;
      w.panes.delete('5');
      const recover = delayed ? failConversationWrites(t, CONVERSATION) : () => {};
      await w.runtime.tick();
      if (delayed) {
        await w.runtime.tick();
        assert.equal(w.view().failures, 0, '手放せるまで数えない');
        recover();
        await w.runtime.tick();
      }
      assert.equal(held.kills.length, present ? 1 : 0);
      assert.equal(w.view().failures, failures);
      if (reason === 'cli-missing') assert.deepEqual([w.view().reason, w.state.written.length], [reason, launched], '上限なので起動し直さない');
      else assert.equal(w.state.written.length, launched + 1);
    });
  }
}

for (const [how, alive] of [['配下へのシグナルから', true], ['kill-pane だけ', false]]) {
  test(`#839 A60 表: 起動の準備で終了し会話の保存を待つ回を、周期の監視が引き取っても数えない（${how}）`, async t => {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    const held = holdOnTmux(w);
    w.state.cli = alive;
    const launched = w.state.written.length;
    // 終了の指示を送ったあとで、起動結果に新しい会話 ID が現れ、その保存だけが失敗する。
    const pane = w.panes.get('5');
    const { run } = pane.holder;
    let recover;
    pane.holder.run = async (...args) => { await run(...args); writeResult(codex, '最新の ID'); recover = failConversationWrites(t, NEW); };
    w.panes.delete('5');
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
    await define(w, 'codex', '変更');
    assert.deepEqual([held.signals.length > 0, held.kills.length, w.state.written.length], [alive, 1, launched], '終了して、保存を待つ');
    for (let i = 0; i < 3; i++) await w.runtime.tick();
    assert.deepEqual(w.state.deferred.filter(args => args[0] === 'restart'), [], '終了を確かめたあとの保存待ちは、見送りに記録しない');
    recover();
    await w.runtime.tick();
    assert.deepEqual([w.view().failures, w.state.written.length], [0, launched + 1]);
    assert.deepEqual(w.state.deferred.filter(args => args[0] === 'restart'), []);
  });
}

// ─── 控えの会話へ戻す起動し直しの、起動先とフォルダの確認 ───

const conversationFile = (w, folder, id) => path.join(w.directory, 'claude', 'projects', encodeClaudeProjectDirName(folder), `${id}.jsonl`);
// Claude の控え（作業フォルダ folder）があり、Codex が動いていて、Claude へ戻すのが入力欄を待っている状態。
async function waitingResume(t) {
  const { w, folder, original } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  w.panes.get('5').cwd = fs.realpathSync(w.directory);
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen, externalWaiting: true };
  await define(w, 'claude');
  const held = holdOnTmux(w);
  const launched = [...w.state.written];
  return { w, folder, original, held, launched };
}
for (const route of ['周期の監視', '起動の準備', '今の AI']) {
  test(`#839 A58 表: 控えの会話も控えのフォルダも無ければ、新しい会話にして旧 AI を終了する（${route}）`, async t => {
    const { w, folder, original, held, launched } = await waitingResume(t);
    fs.rmSync(conversationFile(w, folder, original.conversationId));
    fs.renameSync(folder, `${folder}-moved`);
    if (route !== '今の AI') w.panes.delete('5');
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
    if (route === '周期の監視') await w.runtime.tick(); else await define(w, 'claude', '変更');
    for (let i = 0; i < 3 && w.view().engine !== 'claude'; i++) await w.runtime.tick();
    if (route !== '今の AI') assert.deepEqual(held.kills, ['%1']);
    assert.equal(w.state.written.length, launched.length + 1);
    assert.deepEqual([w.view().engine, w.view().failures], ['claude', 0]);
    assert.notEqual(w.view().conversationId, original.conversationId);
    assert.equal(current(w).resumeFolder, undefined);
  });
}

test('#839 A58 表: 新しい会話に決まったあと控えのフォルダが無くなっても、同じ回で旧 AI を終了する', async t => {
  const { w, folder, original, held, launched } = await waitingResume(t);
  fs.rmSync(conversationFile(w, folder, original.conversationId));
  w.panes.delete('5');
  duringList(w, () => fs.renameSync(folder, `${folder}-moved`));
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  await define(w, 'claude', '変更');
  assert.ok(!w.state.onList, '割り込んだ');
  assert.ok(held.signals.length > 0);
  for (let i = 0; i < 2 && w.state.written.length === launched.length; i++) await w.runtime.tick();
  assert.equal(w.state.written.length, launched.length + 1);
});

test('#839 A58 表: 準備で解決した控えのフォルダの実体が待ちの間に無くなったら、記録のパスに入れても指示を送らない', async t => {
  const { w, folder, original, held, launched } = await waitingResume(t);
  const target = `${folder}-target`;
  fs.mkdirSync(target);
  fs.mkdirSync(path.dirname(conversationFile(w, target, original.conversationId)), { recursive: true });
  fs.writeFileSync(conversationFile(w, target, original.conversationId), '{}\n');
  // 控えのパスが、別の実体を指すリンクになった状態にする。
  const realpath = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', (...args) => (args[0] === folder ? target : realpath(...args)));
  w.panes.delete('5');
  duringList(w, () => fs.rmdirSync(target));
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  await define(w, 'claude', '変更');
  assert.ok(!w.state.onList, '割り込んだ');
  assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
  assert.equal(w.view().failures, 0);
});

// ─── 取り消した起動は、一覧から外れた旧 AI を終了しない ───

for (const [route, prepare] of [['ペインの終了', null], ['控えた配下', w => stopFailedThenResumed(w)]]) {
  test(`#839 A62: 終了の照会を待つ間に定義を戻したら、一覧から外れた旧 AI へ指示を送らない（通常の切り替え × ${route}）`, async t => {
    const w = world(t);
    await boot(w);
    let held = prepare && await prepare(w);
    w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
    await define(w, 'codex');
    held ||= holdOnTmux(w);
    const launched = [...w.state.written];
    w.panes.delete('5');
    w.state.snapshot = null;
    let reverted;
    const revert = () => { reverted ||= define(w, 'claude'); };
    if (prepare) duringList(w, revert); else { w.state.cli = false; held.tmux.onHasPane = revert; }
    await define(w, 'codex', '変更');
    await reverted;
    assert.ok(reverted, '割り込んだ');
    assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
    assert.equal(w.view().failures, 0);
  });
}

test('#839 A62: 終了の照会を待つ間に定義を編集したら、一覧から外れた旧 AI へ指示を送らない（引き継ぎ）', async t => {
  const { w } = await ordinaryHandoff(t);
  const held = holdOnTmux(w);
  w.panes.delete('5');
  const launched = [...w.state.written];
  let edited;
  duringList(w, () => { edited = define(w, 'claude', '変更'); w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true }; });
  await w.runtime.tick();
  assert.ok(edited, '割り込んだ');
  assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
  await edited;
  assert.deepEqual([stored(w).handoff, ...handoffState(w)], [undefined, ...unhandled]);
});

// ─── メモリだけで追う配下がある起動し直し ───

test('#839 A63: 控えた配下と印を保存できなければ、定義を戻して開き直しても旧 AI を起動し直さない', async t => {
  const { w, original, held, launched } = await recordedSwitch(t, null, { ledgerFails: true });
  await w.runtime.tick();
  assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
  assert.equal(readStopRecords(w.directory).marks.length, 0);
  w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
  await define(w, 'claude');
  await w.runtime.close();
  const next = world(t, { directory: w.directory, panes: w.panes });
  await define(next, 'claude');
  await next.runtime.tick();
  assert.deepEqual(next.state.written, [], '終了を始めていない旧 AI は起動し直さない');
  assert.equal(next.view().ownerToken, original.token);
});

test('#839 A63: 指示を送らずに終わった停止で見つけた配下は、印が無ければ保存も pending もしない', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-stops-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ledger = createResidentPaneStop({ processStartedAt: async () => 'Fri Dec 18 09:00:00 2026', save: records => writeStopRecords(directory, records) });
  const pane = { isTmuxPane: true, paneId: '%1', pid: SHELL, exit() {}, holder: { hasPane: async () => true } };
  ledger.track('5', pane);
  await assert.rejects(ledger.stop('5', async (pid, startedAt, { targets }) => { targets.set(200, 'b'); throw new Error('timeout'); }));
  assert.equal(await ledger.stopRecorded('5', async () => 'deferred'), 'deferred');
  assert.equal(fs.existsSync(path.join(directory, 'resident-agents', 'stops.json')), false);
  assert.deepEqual(ledger.pending(), []);
});

// ─── 戻す途中でエンジンを変えた引き継ぎ ───

test('#839 A53: 所有権の復元をやり直した周期でも、生存確認の結果より先に復旧を取りやめる', async t => {
  const { w } = await ordinaryHandoff(t);
  w.state.failAfterStop = new Error('launch failed');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.ok(stored(w).handoff?.rollbackToken, '元の会話を開き直した');
  await w.runtime.close();
  const token = stored(w).ownerToken;
  const file = ticketPath(w, token) + '.result';
  fs.writeFileSync(file, '{', { mode: 0o600 });
  const next = world(t, { directory: w.directory, panes: w.panes }, { ...handoffDeps(), measure: async () => ({ percent: 0, source: 'test' }) });
  next.state.snapshot = { ...idle(next.state.gen), externalWaiting: true };
  await define(next, 'codex');
  assert.equal(next.view().ownershipPending, true, '最初の復元は失敗');
  fs.writeFileSync(file, JSON.stringify({ token, pid: 300, lstart: 'Fri Dec 18 10:00:00 2026', exited: false }));
  await next.runtime.tick();
  assert.deepEqual([stored(next).handoff, ...handoffState(next)], [undefined, ...unhandled]);
});

// ─── 控えの会話が別の作業フォルダの会話として見つかる間は待つ ───

// restore() で、控えの会話を同じフォルダから開ける状態へ戻す。
const MISMATCHES = {
  'フォルダの移動': (w, folder, id) => {
    const recorded = conversationFile(w, folder, id);
    const other = conversationFile(w, `${folder}-before`, id);
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.renameSync(recorded, other);
    fs.renameSync(folder, `${folder}-moved`);
    return () => { fs.renameSync(`${folder}-moved`, folder); fs.renameSync(other, recorded); };
  },
  'リンクの向き先の変化': (w, folder) => {
    fs.renameSync(folder, `${folder}-target`);
    fs.symlinkSync(`${folder}-target`, folder);
    return () => { fs.unlinkSync(folder); fs.renameSync(`${folder}-target`, folder); };
  },
};
const MISMATCH_ROUTES = ['今の AI', '控えた配下', '一覧外（周期の監視）', '一覧外（起動の準備）', 'ペイン無し'];
// 控えた配下の経路は、停止で配下を控えてから再開した状態にする。
async function waitingMismatch(t, route) {
  if (route !== '控えた配下') return waitingResume(t);
  const { w, folder, original } = await bootInFolder(t, 'claude');
  await define(w, 'codex');
  const held = await stopFailedThenResumed(w);
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen, externalWaiting: true };
  await define(w, 'claude');
  return { w, folder, original, held, launched: [...w.state.written] };
}
async function driveMismatch(w, held, route) {
  if (route.startsWith('一覧外') || route === 'ペイン無し') w.panes.delete('5');
  if (route === 'ペイン無し') { held.tmux.present = false; w.state.cli = false; }
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  if (route === '一覧外（起動の準備）') await define(w, 'claude', '変更');
  for (let i = 0; i < 4; i++) await w.runtime.tick();
}
for (const [change, apply] of Object.entries(MISMATCHES)) {
  for (const route of MISMATCH_ROUTES) {
    test(`#839 A65 表: ${change} × ${route} は、何も送らず控えを保って待ち、戻せば元の会話を開く`, async t => {
      const { w, folder, original, held, launched } = await waitingMismatch(t, route);
      const restore = apply(w, folder, original.conversationId);
      await driveMismatch(w, held, route);
      assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched], '終了も起動もしない');
      assert.equal(w.view().failures, 0);
      assert.notEqual(w.view().status, 'error');
      assert.equal(stored(w).previousConversation?.conversationId, original.conversationId, '控えを残す');
      restore();
      for (let i = 0; i < 4 && w.view().engine !== 'claude'; i++) await w.runtime.tick();
      assertResumedIn(w, 'claude', original, folder);
    });
  }
  for (const exit of ['停止', 'いま動いているエンジンへの変更']) {
    test(`#839 A65 表: ${change} の待ちは、${exit}で抜けられる`, async t => {
      const { w, folder, original, held, launched } = await waitingResume(t);
      apply(w, folder, original.conversationId);
      await driveMismatch(w, held, '今の AI');
      if (exit === '停止') {
        await w.runtime.stop('one');
        assert.deepEqual([w.view().status, held.kills], ['stopped', ['%1']]);
      } else {
        await define(w, 'codex');
        await w.runtime.tick();
        assert.deepEqual([w.view().engine, w.view().status, held.kills, w.state.written], ['codex', 'running', [], launched]);
      }
    });
  }
}

// ─── 終了の指示の前に、控えか記録を保存できなかった回 ───

//
// どの保存に失敗したか・いつアプリが閉じたか × 経路 × 入口 → 開き直したアプリの扱い。
//   保存の失敗（常駐の記録 = 会話の控え・候補 / stops.json = 印と対象）で閉じた:
//     どの経路・入口でも、指示は 0 件。印も配下も残らず、元の定義へ戻して開き直すと旧 AI をそのまま使う。
//   指示を送ったあと、終了を確かめる前に閉じた:
//     通常の起動し直し・引き継ぎ・周期の監視: 印と配下が残り、元の定義でも旧 AI を起動し直す。
//     利用者の停止: 印は付けず（停止の意図は記録にある）、配下が残る。定義の削除: 記録は消え、配下が残る。
//   kill-pane だけの終了は配下が無いので、印だけが残る。
const ledgerPanes = w => readStopRecords(w.directory).panes.flatMap(pane => pane.children.map(([pid]) => pid));
const marksOf = w => (readStopRecords(w.directory).marks || []).map(mark => mark.token);
const RESTORE_ROUTES = ['今の AI', '控えた配下', '一覧外', 'kill-pane だけ'];
const unlistedRoute = route => route === '一覧外' || route === 'kill-pane だけ';
// 旧 Claude のペインで、経路と入口を作り、終了の直前まで進める。
async function beforeStopping(t, route, entrance) {
  const w = world(t, null, entrance === '引き継ぎ' ? handoffDeps() : null);
  const original = await boot(w);
  let held = null;
  if (route === '控えた配下') held = await stopFailedThenResumed(w);
  if (entrance === '引き継ぎ') {
    w.state.snapshot = null;
    await w.runtime.tick();
    assert.equal(stored(w).handoff?.phase, 'summarizing');
  }
  held ||= holdOnTmux(w);
  const pane = w.panes.get('5');
  if (unlistedRoute(route)) w.panes.delete('5');
  if (route === 'kill-pane だけ') w.state.cli = false;
  w.state.snapshot = null;
  const launched = w.state.written.length;
  const run = async () => {
    if (entrance === '利用者の停止') { await w.runtime.stop('one').catch(() => {}); return; }
    if (entrance === '定義の削除') { await w.runtime.reconcile({ agents: [], error: '' }); return; }
    if (entrance === '通常の起動し直し') await define(w, 'codex');
    // 周期の監視は、定義の保存を経ずに、調停の周期だけで終了へ進む。
    if (entrance === '周期の監視') { w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true }; await define(w, 'codex'); w.state.snapshot = null; }
    for (let i = 0; i < (entrance === '引き継ぎ' ? 3 : 1); i++) await w.runtime.tick();
  };
  return { w, original, held, pane, launched, run };
}
// 指示を送っても終了しない（終了を確かめられない）状態にする。
function stayAlive(w, held, pane, route) {
  w.state.unkillable = true;
  w.state.stopTimeout = 20;
  if (route === 'kill-pane だけ') pane.holder.run = async () => { held.kills.push('%1'); };
}
// 元の定義のまま開き直す。開き直したアプリは、残っている tmux のペインを一覧へ戻す。
async function reopen(t, w, pane, entrance) {
  await w.runtime.close();
  w.panes.set('5', pane);
  const next = world(t, { directory: w.directory, panes: w.panes }, entrance === '引き継ぎ' ? handoffDeps() : null);
  next.state.snapshot = { ...idle(next.state.gen), externalWaiting: true };
  await define(next, 'claude');
  next.state.snapshot = null;
  await next.runtime.tick();
  return next;
}
// 一覧にあるペインは、通常の起動し直しでは定義の保存が終了の入口になる。周期の監視だけが扱うのは、一覧から外れたペイン。
const CASES = [];
for (const route of RESTORE_ROUTES) {
  for (const entrance of ['通常の起動し直し', '引き継ぎ', '周期の監視']) {
    if (entrance === '周期の監視' && !unlistedRoute(route)) continue;
    if (entrance === '引き継ぎ' && route === 'kill-pane だけ') continue; // 引き継ぎは、CLI が動いているときだけ始まる。
    CASES.push([route, entrance]);
  }
}
for (const [route, entrance] of CASES) {
  for (const failure of ['常駐の記録', 'stops.json']) {
    test(`#839 A63・A68 表: ${route} × ${entrance} × ${failure}を保存できない → 指示を送らず、開き直すと旧 AI をそのまま使う`, async t => {
      const { w, original, held, pane, launched, run } = await beforeStopping(t, route, entrance);
      let allow = () => {};
      if (failure === 'stops.json') w.state.failLedger = true;
      else allow = failSaves(w, value => !!(value.handoff?.candidateToken || value.previousConversation));
      await run();
      assert.deepEqual([held.signals, held.kills, w.state.signals, w.state.written.length], [[], [], [], launched]);
      assert.deepEqual([marksOf(w), stored(w).restartToken], [[], undefined]);
      allow();
      w.state.failLedger = false;
      const next = await reopen(t, w, pane, entrance);
      assert.deepEqual(next.state.written, [], '起動し直さない');
      assert.equal(next.view().ownerToken, original.token);
      assert.equal(next.view().failures, 0);
    });
  }
  test(`#839 A63・A68 表: ${route} × ${entrance} × 指示のあと未確認で閉じる → 印と配下が残り、開き直すと起動し直す`, async t => {
    const { w, original, held, pane, run } = await beforeStopping(t, route, entrance);
    stayAlive(w, held, pane, route);
    await run();
    assert.ok(held.signals.length + held.kills.length + w.state.signals.length > 0, '指示を送る');
    assert.deepEqual(marksOf(w), [original.token]);
    if (route === '控えた配下' || route === '一覧外') assert.deepEqual(ledgerPanes(w), [200]);
    if (route === 'kill-pane だけ') assert.deepEqual(ledgerPanes(w), []);
    const next = await reopen(t, w, pane, entrance);
    assert.equal(next.state.written.length, 1, '起動し直す');
    assert.equal(next.view().failures, 0);
    assert.deepEqual(marksOf(next), [], '新しい起動を採用したら印を消す');
  });
}
for (const route of RESTORE_ROUTES) {
  for (const entrance of ['利用者の停止', '定義の削除']) {
    test(`#839 A68 表: ${route} × ${entrance} × 指示のあと未確認で閉じる → 印は付けず、配下は残る`, async t => {
      const { w, held, pane, run } = await beforeStopping(t, route, entrance);
      stayAlive(w, held, pane, route);
      await run();
      assert.deepEqual(marksOf(w), []);
      // 指示のあとで常駐の記録が無くなっても、配下は stops.json だけで戻る。
      w.files.remove('one');
      assert.deepEqual(ledgerPanes(w), route === 'kill-pane だけ' ? [] : [200]);
    });
  }
}
test('#839 A63: tmux のトークンがランタイムの持ち主と違っていても、印は持ち主のトークンで保存する', async t => {
  const { w, original, held, pane, run } = await beforeStopping(t, '一覧外', '通常の起動し直し');
  pane.residentToken = '99999999-9999-4999-8999-999999999999';
  stayAlive(w, held, pane, '一覧外');
  await run();
  assert.deepEqual(marksOf(w), [original.token]);
});
for (const [label, leave] of [['定義の編集', w => define(w, 'claude', '変更')], ['停止', w => w.runtime.stop('one').catch(() => {})]]) {
  test(`#839 A63: 印を保存できなかった引き継ぎを${label}で取りやめても、旧 AI を破棄扱いにしない`, async t => {
    const { w, original, held, run } = await beforeStopping(t, '一覧外', '引き継ぎ');
    w.state.failLedger = true;
    let done;
    held.tmux.onHasPane = async () => {
      if (!stored(w).handoff?.terminatingToken || done) return;
      w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
      done = leave(w);
    };
    await run();
    await done;
    assert.ok(done, '候補を保存したあとで割り込んだ');
    assert.equal((stored(w).discardedTokens || []).includes(original.token), false);
  });
}
test('#839 A63: 未送信の候補だけが残った引き継ぎは、開き直しても旧 AI を動かしたまま取りやめる', async t => {
  const { w, original, held, pane } = await beforeStopping(t, '今の AI', '引き継ぎ');
  // 候補を保存した直後、印を保存する前にアプリが閉じた状態を作る。
  const token = original.token;
  w.files.save({ ...stored(w), handoff: { ...stored(w).handoff, phase: 'switching', candidateToken: OTHER, terminatingToken: token } });
  assert.deepEqual(marksOf(w), []);
  const next = await reopen(t, w, pane, '引き継ぎ');
  assert.deepEqual([next.state.written, held.signals, held.kills], [[], [], []]);
  // 開き直した周期で、次の引き継ぎが要点の依頼から始まってよい。候補は残さない。
  assert.deepEqual([stored(next).handoff?.candidateToken, stored(next).discardedTokens, ...handoffState(next)], [undefined, undefined, ...unhandled]);
  assert.equal(next.view().ownerToken, token);
});
test('#839 A63: 印の項目が無い stops.json と terminatingToken の記録は、終了を始めたものとして起動し直す', async t => {
  const { w, original, pane } = await beforeStopping(t, '今の AI', '引き継ぎ');
  w.files.save({ ...stored(w), handoff: { ...stored(w).handoff, phase: 'switching', candidateToken: OTHER, terminatingToken: original.token } });
  await w.runtime.close();
  writePrivate(path.join(w.directory, 'resident-agents', 'stops.json'), { server: { pid: 9, startTime: 1 }, panes: [], handovers: [] });
  w.panes.set('5', pane);
  const next = world(t, { directory: w.directory, panes: w.panes }, handoffDeps());
  const migrated = [];
  const settle = next.state.ledger.settleLegacy;
  next.state.ledger.settleLegacy = (...args) => { settle(...args); migrated.push(...marksOf(next)); };
  next.state.snapshot = { ...idle(next.state.gen), externalWaiting: true };
  await define(next, 'claude');
  next.state.snapshot = null;
  await next.runtime.tick();
  assert.deepEqual(migrated, [original.token], '印へ移して保存する');
  assert.equal(next.state.written.length, 1, '変更前と同じく、旧 AI を起動し直す');
});

// ─── 一覧から外れた旧 AI の終わり方は、指示の直前に確定する ───

async function lostCodex(t) {
  const w = world(t);
  const codex = await bootCodexUnrecorded(w);
  const held = holdOnTmux(w);
  return { w, codex, held, launched: w.state.written.length };
}
function assertExhausted(w, launched) {
  assert.deepEqual([w.view().failures, w.view().status, w.view().reason, w.state.written.length], [3, 'error', 'cli-missing', launched], '1 回だけ数え、代わりを起動しない');
}
test('#839 A60: 最初に気づいた回に指示を送れず、そのあと起動の失敗が記録されたら、その失敗を数える', async t => {
  const { w, codex, launched } = await lostCodex(t);
  w.panes.delete('5');
  w.state.failLedger = true;
  await w.runtime.tick();
  writeExit(codex, 'cli-missing'); w.state.cli = false;
  w.state.failLedger = false;
  await w.runtime.tick();
  await w.runtime.tick();
  assertExhausted(w, launched);
});
test('#839 A60: ペインの終了を一時的に確かめられず、起動の準備が手放しても、起動の失敗を数える', async t => {
  const { w, codex, held, launched } = await lostCodex(t);
  writeExit(codex, 'cli-missing'); w.state.cli = false;
  w.panes.delete('5');
  held.tmux.onHasPane = () => { if (held.kills.length) throw new Error('tmux timeout'); };
  await w.runtime.tick();
  held.tmux.onHasPane = null;
  await w.runtime.tick();
  await w.runtime.tick();
  assertExhausted(w, launched);
});
test('#839 A60: 定義の保存の起動の準備が先に手放しても、起動の失敗を数える', async t => {
  const { w, codex, launched } = await lostCodex(t);
  writeExit(codex, 'cli-missing'); w.state.cli = false;
  w.panes.delete('5');
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  await define(w, 'codex', '変更');
  await w.runtime.tick();
  assertExhausted(w, launched);
});

// ─── 新しい会話で作るペインのフォルダ ───

test('#839 A66: 控えのフォルダを使えず新しい会話でペインを作るときは、開始フォルダで開く', async t => {
  const { w, folder, original, held } = await waitingResume(t);
  const startup = path.join(fs.realpathSync(w.directory), 'start');
  fs.mkdirSync(startup);
  w.state.startupDir = startup;
  fs.rmSync(conversationFile(w, folder, original.conversationId));
  fs.renameSync(folder, `${folder}-moved`);
  await driveMismatch(w, held, 'ペイン無し');
  assert.equal(w.view().engine, 'claude');
  assert.equal(current(w).cwd, startup);
});

// ─── 旧ペインが消えた回・数えた回・取りやめた引き継ぎの、起動の失敗の数え方 ───

for (const [reason, failures] of [['cli-exited', 1], ['cli-missing', 3]]) {
  test(`#839 A60: 起動の準備の間に旧ペインも配下も消えた回も、${reason} を ${failures} 回として数える`, async t => {
    const { w, codex, held } = await lostCodex(t);
    writeExit(codex, reason); w.state.cli = false;
    w.panes.delete('5');
    held.tmux.present = false;
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
    await define(w, 'codex', '変更');
    assert.equal(w.view().failures, failures);
    assert.ok(w.state.notes.some(note => note.reason === reason), `${reason} を通知する`);
  });
}
test('#839 A60: 一覧にある間に数えた終了は、そのあと一覧から外れたペインを手放すときに数え直さない', async t => {
  const { w, codex, held } = await lostCodex(t);
  writeExit(codex, 'cli-exited'); w.state.cli = false;
  const token = w.view().ownerToken;
  const launched = w.state.written.length;
  w.state.hook = () => { throw new Error('ps failed'); }; // 数えた回の起動し直しは、準備で見送る。
  await w.runtime.tick();
  assert.deepEqual([w.view().failures, w.view().ownerToken, w.state.written.length], [1, token, launched]);
  w.panes.delete('5');
  held.tmux.present = true;
  await w.runtime.tick();
  await w.runtime.tick();
  assert.equal(w.view().failures, 1);
});
test('#839 A60: 引き継ぎを定義の編集で取りやめたあと、旧 CLI が自然に終了したら数える', async t => {
  const { w, original, held, run } = await beforeStopping(t, '一覧外', '引き継ぎ');
  let done;
  w.state.onList = () => {
    if (done || stored(w).handoff?.phase !== 'switching') return;
    // 停止の照会を待つ間に取りやめ、指示を送る前に旧 CLI が自分で終了する。
    done = define(w, 'claude', '変更');
    writePrivate(ticketPath(w, original.token) + '.result', { token: original.token, exited: true, reason: 'cli-missing' });
    w.state.cli = false;
  };
  await run();
  await done;
  assert.ok(done, '旧 AI の停止を待つ間に割り込んだ');
  assert.deepEqual([held.signals, w.state.signals], [[], []]);
  w.state.onList = null;
  for (let i = 0; i < 3; i++) await w.runtime.tick();
  assert.equal(w.view().failures, 3);
});

// ─── 検索のあとで控えのフォルダの実体が変わった回と、リンクの先の会話 ───

for (const route of ['今の AI', '一覧外']) {
  test(`#839 A65: 停止の照会を待つ間に控えのフォルダが別の実パスへ向いたら、何も送らず起動しない（${route}）`, async t => {
    const { w, folder, original, held, launched } = await waitingResume(t);
    if (route === '一覧外') w.panes.delete('5');
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
    let moved = false;
    const move = () => {
      if (moved) return;
      moved = true;
      fs.renameSync(folder, `${folder}-target`);
      fs.symlinkSync(`${folder}-target`, folder);
    };
    // 今の AI の停止は起動し直しの中の、一覧外の停止は本体の、プロセス表の照会を待つ。
    w.state.hook = move;
    w.state.onList = move;
    await w.runtime.tick();
    assert.ok(moved, 'プロセス表の照会の間に差し替えた');
    assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
    assert.equal(stored(w).previousConversation?.conversationId, original.conversationId);
    assert.equal(w.view().failures, 0);
  });
}
for (const [label, link] of [['プロジェクトのフォルダ', (w, folder, id) => path.dirname(conversationFile(w, folder, id))], ['会話のファイル', conversationFile]]) {
  for (const route of ['今の AI', '周期の監視', 'ペイン無し']) {
    test(`#839 A69: 控えの会話の${label}がリンクなら、記録が無いとせず、元の会話 ID で開く（${route}）`, { skip: process.platform === 'win32' }, async t => {
      const { w, folder, original, held } = await waitingResume(t);
      const target = link(w, folder, original.conversationId);
      const moved = path.join(w.directory, 'moved-record');
      fs.renameSync(target, moved);
      fs.symlinkSync(moved, target);
      await driveMismatch(w, held, route === '周期の監視' ? '一覧外（周期の監視）' : route);
      assertResumedIn(w, 'claude', original, folder);
    });
  }
}

test('#839 A69: 会話と関係の無いリンクがあっても、会話が無ければ新しい会話へ進む', { skip: process.platform === 'win32' }, async t => {
  const { w, folder, original, held } = await waitingResume(t);
  fs.rmSync(conversationFile(w, folder, original.conversationId));
  const elsewhere = path.join(w.directory, 'unrelated-project');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(w.directory, 'claude', 'projects', 'unrelated'));
  await driveMismatch(w, held, '今の AI');
  assert.equal(w.view().engine, 'claude');
  assert.notEqual(w.view().conversationId, original.conversationId);
  assert.equal(w.view().failures, 0);
});

// ─── 同じペインで旧起動を手放すときの、起動の失敗の数え方 ───

const reasons = w => w.state.notes.map(note => note.reason).filter(Boolean);
// 旧 AI が入力待ちではない画面で動いていて、本体の restart をつないだ状態。
async function beforeReplacing(t) {
  const w = world(t);
  const original = await boot(w);
  wireMainRestart(w);
  return { w, original, launched: w.state.written.length };
}
// 起動し直しの準備（プロセス表の照会）を待つ間に、旧 AI が自分で終了する。
const exitWhilePreparing = (w, reason) => { w.state.hook = () => exitCli(w, reason); };

test('#839 A60: 起動し直しの準備の間に旧 AI が自分で終了したら、同じペインで手放すときに 1 回数える', async t => {
  const { w, launched } = await beforeReplacing(t);
  exitWhilePreparing(w, 'cli-exited');
  await define(w, 'claude', '変更');
  assert.deepEqual([w.state.signals, w.state.written.length, w.view().failures], [[], launched + 1, 1]);
  assert.deepEqual(reasons(w), ['cli-exited']);
});

test('#839 A60: 手放す旧起動の失敗で上限に達したら、持ち主を切り替えず代わりを起動しない。次の保存で数え直さず起動する', async t => {
  const { w, original, launched } = await beforeReplacing(t);
  exitWhilePreparing(w, 'cli-missing');
  await define(w, 'claude', '変更');
  await w.runtime.tick();
  assert.deepEqual([w.view().failures, w.view().status, w.view().reason, w.state.written.length], [3, 'error', 'cli-missing', launched]);
  assert.deepEqual([w.view().ownerToken, w.panes.get('5').residentToken], [original.token, original.token]);
  assert.equal(w.launchFiles().length, 1, '候補の起動票は残さない');
  await define(w, 'claude', 'さらに変更');
  assert.deepEqual([w.view().failures, w.state.written.length], [0, launched + 1]);
});

test('#839 A60: 旧起動を数えたあと起動コマンドを書けず元の持ち主へ戻っても、旧起動を数え直さない', async t => {
  const { w, original, launched } = await beforeReplacing(t);
  const pane = w.panes.get('5');
  const { write } = pane;
  pane.write = () => { pane.write = write; throw new Error('write failed'); };
  exitWhilePreparing(w, 'cli-exited');
  await define(w, 'claude', '変更');
  assert.deepEqual([w.view().failures, w.view().ownerToken], [2, original.token], '旧起動と、起動コマンドの失敗');
  await w.runtime.tick();
  assert.deepEqual([w.state.written.length, w.view().failures], [launched + 1, 2]);
});

test('#839 A60: 控えた配下の確認を指示なしで終え、旧 AI が自分で終了していたら、同じペインで手放すときに数える', async t => {
  const w = world(t);
  const original = await boot(w);
  const held = holdOnTmux(w);
  // 前の停止で控えた配下（指示は送っておらず、もう居ない）。
  held.ledger.carry({ id: '5', token: original.token, children: [[777, 'Fri Dec 18 10:00:00 2026']] }, w.panes.get('5'));
  const launched = w.state.written.length;
  duringList(w, () => exitCli(w, 'cli-exited'));
  await define(w, 'claude', '変更');
  assert.deepEqual([held.signals, w.state.written.length, w.view().failures], [[], launched + 1, 1]);
  assert.ok(reasons(w).includes('cli-exited'));
});

for (const [reason, failures] of [['cli-exited', 1], ['cli-missing', 3]]) {
  test(`#839 A60: 引き継ぎの候補の準備中に旧 AI が自分で終了して指示を送らない回も、${reason} を数える`, async t => {
    const { w } = await ordinaryHandoff(t);
    wireMainRestart(w);
    const launched = w.state.written.length;
    exitWhilePreparing(w, reason);
    await w.runtime.tick();
    assert.equal(w.state.hook, null, '停止の処理まで進んだ');
    assert.deepEqual(w.state.signals, []);
    assert.equal(w.view().failures, failures);
    assert.ok(reasons(w).includes(reason));
    if (failures < 3) return assert.equal(w.state.written.length, launched + 1, '候補を起動する');
    assert.deepEqual([w.state.written.length, w.view().status], [launched, 'error']);
    assert.deepEqual([stored(w).handoff, stored(w).handoffNotice], [undefined, 'failed'], '引き継ぎを終える');
  });
}

test('#839 A60: 指示を送ったまま閉じたアプリの旧 AI は、開き直して手放すときに終了していても数えない', async t => {
  const { w, held, pane, run } = await beforeStopping(t, '今の AI', '通常の起動し直し');
  stayAlive(w, held, pane, '今の AI');
  await run();
  exitCli(w, 'cli-exited');
  const next = await reopen(t, w, pane, '通常の起動し直し');
  assert.deepEqual([next.state.written.length, next.view().failures], [1, 0]);
});

// ─── 終了の対象が無い起動し直し ───

test('#839 A73: 終了の対象が無い回は、終了を始めた印を書かず、印の保存先へ書き込めなくても起動する', async t => {
  const { w, original } = await waitingSwitch(t);
  holdOnTmux(w);
  wireMainRestart(w);
  const launched = w.state.written.length;
  const marked = [];
  w.state.failLedgerIf = records => { if (records.marks?.length) marked.push(records.marks); return !!records.marks?.length; };
  w.state.hook = () => { w.state.cli = false; };
  w.state.snapshot = null;
  await w.runtime.tick();
  assert.deepEqual([w.state.signals, marked, w.state.written.length], [[], [], launched + 1]);
  assert.notEqual(w.view().ownerToken, original.token);
});

// ─── 停止の記録の持ち主 ───

const OTHER_PANE_TOKEN = '99999999-9999-4999-8999-999999999999';
const ownersOf = w => readStopRecords(w.directory).panes.map(pane => pane.token);
// 開き直したアプリ。本体と同じく、保存した配下を控えに戻してから、残っている tmux のペインを扱う。
async function reopenCarried(t, w, pane) {
  await w.runtime.close();
  if (pane) w.panes.set('5', pane); else w.panes.delete('5');
  const next = world(t, { directory: w.directory, panes: w.panes });
  const held = holdOnTmux(next, { carry: true, present: !!pane });
  next.state.cli = true;
  next.state.snapshot = { ...idle(next.state.gen), externalWaiting: true };
  return { next, held };
}
for (const route of ['一覧外', '控えた配下']) {
  for (const reopens of [1, 2]) {
    test(`#839 A63・A74: ${route} × 配下だけが残る × 開き直し ${reopens} 回でも、終了を確かめるまで代わりを起動しない`, async t => {
      let { w, original, held, pane, run } = await beforeStopping(t, route, '通常の起動し直し');
      pane.residentToken = OTHER_PANE_TOKEN; // tmux の持ち主を元へ戻せなかったペイン。
      stayAlive(w, held, pane, route);
      await run();
      assert.deepEqual([marksOf(w), ownersOf(w)], [[original.token], [original.token]]);
      if (reopens === 2) {
        // 停止の確認を再開する前に閉じる。
        const first = await reopenCarried(t, w, pane);
        assert.deepEqual(ownersOf(first.next), [original.token]);
        w = first.next;
      }
      const { next, held: kept } = await reopenCarried(t, w, null);
      next.state.unkillable = true;
      next.state.stopTimeout = 20;
      await define(next, 'claude');
      await next.runtime.tick();
      assert.ok(kept.signals.length > 0, '残った配下を終了する');
      assert.deepEqual([next.state.written, ownersOf(next)], [[], [original.token]], '代わりを起動しない');
      next.state.unkillable = false;
      next.state.stopTimeout = 0;
      next.state.snapshot = null;
      for (let i = 0; i < 3 && !next.state.written.length; i++) await next.runtime.tick();
      assert.deepEqual([next.state.written.length, ledgerPanes(next)], [1, []]);
    });
  }
}

// ─── 控えの会話がリンクの先にあり、別の作業フォルダに同じ ID の会話が残る回 ───

for (const route of ['今の AI', '周期の監視', 'ペイン無し']) {
  test(`#839 A75: 控えのフォルダの会話がリンクで、別のフォルダに同じ会話があっても、元の会話 ID で開く（${route}）`, { skip: process.platform === 'win32' }, async t => {
    const { w, folder, original, held } = await waitingResume(t);
    const target = conversationFile(w, folder, original.conversationId);
    const moved = path.join(w.directory, 'moved-record');
    const other = conversationFile(w, path.join(w.directory, 'other-folder'), original.conversationId);
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.copyFileSync(target, other);
    fs.renameSync(target, moved);
    fs.symlinkSync(moved, target);
    await driveMismatch(w, held, route === '周期の監視' ? '一覧外（周期の監視）' : route);
    assertResumedIn(w, 'claude', original, folder);
  });
}

// ─── 停止の記録を正しく読めなかったときの扱い ───

const stopsFile = w => path.join(w.directory, 'resident-agents', 'stops.json');
const BROKEN_RECORDS = [
  ['壊れた JSON', '{'],
  ['ルートが null', 'null'],
  ['ルートが false', 'false'],
  ['ルートが 0', '0'],
  ['ルートが配列', '[]'],
  ['marks が配列でない', JSON.stringify({ panes: [], handovers: [], marks: {} })],
  ['検証を通らない行がある', JSON.stringify({ panes: [], handovers: [], marks: [{ token: OTHER }, null] })],
  ['移行を終えていない', JSON.stringify({ panes: [], handovers: [], marks: [{ token: OTHER, id: '1' }], legacy: true })],
];
for (const [label, body] of BROKEN_RECORDS) {
  test(`#839 停止の記録を正しく読めなかったときの扱い: ${label}は、移行が必要と読む`, async t => {
    const w = world(t);
    await boot(w);
    writePrivate(stopsFile(w), body);
    assert.equal(readStopRecords(w.directory).legacy, true);
  });
}
test('#839 停止の記録を正しく読めなかったときの扱い: ファイルが無い回と、正しい形の回は、移行しない', async t => {
  const w = world(t);
  await boot(w);
  fs.rmSync(stopsFile(w), { force: true });
  assert.equal(readStopRecords(w.directory).legacy, false);
  writePrivate(stopsFile(w), { panes: [], handovers: [], marks: [{ token: OTHER }] });
  assert.equal(readStopRecords(w.directory).legacy, false);
});
test('#839 停止の記録を正しく読めなかったときの扱い: 移行の前に接続の記録を保存して閉じ、もう一度開いても、移行は残る', async t => {
  const w = world(t);
  await boot(w);
  writePrivate(stopsFile(w), JSON.stringify({ panes: [], handovers: [], marks: [{ token: OTHER, id: '1' }, null] }));
  const first = createResidentPaneStop({ save: records => writeStopRecords(w.directory, records) });
  first.load(readStopRecords(w.directory));
  assert.equal(first.rememberServer({ pid: 9, startTime: 1 }), true);
  const records = readStopRecords(w.directory);
  assert.deepEqual([records.legacy, records.marks.map(mark => mark.token)], [true, [OTHER]], '読めた印は落とさない');
});
// 定義のある 2 件目の常駐の運用記録を、読めない内容にする。
const breakSecondRecord = w => writePrivate(path.join(w.directory, 'resident-agents', `${agentKey('two')}.json`), '{');
const twoAgents = () => [agent(), { ...agent(), id: 'two', name: 'two' }];
for (const [label, corrupt] of [['運用記録をすべて読めた回は、移行を終える', false], ['運用記録を読めなかった回のあとは、もう一度開いても移行を続ける', true]]) {
  test(`#839 停止の記録を正しく読めなかったときの扱い: ${label}`, async t => {
    const w = world(t);
    const original = await boot(w);
    await w.runtime.close();
    w.files.save({ ...stored(w), handoff: { requestId: OTHER, previousConversationId: original.conversationId, startedAt: 0, phase: 'switching', candidateToken: OTHER, terminatingToken: original.token } });
    writePrivate(stopsFile(w), '{');
    if (corrupt) breakSecondRecord(w);
    const next = world(t, { directory: w.directory, panes: w.panes }, handoffDeps());
    // 起動し直しが済むと印は消えるため、移行した直後の保存内容を控える。
    let settled;
    const settle = next.state.ledger.settleLegacy;
    next.state.ledger.settleLegacy = (...args) => { settle(...args); settled = readStopRecords(w.directory); };
    await next.runtime.reconcile({ agents: twoAgents(), error: '' });
    assert.deepEqual([settled.legacy, settled.marks.some(mark => mark.token === original.token)], [corrupt, true]);
    assert.equal(readStopRecords(w.directory).legacy, corrupt, '閉じて開き直しても同じ扱い');

  });
}
for (const [label, broken] of [['読めた', false], ['正しく読めなかった', true]]) {
  test(`#839 停止の記録を正しく読めなかったときの扱い: 引き継ぎを停止で取りやめる（記録を${label}回）`, async t => {
    const { w, original, held, run } = await beforeStopping(t, '一覧外', '引き継ぎ');
    if (broken) held.ledger.load({ server: null, panes: [], handovers: [], marks: [], legacy: true });
    w.state.failLedger = true;
    let done;
    held.tmux.onHasPane = async () => {
      if (!stored(w).handoff?.terminatingToken || done) return;
      w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
      done = w.runtime.stop('one').catch(() => {});
    };
    await run();
    await done;
    assert.ok(done, '候補を保存したあとで割り込んだ');
    assert.equal((stored(w).discardedTokens || []).includes(original.token), broken);
  });
}
for (const [label, mayHaveStarted] of [['読めた', false], ['正しく読めなかった', true]]) {
  test(`#839 停止の記録を正しく読めなかったときの扱い: 引き継ぎの取りやめと復旧の分岐（記録を${label}回）`, async () => {
    const entry = () => ({ token: 'old', revision: 1, desired: agent(), record: { id: 'one', engine: 'claude', termId: '5',
      handoff: { requestId: 'r', phase: 'switching', candidateToken: 'next', terminatingToken: 'old' } } });
    const steps = createHandoffSteps({ deps: handoffDeps(), now: () => 0, screen: async () => null, isScreenCurrent: () => false,
      publishSafe() {}, saveStrict() {}, current: () => true, start: async () => {}, maxFailures: 3, turns: { pending: () => null }, mayHaveStarted: () => mayHaveStarted });
    const discarded = mayHaveStarted ? ['next', 'old'] : ['next'];
    const changed = entry();
    steps.abortForChange(changed);
    assert.deepEqual(changed.record.discardedTokens, discarded);
    const candidate = entry().record;
    steps.abortForStop(entry(), candidate, { resume: false });
    assert.deepEqual(candidate.discardedTokens, discarded);
    const recovered = entry();
    await steps.recover(recovered);
    assert.equal(recovered.record.handoff === undefined, !mayHaveStarted, '指示を送っていないと確かめられる回だけ、ここで取りやめる');
  });
}

// ─── 起動の失敗の数え方（手放す経路 × 終わり方 × 指示を送ったか × アプリが閉じたか） ───

const resultFile = (w, token) => ticketPath(w, token) + '.result';
// reason が null の回は、終了の記録を残さずに CLI が居なくなる。
const endCli = (w, reason) => { if (reason) exitCli(w, reason); else w.state.cli = false; };
// アプリを閉じて開き直す。pane を渡さない回は、閉じている間にペインも無くなった。
async function closeAndReopen(t, w, { pane = null, before = () => {} } = {}) {
  await w.runtime.close();
  if (pane) w.panes.set('5', pane); else w.panes.delete('5');
  const next = world(t, { directory: w.directory, panes: w.panes });
  if (pane) pane.write = data => { next.state.written.push(data); next.state.cli = true; };
  before(next);
  await next.runtime.reconcile({ agents: [agent()], error: '' });
  return next;
}
// 開き直した直後の所有権の照合に失敗させる。次の周期の再照合で、ペインが消えたと確定させる。
const failFirstOwnership = next => { next.state.locate = () => { throw new Error('tmux timeout'); }; };
// [旧 AI の終わり方, 同じペインで指示を送らずに手放す回の失敗回数]
for (const [reason, failures] of [['cli-exited', 1], ['cli-missing', 3], [null, 1]]) {
  for (const [route, before] of [['最初の復元', () => {}], ['所有権の再照合', failFirstOwnership]]) {
    for (const signaled of [false, true]) {
      test(`#839 A60 表: ${route}で消失が確定 × ${reason || '記録なし'} × ${signaled ? '指示を送ったまま閉じた' : '指示を送らずに閉じた'}は、失敗に数えない`, async t => {
        const w = world(t);
        const original = await boot(w);
        if (signaled) w.state.ledger.markStarted('5', original.token);
        endCli(w, reason);
        const next = await closeAndReopen(t, w, { before });
        if (route === '所有権の再照合') { next.state.locate = null; await next.runtime.tick(); }
        await next.runtime.tick();
        assert.deepEqual([next.view().failures, next.state.written.length], [0, 1], '代わりを 1 回起動する');
        assert.deepEqual(marksOf(next), [], '消えた起動の印は残さない');
      });
    }
  }
  test(`#839 A60 表: 同じペインで手放す × ${reason || '記録なし'} × 指示を送らない`, async t => {
    const { w, launched } = await beforeReplacing(t);
    w.state.hook = () => endCli(w, reason);
    await define(w, 'claude', '変更');
    await w.runtime.tick();
    assert.deepEqual([w.view().failures, w.state.written.length], [failures, failures === 3 ? launched : launched + 1]);
  });
}

test('#839 A60: 引き継ぎの旧 AI が一覧から外れて自分で終了し、上限に達したら、引き継ぎを失敗で終える', async t => {
  const { w } = await ordinaryHandoff(t);
  const held = holdOnTmux(w);
  const launched = w.state.written.length;
  // 起動の準備の間にペインが一覧から外れ、旧 AI は起動の失敗で終了している。
  held.tmux.present = false;
  exitCli(w, 'cli-missing');
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.deepEqual([w.view().failures, w.view().status, w.state.written.length], [3, 'error', launched]);
  assert.deepEqual([stored(w).handoff, stored(w).handoffNotice], [undefined, 'failed']);
});

// 失敗が 2 回になり、代わりの起動の前にアプリを閉じる。
async function countedTwice(t) {
  const w = world(t);
  await boot(w);
  wireMainRestart(w);
  exitCli(w, 'cli-exited');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.equal(w.view().failures, 1);
  w.state.mainRestart = async () => 'deferred';
  exitCli(w, 'cli-exited');
  await w.runtime.tick();
  assert.equal(stored(w).failures, 2);
  return { w, token: w.view().ownerToken, pane: w.panes.get('5') };
}
for (const [label, broken] of [['起動結果を読める', false], ['起動結果を開き直した直後だけ読めない', true]]) {
  test(`#839 A76: 数えた旧起動は、ペインが残って開き直しても数え直さない（${label}）`, async t => {
    const { w, token, pane } = await countedTwice(t);
    const file = resultFile(w, token);
    const body = fs.readFileSync(file, 'utf8');
    if (broken) writePrivate(file, '{');
    const next = await closeAndReopen(t, w, { pane });
    fs.writeFileSync(file, body, { mode: 0o600 });
    await next.runtime.tick();
    await next.runtime.tick();
    // 読める回は、復元で回数を戻してから、数え直さない。読めない回は、保存した回数のまま照合し直す。
    assert.deepEqual([next.view().failures, next.state.written.length], [broken ? 2 : 0, 1]);
  });
}

test('#839 A60: 所有権の再照合で消失が確定した回は、保存していた回数を引き継ぎ、次の起動の失敗を数えて上限で止まる', async t => {
  const { w } = await countedTwice(t);
  const next = await closeAndReopen(t, w, { before: failFirstOwnership });
  next.state.locate = null;
  await next.runtime.tick();
  await next.runtime.tick();
  assert.deepEqual([next.view().failures, next.state.written.length], [2, 1], '代わりを 1 回起動する');
  exitCli(next, 'cli-exited');
  await next.runtime.tick();
  await next.runtime.tick();
  assert.deepEqual([next.view().failures, next.view().status, next.state.written.length], [3, 'error', 1]);
});

test('#839 A76: 数えた事実の保存に失敗している間も同じ旧起動を数え直さず、保存できたら回数と同じ記録に残る', async t => {
  const w = world(t);
  await boot(w);
  wireMainRestart(w);
  w.state.mainRestart = async () => 'deferred';
  const allow = failSaves(w, () => true);
  exitCli(w, 'cli-exited');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.equal(w.view().failures, 1);
  allow();
  await w.runtime.tick();
  assert.deepEqual([stored(w).failures, stored(w).countedOwnerToken], [1, w.view().ownerToken]);
});

test('#839 A76: 別の起動を採用したら、数えた持ち主の控えを消し、画面へは出さない', async t => {
  const { w, launched } = await beforeReplacing(t);
  exitWhilePreparing(w, 'cli-exited');
  await define(w, 'claude', '変更');
  assert.equal(w.state.written.length, launched + 1);
  assert.equal(stored(w).countedOwnerToken, undefined);
  assert.equal(w.view().countedOwnerToken, undefined);
});

// 起動の失敗が上限に達し、ペインはそのまま残っている。
async function exhaustedKeepingPane(t) {
  const { w, launched } = await beforeReplacing(t);
  exitWhilePreparing(w, 'cli-missing');
  await define(w, 'claude', '変更');
  await w.runtime.tick();
  assert.deepEqual([w.view().failures, w.view().status], [3, 'error']);
  return { w, launched };
}
for (const [entrance, run] of [['再開', w => w.runtime.resume('one')], ['定義の保存', w => define(w, 'claude', 'さらに変更')]]) {
  test(`#839 A77: 上限に達した状態からの${entrance}は、以前の失敗を数え直さない`, async t => {
    const { w, launched } = await exhaustedKeepingPane(t);
    await run(w);
    await w.runtime.tick();
    assert.deepEqual([w.view().failures, w.state.written.length], [0, launched + 1]);
  });
}
for (const lost of [false, true]) {
  test(`#839 A77: 上限に達したまま閉じて開き直す（ペインは${lost ? '消えた' : '残る'}）と、以前の失敗を数え直さない`, async t => {
    const { w } = await exhaustedKeepingPane(t);
    const pane = w.panes.get('5');
    const next = await closeAndReopen(t, w, { pane: lost ? null : pane });
    await next.runtime.tick();
    assert.deepEqual([next.view().failures, next.state.written.length], [0, 1]);
  });
}

// 起動に失敗して上限に達し、旧ペインは無くなって、異常の表示だけのペインを出している。
async function errorDisplayPane(t) {
  const w = world(t);
  await boot(w);
  exitCli(w, 'cli-missing');
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.deepEqual([w.view().failures, w.view().status, w.view().termId], [3, 'error', '5']);
  return { w, launched: w.state.written.length };
}
for (const [entrance, run] of [['再開', w => w.runtime.resume('one')], ['定義の保存', w => define(w, 'claude', '変更')]]) {
  test(`#839 A77: 異常の表示だけのペインに写した過去の失敗は、${entrance}で数えない`, async t => {
    const { w, launched } = await errorDisplayPane(t);
    wireMainRestart(w);
    await run(w);
    await w.runtime.tick();
    assert.deepEqual([w.view().failures, w.state.written.length], [0, launched + 1]);
  });
}

// ─── 利用者の停止で控える配下の持ち主 ───

for (const route of ['今の AI', '一覧外']) {
  test(`#839 A78: ${route} × 利用者の停止で初めて控える配下は、確かめた持ち主で保存し、開き直した「再開」でも代わりを起動しない`, async t => {
    const { w, original, held, pane, run } = await beforeStopping(t, route, '利用者の停止');
    pane.residentToken = OTHER_PANE_TOKEN; // tmux の持ち主を元へ戻せなかったペイン。
    stayAlive(w, held, pane, route);
    await run();
    assert.ok(held.signals.length > 0, '指示を送る');
    assert.deepEqual([marksOf(w), ownersOf(w)], [[], [original.token]], '印は付けず、配下は元の持ち主');
    assert.equal(readStopRecords(w.directory).legacy, false, '停止が書いた内容は、移行の対象にしない');
    const { next, held: kept } = await reopenCarried(t, w, null);
    next.state.unkillable = true;
    next.state.stopTimeout = 20;
    await define(next, 'claude');
    await next.runtime.resume('one').catch(() => {});
    await next.runtime.tick();
    assert.ok(kept.signals.length > 0, '残った配下を終了する');
    assert.deepEqual([next.state.written, ownersOf(next)], [[], [original.token]], '代わりを起動しない');
  });
}

// ─── 停止の記録の検証（全項目） ───

const ROW_TOKEN = '11111111-2222-4333-8444-555555555555';
const goodServer = { pid: 9, startTime: 1, socket: '/tmp/s', executable: '/usr/bin/tmux' };
const goodRecords = () => ({
  server: goodServer,
  panes: [{ id: '5', paneId: '%1', pid: 100, server: null, token: ROW_TOKEN, children: [[200, 'Fri Dec 18 10:00:00 2026']] }],
  handovers: [{ token: ROW_TOKEN, server: goodServer, paneId: '%2', pid: 101 }, { token: OTHER, server: null }],
  marks: [{ token: ROW_TOKEN, id: '5', paneId: '%1', pid: 100, server: goodServer }, { token: OTHER }],
});
const readBody = (t, body) => {
  const w = world(t);
  fs.mkdirSync(path.dirname(stopsFile(w)), { recursive: true, mode: 0o700 });
  writePrivate(stopsFile(w), body);
  return readStopRecords(w.directory);
};
test('#839 停止の記録の検証: 書き込み側が出す形は、移行しない', t => {
  const records = readBody(t, goodRecords());
  assert.deepEqual([records.legacy, records.panes.length, records.handovers.length, records.marks.length], [false, 1, 2, 2]);
});
test('#839 停止の記録の検証: 全項目を確かめ、正しい行は使う', t => {
  for (const damage of [
    body => { body.server = { pid: 'x' }; },
    body => { body.server = { ...goodServer, socket: 1 }; },
    body => { body.panes = {}; },
    body => { delete body.handovers; },
    body => { body.panes.push({ ...body.panes[0], id: 5 }); },
    body => { body.panes.push({ ...body.panes[0], token: 'broken' }); },
    body => { body.panes.push({ ...body.panes[0], server: {} }); },
    body => { body.panes.push({ ...body.panes[0], children: [[200]] }); },
    body => { body.handovers.push({ token: 'broken', server: null }); },
    body => { body.handovers.push({ token: ROW_TOKEN, server: null, paneId: '%3' }); },
    body => { body.marks.push({ token: 'broken' }); },
    body => { body.marks.push({ token: ROW_TOKEN, id: '5' }); },
    body => { body.marks.push({ ...body.marks[0], paneId: 'x' }); },
    body => { body.legacy = false; },
  ]) {
    const body = goodRecords();
    damage(body);
    const records = readBody(t, body);
    const label = damage.toString();
    assert.equal(records.legacy, true, label);
    assert.ok([ROW_TOKEN, OTHER].every(token => records.marks.some(mark => mark.token === token)), label);
    assert.ok(records.marks.every(mark => mark.token !== 'broken'), label);
  }
});

// ─── 元の起動票へ戻すときの、控えに移った会話 ID ───

// 停止で ID を取り直す → 停止が失敗 → 再開 → Claude へ切り替え → 持ち主を保存したあと、起動コマンドの前に閉じる。
async function closedWhileSwitching(t) {
  const w = world(t);
  const codex = await bootCodexRecorded(w);
  w.state.found = NEW;
  w.state.failStops = 1;
  await assert.rejects(w.runtime.stop('one'));
  await w.runtime.resume('one');
  w.state.found = null;
  const reached = gate();
  w.state.hangAfterStop = () => reached.open();
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  void define(w, 'claude');
  await reached.promise;
  const saved = stored(w);
  assert.deepEqual([saved.engine, saved.previousConversation?.engine, saved.previousConversation?.conversationId, saved.codexRefresh?.ownerToken],
    ['claude', 'codex', NEW, codex.token]);
  assert.notEqual(saved.ownerToken, codex.token);
  const folder = readTicket(w, codex.token).cwd;
  assert.equal(saved.previousConversation.cwd, folder, '控えのフォルダは、元の起動票と同じ');
  return { w, codex, folder };
}
for (const [route, broken] of [['最初の復元', false], ['所有権の再照合', true]]) {
  test(`#839: 元の起動票へ戻す${route}は、控えに移った最新の会話を開く`, async t => {
    const { w, codex, folder } = await closedWhileSwitching(t);
    if (broken) writePrivate(codex.file, '{'); // 開き直した直後だけ、元の起動結果を読めない。
    const next = world(t, { directory: w.directory, panes: w.panes });
    await define(next, 'codex');
    if (broken) {
      assert.equal(next.view().reason, 'restore-failed');
      writePrivate(codex.file, codex.result);
    }
    await next.runtime.tick();
    await next.runtime.tick();
    assertResumed(next, 'codex', { conversationId: NEW });
    assert.equal(readTicket(next, next.view().ownerToken).cwd, folder);
  });
}
for (const [label, change] of [
  ['印の持ち主が別のトークン', record => { record.codexRefresh.ownerToken = ID; }],
  ['控えのエンジンが起動票と違う', record => { record.previousConversation.engine = 'claude'; }],
]) {
  test(`#839: 元の起動票へ戻すとき、${label}の控えの会話 ID は使わない`, async t => {
    const { w } = await closedWhileSwitching(t);
    const record = stored(w);
    change(record);
    w.files.save(record);
    const next = world(t, { directory: w.directory, panes: w.panes });
    await define(next, 'codex');
    await next.runtime.tick();
    assert.equal(next.view().engine, 'codex');
    assert.notEqual(next.view().conversationId, NEW);
  });
}

// tmux の持ち主だけが先に元へ戻り、記録は切り替え先のまま残った状態を、2 通りの順序で作る。
const RETURNED_OWNER = {
  // 持ち主を切り替えて保存 → 起動コマンドの書き込みに失敗して持ち主を元へ戻す → 記録を戻す保存に失敗して閉じる。
  '切り替えを取り消したあと記録を保存できずに閉じる': async t => {
    const w = world(t);
    const codex = await bootCodexRecorded(w);
    w.state.found = NEW;
    w.state.failStops = 1;
    await assert.rejects(w.runtime.stop('one'));
    await w.runtime.resume('one');
    w.state.found = null;
    w.state.afterStopHook = () => failSaves(w, () => true);
    w.state.failAfterStop = new Error('write failed');
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
    await define(w, 'claude');
    return { w, codex, folder: readTicket(w, codex.token).cwd };
  },
  // 起動コマンドの前に閉じる → 開き直した復元で持ち主を元へ戻す → 復元の結果を保存できずに再度閉じる。
  '復元の結果を保存できずに再度閉じる': async t => {
    const { w, codex, folder } = await closedWhileSwitching(t);
    const second = world(t, { directory: w.directory, panes: w.panes });
    failSaves(second, () => true);
    const reached = gate();
    second.state.mainRestart = () => { reached.open(); return new Promise(() => {}); }; // 起動し直しが持ち主に触れる前に、アプリを閉じる。
    void define(second, 'codex');
    await reached.promise;
    return { w: second, codex, folder };
  },
};
for (const [how, make] of Object.entries(RETURNED_OWNER)) {
  for (const [route, broken] of [['最初の復元', false], ['所有権の再照合', true]]) {
    test(`#839: ${how}と、次の${route}は控えに移った最新の会話を開く`, async t => {
      const { w, codex, folder } = await make(t);
      const saved = stored(w);
      assert.deepEqual([saved.engine, saved.previousConversation?.conversationId, saved.codexRefresh?.ownerToken], ['claude', NEW, codex.token]);
      assert.equal(w.panes.get('5').residentToken, codex.token, 'tmux の持ち主は元へ戻っている');
      if (broken) writePrivate(codex.file, '{');
      const next = world(t, { directory: w.directory, panes: w.panes });
      await define(next, 'codex');
      if (broken) {
        assert.equal(next.view().reason, 'restore-failed');
        writePrivate(codex.file, codex.result);
      }
      await next.runtime.tick();
      await next.runtime.tick();
      assertResumed(next, 'codex', { conversationId: NEW });
      assert.equal(readTicket(next, next.view().ownerToken).cwd, folder);
    });
  }
}

// ─── 旧ペインが無い切り替えの起動と、切り替える前の会話の保存 ───

function countCreated(w) {
  const counter = { created: 0 };
  const set = w.panes.set.bind(w.panes);
  w.panes.set = (id, pane) => { counter.created++; return set(id, pane); };
  return counter;
}
// 旧ペインが無いまま Codex へ切り替える起動の直前で、控えの保存が失敗する状態を作る。
const NO_PANE_SWITCH = {
  '停止のあとの再開': async (t, w) => {
    await w.runtime.stop('one');
    await define(w, 'codex');
    const allow = failSaves(w, value => !!value.previousConversation);
    const counter = countCreated(w);
    await w.runtime.resume('one');
    return { x: w, allow, counter };
  },
  // 終了の指示を送る相手が無いため、終了の指示の直前の関門を通らずにペインを手放す。
  '周期の監視': async (t, w) => {
    w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
    await define(w, 'codex');
    holdOnTmux(w, { present: false });
    w.state.cli = false;
    const allow = failSaves(w, value => !!value.previousConversation);
    const counter = countCreated(w);
    w.panes.delete('5');
    w.state.snapshot = null;
    return { x: w, allow, counter };
  },
  '起動の準備の間': async (t, w) => {
    w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
    await define(w, 'codex');
    holdOnTmux(w, { present: false });
    w.state.cli = false;
    const allow = failSaves(w, value => !!value.previousConversation);
    const counter = countCreated(w);
    w.state.snapshot = null;
    loseDuringPreparation(t, w);
    await define(w, 'codex', '変更');
    return { x: w, allow, counter };
  },
  '初回の復元': async (t, w) => {
    const x = world(t, { directory: w.directory, panes: new Map() });
    const allow = failSaves(x, value => !!value.previousConversation);
    const counter = countCreated(x);
    await define(x, 'codex');
    return { x, allow, counter };
  },
};
for (const [route, prepare] of Object.entries(NO_PANE_SWITCH)) {
  test(`#839: 旧ペインが無い切り替えは、控えを保存できるまでペインも起動コマンドも作らない（${route}）`, async t => {
    const w = world(t);
    const original = await boot(w);
    const { x, allow, counter } = await prepare(t, w);
    const launched = x.state.written.length;
    for (let i = 0; i < 4; i++) await x.runtime.tick();
    assert.deepEqual([counter.created, x.state.written.length - launched], [0, 0]);
    assert.deepEqual([x.view().failures, x.view().termId], [0, null]);
    const record = stored(x);
    assert.deepEqual([record.engine, record.conversationId, record.previousConversation], ['claude', original.conversationId, undefined]);
    assert.equal(x.launchFiles().filter(name => readTicket(x, name.slice(65, -'.launch'.length)).engine === 'codex').length, 0, '起動票の候補は残らない');
    assert.ok(x.state.deferred.some(args => args[0] === 'restart' && args[4] === 'pre-stop-failed'));
    allow();
    for (let i = 0; i < 3; i++) await x.runtime.tick();
    assert.deepEqual([counter.created, x.state.written.length - launched, x.view().engine], [1, 1, 'codex']);
    assert.equal(stored(x).previousConversation.conversationId, original.conversationId);
    exitCli(x);
    const next = world(t, { directory: x.directory, panes: x.panes });
    await define(next, 'codex');
    await define(next, 'claude');
    await next.runtime.tick();
    assertResumed(next, 'claude', original);
  });
}

test('#839: 控える会話が無い切り替えは、記録を保存できなくても新しいペインで起動する', async t => {
  const w = world(t);
  await w.runtime.reconcile({ agents: [agent('実装', 'codex')], error: '' });
  assert.equal(stored(w).conversationId, null);
  await w.runtime.stop('one');
  await define(w, 'claude');
  failSaves(w, value => value.engine === 'claude');
  const counter = countCreated(w);
  const launched = w.state.written.length;
  await w.runtime.resume('one');
  assert.deepEqual([counter.created, w.state.written.length - launched, w.view().engine], [1, 1, 'claude']);
});

// 控えはディスクにあり、そのあとの保存だけが失敗する。切り替え元の Codex は、会話を始めていない。
async function keptOnDisk(t) {
  const w = world(t);
  const original = await boot(w);
  await define(w, 'codex');
  assert.equal(stored(w).conversationId, null);
  assert.equal(stored(w).previousConversation.conversationId, original.conversationId);
  return { w, original };
}
// Codex のペインは残したまま、Claude へ戻す指示が画面の入力欄を待っている状態。
async function waitingBack(w) {
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen, externalWaiting: true };
  await define(w, 'claude');
  holdOnTmux(w, { present: false });
  w.state.cli = false;
}
const KEPT_ON_DISK = {
  '停止のあとの再開': async (t, w) => {
    await w.runtime.stop('one');
    await define(w, 'claude');
    const counter = countCreated(w);
    const launched = w.state.written.length;
    const resumed = w.runtime.resume('one'); // 再開の受け付けは保存できる。
    const allow = failSaves(w, () => true);
    await resumed;
    return { x: w, allow, counter, launched };
  },
  '周期の監視': async (t, w) => {
    await waitingBack(w);
    const allow = failSaves(w, () => true);
    const counter = countCreated(w);
    const launched = w.state.written.length;
    w.panes.delete('5');
    w.state.snapshot = null;
    for (let i = 0; i < 2; i++) await w.runtime.tick();
    return { x: w, allow, counter, launched };
  },
  '起動の準備の間': async (t, w) => {
    await waitingBack(w);
    const allow = failSaves(w, () => true);
    const counter = countCreated(w);
    const launched = w.state.written.length;
    w.state.snapshot = null;
    loseDuringPreparation(t, w);
    await define(w, 'claude', '変更');
    for (let i = 0; i < 2; i++) await w.runtime.tick();
    return { x: w, allow, counter, launched };
  },
  '開き直した直後の復元': async (t, w) => {
    const x = world(t, { directory: w.directory, panes: new Map() });
    const allow = failSaves(x, () => true);
    const counter = countCreated(x);
    await define(x, 'claude');
    return { x, allow, counter, launched: 0 };
  },
};
for (const [route, prepare] of Object.entries(KEPT_ON_DISK)) {
  test(`#839: 控えがディスクにあれば、記録の保存に失敗しても元の会話を開く（${route}）`, async t => {
    const { w, original } = await keptOnDisk(t);
    const { x, counter, launched } = await prepare(t, w);
    assert.deepEqual([counter.created, x.state.written.length - launched, x.view().failures], [1, 1, 0]);
    assertResumed(x, 'claude', original);
  });
}
test('#839: ディスクの控えに開くフォルダが無くても、同じ控えとして起動する', async t => {
  const { w, original } = await keptOnDisk(t);
  await w.runtime.stop('one');
  const record = stored(w);
  delete record.previousConversation.cwd;
  w.files.save(record);
  const y = world(t, { directory: w.directory, panes: new Map() });
  await define(y, 'claude');
  const launchedCounter = countCreated(y);
  const resumed = y.runtime.resume('one');
  failSaves(y, () => true);
  await resumed;
  assert.equal(launchedCounter.created, 1);
  assertResumed(y, 'claude', original);
});
for (const [label, spoil] of [
  ['記録を読めない', () => { throw new Error('io error'); }],
  ['ディスクの控えの会話が違う', read => ({ ...read, previousConversation: { ...read.previousConversation, conversationId: OTHER } })],
  ['ディスクに記録が無い', () => null],
]) {
  test(`#839: 記録の保存に失敗し、${label}間は、ペインも起動コマンドも作らない`, async t => {
    const { w, original } = await keptOnDisk(t);
    const x = world(t, { directory: w.directory, panes: new Map() });
    const read = x.files.read;
    let failing = true;
    let saveFailed = false;
    const save = x.files.save;
    x.files.save = value => { if (failing) { saveFailed = true; throw new Error('disk full'); } return save(value); };
    x.files.read = id => (failing && saveFailed ? spoil(read(id)) : read(id)); // 登録のときの読み込みは成功する。
    x.files.list = () => []; // 記録の一覧は、この確認の対象外（読み込みの差し替えの影響を受けないようにする）。
    const counter = countCreated(x);
    await define(x, 'claude');
    for (let i = 0; i < 3; i++) await x.runtime.tick();
    assert.deepEqual([counter.created, x.state.written.length, x.view().failures], [0, 0, 0]);
    failing = false;
    await x.runtime.tick();
    assert.deepEqual([counter.created, x.state.written.length], [1, 1]);
    assertResumed(x, 'claude', original);
  });
}

// 開き直した直後から保存だけが失敗し、消えた Codex のペインの会話 ID は起動結果にもある。
for (const [label, latest] of [['会話 ID がディスクにあれば、手放して起動する', false], ['ディスクの会話 ID が古ければ、保存できるまで待つ', true]]) {
  test(`#839: 開き直して記録を保存できない間も、消えたペインの${label}`, async t => {
    const w = world(t);
    const codex = await bootCodexRecorded(w);
    if (latest) writeResult(codex, '最新の ID');
    const x = world(t, { directory: w.directory, panes: new Map() });
    const allow = failSaves(x, () => true);
    const counter = countCreated(x);
    await define(x, 'codex');
    for (let i = 0; i < 3; i++) await x.runtime.tick();
    assert.deepEqual([counter.created, x.state.written.length, x.view().failures], latest ? [0, 0, 0] : [1, 1, 0]);
    if (latest) {
      assert.equal(stored(x).ownerToken, codex.token, '手放さずに待つ');
      allow();
      await x.runtime.tick();
      await x.runtime.tick();
      assert.deepEqual([counter.created, x.state.written.length], [1, 1]);
    }
    assertResumed(x, 'codex', { conversationId: latest ? NEW : CONVERSATION });
  });
}

// ─── 旧 AI の終了を確かめたあとに起動へ至らなかった回は、見送りに記録しない ───

const restartDeferrals = w => w.state.deferred.filter(args => args[0] === 'restart');
const STOPPED_BEFORE_LAUNCH = {
  '起動の準備の間にペインが消えた': async t => {
    const { w } = await bootInFolder(t, 'claude');
    loseDuringPreparation(t, w);
    await define(w, 'claude', '変更');
    return w;
  },
  '手放すときに会話 ID が変わった': async t => {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    writeResult(codex, 'ID なし');
    seedCodex(w, NEW);
    w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
    w.panes.delete('5');
    w.state.onStopPane = () => { w.state.onStopPane = null; writeResult(codex, '最新の ID'); };
    await define(w, 'codex', '変更');
    return w;
  },
  '終了のあとの起動に失敗した': async t => {
    const w = world(t);
    await boot(w);
    w.state.failAfterStop = new Error('write failed');
    await define(w, 'claude', '変更');
    return w;
  },
};
for (const [how, make] of Object.entries(STOPPED_BEFORE_LAUNCH)) {
  test(`#839: ${how}回は見送りに記録せず、次の調停で 1 回起動する`, async t => {
    const w = await make(t);
    const launched = w.state.written.length;
    assert.deepEqual(restartDeferrals(w), []);
    await w.runtime.tick();
    await w.runtime.tick();
    assert.equal(w.state.written.length, launched + 1);
    assert.deepEqual(restartDeferrals(w), []);
    assert.equal(w.view().failures, how === '終了のあとの起動に失敗した' ? 1 : 0);
  });
}

// ─── ペインが無いまま起動を見送る間の、見送りの記録 ───

function useDeliveryLog(w) {
  w.state.deliveryLog = createResidentDeliveryLog(w.directory);
  const file = path.join(w.directory, DELIVERY_LOG_FILE);
  return () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).outcome) : []);
}
// 停止のあと、エンジンを切り替えて「再開」し、ペインが無いまま見送り続ける状態にする。back は、記録のエンジン。
const WAITING_WITHOUT_PANE = {
  '控えを保存できない': async t => {
    const w = world(t);
    await boot(w);
    const outcomes = useDeliveryLog(w);
    await w.runtime.stop('one');
    await define(w, 'codex');
    const recover = failSaves(w, value => !!value.previousConversation);
    await w.runtime.resume('one');
    return { w, outcomes, recover, to: 'codex', back: 'claude' };
  },
  '控えの会話が別の作業フォルダにある': async t => {
    const { w, folder, original } = await bootInFolder(t, 'claude');
    const outcomes = useDeliveryLog(w);
    await define(w, 'codex');
    await w.runtime.stop('one');
    const recover = MISMATCHES['フォルダの移動'](w, folder, original.conversationId);
    await define(w, 'claude');
    await w.runtime.resume('one');
    return { w, outcomes, recover, to: 'claude', back: 'codex' };
  },
};
const LEAVE_WAITING = {
  '起動する': async ({ recover }) => { recover(); },
  '停止する': async ({ w }) => { await w.runtime.stop('one'); },
  '定義を削除する': async ({ w }) => { await w.runtime.reconcile({ agents: [], error: '' }); },
  '定義を元へ戻す': async ({ w, back }) => { await define(w, back); },
  '起動の失敗が上限に達する': async ({ w, recover }) => {
    w.state.mainRestart = async () => { throw new Error('no CLI'); };
    recover();
  },
};
for (const [cause, make] of Object.entries(WAITING_WITHOUT_PANE)) {
  for (const [how, leave] of Object.entries(LEAVE_WAITING)) {
    test(`#839: ペインが無いまま${cause}間の見送りは 1 件で、${how}と解消を 1 件記録する`, async t => {
      const context = await make(t);
      const { w, outcomes } = context;
      for (let i = 0; i < 4; i++) await w.runtime.tick();
      assert.equal(w.view().termId, null);
      assert.deepEqual(outcomes(), ['deferred']);
      await leave(context);
      // 停止・削除・定義を戻す操作は、次の周期を待たずに解消する。
      if (['停止する', '定義を削除する', '定義を元へ戻す'].includes(how)) assert.deepEqual(outcomes(), ['deferred', 'resolved']);
      for (let i = 0; i < 6; i++) await w.runtime.tick();
      assert.deepEqual(outcomes(), ['deferred', 'resolved']);
      if (how === '起動する') assert.deepEqual([w.view().engine, w.view().status], [context.to, 'running']);
      if (how === '起動の失敗が上限に達する') assert.equal(w.view().failures, 3);
    });
  }
}

for (const [cause, make] of Object.entries(WAITING_WITHOUT_PANE)) {
  test(`#839: ペインが無いまま${cause}間に停止し、周期を挟まず再開して同じ理由で待つと、新しい見送りを記録する`, async t => {
    const { w, outcomes } = await make(t);
    await w.runtime.stop('one');
    assert.deepEqual(outcomes(), ['deferred', 'resolved']);
    await w.runtime.resume('one');
    assert.deepEqual(outcomes(), ['deferred', 'resolved', 'deferred']);
  });
  test(`#839: ペインが無いまま${cause}間の停止の保存に失敗した回は、見送りを閉じない`, async t => {
    const { w, outcomes } = await make(t);
    failSaves(w, value => value.stopped === true);
    await assert.rejects(w.runtime.stop('one'));
    assert.deepEqual(outcomes(), ['deferred']);
  });
  for (const [how, leave] of [['定義を元へ戻し', ({ w, back }) => define(w, back)], ['定義を削除し', ({ w }) => w.runtime.reconcile({ agents: [], error: '' })]]) {
    test(`#839: ペインが無いまま${cause}間に${how}、調停を待たず元の切り替えを保存し直すと、新しい見送りを記録する`, async t => {
      const context = await make(t);
      const { w, outcomes, to } = context;
      await Promise.all([leave(context), define(w, to)]);
      assert.deepEqual(outcomes(), ['deferred', 'resolved', 'deferred']);
    });
  }
}

// ─── 一度読めた最新の会話 ID の保存に失敗し、次に起動結果を読めない回（A87） ───
const LOST_PATHS = ['周期の確認', '定義の保存からの起動', '起動の準備の間', '初回の復元', '復元の再試行', '停止の要求', '停止のやり直し'];
for (const switching of [false, true]) {
  for (const route of LOST_PATHS) {
    test(`#839 A87: 読めた最新の会話 ID を保存できないあと起動結果を読めなくても、保存できるまで手放さず最新の ID で再開する × ${switching ? '切り替え中' : '同じエンジン'} × ${route}`, async t => {
      const w = world(t);
      const codex = await bootCodexRecorded(w);
      const engine = switching ? 'claude' : 'codex';
      if (switching) {
        w.state.snapshot = { ...screenOf('codex'), externalWaiting: true };
        await define(w, 'claude');
      }
      w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
      const stopping = route.startsWith('停止');
      let target = w;
      let allow;
      let seen;
      if (route === '初回の復元' || route === '復元の再試行') {
        writeResult(codex, '最新の ID');
        await w.runtime.close();
        target = world(t, { directory: w.directory, panes: new Map() });
        seen = watchSaved(target, codex.token);
        allow = failSaves(target, value => value.conversationId === NEW);
        if (route === '復元の再試行') target.state.locate = () => { throw new Error('tmux unavailable'); };
        await define(target, engine);
        if (route === '復元の再試行') { target.state.locate = null; await target.runtime.tick(); }
      } else {
        seen = watchSaved(w, codex.token);
        allow = failSaves(w, value => value.conversationId === NEW);
        if (stopping) {
          if (route === '停止のやり直し') { w.state.failStops = 1; await assert.rejects(w.runtime.stop('one')); }
          w.state.onStopPane = () => { w.state.onStopPane = null; writeResult(codex, '最新の ID'); };
          if (route === '停止の要求') await w.runtime.stop('one'); else await w.runtime.tick();
        } else {
          writeResult(codex, '最新の ID');
          if (route === '起動の準備の間') {
            loseDuringPreparation(t, w);
            await define(w, engine, '変更');
          } else {
            w.panes.delete('5');
            if (route === '周期の確認') await w.runtime.tick();
            else await define(w, engine, '変更');
          }
        }
      }
      assert.equal(stored(target).ownerToken, codex.token, '保存に失敗した回は手放さない');
      writeResult(codex, 'unreadable');
      await target.runtime.tick();
      await target.runtime.tick();
      assert.equal(stored(target).ownerToken, codex.token, '回復する前は手放さない');
      allow();
      await target.runtime.tick();
      assert.notEqual(stored(target).ownerToken, codex.token, '手放す');
      assert.equal(seen.id, NEW, '手放す前に保存した会話 ID');
      if (stopping) await target.runtime.resume('one');
      await target.runtime.tick();
      target.state.snapshot = null;
      if (switching) await define(target, 'codex');
      assertResumed(target, 'codex', { conversationId: NEW });
    });
  }
}

test('#839 A87: 終了の指示の直前に読めた会話 ID を保存できないあと起動結果を読めなくても、指示を送らず、保存できてから最新の ID を控える', async t => {
  const w = world(t);
  const codex = await bootCodexRecorded(w);
  writeResult(codex, '最新の ID');
  const allow = failSaves(w, value => value.conversationId === NEW);
  w.state.snapshot = { ...screenOf('codex'), gen: w.state.gen };
  await define(w, 'claude');
  assert.deepEqual(w.state.signals, []);
  writeResult(codex, 'unreadable');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.deepEqual([w.state.signals, stored(w).ownerToken], [[], codex.token]);
  allow();
  await w.runtime.tick();
  assert.equal(w.view().engine, 'claude');
  assert.equal(stored(w).previousConversation.conversationId, NEW);
});

test('#839 A87: 控えより新しい会話 ID が届いたら、起動結果を読めなくても新しい ID を保存する', async t => {
  const w = world(t);
  const codex = await bootCodexRecorded(w);
  seedCodex(w, OTHER);
  writeResult(codex, '最新の ID');
  const allow = failSaves(w, value => [NEW, OTHER].includes(value.conversationId));
  w.panes.delete('5');
  await w.runtime.tick();
  assert.equal(w.runtime.rememberConversation('one', codex.token, OTHER), true);
  writeResult(codex, 'unreadable');
  await w.runtime.tick();
  allow();
  const seen = watchSaved(w, codex.token);
  await w.runtime.tick();
  assert.equal(seen.id, OTHER);
});

test('#839 A87: 持ち主が替わったあとは、前の起動で控えた会話 ID を使わない', async t => {
  const w = world(t);
  const codex = await bootCodexRecorded(w);
  seedCodex(w, OTHER);
  writeResult(codex, '最新の ID');
  const allow = failSaves(w, value => value.conversationId === NEW);
  w.panes.delete('5');
  await w.runtime.tick();
  allow();
  await w.runtime.tick();
  await w.runtime.tick();
  const token = w.view().ownerToken;
  assert.notEqual(token, codex.token);
  assert.equal(w.runtime.rememberConversation('one', token, OTHER), true);
  writeResult({ token, file: ticketPath(w, token) + '.result' }, 'unreadable');
  const seen = watchSaved(w, token);
  w.panes.delete('5');
  await w.runtime.tick();
  await w.runtime.tick();
  assert.equal(seen.id, OTHER);
  assert.equal(stored(w).conversationId, OTHER);
});

// ─── 周期の監視が、終了の指示の前に見送った回の記録 ───

for (const [label, route, fail] of [
  ['停止の記録を保存できない', '一覧外', w => { w.state.failLedger = true; }],
  ['プロセス表を取れない', '一覧外', w => { w.state.onList = () => { throw new Error('ps failed'); }; }],
  ['会話の控えを保存できない（kill-pane だけ）', 'kill-pane だけ', w => failSaves(w, value => !!value.previousConversation)],
]) {
  test(`#839: 周期の監視が一覧から外れた旧 AI の終了を${label}で見送ったら、見送りに固定コードを残す`, async t => {
    const { w, held, run } = await beforeStopping(t, route, '周期の監視');
    fail(w);
    await run();
    assert.deepEqual([held.signals, held.kills], [[], []], '終了の指示は送らない');
    assert.equal(w.view().engine, 'claude');
    assert.deepEqual(w.state.deferred.filter(args => args[4] === 'pre-stop-failed').map(args => [args[0], args[1], args[3]]), [['restart', 'one', 'unknown']]);
  });
}
test('#839: 周期の監視が終了の指示のあと会話の保存を待つ回は、指示の前の見送りにしない', async t => {
  const { w, original, held, run } = await beforeStopping(t, '一覧外', '周期の監視');
  // 終了の指示のあとに会話 ID が変わり、保存できないため、ペインを手放せない。
  const file = ticketPath(w, original.token);
  w.state.onSignal = () => { writePrivate(file, { ...readTicket(w, original.token), conversationId: OTHER }); failSaves(w, () => true); };
  await run();
  assert.ok(held.signals.length > 0, '終了の指示を送る');
  assert.equal(stored(w).ownerToken, original.token, '手放さずに待つ');
  assert.deepEqual(w.state.deferred.filter(args => args[4] === 'pre-stop-failed'), []);
});

test('#839: 周期の監視は、控えの会話が別の作業フォルダで見つかる間、終了の指示を送らず数えず、見送りに固定コードを残す', async t => {
  const { w, folder, original, held, launched } = await waitingResume(t);
  MISMATCHES['フォルダの移動'](w, folder, original.conversationId);
  w.state.deferred.length = 0;
  await driveMismatch(w, held, '一覧外（周期の監視）');
  assert.deepEqual([held.signals, held.kills, w.state.written], [[], [], launched]);
  assert.equal(w.view().failures, 0);
  const logged = w.state.deferred.filter(args => args[4] === 'pre-stop-failed');
  assert.ok(logged.length > 0);
  assert.deepEqual([logged[0][0], logged[0][1], logged[0][3]], ['restart', 'one', 'unknown']);
});

for (const [label, mismatch] of [['戻り先だけが変わった回', false], ['戻り先が変わり、別の作業フォルダでも見つかる回', true]]) {
  test(`#839: 周期の監視は、${label}は見送りを記録しない`, async t => {
    // 元の Claude の会話へ戻ったあと、控えを消す前の起動し直し。
    const { w, folder, original } = await bootInFolder(t, 'claude');
    await define(w, 'codex');
    await define(w, 'claude');
    assert.equal(stored(w).previousConversation?.conversationId, stored(w).conversationId);
    w.state.snapshot = { ...idle(w.state.gen), externalWaiting: true };
    await define(w, 'claude', '変更');
    const held = holdOnTmux(w);
    w.panes.delete('5');
    w.state.snapshot = null;
    if (mismatch) MISMATCHES['フォルダの移動'](w, folder, original.conversationId);
    w.state.deferred.length = 0;
    let changed = false;
    // プロセス表の照会の間（会話の検索のあと、終了の直前の確認の前）に、戻り先を変える。
    w.state.onList = () => { changed ||= w.runtime.rememberConversation('one', w.view().ownerToken, OTHER); };
    await w.runtime.tick();
    assert.equal(changed, true);
    assert.deepEqual([held.signals, held.kills], [[], []]);
    assert.deepEqual(w.state.deferred.filter(args => args[4] === 'pre-stop-failed'), []);
  });
}

// ─── 引き継ぎの候補は、元の会話と同じフォルダで開く（A89） ───
// 稼働中のフォルダは folder、開始フォルダは other、ペインは現在地を持たない状態で、引き継ぎの候補を起動する。
async function candidateInFolder(t, { beforeLaunch = () => {} } = {}) {
  let responded = false;
  const answer = () => { responded = true; };
  const w = world(t, null, { ...handoffDeps(), completionSeen: async () => (responded ? 'ack' : false) });
  const folder = path.join(fs.realpathSync(w.directory), 'work');
  const other = path.join(fs.realpathSync(w.directory), 'other');
  fs.mkdirSync(folder);
  fs.mkdirSync(other);
  w.state.startupDir = folder;
  const original = await boot(w);
  const conversations = path.join(w.directory, 'claude', 'projects', encodeClaudeProjectDirName(folder));
  fs.mkdirSync(conversations, { recursive: true });
  const seed = id => fs.writeFileSync(path.join(conversations, `${id}.jsonl`), '{}\n');
  seed(original.conversationId);
  w.state.startupDir = other;
  delete w.panes.get('5').cwd;
  w.state.snapshot = null;
  await w.runtime.tick();
  beforeLaunch(folder);
  for (let i = 0; i < 3 && !stored(w).handoff?.candidateToken; i++) await w.runtime.tick();
  assert.equal(stored(w).handoff?.phase, 'switching');
  assert.notEqual(w.view().ownerToken, original.token, '候補を起動した');
  return { w, answer, folder, other, original, seed };
}

test('#839 A89: 確定の前に別のエンジンへ切り替えて戻すと、元の会話が元のフォルダで開く', async t => {
  const { w, folder, original } = await candidateInFolder(t);
  assert.deepEqual([current(w).cwd, current(w).resumeFolder, stored(w).cwd], [folder, folder, folder]);
  w.state.snapshot = null;
  await define(w, 'codex');
  await w.runtime.tick();
  await define(w, 'claude');
  await w.runtime.tick();
  assertResumedIn(w, 'claude', original, folder);
});

test('#839 A89: 候補の起動のあとに開き直しても、元の会話が元のフォルダで開く', async t => {
  const { w, folder, original } = await candidateInFolder(t);
  await w.runtime.close();
  const next = world(t, { directory: w.directory, panes: w.panes }, handoffDeps());
  next.state.startupDir = path.join(fs.realpathSync(w.directory), 'other');
  await define(next, 'codex');
  await next.runtime.tick();
  await define(next, 'claude');
  await next.runtime.tick();
  assert.equal(stored(next).cwd, folder);
  assertResumedIn(next, 'claude', original, folder);
});

for (const [label, gone] of [['元のフォルダで開けた', false], ['元のフォルダが無くなっていた', true]]) {
  test(`#839 A89: ${label}引き継ぎを確定すると、そのあとの起動し直しで新しい会話を再開する`, async t => {
    const { w, answer, folder, other, seed } = await candidateInFolder(t, { beforeLaunch: dir => { if (gone) fs.rmdirSync(dir); } });
    const opened = gone ? other : folder;
    const candidate = stored(w).handoff.candidateId;
    assert.equal(current(w).cwd, opened);
    assert.equal(stored(w).cwd, folder, '確定するまで、元の会話のフォルダのまま');
    if (gone) {
      const dir = path.join(w.directory, 'claude', 'projects', encodeClaudeProjectDirName(opened));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${candidate}.jsonl`), '{}\n');
    } else seed(candidate);
    runCli(w);
    answer();
    for (let i = 0; i < 3 && stored(w).handoff; i++) await w.runtime.tick();
    assert.deepEqual([stored(w).handoff, stored(w).conversationId, stored(w).cwd], [undefined, candidate, opened]);
    w.state.snapshot = null;
    await define(w, 'claude', '変更');
    await w.runtime.tick();
    assert.deepEqual([w.view().conversationId, current(w).conversationId], [candidate, candidate]);
  });
}

// ─── 停止のやり直しの途中の「再開」（A90） ───
for (const when of ['周期のやり直しの待ちの間', '停止の直後']) {
  test(`#839 A90: ${when}に再開しても、利用者の停止は失敗に数えず、終了を始めた印も付けない`, async t => {
    const w = world(t);
    await boot(w);
    exitCli(w);
    const launched = w.state.written.length;
    let marked = 0;
    const mark = w.state.ledger.markStarted;
    w.state.ledger.markStarted = (...args) => { marked++; return mark(...args); };
    if (when === '停止の直後') {
      await Promise.all([w.runtime.stop('one'), w.runtime.resume('one')]);
    } else {
      w.state.failStops = 1;
      await assert.rejects(w.runtime.stop('one'));
      let resumed;
      w.state.onStopPane = () => { w.state.onStopPane = null; resumed = w.runtime.resume('one'); };
      await w.runtime.tick();
      await resumed;
    }
    await w.runtime.tick();
    assert.deepEqual([stored(w).failures, stored(w).countedOwnerToken, marked, w.state.written.length], [0, undefined, 0, launched + 1]);
    assert.notEqual(w.view().status, 'error');
  });
}

// ─── 復元で消えていた起動の起動票と起動結果を片付ける（A91） ───
test('#839 A91: 閉じて開き直すことをくり返しても、起動票と復元の照会は増えない', async t => {
  let w = world(t);
  const original = await boot(w);
  const lookups = [];
  for (let i = 0; i < 5; i++) {
    await w.runtime.close();
    w = world(t, { directory: w.directory, panes: new Map() });
    let asked = 0;
    w.state.locate = () => { asked++; return null; };
    await define(w, 'claude');
    await w.runtime.tick();
    lookups.push(asked);
    assert.equal(w.launchFiles().length, 1, `${i + 1} 回目`);
  }
  assert.deepEqual(lookups, [1, 1, 1, 1, 1]);
  assertResumed(w, 'claude', original);
});

for (const [label, restoreFirst, leave] of [
  ['周期の手放し', false, async () => {}],
  ['停止', false, w => w.runtime.stop('one')],
  ['所有権の再照合', true, async () => {}],
]) {
  test(`#839 A91: 会話を保存できない間は起動票と起動結果を残し、保存できたら片付ける（${label}）`, async t => {
    const w = world(t);
    const codex = await bootCodexUnrecorded(w);
    const ticket = ticketPath(w, codex.token);
    await w.runtime.close();
    const next = world(t, { directory: w.directory, panes: new Map() });
    const allow = failSaves(next, value => value.conversationId === CONVERSATION);
    if (restoreFirst) next.state.locate = () => { throw new Error('tmux unavailable'); };
    await define(next, 'codex');
    if (restoreFirst) assert.equal(fs.existsSync(ticket), true, '照会できない回は残す');
    next.state.locate = null;
    await next.runtime.tick();
    await leave(next);
    assert.deepEqual([fs.existsSync(ticket), fs.existsSync(codex.file)], [true, true]);
    allow();
    await next.runtime.tick();
    await next.runtime.tick();
    assert.deepEqual([fs.existsSync(ticket), fs.existsSync(codex.file)], [false, false]);
  });
}

// ─── 起動し直しの間の、端末への入力の固定（#840） ───

const { createLaunchInputQuietWindow, isUnsolicitedTerminalNotification } = require('../utils/launchInputQuiet');
const { containsUserTerminalInput, isTerminalQueryReplyOnly, isTerminalFocusNotificationOnly } = require('../utils/terminalUserInput');
const { splitTerminalReports } = require('../utils/terminalReports');
const restartHoldRules = require('../utils/residentRestartHold');

// 本体の terminal:input をそのまま動かす。ペインへ書いた文字・下の欄の知らせ・信頼確認の自動 Enter の解除を記録する。
function terminalInput(w, termId = '5') {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const from = source.indexOf("ipcMain.on('terminal:input'");
  assert.ok(from >= 0);
  const log = { written: [], held: [], disarmed: [] };
  w.panes.get(termId).write = data => log.written.push(data);
  let handler;
  vm.runInNewContext(source.slice(from, source.indexOf('\n});\n', from) + 4), {
    ipcMain: { on: (channel, listener) => { handler = listener; } }, isInternalBrowserSender: () => true, ptys: w.panes, console, win: null,
    get residentRuntime() { return w.runtime; }, notifyResidentHeldInput: id => log.held.push(id),
    launchInputQuiet: createLaunchInputQuietWindow(), silentWriteRefresher: { noteWrite() {} }, userInputRevisions: { note() {} },
    disarmTrustAutomationForUserInput: (id, data) => log.disarmed.push(data),
    paneLaunchRuns: { noteInput() {} },
    containsUserTerminalInput, isTerminalQueryReplyOnly, isTerminalFocusNotificationOnly, isUnsolicitedTerminalNotification, splitTerminalReports,
  });
  return { log, type: (data, kind) => handler({}, termId, data, kind) };
}
const FOCUS_IN = '\x1b[I';
const CURSOR_REPLY = '\x1b[12;1R';
const takeHeld = w => w.runtime.handoff.takeHeld('one').join('');
// 起動した AI を生存確認で確かめ、固定を解くまで進める。
async function releaseHold(w) {
  w.state.time = (w.state.time || Date.now()) + 2000;
  await w.runtime.tick();
  w.state.snapshot = { ...idle(w.state.gen) };
  await w.runtime.pollRestartHolds();
}
async function restartWorld(t, deps = handoffDeps()) {
  const w = world(t, null, deps);
  const original = await boot(w);
  return { w, original, input: terminalInput(w) };
}

test('#840: 定義の保存で起動し直す間の文字と Enter は、PTY へ書かず下の欄へ預かり、起動できて入力欄が出たら端末へ戻る', async t => {
  const { w, input } = await restartWorld(t);
  input.type('a');
  assert.deepEqual(input.log.written, ['a'], '起動し直す前は、そのまま届く');
  input.log.written.length = 0; input.log.disarmed.length = 0;
  w.state.afterStopHook = () => { // 旧 AI が終了し、起動コマンドを書く前（ペインはシェル）。
    input.type('rm -rf build');
    input.type('\r');
    input.type('\x03');
    input.type(FOCUS_IN);
    input.type(CURSOR_REPLY);
  };
  await define(w, 'claude', '変更');
  assert.deepEqual(input.log.written, [CURSOR_REPLY], '端末の問い合わせへの返事だけを通す');
  assert.deepEqual(input.log.disarmed, [], '預かっただけの入力では、信頼確認の自動 Enter を止めない');
  assert.deepEqual(input.log.held, ['5']);
  assert.equal(w.view().restartHold.cause, 'definition');
  input.type(' && ls'); // 起動コマンドを書いたあと、AI が入力を受け付ける前。
  input.type('\r');
  input.type(FOCUS_IN);
  assert.deepEqual(input.log.written, [CURSOR_REPLY, FOCUS_IN], '起動コマンドのあとの通知は、新しい AI へ通す');
  assert.equal(takeHeld(w), 'rm -rf build && ls', 'Enter は預からず、文字だけを欄へ渡す');
  await releaseHold(w);
  assert.equal(w.view().restartHold, undefined);
  input.type('b');
  assert.equal(input.log.written.at(-1), 'b');
});

test('#840: 画面を判定できないときは、AI が動いていると確かめてから 10 秒で戻す。始めて 1 秒以内には戻さない', async t => {
  const { w } = await restartWorld(t);
  w.state.time = 1_000_000;
  await define(w, 'claude', '変更');
  w.state.time += 100;
  await w.runtime.tick(); // 生存確認。
  w.state.snapshot = idle(w.state.gen);
  await w.runtime.pollRestartHolds();
  assert.equal(w.runtime.handoff.isRestarting('5'), true, '帯と固定は、最低 1 秒保つ');
  w.state.noScreen = true;
  w.state.time += 9_800;
  await w.runtime.pollRestartHolds();
  assert.equal(w.runtime.handoff.isRestarting('5'), true);
  w.state.time += 200;
  await w.runtime.pollRestartHolds();
  assert.equal(w.runtime.handoff.isRestarting('5'), false);
});

test('#840: AI が動いたと確かめられなければ、15 秒で時間がかかっていること、120 秒で確認できないことを伝え、固定は続ける', async t => {
  const { w } = await restartWorld(t);
  w.state.time = 1_000_000;
  await define(w, 'claude', '変更');
  assert.equal(w.view().restartHold.stage, 'restarting');
  for (const [at, stage] of [[15_000, 'slow'], [119_999, 'slow'], [120_000, 'unconfirmed']]) {
    w.state.time = 1_000_000 + at;
    await w.runtime.pollRestartHolds();
    assert.equal(w.view().restartHold.stage, stage, String(at));
  }
  assert.equal(w.runtime.handoff.isRestarting('5'), true);
});

test('#840: 起動の失敗の自動の再試行の間は固定を続け、3 回失敗して異常になったら端末への入力を戻す。預かった文はシェルへ書かない', async t => {
  const { w, input } = await restartWorld(t);
  w.state.afterStopHook = () => input.type('dangerous command');
  w.state.failAfterStop = new Error('launch failed');
  await define(w, 'claude', '変更');
  assert.equal(w.view().failures, 1);
  for (let i = 0; i < 4 && w.view().status !== 'error'; i++) {
    assert.equal(w.runtime.handoff.isRestarting('5'), true, `再試行の間も固定する（${w.view().failures} 回目）`);
    input.type('\r');
    w.state.failAfterStop = new Error('launch failed');
    await w.runtime.tick();
  }
  assert.equal(w.view().status, 'error');
  assert.equal(w.runtime.handoff.isRestarting('5'), false);
  assert.equal(w.view().restartHold, undefined);
  assert.deepEqual(w.view().restartFailed, { keptEngine: null });
  assert.deepEqual(input.log.written, []);
  assert.equal(takeHeld(w), 'dangerous command', '預かった文は欄に残る');
  input.type('ls');
  assert.deepEqual(input.log.written, ['ls'], '異常のあとは、シェルを操作できる');
});

test('#840: エンジンの切り替えに失敗して異常になったら、元の会話が残るエンジンだけを画面へ渡し、会話の ID は渡さない', async t => {
  const { w, original } = await restartWorld(t);
  w.state.failAfterStop = new Error('launch failed');
  await define(w, 'codex');
  for (let i = 0; i < 4 && w.view().status !== 'error'; i++) { w.state.failAfterStop = new Error('launch failed'); await w.runtime.tick(); }
  assert.deepEqual(w.view().restartFailed, { keptEngine: 'claude' });
  assert.ok(!JSON.stringify(w.view().restartFailed).includes(original.conversationId));
});

test('#840: AI が自分で終了して自動で起動し直す間も固定する', async t => {
  const { w, input } = await restartWorld(t, { ...handoffDeps(), realAlive: false });
  w.state.exited = true;
  w.state.cli = false;
  w.state.afterStopHook = () => { input.type('ls'); input.type('\r'); };
  await w.runtime.tick();
  assert.equal(w.runtime.handoff.isRestarting('5'), true);
  w.state.exited = false;
  for (let i = 0; i < 3 && w.state.written.length < 2; i++) await w.runtime.tick();
  assert.equal(w.view().restartHold.cause, 'exit');
  assert.deepEqual(input.log.written, []);
});

for (const [label, leave] of [['停止', w => w.runtime.stop('one')], ['定義の削除', w => w.runtime.reconcile({ agents: [], error: '' })]]) {
  test(`#840: 起動し直している間の${label}で、固定を解く`, async t => {
    const { w } = await restartWorld(t);
    await define(w, 'claude', '変更');
    assert.equal(w.runtime.handoff.isRestarting('5'), true);
    await leave(w);
    assert.equal(w.runtime.handoff.isRestarting('5'), false);
  });
}

test('#840: 起動し直している間は、スマートフォンの送信を予約せず、欄の文は預けるだけで配らない', async t => {
  const delivered = [];
  const items = [];
  const { w } = await restartWorld(t, { ...handoffDeps(), deliverText: async (...args) => { delivered.push(args); return 'delivered'; },
    pending: { setState() {}, list: () => items.slice(), add: (id, text) => { const item = { id: 'p1', text, state: 'queued' }; items.push(item); return { ok: true, item }; }, remove() {} } });
  await define(w, 'claude', '変更');
  assert.deepEqual(w.runtime.handoff.reserveSend('5'), { ok: false, reason: 'restarting' });
  assert.deepEqual(await w.runtime.handoff.sendNow('one', '今すぐ送る文'), { ok: false, reason: 'unavailable' });
  assert.equal(w.runtime.handoff.addPending('one', '済んだら送る文').ok, true);
  w.state.snapshot = null;
  w.state.noScreen = true;
  await w.runtime.tick();
  assert.equal(delivered.length, 0, '固定の間は、預けた文を配らない');
});

test('#840: 起動コマンドの前の Ctrl+C は、使い回すペインの起動し直しだけで送り、指定が無ければ書き込みは変わらない', async t => {
  const w = world(t);
  await boot(w);
  wireMainRestart(w);
  await define(w, 'claude', '変更');
  assert.equal(w.state.clears, 1);

  const writes = [];
  const pane = w.panes.get('5');
  pane.write = data => writes.push(data);
  const launch = extra => ({ cancelPending() {}, beforeWrite: () => ({}), prepareWrite: async () => ({ status: 'skipped', command: 'claude --x' }),
    afterStop: () => true, activate: async () => {}, isCurrent: () => true, ...extra });
  w.state.cli = false;
  const run = extra => w.state.mainContext.restartAgentInTerminal(pane, { termId: '5', engine: 'claude' }, { residentCommand: 'claude --x' }, launch(extra));
  await run({});
  const plain = writes.splice(0);
  await run({ clearInput: true });
  assert.ok(plain.length > 0 && !plain.includes('\x03'));
  assert.deepEqual(writes, ['\x03', ...plain]);
});

// ─── 固定を解く条件と、固定の持ち主（#840） ───

// 定義の保存で起動し直し、起動した AI を 1 回生存確認したところまで進める（固定はまだ解けていない）。
async function verifying(t, deps = handoffDeps()) {
  const f = await restartWorld(t, deps);
  f.w.state.time = 1_000_000;
  await define(f.w, 'claude', '変更');
  f.w.state.time += 2000;
  await f.w.runtime.tick();
  assert.equal(f.w.runtime.handoff.isRestarting('5'), true);
  return f;
}
const restartingNow = w => w.runtime.handoff.isRestarting('5');

for (const [label, confirm] of [['周期の確認', w => w.runtime.tick()], ['解除の直前の確認', async () => {}]]) {
  test(`#840: 生存を確かめたあと、${label}で確かめられなくなったら、10 秒たっても固定を解かない`, async t => {
    const { w } = await verifying(t);
    w.state.noScreen = true;
    await w.runtime.pollRestartHolds(); // 10 秒の数え始め。
    w.state.live = null;
    await confirm(w);
    w.state.time += 10_000;
    await w.runtime.pollRestartHolds();
    await w.runtime.pollRestartHolds();
    assert.equal(restartingNow(w), true);
    w.state.live = true; // 確かめられたら、そこから 10 秒で解く。
    await w.runtime.tick();
    await w.runtime.pollRestartHolds();
    w.state.time += 10_000;
    await w.runtime.pollRestartHolds();
    assert.equal(restartingNow(w), false);
  });
}

test('#840: 画面を根拠に解く回は、確かめている間に画面が変わったら解かず、次の回で確かめ直す', async t => {
  const { w } = await verifying(t);
  w.state.snapshot = idle(w.state.gen);
  w.state.onAlive = () => { w.state.gen++; };
  await w.runtime.pollRestartHolds();
  assert.equal(restartingNow(w), true);
  w.state.onAlive = null;
  w.state.snapshot = idle(w.state.gen);
  await w.runtime.pollRestartHolds();
  assert.equal(restartingNow(w), false);
});

// 終了の指示の前に見送る起動し直し。
// 画面の変化は終了の直前の確認の前に外れ、もう一方は確認を通って固定に触れたあとで見送る。
const deferAfterGate = w => {
  w.state.mainRestart = async (...args) => { args[7]({ willSignal: true }); w.state.mainRestart = null; return 'deferred'; };
};
const DEFERRALS = { '画面の変化で見送る': w => { w.state.hook = () => { w.state.gen++; }; }, '終了の直前の確認のあとで見送る': deferAfterGate };
// 定義の起動し直しは進めず（画面を取れない）、残っている固定の確認だけを 10 秒の経路で進める。
async function releaseWithoutScreen(w) {
  w.state.screenAvailable = () => false;
  w.state.time += 2000;
  await w.runtime.tick();
  await w.runtime.pollRestartHolds();
  w.state.time += 10_000;
  await w.runtime.pollRestartHolds();
}
for (const [label, deferNext] of Object.entries(DEFERRALS)) {
  test(`#840: 続けて保存した起動し直しを${label}回は、先の起動の固定を解かず、先の起動の確認を続ける`, async t => {
    const { w } = await restartWorld(t);
    w.state.time = 1_000_000;
    await define(w, 'claude', '変更');
    const launched = w.state.restarts;
    deferNext(w);
    await define(w, 'claude', '再変更');
    assert.equal(w.state.restarts - launched <= 1, true);
    assert.equal(restartingNow(w), true);
    await releaseWithoutScreen(w);
    assert.equal(restartingNow(w), false, '先の起動を確かめられれば解ける');
  });
}

test('#840: 見送った回が始めた固定は、元の AI の生存を確かめられるまで解かない', async t => {
  const { w } = await restartWorld(t);
  w.state.time = 1_000_000;
  deferAfterGate(w);
  w.state.live = null;
  await define(w, 'claude', '変更');
  assert.equal(restartingNow(w), true);
  w.state.live = true;
  await releaseWithoutScreen(w);
  assert.equal(restartingNow(w), false);
});

test('#840: 見送った回が始めた固定は、元の AI の生存を確かめられたら、その場で解く', async t => {
  const { w } = await restartWorld(t);
  deferAfterGate(w);
  await define(w, 'claude', '変更');
  assert.equal(restartingNow(w), false);
});

test('#840: 画面が貼り付けと識別した入力と、形の違う端末の返事は、固定の間は PTY へ書かず下の欄へ預かる', async t => {
  const { w, input } = await restartWorld(t);
  w.state.afterStopHook = () => {
    input.type('\x1b]10;\nabc\n\x07', 'paste');
    input.type('\x1b]11;\nxyz\n\x07');
  };
  await define(w, 'claude', '変更');
  assert.deepEqual(input.log.written, []);
  assert.deepEqual(input.log.held, ['5', '5']);
});

test('#840: 引き継ぎの固定が残る間に起動し直しが始まっても、通知は PTY へ書かず、打鍵は信頼確認の自動 Enter を止めない', async t => {
  const { w, input } = await restartWorld(t);
  w.state.afterStopHook = () => {
    const entry = w.runtime.handoff.byTermId('5');
    entry.record.discardedTokens = ['33333333-3333-4333-8333-333333333333'];
    input.type(FOCUS_IN);
    input.type('abc');
    delete entry.record.discardedTokens;
  };
  await define(w, 'claude', '変更');
  assert.deepEqual(input.log.written, []);
  assert.deepEqual(input.log.disarmed, []);
  assert.equal(takeHeld(w), 'abc');
});

test('#840: 起動し直しの間の送信の拒否は、残った予約や固定より「起動し直し中」を先に返し、引き継ぎ中の理由は変えない', async t => {
  const { w } = await restartWorld(t, { ...handoffDeps(), realAlive: false });
  const reservation = w.runtime.handoff.reserveSend('5');
  assert.equal(reservation.ok, true);
  w.state.exited = true;
  w.state.cli = false;
  w.state.screenAvailable = () => false;
  w.state.failAfterStop = new Error('launch failed');
  await w.runtime.tick(); // 送信の予約が残ったまま、自動の復旧が始まる。
  assert.equal(restartingNow(w), true);
  assert.equal(w.runtime.handoff.reserveSend('5').reason, 'restarting');
  const entry = w.runtime.handoff.byTermId('5');
  entry.record.handoff = { phase: 'switching', candidateToken: '33333333-3333-4333-8333-333333333333' };
  assert.equal(w.runtime.handoff.reserveSend('5').reason, 'holding');
});

test('#840: 預かった文は、続けて保存した定義を反映した AI にだけ届ける', async t => {
  const items = [];
  const delivered = [];
  const { w } = await restartWorld(t, { ...handoffDeps(), measure: async () => ({ percent: 10, source: 'test' }),
    deliverText: async ({ record, text }) => { delivered.push([text, record.definitionHash]); return 'delivered'; },
    pending: { setState() {}, list: () => items.slice(), add: (id, text) => { const item = { id: 'p1', text, state: 'queued' }; items.push(item); return { ok: true, item }; },
      remove() { items.length = 0; } } });
  w.state.time = 1_000_000;
  await define(w, 'claude', '変更');
  assert.equal(w.runtime.handoff.addPending('one', '依頼').ok, true);
  w.state.screenAvailable = () => false; // 2 回目の保存の起動し直しは、いったん見送る。
  await define(w, 'claude', '再変更');
  w.state.time += 2000;
  await w.runtime.tick(); // 先の起動の生存確認。
  w.state.screenAvailable = undefined;
  w.state.snapshot = idle(w.state.gen);
  await w.runtime.pollRestartHolds(); // 2 秒の周期より先に、先の起動の固定が解ける。
  assert.equal(restartingNow(w), false);
  await w.runtime.tick(); // 配達より後に、2 回目の定義で起動し直す。
  assert.deepEqual(delivered, []);
  await releaseHold(w);
  await w.runtime.tick();
  assert.deepEqual(delivered, [['依頼', definitionHash(agent('再変更'))]]);
});

test('#840: 終了の指示のあと確かめられなければ異常で固定を続け、そこで停止すると固定も自動の起動し直しも止まる', async t => {
  const { w } = await restartWorld(t);
  w.state.unkillable = true;
  w.state.stopTimeout = 100;
  await define(w, 'claude', '変更');
  assert.deepEqual([w.view().status, w.view().reason], ['error', 'pane-unconfirmed']);
  assert.ok(w.view().restartHold);
  assert.equal(restartingNow(w), true);
  await w.runtime.stop('one');
  assert.equal(restartingNow(w), false);
  const restarts = w.state.restarts;
  await w.runtime.tick();
  await w.runtime.tick();
  assert.equal(w.state.restarts, restarts);
});

// 入力の固定ごとの、端末への入力の行き先。本体の terminal:input をそのまま動かし、引き継ぎと起動し直しの状態は実物の判定へ渡す。
// 行き先は write（端末へそのまま書く）・held（下の欄へ預かる）・drop（書かず、預からない）。
// 各行: 名前・入力・貼り付けか・段階 1/2 を取りやめるか（固定なしの待ち時間）・引き継ぎの固定中の行き先・起動し直しの固定中の行き先（起動コマンドの前 / あと）。
const ROUTE_BEL = '\x07';
const ROUTE_COLOR = '\x1b]10;rgb:ffff/ffff/ffff';
const report = (name, data) => [name, data, false, false, 'write', 'write', 'write'];
const notice = (name, data) => [name, data, false, false, 'write', 'drop', 'write'];
const typed = (name, data, cancels, restart = 'held') => [name, data, false, cancels, 'held', restart, restart];
const pasted = (name, data, cancels, restart = 'held') => [name, data, true, cancels, 'held', restart, restart];
const ROUTE_TABLE = [
  report('返事: カーソル位置', '\x1b[12;1R'),
  report('返事: モードの状態', '\x1b[?2004;1$y'),
  report('返事: 端末の属性', '\x1b[?1;2c'),
  report('返事: 色（BEL 終端）', `${ROUTE_COLOR}${ROUTE_BEL}`),
  report('返事: 色（ST 終端）', `${ROUTE_COLOR}\x1b\\`),
  notice('通知: フォーカス', '\x1b[I'),
  notice('通知: マウス（SGR 形式）', '\x1b[<0;1;1M'),
  notice('通知: マウス（X10 形式）', '\x1b[M !!'),
  ['返事と通知が 1 通', '\x1b[I\x1b[12;1R', false, false, 'write', 'write:\x1b[12;1R', 'write'],
  typed('文字', 'a', true),
  typed('文字と Enter', 'echo a\r', true),
  typed('Enter', '\r', true, 'drop'),
  typed('Ctrl+C', '\x03', true, 'drop'),
  typed('矢印', '\x1b[A', false, 'drop'),
  typed('混在: 返事の前に文字', 'abc\x1b[12;1R', true),
  typed('混在: 色の返事の後ろに文字', `${ROUTE_COLOR}${ROUTE_BEL}abc`, true),
  typed('形の違う返事: 色の返事の形ではない文字列', `\x1b]10;abc${ROUTE_BEL}`, false),
  typed('形の違う返事: 色の返事の中の改行', `${ROUTE_COLOR}\nabc${ROUTE_BEL}`, false),
  typed('形の違う返事: 色の返事の終端なし', ROUTE_COLOR, true),
  typed('形の違う通知: 改行を含むマウスの形', '\x1b[M\r\r\r', false, 'drop'),
  typed('貼り付けの印で囲まれた返事の形（種別なし）', `\x1b[200~${ROUTE_COLOR}${ROUTE_BEL}\x1b[201~`, true),
  pasted('貼り付け: 改行入りの文', 'a\nb', true),
  pasted('貼り付け: 色の返事の形', `${ROUTE_COLOR}${ROUTE_BEL}`, false),
  pasted('貼り付け: 改行を含む色の返事の形', `\x1b]10;\nabc\n${ROUTE_BEL}`, false),
  pasted('貼り付け: カーソル位置の形', '\x1b[12;1R', false),
  pasted('貼り付け: 通知の形', '\x1b[I', false),
  pasted('貼り付け: 印で囲まれた文', '\x1b[200~x\ny\x1b[201~', true),
];
const CANDIDATE = '33333333-3333-4333-8333-333333333333';
const ROUTE_STATES = {
  '固定なし': () => {},
  '引き継ぎの段階 1/2（要点の返答待ち。固定なし）': entry => { entry.record.handoff = { phase: 'summarizing' }; },
  '引き継ぎの段階 1/2（要点の依頼の貼り付け中）': entry => { entry.record.handoff = { phase: 'summarizing' }; entry.sendLock = {}; },
  '引き継ぎの段階 2/2': entry => { entry.record.handoff = { phase: 'switching', candidateToken: CANDIDATE }; },
};

test('#840: 端末への入力の行き先は、貼り付けか・固定の種類・入力の形で決まる', async t => {
  const { w, input } = await restartWorld(t);
  const entry = w.runtime.handoff.byTermId('5');
  const original = entry.record.handoff;
  const run = (data, paste) => {
    Object.assign(input.log, { written: [], held: [], disarmed: [] });
    entry.handoffCancel = null;
    entry.heldInput = [];
    input.type(data, paste ? 'paste' : undefined);
    const held = takeHeld(w);
    const written = input.log.written.join('');
    const route = input.log.written.length ? (written === data ? 'write' : `write:${written}`) : held ? 'held' : 'drop';
    return { route, held, cancelled: entry.handoffCancel === 'input', notified: input.log.held.length, disarmed: input.log.disarmed.length };
  };
  const wrapped = (data, paste) => (paste && !data.startsWith('\x1b[200~') ? `\x1b[200~${data}\x1b[201~` : data);
  const failed = [];
  const check = (label, actual, expected) => {
    for (const [key, value] of Object.entries(expected)) if (actual[key] !== value) failed.push(`${label}: ${key}=${JSON.stringify(actual[key])}（期待 ${JSON.stringify(value)}）`);
  };

  for (const [state, apply] of Object.entries(ROUTE_STATES)) {
    for (const [name, data, paste, cancels, held] of ROUTE_TABLE) {
      entry.record.handoff = original;
      entry.sendLock = null;
      apply(entry);
      const holding = w.runtime.handoff.isHolding('5');
      const route = holding ? held : 'write';
      // 段階 2/2 は取りやめない。依頼の貼り付け中の貼り付けは、形にかかわらず取りやめる。
      const cancelled = state.includes('1/2') && (holding && paste ? true : cancels);
      check(`${state} / ${name}`, run(data, paste), {
        route, held: route === 'held' ? wrapped(data, paste) : '', notified: route === 'held' ? 1 : 0, cancelled,
        // 信頼確認の自動 Enter の解除の呼び出しは、固定の有無で変えない（解除するかは呼び出し先が決める）。
        disarmed: 1,
      });
    }
  }

  entry.record.handoff = original;
  entry.sendLock = null;
  restartHoldRules.beginRestartHold(entry, 'exit', Date.now());
  for (const [name, data, paste, , , before, after] of ROUTE_TABLE) {
    for (const [commandWritten, route] of [[false, before], [true, after]]) {
      entry.restartHold.commandWritten = commandWritten;
      check(`起動し直しの固定（起動コマンドの${commandWritten ? 'あと' : '前'}） / ${name}`, run(data, paste), { route, disarmed: 0 });
    }
  }
  entry.restartHold = null;
  assert.deepEqual(failed, []);
});
