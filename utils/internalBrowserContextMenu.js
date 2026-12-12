'use strict';

const { isBrowserUrl, isNavigationUrl } = require('./internalBrowserPolicy');

/** リンク先と実行する操作から、ネイティブメニューの項目を組み立てる。 */
function buildLinkContextMenu(linkURL, { openTab, shell, clipboard, platform = process.platform }) {
  if (!linkURL) return [];
  const modifier = platform === 'darwin' ? '⌘' : 'Ctrl';
  return [
    {
      label: `新しいタブで開く（${modifier}+クリックでも開けます）`,
      enabled: isNavigationUrl(linkURL),
      click: () => {
        if (isNavigationUrl(linkURL)) openTab(linkURL, 'foreground-tab');
      },
    },
    {
      label: '既定のブラウザで開く',
      enabled: isBrowserUrl(linkURL),
      click: async () => {
        if (!isBrowserUrl(linkURL)) return;
        try {
          await shell.openExternal(linkURL);
        } catch (error) {
          console.error('[internal-browser] openExternal failed:', error.message);
        }
      },
    },
    { type: 'separator' },
    { label: 'リンクのアドレスをコピー', click: () => clipboard.writeText(linkURL) },
  ];
}

module.exports = { buildLinkContextMenu };
