'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { withoutResidentCredentials } = require('../utils/residentWorkPaneLaunch');
const { writePromptArgument, discardPromptArgument } = require('../utils/addonWidgets');

test('依頼文をコマンドやオプションとして解釈せず、改行・引用・先頭の記号も一つの引数として渡す', () => {
  for (const text of ['-option', '/command', '!command', '引用 "\'\n$(echo injected) `echo injected`']) {
    const prompt = writePromptArgument(text);
    try {
      const output = execFileSync('/bin/sh', ['-c', `set ${prompt.argument}; printf '%s' "$1"`], { encoding: 'utf8' });
      assert.equal(output, text);
    } finally { discardPromptArgument(prompt.file); }
  }
});
test('通常の環境は保ち、常駐専用の資格情報・アクセス先を作業に継承しない', () => {
  assert.deepEqual(withoutResidentCredentials({ PATH: '/bin', HOME: '/tmp', VK_TERMINALS_RESIDENT_ID: 'secret', VK_RESIDENT_TOKEN: 'secret', RESIDENT_ACCESS: 'secret', VK_TERMINALS_MCP: 'secret' }), { PATH: '/bin', HOME: '/tmp' });
});

test('番号が別の PTY に再利用されたら保存した作業ペインを指さない。保持役の再接続では実体を照合する', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const old = { pid: 1, paneId: '%1' }, entry = { pane: '7', key: 'old', holder: '%1', holderPid: 1, holderStart: 'old-start' };
  const context = vm.createContext({ ptys: new Map([['7', old]]), workPaneMarks: new Map([['7', { entry, pty: old }]]), residentWorkPanes: { entries: () => [entry] }, processStartTime: () => 'old-start' });
  vm.runInContext(source.match(/function workPaneMark\(id\) \{[^]*?\n}/)[0], context);
  assert.equal(context.workPaneMark('7'), entry);
  context.ptys.set('7', { pid: 2, paneId: '%1' }); assert.equal(context.workPaneMark('7'), undefined);
  context.ptys.set('7', { ...old }); assert.equal(context.workPaneMark('7'), entry);
});

for (const engine of ['claude', 'codex']) test(`${engine}: 作成時と再起動時の実際の監視で信頼の確認を自動承認しない`, () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const written = [];
  const context = vm.createContext({
    work: {}, noClaude: false, id: '7', resolvedEngine: engine, spawnTime: 0, performance: { now: () => 10 },
    getReadyPatternForEngine: require('../utils/trustPromptWatcher').getReadyPatternForEngine,
    createTrustPromptGate: require('../utils/trustPromptGate').createTrustPromptGate,
    RESOLVED_TRUST_WINDOW_MS: 10000, RESOLVED_READY_GRACE_MS: 1000, isFirstTerminal: false, taskPolicyLaunch: false,
    ptyProcess: { write: value => written.push(value) }, ptys: new Map([['7', {}]]), paneCreationTrustWatchers: new Map(), paneLaunchGates: new Map(),
    stripAnsiForPattern: text => text, shellReady: null, clearTimeout() {}, console: { log() {}, warn() {} }, LOG_PREFIX: 'test',
  });
  const start = source.indexOf('  let promptWatcher = null;', source.indexOf('function createTerminalPane'));
  const end = source.indexOf('  let setupInput = null;', start);
  vm.runInContext(source.slice(start, end), context);
  vm.runInContext("paneLaunchGates.get('7').launchWritten()", context);
  vm.runInContext('promptWatcher("Do you trust the files in this folder?\\nYes, I trust this folder")', context);
  assert.deepEqual(written, []);
  // 起動し直し・会話の引き継ぎも同じ main の分岐を通り、自動承認の監視を付けない。
  let attached = false;
  Object.assign(context, { request: { termId: '7', engine }, workPaneMark: () => ({ key: 'work' }), attachTrustAutoResponder: () => { attached = true; }, restartTrustResponders: new Map() });
  const restart = source.indexOf('  const restartSpawnTime = performance.now();');
  vm.runInContext(source.slice(restart, source.indexOf('  // cwd は', restart)), context);
  assert.equal(attached, false);
});

test('作業の題名を CLI/API が上書きせず、HTML を文字として描画する', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const { JSDOM } = require('jsdom');
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const document = new JSDOM('<div id="title"></div>').window.document;
  const context = vm.createContext({ document, taskTitleRenderTracker: { shouldRender: () => true } });
  for (const name of ['getDisplayTitle', 'getDisplayUrl', 'renderTaskTitleContent']) vm.runInContext(source.match(new RegExp(`function ${name}\\([^]*?\\n}`))[0], context);
  const pane = { workTitle: '名前の依頼：<img src=x onerror=alert(1)>', apiTitle: '上書き', taskTitle: 'CLI', apiUrl: 'https://example.com' };
  const title = document.getElementById('title');
  context.renderTaskTitleContent(title, context.getDisplayTitle(pane), context.getDisplayUrl(pane), '');
  assert.equal(title.textContent, pane.workTitle); assert.equal(title.children.length, 0);
});

test('日本語変換中には作業ペイン追加で描画せず、変換後も同じ入力先へ戻す', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const handlers = {}, calls = [], saved = {};
  const context = vm.createContext({ document: { addEventListener: (name, handler) => { handlers[name] = handler; } }, setTimeout: fn => fn(), captureRenderFocus: () => saved, render: () => calls.push('render'), restoreFocusAfterRender: (focus, options) => { assert.equal(focus, saved); assert.equal(options.userInitiated, false); calls.push('restored'); } });
  const start = source.indexOf('let workPaneCompositionActive');
  vm.runInContext(source.slice(start, source.indexOf('async function addPane', start)), context);
  handlers.compositionstart(); context.renderWorkPaneAddition(); context.renderWorkPaneAddition(); assert.deepEqual(calls, []);
  handlers.compositionend(); assert.deepEqual(calls, ['render', 'restored']);
});

test('本体の作業ペイン状態は画面のペイン番号とtermIdが違っても照合する', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const context = vm.createContext({ residentPaneWatchStates: { 'pane-99': { termId: '7', displayStatus: 'waiting' } } });
  const callback = vm.runInContext(`(${source.match(/paneState: (entry => [^\n]+),/)[1]})`, context);
  assert.equal(callback({ pane: '7' }).displayStatus, 'waiting');
  const preload = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8');
  assert.match(preload, /'resident-room:work-panes-changed'/);
});

test('保持役が利用不能なら復元完了として枠を解放しない', async () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('terminal:restore', async (event) => {");
  const end = source.indexOf("ipcMain.on('terminal:restore-abandon'", start);
  for (const [holder, unavailable, expected] of [['tmux', true, 0], ['none', false, 1]]) {
    let completed = 0, restore;
    const context = vm.createContext({ ipcMain: { handle: (_name, fn) => { restore = fn; } }, reattachLivePanes: false, SETUP_SHELL: false, restoreAttempted: false,
      PANE_HOLDER: holder, holderConnection: { unavailable }, residentWorkPanes: { finishRestoration: () => completed++ } });
    vm.runInContext(source.slice(start, end), context);
    await restore({}); assert.equal(completed, expected);
  }
});

test('作業ペインは非対応シェルをペイン作成前に拒否する', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const start = source.indexOf('  if (work && !launchAttempts.isSupportedLaunchShell(shell))');
  assert.ok(start > 0);
  const code = source.slice(start, source.indexOf("  const id = String(nextId++);", start));
  assert.throws(() => vm.runInNewContext(code, { work: {}, shell: '/bin/tcsh', launchAttempts: require('../utils/launchAttempts') }), /unsupported-shell/);
});

test('作業ペインの表示は送信元を確認してから照合する', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8'); let handle;
  vm.runInNewContext(source.slice(source.indexOf("ipcMain.handle('resident-room:show-work-pane'")), {
    ipcMain: { handle: (_name, fn) => { handle = fn; } },
    assertResidentDefinitionSender: () => { throw Error('sender rejected'); },
  });
  assert.throws(() => handle({}, 'key'), /sender rejected/);
});
test('作業フォルダを利用できなければ作成を中止する', () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const start = source.indexOf('  if (!cwdUsable) {', source.indexOf('function createTerminalPane'));
  const end = source.indexOf('\n  // 使い方ガイドは', start);
  assert.throws(() => vm.runInNewContext(source.slice(start, end), { cwdUsable: false, addonOpenPane: null, setupLaunch: false, setupShellLaunch: false, guideLaunch: false, launchAttempt: null, work: {} }), /Pane directory does not exist/);
});
