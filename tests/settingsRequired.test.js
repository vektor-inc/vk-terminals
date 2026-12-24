'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isFieldRequired } = require('../renderer/settingsVisibility');

const whenGithub = { key: 'queue.backend', value: 'github' };

test('isFieldRequired: required:true は常に必須', () => {
  assert.equal(isFieldRequired({ key: 'a', required: true }, {}), true);
  assert.equal(isFieldRequired({ key: 'a', required: true }, { b: 'x' }), true);
});

test('isFieldRequired: required も requiredWhen も無い定義は必須ではない（互換性）', () => {
  assert.equal(isFieldRequired({ key: 'a' }, {}), false);
  assert.equal(isFieldRequired({ key: 'a', required: false }, {}), false);
});

test('isFieldRequired: requiredWhen は条件が成り立つときだけ必須', () => {
  const field = { key: 'token', requiredWhen: whenGithub };
  assert.equal(isFieldRequired(field, { 'queue.backend': 'github' }), true);
  assert.equal(isFieldRequired(field, { 'queue.backend': 'local' }), false);
  assert.equal(isFieldRequired(field, {}), false);
});

test('isFieldRequired: requiredWhen は配列(AND)と anyOf(OR)に対応', () => {
  const and = { key: 'a', requiredWhen: [whenGithub, { key: 'mode', value: 'x' }] };
  assert.equal(isFieldRequired(and, { 'queue.backend': 'github', mode: 'x' }), true);
  assert.equal(isFieldRequired(and, { 'queue.backend': 'github', mode: 'y' }), false);
  const or = { key: 'a', requiredWhen: { anyOf: [whenGithub, { key: 'mode', value: 'x' }] } };
  assert.equal(isFieldRequired(or, { 'queue.backend': 'local', mode: 'x' }), true);
  assert.equal(isFieldRequired(or, { 'queue.backend': 'local', mode: 'y' }), false);
});

test('isFieldRequired: 非表示の項目は必須扱いにしない', () => {
  const hidden = { key: 'a', required: true, visibleWhen: { key: 'mode', value: 'adv' } };
  assert.equal(isFieldRequired(hidden, { mode: 'basic' }), false);
  assert.equal(isFieldRequired(hidden, { mode: 'adv' }), true);
  const whenHidden = { key: 'a', requiredWhen: whenGithub, visibleWhen: { key: 'mode', value: 'adv' } };
  assert.equal(isFieldRequired(whenHidden, { 'queue.backend': 'github', mode: 'basic' }), false);
  assert.equal(isFieldRequired(whenHidden, { 'queue.backend': 'github', mode: 'adv' }), true);
});

test('isFieldRequired: boolean は必須扱いにしない', () => {
  assert.equal(isFieldRequired({ key: 'a', type: 'boolean', required: true }, {}), false);
});

test('isFieldRequired: 壊れた requiredWhen は必須扱いにしない', () => {
  assert.equal(isFieldRequired({ key: 'a', requiredWhen: { value: 'x' } }, {}), false);
  assert.equal(isFieldRequired({ key: 'a', requiredWhen: 'github' }, {}), false);
  assert.equal(isFieldRequired(null, {}), false);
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

    test.describe('設定パネルの必須フィールド表示（issue #501）', () => {
      test.afterEach(async () => {
        const closeButton = win.locator('.settings-close');
        if ((await closeButton.count()) > 0 && await closeButton.isVisible()) {
          await closeButton.click().catch(() => {});
        }
        await restoreInvoke(win).catch(() => {});
      });

      test('required が真偽値 true の空欄だけに必須バッジと注意文を表示し、入力中に切り替える', async () => {
        const descriptor = {
          available: true,
          title: '必須表示の検証',
          targetPath: path.join(tmpRoot, 'required-settings.json'),
          appVersion: '0.0.0-test',
          groups: [{
            label: '基本設定',
            fields: [
              { key: 'requiredField', label: '担当者フィルタ', type: 'text', required: true },
              { key: 'legacyField', label: '取り込みラベル名', type: 'text' },
              { key: 'invalidRequired', label: '不正型の required', type: 'text', required: 'true' },
              { key: 'booleanRequired', label: '真偽値の required', type: 'boolean', required: true },
              {
                key: 'mode',
                label: '入力モード',
                type: 'select',
                options: [{ value: 'locked', label: '無効' }, { value: 'open', label: '有効' }],
              },
              {
                key: 'disabledRequired',
                label: '無効化される必須欄',
                type: 'text',
                required: true,
                disabledWhen: { key: 'mode', value: 'locked' },
              },
              {
                key: 'requiredSelect',
                label: '必須の選択欄',
                type: 'select',
                required: true,
                options: [{ value: '', label: '選択してください' }, { value: 'one', label: '項目1' }],
              },
              { key: 'requiredLines', label: '必須の複数行欄', type: 'lines', required: true },
            ],
          }],
          values: {
            requiredField: '',
            legacyField: '',
            invalidRequired: '',
            booleanRequired: false,
            mode: 'locked',
            disabledRequired: '',
            requiredSelect: '',
            requiredLines: [],
          },
        };
        await installDescriptorRecordingSaves(win, descriptor);
        await win.evaluate(() => window.openSettingsModal());
        await win.waitForSelector('.settings-modal', { state: 'visible' });

        const input = win.getByLabel('担当者フィルタ', { exact: true });
        const row = input.locator('xpath=ancestor::div[contains(@class,"settings-row")]');
        const notice = row.locator('.settings-required-notice');
        await expect(row.locator('.settings-required-badge')).toHaveText('必須');
        await expect(input).toHaveAttribute('aria-required', 'true');
        await expect(input).toHaveAttribute('aria-describedby', /set-field-0-required/);
        await expect(notice).toBeVisible();

        await input.fill('wada');
        await expect(notice).toBeHidden();
        await expect(input).not.toHaveAttribute('aria-describedby', /set-field-0-required/);
        await input.fill('');
        await expect(notice).toBeVisible();
        await expect(input).toHaveAttribute('aria-describedby', /set-field-0-required/);

        await expect(win.getByLabel('取り込みラベル名', { exact: true })).not.toHaveAttribute('aria-required', 'true');
        await expect(win.getByLabel('不正型の required', { exact: true })).not.toHaveAttribute('aria-required', 'true');
        const booleanInput = win.getByLabel('真偽値の required', { exact: true });
        await expect(booleanInput).not.toHaveAttribute('aria-required', 'true');
        await expect(booleanInput.locator('xpath=ancestor::div[contains(@class,"settings-row")]').locator('.settings-required-badge')).toHaveCount(0);

        const disabledInput = win.getByLabel('無効化される必須欄', { exact: true });
        const disabledRow = disabledInput.locator('xpath=ancestor::div[contains(@class,"settings-row")]');
        const disabledNotice = disabledRow.locator('.settings-required-notice');
        await expect(disabledInput).toHaveAttribute('aria-disabled', 'true');
        await expect(disabledNotice).toBeHidden();
        await expect(disabledInput).not.toHaveAttribute('aria-describedby', /set-field-5-required/);
        await win.getByLabel('入力モード', { exact: true }).selectOption('open');
        await expect(disabledInput).not.toHaveAttribute('aria-disabled', 'true');
        await expect(disabledNotice).toBeVisible();
        await expect(disabledInput).toHaveAttribute('aria-describedby', /set-field-5-required/);

        const requiredSelect = win.getByLabel('必須の選択欄', { exact: true });
        const selectNotice = requiredSelect.locator('xpath=ancestor::div[contains(@class,"settings-row")]').locator('.settings-required-notice');
        await expect(selectNotice).toBeVisible();
        await requiredSelect.selectOption('one');
        await expect(selectNotice).toBeHidden();

        const requiredLines = win.getByLabel('必須の複数行欄', { exact: true });
        const linesNotice = requiredLines.locator('xpath=ancestor::div[contains(@class,"settings-row")]').locator('.settings-required-notice');
        await expect(linesNotice).toBeVisible();
        await requiredLines.fill('/tmp/example');
        await expect(linesNotice).toBeHidden();

        await expect(win.locator('.settings-required-badge')).toHaveCount(4);
      });

    });
  });
}
