'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { serverEnvironment, supportsHolderCommands, isSafeSocketPresent, createPaneEnvironmentScript, encodeKeys, decodeOutput, TmuxHolder, readPaneMetadata, writePaneMetadata, stopHolder } = require('../utils/paneHolder');
const { getReadyPatternForEngine } = require('../utils/trustPromptWatcher');

// 画面へ送る内容を受け取る（本体と同じく、復元中は画面へ送る分を保留する）。
function onScreenOutput(pane, callback) {
  pane.onData((data) => { if (!pane.holdScreen(data)) callback(data); });
  pane.onScreen(callback);
}

test('指定した tmux だけを版確認・コマンド・停止に使う', t => {
  const realTmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!realTmux) { t.skip('tmux is unavailable'); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-path-')));
  const fakeDir = path.join(dir, 'fake');
  fs.mkdirSync(fakeDir);
  const log = path.join(dir, 'calls');
  const wrapper = path.join(dir, 'selected-tmux');
  fs.writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realTmux}' "$@"\n`, { mode: 0o700 });
  const wrongTmuxMarker = path.join(dir, 'wrong-tmux');
  fs.writeFileSync(path.join(fakeDir, 'tmux'), `#!/bin/sh\ntouch '${wrongTmuxMarker}'\nexit 99\n`, { mode: 0o700 });
  const env = { HOME: dir, PATH: fakeDir + path.delimiter + (process.env.PATH || ''), VK_TERMINALS_HOLDER_RUN_DIR: dir };
  let holder;
  try {
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux: wrapper });
    holder.command(['list-sessions']);
    holder.disconnect();
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux: wrapper });
    holder.disconnect();
    assert.equal(stopHolder(holder.socket, wrapper, env), true);
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, /-V/);
    assert.match(calls, /list-sessions/);
    assert.match(calls, /kill-server/);
    assert.match(calls, /new-session/);
    assert.match(calls, /-C attach-session/);
    assert.equal(fs.existsSync(wrongTmuxMarker), false);
  } finally {
    try { holder?.disconnect(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('既存保持役への接続確認が false のときは制御接続しない', t => {
  const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!tmux) { t.skip('tmux is unavailable'); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-verify-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  let holder;
  try {
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
    holder.disconnect();
    const calls = [];
    assert.throws(() => new TmuxHolder({ presence: 'absent', env, home: dir, tmux, verifyAttach: info => { calls.push(info); return false; } }), { code: 'HOLDER_VERIFICATION_FAILED' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].stage, 'attach');
    assert.equal(calls[0].socket, holder.socket);
  } finally {
    try { if (holder) stopHolder(holder.socket, tmux, env); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('オプション無しの格納を維持し、メタデータへ触れない', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(renderer, /function stashPane\([^]*?if \(!tree \|\| !Array\.isArray\(tree\.order\)\) return;/);
  // 並びは保持役の有無によらず main へ送り（ウィンドウの作り直し用・issue #649）、メタデータへの保存は main 側で保持役のときだけ行う。
  assert.match(renderer, /function savePaneLayout\(\) \{\s*if \(!tree \|\| !Array\.isArray\(tree\.order\)\) return;/);
  assert.match(main, /function saveHolderLayout\(layout\) \{\s*if \(PANE_HOLDER !== 'tmux' \|\|/);
  assert.doesNotMatch(main, /if \(PANE_HOLDER !== 'tmux'\) clearPreviousPaneMetadata\(\)/);
});

test('終了待ち前に制御クライアントを正常切断する', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const cleanup = main.slice(main.indexOf('async function cleanupPtys()'), main.indexOf('async function checkAndUpdate()'));
  assert.ok(cleanup.indexOf('tmuxHolder.disconnect()') < cleanup.indexOf('await terminateAllPtysAndWaitIncludingExiting('));
  const holder = fs.readFileSync(path.join(__dirname, '..', 'utils', 'paneHolder.js'), 'utf8');
  assert.match(holder, /disconnect\(\) \{[^]*?this\.active = false;[^]*?this\.control\.kill\(\)/);
  assert.match(holder, /controlStopped\(\) \{\s*if \(!this\.active\) return;/);
});

test('保持役が必要とする tmux バージョンを判定する', () => {
  for (const version of ['tmux 3.0', 'tmux 3.3a', 'tmux next-3.4', 'tmux 3.4-rc', 'tmux 3.6-rc2', 'tmux 4.0']) assert.equal(supportsHolderCommands(version), true, version);
  for (const version of ['tmux 2.8', 'tmux 2.9', 'tmux 2.9-rc', 'tmux openbsd-7.6', 'tmux master', 'unknown', 'tmux 3']) assert.equal(supportsHolderCommands(version), false, version);
});

test('古い tmux は保持役の実行ディレクトリを作らずに拒否する', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-version-')));
  try {
    const fakeTmux = path.join(dir, 'tmux');
    const run = path.join(dir, 'run');
    fs.writeFileSync(fakeTmux, '#!/bin/sh\nprintf "tmux 2.9\\n"\n', { mode: 0o700 });
    assert.throws(() => new TmuxHolder({ tmux: fakeTmux, env: { HOME: dir, VK_TERMINALS_HOLDER_RUN_DIR: run }, home: dir }), /tmux 3\.0 or newer is required/);
    assert.equal(fs.existsSync(run), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 本体の接続の状態の部品を、テストの保持役で組み立てる。presence は、残っているサーバーの調べ方の差し替え。
function connectionFor(context, presence = () => 'absent') {
  return require('../utils/paneHolderConnection').createHolderConnection({
    getHolder: () => context.tmuxHolder, setHolder: holder => { context.tmuxHolder = holder; }, create: () => new context.TmuxHolder(), socket: () => '/tmp/holder/tmux.sock',
    holder: { isHolderSocketReady: () => false, serverEnvironment: env => env, recoverHolderSocket: async () => false, holderServerPresence: async () => presence() },
  });
}

test('保持役の初期化失敗後は次のペインで再試行せず、接続停止後は再生成する', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf("    if (tmuxHolder && !tmuxHolder.active) tmuxHolder = null;", source.indexOf('function createTerminalPane('));
  const end = source.indexOf('    if (tmuxHolder) {', start);
  assert.ok(start !== -1 && end > start);
  const attempts = [];
  const warnings = [];
  const context = {
    tmuxHolder: null, PANE_HOLDER: 'tmux',
    TmuxHolder: class { constructor() { attempts.push(1); throw new Error('socket is in use'); } },
    path, RESOURCE_ROOT: '/tmp', process: { env: { VK_TERMINALS_HOLDER_RUN_DIR: '/tmp/holder' } },
    os, LOG_PREFIX: 'test', console: { warn: message => warnings.push(message) },
    holderOptions: () => ({}), holderFailure: () => {}, holderSocketPath: () => '/tmp/holder/tmux.sock',
  };
  context.holderConnection = connectionFor(context);
  const initialize = () => context.holderConnection.whenReady(() => vm.runInNewContext(source.slice(start, end), context));
  await initialize();
  await initialize();
  assert.equal(attempts.length, 1);
  assert.equal(warnings.length, 1);
  assert.equal(context.holderConnection.unavailable, true);
  context.holderConnection = connectionFor(context);
  context.tmuxHolder = { active: false };
  await initialize();
  assert.equal(attempts.length, 2);
  // 起動後の接続の失敗でサーバーの有無を確かめられない場合は、node-pty へ固定せず、次の接続は周期の処理が応答を確かめてから行う。
  context.tmuxHolder = null;
  context.holderConnection = connectionFor(context, () => 'unconfirmed');
  await initialize();
  await initialize();
  assert.equal(attempts.length, 3); // 応答を確かめるまで、次の作成では接続しない
  assert.equal(context.holderConnection.unavailable, false);
});

test('復元で保持役を生成できない場合だけ、次の生成を止める', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('terminal:restore', async (event) => {");
  const end = source.indexOf('  const live = new Map(', start);
  assert.ok(start !== -1 && end > start);
  for (const failure of ['constructor', 'unconfirmed', 'metadata']) {
    let handler;
    const context = {
      ipcMain: { handle: (_name, callback) => { handler = callback; } },
      reattachLivePanes: false, restoreAttempted: false, PANE_HOLDER: 'tmux', SETUP_SHELL: null,
      tmuxHolder: null, RESOURCE_ROOT: '/tmp', path, os, process: { env: {} },
      TmuxHolder: class {
        constructor() {
          if (failure !== 'metadata') throw new Error('tmux unavailable');
          this.socket = '/tmp/holder.sock';
        }
        listPanes() { throw new Error('metadata unavailable'); }
      },
      readPaneMetadata: () => { throw new Error('metadata unavailable'); },
      fallbackHolderMetadata: () => ({ panes: [] }),
      hasRecentHolderMetadata: () => false,
      LOG_PREFIX: 'test', console: { warn: () => {} },
      holderOptions: () => ({}), holderFailure: () => {}, EMBEDDED_OPTIONS: null, holderSocketPath: () => '/tmp/holder/tmux.sock',
    };
    context.holderConnection = connectionFor(context, () => (failure === 'unconfirmed' ? 'unconfirmed' : 'absent'));
    vm.runInNewContext(source.slice(start, end) + '\n});', context);
    await handler();
    assert.equal(context.holderConnection.unavailable, failure === 'constructor', failure);
  }
});

test('作り直す前の履歴取得が終わっても、新しい復元の取得中の状態を進めない（issue #649）', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'utils', 'paneHolder.js'), 'utf8');
  const start = source.indexOf('class PaneAdapter {');
  const end = source.indexOf('class TmuxHolder {', start);
  const context = { EventEmitter: require('node:events').EventEmitter, TextDecoder, encodeKeys, isTerminalQueryReplyOnly: () => false };
  const PaneAdapter = vm.runInNewContext(source.slice(start, end) + '\nPaneAdapter', context);
  const pane = new PaneAdapter({ queueKeys() {} }, '%1', 1, '@1');
  const output = [];
  onScreenOutput(pane, data => output.push(data));
  pane.beginReplay();
  const oldReplay = pane.replay;
  // ウィンドウを作り直し、新しい復元を始めてから古い取得の %end が届く
  pane.beginReplay();
  pane.endCapture(oldReplay);
  assert.equal(pane.replay.phase, 'capturing');
  // 取得中の出力は新しい取得の履歴に含まれるため、ここでは貯めない
  pane.output(Buffer.from('live'));
  assert.equal(pane.replay.outputs.length, 0);
  // 新しい取得の %end で次の段階へ進む
  pane.endCapture(pane.replay);
  assert.equal(pane.replay.phase, 'buffering');
  // 取得の要求は、始めた時点の復元を覚える
  assert.match(source, /const request = \{ paneId, replay: this\.panes\.get\(paneId\)\.replay \?\? null,/);
  assert.match(source, /pane\?\.endCapture\(request\.replay\)/);
  assert.deepEqual(output, []);
});

test('前の復元が終わらないうちに作り直しても、保留していた入力は新しい復元へ引き継ぐ（issue #649）', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'utils', 'paneHolder.js'), 'utf8');
  const start = source.indexOf('class PaneAdapter {');
  const end = source.indexOf('class TmuxHolder {', start);
  const context = { EventEmitter: require('node:events').EventEmitter, TextDecoder, encodeKeys, isTerminalQueryReplyOnly: () => false };
  const PaneAdapter = vm.runInNewContext(source.slice(start, end) + '\nPaneAdapter', context);
  const keys = [];
  const pane = new PaneAdapter({ queueKeys: args => keys.push(args) }, '%1', 1, '@1');
  pane.beginReplay();
  pane.endCapture();
  pane.output(Buffer.from('old live'));
  pane.write('a');
  // 古い復元を終えないまま、作り直した画面の復元を始める
  pane.beginReplay();
  assert.equal(pane.replay.phase, 'capturing');
  assert.equal(pane.replay.outputs.length, 0);
  pane.write('b');
  pane.endCapture();
  pane.finishReplay('history', '');
  // vm の中で作った配列のため、中身で比べる
  assert.equal(JSON.stringify(keys), JSON.stringify([['send-keys', '-t', '%1', '-H', ...encodeKeys('a')], ['send-keys', '-t', '%1', '-H', ...encodeKeys('b')]]));
});

test('画面の準備前は時間が経っても履歴と出力を流さず、入力も保留する', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'utils', 'paneHolder.js'), 'utf8');
  const start = source.indexOf('class PaneAdapter {');
  const end = source.indexOf('class TmuxHolder {', start);
  const timers = [];
  const context = {
    EventEmitter: require('node:events').EventEmitter, TextDecoder, encodeKeys,
    isTerminalQueryReplyOnly: () => false,
    setTimeout: callback => { timers.push(callback); return timers.length; },
    clearTimeout: () => {},
  };
  const PaneAdapter = vm.runInNewContext(source.slice(start, end) + '\nPaneAdapter', context);
  const keys = [];
  const pane = new PaneAdapter({ queueKeys: args => keys.push(args) }, '%1', 1, '@1');
  const output = [];
  onScreenOutput(pane, data => output.push(data));
  pane.beginReplay();
  pane.output(Buffer.from('capture'));
  pane.endCapture();
  pane.output(Buffer.from('live'));
  pane.write('input');
  for (const callback of timers) callback();
  assert.deepEqual(output, []);
  assert.deepEqual(keys, []);
  assert.equal(pane.replay.outputs.join(''), 'live');
  for (let index = 0; index < 10001; index++) pane.output(Buffer.from('x'));
  assert.equal(pane.replay.outputs.length, 10000);
  assert.equal(pane.replay.outputs[0], 'x');
  pane.finishReplay('history', '');
  assert.equal(output.join(''), `history${'x'.repeat(10000)}`);
  assert.equal(keys.length, 1);
});

test('control output の 8 進復号と入力の 16 進符号化', () => {
  assert.deepEqual(decodeOutput('A\\033\\303\\251'), Buffer.from('A\x1bé'));
  assert.deepEqual(encodeKeys('é\r'), ['c3', 'a9', '0d']);
});

test('ready プロンプト検知は直接出力と control output 復号後で同じ', () => {
  for (const [engine, prompt] of [['claude', 'Welcome to Claude'], ['codex', 'OpenAI Codex']]) {
    const escaped = Buffer.from(prompt).reduce((result, byte) => result + `\\${byte.toString(8).padStart(3, '0')}`, '');
    const direct = getReadyPatternForEngine(engine).test(prompt);
    const restored = getReadyPatternForEngine(engine).test(decodeOutput(escaped).toString());
    assert.equal(restored, direct);
    assert.equal(restored, true);
  }
});

test('保持役の環境と一時スクリプトを隔離して検査する', () => {
  assert.deepEqual(serverEnvironment({ HOME: '/tmp', PATH: '/bin', VK915_DUMMY_SECRET: 'secret' }), { HOME: '/tmp', PATH: '/bin' });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-script-')));
  try {
    const script = createPaneEnvironmentScript(dir, { HOME: dir, UID: '123', 'BASH_FUNC_x%%': 'ignored', TRICK: 'a\n"; touch /tmp/never-run #' }, '/bin/sh');
    const body = fs.readFileSync(script, 'utf8');
    assert.match(body.split('\n')[1], /^rm -f -- /);
    assert.doesNotMatch(body, /export UID=/);
    assert.doesNotMatch(body, /BASH_FUNC/);
    assert.match(body, /unset SHLVL/);
    assert.equal(fs.statSync(script).mode & 0o777, 0o600);
    assert.throws(() => createPaneEnvironmentScript(dir, { BAD: 'a\0b' }, '/bin/sh'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ソケットの権限・リンク・型・所有者・長さを検査する', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-unit-')));
  const socket = path.join(dir, 'tmux.sock');
  try {
    assert.equal(isSafeSocketPresent(socket), false);
    fs.chmodSync(dir, 0o755);
    assert.throws(() => isSafeSocketPresent(socket));
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(socket, 'x');
    assert.throws(() => isSafeSocketPresent(socket));
    fs.unlinkSync(socket);
    fs.symlinkSync('/tmp/other', socket);
    assert.throws(() => isSafeSocketPresent(socket));
    assert.throws(() => isSafeSocketPresent(socket, fs, process.getuid() + 1));
    assert.throws(() => isSafeSocketPresent(path.join(dir, 'x'.repeat(105))));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('tmux が見つからなくても実行ディレクトリを作らない', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-missing-')));
  try {
    const run = path.join(dir, 'run');
    assert.throws(() => new TmuxHolder({ tmux: '/nonexistent/vk-terminals-tmux', env: { HOME: dir, VK_TERMINALS_HOLDER_RUN_DIR: run }, home: dir }), { code: 'TMUX_NOT_FOUND' });
    assert.equal(fs.existsSync(run), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// check() が真になるまで待つ。時間切れのエラーには describe() が返す「その時点の状態」を含める。
function waitUntil(check, describe, label, timeoutMs, intervalMs = 20) {
  return new Promise((resolve, reject) => {
    const poll = setInterval(() => {
      if (check()) { clearInterval(poll); clearTimeout(timeout); resolve(); }
    }, intervalMs);
    const timeout = setTimeout(() => {
      clearInterval(poll);
      reject(new Error(`${label} timeout (${timeoutMs}ms). ${describe()}`));
    }, timeoutMs);
  });
}

// 出力が条件を満たすまで待つ。時間切れには届いた出力の末尾を制御文字が読める形で含める。
function waitForOutput(getOutput, predicate, label, timeoutMs, intervalMs = 20) {
  return waitUntil(() => predicate(getOutput()), () => `届いた出力の末尾: ${JSON.stringify(String(getOutput()).slice(-500))}`, label, timeoutMs, intervalMs);
}

test('tmux 実物: 初期サーバーの秘密変数を後続ペインへ渡さず、入力を返す', async t => {
  const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!tmux) { t.skip('tmux is unavailable'); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-integration-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir, VK915_DUMMY_SECRET: 'secret' };
  let holder;
  try {
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
    assert.throws(() => isSafeSocketPresent(holder.socket, fs, process.getuid() + 1));
    const injectedFile = path.join(dir, 'injected');
    const dangerousValue = `a\n"; touch ${injectedFile}; #`;
    const pane = holder.createPane({ shell: '/bin/sh', cwd: dir, env: { HOME: dir, PATH: env.PATH, TERM: 'xterm-256color', TRICK: dangerousValue, UID: '12345' } });
    pane.resize(101, 37);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.match(holder.command(['display-message', '-p', '-t', pane.paneId, '#{window_width}x#{window_height}']), /101x37/);
    let output = '';
    onScreenOutput(pane, data => { output += data; });
    holder.accept(`%output ${pane.paneId} SPL`);
    holder.accept('IT\n');
    assert.match(output, /SPLIT/);
    // 打ち込んだコマンド行は端末にエコーされるため、待つ文字列は「コマンド行には現れず、実行結果にだけ現れる」形で組み立てる（#677）。
    pane.write('printf \'%s_%s\\n\' INPUT OK; if [ -z "$VK915_DUMMY_SECRET" ]; then printf \'%s_%s\\n\' SECRET ABSENT; fi; printf "%s" "$TRICK"; printf \'\\n%s_%s\\n\' VK END\r');
    await waitForOutput(() => output, text => /(^|\n)VK_END\r?\n/.test(text), 'tmux output', 5000);
    assert.match(output, /INPUT_OK/);
    assert.match(output, /SECRET_ABSENT/);
    assert.equal(fs.existsSync(injectedFile), false);
    assert.ok(output.replace(/\r\n/g, '\n').includes(dangerousValue));
    const longInput = 'x'.repeat(2000);
    pane.write(`printf '%s' '${longInput}' | wc -c\r`);
    await waitForOutput(() => output, text => /\r?\n\s*2000\r?\n/.test(text), 'long input', 10000);
    const rawFile = path.join(dir, 'raw-input');
    pane.write(`stty -icanon -echo; cat > '${rawFile}'\r`);
    await waitUntil(() => fs.existsSync(rawFile), () => `rawFile が作られていない: ${rawFile}`, 'raw input cat start', 5000);
    await new Promise(resolve => setTimeout(resolve, 100));
    const rawInput = 'éx'.repeat(12000);
    pane.write(rawInput);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`raw input timeout: ${fs.existsSync(rawFile) ? fs.statSync(rawFile).size : 'missing'}`)), 10000);
      const poll = setInterval(() => {
        if (fs.existsSync(rawFile) && fs.statSync(rawFile).size >= Buffer.byteLength(rawInput)) { clearInterval(poll); clearTimeout(timeout); resolve(); }
      }, 20);
    });
    assert.equal(fs.readFileSync(rawFile, 'utf8'), rawInput);
    const other = holder.createPane({ shell: '/bin/sh', cwd: dir, env: { HOME: dir, PATH: env.PATH } });
    let otherOutput = '';
    onScreenOutput(other, data => { otherOutput += data; });
    const bulk = 'y'.repeat(100 * 1024);
    const bulkStart = performance.now();
    pane.write(bulk);
    other.write('printf \'%s_%s\\n\' OTHER_PANE READY\r');
    await waitForOutput(() => otherOutput, text => /(^|\n)OTHER_PANE_READY\r?\n/.test(text), 'other pane (blocked by bulk input?)', 5000, 10);
    const otherLatency = Math.round(performance.now() - bulkStart);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`100KB input timeout: raw-input size ${fs.statSync(rawFile).size}/${Buffer.byteLength(rawInput) + bulk.length}`)), 10000);
      const poll = setInterval(() => {
        if (fs.statSync(rawFile).size >= Buffer.byteLength(rawInput) + bulk.length) { clearInterval(poll); clearTimeout(timeout); resolve(); }
      }, 10);
    });
    const bulkDuration = Math.round(performance.now() - bulkStart);
    console.log(`100KB input: ${bulkDuration}ms; other pane: ${otherLatency}ms`);
    assert.ok(otherLatency < bulkDuration, 'other pane responds before bulk input completes');
    other.kill();
    pane.write('\x03');
    await new Promise(resolve => setTimeout(resolve, 100));
    pane.write('stty sane\r');
    const exited = new Promise((resolve, reject) => {
      pane.onExit(resolve);
      setTimeout(() => reject(new Error('tmux pane exit notification missing')), 3000).unref();
    });
    pane.write('exit\r');
    await exited;
    holder.close();
    fs.writeFileSync(path.join(dir, 'tmux.lock'), '99999999', { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'pane-123-0123456789abcdef.sh'), 'stale', { mode: 0o600 });
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
    assert.equal(fs.existsSync(path.join(dir, 'tmux.lock')), false);
    assert.equal(fs.existsSync(path.join(dir, 'pane-123-0123456789abcdef.sh')), false);
    assert.ok(holder.active);
    const specialDir = path.join(dir, 'with#;');
    fs.mkdirSync(specialDir);
    const specialValue = 'line1\nline2\'"$`\\;#';
    const special = holder.createPane({ shell: '/bin/sh', cwd: specialDir, env: { HOME: dir, PATH: env.PATH, SPECIAL: specialValue, LARGE: 'z'.repeat(20000) } });
    assert.equal(holder.command(['display-message', '-p', '-t', special.paneId, '#{pane_current_path}']).trim(), specialDir);
    assert.equal(Number(holder.command(['display-message', '-p', '-t', special.paneId, '#{pane_pid}']).trim()), special.pid);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('pane environment script was not removed')), 3000);
      const poll = setInterval(() => {
        if (!fs.readdirSync(dir).some(name => name.startsWith('pane-'))) { clearTimeout(timeout); clearInterval(poll); resolve(); }
      }, 20);
    });
    const valueFile = path.join(dir, 'special-value');
    special.write(`printf '%s' "$SPECIAL" > '${valueFile}'\r`);
    // シェルは先に空ファイルを作ってから書き込むため、存在だけでなく書き込み後のサイズまで待つ。
    const valueSize = () => fs.existsSync(valueFile) ? fs.statSync(valueFile).size : -1;
    await waitUntil(() => valueSize() >= Buffer.byteLength(specialValue), () => `special-value のサイズ ${valueSize()} / 期待 ${Buffer.byteLength(specialValue)}（-1 は未作成）`, 'special environment value', 3000);
    assert.equal(fs.readFileSync(valueFile, 'utf8'), specialValue);
    special.kill();
  } finally {
    if (holder) holder.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('メタデータを 0600 で原子的に保存し、危険なファイルを拒否する', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-meta-')));
  try {
    fs.chmodSync(dir, 0o700);
    const socket = path.join(dir, 'tmux.sock');
    assert.deepEqual(readPaneMetadata(socket), { version: 1, panes: [] });
    writePaneMetadata(socket, { panes: [{ termId: '5', paneId: '%1' }], order: ['pane-5'], stashOrder: [] });
    assert.equal(readPaneMetadata(socket).panes[0].termId, '5');
    assert.deepEqual(readPaneMetadata(socket).order, ['pane-5']);
    const file = path.join(dir, 'panes.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o644);
    assert.throws(() => readPaneMetadata(socket), /unsafe/);
    writePaneMetadata(socket, { panes: [] });
    assert.deepEqual(readPaneMetadata(socket).panes, []);
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(dir, 'target'), file);
    assert.throws(() => readPaneMetadata(socket), /unsafe/);
    fs.unlinkSync(file);
    fs.writeFileSync(file, '{}', { mode: 0o600 });
    fs.linkSync(file, path.join(dir, 'hardlink'));
    assert.throws(() => readPaneMetadata(socket), /unsafe/);
    fs.unlinkSync(path.join(dir, 'hardlink'));
    fs.writeFileSync(file, 'x'.repeat(1024 * 1024 + 1));
    assert.throws(() => readPaneMetadata(socket), /unsafe/);
    fs.chmodSync(dir, 0o755);
    assert.throws(() => readPaneMetadata(socket));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('停止関数は検証済みの専用ソケットのみ -S で指定する', () => {
  assert.equal(stopHolder(''), false);
  assert.equal(stopHolder('/tmp/other.sock'), false);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-stop-')));
  try {
    fs.chmodSync(dir, 0o700);
    assert.equal(stopHolder(path.join(dir, 'tmux.sock')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('接続中のクライアントがいる保持役には再接続しない', t => {
  const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!tmux) { t.skip('tmux is unavailable'); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-client-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  let holder;
  try {
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
    assert.throws(() => new TmuxHolder({ presence: 'absent', env, home: dir, tmux }), /tmux holder socket is in use/);
  } finally {
    try { if (holder) stopHolder(holder.socket, tmux, env); } catch (_) {}
    holder?.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('保持役停止後も別ソケットの tmux サーバーは動く', t => {
  const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!tmux) { t.skip('tmux is unavailable'); return; }
  const { execFileSync } = require('node:child_process');
  const first = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-stop-a-')));
  const second = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-stop-b-')));
  const env = { HOME: first, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: first };
  let holder;
  const otherSocket = path.join(second, 'other.sock');
  try {
    holder = new TmuxHolder({ presence: 'absent', env, home: first, tmux });
    execFileSync(tmux, ['-S', otherSocket, 'new-session', '-d', '-s', 'other'], { env });
    assert.equal(stopHolder(holder.socket, tmux, env), true);
    assert.match(execFileSync(tmux, ['-S', otherSocket, 'list-sessions'], { env, encoding: 'utf8' }), /other/);
  } finally {
    try { execFileSync(tmux, ['-S', otherSocket, 'kill-server'], { env }); } catch (_) {}
    try { holder?.disconnect(); } catch (_) {}
    // 停止した tmux が終わりきる前に片付けると ENOTEMPTY になることがあるため、再試行する
    fs.rmSync(first, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(second, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('tmux 実物: 切断後に同じペインと番号へ再接続する', async t => {
  const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!tmux) { t.skip('tmux is unavailable'); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-reattach-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  let holder;
  try {
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
    const pane = holder.createPane({ shell: '/bin/sh', cwd: dir, env, termId: '7' });
    holder.disconnect();
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
    assert.equal(holder.reattached, true);
    assert.equal(holder.listPanes().find(item => item.paneId === pane.paneId)?.termId, '7');
    const second = holder.createPane({ shell: '/bin/sh', cwd: dir, env, termId: '8' });
    const firstLine = '日本語の履歴';
    const attached = holder.attachPane(holder.listPanes().find(item => item.paneId === pane.paneId));
    const octal = [...Buffer.from(firstLine)].map(byte => `\\${byte.toString(8).padStart(3, '0')}`).join('');
    attached.write(`printf '${octal}\\n'; printf '%s\\n' '%prefix' '%end 1 2 3'\r`);
    second.write(`printf '%s\\n' 'SECOND_ONLY'\r`);
    await new Promise(resolve => setTimeout(resolve, 100));
    holder.attachPane(holder.listPanes().find(item => item.paneId === second.paneId));
    const { MODE_FORMAT, buildInputModeSequence } = require('../utils/paneHolderRestore');
    const { history: firstHistory, modeOutput } = await holder.capturePaneWithMode(pane.paneId, MODE_FORMAT);
    assert.doesNotThrow(() => buildInputModeSequence(modeOutput));
    const secondHistory = await holder.capturePane(second.paneId);
    assert.match(firstHistory, /日本語の履歴/);
    assert.match(firstHistory, /%prefix/);
    assert.match(firstHistory, /%end 1 2 3/);
    assert.doesNotMatch(firstHistory, /SECOND_ONLY/);
    assert.match(secondHistory, /SECOND_ONLY/);
    attached.beginReplay();
    let replayed = '';
    onScreenOutput(attached, data => { replayed += data; });
    attached.write('echo AFTER_REPLAY\r');
    const history = await Promise.race([
      holder.capturePane(pane.paneId),
      new Promise((_, reject) => setTimeout(() => reject(new Error('capture response timeout')), 5000)),
    ]);
    assert.equal(replayed, '');
    attached.finishReplay(history, '');
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('replayed input timeout')), 5000);
      const poll = setInterval(() => {
        if (replayed.includes('AFTER_REPLAY')) { clearTimeout(timeout); clearInterval(poll); resolve(); }
      }, 20);
    });
    const pendingCapture = holder.capturePane(pane.paneId);
    holder.disconnect();
    await assert.rejects(pendingCapture, /disconnected/);

  } finally {
    try { if (holder) stopHolder(holder.socket, tmux, env); } catch (_) {}
    try { holder?.disconnect(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tmux 実物: 画面サイズへ合わせた後の履歴とカーソルを復元する', async t => {
  const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!tmux) { t.skip('tmux is unavailable'); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-restore-size-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  let holder;
  try {
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
    const pane = holder.createPane({ shell: '/bin/sh', cwd: dir, env, termId: '7', cols: 60, rows: 37 });
    pane.write("i=1; while [ $i -le 45 ]; do printf 'line-%s\\n' $i; i=$((i+1)); done; printf 'あいうえお\\n'\r");
    await new Promise(resolve => setTimeout(resolve, 100));
    const { MODE_FORMAT } = require('../utils/paneHolderRestore');
    const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const ready = source.slice(source.indexOf("ipcMain.on('terminal:restore-ready'"), source.indexOf("ipcMain.on('terminal:save-layout'"));
    assert.ok(ready.indexOf("tmuxHolder.command(['resize-window'") < ready.indexOf('capturePaneWithMode('));
    for (const rows of [43, 20]) {
      holder.command(['resize-window', '-t', pane.windowId, '-x', '60', '-y', String(rows)]);
      assert.equal(holder.command(['display-message', '-p', '-t', pane.paneId, '#{pane_height}']).trim(), String(rows));
      const restored = await holder.capturePaneWithMode(pane.paneId, MODE_FORMAT);
      const actual = holder.command(['display-message', '-p', '-t', pane.paneId, '#{cursor_x} #{cursor_y}']).trim();
      const values = restored.modeOutput.match(/ (\d+) (\d+) \|/);
      assert.ok(values);
      assert.equal(`${values[1]} ${values[2]}`, actual);
      assert.match(restored.history, /あいうえお/);
    }
  } finally {
    try { holder?.disconnect(); } catch (_) {}
    try { if (holder) stopHolder(holder.socket, tmux, env); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('確認失敗は fallback に関係なく作成を止め、error は元の理由を通知して保持する', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf('function holderFailure(');
  const end = source.indexOf('const { isHelpDocument', start);
  const block = source.slice(start, end);
  for (const fallback of ['node-pty', 'error']) {
    const notices = [];
    const context = { EMBEDDED_OPTIONS: { paneHolderFallback: fallback, onPaneHolderError: info => notices.push(info) }, console, LOG_PREFIX: 'test' };
    vm.runInNewContext(block, context);
    const verification = Object.assign(new Error('untrusted tmux'), { code: 'HOLDER_VERIFICATION_FAILED' });
    assert.throws(() => vm.runInNewContext('holderFailure(verification, "/tmp/socket")', { ...context, verification }), /untrusted tmux/);
    assert.equal(vm.runInNewContext('holderPaneCreationBlocked.message', context), 'untrusted tmux');
    assert.equal(notices.length, 0);
  }
  const notices = [];
  const context = { EMBEDDED_OPTIONS: { paneHolderFallback: 'error', onPaneHolderError: info => notices.push(info) }, console, LOG_PREFIX: 'test' };
  vm.runInNewContext(block, context);
  const failure = new Error('create failed');
  assert.throws(() => vm.runInNewContext('holderFailure(failure, "/tmp/socket")', { ...context, failure }), /create failed/);
  assert.equal(vm.runInNewContext('holderPaneCreationBlocked.message', context), 'create failed');
  assert.equal(notices[0].reason, 'create failed');
  assert.equal(notices[0].socket, '/tmp/socket');
});

test('作成停止の初回例外と後続例外に原因付きの目印を付ける', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const block = source.slice(source.indexOf('function holderFailure('), source.indexOf('const { isHelpDocument'));
  for (const [fallback, code, expected] of [
    ['error', undefined, 'error'],
    ['node-pty', 'HOLDER_VERIFICATION_FAILED', 'verification'],
    ['error', 'HOLDER_VERIFICATION_FAILED', 'verification'],
  ]) {
    const context = { EMBEDDED_OPTIONS: { paneHolderFallback: fallback }, console, LOG_PREFIX: 'test' };
    vm.runInNewContext(block, context);
    const failure = Object.assign(new Error('failed'), code ? { code } : {});
    assert.throws(() => vm.runInNewContext('holderFailure(failure, "/tmp/socket")', { ...context, failure }), /failed/);
    const first = vm.runInNewContext('holderPaneCreationBlockedError().message', context);
    assert.match(first, new RegExp(`VK_HOLDER_PANE_CREATION_BLOCKED:${expected}:`));
    const later = vm.runInNewContext('holderPaneCreationBlockedError().message', context);
    assert.equal(later, first);
  }
  // 初回失敗でも外側の catch が後片付けを済ませてから目印を付ける。
  const catchBody = source.slice(source.indexOf('  } catch (error) {\n    if (addonPromptFile) addonWidgets.discardPromptArgument(addonPromptFile);\n    discardLaunchHome();\n    clearPaneBackgroundWork(id);\n    throw holderPaneCreationBlocked'), source.indexOf('\n  activatePaneSend();'));
  const cleanup = [];
  const context = {
    addonPromptFile: null,
    holderPaneCreationBlocked: new Error('first failure'),
    holderPaneCreationBlockedError: () => new Error('VK_HOLDER_PANE_CREATION_BLOCKED:error: first failure'),
    discardLaunchHome: () => cleanup.push('launch'),
    clearPaneBackgroundWork: () => cleanup.push('background'),
    id: 'pane',
  };
  assert.throws(() => vm.runInNewContext(`try { throw new Error('first failure'); } ${catchBody.slice(catchBody.indexOf('catch (error)'))}`, context), /VK_HOLDER_PANE_CREATION_BLOCKED:error:/);
  assert.deepEqual(cleanup, ['launch', 'background']);
  const priority = { EMBEDDED_OPTIONS: { paneHolderFallback: 'error' }, console, LOG_PREFIX: 'test' };
  vm.runInNewContext(block, priority);
  const verification = Object.assign(new Error('verification failed'), { code: 'HOLDER_VERIFICATION_FAILED' });
  assert.throws(() => vm.runInNewContext('holderFailure(verification, "/tmp/socket")', { ...priority, verification }));
  const ordinary = new Error('ordinary failed');
  assert.throws(() => vm.runInNewContext('holderFailure(ordinary, "/tmp/socket")', { ...priority, ordinary }));
  assert.match(vm.runInNewContext('holderPaneCreationBlockedError().message', priority), /:verification: verification failed/);
});

test('復元確認は未追跡ペインの採番や書換えより前で、拒否後の作成も止める', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const loop = source.slice(source.indexOf('  for (const identity of live.values())'), source.indexOf('  // 全生存ペインの登録を終えてから復元する。'));
  assert.ok(loop.indexOf('verifyHolder(') < loop.indexOf('chooseUntrackedPaneIdentity('));
  assert.ok(loop.indexOf('verifyHolder(') < loop.indexOf("tmuxHolder.command(['set-option'"));
  assert.match(loop, /rejectedPaneIds\.add\(identity\.paneId\); blockHolderPaneCreation/);
  const creation = source.slice(source.indexOf('function createTerminalPane('), source.indexOf('function createTerminalPane(') + 10000);
  assert.ok(creation.indexOf('if (holderPaneCreationBlocked) throw holderPaneCreationBlockedError()') < creation.indexOf('holderConnection.open()'));
  assert.ok(creation.indexOf('if (holderPaneCreationBlocked) throw holderPaneCreationBlockedError()') < creation.indexOf('pty.spawn(shell'));
});


test('ペイン単位の復元確認失敗は接続せず、警告を返す', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const restore = source.slice(source.indexOf("ipcMain.handle('terminal:restore'"), source.indexOf("ipcMain.on('terminal:restore-abandon'"));
  const saved = restore.slice(restore.indexOf('  for (const saved of metadata.panes)'), restore.indexOf('  const matchedSavedCount'));
  const untracked = restore.slice(restore.indexOf('  for (const identity of live.values())'), restore.indexOf('  // 全生存ペインの登録を終えてから復元する。'));
  for (const loop of [saved, untracked]) {
    assert.ok(loop.indexOf('verifyHolder(') < loop.indexOf('tmuxHolder.attachPane(identity)'));
    assert.match(loop, /holderWarning = true; rejectedPaneIds.add\(identity.paneId\); blockHolderPaneCreation/);
  }
  assert.match(restore, /holderWarning: holderWarning \? EMBEDDED_OPTIONS\?\.paneHolderWarning : null/);
});

test('接続停止後の再生成で確認失敗したら node-pty に進まない', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const create = source.slice(source.indexOf('function createTerminalPane('), source.indexOf("ipcMain.handle('terminal:split'"));
  assert.ok(create.indexOf('if (tmuxHolder && !tmuxHolder.active) tmuxHolder = null;') < create.indexOf('holderConnection.open()'));
  assert.ok(create.indexOf('holderFailure(error, holderSocketPath())') < create.indexOf('if (!ptyProcess) ptyProcess = pty.spawn('));
  const failure = source.slice(source.indexOf('function holderFailure('), source.indexOf('let tmuxHolder ='));
  assert.ok(failure.indexOf("error.code === 'HOLDER_VERIFICATION_FAILED'") < failure.indexOf("paneHolderFallback !== 'error'"));
});


test('作成停止の目印だけを案内へ分類し、通常の失敗は例外のまま扱う', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const classify = ['holderPaneCreationBlockedReason', 'holderPaneCreationMessage'].map(name => renderer.match(new RegExp(`function ${name}\\([^]*?\\n}`))[0]).join('\n');
  const context = { configuredPaneHolderWarning: '確認警告。' };
  vm.runInNewContext(classify, context);
  assert.equal(vm.runInNewContext("holderPaneCreationBlockedReason(new Error('Error invoking remote method: VK_HOLDER_PANE_CREATION_BLOCKED:verification: failed'))", context), 'verification');
  assert.equal(vm.runInNewContext("holderPaneCreationBlockedReason(new Error('VK_HOLDER_PANE_CREATION_BLOCKED:error: failed'))", context), 'error');
  assert.equal(vm.runInNewContext("holderPaneCreationBlockedReason(new Error('ordinary failure'))", context), null);
  assert.equal(vm.runInNewContext("holderPaneCreationMessage('verification')", context), '確認警告。');
  assert.equal(vm.runInNewContext("holderPaneCreationMessage('error')", context), 'ターミナルを保持する仕組みを起動できませんでした。');
  assert.match(main, /if \(holderPaneCreationBlocked\) throw holderPaneCreationBlockedError\(\)/);
  const add = renderer.slice(renderer.indexOf('async function addPane('), renderer.indexOf('async function startSetupPane(', renderer.indexOf('async function addPane(')));
  assert.match(add, /if \(!blockedReason\) throw error;/);
  const initial = renderer.slice(renderer.indexOf('const openAsSetupPane ='), renderer.indexOf('focusedPaneId = paneId;', renderer.indexOf('const openAsSetupPane =')));
  assert.match(initial, /if \(!openAsSetupPane\) throw error;/);
  assert.match(initial, /if \(!holderPaneCreationBlockedReason\(retryError\)\) throw retryError;/);
});

test('持続通知は通常の通知と URL 失敗通知で上書きされない', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const generic = renderer.slice(renderer.indexOf('function showGenericToast('), renderer.indexOf('function openExternalUrlSafe('));
  const toast = { dataset: { persistent: 'true' }, hidden: false, classList: { toggle() { throw new Error('overwritten'); } } };
  const context = { ensureExternalUrlToast: () => toast };
  vm.runInNewContext(generic, context);
  assert.equal(vm.runInNewContext("showGenericToast('ordinary')", context), false);
  assert.equal(toast.dataset.persistent, 'true');
  assert.equal(toast.hidden, false);
  assert.equal(toast.dataset.persistent, 'true');
  assert.equal(toast.hidden, false);
  const failed = renderer.slice(renderer.indexOf('function showExternalUrlOpenFailedToast('), renderer.indexOf('function showGenericToast('));
  vm.runInNewContext(failed, context);
  vm.runInNewContext("showExternalUrlOpenFailedToast('https://example.com')", context);
  assert.equal(toast.dataset.persistent, 'true');
});

test('ダウンロード通知は汎用トーストと独立し、保存ごとに閉じられる', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const notice = renderer.slice(renderer.indexOf('const internalBrowserDownloadNotices = new Map();'), renderer.indexOf('// ─── タブ（issue #644）'));
  assert.match(notice, /internalBrowserDownloadNotices\.get\(key\)/);
  assert.match(notice, /internalBrowserDownloadNotices\.delete\(key\)/);
  assert.match(notice, /status === 'session-closed'/);
  assert.match(notice, /status === 'completed'/);
  assert.match(notice, /internal-browser:show-download/);
  assert.doesNotMatch(notice, /showGenericToast\(/);
});

test('常駐ペインの保護の判定を揃える: 一覧の行は、背景の作業フォルダ・世代・トークンが空の全組み合わせでも崩れず読める', t => {
  const { parseListedPanes, LIST_PANES_FORMAT } = require('../utils/paneHolder');
  const TOKEN = '11111111-1111-4111-8111-111111111111';
  assert.match(LIST_PANES_FORMAT, /#\{@vk_bg_dir\} #\{@vk_agent_generation\} #\{@vk_resident_token\}$/);
  for (const bg of ['', 'background-work-abc123']) for (const generation of ['', '3']) for (const token of ['', TOKEN]) {
    const [pane] = parseListedPanes(`%1 100 @2 7 ${bg} ${generation} ${token}`);
    assert.deepEqual(pane, { paneId: '%1', pid: 100, windowId: '@2', termId: '7',
      backgroundWorkDir: bg || null, agentGeneration: generation ? 3 : null, residentToken: token || null }, JSON.stringify([bg, generation, token]));
  }
  // 無効な形式のトークンは持たないものとして読む。不正な作業フォルダ・世代の行は従来どおり読み飛ばす。
  assert.equal(parseListedPanes(`%1 100 @2 7   not-a-token`)[0].residentToken, null);
  assert.deepEqual(parseListedPanes('%1 100 @2 7 ../x 3 \n%2 101 @3 8   '), [
    { paneId: '%2', pid: 101, windowId: '@3', termId: '8', backgroundWorkDir: null, agentGeneration: null, residentToken: null }]);
  assert.deepEqual(parseListedPanes('%1 100 @2 7 background-work-a 3 \n\nbroken line').length, 1);
});

test('常駐ペインの保護の判定を揃える: attachPane は一覧のトークンを持ち、setResidentToken は設定の成功後だけメモリを更新する', t => {
  const { TmuxHolder } = require('../utils/paneHolder');
  const TOKEN = '11111111-1111-4111-8111-111111111111';
  const holder = Object.create(TmuxHolder.prototype);
  holder.panes = new Map();
  const commands = [];
  let failing = false;
  holder.command = args => { commands.push(args); if (failing) throw new Error('tmux failed'); return ''; };
  const pane = holder.attachPane({ paneId: '%1', pid: 100, windowId: '@2', residentToken: TOKEN });
  assert.equal(pane.residentToken, TOKEN);
  assert.equal(holder.attachPane({ paneId: '%3', pid: 101, windowId: '@4' }).residentToken, null);
  const other = '22222222-2222-4222-8222-222222222222';
  failing = true;
  assert.throws(() => pane.setResidentToken(other), /tmux failed/);
  assert.equal(pane.residentToken, TOKEN);
  failing = false;
  pane.setResidentToken(other);
  assert.equal(pane.residentToken, other);
  assert.deepEqual(commands.at(-1), ['set-option', '-w', '-t', '@2', '@vk_resident_token', other]);
  assert.throws(() => pane.setResidentToken('bad'), /invalid resident token/);
});

test('定義の無い常駐ペインを手放す処理を揃える: setResidentToken(null) は tmux の印とメモリの値を消し、tmux への指示が失敗してもメモリは消す', () => {
  const { TmuxHolder } = require('../utils/paneHolder');
  const TOKEN = '11111111-1111-4111-8111-111111111111';
  const holder = Object.create(TmuxHolder.prototype);
  holder.panes = new Map();
  const commands = [];
  let failing = false;
  holder.command = args => { commands.push(args); if (failing) throw new Error('tmux failed'); return ''; };
  const pane = holder.attachPane({ paneId: '%1', pid: 100, windowId: '@2', residentToken: TOKEN });
  pane.setResidentToken(null);
  assert.equal(pane.residentToken, null);
  assert.deepEqual(commands.at(-1), ['set-option', '-w', '-u', '-t', '@2', '@vk_resident_token']);
  const again = holder.attachPane({ paneId: '%3', pid: 101, windowId: '@4', residentToken: TOKEN });
  failing = true;
  assert.throws(() => again.setResidentToken(null), /tmux failed/);
  assert.equal(again.residentToken, null); // アプリ内では手放したものとして扱う
});

const realTmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => fs.existsSync(file));
// 実物の tmux で保持役を作る。同期の照会（command）と非同期の照会（run）の引数を控え、blind の間は識別情報の欄を空にする。
function observedHolders(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-id-')));
  const env = { HOME: dir, PATH: process.env.PATH, VK_TERMINALS_HOLDER_RUN_DIR: dir };
  const { command, run } = TmuxHolder.prototype;
  const warn = console.warn; console.warn = () => {};
  const seen = { sync: [], async: [], blind: false };
  const hide = args => (seen.blind ? args.map(arg => arg.replaceAll('#{pid} #{start_time}', ' ')) : args);
  TmuxHolder.prototype.command = function (args) { seen.sync.push(args); return command.call(this, hide(args)); };
  TmuxHolder.prototype.run = function (args, options) { seen.async.push(args); return run.call(this, hide(args), options); };
  let holder;
  t.after(() => {
    TmuxHolder.prototype.command = command; TmuxHolder.prototype.run = run; console.warn = warn;
    try { stopHolder(holder.socket, realTmux, env); } catch (_) {}
    try { holder.disconnect(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const connect = async () => {
    if (holder) {
      holder.disconnect();
      // 前の制御クライアントが離れるまで待つ。
      const clients = () => command.call(holder, ['list-clients', '-F', '#{client_pid}']).trim();
      for (let i = 0; i < 250 && clients(); i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(clients(), '');
    }
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux: realTmux });
    return holder;
  };
  const create = (target, termId) => target.createPane({ shell: '/bin/sh', cwd: dir, env: { HOME: dir, PATH: env.PATH, TERM: 'xterm-256color' }, termId });
  const asked = list => list.filter(args => args[0] === 'display-message').length;
  return { seen, connect, create, asked };
}

test('サーバーの識別情報は接続・一覧・作成の応答から控え、単独の照会をしない', { skip: realTmux ? false : 'tmux is unavailable' }, async t => {
  const { seen, connect, create, asked } = observedHolders(t);
  let holder = await connect(); // 新設（new-session の応答）
  const identity = holder.server;
  assert.ok(identity?.pid > 1 && identity.startTime > 0);
  const first = create(holder, '1');
  holder = await connect(); // つなぎ直し（list-sessions の応答）
  assert.equal(holder.reattached, true);
  assert.deepEqual(holder.server, identity);
  holder.server = null;
  holder.attachPane(holder.listPanes().find(pane => pane.paneId === first.paneId)); // 一覧（list-panes の応答）
  assert.deepEqual(holder.server, identity);
  holder.server = null;
  create(holder, '2'); // 作成（new-window の応答）
  assert.deepEqual(holder.server, identity);
  assert.equal(asked(seen.sync) + asked(seen.async), 0);
});

test('サーバーの識別に失敗しても、接続・2ペインの復元・作成・停止の確認で同期の照会は増えず、ペインを無いとは扱わない', { skip: realTmux ? false : 'tmux is unavailable' }, async t => {
  const { seen, connect, create, asked } = observedHolders(t);
  seen.blind = true;
  let holder = await connect();
  create(holder, '1'); create(holder, '2');
  holder = await connect();
  assert.equal(holder.server, null);
  const listed = holder.listPanes().filter(pane => pane.termId);
  assert.equal(listed.length, 2); // 識別できなくても一覧は欠けない
  const panes = listed.map(pane => holder.attachPane(pane));
  create(holder, '3');
  const stops = [holder.hasPane({ paneId: '%999', pid: 1 }), holder.hasPane(panes[0])];
  assert.deepEqual((await Promise.allSettled(stops)).map(result => result.status), ['rejected', 'rejected']); // 「無い」（false）を返さない
  assert.equal(asked(seen.sync), 0);
  assert.equal(asked(seen.async), 1); // 同時の確認は、1件の照会を共有する
  seen.blind = false;
  assert.equal(await holder.hasPane(panes[0]), true);
  assert.notEqual(holder.server, null);
  await holder.killPaneConfirmed(panes[0]);
  assert.equal(asked(seen.sync), 0);
});

test('tmux サーバーの終了は、プロセスが無いと確かめられたときだけ認める', async () => {
  const { serverProcessEnded } = require('../utils/paneHolder');
  assert.equal(await serverProcessEnded({ pid: process.pid, startTime: Math.floor(Date.now() / 1000) }), false);
  const { spawnSync } = require('node:child_process');
  const ended = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(await serverProcessEnded({ pid: ended, startTime: 1 }), true);
  assert.equal(await serverProcessEnded(null), false);
});
