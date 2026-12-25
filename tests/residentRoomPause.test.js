'use strict';
// #817 スレッドの削除の確認ダイアログ。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

function dialog(t) {
  const { window } = new JSDOM();
  t.after(() => window.close());
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const context = vm.createContext({ document: window.document, hideTermLinkTooltip: () => {}, escapeLayers: { register: () => () => {} }, focusTraps: { activate: (_modal, { initialFocus }) => { initialFocus.focus(); return () => {}; } } });
  for (const name of ['openResidentStopConfirmDialog', 'openResidentConfirmDialog']) {
    const code = source.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))?.[0];
    assert.ok(code, name); vm.runInContext(code, context);
  }
  const call = source.match(/confirmDelete: (\(\) => openResidentConfirmDialog\(.*\)),\n/)?.[1];
  assert.ok(call);
  return { document: window.document, open: vm.runInContext(`(${call})`, context) };
}

test('#817 削除の確認: 見出し・本文・ボタンを出し、初期フォーカスはキャンセル。削除するを押したときだけ true', async t => {
  const f = dialog(t);
  for (const [label, expected] of [['キャンセル', false], ['削除する', true]]) {
    const answer = f.open();
    const modal = f.document.querySelector('[role="alertdialog"]');
    assert.equal(f.document.getElementById(modal.getAttribute('aria-labelledby')).textContent, 'このスレッドを削除しますか？');
    assert.deepEqual([...f.document.getElementById(modal.getAttribute('aria-describedby')).children].map(node => node.textContent), ['やりとりの記録がすべて消えます。元には戻せません。', '動いている作業ペインは止まらず、左の「ほかのペイン」に移ります。']);
    assert.equal(f.document.activeElement.textContent, 'キャンセル');
    [...modal.querySelectorAll('button')].find(node => node.textContent === label).click();
    assert.equal(await answer, expected);
    assert.equal(f.document.querySelector('[role="alertdialog"]'), null);
  }
});
