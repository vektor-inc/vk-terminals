const nodeTest = require('node:test');
const settingsRenderer = require('./helpers/settings-renderer');
const path = require('node:path');
const { installDescriptorRecordingSaves, lastSavedPayload, restoreInvoke } = require('./e2e/helpers/settings-descriptor');

// 元の題名・検証・定義を使い、実寸を必要としない DOM 条件を確かめる。
const test = Object.assign((...args) => nodeTest.test(...args), {
  describe: nodeTest.describe, beforeEach: nodeTest.beforeEach, afterEach: nodeTest.afterEach,
});
let win;
let expect;
const tmpRoot = '/tmp/settings-render-unit';

test.describe('設定描画の単体検証', () => {
  test.beforeEach(t => {
    const ui = settingsRenderer(t);
    win = ui.win;
    expect = ui.expect;
  });

  test.describe('設定パネルの lines フィールドに文字列値を注入した表示・保存（issue #339）', () => {
    // 3 つの lines フィールドを 1 つのディスクリプタに同居させ、1 つの spec で回帰を
    // まとめて捕まえる。
    //   - stringPaths: 文字列で保存された値（今回の修正対象）
    //   - arrayPaths:  配列で保存された値（従来どおりの表示・保存を確認する回帰用）
    //   - xssPaths:    文字列に </textarea> を含む値（escText によるエスケープの回帰確認）
    const { descriptorWithLinesFields } = require('./helpers/settings-field-fixtures');


    async function openSettings(win) {
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
    }

    test.beforeEach(async () => {
      const targetPath = path.join(tmpRoot, 'settings.json');
      await installDescriptorRecordingSaves(win, descriptorWithLinesFields(targetPath));
      await openSettings(win);
    });

    test.afterEach(async () => {
      const closeButton = win.locator('.settings-close');
      if ((await closeButton.count()) > 0 && await closeButton.isVisible()) {
        await closeButton.click().catch(() => {});
      }
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
      await restoreInvoke(win).catch(() => {});
    });

    test('未編集で保存しても旧形式の文字列を送信しない', async () => {
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveClass(/ok/);

      const payload = await lastSavedPayload(win);
      expect(payload).toEqual({});
    });

  });
});
