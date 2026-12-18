'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createResidentFiles, agentKey } = require('../utils/residentAgentFiles');
const { chooseUntrackedPaneIdentity, resolveHolderPaneAgent, missingSavedPaneCount } = require('../utils/paneHolderRestorePlan');

const TOKEN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

// 起動時の復元（main.js の terminal:restore）を、保持役と所有権の記録だけ差し替えて実際に動かす。
async function restore(t, { saved, live, records, tokens, definitions = { agents: records.map(record => ({ id: record.id })), error: '' }, failing = new Set(), owned = new Set(), clock = { value: 1000 }, rawRecords = [] }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-restore-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const files = createResidentFiles(dataDir);
  fs.mkdirSync(path.join(dataDir, 'resident-agents'), { recursive: true });
  for (const record of records) {
    files.save({ version: 1, engine: 'claude', stopped: false, status: 'running', conversationId: null, failures: 0, error: '', definitionHash: 'h', ...record });
    // 保持役のトークンと照合する検証済みの起動票。記録の番号・トークンとは独立に、現在のトークンごとに置く。
    for (const token of record.launchTokens ?? [record.ownerToken]) {
      fs.writeFileSync(path.join(dataDir, 'resident-agents', `${agentKey(record.id)}-${token}.launch`), JSON.stringify({ id: record.id, token, engine: 'claude' }), { mode: 0o600 });
    }
  }
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf("ipcMain.handle('terminal:restore', async (event) => {");
  const end = source.indexOf("ipcMain.on('terminal:restore-abandon'", start);
  assert.ok(start !== -1 && end > start);
  let handler;
  const ptys = new Map();
  const commands = [];
  // 復元直後も閉鎖の保護を適用する判定。アダプターへの登録は、この時点ではまだ無い。
  // 保護の判定の配線（main.js の residentProtection〜restoredResidentMarks）は、実物のまま動かす。
  const wiring = source.slice(source.indexOf('const residentProtection = '), source.indexOf('function startResidents() {'))
    .replace('const residentProtection =', 'residentProtection =');
  const context = {
    residentProtection: null, residentAgents: { read: () => definitions }, residentAdapter: { owns: id => owned.has(String(id)) },
    Date: { now: () => clock.value },
    ipcMain: { handle: (_name, callback) => { handler = callback; } },
    reattachLivePanes: false, restoreAttempted: false, PANE_HOLDER: 'tmux', SETUP_SHELL: null, tmuxUnavailable: false,
    tmuxHolder: null, path, os, process: { env: { SHELL: '/bin/sh' } }, DATA_DIR: dataDir, HOLDER_TMUX: 'tmux', LOG_PREFIX: 'test',
    console: { warn: () => {} }, EMBEDDED_OPTIONS: null, win: null, nextId: 100,
    require: request => require(request.startsWith('./') ? path.join(__dirname, '..', request) : request),
    TmuxHolder: class {
      constructor() {
        this.socket = '/tmp/holder.sock'; this.reattached = true; this.panes = new Map();
      }
      listPanes() { return live.map(identity => ({ ...identity })); }
      command(args) {
        commands.push(args);
        if (args[0] === 'show-option') {
          const window = args[args.indexOf('-t') + 1];
          if (failing.has(window)) throw new Error('tmux timed out');
          return tokens[window] || '';
        }
        return '';
      }
      attachPane(identity) { return { isTmuxPane: true, windowId: identity.windowId, paneId: identity.paneId, beginReplay() {}, replay: null }; }
    },
    holderOptions: () => ({}), holderFailure: () => {}, hasRecentHolderMetadata: () => false,
    readPaneMetadata: () => ({ panes: saved, order: [] }), fallbackHolderMetadata: () => ({ panes: [] }),
    verifyHolder: () => true, blockHolderPaneCreation: () => {},
    resolveHolderPaneAgent, chooseUntrackedPaneIdentity, missingSavedPaneCount,
    registerTerminalProcess: (id, pane) => { ptys.set(id, pane); },
    ptys,
    normalizeHolderPane: (pane, tmuxPaneId) => ({ paneId: pane.paneId, termId: String(pane.termId), tmuxPaneId, cwd: pane.cwd || '' }),
    restoreHolderBackgroundWork: async () => {}, restoredPaneCount: 0, firstTerminalCreated: false,
  };
  vm.runInNewContext(wiring, context);
  vm.runInNewContext(source.slice(start, end), context);
  for (const [name, content] of rawRecords) fs.writeFileSync(path.join(dataDir, 'resident-agents', name), content, { mode: 0o600 });
  const result = await handler({ sender: null });
  const residentProtection = context.residentProtection;
  return { result, commands, residentProtection, owned, clock, failing, tokens, dataDir };
}

const identity = (termId, n) => ({ termId, paneId: `%${n}`, windowId: `@${n}`, agentGeneration: null, backgroundWorkDir: null });

test('レイアウトに未記録の生存ペインも、所有権を確認できれば常駐として返し、通常グリッドに出さない', async t => {
  const { result, residentProtection } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }],
    live: [identity('4', 4), identity('7', 7), identity('8', 8)],
    records: [{ id: 'one', termId: '7', ownerToken: TOKEN }],
    tokens: { '@7': TOKEN, '@8': OTHER },
  });
  const byTerm = new Map(result.panes.map(pane => [pane.termId, pane]));
  assert.equal(byTerm.get('7').resident, true);
  assert.equal(JSON.stringify(byTerm.get('7').lock), '{\"close\":false}');
  // 所有者の印が合わないペインと、保存済みの通常ペインには付けない。
  assert.equal(byTerm.get('8').resident, undefined);
  assert.equal(byTerm.get('8').lock, undefined);
  assert.equal(byTerm.get('4').resident, undefined);
  // 復元直後（アダプターへの登録の前）から、照合できたペインだけが閉鎖の保護の対象になる。
  assert.equal(residentProtection.isProtected('7'), true);
  assert.equal(residentProtection.isProtected('8'), false);
  assert.equal(residentProtection.isProtected('4'), false);
});

test('未記録の生存ペインの番号を付け直す場合も、付け直す前の termId で所有権を照合する', async t => {
  // 保存済みの termId 7 と、レイアウトに未記録の生存ペイン（termId 7、別のペイン）が重なり、番号が付け直される。
  const { result, residentProtection } = await restore(t, {
    saved: [{ termId: '7', paneId: 'pane-7', tmuxPaneId: '%1', cwd: '/tmp' }],
    live: [identity('7', 1), identity('7', 2)],
    records: [{ id: 'one', termId: '7', ownerToken: TOKEN }],
    tokens: { '@1': OTHER, '@2': TOKEN },
  });
  const renumbered = result.panes.find(pane => pane.tmuxPaneId === '%2');
  assert.notEqual(renumbered.termId, '7');
  assert.equal(renumbered.resident, true);
  assert.equal(JSON.stringify(renumbered.lock), '{\"close\":false}');
  assert.equal(result.panes.find(pane => pane.tmuxPaneId === '%1').resident, undefined);
  // 保護するのは main が割り当てた現在の番号。付け直す前の番号（別のペインが使っている）は保護しない。
  assert.equal(residentProtection.isProtected(renumbered.termId), true);
  assert.equal(residentProtection.isProtected('7'), false);
});

test('記録の番号とトークンが古くても、保持役の現在のトークンと起動票が一致するペインは、現在の番号で仮の保護と常駐の印が付く', async t => {
  // 番号の付け直しが記録に反映される前に中断した次の起動: 記録の termId・ownerToken は古く、現在のペイン（番号 9）のトークンは起動票と一致する。
  const { result, residentProtection } = await restore(t, {
    saved: [{ termId: '9', paneId: 'pane-9', tmuxPaneId: '%9', cwd: '/tmp' }],
    live: [identity('9', 9)],
    records: [{ id: 'one', termId: '3', ownerToken: OTHER, launchTokens: [TOKEN] }],
    tokens: { '@9': TOKEN },
  });
  const pane = result.panes.find(entry => entry.termId === '9');
  assert.equal(pane.resident, true);
  assert.equal(JSON.stringify(pane.lock), '{\"close\":false}');
  assert.equal(residentProtection.isProtected('9'), true);
  assert.equal(residentProtection.isProtected('3'), false);
});

test('起動票と照合できないペインは、番号やトークンが記録と一致していても常駐扱いにしない', async t => {
  const { result, residentProtection } = await restore(t, {
    saved: [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }, { termId: '5', paneId: 'pane-5', tmuxPaneId: '%5', cwd: '/tmp' }],
    live: [identity('4', 4), identity('5', 5)],
    // 記録は番号・トークンとも一致するが、起動票が無い（4）／起動票は別のトークンのもの（5）。
    records: [{ id: 'one', termId: '4', ownerToken: TOKEN, launchTokens: [] }, { id: 'two', termId: '5', ownerToken: OTHER, launchTokens: ['33333333-3333-4333-8333-333333333333'] }],
    tokens: { '@4': TOKEN, '@5': OTHER },
  });
  for (const pane of result.panes) { assert.equal(pane.resident, undefined); assert.equal(residentProtection.isProtected(pane.termId), false); }
});

// 常駐ペインの保護の判定を揃える: 復元直後の仮の保護は、照合の結果（一致・該当しない・確かめられない）で扱いを分ける。
const launchName = (id, token) => `${agentKey(id)}-${token}.launch`;
const ticket = (id, token) => JSON.stringify({ id, token, engine: 'claude' });
const oneSaved = [{ termId: '4', paneId: 'pane-4', tmuxPaneId: '%4', cwd: '/tmp' }];
const termPane = result => result.panes.find(pane => pane.termId === '4');
const definitionsOf = (...ids) => ({ agents: ids.map(id => ({ id })), error: '' });

test('常駐ペインの保護の判定を揃える: 運用記録が壊れていても定義から照合でき、復元が全て済んだあとも保護が保たれる', async t => {
  const { result, residentProtection, clock } = await restore(t, {
    saved: oneSaved, live: [identity('4', 4)], records: [], tokens: { '@4': TOKEN },
    definitions: definitionsOf('one'),
    rawRecords: [[launchName('one', TOKEN), ticket('one', TOKEN)], [`${agentKey('one')}.json`, '{broken']],
  });
  assert.equal(termPane(result).resident, true);
  assert.equal(residentProtection.isProtected('4'), true);
  residentProtection.settle(); // 復元が全て済んだ（アダプターは壊れた記録の常駐を所有しない）
  clock.value += 120000;
  residentProtection.settle(); // 次の周期以降も
  assert.equal(residentProtection.isProtected('4'), true);
});

test('常駐ペインの保護の判定を揃える: 保持役への照会が失敗したペインは仮の保護だけを付け、常駐の印は付けない。回復して所有が引き継がれる', async t => {
  const { result, residentProtection, owned, failing, clock } = await restore(t, {
    saved: oneSaved, live: [identity('4', 4)], records: [{ id: 'one', termId: '4', ownerToken: TOKEN }], tokens: { '@4': TOKEN },
    failing: new Set(['@4']),
  });
  assert.equal(termPane(result).resident, undefined);
  assert.equal(termPane(result).lock, undefined);
  assert.equal(residentProtection.isProtected('4'), true);
  residentProtection.settle(); // まだ確かめられない
  assert.equal(residentProtection.isProtected('4'), true);
  failing.clear(); // 回復
  clock.value += 120000;
  residentProtection.settle(); // 一致
  assert.equal(residentProtection.isProtected('4'), true);
  owned.add('4'); // アダプターの復元が引き継ぐ
  clock.value += 120000;
  residentProtection.settle();
  assert.equal(residentProtection.size(), 0);
  assert.equal(residentProtection.isProtected('4'), true); // 以後はアダプターの所有が正
});

test('常駐ペインの保護の判定を揃える: 照会の失敗のあとに該当しないと分かったペインは、通常ペインとして閉じられる', async t => {
  const { result, residentProtection, failing, tokens, clock } = await restore(t, {
    saved: oneSaved, live: [identity('4', 4)], records: [{ id: 'one', termId: '4', ownerToken: TOKEN }], tokens: { '@4': TOKEN },
    failing: new Set(['@4']),
  });
  assert.equal(termPane(result).resident, undefined);
  assert.equal(residentProtection.isProtected('4'), true);
  failing.clear();
  tokens['@4'] = OTHER; // 起動票の無いトークンだと分かった
  clock.value += 120000;
  residentProtection.settle();
  assert.equal(residentProtection.isProtected('4'), false);
  assert.equal(residentProtection.size(), 0);
});

test('常駐ペインの保護の判定を揃える: 起動票を読めない（ENOENT 以外）ペインと、定義を読めない場合のペインは、仮の保護だけを付ける', async t => {
  const { result, residentProtection } = await restore(t, {
    saved: [...oneSaved, { termId: '5', paneId: 'pane-5', tmuxPaneId: '%5', cwd: '/tmp' }],
    live: [identity('4', 4), identity('5', 5)], records: [], tokens: { '@4': TOKEN, '@5': OTHER },
    definitions: definitionsOf('one'),
    rawRecords: [[launchName('one', TOKEN), '{broken']], // 起動票が壊れていて読めない
  });
  assert.equal(termPane(result).resident, undefined);
  assert.equal(residentProtection.isProtected('4'), true);
  // もう1つのペインのトークンには起動票が無い（確定した「該当しない」）。
  assert.equal(residentProtection.isProtected('5'), false);
  const unreadable = await restore(t, {
    saved: oneSaved, live: [identity('4', 4)], records: [], tokens: { '@4': TOKEN },
    definitions: { agents: [], error: '定義を読み込めませんでした。' },
  });
  assert.equal(termPane(unreadable.result).resident, undefined);
  assert.equal(unreadable.residentProtection.isProtected('4'), true);
});

test('常駐ペインの保護の判定を揃える: 定義も記録も無いときは、保持役への照会も仮の保護も起きない', async t => {
  const { result, commands, residentProtection, clock } = await restore(t, {
    saved: oneSaved, live: [identity('4', 4), identity('7', 7)], records: [], tokens: { '@4': TOKEN, '@7': OTHER },
    definitions: { agents: [], error: '' },
  });
  assert.equal(result.panes.length, 2);
  assert.equal(commands.filter(args => args[0] === 'show-option').length, 0);
  assert.equal(residentProtection.size(), 0);
  clock.value += 120000;
  residentProtection.settle();
  assert.equal(commands.filter(args => args[0] === 'show-option').length, 0);
});
