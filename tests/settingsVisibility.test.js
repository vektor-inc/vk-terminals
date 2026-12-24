'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isFieldVisible, isFieldDisabled } = require('../renderer/settingsVisibility');

test('isFieldVisible: visibleWhen 未指定は常に visible', () => {
  assert.equal(isFieldVisible({ key: 'target' }, { mode: 'basic' }), true);
  assert.equal(isFieldVisible({ key: 'target', visibleWhen: undefined }, { mode: 'basic' }), true);
});

test('isFieldVisible: hide:true は一致したら hidden、不一致なら visible', () => {
  const field = { key: 'target', visibleWhen: { key: 'mode', value: 'advanced', hide: true } };

  assert.equal(isFieldVisible(field, { mode: 'advanced' }), false);
  assert.equal(isFieldVisible(field, { mode: 'basic' }), true);
});

test('isFieldVisible: hide:false は一致したら visible、不一致なら hidden', () => {
  const field = { key: 'target', visibleWhen: { key: 'mode', value: 'advanced', hide: false } };

  assert.equal(isFieldVisible(field, { mode: 'advanced' }), true);
  assert.equal(isFieldVisible(field, { mode: 'basic' }), false);
});

test('isFieldVisible: hide 省略は positive 条件として扱う', () => {
  const field = { key: 'target', visibleWhen: { key: 'mode', value: 'advanced' } };

  assert.equal(isFieldVisible(field, { mode: 'advanced' }), true);
  assert.equal(isFieldVisible(field, { mode: 'basic' }), false);
});

test('isFieldVisible: 配列はどれかが hide 評価なら hidden', () => {
  const field = {
    key: 'target',
    visibleWhen: [
      { key: 'mode', value: 'advanced' },
      { key: 'disabled', value: true, hide: true },
    ],
  };

  assert.equal(isFieldVisible(field, { mode: 'advanced', disabled: true }), false);
});

test('isFieldVisible: 配列は全条件が通過したら visible', () => {
  const field = {
    key: 'target',
    visibleWhen: [
      { key: 'mode', value: 'advanced' },
      { key: 'disabled', value: true, hide: true },
    ],
  };

  assert.equal(isFieldVisible(field, { mode: 'advanced', disabled: false }), true);
});

test('isFieldVisible: 参照 key 欠落は不一致扱い', () => {
  assert.equal(
    isFieldVisible({ key: 'target', visibleWhen: { key: 'mode', value: 'advanced' } }, {}),
    false
  );
  assert.equal(
    isFieldVisible({ key: 'target', visibleWhen: { key: 'mode', value: 'advanced', hide: true } }, {}),
    true
  );
});

test('isFieldVisible: values の継承プロパティは参照先 key として扱わない', () => {
  const values = Object.create({ constructor: 'advanced', inheritedMode: 'advanced' });

  assert.equal(
    isFieldVisible({ visibleWhen: { key: 'inheritedMode', value: 'advanced' } }, values),
    false
  );
  assert.equal(
    isFieldVisible({ visibleWhen: { key: 'constructor', value: 'advanced', hide: true } }, values),
    true
  );
});

test('isFieldVisible: boolean と文字列の型混在でも String 比較で一致する', () => {
  assert.equal(
    isFieldVisible({ key: 'target', visibleWhen: { key: 'enabled', value: 'true' } }, { enabled: true }),
    true
  );
  assert.equal(
    isFieldVisible({ key: 'target', visibleWhen: { key: 'enabled', value: true } }, { enabled: 'true' }),
    true
  );
});

test('isFieldVisible: 壊れた visibleWhen は fail-open で visible', () => {
  assert.equal(isFieldVisible({ key: 'target', visibleWhen: 'mode=advanced' }, { mode: 'basic' }), true);
  assert.equal(isFieldVisible({ key: 'target', visibleWhen: { value: 'advanced' } }, { mode: 'basic' }), true);
  assert.equal(isFieldVisible({ key: 'target', visibleWhen: [null, 'broken'] }, { mode: 'basic' }), true);
});

test('isFieldVisible: anyOf はどれか1条件を満たせば visible', () => {
  const field = {
    key: 'target',
    visibleWhen: {
      anyOf: [
        { key: 'engine', value: 'claude' },
        { key: 'engine', value: 'codex' },
      ],
    },
  };

  assert.equal(isFieldVisible(field, { engine: 'claude' }), true);
  assert.equal(isFieldVisible(field, { engine: 'codex' }), true);
  assert.equal(isFieldVisible(field, { engine: 'other' }), false);
});

test('isFieldVisible: 配列直下の AND と anyOf の OR を組み合わせられる', () => {
  const field = {
    key: 'target',
    visibleWhen: [
      { anyOf: [{ key: 'engine', value: 'claude' }, { key: 'engine', value: 'codex' }] },
      { key: 'hidden', value: true, hide: true },
    ],
  };

  assert.equal(isFieldVisible(field, { engine: 'codex', hidden: false }), true);
  assert.equal(isFieldVisible(field, { engine: 'codex', hidden: true }), false);
  assert.equal(isFieldVisible(field, { engine: 'other', hidden: false }), false);
});

test('isFieldVisible: 壊れた anyOf は fail-open で visible', () => {
  assert.equal(isFieldVisible({ visibleWhen: { anyOf: [] } }, {}), true);
  assert.equal(isFieldVisible({ visibleWhen: { anyOf: ['broken', null] } }, {}), true);
  assert.equal(isFieldVisible({ visibleWhen: { anyOf: 'broken' } }, {}), true);
});

test('isFieldVisible: anyOf の深さ上限までは評価し、超過した条件は fail-open にする', () => {
  const nestAnyOf = (depth) => {
    let condition = { key: 'mode', value: 'advanced' };
    for (let i = 0; i < depth; i++) condition = { anyOf: [condition] };
    return condition;
  };

  assert.equal(isFieldVisible({ visibleWhen: nestAnyOf(5) }, { mode: 'basic' }), false);
  assert.equal(isFieldVisible({ visibleWhen: nestAnyOf(6) }, { mode: 'basic' }), true);
});

test('isFieldDisabled: disabledWhen の一致時だけ disabled', () => {
  const field = { disabledWhen: { key: 'engine', value: 'codex' } };

  assert.equal(isFieldDisabled(field, { engine: 'codex' }), true);
  assert.equal(isFieldDisabled(field, { engine: 'claude' }), false);
  assert.equal(isFieldDisabled({ key: 'target' }, { engine: 'codex' }), false);
});

test('isFieldDisabled: 配列は AND、anyOf は OR として visibleWhen と同じ評価器を使う', () => {
  const field = {
    disabledWhen: [
      { anyOf: [{ key: 'engine', value: 'claude' }, { key: 'engine', value: 'codex' }] },
      { key: 'editable', value: true, hide: true },
    ],
  };

  assert.equal(isFieldDisabled(field, { engine: 'codex', editable: false }), true);
  assert.equal(isFieldDisabled(field, { engine: 'claude', editable: true }), false);
  assert.equal(isFieldDisabled(field, { engine: 'other', editable: false }), false);
});

test('isFieldDisabled: 壊れた disabledWhen は fail-open で enabled', () => {
  assert.equal(isFieldDisabled({ disabledWhen: 'engine=codex' }, { engine: 'codex' }), false);
  assert.equal(isFieldDisabled({ disabledWhen: { value: 'codex' } }, { engine: 'codex' }), false);
  assert.equal(isFieldDisabled({ disabledWhen: { anyOf: [] } }, { engine: 'codex' }), false);
});

test('isFieldDisabled: 深さ上限を超えた anyOf は fail-open で enabled', () => {
  let condition = { key: 'engine', value: 'codex' };
  for (let i = 0; i < 6; i++) condition = { anyOf: [condition] };

  assert.equal(isFieldDisabled({ disabledWhen: condition }, { engine: 'codex' }), false);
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
      const INITIAL_ID = '#set-field-1';

      // 指定入力の属する .settings-row 要素を取得する。
      function rowOf(win, inputSelector) {
        return win.locator(inputSelector).locator('xpath=ancestor::*[contains(@class,"settings-row")][1]');
      }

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

      test('1: 初期状態（busy）では依存行が表示されている', async () => {
        // 初期値 busy では visibleWhen(hide:true) の条件に一致しないので表示。
        await expect(win.locator(INITIAL_ID)).toBeVisible();
        await expect(rowOf(win, INITIAL_ID)).toBeVisible();
      });

    });
  });
}
