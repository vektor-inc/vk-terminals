'use strict';

// タブの行の「⋯」で出すメニュー（issue #847）。ページの下に隠れないよう、OS 標準のメニューで出す。
// 項目を足すときはここに 1 行足し、画面側（renderer/app.js）で id に対応する処理を足す。
const ITEMS = [
  { id: 'clear-data', label: 'アプリ内ブラウザのログイン情報を消す…' },
];

/**
 * メニューのひな型を作る。
 *
 * @param {Function} onSelect 選ばれた項目の id を受け取る
 * @returns {object[]} Menu.buildFromTemplate に渡す配列
 */
function buildInternalBrowserMenuTemplate(onSelect) {
  return ITEMS.map(({ id, label }) => ({ id, label, click: () => onSelect(id) }));
}

module.exports = { buildInternalBrowserMenuTemplate };
