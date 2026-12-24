const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const screen = require('./helpers/mobile-renderer');

test('モバイル: codexUsage が empty / null のとき Codex 使用量カードは非表示になる', t => {
  const ui = screen(t);
  // 表示済みからの遷移も確認し、初期状態が非表示なだけの合格を防ぐ。
  for (const usage of [{ source: 'codex', session: null, weekly: null, tokens: null, empty: true }, null]) {
    ui.codexUsageCard.classList.add('show');
    ui.renderCodexUsage(usage);
    assert.equal(ui.codexUsageCard.classList.contains('show'), false);
  }
  const css = fs.readFileSync(require.resolve('../renderer/mobile.css'), 'utf8');
  // 実 HTML のカードに適用される既定の非表示ルールも保つ。
  assert.match(css, /#codex-usage-card\s*\{[^}]*display:\s*none/);
});
