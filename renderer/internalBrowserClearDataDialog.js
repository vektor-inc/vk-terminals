// アプリ内ブラウザのログイン情報を消す画面（issue #847）。確認・実行中・結果を 1 つのモーダルで切り替える。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKInternalBrowserClearData = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {

const CLEAR_ACTION = ['confirm-clear-data', 'すべて消す'];
// message は、ページを閉じたタブがあるかで変わる。action が無い画面は「閉じる」だけにする。
const VIEWS = {
  confirm: {
    message: () => [
      'すべてのサイトの Cookie と保存データ（ログイン状態や設定など）を消します。',
      'アプリ内ブラウザだけがログアウトします。Chrome のログイン状態は変わりません。',
      'GitHub など、アプリ内ブラウザで直接ログインしたサイトもログアウトします。',
      '開いているタブは、消した後に自動で読み込み直します。入力中の内容は失われます。',
      'URL にログイン用の情報が含まれるサイトでは、読み込み直すとログイン状態に戻ることがあります。',
    ],
    cancel: 'キャンセル',
    action: CLEAR_ACTION,
  },
  done: {
    message: closed => [
      'アプリ内ブラウザに保存されていたログイン情報を消しました。',
      ...(closed ? ['開いていたタブは自動で読み込み直します。'] : []),
    ],
    cancel: '閉じる',
  },
  failed: {
    message: closed => [
      'ログイン情報を消せなかった可能性があります。',
      ...(closed ? ['開いていたタブは自動で読み込み直します。'] : []),
      'もう一度「すべて消す」を押してください。繰り返し失敗する場合は、アプリを再起動してから消してください。',
    ],
    cancel: '閉じる',
    action: CLEAR_ACTION,
  },
  pending: {
    message: closed => [
      '消去がまだ終わっていません。',
      '消去が終わるまで、アプリ内ブラウザのページは開けません。',
      ...(closed ? ['開いていたタブは、消去が終わると読み込み直します。'] : []),
      '終わったら、この画面に結果を表示します。',
    ],
    cancel: '閉じる',
  },
  inUse: {
    message: () => [
      'ログイン情報は消していません。',
      '別に起動しているアプリが、アプリ内ブラウザの保存データを使っています。そちらを終了してから、もう一度「すべて消す」を押してください。',
    ],
    cancel: '閉じる',
    action: CLEAR_ACTION,
  },
  restart: {
    message: () => [
      'ログイン情報を消せなかった可能性があります。',
      'アプリを再起動してから、もう一度消してください。',
    ],
    cancel: '閉じる',
  },
};

// main の応答と通知の内容を、画面の種類にする。
function viewName(result) {
  if (result?.ok === true) return 'done';
  if (result?.restart === true) return 'restart';
  if (result?.pending === true) return 'pending';
  if (result?.inUse === true) return 'inUse';
  return 'failed';
}

/**
 * 画面を開く関数を作る。
 *
 * @param {object} deps
 * @param {Document} deps.document
 * @param {object} deps.focusTraps focusTrap.js のスタック
 * @param {object} deps.escapeLayers escapeLayer.js のスタック
 * @param {Function} deps.invoke main の呼び出し
 * @param {Function} deps.on main からの通知の受け取り
 * @param {Function} deps.canRestoreFocus 閉じた後に元の要素へフォーカスを戻せるか
 * @returns {Function} 画面を開く。開いている間の呼び出しは無視する
 */
function createClearDataDialog({ document, focusTraps, escapeLayers, invoke, on, canRestoreFocus }) {
  let open = false;
  // 開いている画面だけが、消去の状態の通知を受け取る。
  let receive = () => {};
  on('internal-browser:clear-state', state => receive(state));

  return function openClearDataDialog(restoreFocusElement = document.activeElement) {
    if (open) return;
    open = true;

    const element = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    };
    const overlay = element('div', 'confirm-overlay');
    const modal = element('div', 'confirm-modal clear-data-modal');
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'clear-data-title');
    modal.setAttribute('aria-describedby', 'clear-data-message');
    modal.tabIndex = -1;
    const title = element('h2', 'confirm-title', 'アプリ内ブラウザのログイン情報を消す');
    title.id = 'clear-data-title';
    const message = element('div', 'confirm-message');
    message.id = 'clear-data-message';
    message.setAttribute('aria-live', 'polite');
    const actions = element('div', 'confirm-actions');
    const cancelButton = element('button', 'confirm-cancel');
    cancelButton.type = 'button';
    const actionButton = element('button');
    actionButton.type = 'button';
    actions.append(cancelButton, actionButton);
    modal.append(title, message, actions);
    overlay.append(modal);
    document.body.append(overlay);

    let running = false;
    // 途中経過を表示している実行の番号と、消去の応答より先に届いた通知（実行の番号ごと）。
    let shownRunId = null;
    const early = new Map();
    let unregisterEscapeLayer = () => {};
    let releaseFocusTrap = () => {};
    const close = () => {
      // 消している間は閉じない（結果を必ず見せる）。
      if (running) return;
      receive = () => {};
      unregisterEscapeLayer();
      releaseFocusTrap();
      const active = document.activeElement;
      const shouldRestore = !active || active === document.body || overlay.contains(active);
      overlay.remove();
      open = false;
      if (shouldRestore && canRestoreFocus(restoreFocusElement)) restoreFocusElement.focus();
    };
    const show = (name, tabs = 0) => {
      const view = VIEWS[name];
      message.replaceChildren(...view.message(tabs > 0).map(text => element('p', '', text)));
      cancelButton.textContent = view.cancel;
      // 隠すボタンにフォーカスが残らないようにする。
      if (!view.action && document.activeElement === actionButton) cancelButton.focus();
      actionButton.hidden = !view.action;
      if (!view.action) return;
      const [className, label] = view.action;
      actionButton.className = className;
      actionButton.textContent = label;
    };
    const setRunning = value => {
      running = value;
      cancelButton.disabled = value;
      actionButton.disabled = value;
    };
    const clear = async () => {
      setRunning(true);
      shownRunId = null;
      early.clear();
      actionButton.textContent = '消しています…';
      // 無効にしたボタンからフォーカスが外れないよう、モーダル本体へ移す。
      modal.focus();
      let result;
      try { result = await invoke('internal-browser:clear-data'); }
      catch (_) { result = null; }
      setRunning(false);
      // 途中経過の応答より先に結果などの通知が届いていたら、通知の内容を出す。
      if (result?.pending === true) {
        result = early.get(result.runId) ?? result;
        if (result.pending === true) shownRunId = result.runId;
      }
      early.clear();
      show(viewName(result), result?.tabs);
      cancelButton.focus();
    };
    receive = state => {
      if (running) {
        // 同じ実行の結果が先に届いていれば、途中の状態で上書きしない。
        const kept = early.get(state.runId);
        if (!kept || kept.pending === true) early.set(state.runId, state);
        return;
      }
      if (shownRunId === null || state.runId !== shownRunId) return;
      if (state.pending !== true) shownRunId = null;
      show(viewName(state), state.tabs);
    };

    cancelButton.addEventListener('click', close);
    actionButton.addEventListener('click', clear);
    overlay.addEventListener('mousedown', event => {
      if (event.target !== overlay) return;
      event.preventDefault();
      close();
    });
    unregisterEscapeLayer = escapeLayers.register(close);
    show('confirm');
    releaseFocusTrap = focusTraps.activate(modal, { initialFocus: cancelButton });
  };
}

return { createClearDataDialog };
});
