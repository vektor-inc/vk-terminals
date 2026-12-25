const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { launchAppAndWait, closeApp, getFreePort } = require('./helpers/electron-app');
const { seedResidents, residentDefinition, readLaunches } = require('./helpers/resident-fake-cli');
const open = async win => { await win.locator('#settings-btn').click(); await win.locator('.resident-open').click(); };
const confirm = win => win.locator('.resident-confirm');
async function launch({ duplicate = false, invalid = false, count = 5, long = false } = {}) {
  const env = { SHELL: '/bin/zsh' };
  let descriptorPath;
  const running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-presets-', isolatedProfile: true, launchAi: true, env,
    config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
    seedHome(home) {
      seedResidents(home, duplicate ? [residentDefinition('manual', ' member 0 ', '手動の役割')] : []);
      const knowledgeRoot = fs.realpathSync(home.tmpHome);
      const file = path.join(knowledgeRoot, 'persona.md'); fs.writeFileSync(file, '# Persona');
      descriptorPath = path.join(home.configDir, 'descriptor.json');
      const agents = Array.from({ length: count }, (_, i) => ({ name: long ? `${i}-${'長い名前'.repeat(28)}` : `Member ${i}`, role: '担当', persona: '丁寧', knowledge: [{ name: '人格', path: file, when: '必要なとき', alwaysRead: false }] }));
      fs.writeFileSync(descriptorPath, JSON.stringify({ groups: [], residentAgentPresets: { id: 'example', buttonLabel: 'テストメンバーを追加', groupLabel: 'テストメンバー', knowledgeRoot, agents: invalid ? [null] : agents } }));
      env.VK_TERMINALS_SETTINGS = descriptorPath;
    } });
  return { ...running, descriptorPath };
}
// @title 起動元の定義をまとめて登録する
// @check 実画面で確認・未保存保護・フォーカス・偽 CLI の起動を確かめる。
for (const duplicate of [false, true]) test(`一括追加・再実行・キャンセル・未保存保護（同名=${duplicate}）`, async () => {
  let running;
  try {
    running = await launch({ duplicate }); const { win, tmpHome } = running;
    await open(win); const modal = win.locator('.resident-modal'); const add = modal.locator('.resident-presets-add');
    if (!duplicate) await expect(modal.locator('.resident-empty')).toContainText('5人をまとめて登録');
    // 確認のキャンセルと Escape では保存せず、操作元へ戻す。
    await add.click(); await expect(confirm(win)).toContainText('追加しただけでは起動しません。追加したあと、この画面を閉じて、サイドバーの「常駐エージェント（β）」で使うメンバーの「再開」を押して起動してください。');
    if (duplicate) await expect(confirm(win)).toContainText('Member 0』は同じ名前');
    await win.keyboard.press('Escape'); await expect(add).toBeFocused();
    expect(JSON.parse(fs.readFileSync(path.join(tmpHome, '.vk-terminals/resident-agents.json'))).agents).toHaveLength(duplicate ? 1 : 0);
    // 白紙下書きでは確認を増やさず、入力後は未保存確認を先に挟む。
    await modal.getByRole('button', { name: '追加', exact: true }).click(); await add.click();
    await expect(confirm(win).locator('h2')).toHaveText('テストメンバーを追加しますか？');
    await confirm(win).getByRole('button', { name: 'キャンセル', exact: true }).click();
    await modal.locator('#resident-name').fill('書きかけ'); await add.click();
    await expect(confirm(win).locator('h2')).toHaveText('未保存の変更があります');
    await win.keyboard.press('Escape'); await expect(modal.locator('#resident-name')).toHaveValue('書きかけ');
    await add.click(); await confirm(win).getByRole('button', { name: '破棄して移動', exact: true }).click();
    await confirm(win).getByRole('button', { name: '追加する', exact: true }).click();
    await expect(modal.locator('.settings-msg')).toHaveText(`テストメンバーを${duplicate ? 4 : 5}人追加しました。停止した状態で登録しています。この画面を閉じて、サイドバーの「常駐エージェント（β）」で使うメンバーの「再開」を押して起動してください。`);
    await expect(modal.locator('[aria-current="true"]')).toBeFocused();
    await expect(modal.locator('.resident-list button')).toHaveCount(5);
    // 調停が済んだ停止カードが表示されても、追加分の CLI は一度も起動しない。
    await expect.poll(async () => (await win.evaluate(() => window.VKIpc.invoke('resident-agents:states'))).filter(s => s.stopped && s.status === 'stopped').length).toBe(duplicate ? 4 : 5);
    if (duplicate) await expect.poll(() => readLaunches(tmpHome).length).toBe(1);
    expect(readLaunches(tmpHome)).toHaveLength(duplicate ? 1 : 0);
    const stored = JSON.parse(fs.readFileSync(path.join(tmpHome, '.vk-terminals/resident-agents.json')));
    expect(stored.version).toBe(1);
    if (duplicate) expect(stored.agents.find(a => a.id === 'manual').role).toBe('手動の役割');
    // 起動後のディスクリプタの差し替えを、設定の再表示でも取り込まない。
    fs.writeFileSync(running.descriptorPath, JSON.stringify({ groups: [], residentAgentPresets: null }));
    await modal.getByRole('button', { name: '閉じる', exact: true }).click();
    await win.locator('.resident-open').click(); await add.click();
    await expect(confirm(win)).toHaveCount(0);
    await expect(modal.locator('.settings-msg')).toContainText('5人ともすでに登録されています');
    expect(readLaunches(tmpHome)).toHaveLength(duplicate ? 1 : 0);
    // 会話のない停止カードを、利用者が既存の「再開」で初めて起動する。
    await modal.getByRole('button', { name: '閉じる', exact: true }).click();
    await win.keyboard.press('Escape');
    const card = win.locator('.resident-card').filter({ has: win.locator('.resident-card-name', { hasText: 'Member 1' }) });
    await expect(card.locator('.resident-card-status')).toContainText('停止中');
    await expect(card.locator('.resident-card-toggle')).toHaveText('再開');
    await card.locator('.resident-card-toggle').click();
    await expect.poll(() => readLaunches(tmpHome).length, { timeout: 60000 }).toBe(duplicate ? 2 : 1);
    await expect(card.locator('.resident-card-toggle')).toHaveText('停止');
  } finally { if (running) await closeApp(running); }
});
// @title 最大件数・長い名前の確認を狭い幅で操作する
// @check ダイアログ内スクロールと Tab の囲い込みを実際のレイアウトで確認する。
test('狭い幅でも最大件数の名前と確認ボタンを操作できる', async () => {
  let running;
  try {
    running = await launch({ count: 32, long: true }); const { win } = running;
    await win.setViewportSize({ width: 600, height: 600 }); await open(win);
    const modal = win.locator('.resident-modal');
    const boxes = await modal.locator('.resident-add-actions button').evaluateAll(buttons => buttons.map(b => { const r = b.getBoundingClientRect(); return { x: r.x, width: r.width, bottom: r.bottom, top: r.top }; }));
    expect(boxes[0].x).toBe(boxes[1].x); expect(boxes[0].width).toBe(boxes[1].width); expect(boxes[1].top).toBeGreaterThan(boxes[0].bottom);
    await modal.locator('.resident-presets-add').focus(); await win.keyboard.press('Enter');
    await expect(confirm(win)).toContainText('次の32人');
    await expect(confirm(win)).toContainText('追加しただけでは起動しません。');
    for (let i = 0; i < 5; i++) { await win.keyboard.press('Tab'); expect(await win.evaluate(() => Boolean(document.activeElement.closest('.resident-confirm')))).toBe(true); }
    const fits = await confirm(win).locator('.confirm-modal').evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom <= innerHeight);
    expect(fits).toBe(true);
    await win.keyboard.press('Escape'); await expect(modal.locator('.resident-presets-add')).toBeFocused();
  } finally { if (running) await closeApp(running); }
});
// @title 不正な一括定義は手動追加へ影響しない
// @check 通常の設定と追加ボタンを引き続き使える。
test('不正な定義ではボタンを出さず手動追加を使える', async () => {
  let running;
  try { running = await launch({ invalid: true }); await open(running.win); await expect(running.win.locator('.resident-presets-add')).toHaveCount(0); await expect(running.win.locator('.resident-add')).toBeEnabled(); }
  finally { if (running) await closeApp(running); }
});
