'use strict';
// 常駐エージェントのペインへ、アプリが決めた文（引き継ぎの依頼・預かった文）を貼り付けて送信する（#731）。
// 検査から書き込みまで await を挟まず、貼り付けた文が入力欄に現れ、画面が同じ世代のままであることを確かめてから Enter を送る。
// 途中で画面や書き込みの版が変わったら送信せずにやめる（入力欄に貼り付けた文が残ることがあるため、呼び出し側は失敗として扱う）。
const { inputField } = require('./paneSend');

/**
 * @param {object} deps
 * @param {(id: string) => object|undefined} deps.getPty
 * @param {(id: string) => Promise<object|null>} deps.requestScreen
 * @param {(id: string) => number} deps.getGeneration
 * @param {(id: string) => number} deps.getWriteVersion
 * @param {{isCurrent: Function, writeEnter: Function}} deps.guard 画面の識別値の照合と、条件付きの Enter
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @returns {(termId: string, text: string, snapshot: object|null) => Promise<boolean>}
 */
function createPaneTextDelivery({ getPty, requestScreen, getGeneration, getWriteVersion, guard, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  return async function deliver(termId, text, snapshot) {
    const pty = getPty(termId);
    const generation = getGeneration(termId);
    const current = state => !!state && state.screenIdentifierGeneration === generation
      && guard.isCurrent(termId, { agentGeneration: generation, screenIdentifier: state.screenIdentifier });
    if (!pty || typeof text !== 'string' || !text || !current(snapshot)) return false;
    pty.write(`\x1b[200~${text}\x1b[201~`);
    const writeVersion = getWriteVersion(termId);
    const unchanged = () => getPty(termId) === pty && getGeneration(termId) === generation && getWriteVersion(termId) === writeVersion;
    let echoed = null;
    for (let attempt = 0; attempt < 15 && !echoed; attempt += 1) {
      await sleep(150);
      if (!unchanged()) return false;
      const state = await requestScreen(termId);
      if (!unchanged()) return false;
      const field = state ? inputField(state) : null;
      if (field && field.text.trim() && state.bracketedPaste === true && current(state)) echoed = state;
    }
    if (!echoed) return false;
    await sleep(100);
    if (!unchanged()) return false;
    return guard.writeEnter({ termId, expectedGeneration: generation, expectedScreenIdentifier: echoed.screenIdentifier }, { getPty, getGeneration }).ok === true;
  };
}

module.exports = { createPaneTextDelivery };
