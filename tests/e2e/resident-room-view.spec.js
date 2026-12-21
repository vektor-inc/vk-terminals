const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { launchAppAndWait, getFreePort, closeApp } = require('./helpers/electron-app');
const { seedRoom } = require('./helpers/resident-room-cli');
const { readJsonLines } = require('./helpers/resident-pane-access-cli');

for (const engine of ['claude', 'codex']) {
  // @title 相談ルームの画面から常駐と相談する
  // @step サイドバーから開き、@候補で人が投稿する。常駐の返事を同じスレッドへ投稿し、スレッドを止める。
  // @check 時系列の発言・即時の追記・宛先への配達・停止状態・閉じた間の新着が表示され、しまうと通常ペインが元の並びに戻る。
  test(`${engine}: 相談ルームの表示・投稿・新着・停止・ペイン復元`, async () => {
    test.setTimeout(240000);
    let running;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-room-view-', launchAi: true, env: { SHELL: '/bin/zsh' },
        config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
        seedHome: home => seedRoom(home, [{ id: 'room-view-a', name: '相談役A', role: '調査', persona: '丁寧', engine, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4', knowledge: [] }]),
      });
      const { win, tmpHome } = running;
      await expect.poll(() => readJsonLines(path.join(tmpHome, 'launches.jsonl')).length).toBeGreaterThanOrEqual(1);
      const run = async text => {
        const file = path.join(tmpHome, 'room-results.json'); fs.rmSync(file, { force: true });
        const thread = await win.evaluate(() => selectedRoomThreadForTest());
        fs.writeFileSync(path.join(tmpHome, 'trigger.json'), JSON.stringify({ as: '相談役A', steps: [{ tool: 'post_to_room', args: { thread, text } }] }));
        let response;
        await expect.poll(() => { try { response = JSON.parse(fs.readFileSync(file, 'utf8')); return response[1]?.body?.ok; } catch { return false; } }, { timeout: 90000 }).toBe(true);
      };
      // 通常ペインの並びと、操作前から格納したペインを分けて記録する。
      const before = await win.evaluate(async () => {
        await addPane(null, { noClaude: true });
        const stashed = await addPane(null, { noClaude: true }); stashPane(stashed.paneId);
        // アプリ内部の状態ではなく、公開IPCからテストの対象スレッドを取る。
        window.selectedRoomThreadForTest = async () => (await VKIpc.invoke('resident-room:list')).threads[0].id;
        return { order: tree.order.slice(), stash: tree.stashOrder.slice() };
      });
      await win.evaluate(() => setSidebarOpen(true));
      const row = win.locator('#resident-room-open'); await expect(row).toBeVisible(); await row.click();
      const room = win.locator('.resident-room'); await expect(room).toBeVisible();
      const input = room.locator('textarea'); await expect(input).toBeVisible();
      await input.fill('@相談');
      await room.getByRole('option', { name: '相談役A', exact: true }).click();
      await expect(input).toHaveValue('@相談役A ');
      await input.fill('@相談役A 人からの相談です'); await room.getByRole('button', { name: '送信', exact: true }).click();
      await expect(room.locator('article')).toHaveCount(1);
      await expect.poll(() => readJsonLines(path.join(tmpHome, 'room-received.jsonl')).some(item => item.name === '相談役A' && item.text.includes('人からの相談です')), { timeout: 60000 }).toBe(true);
      await run('調査の返事です');
      await expect(room.locator('article')).toHaveCount(2, { timeout: 30000 });
      await expect(room.locator('article .resident-room-message-text')).toHaveText(['@相談役A 人からの相談です', '調査の返事です']);
      await room.getByRole('button', { name: '相談ルームをしまう' }).click();
      expect(await win.evaluate(() => ({ order: tree.order.slice(), stash: tree.stashOrder.slice() }))).toEqual(before);
      await run('画面を閉じた間の新しい発言');
      await expect(row).toContainText('新着 1');
      await row.click(); await expect(room.locator('article')).toHaveCount(3);
      await room.getByRole('button', { name: 'スレッドを止める', exact: true }).click();
      await win.getByRole('alertdialog', { name: 'スレッドを止める確認' }).getByRole('button', { name: '止める', exact: true }).click();
      await expect(room.locator('.resident-room-band')).toContainText('このスレッドは止めました');
      await expect(input).toBeHidden(); await expect(room.getByRole('button', { name: 'スレッドを止める', exact: true })).toBeHidden();
    } finally { await closeApp(running); }
  });
}
