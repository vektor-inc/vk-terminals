'use strict';
// 相談ルーム（#734）の発言から、メンション（@名前）を読み取る。状態は持たない。
//   - 名前は空白・日本語を含み得て、大文字小文字を区別しない（定義側で一意）。前方一致する名前が複数あるときは、最も長い名前を採る。
//   - メールアドレスなど、語の途中の @ は対象にしない（直前が英数字・_ . + % - のとき）。
//   - 英数字・_ で終わる名前は、直後が英数字・_ のとき一致とは見なさない（「@wada2」で名前「wada」を拾わない）。日本語の名前は、直後に何が続いても一致する（「@和田さん」で「和田」）。
//   - 一致した名前の範囲は消費し、次の @ は名前の末尾より後から探す（曖昧な一致も同じ）。名前に @ を含む定義でも、その内側を別の指名として読まない。
//   - どの名前にも一致しない @ は、次の区切りまでを、存在しない名前としてそのまま返す。

const WORD_BEFORE = /[A-Za-z0-9_.+%-]/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const UNKNOWN_TOKEN = /^[^\s@、。，．,.:;!?！？（）()「」『』【】<>[\]{}"'`]+/u;
const MAX_UNKNOWN_CHARS = 60;

/**
 * @param {string} text 発言の本文
 * @param {{id: string, name: string}[]} agents 定義されている常駐エージェント
 * @returns {{name: string, id: string|null, status: 'found'|'not-found'|'ambiguous'}[]} 本文に現れた順。同じ宛先は 1 件にまとめる
 */
function parseMentions(text, agents) {
  const found = [];
  const seen = new Set();
  const candidates = agents.filter(agent => agent && typeof agent.name === 'string' && agent.name).sort((a, b) => b.name.length - a.name.length);
  const add = mention => {
    const key = mention.id ? `id:${mention.id}` : `name:${mention.name.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push(mention);
  };
  let index = text.indexOf('@');
  while (index !== -1) {
    let next = index + 1;
    const before = index > 0 ? text[index - 1] : '';
    const rest = text.slice(index + 1);
    if (!(before && WORD_BEFORE.test(before)) && rest && !/^\s/.test(rest)) {
      const matched = candidates.filter(agent => {
        const lower = agent.name.toLowerCase();
        if (rest.slice(0, agent.name.length).toLowerCase() !== lower) return false;
        const last = agent.name[agent.name.length - 1];
        const after = rest[agent.name.length];
        return !(WORD_CHAR.test(last) && after && WORD_CHAR.test(after));
      });
      if (matched.length) {
        // 最長一致。同じ長さで名前が重なる定義（大文字小文字だけが違うなど）が複数あれば、どれか分からないため届けない。
        const longest = matched[0].name.length;
        const top = matched.filter(agent => agent.name.length === longest);
        if (top.length > 1) add({ name: matched[0].name, id: null, status: 'ambiguous' });
        else add({ name: matched[0].name, id: matched[0].id, status: 'found' });
        next = index + 1 + longest; // 一致した名前の範囲は消費する（名前の中の @ から、別の常駐への指名を読まない）。
      } else {
        const token = UNKNOWN_TOKEN.exec(rest);
        if (token) add({ name: Array.from(token[0]).slice(0, MAX_UNKNOWN_CHARS).join(''), id: null, status: 'not-found' });
      }
    }
    index = text.indexOf('@', next);
  }
  return found;
}

module.exports = { parseMentions };
