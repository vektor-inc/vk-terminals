'use strict';

// タブの行の「⋯」で出すメニュー（issue #847）。ページの下に隠れないよう、OS 標準のメニューで出す。
// 項目を足すときはここに 1 行足し、画面側（renderer/app.js）で id に対応する処理を足す。
// when は、項目を出すのに必要な条件の名前。
const ITEMS = [
  { id: 'chrome-import', label: 'Chrome のログイン状態を取り込む…', when: 'chromeImport' },
  { id: 'clear-data', label: 'アプリ内ブラウザのログイン情報を消す…' },
];

/**
 * メニューのひな型を作る。
 *
 * @param {Function} onSelect 選ばれた項目の id を受け取る
 * @param {object} [conditions] 条件付きの項目を出すかどうか（{ chromeImport: true }）
 * @returns {object[]} Menu.buildFromTemplate に渡す配列
 */
function buildInternalBrowserMenuTemplate(onSelect, conditions = {}) {
  return ITEMS.filter(({ when }) => !when || conditions[when] === true).map(({ id, label }) => ({ id, label, click: () => onSelect(id) }));
}

module.exports = { buildInternalBrowserMenuTemplate };
