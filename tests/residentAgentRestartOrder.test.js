'use strict';
// 既存のペインでの常駐の起動し直しの順序（準備 → 終了の直前の確認 → 終了 → 持ち主の切り替え → 起動、成功しなければすべて元へ戻す）を、
// 実物のアダプター・ランタイム・stopAgentChildren をつないで確かめる（#730）。
// 本体（main.js）の restart は、同じ順序の模擬（restart 関数）で置き換える。プロセス表・シグナル・ペインの書き込みだけが偽物。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createResidentAdapter } = require('../utils/residentAgentAdapter');
const { createResidentRuntime, definitionHash } = require('../utils/residentAgentRuntime');
const { createResidentFiles, RESTRICTION_VERSION } = require('../utils/residentAgentFiles');
const { stopAgentChildren, STOP_GUARDED } = require('../utils/restartAgent');
const { encodeClaudeProjectDirName } = require('../utils/resumeConversation');

const agent = (role = '実装', engine = 'claude') => ({ id: 'one', engine, model: '', name: 'one', role, persona: '', knowledge: [] });
const idle = gen => ({ engine: 'claude', status: 'idle', lastOutputTime: 0, bracketedPaste: true, cursorX: 2, cursorY: 1,
  lines: [{ text: '────' }, { text: '❯ ' }, { text: '────' }, { text: '? for shortcuts' }], gen });
const gate = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };
const SHELL = 100;

// 1つのアプリの起動に当たるもの。shared を渡すと、同じフォルダ・ペインのまま、ランタイムとアダプターだけを作り直す（アプリの終了のあとの起動）。
function world(t, shared = null, handoffDeps = null) {
  const directory = shared?.directory || fs.mkdtempSync(path.join(os.tmpdir(), 'resident-order-'));
  if (!shared) t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(directory, 'claude');
  t.after(() => { if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfigDir; });
  const panes = shared?.panes || new Map();
  const state = { gen: 1, cli: false, signals: [], written: [], tokenSets: [], marks: 0, screens: 0, restarts: 0,
    hook: null, notes: [], failStops: 0, afterStopHook: null, failAfterStop: null, cancelAfterStop: false, onRestart: null, screenGate: null };
  const files = createResidentFiles(directory);
  const table = () => `${SHELL} 1 Fri Dec 18 09:00:00 2026\n${state.cli ? `200 ${SHELL} Fri Dec 18 10:00:00 2026\n` : ''}`;
  // 本体の startResidents の restart と同じ順序。確認が通ったときだけ画面の識別値を更新する。
  const restart = async (termId, engine, command, isCurrent, configure, canRestart, afterStop) => {
    if (!isCurrent()) return false;
    if (!canRestart()) return 'deferred';
    state.restarts++;
    state.onRestart?.();
    configure({ backgroundWorkSettingsPath: path.join(directory, 'background.json') });
    let guarded = false; let passed = false;
    const guard = () => {
      if (!isCurrent()) { guarded = false; return false; }
      if (!canRestart()) { guarded = 'deferred'; return false; }
      state.marks++; passed = true; return true;
    };
    const stopped = await stopAgentChildren(SHELL, {
      platform: 'darwin',
      listProcesses: async () => { const hook = state.hook; state.hook = null; await hook?.(); return table(); },
      killProcess: (pid, signal) => { state.signals.push([pid, signal]); state.cli = false; },
      beforeFirstSignal: guard,
    }, { pollIntervalMs: 1, termGraceMs: 50, timeoutMs: 2000 });
    if (stopped === STOP_GUARDED) return guarded;
    if (!stopped) return false;
    if (!passed && !guard()) return guarded;
    afterStop();
    const hook = state.afterStopHook; state.afterStopHook = null; hook?.();
    if (state.failAfterStop) { const error = state.failAfterStop; state.failAfterStop = null; throw error; }
    if (state.cancelAfterStop) { state.cancelAfterStop = false; return false; }
    state.written.push(command); state.cli = true;
    return true;
  };
  const adapter = createResidentAdapter({ dataDirectory: directory, files,
    listPtys: () => [...panes], getPty: id => panes.get(id),
    createPane: async () => {
      panes.set('5', { cwd: directory, isTmuxPane: true, windowId: '@5', residentToken: null,
        setResidentToken(value) { state.tokenSets.push(value); this.residentToken = value; } });
      return { termId: '5' };
    },
    getStartupDir: () => directory, restart, stopPane: async id => { if (state.failStops > 0) { state.failStops--; throw new Error('cannot stop'); } panes.delete(id); }, restoreLifecycle: async () => {}, send() {},
    shell: () => '/bin/zsh', executable: process.execPath, listProcesses: async () => new Map() });
  const runtime = createResidentRuntime({ files, ...adapter, ...(handoffDeps ? { alive: async () => true } : {}), handoff: handoffDeps, now: () => state.time || Date.now(), notify: value => state.notes.push({ status: value.status, stopped: value.stopped, termId: value.termId, deleted: value.deleted === true, reason: value.reason, error: value.error }),
    screen: async () => { state.screens++; await state.screenGate?.promise; return state.snapshot || idle(state.gen); },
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
  // 準備中の記録は、新しいエンジンと空の会話 ID のまま（新しいエンジンと旧エンジンの会話 ID が組み合わさって保存されない）。
  assert.equal(during.engine, 'codex');
  assert.equal(during.conversationId, null);
  assert.notEqual(during.saved.conversationId, arrived);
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
