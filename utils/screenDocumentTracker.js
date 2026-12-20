'use strict';
// 画面（ウィンドウの主フレーム）の文書の状態。画面の要求に答えられるかと、文書の世代を持つ。
//   start  : 主フレームの文書の切り替えが始まった（did-start-navigation）。世代を進める。
//   commit : 切り替えが確定した（did-navigate）。新しい文書になり、その文書の準備完了はまだ。
//   ready  : 表示中の文書が準備完了を通知した（terminal:renderer-ready）。その文書に記録する。
//   stop   : 読み込みが止まった（did-stop-loading）。確定していない切り替えは取りやめになり、表示中の文書へ戻る。
//   reset  : ウィンドウの終了・描画プロセスの異常終了。文書が無くなる。世代を進める。
// 準備完了は「確定済みの文書ごと」に記録するため、取りやめのあとは、いま表示中の文書自身の値になる。
function createScreenDocumentTracker({ onAdvance = () => {} } = {}) {
  let generation = 0;
  let displayed = { ready: false }; // いま表示中（確定済み）の文書
  let pending = false; // 確定していない切り替えがある
  const advance = () => { generation += 1; onAdvance(generation); };
  return {
    generation: () => generation,
    /** 画面の要求に答えられるか。切り替えの途中は、確定するまで答えない。 */
    isReady: () => !pending && displayed.ready === true,
    start() { pending = true; advance(); },
    commit() { displayed = { ready: false }; pending = false; },
    ready() { displayed.ready = true; },
    stop() { pending = false; },
    reset() { displayed = { ready: false }; pending = false; advance(); },
  };
}

module.exports = { createScreenDocumentTracker };
