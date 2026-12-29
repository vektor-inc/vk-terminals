'use strict';
// 切り替えの途中で終了したあとの復元を、起動票・起動結果・ペインの持ち主の組み合わせの表で確かめる（#839）。
// O = 元の起動票、C = 新しい起動票（previousToken が O）、R = C の起動結果。それぞれ「無い・読めない／不正・有効」の 3 状態。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createResidentAdapter } = require('../utils/residentAgentAdapter');
const { agentKey } = require('../utils/residentAgentFiles');

const O = '11111111-1111-4111-8111-111111111111';
const C = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const STATES = ['missing', 'bad', 'valid'];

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
  if (r !== 'missing') write(file(C) + '.result', rBody ?? (r === 'bad' ? 'null' : { token: C }));
  const tokenSets = [];
  const revoked = [];
  const panes = new Map();
  const tracked = [];
  if (owner === 'O' || owner === 'C') {
    panes.set('5', { cwd: directory, isTmuxPane: true, holder: { server: { pid: 1, startTime: 2 } }, residentToken: owner === 'O' ? O : C,
      setResidentToken(value) { tokenSets.push(value); this.residentToken = value; } });
  }
  const unlisted = owner === 'unlisted-O' ? O : owner === 'unlisted-C' ? C : null;
  const adapter = createResidentAdapter({ dataDirectory: directory, files: {}, listPtys: () => [...panes], getPty: id => panes.get(id),
    restoreLifecycle: async (...args) => { tracked.push(args); onLifecycle(); }, holdPane() {}, send() {}, paneAccess: { available: () => false, issue() {}, revoke: token => revoked.push(token) },
    locatePane: async ({ token }) => {
      if (token === unlisted) return { termId: '9' };
      const listed = [...panes].find(([, pane]) => pane.residentToken === token);
      return listed ? { termId: listed[0] } : null;
    } });
  const snapshot = () => fs.readdirSync(folder).sort().map(name => [name, fs.readFileSync(path.join(folder, name), 'utf8')]);
  // 確認済みの所有者がいるペイン（未確認の印は数えない）。
  const ownerPane = token => adapter.paneOf({ residentId: 'one', ownerToken: token });
  return { adapter, panes, tokenSets, revoked, tracked, ownerPane, snapshot, file,
    record: { id: 'one', engine: 'claude', termId: '5', ownerToken: record === 'none' ? undefined : record, restartToken: O } };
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
  if (owner === 'unlisted-O') return 'hold';
  if (owner === 'unlisted-C') return c === 'missing' && record !== C ? 'skip' : 'hold';
  if (owner === 'none') {
    const unreadable = o === 'bad' || c === 'bad' || (c === 'valid' && r === 'bad');
    const single = record !== C && c === 'missing'; // トークンが 1 つだけで、切り替えの途中ではない。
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
  delete f.record.restartToken;
  await assert.rejects(f.adapter.restore(f.record), error => error.matchedToken === O);
});

for (const [label, body] of [['配列', '[]'], ['壊れた JSON', '{'], ['持ち主の違う結果', { token: O }], ['不正な会話 ID', { token: C, conversationId: 'x' }]]) {
  test(`A7: 新しい起動の結果が${label}のときは、何も変えずに保留する`, async t => {
    await check(t, { o: 'valid', c: 'valid', r: 'bad', owner: 'C', record: C, rBody: body });
  });
}

for (const [label, body] of [['null', 'null'], ['持ち主違い', { token: C }]]) {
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
  await assert.rejects(run());
  assert.deepEqual(state(), before);
}

test('A7: 保留した復元は、やり直しでも何も変えず、読めるようになれば引き継げる', async t => {
  const f = fixture(t, { owner: 'O', oResult: 'null' });
  await assertHeld(f);
  await assertHeld(f);
  assert.equal(f.ownerPane(O), null);
  fs.writeFileSync(f.file(O) + '.result', JSON.stringify({ token: O, pid: 10 }), { mode: 0o600 });
  assert.equal((await f.adapter.restore(f.record)).token, O);
  assert.equal(f.ownerPane(O), '5');
  assert.deepEqual(f.tracked, [['5', 10]]);
});

for (const [label, verifyOnly] of [['初回の復元', false], ['同じトークンの再照合', true]]) {
  test(`A7: プロセス表を待つ間に起動結果が読めなくなっても、${label}は検証済みの値で終える`, async t => {
    let target;
    const f = fixture(t, { r: 'valid', rBody: { token: C, pid: 10, conversationId: CONVERSATION },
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
  const f = fixture(t, { oResult: { token: O, pid: 10 }, onLifecycle: () => fs.writeFileSync(target, '{', { mode: 0o600 }) });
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
