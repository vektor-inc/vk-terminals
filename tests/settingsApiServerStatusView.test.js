const { test } = require('node:test');
const assert = require('node:assert/strict');
const settingsRenderer = require('./helpers/settings-renderer');
const builtin = require('../settings-schema.json');

test('確認中の live region は器を保ったまま更新し、5 秒で確認打ち切りを案内する', async t => {
  const descriptor = { ...settingsRenderer.withDefaults(builtin), apiServerStatus: { phase: 'pending' } };
  const ui = settingsRenderer(t, descriptor);
  const invoke = ui.ctx.VKIpc.invoke;
  let polls = 0;
  ui.ctx.VKIpc.invoke = async (...args) => {
    if (args[0] === 'settings:api-server-status') polls++;
    return invoke(...args);
  };
  await ui.open();
  const body = ui.document.querySelector('.settings-content-status-body');
  assert.equal(body.getAttribute('role'), 'status');
  assert.equal(body.getAttribute('aria-busy'), 'true');
  assert.equal(body.querySelector('.settings-content-status-label').textContent, '確認中');
  assert.match(body.textContent, /API サーバーの起動を確認しています/);
  body.dataset.unitLiveRegion = 'same';
  await ui.tick(4999);
  assert.equal(polls, 19);
  assert.equal(body.getAttribute('aria-busy'), 'true');
  await ui.tick(1);
  assert.equal(polls, 20);
  assert.equal(ui.document.querySelector('.settings-content-status-body'), body);
  assert.equal(body.dataset.unitLiveRegion, 'same');
  assert.notEqual(body.getAttribute('aria-busy'), 'true');
  assert.equal(body.querySelector('.settings-content-status-label').textContent, '注意');
  assert.match(body.textContent, /しばらくしてから設定パネルを開き直してください/);
  await ui.tick(1000);
  assert.equal(polls, 20);
});
