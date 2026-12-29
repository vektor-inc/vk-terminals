'use strict';
// アプリを起動し直したあとも、前から動いていた常駐エージェントが相談ルームを使えること（#827）。
// 実物のアダプター・ランタイム・専用の入口（residentPaneAccess）・MCP サーバー・相談ルームをつなぎ、ペインと CLI だけを偽物にする。
// 「アプリの起動し直し」は、同じデータフォルダ・同じペインのまま、本体の側をすべて作り直して表す。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResidentAdapter } = require('../utils/residentAgentAdapter');
const { createResidentRuntime } = require('../utils/residentAgentRuntime');
const { createResidentPaneStop, readStopRecords, writeStopRecords } = require('../utils/residentPaneStop');
const { createResidentFiles, RESTRICTION_VERSION } = require('../utils/residentAgentFiles');
const { createResidentPaneAccess } = require('../utils/residentPaneAccess');
const { createResidentRoom } = require('../utils/residentRoom');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createResidentDeliveryLog } = require('../utils/residentDeliveryLog');
const mcp = require('../utils/residentPaneMcp');
const Delay = require('../utils/residentRoomDelay');

const AGENT = { id: 'one', engine: 'claude', model: '', name: '見回り役', role: '作業ペインを見る', persona: '', knowledge: [] };
const LSTART = 'Sun Dec 20 10:00:00 2026';
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function screenOf(kind) {
  const base = { engine: 'claude', status: 'idle', structuralWaiting: false, lastOutputTime: 0, bracketedPaste: true, cursorX: 2, cursorY: 1,
    lines: [{ text: '────' }, { text: '❯ ' }, { text: '────' }, { text: '? for shortcuts' }] };
  if (kind === 'prose') return { ...base, status: 'waiting', cursorY: 2, lines: [{ text: 'どちらの案で進めますか？' }, ...base.lines] };
  if (kind === 'running') return { ...base, status: 'running' };
  if (kind === 'structural') return { ...base, status: 'waiting', structuralWaiting: true };
  // 以下は、文章の入力待ちに、待つべき条件が重なった画面。
  const prose = screenOf.bind(null, 'prose');
  if (kind === 'external') return { ...prose(), externalWaiting: true };
  if (kind === 'background') return { ...prose(), backgroundWorkRunning: true };
  if (kind === 'composing') return { ...prose(), composing: true };
  if (kind === 'draft') { const s = prose(); s.lines[2] = { text: '❯ draft' }; s.cursorX = 7; return s; }
  if (kind === 'recent') return { ...prose(), lastOutputTime: Date.now() + 60000 };
  return base;
}

// データフォルダ・ペインなど、アプリを起動し直しても残るもの。
function machine(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sockets = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-'));
  t.after(() => fs.rmSync(sockets, { recursive: true, force: true }));
  const m = { base, sockets, panes: new Map(), screen: 'idle', restarts: 0, delivered: [], agent: AGENT, composing: new Set(), imeStarts: new Map(), ime: 0, input: 0, hold: null, submit: true, pending: [], clock: 0 };
  m.ticketDirectory = path.join(base, 'resident-agents');
  m.ticket = () => path.join(m.ticketDirectory, fs.readdirSync(m.ticketDirectory).find(name => name.endsWith('.launch')));
  m.log = () => {
    try { return fs.readFileSync(path.join(base, 'resident-delivery-log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  // 動いている CLI の結果ファイル（ランナーが書くもの）。
  m.startCli = () => {
    const ticket = m.ticket();
    const config = JSON.parse(fs.readFileSync(ticket, 'utf8'));
    fs.writeFileSync(ticket + '.result', JSON.stringify({ token: config.token, pid: 4242, lstart: LSTART, exited: false, conversationId: config.sessionId }), { mode: 0o600 });
  };
  m.editTicket = edit => {
    const ticket = m.ticket();
    const config = JSON.parse(fs.readFileSync(ticket, 'utf8'));
    edit(config);
    fs.writeFileSync(ticket, JSON.stringify(config), { mode: 0o600 });
  };
  // 起動票を、制限の版が古い（版なし、または古い版の）ものに見立てる。定義の識別値は当時の式で入れる。
  m.age = version => m.editTicket(config => {
    delete config.restrictionVersion;
    if (version !== undefined) config.restrictionVersion = version;
    config.definitionHash = sha(version === undefined ? AGENT : { restrictionVersion: version, agent: AGENT });
  });
  return m;
}

// main.js の配達の入口（deliverResidentNotice）を、変換の状態を差し替えて取り出す。
function mainDeliver(m, runtime) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const code = source.slice(source.indexOf('async function deliverResidentNotice('), source.indexOf('let visibleResidentRoom'));
  return new Function('residentRuntime', 'imeComposing', 'imeStarts', 'externalSends', `${code}\nreturn deliverResidentNotice;`)(
    runtime, m.composing, m.imeStarts, { holdForPaneSend: () => () => {} });
}

// 本体の 1 回分の起動。
async function app(t, m) {
  let adapter; let runtime; let room;
  const files = createResidentFiles(m.base);
  const access = createResidentPaneAccess({
    resolveSource: who => {
      const termId = adapter.paneOf(who);
      if (!termId) return null;
      const epoch = runtime.paneAccessEpoch({ ...who, termId }, { definition: m.agent });
      return Number.isSafeInteger(epoch) ? { termId, name: m.agent.name, epoch, isCurrent: () => adapter.paneOf(who) === termId, inHandoff: () => false } : null;
    },
    getStates: () => [{ termId: '2', engine: 'claude', displayTitle: '作業', status: 'idle' }], isOpen: id => id === '2' || m.panes.has(id), isResident: () => false,
    send: async () => ({ result: 'delivered' }), socketDirectory: m.sockets,
    room: { post: async args => { await m.beforePost?.(); return room.post(args); }, readForResident: (...args) => room.readForResident(...args), listForResident: (...args) => room.listForResident(...args) },
  });
  t.after(() => access.close());
  await access.ready;
  const processes = new Map([[4242, { pid: 4242, ppid: 1, lstart: LSTART }], [4243, { pid: 4243, ppid: 4242, lstart: LSTART }]]);
  // 本体と同じく、終了の指示を始めた印は stops.json に保存し、開き直したアプリが読む。
  const ledger = createResidentPaneStop({ save: records => writeStopRecords(m.base, records) });
  ledger.load(readStopRecords(m.base));
  adapter = createResidentAdapter({ dataDirectory: m.base, files, paneAccess: access, holdPane: id => ledger.track(id, m.panes.get(id)), listProcesses: async () => { m.onListProcesses?.(); return (await m.listHook?.(processes)) || m.processes || processes; },
    listPtys: () => [...m.panes], getPty: id => m.panes.get(id), getStartupDir: () => m.base,
    createPane: async () => {
      m.panes.set('5', { cwd: m.base, isTmuxPane: true, windowId: '@5', residentToken: null, setResidentToken(value) { this.residentToken = value; } });
      return { termId: '5' };
    },
    shell: () => '/bin/zsh', executable: process.execPath, restoreLifecycle: async () => { m.onRestoreLifecycle?.(); }, send() {}, stopPane: async id => { if (m.stopPaneFails) throw new Error('cannot stop'); m.panes.delete(id); },
    restart: async (termId, engine, command, isCurrent, configure, canRestart, afterStop, beforeTerminate, onSignal) => {
      configure({});
      await m.onRestart?.();
      if (!canRestart()) return 'deferred';
      if (beforeTerminate && beforeTerminate() !== true) return 'deferred';
      onSignal?.(); // 本体と同じく、終了の指示を送る直前に知らせる。
      await m.onStop?.();
      if (m.stopFails) return false;
      m.restarts += 1; afterStop(); return true;
    } });
  const log = createResidentDeliveryLog(m.base);
  runtime = createResidentRuntime({ files, ...adapter, log, stopMarks: ledger, latestDefinition: () => { if (m.nextRead) { const read = m.nextRead; m.nextRead = null; return read.value; } return m.unreadable ? undefined : m.agent; }, now: () => Date.now() + m.clock,
    restartHold: () => m.hold, screen: async () => { m.onScreen?.(); return screenOf(m.screen); }, isScreenCurrent: () => true,
    handoff: { measure: async () => ({ percent: 1 }), threshold: () => 90, removeSummaries() {}, userInputRevision: () => m.input,
      humanInput: { mark: () => m.ime, changedSince: (id, mark) => m.ime !== mark },
      pending: { list: () => m.pending, setState() {}, remove: () => { m.pending = []; } },
      deliverText: async ({ text, onSubmitted, shouldContinue }) => { if (!m.submit) { m.onCleanup?.(); return 'not-sent'; } if (m.onPaste) { await m.onPaste(); if (!shouldContinue()) { m.onCleanup?.(); return 'not-sent'; } } m.delivered.push(text); onSubmitted?.(); return 'delivered'; } } });
  adapter.setRuntime(runtime);
  const roomFiles = createRoomFiles(m.base);
  const removeFile = roomFiles.remove.bind(roomFiles);
  roomFiles.remove = (...args) => (m.removeFile ? m.removeFile(...args) : removeFile(...args));
  room = createResidentRoom({ files: roomFiles, log, listDefinitions: () => ({ agents: [{ id: m.agent.id, name: m.agent.name }] }),
    isStopped: id => runtime.isStopped(id), stopMark: id => runtime.stopRevision(id), canDeliver: (id, options) => runtime.canDeliver(id, options),
    deliver: (id, text, options) => (m.useMain ? mainDeliver(m, runtime)(id, text, options) : runtime.deliverRoom(id, text, options)), maxRounds: () => 10, autoPump: false, warn: () => {} });
  const call = async (name, args = {}, accessFile = m.ticket() + '.access') => {
    const reply = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, accessFile);
    return { isError: reply.result.isError, text: reply.result.content[0].text };
  };
  const accessText = () => fs.readFileSync(m.ticket() + '.access', 'utf8');
  let closed = false;
  const quit = async () => { if (closed) return; closed = true; await room.close(); await runtime.close(); access.close(); };
  t.after(quit);
  await runtime.reconcile({ agents: [m.agent], error: '' });
  return { runtime, room, call, accessText, quit, adapter };
}

// 起動し直す前の状態を作る: 常駐が起動して動き、入口を使える。
async function running(t) {
  const m = machine(t);
  const first = await app(t, m);
  m.startCli();
  await first.runtime.tick();
  assert.equal((await first.call('list_panes')).isError, false);
  m.restarts = 0;
  return { m, first };
}

async function useAllTools(second) {
  const posted = await second.call('post_to_room', { text: '起動し直しのあとの投稿です' });
  assert.equal(posted.isError, false, posted.text);
  const thread = JSON.parse(posted.text).thread;
  const read = await second.call('read_room_thread', { thread });
  assert.equal(read.isError, false, read.text);
  assert.ok(read.text.includes('起動し直しのあとの投稿です'));
  const panes = await second.call('list_panes');
  assert.equal(panes.isError, false, panes.text);
}

const mention = second => second.room.post({ author: { kind: 'human' }, text: '@見回り役 確認してください' });

test('#827 同じ版で起動した常駐は、アプリを起動し直しても道具を使え、待機中へ発言が届く', async t => {
  const { m, first } = await running(t);
  await first.quit();
  const second = await app(t, m);
  await second.runtime.tick();
  await useAllTools(second);
  assert.equal((await mention(second)).ok, true);
  await second.room.pump();
  assert.equal(m.delivered.length, 1);
  assert.equal(m.restarts, 0);
});

for (const version of [undefined, 1]) {
  const label = version === undefined ? '版なし' : `版${version}`;

  test(`#827 ${label}の起動票で文章の入力待ちの常駐は、アプリの起動し直しのあと、今の版への起動し直しが行われる`, async t => {
    const { m, first } = await running(t);
    await first.quit();
    m.age(version);
    m.screen = 'prose';
    const second = await app(t, m);
    await second.runtime.tick();
    assert.equal(m.restarts, 1);
    assert.equal(JSON.parse(fs.readFileSync(m.ticket(), 'utf8')).restrictionVersion, RESTRICTION_VERSION);
    m.startCli();
    await second.runtime.tick();
    await useAllTools(second);
  });

  test(`#827 ${label}の起動票の常駐は、起動し直しを待つ間も道具を使え、入力待ちになれば発言が届く`, async t => {
    const { m, first } = await running(t);
    const before = first.accessText();
    await first.quit();
    m.age(version);
    m.screen = 'running';
    const second = await app(t, m);
    await second.runtime.tick();
    await second.runtime.tick();
    assert.equal(m.restarts, 0, '処理中は起動し直さない');
    assert.notEqual(second.accessText(), before, '接続情報を書き直す');
    await useAllTools(second);
    assert.equal((await mention(second)).ok, true);
    await second.room.pump();
    assert.equal(m.delivered.length, 0, '処理中には届けない');
    // 起動し直しを始める周期の確認より先に、配達の周期が来た場合。
    m.screen = 'prose';
    await second.room.pump();
    assert.equal(m.delivered.length, 1);
  });
}

test('#827 起動し直しを進めている間は、終了する古い CLI へ発言を届けない', async t => {
  const { m, first } = await running(t);
  await first.quit();
  m.age(undefined);
  m.screen = 'running';
  const second = await app(t, m);
  await second.runtime.tick(); // 生存を確かめた（配達できる）状態にする。
  let release; const gate = new Promise(resolve => { release = resolve; });
  let entered; const reached = new Promise(resolve => { entered = resolve; });
  m.onRestart = () => { entered(); return gate; };
  m.screen = 'prose';
  const ticking = second.runtime.tick();
  await reached;
  const result = await second.runtime.deliverRoom('one', '新着');
  release();
  await ticking;
  assert.deepEqual(result, { status: 'not-sent', reason: 'starting' });
  assert.equal(m.delivered.length, 0);
});

test('#827 文章の入力待ちでも、待つ条件が重なる間は起動し直さない', async t => {
  const { m, first } = await running(t);
  await first.quit();
  m.age(undefined);
  m.screen = 'structural';
  const second = await app(t, m);
  for (const screen of ['structural', 'external', 'background', 'composing', 'draft', 'recent', 'running']) {
    m.screen = screen;
    await second.runtime.tick();
    assert.equal(m.restarts, 0, screen);
  }
  m.screen = 'prose';
  await second.runtime.tick();
  assert.equal(m.restarts, 1);
});

test('#827 定義の編集も、文章の入力待ちなら起動し直して反映する', async t => {
  const { m, first } = await running(t);
  await first.quit();
  m.agent = { ...AGENT, role: '別の役割' };
  m.screen = 'prose';
  const second = await app(t, m);
  await second.runtime.tick();
  assert.equal(m.restarts, 1);
});

// 許可を緩めるのは、制限の版だけが古く、定義の内容が同じ場合だけ。
const REFUSED = {
  '定義の内容が変わった': m => { m.age(undefined); m.agent = { ...AGENT, role: '別の役割' }; },
  '起動票の版が現行より新しい': m => m.age(RESTRICTION_VERSION + 1),
  '起動票の版が不正（0）': m => m.age(0),
  '起動票の版が不正（文字列）': m => m.age('1'),
  '起動票の識別値が別の版の式で作られている': m => { m.age(1); m.editTicket(config => { config.definitionHash = sha(AGENT); }); },
  '起動票の識別値が無い': m => { m.age(undefined); m.editTicket(config => { delete config.definitionHash; }); },
};
for (const [label, change] of Object.entries(REFUSED)) {
  test(`#827 ${label}ときは、今までどおり接続情報を書き直さず、発言も届けない`, async t => {
    const { m, first } = await running(t);
    const before = first.accessText();
    await first.quit();
    change(m);
    m.screen = 'running';
    const second = await app(t, m);
    await second.runtime.tick();
    await second.runtime.tick();
    assert.equal(second.accessText(), before);
    assert.equal((await second.call('list_panes')).isError, true);
    m.screen = 'idle';
    const result = await second.runtime.deliverRoom('one', '新着');
    assert.deepEqual(result, { status: 'not-sent', reason: 'definition-changed' });
    assert.equal(m.delivered.length, 0);
  });
}

test('#827 版が古い常駐でも、定義を読めない・停止・持ち主の不一致では、入口を許可しない', async t => {
  const { m, first } = await running(t);
  await first.quit();
  m.age(undefined);
  m.screen = 'running';
  const second = await app(t, m);
  await second.runtime.tick();
  const ownerToken = JSON.parse(fs.readFileSync(m.ticket(), 'utf8')).token;
  const who = { residentId: 'one', ownerToken, termId: '5' };
  assert.ok(second.runtime.isPaneAccessAllowed(who, { definition: AGENT }));
  assert.equal(second.runtime.isPaneAccessAllowed(who, { definition: undefined }), false, '定義を読めない');
  assert.equal(second.runtime.isPaneAccessAllowed(who, { definition: null }), false, '定義が無い');
  assert.equal(second.runtime.isPaneAccessAllowed({ ...who, ownerToken: '22222222-2222-4222-8222-222222222222' }, { definition: AGENT }), false);
  assert.equal(second.runtime.isPaneAccessAllowed({ ...who, termId: '6' }, { definition: AGENT }), false);
  await second.runtime.stop('one');
  assert.equal(second.runtime.isPaneAccessAllowed(who, { definition: AGENT }), false, '停止');
});

test('#827 見送った理由は、変わったときと解消したときだけ記録し、本文やパスは書かない', async t => {
  const { m, first } = await running(t);
  await first.quit();
  m.age(undefined);
  m.screen = 'running';
  const second = await app(t, m);
  await second.runtime.tick();
  await second.runtime.tick();
  const posted = await mention(second);
  await second.room.pump();
  await second.room.pump();
  m.screen = 'structural';
  await second.room.pump();
  await second.runtime.tick();
  m.screen = 'idle';
  await second.room.pump();
  m.clock += 10 * 60_000; // 届けた発言の送信から 10 分。
  await second.runtime.tick();
  const lines = m.log();
  const pick = kind => lines.filter(line => line.kind === kind).map(line => [line.outcome, line.reason, line.detail]);
  assert.deepEqual(pick('delivery'), [['deferred', 'busy', 'running'], ['deferred', 'waiting', 'structural'], ['resolved', undefined, undefined]]);
  assert.deepEqual(pick('restart'), [['deferred', 'busy', 'running'], ['deferred', 'waiting', 'structural'], ['resolved', undefined, undefined]]);
  assert.ok(lines.every(line => line.resident === 'one' && Number.isFinite(Date.parse(line.time))));
  assert.ok(lines.every(line => line.thread === (line.kind === 'delivery' ? posted.thread : undefined)));
  const file = path.join(m.base, 'resident-delivery-log.jsonl');
  const raw = fs.readFileSync(file, 'utf8');
  for (const secret of ['確認してください', '見回り役', m.base, 'credential']) assert.ok(!raw.includes(secret), secret);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

// 版の古い起動票で、処理中のため起動し直しを待っている状態を作る。
async function waitingToRestart(t, prepare = () => {}) {
  const { m, first } = await running(t);
  await first.quit();
  prepare(m);
  m.age(undefined);
  m.screen = 'running';
  const second = await app(t, m);
  await second.runtime.tick();
  return { m, second };
}
const restartReasons = m => m.log().filter(line => line.kind === 'restart').map(line => line.detail);

const SUBMISSIONS = {
  '相談ルームの発言': async ({ m, second }) => { await mention(second); m.screen = 'prose'; await second.room.pump(); },
  '画面から送った文': async ({ m, second }) => { m.screen = 'idle'; assert.deepEqual(await second.runtime.handoff.sendNow('one', '依頼'), { ok: true }); m.screen = 'prose'; },
  '預かった文': async ({ m }) => { m.screen = 'idle'; }, // 預かった文は、起動し直しを待つ状態を作る前に置いてある。
};
for (const [label, submit] of Object.entries(SUBMISSIONS)) {
  test(`#827 ${label}を届けたあと 10 分間は起動し直さない`, async t => {
    const f = await waitingToRestart(t, label === '預かった文' ? m => { m.pending = [{ id: 'p1', text: '依頼', state: 'queued' }]; } : undefined);
    await submit(f);
    await f.second.runtime.tick();
    assert.equal(f.m.delivered.length, 1);
    f.m.screen = 'prose';
    f.m.clock += 10 * 60_000 - 5_000;
    await f.second.runtime.tick();
    await f.second.runtime.tick();
    assert.equal(f.m.restarts, 0);
    assert.ok(restartReasons(f.m).includes('turn-pending'));
    f.m.clock += 5_000;
    await f.second.runtime.tick();
    assert.equal(f.m.restarts, 1);
  });
}

test('#827 10 分を過ぎても、画面が処理中の間は起動し直さない', async t => {
  const f = await waitingToRestart(t);
  await SUBMISSIONS['相談ルームの発言'](f);
  f.m.screen = 'running';
  f.m.clock += 10 * 60_000;
  await f.second.runtime.tick();
  assert.equal(f.m.restarts, 0);
});

test('#827 送信が成立しなかったときは、起動し直しを延期しない', async t => {
  const f = await waitingToRestart(t);
  f.m.submit = false;
  await SUBMISSIONS['相談ルームの発言'](f);
  await f.second.runtime.tick();
  assert.equal(f.m.restarts, 1);
});

// 画面を取ったあと、終了する直前までに状態が変わった場合。
const CHANGED_BEFORE_STOP = {
  '変換を始めた': [m => { m.ime += 1; }, () => {}, 'composing'],
  '打鍵した': [m => { m.input += 1; }, () => {}, 'user-input'],
  '外部指定の入力待ちになった': [m => { m.hold = 'external'; }, m => { m.hold = null; }, 'external'],
  '裏の作業が始まった': [m => { m.hold = 'background-work'; }, m => { m.hold = null; }, 'background-work'],
};
for (const [label, [change, restore, detail]] of Object.entries(CHANGED_BEFORE_STOP)) {
  test(`#827 終了の直前に${label}ときは、起動し直さない`, async t => {
    const { m, second } = await waitingToRestart(t);
    m.screen = 'prose';
    m.onRestart = () => change(m);
    await second.runtime.tick();
    assert.equal(m.restarts, 0);
    assert.ok(restartReasons(m).includes(detail), restartReasons(m).join());
    m.onRestart = null;
    restore(m);
    await second.runtime.tick();
    assert.equal(m.restarts, 1);
  });
}

const whoOf = m => ({ residentId: 'one', ownerToken: JSON.parse(fs.readFileSync(m.ticket(), 'utf8')).token, termId: '5' });

test('#827 起動し直しの停止を始めたら、道具の受け付けを止める', async t => {
  const { m, second } = await waitingToRestart(t);
  const who = whoOf(m);
  const accessFile = m.ticket() + '.access';
  let during;
  m.onStop = async () => {
    during = { tool: (await second.call('list_panes', {}, accessFile)).isError,
      allowed: second.runtime.isPaneAccessAllowed(who, { definition: AGENT }),
      renewal: second.runtime.isPaneAccessAllowed(who, { definition: AGENT, ignoreHold: true }) };
  };
  m.screen = 'prose';
  await second.runtime.tick();
  assert.deepEqual(during, { tool: true, allowed: false, renewal: false });
  m.startCli();
  await second.runtime.tick();
  await useAllTools(second);
});

test('#827 停止の前に起動し直しを延期したときは、道具の受け付けを続ける', async t => {
  const { m, second } = await waitingToRestart(t);
  const who = whoOf(m);
  const before = second.runtime.paneAccessEpoch(who, { definition: AGENT });
  m.screen = 'prose';
  m.onRestart = () => { m.hold = 'external'; };
  await second.runtime.tick();
  assert.equal(second.runtime.paneAccessEpoch(who, { definition: AGENT }), before);
});

test('#839 起動し直しで終了を確かめられないときは、回数に数えず、終了をやり直して起動するまで受け付けない', async t => {
  const { m, second } = await waitingToRestart(t);
  const who = whoOf(m);
  m.screen = 'prose';
  m.stopFails = true;
  for (let i = 0; i < 4; i++) await second.runtime.tick();
  assert.equal(second.runtime.isPaneAccessAllowed(who, { definition: AGENT }), false);
  const state = second.runtime.states()[0];
  assert.deepEqual([state.reason, state.failures, m.restarts], ['pane-unconfirmed', 0, 0]);
  m.stopFails = false;
  m.screen = 'running'; // やり直しは、画面の入力欄を待たない。
  await second.runtime.tick();
  assert.equal(m.restarts, 1);
  m.startCli();
  await second.runtime.tick();
  await useAllTools(second);
});

test('A8: 終了を確かめられないままアプリを開き直しても、起動し直すまで道具を受け付けない', async t => {
  const { m, second } = await waitingToRestart(t);
  m.screen = 'prose';
  m.stopFails = true;
  await second.runtime.tick();
  await second.quit();
  m.screen = 'running';
  const third = await app(t, m);
  const who = whoOf(m);
  await third.runtime.tick();
  await third.runtime.tick();
  assert.equal(third.runtime.isPaneAccessAllowed(who, { definition: AGENT }), false);
  assert.equal((await third.call('list_panes')).isError, true, '接続情報を再発行しない');
  m.stopFails = false;
  await third.runtime.tick();
  assert.equal(m.restarts, 1);
  m.startCli();
  await third.runtime.tick();
  await useAllTools(third);
});

// 停止に失敗したあと「再開」して、同じ CLI のまま受け付けを保留している状態を作る。
async function held(t) {
  const { m, second } = await waitingToRestart(t);
  const who = whoOf(m);
  m.screen = 'running'; // 起動し直しは見送る。
  m.stopPaneFails = true;
  await assert.rejects(second.runtime.stop('one'));
  m.stopPaneFails = false;
  await second.runtime.resume('one');
  assert.equal(second.runtime.isPaneAccessAllowed(who, { definition: AGENT }), false);
  return { m, second, who };
}

test('#827 停止できず元の CLI が残ったときは、生存を確かめて接続情報を更新してから受け付ける', async t => {
  const { m, second, who } = await held(t);
  const accessFile = m.ticket() + '.access';
  const old = m.ticket() + '.access.old';
  fs.copyFileSync(accessFile, old);
  await second.runtime.tick();
  assert.notEqual(second.accessText(), fs.readFileSync(old, 'utf8'), '接続情報は新しい値に置き換わる');
  assert.equal((await second.call('list_panes', {}, old)).isError, true, '古い接続情報は使えない');
  assert.equal(second.runtime.isPaneAccessAllowed(who, { definition: AGENT }), true);
  await useAllTools(second);
  assert.equal(m.restarts, 0);
});

function editResult(m, edit) {
  const file = m.ticket() + '.result';
  fs.writeFileSync(file, JSON.stringify(edit(JSON.parse(fs.readFileSync(file, 'utf8')))), { mode: 0o600 });
}
const CLI = { pid: 4243, ppid: 4242, lstart: LSTART, stat: 'S+' };
const table = (...children) => new Map([[4242, { pid: 4242, ppid: 1, lstart: LSTART }], ...children.map(child => [child.pid, child])]);
const STILL_HELD = {
  'CLI が終了している': m => { const file = m.ticket() + '.result'; fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), exited: true }), { mode: 0o600 }); },
  '生存を確かめられない': m => { m.processes = new Map([[4242, { pid: 4242, ppid: 1, lstart: LSTART }]]); },
  'CLI が終了状態': m => { m.processes = table({ ...CLI, stat: 'Z+' }); },
  '持ち主のペインが変わった': m => { m.onListProcesses = () => { m.panes.set('5', { ...m.panes.get('5') }); }; },
  'プロセス一覧の取得中に CLI が終了する': m => { m.onListProcesses = () => editResult(m, result => ({ ...result, exited: true })); },
  'プロセス一覧の取得中に起動結果が読めなくなる': m => { m.onListProcesses = () => fs.writeFileSync(m.ticket() + '.result', '{', { mode: 0o600 }); },
  'プロセス一覧の取得中に起動結果の PID が変わる': m => { m.onListProcesses = () => editResult(m, result => ({ ...result, pid: 5000 })); },
  'プロセス一覧の取得中に起動結果の持ち主が変わる': m => { m.onListProcesses = () => editResult(m, result => ({ ...result, token: 'other' })); },
};
for (const [label, change] of Object.entries(STILL_HELD)) {
  test(`#827 停止に失敗して再開したあと、${label}ときは、保留を解かない`, async t => {
    const { m, second, who } = await held(t);
    change(m);
    await second.runtime.tick();
    await second.runtime.tick();
    assert.equal(second.runtime.isPaneAccessAllowed(who, { definition: AGENT }), false);
  });
}

// 更新前のランナーの起動結果は、ランナーの PID と開始時刻だけを持つ。CLI の生存は子プロセスの有無で確かめる。
test('#827 更新前のランナーが書いた起動結果でも、子のコマンドによらず、同じ CLI のまま道具と配達が戻る', async t => {
  const { m, first } = await running(t);
  await first.quit();
  const second = await app(t, m);
  await second.runtime.tick();
  await useAllTools(second);
  assert.equal((await mention(second)).ok, true);
  await second.room.pump();
  assert.equal(m.delivered.length, 1);
  assert.equal(m.restarts, 0);
});

test('#827 受け付けの保留を解いたあとに CLI が終了したら、道具の受け付けを止める', async t => {
  const { m, second, who } = await held(t);
  await second.runtime.tick();
  assert.equal((await second.call('list_panes')).isError, false);
  m.processes = new Map();
  await second.runtime.tick();
  assert.equal(second.adapter.paneOf(who), null);
});

test('#827 接続情報を再発行した起動は、起動結果を確かめられない間は道具を受け付けない', async t => {
  const { m, first } = await running(t);
  await first.quit();
  const second = await app(t, m);
  await second.runtime.tick();
  const file = m.ticket() + '.result';
  const saved = fs.readFileSync(file, 'utf8');
  for (const broken of ['{', JSON.stringify({ ...JSON.parse(saved), token: 'other' }), null]) {
    if (broken === null) fs.rmSync(file); else fs.writeFileSync(file, broken, { mode: 0o600 });
    assert.equal((await second.call('list_panes')).isError, true, String(broken));
  }
  fs.writeFileSync(file, saved, { mode: 0o600 });
  assert.equal((await second.call('list_panes')).isError, true, '次の生存確認までは止めたまま');
  await second.runtime.tick();
  assert.equal((await second.call('list_panes')).isError, false);
});

// 生存確認の結果ごとの環境。確認の周期を回したあと環境を元へ戻すため、そのあとの受け付けは、確認の結果で決まる。
const OUTCOMES = {
  true: () => {},
  null: m => { m.processes = table(); },
  false: m => { m.processes = new Map(); },
  exited: m => editResult(m, result => ({ ...result, exited: true })),
  '例外': m => { fs.writeFileSync(m.ticket() + '.result', '{', { mode: 0o600 }); },
};
async function probe(m, outcome, run) {
  const file = m.ticket() + '.result';
  const saved = fs.readFileSync(file, 'utf8');
  OUTCOMES[outcome](m);
  try { return await run(); } finally {
    m.processes = null;
    if (fs.existsSync(file)) fs.writeFileSync(file, saved, { mode: 0o600 });
  }
}

// 接続情報を再発行した起動。上限の前: [受け付け, 自動の起動の回数, 状態, 失敗の回数]
const BEFORE_LIMIT = {
  true: [true, 0, 'running', 0],
  null: [false, 0, 'running', 0],
  false: [false, 1, 'running', 1],
  exited: [false, 1, 'running', 1],
  '例外': [false, 0, 'error', 0], // 確認の例外は、異常の表示になる。
};
for (const [outcome, expected] of Object.entries(BEFORE_LIMIT)) {
  test(`#827 再発行した起動で生存確認が ${outcome} のとき（上限の前）`, async t => {
    const { m, first } = await running(t);
    await first.quit();
    const second = await app(t, m);
    await second.runtime.tick();
    const accessFile = m.ticket() + '.access';
    await probe(m, outcome, () => second.runtime.tick());
    const accepted = !(await second.call('list_panes', {}, accessFile)).isError;
    const state = second.runtime.states()[0];
    assert.deepEqual([accepted, m.restarts, state.status, state.failures], expected);
    if (expected[1] === 0) { // 次に true になったら、受け付けを戻す。
      await second.runtime.tick();
      assert.equal((await second.call('list_panes')).isError, false);
    }
  });
}

// 受け付けを保留しているペイン: 受け付けは true の間だけ。
for (const outcome of Object.keys(OUTCOMES)) {
  test(`#827 再発行した起動で生存確認が ${outcome} のとき（停止に失敗して再開したあと）`, async t => {
    const { m, second, who } = await held(t);
    await probe(m, outcome, () => second.runtime.tick());
    assert.equal(second.runtime.isPaneAccessAllowed(who, { definition: AGENT }), outcome === 'true');
    if (['false', 'exited'].includes(outcome)) return; // 終了が分かった起動は、起動し直す。元の持ち主は受け付けない。
    await second.runtime.tick();
    assert.equal((await second.call('list_panes')).isError, false);
  });
}

// 再発行していない通常の起動: 終了が確定した場合（false・exited）だけ受け付けない。
for (const outcome of Object.keys(OUTCOMES)) {
  test(`#827 再発行していない起動で生存確認が ${outcome} のとき`, async t => {
    const { m, first } = await running(t);
    const who = whoOf(m);
    await probe(m, outcome, () => first.adapter.alive({ termId: '5', token: who.ownerToken, engine: 'claude' }).catch(() => {}));
    assert.equal(first.adapter.paneOf(who), ['false', 'exited'].includes(outcome) ? null : '5');
  });
}

// 起動票が古くなってから、起動結果が 1 周期だけ見つからない場合。
function hideResult(m) {
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(m.ticket(), old, old);
  const file = m.ticket() + '.result';
  const saved = fs.readFileSync(file, 'utf8');
  fs.rmSync(file);
  return () => fs.writeFileSync(file, saved, { mode: 0o600 });
}

test('#827 受け付けを保留しているペインで起動結果が一時的に見つからなくても、生存を確かめられたら道具を使える', async t => {
  const { m, second, who } = await held(t);
  const show = hideResult(m);
  await second.runtime.tick();
  assert.equal((await second.call('list_panes')).isError, true);
  show();
  await second.runtime.tick();
  assert.equal((await second.call('list_panes')).isError, false);
});

test('#827 起動結果を確かめた起動は、一時的に見つからなくても起動し直さない', async t => {
  const { m, first } = await running(t);
  await first.quit();
  const second = await app(t, m);
  await second.runtime.tick();
  const show = hideResult(m);
  await second.runtime.tick();
  assert.equal(m.restarts, 0);
  show();
  await second.runtime.tick();
  assert.equal((await second.call('list_panes')).isError, false);
});

test('#827 新しいペインで起動した常駐は、接続情報を再発行せずに道具の受け付けを始める', async t => {
  const m = machine(t);
  const first = await app(t, m);
  m.startCli();
  assert.equal(first.runtime.isPaneAccessAllowed(whoOf(m), { definition: AGENT }), true);
  const before = first.accessText();
  await first.runtime.tick();
  assert.equal(first.accessText(), before);
});

test('#827 復元の 1 回目に確かめた起動結果は、その直後に見つからなくても起動の時間切れにしない', async t => {
  const { m, first } = await running(t);
  await first.quit();
  let show;
  m.onRestoreLifecycle = () => { show ||= hideResult(m); };
  const second = await app(t, m);
  await second.runtime.tick();
  assert.equal(m.restarts, 0);
  show();
  await second.runtime.tick();
  assert.equal((await second.call('list_panes')).isError, false);
});

test('#827 要求のときに確かめた起動結果は、そのあと見つからなくても起動の時間切れにしない', async t => {
  const m = machine(t);
  const first = await app(t, m);
  m.startCli();
  m.restarts = 0;
  assert.equal((await first.call('list_panes')).isError, false);
  hideResult(m);
  await first.runtime.tick();
  assert.equal(m.restarts, 0);
});

const settleTurns = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
// 1 回目のプロセス一覧の取得だけを、release するまで止める。
function holdFirstList(m, first, later) {
  let release; let calls = 0;
  const held = new Promise(resolve => { release = resolve; });
  m.listHook = async processes => {
    calls += 1;
    if (calls > 1) return later(processes);
    await held;
    return first(processes);
  };
  return { release, calls: () => calls };
}

for (const [label, earlier, latest, accepted] of [
  ['先の確認が true で、あとの確認が null', processes => processes, () => table(), false],
  ['先の確認が null で、あとの確認が true', () => table(), processes => processes, true],
]) {
  test(`#827 復元直後の確認と周期の確認は順番に行う（${label}）`, async t => {
    const { m, first } = await running(t);
    await first.quit();
    const hold = holdFirstList(m, earlier, latest);
    const second = await app(t, m);
    await settleTurns();
    assert.equal(hold.calls(), 1, '復元直後の確認が始まっている');
    const tick = second.runtime.tick();
    await settleTurns();
    hold.release();
    await tick;
    await settleTurns();
    assert.equal(!(await second.call('list_panes')).isError, accepted);
  });
}

// 通常の起動の持ち主に、生存確認を直接呼ぶ。
async function directChecks(t) {
  const { m, first } = await running(t);
  const record = { termId: '5', token: whoOf(m).ownerToken, engine: 'claude' };
  return { m, first, record };
}

test('#827 前の生存確認が例外で終わっても、次の確認は進む', async t => {
  const { m, first, record } = await directChecks(t);
  const file = m.ticket() + '.result';
  const saved = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{', { mode: 0o600 });
  const failed = first.adapter.alive(record);
  const next = first.adapter.alive(record);
  await assert.rejects(failed);
  await assert.rejects(next);
  fs.writeFileSync(file, saved, { mode: 0o600 });
  assert.equal(await first.adapter.alive(record), true);
});

test('#827 持ち主が変わったら前の持ち主の確認を待たず、順番待ちの前の持ち主の確認は結果を返さない', async t => {
  const { m, first, record } = await directChecks(t);
  const hold = holdFirstList(m, processes => processes, processes => processes);
  const held = first.adapter.alive(record);
  const queued = first.adapter.alive(record);
  await settleTurns();
  assert.equal(hold.calls(), 1, '同じ持ち主の確認は順番に始める');
  const nextOwner = randomUUID();
  await first.adapter.launch({ agent: AGENT, agents: [AGENT], token: nextOwner, termId: '5', isCurrent: () => true, canRestart: () => true, onPane: () => {} });
  m.startCli();
  assert.equal(await first.adapter.alive({ ...record, token: nextOwner }), true);
  hold.release();
  assert.equal(await held, null); // 前の起動票は消えているため、不明。
  assert.equal(await queued, null);
  assert.equal(hold.calls(), 2, '順番待ちだった前の持ち主の確認は、プロセス一覧を取得しない');
});

// 投稿の要求を受け付けたあと、保存の前で change を行う。
async function postAcross(second, m, change) {
  let failure = null; // 要求の処理の中の失敗は応答に隠れるため、応答のあとで投げ直す。
  m.beforePost = async () => { m.beforePost = null; try { await change(); } catch (error) { failure = error; } };
  const posted = await second.call('post_to_room', { text: '受け付け済みの投稿です' });
  if (failure) throw failure;
  return posted;
}

async function reissued(t) {
  const { m, first } = await running(t);
  await first.quit();
  const second = await app(t, m);
  await second.runtime.tick();
  return { m, second, who: whoOf(m) };
}

test('#827 受け付けを止めたら認可の改訂番号を 1 回だけ進め、生存確認が true に戻ったら新しい要求を受け付ける', async t => {
  const { m, second, who } = await reissued(t);
  const before = second.runtime.paneAccessEpoch(who, { definition: AGENT });
  const posted = await postAcross(second, m, async () => {
    m.processes = table();
    await second.runtime.tick();
    assert.equal(second.runtime.paneAccessEpoch(who, { definition: AGENT }), before + 1);
    await second.runtime.tick();
    assert.equal(second.adapter.paneOf(who), null);
    assert.equal(second.runtime.paneAccessEpoch(who, { definition: AGENT }), before + 1);
    m.processes = null;
    await second.runtime.tick();
  });
  assert.equal(posted.isError, true, posted.text);
  await useAllTools(second);
});

for (const [label, broken] of [
  ['起動結果が読めない', () => '{'],
  ['起動結果の持ち主が違う', result => JSON.stringify({ ...result, token: 'other' })],
  ['起動結果に終了の印がある', result => JSON.stringify({ ...result, exited: true })],
  ['起動結果の持ち主が違い終了の印もある', result => JSON.stringify({ ...result, token: 'other', exited: true })],
]) {
  test(`#827 要求の確認で${label}ために受け付けを止めたら、認可の改訂番号を 1 回だけ進める`, async t => {
    const { m, second, who } = await reissued(t);
    const before = second.runtime.paneAccessEpoch(who, { definition: AGENT });
    const file = m.ticket() + '.result';
    const saved = fs.readFileSync(file, 'utf8');
    const posted = await postAcross(second, m, async () => {
      fs.writeFileSync(file, broken(JSON.parse(saved)), { mode: 0o600 });
      assert.equal(second.adapter.paneOf(who), null);
      assert.equal(second.adapter.paneOf(who), null);
      assert.equal(second.runtime.paneAccessEpoch(who, { definition: AGENT }), before + 1);
      fs.writeFileSync(file, saved, { mode: 0o600 });
      assert.equal(second.adapter.paneOf(who), null, '次の生存確認までは止めたまま');
      await second.runtime.tick();
    });
    assert.equal(posted.isError, true, posted.text);
    await useAllTools(second);
  });
}

test('#827 再発行していない起動は、起動結果が読めなくても認可の改訂番号を進めない', async t => {
  const { m, first } = await running(t);
  const who = whoOf(m);
  const before = first.runtime.paneAccessEpoch(who, { definition: AGENT });
  fs.writeFileSync(m.ticket() + '.result', '{', { mode: 0o600 });
  assert.equal(first.adapter.paneOf(who), null);
  assert.equal(first.runtime.paneAccessEpoch(who, { definition: AGENT }), before);
});

for (const [label, arrange, skip] of [
  ['まだ書かれていない', file => fs.rmSync(file, { force: true }), false],
  ['開けない', file => fs.chmodSync(file, 0o000), process.getuid?.() === 0 || process.platform === 'win32'],
]) {
  test(`#839: 再発行していない起動は、起動結果が${label}ときは受け付けを変えない`, { skip }, async t => {
    const { m, first } = await running(t);
    const who = whoOf(m);
    arrange(m.ticket() + '.result');
    assert.equal(first.adapter.paneOf(who), '5');
  });
}

// 配達の途中で認可の改訂番号が進んでも、定義の内容が変わっていなければ、配達ログには定義の変更と書かない。
// 画面へ渡す理由（waitReason）は、どちらの場合も変えない。
const holdAccess = ({ m, second, who }) => {
  const file = m.ticket() + '.result';
  const saved = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{', { mode: 0o600 });
  assert.equal(second.adapter.paneOf(who), null);
  fs.writeFileSync(file, saved, { mode: 0o600 });
};
const editDefinition = ({ m }) => { m.agent = { ...AGENT, role: '別の役割' }; };
const unreadable = ({ m }) => { m.unreadable = true; };
// 画面の確認は、配達前の確認（canDeliver）と配達の中で 1 回ずつ行う。2 回目が配達の中。
const STAGES = {
  '配達の開始時': (m, change) => { let done = false; m.onScreen = () => { if (!done) { done = true; change(); } }; },
  '画面の取得中': (m, change) => { let count = 0; m.onScreen = () => { if (++count === 2) change(); }; },
  '貼り付けから Enter までの間': (m, change) => { m.onPaste = () => { m.onPaste = null; change(); }; },
};
for (const [stage, label, change, reason, detail] of [
  ['配達の開始時', '定義が読めなくなる', unreadable, 'unknown', 'access-changed'],
  ['配達の開始時', '定義の内容が変わる', editDefinition, 'definition-changed', 'access-denied'],
  ['画面の取得中', '受け付けが止まる', holdAccess, 'unknown', 'access-changed'],
  ['画面の取得中', '定義の内容が変わる', editDefinition, 'definition-changed', 'revision-changed'],
  ['貼り付けから Enter までの間', '受け付けが止まる', holdAccess, 'unknown', 'access-changed'],
  ['貼り付けから Enter までの間', '定義の内容が変わる', editDefinition, 'definition-changed', 'paste-aborted'],
]) {
  test(`#827 ${stage}に${label}ときの配達ログの理由は ${reason}（${detail}）`, async t => {
    const context = await reissued(t);
    const { m, second } = context;
    m.screen = 'idle';
    const posted = await mention(second);
    const logged = m.log().length;
    STAGES[stage](m, () => change(context));
    await second.room.pump();
    assert.equal(m.delivered.length, 0);
    assert.deepEqual(m.log().slice(logged).map(line => [line.kind, line.outcome, line.reason, line.detail]), [['delivery', 'deferred', reason, detail]]);
    const [delivery] = (await second.room.readFull(posted.thread)).thread.deliveries;
    assert.equal(delivery.state, 'unread');
    assert.equal(delivery.waitReason, Delay.reasonOf('definition-changed'));
    if (change === editDefinition) return;
    m.onScreen = null;
    m.unreadable = false;
    await second.runtime.tick();
    await second.room.pump();
    assert.equal(m.delivered.length, 1, '次の周期で届く');
  });
}

// 貼り付けを中止したあとの後片付けを待つ間に状況が変わっても、配達ログの理由は、中止を決めた時点のもののままにする。
const typeByUser = ({ m }) => { m.input += 1; };
const revertDefinition = ({ m }) => { m.agent = AGENT; };
for (const [label, cause, during, reason, detail] of [
  ['受け付けの停止で中止し、後片付け中に定義を編集する', holdAccess, editDefinition, 'unknown', 'access-changed'],
  ['定義の編集で中止し、後片付け中に定義を元へ戻す', editDefinition, revertDefinition, 'definition-changed', 'paste-aborted'],
  ['利用者の入力で中止し、後片付け中に受け付けが止まる', typeByUser, holdAccess, 'input-not-empty', 'paste-aborted'],
]) {
  test(`#827 ${label}ときの配達ログは、中止した時点の理由のまま`, async t => {
    const context = await reissued(t);
    const { m, second } = context;
    m.screen = 'idle';
    const posted = await mention(second);
    const logged = m.log().length;
    m.onPaste = () => { m.onPaste = () => {}; cause(context); };
    m.onCleanup = () => during(context);
    await second.room.pump();
    assert.equal(m.delivered.length, 0);
    assert.deepEqual(m.log().slice(logged).map(line => [line.kind, line.outcome, line.reason, line.detail]), [['delivery', 'deferred', reason, detail]]);
    const [delivery] = (await second.room.readFull(posted.thread)).thread.deliveries;
    assert.equal(delivery.state, 'unread');
    assert.equal(delivery.waitReason, Delay.reasonOf('definition-changed')); // 画面へ渡す理由は変えない。
  });
}

// 配達をやめる判断と配達ログの分類は、同じ 1 回の定義の読み取りを使う。次の読み取りだけを別の値にして、読み直しを見分ける。
const EDITED = { ...AGENT, role: '別の役割' };
for (const [label, first, rest, reason, detail] of [
  ['定義が変わったと読んだ直後に元へ戻る', EDITED, AGENT, 'definition-changed', null],
  ['定義を読めなかった直後に編集後が見える', undefined, EDITED, 'unknown', 'access-changed'],
]) {
  for (const [stage, changed] of [['配達の開始時', 'access-denied'], ['画面の取得中', 'revision-changed'], ['貼り付けから Enter までの間', 'paste-aborted']]) {
    test(`#827 ${stage}に${label}ときの配達ログは、判断に使った読み取りで分類する`, async t => {
      const { m, second } = await reissued(t);
      m.screen = 'idle';
      await mention(second);
      const logged = m.log().length;
      STAGES[stage](m, () => { m.agent = rest; m.nextRead = { value: first }; });
      await second.room.pump();
      assert.equal(m.delivered.length, 0);
      assert.deepEqual(m.log().slice(logged).map(line => [line.reason, line.detail]), [[reason, detail || changed]]);
    });
  }
}

// 本体（main.js）の入口を通し、貼り付けたあとに呼び出し側が拒否したときの配達ログを確かめる。
async function throughMain(t) {
  const context = await reissued(t);
  const { m, second } = context;
  m.screen = 'idle';
  m.useMain = true;
  const posted = await mention(second);
  const logged = m.log().length;
  const lines = () => m.log().slice(logged).map(line => [line.kind, line.outcome, line.reason, line.detail]);
  const delivery = async () => (await second.room.readFull(posted.thread)).thread.deliveries[0];
  return { ...context, posted, lines, delivery };
}

for (const [label, compose] of [
  ['変換が始まった', m => { m.imeStarts.set('5', 1); m.composing.add('5'); }],
  ['変換が始まって終わった', m => { m.imeStarts.set('5', 1); }],
]) {
  test(`#827 貼り付けたあとに${label}ための中止は、配達ログに変換中と記録する`, async t => {
    const { m, second, lines, delivery } = await throughMain(t);
    m.onPaste = () => { m.onPaste = null; compose(m); };
    await second.room.pump();
    assert.equal(m.delivered.length, 0);
    assert.deepEqual(lines(), [['delivery', 'deferred', 'input-not-empty', 'composing']]);
    assert.equal((await delivery()).state, 'unread');
    assert.equal((await delivery()).waitReason, Delay.reasonOf(undefined)); // 画面へ渡す理由は変えない。
  });
}

test('#827 削除に失敗したスレッドは、削除中の拒否と記録し、後片付け中に始まった変換を理由にしない', async t => {
  const { m, second, posted, lines, delivery } = await throughMain(t);
  let fail; let removing;
  m.onPaste = async () => {
    m.onPaste = null;
    await new Promise(started => {
      m.removeFile = () => new Promise((resolve, reject) => { fail = () => reject(new Error('remove failed')); started(); });
      removing = second.room.remove(posted.thread);
    });
    m.onCleanup = () => { m.composing.add('5'); fail(); };
  };
  await second.room.pump();
  assert.equal((await removing).ok, false);
  assert.equal(m.delivered.length, 0);
  assert.deepEqual(lines(), [['delivery', 'deferred', 'not-sent', 'thread-deleting']]);
  assert.equal((await delivery()).state, 'unread');
});

test('#827 続けない判断をせずに断られた貼り付けは、後片付け中に変換が始まっても理由を変えない', async t => {
  const { m, second, lines } = await throughMain(t);
  m.submit = false;
  m.onCleanup = () => { m.composing.add('5'); };
  await second.room.pump();
  assert.deepEqual(lines(), [['delivery', 'deferred', 'not-sent', 'paste-aborted']]);
});
