// Node と renderer で、自動応答・通知を同じ基準で除外する。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKTerminalUserInput = api;
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

// xterm.js が端末からの問い合わせへ自動で返す応答と、フォーカス・マウス通知。
// これらは onData に利用者のキー入力と同じ形で届くため、信頼確認の自動応答を止める
// 判定から除外する。矢印キー等の一般的な CSI はここへ含めない。
// Shift+F3 と Ctrl+F3 はカーソル位置応答と同じ形のため、安全側で自動応答として除外する。
const TERMINAL_AUTOMATIC_INPUT_PATTERN = new RegExp([
  '\\x1b\\[\\??\\d+;\\d+R',
  '\\x1b\\[\\??\\d+;\\d+\\$y',
  '\\x1b\\[0n',
  '\\x1b\\[[?>=][0-9;]*c',
  '\\x1b\\[\\?[0-9;]*u',
  '\\x1b\\[[IO]',
  '\\x1b\\[<[0-9]+;[0-9]+;[0-9]+[Mm]',
  '\\x1b\\[M[\\s\\S]{3}',
  '\\x1b\\](?:10|11);[\\s\\S]*?(?:\\x07|\\x1b\\\\)',
].join('|'), 'g');

/**
 * xterm.js の自動応答・通知を除いたあとに、利用者または外部 API 由来の入力が残るか判定する。
 *
 * @param {string} input - terminal:input または POST /api/send から PTY へ渡す入力。
 * @returns {boolean} 利用者操作として扱う入力が1文字でも残る場合は true。
 */
function containsUserTerminalInput(input) {
  if (typeof input !== 'string') return input !== undefined && input !== null;
  return input.replace(TERMINAL_AUTOMATIC_INPUT_PATTERN, '').length > 0;
}

// 仕様書の1バイト分類表。ここに無い制御文字は、回答の可能性を残す。
const EDITING_CONTROL_KEYS = new Set([
  0x00, // マーク
  0x01, 0x02, 0x05, 0x06, // 行頭・左右・行末
  0x07, 0x08, 0x09, // 検索取消・Backspace・補完
  0x0b, 0x0c, 0x0e, // 行末削除・再描画・次の履歴
  0x10, 0x11, 0x12, 0x13, // 前の履歴・文字挿入・履歴検索
  0x14, 0x15, 0x16, 0x17, // 入替・行頭削除・画像/文字挿入・単語削除
  0x18, 0x19, 0x1d, 0x1f, 0x7f, // 編集接頭辞・復元・文字検索・undo・Backspace
]);
const ALT_EDITING_CONTROL_KEYS = new Set([
  0x07, 0x08, 0x09, 0x0a, 0x0c, 0x0d, // 取消・単語削除・Tab挿入・改行・再描画
  0x12, 0x19, 0x1b, 0x1d, 0x7f, // 行復元・引数挿入・補完・逆検索・単語削除
]);
const ALT_EDITING_TEXT_KEYS = new Set(' bcdflnprtuy0123456789-.&*<=>?~\\_');
const CTRL_PUNCTUATION_KEYS = new Map([
  [32, 0], [64, 0], [91, 27], [92, 28], [93, 29], [94, 30], [95, 31], [63, 127],
  [51, 27], [52, 28], [53, 29], [54, 30], [55, 31], [56, 127],
]);

/** 復号したキーを、制御文字・Alt編集・通常文字の分類表に当てる。 */
function isSubmitKey(code, modifiers = 1, { choice = false, event = 1 } = {}) {
  if (event === 3) return false; // キーを離すだけでは回答しない。
  const bits = modifiers - 1;
  const alt = !!(bits & 2);
  // kittyの機能キー番号とテンキーを、通常の同じキーへ合わせる。
  if (code >= 57348 && code <= 57357) return false;
  if (code >= 57417 && code <= 57427) return false;
  if (code === 57344) code = 27;
  if (code === 57345 || code === 57414) code = 13;
  if (code === 57346) code = 9;
  if (code === 57347) code = 127;
  if (code >= 57399 && code <= 57408) code = 48 + (code - 57399);
  if (code === 13) return !(bits & 3); // Shift/Alt+Enterは入力欄の改行。
  if (bits & 0x38) return true; // Super/Hyper/Metaとの未知の組み合わせ。
  if (bits & 4) {
    if (code >= 65 && code <= 90) code -= 64;
    else if (code >= 97 && code <= 122) code -= 96;
    else if (CTRL_PUNCTUATION_KEYS.has(code)) code = CTRL_PUNCTUATION_KEYS.get(code);
    else if (code >= 32 && code !== 127) return true;
  }
  if (code < 32 || code === 127) {
    return !(alt ? ALT_EDITING_CONTROL_KEYS : EDITING_CONTROL_KEYS).has(code);
  }
  if (alt) return !ALT_EDITING_TEXT_KEYS.has(String.fromCodePoint(code).toLowerCase());
  if (code >= 57344 && code <= 63743) return true; // 未分類の機能キー。
  return choice && /^[0-9yn]$/i.test(String.fromCodePoint(code));
}

/** 確認への回答になりうる入力か判定する。曖昧な制御入力は回答として扱う。 */
function isSubmitTerminalInput(input, { kind } = {}) {
  if (kind === 'drop') return false;
  if (kind === 'api') return true;
  if (typeof input !== 'string') return input != null;
  // 括弧内の改行を送信と取り違えない。括弧の前後のキーだけを調べる。
  const data = input.replace(/\x1b\[200~[\s\S]*?(?:\x1b\[201~|$)/g, '')
    .replace(TERMINAL_AUTOMATIC_INPUT_PATTERN, '');
  if (!data) return false;
  if (kind === 'paste') return /[\r\n]/.test(data);
  if (/^[0-9yn]$/i.test(data)) return true;

  // 連打や、文字・編集・Enterが1回のonDataにまとまった場合もキー単位で読む。
  for (let at = 0; at < data.length;) {
    const rest = data.slice(at);
    if (rest[0] !== '\x1b') {
      const code = data.codePointAt(at);
      if ((code < 32 || code === 127) && isSubmitKey(code)) return true;
      at += code > 0xffff ? 2 : 1;
      continue;
    }
    const csi = rest.match(/^\x1b\[[0-?]*[ -/]*[@-~]/);
    if (csi) {
      const key = csi[0];
      at += key.length;
      // 移動・編集キー（修飾付きも含む）とShift+Tab。
      if (/^\x1b\[(?:1(?:;\d+(?::[123])?)?)?[ABCDHF]$/.test(key)
        || /^\x1b\[[1-8](?:;\d+(?::[123])?)?~$/.test(key)
        || /^\x1b\[(?:1;\d+)?Z$/.test(key)) continue;
      const kitty = key.match(/^\x1b\[(\d+)(?::[\d:]*)?(?:;(\d*)(?::([123]))?)?(?:;[\d:]*)?u$/);
      const modify = key.match(/^\x1b\[27;(\d+);(\d+)~$/);
      if (!kitty && !modify) return true;
      const code = Number(kitty ? kitty[1] : modify[2]);
      const modifiers = Number((kitty ? kitty[2] : modify[1]) || 1);
      if (!Number.isSafeInteger(code) || code > 0x10ffff) return true;
      if (isSubmitKey(code, modifiers, { choice: key.length === data.length, event: Number(kitty?.[3] || 1) })) return true;
      continue;
    }
    const ss3 = rest.match(/^\x1bO[ABCDHF]/);
    if (ss3) { at += ss3[0].length; continue; }
    if (rest.length === 1) return true; // 単独Esc。
    const code = rest.codePointAt(1);
    if (isSubmitKey(code, 3)) return true; // ESC前置はAlt。未知の組み合わせもここで扱う。
    at += 1 + (code > 0xffff ? 2 : 1);
  }
  return false;
}

// 端末の問い合わせ（DSR・DA・DECRQM・kitty キーボード・OSC 色）への応答だけ。
// フォーカス通知は別判定で採り直し対象にする。マウス通知は対象外。
const TERMINAL_QUERY_REPLY_PATTERN = new RegExp([
  '\\x1b\\[\\??\\d+;\\d+R',
  '\\x1b\\[\\??\\d+;\\d+\\$y',
  '\\x1b\\[0n',
  '\\x1b\\[[?>=][0-9;]*c',
  '\\x1b\\[\\?[0-9;]*u',
  '\\x1b\\](?:10|11);[\\s\\S]*?(?:\\x07|\\x1b\\\\)',
].join('|'), 'g');

/**
 * 入力が端末の問い合わせへの応答だけで構成されているか判定する。
 * 画面出力を伴わない書き込みとして、静止後の画面識別値の採り直しを予約してよいかの判定に使う。
 *
 * @param {*} input - terminal:input で PTY へ渡す入力。
 * @returns {boolean} 空でなく、問い合わせ応答以外が1文字も残らない場合のみ true。
 */
function isTerminalQueryReplyOnly(input) {
  if (typeof input !== 'string' || input.length === 0) return false;
  return input.replace(TERMINAL_QUERY_REPLY_PATTERN, '').length === 0;
}

/**
 * フォーカス通知だけの入力か判定する。通常入力後の出力待ち中は採り直しを予約できない。
 * 予約後に可視出力が届いた場合は取り消す。
 *
 * @param {*} input - terminal:input で PTY へ渡す入力。
 * @returns {boolean} フォーカス通知だけで構成される場合のみ true。
 */
function isTerminalFocusNotificationOnly(input) {
  return typeof input === 'string' && input.length > 0
    && /^(?:\x1b\[[IO])+$/.test(input);
}

/**
 * ペインごとに、利用者（または API）の入力があった回数を数える（issue #621）。
 * 端末の問い合わせへの応答やフォーカス・マウス通知では数を進めない。
 * 自動で起動し直す前に、待っている間に利用者が入力していないかを照合するために使う。
 *
 * @returns {{note: (id: string, data: *) => void, get: (id: string) => number, delete: (id: string) => void}}
 */
function createUserInputRevisions() {
  const revisions = new Map();
  return {
    // 利用者の入力を含む書き込みのときだけ番号を進める。
    note(id, data) {
      if (typeof data === 'string' && data.length > 0 && containsUserTerminalInput(data)) {
        revisions.set(String(id), (revisions.get(String(id)) || 0) + 1);
      }
    },
    get(id) {
      return revisions.get(String(id)) || 0;
    },
    delete(id) {
      revisions.delete(String(id));
    },
  };
}

return { isSubmitTerminalInput, containsUserTerminalInput, isTerminalQueryReplyOnly, isTerminalFocusNotificationOnly, createUserInputRevisions };
});
