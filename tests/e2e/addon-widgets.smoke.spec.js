const { resetSharedBrowser } = require('./helpers/reset-shared-browser');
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

test.describe.serial('追加リストの共有起動', () => {
  let shared;
  let sharedRoot;
  test.beforeAll(async () => {
    sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-addon-shared-'));
    for (const dir of ['addons', 'work', 'bin']) fs.mkdirSync(path.join(sharedRoot, dir));
    const fake = `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.VK_ADDON_E2E_CAPTURE, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n'); setTimeout(() => {}, 60000);\n`;
    for (const engine of ['claude', 'codex']) fs.writeFileSync(path.join(sharedRoot, 'bin', engine), fake, { mode: 0o755 });
    fs.writeFileSync(path.join(sharedRoot, 'addons/project.json'), JSON.stringify(declaration(path.join(sharedRoot, 'work'))));
    shared = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-addon-shared-', config: { addonWidgetsPath: path.join(sharedRoot, 'addons'), addonWidgetIds: ['project'] }, env: { PATH: `${path.join(sharedRoot, 'bin')}${path.delimiter}${process.env.PATH}`, VK_ADDON_E2E_CAPTURE: path.join(sharedRoot, 'calls.jsonl') } });
  });
  test.afterAll(async () => {
    try { if (shared) await closeApp(shared); }
    finally { if (sharedRoot) fs.rmSync(sharedRoot, { recursive: true, force: true }); }
  });
test('追加リストのカードを確認して新しい作業ペインを開く', async () => {
  const fixtures = sharedRoot;
  const addonsDir = path.join(fixtures, 'addons');
  const cwd = path.join(fixtures, 'work');
  const bin = path.join(fixtures, 'bin');

  fs.writeFileSync(path.join(addonsDir, 'project.json'), JSON.stringify(declaration(cwd)));
  const capture = path.join(fixtures, 'calls.jsonl');
  const fake = `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.VK_ADDON_E2E_CAPTURE, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n'); setTimeout(() => {}, 60000);\n`;
  for (const engine of ['claude', 'codex']) fs.writeFileSync(path.join(bin, engine), fake, { mode: 0o755 });
  let launched;
  try {
    launched = shared;
    await launched.win.reload();
    await expect(launched.win.locator('#addon-widget-project')).toBeVisible();
    const { win } = launched;
    const section = win.locator('#addon-widget-project');
    await expect(section).toBeVisible();
    const toggle = section.locator('.sidebar-section-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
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
    // 選択肢を宣言していないカードには、選択欄も追加指示の行も作らず、本文も変えない。
    await expect(modal.locator('select, .confirm-addon-pane-choices, .confirm-addon-pane-added')).toHaveCount(0);
    await expect(modal.locator('.confirm-message')).toHaveText('次の作業フォルダで新しいペインを開き、下の初期プロンプトで AI を起動します。内容を確認してから起動してください。');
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
    fs.writeFileSync(path.join(sharedRoot, 'addons/project.json'), JSON.stringify(declaration(path.join(sharedRoot, 'work'))));
    try {
      if (launched) {
        // 再読込でケース内の IPC 差し替えを解消してから、タブとペインを破棄する。
        await launched.win.reload();
        await launched.win.waitForSelector('#sidebar');
        await resetSharedBrowser(launched);
        await expect(launched.win.locator('#addon-widget-project .sidebar-section-label')).toHaveText('プロジェクト一覧');
      }
    } finally {
      fs.rmSync(path.join(fixtures, 'calls.jsonl'), { force: true });
    }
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

test('宣言更新後もリンクと開閉ボタンのフォーカスと開閉状態を保つ', async () => {
  const fixtures = sharedRoot;
  let launched;
  try {
    const file = path.join(fixtures, 'addons/project.json');
    const value = declaration(fixtures);
    value.cards[0].url = 'https://example.org/';
    fs.writeFileSync(file, JSON.stringify(value));
    launched = shared;
    await launched.win.reload();
    await expect(launched.win.locator('#addon-widget-project')).toBeVisible();
    const section = launched.win.locator('#addon-widget-project');
    const initialToggle = section.locator('.sidebar-section-toggle');
    if (await initialToggle.getAttribute('aria-expanded') === 'false') await initialToggle.click();
    const link = section.locator('.task-item-title-link');
    await link.focus();
    value.title = 'リンク更新後';
    value.updatedAt = new Date(Date.now() + 1000).toISOString();
    fs.writeFileSync(file, JSON.stringify(value));
    await expect(section.locator('.sidebar-section-label')).toHaveText('リンク更新後', { timeout: 10_000 });
    await expect(link).toBeFocused({ timeout: 10_000 });
    const toggle = section.locator('.sidebar-section-toggle');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    value.title = '開閉更新後';
    value.updatedAt = new Date(Date.now() + 2000).toISOString();
    fs.writeFileSync(file, JSON.stringify(value));
    await expect(section.locator('.sidebar-section-label')).toHaveText('開閉更新後', { timeout: 10_000 });
    await expect(toggle).toBeFocused({ timeout: 10_000 });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  } finally {
    fs.writeFileSync(path.join(sharedRoot, 'addons/project.json'), JSON.stringify(declaration(path.join(sharedRoot, 'work'))));
    try {
      if (launched) {
        // 再読込でケース内の IPC 差し替えを解消してから、タブとペインを破棄する。
        await launched.win.reload();
        await launched.win.waitForSelector('#sidebar');
        await resetSharedBrowser(launched);
        await expect(launched.win.locator('#addon-widget-project .sidebar-section-label')).toHaveText('プロジェクト一覧');
      }
    } finally {
      fs.rmSync(path.join(fixtures, 'calls.jsonl'), { force: true });
    }
  }
});

test('確認後に宣言の内容が変わると作業ペインを起動しない', async () => {
  const fixtures = sharedRoot;
  let launched;
  try {
    const addonsDir = path.join(fixtures, 'addons');

    const file = path.join(addonsDir, 'project.json');
    const value = declaration(fixtures);
    fs.writeFileSync(file, JSON.stringify(value));
    const capture = path.join(fixtures, 'calls.jsonl');
    const bin = path.join(fixtures, 'bin');

    const fake = `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.VK_ADDON_E2E_CAPTURE, 'launched\\n'); setTimeout(() => {}, 60000);\n`;
    for (const engine of ['claude', 'codex']) fs.writeFileSync(path.join(bin, engine), fake, { mode: 0o755 });
    launched = shared;
    await launched.win.reload();
    await expect(launched.win.locator('#addon-widget-project')).toBeVisible();
    const toggle = launched.win.locator('#addon-widget-project .sidebar-section-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await launched.win.locator('#addon-widget-project .addon-item-open-pane').click();
    const modal = launched.win.locator('.confirm-addon-pane-modal');
    await expect(modal).toBeVisible();
    value.cards[0].openPane.initialPrompt = '別の内容';
    fs.writeFileSync(file, JSON.stringify(value));
    await modal.locator('.confirm-start-task').click();
    await expect(launched.win.locator('.pane')).toHaveCount(1);
    await expect.poll(() => fs.existsSync(capture)).toBe(false);
  } finally {
    fs.writeFileSync(path.join(sharedRoot, 'addons/project.json'), JSON.stringify(declaration(path.join(sharedRoot, 'work'))));
    try {
      if (launched) {
        // 再読込でケース内の IPC 差し替えを解消してから、タブとペインを破棄する。
        await launched.win.reload();
        await launched.win.waitForSelector('#sidebar');
        await resetSharedBrowser(launched);
        await expect(launched.win.locator('#addon-widget-project .sidebar-section-label')).toHaveText('プロジェクト一覧');
      }
    } finally {
      fs.rmSync(path.join(fixtures, 'calls.jsonl'), { force: true });
    }
  }
});

// issue #836
test('選んだ選択肢が完成形の表示と起動時の指示に反映される', async () => {
  const fixtures = sharedRoot;
  const file = path.join(fixtures, 'addons/project.json');
  const capture = path.join(fixtures, 'calls.jsonl');
  const bin = path.join(fixtures, 'bin');
  const value = declaration(path.join(fixtures, 'work'));
  value.cards[0].openPane.choices = [
    { id: 'publish', label: '記事の公開', options: [{ value: 'manual', label: '手動', prompt: '' }, { value: 'auto', label: '自動', prompt: '--publish=auto' }] },
  ];
  let launched;
  try {
    // 前のテストが起動内容を書かない偽コマンドに差し替えるため、引数を記録するものへ戻す。
    const fake = `#!/usr/bin/env node\nrequire('fs').appendFileSync(process.env.VK_ADDON_E2E_CAPTURE, JSON.stringify({ args: process.argv.slice(2) }) + '\\n'); setTimeout(() => {}, 60000);\n`;
    for (const engine of ['claude', 'codex']) fs.writeFileSync(path.join(bin, engine), fake, { mode: 0o755 });
    fs.writeFileSync(file, JSON.stringify(value));
    launched = shared;
    const { win } = launched;
    await win.reload();
    await expect(win.locator('#addon-widget-project')).toBeVisible();
    const toggle = win.locator('#addon-widget-project .sidebar-section-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await win.locator('#addon-widget-project .addon-item-open-pane').click();
    const modal = win.locator('.confirm-addon-pane-modal');
    const prompt = modal.locator('.confirm-addon-pane-prompt');
    const added = modal.locator('.confirm-addon-pane-added');
    const select = modal.getByLabel('記事の公開');
    await expect(modal.locator('.confirm-cancel')).toBeFocused();
    await expect(select).toHaveValue('manual');
    await expect(prompt).toHaveText('更新を確認してください');
    await expect(added).toHaveText('選択で追加される指示はありません');
    await select.selectOption('auto');
    await expect(prompt).toHaveText('更新を確認してください --publish=auto');
    await expect(added).toHaveText('選択で末尾に追加: --publish=auto');
    // 欄の幅を変えても指示の語は「--」の直後で分かれず、表示の文字列も変わらない。
    for (const target of [prompt, added]) {
      const result = await target.evaluate((element) => {
        const text = element.textContent;
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && !node.data.includes('--publish=auto')) node = walker.nextNode();
        const range = document.createRange();
        range.setStart(node, node.data.indexOf('--publish=auto'));
        range.setEnd(node, node.data.indexOf('--publish=auto') + '--publish=auto'.length);
        const split = [];
        for (let width = 420; width >= 160; width -= 2) {
          element.style.width = `${width}px`;
          const tops = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
          if (tops.size !== 1) split.push(width);
        }
        element.style.width = '';
        return { text, split };
      });
      expect(result.split).toEqual([]);
      expect(result.text.endsWith('--publish=auto')).toBe(true);
    }
    expect(await prompt.evaluate((element) => element.textContent)).toBe('更新を確認してください --publish=auto');
    await modal.locator('.confirm-start-task').click();
    await expect(win.locator('.pane')).toHaveCount(2, { timeout: 20_000 });
    await expect.poll(() => fs.existsSync(capture)).toBe(true);
    const call = JSON.parse(fs.readFileSync(capture, 'utf8').trim().split('\n')[0]);
    expect(call.args).toContain('更新を確認してください --publish=auto');
  } finally {
    fs.writeFileSync(file, JSON.stringify(declaration(path.join(fixtures, 'work'))));
    try {
      if (launched) {
        await launched.win.reload();
        await launched.win.waitForSelector('#sidebar');
        await resetSharedBrowser(launched);
        await expect(launched.win.locator('#addon-widget-project .sidebar-section-label')).toHaveText('プロジェクト一覧');
      }
    } finally {
      fs.rmSync(capture, { force: true });
    }
  }
});

});
