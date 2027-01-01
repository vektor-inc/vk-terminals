'use strict';

// 保持役のペインの画面復元中の、起動の入出力（issue #843）。
// 本体の registerTerminalProcess と、保持役のペイン（PaneAdapter）をそのまま動かす。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { EventEmitter } = require('node:events');
const { createAgentLifecycleStore, parseProcessTable } = require('../utils/agentLifecycle');
const { scheduleLaunchCommand } = require('../utils/delayedLaunch');
const { createPaneLaunchRuns } = require('../utils/paneLaunchRun');
const { attachTrustAutoResponder, getReadyPatternForEngine, skipsAutoInput } = require('../utils/trustPromptWatcher');
const { createTrustPromptGate } = require('../utils/trustPromptGate');

const turn = () => new Promise((resolve) => setImmediate(resolve));

function loadPaneAdapter() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'utils', 'paneHolder.js'), 'utf8');
  const start = source.indexOf('class PaneAdapter {');
  const end = source.indexOf('class TmuxHolder', start);
  const context = vm.createContext({
    EventEmitter, TextDecoder, Buffer, isTerminalQueryReplyOnly: () => false, isValidConversationId: () => true,
    encodeKeys: require('../utils/paneHolder').encodeKeys,
  });
  vm.runInContext(`${source.slice(start, end)}\nthis.PaneAdapter = PaneAdapter;`, context);
  return context.PaneAdapter;
}

// 本体へ登録した保持役のペイン。screen は画面へ送った内容、sent() は端末へ送った内容。
function createRegisteredPane(storeOptions = {}, registerOptions = {}) {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const from = main.indexOf('function registerTerminalProcess(');
  const store = createAgentLifecycleStore({
    listProcesses: async () => parseProcessTable('10 1 10 10 Ss Fri Dec 18 09:00:00 2026 zsh\n'), ...storeOptions,
  });
  const keys = [];
  let onSent = () => {};
  const PaneAdapter = loadPaneAdapter();
  const pane = new PaneAdapter({
    queueKeys: (args) => { keys.push(...args.slice(4)); onSent(); },
    sendControl() {},
    panes: new Map(),
  }, '%1', 10, '@1');
  const screen = [];
  const noop = { initialize() {}, markChanged() {}, capture: () => ({}), noteInput() {}, noteOutput() {}, isHeld: () => false };
  const context = vm.createContext({
    conditionalTerminalInput: noop, silentWriteRefresher: noop, outputReplay: noop, agentLifecycles: store,
    agentGenerations: { initialize() {}, get: () => 1, increment: () => 1 },
    isTerminalQueryReplyOnly: () => false, isTerminalFocusNotificationOnly: () => false,
    ptys: new Map(), ptyShellExecutables: new Map(),
    win: { isDestroyed: () => false, webContents: { send: (channel, id, data) => { if (channel === 'terminal:data') screen.push(data); } } },
  });
  vm.runInContext(main.slice(from, main.indexOf('\n}\n', from) + 2), context);
  context.registerTerminalProcess('1', pane, '/bin/zsh', { hasAgent: false, ...registerOptions });
  const sent = () => Buffer.from(keys.join(''), 'hex').toString('utf8');
  return { pane, store, screen, sent, output: (text) => pane.output(Buffer.from(text)), onSent: (callback) => { onSent = callback; } };
}

// 起動の予約を進め、準備コマンドを書いた時点で復元を始める。合図は復元中に届ける。
async function launchDuringReplay({ readyTimeoutMs, answerAfterMs = 0 } = {}) {
  const terminal = createRegisteredPane(readyTimeoutMs ? { readyTimeoutMs } : {});
  const { pane, store, sent } = terminal;
  const token = store.initialize('1', 1);
  const runs = createPaneLaunchRuns();
  const timers = [];
  const events = [];
  terminal.onSent(() => {
    if (!pane.replay && sent().includes('VKAgentLifecycleReady=')) pane.beginReplay();
  });
  scheduleLaunchCommand({
    ptys: new Map([['1', pane]]), id: '1', ptyProcess: pane, command: 'agent-command', delayMs: 0, discard: () => events.push('discard'),
    setTimer: (callback) => { timers.push(callback); },
    prepareCommand: (command) => store.prepare('1', 1, token, 10, command, '/bin/zsh'),
    activateCommand: () => store.activate('1', 1, token),
    beginLaunchRun: () => runs.begin(pane),
    onShellNotReady: () => events.push('not-ready'),
    onWriteSuccess: () => events.push('written'),
  });
  timers.shift()();
  for (let i = 0; i < 20 && !pane.replay; i++) await turn();
  assert.notEqual(pane.replay, null);
  await new Promise((resolve) => { setTimeout(resolve, answerAfterMs); });
  const marker = sent().match(/VKAgentLifecycleReady=([a-f0-9]+):ok/)[1];
  terminal.output(`\x1b]1337;VKAgentLifecycleReady=${marker}:ok\x07`);
  for (let i = 0; i < 20 && !events.length; i++) await turn();
  return { ...terminal, events };
}

const count = (text, part) => text.split(part).length - 1;

test('準備の行を書いた直後に画面の復元が始まっても、合図を受け取り、起動コマンドを 1 回だけ送る（#843）', async () => {
  const terminal = await launchDuringReplay();
  assert.deepEqual(terminal.events, ['written']);
  assert.equal(count(terminal.sent(), 'agent-command\r'), 1);
  assert.notEqual(terminal.pane.replay, null);
  terminal.pane.finishReplay('history', '');
  assert.equal(count(terminal.sent(), 'agent-command\r'), 1);
  assert.deepEqual(terminal.screen, ['history']);
  await terminal.store.close();
});

test('画面の復元が準備の上限より長く続いても、起動は成功する（#843）', async () => {
  // 上限 300 ミリ秒の準備を、復元を終えないまま進める。
  const terminal = await launchDuringReplay({ readyTimeoutMs: 300 });
  await new Promise((resolve) => { setTimeout(resolve, 400); });
  assert.deepEqual(terminal.events, ['written']);
  assert.equal(count(terminal.sent(), 'agent-command\r'), 1);
  await terminal.store.close();
});

test('履歴の取得に失敗しても、復元中に届いた出力は、取得中の分も後の分も順に画面へ出る（#843）', () => {
  const { pane, output, screen } = createRegisteredPane();
  pane.beginReplay();
  output('during-capture ');
  pane.endCapture();
  // 取得の失敗では、取得中の分を残したまま復元を終える。
  pane.replay.captured = ['during-capture '];
  output('after-capture');
  assert.deepEqual(screen, []);
  pane.finishReplay('', '');
  assert.deepEqual(screen.filter(Boolean), ['during-capture ', 'after-capture']);
});

for (const [label, send, watched] of [
  ['復元した内容', (terminal) => { terminal.pane.beginReplay(); terminal.pane.finishReplay('Do you trust the files in this folder?\r\n❯ 1. Yes, I trust this folder\r\n  2. No, exit\r\n', ''); }, false],
  ['復元中に届いた出力', (terminal) => { terminal.pane.beginReplay(); terminal.output('Do you trust the files in this folder?\r\n❯ 1. Yes, I trust this folder\r\n  2. No, exit\r\n'); terminal.pane.finishReplay('', ''); }, true],
  ['届いた出力', (terminal) => { terminal.output('Do you trust the files in this folder?\r\n❯ 1. Yes, I trust this folder\r\n  2. No, exit\r\n'); }, true],
]) {
  test(`${watched ? `${label}は監視にも渡す` : `${label}は画面の表示だけに使う`}（#843）`, () => {
    const terminal = createRegisteredPane();
    const logs = [];
    const responder = attachTrustAutoResponder(terminal.pane, { spawnTime: performance.now(), engine: 'claude', log: (message) => logs.push(message) });
    send(terminal);
    assert.equal(logs.some((message) => message.includes('trust prompt')), watched);
    responder.dispose();
  });
}

test('起動の行は、保留していた入力を順番どおりに 1 回だけ先に送ってから送る（#843）', () => {
  const { pane, sent } = createRegisteredPane();
  pane.beginReplay();
  pane.write('first ');
  pane.write('second ');
  assert.equal(sent(), '');
  pane.write('launch\r', { launch: true });
  assert.equal(sent(), 'first second launch\r');
  pane.write('third');
  assert.equal(sent(), 'first second launch\r');
  pane.finishReplay('', '');
  assert.equal(sent(), 'first second launch\rthird');
});

for (const [label, reserve, input, interrupted] of [
  ['利用者の入力', true, 'ls', true],
  ['端末の応答と通知', true, '\x1b[I', false],
  ['入力を押さえない起動回', false, 'ls', false],
]) {
  test(`起動回の開始で、保留していた入力を送って数える: ${label}（#843）`, () => {
    const { pane, sent } = createRegisteredPane();
    pane.beginReplay();
    pane.write(input);
    const run = createPaneLaunchRuns().begin(pane, undefined, { reserve });
    assert.equal(sent(), input);
    assert.equal(run.hasUserInput(), interrupted);
    pane.finishReplay('', '');
    assert.equal(sent(), input);
  });
}

test('再起動と起動の処理が書く行は、すべて復元中も保留しない指定にする（#843）', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const restart = main.slice(main.indexOf('async function restartAgentInTerminal('), main.indexOf('function startHttpApi'));
  const delayed = fs.readFileSync(path.join(__dirname, '..', 'utils', 'delayedLaunch.js'), 'utf8');
  for (const source of [restart, delayed]) {
    const writes = source.match(/ptyProcess\.write\(.*\);/g);
    assert.ok(writes.length >= 4);
    assert.deepEqual(writes.filter((line) => !line.includes('{ launch: true }')), []);
  }
});

const TRUST_SCREEN = 'Do you trust the files in this folder?\r\n❯ 1. Yes, I trust this folder\r\n  2. No, exit\r\n';
const READY_SCREEN = '? for shortcuts';

// ペイン作成時の監視を main.js から取り出し、登録した保持役のペインで動かす。タイマーは手で進める。
function createCreationWatchedPane(launchOptions, clock = performance) {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const from = main.indexOf('    const stopWatchingIfDone = ');
  const source = main.slice(from, main.indexOf('    // restartAgentInTerminal が同じ pty へ来た場合', from));
  let watcher = null;
  const terminal = createRegisteredPane({}, { getPromptWatcher: () => watcher });
  const gates = new Map();
  const timers = [];
  const context = vm.createContext({
    ptys: new Map([['1', terminal.pane]]), id: '1', ptyProcess: terminal.pane, paneLaunchGates: gates, isFirstTerminal: true,
    config: { initialCommand: 'hello' }, resolvedEngine: 'claude', work: null, WATCH_TIMEOUT_MS: 10000,
    trustGate: createTrustPromptGate({ spawnTime: clock.now() }),
    getReadyPatternForEngine, skipsAutoInput, stripAnsiForPattern: (data) => data, performance: clock, LOG_PREFIX: 'test', console: { log() {}, warn() {} },
    setTimeout: (callback) => { timers.push(callback); return timers.length; },
    clearTimeout: (timer) => { timers[timer - 1] = null; },
  });
  vm.runInContext(`
    let sent = false, initialCommandGaveUp = false, initialCommandAborted = false, initialCommandConfirming = false, initialCommandDropped = false, agentLaunchWritten = false, observingLaunch = false;
    let watchedEngine = resolvedEngine, readyPattern = getReadyPatternForEngine(resolvedEngine), isWatchedLaunchCurrent = () => true;
    let isRestartWatch = false, confirmWatchedForeground = null, buffer = '', recentChunks = [], promptWatcher = null, promptWatcherTimeoutId = null;
    ${source}
    globalThis.emit = (data) => promptWatcher && promptWatcher(data);
  `, context);
  watcher = (data) => context.emit(data);
  gates.get('1').launchWritten('claude', () => true, launchOptions);
  const fireTimers = () => timers.splice(0, timers.length).forEach((callback) => callback?.());
  return { ...terminal, fireTimers, gate: gates.get('1') };
}

// 再起動後の監視を、登録した保持役のペインへ取り付ける。
function createRestartWatchedPane() {
  const terminal = createRegisteredPane();
  const responder = attachTrustAutoResponder(terminal.pane, { spawnTime: performance.now(), engine: 'claude' });
  return { ...terminal, responder };
}

for (const [label, create, screenText, input] of [
  ['作成時の信頼確認への Enter', createCreationWatchedPane, TRUST_SCREEN, '\r'],
  ['再起動時の信頼確認への Enter', createRestartWatchedPane, TRUST_SCREEN, '\r'],
  ['初期指示', createCreationWatchedPane, READY_SCREEN, 'hello\r'],
]) {
  test(`${label}は、画面の復元中は送らず、復元の後にも送らない（#843）`, () => {
    const terminal = create();
    terminal.pane.beginReplay();
    terminal.output(screenText);
    assert.equal(terminal.sent(), '');
    terminal.pane.finishReplay('', '');
    terminal.output(' ');
    assert.equal(terminal.sent(), '');
    terminal.responder?.dispose();
  });

  test(`${label}は、復元中でなければ送る（#843）`, () => {
    const terminal = create();
    terminal.output(screenText);
    assert.equal(terminal.sent(), input);
    terminal.responder?.dispose();
  });

  test(`${label}は、復元中に保留した入力と、分けて届く本文と Enter の間に混ざらない（#843）`, () => {
    const terminal = create();
    terminal.pane.beginReplay();
    terminal.pane.write('first ');
    terminal.pane.write('body');
    terminal.output(screenText);
    terminal.pane.write('\r');
    terminal.pane.finishReplay('', '');
    assert.equal(terminal.sent(), 'first body\r');
    terminal.responder?.dispose();
  });
}

test('作成時の信頼確認への Enter を復元中に送らなかった後は、時間切れで初期指示を送らず、新しい ready で 1 回だけ送る（#843）', () => {
  const terminal = createCreationWatchedPane();
  terminal.pane.beginReplay();
  terminal.output(TRUST_SCREEN);
  terminal.pane.finishReplay('', '');
  terminal.fireTimers();
  assert.equal(terminal.sent(), '');
  terminal.output(READY_SCREEN);
  terminal.output(READY_SCREEN);
  assert.equal(terminal.sent(), 'hello\r');
});

for (const [label, trigger] of [
  ['ready の検知', (terminal) => terminal.output(READY_SCREEN)],
  ['時間切れ', (terminal) => terminal.fireTimers()],
]) {
  test(`${label}の初期指示を復元中に送らなかった後は、新しい ready で 1 回だけ送る（#843）`, () => {
    const terminal = createCreationWatchedPane();
    terminal.pane.beginReplay();
    trigger(terminal);
    terminal.pane.finishReplay('', '');
    terminal.output(' ');
    terminal.fireTimers();
    assert.equal(terminal.sent(), '');
    terminal.output(READY_SCREEN);
    terminal.output(READY_SCREEN);
    assert.equal(terminal.sent(), 'hello\r');
  });
}

test('前景の確認を待つ間に画面の復元が始まった場合は、初期指示を送らず、復元の後の新しい ready で送る（#843）', async () => {
  const answers = [];
  const terminal = createCreationWatchedPane({ restart: true, confirmForeground: () => new Promise((resolve) => answers.push(resolve)) });
  terminal.output(READY_SCREEN);
  terminal.pane.beginReplay();
  answers.shift()(true);
  await turn();
  assert.equal(terminal.sent(), '');
  terminal.pane.finishReplay('', '');
  terminal.output(' ');
  assert.equal(answers.length, 0);
  terminal.output(READY_SCREEN);
  answers.shift()(true);
  await turn();
  assert.equal(terminal.sent(), 'hello\r');
});

// 前景の確認の返事を手で返す、再起動した起動の指定。
function restartLaunch() {
  const answers = [];
  return { answers, options: { restart: true, confirmForeground: () => new Promise((resolve, reject) => answers.push({ resolve, reject })) } };
}

test('復元中に見送り、ready の猶予が切れてから再起動した場合も、確認中の復元の後の新しい ready で 1 回だけ送る（#843）', async () => {
  let now = 0;
  const terminal = createCreationWatchedPane(undefined, { now: () => now });
  terminal.pane.beginReplay();
  terminal.output(READY_SCREEN);
  terminal.pane.finishReplay('', '');
  now += 5000;
  const { answers, options } = restartLaunch();
  terminal.gate.suspend();
  terminal.gate.launchWritten('claude', () => true, options);
  terminal.output(READY_SCREEN);
  terminal.pane.beginReplay();
  answers.shift().resolve(true);
  await turn();
  assert.equal(terminal.sent(), '');
  terminal.pane.finishReplay('', '');
  terminal.output(READY_SCREEN);
  answers.shift().resolve(true);
  await turn();
  terminal.output(READY_SCREEN);
  assert.equal(answers.length, 0);
  assert.equal(terminal.sent(), 'hello\r');
});

test('前景の確認中に ready や信頼確認の画面が重ねて届き、タイマーが進んでも、確認は 1 回で 1 回だけ送る（#843）', async () => {
  const { answers, options } = restartLaunch();
  const terminal = createCreationWatchedPane(options);
  terminal.output(READY_SCREEN);
  terminal.output(READY_SCREEN);
  terminal.output(TRUST_SCREEN);
  terminal.fireTimers();
  terminal.output(READY_SCREEN);
  assert.equal(answers.length, 1);
  answers.shift().resolve(true);
  await turn();
  terminal.output(READY_SCREEN);
  assert.equal(answers.length, 0);
  assert.equal(terminal.sent().split('hello\r').length - 1, 1);
});

for (const [label, finish] of [
  ['前景でない', ({ answer }) => answer.resolve(false)],
  ['確認に失敗した', ({ answer }) => answer.reject(new Error('unknown'))],
  ['中止された', ({ answer, gate }) => { gate.abort(); answer.resolve(true); }],
  ['起動回が替わった', ({ answer, gate, options }) => { gate.suspend(); gate.launchWritten('claude', () => true, options); answer.resolve(true); }],
]) {
  test(`前景の確認の結果が「${label}」の場合は送らず、後の ready でも確認し直さない（#843）`, async () => {
    const { answers, options } = restartLaunch();
    const terminal = createCreationWatchedPane(options);
    terminal.output(READY_SCREEN);
    finish({ answer: answers.shift(), gate: terminal.gate, options });
    await turn();
    terminal.output(READY_SCREEN);
    assert.equal(answers.length, 0);
    assert.equal(terminal.sent(), '');
  });
}

// 再起動した起動の警告タイマーが切れた状態の監視を作る。時刻は手で進める。
function createTimedOutRestartPane() {
  const clock = { time: 0, now: () => clock.time };
  const { answers, options } = restartLaunch();
  const terminal = createCreationWatchedPane(options, clock);
  return { ...terminal, clock, answers, options };
}

async function confirmReady(terminal) {
  terminal.output(READY_SCREEN);
  terminal.answers.shift()?.resolve(true);
  await turn();
}

test('警告の後に届いた ready の確認中に復元が始まり、時間窓が閉じても、復元の後の新しい ready で 1 回だけ送る（#843）', async () => {
  const terminal = createTimedOutRestartPane();
  terminal.fireTimers();
  terminal.output(READY_SCREEN);
  terminal.pane.beginReplay();
  terminal.clock.time = 31000;
  terminal.answers.shift().resolve(true);
  await turn();
  assert.equal(terminal.sent(), '');
  terminal.pane.finishReplay('', '');
  await confirmReady(terminal);
  await confirmReady(terminal);
  assert.equal(terminal.sent(), 'hello\r');
});

for (const restoring of [false, true]) {
  test(`警告の後に信頼確認の画面が出た場合は、時間窓が閉じた後の ready で 1 回だけ送る${restoring ? '（画面の復元中）' : ''}（#843）`, async () => {
    const terminal = createTimedOutRestartPane();
    terminal.fireTimers();
    if (restoring) terminal.pane.beginReplay();
    terminal.output(TRUST_SCREEN);
    if (restoring) terminal.pane.finishReplay('', '');
    terminal.clock.time = 31000;
    terminal.output(' ');
    await confirmReady(terminal);
    await confirmReady(terminal);
    assert.equal(terminal.sent().split('hello\r').length - 1, 1);
  });
}

test('警告で監視を外した後にもう一度再起動した場合は、その起動の ready で 1 回だけ送る（#843）', async () => {
  const terminal = createTimedOutRestartPane();
  terminal.clock.time = 31000;
  terminal.fireTimers();
  terminal.gate.suspend();
  terminal.gate.observe();
  terminal.output(READY_SCREEN);
  terminal.gate.launchWritten('claude', () => true, terminal.options);
  terminal.answers.shift().resolve(true);
  await turn();
  await confirmReady(terminal);
  assert.equal(terminal.sent(), 'hello\r');
});
