const test = require('node:test');
const assert = require('node:assert/strict');
const { create, followShown, isStopCompleted, WAIT_MS } = require('../renderer/residentHandoff');
const sidebar = require('../renderer/residentSidebar');

const running = termId => ({ status: 'running', termId });

test('終了後、何も選ばずに復旧したら、元の常駐の新しい termId を引き継ぐ', () => {
  const handoff = create();
  handoff.arm('a1', 1000);
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 2000, canShow: true }), 't2');
  // 引き継いだ後は二度目を返さない。
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 2100, canShow: true }), null);
});

test('終了 → ブラウザを広く表示 → 復旧では、元の常駐を表示しない', () => {
  const handoff = create();
  handoff.arm('a1', 1000);
  handoff.noteDisplayChoice(); // ブラウザの広い表示
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 2000, canShow: false }), null);
  // 広い表示を解除しても、古い復旧待ちは戻らない。
  handoff.noteDisplayChoice();
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 2100, canShow: true }), null);
});

test('終了 → 別カードを表示 → しまう → 復旧では、元の常駐を表示しない', () => {
  const handoff = create();
  handoff.arm('a1', 1000);
  handoff.noteDisplayChoice(); // 別の常駐を表示
  handoff.noteDisplayChoice(); // しまう
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 2000, canShow: true }), null);
});

test('通常ペインの単独表示を選んだ後の復旧でも、元の常駐を表示しない', () => {
  const handoff = create();
  handoff.arm('a1', 1000);
  handoff.noteDisplayChoice();
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 2000, canShow: false }), null);
});

test('復旧待ちを記録した後に表示操作が無くても、別の表示が出ている間は引き継がない（待ちは残る）', () => {
  const handoff = create();
  handoff.arm('a1', 1000);
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 2000, canShow: false }), null);
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 2100, canShow: true }), 't2');
});

test('待ち時間を過ぎた・停止・削除・別のエージェントでは引き継がない', () => {
  let handoff = create();
  handoff.arm('a1', 1000);
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 1000 + WAIT_MS + 1, canShow: true }), null);
  handoff = create(); handoff.arm('a1', 1000);
  assert.equal(handoff.take({ id: 'a1', next: { status: 'stopped', termId: 't2' }, now: 1500, canShow: true }), null);
  handoff = create(); handoff.arm('a1', 1000);
  assert.equal(handoff.take({ id: 'a1', next: null, now: 1500, canShow: true }), null);
  handoff = create(); handoff.arm('a1', 1000);
  assert.equal(handoff.take({ id: 'b2', next: running('t9'), now: 1500, canShow: true }), null);
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 1600, canShow: true }), 't2');
});

test('復旧で termId が変わったら、表示は新しいペインへ移る', () => {
  assert.deepEqual(followShown({ shownTermId: 't1', previous: running('t1'), next: running('t2') }), { action: 'move', termId: 't2' });
  assert.deepEqual(followShown({ shownTermId: 1, previous: running('1'), next: running(2) }), { action: 'move', termId: 2 });
});

test('同じ termId の更新・別エージェントの変化・表示中でないときは何もしない', () => {
  assert.deepEqual(followShown({ shownTermId: 't1', previous: running('t1'), next: running('t1') }), { action: null });
  assert.deepEqual(followShown({ shownTermId: 't1', previous: running('t5'), next: running('t6') }), { action: null });
  assert.deepEqual(followShown({ shownTermId: null, previous: running('t1'), next: running('t2') }), { action: null });
});

test('停止では表示をしまい、削除ではしまわない（残るペインは通常のペインの通知、終了したペインは終了の通知が片付ける）', () => {
  assert.deepEqual(followShown({ shownTermId: 't1', previous: running('t1'), next: { status: 'stopped', termId: null } }), { action: 'hide' });
  assert.deepEqual(followShown({ shownTermId: 't1', previous: running('t1'), next: null }), { action: null });
});

// app.js の配線の確認。表示操作の入口がすべて世代を進めないと、復旧待ちが取り消されない。
const fs = require('node:fs');
const path = require('node:path');
const appSource = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, name);
  const next = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, next === -1 ? undefined : next);
}

test('エリアの見せ方を選ぶ入口は、すべて表示操作として記録する', () => {
  for (const name of ['showResidentPane', 'hideResidentPane', 'showRoomPane', 'releaseRoomPane', 'togglePaneFocusMode', 'enterInternalBrowserWide', 'exitInternalBrowserWide']) {
    assert.match(functionBody(appSource, name), /residentHandoff\.noteDisplayChoice\(\)/, name);
  }
});

test('利用者の操作は文書全体で1か所に集めて世代を進める', () => {
  assert.match(appSource, /for \(const type of \['pointerdown', 'keydown', 'click'\]\) \{\n  document\.addEventListener\(type, event => \{ if \(event\.isTrusted\) residentHandoff\.noteDisplayChoice\(\)/);
});

test('終了の記録は、しまう処理の後に行い、復旧待ちは表示がないときだけ引き継ぐ', () => {
  const body = functionBody(appSource, 'closeResidentPane');
  assert.ok(body.indexOf('hideResidentPane(') < body.indexOf('residentHandoff.arm('));
  assert.match(functionBody(appSource, 'handleResidentAgentState'), /canShow: !!candidate && \(!paneFocusMode \|\| \(paneFocusMode\.room === true && !paneFocusMode\.selectedId\)\) && !internalBrowserWide/);
});

test('常駐の定義を読み書きする受け口は、すべて送信元の確認を通す', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  for (const channel of ['read', 'save', 'remove', 'availability']) {
    const start = main.indexOf(`ipcMain.handle('resident-agents:${channel}'`);
    assert.notEqual(start, -1, channel);
    const end = main.indexOf('\n});', start);
    assert.match(main.slice(start, end), /assertResidentDefinitionSender\(event\)/, channel);
  }
  // 状態の取得・停止・再開も、同じ送信元の確認を通す（送信元の確認を揃える）。
  const handle = main.slice(main.indexOf('async function handleResidentCommand('), main.indexOf("ipcMain.handle('resident-agents:stop'"));
  assert.match(handle, /assertResidentDefinitionSender\(event\);\n  if \(action === 'states'\)/);
  assert.doesNotMatch(handle, /event\.sender !==/);
  for (const channel of ['stop', 'resume', 'states']) assert.match(main, new RegExp(`ipcMain\\.handle\\('resident-agents:${channel}', \\(?event[^\\n]*handleResidentCommand\\(event`), channel);
  assert.match(main, /function assertResidentDefinitionSender\(event\) \{\n  if \(!isInternalBrowserSender\(event\)\) throw/);
});

test('表示操作の世代は、表示操作のたびに進み、遅れて実行する処理が待っている間の操作を検出できる', () => {
  const handoff = create();
  const before = handoff.generation();
  assert.equal(handoff.generation(), before);
  handoff.noteDisplayChoice();
  assert.equal(handoff.generation(), before + 1);
});

test('A88: 表示中のペインをしまうのは、停止が完了したとき（停止中で termId が無い）だけ。停止中の印だけで元の termId が残っているあいだはしまわない', () => {
  const previous = running('t1');
  assert.deepEqual(followShown({ shownTermId: 't1', previous, next: { status: 'stopped', termId: null } }), { action: 'hide' });
  assert.deepEqual(followShown({ shownTermId: 't1', previous, next: { status: 'stopped' } }), { action: 'hide' });
  // 停止に失敗したあとの保存し直し: 停止中の印と元の termId が届く。ペインは残っているのでしまわない。
  assert.deepEqual(followShown({ shownTermId: 't1', previous, next: { status: 'stopped', stopped: true, termId: 't1' } }), { action: null });
  assert.deepEqual(followShown({ shownTermId: 't1', previous: { status: 'stopped', termId: 't1' }, next: { status: 'stopped', termId: null } }), { action: 'hide' });
});

test('A88: 停止の完了の判定は、サイドバーの isStopCompleted と同じ結果になる', () => {
  const samples = [undefined, null, {}, { status: 'running', termId: 't1' }, { status: 'running', termId: null }, { status: 'error', termId: 't1' },
    { status: 'stopped' }, { status: 'stopped', termId: null }, { status: 'stopped', termId: '' }, { status: 'stopped', termId: 't1' }, { status: 'stopped', termId: 0 }, { status: 'stopped', termId: '0' }];
  for (const sample of samples) assert.equal(isStopCompleted(sample), sidebar.isStopCompleted(sample), JSON.stringify(sample));
});

test('A88: 停止中の通知では、ペインが残っていても（termId があっても）復旧待ちを取り消す', () => {
  const handoff = create();
  handoff.arm('a1', 1000);
  // 停止を求めたら取り消す（status が stopped の通知。termId の有無によらない）。
  assert.equal(handoff.take({ id: 'a1', next: { status: 'stopped', termId: 't1' }, now: 1100, canShow: true }), null);
  assert.equal(handoff.take({ id: 'a1', next: running('t2'), now: 1200, canShow: true }), null);
});
