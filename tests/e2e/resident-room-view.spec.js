const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { launchAppAndWait, getFreePort, closeApp } = require('./helpers/electron-app');
const { seedRoom } = require('./helpers/resident-room-cli');
const { readJsonLines } = require('./helpers/resident-pane-access-cli');

// リサイズと倍率の反映を待ち、前の表示領域で測る競合を防ぐ（#813 A22）。
async function resizeRoomWindow(running, size, zoom = 1) {
  const content = await running.app.evaluate(({ BrowserWindow }, size) => {
    const window = BrowserWindow.getAllWindows()[0];
    // OS のタイトルバーを除いた低い表示領域も、この隔離窓で再現する。
    window.setMinimumSize(Math.min(600, size[0]), Math.min(400, size[1]));
    window.webContents.setZoomFactor(1); window.setSize(...size);
    return window.getContentSize();
  }, size);
  await expect.poll(() => running.win.evaluate(() => [innerWidth, innerHeight])).toEqual(content);
  if (zoom !== 1) {
    await running.app.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(zoom), zoom);
    // Chromium の倍率適用時は整数画素への丸めがある。
    await expect.poll(() => running.win.evaluate(({ content, zoom }) =>
      Math.max(Math.abs(innerWidth - content[0] / zoom), Math.abs(innerHeight - content[1] / zoom)), { content, zoom })).toBeLessThanOrEqual(1);
  }
}

async function checkImageDialogLayout(running, postedImage, imageDialog) {
  const originalSize = await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize());
  const originalMinimum = await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getMinimumSize());
  const cases = [
    { size: [1280, 800], pixels: [1200, 800], nameLength: 18, noScroll: true },
    { size: [600, 400], pixels: [800, 1200], nameLength: 120, multiple: true, noScroll: true },
    { size: [600, 400], zoom: 1.2 ** 4, pixels: [1200, 800], nameLength: 30 },
    { size: [600, 372], pixels: [1200, 800], nameLength: 255, multiple: true },
    { size: [600, 400], zoom: 1.2, pixels: [1200, 800], nameLength: 255 },
    { size: [600, 400], zoom: 1.2 ** 2, pixels: [1200, 800], nameLength: 120, multiple: true },
    { size: [600, 400], pixels: [1170, 2532], nameLength: 18, portrait: true, noScroll: true },
    { size: [1280, 800], pixels: [1170, 2532], nameLength: 18, portrait: true },
  ];
  try {
    for (const scenario of cases) {
      await resizeRoomWindow(running, originalSize);
      await postedImage.click();
      await expect(imageDialog.locator('img')).toBeVisible();
      await resizeRoomWindow(running, scenario.size, scenario.zoom);
      // 実際の拡大表示の中身だけを置換し、データ準備と表示処理を共有する。
      await imageDialog.evaluate(async (dialog, { pixels, nameLength, multiple }) => {
        const canvas = document.createElement('canvas'); [canvas.width, canvas.height] = pixels;
        const image = dialog.querySelector('img'); image.src = canvas.toDataURL(); await image.decode();
        dialog.querySelector('p').textContent = `画像1（${'長いスクリーンショットのファイル名'.repeat(nameLength).slice(0, nameLength)}.png） 1 / ${multiple ? 2 : 1}`;
        for (const button of [...dialog.querySelectorAll('button')].slice(0, 2)) button.hidden = !multiple;
        dialog.scrollTop = 0;
      }, scenario);
      const layout = await imageDialog.evaluate(dialog => {
        const rect = node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom }; };
        return { box: rect(dialog), image: rect(dialog.querySelector('img')), close: rect(dialog.querySelector('button:last-child')),
          name: rect(dialog.querySelector('p')), actions: rect(dialog.querySelector('.resident-room-actions')),
          viewport: [innerWidth, innerHeight], scrollHeight: dialog.scrollHeight, clientHeight: dialog.clientHeight };
      });
      console.log(`#813 image layout ${JSON.stringify(scenario)}: ${JSON.stringify(layout)}`);
      expect.soft(layout.image.height, '画像の高さが消えない').toBeGreaterThan(0);
      expect.soft(layout.image.width, '画像の幅が消えない').toBeGreaterThan(0);
      expect.soft(Math.abs(layout.box.x * 2 + layout.box.width - layout.viewport[0])).toBeLessThanOrEqual(2);
      expect.soft(Math.abs(layout.box.y * 2 + layout.box.height - layout.viewport[1])).toBeLessThanOrEqual(2);
      if (scenario.noScroll) {
        expect.soft(layout.scrollHeight).toBeLessThanOrEqual(layout.clientHeight + 1);
        expect.soft(layout.close.bottom).toBeLessThanOrEqual(layout.viewport[1]);
      }
      if (scenario.portrait) {
        // 画像・名前・操作の実幅を超える余分な横幅を作らない。
        expect.soft(layout.box.width - Math.max(layout.image.width, layout.name.width, layout.actions.width)).toBeLessThanOrEqual(51);
      }
      // 画像と閉じるの両方へ実際にスクロールできることを確かめる。
      await imageDialog.locator('img').scrollIntoViewIfNeeded();
      await expect.soft(imageDialog.locator('img')).toBeInViewport();
      const close = imageDialog.getByRole('button', { name: '閉じる', exact: true });
      await close.scrollIntoViewIfNeeded();
      await expect(close).toBeInViewport({ ratio: 1 });
      console.log(`#813 close reached: ${JSON.stringify(await close.boundingBox())}`);
      await close.click();
      await expect(imageDialog).toHaveCount(0);
    }
  } finally {
    await resizeRoomWindow(running, originalSize);
    await running.app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setMinimumSize(...size), originalMinimum);
  }
}

for (const engine of ['claude', 'codex']) {
  // @title 相談ルームの画面から常駐と相談する
  // @step カードを Enter で開き押しっぱなしを確認し（Claude は幅600px）、@候補で人が投稿する。常駐の返事を同じスレッドへ投稿し、スレッドを一時停止して再開し、削除する。
  // @check 時系列の発言・即時の追記・宛先への配達・停止状態・閉じた間の新着が表示され、しまうと通常ペインが元の並びに戻る。
  test(`${engine}: 相談ルームの表示・投稿・新着・一時停止・削除・ペイン復元`, async () => {
    test.setTimeout(240000);
    let running;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-room-view-', isolatedProfile: true, launchAi: true, env: { SHELL: '/bin/zsh' },
        config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
        seedHome: home => seedRoom(home, [{ id: 'room-view-a', name: '相談役A', role: '調査', persona: '丁寧', engine, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4', knowledge: [] }]),
      });
      const { win, tmpHome } = running;
      await expect.poll(() => readJsonLines(path.join(tmpHome, 'launches.jsonl')).length).toBeGreaterThanOrEqual(1);
      const run = async (text, awaitUserReply = false) => {
        const file = path.join(tmpHome, 'room-results.json'); fs.rmSync(file, { force: true });
        const thread = await win.evaluate(async () => (await VKIpc.invoke('resident-room:list')).threads[0].id);
        fs.writeFileSync(path.join(tmpHome, 'trigger.json'), JSON.stringify({ as: '相談役A', steps: [{ tool: 'post_to_room', args: { thread, text, awaitUserReply } }] }));
        let response;
        await expect.poll(() => { try { response = JSON.parse(fs.readFileSync(file, 'utf8')); return response[1]?.body?.ok; } catch { return false; } }, { timeout: 90000 }).toBe(true);
      };
      // 通常ペインの並びと、操作前から格納したペインを分けて記録する。
      const before = await win.evaluate(async () => {
        await addPane(null, { noClaude: true });
        const stashed = await addPane(null, { noClaude: true }); stashPane(stashed.paneId);
        return { order: tree.order.slice(), stash: tree.stashOrder.slice() };
      });
      await win.evaluate(() => setSidebarOpen(true));
      // #787 カードのキーボード操作で新規入力へ移り、再度押しても手入力を保つ。
      const card = win.locator('.resident-card-main').first();
      // #787 実際のフォーカスと既定のキー入力は、狭い画面の E2E で確認する。
      if (engine === 'claude') {
        await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(600, 800));
        await expect.poll(() => win.evaluate(() => window.innerWidth)).toBe(600);
      }
      await card.focus();
      await win.evaluate(() => {
        window.__cardRoomFocus = [];
        document.addEventListener('focusin', event => window.__cardRoomFocus.push({ id: event.target.id, inRoom: !!event.target.closest('.resident-room') }), true);
      });
      await win.keyboard.down('Enter');
      await expect(win.locator('#resident-room-input')).toBeFocused();
      await expect(win.locator('#resident-room-input')).toHaveValue('@相談役A ');
      // 押しっぱなしの繰り返しが、移動先の改行や送信にならない。
      for (let i = 0; i < 6; i++) await win.keyboard.down('Enter');
      await win.keyboard.up('Enter');
      await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(win.locator('#resident-room-input')).toBeFocused();
      await expect(win.locator('#resident-room-input')).toHaveValue('@相談役A ');
      await expect(win.locator('.resident-room article')).toHaveCount(0);
      const focusMoves = await win.evaluate(() => window.__cardRoomFocus);
      expect(focusMoves.every(move => move.inRoom)).toBe(true);
      expect(focusMoves.filter(move => move.id === 'resident-room-input')).toHaveLength(1);
      if (engine === 'claude') {
        await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800));
      }
      await win.locator('#resident-room-input').fill('@相談役A 書きかけ');
      await win.evaluate(() => setSidebarOpen(true));
      await card.click();
      await expect(win.locator('#resident-room-input')).toHaveValue('@相談役A 書きかけ');
      const row = win.locator('#resident-room-open'); await expect(row).toBeVisible();
      const room = win.locator('.resident-room'); await expect(room).toBeVisible();
      const input = room.locator('textarea'); await expect(input).toBeVisible();
      await input.fill('@相談');
      await room.getByRole('option', { name: '相談役A', exact: true }).click();
      await expect(input).toHaveValue('@相談役A ');
      // ボタン・ドロップ・画像だけの貼り付けを、隔離HOMEの実際の取り込み経路へ通す。
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR4nO3PsQkAAAzDsPz/dHpFliLwbFCaTBvvu94DAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPAAcuOzw4j9XSHcAAAAASUVORK5CYII=', 'base64');
      await room.locator('input[type="file"]').setInputFiles({ name: 'screenshot.png', mimeType: 'image/png', buffer: png });
      await expect(room.locator('.resident-room-draft-image')).toHaveCount(1);
      for (const kind of ['drop', 'paste']) {
        await room.locator(kind === 'drop' ? '.resident-room-detail' : 'textarea').evaluate((node, [kind, encoded]) => {
          const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
          const transfer = new DataTransfer(); transfer.items.add(new File([bytes], 'clipboard.png', { type: 'image/png' }));
          const event = kind === 'drop' ? new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }) : new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer });
          node.dispatchEvent(event);
        }, [kind, png.toString('base64')]);
        await expect(room.locator('.resident-room-draft-image')).toHaveCount(2);
        await room.getByRole('button', { name: '画像2（clipboard.png）の添付を取り消す', exact: true }).click();
        await expect(room.locator('.resident-room-draft-image')).toHaveCount(1);
      }
      // #813/#787 実画面の低い窓で、カードから開いた添付と送信へスクロールで届く。
      await resizeRoomWindow(running, [600, 400]);
      for (const control of [input, room.locator('.resident-room-draft-image').first(), room.getByRole('button', { name: '送信', exact: true })]) {
        await control.scrollIntoViewIfNeeded(); await expect(control).toBeInViewport();
      }
      await resizeRoomWindow(running, [1280, 800]);
      await input.fill('@相談役A 人からの相談です'); await room.getByRole('button', { name: '送信', exact: true }).click();
      await expect(room.locator('article')).toHaveCount(1);
      const postedImage = room.getByRole('button', { name: '画像1（screenshot.png）を拡大', exact: true });
      await expect(postedImage.locator('img')).toBeVisible();
      // #813 E1: Esc は背後のサイドバーへ渡さず、両方の閉じ方で元の画像へ戻す。
      const imageDialog = win.getByRole('dialog', { name: '添付画像の拡大' });
      for (const via of ['Escape', '閉じる']) {
        await postedImage.click();
        await expect(imageDialog.locator('img')).toBeVisible();
        if (via === 'Escape') await win.keyboard.press('Escape');
        else await imageDialog.getByRole('button', { name: '閉じる', exact: true }).click();
        await expect(imageDialog).toHaveCount(0);
        await expect(postedImage).toBeFocused();
        expect(await win.evaluate(() => sidebarOpen)).toBe(true);
      }
      // #813 E2・E3・A21・U28: 同じ相談データで通常・低い画面・縦長画像を測る。
      await checkImageDialogLayout(running, postedImage, imageDialog);
      // 常駐にも画像の場所が返ることを偽CLIの実際のMCP経由で確かめる。
      const imageResults = path.join(tmpHome, 'room-results.json'); fs.rmSync(imageResults, { force: true });
      const imageThread = await win.evaluate(async () => (await VKIpc.invoke('resident-room:list')).threads[0].id);
      fs.writeFileSync(path.join(tmpHome, 'trigger.json'), JSON.stringify({ as: '相談役A', steps: [{ tool: 'read_room_thread', args: { thread: imageThread } }] }));
      let readImages;
      await expect.poll(() => { try { readImages = JSON.parse(fs.readFileSync(imageResults, 'utf8')); return readImages[1]?.body?.messages?.[0]?.attachments?.[0]?.path; } catch { return null; } }).toBeTruthy();
      expect(readImages[1].body.messages[0].attachments[0].path.startsWith(path.join(tmpHome, '.vk-terminals/resident-agents/room-attachments') + path.sep)).toBe(true);

      await expect.poll(() => readJsonLines(path.join(tmpHome, 'room-received.jsonl')).some(item => item.name === '相談役A' && item.text.includes('人からの相談です')), { timeout: 60000 }).toBe(true);
      await run('調査の返事です', true);
      await expect(room.locator('article')).toHaveCount(2, { timeout: 30000 });
      await expect(room.locator('article .resident-room-message-text')).toHaveText(['@相談役A 人からの相談です', '調査の返事です']);
      // #785 R1: ブラウザなしの低いウィンドウでも、通知先と入力欄を見せて外枠を保つ。
      await resizeRoomWindow(running, [1280, 480]);
      const lowWindowRequest = await win.evaluate(async () => ({ threadId: (await VKIpc.invoke('resident-room:list')).threads[0].id, seq: 2 }));
      await running.app.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].webContents.send('resident-room:open-message', value), lowWindowRequest);
      await expect(input).toBeFocused();
      await expect(room.locator('article[data-seq="2"]')).toBeInViewport();
      expect(await win.locator('#root').evaluate(node => node.scrollTop)).toBe(0);
      await expect(input).toBeInViewport();
      // @step #785 A15: ブラウザと相談ルームが並ばない幅でブラウザを前に出し、通知の受け口から発言を開く（相談ルームの非表示時・表示済みの両方）。
      // @check inert が外れ、外枠がずれず対象発言・会話の題・しまう・再表示後のタブが見える。
      await running.app.evaluate(({ session }, partition) => {
        session.fromPartition(partition).protocol.handle('https', () => new Response('<title>A15 保持するページ</title><p>保持する本文</p>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
      }, require('../../utils/internalBrowserPolicy').PARTITION);
      await win.evaluate(() => VKIpc.invoke('internal-browser:open-tab', 'https://a15.test/retained'));
      await expect(win.locator('.internal-browser-tab').filter({ hasText: 'A15 保持するページ' })).toHaveCount(1);
      await expect.poll(() => win.evaluate(async () => (await VKIpc.invoke('internal-browser:get-tabs')).tabs.every(tab => !tab.loading))).toBe(true);
      const browserTabs = await win.evaluate(() => VKIpc.invoke('internal-browser:get-tabs'));
      const retainedPages = await running.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter(wc => wc.getURL() === 'https://a15.test/retained').map(wc => wc.id));
      expect(retainedPages).toHaveLength(1);
      // 実際の IPC で本体へ届く表示中の報告を観測する（アプリはこのテスト専用）。
      await running.app.evaluate(({ ipcMain }) => {
        globalThis.a15RoomVisible = null;
        ipcMain.on('resident-room:visible', (_event, value) => { globalThis.a15RoomVisible = value; });
      });
      await win.evaluate(() => setInternalBrowserOpen(false));
      await resizeRoomWindow(running, [1080, 900]);
      // #816 相談ルームの表示中は全面表示の重ね表示を使わず、幅が足りなければ後から開いた列だけを出す。
      const expectBrowserColumnOnly = async () => {
        await expect(win.locator('#root')).not.toHaveClass(/internal-browser-overlay/);
        await expect(room).toBeHidden();
        await expect.poll(() => win.evaluate(() => internalBrowserSidebar.getBoundingClientRect().width === document.getElementById('root').clientWidth)).toBe(true);
        await expect(win.getByRole('button', { name: '相談ルームを表示', exact: true })).toBeVisible();
      };
      for (const alreadyOpen of [false, true]) {
        if (!alreadyOpen) await room.getByRole('button', { name: '相談ルームをしまう' }).click();
        // ウィンドウの最小幅を変えず、表示の拡大で相談ルームとブラウザが並ばない幅にする。
        await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
        await win.evaluate(() => setInternalBrowserOpen(true));
        if (alreadyOpen) await expectBrowserColumnOnly();
        else await expect(win.locator('#root')).toHaveClass(/internal-browser-overlay/);
        await expect(room).toBeHidden();
        await expect.poll(() => running.app.evaluate(() => globalThis.a15RoomVisible)).toBeNull();
        const request = await win.evaluate(async () => ({ threadId: (await VKIpc.invoke('resident-room:list')).threads[0].id, seq: 2 }));
        await running.app.evaluate(({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].webContents.send('resident-room:open-message', value), request);
        await expect(win.locator('#root')).not.toHaveClass(/internal-browser-overlay/);
        await expect.poll(() => room.evaluate(node => node.inert)).toBe(false);
        await expect(room.locator('article[data-seq="2"]')).toBeInViewport();
        await expect(input).toBeFocused();
        await expect.poll(() => running.app.evaluate(() => globalThis.a15RoomVisible)).toBe(request.threadId);
        // 閉じる処理が予約したフレームも通った後で、フォーカスの奪い返しがないことを確認する。
        await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(input).toBeFocused();
        // #785 R1: overflow:hidden の外枠もプログラムからはスクロールできるため、座標も検証する。
        expect(await win.locator('#root').evaluate(node => node.scrollTop)).toBe(0);
        const titlebarBottom = await win.locator('.titlebar').evaluate(node => node.getBoundingClientRect().bottom);
        for (const control of [room.locator('.resident-room-title'), room.getByRole('button', { name: '相談ルームをしまう' }), input]) {
          await expect(control).toBeInViewport();
          expect(await control.evaluate(node => node.getBoundingClientRect().top)).toBeGreaterThanOrEqual(titlebarBottom);
        }
        expect(await room.locator('article[data-seq="2"]').evaluate(node => {
          const frame = node.closest('.resident-room-messages').getBoundingClientRect(), rect = node.getBoundingClientRect();
          return rect.bottom > frame.top && rect.top < frame.bottom;
        })).toBe(true);
        await expect(row).not.toContainText('新着');
        expect(await win.evaluate(() => VKIpc.invoke('internal-browser:get-tabs'))).toEqual(browserTabs);
        expect(await running.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter(wc => wc.getURL() === 'https://a15.test/retained').map(wc => wc.id))).toEqual(retainedPages);
        await win.locator('#internal-browser-toggle').click();
        await expectBrowserColumnOnly();
        await expect(win.locator('.internal-browser-tab').filter({ hasText: 'A15 保持するページ' })).toHaveCount(1);
        expect(await win.locator('#root').evaluate(node => node.scrollTop)).toBe(0);
        expect(await win.locator('.internal-browser-tab').first().evaluate(node => node.getBoundingClientRect().top)).toBeGreaterThanOrEqual(titlebarBottom);
        await win.evaluate(() => setInternalBrowserOpen(false));
        await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
      }
      // 全面表示が閉じたサイドバーを戻し、後続の行クリックへ引き継ぐ。
      await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
      await room.getByRole('button', { name: '相談ルームをしまう' }).click();
      expect(await win.evaluate(() => ({ order: tree.order.slice(), stash: tree.stashOrder.slice() }))).toEqual(before);
      await run('画面を閉じた間の新しい発言');
      await expect(row).toContainText('新着 1');
      await row.click(); await expect(room.locator('article')).toHaveCount(3);
      // 開き直すと少し遅れて本文を読み直し、最後に入力欄へフォーカスを移す。その前に操作すると、
      // 開いたメニューがこのフォーカス移動で閉じる。表示中の報告は読み直して描いた後にだけ届くので、完了の合図にする（受け口は上の A15 で張ったもの）。
      // 入力欄のフォーカスや控えた表示位置は読み直しを待たずに戻るため、合図にならない。
      const reopenRoom = async () => {
        const threadId = await win.evaluate(async () => (await VKIpc.invoke('resident-room:list')).threads[0].id);
        await room.getByRole('button', { name: '相談ルームをしまう' }).click();
        await expect.poll(() => running.app.evaluate(() => globalThis.a15RoomVisible)).toBeNull();
        await row.click();
        await expect.poll(() => running.app.evaluate(() => globalThis.a15RoomVisible)).toBe(threadId);
      };
      // A1: 長い本文の途中と末尾を、しまう操作とペイン追加の再描画をまたいで保つ。
      await run('スクロール確認\n'.repeat(100));
      await expect(room.locator('article')).toHaveCount(4);
      const messages = room.locator('.resident-room-messages');
      await messages.evaluate(node => { node.scrollTop = 120; node.dispatchEvent(new Event('scroll')); });
      await reopenRoom();
      await expect.poll(() => messages.evaluate(node => node.scrollTop)).toBe(120);
      await input.fill('変換途中の下書き');
      await input.evaluate(node => {
        node.focus(); node.setSelectionRange(2, 5);
        window.roomInputEvents = [];
        for (const type of ['blur', 'compositionend']) node.addEventListener(type, () => window.roomInputEvents.push(type));
        node.dispatchEvent(new CompositionEvent('compositionstart', { data: 'とちゅう' }));
      });
      await win.evaluate(async () => { await addPane(null, { noClaude: true, apiInitiated: true }); });
      await expect(input).toBeFocused(); await expect(input).toHaveValue('変換途中の下書き');
      expect(await input.evaluate(node => [node.selectionStart, node.selectionEnd, window.roomInputEvents])).toEqual([2, 5, []]);
      await expect.poll(() => messages.evaluate(node => node.scrollTop)).toBe(120);
      await input.dispatchEvent('compositionend');
      await messages.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
      await reopenRoom();
      await expect.poll(() => messages.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
      const actions = room.getByRole('button', { name: 'スレッドの操作', exact: true });
      await actions.click();
      await room.getByRole('button', { name: '一時停止', exact: true }).click();
      await expect(room.locator('.resident-room-paused')).toContainText('一時停止中です。発言は誰にも届きません。');
      await expect(input).toBeHidden();
      await room.locator('.resident-room-paused').getByRole('button', { name: '再開する', exact: true }).click();
      await expect(input).toBeVisible(); await expect(input).toBeFocused();
      await actions.click();
      await room.getByRole('button', { name: 'スレッドを削除', exact: true }).click();
      const confirm = win.getByRole('alertdialog', { name: 'このスレッドを削除しますか？' });
      await expect(confirm.getByRole('button', { name: 'キャンセル' })).toBeFocused();
      await confirm.getByRole('button', { name: '削除する', exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await expect(actions).toBeHidden();
    } finally { await closeApp(running); }
  });
}

// 画面モジュールだけを隔離したブラウザで動かし、実寸の高さと非表示を検証する。
async function mountRoom(page, width = 1100) {
  await page.setViewportSize({ width, height: 800 });
  await page.setContent('<main id="room-host" style="display:flex;height:760px"></main>');
  await page.addStyleTag({ path: path.join(__dirname, '../../renderer/residentRoom.css') });
  for (const file of ['escapeLayer.js', 'residentRoomModel.js', 'residentRoomView.js']) await page.addScriptTag({ path: path.join(__dirname, '../../renderer', file) });
  await page.evaluate(() => {
    const threads = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, title: `相談 ${i}`, messageCount: 20, updatedAt: 1 }));
    const body = id => ({ id, title: id, messages: Array.from({ length: 20 }, (_, i) => ({ seq: i + 1, at: 1, author: { kind: 'resident', name: '相談役' }, text: `発言 ${i}\n`.repeat(4), mentions: [] })), deliveries: [] });
    const bodies = new Map(threads.map(t => [t.id, body(t.id)]));
    // 投稿と新着を同じ履歴へ加え、実際の高さで送信後の表示位置を確かめる。
    function appendMessage(id, text, author) {
      const messages = bodies.get(id).messages, seq = messages.length + 1;
      messages.push({ seq, at: 1, author, text, mentions: [] });
      threads.find(t => t.id === id).messageCount = seq;
      return seq;
    }
    const ipc = { on() {}, async invoke(name, value) {
      if (name === 'resident-room:read' && window.failRoomRead) return { ok: false, message: '本文の失敗' };
      if (name === 'resident-room:list') return { ok: true, threads, corrupt: [], unavailable: [] };
      if (name === 'resident-room:post') return { ok: true, thread: value.threadId, seq: appendMessage(value.threadId, value.text, { kind: 'human' }) };
      return { ok: true, thread: structuredClone(bodies.get(value)) };
    } };
    window.roomView = VKResidentRoomView.create({ document, ipc, escapeLayers: VKEscapeLayer.createEscapeLayerStack(document), storage: { getItem: () => JSON.stringify({}), setItem() {} }, onOpen() {}, onHide() {}, confirmStop: async () => true, setInterval: () => 1, clearInterval() {} });
    window.addRoomMessage = async text => {
      appendMessage('t0', text, { kind: 'resident', name: '相談役' });
      await roomView.refresh();
    };
    document.getElementById('room-host').append(roomView.element);
    const sidebar = document.createElement('div'); document.body.append(sidebar);
    roomView.syncSidebar({ body: sidebar, summary: document.createElement('span'), definitions: Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, name: `担当${i}` })), availability: { supported: true }, states: new Map() });
    roomView.setVisible(true);
  });
  await expect(page.locator('.resident-room article')).toHaveCount(20);
}

// スレッドはタイトルを押して開く一覧から選ぶ。
async function pickThread(page, id) {
  await page.locator('.resident-room-title').click();
  await page.locator(`.resident-room-threads [data-thread-id="${id}"]`).click();
}

// @title 途中を読んでいるときに送った返事を確認できる
// @step 上へ戻って返事し、未読がある場合は新着ボタンまたはスクロールで末尾へ進む。その後の新着を受ける。
// @check 未読なしなら返事が見え、未読ありなら位置・区切り・件数を保って送信を示す。読了後は通常の新着表示に戻る。
for (const unread of [0, 1, 3]) test(`A11: 未読${unread}件で返事した後の表示と読了`, async ({ page }) => {
  await mountRoom(page);
  const messages = page.locator('.resident-room-messages');
  const selected = page.locator('[data-thread-id="t0"]');
  const row = page.locator('#resident-room-open');
  // 初期の20件を実際に読み終えてから、返事時の未読件数を作る。
  await messages.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await expect(row).toHaveAttribute('aria-label', '相談ルーム、新着 580 件');
  const badgeBefore = await row.getAttribute('aria-label');
  await messages.evaluate(node => { node.scrollTop = 120; node.dispatchEvent(new Event('scroll')); });
  // 画面内で読んでいる発言を控え、区切りの撤去による scrollTop の補正と区別する。
  const reading = await messages.evaluate(node => {
    const frame = node.getBoundingClientRect();
    const article = [...node.querySelectorAll('article')].find(item => {
      const rect = item.getBoundingClientRect();
      return rect.top >= frame.top && rect.bottom <= frame.bottom;
    });
    return { seq: article.dataset.seq, top: article.getBoundingClientRect().top };
  });
  const readingTop = () => messages.locator(`article[data-seq="${reading.seq}"]`).evaluate(node => node.getBoundingClientRect().top);
  for (let i = 0; i < unread; i++) await page.evaluate(() => addRoomMessage('他者からの新着'));
  // refresh は更新を予約するため、本文への反映後に未読件数を控える。
  await expect(messages.locator('article')).toHaveCount(20 + unread);
  await expect.poll(async () => Math.abs(await readingTop() - reading.top)).toBeLessThanOrEqual(1);
  const badgeWithUnread = await row.getAttribute('aria-label');
  const dividerSeq = () => messages.locator('.resident-room-divider').filter({ hasText: 'ここから新着' }).evaluateAll(nodes => nodes.map(n => n.nextElementSibling.dataset.seq));
  await page.locator('.resident-room textarea').fill('送った返事');
  await page.getByRole('button', { name: '送信', exact: true }).click();
  await expect(messages.locator('article')).toHaveCount(21 + unread);
  if (!unread) {
    await expect.poll(() => messages.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
    await expect(messages.locator('article').last()).toBeInViewport();
    expect(await dividerSeq()).toEqual([]);
    await expect(row).toHaveAttribute('aria-label', badgeBefore);
  } else {
    const jump = page.getByRole('button', { name: `送った返事と新しい発言 ${unread} 件 ↓`, exact: true });
    await expect(jump).toBeVisible();
    await expect.poll(async () => Math.abs(await readingTop() - reading.top)).toBeLessThanOrEqual(1);
    expect(await dividerSeq()).toEqual(['21']);
    await expect(row).toHaveAttribute('aria-label', badgeWithUnread);
    await expect(selected.locator('.resident-room-unread')).toHaveText(`新着 ${unread}`);
    if (unread === 1) await jump.click();
    else await messages.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
    await expect(jump).toBeHidden();
    await expect(row).toHaveAttribute('aria-label', badgeBefore);
    await expect(selected.locator('.resident-room-unread')).toBeEmpty();
    // 既読後の新着には過去の送信表示を残さず、区切りも移す。
    await messages.evaluate(node => { node.scrollTop = 120; node.dispatchEvent(new Event('scroll')); });
    await page.evaluate(() => addRoomMessage('読了後の新着'));
    await expect(page.getByRole('button', { name: '新しい発言 1 件 ↓', exact: true })).toBeVisible();
    expect(await dividerSeq()).toEqual([String(22 + unread)]);
  }
});

// @title 相談ルームの一覧と本文のスクロールを復元する
// @step 一覧と本文を途中へ動かし、しまってDOMを外してから開き直す。
// @check 両方の位置が保たれ、末尾を見ていた場合には末尾へ戻る。
test('A1: 本文のスクロール位置・末尾追従を復元する', async ({ page }) => {
  await mountRoom(page);
  const messages = page.locator('.resident-room-messages');
  await messages.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await expect(page.locator('#resident-room-open')).toHaveAttribute('aria-label', '相談ルーム、新着 580 件');
  await messages.evaluate(node => { node.scrollTop = 150; node.dispatchEvent(new Event('scroll')); });
  const reopen = () => page.evaluate(() => {
    roomView.setVisible(false); roomView.element.remove();
    roomView.setVisible(true);
    document.getElementById('room-host').append(roomView.element); roomView.restorePosition();
  });
  await reopen();
  await expect.poll(() => messages.evaluate(node => node.scrollTop)).toBe(150);
  await messages.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await reopen();
  await expect.poll(() => messages.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
});

// @title 一時停止中に「返事を書く」を押すと案内先の「再開する」が分かる
// @step 要返事のある一時停止中のスレッドで、「返事を書く」をマウスで押す。
// @check 「再開する」にフォーカスが移り、枠が表示される。
test('#817: 一時停止中にマウスで「返事を書く」を押すと、「再開する」に枠が出る', async ({ page }) => {
  await mountRoom(page);
  await page.evaluate(() => {
    roomView.setVisible(false); roomView.element.remove(); roomView.row.remove();
    const body = { id: 'paused', title: '一時停止', stopped: true, deliveries: [], messages: [
      { seq: 1, at: 1, author: { kind: 'resident', id: 'haru', name: 'ハル' }, text: '確認です', mentions: [], awaitUserReply: true, userReplyState: 'waiting' },
    ] };
    const ipc = { on() {}, async invoke(name) {
      if (name === 'resident-room:list') return { ok: true, threads: [{ id: body.id, title: body.title, messageCount: 1, updatedAt: 1 }] };
      return { ok: true, thread: structuredClone(body) };
    } };
    roomView = VKResidentRoomView.create({ document, ipc, escapeLayers: VKEscapeLayer.createEscapeLayerStack(document), storage: { getItem: () => '{}', setItem() {} }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
    document.getElementById('room-host').append(roomView.element);
    roomView.setVisible(true);
  });
  await page.getByRole('button', { name: 'ハルに返事を書く' }).click();
  const resume = page.getByRole('button', { name: '再開する', exact: true });
  await expect(resume).toBeFocused();
  await expect(resume).toHaveCSS('outline-style', 'solid');
});

// @title タイトルと作業ペインの一覧はキーで操作して閉じられる
// @step 会話のタイトルを押してスレッド一覧を開き、下キーで移動してから Esc で閉じる。
// @check 選択中のスレッドにフォーカスがあり、一覧は列の内側に収まり、閉じるとタイトルへフォーカスが戻る。
test('#816: スレッド一覧の開閉とキー操作', async ({ page }) => {
  await mountRoom(page, 600);
  const title = page.locator('.resident-room-title'), menu = page.locator('.resident-room-threads');
  await expect(menu).toBeHidden();
  await title.click();
  await expect(title).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.locator('[aria-current="true"]')).toBeFocused();
  await page.keyboard.press('End');
  await expect(menu.getByRole('button', { name: '新しいスレッドを始める' })).toBeFocused();
  const inside = await menu.evaluate(node => {
    const box = node.getBoundingClientRect(), room = node.closest('.resident-room').getBoundingClientRect();
    return box.left >= room.left && box.right <= room.right;
  });
  expect(inside).toBe(true);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(title).toBeFocused();
});

// @title メンション候補のキー選択を枠内に保つ
// @step 12件の候補を開き、下キーで末尾まで選んでから上キーで戻る。
// @check 選択中の候補の上下端が候補枠に収まる。
test('A8: キーで選んだ候補を候補枠の中へスクロールする', async ({ page }) => {
  await mountRoom(page);
  const input = page.locator('.resident-room textarea'); await input.fill('@');
  for (let i = 0; i < 11; i++) await input.press('ArrowDown');
  const inFrame = () => page.evaluate(() => {
    const input = document.querySelector('.resident-room textarea');
    const item = document.getElementById(input.getAttribute('aria-activedescendant')).getBoundingClientRect();
    const frame = document.querySelector('.resident-room-options').getBoundingClientRect();
    return item.top >= frame.top && item.bottom <= frame.bottom;
  });
  await expect.poll(inFrame).toBe(true);
  for (let i = 0; i < 11; i++) await input.press('ArrowUp');
  await expect.poll(inFrame).toBe(true);
});

// @title 未読の区切りから読み始め、末尾を見て既読にする
// @step 多い未読を開き、末尾ボタンで読む。閉じた間の短い新着を開き直し、続けて発言を追加する。
// @check 区切りが本文枠上部にあり新着が残る。短い新着は操作なしで既読になり、続く発言にも末尾追従して既読になる。
test('C1: 多い未読は区切りから開き、短い未読は表示だけで既読になる', async ({ page }) => {
  await mountRoom(page);
  const messages = page.locator('.resident-room-messages');
  const row = page.locator('#resident-room-open');
  const divider = page.getByText('ここから新着', { exact: true });
  await expect(divider).toBeInViewport();
  const offset = await divider.evaluate(node => node.getBoundingClientRect().top - document.querySelector('.resident-room-messages').getBoundingClientRect().top);
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(offset).toBeLessThanOrEqual(24);
  await expect(row).toHaveAttribute('aria-label', '相談ルーム、新着 600 件');
  await expect(page.locator('[data-thread-id="t0"] .resident-room-unread')).toHaveText('新着 20');
  const jump = page.getByRole('button', { name: '新しい発言 20 件 ↓', exact: true });
  await expect(jump).toBeVisible();
  await page.evaluate(() => roomView.refresh());
  await expect(divider).toBeInViewport();
  await jump.click();
  await expect(row).toHaveAttribute('aria-label', '相談ルーム、新着 580 件');
  await expect(jump).toBeHidden();
  await page.evaluate(async () => { roomView.setVisible(false); await addRoomMessage('短い新着'); });
  // 非表示中の一覧読み直しが完了したことを件数で待つ。
  await expect(row).toHaveAttribute('aria-label', '相談ルーム、新着 581 件');
  await page.evaluate(() => roomView.setVisible(true));
  await expect(messages.locator('article')).toHaveCount(21);
  await expect(row).toHaveAttribute('aria-label', '相談ルーム、新着 580 件');
  await expect(messages.locator('article').last()).toBeInViewport();
  await page.evaluate(() => addRoomMessage('短い未読を読んだ後の新着\n'.repeat(40)));
  await expect(messages.locator('article')).toHaveCount(22);
  await expect.poll(() => messages.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThanOrEqual(48);
  await expect(row).toHaveAttribute('aria-label', '相談ルーム、新着 580 件');
  await expect(page.locator('[data-thread-id="t0"] .resident-room-unread')).toBeEmpty();
  await expect(jump).toBeHidden();
});

// @title 読了済みの新着区切りが外れても読んでいる行を保つ
// @step 未読を読み終えて本文の途中へ戻り、新しい発言を受ける。
// @check 画面より上の古い区切りが外れても、途中の発言の画面上の位置が変わらない。
test('A12: 読了済みの区切りが外れても読んでいる行の位置を保つ', async ({ page }) => {
  await mountRoom(page);
  const messages = page.locator('.resident-room-messages');
  await page.getByRole('button', { name: '新しい発言 20 件 ↓', exact: true }).click();
  await expect(page.locator('#resident-room-open')).toHaveAttribute('aria-label', '相談ルーム、新着 580 件');
  const anchor = messages.locator('article[data-seq="10"]');
  await anchor.evaluate(node => {
    const container = node.parentElement;
    container.scrollTop += node.getBoundingClientRect().top - container.getBoundingClientRect().top - 80;
    container.dispatchEvent(new Event('scroll'));
  });
  // レイアウトとアンカーが確定してから、区切りを削除する読み直しを起こす。
  await expect(anchor).toBeInViewport();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const before = await anchor.evaluate(node => node.getBoundingClientRect().top);
  await page.evaluate(() => addRoomMessage('次の新着'));
  await expect(messages.locator('article')).toHaveCount(21);
  expect(await page.getByText('ここから新着', { exact: true }).evaluate(node => node.nextElementSibling.dataset.seq)).toBe('21');
  await expect.poll(async () => Math.abs(await anchor.evaluate(node => node.getBoundingClientRect().top) - before)).toBeLessThanOrEqual(1);
});

// @title 変換中の読み取り失敗から下書きを復元する
// @step CDPで日本語を変換中に本文を失敗させ、回復後に追記・候補選択・送信する。
// @check 元の文を保ち、別スレッドには混ざらず、候補と送信キーが使える。
test('A14: IME変換中の読み取り失敗後も下書きと入力操作を保つ', async ({ page }) => {
  await mountRoom(page);
  const input = page.locator('.resident-room textarea');
  await input.fill('前文'); await input.focus();
  await input.evaluate(node => {
    window.imeEvents = [];
    for (const type of ['compositionstart', 'compositionend']) node.addEventListener(type, () => imeEvents.push(type));
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'へんかん', selectionStart: 4, selectionEnd: 4 });
  await expect(input).toHaveValue('前文へんかん');
  await page.evaluate(() => { window.failRoomRead = true; roomView.refresh(); });
  await expect(input).toBeHidden();
  await page.evaluate(() => { window.failRoomRead = false; roomView.refresh(); });
  await expect(input).toBeVisible(); await expect(input).toHaveValue('前文へんかん');
  console.log('A14 composition events after hide/recovery:', await page.evaluate(() => imeEvents));
  await pickThread(page, 't1'); await expect(input).toHaveValue('');
  await pickThread(page, 't0'); await expect(input).toHaveValue('前文へんかん');
  await input.press('End'); await input.pressSequentially(' @');
  await expect(page.getByRole('option').first()).toBeVisible();
  await page.getByRole('option', { name: '担当0', exact: true }).click();
  await expect(input).toHaveValue('前文へんかん @担当0 ');
  await input.press('Control+Enter');
  await expect(page.locator('.resident-room-message-text').last()).toHaveText('前文へんかん @担当0 ');
  await expect(input).toHaveValue('');
  await cdp.detach();
});


// 初回応答を任意に保留し、マシン速度に依存せず読み込み中の操作を検証する。
async function mountLoadingRoom(page, count, channel = 'list') {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.setContent('<button id="outside">別の操作</button><main id="room-host" style="display:flex;height:700px"></main>');
  await page.addStyleTag({ path: path.join(__dirname, '../../renderer/residentRoom.css') });
  for (const file of ['escapeLayer.js', 'residentRoomModel.js', 'residentRoomView.js']) await page.addScriptTag({ path: path.join(__dirname, '../../renderer', file) });
  await page.evaluate(({ count, channel }) => {
    const threads = Array.from({ length: count }, (_, i) => ({ id: `t${i}`, title: `相談 ${i}`, messageCount: 1, updatedAt: 1 }));
    window.roomCalls = [];
    let release, held = true;
    const gate = new Promise(resolve => { release = resolve; });
    window.releaseRoom = (fail = false) => { held = false; release(fail); };
    const ipc = { on() {}, async invoke(name, value) {
      roomCalls.push({ name, value });
      if (name === `resident-room:${channel}` && held) {
        window.roomReadPending = true;
        // 最低400msと明示解放の両方を待ち、初回読み取りの遅延を再現する。
        const [fail] = await Promise.all([gate, new Promise(resolve => setTimeout(resolve, 400))]);
        if (fail) return { ok: false, message: '初回の読み取り失敗' };
      }
      if (name === 'resident-room:list') return { ok: true, threads, corrupt: [], unavailable: [] };
      return { ok: true, thread: { id: value, title: `相談 ${value.slice(1)}`, messages: [{ seq: 1, at: 1, author: { kind: 'human' }, text: value, mentions: [] }], deliveries: [] } };
    } };
    window.roomView = VKResidentRoomView.create({ document, ipc, escapeLayers: VKEscapeLayer.createEscapeLayerStack(document), storage: { getItem: () => '{}', setItem() {} }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
    document.getElementById('room-host').append(roomView.element);
    roomView.setVisible(true);
  }, { count, channel });
  await expect.poll(() => page.evaluate(() => window.roomReadPending)).toBe(true);
}

// @title 初回読み込み中の入力消失を防ぐ
// @step 一覧または本文の初回応答を保留し、読み終わってから入力して再取得・再表示する。
// @check 読み込み中は入力できず、確定後の下書き・選択範囲・フォーカスを保持する。
for (const [count, channel] of [[0, 'list'], [2, 'list'], [2, 'read']]) test(`E3: ${count}スレッド・${channel}の初回応答と下書き`, async ({ page }) => {
  await mountLoadingRoom(page, count, channel);
  const input = page.locator('.resident-room textarea');
  // 応答を解放する前の DOM 状態を直接調べ、assertion の待ちで競合を隠さない。
  expect(await input.isVisible()).toBe(false);
  await expect(page.locator('.resident-room-messages')).toHaveText('読み込んでいます…');
  await page.evaluate(() => releaseRoom());
  await expect(input).toBeVisible(); await expect(input).toBeFocused();
  await input.fill('読み込み直後の下書き');
  await input.evaluate(node => node.setSelectionRange(2, 5));
  await page.evaluate(() => roomView.refresh());
  await expect.poll(() => page.evaluate(() => roomCalls.filter(c => c.name === 'resident-room:list').length)).toBeGreaterThanOrEqual(2);
  await expect(input).toHaveValue('読み込み直後の下書き');
  await page.evaluate(() => { roomView.setVisible(false); roomView.setVisible(true); });
  await expect(input).toBeFocused(); await expect(input).toHaveValue('読み込み直後の下書き');
  expect(await input.evaluate(node => [node.selectionStart, node.selectionEnd])).toEqual([2, 5]);
});

// @title 初回読み込みの失敗から回復する
// @step 初回応答を失敗させて再取得する。
// @check 失敗中は入力を隠し、回復後は入力できる。
for (const channel of ['list', 'read']) test(`E3: ${channel}の初回失敗から回復`, async ({ page }) => {
  await mountLoadingRoom(page, 2, channel);
  await page.evaluate(() => releaseRoom(true));
  await expect(page.locator('.resident-room-detail')).toContainText('初回の読み取り失敗');
  await expect(page.locator('textarea')).toBeHidden();
  await page.evaluate(() => roomView.refresh());
  await expect(page.locator('textarea')).toBeVisible();
  await page.locator('textarea').fill('回復後の相談');
  await expect(page.locator('textarea')).toHaveValue('回復後の相談');
});

// @title 読み込み中の移動先を保つ
// @step 応答待ちに閉じる・新規作成・別スレッド選択を行ってから応答を解放する。
// @check 古い応答がフォーカスや宛先を上書きしない。
for (const action of ['hide', 'new', 'select']) test(`E3: 初回読み込み中の${action}`, async ({ page }) => {
  await mountLoadingRoom(page, 2, action === 'hide' ? 'list' : 'read');
  if (action === 'hide') {
    await page.evaluate(() => roomView.setVisible(false));
    await page.locator('#outside').focus();
  } else if (action === 'new') {
    await page.locator('.resident-room-title').click();
    await page.locator('.resident-room-new-thread').click();
  }
  else await pickThread(page, 't1');
  await page.evaluate(() => releaseRoom());
  await expect.poll(() => page.evaluate(() => roomCalls.filter(c => c.name === 'resident-room:list').length)).toBeGreaterThanOrEqual(2);
  if (action === 'hide') await expect(page.locator('#outside')).toBeFocused();
  else {
    const input = page.locator('textarea');
    await expect(input).toBeVisible(); await expect(input).toBeFocused();
    await expect(page.locator('label')).toHaveText(action === 'new' ? '新しいスレッドを始める' : '「相談 1」への返事');
    await input.fill('選んだ宛先の下書き'); await page.evaluate(() => roomView.refresh());
    await expect(input).toHaveValue('選んだ宛先の下書き');
  }
});

// @title 狭い本文でも作業ペイン番号と状態をひとまとまりで読む
// @step 本文幅を320・390・639pxに変え、長い目的を含む記録の状態を通知で更新する。
// @check 番号と状態は途中改行せず、目的は横にはみ出さない。閉鎖時は表示ボタンを外して記録へフォーカスを戻す。
test('F1: 作業記録の番号と状態を分断せず長い目的を枠内に収める', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 1000 });
  await page.setContent('<main id="room-host" style="display:flex;height:960px;width:320px"></main>');
  await page.addStyleTag({ content: 'body { margin: 0; }' });
  await page.addStyleTag({ path: path.join(__dirname, '../../renderer/residentRoom.css') });
  for (const file of ['escapeLayer.js', 'residentRoomModel.js', 'residentRoomView.js']) await page.addScriptTag({ path: path.join(__dirname, '../../renderer', file) });
  const purposes = ['確認', '長い目的の表示と折り返しを確認するための作業'.repeat(4), 'https://example.test/' + 'a1B2'.repeat(60) + '<img src=x>'];
  await page.evaluate(purposes => {
    const messages = purposes.map((purpose, index) => ({ seq: index + 1, at: 1, author: { kind: 'system' }, text: '相談役の作業記録', mentions: [],
      workPane: { key: `work${index}`, pane: 7 + index, purpose, state: 'busy' } }));
    const handlers = {};
    const ipc = { on(name, handler) { handlers[name] = handler; }, async invoke(name) {
      if (name === 'resident-room:list') return { ok: true, threads: [{ id: 'work', title: '作業の相談', messageCount: messages.length, updatedAt: 1 }], corrupt: [], unavailable: [] };
      return { ok: true, thread: { id: 'work', title: '作業の相談', messages: structuredClone(messages), deliveries: [] } };
    } };
    window.updateWorkState = state => handlers['resident-room:work-panes-changed'](messages.map(message => ({ key: message.workPane.key, state })));
    const view = VKResidentRoomView.create({ document, ipc, escapeLayers: VKEscapeLayer.createEscapeLayerStack(document), storage: { getItem: () => '{}', setItem() {} }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
    document.getElementById('room-host').append(view.element); view.setVisible(true);
  }, purposes);
  const summaries = page.locator('.resident-room-work-summary');
  await expect(summaries).toHaveCount(purposes.length);
  await pickThread(page, 'work');
  await expect(summaries).toHaveCount(purposes.length);
  // 状態通知で既存の番号・目的・ボタンを作り直していないことも確かめる。
  await page.evaluate(() => { window.firstWorkLabel = document.querySelector('.resident-room-work-summary').firstChild; });
  for (const width of [320, 390, 639]) {
    await page.locator('#room-host').evaluate((node, width) => { node.style.width = `${width}px`; }, width);
    await expect(page.locator('.resident-room-detail')).toHaveJSProperty('clientWidth', width);
    for (const [state, label] of [['busy', '処理中'], ['idle', '待機中'], ['waiting', '入力待ち'], ['failed', '起動に失敗しました'], ['closed', '閉じました']]) {
      await page.evaluate(() => updateWorkState('busy'));
      const show = page.getByRole('button', { name: 'ペイン 7 を表示', exact: true });
      await show.focus();
      await page.evaluate(state => updateWorkState(state), state);
      await expect(summaries).toHaveText(purposes.map((purpose, index) => `ペイン ${7 + index}「${purpose}」・${label}`));
      const geometry = await summaries.evaluateAll(nodes => nodes.map(node => {
        const frame = node.closest('article').getBoundingClientRect();
        const range = document.createRange(); range.selectNodeContents(node);
        const fits = [...range.getClientRects()].every(rect => rect.left >= frame.left && rect.right <= frame.right);
        // テキストの行断片を測り、nowrapというCSS指定そのものを検証するだけにしない。
        const lines = [node.firstChild, node.lastChild].map(span => {
          range.selectNodeContents(span);
          return new Set([...range.getClientRects()].map(rect => rect.top)).size;
        });
        return { fits, lines };
      }));
      expect(geometry, `${width}px / ${label}`).toEqual(purposes.map(() => ({ fits: true, lines: [1, 1] })));
      expect(await page.evaluate(() => document.querySelector('.resident-room-work-summary').firstChild === firstWorkLabel)).toBe(true);
      await expect(page.locator('.resident-room-work-summary img')).toHaveCount(0);
      if (state === 'closed') {
        await expect(show).toHaveCount(0);
        await expect(page.locator('article').first()).toBeFocused();
      } else await expect(show).toBeFocused();
      const screenshot = testInfo.outputPath(`work-summary-${width}px-${state}.png`);
      await page.screenshot({ path: screenshot });
      await testInfo.attach(`work-summary-${width}px-${state}`, { path: screenshot, contentType: 'image/png' });
    }
  }
});

// @title 要返事の発言に位置を合わせて返事する
// @step 長いスレッドの要返事を開き、返事を書く。240pxのサイドバーを表示する。
// @check 最古の要返事が見え、下書きが残り、件数の札が枠内に収まる。上限後の辞退と復帰でもフォーカス枠が一覧内に見え、外枠がずれない。別の発言へスクロール後は更新で引き戻されず、末尾では新着へ追従する。
test('要返事の位置合わせと240pxサイドバー', async ({ page }) => {
  await mountRoom(page);
  await page.evaluate(() => {
    roomView.setVisible(false);
    const original = roomView.element;
    original.remove();
    const body = { id: 'waiting', title: '利用者への確認', replyCount: 2, deliveries: [], messages: Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, at: 1, author: { kind: 'resident', id: 'haru', name: 'ハル' }, text: `発言 ${i}\n`.repeat(8), mentions: [], ...(i === 7 || i === 20 ? { awaitUserReply: true, userReplyState: 'waiting' } : i === 8 ? { awaitUserReply: true, userReplyState: 'answered' } : {}) })) };
    window.replyScrollReads = 0;
    const ipc = { on() {}, async invoke(name, value) {
      if (name === 'resident-room:list') return { ok: true, threads: [{ id: body.id, title: body.title, messageCount: body.messages.length, replyCount: body.replyCount, updatedAt: 1 }] };
      if (name === 'resident-room:dismiss') {
        body.messages.find(message => message.seq === value.seq).userReplyState = value.dismissed ? 'dismissed' : 'waiting';
        body.replyCount = body.messages.filter(message => message.userReplyState === 'waiting').length;
        return { ok: true };
      }
      if (name === 'resident-room:preview') return { ok: true, recipients: [{ id: 'haru', name: 'ハル' }], count: 2 };
      window.replyScrollReads++;
      return { ok: true, thread: structuredClone(body) };
    } };
    roomView = VKResidentRoomView.create({ document, ipc, escapeLayers: VKEscapeLayer.createEscapeLayerStack(document), storage: { getItem: () => '{}', setItem() {} }, onOpen() {}, onHide() {}, confirmStop: async () => true, setInterval: () => 1, clearInterval() {} });
    window.appendReplyScrollMessage = async () => {
      body.messages.push({ seq: body.messages.length + 1, at: 2, author: { kind: 'resident', id: 'haru', name: 'ハル' }, text: '続く新着\n'.repeat(50), mentions: [] });
      await roomView.refresh();
    };
    window.prepareReplyRemoval = async () => {
      body.limitReached = false;
      await roomView.refresh();
    };
    window.answerFocusedReply = async () => {
      body.messages[7].userReplyState = 'answered'; body.replyCount = 0;
      await roomView.refresh();
    };
    window.limitReplyThread = async () => {
      body.limitReached = true; body.maxRounds = 3; body.replyCount = 1;
      body.messages[20].userReplyState = 'answered';
      await roomView.refresh();
    };
    document.getElementById('room-host').append(roomView.element);
    const sidebar = document.createElement('div'); sidebar.style.width = '240px'; document.body.append(sidebar);
    roomView.syncSidebar({ body: sidebar, summary: document.createElement('span'), definitions: [{ id: 'haru', name: 'ハル' }], states: new Map(), availability: { supported: true } });
    roomView.setVisible(true);
  });
  const message = page.locator('article[data-seq="8"]'); await expect(message).toBeInViewport();
  // @step #785 UX-785-12: 名前と箱の幅を変え、辞退・復帰のボタン組も折り返す。
  // @check 狭い箱では両端が揃って枠内に収まり、広い箱では元の幅で横に並ぶ。単独ボタンは広がらない。
  const controls = message.locator('.resident-room-actions');
  const write = controls.locator('button').first();
  const originalLabel = await write.textContent();
  const geometry = () => controls.evaluate(node => ({
    frame: node.closest('article').getBoundingClientRect().toJSON(),
    buttons: [...node.querySelectorAll('button')].map(button => button.getBoundingClientRect().toJSON()),
  }));
  const natural = (await geometry()).buttons;
  await message.evaluate((node, width) => { node.style.width = `${width + parseFloat(getComputedStyle(node).paddingLeft)}px`; }, Math.max(...natural.map(button => button.width)));
  for (const label of [originalLabel, `${'長い名前の相談役'.repeat(12)}に返事を書く`, `${'LongResidentName'.repeat(12)}に返事を書く`]) {
    for (const width of [600, 540]) {
      await page.setViewportSize({ width, height: 900 });
      for (const state of ['返事をしない', '要返事に戻す']) {
        await write.evaluate((node, text) => { node.textContent = text; }, label);
        await expect(write).toBeVisible();
        const { frame, buttons: [first, second] } = await geometry();
        expect(second.top).toBeGreaterThanOrEqual(first.bottom);
        expect(first.left).toBeCloseTo(second.left, 1);
        expect(first.right).toBeCloseTo(second.right, 1);
        expect(first.left).toBeGreaterThan(frame.left);
        expect(first.right).toBeLessThanOrEqual(frame.right + 0.5);
        expect(await write.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await message.getByRole('button', { name: state, exact: true }).click();
        await expect(message.getByRole('button', { name: state === '返事をしない' ? '要返事に戻す' : '返事をしない', exact: true })).toBeFocused();
      }
    }
  }
  await write.evaluate((node, text) => { node.textContent = text; }, originalLabel);
  await message.evaluate(node => { node.style.width = ''; });
  await page.setViewportSize({ width: 1280, height: 900 });
  const wide = (await geometry()).buttons;
  for (const [index, button] of wide.entries()) expect(button.width).toBeCloseTo(natural[index].width, 1);
  expect(wide[0].top).toBeCloseTo(wide[1].top, 1);
  expect(wide[1].left).toBeGreaterThan(wide[0].right);
  // 箱だけを狭めても同じ判定になり、単独の操作は自然幅を保つ。
  await message.evaluate(node => { node.style.width = `${node.querySelector('button').getBoundingClientRect().width + parseFloat(getComputedStyle(node).paddingLeft)}px`; });
  const narrow = (await geometry()).buttons;
  expect(narrow[0].left).toBeCloseTo(narrow[1].left, 1);
  expect(narrow[0].right).toBeCloseTo(narrow[1].right, 1);
  await message.evaluate(node => { node.style.width = ''; });
  const toggle = controls.locator('button').last();
  await toggle.evaluate(node => { node.hidden = true; });
  expect((await geometry()).buttons[0].width).toBeCloseTo(wide[0].width, 1);
  await toggle.evaluate(node => { node.hidden = false; });
  await page.setViewportSize({ width: 1100, height: 800 });
  // #785 R2: 状態文は待っている時だけ注意色を使う。
  const waitingColor = await message.locator('.resident-room-reply > p').evaluate(node => getComputedStyle(node).color);
  await expect(page.locator('article[data-seq="9"] .resident-room-reply > p')).toHaveText('返事済み');
  const repliedColor = await page.locator('article[data-seq="9"] .resident-room-reply > p').evaluate(node => getComputedStyle(node).color);
  expect(waitingColor).not.toBe(repliedColor);
  expect(repliedColor).toBe(await page.locator('#resident-room-hint').evaluate(node => getComputedStyle(node).color));
  const input = page.locator('.resident-room textarea'); await input.fill('書きかけ');
  await message.getByRole('button', { name: 'ハルに返事を書く' }).click();
  await expect(input).toHaveValue('@ハル 書きかけ'); await expect(input).toBeFocused();
  await expect(page.locator('#resident-room-hint')).toContainText('2 件が返事済み');
  const row = page.locator('.resident-room-row').last();
  await expect(row).toContainText('要返事 2');
  expect(await row.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  // #785 A18 / U6: 末尾以外で最後の要返事を辞退し、広がった一覧の下側から戻す。
  await page.evaluate(() => limitReplyThread());
  const messages = page.locator('.resident-room-messages');
  const placeToggle = async () => message.getByRole('button', { name: /返事をしない|要返事に戻す/ }).evaluate(node => {
    const container = node.closest('.resident-room-messages');
    container.scrollTop += node.getBoundingClientRect().bottom - container.getBoundingClientRect().bottom + 8;
    container.dispatchEvent(new Event('scroll'));
  });
  const outerPosition = () => page.evaluate(() => ({ page: scrollY, host: document.getElementById('room-host').scrollTop, room: roomView.element.scrollTop }));
  const focusedWithinList = () => page.evaluate(() => {
    const target = document.activeElement, container = target.closest('.resident-room-messages');
    if (!container) return false;
    const frame = container.getBoundingClientRect(), rect = target.getBoundingClientRect(), style = getComputedStyle(target);
    const outline = Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset));
    return rect.top - outline >= frame.top - 1 && rect.bottom + outline <= frame.bottom + 1;
  });
  await placeToggle();
  expect(await messages.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeGreaterThan(48);
  const outer = await outerPosition();
  await message.getByRole('button', { name: '返事をしない', exact: true }).click();
  await expect(input).toBeHidden();
  await expect(message.getByRole('button', { name: '要返事に戻す' })).toBeFocused();
  await expect.poll(focusedWithinList).toBe(true);
  expect(await outerPosition()).toEqual(outer);
  await placeToggle();
  await message.getByRole('button', { name: '要返事に戻す' }).click();
  await expect(input).toBeVisible();
  await expect(message.getByRole('button', { name: '返事をしない', exact: true })).toBeFocused();
  await expect.poll(focusedWithinList).toBe(true);
  // 操作直後の位置を、後続の読み直しでも保つ。
  const readsBeforeFocusRefresh = await page.evaluate(() => replyScrollReads);
  await page.evaluate(() => roomView.refresh());
  await expect.poll(() => page.evaluate(() => replyScrollReads)).toBeGreaterThan(readsBeforeFocusRefresh);
  await expect.poll(focusedWithinList).toBe(true);
  expect(await outerPosition()).toEqual(outer);
  // #785 E2: フォーカスを残して別の発言へ移動した後は、更新で引き戻さない。
  await messages.evaluate(node => { node.scrollTop += node.clientHeight * 2; node.dispatchEvent(new Event('scroll')); });
  await expect(message.getByRole('button', { name: '返事をしない', exact: true })).not.toBeInViewport();
  const readingPosition = await messages.evaluate(node => node.scrollTop);
  const readsBeforeScrollRefresh = await page.evaluate(() => replyScrollReads);
  await page.evaluate(() => roomView.refresh());
  await expect.poll(() => page.evaluate(() => replyScrollReads)).toBeGreaterThan(readsBeforeScrollRefresh);
  expect(await messages.evaluate(node => node.scrollTop)).toBe(readingPosition);
  await expect(message.getByRole('button', { name: '返事をしない', exact: true })).toBeFocused();
  // #785 U7: 選択中ボタンが消えても同じ発言へ選択を移し、外枠と一覧の位置を保つ。
  await page.evaluate(() => prepareReplyRemoval());
  await message.getByRole('button', { name: '返事をしない', exact: true }).evaluate(node => {
    const article = node.closest('article'), container = article.closest('.resident-room-messages');
    container.scrollTop += article.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientTop;
    node.focus({ preventScroll: true }); container.dispatchEvent(new Event('scroll'));
  });
  const beforeRemoval = await messages.evaluate(node => node.scrollTop);
  await page.evaluate(() => answerFocusedReply());
  await expect(message).toBeFocused();
  await expect(message).toHaveAttribute('tabindex', '-1');
  expect(await messages.evaluate(node => node.scrollTop)).toBe(beforeRemoval);
  expect(await outerPosition()).toEqual(outer);
  // 末尾を読む操作を経た新着でも、古いボタンより末尾追従を優先する。
  await messages.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  await page.evaluate(() => appendReplyScrollMessage());
  await expect(page.locator('.resident-room article')).toHaveCount(31);
  expect(await messages.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
  expect(await outerPosition()).toEqual(outer);
});

// @title 短い要返事を開いて続く新着を読む
// @step 1発言の要返事を開き、スクロール操作なしで長い新着を受ける。
// @check 最初の発言と続く新着が既読になり、本文が末尾へ追従する。
test('#785: 短い要返事の既読と新着への末尾追従', async ({ page }) => {
  await mountRoom(page);
  await page.evaluate(() => {
    roomView.setVisible(false); roomView.element.remove(); roomView.row.remove();
    const body = { id: 'waiting', title: '短い確認', replyCount: 1, deliveries: [], messages: [
      { seq: 1, at: 1, author: { kind: 'resident', id: 'haru', name: 'ハル' }, text: '確認です', mentions: [], awaitUserReply: true, userReplyState: 'waiting' },
    ] };
    const ipc = { on() {}, async invoke(name) {
      if (name === 'resident-room:list') return { ok: true, threads: [{ id: body.id, title: body.title, messageCount: body.messages.length, replyCount: 1, updatedAt: 1 }] };
      if (name === 'resident-room:preview') return { ok: true, recipients: [{ id: 'haru', name: 'ハル' }], count: 1 };
      return { ok: true, thread: structuredClone(body) };
    } };
    roomView = VKResidentRoomView.create({ document, ipc, escapeLayers: VKEscapeLayer.createEscapeLayerStack(document), storage: { getItem: () => '{}', setItem() {} }, onOpen() {}, onHide() {}, confirmStop: async () => true, setInterval: () => 1, clearInterval() {} });
    window.appendWaitingMessage = () => {
      body.messages.push({ seq: 2, at: 2, author: { kind: 'resident', id: 'haru', name: 'ハル' }, text: '新着の長い報告\n'.repeat(100), mentions: [] });
      roomView.refresh();
    };
    document.getElementById('room-host').append(roomView.element);
    const sidebar = document.createElement('div'); document.body.append(sidebar);
    roomView.syncSidebar({ body: sidebar, summary: document.createElement('span'), definitions: [{ id: 'haru', name: 'ハル' }], states: new Map(), availability: { supported: true } });
    roomView.setVisible(true);
  });
  const row = page.locator('#resident-room-open'), messages = page.locator('.resident-room-messages');
  await expect(page.locator('.resident-room article')).toHaveCount(1);
  await expect(row).toHaveAttribute('aria-label', '相談ルーム、要返事 1 件');
  await page.evaluate(() => appendWaitingMessage());
  await expect(page.locator('.resident-room article')).toHaveCount(2);
  await expect.poll(() => messages.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
  await expect(row).toHaveAttribute('aria-label', '相談ルーム、要返事 1 件');
});

// @title #796 配達待ちの注記から常駐ペインを確認する
// @step 隔離HOMEに5分超の相談と入力中の偽CLIを用意し、しまった状態の件数からペインを開く。
// @check 実IPC・描画を通して常駐ペインが会話の横に開き、相談へ戻っても下書きを保持し、配達後に注記と件数を消す。
test('claude: #796 配達待ちをサイドバーで見つけ、常駐ペインを開いて相談へ戻る', async () => {
  test.setTimeout(180000);
  let running;
  const id = '00000000-0000-4000-8000-000000000796';
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'room-delivery-wait-', isolatedProfile: true, launchAi: true, env: { SHELL: '/bin/zsh' },
      config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome, notifyOnWaiting: false }),
      seedHome: home => {
        seedRoom(home, [{ id: 'delay-haru', name: 'ハル', role: '相談', persona: '丁寧', engine: 'claude', model: 'sonnet', knowledge: [] }]);
        // 偽CLIの入力欄だけを保留状態で開始する。実データと実CLIには触れない。
        const cli = path.join(home.tmpHome, 'bin', 'claude');
        fs.writeFileSync(cli, fs.readFileSync(cli, 'utf8').replace("let typed = '';", "let typed = '保留中の入力';"), { mode: 0o755 });
        const at = Date.now() - 360000, folder = path.join(home.configDir, 'resident-agents');
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, `room-${id}.json`), JSON.stringify({ version: 1, id, title: '配達待ちの相談', createdAt: at, updatedAt: at, stopped: false, limitReached: false, countedMessages: 0,
          participants: ['delay-haru'], messages: [{ seq: 1, at, counted: false, author: { kind: 'human', name: '利用者' }, text: '@ハル 相談', mentions: [{ id: 'delay-haru', name: 'ハル', status: 'queued' }] }],
          deliveries: [{ key: 'm1:delay-haru', seq: 1, to: 'delay-haru', kind: 'message', state: 'unread', at }] }), { mode: 0o600 });
      },
    });
    const { win } = running;
    await win.evaluate(() => setSidebarOpen(true));
    const sidebar = win.locator('#resident-room-open');
    await expect(sidebar).toContainText('配達待ち 1', { timeout: 60000 });
    await sidebar.click();
    const room = win.locator('.resident-room'), wait = room.locator('.resident-room-delivery-wait');
    await expect(wait).toContainText('書きかけの文字', { timeout: 60000 });
    const input = room.locator('textarea'); await input.fill('相談の下書き');
    const open = wait.getByRole('button', { name: 'ハルの常駐ペインを開く' });
    await open.focus();
    await expect.poll(() => open.evaluate(node => document.activeElement === node)).toBe(true);
    await open.click();
    const state = await win.evaluate(async () => (await VKIpc.invoke('resident-agents:states')).find(s => s.id === 'delay-haru'));
    const paneId = await win.evaluate(termId => Object.keys(terminals).find(id => String(terminals[id].termId) === String(termId)), state.termId);
    const pane = win.locator(`.pane[data-id="${paneId}"]`);
    await expect(pane).toBeVisible();
    // #816 相談ルームは列として残り、開いた常駐ペインは会話の左に並ぶ。入力先はペインへ移る。
    await expect(room).toBeVisible();
    await expect.poll(() => pane.evaluate(node => node.contains(document.activeElement))).toBe(true);
    expect((await pane.boundingBox()).x + (await pane.boundingBox()).width).toBeLessThanOrEqual((await room.boundingBox()).x);
    await sidebar.click();
    await expect.poll(() => room.evaluate(node => node.contains(document.activeElement))).toBe(true);
    await expect(input).toHaveValue('相談の下書き');
    await win.evaluate(termId => VKIpc.send('terminal:input', termId, '\r'), state.termId);
    await expect(wait).toHaveCount(0, { timeout: 60000 });
    await expect(sidebar).not.toContainText('配達待ち');
    await expect(input).toHaveValue('相談の下書き');
  } finally { if (running) await closeApp(running); }
});

// @title #796 件数の文字サイズと宛先別の余白をそろえる
// @step 通常幅と600pxで通常・混在・二人の頼み直しを操作失敗の前後で表示する。
// @check 件数は12pxで改行せず、宛先内より本文境界・宛先間・共通案内前が広い。
test('#796 配達待ちの件数と宛先のまとまりを実寸で確認する', async ({ page }) => {
  await page.setContent('<div id="sidebar"></div><span id="summary"></span><main style="display:flex;height:800px"></main>');
  await page.addStyleTag({ path: path.join(__dirname, '../../renderer/residentRoom.css') });
  for (const file of ['../utils/residentRoomDelay.js', 'escapeLayer.js', 'residentRoomModel.js', 'residentRoomView.js']) {
    await page.addScriptTag({ path: path.join(__dirname, '../../renderer', file) });
  }
  await page.evaluate(() => {
    const at = Date.now() - 420000;
    const messages = [1, 2, 3, 4, 5, 6].map(seq => ({ seq, at, author: { kind: 'human' }, text: '相談の本文', mentions: [] }));
    const delivery = (seq, to, waitReason) => ({ seq, to, residentName: to, kind: 'message', state: 'unread', at, waitChecked: true, waitReason });
    const deliveries = [delivery(1, 'ハル', 'waiting'), delivery(1, 'ナツ', 'waiting'), delivery(1, 'アキ', 'busy'), delivery(2, 'ハル', 'waiting'),
      { ...delivery(3, 'ハル', 'waiting'), noReply: { state: 'queued', attempt: 2, requestedAt: at } },
      { ...delivery(4, 'ハル', 'waiting'), noReply: { state: 'queued', attempt: 2, requestedAt: at } }, delivery(4, 'ナツ', 'busy'),
      ...['ハル', 'アキ'].map(to => ({ ...delivery(5, to, 'busy'), noReply: { state: 'queued', attempt: 2, requestedAt: at } }))];
    window.layoutListing = { id: 'layout', title: '相談', messageCount: messages.length, updatedAt: at, deliveryWaitCount: 3, replyCount: 1 };
    const ipc = { on() {}, async invoke(name) {
      if (name === 'resident-room:list') return { ok: true, threads: [layoutListing] };
      if (name === 'resident-room:delivery-wait-pane') return { ok: false, message: '常駐ペインはまだ開けません' };
      return { ok: true, thread: { ...layoutListing, messages, deliveries } };
    } };
    window.layoutView = VKResidentRoomView.create({ document, ipc, escapeLayers: VKEscapeLayer.createEscapeLayerStack(document), storage: { getItem: () => '{}', setItem() {} }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
    document.querySelector('main').append(layoutView.element);
    layoutView.syncSidebar({ body: document.querySelector('#sidebar'), summary: document.querySelector('#summary'), definitions: [{ id: 'ハル', name: 'ハル' }], availability: { supported: true }, states: new Map() });
    layoutView.setVisible(true);
  });
  await expect(page.locator('article')).toHaveCount(6);
  for (const width of [1280, 600]) {
    await page.setViewportSize({ width, height: 800 });
    await page.locator('.resident-room-title').click();
    await page.locator('.resident-room-thread').click();
    await expect(page.locator('article')).toHaveCount(6);
    await expect(page.locator('.resident-room-delivery-count')).toHaveCount(3);
    for (const count of await page.locator('.resident-room-delivery-count').all()) {
      await expect(count).toHaveCSS('font-size', '12px');
      await expect(count).toHaveCSS('white-space', 'nowrap');
    }
    for (const failed of [false, true]) {
      // 通常・囲み内の操作に実際の失敗文を表示し、同じ境界を測り直す。
      if (failed) {
        for (const article of await page.locator('article').all()) {
          const button = article.locator('.resident-room-delivery-wait button').first();
          if (await button.count()) await button.click();
        }
        await expect(page.locator('.resident-room-delivery-wait [role="alert"]')).toHaveCount(4);
      }
      const gaps = await page.locator('article').evaluateAll(articles => articles.map((article, index) => {
        const rect = node => node.getBoundingClientRect();
        // 行の箱を字面に近づけ、上下のハーフレディングも間隔に含める。
        const edges = node => {
          const children = [...node.children].filter(child => !child.hidden && !child.matches('.resident-room-sr-only'));
          if (node.matches('.resident-room-delivery-wait, .resident-room-no-reply')) {
            return { top: edges(children[0]).top, bottom: edges(children.at(-1)).bottom };
          }
          const style = getComputedStyle(node), box = rect(node);
          const leading = node.matches('p') ? (parseFloat(style.lineHeight) - parseFloat(style.fontSize)) / 2 : 0;
          return { top: box.top + leading, bottom: box.bottom - leading };
        };
        const between = nodes => nodes.slice(1).map((node, i) => edges(node).top - edges(nodes[i]).bottom);
        const waits = [...article.querySelectorAll('.resident-room-delivery-wait')];
        const within = waits.flatMap(wait => between([...wait.children].filter(child => !child.hidden)));
        const blocks = [...article.children].filter(node => node.matches('.resident-room-delivery-wait, .resident-room-no-reply'));
        const next = articles[index + 1];
        return { seq: article.dataset.seq, within, blocks: between(blocks), next: next ? rect(next).top - rect(article).bottom : null,
          waits: waits.length, retries: article.querySelectorAll('.resident-room-no-reply').length, auto: !article.querySelector('.resident-room-delivery-auto').hidden };
      }));
      console.log('delivery-layout', JSON.stringify({ width, failed, gaps }));
      expect(gaps.map(gap => [gap.waits, gap.retries, gap.auto])).toEqual([
        [3, 0, true], [1, 0, false], [1, 1, false], [2, 1, true], [2, 2, true], [0, 0, false],
      ]);
      for (const gap of gaps) {
        for (const block of gap.blocks) expect.soft(block, `宛先の境界 seq=${gap.seq}`).toBeGreaterThan(Math.max(...gap.within));
        if (gap.next !== null) expect.soft(gap.next, `発言の境界 seq=${gap.seq}`).toBeGreaterThan(Math.max(0, ...gap.within, ...gap.blocks) - 0.5);
      }
    }
  }
  // 全ての件数表示で、0件の非表示も維持する。
  await page.evaluate(async () => { layoutListing.deliveryWaitCount = 0; await layoutView.refresh(); });
  await expect(page.locator('.resident-room-delivery-count')).toHaveCount(3);
  for (const count of await page.locator('.resident-room-delivery-count').all()) await expect(count).toBeHidden();
});

// @title #787 狭い窓でも常駐見出しと相談の操作が枠内に収まる
// @step 名前と待機状態を変えて候補を開き、初回案内ありの停止・異常・宛先の理由・既存スレッドを600×600で表示する。
// @check 送信が窓内に収まり、候補とフォーカス枠に届く。661px高では入力まわりの余白を保つ。描画位置は実アプリで検証する。
test('#787: 狭い窓の常駐見出し・相談入力と候補の位置', async ({}, testInfo) => {
  const name = '長い名前のレビュー担当エージェント確認係です';
  const agent = { id: 'layout-a', name, role: '確認', persona: '丁寧', engine: 'claude', model: 'sonnet', knowledge: [] };
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-room-layout-', isolatedProfile: true, launchAi: true, env: { SHELL: '/bin/zsh' },
      config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => seedRoom(home, [agent]),
    });
    const { win, app } = running;
    await expect.poll(() => readJsonLines(path.join(running.tmpHome, 'launches.jsonl')).length).toBeGreaterThanOrEqual(1);
    await win.evaluate(() => setSidebarOpen(true));
    await win.locator('.resident-card-pane').click({ timeout: 15000 });
    const header = win.locator('.pane-header').filter({ has: win.locator('.resident-pane-name') });
    await expect(header).toBeVisible();
    // 実際のヘッダー要素で名前と状態の表示幅を測る。状態遷移の組み合わせは既存の単体テストが担当する。
    for (const width of [600, 850]) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 800), width);
      for (const label of ['レビュー', name]) for (const status of ['待機中', '入力待ち']) {
        await header.locator('.resident-pane-name').evaluate((node, label) => { node.textContent = label; node.title = label; }, label);
        await header.locator('.pane-status').evaluate((node, status) => { node.textContent = status; }, status);
        for (const auto of [false, true]) {
          await header.locator('.auto-input-badge').evaluate((node, auto) => { node.hidden = !auto; node.textContent = auto ? '🤖 自動入力' : ''; }, auto);
          const geometry = await header.evaluate(node => ({ right: node.getBoundingClientRect().right, buttons: [...node.querySelectorAll('.btn-resident-room, .btn-resident-hide')].map(b => b.getBoundingClientRect().right) }));
          console.log('R1', JSON.stringify({ width, label, status, auto, ...geometry }));
          expect(geometry.buttons).toHaveLength(2);
          for (const right of geometry.buttons) expect.soft(right).toBeLessThanOrEqual(geometry.right);
          await expect(header.locator('.btn-resident-hide')).toHaveAttribute('aria-label', /をしまう$/);
        }
      }
    }
    const mountLayoutRoom = showGuide => win.evaluate(({ agent, showGuide }) => {
      showResidentRoom(); residentRoomView.setVisible(false);
      window.layoutRoomView?.setVisible(false);
      const thread = { id: 'layout-thread', title: '続きの相談', participants: [{ id: agent.id }], messageCount: 1, updatedAt: 1 };
      const ipc = { on() {}, send() {}, async invoke(channel) {
        if (channel === 'resident-room:read') return { ok: true, thread: { ...thread, messages: [{ seq: 1, at: 1, author: { kind: 'human' }, text: '前の相談', mentions: [] }], deliveries: [] } };
        return channel === 'resident-room:list' ? { ok: true, threads: [thread] } : { ok: true, recipients: [] };
      } };
      // 実アプリの枠とCSSを使い、状態通知はテストから一定に保つ。
      const previous = window.layoutRoomView || residentRoomView;
      window.layoutRoomView = VKResidentRoomView.create({ document, ipc, escapeLayers, storage: { getItem: () => showGuide ? null : 'seen', setItem() {} }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
      previous.element.replaceWith(layoutRoomView.element);
      layoutRoomView.syncSidebar({ body: document.createElement('div'), summary: document.createElement('span'), definitions: [agent], availability: { supported: true }, states: new Map() });
      layoutRoomView.setVisible(true); layoutRoomView.openAgent(agent);
    }, { agent, showGuide });
    await mountLayoutRoom(false);
    await expect(win.locator('.resident-room-recent h4')).toHaveText(`${name}との続きを開く`);
    await win.locator('#resident-room-input').fill('書きかけ @');
    // ランタイム起動は共有し、表示モジュールへ渡す停止・異常の通知だけを切り替える。
    for (const height of [800, 700, 661, 600]) for (const status of ['stopped', 'error']) {
      await app.evaluate(({ BrowserWindow }, height) => BrowserWindow.getAllWindows()[0].setContentSize(600, height), height);
      await expect.poll(() => win.evaluate(() => [innerWidth, innerHeight])).toEqual([600, height]);
      // #816 幅を縮めると左サイドバーが遷移して閉じる。途中の小数幅を測らないよう、列が窓の幅になるまで待つ。
      await expect.poll(() => win.locator('.resident-room-column').evaluate(node => { const { x, width } = node.getBoundingClientRect(); return [x, width]; })).toEqual([0, 600]);
      await win.evaluate(({ agent, status }) => {
        layoutRoomView.openAgent(agent);
        layoutRoomView.syncSidebar({ body: document.createElement('div'), summary: document.createElement('span'), definitions: [agent], availability: { supported: true }, states: new Map([[agent.id, { status, error: '原因を確かめてください。', roomPane: true }]]) });
      }, { agent, status });
      const input = win.locator('#resident-room-input'); await input.fill('書きかけ @');
      await expect(win.locator('.resident-room-options [role=option]').first()).toContainText(name);
      await expect(win.locator('.resident-room-options')).toBeVisible();
      const geometry = await win.evaluate(() => {
        const rect = s => document.querySelector(s).getBoundingClientRect().toJSON();
        const heading = document.querySelector('.resident-room-recent h4');
        const suffix = heading.lastChild; const range = document.createRange(); range.selectNodeContents(suffix);
        return { viewportBottom: window.innerHeight, room: rect('.resident-room'), recipient: rect('.resident-room-recipient button'), send: rect('.resident-room-send'), field: rect('.resident-room-compose-field'), options: rect('.resident-room-options'), suffixLines: new Set([...range.getClientRects()].map(r => r.top)).size };
      });
      console.log('R2/R3/U33/U34', JSON.stringify({ height, status, ...geometry }));
      expect.soft(geometry.suffixLines).toBe(1);
      expect.soft(geometry.recipient.right).toBeLessThanOrEqual(geometry.room.right);
      expect.soft(geometry.send.bottom).toBeLessThanOrEqual(geometry.room.bottom);
      expect.soft(geometry.send.bottom).toBeLessThanOrEqual(geometry.viewportBottom);
      expect.soft(geometry.options.bottom).toBeCloseTo(geometry.field.top, 1);
      expect(geometry.options.top).toBeGreaterThanOrEqual(geometry.room.top);
      await input.press('Escape');
      // #787 A28/U35: 実際のキー入力で各操作へ移り、スクロール後の枠の外端を測る。
      const buttons = [win.locator('.resident-room-recipient button'), win.locator('[data-room-action="resume"]')];
      if (status === 'error') buttons.push(win.locator('[data-room-action="pane"]'));
      // 入力欄の直前は宛先ボタン。
      await win.keyboard.press('Shift+Tab');
      await expect(win.locator('.resident-room-to-button')).toBeFocused();
      for (const button of buttons) {
        await win.keyboard.press('Shift+Tab');
        await expect(button).toBeFocused();
        const focus = await button.evaluate(node => {
          const box = node.getBoundingClientRect(), style = getComputedStyle(node);
          const width = parseFloat(style.outlineWidth), offset = parseFloat(style.outlineOffset);
          const outer = { left: box.left - width - offset, right: box.right + width + offset,
            top: box.top - width - offset, bottom: box.bottom + width + offset };
          const context = node.closest('.resident-room-compose-context'), clip = context.getBoundingClientRect();
          // clientWidth/Height はスクロールバーと枠線を除く、実際に描画できる範囲。
          const visible = { left: clip.left + context.clientLeft, top: clip.top + context.clientTop };
          visible.right = visible.left + context.clientWidth; visible.bottom = visible.top + context.clientHeight;
          return { text: node.textContent, focusVisible: node.matches(':focus-visible'), width, offset, outlineStyle: style.outlineStyle, outer, visible };
        });
        console.log('A28/U35', JSON.stringify({ height, status, ...focus }));
        expect(focus.focusVisible).toBe(true);
        expect(focus.width).toBeGreaterThan(0);
        expect(focus.outlineStyle).toBe('solid');
        for (const edge of ['left', 'top']) expect.soft(focus.outer[edge], `${focus.text} ${edge}`).toBeGreaterThanOrEqual(focus.visible[edge] - 0.1);
        for (const edge of ['right', 'bottom']) expect.soft(focus.outer[edge], `${focus.text} ${edge}`).toBeLessThanOrEqual(focus.visible[edge] + 0.1);
      }
      await expect(win.locator('.resident-room-card-status')).toHaveAttribute('role', 'status');
      await win.screenshot({ path: testInfo.outputPath(`room-${height}-${status}.png`) });
    }
    // 案内を持たない通常状態では、空の入れ物による高さや間隔を足さない。
    await win.locator('.resident-room-threads > button').evaluate(node => node.click());
    await expect(win.locator('.resident-room-compose-context')).toBeHidden();

    // #787 R4: 初回案内と2行の補足を実アプリで重ねる。起動は上の検査と共有する。
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(600, 600));
    await expect.poll(() => win.evaluate(() => [innerWidth, innerHeight])).toEqual([600, 600]);
    await mountLayoutRoom(true);
    const guide = win.locator('.resident-room-guide');
    const input = win.locator('#resident-room-input');
    const measureCompose = () => win.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      const compose = document.querySelector('.resident-room-compose'), style = getComputedStyle(compose);
      const input = document.querySelector('#resident-room-input'), inputStyle = getComputedStyle(input);
      return { viewportBottom: window.innerHeight, roomBottom: rect('.resident-room').bottom,
        sendBottom: rect('.resident-room-send').bottom,
        paddingTop: parseFloat(style.paddingTop), paddingBottom: parseFloat(style.paddingBottom), gap: parseFloat(style.rowGap),
        focusVisible: input.matches(':focus-visible'),
        focusExtent: parseFloat(inputStyle.outlineWidth) + parseFloat(inputStyle.outlineOffset),
        toInputGap: rect('.resident-room-compose-field').top - rect('.resident-room-to').bottom };
    });
    for (const status of ['stopped', 'error', 'idle', 'existing']) {
      if (status === 'existing') {
        // カードの「続き」から実際に既存スレッドを選び、読み込み後に補足を折り返す。
        await win.locator('.resident-room-recent [data-thread-id="layout-thread"]').click();
        await expect(win.locator('.resident-room article')).toHaveCount(1);
        await expect(win.locator('.resident-room-compose label')).toHaveText('「続きの相談」への返事');
      } else {
        // 無関係な下書きを残してカードを開くと、停止していなくても宛先の理由が出る。
        await expect(input).toBeVisible(); await input.fill('書きかけ @');
        await win.evaluate(({ agent, status }) => {
          layoutRoomView.openAgent(agent);
          layoutRoomView.syncSidebar({ body: document.createElement('div'), summary: document.createElement('span'), definitions: [agent], availability: { supported: true }, states: new Map([[agent.id, { status, error: '原因を確かめてください。', roomPane: true }]]) });
        }, { agent, status });
        await expect(win.locator('#resident-room-recipient-note')).toContainText('宛先に');
        await expect(win.locator('.resident-room-card-status')).toBeVisible({ visible: status !== 'idle' });
      }
      await expect(guide).toBeVisible();
      await input.fill('書きかけ @'); await input.press('Escape');
      await expect(win.locator('#resident-room-hint')).toHaveText('この発言は誰にも届きません。名前や停止状態を確認してください。');
      const geometry = await measureCompose();
      console.log('R4', JSON.stringify({ status, ...geometry }));
      expect.soft(geometry.sendBottom, status).toBeLessThanOrEqual(geometry.roomBottom);
      expect.soft(geometry.sendBottom, `${status}: 窓の下端`).toBeLessThanOrEqual(geometry.viewportBottom);
      expect.soft(geometry.gap, status).toBe(8);
      // #787 U38: 宛先の案内は入力欄へ近づけ、外側4pxのフォーカス枠とは重ねない。
      expect.soft(geometry.toInputGap, status).toBe(8);
      expect(geometry.focusVisible, status).toBe(true);
      expect(geometry.focusExtent, status).toBe(4);
      expect.soft(geometry.toInputGap, status).toBeGreaterThan(geometry.focusExtent);
      await win.screenshot({ path: testInfo.outputPath(`room-guide-600-${status}.png`) });
    }
    // 低い窓への規則が661px以上へ漏れず、入力欄の内外の間隔が従来どおりになる。
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(600, 661));
    await expect.poll(() => win.evaluate(() => [innerWidth, innerHeight])).toEqual([600, 661]);
    const tall = await measureCompose();
    console.log('R4-661', JSON.stringify(tall));
    expect({ paddingTop: tall.paddingTop, paddingBottom: tall.paddingBottom, gap: tall.gap, toInputGap: tall.toInputGap })
      .toEqual({ paddingTop: 16, paddingBottom: 16, gap: 12, toInputGap: 12 });
  } finally { if (running) await closeApp(running); }
});

// @title #814 チャット風の吹き出しと宛先ボタンで相談する
// @step 利用者と常駐の発言が並ぶスレッドを開き、宛先ボタンを押して入力する。狭い幅にも切り替える。
// @check 利用者は右の青い吹き出し、常駐は左にアイコンと名前が付き、連続した発言では省く。長いURLがはみ出さず、宛先は本文と同期する。画像だけの発言は「（画像添付）」の吹き出しの横に時刻が出て、画像は下に並び、狭い幅で2列になる。
test('#814: 吹き出しの左右・連続発言・長いURL・宛先ボタン', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.setContent('<main id="room-host" style="display:flex;height:760px"></main>');
  await page.addStyleTag({ path: path.join(__dirname, '../../renderer/residentRoom.css') });
  for (const file of ['escapeLayer.js', 'residentRoomModel.js', 'residentRoomView.js']) await page.addScriptTag({ path: path.join(__dirname, '../../renderer', file) });
  await page.evaluate(() => {
    const haru = { kind: 'resident', id: 'haru', name: 'ハル' };
    const human = { kind: 'human', name: '利用者' };
    // 画像を添付できるのは利用者だけ。本文なしの投稿は「（画像添付）」で保存され、返事を待つ常駐へ届く。
    const imageOnly = { at: 1, author: human, text: '（画像添付）', mentions: [{ id: 'haru', name: 'ハル', status: 'queued' }] };
    const messages = [
      { seq: 1, at: 1, author: human, text: '@ハル 相談です\n\n二段落目', mentions: [{ id: 'haru', name: 'ハル', status: 'queued' }] },
      { seq: 2, at: 1, author: haru, text: `https://example.com/${'a'.repeat(300)}`, mentions: [] },
      { seq: 3, at: 1, author: haru, text: '続きです', mentions: [] },
      { seq: 4, ...imageOnly, attachments: [1, 2, 3].map(id => ({ id: `${id}`, name: `${id}.png` })) },
      { seq: 5, ...imageOnly, attachments: [{ id: '4', name: '4.png' }] },
    ];
    const ipc = { on() {}, async invoke(name) {
      if (name === 'resident-room:list') return { ok: true, threads: [{ id: 'chat', title: '相談', messageCount: 5, updatedAt: 1 }] };
      if (name === 'resident-room:attachment-image') return { ok: false };
      if (name === 'resident-room:preview') return { ok: true, recipients: [{ id: 'haru', name: 'ハル' }], count: 0 };
      return { ok: true, thread: { id: 'chat', title: '相談', messages, deliveries: [] } };
    } };
    window.chatView = VKResidentRoomView.create({ document, ipc, escapeLayers: VKEscapeLayer.createEscapeLayerStack(document), storage: { getItem: () => '{"chat":5}', setItem() {} }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
    document.getElementById('room-host').append(chatView.element);
    chatView.syncSidebar({ body: document.createElement('div'), summary: document.createElement('span'), definitions: [{ id: 'haru', name: 'ハル' }], availability: { supported: true }, states: new Map() });
    chatView.setVisible(true);
  });
  const room = page.locator('.resident-room'), articles = room.locator('article');
  await expect(articles).toHaveCount(5);
  await expect(articles.nth(1).locator('.resident-room-avatar')).toBeVisible();
  await expect(articles.nth(2)).toHaveAttribute('data-continued', 'true');
  for (const width of [1100, 600]) {
    await page.setViewportSize({ width, height: 800 });
      const layout = await articles.evaluateAll(nodes => nodes.map(node => {
      const frame = node.getBoundingClientRect(), bubble = node.querySelector('.resident-room-message-text').getBoundingClientRect(), time = node.querySelector('time').getBoundingClientRect();
      return { left: bubble.left - frame.left, right: frame.right - bubble.right, timeLeft: time.right <= bubble.left, timeRight: time.left >= bubble.right,
        overflow: node.closest('.resident-room-messages').scrollWidth - node.closest('.resident-room-messages').clientWidth };
    }));
    expect(layout[0].right).toBeLessThanOrEqual(1);
    expect(layout[0].timeLeft).toBe(true);
    expect(layout[1].left).toBeCloseTo(48, 0);
    expect(layout[1].timeRight).toBe(true);
    for (const item of layout) expect(item.overflow).toBeLessThanOrEqual(0);
    // 画像だけの発言は「（画像添付）」の吹き出しの横に時刻を置き、画像はその下に右寄せで並べる。狭い幅では2列にする。
    await expect(articles.nth(3).locator('.resident-room-message-text')).toHaveText('（画像添付）');
    await expect(articles.nth(4).locator('.resident-room-message-text')).toBeVisible();
    const images = await articles.evaluateAll(nodes => nodes.slice(3).map(node => {
      const tiles = [...node.querySelectorAll('.resident-room-sent-images > div')].map(tile => tile.getBoundingClientRect());
      const bubble = node.querySelector('.resident-room-message-text').getBoundingClientRect(), time = node.querySelector('time').getBoundingClientRect();
      return { rows: new Set(tiles.map(tile => Math.round(tile.top))).size, width: tiles[0].width, timeGap: bubble.left - time.right,
        below: Math.min(...tiles.map(tile => tile.top)) - bubble.bottom,
        right: node.getBoundingClientRect().right - Math.max(...tiles.map(tile => tile.right)) };
    }));
    expect(images[0].rows).toBe(width === 600 ? 2 : 1);
    expect(images[1].width).toBeCloseTo(200, 0);
    for (const item of images) {
      expect(item.timeGap).toBeCloseTo(8, 0);
      expect(item.below).toBeCloseTo(8, 0);
      expect(item.right).toBeCloseTo(0, 0);
    }
  }
  const input = room.locator('textarea'), recipient = room.getByRole('button', { name: '@ハル', exact: true });
  await input.fill('お願いします');
  await recipient.click();
  await expect(input).toHaveValue('@ハル お願いします');
  await expect(recipient).toHaveAttribute('aria-pressed', 'true');
  await expect(input).toBeFocused();
  await recipient.press('Enter');
  await expect(input).toHaveValue('お願いします');
  await expect(recipient).toBeFocused();
});
