const { test, expect, chromium } = require('@playwright/test');
const { closeApp, getFreePort, launchApp } = require('./helpers/electron-app');

// フック所有の会話取得 API を差し替え、カードの表示操作をブラウザで確かめる。
test('mobile chat switches, remembers mode, opens history and shows choices', async () => {
  const port = await getFreePort();
  const { app, tmpRoot } = await launchApp({ port, prefix: 'vk-terminals-e2e-chat-' });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    let answer = '回答';
    let end = 100;
    let pastRequests = 0;
    let firstCardRequest = true;
    await page.route('**/api/mobile-chat?*', async route => {
      if (firstCardRequest && route.request().url().includes('view=card')) {
        firstCardRequest = false;
        await new Promise(resolve => setTimeout(resolve, 600));
      }
      const url = new URL(route.request().url());
      if (url.searchParams.has('before')) pastRequests++;
      const incremental = url.searchParams.has('after');
      await route.fulfill({ json: {
        available: true, session: 'example', before: incremental ? null : (url.searchParams.has('view') ? null : 50),
        end, version: String(end),
        messages: incremental ? [{ role: 'assistant', text: answer, tools: ['Read'] }] :
          url.searchParams.has('before') ? [{ role: 'user', text: '過去の質問', tools: [] }] :
          [{ role: 'user', text: '質問', tools: [] }, { role: 'assistant', text: '回答', tools: ['Read'] }],
      } });
    });
    await page.goto(`http://127.0.0.1:${port}/`);
    const card = page.locator('#list .card').first();
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card.locator('.chat-unavailable')).toBeHidden();
    await expect(card.locator('.chat-text').last()).toHaveText('回答');
    await card.locator('.chat-mode button', { hasText: '端末' }).click();
    await expect(card.locator('pre.lines')).toBeVisible();
    await page.reload();
    await expect(page.locator('#list .card').first().locator('pre.lines')).toBeVisible();
    await page.locator('#list .card').first().locator('.chat-mode button', { hasText: 'チャット' }).click();
    await page.locator('#list .card').first().getByRole('button', { name: '全画面で読む' }).click();
    await expect(page.getByRole('button', { name: '閉じる' })).toBeVisible();
    await page.getByRole('button', { name: 'さらに前を読み込む' }).click();
    await expect(page.locator('.chat-full .chat-text').first()).toHaveText('過去の質問');
    await page.locator('.chat-full details').last().evaluate(node => { node.open = true; });
    answer = '更新後の回答';
    end = 120;
    await expect(page.locator('.chat-full .chat-text').last()).toHaveText('回答\n\n' + answer, { timeout: 10000 });
    await expect(page.locator('.chat-full details').last()).toHaveAttribute('open', '');
    await expect(page.locator('.chat-full .chat-text').first()).toHaveText('過去の質問');
    expect(pastRequests).toBe(1);
    await page.getByRole('button', { name: '閉じる' }).click();
    // 番号選択は入力欄に移さず、その番号と改行を送る。
    await page.evaluate(() => {
      const card = Object.values(cards)[0];
      card.waiting = true;
      card.lastLines = 'どちらにしますか？\n❯ 1. はい\n  2. いいえ';
      renderChatCard(card.termId);
    });
    await expect(page.locator('#list .card').first().locator('.chat-question button')).toHaveCount(2);
    await card.locator('.card-head').click();
    await expect(card.locator('.chat-messages')).toBeHidden();
    await card.locator('.card-head').click();

    await page.unroute('**/api/mobile-chat?*');
    await page.reload();
    await expect(page.locator('#list .card').first().locator('.chat-unavailable')).toContainText('チャット表示にできません');
  } finally { await browser.close(); await closeApp({ app, tmpRoot }); }
});
