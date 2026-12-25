// 常駐エージェントのペインを、グリッドにも格納一覧にも出さずに持ち、
// 必要なときだけ「エリアいっぱい」に表示するための計算（issue #730）。
// 既存の単独表示（paneFocusMode.js）と同じ形で、格納・復元・保存する対象だけを決める。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKResidentPaneView = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const isResident = (terminals, id) => terminals?.[id]?.resident === true;

  // 常駐ペインを除いた並びを返す。通常ペインとして数えない箇所と、保存・復元で共通に使う。
  function withoutResidents(ids, terminals) {
    return (Array.isArray(ids) ? ids : []).filter(id => !isResident(terminals, id));
  }

  // 表示を始めるときにグリッドから格納する対象。通常の単独表示と違い、閉じる操作を保護した
  // 通常ペインも「エリアいっぱい」のために格納する（しまうと必ず戻す）。
  function panesToStash(order, terminals) {
    return withoutResidents(order, terminals);
  }

  // しまうときにグリッドへ戻す対象。開始時に格納したもののうち、まだ格納中で存在するものだけを戻す。
  // 手動で戻された・閉じられたペインには触れず、保護された通常ペインも戻す。
  function panesToRestore(stashedIds, stashOrder, terminals) {
    return (Array.isArray(stashedIds) ? stashedIds : [])
      .filter(id => stashOrder.includes(id) && terminals[id] && !isResident(terminals, id));
  }

  // 常駐ペインを描画・フォーカス・分割元の候補から外した並びを返す。
  function visibleNormalIds(ids, terminals) {
    return withoutResidents(ids, terminals);
  }

  // 格納一覧からペインを一時的に抜くときに、前後のペインの ID を控える。並びに無ければ null。
  // 抜いている間にほかのペインが終了・追加されると番号はずれるため、番号ではなく隣で覚える。
  function slotOf(stashOrder, paneId) {
    const index = stashOrder.indexOf(paneId);
    if (index < 0) return null;
    return { before: stashOrder.slice(0, index), after: stashOrder.slice(index + 1) };
  }

  // 抜いたペインを戻した並びを返す。残っている後ろのペインの直前、無ければ残っている前のペインの直後へ入れる。
  // どちらも残っていなければ、今あるのは後から追加されたペインだけなので先頭へ入れる。控えが無ければ末尾。
  function returnToSlot(stashOrder, paneId, slot) {
    const result = stashOrder.filter(id => id !== paneId);
    let index = result.length;
    if (slot) {
      const next = slot.after.find(id => result.includes(id));
      // 前のペインが1つも残っていなければ indexOf(undefined) が -1 になり、先頭へ入る。
      const previous = slot.before.findLast(id => result.includes(id));
      index = next !== undefined ? result.indexOf(next) : result.indexOf(previous) + 1;
    }
    result.splice(index, 0, paneId);
    return result;
  }

  // 保存・保持役へ送る並び。常駐ペインは並びに含めず、表示中は表示を始める前の並びとして保存する。
  // 保存した並びに常駐ペインが入らないので、再起動後もしまわれたまま戻る。
  function layoutForSave({ order, stashOrder, focusedPaneId, view, terminals }) {
    let grid = withoutResidents(order, terminals);
    let stashed = withoutResidents(stashOrder, terminals);
    // 相談ルームの横に出している通常ペインは、格納したままの扱いに戻してから組み直す。
    if (view?.room && grid.includes(view.selectedId)) {
      grid = grid.filter(id => id !== view.selectedId);
      stashed = returnToSlot(stashed, view.selectedId, view.slot);
    }
    if (!view) return { order: grid, stashOrder: stashed, focusedPaneId: isResident(terminals, focusedPaneId) ? null : focusedPaneId };
    const restoreIds = panesToRestore(view.stashedIds, stashed, terminals);
    const restored = [...grid, ...restoreIds];
    const savedOrder = view.originalOrder
      .filter(id => restored.includes(id))
      .concat(restored.filter(id => !view.originalOrder.includes(id)));
    const focus = [view.focusedPaneId, focusedPaneId].find(id => id && savedOrder.includes(id)) || null;
    return { order: savedOrder, stashOrder: stashed.filter(id => !restoreIds.includes(id)), focusedPaneId: focus };
  }

  // 復元した画面の並びから常駐ペインを除く。古い保存（常駐ペインがグリッドや格納側にある）も同じ扱い。
  function layoutForRestore(order, stashOrder, panes) {
    const residentIds = new Set(panes.filter(pane => pane.resident === true).map(pane => pane.paneId));
    return {
      order: (Array.isArray(order) ? order : []).filter(id => !residentIds.has(id)),
      stashOrder: (Array.isArray(stashOrder) ? stashOrder : []).filter(id => !residentIds.has(id)),
      residentIds,
    };
  }

  // 新しいペインが引き継ぐ元になれるか。常駐ペインのエンジンやモデルを通常ペインへ持ち込まない。
  function canInheritFrom(terminals, id) {
    return !!terminals?.[id] && !isResident(terminals, id);
  }

  // 並びを開始前の順へ戻せたときだけ、手動リサイズ比率も戻す（列数・行数が変わると意味が変わるため）。
  function sizingToRestore(view, order) {
    const same = order.length === view.originalOrder.length
      && view.originalOrder.every((id, index) => order[index] === id);
    return same && (view.colFr || view.rowFr) ? { colFr: view.colFr, rowFr: view.rowFr } : null;
  }

  return { panesToStash, panesToRestore, visibleNormalIds, layoutForSave, layoutForRestore, canInheritFrom, sizingToRestore, withoutResidents, slotOf, returnToSlot };
});
