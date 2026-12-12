const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isNearOutputBottom } = require('../renderer/mobilePreviewText');

// 末尾・許容幅の境界・読書中・短い出力を区別する。
test('mobile output follows only within 24 pixels of the bottom', () => {
  assert.equal(isNearOutputBottom(1000, 600, 400), true);
  assert.equal(isNearOutputBottom(1000, 576, 400), true);
  assert.equal(isNearOutputBottom(1000, 575, 400), false);
  assert.equal(isNearOutputBottom(1000, 0, 400), false);
  assert.equal(isNearOutputBottom(200, 0, 400), true);
  assert.equal(isNearOutputBottom(1000, 600.5, 400), true);
});
