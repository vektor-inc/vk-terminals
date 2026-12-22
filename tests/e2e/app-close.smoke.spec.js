const fs = require('node:fs');
const { test, expect } = require('@playwright/test');
const { launchApp, closeApp, getFreePort } = require('./helpers/electron-app');

test('終了処理を止めると失敗し、プロセスと一時 HOME を残さない', async () => {
  const running = await launchApp({ port: await getFreePort(), prefix: 'vkt-close-e2e-' });
  const child = running.app.process();
  // 実アプリの終了を妨げ、第一段階と強制回収を検証する。
  await running.app.evaluate(({ app }) => { app.on('before-quit', event => event.preventDefault()); });
  await expect(closeApp(running)).rejects.toThrow(/application shutdown/);
  expect(fs.existsSync(running.tmpRoot)).toBe(false);
  expect(() => process.kill(child.pid, 0)).toThrow();
});

// 起動・本体・finally の終了処理が、同じ 120 秒の制限内で完了することを確認する。
test('テスト本体の finally で通常終了できる', async () => {
  const running = await launchApp({ port: await getFreePort(), prefix: 'vkt-close-normal-e2e-' });
  try {
    expect(running.app.process().pid).toBeGreaterThan(0);
  } finally {
    await closeApp(running);
  }
  expect(fs.existsSync(running.tmpRoot)).toBe(false);
});
