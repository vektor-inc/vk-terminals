'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  comboOptions,
  comboDisplayValue,
  comboStoredValue,
} = require('../renderer/settingsComboField');

const field = {
  type: 'combo',
  options: [
    { value: '', label: '未設定' },
    { value: 'auto', label: '自動' },
    { value: 'manual', label: 'auto' },
    { value: 'same', label: 'same' },
  ],
};

test('comboDisplayValue: 一意な保存値に対応する表示名を返す', () => {
  assert.equal(comboDisplayValue(field, 'auto'), '自動');
  assert.equal(comboDisplayValue(field, ''), '未設定');
  assert.equal(comboDisplayValue(field, 'same'), 'same');
});

test('comboDisplayValue: 候補に無い値はそのまま表示する', () => {
  assert.equal(comboDisplayValue(field, 'custom-model'), 'custom-model');
});

test('comboStoredValue: 表示名を保存値へ変換する', () => {
  assert.equal(comboStoredValue(field, '自動'), 'auto');
  assert.equal(comboStoredValue(field, '未設定'), '');
  assert.equal(comboStoredValue(field, 'same'), 'same');
});

test('comboStoredValue: 候補に無い手入力値はそのまま返す', () => {
  assert.equal(comboStoredValue(field, 'custom-model'), 'custom-model');
});

test('combo の全候補は表示と保存の往復で元の保存値へ戻る', () => {
  const ambiguousField = {
    type: 'combo',
    options: [
      { value: 'manual', label: 'auto' },
      { value: 'auto', label: '自動' },
      { value: 'a', label: 'X' },
      { value: 'b', label: 'X' },
      { value: 'x', label: '' },
      { value: 'whitespace', label: '   ' },
      { value: 'same', label: 'same' },
    ],
  };

  for (const option of ambiguousField.options) {
    assert.equal(
      comboStoredValue(ambiguousField, comboDisplayValue(ambiguousField, option.value)),
      String(option.value)
    );
  }
});

test('combo の空白だけ異なる保存値も表示と保存の往復で元へ戻る', () => {
  const fields = [
    {
      type: 'combo',
      options: [
        { value: 'auto', label: '自動' },
        { value: ' auto ', label: '手動' },
      ],
    },
    {
      type: 'combo',
      options: [
        { value: 'a' },
        { value: ' a' },
      ],
    },
  ];

  for (const whitespaceField of fields) {
    for (const option of whitespaceField.options) {
      assert.equal(
        comboStoredValue(
          whitespaceField,
          comboDisplayValue(whitespaceField, option.value)
        ),
        option.value
      );
    }
  }
});

test('combo は trim 後に保存値が一候補だけ一致するとき従来どおり変換する', () => {
  const whitespaceField = {
    type: 'combo',
    options: [{ value: 'auto', label: '自動' }],
  };

  assert.equal(comboDisplayValue(whitespaceField, 'auto '), '自動');
  assert.equal(comboStoredValue(whitespaceField, ' 自動 '), 'auto');
});

test('comboStoredValue: 空入力は空の表示名候補より先に空文字として返す', () => {
  assert.equal(comboStoredValue({ type: 'combo', options: [{ value: 'x', label: '' }] }, ''), '');
});

test('comboStoredValue: 照合時だけ前後空白を除き、候補外の手入力値は保持する', () => {
  assert.equal(comboStoredValue(field, '  自動 '), 'auto');
  assert.equal(comboStoredValue(field, ' auto '), 'auto');
  assert.equal(comboStoredValue(field, '  custom-model  '), '  custom-model  ');
});

test('comboOptions: オブジェクト以外の候補を除外する', () => {
  const options = [{ value: 'auto', label: '自動' }, null, 'invalid', 1, []];
  assert.deepEqual(comboOptions({ type: 'combo', options }), [options[0]]);
  assert.equal(comboDisplayValue({ type: 'combo', options }, 'auto'), '自動');
});

test('combo 以外のフィールドは値を変換しない', () => {
  const textField = { type: 'text', options: field.options };
  assert.equal(comboDisplayValue(textField, 'auto'), 'auto');
  assert.equal(comboStoredValue(textField, '自動'), '自動');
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
      const ENGINE_ID = '#set-field-3';
      const MODEL_ID = '#set-field-4';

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

      test('9: combo は空欄へ戻して空文字を保存できる', async () => {
        const model = win.locator(MODEL_ID);
        await win.locator(ENGINE_ID).selectOption('claude');
        await model.fill('');
        await win.locator('.settings-save').click();
        expect(await win.evaluate(() => window.__savedPayloads[0].model)).toBe('');
      });

      test('10: combo の pattern 検証には表示名でなく保存値を使う', async () => {
        const model = win.locator(MODEL_ID);
        await win.locator(ENGINE_ID).selectOption('claude');

        // 日本語の表示名「自動」は pattern 不一致だが、保存値 auto は一致するため保存できる。
        await model.fill('自動');
        await win.locator('.settings-save').click();
        expect(await win.evaluate(() => window.__savedPayloads.length)).toBe(1);
        await expect(model).not.toHaveAttribute('aria-invalid', 'true');

        // 候補外の日本語は手入力値そのものを検証し、従来どおり保存を止める。
        await model.fill('候補外');
        await win.locator('.settings-save').click();
        expect(await win.evaluate(() => window.__savedPayloads.length)).toBe(1);
        await expect(model).toHaveAttribute('aria-invalid', 'true');
      });

    });
  });
}
