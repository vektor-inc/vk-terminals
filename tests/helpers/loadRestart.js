'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const { SHELL_READY, DEFAULT_SHELL_READY_TIMEOUT_MS } = require('../../utils/agentLifecycle');

// main.js の再起動の処理を、そのままの形で取り出して動かす。
function loadRestart(zsh, { overrides = {}, cwd, restartOptions, shellPath = '/bin/zsh' } = {}) {
  const source = fs.readFileSync(require.resolve('../../main.js'), 'utf8');
  const start = source.indexOf('function createPaneAgentLaunch(');
  const end = source.indexOf('// ─── HTTP API', start);
  let generation = 1;
  const context = vm.createContext({
    agentLifecycles: zsh.store, SHELL_READY, DEFAULT_SHELL_READY_TIMEOUT_MS,
    supportsPromptHook: require('../../utils/agentLifecycle').supportsPromptHook,
    buildRestartMoveCommand: require('../../utils/shellQuoting').buildRestartMoveCommand,
    path: require('node:path'),
    externalSends: require('../../utils/externalSendTracker').createExternalSendTracker(),
    RESTART_SHELL_UNREAD: 'shell-unread', RESTART_MOVE_FAILED: 'move-failed', RESTART_MOVE_UNCONFIRMED: 'move-unconfirmed',
    RESTART_EXPIRED_AFTER_STOP: 'expired-after-stop', AGENT_START_CONFIRM_TIMEOUT_MS: 300,
    notifyLaunchCancelled() {},
    agentGenerations: { get: () => generation, increment: () => ++generation },
    restartAgentOperations: new Map(), shellStartupReadiness: new WeakMap(),
    ptys: new Map([['1', zsh.shell]]), ptyShellExecutables: new Map([['1', shellPath]]),
    restartTrustResponders: new Map(), paneCreationTrustWatchers: new Map(), paneLaunchGates: new Map(),
    paneLaunchRuns: require('../../utils/paneLaunchRun').createPaneLaunchRuns(), createDeadline: require('../../utils/paneLaunchRun').createDeadline,
    RESTART_AGENT_MIN_BEFORE_STOP_MS: 10000, RESTART_INPUT_CANCELLED: 'input-cancelled', RESTART_OUT_OF_TIME: 'out-of-time',
    stopAgentChildren: async () => true, listProcessesForRestart: async () => new Map(),
    STOP_GUARDED: 'stop-guarded', RESTART_GUARDED: 'guarded', RESTART_HANDOVER_FAILED: 'handover-failed', RESTART_SHELL_NOT_READY: 'shell-not-ready',
    workPaneMark: () => null, attachTrustAutoResponder: () => ({ dispose() {}, markInputSent() {} }),
    RESOLVED_TRUST_WINDOW_MS: 30000, RESOLVED_READY_GRACE_MS: 3000, RESIDENT_CLEAR_INPUT_DELAY_MS: 200,
    isTaskPolicyCodexLaunch: () => false, launchInputQuiet: { begin() {} },
    performance, process, setTimeout, PANE_REPLAY_WAIT_MS: 15000,
    waitForPaneReplay: require('../../utils/windowLifecycle').waitForPaneReplay, console: { log() {}, warn() {} }, LOG_PREFIX: 'test',
    ...overrides,
  });
  vm.runInContext(source.slice(start, end), context);
  const restart = () => context.restartAgentInTerminal(
    zsh.shell, { termId: '1', engine: 'claude', ...(cwd === undefined ? {} : { cwd }) }, { residentCommand: zsh.command },
    context.createPaneAgentLaunch('1', zsh.shell), restartOptions,
  );
  restart.context = context;
  return restart;
}

module.exports = { loadRestart };
