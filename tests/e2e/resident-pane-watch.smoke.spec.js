const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { launchAppAndWait, closeApp, getFreePort } = require('./helpers/electron-app');
const { seedPaneAccess, readJsonLines } = require('./helpers/resident-pane-access-cli');
const { seedRoom } = require('./helpers/resident-room-cli');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// @title 幅の変更による描き直しでは見守りを消費しない
// @step 待機中に登録し、2.5秒以上幅を変え続け、続けて作業ペインへ入力する
// @check 描き直しでは札が残り知らせは0件。本当の作業が止まると1件届く。
test('待機中の描き直しを除外し、次の作業停止を一度知らせる', async () => {
  test.setTimeout(120000);
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-watch-', launchAi: true,
      env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
      seedHome: home => {
        // 既存の作業用・常駐用の偽CLIを、起動引数で振り分ける。本物のAIは呼ばない。
        const bin = path.join(home.tmpHome, 'bin');
        seedPaneAccess(home, []);
        const workSource = fs.readFileSync(path.join(bin, 'claude'), 'utf8').replaceAll(
          "draw(); process.stdout.on('resize', draw);",
          "draw(); process.stdout.on('resize', draw); process.stdin.on('data', () => { const timer = setInterval(draw, 100); setTimeout(() => clearInterval(timer), 4000); });"
        );
        fs.writeFileSync(path.join(bin, 'work-fake'), workSource, { mode: 0o755 });
        seedRoom(home, [{ id: 'watcher', name: '見守り役', engine: 'claude', model: 'sonnet', role: '見守る', persona: '丁寧', knowledge: [] }]);
        fs.mkdirSync(path.join(bin, 'resident'));
        fs.copyFileSync(path.join(bin, 'claude'), path.join(bin, 'resident', 'claude'));
        fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\ncase "$*" in\n*--append-system-prompt-file*) exec "$(dirname "$0")/resident/claude" "$@" ;;\n*) exec "$(dirname "$0")/work-fake" "$@" ;;\nesac\n', { mode: 0o755 });
      } });
    const { win, app, tmpHome } = running;
    const results = path.join(tmpHome, 'room-results.json');
    const notices = () => readJsonLines(path.join(tmpHome, 'room-received.jsonl')).filter(item => item.text.includes('【見守りの知らせ】'));
    const run = async steps => {
      fs.rmSync(results, { force: true });
      fs.writeFileSync(path.join(tmpHome, 'trigger.json'), JSON.stringify({ as: '見守り役', steps }));
      await expect.poll(() => fs.existsSync(results), { timeout: 30000 }).toBe(true);
      return JSON.parse(fs.readFileSync(results, 'utf8'));
    };
    let work;
    await expect.poll(async () => {
      const value = await run([{ tool: 'list_panes', args: {} }]);
      work = value[1]?.body.panes?.find(item => item.kind === 'work' && ['idle', 'waiting'].includes(item.state));
      return !!work;
    }, { timeout: 30000 }).toBe(true);
    const registered = await run([{ tool: 'watch_pane', args: { pane: work.pane } }]);
    expect(registered[1].body.ok).toBe(true);
    const badge = win.locator('.pane .pane-watch-badge:visible');
    await expect(badge).toHaveCount(1);
    // 実際のウィンドウ幅を変え、PTYのSIGWINCHによる描き直しを状態報告に当てる。
    for (let n = 0; n < 12; n++) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 800), 1100 + (n % 2) * 120);
      await sleep(250);
    }
    await sleep(6000);
    expect(notices()).toHaveLength(0);
    await expect(badge).toHaveCount(1);
    // 入力を伴う出力は本当の作業。複数回の報告をまたいでから静止させる。
    const input = win.locator('.pane .xterm-helper-textarea').first();
    await input.focus();
    await win.keyboard.type('a');
    await expect.poll(() => notices().length, { timeout: 30000 }).toBe(1);
    await expect(badge).toHaveCount(0);
    await sleep(3000);
    expect(notices()).toHaveLength(1);
  } finally {
    if (running) await closeApp(running);
  }
});

for (const { working, reopen = false, stopWhileClosed = false } of [
  { working: false }, { working: true },
  { working: false, reopen: true }, { working: true, reopen: true },
  { working: true, reopen: true, stopWhileClosed: true },
]) {
  // @title 格納復帰・ウィンドウ再生成で見守りを誤通知しない
  // @step 偽CLIをファイルで制御し、格納復帰またはウィンドウを閉じてactivateで再生成する
  // @check 作業中と描き直しでは知らせ0件で札が残り、本当の作業停止では1件届く
  test(`フォーカス通知と${reopen ? 'ウィンドウ再生成' : 'グリッド復帰'}（作業中=${working}・閉鎖中に停止=${stopWhileClosed}）`, async () => {
    test.skip(reopen && process.platform !== 'darwin', 'ウィンドウ閉鎖後のactivateはmacOSの動作');
    let running;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-watch-focus-', launchAi: true,
        env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome, confirmClose: 'never' }),
        seedHome: home => {
          const bin = path.join(home.tmpHome, 'bin');
          seedPaneAccess(home, []);
          // 作業の開始・停止はファイルで制御する。一定時間で勝手に止めず、検証後に止める。
          fs.writeFileSync(path.join(bin, 'work-fake'), `#!${process.execPath}\n` + String.raw`
const fs = require('fs'), path = require('path');
const home = process.env.HOME;
if (process.argv.includes('--help')) { console.log('--system-prompt-snapshot'); process.exit(0); }
process.stdin.setRawMode(true);
process.stdout.write('\x1b[?1004h');
const draw = () => process.stdout.write('\x1b[2J\x1b[HFOCUS-WORK ' + (fs.existsSync(path.join(home, 'working')) ? 'BUSY' : 'IDLE'));
draw();
process.stdin.on('data', data => fs.appendFileSync(path.join(home, 'focus-input.jsonl'), JSON.stringify({text:data.toString()})+'\n'));
// fit直後のフォーカス通知が届いた後、200msの入力ガード外で描き直す。
process.stdout.on('resize', () => setTimeout(draw, 350));
setInterval(() => { if (fs.existsSync(path.join(home, 'working'))) draw(); }, 80);
`, { mode: 0o755 });
          seedRoom(home, [{ id: 'watcher', name: '見守り役', engine: 'claude', model: 'sonnet', role: '見守る', persona: '丁寧', knowledge: [] }]);
          fs.mkdirSync(path.join(bin, 'resident'));
          // 復元後に偽CLI自身から待機画面を描き直せるようにする。
          const residentSource = fs.readFileSync(path.join(bin, 'claude'), 'utf8').replace(
            'setInterval(() => {}, 1000);',
            "setInterval(() => { const file = path.join(home, 'redraw-resident'); if (fs.existsSync(file)) { fs.rmSync(file); draw(); } }, 100);"
          );
          fs.writeFileSync(path.join(bin, 'resident', 'claude'), residentSource, { mode: 0o755 });
          fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\ncase "$*" in\n*--append-system-prompt-file*) exec "$(dirname "$0")/resident/claude" "$@" ;;\n*) exec "$(dirname "$0")/work-fake" "$@" ;;\nesac\n', { mode: 0o755 });
        } });
      const { app, tmpHome } = running;
      let { win } = running;
      const results = path.join(tmpHome, 'room-results.json');
      const notices = () => readJsonLines(path.join(tmpHome, 'room-received.jsonl')).filter(item => item.text.includes('【見守りの知らせ】'));
      const run = async steps => {
        fs.rmSync(results, { force: true });
        fs.writeFileSync(path.join(tmpHome, 'trigger.json'), JSON.stringify({ as: '見守り役', steps }));
        await expect.poll(() => fs.existsSync(results), { timeout: 30000 }).toBe(true);
        return JSON.parse(fs.readFileSync(results, 'utf8'));
      };
      let work;
      await expect.poll(async () => {
        work = (await run([{ tool: 'list_panes', args: {} }]))[1]?.body.panes?.find(item => item.kind === 'work' && item.state === 'idle');
        return !!work;
      }, { timeout: 30000 }).toBe(true);
      // DOMの文字列に依存しないよう、既存の最初の作業ペインを保持する。
      const workPane = win.locator('.pane').first();
      const workId = await workPane.getAttribute('data-id');
      if (working) {
        // 追加した空のシェルだけを格納し、その復帰ボタンで作業先のblurを発生させる。
        if (!reopen) await win.evaluate(async () => {
          const created = await addPane(null, { noClaude: true });
          stashPane(created.paneId);
        });
        fs.writeFileSync(path.join(tmpHome, 'working'), '1');
        await expect.poll(async () => (await run([{ tool: 'list_panes', args: {} }]))[1].body.panes.find(item => item.pane === work.pane)?.state,
          { timeout: 30000 }).toBe('running');
      } else {
        await workPane.locator('.btn-stash').click();
        // 非表示の間に幅を変え、復帰時に必ず端末の列数が変わるようにする。
        await app.evaluate(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows()[0];
          const [width, height] = window.getSize();
          window.setSize(width + 240, height);
        });
      }
      expect((await run([{ tool: 'watch_pane', args: { pane: work.pane } }]))[1].body.ok).toBe(true);
      let badge = win.locator('.pane-watch-badge:visible');
      await expect(badge).toHaveCount(1);
      if (reopen) {
        // 既存のwindow-close E2Eと同じくclose→activateで、実際に画面を作り直す。
        await win.evaluate(() => savePaneLayout());
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
        await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
        if (stopWhileClosed) fs.rmSync(path.join(tmpHome, 'working'));
        [win] = await Promise.all([
          app.waitForEvent('window'),
          app.evaluate(({ app: electronApp }) => { electronApp.emit('activate'); }),
        ]);
        running.win = win;
        await win.waitForSelector('#sidebar', { state: 'attached' });
        await win.waitForFunction(id => {
          const work = terminals[id];
          const resident = Object.values(terminals).find(t => t.resident === true);
          return work?.lastLines?.includes('FOCUS-WORK') && resident?.lastLines?.includes('FAKE-ROOM');
        }, workId);
        fs.writeFileSync(path.join(tmpHome, 'redraw-resident'), '1');
        badge = win.locator('.pane-watch-badge:visible');
        if (!working) expect(await win.evaluate(id => tree.stashOrder.includes(id), workId)).toBe(true);
      } else {
        fs.writeFileSync(path.join(tmpHome, 'focus-input.jsonl'), '');
        if (working) await win.locator(`.pane[data-id="${workId}"] .xterm-helper-textarea`).focus();
        await win.locator('.stash-item .btn-stash-restore').first().click();
        // フォーカス通知が実際にPTYまで到達したことを検証する。
        await expect.poll(() => readJsonLines(path.join(tmpHome, 'focus-input.jsonl')).some(item => item.text.includes(working ? '\x1b[O' : '\x1b[I'))).toBe(true);
      }
      if (!stopWhileClosed) {
        // 偽CLIは検証が終わるまで作業を続けるため、偶然の終了時刻に依存しない。
        await sleep(6500);
        expect(notices()).toHaveLength(0);
        await expect(badge).toHaveCount(1);
      }
      if (!working) {
        fs.writeFileSync(path.join(tmpHome, 'working'), '1');
        await expect.poll(async () => (await run([{ tool: 'list_panes', args: {} }]))[1].body.panes.find(item => item.pane === work.pane)?.state,
          { timeout: 30000 }).toBe('running');
        await sleep(2500);
      }
      if (!stopWhileClosed) fs.rmSync(path.join(tmpHome, 'working'));
      await expect.poll(() => notices().length, { timeout: 30000 }).toBe(1);
      await expect(badge).toHaveCount(0);
      await sleep(2500);
      expect(notices()).toHaveLength(1);
    } finally {
      if (running) await closeApp(running);
    }
  });
}
