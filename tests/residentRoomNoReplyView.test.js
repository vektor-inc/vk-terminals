'use strict';
// DOM の開閉・フォーカスを、アプリを起動せずに検証する。
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { create } = require('../renderer/residentRoomView');
const until = async check => { const end = Date.now() + 3000; while (!check()) { if (Date.now() > end) throw new Error('DOM update timeout'); await new Promise(r => setTimeout(r, 10)); } };
async function fixture(t, viewOptions = {}) {
  const dom = new JSDOM('<!doctype html><body></body>'); t.after(() => dom.window.close());
  const document = dom.window.document, calls = [], announcements = [];
  const body = { id: 'a', title: '相談', messages: [{ seq: 1, at: 1, author: { kind: 'human' }, text: '@ハル 相談', mentions: [{ id: 'haru', name: 'ハル', status: 'queued' }] }], deliveries: [{ to: 'haru', kind: 'message', seq: 1, state: 'delivered', residentName: 'ハル', canReadResponse: true, retryAllowed: true, retryReason: '常駐やスレッドが停止中、または上限のため頼み直せません。', noReply: { nonce: '123456abcdef', state: 'missing', attempt: 1, requestedAt: 1 } }] };
  const listing = { ok: true, threads: [{ id: 'a', title: '相談', updatedAt: 1, messageCount: 1, noReplyCount: 1 }], corrupt: [], unavailable: [] };
  const view = create({ document, storage: { getItem: () => JSON.stringify({ a: 1 }), setItem() {} }, announce: text => announcements.push(text), setInterval: () => 1, clearInterval() {}, onOpen() {}, onHide() {},
    ...viewOptions,
    ipc: { on() {}, send() {}, async invoke(name, args) {
      calls.push({ name, args });
      if (name === 'resident-room:list') return listing;
      if (name === 'resident-room:read' && args === 'b') return { ok: true, thread: { id: 'b', title: '別の相談', messages: [], deliveries: [] } };
      if (name === 'resident-room:read') return { ok: true, thread: structuredClone({ ...body, actionGate: undefined }) };
      if (name === 'resident-room:preview') return { ok: true, recipients: [], count: 0 };
      if (body.actionGate && args.action !== 'read') await body.actionGate;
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
  f.body.deliveries[0].retryAllowed = false; f.view.refresh(); await until(() => retry.getAttribute('aria-disabled') === 'true');
  assert.equal(d.querySelector('details'), details); assert.equal(details.open, true); assert.equal(d.activeElement, summary);
  assert.match(details.querySelector('pre').textContent, /最後の応答/); assert.equal(retry.disabled, false); assert.equal(retry.tabIndex, 0);
  const reason = d.getElementById(retry.getAttribute('aria-describedby'));
  assert.equal(reason.hidden, false); assert.match(reason.textContent, /停止中/); assert.equal(retry.title, '');
  retry.focus(); assert.equal(d.activeElement, retry); retry.click();
  assert.equal(f.calls.some(c => c.args?.action === 'retry'), false); summary.focus();
  f.body.deliveries[0].retryAllowed = true; f.view.refresh(); await until(() => !retry.hasAttribute('aria-disabled'));
  assert.equal(d.activeElement, summary); assert.equal(retry.title, '');
  assert.equal(reason.hidden, true); assert.equal(retry.hasAttribute('aria-describedby'), false);
});
for (const actionIndex of [0, 1, 2]) for (const failure of ['ペインが見つかりません', '保存できませんでした']) test(`操作${actionIndex}の失敗 ${failure} はエラー欄だけで通知し、再操作できる`, async t => {
  const f = await fixture(t); f.body.actionFailure = failure;
  [...f.document.querySelectorAll('.resident-room-no-reply button')][actionIndex].click();
  await until(() => f.document.querySelector('.resident-room-error').textContent === failure);
  assert.equal(f.announcements.includes(failure), false);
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

// #786 R1: 処理中の状態更新と処理終了の順序を両方向で確かめる。
for (const initiallyAllowed of [true, false]) test(`R1: 処理中に可否が${!initiallyAllowed}へ変わっても最新値を保つ`, async t => {
  const f = await fixture(t), d = f.document;
  f.body.deliveries[0].retryAllowed = initiallyAllowed; f.view.refresh();
  await new Promise(r => setTimeout(r, 150));
  let release; f.body.actionGate = new Promise(resolve => { release = resolve; });
  const retry = d.querySelector('[data-response-retry]');
  const pane = [...d.querySelectorAll('.resident-room-no-reply button')][1];
  pane.click();
  assert.ok([...d.querySelectorAll('.resident-room-no-reply button')].every(b => b.getAttribute('aria-disabled') === 'true'));
  f.body.deliveries[0].retryAllowed = !initiallyAllowed; f.view.refresh();
  await new Promise(r => setTimeout(r, 150));
  assert.equal(retry.getAttribute('aria-disabled'), 'true'); retry.click();
  assert.equal(f.calls.some(c => c.args?.action === 'retry'), false);
  release(); await until(() => !pane.hasAttribute('aria-disabled'));
  assert.equal(retry.getAttribute('aria-disabled'), initiallyAllowed ? 'true' : null);
  assert.equal(d.querySelector('.resident-room-no-reply-reason').hidden, !initiallyAllowed);
});
test('R1: 別の常駐の操作中も全操作を止め、停止中の制約を残す', async t => {
  const f = await fixture(t), d = f.document;
  f.body.deliveries.push({ ...structuredClone(f.body.deliveries[0]), to: 'aki', residentName: 'アキ', retryAllowed: false }); f.view.refresh();
  await until(() => d.querySelectorAll('[data-response-retry]').length === 2);
  let release; f.body.actionGate = new Promise(resolve => { release = resolve; });
  const pane = [...d.querySelectorAll('.resident-room-no-reply button')][1]; pane.click();
  const retries = [...d.querySelectorAll('[data-response-retry]')];
  assert.ok(retries.every(b => b.getAttribute('aria-disabled') === 'true'));
  release(); await until(() => !pane.hasAttribute('aria-disabled'));
  assert.equal(retries[0].hasAttribute('aria-disabled'), false); assert.equal(retries[1].getAttribute('aria-disabled'), 'true');
  const ids = retries.map(b => b.closest('section').querySelector('.resident-room-no-reply-reason').id);
  assert.equal(new Set(ids).size, 2);
});
// #786 R3: 成功の各経路と失敗を、通知先も含めて点検する。
for (const action of ['retry', 'pane', 'dismiss']) test(`R3: ${action}の成功通知は1操作1回`, async t => {
  const f = await fixture(t); f.announcements.length = 0;
  const index = { retry: 0, pane: 1, dismiss: 2 }[action];
  f.document.querySelectorAll('.resident-room-no-reply button')[index].click();
  await until(() => f.announcements.length > 0);
  await new Promise(r => setTimeout(r, 250));
  assert.deepEqual(f.announcements, [{ retry: 'ハルに返事の投稿をもう一度頼みました', pane: 'ペインを表示しました', dismiss: '表示を消しました' }[action]]);
});
for (const leave of ['hide', 'switch']) for (const action of ['retry', 'pane', 'dismiss']) test(`R3: ${action}の応答前に${leave}したら読み上げない`, async t => {
  const f = await fixture(t); f.announcements.length = 0;
  let release; f.body.actionGate = new Promise(resolve => { release = resolve; });
  f.document.querySelectorAll('.resident-room-no-reply button')[{ retry: 0, pane: 1, dismiss: 2 }[action]].click();
  if (leave === 'hide') f.view.setVisible(false); else { f.listing.threads.push({ id: 'b', title: '別の相談', messageCount: 0 }); f.view.openMessage({ threadId: 'b', seq: 1 }); }
  release(); await new Promise(r => setTimeout(r, 250));
  assert.deepEqual(f.announcements, []);
});

// #786 A27: 同文の再失敗も、要求の開始と終了をエラー欄で区別する。
for (const actionIndex of [0, 1, 2]) test(`A27: 操作${actionIndex}の同じ失敗を繰り返してもエラー欄を更新する`, async t => {
  const f = await fixture(t), d = f.document;
  const details = d.querySelector('details'); details.open = true;
  await until(() => details.querySelector('pre').textContent.includes('最後の応答'));
  const input = d.querySelector('textarea'); input.value = '下書き'; input.dispatchEvent(new d.defaultView.Event('input'));
  const control = d.querySelectorAll('.resident-room-no-reply button')[actionIndex];
  const alert = d.querySelector('.resident-room-error');
  f.body.actionFailure = '保存できませんでした'; control.focus(); control.click();
  await until(() => alert.textContent === f.body.actionFailure);

  // 応答を待たせ、実際の DOM 変化と要求前の空欄を確認する。
  const changes = [];
  const observer = new d.defaultView.MutationObserver(() => changes.push(alert.textContent));
  observer.observe(alert, { childList: true, characterData: true, subtree: true }); t.after(() => observer.disconnect());
  let release; f.body.actionGate = new Promise(resolve => { release = resolve; });
  control.click();
  assert.equal(alert.textContent, ''); assert.equal(alert.hidden, true);
  await until(() => changes.length === 1);
  release(); await until(() => changes.length === 2);
  assert.deepEqual(changes, ['', f.body.actionFailure]); assert.equal(alert.hidden, false);
  assert.equal(f.calls.filter(c => c.name === 'resident-room:response' && c.args.action !== 'read').length, 2);
  assert.equal(d.querySelector('details'), details); assert.equal(details.open, true);
  assert.match(details.querySelector('pre').textContent, /最後の応答/);
  assert.equal(d.activeElement, control); assert.equal(input.value, '下書き');
  assert.equal(control.hasAttribute('aria-disabled'), false);
  assert.equal(f.announcements.includes(f.body.actionFailure), false);
});

test('A27: 操作開始では対象の失敗だけを消し、処理中の押下は他の失敗も変えない', async t => {
  const f = await fixture(t), d = f.document;
  f.body.messages.push({ ...structuredClone(f.body.messages[0]), seq: 2 });
  f.body.deliveries.push({ ...structuredClone(f.body.deliveries[0]), to: 'aki', residentName: 'アキ' },
    { ...structuredClone(f.body.deliveries[0]), seq: 2 });
  f.view.refresh(); await until(() => d.querySelectorAll('[data-response-retry]').length === 3);
  const controls = [...d.querySelectorAll('[data-response-retry]')];
  const alert = d.querySelector('.resident-room-error');
  const failures = ['元の発言のハルの失敗', '元の発言のアキの失敗', '別の発言のハルの失敗'];
  for (const [index, control] of controls.entries()) {
    f.body.actionFailure = failures[index]; control.click();
    await until(() => alert.textContent.includes(failures[index]));
  }
  let release; f.body.actionGate = new Promise(resolve => { release = resolve; });
  controls[0].click();
  assert.equal(alert.textContent, failures.slice(1).join('\n')); assert.equal(alert.hidden, false);

  // 同じ発言の別常駐を含め、処理中の全操作で要求も DOM 変化も起こさない。
  const observer = new d.defaultView.MutationObserver(() => {});
  observer.observe(alert, { attributes: true, childList: true, characterData: true, subtree: true });
  const responseCount = () => f.calls.filter(c => c.name === 'resident-room:response').length;
  const count = responseCount();
  for (const control of controls[0].closest('article').querySelectorAll('.resident-room-no-reply button')) control.click();
  assert.equal(responseCount(), count); assert.equal(observer.takeRecords().length, 0); observer.disconnect();
  f.body.actionFailure = failures[0]; release();
  await until(() => !controls[0].hasAttribute('aria-disabled'));
  assert.deepEqual(alert.textContent.split('\n').sort(), [...failures].sort());
});

test('A27: 頼み直せない押下では以前のエラー欄を変えず要求を送らない', async t => {
  const f = await fixture(t), d = f.document;
  f.body.actionFailure = '保存できませんでした';
  const retry = d.querySelector('[data-response-retry]'); retry.click();
  const alert = d.querySelector('.resident-room-error'); await until(() => alert.textContent === f.body.actionFailure);
  f.body.deliveries[0].retryAllowed = false; f.view.refresh();
  await until(() => retry.getAttribute('aria-disabled') === 'true');
  const observer = new d.defaultView.MutationObserver(() => {});
  observer.observe(alert, { attributes: true, childList: true, characterData: true, subtree: true });
  const count = f.calls.length; retry.focus(); retry.click();
  assert.equal(f.calls.length, count); assert.equal(observer.takeRecords().length, 0); observer.disconnect();
  assert.equal(alert.textContent, f.body.actionFailure); assert.equal(alert.hidden, false);
  assert.equal(d.activeElement, retry);
});

// #786 U5: 理由だけの変更は応答の DOM や利用者の操作状態を作り直さない。
test('U5: 停止中から再開すると理由文だけを更新し、再依頼可能なら説明を隠す', async t => {
  const f = await fixture(t), d = f.document, delivery = f.body.deliveries[0];
  const details = d.querySelector('details'); details.open = true;
  await until(() => details.querySelector('pre').textContent.includes('最後の応答'));
  const input = d.querySelector('textarea'); input.value = '下書き'; input.dispatchEvent(new d.defaultView.Event('input'));
  delivery.retryAllowed = false; f.view.refresh();
  const retry = d.querySelector('[data-response-retry]');
  await until(() => retry.getAttribute('aria-disabled') === 'true');
  const reasonId = retry.getAttribute('aria-describedby'), reason = d.getElementById(reasonId), body = details.querySelector('pre');
  retry.focus();
  delivery.retryReason = 'ハルの停止前の発言には、返事を頼み直せません。ペインで様子を確かめるか、@ハル を付けて新しく発言してください。';
  f.view.refresh(); await until(() => reason.textContent === delivery.retryReason);
  assert.equal(d.querySelector('details'), details); assert.equal(details.open, true); assert.equal(details.querySelector('pre'), body);
  assert.equal(d.querySelector('[data-response-retry]'), retry); assert.equal(d.activeElement, retry);
  assert.equal(retry.getAttribute('aria-describedby'), reasonId); assert.equal(d.getElementById(reasonId), reason);
  assert.equal(input.value, '下書き'); assert.equal(reason.hidden, false);
  delivery.retryAllowed = true; delivery.retryReason = ''; f.view.refresh();
  await until(() => reason.hidden);
  assert.equal(reason.textContent, ''); assert.equal(retry.hasAttribute('aria-describedby'), false);
  assert.equal(d.activeElement, retry); assert.equal(details.open, true); assert.equal(input.value, '下書き');
});
test('U5: 常駐名を含む理由文はHTMLとして解釈しない', async t => {
  const f = await fixture(t), delivery = f.body.deliveries[0];
  delivery.residentName = '<img src=x onerror=alert(1)>&"'; delivery.retryAllowed = false;
  delivery.retryReason = `${delivery.residentName}は登録から削除されているため、頼み直せません。`;
  f.view.refresh();
  await until(() => f.document.querySelector('.resident-room-no-reply-reason').textContent === delivery.retryReason);
  assert.equal(f.document.querySelector('.resident-room-no-reply img'), null);
});

test('#796 再依頼と配達待ちは同じ宛先のまとまりで表示し、分の更新でも操作のフォーカスと下書きを保つ', async t => {
  const f = await fixture(t), d = f.document;
  const delivery = f.body.deliveries[0];
  Object.assign(delivery, { at: 1, state: 'unread', deliveryWaitAt: 1, waitChecked: true, waitReason: 'waiting', noReply: { ...delivery.noReply, state: 'queued', attempt: 2 } });
  f.view.refresh();
  await until(() => d.querySelector('.resident-room-delivery-wait button'));
  const section = d.querySelector('.resident-room-no-reply'), row = d.querySelector('.resident-room-delivery-wait');
  assert.ok(section.contains(row)); assert.equal(d.querySelectorAll('.resident-room-delivery-wait').length, 1);
  const control = row.querySelector('button'); assert.equal(control.textContent, 'ハルの常駐ペインを開く');
  const input = d.querySelector('textarea'); input.value = '下書き'; input.dispatchEvent(new d.defaultView.Event('input'));
  control.focus(); f.view.refresh(); await new Promise(r => setTimeout(r, 130));
  assert.equal(row.querySelector('button'), control); assert.equal(d.activeElement, control); assert.equal(input.value, '下書き');
  control.click(); await until(() => f.calls.some(c => c.name === 'resident-room:delivery-wait-pane'));
  assert.deepEqual(f.calls.find(c => c.name === 'resident-room:delivery-wait-pane').args, { threadId: 'a', seq: 1, residentId: 'haru' });
  Object.assign(delivery, { state: 'delivered', waitChecked: false, noReply: { ...delivery.noReply, state: 'watching' } });
  f.view.refresh(); await until(() => !d.querySelector('.resident-room-delivery-wait'));
  assert.equal(d.activeElement.tagName, 'ARTICLE');
});

test('#796 相談ルームをしまっていても変更通知でサイドバーと折りたたみ見出しを更新する', async t => {
  const f = await fixture(t), d = f.document;
  const sidebar = d.createElement('div'), summary = d.createElement('div'); d.body.append(sidebar, summary);
  f.view.syncSidebar({ body: sidebar, summary, definitions: [{ id: 'haru', name: 'ハル' }], availability: { supported: true }, states: new Map() });
  f.view.setVisible(false); f.listing.threads[0].deliveryWaitCount = 2; f.view.refresh();
  await until(() => sidebar.textContent.includes('配達待ち 2'));
  assert.match(summary.textContent, /配達待ち 2/);
  assert.match(sidebar.querySelector('button').getAttribute('aria-label'), /5分を超える配達待ち 2 件/);
  assert.equal(sidebar.firstChild.classList.contains('needs-reply'), false);
  f.listing.threads[0].deliveryWaitCount = 0; f.view.refresh();
  await until(() => !sidebar.textContent.includes('配達待ち'));
});


test('#796 3秒の期限で最新状態を読み、すでに届いていれば配達待ちを描画・読み上げしない', async t => {
  let clock = 1000; const pending = [];
  const f = await fixture(t, { now: () => clock, setTimeout: (run, ms) => { pending.push({ run, ms }); return pending.length; }, clearTimeout() {} });
  Object.assign(f.body.deliveries[0], { at: 1000, state: 'unread', waitChecked: true, waitReason: 'waiting' });
  f.view.refresh(); await until(() => pending.some(p => p.ms === 3000));
  assert.equal(f.document.querySelector('.resident-room-delivery-wait'), null);
  f.body.deliveries[0].state = 'delivered'; clock = 4000;
  const reads = f.calls.filter(c => c.name === 'resident-room:read').length;
  pending.find(p => p.ms === 3000).run();
  await until(() => f.calls.filter(c => c.name === 'resident-room:read').length > reads);
  assert.equal(f.document.querySelector('.resident-room-delivery-wait'), null);
  assert.equal(f.announcements.some(text => text.includes('配達待ち')), false);
});
