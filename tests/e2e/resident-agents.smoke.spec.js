const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { launchAppAndWait, closeApp, getFreePort } = require('./helpers/electron-app');
const { seedResidents, readLaunches } = require('./helpers/resident-fake-cli');

// @title 常駐エージェント（β）の定義管理
// @check 隔離 HOME で CRUD・検証・永続化・キーボード操作を確認する。
test('定義の追加・編集・複製・削除と再起動後の復元', async () => {
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-e2e-' });
    let win = running.win;
    const open = async () => { await win.locator('#settings-btn').click(); await win.locator('.resident-open').click(); };
    await open();
    const modal = win.locator('.resident-modal');
    // PC の一覧列と最小幅の両方で、ボタン名「追加」が同じ行に収まる。
    for (const width of [1280, 600]) {
      await win.setViewportSize({ width, height: 900 });
      const empty = modal.locator('.resident-empty');
      await expect(empty).toBeVisible();
      const lines = await empty.evaluate(element => {
        const text = element.firstChild;
        const start = text.textContent.indexOf('追加');
        if (start < 0) throw new Error('案内に追加がありません');
        return [0, 1].map(offset => {
          const range = document.createRange();
          range.setStart(text, start + offset);
          range.setEnd(text, start + offset + 1);
          return range.getBoundingClientRect().top;
        });
      });
      expect(lines[0]).toBe(lines[1]);
    }
    await win.setViewportSize({ width: 1280, height: 900 });
    await modal.getByRole('button', { name: '追加', exact: true }).click();
    await win.getByRole('button', { name: 'ゼロから作る', exact: true }).click();
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.getByText('名前を入力してください。', { exact: true })).toBeVisible();
    await modal.getByLabel('名前（必須）', { exact: true }).fill('Wada');
    await expect(modal.locator('.resident-list button')).toHaveCSS('background-color', 'rgb(33, 38, 45)');
    await modal.getByLabel('役割', { exact: true }).fill('実装担当');
    // 候補選択を保存し、エンジン切り替えでも他の欄とフォーカスを保つ。
    await modal.getByLabel('モデル', { exact: true }).selectOption('sonnet');
    await modal.getByLabel('エンジン', { exact: true }).focus();
    await modal.getByLabel('エンジン', { exact: true }).selectOption('codex');
    await expect(modal.getByLabel('エンジン', { exact: true })).toBeFocused();
    await expect(modal.getByLabel('モデル', { exact: true })).toHaveValue('');
    await expect(modal.getByLabel('役割', { exact: true })).toHaveValue('実装担当');
    await modal.getByLabel('エンジン', { exact: true }).selectOption('claude');
    await modal.getByLabel('モデル', { exact: true }).selectOption('__custom__');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.getByLabel('モデル名', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    // 不正なモデルは名前と同じ項目エラーになり、追加されない。
    await modal.getByLabel('モデル名', { exact: true }).fill('invalid model');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.getByText('モデル名の形式を確認してください。', { exact: true })).toBeVisible();
    await expect(modal.getByLabel('モデル名', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    expect(await win.evaluate(async () => (await window.VKIpc.invoke('resident-agents:read')).agents)).toHaveLength(0);
    await modal.getByLabel('モデル名', { exact: true }).fill('claude-sonnet-4-6');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.settings-msg')).toHaveText('保存しました。');
    await win.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await win.locator('.resident-open').click();
    await modal.locator('.resident-list button').filter({ hasText: 'Wada' }).click();
    await expect(modal.getByLabel('モデル名', { exact: true })).toHaveValue('claude-sonnet-4-6');
    // 知識なしでも保存でき、Tab は定義モーダルから抜けない。
    for (let i = 0; i < 18; i++) {
      await win.keyboard.press('Tab');
      expect(await win.evaluate(() => Boolean(document.activeElement.closest('.resident-modal')))).toBe(true);
    }
    await modal.getByRole('button', { name: '知識を追加', exact: true }).click();
    await modal.getByLabel('知識の名前', { exact: true }).fill('ルール');
    await modal.getByLabel('場所', { exact: true }).fill('/missing/resident-728');
    await modal.getByRole('button', { name: '知識を追加', exact: true }).click();
    await modal.locator('#knowledge-1-name').fill('追加ルール');
    await modal.locator('#knowledge-1-path').fill(running.tmpHome);
    await modal.locator('#knowledge-mode-1-true').check();
    // 行の余分を含めても、選択肢間は群と次のボタンの間隔より狭い。
    const spacing = await modal.locator('.resident-reading-mode').first().evaluate(mode => {
      const options = mode.querySelectorAll('.resident-reading-option');
      const a = options[0].getBoundingClientRect();
      const b = options[1].getBoundingClientRect();
      const next = mode.nextElementSibling.getBoundingClientRect();
      const labelStyle = getComputedStyle(options[1].querySelector('label'));
      const leading = (parseFloat(labelStyle.lineHeight) - parseFloat(labelStyle.fontSize)) / 2;
      return { within: b.top - a.bottom + leading * 2, between: next.top - b.bottom + leading };
    });
    console.log('resident spacing (visible-edge approximation px)', spacing);
    expect(spacing.within).toBeLessThan(spacing.between);
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.resident-warning')).toContainText('この場所は現在見つかりません');
    // 保存後の入力も現在の定義へ反映し、再起動して確認する。
    const correctedPath = running.tmpHome;
    await modal.locator('#knowledge-0-path').fill(correctedPath);
    await expect(modal.locator('.resident-list')).toContainText('未保存');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.resident-warning')).toHaveCount(0);
    await expect(modal.getByRole('button', { name: '保存', exact: true })).toBeFocused();
    await modal.getByRole('button', { name: '複製', exact: true }).click();
    await expect(modal.getByLabel('名前（必須）', { exact: true })).toHaveValue('Wada のコピー');
    await modal.getByLabel('名前（必須）', { exact: true }).fill(' wada ');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.settings-error')).toContainText('すでに使われています');
    await modal.getByLabel('名前（必須）', { exact: true }).fill('Copy');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('[role="status"]').last()).toContainText('保存しました');
    // 未保存の確認を各入口からキャンセルすると、元の操作へ戻る。
    await modal.getByLabel('ペルソナ', { exact: true }).fill('確認用');
    const original = modal.locator('.resident-list button').filter({ hasText: 'Wada' });
    for (const opener of [original, modal.getByRole('button', { name: '追加', exact: true }), modal.getByRole('button', { name: '複製', exact: true }), modal.getByRole('button', { name: '閉じる', exact: true }), modal.getByRole('button', { name: '削除', exact: true })]) {
      await opener.focus();
      await win.keyboard.press('Enter');
      await win.getByRole('button', { name: 'キャンセル', exact: true }).last().click();
      await expect(opener).toBeFocused();
    }
    // 保存・破棄のどちらで移動しても、新しい選択項目へ着地する。
    await original.focus();
    await win.keyboard.press('Enter');
    await win.getByRole('button', { name: '保存して移動', exact: true }).click();
    await expect(modal.locator('[aria-current="true"]')).toContainText('Wada');
    await expect(modal.locator('[aria-current="true"]')).toBeFocused();
    await modal.getByLabel('ペルソナ', { exact: true }).fill('破棄する変更');
    await modal.locator('.resident-list button').filter({ hasText: 'Copy' }).focus();
    await win.keyboard.press('Enter');
    // 変更の破棄も削除と同じ危険色で示す。
    await expect(win.getByRole('button', { name: '破棄して移動', exact: true })).toHaveClass('confirm-close-pane');
    await win.getByRole('button', { name: '破棄して移動', exact: true }).click();
    await expect(modal.locator('[aria-current="true"]')).toContainText('Copy');
    await expect(modal.locator('[aria-current="true"]')).toBeFocused();
    await modal.getByLabel('ペルソナ', { exact: true }).fill('丁寧');
    await win.keyboard.press('Escape');
    await expect(win.locator('.confirm-modal')).toBeVisible();
    await win.keyboard.press('Escape');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    const stored = fs.readFileSync(path.join(running.tmpHome, '.vk-terminals/resident-agents.json'), 'utf8');
    await closeApp(running); running = null;
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-restart-', seedHome: ({ configDir }) => fs.writeFileSync(path.join(configDir, 'resident-agents.json'), stored) });
    win = running.win;
    await open();
    await win.locator('.resident-list button').filter({ hasText: 'Copy' }).click();
    await expect(win.locator('.resident-list button').filter({ hasText: 'Copy' })).toBeFocused();
    await expect(win.locator('.resident-modal .settings-msg')).toHaveText('');
    await expect(win.locator('#knowledge-0-path')).toHaveValue(correctedPath);
    await expect(win.getByLabel('ペルソナ', { exact: true })).toHaveValue('丁寧');
    await expect(win.getByLabel('モデル名', { exact: true })).toHaveValue('claude-sonnet-4-6');
    await win.locator('.resident-modal').getByRole('button', { name: '削除', exact: true }).click();
    await expect(win.getByRole('button', { name: 'キャンセル', exact: true }).last()).toBeFocused();
    await expect(win.locator('#resident-confirm-title')).toHaveClass('confirm-title');
    await expect(win.locator('#resident-confirm-body')).toHaveClass('confirm-message');
    // 削除確認の末尾も「ん。」だけを次の行へ残さない。
    const endingLines = await win.locator('#resident-confirm-body').evaluate(element => {
      const text = element.firstChild;
      const start = text.textContent.indexOf('戻せません。');
      if (start < 0) throw new Error('削除確認の末尾がありません');
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, text.length);
      return range.getClientRects().length;
    });
    expect(endingLines).toBe(1);
    await expect(win.getByRole('button', { name: '削除する', exact: true })).toHaveCSS('background-color', 'rgb(218, 54, 51)');
    await expect(win.locator('.confirm-modal .confirm-cancel')).toHaveCSS('background-color', 'rgb(33, 38, 45)');
    await win.getByRole('button', { name: '削除する', exact: true }).click();
    await expect(win.locator('.resident-list button')).toHaveCount(1);
    await expect(win.locator('.resident-modal .settings-msg')).toHaveText('『Copy』を削除しました。');
    await win.keyboard.press('Escape');
    await expect(win.locator('.resident-modal')).toHaveCount(0);
  } finally { if (running) await closeApp(running); }
});

// @title 長い常駐エージェント名の折り返し
// @check 複製した未保存の名前と長いモデル名が一覧の列からはみ出さない。
test('長い名前とモデル名を持つ複製を一覧の列内で折り返す', async () => {
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-wrap-' });
    const win = running.win;
    await win.locator('#settings-btn').click();
    await win.locator('.resident-open').click();
    const modal = win.locator('.resident-modal');
    await modal.getByRole('button', { name: '追加', exact: true }).click();
    await win.getByRole('button', { name: 'ゼロから作る', exact: true }).click();
    await modal.getByLabel('名前（必須）', { exact: true }).fill('Wada Reviewer');
    await modal.getByLabel('モデル', { exact: true }).selectOption('__custom__');
    await modal.getByLabel('モデル名', { exact: true }).fill('claude-sonnet-4-6-20260101');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    // コピーを保存してから元を再度複製し、「のコピー 2」と未保存表示を生成する。
    await modal.getByRole('button', { name: '複製', exact: true }).click();
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await modal.locator('.resident-list button').first().click();
    await modal.getByRole('button', { name: '複製', exact: true }).click();
    const selected = modal.locator('.resident-list [aria-current="true"]');
    await expect(selected).toContainText('Wada Reviewer のコピー 2 ・未保存');
    await expect(selected).toContainText('claude-sonnet-4-6-20260101');
    // 枠だけ収まって文字がはみ出す場合も検出する。
    const bounds = await selected.evaluate(button => {
      const list = button.closest('.resident-list').getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(button.firstChild);
      return { right: rect.right, listRight: list.right, scrollWidth: button.scrollWidth, clientWidth: button.clientWidth, lines: range.getClientRects().length };
    });
    expect(bounds.right).toBeLessThanOrEqual(bounds.listRight);
    expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.clientWidth);
    expect(bounds.lines).toBeGreaterThan(1);
    await expect(selected).toHaveCSS('border-left-width', '4px');
    // 未保存行も選択を外しても文字の左端を動かさない。
    const textLeft = () => selected.evaluate(el => { const range = document.createRange(); range.selectNodeContents(el.firstChild); return range.getBoundingClientRect().left; });
    const left = await textLeft();
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await modal.locator('.resident-list button').first().click();
    const unselected = modal.locator('.resident-list button').last();
    await expect(unselected).toHaveCSS('border-left-width', '1px');
    const otherLeft = await unselected.evaluate(el => { const range = document.createRange(); range.selectNodeContents(el.firstChild); return range.getBoundingClientRect().left; });
    expect(otherLeft).toBe(left);
    await unselected.click();
    // マウスが行の上に残るとホバー色になるため、選択中の色を見る前に外す。
    await win.mouse.move(0, 0);
    await expect(selected).toHaveCSS('background-color', 'rgb(33, 38, 45)');
  } finally { if (running) await closeApp(running); }
});

// @title 複製時の保存・破棄の反映
// @check 保存済みの内容だけを複製し、破棄したペルソナを引き継がない。
for (const choice of ['破棄して移動', '保存して移動']) {
  test(`編集後の複製で「${choice}」を選ぶ`, async () => {
    let running;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-duplicate-' });
      const win = running.win;
      await win.locator('#settings-btn').click();
      await win.locator('.resident-open').click();
      const modal = win.locator('.resident-modal');
      await modal.getByRole('button', { name: '追加', exact: true }).click();
      await win.getByRole('button', { name: 'ゼロから作る', exact: true }).click();
      await modal.getByLabel('名前（必須）', { exact: true }).fill('複製元');
      await modal.getByLabel('ペルソナ', { exact: true }).fill('保存済み');
      await modal.getByRole('button', { name: '保存', exact: true }).click();
      await expect(modal.locator('.settings-msg')).toHaveText('保存しました。');
      // キーボードから複製しても、確認の選択に応じた内容とフォーカスになる。
      await modal.getByLabel('ペルソナ', { exact: true }).fill('編集した内容');
      await modal.getByRole('button', { name: '複製', exact: true }).focus();
      await win.keyboard.press('Enter');
      await win.getByRole('button', { name: choice, exact: true }).click();
      const expected = choice === '保存して移動' ? '編集した内容' : '保存済み';
      await expect(modal.getByLabel('名前（必須）', { exact: true })).toHaveValue('複製元 のコピー');
      await expect(modal.getByLabel('名前（必須）', { exact: true })).toBeFocused();
      await expect(modal.getByLabel('ペルソナ', { exact: true })).toHaveValue(expected);
      const stored = await win.evaluate(async () => (await window.VKIpc.invoke('resident-agents:read')).agents);
      expect(stored).toHaveLength(1);
      expect(stored[0].persona).toBe(expected);
    } finally { if (running) await closeApp(running); }
  });
}

// @title 未保存の新規定義を破棄したときの複製中止
// @check 複製を作らず通知し、先頭の定義または追加ボタンへフォーカスを戻す。
for (const hasSavedAgent of [false, true]) {
  test(`未保存の定義の複製を破棄する（保存済み定義${hasSavedAgent ? 'あり' : 'なし'}）`, async () => {
    let running;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-discard-new-' });
      const win = running.win;
      await win.locator('#settings-btn').click();
      await win.locator('.resident-open').click();
      const modal = win.locator('.resident-modal');
      const add = modal.getByRole('button', { name: '追加', exact: true });
      if (hasSavedAgent) {
        await add.click();
        await win.getByRole('button', { name: 'ゼロから作る', exact: true }).click();
        await modal.getByLabel('名前（必須）', { exact: true }).fill('保存済み定義');
        await modal.getByRole('button', { name: '保存', exact: true }).click();
        await expect(modal.locator('.settings-msg')).toHaveText('保存しました。');
      }
      // 新規定義は保存せず、その変更を破棄して複製を試みる。
      await add.click();
      await win.getByRole('button', { name: 'ゼロから作る', exact: true }).click();
      await modal.getByLabel('名前（必須）', { exact: true }).fill('破棄する新規定義');
      await modal.getByLabel('ペルソナ', { exact: true }).fill('破棄する内容');
      await modal.getByRole('button', { name: '複製', exact: true }).click();
      await win.getByRole('button', { name: '破棄して移動', exact: true }).click();
      await expect(modal.locator('.settings-msg')).toHaveText('保存していない定義を破棄したため、複製しませんでした。');
      await expect(modal.locator('.resident-list button')).toHaveCount(hasSavedAgent ? 1 : 0);
      if (hasSavedAgent) {
        await expect(modal.locator('.resident-list [aria-current="true"]')).toBeFocused();
        await expect(modal.getByLabel('名前（必須）', { exact: true })).toHaveValue('保存済み定義');
        await expect(modal.getByLabel('ペルソナ', { exact: true })).toHaveValue('');
      } else {
        await expect(add).toBeFocused();
        await expect(modal.locator('.resident-editor')).toBeEmpty();
      }
      expect(await win.evaluate(async () => (await window.VKIpc.invoke('resident-agents:read')).agents)).toHaveLength(hasSavedAgent ? 1 : 0);
    } finally { if (running) await closeApp(running); }
  });
}

// @title 常駐エージェントの定義への入口の位置（#731）
// @check 設定の「常駐エージェント（β）」の枠の中の最後（引き継ぐタイミングの項目と説明のあと）に入口が 1 つだけ出て、枠の外には出ず、押すと定義の画面が開く。
test('定義への入口は「常駐エージェント（β）」の枠の中の最後に 1 つだけ出る', async () => {
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-entry-place-' });
    const win = running.win;
    await win.locator('#settings-btn').click();
    await expect(win.locator('.resident-entry')).toHaveCount(1);
    const info = await win.evaluate(() => {
      const entry = document.querySelector('.resident-entry');
      const group = entry.closest('.settings-group');
      const row = group && [...group.querySelectorAll('.settings-row')].find(el => el.textContent.includes('新しい会話へ自動で引き継ぐタイミング'));
      const lastChild = group && group.lastElementChild === entry;
      return { inGroup: !!group, hasHandoff: !!row, lastChild, entryMargin: parseFloat(getComputedStyle(entry).marginTop) };
    });
    expect(info.inGroup).toBe(true);
    expect(info.hasHandoff).toBe(true);
    expect(info.lastChild).toBe(true);
    // 枠の中での上の間隔は、同じ枠の項目どうしの間隔（.settings-row の上の余白）に揃える。
    expect(info.entryMargin).toBe(14);
    await win.locator('.resident-open').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
  } finally { if (running) await closeApp(running); }
});

// @title モデル候補の選択と保存
// @check 実際のプルダウンで選んだモデルが再表示後も選択される。
test('プルダウンのモデルを保存して開き直す', async () => {
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-model-e2e-' });
    const win = running.win;
    await win.locator('#settings-btn').click();
    await win.locator('.resident-open').click();
    const modal = win.locator('.resident-modal');
    await modal.getByRole('button', { name: '追加', exact: true }).click();
    await win.getByRole('button', { name: 'ゼロから作る', exact: true }).click();
    await modal.getByLabel('名前（必須）', { exact: true }).fill('モデル選択');
    await modal.getByLabel('モデル', { exact: true }).selectOption('opus');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.settings-msg')).toHaveText('保存しました。');
    await win.keyboard.press('Escape');
    await win.locator('.resident-open').click();
    await expect(modal.getByLabel('モデル', { exact: true })).toHaveValue('opus');
    await expect(modal.getByLabel('モデル名', { exact: true })).toBeHidden();
  } finally {
    if (running) await closeApp(running);
  }
});

// @title テンプレート追加のキーボード導線と停止登録
// 実際のフォーカスの復帰と Esc の重なり順は Electron で確かめる。
// 停止・再開の操作は AI を起動する指定でだけ出るため、偽の CLI を置いて起動する。
test('テンプレート選択を Esc で閉じて操作元に戻り、選んだ1人を停止登録する', async () => {
  let running;
  try {
    running = await launchAppAndWait({
      port: await getFreePort(), prefix: 'resident-template-', launchAi: true, isolatedProfile: true, env: { SHELL: '/bin/zsh' },
      config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
      seedHome: home => seedResidents(home, []),
    });
    const { win, tmpHome } = running;
    await win.locator('#settings-btn').click();
    await win.locator('.resident-open').click();
    const modal = win.locator('.resident-modal');
    await modal.locator('.resident-add').focus();
    await win.keyboard.press('Enter');
    await win.getByRole('button', { name: 'テンプレートから選ぶ', exact: true }).click();
    const picker = win.locator('.resident-confirm');
    await expect(picker.getByRole('checkbox')).toHaveCount(4);
    await win.keyboard.press('Escape');
    await expect(modal).toBeVisible();
    await expect(modal.locator('.resident-add')).toBeFocused();
    await modal.locator('.resident-add').click();
    await win.getByRole('button', { name: 'テンプレートから選ぶ', exact: true }).click();
    for (const box of await picker.getByRole('checkbox').all()) await box.uncheck();
    await expect(picker.getByRole('button', { name: '追加する', exact: true })).toBeDisabled();
    await picker.getByRole('checkbox').first().check();
    await picker.getByRole('button', { name: '追加する', exact: true }).click();
    await expect(modal.locator('.settings-msg')).toContainText('1人追加しました');
    await expect(modal.locator('#resident-name')).toHaveValue('開発担当');
    await modal.locator('.resident-close').click();
    await win.keyboard.press('Escape');
    // 常駐の調停が停止状態を反映したあとでも、登録しただけでは CLI が一度も起動していない。
    await expect.poll(async () => (await win.evaluate(() => window.VKIpc.invoke('resident-agents:states'))).filter(state => state.stopped && state.status === 'stopped').length).toBe(1);
    const card = win.locator('.resident-card').filter({ has: win.locator('.resident-card-name', { hasText: '開発担当' }) });
    await expect(card.locator('.resident-card-status')).toContainText('停止中');
    const resume = card.getByRole('button', { name: '開発担当を再開', exact: true });
    await expect(resume).toBeVisible();
    expect(readLaunches(tmpHome)).toHaveLength(0);
    // 利用者が「再開」を押して、初めて起動する。
    await resume.click();
    await expect.poll(() => readLaunches(tmpHome).length, { timeout: 60000 }).toBe(1);
    await expect(card.getByRole('button', { name: '開発担当を停止', exact: true })).toBeVisible();
  } finally { if (running) await closeApp(running); }
});
