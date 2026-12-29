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

function fixture(t, { o = 'valid', c = 'valid', r = 'missing', owner = 'C', record = C, rBody = null, oResult = null }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-restore-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const folder = path.join(directory, 'resident-agents');
  fs.mkdirSync(folder, { mode: 0o700 });
  const file = token => path.join(folder, `${agentKey('one')}-${token}.launch`);
  const write = (target, body) => fs.writeFileSync(target, typeof body === 'string' ? body : JSON.stringify(body), { mode: 0o600 });
  const config = (token, extra) => ({ id: 'one', token, engine: 'claude', cwd: directory, sessionId: CONVERSATION, ...extra });
  if (o !== 'missing') write(file(O), o === 'bad' ? '{' : config(O, {}));
  if (oResult) write(file(O) + '.result', oResult);
  if (c !== 'missing') write(file(C), c === 'bad' ? '{' : config(C, { previousToken: O }));
  if (r !== 'missing') write(file(C) + '.result', rBody ?? (r === 'bad' ? 'null' : { token: C }));
  const tokenSets = [];
  const revoked = [];
  const panes = new Map();
  if (owner === 'O' || owner === 'C') {
    panes.set('5', { cwd: directory, isTmuxPane: true, residentToken: owner === 'O' ? O : C,
      setResidentToken(value) { tokenSets.push(value); this.residentToken = value; } });
  }
  const unlisted = owner === 'unlisted-O' ? O : owner === 'unlisted-C' ? C : null;
  const adapter = createResidentAdapter({ dataDirectory: directory, files: {}, listPtys: () => [...panes], getPty: id => panes.get(id),
    restoreLifecycle: async () => {}, send() {}, paneAccess: { available: () => false, issue() {}, revoke: token => revoked.push(token) },
    locatePane: async ({ token }) => {
      if (token === unlisted) return { termId: '9' };
      const listed = [...panes].find(([, pane]) => pane.residentToken === token);
      return listed ? { termId: listed[0] } : null;
    } });
  const snapshot = () => fs.readdirSync(folder).sort().map(name => [name, fs.readFileSync(path.join(folder, name), 'utf8')]);
  return { adapter, panes, tokenSets, revoked, snapshot, file,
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
    await assert.rejects(f.adapter.restore(f.record), label);
    assert.equal(f.panes.get('5')?.residentToken, paneToken, label);
    assert.deepEqual([f.tokenSets, f.revoked], [[], []], label);
    assert.deepEqual(f.snapshot(), before, label);
    return;
  }
  const restored = await f.adapter.restore(f.record);
  assert.deepEqual(f.snapshot(), before, `${label}: 保存の前に起動票を変えない`);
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
  const before = f.snapshot();
  assert.equal(await f.adapter.restore({ ...f.record, ownerToken: O }, { verifyOnly: true }), null);
  const restored = await f.adapter.restore(f.record, { verifyOnly: true });
  assert.equal(restored.token, C);
  assert.equal(restored.cleanup, undefined);
  assert.deepEqual(f.tokenSets, []);
  assert.deepEqual(f.snapshot(), before);
});
