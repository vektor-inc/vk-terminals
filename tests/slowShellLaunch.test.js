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
const { createAgentLifecycleStore, buildPromptHookCommand, SHELL_READY } = require('../utils/agentLifecycle');
const { TmuxHolder, stopHolder, supportsHolderCommands } = require('../utils/paneHolder');
const { loadRestart } = require('./helpers/loadRestart');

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

function createSlowZsh(t, { startupSeconds, storeOptions = {}, shellPath = '/bin/zsh', agentSeconds = 0, zshrc = '', argument = LONG_ARGUMENT }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-slow-zsh-')));
  for (const name of ['.zshrc', '.bashrc', '.bash_profile']) {
    fs.writeFileSync(path.join(root, name), `sleep ${startupSeconds}\nPS1='VK_PROMPT> '\n${zshrc}`);
  }
  const calls = path.join(root, 'calls');
  const agent = path.join(root, 'fake-ai');
  fs.writeFileSync(agent, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nsleep ${agentSeconds}\n`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: root, ZDOTDIR: root, TERM: 'xterm-256color', HISTFILE: path.join(root, 'history'), VK_TERMINALS_HOLDER_RUN_DIR: root };
  const holder = new TmuxHolder({ presence: 'absent', env, home: root });
  t.after(() => {
    try { holder.disconnect(); } catch (_error) {}
    try { stopHolder(holder.socket, 'tmux', env); } catch (_error) {}
  });
  const shell = holder.createPane({ shell: shellPath, cwd: root, env, termId: '1' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const store = createAgentLifecycleStore({ pollIntervalMs: 20, ...storeOptions });
  t.after(() => store.close());
  let output = '';
  shell.onData((data) => { output += store.filterOutput('1', data); });
  return {
    shell,
    store,
    command: `${agent} ${argument} --end`,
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
  [SHELL_READY.OK, true, ['\x05\x15', 'setup-hook\r', 'agent\r']],
  [SHELL_READY.FAILED, true, ['\x05\x15', 'setup-hook\r', 'cleanup-hook\r', 'agent\r']],
  [SHELL_READY.TIMEOUT, 'shell-not-ready', ['\x05\x15', 'setup-hook\r']],
  [SHELL_READY.CANCELLED, false, ['\x05\x15', 'setup-hook\r']],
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
      hasCompleted: () => false,
      prepare: async (id, generation, token, pid, command) => (status === 'ready'
        ? { status, command, setupCommand: 'setup-hook', cleanupCommand: 'cleanup-hook', ready }
        : { status, command }),
    },
  };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

for (const [name, input, expected] of [
  ['利用者のキー入力', 'l', { result: 'input-cancelled', written: ['\x05\x15', 'setup-hook\r'] }],
  ['端末が返す応答と通知', '\x1b[I\x1b[24;80R\x1b[?1;2c', { result: true, written: ['\x05\x15', 'setup-hook\r', 'agent\r'] }],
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

test('長い移動先への再起動は、移動の行と起動の行を分けて送り、切れずに 1 回だけ起動する（#843）', { skip, timeout: 20000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 0 });
  await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
  const directory = path.join(path.dirname(zsh.command.split(' ')[0]), ...Array(4).fill('d'.repeat(180)));
  fs.mkdirSync(directory, { recursive: true });
  zsh.shell.write('sleep 3\r');
  await sleep(200);
  assert.equal(await loadRestart(zsh, { cwd: directory })(), true);
  await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
  await sleep(500);
  assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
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
  assert.deepEqual(pane.written, ['\x05\x15', 'setup-hook\r']);
});

test('POST /api/restart-agent は要求の開始からの期限を 30 秒より短くし、再起動の各段階へ渡す（#843）', () => {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  assert.ok(Number(source.match(/const RESTART_AGENT_DEADLINE_MS = (\d+);/)[1]) < 30000);
  assert.match(source, /const deadline = createDeadline\(RESTART_AGENT_DEADLINE_MS\);[\s\S]{0,600}?readJsonBody/);
  assert.match(source, /deadline, probedShell: \{/);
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
    if (attached) assert.deepEqual(writtenAtAttach[0], ['\x05\x15', 'setup-hook\r', 'agent\r']);
  });
}

// ─── 起動回の状態 × 出来事の表 ───
const { createMatrixRun, settle } = require('./helpers/launchRunMatrix');

// 状態まで進める手順。
const STATES = {
  予約前: async () => {},
  旧AIの停止中: async (run) => { await run.start(); },
  準備コマンド未読: async (run) => { await run.start(); await run.stop(); },
  移動中: async (run) => { await run.start(); await run.stop(); await run.ready(); },
  移動後の起動直前: async (run) => { await run.start(); await run.stop(); await run.ready(); await run.move(); },
  起動コマンド書き込み後: async (run) => { await run.start(); await run.stop(); await run.ready(); await run.move(); await run.activate(); },
  起動確認後: async (run) => { await run.start(); await run.stop(); await run.ready(); await run.move(); await run.activate(); await run.confirm(); },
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
// 移動の失敗・時間切れでは、起動コマンドを書かない。
const MOVE_FAILED = { result: 'move-failed', launched: false, watch: 'abort', notices: 0 };
const UNCONFIRMED = { result: 'move-unconfirmed', launched: false, watch: 'abort', notices: 0 };

// 列は EVENTS の順。「予約前」の出来事は、あとから始まる起動回へ持ち越さない。
const TABLE = {
  予約前: [OK, OK, OK, OK, OK, OK, STALE, OK, OUT_OF_TIME, OK],
  旧AIの停止中: [BY_INPUT, BY_INPUT, OK, OK, OK, OK, STALE, SUPERSEDED, EXPIRED, OK],
  準備コマンド未読: [BY_INPUT, BY_INPUT, OK, OK, OK, NOT_READY, STALE, SUPERSEDED, NOT_READY, OK],
  移動中: [BY_INPUT, BY_INPUT, OK, OK, OK, UNCONFIRMED, STALE, SUPERSEDED, UNCONFIRMED, MOVE_FAILED],
  移動後の起動直前: [BY_INPUT, BY_INPUT, OK, OK, OK, OK, STALE, SUPERSEDED, NOT_READY, OK],
  起動コマンド書き込み後: [OK, OK, OK, OK, OK, OK, { ...OK, watch: 'abort' }, { ...OK, watch: 'none' }, OK, OK],
  起動確認後: [OK, OK, OK, OK, OK, OK, OK, OK, OK, OK],
  中止: [BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT, BY_INPUT],
};
// 入力を起動用に押さえている（/api/send を 409 で断る）状態。
const RESERVED = ['旧AIの停止中', '準備コマンド未読', '移動中', '移動後の起動直前'];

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

// 移動の行と起動の行を、実物のシェルで確かめる。移動の直後のプロンプトで終了と扱わないことも見る。
for (const shellPath of ['/bin/zsh', '/bin/bash']) {
  const name = path.basename(shellPath);
  test(`${name}: 移動に成功してから起動し、AI の終了は AI が終わった後に検知する（#843）`, { skip, timeout: 30000 }, async (t) => {
    const zsh = createSlowZsh(t, { startupSeconds: 0, shellPath, agentSeconds: 3, storeOptions: { pollIntervalMs: 20 } });
    await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
    const directory = path.join(path.dirname(zsh.command.split(' ')[0]), 'work dir');
    fs.mkdirSync(directory);
    assert.equal(await loadRestart(zsh, { shellPath, cwd: directory })(), true);
    await waitFor(() => zsh.store.get('1', 2) === 'running', 5000, 'running');
    await waitFor(() => zsh.store.get('1', 2) === 'exited', 10000, 'exited');
    assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
    assert.doesNotMatch(zsh.output(), /\x1b\]1337;VKAgentLifecycle/);
  });

  test(`${name}: 移動に失敗したら AI を起動しない（#843）`, { skip, timeout: 20000 }, async (t) => {
    const zsh = createSlowZsh(t, { startupSeconds: 0, shellPath });
    await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
    assert.equal(await loadRestart(zsh, { shellPath, cwd: '/nonexistent-vk-843' })(), 'move-failed');
    await sleep(1000);
    assert.deepEqual(zsh.calls(), []);
  });
}

test('zsh: 移動先のプロンプトの処理が約 6 秒かかっても起動する（#843）', { skip, timeout: 40000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 0, zshrc: 'precmd_functions+=(vk_slow); vk_slow() { [[ $PWD == */slow ]] && sleep 6 }\n' });
  await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
  const directory = path.join(path.dirname(zsh.command.split(' ')[0]), 'slow');
  fs.mkdirSync(directory);
  assert.equal(await loadRestart(zsh, { cwd: directory })(), true);
  await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
  await sleep(500);
  assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
});

// ここからは、行の編集が始まる前に準備完了と扱わないこと。端末は行の編集が始まるまで、1 行を約 1,024 バイトまでしか受け取れない。
const OVER_ONE_LINE = 'y'.repeat(1300);
const SLOW_PROMPT = "setopt promptsubst\nPS1='$(sleep 3)VK_PROMPT> '\n";

test('zsh の PS1 の展開が遅くても、1,300 バイトを超える起動コマンドが 1 回だけ最後まで実行される（#843）', { skip, timeout: 30000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 0, zshrc: SLOW_PROMPT, argument: OVER_ONE_LINE });
  launch(zsh);
  await waitFor(() => zsh.calls().length > 0, 20000, 'agent call');
  await sleep(500);
  assert.deepEqual(zsh.calls(), [`${OVER_ONE_LINE} --end`]);
});

test('zsh の PS1 の展開が遅くても、移動をともなう再起動の長い起動コマンドが 1 回だけ最後まで実行される（#843）', { skip, timeout: 45000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 0, zshrc: SLOW_PROMPT, argument: OVER_ONE_LINE });
  await waitFor(() => zsh.output().includes('VK_PROMPT>'), 10000, 'prompt');
  assert.equal(await loadRestart(zsh, { cwd: os.tmpdir() })(), true);
  await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
  await sleep(500);
  assert.deepEqual(zsh.calls(), [`${OVER_ONE_LINE} --end`]);
});

test('zsh の chpwd が 6 秒かかっても、移動して起動する（#843）', { skip, timeout: 30000 }, async (t) => {
  const zsh = createSlowZsh(t, { startupSeconds: 0, zshrc: 'chpwd() { sleep 6 }\n' });
  await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
  assert.equal(await loadRestart(zsh, { cwd: os.tmpdir() })(), true);
  await waitFor(() => zsh.calls().length > 0, 5000, 'agent call');
  assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
});

// 利用者の設定がある zsh で起動し、AI の終了後に、利用者の hook が残り、準備の関数・変数・fd の監視が残らないことを確かめる。
for (const [name, zshrc] of [
  ['利用者の zle-line-init がある', "user_init() { USER_HOOK=kept }\nzle -N zle-line-init user_init\n"],
  // add-zle-hook-widget は、前の hook が失敗を返すと後の hook を呼ばない。
  ['利用者の line-init の hook が失敗を返す', "autoload -Uz add-zle-hook-widget\nuser_init() { USER_HOOK=kept; return 1 }\nadd-zle-hook-widget line-init user_init\n"],
  ['行の編集が無効', 'unsetopt zle\nUSER_HOOK=kept\n'],
  ['ignorebraces が有効', 'setopt ignorebraces\nUSER_HOOK=kept\n'],
]) {
  test(`zsh: ${name}場合も起動し、準備の hook は残らない（#843）`, { skip, timeout: 20000 }, async (t) => {
    const zsh = createSlowZsh(t, { startupSeconds: 0, zshrc, argument: 'short' });
    await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
    launch(zsh);
    await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
    await sleep(500);
    // 利用者の hook が今も呼ばれることを見るため、いったん値を空にして、次の行の編集で入り直すかを確かめる。
    if (zshrc.includes('user_init')) zsh.shell.write('USER_HOOK=\r');
    zsh.shell.write('print "LEFT=${(kM)functions:#vk_*}${(kM)parameters:#vk_*}$(zle -F -L) HOOK=$USER_HOOK="\r');
    await waitFor(() => /LEFT=[^$\r\n]* HOOK=\w*=/.test(zsh.output()), 5000, 'leftover report');
    assert.match(zsh.output(), /LEFT= HOOK=kept=/);
    assert.deepEqual(zsh.calls(), ['short --end']);
  });
}

test('zsh の準備コマンドの行は、行の編集が始まる前に受け取れる 1,024 バイト以内（#843）', () => {
  const command = buildPromptHookCommand('f'.repeat(48), '/bin/zsh');
  assert.ok(Buffer.byteLength(`${command}\r`) <= 1024, `${Buffer.byteLength(command)} bytes`);
});

// ─── 起動時の設定が別のシェルへ exec する環境 ───
let nodePty = null;
try { nodePty = require('node-pty'); } catch (_error) {}
const skipExec = process.platform === 'win32' || !nodePty ||
  spawnSync('/bin/zsh', ['--version']).status !== 0 || spawnSync('/bin/bash', ['--version']).status !== 0;

// 製品と同じ起動（ログインシェルではない）の PTY を作り、設定ファイルから target へ exec する。
// exec の前を 1 秒遅らせ、長い準備コマンドが切れて入力行に残る状態を作る。
function createSwitchingShell(t, { shellPath, target }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-exec-shell-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const rc = (shell) => (shell.endsWith('zsh') ? '.zshrc' : '.bashrc');
  fs.writeFileSync(path.join(root, rc(shellPath)), `sleep 1\nexec ${target}\n`);
  fs.writeFileSync(path.join(root, rc(target)), "PS1='VK_PROMPT> '\n");
  const calls = path.join(root, 'calls');
  const agent = path.join(root, 'fake-ai');
  fs.writeFileSync(agent, `#!/bin/sh\nprintf '%s %s\\n' "$PWD" "$*" >> '${calls}'\n`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: root, ZDOTDIR: root, TERM: 'xterm-256color', HISTFILE: path.join(root, 'history'), SHELL: shellPath };
  const pty = nodePty.spawn(shellPath, [], { name: 'xterm-256color', cols: 100, rows: 30, cwd: root, env });
  t.after(() => { try { pty.kill(); } catch (_error) {} });
  const store = createAgentLifecycleStore({ pollIntervalMs: 20 });
  t.after(() => store.close());
  let output = '';
  pty.onData((data) => { output += store.filterOutput('1', data); });
  const shell = { pid: pty.pid, write: (data) => { pty.write(data); store.noteInput('1', data); }, onData: (listener) => pty.onData(listener) };
  return {
    root,
    shell,
    store,
    command: `${agent} ok --end`,
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []),
    output: () => output,
  };
}

for (const [shellPath, target] of [['/bin/bash', '/bin/zsh'], ['/bin/zsh', '/bin/bash']]) {
  test(`${shellPath} から ${target} へ exec する環境は、初回起動も続く 2 回の再起動も 1 回ずつ実行される（#843）`, { skip: skipExec, timeout: 40000 }, async (t) => {
    const pane = createSwitchingShell(t, { shellPath, target });
    let notReady = 0;
    const token = pane.store.initialize('1', 1);
    scheduleLaunchCommand({
      ptys: new Map([['1', pane.shell]]), id: '1', ptyProcess: pane.shell, command: pane.command, delayMs: 200, discard: () => {},
      prepareCommand: (command) => pane.store.prepare('1', 1, token, pane.shell.pid, command, shellPath, { write: pane.shell.write }),
      activateCommand: () => pane.store.activate('1', 1, token),
      isLaunchCurrent: () => pane.store.isCurrent('1', 1, token),
      onShellNotReady: () => { notReady += 1; },
    });
    await waitFor(() => pane.calls().length === 1, 12000, 'first agent call');
    assert.equal(notReady, 0);
    const cwd = path.join(pane.root, "it's");
    fs.mkdirSync(cwd);
    assert.equal(await loadRestart(pane, { shellPath })(), true);
    await waitFor(() => pane.calls().length === 2, 5000, 'second agent call');
    assert.equal(await loadRestart(pane, { shellPath, cwd })(), true);
    await waitFor(() => pane.calls().length === 3, 5000, 'third agent call');
    await sleep(500);
    assert.deepEqual(pane.calls(), [`${pane.root} ok --end`, `${pane.root} ok --end`, `${cwd} ok --end`]);
  });
}

// 手で進める時計と、動いているプログラムの名前を差し替えた準備待ち。
// checkShell の準備では、プロセス一覧のシェルの行と PID 1 つの照会の両方が found を返す。それ以外の準備の一覧は取れない。
function createSwitchStore({ found, shellPath = '/bin/bash' }) {
  let now = 0;
  let timers = [];
  let listed = false;
  const written = [];
  const reads = [];
  const observe = async (kind) => {
    reads.push(kind);
    const value = await (typeof found === 'function' ? found(reads.length) : found);
    return typeof value === 'string' ? { name: value, foreground: true } : value;
  };
  const store = createAgentLifecycleStore({
    listProcesses: async () => {
      if (!listed) throw new Error('ps failed');
      const value = await observe('list');
      const ucomm = value ? { ucomm: value.name } : {};
      const tpgid = value?.foreground === false ? 20 : 10;
      return new Map([[10, { pid: 10, ppid: 1, pgid: 10, tpgid, stat: 'Ss', lstart: 'Fri Dec 18 09:00:00 2026', ...ucomm }]]);
    },
    readShellProcess: () => observe('pid'),
    setCutoffTimer: (callback, delay) => { const timer = { callback, at: now + delay }; timers.push(timer); return timer; },
    clearCutoffTimer: (timer) => { timers = timers.filter((item) => item !== timer); },
    setTimer: (callback, delay) => { const timer = { callback, at: now + delay }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timers = timers.filter((item) => item !== timer); },
    now: () => now,
  });
  const write = (data) => { written.push(data); store.noteInput('1', data); };
  const token = store.initialize('1', 1);
  const prepare = (options) => {
    listed = Boolean(options.checkShell);
    return store.prepare('1', 1, token, 10, 'agent', shellPath, options);
  };
  const advance = async (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      now += 100;
      const due = timers.filter((item) => item.at <= now);
      timers = timers.filter((item) => item.at > now);
      due.forEach((item) => item.callback());
      await turn();
    }
  };
  // タイマーを動かさずに時計だけを進める。
  const jump = (ms) => { now += ms; };
  return { store, prepare, write, written, reads, advance, jump };
}

// 準備コマンドを書いたところまで進めた準備待ち。
async function prepareSwitchCheck({ checkShell = false, ...options }) {
  const wait = createSwitchStore(options);
  const prepared = await wait.prepare({ write: wait.write, checkShell });
  prepared.markSetupWritten?.();
  let readiness = null;
  prepared.ready?.then((value) => { readiness = value; });
  return { ...wait, prepared, readiness: () => readiness };
}

// 値か、未解決のままかを確かめる。
function track(promise) {
  const state = { value: null };
  promise.then((value) => { state.value = value; });
  return state;
}

test('合図がすぐ届けば、動いているプログラムを調べない（#843）', async () => {
  const wait = await prepareSwitchCheck({ found: 'zsh' });
  await wait.advance(1000);
  const marker = wait.prepared.setupCommand.match(/VKAgentLifecycleReady=([a-f0-9]+):ok/)[1];
  wait.store.filterOutput('1', `\x1b]1337;VKAgentLifecycleReady=${marker}:ok\x07`);
  await wait.advance(20000);
  assert.deepEqual(wait.reads, []);
  assert.deepEqual(wait.written, []);
  await wait.store.close();
});

for (const [label, options] of [
  ['同じシェル（bash）', { found: 'bash' }],
  ['パスが違う同じシェル（zsh）', { found: 'zsh', shellPath: '/opt/homebrew/bin/zsh' }],
  ['シェルでないプログラム', { found: 'tmux' }],
  ['1 回だけ別のシェルの名前', { found: (count) => (count === 1 ? 'sh' : 'bash') }],
  ['プログラムを調べられない', { found: () => { throw new Error('ps failed'); } }],
  ['別のシェルが別のプログラムを前景で動かしている', { found: { name: 'zsh', foreground: false } }],
]) {
  test(`準備待ちが長くても、何も書かずに時間切れにする: ${label}（#843）`, async () => {
    const wait = await prepareSwitchCheck(options);
    await wait.advance(16000);
    assert.deepEqual(wait.written, []);
    assert.equal(wait.readiness(), SHELL_READY.TIMEOUT);
    await wait.store.close();
  });
}

for (const actual of ['zsh', 'fish', 'tcsh', 'pwsh']) {
  test(`別のシェル（${actual}）に替わったら、行を消すだけで待たずに起動へ進み、次の起動を未読で止めない（#843）`, async () => {
    const wait = await prepareSwitchCheck({ found: (count) => (count <= 2 ? actual : null) });
    await wait.advance(3000);
    assert.deepEqual(wait.written, ['\x15']);
    assert.equal(wait.readiness(), SHELL_READY.FAILED);
    assert.equal(wait.prepared.shellName, actual);
    assert.equal(wait.prepared.cleanupCommand, null);
    // 未読の記録が残っていれば、次の prepare はここで解決しない。
    let next = null;
    wait.prepare({}).then((value) => { next = value; });
    await wait.advance(100);
    assert.equal(next?.status, 'ready');
    await wait.store.close();
  });
}

for (const [label, stop] of [
  ['準備コマンドより後に入力があった', (wait) => wait.store.noteInput('1', 'l')],
  ['呼び出し側が待つのをやめた', (wait) => wait.prepared.stopWaiting()],
  ['ペインが閉じた', (wait) => wait.store.delete('1')],
]) {
  test(`別のシェルに替わっても、${label}ら何も書かない（#843）`, async () => {
    const wait = await prepareSwitchCheck({ found: 'zsh' });
    stop(wait);
    await wait.advance(16000);
    assert.deepEqual(wait.written, []);
    await wait.store.close();
  });
}

for (const [label, options, status] of [
  ['別のシェル', { found: 'zsh' }, 'passthrough'],
  ['合図に対応しないシェル', { found: 'dash' }, 'passthrough'],
  ['$SHELL が未対応で別のシェル', { found: 'fish', shellPath: '/bin/tcsh' }, 'passthrough'],
  ['同じシェル', { found: 'bash' }, 'ready'],
  ['調べられない', { found: null }, 'ready'],
]) {
  test(`先に実際のシェルを調べる起動は、1 回調べて準備するかを決める: ${label}（#843）`, async () => {
    const wait = await prepareSwitchCheck({ ...options, checkShell: true });
    assert.equal(wait.reads.length, 1);
    assert.equal(wait.prepared.status, status);
    assert.equal(wait.prepared.shellName, options.found);
    await wait.store.close();
  });
}

test('前の準備コマンドが未読でも、別のシェルが動いていれば待たずにそのまま送る（#843）', async () => {
  let actual = 'bash';
  const wait = await prepareSwitchCheck({ found: () => actual });
  actual = 'zsh';
  assert.equal((await wait.prepare({ checkShell: true })).status, 'passthrough');
  await wait.store.close();
});

for (const [shellName, cwd, move] of [
  ['fish', "/it's", "cd -- '/it\\'s'"],
  ['bash', "/it's", "cd -- '/it'\\''s'"],
  ['tcsh', '/work', null],
  ['tmux', '/work', null],
  [null, '/work/a_b-1.2', "cd -- '/work/a_b-1.2'"],
  [null, '/work dir', null],
  [null, "/it's", null],
]) {
  for (const status of ['passthrough', 'ready']) {
    test(`再起動の移動の行は、実際のシェル ${shellName}（${status}）に合わせて作る: ${cwd}（#843）`, async () => {
      const written = [];
      const fake = {
        shell: { pid: 10, write: (data) => written.push(data) },
        command: 'agent',
        store: {
          cancelPending() {}, initialize: () => 'token', isCurrent: () => true, activate: async () => true,
          waitForStart: async () => true, hasCompleted: () => false,
          prepare: async (id, generation, token, pid, command) => (status === 'passthrough'
            ? { status, command, shellName }
            : {
              status, command, shellName, setupCommand: 'setup-hook', ready: Promise.resolve(SHELL_READY.FAILED),
              prepareMove: (line) => ({ line, result: Promise.resolve('ok'), promptReady: Promise.resolve('ok'), markWritten() {} }),
            }),
        },
      };
      assert.equal(await loadRestart(fake, { cwd })(), move === null ? 'move-failed' : true);
      const setup = status === 'ready' ? ['\x05\x15', 'setup-hook\r'] : [];
      assert.deepEqual(written, move === null ? setup : [...setup, `${move}\r`, 'agent\r']);
    });
  }
}

test('切り替え先が前景に来てから、行を消して起動へ進む（#843）', async () => {
  const wait = await prepareSwitchCheck({ found: (count) => ({ name: 'zsh', foreground: count > 6 }) });
  await wait.advance(4900);
  assert.deepEqual(wait.written, []);
  assert.equal(wait.readiness(), null);
  await wait.advance(1000);
  assert.deepEqual(wait.written, ['\x15']);
  assert.equal(wait.readiness(), SHELL_READY.FAILED);
  await wait.store.close();
});

for (const [label, foregroundAfter, status] of [
  ['前景に来てから送る', 3, 'passthrough'],
  ['上限まで前景に来なければ準備ができない失敗にする', Infinity, 'not-ready'],
]) {
  test(`先に調べた切り替え先が前景にない場合は、${label}（#843）`, async () => {
    // 照会に失敗した回があっても、切り替え先と分かった状態を保つ。
    const wait = createSwitchStore({ found: (count) => (count === 2 ? null : { name: 'zsh', foreground: count > foregroundAfter }) });
    const result = track(wait.prepare({ write: wait.write, checkShell: true }));
    await turn();
    assert.equal(result.value, null);
    await wait.advance(16000);
    assert.equal(result.value?.status, status);
    assert.deepEqual(wait.written, []);
    await wait.store.close();
  });
}

for (const [label, late] of [
  ['期限を過ぎて戻った前景は使わない', (wait, answer) => { wait.jump(1000); answer(); }],
  ['戻らない照会は残り時間で打ち切る', () => {}],
]) {
  test(`前景を待つ照会は、${label}（#843）`, async () => {
    let answer;
    const wait = createSwitchStore({ found: (count) => (count === 1 ? { name: 'zsh', foreground: false }
      : new Promise((resolve) => { answer = () => resolve({ name: 'zsh', foreground: true }); })) });
    const result = track(wait.prepare({ write: wait.write, checkShell: true }));
    await turn();
    await wait.advance(14500);
    assert.equal(result.value, null);
    late(wait, answer);
    await wait.advance(600);
    assert.equal(result.value?.status, 'not-ready');
    assert.deepEqual(wait.written, []);
    await wait.store.close();
  });
}

for (const shellPath of ['/bin/zsh', '/bin/bash']) {
  test(`切り替えの無い再起動・起動し直しは、プロセス一覧 1 回で準備する: ${shellPath}（#843）`, async () => {
    const wait = createSwitchStore({ found: path.basename(shellPath), shellPath });
    const prepared = await wait.prepare({ write: wait.write, checkShell: true });
    assert.equal(prepared.status, 'ready');
    assert.equal(prepared.shellName, path.basename(shellPath));
    assert.deepEqual(wait.reads, ['list']);
    // 同じ一覧が起動前の一覧になる。
    assert.deepEqual([...wait.store.getEntry('1', 1).baselinePgids], [10]);
    await wait.store.close();
  });
}

test('未読の行を待った後は、プロセス一覧を取り直す（#843）', async () => {
  const wait = await prepareSwitchCheck({ found: 'bash' });
  const marker = wait.prepared.setupCommand.match(/VKAgentLifecycleReady=([a-f0-9]+):ok/)[1];
  const next = track(wait.prepare({ write: wait.write, checkShell: true }));
  await turn();
  assert.deepEqual(wait.reads, ['list']);
  wait.store.filterOutput('1', `\x1b]1337;VKAgentLifecycleReady=${marker}:ok\x07`);
  await turn();
  assert.equal(next.value?.status, 'ready');
  assert.deepEqual(wait.reads, ['list', 'list']);
  await wait.store.close();
});

test('合図待ちが取り消されたあとに切り替えが分かっても、前の準備コマンドを未読として待たない（#843）', async () => {
  let actual = 'bash';
  const wait = await prepareSwitchCheck({ found: () => actual });
  wait.prepared.stopWaiting();
  actual = 'zsh';
  assert.equal((await wait.prepare({ checkShell: true })).status, 'passthrough');
  const next = track(wait.prepare({}));
  await wait.advance(100);
  assert.equal(next.value?.status, 'ready');
  await wait.store.close();
});

test('切り替えが分かっても、未読の移動の行の記録は残す（#843）', async () => {
  let actual = 'bash';
  const wait = await prepareSwitchCheck({ found: () => actual });
  const marker = wait.prepared.setupCommand.match(/VKAgentLifecycleReady=([a-f0-9]+):ok/)[1];
  wait.store.filterOutput('1', `\x1b]1337;VKAgentLifecycleReady=${marker}:ok\x07`);
  wait.prepared.prepareMove("cd -- '/work'", { hooked: true }).markWritten();
  actual = 'zsh';
  assert.equal((await wait.prepare({ checkShell: true })).status, 'passthrough');
  const next = track(wait.prepare({}));
  await wait.advance(100);
  assert.equal(next.value, null);
  await wait.store.close();
});

test('実際のシェルの照会が期限の後に戻ったら、確認の行を書かない（#843）', async () => {
  let answer = 'bash';
  const wait = await prepareSwitchCheck({ found: () => answer });
  wait.prepared.stopWaiting();
  // 未読の準備コマンドのあとに Ctrl+C が通ると、次の prepare は確認の行を書く。
  wait.store.noteInput('1', '\x03');
  let resolveQuery;
  answer = new Promise((resolve) => { resolveQuery = resolve; });
  let expired = false;
  const result = track(wait.prepare({ write: wait.write, checkShell: true, canWrite: () => !expired }));
  expired = true;
  resolveQuery('bash');
  await turn();
  assert.equal(result.value?.status, 'cancelled');
  assert.deepEqual(wait.written, []);
  await wait.store.close();
});

// 準備の結果を差し替えた再起動。during は準備の最中（AI の停止後）に行う操作。
function createPreparedRestart(result, { cwd, shellPath, probedName, during = () => {} } = {}) {
  const written = [];
  let restart;
  const fake = {
    shell: { pid: 10, write: (data) => written.push(data) },
    command: 'agent',
    store: {
      cancelPending() {}, initialize: () => 'token', isCurrent: () => true, activate: async () => true,
      waitForStart: async () => true, hasCompleted: () => false,
      prepare: async (id, generation, token, pid, command, path, options) => {
        during(restart.context.paneLaunchRuns, fake.shell);
        return {
          command, setupCommand: 'setup-hook', ready: Promise.resolve(result.readiness),
          prepareMove: (line) => ({ line, result: Promise.resolve('ok'), promptReady: Promise.resolve('ok'), markWritten() {} }),
          ...result,
          canWrite: options.canWrite,
        };
      },
    },
  };
  const restartOptions = probedName ? { probedShell: { ptyProcess: fake.shell, generation: 1, name: probedName } } : undefined;
  restart = loadRestart(fake, { cwd, shellPath, restartOptions });
  return { restart, written };
}

for (const [label, readiness, probedName, expected, writes] of [
  ['準備の合図が OK', SHELL_READY.OK, 'zsh', true, ['\x05\x15', 'setup-hook\r', "cd -- '/work dir'\r", 'agent\r']],
  ['準備の合図が OK でない', SHELL_READY.FAILED, 'zsh', 'move-failed', ['\x05\x15', 'setup-hook\r']],
  ['停止前の名前が準備の対象と違う', SHELL_READY.OK, 'fish', 'move-failed', ['\x05\x15', 'setup-hook\r']],
  ['停止前の名前も分からない', SHELL_READY.OK, null, 'move-failed', ['\x05\x15', 'setup-hook\r']],
]) {
  test(`停止後にシェル名を調べられない再起動: ${label}（#843）`, async () => {
    const { restart, written } = createPreparedRestart({ status: 'ready', readiness }, { cwd: '/work dir', probedName });
    assert.equal(await restart(), expected);
    assert.deepEqual(written, writes);
  });
}

for (const [shellPath, expected, writes] of [
  ['/bin/zsh', 'input-cancelled', []],
  ['/bin/tcsh', true, ["cd -- '/work'\r", 'agent\r']],
]) {
  test(`そのまま送る再起動で停止後に入力があった場合: $SHELL が ${shellPath}（#843）`, async () => {
    const { restart, written } = createPreparedRestart({ status: 'passthrough', shellName: 'bash' }, {
      cwd: '/work', shellPath, during: (runs, shell) => runs.noteInput(shell, 'l'),
    });
    assert.equal(await restart(), expected);
    assert.deepEqual(written, writes);
  });
}

test('起動回が入力を受けていれば、そのまま送る起動コマンドも書かない（#843）', async () => {
  const pane = createFakePane({ status: 'passthrough' });
  const events = [];
  const timers = [];
  scheduleLaunchCommand({
    ptys: new Map([['1', pane.shell]]), id: '1', ptyProcess: pane.shell, command: 'agent', delayMs: 200, discard: () => {},
    setTimer: (callback) => { timers.push(callback); },
    prepareCommand: (command) => ({ status: 'passthrough', command }),
    beginLaunchRun: () => ({
      interrupted: new Promise(() => {}), hasUserInput: () => true, isCurrent: () => true,
      launched() {}, fail() {}, cancelledByUser: () => events.push('cancelled'),
    }),
  });
  await timers.shift()();
  assert.deepEqual(pane.written, []);
  assert.deepEqual(events, ['cancelled']);
});

test('起動し直しでは、先に実際のシェルを調べる指定を渡す（#843）', async () => {
  const pane = createFakePane({ status: 'passthrough' });
  const options = [];
  const timers = [];
  scheduleLaunchCommand({
    ptys: new Map([['1', pane.shell]]), id: '1', ptyProcess: pane.shell, command: 'agent', delayMs: 200, discard: () => {},
    setTimer: (callback) => { timers.push(callback); },
    prepareCommand: (command, { relaunch }) => { options.push({ relaunch }); return { status: 'passthrough', command }; },
    waitForEarlyExit: async () => true,
  });
  timers.shift()();
  await turn();
  await timers.shift()();
  assert.deepEqual(options, [{ relaunch: false }, { relaunch: true }]);
  assert.match(fs.readFileSync(require.resolve('../main.js'), 'utf8'), /write: \(data\) => ptyProcess\.write\(data, \{ launch: true \}\), checkShell: relaunch, canWrite \}/);
});

// 画面の復元中のペインの再起動。停止の回数も数える。
function createReplayingRestart(deadlineMs) {
  const pane = createFakePane({ status: 'passthrough' });
  pane.shell.replay = { phase: 'capturing' };
  const stops = [];
  const restart = loadRestart(pane, {
    overrides: { stopAgentChildren: async () => { stops.push(1); return true; } },
    restartOptions: { deadline: createDeadline(deadlineMs) },
  });
  return { pane, restart, stops };
}

test('画面の復元中の再起動は、復元が終わってから AI を止めて起動する（#843）', { timeout: 5000 }, async () => {
  const { pane, restart, stops } = createReplayingRestart(30000);
  const running = restart();
  await sleep(250);
  assert.deepEqual([stops.length, pane.written], [0, []]);
  pane.shell.replay = null;
  assert.equal(await running, true);
  assert.deepEqual([stops.length, pane.written], [1, ['agent\r']]);
});

test('画面の復元が期限の範囲で終わらない再起動は、何も止めずに時間が足りない失敗を返す（#843）', { timeout: 5000 }, async () => {
  const { pane, restart, stops } = createReplayingRestart(10150);
  assert.equal(await restart(), 'out-of-time');
  assert.deepEqual([stops.length, pane.written], [0, []]);
});

test('画面の復元を待つ間にペインが閉じた再起動は、何もしない（#843）', { timeout: 5000 }, async () => {
  const { pane, restart, stops } = createReplayingRestart(30000);
  const running = restart();
  await sleep(50);
  restart.context.ptys.delete('1');
  assert.equal(await running, false);
  assert.deepEqual([stops.length, pane.written], [0, []]);
});

for (const [label, replayed, expected] of [
  ['復元が終わってから起動し直す', true, ['agent\r', '\x15', 'agent\r']],
  ['復元が終わらなければ起動し直さない', false, ['agent\r']],
]) {
  test(`起動し直しの時点で画面の復元中なら、${label}（#843）`, async () => {
    const pane = createFakePane({ status: 'passthrough' });
    const timers = [];
    let finish;
    let replaying = new Promise((resolve) => { finish = (value) => { if (value) replaying = null; resolve(value); }; });
    scheduleLaunchCommand({
      ptys: new Map([['1', pane.shell]]), id: '1', ptyProcess: pane.shell, command: 'agent', delayMs: 200, discard: () => {},
      setTimer: (callback) => { timers.push(callback); },
      waitForEarlyExit: async () => true,
      waitForReplay: () => replaying,
    });
    timers.shift()();
    await turn();
    const relaunch = timers.shift()();
    await turn();
    assert.deepEqual(pane.written, ['agent\r']);
    finish(replayed);
    await relaunch;
    assert.deepEqual(pane.written, expected);
    assert.match(fs.readFileSync(require.resolve('../main.js'), 'utf8'), /waitForReplay: \(\) => whenPaneReplayed\(id, ptyProcess\),/);
  });
}

// 期限の後に届いた結果。タイマーは動かさず、時計だけを進めてから結果を返す。
for (const [label, shellPath, name] of [
  ['対応するシェルの一覧', '/bin/bash', 'bash'],
  ['未対応のシェルの照会', '/bin/sh', 'sh'],
]) {
  test(`最初の${label}が期限の後に戻ったら、起動へ進まない（#843）`, async () => {
    let answer;
    const wait = createSwitchStore({ shellPath, found: () => new Promise((resolve) => { answer = () => resolve({ name, foreground: true }); }) });
    const result = track(wait.prepare({ write: wait.write, checkShell: true }));
    await turn();
    wait.jump(16000);
    answer();
    await turn();
    assert.equal(result.value?.status, 'not-ready');
    assert.deepEqual(wait.written, []);
    await wait.store.close();
  });
}

test('戻らない最初の一覧は、残り時間で打ち切る（#843）', async () => {
  const wait = createSwitchStore({ found: () => new Promise(() => {}) });
  const result = track(wait.prepare({ write: wait.write, checkShell: true }));
  await turn();
  await wait.advance(15000);
  assert.equal(result.value?.status, 'not-ready');
  await wait.store.close();
});

test('切り替えの監視の照会が、準備のタイマーより先に期限の後に戻ったら、書かずに時間切れにする（#843）', async () => {
  let answer;
  const wait = await prepareSwitchCheck({ found: (count) => (count === 1 ? 'zsh'
    : new Promise((resolve) => { answer = () => resolve({ name: 'zsh', foreground: true }); })) });
  await wait.advance(2600);
  wait.jump(13000);
  answer();
  await turn();
  assert.deepEqual(wait.written, []);
  assert.equal(wait.readiness(), SHELL_READY.TIMEOUT);
  await wait.store.close();
});

const sendReady = (wait) => {
  const marker = wait.prepared.setupCommand.match(/VKAgentLifecycleReady=([a-f0-9]+):ok/)[1];
  wait.store.filterOutput('1', `\x1b]1337;VKAgentLifecycleReady=${marker}:ok\x07`);
};

test('準備の合図が期限の後に届いたら、タイマーより先でも時間切れにする（#843）', async () => {
  const wait = await prepareSwitchCheck({ found: 'bash' });
  wait.jump(16000);
  sendReady(wait);
  await turn();
  assert.equal(wait.readiness(), SHELL_READY.TIMEOUT);
  await wait.store.close();
});

test('未読の行の合図が期限の後に届いたら、次の準備コマンドを作らない（#843）', async () => {
  const wait = await prepareSwitchCheck({ found: 'bash' });
  const next = track(wait.prepare({ write: wait.write }));
  await turn();
  wait.jump(16000);
  sendReady(wait);
  await turn();
  assert.deepEqual(next.value, { status: 'not-ready' });
  await wait.store.close();
});

test('合図に未対応のシェルの再起動は、プロセス一覧を待たずに PID 1 つの照会で確かめる（#843）', async () => {
  const wait = createSwitchStore({ shellPath: '/bin/sh', found: 'sh' });
  const prepared = await wait.prepare({ write: wait.write, checkShell: true });
  assert.equal(prepared.status, 'passthrough');
  assert.deepEqual(wait.reads, ['pid']);
  await wait.store.close();
});

test('送信の完了を待つ間に画面の復元が始まった起動し直しは、復元が終わるまで書かない（#843）', async () => {
  const pane = createFakePane({ status: 'passthrough' });
  const timers = [];
  let replay = null;
  let sent;
  let sending = new Promise((resolve) => { sent = () => { sending = null; resolve(); }; });
  let replayed;
  scheduleLaunchCommand({
    ptys: new Map([['1', pane.shell]]), id: '1', ptyProcess: pane.shell, command: 'agent', delayMs: 200, discard: () => {},
    setTimer: (callback) => { timers.push(callback); },
    waitForEarlyExit: async () => true,
    waitForReplay: () => replay,
    waitForSends: () => sending,
  });
  timers.shift()();
  await turn();
  const relaunch = timers.shift()();
  replay = new Promise((resolve) => { replayed = () => { replay = null; resolve(true); }; });
  sent();
  await turn();
  assert.deepEqual(pane.written, ['agent\r']);
  replayed();
  await relaunch;
  assert.deepEqual(pane.written, ['agent\r', '\x15', 'agent\r']);
});

test('起動し直しの前の待ちは、全体の上限を過ぎたら起動し直さない（#843）', { timeout: 5000 }, async () => {
  const pane = createFakePane({ status: 'passthrough' });
  const timers = [];
  scheduleLaunchCommand({
    ptys: new Map([['1', pane.shell]]), id: '1', ptyProcess: pane.shell, command: 'agent', delayMs: 200, discard: () => {},
    setTimer: (callback) => { timers.push(callback); },
    waitForEarlyExit: async () => true,
    waitForSends: () => new Promise(() => {}),
    relaunchWaitLimitMs: 30,
  });
  timers.shift()();
  await turn();
  await timers.shift()();
  assert.deepEqual(pane.written, ['agent\r']);
});

// 入力行に文字が残ったペインの再起動。カーソルを行の途中へ戻した場合も含む。
for (const shellPath of ['/bin/zsh', '/bin/bash']) {
  for (const [label, typed] of [['行末', ['leftover']], ['行の途中', ['leftover', '\x1b[D', '\x1b[D']]]) {
    test(`${path.basename(shellPath)} の入力行に文字が残っていても（カーソルは${label}）、再起動の起動コマンドは 1 回だけ実行される（#843）`, { skip, timeout: 20000 }, async (t) => {
      const zsh = createSlowZsh(t, { startupSeconds: 0, shellPath });
      await waitFor(() => zsh.output().includes('VK_PROMPT>'), 5000, 'prompt');
      for (const data of typed) {
        zsh.shell.write(data);
        await sleep(100);
      }
      assert.equal(await loadRestart(zsh, { shellPath })(), true);
      await waitFor(() => zsh.calls().length > 0, 10000, 'agent call');
      await sleep(500);
      assert.deepEqual(zsh.calls(), [`${LONG_ARGUMENT} --end`]);
    });
  }
}

test('再起動で行を消す書き込みは起動の書き込みとして送り、取りやめの案内を出さない（#843）', async () => {
  const pane = createFakePane();
  const writes = [];
  pane.shell.write = (data, options) => writes.push([data, options?.launch === true]);
  const notices = [];
  const restart = loadRestart(pane, { overrides: { notifyLaunchCancelled: () => notices.push('notice') } });
  const running = restart();
  await turn();
  pane.resolveReady(SHELL_READY.OK);
  assert.equal(await running, true);
  assert.deepEqual(writes, [['\x05\x15', true], ['setup-hook\r', true], ['agent\r', true]]);
  assert.deepEqual(notices, []);
});

test('前の準備コマンドが未読の再起動は、行を消す操作も含めて何も書かない（#843）', async () => {
  const { restart, written } = createPreparedRestart({ status: 'not-ready', reason: 'unread' });
  assert.equal(await restart(), 'shell-unread');
  assert.deepEqual(written, []);
});
