'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createResidentPaneWatch } = require('../utils/residentPaneWatch');
const { deriveStatus } = require('../renderer/statusState');
const W = require('../renderer/waitingState');
const { isSubmitTerminalInput } = require('../utils/terminalUserInput');
const { createDisplayScreen: mk } = require('../renderer/terminalDisplay');

// app.js の画面バッファ・待ち判定・入力前画面の保持を実関数で接続する。
// 時計だけを進め、出力・入力・待ち評価・2秒報告の順で出来事を再現する。
async function run(events, phase, { confirmed, delivered }, mock) {
  const end = 100000;
  let clock = 1000000; const t0 = clock; mock.method(Date, 'now', () => clock);
  const t = { last: mk(), wait: mk(), recent: mk(), lastLines: '', waitingLines: '', recentLines: '', kept: '', tail: '',
    waiting: false, onset: null, out: clock, inp: 0, submit: 0, pend: 0, due: null };
  const st = { termId: '6', engine: 'claude', status: 'running', lastLines: '' };
  const got = [];
  const w = createResidentPaneWatch({ files: { load: () => [], save() {} }, getStates: () => [st], isOpen: () => true, isResident: () => false,
    isStopped: () => false, stopMark: () => 0, canDeliver: async () => ({ ok: delivered || clock - t0 > end - 6000 }), now: () => clock,
    deliver: async (_i, x) => { got.push({ s: x.match(/状態: (\S+)/)[1], at: (clock - t0) / 1000 }); return { status: 'delivered' }; } });
  w.registerWork('a', '6', null, true); w.acceptWork('a', '6');
  // app.js の recomputeStatus と同じく、出来事が起きたときだけ計算し直す。
  let idleAt = null;
  const recompute = () => {
    st.status = deriveStatus({ localWaiting: t.waiting, now: clock, lastOutputTime: t.out, lastInputTime: t.inp, runningIdleTimeoutMs: 1500, runningInputGuardMs: 200 });
    idleAt = st.status === 'running' ? t.out + 1501 : null;
  };
  const add = (scr, d, n) => { scr.write(d); scr.trim(n, 24000); return scr.text(); };
  const sched = () => { if (!t.pend) t.pend = clock; t.due = clock + W.waitingCheckDelayMs({ now: clock, lastOutputTime: t.out, pendingSince: t.pend }); };
  const output = d => {
    t.lastLines = add(t.last, d, 200); t.waitingLines = add(t.wait, d, 80);
    if (t.kept) { const seen = t.tail + d; t.kept = W.nextLinesBeforeInput({ linesBeforeInput: t.kept, lastLines: t.lastLines, output: seen }); t.tail = t.kept ? seen.slice(-16) : ''; }
    t.recentLines = add(t.recent, d, 80); t.out = clock; sched();
    if (clock - t.inp > 200 || clock - (t.work || 0) <= 1500) t.work = clock;
    if (clock - t.inp > 200) recompute();
  };
  const input = (data, kind) => {
    if (isSubmitTerminalInput(data, { kind })) t.submit = clock;
    t.inp = clock; t.due = null; t.pend = 0;
    if (t.waiting) {
      t.waiting = false; t.kept = W.selectReportedScreen({ lastLines: t.lastLines, linesBeforeInput: t.kept }).lastLines; t.tail = '';
      t.last.reset(); t.wait.reset(); t.recent.reset(); t.lastLines = t.waitingLines = t.recentLines = ''; t.onset = null;
    }
    recompute();
  };
  const check = () => {
    t.due = null; t.pend = 0;
    const q = W.isOutputQuiescent({ now: clock, lastOutputTime: t.out });
    const buf = W.selectWaitingBuffer({ quiescent: q, fullBuffer: t.waitingLines, recentBuffer: t.recentLines });
    const before = t.waiting; const m = W.findWaitingMatch(buf); t.recentLines = ''; t.recent.reset();
    const vis = q && !m && t.waiting && t.onset ? W.containsIgnoringWhitespace(buf, t.onset) : undefined;
    t.waiting = W.nextWaitingState({ prev: t.waiting, matches: m !== null, quiescent: q, onsetStillVisible: vis });
    if (m && q) t.onset = m; if (!t.waiting) t.onset = null;
    if (before !== t.waiting) recompute();
    if (!q) sched();
  };
  const q = [...Array.from({ length: 10 }, (_, i) => ({ at: i * 500, out: '調べます\r\n' })), ...events.map(e => ({ ...e }))];
  if (confirmed) q.unshift({ at: 0, out: 'Claude Code\r\n? for shortcuts\r\n' });
  for (; clock - t0 <= end; clock += 20) {
    while (q.length && q[0].at <= clock - t0) { const e = q.shift(); if (e.input) input(e.input === true ? '\r' : e.input, e.kind); if (e.out) output(e.out); }
    if (t.due !== null && clock >= t.due) check();
    if (idleAt !== null && clock >= idleAt) recompute();
    if ((clock - t0) % 2000 === phase) {
      st.waiting = t.waiting; st.lastOutputTime = t.out; st.lastInputTime = t.inp; st.lastWorkOutputAt = t.work; st.lastSubmitInputAt = t.submit;
      st.lastLines = W.selectReportedScreen({ lastLines: t.lastLines, linesBeforeInput: t.kept }).lastLines;
      w.observe(); for (let i = 0; i < 4; i++) await w.pump();
    }
  }
  mock.restoreAll();
  return got;
}

const dlg = name => `\r\nBash command\r\n ${name}\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n 2. No\r\nEsc to cancel\r\n`;
const initial = [{ at: 5000, out: dlg('first') }, { at: 20000, input: true }];
const cases = [];
for (const delay of [300, 500, 1000, 1500, 2000, 3000]) cases.push({
  name: `A19 次の確認 ${delay}ms`, expected: ['入力待ち', '入力待ち'],
  events: [...initial, { at: 20050, out: '⏺ Working…\r\n' },
    ...Array.from({ length: Math.floor((delay - 100) / 500) }, (_, i) => ({ at: 20500 + i * 500, out: 'Working…\r\n' })), { at: 20000 + delay, out: dlg('second') }],
});
for (const answer of ['マージしてください', '承認待ちを外して', 'はい']) {
  const events = [{ at: 5000, out: 'マージしてもよろしいですか？\r\n' }, { at: 20000, input: true },
    { at: 20050, out: `❯ ${answer}\r\n✻ Working…\r\n` }];
  for (let i = 1; i <= 20; i++) events.push({ at: 20050 + i * 500, out: `\x1b[1A\x1b[2K✻ Working… ${i}\r\n` });
  events.push({ at: 31000, out: '\x1b[1A\x1b[2K⏺ 終わりました。\r\n' });
  cases.push({ name: `A20 返事 ${answer}`, expected: answer === 'はい' ? ['入力待ち', '待機中'] : ['入力待ち', '入力待ち', '入力待ち'], events });
}
cases.push({ name: 'A21 一瞬の出力から確認', expected: ['入力待ち', '入力待ち'],
  events: [...initial, { at: 20300, out: dlg('instant') }] });
cases.push({ name: '終了後に新しい作業と確認', expected: ['入力待ち', '待機中', '入力待ち'],
  events: [...initial, { at: 20300, out: '作業完了\r\n' }, { at: 60000, input: true }, { at: 60300, out: dlg('new work') }] });
for (const [name, outputs, expected] of [
  ['クリックだけ', [], ['入力待ち']],
  ['カーソル点滅', [{ at: 20600, out: '\x1b[?25l' }, { at: 21200, out: '\x1b[?25h' }], ['入力待ち']],
  ['選択肢だけ描き直し', [{ at: 20600, out: '❯ 1. Yes\r\n' }], null],
]) cases.push({ name: `A18 ${name}`, events: [{ at: 5000, out: dlg('first') }, { at: 20000, input: '\x1b[I' }, ...outputs], expected });
// A23: 確認文を消すエコーが入力ガード内に届く経路を報告時機全通りで見る。
for (const [name, data, echo] of [['1文字', 'a', 'a'], ['文の途中', 'まだ考え', 'まだ考え'], ['矢印の記号', '\x1b[B', '❯']]) {
  cases.push({ name: `A23 打ちかけ ${name}`, expected: ['入力待ち'],
    events: [{ at: 5000, out: dlg('first') }, { at: 20000, input: data }, { at: 20050, out: echo }] });
}
for (const [name, data] of [['Enter', '\r'], ['数字', '1'], ['Esc', '\x1b']]) {
  cases.push({ name: `A23 回答 ${name}`, expected: ['入力待ち', '待機中'],
    events: [{ at: 5000, out: dlg('first') }, { at: 20000, input: data }, { at: 20050, out: '終了' }] });
}
cases.push({ name: 'A23 打ちかけ後Enterと追加入力', expected: ['入力待ち', '待機中'],
  events: [{ at: 5000, out: dlg('first') }, { at: 20000, input: 'a' }, { at: 20050, out: 'a' },
    { at: 24000, input: '\r' }, { at: 24050, out: '終了' }, { at: 24200, input: 'b' }] });
cases.push({ name: 'A23 打ちかけのまま別の作業が終了', expected: ['入力待ち', '待機中'],
  events: [{ at: 5000, out: dlg('first') }, { at: 20000, input: 'a' }, { at: 20050, out: 'a' }, { at: 24000, out: '終了' }] });
cases.push({ name: 'A25 無出力3秒後の確認', expected: 'nextWaiting',
  events: [...initial, { at: 20300, out: '完了' }, { at: 23300, out: dlg('second') }] });
cases.push({ name: 'A25 作業出力後の矢印', expected: ['入力待ち'],
  events: [{ at: 5000, out: dlg('first') }, { at: 20000, out: dlg('second') },
    { at: 21700, input: '\x1b[B' }, { at: 21750, out: dlg('second') }] });
// A23/U14: 返事の編集・補完・括弧付き貼り付けでは、終了をまだ知らせない。
const edits = [
  ['Backspace', '\x7f', 'は'], ['空に戻すBackspace', '\x7f', '\x1b[2K\r'],
  ['Ctrl+W', '\x17', '\x1b[2K\r'], ['Tab', '\t', '❯'],
  ['括弧付き複数行貼り付け', '\x1b[200~一行目\r二行目\x1b[201~', '[Pasted text]', 'paste'],
  ['Option+Backspace', '\x1b\x7f', ''], ['Ctrl+U', '\x15', ''], ['Ctrl+K', '\x0b', 'は'],
  ['Ctrl+A', '\x01', 'は'], ['Option+B', '\x1bb', 'は'], ['Shift+Tab', '\x1b[Z', '❯'],
  ['Ctrl+P', '\x10', '履歴'], ['Ctrl+N', '\x0e', '履歴'], ['Ctrl+L', '\x0c', 'は'],
  ['Ctrl+R', '\x12', '検索'], ['Ctrl+_', '\x1f', 'は'], ['Ctrl+V', '\x16', '[Image]'],
  ['Alt+Enter', '\x1b\r', 'は\r\n'], ['kitty Ctrl+W', '\x1b[119;5u', ''],
  ['modify Ctrl+W', '\x1b[27;5;119~', ''],
];
const editEvents = (name, data, echo, kind) => [
  { at: 5000, out: dlg('first') }, { at: 20000, input: name === '空に戻すBackspace' ? 'a' : 'はい' },
  { at: 20050, out: name === '空に戻すBackspace' ? 'a' : 'はい' },
  { at: 21000, input: data, kind }, { at: 21050, out: echo || '\x1b[2K\r' },
];
for (const [name, data, echo, kind] of edits) {
  cases.push({ name: `A23 編集 ${name}`, expected: ['入力待ち'], events: editEvents(name, data, echo, kind) });
}
// 起動確認前の猶予中に回答し、途中の誤報が隠れることを避ける。
for (const [name, data, echo, kind] of [edits[0], edits[4]]) {
  cases.push({ name: `A23 編集後Enter ${name}`, expected: ['入力待ち', '待機中'], completedAt: 68.5,
    events: [...editEvents(name, data, echo, kind), { at: 65000, input: '\r' },
      ...Array.from({ length: 6 }, (_, i) => ({ at: 65500 + i * 500, out: 'Working…\r\n' })),
      { at: 68500, out: '終わりました。\r\n' }] });
}
for (const scenario of cases) for (const confirmed of [false, true]) for (const delivered of [false, true]) {
  test(`報告時機: ${scenario.name} / 起動=${confirmed} / 配達=${delivered}`, async t => {
    const results = [];
    for (let phase = 0; phase < 2000; phase += 100) {
      const notices = await run(scenario.events, phase, { confirmed, delivered }, t.mock);
      const got = notices.map(item => item.s);
      // 部分描画は正しい入力待ちの再通知を許すが、待機中は許さない。
      const sequenceOk = scenario.expected === 'nextWaiting'
        ? got.filter(s => s === '入力待ち').length === 2 && got.at(-1) === '入力待ち' && got.filter(s => s === '待機中').length <= 1
        : scenario.expected ? JSON.stringify(got) === JSON.stringify(scenario.expected)
        : got.length >= 1 && got.length <= 2 && got.every(state => state === '入力待ち');
      const ok = sequenceOk && (!scenario.name.startsWith('A20') || notices.at(-1)?.at >= 31)
        && (scenario.completedAt === undefined || notices.at(-1)?.at >= scenario.completedAt);
      results.push({ phase, got, ok });
    }
    const passed = results.filter(item => item.ok).length;
    t.diagnostic(`${passed}/20`);
    assert.equal(passed, 20, JSON.stringify(results));
  });
}
