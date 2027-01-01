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
  onScreenOutput(pane, data => { sent += data; });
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

// 画面へ送る内容を受け取る（本体と同じく、復元中は画面へ送る分を保留する）。
function onScreenOutput(pane, callback) {
  pane.onData((data) => { if (!pane.holdScreen(data)) callback(data); });
  pane.onScreen(callback);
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

// 画面側（xterm.js）の指定した位置のセルの色・装飾を返す。
async function cellStyles(sent, cols, rows, positions) {
  const { Terminal } = require('@xterm/xterm');
  const term = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  await new Promise(resolve => term.write(sent, resolve));
  const buffer = term.buffer.active;
  return positions.map(([row, col]) => {
    const cell = buffer.getLine(row).getCell(col);
    return { fg: cell.getFgColor(), fgMode: cell.getFgColorMode(), bg: cell.getBgColor(), bgMode: cell.getBgColorMode(), bold: cell.isBold() };
  });
}

test('代替画面の復元で、行をまたぐ色・背景色・装飾が次の行へ保たれる', async () => {
  // tmux の capture-pane -e は、赤字・背景色・太字を行をまたいで持ち越して出す（2行目は差分なし）
  const screenRows = ['\x1b[31;44;1mRED1', 'RED2', '\x1b[0mPLAIN'];
  const history = screenRows.join('\r\n');
  const result = await replayIntoXterm({ cols: 40, rows: 3, history, screen: history, modeOutput: '0 0 0 0 0 0 0 1 0 0 |VT10x' });
  const [row0, row1, row2] = await cellStyles(result.sent, 40, 3, [[0, 0], [1, 0], [2, 0]]);
  assert.notEqual(row0.fgMode, 0);
  assert.deepEqual(row1, row0);
  assert.equal(row2.fgMode, 0);
  assert.equal(row2.bgMode, 0);
  assert.equal(row2.bold, 0);
});

test('通常画面の履歴の最後の装飾は、代替画面の先頭の行へ tmux と同じように引き継がれる', async () => {
  // 通常画面の最終行で始まった赤字が、代替画面の先頭行（差分なし）でも続く。復元の末尾では漏らさない
  const history = ['normal-1', '\x1b[31mnormal-2', 'TOP', '\x1b[0mBOTTOM'].join('\r\n');
  const screen = ['TOP', '\x1b[0mBOTTOM'].join('\r\n');
  const result = await replayIntoXterm({ cols: 40, rows: 2, history, screen, modeOutput: '0 0 0 0 0 0 0 1 0 0 |VT10x' });
  const [top, bottom] = await cellStyles(result.sent, 40, 2, [[0, 0], [1, 0]]);
  assert.equal(top.fg, 1);
  assert.notEqual(top.fgMode, 0);
  assert.equal(bottom.fgMode, 0);
  // 復元の後に流れる出力は、既定の装飾から始まる
  const [next] = await cellStyles(`${result.sent}\x1b[2;5Hq`, 40, 2, [[1, 4]]);
  assert.equal(next.fgMode, 0);
});

// 通常画面の履歴（normal）に続く代替画面の復元を組み立て、切り替えの前後の文字列に分けて返す。
function splitAtAlternate(normalLines) {
  const PaneAdapter = loadPaneAdapter();
  const pane = new PaneAdapter({ queueKeys() {} }, '%1', 1, '@1');
  const history = [...normalLines, 'TOP', 'BOTTOM'].join('\r\n');
  const text = pane.buildAlternateScreenReplay(history, 'TOP\r\nBOTTOM');
  const index = text.indexOf('\x1b[?1049h');
  const rest = text.slice(index + '\x1b[?1049h'.length);
  return { before: text.slice(0, index), after: rest.slice(0, rest.indexOf('\x1b[?7l')) };
}

test('通常画面の履歴の末尾が赤のとき、切り替えの直前でリセットし、直後に赤をかけ直す（A6）', async () => {
  const { before, after } = splitAtAlternate(['normal-1', '\x1b[31mnormal-2']);
  assert.ok(before.endsWith('\x1b[0m'));
  assert.equal(after, '\x1b[31m');
  // 代替画面を抜けた後の通常画面へ、赤が漏れない
  const history = ['normal-1', '\x1b[31mnormal-2', 'TOP', 'BOTTOM'].join('\r\n');
  const PaneAdapter = loadPaneAdapter();
  const pane = new PaneAdapter({ queueKeys() {} }, '%1', 1, '@1');
  const sent = pane.buildAlternateScreenReplay(history, 'TOP\r\nBOTTOM');
  const [top] = await cellStyles(sent, 40, 2, [[0, 0]]);
  assert.equal(top.fg, 1);
  const [leaked] = await cellStyles(`${sent}\x1b[?1049lq`, 40, 3, [[2, 0]]);
  assert.equal(leaked.fgMode, 0);
});

test('通常画面でリセットされたあとは、何もかけ直さない', () => {
  assert.equal(splitAtAlternate(['\x1b[31mnormal-1', '\x1b[0mnormal-2']).after, '');
  assert.equal(splitAtAlternate(['\x1b[31mnormal-1', '\x1b[mnormal-2']).after, '');
  assert.equal(splitAtAlternate(['\x1b[1;31;0mnormal-1']).after, '');
  assert.equal(splitAtAlternate(['normal-1']).after, '');
});

test('38;5;0 や 48;2;0;0;0 の 0 をリセットと誤認しない', () => {
  assert.equal(splitAtAlternate(['\x1b[38;5;0mnormal-1']).after, '\x1b[38;5;0m');
  assert.equal(splitAtAlternate(['\x1b[48;2;0;0;0mnormal-1']).after, '\x1b[48;2;0;0;0m');
  // リセットの後に色が続く並びは、色だけをかけ直す
  assert.equal(splitAtAlternate(['\x1b[1;0;38;5;0mnormal-1']).after, '\x1b[38;5;0m');
});

test('複数の装飾が積み重なっているときは、すべてかけ直す', () => {
  assert.equal(splitAtAlternate(['\x1b[1mnormal-1', '\x1b[31mnormal-2']).after, '\x1b[1m\x1b[31m');
  assert.equal(splitAtAlternate(['\x1b[0;1;4;38;5;196;44mnormal-1']).after, '\x1b[1m\x1b[4m\x1b[38;5;196m\x1b[44m');
});

// 復元した代替画面の先頭のセルの装飾が、元の文字列（通常画面の履歴＋代替画面の行）をそのまま描いた結果と同じか確かめる（A8）。
async function assertCarriedLikeOriginal(prefix, label) {
  const history = ['normal-1', `${prefix}normal-2`, 'TOP', 'BOTTOM'].join('\r\n');
  const PaneAdapter = loadPaneAdapter();
  const pane = new PaneAdapter({ queueKeys() {} }, '%1', 1, '@1');
  const sent = pane.buildAlternateScreenReplay(history, 'TOP\r\nBOTTOM');
  const [restored] = await cellStyles(sent, 40, 2, [[0, 0]]);
  // 元の文字列: 通常画面で装飾を指定し、そのまま「TOP」を書いたときの先頭のセル
  const [original] = await cellStyles(`${prefix}TOP`, 40, 2, [[0, 0]]);
  assert.deepEqual(restored, original, label);
  return restored;
}

test('上書きされた色が積み重なっても、代替画面の先頭の行の装飾が欠けない（A8）', async () => {
  const indexed = Array.from({ length: 11 }, (_, i) => `\x1b[38;5;${i + 1}m`).join('');
  assert.equal((await assertCarriedLikeOriginal(indexed, '256色')).fg, 11);
  const rgb = Array.from({ length: 7 }, (_, i) => `\x1b[38;2;${i + 10};20;30m`).join('');
  assert.notEqual((await assertCarriedLikeOriginal(rgb, 'RGB')).fgMode, 0);
  // 積み重なったあとの個別の解除も効く
  assert.equal((await assertCarriedLikeOriginal(`${indexed}\x1b[1m\x1b[39m`, '39')).fgMode, 0);
  assert.equal((await assertCarriedLikeOriginal(`${rgb}\x1b[1;44m\x1b[22m`, '22')).bold, 0);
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

// control mode の応答を直接流し込み、取得の終わりと出力の振り分けを確かめる。
function loadHolderWithFakeControl() {
  const holder = Object.create(TmuxHolder.prototype);
  const PaneAdapter = loadPaneAdapter();
  const pane = new PaneAdapter({ queueKeys() {} }, '%1', 1, '@1');
  Object.assign(holder, { active: true, panes: new Map([['%1', pane]]), controlRequests: [], controlBlock: null, initialControlBlock: false, buffer: '', control: { stdin: { destroyed: false, write(data) { holder.writes.push(data); return true; } } }, writes: [] });
  pane.holder = holder;
  return { holder, pane };
}
const block = (id, lines, end = 'end') => `%begin 1 ${id} 1\n${lines.join('\n')}\n%${end} 1 ${id} 1\n`;

test('代替画面の復元は、見えている行の取得ではなく履歴の取得の完了で取得中を終える（二重反映しない）', async () => {
  const { holder, pane } = loadHolderWithFakeControl();
  onScreenOutput(pane, () => {});
  pane.beginReplay();
  const result = holder.capturePaneWithMode('%1', '#{alternate_on}');
  // 見えている行の取得が終わっても、まだ取得中（この間の出力は次の履歴の取得結果に含まれる）
  holder.accept(block(1, ['S1', 'S2']));
  assert.equal(pane.replay.phase, 'capturing');
  holder.accept('%output %1 between\n');
  assert.deepEqual([...pane.replay.outputs], []);
  // 履歴の取得が終わったら、以後の出力だけを貯める
  holder.accept(block(2, ['H0', 'S1', 'S2']));
  assert.equal(pane.replay.phase, 'buffering');
  holder.accept('%output %1 after\n');
  assert.deepEqual([...pane.replay.outputs], ['after']);
  holder.accept(block(3, ['1']));
  const value = await result;
  assert.equal(value.screen, 'S1\r\nS2');
  assert.equal(value.history, 'H0\r\nS1\r\nS2');
});

test('見えている行の取得に失敗しても、履歴は失わず、取得中は履歴の取得で終える', async () => {
  const { holder, pane } = loadHolderWithFakeControl();
  pane.beginReplay();
  const result = holder.capturePaneWithMode('%1', '#{alternate_on}');
  holder.accept(block(1, ['error'], 'error'));
  assert.equal(pane.replay.phase, 'capturing');
  holder.accept(block(2, ['H0', 'S1']));
  assert.equal(pane.replay.phase, 'buffering');
  holder.accept(block(3, ['1']));
  const value = await result;
  assert.equal(value.screen, undefined);
  assert.equal(value.history, 'H0\r\nS1');
});

test('履歴の取得が失敗したときは、取得済みの画面で復元し、履歴に含まれない出力も流し直す', async () => {
  const { holder, pane } = loadHolderWithFakeControl();
  const sent = [];
  onScreenOutput(pane, data => sent.push(data));
  pane.beginReplay();
  const result = holder.capturePaneWithMode('%1', '#{alternate_on}');
  holder.accept('%output %1 before\n');
  holder.accept(block(1, ['S1', 'S2']));
  holder.accept('%output %1 between\n');
  holder.accept(block(2, ['error'], 'error'));
  holder.accept(block(3, ['2']));
  holder.accept(block(4, ['0 0 0 1 0 1 1 1 0 4 |VT10x']));
  const value = await result;
  assert.equal(value.history, 'S1\r\nS2');
  pane.finishReplay(value.history, '\x1b[?1049h', value.screen);
  const text = sent.join('');
  assert.ok(text.includes('S1') && text.includes('S2'));
  // 画面の取得より前の出力は画面に含まれるので流し直さない。取得後の出力は流し直す。
  assert.ok(!text.includes('before'));
  assert.ok(text.endsWith('between'));
});

test('履歴の取得がタイムアウトしたときも、取得済みの画面と取得中の出力で復元する', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { holder, pane } = loadHolderWithFakeControl();
  const sent = [];
  onScreenOutput(pane, data => sent.push(data));
  pane.beginReplay();
  const result = holder.capturePaneWithMode('%1', '#{alternate_on}');
  holder.accept(block(1, ['S1', 'S2']));
  holder.accept('%output %1 between\n');
  t.mock.timers.tick(5000);
  const value = await result;
  assert.equal(value.history, 'S1\r\nS2');
  pane.finishReplay(value.history, '', value.screen);
  const text = sent.join('');
  assert.ok(text.includes('S1') && text.endsWith('between'));
});

test('画面と履歴の両方が取れなかったときも、取得中の出力は捨てず流し直す', async () => {
  const { holder, pane } = loadHolderWithFakeControl();
  const sent = [];
  onScreenOutput(pane, data => sent.push(data));
  pane.beginReplay();
  const result = holder.capturePaneWithMode('%1', '#{alternate_on}');
  holder.accept('%output %1 lost\n');
  holder.accept(block(1, ['error'], 'error'));
  holder.accept(block(2, ['error'], 'error'));
  holder.accept(block(3, ['2']));
  holder.accept(block(4, ['']));
  await assert.rejects(result);
  pane.finishReplay('', '');
  assert.equal(sent.join(''), 'lost');
});

test('取得中に届いたリサイズは tmux へ送らず、取得が終わったら最後の大きさを1回だけ送る', async () => {
  const { holder, pane } = loadHolderWithFakeControl();
  pane.beginReplay();
  const result = holder.capturePaneWithMode('%1', '#{alternate_on}');
  const afterRequests = holder.writes.length;
  pane.resize(100, 30);
  pane.resize(90, 20);
  assert.equal(holder.writes.length, afterRequests);
  // 応答の対応づけ: 送った順は 画面 → 履歴 → モード だけで、リサイズは割り込まない
  assert.equal(holder.controlRequests.length, 3);
  assert.deepEqual(holder.writes.map(line => line.split(' ')[0]), ['capture-pane', 'capture-pane', 'display-message']);
  holder.accept(block(1, ['S1', 'S2', 'S3', 'S4', 'S5']));
  holder.accept(block(2, ['n1', 'S1', 'S2', 'S3', 'S4', 'S5']));
  assert.equal(holder.writes.filter(line => line.startsWith('resize-window')).length, 0);
  holder.accept(block(3, ['0 0 0 1 0 1 1 1 0 4 |VT10x']));
  const value = await result;
  // 取得中は行数が変わらないので、通常画面の行は代替画面へ混ざらない
  const text = pane.buildAlternateScreenReplay(value.history, value.screen);
  assert.ok(text.startsWith('n1\r\n'));
  assert.ok(text.includes('\x1b[1;1HS1') && text.includes('\x1b[5;1HS5'));
  const resizes = holder.writes.filter(line => line.startsWith('resize-window'));
  assert.equal(resizes.length, 1);
  assert.match(resizes[0], /-x 90 -y 20/);
  assert.equal(holder.controlRequests.length, 1);
});

test('取得が失敗しても、保留したリサイズは1回だけ反映する', async () => {
  const { holder, pane } = loadHolderWithFakeControl();
  pane.beginReplay();
  const result = holder.capturePaneWithMode('%1', '#{alternate_on}');
  pane.resize(100, 30);
  holder.accept(block(1, ['error'], 'error'));
  holder.accept(block(2, ['error'], 'error'));
  assert.equal(holder.writes.filter(line => line.startsWith('resize-window')).length, 0);
  holder.accept(block(3, ['']));
  await assert.rejects(result);
  assert.equal(holder.writes.filter(line => line.startsWith('resize-window')).length, 1);
});

test('取得待ちの途中で復元が作り直されても、古い取得の完了・失敗は新しい復元の状態と出力に触れない', async () => {
  for (const outcome of ['end', 'error']) {
    const { holder, pane } = loadHolderWithFakeControl();
    onScreenOutput(pane, () => {});
    pane.beginReplay();
    const stale = holder.capturePaneWithMode('%1', '#{alternate_on}');
    stale.catch(() => {});
    // ウィンドウの作り直し: 新しい復元が始まり、新しい画面の出力がためられる
    pane.beginReplay();
    const fresh = pane.replay;
    holder.accept('%output %1 fresh\n');
    pane.pendingSize = { cols: 100, rows: 30 };
    holder.accept(block(1, ['S1'], outcome));
    holder.accept(block(2, ['H1', 'S1'], outcome));
    holder.accept(block(3, ['0 0 0 1 0 1 1 1 0 4 |VT10x']));
    await stale.catch(() => {});
    assert.equal(pane.replay, fresh, outcome);
    assert.equal(fresh.phase, 'capturing', outcome);
    assert.deepEqual([...fresh.captured], ['fresh'], outcome);
    assert.deepEqual([...fresh.outputs], [], outcome);
    // 保留中の大きさは、古い取得の終わりでは反映しない（新しい復元の取得の終わりまで待つ）
    assert.equal(holder.writes.filter(line => line.startsWith('resize-window')).length, 0, outcome);
  }
});

test('代替画面は、復元の取得を終えた時点の履歴の末尾から描く', () => {
  const PaneAdapter = loadPaneAdapter();
  const pane = new PaneAdapter({ queueKeys() {} }, '%1', 1, '@1');
  const text = pane.buildAlternateScreenReplay('N1\r\nNEW1\r\nNEW2', 'OLD1\r\nOLD2');
  assert.ok(text.includes('NEW1') && text.includes('NEW2'));
  assert.ok(!text.includes('OLD'));
  assert.ok(text.startsWith('N1\r\n'));
});

test('tmux 実物: 代替画面のペインは、画面の行だけを別に取得できる', async t => {
  const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
  if (!tmux) { t.skip('tmux is unavailable'); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-holder-alt-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  let holder;
  try {
    holder = new TmuxHolder({ presence: 'absent', env, home: dir, tmux });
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

test('異なる RGB 指定が大量にある履歴でも、復元の組み立てが短い時間で終わる（A9）', () => {
  const PaneAdapter = loadPaneAdapter();
  const pane = new PaneAdapter({ queueKeys() {} }, '%1', 1, '@1');
  const lines = [];
  let n = 0;
  for (let row = 0; row < 10000; row++) {
    let line = '';
    for (let k = 0; k < 4; k++, n++) line += `\x1b[38;2;${n % 256};${Math.floor(n / 256) % 256};${Math.floor(n / 65536)}mx`;
    lines.push(line);
  }
  const history = [...lines, 'TOP', 'BOTTOM'].join('\r\n');
  const started = Date.now();
  const text = pane.buildAlternateScreenReplay(history, 'TOP\r\nBOTTOM');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `elapsed ${elapsed}ms`);
  assert.ok(text.includes('\x1b[?1049h'));
});
