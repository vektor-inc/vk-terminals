// アプリ内ブラウザのログイン情報を消す画面（issue #847）。確認・実行中・結果を 1 つのモーダルで切り替える。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKInternalBrowserClearData = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {

const VIEWS = {
  confirm: {
    message: [
      'すべてのサイトの Cookie と保存データ（ログイン状態や設定など）を消します。',
      'アプリ内ブラウザだけがログアウトします。Chrome のログイン状態は変わりません。',
      'GitHub など、アプリ内ブラウザで直接ログインしたサイトもログアウトします。',
    ],
    cancel: 'キャンセル',
    action: ['clear', 'confirm-clear-data', 'すべて消す'],
  },
  done: {
    message: [
      'ログイン情報を消しました。',
      '開いているタブは、再読み込みするまで前の表示のままです。再読み込みすると、入力中の内容は失われます。',
    ],
    cancel: '閉じる',
    action: ['reload', 'confirm-start-task', '開いているタブを再読み込み'],
  },
  failed: {
    message: [
      'ログイン情報を消せなかった可能性があります。',
      'もう一度「すべて消す」を押してください。繰り返し失敗する場合は、アプリを再起動してから消してください。',
    ],
    cancel: '閉じる',
    action: ['clear', 'confirm-clear-data', 'すべて消す'],
  },
  pending: {
    message: [
      '消去がまだ終わっていません。',
      'しばらく待ってから、もう一度「すべて消す」を押してください。この表示が続く場合は、アプリを再起動してから消してください。',
    ],
    cancel: '閉じる',
    action: ['clear', 'confirm-clear-data', 'すべて消す'],
  },
};

/**
 * 画面を開く関数を作る。
 *
 * @param {object} deps
 * @param {Document} deps.document
 * @param {object} deps.focusTraps focusTrap.js のスタック
 * @param {object} deps.escapeLayers escapeLayer.js のスタック
 * @param {Function} deps.invoke main の呼び出し
 * @param {Function} deps.canRestoreFocus 閉じた後に元の要素へフォーカスを戻せるか
 * @returns {Function} 画面を開く。開いている間の呼び出しは無視する
 */
function createClearDataDialog({ document, focusTraps, escapeLayers, invoke, canRestoreFocus }) {
  let open = false;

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
    let unregisterEscapeLayer = () => {};
    let releaseFocusTrap = () => {};
    const close = () => {
      // 消している間は閉じない（結果を必ず見せる）。
      if (running) return;
      unregisterEscapeLayer();
      releaseFocusTrap();
      const active = document.activeElement;
      const shouldRestore = !active || active === document.body || overlay.contains(active);
      overlay.remove();
      open = false;
      if (shouldRestore && canRestoreFocus(restoreFocusElement)) restoreFocusElement.focus();
    };
    const show = name => {
      const view = VIEWS[name];
      message.replaceChildren(...view.message.map(text => element('p', '', text)));
      cancelButton.textContent = view.cancel;
      const [kind, className, label] = view.action;
      actionButton.dataset.kind = kind;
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
      actionButton.textContent = '消しています…';
      // 無効にしたボタンからフォーカスが外れないよう、モーダル本体へ移す。
      modal.focus();
      let result;
      try { result = await invoke('internal-browser:clear-data'); }
      catch (_) { result = null; }
      setRunning(false);
      if (result?.ok === true) show('done');
      else show(result?.pending === true ? 'pending' : 'failed');
      // 再読み込みは入力中の内容を失うため、既定は閉じる側にする。
      cancelButton.focus();
    };

    cancelButton.addEventListener('click', close);
    actionButton.addEventListener('click', () => {
      if (actionButton.dataset.kind === 'clear') { clear(); return; }
      close();
      invoke('internal-browser:reload-tabs').catch(() => {});
    });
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
