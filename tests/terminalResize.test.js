'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Terminal } = require('@xterm/xterm');

// 実物の xterm に、アプリで使う fit 処理を適用する。
function fixture(t) {
  const term = new Terminal({ cols: 56, rows: 4, allowProposedApi: true });
  t.after(() => term.dispose());
  let dims = { cols: 59, rows: 4 };
  const sent = [];
  const context = vm.createContext({
    terminals: { p: { term, termId: '1', fitAddon: { proposeDimensions: () => dims } } },
    FIT_MIN_COLS: 2, FIT_SAFETY_MARGIN_COLS: 3,
    RUNNING_IDLE_TIMEOUT_MS: 1500, RUNNING_INPUT_GUARD_MS: 200,
    VKIpc: { send: (...args) => sent.push(args) }, console,
  });
  const source = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');
  for (const name of ['trimAlternateBuffer', 'fitTerminal']) {
    const match = source.match(new RegExp('function ' + name + '\\([^]*?\\n}'));
    if (match) vm.runInContext(match[0], context);
  }
  return { term, sent, write: data => new Promise(resolve => term.write(data, resolve)),
    fit(cols, rows = 4) { dims = { cols: cols + 3, rows }; context.fitTerminal('p'); } };
}

test('代替画面の全行を縮め、行消去後と再拡大後も古い文字が復活しない', async t => {
  const f = fixture(t);
  await f.write('\x1b[?1049h' + Array.from({ length: 4 }, (_, i) => '\x1b[' + (i + 1) + ';1H' + 'a'.repeat(50) + 'STALE!').join(''));
  f.fit(50);
  for (let y = 0; y < 4; y++) {
    assert.equal(f.term.buffer.active.getLine(y).length, 50);
    assert.ok(!f.term.buffer.active.getLine(y).translateToString().includes('STALE!'));
  }
  await f.write('\x1b[1;1H\x1b[2Knew');
  assert.equal(f.term.buffer.active.getLine(0).translateToString(true), 'new');
  f.fit(56);
  for (let y = 0; y < 4; y++) assert.ok(!f.term.buffer.active.getLine(y).translateToString().includes('STALE!'));
});

test('新しい右端をまたぐ全角文字を消す', async t => {
  const f = fixture(t);
  await f.write('\x1b[?1049h' + 'a'.repeat(49) + '漢STALE');
  f.fit(50);
  const line = f.term.buffer.active.getLine(0);
  assert.equal(line.getCell(49).getWidth(), 1);
  assert.equal(line.getCell(49).getChars(), '');
  f.fit(56);
  assert.ok(!f.term.buffer.active.getLine(0).translateToString().includes('漢'));
});

test('通常画面の履歴とリフローを保ち、同寸法では resize しない', async t => {
  const f = fixture(t);
  await f.write(('history\r\n').repeat(8) + 'a'.repeat(50) + 'KEEP!!\r\n');
  let count = 0;
  const resize = f.term.resize.bind(f.term);
  f.term.resize = (...args) => { count++; resize(...args); };
  f.fit(56);
  assert.equal(count, 0);
  f.fit(50);
  assert.equal(count, 1);
  assert.ok(f.term.buffer.active.baseY > 0);
  f.fit(56);
  const text = Array.from({ length: f.term.buffer.active.length }, (_, y) => f.term.buffer.active.getLine(y).translateToString(true)).join('');
  assert.ok(text.includes('KEEP!!'));
  assert.ok(text.includes('history'));
});

for (const mode of ['missing', 'throws', 'clearThrows']) {
  test('非公開 API の変更でも resize と PTY 通知を続ける: ' + mode, async t => {
    const f = fixture(t);
    await f.write('\x1b[?1049hhello');
    const alt = f.term._core._bufferService.buffers.alt;
    const get = alt.lines.get;
    const resize = f.term.resize.bind(f.term);
    f.term.resize = (...args) => {
      resize(...args);
      if (mode === 'missing') alt.lines.get = undefined;
      if (mode === 'throws') alt.lines.get = () => { throw new Error('changed'); };
    };
    t.after(() => { alt.lines.get = get; });
    if (mode === 'clearThrows') f.term._core._renderService = { clear() { throw new Error('changed'); } };
    f.fit(50);
    assert.equal(f.term.cols, 50);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0][2], 50);
  });
}
