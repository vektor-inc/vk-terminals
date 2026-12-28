'use strict';
// 一覧（ptys）やソケットを失ったペインと、終了を確かめていない配下の扱いを、実物の関数と専用の一時ソケットの tmux で確かめる。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { TmuxHolder, chooseHolderServer, serverPresence, parseProcessLines, serverProcessEnded, recoverHolderSocket, isHolderSocketReady } = require('../utils/paneHolder');
const { createHolderConnection } = require('../utils/paneHolderConnection');
const { createResidentPaneStop, readStopRecords, writeStopRecords, restoredStopPane } = require('../utils/residentPaneStop');
const { createResidentPaneHandover } = require('../utils/residentPaneHandover');
const { createResidentAdapter } = require('../utils/residentAgentAdapter');
const { residentError } = require('../utils/residentAgentErrors');
const { stopAgentChildren, parseProcessTable } = require('../utils/restartAgent');
const { execFileSync } = require('node:child_process');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const block = marker => main.slice(main.indexOf(marker), main.indexOf('\n}\n', main.indexOf(marker)) + 2);
const tmux = (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, 'tmux')).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch (_) { return false; } });
const skip = tmux ? false : 'tmux is unavailable';
const TOKEN = '11111111-1111-4111-8111-111111111111';
const processTable = () => execFileSync('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8' });
const startedAt = async pid => parseProcessTable(processTable()).startedAtByPid.get(pid);
const stopChildren = (kill = (pid, signal) => process.kill(pid, signal)) => async (pid, rootStartedAt, tracked) => {
  const done = await stopAgentChildren(pid, { platform: process.platform, listProcesses: async () => processTable(), killProcess: kill }, { rootStartedAt, ...tracked, timeoutMs: 1000, termGraceMs: 200 });
  if (!done) throw new Error('Resident process could not be stopped');
};
const until = async check => { for (let i = 0; i < 250; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('timeout'); };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
const quiet = t => { const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; }); };

// このテストが起動した tmux サーバーだけを扱う。
function holderWorld(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-recon-')));
  const env = { HOME: dir, PATH: process.env.PATH || '/usr/bin:/bin', VK_TERMINALS_HOLDER_RUN_DIR: dir };
  const holders = [];
  const open = (extra = {}) => { const holder = new TmuxHolder({ env, home: dir, tmux, ...extra }); holders.push(holder); return holder; };
  const first = open();
  const server = first.server;
  t.after(async () => {
    const socket = path.join(dir, 'tmux.sock');
    // ソケットを失ったままのサーバーは、作り直させてから終了する。
    const end = async () => {
      if (!fs.existsSync(socket) && alive(server.pid)) { process.kill(server.pid, 'SIGUSR1'); await until(() => fs.existsSync(socket)); }
      try { first.command(['kill-server']); } catch (_) {}
    };
    for (const holder of holders) { try { holder.disconnect(); } catch (_) {} }
    await end();
    // 同じソケットに別のサーバーが立っていた場合は、最初のサーバーも終了する。
    await new Promise(resolve => setTimeout(resolve, 100));
    if (alive(server.pid)) { fs.rmSync(socket, { force: true }); await end(); }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const create = (holder, termId) => holder.createPane({ shell: '/bin/sh', cwd: dir, env: { HOME: dir, PATH: env.PATH, TERM: 'xterm-256color' }, termId });
  return { dir, env, open, create, first, server };
}

// 本体と同じ形の、接続の状態を持つ部品。
function connect(w, { record = () => null, holder = null } = {}) {
  const box = { holder };
  const connection = createHolderConnection({ getHolder: () => box.holder, setHolder: value => { box.holder = value; },
    create: options => w.open({ record, ...options }), socket: () => path.join(w.dir, 'tmux.sock'), env: w.env, tmux, record });
  return { box, connection };
}
const recordOf = server => ({ ...server, socket: server.socket });
const myself = async () => ({ pid: process.pid, startTime: Math.floor(Date.parse(await startedAt(process.pid)) / 1000) });
// 同じソケットに、2つめの保持役のサーバーを立てる。
function secondServer(w) {
  const socket = path.join(w.dir, 'tmux.sock');
  fs.rmSync(socket, { force: true });
  execFileSync(tmux, ['-S', socket, '-f', path.join(__dirname, '..', 'tmux-holder.conf'), 'new-session', '-d', '-s', 'vk-terminals-999999', '-n', 'holder', 'sleep', '2147483647'], { env: w.env });
}

test('アプリの起動し直しでソケットが無ければ、同じサーバーにソケットを作り直させて同じペインへつなぐ', { skip }, async t => {
  const w = holderWorld(t);
  const pane = w.create(w.first, '7');
  w.first.disconnect();
  fs.unlinkSync(w.first.socket);
  // 作り直させる前は、同じソケットに新しいサーバーを作らない。
  assert.throws(() => w.open(), error => error.code === 'HOLDER_UNCONFIRMED');
  // サーバーの記録が無い場合（前の版からの更新）。
  const c = connect(w);
  assert.equal(await c.connection.prepare(), true);
  const next = c.connection.open();
  assert.equal(next.reattached, true);
  assert.equal(next.server.pid, w.server.pid);
  assert.ok(next.listPanes().some(item => item.paneId === pane.paneId && item.pid === pane.pid));
});

test('保存した記録と一致しないサーバーが生きていれば、合図を送らず新しいサーバーも作らない', { skip }, async t => {
  quiet(t);
  const w = holderWorld(t);
  w.first.disconnect();
  const socket = w.first.socket;
  fs.unlinkSync(socket);
  let record = { ...await myself(), socket };
  const c = connect(w, { record: () => record });
  await c.connection.prepare({ waitMs: 200 });
  assert.throws(() => c.connection.open(), error => error.code === 'HOLDER_UNCONFIRMED');
  assert.equal(c.connection.state, 'unconfirmed');
  assert.equal(await c.connection.probe(), 'unconfirmed');
  assert.equal(fs.existsSync(socket), false);
  record = { ...w.server, socket };
  await c.connection.prepare();
  assert.equal(c.connection.open().server.pid, w.server.pid);
});

test('実行ファイルの実体が設定した tmux と一致するときだけ合図を送り、同じソケットの復旧は1つだけ進める', { skip }, async t => {
  quiet(t);
  const w = holderWorld(t);
  w.first.disconnect();
  const socket = w.first.socket;
  fs.unlinkSync(socket);
  assert.equal(await recoverHolderSocket(socket, { env: w.env, tmux: process.execPath }), false);
  assert.equal(fs.existsSync(socket), false);
  const running = recoverHolderSocket(socket, { env: w.env, tmux });
  assert.equal(recoverHolderSocket(socket, { env: w.env, tmux }), running);
  assert.equal(await running, true);
  await until(() => isHolderSocketReady(socket));
});

test('動作中にソケットが消えたら、停止は合図を送って確認待ちを返し、次のやり直しで同じペインを終了する', { skip }, async t => {
  quiet(t);
  const w = holderWorld(t);
  const pane = w.create(w.first, '7');
  const ledger = createResidentPaneStop({ processStartedAt: startedAt });
  ledger.track('7', pane);
  fs.unlinkSync(w.first.socket);
  assert.throws(() => w.first.command(['list-sessions'])); // 同期の呼び出しは復旧しない
  assert.equal(fs.existsSync(w.first.socket), false);
  const started = Date.now();
  for (let attempt = 0; !pane.exited && attempt < 50; attempt++) {
    try { await ledger.stop('7'); } catch (error) { assert.equal(error.residentPaneUnconfirmed, true); await new Promise(resolve => setTimeout(resolve, 50)); }
  }
  assert.equal(pane.exited, true);
  assert.equal(await w.first.hasPane(pane), false);
  assert.ok(Date.now() - started < 10000);
});

test('ソケットを作り直させる相手は、持ち主・ソケットパス・サーバーの引数が一致し、記録があれば記録と一致する1つだけ', () => {
  const at = 'Mon Dec 28 10:00:00 2026';
  const socket = '/tmp/run/tmux.sock';
  const argv = `/opt/homebrew/bin/tmux -S ${socket} -f /app/tmux-holder.conf new-session -d -s vk-terminals-10 -n holder sleep 2147483647`;
  const line = (pid, command, uid = 501) => `  ${uid}  ${pid} ${at} ${command}`;
  const choose = (lines, record) => chooseHolderServer(parseProcessLines(lines.join('\n')), { socket, uid: 501, record }).server?.pid ?? null;
  const startTime = Date.parse(at) / 1000;
  assert.equal(choose([line(20, argv)]), 20);
  assert.equal(choose([line(20, `tmux: server (${socket})`)]), 20); // 名前を書き換える環境
  assert.equal(choose([line(20, argv, 502)]), null); // 持ち主が違う
  assert.equal(choose([line(20, argv.replace(socket, '/tmp/other/tmux.sock'))]), null);
  assert.equal(choose([line(20, `tmux -S ${socket} -f /app/tmux-holder.conf -C attach-session -t vk-terminals-10`)]), null); // 制御クライアント
  assert.equal(choose([line(20, `/bin/sh -c echo -S ${socket} -f x new-session -d -s vk-terminals-1 -n holder `)]), null);
  assert.equal(choose([line(20, argv), line(21, argv)]), null); // 記録が無く2つ以上
  assert.equal(choose([line(20, argv), line(21, argv)], { pid: 21, startTime, socket }), 21);
  assert.equal(choose([line(20, argv)], { pid: 20, startTime: startTime - 3600, socket }), null); // 記録と起動時刻が違う
  assert.equal(choose([line(20, argv)], { pid: 30, startTime, socket }), null); // 記録と pid が違う
  assert.equal(choose([line(20, argv)], { pid: 30, startTime, socket: '/tmp/other/tmux.sock' }), 20); // 別のソケットの記録は使わない
  const presence = (lines, options) => serverPresence(parseProcessLines(lines.join('\n')), { socket, uid: 501, ...options });
  assert.equal(presence([line(30, 'sleep 1')]), 'absent');
  assert.equal(presence([line(20, argv), line(21, argv)]), 'unconfirmed');
  assert.equal(presence([line(30, 'sleep 1')], { record: { pid: 30, startTime, socket } }), 'unconfirmed'); // 記録のプロセスが生きている
  assert.equal(presence([line(20, argv)], { except: { pid: 20 } }), 'absent'); // 接続しているサーバーは数えない
  assert.equal(presence([line(20, argv), line(21, argv)], { except: { pid: 20 } }), 'unconfirmed');
});

test('接続したサーバーの記録と引き渡し待ちは、stops.json に保存して起動し直しへ引き継ぐ', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-records-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = records => writeStopRecords(dir, records);
  const before = createResidentPaneStop({ save });
  before.rememberServer({ pid: 4321, startTime: 100, socket: '/tmp/run/tmux.sock' });
  before.defer(TOKEN);
  const after = createResidentPaneStop({ save });
  after.load(readStopRecords(dir));
  assert.deepEqual(after.server(), { pid: 4321, startTime: 100, socket: '/tmp/run/tmux.sock' });
  assert.deepEqual(after.deferred(), [{ token: TOKEN, server: { pid: 4321, startTime: 100, socket: '/tmp/run/tmux.sock' } }]);
});

// main.js の locateResidentPane と reattachHeldPane を実物のまま動かす。
function mainWorld(w, holder, { record = () => null, save } = {}) {
  const ptys = new Map();
  const ledger = createResidentPaneStop({ processStartedAt: startedAt, ...(save ? { save } : {}) });
  const context = { tmuxHolder: holder, HOLDER_TMUX: tmux, verifyHolder: () => true,
    resolveHolderPaneAgent: () => ({ hasAgent: false, generation: 0 }), ptys, nextId: 1, residentPaneStop: ledger, residentError, serverProcessEnded, process, console,
    registerTerminalProcess: (id, pane) => ptys.set(id, pane) };
  context.holderConnection = createHolderConnection({ getHolder: () => context.tmuxHolder, setHolder: value => { context.tmuxHolder = value; },
    create: options => w.open({ record, ...options }), socket: () => path.join(w.dir, 'tmux.sock'), env: w.env, tmux, record });
  vm.runInNewContext(`${block('async function locateResidentPane')}\n${block('function reattachHeldPane')}`, context);
  return { context, ptys, ledger };
}

test('一覧から外れて tmux に残るペインは消えたと扱わず、定義を削除すると通常のペインとして引き渡す', { skip }, async t => {
  quiet(t);
  const w = holderWorld(t);
  const pane = w.create(w.first, '7');
  pane.setResidentToken(TOKEN);
  w.first.panes.delete(pane.paneId); // 描画できず、管理対象から外した状態
  const folder = path.join(w.dir, 'resident-agents');
  fs.mkdirSync(folder, { mode: 0o700 });
  fs.writeFileSync(path.join(folder, `${require('../utils/residentAgentFiles').agentKey('one')}-${TOKEN}.launch`), JSON.stringify({ id: 'one', token: TOKEN, holderServer: w.server }), { mode: 0o600 });
  const m = mainWorld(w, w.first);
  const adapter = createResidentAdapter({ dataDirectory: w.dir, files: {}, getPty: id => m.ptys.get(id), listPtys: () => [...m.ptys],
    locatePane: m.context.locateResidentPane, holdPane: id => m.ledger.track(id, m.ptys.get(id)), isPaneHeld: id => m.ledger.tracks(id) });
  const record = { id: 'one', ownerToken: TOKEN, termId: '7' };
  await assert.rejects(adapter.restore(record), error => error.reason === 'restore-failed' && error.matchedToken === TOKEN);
  await assert.rejects(adapter.restore(record), error => error.reason === 'restore-failed');
  assert.equal(m.context.nextId, 8);
  const announced = [];
  const handover = createResidentPaneHandover({ getPty: id => m.ptys.get(id), ledger: m.ledger, reattach: m.context.reattachHeldPane,
    announce: ids => announced.push(ids), notifyUnconfirmed() {} });
  const demoted = adapter.forget('one');
  assert.deepEqual(demoted, ['7']);
  await handover.handOver(demoted);
  assert.deepEqual(announced, [['7']]);
  assert.equal(m.ptys.get('7').paneId, pane.paneId);
  assert.equal(m.ptys.get('7').residentToken, null);
});

test('復元の一覧に無いペインは、消えたと確かめられたときだけ無いと扱う', { skip }, async t => {
  quiet(t);
  const w = holderWorld(t);
  const m = mainWorld(w, w.first);
  const locate = server => m.context.locateResidentPane({ token: TOKEN, server });
  assert.equal(await locate(undefined), null);
  assert.equal(await locate(w.server), null);
  await assert.rejects(locate(await myself()), error => error.reason === 'holder-unreachable'); // 別のサーバーが応答した
  const command = w.first.tmux;
  w.first.tmux = path.join(w.dir, 'missing-tmux'); // 一覧を取れない
  await assert.rejects(locate(w.server));
  w.first.tmux = command;
});

test('接続先が入れ替わって前のサーバーが動いていれば、起動票の記録の有無によらず無いと扱わない', { skip }, async t => {
  quiet(t);
  const w = holderWorld(t);
  const pane = w.create(w.first, '7');
  pane.setResidentToken(TOKEN);
  w.first.disconnect();
  secondServer(w);
  const m = mainWorld(w, null);
  for (const server of [undefined, w.server]) {
    await assert.rejects(m.context.locateResidentPane({ token: TOKEN, server }), error => error.reason === 'holder-unreachable');
  }
  // 入れ替わった先の一覧で、前のサーバーのペインを消えたと扱わない。
  await assert.rejects(m.context.tmuxHolder.hasPane({ paneId: pane.paneId, pid: pane.pid, server: w.server }));
});

test('確かめられない間に定義を削除すると引き渡し待ちを保存し、つながったあとで通常のペインへ渡す', { skip }, async t => {
  quiet(t);
  const w = holderWorld(t);
  const pane = w.create(w.first, '7');
  pane.setResidentToken(TOKEN);
  w.first.disconnect();
  const socket = w.first.socket;
  fs.unlinkSync(socket);
  const folder = path.join(w.dir, 'resident-agents');
  fs.mkdirSync(folder, { mode: 0o700 });
  const { agentKey } = require('../utils/residentAgentFiles');
  fs.writeFileSync(path.join(folder, `${agentKey('one')}-${TOKEN}.launch`), JSON.stringify({ id: 'one', token: TOKEN }), { mode: 0o600 });
  let record = { ...await myself(), socket };
  const m = mainWorld(w, null, { record: () => record, save: records => writeStopRecords(w.dir, records) });
  const adapter = createResidentAdapter({ dataDirectory: w.dir, files: {}, getPty: id => m.ptys.get(id), listPtys: () => [...m.ptys],
    defer: (token, server) => m.ledger.defer(token, server), isPaneHeld: id => m.ledger.tracks(id) });
  adapter.deferUnlisted('one');
  assert.deepEqual(adapter.forget('one'), []);
  assert.deepEqual(readStopRecords(w.dir).handovers.map(item => item.token), [TOKEN]);
  const announced = [];
  const handover = createResidentPaneHandover({ getPty: id => m.ptys.get(id), ledger: m.ledger, reattach: m.context.reattachHeldPane,
    announce: ids => announced.push(ids), notifyUnconfirmed() {}, isListed: token => [...m.ptys.values()].some(item => item.residentToken === token),
    locate: entry => m.context.locateResidentPane(entry) });
  await handover.settle();
  assert.equal(readStopRecords(w.dir).handovers.length, 1);
  assert.deepEqual(announced, []);
  record = { ...w.server, socket };
  for (let attempt = 0; !announced.length && attempt < 50; attempt++) { await handover.settle(); await new Promise(resolve => setTimeout(resolve, 50)); }
  assert.deepEqual(announced, [['7']]);
  assert.equal(m.ptys.get('7').paneId, pane.paneId);
  assert.equal(readStopRecords(w.dir).handovers.length, 0);
});

// ペインのシェルから切り離しても生き続ける子を、1つ起動する。
async function detachedChild(t, w, holder, pane) {
  const file = path.join(w.dir, 'child.pid');
  holder.command(['send-keys', '-t', pane.paneId, `sh -c 'trap "" HUP TERM; exec sleep 60' & echo $! > '${file}'`, 'Enter']);
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim());
  const pid = Number(fs.readFileSync(file, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch (_) {} });
  return pid;
}

test('停止で控えた配下は起動し直しても残り、ペインが消えていても配下の終了を確かめるまで停止を終えない', { skip }, async t => {
  quiet(t);
  const w = holderWorld(t);
  const pane = w.create(w.first, '7');
  pane.setResidentToken(TOKEN);
  const child = await detachedChild(t, w, w.first, pane);
  const before = createResidentPaneStop({ processStartedAt: startedAt, save: records => writeStopRecords(w.dir, records) });
  before.track('7', pane);
  // 終了シグナルが効かないまま、停止が失敗する。シグナルを送る時点で記録がある。
  let recorded = [];
  await assert.rejects(before.stop('7', stopChildren(() => { recorded = readStopRecords(w.dir).panes; })), error => error.residentPaneUnconfirmed === true);
  assert.equal(recorded[0]?.token, TOKEN);
  assert.ok(recorded[0].children.some(([pid]) => pid === child));
  w.first.command(['kill-pane', '-t', pane.paneId]);
  assert.equal(alive(child), true);
  // アプリの起動し直し。
  const after = createResidentPaneStop({ processStartedAt: startedAt, save: records => writeStopRecords(w.dir, records) });
  for (const record of readStopRecords(w.dir).panes) after.carry(record, restoredStopPane(record, () => w.first));
  assert.equal(after.tracks('7'), true);
  after.untrack('7', after.get('7'));
  assert.equal(after.tracks('7'), true); // 配下の終了を確かめるまで外れない
  await assert.rejects(after.stop('7', async () => { throw new Error('unknown'); }), error => error.residentPaneUnconfirmed === true);
  await after.stop('7', stopChildren());
  await until(() => !alive(child));
  assert.equal(after.tracks('7'), false);
  assert.deepEqual(readStopRecords(w.dir).panes, []);
});

test('画面が受け取ったペインも、配下の終了を確かめるまで控え、ペインが消えたら配下を終了する', async () => {
  let present = true;
  const ledger = createResidentPaneStop({ processStartedAt: async () => 'Mon Dec 28 10:00:00 2026' });
  const pane = { isTmuxPane: true, pid: 10, exit() {}, holder: { hasPane: async () => present, killPaneConfirmed: async () => {} } };
  const listed = new Map([['7', pane]]);
  ledger.track('7', pane);
  await assert.rejects(ledger.stop('7', async (_pid, _startedAt, { targets }) => { targets.set(11, 'x'); throw new Error('alive'); }));
  const stopped = [];
  const handover = createResidentPaneHandover({ getPty: id => listed.get(id), ledger, reattach: async () => {}, announce() {}, notifyUnconfirmed() {},
    stopChildren: id => async (_pid, _startedAt, { targets, rootGone }) => { stopped.push([id, [...targets.keys()], rootGone]); } });
  await handover.handOver(['7']);
  handover.acknowledge('7');
  await handover.settle();
  assert.equal(ledger.tracks('7'), true);
  assert.deepEqual(stopped, []);
  present = false; listed.delete('7'); // 利用者がペインを閉じた
  await handover.settle();
  assert.deepEqual(stopped, [['7', [11], true]]);
  assert.equal(ledger.tracks('7'), false);
});

test('同じペインで起動し直す前に控えた配下の終了を確かめ、確かめられなければ起動しない', async t => {
  quiet(t);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-relaunch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createResidentFiles } = require('../utils/residentAgentFiles');
  const panes = new Map();
  let confirmed = true; const order = [];
  const adapter = createResidentAdapter({ dataDirectory: dir, files: createResidentFiles(dir), getPty: id => panes.get(id), listPtys: () => [...panes],
    createPane: async () => { panes.set('7', { setResidentToken() {} }); return { termId: '7' }; }, getStartupDir: () => dir, shell: () => '/bin/sh', executable: process.execPath,
    restart: async (_id, _engine, _command, _isCurrent, configure, _canRestart, afterStop) => { order.push('restart'); configure({}); afterStop(); return true; },
    confirmStopped: async id => { order.push(`confirm ${id}`); if (!confirmed) throw new Error('alive'); } });
  const request = extra => ({ agent: { id: 'one', engine: 'claude', model: '', name: 'one', role: '実装', persona: '', knowledge: [] }, agents: [], token: TOKEN, isCurrent: () => true, onPane() {}, canRestart: () => true, ...extra });
  await adapter.launch(request());
  confirmed = false; order.length = 0;
  await assert.rejects(adapter.launch(request({ termId: '7', token: '22222222-2222-4222-8222-222222222222' })), error => error.reason === 'pane-unconfirmed');
  assert.deepEqual(order, ['confirm 7']);
});

test('配下の控えがあれば、起動票が無い・壊れている・検証で例外になるときも、停止の確認を引き継ぐ', async t => {
  quiet(t);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-pending-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'resident-agents');
  fs.mkdirSync(folder, { mode: 0o700 });
  const { agentKey } = require('../utils/residentAgentFiles');
  const file = path.join(folder, `${agentKey('one')}-${TOKEN}.launch`);
  let pending = '9';
  const listed = new Map();
  const adapter = createResidentAdapter({ dataDirectory: dir, files: {}, getPty: id => listed.get(id), listPtys: () => [...listed], pendingStop: () => pending });
  const record = { id: 'one', ownerToken: TOKEN, termId: '7' };
  const expected = { token: TOKEN, termId: '9', stopPending: true };
  assert.deepEqual(await adapter.restore(record), expected); // 起動票が無い
  for (const ticket of ['{', JSON.stringify({ id: 'one', token: TOKEN, engine: 'unknown' })]) {
    fs.writeFileSync(file, ticket, { mode: 0o600 });
    assert.deepEqual(await adapter.restore(record), expected);
    listed.set('9', { residentToken: TOKEN }); // ペインが一覧にある
    assert.deepEqual(await adapter.restore(record), expected);
    listed.clear();
  }
  pending = null;
  fs.rmSync(file);
  assert.equal(await adapter.restore(record), null); // 控えが無ければ、今までどおり
});

test('起動し直した後の停止と定義の削除は、控えた配下の終了を確かめるまで停止中にも解放にもしない', async t => {
  quiet(t);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-resume-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createResidentFiles, agentKey } = require('../utils/residentAgentFiles');
  const { createResidentRuntime } = require('../utils/residentAgentRuntime');
  const agent = { id: 'one', engine: 'claude', model: '', name: 'one', role: '実装', persona: '', knowledge: [] };
  for (const [removed, stopped, ticket] of [[false, true, 'valid'], [true, false, 'valid'], [false, true, 'missing'], [false, true, 'broken'], [false, true, 'invalid'], [false, false, 'missing'], [true, false, 'missing']]) {
    let launched = 0;
    const files = createResidentFiles(dir);
    files.save({ version: 1, id: 'one', engine: 'claude', stopped, status: 'stopped', termId: '7', ownerToken: TOKEN, conversationId: null, failures: 0, error: '', definitionHash: '' });
    const ticketFile = path.join(dir, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
    fs.rmSync(ticketFile, { force: true });
    if (ticket !== 'missing') fs.writeFileSync(ticketFile, ticket === 'broken' ? '{' : JSON.stringify({ id: 'one', token: TOKEN, engine: ticket === 'valid' ? 'claude' : 'unknown', cwd: dir }), { mode: 0o600 });
    const ledger = createResidentPaneStop({ processStartedAt: async () => 'Mon Dec 28 10:00:00 2026', save: records => writeStopRecords(dir, records) });
    const gone = { isTmuxPane: true, paneId: '%1', pid: 10, residentToken: TOKEN, exit() {}, holder: { hasPane: async () => false } };
    writeStopRecords(dir, { server: null, handovers: [], panes: [{ id: '7', paneId: '%1', pid: 10, server: null, token: TOKEN, children: [[11, 'Mon Dec 28 10:00:01 2026']] }] });
    for (const record of readStopRecords(dir).panes) ledger.carry(record, gone);
    let fail = true; const demoted = [];
    const adapter = createResidentAdapter({ dataDirectory: dir, files, getPty: () => undefined, listPtys: () => [], send() {},
      pendingStop: token => ledger.pending().find(([, owner]) => owner === token)?.[0] || null,
      holdPane: () => {}, isPaneHeld: id => ledger.tracks(id),
      stopPane: id => ledger.stop(id, async (_pid, _startedAt, { targets }) => { if (fail) throw new Error('alive'); targets.clear(); }) });
    const runtime = createResidentRuntime({ files, ...adapter, launch: async () => { launched++; throw new Error('no pane'); }, notify: state => { if (state.deleted) demoted.push(...state.demoted); } });
    adapter.setRuntime(runtime);
    await runtime.reconcile({ agents: [agent], error: '' });
    if (removed) await runtime.reconcile({ agents: [], error: '' });
    assert.equal(ledger.hasChildren('7'), true);
    assert.equal(readStopRecords(dir).panes.length, 1);
    assert.equal(launched, 0);
    if (removed) {
      // ペインが消えて引き渡せないので、引き渡しが配下の終了の確認を引き継ぐ。
      assert.deepEqual(demoted, ['7']);
    } else {
      assert.equal(runtime.states()[0].status, 'error');
      assert.equal(runtime.states()[0].reason, stopped ? 'stop-failed' : 'pane-unconfirmed', ticket);
    }
    fail = false;
    if (removed) {
      const handover = createResidentPaneHandover({ getPty: () => undefined, ledger, reattach: async () => {}, announce() {}, notifyUnconfirmed() {},
        stopChildren: () => async (_pid, _startedAt, { targets }) => { targets.clear(); } });
      await handover.handOver(demoted);
    } else {
      await runtime.tick();
      if (stopped) {
        assert.equal(runtime.states()[0].status, 'stopped', ticket);
        assert.equal(runtime.states()[0].termId, null);
        assert.equal(launched, 0);
      } else assert.equal(launched, 1); // 停止の確認を終えてから起動へ進む
    }
    assert.equal(ledger.tracks('7'), false, ticket);
    assert.deepEqual(readStopRecords(dir).panes, []);
    await runtime.close();
  }
});

test('画面の受け取りの応答と端末の準備完了は、主フレームからのものだけを扱う', () => {
  const handlers = new Map(); const calls = [];
  const context = { ipcMain: { on: (name, callback) => handlers.set(name, callback), emit: name => calls.push(name) },
    residentPaneHandover: { acknowledge: id => calls.push(id) }, ptys: new Map([['7', { beginReplay() {} }]]), outputReplay: { hold() {} },
    isInternalBrowserSender: event => event.frame === 'main' };
  for (const name of ['resident-agents:demoted-ack', 'terminal:adopt-ready']) {
    const start = main.indexOf(`ipcMain.on('${name}'`);
    vm.runInNewContext(main.slice(start, main.indexOf('\n});', start) + 4), context);
  }
  handlers.get('resident-agents:demoted-ack')({ frame: 'sub' }, '7');
  handlers.get('terminal:adopt-ready')({ frame: 'sub' }, { id: '7' });
  assert.deepEqual(calls, []);
  handlers.get('resident-agents:demoted-ack')({ frame: 'main' }, '7');
  handlers.get('terminal:adopt-ready')({ frame: 'main' }, { id: '7' });
  assert.deepEqual(calls, ['7', 'terminal:restore-ready']);
});

test('画面の準備ができたら、終了を確認できないペインの今の数を渡し直す', async () => {
  let handler; const sent = [];
  let count = 2;
  const context = { ipcMain: { on: (_name, callback) => { handler = callback; } }, markScreenDocumentReady() {}, pushMenuUpdate() {}, pushWidgetUpdate() {},
    startResidents() {}, SETUP_SHELL: true, residentPaneHandover: { unconfirmed: () => count } };
  const start = main.indexOf("ipcMain.on('terminal:renderer-ready'");
  vm.runInNewContext(main.slice(start, main.indexOf('\n});', start) + 4), context);
  const event = { sender: { send: (...args) => sent.push(args) } };
  await handler(event);
  count = 0;
  await handler(event);
  assert.deepEqual(sent, [['resident-agents:pane-unconfirmed', 2]]);
});
