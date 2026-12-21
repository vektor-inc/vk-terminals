// 見守りの表示文。Node とブラウザで同じ文言を使う。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKPaneWatchLabels = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  function watcherLabel(names) {
    const full = names.length ? `${names.join('、')}が見守っています` : '';
    const shortName = names.length ? Array.from(names[0]).slice(0, 10).join('') + (Array.from(names[0]).length > 10 ? '…' : '') : '';
    return { full, text: names.length > 1 ? `${names.length} 名が見守り中` : names.length ? `${shortName}が見守り中` : '', compact: names.length ? '見守り中' : '' };
  }
  function watchedPanesLabel(panes) {
    const ids = [...new Set(panes)].sort((a, b) => Number(a) - Number(b));
    return ids.length ? `ペイン ${ids.slice(0, 3).join('・')}${ids.length > 3 ? ` ほか ${ids.length - 3} 件` : ' '}を見守り中` : '';
  }
  return { watcherLabel, watchedPanesLabel };
});
