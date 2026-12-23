const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

// 起動処理は実行せず、製品のカード生成・再描画関数を同じスコープに読み込む。
module.exports = function mobileRenderer(t) {
  const dom = new JSDOM(fs.readFileSync(require.resolve('../../renderer/mobile.html'), 'utf8'));
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const preview = require('../../renderer/mobilePreviewText');
  const noop = () => {};
  const ctx = {
    document, window: dom.window, cards: {}, expandedOutput: {}, list: document.getElementById('list'),
    codexUsageCard: document.getElementById('codex-usage-card'),
    VKMobilePreview: preview, ...preview, ...require('../../renderer/urlSafety'),
    statusPresentation: require('../../renderer/statusPresentation'), prBadge: require('../../renderer/prBadge'),
    renderAppTitle: noop, renderAppVersion: noop, renderUsage: noop,
    renderChatCard: noop, syncCollapseUI: noop, watchDraft: noop, applyPaneOrder: noop,
    syncPaneOrder: terms => Object.keys(terms).map(key => String(terms[key].termId || key)),
  };
  const source = fs.readFileSync(require.resolve('../../renderer/mobile'), 'utf8');
  const names = ['ensureCard', 'render', 'renderCodexUsage', 'getTermId', 'isCloseLocked',
    'syncPreviousOutput', 'setupOutputScroll', 'updateOutputScroll', 'restoreOutputScroll', 'removedOutputHeight'];
  vm.runInNewContext(names.map(name => {
    const match = source.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'));
    if (!match) throw new Error('関数が見つかりません: ' + name);
    return match[0];
  }).join('\n'), ctx);
  return ctx;
};
