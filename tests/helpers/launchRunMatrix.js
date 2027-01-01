'use strict';

// 起動回の状態 × 出来事の表（issue #843）を動かすための足場。
// ライフサイクルの管理と起動回の管理は本物を使い、ペイン・プロセス表・期限の時計だけを偽物にする。

const { createAgentLifecycleStore, parseProcessTable } = require('../../utils/agentLifecycle');
const { createDeadline } = require('../../utils/paneLaunchRun');

const SHELL_PID = 10;
const turn = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 5; i += 1) await turn(); };
const PROCESS_TABLE = parseProcessTable(`${SHELL_PID} 1 ${SHELL_PID} ${SHELL_PID} Ss Fri Dec 18 09:00:00 2026\n`);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// 手で進める時計。setTimer に渡った関数は、fire で長さを指定して動かす。
function createTimers() {
  let now = 0;
  let pending = [];
  return {
    now: () => now,
    setTimer(callback, delay) { const timer = { callback, at: now + delay, delay }; pending.push(timer); return timer; },
    clearTimer(timer) { pending = pending.filter((item) => item !== timer); },
    advance(ms) {
      now += ms;
      const due = pending.filter((item) => item.at <= now);
      pending = pending.filter((item) => item.at > now);
      due.forEach((item) => item.callback());
    },
  };
}

function createMatrixRun(loadRestart, { changeDirectory = "cd -- '/work'", overrides = {} } = {}) {
  const written = [];
  const clock = createTimers();
  const stopped = deferred();
  const activated = deferred();
  const started = deferred();
  const store = createAgentLifecycleStore({
    listProcesses: async () => PROCESS_TABLE, setTimer: () => ({}), clearTimer: () => {},
  });
  // 準備待ちの時間切れは、時計で動かせるようにする。
  const waiting = createAgentLifecycleStore({
    listProcesses: async () => PROCESS_TABLE, setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now,
    // 偽の PID を実際の ps で調べないようにする。
    readShellProcess: async () => null,
  });
  store.close();
  const wrapped = {
    ...waiting,
    activate: async (...args) => { await activated.promise; return waiting.activate(...args); },
    waitForStart: () => started.promise,
  };
  const shell = { pid: SHELL_PID, write: (data) => written.push(data), onData: () => ({ dispose() {} }) };
  const events = [];
  let notices = 0;
  let isLaunchCurrent = null;
  const deadline = createDeadline(25000, { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const restart = loadRestart({ shell, command: 'agent', store: wrapped }, {
    changeDirectory,
    restartOptions: { deadline },
    overrides: {
      RESTART_AGENT_MIN_BEFORE_STOP_MS: 1,
      DEFAULT_SHELL_READY_TIMEOUT_MS: 30,
      stopAgentChildren: () => stopped.promise,
      notifyLaunchCancelled: () => { notices += 1; },
      paneLaunchGates: new Map([['1', {
        suspend: () => events.push('suspend'),
        observe: () => events.push('observe'),
        launchWritten: (engine, isCurrent) => { events.push('written'); isLaunchCurrent = isCurrent; },
        abort: () => events.push('abort'),
      }]]),
      ...overrides,
    },
  });
  const runs = restart.context.paneLaunchRuns;
  const emit = (data) => waiting.filterOutput('1', data);
  const markerBytes = (command, status) => {
    const found = command && command.match(new RegExp(`VKAgentLifecycle(?:Ready|Move)=([a-f0-9]+):${status}`));
    if (!found) return null;
    const name = command.includes('VKAgentLifecycleMove') ? 'VKAgentLifecycleMove' : 'VKAgentLifecycleReady';
    return `\x1b]1337;${name}=${found[1]}:${status}\x07`;
  };
  const setupLine = () => written.find((line) => line.includes('VKAgentLifecycleReady'));
  const moveLine = () => written.find((line) => line.includes('VKAgentLifecycleMove'));
  const readySignal = () => markerBytes(setupLine(), 'ok');
  // 移動の成功は、移動の合図と、掛け直した hook がプロンプトで出す合図の 2 つで届く。
  const moveSignal = (status) => {
    const signal = markerBytes(moveLine(), status);
    return signal && status === 'ok' ? signal + readySignal() : signal;
  };

  let result;
  let finished = false;
  let running = null;
  let halfSent = null;
  const api = {
    closePane() { restart.context.ptys.delete('1'); waiting.delete('1'); },
    written,
    events,
    clock,
    store: waiting,
    runs,
    shell,
    emit,
    notices: () => notices,
    // 初期指示の監視へ渡した、書く直前の確認。
    isWatchedLaunchCurrent: () => isLaunchCurrent(),
    // 起動した AI の終了の合図。
    completionSignal: () => `\x1b]1337;VKAgentLifecycle=${setupLine().match(/VKAgentLifecycle=([a-f0-9]+)/)[1]}\x07`,
    readySignal,
    moveSignal,
    start() {
      running = restart().then((value) => { result = value; finished = true; });
      return settle();
    },
    async stop() { stopped.resolve(true); await settle(); },
    async ready() { const signal = readySignal(); if (signal) emit(signal); await settle(); },
    async activate() { activated.resolve(); await settle(); },
    async move() { const signal = moveSignal('ok'); if (signal) emit(signal); await settle(); },
    async confirm() { started.resolve(true); await settle(); },
    async unconfirmed() { started.resolve(false); await settle(); },
    // 今の段階で届くはずの合図（準備 → 移動の順）。
    pendingSignal() { return moveLine() ? moveSignal('ok') : readySignal(); },
    sendFirstHalf() {
      const signal = api.pendingSignal();
      if (!signal) return '';
      halfSent = signal.slice(12);
      return emit(signal.slice(0, 12));
    },
    sendSecondHalf() {
      if (halfSent !== null) { const rest = halfSent; halfSent = null; return emit(rest); }
      const signal = api.pendingSignal();
      return signal ? emit(signal.slice(12)) : '';
    },
    // 移動の合図を届けずに残りを進め、戻り値を返す。
    async finishWithoutMove() {
      await running;
      return result;
    },
    // 残りの段階を順に進め、起動回の結末を返す。
    async finish() {
      stopped.resolve(true);
      await settle();
      if (halfSent !== null) { api.sendSecondHalf(); await settle(); }
      await api.ready();
      await api.activate();
      await api.move();
      await api.confirm();
      await running;
      await settle();
      return api.outcome();
    },
    outcome() {
      const launched = written.includes('agent\r');
      return {
        result: finished ? result : 'pending',
        launched,
        watch: events.includes('written') ? 'written' : events.includes('abort') ? 'abort' : 'none',
        notices,
      };
    },
  };
  return api;
}

module.exports = { createMatrixRun, settle, turn };
