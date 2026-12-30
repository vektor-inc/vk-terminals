// 偽 CLI 共通の標準入力の読み取り。分割の位置の確認は tests/residentRoomCliInput.test.js。
// 偽 CLI のソースへ埋め込むため、ほかのヘルパーを読み込まない。

/**
 * 端末からの入力を読む。多バイト文字がチャンクの途中で分かれても、貼り付けの開始・終了の印（ESC [ 200 ~ / ESC [ 201 ~）が分かれても、元どおりに読む。
 * 待っている印の先頭に一致する末尾は、次のチャンクまで持ち越す。印に見えて違う並び（Esc だけ・矢印キーなど）は、次のチャンクで印でないと分かった時点で、ふつうのキーとして流す。
 * 偽 CLI のソースへ埋め込むため、この関数は外の変数を使わない。
 * @param {{onPaste: (text: string) => void, onKey: (char: string) => void}} handlers 貼り付けは 1 回分をまとめて、そのほかは 1 文字ずつ渡す
 * @returns {((data: Buffer|string) => void) & {interrupt: () => void}} interrupt は、受け取り途中の貼り付けをそこまでの本文で渡して通常の状態へ戻し、持ち越した印の一部と文字の途中のバイトを捨てる
 */
function createInputReader({ onPaste, onKey }) {
  const START = '\x1b[200~';
  const END = '\x1b[201~';
  const newDecoder = () => new (require('string_decoder').StringDecoder)('utf8');
  let decoder = newDecoder();
  let pasting = null;
  let held = '';
  const heldLength = (text, mark) => { for (let n = Math.min(mark.length - 1, text.length); n > 0; n -= 1) if (mark.startsWith(text.slice(-n))) return n; return 0; };
  const read = data => {
    let text = held + (typeof data === 'string' ? data : decoder.write(data));
    held = '';
    while (text) {
      if (pasting !== null) {
        const end = text.indexOf(END);
        if (end < 0) { const keep = heldLength(text, END); pasting += text.slice(0, text.length - keep); held = text.slice(text.length - keep); text = ''; }
        else { const body = pasting + text.slice(0, end); pasting = null; text = text.slice(end + END.length); onPaste(body); }
      } else {
        const start = text.indexOf(START);
        if (start < 0) { const keep = heldLength(text, START); for (const ch of text.slice(0, text.length - keep)) onKey(ch); held = text.slice(text.length - keep); text = ''; }
        else { for (const ch of text.slice(0, start)) onKey(ch); pasting = ''; text = text.slice(start + START.length); }
      }
    }
  };
  read.interrupt = () => {
    const body = pasting;
    pasting = null; held = ''; decoder = newDecoder();
    if (body !== null) onPaste(body);
  };
  return read;
}

module.exports = { createInputReader };
