const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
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
  const shown = layoutForSave({ order: ['b'], stashOrder: ['old', 'a'], focusedPaneId: 'b', view: { ...base, selectedId: 'b', slot: { before: ['old', 'a'], after: [] } }, terminals });
  assert.deepEqual(shown, { order: ['a', 'b'], stashOrder: ['old'], focusedPaneId: 'a' });
  // もとから格納していたペインは、元の位置の格納のまま保存する。
  const stashed = layoutForSave({ order: ['old'], stashOrder: ['a', 'b'], focusedPaneId: 'old', view: { ...base, selectedId: 'old', slot: { before: [], after: ['a', 'b'] } }, terminals });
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

// 相談ルームの「出す・しまう」を app.js の関数そのもので動かす。
function roomHarness(stashOrder) {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const code = ['removeRoomPane', 'showRoomPane', 'releaseRoomPane'].map(name => {
    const found = source.match(new RegExp(`\\nfunction ${name}\\([^]*?\\n\\}`))?.[0];
    assert.ok(found, name);
    return found;
  }).join('\n');
  const terminals = Object.fromEntries(stashOrder.map(id => [id, {}]));
  const noop = () => {};
  const context = vm.createContext({
    ResidentPaneView: require('../renderer/residentPaneView'), terminals,
    tree: { order: [], stashOrder: stashOrder.slice() },
    paneFocusMode: { resident: true, room: true, selectedId: null, stashedIds: [], originalOrder: [] },
    focusedPaneId: null, roomSidebarPinned: false, roomCallerDecidesFocus: false, residentRoomColumn: null, residentHandoff: { noteDisplayChoice: noop },
    flushPendingLayoutUpdate: noop, resetGridSizing: noop, captureRenderFocus: () => null, restoreRenderFocus: noop,
    render: noop, requestAnimationFrame: noop, isFocusLost: () => false, residentRoomView: { focus: noop },
  });
  vm.runInContext(code, context);
  // vm の中で作った配列は、比較の前にこちら側の配列へ写す。
  return {
    show: id => context.showRoomPane(id),
    release: () => context.releaseRoomPane(),
    close(id) { context.tree.stashOrder = context.tree.stashOrder.filter(item => item !== id); delete terminals[id]; },
    add(id) { terminals[id] = {}; context.tree.stashOrder.push(id); },
    move(order) { context.tree.stashOrder = order.slice(); },
    stash: () => Array.from(context.tree.stashOrder),
    saved: () => Array.from(layoutForSave({ order: Array.from(context.tree.order), stashOrder: Array.from(context.tree.stashOrder), focusedPaneId: null, view: context.paneFocusMode, terminals }).stashOrder),
  };
}

for (const [name, initial, shown, change, expected] of [
  ['前のペインを終了する', ['x', 'y', 'z'], 'y', f => f.close('x'), ['y', 'z']],
  ['後ろのペインを終了する', ['x', 'y', 'z'], 'y', f => f.close('z'), ['x', 'y']],
  ['直後のペインを終了し、その後ろが残る', ['x', 'y', 'z', 'w'], 'y', f => f.close('z'), ['x', 'y', 'w']],
  ['末尾のペインを出し、前を終了して追加する', ['x', 'w', 'y'], 'y', f => { f.close('w'); f.add('n'); }, ['x', 'y', 'n']],
  ['前後をすべて終了して追加する', ['x', 'y', 'z'], 'y', f => { f.close('x'); f.close('z'); f.add('n'); }, ['y', 'n']],
  ['1件だけの状態で追加する', ['y'], 'y', f => f.add('n'), ['y', 'n']],
  ['追加だけする', ['x', 'y', 'z'], 'y', f => f.add('n'), ['x', 'y', 'z', 'n']],
  ['残りを並べ替える', ['x', 'y', 'z'], 'y', f => f.move(['z', 'x']), ['y', 'z', 'x']],
]) {
  test(`相談ルームの横に出した格納ペインは、${name}場合も元の並びへ戻し、保存も同じ並びにする`, () => {
    const f = roomHarness(initial);
    f.show(shown);
    change(f);
    assert.deepEqual(f.saved(), expected);
    f.release();
    assert.deepEqual(f.stash(), expected);
  });
}

test('相談ルームの横のペインを切り替えても、前のペインは元の位置へ戻る', () => {
  const f = roomHarness(['x', 'y', 'z']);
  f.show('y'); f.close('x'); f.show('z');
  assert.deepEqual(f.stash(), ['y']);
  assert.deepEqual(f.saved(), ['y', 'z']);
  f.release();
  assert.deepEqual(f.stash(), ['y', 'z']);
});
