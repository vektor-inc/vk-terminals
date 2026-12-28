'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { TmuxHolder } = require('../utils/paneHolder');
const { terminatePtyAndWait } = require('../utils/ptyShutdown');
const { createResidentPaneStop } = require('../utils/residentPaneStop');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
const skip = tmux ? false : 'tmux is unavailable';

// main.js がアダプターへ渡す stopPane を実物のまま動かす。
function mainStopPane(ptys, ledger, stoppedChildren) {
  const context = {
    ptys, residentPaneStop: ledger, terminatePtyAndWait, process,
    agentLifecycles: { cancelPending() {} }, agentGenerations: new Map(),
    stopAgentChildren: async pid => { stoppedChildren.push(pid); return true; }, listProcessesForRestart: async () => '',
  };
  const start = source.indexOf('    stopPane: async');
  const slice = source.slice(start, source.indexOf('    send: (channel', start));
  return vm.runInNewContext(`({${slice}})`, context).stopPane;
}

// 専用の一時ソケットに保持役を立てる。利用者の tmux には触れない。
function holderFixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-stop-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  const holder = new TmuxHolder({ env, home: dir, tmux });
  const command = holder.command.bind(holder);
  // 後片付けは自分のセッションだけを終了し、空になった一時サーバーは自分で終了させる。
  const endServer = () => {
    holder.tmux = tmux;
    try { command(['set-option', '-s', 'exit-empty', 'on']); command(['kill-session', '-t', holder.session]); } catch (_) {}
  };
  t.after(() => {
    try { holder.disconnect(); } catch (_) {}
    endServer();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ptys = new Map(); const ledger = createResidentPaneStop(); const stoppedChildren = [];
  const add = id => {
    const pane = holder.createPane({ shell: '/bin/sh', cwd: dir, env: { HOME: dir, PATH: env.PATH, TERM: 'xterm-256color' }, termId: id });
    ptys.set(id, pane); ledger.track(id, pane); pane.onExit(() => ptys.delete(id));
    return pane;
  };
  const listed = pane => command(['list-panes', '-a', '-F', '#{pane_id} #{pane_pid}']).split('\n').includes(`${pane.paneId} ${pane.pid}`);
  return { dir, holder, command, endServer, ptys, ledger, add, listed, stoppedChildren, stopPane: mainStopPane(ptys, ledger, stoppedChildren) };
}

test('制御クライアントへ指示が届かない状態でも、停止はペインが tmux から消えたことを確かめてから終わる', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  f.holder.active = false; // sendControl は何も送らずに戻る
  await f.stopPane('1');
  assert.equal(f.listed(pane), false);
  assert.equal(f.ptys.has('1'), false);
});

test('消えたことを確かめられない停止は失敗し、ペイン一覧から外れたあとのやり直しでも成功扱いにしない', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  // 制御クライアントが落ち、ウィンドウの終了にも失敗する。
  const command = f.holder.command;
  f.holder.command = () => { throw new Error('tmux timed out'); };
  f.holder.controlStopped();
  f.holder.command = command;
  assert.equal(f.ptys.has('1'), false);
  assert.equal(f.listed(pane), true);
  f.holder.tmux = path.join(f.dir, 'missing-tmux'); // 問い合わせも届かない
  await assert.rejects(f.stopPane('1'), error => error.reason === 'stop-failed');
  await assert.rejects(f.stopPane('1'), error => error.reason === 'stop-failed');
  f.holder.tmux = tmux;
  await f.stopPane('1');
  assert.equal(f.listed(pane), false);
  assert.deepEqual(f.stoppedChildren, [pane.pid]);
});

test('kill-pane が効かずペインが残るあいだは、停止を失敗にする', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  const wrapper = path.join(f.dir, 'tmux-no-kill');
  fs.writeFileSync(wrapper, `#!/bin/sh\ncase " $* " in *" kill-pane "*) exit 1;; esac\nexec '${tmux}' "$@"\n`, { mode: 0o700 });
  f.holder.tmux = wrapper;
  await assert.rejects(f.stopPane('1'), error => error.reason === 'stop-failed');
  assert.equal(f.ptys.has('1'), true);
  assert.equal(f.listed(pane), true);
});

test('すでに消えたペインと、終了した tmux サーバーは、消えたと確かめられたものとして成功にする', { skip }, async t => {
  const f = holderFixture(t);
  const gone = f.add('1'); const rest = f.add('2');
  f.command(['kill-pane', '-t', gone.paneId]);
  await f.stopPane('1');
  assert.deepEqual(f.stoppedChildren, []); // 消えたペインの pid には触れない
  f.holder.disconnect();
  f.endServer();
  await f.stopPane('2');
  assert.equal(rest.exited, true);
});

test('番号が同じでもプロセスが違うペイン（作り直した tmux サーバーのもの）は終了しない', { skip }, async t => {
  const f = holderFixture(t);
  const pane = f.add('1');
  const real = pane.pid;
  pane.pid = real + 1000000;
  await f.stopPane('1');
  pane.pid = real;
  assert.equal(f.listed(pane), true);
});

test('停止の確認を待つ間も、イベントループは止まらない', { skip }, async t => {
  const f = holderFixture(t);
  f.add('1');
  const wrapper = path.join(f.dir, 'tmux-slow');
  fs.writeFileSync(wrapper, `#!/bin/sh\nsleep 0.2\nexec '${tmux}' "$@"\n`, { mode: 0o700 });
  f.holder.tmux = wrapper;
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  t.after(() => clearInterval(timer));
  await f.stopPane('1');
  assert.ok(ticks >= 10, String(ticks));
});

test('アプリの終了の停止は、tmux への問い合わせを待たない', async () => {
  const calls = [];
  const pane = { isTmuxPane: true, pid: 10, onExit(callback) { this.exit = callback; return { dispose() {} }; }, kill() { calls.push('kill'); this.exit(); },
    holder: { hasPane: async () => { calls.push('query'); return true; } } };
  const ledger = createResidentPaneStop(); ledger.track('1', pane);
  await mainStopPane(new Map([['1', pane]]), ledger, [])('1', { shutdown: true });
  assert.deepEqual(calls, ['kill']);
});
