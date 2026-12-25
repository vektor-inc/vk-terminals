// ─── Status derivation ───────────────────────────────────────────────────────
//
// Node（require）とブラウザ（<script>）の両方から使える UMD 形式（issue #268）。
// renderer は nodeIntegration 無効のため require が無く、index.html が <script> で読む。
// ※ 差分を追いやすいよう、factory の中身は元のインデントのままにしている。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKStatusState = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {

// 見守り専用。描き直しの出力を作業開始と取り違えない期間。
const RESIZE_REDRAW_WINDOW_MS = 1500;
function isResizeRedrawOnly({ now, resizeRedrawAt }) {
  return Number.isFinite(resizeRedrawAt) && resizeRedrawAt > 0
    && now >= resizeRedrawAt && now - resizeRedrawAt <= RESIZE_REDRAW_WINDOW_MS;
}

// deriveStatus: waiting / running / idle を純粋に判定する。
function deriveStatus({
  localWaiting,
  suppressWaiting,
  externalWaiting,
  now,
  lastOutputTime,
  lastInputTime,
  runningIdleTimeoutMs,
  runningInputGuardMs,
}) {
  if (!suppressWaiting && (localWaiting || externalWaiting)) return 'waiting';
  const recentOutput = now - (lastOutputTime || 0) <= runningIdleTimeoutMs;
  const recentInput = now - (lastInputTime || 0) <= runningInputGuardMs;
  return (recentOutput && !recentInput) ? 'running' : 'idle';
}

// 裏の作業は表示だけに加え、打鍵直後のガードで消さない。
function deriveDisplayStatus(options) {
  const status = deriveStatus(options);
  return status === 'waiting' ? status : options.backgroundWorkRunning === true ? 'running' : status;
}

// apiUrl があるペインを管理ペインとして扱う。表示・通知・ビープで同じ基準を使う。
function isManagedPaneState({ apiUrl } = {}) {
  return typeof apiUrl === 'string' && apiUrl !== '';
}

// apiUrl がある管理ペインは、外部権威または TUI 構造で確定できる待ちだけを表示する。
function deriveDisplayWaiting({ localWaiting, structuralWaiting, externalWaiting, apiUrl, suppressWaiting }) {
  if (suppressWaiting) return false;
  const managed = isManagedPaneState({ apiUrl });
  return !!externalWaiting || (managed ? !!structuralWaiting : !!localWaiting);
}

// 管理ペインは表示上の待ち、非管理ペインは従来のローカル待ちの立ち上がりで鳴らす。
function shouldBeepForPaneWaiting({ apiUrl, waitingBefore, waiting, displayWaitingBefore, displayWaiting, suppressWaiting }) {
  if (suppressWaiting) return false;
  const managed = isManagedPaneState({ apiUrl });
  return managed
    ? !displayWaitingBefore && !!displayWaiting
    : !waitingBefore && !!waiting;
}

// 通知の基準記録は指定中も更新し、解除自体を新しい待機と取り違えない。
function shouldNotifyPaneWaiting(current, previous) {
  return !current?.suppressWaiting && !previous?.suppressWaiting;
}

// 公開値だけを抑え、安全確認に使う元の待機情報は変更しない。
function publicPaneState(state) {
  if (!state?.suppressWaiting) return state;
  const status = deriveStatus({ ...state, suppressWaiting: true, now: Date.now(),
    runningIdleTimeoutMs: 1500, runningInputGuardMs: 200 });
  return { ...state, waiting: false, externalWaiting: false, structuralWaiting: false, displayWaiting: false,
    status: state.status === 'waiting' ? status : state.status,
    displayStatus: state.displayStatus === 'waiting' ? (state.backgroundWorkRunning ? 'running' : status) : state.displayStatus };
}
function publicPaneStates(states) {
  return Object.fromEntries(Object.entries(states).map(([id, state]) => [id, publicPaneState(state)]));
}

return {
  publicPaneStates,
  shouldNotifyPaneWaiting,
  RESIZE_REDRAW_WINDOW_MS,
  isResizeRedrawOnly,
  deriveStatus,
  deriveDisplayStatus,
  isManagedPaneState,
  deriveDisplayWaiting,
  shouldBeepForPaneWaiting,
};
});
