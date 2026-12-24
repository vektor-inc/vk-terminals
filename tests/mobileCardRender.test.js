const { test } = require('node:test');
const assert = require('node:assert/strict');
const screen = require('./helpers/mobile-renderer');

test('モバイル: 未使用クイック入力ボタン（1/2/3/Enter, Yes/No/Esc/Ctrl-C）が削除されている', t => {
  const ui = screen(t);
  const card = ui.ensureCard('1').root;
  assert.equal(card.querySelectorAll('.actions button.k:not(.kill)').length, 0);
  const labels = ['1', '2', '3', '↵ Enter', 'Yes (y↵)', 'No (n↵)', 'Esc', 'Ctrl-C'];
  for (const label of labels) {
    assert.equal([...card.querySelectorAll('.actions button')].filter(button => button.textContent === label).length, 0);
  }
  for (const cls of ['yes', 'no', 'stop']) assert.equal(card.querySelectorAll('.actions button.k.' + cls).length, 0);
});

test('モバイル: apiUrl が javascript: の場合はタイトルがリンク化されない', t => {
  const ui = screen(t);
  ui.render({ terminals: { 1: { termId: '1', displayTitle: 'JS スキームタイトル', apiUrl: 'javascript:alert(1)' } } });
  const title = ui.cards['1'].title;
  assert.equal(ui.cards['1'].name.textContent, 'JS スキームタイトル');
  assert.equal(title.classList.contains('is-link'), false);
  assert.equal(title.hasAttribute('href'), false);
  assert.equal(title.getAttribute('href'), null);
});

test('モバイル: マージ済み PR リンクは紫表示とチェックアイコンに切り替わり、通常状態へ戻る', t => {
  const ui = screen(t);
  // 同じカードを再描画し、マージ済みから通常、URL 消失への状態遷移を確かめる。
  for (const [merged, url, label, icon] of [
    [true, 'https://example.com/pr/137', 'マージ済みのプルリクエストを開く', '✓'],
    [false, 'https://example.com/pr/137', 'プルリクエストを開く', '↗'],
    [true, '', 'プルリクエストを開く', '↗'],
  ]) {
    const title = 'PR #137 モバイル ' + (url ? (merged ? 'merged' : 'normal') : 'hidden');
    ui.render({ terminals: { 1: { termId: '1', displayTitle: title, apiPrUrl: url, apiPrMerged: merged } } });
    const card = ui.cards['1'];
    assert.equal(card.name.textContent, title);
    assert.equal(card.prLink.classList.contains('merged'), !!url && merged);
    assert.equal(card.prLink.classList.contains('show'), !!url);
    assert.equal(card.prLink.getAttribute('aria-label'), label);
    assert.equal(card.prIcon.textContent, icon);
  }
});
