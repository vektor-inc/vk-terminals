const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

function panel(t) {
  // 実際の表示モデルとパネルを新しい文書に読み込み、ケース間の状態を分離する。
  const dom = new JSDOM('<div id="root"></div>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.VKSetupStatus = require('../utils/setupStatus');
  window.VKSetupNoteSegments = { splitSetupNote: text => [{ text }] };
  window.eval(fs.readFileSync(path.join(__dirname, '../renderer/setupPanel.js'), 'utf8'));
  const controller = window.VKSetupPanel.create({ getSetupPaneState: () => 'none', requestLayout() {}, onStatusChange() {} });
  const requirements = [
    { id: 'claude', label: 'Claude Code', required: true, ok: false, target: 'external', hint: 'Claude Code を入れてください' },
    { id: 'gh-auth', label: 'GitHub CLI のログイン', required: true, ok: false, target: 'external', hint: 'gh auth login' },
    { id: 'cfg', label: '設定ファイル', required: true, ok: false, target: 'B', hint: 'config.yml の task.engine を書き換える' },
    { id: 'node', label: 'Node.js', required: true, ok: true, target: 'external', current: 'v22' },
  ];
  requirements.forEach(row => { row.commands = []; });
  controller.applyResult({ ok: true, status: { requirements, summary: { allRequiredOk: false } } });
  controller.layout(window.document.createElement('div')).forEach(node => window.document.body.append(node));
  return window.document;
}

test('一覧は「自分で入れるもの」が先、「セットアップで設定するもの」が後。必須と任意は見出しで分け、充足済みは件数だけ', t => {
  const document = panel(t);
  const text = selector => document.querySelector(selector).textContent;
  assert.deepEqual(Array.from(document.querySelectorAll('.setup-group-title'), node => node.textContent), ['自分で入れるもの', 'セットアップで設定するもの']);
  assert.equal(text('.setup-kind-title'), '必須（残り 2 件）');
  assert.equal(text('.setup-lead'), 'あと 3 件で使えるようになります。上から順に進めてください。');
  assert.equal(text('.setup-satisfied > summary'), 'そろっている項目 1 件');
  assert.match(text('.setup-item'), /Claude Code/);
  assert.match(text('.setup-item'), /まずここから/);
  const setup = document.querySelectorAll('.setup-group')[1];
  assert.match(setup.textContent, /「セットアップを始める」で設定します。/);
  assert.equal(setup.querySelector('details').hasAttribute('open'), false);
});

test('コマンド欄・理由欄が無いときは、コマンド枠もコピーボタンも状態の文言も出さず、説明文だけを出す', t => {
  const document = panel(t);
  for (const selector of ['.setup-cmd', '.setup-cmd-copy', '.setup-item-state']) assert.equal(document.querySelectorAll(selector).length, 0);
  assert.ok(Array.from(document.querySelectorAll('.setup-item-hint')).some(node => node.textContent === 'Claude Code を入れてください'));
});
