'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test, expect } = require('@playwright/test');
const { rememberAppState, resetAppState } = require('./helpers/shared-app-state');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

let shared;
function shareDownloads(confirmClose) {
  // 閉じる確認設定ごとに起動を共有し、各通知の ID・ブラウザ・寸法・差し替えを戻す。
  test.beforeAll(async () => {
    const port = await getFreePort();
    shared = { ...await launchAppAndWait({ port, prefix: 'vk-download-shared-', config: { openInitialPane: false, ...(confirmClose ? { confirmClose } : {}) } }), port };
    await rememberAppState(shared);
  });
  test.afterEach(async () => { if (shared) await resetAppState(shared, { panes: false, viewport: true }); });
  test.afterAll(async () => { if (shared) await closeApp(shared); shared = null; });
}
test.describe.serial('閉じる確認なしのダウンロード', () => {
  shareDownloads('never');
  test('アプリ内ブラウザのダウンロードを重複名なしで保存し Finder で表示する', async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="sample.txt"',
      });
      response.end('downloaded');
    });
    let launched;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      launched = shared;
      const downloads = path.join(launched.tmpRoot, 'Downloads');
      fs.mkdirSync(downloads);
      fs.writeFileSync(path.join(downloads, 'sample.txt'), 'existing');
      await launched.app.evaluate(({ app, shell }, folder) => {
        app.setPath('downloads', folder);
        globalThis.__shownDownloads = [];
        shell.showItemInFolder = target => globalThis.__shownDownloads.push(target);
      }, downloads);
      const address = launched.win.locator('.internal-browser-toolbar .internal-browser-url');
      await launched.win.locator('#internal-browser-toggle').click();
      await address.fill(`http://127.0.0.1:${server.address().port}/download`);
      await address.press('Enter');
      const notice = launched.win.locator('.vk-download-notice').filter({ hasText: 'sample.txt をダウンロードしました。' });
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute('role', 'status');
      await expect(notice).toHaveAttribute('aria-live', 'polite');
      const finder = notice.getByRole('button', { name: 'Finder で表示' });
      await expect(finder).toBeVisible();
      const actions = notice.locator('.vk-download-notice-actions');
      await expect(actions.locator('button')).toHaveCount(2);
      const spacing = await actions.evaluate(group => {
        const [first, second] = [...group.querySelectorAll('button')].map(button => button.getBoundingClientRect());
        return { gap: second.left - first.right, sameRow: Math.abs(second.top - first.top) < 1 };
      });
      expect(spacing.sameRow).toBe(true);
      expect(spacing.gap).toBeGreaterThanOrEqual(8);
      await launched.win.waitForTimeout(5200);
      await expect(finder).toBeVisible();
      await finder.focus();
      await launched.win.keyboard.press('Tab');
      await expect(notice.getByRole('button', { name: '閉じる' })).toBeFocused();
      await launched.win.keyboard.press('Shift+Tab');
      await expect(finder).toBeFocused();
      await finder.click();
      await expect.poll(() => launched.app.evaluate(() => globalThis.__shownDownloads.length)).toBe(1);
      expect(await launched.app.evaluate(() => globalThis.__shownDownloads[0])).toBe(path.join(downloads, 'sample (1).txt'));
      expect(fs.readFileSync(path.join(downloads, 'sample.txt'), 'utf8')).toBe('existing');
      // 保存先の作成直後は空の場合があるため、内容の書き込みまで待つ。
      const firstDownload = path.join(downloads, 'sample (1).txt');
      await expect.poll(() => fs.existsSync(firstDownload) ? fs.readFileSync(firstDownload, 'utf8') : null).toBe('downloaded');
      await launched.win.setViewportSize({ width: 600, height: 650 });
      expect(await notice.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await notice.getByRole('button', { name: '閉じる' }).press('Enter');
      await expect(notice).toHaveCount(0);
      await expect(address).toBeFocused();
      // 明示的に閉じて開き直すと、次のダウンロードは新しい初回保存枠を使う。
      await launched.win.locator('#internal-browser-toggle').click();
      await launched.win.locator('#internal-browser-toggle').click();
      await address.fill(`http://127.0.0.1:${server.address().port}/download`);
      await address.press('Enter');
      const secondDownload = path.join(downloads, 'sample (2).txt');
      await expect.poll(() => fs.existsSync(secondDownload) ? fs.readFileSync(secondDownload, 'utf8') : null).toBe('downloaded');
      await expect(launched.win.locator('.vk-download-notice')).toHaveCount(1);
      if (process.platform === 'darwin') {
        expect(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path.join(downloads, 'sample (1).txt')])).toBeTruthy();
      }
    } finally {
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
  });

  test('狭い画面で長い名前と3件の進行状況を別々に表示する', async () => {
    const launched = shared;
    await launched.win.setViewportSize({ width: 600, height: 650 });
    const filename = `${'long-file-name-'.repeat(20)}.zip`;
    for (const [id, name] of [[1, filename], [2, 'second.txt'], [3, 'third.txt']]) {
      await launched.app.evaluate(({ BrowserWindow }, notice) => {
        BrowserWindow.getAllWindows()[0].webContents.send('internal-browser:download', notice);
      }, { status: 'started', id, filename: name });
    }
    const notices = launched.win.locator('.vk-download-notice');
    await expect(notices).toHaveCount(3);
    await expect(notices.nth(0)).toContainText('ダウンロード中');
    expect(await notices.nth(0).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await launched.app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      contents.send('internal-browser:download', { status: 'completed', id: 1, filename: 'first.zip' });
      contents.send('internal-browser:download', { status: 'failed', id: 2, filename: 'second.txt' });
    });
    await expect(notices.nth(0)).toContainText('first.zip をダウンロードしました。');
    await expect(notices.nth(1)).toContainText('second.txt のダウンロードに失敗しました。');
    await expect(notices.nth(2)).toContainText('third.txt をダウンロード中です。');
    await expect(notices.nth(0).getByRole('button', { name: 'Finder で表示' })).toBeVisible();
    await notices.nth(0).evaluate(el => { el.style.width = '170px'; });
    const narrowActions = await notices.nth(0).locator('.vk-download-notice-actions').evaluate(group => {
      const box = group.parentElement.getBoundingClientRect();
      const buttons = [...group.querySelectorAll('button')].map(button => button.getBoundingClientRect());
      return { box: { left: box.left, right: box.right }, buttons: buttons.map(({ left, right, top, bottom }) => ({ left, right, top, bottom })) };
    });
    expect(narrowActions.buttons[1].top).toBeGreaterThanOrEqual(narrowActions.buttons[0].bottom);
    for (const button of narrowActions.buttons) {
      expect(button.left).toBeGreaterThanOrEqual(narrowActions.box.left);
      expect(button.right).toBeLessThanOrEqual(narrowActions.box.right);
    }
    await expect(notices.nth(1).getByRole('button', { name: 'Finder で表示' })).toBeHidden();
    const firstClose = notices.nth(0).getByRole('button', { name: '閉じる' });
    await firstClose.focus();
    await launched.win.keyboard.press('Tab');
    await expect(notices.nth(1).getByRole('button', { name: '閉じる' })).toBeFocused();
    await launched.win.keyboard.press('Shift+Tab');
    await firstClose.press('Enter');
    await expect(notices).toHaveCount(2);
    await expect(notices.nth(0).getByRole('button', { name: '閉じる' })).toBeFocused();
  });

});

test.describe.serial('既定の閉じる確認とダウンロード通知', () => {
  shareDownloads();
  test('ブラウザを閉じた状態で実際の設定モーダルを開くと通知層の制限が外れ、閉じると戻る', async () => {
    const launched = shared;
    const { app, win } = launched;
    await win.setViewportSize({ width: 1280, height: 800 });
    await expect(win.locator('#internal-browser-sidebar')).toBeHidden();
    await app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      for (let id = 1; id <= 10; id++) {
        contents.send('internal-browser:download', { status: 'completed', id, filename: `file-${id}.txt` });
      }
    });
    await expect(win.locator('.vk-download-notice')).toHaveCount(10);
    const layer = win.locator('.vk-toast-layer');
    const getMaxHeight = () => layer.evaluate(el => el.style.maxHeight);
    await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
    const maxHeight = await getMaxHeight();
    expect(maxHeight).toMatch(/^[1-9]\d*px$/);
    const latest = layer.locator('.vk-download-notice').last();
    await expect(latest).toBeInViewport({ ratio: 0.99 });

    await win.locator('#settings-btn').click();
    const settings = win.locator('.settings-overlay > .settings-modal');
    await expect(settings).toBeVisible();
    await expect.poll(getMaxHeight).toBe('');
    await expect(layer).not.toHaveClass(/vk-toast-layer--scrollable/);
    await expect(latest).not.toBeInViewport();
    await win.evaluate(() => showExternalUrlOpenFailedToast('https://example.com/'));
    const toast = layer.locator('.vk-toast:not(.vk-download-notice)');
    await expect(toast).toBeInViewport({ ratio: 0.99 });
    expect((await toast.boundingBox()).x).toBe(16);
    await toast.getByRole('button', { name: '開けなかったURLをコピー' }).click({ trial: true });
    await win.evaluate(() => hideExternalUrlToast());

    await win.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await expect.poll(getMaxHeight).toBe(maxHeight);
    await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
    await expect(latest).toBeInViewport({ ratio: 0.99 });
    await latest.getByRole('button', { name: 'Finder で表示' }).click({ trial: true });
  });

async function expectModalClearOfNotices(notices, ...targets) {
  const toast = await notices.boundingBox();
  for (const target of targets) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
    const overlaps = toast.x < box.x + box.width && toast.x + toast.width > box.x
      && toast.y < box.y + box.height && toast.y + toast.height > box.y;
    expect(overlaps, target.toString()).toBe(false);
    expect(await target.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), target.toString()).toBe(true);
  }
}

  test('600×400でも多数のダウンロード通知が設定内リンクの失敗トーストを押し出さない', async () => {
    const launched = shared;
    const { app, win } = launched;
    await win.setViewportSize({ width: 600, height: 400 });
    expect(await win.evaluate(() => [innerWidth, innerHeight])).toEqual([600, 400]);
    await app.evaluate(({ BrowserWindow, shell, clipboard }) => {
      shell.openExternal = async () => { throw new Error('stubbed shell.openExternal failure'); };
      clipboard.writeText = url => { globalThis.__copiedSettingsUrl = url; };
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      for (let id = 1; id <= 10; id++) {
        contents.send('internal-browser:download', { status: 'completed', id, filename: `file-${id}.txt` });
      }
    });
    const layer = win.locator('.vk-toast-layer');
    await expect(layer.locator('.vk-download-notice')).toHaveCount(10);
    await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);

    await win.locator('#settings-btn').click();
    const settings = win.locator('.settings-modal');
    await settings.locator('#settings-tab-1').click();
    const link = settings.locator('#settings-panel-1 .settings-content-link').first();
    const view = settings.locator('.settings-view-config');
    expect(await view.evaluate(el => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    })).toBeGreaterThan(0);
    const url = await link.getAttribute('data-external-url');
    expect(url).toMatch(/^https?:\/\//);
    await link.click();

    const toast = layer.locator('.vk-toast:not(.vk-download-notice)');
    const message = toast.locator('.vk-toast-message');
    await expect(message).toHaveText('ブラウザを開けませんでした');
    await expect(toast).toBeInViewport({ ratio: 0.99 });
    expect(await toast.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })).toBe(true);
    expect(await toast.evaluate(el => {
      const layer = el.parentElement;
      return layer.scrollHeight === layer.clientHeight
        && layer.getBoundingClientRect().height === el.getBoundingClientRect().height;
    })).toBe(true);

    await expectModalClearOfNotices(toast, settings.locator('.settings-header'),
      settings.locator('.settings-view-config'), link, settings.locator('.settings-footer'));
    await toast.getByRole('button', { name: '開けなかったURLをコピー' }).click();
    await expect(message).toHaveText('URLをコピーしました');
    expect(await app.evaluate(() => globalThis.__copiedSettingsUrl)).toBe(url);

    await settings.locator('#settings-tab-0').click();
    const cancel = settings.getByRole('button', { name: 'キャンセル' });
    await expectModalClearOfNotices(toast, cancel, settings.getByRole('button', { name: '保存', exact: true }));
    const close = toast.getByRole('button', { name: '閉じる', exact: true });
    await expectModalClearOfNotices(settings, close);
    await close.click();
    await expect(toast).toBeHidden();
    await cancel.click();
    await expect(settings).toHaveCount(0);
  });

async function expectDownloadNoticesSuppressed(layer, count) {
  const notices = layer.locator('.vk-download-notice');
  await expect(notices).toHaveCount(count);
  await expect(layer).not.toHaveClass(/vk-toast-layer--scrollable/);
  await expect(layer).toHaveCSS('pointer-events', 'none');
  expect(await notices.evaluateAll(entries => entries.every(entry => {
    const style = getComputedStyle(entry);
    const { width, height } = entry.getBoundingClientRect();
    return style.position === 'absolute' && style.clipPath !== 'none'
      && style.pointerEvents === 'none' && width === 1 && height === 1;
  }))).toBe(true);
  await expect(layer.getByRole('button', { name: 'Finder で表示' })).toHaveCount(0);
  await expect(layer.getByRole('button', { name: '閉じる', exact: true })).toHaveCount(0);
  expect(await layer.evaluate(el => el.clientHeight === 0 && el.scrollHeight === 0)).toBe(true);
}

async function expectScrollToEnd(scrollable) {
  await expect(scrollable).toHaveCSS('overflow-y', 'auto');
  const { end, max } = await scrollable.evaluate(el => {
    const initial = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    const end = el.scrollTop;
    el.scrollTop = initial;
    return { end, max: el.scrollHeight - el.clientHeight };
  });
  expect(end).toBeGreaterThan(0);
  expect(Math.abs(end - max)).toBeLessThanOrEqual(1);
}

  for (const [width, height] of [
    [600, 400], [640, 480], [641, 400], [600, 481],
    [1103, 800], [1104, 800], [1263, 800], [1264, 800], [1280, 800],
  ]) {
    test(`${width}×${height} でトースト表示中も設定・確認の座標を保ち、モーダル終了後にダウンロード通知が復帰する`, async () => {
      const launched = shared;
      const { app, win } = launched;
      await win.setViewportSize({ width, height });
      expect(await win.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height]);
      const layer = win.locator('.vk-toast-layer');
      const notices = layer.locator('.vk-download-notice');
      const toast = layer.locator('.vk-toast:not(.vk-download-notice)');
      const copy = toast.getByRole('button', { name: '開けなかったURLをコピー' });
      const closeToast = toast.getByRole('button', { name: '閉じる', exact: true });
      const url = 'https://example.com/';
      await app.evaluate(({ BrowserWindow, clipboard }) => {
        clipboard.writeText = text => { globalThis.__copiedToastUrl = text; };
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        for (let id = 1; id <= 10; id++) {
          contents.send('internal-browser:download', { status: 'completed', id, filename: `file-${id}.txt` });
        }
      });
      await expect(notices).toHaveCount(10);
      const tenth = notices.last();
      await expect(tenth).toBeInViewport({ ratio: 0.99 });
      await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);

      const settings = win.locator('.settings-modal');
      const settingsCancel = settings.getByRole('button', { name: 'キャンセル' });
      const settingsSave = settings.getByRole('button', { name: '保存', exact: true });
      const settingsTargets = [
        settings.locator('#settings-modal-title'),
        settings.locator('.settings-view-config'),
        settings.locator('#set-field-0'),
        settings.locator('.settings-footer'),
      ];
      const confirm = win.getByRole('alertdialog', { name: 'アクセストークンの再発行確認' });
      const confirmCancel = confirm.getByRole('button', { name: 'キャンセル' });
      const confirmReissue = confirm.getByRole('button', { name: '再発行する' });
      const confirmTargets = [confirm.locator('.confirm-message')];

      const openConfirm = () => win.evaluate(() => openReissueTokenConfirmDialog(() => {}));
      const showFailedToast = () => win.evaluate(externalUrl => showExternalUrlOpenFailedToast(externalUrl), url);
      const expectModalAndToast = async (modal, cancel, action, targets, sideBySide, {
        checkExpiry = true, tabStops,
      } = {}) => {
        await expect(modal).toBeVisible();
        await expect(toast).toBeHidden();
        await expectDownloadNoticesSuppressed(layer, 10);
        await expectModalClearOfNotices(layer, ...targets, cancel, action);
        await expect(tenth).toHaveAttribute('aria-live', 'polite');
        await expect(tenth).toMatchAriaSnapshot(`
          - status:
            - paragraph: file-10.txt をダウンロードしました。
        `);

        await cancel.focus();
        expect(await notices.locator('.vk-toast-button').evaluateAll(buttons => buttons.every(button => {
          button.focus();
          return button !== document.activeElement;
        }))).toBe(true);
        for (const key of ['Tab', 'Shift+Tab']) {
          await win.keyboard.press(key);
          expect(await modal.evaluate(el => el !== document.activeElement && el.contains(document.activeElement))).toBe(true);
        }

        const getPositions = () => Promise.all([modal, cancel, action].map(target => target.boundingBox()));
        const positions = await getPositions();
        const [modalBox] = positions;
        const centerY = sideBySide ? height / 2 : (16 + height - 160) / 2;
        expect(modalBox.y + modalBox.height / 2).toBeCloseTo(centerY, 0);

        await showFailedToast();
        await expect(toast).toBeVisible();
        // 測定に5秒以上かかっても自動で隠れないよう、マウスを載せて保持する。
        await toast.hover();
        expect(await getPositions()).toEqual(positions);
        const longMessage = '長い通知の本文です。'.repeat(100);
        await win.evaluate(message => setExternalUrlToastMessage(message), longMessage);
        const message = toast.locator('.vk-toast-message');
        await expect(message).toHaveText(longMessage);
        await expect(toast).toBeInViewport({ ratio: 0.99 });
        const box = await toast.boundingBox();
        expect(box).toMatchObject({ x: 16, width: 320, height: 128 });
        const gap = sideBySide ? modalBox.x - (box.x + box.width) : box.y - (modalBox.y + modalBox.height);
        expect(gap).toBeGreaterThanOrEqual(16);
        const messageScroll = await message.evaluate(el => {
          el.scrollTop = el.scrollHeight;
          return el.scrollTop;
        });
        expect(messageScroll).toBeGreaterThan(0);
        expect(await toast.evaluate(el => {
          const layer = el.parentElement;
          return layer.scrollHeight === layer.clientHeight
            && layer.getBoundingClientRect().height === el.getBoundingClientRect().height;
        })).toBe(true);
        await expectModalClearOfNotices(toast, modal, ...targets, cancel, action);
        await expectModalClearOfNotices(modal, copy, closeToast);
        if (tabStops) {
          const cycle = [...tabStops, message, copy, closeToast];
          await cycle[0].focus();
          for (const stop of [...cycle.slice(1), cycle[0]]) {
            await win.keyboard.press('Tab');
            await expect(stop).toBeFocused();
            await expect(stop).toBeInViewport({ ratio: 0.99 });
          }
          for (const stop of [...cycle.slice(1).reverse(), cycle[0]]) {
            await win.keyboard.press('Shift+Tab');
            await expect(stop).toBeFocused();
          }
          await cancel.focus();
        }
        await copy.click();
        await expect(message).toHaveText('URLをコピーしました');
        expect(await app.evaluate(() => globalThis.__copiedToastUrl)).toBe(url);
        expect(await getPositions()).toEqual(positions);
        await closeToast.click();
        await expect(toast).toBeHidden();
        expect(await getPositions()).toEqual(positions);

        if (checkExpiry) {
          await win.mouse.move(1, 1);
          await cancel.focus();
          await showFailedToast();
          await expect(toast).toBeVisible();
          expect(await getPositions()).toEqual(positions);
          await expect(toast).toBeHidden({ timeout: 8000 });
          expect(await getPositions()).toEqual(positions);
        }
      };

      await openConfirm();
      await expectModalAndToast(confirm, confirmCancel, confirmReissue, confirmTargets, width >= 1104);
      await confirmCancel.click();
      await expect(confirm).toHaveCount(0);
      await expect(tenth).toBeInViewport({ ratio: 0.99 });

      if (width >= 1103) {
        const start = win.getByRole('alertdialog', { name: '長文の開始確認' });
        const startCancel = start.getByRole('button', { name: 'キャンセル' });
        const startAction = start.getByRole('button', { name: '開始する' });
        await win.evaluate(() => {
          void openStartTaskConfirmDialog({ title: '長文の開始確認', body: 'タスクの説明です。\n'.repeat(150) });
        });
        await expect(start).toBeVisible();
        await expectScrollToEnd(start);
        await expectModalAndToast(start, startCancel, startAction, [], width >= 1104, {
          checkExpiry: false, tabStops: [startCancel, startAction],
        });
        await startCancel.click();
        await expect(start).toHaveCount(0);

        const addon = win.locator('.confirm-addon-pane-modal');
        const addonCancel = addon.getByRole('button', { name: 'キャンセル' });
        const addonLaunch = addon.getByRole('button', { name: '起動する' });
        const prompt = addon.getByRole('region', { name: '初期プロンプト' });
        await win.evaluate(() => {
          void openAddonPaneConfirmDialog({
            listTitle: '長いリスト名'.repeat(25),
            cardTitle: '長いカード名'.repeat(25),
            cwd: '/long-directory'.repeat(250),
            initialPrompt: '作業手順を確認してください。\n'.repeat(150),
          }, 'codex');
        });
        await expect(addon).toBeVisible();
        await expectScrollToEnd(addon.locator('.confirm-addon-pane-content'));
        await expectScrollToEnd(prompt);
        await expectModalAndToast(addon, addonCancel, addonLaunch, [], width >= 1264, {
          checkExpiry: false, tabStops: [prompt, addonCancel, addonLaunch],
        });
        await addonCancel.click();
        await expect(addon).toHaveCount(0);
        await expect(tenth).toBeInViewport({ ratio: 0.99 });
      }

      await win.locator('#settings-btn').click();
      await expectModalAndToast(settings, settingsCancel, settingsSave, settingsTargets, width >= 1264);
      await openConfirm();
      await expectModalAndToast(confirm, confirmCancel, confirmReissue, confirmTargets, width >= 1104, { checkExpiry: false });

      const notifyLatest = status => app.evaluate(({ BrowserWindow }, downloadStatus) => {
        BrowserWindow.getAllWindows()[0].webContents.send('internal-browser:download', {
          status: downloadStatus, id: 11, filename: 'latest.txt',
        });
      }, status);
      const latest = notices.filter({ hasText: 'latest.txt' });
      await notifyLatest('started');
      await expect(latest).toMatchAriaSnapshot(`
        - status:
          - paragraph: latest.txt をダウンロード中です。
      `);
      await notifyLatest('completed');
      await expect(latest).toHaveAttribute('aria-live', 'polite');
      await expect(latest).toMatchAriaSnapshot(`
        - status:
          - paragraph: latest.txt をダウンロードしました。
      `);

      await confirmCancel.click();
      await expect(confirm).toHaveCount(0);
      await expect(settings).toBeVisible();
      await expectDownloadNoticesSuppressed(layer, 11);
      await expectModalClearOfNotices(layer, ...settingsTargets);
      await settingsCancel.click();
      await expect(settings).toHaveCount(0);
      await expect(layer).toHaveClass(/vk-toast-layer--scrollable/);
      await expect(latest).toBeInViewport({ ratio: 0.99 });
      const finder = latest.getByRole('button', { name: 'Finder で表示' });
      const close = latest.getByRole('button', { name: '閉じる' });
      await finder.click({ trial: true });
      await finder.focus();
      await win.keyboard.press('Tab');
      await expect(close).toBeFocused();
      await close.click();
      await expect(latest).toHaveCount(0);
    });
  }
});
