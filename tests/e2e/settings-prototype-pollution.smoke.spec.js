const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const builtinSettingsSchema = require('../../settings-schema.json');
const {
  closeApp,
  getFreePort,
  launchAppAndWait,
} = require('./helpers/electron-app');

const BUILTIN_FIELD_COUNT = builtinSettingsSchema.groups.reduce(
  (count, group) => count + group.fields.length,
  0
);

async function openSettings(win) {
  // 実際の利用操作と同じくサイドバーの設定ボタンをクリックして設定パネルを開く。
  await win.locator('#settings-btn').click();
  await expect(win.locator('.settings-modal')).toBeVisible();
}

async function expectBuiltinSettings(win) {
  // 空でないことに加えてスキーマの全項目との件数一致を確認し、
  // 一部のグループだけが欠落する部分的な劣化も検出する。
  await expect(win.locator('.settings-empty')).toHaveCount(0);
  await expect(win.locator('.settings-row')).toHaveCount(BUILTIN_FIELD_COUNT);
  if (builtinSettingsSchema.tabs) {
    await expect(win.locator('.settings-tab')).toHaveCount(builtinSettingsSchema.tabs.length);
  }
  await expect(win.getByLabel('API ホスト', { exact: true })).toBeVisible();
}

async function saveBuiltinApiHost(win, value) {
  const apiHost = win.getByLabel('API ホスト', { exact: true });
  await apiHost.fill(value);
  await expect(win.locator('#settings-tab-0')).toHaveClass(/is-dirty/);
  await win.locator('.settings-save').click();
  await expect(win.locator('.settings-msg'))
    .toHaveText('保存しました。反映状況は設定の案内をご確認ください。');
  await expect(win.locator('.settings-tab.is-dirty')).toHaveCount(0);
}

async function closeSettingsIfOpen(win) {
  const button = win.locator('.settings-close');
  if (await button.count()) await button.click();
  await expect(win.locator('.settings-modal')).toHaveCount(0);
}

// 設定 IPC は開くたびに外部定義を読むため、固定パスで起動を共有できる。
// 各試験前の再読み込みでモーダル・フォーカス・renderer の差し替えを破棄する。
test.describe.serial('外部定義の共有起動（issue #791）', () => {
  let shared;
  let sharedDir;
  let sharedDescriptorPath;
  let initialConfig;
  test.beforeAll(async () => {
    sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-shared-settings-'));
    sharedDescriptorPath = path.join(sharedDir, 'descriptor.json');
  });
  test.beforeEach(async () => {
    if (!shared) return;
    await shared.win.reload();
    await shared.win.waitForSelector('#sidebar', { state: 'attached' });
  });
  test.afterEach(async () => {
    // fallback で保存した組み込み設定も、次の外部定義へ持ち越さない。
    if (shared && initialConfig) {
      fs.writeFileSync(path.join(shared.tmpHome, '.vk-terminals', 'config.json'), initialConfig);
    }
  });
  test.afterAll(async () => {
    try { if (shared) await closeApp(shared); }
    finally { if (sharedDir) fs.rmSync(sharedDir, { recursive: true, force: true }); }
  });
  async function useSharedSettings(descriptorPath) {
    if (shared) await closeSettingsIfOpen(shared.win);
    fs.copyFileSync(descriptorPath, sharedDescriptorPath);
    // 最初の定義を配置してから起動し、危険な外部定義での起動時 fallback も通す。
    if (!shared) {
      shared = await launchAppAndWait({ port: await getFreePort(), prefix: 'vk-terminals-e2e-shared-settings-', env: { VK_TERMINALS_SETTINGS: sharedDescriptorPath } });
      initialConfig = fs.readFileSync(path.join(shared.tmpHome, '.vk-terminals', 'config.json'));
    }
    return shared;
  }
  test('危険な外部ディスクリプタを拒否し、同梱スキーマの全項目へ fallback して保存できる', async () => {
    const descriptorRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'vk-terminals-e2e-unsafe-descriptor-')
    );
    const descriptorPath = path.join(descriptorRoot, 'settings-descriptor.json');
    const unsafeTargetPath = path.join(descriptorRoot, 'unsafe-target.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      title: '危険な外部設定',
      targetPath: unsafeTargetPath,
      groups: [{
        label: '危険な設定',
        fields: [{
          key: '__proto__.polluted',
          label: '危険なキー',
          type: 'text',
        }],
      }],
    }), 'utf8');

    let launched;
    try {
      launched = await useSharedSettings(descriptorPath);

      // 不正な定義でもアプリが起動し、設定ボタンを操作できること自体が回帰条件。
      await openSettings(launched.win);
      await expectBuiltinSettings(launched.win);
      await expect(launched.win.getByLabel('危険なキー', { exact: true })).toHaveCount(0);
      await expect(launched.win.locator('.settings-modal')).not.toContainText('危険な外部設定');

      await saveBuiltinApiHost(launched.win, '127.0.0.3');
      const configPath = path.join(launched.tmpRoot, 'home', '.vk-terminals', 'config.json');
      await expect.poll(() => JSON.parse(fs.readFileSync(configPath, 'utf8')).apiHost)
        .toBe('127.0.0.3');
      expect(fs.existsSync(unsafeTargetPath)).toBe(false);
    } finally {
      fs.rmSync(descriptorRoot, { recursive: true, force: true });
    }
  });

  test('安全な外部ディスクリプタは拒否せず、その項目を表示して保存できる', async () => {
    const descriptorRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'vk-terminals-e2e-safe-descriptor-')
    );
    const descriptorPath = path.join(descriptorRoot, 'settings-descriptor.json');
    const targetPath = path.join(descriptorRoot, 'safe-target.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      title: '安全な外部設定',
      targetPath,
      groups: [{
        label: '外部設定',
        fields: [{
          key: 'safe.nested',
          label: '安全なキー',
          type: 'text',
        }],
      }],
    }), 'utf8');

    let launched;
    try {
      launched = await useSharedSettings(descriptorPath);

      await openSettings(launched.win);
      await expect(launched.win.locator('.settings-modal h2')).toContainText('安全な外部設定');
      await expect(launched.win.getByLabel('ホームページ URL', { exact: true })).toBeVisible();
      await expect(launched.win.getByLabel('危険なキー', { exact: true })).toHaveCount(0);
      const safeInput = launched.win.getByLabel('安全なキー', { exact: true });
      await safeInput.fill('保存できました');
      await launched.win.locator('.settings-save').click();
      await expect(launched.win.locator('.settings-msg'))
        .toHaveText('保存しました。反映状況は設定の案内をご確認ください。');
      await expect.poll(() => JSON.parse(fs.readFileSync(targetPath, 'utf8')).safe.nested)
        .toBe('保存できました');
      const ownConfig = JSON.parse(fs.readFileSync(path.join(launched.tmpRoot, 'home', '.vk-terminals', 'config.json'), 'utf8'));
      expect(ownConfig.internalBrowserHomeUrl).toBeUndefined();
    } finally {
      fs.rmSync(descriptorRoot, { recursive: true, force: true });
    }
  });

});
