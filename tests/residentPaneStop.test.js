'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { TmuxHolder } = require('../utils/paneHolder');
const { terminatePtyAndWait } = require('../utils/ptyShutdown');
const { createResidentPaneStop } = require('../utils/residentPaneStop');
const { stopAgentChildren } = require('../utils/restartAgent');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
// 起点の起動時刻を取得できる状態。
const started = { processStartedAt: async () => 'Mon Dec 28 10:00:00 2026' };
const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
const skip = tmux ? false : 'tmux is unavailable';

// main.js がアダプターへ渡す stopPane を実物のまま動かす。
function mainStopPane(ptys, ledger, stoppedChildren, stop = async pid => { stoppedChildren.push(pid); return true; }) {
  const context = {
    ptys, residentPaneStop: ledger, terminatePtyAndWait, process,
    agentLifecycles: { cancelPending() {} }, agentGenerations: new Map(),
    stopAgentChildren: stop, listProcessesForRestart: async () => '', STOP_GUARDED: 'guarded',
  };
  const stopper = source.indexOf('function residentChildStopper');
  vm.runInNewContext(source.slice(stopper, source.indexOf('\n}\n', stopper) + 2), context);
  const start = source.indexOf('    stopPane: async');
  const slice = source.slice(start, source.indexOf('    send: (channel', start));
  return vm.runInNewContext(`({${slice}})`, context).stopPane;
}

// 専用の一時ソケットに保持役を立てる。利用者の tmux には触れない。
function holderFixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-stop-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  const holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
  const command = holder.command.bind(holder);
  // 後片付けは自分のセッションだけを終了し、空になった一時サーバーは自分で終了させる。
  const endServer = () => {
    holder.tmux = tmux;
    try { command(['set-option', '-s', 'exit-empty', 'on']); command(['kill-session', '-t', holder.session]); } catch (_) {}
  };
  t.after(() => {
    try { holder.disconnect(); } catch (_) {}
    endServer();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ptys = new Map(); const ledger = createResidentPaneStop(started); const stoppedChildren = [];
  const add = id => {
    const pane = holder.createPane({ shell: '/bin/sh', cwd: dir, env: { HOME: dir, PATH: env.PATH, TERM: 'xterm-256color' }, termId: id });
    ptys.set(id, pane); ledger.track(id, pane); pane.onExit(() => ptys.delete(id));
    return pane;
  };
  const listed = pane => command(['list-panes', '-a', '-F', '#{pane_id} #{pane_pid}']).split('\n').includes(`${pane.paneId} ${pane.pid}`);
  return { dir, holder, command, endServer, ptys, ledger, add, listed, stoppedChildren, stopPane: mainStopPane(ptys, ledger, stoppedChildren) };
}

test('制御クライアントへ指示が届かない状態でも、停止はペインが tmux から消えたことを確かめてから終わる', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  f.holder.active = false; // sendControl は何も送らずに戻る
  await f.stopPane('1');
  assert.equal(f.listed(pane), false);
  assert.equal(f.ptys.has('1'), false);
});

test('消えたことを確かめられない停止は失敗し、ペイン一覧から外れたあとのやり直しでも成功扱いにしない', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  // 制御クライアントが落ち、ウィンドウの終了にも失敗する。
  const command = f.holder.command;
  f.holder.command = () => { throw new Error('tmux timed out'); };
  f.holder.controlStopped();
  f.holder.command = command;
  assert.equal(f.ptys.has('1'), false);
  assert.equal(f.listed(pane), true);
  f.holder.tmux = path.join(f.dir, 'missing-tmux'); // 問い合わせも届かない
  await assert.rejects(f.stopPane('1'), error => error.residentPaneUnconfirmed === true);
  await assert.rejects(f.stopPane('1'), error => error.residentPaneUnconfirmed === true);
  f.holder.tmux = tmux;
  await f.stopPane('1');
  assert.equal(f.listed(pane), false);
  assert.deepEqual(f.stoppedChildren, [pane.pid]);
});

test('kill-pane が効かずペインが残るあいだは、停止を失敗にする', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  const wrapper = path.join(f.dir, 'tmux-no-kill');
  fs.writeFileSync(wrapper, `#!/bin/sh\ncase " $* " in *" kill-pane "*) exit 1;; esac\nexec '${tmux}' "$@"\n`, { mode: 0o700 });
  f.holder.tmux = wrapper;
  await assert.rejects(f.stopPane('1'), error => error.residentPaneUnconfirmed === true);
  assert.equal(f.ptys.has('1'), true);
  assert.equal(f.listed(pane), true);
});

test('すでに消えたペインと、終了した tmux サーバーは、消えたと確かめられたものとして成功にする', { skip }, async t => {
  const f = holderFixture(t);
  const gone = f.add('1'); const rest = f.add('2');
  f.command(['kill-pane', '-t', gone.paneId]);
  await f.stopPane('1');
  assert.deepEqual(f.stoppedChildren, []); // 消えたペインの pid には触れない
  f.holder.disconnect();
  f.endServer();
  await f.stopPane('2');
  assert.equal(rest.exited, true);
});

test('停止する対象の照合は、ペイン番号とプロセス番号の両方で行う', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  const real = pane.pid;
  pane.pid = real + 1000000;
  await f.stopPane('1');
  pane.pid = real;
  assert.equal(f.listed(pane), true);
});

test('停止の確認を待つ間も、イベントループは止まらない', { skip }, async t => {
  const f = holderFixture(t);
  f.add('1');
  const wrapper = path.join(f.dir, 'tmux-slow');
  fs.writeFileSync(wrapper, `#!/bin/sh\nsleep 0.2\nexec '${tmux}' "$@"\n`, { mode: 0o700 });
  f.holder.tmux = wrapper;
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  t.after(() => clearInterval(timer));
  await f.stopPane('1');
  assert.ok(ticks >= 10, String(ticks));
});

test('アプリの終了の停止は、tmux への問い合わせを待たない', async () => {
  const calls = [];
  const pane = { isTmuxPane: true, pid: 10, onExit(callback) { this.exit = callback; return { dispose() {} }; }, kill() { calls.push('kill'); this.exit(); },
    holder: { hasPane: async () => { calls.push('query'); return true; } } };
  const ledger = createResidentPaneStop(); ledger.track('1', pane);
  await mainStopPane(new Map([['1', pane]]), ledger, [])('1', { shutdown: true });
  assert.deepEqual(calls, ['kill']);
});

const quiet = t => { const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; }); };

test('tmux サーバーが動いたままソケットが無くなって作り直させられないときは、ペインが消えたとは扱わない', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  const server = f.holder.server;
  // 起動時刻の合わない控えには、合図を送らない。
  f.holder.server = { ...server, startTime: server.startTime + 3600 };
  fs.unlinkSync(f.holder.socket);
  // 後片付けのために、ソケットを作り直させる。
  const restoreSocket = async () => {
    f.holder.server = server;
    process.kill(server.pid, 'SIGUSR1');
    for (let i = 0; i < 100 && !fs.existsSync(f.holder.socket); i++) await new Promise(resolve => setTimeout(resolve, 20));
  };
  try {
    await assert.rejects(f.stopPane('1'), error => error.residentPaneUnconfirmed === true);
    assert.equal(pane.exited, false);
    assert.equal(f.ledger.tracks('1'), true);
  } finally { await restoreSocket(); }
  await f.stopPane('1');
  assert.equal(f.listed(pane), false);
});

test('配下の停止が失敗しても、照会し直してペインが消えていれば成功にする', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  await f.ledger.stop('1', async () => { f.command(['kill-pane', '-t', pane.paneId]); throw new Error('Resident process could not be stopped'); });
  assert.equal(pane.exited, true);
  assert.equal(f.ledger.tracks('1'), false);
});

test('停止する対象の照合は、終了の指示と同じ操作で行う', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  const query = f.holder.hasPane.bind(f.holder);
  // 事前の照会は通して、指示の側の照合を確かめる。
  const killAfterQuery = async target => {
    let first = true;
    f.holder.hasPane = async (...args) => { if (first) { first = false; return true; } return query(...args); };
    try { await f.holder.killPaneConfirmed(target); } finally { f.holder.hasPane = query; }
  };
  await killAfterQuery({ paneId: pane.paneId, pid: pane.pid + 1000000 });
  assert.equal(f.listed(pane), true);
  const server = f.holder.server;
  f.holder.server = { ...server, startTime: server.startTime + 1 };
  await assert.rejects(killAfterQuery(pane));
  assert.equal(f.listed(pane), true);
  f.holder.server = server;
  await f.holder.killPaneConfirmed(pane);
  assert.equal(f.listed(pane), false);
});

test('配下の停止は、起点の起動時刻を照合してから指示を送る', async () => {
  const signals = [];
  const table = '10 1 Mon Dec 28 10:00:00 2026\n11 10 Mon Dec 28 10:00:01 2026\n';
  const deps = { platform: 'darwin', listProcesses: async () => table, killProcess: pid => signals.push(pid), wait: async () => {} };
  assert.equal(await stopAgentChildren(10, deps, { rootStartedAt: 'Mon Dec 28 09:00:00 2026', timeoutMs: 20 }), false);
  assert.deepEqual(signals, []);
});

test('停止は、照会の前に控えた起動時刻を配下の停止へ渡す', async () => {
  const calls = [];
  const ledger = createResidentPaneStop({ processStartedAt: async () => { calls.push('start'); return 'Mon Dec 28 10:00:00 2026'; } });
  ledger.track('1', { isTmuxPane: true, pid: 10, exit() {}, holder: { hasPane: async () => { calls.push('query'); return true; }, killPaneConfirmed: async () => {} } });
  await ledger.stop('1', async (pid, startedAt) => calls.push(`${pid} ${startedAt}`));
  assert.deepEqual(calls, ['start', 'query', '10 Mon Dec 28 10:00:00 2026']);
});

test('tmux の照会を待っている停止は、アプリの終了で打ち切り、終了の指示へ進まない', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  const wrapper = path.join(f.dir, 'tmux-hang');
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec sleep 30\n', { mode: 0o700 });
  f.holder.tmux = wrapper;
  const started = Date.now();
  const stopping = f.stopPane('1');
  setTimeout(() => f.ledger.abort(), 100);
  await assert.rejects(stopping, error => error.residentStopAborted === true);
  assert.ok(Date.now() - started < 1500, String(Date.now() - started));
  await assert.rejects(f.stopPane('1'), error => error.residentStopAborted === true);
  f.holder.tmux = tmux;
  assert.equal(f.listed(pane), true);
  assert.deepEqual(f.stoppedChildren, []);
});

test('控えは、同じペインのものだけを外す', () => {
  const ledger = createResidentPaneStop();
  const first = { isTmuxPane: true }; const second = { isTmuxPane: true };
  ledger.track('1', first);
  ledger.track('1', undefined); // 一覧に無いペインの控え直しで、外れない
  ledger.track('2', { isTmuxPane: false });
  ledger.untrack('1', second);
  assert.equal(ledger.get('1'), first);
  assert.equal(ledger.tracks('2'), false);
  ledger.untrack('1', first);
  assert.equal(ledger.tracks('1'), false);
});

test('終了が確定したペインの控えは解放し、制御クライアントの切断による終了の通知では保つ', () => {
  const marker = 'function registerTerminalProcess';
  const body = source.slice(source.indexOf(marker), source.indexOf('\n}\n', source.indexOf(marker)) + 2);
  const noop = new Proxy(function () {}, { get: (target, key) => key === Symbol.toPrimitive ? () => '' : key === 'then' ? undefined : noop, apply: () => noop, construct: () => noop });
  for (const active of [true, false]) {
    const ledger = createResidentPaneStop();
    let exit;
    const pane = { isTmuxPane: true, holder: { active }, write() {}, resize() {}, onData() {}, onExit(callback) { exit = callback; } };
    const context = { residentPaneStop: ledger, console };
    vm.createContext(context);
    vm.runInContext(body, context);
    // 関数が参照するほかの名前は、何もしない値に置き換える。
    const run = action => {
      for (;;) {
        try { return action(); } catch (error) {
          const name = /^(\S+) is not defined$/.exec(error.message)?.[1];
          // 置き換えても同じ名前で失敗するなら、置き換えでは直らないので失敗させる。
          if (!name || Object.hasOwn(context, name)) throw error;
          context[name] = noop;
        }
      }
    };
    run(() => context.registerTerminalProcess('1', pane, '/bin/sh', { hasAgent: false }));
    assert.equal(ledger.tracks('1'), false); // 常駐でないペインは控えない
    ledger.track('1', pane);
    run(() => exit());
    assert.equal(ledger.tracks('1'), !active);
  }
});

const startedAt = 'Mon Dec 28 10:00:00 2026';
// 起点（10）と配下（11）。shell / child を false にすると、その行がプロセス表から消える。
function processWorld() {
  const world = { shell: true, child: true, signals: [] };
  world.deps = { platform: 'darwin', wait: async () => {}, killProcess: pid => world.signals.push(pid),
    listProcesses: async () => `${world.shell ? `10 1 ${startedAt}\n` : ''}${world.child ? `11 10 ${startedAt}\n` : ''}1 0 ${startedAt}\n` };
  return world;
}
const fakePane = state => ({ isTmuxPane: true, pid: 10, exit() {}, holder: { hasPane: async () => state.present, killPaneConfirmed: async () => { state.present = false; } } });

test('起点の起動時刻を取得できないときは、配下への指示もペインの終了も行わない', async t => {
  quiet(t);
  const world = processWorld(); const state = { present: true };
  const ledger = createResidentPaneStop(); ledger.track('1', fakePane(state));
  await assert.rejects(ledger.stop('1', (pid, at, options) => stopAgentChildren(pid, world.deps, { rootStartedAt: at, ...options })),
    error => error.residentPaneUnconfirmed === true);
  assert.deepEqual(world.signals, []);
  assert.equal(state.present, true);
  assert.equal(await stopAgentChildren(10, world.deps, { rootStartedAt: undefined, timeoutMs: 20 }), false);
  assert.deepEqual(world.signals, []);
});

test('ペインが消えても、捕まえた配下の終了を確かめられるまで停止済みにしない', async () => {
  const world = processWorld(); const state = { present: true };
  const ledger = createResidentPaneStop(started);
  const pane = fakePane(state); ledger.track('1', pane);
  // 配下を捕まえて指示を送った直後に、シェルが先に終了する。配下は残る。
  world.deps.killProcess = pid => { world.signals.push(pid); world.shell = false; state.present = false; };
  const stopChildren = async (pid, at, options) => {
    if (!await stopAgentChildren(pid, world.deps, { rootStartedAt: at, ...options, timeoutMs: 30, pollIntervalMs: 1, wait: async () => {} })) throw new Error('not stopped');
  };
  world.deps.wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  await assert.rejects(ledger.stop('1', stopChildren), error => error.residentPaneUnconfirmed === true);
  ledger.exited('1', pane); // ペインの自然終了の通知が来ても、控えは残る。
  assert.equal(ledger.tracks('1'), true);
  await assert.rejects(ledger.stop('1', stopChildren));
  world.child = false;
  await ledger.stop('1', stopChildren);
  assert.equal(ledger.tracks('1'), false);
});

test('プロセス情報を取得できなくても、ペインが消えていれば停止を終える', async t => {
  quiet(t);
  const ledger = createResidentPaneStop({ processStartedAt: async () => { throw new Error('ps timed out'); } });
  ledger.track('1', fakePane({ present: false }));
  await ledger.stop('1', async () => { throw new Error('unexpected'); });
  assert.equal(ledger.tracks('1'), false);
});

test('起点の起動時刻の取得には中断のシグナルを渡し、停止を重ねても中断の待ち受けを増やさない', async () => {
  let received;
  const ledger = createResidentPaneStop({ processStartedAt: async (_pid, options) => { received = options?.signal; return startedAt; } });
  let listeners = 0;
  const add = ledger.signal.addEventListener.bind(ledger.signal);
  ledger.signal.addEventListener = (...args) => { listeners++; add(...args); };
  ledger.track('1', fakePane({ present: false }));
  await ledger.stop('1');
  assert.equal(received, ledger.signal);
  assert.equal(listeners, 0);
  assert.equal(/Promise\.race/.test(fs.readFileSync(path.join(__dirname, '..', 'utils', 'residentPaneStop.js'), 'utf8')), false);
});

test('配下の終了を待つ停止は、アプリの終了で打ち切り、次の指示を送らない', async () => {
  const world = processWorld(); const state = { present: true };
  delete world.deps.wait; // 実物の待ちを中断できることを確かめる。
  const ledger = createResidentPaneStop(started); ledger.track('1', fakePane(state));
  const began = Date.now();
  const stopping = ledger.stop('1', (pid, at, options) => stopAgentChildren(pid, world.deps, { rootStartedAt: at, ...options, pollIntervalMs: 5000, timeoutMs: 20000 }));
  setTimeout(() => ledger.abort(), 50);
  await assert.rejects(stopping, error => error.residentStopAborted === true);
  assert.ok(Date.now() - began < 2000);
  assert.equal(world.signals.length, 1);
});

test('本体の停止は、配下の停止とプロセス表の取得へ中断のシグナルを渡す', async () => {
  const state = { present: true }; const ledger = createResidentPaneStop(started); ledger.track('1', fakePane(state));
  let received;
  const stopPane = mainStopPane(new Map(), ledger, [], async (_pid, _deps, options) => { received = options; return true; });
  await stopPane('1');
  assert.equal(received.signal, ledger.signal);
  assert.equal(received.rootStartedAt, startedAt);
  assert.match(source, /async function listProcessesForRestart\(signal\)[\s\S]{0,900}?\n    signal,\n/);
});

// #839: 終了の指示の直前の確認。偽なら、配下にもペインにも何もしない。
const table = `100 1 Mon Dec 28 10:00:00 2026\n200 100 Mon Dec 28 10:00:01 2026\n`;
function guardedFixture({ children = true, tmuxPane = true } = {}) {
  const calls = [];
  // 保持役は、tmux への指示（run）と照会（hasPane）だけが偽物で、ペインの終了は本物の killPaneConfirmed を通す。
  const state = { present: true, onHasPane: null };
  const pane = { isTmuxPane: tmuxPane, paneId: '%1', pid: 100, exit() { calls.push('exit'); },
    holder: { server: { pid: 9, startTime: 1 }, hasPane: async () => { await state.onHasPane?.(); return state.present; },
      run: async () => { calls.push('kill pane'); state.present = false; }, killPaneConfirmed: TmuxHolder.prototype.killPaneConfirmed } };
  const ledger = createResidentPaneStop(started);
  ledger.track('1', pane);
  let alive = children;
  const stop = (pid, deps, options) => stopAgentChildren(pid, { ...deps, platform: 'darwin',
    listProcesses: async () => (alive ? table : table.split('\n')[0] + '\n'),
    killProcess: () => { calls.push('signal'); alive = false; } }, { ...options, pollIntervalMs: 1 });
  const ptys = new Map([['1', pane]]);
  return { calls, state, ledger, stopPane: mainStopPane(ptys, ledger, [], stop) };
}
for (const [label, options] of [['配下がある', {}], ['配下が無い', { children: false }], ['保持役でないペイン', { tmuxPane: false }]]) {
  test(`#839: 終了の指示の直前の確認が偽なら、何も終了しない（${label}）`, async () => {
    const f = guardedFixture(options);
    assert.equal(await f.stopPane('1', { beforeSignal: () => false }), 'deferred');
    assert.deepEqual(f.calls, []);
    assert.equal(f.ledger.hasChildren('1'), false, '指示を送っていない配下は控えない');
    assert.equal(f.ledger.tracks('1'), options.tmuxPane !== false);
  });
}
test('#839: 終了の指示の直前の確認が通れば、そのあとは確かめ直さず終了を続ける', async () => {
  const f = guardedFixture();
  let asked = 0;
  await f.stopPane('1', { beforeSignal: () => { asked += 1; return asked === 1; } });
  assert.equal(asked, 1);
  assert.deepEqual(f.calls, ['signal', 'kill pane', 'exit']);
});

// 配下が先に自然終了していると、配下の側では確認が呼ばれない。ペインの終了の指示の直前（照会の待ちのあと）で確かめる。
test('#839: 配下が先に終了していて、ペインの終了の照会を待つ間に条件が外れたら、kill-pane を送らない', async () => {
  const f = guardedFixture({ children: false });
  let allowed = true; let lookups = 0;
  // 1 回目は停止の入口の照会、2 回目は killPaneConfirmed の最初の照会。
  f.state.onHasPane = () => { if (++lookups === 2) allowed = false; };
  assert.equal(await f.stopPane('1', { beforeSignal: () => allowed }), 'deferred');
  assert.equal(lookups, 2);
  assert.deepEqual(f.calls, []);
  assert.equal(f.ledger.tracks('1'), true, '控えは残す');
  allowed = true;
  await f.stopPane('1', { beforeSignal: () => allowed });
  assert.deepEqual(f.calls, ['kill pane', 'exit']);
});
test('#839: ペインがもう無いときは、終了の指示の直前の確認で止めない', async () => {
  const f = guardedFixture({ children: false });
  f.state.present = false;
  assert.equal(await f.stopPane('1', { beforeSignal: () => false }), undefined);
  assert.deepEqual(f.calls, ['exit']);
});

test('#839 A63: 印を保存できなければ、配下の持ち主・印・保存の対象を呼ぶ前に戻し、後の保存に混ぜない', () => {
  let saved = null; let fail = false;
  const ledger = createResidentPaneStop({ save: records => { if (fail) throw new Error('disk full'); saved = JSON.parse(JSON.stringify(records)); } });
  const pane = { isTmuxPane: true, paneId: '%1', pid: 100, residentToken: 'old' };
  ledger.carry({ id: '5', token: 'old', children: [[200, 'x']] }, pane);
  ledger.flush();
  fail = true;
  assert.throws(() => ledger.markStarted('5', 'new'), /disk full/);
  assert.deepEqual([ledger.pending(), ledger.isStarted('new')], [[['5', 'old']], false]);
  fail = false;
  ledger.defer('other');
  assert.deepEqual([saved.panes.map(item => item.token), saved.marks], [['old'], []]);
  ledger.markStarted('5', 'new');
  assert.deepEqual([saved.panes.map(item => item.token), saved.marks.map(item => item.token)], [['new'], ['new']]);
});

test('#839 A78: 呼び出し側が確かめた持ち主は新しく控える配下にだけ使い、保存できなければ配下と一緒に戻す', async () => {
  const state = { present: true, fail: false, saved: null };
  const ledger = createResidentPaneStop({ ...started, save: records => {
    if (state.fail) throw new Error('disk full');
    state.saved = JSON.parse(JSON.stringify(records));
  } });
  const owners = () => (state.saved?.panes || []).map(record => [record.token, record.children.map(child => child[0])]);
  ledger.track('1', { ...fakePane(state), paneId: '%1', residentToken: 'candidate' });
  const found = pid => async (root, at, { targets, onTargets }) => { targets.set(pid, startedAt); onTargets(); throw new Error('still running'); };

  state.fail = true;
  await assert.rejects(ledger.stop('1', found(200), { ownerToken: 'owner' }));
  assert.deepEqual(ledger.pending(), []);
  state.fail = false;
  await assert.rejects(ledger.stop('1', found(200), { ownerToken: 'owner' }));
  assert.deepEqual(owners(), [['owner', [200]]]);
  // 控えた配下の持ち主は、あとの停止で変えない。
  await assert.rejects(ledger.stop('1', found(201), { ownerToken: 'another' }));
  assert.deepEqual(owners(), [['owner', [200, 201]]]);
});
