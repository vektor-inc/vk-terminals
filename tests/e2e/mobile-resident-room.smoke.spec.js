// スマホ画面の相談ルーム（issue #825）。実アプリの HTTP の入口と、ブラウザで開いたスマホ画面をつないで確かめる。
const { test, expect, chromium } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { createRoomCore } = require('../../utils/residentRoomCore');
const { seedResidents, residentDefinition } = require('./helpers/resident-fake-cli');

const TOKEN = 'e'.repeat(64);
const LONG_ID = '00000000-0000-4000-8000-000000000001';
const MARKUP = '<img src=x onerror="window.pwned=1">';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR4nO3PsQkAAAzDsPz/dHpFliLwbFCaTBvvu94DAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPAAcuOzw4j9XSHcAAAAASUVORK5CYII=';

// 常駐の発言は画面の入口から投稿できないため、起動前に保存先へ置く。
function seedRoom({ configDir }) {
  const at = Date.now() - 100_000;
  createRoomCore(configDir).save({ version: 1, id: LONG_ID, title: '長い相談', createdAt: at, updatedAt: at + 45, stopped: false, limitReached: false,
    countedMessages: 0, participants: [], deliveries: [],
    messages: Array.from({ length: 45 }, (_, i) => ({ seq: i + 1, at: at + i, author: { kind: 'resident', id: 'minato', name: 'ミナト' }, text: `経過の発言 ${i + 1}`, mentions: [], counted: false })) });
}

test.describe.serial('スマホ画面の相談ルーム（issue #825）', () => {
  let launched, win, browser, base, imageThread, deletedThread;

  test.beforeAll(async () => {
    const port = await getFreePort();
    launched = await launchAppAndWait({ port, prefix: 'vk-terminals-e2e-mobile-room-', config: { apiToken: TOKEN }, seedHome: seedRoom });
    ({ win } = launched);
    base = `http://127.0.0.1:${port}`;
    ({ imageThread, deletedThread } = await win.evaluate(async ({ png, markup }) => {
      const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
      const imported = await window.VKIpc.invoke('resident-room:attachment-import', { name: 'screen.png', thread: null, bytes });
      const image = await window.VKIpc.invoke('resident-room:post', { text: `画像の相談 ${markup}`, attachmentIds: [imported.attachment.id] });
      const removed = await window.VKIpc.invoke('resident-room:post', { text: '削除する相談' });
      await window.VKIpc.invoke('resident-room:delete', removed.thread);
      return { imageThread: image.thread, deletedThread: removed.thread };
    }, { png: PNG, markup: MARKUP }));
    browser = await chromium.launch();
  });

  test.afterAll(async () => {
    await browser?.close();
    if (launched) await closeApp(launched);
  });

  async function openPage(path = '/') {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(`${base}/?token=${TOKEN}`);
    if (path !== '/') await page.goto(`${base}${path}`);
    return { context, page };
  }
  const step = page => page.evaluate(() => history.state?.vktRoom?.view ?? null);

  test('登録していない端末は、認証が不要な接続元でも相談ルームを取得できない', async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const response = page.waitForResponse(r => r.url().includes('/api/resident-room/threads'));
      await page.goto(`${base}/`);
      expect((await response).status()).toBe(403);
      await expect(page.locator('#list .card').first()).toBeVisible({ timeout: 15000 });
      await expect(page.locator('#room-card')).toBeHidden();
      for (const route of [`thread?id=${LONG_ID}`, `image?thread=${imageThread}&seq=1&id=${LONG_ID}&size=full`]) {
        expect((await context.request.get(`${base}/api/resident-room/${route}`)).status()).toBe(403);
      }
    } finally { await context.close(); }
  });

  test('カードから一覧と会話へ進み、過去の発言と添付画像を読み、戻る操作で1段ずつ戻る', async () => {
    const { context, page } = await openPage();
    try {
      await page.locator('#room-card').click();
      await expect(page.locator('#room-view-title')).toHaveText('相談ルーム');
      await page.locator('.mroom-thread', { hasText: '長い相談' }).click();
      await expect(page.locator('.mroom-message')).toHaveCount(30);
      // 読み込みの失敗で失敗の文が増えても、押し直すボタンが見出しの下へ隠れない（issue #825）。
      const olderRequest = /\/api\/resident-room\/thread\?.*before=/;
      await page.route(olderRequest, route => route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
      await page.getByRole('button', { name: 'さらに前を読み込む' }).click();
      await expect(page.locator('.mroom-older-error')).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: 'さらに前を読み込む' })).toBeInViewport({ ratio: 1 });
      await page.unroute(olderRequest);
      await page.getByRole('button', { name: 'さらに前を読み込む' }).click();
      await expect(page.locator('.mroom-message')).toHaveCount(45);
      await expect(page.locator('.mroom-message').first()).toContainText('経過の発言 1');
      await page.getByRole('button', { name: '戻る' }).click();
      await expect(page.locator('.mroom-thread').first()).toBeVisible();

      await page.locator('.mroom-thread', { hasText: '画像の相談' }).click();
      await expect(page.locator('.mroom-bubble').first()).toContainText(MARKUP);
      await expect(page.locator('.mroom-bubble img')).toHaveCount(0);
      expect(await page.evaluate(() => window.pwned)).toBeUndefined();
      const thumbnail = page.locator('.mroom-image img');
      await expect.poll(() => thumbnail.evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
      await page.locator('.mroom-image').click();
      await expect.poll(() => page.locator('.mroom-viewer-image').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
      await page.goBack();
      await expect(page.locator('.mroom-viewer')).toBeHidden();
      expect(await step(page)).toBe('thread');
      await page.goBack();
      await expect(page.locator('#room-view-title')).toHaveText('相談ルーム');
      await page.goBack();
      await expect(page.locator('#room-view')).toBeHidden();
      await expect(page.locator('#room-card')).toBeFocused();
    } finally { await context.close(); }
  });

  test('通知の移動先は、閉じた状態・別の会話を開いた状態・削除済みのそれぞれで開ける', async () => {
    const { context, page } = await openPage(`/?room=${LONG_ID}&seq=5`);
    try {
      await expect(page.locator('.mroom-message[data-seq="5"]')).toBeFocused();
      await expect(page.locator('.mroom-message[data-seq="5"]')).toBeInViewport();
      expect(new URL(page.url()).search).toBe('');
      await page.goBack();
      await expect(page.locator('#room-view-title')).toHaveText('相談ルーム');
      await page.goBack();
      await expect(page.locator('#room-view')).toBeHidden();

      // Service Worker が開いているページへ渡すのと同じ知らせ。
      const notify = (thread, seq) => page.evaluate(data => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data })), { type: 'vkt-open-room', thread, seq });
      await notify(imageThread, 1);
      await expect(page.locator('.mroom-message[data-seq="1"]')).toContainText('画像の相談');
      await notify(LONG_ID, 45);
      await expect(page.locator('.mroom-message[data-seq="45"]')).toBeFocused();
      await page.goBack();
      expect(await step(page)).toBe('list');

      await notify(deletedThread, 1);
      await expect(page.locator('.mroom-banner')).toHaveText('このスレッドは削除されています。');
      expect(await step(page)).toBe('list');
    } finally { await context.close(); }
  });

  // close request と CloseWatcher の実際の振る舞いは、Chromium でしか確かめられない。端末の「戻る」の代わりに Escape を送る。
  test('通知から開いた直後の、操作の前の close request は、1 回で 1 段ずつ戻る', async () => {
    const { context, page } = await openPage();
    try {
      await context.addInitScript(() => {
        const Native = window.CloseWatcher;
        window.closeCount = 0;
        window.CloseWatcher = class extends Native {
          constructor() { super(); this.addEventListener('close', () => { window.closeCount += 1; }); }
        };
      });
      await page.goto(`${base}/?room=${LONG_ID}&seq=5`);
      await expect(page.locator('.mroom-message[data-seq="5"]')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.locator('#room-view-title')).toHaveText('相談ルーム');
      expect(await step(page)).toBe('list');
      await page.keyboard.press('Escape');
      await expect(page.locator('#room-view')).toBeHidden();
      expect(await page.evaluate(() => window.closeCount)).toBe(2);
    } finally { await context.close(); }
  });

  test('古い発言への通知で開いただけでは既読にせず、末尾まで見たら既読にする', async () => {
    const { context, page } = await openPage();
    try {
      // 初回の一覧が届くと「開いた時点の発言は既読」が保存される。保存される前に空にすると、後から上書きされる。
      await expect.poll(() => page.evaluate(() => localStorage.getItem('vkt.mobileRoom.read'))).not.toBeNull();
      await page.evaluate(() => localStorage.setItem('vkt.mobileRoom.read', '{}'));
      await page.goto(`${base}/?room=${LONG_ID}&seq=20`);
      await expect(page.locator('.mroom-message[data-seq="20"]')).toBeFocused();
      const read = () => page.evaluate(id => JSON.parse(localStorage.getItem('vkt.mobileRoom.read'))[id] || 0, LONG_ID);
      expect(await read()).toBe(0);
      await page.locator('.mroom-scroll').evaluate(node => { node.scrollTop = node.scrollHeight; });
      await expect.poll(read).toBe(45);
    } finally { await context.close(); }
  });

  test('相談ルームの取得が失敗・停滞しても、ペインの一覧は更新され続ける', async () => {
    const { context, page } = await openPage();
    try {
      let count = 0;
      // 交互に、壊れた応答と、返ってこない応答にする。
      await page.route('**/api/resident-room/**', route => (count++ % 2 ? undefined : route.fulfill({ status: 200, contentType: 'application/json', body: '{"broken":' })));
      await page.reload();
      await expect(page.locator('#list .card').first()).toBeVisible({ timeout: 15000 });
      await expect.poll(() => count, { timeout: 30000 }).toBeGreaterThan(1);
      let states = 0;
      page.on('response', response => { if (response.url().endsWith('/api/states')) states += 1; });
      await expect.poll(() => states, { timeout: 10000 }).toBeGreaterThan(2);
      await expect(page.locator('#err')).toBeHidden();
    } finally { await context.close(); }
  });
});

const REPLY_ID = '00000000-0000-4000-8000-000000000002';
const LONG_TITLE_ID = '00000000-0000-4000-8000-000000000003';

// 常駐エージェントは偽の CLI にして、要返事の質問を起動前に置く。
function seedReply(home) {
  // 長い名前の常駐を足すのは、長い題の会話で宛先のボタンを 2 段にするため。
  seedResidents(home, [residentDefinition('minato', 'ミナト'), residentDefinition('sora', 'ソラ'), residentDefinition('long', 'とても長い名前の常駐エージェント')]);
  const at = Date.now() - 100_000;
  for (const [id, title, participants] of [[REPLY_ID, '返事の相談', ['minato']], [LONG_TITLE_ID, '題'.repeat(80), ['minato', 'sora', 'long']]]) {
    createRoomCore(home.configDir).save({ version: 1, id, title, createdAt: at, updatedAt: at, stopped: false, limitReached: false,
      countedMessages: 0, participants, deliveries: [],
      messages: [{ seq: 1, at, author: { kind: 'resident', id: 'minato', name: 'ミナト' }, text: 'どちらにしますか？', mentions: [], counted: false, awaitUserReply: true }] });
  }
}

test.describe('スマホ画面の相談ルームから返事をする（issue #826）', () => {
  // 改行キー・フォーカス・文字の大きさは、実際のブラウザで確かめる。
  test('返事をしない・要返事に戻すを切り替え、改行キーでは送らず、送信ボタンで返事をすると返事済みになる', async () => {
    const port = await getFreePort();
    let launched, browser;
    try {
      launched = await launchAppAndWait({ port, prefix: 'vk-terminals-e2e-mobile-reply-', launchAi: true, isolatedProfile: true, env: { SHELL: '/bin/zsh' },
        config: ({ tmpHome }) => ({ apiToken: TOKEN, newPaneStartupDir: tmpHome }), seedHome: seedReply });
      browser = await chromium.launch();
      const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
      const base = `http://127.0.0.1:${port}`;
      await page.goto(`${base}/?token=${TOKEN}`);
      await page.goto(`${base}/?room=${REPLY_ID}&seq=1`);
      const input = page.getByRole('textbox', { name: '返事' });
      await expect(input).toBeVisible();
      await expect(input).not.toBeFocused();
      expect(parseFloat(await input.evaluate(node => getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);

      // 横向きでキーボードを出した高さでは、失敗の文があっても、入力欄と送信は全体が見える（issue #826）。
      // キーボードは、見えている高さを差し替えて代える。レイアウトは実際の画面でしか確かめられない。
      const low = await (await browser.newContext({ viewport: { width: 568, height: 320 }, storageState: await page.context().storageState() })).newPage();
      await low.addInitScript(() => {
        Object.defineProperty(window, 'visualViewport', { value: Object.assign(new EventTarget(), { height: 320, offsetTop: 0, scale: 1 }) });
      });
      await low.route('**/api/resident-room/post', route => route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"save-failed"}' }));
      await low.goto(`${base}/?room=${REPLY_ID}&seq=1`);
      const rowVisible = async () => {
        for (const part of ['.mroom-input', '.mroom-send']) {
          // ratio は 1 で、画面からも下部の箱からもはみ出していないことを表す。
          await expect(low.locator(part)).toBeInViewport({ ratio: 1 });
          const box = await low.locator(part).boundingBox();
          expect(box.y + box.height).toBeLessThanOrEqual(140);
        }
      };
      // 質問の本文の最後の行は、見出しと下部の箱の間に見える。
      const expectLastLine = () => expect.poll(() => low.evaluate(() => {
        const bubble = document.querySelector('.mroom-message.needs-reply .mroom-bubble');
        const range = document.createRange();
        range.selectNodeContents(bubble);
        const line = Array.from(range.getClientRects()).pop();
        const area = document.querySelector('.mroom-scroll').getBoundingClientRect();
        return line.top >= area.top - 1 && line.bottom <= area.bottom + 1;
      })).toBe(true);
      const resize = height => low.evaluate(value => { window.visualViewport.height = value; window.visualViewport.dispatchEvent(new Event('resize')); }, height);
      const lastLineVisible = async height => {
        await low.locator('.mroom-input').focus();
        await resize(height);
        await expectLastLine();
      };
      // 失敗の文の最初の行は、箱の先頭で、送信の行に覆われずに見える。
      const expectStatusLine = () => expect.poll(() => low.evaluate(() => {
        const foot = document.querySelector('.mroom-foot');
        foot.scrollTop = 0;
        const range = document.createRange();
        range.selectNodeContents(document.querySelector('.mroom-send-status'));
        const line = range.getClientRects()[0];
        const row = document.querySelector('.mroom-compose-row').getBoundingClientRect();
        // 4px は送信の行の影の分。
        return line.top >= foot.getBoundingClientRect().top && line.bottom <= row.top - 4;
      })).toBe(true);
      await lastLineVisible(140);
      await low.locator('.mroom-input').fill('返事');
      await rowVisible();
      // 箱を先頭と末尾へ動かしても、送信の行は箱からはみ出さない。
      const rowInFoot = async () => {
        for (const end of [false, true]) {
          expect(await low.locator('.mroom-foot').evaluate((foot, toEnd) => {
            foot.scrollTop = toEnd ? foot.scrollHeight : 0;
            const box = foot.getBoundingClientRect();
            return Array.from(foot.querySelectorAll('.mroom-input, .mroom-send')).every(node => {
              const rect = node.getBoundingClientRect();
              return rect.top >= box.top && rect.bottom <= Math.min(box.bottom, 140);
            });
          }, end)).toBe(true);
        }
      };
      await rowInFoot();
      await low.locator('.mroom-send').click();
      await expect(low.locator('.mroom-send-status')).not.toBeEmpty();
      await expect(low.locator('.mroom-send-status')).toBeInViewport();
      await rowVisible();
      await rowInFoot();
      // 小さい端末でキーボードを出した高さでは、長い題でも質問の本文の最後の行が見える。
      await low.setViewportSize({ width: 320, height: 568 });
      await low.goto(`${base}/?room=${LONG_TITLE_ID}&seq=1`);
      await lastLineVisible(308);
      // 宛先が 2 段で失敗の文があっても、「返事を書く」を押した直後に、質問の本文の最後の行と失敗の文が見える。
      await expect(low.locator('.mroom-to-button')).toHaveCount(3);
      await low.locator('.mroom-input').fill('@ミナト 返事');
      await low.locator('.mroom-send').click();
      await expect(low.locator('.mroom-send-status')).not.toBeEmpty();
      await low.getByRole('button', { name: 'ミナトに返事を書く' }).click();
      await expectLastLine();
      await expectStatusLine();
      // 6 行の返事・折り返す通信切れの帯・失敗の文が重なる低い画面でも、失敗の文の最初の行は送信の行に覆われない。
      await low.setViewportSize({ width: 480, height: 568 });
      await low.goto(`${base}/?room=${REPLY_ID}&seq=1`);
      await low.locator('.mroom-input').focus();
      await resize(175);
      await low.locator('.mroom-input').fill(Array.from({ length: 6 }, () => '返事').join('\n'));
      await low.locator('.mroom-send').click();
      await expect(low.locator('.mroom-send-status')).not.toBeEmpty();
      await low.route('**/api/resident-room/thread?**', route => route.abort());
      await expect(low.locator('.mroom-banner')).toBeVisible({ timeout: 30000 });
      await expectStatusLine();
      // 200px を超えて余白が戻り始める高さでも、同じように見える。
      await resize(201);
      await expectStatusLine();

      await page.getByRole('button', { name: '返事をしない' }).click();
      await expect(page.getByRole('button', { name: '要返事に戻す' })).toBeVisible();
      await page.getByRole('button', { name: '要返事に戻す' }).click();
      await page.getByRole('button', { name: 'ミナトに返事を書く' }).click();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('@ミナト ');
      await page.keyboard.type('1行目');
      await page.keyboard.press('Enter');
      await page.keyboard.type('2行目');
      await expect(input).toHaveValue('@ミナト 1行目\n2行目');
      await expect(page.locator('.mroom-message')).toHaveCount(1);
      await expect(page.locator('.mroom-hint')).toHaveText('ミナト に届きます。1 件が返事済みになります。');

      await page.locator('.mroom-send').click();
      await expect(page.locator('.mroom-message')).toHaveCount(2);
      await expect(page.locator('.mroom-message.is-human .mroom-bubble')).toContainText('2行目');
      await expect(page.locator('.mroom-message').first()).toContainText('返事済み');
      await expect(input).toHaveValue('');
      await expect(page.locator('.mroom-message.is-human')).toBeInViewport();
    } finally {
      await browser?.close();
      if (launched) await closeApp(launched);
    }
  });
});
