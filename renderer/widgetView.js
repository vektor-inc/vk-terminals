// 宣言的ウィジェット（tasks-widget.json）の DOM 描画コントローラ（共有実装）。
//
// VK Orchestrator が書き出す宣言（docs/tasks-widget-schema.md）だけを読み、タスクの
// 語彙・色・遷移・操作を自前に持たずに描画する。デスクトップ（renderer/app.js）と
// モバイル（renderer/mobile.html）で描画ロジックを共有し、二重実装を減らす。
//
// このモジュールは Node（app.js が require）とブラウザ（mobile.html が <script> で読み込み）の
// 両方から使えるよう UMD 形式で定義する。契約ロジックは utils/widgetContract.js に依存する。
//
// セキュリティ契約: 宣言に載る全文字列は textContent で描画する（innerHTML 禁止）。
// URL は呼び出し側の isSafeExternalUrl で二重防御し、http(s) 以外は開かない。
// 未知の tone/field/action/rel は描画を壊さず既定フォールバックで処理する（前方互換）。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKWidgetView = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function resolveContract(injected) {
    if (injected) return injected;
    if (typeof require === 'function') {
      try { return require('../utils/widgetContract'); } catch (_e) { /* fallthrough */ }
    }
    if (typeof self !== 'undefined' && self.VKWidgetContract) return self.VKWidgetContract;
    throw new Error('VKWidgetContract not available');
  }

  // PR バッジの表示情報（ペインの PR ボタンと共通）。ブラウザでは prBadge.js が後から読み込まれる
  // 場合があるため、createTaskWidgetView 呼び出し時に遅延解決する。無ければ null（従来表示）。
  function resolvePrBadge(injected) {
    if (injected) return injected;
    if (typeof require === 'function') {
      try { return require('./prBadge'); } catch (_e) { /* fallthrough */ }
    }
    if (typeof self !== 'undefined' && self.VKPrBadge) return self.VKPrBadge;
    return null;
  }

  // rel:"pr" リンクの state → getPrBadgePresentation の引数。未知値は null（従来どおりの表示）。
  const PR_LINK_STATES = Object.freeze({
    'open': { merged: false, options: { prWaitingMerge: false }, cls: 'is-pr-open' },
    'waiting-merge': { merged: false, options: { prWaitingMerge: true }, cls: 'is-pr-waiting-merge' },
    'merged': { merged: true, options: {}, cls: 'is-pr-merged' },
  });

  let relationshipSequence = 0;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SPOKEN_TEXT_STRIP_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

  const DEFAULT_STRINGS = Object.freeze({
    pending: '反映待ち',
    sendError: '送信に失敗しました（再試行してください）',
    timeoutError: '反映を確認できませんでした（内容は保持しています。再試行できます）',
    savingPending: '保存中…（反映待ち）',
    // 1段目のタイムアウト（既定 pendingTimeoutMs）を過ぎても反映が確認できない間の表示。
    // まだエラーにはせず、pending / savingTasks は保持したまま文言だけ切り替える（issue #406）。
    // 「待てばよい」ことと「パネルを閉じてもよい」ことを明示する（植草 UX レビュー指摘）。
    pendingSlow: '反映に時間がかかっています。このままお待ちください',
    savingPendingSlow: '反映に時間がかかっています。このままお待ちください（パネルは閉じてもかまいません）',
    // 開始ボタン（startCommand。issue #622）の状態の文言。ボタン自体の文言は宣言の完成文を使う。
    starting: '開始中…',
    startSendError: '開始を依頼できませんでした。もう一度押してください',
    startTimeoutError: '開始を確認できませんでした。オーケストレーターが動いているか確かめて、もう一度押してください',
    startBlockedSaving: '（保存中のため開始できません）',
    startBlockedDirty: '（編集中の変更を保存してから開始できます）',
    editBlockedSaving: '（保存中のため操作できません）',
    editBlockedStarting: '（開始中のため操作できません）',
    editTooltip: '編集',
    empty: 'タスクはありません',
    emptySelf: '自分に割り当てられたタスクはありません',
    emptyFiltered: '該当するタスクはありません',
    assigneePrefix: '担当: ',
    openExternal: '（外部ブラウザで開く）',
    self: '自分のみ',
    all: '全員',
    none: '担当なし',
  });

  // window.confirm は 1 文字列なので title + body を結合する（body 空なら本文なし）。
  function joinConfirm(confirm) {
    if (!confirm) return '';
    const title = typeof confirm.title === 'string' ? confirm.title : '';
    const body = typeof confirm.body === 'string' ? confirm.body : '';
    if (title && body) return `${title}\n\n${body}`;
    return title || body;
  }

  /**
   * ウィジェット描画コントローラを生成する。
   * @param {object} deps
   * @param {Document} deps.doc
   * @param {HTMLElement} deps.groupsEl  グループを描画するコンテナ（.task-list-groups 相当）
   * @param {(url:string)=>boolean} deps.isSafeExternalUrl
   * @param {(url:string)=>void} deps.openUrl  外部リンクを開く
   * @param {(url:string,event:MouseEvent,origin:HTMLElement)=>void} [deps.openTitleUrl]  タイトルの開き先を選ぶ
   * @param {(command:object)=>Promise<{ok:boolean,error?:string}>} deps.sendCommand
   * @param {(text:string)=>boolean} [deps.confirm]  確認ダイアログ（既定 window.confirm）
   * @param {()=>string} [deps.getFilterMode]  担当者フィルタの現在モード
   * @param {()=>string} [deps.getKeyword]  デスクトップの一時的なキーワード
   * @param {()=>void} [deps.clearKeyword]  キーワード解除
   * @param {()=>void} [deps.showAllAssignees]  担当者を全員へ変更
   * @param {()=>void} [deps.requestRerender]  pending タイムアウト時などの再描画要求
   * @param {object} [deps.strings]
   * @param {object} [deps.contract]
   * @param {number} [deps.pendingTimeoutMs]  1段目（警告）のタイムアウト。既定 30000ms。
   * @param {number} [deps.pendingErrorTimeoutMs]  2段目（エラー）のタイムアウト。既定 300000ms（5分）。
   * @param {(confirm:{title:string,body:string,confirmLabel:string})=>(boolean|Promise<boolean>)} [deps.confirmStart]
   *   開始の確認ダイアログ。既定は confirm（window.confirm）へ見出しと本文だけを渡す。
   * @param {()=>boolean} [deps.canSendCommands]  依頼ファイル（commands.jsonl）が設定済みか。false なら開始ボタンを出さない。
   * @param {number} [deps.startTimeoutMs]  開始中の表示を諦めて元に戻すまでの時間。既定 60000ms。
   */
  function createTaskWidgetView(deps) {
    const contract = resolveContract(deps.contract);
    const prBadge = resolvePrBadge(deps.prBadge);
    const doc = deps.doc;
    const groupsEl = deps.groupsEl;
    const strings = Object.assign({}, DEFAULT_STRINGS, deps.strings || {});
    const isSafeExternalUrl = deps.isSafeExternalUrl || (() => false);
    const openUrl = deps.openUrl || (() => {});
    const openTitleUrl = deps.openTitleUrl || ((url) => openUrl(url));
    const sendCommand = deps.sendCommand || (async () => ({ ok: false, error: 'no-transport' }));
    const confirmFn = deps.confirm || ((text) => (typeof window !== 'undefined' ? window.confirm(text) : true));
    const getFilterMode = deps.getFilterMode || (() => 'all');
    const getKeyword = deps.getKeyword || (() => '');
    const requestRerender = deps.requestRerender || (() => {});
    const pendingTimeoutMs = Number.isFinite(deps.pendingTimeoutMs) ? deps.pendingTimeoutMs : 30000;
    // vk-orchestrator 側の反映は 30〜55 秒かかることがある（issue #406）。1段目を過ぎても
    // 即エラーにはせず「時間がかかっています」表示へ切り替えるだけに留め、pending / savingTasks は
    // 2段目のこのタイムアウトまで保持し続ける（保存・編集ボタンは無効のままで二重送信を防ぐ）。
    const pendingErrorTimeoutMs = Number.isFinite(deps.pendingErrorTimeoutMs) ? deps.pendingErrorTimeoutMs : 300000;
    const confirmStart = deps.confirmStart || ((confirm) => confirmFn(joinConfirm(confirm)));
    const canSendCommands = deps.canSendCommands || (() => true);
    // 再取得ボタンの待ち時間と同じ 60 秒。二重に押しても VK Orchestrator 側の照合で捨てられるため長く待たせない。
    const startTimeoutMs = Number.isFinite(deps.startTimeoutMs) ? deps.startTimeoutMs : 60000;

    // pending: taskId -> { fields: [{ field, expected }], warnTimeoutId, errorTimeoutId, slow }
    const pending = new Map();
    const errors = new Map();
    const drafts = new Map();
    // taskId -> 直近の保存で送った field 名の配列。エラー後に openEditor で下書きを作り直す際、
    // 保存した項目だけ古い値を残し、触っていない項目は最新値にするために使う（issue #406 差し戻し:
    // 安藤 LOW）。drafts を消す箇所では必ず一緒に消す（保存記録だけが取り残されるのを防ぐ）。
    const savedFields = new Map();
    const savingTasks = new Set();
    // 開始中のタスク: taskId -> { timeoutId }。startErrors は開始の失敗表示（編集の errors とは別に持つ）。
    const startingTasks = new Map();
    const startErrors = new Map();
    const renderedStartButtons = new Map();
    const renderedEditButtons = new Map();
    const renderedPanels = new Map();
    // focusKey -> 今回の render で作った要素。render() は毎回 groupsEl.replaceChildren() で
    // DOM を作り直すため、フォーカス中の要素が消えて実ブラウザでは body へ落ちてしまう
    // （issue #406 差し戻し: 安藤 MEDIUM。反映待ちのタイマーや widgets:update 起因の再描画のたびに、
    // 別タスクの編集パネルを操作中のフォーカスが失われていた）。render() の先頭でフォーカス中の
    // 要素の focusKey を控え、再構築後に同じ focusKey の要素へフォーカスを戻す。
    const focusTargets = new Map();
    let lastWidget = null;
    let editingTaskId = null;
    let pendingFocus = null;

    function getPending(taskId) { return pending.get(taskId) || null; }

    // pending エントリが持つ両タイマー（警告・エラー）を解除する。setPendingField・syncPending の
    // 部分反映分岐・clearPending の3箇所から呼ぶ共通処理（安藤レビュー指摘）。片方だけ消すとタイマーの
    // 取りこぼしが起き、テストプロセスが終わらない・古いタイマーが後から発火する原因になる。
    function clearPendingTimers(p) {
      if (!p) return;
      if (p.warnTimeoutId) clearTimeout(p.warnTimeoutId);
      if (p.errorTimeoutId) clearTimeout(p.errorTimeoutId);
    }

    function clearPending(taskId) {
      clearPendingTimers(pending.get(taskId));
      pending.delete(taskId);
    }

    // 1段目: エラーにはせず「時間がかかっています」表示へ切り替えるだけ（pending / savingTasks は保持）。
    // コールバック内で「自分がまだ現行のタイマーか」を id で照合してから作用する（安藤レビュー指摘・
    // LOW）。clearTimeout の取りこぼしがあっても、後片付け済みの pending には作用しないための保険。
    function scheduleWarnTimeout(taskId) {
      const timeoutId = setTimeout(() => {
        const p = pending.get(taskId);
        if (!p || p.warnTimeoutId !== timeoutId || p.slow) return;
        p.slow = true;
        requestRerender();
      }, pendingTimeoutMs);
      return timeoutId;
    }

    // 2段目: ここで初めて従来どおり pending・savingTasks を消してエラー表示にし、再試行できるようにする。
    // 同様に id 照合を行い、後片付け済み（別サイクルに置き換わった）pending には作用しない。
    function scheduleErrorTimeout(taskId) {
      const timeoutId = setTimeout(() => {
        const p = pending.get(taskId);
        if (!p || p.errorTimeoutId !== timeoutId) return;
        clearPending(taskId);
        savingTasks.delete(taskId);
        errors.set(taskId, strings.timeoutError);
        requestRerender();
      }, pendingErrorTimeoutMs);
      return timeoutId;
    }

    function setPendingField(taskId, field, expected) {
      const existing = pending.get(taskId);
      const fields = existing ? existing.fields.filter((f) => f.field !== field) : [];
      fields.push({ field, expected });
      clearPendingTimers(existing);
      const warnTimeoutId = scheduleWarnTimeout(taskId);
      const errorTimeoutId = scheduleErrorTimeout(taskId);
      pending.set(taskId, { fields, warnTimeoutId, errorTimeoutId, slow: false });
      errors.delete(taskId);
    }

    function getControls(item) {
      return Array.isArray(item.controls) ? item.controls : [];
    }

    function findItem(taskId) {
      return contract.flatItems(lastWidget).find((candidate) => candidate.id === taskId) || null;
    }

    function clearStarting(taskId) {
      const entry = startingTasks.get(taskId);
      if (entry && entry.timeoutId) clearTimeout(entry.timeoutId);
      startingTasks.delete(taskId);
    }

    // 期限までに startCommand が消えなければ元に戻して知らせる。押し直し後の新しいタイマーとは
    // id で見分け、古いタイマーが新しい開始中を解除しないようにする。
    function scheduleStartTimeout(taskId) {
      const timeoutId = setTimeout(() => {
        const entry = startingTasks.get(taskId);
        if (!entry || entry.timeoutId !== timeoutId) return;
        startingTasks.delete(taskId);
        startErrors.set(taskId, strings.startTimeoutError);
        requestRerender();
      }, startTimeoutMs);
      return timeoutId;
    }

    // 開始を押せない理由。保存中、または開いている編集パネルに未保存の変更があるとき。
    function getStartBlockedReason(item) {
      if (savingTasks.has(item.id)) return 'saving';
      if (editingTaskId === item.id && isItemDirty(item)) return 'dirty';
      return null;
    }

    // 開始ボタンの文言・読み上げ名・押せない状態を、開始中／保存中／未保存の変更に合わせて切り替える。
    // 編集パネルで下書きを変えたときは再描画せずに呼ばれる（updateEditPanelState）。
    function applyStartButtonState(button, item) {
      const startCommand = item.startCommand;
      const starting = startingTasks.has(item.id);
      const reason = starting ? null : getStartBlockedReason(item);
      const baseLabel = startCommand.ariaLabel || startCommand.label;
      let ariaLabel = baseLabel;
      if (starting) ariaLabel = `${baseLabel}（${strings.starting}）`;
      else if (reason === 'saving') ariaLabel = `${baseLabel}${strings.startBlockedSaving}`;
      else if (reason === 'dirty') ariaLabel = `${baseLabel}${strings.startBlockedDirty}`;
      button.setAttribute('aria-label', ariaLabel);
      // 押せない理由はツールチップにも出す（マウス利用者にも読み上げと同じ理由を伝える）。
      let title = startCommand.title || '';
      if (reason === 'saving') title = `${title}${strings.startBlockedSaving}`;
      else if (reason === 'dirty') title = `${title}${strings.startBlockedDirty}`;
      if (title) button.title = title;
      else button.removeAttribute('title');
      button.setAttribute('aria-busy', starting ? 'true' : 'false');
      if (starting || reason) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
      if (starting) button.dataset.state = 'starting';
      else delete button.dataset.state;
      if (button.labelEl) button.labelEl.textContent = starting ? strings.starting : startCommand.label;
    }

    // 開始の依頼を commands.jsonl へ 1 行追記してもらう。受け付けの結果は返らないため、
    // 次に届いた一覧で startCommand が消えるまで「開始中…」にして押せなくする。
    async function startTask(taskId) {
      let item = findItem(taskId);
      if (!item || !item.startCommand || !canSendCommands()) return;
      if (startingTasks.has(taskId) || getStartBlockedReason(item)) return;

      // 宣言に confirm があるときだけ確認する
      if (item.startCommand.confirm) {
        let confirmed = false;
        try {
          confirmed = await confirmStart(item.startCommand.confirm);
        } catch (_e) {
          confirmed = false;
        }
        // ダイアログを開いている間に一覧が描き直されると、元のボタンが消えてフォーカスの戻り先を失う。
        const focusLost = !doc.activeElement || doc.activeElement === doc.body;
        if (!confirmed) {
          if (focusLost) safeFocus(renderedStartButtons.get(taskId));
          return;
        }
        // 確認の間に状態が変わっていないか、最新の一覧で判定し直す
        item = findItem(taskId);
        if (!item || !item.startCommand || !canSendCommands()) return;
        if (startingTasks.has(taskId) || getStartBlockedReason(item)) return;
        if (focusLost) pendingFocus = { type: 'start-button', taskId };
      }

      // 変更の無い編集パネルは閉じ、閉じている間に残っていた下書き・編集の失敗表示も片付ける
      if (editingTaskId === taskId) {
        const keepFocus = pendingFocus;
        closeEditor(taskId);
        pendingFocus = keepFocus;
      }
      drafts.delete(taskId);
      savedFields.delete(taskId);
      errors.delete(taskId);
      startErrors.delete(taskId);

      const timeoutId = scheduleStartTimeout(taskId);
      startingTasks.set(taskId, { timeoutId });
      requestRerender();

      // 送信に失敗したら、今の開始中のときだけ元に戻して知らせる
      let res;
      try {
        res = await sendCommand(Object.assign({}, item.startCommand.command));
      } catch (_e) {
        res = { ok: false };
      }
      if (res && res.ok) return;
      const entry = startingTasks.get(taskId);
      if (!entry || entry.timeoutId !== timeoutId) return;
      clearStarting(taskId);
      startErrors.set(taskId, strings.startSendError);
      requestRerender();
    }

    // 渡した一覧で、開始中のタスクのどれかが終わる（startCommand が消える・タスクが消える）か。
    // 呼び出し側が、プルダウン操作中などで書き直しを見送る前に、反映を見落とさないための判定に使う。
    function isStartingSettledBy(widget) {
      if (startingTasks.size === 0) return false;
      const byId = new Map(contract.flatItems(widget).map((item) => [item.id, item]));
      for (const taskId of startingTasks.keys()) {
        const item = byId.get(taskId);
        if (!item || !item.startCommand) return true;
      }
      return false;
    }

    // 届いた一覧で、開始中のタスクの startCommand が消えた（またはタスクが消えた）ら開始中を終える。
    // 状態の名前からは判断しない（どの状態で開始できるかを画面側で持たない取り決め）。
    // 開始ボタンにフォーカスがあったまま成功したら、同じカードの歯車へフォーカスを移す。
    function syncStarting(widget, capturedFocusKey) {
      const byId = new Map(contract.flatItems(widget).map((item) => [item.id, item]));
      for (const taskId of Array.from(startingTasks.keys())) {
        const item = byId.get(taskId);
        if (item && item.startCommand) continue;
        clearStarting(taskId);
        if (item && !pendingFocus && capturedFocusKey === focusKeyForStartButton(taskId)) {
          pendingFocus = { type: 'edit-button', taskId };
        }
      }
      for (const taskId of Array.from(startErrors.keys())) {
        const item = byId.get(taskId);
        if (!item || !item.startCommand) startErrors.delete(taskId);
      }
    }

    function buildDraftFromItem(item) {
      const draft = {};
      for (const control of getControls(item)) draft[control.field] = control.current;
      return draft;
    }

    function getDraftValue(item, control) {
      const draft = drafts.get(item.id);
      return draft && Object.prototype.hasOwnProperty.call(draft, control.field)
        ? draft[control.field]
        : control.current;
    }

    function setDraftValue(item, control, value) {
      const draft = drafts.get(item.id) || buildDraftFromItem(item);
      draft[control.field] = value;
      drafts.set(item.id, draft);
    }

    function findControlOption(control, value) {
      return (control.options || []).find((option) => option.value === value) || null;
    }

    function buildBatchOps(item) {
      const ops = [];
      const fields = [];
      const confirms = [];
      const seenActions = new Set();
      for (const control of getControls(item)) {
        const value = getDraftValue(item, control);
        if (value === control.current) continue;
        const option = findControlOption(control, value);
        if (!option || !option.command || seenActions.has(option.command.action)) continue;
        seenActions.add(option.command.action);
        fields.push(control.field);
        ops.push({
          action: option.command.action,
          to: option.command.to,
          expected: option.command.expected,
        });
        if (option.confirm) confirms.push(option.confirm);
      }
      return { ops, fields, confirms };
    }

    function isItemDirty(item) {
      return getControls(item).some((control) => getDraftValue(item, control) !== control.current);
    }

    function canSaveItem(item) {
      return buildBatchOps(item).ops.length > 0;
    }

    function updateEditPanelState(item) {
      const panel = renderedPanels.get(item.id);
      if (!panel) return;
      const dirty = isItemDirty(item);
      const canSave = canSaveItem(item);
      if (panel.dirtyDot) panel.dirtyDot.hidden = !dirty;
      if (panel.saveButton) panel.saveButton.disabled = !canSave || savingTasks.has(item.id);
      const startButton = renderedStartButtons.get(item.id);
      if (startButton && item.startCommand) applyStartButtonState(startButton, item);
    }

    function closeEditor(taskId, options = {}) {
      if (editingTaskId !== taskId) return;
      editingTaskId = null;
      drafts.delete(taskId);
      savedFields.delete(taskId);
      savingTasks.delete(taskId);
      pendingFocus = options.restoreFocus ? { type: 'edit-button', taskId } : null;
    }

    // 保存中（送信済み・反映待ち）のままパネルだけ閉じる。変更は既に送信済みのため下書き破棄の
    // 確認は出さない。drafts・savingTasks・pending・両タイマーは維持し、反映確認または2段目の
    // エラーまで二重送信を防ぐ（issue #406 植草 UX レビュー指摘）。フォーカスは編集ボタンへ戻す。
    function closeEditorWhileSaving(taskId) {
      if (editingTaskId !== taskId) return;
      editingTaskId = null;
      pendingFocus = { type: 'edit-button', taskId };
    }

    function confirmDiscardIfNeeded(taskId) {
      if (!taskId) return true;
      const item = contract.flatItems(lastWidget).find((candidate) => candidate.id === taskId);
      if (!item || !isItemDirty(item)) return true;
      return confirmFn('編集中の変更を破棄しますか？');
    }

    function openEditor(item) {
      // 編集ボタンは保存中でも aria-disabled のみでフォーカス可能なため、クリックが素通りしても
      // ここで確実に止める（issue #406 差し戻し: 安藤 LOW）。
      if (savingTasks.has(item.id)) return;
      // 開始中は状態が切り替わる途中のため、編集を始めさせない。
      if (startingTasks.has(item.id)) return;
      if (editingTaskId === item.id) return;
      if (editingTaskId) {
        if (savingTasks.has(editingTaskId)) {
          // 保存中の別タスクのパネルが開いたままでも、確認なしで閉じてから新しいパネルを開く
          // （pending・savingTasks・タイマーは維持したまま。issue #406 植草 UX レビュー指摘）。
          closeEditorWhileSaving(editingTaskId);
        } else {
          if (!confirmDiscardIfNeeded(editingTaskId)) return;
          drafts.delete(editingTaskId);
          // drafts を消す箇所は savedFields も一緒に消す（同じ原因の箇所。issue #406 差し戻し:
          // 安藤 LOW）。ここで捨てるのは別タスクの編集セッションのため、以後 editingTaskId が
          // 再びこのタスクに戻ってきたときに古い保存記録で誤って上書きしないようにする。
          savedFields.delete(editingTaskId);
          savingTasks.delete(editingTaskId);
        }
      }
      editingTaskId = item.id;
      // エラー表示中（timeoutError／sendError）で下書きが残っている場合は、buildDraftFromItem で
      // 全項目を反映前の値へ作り直さない。ただし保存した項目（savedFields）以外は、保存から
      // 最大5分の間に外部（vk-orchestrator 等）で値が変わっている可能性があるため、最新値を
      // 優先する。保存した項目だけ、まだ反映されていない古い値を残す（issue #406 差し戻し:
      // 安藤 LOW。「エラー後に開き直すと触っていない項目まで古い値で送ってしまう」の修正）。
      if (errors.has(item.id) && drafts.has(item.id)) {
        const staleDraft = drafts.get(item.id);
        const freshDraft = buildDraftFromItem(item);
        const fields = savedFields.get(item.id);
        if (Array.isArray(fields)) {
          for (const field of fields) {
            if (Object.prototype.hasOwnProperty.call(staleDraft, field)) freshDraft[field] = staleDraft[field];
          }
        }
        drafts.set(item.id, freshDraft);
      } else {
        drafts.set(item.id, buildDraftFromItem(item));
      }
      // 使い終えた保存記録は消す（次回の開き直しで誤って再適用しないため）。
      savedFields.delete(item.id);
      errors.delete(item.id);
      pendingFocus = { type: 'first-control', taskId: item.id };
      requestRerender();
    }

    function cancelEditor(item) {
      if (savingTasks.has(item.id)) {
        closeEditorWhileSaving(item.id);
        requestRerender();
        return;
      }
      if (!confirmDiscardIfNeeded(item.id)) return;
      closeEditor(item.id, { restoreFocus: true });
      requestRerender();
    }

    async function saveEditor(item) {
      if (savingTasks.has(item.id)) return;
      const batch = buildBatchOps(item);
      if (!batch.ops.length) return;
      const confirmText = batch.confirms.map(joinConfirm).filter(Boolean).join('\n\n---\n\n');
      if (confirmText && !confirmFn(confirmText)) return;

      // 今回の保存で送る項目を記録する（openEditor がエラー後に下書きを作り直す際、この項目
      // だけ古い値を残すために使う。issue #406 差し戻し: 安藤 LOW）。
      savedFields.set(item.id, batch.fields.slice());
      for (const field of batch.fields) {
        const control = getControls(item).find((candidate) => candidate.field === field);
        if (control) setPendingField(item.id, field, control.current);
      }
      savingTasks.add(item.id);
      requestRerender();

      let res;
      try {
        res = await sendCommand({
          action: 'apply-batch',
          taskId: item.id,
          ops: batch.ops,
        });
      } catch (_e) {
        res = { ok: false };
      }
      if (!res || !res.ok) {
        clearPending(item.id);
        savingTasks.delete(item.id);
        errors.set(item.id, strings.sendError);
        requestRerender();
      }
    }

    function safeFocus(node) {
      if (!node || typeof node.focus !== 'function') return;
      try {
        node.focus({ preventScroll: true });
      } catch (_e) {
        node.focus();
      }
    }

    function applyPendingFocus() {
      if (!pendingFocus) return;
      const focus = pendingFocus;
      pendingFocus = null;
      if (focus.type === 'edit-button') {
        safeFocus(renderedEditButtons.get(focus.taskId));
        return;
      }
      if (focus.type === 'start-button') {
        safeFocus(renderedStartButtons.get(focus.taskId));
        return;
      }
      const panel = renderedPanels.get(focus.taskId);
      if (panel && panel.firstControl) safeFocus(panel.firstControl);
      else if (panel && panel.node) safeFocus(panel.node);
    }

    // ── フォーカス保持（issue #406 差し戻し: 安藤 MEDIUM）────────────────────
    // タスク ID + 要素の種類でキーを作る。同じ種類・同じタスクの要素が再構築後も
    // 同じキーを持つことを利用して、フォーカスを戻す先を突き止める。
    function focusKeyForEditButton(taskId) { return `edit-button:${taskId}`; }
    function focusKeyForStartButton(taskId) { return `start-button:${taskId}`; }
    function focusKeyForPanel(taskId) { return `panel:${taskId}`; }
    function focusKeyForField(taskId, field) { return `field:${taskId}:${field}`; }
    function focusKeyForSave(taskId) { return `save-button:${taskId}`; }
    function focusKeyForCancel(taskId) { return `cancel-button:${taskId}`; }

    // render() 冒頭（groupsEl を作り直す前）に呼ぶ。フォーカス中の要素が groupsEl の外なら
    // 何もしない（このウィジェット以外の操作を邪魔しない）。data-focus-key が無い要素
    // （担当者フィルタや外部リンクなど、本対応の対象外）も対象外。
    function captureFocusKey() {
      const active = doc.activeElement;
      if (!active || !active.dataset) return null;
      const contains = typeof groupsEl.contains === 'function' ? groupsEl.contains(active) : false;
      if (!contains) return null;
      return active.dataset.focusKey || null;
    }

    // 再構築後にフォーカスを戻す。pendingFocus（畳んだパネルの続きを編集ボタンへ戻す、など
    // 既存の意図的なフォーカス移動）がある場合はそちらを優先し、無い場合だけ capturedFocusKey で
    // 復帰を試みる。対応する要素が無い・disabled で focus() が効かない場合は何もしない
    // （safeFocus が例外を吸収する。disabled な select はネイティブ動作として focus が効かない）。
    function restoreFocus(capturedFocusKey) {
      if (pendingFocus) {
        applyPendingFocus();
        return;
      }
      if (!capturedFocusKey) return;
      safeFocus(focusTargets.get(capturedFocusKey));
    }

    function cleanupEditorForWidget(widget) {
      if (!editingTaskId) return;
      const exists = contract.flatItems(widget).some((item) => item.id === editingTaskId);
      if (exists) return;
      drafts.delete(editingTaskId);
      savedFields.delete(editingTaskId);
      savingTasks.delete(editingTaskId);
      clearPending(editingTaskId);
      errors.delete(editingTaskId);
      editingTaskId = null;
      pendingFocus = null;
    }

    // 現在のウィジェットに照らして pending を掃除する。
    // 反映された（該当 control の current が expected と変わった）field は落とす。
    function syncPending(widget) {
      const items = contract.flatItems(widget);
      const byId = new Map();
      for (const item of items) byId.set(item.id, item);
      for (const taskId of Array.from(pending.keys())) {
        const item = byId.get(taskId);
        if (!item) {
          // アイテムごとウィジェットから消えた場合、pending だけでなく savingTasks・drafts も
          // 片付ける。パネルを保存中に閉じられる（issue #406）ようになったことで、消えたときに
          // editingTaskId と一致していない＝cleanupEditorForWidget の対象外なケースが生じうる。
          clearPending(taskId);
          savingTasks.delete(taskId);
          drafts.delete(taskId);
          savedFields.delete(taskId);
          continue;
        }
        const currentByField = {};
        for (const control of (item.controls || [])) currentByField[control.field] = control.current;
        const p = pending.get(taskId);
        const remaining = p.fields.filter((f) => currentByField[f.field] === f.expected);
        if (remaining.length === 0) {
          clearPending(taskId);
          if (savingTasks.has(taskId)) {
            savingTasks.delete(taskId);
            // パネルを閉じたあとに反映が確認された場合も下書きを片付ける。editingTaskId が
            // 一致する（＝パネルがまだ開いている）ときだけ畳んでフォーカスを戻す。別タスクを
            // 編集中ならそのパネル・フォーカスには干渉しない（issue #406 植草 UX レビュー指摘）。
            drafts.delete(taskId);
            savedFields.delete(taskId);
            if (editingTaskId === taskId) {
              editingTaskId = null;
              pendingFocus = { type: 'edit-button', taskId };
            }
          }
        } else if (remaining.length !== p.fields.length) {
          // 一部の項目だけ反映された＝進捗があったとみなし、両タイマーを今から数え直す
          // （反映が進んでいるのに期限切れでエラーにしてしまうのを防ぐ。既存の単段タイマーが
          // 部分反映のたびに延長していた挙動を、2段構成でもそのまま踏襲する）。
          // ただし「時間がかかっています」表示は一度出たら普通の pending 表示へ戻さない
          // （slow フラグは維持し、既に発火済みの警告タイマーは再セットしない）。
          clearPendingTimers(p);
          const warnTimeoutId = p.slow ? null : scheduleWarnTimeout(taskId);
          const errorTimeoutId = scheduleErrorTimeout(taskId);
          pending.set(taskId, { fields: remaining, warnTimeoutId, errorTimeoutId, slow: p.slow });
        }
      }
      for (const taskId of Array.from(errors.keys())) {
        if (!byId.has(taskId)) {
          errors.delete(taskId);
          // エラー表示中に保持していた再試行用の下書き・保存記録も、タスクごと一覧から消えた
          // 以上は使い道が無いため一緒に片付ける（issue #406 差し戻し: 安藤 LOW）。
          drafts.delete(taskId);
          savedFields.delete(taskId);
        }
      }
    }

    // ── DOM ヘルパー（すべて textContent。innerHTML 禁止）────────────────────
    // アイコン集（renderer/icons/ui.svg）の記号を読み上げ対象外で描く。
    function buildIcon(name) {
      if (typeof doc.createElementNS !== 'function') return null;
      const svg = doc.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', `task-item-icon task-item-icon-${name}`);
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      const use = doc.createElementNS(SVG_NS, 'use');
      use.setAttribute('href', `icons/ui.svg#${name}`);
      svg.appendChild(use);
      return svg;
    }

    function el(tag, className) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      return node;
    }

    function appendExternalIcon(text, glyph) {
      const icon = el('span', 'widget-link-icon');
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = '⁠' + (glyph || '↗');
      text.appendChild(icon);
    }

    function wireExternalLink(anchor, label, url, openLink = (linkUrl) => openUrl(linkUrl), ariaSuffix = strings.openExternal) {
      anchor.href = '#';
      anchor.setAttribute('role', 'link');
      anchor.draggable = false;
      anchor.title = `${label}\n${url}`;
      anchor.setAttribute('aria-label', `${label}${ariaSuffix}`);
      anchor.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (isSafeExternalUrl(url)) openLink(url, e, anchor);
      });
    }

    // rel:"pr" かつ state が既知のときだけ PR バッジ共通関数の結果を返す。それ以外は null。
    function resolvePrLinkState(link) {
      if (link.rel !== 'pr' || typeof link.state !== 'string' || !prBadge) return null;
      if (!Object.prototype.hasOwnProperty.call(PR_LINK_STATES, link.state)) return null;
      const def = PR_LINK_STATES[link.state];
      const presentation = prBadge.getPrBadgePresentation(def.merged, def.options);
      return { def, presentation };
    }

    function buildLink(link) {
      const a = el('a', 'widget-link');
      a.dataset.rel = link.rel;
      wireExternalLink(a, link.label, link.url);
      const prState = resolvePrLinkState(link);
      if (prState) {
        // 色は状態クラス、アイコン・読み上げ・ツールチップは共通関数の結果。可視ラベルは固定のまま。
        a.className = `widget-link ${prState.def.cls}`;
        // WCAG 2.5.3（Label in Name）: 状態の文言に可視ラベル（link.label）を含める。
        // 「外部ブラウザ」の接尾辞は共通関数の external 有無の差分から取り、文言を二重に持たない。
        const pres = prState.presentation;
        const bare = prBadge.getPrBadgePresentation(prState.def.merged, Object.assign({ external: false }, prState.def.options)).ariaLabel;
        const suffix = pres.ariaLabel.slice(bare.length);
        a.setAttribute('aria-label', `${bare}: ${link.label}${suffix}`);
        a.title = `${pres.titleLabel}: ${link.label}\n${link.url}`;
      }
      const text = el('span', 'widget-link-text');
      text.textContent = link.label;
      appendExternalIcon(text, prState ? prState.presentation.icon : null);
      a.appendChild(text);
      return a;
    }

    function findQueueLink(item) {
      return (item.links || []).find((link) => link.rel === 'queue' && isSafeExternalUrl(link.url)) || null;
    }

    function buildTitle(item) {
      const queueLink = findQueueLink(item);
      if (!queueLink) {
        const title = el('div', 'task-item-title');
        title.textContent = item.title;
        title.title = item.title;
        return title;
      }

      const a = el('a', 'task-item-title task-item-title-link');
      // タイトルだけを開き先選択へ渡し、他のウィジェットリンクの動作は維持する。
      wireExternalLink(a, item.title, queueLink.url, openTitleUrl,
        deps.openTitleUrl ? '（開き先を選ぶ）' : strings.openExternal);
      const text = el('span', 'task-item-title-text');
      text.textContent = item.title;
      a.appendChild(text);
      appendExternalIcon(a);
      return a;
    }

    function buildBadge(badge) {
      const span = el('span', 'widget-badge');
      span.dataset.tone = contract.toneOrDefault(badge.tone);
      span.textContent = badge.label;
      return span;
    }

    // 状態バッジの色は、アイテムの statusTone（検証済み）があればそれ、無ければグループの tone。
    // 文言も同様に、アイテムの statusLabel（検証済み）があればそれ、無ければグループの見出し。
    function buildStatusBadge(group, item) {
      const tone = item && item.statusTone ? item.statusTone : group.tone;
      const label = item && item.statusLabel ? item.statusLabel : group.label;
      return buildBadge({ label, tone });
    }

    function buildControl(item, control, disabled) {
      const hasNotes = control.options.some((option) => option.note);
      const field = el(hasNotes ? 'div' : 'label', 'widget-control');
      if (hasNotes) field.classList.add('widget-control-with-note');
      const labelEl = el(hasNotes ? 'label' : 'span', 'widget-control-label');
      labelEl.textContent = control.label;
      const select = el('select', 'widget-control-select');
      if (hasNotes) {
        select.id = `widget-select-${encodeURIComponent(item.id)}-${control.field}`;
        labelEl.setAttribute('for', select.id);
        labelEl.id = `${select.id}-label`;
        select.setAttribute('aria-labelledby', labelEl.id);
      }
      select.dataset.taskId = item.id;
      select.dataset.field = control.field;
      const selectFocusKey = focusKeyForField(item.id, control.field);
      select.dataset.focusKey = selectFocusKey;
      focusTargets.set(selectFocusKey, select);
      if (control.ariaLabel) select.setAttribute('aria-label', control.ariaLabel);
      select.disabled = disabled;
      if (disabled) select.setAttribute('aria-disabled', 'true');
      // tone は現在値の option の tone を select に反映する（badge と同系統の色）。
      const optionByValue = new Map();
      for (const option of control.options) {
        optionByValue.set(option.value, option);
        const optionEl = el('option');
        optionEl.value = option.value;
        // 無効な選択肢の理由（disabledReason）をユーザーへ伝える。ネイティブ <option> は
        // ツールチップ（title）が確実に見えるとは限らないため、可視の末尾ラベルにも併記する。
        if (option.disabled === true && option.disabledReason) {
          optionEl.textContent = `${option.label}（${option.disabledReason}）`;
          optionEl.title = option.disabledReason;
        } else {
          optionEl.textContent = option.label;
        }
        optionEl.disabled = option.disabled === true;
        if (option.value === getDraftValue(item, control)) optionEl.selected = true;
        select.appendChild(optionEl);
      }
      const note = hasNotes ? el('span', 'widget-control-note') : null;
      if (note) note.id = `${select.id}-note`;
      // 親子関係など、後から足される説明の ID は保持する。
      function updateNote() {
        if (!note) return;
        note.textContent = optionByValue.get(select.value)?.note || '';
        note.hidden = !note.textContent;
        const ids = (select.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== note.id);
        if (!note.hidden) ids.unshift(note.id);
        if (ids.length) select.setAttribute('aria-describedby', ids.join(' '));
        else select.removeAttribute('aria-describedby');
      }
      select.value = getDraftValue(item, control);
      updateNote();
      select.addEventListener('change', () => {
        const option = optionByValue.get(select.value);
        if (!option || option.disabled === true) {
          select.value = control.current;
          updateNote();
          return;
        }
        // 現在値は command 無しでも正当。現在値以外で command が無い選択肢は送信不能なので戻す。
        if (option.value !== control.current && !option.command) {
          select.value = getDraftValue(item, control);
          updateNote();
          return;
        }
        updateNote();
        setDraftValue(item, control, option.value);
        updateEditPanelState(item);
      });
      field.appendChild(labelEl);
      field.appendChild(select);
      if (note) field.appendChild(note);
      return field;
    }

    function panelIdForItem(item) {
      const safe = String(item.id).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'task';
      return `task-edit-panel-${safe}`;
    }

    function buildEditPanel(item, isPending) {
      const saving = savingTasks.has(item.id);
      const panel = el('div', 'task-edit-panel');
      const panelId = panelIdForItem(item);
      panel.id = panelId;
      panel.setAttribute('tabindex', '-1');
      const panelFocusKey = focusKeyForPanel(item.id);
      panel.dataset.focusKey = panelFocusKey;
      focusTargets.set(panelFocusKey, panel);

      panel.addEventListener('keydown', (e) => {
        if (e && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cancelEditor(item);
        }
      });

      const header = el('div', 'task-edit-panel-head');
      const heading = el('span', 'task-edit-panel-title');
      heading.textContent = 'タスク編集';
      const dirtyDot = el('span', 'task-edit-dirty');
      dirtyDot.setAttribute('aria-label', '未保存の変更あり');
      dirtyDot.hidden = !isItemDirty(item);
      header.appendChild(heading);
      header.appendChild(dirtyDot);
      panel.appendChild(header);

      const controls = el('div', 'task-edit-controls');
      let firstControl = null;
      // section でグループ化する。判定は「直前の項目との比較」のみで行い、id をキーにした
      // Map で束ねない（間に別項目を挟んで同じ id が再登場した場合、離れた項目まで誤って
      // 1 グループへ統合されるのを防ぐため。issue #389）。
      let currentFieldset = null;
      let currentSectionId = null;
      for (const control of getControls(item)) {
        const controlEl = buildControl(item, control, saving || isPending);
        if (!firstControl) {
          firstControl = controlEl.childNodes[1] || controlEl;
        }
        const sectionId = (control.section && typeof control.section.id === 'string' && control.section.id)
          ? control.section.id
          : null;
        if (sectionId && sectionId === currentSectionId) {
          currentFieldset.appendChild(controlEl);
        } else if (sectionId) {
          const fieldset = el('fieldset', 'task-edit-section');
          if (control.section.label) {
            const legend = el('legend');
            legend.textContent = control.section.label;
            fieldset.appendChild(legend);
          }
          fieldset.appendChild(controlEl);
          controls.appendChild(fieldset);
          currentFieldset = fieldset;
          currentSectionId = sectionId;
        } else {
          controls.appendChild(controlEl);
          currentFieldset = null;
          currentSectionId = null;
        }
      }
      panel.appendChild(controls);

      const actions = el('div', 'task-edit-actions');
      const cancel = el('button', 'task-edit-cancel');
      cancel.type = 'button';
      // 保存中（送信済み・反映待ち）は下書き破棄ではなく「パネルを閉じる」操作になるため、
      // ボタンの文言・aria-label をその旨に切り替える（issue #406 植草 UX レビュー指摘）。
      if (saving) {
        cancel.textContent = '閉じる';
        cancel.setAttribute('aria-label', '保存中のためパネルを閉じる（保存処理は続きます）');
      } else {
        cancel.textContent = 'キャンセル';
      }
      cancel.disabled = false;
      const cancelFocusKey = focusKeyForCancel(item.id);
      cancel.dataset.focusKey = cancelFocusKey;
      focusTargets.set(cancelFocusKey, cancel);
      cancel.addEventListener('click', () => cancelEditor(item));

      const save = el('button', 'task-edit-save');
      save.type = 'button';
      save.textContent = '保存';
      save.disabled = !canSaveItem(item) || saving;
      const saveFocusKey = focusKeyForSave(item.id);
      save.dataset.focusKey = saveFocusKey;
      focusTargets.set(saveFocusKey, save);
      save.addEventListener('click', () => { saveEditor(item); });

      actions.appendChild(cancel);
      actions.appendChild(save);
      panel.appendChild(actions);

      renderedPanels.set(item.id, {
        node: panel,
        firstControl,
        saveButton: save,
        dirtyDot,
      });
      return panel;
    }

    function buildItem(item, group, depth, parent) {
      const li = el('li', 'task-item');
      li.dataset.id = item.id;
      let relationshipId = null;
      if (depth) {
        li.dataset.depth = String(Math.min(depth, 2));
        const relationship = el('span', 'task-item-sr-only');
        relationshipId = `task-relationship-${++relationshipSequence}`;
        relationship.id = relationshipId;
        const parentTitle = parent.title.replace(SPOKEN_TEXT_STRIP_RE, '').trim();
        const status = (item.statusLabel || group.label).replace(SPOKEN_TEXT_STRIP_RE, '');
        // 親タイトルが空なら、空の括弧を読み上げ文へ含めない。
        relationship.textContent = parentTitle
          ? `「${parentTitle}」のサブタスク。状態: ${status}`
          : `サブタスク。状態: ${status}`;
        li.appendChild(relationship);
      }
      if (item.emphasis) li.dataset.emphasis = item.emphasis;

      li.appendChild(buildTitle(item));

      const head = el('div', 'task-item-head');
      head.appendChild(buildStatusBadge(group, item));
      for (const badge of (item.badges || [])) {
        if (parent && badge.label === parentBadgeLabel(parent)) continue;
        head.appendChild(buildBadge(badge));
      }
      if (item.assignee) {
        const assignee = el('span', 'task-item-assignee');
        assignee.textContent = `${strings.assigneePrefix}${item.assignee}`;
        head.appendChild(assignee);
      }
      const editable = item.editable && Array.isArray(item.controls) && item.controls.length;
      const isEditing = editable && editingTaskId === item.id;
      const panelId = panelIdForItem(item);
      const showStart = !!item.startCommand && canSendCommands();
      // 開始と歯車は 1 つのまとまりとして右端に置き、折り返すときも一緒に次の行へ送る。
      const actions = (showStart || editable) ? el('span', 'task-item-actions') : null;
      if (showStart) {
        const startButton = el('button', 'task-item-start');
        startButton.type = 'button';
        const playIcon = buildIcon('play');
        if (playIcon) startButton.appendChild(playIcon);
        const labelEl = el('span', 'task-item-start-label');
        startButton.appendChild(labelEl);
        startButton.labelEl = labelEl;
        applyStartButtonState(startButton, item);
        const startButtonFocusKey = focusKeyForStartButton(item.id);
        startButton.dataset.focusKey = startButtonFocusKey;
        focusTargets.set(startButtonFocusKey, startButton);
        // 押せない間も aria-disabled のみでフォーカスは受けるため、操作は startTask の先頭で止める。
        startButton.addEventListener('click', () => { startTask(item.id); });
        actions.appendChild(startButton);
        renderedStartButtons.set(item.id, startButton);
      }
      if (editable) {
        const savingSelf = savingTasks.has(item.id);
        const startingSelf = startingTasks.has(item.id);
        const editButton = el('button', 'task-item-edit');
        editButton.type = 'button';
        editButton.setAttribute('aria-expanded', isEditing ? 'true' : 'false');
        editButton.setAttribute('aria-controls', panelId);
        // 保存中は「押せない」ことを aria-label にも明示する（見た目の aria-disabled だけだと
        // スクリーンリーダー利用者に伝わらない。issue #406 差し戻し: 植草 低）。開始中も同様。
        let editBlockedSuffix = '';
        if (savingSelf) editBlockedSuffix = strings.editBlockedSaving;
        else if (startingSelf) editBlockedSuffix = strings.editBlockedStarting;
        editButton.setAttribute('aria-label', `「${item.title}」を編集${editBlockedSuffix}`);
        // 押せない理由はツールチップにも出す（開始ボタンと同じ扱い）。
        editButton.title = `${strings.editTooltip}${editBlockedSuffix}`;
        const settingsIcon = buildIcon('settings');
        if (settingsIcon) editButton.appendChild(settingsIcon);
        // 無効化するのは「自分自身が保存中（反映待ち）・開始中」のときだけにする。別タスクが保存中でも
        // 編集ボタンは押せる（openEditor 側で、保存中の別パネルは確認なしで閉じてから新しいパネルを
        // 開く。issue #406 植草 UX レビュー指摘: 他タスクまで巻き添えで固まって見えるのを解消）。
        //
        // ネイティブの disabled は使わない。「閉じる」／Escape で保存中パネルを閉じたあと
        // pendingFocus でこのボタンへフォーカスを戻すが、disabled な要素は実ブラウザでは
        // focus() が効かず body へ落ちてしまう（issue #406 差し戻し: 植草 FAIL／安藤 MEDIUM）。
        // aria-disabled でフォーカス可能なまま見た目だけ無効化し、操作はクリックハンドラの
        // 先頭で止める（openEditor 自体も同条件で二重に止める。安藤 LOW）。
        if (savingSelf || startingSelf) editButton.setAttribute('aria-disabled', 'true');
        const editButtonFocusKey = focusKeyForEditButton(item.id);
        editButton.dataset.focusKey = editButtonFocusKey;
        focusTargets.set(editButtonFocusKey, editButton);
        editButton.addEventListener('click', () => {
          if (savingTasks.has(item.id) || startingTasks.has(item.id)) return;
          if (isEditing) {
            cancelEditor(item);
          } else {
            openEditor(item);
          }
        });
        actions.appendChild(editButton);
        renderedEditButtons.set(item.id, editButton);
      }
      if (actions) head.appendChild(actions);
      if (head.childNodes.length) li.appendChild(head);

      const visibleLinks = (item.links || []).filter((link) => link.rel !== 'queue' && link.rel !== 'target' && isSafeExternalUrl(link.url));
      if (visibleLinks.length) {
        const links = el('div', 'task-item-links');
        for (const link of visibleLinks) links.appendChild(buildLink(link));
        li.appendChild(links);
      }

      const isPending = !!getPending(item.id);
      if (isEditing) {
        li.appendChild(buildEditPanel(item, isPending));
      }

      const errorMessage = errors.get(item.id);
      const startErrorMessage = startErrors.get(item.id);
      if (isPending || errorMessage || startErrorMessage) {
        const feedback = el('div', 'task-item-feedback');
        if (isPending) {
          const p = el('span', 'task-item-pending');
          p.setAttribute('role', 'status');
          const pendingInfo = getPending(item.id);
          const slow = !!(pendingInfo && pendingInfo.slow);
          if (slow) p.dataset.state = 'slow';
          const saving = savingTasks.has(item.id);
          if (saving) {
            p.textContent = slow ? strings.savingPendingSlow : strings.savingPending;
          } else {
            p.textContent = slow ? strings.pendingSlow : strings.pending;
          }
          feedback.appendChild(p);
        }
        if (errorMessage) {
          const err = el('span', 'task-item-action-error');
          err.setAttribute('role', 'alert');
          err.textContent = errorMessage;
          feedback.appendChild(err);
        }
        if (startErrorMessage) {
          const err = el('span', 'task-item-action-error');
          err.setAttribute('role', 'alert');
          err.textContent = startErrorMessage;
          feedback.appendChild(err);
        }
        li.appendChild(feedback);
      }
      // Tab 移動先にも親子関係と状態を説明する。リンクなしでは span を読み順に残す。
      if (relationshipId) {
        const stack = [...li.children];
        while (stack.length) {
          const node = stack.pop();
          if (['A', 'BUTTON', 'SELECT', 'INPUT', 'TEXTAREA'].includes(node.tagName)) {
            const existing = node.getAttribute('aria-describedby');
            node.setAttribute('aria-describedby', existing ? `${existing} ${relationshipId}` : relationshipId);
          }
          stack.push(...node.children);
        }
      }
      return li;
    }

    // 宣言のタイトル先頭は対象 issue 番号。カードID・queueリンクは別の番号なので使わない。
    function parentBadgeLabel(parent) {
      const targetNumber = /^#(\d+) /.exec(parent.title);
      return targetNumber ? `親 #${targetNumber[1]}` : null;
    }

    function buildGroup(group, items) {
      const section = el('section', 'task-list-group');
      section.dataset.groupId = group.id;
      section.dataset.tone = contract.toneOrDefault(group.tone);

      const list = el('ul', 'task-list-items');
      for (const entry of items) list.appendChild(buildItem(entry.item, entry.group, entry.depth, entry.parent));
      section.appendChild(list);
      return section;
    }

    /**
     * ウィジェットを groupsEl へ描画する。
     * @param {object|null} widget  サニタイズ済みウィジェット（null 可）
     * @param {{ now?: number }} [options]
     * @returns {object} 描画に付随する情報（chrome 更新用）
     */
    function render(widget, options = {}) {
      // groupsEl を作り直す前に、その時点でフォーカスが当たっている要素の focusKey を控える
      // （issue #406 差し戻し: 安藤 MEDIUM）。以降のクリーンアップ処理は DOM に触れないため、
      // ここで捕まえておけば groupsEl.replaceChildren() 直前の状態と一致する。
      const capturedFocusKey = captureFocusKey();
      lastWidget = widget || null;
      // syncPending の前後で、消滅した編集対象アイテム由来の draft/pending を掃除する。
      cleanupEditorForWidget(lastWidget);
      syncPending(lastWidget);
      cleanupEditorForWidget(lastWidget);
      syncStarting(lastWidget, capturedFocusKey);
      renderedStartButtons.clear();
      renderedEditButtons.clear();
      renderedPanels.clear();
      focusTargets.clear();

      const now = (typeof options.now === 'number') ? options.now : Date.now();
      const stale = contract.isWidgetStale(lastWidget, { now });
      const viewer = lastWidget && lastWidget.viewer ? lastWidget.viewer : null;
      const githubMode = contract.isGithubMode(lastWidget);
      const filterEnabled = githubMode && !!viewer;

      const filterOptions = contract.deriveAssigneeFilterOptions(lastWidget, strings);
      const mode = filterEnabled
        ? contract.resolveAssigneeFilterMode(getFilterMode(), filterOptions)
        : 'all';
      const keyword = getKeyword().trim();

      groupsEl.replaceChildren();

      const groups = (lastWidget && Array.isArray(lastWidget.groups)) ? lastWidget.groups : [];
      const totalItems = contract.flatItems(lastWidget).length;
      let visibleItems = 0;
      let emptyReason = '';

      if (!lastWidget) {
        restoreFocus(capturedFocusKey);
        return { stale, viewer, githubMode, filterEnabled, filterOptions, filterMode: mode, totalItems, visibleItems, emptyReason, emptyText: '' };
      }

      // フィルタ後のカードだけで親子関係を解決する。元のグループは状態バッジに保持する。
      const visibleGroups = groups.map((group) => ({
        group,
        items: (filterEnabled ? contract.applyAssigneeFilter(group.items, mode, viewer) : (group.items || []))
          .filter((item) => !keyword || contract.matchesTaskKeyword(item, keyword)
            || (editingTaskId === item.id && isItemDirty(item))),
      }));
      const entries = visibleGroups.flatMap(({ group, items }) => items.map((item) => ({ item, group, depth: 0 })));
      const byId = new Map(entries.map((entry) => [entry.item.id, entry]));
      // 各経路の到達先を共有し、循環へ入る枝も通常表示へ戻す。
      const reachesRoot = new Map();
      function resolveReach(start) {
        const path = [];
        const onPath = new Set();
        let cursor = start;
        let result = true;
        for (;;) {
          if (reachesRoot.has(cursor)) { result = reachesRoot.get(cursor); break; }
          if (onPath.has(cursor)) { result = false; break; }
          onPath.add(cursor);
          path.push(cursor);
          const next = byId.get(cursor.item.parentId);
          if (!next) break;
          cursor = next;
        }
        for (const node of path) reachesRoot.set(node, result);
        return result;
      }
      const parentOf = new Map();
      for (const entry of entries) {
        const parent = byId.get(entry.item.parentId);
        if (parent && resolveReach(entry)) parentOf.set(entry, parent);
      }
      const children = new Map();
      for (const [child, parent] of parentOf) {
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(child);
      }
      const ordered = new Map(groups.map((group) => [group, []]));
      // 深い連鎖でも呼び出しスタックを消費しない。逆順で積み、兄弟の宣言順を保つ。
      for (const entry of entries) {
        if (parentOf.has(entry)) continue;
        const target = ordered.get(entry.group);
        const stack = [{ entry, depth: 0 }];
        while (stack.length) {
          const { entry: node, depth } = stack.pop();
          target.push({ item: node.item, group: node.group, depth, parent: parentOf.get(node)?.item });
          const family = children.get(node) || [];
          for (let i = family.length - 1; i >= 0; i--) stack.push({ entry: family[i], depth: depth + 1 });
        }
      }

      for (const group of groups) {
        const filtered = ordered.get(group);
        if (!filtered.length) continue;
        visibleItems += filtered.length;
        groupsEl.appendChild(buildGroup(group, filtered));
      }

      if (visibleItems === 0 && (keyword || !stale)) {
        const empty = el('div', 'task-list-empty');
        if (keyword) {
          emptyReason = `「${keyword}」に一致するタスクはありません`;
          const message = el('div', 'task-list-empty-keyword');
          const keywordGroup = el('span', 'task-list-empty-keyword-group');
          const keywordText = el('span', 'task-list-empty-keyword-value');
          keywordText.textContent = keyword;
          keywordGroup.appendChild(doc.createTextNode('「'));
          keywordGroup.appendChild(keywordText);
          keywordGroup.appendChild(doc.createTextNode('」に'));
          message.appendChild(keywordGroup);
          // 文節の境界だけで折り返し、末尾の一文字や助詞を孤立させない。
          for (const phrase of ['一致する', 'タスクは', 'ありません']) {
            message.appendChild(doc.createElement('wbr'));
            message.appendChild(doc.createTextNode(phrase));
          }
          message.title = emptyReason;
          empty.appendChild(message);
          const clear = el('button', 'task-list-empty-action');
          clear.type = 'button';
          clear.textContent = '絞り込みを解除';
          clear.addEventListener('click', () => deps.clearKeyword && deps.clearKeyword());
          empty.appendChild(clear);
          if (filterEnabled && mode !== 'all') {
            const allCount = contract.flatItems(lastWidget).filter((item) => contract.matchesTaskKeyword(item, keyword)).length;
            if (allCount) {
              const hint = el('div', 'task-list-empty-hint');
              hint.textContent = '担当者を「全員」にすると ';
              const count = el('span', 'task-list-empty-hint-count');
              count.textContent = `${allCount} 件あります`;
              hint.appendChild(count);
              empty.appendChild(hint);
              const all = el('button', 'task-list-empty-action');
              all.type = 'button';
              all.textContent = '全員を対象にする';
              all.addEventListener('click', () => deps.showAllAssignees && deps.showAllAssignees());
              empty.appendChild(all);
            }
          }
        } else if (totalItems === 0) emptyReason = lastWidget.emptyText || strings.empty;
        else if (mode === 'self') emptyReason = strings.emptySelf;
        else emptyReason = strings.emptyFiltered;
        if (!keyword) empty.textContent = emptyReason;
        groupsEl.appendChild(empty);
      }

      restoreFocus(capturedFocusKey);
      return {
        stale, viewer, githubMode, filterEnabled, filterOptions, filterMode: mode,
        totalItems, visibleItems, emptyReason, emptyText: lastWidget.emptyText || '',
      };
    }

    return {
      render,
      getLastWidget: () => lastWidget,
      hasPending: () => pending.size > 0,
      hasStarting: () => startingTasks.size > 0,
      isStartingSettledBy,
      hasOpenEditor: () => editingTaskId !== null,
    };
  }

  return { createTaskWidgetView, joinConfirm, DEFAULT_STRINGS };
});
