'use strict';
// 保持役との接続の状態（つながった・無いと確かめた・確かめられない）と、出来事ごとの扱い。
//
// 保存する記録（resident-agents/stops.json）
// - server: つながったサーバーの pid・起動時刻・ソケット・実行ファイルの識別情報。消さず、次につながった時に書き換える。
// - handovers: 通常のペインへ戻す相手。定義の削除で一覧に無いとき、起動票を消す前に保存する。
//   トークンを消す前にペインの場所（サーバー・ペイン番号・pid）を足し、画面の受け取り応答か、ペインの不在の確認で消す。
// - panes: 終了を確かめていない配下。シグナルを送る前に保存し、ペインと配下の終了を確かめて消す。
//
// 出来事ごとの扱い
// | 出来事 | connected | absent | unconfirmed |
// |---|---|---|---|
// | 起動時の接続（attach） | 一覧を登録し、server を保存 | 次のペインの作成で新設 | サーバーが無いと確かめるまで、ペインの作成から接続しない |
// | ペインの作成（起動時につなげた・起動後に切れた） | tmux に作る | 新設して server を保存 | 接続は1回。失敗したら、周期の処理が下の条件を確かめるまで接続せず、tmux を使わずに開く |
// | ペインの作成（起動時の接続を待っている・つなげなかった） | - | 新設して server を保存 | tmux を使わずに開く（記録は変えない） |
// | 周期の処理（起動後の接続の失敗のあと） | 消えたソケットだけ作り直させる | 次の作成の接続を許す | 応答があり制御クライアントが無いと確かめたら、次の作成の接続を許す（接続はしない） |
// | 周期の処理（起動時につなげなかったあと） | - | 次の作成の接続を許す | 応答が戻っただけでは許さない |
// | サーバーの識別 | 接続・一覧・作成の応答から控える。単独の照会は非同期で1件にまとめる | - | 控えられない間は、停止の確認で「無い」と扱わない |
//
// 周期の処理は、tmux を保持役にする起動で1つだけ動く（常駐の機能を使わない起動も含む）。
// | 常駐の復元 | 一覧で照合 | 起動する | 起動せず待つ |
// | 定義の削除（一覧に無いペイン） | handovers に保存 → 引き渡し → 応答で消す | handovers に保存 → 不在の確認で消す | handovers に保存して残す |
// | 常駐の停止 | 実物を確かめて panes を消す | サーバーの終了を確かめて消す | panes を残してやり直す |
//
// 非同期の処理の打ち切りと完了の順番
// - 起動時の接続の前の照会・ソケット復旧・待機は、全体で3秒。打ち切ったときは unconfirmed にして接続しない。
// - サーバーの有無の照会が、接続の入れ替わりをまたいで完了したときは、結果を使わない。
// - 実行ファイルの識別情報の照会が、別のサーバーを控えたあとに完了したときは、結果を保存しない。
//
// 途中でアプリを終了したとき（次の起動）
// - server の識別情報の取得前: 識別情報の無い記録になり、合図を送らない。ソケットがあれば接続して保存し直す。
// - handovers の保存前: 起動票と常駐の記録が残り、起動時の片付けがやり直す。
// - handovers の保存後・応答前: つながれば、トークンか場所でペインを見つけて渡し直す。
// - 起動時の片付けの保存に失敗したまま: 起動票と常駐の記録が残り、次の起動でもやり直す。
// - panes の保存後: 次の起動が控えを戻して停止の確認を続ける。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHolderConnection } = require('../utils/paneHolderConnection');
const { createResidentPaneStop } = require('../utils/residentPaneStop');
const { stopAgentChildren } = require('../utils/restartAgent');

const quiet = t => { const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; }); };

// ソケットの応答は実行ファイルの終了の形で決まるため、状態の組み合わせは保持役の部品を差し替えて確かめる。
function world({ ready = false, presence = 'absent', opens = 'ok', enabled = true, tmux = '/nonexistent/tmux' } = {}) {
  const calls = [];
  const state = { holder: null, presence, opens, ready };
  const connection = createHolderConnection({
    getHolder: () => state.holder, setHolder: holder => { state.holder = holder; },
    create: () => {
      calls.push('create');
      if (state.opens !== 'ok') throw Object.assign(new Error(state.opens), { code: state.opens });
      return { active: true, recoverSocket: async () => { calls.push('recover-connected'); } };
    },
    socket: () => '/tmp/none/tmux.sock', tmux, enabled: () => enabled, onConnect: () => calls.push('connected'),
    holder: {
      isHolderSocketReady: () => state.ready,
      serverEnvironment: env => env,
      recoverHolderSocket: async () => { calls.push('signal'); return false; },
      holderServerPresence: async () => state.presence,
      holderServerPresenceSync: () => { state.listedSync = (state.listedSync || 0) + 1; return state.presence; },
    },
  });
  return { connection, calls, state };
}

test('つながっていないときの周期の処理は、サーバーの有無だけを非同期で調べ、接続も合図もしない', async () => {
  const absent = world({ presence: 'absent' });
  assert.equal(await absent.connection.probe(), 'absent');
  await absent.connection.retry();
  assert.deepEqual(absent.calls, []);

  const unknown = world({ presence: 'unconfirmed', ready: true });
  assert.equal(await unknown.connection.probe(), 'unconfirmed');
  await unknown.connection.retry();
  assert.equal(unknown.connection.state, 'unconfirmed');
  unknown.state.presence = 'absent';
  await unknown.connection.retry();
  assert.equal(unknown.connection.state, 'absent');
  assert.deepEqual(unknown.calls, []);
});

// main.js のペイン作成のうち、保持役へつなぐ部分を実物のまま動かす。
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function paneCreation(w) {
  const start = main.indexOf('    if (tmuxHolder && !tmuxHolder.active) tmuxHolder = null;');
  const code = main.slice(start, main.indexOf('    if (tmuxHolder) {\n      try { ptyProcess', start));
  const context = { PANE_HOLDER: 'tmux', tmuxUnavailable: false, holderConnection: w.connection, console: { warn() {} }, LOG_PREFIX: 'test',
    holderFailure() {}, holderSocketPath: () => '/tmp/none/tmux.sock' };
  Object.defineProperty(context, 'tmuxHolder', { get: () => w.state.holder, set: value => { w.state.holder = value; } });
  vm.createContext(context);
  return () => vm.runInContext(`{${code}}`, context);
}
const attempts = w => w.calls.filter(call => call === 'create').length;

// つながったあとに制御クライアントが切れ、tmux が応答しない状態にする。
function disconnected(t, clients = 'true') {
  const answering = path.join(os.tmpdir(), `vk-answering-${process.pid}-${Math.random().toString(36).slice(2)}`);
  t.after(() => fs.rmSync(answering, { force: true }));
  const w = world({ ready: true, presence: 'unconfirmed', tmux: scriptedTmux(t, `[ -f ${answering} ] || exit 1; ${SESSION}`, clients) });
  w.connection.open();
  w.state.holder.active = false;
  w.state.opens = 'ETIMEDOUT';
  return { w, create: paneCreation(w), answer: () => fs.writeFileSync(answering, '') };
}

test('起動後の再接続は、応答が無い間は最初の1回だけで、プロセスの一覧も同期で調べない', { skip: process.platform === 'win32' }, async t => {
  const { w, create } = disconnected(t);
  create(); create();
  await w.connection.retry();
  create();
  assert.equal(attempts(w), 2); // 最初の接続と、切れたあとの1回
  assert.equal(w.state.listedSync, undefined);
  assert.equal(w.connection.state, 'unconfirmed');
});

test('起動後の再接続は、応答が戻って制御クライアントが無いと確かめたあと、次のペインの作成で行う', { skip: process.platform === 'win32' }, async t => {
  for (const [name, clients, expected] of [['クライアントが無い', 'true', 3], ['クライアントが残る', 'echo 123', 2]]) {
    const { w, create, answer } = disconnected(t, clients);
    create();
    w.state.opens = 'ok';
    answer();
    await w.connection.retry();
    assert.equal(attempts(w), 2, name); // 周期の処理からは接続しない
    create();
    assert.equal(attempts(w), expected, name);
  }
});

test('起動後の再接続は、サーバーが無いと確かめたあとも、次のペインの作成で行う', async () => {
  const w = world({ presence: 'unconfirmed' });
  const create = paneCreation(w);
  w.connection.open();
  w.state.holder.active = false;
  w.state.opens = 'EBUSY';
  create(); create();
  assert.equal(attempts(w), 2);
  w.state.presence = 'absent';
  await w.connection.retry();
  w.state.opens = 'ok';
  create();
  assert.equal(attempts(w), 3);
  assert.equal(w.connection.state, 'connected');
});

// main.js の周期処理の登録と startResidents() を実物のまま動かす。
function bootPeriodic(w, { holder = 'tmux', platform = 'darwin', plain = true } = {}) {
  const timers = [];
  const context = { PANE_HOLDER: holder, process: { platform }, holderConnection: w.connection, console: { warn() {} },
    SETUP_SHELL: null, residentRuntime: null, globalPlainMode: plain, reconcileResidents() {},
    setInterval: run => { timers.push(run); return timers.length; } };
  vm.createContext(context);
  const registration = /^const holderRetryTimer = [\s\S]*?: null;$/m.exec(main)?.[0] || '';
  const start = main.indexOf('function startResidents() {');
  vm.runInContext(`${registration}\n${main.slice(start, main.indexOf('\n}', start) + 2)}\nstartResidents();`, context);
  return { timers, tick: async () => { for (const run of timers) run(); await new Promise(resolve => setImmediate(resolve)); } };
}

test('--plain の起動で起動時につなげなかった場合も、サーバーが無いと確かめれば次のペインの作成でつながる', async () => {
  const w = world({ presence: 'unconfirmed', opens: 'EBUSY' });
  const create = paneCreation(w);
  await assert.rejects(w.connection.attach());
  const app = bootPeriodic(w);
  assert.equal(app.timers.length, 1);
  w.state.opens = 'ok';
  w.state.presence = 'absent';
  await app.tick();
  create();
  assert.equal(w.connection.state, 'connected');
});

test('周期の処理は tmux を保持役にする起動でだけ登録し、終了時に解除する', () => {
  assert.equal(bootPeriodic(world(), { holder: null }).timers.length, 0);
  assert.equal(bootPeriodic(world(), { platform: 'win32' }).timers.length, 0);
  assert.equal(main.match(/holderConnection\.retry\(\)/g).length, 1);
  for (const name of ['async function cleanupPtys() {', 'function finalizeBeforeQuit() {']) {
    const start = main.indexOf(name);
    assert.ok(main.slice(start, main.indexOf('\n}', start)).includes('clearInterval(holderRetryTimer);'), name);
  }
});

test('起動時につなげなかった場合は、サーバーが無いと確かめるまで、ペインの作成からつながない', async () => {
  const w = world({ presence: 'unconfirmed', opens: 'EBUSY' });
  const create = paneCreation(w);
  await assert.rejects(w.connection.attach());
  w.state.opens = 'ok';
  create();
  await w.connection.retry();
  create();
  assert.equal(attempts(w), 1);
  w.state.presence = 'absent';
  await w.connection.retry();
  create();
  assert.equal(attempts(w), 2);
  assert.equal(w.connection.state, 'connected');
});

test('起動時の接続を待っている間のペインの作成は、接続を始めない', async () => {
  const w = world({ ready: true, presence: 'unconfirmed' });
  const create = paneCreation(w);
  const attaching = w.connection.attach({ waitMs: 30000 }); // 応答の照会（存在しない実行ファイル）の完了待ち
  create();
  assert.equal(attempts(w), 0);
  await assert.rejects(attaching);
});

test('サーバーの有無の照会が、接続より後に終わった場合は、その結果を使わない', async () => {
  for (const [drop, expected] of [[false, 'connected'], [true, 'unconfirmed']]) {
    const w = world();
    let answer;
    w.state.presence = new Promise(resolve => { answer = resolve; });
    const probed = w.connection.probe();
    w.connection.open();
    if (drop) w.state.holder.active = false;
    answer('absent');
    assert.equal(await probed, expected);
    assert.notEqual(w.connection.state, 'absent');
  }
});

// 応答の遅い tmux を、シェルスクリプトで作る。
function scriptedTmux(t, sessions, clients) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-fake-tmux-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'tmux');
  fs.writeFileSync(file, `#!/bin/sh\ncase "$3" in\n  list-sessions) ${sessions} ;;\n  list-clients) ${clients} ;;\nesac\n`, { mode: 0o700 });
  return file;
}
function preparing(tmux, { ready = true, presence = 'unconfirmed', recover = async () => false } = {}) {
  return createHolderConnection({ getHolder: () => null, setHolder() {}, create: () => null, socket: () => '/tmp/none/tmux.sock', tmux,
    holder: { isHolderSocketReady: () => ready, serverEnvironment: env => env, recoverHolderSocket: recover, holderServerPresence: async () => presence } });
}
const SESSION = 'echo vk-terminals-1';
const SLOW = 'exec sleep 5';

test('起動時の接続の前の確認は、直前の制御クライアントが残るか分からないまま期限になれば、接続へ進まない', { skip: process.platform === 'win32', timeout: 20000 }, async t => {
  for (const [name, sessions, clients] of [
    ['クライアントが残る', SESSION, 'echo 123'],
    ['クライアントの一覧が返らない', SESSION, SLOW],
    ['クライアントの一覧を取れない', SESSION, 'exit 1'],
    ['最初の照会が返らない', SLOW, 'true'],
  ]) {
    const connection = preparing(scriptedTmux(t, sessions, clients));
    const started = performance.now();
    assert.equal(await connection.prepare({ waitMs: 300 }), false, name);
    assert.ok(performance.now() - started < 2500, name); // 照会1回の打ち切り（3秒）より前に戻る
    assert.equal(connection.state, 'unconfirmed', name);
  }
  assert.equal(await preparing(scriptedTmux(t, SESSION, 'true')).prepare({ waitMs: 30000 }), true);
});

test('起動時の接続の前の確認は、ソケットの復旧が終わらなくても期限で戻る', { timeout: 5000 }, async () => {
  const connection = preparing('/nonexistent/tmux', { ready: false, recover: () => new Promise(() => {}) });
  assert.equal(await connection.prepare({ waitMs: 100 }), false);
  assert.equal(connection.state, 'unconfirmed');
});

test('接続の切り替えで実行ファイルの照会が逆の順に終わっても、新しいサーバーの記録が残る', async () => {
  const ledger = createResidentPaneStop({ save() {} });
  const context = { residentPaneStop: ledger, console };
  const start = main.indexOf('function rememberHolderServer');
  vm.runInNewContext(main.slice(start, main.indexOf('\n}', start) + 2), context);
  const connect = (pid, executable) => {
    const server = { pid, startTime: pid };
    let finish;
    const done = context.rememberHolderServer({ server, socket: '/tmp/none/tmux.sock',
      serverRecord: () => new Promise(resolve => { finish = () => resolve({ ...server, socket: '/tmp/none/tmux.sock', executable }); }) });
    return () => { finish(); return done; };
  };
  const finishOld = connect(10, '1:10');
  const finishNew = connect(20, '1:20');
  await finishNew();
  await finishOld();
  assert.equal(ledger.server().pid, 20);
  assert.equal(ledger.server().executable, '1:20');
});

test('接続に失敗したときは、候補が残る限り確かめられない状態にする', () => {
  for (const [opens, presence, expected] of [
    ['HOLDER_UNCONFIRMED', 'absent', 'unconfirmed'], // 作る直前の確認で候補があった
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

test('起動時の片付けで引き渡し待ちを保存できなかった定義は、周期の処理で、定義が無いままならやり直す', async t => {
  quiet(t);
  const { createResidentRuntime } = require('../utils/residentAgentRuntime');
  const agent = { id: 'one', engine: 'claude', model: '', name: 'one', role: '実装', persona: '', knowledge: [] };
  for (const readded of [false, true]) {
    const events = []; let failing = true;
    const runtime = createResidentRuntime({ files: { list: () => [{ id: 'one' }], read: () => null, save() {}, remove: id => events.push(`remove ${id}`) },
      deferUnlisted: id => { events.push(`defer ${id}`); if (failing) throw new Error('disk full'); },
      restore: async () => null, stop: async () => {}, alive: async () => null, launch: async () => null, notify() {} });
    await runtime.reconcile({ agents: [], error: '' });
    await runtime.tick();
    assert.deepEqual(events, ['defer one', 'defer one']);
    failing = false; events.length = 0;
    if (readded) await runtime.reconcile({ agents: [agent], error: '' });
    await runtime.tick();
    await runtime.tick();
    assert.deepEqual(events, readded ? [] : ['defer one', 'remove one']);
    await runtime.close();
  }
});
