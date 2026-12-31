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
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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
function loadRestart(zsh) {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const start = source.indexOf('function createPaneAgentLaunch(');
  const end = source.indexOf('// ─── HTTP API', start);
  let generation = 1;
  const context = vm.createContext({
    agentLifecycles: zsh.store, SHELL_READY,
    agentGenerations: { get: () => generation, increment: () => ++generation },
    restartAgentOperations: new Map(), shellStartupReadiness: new WeakMap(),
    ptys: new Map([['1', zsh.shell]]), ptyShellExecutables: new Map([['1', '/bin/zsh']]),
    restartTrustResponders: new Map(), paneCreationTrustWatchers: new Map(), paneLaunchGates: new Map(),
    stopAgentChildren: async () => true, listProcessesForRestart: async () => new Map(),
    STOP_GUARDED: 'stop-guarded', RESTART_GUARDED: 'guarded', RESTART_HANDOVER_FAILED: 'handover-failed', RESTART_SHELL_NOT_READY: 'shell-not-ready',
    workPaneMark: () => null, attachTrustAutoResponder: () => ({ dispose() {}, markInputSent() {} }),
    RESOLVED_TRUST_WINDOW_MS: 30000, RESOLVED_READY_GRACE_MS: 3000, RESIDENT_CLEAR_INPUT_DELAY_MS: 200,
    isTaskPolicyCodexLaunch: () => false, launchInputQuiet: { begin() {} },
    performance, process, setTimeout, console: { log() {}, warn() {} }, LOG_PREFIX: 'test',
  });
  vm.runInContext(source.slice(start, end), context);
  return () => context.restartAgentInTerminal(
    zsh.shell, { termId: '1', engine: 'claude' }, { residentCommand: zsh.command },
    context.createPaneAgentLaunch('1', zsh.shell), null,
  );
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
