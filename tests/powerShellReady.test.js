const test = require('node:test');
const assert = require('node:assert/strict');
const { observePowerShellReady } = require('../utils/powerShellReady');

function createObserver(shell = '/tmp/pwsh', platform = 'darwin') {
  const listeners = new Map();
  let timeout;
  let cleared = false;
  const subscribe = (name, callback) => {
    listeners.set(name, callback);
    return { dispose: () => listeners.delete(name) };
  };
  const startup = observePowerShellReady({
    onData: (callback) => subscribe('data', callback),
    onExit: (callback) => subscribe('exit', callback),
  }, shell, { platform, setTimer: (callback) => { timeout = callback; return 1; }, clearTimer: () => { cleared = true; } });
  return { ready: startup?.ready ?? null, input: (data) => startup?.onInput(data), listeners, expire: () => timeout(), cleared: () => cleared };
}

test('起動バナーやプロンプトだけでは解放せず、位置照会への応答まで待つ', async () => {
  const observer = createObserver();
  let ready = false;
  observer.ready.then(() => { ready = true; });
  observer.listeners.get('data')('PowerShell 7.6.9\r\n');
  observer.input('\x1b[1;1R');
  await Promise.resolve();
  assert.equal(ready, false);
  observer.listeners.get('data')('\x1b[32mP');
  observer.listeners.get('data')('S /tmp');
  observer.listeners.get('data')('> \x1b[0m');
  await Promise.resolve();
  assert.equal(ready, false);
  observer.input('\x1b[3;40R');
  await observer.ready;
  assert.equal(observer.listeners.size, 0);
  assert.equal(observer.cleared(), true);
});

for (const event of ['exit', 'timeout']) {
  test(`${event} でも待機と監視を解放する`, async () => {
    const observer = createObserver();
    if (event === 'exit') observer.listeners.get('exit')();
    else observer.expire();
    await observer.ready;
    assert.equal(observer.listeners.size, 0);
    assert.equal(observer.cleared(), true);
  });
}

test('Windows と bash・zsh・fish では監視も待機も追加しない', () => {
  for (const shell of ['bash', 'zsh', 'fish']) assert.equal(createObserver(shell).ready, null);
  assert.equal(createObserver('pwsh.exe', 'win32').ready, null);
});

for (const closed of [false, true]) {
  test(`再起動も初期プロンプトを待ち、閉じた PTY は操作しない: ${closed}`, async () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
    const start = source.indexOf('async function restartAgentInTerminal(');
    const end = source.indexOf('  if (!stopped) return false;', start);
    // 切り出しは try の途中で終わるため、後始末を足して閉じる。
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const ptyProcess = { pid: 123 };
    const ptys = new Map([['1', ptyProcess]]);
    const events = [];
    // 停止処理までの実コードを使い、準備待ちより先に旧起動を取り消すことも確かめる。
    const restart = vm.runInNewContext(`(${source.slice(start, end)} return stopped; } finally {} })`, {
      shellStartupReadiness: new WeakMap([[ptyProcess, ready]]), ptys, restartTrustResponders: new Map(), paneLaunchGates: new Map(),
      paneLaunchRuns: require('../utils/paneLaunchRun').createPaneLaunchRuns(), createDeadline: require('../utils/paneLaunchRun').createDeadline,
      RESTART_AGENT_MIN_BEFORE_STOP_MS: 10000, RESTART_INPUT_CANCELLED: 'input-cancelled', RESTART_OUT_OF_TIME: 'out-of-time',
      stopAgentChildren: async () => { events.push('stop'); return false; }, STOP_GUARDED: 'guarded',
      supportsPromptHook: () => false, ptyShellExecutables: new Map(),
      process: { platform: 'darwin' }, listProcessesForRestart() {},
    });
    const result = restart(ptyProcess, { termId: '1' }, {}, { cancelPending: () => events.push('cancel') });
    await Promise.resolve();
    assert.deepEqual(events, ['cancel']);
    if (closed) ptys.delete('1');
    resolveReady();
    assert.equal(await result, false);
    assert.deepEqual(events, closed ? ['cancel'] : ['cancel', 'stop']);
  });
}

for (const suffix of ['\x1b=', '\x1b(B', '\x1b]133;B\x1b\\']) {
  test(`短い制御シーケンスと複数 OSC を除いてプロンプトを検知する: ${JSON.stringify(suffix)}`, { timeout: 1000 }, async () => {
    const observer = createObserver();
    observer.listeners.get('data')(`\x1b]0;title\x1b\\PS /tmp> ${suffix}`);
    observer.input('\x1b[1;1R');
    assert.equal((await observer.ready).status, 'ready');
  });
}

test('プロンプトの後に別の出力が来たら位置応答を受け付けない', async () => {
  const observer = createObserver();
  let resolved = false;
  observer.ready.then(() => { resolved = true; });
  observer.listeners.get('data')('PS sample> ');
  observer.listeners.get('data')('loading...\r\n');
  observer.input('\x1b[1;1R');
  await Promise.resolve();
  assert.equal(resolved, false);
  observer.expire();
  assert.equal((await observer.ready).status, 'timeout');
  observer.input('\x1b[1;1R');
  assert.equal(observer.listeners.size, 0);
});

test('時間切れの解決値に通常入力の有無を残す（位置応答は除外）', async () => {
  for (const input of ['ssh host\r', '\x1b[1;1R']) {
    const observer = createObserver();
    observer.input(input);
    observer.expire();
    assert.deepEqual(await observer.ready, { status: 'timeout', userInput: input.startsWith('ssh') });
  }
});

// 配線は実際の main.js の文を実行し、生成・登録・引き渡しをまとめて検証する。
test('main の監視生成と WeakMap 登録、遅延起動への引き渡し', () => {
  const source = require('node:fs').readFileSync(require.resolve('../main.js'), 'utf8');
  const vm = require('node:vm');
  const context = {
    work: null,
    ptyProcess: {}, shell: '/tmp/pwsh', shellStartupReadiness: new WeakMap(),
    observePowerShellReady: (pty, shell) => {
      assert.equal(pty, context.ptyProcess);
      assert.equal(shell, context.shell);
      return { ready: Promise.resolve() };
    },
    paneLaunchGates: new Map(), paneLaunchRuns: require('../utils/paneLaunchRun').createPaneLaunchRuns(),
    ptys: new Map(), id: '1', launchCommand: 'claude', resolvedEngine: 'claude', initialLaunchToken: {},
    agentLifecycles: {}, discardFailedLaunch() {}, supportsPromptHook: () => false, externalSends: { whenDone: () => null }, guideLaunchSucceeded() {}, launchAttemptHooks: {},
    scheduleLaunchCommand: (options) => {
      assert.ok(options.shellReady instanceof Promise);
      assert.equal(options.shellReady, context.shellStartupReadiness.get(context.ptyProcess));
    },
  };
  const start = source.indexOf('  const shellStartup = observePowerShellReady(');
  const end = source.indexOf('\n\n', start);
  const launch = source.indexOf('    scheduleLaunchCommand({', end);
  const launchEnd = source.indexOf('\n    });', launch) + '\n    });'.length;
  vm.runInNewContext(source.slice(start, end) + '\n' + source.slice(launch, launchEnd), context);
});

// PTY の登録より先に監視を設定する、terminal:create の実際の順序を再現する。
function createInitialCommandWatcher({ shellReady = null, engine = 'claude' } = {}) {
  const source = require('node:fs').readFileSync(require.resolve('../main.js'), 'utf8');
  const start = source.indexOf('    const config = isFirstTerminal ? loadUserConfig() : {};');
  const end = source.indexOf('\n    // restartAgentInTerminal が同じ pty', start);
  const timers = new Map();
  const writes = [];
  const warnings = [];
  let nextTimer = 0;
  const context = {
    work: null,
    shellReady, ptys: new Map(), id: '1', ptyProcess: { write: (data) => writes.push(data) },
    isFirstTerminal: true, loadUserConfig: () => ({ initialCommand: 'hello' }), resolvedEngine: engine,
    promptWatcher: null, promptWatcherTimeoutId: null, spawnTime: 0, paneLaunchGates: new Map(), taskPolicyLaunch: false,
    RESOLVED_TRUST_WINDOW_MS: 30000, RESOLVED_READY_GRACE_MS: 1000, WATCH_TIMEOUT_MS: 10000,
    LOG_PREFIX: 'test', performance: { now: () => 0 }, stripAnsiForPattern: (data) => data,
    READY_PATTERN: /READY/, getReadyPatternForEngine: require('../utils/trustPromptWatcher').getReadyPatternForEngine, skipsAutoInput: require('../utils/trustPromptWatcher').skipsAutoInput, console: { log() {}, warn: (message) => warnings.push(message) },
    createTrustPromptGate: () => ({
      shouldStopWatching: () => false, canAutoRespondToPrompt: (buffer) => buffer.includes('TRUST'),
      markTrustHandled() {}, markReadyDetected() {}, disableDelayedRestrictedResponse() {},
    }),
    setTimeout: (callback, delay) => { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
  };
  require('node:vm').runInNewContext(source.slice(start, end), context);
  return { context, timers, writes, warnings, gate: context.paneLaunchGates.get('1'), register: () => context.ptys.set('1', context.ptyProcess),
    output: (data) => { if (context.promptWatcher) context.promptWatcher(data); } };
}

for (const engine of ['claude', 'codex']) {
  test(`initialCommand の待ちは起動コマンドを書いた時点から始め、書くまでは何も送らない: ${engine}（#843）`, () => {
    const watcher = createInitialCommandWatcher({ engine });
    watcher.register();
    // 起動前のシェルの出力では、信頼確認への Enter も initialCommand も送らない。
    watcher.output('TRUST');
    watcher.output('READY');
    assert.equal(watcher.timers.size, 0);
    assert.deepEqual(watcher.writes, []);
    watcher.gate.launchWritten();
    watcher.gate.launchWritten();
    assert.equal(watcher.timers.size, 1);
    assert.equal([...watcher.timers.values()][0].delay, 10000);
    [...watcher.timers.values()][0].callback();
    assert.deepEqual(watcher.writes, engine === 'claude' ? ['hello\r'] : []);
    assert.equal(watcher.warnings.length, 1);
    // Codex は時間切れ後でも ready を検知すれば送信できる。
    if (engine === 'codex') {
      watcher.output('READY');
      assert.deepEqual(watcher.writes, ['hello\r']);
    }
  });
}

test('起動コマンドを書かないと決まったら、監視をやめて何も送らない（#843）', () => {
  const watcher = createInitialCommandWatcher();
  watcher.register();
  watcher.gate.abort();
  assert.equal(watcher.context.promptWatcher, null);
  assert.equal(watcher.timers.size, 0);
  assert.deepEqual(watcher.writes, []);
});

for (const trustBeforeCancel of [false, true]) {
  test(`中止後の ready 出力では送信せず、既存タイマーも解放する: ${trustBeforeCancel}`, () => {
    const watcher = createInitialCommandWatcher();
    watcher.register();
    // 信頼確認で先にタイマーが設定されるのは、起動コマンドを書いた後だけ。
    if (trustBeforeCancel) { watcher.gate.launchWritten(); watcher.output('TRUST'); }
    assert.equal(watcher.timers.size, trustBeforeCancel ? 1 : 0);
    watcher.writes.length = 0;
    watcher.gate.abort();
    assert.equal(watcher.context.promptWatcher, null);
    assert.equal(watcher.context.promptWatcherTimeoutId, null);
    assert.equal(watcher.timers.size, 0);
    // 中止は終端で、後から起動コマンドを書いても送らない。
    watcher.gate.launchWritten();
    watcher.output('READY');
    assert.deepEqual(watcher.writes, []);
    assert.equal(watcher.timers.size, 0);
  });
}

test('次の起動の準備が始まったら古いタイマーを解除し、実際に起動したエンジンで待ち直す（#843）', () => {
  const watcher = createInitialCommandWatcher();
  watcher.register();
  watcher.gate.launchWritten();
  assert.equal(watcher.timers.size, 1);
  watcher.gate.suspend();
  assert.equal(watcher.timers.size, 0);
  watcher.output('READY');
  assert.deepEqual(watcher.writes, []);
  // Codex として起動し直すと、Claude 用の ready と時間切れのフォールバックは使わない。
  watcher.gate.launchWritten('codex', () => true);
  [...watcher.timers.values()][0].callback();
  watcher.output('READY');
  assert.deepEqual(watcher.writes, []);
  watcher.output('OpenAI Codex');
  assert.deepEqual(watcher.writes, ['hello\r']);
});

test('監視を始めた起動回が古くなっていたら、初期指示を送らない（#843）', () => {
  const watcher = createInitialCommandWatcher();
  watcher.register();
  watcher.gate.launchWritten('claude', () => false);
  [...watcher.timers.values()][0].callback();
  assert.deepEqual(watcher.writes, []);
});

// 最初のペインの起動回が監視へ渡す確認を、main.js の配線から取り出す。
function initialLaunchCheck(agentLifecycles) {
  const source = require('node:fs').readFileSync(require.resolve('../main.js'), 'utf8');
  const launch = source.indexOf('    scheduleLaunchCommand({', source.indexOf('  const shellStartup = observePowerShellReady('));
  const launchEnd = source.indexOf('\n    });', launch) + '\n    });'.length;
  let isLaunchCurrent;
  let options;
  require('node:vm').runInNewContext(source.slice(launch, launchEnd), {
    ptys: new Map(), id: '1', ptyProcess: {}, shell: '/bin/zsh', shellReady: null, launchCommand: 'claude', resolvedEngine: 'claude',
    initialLaunchToken: 'token', agentLifecycles, work: null, discardFailedLaunch() {}, guideLaunchSucceeded() {}, launchAttemptHooks: {},
    supportsPromptHook: () => true, externalSends: { whenDone: () => null }, paneLaunchGates: new Map(),
    paneLaunchRuns: { begin: () => ({ launched: (_engine, check) => { isLaunchCurrent = check; } }) },
    scheduleLaunchCommand: (value) => { options = value; },
  });
  options.beginLaunchRun().launched();
  return isLaunchCurrent;
}

for (const [name, drive] of [
  ['起動完了の検知', (watcher) => watcher.output('READY')],
  ['時間切れ', (watcher) => [...watcher.timers.values()][0].callback()],
  ['信頼確認への Enter', (watcher) => watcher.output('TRUST')],
  ['信頼確認後の時間切れ', (watcher, complete) => { watcher.output('TRUST'); watcher.writes.length = 0; complete(); [...watcher.timers.values()][0].callback(); }],
]) {
  test(`最初のペインは、起動した AI の終了の合図を受け取ったら書かない: ${name}`, () => {
    let completed = false;
    const watcher = createInitialCommandWatcher();
    watcher.register();
    watcher.gate.launchWritten('claude', initialLaunchCheck({ isCurrent: () => true, hasCompleted: () => completed }));
    const complete = () => { completed = true; };
    if (name !== '信頼確認後の時間切れ') complete();
    drive(watcher, complete);
    assert.deepEqual(watcher.writes, []);
  });
}
