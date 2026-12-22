'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

// 実際の描画処理に IPC の結果を渡し、文言と段落順を画面なしで確認する。
async function screen(t, { latestError = '', result = { ok: false }, throws = false } = {}) {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  window.structuredClone = structuredClone;
  window.eval(fs.readFileSync(require.resolve('../renderer/residentAgents'), 'utf8'));
  let reads = 0;
  const presets = { id: 'team', buttonLabel: 'チームを追加', groupLabel: 'チーム', agents: [{ name: '<b>新規</b>' }, { name: '登録済み' }] };
  const existing = { id: 'existing', engine: 'claude', model: '', name: '登録済み', role: '', persona: '', knowledge: [] };
  const open = window.VKResidentAgents.create({
    ipc: { async invoke(channel) {
      if (channel === 'resident-agents:read') return { agents: [existing], presets, error: reads++ ? latestError : '' };
      if (channel === 'resident-agents:register-presets') { if (throws) throw new Error('IPC'); return result; }
      throw new Error(channel);
    } },
    focusTraps: { activate: () => () => {} }, escapeLayers: { register: () => () => {} },
    createSingleOpenGuard: () => ({ protect: task => task({ release() {}, setFailureCleanup() {} }) }),
    models: { modelOptions: () => [], isValidModelForEngine: () => true },
  });
  await open();
  const document = window.document;
  document.querySelector('.resident-presets-add').click();
  await new Promise(resolve => setImmediate(resolve));
  return { document, async confirm() {
    [...document.querySelectorAll('.resident-confirm button')].find(b => b.textContent === '追加する').click();
    await new Promise(resolve => setImmediate(resolve));
  } };
}

test('確認は人数・名前・同名説明・起動手順の順に並び、名前は HTML にしない', async t => {
  const { document } = await screen(t);
  const body = document.querySelector('#resident-confirm-body');
  const paragraphs = body.textContent.split('\n\n');
  assert.equal(paragraphs[0], '次の1人を、役割・ペルソナ・知識を入れた状態で追加します。');
  assert.equal(paragraphs[1], '<b>新規</b>');
  assert.match(paragraphs[2], /『登録済み』は同じ名前/);
  assert.equal(paragraphs[3], '追加しただけでは起動しません。追加したあと、この画面を閉じて、サイドバーの「常駐エージェント」で使うメンバーの「再開」を押して起動してください。');
  assert.equal(body.children.length, 0);
});

for (const reason of ['', 'アプリを再起動してください。', '定義を読み込めませんでした。ファイルを確認してください。', '保存先の空き容量と書き込み権限を確認して、もう一度お試しください。']) {
  test(`main の理由を失敗メッセージへ表示（${reason || '理由なし'}）`, async t => {
    const ui = await screen(t, { result: { ok: false, error: reason } }); await ui.confirm();
    assert.equal(ui.document.querySelector('[role="status"]').textContent, `チームを追加できませんでした。${reason || 'もう一度お試しください。'}`);
  });
}
test('確認前の読み取り失敗は理由を表示し、確認を開かない', async t => {
  const { document } = await screen(t, { latestError: '定義を読み込めませんでした。ファイルを確認してください。' });
  assert.equal(document.querySelector('.resident-confirm'), null);
  assert.equal(document.querySelector('[role="status"]').textContent, 'チームを追加できませんでした。定義を読み込めませんでした。ファイルを確認してください。');
});
test('IPC 例外だけは汎用の再試行を案内する', async t => {
  const ui = await screen(t, { throws: true }); await ui.confirm();
  assert.equal(ui.document.querySelector('[role="status"]').textContent, 'チームを追加できませんでした。もう一度お試しください。');
});

for (const count of [0, 1]) test(`完了文は実際の追加人数と画面を閉じた後の起動手順を表示（${count}人）`, async t => {
  const added = count ? [{ id: 'new', engine: 'claude', model: '', name: '新規', role: '', persona: '', knowledge: [] }] : [];
  const ui = await screen(t, { result: { ok: true, agents: added, added, missing: false } }); await ui.confirm();
  assert.equal(ui.document.querySelector('[role="status"]').textContent, count
    ? 'チームを1人追加しました。停止した状態で登録しています。この画面を閉じて、サイドバーの「常駐エージェント」で使うメンバーの「再開」を押して起動してください。'
    : 'チームは2人ともすでに登録されています。追加したものはありません。');
});
