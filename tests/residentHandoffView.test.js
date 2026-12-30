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

test('カードの 2 行目は両段階とも同じ文で、失敗の知らせは待機中のままカードの失敗の行に出る', () => {
  for (const phase of ['summarizing', 'switching']) assert.equal(subtitle('handoff', '', running({ handoff: { phase } })).text, '要点を新しい会話へ引き継いでいます…');
  const failed = running({ handoffNotice: 'failed' });
  assert.equal(statusKey(failed, pane), 'idle');
  assert.equal(View.cardFailureText(failed), '会話を引き継げませんでした。元の会話はそのまま使えます。');
  assert.match(View.cardFailureText(running({ handoffNotice: 'failed', handoffAutoStopped: true })), /自動のやり直しは止めています。$/);
  assert.match(View.cardFailureText(running({ handoffNotice: 'halted' })), /基準を超えている/);
  assert.equal(View.cardFailureText(running({ handoffNotice: 'done' })), '');
});

test('帯は案内だけ。完了には時刻、失敗は見出しと説明に分け、3 回失敗したあとは止めたことを伝える', () => {
  const model = state => View.bandModel(state);
  assert.equal(model(running()), null);
  assert.equal(model(running({ restoring: true, handoff: { phase: 'switching' } })), null);
  assert.equal(model(running({ handoff: { phase: 'summarizing' } })).title, '新しい会話へ引き継いでいます（1/2 要点をまとめています）');
  assert.equal(model(running({ handoff: { phase: 'switching' } })).title, '新しい会話へ引き継いでいます（2/2 新しい会話を始めています）');
  const at = new Date(2026, 11, 20, 14, 32).getTime();
  assert.equal(model(running({ handoffNotice: 'done', handoffNoticeAt: at })).title, '新しい会話に切り替わりました（14:32）');
  assert.equal(model(running({ handoffNotice: 'done' })).title, '新しい会話に切り替わりました');
  const failed = model(running({ handoffNotice: 'failed' }));
  assert.deepEqual([failed.retry, failed.dismiss, failed.title, failed.text], [true, true, '会話を引き継げませんでした', '元の会話はそのまま使えます。しばらくしてから、自動でやり直します。']);
  assert.equal(model(running({ handoffNotice: 'failed', handoffAutoStopped: true })).text, '元の会話はそのまま使えます。自動のやり直しは止めています。');
  assert.equal(model(running({ handoffNotice: 'cancelled' })).title, '引き継ぎを取りやめました。今の会話を続けられます。');
  assert.equal(model(running({ handoffNotice: 'done' })).retry, false);
  assert.equal(model(running({ pendingTexts: [{ id: 'a', text: '待ち' }] })), null, '送信待ちの文は上部の帯ではなく下部の欄に出す');
});

test('下部の欄: 段階 2/2 で書く欄を出し、終わったあとは書きかけか送信待ちがあるときだけ残す', () => {
  const dock = (state, draft = false) => View.dockModel(state, draft);
  assert.equal(dock(running({ handoff: { phase: 'summarizing' } })), null);
  assert.deepEqual([dock(running({ handoff: { phase: 'switching' } })).compose, dock(running({ handoff: { phase: 'switching' } })).switching], [true, true]);
  assert.equal(dock(running()), null);
  assert.deepEqual([dock(running(), true).compose, dock(running(), true).switching], [true, false]);
  const queued = dock(running({ pendingTexts: [{ id: 'a', text: '待ち' }] }));
  assert.deepEqual([queued.compose, queued.pending.length], [false, 1]);
  assert.equal(dock(running({ pendingTexts: [{ id: 5, text: 'x' }, null] })), null);
});

test('止められた端末への入力は、文字・貼り付けだけを書く欄へ入れ、矢印・Enter は入れない', () => {
  const apply = View.applyTerminalInput;
  assert.equal(apply('ab', '\x1b[Ac\x7f\rd'), 'abd');
  assert.equal(apply('', '\x1b[200~x\ry\x1b[201~'), 'x\ny');
  assert.equal(apply('', '日本語'), '日本語');
  assert.equal(apply('', '/path/to/file.png '), '/path/to/file.png ');
  assert.equal(apply('x', '\r'), 'x');
  assert.equal(apply('x', 5), 'x');
  assert.equal(apply('', 'a'.repeat(5000)).length, 5000, '上限で黙って切らない（入りきるかは fitsDraft で確かめる）');
  assert.equal(View.fitsDraft('a'.repeat(4000)), true);
  assert.equal(View.fitsDraft('a'.repeat(4001)), false);
});

function fakeDocument() {
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.attrs = {}; this.hidden = false; this._text = ''; this.value = ''; }
    getBoundingClientRect() { return { top: 0 }; }
    set textContent(value) { this._text = String(value); this._detachAll(); this.children = []; }
    get textContent() { return this._text + this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join(''); }
    // ブラウザーと同じく、フォーカスのある要素を含む部品を取り外す・動かすと、フォーカスは失われる（activeElement が空になる）。
    _blurIfHolds(node) { if (typeof node !== 'string' && doc.activeElement && node.contains(doc.activeElement)) doc.activeElement = null; }
    _detach(node) { if (typeof node === 'string') return; this._blurIfHolds(node); if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(child => child !== node); node.parentNode = null; }
    _detachAll() { for (const child of this.children) if (typeof child !== 'string') { this._blurIfHolds(child); child.parentNode = null; } }
    get nextSibling() { const parent = this.parentNode; if (!parent) return null; const index = parent.children.indexOf(this); return parent.children[index + 1] || null; }
    append(...nodes) { for (const node of nodes) { if (typeof node !== 'string') this._detach(node); this.children.push(node); if (typeof node !== 'string') node.parentNode = this; } }
    replaceChildren(...nodes) { this._detachAll(); this.children = []; this._text = ''; this.append(...nodes); }
    insertBefore(node, ref) { this._detach(node); const index = ref ? this.children.indexOf(ref) : -1; if (index < 0) this.children.push(node); else this.children.splice(index, 0, node); node.parentNode = this; }
    removeChild(node) { this._detach(node); }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    setAttribute(name, value) { this.attrs[name] = value; }
    removeAttribute(name) { delete this.attrs[name]; }
    async click() { for (const fn of this.listeners.click || []) await fn(); }
    input(value, event) { this.value = value; this.selectionStart = this.selectionEnd = value.length; for (const fn of this.listeners.input || []) fn(event); }
    setSelectionRange(start, end, direction = 'none') { this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction; }
    /** ブラウザーの既定の動作で、選択範囲を text で置き換え、input を出す。 */
    insertByDefault(text, start, end) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.selectionStart = this.selectionEnd = start + text.length;
      for (const fn of this.listeners.input || []) fn({ isComposing: false });
    }
    /** 直接貼り付け。既定の処理を止めたかを返す（止めなければ、ブラウザーと同じく改行コードを LF にして入れ、input を出す）。 */
    paste(text, start = this.value.length, end = start) {
      this.selectionStart = start; this.selectionEnd = end;
      const event = { clipboardData: { getData: () => text }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (const fn of this.listeners.paste || []) fn(event);
      if (!event.defaultPrevented) this.insertByDefault(String(text).replace(/\r\n?/g, '\n'), start, end);
      return event.defaultPrevented;
    }
    /** 打鍵（beforeinput で止められなければ、既定の動作で入れる）。止めたかを返す。 */
    type(text, start = this.value.length, end = start) {
      this.selectionStart = start; this.selectionEnd = end;
      const event = { inputType: 'insertText', data: text, isComposing: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (const fn of this.listeners.beforeinput || []) fn(event);
      if (!event.defaultPrevented) this.insertByDefault(text, start, end);
      return event.defaultPrevented;
    }
    fire(name, event) { for (const fn of this.listeners[name] || []) fn(event); }
    contains(node) { return node === this || this.children.some(child => typeof child !== 'string' && child.contains(node)); }
  }
  const doc = { createElement: tag => { const el = new El(tag); el.focus = () => { if (['button', 'textarea'].includes(tag) || 'tabindex' in el.attrs) doc.activeElement = el; }; return el; }, activeElement: null };
  return doc;
}
function makeBand(overrides = {}) {
  const calls = { add: [], now: [], removed: [] };
  const store = View.createDraftStore();
  const draft = () => store.text;
  const band = View.createBand(fakeDocument(), { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {},
    onAdd: async text => { calls.add.push(text); return { ok: true }; }, onSendNow: async text => { calls.now.push(text); return { ok: true }; },
    onRemove: id => calls.removed.push(id), ...overrides });
  return { band, calls, draft, store };
}
const switching = extra => running({ handoff: { phase: 'switching' }, ...extra });

test('下部の欄は文を textContent で入れ、書きかけは更新でも消えない。段階 2/2 は「済んだら送る」で預ける', async () => {
  const { band, calls, draft } = makeBand();
  band.update(switching({ pendingTexts: [{ id: 'a', text: '<img src=x onerror=alert(1)>' }] }));
  assert.equal(band.dock.hidden, false);
  assert.equal(band.queue.children[0].children[1].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(band.send.textContent, '済んだら送る');
  band.textarea.input('書きかけ');
  band.update(switching());
  assert.equal(band.textarea.value, '書きかけ');
  assert.equal(draft(), '書きかけ');
  await band.send.click();
  assert.deepEqual(calls.add, ['書きかけ']);
  assert.equal(band.textarea.value, '');
  band.update(running());
  assert.equal(band.dock.hidden, true);
  assert.equal(band.element.hidden, true);
});

test('段階 2/2 が終わったとき、書きかけがあれば欄を残してボタンを「送る」にし、自動では送らない', async () => {
  const { band, calls } = makeBand();
  band.update(switching());
  band.appendInput('打った文字');
  assert.equal(band.textarea.value, '打った文字');
  band.update(running({ handoffNotice: 'done' }));
  assert.equal(band.dock.hidden, false);
  assert.equal(band.send.textContent, '送る');
  assert.deepEqual(calls.now.concat(calls.add), [], '自動では送らない');
  await band.send.click();
  assert.deepEqual(calls.now, ['打った文字']);
  assert.equal(band.dock.hidden, true);
});

test('段階 2/2 に入った・出たときの知らせ（フォーカスの移し方は呼び出し側が決める）', () => {
  const log = [];
  const doc = fakeDocument();
  const store = View.createDraftStore();
  const band = View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {}, onReturnFocus: () => log.push('leave') });
  const hooks = { onEnterSwitching: () => log.push('enter') };
  band.update(running(), hooks);
  band.update(switching(), hooks);
  doc.activeElement = band.textarea; // 欄がフォーカスを持っている
  band.update(switching(), hooks);
  band.update(running({ handoffNotice: 'done' }), hooks);
  band.update(running(), hooks);
  assert.deepEqual(log, ['enter', 'leave']);
});

test('預けられなかったときは、理由に合う案内を出して文を残す', async () => {
  let reason = 'full';
  const { band } = makeBand({ onAdd: async () => ({ ok: false, reason }) });
  band.update(switching());
  band.textarea.input('送りたい文');
  await band.send.click();
  assert.equal(band.error.hidden, false);
  assert.match(band.error.textContent, /10 件まで/);
  assert.equal(band.textarea.value, '送りたい文');
  reason = 'not-switching';
  await band.send.click();
  assert.match(band.error.textContent, /もう終わっています/);
  band.textarea.input('  ');
  await band.send.click();
  assert.match(band.error.textContent, /預かれません/);
});

test('送る・預ける: 返事を待つ間の連打は受け付けず、受理された文だけを消し、後から足した文字と受理されなかった文は残す', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { band, calls } = makeBand({ onAdd: async text => { calls.add.push(text); await gate; return { ok: true }; } });
  band.update(switching());
  band.textarea.input('最初の文');
  const first = band.send.click();
  const second = band.send.click(); // 二重の送信
  band.textarea.input('最初の文\n続きに足した文');
  release();
  await first; await second;
  assert.deepEqual(calls.add, ['最初の文'], '同じ操作の再入は拒否する');
  assert.equal(band.textarea.value, '最初の文\n続きに足した文', '送信のあとに変更があれば、文字列の前方一致で一部だけを消さず、そのまま残す');
  const rejected = makeBand({ onSendNow: async () => ({ ok: false, reason: 'unconfirmed' }) });
  rejected.band.update(running({ handoffNotice: 'done' }));
  rejected.band.textarea.input('届かなかった文');
  await rejected.band.send.click();
  assert.equal(rejected.band.textarea.value, '届かなかった文');
  assert.match(rejected.band.error.textContent, /届いたか確認できませんでした/);
  const changed = makeBand({ onAdd: async () => { return { ok: true }; } });
  changed.band.update(switching());
  changed.band.textarea.input('書いた文');
  const pending = changed.band.send.click();
  changed.band.textarea.input('全く別の文に書き換えた');
  await pending;
  assert.equal(changed.band.textarea.value, '全く別の文に書き換えた', '書き換えた文は消さない');
});

test('引き継ぎが止まった帯は、操作する場所を文に入れ、設定を開くボタンを付ける。失敗・完了の文は文節で折り返せる', () => {
  const halted = View.bandModel(running({ handoffNotice: 'halted' }));
  assert.match(halted.text, /「設定」タブの「常駐エージェント（β）」/);
  assert.match(halted.text, /「常駐エージェント（β）」見出しの歯車/);
  assert.equal(halted.settings, true);
  let opened = 0;
  const { band } = makeBand({ onOpenSettings: () => { opened += 1; } });
  band.update(running({ handoffNotice: 'halted' }));
  assert.equal(band.settings.hidden, false);
  band.settings.click();
  assert.equal(opened, 1);
  band.update(running({ handoffNotice: 'failed' }));
  assert.equal(band.settings.hidden, true, '設定を開くのは止めた帯だけ');
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/style.css'), 'utf8');
  const block = selector => css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));
  for (const selector of ['.resident-handoff-title,\n.resident-handoff-text,\n.resident-handoff-queue-note,\n.resident-handoff-error {', '.resident-card-failure {']) {
    assert.match(block(selector), /overflow-wrap: break-word/);
    assert.match(block(selector), /word-break: auto-phrase/);
    assert.doesNotMatch(block(selector), /overflow-wrap: anywhere/);
  }
});

test('預かった入力があるときは、書く欄が無くても帯の対象になり、確認できない文には別の見出しを付ける', () => {
  assert.equal(View.info(running({ hasHeldInput: true })).held, true);
  assert.notEqual(View.dockModel(running({ pendingTexts: [{ id: 'a', text: 'x', state: 'unknown' }] }), false), null);
  const { band } = makeBand();
  band.update(running({ pendingTexts: [{ id: 'a', text: 'x', state: 'unknown' }] }));
  assert.equal(band.queue.children[0].children[0].textContent, '届いたか確認できません');
});

test('U9: 届いたか確認できない文があるときだけ、一覧の近くに「会話を見て…自動では送り直しません」を 1 行出す。取り消すボタンの読み上げも合わせる', () => {
  const note = '会話を見て、届いていなければ欄に書き直してください。自動では送り直しません。';
  assert.equal(View.TEXT.queueUnknownNote, note);
  const { band } = makeBand();
  band.update(running({ pendingTexts: [{ id: 'a', text: '待つ文', state: 'queued' }] }));
  assert.equal(band.queueNote.hidden, true, '確認できない文が無ければ出さない');
  band.update(running({ pendingTexts: [{ id: 'a', text: '待つ文', state: 'queued' }, { id: 'b', text: '確認できない文', state: 'unknown' }] }));
  assert.equal(band.queueNote.hidden, false);
  assert.equal(band.queueNote.textContent, note);
  assert.equal(band.dock.children.indexOf(band.queueNote), band.dock.children.indexOf(band.queue) + 1, '一覧の直後に置く');
  assert.match(band.queue.children[1].children[2].attrs['aria-label'], /^届いたか確認できない文を取り消す/);
  assert.match(band.queue.children[0].children[2].attrs['aria-label'], /^送信待ちの文を取り消す/);
});

test('U12・依頼が入力欄に残っているか確認できないときの帯は、確かめる行動を書き、出口を「今すぐやり直す」に一本化する（「閉じる」を出さない）', () => {
  const model = View.bandModel(running({ handoffNotice: 'request-unconfirmed' }));
  assert.equal(model.kind, 'unconfirmed');
  assert.match(model.title, /入力欄に残っているか確認できません/);
  assert.match(model.text, /入力欄を確かめて/);
  assert.equal(model.retry, true);
  assert.equal(model.dismiss, false, '閉じても自動の引き継ぎは再開しないが、出口は 1 つにする');
  assert.match(model.text, /今すぐやり直す/);
  assert.equal(View.info(running({ handoffNotice: 'request-unconfirmed' })).notice, 'request-unconfirmed');
});

// ---- 3 回目の指摘 ----
// 下書きの共有の入れ物（createDraftStore）があるときはそれを、無い版（23cdc8a）では従来の getDraft / setDraft を使う（旧コードで失敗を確かめるため、同じ書き方で両方に通す）。
function sharedBands() {
  let legacy = '';
  const store = typeof View.createDraftStore === 'function' ? View.createDraftStore() : null;
  const calls = { add: [] };
  const gate = {};
  const handlers = { agentId: 'one', retryMinimumMs: 0, getDraft: () => legacy, setDraft: text => { legacy = text; }, ...(store ? { draft: store } : {}), onRetry() {}, onDismiss() {},
    onAdd: text => { calls.add.push(text); return new Promise(resolve => { gate.release = () => resolve({ ok: true }); }); }, onSendNow: async () => ({ ok: true }), onRemove() {} };
  const document = fakeDocument();
  return { make: () => View.createBand(document, handlers), shared: () => (store ? store.text : legacy), calls, gate };
}

test('A7: 送信を待つ間にペインをしまって開き直し（欄が作り直される）、新しい欄を編集しても、古い欄の成功応答がその編集を消さない', async () => {
  const { make, shared, calls, gate } = sharedBands();
  const first = make();
  first.update(switching());
  first.textarea.input('最初の文');
  const sending = first.send.click(); // 応答を待つ
  const second = make(); // ペインをしまって開き直した
  second.update(switching());
  assert.equal(second.textarea.value, '最初の文', '共有の下書きから欄を作る');
  second.textarea.input('最初の文 と、新しく足した文');
  gate.release();
  await sending;
  assert.deepEqual(calls.add, ['最初の文']);
  assert.equal(shared(), '最初の文 と、新しく足した文', '書き換えたあとの下書きは、古い応答では空にならない');
  assert.equal(second.textarea.value, '最初の文 と、新しく足した文');
  second.update(switching());
  assert.equal(second.textarea.value, '最初の文 と、新しく足した文', '次の描き直しでも消えない');
});

test('A7: 送信のあとに編集が無ければ、作り直された欄も含めて空になる', async () => {
  const { make, shared, gate } = sharedBands();
  const first = make();
  first.update(switching());
  first.textarea.input('送る文');
  const sending = first.send.click();
  const second = make();
  second.update(switching());
  gate.release();
  await sending;
  assert.equal(shared(), '');
  assert.equal(second.textarea.value, '', '作り直された欄にも反映する');
});

test('U12: 「今すぐやり直す」を確かめられず断られたときは、案内と操作を残し、理由を知らせる', async () => {
  const results = [{ ok: false, reason: 'input-not-empty' }, { ok: false, reason: 'unconfirmed' }, { ok: true }];
  const { band } = makeBand({ onRetry: async () => results.shift() });
  band.update(running({ handoffNotice: 'request-unconfirmed' }));
  assert.equal(band.dismiss.hidden, true, '閉じるは出さない');
  assert.equal(band.retry.hidden, false);
  await band.retry.click();
  assert.equal(band.retryNote.hidden, false);
  assert.match(band.retryNote.textContent, /まだ文字があります/);
  assert.equal(band.element.hidden, false, '案内を残す');
  await band.retry.click();
  assert.match(band.retryNote.textContent, /確かめられませんでした/);
  await band.retry.click();
  assert.equal(band.retryNote.hidden, true);
});

test('U14: 「今すぐやり直す」を断られた理由が上の 2 つ以外（保存できない・使えない・応答なし・例外）でも、汎用の文を出し、何も起きないように見せない', async () => {
  const generic = /今は始められません。少し待ってから、もう一度「今すぐやり直す」を押してください。/;
  const results = [{ ok: false, reason: 'save-failed' }, { ok: false, reason: 'unavailable' }, { ok: false, reason: 'something-new' }, { ok: false }, undefined, true, { ok: true }];
  const { band } = makeBand({ onRetry: async () => results.shift() });
  band.update(running({ handoffNotice: 'request-unconfirmed' }));
  for (let i = 0; i < 5; i += 1) {
    await band.retry.click();
    assert.equal(band.retryNote.hidden, false, `${i} 回目`);
    assert.match(band.retryNote.textContent, i === 0 ? /状態を保存できなかった/ : generic);
  }
  await band.retry.click();
  assert.match(band.retryNote.textContent, generic, 'ok が true 以外の形でも理由を示す');
  await band.retry.click();
  assert.equal(band.retryNote.hidden, true, '始められたら出さない');
  const thrown = makeBand({ onRetry: async () => { throw new Error('ipc'); } });
  thrown.band.update(running({ handoffNotice: 'request-unconfirmed' }));
  await thrown.band.retry.click();
  assert.match(thrown.band.retryNote.textContent, generic, '呼び出しが例外でも示す');
});

test('U14（続き）: 理由の文は、同じ帯のまま状態の通知が届いても消えず、帯の種類が変わったとき・やり直しに成功したとき・帯を閉じたときに消える（「引き継げませんでした」の帯でも）', async () => {
  const results = [{ ok: false, reason: 'save-failed' }, { ok: true }, { ok: false, reason: 'unconfirmed' }];
  const { band } = makeBand({ onRetry: async () => results.shift() });
  const failed = () => running({ handoffNotice: 'failed' });
  band.update(failed());
  await band.retry.click();
  assert.equal(band.retryNote.hidden, false);
  const sentence = band.retryNote.textContent;
  band.update(failed());
  band.update({ ...failed(), pendingTexts: [] });
  assert.equal(band.retryNote.hidden, false, '同じ帯のまま通知が届いても消さない');
  assert.equal(band.retryNote.textContent, sentence);
  band.update(running({ handoffNotice: 'request-unconfirmed' }));
  assert.equal(band.retryNote.hidden, true, '帯の種類が変わったら消す');
  band.update(failed());
  await band.retry.click(); // ok
  assert.equal(band.retryNote.hidden, true, 'やり直しが始まったら消す');
  band.update(failed());
  await band.retry.click();
  assert.equal(band.retryNote.hidden, false);
  band.update(running());
  assert.equal(band.retryNote.hidden, true, '帯を閉じたら消す');
  band.update(failed());
  assert.equal(band.retryNote.hidden, true, '閉じたあとに同じ帯が出ても、前の理由は出さない');
});

test('上限を超えて預かれなかった入力（本体の拒否の連番）は、欄の近くに知らせを出す。本体の拒否も欄の拒否も、同じ仕組み（共有の入れ物）で、次の入力か 2/2 から抜けるまで残る', async () => {
  const sentence = /入力が長すぎるため、一部を預かれませんでした。引き継ぎが済んでから、もう一度入力してください。/;
  const { band, store } = makeBand();
  band.update(switching({ heldInputRejections: 0 })); // 最初に見た連番は基準
  assert.equal(band.overflowNote.hidden, true);
  band.update(switching({ heldInputRejections: 1 }));
  assert.equal(band.overflowNote.hidden, false);
  assert.match(band.overflowNote.textContent, sentence);
  assert.equal(band.dock.hidden, false);
  band.update(switching({ heldInputRejections: 1 }));
  assert.equal(band.overflowNote.hidden, false, '同じ連番を取り込み直さない・描き直しで消えない');
  const serial = store.noticeSerial;
  band.update(switching({ heldInputRejections: 1 }));
  assert.equal(store.noticeSerial, serial, '同じ連番は 1 回だけ取り込む');
  band.textarea.input('甲'); // 段階 2/2 でも、収まる編集で下ろす（欄の拒否と同じ）
  assert.equal(band.overflowNote.hidden, true);
  band.update(switching({ heldInputRejections: 2 }));
  assert.equal(band.overflowNote.hidden, false);
  band.update(running({ handoffNotice: 'done', heldInputRejections: 2 }));
  assert.equal(band.overflowNote.hidden, true, '2/2 から抜けたら消える');
  // 引き継ぎが済んだあとの拒否は、送信の予約の解除などでは消えず、次の入力まで出る
  band.update(running({ handoffNotice: 'done', heldInputRejections: 3 }));
  assert.equal(band.overflowNote.hidden, false);
  assert.equal(band.dock.hidden, false);
  band.update(running({ handoffNotice: 'done', heldInputRejections: 3 }));
  assert.equal(band.overflowNote.hidden, false, '状態が変わらなくても消えない');
  store.setText(''); // 書きかけは無い
  assert.equal(band.dock.hidden, false, '知らせだけで枠が出ている');
  store.acknowledgeInput('key');
  assert.equal(band.overflowNote.hidden, true);
  assert.equal(band.dock.hidden, true);
});

test('本体の拒否の連番: 画面の読み直し（新しい共有の入れ物）で、古い連番を新しい拒否と取り違えない。連番が戻ったら基準を取り直す', () => {
  const doc = fakeDocument();
  const fresh = () => { const store = View.createDraftStore(); return { store, band: View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} }) }; };
  const first = fresh();
  first.band.update(switching({ heldInputRejections: 7 })); // 読み直したあとの最初の状態は、古い拒否
  assert.equal(first.store.tooLong, false);
  first.band.update(switching({ heldInputRejections: 8 }));
  assert.equal(first.store.tooLong, true);
  first.store.acknowledgeInput('edit');
  first.band.update(switching({ heldInputRejections: 0 })); // 本体が作り直され、連番が戻った
  assert.equal(first.store.tooLong, false);
  first.band.update(switching({ heldInputRejections: 1 }));
  assert.equal(first.store.tooLong, true);
});

test('A22: 「今すぐやり直す」の理由と実行中は、共有の入れ物に持ち、帯が作り直されても同じ通知なら復元され、種類が変わる・成功する・閉じると消える', async () => {
  const store = View.createDraftStore();
  const results = [{ ok: false, reason: 'save-failed' }, { ok: true }];
  const make = () => View.createBand(fakeDocument(), { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry: async () => results.shift(), onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
  const first = make();
  first.update(running({ handoffNotice: 'failed' }));
  await first.retry.click();
  const sentence = first.retryNote.textContent;
  assert.equal(first.retryNote.hidden, false);
  const second = make(); // 画面の再構築で帯が作り直される
  second.update(running({ handoffNotice: 'failed' }));
  assert.equal(second.retryNote.hidden, false, '作り直された帯にも理由を出す');
  assert.equal(second.retryNote.textContent, sentence);
  second.update(running({ handoffNotice: 'request-unconfirmed' }));
  assert.equal(second.retryNote.hidden, true, '帯の種類が変わったら消す');
  const third = make();
  third.update(running({ handoffNotice: 'request-unconfirmed' }));
  assert.equal(third.retryNote.hidden, true, '消えたものは、作り直しても戻らない');
});

test('A22: 実行中の印も共有する（作り直した帯でも二重に押せない）', async () => {
  const store = View.createDraftStore();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const make = () => View.createBand(fakeDocument(), { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry: async () => { calls += 1; await gate; return { ok: true }; }, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
  const first = make();
  first.update(running({ handoffNotice: 'failed' }));
  const pressing = first.retry.click();
  assert.equal(store.retrying, true);
  const second = make();
  second.update(running({ handoffNotice: 'failed' }));
  await second.retry.click();
  assert.equal(calls, 1, '作り直した帯からは、実行中の再押下を受けない');
  release();
  await pressing;
  assert.equal(store.retrying, false);
});

const NOTICE = /入力が長すぎるため、一部を預かれませんでした。引き継ぎが済んでから、もう一度入力してください。/;

test('A31・決定 2: 端末からの入力は、足したあとの全文が収まるときだけ入れる。収まらないときは、その 1 回をまるごと預からず知らせ、欄の文はそのまま残す（待たせない）', () => {
  const { band, store } = makeBand();
  band.update(switching());
  store.setText('あ'.repeat(3990));
  band.appendInput('い'.repeat(20)); // 合計 4010: 入りきらない
  assert.equal(store.text, 'あ'.repeat(3990), '欄の文は残り、一部も入れない');
  assert.equal(band.overflowNote.hidden, false, '預からなかった知らせを出す');
  assert.match(band.overflowNote.textContent, NOTICE);
  store.setText(''); // 欄を空けても、預からなかった入力は戻って来ない（待たせていない）
  assert.equal(store.text, '');
  band.appendInput('う'); // そのあとの短い入力は、これまでどおり入る
  assert.equal(store.text, 'う');
  assert.equal(band.overflowNote.hidden, false, '知らせは、引き継ぎが続く間残る');
  for (const key of ['backlog', 'overflow', 'holds', 'flushBacklog']) assert.equal(key in store, false, `待たせる仕組み（${key}）は持たない`);
  assert.equal('waitingNote' in band, false, '待たせている知らせは持たない');
  band.update(running());
  assert.equal(store.tooLong, false, '引き継ぎが済んだら下ろす');
  assert.equal(band.overflowNote.hidden, true);
});

test('A31: 欄が空でも収まらない入力は預からない（知らせの文は 1 種類だけ）', () => {
  const { band, store } = makeBand();
  band.update(switching());
  assert.equal(store.addInput('x'.repeat(4001)), 'too-long');
  assert.equal(store.text, '');
  assert.equal(store.tooLong, true);
  band.appendInput('\x1b[200~' + 'y'.repeat(4001) + '\x1b[201~');
  assert.match(band.overflowNote.textContent, NOTICE);
  assert.deepEqual(Object.keys(View.TEXT).filter(key => /TooLong|heldOverflow/.test(key)), ['heldOverflow'], '知らせの文は 1 種類');
});

test('A26: 貼り付けの文字数は、改行コードを LF にそろえた全文で数える（連続する改行を縮めない）。4,000 文字は入り、4,001 文字は預からない（直接・端末の両方）', () => {
  const body = n => 'a'.repeat(n - 3) + '\n\n\n'; // 連続する改行を含む n 文字
  for (const crlf of [false, true]) {
    const text = n => (crlf ? body(n).replace(/\n/g, '\r\n') : body(n));
    const direct = makeBand();
    direct.band.update(switching());
    assert.equal(direct.band.textarea.paste(text(4000)), false);
    assert.equal(View.countChars(direct.store.text), 4000, `直接 4,000 文字（改行 ${crlf ? 'CRLF' : 'LF'}）は入る`);
    assert.equal(direct.store.text.endsWith('\n\n\n'), true, '連続する改行を縮めない');
    const over = makeBand();
    over.band.update(switching());
    assert.equal(over.band.textarea.paste(text(4001)), true);
    assert.equal(over.store.text, '', `直接 4,001 文字（改行 ${crlf ? 'CRLF' : 'LF'}）は預からない`);
    assert.equal(over.band.overflowNote.hidden, false);
    const terminal = makeBand();
    terminal.band.update(switching());
    terminal.band.appendInput(`\x1b[200~${text(4000)}\x1b[201~`);
    assert.equal(View.countChars(terminal.store.text), 4000, `端末 4,000 文字（${crlf ? 'CRLF' : 'LF'}）は入る`);
    assert.equal(terminal.store.text.endsWith('\n\n\n'), true);
    const terminalOver = makeBand();
    terminalOver.band.update(switching());
    terminalOver.band.appendInput(`\x1b[200~${text(4001)}\x1b[201~`);
    assert.equal(terminalOver.store.text, '', `端末 4,001 文字（${crlf ? 'CRLF' : 'LF'}）は預からない`);
    assert.equal(terminalOver.band.overflowNote.hidden, false);
  }
  // 端末の貼り付けでは、タブと改行以外の制御文字を除いたあとの全文を数える。
  assert.equal(View.applyTerminalInput('', '\x1b[200~a\x01\x1b[Ab\tc\r\nd\x1b[201~'), 'a[Ab\tc\nd', '制御列は解釈せず、危険な制御文字だけ除く');
});

test('A29: 収まる貼り付けはブラウザーの既定の動作に任せ（取り消し・やり直しが効く）、止めるのは預からないときだけ。打鍵の超過は入る前に止める', () => {
  const { band, store } = makeBand();
  band.update(switching());
  band.textarea.input('あ'.repeat(3000));
  assert.equal(band.textarea.paste('い'.repeat(500), 0, 10), false, '収まる貼り付けは止めない');
  assert.equal(store.text, 'い'.repeat(500) + 'あ'.repeat(2990), '選択範囲を置き換える');
  assert.equal(band.textarea.paste('う'.repeat(2000), 0, 0), true, '収まらない貼り付けだけ止める');
  assert.equal(store.text.length, 3490, '欄の文はそのまま残る');
  assert.equal(band.overflowNote.hidden, false);
  // 打鍵: 超えるときは beforeinput で止める（入れてから戻さない）。
  band.update(switching());
  store.setText('え'.repeat(4000));
  band.textarea.value = store.text;
  assert.equal(band.textarea.type('お'), true, '超える打鍵は、入る前に止める');
  assert.equal(band.textarea.value, 'え'.repeat(4000), '欄の値を書き換えていない');
  assert.equal(band.textarea.type('お', 0, 1), false, '選択範囲を置き換えて収まる打鍵は通す');
  assert.equal(store.text.startsWith('お'), true);
});

test('A29: 収まる貼り付け・打鍵では、こちらから欄の値を書き込み直さない（ブラウザーの取り消しの履歴を壊さない）', () => {
  const { band } = makeBand();
  band.update(switching());
  let current = '';
  let writes = 0;
  Object.defineProperty(band.textarea, 'value', { get: () => current, set: next => { writes += 1; current = next; }, configurable: true });
  const browserInserts = text => { current += text; band.textarea.selectionStart = band.textarea.selectionEnd = current.length; for (const fn of band.textarea.listeners.input) fn({ isComposing: false }); };
  browserInserts('前'); // ブラウザーが入れた（取り消しの履歴に載る）
  const event = { clipboardData: { getData: () => '貼る' }, preventDefault() { throw new Error('止めてはいけない'); } };
  for (const fn of band.textarea.listeners.paste) fn(event);
  browserInserts('貼る');
  band.update(switching());
  assert.equal(writes, 0, '値を書き込み直していない');
});

test('A30: 日本語の変換中は、状態の通知や共有の入れ物の更新で、欄の値と選択範囲を書き換えない。端末からの入力は、確定のあとに入る', () => {
  const { band, store } = makeBand();
  band.update(switching());
  band.textarea.input('前');
  band.textarea.fire('compositionstart');
  band.textarea.value = '前にほん'; // 変換中の未確定の文字
  band.textarea.selectionStart = band.textarea.selectionEnd = 4;
  band.textarea.input('前にほん', { isComposing: true });
  band.update(switching({ pendingTexts: [{ id: 'a', text: '待ち' }] }));
  band.update(switching({ heldInputRejections: 1 }));
  store.setText('別の欄が変えた文');
  assert.equal(band.textarea.value, '前にほん', '変換中の値を書き換えない');
  assert.equal(band.textarea.selectionStart, 4, '選択範囲も書き換えない');
  band.appendInput('端末の文字'); // 変換中に届いた
  assert.equal(band.textarea.value, '前にほん');
  assert.equal(store.text, '別の欄が変えた文', '変換中は、共有の入れ物にも入れない');
  band.textarea.value = '前に本';
  band.textarea.fire('compositionend');
  assert.equal(band.textarea.value, '前に本端末の文字', '確定のあとに、確定した文のあとへ入れる');
  assert.equal(store.text, '前に本端末の文字');
});

test('A30: 変換中に引き継ぎが終わって欄を出す条件が無くなっても、変換中の文字を失わない（確定のあとに欄を片付ける）', () => {
  const { band, store } = makeBand();
  band.update(switching());
  band.textarea.fire('compositionstart');
  band.textarea.value = 'にほ';
  band.textarea.input('にほ', { isComposing: true });
  band.update(running({ handoffNotice: 'done' })); // 完了。欄の書きかけは、まだ共有の入れ物に無い
  assert.equal(band.dock.hidden, false, '変換中は、欄を畳まない');
  assert.equal(band.textarea.value, 'にほ');
  band.update(running({ handoffNotice: 'failed' }));
  assert.equal(band.dock.hidden, false);
  assert.equal(band.hasDraft(), true, '変換中は書きかけとして扱う');
  band.textarea.value = '日本';
  band.textarea.fire('compositionend');
  assert.equal(store.text, '日本', '確定した文字は残る');
  assert.equal(band.dock.hidden, false);
});

test('A33: 端末への貼り付け（種別つき）は、ブラケット付き貼り付けモードの有無によらず、複数行の文が改行つきで欄に届く。単独の Enter は入れない', () => {
  const lines = '一行目\r二行目\r三行目'; // xterm が改行を CR にして渡す形
  const enabled = makeBand();
  enabled.band.update(switching());
  enabled.band.appendInput(`\x1b[200~${lines}\x1b[201~`); // モードが有効: 開始印・終了印つき
  const disabled = makeBand();
  disabled.band.update(switching());
  disabled.band.appendInput(`\x1b[200~${lines}\x1b[201~`); // モードが無効でも、本体が印を付けて渡す（steps の holdInput の paste 指定）
  assert.equal(enabled.store.text, '一行目\n二行目\n三行目');
  assert.equal(disabled.store.text, enabled.store.text);
  enabled.band.appendInput('\r');
  assert.equal(enabled.store.text, '一行目\n二行目\n三行目', '単独の Enter は今の規則のまま入れない');
});

test('A22（6 回目）: 描き直し（update）で共有の入れ物を書き換えない。作り直した帯の destroy() のあと、古い帯は通知の購読を外れ、遅れて届いた結果は、今の通知の種類と違えば捨てる', async () => {
  const store = View.createDraftStore();
  let finish;
  const late = new Promise(resolve => { finish = resolve; });
  const old = View.createBand(fakeDocument(), { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry: () => late, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
  old.update(running({ handoffNotice: 'failed' }));
  const pressing = old.retry.click();
  old.update(running({ handoffNotice: 'request-unconfirmed' })); // 通知の種類が変わった
  assert.equal(store.noticeKind, 'unconfirmed', '通知の種類は、共有の入れ物が覚える');
  finish({ ok: false, reason: 'save-failed' });
  await pressing;
  assert.equal(store.retryNote, '', '別の通知になったあとに届いた結果は、今の帯に出さない');
  assert.equal(typeof old.destroy, 'function');
  const notesBefore = old.retryNote.textContent;
  old.destroy();
  store.setRetryNote('別の帯の理由', store.noticeKind); // 共有の入れ物が変わっても、破棄した帯は描き直されない
  assert.equal(old.retryNote.textContent, notesBefore, '破棄した帯は、購読を外れて描き直されない');
});

test('A26: 文字数は送信側と同じ数え方（コードポイント）。絵文字 2,001 個は、画面でも長すぎる。2,000 個は入る', () => {
  const { band, store } = makeBand();
  band.update(switching());
  const emoji = String.fromCodePoint(0x1F600);
  assert.equal(View.countChars(emoji.repeat(2000)), 2000);
  assert.equal(View.fitsDraft(emoji.repeat(4000)), true);
  assert.equal(View.fitsDraft(emoji.repeat(4001)), false);
  band.textarea.paste(emoji.repeat(4000));
  assert.equal(View.countChars(store.text), 4000, '送信側で通る長さは、画面でも入る');
  const { normalizeDeliveryText } = require('../utils/paneSend');
  assert.equal(normalizeDeliveryText(store.text).ok, true);
  assert.equal(normalizeDeliveryText(emoji.repeat(4001)).ok, false);
});

test('U19: 「引き継ぎが済んでから、」を 1 つのかたまりにして、語の途中で改行されないようにする', () => {
  const { band } = makeBand();
  band.update(switching({ heldInputRejections: 0 }));
  band.update(switching({ heldInputRejections: 1 }));
  const chunk = band.overflowNote.children.find(child => typeof child !== 'string');
  assert.equal(chunk.textContent, '引き継ぎが済んでから、');
  assert.equal(chunk.className, 'resident-handoff-stage');
});

// ---- 9 回目の指摘（A35・A36）と同じ根: 「変換中」の状態の持ち主は、共有の入れ物（定義 ID ごと）の 1 か所 ----
test('A35・A36 と同じ根: 変換の終わり方 × 変換中に起きること × IPC の返事の時機 × 下書きの有無で、入力が一度だけ残り、下書きが消えず、変換中の印が残らず、欄が閉じたら端末へフォーカスが戻る', () => {
  const endings = ['commit', 'cancel', 'destroyed', 'blur'];
  const events = ['terminal', 'rebuild', 'complete', 'fail', 'stop', 'otherAgent'];
  let combinations = 0;
  for (const ending of endings) for (const event of events) for (const ipc of event === 'terminal' || event === 'rebuild' ? ['before', 'after'] : ['-']) for (const draftText of ['', '下書き']) {
    combinations += 1;
    const label = `${ending}/${event}/${ipc}/${draftText ? '下書きあり' : '下書き空'}`;
    const doc = fakeDocument();
    const store = View.createDraftStore();
    const other = View.createDraftStore();
    let returned = 0;
    const make = () => View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {}, onReturnFocus: () => { returned += 1; } });
    let band = make();
    const first = band;
    band.update(switching());
    if (draftText) first.textarea.input(draftText);
    doc.activeElement = first.textarea;
    first.textarea.fire('compositionstart');
    first.textarea.value = draftText + 'にほ';
    first.textarea.input(draftText + 'にほ', { isComposing: true });
    assert.equal(store.isComposing(), true, label);
    const arrive = () => store.holdInput('T'); // app.js の IPC の返事は、いまの欄ではなく共有の入れ物へ渡す
    let destroyedByEvent = false;
    if (event === 'terminal' && ipc === 'before') arrive();
    if (event === 'terminal' && ipc === 'after') arrive();
    if (event === 'rebuild') {
      if (ipc === 'before') arrive();
      first.destroy();
      destroyedByEvent = true;
      band = make();
      band.update(switching());
      if (ipc === 'after') arrive();
    }
    if (event === 'complete') band.update(running({ handoffNotice: 'done' }));
    if (event === 'fail') band.update(running({ handoffNotice: 'failed' }));
    if (event === 'stop') band.update(null);
    if (event === 'otherAgent') other.holdInput('他');
    assert.equal(first.textarea.value, destroyedByEvent ? draftText + 'にほ' : draftText + 'にほ', `${label}: 変換中の欄の値を書き換えない`);
    // 変換の終わり
    if (!destroyedByEvent) {
      if (ending === 'commit') { first.textarea.value = draftText + '日本'; first.textarea.fire('compositionend'); }
      if (ending === 'cancel') { first.textarea.value = draftText; first.textarea.fire('compositionend'); }
      if (ending === 'destroyed') first.destroy();
      if (ending === 'blur') { doc.activeElement = null; first.textarea.fire('blur'); }
    } else {
      first.textarea.fire('compositionend'); // 破棄された欄に、遅れて終わりの通知が来ても、何も起きない
    }
    // 検査
    assert.equal(store.isComposing(), false, `${label}: 変換中の印が残らない`);
    assert.deepEqual(store.deferred, [], `${label}: 保留した入力が残らない`);
    const wantsInput = event === 'terminal' || (event === 'rebuild' && ipc !== '-');
    assert.equal(store.text.split('T').length - 1, wantsInput ? 1 : 0, `${label}: 端末からの入力は一度だけ残る（${store.text}）`);
    assert.equal(store.text.startsWith(draftText), true, `${label}: 下書きが消えない`);
    const destroyedWhileComposing = destroyedByEvent || ending === 'destroyed';
    if (destroyedWhileComposing && (event === 'rebuild' || event === 'terminal' || ending === 'destroyed')) assert.equal(store.text.startsWith(draftText + 'にほ'), true, `${label}: 破棄されたとき、変換中の文字が下書きに残る（${store.text}）`);
    if (!destroyedByEvent && ending === 'commit') assert.equal(store.text.includes('日本'), true, `${label}: 確定した文字が残る`);
    assert.equal(other.text, event === 'otherAgent' ? '他' : '', `${label}: 別のエージェントの入れ物とは混ざらない`);
    const closes = !destroyedByEvent && ending === 'cancel' && !draftText && ['complete', 'fail', 'stop'].includes(event);
    assert.equal(returned, closes ? 1 : 0, `${label}: 欄が閉じたときだけ、端末へフォーカスを戻す`);
    if (closes) assert.equal(first.dock.hidden, true, `${label}: 欄が閉じる`);
  }
  assert.equal(combinations, 4 * (2 * 2 * 2 + 4 * 2), '組み合わせの件数');
});

// ---- 10 回目の指摘（A38・A39・A40）: 欄の状態を持つ場所と、出来事の順序を入れ替えた組み合わせ ----
// 欄の状態の持ち主（共有の入れ物 = createDraftStore / 欄 = createBand）:
//   共有の入れ物: 下書きの本文・改訂番号・送信中（sending）・変換中の欄の印（composer）・保留した端末の入力（deferred）・預からなかった入力の知らせ（tooLong）・直前の段階（switching か）・変換中に受理された送信の記録（accepted）
//   欄（破棄されうる）: textarea の値（変換中の未確定の文字を含む）・書く欄の表示（compose の hidden）・直前に書く欄を出していたか（フォーカス復帰の判定）・段階（phase）の写し
// 出来事を 2 つずつ、順番を入れ替えて（ordered pair）組み合わせ、最後に「変換を終え、送信の応答を返す」後始末を 2 通りの順で行って、次を確かめる。
//   (1) 受理されていない文は消えない  (2) 受理された文は欄に戻らず、二重に送れない  (3) 預からなかった入力があれば、次の編集か段階の移動まで知らせが見える
//   (4) 書く欄が閉じたとき、フォーカスが欄にあったなら端末へ移り、ほかにあるなら動かさない（段階 2/2 の最中は戻さない）  (5) 変換中の印・保留・送信中が残り続けない
// 除いた順番（起こりえない）: 前提を満たさない出来事（書く欄が出ていないときの打鍵・変換中でないときの確定/取り消し・送信の応答が無いときの成功/失敗・段階 2/2 に居ないときの完了/失敗・すでに段階 2/2 のときの開始）。
test('10 回目の根: 開始の状態（送信の応答待ち・変換中・保留した入力・送信待ち一覧）× フォーカスの位置 × 出来事 2 つの全順序で、出来事のたびに性質が成り立つ', async () => {
  const LONG = 'a'.repeat(3999);
  // 開始の状態。sending: 送信の応答待ち / composing: 変換中 / held: 変換中に端末から保留した入力 / queue: 送信待ち一覧あり。
  const starts = [
    { name: '素', sending: false, composing: false, held: false, queue: 0 },
    { name: '応答待ち', sending: true, composing: false, held: false, queue: 0 },
    { name: '変換中', sending: false, composing: true, held: false, queue: 0 },
    { name: '変換中+保留', sending: false, composing: true, held: true, queue: 0 },
    { name: '一覧', sending: false, composing: false, held: false, queue: 1 },
    { name: '一覧2件', sending: false, composing: false, held: false, queue: 2 },
    { name: '全部', sending: true, composing: true, held: true, queue: 2 },
  ];
  const configs = [];
  for (const start of starts) for (const phase of ['switching', 'done']) for (const draft of ['', '甲', LONG]) for (const focus of ['textarea', 'send', 'queueFirst', 'queueSecond', 'elsewhere']) {
    if (focus === 'queueFirst' && start.queue < 1) continue;
    if (focus === 'queueSecond' && start.queue < 2) continue;
    if ((start.sending || start.composing) && draft === '') continue; // 送る文・変換の前提となる書きかけが要る
    configs.push({ name: `${start.name}/${phase === 'switching' ? '2/2' : '完了'}/${draft === '' ? '空' : draft === LONG ? '長い' : '甲'}`, start, phase, draft, focus });
  }
  // 期待する移動先の表（書く欄が閉じ、段階 2/2 でないとき）。キーは、利用者が操作して移した先。実装の判定式からは導かない。
  const CLOSE_TABLE = { textarea: 'terminal', send: 'terminal', elsewhere: 'elsewhere' }; // 一覧の行のボタンにいるときは、書く欄が閉じても動かさない（行が消えるときだけ別）。
  const stateFor = (phase, items, seq) => ({ ...(phase === 'switching' ? switching() : phase === 'done' ? running({ handoffNotice: 'done' }) : running({ handoffNotice: 'failed' })),
    ...(items.length ? { pendingTexts: items.map(item => ({ ...item })) } : {}), heldInputRejections: seq });
  const names = ['type', 'overflow', 'clearAll', 'compStart', 'commit', 'cancel', 'sendPress', 'sendOk', 'sendFail', 'termInput', 'termKey', 'rejectBody', 'enter', 'complete', 'fail', 'rebuild', 'blur',
    'queueSending', 'queueDelivered', 'queueAdd', 'removePress', 'removeOk', 'removeFail'];
  let executed = 0;
  let skipped = 0;
  for (const config of configs) {
  await new Promise(resolve => setImmediate(resolve)); // 弱い参照の対象は、イベントループを 1 周するまで解放されない。開始の状態ごとに 1 周させ、メモリの増え続けを防ぐ。
  for (const first of names) for (const second of names) for (const settleOrder of ['sendFirst', 'compFirst']) {
    const label = `${config.name}/${config.focus}/${first}→${second}/${settleOrder}`;
    const doc = fakeDocument();
    const terminal = { name: 'terminal' };
    const elsewhere = { name: 'elsewhere' };
    const store = View.createDraftStore();
    const sends = [];
    const ghosts = []; // 作り直す前の欄（古い欄がフォーカスを奪っていないかの検査用）
    const ctx = { returns: 0, phase: config.phase, markers: [], allMarkers: [], rejected: new Set(), erased: new Set(), accepted: new Set(), successes: [], seq: 0, rejCount: 0, rejSeq: 0, mustShow: false, compBase: '', compBand: null, lastState: null, focusLabel: 'elsewhere', lastOk: null, queue: Array.from({ length: config.start.queue }, (_, index) => ({ id: `q${index + 1}`, text: `待ち${index + 1}`, state: 'queued' })), nextRow: 3 };
    const origAdmit = store.admit;
    store.admit = next => { // 拒否された入力（そのもの）を控える: 拒否された全文のうち、いま本文に無い印が、その入力の印
      const ok = origAdmit(next);
      if (!ok) { ctx.rejCount += 1; for (const marker of ctx.allMarkers) if (String(next).includes(marker) && !store.text.includes(marker)) ctx.rejected.add(marker); }
      return ok;
    };
    const trace = []; // 通知（描画）のたびの、書く欄が見えているか。途中の状態が描画されないことの検査用。
    const origNotify = store.notify;
    store.notify = () => { origNotify(); if (store.batchDepth === 0) trace.push(composeVisible()); };
    const removals = [];
    const handlers = { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onRemove: id => removals.push({ id, settled: false }),
      onAdd: text => new Promise(resolve => sends.push({ text, resolve })), onSendNow: text => new Promise(resolve => sends.push({ text, resolve })),
      onReturnFocus: () => { ctx.returns += 1; doc.activeElement = terminal; } };
    let band = View.createBand(doc, handlers);
    const rowButtons = new Map(); // 現在の欄で、行の id ごとに最初に見たボタン（付け直されていないことの検査用）
    const composeOf = target => target.dock.children[3];
    const composeVisible = () => !band.dock.hidden && !composeOf(band).hidden;
    const rowButtonAt = index => (band.queue.children[index] && band.queue.children[index].children[2]) || null;
    const actualLabel = () => {
      const active = doc.activeElement;
      if (active === terminal) return 'terminal';
      if (ghosts.some(old => old.dock.contains(active))) return 'ghost';
      if (active === band.textarea) return 'textarea';
      if (active === band.send) return 'send';
      const rowIndex = active ? band.queue.children.findIndex(li => li.children[2] === active) : -1;
      if (rowIndex >= 0) return `row:${ctx.queue[rowIndex] ? ctx.queue[rowIndex].id : '?'}`;
      return 'elsewhere';
    };
    const setFocus = labelName => {
      ctx.focusLabel = labelName;
      if (labelName === 'queueFirst' || labelName === 'queueSecond') { const index = labelName === 'queueFirst' ? 0 : 1; ctx.focusLabel = `row:${ctx.queue[index].id}`; doc.activeElement = rowButtonAt(index); return; }
      doc.activeElement = labelName === 'textarea' ? band.textarea : labelName === 'send' ? band.send : elsewhere;
    };
    const update = state => { ctx.lastState = state; band.update({ ...state, heldInputRejections: ctx.rejSeq }); };
    const phaseState = () => stateFor(ctx.phase, ctx.queue, 0);
    const composing = () => store.isComposing() && ctx.compBand === band;
    const newMarker = prefix => { const marker = `⟨${prefix}${(ctx.seq += 1)}⟩`; ctx.allMarkers.push(marker); return marker; };
    // 出来事。focus() は利用者の操作に伴う焦点の移動（状態を変える前）。can() は前提。act() は状態の変化。
    const events = {
      type: { can: () => composeVisible() && !composing(), focus: () => setFocus('textarea'), act: () => { band.textarea.type(newMarker('u')); } },
      overflow: { can: () => composeVisible() && !composing(), focus: () => setFocus('textarea'), act: () => { band.textarea.paste('x'.repeat(4001)); } },
      clearAll: { can: () => composeVisible() && !composing(), focus: () => setFocus('textarea'), act: () => { for (const marker of ctx.allMarkers) if (store.text.includes(marker)) ctx.erased.add(marker); band.textarea.input(''); } },
      compStart: { can: () => composeVisible() && !composing(), focus: () => setFocus('textarea'), act: () => { ctx.compBase = store.text; ctx.compBand = band; band.textarea.fire('compositionstart'); band.textarea.value = `${store.text}にほ`; band.textarea.input(`${store.text}にほ`, { isComposing: true }); } },
      commit: { can: () => composing(), focus: () => {}, act: () => { band.textarea.value = ctx.compBase + newMarker('日'); band.textarea.fire('compositionend'); } },
      cancel: { can: () => composing(), focus: () => {}, act: () => { band.textarea.value = ctx.compBase; band.textarea.fire('compositionend'); } },
      sendPress: { can: () => composeVisible() && !store.sending && store.text.trim() !== '' && !(store.accepted && store.accepted.text === store.text), focus: () => setFocus('send'),
        act: () => { const before = sends.length; const done = band.send.click(); if (sends.length > before) Object.assign(sends[sends.length - 1], { mode: ctx.phase, revision: store.revision, rej: ctx.rejCount, band, done }); } },
      sendOk: { can: () => sends.some(item => !item.settled), focus: () => {}, act: async () => { const item = sends.find(entry => !entry.settled); item.settled = true; item.exempt = store.revision !== item.revision; ctx.lastOk = item; item.resolve({ ok: true }); await item.done; ctx.successes.push(item); } },
      sendFail: { can: () => sends.some(item => !item.settled), focus: () => {}, act: async () => { const item = sends.find(entry => !entry.settled); item.settled = true; item.resolve({ ok: false, reason: 'failed' }); await item.done; } },
      termInput: { can: () => true, focus: () => {}, act: () => { store.holdInput(newMarker('#')); } },
      termKey: { can: () => true, focus: () => {}, act: () => { store.acknowledgeInput('key'); } }, // 端末への打鍵（app.js の keydown・paste が呼ぶ 1 つの関数）。
      rejectBody: { can: () => true, focus: () => {}, act: () => { ctx.rejSeq += 1; ctx.rejCount += 1; update(ctx.lastState); } }, // 本体が 64 KiB を超える入力を預からなかった（連番が進む）。
      enter: { can: () => ctx.phase !== 'switching', focus: () => {}, act: () => { ctx.phase = 'switching'; update(phaseState()); } },
      complete: { can: () => ctx.phase === 'switching', focus: () => {}, act: () => { ctx.phase = 'done'; update(phaseState()); } },
      fail: { can: () => ctx.phase === 'switching', focus: () => {}, act: () => { ctx.phase = 'failed'; update(phaseState()); } },
      rebuild: { can: () => true, focus: () => {}, act: () => { ghosts.push(band); band.destroy(); band = View.createBand(doc, handlers); rowButtons.clear(); doc.activeElement = null; ctx.focusLabel = 'elsewhere'; update(ctx.lastState); } },
      // 送信待ち一覧の更新（本体の状態の通知）: 1 件目が送信中になる・配達されて消える・追加される。
      queueSending: { can: () => ctx.queue.length > 0 && ctx.queue[0].state !== 'sending', focus: () => {}, act: () => { ctx.queue[0] = { ...ctx.queue[0], state: 'sending' }; update(phaseState()); } },
      queueDelivered: { can: () => ctx.queue.length > 0, focus: () => {}, act: () => { ctx.queue.shift(); update(phaseState()); } },
      queueAdd: { can: () => ctx.queue.length > 0 && ctx.queue.length < 3, focus: () => {}, act: () => { ctx.queue.push({ id: `q${ctx.nextRow}`, text: `待ち${ctx.nextRow}`, state: 'queued' }); ctx.nextRow += 1; update(phaseState()); } },
      // 一覧の「取り消す」: 押す（利用者がボタンへ Tab で移って押す）・本体が成功を返す（一覧から消える）・失敗を返す（一覧はそのまま）。
      removePress: { can: () => ctx.queue.length > 0, focus: () => setFocus(ctx.queue.length >= 2 ? 'queueSecond' : 'queueFirst'), act: () => { const index = ctx.queue.length >= 2 ? 1 : 0; rowButtonAt(index).click(); } },
      removeOk: { can: () => removals.some(item => !item.settled), focus: () => {}, act: () => { const item = removals.find(entry => !entry.settled); item.settled = true; ctx.queue = ctx.queue.filter(row => row.id !== item.id); update(phaseState()); } },
      removeFail: { can: () => removals.some(item => !item.settled), focus: () => {}, act: () => { removals.find(entry => !entry.settled).settled = true; } },
      blur: { can: () => true, focus: () => {}, act: () => { const had = doc.activeElement === band.textarea; doc.activeElement = elsewhere; ctx.focusLabel = 'elsewhere'; if (had) band.textarea.fire('blur'); } },
    };
    // 開始の状態を作る（性質の検査の対象にしない準備）。
    update(config.phase === 'done' ? stateFor('switching', ctx.queue, 0) : phaseState());
    if (config.phase === 'done') update(phaseState());
    if (config.draft) { doc.activeElement = band.textarea; band.textarea.input(config.draft); ctx.allMarkers.push(config.draft); }
    if (config.start.sending) { events.sendPress.act(); }
    if (config.start.composing) events.compStart.act();
    if (config.start.held) events.termInput.act();
    setFocus(config.focus);
    ctx.returns = 0;
    ctx.rejCount = 0;
    // 検査（出来事のたびに毎回）。
    const holds = marker => store.text.includes(marker) || store.deferred.includes(marker) || (store.composer !== null && band.textarea.value.includes(marker));
    const acceptedTexts = () => ctx.successes.map(item => item.text);
    const checkEvery = stage => {
      // (1) 受理されていない文（変換で確定した文字・端末の入力も含む）は、本文・保留・受理・削除・拒否された入力そのもののどれかで説明がつく。
      for (const marker of ctx.allMarkers) {
        if (holds(marker) || ctx.rejected.has(marker) || ctx.erased.has(marker) || acceptedTexts().some(text => text.includes(marker))) continue;
        assert.fail(`${label} ${stage}: 受理されていない文（${marker}）が消えた（${store.text}）`);
      }
      // 知らせは、表示が必要な間は出続ける（画面にも出ている）。
      if (ctx.mustShow) {
        assert.equal(store.tooLong, true, `${label} ${stage}: 預からなかった入力の知らせが、次の入力まで残る`);
        assert.equal(band.overflowNote.hidden, false, `${label} ${stage}: 知らせが画面に出ている`);
        assert.equal(band.dock.hidden, false, `${label} ${stage}: 知らせのための枠が出ている`);
      }
      if (!composing() && !store.isComposing()) assert.equal(band.textarea.value, store.text, `${label} ${stage}: 欄の値が共有の本文と一致する`);
      // A45: 送信待ち一覧は、本体の一覧と同じ並び・文字・読み上げで、残っている行のボタンは付け直されない（失敗のときだけ文を作る）。
      const fail = text => assert.fail(`${label} ${stage}: ${text}`);
      if (band.queue.children.length !== ctx.queue.length) fail(`一覧の件数（${band.queue.children.length} 件・本体 ${ctx.queue.length} 件）`);
      ctx.queue.forEach((item, index) => {
        const li = band.queue.children[index];
        if (li.children[1].textContent !== item.text) fail(`一覧の並びと文（${index} 番目）`);
        if (li.children[0].textContent !== View.TEXT.queueLabel) fail('一覧の状態の文字');
        if (!li.children[2].attrs['aria-label'].startsWith(`送信待ちの文を取り消す: ${item.text}`)) fail('一覧の読み上げ');
        if (!rowButtons.has(item.id)) rowButtons.set(item.id, li.children[2]);
        if (li.children[2] !== rowButtons.get(item.id)) fail(`残っている行（${item.id}）のボタンが付け直されている`);
      });
      for (const id of [...rowButtons.keys()]) if (!ctx.queue.some(item => item.id === id)) rowButtons.delete(id);
      // A46: いま画面にある欄の、理由の表示・送るボタンの押せる／押せないは、共有の入れ物と合っている。
      const reason = store.sendError ?? null;
      const showError = reason !== null && composeVisible();
      if (band.error.hidden === showError) fail(`理由の表示（${reason}）`);
      if (showError && band.error.textContent !== (View.TEXT.errors[reason] || View.TEXT.errors.failed)) fail('理由の文');
      if (!composeVisible() && reason !== null) fail('欄が閉じたのに理由が残っている');
      if (band.send.attrs['aria-disabled'] !== (store.sending ? 'true' : undefined)) fail('送るボタンの押せる／押せない');
      assert.equal(store.sending, sends.some(item => !item.settled && item.done !== undefined) || (store.sending && sends.some(item => !item.settled)), `${label} ${stage}: 送信中の印が応答待ちと合う`);
    };
    const run = async name => {
      const event = events[name];
      if (!event.can()) return false;
      const before = { visible: composeVisible(), rej: ctx.rejCount, text: store.text, phase: ctx.phase };
      trace.length = 0;
      event.focus();
      const labelBefore = ctx.focusLabel;
      const queueBefore = ctx.queue.map(item => ({ ...item }));
      const returnsBefore = ctx.returns;
      await event.act();
      const afterVisible = composeVisible();
      // フォーカス: 期待する移動先を表で与える。書く欄が閉じて 2/2 でないときだけ表のとおり、預け入れの応答のとき（送信ボタンにいたままなら）だけ欄へ。ほかは動かさない。
      const closes = before.visible && !afterVisible && ctx.phase !== 'switching';
      let expected = labelBefore;
      if (name === 'blur') expected = 'elsewhere';
      else if (name === 'rebuild') {
        // A19: 下の欄にいたときは、作り直した欄の同じ部品へ戻す。消えていれば、出ている入力欄 → 端末。欄の外にいたときは戻さない。
        const fallback = composeVisible() ? 'textarea' : 'terminal';
        if (labelBefore === 'textarea' || labelBefore === 'send') expected = composeVisible() ? labelBefore : 'terminal';
        else if (labelBefore.startsWith('row:')) expected = ctx.queue.some(item => item.id === labelBefore.slice(4)) ? labelBefore : fallback;
        else expected = 'elsewhere';
      }
      else if (labelBefore.startsWith('row:')) {
        // 一覧の行のボタンにいるとき: 行が残っていれば動かさない。行が消えたときは、同じ一覧の次の行 → 前の行 → 書く欄（出ていれば）→ 端末の順（本体の一覧の更新の前の並びで決める）。
        const id = labelBefore.slice(4);
        if (!ctx.queue.some(item => item.id === id)) {
          const order = queueBefore.map(item => item.id);
          const at = order.indexOf(id);
          const alive = other => ctx.queue.some(item => item.id === other);
          const next = order.slice(at + 1).find(alive);
          const previous = order.slice(0, at).reverse().find(alive);
          expected = next ? `row:${next}` : previous ? `row:${previous}` : composeVisible() ? 'textarea' : 'terminal';
        }
      }
      else if (closes) expected = CLOSE_TABLE[labelBefore];
      else if (name === 'sendOk' && ctx.lastOk.mode === 'switching' && ctx.phase === 'switching' && labelBefore === 'send') expected = 'textarea';
      assert.equal(ctx.returns - returnsBefore, expected === 'terminal' && labelBefore !== 'terminal' ? 1 : 0, `${label}: ${name} の端末へのフォーカス復帰`);
      assert.equal(actualLabel(), expected, `${label}: ${name} のあとのフォーカス（${labelBefore} から）`);
      ctx.focusLabel = expected;
      // 描画の途中の状態: 書く欄が見えたまま変わらない出来事では、途中で欄が閉じて開き直されない。
      if (before.visible && afterVisible) assert.equal(trace.includes(false), false, `${label}: ${name} の途中で書く欄が閉じない（描画 ${trace.join(',')}）`);
      // 知らせ: 新しい拒否があれば出る。次の入力（収まる編集・段階 2/2 でないときの打鍵・送信成功）か 2/2 から抜けたとき下りる。
      if (ctx.rejCount > before.rej) ctx.mustShow = true;
      else {
        const edited = ['type', 'clearAll', 'commit', 'cancel', 'rebuild', 'blur'].includes(name) && store.text !== before.text;
        const moved = before.phase === 'switching' && ctx.phase !== 'switching';
        const keyed = name === 'termKey' && ctx.phase !== 'switching';
        const sentOk = name === 'sendOk' && ctx.phase !== 'switching' && ctx.lastOk.rej === ctx.rejCount;
        if (edited || moved || keyed || sentOk) ctx.mustShow = false;
      }
      if (name === 'termKey' && ctx.phase !== 'switching') assert.equal(store.tooLong, false, `${label}: 段階 2/2 でないとき、端末への打鍵で知らせが下りる`);
      // 変換の終わりで全文が受理された文と変わったとき（確定した・未確定の文字が入った）は、そのまま残す（A39）。同じ全文に戻ったときは消える。
      if (['commit', 'rebuild', 'blur'].includes(name)) for (const item of ctx.successes) if (store.text !== item.text) item.exempt = true;
      checkEvery(name);
      return true;
    };
    let ok = true;
    for (const name of [first, second]) { if (!(await run(name))) { ok = false; break; } }
    if (!ok) { skipped += 1; continue; }
    executed += 1;
    // 後始末（2 通りの順）: 送信の応答を返す／変換を取り消す。ここでも毎回検査する。
    const settleSends = async () => { for (const item of sends.filter(entry => !entry.settled)) { item.settled = true; item.exempt = store.revision !== item.revision; ctx.lastOk = item; item.resolve({ ok: true }); await item.done; ctx.successes.push(item); if (ctx.phase !== 'switching' && item.rej === ctx.rejCount) ctx.mustShow = false; checkEvery('応答'); } };
    const settleComposition = () => { if (composing()) { band.textarea.value = ctx.compBase; band.textarea.fire('compositionend'); checkEvery('変換の終わり'); } else if (store.isComposing()) { doc.activeElement = elsewhere; } };
    if (settleOrder === 'sendFirst') { await settleSends(); settleComposition(); } else { settleComposition(); await settleSends(); }
    // 性質: 段階 2/2 でなく書く欄が閉じているとき、知らせは次の打鍵で必ず消え、欄の枠も（送信待ち一覧が無ければ）残らない。
    if (ctx.phase !== 'switching' && !composeVisible() && store.tooLong) {
      await events.termKey.act();
      ctx.mustShow = false;
      assert.equal(store.tooLong, false, `${label}: 書く欄が閉じているとき、次の打鍵で知らせが消える`);
      assert.equal(band.overflowNote.hidden, true, `${label}: 知らせが画面から消える`);
      if (!config.start.queue) assert.equal(band.dock.hidden, true, `${label}: 知らせだけの枠が残らない`);
    }
    // (5) 印が残り続けない
    assert.equal(store.isComposing(), false, `${label}: 変換中の印が残らない`);
    assert.deepEqual(store.deferred, [], `${label}: 保留した入力が残らない`);
    assert.equal(store.sending, false, `${label}: 送信中が残らない`);
    // (2) 受理された文は欄に戻らず、二重に送れない
    for (const item of ctx.successes) {
      for (const marker of ctx.allMarkers.filter(entry => item.text.includes(entry))) {
        // 返事を待つ間に利用者が書き換えた・端末の入力が足された下書きは、そのまま残す（A7 の決まり）。
        if (!item.exempt) assert.equal(store.text.includes(marker), false, `${label}: 受理された文（${marker}）が欄に戻らない（${store.text}）`);
        assert.equal(acceptedTexts().filter(entry => entry.includes(marker)).length, 1, `${label}: 受理された文（${marker}）を二重に送らない`);
      }
    }
    assert.equal(band.textarea.value, store.text, `${label}: 欄の値が共有の本文と一致する`);
  }
  }
  console.log('COMBO', executed, skipped);
  assert.ok(executed > 10000, `実行した組み合わせ（${executed} 件・除いた ${skipped} 件）`);
});

test('A38: 完了後に変換の終わり・欄の破棄で預からなかった入力の知らせは、作り直した欄の初回の描画にも出る。2/2 から抜けた 1 回だけ下ろす', () => {
  const doc = fakeDocument();
  const store = View.createDraftStore();
  const make = () => View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
  let band = make();
  band.update(switching());
  band.textarea.input('a'.repeat(3999));
  band.update(running({ handoffNotice: 'done' })); // 2/2 から抜ける（まだ知らせは無い）
  doc.activeElement = band.textarea;
  band.textarea.fire('compositionstart');
  band.textarea.value = `${'a'.repeat(3999)}にほ`;
  band.textarea.input(`${'a'.repeat(3999)}にほ`, { isComposing: true });
  band.destroy(); // 変換中に破棄され、超える分を預からない
  assert.equal(store.tooLong, true);
  band = make();
  band.update(running({ handoffNotice: 'done' })); // 作り直した欄の初回の描画
  assert.equal(band.overflowNote.hidden, false, '知らせが消えない');
  band.update(running({ handoffNotice: 'done' }));
  assert.equal(band.overflowNote.hidden, false, '描き直しでも消えない');
  band.update(switching()); // 段階 2/2 に入る
  assert.equal(store.tooLong, true, '入っただけでは下ろさない');
  band.update(running({ handoffNotice: 'done' })); // 実際に抜けた 1 回
  assert.equal(store.tooLong, false);
});

test('A39: 送信の応答を待つ間に変換を始め、成功のあとに取り消しても、送信済みの文は戻らず二重に送れない。確定で変わった文は残す', async () => {
  for (const ending of ['cancel', 'commit', 'destroy']) {
    const doc = fakeDocument();
    const store = View.createDraftStore();
    const sent = [];
    let release;
    const handlers = { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onRemove() {}, onSendNow: text => { sent.push(text); return new Promise(resolve => { release = () => resolve({ ok: true }); }); } };
    const band = View.createBand(doc, handlers);
    band.update(running({ handoffNotice: 'done' }));
    doc.activeElement = band.textarea;
    band.textarea.input('送る文');
    const sending = band.send.click();
    band.textarea.fire('compositionstart');
    band.textarea.value = '送る文にほ';
    band.textarea.input('送る文にほ', { isComposing: true });
    release();
    await sending;
    assert.equal(store.text, '送る文', `${ending}: 変換中は未確定の文字を壊さない`);
    await band.send.click(); // 二重に送れない
    assert.deepEqual(sent, ['送る文'], `${ending}: 二重に送らない`);
    if (ending === 'cancel') { band.textarea.value = '送る文'; band.textarea.fire('compositionend'); assert.equal(store.text, '', '取り消しで送信済みの文は戻らない'); }
    if (ending === 'commit') { band.textarea.value = '送る文日本'; band.textarea.fire('compositionend'); assert.equal(store.text, '送る文日本', '確定で変わった文は残す'); }
    if (ending === 'destroy') { band.destroy(); assert.equal(store.text, '送る文にほ', '破棄では、欄に表示されていた全文（受理された本文と違う）を残す'); }
  }
});

test('A40: 引き継ぎ後に書く欄が閉じたとき、欄（または中のボタン）がフォーカスを持っていたら端末へ戻す。ほかにあるなら動かさず、2/2 の最中は戻さない', async () => {
  const make = () => {
    const doc = fakeDocument();
    const store = View.createDraftStore();
    const log = [];
    const band = View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {}, onReturnFocus: () => log.push('return') });
    band.update(running({ handoffNotice: 'done' }));
    band.textarea.input('文');
    return { doc, band, log, store };
  };
  let ctx = make();
  ctx.doc.activeElement = ctx.band.send; // Tab で「送る」へ移って送信
  await ctx.band.send.click();
  assert.deepEqual(ctx.log, ['return'], '送信の成功で閉じたとき');
  ctx = make();
  ctx.doc.activeElement = ctx.band.textarea; // 全文を消す
  ctx.band.textarea.input('');
  assert.deepEqual(ctx.log, ['return'], '全文を消して閉じたとき');
  ctx = make();
  ctx.doc.activeElement = { name: 'elsewhere' }; // 別の場所へ移していたら動かさない
  await ctx.band.send.click();
  assert.deepEqual(ctx.log, []);
  ctx = make();
  ctx.band.update(switching());
  ctx.doc.activeElement = ctx.band.textarea;
  ctx.band.textarea.input('');
  assert.deepEqual(ctx.log, [], '2/2 の最中は欄が閉じないため戻さない');
});

test('知らせは、段階 2/2 でなければ利用者が次の入力をするまで出し続ける: (a) 欄での編集 (b) 送信成功 (c) 端末への打鍵。2/2 の最中は残り、応答待ちの間に出た知らせは送信成功で消えない', async () => {
  const sentence = /入力が長すぎるため/;
  const setup = () => {
    const doc = fakeDocument();
    const store = View.createDraftStore();
    const sends = [];
    const band = View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onRemove() {},
      onAdd: text => new Promise(resolve => sends.push({ text, resolve })), onSendNow: text => new Promise(resolve => sends.push({ text, resolve })) });
    return { doc, store, sends, band };
  };
  const afterDone = () => {
    const ctx = setup();
    ctx.band.update(switching());
    ctx.band.update(running({ handoffNotice: 'done' }));
    ctx.band.textarea.input('甲'); // 完了後も書きかけで欄が残る
    ctx.band.textarea.paste('x'.repeat(4001)); // 預からなかった入力の知らせ
    assert.equal(ctx.band.overflowNote.hidden, false);
    assert.match(ctx.band.overflowNote.textContent, sentence);
    return ctx;
  };
  { // (b) 送信成功で本文が空になって欄が閉じても、知らせだけが残らない
    const { band, sends } = afterDone();
    const pressed = band.send.click();
    sends[0].resolve({ ok: true });
    await pressed;
    assert.equal(band.dock.hidden, true, '知らせだけの枠が残らない');
    assert.equal(band.overflowNote.hidden, true);
  }
  { // 送信の応答を待つ間に新しく出た知らせは、送信成功で消さない
    const { band, sends } = afterDone();
    const pressed = band.send.click();
    band.textarea.paste('y'.repeat(4001)); // 応答待ちの間に、新しく預からなかった入力
    sends[0].resolve({ ok: true });
    await pressed;
    assert.equal(band.overflowNote.hidden, false, '利用者がまだ見ていない可能性がある知らせは残す');
    assert.equal(band.dock.hidden, false);
  }
  { // 押す前からあった知らせは、応答待ちの間に別の編集が無ければ、成功で消える（応答待ちで新しい知らせが無い）
    const { band, sends, store } = afterDone();
    const pressed = band.send.click();
    sends[0].resolve({ ok: false, reason: 'failed' });
    await pressed;
    assert.equal(store.tooLong, true, '送信が失敗したときは消さない');
  }
  { // (c) 欄は空で、2/2 から抜けた直後に遅れて届いた端末の入力が預かれなかった。次の打鍵で消える
    const { band, store } = setup();
    band.update(switching());
    band.update(running({ handoffNotice: 'done' }));
    store.holdInput('z'.repeat(4001));
    assert.equal(store.tooLong, true);
    assert.equal(band.dock.hidden, false, '知らせだけで枠が出る');
    assert.equal(View.isUserKeystroke({ key: 'a' }), true);
    assert.equal(View.isUserKeystroke({ key: 'Enter' }), true);
    assert.equal(View.isUserKeystroke({ key: 'Shift' }), false, '修飾キーだけの押下は数えない');
    assert.equal(View.isUserKeystroke({ key: 'Meta' }), false);
    assert.equal(View.isUserKeystroke(null), false);
    store.acknowledgeInput('key'); // app.js の keydown・paste が呼ぶ
    assert.equal(store.tooLong, false);
    assert.equal(band.dock.hidden, true, '枠も消える');
  }
  { // (a) 欄での収まる編集は、今までどおり下ろす
    const { band, store } = afterDone();
    band.textarea.input('乙');
    assert.equal(store.tooLong, false);
  }
  { // 段階 2/2 の最中は、送信成功・打鍵では下ろさない。2/2 から抜けたら消える
    const { band, store, sends } = setup();
    band.update(switching());
    band.textarea.input('甲');
    band.textarea.paste('x'.repeat(4001));
    assert.equal(store.tooLong, true);
    store.acknowledgeInput('key');
    assert.equal(store.tooLong, true, '2/2 の最中は打鍵で下ろさない');
    const pressed = band.send.click();
    sends[0].resolve({ ok: true });
    await pressed;
    assert.equal(store.tooLong, true, '2/2 の最中は送信成功でも残す');
    assert.equal(band.overflowNote.hidden, false);
    band.update(running({ handoffNotice: 'done' }));
    assert.equal(store.tooLong, false, '2/2 から抜けたら消える');
    assert.equal(band.dock.hidden, true);
  }
  { // 欄が作り直されても知らせは残る（A38 の動きを保つ）
    const { doc, store, band } = afterDone();
    band.destroy();
    const again = View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onRemove() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }) });
    again.update(running({ handoffNotice: 'done' }));
    assert.equal(again.overflowNote.hidden, false);
  }
});

// ---- 12 回目の指摘（A45・A46）----
const queueState = (items, extra = {}) => switching({ pendingTexts: items.map(item => ({ state: 'queued', ...item })), ...extra });

test('A45: 送信待ち一覧の更新（1 件目が送信中になる・配達されて消える・追加される）で、残っている行のボタンは付け直されず、フォーカスが残る', () => {
  const doc = fakeDocument();
  const store = View.createDraftStore();
  const band = View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
  band.update(queueState([{ id: 'a', text: '一つ目' }, { id: 'b', text: '二つ目' }]));
  const [firstLi, secondLi] = band.queue.children;
  const secondButton = secondLi.children[2];
  doc.activeElement = secondButton; // 2 件目の「取り消す」へ Tab で移った
  band.update(queueState([{ id: 'a', text: '一つ目', state: 'sending' }, { id: 'b', text: '二つ目' }]));
  assert.equal(band.queue.children[0], firstLi, '行は使い回す');
  assert.equal(band.queue.children[1].children[2], secondButton);
  assert.equal(doc.activeElement, secondButton, '1 件目が送信中になっても、2 件目のボタンのフォーカスが残る');
  band.update(queueState([{ id: 'b', text: '二つ目' }]));
  assert.equal(band.queue.children.length, 1);
  assert.equal(band.queue.children[0], secondLi);
  assert.equal(doc.activeElement, secondButton, '1 件目が配達されて消えても残る');
  band.update(queueState([{ id: 'b', text: '二つ目' }, { id: 'c', text: '三つ目' }]));
  assert.equal(band.queue.children[0], secondLi);
  assert.equal(doc.activeElement, secondButton, '追加されても残る');
  band.update(queueState([{ id: 'b', text: '二つ目', state: 'unknown' }, { id: 'c', text: '三つ目' }]));
  assert.equal(band.queue.children[0].children[0].textContent, '届いたか確認できません', '状態の文字はその場で書き換える');
  assert.match(secondButton.attrs['aria-label'], /^届いたか確認できない文を取り消す/);
  assert.equal(doc.activeElement, secondButton);
});

test('A45: 並び順が変わるときも、フォーカスのある行を付け直さない', () => {
  const doc = fakeDocument();
  const band = View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: View.createDraftStore(), onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
  band.update(queueState([{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }]));
  const buttonOf = id => band.queue.children.find(li => li.children[1].textContent === id).children[2];
  const focus = buttonOf('B');
  doc.activeElement = focus;
  band.update(queueState([{ id: 'c', text: 'C' }, { id: 'b', text: 'B' }, { id: 'a', text: 'A' }]));
  assert.deepEqual(band.queue.children.map(li => li.children[1].textContent), ['C', 'B', 'A']);
  assert.equal(doc.activeElement, focus);
  band.update(queueState([{ id: 'b', text: 'B' }, { id: 'a', text: 'A' }, { id: 'd', text: 'D' }, { id: 'c', text: 'C' }]));
  assert.deepEqual(band.queue.children.map(li => li.children[1].textContent), ['B', 'A', 'D', 'C']);
  assert.equal(doc.activeElement, focus);
});

test('A45: フォーカスのある行そのものが消えるときは、次の行 → 前の行 → 書く欄 → 端末の順で、消す前にフォーカスを移す', () => {
  const make = () => {
    const doc = fakeDocument();
    const log = [];
    const band = View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: View.createDraftStore(), onRetry() {}, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {}, onReturnFocus: () => { log.push('terminal'); doc.activeElement = { name: 'terminal' }; } });
    return { doc, band, log };
  };
  const items = [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }];
  let { doc, band } = make();
  band.update(queueState(items));
  doc.activeElement = band.queue.children[1].children[2];
  band.update(queueState([items[0], items[2]]));
  assert.equal(doc.activeElement, band.queue.children[1].children[2], '次の行（C）のボタン');
  ({ doc, band } = make());
  band.update(queueState(items));
  doc.activeElement = band.queue.children[2].children[2];
  band.update(queueState([items[0], items[1]]));
  assert.equal(doc.activeElement, band.queue.children[1].children[2], '次が無ければ前の行（B）のボタン');
  ({ doc, band } = make());
  band.update(queueState([items[0]]));
  doc.activeElement = band.queue.children[0].children[2];
  band.update(queueState([]));
  assert.equal(doc.activeElement, band.textarea, '一覧が空になっても、書く欄が出ていれば書く欄');
  let log;
  ({ doc, band, log } = make());
  band.update(running({ handoffNotice: 'done', pendingTexts: [{ id: 'a', text: 'A', state: 'queued' }] }));
  doc.activeElement = band.queue.children[0].children[2];
  band.update(running({ handoffNotice: 'done' }));
  assert.deepEqual(log, ['terminal'], '書く欄も出ていなければ端末へ');
  assert.equal(band.dock.hidden, true);
});

test('A46: 送信が断られた理由は共有の入れ物に置き、応答を待つ間に欄が作り直されても、いま画面にある欄に出る', async () => {
  const doc = fakeDocument();
  const store = View.createDraftStore();
  const sends = [];
  const handlers = { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onRemove() {}, onAdd: text => new Promise(resolve => sends.push({ text, resolve })), onSendNow: text => new Promise(resolve => sends.push({ text, resolve })) };
  const first = View.createBand(doc, handlers);
  first.update(running({ handoffNotice: 'done' }));
  first.textarea.input('送る文');
  const pressed = first.send.click();
  assert.equal(first.send.attrs['aria-disabled'], 'true');
  first.destroy(); // ペインをしまって開き直した
  const second = View.createBand(doc, handlers);
  second.update(running({ handoffNotice: 'done' }));
  assert.equal(second.send.attrs['aria-disabled'], 'true', '作り直した欄も、送信中は押せない表示');
  sends[0].resolve({ ok: false, reason: 'input-not-empty' });
  await pressed;
  assert.equal(second.send.attrs['aria-disabled'], undefined, '送信中の表示が解ける');
  assert.equal(second.error.hidden, false);
  assert.match(second.error.textContent, /書きかけの文字があります/, '理由はいま画面にある欄に出る');
  assert.equal(store.sendError, 'input-not-empty');
  second.textarea.input('送る文 を直した');
  assert.equal(second.error.hidden, true, '欄で編集すると理由が消える');
  assert.equal(store.sendError, null);
});

test('A46: 応答を待つ間に欄が作り直され、本文が変わってから成功しても、いま画面にある欄の「送る」は押せるようになる。理由は次に送るとき・欄を閉じるときも消える', async () => {
  const doc = fakeDocument();
  const store = View.createDraftStore();
  const sends = [];
  const handlers = { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onRemove() {}, onAdd: text => new Promise(resolve => sends.push({ text, resolve })), onSendNow: text => new Promise(resolve => sends.push({ text, resolve })) };
  const first = View.createBand(doc, handlers);
  first.update(running({ handoffNotice: 'done' }));
  first.textarea.input('最初の文');
  const pressed = first.send.click();
  first.destroy();
  const second = View.createBand(doc, handlers);
  second.update(running({ handoffNotice: 'done' }));
  second.textarea.input('最初の文と、足した文'); // 本文の改訂番号が変わる
  sends[0].resolve({ ok: true });
  await pressed;
  assert.equal(second.send.attrs['aria-disabled'], undefined, '本文が変わっていても、成功の応答で表示が解ける');
  assert.equal(second.textarea.value, '最初の文と、足した文');
  // 理由は、次に「送る」を押したときに消える。
  let pending = second.send.click();
  sends[1].resolve({ ok: false, reason: 'not-sent' });
  await pending;
  assert.equal(second.error.hidden, false);
  pending = second.send.click();
  assert.equal(second.error.hidden, true, '押した時点で前の理由を消す');
  sends[2].resolve({ ok: false, reason: 'unconfirmed' });
  await pending;
  assert.match(second.error.textContent, /届いたか確認できませんでした/);
  // 欄を閉じるとき（段階が変わり、書く欄が出なくなる）も消える。本文が空になって閉じる経路。
  second.textarea.input('');
  assert.equal(second.error.hidden, true);
  second.textarea.input('文');
  pending = second.send.click();
  sends[3].resolve({ ok: false, reason: 'not-sent' });
  await pending;
  second.update(running({ handoffNotice: 'done', pendingTexts: [{ id: 'z', text: 'Z', state: 'queued' }] }));
  store.setText('');
  assert.equal(second.dock.children[3].hidden, true, '書く欄が閉じた');
  assert.equal(store.sendError, null, '欄を閉じたら理由も下りる');
  // 空の文は、送信を始める前に共有の入れ物の理由として断る。
  second.update(switching());
  second.textarea.input('  ');
  await second.send.click();
  assert.equal(store.sendError, 'invalid');
  assert.equal(second.error.hidden, false);
});

test('A46: 「済んだら送る」が成功したあとの欄へのフォーカスは、いま画面にある欄が、送るボタンにフォーカスがあるときだけ移す', async () => {
  const doc = fakeDocument();
  const store = View.createDraftStore();
  const sends = [];
  const handlers = { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onRemove() {}, onAdd: text => new Promise(resolve => sends.push({ text, resolve })), onSendNow: async () => ({ ok: true }) };
  const first = View.createBand(doc, handlers);
  first.update(switching());
  first.textarea.input('文');
  doc.activeElement = first.send;
  const pressed = first.send.click();
  first.destroy();
  const second = View.createBand(doc, handlers);
  second.update(switching());
  doc.activeElement = second.send; // 開き直した欄の送るボタンへ移っていた
  sends[0].resolve({ ok: true });
  await pressed;
  assert.equal(doc.activeElement, second.textarea, '送った欄ではなく、いま画面にある欄へ戻す');
  assert.equal(store.text, '');
});

test('引き継ぎ中でない通常の待機中でも、預かった入力が書く欄に入ると、欄が開いて文字が見え、「送る」で確かめてから送れる。改行は保たれ、Enter・Ctrl+C・矢印は文に入らない', () => {
  const { band, store } = makeBand();
  const state = running({ hasHeldInput: true });
  band.update(state);
  assert.equal(band.dock.hidden, true, '預かった入力がまだ欄に入っていなければ、開かない');
  store.batch(() => { store.holdInput('abc'); store.holdInput('\x1b[200~一行目\n二行目\x1b[201~'); store.holdInput('\r'); store.holdInput('\x03'); store.holdInput('\x1b[A'); store.holdInput('\x7f'); });
  band.update(state);
  assert.equal(store.text, 'abc一行目\n二行', '打鍵は文字だけ、Backspace は直前の 1 文字を消す');
  assert.equal(band.dock.hidden, false, '欄が開く');
  assert.equal(band.textarea.value, store.text, '文字が見える');
  assert.equal(View.dockModel(state, true).switching, false);
  assert.equal(View.dockModel(state, true).compose, true);
});

test('#764 結果の時刻・連続回数・読み上げと確認中の保持', async () => {
  const draft = View.createDraftStore();
  let release;
  let next = async () => ({ ok: false, reason: 'busy' });
  const band = View.createBand(fakeDocument(), { agentId: 'one', draft, retryMinimumMs: 0, onRetry: () => next(), onDismiss() {} });
  band.update(running({ handoffNotice: 'request-unconfirmed' }));
  await band.retry.click();
  assert.match(band.retryNote.textContent, /\d{2}:\d{2}:\d{2} の結果/);
  assert.equal(draft.retryCount, 1);
  const previous = band.retryNote.textContent;
  assert.equal(band.retryNote.attrs.role, undefined);
  assert.equal(band.retryStatus.attrs['aria-atomic'], 'true');
  let rewrites = 0;
  const replace = band.retryNote.replaceChildren.bind(band.retryNote);
  band.retryNote.replaceChildren = (...args) => { rewrites += 1; replace(...args); };
  band.update(running({ handoffNotice: 'request-unconfirmed' }));
  assert.equal(rewrites, 0, '同じ内容の描画では DOM を書き換えない');
  next = () => new Promise(resolve => { release = resolve; });
  const pressed = band.retry.click();
  assert.equal(band.retry.textContent, '確認中…');
  assert.equal(band.retry.attrs['aria-disabled'], 'true');
  assert.equal(band.retryNote.textContent, previous);
  assert.equal(band.retryStatus.textContent, '');
  release({ ok: false, reason: 'waiting' });
  await pressed;
  assert.equal(draft.retryCount, 2);
  assert.match(band.retryNote.textContent, /（2回目）/);
  assert.match(band.retryNote.textContent, /答える確認が見当たらない/);
  assert.equal(band.retryStatus.textContent, band.retryNote.textContent);
  assert.equal(band.retryStatus.attrs.role, 'status');
  band.update(running({ handoffNotice: 'failed' }));
  assert.equal(draft.retryCount, 0);
});
test('#764 確認中表示は既定で最低400ms保つ', async () => {
  const band = View.createBand(fakeDocument(), { agentId: 'one', onRetry: async () => ({ ok: true }), onDismiss() {} });
  band.update(running({ handoffNotice: 'failed' }));
  const start = Date.now();
  await band.retry.click();
  assert.ok(Date.now() - start >= 390);
  assert.equal(band.retry.textContent, '今すぐやり直す');
});

for (const reason of ['busy', 'waiting', 'unconfirmed', 'unsettled']) test('#764 review 再開の影響を案内: ' + reason, async () => {
  const band = View.createBand(fakeDocument(), { agentId: 'one', draft: View.createDraftStore(), retryMinimumMs: 0, onRetry: async () => ({ ok: false, reason }) });
  band.update(running({ handoffNotice: 'request-unconfirmed' }));
  await band.retry.click();
  await band.retry.click();
  assert.match(band.retryNote.textContent, /入力欄の送っていない文字/);
  if (reason === 'unsettled') {
    assert.match(band.retryNote.textContent, /表示が変わり続けている/);
    assert.doesNotMatch(band.retryNote.textContent, /処理を中断してよければ/);
  }
});


test('本文の上限: 通常・下部の欄・両立できない高さ', () => {
  assert.equal(View.bodyHeightLimit(350, 30, 56), 124);
  assert.equal(View.bodyHeightLimit(350, 130, 56), 50);
  assert.equal(View.bodyHeightLimit(170, 100, 56), 50);
});

test('本文の領域属性: あふれた時だけ付け、フォーカスが離れてから外す', () => {
  const doc = fakeDocument();
  const body = doc.createElement('div');
  body.scrollHeight = 151; body.clientHeight = 100;
  View.syncBodyRegion(body, doc);
  assert.deepEqual(body.attrs, { tabindex: '0', role: 'region', 'aria-label': '引き継ぎの案内の本文' });
  body.focus(); body.scrollHeight = 101;
  View.syncBodyRegion(body, doc);
  assert.equal(body.attrs.tabindex, '0');
  doc.activeElement = null;
  View.syncBodyRegion(body, doc);
  assert.deepEqual(body.attrs, {});
});

test('読む位置: 新結果と種類変更だけ動かし、確認中・状態通知・サイズ変更では保つ', () => {
  const body = { scrollTop: 24, getBoundingClientRect: () => ({ top: 10 }) };
  const noteElement = { getBoundingClientRect: () => ({ top: 80 }) };
  const previous = { kind: 'unconfirmed', note: '' };
  View.syncBodyScroll(body, noteElement, 'unconfirmed', '結果1', previous);
  assert.equal(body.scrollTop, 94);
  body.scrollTop = 17;
  for (let i = 0; i < 3; i++) View.syncBodyScroll(body, noteElement, 'unconfirmed', '結果1', previous);
  assert.equal(body.scrollTop, 17);
  View.syncBodyScroll(body, noteElement, 'unconfirmed', '結果2', previous);
  assert.equal(body.scrollTop, 87);
  View.syncBodyScroll(body, noteElement, 'failed', '', previous);
  assert.equal(body.scrollTop, 0);
  body.scrollTop = 9;
  View.syncBodyScroll(body, noteElement, 'failed', '', previous);
  assert.equal(body.scrollTop, 9);
});


test('帯の描画で下部の欄と見出しを引き、Observerを破棄し、同じ上限を書き戻さない', () => {
  const doc = fakeDocument();
  let observer;
  doc.defaultView = {
    getComputedStyle: child => ({ position: child.position || 'static' }),
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = []; this.disconnects = 0; observer = this; }
      observe(target) { this.targets.push(target); }
      disconnect() { this.disconnects++; this.targets = []; }
    },
  };
  const draft = View.createDraftStore();
  const band = View.createBand(doc, { agentId: 'one', draft });
  const body = band.element.children[0];
  let writes = 0; let maxHeight;
  body.style = { get maxHeight() { return maxHeight; }, set maxHeight(value) { writes++; maxHeight = value; } };
  body.offsetHeight = 100; body.clientHeight = 100; body.scrollHeight = 180;
  band.element.offsetHeight = 156;
  band.dock.offsetHeight = 100;
  const pane = { clientHeight: 350, children: [band.element, band.dock,
    { offsetHeight: 30 }, { offsetHeight: 500, position: 'absolute' },
    { offsetHeight: 500, position: 'fixed' }, { offsetHeight: 140, terminal: true }, { offsetHeight: 0 }] };
  for (const child of pane.children) child.classList = { contains: name => name === 'term-container' && child.terminal };
  band.element.parentElement = pane;
  band.update(running({ handoffNotice: 'failed' }));
  assert.equal(maxHeight, '50px');
  assert.deepEqual(observer.targets, [pane, band.dock, pane.children[2], pane.children[6]]);
  observer.callback();
  assert.equal(writes, 1);
  band.dock.offsetHeight = 0;
  observer.callback();
  assert.equal(maxHeight, '124px');
  assert.equal(writes, 2);
  band.update(running());
  assert.equal(writes, 2, '隠れている帯は測らない');
  band.destroy();
  assert.equal(observer.targets.length, 0);
});

// 高さとスクロールのブラウザーの制約だけを再現し、実際の帯の描画を通す。
function scrollBandFixture(draft = View.createDraftStore(), height = 350) {
  const doc = fakeDocument();
  let observer;
  doc.defaultView = {
    getComputedStyle: child => ({ position: child.position || 'static' }),
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); this.disconnects = 0; observer = this; }
      observe(target) { this.targets.add(target); }
      disconnect() { this.disconnects++; this.targets.clear(); }
    },
  };
  const band = View.createBand(doc, { agentId: 'one', draft });
  const body = band.element.children[0];
  body.style = {}; body.offsetHeight = 100; body.clientHeight = 100; body.scrollHeight = 400;
  let top = 0;
  Object.defineProperty(body, 'scrollTop', { get: () => top, set: value => { top = Math.max(0, Math.min(value, body.scrollHeight - body.clientHeight)); } });
  body.getBoundingClientRect = () => ({ top: 0 });
  band.retryNote.getBoundingClientRect = () => ({ top: 125 - body.scrollTop });
  band.element.offsetHeight = 156;
  band.dock.offsetHeight = 0;
  const room = { offsetHeight: 30 };
  const pane = { clientHeight: height, children: [band.element, band.dock, room] };
  for (const child of pane.children) child.classList = { contains: () => false };
  band.element.parentElement = pane;
  const state = running({ handoffNotice: 'request-unconfirmed' });
  band.update(state);
  const result = () => draft.setRetryNote('結果', 'unconfirmed', 'unconfirmed');
  return { doc, draft, band, body, pane, room, observer, state, result };
}

test('描画: 見えている新結果は先頭へ、短い結果は末尾まで送る', () => {
  const f = scrollBandFixture();
  f.result();
  assert.equal(f.body.scrollTop, 125);
  f.body.scrollHeight = 170;
  f.result();
  assert.equal(f.body.scrollTop, 70);
});

test('描画: 高さ0で届いた新結果は最初の表示で先頭へ合わせる', () => {
  const f = scrollBandFixture();
  f.pane.clientHeight = 0;
  f.result();
  assert.equal(f.body.scrollTop, 0);
  f.pane.clientHeight = 350;
  f.observer.callback();
  assert.equal(f.body.scrollTop, 125);
});

test('描画: 初回の帯も高さ0で結果が届けば最初の表示で結果へ合わせる', () => {
  const f = scrollBandFixture(View.createDraftStore(), 0);
  f.result();
  f.pane.clientHeight = 350; f.band.sync();
  assert.equal(f.body.scrollTop, 125);
});

test('描画: 同じ結果の再描画・サイズ変更・確認中は読む位置を保つ', () => {
  const f = scrollBandFixture(); f.result();
  f.body.scrollTop = 42; f.body.fire('scroll');
  f.band.update(f.state);
  f.pane.clientHeight = 360; f.observer.callback();
  f.draft.setRetrying(true);
  assert.equal(f.body.scrollTop, 42);
});

test('描画: 同じ帯と結果の部品を高さ0で作り直しても読む位置を復元する', () => {
  const f = scrollBandFixture(); f.result();
  f.body.scrollTop = 63; f.body.fire('scroll'); f.band.destroy();
  const next = scrollBandFixture(f.draft, 0);
  next.pane.clientHeight = 0;
  next.band.update(next.state);
  next.pane.clientHeight = 350; next.band.sync();
  assert.equal(next.body.scrollTop, 63);
});

test('描画: 帯の種類や別の通知へ替わったら先頭へ戻す', () => {
  const f = scrollBandFixture(); f.result();
  f.band.update(running({ handoffNotice: 'failed' }));
  assert.equal(f.body.scrollTop, 0);
  f.body.scrollTop = 40; f.body.fire('scroll');
  f.pane.clientHeight = 0;
  f.band.update(running());
  f.band.update(running({ handoffNotice: 'failed' }));
  f.pane.clientHeight = 350; f.band.sync();
  assert.equal(f.body.scrollTop, 0);
});

test('描画: 下部の欄がある経路でも上限・読む位置・領域属性を同期し、blurで属性を外す', () => {
  const f = scrollBandFixture();
  f.draft.setText('下書き');
  f.result();
  assert.equal(f.band.dock.hidden, false);
  assert.equal(f.body.style.maxHeight, '124px');
  assert.equal(f.body.scrollTop, 125);
  assert.equal(f.body.attrs.role, 'region');
  assert.equal(f.body.attrs.tabindex, '0');
  assert.equal(f.body.attrs['aria-label'], '引き継ぎの案内の本文');
  f.body.focus(); f.body.scrollHeight = 100; f.band.sync();
  assert.equal(f.body.attrs.role, 'region');
  f.doc.activeElement = null; f.body.fire('blur');
  assert.deepEqual(f.body.attrs, {});
});

test('描画: 未配置・非表示・高さ0では測らず、親の交換と破棄で監視を解除する', () => {
  const f = scrollBandFixture();
  assert.ok(f.observer.targets.has(f.room));
  const disconnects = f.observer.disconnects;
  for (let i = 0; i < 3; i++) f.observer.callback();
  assert.equal(f.observer.disconnects, disconnects, '同じ対象で監視を張り直して通知を繰り返さない');
  f.room.offsetHeight = 60; f.observer.callback();
  assert.equal(f.body.style.maxHeight, '94px');
  f.band.element.parentElement = null; f.band.sync();
  f.band.element.parentElement = f.pane;
  f.pane.clientHeight = 0; f.band.sync();
  assert.equal(f.body.style.maxHeight, '94px');
  f.pane.clientHeight = 500; f.band.update(running());
  assert.equal(f.body.style.maxHeight, '94px');
  const nextPane = { ...f.pane, children: [f.band.element, f.band.dock] };
  f.band.element.parentElement = nextPane; f.band.update(f.state);
  assert.ok(!f.observer.targets.has(f.pane));
  assert.ok(!f.observer.targets.has(f.room));
  assert.ok(f.observer.targets.has(nextPane));
  f.band.destroy();
  assert.equal(f.observer.targets.size, 0);
});

test('renderは画面へ取り付けた帯を端末のfit予約より前に同期する', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../renderer/app.js'), 'utf8');
  const start = source.indexOf('function render()');
  const end = source.indexOf('\n}\n', start) + 2;
  const f = scrollBandFixture(View.createDraftStore(), 0);
  f.result();
  assert.equal(f.body.style.maxHeight, undefined, '取り付け前は測れない');
  const events = [];
  const root = {
    classList: { toggle() {} },
    replaceChildren() { events.push('mount'); f.pane.clientHeight = 350; },
  };
  f.band.element.isConnected = true;
  const detached = { element: { isConnected: false }, sync: () => assert.fail('未配置は同期しない') };
  const noop = () => {};
  // アプリのrender全体を実行し、端末監視を始める前に帯の上限と結果が確定することを確かめる。
  vm.runInNewContext(source.slice(start, end) + '; render();', {
    schedulePaneLayoutSave: noop, hideTermLinkTooltip: noop,
    document: { getElementById: () => root }, sidebarOpen: false, ensureSidebar: () => ({}),
    paneFocusMode: null, renderGrid: () => ({}), tree: {}, setupPanel: null, internalBrowserSidebar: {},
    ensureAddonWidgetView: noop, syncInternalBrowserLayout: noop, renderPaneStash: noop, ensureRoomColumn: () => null,
    setSidebarWidth: noop, getSidebarWidth: noop, getAllLeafIds: () => [], terminals: {},
    attachHiddenResidents: () => events.push('attach'),
    residentHandoffBands: new Map([['a', f.band], ['b', detached]]), residentSidebar: null,
    observePanes() {
      events.push('observe');
      assert.equal(f.body.style.maxHeight, '124px');
      assert.equal(f.body.scrollTop, 125);
    },
  });
  assert.deepEqual(events, ['mount', 'attach', 'observe']);
});

// #840: フォーカスを持つ帯のボタンが隠れると、打った文字がどこにも入らなくなる。
function focusFixture() {
  const doc = fakeDocument();
  const store = View.createDraftStore();
  const terminal = { name: 'terminal' };
  const make = () => View.createBand(doc, { agentId: 'one', retryMinimumMs: 0, draft: store, onRetry() {}, onDismiss() {}, onOpenSettings() {}, onOpenDefinition() {},
    onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {}, onReturnFocus: () => { doc.activeElement = terminal; } });
  return { doc, store, terminal, make };
}
const restartFailedState = running({ status: 'error', error: '理由', restartFailed: { keptEngine: 'claude' } });
const restartingState = running({ status: 'starting', restartHold: { stage: 'starting', cause: 'definition' } });

test('フォーカスを持つ帯のボタンが隠れたら、下の欄の入力欄が見えていれば入力欄へ、無ければ端末へ移す', () => {
  const cases = [
    ['定義を開く → 起動し直し中', 'definition', restartFailedState, restartingState],
    ['定義を開く → 帯なし', 'definition', restartFailedState, running()],
    ['閉じる → 帯なし', 'dismiss', running({ handoffNotice: 'done' }), running()],
    ['もう一度試す → 段階 1/2', 'retry', running({ handoffNotice: 'failed' }), running({ handoff: { phase: 'summarizing' } })],
    ['設定を開く → 帯なし', 'settings', running({ handoffNotice: 'halted' }), running()],
  ];
  for (const [label, name, before, after] of cases) {
    for (const draft of ['', '書きかけ']) {
      const { doc, terminal, make } = focusFixture();
      const band = make();
      band.update(before);
      if (draft) band.textarea.input(draft);
      doc.activeElement = band[name];
      band.update(after);
      // 段階 1/2 は端末への入力で取りやめるため、欄があっても端末へ移す。
      const expected = draft && name !== 'retry' ? band.textarea : terminal;
      assert.equal(doc.activeElement, expected, `${label}（欄${draft ? 'あり' : 'なし'}）`);
    }
  }
});

test('帯のボタンが隠れても、フォーカスが別の場所にあれば動かさない', () => {
  const { doc, make } = focusFixture();
  const band = make();
  band.update(restartFailedState);
  const elsewhere = { name: 'elsewhere' };
  doc.activeElement = elsewhere;
  band.update(restartingState);
  assert.equal(doc.activeElement, elsewhere);
});

test('帯を作り直すとき、フォーカスを持っていたボタンが出ていればそこへ戻し、無ければ端末へ移す', () => {
  for (const [label, after, shown] of [['出ている', restartFailedState, true], ['隠れた', restartingState, false]]) {
    const { doc, terminal, make } = focusFixture();
    const first = make();
    first.update(restartFailedState);
    doc.activeElement = first.definition;
    first.destroy();
    const second = make();
    second.element.isConnected = false; // 画面へつなぐ前は、古いボタンがまだフォーカスを持っている。
    second.update(after);
    assert.equal(doc.activeElement, first.definition, `${label}: つなぐ前は動かさない`);
    doc.activeElement = null; // 古い帯を画面から外すと、フォーカスは失われる。
    second.element.isConnected = true;
    second.sync();
    assert.equal(doc.activeElement, shown ? second.definition : terminal, label);
  }
});

test('A17: 下書きがあっても、やり直しを押したあとと段階 1/2 は端末へ移し、入力を固定している間は欄へ移す', () => {
  const summarizing = running({ handoff: { phase: 'summarizing' } });
  const failed = running({ handoffNotice: 'failed' });
  const cases = [
    ['やり直し → 帯がいったん消える → 段階 1/2', 'retry', failed, [running(), summarizing], 'terminal'],
    ['閉じる → 段階 1/2', 'dismiss', running({ handoffNotice: 'done' }), [summarizing], 'terminal'],
    ['やり直し → 段階 2/2', 'retry', failed, [running({ handoff: { phase: 'switching' } })], 'textarea'],
    ['やり直し → 起動し直し中', 'retry', failed, [restartingState], 'textarea'],
  ];
  for (const [label, name, before, states, expected] of cases) {
    const { doc, terminal, make } = focusFixture();
    const band = make();
    band.update(before);
    band.textarea.input('書きかけ');
    doc.activeElement = band[name];
    for (const state of states) {
      band.update(state);
      assert.equal(doc.activeElement, expected === 'terminal' ? terminal : band.textarea, label);
    }
  }
});

test('A18: 作り直し前だけ本文があふれていたら、新しい本文へは戻せないので、下の欄か端末へ移す', () => {
  for (const draft of ['', '書きかけ']) {
    const { doc, terminal, make } = focusFixture();
    const first = make();
    first.update(restartFailedState);
    if (draft) first.textarea.input(draft);
    const body = first.element.children[0];
    body.setAttribute('tabindex', '0'); // あふれた本文だけがフォーカスできる。
    doc.activeElement = body;
    first.destroy();
    doc.activeElement = null;
    const second = make();
    second.update(restartFailedState);
    assert.equal(doc.activeElement, draft ? second.textarea : terminal, `欄${draft ? 'あり' : 'なし'}`);
  }
});

test('A19: 帯を作り直すとき、下の欄の同じ部品へ戻し、消えていれば入力欄、端末の順に移す', () => {
  const two = [{ id: 'a', text: '一つ目', state: 'queued' }, { id: 'b', text: '二つ目', state: 'queued' }];
  const removeOf = index => band => band.queue.children[index].children[2];
  const textareaOf = band => band.textarea;
  const sendOf = band => band.send;
  const terminalOf = (_, terminal) => terminal;
  // [場面, 欄の書きかけ, 作り直し前の状態, 作り直し後の状態, フォーカスの位置, 期待する移し先]
  const cases = [
    ['入力欄が残る', '書きかけ', restartingState, restartingState, textareaOf, textareaOf],
    ['送るが残る', '書きかけ', restartingState, restartingState, sendOf, sendOf],
    ['取り消すの行が残る', '', switching({ pendingTexts: two }), switching({ pendingTexts: two }), removeOf(1), removeOf(1)],
    ['行の並びが変わる', '', switching({ pendingTexts: two }), switching({ pendingTexts: [two[1]] }), removeOf(1), removeOf(0)],
    ['行が消え、欄がある', '', switching({ pendingTexts: two }), switching({ pendingTexts: [two[0]] }), removeOf(1), textareaOf],
    ['行が消え、欄がある（段階 1/2）', '書きかけ', running({ pendingTexts: two }), running({ handoff: { phase: 'summarizing' } }), removeOf(0), textareaOf],
    ['行が消え、欄が無い', '', running({ pendingTexts: two }), running(), removeOf(0), terminalOf],
    ['入力欄が消える', '', switching(), running(), textareaOf, terminalOf],
    ['送るが消える', '', switching(), running(), sendOf, terminalOf],
  ];
  for (const [label, text, before, after, from, to] of cases) {
    const { doc, terminal, make } = focusFixture();
    const first = make();
    first.update(before);
    if (text) first.textarea.input(text);
    doc.activeElement = from(first);
    first.destroy();
    const second = make();
    second.element.isConnected = false;
    second.update(after);
    doc.activeElement = null; // 古いペインを画面から外すと、フォーカスは失われる。
    second.element.isConnected = true;
    second.sync();
    assert.equal(doc.activeElement, to(second, terminal), label);
  }
});

test('A19: 作り直した入力欄は、カーソル位置と変換中の文を保つ', () => {
  const { doc, make } = focusFixture();
  const first = make();
  first.update(restartingState);
  first.textarea.input('あいうえお');
  first.textarea.setSelectionRange(1, 3);
  first.textarea.fire('compositionstart');
  doc.activeElement = first.textarea;
  first.destroy();
  doc.activeElement = null;
  const second = make();
  second.update(restartingState);
  assert.equal(doc.activeElement, second.textarea);
  assert.equal(second.textarea.value, 'あいうえお');
  assert.deepEqual([second.textarea.selectionStart, second.textarea.selectionEnd], [1, 3]);
});

test('A19: 作り直しの間にフォーカスが別の場所へ移っていれば、下の欄へ戻さない', () => {
  const { doc, make } = focusFixture();
  const first = make();
  first.update(restartingState);
  first.textarea.input('書きかけ');
  doc.activeElement = first.textarea;
  first.destroy();
  const elsewhere = { name: 'elsewhere' };
  doc.activeElement = elsewhere;
  make().update(restartingState);
  assert.equal(doc.activeElement, elsewhere);
});

test('A20: 作り直した入力欄は、後ろ向きに選んだ範囲の向きも保つ', () => {
  const { doc, make } = focusFixture();
  const first = make();
  first.update(restartingState);
  first.textarea.input('あいうえお');
  first.textarea.setSelectionRange(2, 5, 'backward');
  doc.activeElement = first.textarea;
  first.destroy();
  doc.activeElement = null;
  const second = make();
  second.update(restartingState);
  assert.equal(doc.activeElement, second.textarea);
  assert.deepEqual([second.textarea.selectionStart, second.textarea.selectionEnd, second.textarea.selectionDirection], [2, 5, 'backward']);
});

// app.js の帯の組み立てと、定義の画面の閉じる処理を、実際のコードのまま画面（jsdom）へ載せて確かめる。
async function openDefinitionFixture(t) {
  const { JSDOM } = require('jsdom');
  const fs = require('node:fs');
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  window.structuredClone = structuredClone;
  window.HTMLElement.prototype.getClientRects = function () { return this.isConnected && !this.closest('[hidden]') ? [{}] : []; };
  for (const file of ['../renderer/residentHandoffView', '../renderer/residentAgents']) window.eval(fs.readFileSync(require.resolve(file), 'utf8'));
  const agent = { id: 'one', name: '担当', engine: 'claude', model: '', role: '', persona: '', knowledge: [] };
  const open = window.VKResidentAgents.create({
    ipc: { async invoke() { return { agents: [agent] }; } },
    focusTraps: { activate: () => () => {} }, escapeLayers: { register: () => () => {} },
    createSingleOpenGuard: () => ({ protect: task => task({ release() {}, setFailureCleanup() {} }) }),
    models: require('../renderer/claudeModel'),
  });
  let opened;
  window.openResidentAgents = (...args) => (opened = open(...args));
  window.VKIpc = { invoke: async () => ({ ok: true }) };
  window.residentSidebar = { agentIdForTermId: () => 'one' };
  window.terminals = {};
  const source = fs.readFileSync(require.resolve('../renderer/app'), 'utf8');
  window.eval(source.slice(source.indexOf('const residentHandoffDrafts = new Map();'), source.indexOf('// 常駐ペインの帯と見出しのバッジを')));
  // 端末へも移せないときの行き先は、app.js の決まりをそのまま使う。カードはサイドバーの代わりに置く。
  for (const pattern of [/^const isFocusLost = .*/m, /^function isFocusableNow\([\s\S]*?^}/m, /^function focusAfterResidentHidden\([\s\S]*?^}/m]) window.eval(source.match(pattern)[0].replace(/^const /, 'var ')); // eval をまたいで参照できる形にする。
  const doc = window.document;
  const card = doc.body.appendChild(doc.createElement('button'));
  const menu = doc.body.appendChild(doc.createElement('button'));
  menu.id = 'menu-btn';
  Object.assign(window, { sidebarOpen: true, paneFocusMode: { resident: true }, tree: { order: [] }, focusedPaneId: null });
  window.residentSidebar.focusMainButton = () => { card.focus(); return doc.activeElement === card; };
  let current;
  // ペインの描き直しと同じく、新しいペインへ帯を作ってから、古いペインと端末を外す。
  function renderPane(state, termId = 1) {
    const element = doc.createElement('textarea');
    const terminal = { resident: true, termId, element, term: { focus: () => element.focus() } };
    const pane = doc.createElement('div');
    const container = doc.createElement('div');
    container.className = 'term-container';
    pane.append(container);
    window.terminals = { 'pane-1': terminal };
    const band = window.ensureResidentHandoffBand(pane, terminal);
    band.update(state);
    container.append(element);
    doc.body.append(pane);
    current?.pane.remove();
    current = { pane, band, terminal };
    return current;
  }
  async function openAndClose(whileOpen) {
    current.band.definition.focus();
    current.band.definition.click();
    await opened;
    const result = whileOpen?.();
    doc.querySelector('.resident-close').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.querySelector('.resident-overlay'), null);
    return result;
  }
  return { window, doc, card, menu, renderPane, openAndClose };
}

test('A21: 定義を開いている間に帯が作り直されたら、閉じたあとは新しい帯の「定義を開く」へ戻す', async t => {
  const f = await openDefinitionFixture(t);
  f.renderPane(restartFailedState);
  const next = await f.openAndClose(() => f.renderPane(restartFailedState, 2));
  assert.equal(f.doc.activeElement, next.band.definition);
});

test('A21: 定義を開いている間に作り直され、ボタンが消えていたら、閉じる時点の端末へ移す', async t => {
  const f = await openDefinitionFixture(t);
  f.renderPane(restartFailedState);
  const next = await f.openAndClose(() => f.renderPane(restartingState, 2));
  assert.equal(f.doc.activeElement, next.terminal.element);
});

test('A21: 作り直しが無ければ、押した「定義を開く」へ戻す', async t => {
  const f = await openDefinitionFixture(t);
  const first = f.renderPane(restartFailedState);
  await f.openAndClose();
  assert.equal(f.doc.activeElement, first.band.definition);
});

// しまった・隠れたペインの端末は置き場が inert で、focus() が効かない（jsdom は inert を扱わないため、何もしない形で表す）。
for (const [name, lose] of [
  ['ペインが消えた', (f, pane) => { pane.pane.remove(); f.window.terminals = {}; }],
  ['ペインがしまわれて端末へ移せない', (f, pane) => { pane.pane.remove(); pane.terminal.term.focus = () => {}; }],
]) {
  for (const sidebarOpen of [true, false]) {
    test(`A23: 定義を開いている間に${name}場合、閉じたあとは${sidebarOpen ? 'カード' : 'メニューボタン'}へ移す`, async t => {
      const f = await openDefinitionFixture(t);
      const first = f.renderPane(restartFailedState);
      f.window.sidebarOpen = sidebarOpen;
      await f.openAndClose(() => lose(f, first));
      assert.equal(f.doc.activeElement, sidebarOpen ? f.card : f.menu);
    });
  }
}
