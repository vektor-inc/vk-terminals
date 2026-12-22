const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { setSidebarWidth } = require('./helpers/sidebar-width');

// #sidebar の生成後も初期ペインの描画が続くため、状態を上書きする前に完了を待つ。
async function waitForSidebarReady(win) {
  await win.waitForFunction(() => typeof initialRenderDone !== 'undefined' && initialRenderDone);
  await win.evaluate(async () => {
    await initAppSettled;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

test('起動・全体再描画では滑り込まず、メニューボタンの開閉ではアニメーションする', async () => {
  const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-launch-' });
  const { win } = context;
  try {
    // 再読み込み前に監視を仕込み、起動直後に始まる遷移も取り逃さない。
    await win.addInitScript(() => {
      window.sidebarTransitions = [];
      document.addEventListener('transitionrun', event => {
        if (event.target.id === 'sidebar') window.sidebarTransitions.push(event.propertyName);
      }, true);
    });
    await win.reload();
    await waitForSidebarReady(win);
    expect(await win.evaluate(() => window.sidebarTransitions)).toEqual([]);

    // サイドバーを組み直す経路も、開いた状態から描画を始める。
    await win.evaluate(() => {
      document.getElementById('sidebar').remove();
      addonWidgetViewController = null;
      render();
    });
    await waitForSidebarReady(win);
    expect(await win.evaluate(() => window.sidebarTransitions)).toEqual([]);

    // 利用者の閉じる・開く操作は両方とも transform の遷移を残す。
    for (const expanded of ['false', 'true']) {
      await win.evaluate(() => { window.sidebarTransitions = []; });
      await win.locator('#menu-btn').click();
      await expect(win.locator('#menu-btn')).toHaveAttribute('aria-expanded', expanded);
      await expect.poll(() => win.evaluate(() => window.sidebarTransitions)).toContain('transform');
      await win.evaluate(async () => {
        await Promise.all(document.getElementById('sidebar').getAnimations().map(animation => animation.finished));
      });
    }
  } finally { await closeApp(context); }
});

test('サイドバーの設定越え・非表示の飛び越し・端のフォーカスと再読み込み後の保持', async () => {
  const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-' });
  const { win } = context;
  try {
    await waitForSidebarReady(win);
    await win.evaluate(() => {
      localStorage.removeItem('vkt.sidebarOrder');
    });
    await win.reload();
    await waitForSidebarReady(win);
    await win.evaluate(() => {
      document.getElementById('task-list').hidden = false;
      document.getElementById('resident-agents').hidden = true;
      VKSidebarReorder.refresh();
    });
    const up = win.locator('#task-list [data-direction="-1"]');
    // 設定・ヘルプも並びの一要素として越える。
    const maxMoves = await win.locator('#sidebar-menu > *').count();
    let moves = 0;
    for (; moves < maxMoves && await up.getAttribute('aria-disabled') !== 'true'; moves++) await up.click();
    expect(moves).toBeGreaterThan(0);
    await expect(up).toBeFocused();
    await expect(up).toHaveAttribute('aria-disabled', 'true');
    await expect(up).not.toHaveAttribute('disabled');
    // Playwright の click は aria-disabled で待機するため、端でのハンドラーを直接確かめる。
    await up.dispatchEvent('click');
    await expect(up).toBeFocused();
    const first = () => win.evaluate(() => [...document.querySelector('#sidebar-menu').children].filter(node => node.querySelector('.sidebar-section-header') && !node.hidden)[0].id);
    expect(await first()).toBe('task-list');
    await win.reload();
    await waitForSidebarReady(win);
    await win.evaluate(() => { document.getElementById('task-list').hidden = false; VKSidebarReorder.refresh(); });
    expect(await first()).toBe('task-list');
  } finally { await closeApp(context); }
});

test('使用量2枚を固定領域内で交換し同じ矢印へフォーカスを残す', async () => {
  const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-usage-' });
  const { win } = context;
  try {
    await waitForSidebarReady(win);
    // 起動時の使用量取得がカードを隠し直す前に、取得と描画を済ませる。
    await win.evaluate(async () => {
      await refreshUsageAndBadge();
      for (const id of ['sidebar-usage', 'sidebar-codex-usage']) document.getElementById(id).hidden = false;
      VKSidebarReorder.refresh();
    });
    const down = win.locator('#sidebar-usage [data-direction="1"]');
    await down.click();
    await expect(down).toBeFocused();
    await expect(down).toHaveAttribute('aria-disabled', 'true');
    expect(await win.locator('#sidebar > .sidebar-usage').evaluateAll(nodes => nodes.map(node => node.id))).toEqual(['sidebar-codex-usage', 'sidebar-usage']);
  } finally { await closeApp(context); }
});

test('追加メニューとアドオンの再描画後も順序と矢印のフォーカスを保持する', async () => {
  const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-redraw-' });
  const { win } = context;
  try {
    await waitForSidebarReady(win);
    await win.evaluate(() => {
      sidebarMenuSections = [{ source: 'reorder-test', title: 'テストメニュー', items: [] }];
      renderSidebarMenu();
    });
    const menuDown = win.getByRole('button', { name: 'テストメニューを下へ移動', exact: true });
    await menuDown.click();
    const saved = await win.evaluate(() => localStorage.getItem('vkt.sidebarOrder'));
    expect(saved).not.toBeNull();
    await win.evaluate(() => renderSidebarMenu());
    await expect(menuDown).toBeFocused();
    expect(await win.evaluate(() => localStorage.getItem('vkt.sidebarOrder'))).toBe(saved);
    await win.evaluate(() => {
      window.reorderAddonEntries = [{ id: 'reorder-test', widget: { title: 'テストアドオン', cards: [], updatedAt: new Date().toISOString(), emptyText: '空' } }];
      window.reorderAddonView = createAddonWidgetView({ container: document.getElementById('addon-widget-lists'), header: createSidebarSectionHeader, isStale: () => false });
      window.reorderAddonView.update(window.reorderAddonEntries);
    });
    const up = win.getByRole('button', { name: 'テストアドオンを上へ移動', exact: true });
    await up.click();
    const before = await win.locator('#sidebar-menu > [id]').evaluateAll(nodes => nodes.map(node => node.id));
    await win.evaluate(() => window.reorderAddonView.update(window.reorderAddonEntries));
    await expect(up).toBeFocused();
    expect(await win.locator('#sidebar-menu > [id]').evaluateAll(nodes => nodes.map(node => node.id))).toEqual(before);
  } finally { await closeApp(context); }
});

test('既定順の再適用は対象外の入れ物を越えてDOMを移動しない', async () => {
  const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-default-' });
  const { win } = context;
  try {
    await waitForSidebarReady(win);
    await win.evaluate(() => localStorage.removeItem('vkt.sidebarOrder'));
    await win.reload();
    await waitForSidebarReady(win);
    const result = await win.evaluate(() => {
      const nav = document.getElementById('sidebar-menu');
      const observer = new MutationObserver(() => {});
      observer.observe(nav, { childList: true });
      VKSidebarReorder.refresh();
      VKSidebarReorder.refresh();
      const moves = observer.takeRecords().length;
      observer.disconnect();
      return {
        moves,
        previous: document.getElementById('sidebar-settings').previousElementSibling.className,
        first: [...nav.children].slice(0, 3).map(node => node.id || node.className),
        holder: document.getElementById('addon-widget-lists').parentElement === nav,
      };
    });
    expect(result).toEqual({ moves: 0, previous: 'sidebar-menu-inner', first: ['sidebar-config-read-error', 'sidebar-restart-required', 'sidebar-menu-inner'], holder: true });
  } finally { await closeApp(context); }
});

for (const kind of ['追加メニュー', 'アドオン']) {
  for (const [change, delta] of [['増加', 1], ['減少', -1], ['同数', 0]]) {
    test(`${kind}の件数が${change}の再描画後も格納ペインの表示位置を保持する`, async () => {
      const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-scroll-' });
      const { win } = context;
      // スクロール補正が描画に反映されるまで待つ。
      const waitForPaint = () => win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      try {
        await waitForSidebarReady(win);
        await win.evaluate(() => {
          sidebarMenuSections = Array.from({ length: 20 }, (_, i) => ({ source: 'scroll-test', title: `メニュー${i}`, items: [] }));
          renderSidebarMenu();
          window.scrollAddonEntries = Array.from({ length: 20 }, (_, i) => ({ id: `scroll-${i}`, widget: { title: `アドオン${i}`, cards: [], updatedAt: new Date().toISOString(), emptyText: '空' } }));
          window.scrollAddonView = createAddonWidgetView({ container: document.getElementById('addon-widget-lists'), header: createSidebarSectionHeader, isStale: () => false });
          window.scrollAddonView.update(window.scrollAddonEntries);
          // 格納ペインの先頭を表示し、その下にもスクロールできる余地を作る。
          document.getElementById('pane-stash').hidden = false;
          document.getElementById('pane-stash').style.minHeight = '1200px';
          document.activeElement?.blur();
        });
        await waitForPaint();
        await win.evaluate(() => {
          const nav = document.getElementById('sidebar-menu');
          nav.scrollTop += document.getElementById('pane-stash').getBoundingClientRect().top - nav.getBoundingClientRect().top - 40;
        });
        await waitForPaint();
        const stash = win.locator('#pane-stash');
        await expect(stash).toBeVisible();
        const before = await stash.evaluate(node => node.getBoundingClientRect().top);
        const viewport = await win.locator('#sidebar-menu').evaluate(node => {
          const rect = node.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, scrollTop: node.scrollTop };
        });
        expect(viewport.scrollTop).toBeGreaterThan(0);
        expect(before).toBeGreaterThan(viewport.top);
        expect(before).toBeLessThan(viewport.bottom);
        await win.evaluate(({ kind, delta }) => {
          if (kind === '追加メニュー') {
            sidebarMenuSections = Array.from({ length: 20 + delta * 8 }, (_, i) => ({ source: 'scroll-test', title: `メニュー${i}`, items: [] }));
            renderSidebarMenu();
          } else {
            const entries = Array.from({ length: 20 + delta * 3 }, (_, i) => ({ id: `scroll-${i}`, widget: { title: `アドオン${i}`, cards: [], updatedAt: new Date().toISOString(), emptyText: '空' } }));
            window.scrollAddonView.update(entries);
          }
        }, { kind, delta });
        await waitForPaint();
        await expect(stash).toBeVisible();
        expect(await stash.evaluate(node => node.getBoundingClientRect().top)).toBeCloseTo(before, 0);
      } finally { await closeApp(context); }
    });
  }
}

test('サイドバーを開くと先頭カードの矢印を飛ばして開閉ボタンへフォーカスする', async () => {
  const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-focus-' });
  const { win } = context;
  try {
    await waitForSidebarReady(win);
    await win.evaluate(() => {
      sidebarMenuSections = [{ source: 'focus-test', title: '先頭カード', items: [] }];
      renderSidebarMenu();
      setSidebarOpen(false, { focusFirst: false });
    });
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: true }));
    await expect(win.locator('[data-sidebar-menu-item="0"] .sidebar-section-toggle')).toBeFocused();
  } finally { await closeApp(context); }
});

// @title 狭いサイドバーの見出し省略と全文ツールチップ
// @check 240px・330px でも見出しは1行で、更新後の全文と操作ボタンの状態を保つ。
test('長いカード見出しを1行で省略し全文をtitleに残す', async () => {
  const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-label-' });
  const { win } = context;
  try {
    await waitForSidebarReady(win);
    await win.evaluate(() => {
      sidebarMenuSections = ['見出し付きの追加メニュー', 'ドキュメントと資料集', 'プロジェクト管理ツール'].map(title => ({ source: 'label-test', title, items: [] }));
      renderSidebarMenu();
      window.labelAddonView = createAddonWidgetView({ container: document.getElementById('addon-widget-lists'), header: createSidebarSectionHeader, isStale: () => false });
      window.labelAddonView.update([{ id: 'label-test', widget: { title: 'とても長いアドオンカードの見出しを省略表示して全文を確認する', cards: [], updatedAt: new Date().toISOString() } }]);
      VKSidebarReorder.refresh();
    });
    for (const width of [240, 330]) {
      const restoreWidth = await setSidebarWidth(win.locator('#sidebar'), width);
      try {
        // 各生成経路のラベルを調べ、文字列を折り返す上書きがないことも確かめる。
        const labels = win.locator('#sidebar .sidebar-section-label');
        for (const label of await labels.all()) {
          if (!(await label.isVisible())) continue;
          await expect(label).toHaveAttribute('title', /.+/);
          if (await label.evaluate(node => node.closest('.sidebar-help-entry') !== null)) continue;
          await expect(label).toHaveCSS('white-space', 'nowrap');
          await expect(label).toHaveCSS('text-overflow', 'ellipsis');
          expect(await label.evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(24);
        }
        const longLabel = win.locator('#addon-widget-label-test .sidebar-section-label');
        await expect(longLabel).toHaveAttribute('title', 'とても長いアドオンカードの見出しを省略表示して全文を確認する');
        expect(await longLabel.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);

        // 件数は別段にまとめ、見出しと操作群は幅・件数によらず同じ行に保つ。
        for (const counts of [['入力待ち 1'], ['入力待ち 1', '異常 1']]) {
          const layout = await win.evaluate(counts => {
            const section = document.getElementById('resident-agents');
            section.hidden = false;
            section.classList.add('collapsed');
            const summary = section.querySelector('.resident-agents-summary');
            summary.replaceChildren(...counts.map(text => {
              const item = document.createElement('span');
              item.className = 'resident-agents-summary-item';
              item.textContent = text;
              return item;
            }));
            const label = section.querySelector('.sidebar-section-label').getBoundingClientRect();
            const controls = section.querySelector('.sidebar-section-controls').getBoundingClientRect();
            return { sameRow: label.top < controls.bottom && controls.top < label.bottom };
          }, counts);
          expect(layout.sameRow).toBe(true);
        }
      } finally { await restoreWidth(); }
    }
    // 再描画でアドオンの見出しが変わったら title も更新する。
    await win.evaluate(() => window.labelAddonView.update([{ id: 'label-test', widget: { title: '更新したアドオンの見出し', cards: [], updatedAt: new Date().toISOString() } }]));
    await expect(win.locator('#addon-widget-label-test .sidebar-section-label')).toHaveAttribute('title', '更新したアドオンの見出し');

    // 有効な矢印だけ、開閉ボタンと同じ hover 表示にする。
    const header = win.locator('[data-sidebar-menu-item="0"]');
    const toggle = header.locator('.sidebar-section-toggle');
    const appearance = node => { const style = getComputedStyle(node); return [style.color, style.backgroundColor, style.borderRadius]; };
    await toggle.hover();
    await expect(toggle).toHaveCSS('color', 'rgb(230, 237, 243)');
    await expect(toggle).toHaveCSS('background-color', 'rgb(48, 54, 61)');
    const expected = await toggle.evaluate(appearance);
    const arrow = header.locator('[data-direction="1"]');
    await arrow.hover();
    expect(await arrow.evaluate(appearance)).toEqual(expected);
    const disabled = header.locator('[data-direction="-1"]');
    await expect(disabled).toHaveAttribute('aria-disabled', 'true');
    const before = await disabled.evaluate(appearance);
    await disabled.hover();
    expect(await disabled.evaluate(appearance)).toEqual(before);
  } finally { await closeApp(context); }
});

// @title 設定・ヘルプ自身の並べ替えと画面を開く領域
// @check 矢印は画面を開かず順序を保存し、カードの余白は画面を開く。
test('設定・ヘルプの移動と保持、カード全面クリック、見出しへのフォーカス', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-reorder-entry-'));
  fs.mkdirSync(path.join(root, 'guide'));
  fs.writeFileSync(path.join(root, 'help.html'), '<html><body>Help</body></html>');
  fs.writeFileSync(path.join(root, 'status.json'), '{}');
  const context = await launchAppAndWait({ isolatedProfile: true, port: await getFreePort(), prefix: 'vkt-reorder-entry-', entry: path.resolve(__dirname, '../fixtures/embeddedHelpLauncher.js'), env: { VK_TEST_HELP_ROOT: root } });
  const { win } = context;
  try {
    await waitForSidebarReady(win);
    for (const id of ['sidebar-settings', 'sidebar-help']) {
      const card = win.locator('#' + id);
      const header = card.locator(':scope > .sidebar-section-header');
      const down = card.locator('[data-direction="1"]');
      const before = await win.locator('#sidebar-menu > [id]').evaluateAll(nodes => nodes.map(node => node.id));
      await down.click();
      await expect(down).toBeFocused();
      await expect(win.locator('.settings-modal')).toHaveCount(0);
      const after = await win.locator('#sidebar-menu > [id]').evaluateAll(nodes => nodes.map(node => node.id));
      expect(after.indexOf(id)).toBeGreaterThan(before.indexOf(id));
      const saved = await win.evaluate(() => localStorage.getItem('vkt.sidebarOrder'));
      await win.reload();
      await waitForSidebarReady(win);
      expect(await win.evaluate(() => localStorage.getItem('vkt.sidebarOrder'))).toBe(saved);
      expect(await win.locator('#sidebar-menu > [id]').evaluateAll(nodes => nodes.map(node => node.id))).toEqual(after);

      // 実際のクリック判定とキーボード順は DOM 単体テストでは確認できない。
      await header.focus();
      await win.keyboard.press('Tab');
      await expect(card.locator('[data-direction="-1"]')).toBeFocused();
      await win.keyboard.press('Tab');
      await expect(down).toBeFocused();
      await card.click({ position: { x: 3, y: 3 } });
      await expect(win.locator('.settings-modal')).toBeVisible();
      await win.locator('.settings-close').click();
      await expect(header).toBeFocused();
      await header.click();
      await expect(win.locator('.settings-modal')).toBeVisible();
      await win.locator('.settings-close').click();
    }
    // 再読み込みで非表示に戻った比較用カードを、幅ごとの検証前に表示する。
    await win.evaluate(() => {
      document.getElementById('task-list').hidden = false;
      VKSidebarReorder.refresh();
    });
    for (const width of [240, 330]) {
      const restoreWidth = await setSidebarWidth(win.locator('#sidebar'), width);
      try {
        // 実画面の列位置は単体テストでは検証できないため、表示中の開閉ボタン付きカードと比べる。
        const referenceArrows = win.locator('#task-list .sidebar-reorder-controls');
        await expect(win.locator('#task-list')).toBeVisible();
        await expect(win.locator('#task-list .sidebar-section-toggle')).toBeVisible();
        await expect(referenceArrows).toBeVisible();
        const referenceLeft = await referenceArrows.evaluate(node => node.getBoundingClientRect().left);
        for (const id of ['sidebar-settings', 'sidebar-help']) {
          const arrows = win.locator('#' + id + ' > .sidebar-reorder-controls');
          await expect(arrows).toBeVisible();
          const arrowLeft = await arrows.evaluate(node => node.getBoundingClientRect().left);
          expect(Math.abs(arrowLeft - referenceLeft)).toBeLessThan(0.5);
          const layout = await win.locator('#' + id).evaluate(card => {
            const label = card.querySelector('.sidebar-section-label').getBoundingClientRect();
            const arrows = card.querySelector('.sidebar-reorder-controls').getBoundingClientRect();
            return { separated: label.right <= arrows.left, sameRow: label.top < arrows.bottom && arrows.top < label.bottom };
          });
          expect(layout).toEqual({ separated: true, sameRow: true });
        }
      } finally { await restoreWidth(); }
    }
  } finally { await closeApp(context); fs.rmSync(root, { recursive: true, force: true }); }
});
