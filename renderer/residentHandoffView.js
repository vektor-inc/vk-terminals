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
    summarizingTitle: '新しい会話へ引き継いでいます（1/2 要点をまとめています）',
    summarizingText: '文字を入力すると、引き継ぎを取りやめて今の会話を続けます。',
    switchingTitle: '新しい会話へ引き継いでいます（2/2 新しい会話を始めています）',
    switchingText: '下の欄に書いた文は、引き継ぎが済んだら届けます。',
    doneText: 'これまでの要点は引き継いでいます。続きをそのまま話せます。',
    cancelledTitle: '引き継ぎを取りやめました。今の会話を続けられます。',
    failedTitle: '会話を引き継げませんでした',
    failedText: '元の会話はそのまま使えます。しばらくしてから、自動でやり直します。',
    failedStopped: '元の会話はそのまま使えます。自動のやり直しは止めています。',
    haltedTitle: '引き継いだ直後から、会話の量が基準を超えています。',
    haltedText: '常に読み込む知識が大きいときに起こります。自動の引き継ぎは止めました。「設定」タブの「常駐エージェント」で引き継ぐタイミングを上げるか、カードの「編集」で知識を見直してください。',
    openSettings: '設定を開く',
    retry: '今すぐやり直す',
    dismiss: '閉じる',
    composeLabelSwitching: '引き継ぎが済んだら届ける文',
    composeLabelAfter: '送る文',
    composePlaceholder: '',
    composeSendSwitching: '済んだら送る',
    composeSendAfter: '送る',
    queueLabel: '送信待ち',
    queueUnknownLabel: '届いたか確認できません',
    queueUnknownNote: '会話を見て、届いていなければ欄に書き直してください。自動では送り直しません。',
    requestUnconfirmedTitle: '引き継ぎの依頼が、会話の入力欄に残っているか確認できません',
    requestUnconfirmedText: '会話の入力欄を確かめて、依頼の文が残っていれば消してください。確かめて「今すぐやり直す」を押すまで、自動の引き継ぎは始めません。',
    remove: '取り消す',
    subtitleHandoff: '要点を新しい会話へ引き継いでいます…',
    cardFailed: '会話を引き継げませんでした。元の会話はそのまま使えます。',
    cardStopped: '自動のやり直しは止めています。',
    cardHalted: '引き継いだ直後から会話の量が基準を超えているため、自動の引き継ぎを止めました。',
    errors: Object.freeze({
      full: '預かれる文は 10 件までです。届くまで待ってから預けてください。',
      invalid: '空の文・長すぎる文・使えない文字を含む文は預かれません。',
      'not-switching': '引き継ぎはもう終わっています。「送る」で送ってください。',
      failed: '文を預けられませんでした。もう一度お試しください。',
      unavailable: '常駐エージェントが使える状態になってから、もう一度送ってください。文は欄に残しています。',
      handoff: '引き継ぎの最中です。「済んだら送る」で預けてください。文は欄に残しています。',
      'busy-sending': '前の文を送っている最中です。終わってからもう一度送ってください。',
      'input-not-empty': '会話の入力欄に書きかけの文字があります。消すか送ってから、もう一度送ってください。文は欄に残しています。',
      waiting: '会話が確認を待っています。確認を済ませてから、もう一度送ってください。文は欄に残しています。',
      'not-sent': '送れませんでした。文は欄に残しています。もう一度送ってください。',
      unconfirmed: '届いたか確認できませんでした。会話を見て、届いていなければもう一度送ってください。文は欄に残しています。',
    }),
  });

  /** 完了の見出し。確定した時刻（端末のローカル時刻の時:分）を添える。時刻が無ければ添えない。 */
  function doneTitle(at) {
    if (!Number.isFinite(at)) return '新しい会話に切り替わりました';
    const date = new Date(at);
    const pad = value => String(value).padStart(2, '0');
    return `新しい会話に切り替わりました（${pad(date.getHours())}:${pad(date.getMinutes())}）`;
  }

  /**
   * 状態から、引き継ぎの段階と案内を取り出す。引き継ぎに関わらない状態は null。
   * @param {object|null|undefined} state 本体から届いた常駐エージェントの状態
   * @returns {{phase: string|null, notice: string|null, autoStopped: boolean, pending: Array<{id: string, text: string}>, noticeAt: number|null}|null}
   */
  function info(state) {
    if (!state || state.restoring === true) return null;
    const phase = ['summarizing', 'switching'].includes(state.handoff?.phase) ? state.handoff.phase : null;
    const notice = ['done', 'cancelled', 'failed', 'halted', 'request-unconfirmed'].includes(state.handoffNotice) ? state.handoffNotice : null;
    const pending = Array.isArray(state.pendingTexts) ? state.pendingTexts.filter(item => item && typeof item.id === 'string' && typeof item.text === 'string') : [];
    const held = state.hasHeldInput === true;
    if (!phase && !notice && !pending.length && !held) return null;
    return { phase, notice, autoStopped: state.handoffAutoStopped === true, pending, held, noticeAt: Number.isFinite(state.handoffNoticeAt) ? state.handoffNoticeAt : null };
  }

  /** 引き継ぎ中か（見出し・カードの青い「引き継ぎ中」を出すか）。 */
  function isHandingOff(state) {
    return !!info(state)?.phase;
  }

  /** カードの 2 行目に出す文（引き継ぎ中だけ）。 */
  function subtitleFor(state) {
    return info(state)?.phase ? TEXT.subtitleHandoff : '';
  }

  /** カードの失敗の文（引き継ぎの失敗・止めた知らせ）。無ければ ''。 */
  function cardFailureText(state) {
    const notice = info(state)?.notice;
    if (notice === 'failed') return TEXT.cardFailed + (state.handoffAutoStopped === true ? TEXT.cardStopped : '');
    if (notice === 'halted') return TEXT.cardHalted;
    return '';
  }

  /**
   * ペイン上部の帯（案内だけ）の中身を決める。出すものが無ければ null。預かった文・書く欄は下部の欄（dockModel）が持つ。
   * @returns {{kind: string, title: string, text: string, retry: boolean, dismiss: boolean, settings?: boolean}|null}
   */
  function bandModel(state) {
    const value = info(state);
    if (!value) return null;
    const { phase, notice } = value;
    if (phase === 'summarizing') return { kind: 'progress', title: TEXT.summarizingTitle, text: TEXT.summarizingText, retry: false, dismiss: false };
    if (phase === 'switching') return { kind: 'progress', title: TEXT.switchingTitle, text: TEXT.switchingText, retry: false, dismiss: false };
    if (notice === 'done') return { kind: 'done', title: doneTitle(value.noticeAt), text: TEXT.doneText, retry: false, dismiss: true };
    if (notice === 'cancelled') return { kind: 'cancelled', title: TEXT.cancelledTitle, text: '', retry: false, dismiss: true };
    if (notice === 'failed') return { kind: 'failed', title: TEXT.failedTitle, text: value.autoStopped ? TEXT.failedStopped : TEXT.failedText, retry: true, dismiss: true };
    if (notice === 'request-unconfirmed') return { kind: 'unconfirmed', title: TEXT.requestUnconfirmedTitle, text: TEXT.requestUnconfirmedText, retry: true, dismiss: true };
    if (notice === 'halted') return { kind: 'halted', title: TEXT.haltedTitle, text: TEXT.haltedText, retry: false, dismiss: true, settings: true };
    return null;
  }

  /**
   * ペイン下部（端末の入力欄の位置）の欄の中身。段階 2/2 は書く欄を出し、終わったあとも書きかけ（draft）か送信待ちがあれば残す。
   * @param {object|null} state
   * @param {boolean} hasDraft 書く欄に書きかけがあるか
   * @returns {{compose: boolean, switching: boolean, pending: Array}|null}
   */
  function dockModel(state, hasDraft) {
    const value = info(state);
    const switching = value?.phase === 'switching';
    const pending = value ? value.pending : [];
    if (!switching && !hasDraft && !pending.length) return null;
    return { compose: switching || hasDraft, switching, pending };
  }

  /**
   * 端末へ届いて止められた入力を、書く欄へ入れる文に直す。文字・貼り付けた文・ファイルの場所だけを残し、
   * 矢印などのエスケープ列と Enter は捨てる（Enter は自動の送信になるため入れない）。Backspace は直前の 1 文字を消す。
   * @param {string} current 欄の今の文
   * @param {string} data 端末への入力
   * @returns {string} 新しい文（最大 4000 文字）
   */
  function applyTerminalInput(current, data) {
    if (typeof data !== 'string') return current;
    const pasted = data.includes('\x1b[200~');
    const cleaned = data.replace(/\x1b\[20[01]~/g, '').replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '').replace(/\x1bO./g, '').replace(/\x1b./g, '');
    let out = current;
    for (const ch of Array.from(cleaned)) {
      if (ch === '\x7f' || ch === '\b') out = Array.from(out).slice(0, -1).join('');
      else if (ch === '\r' || ch === '\n') { if (pasted) out += '\n'; } // 貼り付けた文の改行だけ残す。Enter は入れない（自動の送信にしない）。
      else if (ch === '\t' || ch >= ' ') out += ch;
    }
    return out.replace(/\n{3,}/g, '\n\n').slice(0, 4000);
  }

  function element(document, tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  /**
   * 案内の帯（ペイン上部）と、書く欄・送信待ち（ペイン下部）を作る。update(state) で中身を書き換える（作り直さないため、書きかけの文は残る）。
   * @param {Document} document
   * @param {{agentId: string, onOpenSettings?: () => void, getDraft: () => string, setDraft: (text: string) => void, onRetry: () => void, onDismiss: () => void,
   *   onAdd: (text: string) => Promise<{ok: boolean, reason?: string}>, onSendNow: (text: string) => Promise<{ok: boolean, reason?: string}>,
   *   onRemove: (itemId: string) => void}} handlers
   */
  function createBand(document, handlers) {
    const band = element(document, 'section', 'resident-handoff-band');
    band.setAttribute('role', 'group');
    band.setAttribute('aria-label', '会話の引き継ぎ');
    const body = element(document, 'div', 'resident-handoff-body');
    const title = element(document, 'p', 'resident-handoff-title');
    const text = element(document, 'p', 'resident-handoff-text');
    body.append(title, text);
    const actions = element(document, 'div', 'resident-handoff-actions');
    const retry = element(document, 'button', 'resident-handoff-button', TEXT.retry);
    retry.type = 'button';
    const dismiss = element(document, 'button', 'resident-handoff-button', TEXT.dismiss);
    dismiss.type = 'button';
    const settings = element(document, 'button', 'resident-handoff-button', TEXT.openSettings);
    settings.type = 'button';
    actions.append(retry, settings, dismiss);
    band.append(body, actions);
    retry.addEventListener('click', () => handlers.onRetry());
    dismiss.addEventListener('click', () => handlers.onDismiss());
    settings.addEventListener('click', () => { if (handlers.onOpenSettings) handlers.onOpenSettings(); });

    const dock = element(document, 'section', 'resident-handoff-dock');
    dock.setAttribute('role', 'group');
    dock.setAttribute('aria-label', '引き継ぎ中に送る文');
    const queue = element(document, 'ul', 'resident-handoff-queue');
    const compose = element(document, 'div', 'resident-handoff-compose');
    const textareaId = `resident-handoff-draft-${handlers.agentId}`;
    const label = element(document, 'label', 'resident-handoff-compose-label');
    label.htmlFor = textareaId;
    const field = element(document, 'div', 'resident-handoff-compose-field');
    const textarea = element(document, 'textarea', 'resident-handoff-draft');
    textarea.id = textareaId;
    textarea.rows = 2;
    textarea.maxLength = 4000;
    textarea.placeholder = TEXT.composePlaceholder;
    textarea.value = handlers.getDraft();
    const send = element(document, 'button', 'resident-handoff-button', TEXT.composeSendSwitching);
    send.type = 'button';
    field.append(textarea, send);
    const queueNote = element(document, 'p', 'resident-handoff-queue-note', TEXT.queueUnknownNote);
    queueNote.hidden = true;
    const error = element(document, 'p', 'resident-handoff-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    compose.append(label, field, error);
    dock.append(queue, queueNote, compose);

    let lastState = null;
    let lastKey = '';
    let sending = false; // 送信・預け中。同じ操作の再入を拒否し、返事までに足された文字を消さない。
    // 下書きの改訂番号。利用者の入力・端末から預かった入力のたびに進める。送信に成功したとき、送信の前から変わっていなければ空にする（文字列の前方一致で見分けない）。
    let draftRevision = 0;
    let queueKey = '';
    let phase = null;
    function render() {
      const model = bandModel(lastState);
      band.hidden = !model;
      if (model) {
        band.dataset.kind = model.kind;
        // 括弧の中（段階・時刻）は 1 つのかたまりとして折り返し、末尾の 1 文字だけが次の行に落ちないようにする。
        const split = model.title.indexOf('（');
        if (split > 0) { title.replaceChildren(model.title.slice(0, split), element(document, 'span', 'resident-handoff-stage', model.title.slice(split))); } else title.textContent = model.title;
        text.textContent = model.text;
        text.hidden = !model.text;
        retry.hidden = !model.retry;
        dismiss.hidden = !model.dismiss;
        settings.hidden = !model.settings || !handlers.onOpenSettings;
        actions.hidden = !model.retry && !model.dismiss && settings.hidden;
      }
      const dockInfo = dockModel(lastState, textarea.value.trim() !== '' || sending);
      dock.hidden = !dockInfo;
      if (!dockInfo) { error.hidden = true; return; }
      dock.dataset.switching = dockInfo.switching ? 'true' : 'false';
      queue.hidden = !dockInfo.pending.length;
      queueNote.hidden = !dockInfo.pending.some(item => item.state === 'unknown'); // 確認できない文の行の近くに、次にすることを出す。
      const nextKey = JSON.stringify(dockInfo.pending);
      if (nextKey !== queueKey) {
        queueKey = nextKey;
        queue.replaceChildren(...dockInfo.pending.map(item => {
          const li = element(document, 'li', 'resident-handoff-queue-item');
          const unknown = item.state === 'unknown';
          const stateLabel = element(document, 'span', 'resident-handoff-queue-label', unknown ? TEXT.queueUnknownLabel : TEXT.queueLabel);
          if (unknown) stateLabel.dataset.state = 'unknown';
          li.append(stateLabel, element(document, 'span', 'resident-handoff-queue-text', item.text));
          const remove = element(document, 'button', 'resident-handoff-button', TEXT.remove);
          remove.type = 'button';
          remove.setAttribute('aria-label', `${unknown ? '届いたか確認できない文' : '送信待ちの文'}を取り消す: ${item.text.slice(0, 30)}`);
          remove.addEventListener('click', () => handlers.onRemove(item.id));
          li.append(remove);
          return li;
        }));
      }
      compose.hidden = !dockInfo.compose;
      label.textContent = dockInfo.switching ? TEXT.composeLabelSwitching : TEXT.composeLabelAfter;
      send.textContent = dockInfo.switching ? TEXT.composeSendSwitching : TEXT.composeSendAfter;
      if (!dockInfo.compose) error.hidden = true;
      lastKey = `${dockInfo.switching}`;
    }
    /** 状態を反映する。段階 2/2 に入った・出たときに、focusHooks へ知らせる（フォーカスの移し方は呼び出し側が決める）。 */
    function update(state, hooks = {}) {
      lastState = state;
      const nextPhase = info(state)?.phase || null;
      const before = phase;
      phase = nextPhase;
      render();
      if (before !== 'switching' && nextPhase === 'switching' && hooks.onEnterSwitching) hooks.onEnterSwitching();
      if (before === 'switching' && nextPhase !== 'switching' && hooks.onLeaveSwitching) hooks.onLeaveSwitching();
    }
    textarea.addEventListener('input', () => { draftRevision += 1; handlers.setDraft(textarea.value); render(); });
    send.addEventListener('click', async () => {
      if (sending) return; // 返事を待つ間の連打は受け付けない。
      const value = textarea.value;
      if (!value.trim()) { error.textContent = TEXT.errors.invalid; error.hidden = false; return; }
      sending = true;
      const revision = draftRevision;
      send.setAttribute('aria-disabled', 'true');
      const switching = dock.dataset.switching === 'true';
      let result;
      try { result = await (switching ? handlers.onAdd(value) : handlers.onSendNow(value)); } catch (_) { result = { ok: false, reason: 'failed' }; }
      sending = false;
      send.removeAttribute('aria-disabled');
      if (result?.ok) {
        // 変更が無いときだけ空にする。返事を待つ間に足した文字・書き換えた文は、そのまま残す。
        if (draftRevision === revision) textarea.value = '';
        handlers.setDraft(textarea.value);
        error.hidden = true;
        render();
        if (switching && typeof textarea.focus === 'function') textarea.focus();
        return;
      }
      error.textContent = TEXT.errors[result?.reason] || TEXT.errors.failed;
      error.hidden = false;
      render();
    });
    /** 端末へ届いて止められた入力を、書く欄へ足す。 */
    function appendInput(data) {
      const next = applyTerminalInput(textarea.value, data);
      if (next === textarea.value) return;
      draftRevision += 1;
      textarea.value = next;
      handlers.setDraft(next);
      render();
    }
    return { element: band, dock, update, appendInput, textarea, send, queue, queueNote, error, retry, dismiss, settings, hasDraft: () => textarea.value.trim() !== '' };
  }

  return { TEXT, info, isHandingOff, subtitleFor, cardFailureText, bandModel, dockModel, doneTitle, applyTerminalInput, createBand };
});
