// 新規ペインの PTY へ起動コマンドを遅延して書き込む（issue #428）。
//
// PTY 作成から書き込みまでの待ち時間中に PTY が消える・書き込みが例外になることがある。
// どちらも Codex が起動しないので、専用 CODEX_HOME（discard）を回収する。例外はタイマーの外へ漏らさない。

const { SHELL_READY } = require('./agentLifecycle');
const { createDeadline } = require('./paneLaunchRun');

// 起動直後の終了を検知してから起動し直すまでの待ち時間（issue #621）。
const DEFAULT_RELAUNCH_DELAY_MS = 500;
// 起動し直しの前に、画面の復元と送信の完了を待つ上限。
const DEFAULT_RELAUNCH_WAIT_LIMIT_MS = 15_000;
const RELAUNCH_WAIT_EXPIRED = Symbol('relaunch-wait-expired');

// 入力を押さえない起動回（起動回の管理を渡さない呼び出し）。
function createUnreservedRun() {
  return { interrupted: new Promise(() => {}), hasUserInput: () => false, isCurrent: () => true, launched() {}, fail() {}, cancelledByUser() {} };
}

/**
 * 起動コマンドの書き込みを予約する。
 * @param {object} params
 * @param {Map<string, object>} params.ptys ペイン ID → PTY の登録簿
 * @param {string} params.id ペイン ID
 * @param {{write: Function}} params.ptyProcess 書き込み先の PTY
 * @param {string} params.command 書き込む起動コマンド（改行は付けない）
 * @param {(command: string, options: {relaunch: boolean, canWrite: () => boolean}) => object|Promise<object>} [params.prepareCommand] 書き込み直前の変換
 * @param {() => boolean|Promise<boolean>} [params.activateCommand] ready 後の取得開始
 * @param {() => boolean} [params.isLaunchCurrent] 起動世代と token の最終照合
 * @param {() => unknown} params.discard 書き込めなかったときに専用 CODEX_HOME を回収する関数
 * @param {number} params.delayMs 書き込むまでの待ち時間
 * @param {Promise<{status: string, userInput: boolean}>|null} [params.shellReady] シェルの初期化待ち
 * @param {() => void} [params.onWriteSuccess] 書き込み成功時の通知先
 * @param {() => void} [params.onLaunchWritten] 起動コマンドを書き込むたびの通知先（起動し直しを含む）
 * @param {() => Promise<boolean>} [params.waitForEarlyExit] 起動直後に AI が終了したら true を返す待ち（issue #621）
 * @param {() => void} [params.onEarlyExit] 指定すると、起動直後の終了では起動し直さず、これを呼ぶ（起動試行。issue #657）
 * @param {() => boolean} [params.beforeLaunchWrite] 起動コマンドを書く直前の確認。false なら書かずに回収する（issue #657）
 * @param {() => void} [params.onShellNotReady] 準備の合図が上限まで来ず、起動コマンドを書かなかったときの通知先（issue #843）
 * @param {() => void} [params.onLaunchWriteFailed] 起動コマンドの書き込みが例外になったときの通知先（issue #657）
 * @param {number} [params.relaunchDelayMs] 終了を検知してから起動し直すまでの待ち時間
 * @param {() => number} [params.getUserInputRevision] 利用者入力の番号（入力があるたびに進む）
 * @param {() => object} [params.beginLaunchRun] 起動回の開始（utils/paneLaunchRun.js。issue #843）
 * @param {() => Promise<boolean>|null} [params.waitForReplay] 起動し直す前に、画面の復元が終わるのを待つ。false なら起動し直さない
 * @param {() => Promise<void>|null} [params.waitForSends] 起動し直す前に、本文を書いた送信が Enter まで終わるのを待つ
 * @param {number} [params.relaunchWaitLimitMs] 起動し直す前の待ち全体の上限。過ぎたら起動し直さない
 * @param {(message: string) => void} [params.log] 失敗の記録先
 * @param {Function} [params.setTimer] テスト用の setTimeout 差し替え
 * @returns {unknown} タイマーのハンドル
 */
function scheduleLaunchCommand({ ptys, id, ptyProcess, command, prepareCommand = (value) => ({ status: 'passthrough', command: value }), activateCommand = () => true, isLaunchCurrent = () => true, discard, delayMs, shellReady = null, onWriteSuccess = () => {}, onLaunchWritten = () => {}, waitForEarlyExit = null, onEarlyExit = null, beforeLaunchWrite = () => true, onLaunchWriteFailed = () => {}, onShellNotReady = () => {}, relaunchDelayMs = DEFAULT_RELAUNCH_DELAY_MS, getUserInputRevision = () => 0, beginLaunchRun = createUnreservedRun, waitForReplay = () => null, waitForSends = () => null, relaunchWaitLimitMs = DEFAULT_RELAUNCH_WAIT_LIMIT_MS, log = () => {}, setTimer = setTimeout }) {
  const discardSafely = () => {
    try {
      discard();
    } catch (error) {
      log(`failed to discard launch home: ${error && error.message ? error.message : error}`);
    }
  };
  // 起動し直しでは、1 度 Codex が使った専用フォルダを回収しない。
  let relaunching = false;
  // 起動コマンドを書き終えるまでの起動回。準備コマンドを書く前から、この PTY の入力を起動用に押さえる。
  let run = beginLaunchRun();
  const abandon = () => { run.fail(); if (!relaunching) discardSafely(); };
  // 起動後に利用者が入力していたら、起動し直しの書き込み（Ctrl+U・準備・起動コマンド）をしない。
  // 入力中の文字列を消したり、利用者が起動した別のプログラムへ書き込んだりしないため。
  let launchedUserInputRevision = null;
  const hasNoUserInputSinceLaunch = () => !relaunching || getUserInputRevision() === launchedUserInputRevision;
  const isLaunchValid = () => isLaunchCurrent() && hasNoUserInputSinceLaunch();
  const isStillCurrent = () => ptys.get(id) === ptyProcess && isLaunchValid();
  // 起動の対象（PTY と起動世代）が替わっていないか。替わった場合の取りやめは、入力の案内を出さない。
  const isSameLaunch = () => ptys.get(id) === ptyProcess && isLaunchCurrent();
  // 利用者が入力した行へ準備コマンド・起動コマンドをつなげないため、入力があった起動回は書かない。
  // 初回起動で入力を押さえない起動回（合図に未対応のシェル）は、入力を数えない。
  // 起動し直しは、起動後の入力があれば、どのシェルでも書かない。案内は起動回につき 1 回だけ出る。
  const interruptedByUser = () => {
    if (!run.hasUserInput() && !(isSameLaunch() && !hasNoUserInputSinceLaunch())) return false;
    log(`launch cancelled for terminal ${id}: user input while preparing`);
    run.cancelledByUser();
    return true;
  };
  // 待ちの後の判定。起動し直しの入力は isStillCurrent() も偽にするため、その前に呼んで案内する。
  // 引き継がれた起動回が古い案内を出さないよう、待ちの後では interruptedByUser() を直接呼ばない。
  const cancelledByInput = () => isSameLaunch() && run.isCurrent() && interruptedByUser();
  return setTimer(() => {
    // 待っている間にペインが閉じた・同じ ID が別の PTY になった場合は、書き込まず回収する。
    if (ptys.get(id) !== ptyProcess) {
      abandon();
      return;
    }
    // 起動直後に AI が終了したら、同じ起動コマンドで 1 回だけ起動し直す（issue #621）。
    // 起動し直した後は終了を確認しないため、何度も起動し直すことはない。
    const scheduleRelaunchOnEarlyExit = async () => {
      if (!waitForEarlyExit) return;
      let exited = false;
      try { exited = await waitForEarlyExit(); } catch (_error) { exited = false; }
      if (!exited) return;
      // 起動試行（issue #657）は初期指示を起動引数で渡すため、起動し直すと指示が二重に渡る。起動し直さず通知だけする。
      if (onEarlyExit) {
        try { onEarlyExit(); } catch (_error) {}
        return;
      }
      if (ptys.get(id) !== ptyProcess || !isLaunchCurrent() || getUserInputRevision() !== launchedUserInputRevision) return;
      log(`agent exited right after launch in terminal ${id}; relaunching once`);
      relaunching = true;
      // 終了直後の入力とシェルの再描画が落ち着いてから書き込む。
      setTimer(async () => {
        // 復元中は書き込みが保留され、送信中は入力欄が使われている。片方を待つ間にもう片方が始まりうるため、
        // 両方とも無いと確かめられるまで繰り返す。最後の確認から beginLaunchRun() までは await を挟まない。
        const deadline = createDeadline(relaunchWaitLimitMs);
        // この待ちの間は起動回を持たないため、直前の起動回から案内する。
        const noticeInput = () => { if (isSameLaunch()) interruptedByUser(); };
        for (;;) {
          noticeInput();
          if (!isStillCurrent() || deadline.expired()) return;
          const replaying = waitForReplay();
          const pending = replaying || waitForSends();
          if (!pending) break;
          const result = await deadline.race(pending, RELAUNCH_WAIT_EXPIRED);
          if (result === RELAUNCH_WAIT_EXPIRED || (replaying && !result)) { noticeInput(); return; }
        }
        run = beginLaunchRun();
        runPrepare();
      }, relaunchDelayMs);
    };
    const writePreparedCommand = async (result) => {
      if (shellReady) {
        const readiness = await shellReady;
        // 時間切れまでに利用者が別プログラムを起動した場合は盲打ちしない。
        if (readiness?.status === 'timeout' && readiness.userInput) {
          log(`launch cancelled for terminal ${id}: shell readiness timed out after user input`);
          abandon();
          return;
        }
      }
      // bash の後始末を書いてよいか。合図が時間切れのときは、シェルが準備コマンドを読んでいないため書き足さない
      // （未読の入力に足すと、切れた準備コマンドと後始末がつながって実行されうる。hook は次のプロンプトで自分を外す。issue #843）。
      let cleanupAllowed = false;
      let commandWriteStarted = false;
      let commandWritten = false;
      // 起動し直しの途中で利用者が入力していたら、cleanup も書き込まない。入力中の行や利用者が起動した別のプログラムへ
      // 混ざるため。残った bash の prompt hook は次のプロンプト表示で自分を外す（issue #621）。
      const cleanupPromptHook = () => {
        if (!cleanupAllowed || !result?.cleanupCommand || ptys.get(id) !== ptyProcess || !hasNoUserInputSinceLaunch()) return;
        // 利用者が入力した行や、後の起動回が使うシェルへは書かない。
        if (run.hasUserInput() || !run.isCurrent()) return;
        try { ptyProcess.write(`${result.cleanupCommand}\r`, { launch: true }); } catch (_error) {}
      };
      if (result?.status === 'cancelled') {
        cancelledByInput();
        abandon();
        return;
      }
      const reportShellNotReady = () => {
        log(`shell was not ready in time for terminal ${id}; launch command was not written`);
        // 起動し直しの時間切れは、1 度目の起動を記録済みのため通知しない。
        if (!relaunching) {
          try { onShellNotReady(); } catch (_error) {}
        }
      };
      // 前に書いた行が読まれず、新しい準備コマンドを書けなかった。
      if (result?.status === 'not-ready') {
        cancelledByInput();
        reportShellNotReady();
        abandon();
        return;
      }
      if (!result || (result.status !== 'ready' && result.status !== 'passthrough')) {
        log(`failed to prepare launch command for terminal ${id}: invalid result`);
        abandon();
        return;
      }
      if (cancelledByInput() || !isStillCurrent()) {
        abandon();
        return;
      }
      try {
        // 終了した Codex が残した入力がシェルの行に混ざらないよう、先に行を消す（Ctrl+U）。
        if (relaunching) ptyProcess.write('\x15', { launch: true });
        if (result.status === 'ready') {
          ptyProcess.write(`${result.setupCommand}\r`, { launch: true });
          result.markSetupWritten?.();
          // 利用者の入力があれば、合図を待たずに取りやめる。
          const readiness = await Promise.race([result.ready, run.interrupted.then(() => 'user-input')]);
          if (cancelledByInput()) {
            abandon();
            return;
          }
          // 後始末は、シェルが準備コマンドを読んだと確かめられた場合だけ書く。
          cleanupAllowed = readiness === SHELL_READY.OK || readiness === SHELL_READY.FAILED;
          // hook の出力待ちの間にも PTY identity・世代を再確認する。失敗時も元行は無加工で送る。
          if (!isStillCurrent() || !run.isCurrent()) {
            cleanupPromptHook();
            abandon();
            return;
          }
          // 時間切れ・取り消しでは、起動コマンドを書かない（後から合図が届いても書かない）。
          if (readiness !== SHELL_READY.OK && readiness !== SHELL_READY.FAILED) {
            if (readiness === SHELL_READY.TIMEOUT) reportShellNotReady();
            abandon();
            return;
          }
          if (readiness === SHELL_READY.FAILED) {
            cleanupPromptHook();
            log(`prompt hook setup failed for terminal ${id}; lifecycle state is unknown`);
          }
          if (readiness === SHELL_READY.OK) await activateCommand();
          // プロセス一覧の取得中の入力は、後始末も起動コマンドも書かずに案内する。
          if (cancelledByInput()) {
            abandon();
            return;
          }
          if (!isStillCurrent()) {
            cleanupPromptHook();
            abandon();
            return;
          }
        }
        // 利用者が入力していたら、後始末も書かない（残った hook は次のプロンプトで自分を外す）。
        if (!isStillCurrent() || interruptedByUser()) {
          abandon();
          return;
        }
        if (!relaunching && !beforeLaunchWrite()) {
          cleanupPromptHook();
          abandon();
          return;
        }
        commandWriteStarted = true;
        ptyProcess.write(`${result.command}\r`, { launch: true });
        commandWritten = true;
        run.launched();
        onLaunchWritten();
        if (relaunching) return;
        launchedUserInputRevision = getUserInputRevision();
        onWriteSuccess();
        scheduleRelaunchOnEarlyExit();
      } catch (error) {
        log(`failed to write launch command to terminal ${id}: ${error && error.message ? error.message : error}`);
        if (commandWriteStarted && !commandWritten && !relaunching) {
          try { onLaunchWriteFailed(); } catch (_error) {}
        }
        abandon();
      }
    };
    function runPrepare() {
      try {
        const preparedCommand = prepareCommand(command, { relaunch: relaunching, canWrite: () => isStillCurrent() && !run.hasUserInput() });
        if (preparedCommand && typeof preparedCommand.then === 'function') {
          preparedCommand.then(writePreparedCommand, (error) => {
            log(`failed to prepare launch command for terminal ${id}: ${error && error.message ? error.message : error}`);
            abandon();
          });
        } else {
          writePreparedCommand(preparedCommand);
        }
      } catch (error) {
        log(`failed to prepare launch command for terminal ${id}: ${error && error.message ? error.message : error}`);
        abandon();
      }
    }
    runPrepare();
  }, delayMs);
}

module.exports = { scheduleLaunchCommand, DEFAULT_RELAUNCH_DELAY_MS };
