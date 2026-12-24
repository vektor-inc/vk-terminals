'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPaneTextDelivery } = require('../utils/paneTextDelivery');

const screen = (text, id = 'a', extra = {}) => ({ engine: 'claude', status: 'idle', lastOutputTime: 0, bracketedPaste: true, cursorX: 2 + text.length, cursorY: 1, screenIdentifier: id, screenIdentifierGeneration: 1,
  lines: [{ text: '────' }, { text: `❯ ${text}` }, { text: '────' }, { text: '? for shortcuts' }], ...extra });
// 画面の流れ: 貼り付け後の応答（echoes）を順に返し、Enter のあとは入力欄が空の画面を返す。
function harness({ echoes = [screen('依頼', 'b')], change = null, afterEnter = null, clearWorks = true, enterRejected = false, render = false, onSleep = null } = {}) {
  const writes = [];
  const enters = [];
  let version = 0;
  let generation = 1;
  let step = 0;
  let cleared = false;
  let renderGeneration = 1; // 画面の文書の世代（render: true のときだけ照合する）。応答には、要求した時点の世代を本体が付ける。
  let sleeps = 0;
  let elapsed = 0;
  let activePty;
  const pty = { write: data => { writes.push(data); if (data === '\x15' && clearWorks) cleared = true; } };
  activePty = pty;
  const deliver = createPaneTextDelivery({
    getPty: () => activePty, getGeneration: () => generation, getWriteVersion: () => version, getRenderGeneration: render ? () => renderGeneration : undefined,
    now: () => elapsed,
    sleep: async ms => { elapsed += ms; sleeps += 1; if (onSleep) onSleep(sleeps, { nextRender: () => { renderGeneration += 1; } }); },
    requestScreen: async () => {
      const requested = renderGeneration;
      if (change) change({ bump: () => { version += 1; }, nextPane: () => { activePty = {}; }, nextGeneration: () => { generation += 1; }, nextRender: () => { renderGeneration += 1; } });
      const stamp = value => (render && value ? { ...value, renderGeneration: requested } : value);
      if (cleared) return stamp(screen('', 'c'));
      if (enters.length) return stamp(afterEnter ? afterEnter() : screen('', 'd'));
      const value = echoes[Math.min(step, echoes.length - 1)];
      step += 1;
      return stamp(value);
    },
    guard: { isCurrent: (id, expected) => expected.agentGeneration === generation, capture: () => ({ screenIdentifier: 'a2' }), writeEnter: request => { if (enterRejected) return { ok: false, reason: 'screen-changed' }; enters.push(request); return { ok: true }; } },
  });
  return { deliver, writes, enters, elapsed: () => elapsed };
}

test('入力欄に貼り付けた本文が現れ、Enter のあと入力欄が空になったら、届いたとする', async () => {
  const h = harness();
  assert.equal(await h.deliver('1', '依頼', screen('')), 'delivered');
  assert.deepEqual(h.writes, ['\x1b[200~依頼\x1b[201~']);
  assert.equal(h.enters.length, 1);
  assert.equal(h.enters[0].expectedScreenIdentifier, 'b');
});

test('本文と違う文が入力欄にあるときは、Enter を送らない（別の文を確定しない）', async () => {
  const h = harness({ echoes: [screen('人が書いた別の文', 'b')] });
  assert.equal(await h.deliver('1', '依頼', screen('')), 'unconfirmed', '入力欄が貼り付けた本文と照合できないときは、何も消さず、確認できなかったものとして返す');
  assert.equal(h.enters.length, 0);
  assert.equal(h.writes.includes('\x15'), false, '利用者の文が混ざっているかもしれない欄に、Ctrl+U を書かない');
});

test('Enter を書けなかったとき（画面の取り直しなど）は、貼り付けた本文を照合できた場合だけ取り除く。照合できなければ確認できないものとして残す', async () => {
  const matched = harness({ enterRejected: true });
  assert.equal(await matched.deliver('1', '依頼', screen('')), 'not-sent');
  assert.ok(matched.writes.includes('\x15'), '照合できたので取り除く');
  const mixed = harness({ enterRejected: true, echoes: [screen('依頼', 'b'), screen('依頼と利用者の文', 'e')] });
  assert.equal(await mixed.deliver('1', '依頼', screen('')), 'unconfirmed', '利用者の文が混ざっていれば、取り除かず残す');
  assert.equal(mixed.writes.includes('\x15'), false);
  const stuck = harness({ enterRejected: true, clearWorks: false });
  assert.equal(await stuck.deliver('1', '依頼', screen('')), 'unconfirmed', '取り除けたと確かめられなければ、確認できないまま');
});

test('Enter のあと入力欄が空にならなければ、届いたか確認できない', async () => {
  const h = harness({ afterEnter: () => screen('依頼', 'e') });
  assert.equal(await h.deliver('1', '依頼', screen('')), 'unconfirmed');
  assert.equal(h.enters.length, 1);
});

test('貼り付けたあとに取りやめたときは、自動で入れた文だけを取り除く。取り除けたと確かめられなければ確認できないとする', async () => {
  let go = true;
  const cancelled = harness();
  const deliverCancel = async h => h.deliver('1', '依頼', screen(''), { shouldContinue: () => { const value = go; go = false; return value; } });
  assert.equal(await deliverCancel(cancelled), 'not-sent');
  assert.equal(cancelled.enters.length, 0, 'Enter は送らない');
  assert.ok(cancelled.writes.includes('\x15'), '自動で入れた文を取り除く');
  go = true;
  const stuck = harness({ clearWorks: false, echoes: [screen('依頼', 'b')] });
  assert.equal(await deliverCancel(stuck), 'unconfirmed');
});

test('途中で書き込みや画面の世代が変わったときは Enter を送らず、確認できないとして返す', async () => {
  const none = harness({ echoes: [screen('', 'a')] });
  assert.notEqual(await none.deliver('1', '依頼', screen('')), 'delivered');
  assert.equal(none.enters.length, 0);
  const typed = harness({ change: control => control.bump() });
  assert.equal(await typed.deliver('1', '依頼', screen('')), 'unconfirmed');
  assert.equal(typed.enters.length, 0);
  const restarted = harness({ change: control => control.nextGeneration() });
  assert.equal(await restarted.deliver('1', '依頼', screen('')), 'unconfirmed');
  assert.equal(restarted.enters.length, 0);
});

test('検査の時点で画面が古い・空の文・制御文字・別の世代・書きかけ・貼り付け不可なら、何も書き込まない', async () => {
  const h = harness();
  assert.equal(await h.deliver('1', '', screen('')), 'not-sent');
  assert.equal(await h.deliver('1', '依頼\x1b[31m', screen('')), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', null), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', { ...screen(''), screenIdentifierGeneration: 2 }), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', screen('書きかけ')), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', screen('', 'a', { bracketedPaste: false })), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', screen(''), { shouldContinue: () => false }), 'not-sent');
  assert.deepEqual(h.writes, []);
});

// ---- 画面の文書の世代（A12） --------------------------------------------------------------------
const stamped = (value, generation = 1) => ({ ...value, renderGeneration: generation });

test('世代を照合する環境でも、世代が変わらなければ、これまでどおり届く', async () => {
  const h = harness({ render: true });
  assert.equal(await h.deliver('1', '依頼', stamped(screen(''))), 'delivered');
  assert.equal(h.enters.length, 1);
});

test('貼り付けの前の画面が消えた文書のものなら、何も書かない', async () => {
  const h = harness({ render: true });
  assert.equal(await h.deliver('1', '依頼', stamped(screen(''), 0)), 'not-sent');
  assert.deepEqual(h.writes, []);
});

test('本文を貼り付けたあと、反映待ちの途中で世代が変わったら、Enter も Ctrl+U も書かず確認できないとして返す', async () => {
  const h = harness({ render: true, change: control => control.nextRender() });
  assert.equal(await h.deliver('1', '依頼', stamped(screen(''))), 'unconfirmed');
  assert.equal(h.enters.length, 0);
  assert.deepEqual(h.writes, ['\x1b[200~依頼\x1b[201~']);
});

test('反映を確かめたあと、Enter の直前までに世代が変わったら、Enter も Ctrl+U も書かない', async () => {
  // 反映の確認（2 回目の待ち）の直後、Enter を書く前の待ちで文書が切り替わる。
  const h = harness({ render: true, onSleep: (count, control) => { if (count === 2) control.nextRender(); } });
  assert.equal(await h.deliver('1', '依頼', stamped(screen(''))), 'unconfirmed');
  assert.equal(h.enters.length, 0);
  assert.equal(h.writes.includes('\x15'), false);
});

test('取りやめて取り除く途中で世代が変わったら、Ctrl+U を書かず確認できないとして返す。消えた文書の確認結果では取り除かない', async () => {
  let go = true;
  const h = harness({ render: true, change: control => control.nextRender() }); // 画面を取り直す間に文書が切り替わる
  assert.equal(await h.deliver('1', '依頼', stamped(screen('')), { shouldContinue: () => { const value = go; go = false; return value; } }), 'unconfirmed');
  assert.equal(h.writes.includes('\x15'), false);
  assert.equal(h.enters.length, 0);
});

test('Enter のあと、受理の確認の途中で世代が変わったら、届いたとせず確認できないとして返す（再送しない）', async () => {
  const h = harness({ render: true, afterEnter: () => screen('', 'd'), onSleep: (count, control) => { if (count >= 3) control.nextRender(); } });
  assert.equal(await h.deliver('1', '依頼', stamped(screen(''))), 'unconfirmed');
  assert.equal(h.enters.length, 1);
});

test('世代を渡さない環境（既存の呼び出し）は、世代を照合せずこれまでどおり動く', async () => {
  const h = harness();
  assert.equal(await h.deliver('1', '依頼', screen('')), 'delivered');
});

// 相談ルームの新着のように、長い複数行の本文は、本物の CLI が 1 行に折り畳んで表示する。折り畳まれた表示でも、同じ貼り付けとして届いたと判定する。
const longRoomText = () => require('../utils/residentRoomText').composeNewMessages({
  thread: { id: '30036111-4767-4507-b0b1-87dfbd1bc69c' },
  messages: [{ seq: 1, at: 1000, author: { kind: 'resident', name: '相談役A' }, text: '@相談役B 調査をお願いします。結果を教えてください。' }],
  randomHex: () => 'cda0fc216627',
}).text;

test('長い複数行の本文が、Claude Code の折り畳み表示（[Pasted text #N +M lines]）になっても、届いたとする', async () => {
  const text = longRoomText();
  assert.ok(text.length > 400 && text.includes('\n'));
  const folded = screen('[Pasted text #1 +17 lines]', 'b', { lines: [{ text: '────' }, { text: '❯ [Pasted text #1 +17 lines]' }, { text: '────' }, { text: 'paste again to expand' }], cursorX: 28 });
  const h = harness({ echoes: [folded] });
  assert.equal(await h.deliver('1', text, screen('')), 'delivered');
  assert.equal(h.enters.length, 1);
});

// 長い新着（1,000 文字を超える）。複数の発言が続く。
const longMessages = () => Array.from({ length: 4 }, (_, i) => ({ seq: i + 1, at: 1000 + i, author: { kind: 'resident', name: '相談役A' },
  text: `@相談役B ${i + 1} 件目の調査をお願いします。${'結果は設定と手順の両方について、できるだけ詳しく教えてください。'.repeat(3)}` }));
const longNewMessages = () => require('../utils/residentRoomText').composeNewMessages({ thread: { id: '30036111-4767-4507-b0b1-87dfbd1bc69c' }, messages: longMessages(), randomHex: () => 'cda0fc216627' }).text;
const roomTexts = () => ({ short: longRoomText(), notice: require('../utils/residentRoomText').composeLimitNotice({ thread: { id: '30036111-4767-4507-b0b1-87dfbd1bc69c' }, rounds: 6 }) });

// Codex の画面。入力欄の見え方は、偽 CLI（tests/e2e/helpers/resident-room-cli.js）と採取記録（tests/fixtures/pane-send/codex-envelope-paste.json）に合わせる。
//   折り畳まないときは、画面の幅で折り返す。入力欄の高さに収まらないときは、末尾側だけを見せ、先頭の見えている行の右端に ↑ を出し、カーソルは末尾に置く。下の 2 行は案内。
const widthOf = text => [...text].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
const wrapRows = (text, cols) => text.split('\n').flatMap(line => { const out = ['']; let width = 0; for (const c of line) { const w = widthOf(c); if (width + w > cols - 3) { out.push(''); width = 0; } out[out.length - 1] += c; width += w; } return out; });
function codexScreen(text, { rows = 24, cols = 80, id = 'b', maxRows = Math.max(3, Math.min(19, rows - 16)) } = {}) {
  let field = wrapRows(text, cols);
  const clipped = field.length > maxRows;
  if (clipped) field = field.slice(-maxRows);
  const first = rows - 3 - field.length;
  const lines = Array.from({ length: rows }, () => ({ text: '' }));
  field.forEach((row, i) => { lines[first + i] = { text: i === 0 ? `› ${row}` : `  ${row}` }; });
  if (clipped) lines[first] = { text: lines[first].text.padEnd(cols - widthOf('↑') - (widthOf(lines[first].text) - lines[first].text.length)) + '↑' };
  lines[rows - 1] = { text: '  100% context left' };
  return { engine: 'codex', status: 'idle', lastOutputTime: 0, bracketedPaste: true, screenIdentifier: id, screenIdentifierGeneration: 1,
    cursorY: first + field.length - 1, cursorX: 2 + widthOf(field[field.length - 1]), lines, clipped };
}
const emptyCodex = () => codexScreen('', { id: 'a' });
// 折り畳まれず縦にスクロールした表示の画面を使う、配達の流れ。
const codexHarness = (screens, options = {}) => harness({ echoes: screens, ...options });

test('実際の新着の文が Codex の縦スクロールの表示（先頭の行の右端に ↑・末尾側だけ）になっても、届いたとする。端末の大きさは複数', async () => {
  const text = roomTexts().short;
  for (const size of [{ rows: 24, cols: 80 }, { rows: 30, cols: 100 }, { rows: 35, cols: 100 }, { rows: 50, cols: 120 }]) {
    const shown = codexScreen(text, size);
    if (size.rows === 24) assert.ok(shown.clipped, '小さいペインでは入力欄に収まらず、縦にスクロールする');
    if (shown.clipped) assert.ok(shown.lines.some(line => /↑$/.test(line.text)), '先頭の見えている行の右端に ↑');
    const h = codexHarness([shown]);
    assert.equal(await h.deliver('1', text, emptyCodex()), 'delivered', JSON.stringify(size));
    assert.equal(h.enters.length, 1);
  }
});

test('縦スクロールの表示のどこかに別の文字が混ざったとき（途中・末尾の後ろ・別の行）は、届いたとせず Enter を送らない', async () => {
  const text = roomTexts().short;
  const shown = codexScreen(text, { rows: 24, cols: 80 });
  assert.ok(shown.clipped);
  const withLine = (index, change) => ({ ...shown, lines: shown.lines.map((line, i) => i === index ? { text: change(line.text) } : line) });
  const lastRow = shown.cursorY;
  const cases = {
    '途中の 1 文字が違う': withLine(lastRow - 3, value => value.replace(/[ぁ-ん一-龠]/u, 'X')),
    '末尾の後ろに足された': withLine(lastRow, value => `${value} 人が打った文字`),
    '別の行に足された': { ...withLine(lastRow + 1, () => '  人が打った行'), cursorY: lastRow },
  };
  for (const [label, screenValue] of Object.entries(cases)) {
    assert.notDeepEqual(screenValue.lines, shown.lines, `${label}: 画面を実際に変えている`);
    const h = codexHarness([screenValue]);
    assert.notEqual(await h.deliver('1', text, emptyCodex()), 'delivered', label);
    assert.equal(h.enters.length, 0, label);
  }
});

test('1,000 文字を超える新着（複数の発言）が Codex の折り畳み表示（[Pasted Content N chars]）になっても、届いたとする', async () => {
  const text = longNewMessages();
  assert.ok([...text].length > 1000 && text.includes('\n'));
  const folded = codexScreen(`[Pasted Content ${[...text].length} chars]`);
  const h = codexHarness([folded]);
  assert.equal(await h.deliver('1', text, emptyCodex()), 'delivered');
  assert.equal(h.enters.length, 1);
  const wrongCount = codexHarness([codexScreen(`[Pasted Content ${[...text].length - 1} chars]`)]);
  assert.notEqual(await wrongCount.deliver('1', text, emptyCodex()), 'delivered', '文字数が違う折り畳み表示は、今回の貼り付けとして認めない');
  assert.equal(wrongCount.enters.length, 0);
});

// Claude Code の画面（入力欄の上に罫線・下に案内）。展開表示は、文の各行を折り返して並べる。
const claudeField = (rows, id = 'b', footer = '? for shortcuts') => screen('', id, { lines: [{ text: '────' }, { text: `❯ ${rows[0]}` }, ...rows.slice(1).map(row => ({ text: `  ${row}` })), { text: '────' }, { text: footer }],
  cursorY: rows.length, cursorX: 2 + widthOf(rows[rows.length - 1]) });

test('往復の上限の通知（4 行）が、Claude Code では折り畳み表示、Codex では折り返しの表示で届く', async () => {
  const text = roomTexts().notice;
  assert.equal(text.split('\n').length, 4, '3 行を超えるので、Claude Code は折り畳む');
  const folded = claudeField([`[Pasted text #1 +${text.split('\n').length - 1} lines]`], 'b', 'paste again to expand');
  const claude = harness({ echoes: [folded] });
  assert.equal(await claude.deliver('1', text, screen('')), 'delivered');
  assert.equal(claude.enters.length, 1);
  const codexShown = codexScreen(text, { rows: 24, cols: 80 });
  assert.equal(codexShown.clipped, false, '短い通知は折り畳まれず、縦スクロールもしない');
  assert.ok(wrapRows(text, 80).length > text.split('\n').length, '画面の幅で折り返している');
  const codex = codexHarness([codexShown]);
  assert.equal(await codex.deliver('1', text, emptyCodex()), 'delivered');
});

test('Claude Code が折り畳まない文（3 行以下・800 文字以下）は、画面の幅で折り返した表示で届く', async () => {
  const text = ['一行目 ' + 'あ'.repeat(120), '二行目 ' + 'い'.repeat(120), '三行目 ' + 'う'.repeat(30)].join('\n');
  assert.ok(text.split('\n').length <= 3 && [...text].length <= 800);
  const rows = wrapRows(text, 80);
  assert.ok(rows.length > 3, '折り返しで画面の行は増える');
  const h = harness({ echoes: [claudeField(rows)] });
  assert.equal(await h.deliver('1', text, screen('')), 'delivered');
  assert.equal(h.enters.length, 1);
  const mixed = harness({ echoes: [claudeField([...rows.slice(0, -1), `${rows[rows.length - 1]}混ざった`])] });
  assert.notEqual(await mixed.deliver('1', text, screen('')), 'delivered');
  assert.equal(mixed.enters.length, 0);
});

test('#764 候補からの配達はヒントが消えても候補を本文へ混ぜない', async () => {
  const initial = { ...require('./fixtures/pane-send/claude-764-manual-suggestion.json'), engine: 'claude', status: 'idle', lastOutputTime: 0, screenIdentifier: 'a', screenIdentifierGeneration: 1 };
  const pasted = { ...require('./fixtures/pane-send/claude-764-manual-pasted-over-suggestion.json'), engine: 'claude', status: 'idle', lastOutputTime: 0, screenIdentifier: 'b', screenIdentifierGeneration: 1 };
  const h = harness({ echoes: [pasted] });
  assert.equal(await h.deliver('1', 'TEST_MESSAGE', initial), 'delivered');
  assert.equal(h.writes.length, 1);
  assert.ok(h.writes[0].includes('TEST_MESSAGE'));
  assert.ok(!h.writes[0].includes('手順1から始めて'));
});

// 取りやめ中の画面待ちは、消去の試行回数を消費しない。
test('画面が900ms読めなくても、本文を照合して取り除く', async () => {
  let go = true;
  const h = harness({ echoes: [...Array(6).fill(null), screen('依頼', 'b')] });
  assert.equal(await h.deliver('1', '依頼', screen(''), { shouldContinue: () => { const value = go; go = false; return value; } }), 'not-sent');
  assert.deepEqual(h.writes, ['\x1b[200~依頼\x1b[201~', '\x15']);
});

const cancelDelivery = h => {
  let go = true;
  return h.deliver('1', '依頼', stamped(screen('')), { shouldContinue: () => { const value = go; go = false; return value; } });
};

test('画面が読めないままなら3秒で終わり、Ctrl+Uを書かない', async () => {
  for (const value of [null, screen('依頼', 'old', { screenIdentifierGeneration: 0 })]) {
    const h = harness({ echoes: [value] });
    assert.equal(await cancelDelivery(h), 'unconfirmed');
    assert.equal(h.elapsed(), 3150, '最初の反映待ち150msと取りやめの上限3000ms');
    assert.equal(h.writes.includes('\x15'), false);
  }
});

test('待ったあと本文に利用者の文が混ざっていれば何も消さない', async () => {
  const h = harness({ echoes: [...Array(6).fill(null), screen('依頼と利用者の文', 'b')] });
  assert.equal(await cancelDelivery(h), 'unconfirmed');
  assert.equal(h.writes.includes('\x15'), false);
});

test('画面待ちの途中にCLI・ペイン・文書が変わったら何も書かない', async () => {
  for (const action of ['nextGeneration', 'nextPane', 'nextRender']) {
    let reads = 0;
    const h = harness({ render: true, echoes: [null], change: control => { if (++reads === 6) control[action](); } });
    assert.equal(await cancelDelivery(h), 'unconfirmed');
    assert.deepEqual(h.writes, ['\x1b[200~依頼\x1b[201~']);
    assert.equal(h.enters.length, 0);
  }
});

test('画面取得が返らなくても取りやめは約3秒で終わり、遅い応答でも書かない', async () => {
  const writes = [];
  const pty = { write: data => writes.push(data) };
  let finish;
  let go = true;
  const deliver = createPaneTextDelivery({ getPty: () => pty, getGeneration: () => 1, getWriteVersion: () => 0,
    requestScreen: () => new Promise(resolve => { finish = resolve; }), sleep: async () => {},
    guard: { isCurrent: () => true, capture: () => ({ screenIdentifier: 'a2' }) } });
  const started = Date.now();
  assert.equal(await deliver('1', '依頼', screen(''), { shouldContinue: () => { const value = go; go = false; return value; } }), 'unconfirmed');
  assert.ok(Date.now() - started >= 2900 && Date.now() - started < 4000);
  finish(screen('依頼', 'b'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, ['\x1b[200~依頼\x1b[201~']);
});

// 幅の変更だけで、同じ入力欄の照合を打ち切らない。
const resizedScreen = (text, id, footer = '? for shortcuts') => screen(text, id, {
  lines: [{ text: '────' }, { text: `❯ ${text}` }, { text: '─'.repeat(60) }, { text: footer }],
});

test('取りやめの待機中に罫線の長さだけが変わっても依頼文を消す', async () => {
  const h = harness({ echoes: [...Array(6).fill(null), resizedScreen('依頼', 'b')] });
  let checks = 0;
  assert.equal(await h.deliver('1', '依頼', screen('', 'a', {
    lines: [{ text: '─'.repeat(80) }, { text: '❯ ' }, { text: '─'.repeat(80) }, { text: '? for shortcuts' }],
  }), { shouldContinue: () => ++checks === 1 }), 'not-sent');
  assert.equal(h.writes.filter(data => data === '\x15').length, 1);
  assert.equal(h.enters.length, 0);
  assert.ok(h.elapsed() >= 900);
});

test('反映待ちに罫線の長さだけが変わっても本文を届ける', async () => {
  const h = harness({ echoes: [null, resizedScreen('依頼', 'b')] });
  assert.equal(await h.deliver('1', '依頼', screen('')), 'delivered');
  assert.equal(h.enters.length, 1);
  assert.equal(h.writes.includes('\x15'), false);
});

for (const abort of [false, true]) {
  test(`確認画面が現れれば消去も送信もしない（取りやめ: ${abort}）`, async () => {
    const h = harness({ echoes: [resizedScreen('依頼', 'b', 'Enter to confirm · Esc to cancel')] });
    let checks = 0;
    assert.equal(await h.deliver('1', '依頼', screen(''), {
      shouldContinue: () => !abort || ++checks === 1,
    }), 'unconfirmed');
    assert.equal(h.writes.includes('\x15'), false);
    assert.equal(h.enters.length, 0);
  });
}

// #764 の決定で途中の空行は許す。罫線の種類が変わった場合は止める。
for (const tail of [['━━━━', '? for shortcuts']]) {
  test(`フッターの構成・罫線の種類が変われば届けない（${JSON.stringify(tail)}）`, async () => {
    const h = harness({ echoes: [screen('依頼', 'b', {
      lines: [{ text: '────' }, { text: '❯ 依頼' }, ...tail.map(text => ({ text }))],
    })] });
    assert.equal(await h.deliver('1', '依頼', screen('')), 'unconfirmed');
    assert.equal(h.writes.includes('\x15'), false);
    assert.equal(h.enters.length, 0);
  });
}

// #764 の決定: 案内の文言・途中の空行・空白行・折り返しは入力欄の判定に使わない。
const footerCases = [
  ['幅増加', ['────', '? for shortcuts'], ['────────', '? for shortcuts'], true],
  ['幅減少', ['────────', '? for shortcuts'], ['────', '? for shortcuts'], true],
  ['高さ増加', ['────', '? for shortcuts'], ['────', '? for shortcuts', '', '', ''], true],
  ['高さ減少', ['────', '? for shortcuts', '', ''], ['────', '? for shortcuts'], true],
  ['空白タブの末尾行', ['────', '? for shortcuts'], ['────', '? for shortcuts', ' ', '\t', ' \t'], true],
  ['幅高さ増加', ['────', '? for shortcuts'], ['────────', '? for shortcuts', '', ' '], true],
  ['幅高さ減少', ['────────', '? for shortcuts', '', ' '], ['────', '? for shortcuts'], true],
  ['文言変更', ['────', '? for shortcuts'], ['────', 'ctrl+c to cancel'], true],
  ['途中の空行', ['────', '? for shortcuts'], ['────', '', '? for shortcuts'], true],
  ['途中の空白行', ['────', '? for shortcuts'], ['────', ' \t', '? for shortcuts'], true],
  ['権限モード変更', ['────', '⏵⏵ bypass permissions on'], ['────', '⏸ plan mode on'], false],
  ['確認画面', ['────', '? for shortcuts'], ['────', 'Enter to confirm · Esc to cancel'], false],
  ['選択画面', ['────', '? for shortcuts'], ['────', '❯ 1. Continue', 'Enter to select'], false],
  ['お知らせ出現', ['────', '? for shortcuts'], ['────', '• Update available'], true],
  ['tmux案内消失', ['────', 'tmux focus-events on'], ['────', '? for shortcuts'], true],
  ['お知らせと罫線追加', ['────', '? for shortcuts'], ['────', '────', '• Update available'], false],
  ['お知らせとモード変更', ['────', '⏵⏵ bypass permissions on'], ['────', '⏸ plan mode on', '• Update available'], false],
  ['罫線種類', ['────', '? for shortcuts'], ['━━━━', '? for shortcuts'], false],
  ['罫線追加', ['────', '? for shortcuts'], ['────', '────', '? for shortcuts'], false],
  ['罫線削除', ['────', '? for shortcuts'], ['? for shortcuts'], false],
  ['文言折り返し', ['────', '? for shortcuts'], ['────', '? for', 'shortcuts'], true],
];
const footerScreen = (text, id, tail) => screen(text, id, {
  lines: [{ text: '────' }, { text: `❯ ${text}` }, ...tail.map(text => ({ text }))],
});
for (const [name, before, after, accepted] of footerCases) {
  for (const abort of [false, true]) test(`照合表: ${name}（取りやめ: ${abort}）`, async () => {
    const h = harness({ echoes: [footerScreen('依頼', 'b', after)] });
    let checks = 0;
    assert.equal(await h.deliver('1', '依頼', footerScreen('', 'a', before), {
      shouldContinue: () => !abort || ++checks === 1,
    }), accepted ? (abort ? 'not-sent' : 'delivered') : 'unconfirmed');
    assert.equal(h.writes.filter(data => data === '\x15').length, accepted && abort ? 1 : 0);
    assert.equal(h.enters.length, accepted && !abort ? 1 : 0);
  });
}

for (const abort of [false, true]) {
  for (const mixed of [false, true]) test(`上下移動・本文折り返し（混入: ${mixed}、取りやめ: ${abort}）`, async () => {
    const moved = screen('依頼', 'b', { cursorY: 2, cursorX: 3,
      lines: ['────', '❯ 依', mixed ? '頼と利用者の文' : '頼', '────', '? for shortcuts', ''].map(text => ({ text })),
    });
    const h = harness({ echoes: [moved] });
    let checks = 0;
    assert.equal(await h.deliver('1', '依頼', screen(''), { shouldContinue: () => !abort || ++checks === 1 }),
      mixed ? 'unconfirmed' : abort ? 'not-sent' : 'delivered');
    assert.equal(h.writes.filter(data => data === '\x15').length, !mixed && abort ? 1 : 0);
    assert.equal(h.enters.length, !mixed && !abort ? 1 : 0);
  });
}

for (const abort of [false, true]) test(`上の罫線が消えれば消去も送信もしない（取りやめ: ${abort}）`, async () => {
  const missing = screen('依頼', 'b');
  missing.lines[0].text = '';
  const h = harness({ echoes: [missing] });
  let checks = 0;
  assert.equal(await h.deliver('1', '依頼', screen(''), { shouldContinue: () => !abort || ++checks === 1 }), 'unconfirmed');
  assert.equal(h.writes.includes('\x15'), false);
  assert.equal(h.enters.length, 0);
});

// 安藤案を独立した基準として、照合表の全フッターを比較する。
test('照合表の正規化が安藤案と一致する', () => {
  const { normalizeInputFooter } = require('../utils/paneSend');
  const reference = footer => footer.split('\n').map(line => /^\s*[─━╌-]{4,}\s*$/.test(line)
    ? line.replace(/([─━╌-])\1+/g, '$1') : line).join('\n').replace(/(?:\n[ \t]*)+$/, '');
  for (const [name, before, after] of footerCases) {
    for (const lines of [before, after]) assert.equal(normalizeInputFooter(lines.join('\n')), reference(lines.join('\n')), name);
  }
});

// #784: フッターが消える長文でも、本文末尾を照合してから一度だけ Enter を送る。
for (const size of ['80-24-multi', '120-40-long']) for (const mixed of [false, true]) {
  test(`Codex の縦スクロールした貼り付けを配達する ${size} 利用者の追記=${mixed}`, async () => {
    const snapshot = screen('', 'a', { engine: 'codex', cursorY: 0, lines: [{ text: '› ' }, { text: '' }, { text: '  gpt-5 default · ~' }, { text: '' }] });
    const capture = structuredClone(require(`./fixtures/pane-send/codex-784-${size}.json`));
    const fullText = Array.from({ length: size.startsWith('80') ? 18 : 45 }, (_,i) => 'line ' + i + ' 短文').join('\n');
    if (mixed) capture.lines[capture.cursorY].text += '利用者の追記';
    const echoed = { ...snapshot, ...capture, screenIdentifier: 'b', screenIdentifierGeneration: 1 };
    const h = harness({ echoes: [echoed], afterEnter: () => ({ ...snapshot, screenIdentifier: 'c' }) });
    assert.equal(await h.deliver('1', fullText, snapshot), mixed ? 'unconfirmed' : 'delivered');
    assert.equal(h.enters.length, mixed ? 0 : 1);
    assert.equal(h.writes.includes('\x15'), false);
  });
}

test('送信境界の通知は Enter 成功直後に一度だけ行い、貼り付け中止では行わない', async () => {
  const h = harness(); let submitted = 0;
  assert.equal(await h.deliver('1', '依頼', screen(''), { onSubmitted: () => { assert.equal(h.enters.length, 1); submitted++; } }), 'delivered');
  assert.equal(submitted, 1);
  const rejected = harness({ enterRejected: true });
  await rejected.deliver('1', '依頼', screen(''), { onSubmitted: () => submitted++ });
  assert.equal(submitted, 1);
});
