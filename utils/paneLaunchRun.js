// ペインの PTY へ起動コマンドを書くまでの 1 回分（起動回）の管理（issue #843）。
// 初回起動・起動し直し・再起動が同じ窓口を使い、次の 3 つをそろえる。
//   - 起動回が終わるまで、その PTY への自動入力（POST /api/send）を受け付けない
//   - 利用者のキー入力はそのまま PTY へ通し、入力があった起動回は起動コマンドを書かない
//   - ペイン作成時の初期指示の監視を、起動回の開始で止め、起動コマンドを書いたら作り直し、書かずに終わったら中止する

const childProcess = require('child_process');
const { containsUserTerminalInput } = require('./terminalUserInput');

function createPaneLaunchRuns() {
  // PTY ごとの、いちばん新しい起動回（初期指示の監視を動かせるのはこの起動回だけ）。
  const latest = new WeakMap();
  // PTY ごとの、自動入力を断っている起動回。
  const reserved = new WeakMap();
  return {
    /**
     * 起動回を始める。同じ PTY の前の起動回は引き継がれ、以後の launched / fail は何もしない。
     * @param {object} ptyProcess 書き込み先の PTY
     * @param {{suspend: Function, observe?: Function, launchWritten: Function, abort: Function}} [watch] 初期指示の監視
     * @param {object} [options]
     * @param {boolean} [options.reserve] 入力を起動用に押さえるか（合図に対応するシェルだけ true）
     * @param {() => void} [options.onCancelled] 利用者の入力で取りやめたときの通知先
     */
    begin(ptyProcess, watch, { reserve = true, onCancelled = () => {} } = {}) {
      let interrupt;
      let userInput = false;
      let notified = false;
      let finish;
      const done = new Promise((resolve) => { finish = resolve; });
      const run = { interrupt: () => { userInput = true; interrupt(); }, done, finished: false };
      run.finish = () => { run.finished = true; finish(); };
      const interrupted = new Promise((resolve) => { interrupt = resolve; });
      latest.get(ptyProcess)?.finish();
      latest.set(ptyProcess, run);
      if (reserve) reserved.set(ptyProcess, run);
      else reserved.delete(ptyProcess);
      watch?.suspend();
      const release = () => {
        if (reserved.get(ptyProcess) === run) reserved.delete(ptyProcess);
        run.finish();
      };
      const end = () => {
        release();
        if (latest.get(ptyProcess) !== run) return false;
        latest.delete(ptyProcess);
        return true;
      };
      return {
        interrupted,
        hasUserInput: () => userInput,
        isCurrent: () => latest.get(ptyProcess) === run,
        // 起動コマンドの行を書く直前。起動を確かめるまでの出力を、監視が取りこぼさないようにする。
        observe() { if (latest.get(ptyProcess) === run) watch?.observe?.(); },
        release,
        launched(engine, isLaunchCurrent, watchOptions) { if (end()) watch?.launchWritten(engine, isLaunchCurrent, watchOptions); },
        fail() { if (end()) watch?.abort(); },
        cancelledByUser() {
          if (notified) return;
          notified = true;
          onCancelled();
        },
      };
    },
    // PTY へ実際に通した入力を知らせる。端末が自動で返す応答・通知は、利用者の入力と数えない。
    noteInput(ptyProcess, data) {
      const run = reserved.get(ptyProcess);
      if (run && typeof data === 'string' && data.length > 0 && containsUserTerminalInput(data)) run.interrupt();
    },
    // 起動コマンドを書き終えていない起動回があれば、書き終える・取りやめると解決する Promise。無ければ null。
    whenDone(ptyProcess) {
      const run = latest.get(ptyProcess);
      return run && !run.finished ? run.done : null;
    },
    isReserved: (ptyProcess) => Boolean(ptyProcess) && reserved.has(ptyProcess),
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

/**
 * 同期のプロセス実行に時間の上限を付ける。上限を超えた呼び出しがあったかは timedOut() で分かる（issue #843）。
 * @param {() => number} remaining 使ってよい残り時間（ミリ秒）
 */
function createBoundedSpawnSync(remaining, spawnSync = childProcess.spawnSync) {
  let timedOut = false;
  return {
    timedOut: () => timedOut,
    spawnSync(command, args, options) {
      const timeout = Math.floor(remaining());
      if (!(timeout > 0)) {
        timedOut = true;
        return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) };
      }
      const result = spawnSync(command, args, { ...options, timeout, killSignal: 'SIGKILL' });
      if (result.error?.code === 'ETIMEDOUT') timedOut = true;
      return result;
    },
  };
}

module.exports = { createPaneLaunchRuns, createDeadline, createBoundedSpawnSync };
