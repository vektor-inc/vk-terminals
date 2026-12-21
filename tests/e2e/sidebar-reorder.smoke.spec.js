const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

test('サイドバーの設定越え・非表示の飛び越し・端のフォーカスと再読み込み後の保持', async () => {
  const context = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-reorder-' });
  const { win } = context;
  try {
    await win.evaluate(() => {
      localStorage.removeItem('vkt.sidebarOrder');
    });
    await win.reload();
    await win.waitForSelector('#task-list', { state: 'attached' });
    await win.evaluate(() => {
      document.getElementById('task-list').hidden = false;
      document.getElementById('resident-agents').hidden = true;
      VKSidebarReorder.refresh();
    });
    const up = win.locator('#task-list [data-direction="-1"]');
    // 設定・ヘルプは矢印がなくても並びの一要素として越える。
    while (await up.getAttribute('aria-disabled') !== 'true') await up.click();
    await expect(up).toBeFocused();
    await expect(up).toHaveAttribute('aria-disabled', 'true');
    await expect(up).not.toHaveAttribute('disabled');
    await up.click();
    await expect(up).toBeFocused();
    const first = () => win.evaluate(() => [...document.querySelector('#sidebar-menu').children].filter(node => node.querySelector('.sidebar-section-header') && !node.hidden)[0].id);
    expect(await first()).toBe('task-list');
    await win.reload();
    await win.waitForSelector('#task-list', { state: 'attached' });
    await win.evaluate(() => { document.getElementById('task-list').hidden = false; VKSidebarReorder.refresh(); });
    expect(await first()).toBe('task-list');
  } finally { await closeApp(context); }
});

test('使用量2枚を固定領域内で交換し同じ矢印へフォーカスを残す', async () => {
  const context = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-reorder-usage-' });
  const { win } = context;
  try {
    await win.evaluate(() => {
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
  const context = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-reorder-redraw-' });
  const { win } = context;
  try {
    await win.evaluate(() => {
      sidebarMenuSections = [{ source: 'reorder-test', title: 'テストメニュー', items: [] }];
      renderSidebarMenu();
    });
    const menuDown = win.getByRole('button', { name: 'テストメニューを下へ移動', exact: true });
    await menuDown.click();
    const saved = await win.evaluate(() => localStorage.getItem('vkt.sidebarOrder'));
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
  const context = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-reorder-default-' });
  const { win } = context;
  try {
    await win.evaluate(() => localStorage.removeItem('vkt.sidebarOrder'));
    await win.reload();
    await win.waitForSelector('#task-list', { state: 'attached' });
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
  test(`${kind}の再描画後も下へスクロールした位置を保持する`, async () => {
    const context = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-reorder-scroll-' });
    const { win } = context;
    try {
      await win.evaluate(() => {
        sidebarMenuSections = Array.from({ length: 20 }, (_, i) => ({ source: 'scroll-test', title: `メニュー${i}`, items: [] }));
        renderSidebarMenu();
        window.scrollAddonEntries = Array.from({ length: 20 }, (_, i) => ({ id: `scroll-${i}`, widget: { title: `アドオン${i}`, cards: [], updatedAt: new Date().toISOString(), emptyText: '空' } }));
        window.scrollAddonView = createAddonWidgetView({ container: document.getElementById('addon-widget-lists'), header: createSidebarSectionHeader, isStale: () => false });
        window.scrollAddonView.update(window.scrollAddonEntries);
      });
      // 途中のレイアウト計算で補正が起きる、十分に下の位置から再描画する。
      const before = await win.evaluate(() => { const nav = document.getElementById('sidebar-menu'); nav.scrollTop = 900; return nav.scrollTop; });
      expect(before).toBe(900);
      await win.evaluate(kind => {
        if (kind === '追加メニュー') renderSidebarMenu();
        else window.scrollAddonView.update(window.scrollAddonEntries);
      }, kind);
      await expect.poll(() => win.locator('#sidebar-menu').evaluate(nav => nav.scrollTop)).toBe(before);
    } finally { await closeApp(context); }
  });
}

test('サイドバーを開くと先頭カードの矢印を飛ばして開閉ボタンへフォーカスする', async () => {
  const context = await launchAppAndWait({ port: await getFreePort(), prefix: 'vkt-reorder-focus-' });
  const { win } = context;
  try {
    await win.evaluate(() => {
      sidebarMenuSections = [{ source: 'focus-test', title: '先頭カード', items: [] }];
      renderSidebarMenu();
      setSidebarOpen(false, { focusFirst: false });
    });
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: true }));
    await expect(win.locator('[data-sidebar-menu-item="0"] .sidebar-section-toggle')).toBeFocused();
  } finally { await closeApp(context); }
});
