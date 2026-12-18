const { test, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { seedResidents, residentDefinition, readLaunches } = require('./helpers/resident-fake-cli');

const ipc = (win, action, value) => win.evaluate(([action, value]) => window.VKIpc.invoke(`resident-agents:${action}`, value), [action, value]);
const states = win => ipc(win, 'states');
const card = (win, id) => win.locator(`.resident-card[data-id="${id}"]`);

async function launch(definitions, options = {}) {
  const port = await getFreePort();
  const running = await launchAppAndWait({
    port, prefix: 'resident-sidebar-', launchAi: true, env: { SHELL: '/bin/zsh' },
    config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome, confirmClose: 'never', ...(options.config || {}) }),
    seedHome: home => seedResidents(home, definitions),
  });
  running.port = port;
  return running;
}

async function waitResidentsRunning(running, count) {
  await expect.poll(async () => (await states(running.win)).filter(state => state.status === 'running' && state.termId).length, { timeout: 40000 }).toBe(count);
}

const post = (running, endpoint, body) => fetch(`http://127.0.0.1:${running.port}/api/${endpoint}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

// @title 常駐エージェントのグループと0件の追加入口
// @check 0件で説明と追加ボタンを出し、追加した定義が再起動なしでカードになる。
test('0件のときは説明と追加の入口を出し、追加するとカードが現れる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const group = win.locator('#resident-agents');
    await expect(group).toBeVisible();
    await expect(group.locator('.sidebar-section-label')).toHaveText('常駐エージェント');
    await expect(group.locator('.resident-agents-empty')).toHaveText('常駐エージェントはまだありません。名前・役割・ペルソナを決めると、専用のペインで動かし続けられます。');
    // 「使い方・ヘルプ」とタスク一覧の間に置く（ヘルプがあるときはその直後、タスク一覧の直前）。
    const order = await win.evaluate(() => Array.from(document.querySelectorAll('#sidebar-menu > *')).map(el => el.id));
    expect(order.indexOf('resident-agents')).toBeGreaterThan(order.indexOf('sidebar-settings'));
    expect(order.indexOf('resident-agents')).toBe(order.indexOf('task-list') - 1);

    await group.getByRole('button', { name: '常駐エージェントを追加' }).click();
    const name = win.locator('#resident-name');
    await expect(name).toBeFocused();
    await name.fill('Alpha');
    await win.locator('#resident-role').fill('一行目の役割\n二行目');
    await win.locator('.resident-modal .settings-save').click();
    await win.locator('.resident-close').click();

    await expect(card(win, await win.evaluate(() => document.querySelector('.resident-card').dataset.id))).toBeVisible();
    await expect(win.locator('.resident-card-name')).toHaveText('Alpha');
    await expect(win.locator('.resident-card-sub')).toHaveText('一行目の役割');
    await expect(group.locator('.resident-agents-empty')).toHaveCount(0);
    // 編集を閉じたら、押した入口があった場所の先頭のボタンへ戻る。
    await expect(win.locator('.resident-card-main')).toBeFocused();
    await waitResidentsRunning(running, 1);
    await expect(win.locator('.resident-card-badge')).toHaveText('待機中');
  } finally { await closeApp(running); }
});

// @title 常駐ペインの置き場所と全面表示
// @check グリッドにも格納一覧にも出さず、カードから全面表示・切り替え・しまうができ、保護ペインも元へ戻る。
test('カードから常駐ペインを全面表示し、別カードへ切り替え、しまうと元の並びへ戻る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', 'Alpha の役割'), residentDefinition('b2', 'Beta')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 2);
    // 通常ペインを用意する。1枚は閉じる保護、1枚は操作前から格納済み。
    const ids = await win.evaluate(async () => {
      const first = tree.order[0];
      const second = await addPane(null, { noClaude: true });
      const third = await addPane(null, { noClaude: true });
      stashPane(third.paneId);
      return { first, second: second.paneId, secondTerm: second.termId, third: third.paneId };
    });
    const protectedResponse = await post(running, 'set-lock', { termId: ids.secondTerm, lock: { close: false } });
    expect(protectedResponse.status).toBe(200);
    await expect.poll(() => win.evaluate(id => terminals[id].lock?.close, ids.second)).toBe(false);

    // 常駐ペインはグリッドにも格納一覧にも出ない。
    await expect(win.locator('.pane')).toHaveCount(2);
    await expect(win.locator('.stash-item')).toHaveCount(1);
    const before = await win.evaluate(() => ({ order: tree.order.slice(), stash: tree.stashOrder.slice(), residents: Object.keys(terminals).filter(id => terminals[id].resident) }));
    expect(before.residents).toHaveLength(2);
    for (const id of before.residents) { expect(before.order).not.toContain(id); expect(before.stash).not.toContain(id); }

    // Alpha を表示する。保護した通常ペインも含めて全部格納され、1枚だけが出る。
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-main').click();
    await expect(win.locator('.pane')).toHaveCount(1);
    const shownPane = win.locator('.pane');
    await expect(shownPane.locator('.resident-pane-name')).toHaveText('Alpha');
    await expect(shownPane.getByRole('button', { name: 'Alphaをしまう' })).toBeVisible();
    for (const hidden of ['.btn-focus-mode', '.btn-stash', '.btn-move', '.btn-split', '.btn-close']) await expect(shownPane.locator(hidden)).toHaveCount(0);
    await expect(alpha.locator('.resident-card-shown')).toBeVisible();
    await expect(alpha.locator('.resident-card-main')).toHaveAttribute('aria-current', 'true');
    await expect(win.locator('.stash-item')).toHaveCount(3);
    await expect(shownPane.locator('.xterm')).toContainText('FAKE-RESIDENT');
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.pane')?.dataset.id || '')).not.toBe('');

    // もう一度押しても、ペインへフォーカスするだけで並びは変わらない。
    await alpha.locator('.resident-card-main').click();
    await expect(win.locator('.pane')).toHaveCount(1);

    // 別の常駐へ切り替える。Alpha は表示中ではなくなる。
    await card(win, 'b2').locator('.resident-card-main').click();
    await expect(shownPane.locator('.resident-pane-name')).toHaveText('Beta');
    await expect(alpha.locator('.resident-card-shown')).toBeHidden();
    await expect(win.locator('.stash-item')).toHaveCount(3);

    // しまう。通常ペインは保護したものも元の順に戻り、操作前から格納済みのものはそのまま。
    await win.getByRole('button', { name: 'Betaをしまう' }).click();
    await expect(win.locator('.pane')).toHaveCount(2);
    await expect(win.locator('.stash-item')).toHaveCount(1);
    const after = await win.evaluate(() => ({ order: tree.order.slice(), stash: tree.stashOrder.slice() }));
    expect(after.order).toEqual(before.order);
    expect(after.stash).toEqual(before.stash);
    // サイドバーが開いているので、フォーカスは Beta のカードの本体ボタンへ戻る。
    await expect(card(win, 'b2').locator('.resident-card-main')).toBeFocused();

    // 再表示しても同じペインで、会話は新しく始まらない。
    const beforeTerm = await win.evaluate(() => Object.values(terminals).find(t => t.resident && t.termId).termId);
    await alpha.locator('.resident-card-main').click();
    await expect(win.locator('.pane')).toHaveCount(1);
    expect(readLaunches(running.tmpHome)).toHaveLength(2);
    expect(await win.evaluate(() => Object.values(terminals).filter(t => t.resident).length)).toBe(2);
    expect(beforeTerm).toBeTruthy();
  } finally { await closeApp(running); }
});

// @title 常駐ペインの出力はしまっている間も続く
// @check 全面表示を閉じたあとも、出力と状態判定が続き、表示時にサイズが合う。
test('しまっている間も出力と状態判定が続き、表示すると画面の大きさに合う', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const termId = (await states(win))[0].termId;
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'work'), termId);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('処理中');
    // しまったまま出力が続き、見えていない間に PTY を小さくしない。
    const size = await win.evaluate(() => { const t = Object.values(terminals).find(x => x.resident); return { cols: t.term.cols, rows: t.term.rows }; });
    await win.waitForTimeout(800);
    expect(await win.evaluate(() => { const t = Object.values(terminals).find(x => x.resident); return { cols: t.term.cols, rows: t.term.rows }; })).toEqual(size);
    await expect.poll(() => win.evaluate(() => Object.values(terminals).find(x => x.resident).term.buffer.active.length)).toBeGreaterThan(5);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect.poll(() => win.evaluate(() => { const t = Object.values(terminals).find(x => x.resident); return t.term.cols; })).toBeGreaterThan(size.cols);
  } finally { await closeApp(running); }
});

// @title 状態表示・停止・再開
// @check 待機中・処理中・入力待ち・停止中・異常を文字で示し、停止の確認と再開が動く。
test('状態の変化・停止の確認・再開・異常の表示', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    const badge = alpha.locator('.resident-card-badge');
    const toggle = alpha.locator('.resident-card-toggle');
    await expect(badge).toHaveText('待機中');
    await expect(toggle).toHaveText('停止');
    const termId = (await states(win))[0].termId;

    // 入力待ち。琥珀の枠・文字・件数（折りたたみ中の見出し）で示す。
    await post(running, 'set-status', { termId, waiting: true });
    await expect(badge).toHaveText('入力待ち');
    await expect(alpha).toHaveClass(/\bis-waiting\b/);
    await win.locator('#resident-agents .sidebar-section-toggle').click();
    await expect(win.locator('.resident-agents-summary')).toContainText('入力待ち 1');
    await win.locator('#resident-agents .sidebar-section-toggle').click();
    await expect(win.locator('.resident-agents-summary')).toBeHidden();

    // 入力待ちの停止は確認する。キャンセルが初期フォーカスで、停止しない。
    await toggle.click();
    const dialog = win.getByRole('alertdialog');
    await expect(dialog).toContainText('「Alpha」は入力待ちです。停止すると、待っている質問に答えられなくなります。会話は残り、「再開」で続きから始められます。停止しますか？');
    await expect(dialog.getByRole('button', { name: 'キャンセル' })).toBeFocused();
    await win.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(toggle).toBeFocused();
    expect((await states(win))[0].status).toBe('running');

    // 入力待ちを解除し、処理中を作る。
    await post(running, 'set-status', { termId, waiting: false });
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'work'), termId);
    await expect(badge).toHaveText('処理中');
    await toggle.click();
    await expect(win.getByRole('alertdialog')).toContainText('「Alpha」は処理中です。停止すると、実行中の応答が中断されます。');
    await win.getByRole('button', { name: '停止する' }).click();
    await expect(badge).toHaveText('停止中');
    await expect(alpha.locator('.resident-card-sub')).toHaveText('「再開」で会話の続きから始めます');
    await expect(toggle).toHaveText('再開');
    await expect(toggle).toBeFocused();
    await expect(alpha.locator('.resident-card-main')).toHaveAttribute('aria-disabled', 'true');
    expect(readLaunches(running.tmpHome)).toHaveLength(1);

    // 再開。同じ会話の続きから始まる。
    await toggle.click();
    await expect(badge).toHaveText('待機中', { timeout: 30000 });
    expect(readLaunches(running.tmpHome)).toHaveLength(2);
    expect(readLaunches(running.tmpHome)[1].id).toBe(readLaunches(running.tmpHome)[0].id);

    // 異常。CLI を3回終えると止まり、理由を省略せずに赤で出す。再開で回復を試せる。
    for (let index = 1; index <= 3; index++) {
      process.kill(readLaunches(running.tmpHome)[index].pid, 'SIGTERM');
      if (index < 3) await expect.poll(() => readLaunches(running.tmpHome).length, { timeout: 25000 }).toBe(index + 2);
    }
    await expect(badge).toHaveText('異常', { timeout: 30000 });
    await expect(alpha).toHaveClass(/\bis-error\b/);
    const error = (await states(win))[0].error;
    await expect(alpha.locator('.resident-card-sub')).toHaveText(error);
    expect(error).toContain('再開');
    await expect(toggle).toHaveText('再開');
    await toggle.click();
    await expect(badge).toHaveText('待機中', { timeout: 30000 });
  } finally { await closeApp(running); }
});

// @title 表示中の常駐エージェントを停止
// @check しまう流れで元の並びへ戻り、フォーカスはカードの「再開」に残る。編集は編集画面を閉じたあと編集ボタンへ戻る。
test('表示中のペインを停止すると元の並びへ戻り、編集後は編集ボタンへ戻る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const before = await win.evaluate(() => tree.order.slice());
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-main').click();
    await expect(win.locator('.pane')).toHaveCount(1);
    // 表示した直後は画面の描き直しで一瞬「処理中」になるため、待機中になってから停止する（確認なしで止まる）。
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    await alpha.locator('.resident-card-toggle').click();
    await expect(win.getByRole('alertdialog')).toHaveCount(0);
    await expect(alpha.locator('.resident-card-badge')).toHaveText('停止中');
    await expect(win.locator('.pane')).toHaveCount(before.length);
    expect(await win.evaluate(() => tree.order.slice())).toEqual(before);
    await expect(alpha.locator('.resident-card-toggle')).toBeFocused();
    await expect(win.locator('.resident-agents-live')).toHaveText('Alphaを停止しました');

    await alpha.getByRole('button', { name: 'Alphaを編集' }).click();
    await expect(win.locator('#resident-name')).toHaveValue('Alpha');
    await win.locator('#resident-name').fill('Alpha2');
    await win.locator('.resident-modal .settings-save').click();
    await win.locator('.resident-close').click();
    await expect(alpha.locator('.resident-card-name')).toHaveText('Alpha2');
    await expect(alpha.locator('.resident-card-edit')).toBeFocused();
    // 停止状態は保存しても保たれる（定義の保存で勝手に再開しない）。
    await expect(alpha.locator('.resident-card-badge')).toHaveText('停止中');
  } finally { await closeApp(running); }
});

// @title サイドバー最小幅での崩れ
// @check 長い名前・理由・英数字でも横にはみ出さず、操作が24px以上で並ぶ。
test('最小幅 240px でカードが横にはみ出さない', async () => {
  const longName = '非常に長い名前の常駐エージェントです' + 'abcdefghijklmnopqrstuvwxyz0123456789';
  const running = await launch([residentDefinition('a1', longName, 'RoleWithoutSpaces' + 'x'.repeat(80)), residentDefinition('b2', '和田')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 2);
    await win.evaluate(() => { setSidebarWidth(240); });
    const overflow = await win.evaluate(() => {
      const sidebar = document.querySelector('#sidebar');
      const right = sidebar.getBoundingClientRect().right;
      const bad = [];
      for (const el of document.querySelectorAll('#resident-agents *')) {
        const rect = el.getBoundingClientRect();
        if (rect.width && rect.right > right + 0.5) bad.push(el.className);
      }
      const nav = document.querySelector('#sidebar-menu');
      return { bad, scroll: nav.scrollWidth - nav.clientWidth };
    });
    expect(overflow.bad).toEqual([]);
    expect(overflow.scroll).toBeLessThanOrEqual(0);
    for (const selector of ['.resident-card-edit', '.resident-card-toggle']) {
      const height = await win.locator(selector).first().evaluate(el => el.getBoundingClientRect().height);
      expect(height).toBeGreaterThanOrEqual(24);
    }
    await expect(win.locator('.resident-card-name').first()).toHaveAttribute('title', longName);
  } finally { await closeApp(running); }
});

// @title アプリ再起動後もしまわれたまま
// @check 全面表示のまま再起動しても、常駐ペインはグリッドにも格納一覧にも出ず、通常ペインは元の並びで戻る。
test('表示中にアプリを再起動しても、常駐ペインはしまわれたまま通常ペインが戻る', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { _electron } = require('@playwright/test');
  const holderDir = fs.realpathSync(fs.mkdtempSync('/tmp/vr-'));
  const entry = path.resolve(__dirname, '../fixtures/embeddedHolderLauncher.js');
  let running;
  try {
    running = await launchAppAndWait({
      port: await getFreePort(), prefix: 'resident-sidebar-holder-', entry, launchAi: true,
      env: { SHELL: '/bin/zsh', VK_TERMINALS_HOLDER_RUN_DIR: holderDir },
      config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome, confirmClose: 'never' }),
      seedHome: home => seedResidents(home, [residentDefinition('a1', 'Alpha')]),
    });
    await waitResidentsRunning(running, 1);
    const extra = await running.win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await card(running.win, 'a1').locator('.resident-card-main').click();
    await expect(running.win.locator('.pane')).toHaveCount(1);
    await running.win.waitForTimeout(800);
    await running.app.close(); running.closed = true;
    running.app = await _electron.launch({ args: [entry], cwd: path.resolve(__dirname, '../..'), env: {
      ...process.env, HOME: running.tmpHome, USERPROFILE: running.tmpHome, SHELL: '/bin/zsh', VK_TERMINALS_E2E: '1',
      VK_TERMINALS_API_PORT: String(await getFreePort()), VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1',
      VK_TERMINALS_HOLDER_RUN_DIR: holderDir, PATH: path.join(running.tmpHome, 'bin') + path.delimiter + process.env.PATH,
    } });
    running.closed = false;
    running.win = await running.app.firstWindow();
    await running.win.waitForSelector('#sidebar', { state: 'attached' });
    await expect(card(running.win, 'a1')).toBeVisible();
    await expect.poll(async () => (await states(running.win))[0]?.status).toBe('running');
    const layout = await running.win.evaluate(() => ({ order: tree.order.slice(), stash: tree.stashOrder.slice(), residents: Object.keys(terminals).filter(id => terminals[id].resident) }));
    expect(layout.residents).toHaveLength(1);
    expect(layout.order).not.toContain(layout.residents[0]);
    expect(layout.stash).not.toContain(layout.residents[0]);
    expect(layout.order.length).toBe(2);
    expect(extra).toBeTruthy();
    await expect(running.win.locator('.pane')).toHaveCount(2);
    await expect(running.win.locator('.stash-item')).toHaveCount(0);
  } finally {
    if (running) await closeApp(running);
    try { execFileSync('tmux', ['-S', path.join(holderDir, 'tmux.sock'), 'kill-server'], { stdio: 'ignore' }); } catch { /* 自分の保持役が既に終了 */ }
    fs.rmSync(holderDir, { recursive: true, force: true });
  }
});

const wideButton = win => win.locator('.internal-browser-toolbar [data-action="wide"]');
const residentTermId = win => win.evaluate(() => Object.values(terminals).find(t => t.resident && t.termId)?.termId ?? null);
const shownResidentCount = win => win.evaluate(() => (paneFocusMode?.resident ? 1 : 0));
const isWide = win => win.locator('#root').evaluate(root => root.classList.contains('internal-browser-wide'));

async function openBrowser(win) {
  await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
  await win.locator('#internal-browser-toggle').click();
  await expect(win.locator('#root')).toHaveClass(/\binternal-browser-open\b/);
}

// @title アプリ内ブラウザの広い表示と常駐の全面表示の行き来
// @check 広い表示中にカードを押すと常駐が出て、常駐の表示中に広い表示を押すと切り替わり、戻すと通常ペインが元の並びへ戻る。
test('アプリ内ブラウザの広い表示と常駐の全面表示を行き来しても、通常ペインが元の並びへ戻る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await win.evaluate(async () => { await addPane(null, { noClaude: true }); await addPane(null, { noClaude: true }); });
    const before = await win.evaluate(() => tree.order.slice());
    expect(before.length).toBeGreaterThan(1);
    await openBrowser(win);

    // 広い表示中にカードを押す。広い表示は解け、常駐がエリアいっぱいに出る。
    await wideButton(win).click();
    await expect(win.locator('#root')).toHaveClass(/\binternal-browser-wide\b/);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('#root')).not.toHaveClass(/\binternal-browser-wide\b/);
    await expect(win.locator('.pane')).toHaveCount(1);
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    expect(await shownResidentCount(win)).toBe(1);

    // 常駐の表示中に広い表示を押す。常駐はしまわれ、広い表示になる。
    await wideButton(win).click();
    await expect(win.locator('#root')).toHaveClass(/\binternal-browser-wide\b/);
    await expect(win.locator('.pane')).toHaveCount(0);
    expect(await shownResidentCount(win)).toBe(0);

    // 広い表示を戻すと、通常ペインは元の並びで戻る。
    await wideButton(win).click();
    await expect(win.locator('#root')).not.toHaveClass(/\binternal-browser-wide\b/);
    await expect(win.locator('.pane')).toHaveCount(before.length);
    expect(await win.evaluate(() => tree.order.slice())).toEqual(before);
  } finally { await closeApp(running); }
});

// 表示中の常駐の CLI を、親のシェルごと終了させる。連続3回の終了は異常になるため、1つのテストで1回だけ使う。
async function killShownResident(win) {
  const termId = await win.evaluate(() => terminals[paneFocusMode.selectedId].termId);
  await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'kill-shell'), termId);
  // 表示中のペインが片付くまで待つ（復旧の新しいペインはこの後に現れる）。
  await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(0);
  return termId;
}
async function waitRecovered(win, agentId, oldTermId) {
  await expect.poll(async () => (await states(win)).find(s => s.id === agentId)?.termId, { timeout: 40000 }).not.toBe(oldTermId);
  await expect.poll(async () => (await states(win)).find(s => s.id === agentId)?.status, { timeout: 40000 }).toBe('running');
}

// @title 常駐の終了後にブラウザを広く表示したら、復旧しても広い表示のまま
// @check 終了から復旧までの間にブラウザを広く表示すると、復旧しても元の常駐は表示されず、広い表示も解除されない。
test('表示中の常駐が終了し、復旧までにブラウザを広く表示したら、復旧しても広い表示のまま', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await openBrowser(win);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win);
    await wideButton(win).click();
    await expect.poll(() => isWide(win)).toBe(true);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 30000 });
    expect(await isWide(win)).toBe(true);
    expect(await shownResidentCount(win)).toBe(0);
    await expect(win.locator('.pane')).toHaveCount(0);
  } finally { await closeApp(running); }
});

// @title 常駐の終了後に別カードを表示してしまったら、復旧しても元の常駐を出さない
// @check 終了 → 別カードを表示 → しまう → 復旧の順でも、元の常駐は勝手に表示されない。
test('表示中の常駐が終了し、別カードを表示してしまってから復旧しても、元の常駐は表示されない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha'), residentDefinition('b2', 'Beta')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 2);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win);
    await card(win, 'b2').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Beta');
    await win.getByRole('button', { name: 'Betaをしまう' }).click();
    await expect.poll(() => shownResidentCount(win)).toBe(0);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 30000 });
    expect(await shownResidentCount(win)).toBe(0);
  } finally { await closeApp(running); }
});

// @title 常駐の終了後に何も選ばなければ、復旧した新しいペインへ表示を引き継ぐ
// @check 復旧で termId が変わっても、表示は新しいペインへ引き継がれる。
test('表示中の常駐が終了し、何も選ばないまま復旧したら、新しいペインへ表示が引き継がれる', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win);
    await waitRecovered(win, 'a1', old);
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(1);
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const shown = await win.evaluate(() => terminals[paneFocusMode.selectedId].termId);
    expect(String(shown)).not.toBe(String(old));
  } finally { await closeApp(running); }
});

// @title 常駐の終了後に通常ペインを選んだら、復旧しても元の常駐を出さない
// @check 終了から復旧までの間に通常ペインをクリックしたら、復旧しても常駐が表示を奪わない。
test('表示中の常駐が終了し、通常ペインをクリックしてから復旧しても、元の常駐は表示されない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const normalId = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win);
    await expect(win.locator(`.pane[data-id="${normalId}"]`)).toBeVisible();
    await win.locator(`.pane[data-id="${normalId}"] .xterm`).click();
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 30000 });
    expect(await shownResidentCount(win)).toBe(0);
    await expect(win.locator(`.pane[data-id="${normalId}"]`)).toBeVisible();
  } finally { await closeApp(running); }
});

// @title 常駐の終了後に格納中の通常ペインを戻したら、復旧しても元の常駐を出さない
// @check 終了から復旧までの間に格納一覧からペインを戻したら、復旧しても常駐が表示を奪わない。
test('表示中の常駐が終了し、格納中の通常ペインを戻してから復旧しても、元の常駐は表示されない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const stashedId = await win.evaluate(async () => { const p = await addPane(null, { noClaude: true }); stashPane(p.paneId); return p.paneId; });
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win);
    await win.locator(`.stash-item[data-id="${stashedId}"] .btn-stash-restore`).click();
    await expect(win.locator(`.pane[data-id="${stashedId}"]`)).toBeVisible();
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 30000 });
    expect(await shownResidentCount(win)).toBe(0);
    await expect(win.locator(`.pane[data-id="${stashedId}"]`)).toBeVisible();
  } finally { await closeApp(running); }
});

// @title 古い termId の通知で復旧待ちを消費しない
// @check 古い termId の通知のあと、新しいペインができて新しい termId の通知が来たら、最後に表示される。
test('復旧待ちは、古い termId の通知では消費されず、新しいペインの通知で表示される', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    // 終了を再現する: 表示中のペインを片付けずにしまい、復旧待ちだけを記録する。ペインは実在のまま「新しいペイン」とみなす。
    const result = await win.evaluate(() => {
      const paneId = paneFocusMode.selectedId;
      const real = terminals[paneId].termId;
      hideResidentPane({ focus: 'none' });
      residentHandoff.arm('a1', Date.now());
      handleResidentAgentState({ id: 'a1', previous: { termId: 'gone' }, next: { status: 'starting', termId: 'stale-term' } });
      const afterStale = paneFocusMode?.resident ? 1 : 0;
      handleResidentAgentState({ id: 'a1', previous: { termId: 'stale-term' }, next: { status: 'running', termId: real } });
      return { afterStale, afterNew: paneFocusMode?.resident ? 1 : 0 };
    });
    expect(result).toEqual({ afterStale: 0, afterNew: 1 });
  } finally { await closeApp(running); }
});
