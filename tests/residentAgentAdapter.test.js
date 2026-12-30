'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { residentError } = require('../utils/residentAgentErrors');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createResidentAdapter, isResidentPane } = require('../utils/residentAgentAdapter');
const { createResidentRuntime } = require('../utils/residentAgentRuntime');
const { createResidentFiles, agentKey, atomicWrite } = require('../utils/residentAgentFiles');
const TOKEN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-adapter-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory);
  files.writeInstructions('one', 'ROLE');
  const panes = new Map();
  const notifications = [];
  const stopped = []; const failStop = new Set(); const cleared = [];
  const adapter = createResidentAdapter({ dataDirectory: directory, files,
    listPtys: () => [...panes], getPty: id => panes.get(id),
    stopPane: async id => { if (failStop.has(id)) throw new Error('cannot stop'); stopped.push(id); panes.delete(id); },
    restoreLifecycle: async () => {}, send: (...args) => notifications.push(args),
  });
  function add(id, token) {
    panes.set(id, { isTmuxPane: true, windowId: '@' + id, residentToken: token, setResidentToken(value) { cleared.push([id, value]); this.residentToken = value; } });
    const file = path.join(directory, 'resident-agents', `${agentKey('one')}-${token}.launch`);
    atomicWrite(file, JSON.stringify({ id: 'one', token, engine: 'codex', definitionHash: 'hash', conversationId: OTHER }));
    atomicWrite(file + '.result', JSON.stringify({ token, pid: 123, exited: true, conversationId: OTHER }));
  }
  return { adapter, add, notifications, directory, stopped, failStop, cleared, panes };
}

test('保持役の token と起動票を照合し、保存前に変わったペイン番号も復元する', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  const restored = await f.adapter.restore({ id: 'one', termId: '2', ownerToken: OTHER });
  assert.equal(restored.termId, '9');
  assert.equal(restored.token, TOKEN);
  assert.equal(restored.conversationId, OTHER);
  assert.equal(f.adapter.owns('9'), true);
  assert.deepEqual(f.notifications, []); // 常駐の保護は印で持つ。閉じるロックを画面へ送らない
});

test('同じ定義を名乗る保持ペインが複数なら推測で1件を選ばない', async t => {
  const f = fixture(t);
  f.add('2', TOKEN); f.add('3', OTHER);
  await assert.rejects(f.adapter.restore({ id: 'one' }), /Multiple resident panes/);
  assert.equal(f.adapter.owns('2'), true);
});

test('A3: 所有者が一致しない停止は成功として返さない', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  await f.adapter.restore({ id: 'one' });
  await assert.rejects(f.adapter.stop({ termId: '9', token: OTHER }), /ownership mismatch/);
});

test('A2: 非同期プロセス表の取得失敗は不明、PIDの消失だけを死亡とする', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-生存-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  const file = path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  atomicWrite(file, JSON.stringify({ id: 'one', token: TOKEN, engine: 'codex' }));
  atomicWrite(file + '.result', JSON.stringify({ token: TOKEN, pid: 123, lstart: 'Fri Dec 18 10:00:00 2026', exited: false }));
  let table;
  const adapter = createResidentAdapter({ dataDirectory: directory, files, listPtys: () => [['9', { isTmuxPane: true, windowId: '@9', residentToken: TOKEN }]],
    getPty: () => ({}), restoreLifecycle: async () => { throw new Error('timeout'); }, send() {},
    listProcesses: async () => { if (!table) throw new Error('timeout'); return table; } });
  await adapter.restore({ id: 'one' });
  assert.equal(await adapter.alive({ termId: '9', token: TOKEN }), null);
  // ランナーだけが動いていて、CLI（子プロセス）がまだ無いあいだは、生存とは言わない（起動に失敗しているかもしれない）。
  table = new Map([[123, { pid: 123, ppid: 1, lstart: 'Fri Dec 18 10:00:00 2026' }]]);
  assert.equal(await adapter.alive({ termId: '9', token: TOKEN }), null);
  table.set(124, { pid: 124, ppid: 123, lstart: 'Fri Dec 18 10:00:01 2026' });
  assert.equal(await adapter.alive({ termId: '9', token: TOKEN }), true);
  table.clear();
  assert.equal(await adapter.alive({ termId: '9', token: TOKEN }), false);
});

test('A5/A6: 所有権の移行前の失敗では旧ペインを解放せず、実際の開始フォルダを記録する', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-replace-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  const file = path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  atomicWrite(file, JSON.stringify({ id: 'one', token: TOKEN, engine: 'codex', cwd: directory }));
  let stopped = 0; let candidate;
  const candidatePath = path.join(directory, 'resident-agents', `${agentKey('one')}-${OTHER}.launch`);
  const adapter = createResidentAdapter({ dataDirectory: directory, files,
    listPtys: () => [['9', { isTmuxPane: true, windowId: '@9', residentToken: TOKEN }]],
    getPty: () => ({ cwd: directory }), getStartupDir: () => '/does/not/exist',
    restoreLifecycle: async () => {}, send() {},
    shell: () => '/bin/zsh', executable: process.execPath,
    stopPane: async () => { stopped++; },
    restart: async () => { candidate = JSON.parse(fs.readFileSync(candidatePath)); throw new Error('staging failed'); } }); // 失敗の時点の候補の起動票を控える
  await adapter.restore({ id: 'one' });
  await assert.rejects(adapter.launch({ agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex', model: '' }, agents: [],
    conversationId: null, token: OTHER, termId: '9', isCurrent: () => true }), error => !error.residentPaneReleased && !error.residentStopFailed); // 旧ペインには触れず、終了も試みていない
  assert.equal(stopped, 0);
  assert.equal(adapter.owns('9'), true);
  assert.equal(candidate.cwd, fs.realpathSync(directory)); // 失敗の時点の候補には、実際の開始フォルダが入っていた
  assert.equal(fs.existsSync(candidatePath), false); // 取り消された候補は残さない（A84。以前は残ることを前提にしていた）
  await adapter.stop({ termId: '9', token: TOKEN });
  assert.equal(stopped, 1);
});


test('A7: Claude Code のフックで更新した ID をランナーの古い ID で戻さない', async t => {
  const f = fixture(t); f.add('9', TOKEN);
  await f.adapter.restore({ id: 'one', conversationId: OTHER });
  const launchPath = path.join(f.directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  const config = JSON.parse(fs.readFileSync(launchPath));
  atomicWrite(launchPath, JSON.stringify({ ...config, engine: 'claude' }));
  const remembered = [];
  f.adapter.setRuntime({ rememberConversation: (...args) => remembered.push(args) });
  f.adapter.rememberSession('9', TOKEN);
  await f.adapter.alive({ termId: '9', token: TOKEN, engine: 'claude' });
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0][2], TOKEN);
  const restored = await f.adapter.restore({ id: 'one', conversationId: OTHER });
  // 起動票も更新され、復元後に元の ID へ戻らない。
  assert.equal(restored.conversationId, TOKEN);
});

test('A5: 初回起動と後始末が両方失敗してもペインの所有権を調停側へ渡す', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-initial-failure-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  let registered;
  const adapter = createResidentAdapter({ dataDirectory: directory, files, getPty: () => ({}), getStartupDir: () => directory,
    createPane: async () => ({ termId: '9' }), send() {}, shell: () => '/bin/zsh', executable: process.execPath,
    restart: async () => { throw new Error('prepare failed'); }, stopPane: async () => { throw new Error('stop failed'); } });
  await assert.rejects(adapter.launch({ agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex' }, agents: [],
    token: TOKEN, isCurrent: () => true, onPane: id => { registered = id; } }), error => error.residentStopFailed === true); // 片付けの終了に失敗した印
  assert.equal(registered, '9');
  assert.equal(adapter.owns('9'), true);
});

for (const conversationId of [null, OTHER]) {
  test(`A17: 新規会話では古いcwdを捨てて設定の開始フォルダを使う (${conversationId})`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-cwd-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const files = createResidentFiles(directory);
    let created;
    const adapter = createResidentAdapter({ dataDirectory: directory, files, getPty: () => null, getStartupDir: () => directory,
      createPane: async cwd => { created = cwd; return { termId: '9' }; }, send() {}, shell: () => '/bin/zsh', executable: process.execPath,
      restart: async (id, engine, cmd, current, prepare) => { prepare({}); return true; } });
    await adapter.launch({ agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex' }, agents: [],
      cwd: os.tmpdir(), conversationId, token: TOKEN, isCurrent: () => true, onPane() {} });
    assert.equal(created, fs.realpathSync(directory));
  });
}
for (const cleanupFails of [false, true]) {
  test(`A18: 異常表示ペインの書き込み失敗も所有権を登録して回収する (${cleanupFails})`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-error-pane-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    let stopped = 0, registered;
    const adapter = createResidentAdapter({ dataDirectory: directory, getStartupDir: () => directory,
      createPane: async () => ({ termId: '9' }), stopPane: async () => { stopped++; if (cleanupFails) throw new Error('cleanup failed'); } });
    // 専用フォルダを用意しないことで atomicWrite を必ず失敗させる。
    await assert.rejects(adapter.retainErrorPane({ id: 'one' }, owned => { registered = owned; }),
      error => (error.residentStopFailed === true) === cleanupFails && (error.residentPaneReleased === true) === !cleanupFails);
    assert.equal(registered.termId, '9'); assert.equal(stopped, 1);
    assert.equal(adapter.owns('9'), cleanupFails);
  });
}

test('常駐ペインの保護の判定を揃える: 有効な形式のトークンと、その名前の起動票があるペインだけが常駐。トークンが無ければフォルダも読まない', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-judge-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const pane = token => ({ isTmuxPane: true, windowId: '@1', residentToken: token });
  // フォルダを読めない: トークンを持つペインは常駐、持たないペインは通常。
  assert.equal(isResidentPane(directory, pane(TOKEN)), true);
  assert.equal(isResidentPane(directory, pane(null)), false);
  assert.equal(isResidentPane(directory, pane('not-a-uuid')), false);
  assert.equal(isResidentPane(directory, undefined), false);
  fs.mkdirSync(path.join(directory, 'resident-agents'), { recursive: true });
  assert.equal(isResidentPane(directory, pane(TOKEN)), false); // 起動票が無い
  // 起動票の中身は見ない（名前だけ）。
  fs.writeFileSync(path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`), '{broken');
  assert.equal(isResidentPane(directory, pane(TOKEN)), true);
  assert.equal(isResidentPane(directory, pane(OTHER)), false);
  fs.writeFileSync(path.join(directory, 'resident-agents', `short-${OTHER}.launch`), '{}');
  assert.equal(isResidentPane(directory, pane(OTHER)), false); // 鍵が64桁の16進でない名前は対象外
});

test('定義の無い常駐ペインは通常のペイン: 起動票の鍵が今の定義のどれかに一致するときだけ常駐。定義を読めない（null）ときは起動票の名前だけで決める', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-definition-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'resident-agents'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`), '{}');
  const pane = { residentToken: TOKEN };
  assert.equal(isResidentPane(directory, pane, ['one', 'two']), true);
  assert.equal(isResidentPane(directory, pane, ['two']), false);
  assert.equal(isResidentPane(directory, pane, []), false); // 定義が0件（読めていて空）
  assert.equal(isResidentPane(directory, pane, null), true); // 定義を読めない
  assert.equal(isResidentPane(directory, pane), true);
  assert.equal(isResidentPane(directory, { residentToken: null }, ['one']), false);
  fs.rmSync(path.join(directory, 'resident-agents'), { recursive: true });
  assert.equal(isResidentPane(directory, pane, ['two']), true); // 起動票のフォルダを読めないときはトークンだけで常駐
});

test('常駐ペインの保護の判定を揃える: 復元は保持役の一覧で受け取ったトークンを使い、照会しない。起動票の中身が違えば引き継がない', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  const file = path.join(f.directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  atomicWrite(file, JSON.stringify({ id: 'another', token: TOKEN, engine: 'codex' }));
  await assert.rejects(f.adapter.restore({ id: 'one' }), error => error.reason === 'ticket-mismatch'); // 中身の ID が違う
});

test('定義の無い常駐ペインの扱いを揃える: 手放したペインは所有を外し、復元でも停止でも二度と対象にしない（終了に失敗していても）', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  await f.adapter.restore({ id: 'one' });
  assert.equal(f.adapter.owns('9'), true);
  f.failStop.add('9'); // 終了に失敗するペイン
  await assert.rejects(f.adapter.stop({ termId: '9', token: TOKEN }), /cannot stop/);
  assert.equal(f.adapter.owns('9'), true);
  assert.deepEqual(f.adapter.forget('one'), ['9']); // 終了できなかったので手放す（動いているペインの番号を返す）
  assert.equal(f.adapter.owns('9'), false);
  assert.deepEqual(f.cleared, [['9', null]]); // 手放した事実は、ペインのトークンを消すことで表す
  assert.equal(f.panes.get('9').residentToken, null);
  assert.equal(await f.adapter.restore({ id: 'one' }), null); // ペインが残っていても、あとから所有し直さない
  assert.equal(f.adapter.owns('9'), false);
  await assert.rejects(f.adapter.stop({ termId: '9', token: TOKEN }), error => error.reason === 'ownership-mismatch');
  assert.deepEqual(f.stopped, []); // 手放したあとは終了を試みない
});

test('定義の無い常駐ペインを手放す処理を揃える: 手放しは所有を外してトークンを消し、動いているペインの番号だけを返す。tmux の消去に失敗しても手放す', async t => {
  const f = fixture(t);
  f.add('9', TOKEN); f.add('8', OTHER);
  await f.adapter.restore({ id: 'one' }).catch(() => {}); // 同じ定義を名乗る2枚: 全候補を所有する
  assert.equal(f.adapter.owns('9') && f.adapter.owns('8'), true);
  f.panes.get('8').setResidentToken = function () { this.residentToken = null; throw new Error('tmux failed'); }; // メモリは先に消え、tmux への指示だけ失敗する
  const originalWarn = console.warn; console.warn = () => {};
  let ids;
  try { ids = f.adapter.handOff(['9', '8', '7']); } finally { console.warn = originalWarn; } // 7 は終了済み
  assert.deepEqual(ids, ['9', '8']);
  assert.equal(f.adapter.owns('9') || f.adapter.owns('8'), false);
  assert.equal(f.panes.get('9').residentToken, null);
  assert.equal(await f.adapter.restore({ id: 'one' }).catch(() => 'x'), null); // トークンの無いペインは、定義が戻っても復元の照合に一致しない
});

test('定義の無い常駐ペインを手放す処理を揃える: 保持役を使わないペイン（トークンを持たない）も、所有を外して番号を返す', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  await f.adapter.restore({ id: 'one' });
  f.panes.set('9', {}); // トークンを設定する関数を持たないペイン
  assert.deepEqual(f.adapter.forget('one'), ['9']);
  assert.equal(f.adapter.owns('9'), false);
});

test('A39: ペインの終了後の起動票の削除の失敗は、停止の失敗にしない', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  await f.adapter.restore({ id: 'one' });
  const original = fs.rmSync;
  fs.rmSync = () => { throw new Error('EACCES'); };
  try { await f.adapter.stop({ termId: '9', token: TOKEN }); } finally { fs.rmSync = original; }
  assert.deepEqual(f.stopped, ['9']);
  assert.equal(f.adapter.owns('9'), false);
});

test('常駐のペインへのトークンの設定は、設定とメモリの値を一緒に更新する', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-token-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory);
  const sets = [];
  const pane = { isTmuxPane: true, windowId: '@5', residentToken: null, setResidentToken(token) { sets.push(token); this.residentToken = token; } };
  const adapter = createResidentAdapter({ dataDirectory: directory, files, listPtys: () => [['5', pane]], getPty: () => pane,
    createPane: async () => ({ termId: '5' }), getStartupDir: () => directory, shell: () => '/bin/zsh', executable: process.execPath,
    restart: async (termId, engine, command, isCurrent, configure, canRestart, afterStop) => { configure({ backgroundWorkSettingsPath: '/tmp/x' }); assert.deepEqual(sets, []); afterStop(); return true; }, // 持ち主の切り替えは、旧 CLI の終了のあと（afterStop）
    restoreLifecycle: async () => {}, send() {}, stopPane: async () => {} });
  const result = await adapter.launch({ agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex', model: '' }, agents: [],
    conversationId: null, token: TOKEN, isCurrent: () => true, onPane() {}, canRestart: () => true });
  assert.equal(result.termId, '5');
  assert.deepEqual(sets, [TOKEN]);
  assert.equal(pane.residentToken, TOKEN);
});

// A75: 既存のペインを使う再起動で、旧 CLI の終了のあとに起動へ至らなかった失敗には residentCliStopped の印が付く。終了の前の取り消しには付かない。
for (const [label, restart, marked] of [
  ['終了のあとに失敗', async (id, engine, cmd, current, prepare, canRestart, afterStop) => { prepare({}); afterStop(); throw new Error('write failed'); }, true],
  ['終了のあとに取り消し', async (id, engine, cmd, current, prepare, canRestart, afterStop) => { prepare({}); afterStop(); return false; }, true],
  ['終了の前に取り消し（isCurrent が偽）', async () => false, false],
  ['終了の前に保留（deferred）', async () => 'deferred', false],
]) {
  test(`A75: 既存のペインの再起動の印 (${label})`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-cli-stopped-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const files = createResidentFiles(directory); files.writeInstructions('one', '');
    let behave = async (id, engine, cmd, current, prepare) => { prepare({}); return true; };
    const adapter = createResidentAdapter({ dataDirectory: directory, files, getPty: () => ({}), getStartupDir: () => directory,
      createPane: async () => ({ termId: '9' }), send() {}, shell: () => '/bin/zsh', executable: process.execPath,
      restart: (...args) => behave(...args), stopPane: async () => {} });
    const request = { agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex' }, agents: [], isCurrent: () => true, onPane() {}, canRestart: () => true };
    await adapter.launch({ ...request, token: TOKEN });
    behave = restart;
    const outcome = await adapter.launch({ ...request, token: OTHER, termId: '9' }).then(value => ({ value }), error => ({ error }));
    if (label.includes('deferred')) { assert.deepEqual(outcome.value, { cancelled: true }); return; }
    assert.equal(outcome.error.residentCliStopped === true, marked);
  });
}

// A84: 候補の起動票は、採用した場合と、後続の片付けが参照している場合を除いて、取り消し・早期の戻り・ペインの作成の失敗・起動の失敗のどれでも消える。
for (const [label, setup, expectKept] of [
  ['書いた直後に isCurrent が偽で戻る', { isCurrent: () => false }, false],
  ['ペインの作成の失敗', { createPane: async () => ({ error: 'no pane' }) }, false],
  ['新しいペインの起動の失敗（終了できた）', { restart: async () => { throw new Error('fail'); } }, false],
  ['新しいペインの起動の失敗で、終了にも失敗（持ち主が候補のまま。調停が回収するため参照中）', { restart: async () => { throw new Error('fail'); }, stopPane: async () => { throw new Error('cannot stop'); } }, true],
  ['採用（起動に成功）', { restart: async (termId, engine, command, isCurrent, configure, canRestart, afterStop) => { configure({}); afterStop(); return true; } }, true],
]) {
  test(`A84: 候補の起動票 (${label})`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-candidate-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const files = createResidentFiles(directory); files.writeInstructions('one', '');
    const adapter = createResidentAdapter({ dataDirectory: directory, files, getPty: () => ({}), getStartupDir: () => directory,
      createPane: setup.createPane || (async () => ({ termId: '9' })), send() {}, shell: () => '/bin/zsh', executable: process.execPath,
      stopPane: setup.stopPane || (async () => {}), restart: setup.restart || (async () => true) });
    const warn = console.warn; console.warn = () => {};
    try {
      await adapter.launch({ agent: { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex', model: '' }, agents: [],
        conversationId: null, token: TOKEN, isCurrent: setup.isCurrent || (() => true), onPane() {}, canRestart: () => true }).catch(() => {});
    } finally { console.warn = warn; }
    const exists = fs.existsSync(path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`));
    assert.equal(exists, expectKept);
  });
}

// A152: Codex の会話を /new・/resume で切り替えた直後に停止しても、停止のあとの「再開」は最新の会話の続きから始まる。
const NEW_CONVERSATION = '33333333-3333-4333-8333-333333333333';
const RESULT_LSTART = 'Fri Dec 18 10:00:00 2026';
function codexStopFixture(t, { engine = 'codex', resultConversation = OTHER, processes = new Map([[4321, { pid: 4321, ppid: 1, lstart: RESULT_LSTART }]]), ...options } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-stop-conversation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory); files.writeInstructions('one', '');
  const panes = new Map([['9', { isTmuxPane: true, windowId: '@9', residentToken: TOKEN, setResidentToken() {} }]]);
  const file = path.join(directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  atomicWrite(file, JSON.stringify({ id: 'one', token: TOKEN, engine, definitionHash: 'h', conversationId: OTHER, cwd: directory }));
  const writeResult = (extra = {}) => atomicWrite(file + '.result', JSON.stringify({ token: TOKEN, pid: 4321, lstart: 'Fri Dec 18 10:00:00 2026', exited: false, conversationId: resultConversation, ...extra }));
  writeResult();
  const order = [];
  const adapter = createResidentAdapter({ dataDirectory: directory, files, listPtys: () => [...panes], getPty: id => panes.get(id),
    restoreLifecycle: async () => {}, send() {}, listProcesses: async () => { if (!processes) throw new Error('ps failed'); return processes; },
    stopPane: async id => { order.push('stop'); panes.delete(id); },
    ...options });
  return { directory, files, adapter, order, file, writeResult };
}
const codexAgent = { id: 'one', name: 'One', role: '', persona: '', knowledge: [], engine: 'codex', model: '' };

test('A152: 停止の前にランナーの子プロセスから最新の会話 ID を取り直し、停止のあとの記録の保存まで残る', async t => {
  const lookups = [];
  const f = codexStopFixture(t, { findConversation: pid => { lookups.push(pid); f.order.push('find'); return NEW_CONVERSATION; } });
  const runtime = createResidentRuntime({ files: f.files, ...f.adapter, screen: async () => null, canLaunch: () => true });
  f.adapter.setRuntime(runtime);
  await runtime.reconcile({ agents: [codexAgent], error: '' });
  assert.equal(runtime.states()[0].conversationId, OTHER);
  await runtime.stop('one');
  assert.deepEqual(lookups, [4321]);
  assert.deepEqual(f.order, ['find', 'stop']); // 終了の前に取り直す
  assert.equal(f.files.read('one').conversationId, NEW_CONVERSATION); // 停止のあとに保存された記録
  assert.equal(f.files.read('one').stopped, true);
  assert.equal(f.files.read('one').termId ?? null, null);
  assert.equal(runtime.states()[0].conversationId, NEW_CONVERSATION);
});

for (const [label, options, expected] of [
  ['取り直しが例外で失敗しても、停止は成功し、今の記録のまま', { findConversation: () => { throw new Error('lsof failed'); }, resultConversation: null }, OTHER],
  ['取り直しが終わらなくても、時間の上限で停止を続け、今の記録のまま', { findConversation: () => new Promise(() => {}), conversationLookupMs: 30, resultConversation: null }, OTHER],
  ['求められなければ、結果ファイルの会話 ID は使わず、今の記録のまま停止する', { findConversation: () => null, resultConversation: NEW_CONVERSATION }, OTHER],
  ['求められず結果ファイルにも無ければ、今の記録のまま停止する', { findConversation: () => null, resultConversation: null }, OTHER],
  ['Claude は取り直さない（会話 ID は通知で届く）', { engine: 'claude', findConversation: () => { throw new Error('must not be called'); }, resultConversation: null }, OTHER],
]) {
  test(`A152: ${label}`, async t => {
    const f = codexStopFixture(t, options);
    const remembered = [];
    f.adapter.setRuntime({ rememberConversation: (...args) => { remembered.push(args); return true; } });
    const restored = await f.adapter.restore({ id: 'one' });
    assert.equal(restored.conversationId, options.resultConversation ?? OTHER);
    const warn = console.warn; console.warn = () => {};
    try { await f.adapter.stop({ termId: '9', token: TOKEN, engine: options.engine || 'codex' }); } finally { console.warn = warn; }
    assert.deepEqual(f.order, ['stop']);
    assert.equal(f.adapter.owns('9'), false);
    const last = remembered.at(-1);
    if (expected === NEW_CONVERSATION) assert.deepEqual(last, ['one', TOKEN, NEW_CONVERSATION]);
    else assert.equal(remembered.filter(args => args[2] !== OTHER).length, 0);
  });
}

// A156: 会話を調べる前に、記録したプロセスと同じかを確かめる。
for (const [label, options] of [
  ['プロセス表にそのプロセスが無い', { processes: new Map() }],
  ['プロセスの開始時刻が結果ファイルと一致しない', { processes: new Map([[4321, { pid: 4321, ppid: 1, lstart: 'Fri Dec 18 11:00:00 2026' }]]) }],
  ['プロセス表が取れない', { processes: null }],
  ['結果ファイルに開始時刻が無い', { writeLstart: false }],
]) {
  test(`A156: 会話を調べる前に、記録したプロセスと同じかを確かめる（${label}と、調べず今の記録のまま停止する）`, async t => {
    const lookups = [];
    const f = codexStopFixture(t, { ...options, findConversation: pid => { lookups.push(pid); return NEW_CONVERSATION; } });
    if (options.writeLstart === false) f.writeResult({ lstart: undefined });
    const remembered = [];
    f.adapter.setRuntime({ rememberConversation: (...args) => { remembered.push(args); return true; } });
    await f.adapter.restore({ id: 'one' });
    await f.adapter.stop({ termId: '9', token: TOKEN, engine: 'codex' });
    assert.deepEqual(lookups, []);
    assert.deepEqual(remembered.filter(args => args[2] !== OTHER), []);
    assert.deepEqual(f.order, ['stop']);
  });
}

test('A156: プロセス表の取得が終わらなくても、全体の上限で停止を続ける', async t => {
  const lookups = [];
  const f = codexStopFixture(t, { conversationLookupMs: 30, listProcesses: () => new Promise(() => {}), findConversation: pid => { lookups.push(pid); return NEW_CONVERSATION; } });
  f.adapter.setRuntime({ rememberConversation: () => true });
  await f.adapter.restore({ id: 'one' });
  await f.adapter.stop({ termId: '9', token: TOKEN, engine: 'codex' });
  assert.deepEqual(lookups, []);
  assert.deepEqual(f.order, ['stop']);
});

// A152: 取り直した ID は、結果ファイルの古い ID で上書きしない（停止の失敗のあとの「再開」で、ランナーの次の確認までの間も）。
test('A152: 停止の終了だけ失敗し、やり直しの取り直しも失敗しても、記録の会話 ID を結果ファイルの古い ID に戻さない', async t => {
  let failStop = true; let lookup = () => NEW_CONVERSATION;
  const f = codexStopFixture(t, { findConversation: () => lookup(), stopPane: async id => { if (failStop) throw new Error('cannot stop'); } });
  const remembered = [];
  f.adapter.setRuntime({ rememberConversation: (...args) => { remembered.push(args[2]); return true; } });
  await f.adapter.restore({ id: 'one' });
  await assert.rejects(f.adapter.stop({ termId: '9', token: TOKEN, engine: 'codex' }), /cannot stop/);
  assert.deepEqual(remembered, [NEW_CONVERSATION]);
  lookup = () => null; // やり直しの取り直しは求められない
  await assert.rejects(f.adapter.stop({ termId: '9', token: TOKEN, engine: 'codex' }), /cannot stop/);
  assert.deepEqual(remembered, [NEW_CONVERSATION]); // 結果ファイルの古い ID（OTHER）で上書きしない
});

test('A152: 取り直した ID は、「再開」後の周期の確認が古い結果ファイルの ID で戻さず、結果ファイルの ID が変わったら従う', async t => {
  const f = codexStopFixture(t, { findConversation: () => NEW_CONVERSATION, stopPane: async () => { throw new Error('cannot stop'); } });
  const runtime = createResidentRuntime({ files: f.files, ...f.adapter, screen: async () => null, canLaunch: () => true });
  f.adapter.setRuntime(runtime);
  await runtime.reconcile({ agents: [codexAgent], error: '' });
  await assert.rejects(runtime.stop('one'), /cannot stop/);
  const alive = () => f.adapter.alive({ ...f.files.read('one'), termId: '9', token: TOKEN });
  await alive();
  await alive();
  assert.equal(f.files.read('one').conversationId, NEW_CONVERSATION); // 古い結果ファイルの ID に戻らない
  const NEWER = '44444444-4444-4444-8444-444444444444';
  f.writeResult({ conversationId: NEWER }); // ランナーの確認で結果ファイルが更新された
  await alive();
  assert.equal(f.files.read('one').conversationId, NEWER);
  assert.equal(f.files.read('one').codexRefresh, undefined);
});

test('A152: 取り直しを待つ間に所有が外れたら、会話 ID を反映しない（停止は続く）', async t => {
  let adapter;
  const f = codexStopFixture(t, { findConversation: () => { adapter.forget('one'); return NEW_CONVERSATION; } });
  adapter = f.adapter;
  const remembered = [];
  adapter.setRuntime({ rememberConversation: (...args) => { remembered.push(args); return true; } });
  await adapter.restore({ id: 'one' });
  await adapter.stop({ termId: '9', token: TOKEN, engine: 'codex' }).catch(() => {});
  assert.deepEqual(remembered, []);
});

// A168・A172: アプリの終了時の停止は、所有の照合とペインの停止だけをする。会話の取り直し・起動票の削除はしない（次の起動の片付けが引き取る）。
const shutdownPaths = f => ['', '.result', '.log'].map(suffix => f.file + suffix);
async function shutdownFixture(t) {
  const lookups = [];
  const f = codexStopFixture(t, { findConversation: pid => { lookups.push(pid); return NEW_CONVERSATION; } });
  atomicWrite(f.file + '.log', 'log');
  const runtime = createResidentRuntime({ files: f.files, ...f.adapter, screen: async () => null, canLaunch: () => true });
  f.adapter.setRuntime(runtime);
  await runtime.reconcile({ agents: [codexAgent], error: '' });
  return { f, runtime, lookups };
}

test('A168: 削除した常駐のペインはアプリの終了で停止するが、会話を探す処理は呼ばず、起動票・結果・ログは残す', async t => {
  const second = await shutdownFixture(t);
  // 終了の直前に削除が届いた状況: 調停より先にアプリの終了が始まる。
  const deleting = second.runtime.reconcile({ agents: [], error: '' });
  const closing = second.runtime.close();
  await deleting; await closing;
  assert.equal(second.lookups.length, 0); // 会話を探す処理（同期の ps・lsof）を呼ばない
  assert.deepEqual(shutdownPaths(second.f).map(file => fs.existsSync(file)), [true, true, true]);
  assert.equal(second.f.order.filter(step => step === 'stop').length, 1);
  assert.equal(second.f.files.read('one') !== null, true); // 運用記録も消さない
});

test('A168: 終了時の停止は、所有が合わなければペインを停止しない', async t => {
  const { f } = await shutdownFixture(t);
  await assert.rejects(f.adapter.stopForShutdown({ termId: '9', token: OTHER }), /ownership mismatch/);
  await assert.rejects(f.adapter.stopForShutdown({ termId: '8', token: TOKEN }), /ownership mismatch/);
  assert.deepEqual(f.order, []);
});

test('A168: 終了時に残した起動票・結果・ログと運用記録は、次の起動で定義の無いものとして片付く', async t => {
  const { f, runtime } = await shutdownFixture(t);
  const deleting = runtime.reconcile({ agents: [], error: '' });
  const closing = runtime.close();
  await deleting; await closing;
  assert.deepEqual(shutdownPaths(f).map(file => fs.existsSync(file)), [true, true, true]);
  const next = createResidentRuntime({ files: f.files, ...createResidentAdapter({ dataDirectory: f.directory, files: f.files, listPtys: () => [], getPty: () => null,
    restoreLifecycle: async () => {}, send() {}, stopPane: async () => {} }), screen: async () => null, canLaunch: () => true });
  await next.reconcile({ agents: [], error: '' });
  assert.deepEqual(shutdownPaths(f).map(file => fs.existsSync(file)), [false, false, false]);
  assert.equal(f.files.read('one'), null);
});

// 名前（定義の鍵 + トークン）が合うのに、中身を確かめられない起動票。
const UNVERIFIABLE_TICKETS = [
  ['ID が違う', JSON.stringify({ id: 'another', token: TOKEN, engine: 'codex' })],
  ['トークンが違う', JSON.stringify({ id: 'one', token: OTHER, engine: 'codex' })],
  ['JSON として壊れている', '{"id":"one",'],
  ['null', 'null'],
  ['配列', '[]'],
  ['文字列', '"one"'],
  ['読めない', null],
];
function breakTicket(f, token, body) {
  const file = path.join(f.directory, 'resident-agents', `${agentKey('one')}-${token}.launch`);
  if (body === null) fs.chmodSync(file, 0o000); else atomicWrite(file, body);
}
for (const [name, body] of UNVERIFIABLE_TICKETS) {
  test(`起動票の中身を確かめられないペインは、引き継ぎの失敗にする: ${name}`, { skip: body === null && process.getuid?.() === 0 }, async t => {
    const f = fixture(t);
    f.add('9', TOKEN);
    breakTicket(f, TOKEN, body);
    // 内容の食い違いは専用の理由にし、一時的になりうる読み取り失敗は今までどおりの理由にする。
    await assert.rejects(f.adapter.restore({ id: 'one' }), error => error.matchedToken === TOKEN
      && error.reason === (body === null ? 'restore-failed' : 'ticket-mismatch'));
    assert.equal(f.adapter.owns('9'), true); // 保護を保ち、定義の削除で通常のペインへ戻せるようにする
    assert.equal(f.adapter.paneOf({ residentId: 'one', ownerToken: TOKEN }), null);
    f.adapter.rememberSession('9', OTHER); // 確かめられない起動票は書き換えない
    assert.deepEqual(f.adapter.forget('one'), ['9']);
  });
}

test('起動票の中身を確かめられないペインが混じる複数の候補は、どれも採用せず、全部を手放せるようにする', async t => {
  for (const broken of [[TOKEN], [TOKEN, OTHER]]) {
    const f = fixture(t);
    f.add('2', TOKEN); f.add('3', OTHER);
    for (const token of broken) breakTicket(f, token, 'null');
    await assert.rejects(f.adapter.restore({ id: 'one' }), error => error.reason === 'duplicate-panes');
    assert.deepEqual(f.adapter.forget('one').sort(), ['2', '3']);
  }
});

test('起動票の中身が食い違う間は新しいペインを起動せず、カードに理由を出し、直れば同じペインを引き継ぐ', async t => {
  const f = fixture(t);
  f.add('9', TOKEN);
  const file = path.join(f.directory, 'resident-agents', `${agentKey('one')}-${TOKEN}.launch`);
  const original = fs.readFileSync(file, 'utf8');
  breakTicket(f, TOKEN, JSON.stringify({ id: 'another', token: TOKEN, engine: 'codex' }));
  let launches = 0;
  const runtime = createResidentRuntime({ files: createResidentFiles(f.directory), ...f.adapter,
    launch: async () => { launches++; return { termId: '10', conversationId: null }; }, alive: async () => null });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const definitions = { agents: [{ id: 'one', name: 'One', engine: 'codex', model: '', role: 'r', persona: '', knowledge: [] }], error: '' };
  await runtime.reconcile(definitions);
  await runtime.tick(); await runtime.tick();
  assert.equal(launches, 0);
  assert.equal(runtime.states()[0].reason, 'ticket-mismatch');
  assert.match(runtime.states()[0].error, /記録が壊れているか食い違っているため.*控えてから削除して保存すると/);
  atomicWrite(file, original);
  await runtime.tick();
  assert.equal(runtime.states()[0].termId, '9');
  await runtime.close();
});

// 起動まで動かすアダプター。ペインの作成・CLI の起動・停止の成否を差し替えられる。
function launchFixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-launch-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = createResidentFiles(directory);
  const panes = new Map(); const held = []; const created = [];
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const adapter = createResidentAdapter({ dataDirectory: directory, files,
    listPtys: () => [...panes], getPty: id => panes.get(id), getStartupDir: () => directory,
    createPane: async () => { created.push('7'); panes.set('7', { isTmuxPane: true, setResidentToken() {} }); return { termId: '7' }; },
    restart: async () => { throw new Error('cli start failed'); }, stopPane: async () => { throw new Error('cannot confirm'); },
    shell: () => '/bin/sh', executable: process.execPath, restoreLifecycle: async () => {}, send() {}, holdPane: id => held.push(id), ...overrides });
  const request = extra => ({ agent: { id: 'one', engine: 'claude', model: '', name: 'one', role: 'r', persona: '', knowledge: [] },
    agents: [], conversationId: null, token: TOKEN, isCurrent: () => true, canRestart: () => true, onPane() {}, ...extra });
  return { adapter, request, panes, held, created, directory };
}

test('起動に失敗した新しいペインの片付けを確かめられなくても、元の失敗を返す', async t => {
  const f = launchFixture(t);
  await assert.rejects(f.adapter.launch(f.request()), error => error.message === 'cli start failed'
    && error.residentStopFailed === true && !error.residentPaneReleased && !error.reason);
  assert.deepEqual(f.held, ['7']); // 所有したペインは、停止を確かめる対象に控える
});

test('所有していたペインが一覧から外れていたら、消えたことを確かめられるまで次のペインを作らない', async t => {
  const f = launchFixture(t);
  await assert.rejects(f.adapter.launch(f.request()));
  f.panes.delete('7'); // 制御クライアントの切断で一覧から外れた
  await assert.rejects(f.adapter.launch(f.request({ termId: '7', token: OTHER })), error => error.reason === 'pane-unconfirmed');
  assert.deepEqual(f.created, ['7']);
});

test('定義の削除で手放すペインには、一覧から外れていても停止を確かめる対象に控えているものを含める', async t => {
  const f = launchFixture(t, { isPaneHeld: id => id === '7' });
  await assert.rejects(f.adapter.launch(f.request()));
  f.panes.delete('7');
  assert.deepEqual(f.adapter.forget('one'), ['7']);
});

const tmuxPane = server => ({ isTmuxPane: true, holder: { server }, setResidentToken() {}, residentToken: TOKEN });

test('起動票にペインのある tmux サーバーを控え、照会できないサーバーのペインは消えたと扱わない', async t => {
  const server = { pid: 4321, startTime: 100 };
  let unreachable = true;
  const f = launchFixture(t, { createPane: async () => { f.panes.set('7', tmuxPane(server)); return { termId: '7' }; },
    restart: async (_id, _engine, _command, _isCurrent, configure, _canRestart, afterStop) => { configure({}); afterStop(); return true; },
    locatePane: async ({ token, server: recorded }) => { assert.equal(token, TOKEN); assert.deepEqual(recorded, server); if (unreachable) throw residentError('holder-unreachable', 'not reachable'); return null; } });
  await f.adapter.launch(f.request());
  const record = { id: 'one', ownerToken: TOKEN, termId: '7' };
  f.panes.delete('7');
  await assert.rejects(f.adapter.restore(record), error => error.reason === 'holder-unreachable');
  unreachable = false; // サーバーの終了を確かめられた、または同じサーバーに接続している。
  assert.equal(await f.adapter.restore(record), null);
});

test('サーバーを控えていない起動票は、復元で見つかったペインから控え、無ければ今までどおり扱う', async t => {
  const server = { pid: 4321, startTime: 100 };
  const f = launchFixture(t, { restart: async (_id, _engine, _command, _isCurrent, configure, _canRestart, afterStop) => { configure({}); afterStop(); return true; },
    locatePane: async ({ server: recorded }) => { if (recorded) throw residentError('holder-unreachable', 'not reachable'); return null; } });
  await f.adapter.launch(f.request()); // 保持役の識別情報を持たないペイン
  const record = { id: 'one', ownerToken: TOKEN, termId: '7' };
  f.panes.delete('7');
  assert.equal(await f.adapter.restore(record), null);
  f.panes.set('7', tmuxPane(server));
  await f.adapter.restore(record);
  f.panes.delete('7');
  await assert.rejects(f.adapter.restore(record), error => error.reason === 'holder-unreachable');
});

test('旧ペインの停止を確かめたら、代わりのペインの作成より先に知らせる', async t => {
  const order = [];
  let fail = false;
  const f = launchFixture(t, { stopPane: async () => { order.push('stop'); }, createPane: async () => {
    order.push('create');
    if (fail) return { error: 'no pane' };
    f.panes.set('7', { isTmuxPane: true, setResidentToken() {} }); return { termId: '7' };
  }, restart: async (_id, _engine, _command, _isCurrent, configure, _canRestart, afterStop) => { configure({}); afterStop(); return true; } });
  await f.adapter.launch(f.request());
  f.panes.delete('7'); fail = true; order.length = 0;
  await assert.rejects(f.adapter.launch(f.request({ termId: '7', token: OTHER, onPaneReleased: (termId, token) => order.push(`released ${termId} ${token === TOKEN}`) })));
  assert.deepEqual(order, ['stop', 'released 7 true', 'create']);
});

test('起動に失敗したペインの片付けをアプリの終了で打ち切ったら、その印を元の失敗へ付ける', async t => {
  const f = launchFixture(t, { stopPane: async () => { throw Object.assign(new Error('aborted'), { residentStopAborted: true }); } });
  await assert.rejects(f.adapter.launch(f.request()), error => error.message === 'cli start failed' && error.residentStopAborted === true && error.residentStopFailed === true);
});

for (const [name, body] of [
  ['終了の記録があり、ほかの項目が不正', JSON.stringify({ token: TOKEN, exited: true, pid: 'x' })],
  ['終了の記録があり、持ち主が違う', JSON.stringify({ token: OTHER, exited: true })],
  ['オブジェクトではない', 'null'],
]) {
  test(`起動結果を確かめられない起動は、ほかのペインの入口を受け付けない: ${name}`, async t => {
    const f = codexStopFixture(t);
    await f.adapter.restore({ id: 'one' });
    assert.equal(f.adapter.paneOf({ residentId: 'one', ownerToken: TOKEN }), '9');
    atomicWrite(f.file + '.result', body);
    assert.equal(f.adapter.paneOf({ residentId: 'one', ownerToken: TOKEN }), null);
  });
}

test('起動結果のファイルがまだ無い起動は、ほかのペインの入口を受け付ける', async t => {
  const f = codexStopFixture(t);
  await f.adapter.restore({ id: 'one' });
  fs.rmSync(f.file + '.result');
  assert.equal(f.adapter.paneOf({ residentId: 'one', ownerToken: TOKEN }), '9');
});

for (const keepLaunch of [true, false]) {
  test(`手放しの候補の停止では起動票を残し、ほかの停止では消す（keepLaunch=${keepLaunch}）`, async t => {
    const f = fixture(t);
    f.add('9', TOKEN);
    await f.adapter.restore({ id: 'one' });
    const tickets = () => fs.readdirSync(path.join(f.directory, 'resident-agents')).filter(name => name.endsWith('.launch'));
    assert.equal(tickets().length, 1);
    await f.adapter.stop({ termId: '9', token: TOKEN, keepLaunch });
    assert.deepEqual(f.stopped, ['9']);
    assert.equal(tickets().length, keepLaunch ? 1 : 0);
  });
}

// A27: 停止の前に取り直した会話の ID は、待つ間に定義が無くなっても、終了した起動の会話として残す。
const gated = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };
for (const [flow, recoveredFirst] of [['手放しの候補の停止', true], ['停止の途中で候補になった停止', false]]) {
  for (const [label, returns] of [['終了の確認の前に定義が戻る', 'before'], ['終了の確認のあとに定義が戻る', 'after'], ['定義が戻らない', null]]) {
    if (returns === 'after' && !recoveredFirst) continue;
    test(`取り直した Codex の会話 ID: ${flow}・${label}`, async t => {
      const gate = gated(); const reached = gated();
      let f;
      f = codexStopFixture(t, { findConversation: () => NEW_CONVERSATION, stopPane: async () => { reached.open(); await gate.promise; } });
      const runtime = createResidentRuntime({ files: f.files, ...f.adapter, screen: async () => null, canLaunch: () => true });
      f.adapter.setRuntime(runtime);
      await runtime.reconcile({ agents: [codexAgent], error: '' });
      const dropped = () => runtime.reconcile({ agents: [], error: '' }, { recovered: true });
      const stopping = runtime.stop('one');
      let first;
      if (recoveredFirst) first = dropped();
      await reached.promise;
      if (!recoveredFirst) first = dropped();
      let back;
      if (returns === 'before') back = runtime.reconcile({ agents: [codexAgent], error: '' });
      if (returns === 'after') runtime.observeDefinitions({ agents: [], error: '読めません' }); // 確定を止める。
      gate.open();
      await Promise.all([stopping, first, back]);
      if (returns === 'after') {
        assert.equal(f.files.read('one').conversationId, NEW_CONVERSATION);
        await runtime.reconcile({ agents: [codexAgent], error: '' });
      }
      if (!returns) { assert.equal(f.files.read('one'), null); return; }
      assert.equal(f.files.read('one').conversationId, NEW_CONVERSATION);
      assert.equal(f.files.read('one').stopped, true);
      assert.equal(runtime.states()[0].conversationId, NEW_CONVERSATION);
    });
  }
}

// A27: 定義が抜けた回復の一覧と停止が重なっても、取り直した会話の ID を保存するまで、起動の情報を消さない。
const NO_DEFINITIONS = { agents: [], error: '' };
for (const order of ['停止の途中で候補になる', '候補になってから停止する']) {
  for (const failures of [1, Infinity]) {
    for (const recovers of failures === Infinity ? [false, true] : [true]) {
      test(`A27: ${order}・会話の保存の失敗が${failures === 1 ? '1回だけ' : '続く'}${failures === Infinity ? (recovers ? '（終了の前に直る）' : '（直らないまま終了）') : ''}`, async t => {
        const gate = gated(); const reached = gated();
        const f = codexStopFixture(t, { findConversation: async () => { reached.open(); if (order === '停止の途中で候補になる') await gate.promise; return NEW_CONVERSATION; } });
        let remaining = 0;
        const files = { ...f.files, save: record => {
          if (record.conversationId === NEW_CONVERSATION && remaining > 0) { remaining--; throw new Error('disk full'); }
          f.files.save(record);
        } };
        const runtime = createResidentRuntime({ files, ...f.adapter, screen: async () => null, canLaunch: () => true });
        f.adapter.setRuntime(runtime);
        await runtime.reconcile({ agents: [codexAgent], error: '' });
        remaining = failures;
        const stopping = runtime.stop('one');
        if (order === '停止の途中で候補になる') await reached.promise;
        const recovering = runtime.reconcile(NO_DEFINITIONS, { recovered: true });
        runtime.observeDefinitions({ agents: [], error: 'unreadable' }); // 確定させない。
        gate.open();
        await Promise.all([stopping, recovering]);
        if (failures === Infinity) {
          await runtime.tick(); await runtime.tick();
          // 保存できない間は、起動票・起動結果・所有を残し、終了の指示を重ねない。
          assert.deepEqual([f.file, f.file + '.result'].map(file => fs.existsSync(file)), [true, true]);
          assert.equal(f.adapter.owns('9'), true);
        }
        if (recovers) { remaining = 0; await runtime.tick(); await runtime.tick(); }
        assert.equal(f.order.filter(item => item === 'stop').length, 1);
        await runtime.close();
        remaining = 0;
        const next = createResidentRuntime({ files: f.files, ...createResidentAdapter({ dataDirectory: f.directory, files: f.files, listPtys: () => [], getPty: () => null,
          restoreLifecycle: async () => {}, send() {}, stopPane: async () => {}, createPane: async () => ({ error: 'no pane' }) }), screen: async () => null, canLaunch: () => false });
        await next.reconcile({ agents: [codexAgent], error: '' });
        assert.equal(f.files.read('one').stopped, true);
        // 一度も保存できずに終了した回は、記録に新しい ID を書けていない（ディスクに書けないため）。
        assert.equal(f.files.read('one').conversationId, recovers ? NEW_CONVERSATION : OTHER);
      });
    }
  }
}

// A27: 停止の前に取り直した控えと、終了を確かめた時点の起動結果の、新しい方を保存する。
const NEWER = '55555555-5555-4555-8555-555555555555';
const RETAKEN = '66666666-6666-4666-8666-666666666666';
for (const definition of ['定義がある', '手放しの候補']) {
  for (const timing of ['停止に失敗したあとのやり直し', '停止の終了を待つ間']) {
    for (const taken of [true, false]) {
      for (const changed of [true, false]) {
        test(`A27: ${definition}・${timing}・取り直せ${taken ? 'る' : 'ない'}・起動結果が${changed ? '変わる' : '変わらない'}`, async t => {
          const retry = timing === '停止に失敗したあとのやり直し';
          const gate = gated(); const reached = gated();
          let attempts = 0; let lookups = 0;
          // やり直しの表の「取り直せる」はやり直しの回の取り直し。待つ間の表は、停止の前の取り直し。
          const f = codexStopFixture(t, {
            findConversation: () => (++lookups === 1 && retry ? NEW_CONVERSATION : !taken ? null : retry ? RETAKEN : NEW_CONVERSATION),
            stopPane: async () => {
              if (retry && ++attempts === 1) throw new Error('cannot stop');
              if (!retry) { reached.open(); await gate.promise; }
            },
          });
          const runtime = createResidentRuntime({ files: f.files, ...f.adapter, screen: async () => null, canLaunch: () => true });
          f.adapter.setRuntime(runtime);
          await runtime.reconcile({ agents: [codexAgent], error: '' });
          const lose = () => {
            const recovering = runtime.reconcile(NO_DEFINITIONS, { recovered: true });
            runtime.observeDefinitions({ agents: [], error: 'unreadable' }); // 確定させない。
            return recovering;
          };
          const update = () => { if (changed) f.writeResult({ conversationId: NEWER }); };
          if (retry) {
            await assert.rejects(runtime.stop('one'), /cannot stop/);
            update();
            if (definition === '手放しの候補') await lose();
            await runtime.tick();
          } else {
            const stopping = runtime.stop('one');
            await reached.promise;
            const recovering = definition === '手放しの候補' ? lose() : null;
            update();
            gate.open();
            await Promise.all([stopping, recovering]);
          }
          const expected = retry ? (taken ? RETAKEN : changed ? NEWER : NEW_CONVERSATION)
            : changed ? NEWER : taken ? NEW_CONVERSATION : OTHER;
          assert.equal(f.files.read('one').conversationId, expected);
          assert.equal(f.files.read('one').stopped, true);
        });
      }
    }
  }
}

test('A27: 停止に失敗して再開したあと会話が切り替わって戻ったら、停止の前の控えは使わない', async t => {
  let fail = true;
  const f = codexStopFixture(t, { findConversation: () => (fail ? NEW_CONVERSATION : null), stopPane: async () => { if (fail) throw new Error('cannot stop'); } });
  const runtime = createResidentRuntime({ files: f.files, ...f.adapter, screen: async () => null, canLaunch: () => true });
  f.adapter.setRuntime(runtime);
  await runtime.reconcile({ agents: [codexAgent], error: '' });
  await assert.rejects(runtime.stop('one'), /cannot stop/);
  await runtime.resume('one');
  for (const conversationId of [NEWER, OTHER]) { // 周期の確認が、切り替わった会話と、戻した会話を受け取る。
    f.writeResult({ conversationId });
    await runtime.tick();
  }
  fail = false;
  await runtime.stop('one');
  assert.equal(f.files.read('one').conversationId, OTHER);
});

// A27: 停止の前の控えと同じ会話 ID を起動結果から受け取ったら、控えは役目を終える。そのあと前の会話に戻って停止したら、戻した会話を保存する。
for (const flow of ['停止が成功する', '停止が一度失敗して周期の処理でやり直す', '終了の待ちに定義が抜けて確定の前に戻る']) {
  test(`A27: 停止に失敗して再開したあと起動結果が控えの会話に追いつき、前の会話に戻って停止する・${flow}`, async t => {
    let phase = 'first';
    const gate = gated(); const reached = gated();
    let attempts = 0;
    const f = codexStopFixture(t, {
      findConversation: () => (phase === 'first' ? NEW_CONVERSATION : null),
      stopPane: async () => {
        if (phase === 'first') throw new Error('cannot stop');
        if (flow === '停止が一度失敗して周期の処理でやり直す' && ++attempts === 1) throw new Error('cannot stop');
        if (flow === '終了の待ちに定義が抜けて確定の前に戻る') { reached.open(); await gate.promise; }
      },
    });
    const runtime = createResidentRuntime({ files: f.files, ...f.adapter, screen: async () => null, canLaunch: () => true });
    f.adapter.setRuntime(runtime);
    await runtime.reconcile({ agents: [codexAgent], error: '' });
    await assert.rejects(runtime.stop('one'), /cannot stop/);
    await runtime.resume('one');
    f.writeResult({ conversationId: NEW_CONVERSATION }); // ランナーが控えと同じ会話を書き、周期の確認が受け取る。
    await runtime.tick();
    f.writeResult({ conversationId: OTHER }); // 前の会話に戻す。次の周期の確認より先に停止する。
    phase = 'second';
    if (flow === '停止が成功する') await runtime.stop('one');
    else if (flow === '停止が一度失敗して周期の処理でやり直す') {
      await assert.rejects(runtime.stop('one'), /cannot stop/);
      await runtime.tick();
    } else {
      const stopping = runtime.stop('one');
      await reached.promise;
      const dropped = runtime.reconcile(NO_DEFINITIONS, { recovered: true });
      const back = runtime.reconcile({ agents: [codexAgent], error: '' });
      gate.open();
      await Promise.all([stopping, dropped, back]);
    }
    assert.equal(f.files.read('one').conversationId, OTHER);
    assert.equal(f.files.read('one').stopped, true);
  });
}
