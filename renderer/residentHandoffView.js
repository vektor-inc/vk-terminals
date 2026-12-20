// 常駐エージェントの会話の引き継ぎ（#731）の画面部品。ペイン上部の案内の帯と、見出し・カードの文言の判断を持つ。
// 本文・要点・預かった文はすべて textContent で入れ、HTML としては解釈しない。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ResidentHandoffView = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // 書く欄に入れられる文字数（欄の maxLength と、止めた入力を欄へ移す判定で同じ値を使う）。
  const MAX_DRAFT_CHARS = 4000;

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
    requestUnconfirmedText: '会話の入力欄を確かめて、依頼の文が残っていれば消してください。そのあと「今すぐやり直す」を押すと、入力欄が空か確かめて、自動の引き継ぎを再開します。押すまで、自動の引き継ぎは始めません。',
    retryRefused: Object.freeze({
      'input-not-empty': '会話の入力欄にまだ文字があります。消してから、もう一度「今すぐやり直す」を押してください。',
      unconfirmed: '会話の入力欄が空か確かめられませんでした。会話の画面を確かめて、もう一度「今すぐやり直す」を押してください。',
    }),
    // 理由が上の 2 つ以外のとき（保存できなかった・常駐エージェントが使えない・引き継ぎの最中・応答がない）も、押したのに何も起きないように見せない。
    retryRefusedGeneric: '今は始められません。少し待ってから、もう一度「今すぐやり直す」を押してください。',
    heldOverflow: '入力が長すぎるため、一部を預かれませんでした。引き継ぎが済んでから、もう一度入力してください。',
    inputTooLong: `止めていた入力が長く、欄に入りきりません（${MAX_DRAFT_CHARS.toLocaleString('en-US')} 文字まで）。欄の文を送るか短くすると、続きを入れます。`,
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
    const overflow = state.heldInputOverflow === true;
    if (!phase && !notice && !pending.length && !held && !overflow) return null;
    return { phase, notice, overflow, autoStopped: state.handoffAutoStopped === true, pending, held, noticeAt: Number.isFinite(state.handoffNoticeAt) ? state.handoffNoticeAt : null };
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
    if (notice === 'request-unconfirmed') return { kind: 'unconfirmed', title: TEXT.requestUnconfirmedTitle, text: TEXT.requestUnconfirmedText, retry: true, dismiss: false }; // 閉じても自動では再開しないが、出口は「今すぐやり直す」に一本化する。
    if (notice === 'halted') return { kind: 'halted', title: TEXT.haltedTitle, text: TEXT.haltedText, retry: false, dismiss: true, settings: true };
    return null;
  }

  /**
   * ペイン下部（端末の入力欄の位置）の欄の中身。段階 2/2 は書く欄を出し、終わったあとも書きかけ（draft）か送信待ちがあれば残す。
   * @param {object|null} state
   * @param {boolean} hasDraft 書く欄に書きかけがあるか
   * @param {boolean} [screenOverflow] 止めていた入力が欄に入りきらず、欄の外で待っているか
   * @returns {{compose: boolean, switching: boolean, pending: Array}|null}
   */
  function dockModel(state, hasDraft, screenOverflow = false) {
    const value = info(state);
    const switching = value?.phase === 'switching';
    const pending = value ? value.pending : [];
    const overflow = value?.overflow === true || screenOverflow === true;
    if (!switching && !hasDraft && !pending.length && !overflow) return null;
    return { compose: switching || hasDraft, switching, pending, overflow };
  }

  /**
   * 端末へ届いて止められた入力を、書く欄へ入れる文に直す。文字・貼り付けた文・ファイルの場所だけを残し、
   * 矢印などのエスケープ列と Enter は捨てる（Enter は自動の送信になるため入れない）。Backspace は直前の 1 文字を消す。
   * 欄の上限（MAX_DRAFT_CHARS）では切らない。入りきるかは fitsDraft で確かめ、入りきらない入力は欄へ入れずに知らせる（createDraftStore の addInput）。
   * @param {string} current 欄の今の文
   * @param {string} data 端末への入力
   * @returns {string} 新しい文（上限で切らない）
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
    return out.replace(/\n{3,}/g, '\n\n');
  }
  /** 文字数の数え方。送信側（utils/paneSend.js の normalizeDeliveryText）と同じく、コードポイント単位（Array.from(text).length）で数える。 */
  const countChars = text => Array.from(String(text)).length;
  /** 欄に入る長さか（送信側と同じ数え方）。欄の textarea には maxLength を付けない（ブラウザーは UTF-16 の単位で数え、途中で切るため）。 */
  const fitsDraft = text => countChars(text) <= MAX_DRAFT_CHARS;

  /**
   * 書く欄の下書きを、エージェント単位で持つ共有の入れ物。本文・改訂番号・送信中の状態をここに置き、欄の部品（描き直しで作り直される）には持たせない。
   * 欄は更新の通知で、ここの本文へ合わせる。送信に成功したとき、送信の前から改訂番号が変わっていなければ（利用者が書き換えていなければ）だけ、本文を空にする。
   * 通知先は弱い参照で持つ（作り直されて使われなくなった欄が残らないように）。
   */
  function createDraftStore() {
    const refs = new Set();
    const store = {
      text: '', revision: 0, sending: false,
      // 欄に入りきらず、欄の外で待っている入力（先頭から順に、入るようになったら入れる）。空でない間は、知らせを出す。欄を空けても入らない入力は、待たせずに預からない（tooLong）。
      backlog: [], tooLong: false,
      // 「今すぐやり直す」の途中かどうかと、断られた理由（理由の種類 = 帯の種類つき）。帯が作り直されても同じ通知なら復元する。
      // noticeKind は、いま出している帯の種類（通知の識別子）。理由の消去と、遅れて返った結果の採否は、これで決める（欄の部品の描き直しでは変えない）。
      retrying: false, retryNote: '', retryNoteKind: null, noticeKind: null,
      subscribe(listener) { refs.add(new WeakRef(listener)); },
      /** 通知先から外す（破棄する欄が、共有の入れ物から通知を受けないように）。 */
      unsubscribe(listener) { for (const ref of [...refs]) { const target = ref.deref(); if (!target || target === listener) refs.delete(ref); } },
      notify() { for (const ref of [...refs]) { const listener = ref.deref(); if (listener) listener(); else refs.delete(ref); } },
      setText(text) { store.text = String(text); store.revision += 1; store.flushBacklog(); store.notify(); },
      /**
       * 止めていた入力（1 回の入力）を欄へ足す。途中で切らない。
       * 空の欄にも入らない長さなら、待たせずに預からず、知らせる（tooLong）。既存の下書きを含めて入りきらないだけなら、待たせて、知らせる（欄を空ければ入る）。
       * @returns {'added'|'waiting'|'too-long'}
       */
      addInput(data) {
        if (!fitsDraft(applyTerminalInput('', data))) { store.tooLong = true; store.notify(); return 'too-long'; }
        store.backlog.push(data);
        store.flushBacklog();
        store.notify();
        return store.backlog.length ? 'waiting' : 'added';
      },
      /** 待っている入力を、入るものから順に欄へ入れる（順序は変えない）。 */
      flushBacklog() {
        while (store.backlog.length) {
          const next = applyTerminalInput(store.text, store.backlog[0]);
          if (!fitsDraft(next)) break;
          store.backlog.shift();
          if (next !== store.text) { store.text = next; store.revision += 1; }
        }
      },
      overflow() { return store.backlog.length > 0; },
      /** 欄の近くに、入りきらなかった入力の知らせを出すか（預からなかった入力か、待っている入力がある）。 */
      hasNotice() { return store.tooLong || store.backlog.length > 0; },
      /**
       * 帯の種類（通知の識別子）を知らせる。種類が変わったら、前の種類の理由を消す（同じ種類のままなら残す）。帯を出さないときは null。
       * 段階 2/2 でなくなったら（引き継ぎが終わった）、預からなかった入力の知らせも下ろす。状態の通知を受けた欄（update）だけが呼ぶ。
       */
      setNotice(kind, { switching = true } = {}) {
        store.noticeKind = kind;
        if (store.retryNoteKind !== null && store.retryNoteKind !== kind) { store.retryNote = ''; store.retryNoteKind = null; }
        if (!switching) store.tooLong = false;
      },
      /**
       * 書く欄へ直接貼り付けた文（1 回の貼り付け）を、端末から預かった入力と同じ扱いで入れる。途中で切らない。
       * 貼り付けだけで上限を超えるなら全文を拒否して知らせる。選択範囲を置き換えたあとに収まるなら、その位置へ入れる。欄を空ければ入る長さなら、全文を待たせて知らせる。
       * @param {string} pasted 貼り付けた文
       * @param {number} start 置き換える範囲の始まり（欄の文の UTF-16 の位置）
       * @param {number} end 置き換える範囲の終わり
       * @returns {{result: 'inserted'|'waiting'|'too-long', caret?: number}}
       */
      pasteInto(pasted, start, end) {
        const unit = applyTerminalInput('', `\x1b[200~${String(pasted)}\x1b[201~`);
        if (!fitsDraft(unit)) { store.tooLong = true; store.notify(); return { result: 'too-long' }; }
        const length = store.text.length;
        const from = Math.min(Math.max(Number.isFinite(start) ? start : length, 0), length);
        const to = Math.min(Math.max(Number.isFinite(end) ? end : from, from), length);
        const next = store.text.slice(0, from) + unit + store.text.slice(to);
        if (!store.backlog.length && fitsDraft(next)) { store.text = next; store.revision += 1; store.notify(); return { result: 'inserted', caret: from + unit.length }; }
        store.backlog.push(`\x1b[200~${String(pasted)}\x1b[201~`); // 待っている入力があるときは、順序を保つため、あとに並べる。
        store.flushBacklog();
        store.notify();
        return { result: store.backlog.length ? 'waiting' : 'inserted' };
      },
      /** 打鍵・日本語の確定で上限を超えたとき、その入力は受けず（欄は直前のまま）、知らせる。 */
      rejectTyping() { store.tooLong = true; store.notify(); },
      holds(text) { return store.backlog.some(chunk => chunk.includes(text)); },
      /** 断られた理由を出す。押した時点の帯の種類（kind）が、いまの帯の種類と同じときだけ採る（遅れて返った結果を、別の帯に出さない）。空にするのは、いつでもよい。 */
      setRetryNote(text, kind) {
        const note = String(text || '');
        if (note && kind !== store.noticeKind) return;
        store.retryNote = note;
        store.retryNoteKind = note ? kind : null;
        store.notify();
      },
      setRetrying(value) { store.retrying = value === true; store.notify(); },
      /** 送信の前に控えた改訂番号のまま変わっていなければ、本文を空にする。 */
      clearIfUnchanged(revision) {
        if (store.revision !== revision) return false;
        store.text = '';
        store.revision += 1;
        store.flushBacklog();
        store.notify();
        return true;
      },
      setSending(value) { store.sending = value === true; store.notify(); },
    };
    return store;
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
   * @param {{agentId: string, onOpenSettings?: () => void, draft?: ReturnType<typeof createDraftStore>, onRetry: () => Promise<{ok: boolean, reason?: string}>|void, onDismiss: () => void,
   *   onAdd: (text: string) => Promise<{ok: boolean, reason?: string}>, onSendNow: (text: string) => Promise<{ok: boolean, reason?: string}>,
   *   onRemove: (itemId: string) => void}} handlers
   */
  function createBand(document, handlers) {
    const band = element(document, 'section', 'resident-handoff-band');
    band.setAttribute('role', 'group');
    band.setAttribute('aria-label', '会話の引き継ぎ');
    const draft = handlers.draft || createDraftStore(); // 描き直しで欄が作り直されても、下書きは共有の入れ物に残る。
    const body = element(document, 'div', 'resident-handoff-body');
    const title = element(document, 'p', 'resident-handoff-title');
    const text = element(document, 'p', 'resident-handoff-text');
    const retryNote = element(document, 'p', 'resident-handoff-text resident-handoff-retry-note');
    retryNote.setAttribute('role', 'alert');
    retryNote.hidden = true;
    body.append(title, text, retryNote);
    const actions = element(document, 'div', 'resident-handoff-actions');
    const retry = element(document, 'button', 'resident-handoff-button', TEXT.retry);
    retry.type = 'button';
    const dismiss = element(document, 'button', 'resident-handoff-button', TEXT.dismiss);
    dismiss.type = 'button';
    const settings = element(document, 'button', 'resident-handoff-button', TEXT.openSettings);
    settings.type = 'button';
    actions.append(retry, settings, dismiss);
    band.append(body, actions);
    // 「今すぐやり直す」の途中かどうかと、断られた理由は、下書きと同じ共有の入れ物（draft）に持つ。帯が作り直されても、同じ通知の間は復元される。
    retry.addEventListener('click', async () => {
      if (draft.retrying) return;
      draft.retryNote = ''; draft.retryNoteKind = null; // 押した時点で前の理由は消す（始まれば消えたまま、始められなければ新しい理由を出す）。
      draft.setRetrying(true);
      const kindAtClick = draft.noticeKind;
      let result;
      try { result = await handlers.onRetry(); } catch (_) { result = { ok: false, reason: 'failed' }; }
      draft.retrying = false;
      // 確かめられなかったときは、案内と操作を残し、理由を知らせる。
      const refused = result && result.ok === true ? '' : (result && TEXT.retryRefused[result.reason]) || TEXT.retryRefusedGeneric;
      draft.setRetryNote(refused, kindAtClick);
    });
    dismiss.addEventListener('click', () => { draft.setRetryNote('', null); handlers.onDismiss(); }); // 帯を閉じたら、理由も消す。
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
    textarea.placeholder = TEXT.composePlaceholder;
    textarea.value = draft.text;
    const send = element(document, 'button', 'resident-handoff-button', TEXT.composeSendSwitching);
    send.type = 'button';
    field.append(textarea, send);
    const queueNote = element(document, 'p', 'resident-handoff-queue-note', TEXT.queueUnknownNote);
    queueNote.hidden = true;
    // 知らせは 2 種類を別の行にする。預かれなかった入力の知らせ（上）と、欄に入りきらず待たせている入力の知らせ（下）。それぞれ自分の条件で出し入れし、両方必要なら 2 行並べる。
    const overflowNote = element(document, 'p', 'resident-handoff-error resident-handoff-overflow-note');
    overflowNote.setAttribute('role', 'alert');
    overflowNote.hidden = true;
    const waitingNote = element(document, 'p', 'resident-handoff-error resident-handoff-waiting-note', TEXT.inputTooLong);
    waitingNote.setAttribute('role', 'alert');
    waitingNote.hidden = true;
    const error = element(document, 'p', 'resident-handoff-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    compose.append(label, field, error);
    dock.append(queue, queueNote, overflowNote, waitingNote, compose);

    let lastState = null;
    let lastKey = '';
    // 送信・預け中の状態・下書きの本文・改訂番号は、共有の入れ物（draft）に持つ。送信に成功したとき、送信の前から改訂番号が変わっていなければ空にする（文字列の前方一致で見分けない）。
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
        // 「」で囲んだ操作名は 1 つのかたまりとして折り返し、名前の途中で行が変わらないようにする。
        const quoted = model.text.split(/(「[^」]+」)/).filter(Boolean);
        if (quoted.length > 1) text.replaceChildren(...quoted.map(part => (part.startsWith('「') ? element(document, 'span', 'resident-handoff-stage', part) : part)));
        else text.textContent = model.text;
        text.hidden = !model.text;
        retry.hidden = !model.retry;
        dismiss.hidden = !model.dismiss;
        settings.hidden = !model.settings || !handlers.onOpenSettings;
        actions.hidden = !model.retry && !model.dismiss && settings.hidden;
      }
      // 理由の文は、いまの帯の種類に付いたものだけを出す。ここでは共有の状態を変えない（消すのは setNotice・やり直し・閉じるだけ）。
      const note = model && draft.retryNoteKind === model.kind ? draft.retryNote : '';
      retryNote.textContent = note;
      retryNote.hidden = !note;
      if (draft.retrying) retry.setAttribute('aria-disabled', 'true'); else retry.removeAttribute('aria-disabled');
      if (textarea.value !== draft.text) textarea.value = draft.text;
      if (draft.sending) send.setAttribute('aria-disabled', 'true'); else send.removeAttribute('aria-disabled');
      const dockInfo = dockModel(lastState, draft.text.trim() !== '' || draft.sending || draft.overflow(), draft.hasNotice());
      dock.hidden = !dockInfo;
      if (!dockInfo) { error.hidden = true; overflowNote.hidden = true; waitingNote.hidden = true; return; }
      dock.dataset.switching = dockInfo.switching ? 'true' : 'false';
      const showTooLong = lastState?.heldInputOverflow === true || draft.tooLong;
      overflowNote.hidden = !showTooLong;
      if (showTooLong) {
        // 「引き継ぎが済んでから、」は 1 つのかたまりとして折り返し、語句の途中で行が変わらないようにする。
        overflowNote.replaceChildren(...TEXT.heldOverflow.split(/(引き継ぎが済んでから、)/).filter(Boolean).map(part => (part === '引き継ぎが済んでから、' ? element(document, 'span', 'resident-handoff-stage', part) : part)));
      }
      waitingNote.hidden = !draft.overflow();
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
    /** 共有の下書きの変化に合わせる（弱い参照で通知されるため、欄の返り値に持たせて生かす）。 */
    function sync() { render(); }
    /** 状態を反映する。段階 2/2 に入った・出たときに、focusHooks へ知らせる（フォーカスの移し方は呼び出し側が決める）。 */
    function update(state, hooks = {}) {
      lastState = state;
      const nextPhase = info(state)?.phase || null;
      draft.setNotice(bandModel(state)?.kind || null, { switching: nextPhase === 'switching' });
      const before = phase;
      phase = nextPhase;
      render();
      if (before !== 'switching' && nextPhase === 'switching' && hooks.onEnterSwitching) hooks.onEnterSwitching();
      if (before === 'switching' && nextPhase !== 'switching' && hooks.onLeaveSwitching) hooks.onLeaveSwitching();
    }
    // 本文と改訂番号を共有の入れ物へ。通知で、ほかの欄（作り直す前の欄を含む）も合わせる。
    // 上限（送信側と同じ数え方で 4,000 文字）を超える打鍵・日本語の確定は、黙って切らず、欄を直前の文へ戻して知らせる。変換中は触らず、確定のあとに判定する。
    let composing = false;
    let caret = 0;
    function reconcileTyping() {
      if (!fitsDraft(textarea.value)) {
        textarea.value = draft.text;
        if (typeof textarea.setSelectionRange === 'function') textarea.setSelectionRange(Math.min(caret, draft.text.length), Math.min(caret, draft.text.length));
        draft.rejectTyping();
        return;
      }
      caret = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : textarea.value.length;
      draft.setText(textarea.value);
    }
    textarea.addEventListener('input', event => { if (event?.isComposing || composing) return; reconcileTyping(); });
    textarea.addEventListener('compositionstart', () => { composing = true; });
    textarea.addEventListener('compositionend', () => { composing = false; reconcileTyping(); });
    // 直接貼り付けた文は、ブラウザーに途中で切らせず、端末から預かった入力と同じ規則（全文を入れる・全文を待たせる・全文を拒否する）で扱う。
    textarea.addEventListener('paste', event => {
      const pasted = event?.clipboardData?.getData ? event.clipboardData.getData('text') : null;
      if (typeof pasted !== 'string') return; // 取れないときは、既定の処理に任せる（欄の上限は input で確かめる）。
      event.preventDefault();
      if (!pasted) return;
      const outcome = draft.pasteInto(pasted, textarea.selectionStart, textarea.selectionEnd);
      if (outcome.result === 'inserted' && Number.isFinite(outcome.caret) && typeof textarea.setSelectionRange === 'function') { textarea.value = draft.text; textarea.setSelectionRange(outcome.caret, outcome.caret); caret = outcome.caret; }
    });
    send.addEventListener('click', async () => {
      if (draft.sending) return; // 返事を待つ間の連打は、どの欄からも受け付けない。
      const value = draft.text;
      if (!value.trim()) { error.textContent = TEXT.errors.invalid; error.hidden = false; return; }
      const revision = draft.revision;
      draft.setSending(true);
      const switching = dock.dataset.switching === 'true';
      let result;
      try { result = await (switching ? handlers.onAdd(value) : handlers.onSendNow(value)); } catch (_) { result = { ok: false, reason: 'failed' }; }
      draft.sending = false;
      if (result?.ok) {
        // 変更が無いときだけ空にする（共有の改訂番号が送信のときと同じなら）。返事を待つ間に足した文字・書き換えた文は、そのまま残す。欄が作り直されていても同じ。
        draft.clearIfUnchanged(revision);
        error.hidden = true;
        render();
        if (switching && typeof textarea.focus === 'function') textarea.focus();
        return;
      }
      draft.notify();
      error.textContent = TEXT.errors[result?.reason] || TEXT.errors.failed;
      error.hidden = false;
      render();
    });
    /** 端末へ届いて止められた入力を、書く欄へ足す。 */
    function appendInput(data) { draft.addInput(data); }
    draft.subscribe(sync);
    /** 欄を破棄するとき（ペインの描き直しで作り直すとき）に呼ぶ。共有の入れ物からの通知を受けなくする。 */
    function destroy() { draft.unsubscribe(sync); }
    return { element: band, dock, update, destroy, appendInput, textarea, send, queue, queueNote, overflowNote, waitingNote, error, retry, dismiss, settings, retryNote, sync, hasDraft: () => draft.text.trim() !== '' };
  }

  return { TEXT, MAX_DRAFT_CHARS, countChars, fitsDraft, createDraftStore, info, isHandingOff, subtitleFor, cardFailureText, bandModel, dockModel, doneTitle, applyTerminalInput, createBand };
});
