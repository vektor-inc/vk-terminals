'use strict';
// 切り替えの途中で終了したあとの復元を、起動票・起動結果・ペインの持ち主の組み合わせの表で確かめる（#839）。
// O = 元の起動票、C = 新しい起動票（previousToken が O）、R = C の起動結果。それぞれ「無い・読めない／不正・有効」の 3 状態。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createResidentAdapter, validateTicket, validateResult } = require('../utils/residentAgentAdapter');
const { agentKey } = require('../utils/residentAgentFiles');

const O = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const STATES = ['missing', 'bad', 'valid'];
// ランナーが書く、稼働中の起動結果。
const running = (token, extra) => ({ token, pid: 10, exited: false, ...extra });

function fixture(t, { o = 'valid', c = 'valid', r = 'missing', owner = 'C', record = C, rBody = null, oResult = null, oExtra = {}, cExtra = {}, onLifecycle = () => {} }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-restore-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const folder = path.join(directory, 'resident-agents');
  fs.mkdirSync(folder, { mode: 0o700 });
  const file = token => path.join(folder, `${agentKey('one')}-${token}.launch`);
  const write = (target, body) => fs.writeFileSync(target, typeof body === 'string' ? body : JSON.stringify(body), { mode: 0o600 });
  const config = (token, extra) => ({ id: 'one', token, engine: 'claude', cwd: directory, sessionId: CONVERSATION, ...extra });
  if (o !== 'missing') write(file(O), o === 'bad' ? '{' : config(O, oExtra));
  if (oResult) write(file(O) + '.result', oResult);
  if (c !== 'missing') write(file(C), c === 'bad' ? '{' : config(C, { previousToken: O, ...cExtra }));
  if (r !== 'missing') write(file(C) + '.result', rBody ?? (r === 'bad' ? 'null' : running(C)));
  const tokenSets = [];
  const revoked = [];
  const panes = new Map();
  const tracked = [];
  const hidden = new Set(); // ペインの一覧に出ないペイン。
  const pending = {}; // 終了の確認が残るペイン。
  if (owner === 'O' || owner === 'C') {
    panes.set('5', { cwd: directory, isTmuxPane: true, holder: { server: { pid: 1, startTime: 2 } }, residentToken: owner === 'O' ? O : C,
      setResidentToken(value) { tokenSets.push(value); this.residentToken = value; } });
  }
  const unlisted = owner === 'unlisted-O' ? O : owner === 'unlisted-C' ? C : null;
  const adapter = createResidentAdapter({ dataDirectory: directory, files: {}, listPtys: () => [...panes].filter(([id]) => !hidden.has(id)), getPty: id => panes.get(id),
    pendingStop: () => pending.termId || null, stopPane: async () => {},
    restoreLifecycle: async (...args) => { tracked.push(args); onLifecycle(); }, holdPane() {}, send() {}, paneAccess: { available: () => false, issue() {}, revoke: token => revoked.push(token) },
    locatePane: async ({ token }) => {
      if (token === unlisted) return { termId: '9' };
      const listed = [...panes].find(([, pane]) => pane.residentToken === token);
      return listed ? { termId: listed[0] } : null;
    } });
  const snapshot = () => fs.readdirSync(folder).sort().map(name => [name, fs.readFileSync(path.join(folder, name), 'utf8')]);
  // 確認済みの所有者がいるペイン（未確認の印は数えない）。
  const ownerPane = token => adapter.paneOf({ residentId: 'one', ownerToken: token });
  return { adapter, panes, hidden, pending, tokenSets, revoked, tracked, ownerPane, snapshot, file,
    record: { id: 'one', engine: 'claude', termId: '5', ownerToken: record === 'none' ? undefined : record } };
}

/**
 * 期待結果の表。上の行から順に当てはめる。
 *   O    : 元の起動票でそのまま引き継ぐ（持ち主は変えない）
 *   back : 持ち主を O へ戻して引き継ぎ、起動し直す。保存のあとで C を片付ける
 *   C    : 新しい起動票で引き継ぐ。保存のあとで O を片付ける
 *   new  : 引き継ぐペインが無い
 *   hold : 保留する（持ち主も起動票も変えない）
 *   skip : 起きない組み合わせ（C を消すのは、持ち主を O へ戻したあと）
 */
function expected({ o, c, r, owner, record }) {
  // 記録が新しい持ち主で、元の起動票も無い（新しい起動票から元のトークンも分からない）のは、起動し直しに成功したあとだけで、元のペインは残らない。
  if (['O', 'unlisted-O'].includes(owner) && record === C && o === 'missing' && c !== 'valid') return 'skip';
  if (owner === 'unlisted-O') return 'hold';
  if (owner === 'unlisted-C') return c === 'missing' && record !== C ? 'skip' : 'hold';
  if (owner === 'none') {
    const unreadable = o === 'bad' || c === 'bad'; // 起動票だけ。起動結果が読めなくても、ペインがすべて無ければ引き継ぐペインは無い。
    const single = record === C ? o === 'missing' : c === 'missing'; // トークンが 1 つだけで、切り替えの途中ではない。
    return unreadable && !single ? 'hold' : 'new';
  }
  if (owner === 'O') return o === 'valid' ? 'O' : 'hold';
  // ここから、ペインの持ち主が C。
  if (c === 'missing') return record === C ? 'hold' : 'skip';
  if (c === 'bad' || r === 'bad' || o === 'bad') return 'hold';
  if (r === 'valid') return 'C';
  return o === 'valid' ? 'back' : 'C';
}

async function check(t, input) {
  const want = expected(input);
  if (want === 'skip') return;
  const f = fixture(t, input);
  const before = f.snapshot();
  const paneToken = f.panes.get('5')?.residentToken;
  const label = JSON.stringify(input);
  if (want === 'hold') {
    const record = { ...f.record };
    for (let attempt = 0; attempt < 2; attempt += 1) { // 初回と、やり直し。
      await assert.rejects(f.adapter.restore(f.record), label);
      assert.equal(f.panes.get('5')?.residentToken, paneToken, label);
      assert.deepEqual([f.tokenSets, f.revoked, f.tracked], [[], [], []], label);
      assert.deepEqual([O, C].map(f.ownerPane), [null, null], label);
      assert.deepEqual(f.record, record, label);
      assert.deepEqual(f.snapshot(), before, label);
    }
    return;
  }
  const restored = await f.adapter.restore(f.record);
  // 引き継いだ起動票には tmux の識別情報を控える。それ以外は、保存の前に変えない。
  const withoutHolder = files => files.map(([name, body]) => [name, body.replace(/,"holderServer":\{[^}]*\}/, '')]);
  assert.deepEqual(withoutHolder(f.snapshot()), before, `${label}: 保存の前に起動票を変えない`);
  if (want === 'new') { assert.equal(restored, null, label); return; }
  assert.equal(restored.token, want === 'C' ? C : O, label);
  assert.equal(restored.relaunch === true, want === 'back', label);
  assert.deepEqual(f.tokenSets, want === 'back' ? [O] : [], label);
  restored.cleanup?.();
  const exists = token => fs.existsSync(f.file(token));
  if (want === 'back') assert.deepEqual([exists(O), exists(C)], [true, false], label);
  if (want === 'C') assert.deepEqual([exists(O), exists(C)], [false, true], label);
}

for (const owner of ['O', 'C', 'none', 'unlisted-O', 'unlisted-C']) {
  test(`A3・A7: 復元の表（持ち主 ${owner}）`, async t => {
    for (const record of [C, O]) {
      for (const o of STATES) for (const c of STATES) for (const r of STATES) await check(t, { o, c, r, owner, record });
    }
  });
}

test('A3: 記録に持ち主が無くても、起動票の名前のトークンで一覧外のペインを探す', async t => {
  const f = fixture(t, { c: 'missing', owner: 'unlisted-O', record: 'none' });
  await assert.rejects(f.adapter.restore(f.record), error => error.matchedToken === O);
});

for (const [label, body] of [['配列', '[]'], ['壊れた JSON', '{'], ['持ち主の違う結果', running(O)], ['不正な会話 ID', running(C, { conversationId: 'x' })]]) {
  test(`A7: 新しい起動の結果が${label}のときは、何も変えずに保留する`, async t => {
    await check(t, { o: 'valid', c: 'valid', r: 'bad', owner: 'C', record: C, rBody: body });
  });
}

for (const [label, body] of [['null', 'null'], ['持ち主違い', running(C)]]) {
  test(`A7: 元の起動の結果が${label}のときは、持ち主を変えずに保留する`, async t => {
    const f = fixture(t, { oResult: body });
    const before = f.snapshot();
    await assert.rejects(f.adapter.restore(f.record));
    assert.deepEqual(f.tokenSets, []);
    assert.deepEqual(f.snapshot(), before);
  });
}

test('A10: 再照合は、記録の持ち主が違うペインの持ち主も起動票も変えない', async t => {
  const f = fixture(t, {});
  delete f.panes.get('5').holder; // tmux の識別情報の控え（照合のあとに書く）は、この確認の対象にしない。
  const before = f.snapshot();
  assert.equal(await f.adapter.restore({ ...f.record, ownerToken: O }, { verifyOnly: true }), null);
  const restored = await f.adapter.restore(f.record, { verifyOnly: true });
  assert.equal(restored.token, C);
  assert.equal(restored.cleanup, undefined);
  assert.deepEqual(f.tokenSets, []);
  assert.deepEqual(f.snapshot(), before);
});

// 保留になったら、所有者・tmux の持ち主・起動票・記録・プロセスの追跡のどれも変えない。
async function assertHeld(f, run = () => f.adapter.restore(f.record)) {
  const state = () => ({ files: f.snapshot(), record: { ...f.record }, pane: f.panes.get('5')?.residentToken,
    tokenSets: [...f.tokenSets], revoked: [...f.revoked], tracked: [...f.tracked], owners: [O, C].map(f.ownerPane) });
  const before = state();
  await run().then(restored => assert.equal(restored, null), () => {}); // 保留（例外）か、照合できない（null）。
  assert.deepEqual(state(), before);
}

test('A7: 保留した復元は、やり直しでも何も変えず、読めるようになれば引き継げる', async t => {
  const f = fixture(t, { owner: 'O', oResult: 'null' });
  await assertHeld(f);
  await assertHeld(f);
  assert.equal(f.ownerPane(O), null);
  fs.writeFileSync(f.file(O) + '.result', JSON.stringify(running(O)), { mode: 0o600 });
  assert.equal((await f.adapter.restore(f.record)).token, O);
  assert.equal(f.ownerPane(O), '5');
  assert.deepEqual(f.tracked, [['5', 10]]);
});

for (const [label, verifyOnly] of [['初回の復元', false], ['同じトークンの再照合', true]]) {
  test(`A7: プロセス表を待つ間に起動結果が読めなくなっても、${label}は検証済みの値で終える`, async t => {
    let target;
    const f = fixture(t, { r: 'valid', rBody: running(C, { conversationId: CONVERSATION }),
      onLifecycle: () => fs.writeFileSync(target, '{', { mode: 0o600 }) });
    target = f.file(C) + '.result';
    const restored = await f.adapter.restore(f.record, { verifyOnly });
    assert.equal(restored.token, C);
    assert.equal(restored.conversationId, CONVERSATION);
    assert.deepEqual(f.tracked, [['5', 10]]);
  });
}

test('A7: プロセス表を待つ間に元の起動結果が読めなくなっても、持ち主を戻した復元は検証済みの値で終える', async t => {
  let target;
  const f = fixture(t, { oResult: running(O), onLifecycle: () => fs.writeFileSync(target, '{', { mode: 0o600 }) });
  target = f.file(O) + '.result';
  const restored = await f.adapter.restore(f.record);
  assert.deepEqual([restored.token, restored.relaunch, f.tokenSets], [O, true, [O]]);
});

test('A7: 同じトークンの再照合で起動結果が読めないときは、何も変えない', async t => {
  const f = fixture(t, { r: 'valid' });
  await f.adapter.restore(f.record);
  fs.writeFileSync(f.file(C) + '.result', '{', { mode: 0o600 });
  await assertHeld(f, () => f.adapter.restore(f.record, { verifyOnly: true }));
  await assertHeld(f);
});

const INVALID_FIELDS = [
  ['previousToken が空文字', { previousToken: '' }], ['previousToken が null', { previousToken: null }],
  ['previousToken が数値', { previousToken: 5 }], ['previousToken が自分のトークン', { previousToken: C }],
  ['エンジンが不正', { engine: 'other' }], ['作業フォルダが数値', { cwd: 5 }],
  ['会話 ID が不正', { conversationId: 'x' }], ['セッション ID が不正', { sessionId: 'x' }],
];
for (const [label, extra] of INVALID_FIELDS) {
  test(`A7: 起動票の${label}のときは、どの入口でも何も変えない`, async t => {
    const f = fixture(t, { r: 'valid', cExtra: extra });
    await assertHeld(f);
    await assertHeld(f);
    await assertHeld(f, () => f.adapter.restore(f.record, { verifyOnly: true }));
    const unlisted = fixture(t, { owner: 'none', cExtra: extra });
    await assertHeld(unlisted);
  });
}

for (const r of ['missing', 'valid']) {
  test(`A7: 元の起動票の項目が不正なときは、新しい起動結果が${r === 'valid' ? 'ある' : '無い'}場合も何も変えない`, async t => {
    await assertHeld(fixture(t, { r, oExtra: { engine: 'other' } }));
  });
}

// 起動票と起動結果の有効な形の表。書き手（アダプターとランナー、過去の版を含む）が書く形は有効にする。
const ID_FIELDS = { id: 'one', token: C };
const LAUNCHED = { cwd: os.tmpdir(), id: 'one', token: C, engine: 'codex', model: '', instructionsFile: '/tmp/a.md', conversationId: null, sessionId: null, definitionChanged: false, definitionHash: 'x' };
const VALID_TICKETS = {
  '最初の版': LAUNCHED,
  '起動し直しで書く項目がある版': { ...LAUNCHED, restrictionVersion: 1, previousToken: O, contextFile: '/tmp/context.json', holderServer: { pid: 1, startTime: 2 }, paneAccess: { command: 'node' } },
  '異常表示用のペイン（作業フォルダと会話 ID なし）': { version: 1, id: 'one', token: C, engine: 'claude', conversationId: null, status: 'error', reason: 'cli-missing' },
  '会話 ID の項目が無い': { id: 'one', token: C, engine: 'claude' },
};
const INVALID_TICKETS = {
  '配列': [], 'null': null, '別の定義': { ...LAUNCHED, id: 'two' }, 'ID なし': { ...LAUNCHED, id: undefined }, '別のトークン': { ...LAUNCHED, token: O },
  'エンジンなし': { ...LAUNCHED, engine: undefined }, 'エンジンが空文字': { ...LAUNCHED, engine: '' },
  ...Object.fromEntries(Object.entries({ previousToken: ['', false, null, 5, C], cwd: ['', false, null, 5, 'relative'], conversationId: ['', false, 0, 'x'], sessionId: ['', false, 0, 'x'],
    paneAccess: ['', false, null, []], holderServer: ['', null, {}, { pid: 0, startTime: 1 }, { pid: 1, startTime: '1' }] })
    .flatMap(([key, values]) => values.map(value => [`${key}=${JSON.stringify(value)}`, { ...LAUNCHED, [key]: value }]))),
};
const VALID_RESULTS = {
  'ランナー: 稼働中': { lstart: 'Fri Dec 18 10:00:00 2026', token: C, pid: 10, conversationId: CONVERSATION, exited: false, error: '' },
  'ランナー: 起動時刻を取れていない・Codex の会話前': { token: C, pid: 10, conversationId: null, exited: false, error: '' },
  'ランナー: 会話 ID の項目が無い': { token: C, pid: 10, exited: false, error: '' },
  'ランナー: 終了': { token: C, pid: 10, exited: true, reason: 'cli-exited', error: '終了しました' },
  '異常表示用のペイン': { token: C, exited: true, reason: 'cli-missing', conversationId: null },
  '異常表示用のペイン（理由の記録なし）': { token: C, exited: true },
};
const BASE_RESULT = { token: C, pid: 10, exited: false };
const INVALID_RESULTS = {
  '配列': [], 'null': null, 'トークンだけ': { token: C }, '別のトークン': { ...BASE_RESULT, token: O }, '稼働中で PID なし': { token: C, exited: false },
  ...Object.fromEntries(Object.entries({ exited: [undefined, null, '', 0, 'false'], pid: [null, '', 0, -1, 1.5, '10', false], conversationId: ['', false, 0, 'x'], lstart: [null, false, 5], reason: [null, false, 5], error: [null, false, 5] })
    .flatMap(([key, values]) => values.map(value => [`${key}=${JSON.stringify(value)}`, { ...BASE_RESULT, [key]: value }]))),
  '終了で PID が不正': { token: C, exited: true, pid: 0 },
};
test('A7: 書き手が書く形の起動票と起動結果は有効', () => {
  for (const [label, value] of Object.entries(VALID_TICKETS)) assert.doesNotThrow(() => validateTicket(JSON.parse(JSON.stringify(value)), ID_FIELDS), label);
  for (const [label, value] of Object.entries(VALID_RESULTS)) assert.doesNotThrow(() => validateResult(value, C), label);
});
test('A7: 不正な形の起動票と起動結果は有効にしない', () => {
  for (const [label, value] of Object.entries(INVALID_TICKETS)) assert.throws(() => validateTicket(value, ID_FIELDS), label);
  for (const [label, value] of Object.entries(INVALID_RESULTS)) assert.throws(() => validateResult(value, C), label);
});

test('A7: 起動結果がトークンだけのときは、新しい起動票を採用せず、元の起動票を残す', async t => {
  await assertHeld(fixture(t, { r: 'valid', rBody: { token: C } }));
});

// E は、同じ起動票（O）を指す、もう 1 つの切り替えの候補。
const E = '44444444-4444-4444-8444-444444444444';
function addCandidate(f, extra = {}, result = null) {
  fs.writeFileSync(f.file(E), JSON.stringify({ id: 'one', token: E, engine: 'claude', previousToken: O, ...extra }), { mode: 0o600 });
  if (result) fs.writeFileSync(f.file(E) + '.result', result, { mode: 0o600 });
}
const UNVERIFIABLE = [
  ['項目が不正な起動票', [{ engine: 'other' }], true],
  ['起動結果が壊れた起動票', [{}, '{'], true],
  ['起動結果がトークンだけの起動票', [{}, JSON.stringify({ token: E })], true],
  ['確かめられる起動票', [{}, JSON.stringify({ token: E, exited: true })], false],
];
for (const [label, args, remains] of UNVERIFIABLE) {
  for (const [route, r] of [['新しい側の採用', 'valid'], ['元へ戻す経路', 'missing']]) {
    test(`A7: ${route}の片付けは、もう 1 つの候補の${label}を${remains ? '残す' : '消す'}`, async t => {
      const f = fixture(t, { r });
      addCandidate(f, ...args);
      (await f.adapter.restore(f.record)).cleanup();
      assert.equal(fs.existsSync(f.file(E)), remains);
    });
  }
  test(`A7: 停止の片付けは、結び付いた${label}を${remains ? '残す' : '消す'}`, async t => {
    const f = fixture(t, { c: 'missing', owner: 'O', record: O });
    await f.adapter.restore(f.record);
    addCandidate(f, ...args);
    await f.adapter.stop({ id: 'one', engine: 'claude', termId: '5', token: O });
    assert.equal(fs.existsSync(f.file(E)), remains);
    assert.equal(fs.existsSync(f.file(O)), false);
  });
}

test('A7: 元の起動結果を確かめられないときは、新しい側を採用しても、元の起動票を残す', async t => {
  const f = fixture(t, { r: 'valid', oResult: { token: O } });
  (await f.adapter.restore(f.record)).cleanup?.();
  assert.equal(fs.existsSync(f.file(O)), true);
});

// 確認済みの所有者がいるペイン 5 は、どの保留の経路でも置き換えない。
async function verifiedOwner(t, options = {}) {
  const f = fixture(t, { c: 'missing', owner: 'O', record: O, ...options });
  await f.adapter.restore(f.record);
  assert.equal(f.ownerPane(O), '5');
  return f;
}
const HOLDS = {
  '複数の候補': async f => {
    f.panes.set('6', { ...f.panes.get('5') });
    await assert.rejects(f.adapter.restore(f.record), error => error.reason === 'duplicate-panes');
    f.panes.delete('6');
  },
  '項目が不正な起動票': async f => {
    fs.writeFileSync(f.file(C), '{', { mode: 0o600 });
    f.panes.get('5').residentToken = C;
    await assert.rejects(f.adapter.restore(f.record));
  },
  '検証の失敗': async f => {
    fs.writeFileSync(f.file(O) + '.result', 'null', { mode: 0o600 });
    await assert.rejects(f.adapter.restore(f.record));
    fs.rmSync(f.file(O) + '.result');
  },
  '終了の確認への引き継ぎ': async f => {
    f.pending.termId = '5';
    fs.writeFileSync(f.file(O) + '.result', 'null', { mode: 0o600 });
    assert.equal((await f.adapter.restore(f.record)).stopPending, true);
    fs.rmSync(f.file(O) + '.result');
  },
  '一覧外での発見': async f => {
    f.hidden.add('5');
    await assert.rejects(f.adapter.restore(f.record), error => error.matchedToken === O);
    f.hidden.clear();
  },
};
for (const [label, hold] of Object.entries(HOLDS)) {
  test(`A7: ${label}の保留は、確認済みの所有者を置き換えない`, async t => {
    const f = await verifiedOwner(t);
    await hold(f);
    assert.equal(f.ownerPane(O), '5');
  });
}

test('A7: 複数の候補の保留では、どの候補も確認済みの所有者にしない', async t => {
  const f = fixture(t, { c: 'missing', owner: 'O', record: O });
  f.panes.set('6', { ...f.panes.get('5') });
  await assert.rejects(f.adapter.restore(f.record));
  assert.equal(f.ownerPane(O), null);
  assert.equal(f.adapter.owns('5') && f.adapter.owns('6'), true);
});

test('#839: 起動票の resumeFolder は省略でき、あれば絶対パスの文字列だけを認める', () => {
  const { validateTicket } = require('../utils/residentAgentAdapter');
  const ticket = { id: 'one', token: O, engine: 'claude' };
  assert.doesNotThrow(() => validateTicket(ticket, { id: 'one', token: O }));
  assert.doesNotThrow(() => validateTicket({ ...ticket, resumeFolder: os.tmpdir() }, { id: 'one', token: O }));
  for (const resumeFolder of ['relative', 1, null]) assert.throws(() => validateTicket({ ...ticket, resumeFolder }, { id: 'one', token: O }));
});
