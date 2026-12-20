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
  for (const phase of ['summarizing', 'switching']) assert.equal(subtitle('handoff', '', '', true, running({ handoff: { phase } })).text, '要点を新しい会話へ引き継いでいます…');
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
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => (typeof child === 'string' ? child : child.textContent)).join(''); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; this._text = ''; }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    setAttribute(name, value) { this.attrs[name] = value; }
    removeAttribute(name) { delete this.attrs[name]; }
    async click() { for (const fn of this.listeners.click || []) await fn(); }
    input(value, event) { this.value = value; this.selectionStart = this.selectionEnd = value.length; for (const fn of this.listeners.input || []) fn(event); }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    /** 直接貼り付け。既定の処理（途中で切る）を止めたかを返す。 */
    paste(text, start = this.value.length, end = start) {
      this.selectionStart = start; this.selectionEnd = end;
      const event = { clipboardData: { getData: () => text }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (const fn of this.listeners.paste || []) fn(event);
      return event.defaultPrevented;
    }
    fire(name, event) { for (const fn of this.listeners[name] || []) fn(event); }
  }
  return { createElement: tag => new El(tag) };
}
function makeBand(overrides = {}) {
  const calls = { add: [], now: [], removed: [] };
  const store = View.createDraftStore();
  const draft = () => store.text;
  const band = View.createBand(fakeDocument(), { agentId: 'one', draft: store, onRetry() {}, onDismiss() {},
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
  const { band } = makeBand();
  const log = [];
  const hooks = { onEnterSwitching: () => log.push('enter'), onLeaveSwitching: () => log.push('leave') };
  band.update(running(), hooks);
  band.update(switching(), hooks);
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
  assert.match(halted.text, /「設定」タブの「常駐エージェント」/);
  assert.match(halted.text, /カードの「編集」/);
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
  const handlers = { agentId: 'one', getDraft: () => legacy, setDraft: text => { legacy = text; }, ...(store ? { draft: store } : {}), onRetry() {}, onDismiss() {},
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
    assert.match(band.retryNote.textContent, generic);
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

test('U14（続き）: 理由の文は、同じ帯のまま状態の通知が届いても消えず、帯の種類が変わったとき・やり直しを押したとき・帯を閉じたときに消える（「引き継げませんでした」の帯でも）', async () => {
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

test('上限を超えて預かれなかった入力は、欄の近くに知らせを出す。引き継ぎが終われば消える', () => {
  const sentence = /入力が長すぎるため、一部を預かれませんでした。引き継ぎが済んでから、もう一度入力してください。/;
  const { band } = makeBand();
  band.update(switching());
  assert.equal(band.overflowNote.hidden, true);
  band.update(switching({ heldInputOverflow: true }));
  assert.equal(band.overflowNote.hidden, false);
  assert.match(band.overflowNote.textContent, sentence);
  assert.equal(band.dock.hidden, false);
  band.update(running({ handoff: null, heldInputOverflow: true, handoffNotice: null, handoff: { phase: 'summarizing' } }));
  assert.equal(band.dock.hidden, false, '依頼の貼り付け中（段階 1/2）でも知らせる');
  assert.equal(band.overflowNote.hidden, false);
  band.update(running());
  assert.equal(band.overflowNote.hidden, true);
  assert.equal(band.dock.hidden, true);
});

test('A22: 「今すぐやり直す」の理由と実行中は、共有の入れ物に持ち、帯が作り直されても同じ通知なら復元され、種類が変わる・押す・閉じると消える', async () => {
  const store = View.createDraftStore();
  const results = [{ ok: false, reason: 'save-failed' }, { ok: true }];
  const make = () => View.createBand(fakeDocument(), { agentId: 'one', draft: store, onRetry: async () => results.shift(), onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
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
  const make = () => View.createBand(fakeDocument(), { agentId: 'one', draft: store, onRetry: async () => { calls += 1; await gate; return { ok: true }; }, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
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

test('A21: 欄に入りきらない入力は、下書きと合わせて判定し、途中で切らず待たせて知らせる。欄が空けば順に入れる', async () => {
  const { band, store } = makeBand();
  band.update(switching());
  store.setText('あ'.repeat(3990));
  band.appendInput('い'.repeat(20)); // 合計 4010: 入りきらない
  assert.equal(store.text.length, 3990, '一部だけ入れない');
  assert.equal(store.overflow(), true);
  assert.equal(store.holds('い'.repeat(20)), true, '全文はどこかに残る');
  assert.equal(band.waitingNote.hidden, false, '待たせている入力の知らせを出す');
  assert.equal(band.overflowNote.hidden, true, '預かれなかった知らせは出さない');
  assert.match(band.waitingNote.textContent, /4,000/);
  band.appendInput('う'); // 先に待っている入力の後ろに並べる（順序を変えない）
  assert.equal(store.text.length, 3990);
  store.setText('');
  assert.equal(store.text, 'い'.repeat(20) + 'う', '空いたら、順序どおりにすべて入る');
  assert.equal(store.overflow(), false);
});

test('A21（6 回目）: 空の欄にも入らない 1 回の入力は預からず、欄の近くで知らせる。そのあとに打った文字は、これまでどおり欄に入る', () => {
  const { band, store } = makeBand();
  band.update(switching());
  assert.equal(store.addInput('x'.repeat(4001)), 'too-long');
  assert.equal(store.text, '', '一部も欄に入れない');
  assert.equal(store.overflow(), false, '待たせもしない（あとで欄へ入れる文を作らない）');
  assert.equal(store.holds('x'), false, '預からない');
  assert.equal(store.tooLong, true);
  band.appendInput('x'.repeat(4001));
  assert.equal(band.overflowNote.hidden, false, '知らせを出す');
  assert.match(band.overflowNote.textContent, /入力が長すぎるため、一部を預かれませんでした。引き継ぎが済んでから、もう一度入力してください。/);
  band.appendInput('short');
  assert.equal(store.text, 'short', 'あとに打った短い文は、これまでどおり欄に入る');
  assert.equal(band.overflowNote.hidden, false, '知らせは、引き継ぎが続く間残る');
  band.update(running());
  assert.equal(store.tooLong, false, '引き継ぎが済んだら下ろす');
  assert.equal(band.overflowNote.hidden, true);
});

test('A21（6 回目）: 欄を空にすれば入る入力は、これまでどおり待たせる（預かれなかった知らせではなく、欄が空き次第入れる旨）', () => {
  const { band, store } = makeBand();
  band.update(switching());
  store.setText('あ'.repeat(3000));
  assert.equal(store.addInput('い'.repeat(2000)), 'waiting');
  assert.equal(store.tooLong, false);
  assert.equal(store.holds('い'), true);
  store.setText('');
  assert.equal(store.text, 'い'.repeat(2000));
});

test('A22（6 回目）: 描き直し（update）で共有の入れ物を書き換えない。作り直した帯の destroy() のあと、古い帯は通知の購読を外れ、遅れて届いた結果は、今の通知の種類と違えば捨てる', async () => {
  const store = View.createDraftStore();
  let finish;
  const late = new Promise(resolve => { finish = resolve; });
  const old = View.createBand(fakeDocument(), { agentId: 'one', draft: store, onRetry: () => late, onDismiss() {}, onAdd: async () => ({ ok: true }), onSendNow: async () => ({ ok: true }), onRemove() {} });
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

test('A26: 書く欄へ直接貼り付けた文は、端末から預かった入力と同じ扱い（全文を拒否・全文を待たせる・全文を入れる）で、ブラウザーに途中で切らせない', () => {
  const { band, store } = makeBand();
  band.update(switching());
  assert.equal(band.textarea.maxLength, undefined, '欄に maxLength を付けない（UTF-16 の単位で数えて途中で切るため）');
  assert.equal(band.textarea.paste('x'.repeat(4001)), true, '既定の処理を止める');
  assert.equal(store.text, '', '貼り付けだけで上限を超えるなら、一部も入れない');
  assert.equal(band.overflowNote.hidden, false, '預かれなかった知らせを出す');
  assert.equal(band.waitingNote.hidden, true);
  assert.equal(store.overflow(), false, '待たせもしない');
  // 選択範囲を置き換えたあとに収まれば、その位置へ普通に貼り付ける。
  band.textarea.input('あ'.repeat(3000));
  assert.equal(store.text.length, 3000);
  band.textarea.paste('い'.repeat(2000), 0, 3000); // 全部を置き換える
  assert.equal(store.text, 'い'.repeat(2000), '選択範囲を置き換えて収まる');
  assert.equal(band.waitingNote.hidden, true);
  band.textarea.paste('う', 1, 2);
  assert.equal(store.text, 'い' + 'う' + 'い'.repeat(1998), '選択範囲の位置へ入る');
  // 欄を空ければ入る長さなら、全文を待たせて知らせる。
  band.textarea.paste('え'.repeat(3000), 0, 0);
  assert.equal(store.text.length, 2000, '欄は変えない');
  assert.equal(store.overflow(), true, '全文を待たせる');
  assert.equal(band.waitingNote.hidden, false, '止めていた入力が長い旨の知らせ');
  assert.equal(band.overflowNote.hidden, false, '預かれなかった知らせ（先の貼り付け）も、別の行で残る');
  store.setText('');
  assert.equal(store.text, 'え'.repeat(3000), '欄が空けば、全文が入る');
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

test('A26: 打鍵・日本語の確定で上限を超えたときは、欄を直前の文へ戻して知らせる（黙って消さない）。変換中は触らない', () => {
  const { band, store } = makeBand();
  band.update(switching());
  band.textarea.input('あ'.repeat(4000));
  assert.equal(store.text.length, 4000);
  band.textarea.input('あ'.repeat(4000) + 'い'); // 打鍵で上限を超える
  assert.equal(store.text, 'あ'.repeat(4000), '超えた入力は入れない');
  assert.equal(band.textarea.value, 'あ'.repeat(4000), '欄の表示も戻す');
  assert.equal(band.overflowNote.hidden, false, '知らせを出す');
  band.update(switching());
  band.textarea.fire('compositionstart');
  band.textarea.input('あ'.repeat(4000) + 'に', { isComposing: true });
  assert.equal(band.textarea.value, 'あ'.repeat(4000) + 'に', '変換中は触らない');
  band.textarea.fire('compositionend');
  assert.equal(band.textarea.value, 'あ'.repeat(4000), '確定のあとに上限を超えていたら戻す');
  assert.equal(band.overflowNote.hidden, false);
});

test('U18: 預かれなかった知らせと、待たせている知らせは別の行。両方必要なら 2 行並べ、それぞれ自分の条件で出し入れする', () => {
  const { band, store } = makeBand();
  band.update(switching());
  store.setText('あ'.repeat(1000));
  band.appendInput('い'.repeat(3500)); // 待たせる
  assert.equal(band.waitingNote.hidden, false);
  assert.equal(band.overflowNote.hidden, true);
  band.appendInput('x'.repeat(5000)); // 預からない
  assert.equal(band.overflowNote.hidden, false, '預かれなかった知らせが出る');
  assert.equal(band.waitingNote.hidden, false, '待たせている知らせは消えない');
  assert.match(band.overflowNote.textContent, /預かれませんでした/);
  assert.match(band.waitingNote.textContent, /続きを入れます/);
  assert.deepEqual(band.dock.children.filter(child => child === band.overflowNote || child === band.waitingNote), [band.overflowNote, band.waitingNote], '上が預かれなかった知らせ');
  store.setText(''); // 待たせていた入力が入る
  assert.equal(band.waitingNote.hidden, true, '待たせている知らせだけが下りる');
  assert.equal(band.overflowNote.hidden, false, '預かれなかった知らせは、引き継ぎが続く間残る');
  band.update(running());
  assert.equal(band.overflowNote.hidden, true);
});

test('U19: 「引き継ぎが済んでから、」を 1 つのかたまりにして、語の途中で改行されないようにする', () => {
  const { band } = makeBand();
  band.update(switching({ heldInputOverflow: true }));
  const chunk = band.overflowNote.children.find(child => typeof child !== 'string');
  assert.equal(chunk.textContent, '引き継ぎが済んでから、');
  assert.equal(chunk.className, 'resident-handoff-stage');
});
