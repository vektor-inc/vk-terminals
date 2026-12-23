'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { linesFieldDisplayText } = require('../renderer/settingsLinesField');

test('linesFieldDisplayText: 配列は改行連結して表示する（従来どおり）', () => {
  assert.equal(linesFieldDisplayText(['/path/a', '/path/b']), '/path/a\n/path/b');
});

test('linesFieldDisplayText: 空配列は空文字になる（従来どおり）', () => {
  assert.equal(linesFieldDisplayText([]), '');
});

test('linesFieldDisplayText: 文字列はその内容をそのまま表示する（issue #339）', () => {
  // 設定ファイルに workspace.search_paths を文字列で書いた場合の再現。
  assert.equal(linesFieldDisplayText('/Users/me/projects'), '/Users/me/projects');
  assert.equal(linesFieldDisplayText('/a\n/b'), '/a\n/b');
});

test('linesFieldDisplayText: 文字列でも配列でもない値は空欄にする', () => {
  // パスやオーナー名として意味を持たない値をそのまま表示すると壊れた値を見せることになるため、
  // 数値・真偽値・オブジェクト・null・undefined はすべて空文字にする。
  assert.equal(linesFieldDisplayText(123), '');
  assert.equal(linesFieldDisplayText(true), '');
  assert.equal(linesFieldDisplayText({ a: 1 }), '');
  assert.equal(linesFieldDisplayText(null), '');
  assert.equal(linesFieldDisplayText(undefined), '');
});

{
  const nodeTest = require('node:test');
  const settingsRenderer = require('./helpers/settings-renderer');
  const path = require('node:path');
  const { installDescriptorRecordingSaves, restoreInvoke } = require('./e2e/helpers/settings-descriptor');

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

      const STRING_PATHS_ID = '#set-field-0';
      const XSS_PATHS_ID = '#set-field-2';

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

      test('文字列で保存された値は空欄にならず、そのまま textarea に表示される', async () => {
        // 修正前は Array.isArray(value) だけを見ていたため、文字列は空文字になっていた。
        await expect(win.locator(STRING_PATHS_ID)).toHaveValue('/a\n/b');
      });

      test('値に </textarea> を含んでいてもエスケープされ、textarea を閉じずそのまま表示される', async () => {
        // escText でエスケープされていれば textarea.value は元の文字列どおりに読める
        // （ブラウザが HTML エンティティを復元する）。エスケープが外れて途中で
        // textarea を閉じてしまうと、後続の文字列が DOM 構造として解釈され、
        // 値が途中で切れる（toHaveValue が落ちる）か <script> 要素が生成される。
        await expect(win.locator(XSS_PATHS_ID)).toHaveValue('</textarea><script>1</script>');

        // 「スクリプトが実行されないこと」は assert しない。このアプリでは以下の 2 点により、
        // エスケープを外して <script>/onerror などを混ぜても実行経路そのものが存在せず、
        // 実行有無の assert は原理的に必ず green になり検証にならないため（安藤レビュー指摘）。
        //   1. 設定モーダルは renderer/app.js の overlay.innerHTML = … で組まれる。HTML 仕様上、
        //      innerHTML 経由で挿入された <script> は要素としては生成されるが実行されない。
        //   2. 仮に実行経路があっても CSP script-src 'self'（'unsafe-inline' なし。tests/csp.test.js
        //      が固定）がインラインスクリプトの実行を塞ぐ。
        // そのため、エスケープが外れたときに実際に変化する「DOM 構造」の方を見る。
        // escText が効いていれば <script> はテキストとしてエスケープされ要素化しないので 0 件、
        // 外れれば innerHTML パース時にノードとして生成されるため件数が増えて red になる。
        const injectedScripts = await win.evaluate(
          () => document.querySelectorAll('.settings-form script').length
        );
        expect(injectedScripts).toBe(0);
      });
    });
  });
}
