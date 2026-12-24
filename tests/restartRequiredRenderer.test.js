const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

// 起動処理を呼ばず、本番の更新関数と通知 DOM を接続する。
const source = fs.readFileSync(require.resolve('../renderer/app'), 'utf8');
const update = source.match(/^async function updateRestartRequired\([\s\S]*?^}/m)[0];
test('再起動状態の不正な応答と IPC 例外を空状態として扱う', async (t) => {
  const { window } = new JSDOM(`<div id="sidebar-restart-required" hidden></div>
    <section class="settings-tab-panel"><div class="settings-restart-notice" data-tab-id="mobile" hidden></div></section>`);
  t.after(() => window.close());
  let response;
  const context = vm.createContext({
    document: window.document, console: { warn() {} },
    VKIpc: { invoke: async (channel) => {
      assert.equal(channel, 'app:restart-required');
      if (response === 'throw') throw new Error('restart state unavailable');
      return response;
    } },
    restartRequiredState: { restartRequired: false, tabs: [] }, restartRequiredKnown: false,
    restartRequiredUnknownCount: 0, partialConfigReflection: false, hasConfigReflected: false,
    updatePartialConfigReflectionNotices() {}, canRestoreModalFocus: () => true,
  });
  vm.runInContext(update, context);
  for (response of [null, 42, 'invalid', [], {}, { restartRequired: 'true', tabs: [] },
    { restartRequired: true, tabs: null }, { restartRequired: true, tabs: [42] }, 'throw']) {
    await context.updateRestartRequired();
    assert.equal(context.restartRequiredKnown, false, JSON.stringify(response));
    assert.equal(window.document.getElementById('sidebar-restart-required').hidden, true);
    assert.equal(window.document.querySelector('.settings-restart-notice').hidden, true);
  }
  // 常に非表示にする壊れ方でも通過しないよう、正常応答で表示へ戻ることも確認する。
  response = { restartRequired: true, tabs: ['mobile'] };
  await context.updateRestartRequired();
  assert.equal(window.document.getElementById('sidebar-restart-required').hidden, false);
  assert.equal(window.document.querySelector('.settings-restart-notice').hidden, false);
});
