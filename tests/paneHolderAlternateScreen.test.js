'use strict';
// 代替画面で動くアプリ（Claude Code の全画面表示など）の画面の復元（issue #691）。
// tmux の履歴（capture-pane -S -）は、代替画面の裏にある通常画面の履歴を先頭に含む。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { encodeKeys, TmuxHolder, stopHolder } = require('../utils/paneHolder');
const { buildInputModeSequence, resolveReplaySize } = require('../utils/paneHolderRestore');

function loadPaneAdapter() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'utils', 'paneHolder.js'), 'utf8');
  const start = source.indexOf('class PaneAdapter {');
  const end = source.indexOf('class TmuxHolder {', start);
  const context = { EventEmitter: require('node:events').EventEmitter, TextDecoder, encodeKeys, isTerminalQueryReplyOnly: () => false };
  return vm.runInNewContext(source.slice(start, end) + '\nPaneAdapter', context);
}

// 復元で画面へ流す文字列を、実物の xterm.js へ書き込んだ結果を返す。
function replayIntoXterm({ cols, rows, history, screen, modeOutput }) {
  const { Terminal } = require('@xterm/xterm');
  const PaneAdapter = loadPaneAdapter();
  const pane = new PaneAdapter({ queueKeys() {} }, '%1', 1, '@1');
  let sent = '';
  pane.onData(data => { sent += data; });
  pane.beginReplay();
  pane.endCapture();
  pane.finishReplay(history, buildInputModeSequence(modeOutput), screen);
  const term = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  return new Promise(resolve => term.write(sent, () => {
    const buffer = term.buffer.active;
    const lines = [];
    for (let index = 0; index < buffer.length; index++) lines.push(buffer.getLine(index).translateToString(true));
    resolve({ type: buffer.type, lines, sent });
  }));
}

test('代替画面の復元で、裏の通常画面の履歴が代替画面へ混ざらない', async () => {
  const scrollback = ['normal-1', 'vk_agent_prompt_function_definition', 'normal-3'];
  const screenRows = ['TOP', '', '  ALT-LINE', '', 'BOTTOM'];
  const history = [...scrollback, ...screenRows].join('\r\n');
  // 画面側の行数（8）が tmux の行数（5）より多いときも、履歴の行が代替画面の上に残ってはいけない
  const result = await replayIntoXterm({ cols: 40, rows: 8, history, screen: screenRows.join('\r\n'), modeOutput: '0 0 0 1 0 1 1 1 0 4 |VT10x' });
  assert.equal(result.type, 'alternate');
  assert.deepEqual(result.lines, ['TOP', '', '  ALT-LINE', '', 'BOTTOM', '', '', '']);
});

test('代替画面の復元で、画面側の行数が少なくても代替画面の行位置がずれない', async () => {
  const screenRows = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6'];
  const history = ['normal-1', 'normal-2', ...screenRows].join('\r\n');
  const result = await replayIntoXterm({ cols: 40, rows: 4, history, screen: screenRows.join('\r\n'), modeOutput: '0 0 0 0 0 0 0 1 0 0 |VT10x' });
  assert.equal(result.type, 'alternate');
  // 行数が足りない分は最終行へ重なるが、上の行は改行で押し上げられず元の位置に残る
  assert.deepEqual(result.lines, ['L1', 'L2', 'L3', 'L6']);
});

test('代替画面の復元でも、通常画面の履歴は通常画面へ戻す', async () => {
  const screenRows = ['TOP', 'BOTTOM'];
  const history = ['normal-1', 'normal-2', ...screenRows].join('\r\n');
  const result = await replayIntoXterm({ cols: 40, rows: 2, history, screen: screenRows.join('\r\n'), modeOutput: '0 0 0 0 0 0 0 1 0 0 |VT10x' });
  assert.ok(result.sent.startsWith('normal-1\r\nnormal-2\r\n\x1b[0m\x1b[?1049h'));
});

test('代替画面でない復元は、従来どおり履歴をそのまま流す', async () => {
  const history = ['a', 'b', 'c'].join('\r\n');
  const result = await replayIntoXterm({ cols: 40, rows: 5, history, screen: 'x\r\ny\r\nz', modeOutput: '0 0 0 0 0 0 0 0 0 2 |VT10x' });
  assert.equal(result.type, 'normal');
  assert.deepEqual(result.lines.slice(0, 3), ['a', 'b', 'c']);
});

test('画面の取得に失敗したときは、従来どおり履歴をそのまま流す', async () => {
  const history = ['a', 'b', 'c'].join('\r\n');
  const result = await replayIntoXterm({ cols: 40, rows: 5, history, screen: undefined, modeOutput: '0 0 0 0 0 0 0 1 0 2 |VT10x' });
  assert.equal(result.type, 'alternate');
  assert.deepEqual(result.lines.slice(0, 3), ['a', 'b', 'c']);
});

test('復元の行列数は、準備完了のあとに画面から届いた最新の大きさを優先する', () => {
  assert.deepEqual(resolveReplaySize({ id: '1', cols: 109, rows: 40 }, { cols: 100, rows: 38 }), { cols: 100, rows: 38 });
  assert.deepEqual(resolveReplaySize({ id: '1', cols: 109, rows: 40 }, undefined), { cols: 109, rows: 40 });
  assert.equal(resolveReplaySize({ id: '1' }, undefined), null);
  assert.equal(resolveReplaySize({ id: '1', cols: 1, rows: 40 }, undefined), null);
  assert.deepEqual(resolveReplaySize({ id: '1', cols: 109, rows: 40 }, { cols: 1, rows: 1 }), { cols: 109, rows: 40 });
});

test('main.js の復元は、最新の大きさを使って tmux を合わせる', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const ready = source.slice(source.indexOf("ipcMain.on('terminal:restore-ready'"), source.indexOf("ipcMain.on('terminal:save-layout'"));
  assert.match(ready, /resolveReplaySize\(ready, reportedPaneSizes\.get\(String\(id\)\)\)/);
  assert.match(source, /reportedPaneSizes\.set\(id, \{ cols, rows \}\)/);
  assert.match(ready, /pane\.finishReplay\(history, modes, screen\)/);
});

test('tmux 実物: 代替画面のペインは、画面の行だけを別に取得できる', async t => {
  const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!tmux) { t.skip('tmux is unavailable'); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-alt-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  let holder;
  try {
    holder = new TmuxHolder({ env, home: dir, tmux });
    const pane = holder.createPane({ shell: '/bin/sh', cwd: dir, env, termId: '7', cols: 40, rows: 6 });
    pane.write("i=1; while [ $i -le 12 ]; do printf 'normal-%s\\n' $i; i=$((i+1)); done; printf '\\033[?1049h\\033[2J\\033[1;1HALT-TOP\\033[6;1HALT-BOTTOM'\r");
    await new Promise(resolve => setTimeout(resolve, 500));
    const { MODE_FORMAT } = require('../utils/paneHolderRestore');
    const restored = await holder.capturePaneWithMode(pane.paneId, MODE_FORMAT);
    assert.match(restored.modeOutput, /^\d \d \d \d \d \d \d 1 /);
    assert.equal(restored.screen.split('\r\n').length, 6);
    assert.match(restored.screen, /^ALT-TOP/);
    assert.match(restored.screen.split('\r\n')[5], /^ALT-BOTTOM/);
    assert.doesNotMatch(restored.screen, /normal-/);
    assert.match(restored.history, /normal-1\b/);
  } finally {
    try { holder?.disconnect(); } catch (_) {}
    try { if (holder) stopHolder(holder.socket, tmux, env); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
