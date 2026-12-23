const { test } = require('@playwright/test');
const { runPaneAccessScenario } = require('./helpers/resident-pane-access-scenario');
for (const engine of ['claude', 'codex']) {
  // @title 常駐から作業ペインを開く
  // @check 偽 CLI が MCP から依頼し、モデルと本文が渡り、重複せず、入力先を奪わず、明示操作で対象を表示できる。
  test(`${engine}: 作業依頼と相談ルームの記録`, async () => {
    test.setTimeout(240000);
    await runPaneAccessScenario(engine, { openWork: true });
  });
}
