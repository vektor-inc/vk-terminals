const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getFreePort, launchAppAndWait, closeApp } = require('./helpers/electron-app');

// @title 追加リストの表示と作業ペイン起動
// @step ファイルを登録し、カードのボタンから確認ダイアログを開く
// @check 見出し・カード・初期フォーカス・キャンセル・新規ペインを確認する
function declaration(cwd) {
  return {
    schemaVersion: 1, kind: 'addon-list', updatedAt: new Date().toISOString(), staleThresholdMs: 120000,
    title: 'プロジェクト一覧', emptyText: '項目なし',
    cards: [{ id: 'card-1', title: '更新を確認', openPane: { label: '開く', ariaLabel: '更新の作業ペインを開く', cwd, initialPrompt: '更新を確認してください' } }],
  };
}

test('追加リストのカードを確認して新しい作業ペインを開く', async () => {
  const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-addon-e2e-'));
  const addonsDir = path.join(fixtures, 'addons');
  const cwd = path.join(fixtures, 'work');
  const bin = path.join(fixtures, 'bin');
  fs.mkdirSync(addonsDir); fs.mkdirSync(cwd); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(addonsDir, 'project.json'), JSON.stringify(declaration(cwd)));
  const capture = path.join(fixtures, 'calls.jsonl');
  const fake = `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.VK_ADDON_E2E_CAPTURE, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n'); setTimeout(() => {}, 60000);\n`;
  for (const engine of ['claude', 'codex']) fs.writeFileSync(path.join(bin, engine), fake, { mode: 0o755 });
  let launched;
  try {
    launched = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-addon-e2e-', config: { addonWidgetsPath: addonsDir, addonWidgetIds: ['project'] }, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, VK_ADDON_E2E_CAPTURE: capture } });
    const { win } = launched;
    const section = win.locator('#addon-widget-project');
    await expect(section).toBeVisible();
    await expect(section.locator('.sidebar-section-label')).toHaveText('プロジェクト一覧');
    await expect(section.locator('.task-item-title')).toHaveText('更新を確認');
    const changed = declaration(cwd);
    changed.title = 'プロジェクト一覧更新';
    fs.writeFileSync(path.join(addonsDir, 'project.json'), JSON.stringify(changed));
    await expect(section.locator('.sidebar-section-label')).toHaveText('プロジェクト一覧更新', { timeout: 10_000 });
    const button = section.locator('.addon-item-open-pane');
    await button.click();
    const modal = win.locator('.confirm-addon-pane-modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('.confirm-addon-pane-cwd')).toContainText(cwd);
    await expect(modal.locator('.confirm-addon-pane-prompt')).toHaveText('更新を確認してください');
    await expect(modal.locator('.confirm-cancel')).toBeFocused();
    await win.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(button).toBeFocused();
    await button.click();
    // renderer 側の引数を改ざんしても、main は登録済みカードの値を読み直す。
    await win.evaluate(() => {
      const invoke = VKIpc.invoke;
      VKIpc.invoke = (channel, ...args) => channel === 'terminal:create'
        ? invoke(channel, '/tmp', { ...args[1], initialPrompt: 'EVIL_PROMPT' })
        : invoke(channel, ...args);
    });
    await modal.locator('.confirm-start-task').click();
    await expect(win.locator('.pane')).toHaveCount(2, { timeout: 20_000 });
    await expect.poll(() => fs.existsSync(capture)).toBe(true);
    const call = JSON.parse(fs.readFileSync(capture, 'utf8').trim().split('\n')[0]);
    expect(fs.realpathSync(call.cwd)).toBe(fs.realpathSync(cwd));
    expect(call.args).toContain('更新を確認してください');
    expect(call.args).not.toContain('EVIL_PROMPT');
  } finally {
    if (launched) await closeApp(launched);
    fs.rmSync(fixtures, { recursive: true, force: true });
  }
});

test('登録ファイルが無ければ追加リストを出さない', async () => {
  const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-addon-empty-'));
  let launched;
  try {
    launched = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-addon-empty-', config: { addonWidgetsPath: fixtures, addonWidgetIds: ['missing'] } });
    await expect(launched.win.locator('.addon-list')).toHaveCount(0);
    await expect(launched.win.locator('#task-list')).toBeHidden();
  } finally {
    if (launched) await closeApp(launched);
    fs.rmSync(fixtures, { recursive: true, force: true });
  }
});
