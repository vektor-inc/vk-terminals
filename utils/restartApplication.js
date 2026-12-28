'use strict';

// 更新後と設定パネルからの再起動で、安全な終了順序を共用する。
// drainRoom: 直接終了（app.exit）の前に、相談ルームの保存・配達の結果の保存を待つ処理（期限つき。既定は何もしない）。
// beforeExit: 待ち終えたあと、直接終了の直前に呼ぶ同期の処理（既定は何もしない）。
function createRestartApplication({ gate, cleanupPtys, cleanupBrowser = () => {}, abortDetection = () => {}, drainRoom = () => {}, beforeExit = () => {}, app, log }) {
  return async function restartApplication() {
    // idle 以外なら先行する終了処理に任せ、再起動はしない。
    if (gate.state !== 'idle') return false;
    // before-quit を通らない経路でも、新しいペインの作成を拒否する（LOW-C）。
    gate.markShuttingDown();
    // 直接終了は quit イベントを通らないため、検出中の子プロセスを先に中止する。
    try { abortDetection(); } catch (error) { log.error('detection abort failed', error); }
    try { cleanupBrowser(); } catch (error) { log.error('internal browser cleanup failed', error); }
    // 保存の受け付けを止め、ペインの後片付けと並行して、受け付け済みの保存と配達の結果の保存を終わらせる（終了の前に、下で待つ）。
    let draining = Promise.resolve();
    try { draining = Promise.resolve(drainRoom()); } catch (error) { log.error('room drain failed', error); }
    try {
      // 終了通知を待たないと Node 環境破棄と競合し SIGABRT になる（#409）。
      await cleanupPtys();
    } finally {
      // 例外でも pending のまま操作不能にせず、必ず終了まで進める。
      try { await draining; } catch (error) { log.error('room drain failed', error); }
      try { beforeExit(); } catch (error) { log.error('before exit failed', error); }
      try {
        app.relaunch();
      } catch (error) {
        // relaunch の失敗で exit を飛ばすと、終了ゲートだけが閉じたアプリが残る。
        log.error('app.relaunch() failed', error);
      }
      app.exit(0);
    }
    return true;
  };
}

module.exports = { createRestartApplication };
