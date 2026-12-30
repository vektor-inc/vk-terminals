const fs = require('fs');
const path = require('path');
const { test: playwright, expect } = require('@playwright/test');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { seedResidents, residentDefinition, readLaunches } = require('./helpers/resident-fake-cli');

const ipc = (win, action, value) => win.evaluate(([action, value]) => window.VKIpc.invoke(`resident-agents:${action}`, value), [action, value]);
const states = win => ipc(win, 'states');
const card = (win, id) => win.locator(`.resident-card[data-id="${id}"]`);

async function launch(definitions, options = {}) {
  const port = await getFreePort();
  const running = await launchAppAndWait({
    port, prefix: 'resident-sidebar-', launchAi: true, isolatedProfile: options.isolatedProfile === true, env: { SHELL: '/bin/zsh' },
    config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome, confirmClose: 'never', ...(options.config || {}) }),
    seedHome: home => seedResidents(home, definitions),
  });
  running.port = port;
  return running;
}

// 専用プロファイルで起動していること（userData が、このテストの一時フォルダの中）を確かめる。
async function expectIsolatedProfile(running) {
  const userData = await running.app.evaluate(({ app }) => app.getPath('userData'));
  // macOS の一時フォルダは /var が /private/var への別名のため、実体のパスで比べる。
  expect(fs.realpathSync(userData).startsWith(fs.realpathSync(running.tmpRoot) + path.sep)).toBe(true);
}

async function waitResidentsRunning(running, count) {
  await expect.poll(async () => (await states(running.win)).filter(state => state.status === 'running' && state.termId).length, { timeout: 40000 }).toBe(count);
}

// カードの「停止」を押し、確認ダイアログ（いつも出る）で「停止する」を選ぶ。
async function confirmStopOnCard(win, cardLocator, expectedText = null) {
  await cardLocator.locator('.resident-card-toggle').click();
  const dialog = win.getByRole('alertdialog');
  if (expectedText) await expect(dialog).toContainText(expectedText);
  await dialog.getByRole('button', { name: '停止する' }).click();
}

// 表示の反映、開閉の遷移、遷移後のフォーカス移動の順に待つ。
async function afterLayout(win) {
  await win.waitForFunction(() => !sidebarTransitionCleanup && !layoutTransition);
  await win.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame();
    await frame();
  });
}

const post = (running, endpoint, body) => fetch(`http://127.0.0.1:${running.port}/api/${endpoint}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

// 対応表（docs/resident-sidebar-tests.md）の E 番号ごとに手順を登録する。
// ファイルの読み込み中に登録先を切り替え、末尾で各グループを登録順に実行する。
const groups = new Map();

function register(id, run) {
  if (!groups.has(id)) groups.set(id, []);
  groups.get(id).push(run);
}

function stepsFor(id) {
  return (title, run) => register(id, () => playwright.step(title, run));
}

function withApp(id, start, run) {
  register(id, async () => {
    const running = await start();
    try {
      await run(running);
    } finally { await closeApp(running); }
  });
}

let test = stepsFor('E01');

// @title 常駐エージェントのグループと0件の追加入口
// @check 0件で説明と追加ボタンを出し、追加した定義が再起動なしでカードになる。
test('0件のときは説明と追加の入口を出し、追加するとカードが現れる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const group = win.locator('#resident-agents');
    await expect(group).toBeVisible();
    await expect(group.locator('.sidebar-section-label')).toHaveText('常駐エージェント（β）');
    await expect(group.locator('.resident-agents-empty')).toHaveText('常駐エージェントはまだありません。名前・役割・ペルソナを決めると、相談ルームで話しかけられます。');
    // 「使い方・ヘルプ」とタスク一覧の間に置く（ヘルプがあるときはその直後、タスク一覧の直前）。
    const order = await win.evaluate(() => Array.from(document.querySelectorAll('#sidebar-menu > *')).map(el => el.id));
    expect(order.indexOf('resident-agents')).toBeGreaterThan(order.indexOf('sidebar-settings'));
    expect(order.indexOf('resident-agents')).toBe(order.indexOf('task-list') - 1);

    await group.getByRole('button', { name: '常駐エージェントを追加' }).click();
    await win.getByRole('button', { name: 'ゼロから作る', exact: true }).click();
    const name = win.locator('#resident-name');
    await expect(name).toBeFocused();
    await name.fill('Alpha');
    await win.locator('#resident-role').fill('一行目の役割\n二行目');
    await win.locator('.resident-modal .settings-save').click();
    await win.locator('.resident-close').click();

    await expect(card(win, await win.evaluate(() => document.querySelector('.resident-card').dataset.id))).toBeVisible();
    await expect(win.locator('.resident-card-name')).toHaveText('Alpha');
    await expect(win.locator('.resident-card-sub')).toBeHidden();
    await expect(group.locator('.resident-agents-empty')).toHaveCount(0);
    // 編集を閉じたら、押した入口があった場所の先頭のボタンへ戻る。
    await expect(win.locator('.resident-card-main')).toBeFocused();
    await waitResidentsRunning(running, 1);
    await expect(win.locator('.resident-card-status')).toHaveText('- 待機中 -');
  } finally { await closeApp(running); }
});

test = stepsFor('E02');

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
    await alpha.locator('.resident-card-pane').click();
    await expect(win.locator('.pane')).toHaveCount(1);
    const shownPane = win.locator('.pane');
    await expect(shownPane.locator('.resident-pane-name')).toHaveText('Alpha');
    await expect(shownPane.getByRole('button', { name: 'Alphaをしまう' })).toBeVisible();
    for (const hidden of ['.btn-focus-mode', '.btn-stash', '.btn-move', '.btn-split', '.btn-close']) await expect(shownPane.locator(hidden)).toHaveCount(0);
    await expect(alpha.locator('.resident-card-pane')).toHaveAttribute('aria-current', 'true');
    await expect(alpha.locator('.resident-card-pane')).toHaveAttribute('aria-current', 'true');
    await expect(win.locator('.stash-item')).toHaveCount(3);
    await expect(shownPane.locator('.xterm')).toContainText('FAKE-RESIDENT');
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.pane')?.dataset.id || '')).not.toBe('');

    // もう一度押しても、ペインへフォーカスするだけで並びは変わらない。
    await alpha.locator('.resident-card-pane').click();
    await expect(win.locator('.pane')).toHaveCount(1);

    // 別の常駐へ切り替える。Alpha は表示中ではなくなる。
    await card(win, 'b2').locator('.resident-card-pane').click();
    await expect(shownPane.locator('.resident-pane-name')).toHaveText('Beta');
    await expect(alpha.locator('.resident-card-pane')).not.toHaveAttribute('aria-current', 'true');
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
    await alpha.locator('.resident-card-pane').click();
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
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 処理中 -');
    // しまったまま出力が続き、見えていない間に PTY を小さくしない。
    const size = await win.evaluate(() => { const t = Object.values(terminals).find(x => x.resident); return { cols: t.term.cols, rows: t.term.rows }; });
    await expect.poll(() => win.evaluate(() => Object.values(terminals).find(x => x.resident).term.buffer.active.length)).toBeGreaterThan(5);
    expect(await win.evaluate(() => { const t = Object.values(terminals).find(x => x.resident); return { cols: t.term.cols, rows: t.term.rows }; })).toEqual(size);
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect.poll(() => win.evaluate(() => { const t = Object.values(terminals).find(x => x.resident); return t.term.cols; })).toBeGreaterThan(size.cols);
  } finally { await closeApp(running); }
});

// issue #741: 起動の途中に定義を戻すと、本体は引き継ぐのに画面は通常ペインのままになる。その画面の状態を作って確かめる。
// @title 本体が引き継いだペインは、画面でも常駐に戻る
// @check 通常の並びに出ている常駐のペインは、定期報告のあと並びから外れ、ロックは閉じられないと返り、カードから開ける。
test('本体が引き継いだのに通常の並びに出ているペインは、常駐に戻ってカードから開ける', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const paneId = await win.evaluate(() => {
      const [id, t] = Object.entries(terminals).find(([, pane]) => pane.resident);
      t.resident = false;
      placeNewPane(id);
      render();
      return id;
    });
    await expect(win.locator(`.pane[data-id="${paneId}"]`)).toBeVisible();
    await expect.poll(() => win.evaluate(id => terminals[id].resident, paneId), { timeout: 15000 }).toBe(true);
    await expect(win.locator(`.pane[data-id="${paneId}"]`)).toHaveCount(0);
    await expect(win.locator(`.stash-item[data-id="${paneId}"]`)).toHaveCount(0);
    const termId = await win.evaluate(id => terminals[id].termId, paneId);
    await expect.poll(async () => {
      const body = await (await fetch(`http://127.0.0.1:${running.port}/api/states`)).json();
      return Object.values(body.terminals).find(state => state.termId === termId)?.lock;
    }).toEqual({ close: false });
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator(`.pane[data-id="${paneId}"]`)).toBeVisible();
    await expect(win.locator(`.pane[data-id="${paneId}"] .btn-resident-hide`)).toBeVisible();

    // 反映の前に閉じた場合。同じ実行の中で閉じるので、定期報告による引き継ぎは先に走らない。
    await win.locator(`.pane[data-id="${paneId}"] .btn-resident-hide`).click();
    await win.evaluate(id => {
      terminals[id].resident = false;
      placeNewPane(id);
      render();
      closePane(id);
    }, paneId);
    const restoredPane = () => win.evaluate(id => Object.entries(terminals).find(([, t]) => t.termId === id)?.[0] || null, termId);
    await expect.poll(restoredPane, { timeout: 15000 }).not.toBeNull();
    const restoredId = await restoredPane();
    expect(await win.evaluate(id => terminals[id].resident, restoredId)).toBe(true);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator(`.pane[data-id="${restoredId}"] .btn-resident-hide`)).toBeVisible();
  } finally { await closeApp(running); }
});

test = stepsFor('E03');

// @title 状態表示・停止・再開
// @check 待機中・処理中・入力待ち・停止中・異常を文字で示し、停止の確認と再開が動く。
test('状態の変化・停止の確認・再開・異常の表示', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')], { isolatedProfile: true }); // 折りたたみを操作するため専用プロファイル
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    const badge = alpha.locator('.resident-card-status');
    const toggle = alpha.locator('.resident-card-toggle');
    await expect(badge).toHaveText('- 待機中 -');
    await expect(toggle).toHaveText('停止');
    const termId = (await states(win))[0].termId;

    // 入力待ち。琥珀の枠・文字・件数（折りたたみ中の見出し）で示す。
    await post(running, 'set-status', { termId, waiting: true });
    await expect(badge).toHaveText('- 入力待ち -');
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
    await expect(badge).toHaveText('- 処理中 -');
    await toggle.click();
    await expect(win.getByRole('alertdialog')).toContainText('「Alpha」は処理中です。停止すると、実行中の応答が中断されます。');
    await win.getByRole('button', { name: '停止する' }).click();
    await expect(badge).toHaveText('- 停止中 -');
    await expect(alpha.locator('.resident-card-sub')).not.toContainText('「再開」');
    await expect(toggle).toHaveText('再開');
    await expect(toggle).toBeFocused();
    await expect(alpha.locator('.resident-card-pane')).toHaveAttribute('aria-disabled', 'true');
    expect(readLaunches(running.tmpHome)).toHaveLength(1);

    // 再開。同じ会話の続きから始まる。
    await toggle.click();
    await expect(badge).toHaveText('- 待機中 -', { timeout: 30000 });
    expect(readLaunches(running.tmpHome)).toHaveLength(2);
    expect(readLaunches(running.tmpHome)[1].id).toBe(readLaunches(running.tmpHome)[0].id);

    // 異常。CLI を3回終えると止まり、理由を省略せずに赤で出す。再開で回復を試せる。
    for (let index = 1; index <= 3; index++) {
      process.kill(readLaunches(running.tmpHome)[index].pid, 'SIGTERM');
      if (index < 3) await expect.poll(() => readLaunches(running.tmpHome).length, { timeout: 25000 }).toBe(index + 2);
    }
    await expect(badge).toHaveText('- 異常 -', { timeout: 30000 });
    await expect(alpha).toHaveClass(/\bis-error\b/);
    const error = (await states(win))[0].error;
    await expect(alpha.locator('.resident-card-sub')).toHaveText(error);
    expect(error).toContain('再開');
    await expect(toggle).toHaveText('再開');
    await toggle.click();
    await expect(badge).toHaveText('- 待機中 -', { timeout: 30000 });
  } finally { await closeApp(running); }
});

// @title 表示中の常駐エージェントを停止
// @check しまう流れで元の並びへ戻り、フォーカスはカードの「再開」に残る。編集は編集画面を閉じたあと歯車ボタンへ戻る。
test('表示中のペインを停止すると元の並びへ戻り、編集後は歯車ボタンへ戻る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const before = await win.evaluate(() => tree.order.slice());
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    await expect(win.locator('.pane')).toHaveCount(1);
    // 表示した直後は画面の描き直しで一瞬「処理中」になるため、待機中になってから停止する（待機中でも確認が出る）。
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await confirmStopOnCard(win, alpha, '「Alpha」を停止しますか？会話は残り、「再開」で続きから始められます。');
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 停止中 -');
    await expect(win.locator('.pane')).toHaveCount(before.length);
    expect(await win.evaluate(() => tree.order.slice())).toEqual(before);
    await expect(alpha.locator('.resident-card-toggle')).toBeFocused();
    await expect(win.locator('.resident-agents-live')).toHaveText('Alphaを停止しました');

    await win.locator('.resident-agents-settings').click();
    await expect(win.locator('#resident-name')).toHaveValue('Alpha');
    await win.locator('#resident-name').fill('Alpha2');
    await win.locator('.resident-modal .settings-save').click();
    await win.locator('.resident-close').click();
    await expect(alpha.locator('.resident-card-name')).toHaveText('Alpha2');
    await expect(win.locator('.resident-agents-settings')).toBeFocused();
    // 停止状態は保存しても保たれる（定義の保存で勝手に再開しない）。
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 停止中 -');
  } finally { await closeApp(running); }
});

test = stepsFor('E02');

// @title 表示中に改名したら、ペインの見出しと「しまう」も新しい名前になる
// @check 編集画面を閉じたあと、見出し・「しまう」のラベル・読み上げの名前が新しい名前に変わり、名前は HTML として解釈されない。
test('表示中の常駐エージェントを改名すると、ペインの見出しと「しまう」も新しい名前になる', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    const pane = win.locator('.pane');
    await expect(pane.locator('.resident-pane-name')).toHaveText('Alpha');
    await win.locator('.resident-agents-settings').click();
    await win.locator('#resident-name').fill('Beta <i>x</i>');
    await win.locator('.resident-modal .settings-save').click();
    await win.locator('.resident-close').click();
    await expect(alpha.locator('.resident-card-name')).toHaveText('Beta <i>x</i>');
    await expect(pane.locator('.resident-pane-name')).toHaveText('Beta <i>x</i>');
    await expect(pane.locator('.resident-pane-name')).toHaveAttribute('title', 'Beta <i>x</i>');
    await expect(pane.locator('.resident-pane-name i')).toHaveCount(0);
    const hide = pane.locator('.btn-resident-hide');
    await expect(hide).toHaveAttribute('title', 'Beta <i>x</i>をしまう');
    await expect(hide).toHaveAttribute('aria-label', 'Beta <i>x</i>をしまう');
  } finally { await closeApp(running); }
});

// 同じ空のアプリで次の測定をする前に、テスト用カードと幅指定を外す。
async function resetSidebarFixture(win) {
  await win.evaluate(() => {
    document.getElementById('fake-sidebar-root')?.remove();
    document.getElementById('fake-outside')?.remove();
    delete window.__fake;
    const header = document.querySelector('.pane-header');
    header?.style.removeProperty('width');
    header?.style.removeProperty('box-sizing');
  });
}

async function mountFakeSidebar(win, { state, pane, backgroundReason = '', agents = [{ id: 'f1', name: 'Fake', role: '' }] }) {
  await win.evaluate(({ state, pane, agents, backgroundReason }) => {
    const calls = { invoked: [], confirmations: [], resolve: {} };
    const root = document.createElement('div');
    root.id = 'fake-sidebar-root';
    const outside = document.createElement('input');
    outside.id = 'fake-outside';
    root.style.cssText = 'position:fixed;top:0;left:0;width:300px;z-index:99999;background:#fff';
    outside.style.cssText = 'position:fixed;bottom:0;left:0;z-index:99999';
    document.body.append(root, outside);
    const mount = window.VKResidentSidebar.createResidentSidebar({
      document,
      ipc: {
        invoke: channel => {
          if (channel === 'resident-agents:read') return Promise.resolve({ agents });
          if (channel === 'resident-agents:availability') return Promise.resolve({ supported: true, reason: null });
          if (channel === 'resident-agents:states') return Promise.resolve([state]);
          calls.invoked.push(channel);
          return new Promise(resolve => { calls.resolve[channel] = resolve; });
        },
      },
      getPane: termId => (calls.paneReady && (termId === 't9' || termId === 't8') ? pane : null),
      getShownPaneId: () => null, showPane: () => { calls.shown = (calls.shown || 0) + 1; }, focusPane: () => {}, hideShownPane: () => {},
      confirmStop: message => {
        calls.confirmations.push(message);
        return Promise.resolve(calls.confirmResult !== false);
      },
      openEditor: () => {},
      createHeader: (section, { controls = [] }) => { const header = document.createElement('div'); header.append(...controls); return { header }; },
      backgroundReason,
      openRoom: () => { calls.room = (calls.room || 0) + 1; },
    });
    root.append(mount.section);
    window.__fake = { mount, calls, pane };
  }, { state, pane, agents, backgroundReason });
  await win.evaluate(() => window.__fake.mount.load());
}

test = stepsFor('E04');

// @title 実行記録が壊れた常駐のカードは、再開を押せず、見出しの歯車は押せる
// @check 理由が record-corrupt のカードは、異常と理由を出したまま「再開」が aria-disabled で、押しても再開の要求も確認も出ない。見出しの歯車は押せる。
test('実行記録が壊れた常駐のカードは、異常と理由を出したまま再開を押せず、要求も出ない。見出しの歯車は押せる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const error = '常駐エージェントの実行記録が壊れています。この定義を削除して、作り直してください。';
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'error', reason: 'record-corrupt', error, termId: null, restoring: false, ownershipPending: false, liveConfirmed: false, failures: 3 }, pane: null });
    const toggle = fakeToggle(win);
    await expect(win.locator('#fake-sidebar-root .resident-card-status')).toHaveText('- 異常 -');
    await expect(win.locator('#fake-sidebar-root .resident-card-sub')).toHaveText(error);
    await expect(toggle).toHaveText('再開');
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await toggle.click({ force: true });
    await settleTurn(win);
    expect(await win.evaluate(() => ({ resume: 'resident-agents:resume' in window.__fake.calls.resolve, confirmations: window.__fake.calls.confirmations.length }))).toEqual({ resume: false, confirmations: 0 });
    await expect(win.locator('.resident-agents-settings').first()).not.toHaveAttribute('aria-disabled', 'true');
  } finally { await closeApp(running); }
});

test = stepsFor('E24');

// @title 表示中の停止の応答待ちに別の場所へ移っても、フォーカスを奪われない
// @check 別のサイドバーボタンへ移る・空白をクリックして選択を外すと、停止の再描画のあとも移った先のまま。待たずにいれば「再開」に残る。
test('表示中の常駐の停止を待つ間に別のサイドバーボタンへ移っても、停止の再描画でフォーカスを失わない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    // 停止の応答を、こちらが許すまで止める。
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.__gate = new Promise(resolve => { window.__openGate = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => { if (channel === 'resident-agents:stop') await window.__gate; return original(channel, ...args); };
    });
    await confirmStopOnCard(win, alpha);
    await win.locator('#sidebar-settings > .sidebar-section-header').first().focus();
    await win.evaluate(() => window.__openGate());
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 停止中 -');
    await expect(win.locator('.pane')).toHaveCount(1);
    await expect(win.locator('#sidebar-settings > .sidebar-section-header').first()).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 表示中の停止の応答待ちに空白をクリックしても、フォーカスを奪われない
// @check 待機中に空白をクリックして選択を外した場合も、停止後に「再開」へ戻されない。
test('表示中の常駐の停止を待つ間に空白をクリックしたら、停止後も「再開」へフォーカスを戻さない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.__gate = new Promise(resolve => { window.__openGate = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => { if (channel === 'resident-agents:stop') await window.__gate; return original(channel, ...args); };
    });
    await confirmStopOnCard(win, alpha);
    // フォーカスできない余白をクリックして、フォーカスを外す。
    const box = await win.locator('#resident-agents-body').boundingBox();
    await win.mouse.click(box.x + box.width - 1, box.y + box.height - 1);
    expect(await win.evaluate(() => document.activeElement === document.body)).toBe(true);
    await win.evaluate(() => window.__openGate());
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 停止中 -');
    await expect(win.locator('.pane')).toHaveCount(1);
    expect(await win.evaluate(() => document.activeElement === document.body)).toBe(true);
  } finally { await closeApp(running); }
});

test = stepsFor('E05');

// @title サイドバー最小幅での崩れ
// @check 長い名前・理由・英数字でも横にはみ出さず、操作が24px以上で並ぶ。
test('最小幅 280px でカードが横にはみ出さない', async () => {
  const longName = '非常に長い名前の常駐エージェントです' + 'abcdefghijklmnopqrstuvwxyz0123456789';
  const running = await launch([residentDefinition('a1', longName, 'RoleWithoutSpaces' + 'x'.repeat(80)), residentDefinition('b2', '和田')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 2);
    await win.evaluate(() => { setSidebarWidth(280); });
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
    // API の稼働状態だけでは起動案内が残るため、補足のない表示を待って測る。
    await expect(card(win, 'a1').locator('.resident-card-sub')).toBeHidden();
    for (const selector of ['.resident-card-toggle']) {
      const sizes = await win.locator(selector).first().evaluate(el => {
        const r = el.getBoundingClientRect();
        const hit = getComputedStyle(el, '::after');
        return { height: r.height, hit: parseFloat(hit.height), card: el.closest('.resident-card').getBoundingClientRect().height, icon: el.querySelector('svg').getBoundingClientRect().width };
      });
      expect(sizes).toEqual({ height: 20, hit: 24, card: 38, icon: 8 });
      // 拡張した上下の領域が本体に奪われず、自分のカード内に収まる。
      const hit = await win.locator(selector).first().evaluate(el => {
        const r = el.getBoundingClientRect(), card = el.closest('.resident-card').getBoundingClientRect();
        return { top: document.elementFromPoint(r.x + r.width / 2, r.top - 1) === el, bottom: document.elementFromPoint(r.x + r.width / 2, r.bottom + 1) === el, inside: r.top - 2 > card.top && r.bottom + 2 < card.bottom };
      });
      expect(hit).toEqual({ top: true, bottom: true, inside: true });
      await expect(win.locator(selector).first().locator('use')).toHaveAttribute('href', 'icons/ui.svg#resident-pause');
    }
    await expect(win.locator('.resident-card-name').first()).toHaveAttribute('title', longName);
  } finally { await closeApp(running); }
});

test = stepsFor('E06');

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
    await card(running.win, 'a1').locator('.resident-card-pane').click();
    await expect(running.win.locator('.pane')).toHaveCount(1);
    await running.win.waitForFunction(() => paneLayoutSaveTimer === null);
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
// 常駐ペインの表示（showResidentPane）は、最後の requestAnimationFrame でフォーカスをペインのターミナルへ移す。
// 表示のすぐあとに別の場所へフォーカスを動かすテストは、これが済んでから動かす（負荷で遅れると、あとから奪い返されて競合する）。
// ペインを足したあとの描画（requestAnimationFrame）で、新しいペインの入力欄へフォーカスが移る。その移動が終わってから、別の場所へフォーカスを置く（負荷が高いと、あとから入力欄へ移ってフォーカスを奪う）。
const waitAddedPaneFocused = (win, paneId) => expect.poll(() => win.evaluate(id => document.activeElement?.closest('.pane')?.dataset.id === id, paneId)).toBe(true);
const waitShownPaneFocused = win => expect.poll(() => win.evaluate(() => !!paneFocusMode?.selectedId && document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId)).toBe(true);
const shownResidentCount = win => win.evaluate(() => (paneFocusMode?.resident ? 1 : 0));
const isWide = win => win.locator('#root').evaluate(root => root.classList.contains('internal-browser-wide'));

async function openBrowser(win) {
  await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
  await win.locator('#internal-browser-toggle').click();
  await expect(win.locator('#root')).toHaveClass(/\binternal-browser-open\b/);
}

test = stepsFor('E07');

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
    await card(win, 'a1').locator('.resident-card-pane').click();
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
// 終了から復旧で新しいペインが表示されるまでは最短で数十ミリ秒のため、「表示の枚数が0になる」瞬間は待てない。元の termId が renderer の terminals から消えたことを待つ。
// hold: true なら、終了を起こす前に復旧した新しいペインの表示を保留する（終了と復旧の間に操作をするテスト用。操作のあとで releaseRecoveredPaneNotice で流す）。
const waitPaneGone = (win, termId) => expect.poll(() => win.evaluate(id => !Object.values(terminals).some(t => String(t.termId) === String(id)), termId), { timeout: 20000 }).toBe(true);
async function killShownResident(win, { hold = false } = {}) {
  const termId = await win.evaluate(() => terminals[paneFocusMode.selectedId].termId);
  if (hold) {
    const agentId = (await states(win)).find(state => String(state.termId) === String(termId))?.id;
    expect(agentId).toBeTruthy();
    await holdRecoveredPaneNotice(win, termId, agentId);
  }
  await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'kill-shell'), termId);
  await waitPaneGone(win, termId);
  return termId;
}
async function waitRecovered(win, agentId, oldTermId) {
  await expect.poll(async () => (await states(win)).find(s => s.id === agentId)?.termId, { timeout: 40000 }).not.toBe(oldTermId);
  await expect.poll(async () => (await states(win)).find(s => s.id === agentId)?.status, { timeout: 40000 }).toBe('running');
}

test = stepsFor('E08');

// @title 常駐の終了後にブラウザを広く表示したら、復旧しても広い表示のまま
// @check 終了から復旧までの間にブラウザを広く表示すると、復旧しても元の常駐は表示されず、広い表示も解除されない。
test('表示中の常駐が終了し、復旧までにブラウザを広く表示したら、復旧しても広い表示のまま', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await openBrowser(win);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win, { hold: true });
    await wideButton(win).click();
    await expect.poll(() => isWide(win)).toBe(true);
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 30000 });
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
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win, { hold: true });
    await card(win, 'b2').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Beta');
    await win.getByRole('button', { name: 'Betaをしまう' }).click();
    await expect.poll(() => shownResidentCount(win)).toBe(0);
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 30000 });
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
    await card(win, 'a1').locator('.resident-card-pane').click();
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
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win, { hold: true });
    await expect(win.locator(`.pane[data-id="${normalId}"]`)).toBeVisible();
    await win.locator(`.pane[data-id="${normalId}"] .xterm`).click();
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 30000 });
    expect(await shownResidentCount(win)).toBe(0);
    await expect(win.locator(`.pane[data-id="${normalId}"]`)).toBeVisible();
  } finally { await closeApp(running); }
});

// @title 常駐の終了後に通常ペインへファイルをドロップしたら、復旧しても元の常駐を出さない
// @check 終了から復旧までの間に通常ペインへファイルをドロップして選んだら、復旧しても常駐が表示を奪わない。
test('表示中の常駐が終了し、通常ペインへファイルをドロップしてから復旧しても、元の常駐は表示されない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win, app } = running;
  try {
    await waitResidentsRunning(running, 1);
    const normalId = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win, { hold: true });
    const pane = win.locator(`.pane[data-id="${normalId}"]`);
    await expect(pane).toBeVisible();
    // 実際の利用者のドロップ（isTrusted）を、開発者ツールの入力経路で作る。pointerdown / keydown は通らない。
    const box = await pane.locator('.xterm').boundingBox();
    await app.evaluate(async ({ BrowserWindow }, { x, y, file }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      contents.debugger.attach('1.3');
      try {
        const data = { items: [], files: [file], dragOperationsMask: 1 };
        for (const type of ['dragEnter', 'dragOver', 'drop']) await contents.debugger.sendCommand('Input.dispatchDragEvent', { type, x, y, data });
      } finally { contents.debugger.detach(); }
    }, { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), file: __filename });
    await expect(pane).toHaveClass(/\bfocused\b/);
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 30000 });
    expect(await shownResidentCount(win)).toBe(0);
    await expect(pane).toBeVisible();
  } finally { await closeApp(running); }
});

test = stepsFor('E07');

// @title 常駐の終了後にアプリ内ブラウザのページを操作したら、復旧しても元の常駐を出さない
// @check ページ本体で受けた入力は main から知らされ、終了から復旧までの間にあれば常駐が表示を奪わない。
test('表示中の常駐が終了し、アプリ内ブラウザのページを操作してから復旧しても、元の常駐は表示されない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win, app } = running;
  try {
    await waitResidentsRunning(running, 1);
    const normalId = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win, { hold: true });
    await expect(win.locator(`.pane[data-id="${normalId}"]`)).toBeVisible();
    // ページ本体（別の WebContents）の入力は、main が画面へ知らせる。
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('internal-browser:user-input'));
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 30000 });
    expect(await shownResidentCount(win)).toBe(0);
  } finally { await closeApp(running); }
});

test = stepsFor('E09');

// @title 格納済みのペインへ移った停止の応答待ち
// @check 常駐の表示中に、あらかじめ格納してあったペインの「ターミナルを表示」へ移っても、停止後に同じボタンのフォーカスが残る。
test('表示中の常駐の停止を待つ間に格納済みペインのボタンへ移っても、停止後に同じボタンへフォーカスが残る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    // 常駐を表示する前に、通常ペインを1枚格納しておく（表示で格納されるものとは別）。
    const stashed = await win.evaluate(async () => { const id = (await addPane(null, { noClaude: true })).paneId; stashPane(id); return id; });
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.__gate = new Promise(resolve => { window.__openGate = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => { if (channel === 'resident-agents:stop') await window.__gate; return original(channel, ...args); };
    });
    await confirmStopOnCard(win, alpha);
    const button = win.locator(`.stash-item[data-id="${stashed}"] .btn-stash-toggle`);
    await button.focus();
    await win.evaluate(() => window.__openGate());
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 停止中 -');
    await expect(button).toBeVisible();
    await expect(button).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 再描画での格納一覧のフォーカスの戻り先（全要素）
// @check 格納項目のフォーカスできる要素すべてについて、同じ要素・代わりの要素（同じ項目の「ターミナルを表示」）・戻さない、のとおりになる。格納一覧以外は残る。
test('再描画で、格納項目のフォーカスできる要素は同じ要素か同じ項目の「ターミナルを表示」へ戻り、項目が消えたら戻さず、格納一覧以外の要素は残る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const ids = await win.evaluate(async () => {
      const made = [];
      for (let i = 0; i < 3; i++) made.push((await addPane(null, { noClaude: true })).paneId);
      for (const id of made) stashPane(id);
      Object.assign(terminals[made[0]], { apiTitle: 'タイトル', apiUrl: 'https://example.com/t', apiPrUrl: 'https://github.com/o/r/pull/1' });
      terminals[made[1]].stashXtermOpen = true;
      terminals[made[2]].lock = { close: false };
      render();
      return made;
    });
    const [first, second, third] = ids;
    // 要素を取って（focus）、控え → 再描画 → 戻す。戻った先を（項目 ID・クラス）で返す。
    const probe = ({ item, selector, mutate }) => win.evaluate(({ item, selector, mutate, ids }) => {
      const el = document.querySelector(`.stash-item[data-id="${item}"] ${selector}`);
      if (!el) return { missing: selector };
      el.focus();
      if (document.activeElement !== el) return { notFocused: selector };
      const saved = captureRenderFocus();
      if (mutate) new Function('ids', 'terminals', 'tree', mutate)(ids, terminals, tree);
      render();
      restoreRenderFocus(saved);
      const active = document.activeElement;
      return { item: active.closest?.('.stash-item')?.dataset.id || null, className: active.className, isBody: active === document.body };
    }, { item, selector, mutate, ids: { first, second, third } });
    const THIS = 'same';
    const cases = [
      // 同じ要素へ戻る（全件）
      { name: '1枚目: タイトルのリンク', item: first, selector: 'a.pane-task-title-link', expect: THIS },
      { name: '1枚目: PR のリンク', item: first, selector: '.pane-task-title a:not(.pane-task-title-link)', expect: THIS },
      { name: '1枚目: 下へ移動', item: first, selector: '.btn-stash-down', expect: THIS },
      { name: '1枚目: ターミナルを表示', item: first, selector: '.btn-stash-toggle', expect: THIS },
      { name: '1枚目: グリッドへ戻す', item: first, selector: '.btn-stash-restore', expect: THIS },
      { name: '1枚目: 閉じる', item: first, selector: '.btn-close', expect: THIS },
      { name: '2枚目: 上へ移動', item: second, selector: '.btn-stash-up', expect: THIS },
      { name: '2枚目: 下へ移動', item: second, selector: '.btn-stash-down', expect: THIS },
      { name: '2枚目: ターミナルを表示', item: second, selector: '.btn-stash-toggle', expect: THIS },
      { name: '2枚目: グリッドへ戻す', item: second, selector: '.btn-stash-restore', expect: THIS },
      { name: '2枚目: 閉じる', item: second, selector: '.btn-close', expect: THIS },
      { name: '2枚目: ターミナルの入力欄（xterm）', item: second, selector: '.term-container textarea', expect: THIS },
      { name: '3枚目: 上へ移動', item: third, selector: '.btn-stash-up', expect: THIS },
      { name: '3枚目: 閉じる（保護中）', item: third, selector: '.btn-close', expect: THIS },
      // 代わりの要素（同じ項目の「ターミナルを表示」）へ戻る
      { name: '代替: リンクが無くなる', item: first, selector: 'a.pane-task-title-link', mutate: "terminals[ids.first].apiUrl = '';", expect: 'btn-stash-toggle' },
      { name: '代替: PR のリンクの種類が変わる', item: first, selector: '.pane-task-title a:not(.pane-task-title-link)', mutate: 'terminals[ids.first].apiPrMerged = true;', expect: 'btn-stash-toggle' },
      { name: '代替: 先頭になり「上へ移動」が無効', item: second, selector: '.btn-stash-up', mutate: 'tree.stashOrder = [ids.second, ids.first, ids.third];', expect: 'btn-stash-toggle' },
      { name: '代替: 末尾になり「下へ移動」が無効', item: second, selector: '.btn-stash-down', mutate: 'tree.stashOrder = [ids.first, ids.third, ids.second];', expect: 'btn-stash-toggle' },
      { name: '代替: ターミナルを隠して入力欄が見えない', item: second, selector: '.term-container textarea', mutate: 'terminals[ids.second].stashXtermOpen = false;', expect: 'btn-stash-toggle' },
      // 戻さない（項目が一覧から消える）
      { name: '戻さない: グリッドへ戻って項目が消える', item: third, selector: '.btn-stash-restore', mutate: 'unstashPane(ids.third, { renderNow: false });', expect: 'body' },
    ];
    // ケースごとに状態を作り直す（前のケースの変更を持ち越さない）。
    const reset = () => win.evaluate(ids => {
      for (const id of ids.all) if (tree.order.includes(id)) stashPane(id, { renderNow: false });
      tree.stashOrder = ids.all.slice();
      terminals[ids.first].apiUrl = 'https://example.com/t'; terminals[ids.first].apiPrMerged = false;
      terminals[ids.second].stashXtermOpen = true;
      render();
    }, { first, second, third, all: ids });
    const results = [];
    for (const item of cases) {
      await reset();
      const result = await probe(item);
      const fine = item.expect === THIS ? result.item === item.item && !result.isBody && result.className === await win.evaluate(({ item, selector }) => document.querySelector(`.stash-item[data-id="${item}"] ${selector}`)?.className, item)
        : item.expect === 'body' ? result.isBody === true
          : result.item === item.item && String(result.className).includes(item.expect);
      results.push({ name: item.name, fine, result });
    }
    expect(results.filter(entry => !entry.fine), JSON.stringify(results.filter(entry => !entry.fine))).toEqual([]);
    expect(results).toHaveLength(cases.length);

    // 格納一覧以外（他のサイドバーのグループ・常駐のカード・アドオンのウィジェット・アプリ内ブラウザの欄）は、同じ要素のまま残る。
    await win.evaluate(() => {
      const holder = document.getElementById('addon-widget-lists');
      const button = document.createElement('button'); button.id = 'probe-addon'; button.textContent = 'probe'; holder.append(button);
      setInternalBrowserOpen(true, { focus: 'preserve' });
    });
    const others = ['#sidebar-settings > .sidebar-section-header', '.resident-card-pane', '#probe-addon', '.internal-browser-url'];
    for (const selector of others) {
      const outcome = await win.evaluate(selector => {
        const el = document.querySelector(selector);
        if (!el) return 'missing';
        el.focus();
        if (document.activeElement !== el) return 'notFocused';
        const saved = captureRenderFocus();
        render();
        restoreRenderFocus(saved);
        return document.activeElement === el ? 'kept' : 'lost';
      }, selector);
      expect(outcome, selector).toBe('kept');
    }
  } finally { await closeApp(running); }
});

// @title 停止の応答待ちに、操作前から格納されていたペインのリンクへ移っても戻る
// @check 常駐の表示中に Tab で格納済みペインのタスク名リンクへ移っても、停止後に同じリンクへフォーカスが残る。
test('表示中の常駐の停止を待つ間に格納済みペインのタスク名リンクへ移っても、停止後に同じリンクへフォーカスが残る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const stashed = await win.evaluate(async () => {
      const id = (await addPane(null, { noClaude: true })).paneId;
      Object.assign(terminals[id], { apiTitle: 'タイトル', apiUrl: 'https://example.com/t', apiPrUrl: 'https://github.com/o/r/pull/1' });
      stashPane(id);
      return id;
    });
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.__gate = new Promise(resolve => { window.__openGate = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => { if (channel === 'resident-agents:stop') await window.__gate; return original(channel, ...args); };
    });
    await confirmStopOnCard(win, alpha);
    const link = win.locator(`.stash-item[data-id="${stashed}"] .pane-task-title-link`);
    await link.focus();
    await win.evaluate(() => window.__openGate());
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 停止中 -');
    await expect(win.locator('.pane')).toHaveCount(1);
    await expect(link).toBeVisible();
    await expect(link).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 停止でグリッドへ戻った結果「下へ移動」が無効になっても、同じ項目へ戻る
// @check 一時的に格納されたペインがグリッドへ戻って、フォーカス中の「下へ移動」が無効になっても、同じ項目の「ターミナルを表示」へフォーカスが移る。
test('表示中の常駐の停止を待つ間に「下へ移動」へ移り、停止でそれが無効になっても、同じ項目の「ターミナルを表示」へフォーカスが移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const stashed = await win.evaluate(async () => {
      const id = (await addPane(null, { noClaude: true })).paneId;
      stashPane(id);
      return id;
    });
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    // 表示のために一時的に格納されたペインが後ろに並ぶので、いまは「下へ移動」が押せる。
    const down = win.locator(`.stash-item[data-id="${stashed}"] .btn-stash-down`);
    await expect(down).toBeEnabled();
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.__gate = new Promise(resolve => { window.__openGate = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => { if (channel === 'resident-agents:stop') await window.__gate; return original(channel, ...args); };
    });
    await confirmStopOnCard(win, alpha);
    await down.focus();
    await win.evaluate(() => window.__openGate());
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 停止中 -');
    await expect(win.locator('.stash-item')).toHaveCount(1);
    await expect(down).toBeDisabled();
    await expect(win.locator(`.stash-item[data-id="${stashed}"] .btn-stash-toggle`)).toBeFocused();
  } finally { await closeApp(running); }
});

test = stepsFor('E10');

// @title 常駐の終了時にターミナルへ入力していたら、復旧した新しいペインへフォーカスが移る
// @check 表示中の常駐のターミナルに入力している最中に終了し、利用者が何もせず自動復旧を待つと、復旧後に打った文字が新しいペインへ届く。
test('表示中の常駐のターミナルに入力していて終了しても、復旧後に打った文字が新しいペインへ届く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.selectedId && document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId)).toBe(true);
    const old = await killShownResident(win);
    await waitRecovered(win, 'a1', old);
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(1);
    // 何も操作していないのに、新しいペインのターミナルの中にフォーカスがある。
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.selectedId && document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId)).toBe(true);
    // 起動し直しの間に打つと下の欄に預けられるため、端末への入力が戻るのを待ってから打つ（#840）。
    await expect.poll(async () => {
      const state = (await states(win)).find(s => s.id === 'a1');
      return state?.liveConfirmed === true && !state.restartHold;
    }, { timeout: 30000 }).toBe(true);
    await win.keyboard.insertText('draft');
    await expect(win.locator('.pane .xterm')).toContainText('❯ draft');
  } finally { await closeApp(running); }
});

// @title 常駐の終了時に別の場所にいたら、復旧後もそこにフォーカスが残る
// @check 表示中の常駐が終了したとき、サイドバーの設定ボタンにフォーカスがあれば、自動復旧で新しいペインが表示されても、フォーカスは設定ボタンに残る。
test('表示中の常駐が終了したとき別の場所にフォーカスがあれば、復旧して新しいペインが表示されてもそこに残る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    const settings = win.locator('#sidebar-settings > .sidebar-section-header').first();
    await settings.focus();
    const old = await killShownResident(win);
    // 終了の直後（しまう処理のあと）も、フォーカスは奪われない。
    await expect(settings).toBeFocused();
    await waitRecovered(win, 'a1', old);
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(1);
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await expect(settings).toBeFocused();
  } finally { await closeApp(running); }
});

test = stepsFor('E09');

// @title 一時格納されたペインの入力欄にいたまま停止しても、入力先と枠が一致する
// @check 常駐の表示中に一時格納された通常ペインのターミナルを開いて入力欄へ移り、停止の応答待ちを経て格納項目が消えても、フォーカスは入力欄に残り、フォーカス中のペインの枠も同じペインで、打った文字がそのペインに届く。
test('停止の応答待ちに一時格納されたペインの入力欄へ移ったまま停止が完了しても、同じペインの枠が付き、打った文字がそのペインに届く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    // 通常ペインを2枚用意し、表示の前にフォーカスしているのは後ろの1枚（一時格納されるうちの別のペイン）。
    const ids = await win.evaluate(async () => {
      const a = (await addPane(null, { noClaude: true })).paneId;
      const b = (await addPane(null, { noClaude: true })).paneId;
      focusPane(b);
      return { a, b };
    });
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.__gate = new Promise(resolve => { window.__openGate = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => { if (channel === 'resident-agents:stop') await window.__gate; return original(channel, ...args); };
    });
    await confirmStopOnCard(win, alpha);
    // 一時格納された a のターミナルを開き、入力欄（xterm の textarea）へ移る。
    const item = win.locator(`.stash-item[data-id="${ids.a}"]`);
    await item.locator('.btn-stash-toggle').click();
    await item.locator('.term-container textarea').click({ force: true });
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.stash-item')?.dataset.id)).toBe(ids.a);
    await win.evaluate(() => window.__openGate());
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 停止中 -');
    await expect(win.locator('.stash-item')).toHaveCount(0);
    // フォーカスは同じ入力欄（グリッドへ戻った a のペイン）に残り、フォーカス中のペインの枠も a になる。
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.pane')?.dataset.id)).toBe(ids.a);
    await expect.poll(() => win.evaluate(() => focusedPaneId)).toBe(ids.a);
    await expect.poll(() => win.evaluate(() => Array.from(document.querySelectorAll('.pane.focused')).map(el => el.dataset.id))).toEqual([ids.a]);
    // 続けて打った文字は、その a のペインに届く。
    await win.keyboard.insertText('echo STASH-FOCUS-OK');
    await expect(win.locator(`.pane[data-id="${ids.a}"] .xterm`)).toContainText('echo STASH-FOCUS-OK');
    await expect(win.locator(`.pane[data-id="${ids.b}"] .xterm`)).not.toContainText('STASH-FOCUS-OK');
  } finally { await closeApp(running); }
});

const settleTurn = win => win.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
const fakeToggle = win => win.locator('#fake-sidebar-root .resident-card-toggle');

const setWindowWidth = (running, width) => running.app.evaluate(({ BrowserWindow }, width) => { BrowserWindow.getAllWindows()[0].setContentSize(width, 800); }, width);
const waitWidth = (win, width) => expect.poll(() => win.evaluate(() => Math.round(window.innerWidth))).toBe(width);

test = stepsFor('E11');

// @title 自動復旧で、一時格納した通常ペインの入力欄が閉じない
// @check 常駐の表示中に一時格納された通常ペインのターミナルを開いて入力していて、常駐が終了して復旧しても、同じ入力欄が開いたままでフォーカスが残り、打った文字が届く。
test('表示中の常駐が終了して復旧しても、一時格納した通常ペインの入力欄は開いたままで、打った文字が届く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const ids = await win.evaluate(async () => {
      const a = (await addPane(null, { noClaude: true })).paneId;
      const b = (await addPane(null, { noClaude: true })).paneId;
      focusPane(b);
      return { a, b };
    });
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const item = win.locator(`.stash-item[data-id="${ids.a}"]`);
    await item.locator('.btn-stash-toggle').click();
    await item.locator('.term-container textarea').click({ force: true });
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.stash-item')?.dataset.id)).toBe(ids.a);
    const old = await killShownResident(win);
    await waitRecovered(win, 'a1', old);
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(1);
    // 復旧で再格納されても、入力欄は開いたままで、同じ入力欄にフォーカスがある。
    await expect(item).toHaveClass(/\bstash-xterm-open\b/);
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.stash-item')?.dataset.id)).toBe(ids.a);
    await win.keyboard.insertText('echo AUTO-RECOVER-OK');
    await expect(win.locator(`.stash-item[data-id="${ids.a}"] .xterm`)).toContainText('echo AUTO-RECOVER-OK');
    // フォーカス中のペインと枠も、入力欄のあるペインに揃い、新しいペインはそのエンジンを引き継ぐ。
    expect(await win.evaluate(() => focusedPaneId)).toBe(ids.a);
    expect(await win.evaluate(() => Array.from(document.querySelectorAll('.stash-item.focused, .pane.focused')).map(el => el.dataset.id))).toEqual([ids.a]);
    expect(await win.evaluate(() => ({ resident: paneFocusMode?.resident === true, selected: paneFocusMode?.selectedId }))).toMatchObject({ resident: true });
    expect(await win.evaluate(id => { terminals[id].engine = 'codex'; return withInheritedEngine({}, focusedPaneId).engine; }, ids.a)).toBe('codex');
  } finally { await closeApp(running); }
});

// @title 終了・復旧で、一時格納でない格納ペインの入力欄のフォーカスと枠を保つ
// @check あらかじめ格納してあった通常ペインの入力欄で入力していて常駐が終了・復旧しても、フォーカス中のペインと枠はその入力欄のペインのまま。
test('表示中の常駐が終了して復旧しても、あらかじめ格納してあったペインの入力欄のフォーカスと枠はそのペインのまま', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const ids = await win.evaluate(async () => {
      const a = (await addPane(null, { noClaude: true })).paneId;
      const b = (await addPane(null, { noClaude: true })).paneId;
      stashPane(a);
      focusPane(b);
      return { a, b };
    });
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const item = win.locator(`.stash-item[data-id="${ids.a}"]`);
    await item.locator('.btn-stash-toggle').click();
    await item.locator('.term-container textarea').click({ force: true });
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.stash-item')?.dataset.id)).toBe(ids.a);
    const old = await killShownResident(win);
    // しまう処理のあとも、復旧のあとも、入力欄・選択・枠は a のまま。
    await expect.poll(() => win.evaluate(() => focusedPaneId)).toBe(ids.a);
    await waitRecovered(win, 'a1', old);
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(1);
    await expect.poll(() => win.evaluate(() => focusedPaneId)).toBe(ids.a);
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.stash-item')?.dataset.id)).toBe(ids.a);
    expect(await win.evaluate(() => Array.from(document.querySelectorAll('.stash-item.focused, .pane.focused')).map(el => el.dataset.id))).toEqual([ids.a]);
    await win.keyboard.insertText('echo STASHED-OK');
    await expect(win.locator(`.stash-item[data-id="${ids.a}"] .xterm`)).toContainText('echo STASHED-OK');
  } finally { await closeApp(running); }
});

// @title 自動復旧で、アプリ内ブラウザの URL 欄とそのフォーカスを動かさない
// @check 幅 950px・左サイドバー幅 330px で、アプリ内ブラウザの URL 欄にフォーカスしているとき、常駐が終了して復旧しても、左サイドバーは開かず、ブラウザは開いたまま URL 欄にフォーカスが残る。
test('表示中の常駐が終了して復旧しても、アプリ内ブラウザの URL 欄が見えたままフォーカスが残り、左サイドバーは開かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await setWindowWidth(running, 950);
    await waitWidth(win, 950);
    await win.evaluate(() => setSidebarWidth(330));
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    // 左サイドバーを閉じ、アプリ内ブラウザを開いて URL 欄へ入る（この幅では、左サイドバーとブラウザは同時に開けない）。
    await win.evaluate(() => { setSidebarOpen(false, { focusFirst: false }); setInternalBrowserOpen(true, { focus: 'address' }); });
    const url = win.locator('.internal-browser-url');
    await url.focus();
    expect(await win.evaluate(() => window.VKInternalBrowserLayout.shouldSeparateSidebars(document.getElementById('root').clientWidth, getSidebarWidth()))).toBe(true);
    const old = await killShownResident(win);
    // 終了の直後（しまう処理のあと）も、ブラウザは開いたまま URL 欄にフォーカスがある。
    await expect(url).toBeFocused();
    await waitRecovered(win, 'a1', old);
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(1);
    await expect(url).toBeFocused();
    await expect(url).toBeVisible();
    expect(await win.evaluate(() => ({ browser: internalBrowserOpen, sidebar: sidebarOpen }))).toEqual({ browser: true, sidebar: false });
    await win.keyboard.insertText('example');
    await expect(url).toHaveValue('example');
  } finally { await closeApp(running); }
});

// @title 自動復旧で、手動で開いた左サイドバーを自動で閉じない
// @check 左サイドバーを自動で閉じる幅でも、手動で開いて設定ボタンにフォーカスしていれば、常駐が終了して復旧しても、サイドバーは開いたままで設定ボタンが画面内にありフォーカスが残る。
test('表示中の常駐が終了して復旧しても、手動で開いた左サイドバーと設定ボタンのフォーカスは残り、画面内にある', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await setWindowWidth(running, 650);
    await waitWidth(win, 650);
    await win.evaluate(() => setSidebarWidth(330));
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    // この幅では、表示で左サイドバーが自動で閉じる。手動で開き直して、設定ボタンへ移る。
    expect(await win.evaluate(() => shouldOpenSidebarForPane(window.innerWidth, getSidebarWidth()))).toBe(false);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    const settings = win.locator('#sidebar-settings > .sidebar-section-header').first();
    await settings.focus();
    const old = await killShownResident(win);
    await expect(settings).toBeFocused();
    await waitRecovered(win, 'a1', old);
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(1);
    await expect(settings).toBeFocused();
    expect(await win.evaluate(() => sidebarOpen)).toBe(true);
    const box = await settings.boundingBox();
    const width = await win.evaluate(() => window.innerWidth);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  } finally { await closeApp(running); }
});

withApp('E12', () => launch([]), async ({ win }) => {
  // @title 待機中・起動中でも停止の確認が出る
  // @check カードの「停止」は、待機中のペインでもいつも確認を出し、キャンセルすれば停止の要求を出さない。
  await playwright.step('待機中のペインでも停止の確認が出て、キャンセルすると停止の要求を出さない', async () => {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true, conversationId: 'c1' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.calls.confirmResult = false; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true, conversationId: 'c1' }); });
    await expect(win.locator('#fake-sidebar-root .resident-card-status')).toHaveText('- 待機中 -');
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => window.__fake.calls.confirmations.length)).toBe(1);
    expect(await win.evaluate(() => window.__fake.calls.confirmations[0])).toBe('「Fake」を停止しますか？会話は残り、「再開」で続きから始められます。');
    await settleTurn(win);
    expect(await win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(false);
  });
  await resetSidebarFixture(win);

  // @title 「再開」の直後の「停止」の確認は、ペインの実際の状態で文を選ぶ
  // @check 停止の失敗のあとに「再開」して CLI をそのまま使うあいだ（状態は起動中のまま、ペインは動いている）に「停止」を押すと、処理中・入力待ちの文で確認する。カードは「起動中」のまま。新しいペインで起動している間（記録にペインが無い）は、処理中の文を出さない。
  await playwright.step('A157: 「再開」の直後に停止を押すと、起動中のままでも、ペインが処理中・入力待ちならその文で確認する', async () => {
    const resumed = { id: 'f1', status: 'starting', termId: 't9', restoring: false, liveConfirmed: false, conversationId: 'c1' };
    await mountFakeSidebar(win, { state: resumed, pane: { displayStatus: 'running', backgroundWorkRunning: false } });
    await win.evaluate(state => { window.__fake.calls.paneReady = true; window.__fake.calls.confirmResult = false; window.__fake.mount.applyChanged(state); }, resumed);
    await expect(win.locator('#fake-sidebar-root .resident-card')).toHaveAttribute('data-status', 'starting'); // カードの表示は起動中のまま
    await fakeToggle(win).click();
    await expect.poll(async () => (await confirmations(win)).length).toBe(1);
    expect((await confirmations(win))[0]).toBe('「Fake」は処理中です。停止すると、実行中の応答が中断されます。会話は残り、「再開」で続きから始められます。停止しますか？');
    await setPane(win, { displayStatus: 'waiting' });
    await fakeToggle(win).click();
    await expect.poll(async () => (await confirmations(win)).length).toBe(2);
    expect((await confirmations(win))[1]).toBe('「Fake」は入力待ちです。停止すると、待っている質問に答えられなくなります。会話は残り、「再開」で続きから始められます。停止しますか？');
    // 新しいペインで起動している間（記録にペインが無い）は、処理中の文を出さない。
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'starting', termId: null, restoring: false, liveConfirmed: false, conversationId: 'c1' }));
    await fakeToggle(win).click();
    await expect.poll(async () => (await confirmations(win)).length).toBe(3);
    expect((await confirmations(win))[2]).toBe('「Fake」を停止しますか？会話は残り、「再開」で続きから始められます。');
    expect(await stopRequests(win)).toBe(0);
  });
  await resetSidebarFixture(win);

  // @title 保存済みの会話が無いときは「続きから」と案内しない
  // @check 会話 ID にかかわらず停止中の2行目は非表示。停止確認は会話 ID が無い場合、起動の案内を出す。
  await playwright.step('A158: 会話 ID が無い常駐は、停止中の2行目・停止の確認で「続きから」と案内せず、会話 ID が届くと案内が変わる', async () => {
    const noConversation = { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true, conversationId: null };
    await mountFakeSidebar(win, { state: noConversation, pane: { displayStatus: 'running', backgroundWorkRunning: false } });
    await win.evaluate(state => { window.__fake.calls.paneReady = true; window.__fake.calls.confirmResult = false; window.__fake.mount.applyChanged(state); }, noConversation);
    await fakeToggle(win).click();
    await expect.poll(async () => (await confirmations(win)).length).toBe(1);
    expect((await confirmations(win))[0]).toBe('「Fake」は処理中です。停止すると、実行中の応答が中断されます。「再開」でもう一度起動できます。停止しますか？');
    const sub = win.locator('#fake-sidebar-root .resident-card-sub');
    const stopped = { id: 'f1', status: 'stopped', stopped: true, termId: null, restoring: false, liveConfirmed: false, conversationId: null };
    await win.evaluate(state => window.__fake.mount.applyChanged(state), stopped);
    await expect(sub).toBeHidden();
    // 停止の応答のあと、取り直した会話 ID がカードの文に反映される。
    await win.evaluate(state => window.__fake.mount.applyChanged(state), { ...stopped, conversationId: '33333333-3333-4333-8333-333333333333' });
    await expect(sub).toBeHidden();
  });
});

// main が定義の削除で出す通知を、実際の順（削除の通知 → 通常のペインの通知）で画面へ送る。
function sendDeletionNotices(running, agentId, termId) {
  return running.app.evaluate(({ BrowserWindow }, { agentId, termId }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    contents.send('resident-agents:changed', { id: agentId, status: 'stopped', termId: null, deleted: true });
    contents.send('resident-agents:demoted', [termId]);
  }, { agentId, termId });
}

test = stepsFor('E13');

// @title 定義の無くなった常駐ペインを通常ペインとして並べる
// @check 画面が常駐でなくなったペインの知らせを受けると、常駐の印を外して通常の並びへ入れる。端末の中身は残り、閉じられる。
test('定義の無くなった常駐ペインは、知らせを受けると通常の並びに出て、端末の中身が残り、閉じられる', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await expect(win.locator('.pane')).toHaveCount(1); // 起動時の通常ペイン。常駐はしまわれている。
    const termId = await residentTermId(win);
    await sendDeletionNotices(running, 'a1', termId);
    await expect(win.locator('.pane')).toHaveCount(2);
    const state = await win.evaluate(termId => {
      const paneId = Object.keys(terminals).find(id => String(terminals[id].termId) === String(termId));
      return { resident: terminals[paneId].resident, lock: terminals[paneId].lock, inGrid: tree.order.includes(paneId), paneId };
    }, termId);
    expect(state.resident).toBe(false);
    expect(state.lock).toBeNull();
    expect(state.inGrid).toBe(true);
    const pane = win.locator(`.pane[data-id="${state.paneId}"]`);
    await expect(pane.locator('.xterm')).toContainText('FAKE-RESIDENT'); // 端末の中身を失わない
    await expect(pane.locator('.resident-pane-name')).toHaveCount(0); // 常駐用の見出しではなく通常の見出し
    await expect(pane.locator('.btn-close')).toBeEnabled();
    await pane.locator('.btn-close').click();
    await expect(win.locator(`.pane[data-id="${state.paneId}"]`)).toHaveCount(0);
    await expect.poll(() => win.evaluate(paneId => !!terminals[paneId], state.paneId)).toBe(false);
  } finally { await closeApp(running); }
});

// @title 表示中の常駐が通常ペインになる
// @check 表示中の常駐ペインは「しまう」と同じ流れで通常ペインを元の並びへ戻してから、通常ペインとして並ぶ。
test('表示中の常駐が通常ペインになるときは、しまう流れを通して、格納した通常ペインも戻り、入力の場所が残る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const before = await win.evaluate(() => tree.order.slice());
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane')).toHaveCount(1);
    expect(await shownResidentCount(win)).toBe(1);
    const termId = await residentTermId(win);
    await win.locator('.pane .xterm-helper-textarea').focus(); // 表示中のペインへ入力しているところ
    await sendDeletionNotices(running, 'a1', termId); // 削除の通知では表示中のペインをしまわず、続く通常ペインの通知が引き継ぐ
    await expect(win.locator('.pane')).toHaveCount(2);
    expect(await shownResidentCount(win)).toBe(0);
    // 入力の場所は、通常ペインになった同じペインのまま。
    await expect.poll(() => win.evaluate(termId => document.activeElement?.closest('.pane')?.querySelector('.xterm') ? terminals[document.activeElement.closest('.pane').dataset.id]?.termId === termId : false, termId)).toBe(true);
    const after = await win.evaluate(() => ({ order: tree.order.slice(), stash: tree.stashOrder.slice(), residents: Object.values(terminals).filter(t => t.resident).length }));
    expect(after.order.slice(0, before.length)).toEqual(before); // 格納された通常ペインは元の並びへ戻っている
    expect(after.order).toHaveLength(before.length + 1);
    expect(after.stash).toEqual([]);
    expect(after.residents).toBe(0);
    await expect(win.locator('.resident-pane-name')).toHaveCount(0);
  } finally { await closeApp(running); }
});

// @title 正常な常駐の定義を削除する
// @check ペインはランタイムが終了し、通常ペインとして並ぶことは一度もない。
test('正常な常駐の定義を削除すると、ペインは終了し、一度も通常の並びへ入らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const termId = await residentTermId(win);
    // 通常の並びへ入れる処理の呼び出しを数える（常駐でなくなったペインの配置と、新しいペインの配置の両方が通る）。
    await win.evaluate(() => {
      window.__placed = [];
      const original = placeNewPane;
      placeNewPane = paneId => { window.__placed.push(paneId); return original(paneId); };
    });
    expect((await ipc(win, 'remove', 'a1')).ok).toBe(true);
    await expect.poll(async () => (await states(win)).length).toBe(0);
    await expect.poll(() => win.evaluate(termId => Object.values(terminals).some(t => String(t.termId) === String(termId)), termId), { timeout: 20000 }).toBe(false);
    expect(await win.evaluate(() => window.__placed)).toEqual([]);
    await expect(win.locator('.pane')).toHaveCount(1);
  } finally { await closeApp(running); }
});

// 常駐を動かしたアプリを終了し、終了中に定義を消して（任意で運用記録も壊して）起動し直す。assertions へ起動し直したアプリを渡す。
// assertions の restart(args) は、今のアプリを終了して、同じホームで起動し直す（args は起動引数）。
async function relaunchWithDefinitionRemoved({ prefix, corruptRecord = false, extraArgs = [], definitionsText = null, assertions }) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { _electron } = require('@playwright/test');
  const holderDir = fs.realpathSync(fs.mkdtempSync('/tmp/vr-'));
  const entry = path.resolve(__dirname, '../fixtures/embeddedHolderLauncher.js');
  let running;
  const start = async args => {
    running.app = await _electron.launch({ args: [entry, ...args], cwd: path.resolve(__dirname, '../..'), env: {
      ...process.env, HOME: running.tmpHome, USERPROFILE: running.tmpHome, SHELL: '/bin/zsh', VK_TERMINALS_E2E: '1',
      VK_TERMINALS_API_PORT: String(await getFreePort()), VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1',
      VK_TERMINALS_HOLDER_RUN_DIR: holderDir, PATH: path.join(running.tmpHome, 'bin') + path.delimiter + process.env.PATH,
    } });
    running.closed = false;
    running.win = await running.app.firstWindow();
    await running.win.waitForSelector('#sidebar', { state: 'attached' });
    return running.win;
  };
  try {
    running = await launchAppAndWait({
      port: await getFreePort(), prefix, entry, launchAi: true,
      env: { SHELL: '/bin/zsh', VK_TERMINALS_HOLDER_RUN_DIR: holderDir },
      config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome, confirmClose: 'never' }),
      seedHome: home => seedResidents(home, [residentDefinition('a1', 'Alpha')]),
    });
    await waitResidentsRunning(running, 1);
    // 偽 CLI の起動ログ（launches.jsonl）に起動の記録が出てから終了する。
    await expect.poll(() => readLaunches(running.tmpHome).length).toBeGreaterThan(0);
    await running.app.close(); running.closed = true;
    // 終了中に、定義を消す（運用記録は、正常なままか、壊す）。
    const dataDir = path.join(running.tmpHome, '.vk-terminals');
    const recordDir = path.join(dataDir, 'resident-agents');
    if (extraArgs.length === 0) fs.writeFileSync(path.join(dataDir, 'resident-agents.json'), definitionsText ?? JSON.stringify({ version: 1, agents: [] }));
    if (corruptRecord) {
      for (const name of fs.readdirSync(recordDir)) {
        if (/^[a-f0-9]{64}\.json$/.test(name)) fs.writeFileSync(path.join(recordDir, name), '{broken', { mode: 0o600 });
      }
    }
    await start(extraArgs);
    const restart = async args => { await running.app.close(); running.closed = true; return start(args); };
    await assertions({ win: running.win, recordDir, dataDir, tmpHome: running.tmpHome, restart });
  } finally {
    if (running) await closeApp(running);
    try { execFileSync('tmux', ['-S', path.join(holderDir, 'tmux.sock'), 'kill-server'], { stdio: 'ignore' }); } catch { /* 自分の保持役が既に終了 */ }
    fs.rmSync(holderDir, { recursive: true, force: true });
  }
}

// 起動し直したあとの、通常ペインとして残った常駐だったペインの確認。
async function expectOrphanPaneStaysNormal(win) {
  await expect(win.locator('.pane')).toHaveCount(2, { timeout: 30000 }); // 起動時の1枚＋復元した1枚
  const layout = await win.evaluate(() => ({ residents: Object.values(terminals).filter(t => t.resident).length, locked: Object.values(terminals).filter(t => t.lock?.close === false).length }));
  expect(layout).toEqual({ residents: 0, locked: 0 });
  return win.locator('.pane').filter({ has: win.locator('.xterm', { hasText: 'FAKE-RESIDENT' }) });
}

test = stepsFor('E14');

// @title アプリの終了中に消えた定義の、記録が壊れた常駐ペイン
// @check アプリの終了中に定義が消え、運用記録も壊れているとき、起動し直すと通常ペインとして出て、閉じられる。
test('アプリの終了中に定義が消え、記録も壊れていると、起動後に通常ペインとして出て、閉じられる', async () => {
  await relaunchWithDefinitionRemoved({ prefix: 'resident-sidebar-orphan-', corruptRecord: true, assertions: async ({ win }) => {
    const target = await expectOrphanPaneStaysNormal(win);
    await expect(target).toHaveCount(1);
    await target.locator('.btn-close').click();
    await expect(win.locator('.pane')).toHaveCount(1);
  } });
});

// @title アプリの終了中に消えた定義の、記録が正常な常駐ペイン
// @check 運用記録が正常なまま定義だけが消えた起動では、ペインは終了せず通常ペインとして残り、記録と起動票だけが片付き、数回の周期のあとも残っていて、閉じられる。
test('アプリの終了中に定義だけが消えた起動では、ペインは終了せず通常ペインとして残り、記録だけが片付く', async () => {
  const fs = require('node:fs');
  await relaunchWithDefinitionRemoved({ prefix: 'resident-sidebar-orphan-ok-', assertions: async ({ win, recordDir, tmpHome }) => {
    const target = await expectOrphanPaneStaysNormal(win);
    await expect(target).toHaveCount(1);
    // 記録と起動票だけが片付く（起動時の掃除）。
    // stops.json は接続先の控えのため、数に含めない。
    await expect.poll(() => fs.readdirSync(recordDir).filter(name => name !== 'stops.json' && /\.(json|launch)$/.test(name)).length, { timeout: 20000 }).toBe(0);
    const pid = readLaunches(tmpHome).at(-1).pid;
    // 周期の確認（2 秒ごと）を数回またぐ間も、ペインと CLI は残る。
    const started = Date.now();
    while (Date.now() - started < 7000) {
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(await target.count()).toBe(1);
      await afterLayout(win);
    }
    expect(() => process.kill(pid, 0)).not.toThrow();
    await expect(target).toHaveCount(1);
    await expect(target.locator('.xterm')).toContainText('FAKE-RESIDENT');
    await target.locator('.btn-close').click();
    await expect(win.locator('.pane')).toHaveCount(1);
  } });
});

test = stepsFor('E15');

// @title ランタイムが動かない起動での常駐定義の削除
// @check --plain の起動で定義を削除すると、そのペインは終了せず、画面の常駐の印が外れて通常のペインとして並び、閉じられる。
// @check 常駐を動かしたままアプリを終了して --plain で起動し直すと、元の CLI のプロセスは生きたままで、ペインはグリッドにも格納一覧にも無く、サイドバーには「起動や停止はできません…前回から動いているものは、この画面には出ませんが、そのまま動き続けます」と出る。
test('--plain の起動で定義を削除すると、定義のペインが通常の並びに出て、閉じられる', async () => {
  await relaunchWithDefinitionRemoved({ prefix: 'resident-sidebar-plain-', extraArgs: ['--plain'], assertions: async ({ win, tmpHome }) => {
    await expect.poll(() => win.evaluate(() => Object.values(terminals).filter(t => t.resident).length), { timeout: 30000 }).toBe(1);
    expect(() => process.kill(readLaunches(tmpHome)[0].pid, 0)).not.toThrow(); // 元の CLI は生きている
    // 前回のペインは、グリッドにも格納一覧にも並ばず、画面外の置き場（#resident-dock）で動き続ける。
    await expect(win.locator('.pane')).toHaveCount(1);
    await expect(win.locator('.stash-item')).toHaveCount(0);
    // 置き場は画面外なので文字を描画しない（issue #800）。内容は端末のバッファで確かめ、描画は下で通常の並びに出てから確かめる。
    await expect(win.locator('#resident-dock .xterm')).toHaveCount(1);
    await expect.poll(() => win.evaluate(() => Object.values(terminals).filter(t => {
      if (!t.element.closest('#resident-dock')) return false;
      const buffer = t.term.buffer.active;
      return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) || '').some(line => line.includes('FAKE-RESIDENT'));
    }).length)).toBe(1);
    await expect(win.locator('#sidebar .resident-agents-note')).toHaveText('この起動では、常駐エージェントの起動や停止はできません（--no-claude / --plain で起動中）。前回から動いているものは、この画面には出ませんが、そのまま動き続けます。');
    expect((await ipc(win, 'remove', 'a1')).ok).toBe(true);
    await expect(win.locator('.pane')).toHaveCount(2, { timeout: 20000 });
    const target = win.locator('.pane').filter({ has: win.locator('.xterm', { hasText: 'FAKE-RESIDENT' }) });
    await expect(target).toHaveCount(1);
    expect(await win.evaluate(() => Object.values(terminals).filter(t => t.resident || t.lock?.close === false).length)).toBe(0);
    await expect(win.getByRole('status').filter({ hasText: '通常のペインとして残しました' })).toBeVisible();
    await target.locator('.btn-close').click();
    await expect(win.locator('.pane')).toHaveCount(1);
  } });
});

// @title 手放した常駐ペインは、定義が戻って起動し直しても通常のまま
// @check --plain の起動で定義を削除して手放したあと、同じ ID の定義を戻して通常に起動し直しても、そのペインは通常のペインのままで、終了されず、常駐として所有されない。
test('--plain で手放したペインは、同じ ID の定義が戻って通常に起動し直しても、通常のペインのまま終了されない', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  await relaunchWithDefinitionRemoved({ prefix: 'resident-sidebar-handoff-', extraArgs: ['--plain'], assertions: async ({ win, dataDir, tmpHome, restart }) => {
    await expect.poll(() => win.evaluate(() => Object.values(terminals).filter(t => t.resident).length), { timeout: 30000 }).toBe(1);
    expect((await ipc(win, 'remove', 'a1')).ok).toBe(true);
    await expect(win.locator('.pane')).toHaveCount(2, { timeout: 20000 });
    const pid = readLaunches(tmpHome)[0].pid;
    fs.writeFileSync(path.join(dataDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: [residentDefinition('a1', 'Alpha')] })); // 同じ ID の定義が戻る
    const again = await restart([]);
    await expect.poll(async () => (await states(again)).filter(state => state.status === 'running' && state.termId).length, { timeout: 40000 }).toBe(1);
    const old = again.locator('.pane').filter({ has: again.locator('.xterm', { hasText: 'FAKE-RESIDENT' }) });
    await expect(old).toHaveCount(1); // 手放したペインは通常の並びのまま（新しい常駐は別のペイン）
    await expect(again.locator('.pane')).toHaveCount(2);
    expect(await again.evaluate(() => Object.values(terminals).filter(t => t.resident).length)).toBe(1);
    expect(await again.evaluate(() => Object.values(terminals).filter(t => !t.resident && t.lock?.close === false).length)).toBe(0);
    expect(() => process.kill(pid, 0)).not.toThrow(); // 終了されていない
    await expect.poll(() => readLaunches(tmpHome).length, { timeout: 20000 }).toBe(2); // 新しい常駐が起動した（手放したペインは起動し直されていない）
    const launches = readLaunches(tmpHome);
    expect(launches[1].id).not.toBe(launches[0].id); // 削除した定義の運用記録は片付いているので、前の会話を引き継がない
  } });
});

test = stepsFor('E16');

// @title 定義を読めずに起動し、直ったあとに削除する
// @check 定義を読めない状態で起動したときは常駐のままで、直ったあとの定義の削除で、ランタイムに登録されていなかったペインも通常のペインとして並び、閉じられる。
test('定義を読めずに起動し、直ったあとに削除すると、登録されていなかった常駐ペインも通常のペインとして出る', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  await relaunchWithDefinitionRemoved({ prefix: 'resident-sidebar-unreadable-', definitionsText: '{broken', assertions: async ({ win, dataDir }) => {
    await expect.poll(() => win.evaluate(() => Object.values(terminals).filter(t => t.resident).length), { timeout: 30000 }).toBe(1); // 読めない間は常駐のまま
    await expect(win.locator('.pane')).toHaveCount(1);
    fs.writeFileSync(path.join(dataDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: [residentDefinition('a1', 'Alpha')] })); // 直る
    expect((await ipc(win, 'remove', 'a1')).ok).toBe(true);
    await expect(win.locator('.pane')).toHaveCount(2, { timeout: 20000 });
    expect(await win.evaluate(() => Object.values(terminals).filter(t => t.resident || t.lock?.close === false).length)).toBe(0);
    const target = win.locator('.pane').filter({ has: win.locator('.xterm', { hasText: 'FAKE-RESIDENT' }) });
    await expect(target).toHaveCount(1);
    await target.locator('.btn-close').click();
    await expect(win.locator('.pane')).toHaveCount(1);
  } });
});

// @title 「再読み込み」だけで、読めなかった定義の無いペインが出る
// @check 定義を読めない状態で起動し、ファイルを直したあと、保存も削除もせずサイドバーの読み直しだけで、定義の無い常駐ペインが通常の並びに出て、閉じられる。
test('定義を読めずに起動し、直したあとのサイドバーの読み直しだけで、定義の無いペインが通常の並びに出て、閉じられる', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  await relaunchWithDefinitionRemoved({ prefix: 'resident-sidebar-reload-', definitionsText: '{broken', assertions: async ({ win, dataDir }) => {
    await expect.poll(() => win.evaluate(() => Object.values(terminals).filter(t => t.resident).length), { timeout: 30000 }).toBe(1); // 読めない間は常駐のまま
    await expect(win.locator('.pane')).toHaveCount(1);
    fs.writeFileSync(path.join(dataDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: [] })); // 直る（定義は無い）
    await win.evaluate(() => residentSidebar.load()); // 「再読み込み」
    await expect(win.locator('.pane')).toHaveCount(2, { timeout: 20000 });
    expect(await win.evaluate(() => Object.values(terminals).filter(t => t.resident || t.lock?.close === false).length)).toBe(0);
    const target = win.locator('.pane').filter({ has: win.locator('.xterm', { hasText: 'FAKE-RESIDENT' }) });
    await expect(target).toHaveCount(1);
    await target.locator('.btn-close').click();
    await expect(win.locator('.pane')).toHaveCount(1);
  } });
});

test = stepsFor('E17');

// @title API が付けたロックは、常駐でなくなっても残る
// @check 常駐の間は lock を持たずに閉じられず、API が付けたロックは、通常のペインになったあとも残って閉じられない。ロックの無いペインは閉じられる。
test('API が付けたロックは、通常のペインになったあとも残り、ロックの無いペインは閉じられる', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const termId = await residentTermId(win);
    const paneIdOf = () => win.evaluate(termId => Object.keys(terminals).find(id => String(terminals[id].termId) === String(termId)), termId);
    const paneId = await paneIdOf();
    expect(await win.evaluate(id => ({ lock: terminals[id].lock, closeLocked: isCloseLocked(terminals[id]) }), paneId)).toEqual({ lock: null, closeLocked: true }); // 常駐の保護は lock に書かない
    await running.app.evaluate(({ BrowserWindow }, termId) => BrowserWindow.getAllWindows()[0].webContents.send('terminal:set-lock', termId, { close: false }), termId); // API が付けたロック
    await sendDeletionNotices(running, 'a1', termId);
    await expect(win.locator('.pane')).toHaveCount(2);
    expect(await win.evaluate(id => ({ resident: terminals[id].resident, lock: terminals[id].lock, closeLocked: isCloseLocked(terminals[id]) }), paneId)).toEqual({ resident: false, lock: { close: false }, closeLocked: true });
    await expect(win.locator(`.pane[data-id="${paneId}"] .btn-close`)).toHaveAttribute('aria-disabled', 'true');
    await win.evaluate(id => { terminals[id].lock = null; updatePaneCloseLock(id); }, paneId); // ロックを外せば閉じられる
    await win.locator(`.pane[data-id="${paneId}"] .btn-close`).click();
    await expect(win.locator('.pane')).toHaveCount(1);
  } finally { await closeApp(running); }
});

test = stepsFor('E18');

// @title 作成に失敗した常駐ペインを片付ける
// @check 画面の初期化が失敗して常駐ペインの作成が失敗しても、画面のペイン・置き場・サイドバーに何も残らない。
test('画面の初期化が失敗した常駐ペインは、ペイン・置き場・サイドバーに何も残らない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await win.evaluate(() => { window.__realAttach = attachHiddenResidents; attachHiddenResidents = () => { throw new Error('attach failed'); }; });
    await ipc(win, 'save', residentDefinition('a1', 'Alpha'));
    // 作成は失敗して再試行される。失敗が返るたびに、PTY・置き場・サイドバーを片付ける。
    await expect.poll(async () => (await states(win))[0]?.failures ?? 0, { timeout: 40000 }).toBeGreaterThan(0);
    await expect.poll(() => win.evaluate(() => Object.values(terminals).filter(t => t.resident).length), { timeout: 20000 }).toBe(0);
    expect(await win.evaluate(() => document.querySelectorAll('#resident-dock > *').length)).toBe(0);
    await win.evaluate(() => { attachHiddenResidents = window.__realAttach; });
    expect((await states(win))[0].termId ?? null).toBeNull(); // 失敗した作成のペインを、状態にも残さない
  } finally { await closeApp(running); }
});

const STOP_FAILED_TEXT = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';

test = stepsFor('E19');

// @title 実アプリで、最初の停止が失敗しても、カードの表示は1つ・読み上げは1回で、やり直しで停止できたら1回読む
// @check 実ランタイムの通知の順（停止の要求の保存→停止の失敗の状態→応答の失敗）で、カードに失敗の行は出ず理由の文だけ。読み上げは理由の文1回と、やり直しの完了の「停止しました」1回。
test('実アプリで、最初の停止が失敗しても、案内はカード1つ・読み上げ1回で、やり直しで停止できたら「停止しました」を1回読む', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    const termId = (await states(win)).find(state => state.id === 'a1').termId;
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.VKIpc.invoke = (channel, ...args) => channel === 'resident-agents:stop'
        ? new Promise((resolve, reject) => { window.__rejectStop = () => reject(new Error('stop failed')); })
        : original(channel, ...args);
    });
    await confirmStopOnCard(win, card(win, 'a1'));
    const note = state => win.evaluate(state => residentSidebar.applyChanged({ id: 'a1', ...state }), state);
    await note({ status: 'running', stopped: true, termId, liveConfirmed: true });
    await note({ status: 'error', stopped: true, termId, reason: 'stop-failed', error: STOP_FAILED_TEXT });
    await win.evaluate(() => window.__rejectStop());
    await expect(card(win, 'a1').locator('.resident-card-sub')).toHaveText(STOP_FAILED_TEXT);
    await expect(card(win, 'a1').locator('.resident-card-failure')).toBeHidden();
    await expect(win.locator('.resident-agents-live')).toContainText('Alphaを停止できませんでした', { timeout: 10000 });
    await note({ status: 'stopped', stopped: true, termId: null });
    await expect(win.locator('.resident-agents-live')).toContainText('Alphaを停止しました', { timeout: 10000 });
    const sentences = (await win.locator('.resident-agents-live').textContent());
    expect(sentences).not.toContain('自動でやり直します');
    expect(sentences.split('Alphaを停止しました')).toHaveLength(2);
  } finally { await closeApp(running); }
});

test = stepsFor('E20');

// @title 停止の確認の本文は、ダイアログの説明として関連付けられている
// @check 停止の確認を開いたとき、aria-describedby が指す要素の文が、状態ごとの確認文と一致し、初期フォーカスはキャンセル。
test('停止の確認の aria-describedby が指す要素の文は、状態ごとの確認文と一致する', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const messages = await win.evaluate(() => {
      const { stopConfirmation } = window.VKResidentSidebar;
      return [stopConfirmation('Alpha', 'idle', false), stopConfirmation('Alpha', 'busy', true), stopConfirmation('Alpha', 'waiting', false), stopConfirmation('Alpha', 'waiting', true)];
    });
    expect(new Set(messages).size).toBe(4);
    for (const message of messages) {
      await win.evaluate(message => { window.__stopConfirm = openResidentStopConfirmDialog(message); }, message);
      const dialog = win.getByRole('alertdialog');
      await expect(dialog).toBeVisible();
      const describedBy = await dialog.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      expect(await win.evaluate(id => document.getElementById(id)?.textContent, describedBy)).toBe(message);
      await expect(dialog.getByRole('button', { name: 'キャンセル' })).toBeFocused();
      await win.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      expect(await win.evaluate(() => window.__stopConfirm)).toBe(false);
    }
  } finally { await closeApp(running); }
});

// @title 停止の確認を開いている間にカードが作り直されても、閉じたあとのフォーカスは新しいカードの「停止」へ戻る
// @check 停止の確認を開いたまま定義が増えて一覧が作り直され、キャンセルで閉じると、新しいカードの停止ボタンにフォーカスが戻る。
test('停止の確認を開いている間に一覧が作り直されても、閉じたあと新しいカードの停止ボタンへフォーカスが戻る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-toggle').click();
    const dialog = win.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    // 開いている間に定義が増え、一覧のカードが作り直される。
    const saved = await win.evaluate(draft => window.VKIpc.invoke('resident-agents:save', draft), residentDefinition('b2', 'Beta'));
    expect(saved.ok).toBe(true);
    await expect(card(win, 'b2')).toBeVisible();
    await win.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(card(win, 'a1').locator('.resident-card-toggle')).toBeFocused();
  } finally { await closeApp(running); }
});

// ---- A97 / A98 / A99（第15回の差し戻し） ----
// @title 定義の編集画面を開いている間も、読み上げ領域に文が入り、その領域と祖先に inert が無い
// @check 編集画面（モーダル）を開いたまま入力待ちの通知・停止の失敗の通知が届くと、document.body 直下に1つだけの読み上げ領域へ文が入る。領域とその祖先に inert は無く、再描画しても領域は増えない。
test('定義の編集画面を開いたまま通知が届いても、読み上げ領域に文が入り、領域と祖先は inert にならない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await win.locator('.resident-agents-settings').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    expect(await win.evaluate(() => document.getElementById('root').inert)).toBe(true); // 背後の #root は inert
    const live = await win.evaluate(() => { const el = document.getElementById('resident-agents-live'); return { count: document.querySelectorAll('#resident-agents-live').length, parent: el.parentElement === document.body, exempt: el.hasAttribute('data-vk-inert-exempt'), inInert: !!el.closest('[inert]'), focusable: el.tabIndex >= 0 && el.matches('a, button, input, [tabindex]') }; });
    expect(live).toEqual({ count: 1, parent: true, exempt: true, inInert: false, focusable: false });
    const termId = (await states(win)).find(state => state.id === 'a1').termId;
    await post(running, 'set-status', { termId, waiting: true });
    await expect(win.locator('#resident-agents-live')).toHaveText('Alphaが入力待ちになりました', { timeout: 10000 });
    const text = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    await win.evaluate(([termId, text]) => residentSidebar.applyChanged({ id: 'a1', status: 'error', stopped: true, termId, reason: 'stop-failed', error: text }), [termId, text]);
    await expect(win.locator('#resident-agents-live')).toContainText('Alphaを停止できませんでした', { timeout: 10000 });
    expect(await win.evaluate(() => !!document.getElementById('resident-agents-live').closest('[inert]'))).toBe(false);
    // 描き直しても増えない。
    await win.evaluate(async () => { await residentSidebar.load(); residentSidebar.render(); });
    expect(await win.evaluate(() => document.querySelectorAll('#resident-agents-live').length)).toBe(1);
  } finally { await closeApp(running); }
});

const stopRequests = win => win.evaluate(() => (window.__fake.calls.invoked || []).filter(channel => channel === 'resident-agents:stop').length);
const setPane = (win, patch) => win.evaluate(patch => Object.assign(window.__fake.pane, patch), patch);
const confirmations = win => win.evaluate(() => window.__fake.calls.confirmations.slice());

test = stepsFor('E21');

// @title 左サイドバーを閉じている間は、Tab / Shift+Tab でカードへ移らない。開けば移れる
// @check 手動で閉じる・狭い幅で自動で閉じる状態で、メニューボタンから Tab・Shift+Tab を繰り返しても、サイドバーの中へフォーカスが入らない。開けば先頭の項目へ入り、Tab でカードの操作へ移れる。
test('左サイドバーを閉じている間は Tab / Shift+Tab でサイドバーの中へ入らず、開けば入れる（手動・自動・起動時）', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const sidebarState = () => win.evaluate(() => ({ inert: document.getElementById('sidebar').inert, open: sidebarOpen, overlay: document.getElementById('root').classList.contains('internal-browser-overlay') }));
    const insideSidebar = () => win.evaluate(() => !!document.activeElement?.closest('#sidebar'));
    const expectNoEntry = async () => {
      await win.locator('#menu-btn').focus();
      for (let i = 0; i < 4; i++) { await win.keyboard.press('Tab'); expect(await insideSidebar()).toBe(false); }
      await win.locator('#menu-btn').focus();
      for (let i = 0; i < 4; i++) { await win.keyboard.press('Shift+Tab'); expect(await insideSidebar()).toBe(false); }
    };
    // 起動時（開いている）。inert は無い。
    let state = await sidebarState();
    expect(state.inert).toBe(!state.open || state.overlay);
    // 手動で閉じる。
    await win.locator('#menu-btn').click();
    await expect.poll(async () => (await sidebarState()).open).toBe(false);
    expect((await sidebarState()).inert).toBe(true);
    await expectNoEntry();
    // 開く: 先頭の項目へフォーカスが入り（inert が外れたあとに動く）、Tab でカードの操作へ移れる。
    await win.locator('#menu-btn').click();
    await expect.poll(async () => (await sidebarState()).open).toBe(true);
    expect((await sidebarState()).inert).toBe(false);
    await expect.poll(insideSidebar).toBe(true);
    await card(win, 'a1').locator('.resident-card-main').focus();
    await win.keyboard.press('Tab');
    await expect(card(win, 'a1').locator('.resident-card-toggle')).toBeFocused();
    // 自動で閉じる（狭い幅で常駐ペインを表示）。フォーカスは常駐のペインへ移り、body へ落ちない。
    await running.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(600, 800); });
    await expect.poll(() => win.evaluate(() => Math.round(window.innerWidth))).toBe(600);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await expect.poll(async () => (await sidebarState()).open).toBe(false);
    expect((await sidebarState()).inert).toBe(true);
    // フォーカスの行き先は、表示の最後の描画（requestAnimationFrame）で1回だけ決まる。それまでは閉じたサイドバーの中の要素が残って見えるため、外へ移るのを待つ。
    await expect.poll(() => win.evaluate(() => !!document.activeElement && document.activeElement !== document.body && !document.activeElement.closest('#sidebar'))).toBe(true);
    await afterLayout(win);
    expect(await win.evaluate(() => document.activeElement === document.body)).toBe(false);
    expect(await insideSidebar()).toBe(false);
    await expectNoEntry();
  } finally { await closeApp(running); }
});

// 実際の読み上げ領域へ入った文を、入った順に記録する（ほかのテストの偽サイドバーとは別の、アプリ本体の領域）。
const watchLive = win => win.evaluate(() => {
  window.__liveLog = [];
  const live = document.getElementById('resident-agents-live');
  new MutationObserver(() => { if (live.textContent) window.__liveLog.push(live.textContent); }).observe(live, { childList: true, characterData: true, subtree: true });
});
const liveSentences = win => win.evaluate(() => window.__liveLog.flatMap(text => text.split('。')).filter(Boolean));
// 目印の文が領域へ入るまで待つ。それより前に入るはずの読み上げは、この時点までに入っている。
const flushLive = async (win, mark) => {
  await win.evaluate(mark => residentSidebar.announce(mark), mark);
  await expect.poll(async () => (await liveSentences(win)).includes(mark), { timeout: 10000 }).toBe(true);
};
const statusSentences = async win => (await liveSentences(win)).filter(text => text.includes('になりました'));
const sidebarInert = win => win.evaluate(() => document.getElementById('sidebar').inert);
const setSidebar = async (win, open) => {
  await win.evaluate(open => setSidebarOpen(open, { focusFirst: false }), open);
  await expect.poll(() => sidebarInert(win)).toBe(!open);
};

// 格納した通常のペインを1つ作る（名前は Task-A）。
async function stashOnePane(win) {
  return win.evaluate(() => {
    const id = tree.order[0];
    terminals[id].apiTitle = 'Task-A';
    stashPane(id);
    return id;
  });
}

// 入力待ちは、実際の通知口（POST /api/set-status の外部権威フラグ）で作る。画面側の値を直接書くと、ペインの実際の出力で上書きされるため。
const setWaiting = async (running, id, waiting) => post(running, 'set-status', { termId: await running.win.evaluate(id => terminals[id].termId, id), waiting });
const setNote = (win, id, note) => win.evaluate(([id, note]) => { terminals[id].apiPaneNote = note; updatePaneStatus(id); }, [id, note]);
const waitPaneIdle = (win, id) => expect.poll(() => win.evaluate(id => terminals[id].displayStatus, id), { timeout: 20000 }).toBe('idle');

// @title サイドバーが inert の間だけ、格納したペインの状態の変化を読み上げ領域で伝える
// @check サイドバーを閉じている間、格納したペインが入力待ち・見守り中へ変わると、読み上げ領域に「Task-Aが入力待ちになりました」と1回ずつ入る。開いている間・開閉・格納の操作・idle への変化・同じ状態の再通知では入らない。
test('サイドバーを閉じている間だけ、格納したペインの状態の変化を読み上げ領域へ1回伝える', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await watchLive(win);
    const id = await stashOnePane(win);
    await expect(win.locator(`.stash-item[data-id="${id}"]`)).toBeVisible();
    await waitPaneIdle(win, id);
    await setSidebar(win, false);
    // 閉じている間: 入力待ちになる → 1回だけ。
    await setWaiting(running, id, true);
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Task-Aが入力待ちになりました']);
    await setWaiting(running, id, true); // 同じ状態の再通知
    // 閉じている間: 格納の操作・開閉は読み上げない（状態は入力待ちのまま）。
    await win.evaluate(id => { unstashPane(id); stashPane(id); }, id);
    await setSidebar(win, true);
    await setSidebar(win, false);
    // 開いている間は、バッジの読み上げに任せて領域には入れない。
    await setSidebar(win, true);
    await setWaiting(running, id, false);
    await setNote(win, id, 'done');
    await expect(win.locator(`.stash-item[data-id="${id}"] .pane-status`)).toHaveText('完了');
    await setSidebar(win, false);
    // 閉じている間: idle へ戻る（表示文が空になる）のは、バッジが読み上げていなかった変化なので伝えない。そのあとの見守り中は伝える。
    await setNote(win, id, null);
    await setNote(win, id, 'watching');
    await flushLive(win, 'MARK-U23');
    expect(await statusSentences(win)).toEqual(['Task-Aが入力待ちになりました', 'Task-Aが見守り中になりました']);
  } finally { await closeApp(running); }
});

test = stepsFor('E15');

// @title 常駐の一覧が無い起動（--plain）でも、格納したペインの状態の変化が伝わる
// @check --plain で起動し、サイドバーを閉じて格納したペインが入力待ちになると、読み上げ領域へ「Task-Aが入力待ちになりました」が入る。
test('--plain の起動でも、サイドバーを閉じている間の格納ペインの入力待ちが読み上げ領域へ入る', async () => {
  const path = require('node:path');
  const { _electron } = require('@playwright/test');
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-sidebar-plain-live-', launchAi: false, env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome, confirmClose: 'never' }) });
    await running.app.close(); running.closed = true;
    running.port = await getFreePort();
    running.app = await _electron.launch({ args: ['.', '--plain'], cwd: path.resolve(__dirname, '../..'), env: {
      ...process.env, HOME: running.tmpHome, USERPROFILE: running.tmpHome, VK_TERMINALS_E2E: '1',
      VK_TERMINALS_API_PORT: String(running.port), VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1', SHELL: '/bin/zsh',
    } });
    running.closed = false;
    running.win = await running.app.firstWindow();
    await running.win.waitForSelector('#sidebar', { state: 'attached' });
    const { win } = running;
    await expect.poll(() => win.evaluate(() => typeof tree !== 'undefined' && !!tree?.order?.length)).toBe(true);
    // 常駐の一覧は出ない（定義が無い・使えない起動）。
    expect(await win.evaluate(() => document.querySelectorAll('#resident-agents .resident-card').length)).toBe(0);
    await watchLive(win);
    const id = await stashOnePane(win);
    await waitPaneIdle(win, id);
    await setSidebar(win, false);
    await setWaiting(running, id, true);
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Task-Aが入力待ちになりました']);
  } finally { if (running) await closeApp(running); }
});

test = stepsFor('E21');

// @title サイドバーを Esc で閉じたとき、フォーカスは1回だけ動き、常駐のペインに残る
// @check 常駐のペインを表示中にカードへフォーカスして Esc を押すと、レイアウトの反映が終わったあとも、フォーカスは常駐のペインにあり、打った文字がペインへ届く。常駐の表示が無いときは、メニューボタンへ移る。
test('Esc でサイドバーを閉じても、常駐の表示中はペインにフォーカスが残り、無いときはメニューボタンへ移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    // 表示が無いとき: メニューボタン。
    await card(win, 'a1').locator('.resident-card-main').focus();
    await win.keyboard.press('Escape');
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await afterLayout(win); // 開閉の遷移の完了と、そのあとのフォーカス移動を待つ
    await expect(win.locator('#menu-btn')).toBeFocused();
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    // 表示中: ペイン。
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await waitShownPaneFocused(win);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await card(win, 'a1').locator('.resident-card-main').focus();
    await win.keyboard.press('Escape');
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await afterLayout(win);
    await waitShownPaneFocused(win);
    expect(await win.evaluate(() => document.activeElement === document.getElementById('menu-btn'))).toBe(false);
    await win.keyboard.insertText('draft');
    await expect(win.locator('.pane .xterm')).toContainText('❯ draft');
  } finally { await closeApp(running); }
});

// @title 通常のペインが無いとき、「しまう」のあとフォーカスはメニューボタンへ移る
// @check 通常のペインが無く、サイドバーを閉じて常駐を表示中に「しまう」を押すと、フォーカスは body ではなくメニューボタンにある。
test('通常のペインが無いとき、サイドバーを閉じて「しまう」を押すと、フォーカスはメニューボタンへ移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await win.evaluate(() => { for (const id of [...tree.order]) if (!terminals[id]?.resident) closePane(id, { force: true, skipConfirm: true }); });
    await expect.poll(() => win.evaluate(() => tree.order.filter(id => !terminals[id]?.resident).length + tree.stashOrder.filter(id => !terminals[id]?.resident).length)).toBe(0);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await afterLayout(win);
    await win.locator('.pane .btn-resident-hide').click();
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.resident)).toBe(false);
    await expect(win.locator('#menu-btn')).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 「しまう」をマウスで押しても、フォーカスはペインの入力欄を経由しない
// @check サイドバーのボタンにフォーカスがある状態で「しまう」を押すと、常駐のペインの入力欄へ一度も移らない（issue #743）。
test('「しまう」をマウスで押しても、フォーカスがペインの入力欄へ一度移らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    await win.locator('.resident-agents-settings').focus();
    // しまったペインの入力欄への focusin を控える。押下の時点で移ると、ここに残る。
    await win.evaluate(() => {
      window.__residentInputFocused = 0;
      const input = terminals[paneFocusMode.selectedId].element.querySelector('textarea');
      input.addEventListener('focus', () => { window.__residentInputFocused++; });
    });
    await win.locator('.pane .btn-resident-hide').click();
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.resident)).toBe(false);
    expect(await win.evaluate(() => window.__residentInputFocused)).toBe(0);
  } finally { await closeApp(running); }
});

test = stepsFor('E22');

// @title 「しまう」の描画を待つ間に別の場所へ移っても、フォーカスを奪わない
// @check 「しまう」の直後（描画の前）に別のボタンへ移ると、描画のあとのフォーカス移動は行われず、移った先に残る。
test('「しまう」の描画を待つ間に別の場所へ移ったら、描画のあとにカードへ戻さない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    await win.evaluate(() => {
      hideResidentPane({ focus: 'auto' });
      document.querySelector('#sidebar-settings > .sidebar-section-header').focus(); // 描画（requestAnimationFrame）の前に、利用者が移った
    });
    await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(win.locator('#sidebar-settings > .sidebar-section-header').first()).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 編集画面を閉じたあと、読み込みを待つ間に別の場所へ移ったら、フォーカスを奪わない
// @check 編集画面を閉じて、定義の読み込みの応答を止めている間に別のボタンへ移ると、応答が届いても移った先のまま。移らなければ歯車ボタンへ戻る。
test('編集画面を閉じたあと、読み込みを待つ間に別の場所へ移っても、読み込みのあとにフォーカスを奪われない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const holdRead = () => win.evaluate(() => {
      const original = window.__originalInvoke || (window.__originalInvoke = window.VKIpc.invoke.bind(window.VKIpc));
      window.__readGate = new Promise(resolve => { window.__openRead = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => {
        if (channel !== 'resident-agents:read') return original(channel, ...args);
        await window.__readGate;
        const result = await original(channel, ...args);
        // 解放のあとの応答に新しい定義名を入れ、読み込みの反映が終わったことをカードの名前で見分けられるようにする。
        return window.__readRename ? { ...result, agents: result.agents.map(agent => ({ ...agent, name: window.__readRename })) } : result;
      };
    });
    const releaseRead = () => win.evaluate(() => { window.VKIpc.invoke = window.__originalInvoke; window.__openRead(); });
    // 移らない: 歯車ボタンへ戻る。
    await win.locator('.resident-agents-settings').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    await holdRead();
    await win.locator('.resident-close').click();
    await expect(win.locator('.resident-modal')).toHaveCount(0);
    await releaseRead();
    await expect(win.locator('.resident-agents-settings')).toBeFocused();
    // 移る: 移った先のまま。
    await win.locator('.resident-agents-settings').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    await holdRead();
    await win.locator('.resident-close').click();
    await expect(win.locator('.resident-modal')).toHaveCount(0);
    await win.locator('#sidebar-settings > .sidebar-section-header').first().focus();
    await win.evaluate(() => { window.__readRename = 'Alpha-2'; });
    await releaseRead();
    // 読み込みの反映が終わるのを、カードに新しい名前が出ることで待つ（反映のあとも、移った先のまま）。
    await expect(card(win, 'a1').locator('.resident-card-name')).toHaveText('Alpha-2');
    await expect(win.locator('#sidebar-settings > .sidebar-section-header').first()).toBeFocused();
  } finally { await closeApp(running); }
});

test = stepsFor('E20');

// @title 実際の確認ダイアログでキャンセルしたあと、フォーカスは停止ボタンへ戻る
// @check 確認を開いたまま状態が入力待ちへ変わり「停止する」を押すと聞き直し、そこでキャンセルすると、停止の要求は出ず、フォーカスは停止ボタンにある。
test('実際の確認ダイアログの聞き直しでキャンセルしたあと、停止の要求は出ず、フォーカスは停止ボタンへ戻る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const toggle = card(win, 'a1').locator('.resident-card-toggle');
    await toggle.click();
    const dialog = win.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    const termId = (await states(win)).find(state => state.id === 'a1').termId;
    await post(running, 'set-status', { termId, waiting: true });
    await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 入力待ち -', { timeout: 15000 });
    await dialog.getByRole('button', { name: '停止する' }).click();
    await expect(dialog).toContainText('確認している間に状態が変わりました。');
    expect((await states(win)).find(state => state.id === 'a1').stopped).not.toBe(true); // 答える前は停止の要求を出さない
    await dialog.getByRole('button', { name: 'キャンセル' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(toggle).toBeFocused();
    expect((await states(win)).find(state => state.id === 'a1').stopped).not.toBe(true);
  } finally { await closeApp(running); }
});

test = stepsFor('E22');

// ---- フォーカスを body に残さない（しまう・編集画面を閉じる） ----
// @title しまう常駐ペインの中の要素にフォーカスがあり、要素が消えても、フォーカスは body に残らない
// @check 「しまう」ボタンにフォーカスがある状態で focus 'none' でしまうと、サイドバーが開いていればカードの本体ボタン、閉じていればメニューボタン（利用者の操作と明示したときだけグリッドの通常ペイン）へ移る。別の場所にあったフォーカスは動かさない。
test('しまう常駐ペインの「しまう」ボタンにいて、フォーカスなしでしまっても、フォーカスは body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const showAndFocusHide = async () => {
      await card(win, 'a1').locator('.resident-card-pane').click();
      await waitShownPaneFocused(win);
      await win.locator('.pane .btn-resident-hide').focus();
    };
    // userInitiated は、利用者がその場で「しまう」などを操作したときだけ true（通常ペインの入力欄を行き先に使える）。既定は false。
    const hideQuietly = async (userInitiated = false) => {
      await win.evaluate(userInitiated => hideResidentPane({ focus: 'none', userInitiated }), userInitiated);
      await expect.poll(() => win.evaluate(() => !!paneFocusMode?.resident)).toBe(false);
      await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    // サイドバーが開いている: カードの本体ボタン。
    await showAndFocusHide();
    await hideQuietly();
    await expect(card(win, 'a1').locator('.resident-card-main')).toBeFocused();
    // 閉じている: 利用者の操作によらないときはメニューボタン（通常ペインの入力欄へは移さない）、利用者の操作のときはグリッドの通常ペイン。
    await showAndFocusHide();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await afterLayout(win);
    await win.locator('.pane .btn-resident-hide').focus();
    await hideQuietly();
    expect(await win.evaluate(() => document.activeElement?.id)).toBe('menu-btn');
    // サイドバーを開き直してカードから表示し、もう一度閉じて、利用者の操作としてしまう。
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await showAndFocusHide();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await afterLayout(win);
    await win.locator('.pane .btn-resident-hide').focus();
    await hideQuietly(true);
    expect(await win.evaluate(() => document.activeElement?.closest('.pane')?.dataset.id === focusedPaneId && !terminals[focusedPaneId].resident)).toBe(true);
    // 別の場所にあったフォーカスは動かさない。
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    await win.locator('#sidebar-settings > .sidebar-section-header').first().focus();
    await hideQuietly();
    await expect(win.locator('#sidebar-settings > .sidebar-section-header').first()).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 編集画面を閉じたとき、戻し先が使えなくても、フォーカスは body に残らない
// @check 編集画面を開いたままサイドバーを閉じ、編集画面を閉じると、フォーカスは body ではなく、グリッドの通常ペインかメニューボタンにある。
test('編集画面を閉じたとき、サイドバーが閉じていて戻し先が使えなくても、フォーカスは body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await win.locator('.resident-agents-settings').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await afterLayout(win);
    await win.locator('.resident-close').click();
    await expect(win.locator('.resident-modal')).toHaveCount(0);
    await expect.poll(() => win.evaluate(() => !!document.activeElement && document.activeElement !== document.body && !document.activeElement.closest('#sidebar'))).toBe(true);
  } finally { await closeApp(running); }
});

// terminal:input の送信を記録する（打った文字がどの端末へ届いたかを確かめる）。
const recordTerminalInput = win => win.evaluate(() => {
  window.__inputs = [];
  const original = window.VKIpc.send.bind(window.VKIpc);
  window.VKIpc.send = (channel, ...args) => { if (channel === 'terminal:input') window.__inputs.push({ termId: args[0], data: args[1] }); return original(channel, ...args); };
});
const inputsFor = (win, termId) => win.evaluate(termId => window.__inputs.filter(i => String(i.termId) === String(termId)).map(i => i.data).join(''), termId);

test = stepsFor('E23');

// @title 入力中に常駐が通常ペインへ戻っても、同じペインに入力が届く
// @check 表示中の常駐ペインで入力しているときに定義の削除の通知が届いても、フォーカスは同じペインに残り、続けて打った文字がそのペインへ届く（サイドバーが開いていても閉じていても）。
for (const sidebarIsOpen of [true, false]) {
  test(`入力中の常駐が通常ペインに戻っても、同じペインへフォーカスが残り、続けて打った文字が届く（サイドバー${sidebarIsOpen ? '開' : '閉'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      await card(win, 'a1').locator('.resident-card-pane').click();
      await expect(win.locator('.pane')).toHaveCount(1);
      await waitShownPaneFocused(win);
      const termId = await residentTermId(win);
      if (!sidebarIsOpen) {
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect.poll(() => sidebarInert(win)).toBe(true);
        await afterLayout(win);
      }
      await win.locator('.pane .xterm-helper-textarea').focus();
      await recordTerminalInput(win);
      await sendDeletionNotices(running, 'a1', termId);
      await expect(win.locator('.pane')).toHaveCount(2);
      const isSamePane = () => win.evaluate(termId => {
        const pane = document.activeElement?.closest('.pane');
        return !!pane && !!document.activeElement.closest('.xterm') && String(terminals[pane.dataset.id]?.termId) === String(termId);
      }, termId);
      await expect.poll(isSamePane).toBe(true);
      await afterLayout(win); // 描画の最後の requestAnimationFrame のあとも動かない
      expect(await isSamePane()).toBe(true);
      await win.keyboard.type('zq');
      await expect.poll(() => inputsFor(win, termId)).toContain('zq');
    } finally { await closeApp(running); }
  });
}

test = stepsFor('E22');

// @title 「しまう」ボタンにいたまま常駐が通常ペインへ戻っても、body に残らない
// @check 「しまう」ボタンにフォーカスがあるときに定義の削除の通知が届くと、フォーカスは body ではなく、カードの本体ボタンかグリッドのペインにある。
test('「しまう」ボタンにフォーカスがあるまま常駐が通常ペインに戻っても、フォーカスは body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    const termId = await residentTermId(win);
    await win.locator('.pane .btn-resident-hide').focus();
    await sendDeletionNotices(running, 'a1', termId);
    await expect(win.locator('.pane')).toHaveCount(2);
    await afterLayout(win);
    expect(await win.evaluate(() => !!document.activeElement && document.activeElement !== document.body)).toBe(true);
  } finally { await closeApp(running); }
});

test = stepsFor('E07');

// @title ブラウザの広く表示へ入るとき、途中でカードや別のペインへフォーカスが移らない
// @check 表示中の常駐の「しまう」ボタンにフォーカスがあるまま広く表示へ入っても、その間にカードの本体ボタンやグリッドのペインへフォーカスが移らない。
test('常駐の表示中にブラウザの広く表示へ入るとき、途中でカードや別のペインへフォーカスが移らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await openBrowser(win);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    await win.locator('.pane .btn-resident-hide').focus();
    await win.evaluate(() => {
      window.__focusins = [];
      document.addEventListener('focusin', e => {
        const el = e.target;
        window.__focusins.push(el.closest?.('.resident-card') ? 'card' : el.closest?.('.pane') ? 'pane' : 'other');
      }, true);
      enterInternalBrowserWide();
    });
    await expect(win.locator('#root')).toHaveClass(/\binternal-browser-wide\b/);
    await afterLayout(win);
    expect(await win.evaluate(() => window.__focusins.filter(kind => kind !== 'other'))).toEqual([]);
  } finally { await closeApp(running); }
});

test = stepsFor('E24');

// @title 停止の確認を開いたままウィンドウを狭めて左サイドバーが閉じても、確認を閉じたあと body に残らない
// @check 確認を開いたまま、アプリ内ブラウザを開いた状態でウィンドウを狭めて左サイドバーを自動で閉じ、キャンセルでも「停止する」でも、フォーカスは body に残らない。
for (const answer of ['キャンセル', '停止する']) {
  test(`停止の確認を開いたままサイドバーが自動で閉じても、「${answer}」のあとフォーカスは body に残らない`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      await setWindowWidth(running, 1500);
      await waitWidth(win, 1500);
      await openBrowser(win);
      await expect.poll(() => win.evaluate(() => sidebarOpen)).toBe(true);
      await card(win, 'a1').locator('.resident-card-toggle').click();
      const dialog = win.getByRole('alertdialog');
      await expect(dialog).toBeVisible();
      await setWindowWidth(running, 900);
      await waitWidth(win, 900);
      await expect.poll(() => sidebarInert(win)).toBe(true);
      await dialog.getByRole('button', { name: answer }).click();
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => win.evaluate(() => !!document.activeElement && document.activeElement !== document.body && !document.activeElement.closest('#sidebar')), { timeout: 5000 }).toBe(true);
      await afterLayout(win);
      expect(await win.evaluate(() => !!document.activeElement && document.activeElement !== document.body)).toBe(true);
    } finally { await closeApp(running); }
  });
}

test = stepsFor('E23');

// @title 通常ペインが0枚から、表示中の常駐が通常のペインとして残ったとき、「しまう」にいたならそのペインの入力欄へは移らない
// @check 通常ペインをすべて格納し、サイドバーを閉じて常駐を表示し、「しまう」ボタンにフォーカスがあるまま定義の削除の通知が届くと（利用者の操作によらない）、フォーカスは通常のペインとして残ったそのペインの入力欄ではなくメニューボタンにあり、続けて打った文字はどの端末へも届かない。
test('通常ペインが0枚の状態から常駐が通常のペインとして残ったとき、「しまう」にいたなら通常ペインの入力欄へ移らず、メニューボタンへ移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await win.evaluate(() => { for (const id of tree.order.slice()) stashPane(id); });
    expect(await win.evaluate(() => tree.order.length)).toBe(0);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    const termId = await residentTermId(win);
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await afterLayout(win);
    await win.locator('.pane .btn-resident-hide').focus();
    await sendDeletionNotices(running, 'a1', termId);
    await expect.poll(() => win.evaluate(termId => Object.values(terminals).some(t => !t.resident && String(t.termId) === String(termId)), termId), { timeout: 5000 }).toBe(true);
    await afterLayout(win);
    expect(await win.evaluate(() => document.activeElement?.id)).toBe('menu-btn');
    await recordTerminalInput(win);
    await win.keyboard.type('zq');
    await afterLayout(win);
    expect(await win.evaluate(() => window.__inputs)).toEqual([]);
  } finally { await closeApp(running); }
});

// フォーカスの移動（focusin）を、どの要素へ入ったか分かる文字列で記録する。
const watchFocusins = win => win.evaluate(() => {
  window.__focusins = [];
  document.addEventListener('focusin', e => {
    const el = e.target;
    const item = el.closest?.('.stash-item');
    window.__focusins.push(el.closest?.('.resident-card') ? 'card'
      : item ? `stash:${item.dataset.id}:${el.className}`
      : el.closest?.('.pane') ? `pane:${el.closest('.pane').dataset.id}`
      : el.closest?.('[data-action="wide"]') ? 'wide' : 'other');
  }, true);
});
const focusinLog = win => win.evaluate(() => window.__focusins.slice());

// 格納した通常ペイン S を1つ作り、常駐を表示する。
async function stashThenShowResident(win) {
  const stashed = await win.evaluate(async () => {
    const id = (await addPane(null, { noClaude: true })).paneId;
    stashPane(id);
    return id;
  });
  await card(win, 'a1').locator('.resident-card-pane').click();
  await waitShownPaneFocused(win);
  return stashed;
}

test = stepsFor('E26');

// @title 常駐の表示中に、格納ペインの「グリッドへ戻す」をキーボードで押しても、フォーカスは1回だけ動く
// @check 常駐の表示中に格納ペインの「グリッドへ戻す」ボタンへフォーカスして Enter を押すと、フォーカスの移動はそのペインへの1回だけで、戻したペインのターミナルに残る。
test('常駐の表示中に格納ペインの「グリッドへ戻す」をキーボードで押すと、フォーカスは戻したペインへ1回だけ動く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const stashed = await stashThenShowResident(win);
    await win.locator(`.stash-item[data-id="${stashed}"] .btn-stash-restore`).focus();
    await watchFocusins(win);
    await win.keyboard.press('Enter');
    await expect.poll(() => win.evaluate(id => document.activeElement?.closest('.pane')?.dataset.id === id, stashed)).toBe(true);
    await afterLayout(win);
    expect(await focusinLog(win)).toEqual([`pane:${stashed}`]);
    expect(await win.evaluate(id => document.activeElement?.closest('.pane')?.dataset.id === id, stashed)).toBe(true);
  } finally { await closeApp(running); }
});

test = stepsFor('E07');

// @title 常駐の表示中にブラウザの「広く表示」をキーボードで押しても、フォーカスは1回だけで、そのボタンに残る
// @check 常駐の表示中に広く表示のボタンへフォーカスして Enter を押すと、フォーカスの移動はそのボタンへの1回以下で、最後もそのボタンにある。
test('常駐の表示中にブラウザの広く表示をキーボードで押すと、フォーカスは広く表示のボタンに残り、ほかへ動かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await openBrowser(win);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    await wideButton(win).focus();
    await watchFocusins(win);
    await win.keyboard.press('Enter');
    await expect(win.locator('#root')).toHaveClass(/\binternal-browser-wide\b/);
    await afterLayout(win);
    expect((await focusinLog(win)).filter(kind => kind !== 'wide')).toEqual([]);
    expect((await focusinLog(win)).length).toBeLessThanOrEqual(1);
    await expect(wideButton(win)).toBeFocused();
  } finally { await closeApp(running); }
});

// 画面に出ているフォーカスの移動を、どこへ入ったか分かる文字列で記録する（常駐のペイン・メニューボタン・カードの停止ボタンを見分ける）。
const watchFocusKinds = win => win.evaluate(() => {
  window.__kinds = [];
  document.addEventListener('focusin', e => {
    const el = e.target;
    const pane = el.closest?.('.pane');
    window.__kinds.push(el.closest?.('.resident-card-toggle') ? 'toggle'
      : el.id === 'menu-btn' ? 'menu'
      : pane ? `${terminals[pane.dataset.id]?.resident ? 'resident' : 'normal'}-pane`
      : 'other');
  }, true);
});
const focusKinds = win => win.evaluate(() => window.__kinds.slice());
const activeKind = win => win.evaluate(() => {
  const el = document.activeElement;
  const pane = el?.closest?.('.pane');
  return !el || el === document.body ? 'body' : el.id === 'menu-btn' ? 'menu' : el.closest('.resident-card-toggle') ? 'toggle' : pane ? `${terminals[pane.dataset.id]?.resident ? 'resident' : 'normal'}-pane` : 'other';

});

// 聞き直しになる状況（確認を開いたまま入力待ちへ変わる）を作り、「停止する」を押して聞き直しの確認を出す。
async function reaskStopConfirm(running, { rebuild = false } = {}) {
  const { win } = running;
  await card(win, 'a1').locator('.resident-card-toggle').click();
  const dialog = win.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  if (rebuild) {
    expect((await win.evaluate(draft => window.VKIpc.invoke('resident-agents:save', draft), residentDefinition('b2', 'Beta'))).ok).toBe(true);
    await expect(card(win, 'b2')).toBeVisible();
  }
  const termId = (await states(win)).find(state => state.id === 'a1').termId;
  await post(running, 'set-status', { termId, waiting: true });
  await expect(card(win, 'a1').locator('.resident-card-status')).toHaveText('- 入力待ち -', { timeout: 15000 });
  await watchFocusKinds(win);
  await dialog.getByRole('button', { name: '停止する' }).click();
  await expect(dialog).toContainText('確認している間に状態が変わりました。');
  return dialog;
}

test = stepsFor('E24');

// @title 停止の確認を聞き直すとき、カードの停止ボタンへ一度も戻らず、最後のキャンセルのあとで1回だけ戻る
// @check 確認を開いたまま入力待ちへ変わり「停止する」を押すと聞き直し、その間フォーカスはカードの停止ボタンへ入らない。キャンセルで閉じると停止ボタンへ1回だけ戻る（一覧が作り直された場合も）。
for (const rebuild of [false, true]) {
  test(`停止の確認の聞き直しの間、カードの停止ボタンへ戻らず、キャンセルのあとで1回だけ戻る（一覧の作り直し${rebuild ? 'あり' : 'なし'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      const dialog = await reaskStopConfirm(running, { rebuild });
      await afterLayout(win);
      expect(await focusKinds(win)).not.toContain('toggle'); // 聞き直す間は、確認の外へ動かさない
      await expect(dialog.getByRole('button', { name: 'キャンセル' })).toBeFocused();
      await dialog.getByRole('button', { name: 'キャンセル' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(card(win, 'a1').locator('.resident-card-toggle')).toBeFocused();
      await afterLayout(win);
      expect((await focusKinds(win)).filter(kind => kind === 'toggle')).toHaveLength(1);
    } finally { await closeApp(running); }
  });
}

// @title 停止の確認を押した時点でフォーカスが停止ボタンに無くても、確認を閉じたあと body に残らない
// @check フォーカスの無い状態から停止の確認を開いてキャンセルすると、フォーカスは body ではなく、カードの停止ボタンにある。
test('フォーカスの無い状態から停止の確認を開いてキャンセルしても、フォーカスは body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await win.evaluate(() => { document.activeElement?.blur(); document.querySelector('.resident-card[data-id="a1"] .resident-card-toggle').click(); });
    const dialog = win.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'キャンセル' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await activeKind(win)).not.toBe('body');
  } finally { await closeApp(running); }
});

const shownPaneHasFocus = win => win.evaluate(() => !!paneFocusMode?.selectedId && document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId);
const focusIsBody = win => win.evaluate(() => !document.activeElement || document.activeElement === document.body);

test = stepsFor('E25');

// @title 常駐への入力中に通常ペインが追加・終了されても、フォーカスは常駐の入力欄に残り、打った文字が届く
// @check 常駐を表示して入力中に、自動化（API）で通常ペインを追加する（格納される）・格納中の通常ペインを終了すると、フォーカスは常駐のペインの入力欄に残り、続けて打った文字が常駐のペインへ届く。
for (const sidebarIsOpen of [true, false]) {
  test(`常駐への入力中に通常ペインが追加・終了されても、フォーカスは常駐の入力欄に残り、続けて打った文字が届く（サイドバー${sidebarIsOpen ? '開' : '閉'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      await card(win, 'a1').locator('.resident-card-pane').click();
      await waitShownPaneFocused(win);
      const termId = await residentTermId(win);
      await recordTerminalInput(win);
      if (!sidebarIsOpen) {
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect.poll(() => sidebarInert(win)).toBe(true);
        await afterLayout(win);
        await waitShownPaneFocused(win);
      }
      // 追加: グリッドには置かれず格納される。
      const added = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
      expect(await win.evaluate(id => tree.stashOrder.includes(id) && !tree.order.includes(id), added)).toBe(true);
      await afterLayout(win);
      expect(await shownPaneHasFocus(win)).toBe(true);
      await win.keyboard.type('zq');
      await expect.poll(() => inputsFor(win, termId)).toContain('zq');
      // 終了: 格納中の通常ペインを閉じる。
      await win.evaluate(id => closePane(id, { force: true, skipConfirm: true }), added);
      await expect.poll(() => win.evaluate(id => !terminals[id], added)).toBe(true);
      await afterLayout(win);
      expect(await shownPaneHasFocus(win)).toBe(true);
      await win.keyboard.type('xy');
      await expect.poll(() => inputsFor(win, termId)).toContain('zqxy');
    } finally { await closeApp(running); }
  });
}

// @title フォーカスが元から無いとき、通常ペインの追加・終了ではフォーカスを動かさない
// @check 常駐の表示中にフォーカスをどこにも置かない状態で通常ペインを追加・終了しても、フォーカスは body のままで、どこへも移らない。
test('フォーカスが元から無いときは、通常ペインの追加・終了でもフォーカスを動かさない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    await win.evaluate(() => document.activeElement?.blur());
    await watchFocusins(win);
    const added = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await afterLayout(win);
    expect(await win.evaluate(() => document.activeElement === document.body)).toBe(true);
    expect(await focusinLog(win)).toEqual([]);
    await win.evaluate(id => closePane(id, { force: true, skipConfirm: true }), added);
    await expect.poll(() => win.evaluate(id => !terminals[id], added)).toBe(true);
    await afterLayout(win);
    expect(await win.evaluate(() => document.activeElement === document.body)).toBe(true);
    expect(await focusinLog(win)).toEqual([]);
  } finally { await closeApp(running); }
});

test = stepsFor('E26');

// @title 格納項目の「上へ移動」「下へ移動」をキーボードで押しても、フォーカスは body に残らない
// @check 常駐の表示中に格納項目の「下へ移動」にフォーカスして Enter を押すと、動いたあとも同じボタンにある。端に着いてボタンが無効になったときは、同じ項目の「ターミナルを表示」にある。「上へ移動」も同じ。
test('格納項目の上下の移動をキーボードで押しても、フォーカスは同じボタン（端では「ターミナルを表示」）に残る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const ids = await win.evaluate(async () => {
      const made = [];
      for (let i = 0; i < 3; i += 1) { const id = (await addPane(null, { noClaude: true })).paneId; stashPane(id); made.push(id); }
      return made;
    });
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    const [first] = ids;
    const count = await win.evaluate(() => tree.stashOrder.length); // 常駐の表示で格納された元のペインも含む
    expect(count).toBeGreaterThanOrEqual(4);
    const indexOfFirst = () => win.evaluate(id => tree.stashOrder.indexOf(id), first);
    const focusedIs = (cls) => win.evaluate(([id, cls]) => document.activeElement?.closest('.stash-item')?.dataset.id === id && document.activeElement.classList.contains(cls), [first, cls]);
    // 下へ: 末尾の1つ手前までは同じ「下へ移動」に残り、末尾に着いて無効になったら「ターミナルを表示」へ移る。
    await win.locator(`.stash-item[data-id="${first}"] .btn-stash-down`).focus();
    for (let index = 1; index < count; index += 1) {
      await win.keyboard.press('Enter');
      await expect.poll(indexOfFirst).toBe(index);
      await afterLayout(win);
      expect(await focusedIs(index === count - 1 ? 'btn-stash-toggle' : 'btn-stash-down')).toBe(true);
    }
    // 上へ: 先頭の1つ手前までは同じ「上へ移動」に残り、先頭に着いて無効になったら「ターミナルを表示」へ移る。
    await win.locator(`.stash-item[data-id="${first}"] .btn-stash-up`).focus();
    for (let index = count - 2; index >= 0; index -= 1) {
      await win.keyboard.press('Enter');
      await expect.poll(indexOfFirst).toBe(index);
      await afterLayout(win);
      expect(await focusedIs(index === 0 ? 'btn-stash-toggle' : 'btn-stash-up')).toBe(true);
    }
  } finally { await closeApp(running); }
});

// @title 通常ペインの終了後に、フォーカスが body に残らない
// @check 通常ペインが2つあり、一方のヘッダーの閉じるボタンにフォーカスして Enter で閉じると、フォーカスは残ったペインか、画面に出ているボタンにあり、body に残らない。
test('通常ペインを閉じるボタンのキーボード操作で閉じても、フォーカスは body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const target = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await expect(win.locator(`.pane[data-id="${target}"]`)).toBeVisible();
    await waitAddedPaneFocused(win, target);
    await win.locator(`.pane[data-id="${target}"] .btn-close`).focus();
    await win.keyboard.press('Enter');
    await expect.poll(() => win.evaluate(id => !terminals[id], target)).toBe(true);
    await afterLayout(win);
    expect(await focusIsBody(win)).toBe(false);
  } finally { await closeApp(running); }
});

test = stepsFor('E27');

// @title サイドバーを開く間に別の場所へフォーカスを移したら、開き終わっても奪わない
// @check サイドバーを開く操作の直後に常駐のペインへフォーカスを移すと、開き終わったあとも、フォーカスは常駐のペインにある（動きを減らす設定でも同じ）。移さなければ、先頭の項目へ移る。
for (const reduced of [false, true]) {
  test(`サイドバーを開く間に別の場所へ移ったら奪わず、移さなければ先頭の項目へ移る（${reduced ? '動きを減らす' : '通常'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      if (reduced) await win.emulateMedia({ reducedMotion: 'reduce' });
      await card(win, 'a1').locator('.resident-card-pane').click();
      await waitShownPaneFocused(win);
      await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
      await expect.poll(() => sidebarInert(win)).toBe(true);
      await afterLayout(win);
      // メニューボタンで開く操作の直後（開き終わる前）に、利用者がペインへフォーカスを移す。
      await win.evaluate(() => { document.getElementById('menu-btn').focus(); setSidebarOpen(true); focusPane(paneFocusMode.selectedId); });
      await afterLayout(win);
      expect(await shownPaneHasFocus(win)).toBe(true);
      // 移さなければ、先頭の項目へ移る（メニューボタンで開く、ふだんの動き）。
      await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
      await expect.poll(() => sidebarInert(win)).toBe(true);
      await afterLayout(win);
      await win.locator('#menu-btn').click();
      await expect.poll(() => win.evaluate(() => !!document.activeElement?.closest('#sidebar-menu'))).toBe(true);
      // フォーカスが失われているときも、先頭の項目へ移る。
      await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
      await expect.poll(() => sidebarInert(win)).toBe(true);
      await afterLayout(win);
      await win.evaluate(() => { document.activeElement?.blur(); setSidebarOpen(true); });
      await expect.poll(() => win.evaluate(() => !!document.activeElement?.closest('#sidebar-menu'))).toBe(true);
    } finally { await closeApp(running); }
  });
}

// フォーカスが body にあるか、閉じたペイン以外のターミナルの入力欄にあるか。続けて打った文字が届いたペインの数も数える。
const typedReaches = async (win, termIds) => {
  await win.keyboard.type('qz');
  await afterLayout(win);
  const reached = [];
  for (const id of termIds) if ((await inputsFor(win, id)).includes('qz')) reached.push(id);
  return reached;
};

const focusIsLost = win => win.evaluate(() => !document.activeElement || document.activeElement === document.body);

test = stepsFor('E28');

// @title 入力中のペインが閉じたとき、別のペインへ入力先を移さない
// @check 2枚のペインの一方で入力中に、そのペインが終了しても、フォーカスはもう一方のペインへ移らず、続けて打った文字はどのペインにも届かない。
test('入力中のペインが閉じても、もう一方のペインへ入力先を移さず、続けて打った文字は届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const { closing, other } = await win.evaluate(async () => {
      const closing = (await addPane(null, { noClaude: true })).paneId;
      return { closing, other: tree.order.find(id => id !== closing && !terminals[id].resident) };
    });
    const otherTermId = await win.evaluate(id => terminals[id].termId, other);
    await expect.poll(() => win.evaluate(id => !!document.querySelector(`.pane[data-id="${id}"] .xterm-helper-textarea`), closing)).toBe(true);
    await afterLayout(win);
    await win.locator(`.pane[data-id="${closing}"] .xterm-helper-textarea`).focus();
    await recordTerminalInput(win);
    await win.evaluate(id => closePane(id, { force: true }), closing);
    await expect.poll(() => win.evaluate(id => !terminals[id], closing)).toBe(true);
    await afterLayout(win);
    expect(await win.evaluate(id => document.activeElement?.closest('.pane')?.dataset.id === id, other)).toBe(false);
    expect(await typedReaches(win, [otherTermId])).toEqual([]);
  } finally { await closeApp(running); }
});

// @title 格納項目に開いたターミナルで入力中に、そのペインが閉じても、常駐の入力欄へ入力先を移さない
// @check 常駐の表示中に、格納項目に開いたターミナルで入力しているときそのペインが終了しても、フォーカスは常駐のペインへ移らず、続けて打った文字は常駐のペインへ届かない。
test('格納項目のターミナルで入力中のペインが閉じても、常駐の表示中でも入力先を移さない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const stashed = await stashThenShowResident(win);
    const residentTermId2 = await residentTermId(win);
    await win.evaluate(id => toggleStashXterm(id), stashed);
    await expect.poll(() => win.evaluate(id => document.activeElement?.closest('.stash-item')?.dataset.id === id, stashed)).toBe(true);
    await recordTerminalInput(win);
    await win.evaluate(id => closePane(id, { force: true }), stashed);
    await expect.poll(() => win.evaluate(id => !terminals[id], stashed)).toBe(true);
    await afterLayout(win);
    expect(await shownPaneHasFocus(win)).toBe(false);
    expect(await typedReaches(win, [residentTermId2])).toEqual([]);
  } finally { await closeApp(running); }
});

test = stepsFor('E25');

// @title 常駐への入力中に別の通常ペインが閉じても、常駐の入力欄に残る
// @check 常駐を表示して入力中に、グリッドに無い通常ペインが終了しても、フォーカスは常駐のペインにあり、続けて打った文字が常駐のペインへ届く。
test('常駐への入力中に別の通常ペインが閉じても、常駐の入力欄に残り、続けて打った文字が届く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-pane').click();
    await waitShownPaneFocused(win);
    const termId = await residentTermId(win);
    const stashed = await win.evaluate(() => tree.stashOrder.find(id => !terminals[id].resident));
    await recordTerminalInput(win);
    await win.evaluate(id => closePane(id, { force: true }), stashed);
    await expect.poll(() => win.evaluate(id => !terminals[id], stashed)).toBe(true);
    await afterLayout(win);
    expect(await shownPaneHasFocus(win)).toBe(true);
    expect(await typedReaches(win, [termId])).toEqual([termId]);
  } finally { await closeApp(running); }
});

test = stepsFor('E24');

// ---- 第19回・レビューの差し戻し（A112 の残り / A116 / A117） ----
// @title 表示中の常駐の停止が完了するまで、サイドバーは外れず、操作ボタンへフォーカスが入り直さない
// @check 表示中の常駐の停止を確定してから「再開」に変わるまで、同じ操作ボタンへの focusin が増えず、サイドバーの要素は #root から外れずフォーカスもそのまま。
test('表示中の常駐の停止を確定してから「再開」に変わるまで、操作ボタンへの focusin は増えず、サイドバーも外れない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-pane').click();
    await expect(alpha.locator('.resident-card-status')).toHaveText('- 待機中 -', { timeout: 15000 });
    await waitShownPaneFocused(win);
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.__gate = new Promise(resolve => { window.__openGate = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => { if (channel === 'resident-agents:stop') await window.__gate; return original(channel, ...args); };
    });
    await confirmStopOnCard(win, alpha);
    const toggle = alpha.locator('.resident-card-toggle');
    await expect(toggle).toBeFocused(); // 確認を閉じたときに戻る1回は、ここまでに済んでいる。
    await win.evaluate(() => {
      const sidebar = document.getElementById('sidebar');
      window.__toggleFocusins = 0;
      window.__sidebarRemoved = 0;
      window.__sidebarNode = sidebar;
      document.addEventListener('focusin', event => { if (event.target.closest?.('.resident-card-toggle')) window.__toggleFocusins++; }, true);
      new MutationObserver(records => { for (const record of records) for (const node of record.removedNodes) if (node === sidebar) window.__sidebarRemoved++; }).observe(document.getElementById('root'), { childList: true });
      window.__openGate();
    });
    await expect(toggle).toHaveAttribute('aria-label', 'Alphaを再開');
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.resident)).toBe(false);
    await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await win.evaluate(() => window.__toggleFocusins)).toBe(0);
    expect(await win.evaluate(() => window.__sidebarRemoved)).toBe(0);
    expect(await win.evaluate(() => document.getElementById('sidebar') === window.__sidebarNode)).toBe(true);
    await expect(toggle).toBeFocused();
  } finally { await closeApp(running); }
});

test = stepsFor('E29');

for (const sidebarIsOpen of [true, false]) {
  for (const reason of ['予期しない終了', '停止の完了']) {
    test(`常駐で入力中に${reason}になっても、フォーカスは通常のペインやカードへ移らない（サイドバー${sidebarIsOpen ? '開' : '閉'}）`, async () => {
      const running = await launch([residentDefinition('a1', 'Alpha')]);
      const { win } = running;
      try {
        await waitResidentsRunning(running, 1);
        await card(win, 'a1').locator('.resident-card-pane').click();
        await waitShownPaneFocused(win);
        const normal = await win.evaluate(() => Object.keys(terminals).find(id => !terminals[id].resident));
        const normalTermId = await win.evaluate(id => terminals[id].termId, normal);
        if (!sidebarIsOpen) {
          await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
          await expect.poll(() => sidebarInert(win)).toBe(true);
          await afterLayout(win);
        }
        await win.locator('.pane .xterm-helper-textarea').focus();
        await recordTerminalInput(win);
        if (reason === '停止の完了') {
          await ipc(win, 'stop', 'a1');
          await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(0);
        } else {
          // 予期しない終了は復旧で表示が戻りうるため、枚数ではなく元のペインが消えたことを待つ。
          await killShownResident(win);
        }
        await afterLayout(win);
        // 予期しない終了は自動復旧で新しい常駐ペインへ移ることがある。通常のペインやカードへ移っていないことを確かめる（停止の完了は復旧しないので、body のまま）。
        expect(await win.evaluate(normal => { const el = document.activeElement; return !!el && (!!el.closest(`.pane[data-id="${normal}"], .stash-item[data-id="${normal}"], .resident-card`)); }, normal)).toBe(false);
        if (reason === '停止の完了') expect(await focusIsLost(win)).toBe(true);
        await win.keyboard.type('zq');
        await afterLayout(win);
        expect(await inputsFor(win, normalTermId)).toBe('');
      } finally { await closeApp(running); }
    });
  }
}

// 主プロセス側の応答だけを、解放されるまで止める（処理そのものは実行する）。
async function gateOperationReply(running, action) {
  await running.app.evaluate(({ ipcMain }, channel) => {
    const original = ipcMain._invokeHandlers.get(channel);
    const gate = new Promise(resolve => { globalThis.__release ||= {}; globalThis.__release[channel] = resolve; });
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => { const result = await original(...args); await gate; return result; });
  }, `resident-agents:${action}`);
}
const releaseOperationReply = (running, action) => running.app.evaluate((_, channel) => globalThis.__release?.[channel]?.(), `resident-agents:${action}`);

async function startOperationWithShownPane(running, operation) {
  const { win } = running;
  await waitResidentsRunning(running, 1);
  if (operation === 'resume') {
    await ipc(win, 'stop', 'a1');
    await expect(card(win, 'a1').locator('.resident-card-toggle')).toHaveText('再開');
    await gateOperationReply(running, 'resume');
    await card(win, 'a1').locator('.resident-card-toggle').click();
    await expect(card(win, 'a1').locator('.resident-card-toggle')).toHaveText('再開しています…');
    await expect(card(win, 'a1').locator('.resident-card-pane')).toHaveAttribute('aria-disabled', 'false', { timeout: 20000 });
  } else {
    await card(win, 'a1').locator('.resident-card-pane').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await gateOperationReply(running, 'stop');
    await confirmStopOnCard(win, card(win, 'a1'));
    await expect(card(win, 'a1').locator('.resident-card-toggle')).toHaveText('停止しています…');
    return;
  }
  await card(win, 'a1').locator('.resident-card-pane').click();
  await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
}

test = stepsFor('E30');

for (const typing of [false, true]) {
  // @title 再開の応答待ちの間に表示中のペインが終了しても、復旧した新しいペインを表示する（A127）
  // @check 再開の応答待ちの間にカードから開いたペインが予期せず終了したら、15秒以内にできた新しいペインを自動で表示し、入力中だったときだけ入力欄を引き継ぐ。
  test(`再開の応答待ちの間にペインが予期せず終了しても、新しいペインを表示する（入力${typing ? '中' : 'していない'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await startOperationWithShownPane(running, 'resume');
      await waitShownPaneFocused(win);
      // 起動の直後（CLI の生存確認の前）の終了は起動の失敗として扱われ、復旧の時期が変わるため、確認が済んでから終了させる。
      await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
      const oldTermId = await win.evaluate(() => terminals[paneFocusMode.selectedId].termId);
      if (typing) await win.locator('.pane .xterm-helper-textarea').focus();
      else await win.evaluate(() => document.querySelector('.btn-resident-hide')?.focus());
      await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'kill-shell'), oldTermId);
      await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.termId, { timeout: 60000 }).not.toBe(oldTermId);
      // 応答はまだ止めたまま。新しいペインが自動で表示される。
      await expect.poll(() => win.evaluate(old => !!paneFocusMode?.resident && terminals[paneFocusMode.selectedId].termId !== old, oldTermId), { timeout: 20000 }).toBe(true);
      if (typing) {
        await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId && document.activeElement.classList.contains('xterm-helper-textarea'))).toBe(true);
      } else {
        expect(await win.evaluate(() => !!document.activeElement?.closest('.pane') && document.activeElement.classList.contains('xterm-helper-textarea'))).toBe(false);
      }
    } finally { await releaseOperationReply(running, 'resume').catch(() => {}); await closeApp(running); }
  });
}

// ---- A128: 予期しない終了の復旧で、通常のペインが格納されても、フォーカスを body に残さない ----
for (const layout of ['サイドバーを閉じている', '常駐と格納のグループを折りたたんでいる']) {
  // @title 「しまう」にいたとき、復旧で通常のペインが格納されても、フォーカスは body に残らない（A128）
  // @check 常駐ペインの「しまう」にフォーカスがある状態でペインが予期せず終了し復旧しても、フォーカスは body に残らず、利用者の次の入力の行き先がある。
  test(`「しまう」にいる間に予期せず終了して復旧しても、フォーカスは body に残らない（${layout}）`, async () => {
    // グループの折りたたみは localStorage へ保存されるため、専用プロファイル（一時フォルダ内）で起動し、開発用アプリと共有の保存先を書き換えない。
    const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
    const { win } = running;
    try {
      await expectIsolatedProfile(running);
      await waitResidentsRunning(running, 1);
      await card(win, 'a1').locator('.resident-card-pane').click();
      await waitShownPaneFocused(win);
      await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
      if (layout === 'サイドバーを閉じている') {
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect.poll(() => sidebarInert(win)).toBe(true);
        await afterLayout(win);
      } else {
        for (const id of ['resident-agents', 'pane-stash']) {
          if (await win.locator(`#${id}:not(.collapsed) .sidebar-section-toggle`).count()) await win.locator(`#${id}:not(.collapsed) .sidebar-section-toggle`).click();
          await expect(win.locator(`#${id}.collapsed`)).toHaveCount(1);
        }
      }
      await win.evaluate(() => document.querySelector('.btn-resident-hide')?.focus());
      const old = await win.evaluate(() => terminals[paneFocusMode.selectedId].termId);
      await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'kill-shell'), old);
      await expect.poll(() => win.evaluate(old => !!paneFocusMode?.resident && terminals[paneFocusMode.selectedId].termId !== old, old), { timeout: 70000 }).toBe(true);
      await afterLayout(win);
      expect(await focusIsLost(win)).toBe(false);
    } finally {
      await closeApp(running);
    }
  });
}

// 終了から復旧までの間に通常のペインを足して入力欄へフォーカスを入れ、復旧でそのペインが格納一覧へ移って戻せなくなる状況を作る。
// 復旧した新しい常駐ペインの表示（引き継ぎの待ちの消費）を止める。通知が届いたら内容を控え、release で改めて処理する。
// 控えている間も引き継ぎの15秒の期限が進むと、負荷が高いときに期限切れで表示されず誤って落ちるため、
// 期限の判定に渡す時刻は、控え始めた時刻に固定する（控えを外したあとの処理も同じ時刻で判定する）。
// 保留するのは、対象の常駐（agentId）の通知だけ。別の常駐の通知は、時刻だけ固定して元の take へ渡す。
const holdRecoveredPaneNotice = (win, oldTermId, agentId) => win.evaluate(({ oldTermId, agentId }) => {
  const original = residentHandoff.take.bind(residentHandoff);
  const frozenNow = Date.now();
  window.__heldRecovery = null;
  window.__holdingRecovery = true;
  window.__holdingAgentId = agentId;
  residentHandoff.take = args => {
    // 今回の呼び出しが保留の条件（保留中・対象の常駐・新しい termId）を満たすときだけ控えて null を返す。それ以外は、時刻を固定したまま元の take へ渡す。
    if (window.__holdingRecovery && String(args?.id) === String(agentId) && args?.next?.termId != null && String(args.next.termId) !== String(oldTermId)) {
      window.__heldRecovery = { id: args.id, next: args.next };
      return null;
    }
    return original({ ...args, now: frozenNow });
  };
  window.__releaseTake = () => { residentHandoff.take = original; };
}, { oldTermId, agentId });
// 保留した復旧の通知を流す（通知が届くまで待つ）。流し終わるまで時刻の固定を保ち、終わったら元の take へ戻す。
async function releaseRecoveredPaneNotice(win) {
  await expect.poll(() => win.evaluate(() => !!window.__heldRecovery), { timeout: 70000 }).toBe(true);
  await win.evaluate(() => {
    const held = window.__heldRecovery;
    window.__holdingRecovery = false;
    try {
      if (String(held.id) !== String(window.__holdingAgentId)) throw new Error(`保留した通知が対象の常駐ではありません: ${held.id}`);
      handleResidentAgentState({ id: held.id, previous: null, next: held.next });
    } finally {
      window.__releaseTake();
      window.__heldRecovery = null;
    }
  });
}
const A133_LAYOUTS = [
  { name: '常駐グループだけ展開（格納グループは折りたたみ）', collapse: ['pane-stash'], sidebarOpen: true, destination: 'card' },
  { name: '常駐と格納の両グループを折りたたみ', collapse: ['resident-agents', 'pane-stash'], sidebarOpen: true, destination: 'menu' },
  { name: 'サイドバーを閉じている', collapse: [], sidebarOpen: false, destination: 'menu' },
];

for (const layout of A133_LAYOUTS) {
  // @title 復旧でフォーカスが失われたら、見えている常駐のカードの本体ボタンへ移す（A133）
  // @check 通常ペインの入力欄にいる間に常駐が復旧し、そのペインが折りたたまれた格納一覧へ移っても、常駐のカードが見えていればカードの本体ボタンへ、見えていなければメニューボタンへフォーカスが移り、続けて打った文字はどのペインにも届かない。
  test(`復旧でフォーカスが失われたときの行き先（${layout.name}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
    const { win } = running;
    try {
      await expectIsolatedProfile(running);
      await waitResidentsRunning(running, 1);
      await card(win, 'a1').locator('.resident-card-pane').click();
      await waitShownPaneFocused(win);
      await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
      for (const id of layout.collapse) {
        if (await win.locator(`#${id}:not(.collapsed) .sidebar-section-toggle`).count()) await win.locator(`#${id}:not(.collapsed) .sidebar-section-toggle`).click();
        await expect(win.locator(`#${id}.collapsed`)).toHaveCount(1);
      }
      if (!layout.sidebarOpen) {
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect.poll(() => sidebarInert(win)).toBe(true);
        await afterLayout(win);
      }
      await win.evaluate(() => document.querySelector('.btn-resident-hide')?.focus());
      const old = await win.evaluate(() => terminals[paneFocusMode.selectedId].termId);
      // 新しい常駐ペインの通知（表示の引き継ぎ）をテスト側で止める。通常ペインが入力できる状態になる前に、復旧が表示を始めないように。
      await holdRecoveredPaneNotice(win, old, 'a1');
      await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'kill-shell'), old);
      await waitPaneGone(win, old);
      // 復旧までの間に通常のペインを足し、その入力欄にフォーカスを置く（復旧でこのペインが格納一覧へ移る）。
      const added = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
      await win.evaluate(id => document.querySelector(`.pane[data-id="${id}"] .xterm-helper-textarea`)?.focus(), added);
      await expect.poll(() => win.evaluate(id => document.activeElement?.closest('.pane')?.dataset.id === id && document.activeElement.classList.contains('xterm-helper-textarea'), added)).toBe(true);
      await recordTerminalInput(win);
      await expect.poll(() => win.evaluate(() => !!window.__heldRecovery), { timeout: 70000 }).toBe(true);
      await releaseRecoveredPaneNotice(win);
      await expect.poll(() => win.evaluate(old => !!paneFocusMode?.resident && terminals[paneFocusMode.selectedId].termId !== old, old), { timeout: 20000 }).toBe(true);
      await afterLayout(win);
      const where = await win.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return 'body';
        if (el.classList.contains('resident-card-main') && el.closest('.resident-card')?.dataset.id === 'a1') return 'card';
        if (el.id === 'menu-btn') return 'menu';
        return `other:${el.tagName}.${el.className}`;
      });
      expect(where).toBe(layout.destination);
      // 記録を空にしてから打ち、どの端末へも1件も送られていないことを確かめる。
      await win.evaluate(() => { window.__inputs = []; });
      await win.keyboard.type('zq');
      await afterLayout(win);
      expect(await win.evaluate(() => window.__inputs)).toEqual([]);
    } finally { await closeApp(running); }
  });
}

// 押し続けは CDP の Input.dispatchKeyEvent（autoRepeat: true）で作る。renderer では event.repeat が true の keydown になる。
const KEY_PARAMS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
};
async function holdKey(win, key, { repeats = 6 } = {}) {
  const cdp = await win.context().newCDPSession(win);
  try {
    const params = KEY_PARAMS[key];
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
    // 押し始めの操作で動くフォーカスが落ち着いてから、押し続けの繰り返しを送る。
    await afterLayout(win);
    for (let i = 0; i < repeats; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...params });
      await afterLayout(win);
    }
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: params.key, code: params.code, windowsVirtualKeyCode: params.windowsVirtualKeyCode });
    await afterLayout(win);
  } finally { await cdp.detach().catch(() => {}); }
}
const allInputs = win => win.evaluate(() => (window.__inputs || []).map(i => i.data).join(''));

// 常駐を表示し、通常のペイン（格納される）を1つ足し、左サイドバーを開いた状態にする。戻り値は格納された通常ペインの ID。
async function showResidentWithStashedPane(running) {
  const { win } = running;
  await waitResidentsRunning(running, 1);
  const added = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
  await card(win, 'a1').locator('.resident-card-pane').click();
  await waitShownPaneFocused(win);
  await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
  await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
  await expect(win.locator(`.stash-item[data-id="${added}"] .btn-close`)).toBeVisible();
  await recordTerminalInput(win);
  await afterLayout(win);
  return added;
}

test = stepsFor('E31');

for (const confirmClose of ['never', 'always']) {
  // @title 常駐の表示中に、格納した通常ペインの「閉じる」を Enter で押し続けても、常駐の端末へ届かない（A135）
  // @check 常駐を表示してサイドバーを開いたまま、格納した通常ペインの「閉じる」（確認なし・確認ダイアログの確定）を Enter で押し続けても、常駐を含むどの端末へも1文字も送られず、カードが押されて表示が変わることもない。
  test(`常駐の表示中に格納ペインの「閉じる」を Enter で押し続けても、端末へ届かない（確認${confirmClose === 'never' ? 'なし' : 'あり'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')], { config: { confirmClose } });
    const { win } = running;
    try {
      const added = await showResidentWithStashedPane(running);
      const shown = await win.evaluate(() => paneFocusMode.selectedId);
      const closeButton = win.locator(`.stash-item[data-id="${added}"] .btn-close`);
      await closeButton.focus();
      await holdKey(win, 'Enter');
      if (confirmClose === 'always') {
        // 押し続けで確認の「キャンセル」が押されて消えることも、確定されることもない。確定は、確認の「閉じる」を押し続けて確かめる。
        await expect(win.getByRole('alertdialog')).toHaveCount(1);
        await expect(win.locator(`.stash-item[data-id="${added}"]`)).toHaveCount(1);
        await win.locator('.confirm-close-pane').focus();
        await holdKey(win, 'Enter');
      }
      await expect(win.locator(`.stash-item[data-id="${added}"]`)).toHaveCount(0);
      expect(await allInputs(win)).toBe('');
      expect(await win.evaluate(() => [paneFocusMode?.resident === true, paneFocusMode?.selectedId])).toEqual([true, shown]);
    } finally { await closeApp(running); }
  });
}

// @title 常駐の表示中に、格納項目のボタンにいる間にそのペインが自然に終了しても、次の Enter が常駐へ届かない（A135）
// @check 常駐を表示して格納項目のボタンにフォーカスがあるときにそのペインが終了すると、フォーカスは常駐のカードの本体ボタン（見えていなければメニューボタン）へ移り、そのあと押した Enter は常駐の端末へ届かない。
test('格納項目のボタンにいる間にそのペインが自然に終了しても、フォーカスは常駐の入力欄へ移らず、次の Enter が届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    const added = await showResidentWithStashedPane(running);
    await win.locator(`.stash-item[data-id="${added}"] .btn-stash-restore`).focus();
    await win.evaluate(id => window.VKIpc.send('terminal:input', terminals[id].termId, 'exit\r'), added);
    await expect(win.locator(`.stash-item[data-id="${added}"]`)).toHaveCount(0, { timeout: 20000 });
    await afterLayout(win);
    const where = await win.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return 'body';
      if (el.classList.contains('resident-card-main') && el.closest('.resident-card')?.dataset.id === 'a1') return 'card';
      if (el.id === 'menu-btn') return 'menu';
      return `other:${el.tagName}.${el.className}`;
    });
    expect(['card', 'menu']).toContain(where);
    await win.evaluate(() => { window.__inputs = []; });
    await win.keyboard.press('Enter');
    await afterLayout(win);
    expect(await allInputs(win)).toBe('');
  } finally { await closeApp(running); }
});

// @title 常駐を表示していないとき、グリッドのペインの「閉じる」を Enter で押し続けても、残ったペインの端末へ届かない（A135）
// @check グリッドの通常ペインの「閉じる」を Enter で押し続けても、残ったペインを含むどの端末へも1文字も送られない。
test('グリッドのペインの「閉じる」を Enter で押し続けても、残ったペインの端末へ届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const added = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await expect(win.locator(`.pane[data-id="${added}"] .btn-close`)).toBeVisible();
    await waitAddedPaneFocused(win, added);
    await recordTerminalInput(win);
    await win.locator(`.pane[data-id="${added}"] .btn-close`).focus();
    await holdKey(win, 'Enter');
    await expect(win.locator(`.pane[data-id="${added}"]`)).toHaveCount(0);
    expect(await allInputs(win)).toBe('');
  } finally { await closeApp(running); }
});

withApp('E32', () => launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true }), async running => {
  const { win } = running;
  await showResidentWithStashedPane(running);
  // @title ターミナルの入力欄で Enter を押し続けたときは、繰り返しがそのまま届く（A135）
  // @check 常駐のターミナルの入力欄で Enter を押し続けると、繰り返しの分も端末へ届く（押し始めが入力欄なら遮らない）。
  await playwright.step('ターミナルの入力欄で Enter を押し続けたときは、繰り返しが今までどおり届く', async () => {
    await win.evaluate(() => { window.__repeats = 0; window.addEventListener('keydown', e => { if (e.repeat && e.key === 'Enter') window.__repeats += 1; }, true); });
    await win.locator('.pane .xterm-helper-textarea').focus();
    await win.evaluate(() => { window.__inputs = []; });
    await holdKey(win, 'Enter', { repeats: 6 });
    expect(await win.evaluate(() => window.__repeats)).toBe(6);
    expect((await allInputs(win)).length).toBeGreaterThanOrEqual(7);
  });
  // @title 「しまう」を Enter で押し続けても、常駐が再び表示されず、どの端末へも届かない（A135）
  // @check 表示中の常駐の「しまう」を Enter で押し続けると、しまわれたまま（カードの本体ボタンが押されて再表示されない）で、どの端末へも1文字も送られない。
  await playwright.step('「しまう」を Enter で押し続けても、常駐が再び表示されず、端末へ届かない', async () => {
    await win.evaluate(() => { window.__inputs = []; });
    await win.locator('.btn-resident-hide').focus();
    await holdKey(win, 'Enter');
    expect(await shownResidentCount(win)).toBe(0);
    expect(await allInputs(win)).toBe('');
  });
});

test = stepsFor('E32');

// @title Space を押し始めたボタンと別のボタンの上で離しても、離した側のボタンは押されない（A135）
// @check Space を押し始めてからフォーカスが別のボタンへ移り、そこで離しても、どちらのボタンも押されない（ブラウザの標準の動き。押しっぱなしの決まりでは足していない）。
test('Space を押し始めたボタンと別のボタンの上で離しても、離した側のボタンは押されない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await win.evaluate(() => {
      window.__clicks = [];
      for (const id of ['hold-a', 'hold-b']) {
        const button = document.createElement('button');
        button.id = id; button.type = 'button'; button.textContent = id;
        button.style.cssText = 'position:fixed;top:0;left:0;z-index:99999';
        button.addEventListener('click', () => window.__clicks.push(id));
        document.body.appendChild(button);
      }
      document.getElementById('hold-a').focus();
    });
    const cdp = await win.context().newCDPSession(win);
    const params = KEY_PARAMS[' '];
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
    await win.evaluate(() => document.getElementById('hold-b').focus());
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: params.key, code: params.code, windowsVirtualKeyCode: params.windowsVirtualKeyCode });
    await cdp.detach();
    await afterLayout(win);
    expect(await win.evaluate(() => window.__clicks)).toEqual([]);
  } finally { await closeApp(running); }
});

const focusWhere = win => win.evaluate(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return 'body';
  if (el.classList.contains('resident-card-main') && el.closest('.resident-card')?.dataset.id === 'a1') return 'card';
  if (el.id === 'menu-btn') return 'menu';
  return `other:${el.tagName}.${el.className}`;
});

withApp('E33', () => launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true }), async running => {
  const { win } = running;
  const added = await showResidentWithStashedPane(running);
  // @title ターミナルの入力欄で Escape を押し続けたときは、今までどおり届く（A135 追補）
  // @check 常駐のターミナルの入力欄で Escape を押し続けると、繰り返しの分も ESC が端末へ届く。
  await playwright.step('ターミナルの入力欄で Escape を押し続けたときは、繰り返しが今までどおり届く', async () => {
    await win.locator('.pane .xterm-helper-textarea').focus();
    await win.evaluate(() => { window.__inputs = []; });
    await holdKey(win, 'Escape', { repeats: 6 });
    expect((await allInputs(win)).split('\x1b').length - 1).toBeGreaterThanOrEqual(7);
  });
  // @title サイドバーのボタンで Escape を押し続けてサイドバーを閉じても、常駐の端末へ ESC が届かない（A135 追補）
  // @check 常駐を表示してサイドバーのボタンにフォーカスがある状態で Escape を押し続けると、サイドバーは閉じ、常駐を含むどの端末へも ESC が1つも送られない。
  await playwright.step('サイドバーのボタンで Escape を押し続けてサイドバーを閉じても、ESC が端末へ届かない', async () => {
    await win.locator(`.stash-item[data-id="${added}"] .btn-stash-restore`).focus();
    await win.evaluate(() => { window.__inputs = []; });
    await holdKey(win, 'Escape');
    expect(await win.evaluate(() => sidebarOpen)).toBe(false);
    expect(await allInputs(win)).toBe('');
  });
});

// @title ターミナル以外の入力欄で Enter を押し続けて、フォーカスがターミナルへ移っても、繰り返しが端末へ届かない（A135 追補）
// @check 検索などの入力欄で Enter を押して確定し、フォーカスが常駐のターミナルへ移っても、押し続けた Enter が端末へ届かない。
test('ターミナル以外の入力欄で Enter を押し続けて、フォーカスがターミナルへ移っても、端末へ届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await showResidentWithStashedPane(running);
    await win.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'held-search'; input.type = 'text';
      input.style.cssText = 'position:fixed;top:0;left:0;z-index:99999';
      // 確定の Enter で、フォーカスがターミナルへ移る（検索の確定で結果の端末へ移る動きを模す）。
      input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.repeat) document.querySelector('.pane .xterm-helper-textarea').focus(); });
      document.body.appendChild(input);
      input.focus();
    });
    await holdKey(win, 'Enter', { repeats: 6 });
    expect(await win.evaluate(() => document.activeElement.classList.contains('xterm-helper-textarea'))).toBe(true);
    // 最初の Enter 自身の文字（押した瞬間にフォーカスが移ったため新しい対象へ届く1個）とフォーカスの報告は届いてよい。押し続けた繰り返し（6回）は届かない。
    expect((await allInputs(win)).split('\r').length - 1).toBeLessThanOrEqual(1);
  } finally { await closeApp(running); }
});

test = stepsFor('E31');

// @title 常駐の表示中に、格納した通常ペインを自分で閉じたあと、フォーカスはカードかメニューボタンにある（A135 追補）
// @check 常駐を表示したまま格納した通常ペインの「閉じる」を押すと、フォーカスは常駐の入力欄ではなくカードの本体ボタン（無ければメニューボタン）へ移り、次に押した Enter が常駐の端末へ届かない。
test('常駐の表示中に格納ペインを自分で閉じたあと、フォーカスはカードかメニューボタンにあり、次の Enter が届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    const added = await showResidentWithStashedPane(running);
    await win.locator(`.stash-item[data-id="${added}"] .btn-close`).focus();
    await win.keyboard.press('Enter');
    await expect(win.locator(`.stash-item[data-id="${added}"]`)).toHaveCount(0);
    await afterLayout(win);
    expect(['card', 'menu']).toContain(await focusWhere(win));
    await win.evaluate(() => { window.__inputs = []; });
    await win.keyboard.press('Enter');
    await afterLayout(win);
    expect(await allInputs(win)).toBe('');
  } finally { await closeApp(running); }
});

// CDP の押し始めを送らず、繰り返し（autoRepeat）だけを送る。別の WebContents（アプリ内ブラウザのページ）で押し始めて、アプリ側へフォーカスが移った状況を模す。
async function repeatOnly(win, key, { repeats = 6 } = {}) {
  const cdp = await win.context().newCDPSession(win);
  try {
    const params = KEY_PARAMS[key];
    for (let i = 0; i < repeats; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...params });
      await afterLayout(win);
    }
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: params.key, code: params.code, windowsVirtualKeyCode: params.windowsVirtualKeyCode });
    await afterLayout(win);
  } finally { await cdp.detach().catch(() => {}); }
}

withApp('E34', () => launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true }), async running => {
  const { win } = running;
  await showResidentWithStashedPane(running);
  for (const key of ['Enter', ' ', 'Escape']) {
    // @title 押し始めをアプリが見ていない繰り返し（アプリ内ブラウザのページで押し始めたもの）は、常駐の端末へ届かない（A139）
    // @check 常駐のターミナルの入力欄にフォーカスがある状態で、押し始めの keydown が無い Enter・Space・Escape の繰り返しだけが届いても、端末へ1つも送られない。
    await playwright.step(`押し始めの無い ${key === ' ' ? 'Space' : key} の繰り返しは、常駐の端末へ届かない`, async () => {
      await win.locator('.pane .xterm-helper-textarea').focus();
      await win.evaluate(() => { window.__inputs = []; });
      await repeatOnly(win, key);
      expect(await allInputs(win)).toBe('');
    });
  }
});

test = stepsFor('E32');

// @title 通常の Enter でカードのペイン表示ボタンを押したまま、テンキーの Enter を押して離しても、通常の Enter の繰り返しが端末へ届かない（A140）
// @check カードのペイン表示ボタンを Enter で押して常駐の端末へフォーカスが移り、押したままテンキーの Enter を押して離したあとも、通常の Enter の繰り返し（6回）は端末へ届かない。
test('通常の Enter でカードのペイン表示ボタンを押したまま、テンキーの Enter を押して離しても、通常の Enter の繰り返しが端末へ届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  const cdp = await win.context().newCDPSession(win);
  try {
    await waitResidentsRunning(running, 1);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await recordTerminalInput(win);
    await card(win, 'a1').locator('.resident-card-pane').focus();
    const normal = KEY_PARAMS.Enter;
    const numpad = { key: 'Enter', code: 'NumpadEnter', windowsVirtualKeyCode: 13, text: '\r', location: 3 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...normal });
    await waitShownPaneFocused(win);
    await afterLayout(win);
    // 押したまま、テンキーの Enter を押して離す（端末へ1回の Enter が届くのは、利用者が押した分なので正しい）。
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...numpad });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'NumpadEnter', windowsVirtualKeyCode: 13, location: 3 });
    await win.evaluate(() => { window.__inputs = []; });
    for (let i = 0; i < 6; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...normal });
      await afterLayout(win);
    }
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await afterLayout(win);
    expect(await allInputs(win)).toBe('');
  } finally { await cdp.detach().catch(() => {}); await closeApp(running); }
});

// 通常ペインを1つ足してから常駐を表示し（通常ペインは格納される）、サイドバーを閉じて、「しまう」へフォーカスを置く。
async function showResidentWithGridPaneAndClosedSidebar(running) {
  const { win } = running;
  await waitResidentsRunning(running, 1);
  await win.evaluate(async () => { await addPane(null, { noClaude: true }); });
  await card(win, 'a1').locator('.resident-card-pane').click();
  await waitShownPaneFocused(win);
  await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
  await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
  await expect.poll(() => sidebarInert(win)).toBe(true);
  await afterLayout(win);
  await win.locator('.pane .btn-resident-hide').focus();
}

test = stepsFor('E35');

// @title 利用者の操作によらず表示中の常駐が終了したとき、フォーカスは通常ペインの入力欄へ移らず、続けて打った文字がどの端末へも届かない（A141）
// @check サイドバーを閉じ、表示中の常駐の「しまう」にフォーカスがあるときに常駐が予期せず終了すると、フォーカスはメニューボタンへ移り、そのあと打った文字は通常ペインを含むどの端末へも届かない。
test('サイドバーを閉じて「しまう」にいる間に常駐が自然に終了しても、通常ペインの入力欄へ移らず、続けて打った文字が届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await showResidentWithGridPaneAndClosedSidebar(running);
    const old = await win.evaluate(() => terminals[paneFocusMode.selectedId].termId);
    // 復旧した新しい常駐ペインの表示を止め、終了した直後の行き先を確かめる。
    await holdRecoveredPaneNotice(win, old, 'a1');
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'kill-shell'), old);
    await waitPaneGone(win, old);
    await afterLayout(win);
    expect(await win.evaluate(() => document.activeElement?.id)).toBe('menu-btn');
    await recordTerminalInput(win);
    await win.keyboard.type('zq');
    await win.keyboard.press('Enter');
    await afterLayout(win);
    expect(await win.evaluate(() => window.__inputs)).toEqual([]);
  } finally { await closeApp(running); }
});

// @title 利用者が「しまう」を押したときは、サイドバーが閉じていれば通常ペインの入力欄へ移る（A141）
// @check サイドバーを閉じた状態で常駐の「しまう」を Enter で押すと、フォーカスは通常ペインの入力欄へ移る。
test('サイドバーを閉じて「しまう」を押したときは、通常ペインの入力欄へ移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await showResidentWithGridPaneAndClosedSidebar(running);
    await win.keyboard.press('Enter');
    await expect.poll(() => shownResidentCount(win), { timeout: 10000 }).toBe(0);
    await expect.poll(() => win.evaluate(() => !!document.activeElement?.closest('.pane') && document.activeElement.classList.contains('xterm-helper-textarea'))).toBe(true);
  } finally { await closeApp(running); }
});

// @title 利用者の操作によらずサイドバーが閉じたとき、中にあったフォーカスは常駐の入力欄へ移らず、メニューボタンへ移る（A141）
// @check 常駐の表示中にサイドバーのボタンへフォーカスがあるまま、サイドバーが自動で閉じる（Esc・メニューボタン以外）と、フォーカスは常駐の入力欄ではなくメニューボタンへ移り、続けて打った文字がどの端末へも届かない。Esc で閉じたときは、今までどおり常駐の入力欄へ移る。
test('利用者の操作によらずサイドバーが閉じたときは、フォーカスが常駐の入力欄へ移らない（Esc で閉じたときは移る）', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    const added = await showResidentWithStashedPane(running);
    // 自動の閉じ（幅に合わせた閉じ・HTTP API の格納など、利用者がサイドバーを閉じる操作をしていないもの）。
    await win.locator(`.stash-item[data-id="${added}"] .btn-stash-restore`).focus();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await afterLayout(win);
    expect(await win.evaluate(() => document.activeElement?.id)).toBe('menu-btn');
    await win.evaluate(() => { window.__inputs = []; });
    await win.keyboard.type('zq');
    await win.keyboard.press('Enter');
    await afterLayout(win);
    expect(await allInputs(win)).toBe('');
    // 利用者が Esc で閉じたときは、常駐の入力欄へ移る。
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await win.locator(`.stash-item[data-id="${added}"] .btn-stash-restore`).focus();
    await win.keyboard.press('Escape');
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode?.selectedId && document.activeElement.classList.contains('xterm-helper-textarea'))).toBe(true);
  } finally { await closeApp(running); }
});

test = stepsFor('E36');

// ---- 第23回の追補: 狭いウィンドウでカードから表示したときのフォーカスの動き・HTTP API の格納 ----
// @title 狭いウィンドウでカードのペイン表示ボタンを Enter で押したとき、フォーカスはメニューボタンを経由せず、常駐の入力欄へ1回だけ動く（A144）
// @check 幅600でサイドバーを開き、カードのペイン表示ボタンを Enter で押して常駐を表示すると、フォーカスの移動は常駐の入力欄への1回だけ（メニューボタンへは入らない）。
test('幅600でカードのペイン表示ボタンを Enter で押したとき、フォーカスは常駐の入力欄へ1回だけ動く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await setWindowWidth(running, 600);
    await waitWidth(win, 600);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await afterLayout(win);
    await card(win, 'a1').locator('.resident-card-pane').focus();
    await win.evaluate(() => {
      window.__focusLog = [];
      document.addEventListener('focusin', e => window.__focusLog.push(e.target.id || (e.target.classList.contains('xterm-helper-textarea') ? 'xterm-helper-textarea' : e.target.className || e.target.tagName)), true);
    });
    await win.keyboard.press('Enter');
    await waitShownPaneFocused(win);
    await afterLayout(win);
    expect(await win.evaluate(() => window.__focusLog)).toEqual(['xterm-helper-textarea']);
  } finally { await closeApp(running); }
});

// @title カードから表示した常駐の表示が、フォーカスを動かす前に取り消されても、フォーカスは body に残らず、端末の入力欄へも移らない（A144）
// @check 幅600でサイドバーが閉じる表示の直後に表示を取り消すと、フォーカスはメニューボタンにある。
test('幅600で表示の直後に取り消されても、フォーカスはメニューボタンへ移り、body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await setWindowWidth(running, 600);
    await waitWidth(win, 600);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await afterLayout(win);
    await card(win, 'a1').locator('.resident-card-main').focus();
    await win.evaluate(() => {
      const id = Object.keys(terminals).find(key => terminals[key].resident);
      showResidentPane(id);
      hideResidentPane({ focus: 'caller' });
    });
    await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await afterLayout(win);
    expect(await win.evaluate(() => { const el = document.activeElement; return el?.id || `${el?.tagName}.${el?.className}|inert=${document.getElementById('sidebar')?.inert}|open=${sidebarOpen}`; })).toBe('menu-btn');
  } finally { await closeApp(running); }
});

test = stepsFor('E37');

// @title 常駐の表示中に HTTP API で通常ペインを格納つきで追加しても、フォーカスは常駐の入力欄へ移らず、続けて打った文字がどの端末へも届かない（A143）
// @check 常駐を表示しサイドバーのカードにフォーカスがあるまま、POST /api/new-pane（stashed: true）で通常ペインを追加すると、フォーカスは常駐の入力欄へ移らず（どちらの幅でも元のカードの本体ボタンのまま）、続けて打った文字はどの端末へも届かない。
for (const width of [1400, 600]) {
  test(`HTTP API で格納つきに追加しても、フォーカスは常駐の入力欄へ移らない（幅${width}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      await setWindowWidth(running, width);
      await waitWidth(win, width);
      await card(win, 'a1').locator('.resident-card-pane').click();
      await waitShownPaneFocused(win);
      await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
      await expect.poll(() => sidebarInert(win)).toBe(false);
      await afterLayout(win);
      await card(win, 'a1').locator('.resident-card-main').focus();
      const before = await win.evaluate(() => Object.keys(terminals).length);
      await recordTerminalInput(win);
      const response = await post(running, 'new-pane', { noClaude: true, stashed: true });
      expect(response.ok).toBe(true);
      await expect.poll(() => win.evaluate(() => Object.keys(terminals).length)).toBe(before + 1);
      await afterLayout(win);
      const where = await win.evaluate(() => (document.activeElement?.classList.contains('xterm-helper-textarea') ? 'terminal' : document.activeElement?.classList.contains('resident-card-main') ? 'card' : document.activeElement?.id || 'body'));
      expect(where).not.toBe('terminal');
      expect(where).toBe('card');
      await expect(card(win, 'a1').locator('.resident-card-main')).toBeFocused(); // 元のカードの本体ボタンに残っている（どちらの幅でも）
      await win.evaluate(() => { window.__inputs = []; });
      await win.keyboard.type('zq');
      await afterLayout(win);
      expect(await win.evaluate(() => window.__inputs.filter(i => /[zq]/.test(i.data)))).toEqual([]);
    } finally { await closeApp(running); }
  });
}

withApp('E05', () => launch([], { isolatedProfile: true }), async ({ win }) => {
  // @title 見守り札の有無でペイン番号の表示幅を切り替える
  // @check 386〜420px は見守り中だけ番号を隠し、385px 以下は常に隠す。
  await playwright.step('見守り札のあるヘッダーだけ420px以下でペイン番号を隠す', async () => {
    const header = win.locator('.pane-header').first();
    const badge = header.locator('.pane-id-badge');
    // ヘッダーのコンテナ幅を固定し、実際の生成処理で hidden を切り替える。
    for (const width of [386, 400, 420, 421, 385]) {
      await header.evaluate((el, width) => {
        el.style.boxSizing = 'content-box';
        el.style.width = `${width}px`;
      }, width);
      await expect(header).toHaveCSS('width', `${width}px`);
      for (const watching of [false, true, false]) {
        await win.evaluate(watching => {
          const termId = terminals[tree.order[0]].termId;
          handleResidentAgentState({ id: 'watch-layout', name: 'Watcher', next: { watchingPanes: watching ? [String(termId)] : [] } });
        }, watching);
        if (watching) await expect(header.locator('.pane-watch-badge')).toBeVisible();
        else await expect(header.locator('.pane-watch-badge')).toBeHidden();
        if (width <= 385 || (watching && width <= 420)) await expect(badge).toBeHidden();
        else await expect(badge).toBeVisible();
      }
    }
  });
  await resetSidebarFixture(win);

  // @title 常駐カードの見守り行と操作ボタンの余白
  // @check #787 異常・入力待ちのペインボタンと失敗の文を離し、最終行の下にもカード内の最大間隔以上の余白を保つ。
  await playwright.step('見守り行があってもボタンは名前の行に残り、hiddenでは余白が残らない', async () => {
    // 所属はすべて同じ常駐エージェント。名前・補足・見守り札を同じ箱で検証する。
    for (const kind of ['idle', 'error-only', 'error-no-pane-failure', 'waiting', 'waiting-watch', 'waiting-failure', 'waiting-watch-failure', 'watch-only', 'role', 'error', 'failure-only', 'role-failure', 'error-failure', 'watch-failure', 'role-watch-failure', 'error-watch-failure']) {
      const hasFailure = kind.includes('failure');
      const hasWatch = kind.includes('watch') || ['role', 'error'].includes(kind);
      const hasPane = !kind.includes('no-pane');
      const state = { id: 'f1', status: kind.startsWith('error') ? 'error' : 'running',
        error: kind.startsWith('error') ? '接続を確認してください' : '', termId: hasPane ? 't9' : null, liveConfirmed: true, watchingPanes: [] };
      await mountFakeSidebar(win, {
        state,
        pane: { displayStatus: kind.startsWith('waiting') ? 'waiting' : 'idle' }, agents: [{ id: 'f1', name: 'Watcher', role: kind.startsWith('role') ? '実装担当' : '' }],
      });
      await win.evaluate(state => { window.__fake.calls.paneReady = !!state.termId; window.__fake.mount.applyChanged(state); }, state);
      const target = win.locator('#fake-sidebar-root .resident-card');
      await expect(target.locator('.resident-card-sub')).toBeVisible({ visible: kind.startsWith('error') });
      const measure = () => target.evaluate(el => {
        const button = el.querySelector('.resident-card-toggle').getBoundingClientRect();
        // Canvas の実際の字面と Range のフォント領域から、行箱の余分を除く。
        const ink = node => {
          const style = getComputedStyle(node);
          const context = document.createElement('canvas').getContext('2d');
          context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const metrics = context.measureText(node.textContent);
          const range = document.createRange(); range.selectNodeContents(node);
          const rect = range.getBoundingClientRect();
          const baseline = rect.top + (rect.height - metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2 + metrics.fontBoundingBoxAscent;
          return { top: baseline - metrics.actualBoundingBoxAscent, bottom: baseline + metrics.actualBoundingBoxDescent,
            lineGap: parseFloat(style.lineHeight) - metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent };
        };
        const nodes = [el.querySelector('.resident-card-name'), ...['.resident-card-sub', '.pane-watch-card', '.resident-card-failure'].map(selector => el.querySelector(selector)).filter(node => !node.hidden)];
        // #787 ペイン表示ボタンが別行に出る状態も、実際の並び順で間隔を測る。
        const pane = el.querySelector('.resident-card-pane');
        const edges = nodes.map(node => node.matches('.pane-watch-card') ? node.getBoundingClientRect() : ink(node));
        const labelled = pane.classList.contains('has-label');
        // 名前の行は、字面より下に見える背景・枠線付きボタンの下端まで含める。
        edges[0] = { ...edges[0], bottom: Math.max(edges[0].bottom, button.bottom,
          labelled ? 0 : pane.getBoundingClientRect().bottom) };
        if (labelled) edges.push(pane.getBoundingClientRect());
        edges.sort((a, b) => a.top - b.top);
        const gaps = edges.slice(1).map((edge, i) => edge.top - edges[i].bottom);
        const paneIndex = labelled ? edges.findIndex(edge => edge.top === pane.getBoundingClientRect().top) : -1;
        const failure = el.querySelector('.resident-card-failure');
        const sub = el.querySelector('.resident-card-sub');
        const watch = el.querySelector('.pane-watch-card');
        return { paneLabel: pane.classList.contains('has-label'),
          paneTopGap: paneIndex > 0 ? gaps[paneIndex - 1] : null,
          paneWatchGap: !labelled || watch.hidden ? null : watch.getBoundingClientRect().top - pane.getBoundingClientRect().bottom,
          paneFailureGap: !pane.classList.contains('has-label') || failure.hidden ? null : failure.getBoundingClientRect().top - pane.getBoundingClientRect().bottom,
          watchFailureGap: watch.hidden || failure.hidden ? null : failure.getBoundingClientRect().top - watch.getBoundingClientRect().bottom,
          padding: getComputedStyle(el).padding,
          height: el.getBoundingClientRect().height, buttonTop: button.top,
          shown: el.classList.contains('is-shown'), maxGap: Math.max(0, ...gaps), gaps,
          subLineGap: sub.hidden ? null : ink(sub).lineGap,
          failureLineGap: failure.hidden ? null : ink(failure).lineGap,
          subFailureGap: failure.hidden || sub.hidden ? null : ink(failure).top - ink(sub).bottom,
          bottom: el.getBoundingClientRect().bottom - parseFloat(getComputedStyle(el).borderBottomWidth) - edges.at(-1).bottom,
          below: button.top - edges.at(-1).bottom };

      });
      for (const shown of [false, true]) {
        const prepare = async () => {
          await target.evaluate((el, { shown, hasFailure }) => {
            el.classList.toggle('is-shown', shown);
            const failure = el.querySelector('.resident-card-failure');
            failure.hidden = !hasFailure; failure.textContent = hasFailure ? '操作を完了できませんでした' : '';
          }, { shown, hasFailure });
        };
        await prepare();
        const before = await measure();
        await win.evaluate(({ state, hasWatch }) => window.__fake.mount.applyChanged({ ...state, watchingPanes: hasWatch ? ['1'] : [] }), { state, hasWatch });
        await prepare();
        if (hasWatch) await expect(target.locator('.pane-watch-card')).toBeVisible();
        else await expect(target.locator('.pane-watch-card')).toBeHidden();
        const watched = await measure();
        console.log('watch card spacing (px)', JSON.stringify({ kind, shown, watched }));
        expect(watched.shown).toBe(shown);
        expect.soft(watched.bottom, `${kind}: 下の余白 >= 最大間隔 ${watched.maxGap}px`).toBeGreaterThanOrEqual(watched.maxGap);
        if (watched.paneLabel) {
          expect.soft(watched.paneTopGap, `${kind}: 文字つきボタンの上は7px以上`).toBeGreaterThanOrEqual(7);
        }
        if (watched.paneWatchGap !== null) {
          expect.soft(watched.paneWatchGap, `${kind}: 文字つきボタンと見守り札は6px`).toBe(6);
        }
        if (watched.paneFailureGap !== null) {
          expect.soft(watched.paneFailureGap, `${kind}: ボタンと失敗の文は8px以上`).toBeGreaterThanOrEqual(8);
        }
        if (hasFailure && hasWatch) expect(watched.watchFailureGap).toBe(6);
        if (kind === 'idle') {
          expect(watched.height).toBe(38);
          expect(watched.padding).toBe('6px 8px');
        }
        if (hasFailure && !hasWatch && !watched.paneLabel && watched.subLineGap !== null) {
          expect.soft(watched.subFailureGap, `${kind}: 補足と失敗の文は行間より広い`).toBeGreaterThan(Math.max(watched.subLineGap, watched.failureLineGap));
        }
        expect(watched.buttonTop).toBe(before.buttonTop);
        expect(watched.below).toBeLessThan(0);
        await win.evaluate(state => window.__fake.mount.applyChanged(state), state);
        await expect(target.locator('.pane-watch-card')).toBeHidden();
        await prepare();
        const after = await measure();
        expect(after.shown).toBe(shown);
        expect(after.height).toBe(before.height);
        expect(after.buttonTop).toBe(before.buttonTop);
      }
      await resetSidebarFixture(win);
    }
  });
  await resetSidebarFixture(win);

  // @title 折りたたんだ常駐見出しと件数を狭い幅でも読める
  // @step 280px・330pxで件数なし、3種類の件数、99+を順に表示する。
  // @check 題は省略されず、件数は2段目の1行、操作は同じ高さでDOM順に並ぶ。
  await playwright.step('R1: 折りたたんだ見出しの件数は独立した2段目に収まる', async () => {
    const group = win.locator('#resident-agents');
    await expect(group).toBeVisible();
    for (const width of [280, 330]) {
      await win.evaluate(width => {
        const sidebar = document.querySelector('#sidebar');
        sidebar.style.width = `${width}px`; sidebar.style.minWidth = `${width}px`; sidebar.style.maxWidth = `${width}px`;
        const group = document.querySelector('#resident-agents'); group.classList.add('collapsed');
      }, width);
      const measure = () => group.evaluate(group => {
        const header = group.querySelector('.sidebar-section-header');
        const label = header.querySelector('.sidebar-section-label');
        const controls = header.querySelector('.sidebar-section-controls');
        const summary = group.querySelector('.resident-agents-summary');
        const rect = n => { const r = n.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
        return { fits: label.scrollWidth <= label.clientWidth, buttons: [...controls.querySelectorAll('button')].map(rect), label: rect(label), items: [...summary.children].filter(n => !n.hidden).map(rect), summary: rect(summary), order: !!(controls.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING) };
      });
      await group.locator('.resident-agents-summary').evaluate(n => n.replaceChildren());
      const empty = await measure();
      expect(empty.fits).toBe(true);
      // 間隔を詰めても操作領域を保ち、フォーカス枠を各ボタン内に収める。
      for (const button of await group.locator('.sidebar-section-controls > button').all()) {
        await button.focus();
        const focus = await button.evaluate(b => {
          const style = getComputedStyle(b);
          const rect = b.getBoundingClientRect();
          return { width: rect.width, height: rect.height, visible: b.matches(':focus-visible'),
            extent: parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) };
        });
        expect(focus.width).toBeGreaterThanOrEqual(24);
        expect(focus.height).toBeGreaterThanOrEqual(24);
        expect(focus.visible).toBe(true);
        expect(focus.extent).toBeLessThanOrEqual(0);
      }

      await expect(group.locator('.sidebar-section-label')).toHaveText('常駐エージェント（β）');
      for (const unread of ['13', '99+']) {
        await group.locator('.resident-agents-summary').evaluate((n, unread) => {
          n.replaceChildren();
          for (const [text, kind] of [[`新着 ${unread}`, 'unread'], ['入力待ち 2', 'waiting'], ['異常 1', 'error']]) {
            const item = document.createElement('span'); item.className = kind === 'unread' ? 'resident-room-unread' : 'resident-agents-summary-item'; item.dataset.kind = kind; item.textContent = text; n.append(item);
          }
        }, unread);
        const actual = await measure();
        expect(actual.fits).toBe(true); expect(actual.order).toBe(true);
        expect(actual.buttons.map(b => b.top)).toEqual(empty.buttons.map(b => b.top));
        expect(actual.items.every(r => r.top >= Math.max(...actual.buttons.map(b => b.bottom)))).toBe(true);
        expect(new Set(actual.items.map(r => r.top)).size).toBe(1);
        expect(actual.items.at(-1).right).toBeLessThanOrEqual(actual.summary.right + 1);
      }
    }
  });
});

function runGroup(id, title, timeout) {
  playwright(`${id} ${title}`, async () => {
    if (timeout) playwright.setTimeout(timeout);
    for (const run of groups.get(id)) await run();
  });
}

runGroup('E01', '追加画面');
runGroup('E02', '全面表示と出力継続', 360_000);
runGroup('E03', '停止・再開・復旧', 240_000);
runGroup('E04', '記録破損時の操作');
runGroup('E05', '狭幅の実測', 480_000);
runGroup('E06', '再起動後の配置');
runGroup('E07', 'ブラウザとの切替', 480_000);
runGroup('E08', '終了後の復旧', 360_000);
runGroup('E09', '格納欄への入力', 600_000);
runGroup('E10', '端末入力中の終了', 240_000);
runGroup('E11', '復旧中の入力先と可視性', 480_000);
runGroup('E12', '停止確認と再開', 360_000);
runGroup('E13', '定義削除と通常化', 360_000);
runGroup('E14', '終了中の削除と再起動', 240_000);
runGroup('E15', 'plain起動と権限', 360_000);
runGroup('E16', '読込失敗からの復旧', 240_000);
runGroup('E17', 'APIロックと操作');
runGroup('E18', '初期化失敗時の画面');
runGroup('E19', '停止失敗と再試行');
runGroup('E20', '確認画面と編集画面', 480_000);
runGroup('E21', '非表示時のTabとEsc', 480_000);
runGroup('E22', 'しまう・編集後の入力先', 600_000);
runGroup('E23', '通常化中の入力', 240_000);
runGroup('E24', '確認中のフォーカス', 960_000);
runGroup('E25', 'ペイン増減中の連続入力', 360_000);
runGroup('E26', 'キーボードで移動・閉じる', 360_000);
runGroup('E27', '開閉アニメーション', 240_000);
runGroup('E28', '閉じた端末への追加入力', 240_000);
runGroup('E29', '終了時の誤送信', 480_000);
runGroup('E30', '復旧時の実フォーカス', 840_000);
runGroup('E31', '閉じる操作後の誤送信', 600_000);
runGroup('E32', 'EnterとSpaceの押下・解放', 600_000);
runGroup('E33', 'Escapeの長押し', 240_000);
runGroup('E34', '押し始めのない反復', 360_000);
runGroup('E35', '自動終了と手動操作の入力先', 360_000);
runGroup('E36', '狭幅でのフォーカス', 240_000);
runGroup('E37', 'API追加時の入力先', 240_000);

withApp('E05', () => launch([], { isolatedProfile: true }), async ({ win }) => {
  // @title カード全体のクリック範囲と停止操作の分離
  // @check CSS の疑似要素による実際のヒット領域と hidden の表示を確認する。
  await playwright.step('2行目から相談ルームを開き、停止ボタンでは開かない', async () => {
    await mountFakeSidebar(win, {
      state: { id: 'f1', status: 'running', termId: 't9' },
      backgroundReason: '裏で作業が動いています',
      pane: { displayStatus: 'idle' }, agents: [{ id: 'f1', name: '範囲確認', role: '実装担当' }],
    });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged(window.__fake.state || { id: 'f1', status: 'running', termId: 't9' }); });
    const target = win.locator('#fake-sidebar-root .resident-card');
    await expect(target.locator('.resident-card-pane')).toHaveAttribute('aria-disabled', 'false');
    await win.evaluate(() => {
      window.__cardClicks = 0;
      document.querySelector('#fake-sidebar-root .resident-card-main').addEventListener('click', () => window.__cardClicks++);
    });
    const box = await target.locator('.resident-card-sub').boundingBox();
    await win.mouse.click(box.x + 8, box.y + box.height / 2);
    expect(await win.evaluate(() => window.__cardClicks)).toBe(1);
    expect(await win.evaluate(() => window.__fake.calls.room)).toBe(1);
    // 疑似要素より状態文字が手前にあり、理由を表示でき、その座標からも開ける。
    await win.evaluate(() => {
      window.__fake.pane.backgroundWorkRunning = true;
      window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    });
    const status = target.locator('.resident-card-status');
    await expect(status).toHaveText('- 処理中 -');
    await expect(status).toHaveAttribute('title', /裏で作業/);
    expect(await status.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el;
    })).toBe(true);
    const statusBox = await status.boundingBox();
    await win.mouse.click(statusBox.x + statusBox.width / 2, statusBox.y + statusBox.height / 2);
    expect(await win.evaluate(() => window.__cardClicks)).toBe(2);
    expect(await win.evaluate(() => window.__fake.calls.room)).toBe(2);
    await target.locator('.resident-card-toggle').click();
    await expect.poll(async () => (await confirmations(win)).length).toBe(1);
    expect(await win.evaluate(() => window.__cardClicks)).toBe(2);
    expect(await win.evaluate(() => window.__fake.calls.room)).toBe(2);
    const settings = win.locator('#fake-sidebar-root .resident-agents-settings');
    await settings.evaluate(el => { el.hidden = true; });
    await expect(settings).toHaveCSS('display', 'none');
    await resetSidebarFixture(win);
  });
});
