'use strict';

// Enter / Space / Escape の押しっぱなし（keydown の繰り返し）が、押し始めた場所と別の場所へ届かないようにする。
//
// 押したままの間にフォーカスが動くことがある（「閉じる」で押したペインが消える・カードを押して常駐の入力欄へ移る・
// 確認ダイアログで確定して閉じる・Escape でサイドバーを閉じて常駐の入力欄へ移る、など）。そのまま繰り返しを通すと、
// 押し始めたときと別の場所（別のペインの入力欄、入力待ちの AI への「確認への返事」や ESC による中断、別のボタン）へ、続けてキーが届く。
// 押し始めがターミナルの入力欄（xterm の textarea）なら、押し続けは端末への入力そのものなので、対象が変わっても通す。
// それ以外（ボタン・設定や検索の input・チェックボックスなど）で押し始めたときは、いまの対象が押し始めた要素と同じ
// （かつ画面に残っている）ときだけ通す。押し始めた要素がもう DOM に無い（確認ダイアログを閉じたなど）ときも「別の要素」として扱う。
// 押し始め（repeat でない keydown）をこの置き場に記録し、押し始めを見ていない繰り返しも遮る（別の WebContents、たとえばアプリ内ブラウザのページで押し始めて、
// アプリ側へフォーカスが移ったあとの繰り返し。ウィンドウがフォーカスを失って記録を消したあと、押したまま戻ってきた繰り返しも同じ。離して押し直せば届く）。
// 初回の keydown（repeat でないもの）は遮らない。IME の変換中（isComposing・keyCode 229）の keydown は遮らないが、押し始めとして記録する
// （ターミナルで変換の確定に Enter を押し、そのまま押し続けたときに、押し始めがターミナルとして扱われるように）。
// 対象のキーかどうかは event.key、記録と解除の単位は event.code（無ければ event.key）。通常の Enter とテンキーの Enter は別のキーとして記録する。
// 記録はそのキーを離す・ウィンドウがフォーカスを失う・取り込みを解除するときに消す。
//
// Node（require）とブラウザ（<script>）の両方から使える UMD 形式。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKHeldKeyGuard = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {

// 押しっぱなしを守る対象のキー（event.key）。Enter はボタンの実行、Space はボタンの実行と入力欄への空白、Escape は閉じる操作と AI への中断。
const GUARDED_KEYS = new Set(['Enter', ' ', 'Escape']);
// IME の変換中は event.key が 'Process' などになるため、押し始めの記録に限り event.code でも対象のキーを判定する。
const GUARDED_CODES = new Set(['Enter', 'NumpadEnter', 'Space', 'Escape']);

// 記録と解除の単位。物理キー（event.code）が取れればそれ、無ければ event.key。
const keyIdOf = event => event.code || event.key;

// ターミナルの入力欄（xterm の textarea）か。
function isTerminalInput(element) {
  return !!element && typeof element === 'object' && element.classList?.contains?.('xterm-helper-textarea') === true;
}

// 記録の置き場と判定。DOM に触れないので単体テストできる。
function createHeldKeyGuard() {
  const started = new Map(); // keyId -> { element, terminal }

  return {
    // keydown を渡す。届けてはいけない繰り返しなら true（呼び出し側が preventDefault と stopPropagation をする）。
    shouldBlock(event) {
      if (!event) return false;
      const composing = event.isComposing === true || event.keyCode === 229;
      if (composing) {
        // 変換中は遮らない。押し始めだけ記録する。
        if (!event.repeat && (GUARDED_KEYS.has(event.key) || GUARDED_CODES.has(event.code))) {
          started.set(keyIdOf(event), { element: event.target || null, terminal: isTerminalInput(event.target) });
        }
        return false;
      }
      if (!GUARDED_KEYS.has(event.key)) return false;
      const id = keyIdOf(event);
      if (!event.repeat) {
        started.set(id, { element: event.target || null, terminal: isTerminalInput(event.target) });
        return false;
      }
      const record = started.get(id);
      // 押し始めを見ていない繰り返しは遮る。押し始めがターミナルの入力欄なら、対象が変わっても通す。
      if (!record) return true;
      if (record.terminal) return false;
      const same = record.element && event.target === record.element && record.element.isConnected !== false;
      return !same;
    },
    // keyup（event.code と event.key を持つもの）を渡す。keydown と keyup で event.key が食い違っても、同じ物理キーの記録を消す。
    release(event) { if (event) started.delete(keyIdOf(event)); },
    reset() { started.clear(); },
  };
}

// document とウィンドウへ取り込みを付ける。戻り値は解除関数。
// document の capture で最初に受けるため、登録は他の keydown の capture（Escape・フォーカストラップ・表示操作の記録）より前に行う。
function installHeldKeyGuard(documentRef, windowRef) {
  const guard = createHeldKeyGuard();
  const onKeyDown = event => {
    if (!guard.shouldBlock(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
  };
  const onKeyUp = event => guard.release(event);
  const onBlur = () => guard.reset();
  documentRef.addEventListener('keydown', onKeyDown, true);
  documentRef.addEventListener('keyup', onKeyUp, true);
  windowRef.addEventListener('blur', onBlur);
  return () => {
    documentRef.removeEventListener('keydown', onKeyDown, true);
    documentRef.removeEventListener('keyup', onKeyUp, true);
    windowRef.removeEventListener('blur', onBlur);
    guard.reset();
  };
}

return { GUARDED_KEYS, isTerminalInput, createHeldKeyGuard, installHeldKeyGuard };
});
