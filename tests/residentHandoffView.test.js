'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const View = require('../renderer/residentHandoffView');
const { statusKey, subtitle, STATUS } = require('../renderer/residentSidebar');

const running = (extra = {}) => ({ id: 'one', status: 'running', liveConfirmed: true, ...extra });
const pane = { displayStatus: 'idle', backgroundWorkRunning: false };

test('表示の優先順位: 停止中 > 異常 > 復元待ちの起動中 > 引き継ぎ中 > 通常の起動中 > 入力待ち > 処理中 > 待機中', () => {
  const handoff = { phase: 'summarizing' };
  assert.equal(statusKey(running({ handoff, status: 'stopped' }), pane), 'stopped');
  assert.equal(statusKey(running({ handoff, status: 'error' }), pane), 'error');
  assert.equal(statusKey(running({ handoff, restoring: true }), pane), 'starting');
  assert.equal(statusKey(running({ handoff, liveConfirmed: false }), pane), 'handoff', '通常の起動中より引き継ぎ中を優先する');
  assert.equal(statusKey(running({ handoff }), { displayStatus: 'waiting' }), 'handoff');
  assert.equal(statusKey(running({ handoff }), { displayStatus: 'running' }), 'handoff');
  assert.equal(statusKey(running({ handoff: null }), { displayStatus: 'waiting' }), 'waiting');
  assert.equal(STATUS.handoff.label, '引き継ぎ中');
});

test('カードの 2 行目は段階ごとに替わり、失敗の知らせは待機中のままカードの失敗の行に出る', () => {
  assert.equal(subtitle('handoff', '', '', true, running({ handoff: { phase: 'summarizing' } })).text, '要点をまとめています…');
  assert.equal(subtitle('handoff', '', '', true, running({ handoff: { phase: 'switching' } })).text, '新しい会話へ切り替えています…');
  const failed = running({ handoffNotice: 'failed' });
  assert.equal(statusKey(failed, pane), 'idle');
  assert.equal(View.cardFailureText(failed), '会話を引き継げませんでした。元の会話はそのまま使えます。');
  assert.match(View.cardFailureText(running({ handoffNotice: 'failed', handoffAutoStopped: true })), /自動のやり直しは止めました。$/);
  assert.match(View.cardFailureText(running({ handoffNotice: 'halted' })), /基準を超えている/);
  assert.equal(View.cardFailureText(running({ handoffNotice: 'done' })), '');
});

test('帯の中身: 段階 2/2 だけ預ける欄が出て、失敗だけ「今すぐやり直す」が出る', () => {
  const model = state => View.bandModel(state);
  assert.equal(model(running()), null);
  assert.equal(model(running({ restoring: true, handoff: { phase: 'switching' } })), null);
  assert.deepEqual([model(running({ handoff: { phase: 'summarizing' } })).compose, model(running({ handoff: { phase: 'switching' } })).compose], [false, true]);
  const failed = model(running({ handoffNotice: 'failed' }));
  assert.deepEqual([failed.retry, failed.dismiss, failed.title], [true, true, '会話を引き継げませんでした。元の会話はそのまま使えます。']);
  assert.equal(model(running({ handoffNotice: 'cancelled' })).title, '引き継ぎを取りやめました。今の会話を続けられます。');
  assert.equal(model(running({ handoffNotice: 'done' })).retry, false);
  assert.equal(model(running({ pendingTexts: [{ id: 'a', text: '待ち' }] })).kind, 'queue', '済んだあとも、届くまでは送信待ちの文を出す');
  assert.equal(model(running({ pendingTexts: [{ id: 5, text: 'x' }, null] })), null);
});

function fakeDocument() {
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.attrs = {}; this.hidden = false; this._text = ''; this.value = ''; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; this._text = ''; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    setAttribute(name, value) { this.attrs[name] = value; }
    removeAttribute(name) { delete this.attrs[name]; }
    async click() { for (const fn of this.listeners.click || []) await fn(); }
  }
  return { createElement: tag => new El(tag) };
}

test('帯は文を textContent で入れ、HTML として解釈しない。書きかけの文は更新でも消えない', async () => {
  const document = fakeDocument();
  let draft = '';
  const added = [];
  const band = View.createBand(document, { agentId: 'one', getDraft: () => draft, setDraft: text => { draft = text; }, onRetry() {}, onDismiss() {},
    onAdd: async text => { added.push(text); return { ok: true }; }, onRemove() {} });
  band.update(running({ handoff: { phase: 'switching' }, pendingTexts: [{ id: 'a', text: '<img src=x onerror=alert(1)>' }] }));
  assert.equal(band.element.hidden, false);
  assert.equal(band.list.children[0].children[0].textContent, '<img src=x onerror=alert(1)>');
  band.textarea.value = '書きかけ';
  band.textarea.listeners.input[0]();
  band.update(running({ handoff: { phase: 'switching' } }));
  assert.equal(band.textarea.value, '書きかけ');
  assert.equal(draft, '書きかけ');
  await band.send.click();
  assert.deepEqual(added, ['書きかけ']);
  assert.equal(band.textarea.value, '');
  band.update(running());
  assert.equal(band.element.hidden, true);
});

test('預けられなかったときは、理由に合う案内を出して文を残す', async () => {
  const document = fakeDocument();
  let reason = 'full';
  const band = View.createBand(document, { agentId: 'one', getDraft: () => '', setDraft() {}, onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: false, reason }), onRemove() {} });
  band.update(running({ handoff: { phase: 'switching' } }));
  band.textarea.value = '送りたい文';
  await band.send.click();
  assert.equal(band.error.hidden, false);
  assert.match(band.error.textContent, /10 件まで/);
  assert.equal(band.textarea.value, '送りたい文');
  reason = 'not-switching';
  await band.send.click();
  assert.match(band.error.textContent, /もう終わっています/);
  band.textarea.value = '  ';
  await band.send.click();
  assert.match(band.error.textContent, /預かれません/);
});
