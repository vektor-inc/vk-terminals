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
// | ペインの作成の前の照会（非同期・1件を共有） | 照会しない | 結果を直後の接続へ渡し、新設する | つなぎ直せなければ新設せず、tmux を使わずに開く |
// | ペインの作成（起動時につなげた・起動後に切れた） | tmux に作る | 新設して server を保存 | 接続は1回。失敗したら、周期の処理が下の条件を確かめるまで接続せず、tmux を使わずに開く |
// | ペインの作成（起動時の接続を待っている・つなげなかった） | - | 新設して server を保存 | tmux を使わずに開く（記録は変えない） |
// | 周期の処理（起動後の接続の失敗のあと） | 消えたソケットだけ作り直させる | 次の作成の接続を許す | 応答があり制御クライアントが無いと確かめたら、次の作成の接続を許す（接続はしない） |
// | 周期の処理（起動時につなげなかったあと） | - | 次の作成の接続を許す | 応答が戻っただけでは許さない |
// | サーバーの識別 | 接続・一覧・作成の応答から控える。単独の照会は非同期で1件にまとめる | - | 控えられない間は、停止の確認で「無い」と扱わない |
// | 記録が無いか不完全 | 周期の処理が非同期で補う（同時に1件。失敗するたびに間隔を倍、上限1分） | - | 補わない |
// | 新設がサーバーを残したかもしれない形で失敗した | - | 直後の照会で無ければ、起動中は作り直さない | 照会が無いと確かめるまで接続しない |
//
// 非同期の処理を待つ間に起きる出来事（戻ったら、つながっている保持役と接続を試した回数が同じかを確かめる）
// | 待つ間の出来事 | ペインの作成の前の照会 | 引き渡しの登録し直し | 記録を補う照会 |
// |---|---|---|---|
// | 別の処理が接続した | 結果を使わず、つながった保持役で作る | 登録せず、次の周期でやり直す | 古い結果を保存しない（新しい接続が自分で控える） |
// | 接続に失敗した | 結果を使わず、状態も印も変えない。tmux を使わずに開く | 登録せず、次の周期でやり直す | 保存しない |
// | サーバーの終了（制御クライアントの停止） | 接続を試していなければ結果を使う。absent なら新設する | 登録せず、引き渡し待ちを残す。次の周期で不在を確かめる | 保存しない |
// | アプリの終了 | ペインを作らず、終了中のエラーを返す | 登録もトークンの解除もせず、引き渡し待ちを残す | 保存しない |
// | 同じペインの登録・停止 | - | 二重に登録せず、停止したペインは戻さない | - |
//
// 周期の処理は、tmux を保持役にする起動で1つだけ動く（常駐の機能を使わない起動も含む）。
// | 常駐の復元 | 一覧で照合 | 起動する | 起動せず待つ |
// | 定義の削除（一覧に無いペイン） | handovers に保存 → 引き渡し → 応答で消す | handovers に保存 → 不在の確認で消す | handovers に保存して残す |
// | 常駐の停止 | 実物を確かめて panes を消す | サーバーの終了を確かめて消す | panes を残してやり直す |
//
// 非同期の処理の打ち切りと完了の順番
// - 起動時の接続の前は、tmux の1回の照会が5秒、ソケットの戻りと制御クライアントが離れるのを待つのが3秒まで、全体が10秒。
//   打ち切ったときは unconfirmed にして接続しない。
// - サーバーの有無の照会が、接続の入れ替わりや接続の失敗をまたいで完了したときは、結果を使わない。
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
    create: presence => {
      calls.push('create');
      state.passed = presence;
      if (state.opens !== 'ok') throw Object.assign(new Error(state.opens), { code: state.opens, serverMayRemain: state.mayRemain });
      return { active: true, recoverSocket: async () => { calls.push('recover-connected'); } };
    },
    socket: () => '/tmp/none/tmux.sock', tmux, enabled: () => enabled, onConnect: () => calls.push('connected'),
    holder: {
      isHolderSocketReady: () => state.ready,
      serverEnvironment: env => env,
      recoverHolderSocket: async () => { calls.push('signal'); return false; },
      holderServerPresence: async () => state.presence,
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
  return async () => w.connection.whenReady(() => vm.runInContext(`{${code}}`, context));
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

test('起動後の再接続は、応答が無い間は最初の1回だけ', { skip: process.platform === 'win32' }, async t => {
  const { w, create } = disconnected(t);
  await create(); await create();
  await w.connection.retry();
  await create();
  assert.equal(attempts(w), 2); // 最初の接続と、切れたあとの1回
  assert.equal(w.connection.state, 'unconfirmed');
});

test('起動後の再接続は、応答が戻って制御クライアントが無いと確かめたあと、次のペインの作成で行う', { skip: process.platform === 'win32' }, async t => {
  for (const [name, clients, expected] of [['クライアントが無い', 'true', 3], ['クライアントが残る', 'echo 123', 2]]) {
    const { w, create, answer } = disconnected(t, clients);
    await create();
    w.state.opens = 'ok';
    answer();
    await w.connection.retry();
    assert.equal(attempts(w), 2, name); // 周期の処理からは接続しない
    await create();
    assert.equal(attempts(w), expected, name);
  }
});

test('起動後の再接続は、サーバーが無いと確かめたあとも、次のペインの作成で行う', async () => {
  const w = world({ presence: 'unconfirmed' });
  const create = paneCreation(w);
  w.connection.open();
  w.state.holder.active = false;
  w.state.opens = 'EBUSY';
  await create(); await create();
  assert.equal(attempts(w), 2);
  w.state.presence = 'absent';
  await w.connection.retry();
  w.state.opens = 'ok';
  await create();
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
  await create();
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
  await create();
  await w.connection.retry();
  await create();
  assert.equal(attempts(w), 1);
  w.state.presence = 'absent';
  await w.connection.retry();
  await create();
  assert.equal(attempts(w), 2);
  assert.equal(w.connection.state, 'connected');
});

test('起動時の接続を待っている間のペインの作成は、接続を始めない', async () => {
  const w = world({ ready: true, presence: 'unconfirmed' });
  const create = paneCreation(w);
  const attaching = w.connection.attach({ waitMs: 30000 }); // 応答の照会（存在しない実行ファイル）の完了待ち
  await create();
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
  const context = { residentPaneStop: ledger, console, holderConnection: { mark: () => () => true } };
  const start = main.indexOf('async function rememberHolderServer');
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

test('接続に失敗したときは、候補が残る限り確かめられない状態にする', async () => {
  for (const [opens, presence, expected] of [
    ['HOLDER_UNCONFIRMED', 'absent', 'unconfirmed'], // 作る直前の確認で候補があった
    ['TMUX_NOT_FOUND', 'absent', 'absent'],
    ['TMUX_NOT_FOUND', 'unconfirmed', 'unconfirmed'],
    ['EBUSY', 'unconfirmed', 'unconfirmed'], // 別の制御クライアントが残る・応答しない
  ]) {
    const w = world({ opens, presence });
    await assert.rejects(w.connection.whenReady(() => w.connection.open()));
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
  for (const [ready, presence, expected, state] of [[false, 'absent', true, 'absent'], [true, 'unconfirmed', false, 'unconfirmed'], [true, 'absent', true, 'absent']]) {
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

// 後から返す値を、テストから確定できる形で作る。
function later() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
const block = head => { const start = main.indexOf(head); assert.ok(start !== -1, head); return main.slice(start, main.indexOf('\n}', start) + 2); };
const settle = () => new Promise(resolve => setImmediate(resolve));

test('照会中に接続が時間切れになったら、遅れて届いた absent で再接続を許さない', async () => {
  const w = world({ presence: 'unconfirmed' });
  const answer = later();
  w.state.presence = answer.promise;
  const probed = w.connection.probe();
  w.state.opens = 'ETIMEDOUT';
  assert.throws(() => w.connection.open());
  answer.resolve('absent');
  assert.equal(await probed, 'unconfirmed');
  assert.equal(w.connection.state, 'unconfirmed');
  assert.equal(w.connection.mayOpen, false);
});

test('ペインの作成が重なっても照会は1件で、作成は要求の順に行い、接続は1回', async () => {
  const w = world();
  const answer = later();
  let queries = 0;
  w.state.presence = { then: (...args) => { queries++; return answer.promise.then(...args); } };
  const order = [];
  const create = name => w.connection.whenReady(() => { order.push(name); return w.connection.open(); });
  const all = Promise.all([create('first'), create('second')]);
  assert.deepEqual(order, []);
  answer.resolve('absent');
  const [first, second] = await all;
  assert.equal(first, second);
  assert.equal(queries, 1);
  assert.deepEqual(order, ['first', 'second']);
  assert.equal(attempts(w), 1);
  assert.equal(w.state.passed, 'absent');
  // つながっているときは照会を待たない。
  assert.equal(w.connection.whenReady(() => 'now'), 'now');
});

test('照会できないときは新しいサーバーを作らず、node-pty でペインを開く', async () => {
  const w = world({ presence: 'unconfirmed', opens: 'HOLDER_UNCONFIRMED' });
  const start = main.indexOf('    if (tmuxHolder && !tmuxHolder.active) tmuxHolder = null;');
  const code = main.slice(start, main.indexOf("    if (!ptyProcess) throw new Error('PTY creation failed.');", start));
  const spawned = [];
  const context = { PANE_HOLDER: 'tmux', tmuxUnavailable: false, holderConnection: w.connection, console: { warn() {} }, LOG_PREFIX: 'test', process,
    holderFailure() {}, holderSocketPath: () => '/tmp/none/tmux.sock', buildPtyEnv: () => ({}), pty: { spawn: shell => { spawned.push(shell); return {}; } },
    shell: '/bin/sh', resolvedCwd: '/tmp', setupShellLaunch: false, work: null, id: '1' };
  Object.defineProperty(context, 'tmuxHolder', { get: () => w.state.holder, set: value => { w.state.holder = value; } });
  vm.createContext(context);
  await w.connection.whenReady(() => vm.runInContext(`{let ptyProcess;\n${code}}`, context));
  assert.equal(w.state.passed, 'unconfirmed');
  assert.deepEqual(spawned, ['/bin/sh']);
  assert.equal(context.tmuxUnavailable, false);
});

test('terminal:create のすべての分岐とガイドのペイン作成は、接続の準備を待ってから作る', async () => {
  // createTerminalPane を呼ぶのは、terminal:create とガイドの2か所の中だけ。
  const handlerStart = main.indexOf("ipcMain.handle('terminal:create'");
  const handler = main.slice(handlerStart, main.indexOf('\n}));', handlerStart) + 5);
  const guide = /create: \(engine\) => whenHolderReady\(\(\) => createTerminalPane\([^\n]*\)\),/;
  assert.match(main, guide);
  const calls = source => source.match(/(?<!function )createTerminalPane\(/g).length;
  assert.equal(calls(main), calls(handler) + 1);

  const waiting = [];
  const created = [];
  let callback;
  const claim = { attemptId: 'a' };
  const context = {
    whenHolderReady: create => { const gate = later(); waiting.push(gate.resolve); return gate.promise.then(create); },
    ipcMain: { handle: (_name, value) => { callback = value; } },
    createTerminalPane: () => { created.push(1); return { id: '7' }; },
    addonWidgets: { resolveCard: () => ({ exists: true, card: { openPane: {} } }), matchesDigest: () => true, applySelections: () => ({ cwd: '/tmp' }) },
    loadUserConfig: () => ({}), provisionalResidentPanes: { isPending: () => true, claim: () => false }, ptys: new Map(), residentPaneStop: {},
    workPaneRequests: new Map([['w', { source: { isCurrent: () => true }, request: {}, directory: { path: '/tmp' } }]]),
    workPaneValidation: { revalidateWorkPaneDirectory: () => true }, getLaunchAttemptLedger: () => ({ claimPane: () => claim }),
  };
  vm.runInNewContext(handler, context);
  for (const options of [{ addonWidget: {} }, { workRequestId: 'w' }, {}, { launchAttemptId: 'a' }]) {
    const before = created.length;
    const result = callback({}, '/tmp', options);
    await settle();
    assert.equal(created.length, before, JSON.stringify(options));
    waiting.at(-1)();
    assert.equal((await result).id, '7');
    assert.equal(created.length, before + 1);
  }
});

test('ペインの作成の照会を待つ間にアプリの終了が始まったら、接続もペインの作成もしない', async () => {
  const w = world();
  const answer = later();
  w.state.presence = answer.promise;
  let closing = false;
  const context = { holderConnection: w.connection, tmuxUnavailable: false, ptyShutdownGate: { isPaneCreationBlocked: () => closing } };
  vm.runInNewContext(`${block('function whenHolderReady')}\n${block('function createTerminalPane(')}`, context);
  const result = context.whenHolderReady(() => context.createTerminalPane('/tmp', {}));
  closing = true;
  answer.resolve('absent');
  await assert.rejects(result, /shutting down/);
  assert.equal(attempts(w), 0);
});

// 本体の記録の保存を、実物の接続の状態の部品と一緒に動かす。
function recording(t, { server = { pid: 10, startTime: 100 }, identify, executable } = {}) {
  quiet(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const ledger = createResidentPaneStop({ save() {} });
  const box = { holder: null, asked: 0 };
  const current = { active: true, server, socket: '/tmp/none/tmux.sock', recoverSocket: async () => true,
    identifyServer: async () => (current.server ||= identify ? await identify() : null),
    serverRecord: async () => {
      box.asked++;
      const found = await current.identifyServer();
      const value = found && await executable?.();
      return found && { ...found, socket: current.socket, ...(value ? { executable: value } : {}) };
    } };
  const context = { residentPaneStop: ledger, console };
  context.holderConnection = createHolderConnection({ getHolder: () => box.holder, setHolder: value => { box.holder = value; }, create: () => current,
    socket: () => current.socket, record: () => ledger.server(), onConnect: value => context.rememberHolderServer(value) });
  vm.runInNewContext(block('async function rememberHolderServer'), context);
  const cycle = async (ms = 2000) => { t.mock.timers.tick(ms); await context.holderConnection.retry(); await settle(); };
  return { ledger, box, current, connection: context.holderConnection, cycle };
}

test('接続の応答で識別できなくても、あとで記録が保存される', async t => {
  let answering = false;
  const r = recording(t, { server: null, identify: async () => (answering ? { pid: 10, startTime: 100 } : null), executable: async () => '1:10' });
  r.connection.open();
  await settle();
  assert.equal(r.ledger.server(), null);
  answering = true;
  await r.cycle();
  assert.deepEqual(r.ledger.server(), { pid: 10, startTime: 100, socket: '/tmp/none/tmux.sock', executable: '1:10' });
});

test('実行ファイルの識別だけ失敗したら、間隔を倍にしながら（上限1分）あとで補う', async t => {
  let answering = false;
  const r = recording(t, { executable: async () => (answering ? '1:10' : null) });
  r.connection.open();
  await settle();
  assert.equal(r.ledger.server().executable, undefined);
  const waits = [];
  for (let elapsed = 0; waits.length < 7;) {
    const before = r.box.asked;
    await r.cycle();
    elapsed += 2000;
    if (r.box.asked > before) { waits.push(elapsed); elapsed = 0; }
  }
  assert.deepEqual(waits, [2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  answering = true;
  await r.cycle(60000);
  assert.equal(r.ledger.server().executable, '1:10');
  const asked = r.box.asked;
  await r.cycle(60000);
  assert.equal(r.box.asked, asked); // 揃ったあとは照会しない
});

test('記録を補う照会を待つ間に接続が変わったら保存せず、照会は同時に1件', async t => {
  for (const event of ['stopped', 'replaced']) {
    await t.test(event, async t => {
      const answer = later();
      const r = recording(t, { executable: () => answer.promise });
      r.connection.open();
      const cycling = r.cycle();
      await settle();
      assert.equal(r.box.asked, 1);
      r.current.active = false; // 制御クライアントの停止・アプリの終了
      if (event === 'replaced') { r.current.active = true; r.box.holder = { active: true }; }
      answer.resolve('1:10');
      await cycling;
      await settle();
      assert.equal(r.ledger.server().executable, undefined);
    });
  }
});

test('新設がサーバーを残したかもしれない失敗のあと、無いと確かめたら起動中は作り直さず、残っていたら無くなったあとでやり直す', async () => {
  for (const [name, first, expected] of [['残っていない', 'absent', 1], ['残っている', 'unconfirmed', 2]]) {
    const w = world();
    const build = paneCreation(w);
    const create = async () => { w.state.holder = null; await build(); };
    w.state.opens = 'EBUSY';
    w.state.mayRemain = true;
    await create();
    assert.equal(w.connection.state, 'unconfirmed', name);
    w.state.presence = first;
    await w.connection.retry();
    w.state.presence = 'absent';
    await w.connection.retry();
    await create();
    assert.equal(attempts(w), expected, name);
  }
});

test('新しいサーバーの作成と接続の失敗で、プロセスの一覧を同期で取らない', { skip: process.platform === 'win32' }, async t => {
  quiet(t);
  const childProcess = require('node:child_process');
  const original = childProcess.execFileSync;
  const sync = [];
  t.mock.method(childProcess, 'execFileSync', (file, ...rest) => { sync.push(path.basename(file)); return original(file, ...rest); });
  const modulePath = require.resolve('../utils/paneHolder');
  const cached = require.cache[modulePath];
  delete require.cache[modulePath];
  const fresh = require(modulePath);
  t.after(() => { require.cache[modulePath] = cached; });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-nosync-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tmux = path.join(dir, 'tmux');
  fs.writeFileSync(tmux, '#!/bin/sh\n[ "$1" = -V ] && { echo "tmux 3.4"; exit 0; }\necho failed >&2\nexit 1\n', { mode: 0o700 });
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  let holder = null; let failure;
  const connection = createHolderConnection({ getHolder: () => holder, setHolder: value => { holder = value; },
    create: presence => new fresh.TmuxHolder({ env, home: dir, tmux, presence }), socket: () => path.join(dir, 'tmux.sock'), env, tmux, holder: fresh });
  await connection.whenReady(() => { try { connection.open(); } catch (error) { failure = error; } });
  assert.equal(failure.serverMayRemain, true); // new-session まで進んで失敗した
  assert.equal(connection.state, 'unconfirmed');
  assert.deepEqual(sync.filter(name => name === 'ps'), []);
  assert.deepEqual(sync, ['tmux', 'tmux']); // -V と new-session だけ
});

// 起動時の照会の応答時間を、差し替えた時計の上で決める。null は応答が無い。
function slowTmux(t, delays, clients = '') {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(require('node:child_process'), 'execFile', (_file, args, { timeout }, callback) => {
    const delay = delays[args[2]];
    const answered = delay !== null && delay <= timeout;
    setTimeout(() => callback(answered ? null : new Error('timed out'), answered && args[2] === 'list-sessions' ? 'vk-terminals-1\n' : clients, ''), answered ? delay : timeout);
  });
  const w = { holder: null, presence: null, done: null };
  w.connection = createHolderConnection({ getHolder: () => w.holder, setHolder: value => { w.holder = value; },
    create: presence => { w.presence = presence; return { active: true }; }, socket: () => '/tmp/none/tmux.sock',
    holder: { isHolderSocketReady: () => true, serverEnvironment: env => env, recoverHolderSocket: async () => false, holderServerPresence: async () => 'unconfirmed' } });
  w.attach = () => w.connection.attach().then(() => { w.done = 'connected'; }, () => { w.done = 'gave up'; });
  w.elapse = async ms => { for (let passed = 0; passed < ms; passed += 100) { await settle(); t.mock.timers.tick(100); } await settle(); };
  return w;
}

test('起動時は、約4秒で応答する tmux につながる', async t => {
  const w = slowTmux(t, { 'list-sessions': 4000, 'list-clients': 4000 });
  w.attach();
  await w.elapse(8200);
  assert.equal(w.done, 'connected');
});

test('起動時の確認は、応答が無ければ1回の猶予・待機・全体の上限で打ち切る', async t => {
  for (const [name, delays, clients, before, after] of [
    ['照会が返らない（1回5秒）', { 'list-sessions': null }, '', 4800, 5200],
    ['クライアントが残る（待つのは3秒）', { 'list-sessions': 0, 'list-clients': 0 }, '123\n', 2800, 3400],
    ['クライアントの一覧が返らない（全体10秒）', { 'list-sessions': 4000, 'list-clients': null }, '', 8800, 10200],
  ]) {
    await t.test(name, async t => {
      const w = slowTmux(t, delays, clients);
      w.attach();
      await w.elapse(before);
      assert.equal(w.done, null);
      await w.elapse(after - before);
      assert.equal(w.done, 'gave up');
      assert.equal(w.holder, null);
      assert.equal(w.connection.state, 'unconfirmed');
    });
  }
});
