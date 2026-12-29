'use strict';
// 常駐エージェントの AI を同じペインで起動し直す間の、端末への入力の固定（#840）の状態と判定。
// 状態は entry.restartHold に持ち、記録には保存しない（アプリを開き直すと固定は残らない）。
// 進めるのはランタイム（residentAgentRuntime）で、ここは開始・判定・画面へ渡す値を持つ。
const { applyTerminalInput } = require('../renderer/residentHandoffView');

// 帯と固定がちらつかないように、起動できたときの解除は、始めてからこの時間は待つ。
const MIN_HOLD_MS = 1000;
// 画面を判定できないとき、AI が動いていると確かめてからこの時間で解除する。
const SCREEN_FALLBACK_MS = 10_000;
// これを超えたら、時間がかかっていることと中止の方法を伝える。
const SLOW_MS = 15_000;
// AI が動いたと確かめられないままこの時間がたったら、確認できないと伝える（固定は続ける）。
const UNCONFIRMED_MS = 120_000;

// 固定中に端末へ通してよい、端末が自動で返す文字の形。利用者の入力と区別できるように、中身の形まで確かめる。
// ほかの入口も使う共用の判定（terminalUserInput.js）は変えず、起動し直しの固定だけがこの形を使う。
const REPLY = [
  '\\x1b\\[\\??\\d+;\\d+R',
  '\\x1b\\[\\??\\d+;\\d+\\$y',
  '\\x1b\\[0n',
  '\\x1b\\[[?>=][0-9;]*c',
  '\\x1b\\[\\?[0-9;]*u',
  '\\x1b\\](?:10|11);rgb:[0-9a-fA-F]{1,4}(?:/[0-9a-fA-F]{1,4}){2}(?:\\x07|\\x1b\\\\)',
].join('|');
const NOTIFICATION = [
  '\\x1b\\[[IO]',
  '\\x1b\\[<\\d+;\\d+;\\d+[Mm]',
  '\\x1b\\[M[^\\x00-\\x1f\\x7f]{3}',
].join('|');

/**
 * 固定を始める。すでに固定している間の呼び出し（自動の再試行）は、始めた時刻を保ち、新しい起動の確認だけをやり直す。
 * @param {object} entry 常駐の entry
 * @param {'definition'|'exit'|'other'} cause 起動し直す理由（帯の文の出し分け）
 * @param {number} now 現在の時刻
 */
function beginRestartHold(entry, cause, now) {
  entry.restartFailed = false;
  const hold = entry.restartHold;
  if (!hold) {
    entry.restartHold = { since: now, cause, token: null, liveAt: null, lostSight: false, commandWritten: false, checking: false };
    return;
  }
  Object.assign(hold, { token: null, liveAt: null, lostSight: false, commandWritten: false });
  if (cause === 'definition') hold.cause = cause;
}

/**
 * 端末への入力を固定しているか。停止・定義の削除・起動の失敗の上限では、固定の状態が残っていても固定しない。
 * @param {object} entry 常駐の entry
 * @param {number} maxFailures 起動の失敗の上限
 */
function isRestartHolding(entry, maxFailures) {
  return !!entry.restartHold && !!entry.desired && !entry.record.stopped && entry.record.failures < maxFailures;
}

/** 固定を始めたあとに起動した AI の生存を確かめてあり、最新の確認でも確かめられているか。 */
function isRestartedAlive(entry) {
  const hold = entry.restartHold;
  return !!hold && !!hold.token && entry.token === hold.token && entry.liveConfirmed === true && !hold.lostSight && !entry.needsRestart
    && entry.record.status === 'running';
}

// 帯の段階。AI が動いていると確かめたあとは、確認できないとは言わない。
function restartStage(entry, now) {
  const age = now - entry.restartHold.since;
  if (age >= UNCONFIRMED_MS && !isRestartedAlive(entry)) return 'unconfirmed';
  return age >= SLOW_MS ? 'slow' : 'restarting';
}

// 起動し直せなかったあとも残っている、切り替える前の会話のエンジン。残っていなければ null。会話の ID は渡さない。
function keptEngine(record, desired) {
  if (!desired) return null;
  const kept = record.previousConversation;
  if (kept) return kept.engine === desired.engine ? null : kept.engine;
  return record.engine !== desired.engine && record.conversationId ? record.engine : null;
}

/**
 * 画面へ渡す値。固定中は restartHold、起動し直せずに固定を終えたあとは restartFailed。どちらでもなければ空。
 * @param {object} entry 常駐の entry
 * @param {{now: number, maxFailures: number}} context
 */
function restartView(entry, { now, maxFailures }) {
  if (isRestartHolding(entry, maxFailures)) return { restartHold: { stage: restartStage(entry, now), cause: entry.restartHold.cause } };
  if (entry.restartFailed && !entry.record.stopped && entry.record.failures >= maxFailures) {
    return { restartFailed: { keptEngine: keptEngine(entry.record, entry.desired) } };
  }
  return {};
}

/** 固定する理由が無くなった固定を片付ける。起動の失敗の上限に達して終えたときは、失敗の印を残す。 */
function closeEndedRestartHold(entry, maxFailures) {
  if (!entry.restartHold || isRestartHolding(entry, maxFailures)) return;
  if (!entry.record.stopped && entry.record.failures >= maxFailures) entry.restartFailed = true;
  entry.restartHold = null;
}

// 打った文字が下の欄に残るか（Enter・矢印・Esc・Ctrl+C などは残らない。Backspace は欄の文字を消す）。
function changesDraft(data, paste) {
  const wrapped = paste && !data.startsWith('\x1b[200~') ? `\x1b[200~${data}\x1b[201~` : data;
  return applyTerminalInput('x', wrapped) !== 'x';
}

// 入力の全部が端末の返事と通知だけなら、1 つずつに分けて返す。ほかの文字が 1 つでも混ざっていれば null。
function splitTerminalReports(data) {
  const pattern = new RegExp(`(${REPLY})|(${NOTIFICATION})`, 'y');
  const reports = [];
  for (let at = 0; at < data.length; at = pattern.lastIndex) {
    pattern.lastIndex = at;
    const match = pattern.exec(data);
    if (!match) return null;
    reports.push({ text: match[0], reply: match[1] !== undefined });
  }
  return reports;
}

/**
 * 固定中の端末への入力の行き先。画面が貼り付けと識別した入力は、形にかかわらず端末へ書かない。
 *   'pass': data を端末へ書く（端末の問い合わせへの返事。フォーカス・マウスの通知は、起動コマンドを書いたあと）。
 *   'drop': 捨てる（起動コマンドを書く前の通知と、欄に残らないキー）。
 *   'hold': 下の欄へ預かる。
 * @param {object} entry 固定中の entry
 * @param {string} data 端末への入力
 * @param {{paste?: boolean}} [options]
 * @returns {{route: 'pass'|'drop'|'hold', data?: string}}
 */
function restartInputRoute(entry, data, { paste = false } = {}) {
  if (typeof data !== 'string' || !data) return { route: 'drop' };
  const reports = paste ? null : splitTerminalReports(data);
  if (reports) {
    const passed = reports.filter(report => report.reply || entry.restartHold.commandWritten).map(report => report.text).join('');
    return passed ? { route: 'pass', data: passed } : { route: 'drop' };
  }
  return { route: changesDraft(data, paste) ? 'hold' : 'drop' };
}

module.exports = {
  MIN_HOLD_MS, SCREEN_FALLBACK_MS, SLOW_MS, UNCONFIRMED_MS,
  beginRestartHold, isRestartHolding, isRestartedAlive, restartView, closeEndedRestartHold, restartInputRoute,
};
