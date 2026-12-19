'use strict';

// Enter / Space の押しっぱなし（keydown の繰り返し）が、押し始めた場所と別の場所へ届かないようにする。
//
// 押したままの間にフォーカスが動くことがある（「閉じる」で押したペインが消える・カードを押して常駐の入力欄へ移る・
// 確認ダイアログで確定して閉じる、など）。そのまま繰り返しを通すと、押し始めたときと別の場所
// （別のペインの入力欄、入力待ちの AI への「確認への返事」、別のボタン）へ、続けて Enter や Space が届く。
// 押し始めたのが入力欄（ターミナルの textarea・input・textarea・contenteditable）なら、押し続けは入力そのものなので通す。
// 入力欄以外で押し始めたときは、いまの対象が押し始めた要素と同じ（かつ画面に残っている）ときだけ通す。
// 押し始めた要素がもう DOM に無い（確認ダイアログを閉じたなど）ときも「別の要素」として扱う。
// 記録はキーごとに持ち、そのキーを離す・ウィンドウがフォーカスを失う・取り込みを解除するときに消す。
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

// 押しっぱなしを守る対象のキー（event.key）。Enter はボタンの実行、Space はボタンの実行と入力欄への空白。
const GUARDED_KEYS = new Set(['Enter', ' ']);

// 入力欄か。ターミナルの入力欄（xterm の textarea）・input・textarea・contenteditable。
function isTextEntry(element) {
  if (!element || typeof element !== 'object') return false;
  if (element.isContentEditable === true) return true;
  const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
  return tag === 'TEXTAREA' || tag === 'INPUT';
}

// 記録の置き場と判定。DOM に触れないので単体テストできる。
function createHeldKeyGuard() {
  const started = new Map(); // key -> { element, textEntry }

  return {
    // keydown を渡す。届けてはいけない繰り返しなら true（呼び出し側が preventDefault と stopPropagation をする）。
    shouldBlock(event) {
      if (!event || !GUARDED_KEYS.has(event.key) || event.isComposing || event.keyCode === 229) return false;
      if (!event.repeat) {
        started.set(event.key, { element: event.target || null, textEntry: isTextEntry(event.target) });
        return false;
      }
      const record = started.get(event.key);
      // 押し始めを見ていない繰り返し（ウィンドウがフォーカスを失って記録を消したあとなど）は、今までどおり通す。
      if (!record || record.textEntry) return false;
      const same = record.element && event.target === record.element && record.element.isConnected !== false;
      return !same;
    },
    release(key) { started.delete(key); },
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
  const onKeyUp = event => guard.release(event.key);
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

return { GUARDED_KEYS, isTextEntry, createHeldKeyGuard, installHeldKeyGuard };
});
