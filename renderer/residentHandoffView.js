// 常駐エージェントの会話の引き継ぎ（#731）と起動し直し（#840）の画面部品。ペイン上部の案内の帯・下部の欄と、見出し・カードの文言の判断を持つ。
// 本文・要点・預かった文はすべて textContent で入れ、HTML としては解釈しない。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ResidentHandoffView = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // 書く欄に入れられる文字数（欄の maxLength と、止めた入力を欄へ移す判定で同じ値を使う）。
  const MAX_DRAFT_CHARS = 4000;

  // 入力欄の罫線が画面の外へ押し出されないよう、端末の領域を残す。
  const TERMINAL_RESERVE_PX = 140;

  /** 表示中の本文の上限。狭いときは本文50pxを優先する。 */
  function bodyHeightLimit(paneHeight, others, chrome) {
    return Math.max(50, paneHeight - others - TERMINAL_RESERVE_PX - chrome);
  }

  /** あふれた本文だけをキーボードで読める領域にする。読んでいる間は属性を保つ。 */
  function syncBodyRegion(body, document, label = '引き継ぎの案内の本文') {
    if (body.scrollHeight > body.clientHeight + 1) {
      body.setAttribute('tabindex', '0');
      body.setAttribute('role', 'region');
      body.setAttribute('aria-label', label);
    } else if (document.activeElement !== body) {
      for (const name of ['tabindex', 'role', 'aria-label']) body.removeAttribute(name);
    }
  }

  /** 新しい結果か帯の変更のときだけ、読む位置を合わせる。 */
  function syncBodyScroll(body, retryNote, kind, note, previous, restore = false) {
    if (kind !== previous.kind && !(previous.kind === null && note)) body.scrollTop = 0;
    // 短い結果は末尾までしか送れない。空白を足して本文の見た目を変えない。
    else if (note && note !== previous.note) body.scrollTop += retryNote.getBoundingClientRect().top - body.getBoundingClientRect().top;
    else if (restore) body.scrollTop = previous.scrollTop || 0;
    previous.scrollTop = body.scrollTop;
    previous.kind = kind;
    previous.note = note;
  }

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
    haltedText: '常に読み込む知識が大きいときに起こります。自動の引き継ぎは止めました。「設定」タブの「常駐エージェント（β）」で引き継ぐタイミングを上げるか、「常駐エージェント（β）」見出しの歯車で知識を見直してください。',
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
      'input-not-empty': '会話の入力欄にまだ文字があります。\n文字を消してから、もう一度「今すぐやり直す」を押してください。',
      busy: '会話の処理が動いているため、入力欄を確かめられませんでした。\n処理（裏の作業を含む）が終わってから、もう一度「今すぐやり直す」を押してください。',
      unsettled: '会話の画面の表示が変わり続けているため、入力欄を確かめられませんでした。\n数秒待ってから、もう一度「今すぐやり直す」を押してください。',
      waiting: '会話が確認を待っているため、入力欄を確かめられませんでした。\n会話の画面で確認に答えてから、もう一度「今すぐやり直す」を押してください。',
      unconfirmed: '会話の入力欄が空か、画面から確かめられませんでした。\n会話の入力欄が画面に出ている状態で、数秒待ってから、もう一度「今すぐやり直す」を押してください。',
      'save-failed': '状態を保存できなかったため、やり直しを始められませんでした。\n少し待ってから、もう一度「今すぐやり直す」を押してください。',
    }),
    retryRefusedGeneric: '今は始められません。少し待ってから、もう一度「今すぐやり直す」を押してください。',
    heldOverflow: '入力が長すぎるため、一部を預かれませんでした。引き継ぎが済んでから、もう一度入力してください。',
    remove: '取り消す',
    subtitleHandoff: '要点を新しい会話へ引き継いでいます…',
    cardFailed: '会話を引き継げませんでした。元の会話はそのまま使えます。',
    cardStopped: '自動のやり直しは止めています。',
    cardHalted: '引き継いだ直後から会話の量が基準を超えているため、自動の引き継ぎを止めました。',
    errors: Object.freeze({
      full: '預かれる文は 10 件までです。届くまで待ってから預けてください。',
      invalid: '空の文・長すぎる文・使えない文字を含む文は預かれません。',
      'not-switching': '引き継ぎはもう終わっています。「送る」で送ってください。',
      'restart-ended': '起動し直しはもう終わっています。「送る」で送ってください。',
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

  // 起動し直し（#840）の文言。
  const RESTART_TEXT = Object.freeze({
    badge: '起動し直し中',
    title: '起動し直しています',
    slowTitle: '起動し直しています（時間がかかっています）',
    unconfirmedTitle: '起動できたか確認できません',
    failedTitle: '起動し直せませんでした',
    definitionText: '保存した定義を反映しています。入力した文字は、ペインの下の欄で預かります。',
    exitText: 'AI が終了したため、もう一度起動しています。入力した文字は、ペインの下の欄で預かります。',
    otherText: '入力した文字は、ペインの下の欄で預かります。',
    slowText: 'やめるときは、左のサイドバーでこの常駐エージェントの「停止」を押してください。入力した文字は、ペインの下の欄で預かります。',
    unconfirmedText: 'サイドバーで「停止」を押してから「再開」を押してください。入力した文字は、ペインの下の欄で預かっています。',
    openDefinition: '定義を開く',
    composeLabel: '起動し直しが済んだら届ける文',
    heldOverflow: '入力が長すぎるため、預かれませんでした。起動し直しが済んでから、もう一度入力してください。',
    bandLabel: '起動し直し',
    bodyLabel: '起動し直しの案内の本文',
    dockLabel: '起動し直しの間に送る文',
  });
  const ENGINE_NAMES = Object.freeze({ claude: 'Claude Code', codex: 'Codex' });
  /** 起動し直せなかったあとに、切り替える前の会話が残っているときの案内。 */
  const keptConversationText = engine => `元の会話は残っています。エンジンを ${ENGINE_NAMES[engine]} に戻して保存すると、続きから始められます。`;

  const RESTART_HELP = '左のサイドバーで、この常駐エージェントの「停止」を押してから「再開」を押してください。会話は残りますが、入力欄の送っていない文字は消え、動いている処理は中断されます。帯が残っていたら「今すぐやり直す」を押してください。';
  const RETRY_HELP = {
    'input-not-empty': '文字が見えないときは、空白や改行が残っていることがあります。消せないときは、左のサイドバーでこの常駐エージェントの「停止」を押してから「再開」を押してください。入力欄の送っていない文字は消えます。',
    busy: '処理を中断してよければ、' + RESTART_HELP.replace('入力欄の送っていない文字は消え、動いている処理は中断されます。', '入力欄の送っていない文字も消えます。'),
    unsettled: '何度押しても変わらないときは、' + RESTART_HELP,
    waiting: '答える確認が見当たらないときは、' + RESTART_HELP,
    unconfirmed: '何度押しても変わらないときは、' + RESTART_HELP,
    'save-failed': '繰り返すときは、ディスクの空き容量を確かめてください。',
  };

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
    const stopping = state.status === 'stopped' || state.status === 'stopping';
    const restart = !stopping && state.restartHold ? state.restartHold : null;
    const restartFailed = state.status === 'error' && state.restartFailed ? state.restartFailed : null;
    if (!phase && !notice && !pending.length && !held && !restart && !restartFailed) return null;
    return { phase, notice, restart, restartFailed, autoStopped: state.handoffAutoStopped === true, pending, held, noticeAt: Number.isFinite(state.handoffNoticeAt) ? state.handoffNoticeAt : null };
  }

  /** 引き継ぎ中か（見出し・カードの青い「引き継ぎ中」を出すか）。 */
  function isHandingOff(state) {
    return !!info(state)?.phase;
  }

  /** カードの 2 行目に出す文（引き継ぎ中だけ）。 */
  function subtitleFor(state) {
    return info(state)?.phase ? TEXT.subtitleHandoff : '';
  }

  /** カードの失敗の文（引き継ぎの失敗・止めた知らせ）。無ければ ''。起動し直しの間は隠す。 */
  function cardFailureText(state) {
    const notice = info(state)?.restart ? null : info(state)?.notice;
    if (notice === 'failed') return TEXT.cardFailed + (state.handoffAutoStopped === true ? TEXT.cardStopped : '');
    if (notice === 'halted') return TEXT.cardHalted;
    return '';
  }

  // 起動し直しの間の帯。段階（stage）が先で、始まったばかりの間は理由で文を分ける。
  function restartBandModel({ stage, cause }) {
    const model = (kind, title, text) => ({ kind, title, text, retry: false, dismiss: false, restart: true });
    if (stage === 'unconfirmed') return model('unconfirmed', RESTART_TEXT.unconfirmedTitle, RESTART_TEXT.unconfirmedText);
    if (stage === 'slow') return model('progress', RESTART_TEXT.slowTitle, RESTART_TEXT.slowText);
    return model('progress', RESTART_TEXT.title, cause === 'definition' ? RESTART_TEXT.definitionText : cause === 'exit' ? RESTART_TEXT.exitText : RESTART_TEXT.otherText);
  }

  /**
   * ペイン上部の帯（案内だけ）の中身を決める。出すものが無ければ null。預かった文・書く欄は下部の欄（dockModel）が持つ。
   * @returns {{kind: string, title: string, text: string, retry: boolean, dismiss: boolean, settings?: boolean}|null}
   */
  function bandModel(state) {
    const value = info(state);
    if (!value) return null;
    const { phase, notice, restart, restartFailed } = value;
    // 優先順位: 起動し直しの失敗（異常） > 引き継ぎ中 > 起動し直し中 > 引き継ぎの知らせ。
    if (restartFailed) {
      const kept = ENGINE_NAMES[restartFailed.keptEngine] ? restartFailed.keptEngine : null;
      return { kind: 'failed', title: RESTART_TEXT.failedTitle, text: [state.error, kept && keptConversationText(kept)].filter(Boolean).join('\n'),
        retry: false, dismiss: false, restart: true, ...(kept ? { definition: true } : {}) };
    }
    if (phase === 'summarizing') return { kind: 'progress', title: TEXT.summarizingTitle, text: TEXT.summarizingText, retry: false, dismiss: false };
    if (phase === 'switching') return { kind: 'progress', title: TEXT.switchingTitle, text: TEXT.switchingText, retry: false, dismiss: false };
    if (restart) return restartBandModel(restart);
    if (notice === 'done') return { kind: 'done', title: doneTitle(value.noticeAt), text: TEXT.doneText, retry: false, dismiss: true };
    if (notice === 'cancelled') return { kind: 'cancelled', title: TEXT.cancelledTitle, text: '', retry: false, dismiss: true };
    if (notice === 'failed') return { kind: 'failed', title: TEXT.failedTitle, text: value.autoStopped ? TEXT.failedStopped : TEXT.failedText, retry: true, dismiss: true };
    if (notice === 'request-unconfirmed') return { kind: 'unconfirmed', title: TEXT.requestUnconfirmedTitle, text: TEXT.requestUnconfirmedText, retry: true, dismiss: false }; // 閉じても自動では再開しないが、出口は「今すぐやり直す」に一本化する。
    if (notice === 'halted') return { kind: 'halted', title: TEXT.haltedTitle, text: TEXT.haltedText, retry: false, dismiss: true, settings: true };
    return null;
  }

  /**
   * ペイン下部（端末の入力欄の位置）の欄の中身。段階 2/2 は書く欄を出し、終わったあとも書きかけ（draft）か送信待ちがあれば残す。
   * 起動し直しの間は、書きかけができてから（最初の文字が打たれてから）書く欄を出す。
   * @param {object|null} state
   * @param {boolean} hasDraft 書く欄に書きかけがあるか
   * @param {boolean} [screenOverflow] 預からなかった入力の知らせを出すか（共有の入れ物が決める）
   * @returns {{compose: boolean, switching: boolean, pending: Array}|null}
   */
  function dockModel(state, hasDraft, screenOverflow = false) {
    const value = info(state);
    const restart = !!value?.restart && !value.phase;
    const handoff = value?.phase === 'switching';
    const pending = value ? value.pending : [];
    const overflow = screenOverflow === true;
    if (!handoff && !hasDraft && !pending.length && !overflow) return null;
    // switching: 「済んだら送る」で預ける間（引き継ぎの段階 2/2 と、起動し直しの間）。
    return { compose: handoff || hasDraft, switching: handoff || restart, pending, overflow, ...(restart ? { restart: true } : {}) };
  }

  const PASTE_START = '\x1b[200~';
  const PASTE_END = '\x1b[201~';
  /** 貼り付けた文の改行コード（CRLF・CR）を LF にそろえる（欄に入る形。文字数の判定にも、この形を使う）。 */
  const normalizeNewlines = text => String(text).replace(/\r\n?/g, '\n');
  /**
   * 端末へ届いて止められた入力を、書く欄へ入れたあとの文に直す。
   * 貼り付け（開始印と終了印で囲まれた 1 通）は、本文の改行を LF にそろえ、表示や送信に危険な制御文字（タブと改行以外）だけを除いて、そのまま足す（制御列の解釈・連続改行の圧縮はしない）。
   * それ以外（打鍵）は、文字・ファイルの場所だけを残し、矢印などのエスケープ列と Enter は捨てる（Enter は自動の送信になるため入れない）。Backspace は直前の 1 文字を消す。
   * 欄の上限（MAX_DRAFT_CHARS）では切らない。入りきるかは fitsDraft で確かめ、入りきらない入力は欄へ入れずに知らせる（createDraftStore の admit）。
   * @param {string} current 欄の今の文
   * @param {string} data 端末への入力
   * @returns {string} 新しい文（上限で切らない）
   */
  function applyTerminalInput(current, data) {
    if (typeof data !== 'string') return current;
    if (data.length >= PASTE_START.length + PASTE_END.length && data.startsWith(PASTE_START) && data.endsWith(PASTE_END)) {
      const body = normalizeNewlines(data.slice(PASTE_START.length, data.length - PASTE_END.length));
      return current + Array.from(body).filter(ch => ch === '\n' || ch === '\t' || (ch >= ' ' && ch !== '\x7f')).join('');
    }
    const cleaned = data.replace(/\x1b\[20[01]~/g, '').replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '').replace(/\x1bO./g, '').replace(/\x1b./g, '');
    let out = current;
    for (const ch of Array.from(cleaned)) {
      if (ch === '\x7f' || ch === '\b') out = Array.from(out).slice(0, -1).join('');
      else if (ch !== '\r' && ch !== '\n' && (ch === '\t' || ch >= ' ')) out += ch; // Enter は入れない（自動の送信にしない）。
    }
    return out;
  }
  /** 端末の keydown が、利用者の打鍵か。修飾キーだけの押下は数えない（端末の自動応答は keydown に出ないので、onData ではなく要素のイベントで拾う）。 */
  const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'OS', 'Hyper', 'Super', 'Symbol', 'SymbolLock']);
  const isUserKeystroke = event => !!event && typeof event.key === 'string' && !MODIFIER_KEYS.has(event.key);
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
      // 読んだ結果と位置は、帯の部品を作り直しても残す。
      bodyScroll: { kind: null, note: '', scrollTop: 0 },
      // 預からなかった入力の知らせを出すか。欄に入りきらない入力は、待たせずに、その 1 回の入力をまるごと預からず、知らせる。
      tooLong: false,
      // 預からなかった入力の知らせを出した回数。送信を押した時点より後に出た知らせか（応答を待つ間に新しく出たか）を見分ける。
      noticeSerial: 0,
      // 直前の段階が 2/2 だったか。知らせは、2/2 から実際に抜けた 1 回だけ下ろす（欄の作り直し・初回の描画では下ろさない）。
      inSwitching: false,
      // 変換中に送信が受理されたとき、その本文（欄が受理済みの文を戻さないため。変換の終わりの共通処理で、全文が同じままなら空にする）。
      accepted: null,
      // 「今すぐやり直す」の途中かどうかと、断られた理由（理由の種類 = 帯の種類つき）。帯が作り直されても同じ通知なら復元する。
      // noticeKind は、いま出している帯の種類（通知の識別子）。理由の消去と、遅れて返った結果の採否は、これで決める（欄の部品の描き直しでは変えない）。
      retrying: false, retryCount: 0, retryAt: null, retryAnnouncement: '', retryNote: '', retryNoteKind: null, noticeKind: null,
      // 送信（「送る」「済んだら送る」）が断られた理由（TEXT.errors のキー。無ければ null）。理由を消すのは、次に「送る」を押したとき・欄で編集したとき・欄を閉じるときだけ。
      // lastSettle は直近の応答の記録（settleSerial の番号つき）。応答のあとの欄へのフォーカスの移し方を、いま画面にある欄が自分で決める。
      sendError: null, settleSerial: 0, lastSettle: null,
      subscribe(listener) { refs.add(new WeakRef(listener)); },
      /** 通知先から外す（破棄する欄が、共有の入れ物から通知を受けないように）。 */
      unsubscribe(listener) { for (const ref of [...refs]) { const target = ref.deref(); if (!target || target === listener) refs.delete(ref); } },
      // 通知（描画）。batch の中では保留し、まとめて最後に 1 回だけ出す（複数の変更の途中の状態を描画させない）。
      batchDepth: 0, batchDirty: false,
      notify() {
        if (store.batchDepth > 0) { store.batchDirty = true; return; }
        for (const ref of [...refs]) { const listener = ref.deref(); if (listener) listener(); else refs.delete(ref); }
      },
      /** 複数の変更を 1 つの出来事としてまとめる。通知は、いちばん外側が終わったときに（変更があれば）1 回だけ。 */
      batch(fn) {
        store.batchDepth += 1;
        try { return fn(); } finally {
          store.batchDepth -= 1;
          if (store.batchDepth === 0 && store.batchDirty) { store.batchDirty = false; store.notify(); }
        }
      },
      setText(text) { store.text = String(text); store.revision += 1; store.notify(); },
      /**
       * 預からなかった入力の知らせを下ろす条件は、ここの 1 つだけ。段階 2/2 でないときの知らせは、利用者が次の入力をするまで出す。
       * kind: 'edit'（欄での収まる編集。段階によらず下ろす）・'send'（「送る」の送信成功。段階 2/2 の最中は下ろさず、応答を待つ間に新しく出た知らせ＝since と番号が違うものも下ろさない）・'key'（そのペインの端末への打鍵・貼り付け。段階 2/2 の最中は下ろさない）。
       * 2/2 の最中の知らせは、2/2 から抜けたとき（setNotice）に下ろす。下ろしたら通知する（欄を閉じられるように。欄での編集は、続く setText が通知する）。
       */
      acknowledgeInput(kind, since) {
        if (!store.tooLong) return false;
        if (kind !== 'edit' && store.inSwitching) return false;
        if (kind === 'send' && since !== store.noticeSerial) return false;
        store.tooLong = false;
        if (kind !== 'edit') store.notify(); // 欄での編集は、続く setText が通知する（ここで通知すると、本文を書き換える前の値へ欄を戻してしまう）。
        return true;
      },
      /**
       * 入力の結果（欄に入ったあとの全文）を入れてよいか。収まれば真。収まらなければ、その 1 回の入力は預からず、知らせて偽を返す。
       * 端末からの入力・直接の貼り付け・打鍵・日本語の確定のすべてで、この 1 つの判定を使う（選択範囲を置き換えた結果で判定する）。
       */
      admit(next) {
        if (fitsDraft(next)) return true;
        store.tooLong = true;
        store.noticeSerial += 1;
        store.notify();
        return false;
      },
      /** 止めていた端末への入力（1 回の入力）を欄へ足す。途中で切らず、足したあとの全文が収まらなければ丸ごと預からない。 */
      addInput(data) {
        const next = applyTerminalInput(store.text, data);
        if (!store.admit(next)) return 'too-long';
        if (next !== store.text) { store.text = next; store.revision += 1; }
        store.notify();
        return 'added';
      },
      // 本体が入力を預からなかった出来事の連番を取り込む（取り込み済みの連番）。最初に見た連番は基準にするだけ（画面の読み直しで、古い拒否を新しい拒否と取り違えない）。
      rejectionSeen: null,
      // 作り直す前の帯と下の欄でフォーカスを持っていた部品（{ name, id?, start?, end?, direction? }。新しい帯が引き取る。無ければ null）。
      focusHandover: null,
      /** 本体の連番が増えていれば、新しい拒否として 1 回だけ知らせを出す（欄が拒否した入力と同じ tooLong・noticeSerial。表示と解除は acknowledgeInput と 2/2 から抜けたときだけ）。 */
      absorbRejections(seq) {
        if (!Number.isFinite(seq)) return;
        const seen = store.rejectionSeen;
        store.rejectionSeen = seq;
        if (seen === null || seq <= seen) return; // 初回の基準・変わらない・戻った（本体の作り直し）は、新しい拒否ではない。
        store.tooLong = true;
        store.noticeSerial += 1; // 通知はしない（呼び出し側の update が、状態を反映したあとで 1 回描く）。
      },
      /** 欄の近くに、預からなかった入力の知らせを出すか。 */
      hasNotice() { return store.tooLong; },
      // 日本語の変換中の状態は、破棄されうる欄ではなく、ここ（定義 ID ごとの共有の入れ物）に持つ。composer は変換中の欄の印（無ければ null）。
      // 変換中に端末から届いた入力（deferred）は、変換が終わる（または欄が破棄される）ときに、一度だけ下書きへ反映する（容量の待機列ではない）。
      composer: null, deferred: [],
      beginComposition(owner) { store.composer = owner; },
      isComposing(owner) { return store.composer !== null && (owner === undefined || store.composer === owner); },
      /** owner の変換を終える。owner の変換中でなければ何もせず偽。 */
      endComposition(owner) {
        if (store.composer !== owner) return false;
        store.composer = null;
        return true;
      },
      /** 端末から預かった入力を足す。変換中なら、終わるまで保留する。 */
      holdInput(data) {
        if (store.composer !== null) { store.deferred.push(data); return 'deferred'; }
        return store.addInput(data);
      },
      /**
       * 変換の終わりの共通処理。変換結果の照合（reconcile）・受理済み本文の消去・保留した入力の反映を 1 つの出来事として行い、通知は最後に 1 回だけ出す（途中の空の下書きを描画させない）。
       * owner の変換中でなければ何もせず偽。
       */
      finishComposition(owner, reconcile) {
        if (!store.endComposition(owner)) return false;
        store.batch(() => {
          if (typeof reconcile === 'function') reconcile();
          store.settleAccepted();
          store.releaseDeferred();
        });
        return true;
      },
      /** 保留していた入力を、下書きへ一度だけ反映する。 */
      releaseDeferred() {
        const waiting = store.deferred;
        store.deferred = [];
        for (const data of waiting) store.addInput(data);
      },
      /**
       * 帯の種類（通知の識別子）を知らせる。種類が変わったら、前の種類の理由を消す（同じ種類のままなら残す）。帯を出さないときは null。
       * 段階 2/2 でなくなったら（引き継ぎが終わった）、預からなかった入力の知らせも下ろす。状態の通知を受けた欄（update）だけが呼ぶ。
       */
      setNotice(kind, { switching = true } = {}) {
        if (store.noticeKind !== kind) { store.bodyScroll.kind = null; store.bodyScroll.note = ''; store.bodyScroll.scrollTop = 0; }
        store.noticeKind = kind;
        if (store.retryNoteKind !== null && store.retryNoteKind !== kind) { store.retryNote = ''; store.retryNoteKind = null; store.retryCount = 0; store.retryAt = null; store.retryAnnouncement = ''; }
        const left = store.inSwitching && !switching;
        store.inSwitching = switching;
        if (left) store.tooLong = false;
      },
      /** 断られた理由を出す。押した時点の帯の種類（kind）が、いまの帯の種類と同じときだけ採る（遅れて返った結果を、別の帯に出さない）。空にするのは、いつでもよい。 */
      setRetryNote(text, kind, reason) {
        const note = String(text || '');
        if (note && kind !== store.noticeKind) { store.notify(); return; }
        if (note) {
          store.retryCount += 1;
          store.retryAt = Date.now();
          const date = new Date(store.retryAt);
          const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(value => String(value).padStart(2, '0')).join(':');
          const heading = `${time} の結果${store.retryCount > 1 ? `（${store.retryCount}回目）` : ''}`;
          store.retryNote = [heading, note, store.retryCount > 1 ? RETRY_HELP[reason] || RETRY_HELP.unconfirmed : ''].filter(Boolean).join('\n');
        } else { store.retryNote = ''; store.retryCount = 0; store.retryAt = null; }
        store.retryAnnouncement = store.retryNote;
        store.retryNoteKind = note ? kind : null;
        store.notify();
      },
      setRetrying(value) { store.retrying = value === true; store.notify(); },
      /** 送信の前に控えた改訂番号のまま変わっていなければ、本文を空にする。 */
      clearIfUnchanged(revision) {
        if (store.revision !== revision) return false;
        store.text = '';
        store.revision += 1;
        store.notify();
        return true;
      },
      /** 変換中に送信が受理されたとき、本文を空にせず、受理された本文を記録する（送信の前から改訂番号が変わっていないときだけ）。 */
      recordAccepted(text, revision) { if (store.revision === revision) store.accepted = { text }; },
      /** 変換の終わりの共通処理で呼ぶ。欄の全文が受理された本文と同じままなら空にする（確定で変わった文・あとから届いた入力は残す）。 */
      settleAccepted() {
        const accepted = store.accepted;
        store.accepted = null;
        if (accepted && accepted.text !== '' && store.text === accepted.text) { store.text = ''; store.revision += 1; store.notify(); }
      },
      setSending(value) { store.sending = value === true; store.notify(); },
      /** 欄での収まる編集。知らせと、前の送信が断られた理由を下ろし、本文を入れる（通知は setText の 1 回）。 */
      edit(text) {
        store.acknowledgeInput('edit');
        store.sendError = null;
        store.setText(text);
      },
      /** 空の文などで、送信を始める前に断る。 */
      setSendError(reason) { store.sendError = reason ? String(reason) : null; store.notify(); },
      /** 「送る」を押した。前の理由を消し、送信中にする（1 つの出来事）。 */
      beginSend() { store.batch(() => { store.sendError = null; store.setSending(true); }); },
      /**
       * 送信の応答を反映する。送信中の解除・理由・本文の消去（または変換中の記録）・知らせの解除を 1 つの出来事にまとめ、本文が変わらない応答でも必ず 1 回通知する。
       * 送信を始めた欄が作り直されて破棄されていても、いま画面にある欄が、ここから描き直される。
       * press: 押した時点の { value, revision, noticeSerial, switching }。
       */
      settleSend(result, press) {
        const ok = !!result && result.ok === true;
        store.batch(() => {
          store.sending = false;
          store.settleSerial += 1;
          store.lastSettle = { serial: store.settleSerial, ok, switching: press.switching === true };
          if (ok) {
            store.sendError = null;
            // 変更が無いときだけ空にする（改訂番号が送信のときと同じなら）。返事を待つ間に足した文字・書き換えた文は残す。変換中は未確定の文字を壊さないため、変換の終わりで消す。
            if (store.isComposing()) store.recordAccepted(press.value, press.revision); else store.clearIfUnchanged(press.revision);
            store.acknowledgeInput('send', press.noticeSerial); // 段階 2/2 でなければ、次の入力として知らせを下ろす（書く欄が閉じても知らせだけ残らないように）。
          } else {
            const reason = String((result && result.reason) || 'failed');
            store.sendError = press.restart === true && reason === 'not-switching' ? 'restart-ended' : reason;
          }
          store.notify(); // 本文も知らせも変わらない応答でも、画面の欄は必ず 1 回描き直す（送信中の表示と理由を合わせる）。
        });
      },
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
    const retryStatus = element(document, 'span', 'task-item-sr-only');
    retryStatus.setAttribute('role', 'status');
    retryStatus.setAttribute('aria-atomic', 'true');
    retryNote.hidden = true;
    body.append(title, text, retryNote, retryStatus);
    const actions = element(document, 'div', 'resident-handoff-actions');
    const retry = element(document, 'button', 'resident-handoff-button', TEXT.retry);
    retry.type = 'button';
    const dismiss = element(document, 'button', 'resident-handoff-button', TEXT.dismiss);
    dismiss.type = 'button';
    const settings = element(document, 'button', 'resident-handoff-button', TEXT.openSettings);
    settings.type = 'button';
    const definition = element(document, 'button', 'resident-handoff-button', RESTART_TEXT.openDefinition);
    definition.type = 'button';
    definition.addEventListener('click', () => { if (handlers.onOpenDefinition) handlers.onOpenDefinition(); });
    actions.append(retry, settings, definition, dismiss);
    band.append(body, actions);
    // 「今すぐやり直す」の途中かどうかと、断られた理由は、下書きと同じ共有の入れ物（draft）に持つ。帯が作り直されても、同じ通知の間は復元される。
    retry.addEventListener('click', async () => {
      if (draft.retrying) return;
      draft.retryAnnouncement = '';
      const started = Date.now();
      draft.setRetrying(true);
      const kindAtClick = draft.noticeKind;
      let result;
      try { result = await handlers.onRetry(); } catch (_) { result = { ok: false, reason: 'failed' }; }
      await new Promise(resolve => setTimeout(resolve, Math.max(0, (handlers.retryMinimumMs ?? 400) - (Date.now() - started))));
      draft.retrying = false;
      if (draft.noticeKind !== kindAtClick) { draft.notify(); return; }
      // 確かめられなかったときは、案内と操作を残し、理由を知らせる。
      const refused = result && result.ok === true ? '' : (result && TEXT.retryRefused[result.reason]) || TEXT.retryRefusedGeneric;
      draft.setRetryNote(refused, kindAtClick, result?.reason);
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
    // 預からなかった入力の知らせ（1 種類だけ）。
    const overflowNote = element(document, 'p', 'resident-handoff-error resident-handoff-overflow-note');
    overflowNote.setAttribute('role', 'alert');
    overflowNote.hidden = true;
    const error = element(document, 'p', 'resident-handoff-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    compose.append(label, field, error);
    dock.append(queue, queueNote, overflowNote, compose);

    let lastState = null;
    const owner = {}; // この欄の印。変換中かどうか・保留した入力は、共有の入れ物（draft）が持つ（欄は作り直されて破棄されるため）。
    const composingNow = () => draft.isComposing(owner);
    // 送信・預け中の状態・下書きの本文・改訂番号は、共有の入れ物（draft）に持つ。送信に成功したとき、送信の前から改訂番号が変わっていなければ空にする（文字列の前方一致で見分けない）。
    let phase = null;
    // 起動し直しの間か（知らせの文の出し分けに使う）。
    let restarting = false;
    // 描画のたびに作り直さない DOM。帯の見出し・文は、同じ中身なら書き換えない（選択範囲を失わない）。送信待ちの行は、id ごとに使い回す（フォーカスを失わない）。
    let renderedTitle = null;
    let renderedText = null;
    let queueRows = []; // 送信待ち一覧の行（画面の並びの順）。{ id, li, stateLabel, textEl, remove }
    let seenSettle = draft.settleSerial; // この欄が見た送信の応答の番号（作る前の応答では、フォーカスを動かさない）。
    // 書く欄を「表示」から「非表示」にするとき、隠す直前に欄（または中のボタン）がフォーカスを持っていたら、端末へ戻す（1 か所の規則。段階 2/2 の最中は戻さない）。
    let composeShown = false;
    function trackCompose(visible, hadFocus) {
      const was = composeShown;
      composeShown = visible;
      if (was && !visible && hadFocus && phase !== 'switching' && handlers.onReturnFocus) handlers.onReturnFocus();
    }
    const previousBody = draft.bodyScroll;
    let bodyInitialized = false;
    body.addEventListener('scroll', () => {
      if (bodyInitialized && !band.hidden && band.parentElement?.clientHeight) previousBody.scrollTop = body.scrollTop;
    });
    const ResizeObserverClass = document.defaultView?.ResizeObserver;
    let observedTargets = [];
    const resizeObserver = ResizeObserverClass ? new ResizeObserverClass(() => sync()) : null;
    const bodyLabel = () => (band.dataset.restart === 'true' ? RESTART_TEXT.bodyLabel : undefined);
    body.addEventListener('blur', () => syncBodyRegion(body, document, bodyLabel()));
    /** 帯以外の固定の高さを引き、本文だけに上限を入れる。 */
    function fitBandHeight() {
      const pane = band.parentElement;
      if (!pane) return false;
      const siblings = [...pane.children].filter(child => {
        const position = document.defaultView.getComputedStyle(child).position;
        return child !== band && !child.classList.contains('term-container') && position !== 'absolute' && position !== 'fixed';
      });
      // 高さを使う兄弟も監視する。対象が同じ間は監視を張り直さない。
      const targets = [pane, ...siblings];
      if (resizeObserver && (targets.length !== observedTargets.length || targets.some((target, i) => target !== observedTargets[i]))) {
        resizeObserver.disconnect();
        for (const target of targets) resizeObserver.observe(target);
        observedTargets = targets;
      }
      if (band.hidden || !pane.clientHeight) return false;
      const others = siblings.reduce((sum, child) => sum + child.offsetHeight, 0);
      const limit = bodyHeightLimit(pane.clientHeight, others, band.offsetHeight - body.offsetHeight);
      const value = `${limit}px`;
      // 同じ値を書き戻して ResizeObserver を呼び続けない。
      if (body.style.maxHeight !== value) body.style.maxHeight = value;
      syncBodyRegion(body, document, bodyLabel());
      return true;
    }
    function finishBandRender(model, note) {
      if (!fitBandHeight()) return; // 高さ0の結果は、見える最初の描画まで未読として残す。
      syncBodyScroll(body, retryNote, model?.kind || null, note, previousBody, !bodyInitialized);
      bodyInitialized = true;
    }
    // フォーカスを持てる帯の部品と、下の欄の部品（送信待ちの「取り消す」は行ごとのため、id で見分ける）。
    const bandParts = { body, retry, settings, definition, dismiss };
    const dockParts = { textarea, send };
    const partName = (parts, active) => Object.keys(parts).find(name => parts[name] === active);
    function render() {
      const held = partName(bandParts, document.activeElement);
      renderContent();
      keepFocus(held);
    }
    // フォーカスを持つ帯の部品が隠れる・帯と下の欄が作り直されると、打った文字がどこにも入らなくなる。同じ部品へ戻すか、下の欄か端末へ移す（別の場所のフォーカスは奪わない）。
    // 同じ帯のまま下の欄の部品が隠れるときは、trackCompose と syncQueue が移す。
    function keepFocus(held) {
      // 作り直した帯は、画面につながってから引き取る。
      const handover = band.isConnected !== false ? draft.focusHandover : null;
      if (handover !== null) draft.focusHandover = null;
      const name = held || handover?.name;
      if (!name) return;
      const inBand = Object.hasOwn(bandParts, name);
      const target = inBand ? bandParts[name] : name === 'remove' ? queueRows.find(row => row.id === handover.id)?.remove : dockParts[name];
      const active = document.activeElement;
      if (active && active !== document.body && active !== bandParts[held]) return;
      const shown = inBand ? !band.hidden && !target.hidden : !!target && !dock.hidden && (name === 'remove' || !compose.hidden);
      if (shown) {
        if (held) return;
        target.focus();
        // 本文はあふれていないとフォーカスできないため、戻せたかを確かめる。
        if (document.activeElement === target) {
          if (name === 'textarea') textarea.setSelectionRange?.(handover.start, handover.end, handover.direction);
          return;
        }
      }
      // 入力を固定していない間の引き継ぎは、端末への入力で取りやめる。やり直しを押したあとと段階 1/2 は、下の欄が出ていても端末へ移す。
      const cancelByTerminal = inBand && !restarting && phase !== 'switching' && (name === 'retry' || phase === 'summarizing');
      if (!cancelByTerminal && !dock.hidden && !compose.hidden) textarea.focus();
      else if (handlers.onReturnFocus) handlers.onReturnFocus();
    }
    function renderContent() {
      const hadFocus = hasFocus(); // 隠す前の、欄とその中のボタンのフォーカス。
      const model = bandModel(lastState);
      band.hidden = !model;
      if (model) {
        band.dataset.kind = model.kind;
        band.dataset.restart = model.restart ? 'true' : 'false';
        band.setAttribute('aria-label', model.restart ? RESTART_TEXT.bandLabel : '会話の引き継ぎ');
        // 括弧の中（段階・時刻）は 1 つのかたまりとして折り返し、末尾の 1 文字だけが次の行に落ちないようにする。
        if (model.title !== renderedTitle) {
          renderedTitle = model.title;
          const split = model.title.indexOf('（');
          if (split > 0) { title.replaceChildren(model.title.slice(0, split), element(document, 'span', 'resident-handoff-stage', model.title.slice(split))); } else title.textContent = model.title;
        }
        if (model.text !== renderedText) {
          renderedText = model.text;
          // 「」で囲んだ操作名は 1 つのかたまりとして折り返し、名前の途中で行が変わらないようにする。
          const quoted = model.text.split(/(「[^」]+」)/).filter(Boolean);
          if (quoted.length > 1) text.replaceChildren(...quoted.map(part => (part.startsWith('「') ? element(document, 'span', 'resident-handoff-stage', part) : part)));
          else text.textContent = model.text;
        }
        text.hidden = !model.text;
        retry.hidden = !model.retry;
        dismiss.hidden = !model.dismiss;
        settings.hidden = !model.settings || !handlers.onOpenSettings;
        definition.hidden = !model.definition || !handlers.onOpenDefinition;
        actions.hidden = !model.retry && !model.dismiss && settings.hidden && definition.hidden;
      }
      // 理由の文は、いまの帯の種類に付いたものだけを出す。ここでは共有の状態を変えない（消すのは setNotice・やり直し・閉じるだけ）。
      const note = model && draft.retryNoteKind === model.kind ? draft.retryNote : '';
      if (retryNote.textContent !== note) {
        retryNote.replaceChildren(...note.split(/(「[^」]+」)/).filter(Boolean).map(part => part.startsWith('「') ? element(document, 'span', 'resident-handoff-stage', part) : part));
      }
      const announcement = note ? draft.retryAnnouncement : '';
      if (retryStatus.textContent !== announcement) retryStatus.textContent = announcement;
      const retryLabel = draft.retrying ? '確認中…' : TEXT.retry;
      if (retry.textContent !== retryLabel) retry.textContent = retryLabel;
      retryNote.hidden = !note;
      if (draft.retrying) retry.setAttribute('aria-disabled', 'true'); else retry.removeAttribute('aria-disabled');
      if (!composingNow() && textarea.value !== draft.text) textarea.value = draft.text; // 日本語の変換中は、欄の値と選択範囲を書き換えない（未確定の文字を失わない）。
      if (draft.sending) send.setAttribute('aria-disabled', 'true'); else send.removeAttribute('aria-disabled');
      const dockInfo = dockModel(lastState, draft.text.trim() !== '' || composingNow() || draft.sending, draft.hasNotice());
      dock.hidden = !dockInfo;
      if (!dockInfo) { renderSendError(false); overflowNote.hidden = true; syncQueue([], false); trackCompose(false, hadFocus); finishBandRender(model, note); return; }
      dock.dataset.switching = dockInfo.switching ? 'true' : 'false';
      // 起動し直しが終わったあとに残る欄は、直前の名前のままにしない。
      dock.dataset.restart = dockInfo.restart ? 'true' : 'false';
      dock.setAttribute('aria-label', dockInfo.restart ? RESTART_TEXT.dockLabel : dockInfo.switching ? '引き継ぎ中に送る文' : '常駐エージェントに送る文');
      const showTooLong = draft.tooLong;
      overflowNote.hidden = !showTooLong;
      if (showTooLong) {
        // 「〇〇が済んでから、」は 1 つのかたまりとして折り返し、語句の途中で行が変わらないようにする。
        const message = restarting ? RESTART_TEXT.heldOverflow : TEXT.heldOverflow;
        overflowNote.replaceChildren(...message.split(/(引き継ぎが済んでから、|起動し直しが済んでから、)/).filter(Boolean).map(part => (part.endsWith('が済んでから、') ? element(document, 'span', 'resident-handoff-stage', part) : part)));
      }
      syncQueue(dockInfo.pending, dockInfo.compose);
      compose.hidden = !dockInfo.compose;
      label.textContent = dockInfo.restart ? RESTART_TEXT.composeLabel : dockInfo.switching ? TEXT.composeLabelSwitching : TEXT.composeLabelAfter;
      send.textContent = dockInfo.switching ? TEXT.composeSendSwitching : TEXT.composeSendAfter;
      renderSendError(dockInfo.compose);
      trackCompose(dockInfo.compose, hadFocus);
      finishBandRender(model, note);
    }
    // 送信が断られた理由は、共有の入れ物から描く。書く欄が閉じているときは出さず、共有の理由も下ろす（欄を閉じるとき）。
    function renderSendError(composeVisible) {
      if (!composeVisible) draft.sendError = null;
      const reason = draft.sendError;
      error.textContent = reason ? (TEXT.errors[reason] || TEXT.errors.failed) : '';
      error.hidden = !reason;
    }
    function createQueueRow(id) {
      const li = element(document, 'li', 'resident-handoff-queue-item');
      const stateLabel = element(document, 'span', 'resident-handoff-queue-label');
      const textEl = element(document, 'span', 'resident-handoff-queue-text');
      const remove = element(document, 'button', 'resident-handoff-button', TEXT.remove);
      remove.type = 'button';
      remove.addEventListener('click', () => handlers.onRemove(id)); // 結果は状態の更新で一覧に反映される（行は id で使い回すため、この id は変わらない）。
      li.append(stateLabel, textEl, remove);
      return { id, li, stateLabel, textEl, remove };
    }
    /** 行の文字と読み上げだけを、その場で書き換える（ボタンは付け直さない）。 */
    function updateQueueRow(row, item) {
      const unknown = item.state === 'unknown';
      const label = unknown ? TEXT.queueUnknownLabel : TEXT.queueLabel;
      if (row.stateLabel.textContent !== label) row.stateLabel.textContent = label;
      if (unknown) row.stateLabel.dataset.state = 'unknown'; else delete row.stateLabel.dataset.state;
      if (row.textEl.textContent !== item.text) row.textEl.textContent = item.text;
      row.remove.setAttribute('aria-label', `${unknown ? '届いたか確認できない文' : '送信待ちの文'}を取り消す: ${item.text.slice(0, 30)}`);
    }
    /**
     * 送信待ち一覧を、預かった文の一覧へ合わせる。行は id ごとに使い回し、変わった行の文字と読み上げだけを書き換える。追加・削除は対象の行だけ。
     * フォーカスのある行は動かさない（並びを直すときも、ほかの行を動かして合わせる）。その行そのものが消えるときは、消す前に行き先へ移す
     * （同じ一覧の次の行のボタン → 前の行のボタン → 書く欄が出ていれば書く欄 → 端末）。
     */
    function syncQueue(pending, composeVisible) {
      const wanted = new Map();
      for (const item of pending) if (!wanted.has(item.id)) wanted.set(item.id, item);
      const active = document.activeElement;
      const focusedIndex = active ? queueRows.findIndex(row => row.li.contains(active)) : -1;
      const focused = focusedIndex >= 0 ? queueRows[focusedIndex] : null;
      if (focused && !wanted.has(focused.id)) {
        const next = queueRows.slice(focusedIndex + 1).find(row => wanted.has(row.id));
        const previous = queueRows.slice(0, focusedIndex).reverse().find(row => wanted.has(row.id));
        const target = next || previous;
        if (target) target.remove.focus();
        else if (composeVisible && typeof textarea.focus === 'function') textarea.focus();
        else if (handlers.onReturnFocus) handlers.onReturnFocus();
      }
      for (const row of queueRows) if (!wanted.has(row.id)) queue.removeChild(row.li);
      const byId = new Map(queueRows.map(row => [row.id, row]));
      const rows = [...wanted.values()].map(item => {
        const row = byId.get(item.id) || createQueueRow(item.id);
        updateQueueRow(row, item);
        return row;
      });
      queueRows = rows;
      // 並びを合わせる。フォーカスのある行より前は、その行の直前へ順に置き、あとは直後へ順に置く（その行そのものは動かさない）。
      const anchorRow = focused && wanted.has(focused.id) ? focused : null;
      const split = anchorRow ? rows.indexOf(anchorRow) : rows.length;
      let anchor = anchorRow ? anchorRow.li : null;
      for (let index = split - 1; index >= 0; index -= 1) {
        const li = rows[index].li;
        if (li.parentNode !== queue || li.nextSibling !== anchor) queue.insertBefore(li, anchor);
        anchor = li;
      }
      if (anchorRow) {
        let previousLi = anchorRow.li;
        for (let index = split + 1; index < rows.length; index += 1) {
          const li = rows[index].li;
          if (li.parentNode !== queue || previousLi.nextSibling !== li) queue.insertBefore(li, previousLi.nextSibling);
          previousLi = li;
        }
      }
      queue.hidden = !rows.length;
      queueNote.hidden = !pending.some(item => item.state === 'unknown'); // 確認できない文の行の近くに、次にすることを出す。
    }
    /** 共有の下書きの変化に合わせる（弱い参照で通知されるため、欄の返り値に持たせて生かす）。 */
    function sync() {
      render();
      settleFocus();
    }
    // 送信の応答のあと欄へフォーカスを戻すのは、「済んだら送る」が成功し、応答が届いた時点でもフォーカスがこの欄の送るボタンにあり、この欄が画面につながっていて、段階 2/2 の表示中のときだけ（別の操作へ移っていたら奪わない）。
    // 応答を受けた欄ではなく、いま画面にある欄が、共有の入れ物の記録を見て決める。
    function settleFocus() {
      const settle = draft.lastSettle;
      if (!settle || settle.serial === seenSettle) return;
      seenSettle = settle.serial;
      if (settle.ok && settle.switching && phase === 'switching' && document.activeElement === send && dock.isConnected !== false && typeof textarea.focus === 'function') textarea.focus();
    }
    // 端末へ戻す判定は、閉じる書く欄（欄とその中のボタン）がフォーカスを持っていたかで決める（送信待ち一覧のボタンにいるときは動かさない）。
    const hasFocus = () => !!document.activeElement && typeof compose.contains === 'function' && compose.contains(document.activeElement);
    /** 状態を反映する。段階 2/2 に入った・出たときに、focusHooks へ知らせる（フォーカスの移し方は呼び出し側が決める）。 */
    function update(state, hooks = {}) {
      lastState = state;
      const nextPhase = info(state)?.phase || null;
      const nextRestarting = !nextPhase && !!info(state)?.restart;
      // 起動し直しの間の「預かれなかった」知らせは、起動し直しが済むまで残す。
      draft.setNotice(bandModel(state)?.kind || null, { switching: nextPhase === 'switching' || nextRestarting });
      restarting = nextRestarting;
      draft.absorbRejections(state?.heldInputRejections);
      const before = phase;
      phase = nextPhase;
      render();
      if (before !== 'switching' && nextPhase === 'switching' && hooks.onEnterSwitching) hooks.onEnterSwitching();
    }
    // 本文と改訂番号を共有の入れ物へ。通知で、ほかの欄（作り直す前の欄を含む）も合わせる。
    // 入力の結果（欄に入ったあとの全文）が上限（送信側と同じ数え方で 4,000 文字）に収まるかは、store.admit の 1 つの判定で決める。
    // 収まらない 1 回の入力は、預からず、知らせる（欄の文はそのまま残す）。変換中は触らず、確定のあとに判定する。
    let caret = 0;
    function reconcileTyping() {
      if (!draft.admit(textarea.value)) {
        textarea.value = draft.text; // 取り消しの履歴を壊さないよう、通常は beforeinput で止める。ここは、止められなかった入力（確定・ドロップなど）の戻し。
        if (typeof textarea.setSelectionRange === 'function') textarea.setSelectionRange(Math.min(caret, draft.text.length), Math.min(caret, draft.text.length));
        return;
      }
      caret = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : textarea.value.length;
      if (textarea.value !== draft.text) draft.edit(textarea.value); // 本文が変わらないとき（変換の取り消しなど）は、改訂番号を進めない（送信の成否の判定が、編集と見分けられるように）。
    }
    /** 選択範囲を inserted で置き換えたあとの全文。 */
    function replacedValue(inserted) {
      const value = textarea.value;
      const length = value.length;
      const from = Math.min(Math.max(Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : length, 0), length);
      const to = Math.min(Math.max(Number.isFinite(textarea.selectionEnd) ? textarea.selectionEnd : from, from), length);
      return value.slice(0, from) + inserted + value.slice(to);
    }
    textarea.addEventListener('input', event => { if (event?.isComposing || composingNow()) return; reconcileTyping(); });
    // 打鍵が上限を超えるときは、入る前に止める（入ってから戻すと、ブラウザーの取り消しの履歴が壊れる）。
    textarea.addEventListener('beforeinput', event => {
      if (!event || event.isComposing || composingNow()) return;
      const inserted = event.inputType === 'insertText' && typeof event.data === 'string' ? event.data : event.inputType === 'insertLineBreak' ? '\n' : null;
      if (inserted === null) return;
      if (!draft.admit(replacedValue(inserted))) event.preventDefault();
    });
    textarea.addEventListener('compositionstart', () => { draft.beginComposition(owner); });
    // 変換の終わり（確定・取り消し・別の場所へのフォーカス移動）。確定分と保留した入力を反映したあと、端末へ戻すかを 1 つの関数で判定する。
    // 欄の破棄（destroyed）でも同じ順（欄に表示されていた全文 → 保留した入力）で反映する。破棄された欄は描き直さず、フォーカスも動かさない。
    function finishComposition(event, destroyed = false) {
      // 変換結果の照合・受理済み本文の消去（変換中に受理された送信の本文が、取り消しなどで欄に戻っていたら消す）・保留した入力の反映は、共有の入れ物の 1 つの出来事（通知は最後に 1 回）。
      if (!draft.finishComposition(owner, reconcileTyping)) return;
      if (destroyed) return;
      render();
    }
    textarea.addEventListener('compositionend', event => finishComposition(event));
    textarea.addEventListener('blur', event => finishComposition(event));
    // 直接貼り付けた文は、全文（改行コードを LF にそろえたもの）を置き換えた結果が収まるときだけ、ブラウザーの既定の動作（取り消し・やり直しが効く）で入れ、input で反映する。
    // 収まらないときだけ既定の動作を止め、1 回の貼り付けをまるごと預からずに知らせる。
    textarea.addEventListener('paste', event => {
      const pasted = event?.clipboardData?.getData ? event.clipboardData.getData('text') : null;
      if (typeof pasted !== 'string' || !pasted) return; // 取れないときは、既定の処理に任せる（上限は input で確かめる）。
      if (!draft.admit(replacedValue(normalizeNewlines(pasted)))) event.preventDefault();
    });
    send.addEventListener('click', async () => {
      if (draft.sending) return; // 返事を待つ間の連打は、どの欄からも受け付けない。
      if (draft.accepted && draft.accepted.text === draft.text) return; // 受理済みで、変換の終わりまで残っている同じ文は、二重に送らない。
      const value = draft.text;
      if (!value.trim()) { draft.setSendError('invalid'); return; }
      // 押した時点の本文・改訂番号・知らせの番号（応答を待つ間に新しく出た知らせは、成功でも消さない）・段階。
      const press = { value, revision: draft.revision, noticeSerial: draft.noticeSerial, switching: dock.dataset.switching === 'true', restart: dock.dataset.restart === 'true' };
      draft.beginSend();
      let result;
      try { result = await (press.switching ? handlers.onAdd(value) : handlers.onSendNow(value)); } catch (_) { result = { ok: false, reason: 'failed' }; }
      draft.settleSend(result, press); // 応答の反映（送信中の解除・理由・本文の消去・知らせの解除）は共有の入れ物の 1 つの出来事。欄が作り直されていても、いま画面にある欄が描き直される。
    });
    /** 端末へ届いて止められた入力を、書く欄へ足す。 */
    function appendInput(data) { draft.holdInput(data); }
    draft.subscribe(sync);
    /** 帯と下の欄のうち、フォーカスを持っている部品の控え。無ければ null。 */
    function focusedPart() {
      const active = document.activeElement;
      if (!active) return null;
      const name = partName(bandParts, active) || partName(dockParts, active);
      if (name === 'textarea') return { name, start: textarea.selectionStart, end: textarea.selectionEnd, direction: textarea.selectionDirection };
      if (name) return { name };
      const row = queueRows.find(item => item.remove === active);
      return row ? { name: 'remove', id: row.id } : null;
    }
    /** 欄を破棄するとき（ペインの描き直しで作り直すとき）に呼ぶ。共有の入れ物からの通知を受けなくする。 */
    let destroyed = false;
    function destroy() {
      if (bodyInitialized && !band.hidden && band.parentElement?.clientHeight) previousBody.scrollTop = body.scrollTop;
      destroyed = true;
      draft.focusHandover = focusedPart();
      resizeObserver?.disconnect();
      draft.unsubscribe(sync);
      finishComposition(null, true); // 変換中に破棄されたら、変換の終わりと同じ処理で、欄に表示されていた全文と保留した入力を下書きへ反映する（あとから来る compositionend / blur では二重に反映されない）。
    }
    return { element: band, dock, update, destroy, appendInput, textarea, send, queue, queueNote, overflowNote, error, retry, dismiss, settings, definition, retryNote, retryStatus, sync, hasDraft: () => draft.text.trim() !== '' || composingNow() };
  }

  return { TEXT, RESTART_TEXT, keptConversationText, TERMINAL_RESERVE_PX, bodyHeightLimit, syncBodyRegion, syncBodyScroll, MAX_DRAFT_CHARS, countChars, fitsDraft, createDraftStore, isUserKeystroke, info, isHandingOff, subtitleFor, cardFailureText, bandModel, dockModel, doneTitle, applyTerminalInput, normalizeNewlines, createBand };
});
