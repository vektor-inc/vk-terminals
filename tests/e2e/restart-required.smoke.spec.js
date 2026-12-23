const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

let shared;
async function resetRestartScreen() {
  const { app, win } = shared;
  // 途中失敗でも保留中の確認を解除し、IPC・ダイアログ・モーダル・開閉状態を戻す。
  await app.evaluate(() => {
    globalThis.__cancelRestartDialog?.();
    globalThis.__restoreRestartDialog?.();
    delete globalThis.__cancelRestartDialog;
    delete globalThis.__restoreRestartDialog;
  });
  await win.evaluate(() => {
    if (window.__restartOriginalInvoke) {
      VKIpc.invoke = window.__restartOriginalInvoke;
      delete window.__restartOriginalInvoke;
    }
  });
  for (let count = 0; count < 5 && await win.locator('.settings-modal').count(); count++) await win.keyboard.press('Escape');
  await expect(win.locator('.settings-modal')).toHaveCount(0);
  await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
}
function sharedRestart(required) {
  // 起動時の案内の有無ごとに共有し、状態ファイルは各ケースの前に復元する。
  test.beforeAll(async () => {
    shared = await launchAppAndWait({ port: await getFreePort(), prefix: 'vk-restart-shared-',
      seedHome: ({ configDir }) => fs.writeFileSync(path.join(configDir, 'restart-required.json'), JSON.stringify({ restartRequired: required, tabs: required ? ['mobile'] : [] })),
    });
  });
  test.beforeEach(async () => {
    fs.writeFileSync(path.join(shared.tmpHome, '.vk-terminals', 'restart-required.json'), JSON.stringify({ restartRequired: required, tabs: required ? ['mobile'] : [] }));
    await shared.win.evaluate(() => refreshRestartRequired());
    await expect(shared.win.locator('#sidebar-restart-required')).toBeVisible({ visible: required, timeout: 10000 });
  });
  test.afterEach(async () => { if (shared) await resetRestartScreen(); });
  test.afterAll(async () => { if (shared) await closeApp(shared); shared = null; });
}
function registerInitialFocus(restartRequired) {
  // @title サイドバーを開くと表示中の先頭メニューへフォーカスする
  // @step 再起動案内の有無それぞれで、キーボードからサイドバーを開く
  // @check 非表示の案内を飛ばし、表示中は「設定を確認」へ移る
  test(`サイドバーの初期フォーカス（再起動案内${restartRequired ? '表示' : '非表示'}）`, async () => {
    const launched = shared;
    try {
      const { win } = launched;
      const notice = win.locator('#sidebar-restart-required');
      if (restartRequired) await expect(notice).toBeVisible({ timeout: 10000 });
      else await expect(notice).toBeHidden();
      // 初期設定に依存せず閉じ、実際の開閉ボタンをキーボードで操作する。
      await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
      await expect(win.locator('#menu-btn')).toHaveAttribute('aria-expanded', 'false');
      await win.locator('#menu-btn').focus();
      await win.keyboard.press('Enter');
      await expect(win.locator('#menu-btn')).toHaveAttribute('aria-expanded', 'true');
      const expected = restartRequired ? '#sidebar-restart-required button' : '#sidebar-settings > .sidebar-section-header';
      await expect(win.locator(expected)).toBeFocused();
      if (!restartRequired) {
        await expect(notice.locator('button')).not.toBeFocused();
        await win.evaluate(async () => {
          window.__restartOriginalInvoke = VKIpc.invoke;
          VKIpc.invoke = (channel, ...args) => {
            if (channel === 'app:restart-required') throw new Error('restart state unavailable');
            return window.__restartOriginalInvoke(channel, ...args);
          };
          await refreshRestartRequired();
          await window.openSettingsModal();
        });
        await expect(win.locator('.settings-modal')).toBeVisible();
        await expect(notice).toBeHidden();
        expect(await win.locator('.settings-restart-notice:visible').count()).toBe(0);
        await win.locator('.settings-close').click();
        await expect(win.locator('.settings-modal')).toHaveCount(0);
      }
    } finally {
      await resetRestartScreen();
    }
  });
}


test.describe.serial('再起動案内ありの起動を共有', () => {
  sharedRestart(true);
  registerInitialFocus(true);
  // @title 再起動案内を開き、確認ダイアログをキャンセルできる
  // @step 状態ファイルを置いて起動し、サイドバーの「設定を確認」を押す
  // @check 対象タブの先頭に案内が出て、キャンセル後もアプリが動作する
  // Electron の native dialog は renderer の DOM 外なので showMessageBox を本体側で観測する。
  test('再起動が必要な設定への案内とキャンセル', async () => {
    const launched = shared;
    try {
      const { app, win } = launched;
      // 起動直後の状態取得と定期更新を待ち、初回描画のタイミングに依存させない。
      await expect(win.locator('#sidebar-restart-required')).toBeVisible({ timeout: 10000 });
      expect(await win.locator('#sidebar-menu').evaluate((nav) => (
        [...nav.children].slice(0, 3).map((el) => el.id || el.className)
      ))).toEqual(['sidebar-config-read-error', 'sidebar-restart-required', 'sidebar-menu-inner']);
      await win.locator('#sidebar-restart-required button').click();
      await expect(win.locator('#settings-panel-1')).toBeVisible();
      await expect(win.locator('#settings-panel-1 .settings-restart-notice')).toBeVisible();
      await expect(win.locator('.settings-modal')).toHaveAttribute('aria-describedby', 'settings-tab-1 settings-restart-mobile');
      expect(await win.locator('.settings-view-config').evaluate((el) => el.scrollTop)).toBe(0);
      await app.evaluate(({ dialog }) => {
        const original = dialog.showMessageBox;
        dialog.showMessageBox = async (...args) => {
          globalThis.__restartDialogOptions = args.at(-1);
          return { response: 0 };
        };
        globalThis.__restoreRestartDialog = () => { dialog.showMessageBox = original; };
      });
      await win.locator('#settings-panel-1 .settings-restart-button').click();
      await expect.poll(() => app.evaluate(() => globalThis.__restartDialogOptions?.title)).toBe('アプリを再起動しますか？');
      expect(await app.evaluate(() => globalThis.__restartDialogOptions.defaultId)).toBe(0);
      expect(await app.evaluate(() => globalThis.__restartDialogOptions.cancelId)).toBe(0);
      await expect(win.locator('#settings-panel-1')).toBeVisible();
      // 確認を保留している間の連打でも、ネイティブダイアログは一つに保つ。
      await app.evaluate(({ dialog }) => {
        globalThis.__restartDialogCount = 0;
        dialog.showMessageBox = () => {
          globalThis.__restartDialogCount += 1;
          return new Promise((resolve) => { globalThis.__cancelRestartDialog = () => resolve({ response: 0 }); });
        };
      });
      await win.locator('#settings-panel-1 .settings-restart-button').click();
      await expect.poll(() => app.evaluate(() => globalThis.__restartDialogCount)).toBe(1);
      await win.locator('#settings-panel-1 .settings-restart-button').click();
      expect(await app.evaluate(() => globalThis.__restartDialogCount)).toBe(1);
      await app.evaluate(() => globalThis.__cancelRestartDialog());
      await app.evaluate(() => globalThis.__restoreRestartDialog());
      await win.locator('#settings-panel-1 .settings-restart-button').focus();
      fs.writeFileSync(path.join(launched.tmpHome, '.vk-terminals', 'restart-required.json'), JSON.stringify({ restartRequired: false, tabs: [] }));
      await expect(win.locator('#sidebar-restart-required')).toBeHidden({ timeout: 10000 });
      await expect(win.locator('#settings-tab-1')).toBeFocused();
      await expect(win.locator('#settings-panel-1 .settings-restart-notice')).toBeHidden();
      // 開いた起点の案内が消えても、閉じた後は常設の設定ボタンへ戻す。
      await win.keyboard.press('Escape');
      await expect(win.locator('.settings-modal')).toHaveCount(0);
      await expect(win.locator('#sidebar-settings > .sidebar-section-header')).toBeFocused();
    } finally {
      await resetRestartScreen();
    }
  });

  for (const originDisappears of [true, false]) {
    // @title サイドバーを畳んだ後はタイトルバーへフォーカスを戻す
    // @step サイドバーから設定を開き、起点の表示状態を変えてサイドバーを畳む
    // @check 起点が消えた場合も残る場合も、閉じた後はタイトルバーの設定ボタンへ戻る
    test(`サイドバーを畳んだ設定パネルのフォーカス復帰（起点${originDisappears ? '非表示' : '残存'}）`, async () => {
      const launched = shared;
      try {
        const { win } = launched;
        await win.locator('#sidebar-restart-required button').click();
        await expect(win.locator('.settings-modal')).toBeVisible();
        if (originDisappears) {
          fs.writeFileSync(path.join(launched.tmpHome, '.vk-terminals', 'restart-required.json'), JSON.stringify({ restartRequired: false, tabs: [] }));
          await expect(win.locator('#sidebar-restart-required')).toBeHidden({ timeout: 10000 });
        }
        // モーダル表示中は背景が inert のため、実際の開閉関数を直接呼ぶ。
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect(win.locator('#root')).not.toHaveClass(/\bsidebar-open\b/);
        await win.keyboard.press('Escape');
        await expect(win.locator('.settings-modal')).toHaveCount(0);
        await expect(win.locator('#settings-btn')).toBeFocused();
      } finally {
        await resetRestartScreen();
      }
    });
  }

});
test.describe.serial('再起動案内なし', () => {
  sharedRestart(false);
  registerInitialFocus(false);
});
