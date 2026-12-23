'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inputField, pasteEcho } = require('../utils/paneSend');

// #784: 実 CLI の縦スクロールではフッターが画面外に出る。
for (const size of ['80-24-multi', '120-40-long']) {
  const state = { ...require(`./fixtures/pane-send/codex-784-${size}.json`), engine: 'codex' };
  test(`Codex ${size}: 画面外のフッターを空欄とせず貼り付けの末尾を照合する`, () => {
    const field = inputField(state);
    assert.ok(field?.text.includes('↑'));
    const tail = field.text.replace(/↑[ \t]*(?=\n|$)/, '');
    assert.equal(pasteEcho({ state, echoed: state, field, originalField: { text: '', footer: '' }, text: 'hidden\n' + tail, endMarker: '短文' }).matched, true);
    assert.equal(pasteEcho({ state, echoed: state, field, originalField: { text: '', footer: '' }, text: 'other', endMarker: '短文' }).matched, false);
  });
  for (const kind of ['no-arrow', 'cursor-outside', 'last-row-body']) test(`Codex ${size}: ${kind} は判定不能`, () => {
    const s = structuredClone(state);
    if (kind === 'no-arrow') s.lines.forEach(l => { l.text = l.text.replace('↑', ' '); (l.cells || []).forEach(c => { if (c.chars === '↑') c.chars = ' '; }); });
    if (kind === 'cursor-outside') s.cursorY = 0;
    if (kind === 'last-row-body') s.lines.at(-1).text = 'draft';
    assert.equal(inputField(s), null);
  });
}

// 会話名・行数・本文中の似た表示を掛け合わせ、実フッターだけを除く。
for (const title of ['', '  · 会話名\n', '  作業フォルダの続き\n  · 長い会話名\n  会話名の続き\n']) for (const body of ['', 'draft', 'first\nsecond', 'first\n  GPT-6.3-Astra medium · ~/fake\nsecond']) {
  test(`Codex フッター表示: 会話名=${!!title} 本文=${JSON.stringify(body)}`, () => {
    const texts = `› ${body}\n \n  GPT-6.3-Astra medium · ~/work\n${title}  ← for agents · ? for shortcuts`.split('\n');
    const cursorY = body.split('\n').length - 1;
    const screen = { engine: 'codex', cursorX: body ? 5 : 2, cursorY, lines: texts.map(text => ({ text })) };
    assert.equal(inputField(screen)?.text, body);
    assert.equal(inputField({ ...screen, cursorY: texts.length - 1 }), null);
  });
}

test('Codex の操作案内だけが隠れても区切りを照合できる枠は、非空の本文として読む', () => {
  const state = require('./fixtures/pane-send/codex-784-hidden-hints.json');
  const field = inputField(state);
  assert.notEqual(field?.text, '');
  assert.ok(field);
  if (field) assert.equal(pasteEcho({ state, echoed: state, field, originalField: { text: '', footer: '' }, text: '引き継ぎ依頼の確認用の文章です。'.repeat(25), endMarker: '文章です。' }).matched, true);
});
