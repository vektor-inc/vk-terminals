'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

// 実際の描画処理に IPC の結果を渡し、文言と段落順を画面なしで確認する。
async function screen(t, { latestError = '', result = { ok: false }, throws = false, duplicate = true, openConfirm = true } = {}) {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  window.structuredClone = structuredClone;
  window.eval(fs.readFileSync(require.resolve('../renderer/residentAgents'), 'utf8'));
  let reads = 0;
  const presets = { id: 'team', buttonLabel: 'チームを追加', groupLabel: 'チーム', agents: [{ name: '<b>新規</b>' }, { name: '登録済み' }] };
  const existing = { id: 'existing', engine: 'claude', model: '', name: '登録済み', role: '', persona: '', knowledge: [] };
  const open = window.VKResidentAgents.create({
    ipc: { async invoke(channel) {
      if (channel === 'resident-agents:read') return { agents: duplicate ? [existing] : [], presets, error: reads++ ? latestError : '' };
      if (channel === 'resident-agents:register-presets') { if (throws) throw new Error('IPC'); return result; }
      throw new Error(channel);
    } },
    focusTraps: { activate: () => () => {} }, escapeLayers: { register: () => () => {} },
    createSingleOpenGuard: () => ({ protect: task => task({ release() {}, setFailureCleanup() {} }) }),
    models: { modelOptions: () => [], isValidModelForEngine: () => true },
  });
  await open();
  const document = window.document;
  if (openConfirm) document.querySelector('.resident-presets-add').click();
  await new Promise(resolve => setImmediate(resolve));
  return { document, async confirm() {
    [...document.querySelectorAll('.resident-confirm button')].find(b => b.textContent === '追加する').click();
    await new Promise(resolve => setImmediate(resolve));
  } };
}

test('確認は人数・名前・同名説明・起動手順の順に並び、名前は HTML にしない', async t => {
  const { document } = await screen(t);
  const body = document.querySelector('#resident-confirm-body');
  const paragraphs = [...body.children].map(span => span.textContent);
  assert.equal(paragraphs[0], '次の1人を、役割・ペルソナ・知識を入れた状態で追加します。');
  assert.equal(paragraphs[1], '<b>新規</b>');
  assert.equal(paragraphs[2], '『登録済み』は同じ名前の常駐エージェントがすでにあるため、追加しません。今の内容はそのまま残ります。');
  assert.equal(paragraphs[3], '追加しただけでは起動しません。追加したあと、この画面を閉じて、サイドバーの「常駐エージェント（β）」で使うメンバーの「再開」を押して起動してください。');
  assert.equal(body.children.length, 4);
  assert.equal(body.querySelectorAll(':scope > span').length, 4);
  assert.equal(body.children[1].className, 'resident-confirm-names');
  assert.equal(body.querySelector('b'), null);
});

test('全員追加の確認は同名説明を省き、名前の次に起動手順を表示する', async t => {
  const { document } = await screen(t, { duplicate: false });
  const body = document.querySelector('#resident-confirm-body');
  assert.deepEqual([...body.children].map(span => span.textContent), [
    '次の2人を、役割・ペルソナ・知識を入れた状態で追加します。',
    '<b>新規</b>、登録済み',
    '追加しただけでは起動しません。追加したあと、この画面を閉じて、サイドバーの「常駐エージェント（β）」で使うメンバーの「再開」を押して起動してください。',
  ]);
  assert.equal(body.children[1].className, 'resident-confirm-names');
  assert.equal(body.querySelector('b'), null);
});

for (const kind of ['unsaved', 'delete']) test(`文字列の確認本文をそのまま表示する（${kind}）`, async t => {
  const { document } = await screen(t, { openConfirm: false });
  // 編集画面から既存の確認ダイアログを開く。
  document.querySelector('.resident-list button').click();
  if (kind === 'unsaved') {
    const input = document.querySelector('#resident-name');
    input.value = '変更中';
    input.dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));
    document.querySelector('.resident-close').click();
  } else [...document.querySelectorAll('.resident-editor button')].find(button => button.textContent === '削除').click();
  await new Promise(resolve => setImmediate(resolve));
  const body = document.querySelector('#resident-confirm-body');
  assert.equal(body.textContent, kind === 'unsaved' ? '変更を保存しますか？' : '役割・ペルソナ・知識の登録がすべて消え、元に戻せません。');
  assert.equal(body.children.length, 0);
  assert.equal(document.querySelector('.resident-presets-confirm'), null);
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
    ? 'チームを1人追加しました。停止した状態で登録しています。この画面を閉じて、サイドバーの「常駐エージェント（β）」で使うメンバーの「再開」を押して起動してください。'
    : 'チームは2人ともすでに登録されています。追加したものはありません。');
});
