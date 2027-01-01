// 新規ペインの遅延起動（utils/delayedLaunch.js。issue #428）の検証。
// 待ち時間中に PTY が消えた場合と、書き込みが例外になった場合に、専用 CODEX_HOME を回収することを確認する。
const test = require('node:test');
const assert = require('node:assert/strict');

const { scheduleLaunchCommand } = require('../utils/delayedLaunch');
const { createAgentLifecycleStore } = require('../utils/agentLifecycle');
const { createPaneLaunchRuns } = require('../utils/paneLaunchRun');

// 登録した関数を溜めるだけの setTimeout 差し替え。テストが好きなタイミングで発火させる。
function createTimers() {
  const pending = [];
  return {
    setTimer: (callback, delayMs) => {
      pending.push({ callback, delayMs });
      return pending.length;
    },
    pending,
    fire: () => pending.shift().callback(),
  };
}

function createPane({ writeError } = {}) {
  const written = [];
  const ptyProcess = {
    write: (data) => {
      if (writeError) throw writeError;
      written.push(data);
    },
  };
  return { ptyProcess, written };
}

function schedule(overrides) {
  const timers = createTimers();
  const discarded = [];
  const logs = [];
  const writes = [];
  const params = {
    ptys: new Map(),
    id: '1',
    command: "codex --no-daemon",
    discard: () => discarded.push('discard'),
    delayMs: 200,
    log: (message) => logs.push(message),
    onWriteSuccess: () => writes.push('success'),
    setTimer: timers.setTimer,
    ...overrides,
  };
  scheduleLaunchCommand(params);
  return { timers, discarded, logs, writes, params };
}

test('PTY が残っていれば待ち時間の後に起動コマンドを書き込み、専用フォルダは回収しない', () => {
  const { ptyProcess, written } = createPane();
  const { timers, discarded, writes } = schedule({ ptyProcess, ptys: new Map([['1', ptyProcess]]) });
  assert.equal(timers.pending[0].delayMs, 200);
  assert.deepEqual(written, []);
  timers.fire();
  assert.deepEqual(written, ['codex --no-daemon\r']);
  assert.deepEqual(discarded, []);
  assert.deepEqual(writes, ['success']);
});

test('待っている間に PTY が消えたら、書き込まずに専用フォルダを回収する', () => {
  const { ptyProcess, written } = createPane();
  const ptys = new Map([['1', ptyProcess]]);
  const { timers, discarded } = schedule({ ptyProcess, ptys });
  ptys.delete('1');
  assert.doesNotThrow(() => timers.fire());
  assert.deepEqual(written, []);
  assert.deepEqual(discarded, ['discard']);
});

test('同じ ID が別の PTY に差し替わっていたら、元の PTY へは書き込まず専用フォルダを回収する', () => {
  const original = createPane();
  const replacement = createPane();
  const ptys = new Map([['1', original.ptyProcess]]);
  const { timers, discarded } = schedule({ ptyProcess: original.ptyProcess, ptys });
  ptys.set('1', replacement.ptyProcess);
  timers.fire();
  assert.deepEqual(original.written, []);
  assert.deepEqual(replacement.written, []);
  assert.deepEqual(discarded, ['discard']);
});

test('baseline取得中にPTYが消えたら、取得完了後も書き込まない', async () => {
  const pane = createPane();
  const ptys = new Map([['1', pane.ptyProcess]]);
  let resolvePreparation;
  const preparation = new Promise((resolve) => { resolvePreparation = resolve; });
  const { timers, discarded } = schedule({
    ptyProcess: pane.ptyProcess,
    ptys,
    prepareCommand: () => preparation,
  });
  timers.fire();
  ptys.delete('1');
  resolvePreparation({ status: 'ready', command: 'tracked-command' });
  await Promise.resolve();
  assert.deepEqual(pane.written, []);
  assert.deepEqual(discarded, ['discard']);
});

test('prepare完了後にlaunch tokenが旧世代になったら旧コマンドを書かない', async () => {
  const pane = createPane();
  const ptys = new Map([['1', pane.ptyProcess]]);
  let current = true;
  let resolvePreparation;
  const preparation = new Promise((resolve) => { resolvePreparation = resolve; });
  const { timers, discarded } = schedule({
    ptyProcess: pane.ptyProcess,
    ptys,
    prepareCommand: () => preparation,
    isLaunchCurrent: () => current,
  });
  timers.fire();
  current = false;
  resolvePreparation({ status: 'ready', command: 'old-generation-command' });
  await Promise.resolve();
  assert.deepEqual(pane.written, []);
  assert.deepEqual(discarded, ['discard']);
});

test('hook ready失敗でも元コマンドを無加工送信する', async () => {
  const pane = createPane();
  const ptys = new Map([['1', pane.ptyProcess]]);
  const { timers, logs } = schedule({
    ptyProcess: pane.ptyProcess,
    ptys,
    prepareCommand: (command) => ({ status: 'ready', setupCommand: 'setup-hook', cleanupCommand: 'cleanup-hook', command, ready: Promise.resolve('failed') }),
  });
  timers.fire();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(pane.written, ['setup-hook\r', 'cleanup-hook\r', 'codex --no-daemon\r']);
  assert.ok(logs.some((message) => /lifecycle state is unknown/.test(message)));
});

test('hook ready待機中に世代が変わったら旧世代は元コマンドを書かない', async () => {
  const pane = createPane();
  const ptys = new Map([['1', pane.ptyProcess]]);
  let current = true;
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const { timers, discarded } = schedule({
    ptyProcess: pane.ptyProcess,
    ptys,
    isLaunchCurrent: () => current,
    prepareCommand: (command) => ({ status: 'ready', setupCommand: 'setup-hook', cleanupCommand: 'cleanup-hook', command, ready }),
  });
  timers.fire();
  current = false;
  resolveReady('ok');
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(pane.written, ['setup-hook\r', 'cleanup-hook\r']);
  assert.deepEqual(discarded, ['discard']);
});

test('初回遅延起動のprepare待ち中にrestartしても世代2監視を維持する', async () => {
  const pane = createPane();
  const ptys = new Map([['1', pane.ptyProcess]]);
  let resolveBaseline;
  const baseline = new Promise((resolve) => { resolveBaseline = resolve; });
  const processes = new Map([[10, { pid: 10, ppid: 1, pgid: 10, tpgid: 10, stat: 'S', lstart: 'Fri Oct 16 10:00:00 2026' }]]);
  const store = createAgentLifecycleStore({ listProcesses: () => baseline });
  const initialToken = store.initialize('1', 1);
  const { timers, discarded } = schedule({
    ptyProcess: pane.ptyProcess,
    ptys,
    prepareCommand: (command) => store.prepare('1', 1, initialToken, 10, command, '/bin/zsh'),
    isLaunchCurrent: () => store.isCurrent('1', 1, initialToken),
  });
  timers.fire();
  const restartToken = store.initialize('1', 2);
  resolveBaseline(processes);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pane.written, []);
  assert.deepEqual(discarded, ['discard']);
  assert.equal(store.isCurrent('1', 2, restartToken), true);
  assert.equal(store.get('1', 2), null);
  await store.close();
});

test('restartの停止snapshot待ちより前に旧launchをcancelし、成功時だけ新コマンドを書く', async () => {
  const pane = createPane();
  const ptys = new Map([['1', pane.ptyProcess]]);
  let resolveBaseline;
  const baseline = new Promise((resolve) => { resolveBaseline = resolve; });
  const processes = new Map([[10, { pid: 10, ppid: 1, pgid: 10, tpgid: 10, stat: 'S', lstart: 'Fri Oct 16 10:00:00 2026' }]]);
  const store = createAgentLifecycleStore({ listProcesses: () => baseline });
  const oldToken = store.initialize('1', 1);
  const old = schedule({
    ptyProcess: pane.ptyProcess,
    ptys,
    command: 'old-command',
    prepareCommand: (command) => store.prepare('1', 1, oldToken, 10, command, '/bin/zsh'),
    isLaunchCurrent: () => store.isCurrent('1', 1, oldToken),
  });
  old.timers.fire();

  // restartAgentInTerminal の同期冒頭に相当する。stop の成否にかかわらず旧 token は復活しない。
  store.cancelPending('1', 1);
  resolveBaseline(processes);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(pane.written, []);
  assert.equal(store.isCurrent('1', 1, oldToken), false);

  const newToken = store.initialize('1', 2);
  const restarted = schedule({
    ptyProcess: pane.ptyProcess,
    ptys,
    command: 'new-command',
    prepareCommand: (command) => ({ status: 'passthrough', command }),
    isLaunchCurrent: () => store.isCurrent('1', 2, newToken),
  });
  restarted.timers.fire();
  await Promise.resolve();
  assert.deepEqual(pane.written, ['new-command\r']);
  await store.close();
});

test('書き込みが例外になっても、例外をタイマーの外へ出さず専用フォルダを回収して記録する', () => {
  const { ptyProcess } = createPane({ writeError: new Error('pty closed') });
  const { timers, discarded, logs } = schedule({ ptyProcess, ptys: new Map([['1', ptyProcess]]) });
  assert.doesNotThrow(() => timers.fire());
  assert.deepEqual(discarded, ['discard']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /failed to write launch command to terminal 1: pty closed/);
});

test('回収そのものが例外になっても、タイマーの外へ出さず記録する', () => {
  const { ptyProcess } = createPane({ writeError: new Error('pty closed') });
  const { timers, logs } = schedule({
    ptyProcess,
    ptys: new Map([['1', ptyProcess]]),
    discard: () => { throw new Error('cleanup failed'); },
  });
  assert.doesNotThrow(() => timers.fire());
  assert.ok(logs.some((message) => /failed to discard launch home: cleanup failed/.test(message)));
});

test('main.js の遅延起動は scheduleLaunchCommand を通り、直接の setTimeout 書き込みを持たない', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(source, /scheduleLaunchCommand\(\{[\s\S]*?discard: \(\) => \{\s*discardFailedLaunch\(\)/);
  assert.equal(/ptyProcess\.write\(`\$\{launchCommand\}/.test(source), false);
});

for (const cancellation of ['none', 'closed', 'replaced', 'restarted']) {
  test(`PowerShell の準備待ちの後に PTY と世代を照合する: ${cancellation}`, async () => {
    let resolveReady;
    let current = true;
    const shellReady = new Promise((resolve) => { resolveReady = resolve; });
    const { ptyProcess, written } = createPane();
    const ptys = new Map([['1', ptyProcess]]);
    const { timers, discarded } = schedule({ ptyProcess, ptys, shellReady, isLaunchCurrent: () => current });
    timers.fire();
    assert.deepEqual(written, []);
    if (cancellation === 'closed') ptys.delete('1');
    if (cancellation === 'replaced') ptys.set('1', createPane().ptyProcess);
    if (cancellation === 'restarted') current = false;
    resolveReady();
    await new Promise(setImmediate);
    assert.deepEqual(written, cancellation === 'none' ? ['codex --no-daemon\r'] : []);
    assert.equal(discarded.length, cancellation === 'none' ? 0 : 1);
  });
}

test('シェルが時間切れになり通常入力があったら起動せず回収する', async () => {
  for (const userInput of [true, false]) {
    const { ptyProcess, written } = createPane();
    const { timers, discarded, logs } = schedule({ ptyProcess, ptys: new Map([['1', ptyProcess]]), shellReady: Promise.resolve({ status: 'timeout', userInput }) });
    timers.fire();
    await Promise.resolve();
    assert.deepEqual(written, userInput ? [] : ['codex --no-daemon\r']);
    assert.deepEqual(discarded, userInput ? ['discard'] : []);
    assert.equal(logs.some((message) => /launch cancelled.*user input/.test(message)), userInput);
  }
});

for (const [readiness, expectedWrites, expectedNotified] of [
  ['ok', ['setup-hook\r', 'agent\r'], 0],
  ['failed', ['setup-hook\r', 'cleanup-hook\r', 'agent\r'], 0],
  ['timeout', ['setup-hook\r'], 1],
  ['cancelled', ['setup-hook\r'], 0],
]) {
  test(`準備の合図の待ちの結果が ${readiness} のときの書き込み（#843）`, async () => {
    const pane = createPane();
    let settle;
    const ready = new Promise((resolve) => { settle = resolve; });
    let notified = 0;
    const { timers, discarded } = schedule({
      command: 'agent',
      ptyProcess: pane.ptyProcess,
      ptys: new Map([['1', pane.ptyProcess]]),
      prepareCommand: (command) => ({ status: 'ready', setupCommand: 'setup-hook', cleanupCommand: 'cleanup-hook', command, ready }),
      onShellNotReady: () => { notified += 1; },
    });
    timers.fire();
    // 合図を受け取るまでは、準備コマンドだけを書く。
    assert.deepEqual(pane.written, ['setup-hook\r']);
    settle(readiness);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(pane.written, expectedWrites);
    assert.equal(notified, expectedNotified);
    assert.equal(discarded.length, readiness === 'timeout' || readiness === 'cancelled' ? 1 : 0);
  });
}

// 起動の準備を途中で止めておける起動。入力と引き継ぎは、実物の起動回の管理へ通す。
function scheduleHeldLaunch(prepared) {
  const runs = createPaneLaunchRuns();
  const written = [];
  const notices = [];
  const ptyProcess = { write: (data) => written.push(data) };
  let currentToken = 1;
  const { timers } = schedule({
    ptys: new Map([['1', ptyProcess]]),
    ptyProcess,
    prepareCommand: () => prepared,
    isLaunchCurrent: () => currentToken === 1,
    beginLaunchRun: () => runs.begin(ptyProcess, undefined, { onCancelled: () => notices.push('initial') }),
  });
  timers.fire();
  return {
    written,
    notices,
    type: () => runs.noteInput(ptyProcess, 'l'),
    // 再起動が同じ PTY の起動を引き継ぐ（起動世代を進めてから、新しい起動回を始める）。
    takeOver: () => { currentToken = 2; runs.begin(ptyProcess, undefined, { onCancelled: () => notices.push('restart') }); },
  };
}

for (const [label, takesOver, expected] of [['別の再起動が引き継いだ後は案内しない', true, []], ['同じ起動回なら案内は 1 回', false, ['initial']]]) {
  test(`準備中の入力の後、準備が取りやめで完了した場合: ${label}（#843）`, async () => {
    let finishPrepare;
    const launch = scheduleHeldLaunch(new Promise((resolve) => { finishPrepare = resolve; }));
    launch.type();
    if (takesOver) launch.takeOver();
    finishPrepare({ status: 'cancelled' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(launch.notices, expected);
    assert.deepEqual(launch.written, []);
  });

  test(`準備の合図を待つ間の入力の場合: ${label}（#843）`, async () => {
    const launch = scheduleHeldLaunch({ status: 'ready', command: 'agent', setupCommand: 'setup', ready: new Promise(() => {}) });
    launch.type();
    // 待ちの続きが動く前に引き継ぐ。
    if (takesOver) launch.takeOver();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(launch.notices, expected);
    assert.deepEqual(launch.written, ['setup\r']);
  });
}
