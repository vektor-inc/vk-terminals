'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { TmuxHolder } = require('../utils/paneHolder');
const { createResidentPaneStop } = require('../utils/residentPaneStop');
const { createResidentPaneHandover } = require('../utils/residentPaneHandover');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
const block = (source, marker) => source.slice(source.indexOf(marker), source.indexOf('\n}\n', source.indexOf(marker)) + 2);

function fixture({ getPty = () => undefined, hasPane = async () => true } = {}) {
  const ledger = createResidentPaneStop(); const calls = [];
  const handover = createResidentPaneHandover({ getPty, ledger,
    reattach: async id => calls.push(['reattach', id]), announce: (ids, cause) => calls.push(['announce', ids, cause]), notifyUnconfirmed: () => calls.push(['unconfirmed']) });
  const hold = id => { const pane = { isTmuxPane: true, holder: { hasPane: (...args) => hasPane(...args) } }; ledger.track(id, pane); return pane; };
  return { ledger, handover, hold, calls };
}

test('一覧から外れたペインは、同じペインを登録し直してから通常のペインとして知らせる', async () => {
  const f = fixture();
  f.hold('7');
  assert.equal(await f.handover.handOver(['7'], 'cleanup'), true);
  assert.deepEqual(f.calls, [['reattach', '7'], ['announce', ['7'], 'cleanup']]);
  assert.equal(f.ledger.tracks('7'), false);
});

test('照会できない間は、確かめられていないことを1回だけ知らせて残し、通ったら引き渡す', async t => {
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  let down = true;
  const f = fixture({ hasPane: async () => { if (down) throw new Error('no answer'); return true; } });
  f.hold('7');
  assert.equal(await f.handover.handOver(['7']), false);
  assert.equal(await f.handover.settle(), false);
  assert.deepEqual(f.calls, [['unconfirmed']]);
  assert.equal(f.ledger.tracks('7'), true);
  down = false;
  assert.equal(await f.handover.settle(), true);
  assert.deepEqual(f.calls.slice(1), [['reattach', '7'], ['announce', ['7'], undefined]]);
});

test('一覧にあるペインはそのまま知らせ、消えたと確かめたペインは知らせずに控えを外す', async () => {
  const f = fixture({ getPty: id => (id === '1' ? {} : undefined), hasPane: async () => false });
  f.hold('1'); f.hold('2');
  await f.handover.handOver(['1', '2']);
  assert.deepEqual(f.calls, [['announce', ['1'], undefined]]);
  assert.equal(f.ledger.tracks('1'), false); // 常駐から外したペインの控えは解放する
  assert.equal(f.ledger.tracks('2'), false);
});

test('常駐ペインの片付けに失敗したら通常のペインとして引き渡し、アプリの終了で打ち切ったときは引き渡さない', async () => {
  for (const aborted of [false, true]) {
    const handed = [];
    const context = { console: { warn() {} }, killPane() {},
      residentPaneStop: { tracks: () => true, stop: async () => { throw Object.assign(new Error('unknown'), { residentStopAborted: aborted }); } },
      residentPaneHandover: { handOver: async (ids, cause) => handed.push([ids, cause]) } };
    vm.runInNewContext(block(main, 'async function discardResidentPane'), context);
    await context.discardResidentPane('7');
    assert.equal(JSON.stringify(handed), JSON.stringify(aborted ? [] : [[['7'], 'cleanup']]));
  }
});

test('画面に端末の無いペインは端末を作ってつなぎ、作成の失敗では定義の削除と別の案内を出す', async () => {
  for (const [cause, expected] of [['cleanup', /作れず、片付けも確認できませんでした/], [undefined, /定義を削除した/]]) {
    const created = []; const sent = []; const toasts = [];
    const terminals = {};
    const context = { initialRenderDone: true, terminals, newId: () => 'pane-9',
      VKIpc: { invoke: async (_channel, id) => ({ id, cwd: '/tmp' }), send: (...args) => sent.push(args) },
      createTerminal: async (paneId, cwd, _options, result) => { created.push(result.id); terminals[paneId] = { termId: result.id, term: { cols: 80, rows: 24 } }; },
      placeNewPane() {}, renderWorkPaneAddition() {}, fitAll() {}, schedulePaneLayoutSave() {},
      requestAnimationFrame: callback => callback(), showGenericToast: text => toasts.push(text) };
    vm.runInNewContext(block(renderer, 'function demotedPaneMessage') + '\n' + block(renderer, 'async function adoptMissingPanes'), context);
    await context.adoptMissingPanes(['7'], cause);
    await context.adoptMissingPanes(['7'], cause); // 端末があれば作り直さない
    assert.deepEqual(created, ['7']);
    assert.equal(JSON.stringify(sent), JSON.stringify([['terminal:adopt-ready', { id: '7', cols: 80, rows: 24 }]]));
    assert.equal(toasts.length, 1);
    assert.match(toasts[0], expected);
  }
});

test('画面へ渡すペインの値は、常駐として保護しているペインには返さない', () => {
  const handlers = new Map();
  const sender = {};
  const context = { ipcMain: { handle: (name, callback) => handlers.set(name, callback), on: (name, callback) => handlers.set(name, callback) },
    ptys: new Map([['7', {}], ['8', {}]]), win: { webContents: sender }, lastPaneLayout: null, os, isProtectedResidentPane: id => id === '8' };
  const start = main.indexOf("ipcMain.handle('resident-agents:demoted-pane'");
  vm.runInNewContext(main.slice(start, main.indexOf('\n/**', start)), context);
  const ask = (id, from = sender) => handlers.get('resident-agents:demoted-pane')({ sender: from }, id);
  assert.equal(ask('7').id, '7');
  assert.equal(ask('8'), null);
  assert.equal(ask('9'), null);
  assert.equal(ask('7', {}), null);
});

test('制御クライアントが落ちて一覧から外れたペインを、同じペインのまま登録し直す', { skip: tmux ? false : 'tmux is unavailable' }, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-hand-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  const options = { env, home: dir, tmux };
  const holder = new TmuxHolder(options);
  const context = { tmuxHolder: holder, TmuxHolder, holderOptions: () => options, HOLDER_TMUX: tmux, verifyHolder: () => true,
    resolveHolderPaneAgent: () => ({ hasAgent: false, generation: 0 }), process, console,
    registered: new Map(), registerTerminalProcess: (id, pane) => context.registered.set(id, pane) };
  t.after(() => {
    const current = context.tmuxHolder;
    try { current.command(['set-option', '-s', 'exit-empty', 'on']); current.command(['kill-session', '-t', current.session]); } catch (_) {}
    try { current.disconnect(); } catch (_) {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  vm.runInNewContext(block(main, 'function reattachHeldPane'), context);
  const pane = holder.createPane({ shell: '/bin/sh', cwd: dir, env: { HOME: dir, PATH: env.PATH, TERM: 'xterm-256color' }, termId: '7' });
  // ウィンドウを残したまま、制御クライアントだけを落とす。
  const command = holder.command;
  holder.command = () => { throw new Error('tmux timed out'); };
  const exited = new Promise(resolve => holder.control.on('exit', resolve));
  holder.control.kill();
  await exited;
  holder.command = command;
  assert.equal(holder.active, false);
  context.reattachHeldPane('7', pane);
  const next = context.registered.get('7');
  assert.equal(next.paneId, pane.paneId);
  assert.equal(next.pid, pane.pid);
  assert.equal(context.tmuxHolder.active, true);
  assert.equal(await context.tmuxHolder.hasPane(next), true);
});

test('アプリの終了が始まったら、引き渡しの再照会を打ち切り、知らせを出さない', async () => {
  let received;
  const f = fixture({ hasPane: async (_pane, options) => { received = options.signal; received.throwIfAborted(); return true; } });
  f.hold('7');
  f.ledger.abort();
  assert.equal(await f.handover.handOver(['7']), false);
  assert.equal(received.aborted, true);
  assert.deepEqual(f.calls, []);
});
