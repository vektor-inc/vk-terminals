'use strict';

// 移動の行と起動の行を分ける再起動、初期指示、期限、本文の受信（issue #843）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createAgentLifecycleStore, parseProcessTable } = require('../utils/agentLifecycle');
const { createBoundedSpawnSync, createDeadline } = require('../utils/paneLaunchRun');
const { attachTrustAutoResponder, getReadyPatternForEngine } = require('../utils/trustPromptWatcher');
const { findCodexRollout } = require('../utils/resumeConversation');
const { CLAUDE_CURRENT_TRUST_PROMPT } = require('./fixtures/trustPrompts');
const { createMatrixRun, settle } = require('./helpers/launchRunMatrix');
const { loadRestart } = require('./helpers/loadRestart');

const mainSource = fs.readFileSync(require.resolve('../main.js'), 'utf8');
const turn = () => new Promise((resolve) => setImmediate(resolve));
const slice = (from, to) => mainSource.slice(mainSource.indexOf(from), mainSource.indexOf(to, mainSource.indexOf(from)));
const noPs = () => Promise.reject(new Error('ps failed'));

// ─── 移動の行と起動の行 ───

test('再起動は、移動の行の成功を確かめるまで起動コマンドを書かない', async () => {
  const run = createMatrixRun(loadRestart);
  await run.start();
  await run.stop();
  await run.ready();
  assert.equal(run.written.length, 2);
  assert.ok(run.written[1].startsWith("cd -- '/work' && "));
  assert.ok(!run.written[1].includes('agent\r'));
  await run.move();
  await run.activate();
  assert.equal(run.written[2], 'agent\r');
});

test('移動の合図だけで、掛け直した hook の合図が無ければ起動コマンドを書かない', async () => {
  const run = createMatrixRun(loadRestart);
  await run.start();
  await run.stop();
  await run.ready();
  run.emit(run.moveSignal('ok').replace(run.readySignal(), ''));
  await settle();
  assert.equal(run.written.length, 2);
  run.emit(run.readySignal());
  await run.activate();
  assert.equal(run.written[2], 'agent\r');
});

test('移動の時間切れのあとに成功の合図が届いても起動せず、読まれるまで次の行を書かない', async () => {
  const run = createMatrixRun(loadRestart);
  await run.start();
  await run.stop();
  await run.ready();
  const late = run.moveSignal('ok');
  assert.equal(await run.finishWithoutMove(), 'move-unconfirmed');
  const next = run.store.prepare('1', 3, run.store.initialize('1', 3), 10, 'agent', '/bin/zsh');
  let settled = false;
  next.then(() => { settled = true; });
  await settle();
  assert.equal(settled, false);
  run.emit(late);
  assert.equal((await next).status, 'ready');
  assert.ok(!run.written.includes('agent\r'));
});

test('起動コマンドを書いた直後の最初の出力に信頼確認があれば Enter を送る', async () => {
  const listeners = [];
  const written = [];
  const shell = {
    pid: 10,
    onData(listener) { listeners.push(listener); return { dispose() {} }; },
    write(data) {
      written.push(data);
      // 同じ同期処理の中で監視が付いていなければ、この出力は届かない。
      if (data === 'agent\r') queueMicrotask(() => listeners.forEach((listener) => listener(CLAUDE_CURRENT_TRUST_PROMPT)));
    },
  };
  let resolveMove;
  const restart = loadRestart({
    shell,
    command: 'agent',
    store: {
      cancelPending() {}, initialize: () => 'token', isCurrent: () => true, activate: async () => true, waitForStart: async () => true,
      hasCompleted: () => false,
      prepare: async (id, generation, token, pid, command) => ({
        status: 'ready', command, setupCommand: 'setup', ready: Promise.resolve('ok'),
        prepareMove: () => ({ line: 'move', result: new Promise((resolve) => { resolveMove = resolve; }), promptReady: Promise.resolve('ok'), markWritten() {} }),
      }),
    },
  }, { cwd: '/work', overrides: { attachTrustAutoResponder } });
  const running = restart();
  await turn();
  await turn();
  assert.deepEqual(written, ['setup\r', 'move\r']);
  resolveMove('ok');
  assert.equal(await running, true);
  await settle();
  assert.deepEqual(written, ['setup\r', 'move\r', 'agent\r', '\r']);
});

// ─── Ctrl+C のあとの入力 ───

for (const [name, inputs, probed] of [
  ['Ctrl+C のあとの入力が無ければ送る', ['\x03'], true],
  ['端末が返す通知は入力と数えない', ['\x03', '\x1b[I'], true],
  ['Ctrl+C のあとに入力があれば送らない', ['\x03', 'ls'], false],
  ['同じまとまりの Ctrl+C のあとに文字があれば送らない', ['\x03ls'], false],
  ['入力のあとの Ctrl+C は送る', ['ls', '\x03'], true],
]) {
  test(`復旧用の短い行: ${name}`, async () => {
    const store = createAgentLifecycleStore({ listProcesses: noPs, readyTimeoutMs: 20 });
    (await store.prepare('1', 1, store.initialize('1', 1), 10, 'agent', '/bin/bash')).markSetupWritten();
    for (const input of inputs) store.noteInput('1', input);
    const written = [];
    const result = await store.prepare('1', 2, store.initialize('1', 2), 10, 'agent', '/bin/bash', { write: (data) => written.push(data) });
    assert.equal(written.length, probed ? 1 : 0);
    assert.deepEqual(result, { status: 'not-ready', reason: 'unread' });
    await store.close();
  });
}

test('復旧用の短い行は、同じ PTY にだけ書く', () => {
  assert.match(mainSource, /write: data => \{ if \(ptys\.get\(termId\) === ptyProcess\) ptyProcess\.write\(data, \{ launch: true \}\); \}, checkShell: true, canWrite \}\)/);
});

// ─── 期限 ───

test('同期のプロセス実行は残り時間で打ち切り、打ち切ったことが分かる', () => {
  const calls = [];
  const bounded = createBoundedSpawnSync(() => 1200.5, (command, args, options) => { calls.push(options); return { status: 0 }; });
  bounded.spawnSync('git', [], { cwd: '/x' });
  assert.deepEqual(calls, [{ cwd: '/x', timeout: 1200, killSignal: 'SIGKILL' }]);
  assert.equal(bounded.timedOut(), false);
  const real = createBoundedSpawnSync(() => 100);
  real.spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {});
  assert.equal(real.timedOut(), true);
  const none = createBoundedSpawnSync(() => 0, () => assert.fail('実行しない'));
  assert.equal(none.spawnSync('git', [], {}).error.code, 'ETIMEDOUT');
  assert.equal(none.timedOut(), true);
});

test('会話の探索は、期限を過ぎたら残りのフォルダを読まない', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-find-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '11111111-2222-3333-4444-555555555555';
  const day = path.join(root, '2026', '11', '30');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-11-30T01-02-03-${id}.jsonl`), '');
  assert.ok(await findCodexRollout([root], id));
  let checks = 0;
  assert.equal(await findCodexRollout([root], id, undefined, { isExpired: () => (checks += 1) > 2 }), null);
  assert.equal(checks, 3);
});

// ─── 起動用の資材 ───

// 再起動 API の受け口を、起動の処理だけ差し替えて動かす。
async function callRestartRoute(restartAgentInTerminal, overrides = {}) {
  const start = mainSource.indexOf("url.pathname === '/api/restart-agent'");
  let depth = 0;
  let end = mainSource.indexOf('{', start);
  for (; end < mainSource.length; end += 1) {
    if (mainSource[end] === '{') depth += 1;
    else if (mainSource[end] === '}' && --depth === 0) break;
  }
  const request = { ok: true, termId: '7', engine: 'claude', expectedGeneration: 1 };
  const discarded = [];
  let hooks;
  const context = {
    isForbiddenOrigin: () => false,
    readJsonBody: (req, res, limit, callback) => { context.pending = callback(JSON.stringify(request)); },
    validateRestartAgentRequest: () => ({ ...request }), isValidEngine: () => true, isValidModelForEngine: () => true,
    validateCodexLaunchOptions: () => true, validateClaudeSettingsPresetForEngine: () => true, isValidConversationId: () => true,
    ptys: new Map([['7', { pid: 10 }]]), agentGenerations: new Map([['7', 1]]), isProtectedResidentPane: () => false,
    resolveCodexLaunchOptions: () => ({ ok: true, options: {}, discard: () => discarded.push('home') }),
    resolveClaudeSettingsLaunchOptions: (engine, flag, options) => options,
    runGitHubReachabilityGate: async (_policy, { proceed }) => proceed(), githubReachabilityCheck() {},
    ptyShutdownGate: { isPaneCreationBlocked: () => false }, win: { isDestroyed: () => false, webContents: { send() {} } },
    restartAgentOperations: new Map(), RESTART_AGENT_QUEUE_TIMEOUT_MS: 1000,
    ptyShellExecutables: new Map(), HOOK_UNAVAILABLE: 'hook',
    RESTART_HANDOVER_FAILED: 'handover-failed', RESTART_OUT_OF_TIME: 'out-of-time', RESTART_INPUT_CANCELLED: 'input-cancelled',
    RESTART_EXPIRED_AFTER_STOP: 'expired-after-stop',
    stagePaneBackgroundWork: () => ({ options: {}, commit() {}, discard: () => discarded.push('background') }),
    createPaneAgentLaunch: (id, pane, value) => { hooks = value; return {}; },
    conditionalTerminalInput: { markChanged() {} },
    restartAgentInTerminal: async () => restartAgentInTerminal(hooks),
    claimPaneRestartSlot: () => ({ slot: null, release() {} }),
    createDeadline, createBoundedSpawnSync, RESTART_AGENT_DEADLINE_MS: 25000,
    RESTART_AGENT_MIN_BEFORE_STOP_MS: 10000, GITHUB_REACHABILITY_TIMEOUT_MS: 10000,
    resumeConversation: { copyRolloutIntoPolicyHome: () => new Promise(() => {}) },
    agentLifecycles: { isCurrent: () => false, initialize() {} },
    Date, Promise, setTimeout, clearTimeout, console: { error() {}, warn() {}, log() {} }, LOG_PREFIX: 'test',
    ...overrides,
  };
  const run = vm.runInNewContext(`(function (req, res, url) { if (req.method === 'POST' && ${mainSource.slice(start, end + 1)} })`, context);
  const reply = {};
  run({ method: 'POST' }, { writeHead: (status) => { reply.status = status; }, end: (body) => { reply.body = JSON.parse(body); } }, { pathname: '/api/restart-agent' });
  await context.pending;
  return { ...reply, discarded };
}

test('起動コマンドを書こうとした後の失敗では、起動用の資材を残す', async () => {
  const reply = await callRestartRoute((hooks) => { hooks.onLaunchAttempt(); throw new Error('write failed'); });
  assert.equal(reply.status, 500);
  assert.deepEqual(reply.discarded, []);
});

test('起動コマンドを書く前の失敗では、起動用の資材を回収する', async () => {
  const reply = await callRestartRoute(() => { throw new Error('move failed'); });
  assert.equal(reply.status, 500);
  assert.deepEqual(reply.discarded.sort(), ['background', 'home']);
});

test('会話の複製が終わっていない間は、専用フォルダを回収しない', async () => {
  const reply = await callRestartRoute((hooks) => { hooks.afterStop(); return 'expired-after-stop'; }, {
    validateRestartAgentRequest: () => ({ ok: true, termId: '7', engine: 'codex', expectedGeneration: 1, resumeConversationId: 'id' }),
    locateResumeConversation: async () => ({ ok: true, rollout: {} }),
    resolveCodexLaunchOptions: () => ({ ok: true, options: { codexPolicyHome: '/home' }, discard: () => assert.fail('複製中に回収しない') }),
    RESTART_EXPIRED_AFTER_STOP: 'expired-after-stop',
  });
  assert.equal(reply.status, 504);
  assert.deepEqual(reply.discarded, ['background']);
});

test('Git の確認が残り時間で終わらない再起動は、何も止めずに 504 を返す', async () => {
  const reply = await callRestartRoute(() => assert.fail('再起動しない'), {
    RESTART_AGENT_MIN_BEFORE_STOP_MS: 30000,
    resolveCodexLaunchOptions: (engine, request, { spawnSync }) => { spawnSync('git', [], {}); return { ok: false, error: 'git failed' }; },
  });
  assert.equal(reply.status, 504);
  assert.equal(reply.body.stopped, false);
});

// ─── 初期指示 ───

// ペイン作成時の監視を main.js から取り出し、手で進めるタイマーで動かす。
function createCreationWatcher() {
  const written = [];
  const timers = [];
  const pane = { write: (data) => written.push(data) };
  const gates = new Map();
  const context = vm.createContext({
    ptys: new Map([['1', pane]]), id: '1', ptyProcess: pane, paneLaunchGates: gates, isFirstTerminal: true,
    config: { initialCommand: 'hello' }, resolvedEngine: 'claude', work: null, WATCH_TIMEOUT_MS: 10000,
    trustGate: {
      shouldStopWatching: () => false, disableDelayedRestrictedResponse() {}, canAutoRespondToPrompt: () => false,
      markTrustHandled() {}, markReadyDetected() {},
    },
    getReadyPatternForEngine, skipsAutoInput: require('../utils/trustPromptWatcher').skipsAutoInput, stripAnsiForPattern: (data) => data, performance, LOG_PREFIX: 'test', console: { log() {}, warn() {} },
    setTimeout: (callback) => { timers.push(callback); return timers.length; },
    clearTimeout: (timer) => { timers[timer - 1] = null; },
  });
  vm.runInContext(`
    let sent = false, initialCommandGaveUp = false, initialCommandAborted = false, initialCommandConfirming = false, initialCommandDropped = false, agentLaunchWritten = false, observingLaunch = false;
    let watchedEngine = resolvedEngine, readyPattern = getReadyPatternForEngine(resolvedEngine), isWatchedLaunchCurrent = () => true;
    let isRestartWatch = false, confirmWatchedForeground = null, buffer = '', recentChunks = [], promptWatcher = null, promptWatcherTimeoutId = null;
    ${slice('    const stopWatchingIfDone = ', '    // restartAgentInTerminal が同じ pty へ来た場合')}
    globalThis.emit = (data) => promptWatcher && promptWatcher(data);
  `, context);
  return {
    written,
    gate: gates.get('1'),
    emit: (data) => context.emit(data),
    fireTimers: () => timers.splice(0, timers.length).forEach((callback) => callback?.()),
  };
}

test('初回起動は、ready の表示が無くても時間切れで初期指示を送る', () => {
  const watcher = createCreationWatcher();
  watcher.gate.launchWritten('claude', () => true);
  watcher.fireTimers();
  assert.deepEqual(watcher.written, ['hello\r']);
});

test('再起動は、時間切れでは初期指示を送らない', () => {
  const watcher = createCreationWatcher();
  watcher.gate.launchWritten('claude', () => true, { restart: true, confirmForeground: async () => true });
  watcher.fireTimers();
  assert.deepEqual(watcher.written, []);
});

for (const [name, foreground, expected] of [['前景にいれば送る', true, ['hello\r']], ['前景にいなければ送らない', false, []]]) {
  test(`再起動は ready の表示を検知し、AI が${name}`, async () => {
    const watcher = createCreationWatcher();
    watcher.gate.launchWritten('claude', () => true, { restart: true, confirmForeground: async () => foreground });
    watcher.emit('? for shortcuts');
    await turn();
    assert.deepEqual(watcher.written, expected);
  });
}

test('AI のプロセスが前景にいるかを、起動した時のプロセスで確かめる', async () => {
  const shellRow = (tpgid) => `10 1 10 ${tpgid} Ss Fri Dec 18 09:00:00 2026\n`;
  const agentRow = '20 10 20 20 S+ Fri Dec 18 09:00:01 2026\n';
  let rows = shellRow(10);
  const store = createAgentLifecycleStore({ listProcesses: async () => parseProcessTable(rows), setTimer: () => 0, clearTimer: () => {} });
  const token = store.initialize('1', 1);
  await store.prepare('1', 1, token, 10, 'agent', '/bin/zsh');
  await store.activate('1', 1, token);
  rows = shellRow(20) + agentRow;
  store.getEntry('1', 1).trackedGroups = new Map([[20, new Map([[20, parseProcessTable(rows).get(20).lstart]])]]);
  assert.equal(await store.isForeground('1', 1, token), true);
  rows = shellRow(10) + agentRow;
  assert.equal(await store.isForeground('1', 1, token), false, 'シェルが前景');
  rows = shellRow(20);
  assert.equal(await store.isForeground('1', 1, token), false, 'AI が居ない');
  assert.equal(await store.isForeground('1', 2, token), false, '世代違い');
  await store.close();
});

// ─── 本文の受信 ───

function createBodyReader() {
  const context = vm.createContext({ Buffer, Promise, setTimeout, clearTimeout, console: { error() {} }, LOG_PREFIX: 'test' });
  vm.runInContext(`${slice('  const readJsonBody = ', '  // ─── 起動試行')}\nglobalThis.read = readJsonBody;`, context);
  return context.read;
}

function createExchange() {
  const req = new EventEmitter();
  req.destroy = () => {};
  const replies = [];
  const res = {
    headersSent: false,
    writeHead(status) { if (this.headersSent) throw new Error('headers already sent'); this.headersSent = true; replies.push(status); },
    end() {},
  };
  return { req, res, replies };
}

for (const [name, events, replies, bodies, timeouts] of [
  ['完了', (req) => { req.emit('data', Buffer.from('ok')); req.emit('end'); req.emit('close'); }, [], ['ok'], 0],
  ['サイズ超過', (req) => { req.emit('data', Buffer.alloc(20)); req.emit('data', Buffer.alloc(20)); req.emit('end'); }, [413], [], 0],
  ['切断', (req) => { req.emit('close'); req.emit('data', Buffer.alloc(20)); req.emit('end'); }, [], [], 0],
]) {
  test(`本文の受信は 1 度だけ確定する: ${name}`, async () => {
    const { req, res, replies: actual } = createExchange();
    const received = [];
    let expired = 0;
    createBodyReader()(req, res, 10, (body) => received.push(body), undefined, { timeoutMs: 10, onTimeout: () => { expired += 1; } });
    events(req);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(actual, replies);
    assert.deepEqual(received, bodies);
    assert.equal(expired, timeouts);
    assert.equal(req.listenerCount('data') + req.listenerCount('end'), 0);
  });
}

test('本文の受信が時間切れになった後の超過や完了には、何も返さない', async () => {
  const { req, res, replies } = createExchange();
  const received = [];
  createBodyReader()(req, res, 10, (body) => received.push(body), undefined, { timeoutMs: 5, onTimeout: () => res.writeHead(504) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  req.emit('data', Buffer.alloc(20));
  req.emit('end');
  assert.deepEqual(replies, [504]);
  assert.deepEqual(received, []);
});

// ─── 案内 ───

test('常駐エージェントのペインには、自動で起動し直す案内を出す', () => {
  const sent = [];
  const pane = {};
  const context = vm.createContext({
    ptys: new Map([['1', pane]]), outputReplay: { append() {}, isHeld: () => false },
    win: { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args[2]) } },
  });
  vm.runInContext(slice('const LAUNCH_CANCELLED_NOTICE', '// POST /api/restart-agent 全体の期限'), context);
  vm.runInContext(`${slice('function notifyLaunchCancelled(', '\n}\n')}\n}`, context);
  context.notifyLaunchCancelled('1', pane, { resident: true });
  context.notifyLaunchCancelled('1', pane);
  assert.match(sent[0], /少し待つと自動で起動し直します。起動するまで入力しないでください。/);
  assert.doesNotMatch(sent[0], /閉じて開き直して/);
  assert.match(sent[1], /閉じて開き直してください。/);
});

test('常駐エージェントの再起動で入力により取りやめると、常駐向けの案内になる', async () => {
  const notices = [];
  let resolveReady;
  const shell = { pid: 10, write() {} };
  const restart = loadRestart({
    shell,
    command: 'agent',
    store: {
      cancelPending() {}, initialize: () => 'token', isCurrent: () => true,
      prepare: async (id, generation, token, pid, command) => ({ status: 'ready', command, setupCommand: 'setup', ready: new Promise((resolve) => { resolveReady = resolve; }) }),
    },
  }, { overrides: { notifyLaunchCancelled: (id, pty, options) => notices.push(options.resident) } });
  const running = restart();
  await turn();
  restart.context.paneLaunchRuns.noteInput(shell, 'a');
  resolveReady('ok');
  assert.equal(await running, 'input-cancelled');
  assert.deepEqual(notices, [true]);
});

test('起動回の入力の押さえは、移動の行を書いた後も続く', async () => {
  const run = createMatrixRun(loadRestart);
  await run.start();
  await run.stop();
  await run.ready();
  assert.equal(run.runs.isReserved(run.shell), true);
});

// ─── 終了の合図と、移動後のプロンプトの待ち ───

for (const [name, completeWhileReading] of [['確かめる前', false], ['プロセス一覧の取得中', true]]) {
  test(`終了の合図を${name}に受け取ったら、古いプロセス表で前景と判断しない`, async () => {
    const lstart = 'Fri Dec 18 09:00:01 2026';
    const table = parseProcessTable(`10 1 10 20 Ss Fri Dec 18 09:00:00 2026\n20 10 20 20 S+ ${lstart}\n`);
    let hold = null;
    const store = createAgentLifecycleStore({
      listProcesses: () => (hold ? hold.promise : Promise.resolve(table)), setTimer: () => 0, clearTimer: () => {},
    });
    const token = store.initialize('1', 1);
    const prepared = await store.prepare('1', 1, token, 10, 'agent', '/bin/zsh');
    await store.activate('1', 1, token);
    store.getEntry('1', 1).trackedGroups = new Map([[20, new Map([[20, table.get(20).lstart]])]]);
    assert.equal(await store.isForeground('1', 1, token), true);
    const marker = prepared.setupCommand.match(/VKAgentLifecycle=([a-f0-9]+)/)[1];
    let release;
    if (completeWhileReading) hold = { promise: new Promise((resolve) => { release = resolve; }) };
    const pending = completeWhileReading ? store.isForeground('1', 1, token) : null;
    store.filterOutput('1', `\x1b]1337;VKAgentLifecycle=${marker}\x07`);
    release?.(table);
    assert.equal(await (pending || store.isForeground('1', 1, token)), false);
    assert.equal(store.hasCompleted('1', 1, token), true);
    await store.close();
  });
}

test('再起動した AI の終了の合図を受け取ったら、初期指示を書く直前の確認が通らない', async () => {
  const run = createMatrixRun(loadRestart);
  await run.start();
  await run.stop();
  await run.ready();
  await run.move();
  await run.activate();
  await run.confirm();
  assert.equal(run.isWatchedLaunchCurrent(), true);
  run.emit(run.completionSignal());
  assert.equal(run.isWatchedLaunchCurrent(), false);
});

// 移動の合図だけを先に届け、プロンプトの合図を別に届けられる状態まで進める。
async function movedWithoutPrompt(overrides) {
  const run = createMatrixRun(loadRestart, { overrides });
  await run.start();
  await run.stop();
  await run.ready();
  run.emit(run.moveSignal('ok').replace(run.readySignal(), ''));
  await settle();
  return run;
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('移動の合図のあとにプロンプトが表示されれば起動する', async () => {
  const run = await movedWithoutPrompt({ DEFAULT_SHELL_READY_TIMEOUT_MS: 2000 });
  await wait(80);
  run.emit(run.readySignal());
  await run.activate();
  assert.equal(run.written[2], 'agent\r');
});

// 移動の結果は、シェルの準備の上限と要求の残り時間の、短いほうまで待つ。
for (const [name, limit, deadline] of [['準備の上限', 30, undefined], ['要求の残り時間', 60000, 300]]) {
  test(`移動の結果が${name}まで届かなければ起動しない`, { timeout: 2000 }, async () => {
    const written = [];
    const restart = loadRestart({
      shell: { pid: 10, write: (data) => written.push(data) },
      command: 'agent',
      store: {
        cancelPending() {}, initialize: () => 'token', isCurrent: () => true, activate: async () => true, hasCompleted: () => false,
        prepare: async (id, generation, token, pid, command) => ({
          status: 'ready', command, setupCommand: 'setup', ready: Promise.resolve('ok'),
          prepareMove: () => ({ line: 'move', result: new Promise(() => {}), promptReady: new Promise(() => {}), markWritten() {} }),
        }),
      },
    }, {
      cwd: '/work',
      restartOptions: deadline ? { deadline: createDeadline(deadline) } : {},
      overrides: { DEFAULT_SHELL_READY_TIMEOUT_MS: limit, RESTART_AGENT_MIN_BEFORE_STOP_MS: 0 },
    });
    assert.equal(await restart(), 'move-unconfirmed');
    assert.deepEqual(written, ['setup\r', 'move\r']);
  });
}

// 要求の期限が無い呼び出し（常駐エージェント）でも、プロンプトの上限が効く。
for (const [name, restartOptions] of [['期限のある再起動', undefined], ['期限の無い再起動', {}]]) {
  test(`移動後のプロンプトが上限まで表示されなければ起動しない: ${name}`, { timeout: 5000 }, async () => {
    let result;
    const written = [];
    const shell = { pid: 10, write: (data) => written.push(data) };
    let resolveResult;
    const restart = loadRestart({
      shell,
      command: 'agent',
      store: {
        cancelPending() {}, initialize: () => 'token', isCurrent: () => true, activate: async () => true, hasCompleted: () => false,
        prepare: async (id, generation, token, pid, command) => ({
          status: 'ready', command, setupCommand: 'setup', ready: Promise.resolve('ok'),
          prepareMove: () => ({ line: 'move', result: new Promise((resolve) => { resolveResult = resolve; }), promptReady: new Promise(() => {}), markWritten() {} }),
        }),
      },
    }, {
      cwd: '/work',
      restartOptions: restartOptions || { deadline: createDeadline(25000) },
      overrides: { DEFAULT_SHELL_READY_TIMEOUT_MS: 30, RESTART_AGENT_MIN_BEFORE_STOP_MS: 0 },
    });
    const running = restart().then((value) => { result = value; });
    await settle();
    resolveResult('ok');
    await running;
    assert.equal(result, 'shell-not-ready');
    assert.deepEqual(written, ['setup\r', 'move\r']);
  });
}

test('再起動した AI の終了の合図を受け取ったら、信頼確認への Enter を書かない', async () => {
  let responder;
  const run = createMatrixRun(loadRestart, {
    overrides: { attachTrustAutoResponder: (_pty, options) => { responder = options; return { dispose() {}, markInputSent() {} }; } },
  });
  await run.start();
  await run.stop();
  await run.ready();
  await run.move();
  await run.activate();
  await run.confirm();
  assert.equal(responder.isAlive(), true);
  run.emit(run.completionSignal());
  assert.equal(responder.isAlive(), false);
});

// 到達確認が要る再起動。期限の残りは MIN_BEFORE_STOP との差で決まる。
function callRestartWithReachability({ deadlineMs, githubCheck = { repo: 'o/r' }, check, ...overrides }) {
  const { runGitHubReachabilityGate } = require('../utils/githubReachability');
  const calls = { check: [], restart: 0 };
  return callRestartRoute(() => { calls.restart += 1; return true; }, {
    RESTART_AGENT_DEADLINE_MS: deadlineMs,
    runGitHubReachabilityGate,
    resolveCodexLaunchOptions: () => ({ ok: true, options: {}, discard() {}, ...(githubCheck ? { githubCheck } : {}) }),
    githubReachabilityCheck: async (options) => { calls.check.push(options.timeoutMs); return check(options); },
    ...overrides,
  }).then((reply) => { console.log(reply.body); return { ...reply, calls }; });
}
const unreachable = { ok: false, reason: 'unreachable' };

test('到達確認に使える時間が残っていなければ、確認せずに 504 を返す', async () => {
  const reply = await callRestartWithReachability({ deadlineMs: 9000, check: () => assert.fail('確認しない') });
  assert.equal(reply.status, 504);
  assert.equal(reply.body.stopped, false);
  assert.deepEqual(reply.calls, { check: [], restart: 0 });
});

test('期限で短くした到達確認が期限切れで失敗したら、504 を返す', async () => {
  const reply = await callRestartWithReachability({
    deadlineMs: 10050,
    check: ({ timeoutMs }) => new Promise((resolve) => setTimeout(() => resolve(unreachable), timeoutMs + 5)),
  });
  assert.equal(reply.status, 504);
  assert.equal(reply.body.stopped, false);
  assert.equal(reply.calls.restart, 0);
});

for (const [name, deadlineMs] of [['打ち切りを短くしていない', 25000], ['打ち切りは短いが時間が残っている', 15000]]) {
  test(`到達できない失敗は 503 のまま返す: ${name}`, async () => {
    const reply = await callRestartWithReachability({ deadlineMs, check: () => unreachable });
    assert.equal(reply.status, 503);
    assert.equal(reply.body.error, 'github unreachable');
  });
}

test('到達確認が要らない再起動は、残り時間にかかわらず再起動の処理へ進む', async () => {
  const reply = await callRestartWithReachability({ deadlineMs: 9000, githubCheck: null, check: () => assert.fail('確認しない') });
  assert.equal(reply.calls.restart, 1);
});

for (const [name, remaining, status] of [['1ms 以下なら 504', 10001, 504], ['1ms を超えていれば 503', 10002, 503]]) {
  test(`使える時間が上限ちょうどの到達確認が失敗し、戻った時点の残りが ${name} を返す`, async () => {
    // 確認の開始時はちょうど上限が使え、戻った時点の残りを差し替える。
    let left = 20000;
    const reply = await callRestartWithReachability({ deadlineMs: 25000, check: () => { left = remaining; return unreachable; },
      createDeadline: () => ({ remaining: () => left, expired: () => false, race: (promise) => promise }) });
    assert.deepEqual(reply.calls.check, [10000]);
    assert.equal(reply.status, status);
  });
}
