'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function screen(t, { agents = [], startNew = false, result, error = '' } = {}) {
  const { window } = new JSDOM('', { runScripts: 'outside-only' }); t.after(() => window.close());
  window.structuredClone = structuredClone;
  window.eval(fs.readFileSync(require.resolve('../renderer/residentAgents'), 'utf8'));
  const calls = []; const layers = [];
  const open = window.VKResidentAgents.create({
    ipc: { async invoke(channel, value) { calls.push([channel, value]);
      if (channel === 'resident-agents:read') return { agents, error, templates: require('../utils/residentAgentTemplates').describeTemplates() };
      return typeof result === 'function' ? result() : result;
    } },
    focusTraps: { activate: (_, { initialFocus }) => { initialFocus.focus(); return () => {}; } },
    escapeLayers: { register: fn => { layers.push(fn); return () => layers.splice(layers.indexOf(fn), 1); } },
    createSingleOpenGuard: () => ({ protect: task => task({ release() {}, setFailureCleanup() {} }) }),
    models: require('../renderer/claudeModel'),
  });
  await open(undefined, { startNew });
  const doc = window.document;
  async function click(text) { const b = [...doc.querySelectorAll('button')].find(b => b.textContent === text); assert.ok(b, text); b.focus(); b.click(); await tick(); }
  return { doc, click, calls, escape: async () => { layers.at(-1)(); await tick(); } };
}
test('2択・キャンセル・ゼロから作成のフォーカスと白紙例外', async t => {
  const s = await screen(t); await s.click('追加'); assert.ok(s.doc.querySelector('.resident-confirm'));
  await s.escape(); assert.equal(s.doc.activeElement.textContent, '追加');
  await s.click('追加'); await s.click('ゼロから作る'); assert.equal(s.doc.activeElement.id, 'resident-name');
  await s.click('追加'); assert.match(s.doc.querySelector('h2#resident-confirm-title').textContent, /追加/);
  await s.click('キャンセル'); assert.ok(s.doc.querySelector('#resident-name'));
});
test('startNew も2択から始まりキャンセルは空案内に戻る', async t => {
  const s = await screen(t, { startNew: true }); await s.escape();
  assert.ok(s.doc.querySelector('.resident-empty')); assert.equal(s.doc.querySelector('#resident-name'), null);
});
test('登録済みの理由・チェック解除・0人選択・二重実行と識別子だけの送信', async t => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const s = await screen(t, { agents: [{ id: 'old', name: ' 開発担当 ', engine: 'claude', model: '', role: '', persona: '', knowledge: [] }], result: () => pending });
  await s.click('追加'); await s.click('テンプレートから選ぶ');
  const boxes = [...s.doc.querySelectorAll('input[type=checkbox]')]; assert.equal(boxes.length, 4);
  assert.equal(boxes[0].disabled, true); assert.match(s.doc.getElementById(boxes[0].getAttribute('aria-describedby')).textContent, /登録済み/);
  for (const box of boxes.slice(1)) box.click();
  const add = [...s.doc.querySelectorAll('button')].find(b => b.textContent === '追加する'); assert.equal(add.disabled, true);
  boxes[1].click(); add.click(); await tick(); s.doc.querySelector('.resident-add').click(); await tick();
  const calls = s.calls.filter(([c]) => c === 'resident-agents:register-templates'); assert.equal(calls.length, 1); assert.deepEqual(Array.from(calls[0][1]), ['design']);
  finish({ ok: false, error: '保存先を確認して再試行してください。' }); await tick(); assert.match(s.doc.querySelector('[role=status]').textContent, /保存先/);
});
test('読取不能時は追加不可', async t => { const s = await screen(t, { error: '読めません' }); assert.equal(s.doc.querySelector('.resident-add').disabled, true); });
test('変更した下書きは未保存確認と追加方法の両方のキャンセルで失わない', async t => {
  const s = await screen(t); await s.click('追加'); await s.click('ゼロから作る');
  const name = s.doc.querySelector('#resident-name'); name.value = '下書き'; name.dispatchEvent(new s.doc.defaultView.Event('input'));
  await s.click('追加'); assert.match(s.doc.querySelector('#resident-confirm-title').textContent, /未保存/);
  await s.click('キャンセル'); assert.equal(s.doc.querySelector('#resident-name').value, '下書き');
  await s.click('追加'); await s.click('破棄して移動'); await s.click('キャンセル');
  assert.equal(s.doc.querySelector('#resident-name').value, '下書き');
});
test('登録成功は先頭を選び、人数と直前に除外した名前を伝える', async t => {
  const agent = { id: 'added', name: 'デザイナー', engine: 'claude', model: '', role: '', persona: '', knowledge: [] };
  const s = await screen(t, { result: { ok: true, agents: [agent], added: [agent], skipped: ['開発担当'] } });
  await s.click('追加'); await s.click('テンプレートから選ぶ'); await s.click('追加する');
  assert.equal(s.doc.querySelector('#resident-name').value, 'デザイナー');
  assert.match(s.doc.querySelector('[role=status]').textContent, /1人追加.*再開.*開発担当/);
  assert.equal(s.doc.activeElement.getAttribute('aria-current'), 'true');
});
test('全員登録済みでは選択不可の理由を出して登録しない', async t => {
  const agents = require('../utils/residentAgentTemplates').describeTemplates().map((v, i) => ({ ...v, id: String(i), engine: 'claude', model: '', role: '', persona: '', knowledge: [] }));
  const s = await screen(t, { agents }); await s.click('追加'); await s.click('テンプレートから選ぶ');
  assert.ok([...s.doc.querySelectorAll('input[type=checkbox]')].every(b => b.disabled));
  assert.match(s.doc.querySelector('.resident-confirm').textContent, /全員が登録済み/);
});
test('追加方法は見た目の順に並べ、最初のフォーカスはキャンセルに置く', async t => {
  const s = await screen(t); await s.click('追加');
  assert.deepEqual([...s.doc.querySelectorAll('.resident-choice .confirm-actions button')].map(b => b.textContent), ['テンプレートから選ぶ', 'ゼロから作る', 'キャンセル']);
  assert.equal(s.doc.activeElement.textContent, 'キャンセル');
});
test('白紙の下書きは未保存として扱い、閉じると確認する', async t => {
  const s = await screen(t); await s.click('追加'); await s.click('ゼロから作る');
  assert.match(s.doc.querySelector('.resident-list button').textContent, /未保存/);
  await s.click('閉じる'); assert.match(s.doc.querySelector('#resident-confirm-title').textContent, /未保存/);
  await s.click('キャンセル'); assert.ok(s.doc.querySelector('#resident-name'));
  // 「追加」を押し直すときは、白紙なので未保存の確認を挟まない。
  await s.click('追加'); assert.equal(s.doc.querySelector('#resident-confirm-title').textContent, '常駐エージェントを追加');
});
test('テンプレートの選択肢は群の名前を持ち、各欄の名前と説明を分ける', async t => {
  const s = await screen(t); await s.click('追加'); await s.click('テンプレートから選ぶ');
  const dialog = s.doc.querySelector('.resident-confirm [role=alertdialog]');
  const description = s.doc.getElementById(dialog.getAttribute('aria-describedby'));
  assert.match(description.textContent, /^停止した状態で登録します。/);
  assert.doesNotMatch(description.textContent, /開発担当/);
  assert.equal(description.querySelector('input'), null);
  assert.equal(dialog.querySelector('fieldset > legend').textContent, '追加するメンバー');
  const templates = require('../utils/residentAgentTemplates').describeTemplates();
  const rows = [...dialog.querySelectorAll('fieldset > label')];
  assert.equal(rows.length, templates.length);
  rows.forEach((row, i) => {
    const box = row.querySelector('input');
    assert.equal(s.doc.getElementById(box.getAttribute('aria-labelledby')).textContent, templates[i].name);
    assert.equal(s.doc.getElementById(box.getAttribute('aria-describedby')).textContent, templates[i].summary);
  });
  // 要約の位置を押しても、行のチェックが切り替わる。
  rows[0].querySelector('small').click(); assert.equal(rows[0].querySelector('input').checked, false);
});
