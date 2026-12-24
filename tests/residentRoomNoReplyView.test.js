'use strict';
// DOM の開閉・フォーカスを、アプリを起動せずに検証する。
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { create } = require('../renderer/residentRoomView');
const until = async check => { const end = Date.now() + 3000; while (!check()) { if (Date.now() > end) throw new Error('DOM update timeout'); await new Promise(r => setTimeout(r, 10)); } };
async function fixture(t) {
  const dom = new JSDOM('<!doctype html><body></body>'); t.after(() => dom.window.close());
  const document = dom.window.document, calls = [], announcements = [];
  const body = { id: 'a', title: '相談', messages: [{ seq: 1, at: 1, author: { kind: 'human' }, text: '@ハル 相談', mentions: [{ id: 'haru', name: 'ハル', status: 'queued' }] }], deliveries: [{ to: 'haru', kind: 'message', seq: 1, state: 'delivered', residentName: 'ハル', canReadResponse: true, retryAllowed: true, noReply: { nonce: '123456abcdef', state: 'missing', attempt: 1, requestedAt: 1 } }] };
  const listing = { ok: true, threads: [{ id: 'a', title: '相談', updatedAt: 1, messageCount: 1, noReplyCount: 1 }], corrupt: [], unavailable: [] };
  const view = create({ document, storage: { getItem: () => JSON.stringify({ a: 1 }), setItem() {} }, announce: text => announcements.push(text), setInterval: () => 1, clearInterval() {}, onOpen() {}, onHide() {},
    ipc: { on() {}, send() {}, async invoke(name, args) {
      calls.push({ name, args });
      if (name === 'resident-room:list') return listing;
      if (name === 'resident-room:read') return { ok: true, thread: structuredClone(body) };
      if (name === 'resident-room:preview') return { ok: true, recipients: [], count: 0 };
      if (body.actionFailure) return { ok: false, message: body.actionFailure };
      if (args.action === 'read') return { ok: true, text: '<script>dummy</script>\n最後の応答' };
      if (args.action === 'retry') { body.deliveries[0].noReply.state = 'queued'; body.deliveries[0].noReply.attempt++; listing.threads[0].noReplyCount = 0; }
      if (args.action === 'dismiss') { body.deliveries[0].noReply.state = 'dismissed'; listing.threads[0].noReplyCount = 0; }
      return { ok: true };
    } },
  });
  document.body.append(view.element); view.setVisible(true); t.after(() => view.setVisible(false));
  await until(() => document.querySelector('.resident-room-no-reply'));
  return { document, view, body, calls, announcements, listing };
}
test('最後の応答は初期非表示で、開いたときだけ取得し、再描画・書きかけ・フォーカスを保持する', async t => {
  const f = await fixture(t), d = f.document;
  const details = d.querySelector('details'), summary = details.querySelector('summary');
  assert.equal(details.open, false); assert.equal(f.calls.some(c => c.args?.action === 'read'), false);
  details.open = true; await until(() => details.querySelector('pre').textContent.includes('最後の応答'));
  assert.equal(details.querySelector('script'), null);
  const input = d.querySelector('textarea'); input.value = '書きかけ'; input.dispatchEvent(new d.defaultView.Event('input'));
  summary.focus(); f.view.refresh(); await new Promise(r => setTimeout(r, 130));
  assert.equal(d.querySelector('details'), details); assert.equal(details.open, true); assert.equal(d.activeElement, summary); assert.equal(input.value, '書きかけ');
  assert.equal(f.calls.filter(c => c.args?.action === 'read').length, 1);
});
test('再依頼中は操作を消し、消えるボタンのフォーカスを発言へ移す。二回目はペインを先頭にする', async t => {
  const f = await fixture(t), d = f.document;
  let section = d.querySelector('.resident-room-no-reply');
  assert.deepEqual([...section.querySelectorAll('button')].map(b => b.textContent), ['もう一度返事を頼む', 'ペインを表示', 'この表示を消す']);
  const retry = section.querySelector('button'); retry.focus(); retry.click(); retry.click();
  await until(() => !section.querySelector('button'));
  assert.equal(f.calls.filter(c => c.args?.action === 'retry').length, 1);
  assert.equal(d.activeElement.tagName, 'ARTICLE'); assert.ok(section.classList.contains('is-pending'));
  assert.ok(section.textContent.includes('もう一度頼みました'));
  f.body.deliveries[0].noReply.state = 'missing'; f.view.refresh();
  await until(() => section.querySelector('button'));
  assert.equal(section.querySelector('button').textContent, 'ペインを表示'); assert.ok(section.textContent.includes('2 回目'));
  const dismiss = [...section.querySelectorAll('button')].at(-1); dismiss.focus(); dismiss.click();
  await until(() => !d.querySelector('.resident-room-no-reply'));
  assert.equal(d.activeElement.tagName, 'ARTICLE');
});

test('頼み直しは queued → sending → delivered/watching の間も同じ案内を保つ', async t => {
  const f = await fixture(t), d = f.document;
  d.querySelector('button[data-response-retry]').click();
  await until(() => d.querySelector('.is-pending'));
  const node = d.querySelector('.resident-room-no-reply'), text = node.querySelector('p');
  for (const state of ['sending', 'delivered']) {
    f.body.deliveries[0].state = state; f.body.deliveries[0].noReply.state = 'watching'; f.view.refresh();
    await new Promise(r => setTimeout(r, 150));
    assert.equal(d.querySelector('.resident-room-no-reply'), node); assert.equal(node.querySelector('p'), text);
    assert.match(node.textContent, /もう一度頼みました/); assert.equal(node.querySelector('button'), null);
  }
});
test('retryAllowed だけの変更では開閉・本文・フォーカス・ボタンを保持する', async t => {
  const f = await fixture(t), d = f.document, details = d.querySelector('details'), summary = details.querySelector('summary');
  details.open = true; await until(() => details.querySelector('pre').textContent.includes('最後の応答'));
  summary.focus(); const retry = d.querySelector('[data-response-retry]');
  f.body.deliveries[0].retryAllowed = false; f.view.refresh(); await until(() => retry.disabled);
  assert.equal(d.querySelector('details'), details); assert.equal(details.open, true); assert.equal(d.activeElement, summary);
  assert.match(details.querySelector('pre').textContent, /最後の応答/); assert.ok(retry.title);
  f.body.deliveries[0].retryAllowed = true; f.view.refresh(); await until(() => !retry.disabled);
  assert.equal(d.activeElement, summary); assert.equal(retry.title, '');
});
for (const failure of ['ペインが見つかりません', '保存できませんでした']) test(`操作失敗 ${failure} を画面にも表示し、再操作できる`, async t => {
  const f = await fixture(t); f.body.actionFailure = failure;
  [...f.document.querySelectorAll('.resident-room-no-reply button')][1].click();
  await until(() => f.announcements.includes(failure));
  const alert = f.document.querySelector('.resident-room-error');
  assert.equal(alert.hidden, false); assert.equal(alert.textContent, failure);
  assert.equal(f.document.querySelector('[data-response-retry]').getAttribute('aria-disabled'), null);
});

for (const state of ['resolved', 'dismissed', 'unknown']) test(`A13/U4: 操作失敗の後に${state}へ変わったら古いエラーを消す`, async t => {
  const f = await fixture(t); f.body.actionFailure = '保存できませんでした';
  f.document.querySelector('[data-response-retry]').click();
  await until(() => f.document.querySelector('.resident-room-error').textContent.includes('保存できませんでした'));
  f.body.deliveries[0].noReply.state = state; f.view.refresh();
  await until(() => f.document.querySelector('.resident-room-error').hidden);
});
test('A13/U4: 一つの発言の解決で、別の常駐の未解消エラーを消さない', async t => {
  const f = await fixture(t);
  f.body.deliveries.push({ ...structuredClone(f.body.deliveries[0]), to: 'aki', residentName: 'アキ' }); f.view.refresh();
  await until(() => f.document.querySelectorAll('[data-response-retry]').length === 2);
  f.body.actionFailure = 'ハルの失敗'; f.document.querySelectorAll('[data-response-retry]')[0].click();
  await until(() => f.document.querySelector('.resident-room-error').textContent.includes('ハルの失敗'));
  f.body.actionFailure = 'アキの失敗'; f.document.querySelectorAll('[data-response-retry]')[1].click();
  await until(() => f.document.querySelector('.resident-room-error').textContent.includes('アキの失敗'));
  f.body.deliveries[0].noReply.state = 'resolved'; f.view.refresh();
  await until(() => !f.document.querySelector('.resident-room-error').textContent.includes('ハルの失敗'));
  assert.match(f.document.querySelector('.resident-room-error').textContent, /アキの失敗/);
});
