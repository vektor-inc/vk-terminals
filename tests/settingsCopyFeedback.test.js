const { test } = require('node:test');
const assert = require('node:assert/strict');
const settingsRenderer = require('./helpers/settings-renderer');
const builtin = require('../settings-schema.json');

test('連打してもフィードバックは重複せず、最後の押下から 2 秒表示される', async t => {
  const ui = settingsRenderer(t, settingsRenderer.withDefaults(builtin));
  await ui.open();
  const button = ui.document.querySelector('.settings-content-codeblock .settings-content-copy');
  const status = button.parentElement.querySelector('.settings-content-copy-status');
  button.click();
  await ui.flush();
  await ui.tick(1200);
  assert.equal(status.textContent, 'コピーしました');
  assert.deepEqual(ui.copied, ['tailscale ip -4']);
  button.click();
  await ui.flush();
  await ui.tick(1200);
  assert.equal(status.textContent, 'コピーしました');
  assert.equal(button.parentElement.querySelectorAll('.settings-content-copy-status').length, 1);
  await ui.tick(799);
  assert.equal(status.textContent, 'コピーしました');
  await ui.tick(1);
  assert.equal(status.textContent, '');
});
