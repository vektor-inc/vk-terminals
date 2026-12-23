'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

test('候補外の値の維持、その他の検証、候補保存とエンジン切り替え', async t => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  window.structuredClone = structuredClone;
  window.eval(fs.readFileSync(require.resolve('../renderer/residentAgents'), 'utf8'));
  const agent = { id: 'one', name: '担当', engine: 'claude', model: 'claude-opus-5[1m]', role: '実装', persona: '', knowledge: [] };
  const saved = [];
  await window.VKResidentAgents.create({
    ipc: { async invoke(channel, value) {
      if (channel === 'resident-agents:read') return { agents: [agent], codexModels: ['test-codex'] };
      saved.push(structuredClone(value));
      return { ok: true, agent: structuredClone(value), missing: [] };
    } },
    focusTraps: { activate: () => () => {} }, escapeLayers: { register: () => () => {} },
    createSingleOpenGuard: () => ({ protect: task => task({ release() {}, setFailureCleanup() {} }) }),
    models: require('../renderer/claudeModel'),
  })();
  const doc = window.document;
  const input = id => doc.getElementById(id);
  const change = (id, value) => { input(id).value = value; input(id).dispatchEvent(new window.Event('input')); };
  const save = async () => { doc.querySelector('.settings-save').click(); await new Promise(resolve => setImmediate(resolve)); };
  assert.equal(input('resident-model').value, '__custom__');
  assert.equal(input('resident-model-custom').value, agent.model);
  assert.ok(!doc.querySelector('.resident-list button').textContent.includes('未保存'));
  await save();
  assert.equal(saved[0].model, agent.model);
  change('resident-model', '');
  change('resident-model', '__custom__');
  await save();
  assert.equal(saved.length, 1);
  assert.equal(input('resident-model-custom').getAttribute('aria-invalid'), 'true');
  assert.match(input('resident-model-custom-error').textContent, /モデル名を入力/);
  change('resident-model', 'sonnet');
  await save();
  assert.equal(saved[1].model, 'sonnet');
  input('resident-engine').focus();
  change('resident-engine', 'codex');
  assert.equal(doc.activeElement, input('resident-engine'));
  assert.equal(input('resident-role').value, '実装');
  assert.equal(input('resident-model').value, '');
  assert.equal(input('resident-model').options[1].value, 'test-codex');
  assert.equal(input('resident-model-custom').parentElement.style.display, 'none');
  await save();
  assert.equal(saved[2].model, '');
  assert.equal(saved[2].engine, 'codex');
});

// モデル関連の変更でも、修正していない項目の検証結果を残す。
for (const [label, field, value] of [['モデル選択', 'resident-model', ''], ['エンジン変更', 'resident-engine', 'codex']]) {
  test(`${label}でモデルのエラーだけを消し、名前のエラーと知識の警告を残す`, async t => {
    const { window } = new JSDOM('', { runScripts: 'outside-only' });
    t.after(() => window.close());
    window.structuredClone = structuredClone;
    window.eval(fs.readFileSync(require.resolve('../renderer/residentAgents'), 'utf8'));
    const agent = { id: 'one', name: '担当', engine: 'claude', model: '', role: '', persona: '', knowledge: [{ name: '資料', path: '/missing', when: '', alwaysRead: false }] };
    await window.VKResidentAgents.create({
      ipc: { async invoke(channel, draft) {
        if (channel === 'resident-agents:read') return { agents: [agent] };
        return { ok: true, agent: structuredClone(draft), missing: [true] };
      } },
      focusTraps: { activate: () => () => {} }, escapeLayers: { register: () => () => {} },
      createSingleOpenGuard: () => ({ protect: task => task({ release() {}, setFailureCleanup() {} }) }),
      models: require('../renderer/claudeModel'),
    })();
    const doc = window.document;
    const input = id => doc.getElementById(id);
    const change = (id, next) => { input(id).value = next; input(id).dispatchEvent(new window.Event('input')); };
    const save = async () => { doc.querySelector('.settings-save').click(); await new Promise(resolve => setImmediate(resolve)); };

    // 名前とその他の空欄を同時に検証してから、モデル側だけを変更する。
    change('resident-name', '');
    change('resident-model', '__custom__');
    await save();
    const nameError = input('resident-name-error');
    assert.ok(nameError);
    assert.equal(input('resident-name').getAttribute('aria-invalid'), 'true');
    assert.ok(input('resident-model-custom-error'));
    change(field, value);
    assert.equal(input('resident-name-error'), nameError);
    assert.equal(input('resident-name').getAttribute('aria-invalid'), 'true');
    assert.match(input('resident-name').getAttribute('aria-describedby'), /resident-name-error/);
    for (const id of ['resident-model', 'resident-model-custom']) {
      assert.equal(input(`${id}-error`), null);
      assert.equal(input(id).getAttribute('aria-invalid'), null);
    }
    assert.equal(input('resident-model').getAttribute('aria-describedby'), 'resident-model-help');
    assert.equal(input('resident-model-custom').getAttribute('aria-describedby'), null);

    // 保存で出た知識の警告も、場所を変更していない間は維持する。
    change('resident-name', '担当');
    await save();
    const warning = input('knowledge-0-path-error');
    assert.ok(warning.classList.contains('resident-warning'));
    assert.equal(input('resident-name-error'), null);
    change(field, field === 'resident-engine' ? 'claude' : 'sonnet');
    assert.equal(input('knowledge-0-path-error'), warning);
    assert.equal(input('knowledge-0-path').getAttribute('aria-invalid'), 'true');
    assert.match(input('knowledge-0-path').getAttribute('aria-describedby'), /knowledge-0-path-error/);
  });
}
