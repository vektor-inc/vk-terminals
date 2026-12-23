const { test } = require('node:test');
const settingsRenderer = require('./helpers/settings-renderer');
const { tableDescriptor } = require('./helpers/settings-content-fixtures');
const builtin = require('../settings-schema.json');

async function contentBlockIndexes(win, panelSelector, specs) {
  return await win.locator(`${panelSelector} > .settings-content`).evaluate((root, specList) => {
    const blocks = Array.from(root.children);
    const result = {};
    for (const [name, spec] of Object.entries(specList)) {
      result[name] = blocks.findIndex((el) => {
        if (spec.selector && !el.matches(spec.selector)) return false;
        if (spec.text && !el.textContent.includes(spec.text)) return false;
        return true;
      });
    }
    return result;
  }, specs);
}

  test('手順 2・3 は「IP の確認 → 設定と再起動 → 移動ボタン → 状態表示」の順に並ぶ', async t => {
    const ui = settingsRenderer(t, settingsRenderer.withDefaults(builtin));
    const { win, expect } = ui;
    const TAB_MOBILE = '#settings-tab-1';
    const PANEL_MOBILE = '#settings-panel-1';
    await ui.open();

    await win.locator(TAB_MOBILE).click();
    const at = await contentBlockIndexes(win, PANEL_MOBILE, {
      step2Heading: { selector: 'h3', text: '手順 2' },
      ipGui: { text: 'Tailscale の管理コンソール' },
      // コピーボタン付きのコードブロックは .settings-content-codeblock で包まれるため、
      // .settings-content の直下に来るのはラッパー側になる。
      ipCommand: { selector: '.settings-content-codeblock', text: 'tailscale ip -4' },
      step3Heading: { selector: 'h3', text: '手順 3' },
      statusConfirmation: { text: '下の「現在の待ち受けアドレス」' },
      tabLink: { selector: '.settings-content-tablink', text: 'API ホストの設定へ移動' },
      statusSection: { selector: '[data-status-source="apiServer"]' },
      step4Heading: { selector: 'h3', text: '手順 4' },
      // 開き直すためのアドレスは最短手順では不要なので、手順のあと（うまく開けないとき）へ。
      reopenAddress: { selector: '.settings-content-code', text: '<Tailscale IP>:13847' },
      example: { text: 'http://100.101.102.103:13847/' },
    });
    for (const [name, index] of Object.entries(at)) {
      expect(index, `${name} が見つからない`).toBeGreaterThan(-1);
    }

    // ターミナルを避けたい人向けに、GUI での確認手段をコマンドより先に出す。
    expect(at.ipGui).toBeGreaterThan(at.step2Heading);
    expect(at.ipGui).toBeLessThan(at.ipCommand);
    expect(at.ipCommand).toBeLessThan(at.step3Heading);

    // 移動ボタンは手順 3 の文章の最後。節の途中に置くと、押した人がその先の説明を
    // 読まずにタブを移り、保存後の自動クローズと相まって読みに戻れなくなる。
    expect(at.statusConfirmation).toBeGreaterThan(at.step3Heading);
    expect(at.tabLink).toBeGreaterThan(at.statusConfirmation);
    // 状態表示は手順 3 の結果を確かめる場所なので、移動ボタンの直後・手順 4 の前。
    expect(at.statusSection).toBeGreaterThan(at.tabLink);
    expect(at.step4Heading).toBeGreaterThan(at.statusSection);

    // 開き直すアドレスと実例は手順のあと。最短で使いたい人の導線に混ぜない。
    expect(at.reopenAddress).toBeGreaterThan(at.step4Heading);
    expect(at.example).toBeGreaterThan(at.reopenAddress);
  });

  test('表が表題・列見出し・行見出しつきで描画される', async t => {
    const ui = settingsRenderer(t, settingsRenderer.withDefaults(tableDescriptor('/tmp/table-unit.json')));
    const { win, expect } = ui;
    await ui.open();

    // 案内タブから「全体像」タブへ（table/applyButton は tabs[].content の中）。
    await win.locator('#settings-tab-1').click();
    const wrap = win.locator('.settings-content-table-wrap');
    await expect(wrap).toBeVisible();

    await expect(wrap.locator('caption.settings-content-table-caption'))
      .toHaveText('AI エンジン設定の現在値');
    // 先頭は行見出し列に対応する空の <th scope="col"> なので、実列見出しは 2 番目から。
    const colHeaders = wrap.locator('thead th[scope="col"]');
    await expect(colHeaders).toHaveCount(4);
    await expect(colHeaders.nth(0)).toHaveText('');
    await expect(colHeaders.nth(1)).toHaveText('今の入力値');
    await expect(colHeaders.nth(2)).toHaveText('保存済みの値');
    await expect(colHeaders.nth(3)).toHaveText('備考（横スクロール確認用）');

    const rowHeaders = wrap.locator('tbody th[scope="row"]');
    await expect(rowHeaders).toHaveCount(6);
    await expect(rowHeaders.nth(0)).toHaveText('エンジン');
    await expect(rowHeaders.nth(1)).toHaveText('モデル');
  });

  test('バッジは色だけに頼らず「注意」の見出し語を文字で表示する', async t => {
    const ui = settingsRenderer(t, settingsRenderer.withDefaults(tableDescriptor('/tmp/table-unit.json')));
    const { win, expect } = ui;
    await ui.open();

    await win.locator('#settings-tab-1').click();
    const badge = win.locator('.settings-content-table-badge[data-tone="warning"]');
    await expect(badge).toBeVisible();
    await expect(badge).toContainText('注意');
    await expect(badge).toContainText('数値のみ');
    await expect(badge.locator('.settings-content-table-badge-label')).toHaveText('注意');
  });
