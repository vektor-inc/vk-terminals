const { test } = require('node:test');
const assert = require('node:assert/strict');
const screen = require('./helpers/mobile-renderer');

test('モバイルプレビュー: 生 CR で再描画された日本語行が数文字ごとの改行にならず1行に表示される', t => {
  const ui = screen(t);
  ui.render({ terminals: { 1: { termId: '1', lastLines: ['ペイン', 'ペインの', 'ペインのリンク付き', 'ペインのリンク付きの部分、B'].join('\r') } } });
  const text = ui.cards['1'].pre.textContent;
  assert.equal(text, 'ペインのリンク付きの部分、B');
  assert.equal(text.includes('ペイン\n'), false);
  assert.equal((text.match(/\n/g) || []).length, 0);
});
