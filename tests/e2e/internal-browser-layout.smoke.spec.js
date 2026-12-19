'use strict';
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

// 実アプリの設定・PTYを使わず、実CSSと開閉・レイアウト関数をDOMへ載せる。
test.beforeEach(async ({ page }) => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../renderer/app.js'), 'utf8');
  const toolbar = source.match(/internalBrowserSidebar.innerHTML = `([^`]+)`;/)[1];
  const functions = [
    'syncInternalBrowserLayout', 'syncSidebarInert', 'syncInternalBrowserWideToggle', 'setInternalBrowserOpen', 'focusInternalBrowserToolbar', 'setSidebarOpen',
    'setInternalBrowserHomeNotice',
    // 空の新規タブの案内（issue #644）。
    'syncInternalBrowserEmptyView', 'hideInternalBrowserContent',
    // トーストは実装と実 CSS のまま載せ、全面表示でのページ領域との関係を確かめる。
    'internalBrowserToastReserve', 'ensureExternalUrlToast', 'showExternalUrlOpenFailedToast', 'hideExternalUrlToast',
    'clearExternalUrlToastTimer', 'externalUrlToastShouldHoldOpen', 'reconsiderExternalUrlToastTimer',
    'setExternalUrlToastMessage', 'syncExternalUrlToastMessageTabStop',
    'setExternalUrlToastInteractive', 'showGenericToast',
    'renderEmptyGrid', 'openAddonPaneConfirmDialog',
  ].map(name => source.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))[0]).join('\n');
  const focusTraps = source.match(/const focusTraps = createFocusTrapStack\(document, count => \{[\s\S]*?\n\}\);/)[0];
  const downloadNotices = source.slice(source.indexOf('const internalBrowserDownloadNotices = new Map();'), source.indexOf('// ─── タブ（issue #644）'));
  await page.setViewportSize({ width: 600, height: 800 });
  await page.setContent(`<!doctype html><html lang="ja"><button id="menu-btn">メニュー</button><button id="internal-browser-toggle">ブラウザ</button>
    <div id="root"><aside id="sidebar" class="sidebar" style="--vktm-sidebar-width:300px"><button id="left-item">項目</button></aside>
    <main class="grid"><button id="terminal">ターミナル</button></main>
    <aside id="internal-browser-sidebar" class="internal-browser-sidebar" hidden>${toolbar}</aside></div>`);
  await page.addStyleTag({ path: path.resolve(__dirname, '../../renderer/shared.css') });
  await page.addStyleTag({ path: path.resolve(__dirname, '../../renderer/style.css') });
  await page.addScriptTag({ path: path.resolve(__dirname, '../../utils/internalBrowserLayout.js') });
  await page.addScriptTag({ path: path.resolve(__dirname, '../../renderer/focusTrap.js') });
  await page.addScriptTag({ content: `
    const internalBrowserSidebar = document.getElementById('internal-browser-sidebar');
    let internalBrowserOpen = false, internalBrowserHasPage = false, sidebarOpen = false;
    // 左サイドバーを閉じるときのフォーカスの行き先（常駐ペインの表示中はそのペイン）。この spec では常駐ペインを使わない。
    let paneFocusMode = null; let sidebarFocusSettledOnClose = false; const terminals = {}; const focusPane = () => {}; const isFocusLost = () => !document.activeElement || document.activeElement === document.body;
    let internalBrowserPendingUrl = '', internalBrowserEmptyHomeGeneration = 0, internalBrowserHomeRequestGeneration = 0;
    // ペインの格納・復元を省いたレイアウト用の広く表示。
    let internalBrowserWide = null;
    const exitInternalBrowserWide = () => { internalBrowserWide = null; };
    // レイアウト切り替えのアニメーション（issue #629）はこの spec では使わない。
    let layoutTransition = null;
    const cancelLayoutTransition = () => {};
    let sidebarTransitionCleanup = null, previousInternalBrowserLayout = null;
    let preferredInternalBrowserWidth = 520, displayedInternalBrowserWidth = 0;
    let internalBrowserOverlayFocusOrigin = null;
    let externalUrlToastLayerEl = null, externalUrlToastEl = null, externalUrlToastDismissTimer = null;
    let externalUrlToastCopyUrl = '', externalUrlToastHovered = false, externalUrlToastFocusWithin = false;
    // 自動消去の経路を待ち時間なしで通すため、実装の 5 秒だけ短くする。
    let EXTERNAL_URL_TOAST_AUTO_DISMISS_MS = 300;
    const EXTERNAL_URL_TOAST_FAILED_MESSAGE = 'ブラウザを開けませんでした';
    const EXTERNAL_URL_TOAST_COPY_LABEL = 'URLをコピー';
    const EXTERNAL_URL_TOAST_COPY_ARIA_LABEL = '開けなかったURLをコピー';
    let copiedUrl = '';
    let tree = null, addPaneClicks = 0, addonPaneConfirmOpen = false;
    const holderPaneCreationWarning = '', focusedPaneId = null, newPaneStartupDir = null;
    const newPaneAutoLaunchClaude = false;
    const withInheritedEngine = options => options;
    const addPane = () => { addPaneClicks++; };
    const addonWidgetViewController = null;
    const escapeLayers = { register: () => () => {} };
    const VKClipboard = { writeText: async url => { copiedUrl = url; return true; } };
    const setupPanel = null;
    const gridDims = () => ({ cols: 1 });
    const getSidebarWidth = () => 300;
    const ensureSidebar = () => document.getElementById('sidebar');
    const focusFirstSidebarItem = () => document.getElementById('left-item').focus();
    const fitAll = () => {};
    const debouncedFitAll = () => {};
    const isReducedMotion = () => false;
    // main へ送ったページ領域を記録し、実際の配置と突き合わせる。
    const sentBounds = [];
    let showDownloadSucceeds = false;
    const VKIpc = {
      send(channel, payload) { if (channel === 'internal-browser:bounds') sentBounds.push(payload); },
      // 空の新規タブの「ホームを開く」は、ホームが無い扱いにする。
      invoke: async channel => channel === 'internal-browser:show-download' && showDownloadSucceeds,
      on(channel, callback) { if (channel === 'internal-browser:download') window.notifyDownload = callback; },
    };
    const { createFocusTrapStack } = VKFocusTrap;
    ${focusTraps}
    ${functions}
    ${downloadNotices}
    document.getElementById('menu-btn').onclick = () => setSidebarOpen(!sidebarOpen);
    document.getElementById('internal-browser-toggle').onclick = () => setInternalBrowserOpen(!internalBrowserOpen);
    window.addEventListener('resize', syncInternalBrowserLayout);
  ` });
});

async function terminalWidth(page, minimum = 320) {
  await expect.poll(() => page.locator('.grid').evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(minimum);
}

test('600pxで左右を切り替えても中央320pxとURL・検索の伝達性を確保する', async ({ page }) => {
  await page.getByRole('button', { name: 'メニュー', exact: true }).click();
  await expect(page.locator('#left-item')).toBeFocused();
  await page.getByRole('button', { name: 'ブラウザ', exact: true }).click();
  await expect(page.locator('#menu-btn')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#root')).not.toHaveClass(/sidebar-open/);
  await terminalWidth(page);
  const address = page.getByRole('textbox', { name: 'URL または検索語を入力' });
  await expect(address).toBeFocused();
  await expect(address).toHaveAttribute('placeholder', 'URL / 検索');
  // 文字幅を実フォントで測り、placeholderが欄の内幅に収まることを保証する。
  expect(await address.evaluate(el => {
    const style = getComputedStyle(el);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    context.font = style.font;
    return context.measureText(el.placeholder).width <= el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  })).toBe(true);
  await address.fill('入力途中 example.com');
  await address.evaluate(el => el.setSelectionRange(2, 5));
  // DOMを再生成せず、入力と選択範囲を維持して相互に開閉する。
  await page.evaluate(() => setSidebarOpen(true));
  await expect(page.locator('#internal-browser-sidebar')).toBeHidden();
  await expect(page.locator('#internal-browser-toggle')).toBeFocused();
  await page.evaluate(() => setInternalBrowserOpen(true));
  await terminalWidth(page);
  await expect(address).toHaveValue('入力途中 example.com');
  expect(await address.evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([2, 5]);
  await page.locator('#terminal').click();
  await expect(page.locator('#terminal')).toBeFocused();
});

// 対象: ホーム追加後も、横並びの下限でナビゲーション操作とアドレス欄を使える。
test('ブラウザ幅240pxでホームとアドレス欄が操作列に収まる', async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 800 });
  await page.evaluate(() => setInternalBrowserOpen(true));
  const toolbar = page.locator('.internal-browser-toolbar');
  const home = toolbar.getByRole('button', { name: 'ホーム', exact: true });
  const address = toolbar.getByRole('textbox', { name: 'URL または検索語を入力' });
  const close = toolbar.getByRole('button', { name: 'アプリ内ブラウザを閉じる', exact: true });
  await expect(home).toHaveAttribute('title', 'ホーム');
  await expect(address).toHaveAttribute('placeholder', 'URL');
  const addressBox = await address.boundingBox();
  expect(addressBox.width).toBeGreaterThanOrEqual(24);
  const closeBox = await close.boundingBox();
  expect(closeBox.x + closeBox.width).toBeLessThanOrEqual(560);
  await page.keyboard.press('Shift+Tab');
  await expect(home).toBeFocused();
});

// 対象: 最小幅で案内の文言・ボタン・キーボードフォーカスが案内領域に収まる。
test('ブラウザ幅240pxでホーム未設定案内のボタンが同じ幅で縦に収まる', async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 800 });
  await page.evaluate(() => { setInternalBrowserOpen(true); setInternalBrowserHomeNotice(true); });
  await expect(page.locator('#internal-browser-sidebar')).toHaveCSS('width', '240px');
  const notice = page.locator('.internal-browser-home-notice');
  await expect(notice.getByRole('status')).toHaveText('ホームページが設定されていません。');
  const homeError = notice.getByRole('alert');
  await expect(homeError).toHaveAttribute('aria-live', 'assertive');
  await expect(homeError).toBeEmpty();
  const configure = notice.getByRole('button', { name: 'ホームページ URL を設定' });
  const dismiss = notice.getByRole('button', { name: '案内を閉じる' });
  const first = await configure.boundingBox();
  const second = await dismiss.boundingBox();
  expect(second.x).toBe(first.x);
  expect(second.width).toBe(first.width);
  expect(second.y).toBeGreaterThan(first.y + first.height);

  // 実 CSS のリングを出し、文字と外向きのリングを含めて境界を測る。
  await configure.focus();
  await page.keyboard.press('Tab');
  await expect(dismiss).toBeFocused();
  await expectNoticeButtonFits(dismiss);
  await page.keyboard.press('Shift+Tab');
  await expect(configure).toBeFocused();
  await expectNoticeButtonFits(configure);
});

async function expectNoticeButtonFits(button) {
  expect(await button.evaluate((el) => {
    const style = getComputedStyle(el);
    const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    const box = el.getBoundingClientRect();
    const notice = el.closest('.internal-browser-home-notice').getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(el);
    const label = text.getBoundingClientRect();
    return style.outlineStyle !== 'none' && ring > 0
      && box.left - ring >= notice.left && box.right + ring <= notice.right
      && box.top - ring >= notice.top && box.bottom + ring <= notice.bottom
      && label.left >= box.left && label.right <= box.right
      && label.top >= box.top && label.bottom <= box.bottom;
  })).toBe(true);
}

test('1280pxの横並びと保存幅を維持し、縮小時は左側を閉じてフォーカスを戻す', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => { setSidebarOpen(true); setInternalBrowserOpen(true, { focus: 'preserve' }); });
  await expect(page.locator('#left-item')).toBeFocused();
  await expect(page.locator('#root')).toHaveClass(/sidebar-open/);
  await expect(page.locator('#internal-browser-sidebar')).toHaveCSS('width', '520px');
  await terminalWidth(page, 460);
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(page.locator('#menu-btn')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#menu-btn')).toBeFocused();
  await terminalWidth(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator('#internal-browser-sidebar')).toHaveCSS('width', '520px');
  await expect(page.locator('.internal-browser-url')).toHaveAttribute('placeholder', 'URL または検索語');
  await page.evaluate(() => setSidebarOpen(true));
  await expect(page.locator('#internal-browser-sidebar')).toBeVisible();
  await terminalWidth(page, 460);
});

// 送信済みのページ領域が、いま描画されているページ領域と一致するかを返す。
function sentBoundsMatchPage(page) {
  return page.evaluate(() => {
    const rect = document.querySelector('.internal-browser-page').getBoundingClientRect();
    const sent = sentBounds.at(-1);
    return ['x', 'y', 'width', 'height'].every(key => sent[key] === rect[key]);
  });
}

test('500pxの全面表示ではトーストを読める幅で出し、表示中だけページ領域を詰める', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.evaluate(() => setInternalBrowserOpen(true));
  await expect(page.locator('#root')).toHaveClass(/internal-browser-overlay/);
  // トーストは画面全体の幅を使えるため、語句の折り返し保護（nowrap）を外さない。
  await expect(page.locator('#root')).not.toHaveClass(/toast-phrase-wrap/);
  const pageArea = page.locator('.internal-browser-page');
  const fullHeight = (await pageArea.boundingBox()).height;

  await page.evaluate(() => showExternalUrlOpenFailedToast('https://example.com/'));
  const toast = page.locator('.vk-toast');
  await expect(toast).toBeVisible();
  // 本文とボタンが画面内に収まり、横並び用の左寄せ（幅 0）を持ち込まない。
  const toastBox = await toast.boundingBox();
  expect(await toast.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(toastBox.x).toBeGreaterThanOrEqual(16);
  expect(toastBox.x + toastBox.width).toBeLessThanOrEqual(500 - 16);
  await expect(toast.getByText('ブラウザを開けませんでした')).toBeVisible();
  await expect(toast.getByRole('button', { name: '開けなかったURLをコピー' })).toBeVisible();
  // ページ（WebContentsView）はトーストの上で終わり、その領域を main へ送っている。
  await expect.poll(async () => {
    const box = await pageArea.boundingBox();
    return box.y + box.height;
  }).toBeLessThanOrEqual(toastBox.y - 16);
  await expect.poll(() => sentBoundsMatchPage(page)).toBe(true);

  // 本文の差し替えで高さが変わっても追従し、長文は通知層の中でスクロールする。
  await page.evaluate(() => setExternalUrlToastMessage('長い案内文。'.repeat(30)));
  await expect.poll(async () => (await toast.boundingBox()).height).toBeGreaterThan(toastBox.height);
  await expect.poll(async () => {
    const [box, layer] = [await pageArea.boundingBox(), await page.locator('.vk-toast-layer').boundingBox()];
    return layer.y - (box.y + box.height);
  }).toBeGreaterThanOrEqual(16);
  await expect.poll(() => sentBoundsMatchPage(page)).toBe(true);

  // 自動消去のあとは余白を残さず、ページ領域を元の高さへ戻す。
  await expect(toast).toBeHidden();
  await expect.poll(async () => (await pageArea.boundingBox()).height).toBe(fullHeight);
  await expect.poll(() => sentBoundsMatchPage(page)).toBe(true);
});

test('600pxで積まれた通知は広く表示・重ね表示のページ高さを残して層内でスクロールする', async ({ page }) => {
  await page.evaluate(() => {
    setInternalBrowserOpen(true);
    internalBrowserWide = true;
    ensureExternalUrlToast();
    for (let index = 0; index < 6; index++) {
      const notice = document.createElement('div');
      notice.className = 'vk-toast vk-toast--interactive vk-download-notice';
      notice.innerHTML = `<p class="vk-toast-message">${'長いファイル名'.repeat(12)}-${index} をダウンロードしました。</p><button>Finder で表示</button>`;
      externalUrlToastLayerEl.appendChild(notice);
    }
    syncInternalBrowserLayout();
  });
  const measure = () => page.evaluate(() => {
    const sidebar = document.getElementById('internal-browser-sidebar').getBoundingClientRect();
    const pageArea = document.querySelector('.internal-browser-page').getBoundingClientRect();
    const layer = document.querySelector('.vk-toast-layer');
    const layerBox = layer.getBoundingClientRect();
    return {
      pageHeight: pageArea.height,
      availableHeight: sidebar.bottom - pageArea.top,
      pageBottom: pageArea.bottom,
      layerTop: layerBox.top,
      layerHeight: layerBox.height,
      layerMaxHeight: parseFloat(layer.style.maxHeight),
      scrollHeight: layer.scrollHeight,
      clientHeight: layer.clientHeight,
      scrollTop: layer.scrollTop,
    };
  });
  for (const mode of ['wide', 'overlay']) {
    if (mode === 'overlay') {
      await page.evaluate(() => {
        internalBrowserWide = false;
        document.getElementById('root').style.width = '500px';
        syncInternalBrowserLayout();
      });
      await expect(page.locator('#root')).toHaveClass(/internal-browser-overlay/);
    } else {
      await expect(page.locator('#root')).toHaveClass(/internal-browser-wide/);
    }
    await expect.poll(async () => (await measure()).scrollHeight > (await measure()).clientHeight).toBe(true);
    await expect(page.locator('.vk-toast-layer')).toHaveClass(/vk-toast-layer--scrollable/);
    expect(await page.locator('.vk-toast-layer').evaluate(layer => getComputedStyle(layer).pointerEvents)).toBe('auto');
    const state = await measure();
    expect(state.pageHeight).toBeGreaterThanOrEqual(Math.min(state.availableHeight, Math.max(160, Math.ceil(state.availableHeight * 0.4))) - 1);
    expect(state.layerHeight).toBeLessThanOrEqual(state.layerMaxHeight + 1);
    expect(state.pageBottom).toBeLessThanOrEqual(state.layerTop - 15);
    await page.locator('.vk-toast-layer').evaluate(layer => { layer.scrollTop = layer.scrollHeight; });
    expect((await measure()).scrollTop).toBeGreaterThan(0);
    await expect.poll(() => sentBoundsMatchPage(page)).toBe(true);
  }
});

test('横並びの通知層は画面の一部に収まり、古い通知へスクロールできる', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 650 });
  await page.evaluate(() => {
    setInternalBrowserOpen(true);
    for (let id = 1; id <= 6; id++) window.notifyDownload({ status: 'completed', filename: `file-${id}.txt`, id });
  });
  const layer = page.locator('.vk-toast-layer');
  await expect(page.locator('#root')).not.toHaveClass(/internal-browser-toast-corner/);
  await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
  expect(await layer.evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(650 * 0.45 + 1);
  expect(await layer.evaluate(el => getComputedStyle(el).pointerEvents)).toBe('auto');
  await layer.evaluate(el => { el.scrollTop = 0; });
  await expect(page.locator('.vk-download-notice').first()).toBeVisible();
  await layer.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await layer.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.evaluate(() => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    document.body.append(overlay);
    syncInternalBrowserLayout();
  });
  await expect(layer).not.toHaveClass(/vk-toast-layer--scrollable/);
  expect(await layer.evaluate(el => el.style.maxHeight)).toBe('');
  await page.evaluate(() => { document.querySelector('.confirm-overlay').remove(); syncInternalBrowserLayout(); });
  await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
  await page.evaluate(() => setInternalBrowserOpen(false));
  await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
  expect(await layer.evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(650 * 0.6 + 1);
  await layer.evaluate(el => { el.scrollTop = 0; });
  await layer.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await layer.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
});

test('Finder の失敗と再試行は全面表示・広く表示の予約を更新し、閉じた後も通知を操作できる', async ({ page }) => {
  await page.evaluate(() => {
    setInternalBrowserOpen(true);
    window.notifyDownload({ status: 'completed', filename: 'very-long-download-name.txt', id: 1 });
    window.notifyDownload({ status: 'completed', filename: 'other.txt', id: 2 });
  });
  const notice = page.locator('.vk-download-notice').first();
  const other = page.locator('.vk-download-notice').last();
  const finder = notice.getByRole('button', { name: 'Finder で表示' });
  for (const mode of ['overlay', 'wide']) {
    await page.evaluate(currentMode => {
      internalBrowserWide = currentMode === 'wide';
      document.getElementById('root').style.width = currentMode === 'overlay' ? '500px' : '800px';
      syncInternalBrowserLayout();
    }, mode);
    await finder.focus();
    const completedHeight = (await notice.boundingBox()).height;
    await finder.click();
    await expect(notice).toContainText('Finder で表示できませんでした');
    expect((await notice.boundingBox()).height).toBeGreaterThan(completedHeight);
    await expect.poll(() => sentBoundsMatchPage(page)).toBe(true);
    const pageBox = await page.locator('.internal-browser-page').boundingBox();
    const layerBox = await page.locator('.vk-toast-layer').boundingBox();
    expect(pageBox.y + pageBox.height).toBeLessThanOrEqual(layerBox.y - 15);
    await expect(finder).toBeFocused();
    await expect(other).toContainText('other.txt をダウンロードしました。');
    await page.evaluate(() => { showDownloadSucceeds = true; });
    await finder.click();
    await expect(notice).toContainText('very-long-download-name.txt をダウンロードしました。');
    expect((await notice.boundingBox()).height).toBe(completedHeight);
    await expect(notice).toHaveAttribute('aria-live', 'polite');
    await expect.poll(() => sentBoundsMatchPage(page)).toBe(true);
    await page.evaluate(() => { showDownloadSucceeds = false; });
  }
  await page.evaluate(() => { setInternalBrowserOpen(false); window.notifyDownload({ status: 'session-closed' }); });
  await expect(page.locator('#internal-browser-sidebar')).toBeHidden();
  await expect(page.locator('#root')).not.toHaveClass(/internal-browser-wide/);
  await expect(page.locator('#root')).not.toHaveClass(/internal-browser-toast-corner/);
  await finder.click();
  await expect(notice).toContainText('Finder で表示できませんでした');
  await expect(finder).toBeVisible();
});

test('集約された削除失敗と Finder の失敗を同じ通知で読み上げる', async ({ page }) => {
  await page.evaluate(() => {
    setInternalBrowserOpen(true);
    window.notifyDownload({ status: 'failed', filename: 'first.txt', cleanupFailed: true });
    window.notifyDownload({ status: 'failed', filename: 'second.txt', cleanupFailed: true });
    window.notifyDownload({ status: 'completed', filename: 'saved.txt', id: 1 });
  });
  const notices = page.locator('.vk-download-notice');
  await expect(notices).toHaveCount(2);
  await expect(notices.first()).toContainText('2件');
  await expect(notices.first()).toContainText('すべて確認してください');
  await page.evaluate(() => setInternalBrowserOpen(false));
  const completed = notices.last();
  await completed.getByRole('button', { name: 'Finder で表示' }).click();
  await expect(completed).toContainText('Finder で表示できませんでした');
  await expect(completed).toContainText('もう一度お試しください');
  await expect(completed).toHaveAttribute('aria-live', 'polite');
  await expect(completed.getByRole('button', { name: 'Finder で表示' })).toBeVisible();
});

test('通知更新中のモーダルを閉じると予約を戻し、最小画面でも最新通知を見せる', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 400 });
  await page.evaluate(() => {
    // 600px の実寸でページと通知を上下に配置する。
    internalBrowserWide = true;
    internalBrowserHasPage = true;
    setInternalBrowserOpen(true);
    for (let id = 1; id <= 6; id++) window.notifyDownload({ status: 'completed', filename: `${id}.txt`, id });
  });
  const layer = page.locator('.vk-toast-layer');
  const pageArea = page.locator('.internal-browser-page');
  const latest = page.locator('.vk-download-notice').last();
  await expect(page.locator('#root')).toHaveClass(/internal-browser-toast-corner/);
  await expect.poll(() => layer.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await expect(latest).toBeInViewport({ ratio: 0.99 });
  await page.evaluate(() => {
    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay';
    overlay.innerHTML = '<div role="dialog"><button>閉じる</button></div>';
    document.body.append(overlay);
    window.releaseTestModal = focusTraps.activate(overlay.querySelector('[role=dialog]'));
    window.notifyDownload({ status: 'failed', filename: 'bad.txt' });
  });
  await expect.poll(() => layer.evaluate(el => el.style.maxHeight)).toBe('');
  await expect(latest).toHaveAttribute('aria-live', 'polite');
  await expect(latest).toMatchAriaSnapshot(`
    - status:
      - paragraph: bad.txt のダウンロードに失敗しました。
  `);
  await expect(latest).not.toBeInViewport();
  await page.evaluate(() => { window.releaseTestModal(); document.querySelector('.settings-overlay').remove(); });
  await expect.poll(() => layer.evaluate(el => el.style.maxHeight !== '')).toBe(true);
  await expect.poll(() => sentBoundsMatchPage(page)).toBe(true);
  const [pageBox, layerBox] = [await pageArea.boundingBox(), await layer.boundingBox()];
  expect(pageBox.height).toBeGreaterThan(0);
  expect(pageBox.y + pageBox.height).toBeLessThanOrEqual(layerBox.y - 15);
  await expect(latest).toBeInViewport({ ratio: 0.99 });
  await latest.getByRole('button', { name: '閉じる' }).click();
  await expect(page.locator('.vk-download-notice')).toHaveCount(6);
});

test('ブラウザを閉じた状態で設定・確認モーダルを開くと通知層の制限が外れ、閉じると戻る', async ({ page }) => {
  await page.evaluate(() => {
    setInternalBrowserOpen(true);
    for (let id = 1; id <= 10; id++) window.notifyDownload({ status: 'completed', filename: `file-${id}.txt`, id });
    setInternalBrowserOpen(false);
  });
  await expect(page.locator('#internal-browser-sidebar')).toBeHidden();
  const layer = page.locator('.vk-toast-layer');
  const maxHeight = await layer.evaluate(el => el.style.maxHeight);
  expect(maxHeight).toMatch(/^[1-9]\d*px$/);
  await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
  for (const dialog of [
    {
      kind: 'settings',
      markup: `<div class="settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-modal-title" tabindex="-1">
        <h2 id="settings-modal-title">設定</h2>
        <button class="settings-close">閉じる</button>
      </div>`,
    },
    {
      kind: 'confirm',
      markup: `<div class="confirm-modal" role="alertdialog" aria-modal="true" aria-label="ペインを閉じる確認">
        <button class="confirm-cancel">キャンセル</button>
      </div>`,
    },
  ]) {
    const states = await page.evaluate(async ({ kind, markup }) => {
      const toastLayer = document.querySelector('.vk-toast-layer');
      const getState = () => ({
        maxHeight: toastLayer.style.maxHeight,
        scrollable: toastLayer.classList.contains('vk-toast-layer--scrollable'),
      });
      const overlay = document.createElement('div');
      overlay.className = `${kind}-overlay`;
      overlay.innerHTML = markup;
      document.body.appendChild(overlay);
      const modal = overlay.firstElementChild;
      const closeButton = modal.querySelector('button');
      const release = focusTraps.activate(modal, { initialFocus: kind === 'settings' ? modal : closeButton });
      closeButton.onclick = () => { release(); overlay.remove(); };
      await new Promise(resolve => requestAnimationFrame(resolve));
      const opened = getState();
      closeButton.click();
      await new Promise(resolve => requestAnimationFrame(resolve));
      return { opened, closed: getState() };
    }, dialog);
    expect(states.opened, dialog.kind).toEqual({ maxHeight: '', scrollable: false });
    expect(states.closed, dialog.kind).toEqual({ maxHeight, scrollable: true });
  }
});

test('390pxでサイドバーを開いたまま空グリッドの説明と操作名が収まる', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.evaluate(() => {
    tree = { stashOrder: ['stashed-pane'] };
    document.querySelector('.grid').replaceWith(renderEmptyGrid());
    setSidebarOpen(true);
  });
  const sidebarItem = page.locator('#left-item');
  await expect(sidebarItem).toBeFocused();
  const add = page.getByRole('button', { name: '新規ペインを追加', exact: true });
  const restore = page.getByRole('button', { name: 'サイドバーを開いて格納したペインを戻す' });
  for (const item of [page.locator('.grid-empty-title'), page.locator('.grid-empty-desc'), add, restore]) {
    await expect(item).toBeInViewport({ ratio: 1 });
    const textFits = await item.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = el.getBoundingClientRect();
      return [...range.getClientRects()].every(rect => rect.left >= box.left && rect.right <= box.right);
    });
    expect(textFits, item.toString()).toBe(true);
  }
  await expect(add).toHaveText('新規ペインを追加');
  await restore.click();
  await expect(sidebarItem).toBeFocused();
  await add.click();
  expect(await page.evaluate(() => addPaneClicks)).toBe(1);
  await page.evaluate(() => showGenericToast('設定を保存しました', 'default', { persistent: true }));
  const toast = page.locator('.vk-toast');
  await expect(toast).toBeInViewport({ ratio: 1 });
  await toast.getByRole('button', { name: '閉じる' }).click();
  await expect(toast).toBeHidden();
});

for (const [width, height] of [[390, 700], [390, 400], [600, 400], [640, 480], [641, 400], [600, 481], [1280, 800]]) {
  test(`${width}×${height}で設定・確認・重ねたモーダルと汎用トーストを別々に操作できる`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => {
      EXTERNAL_URL_TOAST_AUTO_DISMISS_MS = 5000;
      tree = { stashOrder: ['stashed-pane'] };
      document.querySelector('.grid').replaceWith(renderEmptyGrid());
      setSidebarOpen(true);
    });
    await expect(page.locator('#left-item')).toBeFocused();
    await page.evaluate(() => {
      for (let id = 1; id <= 10; id++) window.notifyDownload({ status: 'completed', filename: `file-${id}.txt`, id });
    });
    const toast = page.locator('.vk-toast:not(.vk-download-notice)');
    const layer = page.locator('.vk-toast-layer');
    const notices = page.locator('.vk-download-notice');
    const notice = notices.last();
    // 390×400 では案内全文と両ボタンを残し、通知の本文と操作は層内のスクロールでたどれる。
    const noticeRatio = width === 390 && height === 400 ? 0.5 : 0.99;
    const add = page.getByRole('button', { name: '新規ペインを追加', exact: true });
    const restore = page.getByRole('button', { name: 'サイドバーを開いて格納したペインを戻す' });
    const copy = toast.getByRole('button', { name: '開けなかったURLをコピー' });
    const close = toast.getByRole('button', { name: '閉じる' });
    const settings = page.locator('.settings-modal');
    const confirm = page.locator('.confirm-modal');
    const url = 'https://example.com/settings';
    const showFailure = () => page.evaluate(url => showExternalUrlOpenFailedToast(url), url);
    const openModal = kind => page.evaluate(kind => {
      const overlay = document.createElement('div');
      overlay.className = `${kind}-overlay`;
      overlay.innerHTML = kind === 'settings'
        ? `<div class="settings-modal" role="dialog">
          <header class="settings-header"><h2>設定</h2><button class="settings-close">×</button></header>
          <div class="settings-view"><form class="settings-form">
            <p style="height: 1000px">設定本文</p><input aria-label="設定値">
          </form></div>
          <footer class="settings-footer"><button class="settings-cancel">キャンセル</button><button>保存</button></footer>
        </div>`
        : `<div class="confirm-modal" role="alertdialog">
          <h2 class="confirm-title">確認</h2><p class="confirm-message">確認本文</p>
          <div class="confirm-actions"><button class="confirm-cancel">キャンセル</button><button>続ける</button></div>
        </div>`;
      document.body.appendChild(overlay);
      const release = focusTraps.activate(overlay.firstElementChild);
      overlay.querySelector(`.${kind}-cancel`).onclick = () => { release(); overlay.remove(); };
    }, kind);
    const expectSeparated = async modal => {
      const toastBox = await toast.boundingBox();
      const modalBox = await modal.boundingBox();
      // 狭い画面では下、十分広い画面では左の余白に表示する。
      expect(modalBox.y + modalBox.height < toastBox.y || toastBox.x + toastBox.width < modalBox.x).toBe(true);
    };
    const expectClear = async (modal, targets) => {
      await expect(toast).toBeInViewport({ ratio: 1 });
      await expectSeparated(modal);
      for (const target of [...targets, copy, close]) {
        await target.scrollIntoViewIfNeeded();
        expect(await target.evaluate(el => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }), target.toString()).toBe(true);
      }
    };
    const expectRestored = async () => {
      await expect(notices).toHaveCount(10);
      await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
      await expect(notice).toBeInViewport({ ratio: noticeRatio });
      for (const item of [page.locator('.grid-empty-title'), page.locator('.grid-empty-desc'), add, restore]) {
        await expect(item).toBeInViewport({ ratio: 1 });
      }
      for (const action of [add, restore]) {
        const [actionBox, layerBox] = await Promise.all([action.boundingBox(), layer.boundingBox()]);
        expect(layerBox.y - (actionBox.y + actionBox.height)).toBeGreaterThanOrEqual(16);
        await action.click({ trial: true });
      }
      await notice.getByRole('button', { name: 'Finder で表示' }).click({ trial: true });
    };
    const copyAndClose = async () => {
      await copy.click();
      await expect(toast).toHaveText(/URLをコピーしました/);
      expect(await page.evaluate(() => copiedUrl)).toBe(url);
      await close.click();
      await expect(toast).toBeHidden();
    };
    const confirmTargets = ['.confirm-title', '.confirm-message', '.confirm-actions button:first-child',
      '.confirm-actions button:last-child'].map(selector => confirm.locator(selector));
    const field = settings.getByRole('textbox', { name: '設定値' });
    const settingsTargets = [settings.locator('.settings-header'), settings.locator('.settings-view'),
      field, settings.locator('.settings-footer'), settings.getByRole('button', { name: '保存' }),
      settings.getByRole('button', { name: 'キャンセル' })];

    await expectRestored();
    await showFailure();
    await expect(close).toBeHidden();
    await openModal('confirm');
    await expectClear(confirm, confirmTargets);
    await copyAndClose();
    await confirm.locator('.confirm-cancel').click();
    await expectRestored();

    if (width === 390 || (width === 600 && height === 400)) {
      const addon = page.locator('.confirm-addon-pane-modal');
      const cancel = addon.getByRole('button', { name: 'キャンセル' });
      await page.evaluate(() => {
        void openAddonPaneConfirmDialog({
          listTitle: '追加リスト',
          cardTitle: '作業カード',
          cwd: '/work/project',
          initialPrompt: '作業手順を確認してください。\n'.repeat(30),
        }, 'codex');
      });
      await expect(cancel).toBeFocused();
      await expect(notice).not.toBeInViewport();
      await expect(notice).toHaveAttribute('aria-live', 'polite');
      await showFailure();
      await expectClear(addon, [cancel, addon.getByRole('button', { name: '起動する' })]);
      await copyAndClose();
      await expect(cancel).toBeFocused();
      await cancel.click();
      await expectRestored();
    }

    await openModal('settings');
    const original = await settings.boundingBox();
    await showFailure();
    await expectClear(settings, settingsTargets);
    expect(await settings.locator('.settings-view').evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await field.fill('変更');
    await copyAndClose();
    expect(await settings.boundingBox()).toEqual(original);

    await openModal('confirm');
    await showFailure();
    await expectClear(confirm, confirmTargets);
    await expectSeparated(settings);
    await copy.click();
    await expect(toast).toHaveText(/URLをコピーしました/);
    expect(await page.evaluate(() => copiedUrl)).toBe(url);
    await confirm.locator('.confirm-cancel').click();
    await expect(notice).not.toBeInViewport();
    await expect(notice).toHaveAttribute('aria-live', 'polite');
    await expectClear(settings, settingsTargets);
    await close.click();

    await page.evaluate(() => showGenericToast('長い通知メッセージです。'.repeat(200), 'default', { persistent: true }));
    await expectSeparated(settings);
    const message = toast.locator('.vk-toast-message');
    await message.hover();
    await page.mouse.wheel(0, 100);
    await expect.poll(() => message.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await close.click();
    await settings.locator('.settings-cancel').click();
    await expectRestored();
    await layer.hover();
    const scrollTop = () => layer.evaluate(el => el.scrollTop);
    const latestOffset = await scrollTop();
    await page.mouse.wheel(0, -1000);
    await expect.poll(scrollTop).toBeLessThan(latestOffset);
    await expect(notices.first().getByText('file-1.txt をダウンロードしました。')).toBeInViewport({ ratio: 1 });
    await page.mouse.wheel(0, 1000);
    await expect(notice).toBeInViewport({ ratio: noticeRatio });
    const finder = notice.getByRole('button', { name: 'Finder で表示' });
    await finder.click();
    await expect(notice).toContainText('Finder で表示できませんでした');
    await expect(finder).toBeFocused();
    await expect(notice).toHaveAttribute('aria-live', 'polite');
    await notice.getByRole('button', { name: '閉じる' }).click();
    await expect(notices).toHaveCount(9);
    await restore.click();
    await expect(page.locator('#left-item')).toBeFocused();
    await add.click();
    expect(await page.evaluate(() => addPaneClicks)).toBe(1);
  });
}

test('高さが極端に小さいときも空グリッドと通知層を別々にスクロールして操作できる', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 200 });
  await page.evaluate(() => {
    tree = { stashOrder: ['stashed-pane'] };
    document.querySelector('.grid').replaceWith(renderEmptyGrid());
    setSidebarOpen(true);
    for (let id = 1; id <= 10; id++) window.notifyDownload({ status: 'completed', filename: `file-${id}.txt`, id });
  });
  const grid = page.locator('.grid-empty');
  const layer = page.locator('.vk-toast-layer');
  await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
  await expect.poll(async () => (await layer.boundingBox()).y - await grid.evaluate(el => el.getBoundingClientRect().bottom))
    .toBeGreaterThanOrEqual(16);
  const restore = page.getByRole('button', { name: 'サイドバーを開いて格納したペインを戻す' });
  await restore.click();
  await expect(page.locator('#left-item')).toBeFocused();
  expect(await grid.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.locator('.vk-download-notice').last().getByRole('button', { name: '閉じる' }).click();
  await expect(page.locator('.vk-download-notice')).toHaveCount(9);
});

for (const dialogs of [['settings'], ['confirm'], ['settings', 'confirm']]) {
  test(`${dialogs.join(' → ')} の最前面からキーボードでトーストを操作して戻れる`, async ({ page }) => {
    const launcher = page.getByRole('button', { name: 'メニュー', exact: true });
    await launcher.focus();
    await page.evaluate(kinds => {
      EXTERNAL_URL_TOAST_AUTO_DISMISS_MS = 30_000;
      window.notifyDownload({ status: 'completed', filename: 'saved.txt', id: 1 });
      for (const kind of kinds) {
        const origin = document.activeElement;
        const overlay = document.createElement('div');
        overlay.className = `${kind}-overlay`;
        overlay.innerHTML = `<div class="${kind}-modal" tabindex="-1">
          <button>キャンセル</button><button>続ける</button>
        </div>`;
        document.body.append(overlay);
        const modal = overlay.firstElementChild;
        const cancel = modal.querySelector('button');
        const release = focusTraps.activate(modal, { initialFocus: kind === 'settings' ? modal : cancel });
        cancel.onclick = () => { release(); overlay.remove(); origin.focus(); };
      }
    }, dialogs);

    const front = dialogs[dialogs.length - 1];
    const modal = page.locator(`.${front}-modal`);
    const cancel = modal.getByRole('button', { name: 'キャンセル' });
    const proceed = modal.getByRole('button', { name: '続ける' });
    const initial = front === 'settings' ? modal : cancel;
    const toast = page.locator('.vk-toast:not(.vk-download-notice)');
    const message = toast.locator('.vk-toast-message');
    const copy = toast.getByRole('button', { name: '開けなかったURLをコピー' });
    const close = toast.getByRole('button', { name: '閉じる' });
    const tabTo = async (target, key = 'Tab') => {
      await page.keyboard.press(key);
      await expect(target).toBeFocused();
    };
    const url = 'https://example.com/settings';
    await page.evaluate(url => showExternalUrlOpenFailedToast(url), url);
    await expect(initial).toBeFocused();
    await expect(message).not.toHaveAttribute('tabindex');
    if (front === 'settings') await tabTo(cancel);
    await tabTo(proceed);
    await tabTo(copy);
    await page.keyboard.press('Enter');
    await expect(message).toHaveText('URLをコピーしました');
    expect(await page.evaluate(() => copiedUrl)).toBe(url);
    await tabTo(close);
    await tabTo(cancel);
    await tabTo(close, 'Shift+Tab');
    await tabTo(copy, 'Shift+Tab');
    await tabTo(proceed, 'Shift+Tab');
    await tabTo(copy);
    await tabTo(close);
    await page.keyboard.press('Enter');
    await expect(toast).toBeHidden();
    await expect(initial).toBeFocused();
    await tabTo(proceed, 'Shift+Tab');

    await page.evaluate(() => showGenericToast('長い通知メッセージです。'.repeat(200), 'default', { persistent: true }));
    await expect(message).toHaveAttribute('tabindex', '0');
    await tabTo(message);
    await page.keyboard.press('PageDown');
    await expect.poll(() => message.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await tabTo(close);
    await tabTo(cancel);
    await tabTo(close, 'Shift+Tab');
    await tabTo(message, 'Shift+Tab');
    await tabTo(proceed, 'Shift+Tab');
    await tabTo(message);
    // ボタン操作以外の経路で、本文にフォーカスがあるまま消える場合も戻す。
    await page.evaluate(() => hideExternalUrlToast());
    await expect(initial).toBeFocused();
    await tabTo(proceed, 'Shift+Tab');
    await tabTo(cancel);
    await page.keyboard.press('Enter');
    if (dialogs.length === 2) {
      const settings = page.locator('.settings-modal');
      await expect(settings).toBeFocused();
      await tabTo(settings.getByRole('button', { name: 'キャンセル' }));
      await page.keyboard.press('Enter');
    }
    await expect(launcher).toBeFocused();
    await expect(page.locator('.vk-download-notice')).toBeInViewport({ ratio: 1 });
  });
}

test('古い通知を操作中は位置を保ち、離した後の新着は見えるまでスクロールする', async ({ page }) => {
  await page.evaluate(() => {
    setInternalBrowserOpen(true);
    for (let id = 1; id <= 6; id++) window.notifyDownload({ status: 'completed', filename: `${id}.txt`, id });
  });
  const layer = page.locator('.vk-toast-layer');
  await page.locator('.vk-download-notice').first().getByRole('button', { name: 'Finder で表示' }).focus();
  const scrollBefore = await layer.evaluate(el => el.scrollTop);
  await page.evaluate(() => window.notifyDownload({ status: 'failed', filename: 'first-failure.txt' }));
  expect(await layer.evaluate(el => el.scrollTop)).toBe(scrollBefore);
  await page.locator('.internal-browser-url').focus();
  await page.evaluate(() => window.notifyDownload({ status: 'failed', filename: 'latest-failure.txt', cleanupFailed: true }));
  await expect.poll(async () => {
    const last = await page.locator('.vk-download-notice').last().boundingBox();
    const box = await layer.boundingBox();
    return last.y >= box.y - 1 && last.y + last.height <= box.y + box.height + 1;
  }).toBe(true);
});

test('全面表示中にモーダルを開いても、トーストは操作でき読み上げ対象に残る', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.evaluate(() => {
    setInternalBrowserOpen(true);
    showExternalUrlOpenFailedToast('https://example.com/');
    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay';
    overlay.innerHTML = '<button id="modal-close">閉じる</button>';
    document.body.appendChild(overlay);
    focusTraps.activate(overlay);
  });
  const layer = page.locator('.vk-toast-layer');
  // モーダルの背後として無効化されるのは #root で、body 直下のトーストは対象外。
  expect(await page.locator('#root').evaluate(el => el.inert)).toBe(true);
  expect(await layer.evaluate(el => el.parentElement === document.body && !el.closest('[inert]'))).toBe(true);
  const copy = page.getByRole('button', { name: '開けなかったURLをコピー' });
  await copy.click();
  await expect(page.locator('.vk-toast-message')).toHaveText('URLをコピーしました');
});

test('A99: 左サイドバーの inert は「閉じている、または全面表示で隠れている」で決まり、全面表示の開閉のあとも食い違わない。開けば Tab で中へ入れる', async ({ page }) => {
  const state = () => page.evaluate(() => ({ inert: document.getElementById('sidebar').inert, open: sidebarOpen, overlay: document.getElementById('root').classList.contains('internal-browser-overlay'), others: [...document.getElementById('root').children].filter(el => el.id !== 'sidebar' && el.id !== 'internal-browser-sidebar').map(el => el.inert) }));
  const expectConsistent = async () => { const s = await state(); expect(s.inert).toBe(!s.open || s.overlay); expect(s.others.every(value => value === s.overlay)).toBe(true); return s; };
  await page.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
  expect((await expectConsistent()).inert).toBe(true);
  // 閉じている間は、Tab / Shift+Tab でサイドバーの中へ入らない。
  await page.locator('#menu-btn').focus();
  for (const key of ['Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
    await page.keyboard.press(key);
    expect(await page.evaluate(() => !!document.activeElement?.closest('#sidebar'))).toBe(false);
  }
  await page.evaluate(() => setSidebarOpen(true, { focusFirst: true }));
  await expect(page.locator('#left-item')).toBeFocused();
  expect((await expectConsistent()).inert).toBe(false);
  // 全面表示（狭幅）を開閉したあとも、開閉の状態と一致する。
  await page.setViewportSize({ width: 500, height: 800 });
  await page.evaluate(() => setInternalBrowserOpen(true));
  await expect(page.locator('#root')).toHaveClass(/internal-browser-overlay/);
  await expectConsistent();
  await page.evaluate(() => setInternalBrowserOpen(false));
  await expect(page.locator('#root')).not.toHaveClass(/internal-browser-overlay/);
  await expectConsistent();
  await page.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
  expect((await expectConsistent()).inert).toBe(false);
  // 中にフォーカスがある状態で閉じても、フォーカスは body へ落ちず、メニューボタンへ移る。
  await page.locator('#left-item').focus();
  await page.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
  await expect(page.locator('#menu-btn')).toBeFocused();
  expect((await expectConsistent()).inert).toBe(true);
});

// 狭い幅でブラウザを全面表示したままメニューボタンで左サイドバーを開くと、ブラウザを開いたボタンへ戻らず、サイドバーの先頭へ移る。
for (const reducedMotion of ['no-preference', 'reduce']) {
  test(`A123: 全面表示のままメニューボタンで左サイドバーを開くと、フォーカスはサイドバーの先頭へ移る（動き: ${reducedMotion}）`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await page.setViewportSize({ width: 500, height: 800 });
    await page.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await page.locator('#internal-browser-toggle').focus();
    await page.evaluate(() => setInternalBrowserOpen(true));
    await expect(page.locator('#root')).toHaveClass(/internal-browser-overlay/);
    await page.locator('#menu-btn').click();
    await expect(page.locator('#root')).not.toHaveClass(/internal-browser-overlay/);
    await expect(page.locator('#left-item')).toBeFocused();
    await page.waitForTimeout(400);
    await expect(page.locator('#left-item')).toBeFocused();
  });
}
test('A123: ふだんのブラウザを閉じる操作では、全面表示の前にいた要素へフォーカスが戻る', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
  await page.locator('#internal-browser-toggle').focus();
  await page.evaluate(() => setInternalBrowserOpen(true));
  await expect(page.locator('#root')).toHaveClass(/internal-browser-overlay/);
  await page.evaluate(() => setInternalBrowserOpen(false));
  await expect(page.locator('#internal-browser-toggle')).toBeFocused();
});
