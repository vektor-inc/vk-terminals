const test = require('node:test');
const assert = require('node:assert/strict');
const { panesToStash, panesToRestore, layoutForSave, layoutForRestore, canInheritFrom, sizingToRestore, visibleNormalIds } = require('../renderer/residentPaneView');
const { panesToStash: normalPanesToStash } = require('../renderer/paneFocusMode');

test('常駐の表示では、閉鎖を保護した通常ペインも格納する（通常の単独表示は保護ペインを残す）', () => {
  const terminals = { a: {}, b: { lock: { close: false } }, c: { lock: { close: true } } };
  assert.deepEqual(panesToStash(['a', 'b', 'c'], terminals), ['a', 'b', 'c']);
  assert.deepEqual(normalPanesToStash(['a', 'b', 'c'], 'a', terminals), ['c']);
});

test('常駐ペインはグリッドの並びを格納する対象に含めない', () => {
  const terminals = { a: {}, r: { resident: true }, b: {} };
  assert.deepEqual(panesToStash(['a', 'r', 'b'], terminals), ['a', 'b']);
});

test('しまうときは、開始時に格納して今も格納中の通常ペインを、保護したものも含めて戻す', () => {
  const terminals = { a: {}, b: { lock: { close: false } }, r: { resident: true } };
  assert.deepEqual(panesToRestore(['a', 'b', 'gone'], ['b', 'a', 'manual'], terminals), ['a', 'b']);
});

test('手動で戻された・閉じられたペインは、しまうときに戻さない', () => {
  const terminals = { a: {} };
  assert.deepEqual(panesToRestore(['a', 'b'], ['b'], terminals), []);
  assert.deepEqual(panesToRestore(['a', 'b'], ['a', 'b'], terminals), ['a']);
});

test('操作開始前から格納一覧にあったペインは、しまうときに触らない', () => {
  const terminals = { a: {}, old: {} };
  // 開始時の格納は a だけ。old は開始前から格納一覧にあった。
  assert.deepEqual(panesToRestore(['a'], ['old', 'a'], terminals), ['a']);
});

test('保存する並びに常駐ペインを含めない', () => {
  const terminals = { a: {}, r: { resident: true }, s: {} };
  const saved = layoutForSave({ order: ['r', 'a'], stashOrder: ['s'], focusedPaneId: 'r', view: null, terminals });
  assert.deepEqual(saved, { order: ['a'], stashOrder: ['s'], focusedPaneId: null });
});

test('常駐の表示中は、表示を始める前の並びとして保存する', () => {
  const terminals = { a: {}, b: { lock: { close: false } }, r: { resident: true }, old: {} };
  const view = { selectedId: 'r', stashedIds: ['a', 'b'], originalOrder: ['a', 'b'], focusedPaneId: 'b' };
  const saved = layoutForSave({ order: ['r'], stashOrder: ['old', 'a', 'b'], focusedPaneId: 'r', view, terminals });
  assert.deepEqual(saved, { order: ['a', 'b'], stashOrder: ['old'], focusedPaneId: 'b' });
});

test('復元では、古い保存でグリッドや格納側にあった常駐ペインも並びから外す', () => {
  const panes = [{ paneId: 'pane-1' }, { paneId: 'pane-2', resident: true }, { paneId: 'pane-3', resident: true }];
  const result = layoutForRestore(['pane-1', 'pane-2'], ['pane-3'], panes);
  assert.deepEqual(result.order, ['pane-1']);
  assert.deepEqual(result.stashOrder, []);
  assert.deepEqual([...result.residentIds], ['pane-2', 'pane-3']);
});

test('常駐ペインは新しいペインの引き継ぎ元・分割元の候補にならない', () => {
  const terminals = { a: {}, r: { resident: true } };
  assert.equal(canInheritFrom(terminals, 'a'), true);
  assert.equal(canInheritFrom(terminals, 'r'), false);
  assert.equal(canInheritFrom(terminals, 'missing'), false);
  assert.deepEqual(visibleNormalIds(['r', 'a'], terminals), ['a']);
});

test('並びを元へ戻せたときだけ列幅・行の比率を戻す', () => {
  const view = { originalOrder: ['a', 'b'], colFr: [2, 1], rowFr: null };
  assert.deepEqual(sizingToRestore(view, ['a', 'b']), { colFr: [2, 1], rowFr: null });
  assert.equal(sizingToRestore(view, ['b', 'a']), null);
  assert.equal(sizingToRestore(view, ['a', 'b', 'new']), null);
  assert.equal(sizingToRestore({ originalOrder: ['a'], colFr: null, rowFr: null }, ['a']), null);
});

test('相談ルームの横に出している通常ペインは、開く前の並びとして保存する', () => {
  const terminals = { a: {}, b: {}, old: {}, r: { resident: true } };
  const base = { resident: true, room: true, originalOrder: ['a', 'b'], stashedIds: ['a', 'b'], focusedPaneId: 'a' };
  // 開く前にグリッドにあったペインは、グリッドへ戻した形で保存する。
  const shown = layoutForSave({ order: ['b'], stashOrder: ['old', 'a'], focusedPaneId: 'b', view: { ...base, selectedId: 'b', slotStashIndex: 2 }, terminals });
  assert.deepEqual(shown, { order: ['a', 'b'], stashOrder: ['old'], focusedPaneId: 'a' });
  // もとから格納していたペインは、元の位置の格納のまま保存する。
  const stashed = layoutForSave({ order: ['old'], stashOrder: ['a', 'b'], focusedPaneId: 'old', view: { ...base, selectedId: 'old', slotStashIndex: 0 }, terminals });
  assert.deepEqual(stashed, { order: ['a', 'b'], stashOrder: ['old'], focusedPaneId: 'a' });
  const resident = layoutForSave({ order: ['r'], stashOrder: ['old', 'a', 'b'], focusedPaneId: 'r', view: { ...base, selectedId: 'r' }, terminals });
  assert.deepEqual(resident, { order: ['a', 'b'], stashOrder: ['old'], focusedPaneId: 'a' });
});

test('相談ルーム表示中の保存は通常ペインの元の並びと追加ペインを復元し、既存の格納を保つ', () => {
  const terminals = { a: {}, b: { lock: { close: false } }, old: {}, added: {}, r: { resident: true } };
  const view = { resident: true, room: true, selectedId: null, originalOrder: ['b', 'a'], stashedIds: ['b', 'a', 'added'], focusedPaneId: 'a' };
  const saved = layoutForSave({ order: [], stashOrder: ['old', 'b', 'a', 'added'], focusedPaneId: null, view, terminals });
  assert.deepEqual(saved, { order: ['b', 'a', 'added'], stashOrder: ['old'], focusedPaneId: 'a' });
  assert.deepEqual(panesToRestore(view.stashedIds, ['old', 'a', 'added'], terminals), ['a', 'added']);
});
