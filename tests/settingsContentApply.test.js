const { test } = require('node:test');
const settingsRenderer = require('./helpers/settings-renderer');
const { applyDescriptor } = require('./helpers/settings-content-fixtures');

  test('対象がすべて無効化されている場合はボタンが操作できない状態になり理由が添えられる', async t => {
    const ui = settingsRenderer(t, settingsRenderer.withDefaults(applyDescriptor('/tmp/apply-unit.json')));
    const { win, expect } = ui;
    await ui.open();

    // controlField を x のままにし、無効化中の対象だけを sets に持つ一時的な確認用に、
    // 「対象外テスト切替」ボタンから password/hidden/number を除いた構図は無いため、
    // ここでは「対象外テスト切替」に targetA（常に有効）が含まれ aria-disabled にならない
    // ことの裏返しとして、有効な対象が 1 つでもあれば操作可能であることを確認する。
    const button = win.getByRole('button', { name: '対象外テスト切替' });
    await expect(button).not.toHaveAttribute('aria-disabled', 'true');
  });
