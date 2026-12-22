const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createResidentSidebar } = require('../renderer/residentSidebar');

test('歯車は0件でも表示し、対象を指定せず開き、再描画後もフォーカスを戻す', async t => {
  const { window } = new JSDOM();
  t.after(() => window.close());
  const { document } = window;
  let agents = [], reason = null;
  const opened = [];
  const sidebar = createResidentSidebar({
    document, ipc: { invoke: async c => c.endsWith(':read') ? { agents } : c.endsWith(':availability') ? { supported: !reason, reason } : [] },
    getPane: () => null, getShownPaneId: () => null,
    openEditor: (...args) => opened.push(args),
    createHeader: (section, { controls }) => { const header = document.createElement('div'); header.append(...controls); return { header }; },
  });
  document.body.append(sidebar.section);
  await sidebar.load();
  const settings = document.querySelector('.resident-agents-settings');
  assert.equal(settings.hidden, false);
  assert.equal(settings.title, settings.getAttribute('aria-label'));
  settings.focus(); settings.click();
  assert.deepEqual(opened, [[null, {}]]);
  agents = [{ id: 'one', name: '長い名前'.repeat(20), role: '実装担当' }];
  await sidebar.afterEditorClosed();
  assert.equal(document.activeElement, settings);
  const card = document.querySelector('.resident-card');
  assert.equal(card.querySelector('button button'), null);
  assert.equal(card.querySelector('.resident-card-dot').getAttribute('aria-hidden'), 'true');
  assert.equal(card.querySelector('.resident-card-sub').parentElement, card);
  assert.equal(card.querySelector('.resident-card-status').textContent, '- 起動中 -');
  assert.equal(card.querySelector('.resident-card-toggle').getAttribute('aria-label'), '長い名前'.repeat(20) + 'を停止');
  reason = 'windows'; await sidebar.load();
  assert.equal(settings.hidden, true);
  const style = document.createElement('style');
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/style.css'), 'utf8');
  // jsdom が未対応の規則を除き、競合するボタン表示と専用の hidden 規則を読み込む。
  style.textContent = [...css.matchAll(/\.btn(?:\.resident-agents-settings\[hidden\])?\s*\{[^}]*\}/g)].map(m => m[0]).join('\n');
  document.head.append(style);
  assert.equal(window.getComputedStyle(settings).display, 'none');
});
