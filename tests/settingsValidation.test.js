'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isPatternValid } = require('../renderer/settingsValidation');

// <owner>/<repo> 形式を要求する代表的な pattern。
const REPO_PATTERN = '^[^/\\s]+/[^/\\s]+$';

test('isPatternValid: pattern 未指定は常に valid（後方互換）', () => {
  assert.equal(isPatternValid(undefined, 'anything'), true);
  assert.equal(isPatternValid(null, 'anything'), true);
  assert.equal(isPatternValid('', 'anything'), true);
});

test('isPatternValid: trim 後が空なら valid（空欄許容）', () => {
  assert.equal(isPatternValid(REPO_PATTERN, ''), true);
  assert.equal(isPatternValid(REPO_PATTERN, '   '), true);
  assert.equal(isPatternValid(REPO_PATTERN, undefined), true);
});

test('isPatternValid: pattern に一致する値は valid', () => {
  assert.equal(isPatternValid(REPO_PATTERN, 'vektor-inc/vk-terminals'), true);
});

test('isPatternValid: pattern に一致しない値は invalid', () => {
  assert.equal(isPatternValid(REPO_PATTERN, 'vk-terminals'), false);
  assert.equal(isPatternValid(REPO_PATTERN, 'a/b/c'), false);
});

test('isPatternValid: 検証は trim 後の値で行う（前後空白は無視）', () => {
  // 生値には前後空白があるが、trim 後 'vektor-inc/vk-terminals' は一致する。
  assert.equal(isPatternValid(REPO_PATTERN, '  vektor-inc/vk-terminals  '), true);
});

test('isPatternValid: 壊れた pattern は fail-open で valid 扱い', () => {
  // 不正な正規表現（未閉じの括弧）でも保存不能にしない。
  assert.equal(isPatternValid('([', 'anything'), true);
});

{
  const nodeTest = require('node:test');
  const settingsRenderer = require('./helpers/settings-renderer');

  // 元の題名・検証・定義を使い、実寸を必要としない DOM 条件を確かめる。
  const test = Object.assign((...args) => nodeTest.test(...args), {
    describe: nodeTest.describe, beforeEach: nodeTest.beforeEach, afterEach: nodeTest.afterEach,
  });
  let win;
  let expect;

  test.describe('設定描画の単体検証', () => {
    test.beforeEach(t => {
      const ui = settingsRenderer(t);
      win = ui.win;
      expect = ui.expect;
    });

    test.describe('設定ダイアログの pattern 形式チェック（issue #140）', () => {
      // renderer の window.VKIpc.invoke を差し替え、pattern 付き descriptor を返させる。
      async function installMockDescriptor(win) {
        await win.evaluate(() => {
          const vkIpc = window.VKIpc;
          // <owner>/<repo> 形式（親 vk-orchestrator が付与する pattern の代表例）。
          const REPO_PATTERN = '^[^/\\s]+/[^/\\s]+$';
          const desc = {
            available: true,
            title: 'テスト設定',
            note: '',
            targetPath: '/tmp/mock-settings.json',
            appVersion: '0.0.0-test',
            groups: [{
              label: 'テストグループ',
              fields: [
                {
                  key: 'repo',
                  label: 'レビュー用アセットリポジトリ',
                  type: 'text',
                  help: 'owner/repo 形式で入力してください',
                  placeholder: 'vektor-inc/task-queue',
                  pattern: REPO_PATTERN,
                  invalidMessage: 'owner/repo の形式で入力してください（例: vektor-inc/task-queue）',
                },
                {
                  // pattern を持たない従来フィールド（後方互換の確認用）。
                  key: 'legacy',
                  label: '従来フィールド',
                  type: 'text',
                  help: '検証なし',
                },
              ],
            }],
            values: { repo: '', legacy: '' },
          };
          window.__savedPayloads = [];
          vkIpc.invoke = (channel, payload) => {
            if (channel === 'settings:describe') return Promise.resolve(desc);
            if (channel === 'settings:save') {
              window.__savedPayloads.push(payload);
              return Promise.resolve({ ok: true, writtenKeys: Object.keys(payload) });
            }
            return Promise.resolve(null);
          };
        });
      }

      // フィールド id は描画順採番（repo=0, legacy=1）。
      const REPO_ID = '#set-field-0';
      const REPO_ERR = '#set-field-0-error';
      const LEGACY_ID = '#set-field-1';

      // 各テストの前にモックを入れ直し、設定モーダルを開き直す（DOM を毎回まっさらに）。
      test.beforeEach(async () => {
        await installMockDescriptor(win);
        await win.evaluate(() => window.openSettingsModal());
        await win.waitForSelector('.settings-modal', { state: 'visible' });
        await win.waitForSelector(REPO_ID, { state: 'visible' });
      });

      // 各テストの後に Escape でモーダルを閉じる（次テストで再オープンできるように）。
      test.afterEach(async () => {
        if (await win.locator('.settings-modal').count()) await win.locator('.settings-close').click();
        await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
      });

      test('4: 空欄は警告されず保存できる（空欄許容）', async () => {
        // repo を空欄のまま blur しても警告されない。
        await win.locator(REPO_ID).fill('');
        await win.locator(REPO_ID).blur();
        await expect(win.locator(REPO_ID)).not.toHaveAttribute('aria-invalid', 'true');
        await expect(win.locator(REPO_ERR)).toBeHidden();

        // 保存が通り、変更していない空欄は送信しない。
        await win.locator('.settings-save').click();
        await expect(win.locator('.settings-msg')).toHaveText('保存しました。反映状況は設定の案内をご確認ください。');
        const payload = await win.evaluate(() => window.__savedPayloads[window.__savedPayloads.length - 1]);
        expect(payload).toEqual({});
      });

      test('5: pattern を持たない従来フィールドは無検証（後方互換）', async () => {
        // 従来フィールドに、repo pattern には合わない任意の値を入れて blur。
        await win.locator(LEGACY_ID).fill('foobar-not-a-repo');
        await win.locator(LEGACY_ID).blur();
        // 検証対象外なので aria-invalid は付かない。
        await expect(win.locator(LEGACY_ID)).not.toHaveAttribute('aria-invalid', 'true');
        await expect(win.locator('#set-field-1-error')).toBeHidden();

        // repo は空欄のまま（valid）なので保存が通り、legacy 値もそのまま保存される。
        await win.locator('.settings-save').click();
        await expect(win.locator('.settings-msg')).toHaveText('保存しました。反映状況は設定の案内をご確認ください。');
        const payload = await win.evaluate(() => window.__savedPayloads[window.__savedPayloads.length - 1]);
        expect(payload.legacy).toBe('foobar-not-a-repo');
      });

      test('7: フッターの総括エラーは不正が残る間は消えず、直しきると消える', async () => {
        // 不正なまま保存して総括エラーを出す。
        await win.locator(REPO_ID).fill('foobar');
        await win.locator('.settings-save').click();
        await expect(win.locator('.settings-msg')).toHaveText('入力内容に問題があります');

        // まだ不正なうちは消さない。打鍵のたびに消すと、直している最中に何を指摘されたのか
        // 見失う（"owner/repo の形式" の 2 つ目が空なので、これもまだ不正）。
        await win.locator(REPO_ID).fill('foobar/');
        await expect(win.locator('.settings-msg')).toHaveText('入力内容に問題があります');
        await expect(win.locator('.settings-msg')).toHaveClass(/err/);

        // 直しきったら消す。問題が 1 つも無いのに赤字が残ると、存在しない不正欄を探させる。
        await win.locator(REPO_ID).fill('vektor-inc/vk-terminals');
        await expect(win.locator('.settings-msg')).toHaveText('');
        await expect(win.locator('.settings-msg')).not.toHaveClass(/err/);
        // 欄側の表示（赤枠・エラー文）も揃って消えている。
        await expect(win.locator(REPO_ID)).not.toHaveAttribute('aria-invalid', 'true');
        await expect(win.locator(REPO_ERR)).toBeHidden();
      });
    });

    test.describe('設定ダイアログの visibleWhen 表示切替（issue #213）', () => {
      // renderer の window.VKIpc.invoke（renderer 側の中継レイヤ／issue #268）を差し替え、
      // visibleWhen 付き descriptor を返させる。制御フィールド confirmClose（select）を
      // never にすると、依存フィールド initialCommand（text, visibleWhen hide:true）が
      // 隠れる、という PR の代表例を再現する。あわせて pattern 付きの依存フィールド
      // depPattern も置き、非表示時に検証がスキップされる（保存を妨げない）ことも確認する。
      const { installVisibilityDescriptor: installMockDescriptor } = require('./helpers/settings-field-fixtures');

      // フィールド id は描画順採番（confirmClose=0, initialCommand=1, depPattern=2,
      // engine=3, model=4, preset=5）。
      const CONFIRM_ID = '#set-field-0';
      const DEP_PATTERN_ID = '#set-field-2';

      // 各テストの前にモックを入れ直し、設定モーダルを開き直す（DOM を毎回まっさらに）。
      test.beforeEach(async () => {
        await installMockDescriptor(win);
        await win.evaluate(() => window.openSettingsModal());
        await win.waitForSelector('.settings-modal', { state: 'visible' });
        await win.waitForSelector(CONFIRM_ID, { state: 'visible' });
      });

      // 各テストの後にキャンセルボタンで確実に閉じる（次テストで再オープンできるように）。
      // ※ Escape は <select> にフォーカスがあると select 側に飲み込まれて閉じないことが
      //    あるため、ボタンクリックで閉じる。
      test.afterEach(async () => {
        await win.locator('.settings-cancel').click().catch(() => {});
        await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
      });

      test('5: 表示中の pattern 不正値は従来どおり保存を止める（回帰確認）', async () => {
        // busy のまま（depPattern 表示中）で不正値を入れて保存 → 止まる。
        await win.locator(DEP_PATTERN_ID).fill('invalid value with spaces');
        await win.locator('.settings-save').click();

        // 保存されない。
        const saved = await win.evaluate(() => window.__savedPayloads.length);
        expect(saved).toBe(0);
        await expect(win.locator('.settings-msg')).toHaveText('入力内容に問題があります');
        await expect(win.locator(DEP_PATTERN_ID)).toHaveAttribute('aria-invalid', 'true');
      });

    });
  });
}
