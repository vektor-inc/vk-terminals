const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { seedHandoffResident, readJsonLines } = require('./helpers/resident-handoff-fake-cli');

const definition = { id: 'resident-one', engine: 'claude', model: '', name: 'Resident', role: '役割', persona: '丁寧', knowledge: [] };
const ipc = (win, action, ...values) => win.evaluate(([action, values]) => window.VKIpc.invoke(`resident-agents:${action}`, ...values), [action, values]);
const states = win => ipc(win, 'states');
const launches = home => readJsonLines(path.join(home, 'launches.jsonl'));
const submitted = home => readJsonLines(path.join(home, 'submitted.jsonl'));

async function start(env = {}) {
  const port = await getFreePort();
  const running = await launchAppAndWait({ port, prefix: 'resident-handoff-', launchAi: true,
    env: { SHELL: '/bin/zsh', ...env }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => seedHandoffResident(home, definition) });
  await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(1);
  await expect.poll(async () => (await states(running.win))[0]?.conversationId, { timeout: 15000 }).toBe(launches(running.tmpHome)[0].id);
  return { ...running, port };
}
// 会話が長くなった状態にする（偽の CLI が使用量の大きい応答を会話の記録へ書く）。
const makeLong = async ({ win }) => win.evaluate(id => window.VKIpc.send('terminal:input', id, 'bigturn\r'), (await states(win))[0].termId);

test.describe.configure({ timeout: 120000 });

// 段階 1/2 で、要点の依頼が元の会話へ届くまで待つ（届くと確認待ちの案内が消える）。
// 依頼を貼り付けている最中にペインを開くと、端末の大きさが変わって Enter が送られず、引き継ぎがいったん見送られるため、画面の操作は届いてから始める。
const waitForSummaryRequestDelivered = win => expect.poll(async () => { const [state] = await states(win); return [state.handoff?.phase, state.handoffNotice]; }, { timeout: 60000 }).toEqual(['summarizing', null]);

// @title 常駐エージェントの会話の引き継ぎ（成功）
// @check 会話が基準を超えると要点を作り、同じペインで新しい会話へ切り替わり、最初の発言は固定文と要点のファイルの場所だけになる。
test('会話が長くなると要点を渡して新しい会話へ切り替わる', async () => {
  let running;
  try {
    running = await start();
    const { win, tmpHome } = running;
    const originalId = (await states(win))[0].conversationId;
    const termId = (await states(win))[0].termId;
    await makeLong(running);
    // 要点の依頼が、固定文で元の会話へ届く。
    await expect.poll(() => submitted(tmpHome).filter(item => item.text.includes('VK_HANDOFF_BEGIN')).length, { timeout: 60000 }).toBe(1);
    // 新しい会話が同じペインで始まり、最初の発言は要点のファイルの場所を指す。
    await expect.poll(() => launches(tmpHome).length, { timeout: 60000 }).toBe(2);
    const next = launches(tmpHome)[1];
    expect(next.id).not.toBe(originalId);
    expect(next.first).toMatch(/\.handoff /);
    expect(next.first).not.toContain('テスト用の要点');
    const summaryFile = /(\/\S+\.handoff)/.exec(next.first)[1];
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('テスト用の要点');
    expect(fs.statSync(summaryFile).mode & 0o777).toBe(0o600);
    await expect.poll(async () => { const [state] = await states(win); return [state.conversationId, state.handoff, state.handoffNotice]; }, { timeout: 30000 }).toEqual([next.id, null, 'done']);
    expect((await states(win))[0].termId).toBe(termId);
    // 閉じる操作で案内が消える。
    await ipc(win, 'handoff-dismiss', 'resident-one');
    await expect.poll(async () => (await states(win))[0].handoffNotice).toBeNull();
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（要点が作られない）
// @check 要点が作られなければ元の会話を続け、起動の失敗の回数には数えない。
test('要点が返ってこないときは元の会話を続ける', async () => {
  let running;
  try {
    running = await start({ HANDOFF_MODE: 'silent' });
    const { win, tmpHome } = running;
    const originalId = (await states(win))[0].conversationId;
    await makeLong(running);
    await expect.poll(() => submitted(tmpHome).filter(item => item.text.includes('VK_HANDOFF_BEGIN')).length, { timeout: 60000 }).toBe(1);
    // 180 秒の待ちは待たず、この確認では依頼が届き、元の会話が残っていることまでを見る。
    expect(launches(tmpHome)).toHaveLength(1);
    const [state] = await states(win);
    expect(state.conversationId).toBe(originalId);
    expect(state.failures).toBe(0);
    expect(state.status).toBe('running');
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（利用者の入力で取りやめ）
// @check 要点をまとめている間に利用者が文字を入力すると、引き継ぎを取りやめて元の会話を続け、取りやめの案内を出す。
test('要点をまとめている間に入力すると取りやめて元の会話を続ける', async () => {
  let running;
  try {
    running = await start({ HANDOFF_MODE: 'silent' });
    const { win, tmpHome } = running;
    const originalId = (await states(win))[0].conversationId;
    const termId = (await states(win))[0].termId;
    await makeLong(running);
    await waitForSummaryRequestDelivered(win);
    // ペインを表示すると、見出しに青い「引き継ぎ中」、上部に案内の帯が出る（しまってある間は、始めるのを待たずに始めるため、始まってから表示する）。
    await win.locator('.resident-card-pane').click();
    await expect(win.locator('.pane-status[data-status="handoff"]')).toHaveText('引き継ぎ中');
    await expect(win.locator('.resident-handoff-band:not([hidden]) .resident-handoff-title')).toContainText('1/2 要点をまとめています');
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'a'), termId);
    await expect.poll(async () => { const [state] = await states(win); return [state.handoff, state.handoffNotice]; }, { timeout: 30000 }).toEqual([null, 'cancelled']);
    expect(launches(tmpHome)).toHaveLength(1);
    expect((await states(win))[0].conversationId).toBe(originalId);
    await expect(win.locator('.resident-handoff-band:not([hidden]) .resident-handoff-title')).toHaveText('引き継ぎを取りやめました。今の会話を続けられます。');
    // 取りやめの案内は、次に文を送ると消える。
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, '\r'), termId);
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 10000 }).toBeNull();
    await expect(win.locator('.resident-handoff-band:not([hidden])')).toHaveCount(0);
  } finally { if (running) await closeApp(running); }
});

const focusInTerminal = win => win.evaluate(() => !!document.activeElement?.closest('.term-container'));
const focusInDraft = win => win.evaluate(() => document.activeElement?.classList.contains('resident-handoff-draft') === true);

// 段階 2/2 に入るまで進め、ペインを表示して端末にフォーカスを置く（始まるのを待たないよう、段階 1/2 で依頼が届いてから表示する）。
// 呼び出し側は HANDOFF_SUMMARY_HOLD を指定して起動する。端末にフォーカスを置くまで要点の返答を止め、段階 2/2 へ先に進まないようにする。
async function enterSwitchingWithTerminalFocus(running, onRows = () => {}) {
  const { win } = running;
  await makeLong(running);
  await waitForSummaryRequestDelivered(win);
  await win.locator('.resident-card-pane').click();
  await win.locator('.pane .xterm').click();
  expect(await focusInTerminal(win)).toBe(true);
  onRows(await win.evaluate(() => Object.values(terminals).find(t => t.resident).term.rows));
  fs.writeFileSync(path.join(running.tmpHome, 'release-summary'), '');
  await expect.poll(async () => (await states(win))[0].handoff?.phase, { timeout: 60000 }).toBe('switching');
}

// @title 常駐エージェントの会話の引き継ぎ（段階 2/2 の入力）
// @check 段階 2/2 に入ると端末のフォーカスが下部の欄へ移り、打った文字・止められた入力が欄に残り、/api/send は 409 を返し、預けた文は新しい会話へ届き、済んだあとはフォーカスが端末へ戻る。
test('段階 2/2: 端末の入力が欄に入り、預けた文が新しい会話へ届き、/api/send は 409', async () => {
  let running;
  try {
    running = await start({ HANDOFF_SUMMARY_HOLD: '1', HANDOFF_FIRST_DELAY_MS: '15000' });
    const { win, tmpHome } = running;
    const port = running.port;
    let rowsBefore = 0;
    await enterSwitchingWithTerminalFocus(running, rows => { rowsBefore = rows; });
    // 端末にあったフォーカスは、下部の欄へ移る。
    await expect.poll(() => focusInDraft(win), { timeout: 5000 }).toBe(true);
    // 欄は端末の下にあり、帯は案内だけ（欄を含まない）。
    const geometry = await win.evaluate(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      return { band: box('.resident-handoff-band'), term: box('.pane .term-container'), dock: box('.resident-handoff-dock'), bandHasDraft: !!document.querySelector('.resident-handoff-band .resident-handoff-draft') };
    });
    expect(geometry.bandHasDraft).toBe(false);
    // 箱の内側の余白は、中の最大の間隔以上（#731 U23・U24）。
    const spacing = await win.evaluate(() => {
      const num = value => parseFloat(value) || 0;
      const dock = getComputedStyle(document.querySelector('.resident-handoff-dock'));
      const band = getComputedStyle(document.querySelector('.resident-handoff-band'));
      return { dockPad: Math.min(num(dock.paddingTop), num(dock.paddingBottom)), dockGap: num(dock.rowGap), bandPad: Math.min(num(band.paddingTop), num(band.paddingBottom)), bandGap: Math.max(num(band.rowGap), num(band.columnGap)) };
    });
    expect(spacing.dockPad).toBeGreaterThanOrEqual(spacing.dockGap);
    expect(spacing.bandPad).toBeGreaterThanOrEqual(spacing.bandGap);
    expect(geometry.dock.top).toBeGreaterThanOrEqual(geometry.term.bottom - 1);
    expect(geometry.band.bottom).toBeLessThanOrEqual(geometry.term.top + 1);
    // 欄の分だけ端末の行数が減り（画面の照合は採り直される）、済んだあとに戻る。
    const rowsDuring = await win.evaluate(() => Object.values(terminals).find(t => t.resident).term.rows);
    expect(rowsDuring).toBeLessThan(rowsBefore);
    // 打った文字は欄に入る。端末へ届いた入力（止められたもの）も欄へ回る。
    await win.keyboard.type('abc');
    const termId = (await states(win))[0].termId;
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'def'), termId);
    await expect(win.locator('.resident-handoff-draft')).toHaveValue('abcdef');
    expect(submitted(tmpHome).some(item => item.text.includes('abcdef'))).toBe(false);
    // /api/send は溜めずに 409 を返す。
    const response = await fetch(`http://127.0.0.1:${port}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ termId, input: 'x' }) });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe('resident-handoff-in-progress');
    // 欄の文を預けると送信待ちに出る。
    await win.getByRole('button', { name: '済んだら送る' }).click();
    await expect(win.locator('.resident-handoff-queue-text')).toHaveText('abcdef');
    // 引き継ぎが済むと、預けた文が新しい会話へ届く。欄は空でフォーカスが欄にあったため、フォーカスは端末へ戻る。
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 60000 }).toBe('done');
    const newId = launches(tmpHome)[1].id;
    await expect.poll(() => submitted(tmpHome).filter(item => item.text === 'abcdef').map(item => item.id), { timeout: 30000 }).toEqual([newId]);
    await expect.poll(() => focusInTerminal(win), { timeout: 5000 }).toBe(true);
    await expect(win.locator('.resident-handoff-dock')).toBeHidden();
    await expect.poll(() => win.evaluate(() => Object.values(terminals).find(t => t.resident).term.rows), { timeout: 5000 }).toBe(rowsBefore);
    // 済んだあとは、通常どおり /api/send を受け付ける。
    const after = await fetch(`http://127.0.0.1:${port}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ termId, input: 'hello' }) });
    expect(after.status).not.toBe(409);
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（送信待ち一覧のキーボード操作）
// @check 2 件預けて 2 件目の「取り消す」にフォーカスを置いたまま引き継ぎが終わり、1 件目が送信中・配達されて消えても、2 件目のボタンは付け直されずフォーカスが残り、Enter で押せる。
test('段階 2/2: 2 件目の「取り消す」にフォーカスを置いたまま引き継ぎが終わっても、1 件目の配達でフォーカスが外れない', async () => {
  let running;
  try {
    running = await start({ HANDOFF_SUMMARY_HOLD: '1', HANDOFF_FIRST_DELAY_MS: '15000' });
    const { win, tmpHome } = running;
    await enterSwitchingWithTerminalFocus(running);
    await ipc(win, 'handoff-pending-add', 'resident-one', '一件目の文');
    await ipc(win, 'handoff-pending-add', 'resident-one', '二件目の文');
    const rows = win.locator('.resident-handoff-queue-item');
    await expect(rows).toHaveCount(2);
    const secondButton = rows.nth(1).getByRole('button', { name: /取り消す/ });
    await secondButton.focus();
    // 一覧が書き換わるたびに、2 件目の行が残っていれば、同じボタンがフォーカスを持っていることを記録する（外れたらその回数が増える）。
    await win.evaluate(() => {
      const button = [...document.querySelectorAll('.resident-handoff-queue-item')][1].querySelector('button');
      const probe = { button, violations: 0, clicks: 0 };
      button.addEventListener('click', () => { probe.clicks += 1; });
      const dock = document.querySelector('.resident-handoff-dock');
      new MutationObserver(() => {
        const row = [...document.querySelectorAll('.resident-handoff-queue-item')].find(item => item.textContent.includes('二件目の文'));
        if (row && (row.querySelector('button') !== probe.button || document.activeElement !== probe.button)) probe.violations += 1;
      }).observe(dock, { subtree: true, childList: true, characterData: true, attributes: true });
      document.addEventListener('keydown', event => { if (event.key === 'Enter') probe.key = { connected: button.isConnected, focused: document.activeElement === button }; }, true);
      window.__queueProbe = probe;
    });
    // 引き継ぎが済み、1 件目の配達が始まって終わるまでの間、2 件目のボタンのフォーカスが外れない。
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 60000 }).toBe('done');
    await expect.poll(() => submitted(tmpHome).filter(item => item.text === '一件目の文').length, { timeout: 30000 }).toBe(1);
    const connected = await win.evaluate(() => window.__queueProbe.button.isConnected);
    if (connected) {
      // 2 件目がまだ一覧にあるうちは、同じボタンにフォーカスが残り、Enter で押せる（配達と競って、押す前に消えたときは確かめない）。
      await win.keyboard.press('Enter');
      const probe = await win.evaluate(() => ({ key: window.__queueProbe.key, clicks: window.__queueProbe.clicks }));
      if (probe.key?.connected) {
        expect(probe.key.focused).toBe(true);
        expect(probe.clicks).toBe(1);
      }
    }
    expect(await win.evaluate(() => window.__queueProbe.violations)).toBe(0);
    await expect(rows.filter({ hasText: '二件目の文' })).toHaveCount(0, { timeout: 30000 });
  } finally { if (running) await closeApp(running); }
});

// 本物の画面の編集（貼り付け・取り消し・やり直し・日本語の変換・端末への貼り付け）で、段階 2/2 の書く欄が仕様どおり動く。
// 貼り付け・取り消し・やり直しは、実際の編集コマンド（webContents.paste / undo / redo）で行う。変換は CDP の Input.imeSetComposition で作る。
const clipboardWrite = (app, text) => app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
const editCommand = (app, name) => app.evaluate(({ BrowserWindow }, command) => { const target = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]; target.webContents[command](); }, name);
const draftBox = win => win.locator('.resident-handoff-draft');
const clearDraft = async win => { await draftBox(win).focus(); await win.keyboard.press('ControlOrMeta+a'); await win.keyboard.press('Delete'); await expect(draftBox(win)).toHaveValue(''); };
const NOT_STORED = '入力が長すぎるため、一部を預かれませんでした。引き継ぎが済んでから、もう一度入力してください。';

// @title 常駐エージェントの会話の引き継ぎ（書く欄の編集）
// @check 段階 2/2 の欄で、収まる貼り付けは取り消し・やり直しができ、長い貼り付けは預からず欄の文が残り、端末への複数行の貼り付けは改行つきで欄に届き、日本語の変換中は状態が更新されても未確定の文字が残る。
test('段階 2/2: 書く欄の貼り付け・取り消し・日本語の変換・端末への複数行の貼り付け', async () => {
  let running;
  try {
    running = await start({ HANDOFF_SUMMARY_HOLD: '1', HANDOFF_FIRST_DELAY_MS: '40000' });
    const { app, win } = running;
    await enterSwitchingWithTerminalFocus(running);
    await expect.poll(() => focusInDraft(win), { timeout: 5000 }).toBe(true);
    const draft = draftBox(win);
    // 収まる貼り付けは、ブラウザーの既定の動作で入り、取り消しとやり直しが効く（選択範囲を置き換えた貼り付けも、直前の文へ戻る）。
    await win.keyboard.type('ab');
    await clipboardWrite(app, 'PASTED');
    await editCommand(app, 'paste');
    await expect(draft).toHaveValue('abPASTED');
    await editCommand(app, 'undo');
    await expect(draft).toHaveValue('ab');
    await editCommand(app, 'redo');
    await expect(draft).toHaveValue('abPASTED');
    await win.keyboard.press('ControlOrMeta+a');
    await clipboardWrite(app, 'XY');
    await editCommand(app, 'paste');
    await expect(draft).toHaveValue('XY');
    await editCommand(app, 'undo');
    await expect(draft).toHaveValue('abPASTED');
    // 4,000 文字を超える貼り付けは、1 回をまるごと預からず知らせ、欄の文はそのまま残る。
    await clipboardWrite(app, 'x'.repeat(4001));
    await editCommand(app, 'paste');
    await expect(win.locator('.resident-handoff-overflow-note')).toHaveText(NOT_STORED);
    await expect(draft).toHaveValue('abPASTED');
    await expect(win.locator('.resident-handoff-waiting-note')).toHaveCount(0);
    // 連続する改行を含む 4,000 文字（改行を縮めない）は入る。
    await clearDraft(win);
    await clipboardWrite(app, 'a'.repeat(3997) + '\n\n\n');
    await editCommand(app, 'paste');
    await expect.poll(async () => (await draft.inputValue()).length).toBe(4000);
    await clearDraft(win);
    // 端末への貼り付け: ブラケット付き貼り付けモードの有効・無効の両方で、複数行の文が改行つきで欄に届く。
    for (const sequence of ['\x1b[?2004h', '\x1b[?2004l']) {
      await win.evaluate(code => Object.values(terminals).find(t => t.resident).term.write(code), sequence);
      await win.locator('.pane .xterm').click();
      await clipboardWrite(app, '一行目\n二行目\n三行目');
      await editCommand(app, 'paste');
      await expect(draft).toHaveValue('一行目\n二行目\n三行目');
      await clearDraft(win);
    }
    // 日本語の変換中に、端末からの入力と状態の更新が届いても、未確定の文字を書き換えない。確定のあとに端末からの入力が入る。
    const termId = (await states(win))[0].termId;
    const cdp = await win.context().newCDPSession(win);
    await draft.focus();
    await cdp.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 });
    await expect(draft).toHaveValue('にほん');
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'T'), termId);
    await ipc(win, 'states');
    await win.waitForTimeout(500);
    await expect(draft).toHaveValue('にほん');
    await cdp.send('Input.insertText', { text: '日本' });
    await expect(draft).toHaveValue('日本T');
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（変換中に欄が作り直される）
// @check 段階 2/2 で日本語を変換している間に端末から入力が届き、ペインの追加で欄が作り直されても、その入力が欄（共有の下書き）に一度だけ残る。
test('段階 2/2: 変換中に欄が作り直されても、端末から預かった入力が残る', async () => {
  let running;
  try {
    running = await start({ HANDOFF_SUMMARY_HOLD: '1', HANDOFF_FIRST_DELAY_MS: '40000' });
    const { win } = running;
    await enterSwitchingWithTerminalFocus(running);
    await expect.poll(() => focusInDraft(win), { timeout: 5000 }).toBe(true);
    const termId = (await states(win))[0].termId;
    const cdp = await win.context().newCDPSession(win);
    await cdp.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 });
    await expect(draftBox(win)).toHaveValue('にほん');
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'T'), termId);
    // 作り直す前の欄の要素に印を付け、作り直しのあとに、その要素が画面から外れ、別の要素に替わったことを直接確かめる。
    await win.evaluate(() => { window.__oldDraft = document.querySelector('.resident-handoff-draft'); });
    await win.evaluate(() => addPane()); // 描き直しで、欄が作り直される
    await expect.poll(() => win.evaluate(() => {
      const current = document.querySelector('.resident-handoff-draft');
      return !!window.__oldDraft && !document.contains(window.__oldDraft) && !!current && current !== window.__oldDraft;
    }), { timeout: 10000 }).toBe(true);
    // 作り直し後の欄に、変換中だった文字と端末からの入力が 1 回ずつある。
    await expect.poll(async () => (await draftBox(win).inputValue()), { timeout: 10000 }).toBe('にほんT');
    await win.waitForTimeout(1000);
    expect(await draftBox(win).inputValue()).toBe('にほんT');
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（変換中に完了して取り消す）
// @check 空の欄で日本語を変換している間に引き継ぎが完了し、変換を取り消したあと、欄が閉じて端末へフォーカスが戻り、打った文字が新しい会話へ届く。
test('段階 2/2: 空の欄で変換中に完了し、取り消すと、端末へフォーカスが戻って打った文字が届く', async () => {
  let running;
  try {
    running = await start({ HANDOFF_SUMMARY_HOLD: '1', HANDOFF_FIRST_DELAY_MS: '15000' });
    const { win, tmpHome } = running;
    await enterSwitchingWithTerminalFocus(running);
    await expect.poll(() => focusInDraft(win), { timeout: 5000 }).toBe(true);
    const cdp = await win.context().newCDPSession(win);
    await cdp.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 });
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 60000 }).toBe('done');
    await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }); // 変換を取り消す
    await expect(win.locator('.resident-handoff-dock')).toBeHidden();
    await expect.poll(() => focusInTerminal(win), { timeout: 5000 }).toBe(true);
    await win.keyboard.type('z');
    await win.keyboard.press('Enter');
    const newId = launches(tmpHome)[1].id;
    await expect.poll(() => submitted(tmpHome).filter(item => item.text === 'z').map(item => item.id), { timeout: 30000 }).toEqual([newId]);
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（書きかけが残る）
// @check 段階 2/2 の間に欄へ書いて預けなかった文は、済んだあとも欄に残り、自動では送られず、ボタンが「送る」になる。
test('段階 2/2 の書きかけは、済んだあとも欄に残り、自動では送られない', async () => {
  let running;
  try {
    running = await start({ HANDOFF_SUMMARY_HOLD: '1', HANDOFF_FIRST_DELAY_MS: '12000' });
    const { win, tmpHome } = running;
    await enterSwitchingWithTerminalFocus(running);
    await expect.poll(() => focusInDraft(win), { timeout: 5000 }).toBe(true);
    await win.keyboard.type('書きかけ');
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 60000 }).toBe('done');
    await expect(win.locator('.resident-handoff-draft')).toHaveValue('書きかけ');
    await expect(win.locator('.resident-handoff-dock .resident-handoff-button').last()).toHaveText('送る');
    await win.waitForTimeout(3000);
    expect(submitted(tmpHome).some(item => item.text === '書きかけ')).toBe(false);
    await win.getByRole('button', { name: '送る', exact: true }).click();
    await expect.poll(() => submitted(tmpHome).filter(item => item.text === '書きかけ').length, { timeout: 15000 }).toBe(1);
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（済んだあと Tab で「送る」へ移って送る）
// @check 引き継ぎが済んだあと、書きかけの欄から Tab で「送る」へ移して送信すると欄が閉じて端末へフォーカスが戻り、続けて打った文字が新しい会話へ届く。
test('済んだあとに Tab で「送る」へ移って送信すると、端末へフォーカスが戻り、続けて打った文字が届く', async () => {
  let running;
  try {
    running = await start({ HANDOFF_SUMMARY_HOLD: '1', HANDOFF_FIRST_DELAY_MS: '12000' });
    const { win, tmpHome } = running;
    await enterSwitchingWithTerminalFocus(running);
    await expect.poll(() => focusInDraft(win), { timeout: 5000 }).toBe(true);
    await win.keyboard.type('書きかけ');
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 60000 }).toBe('done');
    await expect(win.locator('.resident-handoff-draft')).toHaveValue('書きかけ');
    await win.keyboard.press('Tab'); // 欄から「送る」へ
    await expect(win.getByRole('button', { name: '送る', exact: true })).toBeFocused();
    await win.keyboard.press('Enter');
    await expect.poll(() => submitted(tmpHome).filter(item => item.text === '書きかけ').length, { timeout: 15000 }).toBe(1);
    await expect(win.locator('.resident-handoff-dock')).toBeHidden();
    await expect.poll(() => focusInTerminal(win), { timeout: 5000 }).toBe(true);
    await win.keyboard.type('z');
    await win.keyboard.press('Enter');
    const newId = launches(tmpHome)[1].id;
    await expect.poll(() => submitted(tmpHome).filter(item => item.text === 'z').map(item => item.id), { timeout: 30000 }).toEqual([newId]);
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（新しい会話が応答しない）
// @check 新しい会話が応答せず終了したら元の会話へ戻り、預けた文も元の会話へ届き、起動の失敗の回数には数えない。
test('新しい会話が応答しないときは元の会話へ戻り、預けた文も元の会話へ届く', async () => {
  let running;
  try {
    running = await start({ HANDOFF_FIRST_EXIT_MS: '10000' });
    const { win, tmpHome } = running;
    const originalId = (await states(win))[0].conversationId;
    await makeLong(running);
    await expect.poll(async () => (await states(win))[0].handoff?.phase, { timeout: 60000 }).toBe('switching');
    const added = await ipc(win, 'handoff-pending-add', 'resident-one', '戻っても届ける');
    expect(added.ok).toBe(true);
    // 新しい会話が終了し、元の会話が同じ会話 ID で開き直される。
    await expect.poll(() => launches(tmpHome).length, { timeout: 90000 }).toBe(3);
    expect(launches(tmpHome)[2].id).toBe(originalId);
    await expect.poll(async () => { const [state] = await states(win); return [state.conversationId, state.handoff, state.handoffNotice, state.failures]; }, { timeout: 30000 }).toEqual([originalId, null, 'failed', 0]);
    await expect.poll(() => submitted(tmpHome).filter(item => item.text === '戻っても届ける').map(item => item.id), { timeout: 30000 }).toEqual([originalId]);
    await expect.poll(async () => (await states(win))[0].pendingTexts.length).toBe(0);
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（「今すぐやり直す」が始められないときの理由）
// @check 失敗の帯の「今すぐやり直す」を、本物の IPC を通して押し、始められなかった（記録を保存できない）とき、帯に理由の文が出て、案内と操作が残る。しばらく待っても文は消えない。保存できるようにして押し直すと始まり、理由の文が消える。
test('「今すぐやり直す」が始められないときは、帯に理由の文が出る', async () => {
  let running;
  const directory = () => path.join(running.tmpHome, '.vk-terminals', 'resident-agents');
  const recordFile = () => path.join(directory(), fs.readdirSync(directory()).find(name => /^[a-f0-9]{64}\.json$/.test(name)));
  try {
    running = await start({ HANDOFF_FIRST_EXIT_MS: '10000' });
    const { win, tmpHome } = running;
    await makeLong(running);
    await expect.poll(() => launches(tmpHome).length, { timeout: 90000 }).toBe(3);
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 30000 }).toBe('failed');
    await win.locator('.resident-card-pane').click();
    const retry = win.getByRole('button', { name: '今すぐやり直す' });
    await expect(retry).toBeVisible();
    // 記録のファイルの場所に、中身のあるフォルダを置いて、保存を確実に失敗させる（保存のたびに置き場の権限は戻されるため、権限では防げない）。アプリ側の処理は本物のまま。
    const file = recordFile();
    fs.rmSync(file);
    fs.mkdirSync(path.join(file, 'blocker'), { recursive: true });
    await retry.click();
    const note = win.locator('.resident-handoff-retry-note');
    await expect(note).toBeVisible();
    await expect(note).toContainText('状態を保存できなかったため、やり直しを始められませんでした。');
    await expect(retry).toBeVisible();
    // しばらく待っても（周期の更新が届いても）、理由の文は残る。同じ帯のまま通知が届く場合は、単体テスト（residentHandoffView.test.js）で確かめる。
    await win.waitForTimeout(1500);
    await expect(note).toBeVisible();
    // 保存できるようにして押し直すと、始まって理由の文が消える。
    fs.rmSync(file, { recursive: true, force: true });
    await retry.click();
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 15000 }).not.toBe('failed');
    await expect(note).toBeHidden();
  } finally { if (running) await closeApp(running); }
});

// アプリの終了をまたぐ段階 2/2 の復旧。保持役（tmux）にペインを残したまま終了し、同じホームで起動し直す。
async function withRestart(env, body) {
  const { execFileSync } = require('node:child_process');
  const { _electron } = require('@playwright/test');
  const holderDir = fs.realpathSync(fs.mkdtempSync('/tmp/vh-'));
  const entry = path.resolve(__dirname, '../fixtures/embeddedHolderLauncher.js');
  let running;
  const relaunch = async (downMs = 0) => {
    await running.app.close(); running.closed = true;
    if (downMs) await new Promise(resolve => setTimeout(resolve, downMs)); // アプリが止まっている間に、保持役の中の CLI が進む
    running.app = await _electron.launch({ args: [entry], cwd: path.resolve(__dirname, '../..'), env: {
      ...process.env, HOME: running.tmpHome, USERPROFILE: running.tmpHome, SHELL: '/bin/zsh', VK_TERMINALS_E2E: '1', ...env,
      VK_TERMINALS_API_PORT: String(await getFreePort()), VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1',
      VK_TERMINALS_HOLDER_RUN_DIR: holderDir, PATH: path.join(running.tmpHome, 'bin') + path.delimiter + process.env.PATH,
    } });
    running.closed = false;
    running.win = await running.app.firstWindow();
    await running.win.waitForSelector('#sidebar', { state: 'attached' });
    return running.win;
  };
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-handoff-restart-', entry, launchAi: true,
      env: { SHELL: '/bin/zsh', VK_TERMINALS_HOLDER_RUN_DIR: holderDir, ...env },
      config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome, confirmClose: 'never' }), seedHome: home => seedHandoffResident(home, definition) });
    await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(1);
    await expect.poll(async () => (await states(running.win))[0]?.conversationId, { timeout: 15000 }).toBe(launches(running.tmpHome)[0].id);
    await body({ running, relaunch, recordFile: () => { const dir = path.join(running.tmpHome, '.vk-terminals', 'resident-agents'); return JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(name => /^[a-f0-9]{64}\.json$/.test(name))), 'utf8')); } });
  } finally {
    if (running) await closeApp(running);
    try { execFileSync('tmux', ['-S', path.join(holderDir, 'tmux.sock'), 'kill-server'], { stdio: 'ignore' }); } catch { /* 保持役が既に終了 */ }
    fs.rmSync(holderDir, { recursive: true, force: true });
  }
}

// @title 常駐エージェントの会話の引き継ぎ（段階 2/2 の最中にアプリが終了・応答なし）
// @check 新しい会話が応答する前にアプリを終了して起動し直すと、残っていた新しい会話を使わず、元の会話を同じ会話 ID で開き直し、取りやめの記録を残さない。
test('段階 2/2 の最中にアプリを終了し、新しい会話の応答が無いまま起動し直すと元の会話へ戻る', async () => {
  await withRestart({ HANDOFF_FIRST_DELAY_MS: '600000' }, async ({ running, relaunch, recordFile }) => {
    const originalId = (await states(running.win))[0].conversationId;
    await makeLong(running);
    await expect.poll(async () => (await states(running.win))[0].handoff?.phase, { timeout: 60000 }).toBe('switching');
    await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(2);
    await expect.poll(() => recordFile().handoff?.candidateToken, { timeout: 10000 }).toBeTruthy(); // 旧 CLI の終了前に保存している
    expect(recordFile().conversationId).toBe(originalId);
    const win = await relaunch();
    await expect.poll(async () => { const [state] = (await states(win)); return [state?.conversationId, state?.handoff, state?.handoffNotice]; }, { timeout: 90000 }).toEqual([originalId, null, 'failed']);
    await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(3); // 元の会話の開き直し
    const reopened = launches(running.tmpHome).at(-1);
    expect(reopened.id).toBe(originalId);
    expect(reopened.args).toContain('--resume');
    expect(reopened.first).toBeNull();
  });
});

// @title 常駐エージェントの会話の引き継ぎ（段階 2/2 の最中にアプリが終了・応答あり）
// @check アプリの終了中に新しい会話が要点を読んで完了印つきで応答していれば、起動し直したときに新しい会話で確定し、元の会話を開き直さない。
test('段階 2/2 の最中にアプリを終了し、終了中に新しい会話が応答していれば、新しい会話で確定する', async () => {
  await withRestart({ HANDOFF_FIRST_DELAY_MS: '9000' }, async ({ running, relaunch, recordFile }) => {
    await makeLong(running);
    await expect.poll(async () => (await states(running.win))[0].handoff?.phase, { timeout: 60000 }).toBe('switching');
    await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(2);
    const candidate = launches(running.tmpHome)[1];
    await expect.poll(() => recordFile().handoff?.candidateId, { timeout: 10000 }).toBe(candidate.id);
    const win = await relaunch(12000); // 新しい会話の応答（9 秒後）が、アプリの停止中に書かれる
    await expect.poll(async () => { const [state] = (await states(win)); return [state?.conversationId, state?.handoff, state?.handoffNotice]; }, { timeout: 90000 }).toEqual([candidate.id, null, 'done']);
    expect(launches(running.tmpHome)).toHaveLength(2);
  });
});

// @title 常駐エージェントの会話の引き継ぎ（完了印が無い応答）
// @check 新しい会話が要点を読まずに応答しても（完了印が無い）、確定せず、一定時間のあとに元の会話へ戻る。
test('完了印が無い応答では確定しない', async () => {
  let running;
  try {
    running = await start({ HANDOFF_NO_ACK: '1' });
    const { win, tmpHome } = running;
    const originalId = (await states(win))[0].conversationId;
    await makeLong(running);
    await expect.poll(() => launches(tmpHome).length, { timeout: 60000 }).toBe(2);
    await win.waitForTimeout(6000);
    const [state] = await states(win);
    expect(state.handoff?.phase).toBe('switching');
    expect(state.conversationId).toBe(originalId);
    expect(state.handoffNotice).not.toBe('done');
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（停止の帯の「設定を開く」）
// @check アプリ内ブラウザを閉じていても、「設定を開く」で設定画面が開き、「設定」タブの「常駐エージェント（β）」の項目が見える位置に出てフォーカスが当たる。
test('停止の帯の「設定を開く」は、アプリ内ブラウザが閉じていても設定画面を開き、引き継ぐタイミングの項目へ移す', async () => {
  let running;
  try {
    // 引き継いだ直後の新しい会話が基準を超えたままになるよう、最初の応答の使用量を大きくする（自動の引き継ぎが止まり、案内の帯に「設定を開く」が出る）。
    running = await start({ HANDOFF_FIRST_TOKENS: '150000' });
    const { win } = running;
    await makeLong(running);
    await expect.poll(async () => (await states(win))[0]?.handoffNotice, { timeout: 90000 }).toBe('halted');
    // アプリ内ブラウザは閉じたまま（開いていない）。常駐ペインを表示して、案内の帯のボタンを押す。
    expect(await win.evaluate(() => document.getElementById('root')?.classList.contains('internal-browser-overlay') === true)).toBe(false);
    await win.locator('.resident-card-pane').click();
    await win.getByRole('button', { name: '設定を開く' }).click();
    await expect(win.locator('.settings-modal')).toBeVisible();
    const field = win.getByLabel('新しい会話へ自動で引き継ぐタイミング', { exact: true });
    await expect(win.locator('.settings-modal').getByText('常駐エージェント（β）', { exact: true }).first()).toBeVisible();
    await expect(field).toBeVisible();
    await expect(field).toBeInViewport();
    await expect(field).toBeFocused();
  } finally { if (running) await closeApp(running); }
});

// @title 最小ウィンドウで手動やり直しを繰り返す
// @check 2回断られても端末の行数とボタンのクリック領域を保ち、入力を消して押し直すと帯が消える。
test('600×400: 2回断られても端末とボタンを保ち、入力を消すとやり直せる', async () => {
  let running;
  try {
    running = await start();
    const { win, tmpHome } = running;
    const freeze = path.join(tmpHome, 'freeze-handoff');
    fs.writeFileSync(freeze, '');
    await makeLong(running);
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 90000 }).toBe('request-unconfirmed');
    await expect.poll(async () => (await states(win))[0].handoff, { timeout: 60000 }).toBeNull();
    fs.rmSync(freeze);
    await win.locator('.resident-card-pane').click();
    await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(600, 400));
    const termId = (await states(win))[0].termId;
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, '\x15abc'), termId);
    const retry = win.getByRole('button', { name: '今すぐやり直す', exact: true });
    const rows = () => win.evaluate(() => Object.values(terminals).find(t => t.resident).term.rows);
    await win.waitForTimeout(1500);
    const before = await rows();
    for (let count = 1; count <= 2; count++) {
      await retry.click();
      await expect(win.locator('.resident-handoff-retry-note')).toContainText('まだ文字があります');
      await expect(retry).not.toHaveAttribute('aria-disabled', 'true');
      await expect.poll(rows).toBe(before);
      expect(await retry.evaluate(b => { const r = b.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b; })).toBe(true);
    }
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, '\x15'), termId);
    await win.waitForTimeout(500);
    await retry.click();
    await expect(win.locator('.resident-handoff-band')).toBeHidden({ timeout: 15000 });
  } finally { if (running) await closeApp(running); }
});
