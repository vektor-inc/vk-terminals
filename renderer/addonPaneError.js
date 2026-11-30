'use strict';

// main からの結果と IPC 例外を、追加リストの案内文へ変換する。
(function (root) {
  function addonPaneErrorMessage(result) {
    const message = String(result?.error || '');
    if (message === 'shell-unsupported' || message.includes('ADDON_UNSUPPORTED_SHELL')) {
      return `この機能は zsh・bash・sh で使えます${result?.shell ? `（現在のシェル: ${result.shell}）` : ''}`;
    }
    if (message === 'cwd-missing' || message.includes('ADDON_CWD_MISSING:')) {
      const marker = 'ADDON_CWD_MISSING:';
      const cwd = result?.cwd || message.slice(message.indexOf(marker) + marker.length);
      return `作業フォルダが見つかりません: ${cwd}`;
    }
    if (message.includes('ADDON_CHANGED')) return '確認後に内容が変わったため、起動を中止しました。もう一度開いて確認してください';
    if (message === 'invalid' || message.includes('ADDON_INVALID')) return '宣言の内容に問題があるため、作業ペインを開けませんでした';
    return '作業ペインを開けませんでした';
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { addonPaneErrorMessage };
  root.addonPaneErrorMessage = addonPaneErrorMessage;
})(typeof window !== 'undefined' ? window : globalThis);
