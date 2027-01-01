'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {
  createAgentLifecycleStore, parseProcessTable, supportsPromptHook, READY_MARKER_PREFIX,
} = require('../utils/agentLifecycle');
const { createExternalSendTracker } = require('../utils/externalSendTracker');
const { createPaneLaunchRuns } = require('../utils/paneLaunchRun');
const { scheduleLaunchCommand } = require('../utils/delayedLaunch');
const { copyRolloutIntoPolicyHome } = require('../utils/resumeConversation');

// 起動の準備中の入力・合図・通知・期限（issue #843）。

const mainSource = fs.readFileSync(require.resolve('../main.js'), 'utf8');
const turn = () => new Promise((resolve) => setImmediate(resolve));
const markerOf = (command) => command.match(/VKAgentLifecycleReady=([a-f0-9]+):ok/)[1];
const signal = (marker, status = 'ok') => `${READY_MARKER_PREFIX}${marker}:${status}\x07`;
const noPs = () => Promise.reject(new Error('ps failed'));

test('分割して届いた合図は、起動世代が替わっても後半と突き合わせる', async () => {
  const store = createAgentLifecycleStore({ listProcesses: noPs, readyTimeoutMs: 1000 });
  const first = await store.prepare('1', 1, store.initialize('1', 1), 10, 'agent', '/bin/bash');
  first.markSetupWritten();
  const marker = signal(markerOf(first.setupCommand));
  assert.equal(store.filterOutput('1', `x${marker.slice(0, 15)}`), 'x');
  const next = store.prepare('1', 2, store.initialize('1', 2), 10, 'agent', '/bin/bash');
  await turn();
  assert.equal(store.filterOutput('1', `${marker.slice(15)}y`), 'y');
  assert.equal((await next).status, 'ready');
  await store.close();
});

for (const [name, answered, expected] of [
  ['シェルが答えればやり直す', true, { status: 'ready' }],
  ['答えが無ければ開き直しが必要と返す', false, { status: 'not-ready', reason: 'unread' }],
]) {
  test(`準備コマンドのあとに Ctrl+C が通ったら、${name}`, async () => {
    const store = createAgentLifecycleStore({ listProcesses: noPs, readyTimeoutMs: 30 });
    const first = await store.prepare('1', 1, store.initialize('1', 1), 10, 'agent', '/bin/bash');
    first.markSetupWritten();
    store.noteInput('1', '\x03');
    const written = [];
    const next = store.prepare('1', 2, store.initialize('1', 2), 10, 'agent', '/bin/bash', { write: (data) => written.push(data) });
    await turn();
    assert.equal(written.length, 1);
    const probe = written[0].match(/VKAgentLifecycleReady=([a-f0-9]+):ok/)[1];
    if (answered) assert.equal(store.filterOutput('1', signal(probe)), '');
    const result = await next;
    assert.equal(result.status, expected.status);
    assert.equal(result.reason, expected.reason);
    await store.close();
  });
}

test('Ctrl+C が無ければ、未読の準備コマンドのあとに何も書き足さない', async () => {
  const store = createAgentLifecycleStore({ listProcesses: noPs, readyTimeoutMs: 20 });
  (await store.prepare('1', 1, store.initialize('1', 1), 10, 'agent', '/bin/bash')).markSetupWritten();
  store.noteInput('1', 'ls\r');
  const written = [];
  await store.prepare('1', 2, store.initialize('1', 2), 10, 'agent', '/bin/bash', { write: (data) => written.push(data) });
  assert.deepEqual(written, []);
  await store.close();
});

test('AI のプロセスを確認できたら起動の確認を返し、確認できなければ返さない', async () => {
  const timers = [];
  let rows = '10 1 10 10 Ss Fri Dec 18 09:00:00 2026\n';
  const store = createAgentLifecycleStore({
    listProcesses: async () => parseProcessTable(rows),
    setTimer: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimer: () => {},
  });
  const token = store.initialize('1', 1);
  await store.prepare('1', 1, token, 10, 'agent', '/bin/zsh');
  assert.equal(await store.waitForStart('1', 1, token, 50), false, '起動コマンドの前');
  await store.activate('1', 1, token);
  const unconfirmed = store.waitForStart('1', 1, token, 1234);
  timers.find((timer) => timer.delay === 1234).callback();
  assert.equal(await unconfirmed, false);
  const cancelled = store.waitForStart('1', 1, token, 1234);
  store.cancelPending('1', 1);
  assert.equal(await cancelled, false);
  await store.close();
});

test('合図に対応するシェルの判定は、シェル名と OS だけで決まる', () => {
  for (const shell of ['/bin/zsh', '/bin/bash', '/usr/local/bin/fish']) assert.equal(supportsPromptHook(shell, 'darwin'), true, shell);
  for (const shell of ['/bin/sh', '/bin/dash', '/usr/bin/pwsh', undefined]) assert.equal(supportsPromptHook(shell, 'darwin'), false, String(shell));
  assert.equal(supportsPromptHook('bash', 'win32'), false);
});

test('入力を押さえない起動回は、キー入力で取りやめず、監視だけを引き継ぐ', () => {
  const runs = createPaneLaunchRuns();
  const pane = {};
  const events = [];
  const run = runs.begin(pane, { suspend: () => events.push('suspend'), launchWritten: () => events.push('written'), abort() {} }, { reserve: false });
  assert.equal(runs.isReserved(pane), false);
  runs.noteInput(pane, 'a');
  assert.equal(run.hasUserInput(), false);
  run.launched('claude', () => true);
  assert.deepEqual(events, ['suspend', 'written']);
});

test('ペインの作成と再起動は、どちらも対応シェルだけ入力を押さえる', () => {
  assert.match(mainSource, /reserve: supportsPromptHook\(shell\),/);
  assert.match(mainSource, /const reservable = supportsPromptHook\(ptyShellExecutables\.get\(request\.termId\)\);/);
  assert.match(mainSource, /reserve: reservable,/);
});

test('入力で取りやめた通知は、起動回につき 1 回だけ出す', () => {
  const runs = createPaneLaunchRuns();
  let notices = 0;
  const run = runs.begin({}, undefined, { onCancelled: () => { notices += 1; } });
  run.cancelledByUser();
  run.cancelledByUser();
  assert.equal(notices, 1);
});

// main.js の案内の定数と通知の関数を取り出し、送った内容と出力の控えを集める。
function loadCancelNotice({ held = false, isTmuxPane = false, destroyed = false, noWindow = false } = {}) {
  const from = mainSource.indexOf('const LAUNCH_CANCELLED_NOTICE');
  const notice = mainSource.slice(from, mainSource.indexOf('// POST /api/restart-agent 全体の期限', from));
  const start = mainSource.indexOf('function notifyLaunchCancelled(');
  const body = mainSource.slice(start, mainSource.indexOf('\n}\n', start) + 2);
  const sent = [];
  const replay = [];
  const pane = { isTmuxPane, write: () => assert.fail('PTY へ書かない') };
  const context = vm.createContext({
    ptys: new Map([['3', pane]]),
    outputReplay: { append: (id, data) => replay.push(data), isHeld: () => held },
    win: noWindow ? null : {
      isDestroyed: () => destroyed,
      webContents: { send: (...args) => { assert.equal(destroyed, false); sent.push(args); } },
    },
  });
  vm.runInContext(`${notice}\n${body}`, context);
  return { sent, replay, notify: (options) => context.notifyLaunchCancelled('3', pane, options) };
}

test('取りやめの案内は、PTY や監視を通さずに画面へ流す', () => {
  const { sent, replay, notify } = loadCancelNotice();
  notify({ engine: 'claude' });
  assert.deepEqual(sent.map(args => args[0]), ['terminal:launch-cancelled', 'terminal:data']);
  assert.equal(sent[1][2], '\r\n[VK Terminals] 起動の準備中に入力があったため、AI の自動起動を取りやめました。AI を使うには、シェルが入力できる状態になってから、残っている文字を消して claude と入力し、Enter キーを押してください。\r\n');
  assert.equal(sent[0][2].resident, false);
  assert.equal(sent[0][2].message, '起動の準備中に入力があったため、AI の自動起動を取りやめました。そのペインで AI を使うには、シェルが入力できる状態になってから、残っている文字を消して claude と入力し、Enter キーを押してください。自動起動で渡す予定だった指示や指定は反映されません。');
  assert.deepEqual(replay, [sent[1][2]]);
});

test('取りやめの案内のコマンド名は、起動する予定だったエンジンに合わせる', () => {
  for (const [engine, command] of [['codex', 'codex'], ['claude', 'claude'], [undefined, 'claude']]) {
    const { sent, notify } = loadCancelNotice();
    notify({ engine });
    assert.match(sent[0][2].message, new RegExp(`残っている文字を消して ${command} と入力し`));
    assert.match(sent[1][2], new RegExp(`残っている文字を消して ${command} と入力し`));
  }
  // 呼び出し元は、起動コマンドを組み立てるのと同じエンジンを渡す。
  assert.match(mainSource, /notifyLaunchCancelled\(id, ptyProcess, \{ engine: resolvedEngine \}\)/);
  assert.match(mainSource, /resident: Boolean\(launchOptions\.residentCommand\), engine: request\.engine \}\)/);
});

test('常駐エージェントの取りやめの案内は、自動で起動し直すことを伝える', () => {
  const { sent, notify } = loadCancelNotice();
  notify({ resident: true, engine: 'codex' });
  assert.equal(sent[0][2].resident, true);
  assert.equal(sent[0][2].message, '起動の準備中に入力があったため、今回の起動を取りやめました。自動で起動し直します。AI の画面が表示されるまで、このエージェントには入力しないでください。');
  assert.match(sent[1][2], /少し待つと自動で起動し直します/);
});

test('画面の復元中や保持役のペインでも、画面の隅の案内は送る', () => {
  for (const isTmuxPane of [false, true]) {
    const { sent, replay, notify } = loadCancelNotice({ held: true, isTmuxPane });
    notify({ engine: 'claude' });
    assert.deepEqual(sent.map(args => args[0]), ['terminal:launch-cancelled']);
    assert.equal(replay.length, isTmuxPane ? 0 : 1);
  }
});

test('ウィンドウが無いときの取りやめは、何も送らず例外も出さない', () => {
  for (const options of [{ noWindow: true }, { destroyed: true }]) {
    const { sent, notify } = loadCancelNotice(options);
    assert.doesNotThrow(() => notify({ engine: 'claude' }));
    assert.deepEqual(sent, []);
  }
});

const appSource = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');

// 画面側の受信処理を取り出し、トーストの呼び出しを集める。
function loadCancelToast(definitions) {
  const start = appSource.indexOf("VKIpc.on('terminal:launch-cancelled'");
  const body = appSource.slice(start, appSource.indexOf('\n});\n', start) + 4);
  const calls = [];
  let receive;
  vm.runInNewContext(body, {
    VKIpc: { on: (channel, handler) => { receive = handler; } },
    getPaneIdBadgeLabel: require('../renderer/paneIdBadge').getPaneIdBadgeLabel,
    residentSidebar: definitions && { definitionForTermId: id => definitions[id] || null },
    showGenericToast: (...args) => calls.push(JSON.parse(JSON.stringify(args))),
  });
  return { calls, receive };
}

test('画面の隅の案内は、ペインの番号か常駐エージェントの名前を添え、閉じるまで残す', () => {
  const options = ['default', { persistent: true, key: 'launch-cancelled' }];
  const named = loadCancelToast({ 7: { name: '<b>見張り</b>' } });
  named.receive('3', { resident: false, message: '本文' });
  named.receive('7', { resident: true, message: '本文' });
  named.receive('8', { resident: true, message: '本文' });
  assert.deepEqual(named.calls, [
    ['ペイン 3：本文', ...options],
    ['常駐エージェント「<b>見張り</b>」：本文', ...options],
    ['常駐エージェント：本文', ...options],
  ]);
  const without = loadCancelToast(null);
  without.receive('7', { resident: true, message: '本文' });
  assert.deepEqual(without.calls, [['常駐エージェント：本文', ...options]]);
  // 名前は HTML として解釈させない。
  assert.match(appSource, /messageEl\.textContent = text;/);
  assert.match(fs.readFileSync(require.resolve('../preload.js'), 'utf8'), /'terminal:launch-cancelled',/);
});

test('初回起動は、合図が来なくても利用者の入力があった時点で取りやめる', async () => {
  const runs = createPaneLaunchRuns();
  const written = [];
  const pane = { pid: 10, write: (data) => written.push(data) };
  let notices = 0;
  let fire;
  let discarded = 0;
  scheduleLaunchCommand({
    ptys: new Map([['1', pane]]), id: '1', ptyProcess: pane, command: 'agent', delayMs: 1,
    setTimer: (callback) => { fire = callback; }, discard: () => { discarded += 1; },
    prepareCommand: async () => ({ status: 'ready', command: 'agent', setupCommand: 'setup', cleanupCommand: 'cleanup', ready: new Promise(() => {}) }),
    beginLaunchRun: () => runs.begin(pane, undefined, { onCancelled: () => { notices += 1; } }),
  });
  fire();
  await turn();
  runs.noteInput(pane, 'l');
  await turn();
  assert.deepEqual(written, ['setup\r']);
  assert.equal(notices, 1);
  assert.equal(discarded, 1);
});

test('本文を書いた送信が終わるまで起動を待ち、その間の新しい送信は受け付けない', async () => {
  const tracker = createExternalSendTracker();
  assert.equal(tracker.whenDone('1'), null);
  const end = tracker.begin('1');
  const unblock = tracker.block('1');
  assert.equal(tracker.begin('1'), null);
  assert.equal(tracker.holdForPaneSend('1'), null);
  assert.equal(tracker.isBlocked('1'), true);
  let done = false;
  tracker.whenDone('1').then(() => { done = true; });
  await turn();
  assert.equal(done, false);
  end();
  await turn();
  assert.equal(done, true);
  unblock();
  assert.equal(typeof tracker.begin('1'), 'function');
});

test('会話の複製は期限を過ぎたら中断し、途中の複製を残さない', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-copy-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sessionsDir = path.join(tmp, 'old', 'sessions');
  const relativeDir = ['2026', '11', '30'];
  fs.mkdirSync(path.join(sessionsDir, ...relativeDir), { recursive: true });
  const filePath = path.join(sessionsDir, ...relativeDir, 'rollout.jsonl');
  fs.writeFileSync(filePath, 'x'.repeat(200000));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  let reads = 0;
  const result = await copyRolloutIntoPolicyHome(
    { sessionsDir, relativeDir, fileName: 'rollout.jsonl', filePath }, home, fs, { isExpired: () => (reads += 1) > 2 },
  );
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(path.join(home, 'sessions', ...relativeDir, 'rollout.jsonl')), false);
});

// POST /api/restart-agent の受け口を取り出して、期限と結果の返し方を確かめる。
const routeStart = mainSource.indexOf("url.pathname === '/api/restart-agent'");
const route = mainSource.slice(routeStart, mainSource.indexOf('// POST /api/', routeStart + 100));

test('本文の受信と停止前の非同期の待ちは、要求の期限で打ち切る', () => {
  assert.match(route, /timeoutMs: deadline\.remaining\(\),/);
  assert.match(route, /onTimeout: \(\) => \{ res\.setHeader\('Connection', 'close'\); replyOutOfTime\(\); \},/);
  assert.match(route, /await deadline\.race\(isExistingDirectory\(request\.cwd\), EXPIRED\)/);
  assert.match(route, /await deadline\.race\(locateResumeConversation\(request, [^\n]+\), EXPIRED\)/);
});

test('新しい AI を起動しなかった再起動は、成功にせず、起動後の状態を確定する前に返す', () => {
  const inUseAt = route.indexOf('launchHomeInUse = true;');
  for (const name of ['RESTART_MOVE_FAILED', 'RESTART_MOVE_UNCONFIRMED', 'RESTART_SHELL_UNREAD', 'RESTART_EXPIRED_AFTER_STOP']) {
    const at = route.indexOf(`stopped === ${name}`);
    assert.ok(at >= 0 && at < inUseAt, name);
  }
  assert.match(route, /failed to change directory; agent was not launched/);
  assert.match(route, /reopenRequired: true/);
});

test('モバイル画面は、AI の起動中で断られた送信に専用の案内を出す', () => {
  const mobile = fs.readFileSync(require.resolve('../renderer/mobile.js'), 'utf8');
  const message = '送信できませんでした。このペインでは AI を起動しているところです。少し待ってから、もう一度送ってください';
  assert.ok(mobile.includes(`var AGENT_LAUNCH_SEND_ERROR_MESSAGE = "${message}";`));
  assert.match(mobile, /body\.error === "agent-launch-in-progress" \? AGENT_LAUNCH_SEND_ERROR_MESSAGE/);
  assert.ok(mainSource.includes(`message: '${message}。'`));
});

// 再起動 API の受け口を、停止と起動の処理だけ差し替えて動かす。
async function callRestartRoute(outcome) {
  let depth = 0;
  let end = mainSource.indexOf('{', routeStart);
  for (; end < mainSource.length; end += 1) {
    if (mainSource[end] === '{') depth += 1;
    else if (mainSource[end] === '}' && --depth === 0) break;
  }
  const block = `if (req.method === 'POST' && ${mainSource.slice(routeStart, end + 1)}`;
  const request = { ok: true, termId: '7', engine: 'claude', expectedGeneration: 1, cwd: '/work' };
  const committed = [];
  const context = {
    isForbiddenOrigin: () => false,
    readJsonBody: (req, res, limit, callback) => { context.pending = callback(JSON.stringify(request)); },
    validateRestartAgentRequest: () => ({ ...request }), isValidEngine: () => true, isValidModelForEngine: () => true,
    validateCodexLaunchOptions: () => true, validateClaudeSettingsPresetForEngine: () => true, isValidConversationId: () => true,
    isExistingDirectory: async () => true, ptys: new Map([['7', { pid: 10 }]]), agentGenerations: new Map([['7', 1]]),
    isProtectedResidentPane: () => false,
    createBoundedSpawnSync: require('../utils/paneLaunchRun').createBoundedSpawnSync,
    resolveCodexLaunchOptions: () => ({ ok: true, options: {}, discard() {} }),
    resolveClaudeSettingsLaunchOptions: (engine, flag, options) => options,
    runGitHubReachabilityGate: async (_policy, { proceed }) => proceed(), githubReachabilityCheck() {},
    ptyShutdownGate: { isPaneCreationBlocked: () => false }, win: { isDestroyed: () => false, webContents: { send() {} } },
    restartAgentOperations: new Map(), RESTART_AGENT_QUEUE_TIMEOUT_MS: 1000,
    buildChangeDirectoryCommand: () => "cd -- '/work'", ptyShellExecutables: new Map([['7', '/bin/zsh']]),
    stagePaneBackgroundWork: () => ({ options: {}, commit: () => committed.push('background'), discard() {} }),
    createPaneAgentLaunch: (id, pane, { beforeWrite }) => { beforeWrite(2, 'token'); return {}; },
    conditionalTerminalInput: { markChanged() {} },
    restartAgentInTerminal: async () => outcome,
    claimPaneRestartSlot: () => ({ slot: null, release() {} }),
    createDeadline: require('../utils/paneLaunchRun').createDeadline, RESTART_AGENT_DEADLINE_MS: 25000,
    RESTART_AGENT_MIN_BEFORE_STOP_MS: 10000, GITHUB_REACHABILITY_TIMEOUT_MS: 10000,
    RESTART_HANDOVER_FAILED: 'handover-failed', RESTART_OUT_OF_TIME: 'out-of-time', RESTART_INPUT_CANCELLED: 'input-cancelled',
    RESTART_EXPIRED_AFTER_STOP: 'expired-after-stop', RESTART_SHELL_UNREAD: 'shell-unread', RESTART_SHELL_NOT_READY: 'shell-not-ready',
    RESTART_MOVE_FAILED: 'move-failed', RESTART_MOVE_UNCONFIRMED: 'move-unconfirmed',
    agentLifecycles: { isCurrent: () => false, initialize() {}, readShellName: async () => null },
    Date, Promise, setTimeout, clearTimeout, console: { error() {}, warn() {}, log() {} }, LOG_PREFIX: 'test',
  };
  const run = vm.runInNewContext(`(function (req, res, url) { ${block} })`, context);
  const reply = {};
  run({ method: 'POST' }, { writeHead: (status) => { reply.status = status; }, end: (body) => { reply.body = JSON.parse(body); } }, { pathname: '/api/restart-agent' });
  await context.pending;
  return { ...reply, committed };
}

for (const [outcome, status, extra] of [
  ['move-failed', 500, { error: 'failed to change directory; agent was not launched' }],
  ['move-unconfirmed', 500, { error: 'could not confirm the directory change; check the pane' }],
  ['shell-unread', 500, { reopenRequired: true }],
  ['expired-after-stop', 504, { error: 'deadline exceeded; agent was not launched' }],
]) {
  test(`再起動 API は ${outcome} を失敗として返し、起動後の状態を確定しない`, async () => {
    const reply = await callRestartRoute(outcome);
    assert.equal(reply.status, status);
    assert.equal(reply.body.stopped, true);
    for (const [key, value] of Object.entries(extra)) assert.equal(reply.body[key], value);
    assert.deepEqual(reply.committed, []);
  });
}
