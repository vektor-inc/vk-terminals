// シェルの起動が遅い場合の AI の起動（issue #843）。実物の zsh と呼び出しを記録するだけの偽 AI、
// および準備の合図の結果を差し替えた再起動の処理で確かめる。
// 利用者の設定は読まないよう、ZDOTDIR と HOME は一時フォルダにする。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const { scheduleLaunchCommand } = require('../utils/delayedLaunch');
const { createAgentLifecycleStore, SHELL_READY } = require('../utils/agentLifecycle');
const { TmuxHolder, stopHolder, supportsHolderCommands } = require('../utils/paneHolder');

// 起動コマンドが切れるのは保持役（tmux）経由で書いた場合のため、製品の保持役を専用ソケットで使う。
const skip = process.platform === 'win32' || spawnSync('/bin/zsh', ['--version']).status !== 0 ||
  !supportsHolderCommands(String(spawnSync('tmux', ['-V']).stdout || '').trim());
// 準備コマンドと合わせると端末の未読入力の上限（約 1,024 バイト）を超える長さ。
const LONG_ARGUMENT = 'x'.repeat(400);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs, name) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`${name} timeout after ${timeoutMs}ms`);
    await sleep(20);
  }
}

function createSlowZsh(t, { startupSeconds, storeOptions = {} }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-slow-zsh-')));
  fs.writeFileSync(path.join(root, '.zshrc'), `sleep ${startupSeconds}\nPS1='VK_PROMPT> '\n`);
  const calls = path.join(root, 'calls');
  const agent = path.join(root, 'fake-ai');
  fs.writeFileSync(agent, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: root, ZDOTDIR: root, TERM: 'xterm-256color', HISTFILE: path.join(root, 'history'), VK_TERMINALS_HOLDER_RUN_DIR: root };
  const holder = new TmuxHolder({ presence: 'absent', env, home: root });
  t.after(() => {
    try { holder.disconnect(); } catch (_error) {}
    try { stopHolder(holder.socket, 'tmux', env); } catch (_error) {}
  });
  const shell = holder.createPane({ shell: '/bin/zsh', cwd: root, env, termId: '1' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const store = createAgentLifecycleStore({ pollIntervalMs: 20, ...storeOptions });
  t.after(() => store.close());
  let output = '';
  shell.onData((data) => { output += store.filterOutput('1', data); });
  return {
    shell,
    store,
    command: `${agent} ${LONG_ARGUMENT} --end`,
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []),
    output: () => output,
  };
}

function launch(zsh, overrides = {}) {
  const token = zsh.store.initialize('1', 1);
  scheduleLaunchCommand({
    ptys: new Map([['1', zsh.shell]]),
    id: '1',
    ptyProcess: zsh.shell,
    command: zsh.command,
    prepareCommand: (command) => zsh.store.prepare('1', 1, token, zsh.shell.pid, command, '/bin/zsh'),
    activateCommand: () => zsh.store.activate('1', 1, token),
    isLaunchCurrent: () => zsh.store.isCurrent('1', 1, token),
    discard: () => {},
    delayMs: 200,
    ...overrides,
  });
}

// main.js の再起動の処理を、そのままの形で取り出して動かす。
function loadRestart(zsh, { overrides = {}, changeDirectory = null, restartOptions } = {}) {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const start = source.indexOf('function createPaneAgentLaunch(');
  const end = source.indexOf('// ─── HTTP API', start);
  let generation = 1;
  const context = vm.createContext({
    agentLifecycles: zsh.store, SHELL_READY,
    supportsPromptHook: require('../utils/agentLifecycle').supportsPromptHook,
    externalSends: require('../utils/externalSendTracker').createExternalSendTracker(),
    RESTART_SHELL_UNREAD: 'shell-unread', RESTART_MOVE_FAILED: 'move-failed', RESTART_MOVE_UNCONFIRMED: 'move-unconfirmed',
    RESTART_EXPIRED_AFTER_STOP: 'expired-after-stop', MOVE_CONFIRM_TIMEOUT_MS: 5000, AGENT_START_CONFIRM_TIMEOUT_MS: 300,
    notifyLaunchCancelled() {},
    agentGenerations: { get: () => generation, increment: () => ++generation },
    restartAgentOperations: new Map(), shellStartupReadiness: new WeakMap(),
    ptys: new Map([['1', zsh.shell]]), ptyShellExecutables: new Map([['1', '/bin/zsh']]),
    restartTrustResponders: new Map(), paneCreationTrustWatchers: new Map(), paneLaunchGates: new Map(),
    paneLaunchRuns: require('../utils/paneLaunchRun').createPaneLaunchRuns(), createDeadline: require('../utils/paneLaunchRun').createDeadline,
    RESTART_AGENT_MIN_BEFORE_STOP_MS: 10000, RESTART_INPUT_CANCELLED: 'input-cancelled', RESTART_OUT_OF_TIME: 'out-of-time',
    stopAgentChildren: async () => true, listProcessesForRestart: async () => new Map(),
    STOP_GUARDED: 'stop-guarded', RESTART_GUARDED: 'guarded', RESTART_HANDOVER_FAILED: 'handover-failed', RESTART_SHELL_NOT_READY: 'shell-not-ready',
    workPaneMark: () => null, attachTrustAutoResponder: () => ({ dispose() {}, markInputSent() {} }),
    RESOLVED_TRUST_WINDOW_MS: 30000, RESOLVED_READY_GRACE_MS: 3000, RESIDENT_CLEAR_INPUT_DELAY_MS: 200,
    isTaskPolicyCodexLaunch: () => false, launchInputQuiet: { begin() {} },
    performance, process, setTimeout, console: { log() {}, warn() {} }, LOG_PREFIX: 'test',
    ...overrides,
  });
  vm.runInContext(source.slice(start, end), context);
  const restart = () => context.restartAgentInTerminal(
    zsh.shell, { termId: '1', engine: 'claude' }, { residentCommand: zsh.command },
    context.createPaneAgentLaunch('1', zsh.shell), changeDirectory, restartOptions,
  );
  restart.context = context;
  return restart;
}

test('zsh の起動が 3 秒遅れても、起動コマンドは切れずに 1 回だけ実行される（#843）', { skip, timeout: 20000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 3 });
  launch(zsh);
  await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
  await sleep(500);
  assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
});

test('シェルが 3 秒ふさがっていても、再起動の起動コマンドは切れずに 1 回だけ実行される（#843）', { skip, timeout: 20000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 0 });
  await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
  zsh.shell.write('sleep 3\r');
  await sleep(200);
  assert.equal(await loadRestart(zsh)(), true);
  await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
  await sleep(500);
  assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
});

test('上限まで準備ができなければ、シェルが後から読めるようになっても起動コマンドは書かれない（#843）', { skip, timeout: 20000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 2, storeOptions: { readyTimeoutMs: 500 } });
  let notReady = 0;
  launch(zsh, { onShellNotReady: () => { notReady += 1; } });
  await waitFor(() => zsh.output().includes('VK_PROMPT>'), 10000, 'prompt');
  await sleep(500);
  assert.equal(notReady, 1);
  assert.deepEqual(zsh.calls(), []);
  assert.doesNotMatch(zsh.output(), /fake-ai/);
});

// 再起動の処理へ、準備の合図の結果を差し替えて渡す。
async function restartWithReadiness(readiness) {
  const written = [];
  let activated = 0;
  const fake = {
    shell: { pid: 10, write: (data) => written.push(data) },
    command: 'agent',
    store: {
      cancelPending() {}, initialize: () => 'token', isCurrent: () => true,
      activate: async () => { activated += 1; },
      prepare: async (id, generation, token, pid, command) => ({
        status: 'ready', command, setupCommand: 'setup-hook', cleanupCommand: 'cleanup-hook', ready: Promise.resolve(readiness),
      }),
    },
  };
  const result = await loadRestart(fake)();
  return { result, written, activated };
}

for (const [readiness, expectedResult, expectedWrites] of [
  [SHELL_READY.OK, true, ['setup-hook\r', 'agent\r']],
  [SHELL_READY.FAILED, true, ['setup-hook\r', 'cleanup-hook\r', 'agent\r']],
  [SHELL_READY.TIMEOUT, 'shell-not-ready', ['setup-hook\r']],
  [SHELL_READY.CANCELLED, false, ['setup-hook\r']],
]) {
  test(`再起動は、準備の合図の結果が ${readiness} のとき決まった書き込みと戻り値になる（#843）`, async () => {
    const { result, written, activated } = await restartWithReadiness(readiness);
    assert.equal(result, expectedResult);
    assert.deepEqual(written, expectedWrites);
    assert.equal(activated, readiness === SHELL_READY.OK ? 1 : 0);
  });
}

test('再起動の呼び出し元は、準備の時間切れを起動していない失敗として扱う（#843）', () => {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  // 常駐エージェントは起動の失敗に数えるため投げ、HTTP は世代を添えた失敗を返す。どちらも成功の処理より前に分ける。
  assert.match(source, /if \(result === RESTART_SHELL_NOT_READY\) throw new Error\([\s\S]*?if \(result === true\)/);
  assert.match(source, /if \(stopped === RESTART_SHELL_NOT_READY\) \{\s*res\.writeHead\(500[\s\S]*?stopped: true, generation: startedGeneration[\s\S]*?launchHomeInUse = true;/);
});

// ここからは、起動の準備中の入力・長い cd・再起動の期限・監視の引き継ぎ。
const { createPaneLaunchRuns, createDeadline } = require('../utils/paneLaunchRun');

// 準備の合図を手で解決する、書き込みを記録するだけのペイン。
function createFakePane({ status = 'ready' } = {}) {
  const written = [];
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  return {
    written,
    resolveReady,
    shell: { pid: 10, write: (data) => written.push(data), onData: () => ({ dispose() {} }) },
    command: 'agent',
    store: {
      cancelPending() {}, initialize: () => 'token', isCurrent: () => true, activate: async () => true, waitForStart: async () => true,
      prepare: async (id, generation, token, pid, command) => (status === 'ready'
        ? { status, command, setupCommand: 'setup-hook', cleanupCommand: 'cleanup-hook', ready }
        : { status, command }),
    },
  };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

for (const [name, input, expected] of [
  ['利用者のキー入力', 'l', { result: 'input-cancelled', written: ['setup-hook\r'] }],
  ['端末が返す応答と通知', '\x1b[I\x1b[24;80R\x1b[?1;2c', { result: true, written: ['setup-hook\r', 'agent\r'] }],
]) {
  test(`再起動の準備中の入力: ${name}（#843）`, async () => {
    const pane = createFakePane();
    const restart = loadRestart(pane);
    const running = restart();
    await turn();
    const runs = restart.context.paneLaunchRuns;
    assert.equal(runs.isReserved(pane.shell), true);
    runs.noteInput(pane.shell, input);
    pane.resolveReady(SHELL_READY.OK);
    assert.equal(await running, expected.result);
    assert.deepEqual(pane.written, expected.written);
    assert.equal(runs.isReserved(pane.shell), false);
  });
}

test('初回起動は、準備中に利用者が入力したら起動コマンドも後始末も書かず、起動していない失敗にする（#843）', async () => {
  const pane = createFakePane();
  const runs = createPaneLaunchRuns();
  let fire;
  let discarded = 0;
  scheduleLaunchCommand({
    ptys: new Map([['1', pane.shell]]), id: '1', ptyProcess: pane.shell, command: 'agent', delayMs: 200,
    setTimer: (callback) => { fire = callback; }, discard: () => { discarded += 1; },
    prepareCommand: (command) => pane.store.prepare('1', 1, 'token', 10, command),
    beginLaunchRun: () => runs.begin(pane.shell),
  });
  assert.equal(runs.isReserved(pane.shell), true);
  fire();
  await turn();
  runs.noteInput(pane.shell, 'ssh host');
  pane.resolveReady(SHELL_READY.OK);
  await turn();
  assert.deepEqual(pane.written, ['setup-hook\r']);
  assert.equal(discarded, 1);
  assert.equal(runs.isReserved(pane.shell), false);
});

// /api/send の受け口を main.js から取り出し、準備中のペインへ送る。
function sendWhile({ input, reserveAt, reserve = true }) {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const from = source.indexOf("    if (req.method === 'POST' && url.pathname === '/api/send') {");
  const block = source.slice(from, source.indexOf('\n    if (req.method === ', from + 10));
  const written = [];
  const response = {};
  const pane = { write: (data) => written.push(data) };
  const runs = createPaneLaunchRuns();
  let releaseEnter = null;
  const context = vm.createContext({
    console, isForbiddenOrigin: () => false, readJsonBody: (req, res, max, done) => done(JSON.stringify({ termId: '1', input })),
    residentRuntime: null, paneLaunchRuns: runs, ptys: new Map([['1', pane]]), agentGenerations: { get: () => 1 },
    externalSends: { begin: () => () => {}, isBlocked: () => false }, validateConditionalEnterRequest: () => ({ conditional: false }),
    userInputRevisions: { note() {} }, win: null, SEND_ENTER_SPLIT_DELAY_MS: 1,
    setTimeout: (callback) => { releaseEnter = callback; },
  });
  if (reserveAt === 'before') runs.begin(pane, undefined, { reserve });
  vm.runInContext(`(function (req, res, url) {\n${block}\n})`, context)({ method: 'POST' },
    { writeHead: (status) => { response.status = status; }, end: (body) => { response.body = JSON.parse(body); } }, { pathname: '/api/send' });
  if (reserveAt === 'before-enter') runs.begin(pane);
  releaseEnter?.();
  return { response, written };
}

test('起動の準備中の /api/send は、何も書かずに 409 を返す（#843）', () => {
  const { response, written } = sendWhile({ input: 'hello\r', reserveAt: 'before' });
  assert.equal(response.status, 409);
  assert.equal(response.body.error, 'agent-launch-in-progress');
  assert.deepEqual(written, []);
});

test('本文を送ったあとに起動の準備が始まったら、分けて送る Enter を書かずに 409 を返す（#843）', () => {
  const { response, written } = sendWhile({ input: 'hello\r', reserveAt: 'before-enter' });
  assert.equal(response.status, 409);
  assert.deepEqual(written, ['hello']);
});

test('長い移動先への再起動は、移動と起動を 1 行で送り、切れずに 1 回だけ起動する（#843）', { skip, timeout: 20000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 0 });
  await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
  const directory = path.join(path.dirname(zsh.command.split(' ')[0]), ...Array(4).fill('d'.repeat(180)));
  fs.mkdirSync(directory, { recursive: true });
  zsh.shell.write('sleep 3\r');
  await sleep(200);
  assert.equal(await loadRestart(zsh, { changeDirectory: `cd -- '${directory}'` })(), true);
  await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
  await sleep(500);
  assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
});

test('移動に失敗したら AI を起動しない（#843）', { skip, timeout: 20000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 0 });
  await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
  assert.equal(await loadRestart(zsh, { changeDirectory: "cd -- '/nonexistent-vk-843'" })(), 'move-failed');
  await waitFor(() => zsh.output().includes('nonexistent-vk-843'), 5000, 'cd error');
  await sleep(1000);
  assert.deepEqual(zsh.calls(), []);
});

test('時間切れの直後に同じペインで再起動しても、前の準備コマンドが読まれるまで次を書かず、1 回だけ起動する（#843）', { skip, timeout: 30000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 3, storeOptions: { readyTimeoutMs: 2500 } });
  const written = [];
  const write = zsh.shell.write.bind(zsh.shell);
  zsh.shell.write = (data) => { written.push(data); write(data); };
  let notReady = 0;
  launch(zsh, { onShellNotReady: () => { notReady += 1; } });
  await waitFor(() => notReady === 1, 5000, 'timeout');
  assert.equal(written.length, 1);
  assert.equal(await loadRestart(zsh)(), true);
  await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
  await sleep(500);
  assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
});

test('前の準備コマンドが読まれないままなら、次の準備コマンドを書かない（#843）', async () => {
  const written = [];
  const store = createAgentLifecycleStore({ listProcesses: () => Promise.reject(new Error('ps failed')), readyTimeoutMs: 20 });
  const first = await store.prepare('1', 1, store.initialize('1', 1), 10, 'agent', '/bin/bash');
  written.push(first.setupCommand);
  first.markSetupWritten();
  // 取り消し直後（合図はまだ）の次の起動。
  const second = await store.prepare('1', 2, store.initialize('1', 2), 10, 'agent', '/bin/bash');
  assert.deepEqual(second, { status: 'not-ready', reason: 'unread' });
  // 読まれた合図が届けば、画面に出さずに受け取り、次を書ける。
  const marker = first.setupCommand.match(/VKAgentLifecycleReady=([a-f0-9]+):ok/)[1];
  assert.equal(store.filterOutput('1', `\x1b]1337;VKAgentLifecycleReady=${marker}:ok\x07`), '');
  assert.equal((await store.prepare('1', 3, store.initialize('1', 3), 10, 'agent', '/bin/bash')).status, 'ready');
  await store.close();
});

test('残り時間が足りない再起動は、何も止めずに返す（#843）', async () => {
  const pane = createFakePane();
  let stopped = 0;
  const restart = loadRestart(pane, {
    overrides: { stopAgentChildren: async () => { stopped += 1; return true; } },
    restartOptions: { deadline: createDeadline(5000) },
  });
  assert.equal(await restart(), 'out-of-time');
  assert.equal(stopped, 0);
  assert.deepEqual(pane.written, []);
});

test('期限までに準備を確かめられなければ結果を返し、後から合図が届いても起動コマンドを書かない（#843）', { timeout: 5000 }, async () => {
  const pane = createFakePane();
  const restart = loadRestart(pane, {
    overrides: { RESTART_AGENT_MIN_BEFORE_STOP_MS: 0 },
    restartOptions: { deadline: createDeadline(50) },
  });
  assert.equal(await restart(), 'shell-not-ready');
  pane.resolveReady(SHELL_READY.OK);
  await sleep(20);
  assert.deepEqual(pane.written, ['setup-hook\r']);
});

test('POST /api/restart-agent は要求の開始からの期限を 30 秒より短くし、再起動の各段階へ渡す（#843）', () => {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  assert.ok(Number(source.match(/const RESTART_AGENT_DEADLINE_MS = (\d+);/)[1]) < 30000);
  assert.match(source, /const deadline = createDeadline\(RESTART_AGENT_DEADLINE_MS\);[\s\S]{0,600}?readJsonBody/);
  assert.match(source, /changeDirectoryCommand, \{ deadline \}\);/);
  assert.match(source, /Math\.min\(RESUME_EARLY_EXIT_WINDOW_MS, deadline\.remaining\(\)\)/);
});

test('再起動は、準備の前に初期指示の監視を止め、起動コマンドを書いた後に実際のエンジンで作り直す（#843）', async () => {
  const pane = createFakePane();
  const events = [];
  const restart = loadRestart(pane, { overrides: { paneLaunchGates: new Map([['1', {
    suspend: () => events.push('suspend'),
    launchWritten: (engine, isCurrent) => events.push(`written:${engine}:${isCurrent()}`),
    abort: () => events.push('abort'),
  }]]) } });
  const running = restart();
  await turn();
  assert.deepEqual(events, ['suspend']);
  pane.resolveReady(SHELL_READY.OK);
  await running;
  await turn();
  assert.deepEqual(events, ['suspend', 'written:claude:true']);
});

for (const [readiness, attached] of [[SHELL_READY.OK, 1], [SHELL_READY.TIMEOUT, 0]]) {
  test(`再起動の信頼確認の監視は、起動コマンドを書いた後にだけ取り付ける: ${readiness}（#843）`, async () => {
    const pane = createFakePane();
    let disposed = 0;
    const writtenAtAttach = [];
    const responders = new Map([['1', { dispose: () => { disposed += 1; } }]]);
    const restart = loadRestart(pane, { overrides: {
      restartTrustResponders: responders,
      attachTrustAutoResponder: () => { writtenAtAttach.push([...pane.written]); return { dispose() {} }; },
    } });
    const running = restart();
    await turn();
    // 準備中は、前回の監視も含めて残っていない。
    assert.equal(disposed, 1);
    assert.equal(responders.size, 0);
    assert.equal(writtenAtAttach.length, 0);
    pane.resolveReady(readiness);
    await running;
    assert.equal(writtenAtAttach.length, attached);
    assert.equal(responders.size, attached);
    if (attached) assert.deepEqual(writtenAtAttach[0], ['setup-hook\r', 'agent\r']);
  });
}

// ─── 起動回の状態 × 出来事の表 ───
const { createMatrixRun, settle } = require('./helpers/launchRunMatrix');

// 状態まで進める手順。
const STATES = {
  予約前: async () => {},
  旧AIの停止中: async (run) => { await run.start(); },
  準備コマンド未読: async (run) => { await run.start(); await run.stop(); },
  準備完了: async (run) => { await run.start(); await run.stop(); await run.ready(); },
  移動中: async (run) => { await run.start(); await run.stop(); await run.ready(); await run.activate(); },
  起動コマンド書き込み後: async (run) => { await run.start(); await run.stop(); await run.ready(); await run.activate(); await run.move(); },
  起動確認後: async (run) => { await run.start(); await run.stop(); await run.ready(); await run.activate(); await run.move(); await run.confirm(); },
  中止: async (run) => { await run.start(); await run.stop(); run.runs.noteInput(run.shell, 'a'); await settle(); },
};
const EVENTS = {
  キー入力: async (run) => { run.runs.noteInput(run.shell, 'a'); },
  'Ctrl+C': async (run) => { run.runs.noteInput(run.shell, '\x03'); run.store.noteInput('1', '\x03'); },
  送信: async () => {},
  合図の前半: async (run) => { assert.equal(run.sendFirstHalf(), ''); },
  合図の後半: async (run) => { run.sendSecondHalf(); },
  時間切れ: async (run) => { run.clock.advance(15000); await sleep(60); },
  取り消し: async (run) => { run.closePane(); },
  世代交代: async (run) => { run.runs.begin(run.shell); run.store.initialize('1', 3); },
  期限切れ: async (run) => { run.clock.advance(25000); },
  移動失敗: async (run) => { const signal = run.moveSignal('fail'); if (signal) run.emit(signal); },
};
const OK = { result: true, launched: true, watch: 'written', notices: 0 };
const BY_INPUT = { result: 'input-cancelled', launched: false, watch: 'abort', notices: 1 };
const STALE = { result: false, launched: false, watch: 'abort', notices: 0 };
const SUPERSEDED = { result: false, launched: false, watch: 'none', notices: 0 };
const NOT_READY = { result: 'shell-not-ready', launched: false, watch: 'abort', notices: 0 };
const EXPIRED = { result: 'expired-after-stop', launched: false, watch: 'abort', notices: 0 };
const OUT_OF_TIME = { result: 'out-of-time', launched: false, watch: 'none', notices: 0 };
const MOVE_FAILED = { result: 'move-failed', launched: true, watch: 'abort', notices: 0 };
const UNCONFIRMED = { result: 'move-unconfirmed', launched: true, watch: 'abort', notices: 0 };
// 起動コマンドの行を書いたあとの取り消し・世代交代は、書いた行は戻せず、監視を作らない。
const WRITTEN_STALE = { ...STALE, launched: true };
const WRITTEN_SUPERSEDED = { ...SUPERSEDED, launched: true };

// 列は EVENTS の順。「予約前」の出来事は、あとから始まる起動回へ持ち越さない。
const TABLE = {
  予約前: [OK, OK, OK, OK, OK, OK, STALE, OK, OUT_OF_TIME, OK],
  旧AIの停止中: [BY_INPUT, BY_INPUT, OK, OK, OK, OK, STALE, SUPERSEDED, EXPIRED, OK],
  準備コマンド未読: [BY_INPUT, BY_INPUT, OK, OK, OK, NOT_READY, STALE, SUPERSEDED, NOT_READY, OK],
  準備完了: [BY_INPUT, BY_INPUT, OK, OK, OK, OK, STALE, SUPERSEDED, NOT_READY, OK],
  移動中: [OK, OK, OK, OK, OK, UNCONFIRMED, WRITTEN_STALE, WRITTEN_SUPERSEDED, UNCONFIRMED, MOVE_FAILED],
  起動コマンド書き込み後: [OK, OK, OK, OK, OK, OK, { ...OK, watch: 'abort' }, { ...OK, watch: 'none' }, OK, OK],
  起動確認後: [OK, OK, OK, OK, OK, OK, OK, OK, OK, OK],
  中止: [BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT],
};
// 入力を起動用に押さえている（/api/send を 409 で断る）状態。
const RESERVED = ['旧AIの停止中', '準備コマンド未読', '準備完了', '移動中'];

for (const [state, reach] of Object.entries(STATES)) {
  Object.entries(EVENTS).forEach(([event, apply], column) => {
    test(`起動回の表: ${state} × ${event}（#843）`, { timeout: 5000 }, async () => {
      const run = createMatrixRun(loadRestart);
      await reach(run);
      if (event === '送信') assert.equal(run.runs.isReserved(run.shell), RESERVED.includes(state));
      await apply(run);
      await settle();
      if (state === '予約前') await run.start();
      assert.deepEqual(await run.finish(), TABLE[state][column]);
    });
  });
}

test('再起動で AI の起動を確認できないまま時間切れになったら、初期指示の監視を中止する（#843）', async () => {
  const pane = createFakePane();
  pane.store.waitForStart = async () => false;
  const events = [];
  const restart = loadRestart(pane, { overrides: { paneLaunchGates: new Map([['1', {
    suspend: () => events.push('suspend'), observe() {},
    launchWritten: () => events.push('written'), abort: () => events.push('abort'),
  }]]) } });
  const running = restart();
  await turn();
  pane.resolveReady(SHELL_READY.OK);
  assert.equal(await running, true);
  await settle();
  assert.deepEqual(events, ['suspend', 'abort']);
});

for (const [name, shellPath] of [['sh', '/bin/sh'], ['PowerShell', '/usr/bin/pwsh']]) {
  test(`合図に未対応のシェル（${name}）では、起動の予約中でも /api/send が通る（#843）`, () => {
    const { supportsPromptHook } = require('../utils/agentLifecycle');
    const { response, written } = sendWhile({ input: 'hello', reserveAt: 'before', reserve: supportsPromptHook(shellPath) });
    assert.equal(response.status, 200);
    assert.deepEqual(written, ['hello']);
  });
}
