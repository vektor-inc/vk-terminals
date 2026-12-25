'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../utils/residentRoomLayout');

const compute = options => L.computeRoomColumns({ sidebarWidth: 0, paneOpen: false, browserOpen: false, recency: ['room'], ...options });

test('会話だけの間は、相談ルームが残りの幅を全部使う', () => {
  const result = compute({ rootWidth: 1400, sidebarWidth: 280, preferredRoomWidth: 500 });
  assert.deepEqual(result.visible, { pane: false, room: true, browser: false });
  assert.equal(result.roomWidth, 1120);
  assert.deepEqual(result.hidden, []);
});

test('ペインと並べる幅は、保存値を最小幅と残りの幅の間に収める', () => {
  const width = preferredRoomWidth => compute({ rootWidth: 1000, paneOpen: true, recency: ['pane', 'room'], preferredRoomWidth }).roomWidth;
  assert.equal(width(undefined), L.DEFAULT_ROOM_WIDTH);
  assert.equal(width(0), L.DEFAULT_ROOM_WIDTH);
  assert.equal(width(NaN), L.DEFAULT_ROOM_WIDTH);
  assert.equal(width(100), 360);
  assert.equal(width(360), 360);
  assert.equal(width(680), 680);
  assert.equal(width(681), 680);
});

test('ペインと相談ルームは最小幅の合計ちょうどで並び、1px 足りないと後から開いた方だけを出す', () => {
  const options = { paneOpen: true, recency: ['pane', 'room'] };
  assert.deepEqual(compute({ ...options, rootWidth: 680 }).visible, { pane: true, room: true, browser: false });
  const narrow = compute({ ...options, rootWidth: 679 });
  assert.deepEqual(narrow.visible, { pane: true, room: false, browser: false });
  assert.deepEqual(narrow.hidden, ['room']);
});

test('ブラウザと相談ルームは、後から開いた方を残す', () => {
  const at = recency => compute({ rootWidth: 719, browserOpen: true, recency });
  assert.deepEqual(at(['room', 'browser']).visible, { pane: false, room: true, browser: false });
  assert.deepEqual(at(['browser', 'room']).visible, { pane: false, room: false, browser: true });
  assert.equal(at(['browser', 'room']).browserWidth, 719);
  assert.deepEqual(compute({ rootWidth: 720, browserOpen: true, recency: ['browser', 'room'] }).visible, { pane: false, room: true, browser: true });
});

test('3列は最小幅の合計ちょうどで並び、足りないと古い列から隠す', () => {
  const options = { paneOpen: true, browserOpen: true, recency: ['browser', 'pane', 'room'] };
  const all = compute({ ...options, rootWidth: 1040 });
  assert.deepEqual(all.visible, { pane: true, room: true, browser: true });
  assert.deepEqual([all.roomWidth, all.browserWidth], [360, 360]);
  assert.deepEqual(compute({ ...options, rootWidth: 1039 }).hidden, ['room']);
});

test('広く表示は指定の列だけを残し、戻るボタンの対象にしない', () => {
  const result = compute({ rootWidth: 1600, paneOpen: true, browserOpen: true, wide: 'room' });
  assert.deepEqual(result.visible, { pane: false, room: true, browser: false });
  assert.deepEqual(result.hidden, []);
  assert.equal(result.roomWidth, 1600);
});

test('左サイドバーは、開いている列が最小幅で並ばないときだけ閉じる', () => {
  const fold = rootWidth => L.shouldFoldSidebar({ rootWidth, sidebarWidth: 280, paneOpen: true, recency: ['pane', 'room'] });
  assert.equal(fold(960), false);
  assert.equal(fold(959), true);
});
