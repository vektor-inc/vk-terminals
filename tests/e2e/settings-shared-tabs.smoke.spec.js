const path = require('path');
const { test, expect } = require('@playwright/test');
// 起動〜初期描画待ちは共通ヘルパーへ集約している（issue #263）。
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
// 設定ディスクリプタの差し込みと後始末は共通ヘルパーへ集約している（issue #293）。
const {
  installDescriptor,
  installDescriptorRecordingSaves,
  lastSavedPayload,
  restoreInvoke,
} = require('./helpers/settings-descriptor');

// issue #348: 以下 4 spec（settings-tabs / settings-multitarget-display /
// settings-empty-tab-guidance / settings-render-error-recovery）を統合したもの。
// 統合の根拠: 全テストが env / config の指定なしで launchAppAndWait を呼び、
// window.VKIpc.invoke の差し替え（または settings-descriptor ヘルパー経由の差し替え）で
// タブ構造を持つ設定ディスクリプタを注入し、タブの描画・切替・保存先表示を確認する
// 同じ形をしている。起動時の設定値・環境変数を変えて確かめる spec ではないため、
// Electron の起動 1 回を全テストで共有できる。
//
// 各サブグループ（元の spec 単位）は test.describe としてネストし、元のヘルパー関数・
// 定数はそのブロック内のローカルスコープに置く。外側の beforeEach で win.reload() し、
// window.VKIpc.invoke の差し替えを毎回リセットする（差し替えは JS 実行コンテキストに
// 乗っているため reload で消える。各サブグループの元の beforeEach/afterEach はそのまま
// 内側に残し、reload の後に実行される）。
test.describe.serial('設定パネル: タブ・保存先表示系（issue #348 で起動共有）', () => {
  let app;
  let win;
  let tmpRoot;
  const PANEL = (index) => `#settings-panel-${index}`;
  const TAB = (index) => `#settings-tab-${index}`;

  test.beforeAll(async () => {
    const port = await getFreePort();
    ({ app, win, tmpRoot } = await launchAppAndWait({
      port,
      prefix: 'vk-terminals-e2e-settings-shared-tabs-',
    }));
  });

  test.afterAll(async () => {
    await closeApp({ app, tmpRoot });
  });

  test.beforeEach(async () => {
    await win.reload();
    await win.waitForSelector('#sidebar', { state: 'attached' });
  });

  // ─── 旧 settings-tabs.smoke.spec.js（issue #167） ────────────────────────
  test.describe('設定モーダルのタブ UI（issue #167）', () => {
    // renderer の window.VKIpc.invoke（renderer 側の中継レイヤ／issue #268）を差し替え、
    // tabs 付き descriptor を返させる。main.js の settings:describe が tabs を含めて
    // 返す形（PR の変更）を模したもの。groups には tab キーで所属タブを指定し、
    // group ごとに targetPaths（保存先）を持たせる。
    async function installTabbedDescriptor(win) {
      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        const desc = {
          available: true,
          title: 'タブ設定',
          note: 'すべてのタブの内容は保存時にまとめて反映されます。',
          targetPath: '',
          appVersion: '0.0.0-test',
          hasMultipleTargets: true,
          // タブ定義（PR の新機能）。
          tabs: [
            { id: 'general', label: '基本' },
            { id: 'tokens', label: 'トークン' },
          ],
          targetPaths: ['/tmp/general.json', '/tmp/tokens.json'],
          groups: [
            {
              label: 'API 設定',
              tab: 'general',
              targetPaths: ['/tmp/general.json'],
              fields: [{ key: 'host', label: 'API ホスト', type: 'text' }],
            },
            {
              label: 'トークン設定',
              tab: 'tokens',
              targetPaths: ['/tmp/tokens.json'],
              fields: [
                {
                  key: 'limit',
                  label: 'トークン上限',
                  type: 'text',
                  // 数字のみ許容する pattern（非アクティブタブの不正値→保存時自動切替の検証用）。
                  pattern: '^[0-9]+$',
                  invalidMessage: '数字のみで入力してください',
                },
              ],
            },
          ],
          values: { host: '', limit: '' },
        };
        window.__savedPayloads = [];
        vkIpc.invoke = (channel, payload) => {
          if (channel === 'settings:describe') return Promise.resolve(desc);
          if (channel === 'settings:save') {
            window.__savedPayloads.push(payload);
            return Promise.resolve({ ok: true, writtenKeys: Object.keys(payload) });
          }
          return Promise.resolve(null);
        };
      });
    }

    // group が tab 順にグルーピングされるため、フィールド id は general(host)=0 → tokens(limit)=1。
    const HOST_ID = '#set-field-0';
    const LIMIT_ID = '#set-field-1';
    const TAB0 = '#settings-tab-0'; // 基本
    const TAB1 = '#settings-tab-1'; // トークン

    // 各テストの前にモックを入れ直し、モーダルを開き直す（DOM を毎回まっさらに）。
    test.beforeEach(async () => {
      await installTabbedDescriptor(win);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
      await win.waitForSelector('.settings-tabs', { state: 'visible' });
    });

    // 各テストの後に閉じるボタンでモーダルを閉じる（次テストで再オープンできるように）。
    test.afterEach(async () => {
      const closeBtn = win.locator('.settings-close');
      if (await closeBtn.count()) {
        await closeBtn.click().catch(() => {});
      }
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
    });

    test('タブ切替で他タブの入力値が保持される', async () => {
      // 基本タブで host を入力。
      await win.locator(HOST_ID).fill('example.com');
      // トークンタブへ切替 → limit を入力。
      await win.locator(TAB1).click();
      await expect(win.locator('#settings-panel-1')).toBeVisible();
      await win.locator(LIMIT_ID).fill('100');
      // 基本タブへ戻ると host の入力が保持されている。
      await win.locator(TAB0).click();
      await expect(win.locator(HOST_ID)).toHaveValue('example.com');
      // 再度トークンタブへ戻っても limit が保持されている。
      await win.locator(TAB1).click();
      await expect(win.locator(LIMIT_ID)).toHaveValue('100');
    });

    test('キーボード操作: ←/→/Home/End でタブ移動できる', async () => {
      // 先頭タブへフォーカスを当ててから矢印操作。
      await win.locator(TAB0).focus();
      // → で次のタブへ（自動選択）。
      await win.keyboard.press('ArrowRight');
      await expect(win.locator(TAB1)).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator(TAB1)).toHaveAttribute('tabindex', '0');
      await expect(win.locator(TAB0)).toHaveAttribute('tabindex', '-1');
      await expect(win.locator('#settings-panel-1')).toBeVisible();
      // ← で前のタブへ戻る。
      await win.keyboard.press('ArrowLeft');
      await expect(win.locator(TAB0)).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator('#settings-panel-0')).toBeVisible();
      // End で最後のタブへ。
      await win.keyboard.press('End');
      await expect(win.locator(TAB1)).toHaveAttribute('aria-selected', 'true');
      // Home で先頭のタブへ。
      await win.keyboard.press('Home');
      await expect(win.locator(TAB0)).toHaveAttribute('aria-selected', 'true');
      // フォーカスが移動先タブに乗っている（roving）。
      const focusedId = await win.evaluate(() => document.activeElement && document.activeElement.id);
      expect(focusedId).toBe('settings-tab-0');
    });

    test('編集したタブに未保存インジケータと SR 向け aria-label が付く', async () => {
      // 初期はどのタブも dirty ではない。
      await expect(win.locator(TAB0)).not.toHaveClass(/is-dirty/);
      // 基本タブの host を編集する。
      await win.locator(HOST_ID).fill('changed.example');
      // 基本タブに is-dirty が付き、未保存ドットが可視になる。
      await expect(win.locator(TAB0)).toHaveClass(/is-dirty/);
      const dotOpacity = await win.locator(`${TAB0} .settings-tab-dirty`).evaluate(
        (el) => getComputedStyle(el).opacity
      );
      expect(dotOpacity).toBe('1');
      // スクリーンリーダー向けに「未保存の変更あり」を含む aria-label が付く。
      await expect(win.locator(TAB0)).toHaveAttribute('aria-label', /未保存の変更あり/);
      // 編集していないトークンタブには付かない。
      await expect(win.locator(TAB1)).not.toHaveClass(/is-dirty/);
    });

    test('非アクティブタブの pattern 不正値は保存時に該当タブへ自動切替＋フォーカス', async () => {
      // トークンタブへ切替 → limit に不正値（数字以外）を入力。
      await win.locator(TAB1).click();
      await win.locator(LIMIT_ID).fill('abc');
      // 基本タブへ戻し、トークンタブを非アクティブ（hidden）にする。
      await win.locator(TAB0).click();
      await expect(win.locator('#settings-panel-1')).toBeHidden();

      // 保存を押す。
      await win.locator('.settings-save').click();

      // 保存は中断される（settings:save は呼ばれない）。
      const saved = await win.evaluate(() => window.__savedPayloads.length);
      expect(saved).toBe(0);
      // 不正値のあるトークンタブへ自動で切り替わり、パネルが可視になる。
      await expect(win.locator(TAB1)).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator('#settings-panel-1')).toBeVisible();
      // 最初の不正欄（limit）へフォーカスが移動する。
      const focusedId = await win.evaluate(() => document.activeElement && document.activeElement.id);
      expect(focusedId).toBe('set-field-1');
      // 総括メッセージも表示される。
      await expect(win.locator('.settings-msg')).toHaveText('入力内容に問題があります');
    });

    test('全タブ正常値で保存すると成功し、未保存インジケータが解除される', async () => {
      // 基本タブ host を編集（dirty 化）。
      await win.locator(HOST_ID).fill('ok.example');
      await expect(win.locator(TAB0)).toHaveClass(/is-dirty/);
      // トークンタブへ切替 → 正常な数字を入力（dirty 化）。
      await win.locator(TAB1).click();
      await win.locator(LIMIT_ID).fill('200');
      await expect(win.locator(TAB1)).toHaveClass(/is-dirty/);

      // 保存する。
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveText('保存しました。反映状況は設定の案内をご確認ください。');
      // 両タブの値がまとめて保存される。
      const payload = await win.evaluate(() => window.__savedPayloads[window.__savedPayloads.length - 1]);
      expect(payload.host).toBe('ok.example');
      expect(payload.limit).toBe('200');
      // 保存成功で未保存インジケータが両タブとも解除される。
      await expect(win.locator(TAB0)).not.toHaveClass(/is-dirty/);
      await expect(win.locator(TAB1)).not.toHaveClass(/is-dirty/);
    });
  });

  // ─── 旧 settings-multitarget-display.smoke.spec.js（PR #160） ────────────
  test.describe('設定モーダルのマルチターゲット表示（PR #160）', () => {
    // renderer の window.VKIpc.invoke（renderer 側の中継レイヤ／issue #268）を差し替え、
    // settings:describe の応答を注入する。main.js の settings:describe が返す形
    // （group ごとに targetPaths を持ち、hasMultipleTargets / targetPath / targetPaths
    // を含む）を模したもの。
    async function installMultiTargetDescriptor(win) {
      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        const desc = {
          available: true,
          title: 'マルチターゲット設定',
          note: '',
          // マルチターゲット時はトップレベル targetPath は空（各 group が別ファイル）。
          targetPath: '',
          appVersion: '0.0.0-test',
          hasMultipleTargets: true,
          targetPaths: ['/tmp/group-a.json', '/tmp/group-b.json'],
          groups: [
            {
              label: 'グループA',
              targetPaths: ['/tmp/group-a.json'],
              fields: [{ key: 'aValue', label: 'A の値', type: 'text' }],
            },
            {
              label: 'グループB',
              targetPaths: ['/tmp/group-b.json'],
              fields: [{ key: 'bValue', label: 'B の値', type: 'text' }],
            },
          ],
          values: { aValue: '', bValue: '' },
        };
        vkIpc.invoke = (channel) => {
          if (channel === 'settings:describe') return Promise.resolve(desc);
          if (channel === 'settings:save') return Promise.resolve({ ok: true });
          return Promise.resolve(null);
        };
      });
    }

    // 単一ターゲット（従来 descriptor）の describe 応答を注入する。
    async function installSingleTargetDescriptor(win) {
      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        const desc = {
          available: true,
          title: '単一ターゲット設定',
          note: '',
          targetPath: '/tmp/single-config.json',
          appVersion: '0.0.0-test',
          hasMultipleTargets: false,
          targetPaths: ['/tmp/single-config.json'],
          groups: [
            {
              label: 'グループA',
              // 単一ターゲット時も describe は group ごとの targetPaths を返しうるが、
              // hasMultipleTargets が false なので renderer は group 別表示を出さない。
              targetPaths: ['/tmp/single-config.json'],
              fields: [{ key: 'aValue', label: 'A の値', type: 'text' }],
            },
          ],
          values: { aValue: '' },
        };
        vkIpc.invoke = (channel) => {
          if (channel === 'settings:describe') return Promise.resolve(desc);
          if (channel === 'settings:save') return Promise.resolve({ ok: true });
          return Promise.resolve(null);
        };
      });
    }

    // 各テストの後に閉じるボタンでモーダルを閉じる（二重オープン抑止のロックを確実に解放し、
    // 次テストで再オープンできるようにする。Escape でも閉じるが、閉じ処理を確定させるため
    // 閉じるボタンを明示クリックし、DOM から detach されるまで待つ）。
    test.afterEach(async () => {
      const closeBtn = win.locator('.settings-close');
      if (await closeBtn.count()) {
        await closeBtn.click().catch(() => {});
      } else {
        await win.keyboard.press('Escape');
      }
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
    });

  });

  // ─── 旧 settings-empty-tab-guidance.smoke.spec.js（PR #272 / issue #275） ─
  test.describe('重複除去で空になったタブの案内と導線（PR #272 / issue #275）', () => {
    async function openSettings(win) {
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
    }

    const EMPTY_MESSAGE = 'このタブに表示できる設定項目はありません。';

    // 案内メッセージの 5 パターンを 1 つに詰めたディスクリプタ。
    // タブの並びは MATRIX_TAB を正とする（タブを増やすと後続の index がずれるため、
    // テスト側は数値ではなく名前で参照する）。
    const MATRIX_TAB = {
      fields: 0,      // 実欄あり
      onlyDesc: 1,    // 説明だけ
      emptyGroup: 2,  // 項目が空のグループだけ
      noteOnly: 3,    // note だけ
      noGroup: 4,     // グループも説明も無い
      deduped: 5,     // 重複除去で空になる
    };

    const NOTE_ONLY_TEXT = 'この機能は環境変数で設定します。';

    function matrixDescriptor() {
      return {
        available: true,
        title: '空タブ案内の検証',
        note: '保存後に反映されます。',
        targetPath: '/tmp/settings.json',
        appVersion: '0.0.0-test',
        tabs: [
          { id: 'fields', label: '実欄あり' },
          {
            id: 'onlyDesc',
            label: '説明だけ',
            content: [
              { type: 'paragraph', text: '説明だけのタブです。' },
              { type: 'tabLink', label: '接続先の設定へ移動', tab: 'fields', field: 'host' },
              // 重複除去で欄が消えて空になるタブへ向けた移動ボタン。押した先が案内メッセージ
              // だけの行き止まりになるため、issue #275 でブロックごと表示しないようにした。
              { type: 'tabLink', label: '重複タブへ移動', tab: 'deduped', field: 'host' },
              // field の所属タブ（fields）が宣言した tab と食い違う移動ボタン。移動先自体は
              // 空ではないので、field の指定だけを落としてタブ移動は効かせる（#272 の仕様）。
              { type: 'tabLink', label: '空グループタブへ移動', tab: 'emptyGroup', field: 'host' },
              // note だけのタブは「表示できる内容がある」ので移動先として有効（ボタンは残る）。
              { type: 'tabLink', label: 'note だけのタブへ移動', tab: 'noteOnly' },
            ],
          },
          { id: 'emptyGroup', label: '空グループ' },
          { id: 'noteOnly', label: 'note だけ', note: NOTE_ONLY_TEXT },
          { id: 'noGroup', label: '中身なし' },
          { id: 'deduped', label: '重複' },
        ],
        groups: [
          {
            label: '基本設定',
            tab: 'fields',
            fields: [
              { key: 'host', label: '接続先', type: 'text' },
              { key: 'port', label: 'ポート', type: 'text' },
            ],
          },
          // 元から fields が空のグループ。このタブのグループはこれ 1 つだけなので、legend を
          // 省く条件（グループが 1 つ）に当たるが、欄が無いので省かず legend を出す。
          // 省くと枠線と余白だけの空箱になり、案内文も出ないまま行き止まりが残る（issue #275）。
          { label: '未実装の設定', tab: 'emptyGroup', fields: [] },
          // 重複除去で空になるグループ。host は fields タブ側が先に描画されるので落ちる。
          {
            label: '重複した設定',
            tab: 'deduped',
            fields: [{ key: 'host', label: '後から描画される接続先', type: 'text' }],
          },
        ],
        values: { host: '', port: '' },
      };
    }

    test.afterEach(async () => {
      const closeButton = win.locator('.settings-close');
      if (await closeButton.count() && await closeButton.isVisible()) {
        await closeButton.click().catch(() => {});
      }
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
      await restoreInvoke(win).catch(() => {});
    });

    // ─── 観点 2: 案内メッセージの出る／出ないの境界 ─────────────────────────────

    // ─── 観点 1: 移動ボタンの導線（重複あり） ─────────────────────────────────

    test('移動ボタンは重複の 1 件目へ着地し、その値がそのまま保存される', async () => {
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      await win.locator(TAB(MATRIX_TAB.onlyDesc)).click();
      await win.getByRole('button', { name: '接続先の設定へ移動' }).click();

      // 着地先タブがアクティブになり、欄にフォーカスが乗り、表示領域内に収まる。
      await expect(win.locator(TAB(MATRIX_TAB.fields))).toHaveAttribute('aria-selected', 'true');
      const target = win.getByLabel('接続先', { exact: true });
      await expect(target).toBeFocused();
      const inView = await target.evaluate((el) => {
        const view = el.closest('.settings-view-config').getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return box.top >= view.top && box.bottom <= view.bottom;
      });
      expect(inView).toBe(true);

      // 着地した欄へ入力 → 保存すると、その値が保存処理へ渡る。
      await target.fill('landed.example');
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveClass(/ok/);
      expect((await lastSavedPayload(win)).host).toBe('landed.example');
    });

    test('移動ボタンをキーボード（Enter / Space）で押しても同じ欄へ着地する', async () => {
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      // 矢印キーだけで説明タブへ移り、Tab でパネル内の移動ボタンまで到達する。
      await win.locator(TAB(MATRIX_TAB.fields)).focus();
      await win.keyboard.press('ArrowRight');
      await expect(win.locator(TAB(MATRIX_TAB.onlyDesc))).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator(TAB(MATRIX_TAB.onlyDesc))).toBeFocused();

      // Tab を送って移動ボタンへ辿り着けること（マウス前提の導線になっていない）。
      const tabLink = win.locator(`${PANEL(MATRIX_TAB.onlyDesc)} .settings-content-tablink`).first();
      let reached = false;
      for (let i = 0; i < 6 && !reached; i += 1) {
        await win.keyboard.press('Tab');
        reached = await tabLink.evaluate((el) => el === document.activeElement);
      }
      expect(reached, 'Tab キーで移動ボタンへ到達できない').toBe(true);

      // Enter で押すと欄まで運ばれる。
      await win.keyboard.press('Enter');
      await expect(win.locator(TAB(MATRIX_TAB.fields))).toHaveAttribute('aria-selected', 'true');
      await expect(win.getByLabel('接続先', { exact: true })).toBeFocused();

      // Space でも同じ（button 要素の既定の活性化キー両方を確かめる）。
      await win.locator(TAB(MATRIX_TAB.onlyDesc)).click();
      await tabLink.focus();
      await win.keyboard.press('Space');
      await expect(win.locator(TAB(MATRIX_TAB.fields))).toHaveAttribute('aria-selected', 'true');
      await expect(win.getByLabel('接続先', { exact: true })).toBeFocused();
    });

    test('note だけのタブへの移動ボタンは残り、着地先に案内メッセージは出ない', async () => {
      // note に代替手段を書いたタブは「表示できる内容がある」ので移動先として有効。
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      await win.locator(TAB(MATRIX_TAB.onlyDesc)).click();
      await win.getByRole('button', { name: 'note だけのタブへ移動' }).click();

      await expect(win.locator(TAB(MATRIX_TAB.noteOnly))).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator(TAB(MATRIX_TAB.noteOnly))).toBeFocused();
      await expect(win.locator(`${PANEL(MATRIX_TAB.noteOnly)} .settings-tab-note`)).toHaveText(NOTE_ONLY_TEXT);
      // note を打ち消す案内メッセージは出ない。
      await expect(win.locator(`${PANEL(MATRIX_TAB.noteOnly)} .settings-empty`)).toHaveCount(0);
    });

    test('移動先タブに属さない field を指す移動ボタンは、タブ移動だけが効く', async () => {
      // field（host）は「実欄あり」タブの欄で、宣言された tab（空グループ）とは食い違う。
      // 採用すると経路によって別のタブへ飛ぶため field だけを落とし、タブ移動は効かせる。
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      await win.locator(TAB(MATRIX_TAB.onlyDesc)).click();
      await win.getByRole('button', { name: '空グループタブへ移動' }).click();

      // 宣言どおり「空グループ」タブへ着地し、食い違う field のタブへは飛ばない。
      await expect(win.locator(TAB(MATRIX_TAB.emptyGroup))).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator(PANEL(MATRIX_TAB.emptyGroup))).toBeVisible();
      await expect(win.locator(TAB(MATRIX_TAB.fields))).toHaveAttribute('aria-selected', 'false');
      // field を落としたぶん、フォーカスは移動先のタブボタンへフォールバックする
      // （食い違う field が属する「実欄あり」タブは開かれないままになる）。
      await expect(win.locator(TAB(MATRIX_TAB.emptyGroup))).toBeFocused();
      await expect(win.locator(PANEL(MATRIX_TAB.fields))).toBeHidden();
    });

    test('タブバーから直接開いた空タブは、案内メッセージが読めてキーボードでも抜け出せる', async () => {
      // #258 / #272 の成果（着いてしまった人に理由が読める・そこから抜け出せる）は残す。
      // #275 で移動ボタンからは行けなくなったため、確認はタブバーから開く経路で行う。
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      await win.locator(TAB(MATRIX_TAB.deduped)).click();
      await expect(win.locator(TAB(MATRIX_TAB.deduped))).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator(PANEL(MATRIX_TAB.deduped))).toBeVisible();
      // 真っ白ではなく理由が読める。
      await expect(win.locator(`${PANEL(MATRIX_TAB.deduped)} .settings-empty`)).toHaveText(EMPTY_MESSAGE);
      // パネル自身もフォーカス可能（入力欄が無くても読み上げで辿れる）。
      await expect(win.locator(PANEL(MATRIX_TAB.deduped))).toHaveAttribute('tabindex', '0');

      // タブボタンへフォーカスを置けば、そこから矢印キーで隣のタブへ抜けられる。
      await win.locator(TAB(MATRIX_TAB.deduped)).focus();
      await expect(win.locator(TAB(MATRIX_TAB.deduped))).toBeFocused();
      await win.keyboard.press('ArrowLeft');
      await expect(win.locator(TAB(MATRIX_TAB.noGroup))).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator(TAB(MATRIX_TAB.noGroup))).toBeFocused();
    });

    test('空タブを開いたまま Home / End / 矢印キーでタブ移動を続けられる', async () => {
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      // deduped は末尾のタブ（End / 回り込みの着地先も deduped になる）。
      await win.locator(TAB(MATRIX_TAB.deduped)).click();
      await win.locator(TAB(MATRIX_TAB.deduped)).focus();
      await win.keyboard.press('Home');
      await expect(win.locator(TAB(MATRIX_TAB.fields))).toHaveAttribute('aria-selected', 'true');
      await win.keyboard.press('End');
      await expect(win.locator(TAB(MATRIX_TAB.deduped))).toHaveAttribute('aria-selected', 'true');
      // 末尾から右へ回り込んで先頭へ戻る。
      await win.keyboard.press('ArrowRight');
      await expect(win.locator(TAB(MATRIX_TAB.fields))).toHaveAttribute('aria-selected', 'true');
      await win.keyboard.press('ArrowLeft');
      await expect(win.locator(TAB(MATRIX_TAB.deduped))).toHaveAttribute('aria-selected', 'true');

      // 空タブを見ている状態でも Escape で閉じられる。
      await win.keyboard.press('Escape');
      await win.waitForSelector('.settings-modal', { state: 'detached' });
      await expect(win.locator('.settings-modal')).toHaveCount(0);
    });

    // ─── 観点 3 / 4: フッターの出し分けと未保存インジケータ ─────────────────────

    test('空になったタブでは保存が隠れるが、他タブに未保存の変更があれば隠れない', async () => {
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      // 空になったタブ単体では保存対象が無いので「閉じる」だけ。
      await win.locator(TAB(MATRIX_TAB.deduped)).click();
      await expect(win.locator('.settings-save')).toBeHidden();
      await expect(win.locator('.settings-save-hint')).toBeHidden();
      await expect(win.locator('.settings-cancel')).toHaveText('閉じる');

      // 実欄があるタブへ戻して編集する。
      await win.locator(TAB(MATRIX_TAB.fields)).click();
      await expect(win.locator('.settings-save')).toBeVisible();
      await win.getByLabel('接続先', { exact: true }).fill('dirty.example');

      // 未保存インジケータは編集した欄が描画されているタブにだけ付く。
      // 重複した 2 件目が消えた分、印が別タブへ迷子になっていないことを確かめる。
      await expect(win.locator(TAB(MATRIX_TAB.fields))).toHaveClass(/is-dirty/);
      await expect(win.locator(TAB(MATRIX_TAB.fields))).toHaveAttribute('aria-label', '実欄あり（未保存の変更あり）');
      for (const index of [
        MATRIX_TAB.onlyDesc,
        MATRIX_TAB.emptyGroup,
        MATRIX_TAB.noteOnly,
        MATRIX_TAB.noGroup,
        MATRIX_TAB.deduped,
      ]) {
        await expect(win.locator(TAB(index))).not.toHaveClass(/is-dirty/);
      }

      // 未保存の変更を抱えた状態で空タブへ移っても、保存する手段は残る
      // （隠すと「閉じる」しか押せず編集内容を捨てることになる）。
      await win.locator(TAB(MATRIX_TAB.deduped)).click();
      await expect(win.locator('.settings-save')).toBeVisible();
      await expect(win.locator('.settings-cancel')).toHaveText('キャンセル');
      // 空タブから押しても保存でき、値も正しい。
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveClass(/ok/);
      expect((await lastSavedPayload(win)).host).toBe('dirty.example');
      // 保存が済めば印は解除される。
      await expect(win.locator(TAB(MATRIX_TAB.fields))).not.toHaveClass(/is-dirty/);
    });

    // ─── 観点 5: 保存対象が 1 つも無い極端な定義 ───────────────────────────────

    test('全タブが空の定義でもパネルは壊れず、閉じる操作だけが残る', async () => {
      await installDescriptorRecordingSaves(win, {
        available: true,
        title: '全タブ空の検証',
        note: '保存後に反映されます。',
        targetPath: '/tmp/settings.json',
        tabs: [
          { id: 'a', label: 'あ' },
          { id: 'b', label: 'い' },
          { id: 'c', label: 'う' },
        ],
        groups: [],
        values: {},
      });
      await openSettings(win);

      // 3 タブすべてに案内メッセージが出る。
      await expect(win.locator('.settings-tab')).toHaveCount(3);
      await expect(win.locator('.settings-tab-panel .settings-empty')).toHaveCount(3);
      await expect(win.locator('.settings-empty').first()).toHaveText(EMPTY_MESSAGE);
      // 入力欄は 1 つも無く、保存はどのタブでも出ない。
      await expect(win.locator('.settings-form input, .settings-form select, .settings-form textarea'))
        .toHaveCount(0);
      for (const index of [0, 1, 2]) {
        await win.locator(TAB(index)).click();
        await expect(win.locator(TAB(index))).toHaveAttribute('aria-selected', 'true');
        await expect(win.locator(PANEL(index))).toBeVisible();
        await expect(win.locator('.settings-save')).toBeHidden();
        await expect(win.locator('.settings-cancel')).toHaveText('閉じる');
      }
      // 操作不能にはならない（閉じられる）。
      await win.locator('.settings-cancel').click();
      await win.waitForSelector('.settings-modal', { state: 'detached' });
      await expect(win.locator('.settings-modal')).toHaveCount(0);
    });

    // ─── 観点 6: デグレ確認 ───────────────────────────────────────────────────

    test('タブを使わない表示でも重複除去が効き、最初の欄の値が保存される', async () => {
      // タブ無しモードは案内メッセージの対象外。重複除去だけが効いていることを確かめる。
      await installDescriptorRecordingSaves(win, {
        available: true,
        title: 'タブ無しの重複検証',
        note: '保存後に反映されます。',
        targetPath: '/tmp/settings.json',
        groups: [
          { label: '先の設定', fields: [{ key: 'host', label: '先の接続先', type: 'text' }] },
          { label: '後の設定', fields: [{ key: 'host', label: '後の接続先', type: 'text' }] },
        ],
        values: { host: '' },
      });
      await openSettings(win);

      // タブ UI は出ず、重複した 2 件目の欄は描画されない。
      await expect(win.locator('.settings-tabs')).toHaveCount(0);
      await expect(win.getByLabel('先の接続先', { exact: true })).toBeVisible();
      await expect(win.getByLabel('後の接続先', { exact: true })).toHaveCount(0);
      // 空になったグループは枠ごと消え、残るのは 1 グループだけ。
      await expect(win.locator('fieldset.settings-group')).toHaveCount(1);

      await win.getByLabel('先の接続先', { exact: true }).fill('notabs.example');
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveClass(/ok/);
      expect((await lastSavedPayload(win)).host).toBe('notabs.example');
    });

    test('重複の無い定義では案内メッセージが出ず、全欄が表示・保存できる', async () => {
      await installDescriptorRecordingSaves(win, {
        available: true,
        title: '重複なしの検証',
        note: '保存後に反映されます。',
        targetPath: '/tmp/settings.json',
        tabs: [
          { id: 'general', label: '基本' },
          { id: 'net', label: '通信' },
        ],
        groups: [
          { label: '基本設定', tab: 'general', fields: [{ key: 'host', label: '接続先', type: 'text' }] },
          {
            label: '通信設定',
            tab: 'net',
            fields: [
              { key: 'port', label: 'ポート', type: 'text' },
              { key: 'secure', label: 'TLS を使う', type: 'boolean' },
            ],
          },
        ],
        values: { host: 'a', port: '1', secure: false },
      });
      await openSettings(win);

      await expect(win.locator('.settings-empty')).toHaveCount(0);
      await expect(win.locator(`${PANEL(0)} input`)).toHaveCount(1);
      await win.locator(TAB(1)).click();
      await expect(win.locator(`${PANEL(1)} input`)).toHaveCount(2);

      // 両タブを編集して 1 回の保存でまとめて送れる（従来どおり）。
      await win.getByLabel('ポート', { exact: true }).fill('2');
      await win.locator(TAB(0)).click();
      await win.getByLabel('接続先', { exact: true }).fill('b');
      await expect(win.locator(TAB(0))).toHaveClass(/is-dirty/);
      await expect(win.locator(TAB(1))).toHaveClass(/is-dirty/);
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveClass(/ok/);
      expect(await lastSavedPayload(win)).toEqual({ host: 'b', port: '2' });
    });

    test('組み込みスキーマでは案内メッセージが出ず、設定項目が従来どおり表示される', async () => {
      // window.VKIpc の差し替えを外し、settings-schema.json を読む実経路で確認する。
      await restoreInvoke(win);
      await openSettings(win);

      // 組み込みは「設定」「モバイルから確認」の 2 タブ。どちらも空ではないので案内は出ない。
      await expect(win.locator('.settings-tab')).toHaveCount(2);
      await expect(win.locator('.settings-empty')).toHaveCount(0);
      await expect(win.locator(`${PANEL(0)} input`).first()).toBeVisible();
      await expect(win.locator('.settings-save')).toBeVisible();

      // 説明タブへ移っても案内メッセージは増えない（説明コンテンツがあるため）。
      await win.locator(TAB(1)).click();
      await expect(win.locator('.settings-empty')).toHaveCount(0);
      await expect(win.locator('.settings-save')).toBeHidden();
    });
  });

  // ─── 入力欄グループの後ろの説明（contentAfter） ─────────────────────────────
  //
  // 描画位置は単体テストでは確かめられない（normalizeSettingsTabs はブロックの配列を
  // 返すだけで、パネル内のどこに置かれるかは描画側が決める）。ここでは
  // 「content → 入力欄グループ → contentAfter」の並びを実 DOM で見る。
  test.describe('入力欄の後ろに置く説明', () => {
    function contentAfterDescriptor() {
      return {
        available: true,
        title: 'contentAfter の検証',
        targetPath: '/tmp/settings.json',
        appVersion: '0.0.0-test',
        tabs: [
          {
            id: 'orchestrator',
            label: 'Orchestrator',
            content: [{ type: 'callout', tone: 'info', label: '状況', text: '入力欄より前の案内' }],
            contentAfter: [{ type: 'paragraph', text: '入力欄より後ろの説明' }],
          },
          {
            id: 'agents',
            label: 'VK Agents',
            content: [{ type: 'paragraph', text: '入力欄より前の段落' }],
            contentAfter: [
              { type: 'heading', text: 'ルールの差し替え' },
              { type: 'paragraph', text: 'ルールを上書きできます。' },
            ],
          },
          {
            id: 'heading3',
            label: 'h3 見出し',
            content: [{ type: 'heading', text: '入力欄より前の見出し' }],
          },
          {
            id: 'heading4',
            label: 'h4 見出し',
            content: [{ type: 'heading', level: 4, text: '入力欄より前の小見出し' }],
          },
          {
            id: 'list',
            label: 'リスト',
            content: [{ type: 'list', items: ['入力欄より前の項目'] }],
          },
          {
            id: 'links',
            label: 'リンク',
            content: [{ type: 'links', items: [{ label: '入力欄より前のリンク', url: 'https://example.com/' }] }],
          },
          {
            id: 'plain',
            label: '説明なし',
            contentAfter: [{ type: 'paragraph', text: '入力欄より後ろだけの説明' }],
          },
        ],
        groups: [
          {
            label: '基本設定',
            tab: 'orchestrator',
            fields: [{ key: 'template', label: 'コマンドテンプレート', type: 'text' }],
          },
          {
            label: 'エージェント共通設定',
            tab: 'agents',
            fields: [{ key: 'model', label: 'モデル', type: 'text' }],
          },
          {
            label: 'h3 見出し設定',
            tab: 'heading3',
            fields: [{ key: 'heading3Value', label: 'h3 見出しの値', type: 'text' }],
          },
          {
            label: 'h4 見出し設定',
            tab: 'heading4',
            fields: [{ key: 'heading4Value', label: 'h4 見出しの値', type: 'text' }],
          },
          {
            label: 'リスト設定',
            tab: 'list',
            fields: [{ key: 'listValue', label: 'リストの値', type: 'text' }],
          },
          {
            label: 'リンク設定',
            tab: 'links',
            fields: [{ key: 'linksValue', label: 'リンクの値', type: 'text' }],
          },
          {
            label: '説明なし設定',
            tab: 'plain',
            fields: [{ key: 'plainValue', label: '説明なしの値', type: 'text' }],
          },
        ],
        values: {
          template: '', model: '', heading3Value: '', heading4Value: '',
          listValue: '', linksValue: '', plainValue: '',
        },
      };
    }

    test.beforeEach(async () => {
      await installDescriptor(win, contentAfterDescriptor());
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
      await win.waitForSelector('.settings-tabs', { state: 'visible' });
    });

    test.afterEach(async () => {
      const closeButton = win.locator('.settings-close');
      if (await closeButton.count() && await closeButton.isVisible()) {
        await closeButton.click().catch(() => {});
      }
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
      await restoreInvoke(win).catch(() => {});
    });

    test('contentAfter は入力欄グループより後ろに描く', async () => {
      const order = await win.evaluate(() => Array.from(
        document.querySelector('#settings-panel-0').children
      )
        .map((el) => el.className.split(' ')[0]));

      // この構成には app / general タブも引き継ぎの項目も無いので、常駐エージェントの入口
      // （issue #731 の優先順 (4)）は、項目を持つ最初のタブ（orchestrator）の末尾、つまり
      // contentAfter のさらに後ろに 1 つだけ付く。入力欄グループ → contentAfter の順は変わらない。
      expect(order).toEqual(['settings-restart-notice', 'settings-content', 'settings-group', 'settings-content', 'resident-entry']);

      // VK Agents 側も入力欄グループを挟んで、前後に説明を描く。
      const agentsOrder = await win.evaluate(() => Array.from(
        document.querySelector('#settings-panel-1').children
      )
        .map((el) => el.className.split(' ')[0]));
      expect(agentsOrder).toEqual(['settings-restart-notice', 'settings-content', 'settings-group', 'settings-content']);

      // content を持たないタブでは、入力欄の前に空の説明容器を描かない。
      await win.locator(TAB(6)).click();
      const plainOrder = await win.locator(PANEL(6)).evaluate((panel) => Array.from(
        panel.children
      )
        .map((el) => el.className.split(' ')[0]));
      expect(plainOrder).toEqual(['settings-restart-notice', 'settings-group', 'settings-content']);

      // 空の説明容器由来の余白がグループ上に付かず、パネル上端と枠線が揃う。
      const plainTopGap = await win.locator(PANEL(6)).evaluate((panel) => (
        panel.querySelector('.settings-group').getBoundingClientRect().top
        - panel.getBoundingClientRect().top
      ));
      expect(plainTopGap).toBe(0);
    });

    test('説明の見える下端と直後のグループ見出し上端を 32px 空ける', async () => {
      // callout は外形、文字で終わるブロックは計算後の font-size / line-height から求めた
      // 字面の下端を使う。
      // hidden のパネルは座標がすべて 0 になるため、先に対象タブへ切り替える。
      const cases = [
        { tabIndex: 0, label: 'callout' },
        { tabIndex: 1, label: '段落' },
        { tabIndex: 2, label: 'h3' },
        { tabIndex: 3, label: 'h4' },
        { tabIndex: 4, label: 'リスト' },
        { tabIndex: 5, label: 'リンク' },
      ];
      const measuredGaps = {};

      for (const { tabIndex, label } of cases) {
        await win.locator(TAB(tabIndex)).click();
        const gap = await win.locator(PANEL(tabIndex)).evaluate((panel) => {
          const contentLastBlock = panel.querySelector('.settings-content > :last-child');
          const group = panel.querySelector('.settings-group');
          const blockRect = contentLastBlock.getBoundingClientRect();
          const style = getComputedStyle(contentLastBlock);
          const fontSize = Number.parseFloat(style.fontSize);
          const lineHeight = Number.parseFloat(style.lineHeight);
          const isTextEnding = contentLastBlock.matches(
            '.settings-content-text, .settings-content-list, .settings-content-links, .settings-content-heading'
          );
          const visibleBottom = blockRect.bottom - (isTextEnding ? (lineHeight - fontSize) / 2 : 0);
          return group.getBoundingClientRect().top - visibleBottom;
        });

        // 設定パネル内の h3 と同じ 32px 段で、説明と次の設定セクションを区切る。
        measuredGaps[label] = gap;
        expect(gap).toBeGreaterThanOrEqual(31.5);
        expect(gap).toBeLessThanOrEqual(32.5);
      }
      console.log(`説明からグループ見出しまでの実測値: ${JSON.stringify(measuredGaps)}`);
    });
  });

  // ─── 旧 settings-render-error-recovery.smoke.spec.js（issue #259） ───────
  test.describe('設定パネル描画エラー後のロック解放（issue #259）', () => {
    // settings:describe の初回応答だけ values を欠落させ、設定フィールドの描画中に
    // desc.values[f.key] の参照エラーを起こす。2 回目以降は正常な応答へ戻すことで、
    // Electron アプリを再起動せずに同じ画面から復帰できるかを検証する。
    async function installRecoverableDescribeFailure(win) {
      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        const originalInvoke = vkIpc.invoke.bind(vkIpc);
        const descriptor = {
          available: true,
          title: '描画エラー復帰テスト',
          note: '',
          targetPath: '/tmp/render-error-recovery.json',
          appVersion: '0.0.0-test',
          hasMultipleTargets: false,
          targetPaths: ['/tmp/render-error-recovery.json'],
          groups: [{
            label: 'テストグループ',
            targetPaths: ['/tmp/render-error-recovery.json'],
            fields: [{ key: 'sample', label: 'サンプル値', type: 'text' }],
          }],
          values: { sample: '復帰後の初期値' },
        };

        window.__settingsDescribeCalls = 0;
        vkIpc.invoke = (channel, ...args) => {
          if (channel !== 'settings:describe') return originalInvoke(channel, ...args);
          window.__settingsDescribeCalls += 1;
          if (window.__settingsDescribeCalls === 1) {
            const { values: _values, ...descriptorWithoutValues } = descriptor;
            return Promise.resolve(descriptorWithoutValues);
          }
          return Promise.resolve(descriptor);
        };
      });
    }

    test('描画失敗後も作りかけの要素を残さず、再起動なしで正常に開き直せる', async () => {
      await installRecoverableDescribeFailure(win);
      const settingsButton = win.locator('#settings-btn');

      // 1 回目は values の欠落で描画を失敗させる。実際の設定ボタンから開く経路を使う。
      await settingsButton.click();
      await expect.poll(
        () => win.evaluate(() => window.__settingsDescribeCalls),
        { message: 'settings:describe の初回応答が処理されること' }
      ).toBe(1);

      // 描画自体は失敗するため、モーダルも作りかけの overlay も画面に残らない。
      await expect(win.locator('.settings-modal')).toHaveCount(0);
      await expect(win.locator('.settings-overlay')).toHaveCount(0);

      // IPC 応答は 2 回目から正常に戻る。同じ Electron プロセスのまま再度ボタンを押すと、
      // ロックが解放済みなので設定パネルを正常に開き直せる。
      await settingsButton.click();
      await expect(win.locator('.settings-modal')).toBeVisible();
      await expect(win.locator('#set-field-0')).toHaveValue('復帰後の初期値');
      await expect.poll(() => win.evaluate(() => window.__settingsDescribeCalls)).toBe(2);

      // 開いたパネルは通常どおり入力でき、設定ボタンを連続クリックしても 2 枚に増えない。
      await win.locator('#set-field-0').fill('操作できる');
      await expect(win.locator('#set-field-0')).toHaveValue('操作できる');
      // overlay は背面のボタンへの物理クリックを遮るため、ボタン要素自身へ連続 click
      // イベントを送る。これで設定ボタンのイベントハンドラを通る二重起動要求を再現する。
      await settingsButton.evaluate((button) => {
        button.click();
        button.click();
      });
      await expect(win.locator('.settings-modal')).toHaveCount(1);
      await expect(win.locator('.settings-overlay')).toHaveCount(1);

      // 通常の閉じる操作でもロックが解放され、さらにもう一度開けることを確認する。
      await win.locator('.settings-close').click();
      await expect(win.locator('.settings-overlay')).toHaveCount(0);
      await settingsButton.click();
      await expect(win.locator('.settings-modal')).toBeVisible();
      await expect(win.locator('.settings-modal')).toHaveCount(1);

      // 背景の暗い部分をクリックする従来の閉じ方も、復帰後のパネルで機能する。
      await win.locator('.settings-overlay').click({ position: { x: 5, y: 5 } });
      await expect(win.locator('.settings-overlay')).toHaveCount(0);
    });
  });
  // ─── 常駐エージェントの定義への入口の置き場所（issue #731 / A49） ─────────────
  test.describe('常駐エージェントの定義への入口は、どの構成でも 1 つだけ決まった場所に出る', () => {
    const HANDOFF = { key: 'residentHandoffThresholdPercent', label: '新しい会話へ自動で引き継ぐタイミング', type: 'select', default: '50', options: [{ value: '50', label: '50%' }] };
    const TEXT = { key: 'host', label: 'API ホスト', type: 'text' };
    async function install(descriptor) {
      await win.evaluate((partial) => {
        const vkIpc = window.VKIpc;
        const desc = { available: true, title: '設定', note: '', targetPath: '', appVersion: '0.0.0-test', hasMultipleTargets: false, targetPaths: [], values: { host: '', residentHandoffThresholdPercent: '50' }, ...partial };
        vkIpc.invoke = (channel) => {
          if (channel === 'settings:describe') return Promise.resolve(desc);
          if (channel === 'settings:save') return Promise.resolve({ ok: true, writtenKeys: [] });
          // 定義の画面（residentAgents.js）とサイドバー（residentSidebar.js）が開閉で呼ぶ IPC。実際の形で返す。
          if (channel === 'resident-agents:read') return Promise.resolve({ agents: [], error: '' });
          if (channel === 'resident-agents:availability') return Promise.resolve({ supported: true, reason: null });
          if (channel === 'resident-agents:states') return Promise.resolve([]);
          return Promise.resolve(null);
        };
      }, descriptor);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
    }
    // 入口の件数と、入口が入っている箱（枠 / タブ / フォーム）・タブの番号・枠の中の最後かを返す。
    const placement = () => win.evaluate(() => {
      const entries = [...document.querySelectorAll('.resident-entry')];
      const entry = entries[0];
      if (!entry) return { count: 0 };
      const group = entry.closest('.settings-group');
      const panel = entry.closest('.settings-tab-panel');
      return {
        count: entries.length,
        inGroup: !!group,
        groupHasHandoff: !!group && group.textContent.includes('新しい会話へ自動で引き継ぐタイミング'),
        lastInGroup: !!group && group.lastElementChild === entry,
        panelIndex: panel ? [...document.querySelectorAll('.settings-tab-panel')].indexOf(panel) : -1,
        lastInPanel: !!panel && !group && [...panel.children].filter(el => !el.hidden).pop() === entry,
        lastInForm: !panel && !group && entry.parentElement.classList.contains('settings-form') && entry.parentElement.lastElementChild === entry,
      };
    });
    test.afterEach(async () => {
      await win.locator('.settings-close').click().catch(() => {});
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
    });

    test('引き継ぎ項目が別のタブにあっても、その枠の最後の 1 つだけ（app タブの末尾には出ない）', async () => {
      await install({
        tabs: [{ id: 'app', label: 'アプリ' }, { id: 'custom', label: '独自' }],
        groups: [{ label: 'アプリ', tab: 'app', fields: [TEXT] }, { label: '常駐エージェント', tab: 'custom', fields: [HANDOFF] }],
      });
      expect(await placement()).toMatchObject({ count: 1, inGroup: true, groupHasHandoff: true, lastInGroup: true, panelIndex: 1 });
    });

    test('app と general の両方があり引き継ぎ項目が無いときは、app タブの末尾の 1 つだけ', async () => {
      await install({
        tabs: [{ id: 'general', label: '基本' }, { id: 'app', label: 'アプリ' }],
        groups: [{ label: '基本', tab: 'general', fields: [TEXT] }, { label: 'アプリ', tab: 'app', fields: [{ key: 'other', label: '別の項目', type: 'text' }] }],
      });
      expect(await placement()).toMatchObject({ count: 1, inGroup: false, panelIndex: 1, lastInPanel: true });
    });

    test('タブなしでは、引き継ぎ項目の枠の最後に出る。項目が無ければフォームの末尾の 1 つ', async () => {
      await install({ groups: [{ label: 'API', fields: [TEXT] }, { label: '常駐エージェント', fields: [HANDOFF] }] });
      expect(await placement()).toMatchObject({ count: 1, inGroup: true, groupHasHandoff: true, lastInGroup: true });
      await win.locator('.settings-close').click();
      await win.waitForSelector('.settings-modal', { state: 'detached' });
      await install({ groups: [{ label: 'API', fields: [TEXT] }] });
      expect(await placement()).toMatchObject({ count: 1, inGroup: false, lastInForm: true });
    });

    for (const [how, close] of [['Escape', (w) => w.keyboard.press('Escape')], ['「閉じる」ボタン', (w) => w.locator('.resident-close').click()]]) {
      test(`入口をキーボードで開き ${how} で閉じると、フォーカスが入口へ戻り、変更した値と未保存の表示が保たれる`, async () => {
        await install({
          tabs: [{ id: 'general', label: '基本' }],
          groups: [{ label: '基本', tab: 'general', fields: [TEXT] }, { label: '常駐エージェント', tab: 'general', fields: [HANDOFF] }],
        });
        await win.locator('#set-field-0').fill('changed.example');
        await expect(win.locator('#settings-tab-0')).toHaveClass(/is-dirty/);
        const open = win.locator('.resident-open');
        await open.focus();
        await win.keyboard.press('Enter');
        await expect(win.locator('.resident-modal')).toBeVisible();
        await close(win);
        await expect(win.locator('.resident-modal')).toHaveCount(0);
        await expect(open).toBeFocused();
        await expect(win.locator('#set-field-0')).toHaveValue('changed.example');
        await expect(win.locator('#settings-tab-0')).toHaveClass(/is-dirty/);
      });
    }
  });
  // 基本フィールドも同じ既定設定で起動できる。外側の再読み込みで IPC とフォームを初期化する。
  // ─── 旧 settings-duplicate-key.smoke.spec.js（issue #258） ───────────────
  test.describe('設定キー重複時の移動先と保存値（issue #258）', () => {
    // 同じ key の欄を別タブへ置き、説明タブの移動ボタンから先に描画される欄へ着地させる。
    // 保存処理が別の欄を採用すると、着地した欄へ入力した値と保存値が食い違う。
    async function installDuplicateKeyDescriptor(win) {
      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        const desc = {
          available: true,
          title: '重複キー設定',
          note: '保存後に反映されます。',
          targetPath: '/tmp/settings.json',
          appVersion: '0.0.0-test',
          tabs: [
            { id: 'general', label: '基本' },
            { id: 'tokens', label: 'トークン' },
            {
              id: 'guide',
              label: '案内',
              content: [
                {
                  type: 'tabLink',
                  label: '接続先を設定',
                  tab: 'general',
                  field: 'duplicate',
                },
              ],
            },
          ],
          // 宣言順と描画順を逆にし、実際の描画順（タブ順）で先に現れる基本タブの欄を
          // 移動先・保存対象として一貫して採用できることを確かめる。
          groups: [
            {
              label: 'トークン設定',
              tab: 'tokens',
              fields: [
                { key: 'duplicate', label: '後から描画される接続先', type: 'text' },
              ],
            },
            {
              label: '基本設定',
              tab: 'general',
              fields: [
                { key: 'duplicate', label: '移動先の接続先', type: 'text' },
              ],
            },
          ],
          values: { duplicate: '' },
        };

        window.__savedPayloads = [];
        vkIpc.invoke = (channel, payload) => {
          if (channel === 'settings:describe') return Promise.resolve(desc);
          if (channel === 'settings:save') {
            window.__savedPayloads.push(payload);
            return Promise.resolve({ ok: true, writtenKeys: Object.keys(payload) });
          }
          return Promise.resolve(null);
        };
      });
    }

    test.afterEach(async () => {
      const closeButton = win.locator('.settings-close');
      if (await closeButton.isVisible()) await closeButton.click();
    });

    test('移動ボタンで着地した欄の入力値がそのまま保存される', async () => {
      await installDuplicateKeyDescriptor(win);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });

      // 案内タブから、重複キーのうち描画順で先に現れる基本タブの欄へ移動する。
      await win.getByRole('tab', { name: '案内' }).click();
      await win.getByRole('button', { name: '接続先を設定' }).click();
      const target = win.getByLabel('移動先の接続先', { exact: true });
      await expect(target).toBeFocused();

      // 移動先へ入力して保存し、保存処理も同じ欄を採用したことを IPC の payload で観測する。
      await target.fill('guided.example');
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveText(
        '保存しました。反映状況は設定の案内をご確認ください。'
      );
      const payload = await win.evaluate(
        () => window.__savedPayloads[window.__savedPayloads.length - 1]
      );
      expect(payload.duplicate).toBe('guided.example');
    });

    test('重複した欄は描画されず、そのタブは保存対象なしになる', async () => {
      await installDuplicateKeyDescriptor(win);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });

      // 後から描画される重複欄だけのグループは消え、このタブは説明だけのタブと同様に
      // 保存対象無しになる。legend だけの空 fieldset と保存ボタンを残さず、代わりに
      // パネルが空であることを伝える。
      await win.getByRole('tab', { name: 'トークン' }).click();
      await expect(win.getByLabel('後から描画される接続先', { exact: true })).toHaveCount(0);
      await expect(win.locator('#settings-panel-1 .settings-empty'))
        .toHaveText('このタブに表示できる設定項目はありません。');
      await expect(win.locator('.settings-save')).toBeHidden();
    });
  });

  // ─── issue #501: 必須フィールドの表示と入力中の注意文切り替え ──────────────
  test.describe('設定パネルの必須フィールド表示（issue #501）', () => {
    test.afterEach(async () => {
      const closeButton = win.locator('.settings-close');
      if ((await closeButton.count()) > 0 && await closeButton.isVisible()) {
        await closeButton.click().catch(() => {});
      }
      await restoreInvoke(win).catch(() => {});
    });

    test('必須の未入力は赤枠用の aria-invalid を付け、形式チェックと共存し、requiredWhen は切り替え直後に反映される（issue #524）', async () => {
      const descriptor = {
        available: true,
        title: '必須の赤枠の検証',
        targetPath: path.join(tmpRoot, 'required-highlight-settings.json'),
        appVersion: '0.0.0-test',
        groups: [{
          label: '基本設定',
          fields: [
            { key: 'plainRequired', label: '必須の通常欄', type: 'text', required: true },
            {
              key: 'repoRequired',
              label: '必須のリポジトリ欄',
              type: 'text',
              required: true,
              pattern: '^[a-z]+/[a-z]+$',
              invalidMessage: '形式が正しくありません',
            },
            {
              key: 'backend',
              label: '保存先',
              type: 'select',
              options: [{ value: 'local', label: 'ローカル' }, { value: 'github', label: 'GitHub' }],
            },
            {
              key: 'githubToken',
              label: 'GitHub のトークン',
              type: 'text',
              requiredWhen: { key: 'backend', value: 'github' },
            },
          ],
        }],
        values: { plainRequired: '', repoRequired: '', backend: 'local', githubToken: '' },
      };
      await installDescriptorRecordingSaves(win, descriptor);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });

      // (a) 必須の空欄は aria-invalid が付き、入力すると外れる
      const plain = win.getByLabel('必須の通常欄', { exact: true });
      await expect(plain).toHaveAttribute('aria-invalid', 'true');
      await plain.fill('wada');
      await expect(plain).not.toHaveAttribute('aria-invalid', 'true');
      await plain.fill('');
      await expect(plain).toHaveAttribute('aria-invalid', 'true');

      // (d) 形式チェック付きの必須欄は、1 文字打っても形式エラーを出さない
      const repo = win.getByLabel('必須のリポジトリ欄', { exact: true });
      const repoRow = repo.locator('xpath=ancestor::div[contains(@class,"settings-row")]');
      await expect(repo).toHaveAttribute('aria-invalid', 'true');
      await repo.pressSequentially('a');
      await expect(repo).not.toHaveAttribute('aria-invalid', 'true');
      await expect(repoRow.locator('.settings-error')).toHaveText('');

      // (b) blur で形式エラーが出ると、必須の印は消えても形式エラーの aria-invalid は残る
      await repo.blur();
      await expect(repo).toHaveAttribute('aria-invalid', 'true');
      await expect(repoRow.locator('.settings-error')).toHaveText('形式が正しくありません');
      await win.getByLabel('必須の通常欄', { exact: true }).fill('x');
      await expect(repo).toHaveAttribute('aria-invalid', 'true');
      // 形式エラー表示中に全文を消すと、形式エラーの文は消え、必須の案内と印だけになる
      await repo.fill('');
      await expect(repoRow.locator('.settings-error')).toHaveText('');
      await expect(repoRow.locator('.settings-required-notice')).toBeVisible();
      await expect(repo).toHaveAttribute('aria-required', 'true');
      await expect(repo).toHaveAttribute('aria-invalid', 'true');
      await repo.fill('abc/def');
      await expect(repo).not.toHaveAttribute('aria-invalid', 'true');
      await expect(repoRow.locator('.settings-error')).toHaveText('');
      // 空に戻すと、形式エラーではなく必須の印だけが付く
      await repo.fill('');
      await expect(repo).toHaveAttribute('aria-invalid', 'true');
      await expect(repoRow.locator('.settings-required-notice')).toBeVisible();

      // (c) requiredWhen は select を切り替えた直後に必須になる／ならなくなる
      const token = win.getByLabel('GitHub のトークン', { exact: true });
      const tokenRow = token.locator('xpath=ancestor::div[contains(@class,"settings-row")]');
      await expect(tokenRow.locator('.settings-required-badge')).toBeHidden();
      await expect(tokenRow.locator('.settings-required-notice')).toBeHidden();
      await expect(token).not.toHaveAttribute('aria-required', 'true');
      await expect(token).not.toHaveAttribute('aria-invalid', 'true');
      await win.getByLabel('保存先', { exact: true }).selectOption('github');
      await expect(tokenRow.locator('.settings-required-badge')).toBeVisible();
      await expect(tokenRow.locator('.settings-required-notice')).toBeVisible();
      await expect(token).toHaveAttribute('aria-required', 'true');
      await expect(token).toHaveAttribute('aria-invalid', 'true');
      await win.getByLabel('保存先', { exact: true }).selectOption('local');
      await expect(tokenRow.locator('.settings-required-badge')).toBeHidden();
      await expect(tokenRow.locator('.settings-required-notice')).toBeHidden();
      await expect(token).not.toHaveAttribute('aria-required', 'true');
      await expect(token).not.toHaveAttribute('aria-invalid', 'true');
    });
  });

  // ─── 旧 settings-lines-field-string-value.smoke.spec.js（issue #339） ─────
  test.describe('設定パネルの lines フィールドに文字列値を注入した表示・保存（issue #339）', () => {
    // 3 つの lines フィールドを 1 つのディスクリプタに同居させ、1 つの spec で回帰を
    // まとめて捕まえる。
    //   - stringPaths: 文字列で保存された値（今回の修正対象）
    //   - arrayPaths:  配列で保存された値（従来どおりの表示・保存を確認する回帰用）
    //   - xssPaths:    文字列に </textarea> を含む値（escText によるエスケープの回帰確認）
    function descriptorWithLinesFields(targetPath) {
      return {
        available: true,
        title: 'lines フィールド文字列値の検証',
        note: '保存後に反映されます。',
        targetPath,
        appVersion: '0.0.0-test',
        groups: [{
          label: '検索パス',
          fields: [
            { key: 'stringPaths', label: '文字列で保存された検索パス', type: 'lines' },
            { key: 'arrayPaths', label: '配列で保存された検索パス', type: 'lines' },
            { key: 'xssPaths', label: 'エスケープ確認用パス', type: 'lines' },
          ],
        }],
        values: {
          // 設定ファイルに workspace.search_paths を文字列で直接書いたケースの再現。
          stringPaths: '/a\n/b',
          arrayPaths: ['/x', '/y'],
          // textarea を早期に閉じて後続の <script> をノードとして生やそうとする値。
          xssPaths: '</textarea><script>1</script>',
        },
      };
    }

    const STRING_PATHS_ID = '#set-field-0';
    const ARRAY_PATHS_ID = '#set-field-1';
    const XSS_PATHS_ID = '#set-field-2';

    async function openSettings(win) {
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
    }

    test.beforeEach(async () => {
      const targetPath = path.join(tmpRoot, 'settings.json');
      await installDescriptorRecordingSaves(win, descriptorWithLinesFields(targetPath));
      await openSettings(win);
    });

    test.afterEach(async () => {
      const closeButton = win.locator('.settings-close');
      if ((await closeButton.count()) > 0 && await closeButton.isVisible()) {
        await closeButton.click().catch(() => {});
      }
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
      await restoreInvoke(win).catch(() => {});
    });

    test('配列で保存された値を表示し、編集した欄だけを改行区切りで送信する', async () => {
      await expect(win.locator(ARRAY_PATHS_ID)).toHaveValue('/x\n/y');
      await win.locator(ARRAY_PATHS_ID).fill('/x\n/y\n/z');

      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveClass(/ok/);
      const payload = await lastSavedPayload(win);
      expect(payload).toEqual({ arrayPaths: '/x\n/y\n/z' });
    });

  });

  // ─── 旧 settings-pattern-validation.smoke.spec.js（issue #140） ──────────
  test.describe('設定ダイアログの pattern 形式チェック（issue #140）', () => {
    // renderer の window.VKIpc.invoke を差し替え、pattern 付き descriptor を返させる。
    async function installMockDescriptor(win) {
      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        // <owner>/<repo> 形式（親 vk-orchestrator が付与する pattern の代表例）。
        const REPO_PATTERN = '^[^/\\s]+/[^/\\s]+$';
        const desc = {
          available: true,
          title: 'テスト設定',
          note: '',
          targetPath: '/tmp/mock-settings.json',
          appVersion: '0.0.0-test',
          groups: [{
            label: 'テストグループ',
            fields: [
              {
                key: 'repo',
                label: 'レビュー用アセットリポジトリ',
                type: 'text',
                help: 'owner/repo 形式で入力してください',
                placeholder: 'vektor-inc/task-queue',
                pattern: REPO_PATTERN,
                invalidMessage: 'owner/repo の形式で入力してください（例: vektor-inc/task-queue）',
              },
              {
                // pattern を持たない従来フィールド（後方互換の確認用）。
                key: 'legacy',
                label: '従来フィールド',
                type: 'text',
                help: '検証なし',
              },
            ],
          }],
          values: { repo: '', legacy: '' },
        };
        window.__savedPayloads = [];
        vkIpc.invoke = (channel, payload) => {
          if (channel === 'settings:describe') return Promise.resolve(desc);
          if (channel === 'settings:save') {
            window.__savedPayloads.push(payload);
            return Promise.resolve({ ok: true, writtenKeys: Object.keys(payload) });
          }
          return Promise.resolve(null);
        };
      });
    }

    // フィールド id は描画順採番（repo=0, legacy=1）。
    const REPO_ID = '#set-field-0';
    const REPO_ERR = '#set-field-0-error';
    const LEGACY_ID = '#set-field-1';
    const INVALID_MSG = 'owner/repo の形式で入力してください（例: vektor-inc/task-queue）';

    // 各テストの前にモックを入れ直し、設定モーダルを開き直す（DOM を毎回まっさらに）。
    test.beforeEach(async () => {
      await installMockDescriptor(win);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
      await win.waitForSelector(REPO_ID, { state: 'visible' });
    });

    // 各テストの後に Escape でモーダルを閉じる（次テストで再オープンできるように）。
    test.afterEach(async () => {
      if (await win.locator('.settings-modal').count()) await win.keyboard.press('Escape');
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
    });

    test('1 & 6: 不正形式を blur すると赤枠＋エラー文＋aria が付く', async () => {
      // 初期状態: 空エラー行は display:none（余白を作らない）。
      await expect(win.locator(REPO_ERR)).toBeHidden();

      // 不正形式を入力して blur。
      await win.locator(REPO_ID).fill('foobar');
      await win.locator(REPO_ID).blur();

      // aria-invalid="true"（赤枠の CSS トリガ）が付く。
      await expect(win.locator(REPO_ID)).toHaveAttribute('aria-invalid', 'true');
      // 直下にエラー行が role="alert" で invalidMessage を表示。
      const err = win.locator(REPO_ERR);
      await expect(err).toBeVisible();
      await expect(err).toHaveText(INVALID_MSG);
      await expect(err).toHaveAttribute('role', 'alert');
      // 閉じている help は読み上げ対象へ含めず、エラーだけを関連付ける。
      await expect(win.locator(REPO_ID)).toHaveAttribute(
        'aria-describedby', 'set-field-0-error'
      );
      // 赤枠が実際に適用されているか（computed border-color を確認）。
      const borderColor = await win.locator(REPO_ID).evaluate(
        (el) => getComputedStyle(el).borderTopColor
      );
      // #f85149 = rgb(248, 81, 73)
      expect(borderColor).toBe('rgb(248, 81, 73)');
    });

    test('2: 不正なまま保存すると保存されず、総括メッセージ＋最初の不正欄へフォーカス', async () => {
      await win.locator(REPO_ID).fill('foobar');
      await win.locator('.settings-save').click();

      // settings:save は呼ばれない（保存中断）。
      const saved = await win.evaluate(() => window.__savedPayloads.length);
      expect(saved).toBe(0);
      // フッターに総括メッセージ。
      await expect(win.locator('.settings-msg')).toHaveText('入力内容に問題があります');
      await expect(win.locator('.settings-msg')).toHaveClass(/err/);
      // 最初の不正欄にフォーカスが移動。
      const focusedId = await win.evaluate(() => document.activeElement && document.activeElement.id);
      expect(focusedId).toBe('set-field-0');
      // 保存押下で検証されたため赤枠＋エラー文も出ている。
      await expect(win.locator(REPO_ID)).toHaveAttribute('aria-invalid', 'true');
      await expect(win.locator(REPO_ERR)).toHaveText(INVALID_MSG);
    });

    test('3: 正しい形式に直すと入力中に即解除され、保存が通る', async () => {
      // まず不正にして blur でエラーを付ける。
      await win.locator(REPO_ID).fill('foobar');
      await win.locator(REPO_ID).blur();
      await expect(win.locator(REPO_ID)).toHaveAttribute('aria-invalid', 'true');

      // 正しい形式に打ち直す（fill は input イベントを発火 → 即再検証で解除）。
      await win.locator(REPO_ID).fill('vektor-inc/vk-terminals');
      // 赤枠（aria-invalid）が外れ、エラー文が消える。
      await expect(win.locator(REPO_ID)).not.toHaveAttribute('aria-invalid', 'true');
      await expect(win.locator(REPO_ERR)).toBeHidden();

      // 保存が通る。
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveText('保存しました。反映状況は設定の案内をご確認ください。');
      const payload = await win.evaluate(() => window.__savedPayloads[window.__savedPayloads.length - 1]);
      expect(payload.repo).toBe('vektor-inc/vk-terminals');
    });

  });

  // ─── 旧 settings-visible-when.smoke.spec.js（issue #213） ────────────────
  test.describe('設定ダイアログの visibleWhen 表示切替（issue #213）', () => {
    // renderer の window.VKIpc.invoke（renderer 側の中継レイヤ／issue #268）を差し替え、
    // visibleWhen 付き descriptor を返させる。制御フィールド confirmClose（select）を
    // never にすると、依存フィールド initialCommand（text, visibleWhen hide:true）が
    // 隠れる、という PR の代表例を再現する。あわせて pattern 付きの依存フィールド
    // depPattern も置き、非表示時に検証がスキップされる（保存を妨げない）ことも確認する。
    async function installMockDescriptor(win) {
      await win.evaluate(() => {
        const vkIpc = window.VKIpc;
        const desc = {
          available: true,
          title: 'テスト設定',
          note: '',
          targetPath: '/tmp/mock-settings.json',
          appVersion: '0.0.0-test',
          groups: [{
            label: '基本',
            fields: [
              // 制御フィールド（select）。この値に応じて依存行の表示が切り替わる。
              {
                key: 'confirmClose',
                label: 'ペインを閉じる時の確認ダイアログ',
                type: 'select',
                options: [
                  { value: 'busy', label: '実行中・入力待ちの場合は表示（既定）' },
                  { value: 'always', label: '常に表示' },
                  { value: 'never', label: '確認なし' },
                ],
              },
              // 依存フィールド1（text）。confirmClose が never のとき隠れる。
              {
                key: 'initialCommand',
                label: '初期コマンド',
                type: 'text',
                visibleWhen: { key: 'confirmClose', value: 'never', hide: true },
              },
              // 依存フィールド2（pattern 付き text）。confirmClose が never のとき隠れる。
              // 非表示時は pattern 検証がスキップされることの確認用。
              {
                key: 'depPattern',
                label: 'owner/repo 形式',
                type: 'text',
                pattern: '^[^/\\s]+/[^/\\s]+$',
                invalidMessage: 'owner/repo の形式で入力してください',
                visibleWhen: { key: 'confirmClose', value: 'never', hide: true },
              },
              // combo と disabledWhen の統合確認用。Codex 選択中は値を保持したまま無効化する。
              {
                key: 'engine',
                label: 'AI エンジン',
                type: 'select',
                options: [
                  { value: 'claude', label: 'Claude Code' },
                  { value: 'codex', label: 'Codex' },
                ],
              },
              {
                key: 'model',
                label: 'モデル',
                type: 'combo',
                placeholder: '例: gpt-5.6-sol',
                options: [
                  // 不正候補が混ざっても datalist 描画を止めず、候補一覧から除外する。
                  null,
                  { value: '', label: '' },
                  { value: 'auto', label: '自動' },
                  { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
                  { value: 'gpt-5.5', label: 'GPT-5.5' },
                ],
                pattern: '^[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}$',
                invalidMessage: 'モデル名の形式が正しくありません',
                disabledWhen: { key: 'engine', value: 'codex' },
                disabledReason: 'Codex のモデル設定は現在の構成では変更できません。',
              },
              {
                // select の無効状態でも選択変更キーを遮断できることの確認用。
                key: 'preset',
                label: '実行プリセット',
                type: 'select',
                options: [
                  { value: 'compact', label: 'コンパクト' },
                  { value: 'balanced', label: 'バランス' },
                  { value: 'thorough', label: '詳細' },
                ],
                disabledWhen: { key: 'engine', value: 'codex' },
                disabledReason: 'Codex では実行プリセットを変更できません。',
              },
            ],
          }],
          values: {
            confirmClose: 'busy',
            initialCommand: '',
            depPattern: '',
            engine: 'codex',
            model: '保存済み value',
            preset: 'balanced',
          },
        };
        window.__savedPayloads = [];
        vkIpc.invoke = (channel, payload) => {
          if (channel === 'settings:describe') return Promise.resolve(desc);
          if (channel === 'settings:save') {
            window.__savedPayloads.push(payload);
            Object.assign(desc.values, payload);
            return Promise.resolve({ ok: true, writtenKeys: Object.keys(payload) });
          }
          return Promise.resolve(null);
        };
      });
    }

    // フィールド id は描画順採番（confirmClose=0, initialCommand=1, depPattern=2,
    // engine=3, model=4, preset=5）。
    const CONFIRM_ID = '#set-field-0';
    const INITIAL_ID = '#set-field-1';
    const DEP_PATTERN_ID = '#set-field-2';
    const ENGINE_ID = '#set-field-3';
    const MODEL_ID = '#set-field-4';
    const PRESET_ID = '#set-field-5';

    // 指定入力の属する .settings-row 要素を取得する。
    function rowOf(win, inputSelector) {
      return win.locator(inputSelector).locator('xpath=ancestor::*[contains(@class,"settings-row")][1]');
    }

    // 各テストの前にモックを入れ直し、設定モーダルを開き直す（DOM を毎回まっさらに）。
    test.beforeEach(async () => {
      await installMockDescriptor(win);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
      await win.waitForSelector(CONFIRM_ID, { state: 'visible' });
    });

    // 各テストの後にキャンセルボタンで確実に閉じる（次テストで再オープンできるように）。
    // ※ Escape は <select> にフォーカスがあると select 側に飲み込まれて閉じないことが
    //    あるため、ボタンクリックで閉じる。
    test.afterEach(async () => {
      await win.locator('.settings-cancel').click().catch(() => {});
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
    });

    test('2: never に切り替えると依存行がその場で消える（display も none）', async () => {
      const initialRow = rowOf(win, INITIAL_ID);
      // never に切替 → その場で非表示（再読み込み不要）。
      await win.locator(CONFIRM_ID).selectOption('never');

      // Playwright 的に hidden（＝レイアウトから除外されている）。
      await expect(initialRow).toBeHidden();
      await expect(win.locator(INITIAL_ID)).toBeHidden();

      // hidden 属性が付いている。
      await expect(initialRow).toHaveAttribute('hidden', /.*/);

      // computed display が none（style.css の .settings-row[hidden]{display:none} が効いている）。
      const display = await initialRow.evaluate((el) => getComputedStyle(el).display);
      expect(display).toBe('none');
    });

    test('3: never→busy に戻すと依存行が再表示され、入力値が保持される', async () => {
      // まず値を入れてから非表示にする。
      await win.locator(INITIAL_ID).fill('claude --resume');
      await win.locator(CONFIRM_ID).selectOption('never');
      await expect(rowOf(win, INITIAL_ID)).toBeHidden();

      // busy に戻すと再表示。
      await win.locator(CONFIRM_ID).selectOption('busy');
      await expect(rowOf(win, INITIAL_ID)).toBeVisible();

      // 入力値が保持されている。
      await expect(win.locator(INITIAL_ID)).toHaveValue('claude --resume');
    });

    test('4: 非表示中の pattern 不正値は保存を妨げない（検証スキップ）', async () => {
      // depPattern に pattern 不正な値を入れる（表示中なので後で赤枠が付く状態）。
      await win.locator(DEP_PATTERN_ID).fill('invalid value with spaces');

      // never に切替 → depPattern 行が非表示になる。
      await win.locator(CONFIRM_ID).selectOption('never');
      await expect(rowOf(win, DEP_PATTERN_ID)).toBeHidden();

      // この状態で保存 → 非表示項目は検証対象外なので保存が通る。
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveText('保存しました。反映状況は設定の案内をご確認ください。');

      const saved = await win.evaluate(() => window.__savedPayloads.length);
      expect(saved).toBe(1);
      // 非表示でも値自体は保持され、保存 payload に含まれる。
      const payload = await win.evaluate(() => window.__savedPayloads[0]);
      expect(payload.depPattern).toBe('invalid value with spaces');
      expect(payload.confirmClose).toBe('never');
    });

    test('6: disabledWhen はフォーカス可能な無効状態にし、理由を読み上げ対象へ関連付ける', async () => {
      const model = win.locator(MODEL_ID);
      const reason = win.locator('#set-field-4-disabled-reason');

      await expect(model).toHaveAttribute('aria-disabled', 'true');
      await expect(model).not.toHaveAttribute('disabled', /.*/);
      await model.focus();
      await expect(model).toBeFocused();
      await expect(reason).toBeVisible();
      await expect(reason).toHaveText('Codex のモデル設定は現在の構成では変更できません。');
      await expect(model).toHaveAttribute('aria-describedby', /set-field-4-disabled-reason/);

      // キーボード入力は beforeinput で遮断する。さらに input イベントが直接発火しても
      // 退避値へ戻し、見た目だけの無効状態にならないことを確認する。
      await model.press('A');
      await model.evaluate((input) => {
        input.value = 'gpt-5.6-sol';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await expect(model).toHaveValue('保存済み value');

      // 別の項目を保存し、無効状態の欄は送信せず保存済み値を保持する。
      await win.locator(INITIAL_ID).fill('echo test');
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveText('保存しました。反映状況は設定の案内をご確認ください。');
      const payload = await win.evaluate(() => window.__savedPayloads[0]);
      expect(payload).toEqual({ initialCommand: 'echo test' });
    });

    test('7: combo は候補を提示しつつ一覧に無い値も直接入力できる', async () => {
      const model = win.locator(MODEL_ID);
      await win.locator(ENGINE_ID).selectOption('claude');

      await expect(model).not.toHaveAttribute('aria-disabled', 'true');
      await expect(win.locator('#set-field-4-disabled-reason')).toBeHidden();
      await expect(model).toHaveAttribute('list', 'set-field-4-options');
      await expect(win.locator('#set-field-4-options option')).toHaveCount(4);
      await expect(win.locator('#set-field-4-options option').nth(1)).toHaveAttribute('value', '自動');

      // <datalist> の候補一覧は Chromium がネイティブ描画するため、自動テストでは
      // 候補を開く操作・移動・確定を安定して検証できない。ここでは自由入力側のみ検証する。
      // datalist に無い値でも通常の text input と同じくキーボード入力できる。
      await model.fill('custom-model-1');
      await expect(model).toHaveValue('custom-model-1');
      await win.locator('.settings-save').click();
      const payload = await win.evaluate(() => window.__savedPayloads[0]);
      expect(payload.model).toBe('custom-model-1');
    });

    test('8: combo の表示名を保存値へ変換し、再表示でも表示名へ戻す', async () => {
      const model = win.locator(MODEL_ID);
      await win.locator(ENGINE_ID).selectOption('claude');

      // 初期値とは別の候補を表示名で選び、保存値へ変換する。
      await expect(model).toHaveValue('保存済み value');
      await model.fill('GPT-5.5');
      await win.locator('.settings-save').click();
      await expect(win.locator('.settings-msg')).toHaveText('保存しました。反映状況は設定の案内をご確認ください。');
      expect(await win.evaluate(() => window.__savedPayloads[0].model)).toBe('gpt-5.5');

      // 保存済み descriptor を読み直しても、入力欄は表示名へ変換される。
      await win.locator('.settings-cancel').click();
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector(MODEL_ID, { state: 'visible' });
      await expect(win.locator(MODEL_ID)).toHaveValue('GPT-5.5');
    });

    test('11: disabledWhen の select は選択変更キーを押しても値を保持する', async () => {
      const preset = win.locator(PRESET_ID);
      await expect(preset).toHaveAttribute('aria-disabled', 'true');
      await expect(preset).toHaveValue('balanced');
      await preset.focus();

      // 利用者から見える最終結果を確認するテスト。keydown の遮断に加え、万一
      // input/change が発火しても restoreDisabledValue が退避値へ戻す多層防御を含む。
      // そのため、keydown 側の許可リスト単体の回帰はこのテストでは検知しない。
      for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'ArrowDown']) {
        await preset.press(key);
        await expect(preset).toHaveValue('balanced');
      }
    });

    test('12: disabledWhen の select は選択変更キーの keydown 自体を遮断する', async () => {
      const preset = win.locator(PRESET_ID);
      await expect(preset).toHaveAttribute('aria-disabled', 'true');

      // restoreDisabledValue を経由せず、keydown の許可リストだけを検証する。
      // select では左右・先頭末尾移動キーも選択変更になるため、上下キーと同様に遮断する。
      for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'ArrowDown']) {
        const defaultPrevented = await preset.evaluate((input, pressedKey) => {
          const event = new KeyboardEvent('keydown', {
            key: pressedKey,
            bubbles: true,
            cancelable: true,
          });
          input.dispatchEvent(event);
          return event.defaultPrevented;
        }, key);
        expect(defaultPrevented, `${key} の keydown が遮断されること`).toBe(true);
      }
    });
  });
});
