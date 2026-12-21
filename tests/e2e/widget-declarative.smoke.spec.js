const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
// 起動〜初期描画待ちは共通ヘルパーへ集約している（issue #263 / #269）。
const { getFreePort, launchApp } = require('./helpers/electron-app');
// border-width / outline-offset の devicePixelRatio 由来の丸めを許容する比較は
// 共通ヘルパーへ集約している（issue #357）。
const { expectPxClose } = require('./helpers/focus-ring');

// PR #235 / issue #229: サイドバー／モバイルのタスク UI を、外部（vk-orchestrator）が書き出す
// 宣言 JSON（tasks-widget.json）を読んで描画する汎用ウィジェットビューアへ刷新したことの
// end-to-end 確認。旧 /api/tasks・tasks:set-* ではなく、新 widgetFile → widgets:update（IPC）／
// GET /api/widgets（モバイル）→ 共有レンダラ（widgetView.js）→ commands.jsonl 中継（widgets:command /
// POST /api/widgets/command）の経路を実 Electron 上で検証する。
//
// 既存の旧タスク仕様スペック（tasks-sidebar / tasks-status-actions / mobile-tasks / sidebar-task-link 等）は
// 旧 tasksFile（tasks-view.json）とタスク語彙にべったり依存しており、この刷新で陳腐化している。
// 本スペックは「新実装が正しく動くこと」を担保するために新規追加した（麗美 / e2e 担当）。
//
// issue #348: config が同じ（widgetFile [+ commandsPath]）テスト 11 本を 1 起動へ共有した。
// tasksFile / 空 config / menuItems の 3 テストは config 構造が異なる（widgetFile を
// 使わない・別のトップレベルキーを使う）ため、起動時の設定値そのものが検証対象と見なし、
// 個別起動のまま残している。
//
// 共有時の隔離: main.js の widget watcher（startWidgetWatcher）は fs.watch + 150ms
// デバウンス（最大 3000ms ポーリングでの取りこぼし対策）で widgetFile の変更を検知し、
// pushWidgetUpdate() が変化を renderer へ push する。push はモジュールレベルの
// キャッシュ（currentWidgetPayload）を送るため、ファイルを書き換えた直後すぐに
// win.reload() すると、did-finish-load 時点のキャッシュが古いままの可能性がある。
// そのため各テストの先頭で widgetFile を書き換えた後、GET /api/widgets が「今書いた
// 宣言」（updatedAt で判定）を返すまで実際に待ってから reload する（固定の待ち時間
// ではなく反映されたことそのものを条件にする。安藤のレビュー指摘）。localStorage は
// reload しても消えないため明示的に clear() する。commands.jsonl は監視されないただの
// 追記先ファイルなので、各テストの先頭で明示的に削除してクリーンな状態から始める。

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function freshDate(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString();
}

function readCommands(commandsPath) {
  if (!fs.existsSync(commandsPath)) return [];
  const raw = fs.readFileSync(commandsPath, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line));
}

function expectApplyBatchCommand(command) {
  expect(command).toMatchObject({
    taskId: '301',
    action: 'apply-batch',
    ops: [
      {
        action: 'set-status',
        to: 'awaiting-approval',
        expected: 'in-progress',
      },
    ],
  });
  expect(command.ops).toHaveLength(1);
  expect(command.ops[0]).not.toHaveProperty('taskId');
  expect(typeof command.id).toBe('string');
  expect(command.id.length).toBeGreaterThan(0);
  expect(Number.isNaN(Date.parse(command.requestedAt))).toBe(false);
}

// GitHub モード（rel:"queue" の http(s) リンクを持つ）＋ viewer 判明＋編集可能な宣言を組み立てる。
// viewer=kurudrive、全アイテム assignee=kurudrive にして、既定フィルタ（自分のみ）でも表示される状態にする。
function buildWidget(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: 'task-list',
    lang: 'ja',
    updatedAt: freshDate(),
    viewer: 'kurudrive',
    staleThresholdMs: 120000,
    emptyText: 'タスクはありません',
    groups: [
      {
        id: 'in-progress',
        label: '実行中',
        tone: 'progress',
        order: 0,
        items: [
          {
            id: '301',
            title: '宣言ウィジェットの実行中タスク',
            assignee: 'kurudrive',
            updatedAt: freshDate(),
            editable: true,
            emphasis: 'attention',
            badges: [{ label: '高', tone: 'warning' }],
            links: [
              { rel: 'queue', url: 'https://github.com/vektor-inc/vk-orchestrator/issues/301', label: 'issue #301' },
              { rel: 'pr', url: 'https://github.com/vektor-inc/vk-terminals/pull/301', label: 'PR #301' },
            ],
            controls: [
              {
                type: 'select',
                field: 'status',
                label: 'ステータス',
                ariaLabel: 'ステータス',
                current: 'in-progress',
                options: [
                  { value: 'in-progress', label: '実行中' },
                  {
                    value: 'awaiting-approval',
                    label: '承認待ち',
                    command: { action: 'set-status', taskId: '301', to: 'awaiting-approval', expected: 'in-progress' },
                    confirm: { title: 'ステータスを「承認待ち」に変更しますか？', body: '再承認で二重起動につながる可能性があります。' },
                  },
                  { value: 'done', label: '完了', disabled: true, disabledReason: 'PR のマージが必要です' },
                ],
              },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

// 承認待ちで開始できるタスク（startCommand。issue #622）を載せた宣言。confirm を渡すと確認ダイアログ付きになる。
function buildStartWidget({ confirm, withStart = true } = {}) {
  const widget = buildWidget();
  const item = widget.groups[0].items[0];
  widget.groups[0] = { ...widget.groups[0], id: 'awaiting-approval', label: '承認待ち', tone: 'attention' };
  item.controls[0] = { ...item.controls[0], current: 'awaiting-approval', options: [
    { value: 'awaiting-approval', label: '承認待ち' },
    { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '301', to: 'ready', expected: 'awaiting-approval' } },
  ] };
  if (withStart) {
    item.startCommand = {
      label: '開始',
      ariaLabel: '「宣言ウィジェットの実行中タスク」を開始',
      title: '承認して、すぐに実行を始めます（自動マージ: オン）',
      command: { action: 'start-task', taskId: '301', expected: 'awaiting-approval' },
      ...(confirm ? { confirm } : {}),
    };
  }
  return widget;
}

// 開始できるタスク（301）に、編集だけできる別の実行中タスク（303）を足した宣言。
function buildStartWidgetWithOtherTask(options) {
  const widget = buildStartWidget(options);
  const other = { ...buildWidget().groups[0].items[0], id: '303', title: '別の実行中タスク', links: [
    { rel: 'queue', url: 'https://github.com/vektor-inc/vk-orchestrator/issues/303', label: 'issue #303' },
  ] };
  other.controls = [{ ...other.controls[0], options: other.controls[0].options.map((o) => (
    o.command ? { ...o, command: { ...o.command, taskId: '303' } } : o
  )) }];
  widget.groups.push({ id: 'in-progress', label: '実行中', tone: 'progress', order: 1, items: [other] });
  return widget;
}

// 開始が受け付けられた（301 の startCommand が消えた）宣言。updatedAt を進めて変化として届ける。
function withoutStartCommand(widget) {
  const reflected = JSON.parse(JSON.stringify(widget));
  delete reflected.groups[0].items[0].startCommand;
  reflected.updatedAt = freshDate(1000);
  return reflected;
}

const START_CONFIRM = {
  title: 'このタスクを開始しますか？',
  body: '自動マージがオンのため、レビューを通過すると PR のマージまで自動で進みます。',
  confirmLabel: '開始する',
};

function expectStartTaskCommand(command) {
  expect(command).toMatchObject({ action: 'start-task', taskId: '301', expected: 'awaiting-approval' });
  expect(command).not.toHaveProperty('to');
  expect(command).not.toHaveProperty('ops');
  expect(command.id).toMatch(/^start-[0-9a-f-]{36}$/);
  expect(Number.isNaN(Date.parse(command.requestedAt))).toBe(false);
}

// ローカルモード用の宣言（rel:"queue" リンク無し＝GitHub モードでない、viewer 不明）。
function buildLocalWidget(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: 'task-list',
    lang: 'ja',
    updatedAt: freshDate(),
    viewer: null,
    staleThresholdMs: 120000,
    emptyText: 'タスクはありません',
    groups: [
      {
        id: 'ready',
        label: '実行待ち',
        tone: 'info',
        order: 0,
        items: [
          {
            id: '401',
            title: 'ローカルモードのタスク',
            updatedAt: freshDate(),
            editable: false,
            badges: [],
            links: [],
            controls: [],
          },
        ],
      },
    ],
    ...overrides,
  };
}

async function launchWidgetApp(port, config = {}) {
  return await launchApp({ port, prefix: 'vk-terminals-e2e-widget-decl-', config, isolatedProfile: true });
}

// このスペックは共通ヘルパーの closeApp を使わず、独自の強制終了付き後始末を使う。
// app.close() が返ってこないケース（widget watcher を抱えた状態での終了）に備えて
// 5 秒で SIGKILL へ切り替える措置を PR #249 から引き継いでいるため。
// 一時ディレクトリの削除は close の成否に関わらず finally で必ず行う。
async function closeAppForcefully({ app, tmpRoot }) {
  try {
    if (!app) return;
    const proc = app.process();
    const closePromise = app.close().then(() => true).catch(() => true);
    const closed = await Promise.race([
      closePromise,
      new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    if (!closed && proc && !proc.killed) {
      proc.kill('SIGKILL');
    }
    if (!closed) {
      await Promise.race([
        closePromise,
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    }
  } finally {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// widgetFile を新しい内容へ書き換え、GET /api/widgets が「今書いた宣言」（updatedAt で
// 判定）を返すまで待ってから win.reload() する。main.js の widget watcher
// （fs.watch + 150ms デバウンス）がキャッシュへ反映するタイミングは固定値では
// 言い切れないため、時間ではなく反映されたことそのものを条件にする（安藤のレビュー
// 指摘）。localStorage は reload しても消えないため明示的に clear() し、commandsPath
// は監視されないただの追記先ファイルなので存在すれば削除してクリーンな状態から始める。
async function setupWidget(win, port, widgetFile, widget, { commandsPath } = {}) {
  writeJson(widgetFile, widget);
  if (commandsPath && fs.existsSync(commandsPath)) fs.rmSync(commandsPath);
  const deadline = Date.now() + 20_000;
  let last = null;
  let reflected = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/widgets`);
      if (res.status === 200) {
        const json = await res.json();
        last = json;
        if (json?.widget?.updatedAt === widget.updatedAt) { reflected = true; break; }
      }
    } catch (_e) {
      // 起動前の失敗は同じループで吸収する。
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!reflected) throw new Error(`widgetFile の更新が /api/widgets へ反映されなかった: ${JSON.stringify(last)}`);
  await win.evaluate(() => localStorage.clear());
  await win.reload();
  await win.waitForSelector('#sidebar', { state: 'attached' });
}

test.describe.serial('widgetFile 系タスク一覧の描画・操作（issue #229 / #348 で起動共有）', () => {
  let app;
  let win;
  let tmpRoot;
  let port;
  let dataRoot;
  let widgetFile;
  let commandsPath;


  test.beforeAll(async () => {
    port = await getFreePort();
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-widget-decl-shared-'));
    widgetFile = path.join(dataRoot, 'tasks-widget.json');
    commandsPath = path.join(dataRoot, 'commands.jsonl');
    writeJson(widgetFile, buildWidget());
    ({ app, win, tmpRoot } = await launchWidgetApp(port, { widgetFile, commandsPath }));
  });

  test('サイドバー: run-ci の注意文を安全に表示・消去し長文を折り返す', async () => {
    const widget = buildWidget();
    const item = widget.groups[0].items[0];
    item.editable = true;
    item.controls = [{ type: 'select', field: 'reviewRunCi', label: 'run-ci',
      section: { id: 'review', label: 'レビュー' }, current: 'inherit', options: [
        { value: 'inherit', label: 'inherit' },
        { value: 'skip', label: 'skip', note: '<b>注意</b>' + 'x'.repeat(450),
          command: { action: 'set-review-run-ci', taskId: item.id, to: 'skip', expected: 'inherit' } },
      ] }];
    await setupWidget(win, port, widgetFile, widget, { commandsPath });
      const card = win.locator(`.task-item[data-id="${item.id}"]`);
      await card.locator('.task-item-edit').click();
      const select = card.locator('select[data-field="reviewRunCi"]');
      const note = card.locator('.widget-control-note');
      await expect(note).toBeHidden();
      const hiddenHeight = await note.evaluate((el) => el.parentElement.getBoundingClientRect().height);
      await select.selectOption('skip');
      await expect(note).toHaveText(item.controls[0].options[1].note);
      await expect(note.locator('b')).toHaveCount(0);
      await expect(select).toHaveAttribute('aria-describedby', await note.getAttribute('id'));
      expect(await note.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      // 注意文はラベルと選択欄の全幅を使い、選択欄の下へ配置する。
      const geometry = await note.evaluate((el) => {
        const row = el.parentElement;
        const label = row.querySelector('.widget-control-label');
        const select = row.querySelector('select');
        return {
          left: el.getBoundingClientRect().left - label.getBoundingClientRect().left,
          right: el.getBoundingClientRect().right - select.getBoundingClientRect().right,
          gap: el.getBoundingClientRect().top - select.getBoundingClientRect().bottom,
        };
      });
      expect(Math.abs(geometry.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(geometry.right)).toBeLessThanOrEqual(1);
      expect(geometry.gap).toBeGreaterThanOrEqual(6);

      await select.selectOption('inherit');
      await expect(note).toBeHidden();
      await expect(select).not.toHaveAttribute('aria-describedby', /.+/);
      expect(await note.evaluate((el) => el.parentElement.getBoundingClientRect().height)).toBe(hiddenHeight);
  });

  test.afterAll(async () => {
    await closeAppForcefully({ app, tmpRoot });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  // ─── 1: サイドバー: 宣言を共有レンダラで描画し、バッジ・タイトルリンク・見出しリンク・フィルタを出す ───
  test('サイドバー: widgetFile の宣言でグループ／アイテム／バッジ／タイトルリンク／見出しリンク／担当者フィルタを描画する', async () => {
    await setupWidget(win, port, widgetFile, buildWidget(), { commandsPath });
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });

    // グループ構造（tone 反映）とアイテムが描画される。
    const group = section.locator('.task-list-group[data-group-id="in-progress"]');
    await expect(group).toHaveAttribute('data-tone', 'progress');
    await expect(group.locator('.task-list-group-head')).toHaveCount(0);
    const item = section.locator('.task-item[data-id="301"]');
    await expect(item).toBeVisible();
    const itemTitleLink = item.locator('a.task-item-title');
    await expect(itemTitleLink.locator('.task-item-title-text')).toHaveText('宣言ウィジェットの実行中タスク');
    await expect(itemTitleLink).toHaveAttribute('role', 'link');
    await expect(itemTitleLink).toHaveAttribute('aria-label', '宣言ウィジェットの実行中タスク（開き先を選ぶ）');
    await expect(itemTitleLink).toHaveAttribute('title', /https:\/\/github\.com\/vektor-inc\/vk-orchestrator\/issues\/301/m);
    // タイトルから共通の開き先メニューを表示し、両方の選択肢を確認する。
    await itemTitleLink.click();
    const browserChoice = win.getByRole('menu', { name: 'github.com の開き先' });
    await expect(browserChoice.getByRole('menuitem', { name: 'アプリ内で開く' })).toBeVisible();
    await expect(browserChoice.getByRole('menuitem', { name: '外部ブラウザで開く ↗' })).toBeVisible();
    await win.keyboard.press('Escape');
    // emphasis は意味属性として data-emphasis に載る。
    await expect(item).toHaveAttribute('data-emphasis', 'attention');

    // ステータス→優先度の順でバッジ（tone 付き）を出す。
    const badges = item.locator('.widget-badge');
    await expect(badges).toHaveText(['実行中', '高']);
    await expect(badges.nth(0)).toHaveAttribute('data-tone', 'progress');
    await expect(badges.nth(1)).toHaveAttribute('data-tone', 'warning');

    // queue はタイトルリンクへ移し、PR だけを a.widget-link で描画する。
    const links = item.locator('.task-item-links a.widget-link');
    await expect(links).toHaveCount(1);
    await expect(item.locator('a.widget-link[data-rel="queue"]')).toHaveCount(0);
    await expect(item.locator('a.widget-link[data-rel="pr"]')).toHaveAttribute('aria-label', /PR #301（外部ブラウザで開く）/);

    // GitHub モードでは見出し「タスク」が issue 一覧への外部リンクになる（末尾 /301 を落とす）。
    const titleLink = section.locator('.task-list-title-text a.task-list-title-link');
    await expect(titleLink).toHaveCount(1);
    await expect(titleLink).toHaveAttribute('aria-label', 'タスク一覧（外部ブラウザで開く）');
    await expect(titleLink).toHaveAttribute('title', /https:\/\/github\.com\/vektor-inc\/vk-orchestrator\/issues$/m);

    // viewer 判明＋GitHub モードなので担当者フィルタが表示され、既定は「自分のみ」。
    const filter = section.locator('.task-list-assignee-filter');
    await expect(filter).toBeVisible();
    await expect(filter).toHaveValue('self');

    // fresh なので stale 注記は出ない。
    await expect(section.locator('.task-list-stale')).toBeHidden();

    // editable なタスクは既定では select を畳み、編集ボタンだけを表示する。
    // 編集ボタンは歯車アイコンだけで、ツールチップに「編集」を出す（issue #622）。
    const editButton = item.locator('button.task-item-edit');
    await expect(editButton).toBeVisible();
    await expect(editButton).toHaveText('');
    await expect(editButton).toHaveAttribute('title', '編集');
    await expect(editButton.locator('svg use')).toHaveAttribute('href', 'icons/ui.svg#settings');
    // startCommand の無いタスクには開始ボタンを出さない。
    await expect(item.locator('button.task-item-start')).toHaveCount(0);
    await expect(editButton).toHaveAttribute('aria-expanded', 'false');
    await expect(editButton).toHaveAttribute('aria-controls', 'task-edit-panel-301');
    await expect(editButton).toHaveAttribute('aria-label', '「宣言ウィジェットの実行中タスク」を編集');
    await expect(item.locator('select[data-field="status"]')).toHaveCount(0);

    // 展開後のステータス select は現在値 in-progress。無効選択肢（done）は disabledReason を末尾ラベルへ併記する。
    await editButton.click();
    await expect(editButton).toHaveAttribute('aria-expanded', 'true');
    const panel = item.locator('.task-edit-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('button.task-edit-save')).toBeDisabled();
    const statusSelect = item.locator('select[data-field="status"]');
    await expect(statusSelect).toHaveValue('in-progress');
    const doneOption = statusSelect.locator('option[value="done"]');
    // option 要素の disabled は Playwright の toBeDisabled が拾いにくいため DOM プロパティで確認する。
    expect(await doneOption.evaluate((o) => o.disabled)).toBe(true);
    await expect(doneOption).toHaveText('完了（PR のマージが必要です）');
  });

  // ─── 2: サイドバー: 編集パネルで下書き保存→確認→IPC widgets:command 経由で commands.jsonl に 1 行追記 ───
  test('サイドバー: 編集パネルの保存で確認後 commands.jsonl に apply-batch を中継し反映待ちを表示する', async () => {
    await setupWidget(win, port, widgetFile, buildWidget(), { commandsPath });
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    const item = section.locator('.task-item[data-id="301"]');
    const editButton = item.locator('button.task-item-edit');
    await editButton.click();
    const panel = item.locator('.task-edit-panel');
    await expect(panel).toBeVisible();
    const statusSelect = item.locator('select[data-field="status"]');
    await expect(statusSelect).toHaveValue('in-progress');
    const saveButton = panel.locator('button.task-edit-save');
    await expect(saveButton).toBeDisabled();

    // select 変更は下書き更新だけ。confirm も送信もまだ発生しない。
    let unexpectedDialogs = 0;
    const unexpectedDialogHandler = async (dialog) => {
      unexpectedDialogs += 1;
      await dialog.dismiss();
    };
    win.on('dialog', unexpectedDialogHandler);
    await statusSelect.selectOption('awaiting-approval');
    win.off('dialog', unexpectedDialogHandler);
    expect(unexpectedDialogs).toBe(0);
    await expect(saveButton).toBeEnabled();
    expect(readCommands(commandsPath)).toHaveLength(0);

    // 保存クリック時に confirm が出る。承認すると apply-batch 1 行だけを送信する。
    let dialogMessage = '';
    win.once('dialog', async (dialog) => {
      dialogMessage = dialog.message();
      await dialog.accept();
    });
    await saveButton.click();
    expect(dialogMessage).toContain('ステータスを「承認待ち」に変更しますか？');
    expect(dialogMessage).toContain('再承認で二重起動につながる可能性があります。');

    // 反映待ちが表示される。
    await expect(item.locator('.task-item-pending')).toHaveText('保存中…（反映待ち）');

    // commands.jsonl に apply-batch 1 行（id / requestedAt はビューアが採番）。
    await expect.poll(() => readCommands(commandsPath), { timeout: 5000 }).toHaveLength(1);
    const [command] = readCommands(commandsPath);
    expectApplyBatchCommand(command);
  });

  // ─── 3: サイドバー: 保存確認をキャンセルすると送信せず下書きを保持し、編集キャンセルで破棄する ───
  test('サイドバー: 保存確認をキャンセルすると commands.jsonl に追記せず下書きを保持する', async () => {
    await setupWidget(win, port, widgetFile, buildWidget(), { commandsPath });
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    const item = section.locator('.task-item[data-id="301"]');
    const editButton = item.locator('button.task-item-edit');
    await editButton.click();
    const panel = item.locator('.task-edit-panel');
    await expect(panel).toBeVisible();
    const statusSelect = item.locator('select[data-field="status"]');
    await expect(statusSelect).toHaveValue('in-progress');

    await statusSelect.selectOption('awaiting-approval');
    await expect(panel.locator('button.task-edit-save')).toBeEnabled();

    // 保存確認をキャンセル（dismiss）する。下書きは保持され、送信は行われない。
    win.once('dialog', async (dialog) => { await dialog.dismiss(); });
    await panel.locator('button.task-edit-save').click();
    await expect(statusSelect).toHaveValue('awaiting-approval');
    await expect(item.locator('.task-edit-panel')).toBeVisible();
    await expect(item.locator('.task-item-pending')).toHaveCount(0);
    expect(readCommands(commandsPath)).toHaveLength(0);

    // 編集キャンセルで破棄確認を承認すると、下書きを捨ててパネルを畳む。
    let discardMessage = '';
    win.once('dialog', async (dialog) => {
      discardMessage = dialog.message();
      await dialog.accept();
    });
    await panel.locator('button.task-edit-cancel').click();
    expect(discardMessage).toContain('編集中の変更を破棄しますか？');
    await expect(item.locator('.task-edit-panel')).toHaveCount(0);
    await expect(editButton).toHaveAttribute('aria-expanded', 'false');
    await expect(item.locator('.task-item-pending')).toHaveCount(0);
    expect(readCommands(commandsPath)).toHaveLength(0);
  });

  // ─── 3-2: サイドバー: 開始ボタン（issue #622）。確認ダイアログ→commands.jsonl に start-task を 1 行追記 ───
  test('サイドバー: 開始ボタンはアプリ内の確認ダイアログを経て commands.jsonl に start-task を 1 行追記し、反映まで開始中…にする', async () => {
    await setupWidget(win, port, widgetFile, buildStartWidget({ confirm: START_CONFIRM }), { commandsPath });
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    const item = section.locator('.task-item[data-id="301"]');

    // 開始と歯車は 1 つのまとまりに、左に開始・右に歯車の順で並ぶ。
    const actions = item.locator('.task-item-actions');
    await expect(actions.locator('button')).toHaveCount(2);
    await expect(actions.locator('button').nth(0)).toHaveClass(/task-item-start/);
    await expect(actions.locator('button').nth(1)).toHaveClass(/task-item-edit/);
    const startButton = item.locator('button.task-item-start');
    const editButton = item.locator('button.task-item-edit');
    await expect(startButton).toHaveText('開始');
    await expect(startButton).toHaveAttribute('aria-label', '「宣言ウィジェットの実行中タスク」を開始');
    await expect(startButton).toHaveAttribute('title', '承認して、すぐに実行を始めます（自動マージ: オン）');
    await expect(startButton.locator('svg use')).toHaveAttribute('href', 'icons/ui.svg#play');

    // PC 版は window.confirm を使わない（OK が既定の選択になるため）。
    let nativeDialogs = 0;
    const nativeDialogHandler = async (dialog) => { nativeDialogs += 1; await dialog.dismiss(); };
    win.on('dialog', nativeDialogHandler);

    // 確認ダイアログはキャンセルが初期フォーカス。Enter ではなく Escape でもキャンセルでき、追記しない。
    await startButton.click();
    const dialog = win.locator('.confirm-modal[role="alertdialog"]');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('.confirm-title')).toHaveText(START_CONFIRM.title);
    await expect(dialog.locator('.confirm-message')).toHaveText(START_CONFIRM.body);
    await expect(dialog.locator('.confirm-actions button')).toHaveText(['キャンセル', '開始する']);
    await expect(dialog.locator('button.confirm-cancel')).toBeFocused();
    await win.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(startButton).toBeFocused();
    expect(readCommands(commandsPath)).toHaveLength(0);

    // 確定すると start-task を 1 行だけ追記し、開始中…にして開始と歯車を押せなくする。
    await startButton.click();
    await dialog.locator('button.confirm-start-task').click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => readCommands(commandsPath), { timeout: 5000 }).toHaveLength(1);
    expectStartTaskCommand(readCommands(commandsPath)[0]);
    await expect(startButton).toHaveText('開始中…');
    await expect(startButton).toHaveAttribute('aria-busy', 'true');
    await expect(startButton).toHaveAttribute('aria-disabled', 'true');
    await expect(editButton).toHaveAttribute('aria-disabled', 'true');
    await expect(editButton).toHaveAttribute('aria-label', '「宣言ウィジェットの実行中タスク」を編集（開始中のため操作できません）');
    // aria-disabled は Playwright の click が待ち続けるため、クリックイベントを直接送って押し直しを再現する。
    await startButton.dispatchEvent('click');
    await win.waitForTimeout(300);
    expect(readCommands(commandsPath)).toHaveLength(1);

    // オーケストレーターが受け付けて startCommand が消えた一覧が届くと、開始ボタンが消え歯車が戻る。
    writeJson(widgetFile, buildStartWidget({ withStart: false }));
    await expect(startButton).toHaveCount(0, { timeout: 10_000 });
    await expect(editButton).not.toHaveAttribute('aria-disabled', 'true');
    win.off('dialog', nativeDialogHandler);
    expect(nativeDialogs).toBe(0);
  });

  test('サイドバー: confirm の無い開始は確認なしで追記し、別タスクのプルダウンにフォーカスがあっても反映を見落とさない', async () => {
    const widget = buildStartWidgetWithOtherTask();
    await setupWidget(win, port, widgetFile, widget, { commandsPath });
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    const item = section.locator('.task-item[data-id="301"]');
    const startButton = item.locator('button.task-item-start');

    await startButton.click();
    await expect.poll(() => readCommands(commandsPath), { timeout: 5000 }).toHaveLength(1);
    expectStartTaskCommand(readCommands(commandsPath)[0]);
    await expect(win.locator('.confirm-modal')).toHaveCount(0);
    await expect(startButton).toHaveText('開始中…');

    // 別タスクの編集パネルを開くと、初期フォーカスがプルダウンへ移る（プルダウン操作中は一覧の書き直しを
    // 見送る作り）。このフォーカスを保ったままでも、開始が反映された一覧は受け取る（安藤レビュー MEDIUM）。
    const otherEdit = section.locator('.task-item[data-id="303"] button.task-item-edit');
    await otherEdit.click();
    await expect(section.locator('.task-item[data-id="303"] .task-edit-panel')).toBeVisible();
    const otherSelect = section.locator('.task-item[data-id="303"] select[data-field="status"]');
    await expect(otherSelect).toBeFocused();
    writeJson(widgetFile, withoutStartCommand(widget));
    // 期限（60 秒）より十分短い時間で反映され、プルダウンのフォーカスと編集パネルは保たれる。
    await expect(startButton).toHaveCount(0, { timeout: 10_000 });
    await expect(section.locator('.task-item[data-id="303"] .task-edit-panel')).toBeVisible();
    await expect(otherSelect).toBeFocused();
  });

  // ─── 4: サイドバー: 担当者フィルタ（GitHub モード）で自分のみ／全員を切り替えられる ───
  test('サイドバー: 担当者フィルタで自分のみ／全員を切り替え、localStorage に保存する', async () => {
    // viewer=kurudrive。自分担当と他人担当（wada）を混在させる。
    const widget = buildWidget();
    widget.groups[0].items.push({
      id: '302',
      title: '他人担当の実行中タスク',
      assignee: 'wada',
      updatedAt: freshDate(),
      editable: false,
      badges: [],
      links: [{ rel: 'queue', url: 'https://github.com/vektor-inc/vk-orchestrator/issues/302', label: 'issue #302' }],
      controls: [],
    });
    await setupWidget(win, port, widgetFile, widget);
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    const filter = section.locator('.task-list-assignee-filter');
    await expect(filter).toBeVisible();
    await expect(filter).toHaveValue('self');

    // 既定「自分のみ」→ 自分担当だけ表示。
    await expect(section).toContainText('宣言ウィジェットの実行中タスク');
    await expect(section).not.toContainText('他人担当の実行中タスク');

    // 「全員」で両方表示、選択は localStorage に保存される。
    await filter.selectOption('all');
    await expect(section).toContainText('他人担当の実行中タスク');
    const stored = await win.evaluate(() => localStorage.getItem('vkt.taskAssigneeFilter'));
    expect(stored).toBe('all');

    // 特定担当者（wada）に切り替えると wada 担当のみ。
    await filter.selectOption('wada');
    await expect(section).toContainText('他人担当の実行中タスク');
    await expect(section).not.toContainText('宣言ウィジェットの実行中タスク');
  });

  // ─── 5: モバイル: GET /api/widgets 描画と POST /api/widgets/command 中継 ───
  // 元の番号は 6（後続を控える tasksFile / 空 config / menuItems の 3 テストは別ファイル
  // 位置に個別起動として残したため、この共有グループ内では通し番号のみ詰めている）。
  test('モバイル: /api/widgets の宣言を描画し、ステータス変更を POST /api/widgets/command で中継する', async ({ page }) => {
    await setupWidget(win, port, widgetFile, buildWidget(), { commandsPath });
    const base = `http://127.0.0.1:${port}`;

    // GET /api/widgets は中継ペイロード（widget / legacyNotice / commandsConfigured）を返す。
    await expect.poll(async () => {
      try {
        const res = await fetch(`${base}/api/widgets`);
        if (res.status !== 200) return null;
        return await res.json();
      } catch (_e) { return null; }
    }, { timeout: 20_000 }).not.toBeNull();

    const payload = await (await fetch(`${base}/api/widgets`)).json();
    expect(payload.widget).not.toBeNull();
    expect(payload.widget.kind).toBe('task-list');
    expect(payload.commandsConfigured).toBe(true);

    // モバイルページを開き、共有レンダラで描画される（poll 2 秒周期）。
    await page.goto(`${base}/`);
    const item = page.locator('.task-item[data-id="301"]');
    await expect(item).toBeVisible({ timeout: 10_000 });
    await expect(item.locator('.task-item-title-text')).toHaveText('宣言ウィジェットの実行中タスク');

    // ステータス変更は編集パネル内の下書き更新だけ。保存時に confirm 承認→POST 経由で commands.jsonl へ追記。
    const editButton = item.locator('button.task-item-edit');
    await editButton.click();
    const panel = item.locator('.task-edit-panel');
    await expect(panel).toBeVisible();
    const statusSelect = item.locator('select[data-field="status"]');
    const saveButton = panel.locator('button.task-edit-save');
    await expect(saveButton).toBeDisabled();
    await statusSelect.selectOption('awaiting-approval');
    await expect(saveButton).toBeEnabled();
    expect(readCommands(commandsPath)).toHaveLength(0);

    let dialogMessage = '';
    page.once('dialog', async (dialog) => {
      dialogMessage = dialog.message();
      await dialog.accept();
    });
    await saveButton.click();
    expect(dialogMessage).toContain('ステータスを「承認待ち」に変更しますか？');

    await expect(item.locator('.task-item-pending')).toHaveText('保存中…（反映待ち）');
    await expect.poll(() => readCommands(commandsPath), { timeout: 5000 }).toHaveLength(1);
    const [command] = readCommands(commandsPath);
    expectApplyBatchCommand(command);

    // 直接 POST でも 200 / ok:true で中継される（CSRF 同一 Origin）。
    const direct = await fetch(`${base}/api/widgets/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ action: 'set-status', taskId: '301', to: 'awaiting-approval', expected: 'in-progress' }),
    });
    expect(direct.status).toBe(200);
    expect((await direct.json()).ok).toBe(true);

    // 異なる Origin は CSRF ガードで 403。
    const csrf = await fetch(`${base}/api/widgets/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://example.test' },
      body: JSON.stringify({ action: 'set-status', taskId: '301', to: 'awaiting-approval', expected: 'in-progress' }),
    });
    expect(csrf.status).toBe(403);
  });

  // ─── 5-2: モバイル: 開始ボタン（issue #622）。window.confirm で見出しと本文だけを出し、POST で中継する ───
  test('モバイル: 開始ボタンは window.confirm の承認後に POST /api/widgets/command で start-task を追記し、ピッカー操作中も反映を受け取る', async ({ page }) => {
    const widget = buildStartWidgetWithOtherTask({ confirm: START_CONFIRM });
    await setupWidget(win, port, widgetFile, widget, { commandsPath });
    const base = `http://127.0.0.1:${port}`;
    await page.goto(`${base}/`);
    const item = page.locator('.task-item[data-id="301"]');
    await expect(item).toBeVisible({ timeout: 10_000 });
    const startButton = item.locator('button.task-item-start');
    await expect(startButton).toHaveText('開始');
    // スマートフォン版でもアイコン集が配信される。
    const sprite = await fetch(`${base}/icons/ui.svg`);
    expect(sprite.status).toBe(200);
    expect(sprite.headers.get('content-type')).toContain('image/svg+xml');
    expect(await sprite.text()).toContain('<symbol id="play"');

    let dialogMessage = '';
    page.once('dialog', async (dialog) => { dialogMessage = dialog.message(); await dialog.dismiss(); });
    await startButton.click();
    await expect.poll(() => dialogMessage).toBe(`${START_CONFIRM.title}\n\n${START_CONFIRM.body}`);
    expect(readCommands(commandsPath)).toHaveLength(0);

    page.once('dialog', async (dialog) => { await dialog.accept(); });
    await startButton.click();
    await expect.poll(() => readCommands(commandsPath), { timeout: 5000 }).toHaveLength(1);
    expectStartTaskCommand(readCommands(commandsPath)[0]);
    await expect(startButton).toHaveText('開始中…');

    // 別タスクの編集を開いて初期フォーカスのプルダウンを保ったまま、開始が反映された一覧を受け取る。
    await page.locator('.task-item[data-id="303"] button.task-item-edit').click();
    const otherSelect = page.locator('.task-item[data-id="303"] select[data-field="status"]');
    await expect(otherSelect).toBeFocused();
    writeJson(widgetFile, withoutStartCommand(widget));
    await expect(startButton).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator('.task-item[data-id="303"] .task-edit-panel')).toBeVisible();
    await expect(otherSelect).toBeFocused();
  });

  // ─── 6: ローカルモード: 担当者フィルタ非表示・見出しはプレーンテキスト（旧 sidebar-task-list-title-link 相当） ───
  test('サイドバー: ローカルモード（queue リンク無し／viewer 不明）では担当者フィルタを出さず見出しもリンク化しない', async () => {
    await setupWidget(win, port, widgetFile, buildLocalWidget());
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    // アイテムは描画される。
    await expect(section.locator('.task-item[data-id="401"] .task-item-title')).toHaveText('ローカルモードのタスク');
    await expect(section.locator('.task-item[data-id="401"] a.task-item-title')).toHaveCount(0);
    // GitHub モードでないので担当者フィルタは非表示。
    await expect(section.locator('.task-list-assignee-filter')).toBeHidden();
    // 見出しはリンク化されずプレーンテキスト「タスク」。
    await expect(section.locator('.task-list-title-text a.task-list-title-link')).toHaveCount(0);
    await expect(section.locator('.task-list-title-text')).toHaveText('タスク');
  });

  // ─── 7: self フィルタで自分の担当が無いとき self 用の空文言を出す（旧 tasks-sidebar 相当） ───
  test('サイドバー: キーワード入力・変換・解除・更新時のフォーカスを保つ', async () => {
    const widget = buildWidget();
    widget.groups[0].items[0].links.push({ rel: 'target', url: 'https://github.com/team/repo/issues/301' });
    await setupWidget(win, port, widgetFile, widget);
    const section = win.locator('#task-list');
    const input = section.getByRole('searchbox', { name: /タスクをキーワードで絞り込み/ });
    const card = section.locator('.task-item[data-id="301"]');
    await input.focus();
    await input.fill('team/repo');
    await expect(card).toBeVisible();
    await expect(section.locator('[data-rel="target"]')).toHaveCount(0);
    await input.fill('不一致');
    await expect(card).toHaveCount(0);
    await expect(section.locator('.task-list-empty')).toContainText('「不一致」に一致するタスクはありません');
    await section.getByRole('button', { name: '絞り込みを解除' }).click();
    await expect(input).toBeFocused();
    await input.fill('不一致');
    await input.press('Escape');
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();
    // 読み上げ予約の経過後も Escape がサイドバーへ伝播していないことを確かめる。
    await win.waitForTimeout(1700);
    await expect(win.locator('#sidebar')).toBeVisible();
    await expect(input).toBeFocused();
    await input.fill('team/repo');
    await section.getByRole('button', { name: '絞り込みキーワードを消去' }).click({ force: true });
    await expect(input).toBeFocused();
    await input.fill('repo');
    writeJson(widgetFile, { ...widget, updatedAt: freshDate(1000) });
    await expect(card).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('repo');
    await expect(section.locator('.task-list-live')).toHaveText('1件表示');
    await input.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      el.value = '不一致';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(card).toBeVisible();
    await input.evaluate((el) => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    await expect(card).toHaveCount(0);
  });

  test('サイドバー: IME 変換中の Escape はキーワードが空でもサイドバーを閉じない', async () => {
    await setupWidget(win, port, widgetFile, buildWidget());
    const input = win.locator('#task-list .task-list-keyword');
    for (const value of ['', '変換中']) {
      await input.focus();
      await input.evaluate((el, text) => {
        el.value = text;
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Escape', isComposing: true, keyCode: 229, bubbles: true,
        }));
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }, value);
      await win.waitForTimeout(1700);
      await expect(win.locator('#sidebar')).toBeVisible();
      await expect(input).toHaveValue(value);
      await input.evaluate((el) => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    }
  });

  test('サイドバー: 全員を対象にした後は担当者プルダウンへフォーカスする', async () => {
    const widget = buildWidget();
    widget.groups[0].items[0].assignee = 'wada';
    await setupWidget(win, port, widgetFile, widget);
    const section = win.locator('#task-list');
    await section.locator('.task-list-assignee-filter').selectOption('self');
    const input = section.getByRole('searchbox', { name: /タスクをキーワードで絞り込み/ });
    await input.fill('宣言ウィジェット');
    await section.getByRole('button', { name: '全員を対象にする' }).click();
    await expect(section.locator('.task-list-assignee-filter')).toBeFocused();
    await expect(section.locator('.task-item[data-id="301"]')).toBeVisible();
  });

  test('サイドバー: 最小幅 240px の絞り込み行に入力と担当者を収める', async () => {
    await setupWidget(win, port, widgetFile, buildWidget());
    await win.locator('#sidebar').evaluate((element) => element.style.setProperty('--vktm-sidebar-width', '240px'));
    const section = win.locator('#task-list');
    const row = section.getByRole('search');
    await expect(row).toBeVisible();
    await expect.poll(() => win.locator('#sidebar').evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBe(240);
    const bounds = await row.evaluate((element) => {
      const input = element.querySelector('.task-list-keyword-box').getBoundingClientRect();
      const select = element.querySelector('select').getBoundingClientRect();
      const parent = element.getBoundingClientRect();
      return { input: input.toJSON(), select: select.toJSON(), parent: parent.toJSON() };
    });
    expect(bounds.input.y).toBe(bounds.select.y);
    expect(bounds.select.right).toBeLessThanOrEqual(bounds.parent.right);
  });

  test('サイドバー: 240px の一致なし案内は文節で折り返し括弧を残す', async () => {
    await setupWidget(win, port, widgetFile, buildWidget());
    await win.locator('#sidebar').evaluate((element) => element.style.setProperty('--vktm-sidebar-width', '240px'));
    const section = win.locator('#task-list');
    const input = section.getByRole('searchbox', { name: /タスクをキーワードで絞り込み/ });
    const message = section.locator('.task-list-empty-keyword');
    const keyword = message.locator('.task-list-empty-keyword-value');
    // flex-basis の遷移が終わる前に測ると、広い途中幅で改行の欠陥を見逃す。
    await expect.poll(() => win.locator('#sidebar').evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBe(240);
    for (const value of ['zzzz', 'plugin-b', '非常に長いキーワード'.repeat(20)]) {
      await input.fill(value);
      await expect(message).toHaveText(`「${value}」に一致するタスクはありません`);
      // Range で各文字の行を測り、語句途中の改行と末尾の孤立を検出する。
      const layout = await message.evaluate((element) => {
        const suffixLines = new Map();
        const box = element.getBoundingClientRect();
        const group = element.querySelector('.task-list-empty-keyword-group');
        const closing = group.lastChild;
        const closingRange = document.createRange();
        closingRange.setStart(closing, 0);
        closingRange.setEnd(closing, 1);
        const closingBox = closingRange.getBoundingClientRect();
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (group.contains(node)) continue;
          for (let index = 0; index < node.length; index++) {
            const range = document.createRange();
            range.setStart(node, index);
            range.setEnd(node, index + 1);
            const rect = range.getBoundingClientRect();
            const key = Math.round(rect.top);
            suffixLines.set(key, (suffixLines.get(key) || '') + node.textContent[index]);
          }
        }
        return {
          suffixLines: [...suffixLines.values()],
          closingVisible: closingBox.right <= box.right && closingBox.left >= box.left,
          clipped: group.querySelector('.task-list-empty-keyword-value').scrollWidth > group.querySelector('.task-list-empty-keyword-value').clientWidth,
        };
      });
      expect(layout.suffixLines.at(-1).length).toBeGreaterThan(1);
      expect(layout.suffixLines.some((line) => line.includes('ありません'))).toBe(true);
      expect(layout.closingVisible).toBe(true);
      if (value.length > 100) expect(layout.clipped).toBe(true);
      console.log(`240px keyword=${value.length > 100 ? 'long' : value} suffix-lines=${JSON.stringify(layout.suffixLines)}`);
    }
  });

  // ─── 7: self フィルタで自分の担当が無いとき self 用の空文言を出す（旧 tasks-sidebar 相当） ───
  test('サイドバー: GitHub モードで自分に割り当てが無い場合は self 用の空文言を表示する', async () => {
    // viewer=kurudrive だが唯一のアイテムは他人（wada）担当にする。既定フィルタ（自分のみ）で 0 件。
    const widget = buildWidget();
    widget.groups[0].items[0].assignee = 'wada';
    await setupWidget(win, port, widgetFile, widget);
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    const filter = section.locator('.task-list-assignee-filter');
    await expect(filter).toBeVisible();
    await expect(filter).toHaveValue('self');
    // 自分担当が無いので self 用の空文言、アイテムは非表示。
    await expect(section.locator('.task-list-empty')).toHaveText('自分に割り当てられたタスクはありません');
    await expect(section.locator('.task-item[data-id="301"]')).toHaveCount(0);
  });

  // ─── 8: コールド起動で updatedAt が古い（stale）ときはセクションを表示しない（旧 tasks-sidebar 相当） ───
  test('サイドバー: コールド起動で widget の updatedAt が古い場合はセクションを表示しない', async () => {
    // updatedAt を staleThreshold(120s) より十分過去にする。新鮮な view を一度も見ていないので非表示。
    await setupWidget(win, port, widgetFile, buildWidget({ updatedAt: freshDate(-5 * 60 * 1000) }));
    const section = win.locator('#task-list');
    await expect(section).toBeHidden();
    await expect(section).not.toContainText('宣言ウィジェットの実行中タスク');
  });

  // ─── 9: fresh 表示後に stale 化したら「Orchestrator 停止中」を出す（旧 tasks-sidebar 相当） ───
  test('サイドバー: fresh 表示後に widget が stale 化した場合は Orchestrator 停止中を表示する', async () => {
    await setupWidget(win, port, widgetFile, buildWidget());
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    await expect(section.locator('.task-list-stale')).toBeHidden();

    // fresh でラッチを立てた後、updatedAt だけを十分過去にして watcher から stale な宣言を push させる。
    writeJson(widgetFile, buildWidget({ updatedAt: freshDate(-5 * 60 * 1000) }));
    const notice = section.locator('.task-list-stale');
    await expect(notice).toBeVisible({ timeout: 10_000 });
    await expect(notice).toHaveText('Orchestrator 停止中');
    await expect(notice).toHaveAttribute('data-kind', 'stale');
  });

  // ─── 10: 折り畳みトグルで一覧を開閉し、状態を localStorage に保存する（旧 tasks-sidebar 相当） ───
  test('サイドバー: 右端トグルで一覧を折り畳み・展開でき、状態が localStorage に保存される', async () => {
    await setupWidget(win, port, widgetFile, buildWidget());
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    const toggle = section.locator('.sidebar-section-toggle');
    const body = section.locator('.task-list-body');

    // 初期は展開。
    await expect(body).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    // クリックで折り畳み。見出し（タスク）は残り本体だけ隠れ、localStorage に保存される。
    await toggle.click();
    await expect(body).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(section).toContainText('タスク');
    expect(await win.evaluate(() => JSON.parse(
      localStorage.getItem('vkt.sidebarSectionsCollapsed')
    )['task-list'])).toBe(true);

    // 再クリックで展開に戻る。
    await toggle.click();
    await expect(body).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(await win.evaluate(() => JSON.parse(
      localStorage.getItem('vkt.sidebarSectionsCollapsed')
    )['task-list'])).toBe(false);
  });

  // ─── 11: 担当者フィルタ表示時も下限幅でラベルとトグルを保つ ───
  test('サイドバー: 200px 幅で担当者フィルタ表示時もタスク見出しとトグルを可視・操作可能に保つ', async () => {
    await setupWidget(win, port, widgetFile, buildWidget());
    const sidebar = win.locator('#sidebar');
    const sidebarMenu = win.locator('.sidebar-menu');
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });
    const header = section.locator('.sidebar-section-header');
    const settingsHeader = win.locator('#sidebar-settings .sidebar-section-header');
    // タスクと設定の見出しは同じ見た目に揃える。片方だけ先頭の飾り（擬似要素）が
    // 復活するとカード間でラベルの左端がずれるため、両方まとめて確かめる。
    const [taskHeaderStyle, settingsHeaderStyle] = await Promise.all(
      [header, settingsHeader].map((locator) => locator.evaluate((element) => ({
        fontSize: getComputedStyle(element).fontSize,
        accentContent: getComputedStyle(element, '::before').content,
      })))
    );
    expect(settingsHeaderStyle).toEqual(taskHeaderStyle);
    // font-size は width / height / border-width / outline-offset と違い、
    // devicePixelRatio が 1 以外（--force-device-scale-factor=1.24 で実測）でも
    // "12px" のまま丸めを受けなかった（issue #357 の調査で実測確認済み。文字の
    // グリフ配置とボックスのレイアウトスナップは別経路のためと見られる）。
    // 影響を受けないためここは固定値の完全一致のまま書き換えていない。
    expect(settingsHeaderStyle).toEqual({ fontSize: '12px', accentContent: 'none' });
    const taskCenterDifference = await header.evaluate((element) => {
      const labelRect = element.querySelector('.sidebar-section-label').getBoundingClientRect();
      const controlsRect = element.querySelector('.sidebar-section-controls').getBoundingClientRect();
      // ラベルと操作グループは同じフレックス行に並ぶため、実座標の中心どうしを比べて
      // 見出し 1 行の縦位置が揃っていることを確かめる。
      return Math.abs(
        (controlsRect.top + controlsRect.height / 2) - (labelRect.top + labelRect.height / 2)
      );
    });
    expect(taskCenterDifference).toBeLessThanOrEqual(1);
    let originalWidth = null;
    try {
      originalWidth = await sidebar.evaluate((element) => ({
        value: element.style.getPropertyValue('--vktm-sidebar-width'),
        priority: element.style.getPropertyPriority('--vktm-sidebar-width'),
      }));
      await sidebar.evaluate((element) => {
        element.style.setProperty('--vktm-sidebar-width', '200px');
      });
      // 幅は flex-basis のトランジションで追従するため、実際に 200px になってから測る（PR #619）。
      await expect
        .poll(() => sidebar.evaluate((element) => Math.round(element.getBoundingClientRect().width)))
        .toBe(200);

      const label = section.locator('.sidebar-section-label');
      const filter = section.locator('.task-list-assignee-filter');
      const toggle = section.locator('.sidebar-section-toggle');
      await expect(label).toContainText('タスク');
      await expect(label).toHaveAttribute('title', 'タスク');
      await expect(filter).toBeVisible();
      await expect(toggle).toBeVisible();

      // #343 でセクション見出しの ::before アクセントバー自体を削除したため、
      // 「広い幅と狭い幅でアクセントの高さが一致する」という比較はもう成立しない
      // （比較先の wideAccentHeight もこの変更で宣言だけ消え、実行すると
      // ReferenceError で中断していた）。単純に削除するのではなく、狭幅へリサイズした
      // 後も復活していないことの安価な二重確認として置き換える。
      // 同テスト前半で taskHeaderStyle / settingsHeaderStyle として広い幅のときの
      // ::before の content が 'none' であることを確かめているのと同じ観点で、
      // 狭い幅へリサイズした後も 'none' のまま（アクセントが復活していない）ことを
      // 確かめる。
      const narrowAccentContent = await header.evaluate(
        (element) => getComputedStyle(element, '::before').content
      );
      expect(narrowAccentContent).toBe('none');

      const bounds = await Promise.all([
        sidebarMenu.evaluate((element) => element.getBoundingClientRect().toJSON()),
        label.evaluate((element) => element.getBoundingClientRect().toJSON()),
        filter.evaluate((element) => element.getBoundingClientRect().toJSON()),
        toggle.evaluate((element) => element.getBoundingClientRect().toJSON()),
      ]);
      for (const controlBounds of bounds.slice(1)) {
        expect(controlBounds.left).toBeGreaterThanOrEqual(bounds[0].left);
        expect(controlBounds.right).toBeLessThanOrEqual(bounds[0].right);
      }
      expect(bounds[1].width).toBeGreaterThanOrEqual(48);

      await toggle.focus();
      // width / height / border-width（四辺）/ outline-offset はいずれも devicePixelRatio が
      // 1 以外の開発機だと Chromium の丸めで端数になり得る（issue #357。固定サイズの
      // ボックスの getComputedStyle().width / height も、getBoundingClientRect() と違い
      // レイアウト時にデバイスピクセルへスナップされた値を返すため対象になる。実測:
      // 1.24 倍率だと "24px" が "23.9919px" になった）。border-style だけは文字列で丸めの
      // 対象にならないため固定値の完全一致のまま、残りは expectPxClose で devicePixelRatio
      // 由来の丸めを許容して比較する（detail は helpers/focus-ring.js の冒頭コメントを参照）。
      //
      // border-width は borderTopWidth / borderRightWidth / borderBottomWidth /
      // borderLeftWidth を個別に読む。ショートハンドの style.borderWidth は四辺が
      // 揃わないと "1px 0px 1px 1px" のような複数値を返し、parseFloat で先頭値だけを
      // 見ると「枠が 3 辺だけになる」ような回帰を見逃す（安藤レビュー指摘。共通化前の
      // toEqual({ borderWidth: '1px' }) はこの複数値を素通りさせない完全一致だったため
      // 気付けていた検出力を、共通化で落とさないようにする）。
      const [dpr, toggleStyle] = await Promise.all([
        win.evaluate(() => window.devicePixelRatio),
        toggle.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            width: style.width,
            height: style.height,
            borderTopWidth: style.borderTopWidth,
            borderRightWidth: style.borderRightWidth,
            borderBottomWidth: style.borderBottomWidth,
            borderLeftWidth: style.borderLeftWidth,
            borderStyle: style.borderStyle,
            outlineOffset: style.outlineOffset,
          };
        }),
      ]);
      expect(toggleStyle.borderStyle, 'toggle の border-style').toBe('solid');
      expectPxClose(toggleStyle.width, 24, dpr, 'toggle の width');
      expectPxClose(toggleStyle.height, 24, dpr, 'toggle の height');
      expectPxClose(toggleStyle.borderTopWidth, 1, dpr, 'toggle の border-top-width');
      expectPxClose(toggleStyle.borderRightWidth, 1, dpr, 'toggle の border-right-width');
      expectPxClose(toggleStyle.borderBottomWidth, 1, dpr, 'toggle の border-bottom-width');
      expectPxClose(toggleStyle.borderLeftWidth, 1, dpr, 'toggle の border-left-width');
      expectPxClose(toggleStyle.outlineOffset, 2, dpr, 'toggle の outline-offset');

      const body = section.locator('.sidebar-section-body');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      try {
        await toggle.click();
        await expect(body).toBeHidden();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      } finally {
        if (await toggle.getAttribute('aria-expanded') === 'false') {
          await toggle.click();
        }
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(body).toBeVisible();
      }
    } finally {
      if (originalWidth) {
        await sidebar.evaluate((element, previous) => {
          if (previous.value) {
            element.style.setProperty('--vktm-sidebar-width', previous.value, previous.priority);
          } else {
            element.style.removeProperty('--vktm-sidebar-width');
          }
        }, originalWidth).catch(() => {});
      }
    }
  });
});

// ─── legacyNotice: 旧 tasksFile のみ設定（widgetFile 無し）→ 後方互換注記を出す ───
// config が widgetFile ではなく tasksFile を使う（起動時の設定値そのものが検証対象）ため、
// 上の共有グループには含めず個別起動を維持する。
test('サイドバー: 旧 tasksFile のみ設定時はタスク語彙を復活させず後方互換注記を表示する', async () => {
  const port = await getFreePort();
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-e2e-widget-decl-legacy-'));
  const tasksFile = path.join(dataRoot, 'tasks-view.json');
  // 旧フォーマットのファイルが存在するだけで legacyNotice が立つ（中身の語彙は描画しない）。
  writeJson(tasksFile, { updatedAt: freshDate(), tasks: [{ id: 1, title: '旧タスク', status: 'ready' }] });

  const { app, win, tmpRoot } = await launchWidgetApp(port, { tasksFile });
  try {
    await win.waitForSelector('#task-list', { state: 'attached' });
    const section = win.locator('#task-list');
    await expect(section).toBeVisible({ timeout: 10_000 });

    // 後方互換注記（data-kind="legacy"）が出て、旧タスクの語彙（タイトル）は描画されない。
    const notice = section.locator('.task-list-stale');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute('data-kind', 'legacy');
    await expect(section).not.toContainText('旧タスク');
    await expect(section.locator('.task-item')).toHaveCount(0);
  } finally {
    await closeAppForcefully({ app, tmpRoot });
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

// ─── widgetFile 未設定（かつ legacy も無し）ならセクションを表示しない（旧 tasks-sidebar 相当） ───
// config が空（widgetFile も tasksFile も未設定であること自体）が検証対象のため、
// 上の共有グループには含めず個別起動を維持する。
test('サイドバー: widgetFile 未設定かつ legacy 無しならセクションを表示しない', async () => {
  const port = await getFreePort();
  const { app, win, tmpRoot } = await launchWidgetApp(port, {});
  try {
    await win.waitForSelector('#task-list', { state: 'attached' });
    const section = win.locator('#task-list');
    await expect(section).toBeHidden();
  } finally {
    await closeAppForcefully({ app, tmpRoot });
  }
});

// ─── 長いメニュー見出しでも下限幅でトグルを可視・操作可能に保つ ───
// config が menuItems（widgetFile を使わない別のトップレベルキー）のため、
// 上の共有グループには含めず個別起動を維持する。
test('サイドバー: 長いメニュー見出しは 200px 幅で省略し、トグルを可視領域内に保つ', async () => {
  const port = await getFreePort();
  const longTitle = 'これは二十文字を超えるとても長い外部連携メニューの見出しです';
  const menuItems = [
    {
      title: longTitle,
      items: [
        {
          id: 'long-title-item',
          label: '長い見出しの項目',
          icon: '🧪',
          action: { type: 'open-settings' },
        },
      ],
    },
    {
      items: [
        {
          id: 'untitled-item',
          label: '無題メニュー項目',
          icon: '🧰',
          action: { type: 'open-settings' },
        },
      ],
    },
  ];
  const { app, win, tmpRoot } = await launchWidgetApp(port, { menuItems });
  const sidebar = win.locator('#sidebar');
  let originalWidth = null;
  try {
    const menuInner = win.locator('#sidebar-menu');
    const section = menuInner.locator('.sidebar-section-card').filter({ hasText: longTitle });
    await expect(section).toBeVisible({ timeout: 10_000 });
    await expect(section).toHaveAttribute('id', 'sidebar-menu-section-config-0');
    await expect(section.locator('.sidebar-section-label')).toHaveAttribute('title', longTitle);

    // title を持たない設定メニューは、カードや見出しを足さず直下のプレーン ul に保つ。
    const plainList = menuInner.locator(':scope > .sidebar-menu-list').filter({ hasText: '無題メニュー項目' });
    await expect(plainList).toHaveCount(1);
    // 無題のリストだけに外側の余白を付け、カード内の一覧へ波及させない。
    expect(await plainList.evaluate(element => {
      const style = getComputedStyle(element);
      return { marginTop: style.marginTop, paddingLeft: style.paddingLeft };
    })).toMatchObject({ marginTop: '10px', paddingLeft: '8px' });
    expect(await section.locator('.sidebar-section-body').evaluate(element => {
      const style = getComputedStyle(element);
      return { marginTop: style.marginTop, paddingLeft: style.paddingLeft };
    })).toEqual({ marginTop: '0px', paddingLeft: '0px' });
    await expect(menuInner.getByText('メニュー', { exact: true })).toHaveCount(0);

    originalWidth = await sidebar.evaluate((element) => ({
      value: element.style.getPropertyValue('--vktm-sidebar-width'),
      priority: element.style.getPropertyPriority('--vktm-sidebar-width'),
    }));
    await sidebar.evaluate((element) => {
      element.style.setProperty('--vktm-sidebar-width', '200px');
    });
    await expect.poll(() => sidebar.evaluate((element) => Math.round(element.getBoundingClientRect().width))).toBe(200);

    const toggle = section.locator('.sidebar-section-toggle');
    await expect(toggle).toBeVisible();
    const sidebarMenu = win.locator('.sidebar-menu');
    const bounds = await Promise.all([
      sidebarMenu.evaluate((element) => element.getBoundingClientRect().toJSON()),
      toggle.evaluate((element) => element.getBoundingClientRect().toJSON()),
    ]);
    expect(bounds[1].left).toBeGreaterThanOrEqual(bounds[0].left);
    expect(bounds[1].right).toBeLessThanOrEqual(bounds[0].right);
    expect(bounds[1].top).toBeGreaterThanOrEqual(bounds[0].top);
    expect(bounds[1].bottom).toBeLessThanOrEqual(bounds[0].bottom);

    // カード内と無題リスト内で、実際に見える項目のアイコン列を揃える。
    const itemIconBounds = await Promise.all([
      section.locator('.sidebar-menu-icon').first().evaluate((element) => element.getBoundingClientRect().toJSON()),
      plainList.locator('.sidebar-menu-icon').first().evaluate((element) => element.getBoundingClientRect().toJSON()),
    ]);
    // カードだけが持つ 1px の border 分は、視覚上無視できる許容差とする。
    expect(Math.abs(itemIconBounds[1].left - itemIconBounds[0].left)).toBeLessThanOrEqual(1);

    await toggle.click();
    await expect(section.locator('.sidebar-section-body')).toBeHidden();
    expect(await win.evaluate(() => JSON.parse(
      localStorage.getItem('vkt.sidebarSectionsCollapsed')
    )['sidebar-menu-section-config-0'])).toBe(true);
  } finally {
    if (originalWidth) {
      await sidebar.evaluate((element, previous) => {
        if (previous.value) {
          element.style.setProperty('--vktm-sidebar-width', previous.value, previous.priority);
        } else {
          element.style.removeProperty('--vktm-sidebar-width');
        }
      }, originalWidth).catch(() => {});
    }
    await closeAppForcefully({ app, tmpRoot });
  }
});
