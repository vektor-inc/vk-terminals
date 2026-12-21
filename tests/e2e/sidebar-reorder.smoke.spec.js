const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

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
    // 設定・ヘルプは矢印がなくても並びの一要素として越える。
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
