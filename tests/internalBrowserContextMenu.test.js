'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLinkContextMenu } = require('../utils/internalBrowserContextMenu');

for (const [platform, modifier] of [['darwin', '⌘'], ['win32', 'Ctrl'], ['linux', 'Ctrl']]) {
  test(`${platform}: リンクメニューの順序・文言・前面指定・外部ブラウザ・コピー`, async () => {
    const calls = [];
    const url = 'https://example.com/link?q=1#hash';
    const menu = buildLinkContextMenu(url, {
      platform,
      openTab: (...args) => calls.push(['tab', ...args]),
      shell: { openExternal: value => calls.push(['external', value]) },
      clipboard: { writeText: value => calls.push(['copy', value]) },
    });
    // 表示する操作と区切り線を確認してから、それぞれの操作を実行する。
    assert.deepEqual(menu.map(item => item.label || item.type), [
      `新しいタブで開く（${modifier}+クリックでも開けます）`,
      '既定のブラウザで開く', 'separator', 'リンクのアドレスをコピー',
    ]);
    assert.equal(menu[0].enabled, true);
    assert.equal(menu[1].enabled, true);
    menu[0].click();
    await menu[1].click();
    menu[3].click();
    assert.deepEqual(calls, [['tab', url, 'foreground-tab'], ['external', url], ['copy', url]]);
  });
}

test('リンクが無ければ項目を組み立てない', () => {
  for (const url of ['', undefined, null]) assert.deepEqual(buildLinkContextMenu(url, {}), []);
});

test('HTTP(S) 以外は外部ブラウザへ渡さず、内部の新規タブも既存の URL 制限に従う', async () => {
  for (const url of ['javascript:alert(1)', 'file:///tmp/a', 'mailto:test@example.com', 'vk-terminals-help://guide/']) {
    const calls = [];
    const menu = buildLinkContextMenu(url, {
      openTab: (...args) => calls.push(args),
      shell: { openExternal: () => assert.fail('外部へ渡してはいけない') },
      clipboard: { writeText: value => calls.push(value) },
    });
    assert.equal(menu[1].enabled, false);
    await menu[1].click();
    menu[0].click();
    assert.deepEqual(calls, url.startsWith('vk-terminals-help:') ? [[url, 'foreground-tab']] : []);
    menu[3].click();
    assert.equal(calls.at(-1), url);
  }
});
