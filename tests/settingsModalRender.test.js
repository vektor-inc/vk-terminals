const nodeTest = require('node:test');
const settingsRenderer = require('./helpers/settings-renderer');
const { installDescriptorRecordingSaves, restoreInvoke } = require('./e2e/helpers/settings-descriptor');

// 元の題名・検証・定義を使い、実寸を必要としない DOM 条件を確かめる。
const test = Object.assign((...args) => nodeTest.test(...args), {
  describe: nodeTest.describe, beforeEach: nodeTest.beforeEach, afterEach: nodeTest.afterEach,
});
let win;
let expect;
const PANEL = index => `#settings-panel-${index}`;
const TAB = index => `#settings-tab-${index}`;

test.describe('設定描画の単体検証', () => {
  test.beforeEach(t => {
    const ui = settingsRenderer(t);
    win = ui.win;
    expect = ui.expect;
  });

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

    test('ARIA 構造: tablist/tab/tabpanel と roving tabindex が正しい', async () => {
      // tablist ロール。
      await expect(win.locator('.settings-tabs')).toHaveAttribute('role', 'tablist');
      // タブは 2 つ、role=tab。
      const tabs = win.locator('.settings-tab');
      await expect(tabs).toHaveCount(2);
      // 先頭タブが選択済み（aria-selected=true / tabindex=0）、2 番目は未選択（-1）。
      await expect(win.locator(TAB0)).toHaveAttribute('aria-selected', 'true');
      await expect(win.locator(TAB0)).toHaveAttribute('tabindex', '0');
      await expect(win.locator(TAB1)).toHaveAttribute('aria-selected', 'false');
      await expect(win.locator(TAB1)).toHaveAttribute('tabindex', '-1');
      // aria-controls が対応する tabpanel を指す。
      await expect(win.locator(TAB0)).toHaveAttribute('aria-controls', 'settings-panel-0');
      // tabpanel は role=tabpanel / aria-labelledby でタブと関連付く。
      await expect(win.locator('#settings-panel-0')).toHaveAttribute('role', 'tabpanel');
      await expect(win.locator('#settings-panel-0')).toHaveAttribute('aria-labelledby', 'settings-tab-0');
      await expect(win.locator('#settings-panel-0')).toHaveAttribute('tabindex', '0');
      // 先頭パネルのみ可視、2 番目は hidden。
      await expect(win.locator('#settings-panel-0')).toBeVisible();
      await expect(win.locator('#settings-panel-1')).toBeHidden();
    });

    test('各タブ先頭に保存先が表示される', async () => {
      // 基本タブのパネル先頭に general.json の保存先。
      await expect(win.locator('#settings-panel-0 .settings-tab-target')).toContainText('/tmp/general.json');
      // トークンタブに切り替えると tokens.json の保存先。
      await win.locator(TAB1).click();
      await expect(win.locator('#settings-panel-1 .settings-tab-target')).toContainText('/tmp/tokens.json');
      // タブ UI 時はヘッダー下の従来型保存先案内（.settings-target）は出ない。
      await expect(win.locator('.settings-target')).toHaveCount(0);
    });

  });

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
        await win.locator('.settings-close').click();
      }
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
    });

    test('マルチターゲット: ヘッダー下に案内、各 fieldset 直下に group 別保存先が表示される', async () => {
      // 前テストのモーダルが残っていないことを保証してから開く。
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
      await installMultiTargetDescriptor(win);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });

      // ヘッダー下の案内文（単一パスではなく項目またはグループごとに異なる旨）。
      const targetNotice = win.locator('.settings-target');
      await expect(targetNotice).toHaveText('保存先: 項目またはグループごとに異なります（各項目・グループの下に表示）');

      // 各 group（fieldset）直下に保存先パス表示（.settings-group-target）が出る。
      const groupTargets = win.locator('.settings-group-target');
      await expect(groupTargets).toHaveCount(2);
      await expect(groupTargets.nth(0)).toContainText('/tmp/group-a.json');
      await expect(groupTargets.nth(1)).toContainText('/tmp/group-b.json');

      // 保存先パスは fieldset.settings-group の中（legend 直後）にある。
      const firstGroupTargetInFieldset = win.locator('fieldset.settings-group', { has: win.locator('.settings-group-target') });
      await expect(firstGroupTargetInFieldset).toHaveCount(2);

      // ヘッダー案内が単一パス表示（code 要素）を含まないこと。
      await expect(win.locator('.settings-target code')).toHaveCount(0);
    });

    test('単一ターゲット: 従来どおり単一パス表示、group 別保存先は出ない（挙動不変）', async () => {
      // 前テストのモーダルが残っていないことを保証してから開く。
      await win.waitForSelector('.settings-modal', { state: 'detached' }).catch(() => {});
      await installSingleTargetDescriptor(win);
      await win.evaluate(() => window.openSettingsModal());
      await win.waitForSelector('.settings-modal', { state: 'visible' });
      // 単一ターゲットのモーダルが描画され切るまで待つ（前テストの残骸ではないことを確認）。
      await expect(win.locator('.settings-modal h2')).toContainText('単一ターゲット設定');

      // ヘッダー下は単一パスを code で表示。
      const targetNotice = win.locator('.settings-target');
      await expect(targetNotice).toContainText('保存先:');
      await expect(win.locator('.settings-target code')).toHaveText('/tmp/single-config.json');

      // 「グループごとに異なります」の案内は出ない。
      await expect(targetNotice).not.toContainText('グループごとに異なります');

      // group 別保存先表示は 1 つも出ない。
      await expect(win.locator('.settings-group-target')).toHaveCount(0);
    });
  });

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

    test('案内メッセージは「中身なし」「重複除去で空」の 2 タブにだけ出る', async () => {
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      // 実欄があるタブには出さない。
      await expect(win.locator(`${PANEL(MATRIX_TAB.fields)} .settings-empty`)).toHaveCount(0);
      await expect(win.locator(`${PANEL(MATRIX_TAB.fields)} input`)).toHaveCount(2);

      // 説明コンテンツがあるタブには出さない（読むものがあるので空ではない）。
      await win.locator(TAB(MATRIX_TAB.onlyDesc)).click();
      await expect(win.locator(`${PANEL(MATRIX_TAB.onlyDesc)} .settings-content`)).toBeVisible();
      await expect(win.locator(`${PANEL(MATRIX_TAB.onlyDesc)} .settings-empty`)).toHaveCount(0);

      // 項目が空のグループがあるタブには出さない。案内文の代わりにグループ名（legend）が
      // 読めるため。legend まで消えると枠線と余白だけの空箱になり、案内文も出ないので
      // 行き止まりになる。個数だけでなく legend の文字列も固定する（issue #275）。
      await win.locator(TAB(MATRIX_TAB.emptyGroup)).click();
      await expect(win.locator(`${PANEL(MATRIX_TAB.emptyGroup)} fieldset.settings-group`)).toHaveCount(1);
      await expect(win.locator(`${PANEL(MATRIX_TAB.emptyGroup)} fieldset.settings-group legend`)).toHaveText('未実装の設定');
      await expect(win.locator(`${PANEL(MATRIX_TAB.emptyGroup)} input`)).toHaveCount(0);
      await expect(win.locator(`${PANEL(MATRIX_TAB.emptyGroup)} .settings-empty`)).toHaveCount(0);

      // note だけのタブには出さない（書いた案内を打ち消してしまうため / issue #275）。
      await win.locator(TAB(MATRIX_TAB.noteOnly)).click();
      await expect(win.locator(`${PANEL(MATRIX_TAB.noteOnly)} .settings-tab-note`)).toHaveText(NOTE_ONLY_TEXT);
      await expect(win.locator(`${PANEL(MATRIX_TAB.noteOnly)} .settings-empty`)).toHaveCount(0);

      // グループも説明も無いタブには出す（従来は完全な空白パネルだった）。
      await win.locator(TAB(MATRIX_TAB.noGroup)).click();
      await expect(win.locator(`${PANEL(MATRIX_TAB.noGroup)} .settings-empty`)).toHaveText(EMPTY_MESSAGE);

      // 重複除去で空になったタブにも出す。落ちた欄は描画されない。
      await win.locator(TAB(MATRIX_TAB.deduped)).click();
      await expect(win.locator(`${PANEL(MATRIX_TAB.deduped)} .settings-empty`)).toHaveText(EMPTY_MESSAGE);
      await expect(win.getByLabel('後から描画される接続先', { exact: true })).toHaveCount(0);
      // 空になったグループは legend だけの枠も残さない。
      await expect(win.locator(`${PANEL(MATRIX_TAB.deduped)} fieldset.settings-group`)).toHaveCount(0);

      // 案内メッセージはモーダル全体で 2 つだけ（出しすぎていない）。
      await expect(win.locator('.settings-tab-panel .settings-empty')).toHaveCount(2);
      // 保存対象が無いタブには「保存後に反映されます」を継承しない（保存できる誤誘導を避ける）。
      await expect(win.locator(`${PANEL(MATRIX_TAB.noGroup)} .settings-tab-note`)).toHaveCount(0);
      await expect(win.locator(`${PANEL(MATRIX_TAB.deduped)} .settings-tab-note`)).toHaveCount(0);
    });

    // ─── 観点 1: 移動ボタンの導線（重複あり） ─────────────────────────────────

    test('表示できる内容が無いタブへの移動ボタンは、そもそも表示されない', async () => {
      // issue #275: 押しても案内メッセージだけが出るタブへは、ボタン自体を出さない
      // （ボタンは「向こうに続きがある」という約束のため、行き止まりへ送ると他の移動
      // ボタンまで信用されなくなる）。タブ自体はタブバーに残るので自力では開ける。
      await installDescriptorRecordingSaves(win, matrixDescriptor());
      await openSettings(win);

      await win.locator(TAB(MATRIX_TAB.onlyDesc)).click();
      await expect(win.locator(`${PANEL(MATRIX_TAB.onlyDesc)} .settings-content`)).toBeVisible();

      // 重複除去で空になるタブ（deduped）へ向けたボタンは描画されない。
      await expect(win.getByRole('button', { name: '重複タブへ移動' })).toHaveCount(0);

      // 巻き込みが無いこと。残るべき移動ボタン 3 つ（実欄あり / 空グループ / note だけ）は
      // そのまま出る。ここが無いと「全部消えた」バグを取り逃す。
      await expect(win.locator(`${PANEL(MATRIX_TAB.onlyDesc)} .settings-content-tablink`)).toHaveCount(3);
      await expect(win.getByRole('button', { name: '接続先の設定へ移動' })).toBeVisible();
      await expect(win.getByRole('button', { name: '空グループタブへ移動' })).toBeVisible();
      await expect(win.getByRole('button', { name: 'note だけのタブへ移動' })).toBeVisible();
      // 段落などボタン以外のブロックも消えない。
      await expect(win.locator(`${PANEL(MATRIX_TAB.onlyDesc)} .settings-content-text`))
        .toHaveText('説明だけのタブです。');
      // タブバーからは今後もそのタブを開ける（タブ自体は消していない）。
      await expect(win.locator(TAB(MATRIX_TAB.deduped))).toBeVisible();
    });

    // ─── 観点 3 / 4: フッターの出し分けと未保存インジケータ ─────────────────────

    // ─── 観点 5: 保存対象が 1 つも無い極端な定義 ───────────────────────────────

    // ─── 観点 6: デグレ確認 ───────────────────────────────────────────────────

  });
});
