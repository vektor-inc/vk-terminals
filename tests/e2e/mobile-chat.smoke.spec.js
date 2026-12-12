const { test, expect, chromium } = require('@playwright/test');
const { closeApp, getFreePort, launchApp } = require('./helpers/electron-app');

test('full chat keeps choices visible when older history is unavailable', async () => {
  const port = await getFreePort();
  const { app, tmpRoot } = await launchApp({ port, prefix: 'vk-terminals-e2e-chat-short-' });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route('**/api/mobile-chat?*', route => route.fulfill({ json: {
      available: true, session: 'example', before: null, end: 100, version: '100',
      messages: Array.from({ length: 30 }, (_, i) => ({ role: 'user', text: `質問 ${i}`, tools: [] })),
    } }));
    await page.goto(`http://127.0.0.1:${port}/`);
    const card = page.locator('#list .card').first();
    await expect(card).toBeVisible({ timeout: 15000 });
    await card.getByRole('button', { name: '全画面で読む' }).click();
    await expect(page.locator('.chat-full .chat-more')).toBeHidden();
    await page.evaluate(() => {
      const chatCard = Object.values(cards)[0];
      chatCard.waiting = true;
      chatCard.lastLines = 'どちらにしますか？\n❯ 1. はい\n  2. はい（今後は確認しない）\n  3. いいえ（理由を入力する）\n  4. 中止する';
      renderChatQuestion(chatCard, document.querySelector('.chat-full .chat-question'));
    });
    for (const [width, height, choice] of [[375, 667, 'last'], [390, 844, 'last'], [844, 390, 'first']]) {
      await page.setViewportSize({ width, height });
      if (width === 390) {
        await page.locator('.chat-full .chat-history').evaluate(node => { node.scrollTop = 0; });
        await expect(page.locator('.chat-full .chat-latest')).toBeVisible();
      }
      const layout = await page.locator('.chat-full .chat-question').evaluate((node, selected) => ({
        choiceBottom: [...node.querySelectorAll('button')][selected === 'last' ? 3 : 0].getBoundingClientRect().bottom,
        questionBottom: node.getBoundingClientRect().bottom,
        viewportHeight: innerHeight,
      }), choice);
      expect(layout.choiceBottom).toBeLessThanOrEqual(layout.questionBottom);
      expect(layout.choiceBottom).toBeLessThanOrEqual(layout.viewportHeight);
    }
  } finally {
    await browser.close();
    await closeApp({ app, tmpRoot });
  }
});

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
    let firstFullRequest = true;
    let fullRequests = 0;
    let firstAfterRequest = true;
    await page.route('**/api/mobile-chat?*', async route => {
      if (firstCardRequest && route.request().url().includes('view=card')) {
        firstCardRequest = false;
        await new Promise(resolve => setTimeout(resolve, 600));
      }
      const url = new URL(route.request().url());
      if (!url.searchParams.has('view') && !url.searchParams.has('before') && !url.searchParams.has('after')) {
        fullRequests++;
        if (firstFullRequest) { firstFullRequest = false; await route.fulfill({ status: 500, body: '' }); return; }
      }
      if (url.searchParams.has('before')) pastRequests++;
      const incremental = url.searchParams.has('after');
      if (incremental && firstAfterRequest) { firstAfterRequest = false; await route.fulfill({ status: 500, body: '' }); return; }
      await route.fulfill({ json: {
        available: true, session: 'example', before: incremental ? null : (url.searchParams.has('view') ? null : 50),
        end, version: String(end),
        messages: incremental ? [{ role: 'assistant', text: answer, tools: ['Read'] }] :
          url.searchParams.has('before') ? Array.from({ length: 30 }, (_, i) => ({ role: 'user', text: i === 0 ? '過去の質問' : '過去 ' + i, tools: [] })) :
          [...Array.from({ length: 30 }, (_, i) => ({ role: 'user', text: '直近 ' + i, tools: [] })), { role: 'user', text: '質問', tools: [] }, { role: 'assistant', text: '回答', tools: ['Read'] }],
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
    await expect(page.locator('.chat-full .chat-text').last()).toHaveText('回答', { timeout: 10000 });
    // 4択は質問欄をスクロールせず押せて、送信の強調はカードと揃う。
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      const chatCard = Object.values(cards)[0];
      chatCard.waiting = true;
      chatCard.lastLines = 'どちらにしますか？\n❯ 1. はい\n  2. はい（今後は確認しない）\n  3. いいえ（理由を入力する）\n  4. 中止する';
      renderChatQuestion(chatCard, document.querySelector('.chat-full .chat-question'));
    });
    const fullQuestion = page.locator('.chat-full .chat-question');
    await expect(fullQuestion.locator('button')).toHaveCount(4);
    const choiceLayout = await fullQuestion.evaluate(node => ({
      lastChoiceBottom: node.querySelector('button:last-child').getBoundingClientRect().bottom,
      questionBottom: node.getBoundingClientRect().bottom,
      viewportHeight: window.innerHeight,
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
    }));
    expect(choiceLayout.scrollHeight).toBe(choiceLayout.clientHeight);
    expect(choiceLayout.lastChoiceBottom).toBeLessThanOrEqual(choiceLayout.questionBottom);
    expect(choiceLayout.lastChoiceBottom).toBeLessThan(choiceLayout.viewportHeight);
    // iPhone SE 相当の低い縦画面でも、履歴に余地があれば最後の選択肢まで見せる。
    await page.setViewportSize({ width: 375, height: 553 });
    const shortLayout = await fullQuestion.evaluate(node => ({
      lastChoiceBottom: node.querySelector('button:last-child').getBoundingClientRect().bottom,
      questionBottom: node.getBoundingClientRect().bottom,
      sendBottom: document.querySelector('.chat-full .sendrow').getBoundingClientRect().bottom,
      viewportHeight: window.innerHeight,
    }));
    expect(shortLayout.lastChoiceBottom).toBeLessThanOrEqual(shortLayout.questionBottom);
    expect(shortLayout.sendBottom).toBeLessThanOrEqual(shortLayout.viewportHeight);
    // 581px の境界でも、履歴を遡って「最新へ」が出たまま4択を表示する。
    await page.setViewportSize({ width: 360, height: 581 });
    await page.locator('.chat-full .chat-history').evaluate(node => { node.scrollTop = 0; });
    await expect(page.locator('.chat-full .chat-latest')).toBeVisible();
    const boundaryLayout = await fullQuestion.evaluate(node => ({
      lastChoiceBottom: node.querySelector('button:last-child').getBoundingClientRect().bottom,
      questionBottom: node.getBoundingClientRect().bottom,
    }));
    expect(boundaryLayout.lastChoiceBottom).toBeLessThanOrEqual(boundaryLayout.questionBottom);
    // 横向きの短い画面でも、選択肢が送信欄を画面外へ押し出さない。
    await page.setViewportSize({ width: 844, height: 390 });
    const landscapeLayout = await fullQuestion.evaluate(node => ({
      firstChoiceBottom: node.querySelector('button').getBoundingClientRect().bottom,
      questionBottom: node.getBoundingClientRect().bottom,
    }));
    expect(landscapeLayout.firstChoiceBottom).toBeLessThanOrEqual(landscapeLayout.questionBottom);
    const sendBottom = await page.locator('.chat-full .sendrow').evaluate(node => node.getBoundingClientRect().bottom);
    expect(sendBottom).toBeLessThanOrEqual(await page.evaluate(() => window.innerHeight));
    await page.setViewportSize({ width: 390, height: 844 });
    // 最下部を読んでいるときの質問更新は、履歴の最下部への追従を保つ。
    await page.locator('.chat-full .chat-history').evaluate(node => {
      node.style.overflowAnchor = 'none';
      node.scrollTop = node.scrollHeight;
    });
    await page.evaluate(() => {
      const chatCard = Object.values(cards)[0];
      chatCard.waiting = false;
      chatCard.lastLines = '';
      updateChatFull(chatCard, chatCard.chatData);
    });
    await page.evaluate(() => {
      const chatCard = Object.values(cards)[0];
      chatCard.waiting = true;
      chatCard.lastLines = 'どちらにしますか？\n❯ 1. はい\n  2. はい（今後は確認しない）\n  3. いいえ（理由を入力する）\n  4. 中止する';
      updateChatFull(chatCard, chatCard.chatData);
    });
    const bottomGap = await page.locator('.chat-full .chat-history').evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
    expect(bottomGap).toBeLessThan(40);
    // 選択肢のない質問文には15vh制限を掛けない。
    await page.evaluate(() => {
      const chatCard = Object.values(cards)[0];
      chatCard.waiting = true;
      chatCard.lastLines = Array.from({ length: 8 }, (_, i) => `↑↓ 手順 ${i + 1}`).join('\n');
      renderChatQuestion(chatCard, document.querySelector('.chat-full .chat-question'));
    });
    await expect(fullQuestion).not.toHaveClass(/has-choices/);
    expect(await fullQuestion.locator('div').evaluate(node => getComputedStyle(node).maxHeight)).toBe('none');
    const summary = page.locator('.chat-full details summary').last();
    await expect(summary).toBeVisible();
    expect(await summary.evaluate(node => getComputedStyle(node, '::before').content)).toContain('▸');
    await summary.click();
    expect(await summary.evaluate(node => getComputedStyle(node, '::before').content)).toContain('▾');
    await summary.click();
    const cardSend = await card.locator('.sendrow button').evaluate(node => getComputedStyle(node).backgroundColor);
    const fullSend = await page.locator('.chat-full .sendrow button').evaluate(node => getComputedStyle(node).backgroundColor);
    expect(fullSend).toBe(cardSend);
    expect(fullRequests).toBeGreaterThanOrEqual(2);
    await page.locator('.chat-history').evaluate(node => { node.scrollTop = 0; });
    const anchorBefore = await page.locator('.chat-full .chat-text').first().evaluate(node => node.getBoundingClientRect().top);
    await page.getByRole('button', { name: 'さらに前を読み込む' }).click();
    await expect(page.locator('.chat-full .chat-text').first()).toHaveText('過去の質問');
    const anchorAfter = await page.getByText('直近 0', { exact: true }).evaluate(node => node.getBoundingClientRect().top);
    expect(Math.abs(anchorAfter - anchorBefore)).toBeLessThan(3);
    await page.locator('.chat-full details').last().evaluate(node => { node.open = true; });
    answer = '更新後の回答';
    end = 120;
    await expect(page.locator('.chat-full [role="status"]')).toHaveText('最新の取得に失敗しました。', { timeout: 10000 });
    await expect(page.locator('.chat-full .chat-text').last()).toHaveText('回答\n\n' + answer, { timeout: 10000 });
    await expect(page.locator('.chat-full [role="status"]')).toBeEmpty();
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

    await page.evaluate(() => {
      const chatCard = Object.values(cards)[0];
      chatCard.chatData = { available: true, truncated: true, messages: [] };
      chatCard.status = 'running';
      renderChatCard(chatCard.termId);
    });
    await expect(card.locator('.chat-messages')).toContainText('AI の最後の返答は、長い作業の記録より前にあります。全画面で読めます。');
    await expect(card.locator('.chat-messages [role="status"]')).toHaveText('作業中…');

    await page.unroute('**/api/mobile-chat?*');
    await page.reload();
    await expect(page.locator('#list .card').first().locator('.chat-unavailable')).toContainText('チャット表示にできません');
  } finally { await browser.close(); await closeApp({ app, tmpRoot }); }
});

// カード内の実際の描画経路で、長い出力と読書位置の維持を確かめる。
test('mobile card outputs are bounded and follow only at the bottom', async () => {
  const port = await getFreePort();
  const { app, tmpRoot } = await launchApp({ port, prefix: 'vk-terminals-e2e-output-scroll-' });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, baseURL: `http://127.0.0.1:${port}` });
    const lines = Array.from({ length: 200 }, (_, i) => `出力 ${i} abcdefghijklmnopqrstuvwxyz`).join('\n');
    let answer = lines;
    let paneName = 'スクロール確認';
    await page.route('**/api/mobile-chat?*', route => route.fulfill({ json: {
      available: true, messages: [{ role: 'assistant', text: answer, tools: [] }],
    } }));
    // 実端末の起動待ちに依存せず、同じカードへ出力を送り続ける。
    await page.route('**/api/states', route => route.fulfill({ json: {
      terminals: { '1': { termId: '1', status: 'idle', lastLines: answer, displayTitle: paneName } },
      updatedAt: Date.now(),
    } }));
    await page.goto('/');
    const card = page.locator('#list .card').first();
    const chat = card.locator('.chat-messages');
    await expect(chat.locator('.chat-text')).toHaveText(answer);
    const bottomGap = node => node.scrollHeight - node.clientHeight - node.scrollTop;
    await expect(chat).toHaveAccessibleName('チャットの会話: スクロール確認');
    await expect(card.locator('pre.lines')).toHaveAttribute('aria-label', '端末の出力: スクロール確認');
    paneName = '変更したペイン名';
    await expect(chat).toHaveAccessibleName('チャットの会話: 変更したペイン名');
    await expect(card.locator('pre.lines')).toHaveAttribute('aria-label', '端末の出力: 変更したペイン名');
    // 初回は末尾。Tab でフォーカス可能で、出力の高さは半画面まで。
    for (const output of [chat, card.locator('pre.lines')]) {
      if (await output.getAttribute('class') === 'lines') {
        await card.locator('.chat-mode button', { hasText: '端末' }).click();
      }
      await expect(output).toHaveAccessibleName((await output.getAttribute('class') === 'lines' ? '端末の出力: ' : 'チャットの会話: ') + paneName);
      await expect.poll(() => output.evaluate(bottomGap)).toBeLessThanOrEqual(1);
      const size = await output.evaluate(node => ({ height: node.clientHeight, scroll: node.scrollHeight, viewport: innerHeight, tab: node.tabIndex }));
      expect(size.height).toBeLessThanOrEqual(size.viewport / 2 + 24);
      expect(size.scroll).toBeGreaterThan(size.height);
      expect(size.tab).toBe(0);
      await output.focus();
      const beforeKey = await output.evaluate(node => node.scrollTop);
      await page.keyboard.press('ArrowUp');
      await page.waitForTimeout(200);
      await expect(output).toBeFocused();
      expect(await output.evaluate(node => node.scrollTop)).toBeLessThan(beforeKey);
      const marker = await output.getAttribute('class');
      // 内容が同じポーリングでは scrollTop の setter 自体を呼ばない。
      await output.evaluate(node => {
        const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
        node.scrollWrites = 0;
        Object.defineProperty(node, 'scrollTop', {
          configurable: true,
          get() { return descriptor.get.call(this); },
          set(value) { this.scrollWrites++; descriptor.set.call(this, value); },
        });
      });
      await page.waitForResponse(response => response.url().endsWith('/api/states'));
      await page.waitForTimeout(150);
      expect(await output.evaluate(node => node.scrollWrites)).toBe(0);
      await output.evaluate(node => { delete node.scrollTop; });
      // 3000文字を超えた末尾更新で先頭を削っても、残る読書中の行は同じ位置に見える。
      await output.evaluate(node => { node.scrollTop = 500; node.dispatchEvent(new Event('scroll')); });
      const anchor = await output.evaluate(node => {
        const text = node.classList.contains('lines') ? node.firstChild : node.querySelector('.chat-paragraph').firstChild;
        const range = document.createRange();
        const content = text.textContent;
        for (let index = 0; index < content.length; index = content.indexOf('\n', index) + 1) {
          range.setStart(text, index);
          range.setEnd(text, content.indexOf('\n', index) < 0 ? content.length : content.indexOf('\n', index));
          const top = range.getBoundingClientRect().top - node.getBoundingClientRect().top;
          if (top >= 0) return { line: range.toString(), top, firstLine: content.split('\n')[0] };
          if (!content.includes('\n', index)) break;
        }
      });
      answer += Array.from({ length: 5 }, (_, i) => `\n追加出力 ${marker} ${i} abcdefghijklmnopqrstuvwxyz`).join('');
      await expect.poll(() => output.textContent()).toContain(`追加出力 ${marker} 4`);
      if (marker === 'lines') {
        expect(answer.length).toBeGreaterThan(3000);
        expect((await output.textContent()).split('\n')[0]).not.toBe(anchor.firstLine);
      }
      const anchorTop = await output.evaluate((node, line) => {
        const text = node.classList.contains('lines') ? node.firstChild : node.querySelector('.chat-paragraph').firstChild;
        const index = text.textContent.indexOf(line);
        if (index < 0) throw new Error('読書中の行が消えた');
        const range = document.createRange();
        range.setStart(text, index); range.setEnd(text, index + line.length);
        return range.getBoundingClientRect().top - node.getBoundingClientRect().top;
      }, anchor.line);
      expect(Math.abs(anchorTop - anchor.top)).toBeLessThanOrEqual(1);
      await output.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
      answer += Array.from({ length: 30 }, (_, i) => `\n末尾更新 ${marker} ${i} abcdefghijklmnopqrstuvwxyz`).join('');
      await expect.poll(() => output.textContent()).toContain(`末尾更新 ${marker} 29`);
      await expect.poll(() => output.evaluate(bottomGap)).toBeLessThanOrEqual(1);
    }
    // 同じ JS タスク内で往復し、途中にポーリングを挟まない。
    for (const mode of ['チャット', '端末']) {
      await card.locator('.chat-mode button', { hasText: mode }).click();
      const output = mode === 'チャット' ? chat : card.locator('pre.lines');
      await expect.poll(() => output.evaluate(bottomGap)).toBeLessThanOrEqual(1);
      await card.evaluate((node, mode) => {
        const buttons = [...node.querySelectorAll('.chat-mode button')];
        const current = buttons.find(button => button.textContent === mode);
        const other = buttons.find(button => button !== current);
        other.click();
        current.click();
      }, mode);
      await expect.poll(() => output.evaluate(bottomGap)).toBeLessThanOrEqual(1);
      answer += `\n高速切替後の更新 ${mode}`;
      await expect.poll(() => output.textContent()).toContain(`高速切替後の更新 ${mode}`);
      await expect.poll(() => output.evaluate(bottomGap)).toBeLessThanOrEqual(1);
    }
    // 過去出力の展開は先頭へ移り、ポーリング後もその位置を保つ。
    await card.getByRole('button', { name: '前の出力を表示', exact: true }).click();
    const pre = card.locator('pre.lines');
    await expect.poll(() => pre.evaluate(node => node.scrollTop)).toBe(0);
    answer += '\n展開後の更新';
    await expect.poll(() => pre.textContent()).toContain('展開後の更新');
    expect(await pre.evaluate(node => node.scrollTop)).toBe(0);
    await card.getByRole('button', { name: '前の出力をたたむ', exact: true }).first().click();
    await expect.poll(() => pre.evaluate(bottomGap)).toBeLessThanOrEqual(1);
  } finally {
    await browser.close();
    await closeApp({ app, tmpRoot });
  }
});
