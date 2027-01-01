// ─── 依存の受け取り（issue #268） ─────────────────────────────────────────────
// BrowserWindow を nodeIntegration: false / contextIsolation: true にしたため、
// このファイルからは require が使えない。必要なものは 3 経路で受け取る。
//
//   1. IPC / shell / clipboard … preload の contextBridge（window.vkBridge）を
//      renderer/ipcClient.js が中継した VKIpc / VKShell / VKClipboard
//   2. xterm / addon-fit     … renderer/bootstrap.js が <script> で読み込んだ UMD の
//      グローバル（window.Terminal / window.FitAddon）
//   3. アプリ内の共有モジュール … index.html が <script> で読み込んだ UMD の
//      グローバル（window.VK*）
//
// このファイルに require を書き戻さないこと（書けば読み込み時点で必ず落ちる）。

// 1. preload 経由の API（実体は renderer/ipcClient.js）。
//    オブジェクト参照だけを持ち、メソッドは分割代入しない。e2e が
//    window.VKIpc.invoke を差し替えてモックするため、呼び出し時に引き直す必要がある。
const VKIpc = window.VKIpc;
const VKShell = window.VKShell;
const VKClipboard = window.VKClipboard;

// 2. xterm（bootstrap.js が app.js より先に読み込み済み）
const Terminal = window.Terminal;
const FitAddon = window.FitAddon.FitAddon;

// 3. アプリ内の共有モジュール（index.html の <script> 順で読み込み済み）
const { createDisplayScreen, stripAnsiForDisplay } = window.VKStripAnsi;
const { createCwdReportReader } = window.VKTerminalDisplay;
const { normalizeConfirmClose, shouldConfirmClose } = window.VKCloseConfirm;
// apiHost の即時案内（getApiHostAuthNotice）と utils/apiAuth.js の認証要否判定
// （shouldRequireAuth）が同じループバック定義を参照するための共有モジュール
// （issue #313 レビュー対応・PR #315 指摘。旧実装は '127.0.0.1' の完全一致だけを
// 見ており、::1 / ::ffff:127.0.0.1 で誤った警告を出していた）。
// isLoopbackDisplayValue は画面の即時案内専用（'localhost' も loopback 扱いにする）。
// 認証要否の実判定（shouldRequireAuth）に使う isLoopbackHost 自体には 'localhost' を
// 足していないので、ここでは案内専用の関数だけを使う（PR #315 安藤のレビュー指摘）。
const { isLoopbackDisplayValue } = window.VKLoopbackHost;
const { isSafeHttpUrl, isUnencryptedPublicUrl, normalizeOptionalHttpUrl, resolveBrowserAddress } = window.VKUrlSafety;
// ペイン内 URL の Cmd/Ctrl+クリック対応（issue #349）。折り返し行をまたぐ URL の検出・
// バッファ位置への変換は renderer/terminalLinkProvider.js（xterm.js の
// registerLinkProvider を自前実装）が担う。詳しい採用理由は同ファイル冒頭のコメント参照。
const { createTerminalLinkProvider } = window.VKTerminalLinkProvider;
// ツールチップに表示する「解決後の遷移先ホスト」の取得に使う（安藤レビュー指摘・MEDIUM）。
const { getUrlHost } = window.VKUrlLinkify;
const {
  migrateLegacyState,
  readCollapsedSections,
  writeSectionCollapsed,
} = window.VKSidebarSectionState;
// 宣言的ウィジェット（tasks-widget.json）の契約・共有描画（#229 / vk-orchestrator#182）。
// タスクの語彙・色・遷移・確認文言は自前に持たず、orchestrator が書き出す宣言だけを描画する。
const widgetContract = window.VKWidgetContract;
const { createTaskWidgetView } = window.VKWidgetView;
const {
  computeTaskSectionVisibility,
} = window.VKTaskSectionVisibility;
// エージェントルーム（issue #58）。サブエージェントの稼働状況をドット絵キャラで可視化する。
const { AGENT_ORDER, buildScene, resolveAgentStatesFromOutput } = window.VKAgentRoom;
const {
  containsIgnoringWhitespace,
  detectBackgroundAgents,
  extractScreenLines,
  findManagedStructuralWaitingMatch,
  findWaitingMatch,
  isOutputQuiescent,
  isWaitingCwdExcluded,
  nextLinesBeforeInput,
  nextWaitingOnset,
  nextWaitingState,
  normalizeWaitingExcludeCwdPatterns,
  selectReportedScreen,
  selectWaitingBuffer,
  selectPaneWaitingBuffer,
  shouldBeepForWaiting,
  stripVolatileForKey,
  waitingCheckDelayMs,
  SCREEN_ERASE_TAIL_CHARS,
} = window.VKWaitingState;
const { isResizeRedrawOnly, deriveDisplayWaiting, deriveStatus, deriveDisplayStatus, shouldBeepForPaneWaiting } = window.VKStatusState;
const { getStatusPresentation, resolvePaneNote, BACKGROUND_WORK_REASON, getCloseConfirmation } = window.VKStatusPresentation;
const { getApiServerStatusPresentation } = window.VKApiServerStatus;
const { getPrBadgePresentation } = window.VKPrBadge;
// タイトル行を前回と同じ値で作り直さないための判定（issue #614）。前回値は要素ごとに持つ。
const taskTitleRenderTracker = window.VKTaskTitleRenderState.createTaskTitleRenderTracker();
const { getPaneIdBadgeLabel } = window.VKPaneIdBadge;
const { panesToStash, panesToRestore, shouldOpenSidebarForPane, orderBeforeFocusMode } = window.VKPaneFocusMode;
const { createWideState, planWideRestore, layoutBeforeWide, forgetWidePane } = window.VKInternalBrowserWideMode;
const ResidentPaneView = window.VKResidentPaneView;
const ResidentHandoff = window.VKResidentHandoff;
const residentHandoff = ResidentHandoff.create(); // 表示操作の世代を持ち、終了後の復旧で引き継ぐか決める
// Enter / Space / Escape の押しっぱなしを、押し始めた場所と別の場所へ届けない。他の keydown の capture より前に登録する（Escape・フォーカストラップ・下の表示操作の記録は、遮った繰り返しを受けない）。
window.VKHeldKeyGuard.installHeldKeyGuard(document, window);
// 利用者が通常ペインのクリック・キー入力・格納一覧からの復帰・新規ペインの操作などを始めたら、表示を選び直したものとして記録する。
// 個別の入口へ足すと漏れるため、実際の利用者の操作（isTrusted）を文書全体で1か所に集めて受ける。内部の自動フォーカス・並びの復元は対象外。
for (const type of ['pointerdown', 'keydown', 'click']) {
  document.addEventListener(type, event => { if (event.isTrusted) residentHandoff.noteDisplayChoice(); }, true);
}
const { createResidentSidebar } = window.VKResidentSidebar;
const { resolveQueueIssuesListUrl } = window.VKTaskQueueLink;
const { isPatternValid } = window.VKSettingsValidation;
const { comboOptions, comboDisplayValue, comboStoredValue } = window.VKSettingsComboField;
const { isFieldVisible, isFieldDisabled } = window.VKSettingsVisibility;
const { linesFieldDisplayText } = window.VKSettingsLinesField;
const { createAutoCloseController } = window.VKAutoClose;
const { createSingleOpenGuard } = window.VKSettingsModalGuard;
const { createEscapeLayerStack } = window.VKEscapeLayer;
const { createFocusTrapStack } = window.VKFocusTrap;
const {
  dedupeSettingsFieldsByKey,
  deriveSettingsTargetPathsForGroups,
  groupSettingsGroupsByTab,
  normalizeSettingsTabs,
} = window.VKSettingsTabs;
const { getSettingsVersionLabel } = window.VKSettingsVersionLabel;

// モーダル類の Escape は、最後に開いたものだけへ渡す（issue #284）。
const escapeLayers = createEscapeLayerStack(document);
// モーダル類の Tab は最前面のモーダルと汎用トーストで循環し、背後は inert で止める。
// これで escapeLayers が前提とする「後から開いたものが最前面」を崩す経路のうち、
// 「確認ダイアログを開いたまま Tab で ⚙ へ抜けて設定パネルを開く」は消える。
// ただし openSettingsModal() は settings:describe の応答を待つため、⚙ を押してから
// パネルが生成されるまでの数 ms はまだ何も inert ではない。この隙間にペインの ✕ を
// 押せれば逆転しうる（手動では踏めず、二重オープンも各ガードで防がれているため未対応）。
const focusTraps = createFocusTrapStack(document, count => {
  // モーダルを出すときは、レイアウト切り替えの遷移を打ち切ってから重ねる（issue #629）。
  if (count > 0) cancelLayoutTransition();
  VKIpc.send('internal-browser:modal-count', count);
  // 開閉後の DOM に合わせて、ブラウザを閉じている場合も通知層の制限を更新する。
  requestAnimationFrame(() => {
    syncInternalBrowserLayout();
    if (count !== 0 || document.querySelector('.settings-overlay, .confirm-overlay')) return;
    // モーダル中は通知層のスクロール位置が失われるため、最後に更新された通知へ戻す。
    internalBrowserDownloadNotices.get(latestInternalBrowserDownloadKey)?.scrollIntoView({ block: 'nearest' });
  });
});

// ページ本体は main の WebContentsView。こちらは枠と操作列だけを描く。
const INTERNAL_BROWSER_HOME_KEY = 'internalBrowserHomeUrl';
const internalBrowserSidebar = document.createElement('aside');
internalBrowserSidebar.id = 'internal-browser-sidebar';
internalBrowserSidebar.className = 'internal-browser-sidebar';
internalBrowserSidebar.setAttribute('aria-label', 'アプリ内ブラウザ');
internalBrowserSidebar.innerHTML = `<div class="internal-browser-resizer" role="separator" tabindex="0" aria-label="アプリ内ブラウザの幅を変更" aria-orientation="vertical" aria-valuemin="360" aria-valuemax="720" aria-valuenow="480"></div><div class="internal-browser-tabbar"><div class="internal-browser-tablist" role="tablist" aria-label="アプリ内ブラウザのタブ"></div><button type="button" class="internal-browser-tab-new" data-action="tab-new" title="新しいタブ" aria-label="新しいタブ"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#plus"></use></svg></button><button type="button" class="internal-browser-menu-button" data-action="menu" title="アプリ内ブラウザのメニュー" aria-label="アプリ内ブラウザのメニュー" aria-haspopup="menu"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#ellipsis"></use></svg></button></div><p class="internal-browser-tab-status" role="status" aria-live="polite"></p><div class="internal-browser-toolbar"><button type="button" data-action="back" title="戻る" aria-label="戻る"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#arrow-left"></use></svg></button><button type="button" data-action="forward" title="進む" aria-label="進む"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#arrow-right"></use></svg></button><button type="button" data-action="reload" title="再読み込み" aria-label="再読み込み"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#rotate-cw"></use></svg></button><button type="button" data-action="home" title="ホーム" aria-label="ホーム"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#house"></use></svg></button><input type="text" class="internal-browser-url" aria-label="URL または検索語を入力" placeholder="URL または検索語" autocomplete="off" spellcheck="false"><button type="button" class="internal-browser-wide-toggle" data-action="wide" title="ブラウザを広く表示" aria-label="ブラウザを広く表示"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#maximize"></use></svg></button><button type="button" data-action="external" title="外部ブラウザで開く" aria-label="外部ブラウザで開く"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#external-link"></use></svg></button><button type="button" data-action="close" title="アプリ内ブラウザを閉じる" aria-label="アプリ内ブラウザを閉じる"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#x"></use></svg></button></div><p id="internal-browser-address-error" class="internal-browser-address-error" role="alert" hidden></p><p class="internal-browser-external-target" hidden></p><div class="internal-browser-progress" hidden></div><p class="internal-browser-navigation-status" role="status" aria-live="polite"></p>
  <div class="internal-browser-home-notice">
    <p role="status" aria-live="polite"></p>
    <p class="internal-browser-home-error" role="alert" aria-live="assertive"></p>
    <div class="internal-browser-notice-actions" hidden>
      <button type="button" data-action="home-settings">ホームページ URL を設定</button>
      <button type="button" data-action="dismiss-home-notice">案内を閉じる</button>
    </div>
  </div>
  <div class="internal-browser-tab-limit" hidden>
    <p>タブは 10 個まで開けます。使わないタブを閉じてから、もう一度開いてください。</p>
    <div class="internal-browser-notice-actions">
      <button type="button" data-action="tab-limit-external">外部ブラウザで開く</button>
      <button type="button" data-action="dismiss-tab-limit">案内を閉じる</button>
    </div>
  </div>
  <div class="internal-browser-empty" hidden>
    <p>上の入力欄に URL または検索語を入力して Enter を押すと、ここに表示されます。</p>
    <div class="internal-browser-notice-actions" hidden>
      <button type="button" data-action="home">ホームを開く</button>
    </div>
  </div>
  <div class="internal-browser-notice" role="status" hidden></div><div class="internal-browser-error" role="status" hidden><p class="internal-browser-error-message">ページを表示できませんでした</p><button type="button" data-action="reload">再読み込み</button><button type="button" data-action="external">外部ブラウザで開く</button></div><div class="internal-browser-page"></div>`;
let internalBrowserOpen = false;
let internalBrowserHomeRequestGeneration = 0;
// 広く表示中だけ値を持つ（createWideState の戻り値）。
let internalBrowserWide = null;
let internalBrowserUrl = '';
let internalBrowserPendingUrl = '';
let internalBrowserAddressHasDraft = false;
let internalBrowserFailedUrl = '';
let preferredInternalBrowserWidth = Number(localStorage.getItem('vk-terminals.internalBrowserWidth'));
let displayedInternalBrowserWidth = 0;
let previousInternalBrowserLayout = null;
let internalBrowserOverlayFocusOrigin = null;
// 常駐エージェントのグループ（createResidentAgentsGroup で作る）。レイアウトの同期など、作る前から呼ばれうる関数が参照するため、先頭で宣言する。
let residentSidebar = null;
let residentRoomView = null;
let residentRoomCaller = null;
// 相談ルームの列。開いた順・広く表示・幅は列が持つ。
let residentRoomColumn = null;
// 表示中のスレッドの作業ペイン（key）。左サイドバーに重ねて出さない。
let roomThreadWorkKeys = new Set();
// 幅が足りず左サイドバーを閉じたか・利用者が開いて残しているか。
let roomSidebarFolded = false;
let roomSidebarPinned = false;
// 列の出し分けで隠しているもの。
let roomBrowserHidden = false;
let roomPaneHidden = false;
let internalBrowserHasPage = false;
let internalBrowserChoice = null;
let unregisterInternalBrowserEscape = null;
// ページ未表示でもホームへの移動・広く表示・閉じる操作は使える。
for (const button of internalBrowserSidebar.querySelectorAll('.internal-browser-toolbar button:not([data-action="close"]):not([data-action="wide"]):not([data-action="home"])')) button.disabled = true;

// ─── レイアウト切り替えのアニメーション（issue #629）─────────────────────────
// 利用者の操作による「ペインの広く表示」「アプリ内ブラウザの開閉」「ブラウザの広く表示」だけを
// View Transitions API で動かす。自動処理・API による配置変化は呼び出し元で即時のまま切り替える。
// 動かし方は renderer/style.css の「レイアウト切り替えのアニメーション」節に置く。
let layoutTransition = null; // 進行中の遷移 { transition, runUpdate }
let layoutTransitionFitPending = false;
const LAYOUT_TRANSITION_PANE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

// 遷移の前後で同じ要素を対応づける名前を付ける。render() はペインを作り直すため、
// 切り替え後の DOM にも付け直す。
function applyLayoutTransitionNames() {
  const root = document.getElementById('root');
  if (!root) return;
  const name = (element, value, className) => {
    element.style.setProperty('view-transition-name', value);
    element.style.setProperty('view-transition-class', className);
  };
  for (const pane of root.querySelectorAll('.pane[data-id]')) {
    if (LAYOUT_TRANSITION_PANE_ID_PATTERN.test(pane.dataset.id)) name(pane, `vktm-pane-${pane.dataset.id}`, 'vktm-pane');
  }
  const sidebar = root.querySelector('#sidebar');
  if (sidebar) name(sidebar, 'vktm-sidebar', 'vktm-sidebar');
  name(internalBrowserSidebar, 'vktm-internal-browser', 'vktm-internal-browser');
}

function clearLayoutTransitionNames() {
  for (const element of document.querySelectorAll('#root .pane[data-id], #sidebar, #internal-browser-sidebar')) {
    element.style.removeProperty('view-transition-name');
    element.style.removeProperty('view-transition-class');
  }
  document.getElementById('vktm-layout-transition-images')?.remove();
}

// 名前を付けた要素の大きさ（表示されているものだけ）を名前ごとに測る。
function measureLayoutTransitionNames() {
  const sizes = new Map();
  for (const element of document.querySelectorAll('#root .pane[data-id], #sidebar, #internal-browser-sidebar')) {
    const name = element.style.getPropertyValue('view-transition-name');
    if (!name || element.getClientRects().length === 0) continue;
    const rect = element.getBoundingClientRect();
    sizes.set(name, rect.width * rect.height);
  }
  return sizes;
}

// 切り替えの前後どちらにもある要素は、既定のクロスフェードだと前後の姿が二重に写り、
// 小さいほうの姿が覆わない部分が薄く透ける。大きいほうの姿だけを不透明で出し、枠の伸縮で見せる。
// 広がる要素は切り替え後、縮む要素は切り替え前の姿になる。片方にしか無い要素（現れる・消える）は対象外。
function applyLayoutTransitionImageChoice(sizesBefore) {
  const rules = [];
  for (const [name, after] of measureLayoutTransitionNames()) {
    if (!sizesBefore.has(name)) continue;
    const [shown, hidden] = after >= sizesBefore.get(name) ? ['new', 'old'] : ['old', 'new'];
    rules.push(`::view-transition-${shown}(${name}) { animation-name: none; opacity: 1; }`);
    rules.push(`::view-transition-${hidden}(${name}) { animation-name: none; opacity: 0; }`);
  }
  let style = document.getElementById('vktm-layout-transition-images');
  if (!style) {
    style = document.createElement('style');
    style.id = 'vktm-layout-transition-images';
    document.head.appendChild(style);
  }
  style.textContent = rules.join('\n');
}

// 遷移を片付け、ページ表示を最終の位置で出し直し、止めていた再フィットを 1 回だけ行う。
function endLayoutTransition(record) {
  if (layoutTransition !== record) return;
  layoutTransition = null;
  document.documentElement.classList.remove('vktm-layout-transition', 'vktm-layout-transition-exit');
  clearLayoutTransitionNames();
  syncInternalBrowserLayout();
  if (layoutTransitionFitPending) {
    layoutTransitionFitPending = false;
    fitAll();
  }
}

// まだ反映していない遷移の状態変更があれば、いま反映する（遷移そのものは止めない）。
// ペインの並びを変える処理の入口で呼び、保留中の状態変更が後から走って新しい操作を巻き戻さないようにする。
// 状態変更の中から呼ばれた場合は反映済みの扱いになり、何もしない。
function flushPendingLayoutUpdate() {
  layoutTransition?.runUpdate();
}

// 進行中の遷移を打ち切り、まだ反映していない状態変更があれば先に反映する。
// startViewTransition の更新処理は非同期に呼ばれるため、ここで同期的に済ませて順序を守る。
function cancelLayoutTransition() {
  const record = layoutTransition;
  if (!record) return;
  record.runUpdate();
  try { record.transition.skipTransition(); } catch {}
  endLayoutTransition(record);
}

// 状態変更（update）をアニメーション付きで反映する。direction は広げる・開くが 'enter'、
// 解除・閉じるが 'exit'。使えない環境・視差効果を減らす設定・遷移中の次の操作では即時に切り替える。
function animateLayoutChange(update, { direction = 'enter', shouldAnimate = () => true } = {}) {
  if (layoutTransition) {
    // 最後の操作を優先し、前の遷移を打ち切ってから即時に切り替える。
    cancelLayoutTransition();
    update();
    return;
  }
  if (typeof document.startViewTransition !== 'function' || isReducedMotion() || !shouldAnimate()) {
    update();
    return;
  }
  let updated = false;
  let sizesBefore = new Map();
  const runUpdate = () => {
    if (updated) return;
    updated = true;
    update();
    applyLayoutTransitionNames();
    applyLayoutTransitionImageChoice(sizesBefore);
  };
  const html = document.documentElement;
  html.classList.add('vktm-layout-transition');
  html.classList.toggle('vktm-layout-transition-exit', direction === 'exit');
  // ページ表示（WebContentsView）は DOM の上に重なって動きに追従しないため、遷移中は隠して背景色で代用する。
  VKIpc.send('internal-browser:visible', false);
  applyLayoutTransitionNames();
  sizesBefore = measureLayoutTransitionNames();
  const record = { transition: null, runUpdate };
  layoutTransition = record;
  try {
    record.transition = document.startViewTransition(runUpdate);
  } catch {
    // 遷移を始められなかったときは即時に反映し、付けた名前を外してページ表示と再フィットを戻す。
    try { runUpdate(); } finally { endLayoutTransition(record); }
    return;
  }
  // 打ち切り時に ready が reject されるため、未処理の reject として扱わせない。
  record.transition.ready.catch(() => {});
  record.transition.finished.then(() => endLayoutTransition(record), () => endLayoutTransition(record));
}

// 左サイドバーの inert は「閉じている、またはブラウザの全面表示で隠れている」の1か所で決める（モーダルの inert は body 直下の要素だけに付くため、これとは重ならない）。
// 閉じる瞬間にフォーカスが中にあれば、inert にする前に行き先へ移す（そのまま付けるとフォーカスが body へ落ちる）。行き先は、利用者がその場でサイドバーを閉じる操作（Esc・メニューボタン）をし、常駐ペインを表示中のときはそのペイン、それ以外（幅に合わせた自動の閉じ・HTTP API の格納など）はメニューボタン（自動で端末の入力欄へ移すと、次に押したキーが意図しない端末へ入るため）。
// 全面表示のときは、上の復帰先の保存と、全面表示のツールバーへのフォーカスが既に扱うので、ここでは移さない。
// 閉じるときのフォーカスの行き先は、ここで1回だけ決める。移した場合は印を残し、setSidebarOpen の focusAfterLayout（メニューボタンへ戻す動き）が重ねて動かさないようにする。
let sidebarFocusSettledOnClose = false;
// 今の開閉が、利用者がその場でサイドバーを閉じる・開く操作（setSidebarOpen の userInitiated）によるものか。
let sidebarToggledByUser = false;
// 今の開閉の、中にあったフォーカスの行き先を呼び出し元が決めるか（setSidebarOpen の focusDecidedByCaller。ペイン表示ボタンから常駐を表示するとき）。
// 決めるなら、ここでは動かさない（メニューボタンを経由して二度動かさない）。
let sidebarFocusDecidedByCaller = false;
function syncSidebarInert(aside, overlay) {
  const inert = overlay || !sidebarOpen;
  if (inert && !aside.inert && !overlay && aside.contains(document.activeElement) && sidebarFocusDecidedByCaller) {
    sidebarFocusSettledOnClose = true;
  } else if (inert && !aside.inert && !overlay && aside.contains(document.activeElement)) {
    const shown = paneFocusMode?.resident && !roomPaneHidden ? paneFocusMode.selectedId : null;
    if (shown && terminals[shown] && sidebarToggledByUser) focusPane(shown);
    else document.getElementById('menu-btn')?.focus();
    sidebarFocusSettledOnClose = true;
  }
  if (aside.inert !== inert) aside.inert = inert;
}

function syncInternalBrowserLayout() {
  const root = document.getElementById('root');
  if (!root) return;
  const { browserAvailableWidth, shouldFoldSetupPanel, clampBrowserWidth, browserWidthMax, shouldWrapToastPhrase, shouldSeparateSidebars, shouldOverlayBrowser, MIN_TERMINAL_WIDTH } = window.VKInternalBrowserLayout;
  const columns = gridDims().cols;
  const windowWidth = root.clientWidth;
  // 相談ルームを開いている間は、列の出し分けを syncRoomColumns が決める。
  const room = typeof syncRoomColumns === 'function' ? syncRoomColumns(root) : null;
  if (room === 'relayout') return;
  const browserShown = internalBrowserOpen && (!room || room.browserShown);
  // 開き途中の実幅ではなく設定幅で判定し、左右の開閉が往復しないようにする。
  if (!room && internalBrowserOpen && sidebarOpen && shouldSeparateSidebars(windowWidth, getSidebarWidth())) {
    const focusToggle = !!document.activeElement?.closest('#sidebar');
    setSidebarOpen(false, { focusFirst: false, focusToggle });
    return;
  }
  const leftSidebar = root.classList.contains('sidebar-open') ? document.getElementById('sidebar')?.getBoundingClientRect().width || 0 : 0;
  root.style.setProperty('--vktm-left-sidebar-width', `${leftSidebar}px`);
  // 広く表示ではグリッドとセットアップ状況パネルを隠すため、横並び要素の幅を測る前に反映する。
  const browserWide = room ? room.browserWide : internalBrowserOpen && !!internalBrowserWide;
  root.classList.toggle('internal-browser-wide', browserWide);
  // .grid.grid-empty などの display 指定に負けないよう、クラスではなく要素の style で隠す。
  // render() は毎回グリッドを作り直すため、ここで現在の子へ反映し直す。
  for (const child of root.children) {
    if (child === internalBrowserSidebar || child.id === 'sidebar') continue;
    if (browserWide && !room) { child.style.display = 'none'; child.dataset.wideHidden = 'true'; }
    else if (child.dataset?.wideHidden) { child.style.display = ''; delete child.dataset.wideHidden; }
  }
  syncInternalBrowserWideToggle(browserWide);
  const grid = root.querySelector('.grid, .resident-room');
  const gridStyle = grid ? getComputedStyle(grid) : null;
  const gridMinimumWidth = gridStyle ? Math.max(
    parseFloat(gridStyle.minWidth) || 0,
    (parseFloat(gridStyle.paddingLeft) || 0) + (parseFloat(gridStyle.paddingRight) || 0)
      + (parseFloat(gridStyle.borderLeftWidth) || 0) + (parseFloat(gridStyle.borderRightWidth) || 0),
  ) : 0;
  const setupPanelElement = root.querySelector('.setup-panel');
  const setupPanelMinimumWidth = setupPanel?.hasPanel()
    ? parseFloat(getComputedStyle(root).getPropertyValue('--vktm-setup-panel-min-width')) || 0 : 0;
  // 横並びの成立条件は必要な最小幅だけで決め、ブラウザの保存幅には左右されない。
  const sideBySideGridMinimumWidth = setupPanelMinimumWidth ? Math.max(320, gridMinimumWidth) : gridMinimumWidth;
  const panelMustFold = !!setupPanelMinimumWidth && shouldFoldSetupPanel(
    windowWidth, leftSidebar, sideBySideGridMinimumWidth, setupPanelMinimumWidth, columns, internalBrowserOpen,
  );
  if (setupPanel) setupPanel.setAvailableWidth(internalBrowserOpen
    ? (panelMustFold ? 0 : Math.max(1000, windowWidth)) : windowWidth);
  // 配置変更を要求した直後でも、切替後のグリッド最小幅でブラウザ幅を決める。
  const effectiveGridMinimumWidth = Math.max(MIN_TERMINAL_WIDTH, panelMustFold ? 12 : sideBySideGridMinimumWidth);
  // 帯と利用者が開いた重ね表示はグリッドと横並びにならない。
  const otherWidths = [...root.children]
    .filter(element => element !== internalBrowserSidebar && element.id !== 'sidebar' && !element.contains(grid))
    .filter(element => { const style = getComputedStyle(element); return style.display !== 'none' && style.position !== 'absolute'; })
    .map(element => element === setupPanelElement ? setupPanelMinimumWidth : element.getBoundingClientRect().width);
  const availableWidth = browserAvailableWidth(windowWidth, leftSidebar, otherWidths);
  const browserMustOverlay = !room && internalBrowserOpen && shouldOverlayBrowser(windowWidth);
  const browserWasOverlay = root.classList.contains('internal-browser-overlay');
  // 広く表示の幅は保存幅（preferredInternalBrowserWidth）と別に計算し、保存幅は上書きしない。
  const wideWidth = browserWide ? window.VKInternalBrowserLayout.wideBrowserWidth(availableWidth) : 0;
  const maxWidth = room ? room.browserMax : browserMustOverlay ? windowWidth
    : browserWide ? wideWidth : browserWidthMax(availableWidth, columns, windowWidth, effectiveGridMinimumWidth);
  displayedInternalBrowserWidth = room ? room.browserWidth : browserMustOverlay ? windowWidth
    : browserWide ? wideWidth
      : clampBrowserWidth(preferredInternalBrowserWidth || NaN, availableWidth, columns, windowWidth, effectiveGridMinimumWidth);
  // inert を付けるとブラウザが背後の activeElement を body へ移すため、
  // 全面表示へ入る前の復帰先は inert の適用より先に保存する。
  if (browserMustOverlay && !browserWasOverlay) {
    const active = document.activeElement;
    internalBrowserOverlayFocusOrigin = active && !internalBrowserSidebar.contains(active) ? active : null;
  }
  root.classList.toggle('internal-browser-overlay', browserMustOverlay);
  // 全面表示で常駐ペインが隠れる・見えるようになったことを、状態の変化の読み上げに伝える（見えるようになった瞬間は読まないため）。
  if (browserMustOverlay !== browserWasOverlay && typeof residentSidebar !== 'undefined') residentSidebar?.sync();
  // 全面表示で覆われたペインをキーボード操作からも除外する。render() が root の
  // 子を作り直した場合も、毎回現在の子へ inert を反映する。
  // 左サイドバーだけは、全面表示で覆われているとき、または閉じているときに inert にする（判定は syncSidebarInert の1か所）。
  // 閉じたサイドバーは画面外へ移すだけで、中のボタンへ Tab で入れてしまうため。
  for (const child of root.children) {
    if (child === internalBrowserSidebar) continue;
    if (child.id === 'sidebar') syncSidebarInert(child, browserMustOverlay);
    else child.inert = browserMustOverlay;
  }
  if (browserMustOverlay && !browserWasOverlay) {
    requestAnimationFrame(() => {
      if (root.classList.contains('internal-browser-overlay')) focusInternalBrowserToolbar();
    });
  } else if (!browserMustOverlay && browserWasOverlay) {
    const focusOrigin = internalBrowserOverlayFocusOrigin;
    internalBrowserOverlayFocusOrigin = null;
    requestAnimationFrame(() => {
      if (focusOrigin?.isConnected) focusOrigin.focus();
    });
  }
  // 全面表示と、左サイドバーを閉じた広く表示では、ブラウザの左にトーストの置き場所が無い。
  // トーストを通常の右下に出し、表示中だけページ領域の下端を詰める（issue #613）。
  const toastAtCorner = room ? room.browserAlone && leftSidebar === 0 : browserMustOverlay || (browserWide && leftSidebar === 0);
  root.classList.toggle('internal-browser-toast-corner', toastAtCorner);
  // 右下に出すときは画面全体の幅を使えるため、ブラウザ幅を差し引かない。
  root.classList.toggle('toast-phrase-wrap', shouldWrapToastPhrase(windowWidth, toastAtCorner ? 0 : displayedInternalBrowserWidth));
  internalBrowserSidebar.style.width = `${displayedInternalBrowserWidth}px`;
  const address = internalBrowserSidebar.querySelector('.internal-browser-url');
  address.placeholder = displayedInternalBrowserWidth < 280 ? 'URL' : displayedInternalBrowserWidth < 360 ? 'URL / 検索' : 'URL または検索語';
  document.body.style.setProperty('--vktm-internal-browser-width', `${displayedInternalBrowserWidth}px`);
  const resizer = internalBrowserSidebar.querySelector('.internal-browser-resizer');
  resizer.setAttribute('aria-valuemin', String(Math.min(360, maxWidth)));
  resizer.setAttribute('aria-valuemax', String(maxWidth));
  resizer.setAttribute('aria-valuenow', String(displayedInternalBrowserWidth));
  internalBrowserSidebar.hidden = !browserShown;
  // ブラウザだけが残る幅では、左右に分ける相手がいないため境界を隠す。
  resizer.hidden = !!room?.browserAlone;
  root.classList.toggle('internal-browser-open', browserShown);
  document.getElementById('internal-browser-toggle')?.setAttribute('aria-pressed', String(internalBrowserOpen));
  // トーストの位置は上のクラス・幅の反映後に決まるため、ページ領域を測る直前に空ける。
  const toastReserve = internalBrowserToastReserve(toastAtCorner, grid);
  internalBrowserSidebar.style.paddingBottom = `${browserShown ? toastReserve : 0}px`;
  root.style.setProperty('--vktm-empty-grid-notice-reserve', `${browserShown ? 0 : toastReserve}px`);
  const page = internalBrowserSidebar.querySelector('.internal-browser-page');
  if (page) {
    const rect = page.getBoundingClientRect();
    const zoom = window.VKWebFrame?.getZoomFactor?.() || 1;
    VKIpc.send('internal-browser:bounds', { x: rect.x * zoom, y: rect.y * zoom, width: rect.width * zoom, height: rect.height * zoom });
  }
  VKIpc.send('internal-browser:visible', browserShown && !document.body.classList.contains('resizing-internal-browser') && !layoutTransition);
  const layout = `${browserShown}:${browserWide}:${displayedInternalBrowserWidth}:${columns}:${leftSidebar}:${room?.layoutKey || ''}`;
  if (layout !== previousInternalBrowserLayout) {
    previousInternalBrowserLayout = layout;
    if (['resizing-internal-browser', 'resizing-sidebar', 'resizing-resident-room'].some(name => document.body.classList.contains(name))) debouncedFitAll();
    else requestAnimationFrame(fitAll);
  }
}

function setInternalBrowserOpen(value, { focus = internalBrowserHasPage ? 'preserve' : 'address' } = {}) {
  // 相談ルームの横では、開いたブラウザを最も新しい列にする。
  if (typeof residentRoomColumn !== 'undefined' && residentRoomColumn) {
    if (value) { residentRoomColumn.touch('browser'); roomSidebarPinned = false; }
    else residentRoomColumn.forget('browser');
  }
  // ブラウザを閉じるときは広く表示を解除し、格納したペインをグリッドへ戻す。
  if (!value && typeof browserFindStates !== 'undefined') {
    for (const state of browserFindStates.values()) state.open = false;
    closeBrowserFind(false);
  }
  if (!value && internalBrowserWide) exitInternalBrowserWide();
  if (internalBrowserOpen !== value) VKIpc.send('internal-browser:session-open', value);
  internalBrowserOpen = value;
  if (!value) {
    internalBrowserHomeRequestGeneration++;
    internalBrowserSidebar.querySelector('.internal-browser-home-error').textContent = '';
  }
  if (!value && internalBrowserSidebar.contains(document.activeElement)) document.getElementById('internal-browser-toggle')?.focus();
  if (!value) setInternalBrowserHomeNotice(false);
  syncInternalBrowserEmptyView();
  syncInternalBrowserLayout();
  // 空状態はレイアウト反映後に入力可能にする。再表示は操作元にフォーカスを残す。
  // 値や選択範囲には触れず、閉じている間の入力も保持する。
  if (value && focus === 'address') focusInternalBrowserToolbar();
}

// 相談ルームの列は一度だけ作り、render() をまたいで同じ要素を使い続ける。
function ensureRoomColumn() {
  if (!residentRoomColumn && residentRoomView && typeof VKResidentRoomColumn !== 'undefined') {
    residentRoomColumn = VKResidentRoomColumn.create({
      document, content: residentRoomView.element, switcher: document.getElementById('room-layout-switch'),
      storage: { getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) },
      onLayout: syncInternalBrowserLayout,
      onReturn: name => {
        if (name === 'room') residentRoomView.focus();
        else if (name === 'browser') focusInternalBrowserToolbar();
        else if (paneFocusMode?.selectedId) focusPane(paneFocusMode.selectedId);
      },
    });
  }
  return residentRoomColumn;
}

// 配置で隠したブラウザのページは、再表示まで新規の保存要求を受け付けない。
function setRoomBrowserHidden(hidden) {
  if (!internalBrowserOpen) { roomBrowserHidden = false; return; }
  if (roomBrowserHidden === hidden) return;
  roomBrowserHidden = hidden;
  VKIpc.send('internal-browser:session-open', hidden ? 'hidden' : true);
}

// 相談ルームや会話の横のペインを出し、呼び出し元がこの後フォーカスの行き先を決める間は true。
// 幅のために左サイドバーを閉じても、中にあったフォーカスをメニューボタンへ寄り道させない。
let roomCallerDecidesFocus = false;

// 相談ルームの列の出し分けを反映する。閉じているときは null、左サイドバーの開閉で配置し直したときは 'relayout'。
function syncRoomColumns(root) {
  const column = residentRoomColumn;
  if (!column) return null;
  if (paneFocusMode?.room !== true) {
    column.apply(null);
    setRoomBrowserHidden(false);
    roomPaneHidden = false;
    // 幅のために閉じた左サイドバーは、相談ルームをしまったら戻す。
    if (roomSidebarFolded) {
      roomSidebarFolded = false;
      const { shouldSeparateSidebars } = window.VKInternalBrowserLayout;
      if (!sidebarOpen && !(internalBrowserOpen && shouldSeparateSidebars(root.clientWidth, getSidebarWidth()))) {
        setSidebarOpen(true, { focusFirst: false });
        return 'relayout';
      }
    }
    return null;
  }
  const paneOpen = !!paneFocusMode.selectedId;
  const state = { rootWidth: root.clientWidth, paneOpen, browserOpen: internalBrowserOpen, recency: column.recency, wide: column.wide };
  const fold = window.VKResidentRoomLayout.shouldFoldSidebar({ ...state, sidebarWidth: getSidebarWidth() });
  if (sidebarOpen && fold && !roomSidebarPinned && !column.holdsSidebar) {
    roomSidebarFolded = true;
    setSidebarOpen(false, { focusFirst: false, focusToggle: !!document.activeElement?.closest('#sidebar'), focusDecidedByCaller: roomCallerDecidesFocus });
    return 'relayout';
  }
  if (!sidebarOpen && !fold && roomSidebarFolded) {
    roomSidebarFolded = false;
    setSidebarOpen(true, { focusFirst: false });
    return 'relayout';
  }
  const leftSidebar = root.classList.contains('sidebar-open') ? document.getElementById('sidebar')?.getBoundingClientRect().width || 0 : 0;
  const layout = window.VKResidentRoomLayout.computeRoomColumns({
    ...state, sidebarWidth: leftSidebar, preferredRoomWidth: column.preferredWidth, preferredBrowserWidth: preferredInternalBrowserWidth,
  });
  const { visible } = layout;
  const active = document.activeElement;
  const grid = root.querySelector('.grid');
  const hidesFocus = (!visible.room && column.element.contains(active)) || (!visible.pane && !!grid?.contains(active))
    || (!visible.browser && internalBrowserSidebar.contains(active));
  if (grid) grid.style.display = visible.pane ? '' : 'none';
  const appeared = column.apply(layout);
  if (appeared) residentRoomView.restorePosition();
  residentRoomView.setWide({ wide: column.wide === 'room', disabled: column.wide !== 'room' && !visible.pane && !visible.browser });
  residentRoomView.setShownWorkPane(terminals[paneFocusMode.selectedId]?.workKey || null);
  setRoomBrowserHidden(!visible.browser);
  const paneHidden = paneOpen && !visible.pane;
  if (roomPaneHidden !== paneHidden) {
    roomPaneHidden = paneHidden;
    residentSidebar?.sync();
  }
  // 隠れた列にいたフォーカスは、戻るための操作へ移す。描画の後で別の場所へ移っていれば奪わない。
  if (hidesFocus) requestAnimationFrame(() => {
    if (document.activeElement === active || isFocusLost()) document.querySelector('.room-layout-switch-button')?.focus();
  });
  return {
    browserShown: visible.browser, browserWidth: layout.browserWidth, browserMax: layout.browserMax,
    browserAlone: visible.browser && !visible.room && !visible.pane, browserWide: column.wide === 'browser',
    layoutKey: `${visible.pane}:${visible.room}:${layout.roomWidth}`,
  };
}

// 表示しているタブが空の新規タブのときだけ入力の案内を出す。「ホームを開く」は、押したときに開くページが
// あるとき（ホームページ URL か GitHub のオーナーを設定しているとき）だけ出す。出すたびに設定を確かめ直す。
let internalBrowserEmptyHomeGeneration = 0;
function syncInternalBrowserEmptyView() {
  const empty = internalBrowserSidebar.querySelector('.internal-browser-empty');
  if (!internalBrowserOpen || internalBrowserHasPage || internalBrowserPendingUrl) {
    if (!empty.hidden) hideInternalBrowserContent(empty);
    return;
  }
  if (!empty.hidden) return;
  empty.hidden = false;
  const actions = empty.querySelector('.internal-browser-notice-actions');
  const generation = ++internalBrowserEmptyHomeGeneration;
  VKIpc.invoke('internal-browser:home-available').then(available => {
    if (generation !== internalBrowserEmptyHomeGeneration || actions.hidden === (available !== true)) return;
    if (available !== true && actions.contains(document.activeElement)) focusInternalBrowserToolbar();
    actions.hidden = available !== true;
    if (internalBrowserOpen) syncInternalBrowserLayout();
  }).catch(() => {});
}

// 広く表示ボタンのアイコン・文言を状態に合わせる。押下状態は文言で伝え、aria-pressed は付けない。
function syncInternalBrowserWideToggle(wide) {
  const button = internalBrowserSidebar.querySelector('.internal-browser-wide-toggle');
  const label = wide ? '元の表示に戻す' : 'ブラウザを広く表示';
  if (button.getAttribute('aria-label') === label) return;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.querySelector('use').setAttribute('href', `icons/ui.svg#${wide ? 'minimize' : 'maximize'}`);
}

// グリッドのペインを全部格納し、ブラウザをメインエリアの全幅で表示する（issue #613）。
function enterInternalBrowserWide() {
  if (internalBrowserWide || !internalBrowserOpen || !tree) return;
  residentHandoff.noteDisplayChoice();
  // 常駐の表示中は、先に常駐をしまって元の並びへ戻してから入る。
  // フォーカスの行き先は、呼び出し元（toggleInternalBrowserWide が広く表示のボタンへ最後に1回戻す）が決める。
  if (paneFocusMode?.resident) hideResidentPane({ focus: 'caller' });
  // ペインの広く表示が使われていれば、先に解除して格納前の並びへ戻す。
  // togglePaneFocusMode はペインへフォーカスを移すため、描画と移動を伴わない形で解除する。
  // 戻したペインは末尾に付くため、単独表示を始めたときの並びに組み直してから記録する。
  if (paneFocusMode) {
    const { originalOrder } = paneFocusMode;
    const restoreIds = panesToRestore(paneFocusMode.stashedIds, tree.stashOrder || [], terminals);
    paneFocusMode = null;
    for (const id of restoreIds) unstashPane(id, { renderNow: false });
    tree.order = orderBeforeFocusMode(originalOrder, tree.order);
  }
  internalBrowserWide = createWideState(tree.order, tree.colFr, tree.rowFr, focusedPaneId);
  for (const id of internalBrowserWide.originalOrder) stashPane(id, { renderNow: false });
  render();
}

// 広く表示を解除し、広く表示中に格納したペインを元の順でグリッドへ戻す。
function exitInternalBrowserWide({ focusPaneId = null } = {}) {
  const wide = internalBrowserWide;
  if (!wide) return;
  residentHandoff.noteDisplayChoice();
  const { restoreIds, sizing } = planWideRestore(wide, tree?.stashOrder || [], terminals);
  // 先に状態を消し、unstashPane から解除処理へ再び入らないようにする。
  internalBrowserWide = null;
  for (const id of restoreIds) unstashPane(id, { renderNow: false });
  if (sizing) { tree.colFr = sizing.colFr; tree.rowFr = sizing.rowFr; }
  const target = [focusPaneId, wide.focusedPaneId].find(id => id && tree.order.includes(id)) || tree.order[0] || null;
  if (target) focusedPaneId = target;
  render();
  requestAnimationFrame(() => {
    fitAll();
    if (focusPaneId && paneExists(focusPaneId)) focusPane(focusPaneId);
  });
}

function toggleInternalBrowserWide() {
  // 相談ルームの横では、ペインと相談ルームを一時的に隠すだけにする。
  if (residentRoomColumn && paneFocusMode?.room) {
    residentRoomColumn.toggleWide('browser');
    syncInternalBrowserLayout();
  } else if (internalBrowserWide) exitInternalBrowserWide();
  else enterInternalBrowserWide();
  // render() で操作列が付け直されてもボタンにフォーカスを残し、続けて戻せるようにする。
  internalBrowserSidebar.querySelector('.internal-browser-wide-toggle')?.focus();
}

function focusInternalBrowserToolbar() {
  const url = internalBrowserSidebar.querySelector('.internal-browser-url');
  const reload = internalBrowserSidebar.querySelector('.internal-browser-toolbar [data-action="reload"]');
  const focusable = element => element && !element.disabled && !element.hidden && !element.closest?.('[hidden]') && (!element.getClientRects || element.getClientRects().length > 0);
  if (focusable(url)) url.focus();
  else if (focusable(reload)) reload.focus();
  else {
    const toggle = document.querySelector('#internal-browser-toggle');
    if (focusable(toggle)) toggle.focus();
  }
}

function hideInternalBrowserContent(element) {
  if (element.contains(document.activeElement)) focusInternalBrowserToolbar();
  element.hidden = true;
}

function closeInternalBrowserChoice(focusTerminal = false) {
  if (!internalBrowserChoice) return;
  const { menu, origin } = internalBrowserChoice;
  unregisterInternalBrowserEscape?.();
  unregisterInternalBrowserEscape = null;
  menu.remove();
  internalBrowserChoice = null;
  if (!focusTerminal && origin?.isConnected) origin.focus();
  else terminals[focusedPaneId]?.term?.focus();
}

function showInternalBrowserChoice(url, event, origin) {
  if (!isSafeHttpUrl(url) || !window.VKInternalBrowserChoicePolicy.shouldShowBrowserChoice(event, lastClickWasDrag)) return;
  closeInternalBrowserChoice();
  hideTermLinkTooltip();
  const menu = document.createElement('div');
  menu.className = 'internal-browser-choice';
  menu.setAttribute('role', 'menu');
  const host = new URL(url).host;
  menu.setAttribute('aria-label', `${host} の開き先`);
  const heading = document.createElement('div');
  heading.className = 'internal-browser-choice-heading';
  heading.setAttribute('aria-hidden', 'true');
  heading.textContent = `${host} の開き先`;
  menu.appendChild(heading);
  for (const [target, label] of [['internal', 'アプリ内で開く'], ['external', '外部ブラウザで開く ↗']]) {
    const item = document.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.textContent = label;
    item.addEventListener('click', clickEvent => {
      if (clickEvent.detail > 1) return;
      closeInternalBrowserChoice();
      if (target === 'internal') {
        // リンクの開き先選択を閉じた際に復帰した操作元を維持する。閉じているときだけ開く動きを付ける。
        animateLayoutChange(() => setInternalBrowserOpen(true, { focus: 'preserve' }), { shouldAnimate: () => !internalBrowserOpen });
        // 同じページのタブがあれば切り替え、無ければ新しいタブに開く（issue #644）。上限のときは案内を出す。
        // 表示中のタブの案内・エラーとページの有無は、結果を待たずに書き換えない。切り替え（switched）・上限（limit）では
        // 表示中のタブのページが置き換わらないため。案内・エラーは、タブ一覧と状態の通知がタブごとに出し分ける。
        VKIpc.invoke('internal-browser:open-tab', url).then(result => {
          if (result?.result === 'limit') setInternalBrowserTabLimit(result.tabId, url);
          else if (result?.result === 'opened' && result.tabId === internalBrowserDisplayedTabId) {
            internalBrowserHasPage = true;
            syncInternalBrowserEmptyView();
          }
        }).catch(() => {});
      } else openExternalUrlSafe(url, origin ? undefined : { onSuccess: () => showTerminalLinkOpenedToast(url) });
    });
    menu.appendChild(item);
  }
  document.body.appendChild(menu);
  const boundary = internalBrowserOpen ? internalBrowserSidebar.getBoundingClientRect().left : window.innerWidth;
  const anchor = origin?.getBoundingClientRect();
  const x = anchor ? anchor.left : event?.clientX || 0;
  const y = anchor ? anchor.bottom : event?.clientY || 0;
  menu.style.left = `${Math.max(4, x + menu.offsetWidth + 6 <= boundary ? x + 6 : x - menu.offsetWidth - 6)}px`;
  menu.style.top = `${Math.max(38, y + menu.offsetHeight + 6 <= window.innerHeight ? y + 6 : y - menu.offsetHeight - 6)}px`;
  internalBrowserChoice = { menu, origin };
  unregisterInternalBrowserEscape = escapeLayers.register(() => closeInternalBrowserChoice());
  menu.querySelector('[role="menuitem"]').focus();
}

document.addEventListener('keydown', event => {
  if (!internalBrowserChoice) return;
  if (event.isComposing || ['Shift', 'Alt', 'Meta', 'Control'].includes(event.key)) return;
  const items = [...internalBrowserChoice.menu.querySelectorAll('[role="menuitem"]')];
  if (event.key === 'Tab') { event.preventDefault(); closeInternalBrowserChoice(); return; }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const next = (items.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  } else if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    items[event.key === 'Home' ? 0 : items.length - 1].focus();
  } else if (!['Enter', ' ', 'Home', 'End', 'Escape'].includes(event.key)) {
    event.preventDefault();
    closeInternalBrowserChoice(true);
  }
}, true);
document.addEventListener('pointerdown', event => { if (internalBrowserChoice && !internalBrowserChoice.menu.contains(event.target)) closeInternalBrowserChoice(); }, true);
document.addEventListener('wheel', event => { if (internalBrowserChoice && event.target.closest('.pane, .stash-item')) closeInternalBrowserChoice(); }, true);

internalBrowserSidebar.addEventListener('click', event => {
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action === 'close') {
    animateLayoutChange(() => { setInternalBrowserOpen(false); document.getElementById('internal-browser-toggle')?.focus(); }, { direction: 'exit' });
  }
  else if (action === 'wide') animateLayoutChange(toggleInternalBrowserWide, { direction: internalBrowserWide ? 'exit' : 'enter' });
  else if (action === 'home') {
    const requestGeneration = internalBrowserHomeRequestGeneration;
    const failureMessage = 'ホームページを開けませんでした。もう一度お試しください。';
    const showHomeFailure = () => {
      if (!internalBrowserOpen || requestGeneration !== internalBrowserHomeRequestGeneration) return;
      if (showGenericToast(failureMessage)) {
        internalBrowserSidebar.querySelector('.internal-browser-home-error').textContent = '';
        externalUrlToastEl.dataset.homeFailure = 'true';
      } else {
        internalBrowserSidebar.querySelector('.internal-browser-home-error').textContent = failureMessage;
      }
      if (internalBrowserOpen) syncInternalBrowserLayout();
    };
    VKIpc.invoke('internal-browser:action', action, internalBrowserDisplayedTabId).then(result => {
      if (requestGeneration !== internalBrowserHomeRequestGeneration) return;
      if (result === false) { showHomeFailure(); return; }
      if (internalBrowserOpen) setInternalBrowserHomeNotice(result === 'home-unset');
      internalBrowserSidebar.querySelector('.internal-browser-home-error').textContent = '';
      if (internalBrowserOpen) syncInternalBrowserLayout();
      if (externalUrlToastEl?.dataset.homeFailure === 'true' && !externalUrlToastEl.hidden) hideExternalUrlToast();
    }).catch(showHomeFailure);
  }
  else if (action === 'tab-new') openNewInternalBrowserTab();
  else if (action === 'menu') openInternalBrowserMenu(event.target.closest('[data-action]'));
  else if (action === 'tab-limit-external') {
    const url = getInternalBrowserTabRecord(internalBrowserDisplayedTabId).limitUrl;
    if (url) openExternalUrlSafe(url);
  }
  else if (action === 'dismiss-tab-limit') setInternalBrowserTabLimit(internalBrowserDisplayedTabId, '');
  else if (action === 'home-settings') openSettingsModal(null, INTERNAL_BROWSER_HOME_KEY);
  else if (action === 'dismiss-home-notice') setInternalBrowserHomeNotice(false);
  else if (action === 'external') {
    const url = event.target.closest('.internal-browser-error') ? internalBrowserFailedUrl : getInternalBrowserExternalTarget().url;
    if (url) {
      if (/^vk-terminals-help:\/\//i.test(url)) VKIpc.invoke('internal-browser:external', event.target.closest('.internal-browser-error') ? 'failed' : 'current', internalBrowserDisplayedTabId)
        .then((opened) => { if (!opened) showGenericToast('外部ブラウザで開けませんでした。もう一度お試しください。'); })
        .catch(() => showGenericToast('外部ブラウザで開けませんでした。もう一度お試しください。'));
      else openExternalUrlSafe(url);
    }
  }
  else if (action) VKIpc.invoke('internal-browser:action', action, internalBrowserDisplayedTabId).catch(() => {});
});

// 「⋯」のメニューは、ページの下に隠れないよう main が OS 標準のメニューで出す。
function openInternalBrowserMenu(button) {
  const rect = button.getBoundingClientRect();
  const zoom = window.VKWebFrame.getZoomFactor();
  VKIpc.invoke('internal-browser:menu', { x: rect.left * zoom, y: rect.bottom * zoom }).catch(() => {});
}
const openInternalBrowserClearData = window.VKInternalBrowserClearData.createClearDataDialog({
  document, focusTraps, escapeLayers,
  invoke: (...args) => VKIpc.invoke(...args),
  on: (channel, listener) => VKIpc.on(channel, listener),
  canRestoreFocus: element => canRestoreModalFocus(element),
});
const openInternalBrowserImport = window.VKInternalBrowserImport.createImportDialog({
  document, focusTraps, escapeLayers,
  invoke: (...args) => VKIpc.invoke(...args),
  // 取り込んだログイン状態で表示するため、同じページのタブがあっても読み込む。
  openUrl: url => VKIpc.invoke('internal-browser:open-tab', url, { reload: true }),
  maxTabs: () => internalBrowserMaxTabs,
  canRestoreFocus: element => canRestoreModalFocus(element),
});
VKIpc.on('internal-browser:menu-command', id => {
  const menuButton = internalBrowserSidebar.querySelector('.internal-browser-menu-button');
  if (id === 'clear-data') openInternalBrowserClearData(menuButton);
  else if (id === 'chrome-import') openInternalBrowserImport(menuButton);
});

function setInternalBrowserHomeNotice(visible) {
  const notice = internalBrowserSidebar.querySelector('.internal-browser-home-notice');
  const actions = notice.querySelector('.internal-browser-notice-actions');
  if (actions.hidden === !visible) return;
  if (!visible && notice.contains(document.activeElement)) {
    internalBrowserSidebar.querySelector('[data-action="home"]').focus();
  }
  actions.hidden = !visible;
  // ライブリージョンは常駐させ、案内文だけを読み上げる。
  notice.querySelector('[role="status"]').textContent = visible ? 'ホームページが設定されていません。' : '';
  if (internalBrowserOpen) syncInternalBrowserLayout();
}

// 未送信の文字列はページの状態通知で上書きしない。
const internalBrowserAddress = internalBrowserSidebar.querySelector('.internal-browser-url');
const internalBrowserAddressError = internalBrowserSidebar.querySelector('.internal-browser-address-error');
let internalBrowserNavigationActive = false;
let internalBrowserNextRequestId = 0;
let internalBrowserOperationId = 0;
let internalBrowserFinishedOperationId = 0;
let internalBrowserActiveRequestId = null;
let internalBrowserSubmittedUrl = '';
// 操作列・お知らせが映しているタブの番号（issue #644）。main からタブの一覧が届くまでは undefined（選んでいるタブ）。
let internalBrowserDisplayedTabId;
function setInternalBrowserNavigationStatus(message) {
  const status = internalBrowserSidebar.querySelector('.internal-browser-navigation-status');
  // 待たせている理由の案内を出している間は、読み込みの状態で上書きしない。
  if (status.dataset?.stalled) return;
  if (status.textContent !== message) status.textContent = message;
}
// ページを開くのを待たせているときは、読み込みの状態欄を画面に見せて理由と次の行動を案内する。
const INTERNAL_BROWSER_STALLED_MESSAGES = {
  restart: 'ページを開く準備が終わりません。アプリを再起動してください。',
  waiting: '別に起動しているアプリの処理を待っています。進まない場合は、そちらを終了してください。',
};
function setInternalBrowserStalled(stalled) {
  const status = internalBrowserSidebar.querySelector('.internal-browser-navigation-status');
  const kind = INTERNAL_BROWSER_STALLED_MESSAGES[stalled] ? stalled : undefined;
  if (status.dataset.stalled === kind) return;
  if (kind) status.dataset.stalled = kind;
  else delete status.dataset.stalled;
  status.textContent = kind ? INTERNAL_BROWSER_STALLED_MESSAGES[kind] : '';
  if (internalBrowserOpen) syncInternalBrowserLayout();
}
function formatInternalBrowserDestination(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' ? `⚠ HTTP: ${parsed.href}` : parsed.href;
  } catch { return ''; }
}
function getInternalBrowserExternalTarget() {
  return { url: internalBrowserUrl, kind: '表示中のページ' };
}
function syncInternalBrowserExternalTarget() {
  const { url, kind } = getInternalBrowserExternalTarget();
  const button = internalBrowserSidebar.querySelector('.internal-browser-toolbar [data-action="external"]');
  const status = internalBrowserSidebar.querySelector('.internal-browser-external-target');
  const label = !url ? '外部ブラウザで開く（確定済みの URL なし）'
    : `確定済みの URL を外部ブラウザで開く: ${url}`;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.disabled = !url;
  // 入力欄と開き先が異なるときだけ、実際の操作対象を画面にも示す。
  const showTarget = Boolean(url) && (internalBrowserAddress.value !== url
    || /^http:\/\//i.test(url));
  const destination = showTarget ? formatInternalBrowserDestination(url) : '';
  const text = showTarget ? `外部で開く: ${kind} ${destination}` : '';
  if (status.textContent !== text) status.textContent = text;
  status.title = showTarget ? label : '';
  status.ariaLabel = showTarget ? label : '';
  if (status.hidden !== !showTarget) {
    status.hidden = !showTarget;
    syncInternalBrowserLayout();
  }
}
function clearInternalBrowserAddressError() {
  const wasVisible = !internalBrowserAddressError.hidden;
  internalBrowserAddressError.textContent = '';
  internalBrowserAddressError.hidden = true;
  internalBrowserAddress.removeAttribute('aria-invalid');
  internalBrowserAddress.removeAttribute('aria-describedby');
  if (wasVisible) syncInternalBrowserLayout();
}
function showInternalBrowserAddressError(message) {
  internalBrowserAddressError.textContent = message;
  internalBrowserAddressError.hidden = false;
  internalBrowserAddress.setAttribute('aria-invalid', 'true');
  internalBrowserAddress.setAttribute('aria-describedby', internalBrowserAddressError.id);
  syncInternalBrowserLayout();
}
// main が Enter の送信を受け付けなかったとき、読み込み中の表示を解除して入力を直せる状態へ戻す。
// 後続の送信や遷移が始まっていれば、その表示を巻き戻さない。
function rejectInternalBrowserAddressRequest(requestId, { input, url, hadPage }) {
  if (!internalBrowserNavigationActive || internalBrowserActiveRequestId !== requestId
    || internalBrowserNextRequestId !== requestId) return;
  internalBrowserNavigationActive = false;
  internalBrowserActiveRequestId = null;
  internalBrowserSubmittedUrl = '';
  if (internalBrowserPendingUrl === url) internalBrowserPendingUrl = '';
  internalBrowserHasPage = hadPage || Boolean(internalBrowserUrl || internalBrowserFailedUrl);
  setInternalBrowserNavigationStatus('');
  // 送信後に編集していなければ入力した文字列へ戻す。応答を待つ間に打ち直した文字列は残す。
  // どちらの場合も、ページの状態通知で上書きさせない。
  if (!internalBrowserAddressHasDraft) internalBrowserAddress.value = input;
  internalBrowserAddressHasDraft = true;
  syncInternalBrowserEmptyView();
  syncInternalBrowserExternalTarget();
  showInternalBrowserAddressError('ページを開けませんでした。もう一度 Enter を押してください。続けて開けない場合は、アプリを再起動してください。');
}
internalBrowserAddress.addEventListener('input', () => {
  // フォーカスを移しても未送信の入力を保持し、ページ状態通知から守る。
  internalBrowserAddressHasDraft = true;
  clearInternalBrowserAddressError();
  syncInternalBrowserExternalTarget();
});
internalBrowserAddress.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  const { url, error } = resolveBrowserAddress(internalBrowserAddress.value);
  if (!url) {
    internalBrowserAddressHasDraft = true;
    syncInternalBrowserExternalTarget();
    showInternalBrowserAddressError(error === 'empty'
      ? 'URL または検索語を入力してください。'
      : error === 'too-long' ? '入力が長すぎます。URL または検索語を短くしてください。'
        : 'URL の形式を確認して修正してください。検索する場合は検索語を入力してください。');
    return;
  }
  if (internalBrowserNextRequestId >= Number.MAX_SAFE_INTEGER) {
    showInternalBrowserAddressError('これ以上ページを開けません。アプリを再起動してください。');
    return;
  }
  // main が受け付けなかったときに戻せるよう、送信前の入力とページの有無を控える。
  const submission = { input: internalBrowserAddress.value, url, hadPage: internalBrowserHasPage };
  clearInternalBrowserAddressError();
  internalBrowserHasPage = true;
  internalBrowserAddressHasDraft = false;
  internalBrowserPendingUrl = url;
  internalBrowserAddress.value = url;
  internalBrowserActiveRequestId = ++internalBrowserNextRequestId;
  internalBrowserSubmittedUrl = url;
  internalBrowserNavigationActive = true;
  setInternalBrowserNavigationStatus('ページを読み込み中');
  syncInternalBrowserEmptyView();
  syncInternalBrowserExternalTarget();
  const requestId = internalBrowserActiveRequestId;
  VKIpc.invoke('internal-browser:open', url, requestId, internalBrowserDisplayedTabId).then(
    accepted => { if (accepted === false) rejectInternalBrowserAddressRequest(requestId, submission); },
    () => rejectInternalBrowserAddressRequest(requestId, submission),
  );
});
document.getElementById('internal-browser-toggle').addEventListener('click', () => {
  // 幅や広く表示で隠れているブラウザは、閉じずに表示する。
  if (roomBrowserHidden) {
    residentRoomColumn.touch('browser');
    syncInternalBrowserLayout();
    focusInternalBrowserToolbar();
    return;
  }
  animateLayoutChange(() => setInternalBrowserOpen(!internalBrowserOpen), { direction: internalBrowserOpen ? 'exit' : 'enter' });
});
const internalBrowserResizer = internalBrowserSidebar.querySelector('.internal-browser-resizer');
internalBrowserResizer.addEventListener('pointerdown', event => {
  event.preventDefault();
  cancelLayoutTransition();
  // 広く表示中は境界を隠しており、保存幅も上書きしない。
  if (internalBrowserWide) return;
  internalBrowserResizer.setPointerCapture(event.pointerId);
  document.body.classList.add('resizing-internal-browser');
  VKIpc.send('internal-browser:visible', false);
});
internalBrowserResizer.addEventListener('pointermove', event => {
  if (!internalBrowserResizer.hasPointerCapture(event.pointerId)) return;
  preferredInternalBrowserWidth = window.innerWidth - event.clientX;
  syncInternalBrowserLayout();
  preferredInternalBrowserWidth = displayedInternalBrowserWidth;
  VKIpc.send('internal-browser:visible', false);
});
function finishInternalBrowserResize(event) {
  if (internalBrowserResizer.hasPointerCapture(event.pointerId)) internalBrowserResizer.releasePointerCapture(event.pointerId);
  if (!document.body.classList.contains('resizing-internal-browser')) return;
  document.body.classList.remove('resizing-internal-browser');
  localStorage.setItem('vk-terminals.internalBrowserWidth', String(preferredInternalBrowserWidth));
  syncInternalBrowserLayout();
}
internalBrowserResizer.addEventListener('pointerup', finishInternalBrowserResize);
internalBrowserResizer.addEventListener('pointercancel', finishInternalBrowserResize);
internalBrowserResizer.addEventListener('lostpointercapture', finishInternalBrowserResize);
internalBrowserResizer.addEventListener('keydown', event => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  if (internalBrowserWide) return;
  preferredInternalBrowserWidth = displayedInternalBrowserWidth + (event.key === 'ArrowLeft' ? 16 : -16);
  syncInternalBrowserLayout();
  preferredInternalBrowserWidth = displayedInternalBrowserWidth;
  localStorage.setItem('vk-terminals.internalBrowserWidth', String(preferredInternalBrowserWidth));
});
// 遷移中に寸法が変わると切り替え後の位置が古くなるため、先に打ち切ってから測り直す。
window.addEventListener('resize', cancelLayoutTransition);
// 幅が変わったら、利用者が開いて残した左サイドバーも改めて判定する。
window.addEventListener('resize', () => { roomSidebarPinned = false; residentRoomColumn?.releaseSidebar(); });
window.addEventListener('resize', syncInternalBrowserLayout);
VKIpc.on('internal-browser:state', state => {
  // 操作列は選んでいるタブの状態だけを映す。選んだときに main が状態を送り直す。
  if (state.active === false) return;
  // Enter の受理前と旧操作の再配送では、表示も live 通知も巻き戻さない。
  const operationId = state.navigationOperationId;
  const navigationMessages = {
    completed: 'ページの読み込みが完了しました',
    // 失敗は既存の error role=status が具体的な対象とともに通知する。
    failed: '',
    cancelled: 'ページの移動を中止しました',
    'download-started': '',
    // 読み込み案内が消えるだけにならないよう、別操作による置換も通知する。
    superseded: '別の操作で読み込みが置き換えられました',
  };
  // タブを選んだときに main が送り直す状態は、そのタブの正とする（issue #644）。後ろにいる間に読み込みが
  // 終わった・置き換わった場合も、退避しておいた読み込み中の記録で捨てずに、遷移の記録をこの状態に合わせる。
  // URL 欄の未送信の入力（internalBrowserAddressHasDraft）はこの記録と別に持つため、ここでは触れない。
  if (state.selected === true && Number.isSafeInteger(operationId)) {
    const inProgress = state.navigationResult === null && operationId > 0;
    // 後ろにいる間に結果が出て、このタブでまだ通知していない操作。記録を合わせたうえで、下の結果の通知に 1 回だけ通す
    // （通知した時点で internalBrowserFinishedOperationId が進むため、同じ状態を送り直されても繰り返さない）。
    const unreadResult = !inProgress && Object.hasOwn(navigationMessages, state.navigationResult)
      && operationId > internalBrowserFinishedOperationId;
    internalBrowserOperationId = operationId;
    if (inProgress) internalBrowserFinishedOperationId = Math.min(internalBrowserFinishedOperationId, operationId - 1);
    else if (!unreadResult) internalBrowserFinishedOperationId = Math.max(internalBrowserFinishedOperationId, operationId);
    internalBrowserNavigationActive = inProgress || unreadResult;
    internalBrowserActiveRequestId = inProgress || unreadResult ? state.navigationRequestId ?? null : null;
    internalBrowserSubmittedUrl = '';
    setInternalBrowserNavigationStatus(inProgress ? 'ページを読み込み中' : '');
  }
  if (Number.isSafeInteger(operationId)) {
    if (operationId < internalBrowserOperationId) return;
    if (internalBrowserNavigationActive && internalBrowserActiveRequestId !== null
      && state.navigationRequestId !== internalBrowserActiveRequestId) return;
    if (operationId > internalBrowserOperationId) {
      internalBrowserOperationId = operationId;
      if (state.navigationResult === null) {
        internalBrowserNavigationActive = true;
        internalBrowserActiveRequestId = state.navigationRequestId;
        setInternalBrowserNavigationStatus('ページを読み込み中');
      }
    }
  }
  internalBrowserUrl = state.url || '';
  internalBrowserPendingUrl = state.pendingUrl || '';
  if (internalBrowserUrl || state.failedUrl) internalBrowserHasPage = true;
  syncInternalBrowserEmptyView();
  internalBrowserFailedUrl = state.failedUrl || '';
  // 消える案内から移る前に、次の URL と再読み込みの可用性を反映する。
  // main の action('reload') と同じく、確定 URL または再試行する失敗 URL が必要。
  internalBrowserSidebar.querySelector('.internal-browser-toolbar [data-action="reload"]').disabled = !(internalBrowserUrl || internalBrowserFailedUrl);
  const errorView = internalBrowserSidebar.querySelector('.internal-browser-error');
  if (internalBrowserFailedUrl) {
    errorView.hidden = false;
    for (const button of errorView.querySelectorAll('button')) button.disabled = false;
  }
  else hideInternalBrowserContent(errorView);
  let failedHost = '';
  if (internalBrowserFailedUrl) {
    try { failedHost = new URL(internalBrowserFailedUrl).host; } catch {}
  }
  const errorMessage = errorView.querySelector('.internal-browser-error-message');
  const failedExternalButton = errorView.querySelector('[data-action="external"]');
  // 失敗画面のボタンは操作列とは別の URL を開くため、実際の開き先をボタン上に示す。
  const failedDestination = internalBrowserFailedUrl ? formatInternalBrowserDestination(internalBrowserFailedUrl) : '';
  const failedExternalText = failedDestination
    ? `失敗したページを外部で開く: ${failedDestination}` : '失敗したページを外部で開く';
  const visibleFailedExternalText = internalBrowserFailedUrl ? failedExternalText : '外部ブラウザで開く';
  const fullFailedExternalText = internalBrowserFailedUrl ? `失敗したページを外部で開く: ${internalBrowserFailedUrl}` : '';
  if (failedExternalButton.textContent !== visibleFailedExternalText) failedExternalButton.textContent = visibleFailedExternalText;
  if (failedExternalButton.title !== fullFailedExternalText) failedExternalButton.title = fullFailedExternalText;
  const failedExternalLabel = visibleFailedExternalText;
  if (failedExternalButton.getAttribute('aria-label') !== failedExternalLabel) failedExternalButton.setAttribute('aria-label', failedExternalLabel);
  // 失敗解除時に文も消し、同じホストで再び失敗した際の読み上げを促す。
  const errorText = !internalBrowserFailedUrl ? '' : failedHost
    ? `ページを表示できませんでした（${failedHost}）` : 'ページを表示できませんでした';
  if (errorMessage.textContent !== errorText) errorMessage.textContent = errorText;
  const notice = internalBrowserSidebar.querySelector('.internal-browser-notice');
  const github404Url = state.github404Url || '';
  if (notice.dataset.url !== github404Url) {
    if (notice.contains(document.activeElement)) focusInternalBrowserToolbar();
    notice.dataset.url = github404Url;
    // タブを切り替えて戻ったときも、そのタブで閉じた案内は出し直さない（issue #644）。
    notice.dataset.dismissed = github404Url && notice.dataset.dismissedUrl === github404Url ? 'true' : '';
    notice.replaceChildren();
    if (github404Url) {
      const description = document.createElement('p');
      description.textContent = 'プライベートリポジトリのページは、アプリ内ブラウザで GitHub にログインすると表示できます。';
      notice.append(description);
      const actions = document.createElement('div');
      actions.className = 'internal-browser-notice-actions';
      const login = document.createElement('button'); login.textContent = 'GitHub にログイン';
      login.addEventListener('click', () => { VKIpc.invoke('internal-browser:open', 'https://github.com/login'); internalBrowserSidebar.querySelector('.internal-browser-url').focus(); });
      const close = document.createElement('button'); close.textContent = '案内を閉じる'; close.addEventListener('click', () => {
        notice.dataset.dismissed = 'true';
        hideInternalBrowserContent(notice);
        // 案内を閉じるとページの上端が動くため、main 側の表示位置も更新する。
        syncInternalBrowserLayout();
      });
      actions.append(login, close);
      notice.append(actions);
    }
  }
  if (!github404Url) hideInternalBrowserContent(notice);
  else if (notice.dataset.url === github404Url && !notice.dataset.dismissed) notice.hidden = false;
  // 失敗時は確定 URL に戻さず、送信した URL をアドレス欄に残して修正できるようにする。
  if (!internalBrowserAddressHasDraft) {
    // main 受理前の旧 state は、新しく送信した URL を上書きできない。
    internalBrowserAddress.value = internalBrowserNavigationActive && state.navigationRequestId !== internalBrowserActiveRequestId
      ? internalBrowserSubmittedUrl : internalBrowserPendingUrl || internalBrowserFailedUrl || internalBrowserUrl;
  }
  syncInternalBrowserExternalTarget();
  internalBrowserSidebar.querySelector('[data-action="back"]').disabled = !state.canGoBack;
  internalBrowserSidebar.querySelector('[data-action="forward"]').disabled = !state.canGoForward;
  internalBrowserSidebar.querySelector('.internal-browser-progress').hidden = !state.loading;
  // main が確定した結果だけを通知する（navigationMessages は上で定義）。pendingUrl の消去は中止でも起こる。
  if (internalBrowserNavigationActive && state.navigationRequestId === internalBrowserActiveRequestId
    && (!Number.isSafeInteger(operationId) || operationId > internalBrowserFinishedOperationId)
    && Object.hasOwn(navigationMessages, state.navigationResult)) {
    if (Number.isSafeInteger(operationId)) internalBrowserFinishedOperationId = operationId;
    internalBrowserNavigationActive = false;
    internalBrowserActiveRequestId = null;
    internalBrowserSubmittedUrl = '';
    setInternalBrowserNavigationStatus(navigationMessages[state.navigationResult]);
  }
  // 表示している間に結果まで届いた操作は、通知したかによらず見たものとして記録する。タブを選び直したときに、
  // 表示中に済んだ結果を後ろで起きた結果と取り違えて読み上げないため（issue #644）。
  if (Number.isSafeInteger(operationId) && !internalBrowserNavigationActive
    && Object.hasOwn(navigationMessages, state.navigationResult) && operationId > internalBrowserFinishedOperationId) {
    internalBrowserFinishedOperationId = operationId;
  }
  syncInternalBrowserLayout();
});
// ページ内検索の入力・開閉はタブ単位で覚え、検索結果は操作番号で照合する。
const browserFindStates = new Map();
let browserFindSerial = 0;
let browserFindComposing = false;
let browserFindTimer;
let browserFindEscape;
const browserFindRow = document.createElement('div');
browserFindRow.className = 'internal-browser-find';
browserFindRow.hidden = true;
browserFindRow.setAttribute('role', 'search');
browserFindRow.setAttribute('aria-label', 'ページ内検索');
browserFindRow.innerHTML = `<svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#search"></use></svg><div class="internal-browser-find-field"><input aria-label="ページ内を検索" placeholder="ページ内を検索" autocomplete="off"><span aria-hidden="true"></span></div><button type="button" aria-label="前の一致へ移動" title="前へ（Shift + Enter）"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#chevron-up"></use></svg></button><button type="button" aria-label="次の一致へ移動" title="次へ（Enter）"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#chevron-down"></use></svg></button><button type="button" aria-label="ページ内検索を閉じる" title="検索を閉じる（Esc）"><svg class="titlebar-icon" aria-hidden="true"><use href="icons/ui.svg#x"></use></svg></button><span class="internal-browser-find-status" role="status" aria-live="polite"></span>`;
internalBrowserSidebar.querySelector('.internal-browser-toolbar').after(browserFindRow);
const browserFindInput = browserFindRow.querySelector('input');
const browserFindCount = browserFindRow.querySelector('.internal-browser-find-field span');
const browserFindButtons = browserFindRow.querySelectorAll('button');
function browserFindState() {
  const id = internalBrowserDisplayedTabId;
  if (!browserFindStates.has(id)) browserFindStates.set(id, { open: false, query: '', serial: 0, origin: null });
  return browserFindStates.get(id);
}
function renderBrowserFind() {
  const state = browserFindState();
  browserFindRow.hidden = !state.open;
  browserFindInput.value = state.query;
  browserFindCount.textContent = state.query ? (state.count || '') : '';
  browserFindButtons[0].disabled = browserFindButtons[1].disabled = !state.query;
  syncInternalBrowserLayout();
}
function runBrowserFind(forward = true, restart = false) {
  const state = browserFindState();
  clearTimeout(browserFindTimer);
  browserFindRow.querySelector('[role="status"]').textContent = '';
  state.serial = ++browserFindSerial;
  state.changedAt = Date.now();
  VKIpc.invoke('internal-browser:find', internalBrowserDisplayedTabId, { query: state.query, serial: state.serial, forward, restart }).catch(error => console.error('ページ内検索の IPC に失敗しました', error));
}
function closeBrowserFind(restore = true) {
  const state = browserFindState();
  state.open = false;
  state.serial = ++browserFindSerial;
  clearTimeout(browserFindTimer);
  browserFindEscape?.(); browserFindEscape = null;
  VKIpc.invoke('internal-browser:find', internalBrowserDisplayedTabId, { stop: true, serial: state.serial }).catch(error => console.error('ページ内検索の IPC に失敗しました', error));
  renderBrowserFind();
  if (!restore) return;
  if (state.origin?.isConnected && !state.origin.disabled && state.origin.getClientRects().length) state.origin.focus();
  else VKIpc.invoke('internal-browser:find', internalBrowserDisplayedTabId, { focus: true }).catch(error => console.error('ページ内検索の IPC に失敗しました', error));
}
function openBrowserFind(fromPage = false) {
  if (!internalBrowserOpen || !internalBrowserHasPage) return;
  const state = browserFindState();
  if (!browserFindRow.contains(document.activeElement)) state.origin = fromPage ? null : document.activeElement;
  state.open = true;
  renderBrowserFind();
  browserFindInput.focus(); browserFindInput.select();
  runBrowserFind(true, true);
}
browserFindRow.addEventListener('focusin', () => {
  if (!browserFindEscape) browserFindEscape = escapeLayers.register(() => closeBrowserFind());
});
browserFindRow.addEventListener('focusout', event => {
  if (!browserFindRow.contains(event.relatedTarget)) { browserFindEscape?.(); browserFindEscape = null; }
});
browserFindInput.addEventListener('compositionstart', () => { browserFindComposing = true; });
browserFindInput.addEventListener('compositionend', () => { browserFindComposing = false; updateBrowserFindQuery(); });
function updateBrowserFindQuery() {
  const state = browserFindState();
  state.query = browserFindInput.value; state.count = '';
  renderBrowserFind(); runBrowserFind();
}
browserFindInput.addEventListener('input', event => { if (!browserFindComposing && !event.isComposing) updateBrowserFindQuery(); });
browserFindInput.addEventListener('keydown', event => {
  if (event.isComposing || browserFindComposing || event.keyCode === 229) return;
  if (event.key === 'Enter') { event.preventDefault(); if (browserFindState().query) runBrowserFind(!event.shiftKey); }
});
browserFindButtons[0].onclick = () => runBrowserFind(false);
browserFindButtons[1].onclick = () => runBrowserFind(true);
browserFindButtons[2].onclick = () => closeBrowserFind();
document.addEventListener('keydown', event => {
  if (!internalBrowserOpen || !internalBrowserSidebar.contains(event.target) || event.isComposing || event.keyCode === 229) return;
  const mac = /Mac/.test(navigator.platform);
  const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const key = event.key.toLowerCase();
  if (!event.altKey && modifier && !event.shiftKey && key === 'f') {
    event.preventDefault(); if (!event.repeat) openBrowserFind();
  } else if (!event.altKey && browserFindState().open && (mac ? modifier && key === 'g' : !event.ctrlKey && !event.metaKey && key === 'f3')) {
    event.preventDefault(); if (!event.repeat && browserFindState().query) runBrowserFind(!event.shiftKey);
  }
}, true);
VKIpc.on('internal-browser:find-result', result => {
  // 非表示タブの遷移も保存状態へ反映し、再選択時の再検索を防ぐ。
  if (result.closed) {
    const state = browserFindStates.get(result.tabId);
    if (state) state.open = false;
    if (result.tabId === internalBrowserDisplayedTabId) closeBrowserFind(false);
    return;
  }
  if (result.tabId !== internalBrowserDisplayedTabId) return;
  if (result.shortcut) {
    if (result.shortcut === 'open') openBrowserFind(true);
    else if (browserFindState().open && browserFindState().query) runBrowserFind(result.shortcut === 'next');
    return;
  }
  const state = browserFindState();
  if (!state.open || result.serial !== state.serial || !state.query) return;
  state.count = result.matches ? `${result.activeMatchOrdinal} / ${result.matches} 件` : '見つかりません';
  browserFindCount.textContent = state.count;
  if (result.finalUpdate) {
    clearTimeout(browserFindTimer);
    browserFindTimer = setTimeout(() => {
      if (state.open && state.serial === result.serial && result.tabId === internalBrowserDisplayedTabId) browserFindRow.querySelector('[role="status"]').textContent = result.matches ? `${result.matches} 件中 ${result.activeMatchOrdinal} 件目` : '見つかりません';
    }, Math.max(0, 500 - (Date.now() - state.changedAt)));
  }
});



const internalBrowserDownloadNotices = new Map();
let latestInternalBrowserDownloadKey;
const INTERNAL_BROWSER_RESULT_NOTICE_LIMIT = 30;
function removeInternalBrowserDownloadNotice(key, { restoreFocus = true } = {}) {
  const entry = internalBrowserDownloadNotices.get(key);
  if (!entry) return;
  if (restoreFocus && entry.contains(document.activeElement)) focusInternalBrowserToolbar();
  if (entry.dataset.status === 'completed') VKIpc.invoke('internal-browser:release-download', Number(entry.dataset.downloadId)).catch(() => {});
  entry.remove();
  internalBrowserDownloadNotices.delete(key);
  if (key === latestInternalBrowserDownloadKey) {
    latestInternalBrowserDownloadKey = [...internalBrowserDownloadNotices.keys()].at(-1);
  }
}
function trimInternalBrowserDownloadNotices() {
  const results = [...internalBrowserDownloadNotices].filter(([, entry]) => entry.dataset.status === 'completed' || entry.dataset.status === 'failed');
  while (results.length > INTERNAL_BROWSER_RESULT_NOTICE_LIMIT) {
    // 部分ファイルの確認案内を、通常の結果より長く残す。
    const index = results.findIndex(([, entry]) => entry.dataset.cleanupFailed !== 'true');
    const [key] = results.splice(index < 0 ? 0 : index, 1)[0];
    removeInternalBrowserDownloadNotice(key);
  }
}
function revealInternalBrowserDownloadNotice(key, entry) {
  requestAnimationFrame(() => {
    if (internalBrowserDownloadNotices.get(key) !== entry || !entry.isConnected) return;
    if (document.querySelector('.settings-overlay, .confirm-overlay')) return;
    if (externalUrlToastLayerEl.contains(document.activeElement)) return;
    entry.scrollIntoView({ block: 'nearest' });
  });
}
function showInternalBrowserDownloadNotice({ status, filename, id, evictedId, cleanupFailed } = {}) {
  // セッションを閉じたときは、保存済みの結果を残して進行中と停止中だけ片付ける。
  if (status === 'session-closed') {
    for (const [key, entry] of internalBrowserDownloadNotices) {
      if (entry.dataset.status === 'started' || key === 'blocked') {
        removeInternalBrowserDownloadNotice(key);
      }
    }
    syncInternalBrowserLayout();
    return;
  }
  if (!['started', 'completed', 'failed', 'blocked'].includes(status)) return;
  // main の保持上限と画面の Finder 操作を同じ通知で揃える。
  if (Number.isSafeInteger(evictedId)) {
    const evictedKey = `download-${evictedId}`;
    const evicted = internalBrowserDownloadNotices.get(evictedKey);
    if (evicted) {
      // main が既に破棄した ID は再解放を要求しない。
      evicted.dataset.status = 'evicted';
      removeInternalBrowserDownloadNotice(evictedKey);
    }
  }
  const downloadKey = Number.isSafeInteger(id) && id > 0 ? `download-${id}` : null;
  const isCleanupFailure = status === 'failed' && cleanupFailed;
  const key = status === 'blocked' ? 'blocked'
    : isCleanupFailure ? 'failed-cleanup' : downloadKey || 'failed-generic';
  // 部分ファイルの確認案内に集約した保存の進行表示を片付ける。
  if (isCleanupFailure && downloadKey) removeInternalBrowserDownloadNotice(downloadKey);
  let entry = internalBrowserDownloadNotices.get(key);
  const cleanupCount = isCleanupFailure ? Number(entry?.dataset.failureCount || 0) + 1 : 0;
  const message = status === 'started' ? `${filename} をダウンロード中です。`
    : status === 'completed' ? `${filename} をダウンロードしました。`
      : status === 'blocked' ? '追加のダウンロードを停止しました。再開するにはアプリ内ブラウザを閉じて開き直してください。'
        : isCleanupFailure ? cleanupCount > 1
          ? `複数（${cleanupCount}件）の部分ファイルを削除できませんでした。ダウンロードフォルダ内の部分ファイルをすべて確認してください。直近: ${filename || 'ファイル'}`
          : `${filename || 'ファイル'} を保存できず、部分ファイルを削除できませんでした。ダウンロードフォルダを確認してください。`
          : `${filename || 'ファイル'} のダウンロードに失敗しました。`;
  if (!entry) {
    // 保存単位の箱を作り、結果が来てもボタンのフォーカス先を差し替えない。
    const toast = ensureExternalUrlToast();
    if (!toast) { setInternalBrowserNavigationStatus(message); return; }
    entry = document.createElement('div');
    entry.className = 'vk-toast vk-toast--interactive vk-download-notice';
    entry.setAttribute('role', 'status');
    entry.setAttribute('aria-live', 'polite');
    const label = document.createElement('p');
    label.className = 'vk-toast-message';
    entry.appendChild(label);
    const finder = document.createElement('button');
    finder.className = 'vk-toast-button vk-toast-show-download';
    finder.type = 'button';
    finder.textContent = 'Finder で表示';
    let latestFinderRequest = 0;
    finder.addEventListener('click', async () => {
      const request = ++latestFinderRequest;
      let shown = false;
      try {
        shown = await VKIpc.invoke('internal-browser:show-download', Number(entry.dataset.downloadId));
      } catch (_) {}
      if (request !== latestFinderRequest || internalBrowserDownloadNotices.get(key) !== entry) return;
      // Finder 操作に失敗しても ID と再試行ボタンを残し、この通知内で対処を読み上げる。
      label.textContent = shown ? `${entry.dataset.filename} をダウンロードしました。`
        : `${entry.dataset.filename} を Finder で表示できませんでした。ダウンロードフォルダを確認するか、もう一度お試しください。`;
      syncInternalBrowserLayout();
    });
    const actions = document.createElement('div');
    actions.className = 'vk-download-notice-actions';
    actions.appendChild(finder);
    const close = document.createElement('button');
    close.className = 'vk-toast-button vk-toast-close';
    close.type = 'button';
    close.textContent = '閉じる';
    close.addEventListener('click', event => {
      // キーボード操作だけ、隣の通知または元の操作列へフォーカスを渡す。
      const focused = event.detail === 0 && entry.contains(document.activeElement);
      const notices = [...internalBrowserDownloadNotices.values()];
      const index = notices.indexOf(entry);
      const neighbor = notices[index + 1] || notices[index - 1];
      const nextFocus = neighbor && (neighbor.querySelector('.vk-toast-show-download').hidden
        ? neighbor.querySelector('.vk-toast-close') : neighbor.querySelector('.vk-toast-show-download'));
      if (focused) {
        if (nextFocus && !nextFocus.hidden) nextFocus.focus();
        else focusInternalBrowserToolbar();
      }
      removeInternalBrowserDownloadNotice(key, { restoreFocus: false });
      syncInternalBrowserLayout();
    });
    actions.appendChild(close);
    entry.appendChild(actions);
    externalUrlToastLayerEl.appendChild(entry);
    internalBrowserDownloadNotices.set(key, entry);
  }
  // 同じ保存の開始表示を結果へ更新し、Finder 操作は完了時だけ出す。
  entry.dataset.status = status;
  entry.dataset.cleanupFailed = String(!!isCleanupFailure);
  entry.dataset.failureCount = String(cleanupCount);
  entry.dataset.filename = filename || 'ファイル';
  entry.querySelector('.vk-toast-message').textContent = message;
  entry.classList.toggle('vk-toast--success', status === 'completed');
  entry.querySelector('.vk-toast-close').hidden = status === 'started' || status === 'blocked';
  const finder = entry.querySelector('.vk-toast-show-download');
  finder.hidden = status !== 'completed' || !Number.isSafeInteger(id);
  entry.querySelector('.vk-download-notice-actions').hidden = finder.hidden && entry.querySelector('.vk-toast-close').hidden;
  entry.dataset.downloadId = finder.hidden ? '' : String(id);
  trimInternalBrowserDownloadNotices();
  syncInternalBrowserLayout();
  if (internalBrowserDownloadNotices.get(key) === entry) {
    latestInternalBrowserDownloadKey = key;
    revealInternalBrowserDownloadNotice(key, entry);
  }
}
VKIpc.on('internal-browser:download', showInternalBrowserDownloadNotice);

// ─── タブ（issue #644）─────────────────────────────────────────────────────
// タブの一覧と選んでいるタブは main が持ち、画面は internal-browser:tabs の通知で表示するタブを切り替える。
// 操作列・お知らせの状態は表示しているタブの分だけを上の変数で持ち、切り替えるときにタブごとの記録へ退避・復元する。
let internalBrowserTabs = [];
let internalBrowserMaxTabs = 10;
// タブ番号 → { view: 退避した操作列・お知らせの状態, limitUrl: 上限で開けなかった URL }
const internalBrowserTabRecords = new Map();
const internalBrowserTabList = internalBrowserSidebar.querySelector('.internal-browser-tablist');
const internalBrowserTabStatus = internalBrowserSidebar.querySelector('.internal-browser-tab-status');

function getInternalBrowserTabRecord(tabId) {
  if (!internalBrowserTabRecords.has(tabId)) internalBrowserTabRecords.set(tabId, { view: null, limitUrl: '' });
  return internalBrowserTabRecords.get(tabId);
}

// タブの開閉・上限を読み上げる。同じ文が続いても読み上げられるよう、一度空にしてから入れる。
function announceInternalBrowserTabs(message) {
  internalBrowserTabStatus.textContent = '';
  requestAnimationFrame(() => { internalBrowserTabStatus.textContent = message; });
}

// 表示しているタブの操作列・お知らせの状態を取り出す。
function captureInternalBrowserTabView() {
  const notice = internalBrowserSidebar.querySelector('.internal-browser-notice');
  return {
    url: internalBrowserUrl, pendingUrl: internalBrowserPendingUrl, failedUrl: internalBrowserFailedUrl,
    hasPage: internalBrowserHasPage,
    addressValue: internalBrowserAddress.value, addressHasDraft: internalBrowserAddressHasDraft,
    addressError: internalBrowserAddressError.hidden ? '' : internalBrowserAddressError.textContent,
    navigationActive: internalBrowserNavigationActive, activeRequestId: internalBrowserActiveRequestId,
    submittedUrl: internalBrowserSubmittedUrl, operationId: internalBrowserOperationId,
    finishedOperationId: internalBrowserFinishedOperationId,
    homeNotice: !internalBrowserSidebar.querySelector('.internal-browser-home-notice .internal-browser-notice-actions').hidden,
    dismissed404Url: notice.dataset.dismissed === 'true' ? notice.dataset.url || '' : '',
  };
}

/**
 * 退避しておいた操作列・お知らせの状態を戻す。初めて表示するタブは、main のタブ一覧の情報から作る。
 * 戻る / 進む・読み込み中・エラーなどページの状態は、このあと main が送り直す状態の通知で揃う。
 *
 * @param {object|null} view captureInternalBrowserTabView の戻り値
 * @param {object|undefined} summary main から届いたタブの情報
 */
function restoreInternalBrowserTabView(view, summary) {
  const saved = view || {
    url: '', pendingUrl: '', failedUrl: '', hasPage: !!summary && !summary.empty,
    addressValue: summary?.url || '', addressHasDraft: false, addressError: '',
    navigationActive: false, activeRequestId: null, submittedUrl: '', operationId: 0, finishedOperationId: 0,
    homeNotice: false, dismissed404Url: '',
  };
  internalBrowserUrl = saved.url;
  internalBrowserPendingUrl = saved.pendingUrl;
  internalBrowserFailedUrl = saved.failedUrl;
  internalBrowserHasPage = saved.hasPage;
  internalBrowserAddress.value = saved.addressValue;
  internalBrowserAddressHasDraft = saved.addressHasDraft;
  internalBrowserNavigationActive = saved.navigationActive;
  internalBrowserActiveRequestId = saved.activeRequestId;
  internalBrowserSubmittedUrl = saved.submittedUrl;
  internalBrowserOperationId = saved.operationId;
  internalBrowserFinishedOperationId = saved.finishedOperationId;
  // 前のタブの読み上げを、切り替えた先のタブの結果として残さない。
  setInternalBrowserNavigationStatus('');
  if (saved.addressError) showInternalBrowserAddressError(saved.addressError);
  else clearInternalBrowserAddressError();
  setInternalBrowserHomeNotice(saved.homeNotice);
  // GitHub の 404 案内は次の状態の通知で作り直す。閉じた案内だけは閉じたまま残す。
  const notice = internalBrowserSidebar.querySelector('.internal-browser-notice');
  notice.dataset.url = '';
  notice.dataset.dismissed = '';
  notice.dataset.dismissedUrl = saved.dismissed404Url;
  notice.replaceChildren();
  hideInternalBrowserContent(notice);
  hideInternalBrowserContent(internalBrowserSidebar.querySelector('.internal-browser-error'));
  internalBrowserSidebar.querySelector('.internal-browser-progress').hidden = true;
  syncInternalBrowserEmptyView();
  syncInternalBrowserExternalTarget();
}

/**
 * main から届いたタブの一覧を反映する。選んでいるタブが替わったら、操作列・お知らせをそのタブのものに入れ替え、
 * 後ろで起きたダウンロードの案内を出す。開いた・閉じたタブを読み上げる。
 *
 * @param {object} payload { tabs, activeTabId, maxTabs }
 */
function applyInternalBrowserTabs(payload) {
  if (!payload || !Array.isArray(payload.tabs) || !Number.isSafeInteger(payload.activeTabId)) return;
  setInternalBrowserStalled(payload.stalled);
  const previousIds = new Set(internalBrowserTabs.map(tab => tab.id));
  const known = internalBrowserTabs.length > 0;
  internalBrowserTabs = payload.tabs.filter(tab => Number.isSafeInteger(tab?.id));
  if (Number.isSafeInteger(payload.maxTabs) && payload.maxTabs > 0) internalBrowserMaxTabs = payload.maxTabs;
  const currentIds = new Set(internalBrowserTabs.map(tab => tab.id));
  for (const id of internalBrowserTabRecords.keys()) if (!currentIds.has(id)) internalBrowserTabRecords.delete(id);
  for (const id of browserFindStates.keys()) if (!currentIds.has(id)) browserFindStates.delete(id);
  // 上限の案内は、タブを閉じて開ける状態に戻ったら消す。
  if (internalBrowserTabs.length < internalBrowserMaxTabs) {
    for (const record of internalBrowserTabRecords.values()) record.limitUrl = '';
  }
  const switched = payload.activeTabId !== internalBrowserDisplayedTabId;
  if (switched) {
    if (internalBrowserDisplayedTabId !== undefined && currentIds.has(internalBrowserDisplayedTabId)) {
      getInternalBrowserTabRecord(internalBrowserDisplayedTabId).view = captureInternalBrowserTabView();
    }
    browserFindEscape?.(); browserFindEscape = null;
    clearTimeout(browserFindTimer);
    internalBrowserDisplayedTabId = payload.activeTabId;
    const record = getInternalBrowserTabRecord(payload.activeTabId);
    restoreInternalBrowserTabView(record.view, internalBrowserTabs.find(tab => tab.id === payload.activeTabId));
    record.view = null;
    renderBrowserFind();
    if (browserFindState().open) runBrowserFind(true, true);
  }
  syncInternalBrowserTabLimitNotice();
  renderInternalBrowserTabs({ scrollToSelected: switched });
  if (known) {
    const opened = internalBrowserTabs.filter(tab => !previousIds.has(tab.id));
    const closedCount = [...previousIds].filter(id => !currentIds.has(id)).length;
    if (opened.length > 0 && closedCount === 0) {
      const message = opened.some(tab => tab.id === payload.activeTabId) ? '新しいタブを開きました' : '新しいタブを後ろに開きました';
      // 上限に達すると「＋」は押せなくなり Tab キーでも止まらないため、上限に達したことも合わせて読み上げる。
      const atLimit = internalBrowserTabs.length >= internalBrowserMaxTabs;
      announceInternalBrowserTabs(atLimit ? `${message}。タブは ${internalBrowserMaxTabs} 個まで開けます。` : message);
    } else if (closedCount > 0 && opened.length === 0) announceInternalBrowserTabs('タブを閉じました');
  }
  if (internalBrowserOpen) syncInternalBrowserLayout();
}

// タブの見出し。ページタイトルが無ければホスト名、空の新規タブは「新しいタブ」にする。
function getInternalBrowserTabLabel(tab) {
  if (tab.title) return tab.title;
  if (tab.empty || !tab.url) return '新しいタブ';
  if (/^vk-terminals-help:\/\//i.test(tab.url)) return '使い方ガイド';
  try { return new URL(tab.url).host || tab.url; } catch { return tab.url; }
}

/**
 * タブの行を描き直す。同じタブの要素は使い回し、フォーカスと横スクロールの位置を保つ。
 * Tab キーで止まるのは選んでいるタブだけにする（それ以外は tabindex="-1"）。
 *
 * @param {object} [options]
 * @param {boolean} [options.scrollToSelected] 選んでいるタブが見える位置まで横スクロールする
 */
function renderInternalBrowserTabs({ scrollToSelected = false } = {}) {
  const hadFocus = internalBrowserTabList.contains(document.activeElement);
  const existing = new Map([...internalBrowserTabList.children].map(element => [Number(element.dataset.tabId), element]));
  // 並びが変わった要素だけを差し込む。付け直すとフォーカスが外れ、読み上げも同じタブを読み直すため。
  let cursor = internalBrowserTabList.firstElementChild;
  for (const tab of internalBrowserTabs) {
    let element = existing.get(tab.id);
    existing.delete(tab.id);
    if (!element) {
      element = document.createElement('div');
      element.className = 'internal-browser-tab';
      element.setAttribute('role', 'tab');
      element.id = `internal-browser-tab-${tab.id}`;
      element.dataset.tabId = String(tab.id);
      // macOS では ⌘ + W でも閉じる（issue #649）。
      element.setAttribute('aria-keyshortcuts', IS_MAC_PLATFORM ? 'Delete Meta+W' : 'Delete');
      element.innerHTML = '<span class="internal-browser-tab-icon" aria-hidden="true"></span><span class="internal-browser-tab-title"></span><span class="internal-browser-tab-close" aria-hidden="true" title="タブを閉じる"><svg class="titlebar-icon"><use href="icons/ui.svg#x"></use></svg></span>';
    }
    const selected = tab.id === internalBrowserDisplayedTabId;
    const label = getInternalBrowserTabLabel(tab);
    // 変わっていない属性は書き直さない（読み上げソフトに同じタブを読み直させない）。
    const setAttribute = (name, value) => { if (element.getAttribute(name) !== value) element.setAttribute(name, value); };
    setAttribute('aria-selected', String(selected));
    setAttribute('tabindex', selected ? '0' : '-1');
    setAttribute('title', label);
    setAttribute('aria-label', tab.loading ? `${label}（読み込み中）` : label);
    const title = element.querySelector('.internal-browser-tab-title');
    if (title.textContent !== label) title.textContent = label;
    syncInternalBrowserTabIcon(element.querySelector('.internal-browser-tab-icon'), tab);
    if (element === cursor) cursor = cursor.nextElementSibling;
    else internalBrowserTabList.insertBefore(element, cursor);
  }
  for (const element of existing.values()) element.remove();
  const selectedElement = internalBrowserTabList.querySelector('[aria-selected="true"]');
  // 閉じたタブにフォーカスがあった場合は、次に選んだタブへ移す。
  if (hadFocus && !internalBrowserTabList.contains(document.activeElement)) selectedElement?.focus();
  if (scrollToSelected) selectedElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const newTab = internalBrowserSidebar.querySelector('.internal-browser-tab-new');
  const atLimit = internalBrowserTabs.length >= internalBrowserMaxTabs;
  if (atLimit && newTab === document.activeElement) selectedElement?.focus();
  newTab.disabled = atLimit;
  const newTabLabel = atLimit ? `新しいタブ（タブは ${internalBrowserMaxTabs} 個まで開けます）` : '新しいタブ';
  if (newTab.title !== newTabLabel) newTab.title = newTabLabel;
  if (newTab.getAttribute('aria-label') !== newTabLabel) newTab.setAttribute('aria-label', newTabLabel);
}

// ファビコンの位置に、読み込み中は回転する印、取得済みならファビコン、無ければ地球のアイコンを出す。
function syncInternalBrowserTabIcon(icon, tab) {
  // ファビコンは main が画像データ（data URL）に変えたものだけを表示する。
  const favicon = typeof tab.favicon === 'string' && /^data:image\//.test(tab.favicon) ? tab.favicon : '';
  const kind = tab.loading ? 'loading' : favicon ? 'favicon' : 'default';
  if (icon.dataset.kind === kind && (kind !== 'favicon' || icon.firstElementChild?.getAttribute('src') === favicon)) return;
  icon.dataset.kind = kind;
  if (kind === 'loading') icon.innerHTML = '<span class="internal-browser-tab-spinner"></span>';
  else if (kind === 'favicon') {
    const image = document.createElement('img');
    image.alt = '';
    image.src = favicon;
    icon.replaceChildren(image);
  } else icon.innerHTML = '<svg class="titlebar-icon"><use href="icons/ui.svg#globe"></use></svg>';
}

// 選んでいるタブを main に切り替えてもらう。表示の入れ替えは main からのタブ一覧の通知で行う。
function selectInternalBrowserTab(tabId) {
  if (tabId === internalBrowserDisplayedTabId) return;
  VKIpc.invoke('internal-browser:tab-select', tabId).catch(() => {});
}

// タブを閉じる。最後の 1 つを閉じたときは、サイドバーごと閉じてツールバーの切り替えボタンへフォーカスを戻す。
function closeInternalBrowserTab(tabId) {
  VKIpc.invoke('internal-browser:tab-close', tabId).then(result => {
    if (!result?.closedLast || !internalBrowserOpen) return;
    animateLayoutChange(() => {
      setInternalBrowserOpen(false);
      document.getElementById('internal-browser-toggle')?.focus();
    }, { direction: 'exit' });
  }).catch(() => {});
}

// 空の新しいタブを開き、URL 欄へフォーカスを置く。
function openNewInternalBrowserTab() {
  VKIpc.invoke('internal-browser:tab-new').then(tabId => {
    if (tabId === false) {
      announceInternalBrowserTabs(`タブは ${internalBrowserMaxTabs} 個まで開けます。使わないタブを閉じてから、もう一度開いてください。`);
      return;
    }
    if (tabId === internalBrowserDisplayedTabId) focusInternalBrowserToolbar();
  }).catch(() => {});
}

/**
 * 上限で新しいタブを開けなかったことを、そのタブのお知らせ欄に出す（url が空なら消す）。
 * 表示しているタブなら読み上げる。後ろのタブなら、そのタブを選んだときに出す。
 *
 * @param {number} tabId 案内を出すタブ
 * @param {string} url 開けなかった URL（外部ブラウザで開く対象）
 */
function setInternalBrowserTabLimit(tabId, url) {
  if (!Number.isSafeInteger(tabId)) return;
  getInternalBrowserTabRecord(tabId).limitUrl = typeof url === 'string' ? url : '';
  if (tabId !== internalBrowserDisplayedTabId) return;
  syncInternalBrowserTabLimitNotice();
  if (url) announceInternalBrowserTabs(`タブは ${internalBrowserMaxTabs} 個まで開けます。使わないタブを閉じてから、もう一度開いてください。`);
  if (internalBrowserOpen) syncInternalBrowserLayout();
}

function syncInternalBrowserTabLimitNotice() {
  const notice = internalBrowserSidebar.querySelector('.internal-browser-tab-limit');
  const url = internalBrowserDisplayedTabId === undefined ? '' : getInternalBrowserTabRecord(internalBrowserDisplayedTabId).limitUrl;
  // 外部ブラウザで開けるのは HTTP(S) の URL だけ。
  notice.querySelector('[data-action="tab-limit-external"]').hidden = !isSafeHttpUrl(url);
  if (url) notice.hidden = false;
  else if (!notice.hidden) hideInternalBrowserContent(notice);
}

VKIpc.on('internal-browser:tabs', applyInternalBrowserTabs);
// ⌘ + W（issue #649）。main はウィンドウを閉じずに止めてここへ知らせる。ページで押したときはそのタブを、
// タブの行・操作列で押したときは表示中のタブを閉じる。作業ペインなど、それ以外の場所では何もしない。
VKIpc.on('app:close-shortcut', ({ tabId } = {}) => {
  if (Number.isSafeInteger(tabId)) {
    closeInternalBrowserTab(tabId);
    return;
  }
  if (!internalBrowserOpen || !internalBrowserSidebar.contains(document.activeElement)) return;
  if (internalBrowserDisplayedTabId !== undefined) closeInternalBrowserTab(internalBrowserDisplayedTabId);
});
// ページ本体は別の WebContents のため、document の pointerdown / keydown に届かない。main が知らせた利用者の入力を同じ記録へつなぐ。
VKIpc.on('internal-browser:user-input', () => residentHandoff.noteDisplayChoice());
VKIpc.on('internal-browser:tab-limit', ({ tabId, url } = {}) => setInternalBrowserTabLimit(tabId, url));
// 起動時のタブ一覧は通知では届かない（画面の読み込み前に送られる）ため、取りに行く。
VKIpc.invoke('internal-browser:get-tabs').then(payload => { if (internalBrowserDisplayedTabId === undefined) applyInternalBrowserTabs(payload); }).catch(() => {});

internalBrowserTabList.addEventListener('click', event => {
  const element = event.target.closest('.internal-browser-tab');
  if (!element) return;
  const tabId = Number(element.dataset.tabId);
  if (event.target.closest('.internal-browser-tab-close')) closeInternalBrowserTab(tabId);
  else selectInternalBrowserTab(tabId);
});
// 中クリックで閉じる。押した時点の既定動作（自動スクロール）は止める。
internalBrowserTabList.addEventListener('mousedown', event => { if (event.button === 1 && event.target.closest('.internal-browser-tab')) event.preventDefault(); });
internalBrowserTabList.addEventListener('auxclick', event => {
  const element = event.target.closest('.internal-browser-tab');
  if (event.button !== 1 || !element) return;
  event.preventDefault();
  closeInternalBrowserTab(Number(element.dataset.tabId));
});
// ← → でタブ同士を移り（端では反対の端へ）、Home / End で先頭・末尾へ。Enter / Space で切り替え、Delete で閉じる。
internalBrowserTabList.addEventListener('keydown', event => {
  const element = event.target.closest('.internal-browser-tab');
  if (!element || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  const elements = [...internalBrowserTabList.querySelectorAll('.internal-browser-tab')];
  const index = elements.indexOf(element);
  let next = null;
  if (event.key === 'ArrowRight') next = elements[(index + 1) % elements.length];
  else if (event.key === 'ArrowLeft') next = elements[(index - 1 + elements.length) % elements.length];
  else if (event.key === 'Home') next = elements[0];
  else if (event.key === 'End') next = elements.at(-1);
  else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    selectInternalBrowserTab(Number(element.dataset.tabId));
    return;
  } else if (event.key === 'Delete') {
    event.preventDefault();
    closeInternalBrowserTab(Number(element.dataset.tabId));
    return;
  } else return;
  event.preventDefault();
  next.focus();
  next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
});
// 縦方向のホイールでも、はみ出したタブの行を横にスクロールできるようにする。
internalBrowserTabList.addEventListener('wheel', event => {
  if (internalBrowserTabList.scrollWidth <= internalBrowserTabList.clientWidth || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
  event.preventDefault();
  internalBrowserTabList.scrollLeft += event.deltaY;
}, { passive: false });
// サイドバーの幅が変わったとき、選んでいるタブがタブの行の表示範囲の外に残らないよう見える位置へ戻す。
// 幅を変える経路（つまみ・広く表示・ウィンドウの幅・全面表示）ごとに呼ばず、タブの行の幅の変化で拾う。
let internalBrowserTabListWidth = 0;
new ResizeObserver(() => {
  const width = internalBrowserTabList.clientWidth;
  // 閉じて幅が 0 になったときは何もしない（開き直したときの幅の変化で戻す）。
  if (!width || width === internalBrowserTabListWidth) return;
  internalBrowserTabListWidth = width;
  internalBrowserTabList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}).observe(internalBrowserTabList);

// ─── State ────────────────────────────────────────────────────────────────────
let tree = null;       // Layout tree root
let paneFocusMode = null; // { selectedId, stashedIds, originalOrder }。常駐の表示中は resident: true と colFr / rowFr / focusedPaneId を持つ（issue #730）
// ペイン D&D 中の状態（issue #40）。リサイズ用の dragState とは別変数で衝突回避。
//   - srcId: ドラッグ中のペイン id
//   - lastTargetId / lastDir: 直前フレームで描画したオーバーレイの対象と方向（再描画スキップ判定用）
let paneDragState = null;
// pane D&D 用の独自 MIME。既存のファイル D&D（パス挿入）と分岐するためのキー（issue #40）
const PANE_DRAG_MIME = 'application/x-vk-pane';
// 中央デッドゾーンの比率（issue #40）。0.2 = 中央 20% を無効ゾーンとして扱う
const PANE_DROP_DEADZONE = 0.2;
// terminals[paneId] のフィールド概要（status / runningTimer は issue #23 で追加）:
//   - waiting (bool): 内部判定用フラグ。PTY 出力が静止した時点で WAITING_PATTERNS に
//     ヒットすると true になる（静止ゲート / issue vektor-inc/vk-orchestrator#212）。
//     解除は「ユーザー入力（markPaneInput）」または「出力が流れている最中の判定で非マッチ」。
//     states.json 後方互換のために残してある（task-queue 等の外部連携が参照している）。
//   - externalWaiting (bool): 外部権威の入力待ちフラグ。POST /api/set-status の明示 push だけで更新。
//     自動入力・リサイズ・再描画では解除せず、waiting と OR で status に合流する。
//   - status ('idle'|'running'|'waiting'): 表示用の派生値。
//     waiting または externalWaiting が true なら 'waiting' を最優先。
//     どちらも false で直近 1500ms 以内に PTY 出力があり、かつ直近 200ms 以内に入力がなければ 'running'。
//     どちらでもなければ 'idle'（DOM 側で要素ごと非表示）。
//   - runningTimer (number|null): 'running' を 1500ms 後に 'idle' へ戻すための setTimeout id。
//     recomputeStatus() / bumpRunning() が張り直し、closePane() で必ず clearTimeout する。
let terminals = {};    // paneId -> { termId, term, fitAddon, element, cwd, cwdFull, waiting, status, runningTimer, lastLines, ... }
let focusedPaneId = null;
let dragState = null;
// URL のドラッグ選択判定用の状態（issue #385 レビュー指摘・HIGH-2）。xterm.js の
// Linkifier は mousedown 時点のリンクと mouseup 時点のリンクが一致するだけで activate
// を呼び、ポインタの移動量や選択の有無は一切見ない。これは「別々のリンクをまたぐ
// ドラッグ」だけでなく「同一リンクの中をなぞって選択する（＝ URL をコピーしようと
// する）」操作も満たしてしまうため、mousedown → mouseup の移動距離を自前で計測し、
// createTerminalLinkHandlers の wasDragged() 依存関数へ渡す（詳細は
// utils/terminalLinkPolicy.js の同依存関数の説明コメント参照）。
//
// しきい値は 4px。多くのブラウザ・OS の GUI ツールキットが「クリックとドラッグ開始」を
// 区別するのに使う一般的な目安（WebKit の DragController の既定しきい値に近い値）で、
// 実測に基づく厳密な最適値ではない。閾値を超えたのに実際は静止したままのクリックだった
// 場合の実害は「まれにクリックし直しが要る」程度で小さく、逆に閾値を大きくしすぎて
// ドラッグをクリック扱いしてしまう実害（誤って外部ブラウザが開く）の方が大きいため、
// 小さめ（＝ドラッグ判定側に倒れやすい）の値をあえて選んでいる。
//
// なぜ term.hasSelection() ではなく移動距離で判定するのか（レビュー指摘・LOW-A の
// 訂正版。詳しい理由づけは utils/terminalLinkPolicy.js の wasDragged() 依存関数の
// 説明コメント参照）: hasSelection() は xterm.js 内部の選択実装（将来変わりうる非公開の
// 詳細）に依存するのに対し、移動距離は自前の document capture リスナーだけで完結し
// xterm.js の内部実装に一切依存しない。距離計算そのもの（isDragDistance()）は
// utils/terminalLinkPolicy.js の純粋関数へ切り出し、ユニットテストで固定している
// （安藤の案・レビュー指摘・MEDIUM-B）。
const TERM_LINK_DRAG_THRESHOLD_PX = 4;
let lastMousedownClientPos = null;
let lastClickWasDrag = false;

// document への capture フェーズのリスナーにするのは、xterm.js 側のリスナー
// （ターミナルの描画要素＝ document の子孫へ登録される）より必ず先に発火させるため。
// capture フェーズは document → 子孫の順（上から下）へ完全に進み終えてから bubble
// フェーズが始まるため、document の capture リスナーは子孫側の登録順・登録タイミングに
// かかわらず常に先に走る。
document.addEventListener('mousedown', (event) => {
  lastMousedownClientPos = { x: event.clientX, y: event.clientY };
}, true);
document.addEventListener('mouseup', (event) => {
  lastClickWasDrag = isDragDistance(
    lastMousedownClientPos,
    { x: event.clientX, y: event.clientY },
    TERM_LINK_DRAG_THRESHOLD_PX
  );
}, true);

// status 判定で使う閾値（ms）。
//   - RUNNING_IDLE_TIMEOUT_MS: 最後の PTY 出力から何 ms 経ったら idle に戻すか
//   - RUNNING_INPUT_GUARD_MS:  入力直後（タイプ中）はエコー出力で running 扱いしないためのガード時間
//
// ⚠ RUNNING_IDLE_TIMEOUT_MS は waitingState.js の WAITING_QUIESCENCE_MS（1500ms）と
//   同値であることに意味がある。入力待ちの解除は「出力が流れている」ときにしか起きないが、
//   静止時間がこの値を超えると解除の瞬間に recentOutput が偽になり、running ではなく
//   idle を一瞬経由してバッジがちらつく。変更するときは必ず両方を見ること。
const RUNNING_IDLE_TIMEOUT_MS = 1500;
const RUNNING_INPUT_GUARD_MS = 200;

// ─── Agent room（issue #58） ────────────────────────────────────────────────
// config.json の `agentroom: true` のときだけ各ペイン下部にアコーディオンを表示する。
// 値は起動時に main プロセス（app:get-config）から取得する。
let agentRoomEnabled = false;
// 新規ペイン（＋ / 空グリッド「新規ペインを追加」）の既定挙動（issue #143）。
// 値は起動時に main（app:get-config）から取得する。保存後は main の定期監視で反映する。
let newPaneStartupDir = '';
let newPaneAutoLaunchClaude = false;
// 起動時の最初のペインだけが使う AI エンジン・モデル（issue #419）。既定は従来どおり Claude Code。
let initialPaneEngine = 'claude';
let initialPaneCodexModel = '';
let openInitialPane = false;
let setupShellStartup = false;
let setupShellInputUsed = false;
// ペインを閉じる時の確認（issue #184）。'never' | 'busy' | 'always'（既定 'busy'）。
// 値は起動時に main（app:get-config）から取得する。保存後は main の定期監視で反映する。
let confirmClosePref = 'busy';
// ペイン内 URL のメニュー表示条件。'click'（既定）か 'modifier'。
// 値は起動時に main（app:get-config）から取得する。保存後は main の定期監視で反映する。
let terminalLinkClickModePref = 'click';
let waitingExcludeCwdPatterns = [];
let commandsConfigured = false;
// 宣言的ウィジェットの中継ペイロード { widget, legacyNotice, commandsConfigured }。
let lastWidgetPayload = null;
let hasSeenFreshWidget = false;
let helpEntryEnabled = false;
let helpGuideOpening = null;
// セットアップ状況の一覧（issue #456）。組み込みのオプションがあるときだけ initApp が生成する。
// 無いとき（electron . ・zip 版）は null のままで、IPC も画面の要素も作らない。
let setupPanel = null;
// セットアップ用ペインのペイン ID。無い・閉じたあとは null。
let setupPaneId = null;
// セットアップ用ペインの種類。'claude' は Claude 付き、'plain' は Claude Code が無いときの素のシェル。
let setupPaneKind = null;
let startingSetupPane = false;
// 最初の render() が済むまでは、パネルの再配置要求で render() を呼ばない（ペインがまだ無いため）。
let initialRenderDone = false;
// 宣言的ウィジェットの共有描画コントローラ（renderer/widgetView.js）。初回描画時に生成する。
let widgetViewController = null;
// HTTP API（POST /api/agentroom）由来のルーム状態を、この TTL を超えたら「古い」と判断して
// PTY 出力ベースのフォールバック表示に切り替える（ms）。
const AGENTROOM_API_TTL_MS = 90000;

// staleness の再計算は毎描画で行い、閾値は宣言（widget.staleThresholdMs）から受ける。
// updatedAt が無い・宣言が無いときのフォールバック既定値（ハードコードのドメイン定数ではない）。
const WIDGET_STALE_FALLBACK_MS = widgetContract.DEFAULT_STALE_THRESHOLD_MS;
const TASKS_ELAPSED_TICK_MS = 30000;
// 反映待ちの1段目（警告）タイムアウト（ms）。この時間内に反映が確認できなくても、まだ
// エラーにはせず「時間がかかっています」表示へ切り替えるだけ（共有レンダラ widgetView.js
// 側の pendingTimeoutMs へ渡す）。エラー扱いにして再試行できるようにするのは2段目
// （pendingErrorTimeoutMs、共有レンダラの既定は5分）に達したとき。
const TASK_PENDING_TIMEOUT_MS = 30000;
// タスク一覧の再取得ボタン（issue #617）で、新しい一覧が届かないまま「取得中」を解除するまでの時間（ms）。
// オーケストレーターは依頼起点の取得を前回開始から 30 秒空けてまとめるため、それより長くとる。
const TASK_REFRESH_TIMEOUT_MS = 60000;
// タスクの開始ボタン（issue #622）で、startCommand が消えないまま「開始中…」を元に戻すまでの時間（ms）。
// 再取得ボタンと同じ待ち時間にそろえる。
const TASK_START_TIMEOUT_MS = 60000;
const TASK_REFRESH_LABEL = 'タスクを今すぐ再取得';
const TASK_REFRESH_BUSY_LABEL = 'タスクを再取得しています';
const TASK_REFRESH_FAILED_TEXT = 'タスクの再取得を依頼できませんでした';
// 再取得ボタンの取得中状態。ボタン生成時に作る（createTaskRefreshButton）。
let taskRefreshState = null;
// dual-write 期間: 新 tasks-widget.json が無く旧 tasks-view.json だけがある場合の後方互換注記。
const WIDGET_LEGACY_NOTICE_TEXT = 'orchestrator の更新が必要な可能性があります';

// 表示用と入力待ち判定用の画面は別々の上限で保持する。
const LASTLINES_MAX_LINES = 200;
const LASTLINES_MAX_CHARS = 24000;
const WAITING_SCAN_MAX_LINES = 80;
const WAITING_SCAN_MAX_CHARS = 8000;

// バックグラウンドサブエージェント数（issue #340）の判定に読む画面末尾の行数。
// Claude Code のフッター行（"bypass permissions on" 等）と「← N agents」ヒントは
// 画面下端の数行以内に収まるため、余裕を見て 20 行あれば十分。
const BACKGROUND_AGENTS_SCAN_LINES = 20;

// ─── ID generation ────────────────────────────────────────────────────────────
let _idCounter = 0;
const newId = () => `pane-${++_idCounter}`;

// ─── Terminal theme ────────────────────────────────────────────────────────────
const TERM_THEME = {
  background: '#0d1117',
  foreground: '#e6edf3',
  cursor: '#e6edf3',
  cursorAccent: '#0d1117',
  selectionBackground: '#3d444d',
  black: '#0d1117', brightBlack: '#6e7681',
  red: '#ff7b72', brightRed: '#ffa198',
  green: '#3fb950', brightGreen: '#56d364',
  yellow: '#d29922', brightYellow: '#e3b341',
  blue: '#58a6ff', brightBlue: '#79c0ff',
  magenta: '#bc8cff', brightMagenta: '#d2a8ff',
  cyan: '#39c5cf', brightCyan: '#56d4dd',
  white: '#b1bac4', brightWhite: '#f0f6fc',
};

// waiting 判定本体。PTY 出力のたびには呼ばず、scheduleWaitingCheck() が張るタイマー
// （静止到達 or 上限間隔）からのみ呼ばれる（issue vektor-inc/vk-orchestrator#212）。
// 判定時点で出力が流れているかどうかで解除の可否が変わるため、ここで静止を測る。
function checkWaiting(paneId) {
  const t = terminals[paneId];
  if (!t) return;
  t.waitingCheckTimer = null;
  t.waitingPendingSince = 0;
  const now = Date.now();
  const excluded = isWaitingCwdExcluded(t.cwdFull, waitingExcludeCwdPatterns);
  const quiescent = isOutputQuiescent({ now, lastOutputTime: t.lastOutputTime });
  // 静止評価は waitingLines（80 行ウィンドウ）全体、上限評価は前回の評価以降に届いた
  // 出力（recentLines）だけを見る。非管理ペインでは現在画面で作業中・発言者を補正する。
  const buffer = stripAnsiForDisplay((t.apiUrl ? selectWaitingBuffer : selectPaneWaitingBuffer)({
    engine: t.engine,
    agentGeneration: t.screenIdentifierGeneration ?? null,
    agentLifecycleState: t.agentLifecycleGeneration === t.screenIdentifierGeneration ? t.agentLifecycleState : null,
    quiescent,
    fullBuffer: t.waitingLines,
    recentBuffer: t.recentLines,
    liveScreen: (t.engine === 'codex' || !t.apiUrl)
      ? extractScreenLines(t.term?.buffer?.active, t.term?.rows)?.join('\n') : null,
  }));
  // findWaitingMatch は真偽値ではなく、一致箇所（前後の文脈込み）の文字列そのものを
  // 返す（issue #352）。バッファ内で最も後ろの一致（画面下端に最も近い、ライブな
  // 一致）を返すため、80 行バッファの先頭側に残る古いログ等を誤って根拠にしない
  // （安藤の指摘・再レビュー HIGH。findWaitingMatch 自体のコメント参照）。
  // 点灯の根拠を記録するため matchesWaiting ではなくこちらを使う。
  const matchText = findWaitingMatch(buffer);
  const matches = matchText !== null;
  // stripVolatileForKey は matchText（文脈込み）から数字（時刻・termId・カウンタ等の
  // 可変部分）だけを潰したもの。ビープの長期抑制の鍵（t.waitingOnsetKey）専用
  // （issue #352 の再レビュー・司と安藤の実測で発覚）。matchText をそのまま鍵にすると
  // 可変部分のせいで再点灯のたびに鍵が変わり長期抑制が効かない一方、正規表現の
  // 一致範囲そのもの（m[0]）まで丸めると判別力が無くなり内容の異なる本物の確認
  // どうしを同一視してしまう（詳細は stripVolatileForKey / WAITING_BEEP_REPEAT_SUPPRESS_MS
  // のコメント参照）。
  const matchKey = stripVolatileForKey(matchText);
  // 次回の上限評価は「ここから先に届いた出力」だけを対象にする。
  t.recentLines = '';
  t.recentScreen.reset();
  // 静止評価・非マッチ・かつ現在入力待ち中のときだけ、点灯根拠がまだ画面
  // （waitingLines）に見えるかを調べる。上の条件に当たらない呼び出しでは
  // nextWaitingState 側で使われないため計算を省く。
  //   照合先も補正済みの buffer にそろえ、除外した過去の発言で保持しない。
  const onsetStillVisible = (quiescent && !matches && t.waiting && t.waitingOnsetMatch)
    ? containsIgnoringWhitespace(buffer, t.waitingOnsetMatch)
    : undefined;
  const waiting = nextWaitingState({ prev: t.waiting, matches, excluded, quiescent, onsetStillVisible });
  const structuralWaiting = waiting && findManagedStructuralWaitingMatch(buffer) !== null;
  // 点灯根拠（t.waitingOnsetMatch / t.waitingOnsetKey）の更新ルール自体は
  // nextWaitingOnset（純粋関数）に委ねる。判断基準の詳細・#91 への影響が無い理由は
  // 同関数のコメント参照。ここでは backfill 用の再探索だけを行う。
  //
  // backfill: waiting = true で、かつ今回は「静止評価での新規マッチ」ではない
  // （matches && quiescent が成立しない）ときだけ、解除判定の照合先そのものである
  // t.waitingLines に対して直接再探索する。上限評価（quiescent = false）でのマッチ
  // 直後に出力が止まり、次の静止評価が recentLines と waitingLines の CR 上書きの
  // 食い違いで非マッチになるケース（安藤の指摘 MEDIUM と同根）で根拠が null に
  // 固定され続けるのを防ぐ（司の指摘・#352 の再レビュー）。
  // 管理外の AI ペインでは buffer は返答範囲に絞られるため、
  // この再探索の対象である t.waitingLines 全体とは異なる場合がある。
  let backfillText = null;
  let backfillKey = null;
  if (waiting && !(matches && quiescent)) {
    const backfillBuffer = stripAnsiForDisplay(t.waitingLines);
    backfillText = findWaitingMatch(backfillBuffer);
    backfillKey = backfillText !== null ? stripVolatileForKey(backfillText) : null;
  }
  const nextOnset = nextWaitingOnset({
    waiting,
    prevOnsetMatch: t.waitingOnsetMatch,
    prevOnsetKey: t.waitingOnsetKey,
    matches,
    quiescent,
    matchText,
    matchKey,
    backfillText,
    backfillKey,
  });
  t.waitingOnsetMatch = nextOnset.onsetMatch;
  t.waitingOnsetKey = nextOnset.onsetKey;
  const waitingBefore = t.waiting;
  const waitingChanged = waiting !== waitingBefore;
  const displayWaitingBefore = isPaneDisplayWaiting(t);
  t.structuralWaiting = structuralWaiting;
  if (waitingChanged) {
    t.waiting = waiting;
    if (waiting) {
      // 静止ゲートが効いていることを e2e から検証できるようにするための記録（issue #270）。
      // 記録するのは「点灯した時刻」と「その時点での lastOutputTime」という生の 2 値だけで、
      // 差分も quiescent の判定結果も持たせない。差分をここで計算すると、テストが
      // 「本番コード自身の結論」を読み返すだけになり、退行の検出力が消えるため。
      // なお e2e 側が観測時点で lastOutputTime を読む形にはできない。lastOutputTime は
      // 出力のたびに前進する（terminal:data ハンドラ）ので、点灯後に出力が届くと差分が
      // 縮み、意味のない値になる。点灯の瞬間にスナップショットする必要がある。
      t.localWaitingOnset = { at: now, lastOutputTime: t.lastOutputTime };
    }
    // NOTE: 解除時に表示用 lastLines と判定用 waitingLines は捨てない。解除が起きるのは
    // matches === false のときだけなので、判定用バッファには入力待ちと判定される文言が
    // 残っていない。捨てると直後の判定材料まで失うため保持する
    // （ユーザー入力による解除は文脈ごと変わるため、markPaneInput では従来どおり捨てる）。
    // 出力が流れている最中の解除では recentOutput が真になるので、idle を経由せず
    // そのまま 'running' へ遷移する（deriveStatus 参照）。
  }
  const displayWaiting = isPaneDisplayWaiting(t);
  if (waitingChanged || displayWaitingBefore !== displayWaiting) recomputeStatus(paneId);
  // 管理ペインは表示上の待ち、非管理ペインは従来のローカル待ちが立ち上がったときに
  // 通知音を鳴らす。解除と再検知が短時間で往復してもクールダウンで抑止する。
  if (shouldBeepForPaneWaiting({
    apiUrl: t.apiUrl,
    suppressWaiting: t.suppressWaiting,
    waitingBefore,
    waiting,
    displayWaitingBefore,
    displayWaiting,
  })) {
    // onsetMatch / lastBeepedOnsetMatch には t.waitingOnsetKey（stripVolatileForKey で
    // 数字を潰した後の文字列）を渡す。issue #352 の副作用対応（植草のレビュー）:
    // 疎な出力ペインは「点灯→押し出されて解除→同じ文言で再点灯」の点滅を起こし
    // 得るため、直前と同じ点灯根拠なら通常より長い猶予
    // （WAITING_BEEP_REPEAT_SUPPRESS_MS）で抑止する。
    // ⚠ t.waitingOnsetMatch（文脈そのまま。数字を潰していない）を渡してはいけない
    //   （司の実測で発覚した不具合）。vk-orchestrator の常駐ログは前後の文脈
    //   （termId 等）が毎回変わるため、数字を潰さない文字列を鍵にすると長期抑制が
    //   一度も適用されない（詳細は stripVolatileForKey / WAITING_BEEP_REPEAT_SUPPRESS_MS
    //   のコメント参照）。
    if (shouldBeepForWaiting({
      now,
      lastBeepAt: t.lastWaitingBeepAt,
      onsetMatch: t.waitingOnsetKey,
      lastBeepedOnsetMatch: t.lastBeepedOnsetKey,
    })) {
      t.lastWaitingBeepAt = now;
      t.lastBeepedOnsetKey = t.waitingOnsetKey;
      VKShell.beep();
    }
  }
  // 不変条件: バーストの最後の評価は必ず静止評価になる。
  //   上限（非静止）で走った評価はここで打ち止めにできない。この直後に出力が止まると
  //   次のタイマーを張る契機（terminal:data）が来ず、静止時点の評価が一度も走らないため、
  //   バーストの最後の瞬間に出ていた本物のプロンプトを取りこぼす。
  //   非静止で評価したときは必ず張り直し、静止に到達するまで追いかける。
  //   （張り直しの delay は「静止までの残り」= 必ず正なので、ここで無限ループはしない）
  if (!quiescent) scheduleWaitingCheck(paneId);
}

// 静止ゲート（issue vektor-inc/vk-orchestrator#212）。
// PTY 出力のたびにタイマーを張り直し、出力が止まってから判定する。
// 出力が止まらない場合でも、上限間隔ごとに必ず 1 回は判定が走る。
function scheduleWaitingCheck(paneId) {
  const t = terminals[paneId];
  if (!t) return;
  const now = Date.now();
  if (!t.waitingPendingSince) t.waitingPendingSince = now;
  const delay = waitingCheckDelayMs({
    now,
    lastOutputTime: t.lastOutputTime,
    pendingSince: t.waitingPendingSince,
  });
  clearWaitingCheckTimer(t);
  t.waitingCheckTimer = setTimeout(() => checkWaiting(paneId), delay);
}

function clearWaitingCheckTimer(t) {
  if (!t?.waitingCheckTimer) return;
  clearTimeout(t.waitingCheckTimer);
  t.waitingCheckTimer = null;
}

// 表示用・判定用の画面バッファへ PTY 出力を積む。
// issue #32: 判定用の直近 N 行が小さすぎると、Claude Code TUI のプロンプト枠や
// recap メッセージの再描画で本来の確認文が押し出されて検知できなくなる。
// 行数とトータル文字数の両方で上限を設けてメモリ膨張も防ぎつつ十分なウィンドウを確保する。
//
// issue #413: 処理済みの平文と生の出力を毎回つなぎ直して再生すると、チャンク境界で
// 途切れた SGR が文字として残り、カーソル位置も末尾に戻って描き直しが別の行に当たる。
// そのため画面状態（行・カーソル・未完のエスケープ列）を screen に持ち、届いたチャンク
// だけを適用する。切り詰めはカーソル行も同じだけずらす。戻り値は画面テキスト。
function appendScreenBuffer(screen, data, maxLines = LASTLINES_MAX_LINES, maxChars = LASTLINES_MAX_CHARS) {
  screen.write(data);
  screen.trim(maxLines, maxChars);
  return screen.text();
}

// バックグラウンドサブエージェント数（issue #340）を、xterm の画面バッファから
// 都度読み直して判定する。
//
// t.lastLines（appendScreenBuffer が積む表示用バッファ）ではなく、
// t.term.buffer.active（xterm が実際に画面へ描画している内容そのもの）を読む。
// 累積バッファには過去に流れた「← N agents」の描画が残り続けるため、素朴に
// 走査するとサブエージェント終了後もいつまでも古い数を返し、「終わると 0 に
// 戻る」という完了条件を満たせない（buffer.active は現在の画面そのものなので
// この問題が起きない）。
//
// 行の切り出し自体（末尾 BACKGROUND_AGENTS_SCAN_LINES 行への絞り込み・baseY
// クランプ・折り返し行の連結）は renderer/waitingState.js の extractScreenLines
// （純粋関数）へ委ね、判定も同ファイルの detectBackgroundAgents に委ねる。
// app.js 側は xterm オブジェクトを渡す配線と、例外の受け止めだけを担う。
//
// 安藤の指摘（MEDIUM-2）: readBackgroundAgents はこの setInterval ループで
// 初めて xterm 内部（buffer.active）へ触る呼び出しのため、想定外の例外で
// throw すると terminal:report-states 自体が送られなくなり、cachedStates が
// 凍結して lastOutputTime が古いまま固定される。司令塔が「出力が止まった＝
// 終了」と誤認する、この issue と同種の事故を別経路で起こしてしまうため、
// 必ず try/catch で受け止めて不明（null）側へフォールバックする。
// 安藤の指摘（LOW-1）: 存在チェック（t.term.buffer.active へのプロパティアクセス
// 連鎖）自体も try の外にあると、MEDIUM-2 で入れた例外の受け止めがその手前で
// 素通りしてしまう。存在チェックごと try の内側へ入れる。
function readBackgroundAgents(t) {
  try {
    if (!t || !t.term || !t.term.buffer || !t.term.buffer.active) return null;
    const lines = extractScreenLines(t.term.buffer.active, BACKGROUND_AGENTS_SCAN_LINES);
    if (lines === null) return null;
    return detectBackgroundAgents(lines.join('\n'));
  } catch (e) {
    return null;
  }
}

// 入力（ユーザー入力・ドロップ送信・API 送信）があったペインのローカル入力待ち状態を解除する。
// waiting の即時解除経路（もう一方は checkWaiting() の「出力が流れている最中の非マッチ」）。
// externalWaiting は外部の明示 false push だけで解除する。
function markPaneInput(paneId, { userInput = true, submitInput = false } = {}) {
  const t = terminals[paneId];
  if (!t) return;
  t.lastInputTime = Date.now();
  if (submitInput) t.lastSubmitInputAt = t.lastInputTime;
  if (userInput) {
    t.resizeRedrawAt = 0;
    t.lastUserInputAt = t.lastInputTime;
  }
  clearWaitingCheckTimer(t);
  t.waitingPendingSince = 0;
  // ユーザーが応答した後の入力待ちは「別の新しい確認」なので、クールダウンを持ち越さず
  // 必ず鳴らす。抑止したいのは入力を挟まない機械的な往復だけ。
  t.lastWaitingBeepAt = 0;
  // lastBeepedOnsetKey も同じ理由でリセットする。人が応答した以上、次にこのペインが
  // 入力待ちになったら（たとえ点灯根拠の文字列が偶然同じでも）新しい確認として扱い、
  // ビープの長期抑制（WAITING_BEEP_REPEAT_SUPPRESS_MS）を持ち越さない。
  t.lastBeepedOnsetKey = null;
  if (t.waiting) {
    t.waiting = false;
    t.structuralWaiting = false;
    // 表示用の lastLines は空にするが、アプリが画面を描き直さないと API から確認画面が
    // 見えなくなるため、次に文字の出力が届くまで API へ返す分を保持する（issue #623）。
    t.linesBeforeInput = selectReportedScreen({ lastLines: t.lastLines, linesBeforeInput: t.linesBeforeInput }).lastLines;
    t.linesBeforeInputGeneration = t.screenIdentifierGeneration;
    t.outputTailSinceInput = '';
    t.lastLines = '';
    t.lastScreen.reset();
    t.waitingLines = '';
    t.waitingScreen.reset();
    t.recentLines = '';
    t.recentScreen.reset();
    t.waitingOnsetMatch = null;
    t.waitingOnsetKey = null;
  }
  recomputeStatus(paneId);
}

// /api/states に返す画面の文字列と条件付き入力用の識別値を組で決める（issue #623）。
// 入力前に保持した画面を返す間は識別値を返さない（理由は selectReportedScreen 参照）。
function buildReportedScreen(t) {
  return selectReportedScreen({
    lastLines: t.lastLines,
    linesBeforeInput: t.linesBeforeInput,
    screenIdentifier: t.screenIdentifier,
    screenIdentifierGeneration: t.screenIdentifierGeneration,
  });
}

// 出力・エージェントの起動し直しで画面が入力前と変わったら、保持した入力前の画面を捨てる（issue #623）。
function updateLinesBeforeInput(t, { output = '', generation = null, restarted = false } = {}) {
  if (!t.linesBeforeInput) return;
  const generationChanged = restarted || (Number.isSafeInteger(generation)
    && Number.isSafeInteger(t.linesBeforeInputGeneration) && generation !== t.linesBeforeInputGeneration);
  const seen = t.outputTailSinceInput + output;
  t.linesBeforeInput = nextLinesBeforeInput({
    linesBeforeInput: t.linesBeforeInput,
    lastLines: t.lastLines,
    output: seen,
    generationChanged,
  });
  t.outputTailSinceInput = t.linesBeforeInput ? seen.slice(-SCREEN_ERASE_TAIL_CHARS) : '';
}

function clearRunningIdleTimer(t) {
  if (!t?.runningTimer) return;
  clearTimeout(t.runningTimer);
  t.runningTimer = null;
}

// running 表示の自動 idle 復帰タイマーを張り直す。
function armRunningIdleTimer(paneId) {
  const t = terminals[paneId];
  if (!t) return;
  clearRunningIdleTimer(t);
  t.runningTimer = setTimeout(() => {
    const cur = terminals[paneId];
    if (!cur) return;
    cur.runningTimer = null;
    // 出力が止まっても裏の作業があれば表示を保ち、API 用 status は再計算する。
    recomputeStatus(paneId);
  }, Math.max(1, RUNNING_IDLE_TIMEOUT_MS - (Date.now() - (t.lastOutputTime || 0)) + 1));
}

// status を waiting フラグ・外部権威フラグ・最終出力時刻・最終入力時刻から再計算してセットする。
// 派生フィールドのため、ここ以外から t.status を直接書き換えないこと。
// 戻り値: 中で updatePaneStatus を呼んだか（呼び出し元が二重に反映しないために使う）。
function recomputeStatus(paneId) {
  const t = terminals[paneId];
  if (!t) return false;
  const next = deriveStatus({
    localWaiting: t.waiting,
    externalWaiting: t.externalWaiting, suppressWaiting: t.suppressWaiting,
    now: Date.now(),
    lastOutputTime: t.lastOutputTime,
    lastInputTime: t.lastInputTime,
    runningIdleTimeoutMs: RUNNING_IDLE_TIMEOUT_MS,
    runningInputGuardMs: RUNNING_INPUT_GUARD_MS,
  });
  const displayWaiting = isPaneDisplayWaiting(t);
  const nextDisplay = deriveDisplayStatus({
    backgroundWorkRunning: t.backgroundWorkRunning,
    localWaiting: displayWaiting,
    externalWaiting: false,
    suppressWaiting: false,
    now: Date.now(),
    lastOutputTime: t.lastOutputTime,
    lastInputTime: t.lastInputTime,
    runningIdleTimeoutMs: RUNNING_IDLE_TIMEOUT_MS,
    runningInputGuardMs: RUNNING_INPUT_GUARD_MS,
  });
  if (next === 'running' || (nextDisplay === 'running' && !t.backgroundWorkRunning)) {
    armRunningIdleTimer(paneId);
  } else {
    clearRunningIdleTimer(t);
  }
  // status と displayStatus は、両方を確定してから1回だけ反映する（片方だけ新しい途中の状態でバッジを描き、読み上げない）。
  const updated = next !== t.status || nextDisplay !== t.displayStatus;
  t.status = next;
  t.displayStatus = nextDisplay;
  if (updated) updatePaneStatus(paneId);
  return updated;
}

function isPaneDisplayWaiting(t) {
  if (!t) return false;
  return deriveDisplayWaiting({
    localWaiting: t.waiting,
    structuralWaiting: t.structuralWaiting,
    externalWaiting: t.externalWaiting, suppressWaiting: t.suppressWaiting,
    apiUrl: t.apiUrl,
  });
}

// PTY 出力があったときに呼ぶ。入力直後でなければ API 用・表示用 status を再計算し、
// running があれば 1500ms 後に idle へ戻すタイマーを張り直す（polling 不要）。
function bumpRunning(paneId) {
  const t = terminals[paneId];
  if (!t) return;
  const now = Date.now();
  const recentInput = now - (t.lastInputTime || 0) <= RUNNING_INPUT_GUARD_MS;
  // 入力直後（タイプ中のエコー）は running と見なさない。idle のまま据え置く。
  if (recentInput) return;
  recomputeStatus(paneId);
}

// ─── Create terminal ──────────────────────────────────────────────────────────
// options.noClaude が true の場合、main 側で claude の自動起動をスキップする。
// 未指定の場合は main 側のグローバル設定（CLI フラグ）にフォールバックする。
// options.engine が指定されていれば main 側でそのエンジンを起動する（未指定なら claude。issue #367）。
// options.model が指定されていれば main 側で選択エンジンをそのモデルで起動する。
async function createTerminal(paneId, cwd, options = {}, createdResult = null) {
  const result = createdResult || await VKIpc.invoke('terminal:create', cwd || null, options);
  const { id: termId, cwd: initialCwd, engine: resolvedEngine } = result;

  // OSC 8 リンクも通常の URL と同じクリック判定と開き先メニューへ渡す。
  // Codex の出力に含まれる OSC 8 は xterm.js 内蔵プロバイダが優先して扱うため、
  // 独自 LinkProvider だけでは選択メニューを通らない。
  const terminalLinkHandlers = createTerminalLinkHandlers({
    openUrl: openTerminalLinkUrl,
    showTooltip: showTermLinkTooltip,
    hideTooltip: hideTermLinkTooltip,
    isMac: IS_MAC_PLATFORM,
    getClickMode: () => terminalLinkClickModePref,
    wasDragged: () => lastClickWasDrag,
  });
  const term = new Terminal({
    fontFamily: 'Menlo, Monaco, "Courier New", monospace',
    fontSize: 13,
    lineHeight: 1.2,
    theme: TERM_THEME,
    cursorBlink: true,
    scrollback: 10000,
    allowTransparency: false,
    macOptionIsMeta: true,
    linkHandler: terminalLinkHandlers,
  });

  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);

  // ペイン内 URL のクリック対応（issue #349 → #385）。破棄は term.dispose() 側に
  // 任せる（xterm.js 本体の LinkProviderService は Terminal の disposal 時に登録済み
  // プロバイダを自動でクリアするため、fitAddon 同様ここで個別に dispose() を呼ぶ必要は無い）。
  // isMac は明示的に IS_MAC_PLATFORM を渡す（安藤レビュー指摘・LOW）。省略すると
  // isLinkOpenModifierPressed 側が呼び出しのたびに isMacPlatform() を再評価する一方、
  // ツールチップの文言（TERM_LINK_MODIFIER_LABEL）はキャッシュ済みの IS_MAC_PLATFORM を
  // 使っており、「実際に見ている修飾キー」と「表示している修飾キー」の判定元が
  // 2 箇所に分かれてしまう。値は実行中変わらないため実害は無いが、出所を 1 本化する。
  // リンクは直接開かず openTerminalLinkUrl の選択メニューへ渡す。
  // OSC 8 と通常 URL は同じハンドラを共有する。
  // getClickMode は実行時に terminalLinkClickModePref（生きたグローバル変数）を読む関数で
  // 渡す。ツールチップ文言（termLinkTooltipMessage）も同じ変数を実行時に読んでおり、
  // 参照経路を1本化するため、生成時点の固定値スナップショットは渡さない。
  term.registerLinkProvider(createTerminalLinkProvider(term, terminalLinkHandlers));

  // OSC 0 / OSC 2 のタイトル変更を購読してペイン上部のタスクタイトル行に反映する。
  // 例: `printf '\033]0;ビルド中\007'` をシェルで実行すると "ビルド中" がここに表示される。
  // ここで書き込むのは OSC 由来の taskTitle のみ。API（POST /api/set-title）由来の
  // apiTitle が設定されている間はそちらが優先表示される（updatePaneTitle 参照）。
  term.onTitleChange((title) => {
    const t = terminals[paneId];
    if (!t) return;
    t.taskTitle = title || '';
    updatePaneTitle(paneId);
    schedulePaneLayoutSave();
  });

  // 共通の入力送信ヘルパー（waiting バッジのクリアを含む）
  // kind: 'paste' は、端末への貼り付けイベント（xterm が onData へ 1 回で渡す）から来た入力。引き継ぎ（#731）の入力の預かりだけが使い、PTY へ渡す内容は変えない。
  function sendTerminalInput(data, kind) {
    if (kind === 'paste') VKIpc.send('terminal:input', termId, data, 'paste');
    else VKIpc.send('terminal:input', termId, data);
    markPaneInput(paneId, { userInput: window.VKTerminalUserInput.containsUserTerminalInput(data),
      submitInput: window.VKTerminalUserInput.isSubmitTerminalInput(data, { kind }) });
  }

  // Shift+Enter を改行として送信（Claude Code の keybindings.json 対応）
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.key === 'Enter' && ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      if (ev.type === 'keydown') {
        // CSI u エンコーディングで Shift+Enter を送信
        sendTerminalInput('\x1b[13;2u');
      }
      return false; // keydown / keypress 両方でデフォルト処理を抑止
    }
    return true;
  });

  const element = document.createElement('div');
  element.className = 'term-viewport';
  // NOTE: term.open(element) is called later, after element is attached to DOM

  // IME 合成開始時にビューポートを最下部（入力行）へスクロールし、カーソルを可視領域に入れる。
  // xterm の updateCompositionElements() は isCursorInViewport（ybase+y-ydisp が可視範囲内）が
  // 真のときだけ .xterm-helper-textarea をカーソル位置へ動かすため、通常バッファのシェルで
  // スクロールアップしたまま日本語入力を始めると textarea が画面外の既定位置に残り、変換候補
  // ウィンドウが入力行から離れた場所に出てしまう。これを防ぐ防御的措置（claude 等の代替バッファ
  // アプリでは ydisp=0 で常に可視のため no-op）。祖先要素の capture フェーズで拾うことで xterm
  // 自身の textarea ハンドラより先にスクロールを確定させる。
  // ※「変換候補がペイン左上に出る」不具合の本因は xterm.css の読み込み失敗（ファイル冒頭の
  //   「xterm.css の注入」コメント参照）であり、このリスナはその修正ではない。
  element.addEventListener('compositionstart', () => {
    try { term.scrollToBottom(); } catch (_e) {}
    if (terminals[paneId]) terminals[paneId].composing = true; // 引き継ぎ（#731）は変換中には始めず、段階 1/2 では取りやめる。
    if (terminals[paneId]?.termId) VKIpc.send('terminal:composition', terminals[paneId].termId, true); // 本体へも即座に知らせる（常駐の旧 CLI を終了する直前の照合と、ほかのペインからの送信が変換中に貼り付けないための照合に使う）。作業ペインにも送る。
  }, true);
  element.addEventListener('compositionend', () => {
    if (terminals[paneId]) terminals[paneId].composing = false;
    if (terminals[paneId]?.termId) VKIpc.send('terminal:composition', terminals[paneId].termId, false);
  }, true);

  // 貼り付けイベントの出所の識別（#731）。xterm は貼り付けを同じイベントの処理の中で onData へ渡すため、その間だけ印を立てる。
  let pasteEventActive = false;
  element.addEventListener('paste', () => {
    pasteEventActive = true;
    setTimeout(() => { pasteEventActive = false; }, 0);
  }, true);

  // 利用者の打鍵・貼り付け（引き継ぎ #731）。onData には端末の自動応答も流れるため、要素のイベントで拾い、引き継ぎで預からなかった入力の知らせを下ろす。
  const noteUserTerminalInput = () => {
    const entry = terminals[paneId];
    if (!entry?.resident || !entry.termId) return;
    const agentId = residentSidebar?.agentIdForTermId(entry.termId);
    if (agentId && residentHandoffDrafts.has(agentId)) residentHandoffDrafts.get(agentId).acknowledgeInput('key');
  };
  element.addEventListener('keydown', ev => { if (ResidentHandoffView.isUserKeystroke(ev)) noteUserTerminalInput(); }, true);
  element.addEventListener('paste', noteUserTerminalInput, true);

  // Input: terminal -> pty
  term.onData((data) => {
    sendTerminalInput(data, pasteEventActive ? 'paste' : undefined);
  });

  const shortCwd = formatCwd(initialCwd);

  terminals[paneId] = {
    termId,
    term,
    fitAddon,
    element,
    opened: false,
    cwd: shortCwd,
    cwdFull: initialCwd,
    // engine: このペインが実際に起動した（または起動しようとした）AI エンジン
    // （issue #394）。作成時は main 側の terminal:create が isValidEngine で検証・
    // 解決した値（未指定・不正値は 'claude'）を保持し、その後 POST /api/restart-agent で
    // engine が入れ替わった場合は terminal:engine-changed ハンドラが追従させる（安藤
    // レビュー指摘・MEDIUM）。追加・分割操作で操作元ペイン・現在選択中のペインの engine を
    // 新ペインへ引き継ぐための唯一の情報源として使う（withInheritedEngine 参照）。
    // `|| 'claude'` は到達しないはずの防御的フォールバック（main が契約どおり
    // resolvedEngine を返す限り常に 'claude' か 'codex' の文字列であり、falsy にはならない）。
    // 呼び出し契約が将来崩れて main が engine を返さなくなった場合に、undefined を
    // そのまま保持して以降の引き継ぎが壊れる（addPane/splitPane に engine: undefined が
    // 渡り、main 側の型チェックに弾かれるだけならまだしも、意図と違う値が混入する余地を
    // 残す）事故を避けるための保険として残している。既定値 'claude' が main.js の
    // resolvedEngine（isValidEngine(options.engine) ? options.engine : 'claude'）と
    // そろえる。
    engine: resolvedEngine || 'claude',
    createdByAutomation: options.createdByAutomation === true,
    // 常駐エージェントのペイン（issue #730）。main が所有権から判定した値で、閉じる保護（lock）とは別に持つ。
    // グリッド・格納一覧には置かず、常駐のカードから表示するときだけグリッドへ出す。
    resident: options.resident === true,
    // 常駐の保護はあるがカードから開けないため、通常の並びで閉じられないようにしている印（residentPlacement）。
    residentCloseHeld: options.residentCloseHeld === true,
    waiting: false,
    structuralWaiting: false,
    // externalWaiting: オーケストレーター等が POST /api/set-status で明示 push する外部権威の入力待ちフラグ。
    // ローカル PTY 検知(waiting)と OR で status に合流する。markPaneInput / リサイズ / 再描画 /
    // 自動入力では解除されず、明示的な false push でのみ解除される。
    externalWaiting: false,
    suppressWaiting: false,
    // status: 表示用ステータス。issue #23 で追加。
    // 初期値 'idle' は何も表示しない（.pane-status[data-status="idle"] は display:none）。
    status: 'idle',
    // runningTimer: 'running' を 1500ms 後に 'idle' に戻すタイマー id。
    // recomputeStatus() / bumpRunning() が張り直す。closePane() で必ず clearTimeout する。
    runningTimer: null,
    // waitingCheckTimer: 静止ゲートの判定タイマー id（issue vektor-inc/vk-orchestrator#212）。
    //   PTY 出力のたびに張り直し、出力が止まった時点（または上限間隔ごと）に
    //   checkWaiting() を走らせる。closePane() / initApp() で必ず clearTimeout する。
    // waitingPendingSince: 前回の判定以降、最初に出力を受け取った時刻。
    //   判定間隔の上限（WAITING_MAX_EVAL_INTERVAL_MS）の起点。
    // lastWaitingBeepAt: 最後に入力待ちのビープを鳴らした時刻（連続再生の抑止）。
    // localWaitingOnset: ローカル判定（checkWaiting）で waiting が false → true に転じた
    //   瞬間のスナップショット { at, lastOutputTime }（issue #270）。e2e から静止ゲートの
    //   実効を確かめるためだけの記録で、アプリの挙動には一切使わない。未点灯なら null、
    //   再点灯のたびに上書きする（解除時のクリアは不要 = 次の点灯で必ず上書きされる）。
    // waitingOnsetMatch: 現在の waiting=true の根拠になっている実際のマッチ文字列
    //   （findWaitingMatch の返り値。前後の文脈込み）。localWaitingOnset とは違い、
    //   checkWaiting() の解除判定そのものに使う実体（issue #352）。
    //   静止評価・非マッチのときにこの文字列が waitingLines から空白無視で見えなくなって
    //   いれば自動解除する。マッチするたびに最新の文字列へ更新し、waiting が false に
    //   戻ったら（除外・上限評価での解除・onsetStillVisible による解除・markPaneInput
    //   のいずれでも）null に戻す。根拠が未記録のまま waiting=true が続く場合は
    //   checkWaiting() が毎回 t.waitingLines への再探索（backfill）を試み、拾えた時点で
    //   ここに記録する（司の指摘・#352 の再レビュー。詳細は checkWaiting 内のコメント
    //   参照）。
    // waitingOnsetKey: waitingOnsetMatch と同じタイミングで更新する、
    //   stripVolatileForKey(waitingOnsetMatch)（数字だけを潰した文字列）。
    //   ビープの長期抑制（lastBeepedOnsetKey との比較）専用（issue #352 の再レビュー・
    //   司と安藤の実測で発覚）。waitingOnsetMatch をそのまま抑制の鍵にすると、
    //   vk-orchestrator の常駐ログのように前後の文脈（termId 等）が毎回変わる出力で
    //   鍵も毎回変わり長期抑制が一度も適用されない。一方、数字を潰すだけでなく
    //   正規表現の一致範囲そのもの（m[0]）まで丸めると判別力が無くなり、内容の
    //   異なる本物の確認どうしを同一視してしまう（stripVolatileForKey のコメント参照）。
    // lastBeepedOnsetKey: 直前にビープを鳴らしたときの waitingOnsetKey のスナップ
    //   ショット（issue #352・植草のレビュー）。次にビープが必要になったとき、今回の
    //   waitingOnsetKey と空白・罫線を無視して同一なら「同じ誤検知の点滅」とみなし、
    //   通常より長い猶予（WAITING_BEEP_REPEAT_SUPPRESS_MS）で抑止する
    //   （shouldBeepForWaiting 参照）。markPaneInput で null に戻す。
    waitingCheckTimer: null,
    waitingPendingSince: 0,
    lastWaitingBeepAt: 0,
    localWaitingOnset: null,
    waitingOnsetMatch: null,
    waitingOnsetKey: null,
    lastBeepedOnsetKey: null,
    lastLines: '',
    waitingLines: '',
    // linesBeforeInput: 入力待ちへの入力で lastLines を空にしたとき、その直前の lastLines を
    //   保持する（issue #623）。/api/states は新しい出力で lastLines に文字が入るまでこちらを返す
    //   （selectReportedScreen 参照）。入力待ちの判定には使わない。
    //   画面の文字の消去・エージェントの起動し直しでも捨てる（updateLinesBeforeInput 参照）。
    linesBeforeInput: '',
    // linesBeforeInputGeneration: linesBeforeInput を保持したときのエージェントの世代。
    linesBeforeInputGeneration: null,
    // outputTailSinceInput: linesBeforeInput の保持中に届いた出力の末尾（チャンク境界で分かれた消去の制御列を拾う）。
    outputTailSinceInput: '',
    // main が terminal:data と同時に渡す、現在の lastLines に対応した条件付き入力用の識別値。
    screenIdentifier: null,
    screenIdentifierGeneration: null,
    agentLifecycleState: null,
    agentLifecycleGeneration: null,
    // 表示用・判定用・上限評価用の画面状態（カーソル位置・未完のエスケープ列を保持）。
    //   対応する文字列を空にするときは必ず一緒に reset() する。
    lastScreen: createDisplayScreen(),
    waitingScreen: createDisplayScreen(),
    recentScreen: createDisplayScreen(),
    // recentLines: 前回の waiting 評価以降に届いた出力だけを貯めるバッファ。
    //   上限評価（出力が流れている最中の判定）で使う。waitingLines と同じ上限でトリムする。
    recentLines: '',
    lastOutputTime: Date.now(),
    lastInputTime: 0,
    lastSubmitInputAt: 0,
    // taskTitle: xterm の OSC 0/2 由来のタイトル（claude TUI 等が継続的に発行する）
    // apiTitle:  HTTP API（POST /api/set-title）で明示的にセットされたタイトル
    // apiUrl:    HTTP API（POST /api/set-title）で渡された URL（issue #29）。
    //            apiTitle が表示されているときのみ、タイトル全体をリンク化する。
    //            taskTitle（OSC 由来）の表示時は URL を一切表示しない。
    // apiPrUrl:  HTTP API（POST /api/set-title）で渡された PR URL（issue #44）。
    //            タスクタイトル行の右側に独立した [ PR ↗ ] ボタンとして表示する。
    //            apiTitle / taskTitle のいずれが表示中でも常時表示する（採用: 案A）。
    // 表示時は apiTitle を優先し、空のときに taskTitle へフォールバックする。
    // これにより task-queue 等が指定した issue タイトルが OSC 由来の文字列で
    // 上書きされなくなる（issue #22）。
    taskTitle: '',
    apiTitle: '',
    workTitle: result.workTitle || '', workKey: result.workKey || '',
    apiUrl: '',
    apiPrUrl: '',
    // apiPrMerged: HTTP API（POST /api/set-title）で渡された PR のマージ済み状態。
    apiPrMerged: false,
    // apiWaitingMerge（issue #363）: HTTP API（POST /api/set-title）で渡された
    // PR のマージ待ち状態。ワイヤ上のフィールド名は送信側（vk-orchestrator#389）の
    // 実装に合わせて `waitingMerge`（`prWaitingMerge` ではない）。
    // apiPrMerged が true のときはこちらより優先される
    // （マージ済みが最終状態のため。優先順位の実装は getPrBadgePresentation 側）。
    apiWaitingMerge: false,
    // apiPaneNote（issue #536）: HTTP API（POST /api/set-title）で渡されたペインの注記
    // 'watching'（見守り中）/ 'done'（完了）/ null。ラベルの文言と色だけを差し替える
    // （計算上の状態 displayStatus には影響しない）。
    apiPaneNote: null,
    // agentRoom（issue #58）: POST /api/agentroom で受け取ったルーム状態 { name: state }。
    //   null のままなら API 未通知。API が古い（AGENTROOM_API_TTL_MS 超過）場合は
    //   resolveRoomAgents() が PTY 出力ベースのフォールバック表示に切り替える。
    // agentRoomUpdatedAt: 最後に API でルーム状態を受け取った時刻（鮮度判定用）。
    // agentRoomOpen: アコーディオンの開閉状態（再 render をまたいで保持）。
    agentRoom: null,
    agentRoomUpdatedAt: 0,
    agentRoomOpen: false,
    lock: null,
  };

  return paneId;
}

function formatCwd(fullPath) {
  if (!fullPath) return '~';
  const home = fullPath.match(/^(\/Users\/[^/]+)/)?.[1] || '';
  const relative = home ? fullPath.replace(home, '~') : fullPath;
  const parts = relative.split('/').filter(Boolean);
  if (parts.length <= 3) return relative || '/';
  return '~/' + parts.slice(-2).join('/');
}

// ─── HTML escape helpers ──────────────────────────────────────────────────────
// renderLeaf() などで innerHTML テンプレートリテラルに外部由来の文字列を挿入する際の
// XSS 対策ヘルパー（issue #39）。
//
// なぜ必要か:
//   - cwd は OS ファイルシステム由来（通常は安全だがディレクトリ名に `"` や `<` を含めることは技術的に可能）
//   - statusAriaLabel は現状内部状態のみだが、将来 API 連携等で外部入力と統合される可能性があるため
//     防御的にエスケープしておく
//
// 設計方針:
//   - escText: テキストコンテンツ用（`<`, `>`, `&` をエスケープ）
//   - escAttr: 属性値用（`<`, `>`, `&`, `"`, `'` をエスケープ。属性は常にダブルクォートで囲む前提）
//   - 入力が文字列でない場合は空文字を返す（null/undefined の安全側フォールバック）
//   - 既知の安全な静的リテラル（ボタンの title 属性など）には適用しない（差分最小化）
function escText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escAttr(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─── IPC: data from pty ───────────────────────────────────────────────────────
// 出力の無い PTY 書き込みの後に main が静止を確認して採り直した識別値（issue #517）。
// main は先に送った terminal:data の後にこれを送るため、lastLines は既に最新の出力まで反映済みで、
// 新しい識別値と画面内容は食い違わない。
VKIpc.on('terminal:screen-refresh', (id, screenSnapshot) => {
  const paneId = Object.keys(terminals).find(k => terminals[k]?.termId === id);
  if (!paneId || !terminals[paneId]) return;
  if (screenSnapshot && typeof screenSnapshot.screenIdentifier === 'string'
    && Number.isSafeInteger(screenSnapshot.agentGeneration)) {
    terminals[paneId].screenIdentifier = screenSnapshot.screenIdentifier;
    terminals[paneId].screenIdentifierGeneration = screenSnapshot.agentGeneration;
  }
});

/** 復元の流し直しを、見守りの作業開始と取り違えないための印を付ける。 */
function markRestoredPaneRedraw(t, pending = false) {
  if (!t) return;
  t.resizeRedrawAt = Date.now();
  t.resizeRedrawOnly = true;
  t.restoreReplayPending = pending;
}

// tmux の履歴取得は順番待ちになるため、流し直す直前に印の起点を取り直す。
VKIpc.on('terminal:replay-start', id => {
  markRestoredPaneRedraw(Object.values(terminals).find(t => t.termId === id));
});

// xterm の非同期描画キューを通過してから、識別値と現在画面を一緒に返す。
VKIpc.on('terminal:pane-screen-request', (requestId, id, expected) => {
  const t = Object.values(terminals).find(value => value?.termId === id);
  if (!t) { VKIpc.send('terminal:pane-screen-response', requestId, null); return; }
  t.term.write('', () => {
    if (t.screenIdentifier !== expected.screenIdentifier || t.screenIdentifierGeneration !== expected.agentGeneration) {
      VKIpc.send('terminal:pane-screen-response', requestId, null); return;
    }
    VKIpc.send('terminal:pane-screen-response', requestId, {
      ...window.VKPaneSnapshot.capturePaneScreen(t.term),
      engine: t.engine, status: t.status || 'idle', displayStatus: t.displayStatus || 'idle',
      waiting: t.waiting, structuralWaiting: t.structuralWaiting, externalWaiting: t.externalWaiting, suppressWaiting: t.suppressWaiting,
      backgroundWorkRunning: t.backgroundWorkRunning, lastOutputTime: t.lastOutputTime,
      // 常駐エージェントの引き継ぎ（#731）が、始めてよいかの判断に使う値。入力の最後の時刻・変換中か・利用者に見えているか（しまっているペインは待たずに始める）。
      lastInputTime: t.lastInputTime, composing: t.composing === true, visible: isPaneVisibleForHandoff(t),
      screenIdentifier: expected.screenIdentifier, screenIdentifierGeneration: expected.agentGeneration,
    });
  });
});

// 生存状態を専用の世代と一緒に受け取る。
VKIpc.on('terminal:agent-lifecycles', states => {
  const byId = new Map(states.map(state => [String(state.id), state]));
  for (const [paneId, t] of Object.entries(terminals)) {
    const current = byId.get(String(t.termId));
    const state = current?.state ?? null;
    const generation = current?.generation ?? null;
    if (t.agentLifecycleState === state && t.agentLifecycleGeneration === generation) continue;
    t.agentLifecycleState = state;
    t.agentLifecycleGeneration = generation;
    if (!t.apiUrl) scheduleWaitingCheck(paneId);
  }
});

// AI の自動起動の取りやめは、ペインの中の表示が消えても読めるよう、閉じるまで画面の隅に出す。
VKIpc.on('terminal:launch-cancelled', (id, { resident, message }) => {
  // 通常のペインは見出しの番号、常駐エージェントは名前で、どれの案内かを示す。
  let prefix = `${getPaneIdBadgeLabel(id)}：`;
  if (resident) {
    const name = residentSidebar?.definitionForTermId(id)?.name;
    prefix = name ? `常駐エージェント「${name}」：` : '常駐エージェント：';
  }
  showGenericToast(prefix + message, 'default', { persistent: true, key: 'launch-cancelled' });
});

VKIpc.on('terminal:data', (id, data, screenSnapshot) => {
  const paneId = Object.keys(terminals).find(k => terminals[k]?.termId === id);
  if (!paneId || !terminals[paneId]) return;

  const t = terminals[paneId];
  t.term.write(data);

  // シェルの作業フォルダの通知（OSC 7）。複数あれば最後のもの、チャンクの境界で切れたものも読む（issue #649）。
  if (!t.cwdReportReader) t.cwdReportReader = createCwdReportReader();
  const fullPath = t.cwdReportReader.feed(data);
  if (fullPath) {
    t.cwdFull = fullPath;
    t.cwd = formatCwd(fullPath);
    updatePaneCwd(paneId, t.cwd);
  }

  // 表示用と入力待ち判定用の画面へ、それぞれの上限で出力を積む。
  t.lastLines = appendScreenBuffer(t.lastScreen, data);
  t.waitingLines = appendScreenBuffer(t.waitingScreen, data, WAITING_SCAN_MAX_LINES, WAITING_SCAN_MAX_CHARS);
  // アプリが入力後の画面を描き始めたら・画面を消したら、入力前に保持した内容は返さない（issue #623）。
  updateLinesBeforeInput(t, {
    output: data,
    generation: Number.isSafeInteger(screenSnapshot?.agentGeneration) ? screenSnapshot.agentGeneration : null,
  });
  if (screenSnapshot && typeof screenSnapshot.screenIdentifier === 'string'
    && Number.isSafeInteger(screenSnapshot.agentGeneration)) {
    t.screenIdentifier = screenSnapshot.screenIdentifier;
    t.screenIdentifierGeneration = screenSnapshot.agentGeneration;
  }
  t.agentLifecycleState = screenSnapshot?.agentLifecycleState ?? null;
  t.agentLifecycleGeneration = screenSnapshot?.agentGeneration ?? null;
  // 上限評価（出力が流れている最中の判定）用に、前回の評価以降の出力も別に貯める。
  // checkWaiting() が評価のたびにリセットする（issue vektor-inc/vk-orchestrator#212）。
  t.recentLines = appendScreenBuffer(t.recentScreen, data, WAITING_SCAN_MAX_LINES, WAITING_SCAN_MAX_CHARS);
  t.lastOutputTime = Date.now();
  t.resizeRedrawOnly = isResizeRedrawOnly({ now: t.lastOutputTime, resizeRedrawAt: t.resizeRedrawAt });
  // フォーカス通知による一時的な idle を、作業停止と取り違えない。
  const inInputGuard = t.lastOutputTime - (t.lastInputTime || 0) <= RUNNING_INPUT_GUARD_MS;
  const wasWorking = t.lastOutputTime - (t.lastWorkOutputAt || 0) <= RUNNING_IDLE_TIMEOUT_MS;
  if (!t.resizeRedrawOnly && (!inInputGuard || wasWorking)) t.lastWorkOutputAt = t.lastOutputTime;
  // 判定は出力が静止してから行う（即時判定はしない）。
  scheduleWaitingCheck(paneId);
  // 出力があったので API 用・表示用の running を再計算する（入力直後はスキップ）。
  bumpRunning(paneId);
});

VKIpc.on('terminal:exit', (id) => {
  const paneId = Object.keys(terminals).find(k => terminals[k]?.termId === id);
  // 本体からの終了通知では画面だけを片付ける。同じ番号で登録し直したペインへ、終了の指示を返さない。
  if (paneId) closePane(paneId, { force: true, terminateBackend: false });
});

// ─── DOM updates (without full re-render) ────────────────────────────────────
function updatePaneCwd(paneId, cwd) {
  schedulePaneLayoutSave();
  const el = document.querySelector(`.pane[data-id="${paneId}"] .pane-cwd`);
  if (el) el.textContent = cwd;
  // 格納中のコンパクト表示の cwd も同期する（issue #89）。
  const stashCwd = document.querySelector(`.stash-item[data-id="${paneId}"] .stash-item-cwd`);
  if (stashCwd) {
    stashCwd.textContent = cwd;
    stashCwd.title = cwd;
  }
}

// API（POST /api/set-title）由来のタイトルを最優先で表示し、未設定なら OSC 0/2 由来の
// taskTitle にフォールバックする。空文字を API に送れば apiTitle がクリアされ、OSC
// タイトルがそのまま見えるようになる（後方互換）。
function getDisplayTitle(t) {
  if (!t) return '';
  return t.workTitle || t.apiTitle || t.taskTitle || '';
}

// 表示中のタイトルにリンクを付けるべきか判定する。
//   - apiTitle が選ばれている（apiTitle が非空）かつ
//   - apiUrl が設定されている（http(s) スキームは main 側で検証済み）
// 時のみ true。OSC 由来の taskTitle 表示時はリンク化しない。
function getDisplayUrl(t) {
  if (!t) return '';
  if (t.workTitle || !t.apiTitle) return '';
  return t.apiUrl || '';
}

// http(s): スキームのチェック（renderer 側の二段構えバリデーション）。
// 外部ブラウザを開く直前に念のため再チェックする。ただし最終防衛線はこれではなく
// main プロセス側の再検証（ipcMain.handle('shell:open-external')／issue #268）。
// renderer 側の判定はすり抜けても、main が http(s) 以外を開くことはない。
function isSafeExternalUrl(url) {
  return isSafeHttpUrl(url);
}

// ─── 汎用トースト（issue #326） ───────────────────────────────────────────────
// 外部ブラウザを開けなかったときの失敗フィードバック。document.body 直下（#root の
// 外）に 1 つだけ常設し、呼び出し箇所（サイドバーメニュー／タスクリスト／ペインの
// タイトル・PR バッジ／設定モーダルの説明リンク）ごとに吹き出しを出さない。
//
// #root の外（document.body 直下）に置く理由（安藤レビュー指摘・issue #326）:
//   - render()（下記）は #root の子を root.replaceChildren() で丸ごと差し替える。
//     #root の内側にトーストを置くと、ペイン追加・移動・格納のたびに DOM から
//     外れる。ensureExternalUrlToast() のキャッシュ短絡がそのまま切り離し済み
//     ノードを返すため、以後アプリを再起動するまで二度と表示されなくなる。
//   - #root は position: fixed で独自の重なり文脈を作るため、内側の要素は
//     document.body 直下の設定モーダル（.settings-overlay, z-index 2000）・
//     閉じる確認ダイアログ（.confirm-overlay, z-index 2100）より前面に出られない。
//     さらにモーダル表示中は renderer/focusTrap.js の applyInert が #root（body
//     直下の子）へ inert を付けるため、内側のトーストは操作不可・支援技術からも
//     除外される。設定モーダル内の説明リンクが失敗したときにこそ見える必要が
//     あるので、これでは本末転倒になる。
// body 直下へ挿入する分、focusTrap.js 側にも「この要素は inert の対象から除外する」
// 仕組み（data-vk-inert-exempt 属性）を追加している（同ファイル参照）。
//
// 挿入位置は body の先頭（#root より前）にする。#root の内側はペイン数に応じて
// 無数の Tab 停止点があり、末尾に置くとクリックした場所によっては Tab で辿り着く
// までの距離が非常に長くなる（植草レビュー指摘）。DOM 順で先頭に固定することで、
// 少なくとも「ページ先頭から」の距離を一定に保つ（クリック位置からの距離そのものを
// 短縮する手段は、出現時にフォーカスを奪わない制約の中では無い）。
//
// 成功時は基本的に何も出さない（ブラウザが実際に開くこと自体がフィードバックのため）。
// 例外はペイン内 URL クリック（openTerminalLinkUrl 経由）で、issue #385 でこの同じ
// トースト基盤を再利用して遷移先ホスト名を知らせる「◯◯ を開きました」を出すように
// なった（showTerminalLinkOpenedToast 参照）。それ以外の呼び出し元（サイドバーメニュー
// 等）は従来どおり成功時に何も出さない。
let externalUrlToastLayerEl = null; // document.body 直下へ挿入する外側コンテナ（pointer-events: none）
let externalUrlToastEl = null; // 実際に見える箱（pointer-events: auto）。中身の差し替えはこちらへ行う
let externalUrlToastDismissTimer = null;
let externalUrlToastCopyUrl = '';
// ホバー中・フォーカス中は自動消去しない（キーボードでコピーボタンへ辿り着く前に
// 消えないようにするため）。要求仕様は「ホバー中 OR フォーカス中」の論理和なので、
// 単一フラグの後勝ちにせず 2 つを別々に持つ。片方だけが終わってももう片方が続いて
// いれば保持し続ける（安藤レビュー指摘・高3。単一フラグだと、ホバーしたまま Tab で
// コピーボタンへ移った後にポインタだけ外へ動かすと、フォーカスが残っているのに
// 保持が解けてタイマーが再開してしまっていた）。
let externalUrlToastHovered = false;
let externalUrlToastFocusWithin = false;
const EXTERNAL_URL_TOAST_AUTO_DISMISS_MS = 5000;
const EXTERNAL_URL_TOAST_FAILED_MESSAGE = 'ブラウザを開けませんでした';
const EXTERNAL_URL_TOAST_COPY_LABEL = 'URLをコピー';
// 可視ラベル「URLをコピー」を先頭に含める（WCAG 2.5.3 Label in Name）。
// settingsCopyButtonLabel() と同じ考え方。
const EXTERNAL_URL_TOAST_COPY_ARIA_LABEL = '開けなかったURLをコピー';

// 全面表示と、左サイドバーを閉じた広く表示（issue #613）のアプリ内ブラウザでは、
// ページ（WebContentsView）が HTML より前面に描かれ、トーストを逃がせる余白も画面に残らない。
// トーストは body 直下から動かさず（理由は上のコメント参照）、表示中だけページ領域の下端を
// 詰めて置き場所を空ける。ブラウザを閉じた後は、通知と空グリッドの操作を分けるために使う。
// 返すのは詰める高さ（px）。トーストの上に、右・下と同じ 16px の間隔を残す。
function internalBrowserToastReserve(toastAtCorner, grid) {
  if (!externalUrlToastLayerEl) return 0;
  // モーダル中は通常の通知配置へ戻す。
  if (document.querySelector('.settings-overlay, .confirm-overlay')) {
    externalUrlToastLayerEl.style.removeProperty('max-height');
    externalUrlToastLayerEl.classList.remove('vk-toast-layer--scrollable');
    return 0;
  }
  const visible = [...externalUrlToastLayerEl.querySelectorAll('.vk-toast')].filter(toast => !toast.hidden);
  if (!visible.length) {
    externalUrlToastLayerEl.style.removeProperty('max-height');
    externalUrlToastLayerEl.classList.remove('vk-toast-layer--scrollable');
    return 0;
  }
  if (!internalBrowserOpen || !toastAtCorner) {
    // 閉じた後の結果通知と横並びの通知は、画面の一部へ収めて層内で戻れるようにする。
    const viewportHeight = document.documentElement.clientHeight;
    const newestHeight = visible[visible.length - 1].getBoundingClientRect().height;
    let maximumLayerHeight = Math.min(Math.max(0, viewportHeight - 32), Math.floor(viewportHeight * 0.6), Math.max(Math.floor(viewportHeight * 0.45), Math.ceil(newestHeight)));
    const emptyBox = !internalBrowserOpen && visible.some(toast => toast.classList.contains('vk-download-notice'))
      ? grid?.querySelector('.grid-empty-box') : null;
    if (emptyBox) {
      // 案内と操作をひとまとまりで残す。現在の中央寄せやスクロール位置に依存せず、
      // 折り返した内容の先頭から操作の下端までを測る。
      const box = emptyBox.getBoundingClientRect();
      const actions = emptyBox.querySelector('.grid-empty-actions').getBoundingClientRect();
      const { paddingTop, paddingBottom } = getComputedStyle(grid);
      const minimumGridHeight = Math.ceil(actions.bottom - box.top + parseFloat(paddingTop) + parseFloat(paddingBottom));
      const layerBottom = externalUrlToastLayerEl.getBoundingClientRect().bottom;
      const availableHeight = Math.max(0, Math.floor(layerBottom - grid.getBoundingClientRect().top - 16));
      // 両方が収まりきらない高さでは、通知操作1行分を目安に残し、グリッドも層もスクロールでたどれるようにする。
      const minimumLayerHeight = Math.min(Math.ceil(newestHeight), 32, Math.floor(availableHeight / 3));
      maximumLayerHeight = Math.min(maximumLayerHeight, Math.max(minimumLayerHeight, availableHeight - minimumGridHeight));
    }
    externalUrlToastLayerEl.style.maxHeight = `${maximumLayerHeight}px`;
    externalUrlToastLayerEl.classList.toggle('vk-toast-layer--scrollable', externalUrlToastLayerEl.scrollHeight > externalUrlToastLayerEl.clientHeight);
    if (emptyBox) {
      return Math.ceil(viewportHeight - externalUrlToastLayerEl.getBoundingClientRect().top) + 16;
    }
    return 0;
  }
  const page = internalBrowserSidebar.querySelector('.internal-browser-page');
  if (!page) return 0;
  const sidebarBottom = internalBrowserSidebar.getBoundingClientRect().bottom;
  const availableHeight = Math.max(0, sidebarBottom - page.getBoundingClientRect().top);
  const layerBottom = externalUrlToastLayerEl.getBoundingClientRect().bottom;
  const bottomOffset = Math.max(0, sidebarBottom - layerBottom);
  const firstHeight = visible[visible.length - 1].getBoundingClientRect().height;
  const minimumNoticeReserve = Math.ceil(firstHeight + bottomOffset + 16);
  const minimumPageHeight = Math.min(availableHeight, Math.max(160, Math.ceil(availableHeight * 0.4)));
  // 小さな画面ではページ下限を緩め、通知1件にフォーカスできる高さを先に確保する。
  const maximumReserve = Math.min(availableHeight, Math.max(availableHeight - minimumPageHeight, minimumNoticeReserve));
  // 通知層も予約高さと同じ上端に制限し、積み上がった通知は層内でスクロールさせる。
  const maximumLayerHeight = Math.max(0, Math.floor(maximumReserve - bottomOffset - 16));
  externalUrlToastLayerEl.style.maxHeight = `${maximumLayerHeight}px`;
  externalUrlToastLayerEl.classList.toggle('vk-toast-layer--scrollable', externalUrlToastLayerEl.scrollHeight > externalUrlToastLayerEl.clientHeight);
  const toastTop = externalUrlToastLayerEl.getBoundingClientRect().top;
  return Math.min(maximumReserve, Math.max(0, Math.ceil(sidebarBottom - toastTop) + 16));
}

function clearExternalUrlToastTimer() {
  if (externalUrlToastDismissTimer) {
    clearTimeout(externalUrlToastDismissTimer);
    externalUrlToastDismissTimer = null;
  }
}

function externalUrlToastShouldHoldOpen() {
  return externalUrlToastHovered || externalUrlToastFocusWithin;
}

// 「保持すべきか（ホバー中 OR フォーカス中）」をそのつど再評価し、保持すべきでなければ
// 5 秒後に自動で閉じるタイマーを（再）セットする。イベントハンドラ側は状態フラグを
// 更新したあと必ずこれを呼ぶ。
function reconsiderExternalUrlToastTimer() {
  clearExternalUrlToastTimer();
  if (externalUrlToastEl?.dataset.persistent === 'true') return;
  if (externalUrlToastShouldHoldOpen()) return;
  externalUrlToastDismissTimer = setTimeout(() => {
    hideExternalUrlToast();
  }, EXTERNAL_URL_TOAST_AUTO_DISMISS_MS);
}

function hideExternalUrlToast() {
  focusTraps.restoreFocusFrom(externalUrlToastEl);
  clearExternalUrlToastTimer();
  if (externalUrlToastEl) { externalUrlToastEl.hidden = true; delete externalUrlToastEl.dataset.persistent; delete externalUrlToastEl.dataset.homeFailure; delete externalUrlToastEl.dataset.key; }
  externalUrlToastCopyUrl = '';
  // 非表示にする瞬間、ポインタがまだ乗っている／フォーカスが中にある状態でも
  // mouseleave / focusout が必ず飛んでくるとは限らない（display:none 化や、成功時に
  // 別経路から hideExternalUrlToast() を呼ぶケース）。フラグを持ち越すと次回表示時に
  // 自動消去が働かなくなるため、ここで明示的にリセットする
  // （安藤レビュー指摘・低1）。
  externalUrlToastHovered = false;
  externalUrlToastFocusWithin = false;
}

function syncExternalUrlToastMessageTabStop(message) {
  const scrollable = message.scrollHeight > message.clientHeight
    && getComputedStyle(message).overflowY === 'auto';
  if (scrollable) message.tabIndex = 0;
  else message.removeAttribute('tabindex');
}

function setExternalUrlToastMessage(text) {
  if (!externalUrlToastEl) return;
  const messageEl = externalUrlToastEl.querySelector('.vk-toast-message');
  if (messageEl) {
    messageEl.textContent = text;
    syncExternalUrlToastMessageTabStop(messageEl);
  }
}

// document.body へ 1 度だけトースト DOM を生やす（以後は使い回す）。
function ensureExternalUrlToast() {
  // isConnected を見るのは保険（安藤レビュー指摘）。#root の作り替え（render()）は
  // body 直下のこのノードには触れないため通常は起きないが、万一 body から
  // 切り離されていた場合に、切り離し済みノードをそのまま返して二度と表示されなく
  // なる事故を防ぐ。
  if (externalUrlToastLayerEl && externalUrlToastLayerEl.isConnected) return externalUrlToastEl;

  const body = document.body;
  if (!body) return null;

  if (externalUrlToastLayerEl) {
    // 同じノードを付け直すだけにする（中身は保持済みなので作り直さない）。
    body.insertBefore(externalUrlToastLayerEl, body.firstChild);
    return externalUrlToastEl;
  }

  const layer = document.createElement('div');
  layer.className = 'vk-toast-layer';
  // document.body 直下だと確認ダイアログ（.confirm-overlay / .confirm-modal）より
  // 前面に来る（z-index 2200 > 2100）。外側コンテナは常に pointer-events: none にし、
  // トーストの表示領域以外がダイアログのクリックを吸わないようにする（安藤レビュー
  // 指摘・高）。実際に見える箱（.vk-toast）側の pointer-events は固定 auto ではなく、
  // コピーボタンの有無（操作できる部品があるか）に応じて動的に切り替える
  // （setExternalUrlToastInteractive 参照。issue #385 レビュー指摘）。
  // focusTrap.js の applyInert が body 直下の子へ inert を付けて回るため、この要素は
  // その対象から除外してもらう目印を付ける（同ファイル参照）。
  layer.setAttribute('data-vk-inert-exempt', '');

  const toast = document.createElement('div');
  toast.className = 'vk-toast';
  // 割り込まないトーン。.settings-inline-notice / .task-list-stale と同じ
  // role="status" / aria-live="polite" にする（alert ではなく polite）。
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.hidden = true;

  const message = document.createElement('p');
  message.className = 'vk-toast-message';
  toast.appendChild(message);

  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'vk-toast-button vk-toast-copy';
  copyButton.textContent = EXTERNAL_URL_TOAST_COPY_LABEL;
  copyButton.setAttribute('aria-label', EXTERNAL_URL_TOAST_COPY_ARIA_LABEL);
  copyButton.addEventListener('click', async () => {
    // コピーは押したときだけ行う（自動コピーは、利用者が別の内容をコピーしていた
    // 場合に無断で上書きしてしまうため行わない）。
    let ok = false;
    try {
      // navigator.clipboard ではなく VKClipboard.writeText を使う理由は
      // 4140 行目付近のコメント（file:// では secure context 判定に依存するため）と同じ。
      ok = await VKClipboard.writeText(externalUrlToastCopyUrl);
    } catch (_e) {
      ok = false;
    }
    // 語尾は既存のコピー結果表示（コピーしました／コピーできませんでした）に揃える。
    setExternalUrlToastMessage(ok ? 'URLをコピーしました' : 'コピーできませんでした');
  });
  toast.appendChild(copyButton);
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'vk-toast-button vk-toast-close';
  closeButton.textContent = '閉じる';
  closeButton.hidden = true;
  // マウスで閉じても端末のフォーカスを残し、続けて打った文字が消えないようにする。
  closeButton.addEventListener('mousedown', (event) => event.preventDefault());
  closeButton.addEventListener('click', hideExternalUrlToast);
  toast.appendChild(closeButton);

  toast.addEventListener('mouseenter', () => {
    externalUrlToastHovered = true;
    reconsiderExternalUrlToastTimer();
  });
  toast.addEventListener('mouseleave', () => {
    externalUrlToastHovered = false;
    reconsiderExternalUrlToastTimer();
  });
  toast.addEventListener('focusin', () => {
    externalUrlToastFocusWithin = true;
    reconsiderExternalUrlToastTimer();
  });
  toast.addEventListener('focusout', (event) => {
    // フォーカスがトースト内の別要素へ移るだけなら維持する。
    if (toast.contains(event.relatedTarget)) return;
    externalUrlToastFocusWithin = false;
    reconsiderExternalUrlToastTimer();
  });

  layer.appendChild(toast);
  // #root より前（body の先頭）に挿入する（理由は冒頭コメント参照）。
  body.insertBefore(layer, body.firstChild);

  externalUrlToastLayerEl = layer;
  externalUrlToastEl = toast;
  focusTraps.setAdditionalContainer(toast);
  // モーダルの開閉や画面サイズの変更で本文のスクロール領域が変わる。
  new ResizeObserver(() => syncExternalUrlToastMessageTabStop(message)).observe(message);
  // 表示・本文の差し替え・消去のどれでも箱の大きさが変わる。トーストを右下に出す状態
  // （全面表示・左サイドバーを閉じた広く表示・ブラウザを閉じた後のダウンロード通知）
  // ではその都度表示領域を詰め直す必要があるため、大きさの変化で同期する。
  new ResizeObserver(() => {
    const root = document.getElementById('root');
    if (root?.classList.contains('internal-browser-toast-corner')
      || (!internalBrowserOpen && root?.querySelector('.grid-empty') && layer.querySelector('.vk-download-notice'))) {
      syncInternalBrowserLayout();
    }
  }).observe(toast);
  return toast;
}

// トースト内に操作できる部品（コピーボタン）があるかどうかで、トースト自身の
// pointer-events を切り替える（issue #385 レビュー指摘。麗美の e2e で発見）。
//
// issue #385 でリンクを開くたびに毎回「◯◯ を開きました」トーストを出すようになった
// 結果、従来は「開けなかったとき」など稀にしか出なかった .vk-toast の露出が桁違いに
// 増えた。.vk-toast は pointer-events: auto（コピーボタンを押せるようにするため）かつ
// 画面右下に最大 EXTERNAL_URL_TOAST_AUTO_DISMISS_MS（5秒）居座るため、そこにたまたま
// 別の URL が重なっていると、リンクを開いた直後にその URL をクリックしてもトーストに
// 吸われてターミナルへ届かず「クリックしても何も起きない」という、この PR が改善
// しようとしている操作そのものを壊す不具合になっていた（実測で document.elementFromPoint
// がターミナルではなくトースト内の要素を返すことを確認済み）。
//
// 対処方針は .term-link-tooltip と同じ（renderer/style.css の同要素のコメント参照）:
// 操作できる部品が無いときは pointer-events: none にしてクリックを下（ターミナル）へ
// 素通りさせる。コピーボタンを持つ失敗トースト（showExternalUrlOpenFailedToast）は
// ボタンが押せなくなるため対象外とし、常時 pointer-events: auto のままにする。
// トーストの箱を固定で none にはせず、CSS クラス（.vk-toast--interactive）の有無で
// 都度切り替える。新しいトースト実装は増やさない（既存の .vk-toast インフラを流用）。
function setExternalUrlToastInteractive(toast, interactive) {
  toast.classList.toggle('vk-toast--interactive', interactive);
}

// 外部ブラウザを開けなかったときに呼ぶ。同時発生時は積み上げず、前のトーストを
// 新しい内容で上書きする（積み上げると読み上げが渋滞するため）。
// 出現時にフォーカスは奪わない（操作中の要素にフォーカスを残す）。
function showExternalUrlOpenFailedToast(url) {
  const toast = ensureExternalUrlToast();
  if (!toast || (toast.dataset.persistent === 'true' && !toast.hidden)) return;
  toast.classList.remove('vk-toast--success');
  const copyButton = toast.querySelector('.vk-toast-copy');
  if (copyButton) copyButton.hidden = false;
  const closeButton = toast.querySelector('.vk-toast-close');
  if (closeButton) closeButton.hidden = false;
  delete toast.dataset.persistent;
  delete toast.dataset.homeFailure;
  // コピーボタンを持つため、クリックを透過させない（上の setExternalUrlToastInteractive
  // のコメント参照）。
  setExternalUrlToastInteractive(toast, true);
  externalUrlToastCopyUrl = url;
  toast.hidden = false;
  setExternalUrlToastMessage(EXTERNAL_URL_TOAST_FAILED_MESSAGE);
  reconsiderExternalUrlToastTimer();
}

// コピー対象を伴わない汎用メッセージ用（issue #380: 設定コンテンツテーブルの一括切り替え
// 結果の要約、issue #385: ペイン内 URL クリックの「開きました」など）。同じ .vk-toast
// インフラ（issue #326）を再利用し、URL コピー専用のボタンだけ隠す。「呼び出し箇所ごとに
// 吹き出しを出さない」という汎用トーストの設計方針（冒頭コメント参照）どおり、新しい
// トースト実装は増やさない。
function showGenericToast(message, variant = 'default', { persistent = false, key = '', replaces = '' } = {}) {
  const toast = ensureExternalUrlToast();
  // replaces に指定した鍵の消えないトーストは、後続の結果の案内で置き換える。
  if (!toast || (!persistent && toast.dataset.persistent === 'true' && !toast.hidden && !(replaces && toast.dataset.key === replaces))) return false;
  delete toast.dataset.homeFailure;
  if (key) toast.dataset.key = key;
  else delete toast.dataset.key;
  toast.classList.toggle('vk-toast--success', variant === 'success');
  const copyButton = toast.querySelector('.vk-toast-copy');
  focusTraps.restoreFocusFrom(copyButton);
  if (copyButton) copyButton.hidden = true;
  const closeButton = toast.querySelector('.vk-toast-close');
  if (!persistent) focusTraps.restoreFocusFrom(closeButton);
  if (closeButton) closeButton.hidden = !persistent;
  if (persistent) toast.dataset.persistent = 'true';
  else delete toast.dataset.persistent;
  // 操作できる部品が無いため、クリックを下（ターミナル等）へ透過させる（上の
  // setExternalUrlToastInteractive のコメント参照。issue #385 レビュー指摘）。
  setExternalUrlToastInteractive(toast, persistent);
  externalUrlToastCopyUrl = '';
  toast.hidden = false;
  setExternalUrlToastMessage(message);
  reconsiderExternalUrlToastTimer();
  return true;
}

// 外部ブラウザで開く処理を共通化したヘルパー。
// http(s) チェック → preload 経由で main に openExternal を依頼する。
// 失敗（false 解決 / reject / 同期 throw のいずれか）は汎用トーストで知らせる（issue #326）。
// 成功時に新たなトーストを出さない方針は変えないが、直前の失敗トーストが表示中の
// ままだとコピー対象の URL がずれる（開けなかった URL と別の URL が残る）ため、
// 成功時は表示中のトーストを消す（安藤レビュー指摘・中）。
// click ハンドラ用に preventDefault / stopPropagation 済みである前提。
//
// options.onSuccess: 成功時に hideExternalUrlToast() の後に呼ぶ任意のコールバック
// （issue #385）。ペイン内 URL クリック（openTerminalLinkUrl）専用の「開きました」トースト
// 表示に使う。他の呼び出し元（サイドバーメニュー等）は指定しないため挙動は変わらない。
//
// 【内部専用・レビュー指摘・LOW-1】この関数は ensureWidgetViewController()（本ファイル
// 内。widgetView.js へ渡す openUrl 依存の生成元）や widgetView.js の wireExternalLink()
// のように、汎用の 1 引数コールバック
// openUrl(url) としても複数箇所へ配られている。それらの呼び出し元は現状すべて
// openUrl(url) の 1 引数でしか呼んでいないため実害は無いが、options はあくまで
// openTerminalLinkUrl() からの内部専用の呼び出し規約であり、汎用の openUrl(url)
// コールバック契約の一部ではない。将来どこかの呼び出し元が第2引数を forward するよう
// 変更すると、意図しない onSuccess が意図しない場面で発火しうる。第2引数を追加で
// 使いたくなったら、こちらを直接拡張せず openTerminalLinkUrl() のような専用ラッパーを
// 増やすこと。
function openExternalUrlSafe(url, options = {}) {
  if (!isSafeExternalUrl(url)) return;
  const onSuccess = typeof options.onSuccess === 'function' ? options.onSuccess : null;
  try {
    // 戻り値は Promise（成否の boolean）。reject 時にハンドラがないと unhandled rejection に
    // なるため明示的にハンドリングする。同期 throw もありうるので try/catch でも包む。
    const p = VKShell.openExternal(url);
    if (p && typeof p.then === 'function') {
      p.then((ok) => {
        if (ok === true) {
          if (externalUrlToastEl?.dataset.persistent !== 'true') hideExternalUrlToast();
          if (onSuccess) onSuccess();
        } else {
          showExternalUrlOpenFailedToast(url);
        }
      }, () => {
        showExternalUrlOpenFailedToast(url);
      });
    }
  } catch (_e) {
    showExternalUrlOpenFailedToast(url);
  }
}

// ─── ペイン内 URL のクリックで開く（issue #349 → #385） ───────────────────────────
// URL の検出・バッファ範囲への変換は renderer/terminalLinkProvider.js（xterm.js の
// registerLinkProvider を自前実装したもの）が担い、ここでは「どう開くか」
// （クリック判定・ツールチップ表示・トースト表示）だけを扱う。実際に開く経路は
// openExternalUrlSafe をそのまま使う（新しい経路を増やさない。植草の確定仕様）。
//
// 元々（issue #349）は単クリックでは開かず、Cmd（macOS）/ Ctrl（Windows・Linux）+
// クリックのときだけ開く仕様だった（ターミナルのドラッグ選択との誤爆を防ぐ狙い）。
// issue #385（オーナー本人の要望）で「修飾キー無しの単クリックで開く」を既定へ変更し、
// 従来の修飾キー必須挙動は設定（terminalLinkClickModePref）で選べるようにした。
//
// 【訂正・レビュー指摘 HIGH-2】この段落には以前「xterm.js 側の Linkifier は mousedown
// 時点のリンクと mouseup 時点のリンクが一致したときだけ activate を呼ぶため、単クリック
// にしてもドラッグ選択とは元々衝突しない」という記述があったが、これは誤り。この一致
// 条件は「別々のリンクをまたぐドラッグ」は確かに弾くが、「同一リンクの中だけをなぞって
// 選択する」操作（＝ URL をコピーしようとする典型的な操作）は mousedown 時のリンクと
// mouseup 時のリンクが同じ 1 個のリンクのままなので、この条件を普通に満たしてしまう。
// つまり URL をコピーしようとドラッグしただけでブラウザが開いてしまう（#349 で植草が
// 避けたかった誤爆そのもの）。この誤った前提のまま実装を進めたのが今回のレビューで
// 見つかった穴（HIGH-2）で、mousedown → mouseup の移動量を自前で計測する
// lastClickWasDrag / wasDragged() のガードで塞いでいる（下記参照）。また、xterm.js の
// Linkifier は event.button も見ずに activate を呼ぶため、右クリック・中クリックでも
// 開いてしまう穴（HIGH-1）もあり、utils/terminalLinkPolicy.js の activate() 冒頭で
// event.button を弾くガードを追加した。後から読む人がこの誤りを踏襲しないよう、
// 実装（utils/terminalLinkPolicy.js）側のコメントに詳細を書いてある。
//
// また矩形選択の修飾キーは Alt（xterm.js 本体の SelectionService.shouldColumnSelect）
// であり、'modifier' モードで使う Cmd（macOS）/ Ctrl（Windows・Linux）とは別のキーの
// ため競合しない（これは今回の指摘の対象ではない、独立した事実）。
//
// クリック判定（isMacPlatform / isLinkOpenModifierPressed / normalizeTerminalLinkClickMode /
// createTerminalLinkHandlers）は utils/terminalLinkPolicy.js の UMD へ切り出してある。
// この機能で最もセキュリティに効く分岐（'modifier' モードでの修飾キー無しクリック、
// 右クリック・中クリック、ダブルクリック、ドラッグ選択では
// 絶対に外部 URL を開かせない）を renderer/app.js の非エクスポート関数のままにせず、
// tests/terminalLinkPolicy.test.js から直接ユニットテストできるようにするため
// （安藤レビュー指摘・MEDIUM）。
const { isMacPlatform, createTerminalLinkHandlers, normalizeTerminalLinkClickMode, isDragDistance } = window.VKTerminalLinkPolicy;
const IS_MAC_PLATFORM = isMacPlatform();
// 'modifier' モード専用のラベル（'click' モードでは使わない。termLinkTooltipMessage 参照）。
const TERM_LINK_MODIFIER_LABEL = IS_MAC_PLATFORM ? '⌘+クリックでメニューを出す' : 'Ctrl+クリックでメニューを出す';

// ペイン内 URL は開き先メニューへ渡す。直接のページ遷移はここで行わない。
function openTerminalLinkUrl(url, event) {
  showInternalBrowserChoice(url, event);
}

// 開いたことを知らせるトースト文言を出す。既存のトースト基盤（showGenericToast /
// ensureExternalUrlToast）を再利用し、新しいトースト実装は増やさない。取り消しボタンは
// 付けない（shell.openExternal で開いたタブをアプリ側から閉じられず、機能しないボタンに
// なるため）。
function showTerminalLinkOpenedToast(url) {
  const host = getUrlHost(url);
  showGenericToast(host ? `${host} を開きました` : '外部リンクを開きました');
}

// ドロップされたパスは main でペインのシェルに合わせて変換してから入力欄へ送る。
// 待っている間にペインが閉じた・作り直された場合は、別の端末へ送らない。
async function insertDroppedPaths(paneId, termId, paths) {
  let result;
  try {
    result = await VKIpc.invoke('terminal:format-dropped-paths', termId, paths);
  } catch (_e) {
    showGenericToast('ファイルのパスを入力できませんでした');
    return;
  }
  if (result.text && terminals[paneId]?.termId === termId) {
    VKIpc.send('terminal:input', termId, result.text);
    markPaneInput(paneId);
  }
  if (result.rejectedCount > 0) {
    showGenericToast(`${result.rejectedCount} 件のファイルは、このペインへ入力できませんでした`);
  }
}

// ホバー中のツールチップ本体。全ペイン共通で 1 つだけ用意し、都度使い回す
// （externalUrlToast と同じ考え方。document.body 直下に置き、#root の render() による
// 差し替えの影響を受けないようにする）。
let termLinkTooltipEl = null;

function ensureTermLinkTooltip() {
  if (termLinkTooltipEl) return termLinkTooltipEl;
  const el = document.createElement('div');
  el.className = 'term-link-tooltip';
  // マウス追従のみの補助表示で、キーボード操作でも読み上げでも到達できないため
  // 支援技術には見せない（Cmd/Ctrl+クリック自体がポインタ操作前提の機能のため）。
  el.setAttribute('aria-hidden', 'true');
  el.hidden = true;
  document.body.appendChild(el);
  termLinkTooltipEl = el;
  return el;
}

// ツールチップの文言。遷移先ホストを表示する（安藤レビュー指摘・MEDIUM）。
//
// ターミナル出力は攻撃者が内容を制御しうる前提のため、「⌘+クリックで開く」という
// 固定文言だけでは、ユーザーが実際の行き先を検証する手段が本文の目視しかなかった
// （例: 見た目は https://github.com/... に見えても実体は
// https://github.com@evil.example/login というユーザー情報付き URL で、実ホストは
// evil.example ということがありうる）。new URL(url).host（VKUrlLinkify.getUrlHost）で
// 解決した後のホストをツールチップに出すことで、表示テキストに惑わされず実際の行き先を
// 確認できるようにする。なお renderer/urlLinkify.js の extractUrlMatches はユーザー情報
// 付き URL 自体をそもそもリンク化しないため、ここに渡ってくる url は通常そのケースには
// 該当しないが、ツールチップ自体は「実ホストを見せる」という独立した防御として残す。
//
// 遷移先ホストの表示は 'click' / 'modifier' の両モードで残す（issue #385）。単クリック化で
// クリックの心理的ハードルが下がるぶん、なりすまし対策としての重要度がむしろ上がるため
// （安藤のセキュリティ指摘）。'click' モードは予告文（「◯◯ を開きます」）にし、クリックしろと
// 指示する文にはしない。'modifier' モードは従来どおり TERM_LINK_MODIFIER_LABEL を使う。
function termLinkTooltipMessage(url) {
  const host = getUrlHost(url);
  if (terminalLinkClickModePref === 'modifier') {
    return host ? `${host}: ${TERM_LINK_MODIFIER_LABEL}` : TERM_LINK_MODIFIER_LABEL;
  }
  return host ? `${host} の開き先を選ぶ` : '開き先を選ぶ';
}

// カーソル位置の近くにツールチップを表示する。pointer-events: none にしてあるため
// （style.css 参照）、このツールチップ自身が xterm.js 側のホバー判定（マウス位置の
// 追跡）を奪うことはない。textContent で入れる（innerHTML は使わない。url はターミナル
// 出力由来で攻撃者が内容を制御しうるため）。
function showTermLinkTooltip(event, url) {
  // 開き先メニューの表示中に別リンクのツールチップが見出しへ重なるのを防ぐ。
  if (internalBrowserChoice) return;
  const el = ensureTermLinkTooltip();
  el.textContent = termLinkTooltipMessage(url);
  const OFFSET = 12;
  el.hidden = false;
  const maxLeft = Math.max(0, (internalBrowserOpen ? document.getElementById('internal-browser-sidebar').getBoundingClientRect().left : window.innerWidth) - el.offsetWidth - 4);
  const maxTop = Math.max(0, window.innerHeight - el.offsetHeight - 4);
  el.style.left = `${Math.min(event.clientX + OFFSET, maxLeft)}px`;
  el.style.top = `${Math.min(event.clientY + OFFSET, maxTop)}px`;
}

function hideTermLinkTooltip() {
  if (termLinkTooltipEl) termLinkTooltipEl.hidden = true;
}

// ─── Sidebar menu ────────────────────────────────────────────────────────────
let sidebarMenuSections = [];
// 新規起動時はサイドバーを開いた状態にする（issue #169）。
let sidebarOpen = true;
let sidebarTransitionCleanup = null;
// サイドバー幅リサイズ（issue #89）。ドラッグ中の一時状態。
let sidebarResizeState = null;
// サイドバー幅の既定値・下限（px）。上限はウィンドウ幅比で動的に決める（sidebarMaxWidth）。
// 従来の 252px から約 1.3 倍に拡張した既定幅。永続化はしない（再起動で既定に戻る）。
const DEFAULT_SIDEBAR_WIDTH = 330;
// 下限を 200px から 240px へ引き上げた（issue vk-orchestrator#470）。200px まで縮められると
// タスク編集パネルのプルダウンが 48px まで潰れ、選択中の項目が「全」の 1 文字しか読めなく
// なるため。240px ではプルダウンが 88px となり「全体設定に」まで読める。さらに 240px から
// 280px へ引き上げた（issue #809）。見出し「常駐エージェント（β）」を省略せず1行で出すため。
const SIDEBAR_MIN_WIDTH = 280;
migrateLegacyState();
// null プロトタイプのため、hasOwnProperty など Object.prototype のメソッドは持たない。
const sidebarSectionsCollapsed = readCollapsedSections();

function isReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

function isSafeMenuIcon(icon) {
  if (typeof icon !== 'string') return false;
  const value = icon.trim();
  if (!value || value.length > 8 || /[<>&]/.test(value)) return false;
  return /^(?:\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?)(?:\s?(?:\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?))?$/u.test(value);
}

function createMenuIcon(icon) {
  const el = document.createElement('span');
  el.className = 'sidebar-menu-icon';
  el.setAttribute('aria-hidden', 'true');
  el.textContent = isSafeMenuIcon(icon) ? icon.trim() : '';
  return el;
}

function createMenuLabel(label) {
  const el = document.createElement('span');
  el.className = 'sidebar-menu-label';
  const text = typeof label === 'string' ? label : '';
  el.textContent = text;
  if (text) el.title = text;
  return el;
}

function runMenuAction(action) {
  if (!action || typeof action !== 'object') return;
  if (action.type === 'open-settings') {
    openSettingsModal();
    return;
  }
  if (action.type === 'open-url') {
    openExternalUrlSafe(action.url);
  }
}

function createMenuActionElement(item) {
  const action = item && typeof item.action === 'object' ? item.action : null;
  let el;
  if (action?.type === 'open-url' && isSafeExternalUrl(action.url)) {
    el = document.createElement('a');
    el.className = 'sidebar-menu-link';
    el.href = '#';
    el.addEventListener('click', (event) => {
      event.preventDefault();
      runMenuAction(action);
    });
  } else if (action?.type === 'open-settings') {
    el = document.createElement('button');
    el.className = 'sidebar-menu-button';
    el.type = 'button';
    el.dataset.menuAction = action.type;
    el.addEventListener('click', () => runMenuAction(action));
  } else {
    el = document.createElement('span');
    el.className = 'sidebar-menu-text';
  }
  el.appendChild(createMenuIcon(item.icon));
  el.appendChild(createMenuLabel(item.label));
  return el;
}

function createMenuItem(item) {
  const li = document.createElement('li');
  li.className = 'sidebar-menu-item';
  const children = Array.isArray(item?.children) ? item.children : [];
  if (children.length) {
    const details = document.createElement('details');
    details.className = 'sidebar-submenu';
    const summary = document.createElement('summary');
    summary.className = 'sidebar-menu-summary';
    summary.appendChild(createMenuIcon(item.icon));
    summary.appendChild(createMenuLabel(item.label));
    details.appendChild(summary);

    const childList = document.createElement('ul');
    childList.className = 'sidebar-submenu-list';
    for (const child of children) {
      childList.appendChild(createMenuItem(child));
    }
    details.appendChild(childList);
    li.appendChild(details);
    return li;
  }

  li.appendChild(createMenuActionElement(item || {}));
  return li;
}

function encodeSidebarSectionIdPart(value) {
  let encoded = '';
  for (let index = 0; index < value.length; index++) {
    const codeUnit = value.charCodeAt(index);
    const nextCodeUnit = value.charCodeAt(index + 1);
    if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF && nextCodeUnit >= 0xDC00 && nextCodeUnit <= 0xDFFF) {
      encoded += encodeURIComponent(value.slice(index, index + 2));
      index++;
    } else if (codeUnit >= 0xD800 && codeUnit <= 0xDFFF) {
      // JSON で届きうる孤立サロゲートを encodeURIComponent に渡すと例外になるため明示表現へ逃がす。
      encoded += `%u${codeUnit.toString(16).padStart(4, '0')}`;
    } else {
      encoded += encodeURIComponent(value[index]);
    }
  }
  return encoded;
}

// サイドバー各カードの共通見出し。見出し全体は非インタラクティブな div のままにする。
// issue #226 の担当者 <select> を入れ子にできるよう、見出し全体を button にせず、
// ラベルと操作を兄弟ゾーンへ分離する。body が無い場合はトグルを生成しない。
function createSidebarSectionHeader(section, options) {
  const {
    sectionId,
    labelText,
    body,
    controls = [],
    labelClassName = '',
    labelId = '',
    labelTitle = '',
    toggleLabelText = labelText,
  } = options;
  const header = document.createElement('div');
  header.className = 'sidebar-section-header';

  const label = document.createElement('span');
  if (labelId) label.id = labelId;
  label.className = ['sidebar-section-label', labelClassName].filter(Boolean).join(' ');
  label.textContent = labelText;
  label.title = labelTitle || labelText;
  header.appendChild(label);

  const controlGroup = document.createElement('div');
  controlGroup.className = 'sidebar-section-controls';
  for (const control of controls) controlGroup.appendChild(control);

  if (body) {
    const collapsed = sidebarSectionsCollapsed[sectionId] === true;
    section.classList.toggle('collapsed', collapsed);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'btn sidebar-section-toggle';
    toggle.setAttribute('aria-controls', body.id);
    updateSidebarSectionToggle(toggle, toggleLabelText, !collapsed);
    toggle.addEventListener('click', () => {
      const nowCollapsed = !section.classList.contains('collapsed');
      section.classList.toggle('collapsed', nowCollapsed);
      updateSidebarSectionToggle(toggle, toggleLabelText, !nowCollapsed);
      sidebarSectionsCollapsed[sectionId] = nowCollapsed;
      writeSectionCollapsed(sectionId, nowCollapsed);
    });
    VKSidebarReorder.addControls(section, controlGroup, toggleLabelText);
    controlGroup.appendChild(toggle);
  }

  if (controlGroup.childElementCount) header.appendChild(controlGroup);
  return { header, label };
}

function updateSidebarSectionToggle(toggle, labelText, open) {
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  toggle.setAttribute('aria-label', open ? `${labelText}を隠す` : `${labelText}を表示`);
  toggle.textContent = stashToggleGlyph(open);
}

function renderSidebarMenu() {
  const nav = document.getElementById('sidebar-menu');
  if (!nav) return;
  const restoreFocus = VKSidebarReorder.captureFocus();
  nav.querySelectorAll('[data-sidebar-menu-item]').forEach(node => node.remove());
  const inner = document.createDocumentFragment();
  const plainIndexes = new Map();
  const sourceSectionIndexes = new Map();
  for (let sectionIndex = 0; sectionIndex < sidebarMenuSections.length; sectionIndex++) {
    const section = sidebarMenuSections[sectionIndex];
    const list = document.createElement('ul');
    list.className = 'sidebar-menu-list';
    const items = Array.isArray(section?.items) ? section.items : [];
    for (const item of items) list.appendChild(createMenuItem(item));

    // title 省略は、前後のメニューへ馴染ませるプレーンリストという公開仕様。
    if (!section?.title) {
      const source = typeof section?.source === 'string' ? section.source : `source-missing-${sectionIndex}`;
      const index = plainIndexes.get(source) || 0;
      plainIndexes.set(source, index + 1);
      list.id = `sidebar-menu-plain-${encodeSidebarSectionIdPart(source)}-${index}`;
      list.dataset.sidebarMenuItem = String(sectionIndex);
      inner.appendChild(list);
      continue;
    }

    // main プロセスからは必ず source が届く。欠損した malformed/旧IPCデータには安定した
    // 出どころが無いため、描画位置を fallback にする。通常ソースとは別名にして影響を局所化する。
    // 折り畳み状態を持たない無題リストは、source ごとのカード連番を消費させない。
    const source = typeof section?.source === 'string' && section.source
      ? section.source
      : `source-missing-${sectionIndex}`;
    const sourceIndex = sourceSectionIndexes.get(source) || 0;
    sourceSectionIndexes.set(source, sourceIndex + 1);

    const sectionEl = document.createElement('div');
    const sectionId = `sidebar-menu-section-${encodeSidebarSectionIdPart(source)}-${sourceIndex}`;
    sectionEl.id = sectionId;
    sectionEl.dataset.sidebarMenuItem = String(sectionIndex);
    sectionEl.className = 'sidebar-section sidebar-section-card';
    list.id = `${sectionId}-body`;
    list.classList.add('sidebar-section-body');
    const { header, label } = createSidebarSectionHeader(sectionEl, {
      sectionId,
      labelText: section.title,
      body: list,
      labelId: `${sectionId}-label`,
      labelTitle: section.title,
    });
    list.setAttribute('aria-labelledby', label.id);
    sectionEl.appendChild(header);
    sectionEl.appendChild(list);
    inner.appendChild(sectionEl);
  }

  nav.appendChild(inner);
  VKSidebarReorder.refresh();
  restoreFocus();
  applyUsageBadge();
}

// 再起動案内の最新状態を保持する。
let restartRequiredState = { restartRequired: false, tabs: [] };

let configReflectionInitialized = false;
let configReflectionRevision = -1;
let configReflectionToastTimer = null;
let lastConfigReflectionToastAt = 0;
let lastConfigReflectionMessage = '';
let pendingConfigReflection = false;
let hasConfigReflected = false;
let configReflectionCorrectionUntil = 0;
let partialConfigReflection = false;
let configFailedFiles = [];
let restartRequiredKnown = false;
let restartRequiredUnknownCount = 0;

function updateConfigReadErrorNotices() {
  document.querySelectorAll('.config-read-error').forEach((notice) => {
    const signature = JSON.stringify(configFailedFiles);
    if (notice.dataset.files === signature) return;
    notice.dataset.files = signature;
    notice.hidden = configFailedFiles.length === 0;
    notice.querySelector('.config-read-error-files').replaceChildren(...configFailedFiles.map((file) => {
      const item = document.createElement('li');
      item.textContent = file;
      return item;
    }));
  });
}

async function refreshConfigReflection({ throwOnError = false } = {}) {
  try { updateConfigReflection(await VKIpc.invoke('app:config-reflection')); }
  catch (error) {
    // 保存直後の確認に失敗した場合は、ガイド起動を成功扱いにしない。
    if (throwOnError) throw error;
  }
}

function updateConfigReflection(state) {
  if (!state || typeof state !== 'object' || state.revision <= configReflectionRevision) return;
  configReflectionRevision = state.revision;
  const failedFiles = [...new Set(state.failedFiles || [])].sort();
  const firstFailure = configFailedFiles.length === 0 && failedFiles.length > 0;
  const recovered = configFailedFiles.length > 0 && failedFiles.length === 0;
  configFailedFiles = failedFiles;
  updateConfigReadErrorNotices();
  // 常設カードは live region にせず、状態の変化だけを既存の status トーストで通知する。
  if (firstFailure) showGenericToast('設定を読み込めませんでした。設定ファイルを修正して保存してください');
  else if (recovered) showGenericToast('設定ファイルの読み込みが復旧しました', 'success');
  if (state.config) {
    newPaneStartupDir = state.config.newPaneStartupDir;
    newPaneAutoLaunchClaude = state.config.newPaneAutoLaunchClaude;
    confirmClosePref = state.config.confirmClose;
    terminalLinkClickModePref = state.config.terminalLinkClickMode;
    waitingExcludeCwdPatterns = state.config.waitingExcludeCwdPatterns;
  }
  clearTimeout(configReflectionToastTimer);
  if (failedFiles.length) pendingConfigReflection = false;
  else if (configReflectionInitialized && (state.changedKeys?.length || state.eventChanged)) pendingConfigReflection = true;
  if (pendingConfigReflection) configReflectionToastTimer = setTimeout(async () => {
    await refreshRestartRequired();
    flushConfigReflectionNotification();
  }, 1200);
  configReflectionInitialized = true;
}

function flushConfigReflectionNotification() {
  const now = Date.now();
  // 訂正期限を延長せず、後日の再起動専用設定による誤通知を防ぐ。
  if (pendingConfigReflection && restartRequiredKnown && !configFailedFiles.length) {
    hasConfigReflected = true;
    configReflectionCorrectionUntil = now + 15000;
  }
  const decision = window.VKConfigReflectionPolicy.reflectionDecision({
    pending: pendingConfigReflection || (now <= configReflectionCorrectionUntil && !!lastConfigReflectionMessage && restartRequiredKnown
      && lastConfigReflectionMessage !== (restartRequiredState.restartRequired ? '一部の設定を反映しました' : '設定を反映しました')),
    failed: configFailedFiles.length > 0,
    restartRequired: restartRequiredKnown ? restartRequiredState.restartRequired : null,
    lastMessage: lastConfigReflectionMessage, lastAt: lastConfigReflectionToastAt, now: Date.now(),
  });
  pendingConfigReflection = decision.pending;
  if (decision.partial !== null) partialConfigReflection = hasConfigReflected && decision.partial;
  updatePartialConfigReflectionNotices();
  if (decision.message) {
    showGenericToast(decision.message, 'success');
    lastConfigReflectionMessage = decision.message;
    lastConfigReflectionToastAt = Date.now();
  }
}

function updatePartialConfigReflectionNotices() {
  const text = '残りの設定は再起動後に反映されます';
  document.querySelectorAll('#sidebar-restart-required, .settings-restart-notice').forEach((element) => {
    let detail = element.querySelector('.config-reflection-partial');
    if (!detail) {
      detail = document.createElement('p');
      detail.className = 'config-reflection-partial';
      element.querySelector('p')?.after(detail);
    }
    const nextText = partialConfigReflection ? text : '';
    if (detail.textContent !== nextText) detail.textContent = nextText;
    if (detail.hidden !== !partialConfigReflection) detail.hidden = !partialConfigReflection;
  });
}

let restartRequiredInflight = null;
// 同時の読み直しは進行中の要求を共有する。
function refreshRestartRequired() {
  if (restartRequiredInflight) return restartRequiredInflight;
  restartRequiredInflight = updateRestartRequired().finally(() => { restartRequiredInflight = null; });
  return restartRequiredInflight;
}

async function updateRestartRequired() {
  try {
    const state = await VKIpc.invoke('app:restart-required');
    // 未確認時は直前の案内を保ち、成功と断定する通知を保留する。
    restartRequiredKnown = !!(state && typeof state === 'object' && !Array.isArray(state)
      && state.unknown !== true && typeof state.restartRequired === 'boolean' && Array.isArray(state.tabs)
      && state.tabs.every((tab) => typeof tab === 'string'));
    if (restartRequiredKnown) restartRequiredState = { restartRequired: state.restartRequired, tabs: state.restartRequired ? state.tabs : [] };
  } catch (_error) {
    restartRequiredKnown = false;
  }
  // 未確認が続く場合も、内部エラーや内容をログへ流さない。
  if (restartRequiredKnown) restartRequiredUnknownCount = 0;
  else if (++restartRequiredUnknownCount === 3) console.warn('再起動要否を確認できません: restart-required.json');
  if (restartRequiredKnown) partialConfigReflection = hasConfigReflected && restartRequiredState.restartRequired;
  updatePartialConfigReflectionNotices();
  const notice = document.getElementById('sidebar-restart-required');
  if (notice) {
    if (!restartRequiredState.restartRequired && notice.contains(document.activeElement)) {
      [document.querySelector('#sidebar-settings > .sidebar-section-header'), document.getElementById('settings-btn')]
        .find(canRestoreModalFocus)?.focus();
    }
    if (notice.hidden !== !restartRequiredState.restartRequired) notice.hidden = !restartRequiredState.restartRequired;
  }
  document.querySelectorAll('.settings-restart-notice').forEach((element) => {
    const hidden = !restartRequiredState.tabs.includes(element.dataset.tabId);
    if (hidden && element.contains(document.activeElement)) {
      const panel = element.closest('.settings-tab-panel');
      document.getElementById(panel?.getAttribute('aria-labelledby'))?.focus();
    }
    if (element.hidden !== hidden) element.hidden = hidden;
  });
}

// サイドバーのラッパー（.sidebar）を組み立てる（issue #89）。
// 中身は「固定ヘッダーの使用量カード」「スクロールする nav（メニュー内側 + 格納ペイン
// セクション）」と「幅リサイズハンドル」。開閉トランジション・可変幅の基準はこのラッパー側に持たせる。
function createSidebar() {
  const aside = document.createElement('aside');
  aside.id = 'sidebar';
  aside.className = 'sidebar';

  aside.appendChild(createSidebarUsageCard());
  aside.appendChild(createSidebarCodexUsageCard());

  const nav = document.createElement('nav');
  nav.id = 'sidebar-menu';
  nav.className = 'sidebar-menu';
  nav.setAttribute('aria-label', 'メインメニュー');

  // 警告直後の境界として残す。追加メニューのカードは nav 直下で並べる。
  const inner = document.createElement('div');
  inner.className = 'sidebar-menu-inner';
  nav.appendChild(inner);

  // 警告は並べ替えから除外し、スクロール領域の先頭に置く。
  const restartNotice = document.createElement('div');
  restartNotice.id = 'sidebar-restart-required';
  restartNotice.className = 'sidebar-restart-required sidebar-section-card';
  restartNotice.hidden = true;
  restartNotice.innerHTML = '<p>設定の反映にアプリの再起動が必要です</p><button type="button" class="settings-secondary-button">設定を確認</button>';
  restartNotice.querySelector('button').addEventListener('click', () => openSettingsModal(restartRequiredState.tabs[0]));
  nav.insertBefore(restartNotice, inner);
  const configError = document.createElement('div');
  configError.id = 'sidebar-config-read-error';
  configError.className = 'sidebar-restart-required sidebar-section-card';
  configError.classList.add('config-read-error');
  configError.hidden = true;
  configError.innerHTML = '<p>設定を読み込めませんでした。設定ファイルを修正して保存してください</p><ul class="config-read-error-files"></ul>';
  nav.insertBefore(configError, restartNotice);
  nav.appendChild(createSidebarSettingsCard());
  if (helpEntryEnabled) {
    const card = createSidebarSettingsCard({ id: 'sidebar-help', labelText: '使い方・ヘルプ', onClick: () => openSettingsModal(VKHelpEntry.TAB_ID) });
    card.classList.add('sidebar-help-entry');
    nav.appendChild(card);
  }
  nav.appendChild(createResidentAgentsGroup());
  nav.appendChild(createTaskListContainer());
  const addonLists = document.createElement('div');
  addonLists.id = 'addon-widget-lists';
  nav.appendChild(addonLists);
  nav.appendChild(createPaneStashContainer());

  aside.appendChild(nav);
  aside.appendChild(createSidebarResizer());
  VKSidebarReorder.observe(aside);
  return aside;
}

// 常駐エージェントのグループ（issue #730）。「使い方・ヘルプ」とタスク一覧の間に置く。
// 一覧の組み立てと更新は renderer/residentSidebar.js が持ち、ここでは画面全体の部品（ペイン・確認・編集画面）を渡す。
function createResidentAgentsGroup() {
  residentRoomView = VKResidentRoomView.create({
    document, ipc: VKIpc, escapeLayers, focusTraps, storage: { getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) },
    onOpen: () => { residentRoomCaller = null; showResidentRoom(); },
    onResume: id => residentSidebar?.resumeFromRoom(id),
    onShowPane: id => residentSidebar?.showPaneFromRoom(id),
    onThreadChange: () => { if (paneFocusMode?.room) releaseRoomPane({ focus: 'none' }); },
    onWorkPanesChange: keys => {
      if (keys.length === roomThreadWorkKeys.size && keys.every(key => roomThreadWorkKeys.has(key))) return;
      roomThreadWorkKeys = new Set(keys);
      if (paneFocusMode?.room) renderWorkPaneAddition();
    },
    onToggleWide: () => { residentRoomColumn?.toggleWide('room'); syncInternalBrowserLayout(); },
    onHide: () => { hideResidentPane({ focus: 'caller', leaveRoom: true }); if (residentRoomCaller && residentSidebar?.focusCard(residentRoomCaller)) { residentRoomCaller = null; return; } if (!sidebarOpen || !residentRoomView.focusRow()) document.getElementById('menu-btn')?.focus(); },
    confirmDelete: () => openResidentConfirmDialog(['やりとりの記録がすべて消えます。元には戻せません。', '動いている作業ペインは止まらず、左の「ほかのペイン」に移ります。'], { title: 'このスレッドを削除しますか？', action: '削除する', modalClass: 'resident-room-delete-confirm' }),
    announce: text => residentSidebar?.announce(text),
  });
  // 通知から開くときは、以前のカードをフォーカスの戻し先にしない。
  VKIpc.on('resident-room:open-message', request => { residentRoomCaller = null; showResidentRoom(); residentRoomView.openMessage(request); });
  residentSidebar = createResidentSidebar({
    document,
    ipc: VKIpc,
    getPane: residentPaneSnapshot,
    openRoom: agent => { residentRoomCaller = agent.id; showResidentRoom(); residentRoomView.openAgent(agent); },
    onRoomSync: snapshot => residentRoomView.syncSidebar(snapshot),
    // 列が隠れている間は表示中にしない（カードの「ペインを表示」で列を前に出す）。
    getShownPaneId: () => (paneFocusMode?.resident && !roomPaneHidden ? paneFocusMode.selectedId : null),
    showPane: paneId => showResidentPane(paneId),
    focusPane,
    hideShownPane: termId => {
      const shown = paneFocusMode?.resident ? terminals[paneFocusMode.selectedId] : null;
      // 終わる常駐ペイン自身のターミナルで入力していたときは、フォーカスを動かさない（続けて打つ文字を別のペインへ届けない）。
      if (shown && termId != null && String(shown.termId) === String(termId)) hideResidentPane({ focus: terminalPaneIdOfFocus() === paneFocusMode.selectedId ? 'caller' : 'none' });
    },
    confirmStop: openResidentStopConfirmDialog,
    hasHeldDraft: agentId => !!residentHandoffDrafts.get(agentId)?.text.trim(),
    openEditor: (id, options) => openResidentAgents(id || undefined, options),
    createHeader: createSidebarSectionHeader,
    backgroundReason: BACKGROUND_WORK_REASON,
    onAgentState: handleResidentAgentState,
    onDefinitionsLoaded: refreshResidentPaneNames,
    // 戻し先が使えず（サイドバーが閉じているなど）フォーカスが body のままのときの行き先。
    // 呼ぶのは、利用者が確認ダイアログ・編集画面を閉じたときだけ（利用者の操作の結果）。
    focusFallback: agentId => { if (isFocusLost()) focusAfterResidentHidden(agentId ?? null, { userInitiated: true }); },
  });
  residentSidebar.load();
  return residentSidebar.section;
}

// 常駐エージェントの停止の確認。
function openResidentStopConfirmDialog(message) {
  return openResidentConfirmDialog([message], { label: '常駐エージェントを停止する確認', action: '停止する', actionClass: 'resident-stop-confirm' });
}

// 常駐エージェントと相談ルームの、赤いボタンで実行する確認。既存の確認ダイアログと同じ作りで、初期フォーカスはキャンセル。
// 実行するなら true、キャンセル・Esc・背景クリックなら false で解決する。title が無いときは label を名前にする。
function openResidentConfirmDialog(paragraphs, { title = '', label = title, action, actionClass = '', modalClass = '' }) {
  return new Promise(resolve => {
    hideTermLinkTooltip();
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const modal = document.createElement('div');
    modal.className = `confirm-modal ${modalClass}`.trim();
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    let titleEl = null;
    if (title) {
      titleEl = document.createElement('h2');
      titleEl.className = 'confirm-title';
      titleEl.id = 'resident-confirm-title';
      titleEl.textContent = title;
      modal.setAttribute('aria-labelledby', titleEl.id);
    } else modal.setAttribute('aria-label', label);
    const msgEl = document.createElement('div');
    msgEl.className = 'confirm-message';
    msgEl.id = 'resident-stop-confirm-body';
    for (const text of paragraphs) {
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      msgEl.appendChild(paragraph);
    }
    modal.setAttribute('aria-describedby', msgEl.id);
    const actions = document.createElement('div');
    actions.className = 'confirm-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'confirm-cancel';
    cancelBtn.textContent = 'キャンセル';
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = `confirm-close-pane ${actionClass}`.trim();
    stopBtn.textContent = action;
    actions.append(cancelBtn, stopBtn);
    if (titleEl) modal.append(titleEl);
    modal.append(msgEl, actions);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    let unregisterEscapeLayer = () => {};
    let releaseFocusTrap = () => {};
    let settled = false;
    const finish = answer => {
      if (settled) return;
      settled = true;
      unregisterEscapeLayer();
      releaseFocusTrap();
      // 閉じるときに自分ではフォーカスを戻さない。聞き直すときに一度停止ボタンへ戻ってから次のキャンセルへ移らないよう、
      // 戻すのは呼び出し元（residentSidebar の onToggle）が、聞き直さずに終える出口で1回だけ行う。
      overlay.remove();
      resolve(answer);
    };
    unregisterEscapeLayer = escapeLayers.register(() => finish(false));
    overlay.addEventListener('mousedown', e => {
      if (e.target !== overlay) return;
      e.preventDefault();
      finish(false);
    });
    cancelBtn.addEventListener('click', () => finish(false));
    stopBtn.addEventListener('click', () => finish(true));
    releaseFocusTrap = focusTraps.activate(modal, { initialFocus: cancelBtn });
  });
}

function createSidebarSettingsCard({ id = 'sidebar-settings', labelText = '設定', onClick = () => openSettingsModal() } = {}) {
  // 領域名と見出しボタン名の二重読み上げを避けるため div とする。
  const card = document.createElement('div');
  card.id = id;
  card.className = 'sidebar-section-card sidebar-settings-entry';

  const header = document.createElement('button');
  header.type = 'button';
  header.className = 'sidebar-section-header';
  header.appendChild(createMenuIcon('⚙'));

  const label = document.createElement('span');
  label.className = 'sidebar-section-label';
  label.textContent = labelText;
  label.title = labelText;
  header.appendChild(label);
  header.addEventListener('click', onClick);

  card.appendChild(header);
  // 見出しボタンの兄弟に置き、Tab 順を見出し・上・下にする。
  VKSidebarReorder.addControls(card, card, labelText);
  return card;
}

function createSidebarUsageCard() {
  const section = document.createElement('section');
  section.id = 'sidebar-usage';
  section.className = 'sidebar-usage sidebar-section-card';
  section.hidden = true;
  section.setAttribute('aria-label', 'Claude使用量');

  const body = document.createElement('div');
  body.id = 'sidebar-usage-body';
  body.className = 'sidebar-usage-body sidebar-section-body';
  body.setAttribute('aria-live', 'polite');

  const { header } = createSidebarSectionHeader(section, {
    sectionId: section.id,
    labelText: 'Claude使用量',
    body,
  });
  section.appendChild(header);
  section.appendChild(body);
  return section;
}

function createSidebarCodexUsageCard() {
  const section = document.createElement('section');
  section.id = 'sidebar-codex-usage';
  section.className = 'sidebar-usage sidebar-section-card';
  section.hidden = true;
  section.setAttribute('aria-label', 'Codex使用量');

  const body = document.createElement('div');
  body.id = 'sidebar-codex-usage-body';
  body.className = 'sidebar-usage-body sidebar-section-body';
  body.setAttribute('aria-live', 'polite');

  const { header } = createSidebarSectionHeader(section, {
    sectionId: section.id,
    labelText: 'Codex使用量',
    body,
  });
  section.appendChild(header);
  section.appendChild(body);
  return section;
}

// 担当者フィルタのモードを localStorage に保持する（issue #226）。
//   'self'（自分のみ・デフォルト） / 'all'（全員） / 'none'（担当なし） / '<login>'（個別担当者）
// GitHub モードかつ viewer 判明時のみプルダウンを表示する。未設定時は 'self'。
const TASK_ASSIGNEE_FILTER_KEY = 'vkt.taskAssigneeFilter';
const TASK_ASSIGNEE_FILTER_DEFAULT = 'self';
let taskKeyword = '';
let taskKeywordComposing = false;
let taskCountTimer = null;
function readTaskAssigneeFilter() {
  try {
    const value = localStorage.getItem(TASK_ASSIGNEE_FILTER_KEY);
    return (typeof value === 'string' && value) ? value : TASK_ASSIGNEE_FILTER_DEFAULT;
  } catch (e) { return TASK_ASSIGNEE_FILTER_DEFAULT; }
}
function writeTaskAssigneeFilter(mode) {
  try { localStorage.setItem(TASK_ASSIGNEE_FILTER_KEY, mode); }
  catch (e) { /* プライベートモード等で保存失敗しても無視 */ }
}

// 担当者フィルタの選択肢導出・モード解決・絞り込みは共有契約（utils/widgetContract.js）に移管した。
// chrome 側は render 結果の filterOptions / filterMode / visibleItems を使ってプルダウンを更新する。

// vk-orchestrator の tasks-view.json を読み取り専用で表示するセクション。
function createTaskListContainer() {
  const section = document.createElement('section');
  section.id = 'task-list';
  section.className = 'task-list sidebar-section-card';
  section.hidden = true;
  section.setAttribute('aria-label', 'タスク');

  // 担当者で絞り込むプルダウン。GitHub モードかつ viewer 判明時のみ renderWidget が表示する。
  // 初期状態は非表示。選択肢・表示/非表示は描画のたびに更新する。
  const filter = document.createElement('select');
  filter.className = 'task-list-assignee-filter';
  filter.setAttribute('aria-label', '担当者で絞り込み');
  filter.hidden = true;
  filter.addEventListener('change', () => {
    writeTaskAssigneeFilter(filter.value);
    renderWidget();
  });

  // カード一覧とは別の DOM に置き、更新中も入力とフォーカスを保持する。
  const filterRow = document.createElement('div');
  filterRow.className = 'task-list-filter-row';
  filterRow.setAttribute('role', 'search');
  filterRow.hidden = true;
  const keywordBox = document.createElement('div');
  keywordBox.className = 'task-list-keyword-box';
  const searchIcon = document.createElement('span');
  searchIcon.className = 'task-list-search-icon';
  searchIcon.setAttribute('aria-hidden', 'true');
  searchIcon.textContent = '⌕';
  const keywordInput = document.createElement('input');
  keywordInput.className = 'task-list-keyword';
  keywordInput.type = 'search';
  keywordInput.placeholder = '絞り込み';
  keywordInput.setAttribute('aria-label', 'タスクをキーワードで絞り込み（番号・タイトル・リポジトリ名）');
  keywordInput.title = '番号・タイトル・リポジトリ名で絞り込み';
  const clearKeyword = () => {
    taskKeyword = '';
    keywordInput.value = '';
    renderWidget();
    keywordInput.focus();
  };
  keywordInput.addEventListener('compositionstart', () => { taskKeywordComposing = true; });
  keywordInput.addEventListener('compositionend', () => {
    taskKeywordComposing = false;
    taskKeyword = keywordInput.value;
    renderWidget();
  });
  keywordInput.addEventListener('input', () => {
    if (taskKeywordComposing) return;
    taskKeyword = keywordInput.value;
    renderWidget();
  });
  keywordInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (event.isComposing || taskKeywordComposing) {
      // IME の変換取り消しは妨げず、サイドバーの閉鎖処理には渡さない。
      event.stopPropagation();
      return;
    }
    if (taskKeyword) {
      event.preventDefault();
      // 入力の消去だけを行い、サイドバー全体の Escape 処理へ渡さない。
      event.stopPropagation();
      clearKeyword();
    }
  });
  const clearButton = document.createElement('button');
  clearButton.type = 'button';
  clearButton.className = 'task-list-keyword-clear';
  clearButton.setAttribute('aria-label', '絞り込みキーワードを消去');
  clearButton.textContent = '×';
  clearButton.hidden = true;
  clearButton.addEventListener('click', clearKeyword);
  keywordBox.append(searchIcon, keywordInput, clearButton);
  filterRow.append(keywordBox, filter);

  // 再取得の依頼ボタン（issue #617）。宣言に refreshCommand があるときだけ updateTaskRefreshButton が表示する。
  const refreshButton = createTaskRefreshButton();
  const body = document.createElement('div');
  body.id = 'task-list-body';
  body.className = 'task-list-body sidebar-section-body';

  const notice = document.createElement('div');
  notice.className = 'task-list-stale';
  notice.setAttribute('role', 'status');
  notice.textContent = 'Orchestrator 停止中';
  notice.hidden = true;

  const list = document.createElement('div');
  list.className = 'task-list-groups';

  // フィルタ結果の件数を控えめにアナウンスする live region（視覚的には隠す）。
  const liveCount = document.createElement('div');
  liveCount.className = 'task-list-live';
  liveCount.setAttribute('aria-live', 'polite');

  body.appendChild(notice);
  body.appendChild(filterRow);
  body.appendChild(list);
  body.appendChild(liveCount);

  const { header } = createSidebarSectionHeader(section, {
    sectionId: section.id,
    labelText: 'タスク',
    toggleLabelText: 'タスク一覧',
    body,
    controls: [refreshButton],
    labelClassName: 'task-list-title-text',
  });
  section.appendChild(header);
  section.appendChild(body);
  return section;
}

// タスク一覧の再取得ボタン（issue #617）を作る。取得中は disabled にせず aria-disabled で押せなくし、
// キーボードで押した直後にフォーカスが外れないようにする。
function createTaskRefreshButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn task-list-refresh';
  button.setAttribute('aria-label', TASK_REFRESH_LABEL);
  button.title = TASK_REFRESH_LABEL;
  button.setAttribute('aria-busy', 'false');
  button.hidden = true;
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', 'task-list-refresh-icon');
  icon.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', 'icons/ui.svg#rotate-cw');
  icon.appendChild(use);
  button.appendChild(icon);
  taskRefreshState = window.VKTaskRefreshState.createTaskRefreshState({
    timeoutMs: TASK_REFRESH_TIMEOUT_MS,
    onChange: (busy) => setTaskRefreshBusy(button, busy),
  });
  button.addEventListener('click', () => { requestTaskRefresh(); });
  return button;
}

// 取得中の表示（回転・aria-busy・押せない状態・読み上げ名・ツールチップ）を切り替える。
function setTaskRefreshBusy(button, busy) {
  const label = busy ? TASK_REFRESH_BUSY_LABEL : TASK_REFRESH_LABEL;
  button.classList.toggle('is-busy', busy);
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (busy) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
  button.setAttribute('aria-label', label);
  button.title = label;
}

// 宣言の refreshCommand 断片を main へ渡し、commands.jsonl へ 1 行追記してもらう。
// 新しい一覧（押した時刻より新しい updatedAt）が届くか、一定時間たつまで取得中にする。
async function requestTaskRefresh() {
  if (!taskRefreshState || taskRefreshState.isBusy()) return;
  const widget = lastWidgetPayload && lastWidgetPayload.widget;
  const fragment = widget && widget.refreshCommand;
  if (!fragment || !lastWidgetPayload.commandsConfigured) return;

  const token = taskRefreshState.start();
  if (token === null) return;
  let failure = null;
  try {
    const res = await VKIpc.invoke('widgets:command', fragment);
    if (!res || !res.ok) failure = res && res.error;
  } catch (e) {
    failure = e;
  }
  if (failure === null) return;
  console.warn('タスクの再取得の依頼に失敗しました', failure);
  // 今の依頼の失敗のときだけ解除して知らせる。押し直した後に古い依頼の失敗が遅れて届いても、
  // 取得中の依頼が失敗したように見せない。
  if (taskRefreshState.finish(token)) showGenericToast(TASK_REFRESH_FAILED_TEXT);
}

// 描画のたびに、再取得ボタンの表示と取得中の解除を判定する。
// 宣言に refreshCommand が無い版のオーケストレーター、または commands.jsonl が未設定のときは出さない。
function updateTaskRefreshButton(section, payload) {
  const button = section.querySelector('.task-list-refresh');
  if (!button || !taskRefreshState) return;
  const widget = payload && payload.widget;
  const configured = !!(payload && payload.commandsConfigured);
  const available = !!(widget && widget.refreshCommand) && configured;
  if (button.hidden !== !available) button.hidden = !available;
  if (!available) {
    taskRefreshState.cancel();
    return;
  }
  taskRefreshState.finishIfNewer(Date.parse(widget.updatedAt || ''));
}

// 格納ペインを収めるセクション（見出し＋リスト）。中身は renderPaneStash が更新する。
function createPaneStashContainer() {
  const section = document.createElement('section');
  section.id = 'pane-stash';
  section.className = 'pane-stash sidebar-section-card';
  section.hidden = true;
  section.setAttribute('aria-label', '格納したペイン');

  const list = document.createElement('ul');
  list.id = 'pane-stash-body';
  list.className = 'pane-stash-list sidebar-section-body';

  const { header } = createSidebarSectionHeader(section, {
    sectionId: section.id,
    labelText: '格納したペイン',
    body: list,
  });
  section.appendChild(header);
  section.appendChild(list);
  return section;
}

// サイドバー右端の幅リサイズハンドル（グリッドの .grid-handle 相当のアクセシブル版）。
function createSidebarResizer() {
  const h = document.createElement('div');
  h.className = 'sidebar-resizer';
  h.setAttribute('role', 'separator');
  h.setAttribute('aria-orientation', 'vertical');
  h.setAttribute('aria-label', 'サイドバーの幅を変更');
  h.setAttribute('tabindex', '0');
  h.setAttribute('aria-valuemin', String(SIDEBAR_MIN_WIDTH));
  h.setAttribute('aria-valuemax', String(sidebarMaxWidth()));
  h.setAttribute('aria-valuenow', String(getSidebarWidth()));
  h.addEventListener('mousedown', startSidebarResize);
  h.addEventListener('keydown', onSidebarResizerKey);
  return h;
}

function ensureSidebar(root) {
  let el = root.querySelector('#sidebar');
  if (!el) {
    el = createSidebar();
    renderSidebarMenu();
    renderSidebarUsage(lastUsageSnapshot);
    renderSidebarCodexUsage(lastCodexUsageSnapshot);
    renderWidget();
    renderPaneStash();
  }
  return el;
}

// ─── Sidebar width（issue #89）────────────────────────────────────────────────
// 上限はウィンドウ幅の約 45%（40〜50% の範囲）。狭いウィンドウでもグリッドを潰さない。
function sidebarMaxWidth() {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.round(window.innerWidth * 0.45));
}

function clampSidebarWidth(w) {
  // 数値化できない値（NaN / undefined / 文字列など）は既定幅にフォールバックする。
  const n = Number(w);
  if (!Number.isFinite(n)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(sidebarMaxWidth(), Math.round(n)));
}

// 現在のサイドバー幅（セッション内保持値、無ければ既定）をクランプして返す。
function getSidebarWidth() {
  const w = tree && typeof tree.sidebarWidth === 'number' ? tree.sidebarWidth : DEFAULT_SIDEBAR_WIDTH;
  return clampSidebarWidth(w);
}

// 幅を確定し、CSS カスタムプロパティ・aria 値・セッション保持値を更新する。
function setSidebarWidth(w) {
  const width = clampSidebarWidth(w);
  if (tree) tree.sidebarWidth = width;
  const aside = document.getElementById('sidebar');
  if (aside) aside.style.setProperty('--vktm-sidebar-width', `${width}px`);
  const handle = document.querySelector('.sidebar-resizer');
  if (handle) {
    handle.setAttribute('aria-valuemin', String(SIDEBAR_MIN_WIDTH));
    handle.setAttribute('aria-valuemax', String(sidebarMaxWidth()));
    handle.setAttribute('aria-valuenow', String(width));
  }
  syncInternalBrowserLayout();
}

function startSidebarResize(e) {
  e.preventDefault();
  e.stopPropagation();
  cancelLayoutTransition();
  sidebarResizeState = { startX: e.clientX, startWidth: getSidebarWidth() };
  document.body.classList.add('resizing-sidebar');
}

// 左右矢印キーで幅を増減する（Shift で大きめステップ）。
function onSidebarResizerKey(e) {
  const step = e.shiftKey ? 40 : 16;
  let w = getSidebarWidth();
  if (e.key === 'ArrowLeft') w -= step;
  else if (e.key === 'ArrowRight') w += step;
  else return;
  e.preventDefault();
  setSidebarWidth(w);
  debouncedFitAll();
  requestAnimationFrame(fitAll);
}

// ─── Pane stash rendering（issue #89）─────────────────────────────────────────
// 格納ペインのコンパクト表示を stashOrder に従って組み立てる。
// xterm 要素の再取り付けは render() の共通ループが担う（ここでは器だけ作る）。
function renderPaneStash() {
  const section = document.getElementById('pane-stash');
  if (!section) return;
  // 相談ルームの表示中は、表示中のスレッドの作業ペインを重ねて出さない（タイトル下の一覧にある）。
  const roomOpen = typeof paneFocusMode !== 'undefined' && paneFocusMode?.room === true;
  const all = (tree && Array.isArray(tree.stashOrder)) ? tree.stashOrder : [];
  const stash = roomOpen ? all.filter(id => !roomThreadWorkKeys.has(terminals[id]?.workKey)) : all;
  // 0 件のときはセクションごと隠す。
  section.hidden = stash.length === 0;
  const heading = roomOpen ? 'ほかのペイン' : '格納したペイン';
  const headingLabel = section.querySelector('.sidebar-section-label');
  if (headingLabel && headingLabel.textContent !== heading) {
    headingLabel.textContent = headingLabel.title = heading;
    section.setAttribute('aria-label', heading);
    const toggle = section.querySelector('.sidebar-section-toggle');
    if (toggle) updateSidebarSectionToggle(toggle, heading, !section.classList.contains('collapsed'));
  }
  const list = section.querySelector('.pane-stash-list');
  if (!list) return;
  list.replaceChildren();
  stash.forEach((id, idx) => {
    list.appendChild(renderStashItem(id, idx, stash.length));
  });
}

// xterm 表示トグル（― ボタン）のグリフ / ラベルを開閉状態から返す。
// aria-expanded に加えて視覚グリフも切り替える（表示中=下向き▾ / 非表示=右向き▸）。
// 並べ替えの ↑↓ とは向き（縦↔横起点）で区別する。
function stashToggleGlyph(open) { return open ? '▾' : '▸'; }
function stashToggleLabel(open) { return open ? 'ターミナルを隠す' : 'ターミナルを表示'; }
// 閉じられないか。常駐の保護（resident・residentCloseHeld の印）と、API・利用者が付けたロック（lock.close）は別に持ち、どれかがあれば閉じられない。
function isCloseLocked(t) { return t?.resident === true || t?.residentCloseHeld === true || t?.lock?.close === false; }
function closeButtonLabel(locked) { return locked ? 'このペインは保護されています（閉じられません）' : '閉じる'; }

function applyCloseButtonLock(button, locked) {
  if (!button) return;
  const label = closeButtonLabel(locked);
  button.classList.toggle('is-locked', locked);
  button.setAttribute('title', label);
  button.setAttribute('aria-label', label);
  if (locked) {
    button.setAttribute('aria-disabled', 'true');
  } else {
    button.removeAttribute('aria-disabled');
  }
}

function updatePaneCloseLock(paneId) {
  const locked = isCloseLocked(terminals[paneId]);
  applyCloseButtonLock(document.querySelector(`.pane[data-id="${paneId}"] .btn-close`), locked);
  applyCloseButtonLock(document.querySelector(`.stash-item[data-id="${paneId}"] .btn-close`), locked);
}

// ─── 宣言的ウィジェット描画（#229 / vk-orchestrator#182）──────────────────────
// タスクの語彙・色・遷移・確認文言は自前に持たず、orchestrator が書き出す宣言
// （tasks-widget.json → widgets:update）だけを共有レンダラ（renderer/widgetView.js）で描画する。
// この app.js は chrome（セクション表示制御・見出しリンク・担当者フィルタ・stale/legacy 注記）
// のみを担い、グループ／アイテム／コントロールの中身は共有レンダラに委譲する。

// 担当者フィルタの選択肢差分検出用シリアライズ区切り。value/label やエントリ境界が
// 曖昧にならないよう、通常テキストに現れない制御表示用文字（U+241F / U+241E）で区切る。
const ASSIGNEE_OPTION_FIELD_SEP = '␟';
const ASSIGNEE_OPTION_ITEM_SEP = '␞';

// CSS セレクタ用に値をエスケープする（担当者ログインや taskId に特殊文字が来ても壊さない）。
function escapeWidgetSelectorValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// 再描画は groupsEl を丸ごと作り直すため、操作中のコントロール（select）にフォーカスがあれば
// taskId + field を控え、描画後に同じコントロールへ復帰させる（ライブ更新でのフォーカス喪失防止）。
function captureWidgetFocus(groupsEl) {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !groupsEl.contains(active)) return null;
  const taskId = active.dataset.taskId;
  const field = active.dataset.field;
  if (!taskId || !field) return null;
  return { taskId, field };
}

function restoreWidgetFocus(groupsEl, saved) {
  if (!saved) return;
  const selector = `select[data-task-id="${escapeWidgetSelectorValue(saved.taskId)}"][data-field="${escapeWidgetSelectorValue(saved.field)}"]`;
  const target = groupsEl.querySelector(selector);
  if (!(target instanceof HTMLElement) || target.disabled) return;
  try {
    target.focus({ preventScroll: true });
  } catch (_e) {
    target.focus();
  }
}

// ネイティブ select ピッカーを操作中（groupsEl 内の select にフォーカスがある）かを判定する。
// orchestrator からの widgets:update 毎に groupsEl を作り直すと、開いているポップアップが閉じて
// 選択中の操作が中断される。この間は widgets:update 起因の再描画をスキップし、データだけ保持して
// blur 後（次の描画契機）に最新化する。capture/restore ではポップアップの開閉までは救えないため。
function isEditingWidgetControl(groupsEl) {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !groupsEl.contains(active)) return false;
  return active.tagName === 'SELECT';
}

// 共有レンダラの描画コントローラを一度だけ生成する。
//   sendCommand: 宣言のコマンド断片をそのまま main へ中継する（id/requestedAt は main が付与）。
//                commands.jsonl 未設定時は発行できないため即エラーで返す。
//   getFilterMode: localStorage の担当者フィルタ選択を返す（選択肢との突き合わせは共有側が行う）。
//   requestRerender: 反映待ちのタイムアウト等で共有側から再描画を要求する経路。
function ensureWidgetViewController(groupsEl) {
  if (widgetViewController) return widgetViewController;
  widgetViewController = createTaskWidgetView({
    doc: document,
    groupsEl,
    isSafeExternalUrl,
    openUrl: openExternalUrlSafe,
    openTitleUrl: showInternalBrowserChoice,
    sendCommand: async (command) => {
      if (!commandsConfigured) return { ok: false, error: 'commands-file-not-configured' };
      try {
        const res = await VKIpc.invoke('widgets:command', command);
        return res && res.ok ? { ok: true } : { ok: false, error: res && res.error };
      } catch (e) {
        console.warn('ウィジェットコマンドの送信に失敗しました', e);
        return { ok: false, error: e && e.message };
      }
    },
    getFilterMode: () => readTaskAssigneeFilter(),
    getKeyword: () => taskKeyword,
    clearKeyword: () => {
      const input = document.querySelector('.task-list-keyword');
      taskKeyword = '';
      if (input) input.value = '';
      renderWidget();
      if (input) input.focus();
    },
    showAllAssignees: () => {
      writeTaskAssigneeFilter('all');
      renderWidget();
      document.querySelector('.task-list-assignee-filter')?.focus();
    },
    requestRerender: () => renderWidget(),
    pendingTimeoutMs: TASK_PENDING_TIMEOUT_MS,
    confirmStart: (confirm) => openStartTaskConfirmDialog(confirm),
    canSendCommands: () => commandsConfigured,
    startTimeoutMs: TASK_START_TIMEOUT_MS,
  });
  return widgetViewController;
}

// 表示中ウィジェットの queue リンクから task-queue の issue 一覧 URL を導出する（issue #233）。
// GitHub モード時のみ実 http(s) URL が入るため、resolveQueueIssuesListUrl が導出できたものを返す。
function deriveWidgetIssuesListUrl(widget) {
  for (const item of widgetContract.flatItems(widget)) {
    for (const link of (item.links || [])) {
      if (link.rel !== 'queue') continue;
      const listUrl = resolveQueueIssuesListUrl(link.url);
      if (listUrl) return listUrl;
    }
  }
  return '';
}

// 見出しラベル「タスク」を、GitHub モード時のみ task-queue issue 一覧への外部リンクにする（issue #233）。
// 共通見出しの左右ゾーンは維持し、左ラベル（.task-list-title-text）の中身だけを
// 作り直して切り替える。listUrl が空ならプレーンテキストに戻す。
function updateWidgetTitleLink(section, listUrl) {
  const label = section.querySelector('.task-list-title-text');
  if (!label) return;

  // ローカルモード / URL 無し / 0 件: 従来どおりプレーンテキスト。
  if (!listUrl) {
    label.classList.remove('has-link');
    label.replaceChildren();
    label.textContent = 'タスク';
    label.title = 'タスク';
    return;
  }

  // GitHub モード: 見出しを issue 一覧への外部リンクにする。href には実 URL を入れず
  // href="#" + click で openExternalUrlSafe を呼ぶ。ツールチップ（タイトル + URL）は <a> 側に集約する。
  label.classList.add('has-link');
  label.replaceChildren();

  const link = document.createElement('a');
  link.className = 'task-list-title-link';
  link.href = '#';
  link.setAttribute('role', 'link');
  link.setAttribute('aria-label', 'タスク一覧（外部ブラウザで開く）');
  link.draggable = false;
  link.title = `タスク一覧\n${listUrl}`;

  const labelSpan = document.createElement('span');
  labelSpan.className = 'task-list-title-link-text';
  labelSpan.textContent = 'タスク';

  const iconSpan = document.createElement('span');
  iconSpan.className = 'task-list-title-link-icon';
  iconSpan.setAttribute('aria-hidden', 'true');
  // 先頭の U+2060(WORD JOINER) で「タスク」末尾と ↗ の間の改行を禁止する。
  iconSpan.textContent = '⁠↗';
  labelSpan.appendChild(iconSpan);

  link.appendChild(labelSpan);

  link.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openExternalUrlSafe(listUrl);
  });

  label.appendChild(link);
}

// 担当者フィルタ（プルダウン）の表示・選択肢を render 結果に合わせて更新する。
// info が無い / filterEnabled でないときはプルダウンを隠し、件数アナウンスも消す。
function updateWidgetFilter(section, info) {
  const filter = section.querySelector('.task-list-assignee-filter');
  const row = section.querySelector('.task-list-filter-row');
  const box = section.querySelector('.task-list-keyword-box');
  const clear = section.querySelector('.task-list-keyword-clear');
  const liveCount = section.querySelector('.task-list-live');
  if (!filter) return;

  // 解除後に古い検索結果を遅れて読み上げないよう、予約を破棄する。
  if (!taskKeyword) {
    clearTimeout(taskCountTimer);
    taskCountTimer = null;
  }

  row.hidden = !(taskKeyword || (info && info.totalItems > 0));
  box.classList.toggle('is-active', !!taskKeyword.trim());
  clear.hidden = !taskKeyword;

  if (!info || !info.filterEnabled) {
    filter.hidden = true;
    if (!taskKeyword && liveCount && liveCount.textContent !== '') liveCount.textContent = '';
    if (taskKeyword && info) scheduleTaskCount(info.visibleItems, liveCount);
    return;
  }

  // 選択肢が変わったときだけ作り直す（毎回作り直すと開いている最中に閉じるなどの副作用が出るため）。
  const options = Array.isArray(info.filterOptions) ? info.filterOptions : [];
  const currentOptions = Array.from(filter.options)
    .map((opt) => `${opt.value}${ASSIGNEE_OPTION_FIELD_SEP}${opt.textContent}`)
    .join(ASSIGNEE_OPTION_ITEM_SEP);
  const nextOptions = options
    .map((opt) => `${opt.value}${ASSIGNEE_OPTION_FIELD_SEP}${opt.label}`)
    .join(ASSIGNEE_OPTION_ITEM_SEP);
  if (currentOptions !== nextOptions) {
    filter.replaceChildren();
    options.forEach((opt) => {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      filter.appendChild(el);
    });
  }
  filter.value = info.filterMode;
  filter.hidden = false;
  if (taskKeyword) scheduleTaskCount(info.visibleItems, liveCount);
  else if (liveCount && liveCount.textContent !== `${info.visibleItems}件表示`) liveCount.textContent = `${info.visibleItems}件表示`;
}

function scheduleTaskCount(count, liveCount) {
  clearTimeout(taskCountTimer);
  taskCountTimer = setTimeout(() => {
    if (liveCount) liveCount.textContent = `${count}件表示`;
  }, 500);
}

// widgets:update で受けた中継ペイロード { widget, legacyNotice, commandsConfigured } を描画する。
// widget があれば共有レンダラで描画し、無く legacyNotice のみのときはタスク語彙を復活させず
// 「orchestrator の更新が必要な可能性があります」の注記だけを出す（dual-write 期間の後方互換）。
function renderWidget(fromUpdate) {
  const section = document.getElementById('task-list');
  if (!section) return;
  const staleNotice = section.querySelector('.task-list-stale');
  const groupsEl = section.querySelector('.task-list-groups');
  if (!groupsEl) return;

  // 再取得ボタンは見出し側にあり一覧の再描画と独立しているため、編集中で再描画を見送るときも更新する。
  updateTaskRefreshButton(section, lastWidgetPayload);

  // ネイティブ select ピッカー操作中、または編集パネルで下書き編集中は widgets:update 起因の
  // 再描画をスキップする（データは lastWidgetPayload に保持済み。閉じた後の次描画で最新化）。
  // 保存中・開始中は反映の検知が必要なため、更新描画を通して syncPending / syncStarting に渡す。
  // プルダウン操作中でも、届いた一覧で開始中のタスクが終わるときは書き直す（見送ると「開始中…」が
  // 期限まで残るため）。書き直しはその 1 回だけで、フォーカスは描画側がプルダウンへ戻す。
  const settlesStart = !!(
    widgetViewController
    && lastWidgetPayload
    && widgetViewController.isStartingSettledBy(lastWidgetPayload.widget || null)
  );
  if (
    fromUpdate
    && !settlesStart
    && (
      isEditingWidgetControl(groupsEl)
      || (
        widgetViewController
        && widgetViewController.hasOpenEditor()
        && !widgetViewController.hasPending()
        && !widgetViewController.hasStarting()
      )
    )
  ) return;

  const payload = lastWidgetPayload;
  const widget = payload && payload.widget ? payload.widget : null;
  const legacyNotice = !!(payload && payload.legacyNotice);
  if (payload && typeof payload.commandsConfigured === 'boolean') {
    commandsConfigured = payload.commandsConfigured;
  }

  // セクション表示制御: 一度でも新鮮な widget を見たら以後は表示を維持する（既存 util を流用）。
  // staleness の閾値は宣言（widget.staleThresholdMs）から受け、無ければフォールバック既定値を使う。
  const staleMs = (widget && Number.isFinite(widget.staleThresholdMs))
    ? widget.staleThresholdMs
    : WIDGET_STALE_FALLBACK_MS;
  const visibility = computeTaskSectionVisibility(widget, {
    hasSeenFresh: hasSeenFreshWidget,
    staleMs,
  });
  hasSeenFreshWidget = visibility.hasSeenFresh;
  const stale = !!widget && visibility.stale;
  // セットアップ未完了と判定されているときは、停止の理由を伝えるためタスク欄を隠さない。
  // 判定が出るまで（allRequiredOk が null のとき）は今の文言のまま。
  const setupStopped = !!setupPanel && setupPanel.isIncomplete() && (!widget || stale);
  // legacyNotice のみ（widget 無し）のときも更新が必要な旨を伝えるためセクションを表示する。
  const shouldShow = visibility.shouldShow || legacyNotice || setupStopped;

  section.hidden = !shouldShow;
  section.classList.toggle('is-stale', stale);

  // 注記は stale 優先。widget が無く legacyNotice のときだけ後方互換の注記を出す。
  // data-kind で配色を分ける（stale=danger / legacy=助言的な warning）。
  if (staleNotice) {
    if (setupStopped) {
      setStaleNoticeKind(staleNotice, 'setup');
      if (staleNotice.hidden !== (false)) staleNotice.hidden = false;
    } else if (stale) {
      setStaleNoticeKind(staleNotice, 'stale');
      if (staleNotice.hidden !== (!shouldShow)) staleNotice.hidden = !shouldShow;
    } else if (legacyNotice) {
      staleNotice.dataset.kind = 'legacy';
      if (staleNotice.textContent !== WIDGET_LEGACY_NOTICE_TEXT) staleNotice.textContent = WIDGET_LEGACY_NOTICE_TEXT;
      if (staleNotice.hidden !== (!shouldShow)) staleNotice.hidden = !shouldShow;
    } else {
      // セットアップ未完了の案内（リンクつき）が不要になったら、中身ごと外す。
      if (staleNotice.dataset.kind === 'setup') {
        delete staleNotice.dataset.kind;
        staleNotice.replaceChildren();
      }
      if (staleNotice.hidden !== (true)) staleNotice.hidden = true;
    }
  }

  // 宣言がまだ無く、セットアップ未完了の案内だけを出すときは、タスクの一覧は描かない。
  if (!shouldShow || (setupStopped && !widget)) {
    groupsEl.replaceChildren();
    updateWidgetTitleLink(section, '');
    updateWidgetFilter(section, null);
    return;
  }

  // 共有レンダラでグループ／アイテム／コントロールを描画する。フォーカスは描画前後で維持する。
  const focusState = captureWidgetFocus(groupsEl);
  const controller = ensureWidgetViewController(groupsEl);
  const info = controller.render(widget, { now: Date.now() });
  restoreWidgetFocus(groupsEl, focusState);

  // 見出しリンク（GitHub モード時のみ issue 一覧へ）と担当者フィルタを更新する。
  updateWidgetTitleLink(section, deriveWidgetIssuesListUrl(widget));
  updateWidgetFilter(section, info);
}

// タスク欄の停止注記の中身を切り替える。'setup' は「セットアップ未完了のため停止中」と、
// セットアップ状況のパネルを開くリンク。同じ種類のままなら作り直さない（リンクのフォーカスを保つため）。
function setStaleNoticeKind(notice, kind) {
  if (notice.dataset.kind === kind && (kind !== 'setup' || notice.querySelector('.task-list-setup-link'))) return;
  notice.dataset.kind = kind;
  if (kind !== 'setup') {
    notice.textContent = 'Orchestrator 停止中';
    return;
  }
  const text = document.createElement('span');
  text.textContent = VKSetupStatus.SETUP_TEXT.sidebarStopped;
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'task-list-setup-link';
  link.textContent = VKSetupStatus.SETUP_TEXT.sidebarLink;
  link.addEventListener('click', () => { if (setupPanel) setupPanel.reveal(); });
  notice.replaceChildren(text, link);
}

// 経過タイマー: orchestrator 停止を即時反映するため staleness を再計算して注記を切り替える。
// 全描画（groupsEl の作り直し）は行わず、is-stale クラスと注記の表示のみを更新する
// （操作中のフォーカスを奪わないため）。widget が無い（legacyNotice のみ）ときは stale 概念なし。
function tickWidgetStale() {
  addonWidgetViewController?.tick();
  const section = document.getElementById('task-list');
  if (!section || section.hidden) return;
  const widget = lastWidgetPayload && lastWidgetPayload.widget ? lastWidgetPayload.widget : null;
  if (!widget) return;
  const stale = widgetContract.isWidgetStale(widget, {});
  section.classList.toggle('is-stale', stale);
  const staleNotice = section.querySelector('.task-list-stale');
  if (!staleNotice) return;
  if (stale) {
    // セットアップ未完了と判定されているときは、その理由の文言のまま（タイマーで戻さない）。
    setStaleNoticeKind(staleNotice, setupPanel && setupPanel.isIncomplete() ? 'setup' : 'stale');
    if (staleNotice.hidden !== (false)) staleNotice.hidden = false;
  } else {
    if (staleNotice.hidden !== (true)) staleNotice.hidden = true;
  }
}

// e2e / デバッグ用の描画フック（旧 window.renderTaskList の後継）。
window.renderWidget = renderWidget;

// e2e / デバッグ用の読み取り専用フック（issue #270）。
// 静止ゲート（waitingState.js の WAITING_QUIESCENCE_MS）は t.lastOutputTime を起点に
// タイマーを張るため、「出力が静止してから点灯している」ことを e2e から確かめるには、
// ゲートと同じ起点の時刻が要る。DOM への描画時刻を起点にすると、高負荷で xterm の描画や
// テスト側のポーリングが遅れた分だけ間隔が短く出て、実時間の下限を割る（issue #270）。
//
// terminals そのものを読む形は採らない。xterm インスタンスを含むため、Playwright の
// evaluate が返す構造化クローンに乗らず、そもそも e2e 側へ取り出せないため。
// （terminals は `let`（クラシックスクリプトのグローバル字句環境）なので window.terminals
//   としては見えないが、evaluate 内の素の識別子 `terminals` では参照しうる。「見えないから
//   安全」ではなく、取り出せない以上アクセサ経由に統一する、という判断。）
// ここでは点灯記録のコピー（プレーンな数値 2 つ）だけを返し、内部状態を書き換える口は開けない。
window.getLocalWaitingOnset = (paneId) => {
  const onset = terminals[paneId]?.localWaitingOnset;
  if (!onset) return null;
  return { at: onset.at, lastOutputTime: onset.lastOutputTime };
};

// e2e / デバッグ用の読み取り専用フック（issue #394）。terminals[paneId].engine は
// POST /api/restart-agent 経由の terminal:engine-changed で非同期に更新されるため、
// e2e からは「実際に追加・分割が実行されるまで」ではなく「保持値が更新された時点」を
// 直接ポーリングして確認したい。プレーンな文字列（'claude' | 'codex'）または
// 対象ペインが無ければ null を返すだけで、内部状態を書き換える口は開けない。
window.getPaneEngine = (paneId) => terminals[paneId]?.engine ?? null;

// 格納ペイン 1 件分（コンパクトカード）を生成する。
//   - タイトル行: タスク名 / タイトルリンク / PR リンク
//   - 操作行: 状態バッジ + アクション（↑ ↓ 表示トグル(▸/▾) →(復帰) ✕）
//   - cwd 行
//   - term-container（xterm。既定は非表示、― で開閉）
function renderStashItem(id, idx, count) {
  const t = terminals[id];
  const waiting = isPaneDisplayWaiting(t);
  const li = document.createElement('li');
  li.className = 'stash-item'
    + (id === focusedPaneId ? ' focused' : '')
    + (waiting ? ' waiting' : '');
  li.dataset.id = id;
  const xtermOpen = !!(t && t.stashXtermOpen);
  if (xtermOpen) li.classList.add('stash-xterm-open');

  const { label: statusLabel, ariaLabel: statusAriaLabel, visualStatus: status } = getStatusPresentation(t?.displayStatus || 'idle', t?.apiPaneNote);
  const title = getDisplayTitle(t);
  const taskUrl = getDisplayUrl(t);
  const taskPrUrl = isSafeExternalUrl(t?.apiPrUrl) ? t.apiPrUrl : '';
  const cwd = t?.cwd || '~';
  const closeLocked = isCloseLocked(t);
  const closeLabel = closeButtonLabel(closeLocked);

  const titleEl = document.createElement('div');
  titleEl.className = 'pane-task-title stash-item-title-row'
    + (!title && !taskPrUrl ? ' empty' : '')
    + (taskUrl ? ' has-link' : '')
    + (taskPrUrl ? ' has-pr' : '');
  renderTaskTitleContent(titleEl, title, taskUrl, taskPrUrl, !!t?.apiPrMerged, !!t?.apiWaitingMerge);
  if (taskUrl) {
    titleEl.removeAttribute('title');
  } else {
    titleEl.title = title;
  }

  const head = document.createElement('div');
  head.className = 'stash-item-head';
  // セキュリティ: cwd（OS 由来）・status 等は escAttr / escText でエスケープする（renderLeaf と同流儀）。
  head.innerHTML = `
    <span class="pane-badge pane-status" title="${t?.backgroundWorkRunning ? BACKGROUND_WORK_REASON : ''}" data-status="${escAttr(status)}" role="status" aria-live="polite"${statusAriaLabel ? ` aria-label="${escAttr(statusAriaLabel)}"` : ''}>${escText(statusLabel)}</span>
    <div class="stash-item-actions">
      <button class="btn btn-stash-up" title="上へ移動" aria-label="上へ移動">↑</button>
      <button class="btn btn-stash-down" title="下へ移動" aria-label="下へ移動">↓</button>
      <button class="btn btn-stash-toggle" title="${escAttr(stashToggleLabel(xtermOpen))}" aria-label="${escAttr(stashToggleLabel(xtermOpen))}" aria-expanded="${xtermOpen ? 'true' : 'false'}">${escText(stashToggleGlyph(xtermOpen))}</button>
      <span class="stash-actions-sep" aria-hidden="true"></span>
      <button class="btn btn-stash-restore" title="${paneFocusMode?.room ? '会話の横に開く' : 'グリッドへ戻す'}" aria-label="${paneFocusMode?.room ? '会話の横に開く' : 'グリッドへ戻す'}">→</button>
      <button class="btn btn-close${closeLocked ? ' is-locked' : ''}" title="${escAttr(closeLabel)}" aria-label="${escAttr(closeLabel)}"${closeLocked ? ' aria-disabled="true"' : ''}>✕</button>
    </div>
  `;

  updatePaneWatchBadge(head, t?.termId);
  const cwdEl = document.createElement('div');
  cwdEl.className = 'stash-item-cwd';
  cwdEl.title = cwd;
  cwdEl.textContent = cwd;

  const termContainer = document.createElement('div');
  termContainer.className = 'term-container';

  li.appendChild(titleEl);
  li.appendChild(head);
  li.appendChild(cwdEl);
  li.appendChild(termContainer);

  const upBtn = head.querySelector('.btn-stash-up');
  const downBtn = head.querySelector('.btn-stash-down');
  if (idx === 0) upBtn.disabled = true;
  if (idx === count - 1) downBtn.disabled = true;
  upBtn.addEventListener('click', e => { e.stopPropagation(); moveStashPane(id, 'up'); });
  downBtn.addEventListener('click', e => { e.stopPropagation(); moveStashPane(id, 'down'); });
  head.querySelector('.btn-stash-toggle').addEventListener('click', e => { e.stopPropagation(); toggleStashXterm(id); });
  head.querySelector('.btn-stash-restore').addEventListener('click', e => { e.stopPropagation(); unstashPane(id); });
  head.querySelector('.btn-close').addEventListener('click', e => {
    e.stopPropagation();
    if (isCloseLocked(terminals[id])) return;
    closePane(id);
  });
  li.addEventListener('mousedown', () => {
    focusPane(id);
  });

  return li;
}

// 格納ペイン（サイドバー内）のコンパクト表示を最新状態へ更新する。
// グリッド用の update* 関数は .pane[data-id] しか見ないため、格納中はこちらで反映する。
function updateStashItem(paneId) {
  const li = document.querySelector(`.stash-item[data-id="${paneId}"]`);
  if (!li) return;
  const t = terminals[paneId];
  if (!t) return;
  li.classList.toggle('waiting', isPaneDisplayWaiting(t));
  const badge = li.querySelector('.pane-status');
  if (badge) {
    const { label, ariaLabel, visualStatus } = getStatusPresentation(t.displayStatus || 'idle', t.apiPaneNote);
    // 左サイドバーが inert の間（閉じている・全面表示で隠れている）は、バッジの role="status" が読み上げられない。
    // 変化したときだけ、常駐の読み上げ領域で代わりに伝える。開いている間はバッジの読み上げに任せ、二重にしない。
    // 読み上げるのは、バッジが今まで読み上げていた変化（表示文が変わり、新しい文が空でない。idle は表示しないので伝えない）。
    if (badge.textContent !== label && label && !t.resident && document.getElementById('sidebar')?.inert) {
      // 同じ表示タイトルの格納ペインがほかにもあるときだけ、ペインの番号を添えて区別する
      // （同じ文は読み上げの待ち行列で1つにまとめられ、同時に変わった2つ目が伝わらなくなるため）。
      const title = getDisplayTitle(t);
      const sameTitle = !!title && (tree?.stashOrder || []).some(id => id !== paneId && terminals[id] && getDisplayTitle(terminals[id]) === title);
      const idLabel = getPaneIdBadgeLabel(t.termId);
      const name = sameTitle && idLabel ? `${title}（${idLabel}）` : title || idLabel || 'ペイン';
      residentSidebar?.announce(`${name}が${label}になりました`);
    }
    badge.dataset.status = visualStatus;
    badge.title = t.backgroundWorkRunning ? BACKGROUND_WORK_REASON : '';
    if (badge.textContent !== label) badge.textContent = label;
    if (ariaLabel && badge.getAttribute('aria-label') !== ariaLabel) badge.setAttribute('aria-label', ariaLabel);
    else if (!ariaLabel && badge.hasAttribute('aria-label')) badge.removeAttribute('aria-label');
  }
  const titleEl = li.querySelector('.stash-item-title-row');
  if (titleEl) {
    const title = getDisplayTitle(t);
    const url = getDisplayUrl(t);
    const prUrl = isSafeExternalUrl(t.apiPrUrl) ? t.apiPrUrl : '';
    // 第6引数 waitingMerge（issue #363）の渡し漏れがあると、updatePaneStatus() 経由で
    // 頻繁に呼ばれるこの関数がステータス更新のたびに「PR が出ただけ」表示へ引き戻してしまい、
    // 格納カードでマージ待ちの青がほぼ表示されなくなる（安藤レビュー・HIGH）。
    renderTaskTitleContent(titleEl, title, url, prUrl, !!t.apiPrMerged, !!t.apiWaitingMerge);
    if (url) {
      titleEl.removeAttribute('title');
    } else {
      titleEl.title = title;
    }
    titleEl.classList.toggle('empty', title.length === 0 && !prUrl);
    titleEl.classList.toggle('has-link', !!url);
    titleEl.classList.toggle('has-pr', !!prUrl);
  }
  updatePaneCloseLock(paneId);
}

function focusFirstSidebarItem() {
  const nav = document.getElementById('sidebar-menu');
  // 非表示の再起動案内などを飛ばし、操作できる先頭項目へ移す。
  const first = Array.from(nav?.querySelectorAll('a, button, summary') || [])
    .find(node => !node.closest('.sidebar-reorder-controls') && canRestoreModalFocus(node));
  first?.focus();
}

function setSidebarOpen(open, options = {}) {
  // 開く間に利用者が別の場所へフォーカスを移したら、開き終わりに先頭の項目へ奪い返さないため、操作を始めたときの要素を控える。
  const focusAtStart = document.activeElement;
  const root = document.getElementById('root');
  const btn = document.getElementById('menu-btn');
  // 狭幅で左側を手動で開いた場合は、その操作を優先する。
  // 相談ルームを開いている間は、ブラウザを閉じず列の出し分けで場所を作る。
  const roomShown = typeof paneFocusMode !== 'undefined' && paneFocusMode?.room === true;
  if (options.userInitiated === true) { roomSidebarPinned = !!open; roomSidebarFolded = false; }
  if (open && !roomShown && internalBrowserOpen && root && window.VKInternalBrowserLayout.shouldSeparateSidebars(root.clientWidth, getSidebarWidth())) {
    // サイドバーを開くためにブラウザを閉じるので、全面表示の前にいた要素へは戻さない（行き先はこの関数が1回だけ決める）。
    internalBrowserOverlayFocusOrigin = null;
    setInternalBrowserOpen(false);
  }
  // 開閉トランジション（transform）はラッパー .sidebar 側に付いている（issue #89）。
  const aside = root ? ensureSidebar(root) : null;
  if (sidebarTransitionCleanup) {
    sidebarTransitionCleanup();
    sidebarTransitionCleanup = null;
  }
  sidebarOpen = !!open;
  sidebarFocusSettledOnClose = false;
  sidebarToggledByUser = options.userInitiated === true;
  sidebarFocusDecidedByCaller = options.focusDecidedByCaller === true;
  root?.classList.toggle('sidebar-open', sidebarOpen);
  syncInternalBrowserLayout();
  btn?.setAttribute('aria-expanded', sidebarOpen ? 'true' : 'false');
  // 閉じ始めた時点のフォーカス。閉じ終わるまでに利用者が別の場所へ移したかを見分ける（issue #743）。
  const focusWhenClosing = document.activeElement;

  const focusAfterLayout = () => {
    if (sidebarOpen && options.focusFirst !== false) {
      // フォーカスが操作を始めたときのまま、または失われているときだけ先頭の項目へ移す。
      if (isFocusLost() || document.activeElement === focusAtStart) focusFirstSidebarItem();
    } else if (!sidebarOpen && options.focusToggle && !sidebarFocusSettledOnClose) {
      // 失われている・動いていない・閉じて見えなくなるサイドバーの中にあるときだけ、メニューボタンへ移す。
      const active = document.activeElement;
      if (isFocusLost() || active === focusWhenClosing || active.closest('#sidebar')) btn?.focus();
    }
  };
  const afterLayout = () => {
    syncInternalBrowserLayout();
    fitAll();
    focusAfterLayout();
  };

  // レイアウト切り替えの遷移の中では、左サイドバー自身のトランジションを止めているため完了を待たない。
  // 配置の同期と再フィットは遷移の終わり（endLayoutTransition）の 1 回にまとめ、PTY のリサイズを重ねない（issue #629）。
  if (layoutTransition) {
    layoutTransitionFitPending = true;
    requestAnimationFrame(focusAfterLayout);
    return;
  }

  if (!aside || isReducedMotion()) {
    requestAnimationFrame(afterLayout);
    return;
  }

  let done = false;
  let timeoutId = null;
  const cleanup = () => {
    done = true;
    aside.removeEventListener('transitionend', onEnd);
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (sidebarTransitionCleanup === cleanup) sidebarTransitionCleanup = null;
  };
  const finish = () => {
    if (done) return;
    cleanup();
    afterLayout();
  };
  const onEnd = (event) => {
    if (event.target !== aside || event.propertyName !== 'transform') return;
    finish();
  };
  sidebarTransitionCleanup = cleanup;
  aside.addEventListener('transitionend', onEnd);
  // transitionend が来ない場合の保険。時間は開閉の向きで変わるため、今効いている CSS の値（秒単位の computed 値）から求める。
  const transitionMs = Math.max(0, ...String(getComputedStyle(aside).transitionDuration || '')
    .split(',').map((value) => parseFloat(value) * 1000).filter(Number.isFinite));
  timeoutId = setTimeout(finish, transitionMs + 40);
}

let addonWidgetViewController = null;
let addonWidgetEntries = [];

function addonPaneEngineOptions() {
  const fallbackPaneId = focusedPaneId || (tree?.stashOrder?.length ? tree.stashOrder[tree.stashOrder.length - 1] : null);
  return withInheritedEngine({ noClaude: false }, fallbackPaneId);
}

function showAddonPaneError(result) {
  showGenericToast(addonPaneErrorMessage(result));
}

function ensureAddonWidgetView() {
  const container = document.getElementById('addon-widget-lists');
  if (!container || addonWidgetViewController) return;
  addonWidgetViewController = createAddonWidgetView({
    container,
    header: createSidebarSectionHeader,
    isStale: (widget) => widgetContract.isWidgetStale(widget, {}),
    isSafeUrl: isSafeExternalUrl,
    openUrl: showInternalBrowserChoice,
    preview: (listId, cardId) => VKIpc.invoke('addon-widgets:preview', listId, cardId),
    engineOptions: addonPaneEngineOptions,
    confirm: (preview, engine, key) => openAddonPaneConfirmDialog(preview, engine, key),
    launch: async (listId, cardId, digest, engineOptions, selections) => addPane(null, { ...engineOptions, addonWidget: { listId, cardId, digest, ...(selections && { selections }) } }),
    error: showAddonPaneError,
  });
  addonWidgetViewController.update(addonWidgetEntries);
}

function setupSidebarMenu() {
  const root = document.getElementById('root');
  if (root) ensureSidebar(root);
  VKIpc.invoke('addon-widgets:get').then((entries) => { addonWidgetEntries = entries; ensureAddonWidgetView(); addonWidgetViewController?.update(entries); }).catch(() => {});
  const btn = document.getElementById('menu-btn');
  if (btn) {
    // 保留中のレイアウト切り替えが後から走ってサイドバーの操作を巻き戻さないよう、先に打ち切る（issue #629）。
    btn.addEventListener('click', () => { cancelLayoutTransition(); setSidebarOpen(!sidebarOpen, { focusFirst: true, userInitiated: true }); });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !sidebarOpen) return;
    event.preventDefault();
    cancelLayoutTransition();
    setSidebarOpen(false, { focusToggle: true, userInitiated: true });
  });
  VKIpc.on('menu:update', (sections) => {
    sidebarMenuSections = Array.isArray(sections) ? sections : [];
    renderSidebarMenu();
  });
  VKIpc.on('widgets:update', (payload) => {
    lastWidgetPayload = payload || null;
    // fromUpdate=true: ネイティブ select ピッカー操作中の再描画を避ける。
    renderWidget(true);
  });
  VKIpc.on('addon-widgets:update', (entries) => { addonWidgetEntries = entries; ensureAddonWidgetView(); addonWidgetViewController?.update(entries); });
}

// .pane-task-title 要素の中身を、URL の有無に応じて
// プレーンテキスト or <a>（外部リンクマーク付き）にそろえる。
//   - URL 無し: テキストノードのみ（従来通り、見た目は完全互換）
//   - URL 有り: <a role="link" href="#"> + <span>title</span> + <span aria-hidden>↗</span>
// href には URL を直接入れない（Electron の <a target="_blank"> が新 BrowserWindow を
// 開く危険挙動を回避するため）。クリック時は preventDefault → 開き先メニューへ渡す。
// すでにあるリンクは作り直さず・動かさず、表示文・属性・開く先だけをその場で書き換える
// （作り直しても挿し直しても、キーボードのフォーカスが外れるため。issue #743）。
// 第4引数 prUrl（issue #44）: 非空のとき、タイトル右側に独立した PR ボタン（<a class="pane-task-title-pr">）を追加する。
//   apiTitle / taskTitle のいずれが表示中でも、prUrl があれば常時表示する（採用: 案A）。
// 第5引数 prMerged: true のとき、PR ボタンをマージ済み表示（紫 + 非色アイコン）にする。
// 第6引数 waitingMerge（issue #363）: true のとき、PR ボタンをマージ待ち表示（青 + 非色アイコン）に
// する。prMerged が true の場合はこちらより優先される（getPrBadgePresentation 側で判定）。
// フィールド名はワイヤ上（POST /api/set-title の waitingMerge）に合わせている。getPrBadgePresentation
// の options キー（prWaitingMerge）は内部限定の名前のため合わせていない（外部 API 名だけ一致していれば十分）。
function renderTaskTitleContent(el, title, url, prUrl, prMerged = false, waitingMerge = false) {
  // 描画に使う値が前回と同じで描画済みなら何もしない（issue #614）。
  if (!taskTitleRenderTracker.shouldRender(el, { title, url, prUrl, prMerged, waitingMerge })) return;

  const children = Array.from(el.childNodes);
  const hasClass = (node, name) => !!node.classList?.contains(name);
  let link = children.find(node => hasClass(node, 'pane-task-title-link')) || null;
  let prLink = children.find(node => hasClass(node, 'pane-task-title-pr')) || null;
  let titleSpan = children.find(node => hasClass(node, 'pane-task-title-text')) || null;
  const focusedLink = [link, prLink].find(node => node && node === document.activeElement) || null;
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

  // ── タイトル本文（リンク化される場合と平文の場合） ────────────────────
  // 残すもの以外の子を消す（innerHTML は使わずに DOM API で組み立てる）。
  if (!url) link = null;
  if (!prUrl) prLink = null;
  if (url || !prUrl) titleSpan = null;
  for (const node of children) {
    if (node !== link && node !== prLink && node !== titleSpan) el.removeChild(node);
  }

  if (!url) {
    // 平文のタイトルでも、prUrl がある場合は PR ボタンを右寄せできるよう
    // タイトル部分を span にラップする（flex の margin-left: auto を効かせるため）。
    if (prUrl) {
      if (!titleSpan) {
        titleSpan = document.createElement('span');
        titleSpan.className = 'pane-task-title-text';
        el.insertBefore(titleSpan, prLink);
      }
      setText(titleSpan, title);
    } else {
      el.textContent = title;
    }
  } else {
    if (!link) {
      const created = createTaskTitleLink('pane-task-title-text', 'pane-task-title-icon');
      created.className = 'pane-task-title-link';
      el.insertBefore(created, prLink);
      link = created;
    }
    link.vkTargetUrl = url;
    link.setAttribute('aria-label', `${title}（開き先を選ぶ）`);
    // ホバー時のツールチップにはタイトル本文と URL の両方を改行区切りで含める。
    // 親要素 .pane-task-title の title 属性は has-link 時に外して競合を避ける
    // （ブラウザ実装により親子 title の優先順位が不定なため。updatePaneTitle / renderLeaf 側で制御）。
    link.title = title ? `${title}\n${url}` : url;
    setText(link.firstChild, title);
    setText(link.lastChild, '↗');
  }

  // ── PR ボタン（issue #44） ──────────────────────────────────────────────
  // タイトル文字列の有無・apiTitle/taskTitle の選択状態に関わらず、prUrl があれば常時表示。
  // .pane-badge（issue #27 で導入した共通バッジ basis）に乗せて見た目を統一する。
  if (prUrl) {
    const prPresentation = getPrBadgePresentation(prMerged === true, { prWaitingMerge: waitingMerge === true });
    if (!prLink) {
      prLink = createTaskTitleLink('pane-task-title-pr-label', 'pane-task-title-pr-icon');
      el.appendChild(prLink);
    }
    prLink.className = prPresentation.className;
    prLink.vkTargetUrl = prUrl;
    prLink.setAttribute('aria-label', prPresentation.ariaLabel.replace('（外部ブラウザ）', '（開き先を選ぶ）'));
    // ホバー時のツールチップはタイトルリンク側（title\nurl 形式）に揃え、
    // 状態ラベル（PR / マージ待ちのPR / マージ済みのPR）+ 改行 + prUrl にする（issue #363）。
    prLink.title = `${prPresentation.titleLabel}\n${prUrl}`;
    setText(prLink.firstChild, 'PR');
    setText(prLink.lastChild, prPresentation.icon);
  }

  // フォーカスのあったリンクが無くなったときだけ、行き先を決める（issue #743）。
  if (focusedLink && focusedLink.parentNode !== el) focusAfterTaskTitleLinkRemoved(el);
}

// タイトル行のリンク（タスク・PR 共通）を、中身の 2 つの span と一緒に作る。
// 開く先は要素の vkTargetUrl に持ち、クリックのたびに読む（書き換え前の URL を開かない）。
function createTaskTitleLink(labelClass, iconClass) {
  const link = document.createElement('a');
  link.href = '#'; // 実 URL は入れない（Electron の target="_blank" 経由の新 BrowserWindow 防止）
  link.setAttribute('role', 'link');
  // ペイン D&D 起点は親 .pane-task-title 側。リンクの URL drag（href のドラッグ）が割り込まないよう抑止（issue #40）。
  link.draggable = false;

  const label = document.createElement('span');
  label.className = labelClass;
  link.appendChild(label);

  const icon = document.createElement('span');
  icon.className = iconClass;
  icon.setAttribute('aria-hidden', 'true');
  link.appendChild(icon);

  // クリック: ペインのアクティブ化（mousedown 経路）は止めない。click のみ抑止し
  // 開き先メニューを表示する。
  link.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showInternalBrowserChoice(link.vkTargetUrl, e, link);
  });
  return link;
}

// フォーカスのあったタイトル行のリンクが無くなったときの行き先（issue #743）。
//   残っているもう一方のリンク → 通常ペインは最大化 → 格納、相談ルームの作業ペイン・常駐ペインは「しまう」、
//   格納項目はターミナルの表示・非表示 → 戻す。どれも使えなければ focusAfterResidentHidden の決まりに従う。
// 端末の入力欄・閉じる・追加・左右移動へは移さない（次に押したキーで、意図しない操作が起きないようにする）。
function focusAfterTaskTitleLinkRemoved(el) {
  const owner = el.closest('.pane, .stash-item');
  const buttonSelectors = owner?.classList.contains('stash-item')
    ? ['.btn-stash-toggle', '.btn-stash-restore']
    : ['.btn-resident-hide', '.btn-focus-mode', '.btn-stash'];
  const target = [
    ...el.querySelectorAll('.pane-task-title-link, .pane-task-title-pr'),
    ...buttonSelectors.map(selector => owner?.querySelector(selector)),
  ].find(isFocusableNow);
  target?.focus();
  if (!target && isFocusLost()) {
    focusAfterResidentHidden(residentSidebar?.agentIdForTermId(terminals[owner?.dataset.id]?.termId) || null);
  }
}

function updatePaneTitle(paneId) {
  schedulePaneLayoutSave();
  const t = terminals[paneId];
  if (!t) return;
  // 格納中ならコンパクト表示のタスク名を更新する（.pane が無いため下の処理は素通りする）。
  updateStashItem(paneId);
  const el = document.querySelector(`.pane[data-id="${paneId}"] .pane-task-title`);
  if (!el) return;
  const title = getDisplayTitle(t);
  const url = getDisplayUrl(t);
  // ペイン D&D 起点としての可用性（issue #40）。複数 leaf がある時のみドラッグ可。
  // renderLeaf() 側の `canDragPane` 判定と同一の式に合わせる。
  // ここで考慮しないと、タイトル / PR をクリアした後に `.pane-task-title` が
  // empty 扱いで消え、ドラッグ起点を失う（CodeRabbit PR #45 指摘）。
  const canDragPane = canDragGridPane();
  // PR ボタンは apiPrUrl があれば常時表示（採用: 案A）。
  // renderer 側でも http(s) 二段チェックを通してから採用する。
  const prUrl = isSafeExternalUrl(t.apiPrUrl) ? t.apiPrUrl : '';
  const prMerged = !!t.apiPrMerged;
  const waitingMerge = !!t.apiWaitingMerge;
  renderTaskTitleContent(el, title, url, prUrl, prMerged, waitingMerge);
  // ホバー時のツールチップは has-link 時は子 <a> 側に集約して親子競合を避ける。
  //   - URL 無し: 親 .pane-task-title に title 属性をセット（従来挙動）
  //   - URL 有り: 親 title 属性を削除し、<a> 側の title（タイトル + URL）のみに任せる
  if (url) {
    el.removeAttribute('title');
  } else {
    el.title = title;
  }
  // タイトル本文・PR ボタン・ドラッグ可のいずれもない場合だけ "empty" 扱い。
  // PR ボタンだけのとき / 複数ペインのドラッグハンドルとして掴みたいときは
  // 高さを保つために empty クラスを付けない（renderLeaf() の初期描画と整合）。
  el.classList.toggle('empty', title.length === 0 && !prUrl && !canDragPane);
  el.classList.toggle('has-link', !!url);
  el.classList.toggle('has-pr', !!prUrl);
}

// ペインの見出しの状態バッジの role / aria-live。通常のペインは変化を読み上げる（role="status"）。
// 常駐のペインはサイドバーのカードの読み上げ領域が同じ変化を伝えるため、バッジは読み上げず（live にしない）、
// 見たまま読める情報として aria-label を残す（role の無い span の aria-label は読まれないため role="img" で表す）。
function paneStatusRoleAttrs(isResident, ariaLabel) {
  if (!isResident) return ' role="status" aria-live="polite"';
  return ariaLabel ? ' role="img"' : '';
}
function syncPaneStatusRole(badge, isResident, ariaLabel) {
  const wanted = isResident ? (ariaLabel ? 'img' : null) : 'status';
  if (badge.getAttribute('role') !== wanted) {
    if (wanted) badge.setAttribute('role', wanted); else badge.removeAttribute('role');
  }
  if (isResident) badge.removeAttribute('aria-live');
  else if (badge.getAttribute('aria-live') !== 'polite') badge.setAttribute('aria-live', 'polite');
}

// 見出しの状態バッジの表示。常駐ペインが会話を引き継いでいる間は青い「引き継ぎ中」、起動し直している間は青い「起動し直し中」を優先する（入力待ち・処理中より上）。
function presentPaneStatus(t) {
  if (t?.resident === true && ResidentHandoffView.isHandingOff(residentSidebar?.stateForTermId(t.termId))) {
    return { label: ResidentHandoffView.TEXT.badge, ariaLabel: `ステータス: ${ResidentHandoffView.TEXT.badge}`, visualStatus: 'handoff' };
  }
  if (t?.resident === true && VKResidentSidebar.statusKey(residentSidebar?.stateForTermId(t.termId), null) === 'restarting') {
    const label = ResidentHandoffView.RESTART_TEXT.badge;
    return { label, ariaLabel: `ステータス: ${label}`, visualStatus: 'handoff' };
  }
  return getStatusPresentation(t?.displayStatus || 'idle', t?.apiPaneNote);
}

// 引き継ぎの案内の帯（常駐ペインの上部）。ペインの描き直しのたびに作り直されるため、下書きの本文・改訂番号・送信中の状態は、欄の部品ではなく常駐エージェントごとの共有の入れ物に持つ。
const residentHandoffDrafts = new Map();
function residentHandoffDraft(agentId) {
  if (!residentHandoffDrafts.has(agentId)) residentHandoffDrafts.set(agentId, ResidentHandoffView.createDraftStore());
  return residentHandoffDrafts.get(agentId);
}
const residentHandoffBands = new Map(); // 常駐エージェントごとの、いまの案内の帯（ペインの描き直しで作り直すとき、前の帯を破棄する）
function ensureResidentHandoffBand(paneEl, t) {
  if (paneEl.residentHandoffBand) return paneEl.residentHandoffBand;
  const agentId = residentSidebar?.agentIdForTermId(t.termId);
  const container = paneEl.querySelector('.term-container');
  if (!agentId || !container) return null;
  residentHandoffBands.get(agentId)?.destroy();
  const band = ResidentHandoffView.createBand(document, {
    agentId,
    draft: residentHandoffDraft(agentId),
    onRetry: () => VKIpc.invoke('resident-agents:handoff-retry', agentId),
    onDismiss: () => VKIpc.invoke('resident-agents:handoff-dismiss', agentId),
    onAdd: text => VKIpc.invoke('resident-agents:handoff-pending-add', agentId, text),
    // 引き継ぎが済んだあとの「送る」。本体が本文・入力欄の状態を確かめて送り、受理を確認できたときだけ ok が返る（利用者が押したときだけ送る）。
    onSendNow: text => VKIpc.invoke('resident-agents:handoff-send-now', agentId, text),
    // 停止の案内の「設定を開く」。既にある設定画面を、引き継ぐタイミングの項目へ合わせて開く。
    onOpenSettings: () => openSettingsModal(null, 'residentHandoffThresholdPercent'),
    // 起動し直せなかった帯の「定義を開く」。開いている間にペインが描き直されるため、戻し先のボタンと端末は閉じる時点のものを引く。
    onOpenDefinition: () => openResidentAgents(agentId, {
      returnFocus: () => residentHandoffBands.get(agentId)?.definition,
      fallbackFocus: () => {
        Object.values(terminals).find(pane => pane.resident === true && residentSidebar?.agentIdForTermId(pane.termId) === agentId)?.term?.focus();
        // ペインが消えた・しまわれて端末へ移せないときは、打った文字がどこにも入らなくならないよう行き先へ移す。
        if (isFocusLost()) focusAfterResidentHidden(agentId, { userInitiated: true });
      },
    }),
    onRemove: itemId => VKIpc.invoke('resident-agents:handoff-pending-remove', agentId, itemId),
    onReturnFocus: () => t.term?.focus(), // 引き継ぎが済み、欄が空になったとき、欄がフォーカスを持っていれば端末へ戻す（判定は欄が持つ）。
  });
  paneEl.insertBefore(band.element, container);
  paneEl.appendChild(band.dock); // 書く欄と送信待ちは、端末の入力欄の位置（ペイン下部）に置く。
  paneEl.residentHandoffBand = band;
  residentHandoffBands.set(agentId, band);
  return band;
}
// 常駐ペインの帯と見出しのバッジを、本体から届いた状態に合わせる。
function refreshResidentHandoffView(paneId) {
  const t = terminals[paneId];
  if (!t?.resident) return;
  const paneEl = document.querySelector(`.pane[data-id="${paneId}"]`);
  if (!paneEl) return;
  updateResidentHandoffBand(paneEl, t);
  updatePaneStatus(paneId);
}
// 帯を状態へ合わせる。段階 2/2 に入ったとき、端末にフォーカスがあれば書く欄へ移す（別の場所のフォーカスは奪わない）。
// 終わったとき、書く欄が空でフォーカスが欄にあるときだけ端末へ戻す（書きかけがあれば欄を残し、自動では送らない）。
function updateResidentHandoffBand(paneEl, t) {
  const band = ensureResidentHandoffBand(paneEl, t);
  if (!band) return;
  // 本体が預かっている入力（引き継ぎ・送信の間に端末へ打たれた文字）を、画面の有無によらず、帯があれば欄へ移す。
  if (residentSidebar?.stateForTermId(t.termId)?.hasHeldInput === true) takeResidentHeldInput(paneEl, t.termId);
  const terminalFocused = !!paneEl.querySelector('.term-container')?.contains(document.activeElement);
  band.update(residentSidebar?.stateForTermId(t.termId) || null, {
    onEnterSwitching: () => { if (terminalFocused) band.textarea.focus(); },
  });
}
// 段階 2/2 で端末へ届いて止められた入力は、そのペインの書く欄へ入れる。
async function takeResidentHeldInput(paneEl, termId) {
  const agentId = residentSidebar?.agentIdForTermId(termId);
  if (!paneEl?.residentHandoffBand || !agentId) return;
  let chunks = [];
  try { chunks = await VKIpc.invoke('resident-agents:handoff-take-held', agentId); } catch (_) { return; }
  // 返事が届くまでに欄が作り直されても、入力は定義 ID ごとの共有の入れ物へ渡す（古い欄には渡さない）。変換中なら、入れ物が保留する。
  const store = residentHandoffDraft(agentId);
  store.batch(() => { for (const chunk of Array.isArray(chunks) ? chunks : []) store.holdInput(chunk); }); // 複数の入力は 1 つの出来事として、描画は最後に 1 回。
  // 端末にフォーカスがあるときは、いまの欄へ移す（打った文字がどこへ行ったか分かるように）。
  const current = residentHandoffBands.get(agentId);
  if (chunks.length && current && current.element.isConnected && current.element.parentElement?.querySelector('.term-container')?.contains(document.activeElement)) current.textarea.focus();
}
VKIpc.on('resident-agents:handoff-input-held', termId => {
  const paneId = findResidentPaneIdByTermId(termId);
  const paneEl = paneId ? document.querySelector(`.pane[data-id="${paneId}"]`) : null;
  if (paneEl) takeResidentHeldInput(paneEl, termId);
});
// 引き継ぎの判断に渡す「利用者に見えているか」。常駐ペインは表示中のとき、通常ペインは格納されていないとき。
function isPaneVisibleForHandoff(t) {
  const paneId = Object.keys(terminals).find(id => terminals[id] === t);
  if (!paneId) return true;
  if (t.resident === true) return isResidentShown(paneId) && !document.getElementById('root')?.classList.contains('internal-browser-overlay');
  return !(tree?.stashOrder || []).includes(paneId);
}

// .pane-status バッジ（ペインIDバッジの右）と .pane.waiting 枠点滅の両方を更新する。
// status は派生フィールドのため、waiting 系フラグ / t.status は呼び出し側で先にセット済みである前提。
function updatePaneStatus(paneId) {
  const t = terminals[paneId];
  if (!t) return;
  // 常駐ペインの状態は、サイドバーのカードへ反映する。
  if (t.resident) residentSidebar?.sync();
  // 格納中ならコンパクト表示の状態バッジを更新する（.pane が無いため下の処理は素通りする）。
  updateStashItem(paneId);
  const paneEl = document.querySelector(`.pane[data-id="${paneId}"]`);
  if (!paneEl) return;
  // 枠の点滅アニメ（周辺視野での気付き用、issue #23 でも残置）は派生 waiting 準拠
  paneEl.classList.toggle('waiting', isPaneDisplayWaiting(t));

  const badge = paneEl.querySelector('.pane-status');
  if (!badge) return;
  // paneNote（issue #536）が効いているときは、文言と色だけを差し替える（displayStatus は変えない）。
  const { label, ariaLabel, visualStatus } = presentPaneStatus(t);
  badge.dataset.status = visualStatus;
  badge.title = t.backgroundWorkRunning ? BACKGROUND_WORK_REASON : '';
  // 視覚: ラベルテキスト（ドットは CSS の ::before で描画）。
  // a11y: aria-label でステータスを明示し、aria-live="polite" により変化のみ読み上げ。
  //       idle は visibility:hidden により読み上げ対象外（aria-live 非発火）。
  // ラベル / aria-label のマッピングは getStatusPresentation に集約（renderLeaf と共用）。
  if (badge.textContent !== label) badge.textContent = label;
  syncPaneStatusRole(badge, !!t.resident, ariaLabel);
  if (ariaLabel) {
    if (badge.getAttribute('aria-label') !== ariaLabel) badge.setAttribute('aria-label', ariaLabel);
  } else {
    if (badge.hasAttribute('aria-label')) badge.removeAttribute('aria-label');
  }

  // フォールバック表示（司＝ペイン status 写像）は status に追従するため、ここで更新する。
  updateAgentRoom(paneId);
}

// ─── Grid layout operations ──────────────────────────────────────────────────
// レイアウトはフラットなグリッド（tree.type === 'grid'）で管理する。
//   tree = { type:'grid', order:[paneId,...], colFr:null|number[], rowFr:null|number[] }
// 全ペインは grid 直下の兄弟であり、ペインがペインの中に入れ子になることはない。
// colFr / rowFr は手動リサイズ時のトラック比率（null = 均等）。ペイン増減時は null にリセットする。

// グリッドの列数（自動）。ほぼ正方形になるよう ceil(sqrt(n)) を採用し、行方向に折り返す。
function gridColCount(n) {
  if (n <= 1) return 1;
  return Math.ceil(Math.sqrt(n));
}

// 現在のグリッド寸法 { cols, rows } を返す。
function gridDims(t = tree) {
  const n = (t && Array.isArray(t.order)) ? t.order.length : 0;
  const cols = gridColCount(n);
  const rows = Math.max(1, Math.ceil(n / cols));
  return { cols, rows };
}

// 手動リサイズ比率をクリア（ペイン増減で寸法が変わったとき均等に戻す）。
function resetGridSizing() {
  if (tree) { tree.colFr = null; tree.rowFr = null; }
}

// 全ペイン ID を返す（グリッド order ＋ サイドバー格納 stashOrder の和集合）。
// fitAll・状態レポート・closePane の残ペイン算出などが依存するため、
// グリッドと格納の両方を必ず走査対象に含める（issue #89）。
function getAllLeafIds(t = tree) {
  if (!t) return [];
  const grid = Array.isArray(t.order) ? t.order : [];
  const stash = Array.isArray(t.stashOrder) ? t.stashOrder : [];
  return grid.concat(stash);
}

// グリッド上でペイン D&D の起点になれるか（issue #40）。
// D&D はグリッド内限定のため、格納分を含まないグリッドの order 件数で判定する（issue #89）。
// グリッドに 2 枚以上あるときのみドラッグ可（1 枚だと移動先が無い）。
function canDragGridPane() {
  // 常駐の表示中はペインの並べ替えの元にも先にもならない。
  return !!(tree && !paneFocusMode?.resident && Array.isArray(tree.order) && tree.order.length > 1);
}

// ペインがグリッド・格納のいずれかに存在するか（issue #89 で格納分も含める）。
function paneExists(id) {
  if (!tree) return false;
  const inGrid = Array.isArray(tree.order) && tree.order.includes(id);
  const inStash = Array.isArray(tree.stashOrder) && tree.stashOrder.includes(id);
  // しまってある常駐ペインは、グリッドにも格納一覧にも無いが存在する。
  return inGrid || inStash || terminals[id]?.resident === true;
}

function getPaneRect(paneId) {
  const paneEl = document.querySelector(`.pane[data-id="${paneId}"]`);
  const rect = paneEl?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}

function findLargestVisiblePaneId() {
  if (!tree) return null;

  let bestPaneId = null;
  let bestArea = -1;
  for (const paneId of getAllLeafIds(tree)) {
    // 常駐ペインは、追加するペインの分割元として数えない。
    if (terminals[paneId]?.resident) continue;
    const rect = getPaneRect(paneId);
    if (!rect) continue;
    const area = rect.width * rect.height;
    if (area > bestArea) {
      bestPaneId = paneId;
      bestArea = area;
    }
  }
  return bestPaneId;
}

// ─── Collapse / expand ────────────────────────────────────────────────────────
// （グリッドレイアウト化により折り畳み機能は撤去。行の高さは同一行の全ペインで共有されるため、
//   単一ペインだけを縦に畳む操作がグリッドでは成立しないため。）

// 手動ペインが引き継ぎ元ならそのエンジンを使い、自動処理用ペインなら初期設定を使う。
// 初期設定へ戻る場合は Codex のモデル設定も使う。
function withInheritedEngine(options, paneId) {
  // 常駐ペインのエンジン・モデルは、新しい通常ペインへ引き継がない。
  const source = ResidentPaneView.canInheritFrom(terminals, paneId) ? terminals[paneId] : null;
  return VKPaneEnginePolicy.withInheritedEngine(options, source, initialPaneEngine, initialPaneCodexModel);
}

// 新しく作ったペインを配置する。新規ペインは必ずここを通し、tree.order へ直接追加しない。
// ブラウザの広く表示中は格納しておき、解除時にグリッドへ出す（issue #613）。
// グリッドへ置いたときは true を返す。
function placeNewPane(paneId) {
  // 常駐の表示中に増えた通常ペインは、表示を邪魔せず格納しておき、しまうときにグリッドへ戻す。
  if (paneFocusMode?.resident) {
    tree.stashOrder = Array.isArray(tree.stashOrder) ? tree.stashOrder : [];
    tree.stashOrder.push(paneId);
    if (terminals[paneId]) terminals[paneId].stashXtermOpen = false;
    paneFocusMode.stashedIds.push(paneId);
    return false;
  }
  if (internalBrowserWide) {
    tree.stashOrder = Array.isArray(tree.stashOrder) ? tree.stashOrder : [];
    tree.stashOrder.push(paneId);
    if (terminals[paneId]) terminals[paneId].stashXtermOpen = false;
    internalBrowserWide.stashedIds.push(paneId);
    return false;
  }
  if (!Array.isArray(tree.order)) tree.order = [];
  tree.order.push(paneId);
  // ペイン数が変わりグリッド寸法が変化するため、手動リサイズ比率は均等にリセットする。
  resetGridSizing();
  return true;
}

async function openHelpGuide() {
  if (helpGuideOpening) return helpGuideOpening;
  helpGuideOpening = (async () => {
    const result = await VKIpc.invoke('help:open-guide');
    if (result.helpStatus) return result;
    let paneId = Object.keys(terminals).find((id) => terminals[id]?.termId === result.id);
    if (!paneId) {
      paneId = newId();
      try {
        await createTerminal(paneId, null, {}, result);
        terminals[paneId].apiTitle = '使い方ガイド';
        placeNewPane(paneId);
        render();
      } catch (error) {
        if (paneExists(paneId)) closePane(paneId, { force: true });
        else {
          terminals[paneId]?.term.dispose();
          delete terminals[paneId];
          VKIpc.send('terminal:kill', result.id);
        }
        throw error;
      }
    }
    if (Array.isArray(tree.stashOrder) && tree.stashOrder.includes(paneId)) unstashPane(paneId);
    return paneId;
  })().finally(() => { helpGuideOpening = null; });
  return helpGuideOpening;
}

// ─── Pane actions ─────────────────────────────────────────────────────────────
// グリッド化により「分割」は入れ子を作らず、新ペインをグリッド末尾に追加する操作になった。
// direction は後方互換のため引数として残すが、配置には影響しない（自動折返しグリッド）。
// 新規ペインをグリッド末尾に追加する（基準ペイン不要）。
// splitPane（＋ボタン）と空グリッドのプレースホルダ「新規ペインを追加」で共有する生成経路（issue #89）。
//   - overrideCwd が指定されていればそれを使い、未指定ならホームディレクトリ（main 側でフォールバック）で開く。
//   - options.noClaude が指定されていればそのまま main に渡す。未指定なら main 側のグローバル設定に従う。
function holderPaneCreationBlockedReason(error) {
  if (typeof error?.message !== 'string') return null;
  if (error.message.includes('VK_HOLDER_PANE_CREATION_BLOCKED:verification:')) return 'verification';
  if (error.message.includes('VK_HOLDER_PANE_CREATION_BLOCKED:error:')) return 'error';
  return null;
}

function holderPaneCreationMessage(reason) {
  return reason === 'verification'
    ? configuredPaneHolderWarning || 'ペインの状態を確認できませんでした。'
    : 'ターミナルを保持する仕組みを起動できませんでした。';
}

// 外から増えるペインの描画で、変換中の入力欄を DOM から外さない。
let workPaneCompositionActive = false;
let workPaneRenderPending = false;
document.addEventListener('compositionstart', () => { workPaneCompositionActive = true; }, true);
document.addEventListener('compositionend', () => {
  workPaneCompositionActive = false;
  if (workPaneRenderPending) setTimeout(renderWorkPaneAddition, 0);
}, true);
function renderWorkPaneAddition() {
  if (workPaneCompositionActive) { workPaneRenderPending = true; return; }
  workPaneRenderPending = false;
  const saved = captureRenderFocus();
  render();
  restoreFocusAfterRender(saved, { userInitiated: false });
}

async function addPane(overrideCwd = null, { apiInitiated = false, ...options } = {}) {
  flushPendingLayoutUpdate();
  // 初期化中の端末生成は後続のレイアウト初期化で失われるため、生成前に止める。
  if (!initialRenderDone) throw new Error('renderer not initialized');
  const newPaneId = newId();
  try { await createTerminal(newPaneId, overrideCwd || null, options); }
  catch (error) {
    const blockedReason = holderPaneCreationBlockedReason(error);
    if (!blockedReason) throw error;
    console.error('pane creation blocked after holder failure', error);
    showGenericToast(`新しいペインを作れません。${holderPaneCreationMessage(blockedReason)}`, 'default', { persistent: true });
    return null;
  }

  let placedInGrid;
  if (options.preserveFocus && paneFocusMode && !paneFocusMode.resident) {
    tree.stashOrder = [...(tree.stashOrder || []), newPaneId];
    paneFocusMode.stashedIds.push(newPaneId);
    placedInGrid = false;
  } else placedInGrid = placeNewPane(newPaneId);
  // グリッドに置かれず格納されたときは、新しいペインへ移さないため、再描画で外れる今のフォーカスを戻す。
  if (options.preserveFocus) renderWorkPaneAddition();
  else {
    const focusedBefore = placedInGrid ? null : captureRenderFocus();
    render();
    restoreFocusAfterRender(focusedBefore, { userInitiated: !apiInitiated });
  }
  if (placedInGrid && !options.preserveFocus) {
    requestAnimationFrame(() => {
      fitAll();
      focusPane(newPaneId);
    });
  }

  // 新ペインの情報を返す（focusedPaneId の更新を待たずに確定値を返す）
  return { paneId: newPaneId, termId: terminals[newPaneId]?.termId };
}

// 常駐エージェントのペインを作る。グリッドにも格納一覧にも置かず、置き場へ保持する（issue #730）。
async function addResidentPane(overrideCwd = null, options = {}) {
  flushPendingLayoutUpdate();
  if (!initialRenderDone) throw new Error('renderer not initialized');
  const newPaneId = newId();
  try {
    await createTerminal(newPaneId, overrideCwd || null, { ...options, resident: true });
    attachHiddenResidents();
    residentSidebar?.sync();
  } catch (error) {
    // 初期化に失敗したら、画面側のペイン・置き場・サイドバーに何も残さない（main も作成の失敗として PTY を終了する）。
    if (terminals[newPaneId]) closeResidentPane(newPaneId);
    throw error;
  }
  return { paneId: newPaneId, termId: terminals[newPaneId]?.termId };
}

// グリッド化により「分割」は入れ子を作らず、新ペインをグリッド末尾に追加する操作。
// 分割元ペインの cwd は継承しない（task-queue 等の特定ディレクトリにいるペインから分割しても
// 新ペインはデフォルト位置で開かせる方針）。
async function splitPane(paneId, direction, overrideCwd, options = {}) {
  if (!paneExists(paneId)) return null;
  return addPane(overrideCwd, options);
}

// ペインの端末・タイマー・表示を片付けて terminals から外す。並び（order / stashOrder）には触れない。
// terminateBackend を false にすると、画面の端末だけを片付け、本体へ終了の指示を送らない。
function disposePaneTerminal(paneId, { terminateBackend = true } = {}) {
  const t = terminals[paneId];
  if (t) {
    // status の自動 idle 復帰タイマーが残っているとクロージャ経由で terminals[paneId] を
    // 参照し続けてしまうため、必ず破棄する（リーク防止）。
    clearRunningIdleTimer(t);
    // 静止ゲートの判定タイマーも同様にクロージャで terminals[paneId] を掴み続けるため破棄する。
    clearWaitingCheckTimer(t);
    // auto-input バッジの自動非表示タイマーも残っていればクリアする
    // （runningTimer と一貫させた防御的なクリーンアップ／issue #38）
    const paneEl = document.querySelector(`.pane[data-id="${paneId}"]`);
    const autoInputTimer = paneEl?.dataset.autoInputTimer;
    if (autoInputTimer) {
      clearTimeout(Number(autoInputTimer));
      delete paneEl.dataset.autoInputTimer;
    }
    // ホバー中に閉じられると leave が発火せず、position: fixed のツールチップが
    // 残り続けるため明示的に隠す（安藤レビュー指摘・LOW）。
    hideTermLinkTooltip();
    t.term.dispose();
    if (terminateBackend) VKIpc.send('terminal:kill', t.termId);
    delete terminals[paneId];
  }
}

function closePane(paneId, { force = false, skipConfirm = false, terminateBackend = true } = {}) {
  flushPendingLayoutUpdate();
  if (!paneExists(paneId)) return;
  const _t = terminals[paneId];
  if (!force && isCloseLocked(_t)) return;
  // 誤クローズ防止（issue #184）: 非 force パスでは confirmClose 設定と表示用 status に応じて
  // アプリ内確認ダイアログを挟む。force（HTTP API / PTY exit などの自動系）は従来どおり即閉じ。
  // lock.close === false のガードが確認より優先される（上の early return）。
  if (!force && !skipConfirm && shouldConfirmClose(confirmClosePref, _t?.displayStatus || 'idle')) {
    openCloseConfirmDialog(paneId);
    return;
  }

  // 常駐ペインはグリッドにも格納一覧にも並んでいないため、表示中だけしまってから片付ける。
  if (_t?.resident) {
    closeResidentPane(paneId, { terminateBackend });
    return;
  }
  // 残るペインがあるときの再描画で外れるフォーカスを戻すため、片付ける前に控える。
  // 閉じるペイン自身のターミナルで入力中だったときは控えず、動かさない（続けて打つ文字を別のペインへ届けない）。
  const typingInClosing = terminalPaneIdOfFocus() === paneId;
  const focusedBefore = typingInClosing ? null : captureRenderFocus();
  if (paneFocusMode?.room && paneFocusMode.selectedId === paneId) releaseRoomPane({ focus: 'none' });
  else if (paneFocusMode?.selectedId === paneId) togglePaneFocusMode(paneId);
  disposePaneTerminal(paneId, { terminateBackend });

  // グリッド・格納のどちらに居ても取り除く（issue #89）。
  if (paneFocusMode) {
    paneFocusMode.stashedIds = paneFocusMode.stashedIds.filter(id => id !== paneId);
  }
  forgetWidePane(internalBrowserWide, paneId);
  tree.order = tree.order.filter(id => id !== paneId);
  tree.stashOrder = (Array.isArray(tree.stashOrder) ? tree.stashOrder : []).filter(id => id !== paneId);
  if (tree.order.length === 0 && tree.stashOrder.length === 0) {
    // 最後のペインを閉じたら空画面を描画し、次の操作先へフォーカスする。
    focusedPaneId = null;
    resetGridSizing();
    render();
    restoreRenderFocus(focusedBefore);
    // ほかの場所にフォーカスが残っていれば動かさない（issue #743）。閉じたペインで入力中だったときは、これまでどおり移す。
    if (typingInClosing || isFocusLost()) document.querySelector('.grid-empty-btn')?.focus();
    // 相談ルームの表示中は空画面を出さないため、会話へ戻す（閉じたペインで入力中だったときを除く）。
    if (paneFocusMode?.room && !typingInClosing && isFocusLost()) residentRoomView.focus();
    return;
  }
  // ペイン数が変わりグリッド寸法が変化するため、手動リサイズ比率は均等にリセットする。
  resetGridSizing();

  // Focus another pane
  // フォーカス先は可視グリッド（tree.order）の末尾を優先する。getAllLeafIds は格納分も
  // 含むため、その末尾を選ぶと非表示の格納ペインにフォーカスが移り、キー入力が見えない
  // ターミナルへ流れてしまう。可視ペインが 1 つも無い（全て格納中）ときはどこにも
  // フォーカスしない（null）（issue #89 / CodeRabbit 指摘）。
  if (!focusedPaneId || focusedPaneId === paneId) {
    const visible = Array.isArray(tree.order) ? tree.order : [];
    focusedPaneId = visible.length > 0 ? visible[visible.length - 1] : null;
  }

  render();
  // force（HTTP API・PTY の終了などの自動系）は利用者の操作ではない。
  restoreFocusAfterRender(focusedBefore, { userInitiated: !force });
  if (paneFocusMode?.room && !typingInClosing && isFocusLost()) residentRoomView.focus();
  requestAnimationFrame(fitAll);
}

// ─── ペインを閉じる確認ダイアログ（issue #184）───────────────────────────────
// OS ネイティブダイアログではなくアプリ内モーダルで確認する（フォーカス移動で
// ペイン状態が変わらないこと。status は PTY 出力/入力時刻の派生値なので、モーダルへの
// フォーカス移動では変化しない）。二重表示は closeConfirmOpen で防ぐ。
let closeConfirmOpen = false;

// 更新で非表示・無効になった起点へ戻すと、フォーカスが失われるため復帰前に確認する。
function canRestoreModalFocus(element) {
  if (!element?.isConnected || typeof element.focus !== 'function') return false;
  // 閉じたサイドバーは画面外へ移すだけで、非表示属性や矩形では判別できない。
  if (!sidebarOpen && element.closest('#sidebar')) return false;
  if (element.closest('[hidden], [inert]') || element.matches(':disabled')) return false;
  if (element.getClientRects().length === 0) return false;
  const visibility = getComputedStyle(element).visibility;
  return visibility !== 'hidden' && visibility !== 'collapse';
}

// ペインを閉じる確認をキャンセルして、元の要素が使えないときの行き先（issue #743）。
//   同じペイン（格納項目）の「閉じる」→ 通常ペインは最大化 → 格納、作業ペインは「しまう」、格納項目はターミナルの表示・非表示 → 戻す
//   → 表示中の常駐エージェントのカード → メニューボタン。
function focusAfterCloseCancelled(paneId) {
  const items = [`.pane[data-id="${CSS.escape(paneId)}"]`, `.stash-item[data-id="${CSS.escape(paneId)}"]`]
    .map(selector => document.querySelector(selector)).filter(Boolean);
  const selectors = ['.btn-close', '.btn-resident-hide', '.btn-focus-mode', '.btn-stash', '.btn-stash-toggle', '.btn-stash-restore'];
  for (const item of items) {
    const target = selectors.map(selector => item.querySelector(selector)).find(canRestoreModalFocus);
    if (target) { target.focus(); return; }
  }
  const shownId = paneFocusMode?.resident ? paneFocusMode.selectedId : null;
  focusAfterResidentHidden(shownId ? residentSidebar?.agentIdForTermId(terminals[shownId]?.termId) || null : null);
}

function openCloseConfirmDialog(paneId) {
  if (closeConfirmOpen) return;
  // URL にホバーしたままマウスを動かさず Tab で「✕」まで来て Enter で確定する経路では
  // xterm 側の leave が発火しない。確認ダイアログ（z-index 2100）の手前にツールチップ
  // （2300）が浮いたまま残るのを防ぐ（Claude Code レビュー指摘・LOW）。
  hideTermLinkTooltip();
  const restoreFocusElement = document.activeElement;
  closeConfirmOpen = true;
  // 閉じたのがキャンセルではなく「閉じる」の確定か。確定のあとの行き先は closePane が決める。
  let confirmed = false;

  const t = terminals[paneId];
  const { label } = getStatusPresentation(t?.displayStatus, t?.apiPaneNote);
  const message = getCloseConfirmation(label, t?.backgroundWorkRunning);

  const overlay = document.createElement('div');
  overlay.className = 'confirm-overlay';
  const modal = document.createElement('div');
  modal.className = 'confirm-modal';
  modal.setAttribute('role', 'alertdialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'ペインを閉じる確認');

  const msgEl = document.createElement('p');
  msgEl.className = 'confirm-message';
  msgEl.textContent = message;

  const actions = document.createElement('div');
  actions.className = 'confirm-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'confirm-cancel';
  cancelBtn.textContent = 'キャンセル';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'confirm-close-pane';
  closeBtn.textContent = '閉じる';
  actions.appendChild(cancelBtn);
  actions.appendChild(closeBtn);

  modal.appendChild(msgEl);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  let unregisterEscapeLayer = () => {};
  let releaseFocusTrap = () => {};
  const cleanup = () => {
    unregisterEscapeLayer();
    // 背後の inert はフォーカスを戻すより前に外す。付いたままだと復帰先への focus() が
    // 空振りし、閉じた後にフォーカスが画面全体へ落ちてしまう（issue #282）。
    releaseFocusTrap();
    // 画面から消す前に、いまフォーカスがダイアログ内にあるかを見る。外へ出ている場合まで
    // 引き戻すと、閉じるタイミングでユーザーの操作先からフォーカスを奪ってしまう。
    //
    // body の枝は背景クリック時の着地点として入れたものだが、いまはもう 1 つ効き所がある。
    // 設定パネルの上に重ねたダイアログを閉じる場合、直前の releaseFocusTrap() が下の
    // 設定パネルへトラップを引き直す過程でこの overlay 自身を inert にするため、ブラウザが
    // フォーカスを body へ落とす。つまり overlay.contains(active) は成立せず、復帰は
    // body の枝が担っている。順序を入れ替えるとここが静かに壊れるので注意（issue #282）。
    const active = document.activeElement;
    const shouldRestore = !active || active === document.body || overlay.contains(active);
    overlay.remove();
    closeConfirmOpen = false;
    if (!shouldRestore) return;
    if (canRestoreModalFocus(restoreFocusElement)) restoreFocusElement.focus();
    // 確認の間に画面が描き直されると元のボタンが無くなる。キャンセルでは行き先を決め直す（issue #743）。
    else if (!confirmed && restoreFocusElement && restoreFocusElement !== document.body) focusAfterCloseCancelled(paneId);
  };
  unregisterEscapeLayer = escapeLayers.register(cleanup);

  overlay.addEventListener('mousedown', (e) => {
    if (e.target !== overlay) return;
    // 削除済み overlay への既定のフォーカス移動で、cleanup() の復帰先が
    // body に上書きされないよう、背景クリックの既定動作を先に止める。
    e.preventDefault();
    cleanup();
  });
  cancelBtn.addEventListener('click', cleanup);
  closeBtn.addEventListener('click', () => {
    confirmed = true;
    cleanup();
    // ダイアログ表示中に PTY exit 等で当該ペインが消えていても、closePane 冒頭の
    // paneExists ガードで no-op になる（誤って別ペインを閉じることはない）。
    closePane(paneId, { skipConfirm: true });
  });

  // ダイアログの中へフォーカスを閉じ込め、背後（ペインの ✕ や ☰）を操作できないようにする。
  // aria-modal="true" と宣言している以上、実際にも背後を止めておく（issue #282）。
  // 既定フォーカスは安全側（キャンセル）。Enter 誤爆で閉じてしまわないようにする。
  releaseFocusTrap = focusTraps.activate(modal, { initialFocus: cancelBtn });
}

// ─── アクセストークン再発行の確認ダイアログ（issue #313）─────────────────────
// openCloseConfirmDialog と同じパターン（アプリ内モーダル・role="alertdialog"・
// フォーカストラップ・Escape レイヤー・復帰フォーカス）を再利用する。OS ネイティブの
// window.confirm() を使わない理由は openCloseConfirmDialog 冒頭のコメントを参照
// （フォーカス移動の扱いをアプリの他のダイアログと統一するため）。
// 設定モーダルの上に重ねて開かれる想定（フォーカストラップのスタック構造は
// openCloseConfirmDialog の cleanup コメントのとおり、重ね開きに対応済み）。
let reissueTokenConfirmOpen = false;

function openReissueTokenConfirmDialog(onConfirm) {
  if (reissueTokenConfirmOpen) return;
  const restoreFocusElement = document.activeElement;
  reissueTokenConfirmOpen = true;

  const overlay = document.createElement('div');
  overlay.className = 'confirm-overlay';
  const modal = document.createElement('div');
  modal.className = 'confirm-modal';
  modal.setAttribute('role', 'alertdialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'アクセストークンの再発行確認');

  const msgEl = document.createElement('p');
  msgEl.className = 'confirm-message';
  msgEl.textContent = 'トークンを再発行しますか？登録済みのすべてのスマートフォンが使えなくなります（個別に無効化することはできません）。';

  const actions = document.createElement('div');
  actions.className = 'confirm-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'confirm-cancel';
  cancelBtn.textContent = 'キャンセル';
  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'confirm-reissue-token';
  confirmBtn.textContent = '再発行する';
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);

  modal.appendChild(msgEl);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  let unregisterEscapeLayer = () => {};
  let releaseFocusTrap = () => {};
  const cleanup = () => {
    unregisterEscapeLayer();
    releaseFocusTrap();
    const active = document.activeElement;
    const shouldRestore = !active || active === document.body || overlay.contains(active);
    overlay.remove();
    reissueTokenConfirmOpen = false;
    if (shouldRestore && canRestoreModalFocus(restoreFocusElement)) restoreFocusElement.focus();
  };
  unregisterEscapeLayer = escapeLayers.register(cleanup);

  overlay.addEventListener('mousedown', (e) => {
    if (e.target !== overlay) return;
    e.preventDefault();
    cleanup();
  });
  cancelBtn.addEventListener('click', cleanup);
  confirmBtn.addEventListener('click', () => {
    cleanup();
    onConfirm();
  });

  // 既定フォーカスは安全側（キャンセル）。Enter 誤爆で再発行してしまわないようにする。
  releaseFocusTrap = focusTraps.activate(modal, { initialFocus: cancelBtn });
}

// ─── 設定コンテンツテーブルの一括切り替え確認（issue #380）─────────────────────
// openCloseConfirmDialog / openReissueTokenConfirmDialog と全く同じパターン
// （アプリ内モーダル・role="alertdialog"・フォーカストラップ・Escape レイヤー・復帰
// フォーカス）を再利用する。message は呼び出し側（applyButton の click ハンドラ）が
// 「{count}」を実際の対象件数へ置き換え済みの文字列を渡す。
let contentTableApplyConfirmOpen = false;

function openApplyContentTableConfirmDialog(message, onConfirm) {
  if (contentTableApplyConfirmOpen) return;
  const restoreFocusElement = document.activeElement;
  contentTableApplyConfirmOpen = true;

  const overlay = document.createElement('div');
  overlay.className = 'confirm-overlay';
  const modal = document.createElement('div');
  modal.className = 'confirm-modal';
  modal.setAttribute('role', 'alertdialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', '設定の一括切り替え確認');

  const msgEl = document.createElement('p');
  msgEl.className = 'confirm-message';
  msgEl.textContent = message;

  const actions = document.createElement('div');
  actions.className = 'confirm-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'confirm-cancel';
  cancelBtn.textContent = 'キャンセル';
  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'confirm-apply-content-table';
  confirmBtn.textContent = '上書きする';
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);

  modal.appendChild(msgEl);
  modal.appendChild(actions);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  let unregisterEscapeLayer = () => {};
  let releaseFocusTrap = () => {};
  const cleanup = () => {
    unregisterEscapeLayer();
    releaseFocusTrap();
    const active = document.activeElement;
    const shouldRestore = !active || active === document.body || overlay.contains(active);
    overlay.remove();
    contentTableApplyConfirmOpen = false;
    if (shouldRestore && canRestoreModalFocus(restoreFocusElement)) restoreFocusElement.focus();
  };
  unregisterEscapeLayer = escapeLayers.register(cleanup);

  overlay.addEventListener('mousedown', (e) => {
    if (e.target !== overlay) return;
    e.preventDefault();
    cleanup();
  });
  cancelBtn.addEventListener('click', cleanup);
  confirmBtn.addEventListener('click', () => {
    cleanup();
    onConfirm();
  });

  // 既定フォーカスは安全側（キャンセル）。Enter 誤爆で上書きしてしまわないようにする。
  releaseFocusTrap = focusTraps.activate(modal, { initialFocus: cancelBtn });
}

// ─── タスクの開始の確認（issue #622）──────────────────────────────────────────
// openCloseConfirmDialog と同じ作り（アプリ内モーダル・role="alertdialog"・フォーカストラップ・
// Escape レイヤー・復帰フォーカス）。Electron の window.confirm は「OK」が既定の選択になり、
// 宣言の取り決め「キャンセルを既定にする（Enter で確定しない）」を満たせないため新設した。
// 文言はすべて宣言（startCommand.confirm）の完成文で、textContent で描く。
// 確定なら true、キャンセル・Escape・背景クリックなら false で解決する。
let startTaskConfirmOpen = false;
let addonPaneConfirmOpen = false;

// --publish=auto などは「--」の直後で折り返されるため、ハイフンのある語は1語ずつ箱にまとめる。
// 空白と改行は元の文字のまま置き、表示する文字列（textContent）は変えない。
function appendAddedInstructions(parent, text) {
  for (const part of text.split(/(\s+)/)) {
    if (!part.includes('-')) {
      parent.append(part);
      continue;
    }
    const word = document.createElement('span');
    word.className = 'confirm-addon-pane-word';
    word.textContent = part;
    parent.append(word);
  }
}

// 選択欄があるカードの確定は true の代わりに、選んだ id と value の配列で解決する。
function openAddonPaneConfirmDialog(preview, engine, focusKey) {
  if (addonPaneConfirmOpen) return Promise.resolve(false);
  return new Promise((resolve) => {
    addonPaneConfirmOpen = true;
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const modal = document.createElement('div');
    modal.className = 'confirm-modal confirm-addon-pane-modal';
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    const title = document.createElement('p');
    title.id = 'addon-pane-confirm-title';
    title.className = 'confirm-title';
    title.textContent = '新しい作業ペインで AI を起動しますか？';
    modal.setAttribute('aria-labelledby', title.id);
    modal.appendChild(title);
    const content = document.createElement('div');
    content.className = 'confirm-addon-pane-content';
    const body = document.createElement('p');
    body.id = 'addon-pane-confirm-body';
    body.className = 'confirm-message';
    const choices = preview.choices || [];
    body.textContent = `次の作業フォルダで新しいペインを開き、下の初期プロンプトで AI を起動します。${choices.length ? '選択肢と内容' : '内容'}を確認してから起動してください。`;
    modal.setAttribute('aria-describedby', body.id);
    content.appendChild(body);
    const addLine = (label, value, className = '') => {
      const line = document.createElement('p');
      line.className = `confirm-addon-pane-line ${className}`;
      const name = document.createElement('strong');
      name.textContent = `${label}: `;
      line.appendChild(name);
      const text = document.createElement('span');
      text.textContent = value;
      line.appendChild(text);
      content.appendChild(line);
    };
    addLine('リスト', preview.listTitle);
    addLine('カード', preview.cardTitle);
    if (engine === 'codex' || engine === 'claude') addLine('起動する AI', engine === 'codex' ? 'Codex' : 'Claude Code');
    addLine('作業フォルダ', preview.cwd, 'confirm-addon-pane-cwd');
    const selects = [];
    if (choices.length) {
      const box = document.createElement('div');
      box.className = 'confirm-addon-pane-choices';
      choices.forEach((choice, index) => {
        const row = document.createElement('div');
        row.className = 'settings-row';
        const label = document.createElement('label');
        label.className = 'settings-label';
        const select = document.createElement('select');
        // 宣言の id は任意の文字列なので、DOM の id には使わない。
        select.id = `addon-pane-choice-${index}`;
        label.htmlFor = select.id;
        label.textContent = choice.label;
        for (const entry of choice.options) {
          const option = document.createElement('option');
          option.value = entry.value;
          option.textContent = entry.label;
          select.appendChild(option);
        }
        selects.push(select);
        row.append(label, select);
        box.appendChild(row);
      });
      content.appendChild(box);
    }
    const selections = () => choices.map((choice, index) => ({ id: choice.id, value: selects[index].value }));
    const promptLabel = document.createElement('p');
    promptLabel.className = 'confirm-addon-pane-label';
    promptLabel.textContent = '初期プロンプト';
    content.appendChild(promptLabel);
    const prompt = document.createElement('div');
    prompt.className = 'confirm-addon-pane-prompt';
    prompt.textContent = preview.initialPrompt;
    prompt.tabIndex = 0;
    prompt.setAttribute('role', 'region');
    prompt.setAttribute('aria-label', '初期プロンプト');
    if (choices.length) {
      const added = document.createElement('div');
      added.className = 'confirm-addon-pane-added';
      added.setAttribute('role', 'status');
      content.appendChild(added);
      let shownAdded;
      const showSelected = () => {
        // main の起動と同じ関数で完成形を作る。
        const composed = VKAddonChoices.composePrompt(preview.initialPrompt, choices, selections());
        // 足した指示は完成形の末尾にあるので、その手前と分けて組み立てる。
        prompt.textContent = composed.prompt.slice(0, composed.prompt.length - composed.added.length);
        appendAddedInstructions(prompt, composed.added);
        // 文が変わらないときは書き換えず、同じ内容を読み上げ直させない。
        if (composed.added === shownAdded) return;
        shownAdded = composed.added;
        added.textContent = shownAdded ? '選択で末尾に追加: ' : '選択で追加される指示はありません';
        if (shownAdded) {
          const value = document.createElement('span');
          value.className = 'confirm-addon-pane-added-value';
          appendAddedInstructions(value, shownAdded);
          added.appendChild(value);
        }
      };
      for (const select of selects) select.addEventListener('change', showSelected);
      showSelected();
    }
    content.appendChild(prompt);
    modal.appendChild(content);
    const actions = document.createElement('div');
    actions.className = 'confirm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'confirm-cancel';
    cancel.textContent = 'キャンセル';
    const launch = document.createElement('button');
    launch.type = 'button';
    launch.className = 'confirm-start-task';
    launch.textContent = '起動する';
    actions.append(cancel, launch);
    modal.appendChild(actions);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);
    let unregisterEscapeLayer = () => {};
    let releaseFocusTrap = () => {};
    let closed = false;
    const close = (accepted) => {
      if (closed) return;
      closed = true;
      unregisterEscapeLayer();
      releaseFocusTrap();
      overlay.remove();
      addonPaneConfirmOpen = false;
      if (!accepted) addonWidgetViewController?.restore(focusKey);
      resolve(accepted && choices.length ? selections() : accepted);
    };
    unregisterEscapeLayer = escapeLayers.register(() => close(false));
    overlay.addEventListener('mousedown', (event) => { if (event.target === overlay) { event.preventDefault(); close(false); } });
    cancel.addEventListener('click', () => close(false));
    launch.addEventListener('click', () => close(true));
    releaseFocusTrap = focusTraps.activate(modal, { initialFocus: cancel });
  });
}

function openStartTaskConfirmDialog(confirm) {
  if (startTaskConfirmOpen) return Promise.resolve(false);
  return new Promise((resolve) => {
    const restoreFocusElement = document.activeElement;
    startTaskConfirmOpen = true;

    // 見出し・本文・ボタン（左にキャンセル、右に確定）を組み立てる
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const modal = document.createElement('div');
    modal.className = 'confirm-modal confirm-start-task-modal';
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');

    const titleText = (confirm && confirm.title) || '';
    const bodyText = (confirm && confirm.body) || '';
    if (titleText) {
      const titleEl = document.createElement('p');
      titleEl.id = 'start-task-confirm-title';
      titleEl.className = 'confirm-title';
      titleEl.textContent = titleText;
      modal.appendChild(titleEl);
      modal.setAttribute('aria-labelledby', titleEl.id);
    } else {
      modal.setAttribute('aria-label', 'タスクの開始の確認');
    }
    if (bodyText) {
      const msgEl = document.createElement('p');
      msgEl.id = 'start-task-confirm-body';
      msgEl.className = 'confirm-message';
      msgEl.textContent = bodyText;
      modal.appendChild(msgEl);
      modal.setAttribute('aria-describedby', msgEl.id);
    }

    const actions = document.createElement('div');
    actions.className = 'confirm-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'confirm-cancel';
    cancelBtn.textContent = 'キャンセル';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'confirm-start-task';
    confirmBtn.textContent = (confirm && confirm.confirmLabel) || '開始する';
    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    modal.appendChild(actions);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    // 閉じるときはフォーカスを戻してから結果を返す（戻し先の判断は openCloseConfirmDialog と同じ）
    let unregisterEscapeLayer = () => {};
    let releaseFocusTrap = () => {};
    let settled = false;
    const close = (result) => {
      if (settled) return;
      settled = true;
      unregisterEscapeLayer();
      releaseFocusTrap();
      const active = document.activeElement;
      const shouldRestore = !active || active === document.body || overlay.contains(active);
      overlay.remove();
      startTaskConfirmOpen = false;
      if (shouldRestore && canRestoreModalFocus(restoreFocusElement)) restoreFocusElement.focus();
      resolve(result);
    };
    unregisterEscapeLayer = escapeLayers.register(() => close(false));

    overlay.addEventListener('mousedown', (e) => {
      if (e.target !== overlay) return;
      e.preventDefault();
      close(false);
    });
    cancelBtn.addEventListener('click', () => close(false));
    confirmBtn.addEventListener('click', () => close(true));

    // 既定フォーカスは安全側（キャンセル）。Enter 誤爆で開始してしまわないようにする。
    releaseFocusTrap = focusTraps.activate(modal, { initialFocus: cancelBtn });
  });
}

// ペインをグリッド上で左右の隣と入れ替える。端で隣が無ければ何もしない。
function movePane(paneId, dir) {
  flushPendingLayoutUpdate();
  const order = tree.order;
  const i = order.indexOf(paneId);
  if (i < 0) return;
  const { cols } = gridDims();
  let j = -1;
  if (dir === 'left'  && i % cols !== 0) j = i - 1;
  else if (dir === 'right' && i % cols !== cols - 1 && i + 1 < order.length) j = i + 1;
  if (j < 0) return;
  [order[i], order[j]] = [order[j], order[i]];
  render();
  requestAnimationFrame(() => {
    fitAll();
    focusPane(paneId);
  });
}

// ─── Pane stash: サイドバーへの格納 / 復帰（issue #89）──────────────────────────
// グリッド order とは別配列 stashOrder で管理する。xterm 要素（t.element）は破棄せず、
// render() の appendChild 付け替えで格納コンテナ／グリッドコンテナ間を移動させる。

// 切替開始時の対象だけを記録し、既存の格納ペインには触れない。
function togglePaneFocusMode(paneId) {
  residentHandoff.noteDisplayChoice();
  // 常駐の表示は専用の「しまう」で解除する。通常ペインの単独表示とは混ぜない。
  if (paneFocusMode?.resident) {
    hideResidentPane({ focus: 'auto', userInitiated: true });
    return;
  }
  if (terminals[paneId]?.resident) return;
  if (paneFocusMode) {
    // 開始時に格納したペインだけを戻し、単独表示の状態を解除する。
    const restoreIds = panesToRestore(paneFocusMode.stashedIds, tree.stashOrder || [], terminals);
    paneFocusMode = null;
    for (const id of restoreIds) unstashPane(id, { renderNow: false });
    render();
    requestAnimationFrame(() => { fitAll(); if (paneExists(paneId)) focusPane(paneId); });
    return;
  }
  if (!tree?.order?.includes(paneId)) return;
  // 閉鎖保護ペインを除く他の可視ペインを記録して格納する。
  const stashedIds = panesToStash(tree.order, paneId, terminals);
  paneFocusMode = { selectedId: paneId, stashedIds, originalOrder: tree.order.slice() };
  for (const id of stashedIds) stashPane(id, { renderNow: false });
  render();
  setSidebarOpen(shouldOpenSidebarForPane(window.innerWidth, getSidebarWidth()), { focusFirst: false });
  requestAnimationFrame(() => { fitAll(); focusPane(paneId); });
}

// グリッドのペインをサイドバーへ格納する。
// keepXtermOpen: 格納一覧のターミナルを開いたままにする（自動復旧の再格納で、入力中のペインの入力欄を失わないため）。
function stashPane(paneId, { renderNow = true, keepXtermOpen = false } = {}) {
  flushPendingLayoutUpdate();
  if (!tree || !Array.isArray(tree.order)) return;
  const i = tree.order.indexOf(paneId);
  if (i < 0) return;
  // 相談ルームの横のペインを格納したら会話だけに戻し、しまった後も格納したままにする。
  if (paneFocusMode?.room && paneFocusMode.selectedId === paneId) {
    paneFocusMode.stashedIds = paneFocusMode.stashedIds.filter(id => id !== paneId);
    releaseRoomPane({ userInitiated: renderNow });
    return;
  }
  if (paneFocusMode?.selectedId === paneId) togglePaneFocusMode(paneId);
  tree.order.splice(tree.order.indexOf(paneId), 1);
  tree.stashOrder = Array.isArray(tree.stashOrder) ? tree.stashOrder : [];
  tree.stashOrder.push(paneId);
  // 格納直後は xterm を折り畳んだコンパクト表示にする。
  const t = terminals[paneId];
  if (t && !keepXtermOpen) t.stashXtermOpen = false;
  // グリッドの寸法が変わるため手動リサイズ比率を均等に戻す。
  resetGridSizing();
  // 格納したペインにフォーカスがあった場合はグリッドの残ペインへ移す。
  if (focusedPaneId === paneId) {
    focusedPaneId = tree.order.length > 0 ? tree.order[tree.order.length - 1] : paneId;
  }
  if (!renderNow) return;
  render();
  // 残るペインがない場合は格納先を見せ、ある場合は狭幅でも操作できる幅を確保する。
  setSidebarOpen(tree.order.length === 0 || shouldOpenSidebarForPane(window.innerWidth, getSidebarWidth()), { focusFirst: false });
  requestAnimationFrame(() => {
    fitAll();
    if (tree.order.length > 0) focusPane(focusedPaneId);
  });
}

// 格納中のペインをグリッドへ戻す。
function unstashPane(paneId, { renderNow = true } = {}) {
  flushPendingLayoutUpdate();
  if (!tree) return;
  // ブラウザの広く表示中にペインをグリッドへ出したら、解除して格納したペインを全部戻す。
  if (internalBrowserWide) {
    exitInternalBrowserWide({ focusPaneId: paneId });
    if (!Array.isArray(tree.stashOrder) || !tree.stashOrder.includes(paneId)) return;
  }
  // 相談ルームの表示中は、会話の横の1枚分の場所に出す。
  if (renderNow && paneFocusMode?.room) {
    showRoomPane(paneId);
    return;
  }
  // 常駐の表示中にペインをグリッドへ出したら、表示をしまって格納したペインを全部戻す。
  if (paneFocusMode?.resident) {
    hideResidentPane({ focus: 'caller', focusPaneId: paneId });
    if (!Array.isArray(tree.stashOrder) || !tree.stashOrder.includes(paneId)) return;
  }
  tree.stashOrder = Array.isArray(tree.stashOrder) ? tree.stashOrder : [];
  const i = tree.stashOrder.indexOf(paneId);
  if (i < 0) return;
  tree.stashOrder.splice(i, 1);
  if (paneFocusMode) paneFocusMode.stashedIds = paneFocusMode.stashedIds.filter(id => id !== paneId);
  if (!Array.isArray(tree.order)) tree.order = [];
  tree.order.push(paneId);
  resetGridSizing();
  if (!renderNow) return;
  render();
  requestAnimationFrame(() => {
    fitAll();
    focusPane(paneId);
  });
}

// ─── 常駐エージェントのペイン（issue #730）──────────────────────────────────────
// 常駐ペインはグリッドにも格納一覧にも並べず、画面外の置き場（#resident-dock）で xterm を保持する。
// 出力・状態判定・通知はしまっている間も続く。カードから表示するときだけ、既存の単独表示
// （paneFocusMode）を常駐用に広げ、グリッドの通常ペインを（保護したものも）格納して 1 枚だけ出す。

function ensureResidentDock() {
  let dock = document.getElementById('resident-dock');
  if (!dock) {
    dock = document.createElement('div');
    dock.id = 'resident-dock';
    dock.className = 'resident-dock';
    // フォーカスも読み上げも届かない置き場にする。
    dock.setAttribute('inert', '');
    dock.setAttribute('aria-hidden', 'true');
    document.body.appendChild(dock);
  }
  return dock;
}

// しまってある常駐ペインの xterm 要素を、描画のたびに作り直されない置き場へ付ける。
function attachHiddenResidents() {
  const dock = ensureResidentDock();
  const placed = new Set(getAllLeafIds(tree));
  for (const [paneId, t] of Object.entries(terminals)) {
    if (!t?.resident || placed.has(paneId)) continue;
    let host = Array.from(dock.children).find(el => el.dataset.id === paneId);
    if (!host) {
      host = document.createElement('div');
      host.className = 'term-container resident-dock-item';
      host.dataset.id = paneId;
      dock.appendChild(host);
    }
    if (t.element.parentNode !== host) host.appendChild(t.element);
    if (!t.opened) {
      t.term.open(t.element);
      window.VKTerminalRenderPause.installSelectionPauseGuard(t.term)
      t.opened = true;
    }
  }
  // 表示中・閉じた常駐ペインの空の置き場は片付ける。
  for (const host of Array.from(dock.children)) {
    const t = terminals[host.dataset.id];
    if (!t?.resident || placed.has(host.dataset.id)) host.remove();
  }
}

function isResidentShown(paneId) {
  return paneFocusMode?.resident === true && paneFocusMode.selectedId === paneId;
}

function findResidentPaneIdByTermId(termId) {
  return Object.keys(terminals).find(id => terminals[id]?.resident && String(terminals[id].termId) === String(termId)) || null;
}

// カードの状態表示に使う、ペイン側の既存の状態判定（入力待ち・裏作業を含む表示用の値）。
function residentPaneSnapshot(termId) {
  const paneId = findResidentPaneIdByTermId(termId);
  if (!paneId) return null;
  const t = terminals[paneId];
  // label: 見出しのバッジの今の表示文（getStatusPresentation）。visible: 利用者に実際に見えているか（表示中で、ブラウザの全面表示に覆われていない。
  // モーダルを開いている間も見えている扱いで、#root の inert では判定しない）。状態の変化の読み上げ（residentSidebar.js）がこの2つで決める。
  const { label } = getStatusPresentation(t.displayStatus || 'idle', t.apiPaneNote);
  const visible = isResidentShown(paneId) && !document.getElementById('root')?.classList.contains('internal-browser-overlay')
    && !(typeof roomPaneHidden !== 'undefined' && roomPaneHidden);
  return { paneId, displayStatus: t.displayStatus || 'idle', backgroundWorkRunning: t.backgroundWorkRunning === true, label, visible };
}

// 通常の単独表示の解除（enterInternalBrowserWide と同じ。ペインへのフォーカス移動を伴わない）。
function releaseNormalPaneFocusMode() {
  if (!paneFocusMode || paneFocusMode.resident) return;
  const { originalOrder } = paneFocusMode;
  const restoreIds = panesToRestore(paneFocusMode.stashedIds, tree.stashOrder || [], terminals);
  paneFocusMode = null;
  for (const id of restoreIds) unstashPane(id, { renderNow: false });
  tree.order = orderBeforeFocusMode(originalOrder, tree.order);
}

// 相談ルームも常駐の表示記録を共有する。端末の ID は作らず、通常ペインの保存・復元を共通にする。
function showResidentRoom() {
  flushPendingLayoutUpdate();
  if (!tree || !residentRoomView) return;
  // 全面表示から移るときは、遅延したフォーカス復帰で移動先を奪わない。
  if (document.getElementById('root')?.classList.contains('internal-browser-overlay')) internalBrowserOverlayFocusOrigin = null;
  roomSidebarPinned = false;
  ensureRoomColumn()?.touch('room');
  if (paneFocusMode?.room) {
    roomCallerDecidesFocus = true;
    syncInternalBrowserLayout();
    roomCallerDecidesFocus = false;
    residentRoomView.focus();
    return;
  }
  residentHandoff.noteDisplayChoice();
  if (internalBrowserWide) exitInternalBrowserWide();
  releaseNormalPaneFocusMode();
  if (paneFocusMode?.resident) {
    tree.order = tree.order.filter(id => id !== paneFocusMode.selectedId);
    paneFocusMode.selectedId = null;
    paneFocusMode.room = true;
  } else {
    const stashedIds = ResidentPaneView.panesToStash(tree.order, terminals);
    paneFocusMode = { resident: true, room: true, selectedId: null, stashedIds, originalOrder: tree.order.slice(),
      colFr: tree.colFr?.slice() || null, rowFr: tree.rowFr?.slice() || null, focusedPaneId };
    for (const id of stashedIds) stashPane(id, { renderNow: false });
  }
  focusedPaneId = null;
  residentRoomView.setVisible(true);
  roomCallerDecidesFocus = true;
  render();
  roomCallerDecidesFocus = false;
  residentRoomView.focus();
}

// 常駐ペインをエリアいっぱいに表示する。別の表示中のもの（通常ペインの単独表示・ブラウザの広く表示・
// 別の常駐）があれば切り替える。表示中のものをもう一度選んだらフォーカスだけ移す。
// preserveSidebar: 左右のサイドバーの開閉を変えない（自動復旧用。利用者が開いた・閉じた状態と、そこにあるフォーカスを動かさない）。
// keepXtermOpenFor: 再格納しても、格納一覧のターミナルを開いたままにするペインの ID（自動復旧で、入力中のペインの入力欄を残す）。
function showResidentPane(paneId, { focus = true, preserveSidebar = false, keepXtermOpenFor = null } = {}) {
  flushPendingLayoutUpdate();
  if (!tree || !terminals[paneId]?.resident) return;
  residentHandoff.noteDisplayChoice();
  // 相談ルームの表示中は、会話の横の1枚分の場所に出す。
  if (paneFocusMode?.room) {
    showRoomPane(paneId, { focus, automatic: preserveSidebar });
    return;
  }
  if (isResidentShown(paneId)) {
    if (focus) focusPane(paneId);
    return;
  }
  if (internalBrowserWide) exitInternalBrowserWide();
  releaseNormalPaneFocusMode();
  if (paneFocusMode?.resident) {
    // 別の常駐へ切り替える。格納したペインはそのままにし、表示するペインだけ入れ替える。
    tree.order = tree.order.filter(id => id !== paneFocusMode.selectedId);
    tree.order.push(paneId);
    paneFocusMode.selectedId = paneId;
    resetGridSizing();
  } else {
    const stashedIds = ResidentPaneView.panesToStash(tree.order, terminals);
    paneFocusMode = {
      selectedId: paneId, stashedIds, originalOrder: tree.order.slice(), resident: true,
      colFr: Array.isArray(tree.colFr) ? tree.colFr.slice() : null,
      rowFr: Array.isArray(tree.rowFr) ? tree.rowFr.slice() : null,
      focusedPaneId,
    };
    for (const id of stashedIds) stashPane(id, { renderNow: false, keepXtermOpen: id === keepXtermOpenFor });
    tree.order.push(paneId);
    resetGridSizing();
  }
  focusedPaneId = paneId;
  render();
  // フォーカスを移すとき（focus: true）は、サイドバーが閉じて中のフォーカスが外れても、行き先は下の描画のあとに1回だけ決める（メニューボタンを経由しない）。
  // 移さないとき（focus: false）は、今までどおり閉じる処理がメニューボタンへ移す。
  if (!preserveSidebar) setSidebarOpen(shouldOpenSidebarForPane(window.innerWidth, getSidebarWidth()), { focusFirst: false, focusDecidedByCaller: focus });
  requestAnimationFrame(() => {
    fitAll();
    if (!focus) return;
    if (isResidentShown(paneId)) focusPane(paneId);
    // 描画を待つ間に表示が取り消されていたら、フォーカスを body に残さない（端末の入力欄へは移さない）。
    // サイドバーが inert になった直後は、中の要素が activeElement に残ったまま、あとのフォーカスの補正で body へ落ちる。inert の中も「失われた」とみなす。
    else if (isFocusLost() || document.activeElement?.closest('[inert]')) document.getElementById('menu-btn')?.focus();
  });
}

// render() は #root の子を差し替えるため、残る要素もフォーカスを失い、作り直される要素は別の要素になる。
// 再描画の前後でフォーカスを戻すための控え。作り直す領域は次のとおり（render() の呼び出し順）。
//   - #sidebar（常駐エージェントの一覧・他のグループ・アドオンのウィジェットを含む）: 同じ要素のまま残る（identity で戻す）。
//   - グリッド（renderGrid）: 毎回作り直す。常駐の表示中は常駐ペインだけが入っており、しまうと消える（戻さない）。
//   - 相談ルームの列（residentRoomColumn.element）: 一度入れたら外さず、動かさない。
//   - セットアップ状況のパネル: 同じ要素のまま残る。中身はペインの開閉で変わったときだけ作り直す（data-setup-key で戻す）。
//   - アプリ内ブラウザのサイドバー: 同じ要素のまま残る（identity で戻す）。
//   - 格納一覧（renderPaneStash）: 毎回作り直す（項目の data-id と、項目内で要素を一意にする印で戻す。無ければ「ターミナルを表示」）。
//   - 置き場（#resident-dock）: inert のため、フォーカスは戻らない。
// フォーカスできる要素の見分け方。格納項目の中は操作の種類を並べず、これで汎用に印を付ける。
const RENDER_FOCUSABLE_SELECTOR = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]';
// 同じ項目の中で、同じタグ・同じクラスの要素のうち何番目か。作り直したあとに同じ要素を見つける手がかり。
function stashFocusKey(item, element) {
  if (!element.matches?.(RENDER_FOCUSABLE_SELECTOR)) return null;
  const same = Array.from(item.querySelectorAll(RENDER_FOCUSABLE_SELECTOR))
    .filter(candidate => candidate.tagName === element.tagName && candidate.className === element.className);
  const index = same.indexOf(element);
  return index < 0 ? null : { tag: element.tagName, className: element.className, index };
}
function isFocusableNow(element) {
  return !!element && !element.disabled && !element.closest('[hidden], [inert]') && element.getClientRects().length > 0;
}
function captureRenderFocus() {
  const active = document.activeElement;
  if (!active || active === document.body) return null;
  const stashItem = active.closest?.('.stash-item');
  const setupKey = active.closest?.('.setup-panel') ? active.dataset?.setupKey || null : null;
  // グリッドのペインの中の要素（ヘッダーのボタンなど）は、描画のたびに作り直される。ペインの ID と、同じタグ・同じクラスのうち何番目かで控える。
  const paneItem = stashItem ? null : active.closest?.('.pane');
  return {
    element: active,
    stash: stashItem ? { id: stashItem.dataset.id, key: stashFocusKey(stashItem, active) } : null,
    pane: paneItem?.dataset.id ? { id: paneItem.dataset.id, key: stashFocusKey(paneItem, active) } : null,
    setupKey,
  };
}
// 再描画のあと、フォーカスが body へ落ちていたときだけ戻す。利用者が移した先は動かさない。
// 格納項目の要素は、同じ項目の同じ要素へ戻し、その要素が無い・無効・非表示なら同じ項目の「ターミナルを表示」へ戻す。
// 要素そのものが消えるもの（格納項目のボタン・リンク、グリッドへ戻った項目、しまった常駐ペインの要素）には戻さない。
// 要素が消えずに画面へ残るもの（格納項目のターミナルの入力欄は DOM を再利用してグリッドの同じペインへ移る）は、フォーカスもそこに残す。
function restoreRenderFocus(saved) {
  if (!saved || (document.activeElement && document.activeElement !== document.body)) return;
  let target = saved.element.isConnected && isFocusableNow(saved.element) ? saved.element : null;
  if (!target && saved.stash) {
    const item = document.querySelector(`.stash-item[data-id="${CSS.escape(saved.stash.id)}"]`);
    if (item) {
      const key = saved.stash.key;
      const same = key ? Array.from(item.querySelectorAll(RENDER_FOCUSABLE_SELECTOR)).filter(candidate => candidate.tagName === key.tag && candidate.className === key.className) : [];
      target = [same[key?.index], item.querySelector('.btn-stash-toggle')].find(isFocusableNow) || null;
    }
  }
  // 同じペインの同じ要素へ戻す。ペインごと消えた（しまった常駐ペインなど）・同じ要素が無いときは戻さない。
  if (!target && saved.pane?.key && !saved.element.isConnected) {
    const item = document.querySelector(`.pane[data-id="${CSS.escape(saved.pane.id)}"]`);
    if (item) {
      const key = saved.pane.key;
      const same = Array.from(item.querySelectorAll(RENDER_FOCUSABLE_SELECTOR)).filter(candidate => candidate.tagName === key.tag && candidate.className === key.className);
      target = same[key.index] || null;
    }
  }
  if (!target && saved.setupKey && !saved.element.isConnected) target = document.querySelector(`.setup-panel [data-setup-key="${CSS.escape(saved.setupKey)}"]`);
  if (target && isFocusableNow(target)) target.focus({ preventScroll: true });
}

// フォーカスが、ペインのターミナル（xterm の入力欄）の中にあるとき、そのペインの ID。無ければ null。
// グリッドのペインに加え、サイドバーの格納一覧に開いたターミナルも含む（DOM を再利用して同じ入力欄が移る）。
function terminalPaneIdOfFocus() {
  const active = document.activeElement;
  if (!active || active === document.body) return null;
  const pane = active.closest?.('.pane, .stash-item');
  return pane?.dataset.id && pane.querySelector('.term-container')?.contains(active) ? pane.dataset.id : null;
}

// 相談ルームの横の場所から今のペインを外す。通常ペインは格納の元の位置へ戻す。
function removeRoomPane() {
  const view = paneFocusMode;
  const paneId = view?.selectedId;
  if (!paneId) return;
  view.selectedId = null;
  if (!tree.order.includes(paneId)) return;
  tree.order = tree.order.filter(id => id !== paneId);
  const t = terminals[paneId];
  if (!t || t.resident) return;
  tree.stashOrder = ResidentPaneView.returnToSlot(Array.isArray(tree.stashOrder) ? tree.stashOrder : [], paneId, view.slot);
  t.stashXtermOpen = false;
}

// 会話の横に1枚だけペインを出す。別のペインを出していれば入れ替える。
// automatic: 利用者の操作ではない表示（自動復旧）。左サイドバー・見えている列・広く表示を変えない。
function showRoomPane(paneId, { focus = true, automatic = false } = {}) {
  flushPendingLayoutUpdate();
  if (!tree || paneFocusMode?.room !== true || !terminals[paneId]) return;
  residentHandoff.noteDisplayChoice();
  if (automatic) residentRoomColumn?.append('pane');
  else {
    roomSidebarPinned = false;
    residentRoomColumn?.touch('pane');
  }
  if (paneFocusMode.selectedId !== paneId) {
    removeRoomPane();
    if (!terminals[paneId].resident) {
      paneFocusMode.slot = ResidentPaneView.slotOf(tree.stashOrder || [], paneId);
      if (paneFocusMode.slot) tree.stashOrder = tree.stashOrder.filter(id => id !== paneId);
    }
    paneFocusMode.selectedId = paneId;
    tree.order = [paneId];
    resetGridSizing();
  }
  focusedPaneId = paneId;
  const focusedBefore = focus ? null : captureRenderFocus();
  roomCallerDecidesFocus = focus;
  render();
  roomCallerDecidesFocus = false;
  restoreRenderFocus(focusedBefore);
  requestAnimationFrame(() => {
    fitAll();
    if (focus && paneFocusMode?.selectedId === paneId) focusPane(paneId);
  });
}

// 会話の横のペインを閉じて、会話だけに戻す。focus と userInitiated の意味は hideResidentPane と同じ。
function releaseRoomPane({ focus = 'auto', userInitiated = false } = {}) {
  flushPendingLayoutUpdate();
  if (paneFocusMode?.room !== true || !paneFocusMode.selectedId) return;
  residentHandoff.noteDisplayChoice();
  const focusedBefore = userInitiated ? null : captureRenderFocus();
  // 自動でしまうペインのターミナルで入力中だったときは、続けて打つ文字を相談ルームへ届けない。
  const typing = focus === 'none' && !userInitiated && terminalPaneIdOfFocus() === paneFocusMode.selectedId;
  removeRoomPane();
  residentRoomColumn?.forget('pane');
  focusedPaneId = null;
  render();
  restoreRenderFocus(focusedBefore);
  // 'caller' は呼び出し元が行き先を決める。フォーカスを失ったときは、相談ルームへ戻す。
  if (focus !== 'caller' && (userInitiated || focus === 'auto' || (!typing && focusedBefore && isFocusLost()))) residentRoomView.focus();
}

// 常駐の表示をしまい、開始時に格納した通常ペインを元の並び・列幅で戻す。
// 相談ルームの表示中は会話の横のペインだけを閉じ、leaveRoom のときに相談ルームごとしまう。
// focus は 'auto'（サイドバーが開いていればカードの本体ボタン、閉じていればグリッドのペイン）・
// 'none'（描画で外れたフォーカスだけ戻し、戻せず失われたときは行き先へ移す）・
// 'caller'（フォーカスの行き先は呼び出し元が決めるため、ここでは行き先へ移さない）。
// userInitiated は、利用者がその場で「しまう」などを操作したときだけ true（行き先に通常ペインの入力欄を使ってよい）。自然な終了・停止の完了・削除・復旧の失敗は既定の false。
function hideResidentPane({ focus = 'auto', focusPaneId = null, userInitiated = false, leaveRoom = false } = {}) {
  flushPendingLayoutUpdate();
  const view = paneFocusMode;
  if (!view?.resident || !tree) return;
  if (view.room && !leaveRoom) {
    releaseRoomPane({ focus, userInitiated });
    return;
  }
  residentHandoff.noteDisplayChoice();
  const shownTermId = terminals[view.selectedId]?.termId;
  const agentId = residentSidebar?.agentIdForTermId(shownTermId) || null;
  if (view.room) {
    removeRoomPane();
    residentRoomView?.setVisible(false);
    residentRoomColumn?.forget('pane');
  }
  const restoreIds = ResidentPaneView.panesToRestore(view.stashedIds, tree.stashOrder || [], terminals);
  // 再描画で #root の子が差し替わりフォーカスが外れるため、直前にフォーカスしていた要素を覚えておく（しまう操作のあと戻す）。
  // 'caller' は呼び出し元が最後の描画のあとに1回だけ決めるため、ここでは控えも復帰もしない（同じボタンへ2回入らない）。
  const focusedBefore = focus === 'none' ? captureRenderFocus() : null;
  paneFocusMode = null;
  tree.order = tree.order.filter(id => id !== view.selectedId);
  for (const id of restoreIds) unstashPane(id, { renderNow: false });
  tree.order = orderBeforeFocusMode(view.originalOrder, tree.order);
  const sizing = ResidentPaneView.sizingToRestore(view, tree.order);
  if (sizing) { tree.colFr = sizing.colFr; tree.rowFr = sizing.rowFr; }
  focusedPaneId = [focusPaneId, view.focusedPaneId].find(id => id && tree.order.includes(id)) || tree.order[0] || null;
  render();
  // 再描画でフォーカスを失っただけなら戻す（残った要素はそのまま、作り直した要素は同じ ID・種別の新しい要素へ）。ペインごと消えた要素には戻さない。
  restoreRenderFocus(focusedBefore);
  // しまった常駐ペインの中の要素（「しまう」ボタンなど）にフォーカスがあり、要素が消えて失われたときだけ、上と同じ順で行き先へ移す（別の場所にあったフォーカスは動かさない）。
  if (focus === 'none' && focusedBefore && isFocusLost()) focusAfterResidentHidden(agentId, { userInitiated });
  // フォーカスがグリッドのペインのターミナルの入力欄に残った（格納項目から DOM を再利用して戻った）ときは、
  // アプリの「フォーカス中のペイン」と枠も同じペインに揃える（打った文字が入るペインと枠を食い違わせない）。
  if (!focusPaneId) {
    const typingPane = terminalPaneIdOfFocus();
    if (typingPane) focusPane(typingPane);
  }
  requestAnimationFrame(() => {
    fitAll();
    if (focusPaneId && paneExists(focusPaneId)) { focusPane(focusPaneId); return; }
    if (focus !== 'auto') return;
    // 描画を待つ間に利用者が別の場所へ移っていたら奪わない（フォーカスが失われたままのときだけ行き先へ移す）。
    if (isFocusLost()) focusAfterResidentHidden(agentId, { userInitiated });
  });
}

const isFocusLost = () => !document.activeElement || document.activeElement === document.body;
// フォーカスを失ったときの行き先（body に残さない）の唯一の決まり。
//   サイドバーが開いて見えていれば、その常駐のカードの本体ボタン。
//   無ければ、利用者がその場で「しまう」・確認や編集画面を閉じるなどの操作をしたとき（userInitiated: true）だけ、画面に出ている通常ペインの入力欄。
//   それ以外（既定。ペインの自然な終了・停止の完了・削除・復旧・HTTP API の操作）と、常駐の表示中は、メニューボタン。
// 自動で端末の入力欄へ移すと、利用者が次に押した Enter や文字が、意図しない端末へ入るため。
function focusAfterResidentHidden(agentId = null, { userInitiated = false } = {}) {
  if (sidebarOpen && agentId && residentSidebar.focusMainButton(agentId)) return;
  if (userInitiated && !paneFocusMode?.resident) {
    // 代わりの行き先は、画面に出ていて入力欄へフォーカスできる、常駐でない通常ペインのうち、フォーカス中のペイン（使えなければ先頭）。
    const candidates = (tree?.order || []).filter(id => {
      if (!terminals[id] || terminals[id].resident) return false;
      const pane = document.querySelector(`.pane[data-id="${CSS.escape(id)}"]`);
      return isFocusableNow(pane) && !!pane.querySelector('.xterm-helper-textarea');
    });
    const target = candidates.includes(focusedPaneId) ? focusedPaneId : candidates[0];
    if (target) focusPane(target);
  }
  if (isFocusLost()) document.getElementById('menu-btn')?.focus();
}

// render() の前に captureRenderFocus で控えた要素を、描画のあとに戻す。元からフォーカスが無かった（saved が null）ときと、別の場所へ移っていたときは動かさない。
// 元の要素（ターミナルの入力欄を含む）へ戻せたときは、そのまま。戻せず失われたままのときの行き先は focusAfterResidentHidden の決まりに従う
// （利用者の操作（userInitiated）で、常駐を表示していないときだけ通常ペインの入力欄を使える。常駐の表示中は、その常駐のカード→メニューボタン）。
function restoreFocusAfterRender(saved, { userInitiated = true } = {}) {
  if (!saved) return;
  restoreRenderFocus(saved);
  if (!isFocusLost()) return;
  const shownId = paneFocusMode?.resident ? paneFocusMode.selectedId : null;
  const agentId = shownId ? residentSidebar?.agentIdForTermId(terminals[shownId]?.termId) || null : null;
  focusAfterResidentHidden(agentId, { userInitiated });
}

const paneWatchOwners = new Map();
// 名前は HTML に埋めず、見える文と読み上げ用の全文へ textContent で入れる。
function updatePaneWatchBadge(container, termId) {
  if (!container) return;
  let badge = container.querySelector('.pane-watch-badge');
  if (!badge) {
    const status = container.querySelector('.pane-status');
    if (!status) return;
    badge = document.createElement('span');
    badge.className = 'pane-badge pane-watch-badge';
    for (const name of ['pane-watch-full', 'pane-watch-compact', 'task-item-sr-only']) {
      const span = document.createElement('span');
      span.className = name;
      if (name !== 'task-item-sr-only') span.setAttribute('aria-hidden', 'true');
      badge.appendChild(span);
    }
    status.after(badge);
  }
  const names = [...paneWatchOwners.values()].filter(owner => owner.panes.includes(String(termId))).map(owner => owner.name);
  const label = VKPaneWatchLabels.watcherLabel(names);
  // 格納ペインも監視対象なので、同じ値の再通知で並べ替えの監視を起こさない。
  if (badge.hidden !== !names.length) badge.hidden = !names.length;
  if (badge.title !== label.full) badge.title = label.full;
  for (const [index, text] of [label.text, label.compact, label.full].entries()) {
    if (badge.children[index].textContent !== text) badge.children[index].textContent = text;
  }
}
function refreshPaneWatchBadges() {
  for (const [paneId, terminal] of Object.entries(terminals)) {
    updatePaneWatchBadge(document.querySelector(`.pane[data-id="${paneId}"]`), terminal.termId);
    updatePaneWatchBadge(document.querySelector(`.stash-item[data-id="${paneId}"]`), terminal.termId);
  }
}
// 停止・削除ではしまい、復旧では利用者の表示操作を尊重して新しいペインへ引き継ぐ。
function handleResidentAgentState({ id, previous, next, name = id }) {
  if (next) paneWatchOwners.set(id, { name, panes: next.watchingPanes || [] });
  else paneWatchOwners.delete(id);
  refreshPaneWatchBadges();
  const handoffPaneId = findResidentPaneIdByTermId(next?.termId ?? previous?.termId);
  if (handoffPaneId) refreshResidentHandoffView(handoffPaneId);
  const view = paneFocusMode;
  const shownTermId = view?.resident ? terminals[view.selectedId]?.termId : null;
  // 移り変わりの時点で、フォーカスが表示中の常駐ペインのターミナルの中にあったか。
  const typingInShown = !!view?.resident && terminalPaneIdOfFocus() === view.selectedId;
  const follow = ResidentHandoff.followShown({ shownTermId, previous, next });
  if (follow.action === 'hide') {
    hideResidentPane({ focus: typingInShown ? 'caller' : 'none' });
  } else if (follow.action === 'move') {
    const moved = findResidentPaneIdByTermId(follow.termId);
    if (moved) showRecoveredResidentPane(moved, typingInShown, id);
    else hideResidentPane({ focus: typingInShown ? 'caller' : 'auto' });
  }
  // 表示できるペインが実在してから待ちを消費する（古い termId の通知では消費しない）。
  const candidate = next?.termId != null ? findResidentPaneIdByTermId(next.termId) : null;
  const columns = residentHandoff.carried(id);
  const termId = residentHandoff.take({ id, next, now: Date.now(), canShow: !!candidate && (!paneFocusMode || (paneFocusMode.room === true && !paneFocusMode.selectedId)) && !internalBrowserWide });
  if (termId != null && candidate) {
    const typing = residentRecoveryTyping.get(id) === true;
    residentRecoveryTyping.delete(id);
    showRecoveredResidentPane(candidate, typing, id, columns);
  }
}

// 予期せず終了した常駐について、終了の時点でフォーカスがそのターミナルの中にあったか（復旧で新しいペインへ移すかの判断）。
const residentRecoveryTyping = new Map();
// 復旧した新しい常駐ペインを表示する。終了の時点でフォーカスがターミナルの中にあったときだけ、新しいペインへフォーカスを移す。
// 無かったときは、表示の切り替えの再描画で外れたフォーカスを元の場所へ戻す（別の場所にいた利用者から奪わない）。
// フォーカスの移動は描画のあと（requestAnimationFrame）に行うため、実行の直前に利用者の操作が無いことを確かめ直す。
// 自動の復旧は利用者の操作ではないため、左右のサイドバーの開閉は変えず（ブラウザの入力欄・サイドバーのボタンを動かさない）、
// 入力中だった格納ペインのターミナルは、再格納しても開いたままにする。
// columns: 相談ルームで終了前にペインの列が見えていたときの列の順番。見えていなかったときは null で、隠したままにする。
function showRecoveredResidentPane(paneId, typingInTerminal, agentId = null, columns = null) {
  if (columns && paneFocusMode?.room) residentRoomColumn?.restore(columns);
  const before = typingInTerminal ? null : captureRenderFocus();
  const keepOpenFor = typingInTerminal ? null : terminalPaneIdOfFocus();
  showResidentPane(paneId, { focus: false, preserveSidebar: true, keepXtermOpenFor: keepOpenFor });
  if (!typingInTerminal) {
    restoreRenderFocus(before);
    // 入力欄へフォーカスが実際に戻ったときだけ、アプリの「フォーカス中のペイン」と枠も同じペインに揃える
    // （表示の切り替えで常駐ペインへ移った選択のままだと、打つ先と新しいペインの引き継ぎ元が食い違う）。
    // focusPane は選択・枠・入力欄のフォーカスだけを変え、格納の解除や表示の切り替え・操作の記録は起こさない。
    if (keepOpenFor && terminalPaneIdOfFocus() === keepOpenFor) focusPane(keepOpenFor);
    // 描き直しの前にフォーカスがどこかにあり（before が非 null。body なら null）、いまは失われたままなら、「しまう」のあとと同じ行き先へ移す
    // （通常ペインが閉じたサイドバーなどへ格納され戻せないときに body に残さない）。入力中だった・別の場所にいた場合は動かさない。
    // 行き先のカードは、復旧した常駐の ID（呼び出し元が持つ ID、無ければ新しい termId から引く）。サイドバーが開いてカードが見えていればその本体ボタンへ移る。
    if (before && isFocusLost()) focusAfterResidentHidden(agentId || residentSidebar?.agentIdForTermId(terminals[paneId]?.termId) || null);
    return;
  }
  const generation = residentHandoff.generation();
  requestAnimationFrame(() => {
    if (generation !== residentHandoff.generation() || !isResidentShown(paneId)) return;
    // 幅が変わるなどで列が隠れていれば、非表示のターミナルではなく、列を出すボタンへ移す。
    if (paneFocusMode?.room && roomPaneHidden) document.querySelector('.room-layout-switch-button[data-column="pane"]')?.focus();
    else focusPane(paneId);
  });
}

// 通常のペインにしたことの案内。cause が 'cleanup' なら、作成に失敗したペインの片付けを確かめられなかった場合。
function demotedPaneMessage(cause) {
  return cause === 'cleanup'
    ? '常駐エージェントのペインを作れず、片付けも確認できませんでした。通常のペインとして残しました。不要なら閉じてください。'
    : '定義を削除した常駐エージェントのペインが残っています。通常のペインとして残しました。不要なら閉じてください。';
}

// 終了を確認できないペインの案内を出すトーストの鍵。結果の案内で置き換え、確認が済んだら閉じる。
const RESIDENT_UNCONFIRMED_TOAST = 'resident-pane-unconfirmed';
// 本体が知らせた、終了を確認できないペインの数。
let residentUnconfirmedCount = 0;
function showUnconfirmedResidentPanes(count) {
  residentUnconfirmedCount = count;
  if (count > 0) showGenericToast('常駐エージェントのペインが終了したか確認できません。確認できしだい、残っているペインは通常のペインとして表示します。しばらく待っても表示されないときは、アプリを起動し直してください。', 'default', { persistent: true, key: RESIDENT_UNCONFIRMED_TOAST });
  else if (externalUrlToastEl?.dataset.key === RESIDENT_UNCONFIRMED_TOAST) hideExternalUrlToast();
}

// 通常のペインへ引き渡している最中のペインの番号。
const handingOverResidentPanes = new Set();

// 定義が無くなるなどで常駐でなくなったペインを、通常ペインとして並べる（main の判定を受け取る）。
// 端末の中身と入力は失わない。画面に端末の無いペインは、動いているペインにつなぐ端末を作る。
// 配置 → 描画 → 応答の順に進め、描画まで終わったペインだけを応答する。応答の無いペインは、本体が渡し直す。
async function demoteResidentPanes(termIds, cause) {
  if (!tree || !Array.isArray(termIds)) return;
  let demoted = false;
  for (const termId of termIds.map(String)) {
    // 変換の途中は描き直さない。次の引き渡しでやり直す。
    if (workPaneCompositionActive || handingOverResidentPanes.has(termId)) continue;
    const find = () => Object.keys(terminals).find(id => String(terminals[id]?.termId) === termId);
    let paneId = find();
    // 引き渡すペインは常駐の保護が無くなったため、閉じられないようにしていた印を外す。
    if (paneId && terminals[paneId].residentCloseHeld) {
      terminals[paneId].residentCloseHeld = false;
      updatePaneCloseLock(paneId);
      demoted = true;
    }
    // 通常のペインになっている端末は、描画まで終わっている（途中で失敗したものは元へ戻す）。
    if (paneId && !terminals[paneId].resident) { VKIpc.send('resident-agents:demoted-ack', termId); continue; }
    handingOverResidentPanes.add(termId);
    let created = null;
    try {
      if (!paneId) {
        if (!initialRenderDone) continue;
        const info = await VKIpc.invoke('resident-agents:demoted-pane', termId);
        if (!info || find()) continue;
        paneId = newId();
        created = { paneId, info };
        await createTerminal(paneId, info.cwd, {}, info);
        if (Object.hasOwn(info, 'lock')) terminals[paneId].lock = info.lock;
      }
      if (!showDemotedPane(paneId, { created: !!created })) continue;
      VKIpc.send('resident-agents:demoted-ack', termId);
      demoted = true;
      if (!created) continue;
      const { info } = created;
      const createdId = paneId;
      requestAnimationFrame(() => {
        fitAll();
        const term = terminals[createdId]?.term;
        if (term) VKIpc.send('terminal:adopt-ready', { id: info.id, cols: term.cols, rows: term.rows });
      });
    } catch (error) {
      console.warn('Resident pane could not be shown:', error);
      // 端末を作る途中の失敗。画面だけを片付け、ペインのプロセスは残す。
      if (created) discardDemotedPane(created.paneId);
    } finally {
      handingOverResidentPanes.delete(termId);
    }
  }
  if (!demoted) return;
  // 終了を確認できないペインが残る間は、その案内を置き換えない。
  showGenericToast(demotedPaneMessage(cause), 'default', { replaces: residentUnconfirmedCount ? '' : RESIDENT_UNCONFIRMED_TOAST }); // 複数でも1回
  requestAnimationFrame(() => fitAll());
  schedulePaneLayoutSave();
}

// 常駐の保護があるペインの置き場と閉じるボタンの判定。引き継ぎ・閉じるのを断られた後の復元・ウィンドウの作り直しは、すべてここで決める。
// カードから開けるものだけを常駐にする。開けないものは通常の並びで閉じられないようにし、サイドバーの読み直しを予約する。
function residentPlacement(termId, residentProtected) {
  const resident = residentProtected && residentSidebar?.canOpenTermId(termId) === true;
  const residentCloseHeld = residentProtected && !resident;
  if (residentCloseHeld) residentSidebar?.reloadIfIdle();
  return { resident, residentCloseHeld };
}

// ウィンドウを作り直したときの保護中のペインの置き場を決める。復元はサイドバーの一覧の読み込みを待たない。
// 最初の読み込みが終わっていないペインは、常駐のままにして、あとで判定し直すものとして返す。
// 起動時の復元は常駐の復元より前でカードを確かめられないため、印（residentCheckCard）が付かず、常駐のままになる。
function placeRestoredResidentPanes(panes) {
  const pending = [];
  for (const pane of panes) {
    if (pane.residentCheckCard !== true) continue;
    if (residentSidebar?.isFirstLoadPending()) pending.push({ paneId: pane.paneId, termId: String(pane.id) });
    else Object.assign(pane, residentPlacement(pane.id, true));
  }
  return pending;
}

// 一覧の読み込み中に常駐のまま作ったペインを、読み終えた時点で1回だけ判定し直し、カードから開けないものを通常の並びへ移す。
// 変換中・引き渡しの最中・描画できなかったものは、あとでやり直す。終了した・通常のペインになったものは、対象から外す。
function recheckRestoredResidentPanes(pending) {
  const composing = workPaneCompositionActive || Object.values(terminals).some(t => t.composing);
  let moved = false;
  const rest = pending.filter(({ paneId, termId }) => {
    const t = terminals[paneId];
    if (!t || t.termId !== termId || !t.resident) return false;
    if (composing || !initialRenderDone || handingOverResidentPanes.has(termId)) return true;
    const placement = residentPlacement(termId, true);
    if (placement.resident) return false;
    t.residentCloseHeld = true;
    if (!showDemotedPane(paneId, { created: false })) {
      t.residentCloseHeld = false;
      return true;
    }
    moved = true;
    return false;
  });
  if (rest.length) setTimeout(() => recheckRestoredResidentPanes(rest), 1000);
  if (!moved) return;
  residentSidebar?.sync();
  requestAnimationFrame(() => fitAll());
  schedulePaneLayoutSave();
}

// 閉じたのに本体が終了を断ったペインへ、端末を作り直してつなぐ。
// ここで戻せなければ何もしない。本体が、定期報告を見て知らせ直す。
async function restoreRefusedPanes(panes) {
  if (!tree || !initialRenderDone || !Array.isArray(panes)) return;
  for (const saved of panes) {
    const termId = String(saved.id);
    // 変換の途中は描き直さない。
    if (workPaneCompositionActive || Object.values(terminals).some(t => t.composing)) return;
    if (handingOverResidentPanes.has(termId)) continue;
    // 画面にあるペインは、置き場と閉じるボタンだけを合わせる（案内は出し直さない）。
    if (Object.values(terminals).some(t => String(t.termId) === termId)) {
      if (saved.residentProtected === true) adoptResidentPanes([termId]);
      continue;
    }
    handingOverResidentPanes.add(termId);
    const paneId = newId();
    try {
      await createTerminal(paneId, saved.cwd, { createdByAutomation: saved.createdByAutomation === true },
        { id: termId, cwd: saved.cwd, engine: saved.engine });
      const t = terminals[paneId];
      for (const key of ['workTitle', 'workKey', 'taskTitle', 'apiTitle', 'apiUrl', 'apiPrUrl', 'apiPrMerged', 'apiWaitingMerge', 'apiPaneNote', 'externalWaiting', 'suppressWaiting', 'lock']) {
        if (Object.hasOwn(saved, key)) t[key] = saved[key];
      }
      if (!isSafeExternalUrl(t.apiUrl)) t.apiUrl = '';
      if (!isSafeExternalUrl(t.apiPrUrl)) t.apiPrUrl = '';
      Object.assign(t, residentPlacement(termId, saved.residentProtected === true));
      // 作り直しの前後で、別のペインへの入力を途切れさせない。
      flushPendingLayoutUpdate();
      const focused = captureRenderFocus();
      if (!t.resident) placeNewPane(paneId);
      render();
      restoreRenderFocus(focused);
      updatePaneCloseLock(paneId);
      recomputeStatus(paneId);
      residentSidebar?.sync();
      if (saved.residentProtected === true) {
        showGenericToast(t.resident
          ? '常駐エージェントのペインのため閉じていません。サイドバーのカードから開けます'
          : '常駐エージェントのペインとして保護されているため、閉じられません');
      }
      requestAnimationFrame(() => {
        fitAll();
        const term = terminals[paneId]?.term;
        if (term) VKIpc.send('terminal:adopt-ready', { id: termId, cols: term.cols, rows: term.rows });
      });
    } catch (error) {
      console.warn('Refused pane could not be restored:', error);
      discardDemotedPane(paneId);
    } finally {
      handingOverResidentPanes.delete(termId);
    }
  }
}

// 本体が常駐エージェントとして引き継いだペインを、通常の並び・格納から外して常駐にする（demoteResidentPanes の逆）。
// ここで反映できなければ何もしない。本体が、定期報告を見て知らせ直す。
function adoptResidentPanes(termIds) {
  if (!tree || !initialRenderDone || !Array.isArray(termIds)) return;
  // 変換の途中は、どのペインの変換でも描き直さない。
  if (workPaneCompositionActive || Object.values(terminals).some(t => t.composing)) return;
  for (const termId of termIds.map(String)) {
    const paneId = Object.keys(terminals).find(id => String(terminals[id]?.termId) === termId);
    if (!paneId || terminals[paneId].resident || handingOverResidentPanes.has(termId)) continue;
    const placement = residentPlacement(termId, true);
    if (placement.resident) { adoptResidentPane(paneId); continue; }
    Object.assign(terminals[paneId], placement);
    updatePaneCloseLock(paneId);
  }
}

// 入力中・拡大表示中のペインは、常駐の全面表示に切り替えて見せ続ける（打つ文字を別のペインへ届けない）。
// 相談ルームの横に出しているペインは、その場所のまま常駐にする。
function adoptResidentPane(paneId) {
  flushPendingLayoutUpdate();
  const t = terminals[paneId];
  const typing = terminalPaneIdOfFocus() === paneId;
  const inRoom = paneFocusMode?.room === true && paneFocusMode.selectedId === paneId;
  const expanded = !!paneFocusMode && !paneFocusMode.resident && paneFocusMode.selectedId === paneId;
  const focusedBefore = typing ? null : captureRenderFocus();
  if (expanded) releaseNormalPaneFocusMode();
  t.resident = true;
  t.residentCloseHeld = false;
  if (!inRoom) {
    const inGrid = tree.order.includes(paneId);
    removeFromPaneLayout(paneId);
    if (inGrid && !paneFocusMode) resetGridSizing();
  }
  render();
  updatePaneCloseLock(paneId);
  residentSidebar?.sync();
  if (!inRoom && (typing || expanded)) showResidentPane(paneId, { focus: typing, preserveSidebar: true });
  else if (typing) focusPane(paneId);
  else {
    restoreRenderFocus(focusedBefore);
    if (focusedBefore && isFocusLost()) focusAfterResidentHidden(residentSidebar?.agentIdForTermId(t.termId) || null);
  }
  requestAnimationFrame(() => fitAll());
}

// 並び・格納・表示モードの控えから、ペインの番号を取り除く。
function removeFromPaneLayout(paneId) {
  const without = ids => (Array.isArray(ids) ? ids.filter(id => id !== paneId) : ids);
  tree.order = without(tree.order);
  tree.stashOrder = without(tree.stashOrder);
  if (paneFocusMode) paneFocusMode.stashedIds = without(paneFocusMode.stashedIds);
  if (internalBrowserWide) internalBrowserWide.stashedIds = without(internalBrowserWide.stashedIds);
  if (focusedPaneId === paneId) focusedPaneId = tree.order[0] || null;
}

// 作りかけの端末を片付ける。本体へ終了の指示は送らない。
function discardDemotedPane(paneId) {
  removeFromPaneLayout(paneId);
  disposePaneTerminal(paneId, { terminateBackend: false });
  document.querySelector(`.pane[data-id="${paneId}"]`)?.remove();
  document.querySelector(`.stash-item[data-id="${paneId}"]`)?.remove();
}

// 引き渡しの配置の前に控える、いまの表示。返す関数は、その状態（並び・格子の比率・表示モード・選んだペイン・フォーカス）へ戻して描き直す。
function capturePaneScreen() {
  const copy = value => (Array.isArray(value) ? value.slice() : value);
  const copyState = state => state && Object.fromEntries(Object.entries(state).map(([key, value]) => [key, copy(value)]));
  const { order, stashOrder, colFr, rowFr } = tree;
  const saved = { order: copy(order), stashOrder: copy(stashOrder), colFr: copy(colFr), rowFr: copy(rowFr) };
  const view = paneFocusMode;
  const viewState = copyState(view);
  const wide = internalBrowserWide;
  const wideState = copyState(wide);
  const focusedPane = focusedPaneId;
  const xtermOpen = Object.entries(terminals).map(([id, t]) => [id, t.stashXtermOpen]);
  const focused = captureRenderFocus();
  // 相談ルームの列の順番、幅のために閉じた左サイドバー、常駐の復旧の表示待ち。
  const columns = residentRoomColumn?.snapshot();
  const sidebar = { open: sidebarOpen, folded: roomSidebarFolded };
  const recovery = residentHandoff.snapshot();
  return () => {
    Object.assign(tree, saved);
    paneFocusMode = view && Object.assign(view, viewState);
    internalBrowserWide = wide && Object.assign(wide, wideState);
    focusedPaneId = focusedPane;
    for (const [id, open] of xtermOpen) if (terminals[id]) terminals[id].stashXtermOpen = open;
    if (columns) residentRoomColumn.restore(columns);
    residentHandoff.restore(recovery);
    roomSidebarFolded = sidebar.folded;
    render();
    if (sidebarOpen !== sidebar.open) {
      setSidebarOpen(sidebar.open, { focusFirst: false });
      roomSidebarFolded = sidebar.folded;
    }
    if (focused && document.activeElement !== focused.element) document.activeElement?.blur?.();
    restoreRenderFocus(focused);
    requestAnimationFrame(() => fitAll());
  };
}

// 端末のあるペインを通常ペインの並びへ置いて描く。表示中の常駐だったときは、先に「しまう」と同じ流れを通す。
// 描画まで終われば true。失敗したら、常駐の印と表示を配置の前へ戻し、今回作った端末は片付ける。
function showDemotedPane(paneId, { created }) {
  // 変換が始まっていたら描かない。作った端末は片付けて、次の引き渡しでやり直す。
  if (workPaneCompositionActive) {
    if (created) discardDemotedPane(paneId);
    return false;
  }
  flushPendingLayoutUpdate();
  const t = terminals[paneId];
  const wasResident = t.resident;
  // 表示中のペインへ入力していたときは、通常ペインになった同じペインへ入力の場所を戻す（しまう流れで一度置き場へ移るため）。
  const typing = terminalPaneIdOfFocus() === paneId;
  const focusedBefore = typing ? null : captureRenderFocus();
  // 行き先はこの関数で決める（入力していたペインへ戻す、または失われたときだけ行き先へ移す）。しまう側では動かさない。
  let hiddenAgentId = null;
  let hidden = false;
  const restoreScreen = capturePaneScreen();
  try {
    if (wasResident && isResidentShown(paneId)) {
      hidden = true;
      hiddenAgentId = residentSidebar?.agentIdForTermId(t.termId) || null;
      hideResidentPane({ focus: 'caller' });
    }
    t.resident = false;
    placeNewPane(paneId);
    updatePaneCloseLock(paneId);
    render();
  } catch (error) {
    console.warn('Resident pane could not be shown:', error);
    if (created) discardDemotedPane(paneId);
    else t.resident = wasResident;
    try {
      restoreScreen();
      if (!created) updatePaneCloseLock(paneId);
    } catch (restoreError) { console.warn('Resident pane layout could not be restored:', restoreError); }
    return false;
  }
  restoreRenderFocus(focusedBefore);
  // 入力していなかった場合（「しまう」ボタンにいたなど）で body に残ったときだけ、しまったあとの行き先へ移す。
  // 作り直された要素へ戻せず失われたままなら（しまった・しまわないにかかわらず）、行き先へ移す。元からフォーカスが無かったときは動かさない。
  if (!typing && isFocusLost() && (hidden || focusedBefore)) focusAfterResidentHidden(hiddenAgentId);
  if (typing) {
    requestAnimationFrame(() => {
      if ((!document.activeElement || document.activeElement === document.body) && paneExists(paneId) && tree.order.includes(paneId)) focusPane(paneId);
    });
  }
  return true;
}

// 常駐ペインを閉じる（プロセスの終了・停止・削除）。表示中ならしまってから片付ける。
function closeResidentPane(paneId, { terminateBackend = true } = {}) {
  const t = terminals[paneId];
  const agentId = residentSidebar?.agentIdForTermId(t?.termId) || null;
  if (isResidentShown(paneId)) {
    const stopping = agentId && residentSidebar.isStopping(agentId);
    // 利用者の停止操作ではない終了（再開の応答待ちの間の終了を含む）は、復旧で新しいペインになったときに引き継げるよう覚えておく。
    // 終了の時点でフォーカスがこのペインのターミナルの中にあったか（入力していたか）を控える。理由（予期しない終了・停止の完了・削除）にかかわらず、
    // 入力していたときはフォーカスを動かさない（'caller'。続けて打つ文字を別のペインやカードへ届けない）。別の場所にいたときは、その場所に残す（'none'）。
    // 復旧で新しいペインになったときの入力の引き継ぎは、利用者の停止以外の終了だけ（residentRecoveryTyping）。
    const typing = terminalPaneIdOfFocus() === paneId;
    // 会話の横でペインの列が見えていたときは、復旧で同じ見え方へ戻せるよう、しまう前の列の順番を預ける。
    const columns = paneFocusMode?.room && !roomPaneHidden ? residentRoomColumn?.snapshot() : null;
    hideResidentPane({ focus: typing ? 'caller' : 'none' });
    if (!stopping && agentId) { residentHandoff.arm(agentId, Date.now(), columns); residentRecoveryTyping.set(agentId, typing); }
  }
  disposePaneTerminal(paneId, { terminateBackend });
  if (focusedPaneId === paneId) focusedPaneId = tree?.order?.length ? tree.order[tree.order.length - 1] : null;
  // 通常ペインの入力を妨げないよう、描画し直さず置き場の空の枠だけを外す。
  Array.from(ensureResidentDock().children).find(el => el.dataset.id === paneId)?.remove();
  residentSidebar?.sync();
}

// 格納エリア内でペインを上下に入れ替える（stashOrder の index swap）。
function moveStashPane(paneId, dir) {
  flushPendingLayoutUpdate();
  const arr = tree && tree.stashOrder;
  if (!Array.isArray(arr)) return;
  const i = arr.indexOf(paneId);
  if (i < 0) return;
  // 相談ルームで一覧から外している作業ペインは飛ばして入れ替える。
  const hidden = id => typeof paneFocusMode !== 'undefined' && paneFocusMode?.room === true && roomThreadWorkKeys.has(terminals[id]?.workKey);
  const step = dir === 'up' ? -1 : 1;
  let j = i + step;
  while (j >= 0 && j < arr.length && hidden(arr[j])) j += step;
  if (j < 0 || j >= arr.length) return;
  [arr[i], arr[j]] = [arr[j], arr[i]];
  const focusedBefore = captureRenderFocus();
  render();
  restoreFocusAfterRender(focusedBefore);
  requestAnimationFrame(fitAll);
}

// 格納ペインの xterm 表示/非表示をトグルする（― ボタン）。
// 非表示（display:none）からの復帰時は 0 サイズ基準のままになるため再フィットする。
function toggleStashXterm(paneId) {
  const t = terminals[paneId];
  if (!t) return;
  t.stashXtermOpen = !t.stashXtermOpen;
  const li = document.querySelector(`.stash-item[data-id="${paneId}"]`);
  if (li) {
    li.classList.toggle('stash-xterm-open', t.stashXtermOpen);
    const btn = li.querySelector('.btn-stash-toggle');
    if (btn) {
      btn.setAttribute('aria-expanded', t.stashXtermOpen ? 'true' : 'false');
      // 開閉状態に応じてグリフ・ラベルも切り替える（視覚状態の可視化）。
      btn.textContent = stashToggleGlyph(t.stashXtermOpen);
      btn.title = stashToggleLabel(t.stashXtermOpen);
      btn.setAttribute('aria-label', stashToggleLabel(t.stashXtermOpen));
    }
  }
  if (t.stashXtermOpen) {
    requestAnimationFrame(() => {
      fitTerminal(paneId);
      focusPane(paneId);
    });
  }
}

// ─── Pane D&D helpers (issue #40) ────────────────────────────────────────────
// dragover の event 座標から、対象ペイン内のドロップ方向を算出する。
//   - 中央 PANE_DROP_DEADZONE (= 0.2) 範囲は無効（null を返す）
//   - 外周は最も端に近い辺（左/右/上/下）を選ぶ
// 引数は対象ペインの DOM 要素と dragover イベント。
function computePaneDropDir(paneEl, event) {
  const rect = paneEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  // offsetX/Y は paneEl 基準ではない場合があるので getBoundingClientRect ベースで再計算する
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const fx = x / rect.width;   // 0..1
  const fy = y / rect.height;  // 0..1
  // 中央デッドゾーン: 中心からの距離が PANE_DROP_DEADZONE/2 以内
  const dz = PANE_DROP_DEADZONE / 2;
  if (Math.abs(fx - 0.5) <= dz && Math.abs(fy - 0.5) <= dz) return null;
  // 各辺までの距離（正規化後）
  const distLeft = fx;
  const distRight = 1 - fx;
  const distTop = fy;
  const distBottom = 1 - fy;
  const min = Math.min(distLeft, distRight, distTop, distBottom);
  if (min === distLeft) return 'left';
  if (min === distRight) return 'right';
  if (min === distTop) return 'up';
  return 'down';
}

// `#pane-drop-indicator` を body 直下にグローバル 1 個だけ用意して使い回す。
// `dragover` で対象ペインの矩形 + dir からその半分を半透明アクセントカラーで塗りつぶす。
// pointer-events: none 必須（オーバーレイ自身が dragover を奪わないため）。
function getPaneDropIndicator() {
  let el = document.getElementById('pane-drop-indicator');
  if (!el) {
    el = document.createElement('div');
    el.id = 'pane-drop-indicator';
    document.body.appendChild(el);
  }
  return el;
}

function updatePaneDropIndicator(paneEl, dir) {
  const indicator = getPaneDropIndicator();
  if (!dir) {
    indicator.style.display = 'none';
    return;
  }
  const r = paneEl.getBoundingClientRect();
  let top = r.top;
  let left = r.left;
  let width = r.width;
  let height = r.height;
  // dir 方向の半分の矩形に縮める
  if (dir === 'left') {
    width = r.width / 2;
  } else if (dir === 'right') {
    left = r.left + r.width / 2;
    width = r.width / 2;
  } else if (dir === 'up') {
    height = r.height / 2;
  } else if (dir === 'down') {
    top = r.top + r.height / 2;
    height = r.height / 2;
  }
  indicator.style.display = 'block';
  indicator.style.top = `${top}px`;
  indicator.style.left = `${left}px`;
  indicator.style.width = `${width}px`;
  indicator.style.height = `${height}px`;
}

function removePaneDropIndicator() {
  const el = document.getElementById('pane-drop-indicator');
  if (el) el.style.display = 'none';
}

// drop 完了後 / dragend / キャンセル時の共通クリーンアップ。
function cleanupPaneDrag() {
  document.body.classList.remove('pane-dragging');
  document.querySelectorAll('.pane.pane-drag-source').forEach(el => {
    el.classList.remove('pane-drag-source');
  });
  removePaneDropIndicator();
  paneDragState = null;
}

// ペイン D&D による並べ替え（issue #40 → グリッド化で「並べ替え」に変更）。
// src ペインを order から抜き、target の位置へ挿入する。
//   dir が left/up  … target の直前へ
//   dir が right/down … target の直後へ
function handlePaneDrop(srcId, targetId, dir) {
  if (!tree) return;
  if (!srcId || !targetId || srcId === targetId) return;
  if (!paneExists(srcId) || !paneExists(targetId)) return;

  const order = tree.order;
  const from = order.indexOf(srcId);
  order.splice(from, 1);

  let ti = order.indexOf(targetId);
  if (dir === 'right' || dir === 'down') ti += 1;
  order.splice(ti, 0, srcId);

  // 並べ替えで各行の割り当てが変わるため、手動リサイズ比率は均等にリセットする。
  resetGridSizing();

  render();
  requestAnimationFrame(() => {
    fitAll();
    focusPane(srcId);
  });
}

function focusPane(paneId) {
  focusedPaneId = paneId;
  document.querySelectorAll('.pane').forEach(el => {
    el.classList.toggle('focused', el.dataset.id === paneId);
  });
  // 格納ペイン（サイドバー内）のフォーカスリングも同期する（issue #89）。
  document.querySelectorAll('.stash-item').forEach(el => {
    el.classList.toggle('focused', el.dataset.id === paneId);
  });
  terminals[paneId]?.term.focus();
}

// issue #408: fitAddon.proposeDimensions() が返す cols は「行が折り返し直前まで
// 全角文字で埋まった（余りセルが無い）とき」を想定していない。xterm.js（DOM
// レンダラー）が letter-spacing で行なう CJK フォールバックフォントの幅補正が
// このケースだけわずかに足りず、行の実描画幅が計算上の幅をはみ出す（詳細は
// renderer/style.css の `.xterm-rows > div` 上書きのコメント参照。そちらで行自身の
// クリップは解除済み）。常に安全マージン分を残すことで、.term-container 側の可視範囲に
// 収まるようにする（addon-fit の下限と同じ 2 列を割らないようガードする）。
//
// マージンの値の根拠（安藤レビュー指摘・LOW-5・植草の主指摘）: renderer/style.css の
// 行自身のクリップ解除（HIGH-1 対応）を適用したうえで、日本語主体の実運用に近い長文
// （司への調査報告の再現文）を送って .term-container との超過量を実測した。
//   - マージン 0 列: 最悪 +6.31px はみ出す（実際に見切れる）
//   - マージン 1 列: 単体実行では最悪 -7.05px（はみ出さないが、余裕は 1 列ぶんしか無い）
//   - マージン 2 列: 単体実行では最悪 -8.69px。ただし他 e2e と並列実行（4 worker）した
//     ときに一度だけ +4.14px のはみ出しを実測した（`npx playwright test
//     tests/e2e/terminal-link-open-url.smoke.spec.js tests/e2e/table-cell-url-linkify.smoke.spec.js
//     tests/e2e/pane-right-edge-clipped.smoke.spec.js` を複数回実行して発見。単体実行を
//     5 回・同じ並列実行を追加 3 回試しても再現せず、条件は特定できていないが、
//     「単体実行での最悪値」だけでは実運用の変動（負荷・タイミング等）を見込めていない
//     ことは実測で確認できた）。
// マージン 2 列でも上記のとおり実測で一度はみ出しを観測しているため、2 列の実測余裕
// （-8.69px）に対してさらに 1 列分（約 7.8px）を積み増したマージン 3 列を採用する。
// マージン 3 列適用後、上記と同じ並列実行を 4 回・単体実行を複数回試し、はみ出しは
// 再現していない（完全な保証ではなく実測に基づく安全側の見積もり）。
//
// 安藤レビュー指摘・HIGH-2: 以前は fitAddon.fit() を呼んだあとに追加で
// term.resize(cols - margin) していたため、サイズが変わらない場合でも呼ばれるたびに
// fit() 内部の resize（再描画つき）→ margin 分の再 resize、と2回走っていた。
// fitAddon.fit() を使わず、公開 API の proposeDimensions() から得た値にマージンを
// 適用してから、実際に変化がある場合だけ resize を1回呼ぶ形にする。
const FIT_SAFETY_MARGIN_COLS = 3;
const FIT_MIN_COLS = 2;

/**
 * 代替画面の旧幅セルと、右端で分断される全角文字を取り除く。
 * @param {Terminal} term 対象のターミナル
 */
function trimAlternateBuffer(term) {
  try {
    // xterm は代替画面の縮小時に行を切り詰めないため、描画前に旧セルを破棄する。
    const buffer = term._core?._bufferService?.buffers?.alt;
    if (!buffer) return;
    const blank = buffer.getNullCell();
    for (let y = 0; y < buffer.lines.length; y++) {
      const line = buffer.lines.get(y);
      if (!line || line.length <= term.cols) continue;
      // 全角文字の前半だけが残る場合は、そのセルも空白にする。
      line.replaceCells(term.cols, line.length, blank);
      line.resize(term.cols, blank);
    }
  } catch (error) {
    // 非公開 API の変更が PTY へのサイズ通知を止めないよう補正だけを打ち切る。
    console.warn('代替画面のサイズ補正に失敗しました', error);
  }
}

function fitTerminal(paneId) {
  const t = terminals[paneId];
  if (!t) return;
  // 非表示（格納中で xterm を折り畳み中など、祖先が display:none）のときは
  // 0 サイズでのフィット→pty への誤リサイズを避けるためスキップする（issue #89）。
  if (t.element && t.element.offsetParent === null) return;
  // しまってある常駐ペインは、画面外の置き場の大きさに合わせて CLI の画面を崩さないよう合わせない。
  if (t.resident && !isResidentShown(paneId)) return;
  try {
    const dims = t.fitAddon.proposeDimensions();
    if (!dims || Number.isNaN(dims.cols) || Number.isNaN(dims.rows)) return;
    const cols = Math.max(FIT_MIN_COLS, dims.cols - FIT_SAFETY_MARGIN_COLS);
    const rows = dims.rows;
    if (cols !== t.term.cols || rows !== t.term.rows) {
      // 作業中のリサイズは停止の見落としを防ぐため除外しない。
      const working = Date.now() - (t.lastWorkOutputAt || 0) <= RUNNING_IDLE_TIMEOUT_MS;
      // 入力直後に始まる短い作業も、描き直しの期間へ閉じ込めない。
      const userInputPending = Date.now() - (t.lastUserInputAt || 0) <= RUNNING_INPUT_GUARD_MS;
      if (!working && !userInputPending) t.resizeRedrawAt = Date.now();
      const shrinking = cols < t.term.cols;
      // addon-fit と同じ描画キャッシュ破棄。内部 API の失敗は resize から分離する。
      try {
        t.term._core?._renderService?.clear?.();
      } catch (error) {
        console.warn('ターミナルの描画キャッシュ破棄に失敗しました', error);
      }
      t.term.resize(cols, rows);
      if (shrinking) trimAlternateBuffer(t.term);
    }
    VKIpc.send('terminal:resize', t.termId, t.term.cols, t.term.rows);
  } catch (e) {}
}

function fitAll() {
  // レイアウト切り替えの遷移中は PTY のリサイズを重ねず、終わってから 1 回だけ合わせる。
  if (layoutTransition) {
    layoutTransitionFitPending = true;
    return;
  }
  getAllLeafIds(tree).forEach(fitTerminal);
}

// 画面の並びと表示情報を main へ送る。main は保持役の専用メタデータへ保存し（保持役を使うときだけ）、
// ウィンドウを閉じて作り直したときにも同じ並びで戻す（issue #649）。
let paneLayoutSaveTimer = null;
let initialRestorePending = true;
let restoreWaitingUpdates = null; // 復元中に届いた入力待ち・ロックの指定（termId → 指定された項目）。
function savePaneLayout() {
  if (!tree || !Array.isArray(tree.order)) return;
  const panes = Object.entries(terminals).map(([paneId, t]) => ({
    paneId, termId: t.termId, cwd: t.cwdFull, engine: t.engine,
    createdByAutomation: t.createdByAutomation === true,
    taskTitle: t.taskTitle, apiTitle: t.apiTitle, apiUrl: t.apiUrl,
    apiPrUrl: t.apiPrUrl, apiPrMerged: t.apiPrMerged,
    apiWaitingMerge: t.apiWaitingMerge, apiPaneNote: t.apiPaneNote,
    // 閉じる保護・外部の待機情報と抑制指定を、開き直しと保持役の復元用に送る。
    lock: t.lock || null, externalWaiting: t.externalWaiting === true, suppressWaiting: t.suppressWaiting === true,
  }));
  // 広く表示中に終了しても、次の起動で全ペインが格納されたままにならないよう前の並びを保存する。
  // 常駐ペインは並びに含めない。常駐の表示中は、表示を始める前の並びとして保存する。
  const layout = paneFocusMode?.resident
    ? ResidentPaneView.layoutForSave({ order: tree.order, stashOrder: tree.stashOrder || [], focusedPaneId, view: paneFocusMode, terminals })
    : layoutBeforeWide(ResidentPaneView.withoutResidents(tree.order, terminals), ResidentPaneView.withoutResidents(tree.stashOrder || [], terminals),
      ResidentPaneView.canInheritFrom(terminals, focusedPaneId) ? focusedPaneId : null, internalBrowserWide);
  VKIpc.send('terminal:save-layout', { order: layout.order, stashOrder: layout.stashOrder, focusedPaneId: layout.focusedPaneId, panes });
}
function schedulePaneLayoutSave() {
  if (paneLayoutSaveTimer) clearTimeout(paneLayoutSaveTimer);
  paneLayoutSaveTimer = setTimeout(() => { paneLayoutSaveTimer = null; savePaneLayout(); }, 100);
}
window.addEventListener('beforeunload', () => {
  if (paneLayoutSaveTimer) clearTimeout(paneLayoutSaveTimer);
  savePaneLayout();
});

// ─── Rendering ────────────────────────────────────────────────────────────────
function render() {
  schedulePaneLayoutSave();
  // #root を丸ごと作り直す（root.replaceChildren）ため、ホバー中に呼ばれると
  // xterm 側の要素が入れ替わり leave が発火せず、position: fixed のツールチップが
  // 残り続ける。closePane() / initApp() / window の blur と同じ対策（安藤・Claude Code
  // レビュー指摘・LOW）。
  hideTermLinkTooltip();
  const root = document.getElementById('root');
  // 描画途中のスタイル計算で閉状態が確定し、起動時にも開く遷移が走るのを防ぐ。
  root.classList.toggle('sidebar-open', sidebarOpen);
  const sidebar = ensureSidebar(root);
  const roomOpen = paneFocusMode?.room === true;
  // 会話だけの間は、場所を取らない空の枠を置く（空グリッドの案内は出さない）。
  const newContent = roomOpen && !tree.order.length ? Object.assign(document.createElement('div'), { className: 'grid', hidden: true }) : renderGrid(tree);
  // セットアップ状況のパネルがあるときだけ、グリッドの右（または上端の帯の下）に並べる。
  const mainNodes = setupPanel && !roomOpen ? setupPanel.layout(newContent) : [newContent];
  const roomColumn = ensureRoomColumn()?.element;
  const tail = roomColumn ? [roomColumn, internalBrowserSidebar] : [internalBrowserSidebar];
  // サイドバーと後ろの列は付けたままにし、間の子（グリッド・セットアップのパネル）だけを差し替える。
  // 付け直すと、フォーカス中のボタンが外れて読み上げが重なり、相談ルームは入力の変換とスクロールも失う。
  if (root.firstChild === sidebar && tail.every(node => node.parentNode === root)) {
    while (sidebar.nextSibling !== tail[0]) sidebar.nextSibling.remove();
    sidebar.after(...mainNodes);
  } else if (root.firstChild === sidebar) {
    while (sidebar.nextSibling) sidebar.nextSibling.remove();
    sidebar.after(...mainNodes, ...tail);
  } else {
    root.replaceChildren(sidebar, ...mainNodes, ...tail);
  }
  ensureAddonWidgetView();
  syncInternalBrowserLayout();

  // 格納ペインのコンパクト表示を作り直す（nav が root に付いた後に実行する）。
  renderPaneStash();
  // 現在のサイドバー幅を CSS 変数・aria へ反映（issue #89）。
  setSidebarWidth(getSidebarWidth());

  // Reattach terminal elements (moved, not recreated)
  // グリッド側（.pane）と格納側（.stash-item）のどちらのコンテナへも付け替える。
  getAllLeafIds(tree).forEach(paneId => {
    const t = terminals[paneId];
    if (!t) return;
    const container = root.querySelector(`.pane[data-id="${paneId}"] .term-container`)
      || root.querySelector(`.stash-item[data-id="${paneId}"] .term-container`);
    if (container) {
      container.appendChild(t.element);
      // Open xterm after element is in the DOM (required for correct sizing)
      if (!t.opened) {
        t.term.open(t.element);
        window.VKTerminalRenderPause.installSelectionPauseGuard(t.term)
        t.opened = true;
      }
    }
  });

  // しまってある常駐ペインの xterm は、置き場へ保持する。
  attachHiddenResidents();
  // 画面へ付いた高さで上限と読む位置を確定し、端末のfitより先に反映する。
  for (const band of residentHandoffBands.values()) if (band.element.isConnected) band.sync();
  residentSidebar?.sync();

  // Observe pane resizes
  observePanes();
}

// フラットなグリッドを描画する。全ペインは .grid の直接の子として並ぶ。
//   - 列数は gridColCount(n)（自動折返し）。
//   - colFr / rowFr があれば fr トラックに反映（手動リサイズ結果）。無ければ均等。
//   - 最終行がフルでない場合、最後のペインを残りの列に広げてスキマを埋める。
//   - 列間・行間にドラッグ用リサイズハンドルをオーバーレイする。
// グリッドが空（全ペイン格納中など）のときのプレースホルダ（issue #89）。
// 空セルだけで行き止まりにならないよう、復帰導線を明示する。
//   - 「新規ペインを追加」: ＋ と同じ生成経路（addPane）で新規ペインを作る。
//   - 「サイドバーを開いて戻す」: ドロワーを開き、格納ペインを戻せるようにする。
function renderEmptyGrid() {
  const wrap = document.createElement('div');
  wrap.className = 'grid grid-empty';

  const box = document.createElement('div');
  box.className = 'grid-empty-box';
  box.setAttribute('role', 'status');

  const title = document.createElement('div');
  title.className = 'grid-empty-title';
  const hasStashedPanes = Array.isArray(tree?.stashOrder) && tree.stashOrder.length > 0;
  title.textContent = holderPaneCreationWarning ? '新しいペインを作れません' : hasStashedPanes ? 'すべてのペインを格納中です' : '開いているペインはありません';

  const desc = document.createElement('div');
  desc.className = 'grid-empty-desc';
  desc.textContent = holderPaneCreationWarning ? `${holderPaneCreationWarning}アプリを終了してください。` : 'グリッドに表示するペインがありません。新規ペインを追加するか、サイドバーから格納したペインを戻してください。';

  const actions = document.createElement('div');
  actions.className = 'grid-empty-actions';

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'grid-empty-btn';
  addBtn.textContent = '新規ペインを追加';
  addBtn.setAttribute('aria-label', '新規ペインを追加');
  addBtn.addEventListener('click', () => {
    // 格納中のペインがあれば直近のものから引き継ぐ。0 枚なら初期設定を使う。
    const stashOrder = (tree && Array.isArray(tree.stashOrder)) ? tree.stashOrder : [];
    const fallbackPaneId = focusedPaneId || (stashOrder.length > 0 ? stashOrder[stashOrder.length - 1] : null);
    const options = withInheritedEngine({ noClaude: !newPaneAutoLaunchClaude }, fallbackPaneId);
    addPane(newPaneStartupDir || null, options);
  });

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'grid-empty-btn grid-empty-btn-secondary';
  openBtn.textContent = 'サイドバーを開いて戻す';
  openBtn.setAttribute('aria-label', 'サイドバーを開いて格納したペインを戻す');
  openBtn.addEventListener('click', () => { cancelLayoutTransition(); setSidebarOpen(true, { focusFirst: true }); });

  if (!holderPaneCreationWarning) actions.appendChild(addBtn);
  if (!holderPaneCreationWarning && hasStashedPanes) actions.appendChild(openBtn);
  box.appendChild(title);
  if (holderPaneCreationWarning || hasStashedPanes) box.appendChild(desc);
  box.appendChild(actions);
  wrap.appendChild(box);
  return wrap;
}

function renderGrid(t) {
  const order = (t && Array.isArray(t.order)) ? t.order : [];
  // グリッドが空のときは行き止まり回避のプレースホルダを返す（issue #89）。
  if (order.length === 0) return renderEmptyGrid();
  const { cols, rows } = gridDims(t);

  const grid = document.createElement('div');
  grid.className = 'grid';
  grid.style.gridTemplateColumns = (t.colFr && t.colFr.length === cols)
    ? t.colFr.map(f => `${f}fr`).join(' ')
    : `repeat(${cols}, 1fr)`;
  grid.style.gridTemplateRows = (t.rowFr && t.rowFr.length === rows)
    ? t.rowFr.map(f => `${f}fr`).join(' ')
    : `repeat(${rows}, 1fr)`;

  const lastRowCount = order.length % cols || cols;
  order.forEach((id, idx) => {
    const pane = renderLeaf({ type: 'leaf', id });
    // 最終行がフルでないとき、最後のペインを余った列ぶんだけ広げてスキマを埋める。
    if (idx === order.length - 1 && lastRowCount < cols) {
      pane.style.gridColumn = `span ${cols - lastRowCount + 1}`;
    }
    grid.appendChild(pane);
  });

  appendGridHandles(grid, t, cols, rows);
  return grid;
}

// 列間（縦線）・行間（横線）にリサイズハンドルを絶対配置で重ねる。
// 位置は fr トラックの累積比率（%）で計算する（gap ぶんの微小なズレはハンドル幅で吸収）。
function appendGridHandles(grid, t, cols, rows) {
  const colFr = (t.colFr && t.colFr.length === cols) ? t.colFr : Array(cols).fill(1);
  const rowFr = (t.rowFr && t.rowFr.length === rows) ? t.rowFr : Array(rows).fill(1);
  const colTotal = colFr.reduce((a, b) => a + b, 0);
  const rowTotal = rowFr.reduce((a, b) => a + b, 0);

  let acc = 0;
  for (let i = 0; i < cols - 1; i++) {
    acc += colFr[i];
    const h = document.createElement('div');
    h.className = 'grid-handle grid-handle-col';
    h.style.left = `${(acc / colTotal) * 100}%`;
    h.addEventListener('mousedown', e => startGridResize(e, grid, 'col', i, cols, rows));
    grid.appendChild(h);
  }
  let accR = 0;
  for (let j = 0; j < rows - 1; j++) {
    accR += rowFr[j];
    const h = document.createElement('div');
    h.className = 'grid-handle grid-handle-row';
    h.style.top = `${(accR / rowTotal) * 100}%`;
    h.addEventListener('mousedown', e => startGridResize(e, grid, 'row', j, cols, rows));
    grid.appendChild(h);
  }
}

// ─── Agent room: 状態の解決と描画（issue #58） ───────────────────────────────
// ルームに表示する各キャラの状態 { name: state } を決める。
//   1. HTTP API（POST /api/agentroom）由来の t.agentRoom が「新鮮」ならそれを最優先で採用。
//   2. API が未通知 / 古い場合は PTY 出力ベースのフォールバック（A 方式）:
//        - 司（メイン Claude）= ペイン status を写像（running→working / waiting→consulting / idle→idle）
//        - その他のサブエージェント = 直近の出力にその名前が出ていれば作業中とみなす（ベストエフォート）
//   3. API が一部の人だけ報告している場合、未報告の人はフォールバック値で補完する。
function resolveRoomAgents(t) {
  const now = Date.now();
  const fresh = !!(t && t.agentRoom
    && t.agentRoomUpdatedAt
    && (now - t.agentRoomUpdatedAt <= AGENTROOM_API_TTL_MS)
    && Object.keys(t.agentRoom).length > 0);

  const status = (t && t.displayStatus) || 'idle';
  const directorState = status === 'waiting' ? 'consulting'
    : status === 'running' ? 'working'
    : 'idle';
  // フォールバック時のみ直近出力をスキャンする（API 新鮮時は不要）。
  // サブエージェントの稼働判定は agentRoom.js の純粋関数に委譲（英語ハンドル基準・issue #60）。
  const recent = fresh ? '' : stripAnsiForDisplay((t && t.waitingLines) || '');
  const subStates = resolveAgentStatesFromOutput(recent);

  const out = {};
  for (const name of AGENT_ORDER) {
    if (name === '司') out[name] = directorState;
    else out[name] = subStates[name] || 'idle';
  }
  // API 報告分で上書き（未報告の人はフォールバック値のまま残る）。
  if (fresh) {
    for (const [name, state] of Object.entries(t.agentRoom)) {
      if (typeof state === 'string') out[name] = state;
    }
  }
  return out;
}

// 指定の .agent-room-body 要素にシーンを描画する（DOM 取得を伴わない純粋な描画）。
function renderRoomInto(bodyEl, t) {
  bodyEl.innerHTML = '';
  bodyEl.appendChild(buildScene(resolveRoomAgents(t)));
}

// ペインのエージェントルーム表示を最新状態へ更新する（DOM 探索あり）。
// status 変化（updatePaneStatus）や API 受信（terminal:agentroom）から呼ぶ。
function updateAgentRoom(paneId) {
  if (!agentRoomEnabled) return;
  const t = terminals[paneId];
  if (!t) return;
  const body = document.querySelector(`.pane[data-id="${paneId}"] .agent-room-body`);
  if (body) {
    renderRoomInto(body, t);
    t.agentRoomSig = JSON.stringify(resolveRoomAgents(t)); // 直近描画した状態を記録（差分判定用）
  }
}

// 定期再評価用（2000ms interval から呼ぶ）。
// API 失効（AGENTROOM_API_TTL_MS 超過）後、出力が止まったペインでも古い表示が残り続ける問題（issue #58）
// への対処。解決後の状態が前回描画と変わったときだけ再描画し、無駄な再描画を避ける。
function refreshAgentRoomIfChanged(paneId) {
  if (!agentRoomEnabled) return;
  const t = terminals[paneId];
  if (!t) return;
  const sig = JSON.stringify(resolveRoomAgents(t));
  if (sig === t.agentRoomSig) return; // 変化なし → 再描画しない
  updateAgentRoom(paneId);
}

// ペインヘッダーのアイコンボタン用 SVG（Lucide スプライト renderer/icons/ui.svg を参照。issue #618）。
// name は固定の symbol id のみを渡す（外部入力は入れない）。読み上げは親ボタンの aria-label に任せる。
function paneIconSvg(name) {
  return `<svg class="btn-icon" aria-hidden="true"><use href="icons/ui.svg#${name}"></use></svg>`;
}

function renderLeaf(node) {
  const t = terminals[node.id];
  const cwd = t?.cwd || '~';
  const waiting = isPaneDisplayWaiting(t);
  // 表示用ステータス（issue #23, #27）。idle 時は CSS の visibility:hidden で不可視のまま幅は保持。
  // ドットは CSS の .pane-status::before（currentColor）で描画するため、ラベルはテキストのみ。
  // ラベル / aria-label の対応は getStatusPresentation に集約（updatePaneStatus と共用）。
  const { label: statusLabel, ariaLabel: statusAriaLabel, visualStatus: status } = presentPaneStatus(t);
  const focused = node.id === focusedPaneId;
  // 画面側の node.id（pane-3 形式）ではなく、main.js の nextId で振られた termId（API・タスク管理と同じ番号）を表示する。
  const paneIdLabel = getPaneIdBadgeLabel(t?.termId);
  // apiTitle（API 由来）優先、無ければ taskTitle（OSC 由来）にフォールバック。
  const taskTitle = getDisplayTitle(t);
  // apiTitle 表示時かつ apiUrl があるときのみリンク化（OSC 由来時は URL を出さない）
  const taskUrl = getDisplayUrl(t);
  // PR ボタン用 URL（issue #44）。renderer 側でも http(s) 二段チェックを通す。
  const taskPrUrl = isSafeExternalUrl(t?.apiPrUrl) ? t.apiPrUrl : '';
  const taskPrMerged = !!t?.apiPrMerged;
  const taskWaitingMerge = !!t?.apiWaitingMerge;
  const closeLocked = isCloseLocked(t);
  const closeLabel = closeButtonLabel(closeLocked);
  const focusModeLabel = paneFocusMode ? '格納したペインを戻す' : 'このペインを広く表示';
  // 常駐ペインのヘッダーは、単独表示・格納・左右移動・閉じる・追加を出さず「しまう」だけを出す（issue #730）。
  const isResident = t?.resident === true;
  const residentName = isResident ? (residentSidebar?.definitionForTermId(t.termId)?.name || '') : '';
  const residentHideLabel = `${residentName || '常駐エージェント'}をしまう`;

  const el = document.createElement('div');
  el.className = 'pane'
    + (focused ? ' focused' : '')
    + (waiting ? ' waiting' : '');
  el.dataset.id = node.id;

  // タスクタイトル行（OSC 0/2 または POST /api/set-title で設定された文字列を表示）。
  // 空のときは .empty クラスで非表示にし、xterm の表示領域を圧迫しない。
  // apiUrl があるときは .has-link を付与し、内部を <a> 化する（renderTaskTitleContent）。
  // ペイン D&D の可否判定（issue #40 / #89）。判定式は canDragGridPane に集約。
  // 空タイトル時も D&D 可なら .empty を付けず、ハンドルとして掴める高さを確保する。
  const canDragPane = canDragGridPane() && !isResident;
  const taskTitleEl = document.createElement('div');
  // empty 判定はタイトル本文・ドラッグ可・PR ボタンのいずれもないとき。
  // PR ボタンだけでも表示するためにこの条件で扱う（issue #44）。
  const isEmpty = !taskTitle && !canDragPane && !taskPrUrl;
  taskTitleEl.className = 'pane-task-title'
    + (isEmpty ? ' empty' : '')
    + (taskUrl ? ' has-link' : '')
    + (taskPrUrl ? ' has-pr' : '');
  renderTaskTitleContent(taskTitleEl, taskTitle, taskUrl, taskPrUrl, taskPrMerged, taskWaitingMerge);
  // URL 有りのときは子 <a> 側の title 属性に集約するため、親には付けない（親子競合回避）。
  if (taskTitle && !taskUrl) taskTitleEl.title = taskTitle;
  if (canDragPane) {
    taskTitleEl.draggable = true;
    taskTitleEl.addEventListener('dragstart', e => {
      // 独自 MIME に paneId を載せる。これにより受け側はファイル D&D と分岐できる。
      try {
        e.dataTransfer.setData(PANE_DRAG_MIME, node.id);
      } catch (_e) { /* setData が失敗しても続行 */ }
      e.dataTransfer.effectAllowed = 'move';
      paneDragState = { srcId: node.id, lastTargetId: null, lastDir: null };
      document.body.classList.add('pane-dragging');
      el.classList.add('pane-drag-source');
    });
    taskTitleEl.addEventListener('dragend', () => {
      // 念のための後始末。drop ハンドラが先に動いていればここはすべて no-op になる。
      cleanupPaneDrag();
    });
  }
  el.appendChild(taskTitleEl);

  const header = document.createElement('div');
  header.className = 'pane-header';
  // ヘッダ最左は .pane-id-badge（issue #460。ラベルが空のときは hidden）。.pane-status はその右に常時挿入し、CSS の data-status="idle" を visibility:hidden で扱う。
  // role="status" + aria-live="polite" で SR にステータス変化を通知（aria-label は動的更新）。
  // 共通バッジ basis は .pane-badge（issue #27）、固有スタイルは .pane-status / .auto-input-badge。
  // 旧 .waiting-badge は role を .pane-status に一本化したため削除済（issue #23）。
  //
  // セキュリティ: テンプレートリテラル経由で innerHTML に挿入する外部由来の文字列は
  // escAttr / escText でエスケープする（issue #39）。
  //   - status / statusAriaLabel: 内部状態だが将来の外部入力統合を想定し防御的にエスケープ
  //   - cwd: OS ファイルシステム由来。ディレクトリ名に `"` や `<` を含めることは技術的に可能
  //   - statusLabel: getStatusPresentation() からの静的文字列だが、念のためエスケープ
  //   - paneIdLabel: termId（main.js の nextId 由来の番号）から作る。ステータスバッジの aria-live には含めず、独立した静的バッジにする（issue #460）
  header.innerHTML = `
    <span class="pane-badge pane-id-badge"${paneIdLabel ? ` title="${escAttr(paneIdLabel)}"` : ' hidden'}>${escText(paneIdLabel)}</span>
    <span class="pane-badge pane-status" title="${t?.backgroundWorkRunning ? BACKGROUND_WORK_REASON : ''}" data-status="${escAttr(status)}"${paneStatusRoleAttrs(isResident, statusAriaLabel)}${statusAriaLabel ? ` aria-label="${escAttr(statusAriaLabel)}"` : ''}>${escText(statusLabel)}</span>
    ${isResident ? `<span class="pane-badge resident-pane-name" title="${escAttr(residentName)}">${escText(residentName)}</span>` : ''}
    <span class="pane-cwd" title="${escAttr(cwd)}">${escText(cwd)}</span>
    <div class="pane-actions">
      <span class="pane-badge auto-input-badge" hidden></span>
      ${isResident ? `<button class="btn btn-resident-room">相談ルームで話す</button><button class="btn btn-resident-hide" title="${escAttr(residentHideLabel)}" aria-label="${escAttr(residentHideLabel)}">${paneIconSvg('minimize')}<span class="btn-resident-hide-label">しまう</span></button>` : paneFocusMode?.room ? `
      <button class="btn btn-resident-hide" title="作業ペインをしまって会話だけに戻る" aria-label="作業ペインをしまって会話だけに戻る">${paneIconSvg('minimize')}<span class="btn-resident-hide-label">しまう</span></button>
      <button class="btn btn-close${closeLocked ? ' is-locked' : ''}" title="${escAttr(closeLabel)}" aria-label="${escAttr(closeLabel)}"${closeLocked ? ' aria-disabled="true"' : ''}>${paneIconSvg('x')}</button>` : `
      <button class="btn btn-focus-mode" title="${focusModeLabel}" aria-label="${focusModeLabel}" aria-pressed="${paneFocusMode ? 'true' : 'false'}">${paneIconSvg(paneFocusMode ? 'minimize' : 'maximize')}</button>
      <button class="btn btn-stash" title="サイドバーに格納" aria-label="サイドバーに格納">${paneIconSvg('panel-left-close')}</button>
      <span class="pane-actions-sep" aria-hidden="true"></span>
      <button class="btn btn-move btn-move-left" title="左へ移動" aria-label="左へ移動">${paneIconSvg('chevron-left')}</button>
      <button class="btn btn-move btn-move-right" title="右へ移動" aria-label="右へ移動">${paneIconSvg('chevron-right')}</button>
      <button class="btn btn-split" title="ペインを追加" aria-label="ペインを追加">${paneIconSvg('plus')}</button>
      <button class="btn btn-close${closeLocked ? ' is-locked' : ''}" title="${escAttr(closeLabel)}" aria-label="${escAttr(closeLabel)}"${closeLocked ? ' aria-disabled="true"' : ''}>${paneIconSvg('x')}</button>`}
    </div>
  `;
  updatePaneWatchBadge(header, t?.termId);
  // ドラッグ中に複数ファイルのヒントを表示
  header.setAttribute('title', 'ファイルをドラッグ&ドロップでパスを入力（複数ファイル可）');

  const termContainer = document.createElement('div');
  termContainer.className = 'term-container';

  el.appendChild(header);
  el.appendChild(termContainer);
  if (isResident && t) updateResidentHandoffBand(el, t);

  // ─── エージェントルーム（issue #58） ───────────────────────────────────────
  // config.json の `agentroom: true` のときだけ、ペイン下部に開閉式の
  // 「エージェントルーム」を出す。開閉状態は t.agentRoomOpen で再 render をまたいで保持する。
  if (agentRoomEnabled) {
    const room = document.createElement('details');
    room.className = 'agent-room';
    if (t && t.agentRoomOpen) room.open = true;

    const summary = document.createElement('summary');
    summary.className = 'agent-room-summary';
    summary.innerHTML = '<span class="agent-room-icon" aria-hidden="true">🏠</span>'
      + '<span class="agent-room-title">エージェントルーム</span>';

    const body = document.createElement('div');
    body.className = 'agent-room-body';

    room.appendChild(summary);
    room.appendChild(body);

    room.addEventListener('toggle', () => {
      const cur = terminals[node.id];
      if (cur) cur.agentRoomOpen = room.open;
    });

    if (t) renderRoomInto(body, t);
    el.appendChild(room);
  }

  header.querySelector('.btn-resident-room')?.addEventListener('click', () => {
    const agent = residentSidebar?.definitionForTermId(t.termId);
    if (agent) { residentRoomCaller = agent.id; showResidentRoom(); residentRoomView.openAgent(agent); }
  });
  header.querySelector('.btn-resident-hide')?.addEventListener('click', e => {
    e.stopPropagation();
    hideResidentPane({ focus: 'auto', userInitiated: true });
  });
  header.querySelector('.btn-focus-mode')?.addEventListener('click', e => {
    e.stopPropagation();
    animateLayoutChange(() => togglePaneFocusMode(node.id), { direction: paneFocusMode ? 'exit' : 'enter' });
  });
  header.querySelector('.btn-stash')?.addEventListener('click', e => {
    e.stopPropagation();
    stashPane(node.id);
  });
  header.querySelector('.btn-move-left')?.addEventListener('click', e => {
    e.stopPropagation();
    movePane(node.id, 'left');
  });
  header.querySelector('.btn-move-right')?.addEventListener('click', e => {
    e.stopPropagation();
    movePane(node.id, 'right');
  });
  header.querySelector('.btn-split')?.addEventListener('click', e => {
    e.stopPropagation();
    // 操作元ペイン（この ＋ ボタンが属するペイン＝ node.id）の engine を新ペインへ
    // 引き継ぐ（issue #394）。Codex のペインから追加すれば Codex が、Claude Code の
    // ペインから追加すれば従来どおり Claude Code が起動する。
    const options = withInheritedEngine({ noClaude: !newPaneAutoLaunchClaude }, node.id);
    splitPane(node.id, 'h', newPaneStartupDir || null, options);
  });
  header.querySelector('.btn-close')?.addEventListener('click', e => {
    e.stopPropagation();
    if (isCloseLocked(terminals[node.id])) return;
    closePane(node.id);
  });
  el.addEventListener('mousedown', e => {
    // 「しまう」はペインを画面から外すため、押下で入力欄へ一度フォーカスを移さない（issue #743）。
    if (e.target.closest('.btn-resident-hide')) return;
    focusPane(node.id);
  });

  // ─── Drag & Drop: pane reordering (issue #40 → グリッド化で並べ替えに変更) ──
  // 別ペインのタスクタイトル行をドラッグして、このペインの左/上（前）・右/下（後）に
  // ドロップすると、グリッド内の並び順を入れ替える。同一ペインへのドロップは no-op。
  // ファイル D&D（パス挿入）とは独自 MIME（PANE_DRAG_MIME）で分岐する。
  el.addEventListener('dragover', e => {
    if (!e.dataTransfer.types.includes(PANE_DRAG_MIME)) return;
    if (!paneDragState) return;
    // 同一ペインへのドロップは無効化（インジケータも出さない）
    if (paneDragState.srcId === node.id) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'none';
      // 同一ペイン上ではオーバーレイを消しておく
      if (paneDragState.lastTargetId !== null) {
        removePaneDropIndicator();
        paneDragState.lastTargetId = null;
        paneDragState.lastDir = null;
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const dir = computePaneDropDir(el, e);
    // 中央デッドゾーン（dir=null）はカーソルを no-drop に。オーバーレイも消す。
    e.dataTransfer.dropEffect = dir ? 'move' : 'none';
    // 前フレームと同じ判定ならオーバーレイ更新スキップ（負荷低減）
    if (paneDragState.lastTargetId === node.id && paneDragState.lastDir === dir) return;
    paneDragState.lastTargetId = node.id;
    paneDragState.lastDir = dir;
    updatePaneDropIndicator(el, dir);
  });
  el.addEventListener('dragleave', e => {
    if (!paneDragState) return;
    if (!e.dataTransfer.types.includes(PANE_DRAG_MIME)) return;
    // ペイン要素の外（自要素内の子から親自身は relatedTarget が自要素になりうるので除外）
    if (!el.contains(e.relatedTarget)) {
      if (paneDragState.lastTargetId === node.id) {
        removePaneDropIndicator();
        paneDragState.lastTargetId = null;
        paneDragState.lastDir = null;
      }
    }
  });
  el.addEventListener('drop', e => {
    if (!e.dataTransfer.types.includes(PANE_DRAG_MIME)) return;
    if (!paneDragState) return;
    e.preventDefault();
    e.stopPropagation();
    const srcId = e.dataTransfer.getData(PANE_DRAG_MIME) || paneDragState.srcId;
    // 同一ペインは no-op
    if (!srcId || srcId === node.id) {
      cleanupPaneDrag();
      return;
    }
    const dir = computePaneDropDir(el, e);
    if (!dir) {
      // デッドゾーン（中央20%）は何もしない
      cleanupPaneDrag();
      return;
    }
    handlePaneDrop(srcId, node.id, dir);
    cleanupPaneDrag();
  });

  // ─── Drag & Drop: file path insertion ─────────────────────────────────────
  el.addEventListener('dragover', e => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    el.classList.add('drag-over');
  });

  el.addEventListener('dragleave', e => {
    // Only remove highlight when leaving the pane element itself
    if (!el.contains(e.relatedTarget)) {
      el.classList.remove('drag-over');
    }
  });

  el.addEventListener('drop', e => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    resetFileDragState();

    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;

    const paths = files
      .map(f => VKFiles.getPath(f))
      .filter(Boolean);

    // ドロップで通常ペインを選ぶのは利用者の操作（pointerdown / keydown を通らない）。復旧待ちの引き継ぎを取り消す。
    if (e.isTrusted) residentHandoff.noteDisplayChoice();
    focusPane(node.id);
    const t = terminals[node.id];
    if (t) insertDroppedPaths(node.id, t.termId, paths);

    // ドロップ完了フラッシュフィードバック
    el.classList.add('drop-flash');
    el.addEventListener('animationend', () => el.classList.remove('drop-flash'), { once: true });
  });

  return el;
}

// グリッドのトラックリサイズ開始。axis は 'col' | 'row'、index は境界のインデックス
// （index と index+1 のトラック間を動かす）。現在の fr 配列（無ければ均等）を基準に dragState を作る。
function startGridResize(e, grid, axis, index, cols, rows) {
  e.preventDefault();
  e.stopPropagation();
  cancelLayoutTransition();
  const rect = grid.getBoundingClientRect();
  const size = axis === 'col' ? rect.width : rect.height;
  const cur = axis === 'col'
    ? ((tree.colFr && tree.colFr.length === cols) ? tree.colFr.slice() : Array(cols).fill(1))
    : ((tree.rowFr && tree.rowFr.length === rows) ? tree.rowFr.slice() : Array(rows).fill(1));
  dragState = {
    grid,
    axis,
    index,
    size,
    startPos: axis === 'col' ? e.clientX : e.clientY,
    fr: cur,
    total: cur.reduce((a, b) => a + b, 0),
  };
  document.body.classList.add(axis === 'col' ? 'resizing-h' : 'resizing-v');
}

// ドラッグ中に同一軸のハンドル位置（累積 %）を追従させる。
function repositionGridHandles(grid, fr, axis) {
  const total = fr.reduce((a, b) => a + b, 0);
  const sel = axis === 'col' ? '.grid-handle-col' : '.grid-handle-row';
  const handles = grid.querySelectorAll(sel);
  let acc = 0;
  handles.forEach((h, i) => {
    acc += fr[i];
    const pct = `${(acc / total) * 100}%`;
    if (axis === 'col') h.style.left = pct;
    else h.style.top = pct;
  });
}

// ─── Global file drag handler: drag-ready state for all panes ────────────────
// ファイルをドラッグ開始したとき、全ペインに drag-ready クラスを付与してドロップ可能を示す
let _fileDragCount = 0;

function resetFileDragState() {
  _fileDragCount = 0;
  document.body.classList.remove('file-dragging');
  document.querySelectorAll('.pane').forEach(el => {
    el.classList.remove('drag-ready');
    el.classList.remove('drag-over');
  });
}

document.addEventListener('dragenter', e => {
  if (!e.dataTransfer.types.includes('Files')) return;
  _fileDragCount++;
  if (_fileDragCount === 1) {
    document.body.classList.add('file-dragging');
    document.querySelectorAll('.pane').forEach(el => el.classList.add('drag-ready'));
  }
});

document.addEventListener('dragleave', e => {
  if (!e.dataTransfer.types.includes('Files')) return;
  // relatedTarget が null のときウィンドウ外へ出た
  if (e.relatedTarget === null) {
    resetFileDragState();
  } else {
    _fileDragCount = Math.max(0, _fileDragCount - 1);
    if (_fileDragCount === 0) {
      resetFileDragState();
    }
  }
});

// ペイン外へのmiss-dropでBrowserWindowがファイルに遷移しないよう防止
document.addEventListener('dragover', e => {
  e.preventDefault();
  e.stopPropagation();
});

document.addEventListener('drop', e => {
  e.preventDefault();
  e.stopPropagation();
  resetFileDragState();
  // ペイン D&D が進行中のまま、ペイン外でドロップされた場合の保険（issue #40）。
  // ペイン側 drop ハンドラはバブリングを stopPropagation するため通常はここまで来ない。
  if (paneDragState) cleanupPaneDrag();
});

// ESC キャンセル / ウィンドウ外ドロップ / ブラウザによる中断時の保険（issue #40）。
// dragend は dragstart した element に届くが、render() で要素が差し替わるケース等を考慮して
// document レベルにも保険を仕掛けておく。
document.addEventListener('dragend', () => {
  if (paneDragState) cleanupPaneDrag();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!paneDragState) return;
  e.preventDefault();
  cleanupPaneDrag();
});

// ─── Global drag handler（グリッドのトラックリサイズ）─────────────────────────
document.addEventListener('mousemove', e => {
  if (!dragState) return;
  const { grid, axis, index, size, startPos, fr, total } = dragState;
  const currentPos = axis === 'col' ? e.clientX : e.clientY;
  const deltaFrac = ((currentPos - startPos) / size) * total;
  const pairSum = fr[index] + fr[index + 1];
  const minFr = total * 0.05;
  let a = fr[index] + deltaFrac;
  a = Math.max(minFr, Math.min(pairSum - minFr, a));
  const next = fr.slice();
  next[index] = a;
  next[index + 1] = pairSum - a;
  if (axis === 'col') {
    tree.colFr = next;
    grid.style.gridTemplateColumns = next.map(f => `${f}fr`).join(' ');
  } else {
    tree.rowFr = next;
    grid.style.gridTemplateRows = next.map(f => `${f}fr`).join(' ');
  }
  repositionGridHandles(grid, next, axis);
  debouncedFitAll();
});

document.addEventListener('mouseup', () => {
  if (!dragState) return;
  document.body.classList.remove('resizing-h', 'resizing-v');
  dragState = null;
  fitAll();
});

// ─── Global drag handler（サイドバー幅リサイズ, issue #89）─────────────────────
document.addEventListener('mousemove', e => {
  if (!sidebarResizeState) return;
  const dx = e.clientX - sidebarResizeState.startX;
  setSidebarWidth(sidebarResizeState.startWidth + dx);
  debouncedFitAll();
});

document.addEventListener('mouseup', () => {
  if (!sidebarResizeState) return;
  sidebarResizeState = null;
  document.body.classList.remove('resizing-sidebar');
  fitAll();
});

// ─── Resize observer ──────────────────────────────────────────────────────────
let _fitTimer = null;
function debouncedFitAll() {
  clearTimeout(_fitTimer);
  _fitTimer = setTimeout(fitAll, 30);
}

const resizeObserver = new ResizeObserver(debouncedFitAll);

// xterm の実際の描画領域は .term-container なので、.pane ではなく .term-container を監視する。
// .pane を監視すると、ペイン自体のサイズは変わらないのに内側の割り当てだけが変わるケース
// —— 例: エージェントルーム（<details>）の開閉で .agent-room-body が伸縮し、flex:1 の
// .term-container だけが縮む —— を拾えず、ターミナルが再フィットされない。その結果カーソル
// 行（Claude の入力欄）が可視領域外に押し出され、IME 合成中の textarea / composition-view も
// 旧サイズ基準の座標に取り残されて左上等の誤った位置に出てしまう。
// .term-container は .pane 内で flex:1 のため、ペインのリサイズでも必ず追従して変化する。
function observePanes() {
  resizeObserver.disconnect();
  document.querySelectorAll('.term-container').forEach(el => resizeObserver.observe(el));
}

window.addEventListener('resize', debouncedFitAll);
// ウィンドウ幅が縮んだときにサイドバー幅の上限（幅比）を超えないよう再クランプする（issue #89）。
window.addEventListener('resize', () => setSidebarWidth(getSidebarWidth()));
// ウィンドウがフォーカスを失うと、ホバー中のマウス位置を xterm 側が追跡し続けられず
// leave が発火しないケースがある（例: ホバーしたまま Cmd+Tab で他アプリへ切り替える）。
// position: fixed のツールチップが画面に残り続けるのを防ぐ（安藤レビュー指摘・LOW）。
window.addEventListener('blur', () => {
  hideTermLinkTooltip();
});

// ─── 設定パネル（汎用）────────────────────────────────────────────────────────
// main プロセス（settings:describe / settings:save）経由で、呼び出し側が env
// VK_TERMINALS_SETTINGS で指定した config ファイルをこの GUI から編集する。
// 歯車ボタンは設定モーダル（設定項目のみ）を開く。Claude の使用状況はサイドバー上部の
// 常時表示カードへ統合した。describe が使えない環境ではモーダル側で「設定項目なし」を表示する。
function setupSettingsPanel() {
  const btn = document.getElementById('settings-btn');
  if (!btn) return;
  btn.addEventListener('click', () => openSettingsModal());
}

// ─── 使用状況（issue #73）─────────────────────────────────────────────────────
// main の usage:get が返す統一構造:
//   - source: 'oauth'      … 公式 usage API。session / weekly = { percent, resetAtMs }
//   - source: 'transcript' … トランスクリプト集計（describeUsage の整形済み値）
// percent は百分率（17 = 17%）。トークン等の秘匿情報は main から一切渡らない。

const USAGE_POLL_INTERVAL_MS = 60000; // 使用量バッジ・サイドバーカード共通（main 側 60s TTL に相乗り）
const USAGE_SIDEBAR_TICK_INTERVAL_MS = 30000;
let lastUsageSnapshot = null;
let lastCodexUsageSnapshot = null;

// 公式% の閾値カラー（〜70% 青 / 70〜90% アンバー / 90%〜 赤）。
// フォールバックの自己ピーク比バーには適用しない（上限比ではないため）。
function usageLevelClass(percent) {
  if (!Number.isFinite(percent)) return '';
  if (percent >= 90) return 'level-crit';
  if (percent >= 70) return 'level-warn';
  return '';
}

/** 残り時間（ms）を「◯時間◯分後にリセット」形式にする。 */
function formatRemainingJa(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'まもなくリセット';
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return `${h}時間${m}分後にリセット`;
  if (m > 0) return `${m}分後にリセット`;
  return 'まもなくリセット';
}

/** リセット日時を「金 18:59 にリセット」形式（ローカル時刻）にする。 */
function formatResetDateTimeJa(ms) {
  const d = new Date(ms);
  const wd = ['日', '月', '火', '水', '木', '金', '土'][d.getDay()];
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${wd} ${hh}:${mm} にリセット`;
}

function setTextWithTitle(el, text) {
  if (el.textContent !== text) el.textContent = text;
  if (el.title !== text) el.title = text;
}

// 期限切れ（Codex のみ・issue #399）区分の案内文。値・進捗バー・リセット行を差し替える。
const USAGE_EXPIRED_VALUE_TEXT = '未確認';
const USAGE_EXPIRED_RESET_TEXT = '次に使うと最新の状態に更新されます';
const USAGE_EXPIRED_VALUETEXT = '未確認（リセット時刻を過ぎたため確認できていません）';

// 公式データ 1 区分（セッション / 週間）のセクションを組み立てる。
//   resetMode: 'remaining' … 「◯時間◯分後にリセット」。data-reset-at を付け、
//              サイドバーの低頻度ティッカーがポーリングを待たず再計算する。
//   resetMode: 'datetime'  … 「金 18:59 にリセット」（週間制限向け・静的表示）。
//   entry.expired === true … Codex でリセット時刻を過ぎても再取得で確認できない区分。
//              「〇% 使用済み」は出さず、バーは幅 0%・ニュートラル色（level-unknown）にし、
//              リセット行は案内文に置き換える。Claude 側は expired を持たないため無関係。
function buildOauthUsageSection(title, entry, resetMode, options = {}) {
  const sec = document.createElement('div');
  sec.className = 'usage-section';

  const head = document.createElement('div');
  head.className = 'usage-section-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'usage-section-title';
  titleEl.textContent = options.titleLabel || title;
  if (options.titleLabel && options.titleLabel !== title) {
    titleEl.title = title;
    titleEl.setAttribute('aria-label', title);
  }
  const valueEl = document.createElement('span');
  valueEl.className = 'usage-value';
  head.appendChild(titleEl);
  head.appendChild(valueEl);
  sec.appendChild(head);

  const track = document.createElement('div');
  track.className = 'usage-bar-track';
  // SR 向けにバーを progressbar として公開する（数値ラベル併記に加えた a11y 対応）。
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', title);
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  const fill = document.createElement('div');
  track.appendChild(fill);
  sec.appendChild(track);

  const reset = document.createElement('div');
  reset.className = 'usage-reset';

  if (entry.expired === true) {
    setTextWithTitle(valueEl, USAGE_EXPIRED_VALUE_TEXT);
    fill.className = 'usage-bar-fill level-unknown';
    fill.style.width = '0%';
    // aria-valuenow は付けず、状態を aria-valuetext で読み上げる（数値が読めないことを明示）。
    track.setAttribute('aria-valuetext', USAGE_EXPIRED_VALUETEXT);
    setTextWithTitle(reset, USAGE_EXPIRED_RESET_TEXT);
    sec.appendChild(reset);
    return sec;
  }

  valueEl.textContent = Number.isFinite(entry.percent) ? `${Math.round(entry.percent)}% 使用済み` : '—';
  const width = Number.isFinite(entry.percent) ? Math.min(100, Math.max(0, entry.percent)) : 0;
  track.setAttribute('aria-valuenow', String(Math.round(width)));
  fill.className = `usage-bar-fill ${usageLevelClass(entry.percent)}`.trim();
  fill.style.width = `${width}%`;

  if (Number.isFinite(entry.resetAtMs)) {
    if (resetMode === 'remaining') {
      reset.dataset.resetAt = String(entry.resetAtMs);
      setTextWithTitle(reset, formatRemainingJa(entry.resetAtMs - Date.now()));
    } else {
      setTextWithTitle(reset, formatResetDateTimeJa(entry.resetAtMs));
    }
  }
  sec.appendChild(reset);
  return sec;
}

// フォールバック（source: 'transcript'）のセクション。「現在の5時間ブロック」のみ表示し、
// 週間セクションは出さない（データが無いものを 0% バーで見せない）。
// ラベルは既存の「ピーク比」語彙（peakLabel）を維持し「使用済み」とは書かない
// （上限比ではなく自己ピーク比のため）。バーは単色青・閾値カラーなし。
function buildTranscriptUsageSection(u) {
  const sec = document.createElement('div');
  sec.className = 'usage-section';

  const head = document.createElement('div');
  head.className = 'usage-section-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'usage-section-title';
  titleEl.textContent = '現在の5時間ブロック';
  const valueEl = document.createElement('span');
  valueEl.className = 'usage-value';
  valueEl.textContent = u.percentText
    ? `${u.tokensText} トークン · ${u.peakLabel || 'ピーク比'}${u.percentText}`
    : `${u.tokensText} トークン`;
  head.appendChild(titleEl);
  head.appendChild(valueEl);
  sec.appendChild(head);

  // 自己ピーク比バー（utilization が無いときはバー行ごと出さない）
  if (typeof u.utilization === 'number' && Number.isFinite(u.utilization)) {
    const width = Math.min(100, Math.max(0, u.utilization * 100));
    const track = document.createElement('div');
    track.className = 'usage-bar-track';
    // SR 向け progressbar。ラベルは「使用済み」ではなく既存の「ピーク比」語彙を使う。
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', u.peakLabel || 'ピーク比');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(Math.round(width)));
    const fill = document.createElement('div');
    fill.className = 'usage-bar-fill'; // 単色青（閾値カラーなし・誤解防止）
    fill.style.width = `${width}%`;
    track.appendChild(fill);
    sec.appendChild(track);
  }

  const reset = document.createElement('div');
  reset.className = 'usage-reset';
  setTextWithTitle(reset, `リセット ${u.resetText}（残り${u.remainingText}）`);
  sec.appendChild(reset);

  if (u.peakNote) {
    const note = document.createElement('div');
    note.className = 'usage-note';
    setTextWithTitle(note, u.peakNote);
    sec.appendChild(note);
  }
  return sec;
}

// 使用状況ビュー全体を描画する（読み取り専用）。
function renderUsageView(container, usage, options = {}) {
  // 同じ使用状況の再取得で live region 全体を読み直させない。
  const next = document.createElement('div');
  populateUsageView(next, usage, options);
  if (container.innerHTML !== next.innerHTML) container.replaceChildren(...next.childNodes);
}

function populateUsageView(container, usage, options = {}) {
  container.innerHTML = '';
  if (!usage) {
    const p = document.createElement('p');
    p.className = 'usage-empty';
    p.textContent = '使用状況データを取得できません。Claude Code に未ログイン・オフラインの場合や、設定「トークン使用量を表示」が無効の場合はここには何も表示されません。';
    container.appendChild(p);
    return;
  }
  if (usage.source === 'oauth') {
    // スクリーンリーダーが「直近取得値（古い可能性あり）」の前置きを数値より先に
    // 読み上げられるよう、stale 注記はブロック先頭に置く（a11y 改善）。
    if (usage.stale === true) {
      const note = document.createElement('div');
      note.className = 'usage-note';
      setTextWithTitle(note, '直近に取得した値を表示しています（最新の取得に一時的に失敗しました）');
      container.appendChild(note);
    }
    if (usage.session) {
      container.appendChild(buildOauthUsageSection('現在のセッション', usage.session, 'remaining', {
        titleLabel: options.compact ? 'セッション' : '',
      }));
    }
    if (usage.weekly) {
      container.appendChild(buildOauthUsageSection('週間制限（すべてのモデル）', usage.weekly, 'datetime', {
        titleLabel: options.compact ? '週間' : '',
      }));
    }
    return;
  }
  // フォールバック（トランスクリプト集計）
  container.appendChild(buildTranscriptUsageSection(usage));
}

function buildCodexTokenUsageSection(tokens) {
  const sec = document.createElement('div');
  sec.className = 'usage-section';

  const head = document.createElement('div');
  head.className = 'usage-section-head';
  const titleEl = document.createElement('span');
  titleEl.className = 'usage-section-title';
  titleEl.textContent = 'トークン数';
  const valueEl = document.createElement('span');
  valueEl.className = 'usage-value';
  const today = tokens && tokens.todayText ? tokens.todayText : '0';
  setTextWithTitle(valueEl, `今日 ${today}`);
  head.appendChild(titleEl);
  head.appendChild(valueEl);
  sec.appendChild(head);

  const weekly = document.createElement('div');
  weekly.className = 'usage-reset';
  const weeklyText = tokens && tokens.weeklyText ? tokens.weeklyText : '0';
  setTextWithTitle(weekly, `今週 ${weeklyText} トークン`);
  sec.appendChild(weekly);
  return sec;
}

function renderCodexUsageView(container, usage, options = {}) {
  // 同じ使用状況の再取得で live region 全体を読み直させない。
  const next = document.createElement('div');
  populateCodexUsageView(next, usage, options);
  if (container.innerHTML !== next.innerHTML) container.replaceChildren(...next.childNodes);
}

function populateCodexUsageView(container, usage, options = {}) {
  container.innerHTML = '';
  if (!usage) {
    return;
  }
  let rendered = false;

  if (usage.stale === true) {
    const note = document.createElement('div');
    note.className = 'usage-note';
    setTextWithTitle(note, '直近に取得した値を表示しています（最新の取得に一時的に失敗しました）');
    container.appendChild(note);
    rendered = true;
  }
  if (usage.session) {
    container.appendChild(buildOauthUsageSection('現在のセッション', usage.session, 'remaining', {
      titleLabel: options.compact ? 'セッション' : '',
    }));
    rendered = true;
  }
  if (usage.weekly) {
    container.appendChild(buildOauthUsageSection('週間制限', usage.weekly, 'datetime', {
      titleLabel: options.compact ? '週間' : '',
    }));
    rendered = true;
  }
  if (usage.tokens) {
    container.appendChild(buildCodexTokenUsageSection(usage.tokens));
    rendered = true;
  }
  if (!rendered) {
    const p = document.createElement('p');
    p.className = 'usage-empty';
    p.textContent = '使用状況データを取得できません。';
    container.appendChild(p);
  }
}

function renderSidebarUsage(usage) {
  lastUsageSnapshot = usage || null;
  const section = document.getElementById('sidebar-usage');
  if (!section) return;
  const body = section.querySelector('.sidebar-usage-body');
  if (!body) return;

  if (!usage) {
    section.hidden = true;
    if (body.childNodes.length) body.replaceChildren();
    return;
  }

  renderUsageView(body, usage, { compact: true });
  section.hidden = false;
}

function renderSidebarCodexUsage(usage) {
  lastCodexUsageSnapshot = usage || null;
  const section = document.getElementById('sidebar-codex-usage');
  if (!section) return;
  const body = section.querySelector('.sidebar-usage-body');
  if (!body) return;

  if (!usage || usage.empty === true) {
    section.hidden = true;
    if (body.childNodes.length) body.replaceChildren();
    return;
  }

  renderCodexUsageView(body, usage, { compact: true });
  section.hidden = false;
}

function tickSidebarUsageReset() {
  document.querySelectorAll('.sidebar-usage [data-reset-at]').forEach((el) => {
    const at = Number(el.dataset.resetAt);
    if (Number.isFinite(at)) setTextWithTitle(el, formatRemainingJa(at - Date.now()));
  });
}

// 表示中区分（Claude / Codex 共通）のリセット時刻を過ぎたら、60 秒ポーリングを
// 待たずに再取得する（issue #399）。同じ resetAtMs に対しては 1 回だけ再取得する
// （連打防止。usageResetHandledAtMs に「最後に再取得のきっかけにした resetAtMs」を
// 区分ごとに記録し、同じ値の間は再トリガーしない。新しい値が来れば別の resetAtMs に
// なるので次のリセットも検知できる）。週間区分は静的表示（datetime）で data-reset-at を
// 持たないため、DOM ではなく直近スナップショット（lastUsageSnapshot / lastCodexUsageSnapshot）
// を参照して判定する。
const usageResetHandledAtMs = {
  oauth: { session: null, weekly: null },
  codex: { session: null, weekly: null },
};

function usageResetNeedsRefetch(kind, category, entry, nowMs) {
  if (!entry || !Number.isFinite(entry.resetAtMs) || entry.resetAtMs > nowMs) return false;
  return usageResetHandledAtMs[kind][category] !== entry.resetAtMs;
}

function checkUsageResetAndRefetch() {
  const now = Date.now();
  const oauth = lastUsageSnapshot && lastUsageSnapshot.source === 'oauth' ? lastUsageSnapshot : null;
  const codex = lastCodexUsageSnapshot;
  const targets = [
    ['oauth', 'session', oauth && oauth.session],
    ['oauth', 'weekly', oauth && oauth.weekly],
    ['codex', 'session', codex && codex.session],
    ['codex', 'weekly', codex && codex.weekly],
  ];
  let needsRefetch = false;
  for (const [kind, category, entry] of targets) {
    if (usageResetNeedsRefetch(kind, category, entry, now)) {
      usageResetHandledAtMs[kind][category] = entry.resetAtMs;
      needsRefetch = true;
    }
  }
  if (needsRefetch) refreshUsageAndBadge();
}

// ☰ メニューボタンの警告ドットバッジ（issue #73）。
// 公式の使用率（セッション・週間のいずれか）が 80% を超えたときだけドットを重ねる
// （80〜90%: アンバー / 90%〜: 赤）。フォールバック（自己ピーク比）は上限比ではないため
// バッジ対象にしない。ポーリングは 60 秒間隔で main 側 60s TTL キャッシュに相乗りする。
// 色のみの表現にしないよう、警告レベルに応じて title / aria-label も切り替える（a11y）。
const USAGE_ALERT_LABELS = {
  '':     '',
  'warn': '使用量: 警告（80%超）',
  'crit': '使用量: 危険（90%超）',
};

// 直近の使用率警告レベル（'' / 'warn' / 'crit'）。
let usageAlertLevel = '';

// 使用率の警告ドットをメニューボタン（常時表示）に反映する。
// サイドバー閉時でも警告に気付けるようにし、開いているときは使用量カードのバー色で示す。
function applyUsageBadge() {
  const level = usageAlertLevel;
  const menuBtn = document.getElementById('menu-btn');
  const targets = [];
  if (menuBtn) targets.push(menuBtn);
  for (const el of targets) {
    el.classList.toggle('usage-alert-warn', level === 'warn');
    el.classList.toggle('usage-alert-crit', level === 'crit');
  }
  if (menuBtn) {
    const extra = USAGE_ALERT_LABELS[level];
    const label = extra ? `メニュー（${extra}）` : 'メニュー';
    menuBtn.title = label;
    menuBtn.setAttribute('aria-label', label);
  }
}

function usageAlertMaxPercent(...snapshots) {
  const pcts = [];
  for (const usage of snapshots) {
    if (!usage) continue;
    for (const entry of [usage.session, usage.weekly]) {
      // 期限切れ（Codex の「未確認」区分・issue #399）の percent は実態と無関係な
      // 古い値なので、警告バッジの判定材料に使わない。
      if (entry && entry.expired !== true && Number.isFinite(entry.percent)) pcts.push(entry.percent);
    }
  }
  return pcts.length ? Math.max(...pcts) : null;
}

// 使用状況を取得し、サイドバーカードとメニューの警告バッジへ反映する。
// 60 秒ポーリングと、リセット時刻検知時の即時再取得（checkUsageResetAndRefetch）の
// どちらからも呼ばれる共通処理（issue #399）。
async function refreshUsageAndBadge() {
  let level = '';
  let usage = null;
  let codexUsage = null;
  try {
    [usage, codexUsage] = await Promise.all([
      VKIpc.invoke('usage:get'),
      VKIpc.invoke('codex-usage:get'),
    ]);
    const max = usageAlertMaxPercent(
      usage && usage.source === 'oauth' ? usage : null,
      codexUsage,
    );
    if (max !== null && max > 80) level = max >= 90 ? 'crit' : 'warn';
  } catch (_e) {
    level = ''; // 取得失敗時はバッジを消す（古い警告を残さない）
  }
  renderSidebarUsage(usage);
  renderSidebarCodexUsage(codexUsage);
  usageAlertLevel = level;
  applyUsageBadge();
}

function setupUsageBadge() {
  refreshUsageAndBadge();
  setInterval(refreshUsageAndBadge, USAGE_POLL_INTERVAL_MS);
  refreshRestartRequired();
  VKIpc.on('app:config-reflection-updated', updateConfigReflection);
  refreshConfigReflection();
  setInterval(async () => { await refreshRestartRequired(); flushConfigReflectionNotification(); }, 5000);
  setInterval(() => {
    tickSidebarUsageReset();
    checkUsageResetAndRefetch();
  }, USAGE_SIDEBAR_TICK_INTERVAL_MS);
}

// apiHost の入力値から、その場で出す認証関連の案内を判定する（issue #313）。
// 保存・再起動を待たずにその場で気づけるようにするための即時フィードバック。
// null を返した場合は案内なし（ループバックアドレス・'localhost'・未入力）。
// isLoopbackDisplayValue は utils/apiAuth.js（shouldRequireAuth）が実際の認証要否を
// 決めるのに使う isLoopbackHost をベースに、画面の即時案内だけ 'localhost' も
// loopback 扱いに広げたもの（PR #315 レビュー対応）。'127.0.0.1' の完全一致だけで
// 判定すると、::1 や ::ffff:127.0.0.1 のように実際には認証不要な値に対しても
// 「認証が必須になります」と誤って案内してしまう。'localhost' も同様で、
// 127.0.0.1 より自然に入力されやすいぶん、誤案内を見た利用者が「もう保護されて
// いる」と誤認したまま tailscale serve 公開時に apiRequireAuthAlways を有効化し
// 忘れる実害につながるため、案内側だけは isLoopbackHost より広く判定する
// （安藤のセキュリティレビュー指摘）。
function getApiHostAuthNotice(rawValue) {
  const value = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!value || isLoopbackDisplayValue(value)) return null;
  if (value === '0.0.0.0') {
    return {
      tone: 'warning',
      text: '0.0.0.0 を指定すると LAN 上の誰からでも接続できるうえ、通信が暗号化されないためアクセストークンが平文で流れます。推奨しません（Tailscale の利用をご検討ください）。',
    };
  }
  return {
    tone: 'info',
    text: '127.0.0.1 以外を指定すると、保存して再起動した後はアクセストークンによる認証が必須になります。初回登録用の URL は「モバイルから確認」タブで確認できます。',
  };
}

// 1 フィールド分の入力 HTML を組み立てる。
// id は描画順で採番したユニークな値を呼び出し側から受け取る（キーから id を導出すると
// "a.b" と "a_b" のような別キーがサニタイズ後に衝突しうるため、キー由来にしない）。
function renderSettingsField(f, value, id) {
  const labelText = String(f.label || f.key || '');
  const hasHelp = typeof f.help === 'string' && f.help.trim() !== '';
  const label = escText(labelText);
  // help は初期状態では閉じ、ラベル横のボタンから必要なときだけ開けるようにする。
  // ラベル自体は help が無い行では従来どおり裸で置き、不要な DOM 変更を避ける。
  const help = hasHelp
    ? `<span class="settings-help" id="${escAttr(id + '-help')}" hidden>${escText(f.help)}</span>`
    : '';
  const helpToggle = hasHelp
    ? `<button type="button" class="settings-help-toggle" id="${escAttr(id + '-help-toggle')}" aria-expanded="false" aria-controls="${escAttr(id + '-help')}" aria-label="${escAttr(labelText + 'の説明')}">?</button>`
    : '';
  // requiredWhen 付きの項目は、条件の成否で必須かどうかが切り替わる。部品は常に描画しておき、
  // 表示・属性の出し分けは applyFieldState（syncRequiredState）に任せる。
  const isRequired = f.required === true && f.type !== 'boolean';
  const isConditionallyRequired = !isRequired && f.requiredWhen !== undefined && f.type !== 'boolean';
  const hasRequiredParts = isRequired || isConditionallyRequired;
  const requiredBadge = hasRequiredParts
    ? `<span class="settings-required-badge"${isRequired ? '' : ' hidden'}>必須</span>`
    : '';
  const requiredAttributes = isRequired ? ' aria-required="true"' : '';
  const requiredNotice = hasRequiredParts
    ? `<span class="settings-required-notice" id="${escAttr(id + '-required')}" role="status"${isRequired ? '' : ' hidden'}>未設定です。必須の項目のため、設定してください。</span>`
    : '';
  const labelHtml = `<label class="settings-label" for="${escAttr(id)}">${label}</label>`;
  const labelRow = (hasHelp || hasRequiredParts)
    ? `<div class="settings-label-row">${labelHtml}${requiredBadge}${helpToggle}</div>`
    : labelHtml;
  // disabledReason は無効状態でだけ表示するが、状態切替のたびに生成・破棄せず DOM に常駐させる。
  // applyFieldState が hidden と aria-describedby を同期し、入力欄から理由を読み上げられるようにする。
  const disabledReason = typeof f.disabledReason === 'string' && f.disabledReason.trim()
    ? `<span class="settings-disabled-reason" id="${escAttr(id + '-disabled-reason')}" role="status" hidden>${escText(f.disabledReason)}</span>`
    : '';

  if (f.type === 'boolean') {
    const checkLabel = `<label class="settings-check">
        <input type="checkbox" id="${id}" ${value ? 'checked' : ''}>
        <span class="settings-label">${label}</span>
      </label>`;
    const checkLabelRow = hasHelp
      ? `<div class="settings-label-row">${checkLabel}${helpToggle}</div>`
      : checkLabel;
    return `<div class="settings-row settings-row-check">
      ${checkLabelRow}${help}${disabledReason}
    </div>`;
  }

  // 単行入力が改行を削って不正な URL を有効に見せないよう、空白で残す。
  const displayValue = f.type === 'http-url'
    ? String(value ?? '').replace(/[\r\n]+/g, ' ')
    : comboDisplayValue(f, value);
  const strVal = value === null || value === undefined
    ? ''
    : (f.type === 'json'
        ? escAttr(JSON.stringify(value, null, 2))
        : escAttr(displayValue));

  if (f.type === 'json') {
    // textarea の中身は要素内容なので escText 側でよいが、値は文字列前提なので escAttr で統一。
    const body = value === null || value === undefined ? '' : escText(JSON.stringify(value, null, 2));
    return `<div class="settings-row">
      ${labelRow}
      <textarea id="${id}" rows="4" spellcheck="false"${requiredAttributes}>${body}</textarea>${requiredNotice}${help}${disabledReason}
    </div>`;
  }

  if (f.type === 'lines') {
    // 判定は renderer/settingsLinesField.js の linesFieldDisplayText を参照（issue #339）。
    const body = escText(linesFieldDisplayText(value));
    return `<div class="settings-row">
      ${labelRow}
      <textarea id="${id}" rows="4" spellcheck="false"${requiredAttributes}>${body}</textarea>${requiredNotice}${help}${disabledReason}
    </div>`;
  }

  if (f.type === 'password') {
    return `<div class="settings-row">
      ${labelRow}
      <div class="settings-pwd">
        <input type="password" id="${id}" value="${strVal}" autocomplete="off" spellcheck="false"${requiredAttributes}>
        <button type="button" class="settings-reveal" data-target="${id}" title="表示切替">👁</button>
      </div>${requiredNotice}${help}${disabledReason}
    </div>`;
  }

  if (f.type === 'select') {
    // 許可された値だけを選べる制約付きピッカー。f.options は {value,label} の配列。
    const cur = value === null || value === undefined ? '' : String(value);
    const opts = (Array.isArray(f.options) ? f.options : [])
      .map((o) => {
        const ov = escAttr(String(o.value ?? ''));
        const ol = escText(String(o.label ?? o.value ?? ''));
        const sel = String(o.value ?? '') === cur ? ' selected' : '';
        return `<option value="${ov}"${sel}>${ol}</option>`;
      })
      .join('');
    return `<div class="settings-row">
      ${labelRow}
      <select id="${id}"${requiredAttributes}>${opts}</select>${requiredNotice}${help}${disabledReason}
    </div>`;
  }

  const inputType = f.type === 'number' ? 'number' : 'text';
  const ph = f.placeholder ? ` placeholder="${escAttr(f.placeholder)}"` : '';
  const comboListId = f.type === 'combo' ? `${id}-options` : '';
  const comboListAttr = comboListId ? ` list="${escAttr(comboListId)}"` : '';
  const comboOptionsHtml = comboListId
    ? `<datalist id="${escAttr(comboListId)}">${comboOptions(f).map((o) => {
        const optionDisplayValue = escAttr(comboDisplayValue(f, o.value));
        return `<option value="${optionDisplayValue}"></option>`;
      }).join('')}</datalist>`
    : '';
  // 検証のエラー行と aria 関連付け。help は開いた間だけイベント側で加える。
  const errorId = escAttr(id + '-error');
  // apiHost だけ、保存・再起動を待たずその場で認証要否の案内を出すための空の通知欄を
  // 併設する（issue #313）。中身は buildSettingsModal 側で入力イベントに応じて書き換える。
  const inlineNoticeId = escAttr(id + '-notice');
  const inlineNoticeHtml = f.key === 'apiHost'
    ? `<p class="settings-inline-notice" id="${inlineNoticeId}" role="status" aria-live="polite" hidden></p>`
    : '';
  const describedBy = escAttr(`${id}-error${f.key === 'apiHost' ? ` ${id}-notice` : ''}`);
  return `<div class="settings-row">
    ${labelRow}
    <input type="${inputType}" id="${id}" value="${strVal}"${ph}${comboListAttr} spellcheck="false" aria-describedby="${describedBy}"${requiredAttributes}>
    ${comboOptionsHtml}
    <span class="settings-error" id="${errorId}" role="alert"></span>
    ${requiredNotice}
    ${help}
    ${inlineNoticeHtml}
    ${disabledReason}
  </div>`;
}

// コピーボタンの aria-label。可視ラベル「コピー」を先頭に含めるため WCAG 2.5.3
// （Label in Name）を満たし、同じタブに複数のコードブロックが並んでも
// 「どのコマンドをコピーするボタンか」が読み上げで区別できる。
// 改行は空白に畳み、長いコマンドは 60 文字で切って読み上げが延々続かないようにする。
const SETTINGS_COPY_LABEL_MAX = 60;
function settingsCopyButtonLabel(text) {
  const oneLine = String(text).replace(/\s+/g, ' ').trim();
  // 切り詰めはコードポイント単位で行う。slice は UTF-16 コードユニット単位なので、
  // 境界が絵文字などサロゲートペアの途中に来ると孤立サロゲートが残り読み上げが化ける。
  const chars = Array.from(oneLine);
  const clipped = chars.length > SETTINGS_COPY_LABEL_MAX
    ? `${chars.slice(0, SETTINGS_COPY_LABEL_MAX).join('')}…`
    : oneLine;
  return `コピー: ${clipped}`;
}

function renderSettingsCopyableCode(text, copy) {
  const pre = `<pre class="settings-content-code"><code>${escText(text)}</code></pre>`;
  if (!copy) return pre;
  return `<div class="settings-content-codeblock">
    ${pre}
    <div class="settings-content-code-actions">
      <span class="settings-content-copy-status" role="status"></span>
      <button type="button" class="settings-content-copy" aria-label="${escAttr(settingsCopyButtonLabel(text))}">コピー</button>
    </div>
  </div>`;
}

function renderApiServerStatusBody(presentation, apiHostTabIndex) {
  const addressHtml = presentation.address
    ? renderSettingsCopyableCode(presentation.address, presentation.copy)
    : '';
  const apiHostLinkHtml = presentation.showApiHostLink && Number.isInteger(apiHostTabIndex)
    ? `<button type="button" class="settings-content-tablink" data-tab-link-index="${escAttr(String(apiHostTabIndex))}" data-tab-link-field="apiHost">API ホストの設定へ移動</button>`
    : '';
  return `<span class="settings-content-status-label">${escText(presentation.label)}</span>
    ${addressHtml}
    <p class="settings-content-status-text">${escText(presentation.message)}</p>
    ${apiHostLinkHtml}`;
}

function renderApiServerStatus(status, apiHostTabIndex) {
  const presentation = getApiServerStatusPresentation(status);
  const busyAttr = status && status.phase === 'pending' ? ' aria-busy="true"' : '';
  return `<section class="settings-content-status" data-status-source="apiServer" data-tone="${escAttr(presentation.tone)}">
    <h3 class="settings-content-heading">現在の待ち受けアドレス</h3>
    <div class="settings-content-status-body" role="status"${busyAttr}>
      ${renderApiServerStatusBody(presentation, apiHostTabIndex)}
    </div>
  </section>`;
}

// 初回登録用 URL（issue #313）の表示・コピーと、アクセストークンの再発行をまとめた
// 自己完結パネル。URL は秘密情報（トークンを含む）のため、この静的な HTML には埋め込まず
// マスク（伏せ字）だけを出しておき、実値は「表示」「コピー」ボタンを押した時にだけ
// IPC（settings:api-token-info）で都度取得する（buildSettingsModal 側で配線）。
//
// トークン本体の表示・コピーはこのパネルには置かない。設定パネル内にトークンだけを
// 入力する箇所は無く、利用者がここで必要とするのは初回登録用 URL だけのため
// （手で curl を叩く場合は ~/.vk-terminals/config.json の apiToken を直接参照する）。
const API_TOKEN_MASK_PLACEHOLDER = '•'.repeat(64);
function renderApiTokenPanel(persisted) {
  // ボタンは既存の .settings-content-copy / .settings-content-tablink と見た目を
  // 揃えつつ、専用クラス（settings-content-apitoken-btn）にする。同じクラス名を共有すると
  // 既存のイベント委譲（コピー・タブ移動）がこのボタンにも反応してしまうため
  // （どちらも無害な no-op に倒れるが、意図が分かりにくく事故の元になる）。
  // 「コピー」ボタンはラベルだけでは何をコピーするか分からないため、aria-label で
  // 対象を補う（renderSettingsCopyableCode と同じ作法）。
  //
  // persisted が false の場合、トークンの永続化に失敗しており次回起動で変わる旨を
  // 警告する（main.js の settings:describe が返す apiTokenPersisted を反映）。
  const persistWarningHtml = persisted === false
    ? `<div class="settings-content-callout" data-tone="warning" role="alert">
        <span class="settings-content-callout-label">注意</span>
        <p class="settings-content-callout-text">このトークンは設定ファイルへの保存に失敗しており、メモリ上だけで動作しています。次回の起動でトークンが変わり、登録済みのスマートフォンは再登録が必要になります。ディスク容量や書き込み権限をご確認ください。</p>
      </div>`
    : '';
  return `<section class="settings-content-apitoken" data-apitoken-panel>
    <h3 class="settings-content-heading">アクセストークン</h3>
    ${persistWarningHtml}
    <h4 class="settings-content-heading">初回登録用の URL</h4>
    <div class="settings-content-apitoken-value-row">
      <code class="settings-content-apitoken-value" data-apitoken-url-value>${API_TOKEN_MASK_PLACEHOLDER}</code>
      <button type="button" class="settings-content-apitoken-btn" data-apitoken-url-reveal aria-pressed="false">表示</button>
      <button type="button" class="settings-content-apitoken-btn" data-apitoken-url-copy aria-label="コピー: 初回登録用の URL">コピー</button>
    </div>
    <p class="settings-content-apitoken-source" data-mobile-url-source>作成元: 確認中…</p>
    <div class="settings-content-apitoken-warnings" data-mobile-url-warning hidden></div>
    <span class="settings-content-copy-status" data-apitoken-copy-status role="status"></span>
    <span class="settings-content-apitoken-error" data-apitoken-error role="alert"></span>

    <div class="settings-content-apitoken-reissue">
      <button type="button" class="settings-content-apitoken-btn settings-content-apitoken-btn-danger" data-apitoken-reissue>トークンを再発行</button>
      <span class="settings-content-apitoken-reissue-status" data-apitoken-reissue-status role="status"></span>
    </div>
  </section>`;
}

// ─── 表ブロック・一括切り替えボタン（issue #380）───────────────────────────────
// callout / status と同じ「色だけに依存させない」方針で、バッジには必ず見出し語を
// 前置する。neutral は「特に注意を要さない値」を示すだけの中立色なので見出し語を省く。
const SETTINGS_CONTENT_TABLE_BADGE_TONE_LABELS = {
  info: '情報',
  warning: '注意',
  error: 'エラー',
  success: '良好',
};
// fieldValue / savedValue セルが null・undefined・空文字を受け取ったときの表示。
const SETTINGS_CONTENT_TABLE_EMPTY_VALUE_LABEL = '未設定';
// type: 'password' の欄を参照する fieldValue / savedValue セルの表示（安藤のセキュリティ
// レビュー指摘・issue #380）。設定画面は password 型を <input type="password"> + 👁 で
// 意図的にマスクしているため、表がそれを迂回して平文表示・伏せ字なしで出さないようにする。
const SETTINGS_CONTENT_TABLE_MASKED_VALUE_LABEL = '（マスク中）';
// 横スクロール領域（.settings-content-table-wrap）をキーボードの矢印キーで動かす際の
// 1 回あたりの移動量（px）。マウスホイールの実測（60px 相当で確実に動く）に寄せた
// 控えめな値。厳密な整合性は求められていないため定数 1 つで足りる（issue #380 麗美の
// 実機確認指摘）。
const SETTINGS_CONTENT_TABLE_SCROLL_STEP = 48;

// values から own property のときだけ値を取り出す。素の [] アクセスは
// constructor / toString のようなプロトタイプ継承プロパティも拾ってしまい、
// { type: 'fieldValue', key: 'constructor' } のようなディスクリプタで
// "function Object() { [native code] }" のような値が表示されうる
// （安藤のセキュリティレビュー指摘・issue #380。escText を通るため XSS ではないが、
// savedValue 側は main プロセスの許可リストで守られているのに fieldValue だけ
// 無防備という非対称を解消する）。
function getOwnFieldValue(values, key) {
  return (values && Object.prototype.hasOwnProperty.call(values, key)) ? values[key] : undefined;
}

function renderSettingsTableBadgeHtml(tone, text) {
  const toneLabel = SETTINGS_CONTENT_TABLE_BADGE_TONE_LABELS[tone] || '';
  const labelHtml = toneLabel
    ? `<span class="settings-content-table-badge-label">${escText(toneLabel)}</span>`
    : '';
  return `<span class="settings-content-table-badge" data-tone="${escAttr(tone)}">${labelHtml}${escText(text)}</span>`;
}

// fieldValue セルの表示本体。map に一致すればバッジ（状態表現）、一致しなければ
// 現在の生の値をそのままテキスト表示する。未知の値を隠さないのは、この表自体が
// 「今どうなっているか」を 1 か所に示すための仕組みだから（issue #380 の背景）。
function renderSettingsFieldValueCellBody(rawValue, map) {
  if (rawValue === null || rawValue === undefined || rawValue === '') {
    return escText(SETTINGS_CONTENT_TABLE_EMPTY_VALUE_LABEL);
  }
  const stringValue = String(rawValue);
  const matched = (Array.isArray(map) ? map : []).find((entry) => entry.value === stringValue);
  return matched ? renderSettingsTableBadgeHtml(matched.tone, matched.label) : escText(stringValue);
}

// table ブロックの 1 セルを <td> として描く。
// - fieldValue: 今の入力値（未保存を含む）から都度計算し直す対象。data-fieldvalue-key /
//   data-fieldvalue-map を持たせ、buildSettingsModal 側が applyFieldState と同じ発火点で
//   再計算する（renderSettingsFieldValueCellBody を使い回す）。
// - savedValue: 「設定ファイルに実際に保存されている値」。renderer だけでは分からないため
//   IPC で都度取得する対象。初期表示は「確認中…」にしておき、buildSettingsModal 側が
//   モーダル生成後に settings:content-table-saved-value を呼んで書き換える。
// passwordFieldKeys: type: 'password' な設定欄の key 集合。参照先が password 型なら、
// fieldValue / savedValue のどちらでも値を出さず「（マスク中）」に固定する
// （main 側の resolveSavedFieldValues も password を拒否する多重防御。fieldValue は
// renderer だけで完結するためここでしか守れない）。
function renderSettingsTableCellHtml(cell, values, passwordFieldKeys) {
  if (cell.type === 'badge') {
    return `<td>${renderSettingsTableBadgeHtml(cell.tone, cell.text)}</td>`;
  }
  const masked = !!(passwordFieldKeys && passwordFieldKeys.has(cell.key));
  if (cell.type === 'fieldValue') {
    if (masked) {
      return `<td data-fieldvalue-key="${escAttr(cell.key)}" data-fieldvalue-masked="true">${escText(SETTINGS_CONTENT_TABLE_MASKED_VALUE_LABEL)}</td>`;
    }
    const rawValue = getOwnFieldValue(values, cell.key);
    const mapAttr = escAttr(JSON.stringify(cell.map));
    return `<td data-fieldvalue-key="${escAttr(cell.key)}" data-fieldvalue-map="${mapAttr}">${renderSettingsFieldValueCellBody(rawValue, cell.map)}</td>`;
  }
  if (cell.type === 'savedValue') {
    if (masked) {
      // password 型は data-savedvalue-key を持たせない（IPC 問い合わせ自体を発生させない）。
      return `<td data-savedvalue-masked="true">${escText(SETTINGS_CONTENT_TABLE_MASKED_VALUE_LABEL)}</td>`;
    }
    return `<td data-savedvalue-key="${escAttr(cell.key)}" tabindex="-1" aria-busy="true">確認中…</td>`;
  }
  return `<td>${escText(cell.text)}</td>`;
}

// table ブロック本体。植草の確定仕様（issue #380 decision-record）どおり、横スクロール
// 領域はラッパーに tabindex="0" + role="region" + aria-label を持たせてキーボードでも
// 到達できるようにする。id はモーダル全体で 1 系列（tableIdState）にして、タブをまたいでも
// 重複しないようにする（applyButton 側が「表の直下」を previousElementSibling で
// 見つけるための目印にもなる）。
function renderSettingsTableHtml(block, values, tableIdState, passwordFieldKeys) {
  const tableId = `settings-content-table-${tableIdState.n}`;
  tableIdState.n += 1;
  const colHeadersHtml = block.columns
    .map((column) => `<th scope="col">${escText(column.label)}</th>`)
    .join('');
  const rowsHtml = block.rows.map((row) => {
    const cellsHtml = row.cells.map((cell) => renderSettingsTableCellHtml(cell, values, passwordFieldKeys)).join('');
    return `<tr><th scope="row">${escText(row.label)}</th>${cellsHtml}</tr>`;
  }).join('');
  // 入力値から計算した fieldValue セルを 1 つでも持つ表にだけ、「保存前の入力内容を
  // もとに計算している」という注記を出す（savedValue / badge / text だけの表は
  // 未保存の入力に連動しないため出す意味が無い）。
  const hasFieldValueCell = block.rows.some((row) => row.cells.some((cell) => cell.type === 'fieldValue'));
  const livehintHtml = hasFieldValueCell
    ? `<p class="settings-content-table-livehint" role="status" aria-live="polite" hidden>
        <span class="settings-content-table-livehint-label">未保存</span>
        この表は保存前の入力内容をもとに計算しています。実際に反映するには保存してください。
      </p>`
    : '';
  // フェード（::after）はスクロール担当の .settings-content-table-wrap の外側、
  // overflow を持たない .settings-content-table-fade へ付ける（issue #380 安藤の実測
  // 指摘）。overflow-x: auto を持つ要素の内側にある絶対配置ボックスはスクロール
  // コンテンツの一部として一緒にスクロールしてしまうため、wrap 自身に付けると
  // スクロール量ぶん帯が流れてセルの文字を分断する。id / tabindex=0 / role=region /
  // aria-label は引き続き内側の .settings-content-table-wrap に残す（キーボード
  // ハンドラ・フォーカスリング・fetchSavedValues の closest() がいずれも内側を
  // 見ているため）。
  return `<div class="settings-content-table-fade"><div class="settings-content-table-wrap" id="${escAttr(tableId)}" tabindex="0" role="region" aria-label="${escAttr(`${block.caption}（横にスクロールできます）`)}">
    <table class="settings-content-table">
      <caption class="settings-content-table-caption">${escText(block.caption)}</caption>
      <thead><tr><th scope="col"></th>${colHeadersHtml}</tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div></div>${livehintHtml}`;
}

// applyButton ブロック本体。その場では保存しない（renderer 側の click ハンドラが
// markDirty を発火させるだけで、実際の書き込みは既存の「保存」ボタンに委ねる）。
// aria-disabled の理由表示は既存の .settings-disabled-reason と見た目を揃えるため、
// 専用クラスと一緒にそのクラスも付ける（新しい見た目を増やさない）。
function renderSettingsApplyButtonHtml(block) {
  const dangerClass = block.danger ? ' settings-content-apply-button-danger' : '';
  const setsAttr = escAttr(JSON.stringify(block.sets));
  const templateAttr = escAttr(block.confirmTemplate);
  return `<div class="settings-content-table-actions">
    <button type="button" class="settings-content-apply-button${dangerClass}" data-apply-sets="${setsAttr}" data-apply-confirm-template="${templateAttr}">${escText(block.label)}</button>
    <p class="settings-content-table-action-reason settings-disabled-reason" role="status" hidden></p>
  </div>`;
}

// openFolder ブロック（issue #525）。ボタンと結果表示だけを出す。パスの文字表示は
// 直前の code ブロックに任せる。結果表示は最初から DOM に置いた role="status" の
// 文字だけを書き換える（後から足した領域は読み上げられないことがあるため）。
function renderSettingsOpenFolderHtml(block) {
  return `<div class="settings-content-openfolder">
    <button type="button" class="settings-content-openfolder-btn" data-open-folder-path="${escAttr(block.path)}"${block.create ? ' data-open-folder-create="true"' : ''}>${escText(block.label)}</button>
    <span class="settings-content-openfolder-status" role="status"></span>
  </div>`;
}

// openFolder の結果表示の文言。失敗の理由は main 側の固定値（utils/openPathPolicy.js）。
const OPEN_FOLDER_MESSAGES = Object.freeze({
  opened: '開きました',
  created: 'フォルダが無かったため作成して開きました',
  'not-found': 'フォルダがまだありません',
  'not-allowed': 'この場所は開けないため、開きませんでした',
  'not-directory': 'フォルダではないため開きませんでした',
  'create-failed': 'フォルダを作成できませんでした。書き込み権限やディスクの空き容量をご確認ください',
  'open-failed': 'Finder で開けませんでした',
  invalid: 'この場所は開けないため、開きませんでした',
});

function openFolderResultMessage(result) {
  if (result && result.ok) return OPEN_FOLDER_MESSAGES[result.created ? 'created' : 'opened'];
  const reason = result && typeof result.reason === 'string' ? result.reason : '';
  return OPEN_FOLDER_MESSAGES[reason] || OPEN_FOLDER_MESSAGES['open-failed'];
}

// 説明タブ（tabs[].content）の読み取り専用ブロックを HTML 化する。
// blocks は settingsTabs.js の normalizeSettingsTabContent で正規化済み（未知の type や
// 非 http(s) の URL は除去済み）である前提。content は外部ディスクリプタ
// （VK_TERMINALS_SETTINGS）からも入りうるため、テキストは escText / 属性は escAttr を
// 必ず通し、HTML を素通しする実装（markdown → HTML 化など）はしない。
// tabIndexById: tabLink ブロックの参照先タブ ID → タブ番号の Map。
// extraClass: 容器（.settings-content）へ足すクラス。入力欄グループの後ろへ置くときに
// 節の変わり目の余白を戻すために使う（下の .settings-content-after 参照）。
// tableIdState: table ブロックの id 採番用カウンタ（{ n: number }）。呼び出し側
// （buildSettingsModal）がモーダル全体で 1 個だけ生成し、content / contentAfter・
// タブをまたいで使い回すことで id の重複を防ぐ。
function renderSettingsTabContent(blocks, tabIndexById, runtimeStatus = {}, entries = [], extraClass = '', tableIdState = { n: 0 }) {
  const html = (Array.isArray(blocks) ? blocks : []).map((block) => {
    if (block.type === 'heading') {
      // モーダル見出しが <h2> なので、その配下は h3（親セクション）/ h4（子セクション）。
      // 正規化済みでも tag は列挙から出す（`h${level}` を組み立てない）。外部ディスクリプタ
      // 由来の値が将来正規化をすり抜けても任意タグにならないようにするための多重防御。
      const tag = block.level === 4 ? 'h4' : 'h3';
      return `<${tag} class="settings-content-heading">${escText(block.text)}</${tag}>`;
    }
    if (block.type === 'paragraph') {
      return `<p class="settings-content-text">${escText(block.text)}</p>`;
    }
    if (block.type === 'list') {
      const tag = block.ordered ? 'ol' : 'ul';
      const items = block.items.map((item) => `<li>${escText(item)}</li>`).join('');
      return `<${tag} class="settings-content-list">${items}</${tag}>`;
    }
    if (block.type === 'code') {
      return renderSettingsCopyableCode(block.text, block.copy);
    }
    if (block.type === 'links') {
      // href には実 URL を入れず href="#" + click → openExternalUrlSafe に寄せる
      // （Electron の renderer 内で外部サイトが開くのを防ぐ既存パターン）。
      const items = block.items.map(({ label, url }) => `<li>
        <a class="settings-content-link" href="#" draggable="false" data-external-url="${escAttr(url)}" title="${escAttr(`${label}\n${url}`)}" aria-label="${escAttr(`${label}（外部ブラウザで開く）`)}"><span>${escText(label)}</span><span class="settings-content-link-icon" aria-hidden="true">↗</span></a>
      </li>`).join('');
      return `<ul class="settings-content-links">${items}</ul>`;
    }
    if (block.type === 'callout') {
      // 色だけに依存させないため、トーンを表す見出し語をテキストとしても出す。
      const toneLabel = block.tone === 'warning' ? '注意' : '補足';
      return `<div class="settings-content-callout" data-tone="${escAttr(block.tone)}" role="note">
        <span class="settings-content-callout-label">${escText(toneLabel)}</span>
        <p class="settings-content-callout-text">${escText(block.text)}</p>
      </div>`;
    }
    if (block.type === 'status' && block.source === 'apiServer') {
      const apiHostEntry = entries.find(({ field }) => field.key === 'apiHost');
      return renderApiServerStatus(runtimeStatus.apiServer, apiHostEntry?.tabIndex);
    }
    if (block.type === 'apiTokenPanel') {
      return renderApiTokenPanel(runtimeStatus.apiTokenPersisted);
    }
    if (block.type === 'table') {
      return renderSettingsTableHtml(block, runtimeStatus.fieldValues, tableIdState, runtimeStatus.passwordFieldKeys);
    }
    if (block.type === 'applyButton') {
      return renderSettingsApplyButtonHtml(block);
    }
    if (block.type === 'openFolder') {
      return renderSettingsOpenFolderHtml(block);
    }
    if (block.type === 'tabLink') {
      const targetIndex = tabIndexById.get(block.tab);
      if (!Number.isInteger(targetIndex)) return '';
      // field があれば移動後にその入力欄まで運ぶ（「〇〇から設定してください」の移動手段は、
      // タブを開くだけでなく目的の欄に着地させて初めて成立する）。
      const fieldAttr = block.field ? ` data-tab-link-field="${escAttr(block.field)}"` : '';
      return `<button type="button" class="settings-content-tablink" data-tab-link-index="${escAttr(String(targetIndex))}"${fieldAttr}>${escText(block.label)}</button>`;
    }
    return '';
  }).join('');

  if (!html) return '';
  const className = extraClass ? `settings-content ${extraClass}` : 'settings-content';
  return `<div class="${escAttr(className)}">${html}</div>`;
}

// 設定モーダルの二重オープンを防ぐロック。settings:describe の応答待ち中は overlay がまだ
// DOM に無いため、要素の有無だけでは二重生成されうる。生成前にロックを取得し、閉じた時は
// buildSettingsModal の close、生成に失敗した時は protect の例外処理が必ず解放する。
const settingsModalGuard = createSingleOpenGuard();
let latestSettingsSave = Promise.resolve();

async function openSettingsModal(restartTabId = null, focusFieldKey = null) {
  // URL にホバーしたままマウスを動かさず Tab で ⚙ まで来て Enter で確定する経路では
  // xterm 側の leave が発火しない。設定モーダル（z-index 2000）の手前にツールチップ
  // （2300）が浮いたまま残るのを防ぐ（Claude Code レビュー指摘・LOW）。
  hideTermLinkTooltip();
  // settings:describe の応答待ち中にフォーカスが変わっても、実際に設定を開いた操作元へ
  // 戻せるよう、非同期処理へ入る前の要素をモーダルの寿命と一緒に保持する。
  const restoreFocusElement = document.activeElement;
  await refreshRestartRequired();
  if (restartTabId && restartTabId !== VKHelpEntry.TAB_ID && !restartRequiredState.tabs.includes(restartTabId)) restartTabId = null;
  try {
    await settingsModalGuard.protect(({ release, setFailureCleanup }) => (
      buildSettingsModal({ release, setFailureCleanup, restoreFocusElement, restartTabId, focusFieldKey })
    ));
  } catch (e) {
    console.error('設定パネルの生成に失敗しました', e);
  }
}

async function buildSettingsModal({ release, setFailureCleanup, restoreFocusElement, restartTabId, focusFieldKey }) {
  // 閉じた画面の保存予約が完了してから、開き直した画面の比較元を読み込む。
  await latestSettingsSave;
  // 設定ディスクリプタが無い環境でも空の設定モーダルとして開く（使用量はサイドバー上部）。
  let desc = null;
  try {
    desc = await VKIpc.invoke('settings:describe');
  } catch (_e) {
    desc = null;
  }
  // 読み込みを待つ間にブラウザが閉じたり、別のモーダルが開いたりした場合は開かない。
  // アプリ内ブラウザのホーム設定用の分岐。ほかの項目（常駐エージェントの設定など）は、ブラウザを閉じていても開く。
  if (focusFieldKey === INTERNAL_BROWSER_HOME_KEY && (!internalBrowserOpen || internalBrowserSidebar.closest('[inert]'))) {
    release();
    return;
  }
  if (helpEntryEnabled && !(desc && desc.available)) desc = { available: true, groups: [], values: {}, tabs: [] };
  const settingsAvailable = !!(desc && desc.available);

  // 描画順に採番したユニーク id と field を対応付ける（保存時もこの対応で走査する）。
  const entries = [];
  let settingsTabs = settingsAvailable ? normalizeSettingsTabs(desc) : [];
  if (helpEntryEnabled) {
    if (!settingsTabs.length && desc.groups && desc.groups.length) settingsTabs = [{ id: '__settings', label: '設定' }];
    settingsTabs = VKHelpEntry.insertTab(settingsTabs);
  }
  const settingsGroups = settingsAvailable
    ? dedupeSettingsFieldsByKey(desc.groups, settingsTabs)
    : [];
  const useTabbedSettings = settingsTabs.length > 0;
  const settingsSaveHintId = 'settings-save-hint';
  // ダイアログ名（支援技術の読み上げ）に見出しを使うための id。
  const settingsTitleId = 'settings-modal-title';
  // 区分の説明文 id を一意にするためのモーダル全体の連番（タブ・グループをまたぐ）。
  let settingsSectionCount = 0;
  // 常駐エージェントの定義への入口（issue #731）。置き場所はモーダル全体で 1 つだけ決める
  // （VKSettingsSections.resolveResidentEntryPlacement。優先順はそちらの説明を参照）。
  const residentEntryHtml = '<div class="resident-entry"><p>常駐エージェントの名前・役割・ペルソナ・知識を登録します。</p><button type="button" class="resident-open settings-secondary-button">常駐エージェントの定義を開く</button></div>';
  let residentEntryPlacement = { kind: 'none' };
  const renderGroupHtml = (g, options = {}) => {
    const renderRow = (f) => {
      const id = 'set-field-' + entries.length;
      entries.push({ field: f, id, tabIndex: options.tabIndex });
      return renderSettingsField(f, desc.values[f.key], id);
    };
    // section 属性の付いた項目から次の区分の手前までを、外側グループの中の内側 fieldset にする
    // （issue #421）。属性の無い項目は従来どおり外側の直下へ描く。行の描画順（= entries の
    // 採番順）は区分の有無で変えない。label / description は escText でテキストとして出す。
    const rows = VKSettingsSections.splitFieldsIntoSections(g.fields || []).map(({ section, fields }) => {
      const rowsHtml = fields.map(renderRow).join('');
      if (!section) return rowsHtml;
      settingsSectionCount += 1;
      const descId = `settings-section-desc-${settingsSectionCount}`;
      const descHtml = section.description
        ? `<p class="settings-section-description" id="${escAttr(descId)}">${escText(section.description)}</p>`
        : '';
      const describedBy = section.description ? ` aria-describedby="${escAttr(descId)}"` : '';
      return `<fieldset class="settings-section"${describedBy}><legend>${escText(section.label)}</legend>${descHtml}${rowsHtml}</fieldset>`;
    }).join('');
    const groupTargets = Array.isArray(g.targetPaths) ? g.targetPaths : [];
    const groupTargetHtml = !useTabbedSettings && desc.hasMultipleTargets && groupTargets.length
      ? `<div class="settings-group-target">保存先: ${groupTargets.map((targetPath) => `<code>${escText(targetPath)}</code>`).join(' / ')}</div>`
      : '';
    const legendHtml = options.omitLegend ? '' : `<legend>${escText(g.label || '')}</legend>`;
    const hasResidentHandoff = options.appendResidentEntry === true;
    return `<fieldset class="settings-group">
      ${legendHtml}${groupTargetHtml}${rows}${hasResidentHandoff ? residentEntryHtml : ''}</fieldset>`;
  };

  const groupedTabs = useTabbedSettings ? groupSettingsGroupsByTab(settingsGroups, settingsTabs) : [];
  residentEntryPlacement = VKSettingsSections.resolveResidentEntryPlacement({
    tabbed: useTabbedSettings,
    groups: settingsGroups,
    groupedTabs,
    helpTabId: VKHelpEntry.TAB_ID,
    handoffKey: 'residentHandoffThresholdPercent',
  });
  // 保存対象のフィールドを 1 つも持たないタブ（= 説明だけのタブ）を判別する。
  // 保存後の反映に関する注記の継承抑止とフッターの出し分けに使う。
  const tabHasFields = groupedTabs.map(({ groups }) => groups.some(
    (group) => Array.isArray(group.fields) && group.fields.length > 0
  ));
  const tabIndexById = new Map(settingsTabs.map((tab, index) => [tab.id, index]));
  // table ブロックの id 採番はモーダル全体で 1 系列にする（タブをまたいでも、
  // content / contentAfter をまたいでも重複しない）。
  const settingsContentTableIdState = { n: 0 };
  // content より先に全タブのフィールドを組み立て、status ブロックの移動先も
  // スキーマ由来の entries から確実に参照できるようにする。
  const tabGroupsHtml = useTabbedSettings
    ? groupedTabs.map(({ groups }, tabIndex) => groups.map((group, groupIndex) => renderGroupHtml(group, {
      tabIndex,
      appendResidentEntry: residentEntryPlacement.kind === 'group' && residentEntryPlacement.tabIndex === tabIndex && residentEntryPlacement.groupIndex === groupIndex,
      // グループが 1 つだけのタブでは legend がタブのラベルと重複して見えるため省くが、
      // 欄が 1 つも無いグループでは残す。legend も欄も無いと枠線と余白だけの空箱になり、
      // 案内文（emptyHtml）も出ない・移動ボタンも残るので、押した人が着地先で
      // 何も読めない行き止まりになる（issue #275）。
      omitLegend: groups.length === 1 && Array.isArray(group.fields) && group.fields.length > 0,
    })).join(''))
    : [];
  // 外部の説明コンテンツには、パスワードと組み込みのホーム URL を表示しない。
  const settingsContentTableMaskedFieldKeys = new Set(
    entries.filter(({ field }) => field.type === 'password' || field.key === INTERNAL_BROWSER_HOME_KEY).map(({ field }) => field.key)
  );
  const settingsTabsHtml = useTabbedSettings ? `<div class="settings-tabs" role="tablist" aria-label="設定カテゴリ">
    ${settingsTabs.map((tab, index) => {
      const tabId = `settings-tab-${index}`;
      const panelId = `settings-panel-${index}`;
      return `<button type="button" class="settings-tab${index === 0 ? ' is-active' : ''}" id="${escAttr(tabId)}" role="tab" aria-selected="${index === 0 ? 'true' : 'false'}" aria-controls="${escAttr(panelId)}" tabindex="${index === 0 ? '0' : '-1'}" data-tab-index="${index}">
        <span>${escText(tab.label)}</span>
        <span class="settings-tab-dirty" aria-hidden="true"></span>
      </button>`;
    }).join('')}
  </div>` : '';
  const groupsHtml = settingsAvailable
    ? (useTabbedSettings
        ? groupedTabs.map(({ tab, groups }, tabIndex) => {
          const tabId = `settings-tab-${tabIndex}`;
          const panelId = `settings-panel-${tabIndex}`;
          const targetPaths = deriveSettingsTargetPathsForGroups(groups);
          const targetHtml = targetPaths.length
            ? `<div class="settings-group-target settings-tab-target">保存先: ${targetPaths.map((targetPath) => `<code>${escText(targetPath)}</code>`).join(' / ')}</div>`
            : '';
          // desc.note（保存後の反映に関する注記）は保存対象があるタブにだけ
          // 継承する。説明だけのタブに出すと保存できるかのような誤誘導になるため。
          const isBrowserHomeTab = groups.length === 1 && groups[0].fields?.length === 1
            && groups[0].fields[0].key === INTERNAL_BROWSER_HOME_KEY;
          const tabNote = tab.note || (tabHasFields[tabIndex] && !isBrowserHomeTab ? desc.note : '');
          const noteHtml = tabNote ? `<p class="settings-note settings-tab-note">${escText(tabNote)}</p>` : '';
          const runtimeStatus = {
            apiServer: desc.apiServerStatus,
            apiTokenPersisted: desc.apiTokenPersisted,
            // table ブロックの fieldValue セルが初期表示に使う「今の入力値」。開いた直後は
            // 保存済みの値そのものなので、entries の初期値と同じ desc.values を渡す。
            fieldValues: desc.values,
            passwordFieldKeys: settingsContentTableMaskedFieldKeys,
          };
          const contentHtml = renderSettingsTabContent(tab && tab.content, tabIndexById, runtimeStatus, entries, '', settingsContentTableIdState);
          // 入力欄グループの後ろに描く説明ブロック。content と同じ種別・同じ描画処理で、
          // 置く位置だけが違う（入力欄を読み終えたあとに読ませたい補足はこちらに書く）。
          const contentAfterHtml = renderSettingsTabContent(tab && tab.contentAfter, tabIndexById, runtimeStatus, entries, 'settings-content-after', settingsContentTableIdState);
          // 説明コンテンツ（content / contentAfter）も設定グループも注記も無い、完全に空の
          // タブだけに空状態を示す。
          // 案内文の役目は「意図せず白紙になった画面で、何も見落としていないと伝える」ことなので、
          // note に代替手段（「この機能は環境変数で設定します」など）を書いたタブでは出さない。
          // 出すとその文章を打ち消してしまう。fields が空でもグループがあれば、グループ名
          // （legend）を読める状態で残すので空タブ扱いにしない（グループが 1 つだけのときも
          // legend を省かないのは上の omitLegend のとおり）。
          // ※ この条件は settingsTabs.js の「移動先が空の tabLink を落とす」判定と対。片方だけ
          //   変えると行き止まりが残るか、内容があるのに移動ボタンが出なくなる（issue #275）。
          const emptyHtml = tab.id === VKHelpEntry.TAB_ID ? '<div class="settings-help-entry"></div>' : !contentHtml && !contentAfterHtml && groups.length === 0 && !tabNote
            ? '<p class="settings-empty">このタブに表示できる設定項目はありません。</p>'
            : '';
          const restartNoticeHtml = `<div id="settings-restart-${escAttr(tab.id)}" class="settings-restart-notice"${restartRequiredState.tabs.includes(tab.id) ? '' : ' hidden'} data-tab-id="${escAttr(tab.id)}" role="status"><p>設定の反映にアプリの再起動が必要です。各ペインでの作業を終えてから再起動してください。</p><button type="button" class="settings-restart-button settings-secondary-button">アプリを再起動</button></div>`;
          return `<section class="settings-tab-panel" id="${escAttr(panelId)}" role="tabpanel" aria-labelledby="${escAttr(tabId)}" tabindex="0"${tabIndex === 0 ? '' : ' hidden'}>
            ${restartNoticeHtml}${targetHtml}${noteHtml}${contentHtml}${tabGroupsHtml[tabIndex]}${contentAfterHtml}${residentEntryPlacement.kind === 'tab' && residentEntryPlacement.tabIndex === tabIndex ? residentEntryHtml : ''}${emptyHtml}
          </section>`;
        }).join('')
        : settingsGroups.map((g, groupIndex) => renderGroupHtml(g, { appendResidentEntry: residentEntryPlacement.kind === 'group' && groupIndex === residentEntryPlacement.groupIndex })).join('') + (residentEntryPlacement.kind === 'form' ? residentEntryHtml : ''))
    : '';

  const settingsVersionLabel = getSettingsVersionLabel(
    desc && desc.versionLabel,
    desc && desc.appVersion
  );
  const settingsVersionHtml = settingsVersionLabel
    ? `<span class="settings-version">${escText(settingsVersionLabel)}</span>`
    : '';
  const targetPathLabel = settingsAvailable
    ? ((Array.isArray(desc.targetPaths) ? desc.targetPaths[0] : '') || desc.targetPath || '')
    : '';
  const settingsTargetHtml = settingsAvailable
    ? (useTabbedSettings
      ? ''
      : desc.hasMultipleTargets
      ? '<p class="settings-target">保存先: 項目またはグループごとに異なります（各項目・グループの下に表示）</p>'
      : `<p class="settings-target">保存先: <code>${escText(targetPathLabel)}</code></p>`)
    : '';
  const settingsHeaderHtml = useTabbedSettings
    ? `<div class="settings-header has-tabs">
        <div class="settings-titlebar">
          <h2 id="${settingsTitleId}"><span class="settings-title-text">${escText((settingsAvailable && desc.title) || 'VK Terminals')}</span>${settingsVersionHtml}</h2>
          <button class="settings-close" aria-label="閉じる" title="閉じる">✕</button>
        </div>
        ${settingsTabsHtml}
      </div>`
    : `<div class="settings-header">
        <h2 id="${settingsTitleId}"><span class="settings-title-text">${escText((settingsAvailable && desc.title) || 'VK Terminals')}</span>${settingsVersionHtml}</h2>
        <button class="settings-close" aria-label="閉じる" title="閉じる">✕</button>
      </div>`;
  const overlay = document.createElement('div');
  overlay.className = 'settings-overlay';
  // .settings-modal の tabindex="-1" は、開いたときの初期フォーカスの着地点（issue #282）。
  // これが落ちると focusTraps.activate の initialFocus が無言で空振りする（isFocusable は
  // 「本当に focus できるか」までは見ないためフォールバックも走らない）。結果、フォーカスが
  // パネルの外に残り、#282 で直した症状へ静かに戻る。外さないこと。
  overlay.innerHTML = `
    <div class="settings-modal" role="dialog" aria-modal="true" aria-labelledby="${settingsTitleId}" tabindex="-1">
      ${settingsHeaderHtml}
      <div class="config-read-error settings-config-read-error" hidden>
        <p>設定を読み込めませんでした。設定ファイルを修正して保存してください</p>
        <ul class="config-read-error-files"></ul>
      </div>
      <div class="settings-view settings-view-config" role="region">
        ${settingsAvailable && desc.note && !useTabbedSettings ? `<p class="settings-note">${escText(desc.note)}</p>` : ''}
        ${settingsTargetHtml}
        ${settingsAvailable
          ? `<form class="settings-form" onsubmit="return false">${groupsHtml}</form>`
          : '<p class="settings-empty">この環境では編集できる設定項目がありません。</p>'}
      </div>
      ${settingsAvailable ? `<div class="settings-footer${useTabbedSettings ? ' has-tabs' : ''}">
        <span class="settings-msg" role="status"></span>
        ${useTabbedSettings ? `<span class="settings-save-hint" id="${settingsSaveHintId}">すべてのタブの変更をまとめて保存</span>` : ''}
        <button type="button" class="settings-cancel">キャンセル</button>
        <button type="button" class="settings-save"${useTabbedSettings ? ` aria-describedby="${settingsSaveHintId}"` : ''}>保存</button>
      </div>` : ''}
    </div>`;
  document.body.appendChild(overlay);
  // close を組み立てる前の例外では、まだキー操作やタイマーは登録されていないため、
  // この生成途中の overlay だけを外してロックを解放する。
  setFailureCleanup(() => {
    overlay.remove();
    release();
  });

  const modal = overlay.querySelector('.settings-modal');
  modal.querySelectorAll('.resident-open').forEach(button => button.addEventListener('click', () => openResidentAgents(undefined, { returnFocus: button })));
  updateConfigReadErrorNotices();
  updatePartialConfigReflectionNotices();
  if (restartTabId && restartTabId !== VKHelpEntry.TAB_ID) {
    const index = settingsTabs.findIndex((tab) => tab.id === restartTabId);
    if (index >= 0) {
      modal.setAttribute('aria-describedby', `settings-tab-${index} settings-restart-${restartTabId}`);
    }
  }
  modal.querySelectorAll('.settings-restart-button').forEach((button) => {
    button.addEventListener('click', () => VKIpc.invoke('app:restart').catch((error) => console.error('再起動の要求に失敗しました', error)));
  });

  // 説明タブのコピーボタンごとの「フィードバックを消すタイマー」。連打で表示が
  // 重ならないよう押下時に張り替え、モーダルを閉じるときは全部止める（DOM から
  // 外れたノードへ書き込むのとタイマーが残るのを防ぐ）。
  const copyResetTimers = new Map();
  let apiServerStatusPollTimer = null;
  // 表の「未保存」注記（.settings-content-table-livehint）の更新デバウンス用（issue #380）。
  // 一括切り替えボタンで複数欄が同時に変わったとき、欄ごとに読み上げが重なって
  // 聞き取れなくなるのを避けるため、300ms 静止してから 1 回だけ更新する。
  let contentTableLivehintTimer = null;
  // 一括切り替え直後のフラッシュ演出を解除するタイマー（issue #380）。複数行を
  // 同時にフラッシュしうるので、コピーのフィードバックと同じく Set で束ねて管理する。
  const flashResetTimers = new Set();
  const clearCopyResetTimers = () => {
    copyResetTimers.forEach((timerId) => clearTimeout(timerId));
    copyResetTimers.clear();
  };
  const stopApiServerStatusPolling = () => {
    if (apiServerStatusPollTimer) clearInterval(apiServerStatusPollTimer);
    apiServerStatusPollTimer = null;
  };
  const clearContentTableLivehintTimer = () => {
    if (contentTableLivehintTimer) clearTimeout(contentTableLivehintTimer);
    contentTableLivehintTimer = null;
  };
  const clearFlashResetTimers = () => {
    flashResetTimers.forEach((timerId) => clearTimeout(timerId));
    flashResetTimers.clear();
  };

  // 保存成功後の自動クローズ。武装したまま放置すると、遅れて発火した close() が
  // 「今開いているモーダル」ではなくこのクロージャの overlay を対象にロックを解放し、
  // 二重オープンの抑止を壊す。寿命の判断は renderer/autoClose.js に集約してあり、
  // ここは「いつ武装し、いつ取り消すか」だけを決める。
  const autoClose = createAutoCloseController({ onFire: () => { if (!configFailedFiles.length) close(); } });
  let settingsInteractionRevision = 0;
  let settingsChangesRevision = 0;
  let restoredHomeButton = null;
  let unregisterEscapeLayer = () => {};
  let releaseFocusTrap = () => {};
  const close = () => {
    // markClosed() が false を返すのは 2 回目以降。遅れて発火したタイマーが
    // 後から開いたモーダルのロックを巻き戻さないよう、閉じる処理は冪等にしておく。
    if (!autoClose.markClosed()) return;
    unregisterEscapeLayer();
    // 背後の inert はフォーカスを戻すより前に外す。付いたままだと復帰先への focus() が
    // 空振りし、閉じた後にフォーカスが画面全体へ落ちてしまう（issue #282）。
    releaseFocusTrap();
    clearCopyResetTimers();
    stopApiServerStatusPolling();
    clearContentTableLivehintTimer();
    clearFlashResetTimers();
    // 画面から消す前に、いまフォーカスが設定パネル内にあるかを見る。#257 ではこれが
    // 「自動クローズを待つ間に Tab でパネル外へ出た場合に、操作先からフォーカスを
    // 奪わない」ための条件だったが、#282 のトラップでその経路自体は無くなった。
    // それでも条件を残すのは、フォーカスがパネル内にもユーザーの操作先にも無い
    // （= body へ落ちている）場合を拾う !active / active === document.body の枝が要るため。
    // 背景クリックで閉じたときの着地点がこれに当たる。
    const active = document.activeElement;
    const shouldRestore = !active || active === document.body || overlay.contains(active);
    overlay.remove();
    release();
    if (shouldRestore) {
      // ホーム設定の保存で案内が消えた場合は、ツールバーのホームへ戻す。
      const homeButton = focusFieldKey === INTERNAL_BROWSER_HOME_KEY
        ? internalBrowserSidebar.querySelector('[data-action="home"]') : null;
      const sidebarSettingsButton = sidebarOpen ? document.querySelector('#sidebar-settings > .sidebar-section-header') : null;
      const homeSettingsButton = homeButton && internalBrowserSidebar.querySelector('[data-action="home-settings"]');
      const target = [homeSettingsButton ?? restoreFocusElement, homeButton, sidebarSettingsButton, document.getElementById('settings-btn')]
        .find(canRestoreModalFocus);
      target?.focus();
      if (target === homeButton && document.activeElement === homeButton) restoredHomeButton = homeButton;
    }
  };
  // ここから後の例外では、close に overlay・キー操作・各タイマーをまとめて片付けさせる。
  // close はトラップの解除も行うため、以降で例外が出ても背後が inert のまま残らない。
  setFailureCleanup(close);
  unregisterEscapeLayer = escapeLayers.register(close);
  // パネルの中へフォーカスを閉じ込め、背後（ペインの ✕ や ☰）を操作できないようにする。
  // aria-modal="true" と宣言している以上、実際にも背後を止めておく（issue #282）。
  //
  // 初期フォーカスは先頭の操作対象（ヘッダーの ✕）ではなく、tabindex="-1" を付けた
  // パネル本体に置く。マウスで開いたときの programmatic focus には Chromium が
  // :focus-visible のリングを出さないため、✕ に当てるとリングが見えないまま閉じる操作が
  // 準備された状態になり、設定を読みながら Space を押しただけでパネルが閉じてしまう。
  // パネル本体なら Space はスクロールになり、支援技術にはダイアログ名から読み下せて、
  // 最初の Tab は ✕ → タブ → 内容 → キャンセル → 保存という自然な並びで始まる。
  releaseFocusTrap = focusTraps.activate(modal, { initialFocus: modal });

  overlay.addEventListener('mousedown', (e) => {
    if (e.target !== overlay) return;
    // 削除済み overlay への既定のフォーカス移動で、close() の復帰先が
    // body に上書きされないよう、背景クリックの既定動作を先に止める。
    e.preventDefault();
    close();
  });
  modal.querySelector('.settings-close').addEventListener('click', close);

  // 設定項目が無い環境ではフォーム関連の配線は不要（閉じるだけ）。
  if (!settingsAvailable) return;

  const launchHelpGuide = async (onLaunching, canCloseSettings) => {
    onLaunching();
    const result = await openHelpGuide();
    if (result && result.helpStatus) return result;
    if (!canCloseSettings()) return 'interrupted';
    close();
    fitAll();
    focusPane(result);
  };
  const launchHelpDocument = async (onLaunching, canCloseSettings) => {
    onLaunching();
    const opened = await VKIpc.invoke('help:document');
    if (!opened) throw new Error('Help document is unavailable.');
    internalBrowserHasPage = true;
    if (!canCloseSettings()) return 'interrupted';
    close();
    animateLayoutChange(() => { setInternalBrowserOpen(true); focusInternalBrowserToolbar(); }, { shouldAnimate: () => !internalBrowserOpen });
    return true;
  };
  const helpContainer = modal.querySelector('.settings-help-entry');
  const isHelpTabHidden = () => helpContainer.closest('[role=tabpanel]').hidden;
  const confirmUnsavedHelp = async (launch, onLaunching, onConfirming, target) => {
    autoClose.cancel();
    settingsInteractionRevision++;
    helpFlowPending = true;
    try {
      return await runHelpFlow(launch, onLaunching, onConfirming, target);
    } finally {
      helpFlowPending = false;
    }
  };
  const runHelpFlow = async (launch, onLaunching, onConfirming, target) => {
    const saveResult = pendingSettingsSaves === 0 || await waitForSettingsSaves();
    if (autoClose.isClosed) return 'interrupted';
    if (saveResult === 'invalid') return 'interrupted';
    if (isHelpTabHidden()) {
      showHelpRetryMessage();
      return 'interrupted';
    }

    const hasUnapprovedChanges = (discardRevision) => settingsChangesRevision !== discardRevision
      && Object.keys(getChangedSettingValues()).length > 0;
    const start = (discardRevision) => {
      if (autoClose.isClosed) return 'interrupted';
      if (isHelpTabHidden()) {
        showHelpRetryMessage();
        return 'interrupted';
      }
      if (hasUnapprovedChanges(discardRevision)) {
        showUnsavedHelpMessage();
        return 'interrupted';
      }
      return launch(onLaunching, () => {
        if (autoClose.isClosed) return false;
        // 編集や保存で比較元が変われば、同じ文字列に戻っても以前の同意は使わない。
        if (pendingSettingsSaves === 0 && !hasUnapprovedChanges(discardRevision)) return true;
        showUnsavedHelpMessage();
        return false;
      });
    };

    if (Object.keys(getChangedSettingValues()).length === 0) {
      if (saveResult !== true || !validateSettingsSnapshot(getCurrentSettingValues(), validatable.filter(isInvalidVisibleEntry))) return 'interrupted';
      return start();
    }
    onConfirming?.();
    // 保存・破棄・キャンセルは同じ確認画面で選ぶ。
    return new Promise((resolve, reject) => {
      const choices = document.createElement('div');
      choices.className = 'settings-help-entry';
      const text = document.createElement('p');
      text.id = 'help-unsaved-label';
      choices.setAttribute('role', 'group');
      choices.setAttribute('aria-labelledby', text.id);
      text.textContent = `未保存の変更があります。保存してから${target}を開きますか？`;
      choices.appendChild(text);
      const finish = async (open) => {
        choices.remove();
        try { resolve(await open()); } catch (error) { reject(error); }
      };
      for (const [label, action] of [
        ['保存して開く', async () => {
          choices.querySelectorAll('button').forEach((button) => { button.disabled = true; });
          const result = await saveSettings({ keepOpen: true });
          if (result === true) await finish(() => start());
          else if (result === 'invalid' || result === 'interrupted') {
            choices.remove();
            resolve('interrupted');
          } else {
            const reason = modal.querySelector('.settings-msg')?.textContent || '設定を保存できませんでした。';
            choices.remove();
            reject(new Error(`${reason} 内容を確認して再試行してください。`));
          }
        }],
        ['破棄して開く', () => {
          const discardRevision = settingsChangesRevision;
          return finish(async () => {
            if (pendingSettingsSaves > 0) await waitForSettingsSaves();
            return start(discardRevision);
          });
        }],
        ['キャンセル', () => { choices.remove(); resolve('cancelled'); }],
      ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'settings-secondary-button';
        button.textContent = label;
        button.addEventListener('click', action);
        choices.appendChild(button);
      }
      helpContainer.appendChild(choices);
      choices.querySelector('button').focus();
    });
  };
  const helpView = helpContainer ? VKHelpEntry.mount(helpContainer, {
    invoke: (channel) => VKIpc.invoke(channel),
    openGuide: (onLaunching) => confirmUnsavedHelp(launchHelpGuide, onLaunching, null, 'ガイド'),
    openDocument: (onLaunching, onConfirming) => confirmUnsavedHelp(launchHelpDocument, onLaunching, onConfirming, 'ドキュメント'),
  }) : null;
  const showHelp = () => {
    if (helpContainer && !helpContainer.closest('[role=tabpanel]').hidden) helpView.show();
  };
  const msg = modal.querySelector('.settings-msg');
  const cancelButton = modal.querySelector('.settings-cancel');
  cancelButton.addEventListener('click', close);

  // 説明タブ内の外部リンク（links ブロック）。href は "#" のままにして、
  // 既存パターンどおり shell.openExternal 経由で OS の既定ブラウザを開く。
  modal.querySelectorAll('.settings-content-link').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openExternalUrlSafe(link.dataset.externalUrl || '');
    });
  });

  // entries（フィールド定義）と DOM を突き合わせるヘルパー。visibleWhen による行の
  // 表示状態（isEntryVisible）は、検証のスキップだけでなくタブ移動の着地判定でも使う。
  const getEntryInput = (id) => modal.querySelector('#' + id);
  const getEntryRow = (id) => {
    const input = getEntryInput(id);
    if (!input) return null;
    return input.closest('.settings-row') || input.parentElement || input;
  };
  const isEntryVisible = (id) => {
    const row = getEntryRow(id);
    return !row || !row.hidden;
  };
  const isEntryDisabled = (id) => getEntryInput(id)?.getAttribute('aria-disabled') === 'true';
  const getEntryStoredValue = (field, input) => (
    field.type === 'boolean' ? input.checked : comboStoredValue(field, input.value)
  );
  const setEntryStoredValue = (field, input, value) => {
    if (field.type === 'boolean') input.checked = value;
    else input.value = comboDisplayValue(field, value);
  };
  // 読み上げ順が開閉の回数に左右されないよう、存在・表示状態から毎回固定順で組み立てる。
  // disabledReason は既存仕様どおり無効時だけ末尾へ加え、help の開閉とは独立させる。
  const syncEntryDescribedBy = (id) => {
    const input = getEntryInput(id);
    if (!input) return;
    const help = modal.querySelector('#' + id + '-help');
    const error = modal.querySelector('#' + id + '-error');
    const notice = modal.querySelector('#' + id + '-notice');
    const reason = modal.querySelector('#' + id + '-disabled-reason');
    const required = modal.querySelector('#' + id + '-required');
    const describedBy = [
      error ? error.id : '',
      required && !required.hidden ? required.id : '',
      help && !help.hidden ? help.id : '',
      notice ? notice.id : '',
      reason && !reason.hidden ? reason.id : '',
    ].filter(Boolean);
    if (describedBy.length > 0) input.setAttribute('aria-describedby', describedBy.join(' '));
    else input.removeAttribute('aria-describedby');
  };
  // help はモーダルを開くたびに閉じた DOM から始まる。個別配線ではなく委譲にすることで、
  // 全フィールド型を同じ経路で扱い、ボタン上のフォーカスもブラウザ標準どおり維持する。
  modal.addEventListener('click', (event) => {
    const button = event.target.closest('.settings-help-toggle');
    if (!button) return;
    const helpId = button.getAttribute('aria-controls');
    const help = helpId ? modal.querySelector('#' + helpId) : null;
    if (!help) return;
    const expanded = button.getAttribute('aria-expanded') === 'true';
    help.hidden = expanded;
    button.setAttribute('aria-expanded', expanded ? 'false' : 'true');
    // ボタンの id が対応するエントリ id の唯一の正なので、行内の DOM 構造には依存しない。
    const entryId = button.id.slice(0, -'-help-toggle'.length);
    syncEntryDescribedBy(entryId);
  });
  const getCurrentSettingValues = () => {
    const values = {};
    for (const { field, id } of entries) {
      const input = getEntryInput(id);
      if (!input) continue;
      values[field.key] = getEntryStoredValue(field, input);
    }
    return values;
  };
  // 必須の見た目（バッジ・未設定案内・赤枠・aria-required）を、現在の値から毎回判定し直す。
  // aria-invalid は pattern 検証と共用のため、必須の未入力で付けたときだけ data-required-invalid を残し、
  // 値が入ったときに pattern 検証側のエラーまで消さないようにする。
  const syncRequiredState = (field, id, values) => {
    if (field.required !== true && field.requiredWhen === undefined) return;
    const input = getEntryInput(id);
    const notice = modal.querySelector('#' + id + '-required');
    if (!input || !notice) return;
    const row = getEntryRow(id);
    const badge = row ? row.querySelector('.settings-required-badge') : null;
    const required = VKSettingsVisibility.isFieldRequired(field, values);
    // boolean は true / false のどちらも値が設定済みであり、空値を持たない。
    const empty = required
      && field.type !== 'boolean'
      && !isEntryDisabled(id)
      && String(getEntryStoredValue(field, input)).trim() === '';
    if (badge) badge.hidden = !required;
    if (required) input.setAttribute('aria-required', 'true');
    else input.removeAttribute('aria-required');
    notice.hidden = !empty;
    if (empty) {
      input.setAttribute('aria-invalid', 'true');
      input.dataset.requiredInvalid = 'true';
    } else if (input.dataset.requiredInvalid === 'true') {
      delete input.dataset.requiredInvalid;
      const errEl = modal.querySelector('#' + id + '-error');
      if (!errEl || !errEl.textContent) input.removeAttribute('aria-invalid');
    }
  };

  let switchToFieldTab = () => {};
  let syncDirtyTabs = () => {};
  let lockSettingsFooter = () => {};
  let unlockSettingsFooter = () => {};
  // 表ブロック・一括切り替えボタン（issue #380）。table / applyButton は
  // tabs[].content / tabs[].contentAfter にしか現れない（どちらも useTabbedSettings が
  // true のときしか描画されない。renderSettingsTabContent の呼び出し元を参照）ため、
  // 実体は下の if 節の中だけで差し替える。settingsAvailable な間は applyFieldState
  // （このずっと下で定義）がタブ表示かどうかを問わず呼ばれるため、ここで no-op を
  // 既定にしておき、タブ無しモードでは何もしないで済むようにする（食い違いの指摘を
  // 受けて、content だけに触れていた誤りをコメント側で修正: 実際は contentAfter にも
  // 置ける）。
  let refreshSettingsContentTables = () => {};
  let updateSettingsApplyButtons = () => {};
  let scheduleSettingsContentTableLivehint = () => {};
  // 保存成功後に savedValue セル（＝設定ファイルに実際に保存されている値）を取り直す
  // ためのフック（issue #380 安藤のレビュー指摘）。保存でファイルの中身が変わったのに
  // 取り直さないと、保存後も編集を続けた場合に savedValue が古い値を表示し続ける。
  let refreshSettingsContentSavedValues = () => {};
  let refreshMobileUrlSource = () => {};

  if (useTabbedSettings) {
    const tablist = modal.querySelector('.settings-tabs');
    const tabButtons = Array.from(modal.querySelectorAll('.settings-tab'));
    const tabPanels = Array.from(modal.querySelectorAll('.settings-tab-panel'));
    const saveButton = modal.querySelector('.settings-save');
    const saveHint = modal.querySelector('.settings-save-hint');
    let activeTabIndex = 0;
    const restartTabIndex = settingsTabs.findIndex((tab) => tab.id === restartTabId);
    let footerLocked = false;
    // フッターの「保存」は全タブ横断だが、説明だけのタブを見ている間は保存対象が無いので隠す。
    // ただし他タブに未保存の変更が残っている場合は隠さない（隠すと「閉じる」しか押せず、
    // 編集内容を保存できないまま破棄してしまうため）。
    const updateSettingsFooter = () => {
      // 保存成功後は自動クローズまでの間ボタン構成を固定する。dirty 解除に連動して
      // 「保存」が消えると、押した直後にボタンが入れ替わって位置がずれるため。
      // 固定はタブを切り替えるまで（activateTab で解除）。タブを移る操作をした時点で
      // 「押した直後の並び替わり」は起きないので、そのタブに合った構成へ戻してよい。
      if (footerLocked) return;
      const showSave = tabHasFields[activeTabIndex] !== false
        || tabButtons.some((button) => button.classList.contains('is-dirty'));
      saveButton.hidden = !showSave;
      if (saveHint) saveHint.hidden = !showSave;
      cancelButton.textContent = showSave ? 'キャンセル' : '閉じる';
    };
    lockSettingsFooter = () => { footerLocked = true; };
    // 固定を解いて、そのタブに合った構成へ戻す。markDirty の updateSettingsFooter は
    // 固定中だと素通りするため、解除したこちらから改めて反映し直す。
    unlockSettingsFooter = () => {
      if (!footerLocked) return;
      footerLocked = false;
      updateSettingsFooter();
    };
    // タブは同じスクロールコンテナを共有するため、切り替え時に scrollTop をそのまま
    // 引き継ぐと移動先が途中から表示される（説明タブの導入を読み飛ばす／目的の入力欄が
    // 画面外になる）。かといって毎回 0 に戻すと、読みかけの位置を捨てて往復のたびに
    // 探し直しになる。そこでタブごとに位置を覚えて復元する（未訪問のタブは先頭から）。
    const scrollContainers = Array.from(modal.querySelectorAll('.settings-view-config, .settings-form'));
    const tabScrollTops = new Map();
    const saveTabScroll = (index) => {
      tabScrollTops.set(index, scrollContainers.map((el) => el.scrollTop));
    };
    const restoreTabScroll = (index) => {
      const saved = tabScrollTops.get(index);
      scrollContainers.forEach((el, i) => {
        el.scrollTop = saved ? saved[i] : 0;
      });
    };
    // タブを離れたときに片付けたい処理（アクセストークンの表示状態のリセット等）を
    // 登録する場所。タブは隠すだけで DOM を破棄しないため、伏せ字に戻す等の後始末は
    // 明示的に行わないと残り続ける（issue #313 レビュー対応・中-5）。
    const onSettingsTabChangedCallbacks = [];
    // タブを切り替える。切り替え時は現タブのスクロール位置を控え、移動先タブの前回位置
    // （未訪問なら先頭）へ復元する。位置を保ちたい呼び出し元は、同じタブを指定すれば
    // スクロールには触れない（tabChanged が false のときは保存も復元もしない）。
    const activateTab = (nextIndex, options = {}) => {
      if (nextIndex < 0 || nextIndex >= tabButtons.length) return;
      const tabChanged = activeTabIndex !== nextIndex;
      // パネルを差し替える前に控える。hidden にすると中身の高さが変わり、
      // スクロール位置がブラウザ側で丸められてしまうため。
      if (tabChanged) saveTabScroll(activeTabIndex);
      tabButtons.forEach((button, index) => {
        const active = index === nextIndex;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
        button.setAttribute('tabindex', active ? '0' : '-1');
      });
      tabPanels.forEach((panel, index) => {
        panel.hidden = index !== nextIndex;
      });
      activeTabIndex = nextIndex;
      showHelp();
      if (tabChanged) {
        // 保存直後のフッター固定は、タブを移った時点で解除する（B-5: 説明タブに
        // 「保存」が出たまま残らないようにする）。
        footerLocked = false;
        // 併せて保存後の自動クローズも取り消す。固定を解いて「保存後のタブ移動」を
        // 正式に許した以上、移動先を読んでいる最中にパネルごと消えるのは矛盾する。
        // 「保存しました」の表示は残したまま、閉じるタイミングはユーザーに委ねる。
        autoClose.cancel();
        settingsInteractionRevision++;
        onSettingsTabChangedCallbacks.forEach((cb) => cb());
      }
      updateSettingsFooter();
      if (tabChanged) restoreTabScroll(nextIndex);
      if (options.focus) tabButtons[nextIndex].focus();
    };
    // 指定タブへ移動したうえで、目的の入力欄までスクロールしてフォーカスまで運ぶ。
    // tabLink（説明タブの導線）と switchToFieldTab（検証エラー時の誘導）で共有する。
    // 着地できたときだけ true を返す。visibleWhen で隠れている行は focus() も
    // scrollIntoView も効かないため、成功扱いにせず呼び出し側のフォールバックに委ねる。
    const revealSettingsEntry = (entry) => {
      if (!entry || !Number.isInteger(entry.tabIndex)) return false;
      activateTab(entry.tabIndex);
      const input = getEntryInput(entry.id);
      if (!input || !isEntryVisible(entry.id)) return false;
      if (typeof input.scrollIntoView === 'function') input.scrollIntoView({ block: 'center' });
      // 中央に寄せた直後にブラウザ既定のスクロールで位置がずれないよう、
      // フォーカス側のスクロールは抑止する。
      input.focus({ preventScroll: true });
      return true;
    };
    const moveTabFocus = (delta) => {
      const currentIndex = tabButtons.findIndex((button) => button.getAttribute('aria-selected') === 'true');
      const baseIndex = currentIndex >= 0 ? currentIndex : 0;
      activateTab((baseIndex + delta + tabButtons.length) % tabButtons.length, { focus: true });
    };
    tablist.addEventListener('click', (e) => {
      const button = e.target.closest('.settings-tab');
      if (!button || !tablist.contains(button)) return;
      activateTab(Number(button.dataset.tabIndex));
    });
    tablist.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        moveTabFocus(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        moveTabFocus(1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        activateTab(0, { focus: true });
      } else if (e.key === 'End') {
        e.preventDefault();
        activateTab(tabButtons.length - 1, { focus: true });
      }
    });
    for (const { id, tabIndex } of entries) {
      if (!Number.isInteger(tabIndex)) continue;
      const input = modal.querySelector('#' + id);
      if (!input) continue;
      const markDirty = () => {
        const button = tabButtons[tabIndex];
        const tabLabel = settingsTabs[tabIndex] ? settingsTabs[tabIndex].label : '';
        if (!button) return;
        button.classList.add('is-dirty');
        button.setAttribute('aria-label', `${tabLabel}（未保存の変更あり）`);
        updateSettingsFooter();
      };
      input.addEventListener('input', markDirty);
      input.addEventListener('change', markDirty);
    }
    syncDirtyTabs = (changedValues) => {
      const dirtyTabIndices = new Set(entries
        .filter(({ field }) => Object.hasOwn(changedValues, field.key))
        .map(({ tabIndex }) => tabIndex));
      tabButtons.forEach((button, index) => {
        const dirty = dirtyTabIndices.has(index);
        button.classList.toggle('is-dirty', dirty);
        if (dirty) button.setAttribute('aria-label', `${settingsTabs[index].label}（未保存の変更あり）`);
        else button.removeAttribute('aria-label');
      });
      updateSettingsFooter();
    };
    // 保存時の検証エラーで最初の不正欄へ誘導する。tabLink と同じ revealSettingsEntry を
    // 通すので、タブ移動だけでなく着地（中央寄せ＋フォーカス）まで揃う。
    switchToFieldTab = (fieldEl) => {
      const entry = entries.find(({ id }) => fieldEl && fieldEl.id === id);
      revealSettingsEntry(entry);
    };
    // 説明タブ内の移動ボタン（tabLink ブロック）。
    // field 指定があればその入力欄まで運び、無ければ移動先タブのボタンへフォーカスを移す
    // （キーボード操作でも流れが途切れないようにする）。
    // status の確定後に追加されるエラー時の移動ボタンにも同じ導線を使えるよう、
    // モーダル上で委譲する。
    modal.addEventListener('click', (event) => {
      const button = event.target.closest('.settings-content-tablink');
      if (!button) return;
      const targetIndex = Number(button.dataset.tabLinkIndex);
      if (!Number.isInteger(targetIndex)) return;
      const fieldKey = button.dataset.tabLinkField || '';
      const entry = fieldKey
        ? entries.find(({ field }) => field.key === fieldKey)
        : null;
      if (entry && revealSettingsEntry(entry)) return;
      activateTab(targetIndex, { focus: true });
    });
    // 説明タブ内のフォルダを開くボタン（openFolder ブロック・issue #525）。
    // aria-busy で処理中の二重押しを防ぐ（disabled にしないのでフォーカスは残る）。
    modal.addEventListener('click', async (event) => {
      const button = event.target.closest('.settings-content-openfolder-btn');
      if (!button || button.getAttribute('aria-busy') === 'true') return;
      const status = button.parentElement.querySelector('.settings-content-openfolder-status');
      button.setAttribute('aria-busy', 'true');
      // 再押下時に前回の結果が残らないよう、押した直後に消しておく。
      if (status) {
        status.textContent = '';
        status.removeAttribute('data-state');
      }
      let result = null;
      try {
        result = await VKShell.openPath(button.dataset.openFolderPath, button.dataset.openFolderCreate === 'true');
      } catch (_e) {
        result = null;
      }
      button.removeAttribute('aria-busy');
      if (!status) return;
      status.textContent = openFolderResultMessage(result);
      // 色だけに依存させないため、成否は文言でも伝える。
      if (result && result.ok) status.removeAttribute('data-state');
      else status.setAttribute('data-state', 'error');
    });
    // 説明タブの code ブロックと実行時 status ブロックのコピーボタン。
    // status ブロックは「確認中」から確定表示へ中身が更新されるため、後段でイベント委譲する。
    // フィードバックの表示と消灯は同じ 2 プロパティ（textContent / data-state）を
    // 対称に触るので 1 か所に寄せる。state は 'ok' / 'error' / ''（消灯）。
    const setCopyStatus = (status, state) => {
      if (!status) return;
      if (!state) {
        status.textContent = '';
        status.removeAttribute('data-state');
        return;
      }
      // 色だけに依存させないため、成否はテキストでも伝える。
      status.textContent = state === 'ok' ? 'コピーしました' : 'コピーできませんでした';
      if (state === 'ok') status.removeAttribute('data-state');
      else status.setAttribute('data-state', state);
    };
    // code ブロックと実行時 status ブロックで同じコピー処理を使う。status は「確認中」
    // から確定状態へ中身を更新するため、生成済みボタンへの個別配線ではなく、
    // モーダル内のイベント委譲にして更新後も同じ経路へ流す。
    modal.addEventListener('click', async (event) => {
      const button = event.target.closest('.settings-content-copy');
      if (!button) return;
      const wrapper = button.closest('.settings-content-codeblock');
      const status = wrapper ? wrapper.querySelector('.settings-content-copy-status') : null;
      // コピー元は data-* に持たせず DOM のコード本文から取る。表示している内容と
      // 貼られる内容が構造的に一致することを保証するため。
      const codeEl = wrapper ? wrapper.querySelector('.settings-content-code code') : null;
      const text = codeEl ? codeEl.textContent : '';
      let ok = true;
      if (!text) {
        ok = false;
      } else {
        try {
          // navigator.clipboard は file:// では secure context 判定に依存するため使わず、
          // Electron の clipboard を使う。書き込み自体は main プロセスで行い、
          // preload 経由で成否だけを受け取る（issue #268）。
          ok = await VKClipboard.writeText(text);
        } catch (_e) {
          ok = false;
        }
      }
      setCopyStatus(status, ok ? 'ok' : 'error');
      const pending = copyResetTimers.get(button);
      if (pending) clearTimeout(pending);
      copyResetTimers.set(button, setTimeout(() => {
        copyResetTimers.delete(button);
        setCopyStatus(status, '');
      }, 2000));
    });

    // ─── アクセストークンパネル（issue #313） ─────────────────────────────────
    // 初回登録用 URL は既定で伏せておき、「表示」「コピー」ボタンを押した時だけ
    // IPC（settings:api-token-info）で都度取得する。取得のたびに main 側から
    // 最新の値を引くため、再発行後もこの取得経路を通す限り古い値を返さない。
    const apiTokenPanel = modal.querySelector('[data-apitoken-panel]');
    if (apiTokenPanel) {
      const urlValueEl = apiTokenPanel.querySelector('[data-apitoken-url-value]');
      const urlRevealBtn = apiTokenPanel.querySelector('[data-apitoken-url-reveal]');
      const urlCopyBtn = apiTokenPanel.querySelector('[data-apitoken-url-copy]');
      const urlCopyStatusEl = apiTokenPanel.querySelector('[data-apitoken-copy-status]');
      const tokenErrorEl = apiTokenPanel.querySelector('[data-apitoken-error]');
      const reissueBtn = apiTokenPanel.querySelector('[data-apitoken-reissue]');
      const reissueStatusEl = apiTokenPanel.querySelector('[data-apitoken-reissue-status]');
      let sourceRequest = 0;
      refreshMobileUrlSource = async () => {
        if (apiTokenPanel.closest('[role="tabpanel"]')?.hidden) return;
        const request = ++sourceRequest;
        const sourceEl = apiTokenPanel.querySelector('[data-mobile-url-source]');
        const warningEl = apiTokenPanel.querySelector('[data-mobile-url-warning]');
        sourceEl.textContent = '作成元: 確認中…';
        warningEl.hidden = true;
        try {
          const info = await VKIpc.invoke('settings:mobile-url-source');
          if (request !== sourceRequest || !modal.isConnected) return;
          const labels = { configured: '公開 URL の設定', tailscale: 'tailscale serve から自動検出', listener: '待ち受けアドレス' };
          const address = info.source === 'listener' ? new URL(info.origin).hostname : info.origin;
          sourceEl.textContent = `作成元: ${labels[info.source]}（${address}）${info.invalidPublicUrl ? ' 公開 URL の設定が正しくないため使っていません。モバイルページの公開 URL を確認してください。' : ''}`;
          if (info.invalidPublicUrl) {
            sourceEl.insertAdjacentHTML('beforeend', renderSettingsTabContent([
              { type: 'tabLink', tab: 'general', field: 'mobilePublicUrl', label: '公開 URL の設定へ移動' },
            ], tabIndexById));
          }
          let message = '';
          let field = '';
          let label = '';
          if (info.source === 'listener' && info.loopback) {
            message = 'この URL はこのパソコンでしか開けません。スマートフォンで開くには、tailscale serve の公開アドレス（https://〜.ts.net）を「モバイルページの公開 URL」に入力してください。';
            field = 'mobilePublicUrl';
            label = '公開 URL の設定へ移動';
          } else if (info.source !== 'listener' && info.loopback && !info.apiRequireAuthAlwaysRuntime) {
            message = info.apiRequireAuthAlways
              ? '「常にアクセストークン認証を必須にする」はまだ反映されていません。vk-terminals を再起動すると、この URL を開けるようになります。'
              : 'この URL を開くには、「常にアクセストークン認証を必須にする」を有効にして vk-terminals を再起動してください。';
            field = 'apiRequireAuthAlways';
            label = '認証の設定へ移動';
          }
          warningEl.innerHTML = message ? `<div class="settings-content-apitoken-notice"><div class="settings-content-callout" data-tone="warning" role="status"><span class="settings-content-callout-label">注意</span><p class="settings-content-callout-text">${escText(message)}</p></div>${renderSettingsTabContent([{ type: 'tabLink', tab: 'general', field, label }], tabIndexById)}</div>` : '';
          // 認証の案内に続けて、公開 URL の通信方式を案内する。
          const publicUrl = new URL(info.origin);
          const insecurePublicUrl = info.source === 'configured' && isUnencryptedPublicUrl(info.origin)
            && !isLoopbackDisplayValue(publicUrl.hostname.replace(/^\[|\]$/g, ''));
          if (insecurePublicUrl) {
            warningEl.innerHTML += `<div class="settings-content-apitoken-notice">${renderSettingsTabContent([
              { type: 'callout', tone: 'warning', text: 'この公開 URL は暗号化されない http のため、アクセストークンが盗み見られるおそれがあります。https の公開アドレスを「モバイルページの公開 URL」に入力してください。' },
              { type: 'tabLink', tab: 'general', field: 'mobilePublicUrl', label: '公開 URL の設定へ移動' },
            ], tabIndexById)}</div>`;
          }
          warningEl.hidden = !message && !insecurePublicUrl;
        } catch {
          if (request === sourceRequest) sourceEl.textContent = '作成元: 確認できませんでした。タブを開き直してください。';
        }
      };
      onSettingsTabChangedCallbacks.push(() => refreshMobileUrlSource());
      refreshMobileUrlSource();

      let urlRevealed = false;
      let urlCopyResetTimer = null;

      // タブを離れたら、表示中の秘密情報を伏せ字へ戻す（issue #313 レビュー対応・中-5）。
      // 設定モーダルはタブを hidden にするだけで DOM を破棄しないため、これを行わないと
      // 表示したまま別タブへ移って戻った時に伏せ字へ戻らず秘密情報が残り続ける。
      onSettingsTabChangedCallbacks.push(() => {
        if (urlRevealed) {
          urlRevealed = false;
          urlValueEl.textContent = API_TOKEN_MASK_PLACEHOLDER;
          urlRevealBtn.textContent = '表示';
          urlRevealBtn.setAttribute('aria-pressed', 'false');
        }
      });

      const showTokenError = (message) => {
        if (!tokenErrorEl) return;
        tokenErrorEl.textContent = message;
      };
      const clearTokenError = () => showTokenError('');

      // main 側から都度取得する。preload の許可リスト（INVOKE_CHANNELS）に
      // channel が無い場合や IPC 自体が失敗した場合、ここで無言の null を返すと
      // 呼び出し側が何も起きなかったように見えてしまう（issue #313 レビュー対応・
      // 重大-1）。必ずパネル上にエラー文言を出す。
      const fetchApiTokenInfo = async () => {
        try {
          const info = await VKIpc.invoke('settings:api-token-info');
          if (!info || !info.registrationUrl) {
            showTokenError('初回登録用の URL の取得に失敗しました（応答が不正です）。');
            return null;
          }
          clearTokenError();
          return info;
        } catch (e) {
          showTokenError('初回登録用の URL の取得に失敗しました: ' + (e && e.message ? e.message : '不明なエラー'));
          return null;
        }
      };

      if (urlRevealBtn && urlValueEl) {
        urlRevealBtn.addEventListener('click', async () => {
          if (urlRevealed) {
            urlRevealed = false;
            urlValueEl.textContent = API_TOKEN_MASK_PLACEHOLDER;
            urlRevealBtn.textContent = '表示';
            urlRevealBtn.setAttribute('aria-pressed', 'false');
            return;
          }
          const info = await fetchApiTokenInfo();
          if (!info) return;
          urlRevealed = true;
          urlValueEl.textContent = info.registrationUrl;
          urlRevealBtn.textContent = '隠す';
          urlRevealBtn.setAttribute('aria-pressed', 'true');
        });
      }

      if (urlCopyBtn) {
        urlCopyBtn.addEventListener('click', async () => {
          const info = await fetchApiTokenInfo();
          let ok = !!info;
          if (ok) {
            try {
              ok = await VKClipboard.writeText(info.registrationUrl);
            } catch (_e) {
              ok = false;
            }
          }
          setCopyStatus(urlCopyStatusEl, ok ? 'ok' : 'error');
          if (urlCopyResetTimer) clearTimeout(urlCopyResetTimer);
          urlCopyResetTimer = setTimeout(() => {
            urlCopyResetTimer = null;
            setCopyStatus(urlCopyStatusEl, '');
          }, 2000);
        });
      }

      if (reissueBtn) {
        reissueBtn.addEventListener('click', () => {
          // OS ネイティブの window.confirm() ではなく、アプリ内モーダルで確認する
          // （issue #313 レビュー対応・重大-3。理由は openReissueTokenConfirmDialog 定義を参照）。
          openReissueTokenConfirmDialog(async () => {
            let result;
            try {
              result = await VKIpc.invoke('settings:reissue-api-token');
            } catch (e) {
              result = { ok: false, error: e.message };
            }
            if (result && result.ok) {
              if (reissueStatusEl) {
                reissueStatusEl.textContent = '再発行しました。登録済みだった端末は使えなくなります。';
                reissueStatusEl.removeAttribute('data-state');
              }
              // 表示中だった値は古いトークンのままにしない。
              if (urlRevealed && result.registrationUrl) {
                urlValueEl.textContent = result.registrationUrl;
              }
              // 永続化に成功した以上、以前表示していた「保存に失敗した」警告は消してよい。
              if (result.persisted) {
                const persistWarning = apiTokenPanel.querySelector('[data-tone="warning"]');
                if (persistWarning) persistWarning.remove();
              }
            } else if (reissueStatusEl) {
              reissueStatusEl.textContent = 'エラー: ' + (result && result.error ? result.error : '不明なエラー');
              reissueStatusEl.setAttribute('data-state', 'error');
            }
          });
        });
      }
    }

    // createWindow() より API 起動が後なので、設定パネルを極端に早く開くと「確認中」に
    // なる。確定前に限って軽量 IPC を 250ms ごとに最大 20 回（5 秒）取り直し、
    // 確定時・上限到達時・close() のいずれかで止める。
    const statusElement = modal.querySelector('[data-status-source="apiServer"]');
    if (statusElement && desc.apiServerStatus && desc.apiServerStatus.phase === 'pending') {
      let pollCount = 0;
      let pollInFlight = false;
      const apiHostEntry = entries.find(({ field }) => field.key === 'apiHost');
      const applyApiServerStatus = (status) => {
        const current = modal.querySelector('[data-status-source="apiServer"]');
        if (!current) {
          stopApiServerStatusPolling();
          return;
        }
        const presentation = getApiServerStatusPresentation(status);
        const body = current.querySelector('.settings-content-status-body');
        current.dataset.tone = presentation.tone;
        if (body) {
          const nextBody = document.createElement('div');
          nextBody.innerHTML = renderApiServerStatusBody(presentation, apiHostEntry?.tabIndex);
          if (body.innerHTML.trim() !== nextBody.innerHTML.trim()) body.replaceChildren(...nextBody.childNodes);
          if (status && status.phase === 'pending') {
            if (body.getAttribute('aria-busy') !== 'true') body.setAttribute('aria-busy', 'true');
          } else {
            if (body.hasAttribute('aria-busy')) body.removeAttribute('aria-busy');
          }
        }
        if (!status || status.phase !== 'pending') stopApiServerStatusPolling();
      };
      const refreshApiServerStatus = async () => {
        if (pollInFlight) return;
        pollInFlight = true;
        pollCount += 1;
        try {
          const nextStatus = await VKIpc.invoke('settings:api-server-status');
          if (!modal.isConnected) return;
          const settledStatus = nextStatus && nextStatus.phase !== 'pending'
            ? nextStatus
            : (pollCount >= 20 ? { phase: 'unavailable' } : nextStatus);
          applyApiServerStatus(settledStatus);
        } catch (_e) {
          if (!modal.isConnected) return;
          // 一時的な取得失敗でも上限までは確認中を維持する。上限では行き止まりを避ける
          // 案内に切り替え、同期 I/O を伴う main 側の状態取得を止める。
          if (pollCount >= 20) {
            applyApiServerStatus({ phase: 'unavailable' });
          }
        } finally {
          pollInFlight = false;
        }
      };
      apiServerStatusPollTimer = setInterval(refreshApiServerStatus, 250);
    }

    // ─── 表ブロック・一括切り替えボタン（issue #380） ─────────────────────────
    // fieldValue セルの再計算・savedValue セルの取得・applyButton の状態更新・
    // 「未保存」注記の更新デバウンスをまとめて配線する。
    refreshSettingsContentTables = (values) => {
      const currentValues = values || getCurrentSettingValues();
      modal.querySelectorAll('[data-fieldvalue-key]').forEach((td) => {
        // password 型はマスク済み固定表示のまま動かさない（renderSettingsTableCellHtml が
        // data-fieldvalue-map を持たせていないので、そもそも書き換える材料が無い）。
        if (td.dataset.fieldvalueMasked === 'true') return;
        const key = td.dataset.fieldvalueKey;
        let map = [];
        try {
          map = JSON.parse(td.dataset.fieldvalueMap || '[]');
        } catch (_e) {
          map = [];
        }
        // 素の [] アクセスはプロトタイプ継承プロパティを拾うため getOwnFieldValue を通す
        // （renderSettingsTableCellHtml の初期描画と同じ判断・安藤のレビュー指摘）。
        td.innerHTML = renderSettingsFieldValueCellBody(getOwnFieldValue(currentValues, key), map);
      });
    };

    // 対象欄として扱ってよいか（issue #380）。無効化中（disabledWhen）・非表示
    // （visibleWhen で隠れている）・type: 'password'（マスク対象）のいずれかに該当する
    // 欄は一括切り替えの対象から外す。判定はこの 1 箇所へ集約し、確認ダイアログの
    // 件数計算・実際の書き込み・aria-disabled の判定のすべてがここを通る
    // （安藤のセキュリティレビュー指摘: 非表示の欄は disabled 判定をすり抜けて書き込め、
    // pattern 検証も非表示中は素通りするため、書き込み自体をここで止める必要がある）。
    const isApplyTarget = (entry) => (
      !!entry
      && entry.field.type !== 'password'
      && entry.field.key !== INTERNAL_BROWSER_HOME_KEY
      && isEntryVisible(entry.id)
      && !isEntryDisabled(entry.id)
    );

    // 一括切り替えの 1 件（set）が、対象フィールドへ実際にセットする「次の値」を求める。
    // boolean は checked 判定用の真偽値、それ以外は value 比較・代入用の文字列を返す。
    // 確認ダイアログの要否判定（willOverwrite）と実際の書き込み
    // （applySettingsContentTableTargets）で判定基準がずれないよう 1 箇所へ集約する
    // （boolean 欄へ value: null を指定すると "false" !== "" で常に確認ダイアログが
    // 出ていた不具合の再発防止・安藤のレビュー指摘）。
    const resolveApplySetNextValue = (field, rawValue) => {
      if (field.type === 'boolean') {
        return rawValue === true || rawValue === 'true';
      }
      return String((rawValue === null || rawValue === undefined) ? '' : rawValue);
    };

    // savedValue セルは「設定ファイルに実際に保存されている値」を表すため、入力のたびに
    // 取り直す必要は無い（入力しても保存するまでファイルは変わらない）。開いたときと
    // 再試行ボタンを押したときにだけ IPC（settings:content-table-saved-value）へ問い合わせる。
    // 行数の多い表でも 1 回の invoke にまとめる（main.js 側の直列 I/O でアプリごと
    // 固まるのを防ぐ・安藤のセキュリティレビュー指摘）。
    // tableId → 問い合わせ中の td 集合。一括切り替えボタンを「確認中のセルが残っている間は
    // 待たせる」ための判定に使う。key ではなく td を単位にするのは、同じ key を参照する
    // セルが同じ表に複数あっても、片方が完了しただけで busy が解けないようにするため。
    const pendingSavedValueByTable = new Map();
    const markSavedValuePending = (tableId, td, pending) => {
      if (!tableId) return;
      if (!pendingSavedValueByTable.has(tableId)) pendingSavedValueByTable.set(tableId, new Set());
      const tds = pendingSavedValueByTable.get(tableId);
      if (pending) tds.add(td);
      else tds.delete(td);
    };
    const renderSavedValueCellError = (td, onRetry) => {
      td.textContent = '';
      const errText = document.createElement('span');
      errText.textContent = '取得できません';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'settings-content-table-retry';
      retryBtn.textContent = '再試行';
      retryBtn.addEventListener('click', onRetry);
      td.appendChild(errText);
      td.appendChild(document.createTextNode(' '));
      td.appendChild(retryBtn);
    };
    // 複数セル分をまとめて 1 回の IPC 呼び出しで取得する。再試行は対象を 1 件に絞った
    // 同じ経路を通す（バッチ IPC 自体は 1 件でも複数件でも同じ形）。
    const fetchSavedValues = async (tds) => {
      if (tds.length === 0) return;
      tds.forEach((td) => {
        // 再試行ボタン押下時、非同期処理の直前でセルの中身を丸ごと置き換えるとボタン
        // 自身が DOM から消えてフォーカスが body へ落ちる（植草さんの指摘）。フォーカスが
        // このセルの中にあるときだけ、消える前に td 自身（レンダリング時に付与した
        // tabindex="-1"）へ退避させる。自動起動時（フォーカスがまだ他所にある）は
        // 何もしないので、開いた直後にフォーカスを奪うことはない。
        if (td.contains(document.activeElement)) {
          td.focus({ preventScroll: true });
        }
        const wrap = td.closest('.settings-content-table-wrap');
        markSavedValuePending(wrap ? wrap.id : '', td, true);
        td.textContent = '確認中…';
        td.setAttribute('aria-busy', 'true');
      });
      updateSettingsApplyButtons();

      const keys = tds.map((td) => td.dataset.savedvalueKey);
      let resultMap;
      try {
        resultMap = await VKIpc.invoke('settings:content-table-saved-value', keys);
      } catch (e) {
        // main 側（resolveSavedFieldValues）が Object.create(null) を返すのに合わせ、
        // フォールバックも同じ形にする（安藤のレビュー指摘。到達経路は無いが意図を揃える）。
        resultMap = Object.create(null);
        const error = e && e.message;
        keys.forEach((key) => { resultMap[key] = { ok: false, error }; });
      }
      // 取得中にモーダルが閉じられていたら、切り離し済みの DOM へは反映しない。
      if (!modal.isConnected) return;

      tds.forEach((td) => {
        const key = td.dataset.savedvalueKey;
        const wrap = td.closest('.settings-content-table-wrap');
        markSavedValuePending(wrap ? wrap.id : '', td, false);
        td.removeAttribute('aria-busy');
        const result = resultMap ? resultMap[key] : null;
        if (result && result.ok) {
          const value = result.value;
          td.textContent = (value === null || value === undefined || value === '')
            ? SETTINGS_CONTENT_TABLE_EMPTY_VALUE_LABEL
            : String(value);
        } else {
          // 失敗したセルだけに留める（表全体は止めない）。「取得できません」＋再試行ボタン。
          renderSavedValueCellError(td, () => fetchSavedValues([td]));
        }
      });
      updateSettingsApplyButtons();
    };
    // 保存成功後、表内の savedValue セル全部を取り直す（フックの実体。保存ハンドラから
    // 呼ばれる。issue #380 安藤のレビュー指摘）。
    refreshSettingsContentSavedValues = () => (
      fetchSavedValues(Array.from(modal.querySelectorAll('[data-savedvalue-key]')))
    );

    // applyButton の aria-disabled（対象が全件無効化・非表示・マスク対象の場合）と
    // aria-busy（リンクした表の savedValue セルが確認中の場合）を、対象欄の状態から
    // 再計算する。
    updateSettingsApplyButtons = () => {
      modal.querySelectorAll('.settings-content-apply-button').forEach((button) => {
        let sets = [];
        try {
          sets = JSON.parse(button.dataset.applySets || '[]');
        } catch (_e) {
          sets = [];
        }
        const foundEntries = sets
          .map((set) => entries.find(({ field }) => field.key === set.key))
          .filter((entry) => entry !== undefined);
        const allIneligible = foundEntries.length === 0 || foundEntries.every((entry) => !isApplyTarget(entry));
        const reasonEl = button.parentElement
          ? button.parentElement.querySelector('.settings-content-table-action-reason')
          : null;
        if (allIneligible) {
          button.setAttribute('aria-disabled', 'true');
          if (reasonEl) {
            reasonEl.hidden = false;
            reasonEl.textContent = '対象の項目がすべて無効化されているため使用できません';
          }
        } else {
          button.removeAttribute('aria-disabled');
          if (reasonEl) reasonEl.hidden = true;
        }

        // 表の直下（previousElementSibling）に置かれた表とだけ紐付ける（issue #380
        // decision-record）。表を伴わない単独ボタンは busy 判定の対象外。表と
        // ボタンの間に「未保存」注記（.settings-content-table-livehint）が挟まる
        // ことがあるため、1 つだけ読み飛ばして表を探す。
        // フェード用の外側の箱（.settings-content-table-fade）が
        // .settings-content-table-wrap を包んでいるため（issue #380 安藤の実測指摘・
        // フェードがスクロールに追従してセルの文字を分断する不具合の修正）、直前の
        // 兄弟要素は外側の箱になる。id を持つのは内側の .settings-content-table-wrap の
        // ままなので、querySelector で潜って取る。
        const actionsEl = button.closest('.settings-content-table-actions');
        let prevEl = actionsEl ? actionsEl.previousElementSibling : null;
        if (prevEl && prevEl.classList.contains('settings-content-table-livehint')) {
          prevEl = prevEl.previousElementSibling;
        }
        const linkedTableWrap = prevEl && prevEl.classList.contains('settings-content-table-fade')
          ? prevEl.querySelector('.settings-content-table-wrap')
          : null;
        const linkedTableId = linkedTableWrap ? linkedTableWrap.id : '';
        const pendingTds = linkedTableId ? pendingSavedValueByTable.get(linkedTableId) : null;
        if (pendingTds && pendingTds.size > 0) {
          button.setAttribute('aria-busy', 'true');
        } else {
          button.removeAttribute('aria-busy');
        }
      });
    };

    // 「未保存」注記（.settings-content-table-livehint）は 300ms デバウンスしてから
    // 1 回だけ更新する。セルごとに aria-live を付けず、この 1 か所へ読み上げ通知を
    // 集約するための仕組み（一括切り替えで複数欄が同時に変わっても読み上げが重ならない）。
    scheduleSettingsContentTableLivehint = () => {
      clearContentTableLivehintTimer();
      contentTableLivehintTimer = setTimeout(() => {
        contentTableLivehintTimer = null;
        if (!modal.isConnected) return;
        const dirty = tabButtons.some((button) => button.classList.contains('is-dirty'));
        modal.querySelectorAll('.settings-content-table-livehint').forEach((el) => {
          el.hidden = !dirty;
        });
      }, 300);
    };

    // 一括切り替えボタンの本体。press 直後は保存せず、対象の入力欄へ値をセットして
    // 既存の input/change イベント経路（markDirty・applyFieldState・pattern 再検証）に
    // 乗せるだけにする。対象は isApplyTarget を対象ごとにその場で取り直しながら判定する
    // （直前の書き込みで連動して無効化・非表示になる欄があるため、事前に一括で確定させず、
    // 迂回せず最初から対象外にする）。
    const applySettingsContentTableTargets = (button, sets) => {
      const currentActiveIndex = tabButtons.findIndex((b) => b.getAttribute('aria-selected') === 'true');
      let appliedCount = 0;
      const changedEntries = [];
      for (const set of sets) {
        const entry = entries.find(({ field }) => field.key === set.key);
        if (!isApplyTarget(entry)) continue;
        const input = getEntryInput(entry.id);
        if (!input) continue;
        const nextValue = resolveApplySetNextValue(entry.field, set.value);
        if (entry.field.type === 'boolean') {
          setEntryStoredValue(entry.field, input, nextValue);
        } else {
          const previousValue = input.value;
          setEntryStoredValue(entry.field, input, nextValue);
          // number / select はブラウザが受理しない値（非数値・未知の選択肢）を書き込むと
          // 黙って空文字・未選択へ落ちる。書き込んだ直後に読み直し、意図どおり入らなかった
          // 場合は値を元へ戻したうえで対象外（skippedCount）へ回す。型に合わない値を
          // 「切り替えました」と誤報告しない・欄の見た目を空のまま残さないための対応
          // （安藤のレビュー指摘）。
          if (getEntryStoredValue(entry.field, input) !== nextValue) {
            input.value = previousValue;
            continue;
          }
        }
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new Event('change'));
        appliedCount += 1;
        changedEntries.push(entry);
      }

      // 今見ているタブ内で変わった行だけを一時的にフラッシュする。アニメーションは
      // prefers-reduced-motion を CSS 側で尊重する（renderer/style.css 参照）。タイマーは
      // モーダルを閉じるときに clearFlashResetTimers() でまとめて片付ける。
      changedEntries
        .filter((entry) => entry.tabIndex === currentActiveIndex)
        .forEach((entry) => {
          const row = getEntryRow(entry.id);
          if (!row) return;
          row.classList.add('settings-content-table-flash');
          const timerId = setTimeout(() => {
            flashResetTimers.delete(timerId);
            row.classList.remove('settings-content-table-flash');
          }, 300);
          flashResetTimers.add(timerId);
        });

      const skippedCount = sets.length - appliedCount;
      // 「変更できない状態」は無効化中・非表示の欄にしか当てはまらない。password 欄
      // （isApplyTarget が除外）は普通に編集できる欄だし、型不一致（number への非数値・
      // select の未知の選択肢）も欄自体は変更可能で今回のセット内容が受理されなかった
      // だけなので、理由を問わない中立な言い回しにする（植草さんのレビュー指摘）。
      const summary = skippedCount > 0
        ? `${appliedCount}件の設定を切り替えました（${skippedCount}件は対象外です。無効化中・非表示・保護対象の項目や、反映できない値だったため）。保存するには「保存」を押してください。`
        : `${appliedCount}件の設定を切り替えました。保存するには「保存」を押してください。`;
      showGenericToast(summary);
    };

    modal.querySelectorAll('.settings-content-apply-button').forEach((button) => {
      button.addEventListener('click', () => {
        if (button.getAttribute('aria-disabled') === 'true' || button.getAttribute('aria-busy') === 'true') return;
        let sets = [];
        try {
          sets = JSON.parse(button.dataset.applySets || '[]');
        } catch (_e) {
          sets = [];
        }
        // 押した時点のスナップショットで、確認ダイアログを挟むかどうかと表示件数を決める。
        // 実際の書き込みは applySettingsContentTableTargets 側で対象ごとに状態を取り直す
        // ため、連動で状態が変わるケースでは適用結果の件数と多少ずれうる（許容する）。
        const eligible = sets
          .map((set) => ({ set, entry: entries.find(({ field }) => field.key === set.key) }))
          .filter(({ entry }) => isApplyTarget(entry));
        if (eligible.length === 0) return; // ボタンは aria-disabled のはずだが念のための保険

        const willOverwrite = eligible.some(({ set, entry }) => {
          const input = getEntryInput(entry.id);
          if (!input) return false;
          const nextValue = resolveApplySetNextValue(entry.field, set.value);
          const currentValue = getEntryStoredValue(entry.field, input);
          return currentValue !== nextValue;
        });

        const doApply = () => applySettingsContentTableTargets(button, sets);

        if (willOverwrite) {
          const template = button.dataset.applyConfirmTemplate || '';
          const message = template.replace('{count}', String(eligible.length));
          openApplyContentTableConfirmDialog(message, doApply);
        } else {
          doApply();
        }
      });
    });

    // 横スクロール領域（.settings-content-table-wrap）のキーボード操作（issue #380
    // 麗美の実機確認指摘）。tabindex="0" で Tab 到達はできても、Chromium は
    // overflow-x だけを持つフォーカス可能要素に既定のキーボードスクロールを割り当てない
    // ため、到達しても隠れた列を読む手段が無かった（マウスホイールでは実際にスクロール
    // できており、実装そのものは機能している）。ArrowLeft/ArrowRight で少しずつ、
    // Home/End で両端へ移動できるようにする。
    modal.addEventListener('keydown', (event) => {
      // event.target は「今フォーカスしている要素」そのもの。closest() で祖先まで
      // 拾わないのは、ラッパー内の子（再試行ボタン等、実際にフォーカスを持てる要素）に
      // フォーカスがあるときはこの分岐を素通りさせ、表の外・入力欄・ボタンでの
      // キー操作を奪わないため（「スクロール領域自体にフォーカスがあるときだけ」）。
      const wrap = event.target;
      if (!(wrap instanceof HTMLElement) || !wrap.classList.contains('settings-content-table-wrap')) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
      // 収まりきっている表（スクロールの必要が無い）では既定動作に任せ、キー操作を
      // 飲み込まない。Tab はそもそもこの 4 キーに含まれないため常に素通しされる。
      if (wrap.scrollWidth <= wrap.clientWidth) return;
      if (event.key === 'ArrowLeft') wrap.scrollLeft -= SETTINGS_CONTENT_TABLE_SCROLL_STEP;
      else if (event.key === 'ArrowRight') wrap.scrollLeft += SETTINGS_CONTENT_TABLE_SCROLL_STEP;
      else if (event.key === 'Home') wrap.scrollLeft = 0;
      else wrap.scrollLeft = wrap.scrollWidth;
      event.preventDefault();
    });

    // savedValue セルの初期取得は、updateSettingsApplyButtons の実体（上の代入）より
    // 後ろで蹴る。ここより前で呼ぶと fetchSavedValues 内の呼び出しが代入前の no-op
    // スタブを掴んだままになり、初回だけ aria-busy が反映されない（安藤のレビュー指摘）。
    fetchSavedValues(Array.from(modal.querySelectorAll('[data-savedvalue-key]')));

    updateSettingsApplyButtons();
    if (restartTabIndex > 0) activateTab(restartTabIndex);
    updateSettingsFooter();
  }

  // password の表示/非表示トグル
  modal.querySelectorAll('.settings-reveal').forEach(rev => {
    rev.addEventListener('click', () => {
      const input = modal.querySelector('#' + rev.dataset.target);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      rev.textContent = show ? '🙈' : '👁';
    });
  });

  // フィールド形式とディスクリプタの pattern を保存前に検証する。
  const validatable = entries.filter(
    ({ field }) => field.type === 'http-url' || (typeof field.pattern === 'string' && field.pattern !== '')
  );
  const isFieldValueValid = (field, input) => {
    const value = getEntryStoredValue(field, input);
    return (field.type !== 'http-url' || normalizeOptionalHttpUrl(value) !== null)
      && isPatternValid(field.pattern, value);
  };

  // 1 フィールドの検証結果を DOM に反映する。valid かどうかを返す。
  // - valid: aria-invalid を外し、エラー文をクリア（赤枠も CSS 側で解除される）。
  // - invalid: aria-invalid="true" を付与し、invalidMessage（無ければ汎用文）を表示。
  //   invalidMessage は textContent で流し込むため HTML として解釈されない（XSS 安全）。
  // 必須の未入力で付けた aria-invalid（data-required-invalid）は pattern 検証では外さない。
  // 外すのは syncRequiredState の役目。
  const clearInvalidMark = (input) => {
    if (input.dataset.requiredInvalid !== 'true') input.removeAttribute('aria-invalid');
  };
  const applyFieldValidity = (field, id) => {
    const input = getEntryInput(id);
    const errEl = modal.querySelector('#' + id + '-error');
    if (!input) return true;
    if (!isEntryVisible(id) || isEntryDisabled(id)) {
      clearInvalidMark(input);
      if (errEl) errEl.textContent = '';
      return true;
    }
    const valid = isFieldValueValid(field, input);
    if (valid) {
      clearInvalidMark(input);
      if (errEl) errEl.textContent = '';
    } else {
      input.setAttribute('aria-invalid', 'true');
      if (errEl) errEl.textContent = field.invalidMessage || '入力形式が正しくありません';
    }
    return valid;
  };

  // エラー表示を一旦消す（保存時の再判定前リセットに使う）。
  const clearFieldValidity = (field, id) => {
    const input = getEntryInput(id);
    const errEl = modal.querySelector('#' + id + '-error');
    if (input) clearInvalidMark(input);
    if (errEl) errEl.textContent = '';
  };

  const disabledFieldValues = new Map();
  const applyFieldState = () => {
    const values = getCurrentSettingValues();
    for (const { field, id } of entries) {
      const row = getEntryRow(id);
      const input = getEntryInput(id);
      if (!row || !input) continue;
      const visible = isFieldVisible(field, values);
      const disabled = visible && isFieldDisabled(field, values);
      row.hidden = !visible;
      row.classList.toggle('settings-row-disabled', disabled);

      const reason = modal.querySelector('#' + id + '-disabled-reason');
      if (disabled) {
        if (!isEntryDisabled(id)) {
          disabledFieldValues.set(id, { value: getEntryStoredValue(field, input) });
        }
        input.setAttribute('aria-disabled', 'true');
        if (reason) {
          reason.hidden = false;
        }
        clearFieldValidity(field, id);
      } else {
        input.removeAttribute('aria-disabled');
        disabledFieldValues.delete(id);
        if (reason) reason.hidden = true;
        if (!visible) clearFieldValidity(field, id);
      }
      syncRequiredState(field, id, values);
      syncEntryDescribedBy(id);
    }
    // 区分（issue #421）: 中の項目がすべて隠れたら、見出し・説明文・区切り線も残さず区分ごと隠す。
    for (const sectionEl of modal.querySelectorAll('fieldset.settings-section')) {
      sectionEl.hidden = !sectionEl.querySelector('.settings-row:not([hidden])');
    }
    // 先頭の区分が隠れても、表示中の最初の区分（手前に表示中の項目が無いもの）は区切り線なしにする。
    for (const groupEl of modal.querySelectorAll('fieldset.settings-group')) {
      let hasVisibleBefore = false;
      for (const child of groupEl.children) {
        if (child.matches('fieldset.settings-section')) {
          child.classList.toggle('settings-section-first', !child.hidden && !hasVisibleBefore);
          if (!child.hidden) hasVisibleBefore = true;
        } else if (child.matches('.settings-row') && !child.hidden) {
          hasVisibleBefore = true;
        }
      }
    }
    // 表ブロック・一括切り替えボタン（issue #380）も、入力欄の表示・無効化と同じ
    // 発火点（applyFieldState）で再計算する。useTabbedSettings が false のときは
    // no-op（宣言側の既定値のまま）。
    refreshSettingsContentTables(values);
    updateSettingsApplyButtons();
    scheduleSettingsContentTableLivehint();
  };

  // 表示中の欄に pattern 違反が残っているか。DOM の aria-invalid ではなく値から判定する。
  // 各欄の再検証リスナはこの下で登録されており、同じ input イベントでは onEntryEdited の
  // 方が先に走るため、この時点の aria-invalid は 1 打鍵ぶん古い。値を見れば登録順に
  // 依存しない。非表示・無効の欄は applyFieldValidity 同様に検証対象から外す。
  const isInvalidVisibleEntry = ({ field, id }) => {
    const input = getEntryInput(id);
    if (!input || !isEntryVisible(id) || isEntryDisabled(id)) return false;
    return !isFieldValueValid(field, input);
  };

  // 部分成功の内訳は次の保存結果まで保持し、形式エラーは修正に合わせて消す。
  const clearStaleSettingsMessage = () => {
    if (!validatable.some(isInvalidVisibleEntry)) settingsValidationMessage = '';
    if (settingsSaveMessage.kind === 'ok' || settingsSaveMessage.kind === 'err') {
      settingsSaveMessage = { text: '', kind: '' };
    }
    renderSettingsMessages();
  };

  // 保存後にユーザーが操作を続けているならパネルを勝手に閉じない、という原則は
  // タブ移動（activateTab）だけでなく同じタブに留まったままの編集にも要る。適用しないと
  // 「保存 → 続けて編集 → 2.5 秒で消えて編集が失われる」「保存 → 不正値で再保存 →
  // エラーを出したまま消える」が起きる。タブ表示のときしか動かない markDirty ではなく、
  // 全モードで動くこのループに寄せる。
  const onEntryEdited = () => {
    autoClose.cancel();
    settingsInteractionRevision++;
    settingsChangesRevision++;
    // 保存直後のフッター固定は、編集を始めた時点で理由（押した直後にボタンが
    // 並び替わるのを防ぐ）が消える。
    unlockSettingsFooter();
    // 表示中の欄が変わると「不正な欄が残っているか」の答えも変わるので、
    // 総括メッセージの判定より先に表示状態を更新しておく。
    applyFieldState();
    clearStaleSettingsMessage();
  };
  // aria-disabled はフォーカス順を保つ代わりにブラウザ標準では編集を止めないため、
  // 操作イベントを JavaScript で遮断する。万一 input/change が発火しても退避値へ戻し、
  // 条件再評価や dirty 化より前で止める。
  for (const { field, id } of entries) {
    const input = getEntryInput(id);
    if (!input) continue;
    const blockDisabledPointer = (event) => {
      if (!isEntryDisabled(id)) return;
      event.preventDefault();
      if (event.type === 'mousedown') input.focus();
    };
    input.addEventListener('mousedown', blockDisabledPointer);
    input.addEventListener('click', blockDisabledPointer);
    input.addEventListener('beforeinput', (event) => {
      if (isEntryDisabled(id)) event.preventDefault();
    });
    input.addEventListener('keydown', (event) => {
      if (!isEntryDisabled(id) || event.key === 'Tab') return;
      const copyShortcut = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c';
      // キャレット移動キーを許可するのは text 系 input と textarea だけ。select では
      // 同じキーが選択値を変えるため、Tab とコピー以外をすべて遮断する。
      // number も矢印キーで値が変わるため、キャレット移動キーを含めて遮断する。
      const textInputTypes = ['text', 'search', 'tel', 'url', 'email', 'password'];
      const hasTextCaret = input.tagName === 'TEXTAREA'
        || (input.tagName === 'INPUT' && textInputTypes.includes(input.type));
      const textNavigation = hasTextCaret
        && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key);
      if (!copyShortcut && !textNavigation) event.preventDefault();
    });
    const restoreDisabledValue = (event) => {
      if (!isEntryDisabled(id)) return;
      const snapshot = disabledFieldValues.get(id);
      if (snapshot) {
        setEntryStoredValue(field, input, snapshot.value);
      }
      event.stopImmediatePropagation();
    };
    input.addEventListener('input', restoreDisabledValue);
    input.addEventListener('change', restoreDisabledValue);
    input.addEventListener('input', onEntryEdited);
    input.addEventListener('change', onEntryEdited);
  }
  applyFieldState();

  // apiHost はその場で認証要否の案内を出す（issue #313）。保存・再起動して初めて
  // 気づく流れを避けるため、入力のたびに即時判定する。
  const apiHostEntryForNotice = entries.find(({ field }) => field.key === 'apiHost');
  if (apiHostEntryForNotice) {
    const apiHostInput = getEntryInput(apiHostEntryForNotice.id);
    const apiHostNoticeEl = modal.querySelector('#' + apiHostEntryForNotice.id + '-notice');
    if (apiHostInput && apiHostNoticeEl) {
      const applyApiHostNotice = () => {
        const notice = getApiHostAuthNotice(apiHostInput.value);
        if (!notice) {
          apiHostNoticeEl.hidden = true;
          apiHostNoticeEl.textContent = '';
          apiHostNoticeEl.removeAttribute('data-tone');
          return;
        }
        apiHostNoticeEl.hidden = false;
        apiHostNoticeEl.textContent = notice.text;
        apiHostNoticeEl.setAttribute('data-tone', notice.tone);
      };
      applyApiHostNotice();
      apiHostInput.addEventListener('input', applyApiHostNotice);
    }
  }

  // "優しく遅らせ、素早く許す": 打鍵中は警告せず blur で初回検証。エラーが付いた後だけ
  // input イベントで再検証し、valid になれば即解除する。
  for (const { field, id } of validatable) {
    const input = getEntryInput(id);
    if (!input) continue;
    input.addEventListener('blur', () => { applyFieldValidity(field, id); });
    // 打鍵中の再検証は次の 2 条件のどちらかのときだけ行う。
    // hasErrorText: 形式エラー文が出ている（全文を消して空にしたとき、エラー文を即座に消すため。onEntryEdited が先に
    //   必須の印を付けても、エラー文の有無で判定するので再検証される）。エラー文の要素は text・number・combo にしか無い。
    // patternInvalid: 必須の未入力ではない赤枠（pattern の形式エラー）が付いている（エラー文の要素が無い欄種向け）。
    // 必須の未入力欄への 1 文字目は、エラー文も無く赤枠は必須由来（data-required-invalid）なので、どちらも成り立たず再検証されない。
    const errEl = modal.querySelector('#' + id + '-error');
    input.addEventListener('input', () => {
      const hasErrorText = errEl !== null && errEl.textContent !== '';
      const patternInvalid = input.getAttribute('aria-invalid') === 'true' && input.dataset.requiredInvalid !== 'true';
      if (hasErrorText || patternInvalid) applyFieldValidity(field, id);
    });
  }

  showHelp();
  const focusEntry = entries.find(({ field }) => field.key === focusFieldKey);
  if (focusEntry && isEntryVisible(focusEntry.id)) {
    const input = getEntryInput(focusEntry.id);
    switchToFieldTab(input);
    if (!useTabbedSettings) input?.focus();
  }

  const savedFieldValues = getCurrentSettingValues();
  const getChangedSettingValues = (values = getCurrentSettingValues()) => Object.fromEntries(Object.entries(values)
    .filter(([key, value]) => value !== savedFieldValues[key]));
  let settingsSaveQueue = Promise.resolve();
  let pendingSettingsSaves = 0;
  let helpFlowPending = false;
  let settingsSaveMessage = { text: '', kind: '' };
  let settingsValidationMessage = '';

  function renderSettingsMessages() {
    const text = [settingsSaveMessage.text, settingsValidationMessage].filter(Boolean).join(' ');
    const tone = (settingsValidationMessage || settingsSaveMessage.kind === 'partial') ? 'err' : settingsSaveMessage.kind;
    if (msg.textContent !== text) msg.textContent = text;
    msg.className = tone ? 'settings-msg ' + tone : 'settings-msg';
  }

  function showSettingsSaveMessage(text, kind = '') {
    settingsSaveMessage = { text, kind };
    renderSettingsMessages();
  }

  async function waitForSettingsSaves() {
    // 応答待ち中に追加された予約も、最後の応答が反映されるまで待つ。
    let result = true;
    while (pendingSettingsSaves > 0) result = await settingsSaveQueue;
    return result;
  }

  function showUnsavedHelpMessage(text = '追加の編集が保存されていません。もう一度保存してください。') {
    settingsValidationMessage = text;
    if (settingsSaveMessage.kind === 'partial') renderSettingsMessages();
    else showSettingsSaveMessage('');
  }

  function showHelpRetryMessage() {
    showUnsavedHelpMessage('設定を保存してから、使い方・ヘルプで開き直してください。');
  }

  async function saveSettings({ keepOpen = false } = {}) {
    autoClose.cancel();
    const values = getCurrentSettingValues();
    const invalidEntries = validatable.filter(isInvalidVisibleEntry);
    const interactionRevision = settingsInteractionRevision;
    pendingSettingsSaves++;
    // 押下時の入力と検証結果を保持し、先行応答を反映した比較元から差分を出す。
    const pending = settingsSaveQueue.then(() => persistSettingsChanges({
      keepOpen, values, invalidEntries,
      canAutoClose: () => settingsSaveQueue === pending && !helpFlowPending && settingsInteractionRevision === interactionRevision,
    })).catch(error => {
      if (!autoClose.isClosed) showSettingsSaveMessage('エラー: ' + error.message, 'err');
      return false;
    }).finally(() => {
      pendingSettingsSaves--;
    });
    latestSettingsSave = settingsSaveQueue = pending;
    if (!keepOpen) return (await pending) === true;

    const saved = await pending;
    const queueResult = await waitForSettingsSaves();
    autoClose.cancel();
    if (autoClose.isClosed) return 'interrupted';
    if (saved === 'invalid' || queueResult === 'invalid') return 'invalid';
    if (!saved || !queueResult) return false;
    if (Object.keys(getChangedSettingValues()).length > 0) {
      if (isHelpTabHidden()) showHelpRetryMessage();
      else showUnsavedHelpMessage();
      return 'interrupted';
    }
    return true;
  }

  function validateSettingsSnapshot(values, invalidEntries) {
    if (invalidEntries.length > 0) {
      const currentValues = getCurrentSettingValues();
      let firstInvalid = null;
      // 予約後に編集された欄に、古い入力のエラーやフォーカスを戻さない。
      for (const { field, id } of invalidEntries) {
        if (currentValues[field.key] !== values[field.key] || applyFieldValidity(field, id)) continue;
        firstInvalid ??= getEntryInput(id);
      }
      settingsValidationMessage = firstInvalid ? '入力内容に問題があります'
        : '保存時の入力内容に問題がありました。現在の内容を確認して保存してください。';
      if (settingsSaveMessage.kind === 'partial') renderSettingsMessages();
      else showSettingsSaveMessage('');
      if (firstInvalid && !(helpFlowPending && isHelpTabHidden())) {
        switchToFieldTab(firstInvalid);
        firstInvalid.scrollIntoView?.({ block: 'center' });
        firstInvalid.focus({ preventScroll: true });
      }
      return false;
    }
    return true;
  }

  async function persistSettingsChanges({ keepOpen, values, invalidEntries, canAutoClose }) {
    if (invalidEntries.length > 0) {
      if (!autoClose.isClosed) validateSettingsSnapshot(values, invalidEntries);
      return 'invalid';
    }
    const out = getChangedSettingValues(values);
    if (!autoClose.isClosed) {
      settingsValidationMessage = '';
      if (settingsSaveMessage.kind === 'partial') renderSettingsMessages();
      else showSettingsSaveMessage('保存中...');
    }
    const res = await VKIpc.invoke('settings:save', out);
    // 部分成功でも、実際に保存した欄だけを次の保存時の比較元にする。
    const writtenKeys = (res?.writtenKeys ?? []).filter((key) => Object.hasOwn(out, key));
    for (const key of writtenKeys) savedFieldValues[key] = out[key];
    if (writtenKeys.length > 0) settingsChangesRevision++;
    if (internalBrowserOpen && (res?.hasInternalBrowserHome === true
      || (focusFieldKey === INTERNAL_BROWSER_HOME_KEY && res?.hasInternalBrowserHome === false))) {
      setInternalBrowserHomeNotice(!res.hasInternalBrowserHome);
      // 閉じた直後の復帰先にまだいる場合だけ、再表示した案内へ移す。
      if (!res.hasInternalBrowserHome && restoredHomeButton && document.activeElement === restoredHomeButton) {
        const configureButton = internalBrowserSidebar.querySelector('[data-action="home-settings"]');
        if (canRestoreModalFocus(configureButton)) configureButton.focus();
      }
      restoredHomeButton = null;
    }
    if (autoClose.isClosed) return !!res?.ok;
    if (res?.ok || writtenKeys.length > 0) {
      refreshSettingsContentSavedValues();
      refreshMobileUrlSource();
    }
    if (res?.ok) {
      // dirty 解除でフッターの構成が変わらないよう、先に固定してから解除する。
      lockSettingsFooter();
      syncDirtyTabs(getChangedSettingValues());
      showSettingsSaveMessage('保存しました。反映状況は設定の案内をご確認ください。', 'ok');
      await refreshConfigReflection({ throwOnError: keepOpen });
      if (autoClose.isClosed) return true;
      if (configFailedFiles.length) {
        showSettingsSaveMessage('保存しましたが、設定を読み込めませんでした。対象ファイルを確認してください。', 'err');
        autoClose.cancel();
        return false;
      }
      const hasUnsavedChanges = Object.keys(getChangedSettingValues()).length > 0;
      if (!keepOpen && !hasUnsavedChanges && canAutoClose()) autoClose.arm();
      return true;
    }
    if (writtenKeys.length > 0) {
      const written = new Set(writtenKeys);
      const labels = (isWritten) => entries
        .filter(({ field }) => Object.hasOwn(out, field.key) && written.has(field.key) === isWritten)
        .map(({ field }) => field.label || 'ラベルのない項目')
        .join('、');
      showSettingsSaveMessage(`「${labels(true)}」を保存しました。「${labels(false)}」は再保存してください。`, 'partial');
      syncDirtyTabs(getChangedSettingValues());
      await refreshConfigReflection();
    } else {
      showSettingsSaveMessage('エラー: ' + (res?.error || '不明なエラー'), 'err');
    }
    return false;
  }
  modal.querySelector('.settings-save').addEventListener('click', () => saveSettings());
}

// ─── セットアップ状況の一覧（issue #456）──────────────────────────────────────
// セットアップ用ペインが開いているか（グリッドにも格納にも居るか）。
function getSetupPaneState() {
  if (setupPaneId === null || !paneExists(setupPaneId)) return 'none';
  return setupPaneKind === 'plain' ? 'plain' : 'claude';
}

// 「セットアップを始める」。作業フォルダとプロンプトは main が持つ検証済みの値を使うため、
// ここからは setupPane: true とだけ伝える。開いているときは 2 枚目を作らない。
async function startSetupPane() {
  // Claude 付きのセットアップ用ペインが開いていれば、2 枚目は開かず、そのペインを表示する。
  if (getSetupPaneState() === 'claude') {
    showSetupPane();
    return;
  }
  if (startingSetupPane) return;
  startingSetupPane = true;
  try {
    const created = await addPane(null, { setupPane: true });
    if (!created) return;
    setupPaneId = created.paneId;
    setupPaneKind = 'claude';
    // ペインが並んだので、パネルを「並べる」状態に直す。
    render();
  } catch (error) {
    console.error('failed to start the setup pane', error);
  } finally {
    startingSetupPane = false;
  }
}

// 開いているセットアップ用ペインへフォーカスを移す（格納中なら戻す）。
function showSetupPane() {
  if (getSetupPaneState() === 'none') return;
  if (Array.isArray(tree.stashOrder) && tree.stashOrder.includes(setupPaneId)) {
    unstashPane(setupPaneId);
    return;
  }
  focusPane(setupPaneId);
}

function createSetupPanelController() {
  return VKSetupPanel.create({
    invoke: (channel, ...args) => VKIpc.invoke(channel, ...args),
    writeClipboard: (text) => VKClipboard.writeText(text),
    getSetupPaneState,
    restoreFocus: () => { if (focusedPaneId && paneExists(focusedPaneId)) focusPane(focusedPaneId); },
    startSetup: startSetupPane,
    showSetupPane,
    requestLayout: () => { if (initialRenderDone) render(); },
    onStatusChange: () => renderWidget(),
  });
}

// ─── Init ─────────────────────────────────────────────────────────────────────
function showRestoreWarning(missing, metadataLost = false) {
  if (metadataLost) showGenericToast('前回のペインの名前と順番を戻せませんでした');
  else if (missing > 0) showGenericToast(`前回のペイン ${missing} 件は戻せませんでした`);
  else if (missing === -1) showGenericToast('前回のペインを戻せませんでした');
}

let holderPaneCreationWarning = '';
let configuredPaneHolderWarning = '';

function classifyRenderedRestorePanes(panes, rendered) {
  const ready = panes.filter(pane => rendered[pane.paneId]).map(pane => pane.id);
  const abandoned = panes.filter(pane => !rendered[pane.paneId]).map(pane => pane.id);
  return { ready, abandoned, needsInitialPane: ready.length === 0, warningCount: abandoned.length ? 1 : 0 };
}

async function initApp() {
  // エージェントルーム（issue #58）の有効/無効を main から取得（最初の render より前に確定させる）。
  try {
    const cfg = await VKIpc.invoke('app:get-config');
    agentRoomEnabled = !!(cfg && cfg.agentroom);
    configuredPaneHolderWarning = cfg?.paneHolderWarning || '';
    newPaneStartupDir = (cfg && typeof cfg.newPaneStartupDir === 'string') ? cfg.newPaneStartupDir : '';
    newPaneAutoLaunchClaude = !!(cfg && cfg.newPaneAutoLaunchClaude);
    // main 側で検証済みの値。取得失敗・欠落時は従来どおり Claude Code のまま。
    initialPaneEngine = (cfg && cfg.initialEngine === 'codex') ? 'codex' : 'claude';
    initialPaneCodexModel = (cfg && typeof cfg.initialCodexModel === 'string') ? cfg.initialCodexModel : '';
    openInitialPane = cfg?.openInitialPane === true;
    setupShellStartup = cfg?.setupShellStartup === true;
    // main 側でも正規化済みだが、取得失敗・欠落に備えてここでも既定 'busy' に落とす。
    confirmClosePref = normalizeConfirmClose(cfg && cfg.confirmClose);
    // main 側でも正規化済みだが、取得失敗・欠落に備えてここでも既定 'click' に落とす（issue #385）。
    terminalLinkClickModePref = normalizeTerminalLinkClickMode(cfg && cfg.terminalLinkClickMode);
    waitingExcludeCwdPatterns = normalizeWaitingExcludeCwdPatterns(cfg && cfg.waitingExcludeCwdPatterns);
    commandsConfigured = !!(cfg && typeof cfg.commandsFile === 'string' && cfg.commandsFile.trim());
    // 組み込みのオプションがあるときだけ、セットアップ状況のパネルを用意する（無ければ何も作らない）。
    if (cfg && cfg.setupPanelEnabled === true && !setupPanel) setupPanel = createSetupPanelController();
    helpEntryEnabled = !!(cfg && cfg.helpEntryEnabled === true);
    renderWidget();
    // ヘッダー／タブのアプリ名。呼び出し側（例: vk-orchestrator）が env で上書きすると
    // main が app:get-config で伝えてくる。未指定時は index.html の既定 'VK Terminals'。
    if (cfg && typeof cfg.appTitle === 'string' && cfg.appTitle.trim()) {
      const titleEl = document.querySelector('.app-title');
      if (titleEl) titleEl.textContent = cfg.appTitle.trim();
      document.title = cfg.appTitle.trim();
    }
  } catch (_e) { /* 取得失敗時は無効のまま */ }

  // 保持役の既存ペインを先に問い合わせ、新規シェルを作らず同じ番号と並びへ戻す。
  // セットアップ用シェルの起動でも問い合わせる。起動時の復元は main が断り、ウィンドウを作り直したときだけ
  // 動いているペインが返る（issue #649）。
  if (initialRestorePending && Object.keys(terminals).length === 0) {
    initialRestorePending = false;
    let restored = null;
    restoreWaitingUpdates = new Map();
    try { restored = await VKIpc.invoke('terminal:restore'); } catch (error) { console.warn('pane restore failed', error); }
    if (restored?.panes?.length) {
      terminals = {};
      paneFocusMode = null;
      internalBrowserWide = null;
      focusedPaneId = null;
      const validPanes = restored.panes.filter(p => /^pane-\d+$/.test(p.paneId) && /^\d+$/.test(String(p.id)));
      const pendingResidentChecks = placeRestoredResidentPanes(validPanes);
      const ids = new Set(validPanes.map(p => p.paneId));
      // 常駐ペインは、保存された並びのどこにあっても（古い保存も含めて）グリッドにも格納一覧にも置かない。
      const restoredLayout = ResidentPaneView.layoutForRestore(restored.order, restored.stashOrder, validPanes);
      tree = {
        type: 'grid', order: restoredLayout.order.filter(id => ids.has(id)),
        colFr: null, rowFr: null, stashOrder: restoredLayout.stashOrder.filter(id => ids.has(id)),
        sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
      };
      let readyScheduled = false;
      try {
      for (const saved of validPanes) {
        if (saved.resident !== true && !tree.order.includes(saved.paneId) && !tree.stashOrder.includes(saved.paneId)) tree.order.push(saved.paneId);
        await createTerminal(saved.paneId, saved.cwd, { createdByAutomation: saved.createdByAutomation === true, resident: saved.resident === true, residentCloseHeld: saved.residentCloseHeld === true }, { id: saved.id, cwd: saved.cwd, engine: saved.engine });
        const t = terminals[saved.paneId];
        for (const key of ['workTitle', 'workKey', 'taskTitle', 'apiTitle', 'apiUrl', 'apiPrUrl', 'apiPrMerged', 'apiWaitingMerge', 'apiPaneNote', 'externalWaiting', 'suppressWaiting', 'backgroundWorkRunning']) {
          if (Object.hasOwn(saved, key)) t[key] = saved[key];
        }
        if (Object.hasOwn(saved, 'lock')) t.lock = (saved.lock && typeof saved.lock.close === 'boolean') ? { close: saved.lock.close } : null;
        if (!isSafeExternalUrl(t.apiUrl)) t.apiUrl = '';
        if (!isSafeExternalUrl(t.apiPrUrl)) t.apiPrUrl = '';
        Object.assign(t, restoreWaitingUpdates?.get(t.termId)); // 復元の応答より新しい指定を優先する。
        _idCounter = Math.max(_idCounter, Number(saved.paneId.slice(5)));
      }
      focusedPaneId = [...tree.order, ...tree.stashOrder].includes(restored.focusedPaneId) ? restored.focusedPaneId : (tree.order[0] || tree.stashOrder[0]);
      render();
      // 戻した閉じる保護・入力待ち・裏の作業の状態を表示へ反映する。
      for (const saved of validPanes) {
        updatePaneCloseLock(saved.paneId);
        recomputeStatus(saved.paneId);
      }
      terminals[focusedPaneId]?.term.focus();
      initialRenderDone = true;
      requestAnimationFrame(() => {
        for (const id of tree.order) fitTerminal(id);
        // 描画を待つ間に終了したペインは端末が片付いているため、残っているペインだけを準備完了にする。
        const alive = validPanes.filter(p => terminals[p.paneId]?.termId === p.id);
        for (const p of alive) markRestoredPaneRedraw(terminals[p.paneId], true);
        VKIpc.send('terminal:restore-ready', alive.map(p => ({ id: p.id, cols: terminals[p.paneId].term.cols, rows: terminals[p.paneId].term.rows })));
      });
      readyScheduled = true;
      if (restored.holderWarning) showGenericToast(restored.holderWarning, 'default', { persistent: true });
      else showRestoreWarning(restored.missing, restored.metadataLost);
      } catch (error) {
        console.warn('pane restore rendering failed', error);
        // 作成済みの端末は残し、まだ作れなかった端末だけを並びから外す。
        tree.order = tree.order.filter(id => terminals[id]);
        tree.stashOrder = tree.stashOrder.filter(id => terminals[id]);
        focusedPaneId = tree.order[0] || tree.stashOrder[0] || null;
        if (focusedPaneId) {
          render(); initialRenderDone = true;
          if (classifyRenderedRestorePanes(validPanes, terminals).warningCount) showGenericToast('前回のペインの一部を戻せませんでした');
        }
        else restored.missing = -1;
      } finally {
        restoreWaitingUpdates = null;
        if (!readyScheduled) {
          const result = classifyRenderedRestorePanes(validPanes, terminals);
          if (result.ready.length) VKIpc.send('terminal:restore-ready', result.ready.map(id => {
            const terminal = Object.values(terminals).find(t => t.termId === id);
            markRestoredPaneRedraw(terminal, true);
            return { id, cols: terminal.term.cols, rows: terminal.term.rows };
          }));
          if (result.needsInitialPane) VKIpc.send('terminal:restore-abandon');
          else if (result.abandoned.length) VKIpc.send('terminal:restore-abandon', result.abandoned);
        }
      }
      // 一覧の読み込みは、失敗や例外で終わっても判定し直す。
      if (pendingResidentChecks.length) void residentSidebar.whenLoadsSettled().then(() => recheckRestoredResidentPanes(pendingResidentChecks));
      if (Object.keys(terminals).length) return;
    }
    restoreWaitingUpdates = null;
    if (restored?.holderWarning) {
      holderPaneCreationWarning = restored.holderWarning;
      showGenericToast(restored.holderWarning, 'default', { persistent: true });
    }
    else showRestoreWarning(restored?.missing);
  }

  // 起動時に既存端末が残っていた場合の防御として破棄する。
  // ホバー中に一括破棄されるとリンクの leave が発火しないため、closePane() と同様に
  // ここでもツールチップを明示的に隠す（安藤レビュー指摘・LOW）。
  hideTermLinkTooltip();
  for (const [paneId, t] of Object.entries(terminals)) {
    // terminals を丸ごと差し替えるため、closePane() と同様にタイマーを破棄する。
    // 残ったままだと古い terminals[paneId] をクロージャで掴み続け、消えたペインに
    // 対して判定・status 更新が走る（issue vektor-inc/vk-orchestrator#212）。
    clearRunningIdleTimer(t);
    clearWaitingCheckTimer(t);
    try { t.term.dispose(); } catch (e) {}
    VKIpc.send('terminal:kill', t.termId);
  }
  terminals = {};
  paneFocusMode = null;
  internalBrowserWide = null;
  focusedPaneId = null;

  // stashOrder: サイドバー格納ペインの並び（issue #89）。sidebarWidth: セッション内の可変幅。
  tree = { type: 'grid', order: [], colFr: null, rowFr: null, stashOrder: [], sidebarWidth: DEFAULT_SIDEBAR_WIDTH };
  // 開く場合の初期ペインも手動の新規ペインと同じく newPaneStartupDir に従う。
  // 存在しないパスは main 側 terminal:create が HOME へフォールバックする。
  // エンジンが Codex の場合だけ engine / model を渡す。Claude のときは options を空にして従来と同一にする。
  // 以降の追加・分割は withInheritedEngine がこのペインの engine を引き継ぐ（issue #394）。
  let initialPaneOptions = initialPaneEngine === 'codex'
    ? { engine: 'codex', ...(initialPaneCodexModel ? { model: initialPaneCodexModel } : {}) }
    : {};
  if (setupShellStartup) {
    initialPaneOptions = setupShellInputUsed ? { noClaude: true } : { setupShell: true };
    setupShellInputUsed = true;
  }
  // セットアップ状況の確認結果（最大 5 秒待つ）。このパソコンで初めて未完了と判定されたときだけ、
  // 起動時に必ず作るこのペインをセットアップ用ペインにする（2 枚目は作らない）。
  // Claude Code が無いときは Claude 無しのシェルで開き、command not found を見せない。
  let setupInitial = null;
  if (setupPanel && !setupShellStartup) {
    try { setupInitial = await VKIpc.invoke('setup:initial-pane'); } catch (_e) { setupInitial = null; }
  }
  const normalPaneOptions = { ...initialPaneOptions, initialPane: true };
  const openAsSetupPane = !!(setupInitial && setupInitial.autoOpen === true);
  if (openAsSetupPane) {
    initialPaneOptions = { setupPane: true, ...(setupInitial.claudeOk === true ? {} : { noClaude: true }) };
  }
  // 通常の初期ペインが不要なら、セットアップ結果を反映して空画面を表示する。
  // セットアップ専用シェルの起動では、専用ペインを開くことが起動の目的なので常に開く。
  if (!openAsSetupPane && !openInitialPane && !setupShellStartup) {
    if (setupPanel && setupInitial?.result) setupPanel.applyResult(setupInitial.result);
    render();
    initialRenderDone = true;
    if (setupPanel && !setupInitial?.result) setupPanel.recheck({ silent: true });
    return;
  }
  const paneId = newId();
  tree.order.push(paneId);
  let openedAsSetupPane = openAsSetupPane;
  try {
    await createTerminal(paneId, newPaneStartupDir || null, openAsSetupPane ? initialPaneOptions : normalPaneOptions);
  } catch (error) {
    if (holderPaneCreationBlockedReason(error)) {
      console.error('initial pane creation blocked after holder failure', error);
      holderPaneCreationWarning = holderPaneCreationMessage(holderPaneCreationBlockedReason(error));
      tree.order = [];
      render();
      initialRenderDone = true;
      return;
    }
    if (!openAsSetupPane) throw error;
    // セットアップ用ペインだけは通常ペインで再試行する。
    console.error('failed to open the setup pane at startup; opening a normal pane instead', error);
    openedAsSetupPane = false;
    try { await createTerminal(paneId, newPaneStartupDir || null, normalPaneOptions); }
    catch (retryError) {
      if (!holderPaneCreationBlockedReason(retryError)) throw retryError;
      console.error('initial pane retry blocked after holder failure', retryError);
      holderPaneCreationWarning = holderPaneCreationMessage(holderPaneCreationBlockedReason(retryError));
      tree.order = [];
      render();
      initialRenderDone = true;
      return;
    }
  }
  focusedPaneId = paneId;
  if (openedAsSetupPane) {
    setupPaneId = paneId;
    setupPaneKind = setupInitial.claudeOk === true ? 'claude' : 'plain';
  }
  // 最初の描画の前に結果を取り込み、パネルが必要なら最初の描画から並べる。
  if (setupPanel && setupInitial && setupInitial.result) setupPanel.applyResult(setupInitial.result);

  render();
  initialRenderDone = true;
  // 起動時の確認が間に合わなかったときは、終わるのを待って結果を取り込む（パネルは未完了と分かってから出す）。
  if (setupPanel && !setupShellStartup && !(setupInitial && setupInitial.result)) setupPanel.recheck({ silent: true });
  requestAnimationFrame(() => {
    fitTerminal(paneId);
    terminals[paneId]?.term.focus();
  });
}

// サイドバーは root の flex 子として常駐させるため、初回 render 前に配線する。
setupSidebarMenu();

const NEW_PANE_STARTUP_WAIT_MS = 12000; // main の追加要求は 15 秒で打ち切るため、その前に必ず返信する。
const initAppSettled = initApp().then(() => {
  // 起動完了を main プロセスに通知（main 側で additionalPanes を順次作成する）
  VKIpc.send('terminal:renderer-ready');
}).catch((error) => {
  console.error('initApp failed', error);
  // 初期化例外後も空画面へ移り、後続のペイン要求を受けられるようにする。
  try {
    if (!tree) tree = { type: 'grid', order: [], colFr: null, rowFr: null, stashOrder: [], sidebarWidth: DEFAULT_SIDEBAR_WIDTH };
    // 作成済みの端末を画面から消さず、復元失敗時と同じく存在する端末だけを残す。
    tree.order = tree.order.filter(id => terminals[id]);
    tree.stashOrder = tree.stashOrder.filter(id => terminals[id]);
    focusedPaneId = tree.order[0] || tree.stashOrder[0] || null;
    render();
    initialRenderDone = true;
    VKIpc.send('terminal:renderer-ready');
  } catch (recoveryError) {
    console.error('initApp recovery failed', recoveryError);
  }
});

// 設定モーダルの歯車ボタンを配線する（設定のみ。使用量はサイドバー上部へ常時表示）。
setupSettingsPanel();

// 使用率警告ドットバッジ（☰ メニューボタン）とサイドバー使用量カードを配線する。
setupUsageBadge();
setInterval(tickWidgetStale, TASKS_ELAPSED_TICK_MS);

// ─── State reporting to main process ─────────────────────────────────────────
setInterval(() => {
  const states = {};
  for (const [paneId, t] of Object.entries(terminals)) {
    if (!t) continue;
    // エージェントルーム（issue #58）: API 失効後の取り残しを防ぐため、ここで TTL を含めて
    // 定期再評価する（updatePaneStatus / API 受信以外の契機を補う）。変化時のみ再描画。
    if (agentRoomEnabled) refreshAgentRoomIfChanged(paneId);
    const reportedScreen = buildReportedScreen(t);
    states[paneId] = {
      termId: t.termId,
      cwd: t.cwdFull || '',
      cwdShort: t.cwd || '~',
      // engine（issue #417）: このペインが起動した AI エンジン（'claude' | 'codex'）。
      // GET /api/transcript-evidence が Codex ペインを対象外にするために main 側が参照する
      // 追加のみのフィールド（未設定は null）。
      engine: t.engine || null,
      // waiting は内部判定フラグ。後方互換のため引き続き出力（task-queue 連携などが参照）。
      waiting: t.waiting,
      // externalWaiting は POST /api/set-status 由来の外部権威フラグ。
      externalWaiting: t.externalWaiting || false,
      suppressWaiting: t.suppressWaiting === true,
      structuralWaiting: t.structuralWaiting || false,
      displayWaiting: isPaneDisplayWaiting(t),
      displayStatus: t.displayStatus || 'idle',
      backgroundWorkRunning: t.backgroundWorkRunning === true,
      // status は既存 API の稼働判定用。管理ペインでも従来の waiting を反映し続ける。
      status: t.status || 'idle',
      lastOutputTime: t.lastOutputTime,
      lastInputTime: t.lastInputTime,
      lastWorkOutputAt: t.lastWorkOutputAt,
      lastSubmitInputAt: t.lastSubmitInputAt,
      resizeRedrawOnly: t.resizeRedrawOnly === true,
      restoreReplayPending: t.restoreReplayPending === true,
      // 入力待ちへの入力直後でアプリが画面を描き直していない間は、入力前の画面を返し、
      // 識別値は返さない（issue #623）。
      lastLines: reportedScreen.lastLines,
      // lastLines と同じ terminal:data で受け取った値を main へ返し、API 応答で再結合する。
      screenIdentifier: reportedScreen.screenIdentifier,
      screenIdentifierGeneration: reportedScreen.screenIdentifierGeneration,
      // backgroundAgents（issue #340）: バックグラウンドで動く Claude Code サブ
      // エージェント数。整数（0 以上）または不明を表す null。既存フィールドの
      // 意味・値には影響しない追加のみのフィールド。
      backgroundAgents: readBackgroundAgents(t),
      // taskTitle: OSC 0/2 由来のタイトル（後方互換のため既存キーを維持）
      // apiTitle:  POST /api/set-title 由来のタイトル（issue #22 で分離）
      // apiUrl:    POST /api/set-title 由来の URL（issue #29）。apiTitle 表示時のみリンク化される
      // apiPrUrl:  POST /api/set-title 由来の PR URL（issue #44）。タイトル右の独立ボタン用
      // displayTitle: 実際にペイン上部に表示している値（apiTitle || taskTitle）
      taskTitle: t.taskTitle || '',
      apiTitle: t.apiTitle || '',
      apiUrl: t.apiUrl || '',
      apiPrUrl: t.apiPrUrl || '',
      apiPrMerged: !!t.apiPrMerged,
      // apiWaitingMerge（issue #363）: apiPrMerged と同じ経路（POST /api/set-title →
      // terminal:title IPC）で受け取ったマージ待ち状態。フィールド名は送信側
      // （vk-orchestrator#389）が GET /api/states から読み戻す名前 `apiWaitingMerge` に
      // 合わせている（`apiPrWaitingMerge` ではない。合わせないと送信側が毎回 undefined を
      // 読んで false を送り、マージ待ち表示が巻き戻る）。モバイル（mobile.js）も
      // この states レポートを GET /api/states 経由でそのまま参照するため、
      // ここに追加するだけで PC・モバイル双方に配線が乗る。
      apiWaitingMerge: !!t.apiWaitingMerge,
      // apiPaneNote（issue #536）: 'watching' / 'done' / null。GET /api/states とモバイル画面が参照する。
      apiPaneNote: t.apiPaneNote || null,
      displayTitle: getDisplayTitle(t),
      // collapsed: グリッド化で折り畳み機能を撤去したため常に false（後方互換のためキーは維持）。
      collapsed: false,
      // stashed: サイドバーへ格納中かどうか（issue #89）。外部監視ツール向けの新規フィールド。
      stashed: !!(tree && Array.isArray(tree.stashOrder) && tree.stashOrder.includes(paneId)),
      // lock: HTTP API POST /api/set-lock 由来の操作ロック状態。未設定は null（全許可）。
      // 常駐のペインは、lock が無くても、引き継ぐ前に付いた値があっても、閉じられないと返す。
      lock: (t.resident === true || t.residentCloseHeld === true) ? { close: false } : (t.lock && typeof t.lock.close === 'boolean') ? { close: t.lock.close } : null,
      // 本体が引き継ぎと復元の反映を確かめるための値。本体は外部へ公開しない。
      resident: t.resident === true,
      residentCloseHeld: t.residentCloseHeld === true,
      // agentRoom（issue #58）: 解決済みのルーム状態 { name: state }。
      // agentroom 有効時のみ出力（モバイルページ等の将来連携用）。
      ...(agentRoomEnabled ? { agentRoom: resolveRoomAgents(t) } : {}),
    };
  }
  VKIpc.send('terminal:report-states', states);
}, 2000);

// ─── Agent room update from main (HTTP API POST /api/agentroom) ──────────────
// replace=true: そのペインのルーム状態を agents で丸ごと置換。
// replace=false: agents の分だけ既存状態にマージ（1 人更新）。
// いずれも agentRoomUpdatedAt を更新して「新鮮」扱いにする。
VKIpc.on('terminal:agentroom', (termId, agents, replace) => {
  const paneId = Object.keys(terminals).find(k => terminals[k]?.termId === termId);
  if (!paneId) return;
  const t = terminals[paneId];
  if (!t || !agents || typeof agents !== 'object') return;
  if (replace) {
    t.agentRoom = { ...agents };
  } else {
    t.agentRoom = { ...(t.agentRoom || {}), ...agents };
  }
  t.agentRoomUpdatedAt = Date.now();
  updateAgentRoom(paneId);
});

// ─── New pane request from HTTP API ──────────────────────────────────────────
VKIpc.on('terminal:request-new-pane', async (payload = {}) => {
  const { requestId, cwd, noClaude, engine, stashed, resident, useDefaults, createdByAutomation, model, approvalPolicy, sandboxMode, codexPolicy, launchAttemptId, claudeSettingsPreset, workRequestId } = payload;
  const reply = (result) => VKIpc.send('terminal:new-pane-created', { requestId, ...result });
  const receivedAt = Date.now();
  try {
    // 初期化が長引いても main の 15 秒より先に失敗を返し、後から端末を作らない。
    if (!initialRenderDone) {
      let timeoutId;
      try {
        await Promise.race([
          initAppSettled,
          new Promise(resolve => { timeoutId = setTimeout(resolve, NEW_PANE_STARTUP_WAIT_MS); }),
        ]);
      } finally {
        clearTimeout(timeoutId);
      }
    }
    if (!initialRenderDone || Date.now() - receivedAt >= NEW_PANE_STARTUP_WAIT_MS) {
      reply({ error: '起動中のため追加できませんでした。少し待ってからもう一度お試しください' });
      return;
    }
    // 常駐エージェントのペインは、作成の瞬間からグリッドへ置かない。
    if (resident === true) {
      const created = await addResidentPane(cwd, { ...(typeof noClaude === 'boolean' ? { noClaude } : {}), residentRequestId: requestId });
      reply(created?.termId ? { termId: created.termId } : { error: 'resident pane creation failed' });
      return;
    }
    // 常駐ペインを分割元にしない。通常ペインが無いときは分割元なしで追加する。
    const normalIds = ResidentPaneView.visibleNormalIds(tree ? getAllLeafIds(tree) : [], terminals);
    const targetPaneId = findLargestVisiblePaneId() || (ResidentPaneView.canInheritFrom(terminals, focusedPaneId) ? focusedPaneId : null) || normalIds[0] || null;
    // 表示面積が最大のペインを長辺方向に分割し、全体の空きが大きい場所へ追加する
    const rect = getPaneRect(targetPaneId);
    const direction = (rect && rect.height > rect.width) ? 'v' : 'h';
    // useDefaults: true でオプトインした呼び出し（モバイルの「ペインを追加」ボタン）だけ、
    // cwd/noClaude 省略時に config 既定値（newPaneStartupDir / !newPaneAutoLaunchClaude）を補い、
    // デスクトップの「＋」ボタン（addPane(newPaneStartupDir || null, { noClaude: !newPaneAutoLaunchClaude })）
    // と挙動を揃える。明示指定があればそれを優先する。
    // useDefaults を渡さない既存呼び出し元（orchestrator 等）は従来どおり passthrough し、
    // noClaude 省略時は main.js 側の既定（globalPlainMode）解決に委ねる＝既存挙動を変えない（issue #217）。
    let effectiveCwd = cwd;
    let splitOptions = typeof noClaude === 'boolean' ? { noClaude } : {};
    if (useDefaults === true) {
      if (typeof cwd !== 'string' || !cwd) effectiveCwd = newPaneStartupDir || null;
      if (typeof noClaude !== 'boolean') splitOptions = { noClaude: !newPaneAutoLaunchClaude };
    }
    if (typeof workRequestId === 'string') splitOptions = { ...splitOptions, workRequestId, preserveFocus: true };
    // engine / model は noClaude と同じく main へ素通しする（issue #367 / #310）。値の
    // 妥当性は HTTP 受け口と main 側の terminal:create の両方で検証されるため、ここでは
    // 判定しない。未指定なら splitOptions に載らない＝main 側は従来どおり素の claude を
    // 起動する。エンジン別の model 検証とコマンド組み立ては main 側
    // （terminal:create）に一元化してあるため、ここでは engine と model を独立に素通しする。
    if (typeof engine === 'string') {
      splitOptions = { ...splitOptions, engine };
    } else if (useDefaults === true) {
      // モバイルの「ペインを追加」ボタン（useDefaults: true, engine 省略）は、desktop の
      // ＋ / 分割ボタンと挙動を揃えるため、分割対象ペイン（targetPaneId＝表示面積が
      // 最大のペイン。無ければフォーカス中のペイン。直前で分割方向決定にも使った値を
      // そのまま使う）の engine を引き継ぐ（issue #394）。useDefaults を渡さない既存
      // 呼び出し元（orchestrator 等）はこのブロックに入らず、engine 省略時は従来どおり
      // main 側の既定（claude）に委ねる＝互換性を維持する。
      splitOptions = withInheritedEngine(splitOptions, targetPaneId);
    }
    if (typeof model === 'string') splitOptions = { ...splitOptions, model };
    if (typeof claudeSettingsPreset === 'string') splitOptions = { ...splitOptions, claudeSettingsPreset };
    if (typeof approvalPolicy === 'string') splitOptions = { ...splitOptions, approvalPolicy };
    if (typeof sandboxMode === 'string') splitOptions = { ...splitOptions, sandboxMode };
    if (codexPolicy && typeof codexPolicy === 'object') splitOptions = { ...splitOptions, codexPolicy };
    if (createdByAutomation === true) splitOptions = { ...splitOptions, createdByAutomation: true };
    // 起動試行（issue #657）の attemptId。main 側の terminal:create が帳簿と照合し、1 回だけペインを作る。
    if (typeof launchAttemptId === 'string') splitOptions = { ...splitOptions, launchAttemptId };
    // この入口（HTTP API・モバイル・orchestrator）は、画面の前にいる利用者の操作ではない（描画で外れたフォーカスを入力欄へ移さない）。
    splitOptions = { ...splitOptions, apiInitiated: true };
    const result = targetPaneId
      ? await splitPane(targetPaneId, direction, effectiveCwd, splitOptions)
      : await addPane(effectiveCwd, splitOptions);
    if (!result || !result.termId) {
      reply({ error: 'split failed or termId unavailable' });
      return;
    }
    if (stashed === true) {
      // 格納の指定は広く表示の解除後も保つ。
      forgetWidePane(internalBrowserWide, result.paneId);
      if (paneFocusMode?.resident) paneFocusMode.stashedIds = paneFocusMode.stashedIds.filter(id => id !== result.paneId);
      stashPane(result.paneId);
    }
    reply({ termId: result.termId });
  } catch (e) {
    reply({ error: e?.message || 'failed to create pane' });
  }
});

VKIpc.on('terminal:request-close-pane', (payload = {}) => {
  const { requestId, termId } = payload;
  const reply = (result) => VKIpc.send('terminal:close-pane-done', { requestId, ...result });
  // termId → paneId 逆引き（既存の terminal:title / set-status ハンドラと同じパターン）
  const paneId = Object.keys(terminals).find(k => String(terminals[k]?.termId) === String(termId));
  if (!paneId) {
    reply({ error: 'terminal not found' });
    return;
  }
  try {
    closePane(paneId, { force: true });
    reply({ ok: true, termId: termId });
  } catch (e) {
    reply({ error: e?.message || 'failed to close pane' });
  }
});

// ─── Title update from main (HTTP API POST /api/set-title) ──────────────────
// API 由来のタイトルは apiTitle に保存し、OSC 由来の taskTitle とは別フィールドで管理する。
// これにより claude TUI が継続的に発行する OSC 0/2 で API 設定タイトルが上書きされない。
// 空文字を送ると apiTitle がクリアされ、OSC 由来の taskTitle にフォールバックする。
// 第3引数 url（issue #29）: タイトル全体をリンク化するための URL。
//   - undefined → 後方互換のため URL 変更なしと解釈（ただし main 側は常に第3引数を送る）
//   - 空文字  → apiUrl をクリア
//   - 文字列 → http(s): スキームのみ（main 側で検証済み）。apiUrl にセット
// 第4引数 prUrl（issue #44）: タイトル右側の独立した [ PR ↗ ] ボタン用 URL。
//   - undefined → 後方互換のため prUrl 変更なしと解釈（ただし main 側は常に第4引数を送る）
//   - 空文字  → apiPrUrl をクリア（PR ボタン非表示）
//   - 文字列 → http(s): スキームのみ（main 側で検証済み）。apiPrUrl にセット
// 第5引数 prMerged: PR ボタンのマージ済み表示フラグ。boolean のときのみ apiPrMerged に反映する。
// 第6引数 waitingMerge（issue #363）: PR ボタンのマージ待ち表示フラグ。prMerged と同じく
// boolean のときのみ apiWaitingMerge に反映する（後方互換のため、それ以外の型は無視して
// 既存値を保持する）。prMerged と同時に true が来た場合の優先順位は getPrBadgePresentation 側で判定する。
// フィールド名はワイヤ上（POST /api/set-title の waitingMerge）に合わせている。
// title / url / prUrl / prMerged / waitingMerge はペアで都度送る置換セマンティクス。
// 第7引数 paneNoteUpdate（issue #536）: { provided, value }。'watching' / 'done' / null のときだけ
// provided: true で届く。送られなかった場合は、title が変わったときだけ消し、変わらなければ保つ
// （解決ロジックは statusPresentation.js の resolvePaneNote。「完了」は別タスクのタイトルが来るまで残る）。
VKIpc.on('terminal:background-work', (termId, running) => {
  const paneId = Object.keys(terminals).find(id => String(terminals[id]?.termId) === String(termId));
  if (!paneId) return;
  terminals[paneId].backgroundWorkRunning = running === true;
  recomputeStatus(paneId);
  updatePaneStatus(paneId);
});

VKIpc.on('terminal:title', (termId, title, url, prUrl, prMerged, waitingMerge, paneNoteUpdate) => {
  const paneId = Object.keys(terminals).find(k => terminals[k]?.termId === termId);
  if (!paneId) return;
  terminals[paneId].apiPaneNote = resolvePaneNote(
    terminals[paneId].apiPaneNote,
    paneNoteUpdate,
    terminals[paneId].apiTitle,
    title
  );
  terminals[paneId].apiTitle = title || '';
  // url が string で渡ってきた場合のみ書き換える（旧来の 2 引数呼び出しとの後方互換のため）
  if (typeof url === 'string') {
    terminals[paneId].apiUrl = url;
  }
  // prUrl も同様。後方互換のため string 以外は無視する。
  if (typeof prUrl === 'string') {
    terminals[paneId].apiPrUrl = prUrl;
  }
  // prMerged も同様。後方互換のため boolean 以外は無視する。
  if (typeof prMerged === 'boolean') {
    terminals[paneId].apiPrMerged = prMerged;
  }
  // waitingMerge も同様。後方互換のため boolean 以外は無視する。
  if (typeof waitingMerge === 'boolean') {
    terminals[paneId].apiWaitingMerge = waitingMerge;
  }
  updatePaneTitle(paneId);
  // 状態を先に確定してから、バッジを1回だけ反映する（新しい注記と古い displayStatus の途中の組み合わせを反映・読み上げしない）。
  // paneNote だけが変わったときは、displayStatus 不変で recomputeStatus は再描画しないため、ここで明示的に更新する。
  if (!recomputeStatus(paneId)) updatePaneStatus(paneId);
});

// ─── Engine change notification from main (HTTP API POST /api/restart-agent) ──
// issue #394（安藤レビュー指摘・MEDIUM）: POST /api/restart-agent は同じペインで
// 実行中の AI エンジンを入れ替えられる唯一の main→renderer 経路。ここを反映せずに
// terminals[paneId].engine を作成時の値のまま放置すると、追加・分割時の engine
// 引き継ぎ元（createTerminal 冒頭のコメント参照）が実体と食い違う
// （例: codex ペインを engine 省略で再起動＝実体は claude なのに保持値は codex のまま）。
// main 側（POST /api/restart-agent 成功時）は isValidEngine 検証済みの値だけを送るため、
// ここでは文字列であることだけ確認してそのまま反映する。
VKIpc.on('terminal:engine-changed', (termId, engine) => {
  const paneId = Object.keys(terminals).find(k => terminals[k]?.termId === termId);
  if (!paneId) return;
  const t = terminals[paneId];
  if (!t || typeof engine !== 'string') return;
  t.engine = engine;
  schedulePaneLayoutSave(); // 変わったエンジンを保持役の保存へ残す（起動し直したあとの復元で、同じエンジンとして扱う）。
  // 同じペインでエージェントが起動し直したので、入力前に保持した画面は返さない（issue #623）。
  updateLinesBeforeInput(t, { restarted: true });
});

// ─── Status update from main (HTTP API POST /api/set-status) ────────────────
// 外部権威の入力待ちフラグを明示的に設定する。markPaneInput / 自動入力では解除しない。
VKIpc.on('terminal:set-status', (termId, waiting, suppressWaiting) => {
  const patch = { externalWaiting: !!waiting };
  if (typeof suppressWaiting === 'boolean') patch.suppressWaiting = suppressWaiting;
  // 復元中はペインがまだ無いか、このあと保存値を戻すため、控えておいて作成時に適用する。
  restoreWaitingUpdates?.set(termId, { ...restoreWaitingUpdates.get(termId), ...patch });
  const paneId = Object.keys(terminals).find(k => terminals[k]?.termId === termId);
  if (!paneId) return;
  const t = terminals[paneId];
  if (!t) return;
  Object.assign(t, patch);
  recomputeStatus(paneId);
  schedulePaneLayoutSave();
});

// ─── Lock update from main (HTTP API POST /api/set-lock) ────────────────────
// lock.close === false のときだけ閉じる操作を保護する。未設定/null は全許可。
VKIpc.on('terminal:set-lock', (termId, lock) => {
  const next = (lock && typeof lock.close === 'boolean') ? { close: lock.close } : null;
  // 復元中はペインがまだ無いか、このあと保存値を戻すため、控えておいて作成時に適用する。
  restoreWaitingUpdates?.set(termId, { ...restoreWaitingUpdates.get(termId), lock: next });
  const paneId = Object.keys(terminals).find(k => String(terminals[k]?.termId) === String(termId));
  if (!paneId) return;
  const t = terminals[paneId];
  if (!t) return;
  t.lock = next;
  updatePaneCloseLock(paneId);
  schedulePaneLayoutSave();
});

// ─── Auto-input notification from main (HTTP API経由の入力時) ─────────────────
VKIpc.on('terminal:auto-input', (termId) => {
  const paneId = Object.keys(terminals).find(k => terminals[k]?.termId === termId);
  if (!paneId) return;
  markPaneInput(paneId, { submitInput: window.VKTerminalUserInput.isSubmitTerminalInput(null, { kind: 'api' }) });
  const paneEl = document.querySelector(`.pane[data-id="${paneId}"]`);
  if (!paneEl) return;
  const badge = paneEl.querySelector('.auto-input-badge');
  if (badge) {
    badge.textContent = '🤖 自動入力';
    // インラインスタイルではなく hidden 属性でトグルし、共通バッジ basis
    // (.pane-badge の display: inline-flex) を活かす（issue #35）
    badge.hidden = false;
    paneEl.classList.add('auto-input');
    // 先発の自動非表示タイマーが残っていればクリアしてから新規予約する
    // （短時間に複数回イベントが来た際に後発のバッジが 3 秒より早く消える問題対策／issue #38）
    const existing = paneEl.dataset.autoInputTimer;
    if (existing) clearTimeout(Number(existing));
    paneEl.dataset.autoInputTimer = String(setTimeout(() => {
      const el = document.querySelector(`.pane[data-id="${paneId}"]`);
      if (!el) return;
      const b = el.querySelector('.auto-input-badge');
      if (b) b.hidden = true;
      el.classList.remove('auto-input');
      delete el.dataset.autoInputTimer;
    }, 3000));
  }
});

// 定義 ID を指定する将来の編集入口も同じモーダルへ接続する。
// 編集画面を閉じたら、サイドバーの一覧を読み直して押したボタンへフォーカスを戻す。
const openResidentAgents = window.VKResidentAgents.create({ ipc: VKIpc, focusTraps, escapeLayers, createSingleOpenGuard, models: window.VKClaudeModel, onClosed: () => residentSidebar?.afterEditorClosed() });

// 常駐エージェントの状態・定義の変更を、サイドバーの一覧へ反映する。
VKIpc.on('resident-agents:changed', state => residentSidebar?.applyChanged(state));
VKIpc.on('resident-agents:definitions-changed', agents => residentSidebar?.load({ agents }));
VKIpc.on('resident-agents:demoted', (termIds, cause) => demoteResidentPanes(termIds, cause));
VKIpc.on('resident-agents:adopted', termIds => adoptResidentPanes(termIds));
VKIpc.on('resident-agents:close-refused', panes => restoreRefusedPanes(panes));
VKIpc.on('resident-agents:pane-unconfirmed', count => showUnconfirmedResidentPanes(count));

// 定義を読み直したあと、表示中の常駐ペインの見出しと「しまう」の名前を新しい定義に合わせる。名前は文字として入れる（HTML として解釈しない）。
function refreshResidentPaneNames() {
  for (const [paneId, t] of Object.entries(terminals)) {
    if (!t?.resident) continue;
    const el = document.querySelector(`.pane[data-id="${paneId}"]`);
    if (!el) continue;
    const name = residentSidebar?.definitionForTermId(t.termId)?.name || '';
    const label = `${name || '常駐エージェント'}をしまう`;
    const badge = el.querySelector('.resident-pane-name');
    if (badge) { badge.textContent = name; badge.title = name; }
    const hide = el.querySelector('.btn-resident-hide');
    if (hide) { hide.title = label; hide.setAttribute('aria-label', label); }
  }
}

VKIpc.on('terminal:show-resident-response', ({ termId }) => {
  const id = Object.keys(terminals).find(id => String(terminals[id].termId) === termId && terminals[id].resident);
  if (id) showResidentPane(id);
});

VKIpc.on('terminal:show-work-pane', ({ termId, key }) => {
  const id = Object.keys(terminals).find(id => String(terminals[id].termId) === termId && terminals[id].workKey === key);
  if (!id) return;
  if (paneFocusMode?.room) {
    showRoomPane(id);
    return;
  }
  if (paneFocusMode?.resident) hideResidentPane({ focus: 'none' });
  if ((tree.stashOrder || []).includes(id)) unstashPane(id);
  if (paneFocusMode && !paneFocusMode.resident) releaseNormalPaneFocusMode();
  render(); focusPane(id);
});
