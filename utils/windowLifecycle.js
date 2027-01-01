'use strict';

// ウィンドウを閉じても作業ペインを動かし続け、作り直したウィンドウへつなぎ直すための判断（issue #649）。
// main.js は Electron に依存して単体テストできないため、判断だけをここへ切り出している。

const TEXT_LIMIT = 4096;
const TEXT_KEYS = ['taskTitle', 'apiTitle', 'apiUrl', 'apiPrUrl', 'apiPaneNote'];
const BOOLEAN_KEYS = ['apiPrMerged', 'apiWaitingMerge', 'externalWaiting', 'suppressWaiting', 'createdByAutomation'];

/**
 * ウィンドウが実際に閉じ終わったときにアプリ内ブラウザを破棄する。
 * @param {object} win Electron のウィンドウ
 * @param {object} browser このウィンドウ用のアプリ内ブラウザ
 */
function destroyInternalBrowserOnWindowClosed(win, browser) {
  // close は組み込み先が後からキャンセルできるため、closed を待つ（issue #686）。
  win.once('closed', () => browser.destroy());
}

/**
 * ⌘ + W（ウィンドウを閉じるショートカット）の押下かを判定する。
 * macOS 以外の Ctrl + W は、ターミナルの「直前の単語を消す」入力と重なるため対象にしない。
 *
 * @param {object} input Electron の before-input-event が渡す入力（type・key・meta・control・alt・shift）
 * @param {string} [platform] process.platform と同じ形式の OS 名
 * @returns {boolean} ⌘ + W の keyDown なら true
 */
function isCloseShortcut(input, platform = process.platform) {
  if (platform !== 'darwin' || !input || input.type !== 'keyDown') return false;
  if (typeof input.key !== 'string' || input.key.toLowerCase() !== 'w') return false;
  return input.meta === true && !input.control && !input.alt && !input.shift;
}

/**
 * 画面が保存した並び（terminal:save-layout）と、main で生きているペインから、
 * 作り直したウィンドウへ戻すペインの一覧と並びを組み立てる。
 * 記録に無い生存ペインは既定名で末尾へ足し、終了したペインの記録は捨てる。
 *
 * @param {object} params
 * @param {string[]} params.liveIds main で生きているペインの番号（termId）
 * @param {object|null} params.layout 画面が最後に保存した並び（{ order, stashOrder, focusedPaneId, panes }）
 * @param {string} params.defaultCwd 記録に作業フォルダが無いときに使うフォルダ
 * @returns {{ panes: object[], order: string[], stashOrder: string[], focusedPaneId: string|null }}
 */
function planLivePaneReattach({ liveIds, layout, defaultCwd }) {
  const live = new Set((Array.isArray(liveIds) ? liveIds : []).map(String).filter(id => /^\d+$/.test(id)));
  const savedPanes = Array.isArray(layout?.panes) ? layout.panes : [];
  const panes = [];
  const usedTermIds = new Set();
  const usedPaneIds = new Set();

  // 記録にある生存ペインは、画面の名前・エンジン・PR ボタンの状態ごと戻す。
  for (const saved of savedPanes) {
    if (!saved || typeof saved !== 'object') continue;
    const id = String(saved.termId);
    if (!live.has(id) || usedTermIds.has(id)) continue;
    if (typeof saved.paneId !== 'string' || !/^pane-\d+$/.test(saved.paneId) || usedPaneIds.has(saved.paneId)) continue;
    usedTermIds.add(id);
    usedPaneIds.add(saved.paneId);
    panes.push(normalizePane(saved, id, saved.paneId, defaultCwd));
  }

  // 記録より後に増えたペインは、重ならない名前を付けて末尾へ戻す。
  let nextPaneNumber = Math.max(0, ...[...usedPaneIds].map(paneId => Number(paneId.slice(5)))) + 1;
  for (const id of live) {
    if (usedTermIds.has(id)) continue;
    let paneId = `pane-${id}`;
    while (usedPaneIds.has(paneId)) paneId = `pane-${nextPaneNumber++}`;
    usedTermIds.add(id);
    usedPaneIds.add(paneId);
    panes.push(normalizePane({}, id, paneId, defaultCwd));
  }

  const selectOrder = values => (Array.isArray(values) ? values : []).filter((paneId, index, list) =>
    usedPaneIds.has(paneId) && list.indexOf(paneId) === index);
  const stashOrder = selectOrder(layout?.stashOrder);
  const order = selectOrder(layout?.order).filter(paneId => !stashOrder.includes(paneId));
  // 並びの記録に無いペインは、画面に見えるよう末尾へ置く。
  for (const pane of panes) {
    if (!order.includes(pane.paneId) && !stashOrder.includes(pane.paneId)) order.push(pane.paneId);
  }
  const focusedPaneId = usedPaneIds.has(layout?.focusedPaneId) ? layout.focusedPaneId : null;
  return { panes, order, stashOrder, focusedPaneId };
}

function normalizePane(saved, id, paneId, defaultCwd) {
  const pane = {
    id, paneId,
    cwd: typeof saved.cwd === 'string' && saved.cwd ? saved.cwd.slice(0, TEXT_LIMIT) : defaultCwd,
    engine: saved.engine === 'codex' ? 'codex' : 'claude',
  };
  for (const key of TEXT_KEYS) if (typeof saved[key] === 'string') pane[key] = saved[key].slice(0, TEXT_LIMIT);
  for (const key of BOOLEAN_KEYS) if (typeof saved[key] === 'boolean') pane[key] = saved[key];
  // 閉じる保護（POST /api/set-lock）は画面と同じ形にそろえる。
  if (Object.hasOwn(saved, 'lock')) pane.lock = saved.lock && typeof saved.lock.close === 'boolean' ? { close: saved.lock.close } : null;
  return pane;
}

/**
 * ウィンドウが無い間に届いた POST /api/set-title を、画面の並びの記録へ反映した新しい記録を返す。
 * 画面（renderer/app.js の terminal:title）と同じく、型の合わない項目は今の値を保つ。
 *
 * @param {object|null} layout 画面が最後に保存した並び
 * @param {string} termId 対象のペイン番号
 * @param {object} update { title, url, prUrl, prMerged, waitingMerge, paneNoteUpdate }
 * @param {Function} resolvePaneNote renderer/statusPresentation.js の resolvePaneNote
 * @returns {object|null} 反映後の記録（対象のペインが無ければ元の記録）
 */
function applyTitleUpdateToLayout(layout, termId, update, resolvePaneNote) {
  return updateLayoutPane(layout, termId, pane => {
    const title = typeof update.title === 'string' ? update.title : '';
    const next = { ...pane, apiPaneNote: resolvePaneNote(pane.apiPaneNote, update.paneNoteUpdate, pane.apiTitle, title), apiTitle: title };
    if (typeof update.url === 'string') next.apiUrl = update.url;
    if (typeof update.prUrl === 'string') next.apiPrUrl = update.prUrl;
    if (typeof update.prMerged === 'boolean') next.apiPrMerged = update.prMerged;
    if (typeof update.waitingMerge === 'boolean') next.apiWaitingMerge = update.waitingMerge;
    return next;
  });
}

/**
 * ウィンドウが無い間に AI エンジンを入れ替えたペインの記録を、新しいエンジンに書き換えた記録を返す。
 *
 * @param {object|null} layout 画面が最後に保存した並び
 * @param {string} termId 対象のペイン番号
 * @param {string} engine 入れ替えたエンジン名
 * @returns {object|null} 反映後の記録
 */
function applyEngineChangeToLayout(layout, termId, engine) {
  return updateLayoutPane(layout, termId, pane => ({ ...pane, engine }));
}

/**
 * ウィンドウが無い間に届いたペインの状態（閉じる保護・外部からの入力待ち）を、並びの記録へ反映した記録を返す。
 *
 * @param {object|null} layout 画面が最後に保存した並び
 * @param {string} termId 対象のペイン番号
 * @param {object} patch 上書きする項目（{ lock } や { externalWaiting }）
 * @returns {object|null} 反映後の記録
 */
function applyPaneStateToLayout(layout, termId, patch) {
  return updateLayoutPane(layout, termId, pane => ({ ...pane, ...patch }));
}

function updateLayoutPane(layout, termId, change) {
  if (!layout || !Array.isArray(layout.panes)) return layout;
  const id = String(termId);
  if (!layout.panes.some(pane => pane && String(pane.termId) === id)) return layout;
  return { ...layout, panes: layout.panes.map(pane => (pane && String(pane.termId) === id ? change(pane) : pane)) };
}

/**
 * 保持役を使わない（node-pty 直結の）ペインの出力を、ペインごとに上限つきで覚えておく。
 * ウィンドウを作り直したときは、覚えた出力を新しい画面へ流して表示を戻す。
 * 画面へ流し終えるまでは hold で新しい出力を画面へ送らせず、順番の入れ替わりを防ぐ。
 *
 * @param {object} [options]
 * @param {number} [options.maxChars] 1 ペインあたりに覚える文字数の上限
 * @returns {object} append / read / hold / isHeld / release / delete を持つ
 */
function createOutputReplayBuffer({ maxChars = 1_000_000 } = {}) {
  const buffers = new Map();
  const held = new Set();

  function append(id, data) {
    if (typeof data !== 'string' || !data) return;
    let entry = buffers.get(id);
    if (!entry) { entry = { chunks: [], length: 0 }; buffers.set(id, entry); }
    entry.chunks.push(data);
    entry.length += data.length;
    if (entry.length <= maxChars) return;
    // 古い出力から捨てる。途中で切った先頭は、制御文字の途中から始まらないよう次の改行まで落とす。
    while (entry.chunks.length > 1 && entry.length - entry.chunks[0].length >= maxChars) {
      entry.length -= entry.chunks.shift().length;
    }
    const excess = entry.length - maxChars;
    if (excess > 0) {
      let head = entry.chunks[0].slice(excess);
      const newline = head.indexOf('\n');
      if (newline >= 0) head = head.slice(newline + 1);
      entry.length += head.length - entry.chunks[0].length;
      entry.chunks[0] = head;
    }
  }

  return {
    append,
    read: id => (buffers.get(id)?.chunks.join('') ?? ''),
    hold: id => { held.add(id); },
    isHeld: id => held.has(id),
    release: id => { held.delete(id); },
    delete: id => { buffers.delete(id); held.delete(id); },
  };
}

/**
 * ウィンドウを閉じたときに、画面の準備完了を待っている復元をすべて終える（issue #649）。
 * 閉じた画面からは準備完了が届かないため、終えないと保持役のペインへの入力が保留されたままになる。
 * 保持役のペインは履歴を流さずに復元を終えて保留していた入力を送り、復元の目印を外す
 * （履歴の取得中の処理は目印が変わったことで結果を捨てる）。保持役を使わないペインは出力の保留を解く。
 * ペイン自体は管理対象に残す。次のウィンドウでは改めて復元を始める。
 *
 * @param {Map<string, object>} panes ペイン番号からペインへの Map
 * @param {object} outputReplay createOutputReplayBuffer の戻り値
 */
function releasePendingPaneRestores(panes, outputReplay) {
  for (const [id, pane] of panes) {
    if (!pane?.isTmuxPane) {
      outputReplay.release(id);
      continue;
    }
    if (pane.replay) {
      pane.endCapture(pane.replay);
      pane.finishReplay('', '');
    }
    cancelDeferredReplay(id, pane, outputReplay);
    pane.pendingReplay = null;
  }
}

/**
 * 開始を遅らせている復元を取り消し、画面への出力の保留を解く。
 *
 * @param {string} id ペイン番号
 * @param {object} pane 保持役のペイン
 * @param {object} outputReplay createOutputReplayBuffer の戻り値
 */
function cancelDeferredReplay(id, pane, outputReplay) {
  if (!pane.deferredReplay) return;
  pane.deferredReplay = null;
  outputReplay.release(id);
}

/**
 * 保持役のペインの復元を始める。
 * 復元中は書き込みが保留され、準備の合図も届かないため、起動の処理中は終わるまで開始を遅らせる（issue #843）。
 * 遅らせる間の出力は、あとで流す履歴に含まれるため、画面へ送らない。
 * すでに復元中のペインは遅らせず作り直し、保留した入力を引き継ぐ。
 *
 * @param {string} id ペイン番号
 * @param {object} pane 保持役のペイン
 * @param {object} context
 * @param {Map<string, object>} context.panes ペイン番号からペインへの Map
 * @param {object} context.outputReplay createOutputReplayBuffer の戻り値
 * @param {() => Promise<void>|null|undefined} context.whenLaunchDone 起動の処理中なら、終わると解決する Promise
 */
function startPaneReplay(id, pane, { panes, outputReplay, whenLaunchDone }) {
  const begin = () => {
    pane.beginReplay();
    // 履歴の取得待ちの途中でウィンドウを作り直しても、古い取得の完了で新しい復元を終わらせないよう、
    // 今回の復元の目印（replay そのもの）を持たせる。
    pane.pendingReplay = pane.replay;
  };
  const launching = !pane.replay && whenLaunchDone();
  if (!launching) {
    begin();
    return;
  }
  // 画面の準備完了が先に届いた場合は、呼び出し側が resume に取得の処理を預ける。
  const deferred = { resume: null };
  pane.deferredReplay = deferred;
  pane.pendingReplay = deferred;
  outputReplay.hold(id);
  const advance = () => {
    // 閉じた・描画を放棄した・ペインが終了した・作り直された復元は進めない。
    if (pane.deferredReplay !== deferred || panes.get(id) !== pane) return;
    const next = whenLaunchDone();
    if (next) {
      next.then(advance);
      return;
    }
    cancelDeferredReplay(id, pane, outputReplay);
    begin();
    deferred.resume?.();
  };
  launching.then(advance);
}

/**
 * 保持役のペインの復元が終わるのを待つ。
 *
 * @param {object} pane 保持役のペイン
 * @param {object} options
 * @param {number} options.timeoutMs 待つ上限
 * @param {() => boolean} options.isAlive ペインがまだ使えるか
 * @param {number} [options.pollMs] 確かめる間隔
 * @returns {Promise<boolean>} 復元が終われば true。上限を過ぎた・ペインが使えなくなった場合は false
 */
async function waitForPaneReplay(pane, { timeoutMs, isAlive, pollMs = 100, now = () => performance.now(), setTimer = setTimeout }) {
  const endsAt = now() + timeoutMs;
  while (isAlive() && pane.replay) {
    const remaining = endsAt - now();
    if (remaining <= 0) return false;
    await new Promise((resolve) => { setTimer(resolve, Math.min(pollMs, remaining)); });
  }
  // 最後の待ちの間に期限を過ぎて終わった復元は、成功にしない。
  return isAlive() && now() < endsAt;
}

module.exports = {
  destroyInternalBrowserOnWindowClosed,
  releasePendingPaneRestores,
  cancelDeferredReplay,
  startPaneReplay,
  waitForPaneReplay,
  isCloseShortcut,
  planLivePaneReattach,
  applyTitleUpdateToLayout,
  applyEngineChangeToLayout,
  applyPaneStateToLayout,
  createOutputReplayBuffer,
};
