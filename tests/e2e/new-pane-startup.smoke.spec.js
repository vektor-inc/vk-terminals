const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
// 起動〜初期描画待ちは共通ヘルパーへ集約している（issue #263 / #269）。
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

// 指定した config で Electron アプリを起動する（--no-claude で claude 自動起動を抑止）。
// HOME の一時化と、その下の .vk-terminals/config.json への書き出しはヘルパーが行う。
// 親環境（vk-orchestrator 等）の VK_TERMINALS_SETTINGS もヘルパーが既定で中和するため、
// settings:describe は組み込みディスクリプタ（VK Terminals 自身の設定）を返す。
// 最小構成（apiHost / initialCommand / agentroom / additionalPanes）はヘルパーの既定値と
// 同じ内容なので、ここでは個別テストで必要なキーだけ渡す。
async function launchNewPaneApp(port, config = {}) {
  return await launchAppAndWait({ port, prefix: 'vk-terminals-e2e-newpane-', config: { openInitialPane: true, ...config } });
}

test.describe('新規ペイン起動設定（issue #143 / PR #144）', () => {
  // ── (3) ＋ボタンが config を反映する（自動起動オフ → noClaude:true） ───────────
  test('ヘッダの＋ボタンは newPaneStartupDir と noClaude:true(自動起動オフ) を渡す', async () => {
    const port = await getFreePort();
    const startupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-startup-'));
    const { app, win, tmpRoot } = await launchNewPaneApp(port, {
      newPaneStartupDir: startupDir,
      newPaneAutoLaunchClaude: false,
    });
    try {
      // 起動時に生成される既定ペインのヘッダ＋ボタンを待つ。
      await win.waitForSelector('.pane-header .btn-split', { state: 'visible' });

      // window.VKIpc.invoke を包んで terminal:create の引数を記録（元処理には委譲）。
      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        window.__termCreateCalls = [];
        const orig = vkIpc.invoke.bind(vkIpc);
        vkIpc.invoke = (channel, ...args) => {
          if (channel === 'terminal:create') {
            window.__termCreateCalls.push({ cwd: args[0], options: args[1] });
          }
          return orig(channel, ...args);
        };
      });

      // ＋ボタン → addPane(newPaneStartupDir, { noClaude: !newPaneAutoLaunchClaude })
      await win.locator('.pane-header .btn-split').first().click();

      await expect
        .poll(async () => await win.evaluate(() => window.__termCreateCalls.length))
        .toBeGreaterThan(0);

      const call = await win.evaluate(
        () => window.__termCreateCalls[window.__termCreateCalls.length - 1]
      );
      // 設定した初期ディレクトリが渡る。
      expect(call.cwd).toBe(startupDir);
      // 自動起動オフ → noClaude:true（素のターミナル）。
      expect(call.options && call.options.noClaude).toBe(true);
    } finally {
      await closeApp({ app, tmpRoot });
      fs.rmSync(startupDir, { recursive: true, force: true });
    }
  });

  // ── (4) ＋ボタンが config を反映する（自動起動オン → noClaude:false） ──────────
  // claude 実バイナリの起動を避けるため、terminal:create はスタブ応答にして記録のみ行う
  // （他チャンネルは元処理へ委譲）。noClaude の値がトグルに正しく連動することを確認する。
  test('ヘッダの＋ボタンは noClaude:false(自動起動オン) を渡す', async () => {
    const port = await getFreePort();
    const startupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-startup-on-'));
    const { app, win, tmpRoot } = await launchNewPaneApp(port, {
      newPaneStartupDir: startupDir,
      newPaneAutoLaunchClaude: true,
    });
    try {
      await win.waitForSelector('.pane-header .btn-split', { state: 'visible' });

      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        window.__termCreateCalls = [];
        let n = 1000;
        const orig = vkIpc.invoke.bind(vkIpc);
        vkIpc.invoke = (channel, ...args) => {
          if (channel === 'terminal:create') {
            window.__termCreateCalls.push({ cwd: args[0], options: args[1] });
            // claude を起こさないようスタブ応答（PTY を実生成しない）。
            return Promise.resolve({ id: 'spy-' + (n++), cwd: args[0] || '' });
          }
          return orig(channel, ...args);
        };
      });

      await win.locator('.pane-header .btn-split').first().click();

      await expect
        .poll(async () => await win.evaluate(() => window.__termCreateCalls.length))
        .toBeGreaterThan(0);

      const call = await win.evaluate(
        () => window.__termCreateCalls[window.__termCreateCalls.length - 1]
      );
      expect(call.cwd).toBe(startupDir);
      // 自動起動オン → noClaude:false（claude 起動）。
      expect(call.options && call.options.noClaude).toBe(false);
    } finally {
      await closeApp({ app, tmpRoot });
      fs.rmSync(startupDir, { recursive: true, force: true });
    }
  });
});
