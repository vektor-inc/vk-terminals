'use strict';
// 常駐エージェントのペインへ、アプリが決めた文（引き継ぎの依頼・預かった文・利用者が書いた文）を貼り付けて送信する（#731）。
// 既存の paneSend と同じ本文の照合（pasteEcho）と受理の確認（入力欄が空になること）を使い、結果を 3 つに分ける。
//   'delivered'  : 本文が入力欄に現れ、Enter のあと入力欄が空になった（受理を確認した）。
//   'not-sent'   : 何も送っていない、または貼り付けた自動挿入分を取り除いて取りやめた。
//   'unconfirmed': 貼り付け・Enter のどちらかを書いたが、受理を確認できなかった。呼び出し側は自動で再送しない。
// 貼り付けの直前と Enter の直前に shouldContinue() を同期で確かめ、取り消された・世代が変わったときは Enter を送らない。
const { inputField, normalizeDeliveryText, pasteEcho } = require('./paneSend');

const CLEAR_ATTEMPTS = 3;

/**
 * @param {object} deps
 * @param {(id: string) => object|undefined} deps.getPty
 * @param {(id: string) => Promise<object|null>} deps.requestScreen
 * @param {(id: string) => number} deps.getGeneration
 * @param {(id: string) => number} deps.getWriteVersion
 * @param {{isCurrent: Function, capture: Function, writeEnter: Function}} deps.guard 画面の識別値の照合と、条件付きの Enter
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @returns {(termId: string, text: string, snapshot: object|null, options?: {shouldContinue?: () => boolean}) => Promise<'delivered'|'not-sent'|'unconfirmed'>}
 */
function createPaneTextDelivery({ getPty, requestScreen, getGeneration, getWriteVersion, guard, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  return async function deliver(termId, rawText, snapshot, { shouldContinue = () => true } = {}) {
    const validated = normalizeDeliveryText(rawText);
    const pty = getPty(termId);
    const generation = getGeneration(termId);
    const current = state => !!state && state.screenIdentifierGeneration === generation
      && guard.isCurrent(termId, { agentGeneration: generation, screenIdentifier: state.screenIdentifier });
    const originalField = snapshot ? inputField(snapshot) : null;
    // 貼り付けモードと、空の入力欄を確かめられたときだけ送る（書きかけの文と混ぜない）。
    if (!validated.ok || !pty || !current(snapshot) || !originalField || originalField.text !== '' || snapshot.bracketedPaste !== true || !shouldContinue()) return 'not-sent';
    const text = validated.text;
    const endMarker = [...text.replace(/\s/gu, '')].slice(-24).join('');
    pty.write(`\x1b[200~${text}\x1b[201~`);
    const afterWrite = guard.capture(termId, generation);
    const writeVersion = getWriteVersion(termId);
    const unchanged = () => getPty(termId) === pty && getGeneration(termId) === generation && getWriteVersion(termId) === writeVersion;
    // 自動で入れた文だけを取り除く。入力は引き継ぎ・送信の間は本体が止めているため、入力欄には貼り付けた文しかない。取り除けたと確かめられなければ、確認できなかったものとして返す。
    const abort = async () => {
      if (getPty(termId) !== pty || getGeneration(termId) !== generation) return 'unconfirmed';
      for (let attempt = 0; attempt < CLEAR_ATTEMPTS; attempt += 1) {
        pty.write('\x15');
        await sleep(150);
        if (getPty(termId) !== pty || getGeneration(termId) !== generation) return 'unconfirmed';
        const state = await requestScreen(termId);
        const field = state ? inputField(state) : null;
        if (field && field.text === '') return 'not-sent';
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
      const field = state ? inputField(state) : null;
      if (!field || state.bracketedPaste !== true || !current(state)) continue;
      const echo = pasteEcho({ state: snapshot, echoed: state, field, originalField, text, endMarker });
      if (echo.footerChanged) return 'unconfirmed';
      if (echo.matched && afterWrite && afterWrite.screenIdentifier !== state.screenIdentifier) echoed = state;
    }
    if (!echoed) return abort();
    await sleep(100);
    if (!unchanged()) return 'unconfirmed';
    if (!shouldContinue()) return abort();
    if (guard.writeEnter({ termId, expectedGeneration: generation, expectedScreenIdentifier: echoed.screenIdentifier }, { getPty, getGeneration }).ok !== true) return 'unconfirmed';
    const enterVersion = getWriteVersion(termId);
    // Enter の書き込みだけでは受理とは言わない。入力欄が空になったことを確かめる。
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await sleep(200);
      if (getPty(termId) !== pty || getGeneration(termId) !== generation || getWriteVersion(termId) !== enterVersion) return 'unconfirmed';
      const state = await requestScreen(termId);
      const field = state ? inputField(state) : null;
      if (field && field.text === '' && current(state)) return 'delivered';
    }
    return 'unconfirmed';
  };
}

module.exports = { createPaneTextDelivery };
