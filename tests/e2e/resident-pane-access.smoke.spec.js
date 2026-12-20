const { test } = require('@playwright/test');
const { runPaneAccessScenario } = require('./helpers/resident-pane-access-scenario');

for (const engine of ['claude', 'codex']) {
  // @title 常駐エージェントの、ほかのペインの確認と指示の送信
  // @check 偽 CLI の常駐が、起動引数の設定で MCP サーバーを起動し、ペイン一覧・読み取り・作業ペインへの送信を呼べることを、実アプリで確認する。
  test(`${engine}: 常駐エージェントがペイン一覧・読み取り・送信の入口を使える`, async () => {
    test.setTimeout(180000);
    await runPaneAccessScenario(engine);
  });
}
