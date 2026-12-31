// ペインの PTY へ起動コマンドを書くまでの 1 回分（起動回）の管理（issue #843）。
// 初回起動・起動し直し・再起動が同じ窓口を使い、次の 3 つをそろえる。
//   - 起動回が終わるまで、その PTY への自動入力（POST /api/send）を受け付けない
//   - 利用者のキー入力はそのまま PTY へ通し、入力があった起動回は起動コマンドを書かない
//   - ペイン作成時の初期指示の監視を、起動回の開始で止め、起動コマンドを書いたら作り直し、書かずに終わったら中止する

const { containsUserTerminalInput } = require('./terminalUserInput');

function createPaneLaunchRuns() {
  // PTY ごとの、いま起動コマンドを書こうとしている起動回。
  const current = new WeakMap();
  return {
    /**
     * 起動回を始める。同じ PTY の前の起動回は引き継がれ、以後の launched / fail は何もしない。
     * @param {object} ptyProcess 書き込み先の PTY
     * @param {{suspend: Function, launchWritten: Function, abort: Function}} [watch] 初期指示の監視
     */
    begin(ptyProcess, watch) {
      const run = { userInput: false };
      current.set(ptyProcess, run);
      watch?.suspend();
      const end = () => {
        if (current.get(ptyProcess) !== run) return false;
        current.delete(ptyProcess);
        return true;
      };
      return {
        // ここまでの入力を数えない（再起動で、停止させる AI へ打った入力を除く）。
        resetUserInput() { run.userInput = false; },
        hasUserInput: () => run.userInput,
        launched(engine, isLaunchCurrent) { if (end()) watch?.launchWritten(engine, isLaunchCurrent); },
        fail() { if (end()) watch?.abort(); },
      };
    },
    // PTY へ実際に通した入力を知らせる。端末が自動で返す応答・通知は、利用者の入力と数えない。
    noteInput(ptyProcess, data) {
      const run = current.get(ptyProcess);
      if (run && typeof data === 'string' && data.length > 0 && containsUserTerminalInput(data)) run.userInput = true;
    },
    isReserved: (ptyProcess) => Boolean(ptyProcess) && current.has(ptyProcess),
  };
}

/**
 * 1 つの要求全体の期限。各段階へ残り時間を渡し、待ちを期限で打ち切る。
 * @param {number} ms 期限までの時間。Infinity は期限なし。
 */
function createDeadline(ms, { now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const endsAt = now() + ms;
  const remaining = () => Math.max(0, endsAt - now());
  return {
    remaining,
    expired: () => remaining() === 0,
    // promise が期限までに解決しなければ fallback を返す。
    race(promise, fallback) {
      if (!Number.isFinite(endsAt)) return promise;
      let timer;
      return Promise.race([
        promise,
        new Promise((resolve) => { timer = setTimer(() => resolve(fallback), remaining()); }),
      ]).finally(() => clearTimer(timer));
    },
  };
}

module.exports = { createPaneLaunchRuns, createDeadline };
