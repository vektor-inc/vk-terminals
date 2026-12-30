'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { agentKey } = require('../utils/residentAgentFiles');
const { chooseUntrackedPaneIdentity, resolveHolderPaneAgent, missingSavedPaneCount } = require('../utils/paneHolderRestorePlan');

const TOKEN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

// 起動時の復元（main.js の terminal:restore）を、保持役と所有権の記録だけ差し替えて実際に動かす。
// 常駐かどうかの判定（isProtectedResidentPane・residentMarks）は main.js の実物のまま使う。
async function restore(t, { saved, live, tickets = [], owned = new Set(), folder = true, definitions = ['one', 'two'], exitDuringWait = [] }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-restore-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dataDir, 'resident-agents'), { recursive: true });
  // 起動票は名前だけで判定する（中身は復元で所有権を引き継ぐときに検証する）。
  for (const [id, token, content = '{}'] of tickets) fs.writeFileSync(path.join(dataDir, 'resident-agents', `${agentKey(id)}-${token}.launch`), content, { mode: 0o600 });
  if (!folder) fs.rmSync(path.join(dataDir, 'resident-agents'), { recursive: true });
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('terminal:restore', async (event) => {");
  const end = source.indexOf("ipcMain.on('terminal:restore-abandon'", start);
  assert.ok(start !== -1 && end > start);
  const wiring = source.slice(source.indexOf('function isProtectedResidentPane('), source.indexOf('function startResidents() {'));
  let handler;
  const ptys = new Map();
  const commands = [];
  let workPaneRestoreKeys;
  const context = {
    residentWorkPanes: { finishRestoration: () => { workPaneRestoreKeys = [...ptys.keys()]; } },
    residentAdapter: { owns: id => owned.has(String(id)) },
    residentRuntime: null, residentReconcile: { recoveryPending: false },
    residentAgents: { read: () => definitions ? { agents: definitions.map(id => ({ id })), error: '' } : { agents: [], error: '読めません' } },
    provisionalResidentPanes: { has: () => false },
    ipcMain: { handle: (_name, callback) => { handler = callback; } },
    reattachLivePanes: false, restoreAttempted: false, PANE_HOLDER: 'tmux', SETUP_SHELL: null,
    tmuxHolder: null, path, os, process: { env: { SHELL: '/bin/sh' } }, DATA_DIR: dataDir, HOLDER_TMUX: 'tmux', LOG_PREFIX: 'test',
    console: { warn: () => {} }, EMBEDDED_OPTIONS: null, win: null, nextId: 100,
    require: request => require(request.startsWith('./') ? path.join(__dirname, '..', request) : request),
    TmuxHolder: class {
      constructor() {
        this.socket = '/tmp/holder.sock'; this.reattached = true; this.panes = new Map();
      }
      listPanes() { return live.map(identity => ({ ...identity })); }
      command(args) { commands.push(args); return ''; }
      attachPane(identity) { return { isTmuxPane: true, windowId: identity.windowId, paneId: identity.paneId, residentToken: identity.residentToken ?? null, beginReplay() {}, replay: null }; }
    },
    holderOptions: () => ({}), holderFailure: () => {}, hasRecentHolderMetadata: () => false, holderSocketPath: () => '/tmp/holder.sock',
    readPaneMetadata: () => ({ panes: saved, order: [] }), fallbackHolderMetadata: () => ({ panes: [] }),
    verifyHolder: () => true, blockHolderPaneCreation: () => {},
    resolveHolderPaneAgent, chooseUntrackedPaneIdentity, missingSavedPaneCount,
    registerTerminalProcess: (id, pane) => { ptys.set(id, pane); },
    ptys,
    normalizeHolderPane: (pane, tmuxPaneId) => ({ paneId: pane.paneId, termId: String(pane.termId), tmuxPaneId, cwd: pane.cwd || '' }),
    restoreHolderBackgroundWork: async () => { for (const id of exitDuringWait) ptys.delete(id); }, withAcceptedWaiting: layout => layout, restoredPaneCount: 0, firstTerminalCreated: false,
  };
  context.holderConnection = { attach: async () => { context.tmuxHolder ||= new context.TmuxHolder(); } };
  vm.runInNewContext(wiring, context);
  vm.runInNewContext(source.slice(start, end), context);
  const result = await handler({ sender: null });
  assert.deepEqual(workPaneRestoreKeys.sort(), Array.from(result.panes, pane => pane.id).sort(), '全生存ペインの登録後に作業枠を照合する');
  return { result, commands, isProtected: id => context.isProtectedResidentPane(id), dataDir };
}

const identity = (termId, n, residentToken = null) => ({ termId, paneId: `%${n}`, windowId: `@${n}`, agentGeneration: null, backgroundWorkDir: null, residentToken });
const marksOf = (result, termId) => result.panes.find(pane => pane.termId === termId);

test('常駐ペインの保護の判定を揃える: 保持役の一覧のトークンと起動票の名前が一致するペインは、印・ロック・保護が一緒に付き、保持役への照会はしない', async t => {
  const { result, isProtected, commands } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }],
    live: [identity('4', 4), identity('7', 7, TOKEN), identity('8', 8, OTHER)],
    tickets: [['one', TOKEN]],
  });
  const resident = marksOf(result, '7');
  assert.equal(resident.resident, true);
  assert.equal(resident.lock, undefined); // 常駐の保護は印（resident）で持ち、API・利用者のロックと分ける
  assert.equal(resident.hasAgent, true);
  assert.equal(isProtected('7'), true);
  // トークンはあるが起動票の名前が無いペイン、トークンの無いペインは通常。
  for (const termId of ['4', '8']) {
    assert.equal(marksOf(result, termId).resident, undefined);
    assert.equal(isProtected(termId), false);
  }
  assert.equal(marksOf(result, '4').lock, undefined); // トークンの無いペインのロックには触れない
  assert.equal(marksOf(result, '8').lock, undefined); // 常駐でないペインに、常駐のロックは付けない
  assert.equal(commands.length, 0);
});

test('常駐ペインの保護の判定を揃える: 起動票の中身・運用記録は見ない（壊れていても、名前があり、鍵に対応する定義があれば常駐）', async t => {
  const { result, isProtected } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }],
    live: [identity('4', 4, TOKEN)],
    tickets: [['one', TOKEN, '{broken']],
  });
  assert.equal(marksOf(result, '4').resident, true);
  assert.equal(isProtected('4'), true);
});

test('定義の無い常駐ペインは通常のペイン: アプリの終了中に定義が消え、記録も壊れていても、起動し直したときに通常ペインとして出る（印・ロック・保護なし）', async t => {
  const { result, isProtected } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }],
    live: [identity('4', 4, TOKEN)],
    tickets: [['one', TOKEN, '{broken']],
    definitions: ['two'], // 鍵 one の定義が無い
  });
  const pane = marksOf(result, '4');
  assert.equal(pane.resident, undefined);
  assert.equal(pane.lock, undefined);
  assert.equal(isProtected('4'), false);
});

test('定義の無い常駐ペインは通常のペイン: 定義を読めない間は、起動票の名前だけで常駐のまま（ウィンドウの作り直しでも）', async t => {
  const { result, isProtected } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }],
    live: [identity('4', 4, TOKEN)],
    tickets: [['one', TOKEN]],
    definitions: null,
  });
  assert.equal(marksOf(result, '4').resident, true);
  assert.equal(isProtected('4'), true);
});

test('未記録の生存ペインの番号を付け直す場合も、現在の番号で判定し、印を一緒に付ける', async t => {
  const { result, isProtected } = await restore(t, {
    saved: [{ termId: '7', paneId: 'pane-7', tmuxPaneId: '%1', cwd: '/tmp' }],
    live: [identity('7', 1), identity('7', 2, TOKEN)],
    tickets: [['one', TOKEN]],
  });
  const renumbered = marksOf(result, result.panes.find(pane => pane.tmuxPaneId === '%2').termId);
  assert.notEqual(renumbered.termId, '7');
  assert.equal(renumbered.resident, true);
  assert.equal(renumbered.lock, undefined);
  assert.equal(isProtected(renumbered.termId), true);
  assert.equal(isProtected('7'), false); // 付け直す前の番号（別のペインが使っている）は保護しない
});

test('常駐ペインの保護の判定を揃える: resident-agents フォルダを読めないとき、トークンを持つペインは常駐、持たないペインは通常のまま', async t => {
  const { result, isProtected } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }],
    live: [identity('4', 4), identity('7', 7, TOKEN)], folder: false,
  });
  assert.equal(isProtected('7'), true);
  assert.equal(marksOf(result, '7').resident, true);
  assert.equal(isProtected('4'), false);
  assert.equal(marksOf(result, '4').resident, undefined);
});

test('常駐ペインの保護の判定を揃える: 常駐が無い利用者（トークンを持つペインが無い）では、起動票のフォルダも保持役も見ない', async t => {
  const { result, commands, isProtected } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }],
    live: [identity('4', 4), identity('7', 7)],
  });
  assert.equal(result.panes.length, 2);
  assert.equal(commands.length, 0);
  assert.equal(isProtected('4') || isProtected('7'), false);
});

test('常駐ペインの保護の判定を揃える: アダプターが所有するペインは、トークンが無くても常駐', async t => {
  const { isProtected } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }],
    live: [identity('4', 4)], owned: new Set(['4']),
  });
  assert.equal(isProtected('4'), true);
});

for (const [name, exitDuringWait, remaining] of [['1つ', ['4'], ['7']], ['すべて', ['4', '7'], []]]) {
  test(`起動時の復元で裏の作業の復元を待つ間にペインが${name}終了しても、残りのペインと並びを戻す`, async t => {
    const { result } = await restore(t, {
      saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }, { termId: '7', paneId: 'pane-7', tmuxPaneId: '%7', cwd: '/tmp' }],
      live: [identity('4', 4), identity('7', 7)],
      exitDuringWait,
    });
    assert.equal(JSON.stringify(result.panes.map(pane => pane.id)), JSON.stringify(remaining));
  });
}
