// 常駐エージェントの会話の引き継ぎ（#731）の画面部品。ペイン上部の案内の帯と、見出し・カードの文言の判断を持つ。
// 本文・要点・預かった文はすべて textContent で入れ、HTML としては解釈しない。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ResidentHandoffView = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const TEXT = Object.freeze({
    badge: '引き継ぎ中',
    summarizingTitle: '会話を新しい会話へ引き継ぐ準備をしています',
    summarizingText: '要点をまとめてもらっています。文字を入力したり貼り付けたりすると、引き継ぎを取りやめて今の会話を続けます。',
    switchingTitle: '新しい会話へ切り替えています',
    switchingText: '切り替えが済むまで、このペインへの入力は受け付けません。送りたい文は下の欄に書いて預けると、済んだら届けます。',
    doneTitle: '会話を引き継ぎました',
    doneText: '要点を渡した新しい会話へ切り替わりました。',
    cancelledTitle: '引き継ぎを取りやめました。今の会話を続けられます。',
    failedTitle: '会話を引き継げませんでした。元の会話はそのまま使えます。',
    failedStopped: '自動のやり直しは止めました。',
    haltedTitle: '引き継いだ直後から、会話の量が基準を超えています。',
    haltedText: '常に読み込む知識が大きいときに起こります。自動の引き継ぎは止めました。設定のタイミングを上げるか、知識を見直してください。',
    retry: '今すぐやり直す',
    dismiss: '閉じる',
    composeLabel: 'あとで届ける文',
    composePlaceholder: '済んだら新しい会話へ送る文を書きます',
    composeSend: '済んだら送る',
    queueLabel: '送信待ちの文',
    remove: '取り消す',
    subtitleSummarizing: '要点をまとめています…',
    subtitleSwitching: '新しい会話へ切り替えています…',
    cardFailed: '会話を引き継げませんでした。元の会話はそのまま使えます。',
    cardHalted: '引き継いだ直後から会話の量が基準を超えているため、自動の引き継ぎを止めました。',
    errors: Object.freeze({
      full: '預かれる文は 10 件までです。届くまで待ってから預けてください。',
      invalid: '空の文・長すぎる文・使えない文字を含む文は預かれません。',
      'not-switching': '引き継ぎはもう終わっています。通常どおり入力してください。',
      failed: '文を預けられませんでした。もう一度お試しください。',
    }),
  });

  /**
   * 状態から、引き継ぎの段階と案内を取り出す。引き継ぎに関わらない状態は null。
   * @param {object|null|undefined} state 本体から届いた常駐エージェントの状態
   * @returns {{phase: string|null, notice: string|null, autoStopped: boolean, pending: Array<{id: string, text: string}>}|null}
   */
  function info(state) {
    if (!state || state.restoring === true) return null;
    const phase = ['summarizing', 'switching'].includes(state.handoff?.phase) ? state.handoff.phase : null;
    const notice = ['done', 'cancelled', 'failed', 'halted'].includes(state.handoffNotice) ? state.handoffNotice : null;
    const pending = Array.isArray(state.pendingTexts) ? state.pendingTexts.filter(item => item && typeof item.id === 'string' && typeof item.text === 'string') : [];
    if (!phase && !notice && !pending.length) return null;
    return { phase, notice, autoStopped: state.handoffAutoStopped === true, pending };
  }

  /** 引き継ぎ中か（見出し・カードの青い「引き継ぎ中」を出すか）。 */
  function isHandingOff(state) {
    return !!info(state)?.phase;
  }

  /** カードの 2 行目に出す文（引き継ぎ中だけ）。 */
  function subtitleFor(state) {
    const phase = info(state)?.phase;
    return phase === 'summarizing' ? TEXT.subtitleSummarizing : phase === 'switching' ? TEXT.subtitleSwitching : '';
  }

  /** カードの失敗の文（引き継ぎの失敗・止めた知らせ）。無ければ ''。 */
  function cardFailureText(state) {
    const notice = info(state)?.notice;
    if (notice === 'failed') return TEXT.cardFailed + (state.handoffAutoStopped === true ? TEXT.failedStopped : '');
    if (notice === 'halted') return TEXT.cardHalted;
    return '';
  }

  /**
   * 帯の中身を決める。出すものが無ければ null。
   * @returns {{kind: string, title: string, text: string, retry: boolean, dismiss: boolean, compose: boolean, pending: Array}|null}
   */
  function bandModel(state) {
    const value = info(state);
    if (!value) return null;
    const { phase, notice, pending } = value;
    if (phase === 'summarizing') return { kind: 'progress', title: TEXT.summarizingTitle, text: TEXT.summarizingText, retry: false, dismiss: false, compose: false, pending };
    if (phase === 'switching') return { kind: 'progress', title: TEXT.switchingTitle, text: TEXT.switchingText, retry: false, dismiss: false, compose: true, pending };
    if (notice === 'done') return { kind: 'done', title: TEXT.doneTitle, text: TEXT.doneText, retry: false, dismiss: true, compose: false, pending };
    if (notice === 'cancelled') return { kind: 'cancelled', title: TEXT.cancelledTitle, text: '', retry: false, dismiss: true, compose: false, pending };
    if (notice === 'failed') return { kind: 'failed', title: TEXT.failedTitle, text: value.autoStopped ? TEXT.failedStopped : '', retry: true, dismiss: true, compose: false, pending };
    if (notice === 'halted') return { kind: 'halted', title: TEXT.haltedTitle, text: TEXT.haltedText, retry: false, dismiss: true, compose: false, pending };
    return pending.length ? { kind: 'queue', title: '', text: '', retry: false, dismiss: false, compose: false, pending } : null;
  }

  function element(document, tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  /**
   * 帯を作る。update(state) で中身を書き換える（作り直さないため、書きかけの文は残る）。
   * @param {Document} document
   * @param {{agentId: string, getDraft: () => string, setDraft: (text: string) => void, onRetry: () => void, onDismiss: () => void,
   *   onAdd: (text: string) => Promise<{ok: boolean, reason?: string}>, onRemove: (itemId: string) => void}} handlers
   */
  function createBand(document, handlers) {
    const band = element(document, 'section', 'resident-handoff-band');
    band.setAttribute('role', 'group');
    band.setAttribute('aria-label', '会話の引き継ぎ');
    const title = element(document, 'p', 'resident-handoff-title');
    const text = element(document, 'p', 'resident-handoff-text');
    const queue = element(document, 'div', 'resident-handoff-queue');
    const queueLabel = element(document, 'p', 'resident-handoff-queue-label', TEXT.queueLabel);
    const list = element(document, 'ul', 'resident-handoff-queue-list');
    queue.append(queueLabel, list);
    const compose = element(document, 'div', 'resident-handoff-compose');
    const textareaId = `resident-handoff-draft-${handlers.agentId}`;
    const label = element(document, 'label', 'resident-handoff-compose-label', TEXT.composeLabel);
    label.htmlFor = textareaId;
    const textarea = element(document, 'textarea', 'resident-handoff-draft');
    textarea.id = textareaId;
    textarea.rows = 2;
    textarea.maxLength = 4000;
    textarea.placeholder = TEXT.composePlaceholder;
    textarea.value = handlers.getDraft();
    textarea.addEventListener('input', () => handlers.setDraft(textarea.value));
    const send = element(document, 'button', 'resident-handoff-button', TEXT.composeSend);
    send.type = 'button';
    const error = element(document, 'p', 'resident-handoff-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    compose.append(label, textarea, send, error);
    const actions = element(document, 'div', 'resident-handoff-actions');
    const retry = element(document, 'button', 'resident-handoff-button', TEXT.retry);
    retry.type = 'button';
    const dismiss = element(document, 'button', 'resident-handoff-button', TEXT.dismiss);
    dismiss.type = 'button';
    actions.append(retry, dismiss);
    band.append(title, text, queue, compose, actions);
    retry.addEventListener('click', () => handlers.onRetry());
    dismiss.addEventListener('click', () => handlers.onDismiss());
    send.addEventListener('click', async () => {
      const value = textarea.value;
      if (!value.trim()) { error.textContent = TEXT.errors.invalid; error.hidden = false; return; }
      send.setAttribute('aria-disabled', 'true');
      let result;
      try { result = await handlers.onAdd(value); } catch (_) { result = { ok: false, reason: 'failed' }; }
      send.removeAttribute('aria-disabled');
      if (result?.ok) { textarea.value = ''; handlers.setDraft(''); error.hidden = true; return; }
      error.textContent = TEXT.errors[result?.reason] || TEXT.errors.failed;
      error.hidden = false;
    });

    let queueKey = '';
    function update(state) {
      const model = bandModel(state);
      band.hidden = !model;
      if (!model) return;
      band.dataset.kind = model.kind;
      title.textContent = model.title;
      title.hidden = !model.title;
      text.textContent = model.text;
      text.hidden = !model.text;
      queue.hidden = !model.pending.length;
      const nextKey = JSON.stringify(model.pending);
      if (nextKey !== queueKey) {
        queueKey = nextKey;
        list.replaceChildren(...model.pending.map(item => {
          const li = element(document, 'li', 'resident-handoff-queue-item');
          const body = element(document, 'span', 'resident-handoff-queue-text', item.text);
          const remove = element(document, 'button', 'resident-handoff-button', TEXT.remove);
          remove.type = 'button';
          remove.setAttribute('aria-label', `送信待ちの文を取り消す: ${item.text.slice(0, 30)}`);
          remove.addEventListener('click', () => handlers.onRemove(item.id));
          li.append(body, remove);
          return li;
        }));
      }
      compose.hidden = !model.compose;
      if (!model.compose) error.hidden = true;
      retry.hidden = !model.retry;
      dismiss.hidden = !model.dismiss;
      actions.hidden = !model.retry && !model.dismiss;
    }
    return { element: band, update, textarea, send, retry, dismiss, list, error };
  }

  return { TEXT, info, isHandingOff, subtitleFor, cardFailureText, bandModel, createBand };
});
