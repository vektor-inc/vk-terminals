'use strict';
// 常駐エージェントのペインへ、アプリが決めた文（引き継ぎの依頼・預かった文・利用者が書いた文）を貼り付けて送信する（#731）。
// 既存の paneSend と同じ本文の照合（pasteEcho）と受理の確認（入力欄が空になること）を使い、結果を 3 つに分ける。
//   'delivered'  : 本文が入力欄に現れ、Enter のあと入力欄が空になった（受理を確認した）。
//   'not-sent'   : 何も送っていない、または貼り付けた自動挿入分を、同じ入力欄で照合できたうえで取り除いて取りやめた。
//   'unconfirmed': 貼り付け・Enter のどちらかを書いたが、受理を確認できなかった。自動挿入分を照合して取り除けたと確かめられなかった場合も含む。呼び出し側は自動で再送しない。
// 貼り付けの直前と Enter の直前に shouldContinue() を同期で確かめ、取り消された・世代が変わったときは Enter を送らない。
// 画面の文書の世代（getRenderGeneration）が渡されたときは、画面の応答に本体が付けた世代（renderGeneration）が、いまの世代と一致するものだけを使う。
// 本文を貼り付けたあとに世代が変わったら（ウィンドウが閉じた・文書が切り替わった）、Enter も Ctrl+U も書かず 'unconfirmed' を返す。
const { inputField, normalizeDeliveryText, normalizeInputFooter, pasteEcho } = require('./paneSend');

const CLEAR_ATTEMPTS = 3;
const ABORT_TIMEOUT_MS = 3000;

/**
 * @param {object} deps
 * @param {(id: string) => object|undefined} deps.getPty
 * @param {(id: string) => Promise<object|null>} deps.requestScreen
 * @param {(id: string) => number} deps.getGeneration
 * @param {(id: string) => number} deps.getWriteVersion
 * @param {() => number} [deps.getRenderGeneration] 画面の文書の世代（省略時は世代を照合しない）
 * @param {{isCurrent: Function, capture: Function, writeEnter: Function}} deps.guard 画面の識別値の照合と、条件付きの Enter
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @returns {(termId: string, text: string, snapshot: object|null, options?: {shouldContinue?: () => boolean}) => Promise<'delivered'|'not-sent'|'unconfirmed'>}
 */
function createPaneTextDelivery({ getPty, requestScreen, getGeneration, getWriteVersion, guard, getRenderGeneration = null, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  return async function deliver(termId, rawText, snapshot, { shouldContinue = () => true, onSubmitted = () => {} } = {}) {
    const validated = normalizeDeliveryText(rawText);
    const pty = getPty(termId);
    const generation = getGeneration(termId);
    const documentGeneration = getRenderGeneration ? getRenderGeneration() : null;
    const documentCurrent = () => !getRenderGeneration || getRenderGeneration() === documentGeneration;
    const current = state => !!state && (!getRenderGeneration || (state.renderGeneration === documentGeneration && documentCurrent())) && state.screenIdentifierGeneration === generation
      && guard.isCurrent(termId, { agentGeneration: generation, screenIdentifier: state.screenIdentifier });
    // 常駐への配達だけで罫線長をそろえ、ペイン幅の変化を入力欄の変更と誤認しない。
    const deliveryField = state => {
      const field = inputField(state);
      return field ? { ...field, footer: normalizeInputFooter(field.footer) } : null;
    };
    const originalField = snapshot ? deliveryField(snapshot) : null;
    // 貼り付けモードと、空の入力欄を確かめられたときだけ送る（書きかけの文と混ぜない）。
    if (!validated.ok || !pty || !current(snapshot) || !originalField || originalField.text !== '' || snapshot.bracketedPaste !== true || !shouldContinue()) return 'not-sent';
    const text = validated.text;
    const endMarker = [...text.replace(/\s/gu, '')].slice(-24).join('');
    pty.write(`\x1b[200~${text}\x1b[201~`);
    const afterWrite = guard.capture(termId, generation);
    const writeVersion = getWriteVersion(termId);
    const unchanged = () => getPty(termId) === pty && getGeneration(termId) === generation && getWriteVersion(termId) === writeVersion && documentCurrent();
    // 自動で入れた文だけを取り除く。同じ世代の入力欄が、貼り付けた本文と照合できたときだけ Ctrl+U を書く。
    // 照合できない（利用者の文が混ざった・画面が取れない・世代が変わった）ときは何も消さず、確認できなかったものとして返す。
    // 空の入力欄は、貼り付けを書いたあとに画面が描き直されている（識別値が変わっている）ときだけ、取り除けたと認める（まだ表示されていないだけの空と区別する）。
    const abort = async () => {
      const deadline = now() + ABORT_TIMEOUT_MS;
      let clearAttempts = 0;
      while (now() < deadline) {
        if (getPty(termId) !== pty || getGeneration(termId) !== generation || !documentCurrent()) return 'unconfirmed';
        // 画面取得そのものが遅くても、取りやめの期限を延ばさない。
        let timer;
        let state;
        try {
          state = await Promise.race([
            requestScreen(termId),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - now())); }),
          ]);
        } finally { clearTimeout(timer); }
        if (now() >= deadline) return 'unconfirmed';
        if (getPty(termId) !== pty || getGeneration(termId) !== generation || !documentCurrent()) return 'unconfirmed';
        const field = state ? deliveryField(state) : null;
        if (!field || state.bracketedPaste !== true || !current(state)) { await sleep(Math.min(150, Math.max(0, deadline - now()))); continue; }
        if (field.text === '') {
          if (afterWrite && afterWrite.screenIdentifier !== state.screenIdentifier) return 'not-sent';
          await sleep(Math.min(150, Math.max(0, deadline - now())));
          continue;
        }
        const echo = pasteEcho({ state: snapshot, echoed: state, field, originalField, text, endMarker });
        if (echo.footerChanged || !echo.matched) return 'unconfirmed';
        if (clearAttempts === CLEAR_ATTEMPTS) break;
        pty.write('\x15');
        clearAttempts += 1;
        await sleep(Math.min(150, Math.max(0, deadline - now())));
      }
      return 'unconfirmed';
    };
    let echoed = null;
    for (let attempt = 0; attempt < 15 && !echoed; attempt += 1) {
      await sleep(150);
      if (!unchanged()) return 'unconfirmed';
      if (!shouldContinue()) return abort();
      const state = await requestScreen(termId);
      if (!unchanged()) return 'unconfirmed';
      const field = state ? deliveryField(state) : null;
      if (!field || state.bracketedPaste !== true || !current(state)) continue;
      const echo = pasteEcho({ state: snapshot, echoed: state, field, originalField, text, endMarker });
      if (echo.footerChanged) return 'unconfirmed';
      if (echo.matched && afterWrite && afterWrite.screenIdentifier !== state.screenIdentifier) echoed = state;
    }
    if (!echoed) return abort();
    await sleep(100);
    if (!unchanged()) return 'unconfirmed';
    if (!shouldContinue()) return abort();
    // Enter を書けなかった（画面の取り直しなど）。貼り付けた本文は入力欄に残っているため、照合できたときだけ取り除く。
    if (guard.writeEnter({ termId, expectedGeneration: generation, expectedScreenIdentifier: echoed.screenIdentifier }, { getPty, getGeneration }).ok !== true) return abort();
    onSubmitted();
    const enterVersion = getWriteVersion(termId);
    // Enter の書き込みだけでは受理とは言わない。入力欄が空になったことを確かめる。
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await sleep(200);
      if (getPty(termId) !== pty || getGeneration(termId) !== generation || getWriteVersion(termId) !== enterVersion || !documentCurrent()) return 'unconfirmed';
      const state = await requestScreen(termId);
      const field = state ? inputField(state) : null;
      if (field && field.text === '' && current(state)) return 'delivered';
    }
    return 'unconfirmed';
  };
}

module.exports = { createPaneTextDelivery };
