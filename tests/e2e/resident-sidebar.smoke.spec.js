const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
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
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')], { isolatedProfile: true }); // 折りたたみを操作するため専用プロファイル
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
    // 表示した直後は画面の描き直しで一瞬「処理中」になるため、待機中になってから停止する（待機中でも確認が出る）。
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    await confirmStopOnCard(win, alpha, '「Alpha」を停止しますか？会話は残り、「再開」で続きから始められます。');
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

// @title 表示中に改名したら、ペインの見出しと「しまう」も新しい名前になる
// @check 編集画面を閉じたあと、見出し・「しまう」のラベル・読み上げの名前が新しい名前に変わり、名前は HTML として解釈されない。
test('表示中の常駐エージェントを改名すると、ペインの見出しと「しまう」も新しい名前になる', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-main').click();
    const pane = win.locator('.pane');
    await expect(pane.locator('.resident-pane-name')).toHaveText('Alpha');
    await alpha.getByRole('button', { name: 'Alphaを編集' }).click();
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

// 実際のサイドバーとは別に、応答を自分で返せる通信を渡した常駐サイドバーを画面へ作る（再開・停止の応答待ちを再現する）。
async function mountFakeSidebar(win, { state, pane, agents = [{ id: 'f1', name: 'Fake', role: '' }] }) {
  await win.evaluate(({ state, pane, agents }) => {
    const calls = { announced: [], confirmations: [], resolve: {}, reject: {}, status: state, agents };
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
        invoke: (channel, id) => {
          if (channel === 'resident-agents:read') {
            // 読み込みの応答を、テストが許すまで止められる（readGates に積んだ順に、読み込み1回ごとに1つ使う）。止めた読み込みの結果は、許したときの値で決まる。
            const produce = () => (calls.readFails ? Promise.reject(new Error('read failed')) : Promise.resolve(calls.readError ? { agents: [], error: calls.readError } : { agents: calls.agents }));
            const gate = calls.readGates?.shift();
            return gate ? gate.then(produce) : produce();
          }
          if (channel === 'resident-agents:availability') return Promise.resolve({ supported: true, reason: null });
          if (channel === 'resident-agents:states') return calls.statesFail ? Promise.reject(new Error('states failed')) : Promise.resolve(calls.states || [calls.status]);
          (calls.invoked ||= []).push(channel);
          return new Promise((resolve, reject) => {
            calls.resolve[channel] = value => resolve(value); calls.reject[channel] = value => reject(value);
            calls.resolve[`${channel}:${id}`] = value => resolve(value); calls.reject[`${channel}:${id}`] = value => reject(value); // 複数の常駐が同じ操作を待つとき用（常駐ごとに応答を返す）
          });
        },
      },
      getPane: termId => (calls.paneReady && (termId === 't9' || termId === 't8') ? pane : null),
      getShownPaneId: () => null, showPane: () => {}, focusPane: () => {}, hideShownPane: () => {},
      confirmStop: message => { calls.confirmations.push(message); if (calls.confirmQueue?.length) return Promise.resolve(calls.confirmQueue.shift()); return calls.confirmGate ? calls.confirmGate.then(() => true) : Promise.resolve(calls.confirmResult !== false); }, openEditor: () => {},
      createHeader: (section, { body }) => ({ header: document.createElement('div') }),
      backgroundReason: '',
    });
    root.append(mount.section);
    const log = [];
    new MutationObserver(() => { if (document.getElementById('resident-agents-live').textContent) log.push(document.getElementById('resident-agents-live').textContent); })
      .observe(document.getElementById('resident-agents-live'), { childList: true, characterData: true, subtree: true });
    window.__fake = { mount, calls, log, pane, sentences: () => log.flatMap(text => text.split('。')).filter(Boolean) };
  }, { state, pane, agents });
  await win.evaluate(() => window.__fake.mount.load());
}

// @title 再開の読み上げは、ペインが動き出してから
// @check 再開の応答が「起動中（ペイン無し）」のあいだは読み上げず、動き出した通知で一度だけ「再開しました」と読み上げる。
test('再開の応答がペイン無しの起動中なら読み上げず、動き出してから一度だけ「再開しました」と読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null, reason: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    // ペインの作成に失敗して自動で再試行している応答。例外ではなく起動中として返る。
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: null, reason: 'launch-failed' }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('起動中');
    // 同じ読み上げ領域へ入る順序で、ここまでに読み上げが無かったことを確かめる。
    await win.evaluate(() => window.__fake.mount.announce('MARK-1'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-1'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text.includes('再開しました')))).toEqual([]);
    // ランナーだけが動いて CLI の生存を確かめていない間は、ペインがあっても読み上げない。
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: false }); });
    await win.evaluate(() => window.__fake.mount.announce('MARK-0'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-0'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text.includes('再開しました')))).toEqual([]);
    // 生存を確かめたら、一度だけ読み上げる。
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeを再開しました').length)).toBe(1);
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }));
    await win.evaluate(() => window.__fake.mount.announce('MARK-2'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-2'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeを再開しました').length)).toBe(1);
  } finally { await closeApp(running); }
});

// @title 再開の末に異常になったら、成功は読み上げない
// @check 起動中のあとに異常になった場合は「再開しました」を読み上げない。
test('再開の応答が起動中のあと、再試行の末に異常になったら「再開しました」は読み上げない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null, reason: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: null, reason: 'launch-failed' }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'error', termId: null, reason: 'launch-failed', error: '起動できません' }));
    // 異常のあとで動き出した通知が来ても、前の再開の成功としては読み上げない。
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }); });
    await win.evaluate(() => window.__fake.mount.announce('MARK-1'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-1'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text.includes('再開しました')))).toEqual([]);
  } finally { await closeApp(running); }
});

// @title 停止・再開の応答待ちで別の場所へ移ったら、フォーカスを奪わない
// @check 応答が届いても、移った先のフォーカスは動かない。ボタンの作り直しで失ったときだけ「再開」へ戻る。
test('停止の応答待ちの間に別の要素へ移ったら、応答が届いてもフォーカスを奪わない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' }); });
    const toggle = win.locator('#fake-sidebar-root .resident-card-toggle');
    await toggle.focus();
    await toggle.click();
    // 応答を待つ間に、別のペインの入力欄へ移る。
    await win.locator('#fake-outside').focus();
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-outside')).toBeFocused();

    // フォーカスがボタンに残っている（または作り直しで失った）場合は、「再開」に残る。
    await toggle.focus();
    await toggle.click();
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'running', termId: 't9' }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(toggle).toBeFocused();
    await win.evaluate(() => { document.activeElement.blur(); });
    await toggle.click();
    await win.evaluate(() => { document.activeElement.blur(); });
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(toggle).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 再開の応答待ち中に関係のない読み込みや別の定義の保存があっても、読み上げを失わない
// @check 別カードの定義が読み直されても再開待ちは残り、生存の確認後に一度だけ読み上げる。停止・削除で終わった待ちは読み上げない。
test('再開を待つ間に定義が読み直されても読み上げを失わず、削除された待ちは読み上げない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const agents = [{ id: 'f1', name: 'Fake', role: '' }, { id: 'f2', name: 'Other', role: '' }];
    await mountFakeSidebar(win, { agents, pane: { displayStatus: 'idle', backgroundWorkRunning: false }, state: { id: 'f1', status: 'stopped', termId: null } });
    await win.evaluate(() => {
      window.__fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }, { id: 'f2', status: 'stopped', termId: null }];
      return window.__fake.mount.load();
    });
    await win.locator('#fake-sidebar-root .resident-card[data-id="f1"] .resident-card-toggle').click();
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: null }, { id: 'f2', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    // 別の常駐の編集・保存で、定義と状態が読み直される（f1 はまだ起動中）。
    await win.evaluate(() => {
      window.__fake.calls.states = [{ id: 'f1', status: 'starting', termId: null }, { id: 'f2', status: 'stopped', termId: null }];
      return window.__fake.mount.load();
    });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }); });
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeを再開しました').length)).toBe(1);

    // 削除された定義の待ちは、読み直しで終わり、あとから動き出しても読み上げない。
    await win.evaluate(() => { window.__fake.calls.states = [{ id: 'f2', status: 'stopped', termId: null }]; });
    await win.locator('#fake-sidebar-root .resident-card[data-id="f2"] .resident-card-toggle').click();
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f2', status: 'starting', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f2'))).toBe(false);
    await win.evaluate(() => { window.__fake.calls.agents = [window.__fake.calls.agents[0]]; window.__fake.calls.states = [{ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }]; return window.__fake.mount.load(); });
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f2', status: 'running', termId: 't9', liveConfirmed: true }));
    await win.evaluate(() => window.__fake.mount.announce('MARK-1'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-1'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text === 'Otherを再開しました').length)).toBe(0);
  } finally { await closeApp(running); }
});

// @title 停止の応答に対象の行が無い（待つ間に削除された）ときは、成功も失敗も読み上げない
// @check 応答の一覧に対象の ID の行が無ければ、「停止しました」も「停止できませんでした」も出さず、カードに失敗表示も残さない。行があって stopped でなければ、今までどおり失敗。
test('停止の応答に対象の行が無ければ、読み上げもカードの失敗表示も出さず、行があって stopped でなければ失敗にする', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' }); });
    const toggle = win.locator('#fake-sidebar-root .resident-card-toggle');
    await toggle.click();
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'other', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await win.evaluate(() => window.__fake.mount.announce('MARK-A'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-A'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text.includes('停止')))).toEqual([]);
    await expect(win.locator('#fake-sidebar-root .resident-card')).not.toContainText('停止できませんでした');

    // 行があって stopped でなければ、失敗として読み上げ、カードにも出す。
    await toggle.click();
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'running', termId: 't9' }]));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('停止できませんでした'))).toBe(true);
    await expect(win.locator('#fake-sidebar-root .resident-card')).toContainText('停止できませんでした');
  } finally { await closeApp(running); }
});

// @title 停止に失敗したあと、停止が完了した通知が届くと、失敗の表示を消して一度だけ「停止しました」と読み上げる
// @check 停止の失敗のあと、状態の値が停止中のまま、ペインだけが無くなった通知が届くと、カードの「停止できませんでした」が消え、「停止しました」が1回だけ読み上げられる。
test('停止に失敗したあと、停止の完了の通知（停止中のまま、ペインが無くなる）が届くと、失敗の表示を消して一度だけ読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' }); });
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    // 応答を待つ間に、停止中の印が付いてペインは残った状態の通知が届き、そのあと停止の応答が失敗で返る。
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'stopped', termId: 't9' }));
    await win.evaluate(() => window.__fake.calls.reject['resident-agents:stop'](new Error('stop failed')));
    await expect(win.locator('#fake-sidebar-root .resident-card')).toContainText('停止できませんでした');
    // 周期の確認が停止をやり直して完了した。状態の値は前後とも stopped で、termId だけが空になる。
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'stopped', termId: null }));
    await expect(win.locator('#fake-sidebar-root .resident-card')).not.toContainText('停止できませんでした');
    await win.evaluate(() => window.__fake.mount.announce('MARK-STOP'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-STOP'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeを停止しました').length)).toBe(1);
  } finally { await closeApp(running); }
});

// @title 停止の応答が失敗でも、待つ間に停止が完了していたら、失敗にせず一度だけ読み上げる
// @check 停止の応答が失敗で返っても、その前に停止の完了の通知が届いていたら、「停止できませんでした」は出ず、「停止しました」が1回だけ読み上げられる。
test('停止の応答が失敗でも、待つ間に停止が完了していたら、失敗の表示も読み上げも出さず、「停止しました」を一度だけ読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' }); });
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'stopped', termId: null }));
    await win.evaluate(() => window.__fake.calls.reject['resident-agents:stop'](new Error('stop failed')));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await win.evaluate(() => window.__fake.mount.announce('MARK-DONE'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-DONE'))).toBe(true);
    await expect(win.locator('#fake-sidebar-root .resident-card')).not.toContainText('停止できませんでした');
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeを停止しました').length)).toBe(1);
    expect(await win.evaluate(() => window.__fake.sentences().includes('停止できませんでした'))).toBe(false);
  } finally { await closeApp(running); }
});

// 停止の要求が失敗したあと、実ランタイムが送る通知の順（停止の印 stopped: true は、失敗しても完了まで付いたまま）に合わせた読み上げ待ちの確認。
async function failStop(win) {
  await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
  await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' }); });
  await win.locator('#fake-sidebar-root .resident-card-toggle').click();
  await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'running', stopped: true, termId: 't9' })); // 停止の要求の保存の通知
  await win.evaluate(() => window.__fake.calls.reject['resident-agents:stop'](new Error('stop failed')));
  await expect(win.locator('#fake-sidebar-root .resident-card')).toContainText('停止できませんでした');
}
const stoppedCount = win => win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeを停止しました').length);
const apply = (win, state) => win.evaluate(state => window.__fake.mount.applyChanged({ id: 'f1', ...state }), state);

// @title 停止の失敗のあと、自動のやり直しも失敗して異常になっても、成功したら一度だけ読み上げる
// @check 停止の失敗 → 動作中のままの通知 → 異常（失敗の表示は消える）→ 停止中・ペイン無し、の順で、「停止しました」が1回だけ読み上げられる。
test('停止の失敗のあと、自動のやり直しが失敗して異常になり失敗の表示が消えても、成功したら一度だけ「停止しました」と読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await failStop(win);
    await apply(win, { status: 'running', stopped: true, termId: 't9' });
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'launch-failed' });
    await expect(win.locator('#fake-sidebar-root .resident-card')).not.toContainText('停止できませんでした');
    expect(await stoppedCount(win)).toBe(0);
    await apply(win, { status: 'stopped', stopped: true, termId: null });
    await apply(win, { status: 'stopped', stopped: true, termId: null });
    await win.evaluate(() => window.__fake.mount.announce('MARK-A'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-A'))).toBe(true);
    expect(await stoppedCount(win)).toBe(1);
  } finally { await closeApp(running); }
});

// @title 停止の失敗のあと再開した・削除されたときは、あとで停止しても読み上げない
// @check 停止の失敗のあと、再開の印（stopped: false）が届く・定義が削除されると、そのあとの停止中・ペイン無しの通知では読み上げない。
test('停止の失敗のあとに再開された・削除されたときは、読み上げ待ちを外し、あとの停止の完了を読み上げない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await failStop(win);
    await apply(win, { status: 'starting', stopped: false, termId: 't9' }); // 再開された
    await apply(win, { status: 'stopped', stopped: true, termId: null });
    await win.evaluate(() => window.__fake.mount.announce('MARK-B'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-B'))).toBe(true);
    expect(await stoppedCount(win)).toBe(0);
  } finally { await closeApp(running); }
  const second = await launch([]);
  try {
    await failStop(second.win);
    await apply(second.win, { status: 'error', stopped: true, termId: 't9', deleted: true }); // 定義の削除の通知
    await apply(second.win, { status: 'stopped', stopped: true, termId: null });
    await second.win.evaluate(() => window.__fake.mount.announce('MARK-C'));
    await expect.poll(() => second.win.evaluate(() => window.__fake.sentences().includes('MARK-C'))).toBe(true);
    expect(await stoppedCount(second.win)).toBe(0);
  } finally { await closeApp(second); }
});

// @title 停止の失敗は、異常で止まったのではなく停止できなかったと伝え、やり直しが続いても読み上げは増えない
// @check 理由が stop-failed の異常は、カードに理由の文を出し、「停止できませんでした。自動でやり直しています。…」と1回だけ読み上げる。ボタンは「再開」のまま。
test('停止の失敗の異常（stop-failed）は、止まったとは読み上げず、理由の文で伝える。やり直しが続いても読み上げは増えない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const text = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    await failStop(win);
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('異常');
    await expect(win.locator('#fake-sidebar-root .resident-card-sub')).toHaveText(text);
    await expect(fakeToggle(win)).toHaveText('再開');
    for (let i = 0; i < 3; i++) await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text }); // 周期のやり直しの失敗
    await win.evaluate(() => window.__fake.mount.announce('MARK-D'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-D'))).toBe(true);
    const sentences = await win.evaluate(() => window.__fake.sentences());
    expect(sentences.filter(sentence => sentence === 'Fakeを停止できませんでした')).toHaveLength(1);
    expect(sentences.filter(sentence => sentence === '自動でやり直しています')).toHaveLength(1);
    expect(sentences.some(sentence => sentence.includes('異常で止まりました'))).toBe(false);
  } finally { await closeApp(running); }
});

// @title 停止の失敗のあとの「再開」で CLI をそのまま使うときも、起動中から動き出すまで読み上げず、動き出したら一度だけ「再開しました」
// @check 停止の失敗（stop-failed）の異常で「再開」を押すと、応答の起動中（ペインは残る・未確認）のあいだは読み上げず、生存を確かめた通知で一度だけ「再開しました」と読み上げ、バッジは起動中から待機中へ変わる。
test('停止の失敗のあとの「再開」は、ペインが残ったままの起動中から動き出したら、一度だけ「再開しました」と読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const text = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    await failStop(win);
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await expect(fakeToggle(win)).toHaveText('再開');
    await fakeToggle(win).click();
    // 応答: CLI を終了せず、停止の印と理由を外して起動中へ戻す（ペインは残る・生存は未確認）。
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', stopped: false, termId: 't9', reason: '', liveConfirmed: false }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('起動中');
    await win.evaluate(() => window.__fake.mount.announce('MARK-A'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-A'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(sentence => sentence.includes('再開しました')))).toEqual([]);
    // 次の生存確認で CLI が生きていた（実行中・確認済み）。
    await apply(win, { status: 'running', stopped: false, termId: 't9', reason: '', liveConfirmed: true });
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('待機中');
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().filter(sentence => sentence === 'Fakeを再開しました').length)).toBe(1);
    await apply(win, { status: 'running', stopped: false, termId: 't9', reason: '', liveConfirmed: true });
    await win.evaluate(() => window.__fake.mount.announce('MARK-B'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-B'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(sentence => sentence === 'Fakeを再開しました').length)).toBe(1);
  } finally { await closeApp(running); }
});

// @title 実行記録が壊れた常駐のカードは、再開を押せず、編集は押せる
// @check 理由が record-corrupt のカードは、異常と理由を出したまま「再開」が aria-disabled で、押しても再開の要求も確認も出ない。編集は押せる。
test('実行記録が壊れた常駐のカードは、異常と理由を出したまま再開を押せず、要求も出ない。編集は押せる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const error = '常駐エージェントの実行記録が壊れています。この定義を削除して、作り直してください。';
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'error', reason: 'record-corrupt', error, termId: null, restoring: false, ownershipPending: false, liveConfirmed: false, failures: 3 }, pane: null });
    const toggle = fakeToggle(win);
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('異常');
    await expect(win.locator('#fake-sidebar-root .resident-card-sub')).toHaveText(error);
    await expect(toggle).toHaveText('再開');
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await toggle.click({ force: true });
    await settleTurn(win);
    expect(await win.evaluate(() => ({ resume: 'resident-agents:resume' in window.__fake.calls.resolve, confirmations: window.__fake.calls.confirmations.length }))).toEqual({ resume: false, confirmations: 0 });
    await expect(win.locator('#fake-sidebar-root .resident-card-edit')).not.toHaveAttribute('aria-disabled', 'true');
  } finally { await closeApp(running); }
});

// @title 表示中の常駐の停止が失敗しているあいだは、ペインを表示したまま。完了したらしまって一度だけ読み上げる
// @check 停止の失敗と自動のやり直しの失敗のあと、停止中の印と元の termId が付いた通知（停止中＋ペイン番号あり）が届いても、ペインは表示されたままでフォーカスも残る。停止が完了した通知でしまわれ、「停止しました」を1回読み上げる。
test('表示中の常駐の停止と自動のやり直しが失敗したあと、停止中＋ペイン番号ありの通知が届いても、ペインは表示されたままでフォーカスも残る。停止が完了したらしまって一度だけ読み上げる', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    const inShown = () => win.evaluate(() => !!paneFocusMode?.selectedId && document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId);
    await expect.poll(inShown).toBe(true);
    const termId = (await states(win)).find(state => state.id === 'a1').termId;
    expect(termId).toBeTruthy();
    // 停止の要求だけが失敗で返る（実ランタイムの通知は、下で本体の通知口へ同じ順で入れる）。
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.VKIpc.invoke = (channel, ...args) => channel === 'resident-agents:stop' ? Promise.reject(new Error('stop failed')) : original(channel, ...args);
    });
    await confirmStopOnCard(win, card(win, 'a1'));
    await expect(card(win, 'a1')).toContainText('停止できませんでした');
    // 停止を押したときにフォーカスはカードへ移っているため、ペインの中へ戻す。ペインが残っているあいだは、ここから動かさない。
    await win.locator('.pane .xterm').click();
    await expect.poll(inShown).toBe(true);
    const note = state => win.evaluate(state => residentSidebar.applyChanged({ id: 'a1', ...state }), state);
    const text = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    await note({ status: 'running', stopped: true, termId, liveConfirmed: true }); // 停止の要求の保存（失敗しても、完了まで停止の印は付いたまま）
    await note({ status: 'error', stopped: true, termId, reason: 'stop-failed', error: text }); // 自動のやり直しの失敗
    // 同じ定義を保存した（停止中の印と、元の termId が届く）。ペインはまだあるので、しまわない。
    await note({ status: 'stopped', stopped: true, termId });
    await expect(win.locator('.pane')).toHaveCount(1);
    expect(await win.evaluate(() => !!paneFocusMode?.resident)).toBe(true);
    expect(await inShown()).toBe(true);
    // 停止が完了した（停止中・ペイン無し）。しまわれて、一度だけ読み上げる。
    await note({ status: 'stopped', stopped: true, termId: null });
    await note({ status: 'stopped', stopped: true, termId: null });
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.resident)).toBe(false);
    await expect(win.locator('.resident-agents-live')).toContainText('Alphaを停止しました');
    expect((await win.locator('.resident-agents-live').textContent()).split('Alphaを停止しました')).toHaveLength(2); // 読み上げは1回
  } finally { await closeApp(running); }
});

// @title 表示中の停止の応答待ちに別の場所へ移っても、フォーカスを奪われない
// @check 別のサイドバーボタンへ移る・空白をクリックして選択を外すと、停止の再描画のあとも移った先のまま。待たずにいれば「再開」に残る。
test('表示中の常駐の停止を待つ間に別のサイドバーボタンへ移っても、停止の再描画でフォーカスを失わない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-main').click();
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    // 停止の応答を、こちらが許すまで止める。
    await win.evaluate(() => {
      const original = window.VKIpc.invoke.bind(window.VKIpc);
      window.__gate = new Promise(resolve => { window.__openGate = resolve; });
      window.VKIpc.invoke = async (channel, ...args) => { if (channel === 'resident-agents:stop') await window.__gate; return original(channel, ...args); };
    });
    await confirmStopOnCard(win, alpha);
    await win.locator('#sidebar-settings button').first().focus();
    await win.evaluate(() => window.__openGate());
    await expect(alpha.locator('.resident-card-badge')).toHaveText('停止中');
    await expect(win.locator('.pane')).toHaveCount(1);
    await expect(win.locator('#sidebar-settings button').first()).toBeFocused();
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
    await alpha.locator('.resident-card-main').click();
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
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
    await expect(alpha.locator('.resident-card-badge')).toHaveText('停止中');
    await expect(win.locator('.pane')).toHaveCount(1);
    expect(await win.evaluate(() => document.activeElement === document.body)).toBe(true);
  } finally { await closeApp(running); }
});

// @title 「再読み込み」でも、ペインの見出しと「しまう」が新しい名前になる
// @check サイドバーが定義を読み直したら、表示中のペインの名前も合わせる（編集画面の終了に限らない）。
test('サイドバーの定義の読み直しだけでも、表示中のペインの見出しと「しまう」が新しい名前になる', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win, tmpHome } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    const pane = win.locator('.pane');
    await expect(pane.locator('.resident-pane-name')).toHaveText('Alpha');
    require('fs').writeFileSync(require('path').join(tmpHome, '.vk-terminals', 'resident-agents.json'), JSON.stringify({ version: 1, agents: [residentDefinition('a1', 'Renamed')] }));
    // エラー表示の「再読み込み」ボタンが呼ぶのと同じ読み込み。
    await win.evaluate(() => residentSidebar.load());
    await expect(pane.locator('.resident-pane-name')).toHaveText('Renamed');
    await expect(pane.locator('.btn-resident-hide')).toHaveAttribute('aria-label', 'Renamedをしまう');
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
    const old = await killShownResident(win, { hold: true });
    await wideButton(win).click();
    await expect.poll(() => isWide(win)).toBe(true);
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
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
    const old = await killShownResident(win, { hold: true });
    await card(win, 'b2').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Beta');
    await win.getByRole('button', { name: 'Betaをしまう' }).click();
    await expect.poll(() => shownResidentCount(win)).toBe(0);
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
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
    const old = await killShownResident(win, { hold: true });
    await expect(win.locator(`.pane[data-id="${normalId}"]`)).toBeVisible();
    await win.locator(`.pane[data-id="${normalId}"] .xterm`).click();
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 30000 });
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
    await card(win, 'a1').locator('.resident-card-main').click();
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
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 30000 });
    expect(await shownResidentCount(win)).toBe(0);
    await expect(pane).toBeVisible();
  } finally { await closeApp(running); }
});

// @title 常駐の終了後にアプリ内ブラウザのページを操作したら、復旧しても元の常駐を出さない
// @check ページ本体で受けた入力は main から知らされ、終了から復旧までの間にあれば常駐が表示を奪わない。
test('表示中の常駐が終了し、アプリ内ブラウザのページを操作してから復旧しても、元の常駐は表示されない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win, app } = running;
  try {
    await waitResidentsRunning(running, 1);
    const normalId = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    const old = await killShownResident(win, { hold: true });
    await expect(win.locator(`.pane[data-id="${normalId}"]`)).toBeVisible();
    // ページ本体（別の WebContents）の入力は、main が画面へ知らせる。
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('internal-browser:user-input'));
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
    await waitRecovered(win, 'a1', old);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 30000 });
    expect(await shownResidentCount(win)).toBe(0);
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
    const old = await killShownResident(win, { hold: true });
    await win.locator(`.stash-item[data-id="${stashedId}"] .btn-stash-restore`).click();
    await expect(win.locator(`.pane[data-id="${stashedId}"]`)).toBeVisible();
    // 操作のあとで、保留していた復旧の通知を流す（復旧の速さに左右されない）。
    await releaseRecoveredPaneNotice(win);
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

// @title 読み取りや状態の取得に失敗しても、再開の読み上げを失わない
// @check 再開を待つ間に、定義の読み取り失敗・状態取得の失敗があっても待ちは残り、直して読み直したあと動き出したら一度だけ「再開しました」と読み上げる。
test('再開を待つ間に定義の読み取り失敗や状態取得の失敗があっても、読み直したあとで一度だけ「再開しました」と読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    const fakeToggle = win.locator('#fake-sidebar-root .resident-card-toggle');
    const resumeAndWait = async () => {
      await fakeToggle.click();
      await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: null }]));
      await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    };
    const confirmedCount = () => win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeを再開しました').length);
    const markSeen = async mark => {
      await win.evaluate(text => window.__fake.mount.announce(text), mark);
      await expect.poll(() => win.evaluate(text => window.__fake.sentences().includes(text), mark)).toBe(true);
    };

    // 1) 定義の読み取りが失敗（不正な JSON など）。画面はエラー文と「再読み込み」だけで、待ちは残る。
    await resumeAndWait();
    await win.evaluate(() => { window.__fake.calls.states = [{ id: 'f1', status: 'starting', termId: null }]; window.__fake.calls.readError = '定義を読み込めませんでした。'; return window.__fake.mount.load(); });
    await expect(win.locator('#fake-sidebar-root .resident-agents-error')).toBeVisible();
    await expect(win.locator('#fake-sidebar-root .resident-card')).toHaveCount(0);
    await expect(win.locator('#fake-sidebar-root .resident-agents-add')).toHaveCount(0);
    await expect(win.locator('#fake-sidebar-root .resident-agents-reload')).toBeVisible();
    // ファイルを直して「再読み込み」。まだ動いていなければ読み上げない。
    await win.evaluate(() => { window.__fake.calls.readError = null; window.__fake.calls.states = [{ id: 'f1', status: 'starting', termId: null }]; });
    await win.locator('#fake-sidebar-root .resident-agents-reload').click();
    await expect(win.locator('#fake-sidebar-root .resident-card')).toHaveCount(1);
    await markSeen('MARK-A');
    expect(await confirmedCount()).toBe(0);
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }); });
    await expect.poll(confirmedCount).toBe(1);

    // 2) 状態の取得が失敗（定義の読み取りは成功）。状態を「空」にして待ちを消さない。
    await win.evaluate(() => { window.__fake.calls.paneReady = false; window.__fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }]; return window.__fake.mount.load(); });
    await resumeAndWait();
    await win.evaluate(() => { window.__fake.calls.statesFail = true; return window.__fake.mount.load(); });
    await expect(win.locator('#fake-sidebar-root .resident-card')).toHaveCount(1);
    await win.evaluate(() => { window.__fake.calls.statesFail = false; window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }); });
    await expect.poll(confirmedCount).toBe(2);
    await markSeen('MARK-B');
    expect(await confirmedCount()).toBe(2);
  } finally { await closeApp(running); }
});

// @title 定義の読み取りに失敗しても、表示中のペインの名前は変わらない
// @check 定義ファイルが壊れていて読み直しに失敗しても、表示中のペインの見出しと「しまう」は元の名前のまま。直して読み直すと新しい名前になる。
test('定義の読み取りに失敗している間も、表示中のペインの名前は元のまま', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win, tmpHome } = running;
  const file = require('path').join(tmpHome, '.vk-terminals', 'resident-agents.json');
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    const pane = win.locator('.pane');
    await expect(pane.locator('.resident-pane-name')).toHaveText('Alpha');
    require('fs').writeFileSync(file, '{ broken');
    await win.evaluate(() => residentSidebar.load());
    await expect(win.locator('#resident-agents .resident-agents-error')).toBeVisible();
    await expect(win.locator('#resident-agents .resident-card')).toHaveCount(0);
    await expect(pane.locator('.resident-pane-name')).toHaveText('Alpha');
    await expect(pane.locator('.btn-resident-hide')).toHaveAttribute('aria-label', 'Alphaをしまう');
    require('fs').writeFileSync(file, JSON.stringify({ version: 1, agents: [residentDefinition('a1', 'Renamed')] }));
    await win.locator('#resident-agents .resident-agents-reload').click();
    await expect(pane.locator('.resident-pane-name')).toHaveText('Renamed');
  } finally { await closeApp(running); }
});

// @title 生存の確認前は「起動中」。停止の確認はペインの実際の状態で決める
// @check CLI の生存が未確認のあいだは、ペインが待機中・処理中・入力待ちに見えてもカードは「起動中」。確認前でも処理中なら停止の確認を出し、入力待ちの読み上げと件数の元になる状態は確認後に一度だけ変わる。
test('生存の確認前は起動中と表示し、処理中なら停止の確認を出す。確認後に入力待ちを一度だけ読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9', liveConfirmed: false }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: false }); });
    const badge = win.locator('#fake-sidebar-root .resident-card-badge');
    await expect(badge).toHaveText('起動中');
    // ペインが処理中に見える状態でも、確認前は起動中。ただし停止の確認は実際の状態で出る。
    await win.evaluate(() => { window.__fake.pane.displayStatus = 'running'; window.__fake.mount.sync(); });
    await expect(badge).toHaveText('起動中');
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    await expect.poll(() => win.evaluate(() => window.__fake.calls.confirmations.length)).toBe(1);
    expect(await win.evaluate(() => window.__fake.calls.confirmations[0])).toContain('処理中です');
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    // 入力待ちのペインが、生存の確認で一度だけ入力待ちになる。
    await win.evaluate(() => { window.__fake.pane.displayStatus = 'waiting'; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: false }); });
    await expect(badge).toHaveText('起動中');
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }));
    await expect(badge).toHaveText('入力待ち');
    await win.evaluate(() => { window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }); window.__fake.mount.sync(); });
    await win.evaluate(() => window.__fake.mount.announce('MARK-W'));
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().includes('MARK-W'))).toBe(true);
    expect(await win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeが入力待ちになりました').length)).toBe(1);
  } finally { await closeApp(running); }
});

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
    await alpha.locator('.resident-card-main').click();
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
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
    await expect(alpha.locator('.resident-card-badge')).toHaveText('停止中');
    await expect(button).toBeVisible();
    await expect(button).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 同時に起きた読み上げは1回にまとめる
// @check 「再開しました」と「入力待ちになりました」が同じ通知で重なっても、複数カードの変化が重なっても、読み上げが漏れず、発生順で1回に入る。
test('同時に予約された読み上げは、漏れずに発生順で1回にまとめて入り、同じ文は1つで、直前の読み上げをすぐ消さない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const agents = [{ id: 'f1', name: 'Fake', role: '' }, { id: 'f2', name: 'Other', role: '' }];
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false }, agents });
    await win.evaluate(() => { window.__fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }, { id: 'f2', status: 'running', termId: 't9', liveConfirmed: true }]; window.__fake.mount.sync(); });
    // 再開の応答待ち（ペインが動き出すまで読み上げない）。
    await win.locator('#fake-sidebar-root .resident-card[data-id="f1"] .resident-card-toggle').click();
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: 't8' }, { id: 'f2', status: 'running', termId: 't9', liveConfirmed: true }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    // 1回の通知で、f1 の再開と f2 の入力待ちが同時に予約される。
    await win.evaluate(() => {
      window.__fake.calls.paneReady = true;
      window.__fake.pane.displayStatus = 'waiting';
      window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    });
    await expect.poll(() => win.evaluate(() => window.__fake.log.length)).toBeGreaterThan(0);
    const first = await win.evaluate(() => window.__fake.log.slice());
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^Fakeを再開しました。.+入力待ちになりました$/);
    // 同じ文は1つ。反映のあとに届いた文は、直前の読み上げを消さずに次の1回で入る。
    await win.evaluate(() => { const { announce } = window.__fake.mount; announce('A1'); announce('B1'); announce('A1'); });
    await expect.poll(() => win.evaluate(() => window.__fake.log.at(-1))).toBe('A1。B1');
    await win.evaluate(() => window.__fake.mount.announce('C1'));
    await expect.poll(() => win.evaluate(() => window.__fake.log.at(-1))).toBe('C1');
    expect(await win.evaluate(() => window.__fake.log.filter(text => text.includes('A1')).length)).toBe(1);
    // 画面上でも、領域が直前の読み上げを消すのは、新しい読み上げを入れる直前だけ（次の反映までの間は残る）。
    expect(await win.evaluate(() => document.getElementById('resident-agents-live').textContent)).toBe('C1');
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
    const others = ['#sidebar-settings button', '.resident-card-main', '#probe-addon', '.internal-browser-url'];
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
    await alpha.locator('.resident-card-main').click();
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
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
    await expect(alpha.locator('.resident-card-badge')).toHaveText('停止中');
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
    await alpha.locator('.resident-card-main').click();
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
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
    await expect(alpha.locator('.resident-card-badge')).toHaveText('停止中');
    await expect(win.locator('.stash-item')).toHaveCount(1);
    await expect(down).toBeDisabled();
    await expect(win.locator(`.stash-item[data-id="${stashed}"] .btn-stash-toggle`)).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 常駐の終了時にターミナルへ入力していたら、復旧した新しいペインへフォーカスが移る
// @check 表示中の常駐のターミナルに入力している最中に終了し、利用者が何もせず自動復旧を待つと、復旧後に打った文字が新しいペインへ届く。
test('表示中の常駐のターミナルに入力していて終了しても、復旧後に打った文字が新しいペインへ届く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.selectedId && document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId)).toBe(true);
    const old = await killShownResident(win);
    await waitRecovered(win, 'a1', old);
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(1);
    // 何も操作していないのに、新しいペインのターミナルの中にフォーカスがある。
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.selectedId && document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId)).toBe(true);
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
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    const settings = win.locator('#sidebar-settings button').first();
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
    await alpha.locator('.resident-card-main').click();
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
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
    await expect(alpha.locator('.resident-card-badge')).toHaveText('停止中');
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

// イベントループを1周させる（待ち時間ではなく、先に積まれた処理が終わるまでの区切り）。
const settleTurn = win => win.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
const fakeToggle = win => win.locator('#fake-sidebar-root .resident-card-toggle');

// @title 復元が済むまでカードの「停止」は押せない
// @check 復元待ちのカードは「起動中」と出て「停止」を押せず（フォーカスは失わない）、復元が済むと押せる。処理中のペインなら、押せるようになったあとの停止に確認が出る。
test('復元が済むまでカードの「停止」は押せず、済むと押せて、処理中のペインなら停止に確認が出る', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'starting', termId: null, restoring: true, liveConfirmed: false }, pane: { displayStatus: 'running', backgroundWorkRunning: false } });
    const toggle = fakeToggle(win);
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('起動中');
    await expect(toggle).toHaveText('停止');
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await toggle.focus();
    await toggle.click({ force: true }); // aria-disabled のため、Playwright の操作可能の判定は外して押す
    await settleTurn(win);
    // 押しても何も起きない（確認も、停止の要求も出ない）。フォーカスはボタンに残る。
    expect(await win.evaluate(() => ({ confirmations: window.__fake.calls.confirmations.length, stop: 'resident-agents:stop' in window.__fake.calls.resolve }))).toEqual({ confirmations: 0, stop: false });
    await expect(toggle).toBeFocused();
    // 本体のクリック・編集は今までどおり押せる状態（無効にしない）。
    await expect(win.locator('#fake-sidebar-root .resident-card-edit')).not.toHaveAttribute('aria-disabled', 'true');
    // 復元が済む。ペインは処理中で、生存の印はまだ無い。
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: false }); });
    await expect(toggle).toHaveAttribute('aria-disabled', 'false');
    await expect(toggle).toBeFocused();
    await toggle.click();
    await expect.poll(() => win.evaluate(() => window.__fake.calls.confirmations.length)).toBe(1);
    expect(await win.evaluate(() => window.__fake.calls.confirmations[0])).toContain('処理中です');
  } finally { await closeApp(running); }
});

// @title 所有権の復元に失敗している常駐のカードは状態と理由を出したまま、停止・再開を押せない
// @check 所有権の復元に失敗した常駐のカードは「異常」と理由を出したまま「再開」を押せず（押しても何も起きない）、復元できると押せる。編集は押せる。
test('所有権の復元に失敗している常駐のカードは、異常と理由を出したまま再開を押せず、復元できると押せる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'error', reason: 'restore-failed', error: '前回のペインを引き継げませんでした。', termId: null, restoring: false, ownershipPending: true, liveConfirmed: false }, pane: null });
    const toggle = fakeToggle(win);
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('異常');
    await expect(toggle).toHaveText('再開');
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await toggle.click({ force: true });
    await settleTurn(win);
    expect(await win.evaluate(() => ({ resume: 'resident-agents:resume' in window.__fake.calls.resolve, confirmations: window.__fake.calls.confirmations.length }))).toEqual({ resume: false, confirmations: 0 });
    await expect(win.locator('#fake-sidebar-root .resident-card-edit')).not.toHaveAttribute('aria-disabled', 'true');
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'error', reason: 'restore-failed', error: '', termId: null, restoring: false, ownershipPending: false, liveConfirmed: false }));
    await expect(toggle).toHaveAttribute('aria-disabled', 'false');
  } finally { await closeApp(running); }
});

// @title 追加直後で状態がまだ届いていない定義の「停止」は押せない
// @check 状態がまだ届いていない定義（追加直後）のカードは「起動中」と出て「停止」を押せず、失敗表示も出ない。状態が届くと押せて、停止できる。
test('状態がまだ届いていない定義のカードは「停止」を押せず、失敗表示も出ない。状態が届くと停止できる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: null, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    const toggle = fakeToggle(win);
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('起動中');
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await toggle.click({ force: true });
    await settleTurn(win);
    expect(await win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-failure')).toBeHidden();
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true }); });
    await expect(toggle).toHaveAttribute('aria-disabled', 'false');
    await toggle.click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null, restoring: false }]));
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('停止中');
    await expect(win.locator('#fake-sidebar-root .resident-card-failure')).toBeHidden();
  } finally { await closeApp(running); }
});

// @title 停止の確認を開いている間に状態が変わったら、確認後に今の状態を見直す
// @check 処理中の常駐の停止の確認を開いている間に、停止済み・復元待ちに変わったら、確認に「停止する」と答えても停止の要求を出さない。
test('停止の確認を開いている間に、停止済み・復元待ちへ変わったら、確認後に停止の要求を出さない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true }, pane: { displayStatus: 'running', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true }); });
    const toggle = fakeToggle(win);
    for (const changed of [{ id: 'f1', status: 'stopped', termId: null, restoring: false }, { id: 'f1', status: 'starting', termId: null, restoring: true }]) {
      await win.evaluate(() => { window.__fake.calls.confirmations.length = 0; window.__fake.calls.confirmGate = new Promise(resolve => { window.__fake.calls.openConfirm = resolve; }); });
      await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true }));
      await expect(toggle).toHaveAttribute('aria-disabled', 'false');
      await toggle.click();
      await expect.poll(() => win.evaluate(() => window.__fake.calls.confirmations.length)).toBe(1);
      // 確認を開いている間に、状態が変わる。
      await win.evaluate(state => window.__fake.mount.applyChanged(state), changed);
      await win.evaluate(() => window.__fake.calls.openConfirm());
      await settleTurn(win);
      expect(await win.evaluate(() => ({ stop: 'resident-agents:stop' in window.__fake.calls.resolve, resume: 'resident-agents:resume' in window.__fake.calls.resolve, operating: window.__fake.mount.isOperating('f1') }))).toEqual({ stop: false, resume: false, operating: false });
    }
    // 状態が変わらなければ、確認のあとに停止の要求が出る。
    await win.evaluate(() => { window.__fake.calls.confirmGate = null; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true }); });
    await toggle.click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
  } finally { await closeApp(running); }
});

// ---- A17: 自動復旧は、左右のサイドバーの開閉と、入力中のフォーカスを変えない ----
const setWindowWidth = (running, width) => running.app.evaluate(({ BrowserWindow }, width) => { BrowserWindow.getAllWindows()[0].setContentSize(width, 800); }, width);
const waitWidth = (win, width) => expect.poll(() => win.evaluate(() => Math.round(window.innerWidth))).toBe(width);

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
    await card(win, 'a1').locator('.resident-card-main').click();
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
    await card(win, 'a1').locator('.resident-card-main').click();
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
    await card(win, 'a1').locator('.resident-card-main').click();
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
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await waitShownPaneFocused(win); // 表示の最後の描画（requestAnimationFrame）でフォーカスがペインへ移り終わってから、別の場所へ動かす。
    // この幅では、表示で左サイドバーが自動で閉じる。手動で開き直して、設定ボタンへ移る。
    expect(await win.evaluate(() => shouldOpenSidebarForPane(window.innerWidth, getSidebarWidth()))).toBe(false);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    const settings = win.locator('#sidebar-settings button').first();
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

// @title 待機中・起動中でも停止の確認が出る
// @check カードの「停止」は、待機中のペインでもいつも確認を出し、キャンセルすれば停止の要求を出さない。
test('待機中のペインでも停止の確認が出て、キャンセルすると停止の要求を出さない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true, conversationId: 'c1' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.calls.confirmResult = false; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true, conversationId: 'c1' }); });
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('待機中');
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => window.__fake.calls.confirmations.length)).toBe(1);
    expect(await win.evaluate(() => window.__fake.calls.confirmations[0])).toBe('「Fake」を停止しますか？会話は残り、「再開」で続きから始められます。');
    await settleTurn(win);
    expect(await win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(false);
  } finally { await closeApp(running); }
});

// @title 「再開」の直後の「停止」の確認は、ペインの実際の状態で文を選ぶ
// @check 停止の失敗のあとに「再開」して CLI をそのまま使うあいだ（状態は起動中のまま、ペインは動いている）に「停止」を押すと、処理中・入力待ちの文で確認する。カードは「起動中」のまま。新しいペインで起動している間（記録にペインが無い）は、処理中の文を出さない。
test('A157: 「再開」の直後に停止を押すと、起動中のままでも、ペインが処理中・入力待ちならその文で確認する', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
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
  } finally { await closeApp(running); }
});

// @title 保存済みの会話が無いときは「続きから」と案内しない
// @check 会話 ID が記録に無い常駐は、停止中のカードの2行目が「「再開」で起動します」、停止の確認が「「再開」でもう一度起動できます。」になる。会話 ID が届くと、「続きから」の文に変わる。
test('A158: 会話 ID が無い常駐は、停止中の2行目・停止の確認で「続きから」と案内せず、会話 ID が届くと案内が変わる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const noConversation = { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true, conversationId: null };
    await mountFakeSidebar(win, { state: noConversation, pane: { displayStatus: 'running', backgroundWorkRunning: false } });
    await win.evaluate(state => { window.__fake.calls.paneReady = true; window.__fake.calls.confirmResult = false; window.__fake.mount.applyChanged(state); }, noConversation);
    await fakeToggle(win).click();
    await expect.poll(async () => (await confirmations(win)).length).toBe(1);
    expect((await confirmations(win))[0]).toBe('「Fake」は処理中です。停止すると、実行中の応答が中断されます。「再開」でもう一度起動できます。停止しますか？');
    const sub = win.locator('#fake-sidebar-root .resident-card-sub');
    const stopped = { id: 'f1', status: 'stopped', stopped: true, termId: null, restoring: false, liveConfirmed: false, conversationId: null };
    await win.evaluate(state => window.__fake.mount.applyChanged(state), stopped);
    await expect(sub).toHaveText('「再開」で起動します');
    // 停止の応答のあと、取り直した会話 ID がカードの文に反映される。
    await win.evaluate(state => window.__fake.mount.applyChanged(state), { ...stopped, conversationId: '33333333-3333-4333-8333-333333333333' });
    await expect(sub).toHaveText('「再開」で会話の続きから始めます');
  } finally { await closeApp(running); }
});

// main が定義の削除で出す通知を、実際の順（削除の通知 → 通常のペインの通知）で画面へ送る。
function sendDeletionNotices(running, agentId, termId) {
  return running.app.evaluate(({ BrowserWindow }, { agentId, termId }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    contents.send('resident-agents:changed', { id: agentId, status: 'stopped', termId: null, deleted: true });
    contents.send('resident-agents:demoted', [termId]);
  }, { agentId, termId });
}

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
    await card(win, 'a1').locator('.resident-card-main').click();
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
    await expect.poll(() => fs.readdirSync(recordDir).filter(name => /\.(json|launch)$/.test(name)).length, { timeout: 20000 }).toBe(0);
    const pid = readLaunches(tmpHome).at(-1).pid;
    // 周期の確認（2 秒ごと）を数回またぐ間も、ペインと CLI は残る。
    await win.waitForTimeout(7000);
    expect(() => process.kill(pid, 0)).not.toThrow();
    await expect(target).toHaveCount(1);
    await expect(target.locator('.xterm')).toContainText('FAKE-RESIDENT');
    await target.locator('.btn-close').click();
    await expect(win.locator('.pane')).toHaveCount(1);
  } });
});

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
    await expect(win.locator('#resident-dock .xterm', { hasText: 'FAKE-RESIDENT' })).toHaveCount(1);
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

// ---- A89 / U22 / A93 / A94（第14回の差し戻し） ----
const RUNNING_FAKE = { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true, conversationId: 'c1' };
async function mountRunningFake(win) {
  await mountFakeSidebar(win, { state: RUNNING_FAKE, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
  await win.evaluate(state => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged(state); }, RUNNING_FAKE);
}
const renameFake = async (win, name) => {
  await win.evaluate(async name => { window.__fake.calls.agents = [{ id: 'f1', name, role: '' }]; await window.__fake.mount.load(); }, name);
};
const sentencesOf = win => win.evaluate(() => window.__fake.sentences());
const flushAnnounce = async (win, mark) => {
  await win.evaluate(mark => window.__fake.mount.announce(mark), mark);
  await expect.poll(() => win.evaluate(mark => window.__fake.sentences().includes(mark), mark)).toBe(true);
};

// @title 停止の応答を待つ間に名前を変えても、応答のあとのカード・読み上げは新しい名前になる（成功）
// @check 停止の応答を止めたまま名前を変えて、応答が成功で返っても、カードの名前・ボタンのラベル・「停止しました」の読み上げが新しい名前になる。
test('停止の応答を待つ間に名前を変えても、成功のあとのカード・ボタンのラベル・読み上げは新しい名前', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
    await renameFake(win, 'Renamed');
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-name')).toHaveText('Renamed');
    await expect(fakeToggle(win)).toHaveAttribute('aria-label', 'Renamedを再開');
    await flushAnnounce(win, 'MARK-R1');
    const sentences = await sentencesOf(win);
    expect(sentences.filter(text => text === 'Renamedを停止しました')).toHaveLength(1);
    expect(sentences.some(text => text.includes('Fake'))).toBe(false);
  } finally { await closeApp(running); }
});

// @title 停止の応答を待つ間に名前を変えても、応答のあとのカード・ボタンのラベルは新しい名前になる（失敗）
// @check 停止の応答を止めたまま名前を変えて、応答が失敗で返っても、カードの名前・ボタンのラベルは新しい名前のまま。
test('停止の応答を待つ間に名前を変えても、失敗のあとのカードとボタンのラベルは新しい名前のまま', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
    await renameFake(win, 'Renamed');
    await win.evaluate(() => window.__fake.calls.reject['resident-agents:stop'](new Error('stop failed')));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-name')).toHaveText('Renamed');
    await expect(fakeToggle(win)).toHaveAttribute('aria-label', 'Renamedを停止');
    await expect(win.locator('#fake-sidebar-root .resident-card')).toContainText('停止できませんでした');
  } finally { await closeApp(running); }
});

// @title 再開の応答を待つ間に名前を変えても、応答のあとのカードは新しい名前になる
// @check 再開の応答を止めたまま名前を変えて、応答が返っても、カードの名前・ボタンのラベルは新しい名前のまま。
test('再開の応答を待つ間に名前を変えても、応答のあとのカードとボタンのラベルは新しい名前のまま', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:resume' in window.__fake.calls.resolve)).toBe(true);
    await renameFake(win, 'Renamed');
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-name')).toHaveText('Renamed');
    await expect(fakeToggle(win)).toHaveAttribute('aria-label', 'Renamedを再開');
  } finally { await closeApp(running); }
});

// @title 停止の確認を開いている間に名前を変えても、確認のあとの停止は新しい名前で扱う
// @check 停止の確認を開いたまま名前を変え、確認に答えて停止が成功しても、カードと「停止しました」の読み上げは新しい名前になる。
test('停止の確認を開いている間に名前を変えても、確認のあとの停止の読み上げは新しい名前', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountRunningFake(win);
    await win.evaluate(() => { window.__fake.calls.confirmGate = new Promise(resolve => { window.__fake.calls.openConfirm = resolve; }); });
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => window.__fake.calls.confirmations.length)).toBe(1);
    await renameFake(win, 'Renamed');
    await win.evaluate(() => window.__fake.calls.openConfirm());
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-name')).toHaveText('Renamed');
    await flushAnnounce(win, 'MARK-R2');
    const sentences = await sentencesOf(win);
    expect(sentences.filter(text => text === 'Renamedを停止しました')).toHaveLength(1);
    expect(sentences.some(text => text.includes('Fake'))).toBe(false);
  } finally { await closeApp(running); }
});

// @title 停止の応答を待つ間に定義が削除されたら、成功も失敗も表示・読み上げしない
// @check 停止の応答を止めたまま定義を削除し、応答が成功でも失敗でも、読み上げも失敗の表示も出ない。
test('停止の応答を待つ間に定義が削除されたら、成功の応答でも失敗の応答でも何も出さない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    for (const outcome of ['resolve', 'reject']) {
      await mountRunningFake(win);
      await fakeToggle(win).click();
      await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
      await win.evaluate(async () => { window.__fake.calls.agents = []; window.__fake.calls.states = []; await window.__fake.mount.load(); });
      await expect(win.locator('#fake-sidebar-root .resident-card')).toHaveCount(0);
      await win.evaluate(outcome => {
        if (outcome === 'resolve') window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
        else window.__fake.calls.reject['resident-agents:stop'](new Error('stop failed'));
      }, outcome);
      await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
      await flushAnnounce(win, `MARK-DEL-${outcome}`);
      expect((await sentencesOf(win)).filter(text => text.includes('停止'))).toEqual([]);
      await expect(win.locator('#fake-sidebar-root .resident-card')).toHaveCount(0);
      await win.evaluate(() => { window.__fake.root?.remove(); document.getElementById('fake-sidebar-root')?.remove(); document.getElementById('fake-outside')?.remove(); });
    }
  } finally { await closeApp(running); }
});

// @title 停止に失敗して自動でやり直している間の通知は、案内を繰り返し読み上げない。起動の失敗から停止の失敗へ変わったときは1回読み上げる
// @check 異常（stop-failed）のまま同じ通知が続いても「停止できませんでした」の読み上げは1回。起動の失敗（異常）から stop-failed へ理由だけが変わったら1回読み上げる。
test('停止の失敗の通知が続いても案内は1回だけ。起動の失敗の異常から停止の失敗へ変わったら1回読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const text = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    await failStop(win);
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    // 定義の保存のあとも状態と理由が変わらない（ランタイムは通知しない）。同じ通知が来ても読み上げは増えない。
    for (let i = 0; i < 2; i++) await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await flushAnnounce(win, 'MARK-ONCE');
    expect((await sentencesOf(win)).filter(sentence => sentence === 'Fakeを停止できませんでした')).toHaveLength(1);

    // 起動の失敗の異常から、理由だけが stop-failed へ変わる（表示キーは error のまま）。
    await win.evaluate(() => { window.__fake.log.length = 0; });
    await apply(win, { status: 'running', stopped: false, termId: 't9', reason: '', error: '' });
    await apply(win, { status: 'error', stopped: false, termId: 't9', reason: 'launch-failed', error: '起動できませんでした。' });
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await flushAnnounce(win, 'MARK-CHANGED');
    const sentences = await sentencesOf(win);
    expect(sentences.filter(sentence => sentence === 'Fakeを停止できませんでした')).toHaveLength(1);
    expect(sentences.filter(sentence => sentence.includes('異常で止まりました'))).toHaveLength(1); // 起動の失敗は今までどおり
    // ほかの理由どうしの変化は読み上げない。
    await win.evaluate(() => { window.__fake.log.length = 0; });
    await apply(win, { status: 'error', stopped: false, termId: 't9', reason: 'cli-missing', error: 'CLI が見つかりません。' });
    await apply(win, { status: 'error', stopped: false, termId: 't9', reason: 'launch-failed', error: '起動できませんでした。' });
    await flushAnnounce(win, 'MARK-OTHER');
    expect((await sentencesOf(win)).filter(sentence => sentence.includes('異常で止まりました') || sentence.includes('停止できませんでした'))).toEqual([]);
  } finally { await closeApp(running); }
});

// @title 停止の失敗の直後の文は、自動でやり直される場合と、やり直されない場合で変える
// @check 停止の要求が受け付けられた（stopped が true）ときの失敗は「停止できませんでした。自動でやり直します。」、受け付けられていないときは「停止できませんでした。もう一度お試しください。」。
test('停止の失敗の直後の文は、要求が受け付けられていれば「自動でやり直します」、受け付けられていなければ「もう一度お試しください」', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await failStop(win); // 停止の要求の保存の通知（stopped: true）が届いたあとの失敗
    await expect(win.locator('#fake-sidebar-root .resident-card-failure')).toHaveText('停止できませんでした。自動でやり直します。');
    await flushAnnounce(win, 'MARK-U22A');
    const accepted = await sentencesOf(win);
    expect(accepted).toContain('自動でやり直します');
    expect(accepted).not.toContain('もう一度お試しください');
    await win.evaluate(() => { window.__fake.root?.remove(); document.getElementById('fake-sidebar-root')?.remove(); document.getElementById('fake-outside')?.remove(); });

    await mountRunningFake(win);
    await fakeToggle(win).click();
    await win.evaluate(() => window.__fake.calls.reject['resident-agents:stop'](new Error('rejected'))); // 要求が受け付けられていない（stopped は false のまま）
    await expect(win.locator('#fake-sidebar-root .resident-card-failure')).toHaveText('停止できませんでした。もう一度お試しください。');
    await flushAnnounce(win, 'MARK-U22B');
    const rejected = await sentencesOf(win);
    expect(rejected).toContain('もう一度お試しください');
    expect(rejected).not.toContain('自動でやり直します');
  } finally { await closeApp(running); }
});

// ---- A173・U28: 停止の失敗の案内は、最新の状態が異常・stop-failed なら、状態の理由の文だけ ----
const STOP_FAILED_TEXT = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
// 読み上げ領域の文は「。」で区切って控えられる。応答の失敗の文の先頭（停止できませんでした）と、状態の理由の文の先頭（Fakeを停止できませんでした）を数える。
const stopFailedSentences = win => win.evaluate(() => window.__fake.sentences().filter(text => text === '停止できませんでした' || text === 'Fakeを停止できませんでした'));

// @title 最初の停止が失敗し、状態の通知（stop-failed）が応答より先に届いても、案内は状態の理由の文1つだけ
// @check 停止の失敗の状態（異常・stop-failed）が先に届いたあと応答が失敗で返っても、カードの失敗の行は出ず、理由の文だけが出る。読み上げは「○○を（理由の文）」の1回で、応答の失敗の文（自動でやり直します）は読まない。そのあと停止できたら「停止しました」を1回読む。
test('停止の失敗の状態が応答より先に届いたら、理由の文だけで案内し、応答の失敗の文は出さず読み上げない。停止できたら1回読む', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await failStopState(win);
    await win.evaluate(() => window.__fake.calls.reject['resident-agents:stop'](new Error('stop failed')));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-failure')).toBeHidden();
    await expect(win.locator('#fake-sidebar-root .resident-card-sub')).toHaveText(STOP_FAILED_TEXT);
    await flushAnnounce(win, 'MARK-A173A');
    const sentences = await stopFailedSentences(win);
    expect(sentences).toEqual(['Fakeを停止できませんでした']); // 名前つきの理由の文が1回だけ
    expect(await sentencesOf(win)).not.toContain('自動でやり直します');
    // 停止の完了を待つ登録は残り、あとで停止できたら1回読む。
    await apply(win, { status: 'stopped', stopped: true, termId: null });
    await flushAnnounce(win, 'MARK-A173A2');
    expect(await stoppedCount(win)).toBe(1);
  } finally { await closeApp(running); }
});

// @title 最初の停止の失敗の応答が先に届いても、あとから stop-failed の状態が届いたら、応答の失敗の文を消して取り下げる
// @check 応答の失敗（自動でやり直します）が先に表示され、まだ読み上げる前に状態（異常・stop-failed）が届くと、失敗の行が消え、その文は読み上げない。読み上げは理由の文の1回だけ。
test('停止の失敗の応答が先に届いても、あとから stop-failed の状態が届けば、応答の失敗の文を消し、未読なら取り下げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' }); });
    await fakeToggle(win).click();
    await apply(win, { status: 'running', stopped: true, termId: 't9' });
    // 応答の失敗と、停止の失敗の状態の通知を、待ちを挟まない同じ流れの中で続けて届ける（読み上げの1秒の待ちが実時間で進んでも、取り下げの前に読み上げられない）。
    const shown = await failThenNotify(win, ['f1'], [{ id: 'f1', status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: STOP_FAILED_TEXT }]);
    expect(shown).toBe(1); // 応答の失敗の行が、状態の通知より先に出ていた（前提）
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(win.locator('#fake-sidebar-root .resident-card-failure')).toBeHidden();
    await flushAnnounce(win, 'MARK-A173B');
    expect(await sentencesOf(win)).not.toContain('自動でやり直します');
    expect(await stopFailedSentences(win)).toEqual(['Fakeを停止できませんでした']);
  } finally { await closeApp(running); }
});

// @title 状態が stop-failed にならない停止の失敗は、今までどおり応答の失敗の文を出して読み上げる
// @check 状態が異常・stop-failed でない（実行中のまま・復元中・保存の失敗など）停止の失敗は、カードに失敗の行を出し、その文を読み上げる。
test('状態が stop-failed にならない停止の失敗は、応答の失敗の文を出して読み上げる', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await win.evaluate(() => window.__fake.calls.reject['resident-agents:stop'](new Error('disk full')));
    await expect(win.locator('#fake-sidebar-root .resident-card-failure')).toHaveText('停止できませんでした。もう一度お試しください。');
    await flushAnnounce(win, 'MARK-A173C');
    expect(await sentencesOf(win)).toContain('もう一度お試しください');
  } finally { await closeApp(running); }
});

// 応答の失敗（停止の応答を失敗で返す）を届け、待ちを挟まずに（タイマーを進めない微小な待ちだけで）失敗の行が出たのを見てから、続けて状態の通知を届ける。
// 実時間に頼らず「読み上げの待ち行列に残っている間に、応答と状態の通知が続けて届く」状況を作る。戻り値は、状態の通知の直前に出ていた失敗の行の数。
const failThenNotify = (win, ids, notices) => win.evaluate(async ({ ids, notices }) => {
  for (const id of ids) window.__fake.calls.reject[`resident-agents:stop:${id}`](new Error('stop failed'));
  const rows = () => [...document.querySelectorAll('#fake-sidebar-root .resident-card-failure')].filter(node => !node.hidden).length;
  for (let i = 0; i < 200 && rows() < ids.length; i++) await Promise.resolve();
  const shown = rows();
  for (const notice of notices) window.__fake.mount.applyChanged(notice);
  return shown;
}, { ids, notices });

// @title 2体の停止の失敗が同じ読み上げ待ちに重なっても、片方の取り下げでもう片方の読み上げは消えない
// @check 常駐2体の最初の停止が、応答の失敗（自動でやり直します）で同時に読み上げ待ちになり、片方だけ停止の失敗の状態（異常・stop-failed）が届くと、その常駐の失敗の行は消えるが、もう片方の行と「自動でやり直します」の読み上げは残り、1回だけ読む。
test('2体の停止の失敗の文が同じ読み上げ待ちに重なっても、片方の取り下げでもう片方の読み上げは消えず、同じ文は1回だけ読む', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const f1 = { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true };
    const f2 = { id: 'f2', status: 'running', termId: 't8', restoring: false, liveConfirmed: true };
    await mountFakeSidebar(win, { state: f1, pane: { displayStatus: 'idle', backgroundWorkRunning: false }, agents: [{ id: 'f1', name: 'Fake', role: '' }, { id: 'f2', name: 'Other', role: '' }] });
    await win.evaluate(states => { window.__fake.calls.states = states; window.__fake.calls.paneReady = true; for (const state of states) window.__fake.mount.applyChanged(state); }, [f1, f2]);
    await fakeToggle(win).nth(0).click();
    await fakeToggle(win).nth(1).click();
    await expect.poll(() => win.evaluate(() => ['f1', 'f2'].every(id => `resident-agents:stop:${id}` in window.__fake.calls.reject))).toBe(true);
    await apply(win, { status: 'running', stopped: true, termId: 't9' });
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f2', status: 'running', stopped: true, termId: 't8' }));
    // 2体とも応答の失敗が先に届き（同じ文が1件にまとまる）、そのあとで f1 だけ停止の失敗の状態が届く。
    const shown = await failThenNotify(win, ['f1', 'f2'], [{ id: 'f1', status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: STOP_FAILED_TEXT }]);
    expect(shown).toBe(2);
    await flushAnnounce(win, 'MARK-A176');
    const failures = win.locator('#fake-sidebar-root .resident-card-failure');
    await expect(failures.nth(0)).toBeHidden(); // f1: 状態の理由の文だけで案内する
    await expect(failures.nth(1)).toHaveText('停止できませんでした。自動でやり直します。'); // f2: 応答の失敗の文のまま
    const retrying = (await sentencesOf(win)).filter(text => text === '自動でやり直します');
    expect(retrying).toHaveLength(1); // f2 の分は読み上げられ、同じ文を続けて2回は読まない
  } finally { await closeApp(running); }
});

async function failStopState(win) {
  await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
  await win.evaluate(() => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' }); });
  await fakeToggle(win).click();
  await apply(win, { status: 'running', stopped: true, termId: 't9' }); // 停止の要求の保存の通知
  await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: STOP_FAILED_TEXT }); // 最初の停止の失敗（応答より先に届く）
}

// @title 実アプリで、最初の停止が失敗しても、カードの表示は1つ・読み上げは1回で、やり直しで停止できたら1回読む
// @check 実ランタイムの通知の順（停止の要求の保存→停止の失敗の状態→応答の失敗）で、カードに失敗の行は出ず理由の文だけ。読み上げは理由の文1回と、やり直しの完了の「停止しました」1回。
test('実アプリで、最初の停止が失敗しても、案内はカード1つ・読み上げ1回で、やり直しで停止できたら「停止しました」を1回読む', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha', '役割')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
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
    await card(win, 'a1').locator('.resident-card-edit').click();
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

const changedHead = '確認している間に状態が変わりました。';
async function openConfirmFake(win, { pane = { displayStatus: 'idle', backgroundWorkRunning: false }, queue = [] } = {}) {
  await mountFakeSidebar(win, { state: RUNNING_FAKE, pane });
  await win.evaluate(([state, queue]) => { window.__fake.calls.paneReady = true; window.__fake.calls.confirmQueue = queue; window.__fake.mount.applyChanged(state); }, [RUNNING_FAKE, queue]);
}
const stopRequests = win => win.evaluate(() => (window.__fake.calls.invoked || []).filter(channel => channel === 'resident-agents:stop').length);
const setPane = (win, patch) => win.evaluate(patch => Object.assign(window.__fake.pane, patch), patch);
const confirmations = win => win.evaluate(() => window.__fake.calls.confirmations.slice());

// @title 確認を開いている間に影響が重く変わったら、最新の文で聞き直す
// @check 確認の間に 待機中→処理中、待機中→入力待ち、処理中→裏作業あり へ変わると、「確認している間に状態が変わりました。」＋最新の文で聞き直し、答えるまで停止の要求を出さない。
test('確認を開いている間に、待機中が処理中・入力待ちへ変わったら、最新の文で聞き直してから停止する', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    for (const [patch, expected] of [
      [{ displayStatus: 'running' }, `${changedHead}「Fake」は処理中です。停止すると、実行中の応答が中断されます。会話は残り、「再開」で続きから始められます。停止しますか？`],
      [{ displayStatus: 'waiting' }, `${changedHead}「Fake」は入力待ちです。停止すると、待っている質問に答えられなくなります。会話は残り、「再開」で続きから始められます。停止しますか？`],
    ]) {
      await openConfirmFake(win);
      await win.evaluate(() => { window.__fake.calls.confirmQueue = [new Promise(resolve => { window.__fake.calls.answerFirst = resolve; })]; });
      await fakeToggle(win).click();
      await expect.poll(async () => (await confirmations(win)).length).toBe(1);
      await setPane(win, patch);
      await win.evaluate(() => { window.__fake.calls.confirmQueue = [true]; window.__fake.calls.answerFirst(true); });
      await expect.poll(async () => (await confirmations(win)).length).toBe(2);
      expect((await confirmations(win))[1]).toBe(expected);
      await expect.poll(() => stopRequests(win)).toBe(1); // 聞き直しに答えたあとの1回だけ
      await win.evaluate(() => { document.getElementById('fake-sidebar-root')?.remove(); document.getElementById('fake-outside')?.remove(); });
    }
  } finally { await closeApp(running); }
});

// @title 確認のあとに影響が軽くなった・名前だけが変わったときは、聞き直さない
// @check 処理中→待機中、名前だけの変更では聞き直さず、停止の要求を1回だけ出す。
test('確認を開いている間に、処理中が待機中へ軽くなった・名前だけ変わったときは、聞き直さずに停止する', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    for (const change of ['lighter', 'rename']) {
      await openConfirmFake(win, { pane: { displayStatus: 'running', backgroundWorkRunning: false } });
      await win.evaluate(() => { window.__fake.calls.confirmQueue = [new Promise(resolve => { window.__fake.calls.answerFirst = resolve; })]; });
      await fakeToggle(win).click();
      await expect.poll(async () => (await confirmations(win)).length).toBe(1);
      if (change === 'lighter') await setPane(win, { displayStatus: 'idle' });
      else await renameFake(win, 'Renamed');
      await win.evaluate(() => window.__fake.calls.answerFirst(true));
      await expect.poll(() => stopRequests(win)).toBe(1);
      expect((await confirmations(win)).length).toBe(1);
      await win.evaluate(() => { document.getElementById('fake-sidebar-root')?.remove(); document.getElementById('fake-outside')?.remove(); });
    }
  } finally { await closeApp(running); }
});

// @title 聞き直している間にまた変わったら、同じ判定を繰り返す。聞き直しでキャンセルすれば停止しない
// @check 待機中→処理中で聞き直している間に入力待ちへ変わると、もう一度聞き直す。そこでキャンセルすると停止の要求を出さず、フォーカスは停止ボタンに残る。
test('聞き直している間にまた変わったら、さらに聞き直す。キャンセルすれば停止せず、フォーカスは停止ボタンのまま', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await openConfirmFake(win);
    await win.evaluate(() => { window.__fake.calls.confirmQueue = [new Promise(resolve => { window.__fake.calls.answerFirst = resolve; })]; });
    await fakeToggle(win).click();
    await expect.poll(async () => (await confirmations(win)).length).toBe(1);
    await setPane(win, { displayStatus: 'running' });
    await win.evaluate(() => { window.__fake.calls.confirmQueue = [new Promise(resolve => { window.__fake.calls.answerSecond = resolve; })]; window.__fake.calls.answerFirst(true); });
    await expect.poll(async () => (await confirmations(win)).length).toBe(2);
    await setPane(win, { displayStatus: 'waiting' }); // 聞き直している間に、また変わる
    await win.evaluate(() => { window.__fake.calls.confirmQueue = [false]; window.__fake.calls.answerSecond(true); });
    await expect.poll(async () => (await confirmations(win)).length).toBe(3);
    expect((await confirmations(win))[2].startsWith(`${changedHead}「Fake」は入力待ちです。`)).toBe(true);
    await settleTurn(win);
    expect(await stopRequests(win)).toBe(0);
    await expect(fakeToggle(win)).toHaveAttribute('aria-label', 'Fakeを停止');
  } finally { await closeApp(running); }
});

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
    await expect(card(win, 'a1').locator('.resident-card-edit')).toBeFocused();
    // 自動で閉じる（狭い幅で常駐ペインを表示）。フォーカスは常駐のペインへ移り、body へ落ちない。
    await running.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(600, 800); });
    await expect.poll(() => win.evaluate(() => Math.round(window.innerWidth))).toBe(600);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await expect.poll(async () => (await sidebarState()).open).toBe(false);
    expect((await sidebarState()).inert).toBe(true);
    // フォーカスの行き先は、表示の最後の描画（requestAnimationFrame）で1回だけ決まる。それまでは閉じたサイドバーの中の要素が残って見えるため、外へ移るのを待つ。
    await expect.poll(() => win.evaluate(() => !!document.activeElement && document.activeElement !== document.body && !document.activeElement.closest('#sidebar'))).toBe(true);
    await win.waitForTimeout(300);
    expect(await win.evaluate(() => document.activeElement === document.body)).toBe(false);
    expect(await insideSidebar()).toBe(false);
    await expectNoEntry();
  } finally { await closeApp(running); }
});

// ---- U23 / A101 / A102 / A103 / A104 / A105（第16回の差し戻し） ----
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

// @title 常駐のペインの状態は、カードの読み上げだけで、格納一覧の読み上げと重ならない
// @check サイドバーを閉じて常駐が入力待ちになると、読み上げ領域には「Alphaが入力待ちになりました」の1文だけが入る（格納一覧の文は入らない）。
test('常駐のペインの入力待ちは、サイドバーを閉じていてもカードの読み上げ1回だけ', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await watchLive(win);
    expect(await win.evaluate(() => document.querySelectorAll('.stash-item').length)).toBe(0); // 常駐は格納一覧に出ない
    await setSidebar(win, false);
    const termId = (await states(win)).find(state => state.id === 'a1').termId;
    await post(running, 'set-status', { termId, waiting: true });
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Alphaが入力待ちになりました']);
    await flushLive(win, 'MARK-U23-R');
    expect(await statusSentences(win)).toEqual(['Alphaが入力待ちになりました']);
  } finally { await closeApp(running); }
});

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
    await win.waitForTimeout(800); // 開閉の遷移の完了と、そのあとのフォーカス移動を待つ
    await expect(win.locator('#menu-btn')).toBeFocused();
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    // 表示中: ペイン。
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    await waitShownPaneFocused(win);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await card(win, 'a1').locator('.resident-card-main').focus();
    await win.keyboard.press('Escape');
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await win.waitForTimeout(800);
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
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await win.waitForTimeout(800);
    await win.locator('.pane .btn-resident-hide').click();
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.resident)).toBe(false);
    await expect(win.locator('#menu-btn')).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 「しまう」の描画を待つ間に別の場所へ移っても、フォーカスを奪わない
// @check 「しまう」の直後（描画の前）に別のボタンへ移ると、描画のあとのフォーカス移動は行われず、移った先に残る。
test('「しまう」の描画を待つ間に別の場所へ移ったら、描画のあとにカードへ戻さない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await win.evaluate(() => {
      hideResidentPane({ focus: 'auto' });
      document.querySelector('#sidebar-settings button').focus(); // 描画（requestAnimationFrame）の前に、利用者が移った
    });
    await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(win.locator('#sidebar-settings button').first()).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 編集画面を閉じたあと、読み込みを待つ間に別の場所へ移ったら、フォーカスを奪わない
// @check 編集画面を閉じて、定義の読み込みの応答を止めている間に別のボタンへ移ると、応答が届いても移った先のまま。移らなければ編集ボタンへ戻る。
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
    // 移らない: 編集ボタンへ戻る。
    await card(win, 'a1').locator('.resident-card-edit').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    await holdRead();
    await win.locator('.resident-close').click();
    await expect(win.locator('.resident-modal')).toHaveCount(0);
    await releaseRead();
    await expect(card(win, 'a1').locator('.resident-card-edit')).toBeFocused();
    // 移る: 移った先のまま。
    await card(win, 'a1').locator('.resident-card-edit').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    await holdRead();
    await win.locator('.resident-close').click();
    await expect(win.locator('.resident-modal')).toHaveCount(0);
    await win.locator('#sidebar-settings button').first().focus();
    await win.evaluate(() => { window.__readRename = 'Alpha-2'; });
    await releaseRead();
    // 読み込みの反映が終わるのを、カードに新しい名前が出ることで待つ（反映のあとも、移った先のまま）。
    await expect(card(win, 'a1').locator('.resident-card-name')).toHaveText('Alpha-2');
    await expect(win.locator('#sidebar-settings button').first()).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 裏作業の有無だけが変わったときの聞き直し
// @check 確認のあとに、状態は同じで裏作業が新しく始まったときだけ聞き直し、答える前は停止の要求を出さない。裏作業が終わっただけのときは聞き直さず、停止の要求を1回だけ出す（処理中・入力待ちの両方）。
test('確認の間に裏作業が始まったときだけ聞き直し、裏作業が終わっただけなら聞き直さない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    for (const status of ['running', 'waiting']) {
      for (const started of [true, false]) {
        await openConfirmFake(win, { pane: { displayStatus: status, backgroundWorkRunning: !started } });
        await win.evaluate(() => { window.__fake.calls.confirmQueue = [new Promise(resolve => { window.__fake.calls.answerFirst = resolve; }), new Promise(resolve => { window.__fake.calls.answerSecond = resolve; })]; });
        await fakeToggle(win).click();
        await expect.poll(async () => (await confirmations(win)).length).toBe(1);
        await setPane(win, { backgroundWorkRunning: started });
        await win.evaluate(() => window.__fake.calls.answerFirst(true));
        if (started) {
          await expect.poll(async () => (await confirmations(win)).length).toBe(2);
          expect((await confirmations(win))[1].startsWith(changedHead)).toBe(true);
          await settleTurn(win);
          expect(await stopRequests(win)).toBe(0); // 聞き直しに答える前は、停止の要求を出さない
          await win.evaluate(() => window.__fake.calls.answerSecond(true));
        }
        await expect.poll(() => stopRequests(win)).toBe(1);
        await settleTurn(win);
        expect((await confirmations(win)).length).toBe(started ? 2 : 1);
        await win.evaluate(() => { document.getElementById('fake-sidebar-root')?.remove(); document.getElementById('fake-outside')?.remove(); });
      }
    }
  } finally { await closeApp(running); }
});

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
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('入力待ち', { timeout: 15000 });
    await dialog.getByRole('button', { name: '停止する' }).click();
    await expect(dialog).toContainText('確認している間に状態が変わりました。');
    expect((await states(win)).find(state => state.id === 'a1').stopped).not.toBe(true); // 答える前は停止の要求を出さない
    await dialog.getByRole('button', { name: 'キャンセル' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(toggle).toBeFocused();
    expect((await states(win)).find(state => state.id === 'a1').stopped).not.toBe(true);
  } finally { await closeApp(running); }
});

// ---- フォーカスを body に残さない（しまう・編集画面を閉じる） ----
// @title しまう常駐ペインの中の要素にフォーカスがあり、要素が消えても、フォーカスは body に残らない
// @check 「しまう」ボタンにフォーカスがある状態で focus 'none' でしまうと、サイドバーが開いていればカードの本体ボタン、閉じていればメニューボタン（利用者の操作と明示したときだけグリッドの通常ペイン）へ移る。別の場所にあったフォーカスは動かさない。
test('しまう常駐ペインの「しまう」ボタンにいて、フォーカスなしでしまっても、フォーカスは body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const showAndFocusHide = async () => {
      await card(win, 'a1').locator('.resident-card-main').click();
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
    await win.waitForTimeout(800);
    await win.locator('.pane .btn-resident-hide').focus();
    await hideQuietly();
    expect(await win.evaluate(() => document.activeElement?.id)).toBe('menu-btn');
    // サイドバーを開き直してカードから表示し、もう一度閉じて、利用者の操作としてしまう。
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await showAndFocusHide();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await win.waitForTimeout(800);
    await win.locator('.pane .btn-resident-hide').focus();
    await hideQuietly(true);
    expect(await win.evaluate(() => document.activeElement?.closest('.pane')?.dataset.id === focusedPaneId && !terminals[focusedPaneId].resident)).toBe(true);
    // 別の場所にあったフォーカスは動かさない。
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await win.locator('#sidebar-settings button').first().focus();
    await hideQuietly();
    await expect(win.locator('#sidebar-settings button').first()).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 編集画面を閉じたとき、戻し先が使えなくても、フォーカスは body に残らない
// @check 編集画面を開いたままサイドバーを閉じ、編集画面を閉じると、フォーカスは body ではなく、グリッドの通常ペインかメニューボタンにある。
test('編集画面を閉じたとき、サイドバーが閉じていて戻し先が使えなくても、フォーカスは body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-edit').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await win.waitForTimeout(800);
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

// @title 入力中に常駐が通常ペインへ戻っても、同じペインに入力が届く
// @check 表示中の常駐ペインで入力しているときに定義の削除の通知が届いても、フォーカスは同じペインに残り、続けて打った文字がそのペインへ届く（サイドバーが開いていても閉じていても）。
for (const sidebarIsOpen of [true, false]) {
  test(`入力中の常駐が通常ペインに戻っても、同じペインへフォーカスが残り、続けて打った文字が届く（サイドバー${sidebarIsOpen ? '開' : '閉'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      await card(win, 'a1').locator('.resident-card-main').click();
      await expect(win.locator('.pane')).toHaveCount(1);
      await waitShownPaneFocused(win);
      const termId = await residentTermId(win);
      if (!sidebarIsOpen) {
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect.poll(() => sidebarInert(win)).toBe(true);
        await win.waitForTimeout(800);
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
      await win.waitForTimeout(500); // 描画の最後の requestAnimationFrame のあとも動かない
      expect(await isSamePane()).toBe(true);
      await win.keyboard.type('zq');
      await expect.poll(() => inputsFor(win, termId)).toContain('zq');
    } finally { await closeApp(running); }
  });
}

// @title 「しまう」ボタンにいたまま常駐が通常ペインへ戻っても、body に残らない
// @check 「しまう」ボタンにフォーカスがあるときに定義の削除の通知が届くと、フォーカスは body ではなく、カードの本体ボタンかグリッドのペインにある。
test('「しまう」ボタンにフォーカスがあるまま常駐が通常ペインに戻っても、フォーカスは body に残らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    const termId = await residentTermId(win);
    await win.locator('.pane .btn-resident-hide').focus();
    await sendDeletionNotices(running, 'a1', termId);
    await expect(win.locator('.pane')).toHaveCount(2);
    await win.waitForTimeout(500);
    expect(await win.evaluate(() => !!document.activeElement && document.activeElement !== document.body)).toBe(true);
  } finally { await closeApp(running); }
});

// @title ブラウザの広く表示へ入るとき、途中でカードや別のペインへフォーカスが移らない
// @check 表示中の常駐の「しまう」ボタンにフォーカスがあるまま広く表示へ入っても、その間にカードの本体ボタンやグリッドのペインへフォーカスが移らない。
test('常駐の表示中にブラウザの広く表示へ入るとき、途中でカードや別のペインへフォーカスが移らない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await openBrowser(win);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await win.locator('.pane .btn-resident-hide').focus();
    await win.evaluate(() => {
      window.__focusins = [];
      document.addEventListener('focusin', e => {
        const el = e.target;
        window.__focusins.push(el.closest?.('.resident-card-main') ? 'card' : el.closest?.('.pane') ? 'pane' : 'other');
      }, true);
      enterInternalBrowserWide();
    });
    await expect(win.locator('#root')).toHaveClass(/\binternal-browser-wide\b/);
    await win.waitForTimeout(500);
    expect(await win.evaluate(() => window.__focusins.filter(kind => kind !== 'other'))).toEqual([]);
  } finally { await closeApp(running); }
});

// ---- 第17回の差し戻し（U23 / A106 / A107 / A108） ----
// @title 同じ名前の格納ペイン2つが同時に入力待ちになっても、読み上げ領域で区別して両方伝える
// @check サイドバーを閉じて、同じ名前（Task-A）の格納ペイン2つが同時に入力待ちになると、読み上げ領域に両方の文が入り、ペインの番号で区別できる。同名が無いときの文は「Task-Aが入力待ちになりました」のまま。
test('同じ名前の格納ペイン2つが同時に入力待ちになったら、両方を区別して読み上げ領域へ伝える', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await watchLive(win);
    const ids = await win.evaluate(async () => {
      const a = tree.order[0];
      const b = (await addPane(null, { noClaude: true })).paneId;
      terminals[a].apiTitle = 'Task-A';
      terminals[b].apiTitle = 'Task-A';
      stashPane(a);
      stashPane(b);
      return [a, b];
    });
    for (const id of ids) await waitPaneIdle(win, id);
    await setSidebar(win, false);
    const termIds = await win.evaluate(ids => ids.map(id => terminals[id].termId), ids);
    await Promise.all(ids.map(id => setWaiting(running, id, true)));
    await expect.poll(async () => (await statusSentences(win)).length, { timeout: 10000 }).toBe(2);
    const sentences = await statusSentences(win);
    expect(new Set(sentences).size).toBe(2);
    for (const termId of termIds) expect(sentences.some(text => text.startsWith('Task-A') && text.includes(`ペイン ${termId}`) && text.endsWith('入力待ちになりました'))).toBe(true);
    // 同名が無くなれば、番号を添えない文に戻る。
    for (const id of ids) await setWaiting(running, id, false);
    for (const id of ids) await waitPaneIdle(win, id);
    await win.evaluate(id => { terminals[id].apiTitle = 'Task-B'; updateStashItem(id); }, ids[1]);
    await win.evaluate(() => { window.__liveLog = []; });
    await Promise.all(ids.map(id => setWaiting(running, id, true)));
    await expect.poll(async () => (await statusSentences(win)).length, { timeout: 10000 }).toBe(2);
    expect((await statusSentences(win)).sort()).toEqual(['Task-Aが入力待ちになりました', 'Task-Bが入力待ちになりました']);
  } finally { await closeApp(running); }
});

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
      await win.waitForTimeout(500);
      expect(await win.evaluate(() => !!document.activeElement && document.activeElement !== document.body)).toBe(true);
    } finally { await closeApp(running); }
  });
}

// @title 格納ペインを最後に選んでから編集を開き、サイドバーが閉じてから編集を閉じても、グリッドの通常ペインへ移る
// @check 格納ペインを選んだあとに編集画面を開き、サイドバーを閉じて編集画面を閉じると、グリッドに通常ペインがあるので、メニューボタンではなくそのペインにフォーカスがある。
test('格納ペインを最後に選んで編集を閉じたとき、グリッドに通常ペインがあれば、メニューボタンではなくそのペインへ移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const ids = await win.evaluate(async () => {
      const grid = tree.order[0];
      const stashed = (await addPane(null, { noClaude: true })).paneId;
      stashPane(stashed);
      focusPane(stashed);
      return { grid, stashed };
    });
    await card(win, 'a1').locator('.resident-card-edit').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await win.waitForTimeout(800);
    await win.locator('.resident-close').click();
    await expect(win.locator('.resident-modal')).toHaveCount(0);
    await expect.poll(() => win.evaluate(() => document.activeElement?.closest('.pane')?.dataset.id ?? null), { timeout: 5000 }).toBe(ids.grid);
  } finally { await closeApp(running); }
});

// @title 通常ペインが0枚から、表示中の常駐が通常のペインとして残ったとき、「しまう」にいたならそのペインの入力欄へは移らない
// @check 通常ペインをすべて格納し、サイドバーを閉じて常駐を表示し、「しまう」ボタンにフォーカスがあるまま定義の削除の通知が届くと（利用者の操作によらない）、フォーカスは通常のペインとして残ったそのペインの入力欄ではなくメニューボタンにあり、続けて打った文字はどの端末へも届かない。
test('通常ペインが0枚の状態から常駐が通常のペインとして残ったとき、「しまう」にいたなら通常ペインの入力欄へ移らず、メニューボタンへ移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await win.evaluate(() => { for (const id of tree.order.slice()) stashPane(id); });
    expect(await win.evaluate(() => tree.order.length)).toBe(0);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    const termId = await residentTermId(win);
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await win.waitForTimeout(800);
    await win.locator('.pane .btn-resident-hide').focus();
    await sendDeletionNotices(running, 'a1', termId);
    await expect.poll(() => win.evaluate(termId => Object.values(terminals).some(t => !t.resident && String(t.termId) === String(termId)), termId), { timeout: 5000 }).toBe(true);
    await win.waitForTimeout(500);
    expect(await win.evaluate(() => document.activeElement?.id)).toBe('menu-btn');
    await recordTerminalInput(win);
    await win.keyboard.type('zq');
    await win.waitForTimeout(300);
    expect(await win.evaluate(() => window.__inputs)).toEqual([]);
  } finally { await closeApp(running); }
});

// フォーカスの移動（focusin）を、どの要素へ入ったか分かる文字列で記録する。
const watchFocusins = win => win.evaluate(() => {
  window.__focusins = [];
  document.addEventListener('focusin', e => {
    const el = e.target;
    const item = el.closest?.('.stash-item');
    window.__focusins.push(el.closest?.('.resident-card-main') ? 'card'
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
  await card(win, 'a1').locator('.resident-card-main').click();
  await waitShownPaneFocused(win);
  return stashed;
}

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
    await win.waitForTimeout(500);
    expect(await focusinLog(win)).toEqual([`pane:${stashed}`]);
    expect(await win.evaluate(id => document.activeElement?.closest('.pane')?.dataset.id === id, stashed)).toBe(true);
  } finally { await closeApp(running); }
});

// @title 常駐の表示中にブラウザの「広く表示」をキーボードで押しても、フォーカスは1回だけで、そのボタンに残る
// @check 常駐の表示中に広く表示のボタンへフォーカスして Enter を押すと、フォーカスの移動はそのボタンへの1回以下で、最後もそのボタンにある。
test('常駐の表示中にブラウザの広く表示をキーボードで押すと、フォーカスは広く表示のボタンに残り、ほかへ動かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await openBrowser(win);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await wideButton(win).focus();
    await watchFocusins(win);
    await win.keyboard.press('Enter');
    await expect(win.locator('#root')).toHaveClass(/\binternal-browser-wide\b/);
    await win.waitForTimeout(500);
    expect((await focusinLog(win)).filter(kind => kind !== 'wide')).toEqual([]);
    expect((await focusinLog(win)).length).toBeLessThanOrEqual(1);
    await expect(wideButton(win)).toBeFocused();
  } finally { await closeApp(running); }
});

// @title 入力していない常駐が通常ペインへ戻るとき、同じボタンへフォーカスが2回入らない
// @check 常駐の表示中に、格納ペインの「ターミナルを表示」ボタンへフォーカスして定義の削除の通知が届くと、フォーカスの移動はその格納項目のボタンへの1回だけで、最後もそのボタンにある。
test('常駐が通常ペインへ戻るとき、格納項目のボタンにあったフォーカスは1回だけ戻る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const stashed = await stashThenShowResident(win);
    const termId = await residentTermId(win);
    await win.locator(`.stash-item[data-id="${stashed}"] .btn-stash-toggle`).focus();
    await watchFocusins(win);
    await sendDeletionNotices(running, 'a1', termId);
    await expect(win.locator('.pane')).toHaveCount(2);
    await win.waitForTimeout(500);
    expect((await focusinLog(win)).filter(kind => kind.startsWith('stash:'))).toHaveLength(1);
    expect(await win.evaluate(id => document.activeElement?.closest('.stash-item')?.dataset.id === id && document.activeElement.classList.contains('btn-stash-toggle'), stashed)).toBe(true);
  } finally { await closeApp(running); }
});

// ---- 第17回・再レビューの差し戻し（A107 / A110 / A111） ----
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

// @title 常駐を表示したまま編集を閉じたとき、サイドバーが閉じていても、表示中の常駐の入力欄へは移らない
// @check 常駐を表示したまま編集画面を開き、サイドバーが閉じてから編集画面を閉じると、通常ペインが画面に無いのでメニューボタンへ移る（表示中の常駐の入力欄へは移らない）。
test('常駐の表示中に編集画面を閉じたとき、サイドバーが閉じていれば、常駐の入力欄ではなくメニューボタンへ移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await card(win, 'a1').locator('.resident-card-edit').click();
    await expect(win.locator('.resident-modal')).toBeVisible();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await win.waitForTimeout(800);
    await watchFocusKinds(win);
    await win.locator('.resident-close').click();
    await expect(win.locator('.resident-modal')).toHaveCount(0);
    await expect.poll(() => activeKind(win), { timeout: 5000 }).toBe('menu');
    await win.waitForTimeout(500);
    expect(await activeKind(win)).toBe('menu');
    expect((await focusKinds(win)).filter(kind => kind.endsWith('-pane'))).toEqual([]);
  } finally { await closeApp(running); }
});

// @title 表示中の常駐の停止を、サイドバーが閉じたあとに確定しても、終了するペインを経由せずメニューボタンへ移る
// @check 常駐を表示して停止の確認を開き、サイドバーが閉じてから「停止する」を押すと、フォーカスは常駐のペイン・通常ペインのどちらへも入らず、メニューボタンに残る。
test('表示中の常駐の停止を、サイドバーが閉じたあとに確定しても、フォーカスは終了するペインを経由せずメニューボタンへ移る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await card(win, 'a1').locator('.resident-card-toggle').click();
    const dialog = win.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await watchFocusKinds(win);
    await dialog.getByRole('button', { name: '停止する' }).click();
    await expect.poll(async () => (await states(win)).find(state => state.id === 'a1').status, { timeout: 30000 }).not.toBe('running');
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(0);
    await win.waitForTimeout(500);
    expect(await activeKind(win)).toBe('menu');
    expect((await focusKinds(win)).filter(kind => kind.endsWith('-pane'))).toEqual([]);
  } finally { await closeApp(running); }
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
  await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('入力待ち', { timeout: 15000 });
  await watchFocusKinds(win);
  await dialog.getByRole('button', { name: '停止する' }).click();
  await expect(dialog).toContainText('確認している間に状態が変わりました。');
  return dialog;
}

// @title 停止の確認を聞き直すとき、カードの停止ボタンへ一度も戻らず、最後のキャンセルのあとで1回だけ戻る
// @check 確認を開いたまま入力待ちへ変わり「停止する」を押すと聞き直し、その間フォーカスはカードの停止ボタンへ入らない。キャンセルで閉じると停止ボタンへ1回だけ戻る（一覧が作り直された場合も）。
for (const rebuild of [false, true]) {
  test(`停止の確認の聞き直しの間、カードの停止ボタンへ戻らず、キャンセルのあとで1回だけ戻る（一覧の作り直し${rebuild ? 'あり' : 'なし'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      const dialog = await reaskStopConfirm(running, { rebuild });
      await win.waitForTimeout(300);
      expect(await focusKinds(win)).not.toContain('toggle'); // 聞き直す間は、確認の外へ動かさない
      await expect(dialog.getByRole('button', { name: 'キャンセル' })).toBeFocused();
      await dialog.getByRole('button', { name: 'キャンセル' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(card(win, 'a1').locator('.resident-card-toggle')).toBeFocused();
      await win.waitForTimeout(300);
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

// @title 格納中の常駐が通常ペインへ戻るとき、グリッドの通常ペインのボタンのフォーカスを失わない
// @check 常駐を表示せず、グリッドの通常ペインのヘッダーのボタンにフォーカスがあるとき、定義の削除の通知で常駐が通常ペインへ戻っても、フォーカスは同じペインの同じボタンにある。
test('格納中の常駐が通常ペインに戻っても、グリッドの通常ペインのヘッダーのボタンにあったフォーカスは同じボタンへ戻る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const target = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    const termId = await residentTermId(win);
    await waitAddedPaneFocused(win, target);
    await win.locator(`.pane[data-id="${target}"] .btn-split`).focus();
    await sendDeletionNotices(running, 'a1', termId);
    await expect(win.locator('.pane')).toHaveCount(3);
    await win.waitForTimeout(500);
    expect(await win.evaluate(id => document.activeElement?.closest('.pane')?.dataset.id === id && document.activeElement.classList.contains('btn-split'), target)).toBe(true);
  } finally { await closeApp(running); }
});

// @title 別の常駐の「しまう」ボタンにフォーカスがあるまま、格納中の常駐が通常ペインへ戻っても、その「しまう」に残る
// @check 常駐Bを表示してその「しまう」ボタンにフォーカスがあるとき、格納中の常駐Aの定義の削除の通知が届いても、フォーカスは常駐Bの「しまう」ボタンにある。
test('別の常駐の「しまう」にフォーカスがあるまま格納中の常駐が通常ペインへ戻っても、フォーカスはその「しまう」に残る', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha'), residentDefinition('a2', 'Beta')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 2);
    await card(win, 'a2').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    const termId = (await states(win)).find(state => state.id === 'a1').termId;
    await win.locator('.pane .btn-resident-hide').focus();
    await sendDeletionNotices(running, 'a1', termId);
    await expect.poll(() => win.evaluate(termId => Object.values(terminals).some(t => String(t.termId) === String(termId) && !t.resident), termId)).toBe(true);
    await win.waitForTimeout(500);
    expect(await win.evaluate(() => document.activeElement?.classList.contains('btn-resident-hide') && terminals[document.activeElement.closest('.pane').dataset.id].resident === true)).toBe(true);
  } finally { await closeApp(running); }
});

// ---- 第18回・レビューの差し戻し（A112 / A113 / A114） ----
const shownPaneHasFocus = win => win.evaluate(() => !!paneFocusMode?.selectedId && document.activeElement?.closest('.pane')?.dataset.id === paneFocusMode.selectedId);
const focusIsBody = win => win.evaluate(() => !document.activeElement || document.activeElement === document.body);

// @title 常駐への入力中に通常ペインが追加・終了されても、フォーカスは常駐の入力欄に残り、打った文字が届く
// @check 常駐を表示して入力中に、自動化（API）で通常ペインを追加する（格納される）・格納中の通常ペインを終了すると、フォーカスは常駐のペインの入力欄に残り、続けて打った文字が常駐のペインへ届く。
for (const sidebarIsOpen of [true, false]) {
  test(`常駐への入力中に通常ペインが追加・終了されても、フォーカスは常駐の入力欄に残り、続けて打った文字が届く（サイドバー${sidebarIsOpen ? '開' : '閉'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      await card(win, 'a1').locator('.resident-card-main').click();
      await waitShownPaneFocused(win);
      const termId = await residentTermId(win);
      await recordTerminalInput(win);
      if (!sidebarIsOpen) {
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect.poll(() => sidebarInert(win)).toBe(true);
        await win.waitForTimeout(800);
        await waitShownPaneFocused(win);
      }
      // 追加: グリッドには置かれず格納される。
      const added = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
      expect(await win.evaluate(id => tree.stashOrder.includes(id) && !tree.order.includes(id), added)).toBe(true);
      await win.waitForTimeout(300);
      expect(await shownPaneHasFocus(win)).toBe(true);
      await win.keyboard.type('zq');
      await expect.poll(() => inputsFor(win, termId)).toContain('zq');
      // 終了: 格納中の通常ペインを閉じる。
      await win.evaluate(id => closePane(id, { force: true, skipConfirm: true }), added);
      await expect.poll(() => win.evaluate(id => !terminals[id], added)).toBe(true);
      await win.waitForTimeout(300);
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
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await win.evaluate(() => document.activeElement?.blur());
    const added = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
    await win.waitForTimeout(300);
    expect(await focusIsBody(win)).toBe(true);
    await win.evaluate(id => closePane(id, { force: true, skipConfirm: true }), added);
    await expect.poll(() => win.evaluate(id => !terminals[id], added)).toBe(true);
    await win.waitForTimeout(300);
    expect(await focusIsBody(win)).toBe(true);
  } finally { await closeApp(running); }
});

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
    await card(win, 'a1').locator('.resident-card-main').click();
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
      await win.waitForTimeout(200);
      expect(await focusedIs(index === count - 1 ? 'btn-stash-toggle' : 'btn-stash-down')).toBe(true);
    }
    // 上へ: 先頭の1つ手前までは同じ「上へ移動」に残り、先頭に着いて無効になったら「ターミナルを表示」へ移る。
    await win.locator(`.stash-item[data-id="${first}"] .btn-stash-up`).focus();
    for (let index = count - 2; index >= 0; index -= 1) {
      await win.keyboard.press('Enter');
      await expect.poll(indexOfFirst).toBe(index);
      await win.waitForTimeout(200);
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
    await win.waitForTimeout(500);
    expect(await focusIsBody(win)).toBe(false);
  } finally { await closeApp(running); }
});

// @title サイドバーを開く間に別の場所へフォーカスを移したら、開き終わっても奪わない
// @check サイドバーを開く操作の直後に常駐のペインへフォーカスを移すと、開き終わったあとも、フォーカスは常駐のペインにある（動きを減らす設定でも同じ）。移さなければ、先頭の項目へ移る。
for (const reduced of [false, true]) {
  test(`サイドバーを開く間に別の場所へ移ったら奪わず、移さなければ先頭の項目へ移る（${reduced ? '動きを減らす' : '通常'}）`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')]);
    const { win } = running;
    try {
      await waitResidentsRunning(running, 1);
      if (reduced) await win.emulateMedia({ reducedMotion: 'reduce' });
      await card(win, 'a1').locator('.resident-card-main').click();
      await waitShownPaneFocused(win);
      await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
      await expect.poll(() => sidebarInert(win)).toBe(true);
      await win.waitForTimeout(800);
      // メニューボタンで開く操作の直後（開き終わる前）に、利用者がペインへフォーカスを移す。
      await win.evaluate(() => { document.getElementById('menu-btn').focus(); setSidebarOpen(true); focusPane(paneFocusMode.selectedId); });
      await win.waitForTimeout(1000);
      expect(await shownPaneHasFocus(win)).toBe(true);
      // 移さなければ、先頭の項目へ移る（メニューボタンで開く、ふだんの動き）。
      await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
      await expect.poll(() => sidebarInert(win)).toBe(true);
      await win.waitForTimeout(800);
      await win.locator('#menu-btn').click();
      await expect.poll(() => win.evaluate(() => !!document.activeElement?.closest('#sidebar-menu'))).toBe(true);
      // フォーカスが失われているときも、先頭の項目へ移る。
      await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
      await expect.poll(() => sidebarInert(win)).toBe(true);
      await win.waitForTimeout(800);
      await win.evaluate(() => { document.activeElement?.blur(); setSidebarOpen(true); });
      await expect.poll(() => win.evaluate(() => !!document.activeElement?.closest('#sidebar-menu'))).toBe(true);
    } finally { await closeApp(running); }
  });
}

// @title 表示中の常駐のペインの状態バッジは読み上げの対象にせず、通常のペインのバッジは対象のまま
// @check 常駐のペインの見出しの状態バッジに role="status" と aria-live は付かず、aria-label は残る。入力待ちになるとカード側の文が1回だけ入る。通常のペインのバッジは role="status" と aria-live="polite" のまま。常駐が通常のペインになったあとは、そのバッジに role="status" が付く。
test('常駐ペインの状態バッジには live の属性が付かず、カード側の文は1回だけ。通常のペインのバッジは今のまま', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const badge = id => win.evaluate(id => {
      const el = document.querySelector(`.pane[data-id="${id}"] .pane-status`);
      return el ? { role: el.getAttribute('role'), live: el.getAttribute('aria-live'), label: el.getAttribute('aria-label') } : null;
    }, id);
    const normalId = await win.evaluate(() => tree.order.find(id => !terminals[id].resident));
    expect(await badge(normalId)).toMatchObject({ role: 'status', live: 'polite' });
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    const residentId = await win.evaluate(() => paneFocusMode.selectedId);
    await watchLive(win);
    const termId = await residentTermId(win);
    await post(running, 'set-status', { termId, waiting: true });
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Alphaが入力待ちになりました']);
    await expect.poll(async () => (await badge(residentId)).label).toBe('ステータス: 入力待ち');
    expect(await badge(residentId)).toMatchObject({ live: null });
    expect((await badge(residentId)).role).not.toBe('status');
    await flushLive(win, 'MARK-A114');
    expect(await statusSentences(win)).toEqual(['Alphaが入力待ちになりました']);
    // 通常のペインになったあとは、通常のバッジ。
    await sendDeletionNotices(running, 'a1', termId);
    await expect.poll(() => win.evaluate(() => Object.values(terminals).filter(t => t.resident).length)).toBe(0);
    await expect.poll(() => badge(residentId)).toMatchObject({ role: 'status', live: 'polite' });
    expect(await badge(normalId)).toMatchObject({ role: 'status', live: 'polite' });
  } finally { await closeApp(running); }
});

// ---- 第18回・再レビューの差し戻し（入力中のペイン自身が閉じたとき） ----
// フォーカスが body にあるか、閉じたペイン以外のターミナルの入力欄にあるか。続けて打った文字が届いたペインの数も数える。
const typedReaches = async (win, termIds) => {
  await win.keyboard.type('qz');
  await win.waitForTimeout(300);
  const reached = [];
  for (const id of termIds) if ((await inputsFor(win, id)).includes('qz')) reached.push(id);
  return reached;
};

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
    await win.waitForTimeout(300);
    await win.locator(`.pane[data-id="${closing}"] .xterm-helper-textarea`).focus();
    await recordTerminalInput(win);
    await win.evaluate(id => closePane(id, { force: true }), closing);
    await expect.poll(() => win.evaluate(id => !terminals[id], closing)).toBe(true);
    await win.waitForTimeout(500);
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
    await win.waitForTimeout(500);
    expect(await shownPaneHasFocus(win)).toBe(false);
    expect(await typedReaches(win, [residentTermId2])).toEqual([]);
  } finally { await closeApp(running); }
});

// @title 常駐への入力中に別の通常ペインが閉じても、常駐の入力欄に残る
// @check 常駐を表示して入力中に、グリッドに無い通常ペインが終了しても、フォーカスは常駐のペインにあり、続けて打った文字が常駐のペインへ届く。
test('常駐への入力中に別の通常ペインが閉じても、常駐の入力欄に残り、続けて打った文字が届く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    const termId = await residentTermId(win);
    const stashed = await win.evaluate(() => tree.stashOrder.find(id => !terminals[id].resident));
    await recordTerminalInput(win);
    await win.evaluate(id => closePane(id, { force: true }), stashed);
    await expect.poll(() => win.evaluate(id => !terminals[id], stashed)).toBe(true);
    await win.waitForTimeout(300);
    expect(await shownPaneHasFocus(win)).toBe(true);
    expect(await typedReaches(win, [termId])).toEqual([termId]);
  } finally { await closeApp(running); }
});

// ---- 第19回・レビューの差し戻し（A112 の残り / A116 / A117） ----
// @title 表示中の常駐の停止が完了するまで、サイドバーは外れず、操作ボタンへフォーカスが入り直さない
// @check 表示中の常駐の停止を確定してから「再開」に変わるまで、同じ操作ボタンへの focusin が増えず、サイドバーの要素は #root から外れずフォーカスもそのまま。
test('表示中の常駐の停止を確定してから「再開」に変わるまで、操作ボタンへの focusin は増えず、サイドバーも外れない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-main').click();
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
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

// @title 描画しても、サイドバーは #root の先頭のまま並びが変わらない
// @check render() を呼んでも、サイドバーは外れず先頭にあり、その後ろにグリッド、最後にアプリ内ブラウザの順で並ぶ。サイドバーを一度外した状態（初回）では先頭へ付け直される。
test('render() はサイドバーを付けたまま、後ろの子だけを差し替える。外れていれば先頭へ付け直す', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    const order = () => win.evaluate(() => Array.from(document.getElementById('root').children).map(el => el.id || el.className.split(' ')[0]));
    const before = await order();
    expect(before[0]).toBe('sidebar');
    await win.evaluate(() => {
      const root = document.getElementById('root');
      window.__sidebarNode = document.getElementById('sidebar');
      window.__gridNode = root.querySelector('.grid');
      window.__removed = [];
      new MutationObserver(records => { for (const record of records) for (const node of record.removedNodes) window.__removed.push(node.id || node.className); }).observe(root, { childList: true });
      render();
    });
    await win.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    expect(await order()).toEqual(before);
    expect(await win.evaluate(() => document.getElementById('sidebar') === window.__sidebarNode)).toBe(true);
    expect(await win.evaluate(() => window.__removed.includes('sidebar'))).toBe(false);
    expect(await win.evaluate(() => document.querySelector('#root .grid') !== window.__gridNode)).toBe(true); // グリッドは今までどおり作り直す
    // サイドバーが外れているとき（初回など）は、先頭へ付け直す。
    await win.evaluate(() => { document.getElementById('sidebar').remove(); render(); });
    expect(await order()).toEqual(before); // 外れていたサイドバーは作り直され、先頭に付く（#sidebar は1つだけ）
    expect(await win.evaluate(() => document.querySelectorAll('#sidebar').length)).toBe(1);
  } finally { await closeApp(running); }
});

// @title 表示中の常駐ペインの状態の変化を、その間だけ読み上げ領域で伝える
// @check 表示中に実行中・完了・見守り中へ変わると「Alphaが…になりました」を1回ずつ、入力待ちはカードの1回だけ。しまっている間と、表示した瞬間は伝えない。
test('表示中の常駐の見出しのバッジが実行中・完了・見守り中へ変わると1回ずつ伝え、入力待ちは1回だけ。しまっている間は伝えない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    const alpha = card(win, 'a1');
    await alpha.locator('.resident-card-main').click();
    await expect(alpha.locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    await waitShownPaneFocused(win);
    const paneId = await win.evaluate(() => paneFocusMode.selectedId);
    await watchLive(win);
    const termId = await residentTermId(win);
    const startRunning = () => win.evaluate(id => { terminals[id].lastOutputTime = Date.now(); recomputeStatus(id); }, paneId);
    // 実行中（出力があった直後だけ。時間がたてば表示なしへ戻る）。
    await startRunning();
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Alphaが実行中になりました']);
    await waitPaneIdle(win, paneId);
    await setNote(win, paneId, 'done');
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Alphaが実行中になりました', 'Alphaが完了になりました']);
    await setNote(win, paneId, 'watching');
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Alphaが実行中になりました', 'Alphaが完了になりました', 'Alphaが見守り中になりました']);
    await setNote(win, paneId, null); // 表示なしへ戻る変化は伝えない
    // 入力待ちは、カードの読み上げの1回だけ（見出しのバッジの文は重ならない）。
    await post(running, 'set-status', { termId, waiting: true });
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toHaveLength(4);
    await flushLive(win, 'MARK-A116-1');
    const afterWaiting = await statusSentences(win);
    expect(afterWaiting).toEqual(['Alphaが実行中になりました', 'Alphaが完了になりました', 'Alphaが見守り中になりました', 'Alphaが入力待ちになりました']);
    await post(running, 'set-status', { termId, waiting: false });
    await expect.poll(() => win.evaluate(id => terminals[id].displayStatus, paneId)).not.toBe('waiting');
    await waitPaneIdle(win, paneId);
    // しまっている間は、実行中になっても伝えない。表示し直した瞬間も伝えない。
    await win.locator('.pane .btn-resident-hide').click();
    await expect.poll(() => win.evaluate(() => !!paneFocusMode?.resident)).toBe(false);
    await startRunning();
    await flushLive(win, 'MARK-A116-2');
    expect(await statusSentences(win)).toEqual(afterWaiting);
    await alpha.locator('.resident-card-main').click();
    await waitShownPaneFocused(win);
    await flushLive(win, 'MARK-A116-3');
    expect(await statusSentences(win)).toEqual(afterWaiting);
  } finally { await closeApp(running); }
});

// ---- A117: 停止・再開の完了の読み上げは、進行中の定義の読み込みが終わるまで待つ ----
const gateReads = (win, count) => win.evaluate(count => {
  const calls = window.__fake.calls;
  calls.gateOpen = [];
  calls.readGates = Array.from({ length: count }, (_, index) => new Promise(resolve => { calls.gateOpen[index] = resolve; }));
}, count);
const openGate = (win, index) => win.evaluate(index => window.__fake.calls.gateOpen[index](), index);
const startLoad = win => win.evaluate(() => { window.__fake.loads = [...(window.__fake.loads || []), window.__fake.mount.load()]; });
const finishLoads = win => win.evaluate(() => Promise.all(window.__fake.loads || []).then(() => undefined));
const completionSentences = win => win.evaluate(() => window.__fake.sentences().filter(text => /停止しました|再開しました/.test(text)));
const stoppedState = { id: 'f1', status: 'stopped', termId: null };

// @title 停止の応答が先、定義の読み込みがあとなら、停止の完了の読み上げは新しい名前になる
// @check 読み込みの途中で停止の応答が返っても、読み込みが終わるまで読み上げず、終わったあとに新しい名前で1回読み上げる。カードの表示は応答の時点で変わる。
test('停止の応答が先で定義の読み込みがあとでも、「停止しました」は新しい名前で、読み込みの終わりまで待つ', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
    await gateReads(win, 1);
    await win.evaluate(() => { window.__fake.calls.agents = [{ id: 'f1', name: 'Renamed', role: '' }]; window.__fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }]; });
    await startLoad(win);
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(fakeToggle(win)).toHaveAttribute('aria-label', 'Fakeを再開'); // カードの表示は読み込みを待たず応答の時点で変わる
    await flushAnnounce(win, 'MARK-A117-1');
    expect(await completionSentences(win)).toEqual([]);
    await openGate(win, 0);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A117-2');
    expect(await completionSentences(win)).toEqual(['Renamedを停止しました']);
  } finally { await closeApp(running); }
});

// @title 再開の応答が先、定義の読み込みがあとなら、再開の完了の読み上げは新しい名前になる
// @check 読み込みの途中で再開が完了しても、読み込みが終わるまで読み上げず、終わったあとに新しい名前で1回読み上げる。
test('再開の応答が先で定義の読み込みがあとでも、「再開しました」は新しい名前で、読み込みの終わりまで待つ', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, { state: stoppedState, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:resume' in window.__fake.calls.resolve)).toBe(true);
    await gateReads(win, 1);
    const resumed = { id: 'f1', status: 'running', termId: 't9', liveConfirmed: true, restoring: false };
    await win.evaluate(resumed => { window.__fake.calls.agents = [{ id: 'f1', name: 'Renamed', role: '' }]; window.__fake.calls.states = [resumed]; window.__fake.calls.paneReady = true; }, resumed);
    await startLoad(win);
    await win.evaluate(resumed => window.__fake.calls.resolve['resident-agents:resume']([resumed]), resumed);
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await flushAnnounce(win, 'MARK-A117-3');
    expect(await completionSentences(win)).toEqual([]);
    await openGate(win, 0);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A117-4');
    expect(await completionSentences(win)).toEqual(['Renamedを再開しました']);
  } finally { await closeApp(running); }
});

// @title 読み込みが失敗したときは手元の名前で、定義が削除されたときは読み上げない
// @check 待っている間の読み込みが失敗したら、手元の定義の名前で「停止しました」を1回読み上げる。読み込みで定義が無くなっていれば読み上げない。
test('定義の読み込みが失敗したら手元の名前で停止の完了を読み上げ、削除されていたら読み上げない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    for (const outcome of ['failed', 'deleted']) {
      await mountRunningFake(win);
      await fakeToggle(win).click();
      await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
      await gateReads(win, 1);
      await win.evaluate(outcome => {
        if (outcome === 'failed') window.__fake.calls.readFails = true;
        else { window.__fake.calls.agents = []; window.__fake.calls.states = []; }
      }, outcome);
      await startLoad(win);
      await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
      await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
      await flushAnnounce(win, `MARK-A117-${outcome}-1`);
      expect(await completionSentences(win)).toEqual([]);
      await openGate(win, 0);
      await finishLoads(win);
      await flushAnnounce(win, `MARK-A117-${outcome}-2`);
      expect(await completionSentences(win)).toEqual(outcome === 'failed' ? ['Fakeを停止しました'] : []);
      await win.evaluate(() => { document.getElementById('fake-sidebar-root')?.remove(); document.getElementById('fake-outside')?.remove(); });
    }
  } finally { await closeApp(running); }
});

// @title 待っている間に別の読み込みが始まったら最後の読み込みまで待つ。次の操作が始まったら古い完了は読み上げない
// @check 最初の読み込みが終わっても、あとから始まった読み込みが終わるまで読み上げず、最新の名前で読み上げる。待つ間に再開が始まったら、停止の完了は読み上げない。
test('あとから始まった読み込みが終わるまで待ち、待つ間に次の操作が始まったら古い完了は読み上げない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    // 追い越し: 1つ目の読み込みが終わっても、あとの読み込みが終わるまで読み上げない。
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
    await gateReads(win, 2);
    await win.evaluate(() => { window.__fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }]; });
    await startLoad(win);
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await startLoad(win);
    await win.evaluate(() => { window.__fake.calls.agents = [{ id: 'f1', name: 'Latest', role: '' }]; });
    await openGate(win, 0);
    await flushAnnounce(win, 'MARK-A117-5');
    expect(await completionSentences(win)).toEqual([]);
    await openGate(win, 1);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A117-6');
    expect(await completionSentences(win)).toEqual(['Latestを停止しました']);
    await win.evaluate(() => { document.getElementById('fake-sidebar-root')?.remove(); document.getElementById('fake-outside')?.remove(); });
    // 次の操作: 待つ間に再開を押したら、古い停止の完了は読み上げない。
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
    await gateReads(win, 1);
    await win.evaluate(() => { window.__fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }]; });
    await startLoad(win);
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await expect(fakeToggle(win)).toHaveAttribute('aria-label', 'Fakeを再開');
    await win.evaluate(() => { delete window.__fake.calls.resolve['resident-agents:resume']; });
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:resume' in window.__fake.calls.resolve)).toBe(true);
    await openGate(win, 0);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A117-7');
    expect(await completionSentences(win)).toEqual([]);
  } finally { await closeApp(running); }
});

// ---- 第19回・再レビューの差し戻し（A119〜A124）。状態の変化の読み上げは residentSidebar.js の1か所で決める ----
// 偽のサイドバーの「ペイン」は、表示文（label）と、実際に見えているか（visible）を答える。変えたら sync() で反映する。
const FAKE_LIVE = { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true };
async function mountStatusFake(win, state, pane = {}) {
  await mountFakeSidebar(win, { state, pane: { displayStatus: 'idle', backgroundWorkRunning: false, label: '', visible: true, ...pane } });
  await win.evaluate(state => { window.__fake.calls.paneReady = true; window.__fake.mount.applyChanged(state); }, state);
}
const setFakePane = (win, patch) => win.evaluate(patch => { Object.assign(window.__fake.pane, patch); window.__fake.mount.sync(); }, patch);
const waitingCount = win => win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeが入力待ちになりました').length);

// @title 入力待ちは、見出しが先でもカードが先でも1回だけ読み上げる
// @check 再開の直後に CLI の生存確認の前に入力待ちになり、見出し側で読んだあと確認が届いても、カード側で重ねて読まない。
test('生存確認の前に見出しが入力待ちになったら見出しで1回読み、確認が届いてもカードで重ねて読まない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountStatusFake(win, { ...FAKE_LIVE, liveConfirmed: false });
    await setFakePane(win, { displayStatus: 'waiting', label: '入力待ち' });
    await expect.poll(() => waitingCount(win)).toBe(1);
    await flushAnnounce(win, 'MARK-A119-1'); // 文が読み上げ領域へ反映されたあとで、生存確認が届く
    await win.evaluate(state => window.__fake.mount.applyChanged(state), FAKE_LIVE);
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('入力待ち');
    await flushAnnounce(win, 'MARK-A119-2');
    expect(await waitingCount(win)).toBe(1);
  } finally { await closeApp(running); }
});

// @title カードが先に入力待ちを読んだら、見出しが重ねて読まない。入力待ちを抜けてまた入力待ちになれば読む
// @check 隠れている間にカードが入力待ちを読み、見えるようになっても読まない。入力待ち→処理中→入力待ちは2回読み、処理中の「実行中」も1回読む。
test('カードが先に読んだ入力待ちは見出しで重ねて読まず、入力待ち→処理中→入力待ちは2回読む', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountStatusFake(win, FAKE_LIVE, { visible: false });
    await setFakePane(win, { displayStatus: 'waiting', label: '入力待ち' }); // 隠れていても、カードの状態が入力待ちになったので読む
    await expect.poll(() => waitingCount(win)).toBe(1);
    await setFakePane(win, { visible: true }); // 見えるようになった瞬間は読まない
    await flushAnnounce(win, 'MARK-A119-3');
    expect(await waitingCount(win)).toBe(1);
    await setFakePane(win, { displayStatus: 'running', label: '実行中' });
    await expect.poll(() => win.evaluate(() => window.__fake.sentences().filter(text => text === 'Fakeが実行中になりました').length)).toBe(1);
    await setFakePane(win, { displayStatus: 'waiting', label: '入力待ち' });
    await expect.poll(() => waitingCount(win)).toBe(2);
    await flushAnnounce(win, 'MARK-A119-4');
    expect(await waitingCount(win)).toBe(2);
  } finally { await closeApp(running); }
});

// @title 隠れている間の表示文の変化は読まず、見えるようになった瞬間も読まない
// @check 見えていない間に実行中へ変わっても読まず、見えるようになった瞬間にも読まない。そのあと見えている間に変わった文は読む。定義の読み直しでは読まない。
test('見えていない間の表示文の変化は読まず、見えるようになったあとの変化から読む。読み直しでは読まない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountStatusFake(win, FAKE_LIVE, { visible: false });
    await setFakePane(win, { displayStatus: 'running', label: '実行中' });
    await setFakePane(win, { visible: true });
    await flushAnnounce(win, 'MARK-A119-5');
    expect((await sentencesOf(win)).filter(text => text.includes('になりました'))).toEqual([]);
    await setFakePane(win, { displayStatus: 'idle', label: '完了' });
    await expect.poll(() => sentencesOf(win)).toContain('Fakeが完了になりました');
    await win.evaluate(async () => { window.__fake.pane.label = '見守り中'; await window.__fake.mount.load(); }); // 読み直しでは読まない
    await flushAnnounce(win, 'MARK-A119-6');
    expect((await sentencesOf(win)).filter(text => text.includes('になりました'))).toEqual(['Fakeが完了になりました']);
  } finally { await closeApp(running); }
});

// @title ブラウザの全面表示で隠れている間の常駐の状態の変化は読まない（実アプリ）
// @check 狭い幅でブラウザを全面表示している間に実行中へ変わっても読まず、全面表示を閉じた瞬間も読まない。そのあと見えている間の実行中は1回読む。
test('ブラウザの全面表示で隠れている常駐の実行中は読み上げず、見えるようになってからの変化は読む', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    await waitShownPaneFocused(win);
    const paneId = await win.evaluate(() => paneFocusMode.selectedId);
    // 全面表示になる幅（560px 未満）は、ウィンドウの最小幅（600px）より狭いため、最小幅を外してから狭める。
    // 幅を変えると端末の大きさが変わり、CLI が画面を描き直した出力で「実行中」になることがある（見えている間の本当の変化）。
    // その遅れた出力が確かめの途中で状態を変えないよう、幅の変更と出力の落ち着きの確認を、監視を始める前に済ませる。
    await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setMinimumSize(300, 300));
    const outputBeforeResize = await win.evaluate(id => terminals[id].lastOutputTime || 0, paneId);
    await setWindowWidth(running, 500);
    await waitWidth(win, 500);
    // 描き直しの出力が実際に届くのを待つ（待ちは握りつぶさない）。そのあと、待機中で、最後の出力から十分に時間が経つまで待つ。
    await expect.poll(() => win.evaluate(([id, before]) => (terminals[id].lastOutputTime || 0) > before, [paneId, outputBeforeResize]), { timeout: 20000 }).toBe(true);
    await expect.poll(() => win.evaluate(id => terminals[id].displayStatus === 'idle' && Date.now() - (terminals[id].lastOutputTime || 0) > 500, paneId), { timeout: 20000 }).toBe(true);
    // ここから監視を始める。以降の状態の変化は、テストが注入したものだけ。
    await watchLive(win);
    await win.evaluate(() => setInternalBrowserOpen(true));
    await expect(win.locator('#root')).toHaveClass(/internal-browser-overlay/);
    const startRunning = () => win.evaluate(id => { terminals[id].lastOutputTime = Date.now(); recomputeStatus(id); }, paneId);
    await startRunning();
    await expect.poll(() => win.evaluate(id => terminals[id].displayStatus, paneId)).toBe('running');
    await waitPaneIdle(win, paneId);
    await win.evaluate(() => setInternalBrowserOpen(false));
    await expect(win.locator('#root')).not.toHaveClass(/internal-browser-overlay/);
    await flushLive(win, 'MARK-A119-7');
    // 全面表示で隠れている間の「実行中」は読み上げていない。
    expect(await statusSentences(win)).toEqual([]);
    await startRunning();
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Alphaが実行中になりました']);
  } finally { await closeApp(running); }
});

// @title 注記の更新は、確定した状態で1回だけ反映し、途中の文を読まない
// @check 入力待ちの印が先に付いている常駐へ注記「完了」を送っても、「完了になりました」は読まず、確定した「入力待ち」だけを1回読む。
test('terminal:title の注記の更新は、状態の再計算のあとに1回だけ反映する', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(card(win, 'a1').locator('.resident-card-badge')).toHaveText('待機中', { timeout: 15000 });
    await waitShownPaneFocused(win);
    const paneId = await win.evaluate(() => paneFocusMode.selectedId);
    const termId = await residentTermId(win);
    await watchLive(win);
    // 再計算の前の状態（入力待ちの印だけが先に付いている）を作る。表示の状態はまだ待機中のまま。
    await win.evaluate(id => { terminals[id].externalWaiting = true; }, paneId);
    const response = await post(running, 'set-title', { termId, title: 'Alpha task', paneNote: 'done' });
    expect(response.ok).toBe(true);
    await expect.poll(() => statusSentences(win), { timeout: 10000 }).toEqual(['Alphaが入力待ちになりました']);
    await flushLive(win, 'MARK-A120');
    expect(await statusSentences(win)).toEqual(['Alphaが入力待ちになりました']);
  } finally { await closeApp(running); }
});

// ---- A122: 終わる常駐ペイン自身のターミナルで入力していたときは、フォーカスを動かさない ----
const focusIsLost = win => win.evaluate(() => !document.activeElement || document.activeElement === document.body);
for (const sidebarIsOpen of [true, false]) {
  for (const reason of ['予期しない終了', '停止の完了']) {
    test(`常駐で入力中に${reason}になっても、フォーカスは通常のペインやカードへ移らない（サイドバー${sidebarIsOpen ? '開' : '閉'}）`, async () => {
      const running = await launch([residentDefinition('a1', 'Alpha')]);
      const { win } = running;
      try {
        await waitResidentsRunning(running, 1);
        await card(win, 'a1').locator('.resident-card-main').click();
        await waitShownPaneFocused(win);
        const normal = await win.evaluate(() => Object.keys(terminals).find(id => !terminals[id].resident));
        const normalTermId = await win.evaluate(id => terminals[id].termId, normal);
        if (!sidebarIsOpen) {
          await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
          await expect.poll(() => sidebarInert(win)).toBe(true);
          await win.waitForTimeout(800);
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
        await win.waitForTimeout(500);
        // 予期しない終了は自動復旧で新しい常駐ペインへ移ることがある。通常のペインやカードへ移っていないことを確かめる（停止の完了は復旧しないので、body のまま）。
        expect(await win.evaluate(normal => { const el = document.activeElement; return !!el && (!!el.closest(`.pane[data-id="${normal}"], .stash-item[data-id="${normal}"], .resident-card`)); }, normal)).toBe(false);
        if (reason === '停止の完了') expect(await focusIsLost(win)).toBe(true);
        await win.keyboard.type('zq');
        await win.waitForTimeout(200);
        expect(await inputsFor(win, normalTermId)).toBe('');
      } finally { await closeApp(running); }
    });
  }
}

// @title 完了の読み上げを待つ間に定義が削除されたら、読み上げを取り消す（A124）
// @check 停止の応答のあと、定義の読み込みを待っている間に削除の通知が届くと、読み込みが終わっても「停止しました」を読み上げない。
test('完了の読み上げを待つ間に削除の通知が届いたら、読み込みが終わっても読み上げない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => win.evaluate(() => 'resident-agents:stop' in window.__fake.calls.resolve)).toBe(true);
    await gateReads(win, 1);
    await win.evaluate(() => { window.__fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }]; });
    await startLoad(win);
    await win.evaluate(() => window.__fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]));
    await expect.poll(() => win.evaluate(() => window.__fake.mount.isOperating('f1'))).toBe(false);
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', deleted: true })); // 読み込みの結果にはまだ定義が残っている
    await openGate(win, 0);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A124');
    expect(await completionSentences(win)).toEqual([]);
  } finally { await closeApp(running); }
});

// ---- 第20回・差し戻し（A125 / A127） ----
const loadFails = win => win.evaluate(() => { window.__fake.calls.readError = '定義を読み込めませんでした。'; return window.__fake.mount.load(); });
const loadRecovers = win => win.evaluate(() => { window.__fake.calls.readError = null; return window.__fake.mount.load(); });
const sentenceCount = (win, text) => win.evaluate(text => window.__fake.sentences().filter(s => s === text).length, text);

// @title 定義の読み込みに失敗してカードが無くても、見えている常駐の状態の変化は読み上げる（A125）
// @check 常駐を表示したまま定義の読み込みが失敗しカードが消えても、実行中・完了を1回ずつ読み上げ、読み込みが直ってカードが戻っても重ねて読まない。
test('読み込みの失敗でカードが無い間も、見出しの状態の変化は読み上げ、カードが戻っても重ねて読まない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountStatusFake(win, FAKE_LIVE);
    await loadFails(win);
    await expect(win.locator('#fake-sidebar-root .resident-card')).toHaveCount(0);
    await setFakePane(win, { displayStatus: 'running', label: '実行中' });
    await expect.poll(() => sentenceCount(win, 'Fakeが実行中になりました')).toBe(1);
    await setFakePane(win, { displayStatus: 'idle', label: '完了' });
    await expect.poll(() => sentenceCount(win, 'Fakeが完了になりました')).toBe(1);
    await loadRecovers(win);
    await expect(win.locator('#fake-sidebar-root .resident-card')).toHaveCount(1);
    await setFakePane(win, {});
    await flushAnnounce(win, 'MARK-A125-1');
    expect([await sentenceCount(win, 'Fakeが実行中になりました'), await sentenceCount(win, 'Fakeが完了になりました')]).toEqual([1, 1]);
  } finally { await closeApp(running); }
});

// @title カードが無い間の入力待ちは見出しが1回だけ読み、カードが戻っても重ねない（A125）
// @check 読み込みの失敗中に入力待ちになったら1回だけ読み、読み込みが直っても、同じ入力待ちが続く間は読まない。
test('読み込みの失敗中に入力待ちになっても1回だけ読み、カードが戻っても重ねて読まない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountStatusFake(win, FAKE_LIVE);
    await loadFails(win);
    await setFakePane(win, { displayStatus: 'waiting', label: '入力待ち' });
    await expect.poll(() => waitingCount(win)).toBe(1);
    await loadRecovers(win);
    await expect(win.locator('#fake-sidebar-root .resident-card-badge')).toHaveText('入力待ち');
    await setFakePane(win, {});
    await flushAnnounce(win, 'MARK-A125-2');
    expect(await waitingCount(win)).toBe(1);
  } finally { await closeApp(running); }
});

// ---- A127: 再開の応答待ちの間の終了は、ふだんの予期しない終了と同じに復旧待ちを登録する ----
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
    await expect(card(win, 'a1').locator('.resident-card-main')).toHaveAttribute('aria-disabled', 'false', { timeout: 20000 });
  } else {
    await card(win, 'a1').locator('.resident-card-main').click();
    await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
    await gateOperationReply(running, 'stop');
    await confirmStopOnCard(win, card(win, 'a1'));
    await expect(card(win, 'a1').locator('.resident-card-toggle')).toHaveText('停止しています…');
    return;
  }
  await card(win, 'a1').locator('.resident-card-main').click();
  await expect(win.locator('.pane .resident-pane-name')).toHaveText('Alpha');
}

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

// @title 停止の応答待ちの間に表示中のペインが終了しても、復旧待ちを登録しない（A127 / A130）
// @check 利用者の停止の操作中にペインが終了したら、終了の直後に復旧待ちが登録されておらず、あとからペインができても表示しない。
test('停止の応答待ちの間にペインが終了しても、復旧待ちを登録せず、新しいペインを表示しない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    // 復旧待ちの登録（arm）を数える。停止の応答は止めたまま、旧ペインが終了した直後に登録が無いことを確かめる。
    await win.evaluate(() => { window.__armCalls = []; const arm = residentHandoff.arm.bind(residentHandoff); residentHandoff.arm = (...args) => { window.__armCalls.push(args[0]); return arm(...args); }; });
    await startOperationWithShownPane(running, 'stop');
    // 停止の処理そのものは実行済みで、応答だけを止めている。ペインが片付いた直後（登録は片付けの中で同期的に行われる）を確かめる。
    await expect.poll(() => shownResidentCount(win), { timeout: 20000 }).toBe(0);
    expect(await win.evaluate(() => window.__armCalls)).toEqual([]);
    await win.waitForTimeout(1500);
    expect(await shownResidentCount(win)).toBe(0);
  } finally { await releaseOperationReply(running, 'stop').catch(() => {}); await closeApp(running); }
});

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
      await card(win, 'a1').locator('.resident-card-main').click();
      await waitShownPaneFocused(win);
      await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
      if (layout === 'サイドバーを閉じている') {
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect.poll(() => sidebarInert(win)).toBe(true);
        await win.waitForTimeout(800);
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
      await win.waitForTimeout(500);
      expect(await focusIsLost(win)).toBe(false);
    } finally {
      await closeApp(running);
    }
  });
}

// ---- A133: 復旧でフォーカスが失われたときの行き先は、その常駐のカードが見えていればカードの本体ボタン ----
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
      await card(win, 'a1').locator('.resident-card-main').click();
      await waitShownPaneFocused(win);
      await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
      for (const id of layout.collapse) {
        if (await win.locator(`#${id}:not(.collapsed) .sidebar-section-toggle`).count()) await win.locator(`#${id}:not(.collapsed) .sidebar-section-toggle`).click();
        await expect(win.locator(`#${id}.collapsed`)).toHaveCount(1);
      }
      if (!layout.sidebarOpen) {
        await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
        await expect.poll(() => sidebarInert(win)).toBe(true);
        await win.waitForTimeout(800);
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
      await win.waitForTimeout(500);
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
      await win.waitForTimeout(300);
      expect(await win.evaluate(() => window.__inputs)).toEqual([]);
    } finally { await closeApp(running); }
  });
}

// ---- A135: 押しっぱなしのキーが、押し始めた場所と別の場所（常駐・別のペイン・カード）へ届かない ----
// 押し続けは CDP の Input.dispatchKeyEvent（autoRepeat: true）で作る。renderer では event.repeat が true の keydown になる。
const KEY_PARAMS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
};
async function holdKey(win, key, { repeats = 6, settle = 500 } = {}) {
  const cdp = await win.context().newCDPSession(win);
  try {
    const params = KEY_PARAMS[key];
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params });
    // 押し始めの操作で動くフォーカスが落ち着いてから、押し続けの繰り返しを送る。
    await win.waitForTimeout(settle);
    for (let i = 0; i < repeats; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...params });
      await win.waitForTimeout(40);
    }
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: params.key, code: params.code, windowsVirtualKeyCode: params.windowsVirtualKeyCode });
    await win.waitForTimeout(300);
  } finally { await cdp.detach().catch(() => {}); }
}
const allInputs = win => win.evaluate(() => (window.__inputs || []).map(i => i.data).join(''));

// 常駐を表示し、通常のペイン（格納される）を1つ足し、左サイドバーを開いた状態にする。戻り値は格納された通常ペインの ID。
async function showResidentWithStashedPane(running) {
  const { win } = running;
  await waitResidentsRunning(running, 1);
  const added = await win.evaluate(async () => (await addPane(null, { noClaude: true })).paneId);
  await card(win, 'a1').locator('.resident-card-main').click();
  await waitShownPaneFocused(win);
  await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
  await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
  await expect(win.locator(`.stash-item[data-id="${added}"] .btn-close`)).toBeVisible();
  await recordTerminalInput(win);
  await win.waitForTimeout(500);
  return added;
}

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
    await win.waitForTimeout(500);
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
    await win.waitForTimeout(300);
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

// @title 「しまう」を Enter で押し続けても、常駐が再び表示されず、どの端末へも届かない（A135）
// @check 表示中の常駐の「しまう」を Enter で押し続けると、しまわれたまま（カードの本体ボタンが押されて再表示されない）で、どの端末へも1文字も送られない。
test('「しまう」を Enter で押し続けても、常駐が再び表示されず、端末へ届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await showResidentWithStashedPane(running);
    await win.locator('.btn-resident-hide').focus();
    await holdKey(win, 'Enter');
    expect(await shownResidentCount(win)).toBe(0);
    expect(await allInputs(win)).toBe('');
  } finally { await closeApp(running); }
});

// @title ターミナルの入力欄で Enter を押し続けたときは、繰り返しがそのまま届く（A135）
// @check 常駐のターミナルの入力欄で Enter を押し続けると、繰り返しの分も端末へ届く（押し始めが入力欄なら遮らない）。
test('ターミナルの入力欄で Enter を押し続けたときは、繰り返しが今までどおり届く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await showResidentWithStashedPane(running);
    await win.evaluate(() => { window.__repeats = 0; window.addEventListener('keydown', e => { if (e.repeat && e.key === 'Enter') window.__repeats += 1; }, true); });
    await win.locator('.pane .xterm-helper-textarea').focus();
    await win.evaluate(() => { window.__inputs = []; });
    await holdKey(win, 'Enter', { repeats: 6, settle: 200 });
    expect(await win.evaluate(() => window.__repeats)).toBe(6);
    expect((await allInputs(win)).length).toBeGreaterThanOrEqual(7);
  } finally { await closeApp(running); }
});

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
    await win.waitForTimeout(300);
    expect(await win.evaluate(() => window.__clicks)).toEqual([]);
  } finally { await closeApp(running); }
});

// ---- A135 追補: Escape・ターミナル以外の入力欄・常駐の表示中の行き先 ----
const focusWhere = win => win.evaluate(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return 'body';
  if (el.classList.contains('resident-card-main') && el.closest('.resident-card')?.dataset.id === 'a1') return 'card';
  if (el.id === 'menu-btn') return 'menu';
  return `other:${el.tagName}.${el.className}`;
});

// @title サイドバーのボタンで Escape を押し続けてサイドバーを閉じても、常駐の端末へ ESC が届かない（A135 追補）
// @check 常駐を表示してサイドバーのボタンにフォーカスがある状態で Escape を押し続けると、サイドバーは閉じ、常駐を含むどの端末へも ESC が1つも送られない。
test('サイドバーのボタンで Escape を押し続けてサイドバーを閉じても、ESC が端末へ届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    const added = await showResidentWithStashedPane(running);
    await win.locator(`.stash-item[data-id="${added}"] .btn-stash-restore`).focus();
    await holdKey(win, 'Escape');
    expect(await win.evaluate(() => sidebarOpen)).toBe(false);
    expect(await allInputs(win)).toBe('');
  } finally { await closeApp(running); }
});

// @title ターミナルの入力欄で Escape を押し続けたときは、今までどおり届く（A135 追補）
// @check 常駐のターミナルの入力欄で Escape を押し続けると、繰り返しの分も ESC が端末へ届く。
test('ターミナルの入力欄で Escape を押し続けたときは、繰り返しが今までどおり届く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')]);
  const { win } = running;
  try {
    await showResidentWithStashedPane(running);
    await win.locator('.pane .xterm-helper-textarea').focus();
    await win.evaluate(() => { window.__inputs = []; });
    await holdKey(win, 'Escape', { repeats: 6, settle: 200 });
    expect((await allInputs(win)).split('\x1b').length - 1).toBeGreaterThanOrEqual(7);
  } finally { await closeApp(running); }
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
    await holdKey(win, 'Enter', { repeats: 6, settle: 200 });
    expect(await win.evaluate(() => document.activeElement.classList.contains('xterm-helper-textarea'))).toBe(true);
    // 最初の Enter 自身の文字（押した瞬間にフォーカスが移ったため新しい対象へ届く1個）とフォーカスの報告は届いてよい。押し続けた繰り返し（6回）は届かない。
    expect((await allInputs(win)).split('\r').length - 1).toBeLessThanOrEqual(1);
  } finally { await closeApp(running); }
});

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
    await win.waitForTimeout(500);
    expect(['card', 'menu']).toContain(await focusWhere(win));
    await win.evaluate(() => { window.__inputs = []; });
    await win.keyboard.press('Enter');
    await win.waitForTimeout(300);
    expect(await allInputs(win)).toBe('');
  } finally { await closeApp(running); }
});

// ---- 第23回: 記録の無い繰り返し・同じ名前の別のキー・自動でしまう経路の行き先 ----
// CDP の押し始めを送らず、繰り返し（autoRepeat）だけを送る。別の WebContents（アプリ内ブラウザのページ）で押し始めて、アプリ側へフォーカスが移った状況を模す。
async function repeatOnly(win, key, { repeats = 6 } = {}) {
  const cdp = await win.context().newCDPSession(win);
  try {
    const params = KEY_PARAMS[key];
    for (let i = 0; i < repeats; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...params });
      await win.waitForTimeout(40);
    }
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: params.key, code: params.code, windowsVirtualKeyCode: params.windowsVirtualKeyCode });
    await win.waitForTimeout(300);
  } finally { await cdp.detach().catch(() => {}); }
}

for (const key of ['Enter', ' ', 'Escape']) {
  // @title 押し始めをアプリが見ていない繰り返し（アプリ内ブラウザのページで押し始めたもの）は、常駐の端末へ届かない（A139）
  // @check 常駐のターミナルの入力欄にフォーカスがある状態で、押し始めの keydown が無い Enter・Space・Escape の繰り返しだけが届いても、端末へ1つも送られない。
  test(`押し始めの無い ${key === ' ' ? 'Space' : key} の繰り返しは、常駐の端末へ届かない`, async () => {
    const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
    const { win } = running;
    try {
      await showResidentWithStashedPane(running);
      await win.locator('.pane .xterm-helper-textarea').focus();
      await win.evaluate(() => { window.__inputs = []; });
      await repeatOnly(win, key);
      expect(await allInputs(win)).toBe('');
    } finally { await closeApp(running); }
  });
}

// @title 通常の Enter でカードを押したまま、テンキーの Enter を押して離しても、通常の Enter の繰り返しが端末へ届かない（A140）
// @check カードを Enter で押して常駐の端末へフォーカスが移り、押したままテンキーの Enter を押して離したあとも、通常の Enter の繰り返し（6回）は端末へ届かない。
test('通常の Enter でカードを押したまま、テンキーの Enter を押して離しても、通常の Enter の繰り返しが端末へ届かない', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  const cdp = await win.context().newCDPSession(win);
  try {
    await waitResidentsRunning(running, 1);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await recordTerminalInput(win);
    await card(win, 'a1').locator('.resident-card-main').focus();
    const normal = KEY_PARAMS.Enter;
    const numpad = { key: 'Enter', code: 'NumpadEnter', windowsVirtualKeyCode: 13, text: '\r', location: 3 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...normal });
    await waitShownPaneFocused(win);
    await win.waitForTimeout(500);
    // 押したまま、テンキーの Enter を押して離す（端末へ1回の Enter が届くのは、利用者が押した分なので正しい）。
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...numpad });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'NumpadEnter', windowsVirtualKeyCode: 13, location: 3 });
    await win.evaluate(() => { window.__inputs = []; });
    for (let i = 0; i < 6; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...normal });
      await win.waitForTimeout(40);
    }
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await win.waitForTimeout(300);
    expect(await allInputs(win)).toBe('');
  } finally { await cdp.detach().catch(() => {}); await closeApp(running); }
});

// 通常ペインを1つ足してから常駐を表示し（通常ペインは格納される）、サイドバーを閉じて、「しまう」へフォーカスを置く。
async function showResidentWithGridPaneAndClosedSidebar(running) {
  const { win } = running;
  await waitResidentsRunning(running, 1);
  await win.evaluate(async () => { await addPane(null, { noClaude: true }); });
  await card(win, 'a1').locator('.resident-card-main').click();
  await waitShownPaneFocused(win);
  await expect.poll(async () => (await states(win)).find(s => s.id === 'a1')?.liveConfirmed, { timeout: 30000 }).toBe(true);
  await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
  await expect.poll(() => sidebarInert(win)).toBe(true);
  await win.waitForTimeout(800);
  await win.locator('.pane .btn-resident-hide').focus();
}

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
    await win.waitForTimeout(500);
    expect(await win.evaluate(() => document.activeElement?.id)).toBe('menu-btn');
    await recordTerminalInput(win);
    await win.keyboard.type('zq');
    await win.keyboard.press('Enter');
    await win.waitForTimeout(300);
    expect(await win.evaluate(() => window.__inputs)).toEqual([]);
  } finally { await closeApp(running); }
});

// @title フォーカスを失ったときの行き先に端末の入力欄を使うのは、利用者がその場で操作したときだけ（A141）
// @check 通常ペインがグリッドにある状態で、既定ではメニューボタン（サイドバーが開いていればカードの本体ボタン）へ移り、利用者の操作だと明示したときだけ通常ペインの入力欄へ移る。「しまう」を押したときは通常ペインの入力欄へ移る。
test('フォーカスを失ったときの行き先は、既定では端末の入力欄を使わず、利用者の操作と明示したときだけ使う', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await win.evaluate(async () => { await addPane(null, { noClaude: true }); });
    await win.evaluate(() => setSidebarOpen(false, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(true);
    await win.waitForTimeout(800);
    const where = () => win.evaluate(() => (document.activeElement?.classList.contains('xterm-helper-textarea') ? 'terminal' : document.activeElement?.id || 'body'));
    await win.evaluate(() => { document.activeElement?.blur(); focusAfterResidentHidden('a1'); });
    expect(await where()).toBe('menu-btn');
    await win.evaluate(() => { document.activeElement?.blur(); focusAfterResidentHidden('a1', { userInitiated: true }); });
    expect(await where()).toBe('terminal');
    // サイドバーが開いて見えていれば、既定はカードの本体ボタン。
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await win.evaluate(() => { document.activeElement?.blur(); focusAfterResidentHidden('a1'); });
    expect(await win.evaluate(() => document.activeElement?.classList.contains('resident-card-main'))).toBe(true);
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
    await win.waitForTimeout(500);
    expect(await win.evaluate(() => document.activeElement?.id)).toBe('menu-btn');
    await win.evaluate(() => { window.__inputs = []; });
    await win.keyboard.type('zq');
    await win.keyboard.press('Enter');
    await win.waitForTimeout(300);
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

// ---- 第23回の追補: 狭いウィンドウでカードから表示したときのフォーカスの動き・HTTP API の格納 ----
// @title 狭いウィンドウでカードを Enter で押したとき、フォーカスはメニューボタンを経由せず、常駐の入力欄へ1回だけ動く（A144）
// @check 幅600でサイドバーを開き、カードを Enter で押して常駐を表示すると、フォーカスの移動は常駐の入力欄への1回だけ（メニューボタンへは入らない）。
test('幅600でカードを Enter で押したとき、フォーカスは常駐の入力欄へ1回だけ動く', async () => {
  const running = await launch([residentDefinition('a1', 'Alpha')], { isolatedProfile: true });
  const { win } = running;
  try {
    await waitResidentsRunning(running, 1);
    await setWindowWidth(running, 600);
    await waitWidth(win, 600);
    await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
    await expect.poll(() => sidebarInert(win)).toBe(false);
    await win.waitForTimeout(500);
    await card(win, 'a1').locator('.resident-card-main').focus();
    await win.evaluate(() => {
      window.__focusLog = [];
      document.addEventListener('focusin', e => window.__focusLog.push(e.target.id || (e.target.classList.contains('xterm-helper-textarea') ? 'xterm-helper-textarea' : e.target.className || e.target.tagName)), true);
    });
    await win.keyboard.press('Enter');
    await waitShownPaneFocused(win);
    await win.waitForTimeout(500);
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
    await win.waitForTimeout(500);
    await card(win, 'a1').locator('.resident-card-main').focus();
    await win.evaluate(() => {
      const id = Object.keys(terminals).find(key => terminals[key].resident);
      showResidentPane(id);
      hideResidentPane({ focus: 'caller' });
    });
    await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await win.waitForTimeout(300);
    expect(await win.evaluate(() => { const el = document.activeElement; return el?.id || `${el?.tagName}.${el?.className}|inert=${document.getElementById('sidebar')?.inert}|open=${sidebarOpen}`; })).toBe('menu-btn');
  } finally { await closeApp(running); }
});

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
      await card(win, 'a1').locator('.resident-card-main').click();
      await waitShownPaneFocused(win);
      await win.evaluate(() => setSidebarOpen(true, { focusFirst: false }));
      await expect.poll(() => sidebarInert(win)).toBe(false);
      await win.waitForTimeout(500);
      await card(win, 'a1').locator('.resident-card-main').focus();
      const before = await win.evaluate(() => Object.keys(terminals).length);
      await recordTerminalInput(win);
      const response = await post(running, 'new-pane', { noClaude: true, stashed: true });
      expect(response.ok).toBe(true);
      await expect.poll(() => win.evaluate(() => Object.keys(terminals).length)).toBe(before + 1);
      await win.waitForTimeout(800);
      const where = await win.evaluate(() => (document.activeElement?.classList.contains('xterm-helper-textarea') ? 'terminal' : document.activeElement?.classList.contains('resident-card-main') ? 'card' : document.activeElement?.id || 'body'));
      expect(where).not.toBe('terminal');
      expect(where).toBe('card');
      await expect(card(win, 'a1').locator('.resident-card-main')).toBeFocused(); // 元のカードの本体ボタンに残っている（どちらの幅でも）
      await win.evaluate(() => { window.__inputs = []; });
      await win.keyboard.type('zq');
      await win.waitForTimeout(300);
      expect(await win.evaluate(() => window.__inputs.filter(i => /[zq]/.test(i.data)))).toEqual([]);
    } finally { await closeApp(running); }
  });
}

// @title 見守り札の有無でペイン番号の表示幅を切り替える
// @check 386〜420px は見守り中だけ番号を隠し、385px 以下は常に隠す。
test('見守り札のあるヘッダーだけ420px以下でペイン番号を隠す', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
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
  } finally { await closeApp(running); }
});

// @title 常駐カードの見守り行と操作ボタンの余白
// @check 見守り行とボタンの間を役割と行の間より広くし、見守り解除で元の高さへ戻す。
test('見守り行の下側は上側より広く、hiddenでは余白が残らない', async () => {
  const running = await launch([]);
  const { win } = running;
  try {
    await mountFakeSidebar(win, {
      state: { id: 'f1', status: 'running', termId: 't9', watchingPanes: [] },
      pane: { displayStatus: 'idle' }, agents: [{ id: 'f1', name: 'Watcher', role: '実装担当' }],
    });
    const target = win.locator('#fake-sidebar-root .resident-card');
    const measure = () => target.evaluate(el => {
      const role = el.querySelector('.resident-card-sub');
      const row = el.querySelector('.pane-watch-card').getBoundingClientRect();
      const button = el.querySelector('.resident-card-edit').getBoundingClientRect();
      const style = getComputedStyle(role);
      const leading = (parseFloat(style.lineHeight) - parseFloat(style.fontSize)) / 2;
      return { height: el.getBoundingClientRect().height, buttonTop: button.top,
        above: row.top - role.getBoundingClientRect().bottom,
        visibleAbove: row.top - role.getBoundingClientRect().bottom + leading,
        below: button.top - row.bottom };
    });
    const before = await measure();
    // サイドバーの状態通知から、行の表示・非表示を描画させる。
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', watchingPanes: ['1'] }));
    await expect(target.locator('.pane-watch-card')).toBeVisible();
    const watched = await measure();
    console.log('watch card spacing (px)', watched);
    expect.soft(watched.below).toBeGreaterThan(watched.above);
    expect.soft(watched.below).toBeGreaterThan(watched.visibleAbove);
    await win.evaluate(() => window.__fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', watchingPanes: [] }));
    await expect(target.locator('.pane-watch-card')).toBeHidden();
    const after = await measure();
    expect(after.height).toBe(before.height);
    expect(after.buttonTop).toBe(before.buttonTop);
  } finally { await closeApp(running); }
});

// @title 折りたたんだ常駐見出しと件数を狭い幅でも読める
// @step 240px・330pxで件数なし、3種類の件数、99+を順に表示する。
// @check 題は省略されず、件数は2段目の1行、操作は同じ高さでDOM順に並ぶ。
test('R1: 折りたたんだ見出しの件数は独立した2段目に収まる', async () => {
  const running = await launch([]);
  try {
    const { win } = running;
    const group = win.locator('#resident-agents');
    await expect(group).toBeVisible();
    for (const width of [240, 330]) {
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
      await expect(group.locator('.sidebar-section-label')).toHaveText('常駐エージェント');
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
  } finally { await closeApp(running); }
});
