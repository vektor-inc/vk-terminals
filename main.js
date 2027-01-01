// 配布版の実行ファイルでも、アプリ本体の初期化前に画像専用の処理へ分岐する。
if (process.argv[1] === '--vkt-room-image-decoder') {
  require('./utils/residentRoomImageDecoder');
  return;
}
const { publicPaneStates } = require('./renderer/statusState');
const { createLatestStateWriter } = require('./utils/stateFileWriter');
// electron の shell は electronShell として受ける。terminal:create の中でログインシェルの
// パスを持つローカル変数 shell と名前がぶつかるため、紛らわしさを避けて別名にしている。
const { app, BrowserWindow, Menu, WebContentsView, ipcMain, screen, dialog, shell: electronShell, clipboard, session, Notification, safeStorage, webContents } = require('electron');
const { getPsPath } = require('./utils/psPath');
const { normalizeMobilePublicUrl, createTailscaleServeDetector } = require('./utils/tailscaleServe');
const { isLoopbackDisplayValue } = require('./utils/loopbackHost');
const { createInternalBrowser } = require('./utils/internalBrowser');
const { handleHelpRequest } = require('./utils/helpFeature');
const { PARTITION } = require('./utils/internalBrowserPolicy');
const { createInternalBrowserData, canEncrypt, STORAGE_LOCK_FILE } = require('./utils/internalBrowserData');
const { buildInternalBrowserMenuTemplate } = require('./utils/internalBrowserMenu');
const { createChromeImport, buildConfirmDetail } = require('./utils/internalBrowserChromeImport');
const { resolveChromeImportSources } = require('./utils/chromeImportSources');
const { drainForExit } = require('./utils/exitDrain');
const { INTERNAL_BROWSER_HOME_KEY, readOrchestratorOwners, resolveInternalBrowserHomeUrl } = require('./utils/internalBrowserHome');
const { isCloseShortcut, planLivePaneReattach, applyTitleUpdateToLayout, applyEngineChangeToLayout, applyPaneStateToLayout, createOutputReplayBuffer, releasePendingPaneRestores, waitForPaneReplay, destroyInternalBrowserOnWindowClosed } = require('./utils/windowLifecycle');
const { resolvePaneNote } = require('./renderer/statusPresentation');
const addonWidgets = require('./utils/addonWidgets');
let internalBrowser = null;

const { isInternalBrowserSender: isAllowedBrowserSender } = require('./utils/internalBrowserSender');
const isInternalBrowserSender = event => isAllowedBrowserSender(event, win);
// アプリ内ブラウザの保存データ（issue #847）。ログイン情報を扱うため、HTTP API からは呼べないようにする。
const internalBrowserData = createInternalBrowserData({
  getSession: () => session.fromPartition(PARTITION), WebContentsView, partition: PARTITION,
  isEncryptionAvailable: () => canEncrypt(safeStorage),
  getLockPath: () => path.join(app.getPath('sessionData'), STORAGE_LOCK_FILE),
  onStalledChange: () => internalBrowser?.refreshTabs(),
  // 送り先は、消去を受け付けるアプリの画面だけ。
  onClearStateChange: (state) => {
    if (win && !win.isDestroyed()) win.webContents.send('internal-browser:clear-state', state);
  },
  tabs: { suspend: () => internalBrowser?.suspendTabs(), resume: () => internalBrowser?.resumeTabs() },
  getPages: () => webContents.getAllWebContents().filter(contents => contents.session === session.fromPartition(PARTITION)),
});

// 末尾の tabId は省略可能で、省略時は選んでいるタブが対象になる（番号の検証は internalBrowser 側で行う）。
ipcMain.handle('internal-browser:open', (event, url, requestId, tabId) => {
  if (!isInternalBrowserSender(event)) return false;
  if (requestId !== undefined && (!Number.isSafeInteger(requestId) || requestId <= 0)) return false;
  return !!internalBrowser?.navigate(url, false, requestId, { tabId });
});
ipcMain.handle('internal-browser:external', async (event, source, tabId) => {
  if (!isInternalBrowserSender(event)) return false;
  const url = internalBrowser?.externalUrl(source, { tabId });
  if (!url) return false;
  await electronShell.openExternal(url);
  return true;
});
ipcMain.handle('internal-browser:show-download', (event, id) => {
  if (!isInternalBrowserSender(event)) return false;
  return internalBrowser?.showDownload(id) || false;
});
ipcMain.handle('internal-browser:release-download', (event, id) => {
  if (!isInternalBrowserSender(event)) return false;
  return internalBrowser?.releaseDownload(id) || false;
});
ipcMain.handle('internal-browser:action', (event, action, tabId) => {
  if (!isInternalBrowserSender(event) || !internalBrowser) return false;
  if (action !== 'home') return internalBrowser.action(action, { tabId });

  // 押すたびに保存済みの設定を読み、既存の HTTP(S) 遷移に渡す。
  const url = getSavedInternalBrowserHomeUrl();
  return url ? internalBrowser.navigate(url, false, undefined, { tabId }) : 'home-unset';
});
// タブの行の「⋯」のメニュー。座標は画面が測った「⋯」の左下。
ipcMain.handle('internal-browser:menu', (event, point) => {
  if (!isInternalBrowserSender(event)) return false;
  const menu = Menu.buildFromTemplate(buildInternalBrowserMenuTemplate((id) => {
    if (win && !win.isDestroyed()) win.webContents.send('internal-browser:menu-command', id);
  }, { chromeImport: isChromeImportAvailable() }));
  const at = Number.isFinite(point?.x) && Number.isFinite(point?.y) ? { x: Math.round(point.x), y: Math.round(point.y) } : {};
  menu.popup({ window: win, ...at });
  return true;
});
ipcMain.handle('internal-browser:clear-data', (event) => {
  if (!isInternalBrowserSender(event)) return { ok: false };
  return internalBrowserData.clear();
});
// Chrome からの取り込み（issue #848）。macOS で、組み込み側が Cookie の暗号化を有効にしたときだけ使える。
// ログイン情報を扱うため、HTTP API からは呼べないようにする。
const isChromeImportAvailable = () => process.platform === 'darwin'
  && EMBEDDED_OPTIONS?.internalBrowserCookieEncryption === true;
let chromeImport = null;
function getChromeImport() {
  if (!chromeImport) {
    chromeImport = createChromeImport({
      available: isChromeImportAvailable(),
      sources: resolveChromeImportSources({ env: process.env, isPackaged: app.isPackaged, homedir: os.homedir(), execFile }),
      data: internalBrowserData,
      getSession: () => session.fromPartition(PARTITION),
      getOpenUrls: () => (internalBrowser?.getTabsState().tabs ?? []).map(tab => tab.url),
      confirm: confirmChromeImport,
    });
  }
  return chromeImport;
}

// 画面の操作とは別に、実行の直前に OS 標準の確認を出す。
async function confirmChromeImport({ profileName, sites }) {
  if (!win || win.isDestroyed()) return false;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'Chrome のログイン状態を取り込む',
    message: `${profileName} から ${sites.length} サイトのログイン状態を取り込みますか？`,
    detail: buildConfirmDetail(sites),
    buttons: ['取り込む', 'キャンセル'],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

ipcMain.handle('internal-browser:chrome-profiles', (event) => {
  if (!isInternalBrowserSender(event)) return { ok: false, reason: 'unavailable' };
  return getChromeImport().listProfiles();
});
ipcMain.handle('internal-browser:chrome-sites', (event, profileId) => {
  if (!isInternalBrowserSender(event)) return { ok: false, reason: 'unavailable' };
  return getChromeImport().listSites(profileId);
});
ipcMain.handle('internal-browser:chrome-import', (event, request) => {
  if (!isInternalBrowserSender(event)) return { ok: false, reason: 'unavailable' };
  return getChromeImport().run(request);
});
// タブの操作（issue #644）。タブ番号の検証は internalBrowser 側で行う。
ipcMain.handle('internal-browser:get-tabs', (event) => {
  if (!isInternalBrowserSender(event) || !internalBrowser) return null;
  return internalBrowser.getTabsState();
});
ipcMain.handle('internal-browser:tab-new', (event) => {
  if (!isInternalBrowserSender(event) || !internalBrowser) return false;
  return internalBrowser.newTab() ?? false;
});
ipcMain.handle('internal-browser:tab-select', (event, tabId) => {
  if (!isInternalBrowserSender(event) || !internalBrowser || tabId === undefined) return false;
  return internalBrowser.selectTab(tabId);
});
ipcMain.handle('internal-browser:tab-close', (event, tabId) => {
  if (!isInternalBrowserSender(event) || !internalBrowser) return false;
  return internalBrowser.closeTab(tabId);
});
// ペインの URL・issue タイトル・PR ボタンの「アプリ内で開く」。同じページのタブがあればそこへ切り替える。
// Chrome から取り込んだ結果の「開く」は、切り替えた先も読み込む（{ reload: true } だけを受け付ける）。
ipcMain.handle('internal-browser:open-tab', (event, url, options) => {
  if (!isInternalBrowserSender(event) || !internalBrowser) return false;
  return internalBrowser.openUrl(url, { reload: options?.reload === true });
});
// 新しいタブに「ホームを開く」を出すかどうか。押したときに開くページがあるかで決める。
ipcMain.handle('internal-browser:home-available', (event) => {
  if (!isInternalBrowserSender(event)) return false;
  return Boolean(getSavedInternalBrowserHomeUrl());
});
ipcMain.on('internal-browser:bounds', (event, rect) => { if (isInternalBrowserSender(event)) internalBrowser?.setBounds(rect); });
ipcMain.on('internal-browser:visible', (event, visible) => { if (isInternalBrowserSender(event)) internalBrowser?.setVisible(visible); });
ipcMain.on('internal-browser:session-open', (event, open) => { if (isInternalBrowserSender(event) && (typeof open === 'boolean' || open === 'hidden')) internalBrowser?.setSessionOpen(open); });
ipcMain.on('internal-browser:modal-count', (event, count) => { if (isInternalBrowserSender(event)) internalBrowser?.setModalCount(count); });
const pty = require('node-pty');
const path = require('path');
const os = require('os');
const { describeErrorKind } = require('./utils/errorKind');
const fs = require('fs');
const { repairTokenConfigPermissions, repairOtherTokenConfigPermissions } = require('./utils/configFilePermissions');
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { pathToFileURL } = require('url');
const { stripAnsiForPattern } = require('./utils/stripAnsi');
const { buildBundledRoots, resolveOpenFolderRequest } = require('./utils/openPathPolicy');
const {
  createTrustPromptGate,
  isTaskPolicyCodexLaunch,
  TRUST_WINDOW_MS: DEFAULT_TRUST_WINDOW_MS,
  READY_GRACE_MS: DEFAULT_READY_GRACE_MS,
  resolvePositiveFiniteMs,
} = require('./utils/trustPromptGate');
// 信頼確認プロンプトへの自動応答を、ペイン作成時（terminal:create）と再起動時
// （POST /api/restart-agent）の両方から同じ判定で使うための共通配線（issue #392）。
// getReadyPatternForEngine は「起動完了検知」の正規表現選択、attachTrustAutoResponder は
// pty の出力を読んで trustPromptGate へ渡し、許可されたときだけ Enter を書き込む監視。
const { getReadyPatternForEngine, attachTrustAutoResponder, skipsAutoInput } = require('./utils/trustPromptWatcher');
// 終了時、各 pty の onExit（終了通知）が届くまで待ってから終わらせるための小道具
// （issue #409）。詳細は utils/ptyShutdown.js のコメントを参照。
const { terminatePtyAndWait, terminateAllPtysAndWaitIncludingExiting } = require('./utils/ptyShutdown');
const { residentError } = require('./utils/residentAgentErrors');
const residentPaneStop = require('./utils/residentPaneStop').createResidentPaneStop({
  processStartedAt: async (pid, { signal }) => parseProcessTable(await listProcessesForRestart(signal)).startedAtByPid.get(pid),
  save: records => require('./utils/residentPaneStop').writeStopRecords(DATA_DIR, records),
});
const residentPaneHandover = require('./utils/residentPaneHandover').createResidentPaneHandover({
  getPty: id => ptys.get(id), ledger: residentPaneStop,
  reattach: (id, pane) => reattachHeldPane(id, pane),
  announce: (ids, cause) => announceDemotedResidentPanes(ids, cause),
  notifyUnconfirmed: count => { if (win && !win.isDestroyed()) win.webContents.send('resident-agents:pane-unconfirmed', count); },
  stopChildren: id => residentChildStopper(id),
  listed: entry => [...ptys].find(([, pane]) => isDeferredPane(entry, { token: pane.residentToken, server: pane.holder?.server, paneId: pane.paneId, pid: pane.pid }))?.[0] || null,
  locate: entry => locateResidentPane(entry),
});
// 控えのある停止（residentPaneStop）へ渡す、配下の終了。
// guard（終了の直前の確認）がある呼び出しは、指示を実際に送るときまでプロセス追跡を残す。見送り・プロセス表の取得の失敗・控えの保存の失敗では、
// AI が動いたままになるため、追跡を残して画面を取れるようにする。guard の無い呼び出し（引き渡し）は、最初に追跡を止める。
// プロセス追跡の停止は 1 回の終了につき 1 回だけで、ペインだけを終了する側は、戻り値の cancelTracking を呼ぶ。
// onSignal は、シグナルを送る直前に呼ぶ。
function residentChildStopper(id, guard, onSignal) {
  let cancelled = false;
  const cancelTracking = () => {
    if (cancelled) return;
    cancelled = true;
    agentLifecycles.cancelPending(id, agentGenerations.get(id));
  };
  const stopChildren = async (pid, rootStartedAt, tracked) => {
    if (!guard) cancelTracking();
    // 控えのある停止は、起点の起動時刻・追跡する対象・中断のシグナルを受け取る。
    const options = tracked ? { rootStartedAt, ...tracked } : {};
    const stopped = await stopAgentChildren(pid, { platform: process.platform, listProcesses: listProcessesForRestart, killProcess: (target, signal) => { cancelTracking(); onSignal?.(); process.kill(target, signal); }, beforeFirstSignal: guard }, options);
    if (!stopped) throw new Error('Resident process could not be stopped');
    if (stopped === STOP_GUARDED) return 'deferred';
  };
  return Object.assign(stopChildren, { cancelTracking });
}
// before-quit の待ち合わせ状態（idle/pending/done）とペイン作成の可否判定を切り出した
// 状態機械（issue #409 レビュー対応・MEDIUM-2）。詳細は utils/ptyShutdownGate.js を参照。
const { createPtyShutdownGate } = require('./utils/ptyShutdownGate');
// 宣言的ウィジェット（tasks-widget.json）契約の共有ロジック（#229 / vk-orchestrator#182）。
// タスクのドメイン語彙（遷移マトリクス・ラベル・優先度など）はこのプロセスに持たず、
// orchestrator が書き出す宣言を検証・中継するだけの汎用実装にする。
const widgetContract = require('./utils/widgetContract');
// エージェントルーム（issue #58）の agent 名・state 検証を renderer 側と共有する。
// canonicalizeState / isKnownAgent は DOM 非依存なので main プロセスから require して使える。
const { canonicalizeState, isKnownAgent } = require('./renderer/agentRoom');
// トークン使用量トラッカー（issue #69）。トランスクリプト集計＋整形はすべて usageTracker 側。
const { createUsageTracker, createTtlMemo } = require('./usageTracker');
// 公式 usage API（issue #73）。OAuth トークンは oauthUsage モジュール（main プロセス）内で
// のみ扱い、ここから先へは正規化済みの数値（%・リセット時刻・source 種別）だけを渡す。
const { createOauthUsageProvider } = require('./oauthUsage');
const { createCodexUsageProvider } = require('./codexUsage');
const { createCodexUsageTracker } = require('./codexUsageTracker');
const { createCodexSessionDirsResolver, resolvePersonalCodexHome, isTaskCodexSessionsDir, listTaskCodexSessionDirs } = require('./utils/codexSessionDirs');
// 会話の再開（POST /api/restart-agent の resumeConversationId。issue #713）。
const resumeConversation = require('./utils/resumeConversation');
// GUI(Electron) の GPU 起動モード。WSL 2 以前の WSLg 等の Linux では Chromium の GPU 初期化が
// 失敗して起動時にエラーが多発するため、既定で GPU を無効化する（macOS・WSL 3 以降は GPU を使う）。モードは
// VK_TERMINALS_GPU（環境変数）または config.json の gpu で off/default を
// 選べる（優先順位は env > config > 自動＝環境ごとの既定）。呼び出し側（VK Orchestrator
// 等）が argv で GPU スイッチを明示している場合は介入しない。詳細は utils/gpu.js を参照。
const { applyGpuMode, getGpuStartup } = require('./utils/gpu');
// 外部ブラウザで開いてよい URL の判定（renderer と共有）。renderer 側にも同じ判定が
// あるが、最終防衛線はこのプロセス側（issue #268）。
const { isSafeHttpUrl } = require('./renderer/urlSafety');
// 新規ペインで起動する AI エンジンとモデル指定（issue #367 / #374）の検証と、
// 起動コマンドの組み立て（issue #310）。HTTP 受け口と terminal:create の両方で使い、
// 片方を通らない経路が増えても素通りさせない。
const {
  isValidModelForEngine,
  isValidEngine,
  buildEngineAwareLaunchCommand,
  validateCodexLaunchOptions,
  isValidConversationId,
} = require('./renderer/claudeModel');
// 自動処理用 Codex のタスク用ポリシー（専用 CODEX_HOME の生成。issue #428）。
const { resolveCodexTaskPolicyLaunchOptions, resolveCodexPolicyContext, resolveCollapseTurnDetails } = require('./utils/codexTaskPolicy');
const { getProtectedSyncCapabilitiesAsync, PROTECTED_SYNC_TARGETS } = require('./utils/codexTaskOps');
const {
  HOOK_UNAVAILABLE,
  validateClaudeSettingsPresetForEngine,
  prepareClaudeSettingsPreset,
  prepareBackgroundWorkSettings,
  cleanupBackgroundWorkSettings,
  buildClaudeSettingsArgument,
  prepareClaudeSettingsForShell,
} = require('./utils/claudeSettingsPreset');
const {
  checkGitHubReachability,
  resolveE2EGitHubReachabilityOverride,
  runGitHubReachabilityGate,
  DEFAULT_TIMEOUT_MS: GITHUB_REACHABILITY_TIMEOUT_MS,
} = require('./utils/githubReachability');
const { scheduleLaunchCommand } = require('./utils/delayedLaunch');
const { supportsPromptHook } = require('./utils/agentLifecycle');
const { createPaneLaunchRuns, createDeadline, createBoundedSpawnSync } = require('./utils/paneLaunchRun');
const launchAttempts = require('./utils/launchAttempts');
const { createLaunchInputQuietWindow } = require('./utils/launchInputQuiet');
const { createSetupShellInput } = require('./utils/setupShellInput');
const { resolvePaneNoClaude } = require('./utils/setupShellPane');
const { observePowerShellReady } = require('./utils/powerShellReady');
const { isInitialCommandTarget } = require('./utils/initialPaneCommand');
const shellStartupReadiness = new WeakMap();
const {
  createAgentLifecycleStore,
  mergeAgentLifecycleStates,
  listProcessTable,
  SHELL_READY,
  DEFAULT_SHELL_READY_TIMEOUT_MS,
} = require('./utils/agentLifecycle');
// 最初のペインで起動する AI エンジン・モデルの設定解決（issue #419）と、
// ペインのシェルへ渡す環境変数（Volta の bin を PATH へ補う）の組み立て。
const { resolveInitialPaneLaunch } = require('./utils/initialPaneLaunch');
const { buildPtyEnv } = require('./utils/ptyEnv');
const { TmuxHolder, metadataPath, readPaneMetadata, writePaneMetadata, touchPaneMetadata, serverProcessEnded } = require('./utils/paneHolder');
const { missingSavedPaneCount, chooseUntrackedPaneIdentity, resolveHolderPaneAgent } = require('./utils/paneHolderRestorePlan');
const { MODE_FORMAT, buildInputModeSequence, resolveReplaySize } = require('./utils/paneHolderRestore');
const { bindToHolderPane, processStartTime, restoreHolderConnection, revokeDirectory, revokeStaleHolderDirectories } = require('./utils/holderBackgroundWork');
const { writePrivateJson } = require('./utils/privateFile');
// ログインシェルの PATH を本体・ペインへ反映する（issue #454）。
const { initializeLoginShellPath, appendCommonBinDirectories } = require('./utils/loginShellPath');
const { pickTerminalShell } = require('./utils/terminalShell');
const { buildChangeDirectoryCommand, buildFileDropText, buildRestartMoveCommand } = require('./utils/shellQuoting');
const {
  createAgentGenerationStore,
  validateRestartAgentRequest,
  stopAgentChildren,
  parseProcessTable,
  STOP_GUARDED,
} = require('./utils/restartAgent');
const { resolveInstanceId, buildHealthResponse } = require('./utils/instanceId');
// 組み込み用の入口（embedded.js）から渡される起動オプションと、その解決（issue #455）。
const {
  getEmbeddedOptions,
  resolvePaneHolder,
  resolveAppTitle,
  resolveResourceRoot,
  isBundledRun,
  shouldSelfUpdate,
  shouldGuardAlreadyRunning,
  resolveSettingsDescriptorPath,
  resolveSetupFeature,
  listUserConfigCandidatePaths,
  pickOwnConfigTargetPath,
} = require('./utils/runtimeOptions');
// セットアップ状況の一覧（issue #456）。組み込みのオプションがあるときだけ使う。
const { createSetupStatusChecker } = require('./utils/setupStatusCheck');
const { hasAutoOpenRecord, writeAutoOpenRecord, decideSetupInitialPane } = require('./utils/setupAutoOpen');
const { buildSetupPaneLaunchCommand } = require('./utils/setupPaneLaunch');
const { isPortInUse, buildAlreadyRunningNotice } = require('./utils/alreadyRunning');
const {
  describeSettingsValues,
  describeTargetPaths,
  descriptorFields,
  isValidSettingsDescriptor,
  resolveSavedFieldValues,
  saveSettingsToTargets,
  readJsonObject,
} = require('./settingsTargets');
const { addBrowserHomeSettings, applyGpuAutoLabel, buildBuiltinSettingsDescriptor } = require('./settingsSchema');
// HTTP API のアクセストークン認証（issue #313）。トークン生成・timing-safe 比較・
// 認証要否判定・Cookie 組み立ては utils/apiAuth.js に切り出し、単体テストしやすくしてある。
const {
  generateApiToken,
  isValidApiTokenFormat,
  shouldRequireAuth,
  isAuthorizedRequest,
  buildAuthCookieHeader,
  isAuthExemptPath,
  evaluateTokenRegistration,
  isRegisteredDevice,
  deriveRegistrationGeneration,
  shouldRefreshAuthCookie,
} = require('./utils/apiAuth');
const { isAllowedApiHost } = require('./utils/apiHostAllowlist');
const { containsUserTerminalInput, isTerminalQueryReplyOnly, isTerminalFocusNotificationOnly, createUserInputRevisions } = require('./utils/terminalUserInput');
const { splitTerminalReports } = require('./utils/terminalReports');
const {
  createConditionalTerminalInputGuard,
  mergeConditionalScreenIdentifiers,
  validateConditionalEnterRequest,
  createSilentWriteRefresher,
} = require('./utils/conditionalTerminalInput');
// mobile.html（HTTP 配信）向け CSP ヘッダーの組み立て（issue #324）。
const { buildMobileCsp } = require('./utils/csp');
// clipboard へ書き込んでよい文字列の上限（issue #325）。定義はここ（utils/clipboardLimits.js）
// の 1 箇所のみで、preload.js へは BrowserWindow 生成時に additionalArguments で渡す
// （理由は utils/clipboardLimits.js のコメントを参照）。
const { MAX_CLIPBOARD_TEXT_LENGTH, CLIPBOARD_MAX_LENGTH_ARG_PREFIX } = require('./utils/clipboardLimits');
// POST /api/set-title の prMerged / waitingMerge（issue #44 / #363）共通の真偽値パーサ。
const { parseStrictBoolFlag } = require('./utils/strictBoolFlag');
// POST /api/set-title の paneNote（issue #536）のパーサ。
const { parsePaneNoteUpdate } = require('./utils/paneNote');
const { buildTranscriptEvidenceResponse } = require('./utils/transcriptEvidence');
// Web Push 通知（issue #396）。VAPID 鍵の生成・通知の暗号化と送信は web-push
// （npm パッケージ）に任せる。採用理由は PR 本文を参照
// （VAPID の JWT 署名・aes128gcm 暗号化を自前実装するコスト・実装ミスのリスクに対し、
// 業界標準で保守されている実装を使う判断）。
const webpush = require('web-push');
const {
  computeNotificationEvents,
  buildNotificationPayload,
} = require('./utils/notificationTrigger');
const {
  normalizeSubscription,
  normalizeStoredSubscription,
  selectRegisteredSubscriptions,
  reconfirmSubscription,
  upsertSubscription,
  removeSubscriptionByEndpoint,
  canAddSubscription,
  isExpiredSubscriptionStatus,
} = require('./utils/webPushSubscriptions');
// VAPID 鍵の形式検証（issue #396 安藤のセキュリティレビュー指摘・HIGH-1）。
const { isValidVapidKeyPair } = require('./utils/webPushKeys');
// 静的ファイル配信の一覧（issue #396 安藤のセキュリティレビュー指摘・LOW-9）。
// utils/apiAuth.js の認証免除集合もここを正として導出しているため、配信対象を
// 増減するときはこのファイル1か所を直せばよい。
const { STATIC_FILES, resolveStaticFilePath } = require('./utils/staticRoutes');
// ファイル読み込みエラーをログへ渡す前に例外オブジェクトをそのまま出さないよう変換する
// （安藤の指摘・A-7）。VAPID 鍵ファイル・購読情報ファイルの両方の読み込みから使うため、
// 単体テストで固定できるよう utils/ へ切り出している（司の指摘・B-2）。
const { sanitizeFileReadErrorForLog } = require('./utils/fileReadError');
const execFileAsync = promisify(execFile);

let win;
const ptys = new Map();
// terminal:create で実際に node-pty へ渡した shell を保持する。restart 時に環境変数を
// 再解決すると、SHELL 未設定の Unix で初回だけ /bin/zsh、restart は undefined になる。
const ptyShellExecutables = new Map();
// ペインを閉じた直後（terminal:kill）に kill() を送った pty のうち、終了通知（onExit）を
// まだ待っている最中のものを id で追跡する（issue #409 レビュー対応・MEDIUM-1）。
// ptys からは terminal:kill の時点で既に削除済みだが、cleanupPtys() がこれも合わせて
// 待たないと、ペインを閉じた直後にアプリを終了したときその pty の終了は誰にも待たれず
// #409 と同じ競合になりうる。値は終了待ち Promise（onExit が届くか、待ちきれず諦めた
// 時点で解決する。reject はしない）で、解決後は自分で自分を削除する。
const exitingPtys = new Map();
const agentGenerations = createAgentGenerationStore();
const agentLifecycles = createAgentLifecycleStore({ log: message => console.warn(`[vk-terminals] ${message}`) });
const { createBackgroundWorkStore } = require('./utils/backgroundWork');
const { parseQuery: parseMobileChatQuery, readPage: readMobileChatPage, findCodexSessionFile } = require('./utils/mobileChat');
const backgroundSettings = new Map();
const backgroundWork = createBackgroundWorkStore({
  getEntry: (id, generation) => agentLifecycles.getEntry(id, generation),
  onChange: (id, running) => {
    if (win && !win.isDestroyed()) win.webContents.send('terminal:background-work', id, running);
  },
  onSession: (id, generation, session) => {
    saveHolderBackgroundWorkOwner(id, generation, session);
    if (agentGenerations.get(String(id)) === generation) residentAdapter?.rememberSession(String(id), session.session);
  },
});
const backgroundWorkTimer = setInterval(() => { backgroundWork.poll().catch(() => {}); }, 1000);
backgroundWorkTimer.unref();

// keepFiles は保持役のペインを画面から外すだけの場合に使い、次の起動で戻せるよう接続情報を残す。
function clearPaneBackgroundWork(id, { keepFiles = false } = {}) {
  backgroundWork.delete(id);
  if (!keepFiles) backgroundSettings.get(id)?.discard();
  backgroundSettings.delete(id);
}

// 新設定の準備中は、停止に失敗しても旧監視を保つ。
function stagePaneBackgroundWork(id, generation, engine, options, shellExecutable) {
  const epoch = crypto.randomBytes(24).toString('hex');
  let prepared;
  if (engine === 'claude') {
    try {
      const actualHost = apiServerRuntimeStatus.actualHost || '127.0.0.1';
      const host = actualHost === '0.0.0.0' ? '127.0.0.1' : actualHost === '::' ? '[::1]' : actualHost.includes(':') ? `[${actualHost}]` : actualHost;
      prepared = prepareBackgroundWorkSettings(DATA_DIR, {
        termId: id, epoch, token: API_TOKEN,
        url: `http://${host}:${API_PORT}/api/background-work`,
      }, options.claudeSettingsPath, { homeDir: os.homedir(), pathEnv: APP_ORIGINAL_PATH, ...resolveEmbeddedHookRuntimeOptions(), residentStatusline: options.residentStatusline === true });
    } catch (_) {
      console.warn(`${LOG_PREFIX} Background work hooks unavailable; monitoring commands only`);
    }
  }
  const settings = engine === 'claude'
    ? prepareClaudeSettingsForShell(options, shellExecutable, prepared)
    : { options, prepared };
  prepared = settings.prepared;
  return {
    options: settings.options,
    commit() {
      clearPaneBackgroundWork(id);
      if (engine === 'claude') backgroundWork.begin(id, generation, epoch);
      if (prepared) backgroundSettings.set(id, prepared);
    },
    discard() { prepared?.discard(); },
  };
}

function preparePaneBackgroundWork(id, generation, engine, options, shellExecutable) {
  const staged = stagePaneBackgroundWork(id, generation, engine, options, shellExecutable);
  staged.commit();
  return staged.options;
}

// ─── 保持役のペインに持たせる接続情報（issue #587）──────────────────────────
// 保持役のペインでは、接続情報の持ち主をアプリからペインへ付け替え、終了処理では消さない。
function bindHolderBackgroundWork(id, pane, generation) {
  if (!pane?.isTmuxPane || !tmuxHolder?.active) return;
  const prepared = backgroundSettings.get(id);
  try {
    if (prepared?.directory) {
      prepared.holderOwner = bindToHolderPane(prepared.directory, {
        termId: id, generation, tmuxPaneId: pane.paneId, panePid: pane.pid, paneLstart: processStartTime(pane.pid),
      });
      prepared.holderBound = true;
    }
    tmuxHolder.setBackgroundWorkValues(pane.windowId, {
      backgroundWorkDir: prepared?.holderBound ? path.basename(prepared.directory) : null,
      agentGeneration: generation,
    });
  } catch (error) {
    console.warn(`${LOG_PREFIX} holder background work binding failed:`, error.message);
    // 結び付けに失敗したフォルダを再起動時の復元対象に残さない。
    try {
      tmuxHolder.setBackgroundWorkValues(pane.windowId, { backgroundWorkDir: null, agentGeneration: generation });
    } catch (clearError) {
      console.warn(`${LOG_PREFIX} holder background work values clear failed:`, clearError.message);
    }
  }
}

// 持ち主の記録（秘密でない値）に、セッションと追跡中の AI 本体を書き足す。
function saveHolderBackgroundWorkOwner(id, generation, { session, project, agents } = {}) {
  const prepared = backgroundSettings.get(String(id));
  if (!prepared?.holderBound || prepared.holderOwner?.generation !== generation) return;
  const next = { ...prepared.holderOwner };
  if (session !== undefined) Object.assign(next, { session, project });
  if (agents !== undefined) next.agents = agents;
  try {
    writePrivateJson(prepared.directory, 'owner.json', next);
    prepared.holderOwner = next;
  } catch (error) {
    console.warn(`${LOG_PREFIX} holder background work owner save failed:`, error.message);
  }
}

function saveHolderBackgroundWorkOwners() {
  for (const [id, prepared] of backgroundSettings) {
    if (!prepared.holderBound) continue;
    const generation = prepared.holderOwner.generation;
    saveHolderBackgroundWorkOwner(id, generation, { agents: agentLifecycles.trackedIdentities(id, generation) });
  }
}

function backgroundWorkHookUrl() {
  const actualHost = apiServerRuntimeStatus.actualHost || '127.0.0.1';
  const host = actualHost === '0.0.0.0' ? '127.0.0.1' : actualHost === '::' ? '[::1]' : actualHost.includes(':') ? `[${actualHost}]` : actualHost;
  return `http://${host}:${API_PORT}/api/background-work`;
}

// 再起動後、保存した合言葉で受け口を作り直し、ペインのシェルから生死の記録を作り直す。
async function restoreHolderBackgroundWork(targets, livePanes) {
  let processes = null;
  try { processes = await listProcessTable(); } catch (_) {}
  // 復元の成否にかかわらず、生存ペインが指す接続情報は回収しない。
  const protectedNames = new Set(livePanes.map(({ identity }) => identity.backgroundWorkDir).filter(Boolean));
  for (const { id, identity, generation } of targets) {
    const result = restoreHolderConnection({
      dataDir: DATA_DIR, name: identity.backgroundWorkDir, identity, termId: id, generation,
      config: { token: API_TOKEN, url: backgroundWorkHookUrl() }, processes,
    });
    if (result.directory) {
      protectedNames.add(path.basename(result.directory));
      const directory = result.directory;
      backgroundSettings.set(id, { filename: path.join(directory, 'settings.json'), directory, holderBound: true, holderOwner: result.owner, discard: () => revokeDirectory(directory) });
    }
    if (!result.restored) console.warn(`${LOG_PREFIX} holder background work for pane ${id} was not restored; a new epoch was issued`);
    backgroundWork.restore(id, generation, result.epoch, result.restored ? result.owner : {});
    if (processes) agentLifecycles.restore(id, generation, identity.pid, processes, result.restored ? result.owner.agents : []);
  }
  const panesByPid = new Map(livePanes.map(({ identity, generation }) => [identity.pid, { paneId: identity.paneId, generation }]));
  try { revokeStaleHolderDirectories(DATA_DIR, protectedNames, panesByPid); }
  catch (error) { console.warn(`${LOG_PREFIX} holder background work cleanup failed:`, error.message); }
}

// renderer が報告した画面と、その後の PTY 入出力が同じ状態かを条件付き Enter で照合する。
// 秘密値と画面 revision はプロセス外へ出さず、API には HMAC 識別値だけを公開する。
const conditionalTerminalInput = createConditionalTerminalInputGuard();
// 出力を伴わない書き込み（端末問い合わせへの自動応答・フォーカス通知・リサイズ）の後、静止時間が過ぎたら
// 識別値を採り直す。通常入力後は可視出力まで抑止し、古い lastLines での Enter を防ぐ。
// Codex の起動直後は、フォーカス・マウス通知を PTY へ流さない（issue #621）。
const launchInputQuiet = createLaunchInputQuietWindow();
// 利用者・API の入力の番号。Codex を自動で起動し直す前に、その間の入力が無いかを照合する（issue #621）。
const userInputRevisions = createUserInputRevisions();
// Codex が起動直後に終了したとみなす時間。これより後の終了では起動し直さない（issue #621）。
const CODEX_EARLY_EXIT_WINDOW_MS = 5000;
// 会話を再開した AI が、起動直後に終了したかを見張る時間（issue #713）。会話が見つからない等の再開失敗は
// 起動直後に終了するため、この間に終了したら再開に失敗したものとして扱う。
const RESUME_EARLY_EXIT_WINDOW_MS = 5000;
// restartAgentInTerminal の戻り値の 1 つ。AI は停止したが、再開する会話の引き継ぎに失敗して起動しなかった。
const RESTART_HANDOVER_FAILED = 'handover-failed';
// restartAgentInTerminal の戻り値の 1 つ。終了の直前の確認（lifecycleLaunch.beforeStop）が偽だったため、何も終了せずにやめた。beforeStop を渡す呼び出しだけが受け取る。
const RESTART_GUARDED = 'guarded';
// restartAgentInTerminal の戻り値の 1 つ。AI は停止したが、シェルの準備を確かめられず起動コマンドを書かなかった（issue #843）。
const RESTART_SHELL_NOT_READY = 'shell-not-ready';
// restartAgentInTerminal の戻り値の 1 つ。AI は停止したが、準備中に利用者が入力したため起動コマンドを書かなかった。
const RESTART_INPUT_CANCELLED = 'input-cancelled';
// restartAgentInTerminal の戻り値の 1 つ。残り時間が足りないため、何も停止せずにやめた。
const RESTART_OUT_OF_TIME = 'out-of-time';
// restartAgentInTerminal の戻り値の 1 つ。前に書いた行をシェルが読んだと確かめられず、新しい起動をやめた。
const RESTART_SHELL_UNREAD = 'shell-unread';
// restartAgentInTerminal の戻り値。移動に失敗した・移動の結果を確かめられなかった。
const RESTART_MOVE_FAILED = 'move-failed';
const RESTART_MOVE_UNCONFIRMED = 'move-unconfirmed';
// restartAgentInTerminal の戻り値の 1 つ。AI を停止したあと、起動の準備の前に期限が来た。
const RESTART_EXPIRED_AFTER_STOP = 'expired-after-stop';
// AI のプロセスの確認を待つ上限。
const AGENT_START_CONFIRM_TIMEOUT_MS = 10000;
// 準備中の入力で AI の自動起動を取りやめたときに、ペインの表示へ出す案内。
const LAUNCH_CANCELLED_NOTICE = command => `[VK Terminals] 起動の準備中に入力があったため、AI の自動起動を取りやめました。AI を使うには、シェルが入力できる状態になってから、残っている文字を消して ${command} と入力し、Enter キーを押してください。`;
// 常駐エージェントは次の周期で起動し直すため、案内を分ける。
const RESIDENT_LAUNCH_CANCELLED_NOTICE = '[VK Terminals] 起動の準備中に入力があったため、今回の起動を取りやめました。少し待つと自動で起動し直します。起動するまで入力しないでください。';
// 画面の隅に出す案内。ペインや常駐エージェントを示す接頭辞は、画面側で付ける。
const LAUNCH_CANCELLED_TOAST = command => `起動の準備中に入力があったため、AI の自動起動を取りやめました。そのペインで AI を使うには、シェルが入力できる状態になってから、残っている文字を消して ${command} と入力し、Enter キーを押してください。自動起動で渡す予定だった指示や指定は反映されません。`;
const RESIDENT_LAUNCH_CANCELLED_TOAST = '起動の準備中に入力があったため、今回の起動を取りやめました。自動で起動し直します。AI の画面が表示されるまで、このエージェントには入力しないでください。';
// POST /api/restart-agent 全体の期限。VK Orchestrator が応答を打ち切る 30 秒より短くする（issue #843）。
const RESTART_AGENT_DEADLINE_MS = 25000;
// 動いている AI を止めてよい残り時間の下限（停止・準備の確認・起動コマンドの書き込みに使う分）。
const RESTART_AGENT_MIN_BEFORE_STOP_MS = 10000;
// 再起動・起動し直しの前に、画面の復元が終わるのを待つ上限。
const PANE_REPLAY_WAIT_MS = 15000;
const silentWriteRefresher = createSilentWriteRefresher({
  guard: conditionalTerminalInput,
  getGeneration: (termId) => agentGenerations.get(termId),
  send: (termId, snapshot) => {
    if (win && !win.isDestroyed()) win.webContents.send('terminal:screen-refresh', termId, snapshot);
  },
});
let reportedScreenSnapshots = new Map();
// 同じペインへの同時再起動は先行処理の完了後に世代を再照合する。
// これが無いと同じ expectedGeneration の2要求が両方通り、後発が先発の新しい AI を止めうる。
const restartAgentOperations = new Map();
// 再起動後の信頼確認プロンプト自動応答（issue #392）の監視を termId ごとに保持する。
// 同じペインへ短時間に複数回 restart-agent が呼ばれた場合、古い監視を残したままにすると
// 新しい監視と時間窓が重なり、同じプロンプトに Enter を二重送信しうるため、次の再起動を
// 開始する前に前回分を確実に解除する（restartAgentOperations の直列化により、同じ termId
// への呼び出しはこの Map への set/get も含めて重ならない）。
const restartTrustResponders = new Map();
// terminal:create が登録した「ペイン作成時の信頼確認 watcher を無効化する」関数を
// termId ごとに保持する（安藤の指摘・MEDIUM-E）。restartAgentInTerminal は自分の
// responder を取り付ける前にこれを呼び、作成時の watcher とのプロンプト二重応答を防ぐ。
const paneCreationTrustWatchers = new Map();
// ペイン作成時の initialCommand の監視を、起動回（utils/paneLaunchRun.js）から止める・作り直す・中止する窓口（issue #843）。
const paneLaunchGates = new Map();
const paneLaunchRuns = createPaneLaunchRuns();
// 直列化の待ち行列に積まれたまま応答が返らない状態を避けるための、リクエスト単位の上限。
// /api/new-pane の待機タイムアウトと揃えている。
const RESTART_AGENT_QUEUE_TIMEOUT_MS = 15000;
let nextId = 1;
let firstTerminalCreated = false;
let setupShellInputUsed = false;

// CLI フラグ: `--no-claude`（または `--plain`）が指定された場合、
// 新規ペインで claude を自動起動せず素のシェルとして開く。
// 起動方法: `npm start -- --no-claude` または `electron . --no-claude`
const globalPlainMode = process.argv.includes('--no-claude') || process.argv.includes('--plain');

// /api/new-pane の HTTP レスポンスを待つコールバック（requestId → resolver）
// 並行リクエストでも取り違えが起きないように requestId で相関付ける
const pendingNewPaneCallbacks = new Map();
// 常駐ペインの作成の途中（PTY の登録からアダプターの所有まで）の保護の印。
const provisionalResidentPanes = require('./utils/provisionalResidentPanes').createProvisionalResidentPanes();
let nextNewPaneRequestId = 1;
const pendingClosePaneCallbacks = new Map();
let nextClosePaneRequestId = 1;

// ─── Terminal state & HTTP API ───────────────────────────────────────────────
const DATA_DIR = path.join(os.homedir(), '.vk-terminals');
// 前のアプリが保存した控えを戻す（終了を確かめられなかった常駐の配下・引き渡し待ち・tmux サーバー）。控えの番号は、新しいペインに使わない。
(() => {
  const { readStopRecords, restoredStopPane } = require('./utils/residentPaneStop');
  const records = readStopRecords(DATA_DIR);
  residentPaneStop.load(records);
  for (const record of records.panes) {
    residentPaneStop.carry(record, restoredStopPane(record, () => tmuxHolder));
    nextId = Math.max(nextId, Number(record.id) + 1);
  }
})();
// 手放しの掃除は、最新の調停の完了だけが行う。revision は調停の開始と読み取りの失敗で進み、古い完了を失効させる。
// agents は調停が最後に受け付けた定義の一覧。サイドバーへの知らせに付ける（読めない・断られた一覧では更新しない）。
// recoveryPending（回復待ち）は、定義を読めなかったあと（手放しの候補があるうちにファイルが無くなった・候補や回復で手放した定義が戻ったときを含む）、読める一覧をまだ調停が受け付けていない印。持つのはここ 1 か所で、ランタイムへは調停のたびに値を渡す。
// recoveryScheduled は、回復の調停を予約してから終えるまでの印。
const residentReconcile = { revision: 0, cleanupPending: false, agents: null, recoveryPending: false, recoveryScheduled: false };
// 定義を読む入口は、画面の読み取り・保存・削除・最新の定義の確認・調停のどれも、この保存先を通る。読み取りの結果（失敗・内容の変更）は、どの入口で読んでも同じ失効の処理へ渡す。
const residentAgents = require('./utils/residentAgents').createStore(DATA_DIR, { onRead: observeResidentDefinitions });
// 定義の読み取りの結果を記録し、回復の調停が要るかを返す。どの入口の読み取りも、ここ 1 か所を通る。
function recordResidentDefinitionsRead(state) {
  if (state.error) {
    residentReconcile.recoveryPending = true;
    residentReconcile.revision++;
    return false;
  }
  // 読めない状態のあとの「ファイルが無い」は、戻す途中かもしれないため、直ったとみなさない。
  return residentReconcile.recoveryPending && !state.missing;
}
function observeResidentDefinitions(state) {
  if (recordResidentDefinitionsRead(state)) scheduleResidentRecovery(); // ランタイムより先に記録する（起動の途中はランタイムの参照が例外になる）。
  // 手放しの候補があるうちにファイルが無くなった・候補や回復で手放した定義が戻ったら、回復待ちに戻す。
  if (residentRuntime?.observeDefinitions(state) === true) {
    residentReconcile.recoveryPending = true;
    residentReconcile.revision++; // 古い一覧の調停の完了で、手放さない。
    if (!state.missing) scheduleResidentRecovery();
  }
}
// 読み取りは保存や保護の判定の途中でも起きるため、回復の調停はその処理が終わってから、その時点の定義で行う。
function scheduleResidentRecovery() {
  if (residentReconcile.recoveryScheduled) return;
  residentReconcile.recoveryScheduled = true;
  setImmediate(() => {
    try {
      // 先にアプリ内の保存などが一覧を受け付けていれば、読み直さない。
      if (!residentReconcile.recoveryPending) return;
      const state = residentAgents.read();
      if (!state.error) reconcileResidents({ state, announce: true }); // また読めなければ記録に残り、次の回復で行う。
    } finally { residentReconcile.recoveryScheduled = false; }
  });
}
// 送信元の確認を満たさない呼び出しは、保存先に触れずに拒否する。
function assertResidentDefinitionSender(event) {
  if (!isInternalBrowserSender(event)) throw new Error('Invalid resident IPC sender');
}
ipcMain.handle('resident-agents:read', event => {
  assertResidentDefinitionSender(event);
  const state = residentAgents.read(); // 読めるようになったときの調停と掃除は、読み取りの通知が予約する。
  return { ...state, codexModels: require('./utils/residentModelOptions').readCodexModelOptions(), templates: residentTemplateApi.describeTemplates() };
});
ipcMain.handle('resident-agents:register-templates', (event, ids) => {
  assertResidentDefinitionSender(event);
  return residentTemplateApi.registerTemplates({ ids, store: residentAgents, files: require('./utils/residentAgentFiles').createResidentFiles(DATA_DIR), reconcile: agents => reconcileResidents({ state: { agents, error: '' } }), notify: notifyResidentDefinitionsChanged });
});
ipcMain.handle('resident-agents:save', (event, value) => {
  assertResidentDefinitionSender(event);
  const { agents, ...result } = residentAgents.save(value); // agents は書き込んだ一覧。画面へは返さない。
  if (result.ok) { reconcileResidents({ state: { agents, error: '' }, retryId: result.agent?.id }); notifyResidentDefinitionsChanged(); }
  return result;
});
ipcMain.handle('resident-agents:remove', async (event, id) => {
  assertResidentDefinitionSender(event);
  const { agents, ...result } = residentAgents.remove(id);
  if (result.ok) {
    // ランタイムが動いていない起動でも、その定義の運用記録・起動票を片付ける（失敗は警告だけ。手放しと通知は続ける）。
    if (!residentRuntime) {
      try { require('./utils/residentAgentFiles').createResidentFiles(DATA_DIR).remove(id); } catch (error) { console.warn('Resident record could not be removed:', error.message); }
    }
    reconcileResidents({ state: { agents, error: '' }, cleanup: true, removedId: id });
    try { await processRoomNotifications(); } catch (error) { console.warn('Room reply cleanup:', error.message); }
    notifyResidentDefinitionsChanged();
  }
  return result;
});
// サイドバーの一覧が、再起動しなくても定義の追加・編集・削除に追従できるようにする。
// 画面はファイルを読み直さず、本体が調停した一覧で描く。受け付けた一覧がまだ無いときは、画面がファイルを読む。
function notifyResidentDefinitionsChanged() {
  if (win && !win.isDestroyed()) win.webContents.send('resident-agents:definitions-changed', residentReconcile.agents);
}
ipcMain.handle('resident-agents:availability', event => {
  assertResidentDefinitionSender(event);
  return require('./utils/residentAvailability').residentAvailability({
    platform: process.platform, plain: globalPlainMode, setupShell: SETUP_SHELL,
  });
});
const { readRestartRequired } = require('./utils/restartRequired');
const { USER_CONFIG_MAX_BYTES, normalizeLiveConfig, changedLiveKeys, normalizeReflection, readSmallJson, advanceReflection } = require('./utils/configLiveReload');
const { createRestartApplication } = require('./utils/restartApplication');
// 組み込み用の入口（embedded.js）から起動されたときだけ値が入る。electron . では null。
const EMBEDDED_OPTIONS = getEmbeddedOptions();
const residentTemplateApi = require('./utils/residentAgentTemplates');

const SETUP_SHELL = EMBEDDED_OPTIONS?.setupShell || null;
const PANE_HOLDER = SETUP_SHELL ? null : resolvePaneHolder({ argv: process.argv, embedded: EMBEDDED_OPTIONS, warn: message => console.warn(`[vk-terminals] ${message}`) });
const HOLDER_TMUX = EMBEDDED_OPTIONS?.tmuxPath || 'tmux';
const HOLDER_ENV = { ...process.env, ...EMBEDDED_OPTIONS?.tmuxEnv };
function holderOptions() { return { tmux: HOLDER_TMUX, env: HOLDER_ENV, verifyAttach: info => verifyHolder(info), config: path.join(RESOURCE_ROOT, 'tmux-holder.conf'), record: () => residentPaneStop.server() }; }
function holderSocketPath() { return path.join(process.env.VK_TERMINALS_HOLDER_RUN_DIR || path.join(os.homedir(), '.vk-terminals', 'run'), 'tmux.sock'); }
// 接続の状態（connected・absent・unconfirmed）は、ここで1つに持つ。unconfirmed の間は新しいサーバーを作らない。
const holderConnection = require('./utils/paneHolderConnection').createHolderConnection({
  getHolder: () => tmuxHolder,
  setHolder: holder => { tmuxHolder = holder; },
  create: presence => new TmuxHolder({ ...holderOptions(), presence }),
  socket: () => tmuxHolder?.socket || holderSocketPath(),
  env: HOLDER_ENV,
  tmux: HOLDER_TMUX,
  enabled: () => PANE_HOLDER === 'tmux',
  record: () => residentPaneStop.server(),
  persisted: () => residentPaneStop.persisted(),
  flush: () => residentPaneStop.flush(),
  onConnect: holder => rememberHolderServer(holder),
});
// 保持役との接続の周期処理。常駐の機能を使わない起動（--plain・--no-claude）でも動かす。
const holderRetryTimer = PANE_HOLDER === 'tmux' && process.platform !== 'win32'
  ? setInterval(() => { holderConnection.retry().catch(error => console.warn('tmux holder retry:', error.message)); }, 2000)
  : null;
// つながったサーバーを控える。識別情報と実行ファイルの識別情報は、照会できてから足す。
async function rememberHolderServer(holder) {
  const unchanged = holderConnection.mark();
  const keep = () => residentPaneStop.rememberServer({ ...holder.server, socket: holder.socket });
  if (holder.server) keep();
  else {
    if (!await holder.identifyServer() || !unchanged()) return;
    keep();
  }
  const record = await holder.serverRecord();
  // 照会の間に接続が変わったか、別のサーバーを控えていれば、古い結果は使わない。
  const saved = residentPaneStop.server();
  if (record && unchanged() && saved?.pid === record.pid && saved.startTime === record.startTime) residentPaneStop.rememberServer(record);
}
// 引き渡し待ちの相手（entry）と同じペインか。トークンを消したあとは、控えた場所（サーバー・ペイン番号・pid）で照合する。
function isDeferredPane(entry, { token, server, paneId, pid }) {
  if (token && token === entry.token) return true;
  return !!entry.paneId && entry.paneId === paneId && entry.pid === pid
    && entry.server?.pid === server?.pid && entry.server?.startTime === server?.startTime;
}
function verifyHolder(info) {
  try { return !EMBEDDED_OPTIONS?.verifyPaneHolder || EMBEDDED_OPTIONS.verifyPaneHolder(info) === true; }
  catch (error) { console.warn(`${LOG_PREFIX} holder verification failed:`, error); return false; }
}
function holderFailure(error, socket) {
  if (error.code === 'HOLDER_VERIFICATION_FAILED') {
    blockHolderPaneCreation(error);
    throw error;
  }
  if (EMBEDDED_OPTIONS?.paneHolderFallback !== 'error') return;
  blockHolderPaneCreation(error);
  const info = { reason: String(error.message || error), socket };
  try { EMBEDDED_OPTIONS.onPaneHolderError?.(info); } catch (callbackError) { console.warn(`${LOG_PREFIX} holder error callback failed:`, callbackError); }
  throw error;
}
let tmuxHolder = null;
let holderPaneCreationBlocked = null;
function blockHolderPaneCreation(error) {
  if (holderPaneCreationBlocked?.code === 'HOLDER_VERIFICATION_FAILED' && error.code !== 'HOLDER_VERIFICATION_FAILED') return;
  holderPaneCreationBlocked = error;
}
function holderPaneCreationBlockedError() {
  const reason = holderPaneCreationBlocked.code === 'HOLDER_VERIFICATION_FAILED' ? 'verification' : 'error';
  return new Error(`VK_HOLDER_PANE_CREATION_BLOCKED:${reason}: ${holderPaneCreationBlocked.message}`);
}
const { isHelpDocument, buildHelpLaunchCommand, createHelpStatusChecker, createGuideOpener } = require('./utils/helpFeature');
const HELP_FEATURE = EMBEDDED_OPTIONS && EMBEDDED_OPTIONS.help;
const checkHelpStatus = HELP_FEATURE ? createHelpStatusChecker(EMBEDDED_OPTIONS.getHelpStatus) : null;
const GUIDE_LAUNCH = Symbol('guide launch');

// セットアップ状況の一覧を出すための部品（issue #456）。組み込みのオプションに無ければ null で、
// その場合は IPC も画面の要素も作らず、従来と同じ画面のままにする（electron . ・zip 版）。
const SETUP_FEATURE = SETUP_SHELL ? null : resolveSetupFeature({ embedded: EMBEDDED_OPTIONS });
// 確認は上限 20 秒・同時 1 本。startupSetupCheck は起動時に始めた確認（最初のペインの判断で待つ）。
const SETUP_INITIAL_WAIT_MS = 5000;
const setupStatusChecker = SETUP_FEATURE
  ? createSetupStatusChecker({ getSetupStatus: SETUP_FEATURE.getSetupStatus })
  : null;
let startupSetupCheck = null;
// 画面（renderer）・preload・アイコン・スプライト・設定スキーマ等の読み取り専用の資源の置き場所。
// 書き込みが必要なファイル（config.json 等）はここへ置かず DATA_DIR 側に置く。
const RESOURCE_ROOT = resolveResourceRoot({ embedded: EMBEDDED_OPTIONS, defaultRoot: __dirname });
// アプリにまとめられて動いている間は、資源の置き場所を読み取り専用として扱う。
const BUNDLED_RUN = isBundledRun({ isPackaged: app.isPackaged, embedded: EMBEDDED_OPTIONS });
// 二重起動の検知（issue #455）。electron . （開発・zip 版）では行わず、アプリにまとめられた
// 起動のときだけ行う。同じアプリの二重起動は requestSingleInstanceLock、zip 版との衝突は
// API サーバーのポートが埋まっているかで見分ける（ロックは userData ごとなので zip 版とは別扱いになる）。
// 知らせたあとは app.quit() ではなく app.exit(0) で抜ける。app.quit() は before-quit を通り、
// finalizeBeforeQuit() が STATE_FILE（先に動いている側が使っている states.json）を消してしまうため。
// ロックの判定は、config.json へ書き込む ensureApiToken() より前に行う（止められる側が先に動いている側の
// 設定を書き換えないため）。ポート判定は非同期なので、ensureApiToken() は whenReady 内のポート判定の後に回す。
const GUARD_ALREADY_RUNNING = shouldGuardAlreadyRunning({ isPackaged: app.isPackaged, embedded: EMBEDDED_OPTIONS });
let blockedByAlreadyRunning = false;

function showAlreadyRunningNotice(reason) {
  const notice = buildAlreadyRunningNotice({ appTitle: APP_TITLE, reason, port: API_PORT });
  dialog.showMessageBoxSync({
    type: 'info',
    title: notice.title,
    message: notice.message,
    detail: notice.detail,
    buttons: ['OK'],
  });
}

if (GUARD_ALREADY_RUNNING) {
  if (!app.requestSingleInstanceLock()) {
    blockedByAlreadyRunning = true;
    app.whenReady().then(() => {
      showAlreadyRunningNotice('lock');
      shellPathAbort.abort();
      app.exit(0);
    });
  } else {
    // 先に動いている側は、後から開かれたら前面に出す。
    app.on('second-instance', () => {
      // ウィンドウを閉じて Dock に残っている間に開かれたときは、ウィンドウを作り直す（issue #649）。
      if (reopenWindowIfClosed()) return;
      const [existingWindow] = BrowserWindow.getAllWindows();
      if (!existingWindow) return;
      if (existingWindow.isMinimized()) existingWindow.restore();
      existingWindow.focus();
    });
  }
}

// ログインシェルの PATH を反映する前の、アプリ起動時点の PATH（Codex の制限付き実行の探索候補用）。
// 未設定でも空文字にして、codexTaskPolicy 側で process.env.PATH へ戻らないようにする。
const APP_ORIGINAL_PATH = typeof process.env.PATH === 'string' ? process.env.PATH : '';

const STATE_FILE = path.join(DATA_DIR, 'states.json');
// 自動処理用 Codex に許す唯一の追加書き込み先（会話整理の引き継ぎ先。issue #428）。
const CODEX_TASK_POLICY_HANDOFF_DIR = path.join(os.homedir(), '.claude', 'handoff');

// 起動試行（attemptId）の帳簿（issue #657。仕様は docs/specification-launch-attempts.md）。
// 最初に使うときに作る。作れなければ null のままにし、次の要求でまた試す（API は LEDGER_UNAVAILABLE で拒否する）。
const LAUNCH_ATTEMPTS_DIR = path.join(DATA_DIR, 'launch-attempts');
let launchAttemptLedger = null;
function getLaunchAttemptLedger() {
  if (launchAttemptLedger) return launchAttemptLedger;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    launchAttemptLedger = launchAttempts.createLaunchAttemptLedger({
      baseDir: LAUNCH_ATTEMPTS_DIR,
      log: (message) => console.error(`[vk-terminals] ${message}`),
    });
  } catch (error) {
    console.error(`[vk-terminals] launch attempt ledger unavailable: ${error.message}`);
    launchAttemptLedger = null;
  }
  return launchAttemptLedger;
}
// 起動試行が結び付いたペインの今の状態。受領の前に閉じた・入れ替わったものを判定する。
function launchAttemptPaneState(termId, generation) {
  if (!ptys.has(termId)) return 'closed';
  return agentGenerations.get(termId) === generation ? 'alive' : 'replaced';
}

// Codex の起動オプションを検証し、タスク用ポリシーがあれば専用 CODEX_HOME を用意する。
// 新規ペイン作成（HTTP 受け口・terminal:create）と再起動（restart-agent）が全てここを通る。
// ok: false のときは Codex を起動してはならない（承認方針だけを付けた起動にもしない）。
// dryRun: true は専用 CODEX_HOME を作らず、固定できる状態かの事前確認だけを行う（HTTP 受け口用）。
// cwd はタスクの作業フォルダで、タスク用ポリシーが操作を拘束するリポジトリを決める（ポリシー付きでは必須）。
// 戻り値の discard() は、専用 CODEX_HOME を作ったのに Codex の起動に使わなかったときに呼んで回収する。
function resolveCodexLaunchOptions(engine, options, { dryRun = false, cwd, termId, generation, spawnSync } = {}) {
  let paneSend;
  if (!dryRun && engine === 'codex' && options.codexPolicy !== undefined && termId) {
    try {
      paneSend = paneSendBroker.bind({ termId, generation, cwd: fs.realpathSync(cwd) }, { staged: true });
    } catch (_) { console.warn(`${LOG_PREFIX} pane-send unavailable; launching Codex without it`); }
  }
  const resolved = resolveCodexTaskPolicyLaunchOptions(engine, options, createCodexPolicyDeps({ dryRun, cwd, paneSend, ...(spawnSync ? { spawnSync } : {}) }));
  if (!resolved.ok) { paneSend?.discard(); return resolved; }
  const discard = resolved.discard;
  return { ...resolved, activatePaneSend: () => paneSend?.activate(), discard: () => { paneSend?.discard(); return discard(); } };
}

// HTTP のリクエスト値を参照せず、ホストの実行状態だけでフック起動元を決める。
function resolveEmbeddedHookRuntimeOptions() {
  return EMBEDDED_OPTIONS !== null && app.isPackaged === true
    ? { electronHookExecPath: process.execPath }
    : {};
}

// 検証済みプリセットだけを管理領域へ書き出し、コマンド組み立て側でも再検証する。
function resolveClaudeSettingsLaunchOptions(engine, noClaude, options) {
  const validated = validateClaudeSettingsPresetForEngine(engine, noClaude, options.claudeSettingsPreset);
  if (!validated.ok) throw new Error(validated.error);
  if (validated.preset === undefined) return options;
  return {
    ...options,
    claudeSettingsPath: prepareClaudeSettingsPreset(DATA_DIR, validated.preset, {
      homeDir: os.homedir(),
      pathEnv: APP_ORIGINAL_PATH,
      ...resolveEmbeddedHookRuntimeOptions(),
      vkOrchestratorRoot: loadUserConfig().claudeSettingsPresets?.vkOrchestratorRoot,
    }),
    buildClaudeSettingsArgument,
  };
}

// Codex ポリシーの事前確認と実起動で、同じ依存値を使う。
function createCodexPolicyDeps(overrides = {}) {
  return {
    // Codex の制限付き実行が実行ファイルの探索候補にするのは、アプリ起動時に元から持っていた PATH だけ。
    // ログインシェル由来の PATH（process.env.PATH に反映済み）を渡すと候補が黙って増えるため（issue #454）。
    pathEnv: APP_ORIGINAL_PATH,
    homeDir: os.homedir(),
    validateCodexLaunchOptions,
    dataDir: DATA_DIR,
    handoffDir: CODEX_TASK_POLICY_HANDOFF_DIR,
    personalCodexHome: process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    // 設定パネルの「コマンド実行の表示を畳む」（issue #627）。起動のたびに config.json を読み、次に起動する作業ペインから反映する。
    collapseTurnDetails: resolveCollapseTurnDetails(loadUserConfig()),
    ...overrides,
  };
}
const LOG_PREFIX = '[vk-terminals]';
// 起動後に環境が変わっても判定を変えない。e2e の印がある非パッケージ版だけで有効になり、
// 配布版から GitHub 到達確認を迂回できない条件は resolver 側で固定している。
const E2E_GITHUB_REACHABILITY_OVERRIDE = resolveE2EGitHubReachabilityOverride(process.env, app.isPackaged);
const githubReachabilityCheck = E2E_GITHUB_REACHABILITY_OVERRIDE === null
  ? checkGitHubReachability
  : async () => E2E_GITHUB_REACHABILITY_OVERRIDE;
if (E2E_GITHUB_REACHABILITY_OVERRIDE !== null) {
  console.warn(`${LOG_PREFIX} VK_TERMINALS_E2E_GITHUB_REACHABILITY override in effect: ${process.env.VK_TERMINALS_E2E_GITHUB_REACHABILITY}`);
}
// Web Push（issue #396）: VAPID 鍵・購読情報（スマートフォンごとの通知の宛先）の保存先。
// apiToken（config.json の apiToken）と同様に DATA_DIR（~/.vk-terminals/）配下に置くが、
// あえて config.json とは別ファイルにする。理由（PR 本文にも記載）:
//   - config.json は利用者が手で編集する前提のファイル（README にも編集手順がある）。
//     VAPID 鍵はいったん生成したら二度と変わってはいけない値（変わると登録済みの端末
//     すべてに通知が届かなくなる）で、apiToken のような「形式が壊れていたら安全側で
//     再発行する」フォールバックは持たせられない（誤って書き換えられても検出できない）。
//   - 購読情報はサーバー（VK Terminals）が管理する状態であり、config.json のような
//     「設定」ではない。states.json（renderer から受け取った状態のキャッシュ）と
//     同じ性質の実行時データのため、同じ DATA_DIR 直下に専用ファイルとして置く。
const WEBPUSH_KEYS_FILE = path.join(DATA_DIR, 'webpush-keys.json');
const WEBPUSH_SUBSCRIPTIONS_FILE = path.join(DATA_DIR, 'webpush-subscriptions.json');
// VAPID の JWT（sub claim）に必須の連絡先識別子。個人の連絡先を埋め込まず、
// プロジェクトの配布元 URL にする（https: を要求するプッシュ配信サーバーもあるため
// mailto: ではなく https: を使う）。
const WEBPUSH_VAPID_SUBJECT = 'https://github.com/vektor-inc/vk-terminals';

// 信頼確認プロンプトの自動応答に関わる2つの時間窓を、e2e から「短縮」できるようにする
// 入口（issue #371。安藤のセキュリティレビュー・必須2）。未設定・不正値（0以下・NaN・
// Infinity・空文字等）は utils/trustPromptGate.js の既定値へ倒す（resolvePositiveFiniteMs）。
// 実時間で 30 秒（TRUST_WINDOW_MS）待つテストを避けるための調整用で、通常起動では
// 環境変数を設定しないため既定値のまま動く。
//
// max に各既定値を渡し、既定より大きい値は既定値へ切り詰める（安藤の指摘・MEDIUM・
// 必須1）。上限を設けないと、この2つの環境変数が「時間窓を延長して自動応答の防御を
// 無効化する」経路にもなってしまう（例: dotfile に export で極端に大きい値を設定される
// と、以後そのマシンでは信頼確認プロンプトへの自動応答をいつまでも許可し続ける）。
// e2e が必要としているのは短縮だけなので、上書きを短縮方向のみに制限する。
const RESOLVED_TRUST_WINDOW_MS = resolvePositiveFiniteMs(
  process.env.VK_TERMINALS_TRUST_WINDOW_MS, DEFAULT_TRUST_WINDOW_MS, { max: DEFAULT_TRUST_WINDOW_MS }
);
const RESOLVED_READY_GRACE_MS = resolvePositiveFiniteMs(
  process.env.VK_TERMINALS_READY_GRACE_MS, DEFAULT_READY_GRACE_MS, { max: DEFAULT_READY_GRACE_MS }
);
// 既定値と異なる値が採用されたときは警告ログを残す（後から切り分けやすくするため）。
if (RESOLVED_TRUST_WINDOW_MS !== DEFAULT_TRUST_WINDOW_MS) {
  console.warn(`${LOG_PREFIX} VK_TERMINALS_TRUST_WINDOW_MS override in effect: ${RESOLVED_TRUST_WINDOW_MS}ms (default ${DEFAULT_TRUST_WINDOW_MS}ms)`);
}
if (RESOLVED_READY_GRACE_MS !== DEFAULT_READY_GRACE_MS) {
  console.warn(`${LOG_PREFIX} VK_TERMINALS_READY_GRACE_MS override in effect: ${RESOLVED_READY_GRACE_MS}ms (default ${DEFAULT_READY_GRACE_MS}ms)`);
}

// ウィンドウタイトルバーおよびヘッダーに表示するアプリ名。既定は 'VK Terminals'。
// 呼び出し側（例: vk-orchestrator）が env VK_TERMINALS_APP_TITLE を渡すと、その名称
// （例: 'VK Orchestrator'）を表示する。renderer には app:get-config 経由で伝える。
// 組み込み用の入口から渡された表示名を優先する。
const APP_TITLE = resolveAppTitle({ embedded: EMBEDDED_OPTIONS, env: process.env });
// 呼び出し側（例: vk-orchestrator）が起動時に渡した GUI インスタンス識別子。
// /api/health で同じポート上の別インスタンスとの取り違えを検出できるようにする。
// 未指定・空文字の場合は後方互換のため health レスポンスへ instanceId を含めない。
const INSTANCE_ID = resolveInstanceId(process.env);
// /api/send で「本文 + 末尾 Enter」を 1 リクエストで受け取ったとき、本文と Enter を
// 分割して送るまでの待機時間（ms）。本文と \r を 1 回の write でまとめて流すと、
// Claude Code の TUI がペースト（複数行入力）扱いして末尾 \r を入力欄の改行として
// 吸収し Enter 確定にならない（URL のような長い入力で特に再現しやすい）。
// 本文を先に流して TUI の再描画が落ち着いてから Enter を送ることで確実に確定させる。
const SEND_ENTER_SPLIT_DELAY_MS = 150;
let residentPaneWatchStates = {};
let cachedStates = {};  // renderer から受け取った状態キャッシュ
// POST /api/set-status で受け付けた入力待ちと抑制の指定（termId → 指定された項目だけ）。画面の報告は受け付けより前の値で届くことがあるため、
// 終了の直前の確認と、保持役へ保存する値は、こちらを使う（#827）。
const acceptedWaitingByTermId = new Map();
function withAcceptedWaiting(layout) {
  let next = layout;
  for (const [termId, patch] of acceptedWaitingByTermId) next = applyPaneStateToLayout(next, termId, patch);
  return next;
}
// 通常 API の認証とは分離し、ペイン送信だけに使える資格情報を起動ごとに束縛する。
const { createPaneSender, createPaneSendBroker } = require('./utils/paneSend');
// 本体の別の経路（POST /api/send など）が文を送っている間のペイン。paneSend は、その間のペインへは送らない（#732）。
const externalSends = require('./utils/externalSendTracker').createExternalSendTracker();
// 個々の問い合わせは期限内だけ有効。別ウィンドウからの応答は受け付けない。
const paneScreenRequests = new Map();
// 描画の文書の世代と、いま表示中の文書が画面の要求に答えられるか（utils/screenDocumentTracker.js）。
// 世代は、主フレームの文書の切り替えの開始・描画プロセスの異常終了・ウィンドウの終了で進む。画面の応答は、要求時の世代・要求時の主フレームと一致するものだけを使い、
// 本体が応答に世代（renderGeneration）を付ける。pane send と引き継ぎの貼り付けは、本文と Enter の直前に、控えた世代との一致を確かめる（消えた文書の確認結果で書き込まない）。
const screenDocument = require('./utils/screenDocumentTracker').createScreenDocumentTracker({
  onAdvance: () => {
    // 待っている画面の要求は、消えた文書からは応答が来ないため、null で完了させる。
    for (const pending of [...paneScreenRequests.values()]) pending.finish(null);
    resetCompositionState();
  },
});
const sameFrame = (a, b) => !!a && !!b && a.processId === b.processId && a.routingId === b.routingId;
const getRenderGeneration = () => screenDocument.generation();
// 現在の文書（主フレーム）からの準備完了の通知。
function markScreenDocumentReady(event) {
  if (!win || win.isDestroyed()) return;
  if (!sameFrame(event.senderFrame, win.webContents.mainFrame)) return;
  screenDocument.ready();
}
ipcMain.on('terminal:pane-screen-response', (event, requestId, state) => {
  if (!isInternalBrowserSender(event)) return; // 送信元の確認を、隣の処理と揃える。
  const pending = paneScreenRequests.get(requestId);
  if (pending && event.sender === pending.sender && sameFrame(event.senderFrame, pending.frame) && pending.generation === getRenderGeneration()) pending.finish(state);
});
function requestPaneScreen(id) {
  if (!win || win.isDestroyed() || !screenDocument.isReady()) return Promise.resolve(null);
  const generation = agentGenerations.get(id);
  if (agentLifecycles.get(id, generation) !== 'running') return Promise.resolve(null);
  const snapshot = conditionalTerminalInput.capture(id, generation);
  if (!snapshot) return Promise.resolve(null);
  return new Promise(resolve => {
    const requestId = require('node:crypto').randomUUID();
    const sender = win.webContents;
    const frame = sender.mainFrame;
    const requestedGeneration = getRenderGeneration();
    const finish = state => {
      clearTimeout(timer); paneScreenRequests.delete(requestId);
      // 応答には、本体が世代を付ける（描画側からの値は使わない）。受け取った側は、いまの世代との一致で、消えた文書の応答かを見分ける。
      resolve(agentLifecycles.get(id, generation) === 'running' && requestedGeneration === getRenderGeneration() && state && typeof state === 'object' ? { ...state, renderGeneration: requestedGeneration } : null);
    };
    const timer = setTimeout(() => finish(null), 700);
    paneScreenRequests.set(requestId, { sender, frame: { processId: frame.processId, routingId: frame.routingId }, generation: requestedGeneration, finish });
    try { sender.send('terminal:pane-screen-request', requestId, id, snapshot); }
    catch (_) { finish(null); }
  });
}
const paneSender = createPaneSender({
  getPty: id => ptys.get(id),
  isTargetHeld: id => (residentRuntime?.handoff.isRestarting(id) === true ? 'restarting' : residentRuntime?.handoff.isHolding(id) === true),
  // 常駐エージェントのペイン（起動途中・復元直後を含む）へは、この入口から送らない。
  isResidentTarget: id => isProtectedResidentPane(id),
  // 利用者が変換中、または本体の別の経路が送信中のペインは、入力欄が空に見えても送らない。
  getTargetActivity: id => (externalSends.isActive(id) ? 'sending' : (imeComposing.has(String(id)) ? 'composing' : null)),
  // 宛先の予約を、POST /api/send と共有する。paneSend の送信中は /api/send を断り、/api/send の送信中・余韻の間は paneSend が断る。
  holdTarget: id => externalSends.holdForPaneSend(id),
  // 本文を貼り付けたあとに変換が始まった（終わった）場合も、Enter の直前に見つけるため、変換の開始の回数を見る。
  humanInput: { mark: id => imeStarts.get(String(id)) || 0, changedSince: (id, mark) => (imeStarts.get(String(id)) || 0) !== mark || imeComposing.has(String(id)) },
  requestScreen: requestPaneScreen,
  getSourceName: id => Object.values(cachedStates).find(state => String(state.termId) === id)?.apiTitle,
  audit: require('./utils/paneSendLog').createPaneSendLog(DATA_DIR),
  getGeneration: id => agentGenerations.get(id),
  getRenderGeneration,
  guard: conditionalTerminalInput,
  getWriteVersion: id => conditionalTerminalInput.getWriteVersion(id),
  getState: id => {
    const generation = agentGenerations.get(id);
    if (agentLifecycles.get(id, generation) !== 'running') return undefined;
    return Object.values(cachedStates).find(state => String(state.termId) === id);
  },
  evidence: async (id, token, since) => {
    const response = await buildTranscriptEvidenceResponse({
      searchParams: new URLSearchParams({ termId: id, token, since: String(since) }),
      paneExists: termId => ptys.has(termId),
      getPaneState: termId => Object.values(cachedStates).find(state => String(state.termId) === termId),
    });
    return response.body.result === 'delivered';
  },
});
const paneSendBroker = createPaneSendBroker(paneSender);
// 常駐エージェントがほかのペインを見て、作業ペインへ指示を送る入口（#732）。専用の待受と資格情報で、通常の API とは分ける。
// 最新の定義（ファイルを読み直して正規化したもの）。読めないときは undefined、定義が無いときは null。
function latestResidentDefinition(id) {
  const state = residentAgents.read();
  if (state.error) return undefined;
  const agent = state.agents.find(item => item.id === id);
  return agent ? require('./utils/residentAgents').normalize(agent) : null;
}
// 常駐エージェント同士の相談ルーム（#734）。保存・投稿の受付・メンションの解釈・新着の配達・往復の上限・スレッドの一時停止と削除は utils/residentRoom.js が持ち、ここでは外との境界だけを渡す。
// 配達は、ランタイムの「いま届けてよいか」と、引き継ぎの預かった文と同じ貼り付けの経路（送信の予約つき）を使う。さらに、宛先のペインを paneSend と共有する予約で押さえ、POST /api/send と混ざらないようにする。
async function deliverResidentNotice(id, text, { shouldContinue, maxChars, onSubmitted, onDetail }) {
  const refused = (reason, detail) => { onDetail?.(detail); return { status: 'not-sent', reason }; };
  const termId = residentRuntime?.states().find(state => state.id === id)?.termId;
  if (!termId) return refused('starting', 'no-pane');
  const pane = String(termId);
  // 利用者が変換中のペイン・本体の別の経路（POST /api/send など）が送信中のペインへは書かない。貼り付けの最中に変換が始まったときも止める。
  if (imeComposing.has(pane)) return refused('input-not-empty', 'composing');
  const release = externalSends.holdForPaneSend(pane);
  if (!release) return refused('external-send', 'pane-held');
  const imeMark = imeStarts.get(pane) || 0;
  let refusedByComposing = false; // 配達ログで、呼び出し側の拒否のうち、変換が原因のものを見分ける。
  try {
    return await residentRuntime.deliverRoom(id, text, {
      maxChars, onSubmitted,
      onDetail: (detail, logReason) => (refusedByComposing && logReason === 'not-sent' ? onDetail?.('composing', 'input-not-empty') : onDetail?.(detail, logReason)),
      shouldContinue: () => {
        refusedByComposing = imeComposing.has(pane) || (imeStarts.get(pane) || 0) !== imeMark;
        return !refusedByComposing && shouldContinue() === true;
      },
    });
  } finally { release(); }
}
let visibleResidentRoom = null;
// 定義されている常駐エージェントの ID と名前（読めないとき null）。
function listResidentNames() {
  const state = residentAgents.read();
  return state.error ? null : { agents: state.agents.map(({ id, name }) => ({ id, name })) };
}
// 相談ルームの配達と常駐の起動し直しを見送った理由の記録（#827）。
const residentDeliveryLog = require('./utils/residentDeliveryLog').createResidentDeliveryLog(DATA_DIR);
const residentRoom = require('./utils/residentRoom').createResidentRoom({
  files: require('./utils/residentRoomFiles').createRoomFiles(DATA_DIR),
  attachments: require('./utils/residentRoomAttachments').createRoomAttachments(DATA_DIR),
  workPaneState: key => residentWorkPanes.state(key),
  responseReader: require('./utils/residentRoomNoReply').createResponseReader(),
  conversation: id => residentRuntime?.states().find(state => state.id === id) || null,
  listDefinitions: listResidentNames,
  isStopped: id => residentRuntime?.isStopped(id) === true,
  isStopUnconfirmed: id => residentRuntime?.isStopUnconfirmed(id) === true,
  canDeliver: (id, options) => {
    if (residentRuntime) return residentRuntime.canDeliver(id, options);
    options?.onDetail?.('runtime-missing');
    return Promise.resolve({ ok: false, reason: 'starting' });
  },
  deliver: deliverResidentNotice,
  log: residentDeliveryLog,
  maxRounds: () => (liveConfig ? liveConfig.residentRoomMaxRounds : undefined),
  stopMark: id => (residentRuntime ? residentRuntime.stopRevision(id) : 0),
  notify: ({ threadId }) => { if (win && !win.isDestroyed()) win.webContents.send('resident-room:changed', { threadId }); processRoomNotifications().catch(error => console.warn('Room notification:', error.message)); },
});
const residentPaneWatch = require('./utils/residentPaneWatch').createResidentPaneWatch({
  files: require('./utils/residentPaneWatch').createWatchFiles(DATA_DIR),
  matchesWork: (id, key) => workPaneMark(id)?.key === key,
  getStates: () => Object.values(residentPaneWatchStates || {}),
  isOpen: id => ptys.has(id), isResident: id => isProtectedResidentPane(id),
  isStopped: id => !residentRuntime || residentRuntime.isStopped(id),
  stopMark: id => residentRuntime?.stopRevision(id) || 0,
  canDeliver: id => residentRuntime ? residentRuntime.canDeliver(id) : Promise.resolve({ ok: false }),
  deliver: deliverResidentNotice,
  notify: id => {
    const state = residentRuntime?.states().find(item => item.id === id);
    if (state) residentAdapter.notify({ ...state, watchingPanes: residentPaneWatch.panes(id) });
  },
});
// 作業の依頼は main の台帳だけで所有者を決め、画面へ本文を渡さない。
const workPaneRequests = new Map();
const workPaneMarks = new Map();
const workPaneValidation = require('./utils/residentWorkPaneRequest');
const residentWorkPanes = require('./utils/residentWorkPanes').createResidentWorkPanes({
  files: require('./utils/residentWorkPanes').createWorkPaneFiles(DATA_DIR),
  authorize: cwd => workPaneValidation.resolveWorkPaneDirectory(cwd, { searchPaths: workPaneValidation.readWorkspaceSearchPaths(), newPaneStartupDir: loadUserConfig().newPaneStartupDir }),
  alive: entry => !!ptys.get(entry.pane) && workPaneMark(entry.pane)?.key === entry.key,
  restorationComplete: false,
  paneState: entry => Object.values(residentPaneWatchStates || {}).find(state => String(state?.termId) === entry.pane),
  notify: changes => { if (win && !win.isDestroyed()) win.webContents.send('resident-room:work-panes-changed', changes); },
  create: async (source, request, directory, entry, bind) => {
    const result = await createAdditionalPane(directory.path, { work: { source, request, directory, entry, bind } });
    if (!result.error && entry.pane) residentPaneWatch.acceptWork(source.residentId, entry.pane);
    return result.error ? { ok: false, reason: result.error.includes('unsupported-shell') ? 'unsupported-shell' : result.error === 'Work directory changed.' ? 'directory-changed' : 'launch-failed', message: result.error === 'Work directory changed.' ? '確認したフォルダが変わったため開きませんでした。利用者にフォルダの確認を依頼し、確認後に新しい ID で依頼してください。' : result.error.includes('unsupported-shell') ? '対応していないシェルです。利用者に sh・bash・zsh のいずれかへの設定変更を依頼してください。' : '作業ペインを開けませんでした。' } : { ok: true };
  },
  record: (source, entry) => residentRoom.recordWorkPane(source, entry),
});
function workPaneMark(id) {
  const pane = ptys.get(id);
  const cached = workPaneMarks.get(id);
  if (cached?.pty === pane && pane) return cached.entry;
  workPaneMarks.delete(id);
  if (!pane) return undefined;
  const entry = residentWorkPanes.entries().find(e => e.pane === id && e.holder && e.holder === pane.paneId && e.holderPid === pane.pid
    && e.holderStart && e.holderStart === processStartTime(pane.pid));
  if (entry) workPaneMarks.set(id, { entry, pty: pane });
  return entry;
}

const residentPaneAccess = require('./utils/residentPaneAccess').createResidentPaneAccess({
  // 資格情報に結び付いた常駐の「いまの起動」を、本体の持ち主の記録から引く。定義が無い・持ち主が変わっていれば null（失効）。
  resolveSource: ({ residentId, ownerToken }) => {
    const termId = residentAdapter?.paneOf({ residentId, ownerToken });
    if (!termId) return null;
    // 停止の要求・アプリの終了・持ち主の切り替えも、ランタイムの記録で確かめる（受付時と処理の途中で同じ判定を使う）。
    // 照合は、最新の定義（latestDefinition。読めない・無いときは不許可）と、起動した CLI の定義の一致（制限の版だけが古い起動は当時の式で照合）、取りやめた候補でないことを含む。
    // 認可と名前は、1 回の読み取りの結果を両方に使う。
    const agent = latestResidentDefinition(residentId);
    const epoch = residentRuntime?.paneAccessEpoch({ residentId, ownerToken, termId }, { definition: agent });
    if (!Number.isSafeInteger(epoch) || !agent) return null;
    return {
      termId, name: agent.name,
      // 受け付けた時の認可の改訂番号。以後の照合は、この番号のまま一度も無効になっていないことを条件にする。
      epoch,
      isCurrent: () => residentAdapter?.paneOf({ residentId, ownerToken }) === termId,
      inHandoff: () => !!residentRuntime?.handoff.byTermId(termId)?.record.handoff,
    };
  },
  getStates: () => Object.values(cachedStates || {}),
  isOpen: id => ptys.has(id),
  isResident: id => isProtectedResidentPane(id),
  send: paneSender.fromResident,
  room: residentRoom,
  issueCreation: require('./utils/residentIssueCreation').createResidentIssueCreation({ room: residentRoom }),
  watch: residentPaneWatch,
  openWorkPane: (source, input) => residentWorkPanes.open(source, input),
  history: require('./utils/residentHistory').createResidentHistory({ registration: () => ({ searchPaths: workPaneValidation.readWorkspaceSearchPaths(), newPaneStartupDir: loadUserConfig().newPaneStartupDir }) }),
  socketDirectory: path.join(DATA_DIR, 'resident-pane-access'),
});
let httpServer = null;
let apiRequireAuthAlwaysRuntime = false;
let apiServerRuntimeStatus = {
  phase: 'pending',
  startupHost: '',
  actualHost: '',
  errorCode: '',
  fellBack: false,
};

const MENU_ACTION_TYPES = new Set(['open-settings', 'open-url']);
const MENU_MAX_SECTIONS = 20;
const MENU_MAX_ITEMS = 50;
const MENU_MAX_CHILDREN = 20;
const MENU_MAX_TEXT = 200;
const MENU_MAX_SOURCE = 100;
const MENU_MAX_ICON = 8;
const menuSources = new Map();

// 宣言的ウィジェット（tasks-widget.json）の監視。旧 tasks-view.json とは別系統で監視し、
// dual-write 期間は新パス（widget）を優先する。
const WIDGET_POLL_INTERVAL_MS = 3000;
const WIDGET_WATCH_DEBOUNCE_MS = 150;
let widgetFilePath = '';
let widgetWatch = null;
let widgetPollTimer = null;
let widgetDebounceTimer = null;
let widgetLastRaw = Symbol('widgetLastRaw:init');
let widgetPayload = null;
let addonWidgetSnapshot = '[]';
let addonWidgetPollTimer = null;

function validateUrlField(raw, fieldName) {
  if (raw === '' || raw == null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `${fieldName} must be a string` };
  }
  if (raw.length > 2048) {
    return { ok: false, error: `${fieldName} too long (max 2048 chars)` };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(raw);
  } catch (_e) {
    return { ok: false, error: `invalid ${fieldName}` };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { ok: false, error: `${fieldName} must be http(s)` };
  }
  return { ok: true, value: raw };
}

function isSafeMenuIcon(icon) {
  if (typeof icon !== 'string') return false;
  const value = icon.trim();
  if (!value || value.length > MENU_MAX_ICON || /[<>&]/.test(value)) return false;
  return /^(?:\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?)(?:\s?(?:\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?))?$/u.test(value);
}

function validateMenuItem(raw, source, depth, seenIds) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'menu item must be an object' };
  }
  if (typeof raw.id !== 'string' || !raw.id.trim()) {
    return { ok: false, error: 'menu item id required' };
  }
  if (raw.id.length > MENU_MAX_TEXT) {
    return { ok: false, error: 'menu item id too long' };
  }
  const itemKey = `${source}:${raw.id}`;
  if (seenIds.has(itemKey)) {
    return { ok: false, error: 'duplicate menu item id' };
  }
  seenIds.add(itemKey);

  if (typeof raw.label !== 'string' || !raw.label.trim()) {
    return { ok: false, error: 'menu item label required' };
  }
  if (raw.label.length > MENU_MAX_TEXT) {
    return { ok: false, error: 'menu item label too long' };
  }

  const item = {
    id: raw.id.trim(),
    label: raw.label,
  };
  if (raw.icon != null && raw.icon !== '') {
    if (!isSafeMenuIcon(raw.icon)) {
      return { ok: false, error: 'menu item icon must be emoji only' };
    }
    item.icon = raw.icon.trim();
  }

  if (raw.action != null) {
    if (!raw.action || typeof raw.action !== 'object' || Array.isArray(raw.action)) {
      return { ok: false, error: 'menu item action must be an object' };
    }
    if (!MENU_ACTION_TYPES.has(raw.action.type)) {
      return { ok: false, error: 'unsupported menu action' };
    }
    if (raw.action.type === 'open-settings') {
      item.action = { type: 'open-settings' };
    } else if (raw.action.type === 'open-url') {
      const r = validateUrlField(raw.action.url, 'action.url');
      if (!r.ok || !r.value) {
        return { ok: false, error: r.error || 'action.url required' };
      }
      item.action = { type: 'open-url', url: r.value };
    }
  }

  if (raw.children != null) {
    if (!Array.isArray(raw.children)) {
      return { ok: false, error: 'menu item children must be an array' };
    }
    if (depth >= 1) {
      return { ok: false, error: 'menu item children depth exceeded' };
    }
    if (raw.children.length > MENU_MAX_CHILDREN) {
      return { ok: false, error: `menu item children too many (max ${MENU_MAX_CHILDREN})` };
    }
    const children = [];
    for (const child of raw.children) {
      const r = validateMenuItem(child, source, depth + 1, seenIds);
      if (!r.ok) return r;
      children.push(r.item);
    }
    item.children = children;
  }

  return { ok: true, item };
}

function validateMenuSection(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'menu section must be an object' };
  }
  const sourceRaw = typeof raw.source === 'string' ? raw.source : options.defaultSource;
  if (typeof sourceRaw !== 'string' || !sourceRaw.trim()) {
    return { ok: false, error: 'source required' };
  }
  if (sourceRaw.length > MENU_MAX_SOURCE) {
    return { ok: false, error: `source too long (max ${MENU_MAX_SOURCE} chars)` };
  }
  if (!Array.isArray(raw.items)) {
    return { ok: false, error: 'items array required' };
  }
  if (raw.items.length > MENU_MAX_ITEMS) {
    return { ok: false, error: `items too many (max ${MENU_MAX_ITEMS})` };
  }
  const source = sourceRaw.trim();
  const section = { source, items: [] };
  if (raw.title != null) {
    if (typeof raw.title !== 'string') {
      return { ok: false, error: 'title must be a string' };
    }
    if (raw.title.length > MENU_MAX_TEXT) {
      return { ok: false, error: 'title too long' };
    }
    section.title = raw.title;
  }

  const seenIds = new Set();
  for (const item of raw.items) {
    const r = validateMenuItem(item, source, 0, seenIds);
    if (!r.ok) return r;
    section.items.push(r.item);
  }
  return { ok: true, section };
}

function getConfigMenuSections() {
  const config = liveConfig || loadUserConfig();
  const rawSections = Array.isArray(config.menuItems) ? config.menuItems : [];
  if (!rawSections.length) return [];
  if (rawSections.length > MENU_MAX_SECTIONS) {
    console.error(`${LOG_PREFIX} config menuItems too many (max ${MENU_MAX_SECTIONS})`);
    return [];
  }
  const sections = [];
  for (const raw of rawSections) {
    const r = validateMenuSection(raw, { defaultSource: 'config' });
    if (!r.ok) {
      console.error(`${LOG_PREFIX} invalid config menu item: ${r.error}`);
      return [];
    }
    sections.push(r.section);
  }
  return sections;
}

function mergedMenuSections() {
  return [
    ...getConfigMenuSections(),
    ...Array.from(menuSources.values()),
  ];
}

function pushMenuUpdate() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('menu:update', mergedMenuSections());
  }
}

function normalizeAbsoluteConfigPath(config, keys) {
  for (const key of keys) {
    const raw = config && typeof config[key] === 'string' ? config[key].trim() : '';
    if (raw && path.isAbsolute(raw)) return raw;
  }
  return '';
}

// 新 tasks-widget.json（宣言的ウィジェット）の絶対パス。widgetFile 優先、tasksWidgetPath も受け付ける。
function normalizeTasksWidgetFile(config) {
  return normalizeAbsoluteConfigPath(config, ['widgetFile', 'tasksWidgetPath', 'tasksWidgetFile']);
}

// 旧 tasks-view.json の絶対パス。dual-write 期間の後方互換注記（legacyNotice）判定にのみ使う。
function normalizeTasksFile(config) {
  return normalizeAbsoluteConfigPath(config, ['tasksFile', 'tasksViewPath']);
}

function normalizeCommandsFile(config) {
  return normalizeAbsoluteConfigPath(config, ['commandsPath', 'tasksCommandFile']);
}

// tasks-widget.json を読み、契約に沿ってサニタイズしたウィジェットを返す。
// ファイルが無い・JSON が壊れている・kind が契約外のときは widget: null を返す。
function readWidgetFromFile(filePath) {
  let raw = null;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (_e) {
    return { raw: null, widget: null };
  }
  try {
    const parsed = JSON.parse(raw);
    // サーバー側の検証（防御的サニタイズ）。tone/field/action/rel の allowlist・文字長上限・
    // URL の http(s) 検証・payload のプリミティブ化をここで行い、renderer へ渡す前に安全化する。
    const widget = widgetContract.sanitizeWidget(parsed);
    return { raw, widget };
  } catch (e) {
    console.error(`${LOG_PREFIX} Failed to parse tasks widget: ${filePath}`, e.message);
    return { raw, widget: null };
  }
}

// renderer / モバイルへ配る中継ペイロードを組み立てる。
// dual-write 期間: 新 widget があればそれを描画。無く旧 tasks-view.json だけがある場合は
// タスク語彙を復活させず legacyNotice のみ立てる（意味論には踏み込まない）。
function buildWidgetPayload(widget) {
  const config = loadUserConfig();
  const legacyConfigured = !!normalizeTasksFile(config);
  const legacyNotice = !widget && legacyConfigured;
  return {
    widget: widget || null,
    legacyNotice,
    commandsConfigured: !!normalizeCommandsFile(config),
  };
}

// commands.jsonl へ 1 行追記する共通機構（新 action は増やさない）。
async function appendTaskCommand(command, commandsFile = normalizeCommandsFile(loadUserConfig())) {
  if (!commandsFile) {
    return { ok: false, error: 'commands-file-not-configured' };
  }
  await fs.promises.mkdir(path.dirname(commandsFile), { recursive: true });
  await fs.promises.appendFile(commandsFile, `${JSON.stringify(command)}\n`, 'utf8');
  return { ok: true, id: command.id };
}

// 宣言のコマンド断片（単項目・apply-batch・再取得の依頼 refresh-tasks・開始の依頼 start-task）を受け取り、契約 allowlist で検証してから
// 一意 id と requestedAt を付与し commands.jsonl へ追記する。ビューア（VK Terminals）が id と
// requestedAt を付与する契約なので、ここで crypto.randomUUID と ISO8601 を採番する。
async function submitWidgetCommand(fragment) {
  try {
    const commandsFile = normalizeCommandsFile(loadUserConfig());
    if (!commandsFile) {
      return { ok: false, error: 'commands-file-not-configured' };
    }
    const action = fragment && fragment.action;
    // 再取得の依頼はタスクに紐づかないため、id に refresh- を付けて見分けやすくする。
    // 開始の依頼も id に start- を付けて見分けやすくする（vk-orchestrator#979 の書式例に合わせる）。
    let idPrefix = '';
    if (action === widgetContract.REFRESH_ACTION) idPrefix = 'refresh-';
    else if (action === widgetContract.START_ACTION) idPrefix = 'start-';
    const meta = {
      id: `${idPrefix}${crypto.randomUUID()}`,
      requestedAt: new Date().toISOString(),
    };
    let command;
    if (action === 'apply-batch') command = widgetContract.buildBatchCommandLine(fragment, meta);
    else if (action === widgetContract.REFRESH_ACTION) command = widgetContract.buildRefreshCommandLine(fragment, meta);
    else if (action === widgetContract.START_ACTION) command = widgetContract.buildStartCommandLine(fragment, meta);
    else command = widgetContract.buildCommandLine(fragment, meta);
    if (!command) {
      return { ok: false, error: 'invalid-command' };
    }
    return appendTaskCommand(command, commandsFile);
  } catch (e) {
    console.error(LOG_PREFIX, e);
    return { ok: false, error: 'internal-error' };
  }
}

function widgetCommandHttpStatus(result) {
  if (!result || result.ok) return 200;
  if (result.error === 'commands-file-not-configured') return 409;
  if (result.error === 'invalid-command') return 400;
  return 500;
}

function currentWidgetPayload() {
  if (widgetPayload) return widgetPayload;
  const config = loadUserConfig();
  const filePath = normalizeTasksWidgetFile(config);
  const widget = filePath ? readWidgetFromFile(filePath).widget : null;
  widgetPayload = buildWidgetPayload(widget);
  return widgetPayload;
}

function pushWidgetUpdate() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('widgets:update', currentWidgetPayload());
}

// ファイルが原子的に置き換わっても一覧を追従させる。
function refreshAddonWidgets(forceSend = false) {
  const entries = addonWidgets.readDeclarations(loadUserConfig());
  const snapshot = JSON.stringify(entries);
  if (forceSend || snapshot !== addonWidgetSnapshot) {
    addonWidgetSnapshot = snapshot;
    if (win && !win.isDestroyed()) win.webContents.send('addon-widgets:update', entries);
  }
}

function refreshWidgetSnapshot(forceSend = false) {
  const config = loadUserConfig();
  widgetFilePath = normalizeTasksWidgetFile(config);
  const next = widgetFilePath ? readWidgetFromFile(widgetFilePath) : { raw: null, widget: null };
  const changed = next.raw !== widgetLastRaw;
  widgetLastRaw = next.raw;
  widgetPayload = buildWidgetPayload(next.widget);
  if (changed || forceSend) pushWidgetUpdate();
}

function scheduleWidgetRefresh() {
  if (widgetDebounceTimer) clearTimeout(widgetDebounceTimer);
  widgetDebounceTimer = setTimeout(() => {
    widgetDebounceTimer = null;
    refreshWidgetSnapshot(true);
  }, WIDGET_WATCH_DEBOUNCE_MS);
}

function startWidgetWatcher() {
  widgetFilePath = normalizeTasksWidgetFile(loadUserConfig());
  refreshWidgetSnapshot(false);
  refreshAddonWidgets(false);
  addonWidgetPollTimer = setInterval(() => refreshAddonWidgets(false), WIDGET_POLL_INTERVAL_MS);
  if (!widgetFilePath) return;

  try {
    const dir = path.dirname(widgetFilePath);
    const base = path.basename(widgetFilePath);
    widgetWatch = fs.watch(dir, (eventType, filename) => {
      if (!filename || String(filename) === base) scheduleWidgetRefresh();
    });
    widgetWatch.on('error', (e) => {
      console.error(`${LOG_PREFIX} widget watcher failed:`, e && e.message);
    });
  } catch (e) {
    console.error(`${LOG_PREFIX} Failed to watch widget file: ${widgetFilePath}`, e && e.message);
  }

  widgetPollTimer = setInterval(() => refreshWidgetSnapshot(false), WIDGET_POLL_INTERVAL_MS);
}

function stopWidgetWatcher() {
  if (addonWidgetPollTimer) clearInterval(addonWidgetPollTimer);
  addonWidgetPollTimer = null;
  if (widgetDebounceTimer) clearTimeout(widgetDebounceTimer);
  widgetDebounceTimer = null;
  if (widgetPollTimer) clearInterval(widgetPollTimer);
  widgetPollTimer = null;
  if (widgetWatch) {
    try { widgetWatch.close(); } catch (_e) {}
  }
  widgetWatch = null;
}

// loadUserConfig() / resolveTokenConfigPath()（アクセストークン専用パス解決）が
// 共有する設定ファイルの探索候補。両者の探索順がずれると、一方だけが後方互換パスを
// 見つけて他方が見つけない、という事故が起きる（issue #313 レビュー対応・中-1/中-2）ため、
// 候補配列そのものをこの 1 か所で共有する。
function userConfigCandidatePaths() {
  return listUserConfigCandidatePaths({
    dataDir: DATA_DIR,
    resourceRoot: RESOURCE_ROOT,
    homeDir: os.homedir(),
    bundled: BUNDLED_RUN,
  });
}

/**
 * ユーザー設定を読み込む。
 * 読み込み順:
 *   1. ~/.vk-terminals/config.json（ユーザー固有設定）
 *   2. {appDir}/config.json（リポジトリローカル設定。アプリにまとめられた起動では読まない）
 *   3. ~/.claude/terminals-config.json（後方互換）
 * どちらも存在しない場合は空オブジェクトを返す。
 *
 * @returns {{ initialCommand?: string, additionalPanes?: Array<{cwd: string}>, waitingExcludeCwdPatterns?: string[], tasksFile?: string }} 設定オブジェクト
 */
function loadUserConfig() {
  return readUserConfig().config;
}

function readUserConfig() {
  const candidates = userConfigCandidatePaths();

  for (const configPath of candidates) {
    if (fs.existsSync(configPath)) {
      try {
        const raw = readSmallJson(configPath, USER_CONFIG_MAX_BYTES);
        normalizeLiveConfig(raw);
        return { config: raw, configPath };
      } catch (e) {
        console.error(`${LOG_PREFIX} Failed to parse config: ${configPath}`, describeErrorKind(e));
      }
    }
  }

  return { config: {}, configPath: null };
}

// app が ready になる前に GPU スイッチを適用する（appendSwitch は ready 前に呼ぶ必要がある）。
// config.json の gpu も見るため loadUserConfig 定義後に実行する（env 未指定時に config を採用）。
const appliedGpuMode = applyGpuMode(app, { configMode: loadUserConfig().gpu });
const gpuStartup = getGpuStartup();
if (appliedGpuMode) console.log(`${LOG_PREFIX} GPU mode: ${appliedGpuMode} (${gpuStartup.reason})`);

// テストや並列起動時は環境変数で上書きし、未指定時は config.json の port を採用する。
// loadUserConfig() は DATA_DIR を参照するため、DATA_DIR / loadUserConfig 定義後に算出する。
const API_PORT = (() => {
  const raw = Number(process.env.VK_TERMINALS_API_PORT ?? loadUserConfig().port);
  return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : 13847;
})();

// ─── アクセストークン（issue #313）────────────────────────────────────────────
// 初回起動時に暗号論的に安全な乱数でトークンを生成し、config.json の apiToken へ
// 保存する（利用者に安全な文字列を考えさせない）。永続化に失敗した場合はメモリ上
// だけの一時トークンで起動する（この場合、次回起動でトークンが変わり、登録済みの
// 端末はすべて再登録が必要になる。apiHost が 127.0.0.1 のまま＝認証不要な状態なら
// 実害が無いため、警告ログのみでそのまま起動する）。
// ensureApiToken / persistApiToken は resolveOwnConfigTargetPath 定義の直後にある
// （関数宣言は巻き上げられるため、定義位置がここより下でも呼び出せる）。
let API_TOKEN = '';
let apiTokenPersisted = false;
function initApiToken() {
  ({ token: API_TOKEN, persisted: apiTokenPersisted } = ensureApiToken());
  if (!apiTokenPersisted) {
    console.warn(`${LOG_PREFIX} Failed to persist API token to config.json. Using an in-memory token for this session only; it will change (and re-registration will be required on mobile) after the next restart.`);
  }
}
// 二重起動の検知を行う起動では、ポート判定を通ってから whenReady 内で呼ぶ。
if (!GUARD_ALREADY_RUNNING) initApiToken();

function normalizeApiHost(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '127.0.0.1';
}

// ─── Web Push（issue #396）────────────────────────────────────────────────────
// VAPID 鍵の準備状況。
//   - vapidKeys: 準備できた鍵ペア（{ publicKey, privateKey }）。未準備なら null。
//   - vapidUnavailable: 生成・検証・setVapidDetails() のいずれかに失敗し、通知機能を
//     使えないと確定した状態（安藤のセキュリティレビュー指摘・HIGH-1）。この状態でも
//     アプリの起動・他機能には影響させない（通知機能だけを無効化する）。
// 生成そのものは ensurePushReady() が遅延して行う（下記 LOW-8 対応）。ここでは
// 「既に有効な鍵ファイルがあるなら読み込む」ところまでを起動時に済ませる。
let vapidKeys = null;
let vapidUnavailable = false;
tryLoadExistingVapidKeys();

// 購読情報（端末ごとの通知の宛先）はメモリ上に保持し、起動時に一度だけファイルから読み込む。
// 追加・削除のたびに savePushSubscriptions() で永続化する（apiToken 同様、頻繁に書き換わる
// ものではないため TTL メモ化はせずファイル I/O のたびに読み書きしても実用上問題ない）。
let pushSubscriptions = loadPushSubscriptions();

// 通知の送信契機（状態が変わった瞬間）を判定するための直前スナップショット
// （termId → { waiting, waitingMerge }）。ipcMain.on('terminal:report-states', ...) の
// たびに computeNotificationEvents() で更新する（utils/notificationTrigger.js 参照）。
let notificationSnapshot = {};
// プロセス起動後、terminal:report-states を最初に受け取ったかどうか（司の指摘・W-2）。
// notificationSnapshot はプロセス起動のたびに空から始まるため、最初の報告では
// 「既に入力待ち・マージ待ちだったペイン」も prevSnapshot 側が空 = 未入力待ち扱いになり、
// 実際には状態が変わっていないのに通知イベントとして計算されてしまう。とくにマージ待ちは
// vk-orchestrator が同じ値を送り続けるため、再起動のたびに同じペインへ通知が飛ぶ形になり、
// issue #396 の完了条件「状態が変わった瞬間だけ送る」に反する。
// そのため最初の1回の報告はスナップショットの「基準」を記録するだけにし、通知は送らない
// （handleNotificationTriggers() 側で判定）。この判定はペインごとではなく、このフラグで
// プロセス全体で1回だけに揃える。terminal:report-states は renderer が2秒ごとに全ペイン分の
// states をまとめて1回の IPC で送る構成（renderer/app.js）のため、ipcMain.on の1回目の
// 呼び出しが「起動後最初の報告」と一致し、ペイン単位のずれは生じない。
let notificationBaselineEstablished = false;

// 通知の有効期限（TTL）と、応答の無い宛先への接続を打ち切るまでの時間
// （安藤のセキュリティレビュー指摘・MEDIUM-5）。
//   - web-push の既定 TTL は 4 週間（実装を確認済み。PR 本文に記載）。通信できない間に
//     溜まった通知が数日後にまとめてロック画面へ並ぶのを避けるため、900 秒（15分）に
//     短縮する。入力待ち・マージ待ちは「今すぐ気づいてほしい」通知であり、届かないまま
//     長時間経った通知はもう気づく意味が薄いため。
//   - timeout 未指定だと応答しない宛先への接続が開いたままになりうるため 10 秒で打ち切る。
const PUSH_TTL_SECONDS = 900;
const PUSH_TIMEOUT_MS = 10000;
// 相談ルームの通知の内容は本体で持ち、Push には参照 ID だけを入れる（issue #825）。
const roomPushRefs = require('./utils/residentRoomPushRefs').createRoomPushRefs({ ttlMs: PUSH_TTL_SECONDS * 1000 });
// スリープをまたいだ通知の内容は無効にする（消した後の問い合わせには返さない）。powerMonitor は app の ready の後に使う。
function clearRoomPushRefsAcrossSleep(powerMonitor) {
  powerMonitor.on('suspend', () => roomPushRefs.clear());
  powerMonitor.on('resume', () => roomPushRefs.clear());
}

/**
 * 通知機能を使う直前（VAPID 公開鍵の取得・購読登録・送信）に呼ぶ。鍵がまだ無ければ
 * ここで初めて生成する（LOW-8: 一度も通知を使ったことが無い環境に秘密鍵ファイルを
 * 新規生成しない）。生成・検証・setVapidDetails() のいずれかに失敗した場合は
 * vapidUnavailable を立てて以後は再試行せず false を返す（HIGH-1: 例外でアプリの
 * 起動自体を落とさず、通知機能だけを無効化する）。
 *
 * 【生成の前に必ず読み直す理由（安藤のセキュリティレビュー再指摘・A-3）】鍵の生成を
 * 初回利用まで遅らせたことで、生成が起こるタイミングが起動時から後ろへずれた。もし
 * 他プロセス・別の起動から鍵ファイルが後から書き込まれていた場合、それを読まずに
 * 新規生成して上書きしてしまうと、旧鍵で登録済みの端末の endpoint がプッシュ配信
 * サーバー側で 403（署名鍵不一致）を返すようになる。403 は 404 / 410 ではないため
 * isExpiredSubscriptionStatus() の削除対象に当たらず、宛先は永久に残ったまま
 * エラーログを出し続け、利用者には「通知が来ない」としか見えない。そのため生成する
 * 前に必ず tryLoadExistingVapidKeys() を試し、既にある鍵を拾えるならそれを使う。
 * （単一プロセス内での二重生成は起きない。生成・setVapidDetails・書き込みがすべて
 * 同期処理のため、この関数の呼び出し中に割り込みは入らない。二重起動そのものは、
 * アプリにまとめられて動いているとき・組み込み用の入口（embedded.js）から起動したときに
 * 限り、requestSingleInstanceLock とポート検知で止める（issue #455。上の
 * GUARD_ALREADY_RUNNING を参照）。electron . での起動では従来どおり二重起動を検知
 * しないため、複数プロセスが同じ鍵ファイルを触りうる前提は残る。）
 *
 * 【鍵ファイルが壊れている場合は生成しない（司の指摘・W-1）】
 * tryLoadExistingVapidKeys() が false を返す理由は2通りある。(a) 鍵ファイルが
 * そもそも存在しない（初回起動）→ このあと新規生成してよい。(b) 鍵ファイルは存在するが
 * 読み込み・形式検証に失敗した（壊れている）→ tryLoadExistingVapidKeys() 内で
 * vapidUnavailable を立てて返ってくるため、ここではその値を見て生成をスキップする。
 * (b) で無警告に新しい鍵を生成して上書きすると、登録済みの端末すべてが通知を
 * 受け取れなくなる（このファイル冒頭のコメント・WEBPUSH_KEYS_FILE の説明のとおり、
 * VAPID 鍵は apiToken と違って「壊れていたら安全側で再発行する」フォールバックを
 * 持たせられない値）。
 * @returns {boolean} 通知機能が使える状態なら true
 */
function ensurePushReady() {
  if (vapidKeys) return true;
  if (vapidUnavailable) return false;
  if (tryLoadExistingVapidKeys()) return true;
  // 鍵ファイルが「存在するが壊れている」場合は tryLoadExistingVapidKeys() が
  // vapidUnavailable を立てて false を返す。この場合は新しい鍵を生成せず、
  // 通知機能を無効のままにする（W-1）。
  if (vapidUnavailable) return false;
  try {
    const generated = webpush.generateVAPIDKeys();
    if (!isValidVapidKeyPair(generated)) {
      throw new Error('generateVAPIDKeys() returned a key pair that failed format validation');
    }
    webpush.setVapidDetails(WEBPUSH_VAPID_SUBJECT, generated.publicKey, generated.privateKey);
    if (!writeJsonFileSecure(WEBPUSH_KEYS_FILE, generated)) {
      console.error(`${LOG_PREFIX} Failed to persist newly generated VAPID keys. Notifications will stop working after the next restart until this is fixed.`);
    }
    vapidKeys = { publicKey: generated.publicKey, privateKey: generated.privateKey };
    return true;
  } catch (e) {
    console.error(`${LOG_PREFIX} Web Push disabled: failed to prepare VAPID keys`, e);
    vapidUnavailable = true;
    return false;
  }
}

/**
 * VAPID 鍵ファイルが読めない・壊れている場合の警告ログ（司の指摘・W-1・A-8・A-11・B-1）。
 *
 * 【呼び出し元の区別で分岐する（安藤の指摘・B-1）】以前は `e.code === 'EACCES'` かどうかで
 * 「権限エラー」と「それ以外（形式不正扱い）」を分けていたが、読み込みエラーのコードは
 * EACCES だけではない（EPERM・EBUSY・EIO・EMFILE・ENOTDIR・ELOOP・EROFS 等）。1.64.0 で
 * Windows 対応が入っており、Node は Windows のアクセス拒否・排他ロックを EACCES ではなく
 * EPERM・EBUSY で返すことがあるため、許可リスト方式では取りこぼしが起きる。取りこぼした
 * 場合、中身は壊れていないのに「バックアップから復元するか削除して再生成」側の案内へ
 * 落ちてしまい、運用者が正常な鍵ファイルを削除しかねない（登録済み端末全台の再登録が
 * 必要になる。W-1・A-11 が防ごうとしていた結果そのもの）。
 * そのため e.code を見る分岐はやめ、呼び出し元が既に知っている「読み込み
 * （fs.readFileSync）自体が失敗したのか、読み込めた中身の形式検証（JSON.parse・鍵の形式
 * 検証）が失敗したのか」の区別を options.readFailed として渡してもらう。
 *   - readFailed: true（読み込み自体の失敗）→ 削除は案内せず、権限・入出力を直して
 *     再起動するよう案内する（中身が壊れているとは限らないため）。
 *   - readFailed 省略（形式検証の失敗）→ 従来どおりバックアップから復元／削除して
 *     再生成の2択を案内する。
 * @param {unknown} e
 * @param {{ readFailed?: boolean }} [options]
 */
function logInvalidVapidKeyFile(e, options) {
  const readFailed = !!(options && options.readFailed);
  const safeError = sanitizeFileReadErrorForLog(e);
  if (readFailed) {
    console.error(
      `${LOG_PREFIX} Cannot read the VAPID key file; notifications are disabled until this is fixed: ${WEBPUSH_KEYS_FILE}\n`
      + `${LOG_PREFIX} To recover: fix the underlying file/directory permission or I/O issue so VK Terminals can read it, then restart VK Terminals.`,
      safeError
    );
    return;
  }
  console.error(
    `${LOG_PREFIX} VAPID key file exists but is invalid, refusing to regenerate it (regenerating would silently stop push notifications for every already-registered device): ${WEBPUSH_KEYS_FILE}\n`
    + `${LOG_PREFIX} To recover, do one of the following: (1) restore ${WEBPUSH_KEYS_FILE} from a backup, or `
    + `(2) delete ${WEBPUSH_KEYS_FILE} and restart VK Terminals to generate a new key pair — note that already-registered devices will need to re-register to receive notifications again.`,
    safeError
  );
}

/**
 * 起動時に呼ぶ。WEBPUSH_KEYS_FILE に既に有効な鍵があれば読み込んで setVapidDetails() まで
 * 済ませる。ファイルが無い場合は何もしない（false を返す。新規生成はここではしない＝LOW-8。
 * 生成は ensurePushReady() が行う）。
 * 読み込みに成功した鍵ファイルの権限は 0600 に直す（安藤のセキュリティレビュー指摘・
 * MEDIUM-3: 外部から 0644 で置かれた鍵をそのまま使い続けないようにするため。
 * 失敗しても警告のみで処理は続ける）。
 *
 * 【ファイルが存在するのに壊れている場合（司の指摘・W-1）】読み込み・JSON パース・形式
 * 検証のいずれかに失敗した場合は、vapidUnavailable を立てて通知機能を無効化し、false を
 * 返す。以前はこのケースでも「無い」場合と同じ false を返していたため、呼び出し元の
 * ensurePushReady() が区別できず新しい鍵を生成して上書きしていた。壊れたファイルを
 * 上書きすると、登録済みの端末すべてが無警告で通知を受け取れなくなる（鍵が変わると
 * プッシュ配信サーバーが 403 を返すようになるため。このファイル冒頭の WEBPUSH_KEYS_FILE
 * の説明を参照）。そのためここでは「存在しない」と「存在するが壊れている」を区別し、
 * 後者は vapidUnavailable を立てて呼び出し元に伝える。
 *
 * 【存在判定に fs.existsSync() を使わない理由（司の指摘・A-8）】以前は existsSync() で
 * 「無い」を判定していたが、「ファイルはあるが親ディレクトリの権限が無くて読めない」
 * 場合にも existsSync() は false を返すことがあり、「無い」と誤認して新しい鍵を
 * 生成 → 保存が権限エラーで失敗 → メモリ上の新しい鍵で起動を続けてしまっていた
 * （ディスク上には正しい鍵が残ったままアプリだけ別の鍵で動く。W-1 が防ごうとした
 * 「無警告の実質的な鍵変更」が別経路から起こる）。readFileSync() 1回の結果（成功／
 * ENOENT／その他のエラー）だけで判定すれば、この競合が起こらない。また、存在判定を
 * try の外に出していたことで「この関数は例外を投げない」という前提（安藤の HIGH-1）が
 * 「existsSync() は例外を投げない」という1点に依存する形になっていたが、全体を
 * try/catch の中へ戻すことでこの依存も無くなる。
 * @returns {boolean}
 */
function tryLoadExistingVapidKeys() {
  let text;
  try {
    text = fs.readFileSync(WEBPUSH_KEYS_FILE, 'utf8');
  } catch (readError) {
    if (readError && readError.code === 'ENOENT') return false; // 初回起動。生成してよい（LOW-8）
    // ENOENT 以外（権限不足・入出力エラー等）。ファイルの実在も中身も確定できないため、
    // 安全側として「壊れている」場合と同じ扱いにする（上書き生成しない）。ただし読み込み
    // 自体の失敗であり中身の形式は未確認のため、ログの案内は「削除」を勧めない側にする
    // （readFailed: true。安藤の指摘・B-1）。
    vapidUnavailable = true;
    logInvalidVapidKeyFile(readError, { readFailed: true });
    return false;
  }
  try {
    const raw = JSON.parse(text);
    if (!isValidVapidKeyPair(raw)) {
      throw new Error('file does not contain a valid VAPID key pair');
    }
    try {
      fs.chmodSync(WEBPUSH_KEYS_FILE, 0o600);
    } catch (chmodError) {
      console.warn(`${LOG_PREFIX} Failed to tighten permissions on ${WEBPUSH_KEYS_FILE}`, chmodError);
    }
    webpush.setVapidDetails(WEBPUSH_VAPID_SUBJECT, raw.publicKey, raw.privateKey);
    vapidKeys = { publicKey: raw.publicKey, privateKey: raw.privateKey };
    return true;
  } catch (e) {
    // JSON パース失敗・形式不正のいずれか。新しい鍵を生成して上書きしないよう、
    // ここで確定的に通知機能を無効化する（W-1）。
    vapidUnavailable = true;
    logInvalidVapidKeyFile(e);
    return false;
  }
}

/**
 * 現在登録されている全端末へ Web Push 通知を送る。プッシュ配信サーバーから
 * 404 / 410（宛先が無効）が返った購読情報は削除する（issue #396 必須条件）。
 * それ以外のエラー（一時的なネットワーク障害等）は購読情報を保持したまま次回に委ねる。
 * VAPID 鍵が準備できていない（ensurePushReady() が false）場合は何もしない。
 * @param {{ title: string, body: string, tag: string }} payload
 * @param {{ registeredOnly?: boolean }} [options] registeredOnly は、今の登録の世代を持つ端末だけに送る
 */
async function sendPushNotificationToAllSubscriptions(payload, { registeredOnly = false } = {}) {
  if (!pushSubscriptions.length) return;
  if (!ensurePushReady()) return;
  const body = JSON.stringify(payload);
  // 送信対象の一覧はここ（await の前）でスナップショットする。送信中に別のリクエストで
  // 新規登録・解除があっても、この一覧自体は取りこぼしなく送信を試みる。一方、削除処理の
  // 基準にする pushSubscriptions（下の `next`）は await の後に改めて読むことで、送信中に
  // 増えた新規登録を削除計算から誤って落とさないようにする（安藤のセキュリティレビュー
  // 指摘・LOW-9 のコメント要望）。
  // 世代は送る直前の値で判定する（再発行した後は、前の登録の宛先へ送らない）。
  const targets = registeredOnly
    ? selectRegisteredSubscriptions(pushSubscriptions, deriveRegistrationGeneration(API_TOKEN))
    : pushSubscriptions;
  const results = await Promise.allSettled(
    targets.map((subscription) => webpush.sendNotification(subscription, body, {
      TTL: PUSH_TTL_SECONDS,
      timeout: PUSH_TIMEOUT_MS,
    }))
  );
  let changed = false;
  let next = pushSubscriptions;
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') return;
    const statusCode = result.reason && result.reason.statusCode;
    if (isExpiredSubscriptionStatus(statusCode)) {
      next = removeSubscriptionByEndpoint(next, targets[index].endpoint);
      changed = true;
      console.warn(`${LOG_PREFIX} Push subscription expired (HTTP ${statusCode}); removed.`);
    } else {
      console.error(`${LOG_PREFIX} Failed to send push notification`, result.reason);
    }
  });
  if (changed) {
    pushSubscriptions = next;
    savePushSubscriptions(pushSubscriptions);
  }
}

/** 相談ルームの通知を、登録済みの端末だけに送る。内容は、端末が受け取った後に本体へ問い合わせる。 */
function sendRoomPushNotification(payload) {
  const ref = roomPushRefs.add(payload, deriveRegistrationGeneration(API_TOKEN));
  return sendPushNotificationToAllSubscriptions({ kind: 'room', ref }, { registeredOnly: true });
}

async function processRoomNotifications(delay = false) {
  const { notifyRoomReplies, notifyRoomDelays } = require('./utils/residentRoomNotification');
  await (delay ? notifyRoomDelays : notifyRoomReplies)({
    room: residentRoom, Notification,
    enabled: () => usageConfig().notifyOnWaiting !== false,
    isVisible: id => win && !win.isDestroyed() && win.isFocused() && win.isVisible() && visibleResidentRoom === id,
    announce: text => { if (win && !win.isDestroyed()) win.webContents.send('resident-room:reply-announcement', text); },
    open: item => {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      win.webContents.send('resident-room:open-message', { threadId: item.threadId, seq: item.seq });
    },
    push: sendRoomPushNotification,
  });
}
/**
 * cachedStates（terminal:report-states で届いた最新の状態）から、入力待ち・マージ待ちへの
 * 遷移を検知し、該当ペインへ通知を送る。設定（notifyOnWaiting / notifyOnWaitingMerge）が
 * 無効な種別はイベント自体は計算するが送信しない（両方無効の間に始まった遷移は、有効化
 * 後に再度遷移するまで通知されない。「状態が変わった瞬間だけ送る」という条件と矛盾しない）。
 * 【起動直後の最初の報告は通知しない（司の指摘・W-2）】notificationSnapshot は
 * プロセス起動のたびに空から始まるため、最初の報告をそのまま比較に使うと、既に
 * 入力待ち・マージ待ちだったペインについて「変化した」と誤検知してしまう
 * （notificationBaselineEstablished の定義コメントを参照）。そのため最初の1回かどうかを
 * computeNotificationEvents() の isFirstReport に渡し、最初の1回は nextSnapshot を
 * 基準として記録するだけにとどめる判断を utils/notificationTrigger.js 側に任せている。
 * @param {object} states terminal:report-states の payload
 */
function handleNotificationTriggers(states) {
  const config = usageConfig();
  const notifyWaiting = config.notifyOnWaiting !== false;
  const notifyMerge = config.notifyOnWaitingMerge !== false;
  const isFirstReport = !notificationBaselineEstablished;
  const { events, nextSnapshot } = computeNotificationEvents({
    prevSnapshot: notificationSnapshot,
    states,
    excludePatterns: liveConfig ? liveConfig.waitingExcludeCwdPatterns : config.waitingExcludeCwdPatterns,
    isFirstReport,
  });
  notificationSnapshot = nextSnapshot;
  notificationBaselineEstablished = true;
  events.forEach((event) => {
    if (event.kind === 'waiting' && !notifyWaiting) return;
    if (event.kind === 'merge' && !notifyMerge) return;
    require('./utils/residentWaitingNotification').notifyResidentWaiting(event, { isResident: isProtectedResidentPane, Notification });
    sendPushNotificationToAllSubscriptions(buildNotificationPayload(event)).catch((e) => {
      console.error(`${LOG_PREFIX} Unexpected error while sending push notification`, e);
    });
  });
}

// 設定パネルへ渡す API サーバー状態。bind 結果は起動処理が確定した値を保持し、
// savedHost だけは呼び出し時点の設定ファイルを読む。これにより「フォールバック」と
// 「保存したが未再起動」を、起動時・現在・実 bind の 3 値で renderer が判別できる。
// fellBack は文字列比較では分からない「EADDRNOTAVAIL 後にループバックへ切り替えた」
// という起動処理の事実を伝える。
function describeApiServerRuntimeStatus() {
  return {
    ...apiServerRuntimeStatus,
    port: API_PORT,
    savedHost: normalizeApiHost(loadUserConfig().apiHost),
  };
}

// ─── トークン使用量（issue #69）────────────────────────────────────────────────
// GET /api/states（モバイルページが ~2s ごとにポーリング）のホットパスで usage 判定の
// たびに loadUserConfig() の同期 I/O（readFileSync + JSON.parse）を走らせないよう、
// usage 系ヘルパー専用に config を短TTL（5s）でメモ化する（CR-1）。
//   - このメモは usage 判定（usageEnabled / usageProjectsDirs）だけが使う。settings:describe /
//     settings:save / app:get-config は従来どおり loadUserConfig() を直接呼ぶ（設定変更を即時反映
//     させるため、loadUserConfig 自体はグローバルキャッシュしない）。
//   - TTL 5s なので、設定変更後も遅くとも 5 秒で usage 表示に反映される。
const USAGE_CONFIG_TTL_MS = 5000;
const usageConfig = createTtlMemo(loadUserConfig, USAGE_CONFIG_TTL_MS);

// showUsage は opt-out（既定 ON）。config.json で明示的に false のときだけ無効化する。
// （settings descriptor 側でも default:true を持たせ、GUI の未設定→false 化を防ぐ。）
function usageEnabled() {
  return usageConfig().showUsage !== false;
}

function codexUsageEnabled() {
  return usageConfig().showCodexUsage !== false;
}

// 集計対象の Claude projects ディレクトリ。複数アカウントは config.claudeProjectsDirs で
// 複数指定できる。未指定なら usageTracker 側の既定（~/.claude/projects）を使う。
function usageProjectsDirs() {
  const raw = usageConfig().claudeProjectsDirs;
  if (Array.isArray(raw)) {
    const dirs = raw.filter((d) => typeof d === 'string' && d.trim());
    if (dirs.length) return dirs;
  }
  return null; // null → usageTracker のデフォルト
}

// トラッカーは 1 個だけ生成し、差分読み・SWR キャッシュを内包させる。
const usageTracker = createUsageTracker({
  getDirs: () => usageProjectsDirs(),
});

// 表示用に整形したスナップショットを返す。無効時・失敗時は null（アプリ本体に影響させない）。
function getUsageForDisplay() {
  try {
    if (!usageEnabled()) return null;
    return usageTracker.getDescribed();
  } catch (e) {
    console.error(`${LOG_PREFIX} usage snapshot failed:`, e && e.message);
    return null;
  }
}

// 公式 usage API のプロバイダ（issue #73）。60 秒 TTL キャッシュを内包し、renderer の
// ポーリング（設定モーダルの使用状況ビュー・歯車バッジ）やモバイルページの /api/states
// ポーリングが重なっても API / Keychain への問い合わせは 60 秒に 1 回に抑えられる。
// いずれのプロバイダも、session / weekly の resetAtMs を過ぎた値は TTL 内でも
// キャッシュを使わず取り直す（issue #399: リセット後も古い値が出続ける不具合の対応）。
const oauthUsage = createOauthUsageProvider();
// Codex 使用量は個人の CODEX_HOME とタスク専用 CODEX_HOME（~/.vk-terminals/codex-task-policy/ 配下）の
// sessions を集計する（issue #638）。列挙結果は両方のプロバイダで共有し、走査の重複を避ける。
const codexSessionDirs = createCodexSessionDirsResolver({
  getPersonalCodexHome: () => resolvePersonalCodexHome(process.env),
  dataDir: DATA_DIR,
});
const codexUsage = createCodexUsageProvider({ getSessionDirs: codexSessionDirs });
const codexUsageTracker = createCodexUsageTracker({ getDirs: codexSessionDirs });

// 使用状況の統一構造を返す（issue #73）。
//   - 公式 usage API（source: 'oauth'、session / weekly の % とリセット時刻）を主とする。
//   - 取得不可（未ログイン・期限切れ・オフライン・Keychain 拒否・API 変更等）のときは
//     既存のトランスクリプト集計（source: 'transcript'、describeUsage の整形済み値）へ
//     フォールバックする。どちらも無ければ null。
//   - opt-out 設定 showUsage=false のときは常に null。
async function getUsageUnified() {
  if (!usageEnabled()) return null;
  try {
    const oauth = await oauthUsage.get();
    if (oauth) return oauth;
  } catch (e) {
    // oauthUsage 側で握りつぶしているため通常ここには来ないが、念のための保険。
    // トークン等の秘匿情報はエラーメッセージに含まれない設計（oauthUsage.js 参照）。
    console.error(`${LOG_PREFIX} oauth usage failed:`, e && e.message);
  }
  return getUsageForDisplay();
}

// Codex 使用状況の統一構造を返す（issue #218）。
//   - session / weekly は codexUsage.get() が返す値をそのまま使う。resetAtMs を過ぎても
//     ログが更新されず古い値しか取れない区分には expired: true が付いている
//     （codexUsage.js の markExpiredCategories 参照。renderer 側は「未確認」表示にする。
//     issue #399）。expired はトップレベルの stale（取得失敗時の直近値表示）とは独立。
async function getCodexUsageUnified() {
  if (!codexUsageEnabled()) return null;
  let limits = null;
  try {
    limits = await codexUsage.get();
  } catch (e) {
    console.error(`${LOG_PREFIX} codex usage failed:`, e && e.message);
  }

  let tokens = null;
  try {
    tokens = codexUsageTracker.getDescribed();
  } catch (e) {
    console.error(`${LOG_PREFIX} codex token usage failed:`, e && e.message);
  }

  if (!limits && !tokens) {
    return {
      source: 'codex',
      session: null,
      weekly: null,
      tokens: null,
      fetchedAtMs: Date.now(),
      empty: true,
    };
  }
  return {
    source: 'codex',
    session: limits && limits.session ? limits.session : null,
    weekly: limits && limits.weekly ? limits.weekly : null,
    stale: limits && limits.stale === true ? true : undefined,
    fetchedAtMs: limits && Number.isFinite(limits.fetchedAtMs)
      ? limits.fetchedAtMs
      : (tokens && tokens.fetchedAtMs) || Date.now(),
    tokens,
  };
}

/**
 * semver文字列を比較する（v接頭辞あり/なし両対応）
 * @param {string} a
 * @param {string} b
 * @returns {number} a > b なら正、a < b なら負、同じなら0
 */
function compareSemver(a, b) {
  const normalize = (v) => v.replace(/^v/, '').split('.').map(Number);
  const [aMajor, aMinor, aPatch] = normalize(a);
  const [bMajor, bMinor, bPatch] = normalize(b);
  return (aMajor - bMajor) || (aMinor - bMinor) || (aPatch - bPatch);
}

/**
 * すべての PTY プロセスへ kill を送り、各 pty の onExit（終了通知）が届くまで待つ。
 * kill を送るだけで終了を待たずに次の終了処理へ進むと、pty 側の終了通知（node-pty の
 * ThreadSafeFunction 経由の onExit 呼び出し）と Node 環境破棄が競合し、SIGABRT で
 * プロセスごと落ちることがある（issue #409）。待ち合わせの実処理は utils/ptyShutdown.js
 * に切り出し、単体テストしやすくしている。
 * ptys（生きているペインの pty）だけでなく、terminal:kill で既にペインを閉じたが
 * 終了通知をまだ待っている pty（exitingPtys）も合わせて待つ（MEDIUM-1。ペインを
 * 閉じた直後にアプリを終了する競合を防ぐ）。合成の実処理は
 * terminateAllPtysAndWaitIncludingExiting（utils/ptyShutdown.js）に集約してあり、
 * tests/ptyShutdown.test.js も同じ関数を呼んで検証する（安藤の指摘・LOW-B。合成の
 * 実装がこことテストの2箇所に分かれてズレるのを防ぐ）。
 * @returns {Promise<void>}
 */
async function cleanupPtys() {
  clearInterval(residentTimer);
  await residentRuntime?.close();
  clearInterval(holderRetryTimer);
  // 生死の記録を閉じる前に、次の起動で作り直すための AI 本体の PID と起動時刻を残す。
  try { saveHolderBackgroundWorkOwners(); }
  catch (error) { console.warn(`${LOG_PREFIX} holder background work save failed:`, error); }
  try {
    if (lastPaneLayout) {
      saveHolderLayout(lastPaneLayout);
      if (PANE_HOLDER === 'tmux' && tmuxHolder?.active) touchPaneMetadata(tmuxHolder.socket);
    }
  } catch (error) { console.warn(`${LOG_PREFIX} holder metadata save failed:`, error); }
  // 正常終了を先に制御クライアントへ伝え、PTY の終了待ち中の異常切断扱いを防ぐ。
  try { if (tmuxHolder) tmuxHolder.disconnect(); }
  catch (error) { console.warn(`${LOG_PREFIX} tmux holder cleanup failed:`, error); }
  finally { tmuxHolder = null; }
  await terminateAllPtysAndWaitIncludingExiting([...ptys.values()].filter(pane => !pane.isTmuxPane), exitingPtys.values());
  await agentLifecycles.close();
}

/**
 * 起動時に新バージョンがあるか確認し、あれば git pull して再起動を促す
 */
async function checkAndUpdate() {
  // アプリにまとめられている場合は git の作業ツリーではなく、読み取り専用のため更新しない。
  if (!shouldSelfUpdate({ isPackaged: app.isPackaged, embedded: EMBEDDED_OPTIONS })) return;
  const appDir = __dirname;
  const opts = { cwd: appDir };
  try {
    await execFileAsync('git', ['fetch', '--tags'], { ...opts, timeout: 10000 });

    // リモートタグのみを取得して最新バージョンを確認する（ローカル専用タグを除外）
    const { stdout: lsRemoteOut } = await execFileAsync(
      'git', ['ls-remote', '--tags', 'origin'], { ...opts, timeout: 10000 }
    );
    // `v` プレフィックスは任意。リリースタグは v なし（例: 1.4.1）と v あり（例: v1.1.0）が
    // 混在しているため、両形式を拾う。バージョン比較は compareSemver が `v` を除去して行う。
    const latestTag = lsRemoteOut
      .split('\n')
      .map((l) => l.match(/refs\/tags\/(v?\d+\.\d+\.\d+)$/)?.[1])
      .filter(Boolean)
      .sort((a, b) => compareSemver(b, a))[0];

    if (!latestTag) return;

    // package.json の version をバージョンの正とする
    const pkg = require('./package.json');
    const currentTag = `v${pkg.version}`;

    if (compareSemver(latestTag, currentTag) <= 0) return;

    // 作業ツリーが汚れていれば pull をスキップ
    const { stdout: statusOut } = await execFileAsync(
      'git', ['status', '--porcelain'], opts
    );
    if (statusOut.trim().length > 0) {
      console.warn(`${LOG_PREFIX} Working tree is dirty, skipping pull.`);
      return;
    }

    // fast-forward のみで git pull（マージコミットを防ぐ）
    await execFileAsync('git', ['pull', '--ff-only'], { ...opts, timeout: 30000 });

    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'アップデート完了',
      message: `VK Terminals を ${currentTag} → ${latestTag} に更新しました。`,
      detail: '変更を反映するにはアプリを再起動してください。',
      buttons: ['今すぐ再起動', 'あとで'],
      defaultId: 0,
    });

    if (response === 0) {
      await restartApplication();
    }
  } catch (e) {
    // ネットワーク不通などは無視
    console.error(`${LOG_PREFIX} Update check failed:`, e.message);
  }
}

// ─── renderer 起動時リソースの解決（issue #268 → #323） ───────────────────────
// xterm 実体の絶対パス・xterm.css の中身・エージェントルームのスプライト SVG は、
// 以前は preload.js が fs / require.resolve で直接解決していた。sandbox: true では
// preload から Node のファイル読み取りが使えなくなるため、この解決は main プロセス側で
// 行い、renderer へは IPC（invoke）で渡す（ipcMain.handle('app:get-xterm-resources') /
// ('app:get-agent-room-sprites')。呼び出し元は renderer/bootstrap.js）。

// require.resolve で絶対パスを取り、file:// URL にして renderer へ渡す。
// renderer からは相対パスで辿れない（vk-terminals が npm 依存として上位の
// node_modules へホイストされた構成だと 404 になる）ため、解決はここで行う。
function resolveScriptUrl(request) {
  try {
    return pathToFileURL(require.resolve(request)).href;
  } catch (e) {
    console.error(`${LOG_PREFIX} failed to resolve ${request}`, e);
    return '';
  }
}

function readXtermCss() {
  try {
    return fs.readFileSync(require.resolve('@xterm/xterm/css/xterm.css'), 'utf8');
  } catch (e) {
    // 読み込み失敗時もアプリ自体は起動させる（従来の <link> 404 と同等の状態に留める）。
    console.error(`${LOG_PREFIX} xterm.css の読み込みに失敗しました`, e);
    return '';
  }
}

// エージェントルーム（issue #58）のドット絵スプライト。renderer/sprites/*.svg は
// アプリ同梱の静的ファイルだが、renderer からは fs で読めないのでここで読んで渡す。
// 読めなかったものは載せない（renderer/agentRoom.js が手続き生成へフォールバックする）。
function readAgentRoomSprites() {
  const dir = path.join(RESOURCE_ROOT, 'renderer', 'sprites');
  const sprites = {};
  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch (_e) {
    return sprites;
  }
  for (const file of files) {
    if (!file.endsWith('.svg')) continue;
    try {
      sprites[file] = fs.readFileSync(path.join(dir, file), 'utf8');
    } catch (_e) { /* 読めないものは黙って落とす */ }
  }
  return sprites;
}

// renderer/bootstrap.js が起動時に await して使う。読み込み順は bootstrap.js 側が保証する
//（xterm → addon-fit → xterm.css → app.js）。
ipcMain.handle('app:get-xterm-resources', () => ({
  scriptUrls: [
    resolveScriptUrl('@xterm/xterm/lib/xterm.js'),
    resolveScriptUrl('@xterm/addon-fit/lib/addon-fit.js'),
  ].filter(Boolean),
  css: readXtermCss(),
}));

ipcMain.handle('app:get-agent-room-sprites', () => readAgentRoomSprites());

function createWindow() {
  const { workAreaSize } = screen.getPrimaryDisplay();
  const winW = Math.min(1400, workAreaSize.width);
  const winH = Math.min(900, workAreaSize.height);
  const x = Math.round((workAreaSize.width - winW) / 2);
  const y = Math.round((workAreaSize.height - winH) / 2);

  // e2e（Playwright）実行時はウィンドウを画面に表示しないことで、実行中に OS のフォーカスを
  // 奪って PC 操作を妨げないようにする。Playwright は CDP 経由で操作するため OS 上の表示は不要。
  // ただし描画/スクリーンショットに依存するテスト向けに VK_TERMINALS_E2E_SHOW=1 で表示に opt-out できる。
  // 通常起動（env 未設定）では従来どおり表示する。
  const showWindow = process.env.VK_TERMINALS_E2E === '1'
    ? process.env.VK_TERMINALS_E2E_SHOW === '1'
    : true;

  win = new BrowserWindow({
    width: winW,
    height: winH,
    x,
    y,
    show: showWindow,
    minWidth: 600,
    minHeight: 400,
    webPreferences: {
      // renderer から Node / Electron の API へ直接触らせない（issue #268）。
      // renderer が必要とする機能は preload.js が contextBridge で名前付き API として渡す。
      // 表示処理のどこか 1 箇所でエスケープが漏れても任意コード実行に至らないようにするため。
      nodeIntegration: false,
      contextIsolation: true,
      // sandbox は明示指定しない。Electron 20 以降の既定（true）のまま使う（issue #323）。
      // 以前は preload が fs / require.resolve で xterm 実体と xterm.css を直接解決して
      // おり、sandbox: true にすると preload から Node の require が使えず解決できなかった。
      // 現在はその解決を main プロセス側（本ファイルの ipcMain.handle('app:get-xterm-resources')
      // 等）へ移し、preload は IPC 経由で受け取るだけにしたため、sandbox を有効にできる。
      preload: path.join(RESOURCE_ROOT, 'preload.js'),
      // clipboard 書き込み上限（issue #325）を preload へ渡す。sandbox: true の preload は
      // ローカルファイルの相対 require ができず utils/clipboardLimits.js を直接 require
      // できないため、Electron が公式に用意している「preload へ小さな値を渡す」仕組み
      // （additionalArguments。渡した文字列は renderer プロセスの process.argv 末尾に
      // 追加される）で渡す。preload 側はこれを process.argv から読み取る。
      additionalArguments: [`${CLIPBOARD_MAX_LENGTH_ARG_PREFIX}${MAX_CLIPBOARD_TEXT_LENGTH}`],
      // ウィンドウがオクルード（背面/最小化）状態になっても renderer のタイマーを
      // 間引かせない。スマホ等から監視している間 Mac 側ウィンドウは背面になりがちで、
      // 既定の backgroundThrottling: true だと状態レポート用 setInterval(2s) が約1分に1回まで
      // 間引かれ、cachedStates が古いまま固定 → モバイルページの同期が止まるため無効化する。
      backgroundThrottling: false,
    },
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 12 },
    backgroundColor: '#0d1117',
    title: APP_TITLE,
  });
  internalBrowser = createInternalBrowser(win, {
    WebContentsView, session, dialog, helpDocumentPath: HELP_FEATURE?.documentPath,
    requestGuard: internalBrowserData.requestGuard,
  });
  // 閉じたウィンドウの通知が作り直した後に届いても、新しいウィンドウを外さないよう、このウィンドウの分だけを片付ける。
  const createdWindow = win;
  const createdBrowser = internalBrowser;
  destroyInternalBrowserOnWindowClosed(win, createdBrowser);
  win.on('closed', () => {
    if (internalBrowser === createdBrowser) internalBrowser = null;
    if (win !== createdWindow) return;
    win = null;
    screenDocument.reset();
    reportedPaneSizes.clear();
    // 作業ペインは止めずに残す。次に作るウィンドウの画面は、起動時の復元の代わりに生きているペインへつなぎ直す。
    reattachLivePanes = true;
    // 画面の準備完了を待っている復元は、もう届かない準備完了を待たずにここで終える。
    // 終えないと、次のウィンドウで復元が終わるまで保持役のペインへの入力が送られない（issue #649）。
    releasePendingPaneRestores(ptys, outputReplay);
  });

  // ⌘ + W はウィンドウを閉じずに止める（issue #649）。メニューのアクセラレータより先に届くこの段階で
  // preventDefault すると、メニューに「ウィンドウを閉じる」（⌘ + W）がある組み込み元でも閉じない。
  // 画面側は、アプリ内ブラウザを操作しているときだけタブを 1 つ閉じる。
  win.webContents.on('before-input-event', (event, input) => {
    if (!isCloseShortcut(input)) return;
    event.preventDefault();
    if (!input.isAutoRepeat && !createdWindow.isDestroyed()) createdWindow.webContents.send('app:close-shortcut', { tabId: null });
  });

  // ─── ナビゲーション封鎖（issue #268） ──────────────────────────────────────
  // preload は BrowserWindow ではなく webContents の属性なので、この webContents が
  // 読み込む「あらゆるドキュメント」で動く。つまり renderer にスクリプト実行を許して
  // しまうと、location.href = 'https://attacker.example/' の 1 行で攻撃者のオリジンの
  // ページに vkBridge がそのまま生える。許可リストで絞ってあるとはいえ IPC の窓口を
  // 攻撃者のサーバへ渡すことになり、任意のコードを継続的に流し込まれる状態になる。
  //
  // このアプリの renderer が別ドキュメントへ遷移する正当な理由は一つも無い
  // （画面はすべて renderer/index.html 内で組み立てる）。ページ起因の遷移と
  // 新規ウィンドウの生成はまとめて拒否し、上記の足がかりを潰す。
  // 外部リンクは shell.openExternal（ipcMain の 'shell:open-external'）へ寄せてあるので、
  // ここを塞いでも外部サイトを開く導線は壊れない。
  win.webContents.on('will-navigate', (event) => { event.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // 画面の読み込み直し・描画プロセスの異常終了でも、変換の終了の通知は届かない。
  // 主フレームの再読み込み・別文書への移動（同じ文書内の移動は除く）でも、描画プロセスの異常終了でも、世代を進める。
  // 切り替えの開始から現在の文書の準備完了までは、画面の要求に答えない（did-navigate で文書が確定、did-stop-loading で取りやめ・失敗を検知する）。
  win.webContents.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) screenDocument.start(); });
  win.webContents.on('did-navigate', () => screenDocument.commit());
  win.webContents.on('did-stop-loading', () => screenDocument.stop());
  win.webContents.on('render-process-gone', () => screenDocument.reset());
  win.webContents.on('did-finish-load', () => {
    pushMenuUpdate();
    pushWidgetUpdate();
  });
  win.loadFile(path.join(RESOURCE_ROOT, 'renderer', 'index.html'));
  // win.webContents.openDevTools(); // uncomment to debug
}

// 起動時の最初のウィンドウを作り始めたか。activate は起動直後にも届くため、それより前は作り直さない。
let initialWindowCreated = false;
// 閉じたウィンドウの後に作るウィンドウの画面を、生きているペインへつなぎ直すか。
let reattachLivePanes = false;

/**
 * ウィンドウを閉じて Dock に残っている状態なら、ウィンドウを作り直す。
 * 起動の途中・アプリの終了処理中・ウィンドウがある間は何もしない。
 *
 * @returns {boolean} ウィンドウを作り直したか
 */
function reopenWindowIfClosed() {
  if (blockedByAlreadyRunning || !initialWindowCreated || !app.isReady()) return false;
  if (win && !win.isDestroyed()) return false;
  if (ptyShutdownGate.state !== 'idle') return false;
  createWindow();
  return true;
}

let shellPathState = 'unavailable';
const shellPathAbort = new AbortController();
app.on('before-quit', () => shellPathAbort.abort());
app.on('will-quit', () => shellPathAbort.abort());

app.whenReady().then(async () => {
  if (blockedByAlreadyRunning) return;
  clearRoomPushRefsAcrossSleep(require('electron').powerMonitor);
  if (GUARD_ALREADY_RUNNING) {
    const apiHost = normalizeApiHost(loadUserConfig().apiHost);
    if (await isPortInUse(API_PORT, apiHost)) {
      showAlreadyRunningNotice('port');
      shellPathAbort.abort();
      app.exit(0);
      return;
    }
    initApiToken();
  }
  // ログインシェルの PATH を、ペインやセットアップ確認が動き出す前に確定させる。非同期で待つので
  // イベントループは止めず、取得に失敗・タイムアウトしても元の PATH のまま先へ進む。
  // embedded.js 経由でも同じ main.js のこの処理を通る。
  const shellPathInit = initializeLoginShellPath({ signal: shellPathAbort.signal });
  shellPathState = await shellPathInit.initial;
  if (shellPathInit.retry) shellPathInit.retry.then((state) => { shellPathState = state; });
  appendCommonBinDirectories();
  // セットアップ状況の確認は、ウィンドウの用意と並行して先に始めておく（最初のペインの判断で待つため）。
  if (setupStatusChecker) startupSetupCheck = setupStatusChecker.check();
  // アプリ内ブラウザの専用のセッションは、保存領域の共有を取ってから使う。画面の表示は待たせない。
  // 下の 2 つは、ウィンドウ（アプリ内ブラウザ）の準備より先に登録する。
  if (HELP_FEATURE) {
    internalBrowserData.onStorageReady(() => {
      session.fromPartition(PARTITION).protocol.handle('vk-terminals-help', (request) => handleHelpRequest(request, HELP_FEATURE.documentPath));
    });
  }
  // 保存済み Cookie の保存し直しは、終わるまでアプリ内ブラウザのページの読み込みと通信だけを止める。
  if (EMBEDDED_OPTIONS?.internalBrowserCookieEncryption) {
    internalBrowserData.onStorageReady(() => internalBrowserData.startCookieResave());
  }
  initialWindowCreated = true;
  createWindow();
  startWidgetWatcher();
  // issue #546: 更新確認の通信中も起動直後から HTTP API を受け付ける。
  startHttpApi();
  // 使用量スナップショットを起動時に温めておく（初回ポーリングで null が返るのを避ける）。
  if (usageEnabled()) usageTracker.warmup().catch(() => {});
  if (codexUsageEnabled()) Promise.all([codexUsage.get(), codexUsageTracker.warmup()]).catch(() => {});
  await checkAndUpdate();
});

// window-all-closed と before-quit で終了待ちを二重に行わない（LOW-2）。実際に pty の
// 終了を待つのは、アプリを本当に終了させる before-quit 側に一本化する。
app.on('window-all-closed', () => {
  if (process.platform === 'darwin') {
    // macOS ではウィンドウを閉じてもアプリは Dock に残る。作業ペインは止めずに動かし続け、
    // Dock のアイコンで作り直したウィンドウへつなぎ直す（issue #649）。
    // 以前は各 pty へ kill を送っており、保持役（tmux）のペインには kill-pane が届いて
    // 作業ペインが消えていた。アプリを終了するときの後始末は before-quit が行う。
    return;
  }
  // macOS 以外は最後のウィンドウを閉じるとアプリごと終了する。ここで cleanupPtys() を
  // 待ってから app.quit() すると、その直後に発火する before-quit 側でも待ち合わせが
  // 起こるため、二重に待って最大で ~4 秒（グレース 1.5 秒＋強制終了 0.5 秒 の2倍）かかる
  // ことがあった（LOW-2）。ここでは待たずに app.quit() のみ行い、実際の終了待ちは
  // before-quit に任せる。
  app.quit();
});

// Dock のアイコンを押したとき、ウィンドウを閉じていれば作り直す（issue #649）。
app.on('activate', () => { reopenWindowIfClosed(); });

// before-quit 到達時に生きている pty があれば、終了を待つ間だけ quit を止める（issue #409）。
// 状態（idle/pending/done）の判断は utils/ptyShutdownGate.js の状態機械に委譲している
// （安藤の指摘・LOW-5(3)。main.js はそのまま単体テストしにくいため、判断部分だけを
// 切り出してテストできるようにした）。
// 'pending' … cleanupPtys() の完了待ち（この間に before-quit が再度来ても preventDefault で待たせる）
// 'done'    … 後始末済み。素通りさせて実際に終了させる
// 状態機械で管理することで、cleanupPtys() 完了後に自分で呼ぶ app.quit() が
// before-quit を再度発火させても無限ループにならないようにしている。
const ptyShutdownGate = createPtyShutdownGate();
const restartApplication = createRestartApplication({
  gate: ptyShutdownGate,
  cleanupPtys,
  cleanupBrowser: () => internalBrowser?.destroy(),
  abortDetection: () => shellPathAbort.abort(),
  // 直接終了（app.exit）の前に、相談ルームの保存と配達の結果の保存を待つ（最長 5 秒）。
  drainRoom: () => drainResidentRoom(),
  beforeExit: () => saveStopRecordsBeforeExit(),
  app,
  // 共通処理の失敗ログにも、検索に使うアプリの接頭辞を付ける。
  log: { error: (message, error) => console.error(`${LOG_PREFIX} ${message}`, error) },
});

// 書き込みに失敗したままの控えは、終了の直前に1回だけ保存し直す（失敗しても終了は続く）。
function saveStopRecordsBeforeExit() {
  if (!residentPaneStop.persisted()) residentPaneStop.flush();
}
// before-quit のあとも控えは変わりうるため、will-quit で保存する。再起動と組み込みのホストの直接終了は will-quit を通らない。
app.on('will-quit', saveStopRecordsBeforeExit);

function finalizeBeforeQuit() {
  internalBrowser?.destroy();
  stopWidgetWatcher();
  clearInterval(backgroundWorkTimer);
  clearInterval(holderRetryTimer);
  // 保持役のペインの接続情報は、アプリを閉じてもペインが動き続けるため残す。
  for (const [id, prepared] of backgroundSettings) if (!prepared.holderBound) clearPaneBackgroundWork(id);
  try { fs.unlinkSync(STATE_FILE); } catch (e) {}
  if (httpServer) httpServer.close();
  agentLifecycles.close().catch((e) => {
    console.error(`${LOG_PREFIX} agent lifecycle server cleanup failed`, e && e.message);
  });
}

app.on('before-quit', (event) => {
  // ptys（生きているペイン）だけでなく、ペインを閉じた直後で終了通知をまだ待っている
  // pty（exitingPtys）も「待つべき pty」に含める（MEDIUM-1）。
  const hasPendingPtys = ptys.size > 0 || exitingPtys.size > 0;
  const action = ptyShutdownGate.beginBeforeQuit(hasPendingPtys);

  if (action === 'skip') return;
  if (action === 'finalize') {
    finalizeBeforeQuit();
    return;
  }
  event.preventDefault();
  if (action === 'wait') return;

  // action === 'start'
  // cleanupPtys() 自体は reject しない設計だが、finalizeBeforeQuit() が例外を投げても
  // 必ず app.quit() まで到達するよう、.then() ではなく .finally() でまとめ、
  // finalizeBeforeQuit() は try/catch で包む（安藤の指摘・LOW-1。従来は
  // .then(() => { ...; finalizeBeforeQuit(); app.quit(); }) で、finalizeBeforeQuit() が
  // 例外を出すと app.quit() に届かず、アプリが終了できなくなっていた）。
  cleanupPtys().finally(() => {
    ptyShutdownGate.finish();
    try {
      finalizeBeforeQuit();
    } catch (e) {
      console.error(`${LOG_PREFIX} finalizeBeforeQuit failed during shutdown`, e);
    }
    app.quit();
  });
});

// renderer がエージェントルーム（issue #58）の有効/無効を知るための設定取得。
//   本来は config.json の `agentroom: true` のときだけ各ペイン下部にアコーディオンを
//   表示するが、issue #70 でエージェントルーム（β）を一旦無効化するため、config.json の
//   値によらず agentroom は常に false を返す。復帰時は agentroom の返却値だけ
//   `config.agentroom === true` に戻せばよい。
ipcMain.handle('app:get-config', () => {
  const config = loadUserConfig();
  if (!liveConfig) {
    liveConfig = normalizeConfigForReflection(config);
    reflectionState.config = liveConfig;
  }
  const waitingExcludeCwdPatterns = liveConfig.waitingExcludeCwdPatterns;
  const widgetFile = normalizeTasksWidgetFile(config);
  const tasksFile = normalizeTasksFile(config);
  const commandsFile = normalizeCommandsFile(config);
  const initialPaneLaunch = resolveInitialPaneLaunch(config);
  return {
    ...liveConfig,
    agentroom: false,
    appTitle: APP_TITLE,
    // 起動時の最初のペインで使う AI エンジン・モデル（issue #419）。不正値・未指定は claude へ正規化済み。
    openInitialPane: config.openInitialPane === true,
    initialEngine: initialPaneLaunch.engine,
    initialCodexModel: initialPaneLaunch.model,
    // ペインを閉じる時の確認（issue #184）。不正値・未指定は既定 'busy' に正規化して渡す。
    confirmClose: liveConfig.confirmClose,
    // ペイン内 URL のクリック挙動（issue #385）。不正値・未指定は既定 'click' に正規化して渡す。
    terminalLinkClickMode: liveConfig.terminalLinkClickMode,
    waitingExcludeCwdPatterns,
    widgetFile,
    // tasksFile（旧 tasks-view.json）は dual-write 期間の後方互換注記判定に残す。
    tasksFile,
    commandsFile,
    paneHolderWarning: EMBEDDED_OPTIONS?.paneHolderWarning || null,
    // 一覧を出す部品があるときだけキーを足す（無いときは従来と同じ応答のまま）。
    ...(HELP_FEATURE ? { helpEntryEnabled: true } : {}),
    ...(SETUP_FEATURE ? { setupPanelEnabled: true } : {}),
    ...(SETUP_SHELL ? { setupShellStartup: true } : {}),
  };
});

// ─── セットアップ状況の一覧（issue #456）──────────────────────────────────────
// 組み込み側が渡した getSetupStatus（doctor の結果を返す関数）の呼び出しを、上限 20 秒・同時 1 本で行い、
// 結果を renderer へ返す。vk-terminals は doctor を自分で起動しない。
// この if の外には setup:* のハンドラを作らない（部品が無いときは受け口自体を作らない）。
if (SETUP_FEATURE) {
  // 「もう一度確認」。実行中ならその結果を共有する。
  ipcMain.handle('setup:check', async () => ({ ...(await setupStatusChecker.check()), shellPathState }));

  // 起動時に作るペインをセットアップ用ペインにするかの判断。記録がある（2 回目以降）ときは確認を待たずに返し、
  // 無いときだけ起動時に始めた確認の結果を最大 SETUP_INITIAL_WAIT_MS 待つ（判断の中身は utils/setupAutoOpen.js）。
  ipcMain.handle('setup:initial-pane', async () => {
    const decision = await decideSetupInitialPane({
    recorded: hasAutoOpenRecord(DATA_DIR),
    getResult: () => startupSetupCheck || setupStatusChecker.check(),
    waitMs: SETUP_INITIAL_WAIT_MS,
    writeRecord: () => writeAutoOpenRecord(DATA_DIR),
    });
    // 初回表示にも PATH の取得状態を渡し、確認中に誤った対処を案内しない。
    return decision.result ? { ...decision, result: { ...decision.result, shellPathState } } : decision;
  });
}

// 追加リストの取得と、ペイン起動前の宣言検査。
ipcMain.handle('addon-widgets:get', () => addonWidgets.readDeclarations(loadUserConfig()));
ipcMain.handle('addon-widgets:preview', (_event, listId, cardId) => {
  const resolved = addonWidgets.resolveCard(loadUserConfig(), listId, cardId);
  if (!resolved) return { ok: false, error: 'invalid' };
  if (!resolved.exists) return { ok: false, error: 'cwd-missing', cwd: resolved.card.openPane.cwd };
  const shell = resolvePaneShell();
  if (!launchAttempts.isSupportedLaunchShell(shell)) return { ok: false, error: 'shell-unsupported', shell: path.basename(shell) };
  return { ok: true, listTitle: resolved.listTitle, cardTitle: resolved.card.title, cwd: resolved.card.openPane.cwd, initialPrompt: resolved.card.openPane.initialPrompt, choices: resolved.card.openPane.choices, digest: resolved.digest };
});
// 宣言的ウィジェットのコマンド中継（汎用）。renderer は宣言に載っていたコマンド断片
// { action, taskId, to, expected } をそのまま渡し、main が検証・id/requestedAt 付与・追記する。
ipcMain.handle('widgets:command', async (_event, fragment) => {
  return submitWidgetCommand(fragment);
});

// 使用状況の取得（issue #69 → #73 で公式 API 主・トランスクリプト従の統一構造に変更）。
// renderer（設定モーダルの使用状況ビュー: 表示中のみ初回即時＋60秒間隔 / 歯車の警告
// ドットバッジ: 60秒間隔）がポーリングする。main 側 60 秒 TTL キャッシュに相乗りするため
// 実際の API 問い合わせは増えない。無効時・データ無し・失敗時は null。
ipcMain.handle('usage:get', () => getUsageUnified());
ipcMain.handle('codex-usage:get', () => getCodexUsageUnified());

// ─── 設定パネル（汎用）────────────────────────────────────────────────────────
// 呼び出し側（例: vk-orchestrator）が環境変数 VK_TERMINALS_SETTINGS に「設定ディスク
// リプタ JSON」のパスを渡すと、renderer の設定パネルからそのディスクリプタが指す
// config ファイルを GUI 上で編集・保存できる。ホーム URL は外部ディスクリプタが
// 指定されている場合も VK Terminals 自身の設定ファイルに保存する。
function settingsDescriptorPath() {
  return resolveSettingsDescriptorPath({ embedded: EMBEDDED_OPTIONS, env: process.env });
}

// 有効な設定ファイルが無い場合の、組み込みディスクリプタの保存先を決める。
function resolveOwnConfigTargetPath() {
  return pickOwnConfigTargetPath({
    existsSync: fs.existsSync,
    dataDir: DATA_DIR,
    resourceRoot: RESOURCE_ROOT,
    // アプリにまとめられている間は資源の置き場所へ書かず、~/.vk-terminals/ に保存する。
    resourceRootWritable: !BUNDLED_RUN,
  });
}

// アクセストークン専用のパス解決（issue #313）。loadUserConfig() と探索順を完全に
// 一致させる（userConfigCandidatePaths() を共有）ことで、次の 2 つの事故を防ぐ。
//   - 中-1: 既存の設定ファイルがあればそこへトークンを書き込む。resolveOwnConfigTargetPath()
//     は候補が 2 つしか無いため、利用者が後から ~/.vk-terminals/config.json を作ると
//     保存先が切り替わり、新しいトークンが生成されて登録済み端末が全部無効になりうる。
//   - 中-2: どの候補も存在しない場合のフォールバックを {appDir}/config.json ではなく
//     README の記述どおり DATA_DIR/config.json（~/.vk-terminals/config.json）にする。
//     {appDir} が書き込めないパッケージ化環境で毎起動トークンが変わる事故も防ぐ。
function resolveTokenConfigPath() {
  const candidates = userConfigCandidatePaths();
  for (const configPath of candidates) {
    if (fs.existsSync(configPath)) return configPath;
  }
  return path.join(DATA_DIR, 'config.json');
}

// アクセストークン（issue #313）を config.json の apiToken へ書き込む。
// トークンはパスワード相当のため、既存権限にかかわらず 0600 を強制する。
// 一時ファイルは flag: 'wx'（既存なら失敗）で作成し、失敗時は残骸を削除する。
// @param {string} token 書き込むアクセストークン
// @returns {boolean} 書き込みに成功したか
function persistApiToken(token) {
  const targetPath = resolveTokenConfigPath();
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.token.tmp`);
  try {
    const config = readJsonObject(targetPath);
    config.apiToken = token;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpPath, 0o600); // umask の影響を受けないよう明示的に付け直す
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o600); // rename 後の最終ファイルにも念のため明示適用
    return true;
  } catch (e) {
    console.error(`${LOG_PREFIX} Failed to persist API token: ${targetPath}`, describeErrorKind(e));
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_cleanupError) {
      // 元の保存エラーを優先し、後始末の失敗は握りつぶす。
    }
    return false;
  }
}

// 起動時にアクセストークンを確保する。既に config.json に apiToken があり、かつ
// generateApiToken() の出力形式（16進64文字）に一致すればそれを使い続け（再起動の
// たびに変わると登録済み端末が全部使えなくなるため）、無ければ新規生成して保存する。
// 形式が不正な値（利用者が手で短い文字列に書き換えた場合等）を検出したときは、
// 総当たりで突破されうる弱いトークンをそのまま使わず、警告したうえで再発行する
// （issue #313 レビュー対応・中-4）。
// @returns {{ token: string, persisted: boolean }} persisted は「今回・過去いずれかの
//   保存に成功しているか」（既存トークンの読み込みは常に persisted:true 扱い）
function ensureApiToken() {
  const targetPath = resolveTokenConfigPath();
  repairOtherTokenConfigPermissions(userConfigCandidatePaths(), targetPath);
  let existing = '';
  try {
    const config = readJsonObject(targetPath);
    if (typeof config.apiToken === 'string' && config.apiToken.trim()) {
      existing = config.apiToken.trim();
    }
  } catch (e) {
    console.error(`${LOG_PREFIX} Failed to read existing API token: ${targetPath}`, describeErrorKind(e));
  }
  if (existing) {
    if (isValidApiTokenFormat(existing)) {
      repairTokenConfigPermissions(targetPath);
      return { token: existing, persisted: true };
    }
    console.warn(`${LOG_PREFIX} apiToken in ${targetPath} does not match the generated format (16進64文字); it was likely edited by hand into a weak value. Re-issuing a new token.`);
    // 形式不正の再発行はここで即座に持続化する（既存の弱いトークンを一瞬でも
    // 有効なままにしないため）。
    const replacement = generateApiToken();
    const persisted = persistApiToken(replacement);
    // 保存できない既存ファイルも権限の修復を試みる。
    if (!persisted && fs.existsSync(targetPath)) repairTokenConfigPermissions(targetPath);
    return { token: replacement, persisted };
  }

  const token = generateApiToken();
  const persisted = persistApiToken(token);
  // 読み取り失敗などで保存できない場合も起動は継続する。
  if (!persisted && fs.existsSync(targetPath)) repairTokenConfigPermissions(targetPath);
  return { token, persisted };
}

// ─── Web Push（issue #396）: VAPID 鍵・購読情報の保存に使う汎用の秘匿書き込み ───────
// 汎用の atomicWriteJsonFile（settingsTargets.js）は apiToken が無ければ既存権限を
// 引き継ぐため、ここでは専用の書き込みにし、秘密情報を
// 常に 0600（所有者のみ読み書き可）で保存する。VAPID 鍵の確保自体（生成・検証・
// setVapidDetails）は ensurePushReady() / tryLoadExistingVapidKeys()（上の「Web Push」節）
// に集約している。
function writeJsonFileSecure(targetPath, data) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o600);
    return true;
  } catch (e) {
    console.error(`${LOG_PREFIX} Failed to write ${targetPath}`, e);
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_cleanupError) {
      // 元の保存エラーを優先する。
    }
    return false;
  }
}

// ─── Web Push（issue #396）: 購読情報（端末ごとの通知の宛先）の永続化 ─────────────
function loadPushSubscriptions() {
  try {
    if (!fs.existsSync(WEBPUSH_SUBSCRIPTIONS_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(WEBPUSH_SUBSCRIPTIONS_FILE, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.map((item) => normalizeStoredSubscription(item)).filter((item) => item !== null);
  } catch (e) {
    // ログに例外オブジェクトをそのまま出さないよう変更（安藤の指摘・A-7）。
    console.error(
      `${LOG_PREFIX} Failed to read push subscriptions: ${WEBPUSH_SUBSCRIPTIONS_FILE}`,
      sanitizeFileReadErrorForLog(e)
    );
    return [];
  }
}

function savePushSubscriptions(list) {
  if (!writeJsonFileSecure(WEBPUSH_SUBSCRIPTIONS_FILE, Array.isArray(list) ? list : [])) {
    console.error(`${LOG_PREFIX} Failed to persist push subscriptions: ${WEBPUSH_SUBSCRIPTIONS_FILE}`);
  }
}

// env 未指定（スタンドアロン起動）時に使う組み込みディスクリプタ。静的な項目定義は
// settings-schema.json に置き、実行時に決まる targetPath だけをここで合成する。
function builtinSettingsDescriptor() {
  // ホーム押下と同じ有効な設定ファイルを編集する。旧形式の設定ファイルもこの順で探す。
  return buildBuiltinSettingsDescriptor({
    targetPath: readUserConfig().configPath || resolveOwnConfigTargetPath(),
    schemaPath: path.join(RESOURCE_ROOT, 'settings-schema.json'),
    onError: (error, schemaPath) => {
      console.error(`${LOG_PREFIX} Failed to load built-in settings schema: ${schemaPath}`, error);
    },
  });
}

// ディスクリプタを解決する。env VK_TERMINALS_SETTINGS が指す有効なディスクリプタが
// あればそれを優先し（vk-orchestrator など呼び出し側の設定を編集）、無い／不正な場合は
// 組み込みディスクリプタ（vk-terminals 自身の config.json を編集）にフォールバックする。
// これにより単体起動でも常に設定パネルを表示できる。
function loadSettingsDescriptor(options = {}) {
  // GPU 起動モードの「自動」の文言は、起動時に解決した結果で差し替える（wsl.exe は呼び直さない）。
  return applyGpuAutoLabel(resolveSettingsDescriptor(options), getGpuStartup()?.autoState);
}

function resolveSettingsDescriptor({ includeBrowserHome = true } = {}) {
  const p = settingsDescriptorPath();
  if (p && fs.existsSync(p)) {
    try {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (isValidSettingsDescriptor(d)) {
        const builtin = builtinSettingsDescriptor();
        const builtInField = descriptorFields(builtin).find(field => field.key === 'terminalLinkClickMode');
        if (builtInField) {
          for (const field of descriptorFields(d)) {
            if (field.key === 'terminalLinkClickMode') Object.assign(field, { label: builtInField.label, help: builtInField.help, options: builtInField.options });
          }
        }
        return includeBrowserHome ? addBrowserHomeSettings(d, builtin) : d;
      }
      console.error(`${LOG_PREFIX} Invalid settings descriptor (unresolved targetPath / duplicate or unsafe key): ${p}`);
    } catch (e) {
      console.error(`${LOG_PREFIX} Failed to parse settings descriptor: ${p}`, e);
    }
    // env 指定が不正でも、単体編集用の組み込みディスクリプタにフォールバックする。
  }
  return builtinSettingsDescriptor();
}

// renderer 用: ディスクリプタと各保存先の現在値を返す。
ipcMain.handle('settings:describe', (event) => {
  if (!isInternalBrowserSender(event)) return { available: false };
  const descriptor = loadSettingsDescriptor();
  if (!descriptor) return { available: false };

  const values = describeSettingsValues(descriptor, {
    onReadError: (targetPath, e) => {
      console.error(`${LOG_PREFIX} Failed to read target config: ${targetPath}`, describeErrorKind(e));
    },
  });
  const targetInfo = describeTargetPaths(descriptor);
  const groups = descriptor.groups.map((group, index) => ({
    ...group,
    targetPaths: targetInfo.groupTargets[index] || [],
  }));
  return {
    available: true,
    title: descriptor.title || '設定',
    versionLabel: typeof descriptor.versionLabel === 'string' ? descriptor.versionLabel : '',
    note: descriptor.note || '',
    tabs: Array.isArray(descriptor.tabs) ? descriptor.tabs : [],
    targetPath: targetInfo.targetPath,
    groups,
    values,
    appVersion: require('./package.json').version,
    apiServerStatus: describeApiServerRuntimeStatus(),
    // アクセストークンの永続化に失敗しているか（issue #313）。トークン本体は含めず
    // 真偽値だけを渡すため、パネルを開いた時点（「表示」を押す前）でも警告を出せる。
    apiTokenPersisted,
    targetPaths: targetInfo.allTargets,
    hasMultipleTargets: targetInfo.hasMultipleTargets,
  };
});

// 起動直後、API サーバーがまだ確定していない間だけ renderer が状態を取り直すための
// 軽量経路。静的な設定ディスクリプタ全体は再構築せず、状態スナップショットだけを返す。
ipcMain.handle('settings:api-server-status', () => describeApiServerRuntimeStatus());

// タブ一覧はディスクリプタの差し替え時だけ再検証し、不正ファイルの反復ログを防ぐ。
let restartTabsCache = { key: null, ids: [] };
function getRestartTabIds() {
  const descriptorPath = settingsDescriptorPath();
  let stamp = 'missing';
  if (descriptorPath) {
    try { stamp = fs.statSync(descriptorPath).mtimeMs; } catch (_error) { /* 未作成時もキャッシュする。 */ }
  }
  const key = descriptorPath ? JSON.stringify([descriptorPath, stamp]) : 'builtin';
  if (restartTabsCache.key !== key) {
    const descriptor = loadSettingsDescriptor({ includeBrowserHome: false });
    restartTabsCache = { key, ids: Array.isArray(descriptor?.tabs) ? descriptor.tabs.map((t) => t?.id).filter((id) => typeof id === 'string') : [] };
  }
  return restartTabsCache.ids;
}

let restartDialogOpen = false;
// main 自身が監視し、renderer の起動・停止に依存せず設定を反映する。
let liveConfig = null;
let lastMenuError = null;
// 個別のメニュー不正で他の設定まで反映を止めないよう、起動時と再読込で共有する。
function normalizeConfigForReflection(raw) {
  const config = normalizeLiveConfig(raw);
  let error = config.menuItems.length > MENU_MAX_SECTIONS ? `too many (max ${MENU_MAX_SECTIONS})` : null;
  for (const section of error ? [] : config.menuItems) {
    const result = validateMenuSection(section, { defaultSource: 'config' });
    if (!result.ok) {
      error = result.error;
      break;
    }
  }
  if (error) config.menuItems = [];
  // 同じ不正設定を監視周期ごとに記録せず、復旧後の再発は記録する。
  if (error && error !== lastMenuError) console.error(`${LOG_PREFIX} invalid config menuItems: ${error}`);
  lastMenuError = error;
  return config;
}
let reflectionState = { config: null, initialized: false, eventId: null, pendingKeys: [], failedFiles: [], revision: 0 };
function reloadConfigReflection() {
  const configPath = path.join(DATA_DIR, 'config.json');
  const reflectionPath = path.join(DATA_DIR, 'config-reflection.json');
  const failedFiles = [];
  let config = null;
  let candidate;
  let eventId = reflectionState.eventId;
  try {
    candidate = userConfigCandidatePaths().find((file) => fs.existsSync(file));
    config = normalizeConfigForReflection(candidate ? readSmallJson(candidate, USER_CONFIG_MAX_BYTES) : {});
  } catch (_error) {
    config = null;
    failedFiles.push(candidate || configPath);
  }
  try {
    const reflection = fs.existsSync(reflectionPath) ? normalizeReflection(readSmallJson(reflectionPath)) : { eventId: null, failedFiles: [] };
    eventId = reflection.eventId;
    failedFiles.push(...reflection.failedFiles);
  } catch (_error) {
    failedFiles.push(reflectionPath);
  }
  const next = advanceReflection(reflectionState, { config, eventId, failedFiles });
  const menuChanged = config && (!liveConfig || changedLiveKeys(liveConfig, config).includes('menuItems'));
  liveConfig = next.config;
  const { revision, ...previous } = reflectionState;
  const stateChanged = JSON.stringify(next) !== JSON.stringify(previous);
  reflectionState = { ...next, revision: revision + 1 };
  if (menuChanged) pushMenuUpdate();
  if (stateChanged && win && !win.isDestroyed()) win.webContents.send('app:config-reflection-updated', reflectionState);
}
// 最初の eventId は既知として記録する。invoke は読み取りだけにする。
reloadConfigReflection();
const configReflectionTimer = setInterval(reloadConfigReflection, 5000);
configReflectionTimer.unref();
ipcMain.handle('app:config-reflection', () => reflectionState);

ipcMain.handle('app:restart-required', () => {
  const tabIds = getRestartTabIds();
  return readRestartRequired(path.join(DATA_DIR, 'restart-required.json'), tabIds);
});

ipcMain.handle('app:restart', async (event) => {
  if (restartDialogOpen || event.sender !== win?.webContents || ptyShutdownGate.state !== 'idle') return false;
  restartDialogOpen = true;
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'アプリを再起動しますか？',
      message: 'アプリを再起動しますか？',
      detail: '再起動すると、作業中のペインはすべて閉じます。各ペインでの作業を終えてから再起動してください。',
      buttons: ['キャンセル', 'すべて閉じて再起動'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response !== 1) return false;
    return await restartApplication();
  } finally {
    restartDialogOpen = false;
  }
});

function getSavedInternalBrowserHomeUrl() {
  return resolveInternalBrowserHomeUrl(loadUserConfig()[INTERNAL_BROWSER_HOME_KEY],
    () => readOrchestratorOwners(loadSettingsDescriptor({ includeBrowserHome: false }), os.homedir()));
}

// renderer からの保存。ディスクリプタに載っているキーだけを型変換して書き戻す
// （未知のキーは既存 config から保持する。書き込み先は field/group/descriptor の targetPath）。
ipcMain.handle('settings:save', (event, incoming) => {
  if (!isInternalBrowserSender(event)) return { ok: false, error: '設定を保存できない画面です' };
  const descriptor = loadSettingsDescriptor();
  if (!descriptor) return { ok: false, error: '設定ディスクリプタが見つかりません' };

  const result = saveSettingsToTargets(descriptor, incoming);
  // 変更なしでも、手動で修正された設定ファイルを読み直して案内を更新する。
  if (result.ok || result.writtenKeys.length > 0) reloadConfigReflection();
  return { ...result, hasInternalBrowserHome: Boolean(getSavedInternalBrowserHomeUrl()) };
});

// 設定コンテンツテーブルの savedValue セル（issue #380）用。キーの配列を 1 回で受け、
// 「設定ファイルに実際に保存されている値」をキーごとにまとめて返す（バッチ IPC）。
// 表の行数だけ IPC を往復させると、行の多い表でメインプロセス（pty・HTTP API も
// 同じスレッドで抱えている）が同期 I/O の直列実行で固まるため、1 回の呼び出しに
// まとめている（安藤のセキュリティレビュー指摘・issue #380）。読めるキーの許可判定
// （groups[].fields[].key として宣言されているか・危険なキーセグメントを含まないか・
// password 型でないか）と targetPath ごとの読み込みキャッシュは resolveSavedFieldValues
// （settingsTargets.js）に集約してある（VK_TERMINALS_SETTINGS は外部から差し替えられる
// 信頼できない入力のため、任意のキー・任意のパスを読み出せる窓口にしないための必須要件）。
ipcMain.handle('settings:content-table-saved-value', (_event, keys) => {
  const descriptor = loadSettingsDescriptor({ includeBrowserHome: false });
  if (!descriptor) {
    const error = '設定ディスクリプタが見つかりません';
    const result = Object.create(null);
    (Array.isArray(keys) ? keys : []).forEach((key) => {
      if (typeof key === 'string') result[key] = { ok: false, error };
    });
    return result;
  }
  return resolveSavedFieldValues(descriptor, keys);
});

// ─── アクセストークン（issue #313）: 設定パネルからの表示・再発行 ─────────────
// トークン自体は apiToken フィールドとして settings-schema.json の group/field には
// 載せない（generic な field 保存経路に乗せると、マスク表示中の値をそのまま
// settings:save で書き戻して破壊する事故になりうるため）。表示・再発行専用の
// IPC を用意し、renderer 側は必要になった時だけ呼ぶ（既定で伏せておくため）。

// 現在の待ち受けアドレスを元に、スマホの初回登録用 URL のベースを組み立てる。
// 実際に bind できたアドレス（apiServerRuntimeStatus.actualHost）を優先し、
// 未確定なら設定値、それも無ければ 127.0.0.1 にフォールバックする。
function currentApiBaseUrl() {
  const actualHost = apiServerRuntimeStatus && apiServerRuntimeStatus.actualHost;
  const host = (typeof actualHost === 'string' && actualHost) || normalizeApiHost(loadUserConfig().apiHost);
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${API_PORT}`;
}

// E2E では検出を停止できる。コマンドや引数を外部から差し替える入口は作らない。
const detectTailscaleServe = createTailscaleServeDetector({
  signal: shellPathAbort.signal,
  disabled: process.env.VK_TERMINALS_E2E === '1' && process.env.VK_TERMINALS_DISABLE_TAILSCALE_DETECTION === '1',
});
async function resolveMobileUrlSource() {
  const config = loadUserConfig();
  const fallback = currentApiBaseUrl();
  const loopback = isLoopbackDisplayValue(new URL(fallback).hostname.replace(/^\[|\]$/g, ''));
  const configured = normalizeMobilePublicUrl(config.mobilePublicUrl);
  const detected = !configured && loopback ? await detectTailscaleServe(API_PORT) : '';
  return {
    source: configured ? 'configured' : detected ? 'tailscale' : 'listener',
    origin: configured || detected || fallback,
    loopback,
    apiRequireAuthAlways: !!config.apiRequireAuthAlways,
    apiRequireAuthAlwaysRuntime,
    invalidPublicUrl: !!config.mobilePublicUrl && !configured,
  };
}
ipcMain.handle('settings:mobile-url-source', () => resolveMobileUrlSource());

// トークン込みの初回登録用 URL（GET /?token=... 形式）を返す。設定パネルの
// 「表示」「コピー」ボタン押下時にだけ呼ばれる想定（既定で伏せるため）。
// トークン本体は返さない。設定パネルはトークン単体を表示しなくなったため
// （手で curl を叩く場合は config.json の apiToken を直接参照する）。
ipcMain.handle('settings:api-token-info', async () => {
  const { origin } = await resolveMobileUrlSource();
  return { persisted: apiTokenPersisted, registrationUrl: `${origin}/?token=${encodeURIComponent(API_TOKEN)}` };
});

// トークンを再発行する。登録済みの端末（Cookie）はすべて無効になる（個別無効化は
// できない仕様）。永続化に失敗した場合は既存トークンを維持したまま失敗を返す
// （再発行の失敗で現在使えている認証まで壊さないため）。
//
// 【既知の残存リスク（PR #315 再レビュー指摘・修正-5・コメントのみ対応）】
// persistApiToken() は対象ファイルを丸ごと読み → apiToken だけ書き換え → 丸ごと
// 書き戻す実装で、settings:save（設定パネルの保存）も同じファイルに対して同様の
// 読み→書きを行う。この 2 つの ipcMain.handle は同期処理で同一プロセス・同一
// スレッド上で完走するため、同一プロセス内では割り込まない（片方の途中でもう
// 片方が挟まることはない）。加えて saveSettingsToTargets は保存時に対象ファイルを
// 読み直す（settingsTargets.js の readJsonObject 経由）ため、再発行の直後に設定
// パネルの保存が走っても、保存処理は再発行済みの新トークンを読んだうえで書き戻す。
// 実際に上書きが起こりうるのは、同じ HOME で vk-terminals を 2 プロセス同時に
// 起動し、双方から同じファイルへほぼ同時に書き込んだ場合だけである（後から
// 書き込んだプロセスが先の変更を丸ごと上書きする）。ファイルロックや楽観的並行
// 制御を入れていないのは、影響が可用性（一方の変更が消える・再登録が要る）に
// とどまり、トークン漏えい等のセキュリティ上の実害が無いうえ、同じ HOME を複数
// プロセスで同時に使う運用自体がまれなため。今回のスコープでは対応しない。
ipcMain.handle('settings:reissue-api-token', async () => {
  const newToken = generateApiToken();
  const persisted = persistApiToken(newToken);
  if (!persisted) {
    return {
      ok: false,
      error: 'トークンの保存に失敗しました（ディスク容量や権限をご確認ください）。既存のトークンは維持されています。',
      persisted: apiTokenPersisted,
    };
  }
  API_TOKEN = newToken;
  apiTokenPersisted = true;
  roomPushRefs.clear();
  const { origin } = await resolveMobileUrlSource();
  // 検出を待つ間に別の再発行があっても、現在有効なトークンを返す。
  return {
    ok: true,
    persisted: apiTokenPersisted,
    registrationUrl: `${origin}/?token=${encodeURIComponent(API_TOKEN)}`,
  };
});

// ─── renderer 向けの shell / clipboard 中継（issue #268） ─────────────────────
// renderer からは electron の shell / clipboard を直接触れない。preload が名前付き API
// として渡し、実行はこのプロセスで行う。

// 外部ブラウザで開く。preload 側でも同じ判定をしているが、最終防衛線はここ。
// renderer と preload が両方とも侵害された場合でも、http(s) 以外は開かない。
ipcMain.handle('shell:open-external', async (_event, url) => {
  if (!isSafeHttpUrl(url)) {
    console.warn(`${LOG_PREFIX} rejected openExternal for unsafe url`);
    return false;
  }
  try {
    await electronShell.openExternal(url);
    return true;
  } catch (e) {
    console.error(`${LOG_PREFIX} openExternal failed:`, e.message);
    return false;
  }
});

// 設定パネルの openFolder ブロック（issue #525）。開いてよい場所・作成の可否は
// utils/openPathPolicy.js で判定し、ここでは renderer 由来の値を信用せずに必ず再判定する。
// shell.openPath のエラー文字列は画面へ返さず、ログにだけ出す。
ipcMain.handle('shell:open-path', async (_event, rawPath, create) => {
  const decision = await resolveOpenFolderRequest({
    rawPath,
    create: create === true,
    homeDir: os.homedir(),
    bundledRoots: buildBundledRoots({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      resourceRoot: RESOURCE_ROOT,
    }),
  });
  if (!decision.ok) {
    console.warn(`${LOG_PREFIX} openPath refused: ${decision.reason}`);
    return { ok: false, reason: decision.reason };
  }
  const openError = await electronShell.openPath(decision.path);
  if (openError) {
    console.error(`${LOG_PREFIX} openPath failed:`, openError);
    return { ok: false, reason: 'open-failed' };
  }
  return { ok: true, created: decision.created };
});

// 入力待ち検知時の通知音。引数を取らないので検証対象は無い。
ipcMain.on('shell:beep', () => {
  electronShell.beep();
});

// クリップボードへ書き込む上限（MAX_CLIPBOARD_TEXT_LENGTH はファイル冒頭で
// utils/clipboardLimits.js から require 済み・issue #325）。preload を経由しない
// 呼び出しでも青天井にならないようにする最終防衛線。

// 設定パネルのコピーボタン（issue #262 / #266）用。成否を boolean で返す。
ipcMain.handle('clipboard:write-text', async (_event, text) => {
  if (typeof text !== 'string' || !text) return false;
  if (text.length > MAX_CLIPBOARD_TEXT_LENGTH) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch (e) {
    console.error(`${LOG_PREFIX} clipboard.writeText failed:`, e.message);
    return false;
  }
});

// ペインの表示に 1 行出し、画面の隅の案内も送る。PTY へは書かず、合図・初期指示・信頼確認の監視にも渡さない。
function notifyLaunchCancelled(id, ptyProcess, { resident = false, engine } = {}) {
  if (ptys.get(id) !== ptyProcess) return;
  const command = engine === 'codex' ? 'codex' : 'claude';
  const text = `\r\n${resident ? RESIDENT_LAUNCH_CANCELLED_NOTICE : LAUNCH_CANCELLED_NOTICE(command)}\r\n`;
  if (!ptyProcess.isTmuxPane) outputReplay.append(id, text);
  if (!win || win.isDestroyed()) return;
  // ペインの中の 1 行は再描画やペインの作り直しで消えるため、画面の復元中でも画面の隅の案内は送る。
  win.webContents.send('terminal:launch-cancelled', id, { resident, message: resident ? RESIDENT_LAUNCH_CANCELLED_TOAST : LAUNCH_CANCELLED_TOAST(command) });
  if (outputReplay.isHeld(id)) return;
  win.webContents.send('terminal:data', id, text, null);
}

// 新規作成と再接続で、入力・出力・終了時の管理を同じ経路へ登録する。
function registerTerminalProcess(id, ptyProcess, shell, { hasAgent, generation = 1, getPromptWatcher = () => null, stopPromptWatcher = () => {}, shellStartup = null } = {}) {
  conditionalTerminalInput.initialize(id);
  const writeToPty = ptyProcess.write.bind(ptyProcess);
  // 入力による画面変更を先に記録し、直後の応答に古い識別値を付けない。
  ptyProcess.write = (data, options) => {
    conditionalTerminalInput.markChanged(id, !(isTerminalQueryReplyOnly(data) || isTerminalFocusNotificationOnly(data)));
    silentWriteRefresher.noteInput(id, isTerminalQueryReplyOnly(data) || isTerminalFocusNotificationOnly(data));
    const result = writeToPty(data, options);
    // Ctrl+C はシェルの未読の入力を捨てるため、書いた準備コマンドの扱いに反映する（issue #843）。
    agentLifecycles.noteInput(id, data);
    shellStartup?.onInput(data);
    return result;
  };
  ptyProcess.onData((data) => {
    const visibleData = agentLifecycles.filterOutput(id, data);
    let screenSnapshot = null;
    if (visibleData) {
      conditionalTerminalInput.markChanged(id);
      silentWriteRefresher.noteOutput(id);
      const generation = agentGenerations.get(id);
      screenSnapshot = { ...conditionalTerminalInput.capture(id, generation), agentLifecycleState: agentLifecycles.get(id, generation) };
    }
    getPromptWatcher()?.(data);
    if (visibleData && !ptyProcess.isTmuxPane) outputReplay.append(id, visibleData);
    // 作り直したウィンドウへ覚えた出力を流し終えるまでは送らない（流す内容に含まれるため）。
    if (visibleData && outputReplay.isHeld(id)) return;
    // 保持役のペインの画面復元中は、画面へ送る分だけを保留する。
    if (visibleData && ptyProcess.holdScreen?.(visibleData)) return;
    // 出力とその時点の画面識別値を同じイベントで届け、renderer での取り違えを防ぐ。
    if (visibleData && win && !win.isDestroyed()) win.webContents.send('terminal:data', id, visibleData, screenSnapshot);
  });
  // 復元した内容と、復元中に保留した出力は、画面の表示だけに使う。
  ptyProcess.onScreen?.((data) => {
    conditionalTerminalInput.markChanged(id);
    const generation = agentGenerations.get(id);
    const screenSnapshot = { ...conditionalTerminalInput.capture(id, generation), agentLifecycleState: agentLifecycles.get(id, generation) };
    if (win && !win.isDestroyed()) win.webContents.send('terminal:data', id, data, screenSnapshot);
  });
  ptyProcess.onExit(() => {
    // 終了が確定したペインは控えから外す。制御クライアントが落ちた通知だけのときは、実物が残りうるため控えを保つ。
    if (ptyProcess.holder?.active) residentPaneStop.exited(id, ptyProcess);
    stopPromptWatcher();
    outputReplay.delete(id);
    ptys.delete(id);
    residentPaneWatch.observe();
    residentWorkPanes.reconcile();
    ptyShellExecutables.delete(id); agentGenerations.delete(id); provisionalResidentPanes.release(id); forgetPaneComposition(id);
    agentLifecycles.delete(id); clearPaneBackgroundWork(id);
    conditionalTerminalInput.delete(id); silentWriteRefresher.delete(id);
    reportedScreenSnapshots.delete(id); restartAgentOperations.delete(id); reportedPaneSizes.delete(id);
    launchInputQuiet.delete(id); userInputRevisions.delete(id); acceptedWaitingByTermId.delete(id);
    const responder = restartTrustResponders.get(id);
    if (responder) responder.dispose();
    restartTrustResponders.delete(id); paneCreationTrustWatchers.delete(id); paneLaunchGates.delete(id);
    if (win && !win.isDestroyed()) win.webContents.send('terminal:exit', id);
  });
  ptys.set(id, ptyProcess);
  ptyShellExecutables.set(id, shell);
  agentGenerations.initialize(id, hasAgent);
  for (let index = 1; index < generation; index++) agentGenerations.increment(id);
  return agentLifecycles.initialize(id, hasAgent ? generation : 0);
}

function normalizeHolderPane(pane, tmuxPaneId) {
  const safeText = value => typeof value === 'string' ? value.slice(0, 4096) : '';
  const termId = String(pane.termId);
  return {
    paneId: safeText(pane.paneId).slice(0, 64), termId, tmuxPaneId,
    cwd: safeText(pane.cwd), engine: pane.engine === 'codex' ? 'codex' : 'claude',
    createdByAutomation: pane.createdByAutomation === true,
    hasAgent: isProtectedResidentPane(termId) || pane.hasAgent === true || (pane.hasAgent === undefined && agentGenerations.get(termId) > 0),
    generation: Number.isSafeInteger(pane.generation) && pane.generation >= 0 ? pane.generation : agentGenerations.get(termId),
    ...(workPaneMark(termId) ? { workTitle: workPaneMark(termId).title, workKey: workPaneMark(termId).key } : {}),
    taskTitle: safeText(pane.taskTitle), apiTitle: safeText(pane.apiTitle),
    apiUrl: safeText(pane.apiUrl), apiPrUrl: safeText(pane.apiPrUrl),
    apiPrMerged: pane.apiPrMerged === true, apiWaitingMerge: pane.apiWaitingMerge === true,
    apiPaneNote: safeText(pane.apiPaneNote),
    externalWaiting: pane.suppressWaiting === true && pane.externalWaiting === true,
    suppressWaiting: pane.suppressWaiting === true,
  };
}

function fallbackHolderMetadata(identities) {
  return { panes: identities.map(identity => ({
    termId: identity.termId, paneId: `pane-${identity.termId}`, tmuxPaneId: identity.paneId,
    cwd: os.homedir(), engine: 'claude', hasAgent: false, generation: 0,
  })), order: [], stashOrder: [] };
}

// 保持役に属する実在のペインだけを保存する。renderer 由来の表示情報は長さと型を絞る。
let lastPaneLayout = null;
let lastSavedHolderLayout = null;
function saveHolderLayout(layout) {
  if (PANE_HOLDER !== 'tmux' || !tmuxHolder?.active || !layout || !Array.isArray(layout.panes)) return;
  const panes = layout.panes.filter(pane => pane && ptys.get(String(pane.termId))?.isTmuxPane).map(pane =>
    normalizeHolderPane(pane, ptys.get(String(pane.termId)).paneId));
  const ids = new Set(panes.map(pane => pane.paneId));
  const selectOrder = values => Array.isArray(values) ? values.filter(id => ids.has(id)) : [];
  const next = { panes, order: selectOrder(layout.order), stashOrder: selectOrder(layout.stashOrder), focusedPaneId: ids.has(layout.focusedPaneId) ? layout.focusedPaneId : null };
  const serialized = JSON.stringify(next);
  if (serialized === lastSavedHolderLayout) return;
  writePaneMetadata(tmuxHolder.socket, next);
  lastSavedHolderLayout = serialized;
}
// 保持役を使わないペインの出力を、ウィンドウを作り直したときに流し直すために覚えておく（issue #649）。
const outputReplay = createOutputReplayBuffer();

/**
 * 作り直したウィンドウの画面へ、main で生きているペインを戻す一覧を返す（issue #649）。
 * 保持役のペインは起動時の復元と同じく tmux の履歴を、それ以外は覚えておいた出力を、
 * 画面の準備ができた（terminal:restore-ready）あとに流す。それまでは新しい出力を画面へ送らない。
 *
 * @returns {object} terminal:restore と同じ形の応答
 */
function reattachLiveTerminalPanes() {
  const plan = planLivePaneReattach({ liveIds: [...ptys.keys()], layout: lastPaneLayout, defaultCwd: os.homedir() });
  for (const pane of plan.panes) {
    const ptyProcess = ptys.get(pane.id);
    // 裏の作業の実行中かは main が持つ値を正として画面へ渡す。
    pane.backgroundWorkRunning = backgroundWork.isRunning(pane.id);
    // 並びの記録に無いペインにも、API が受け付けた値を重ねる。
    const marks = residentMarks(pane.id);
    Object.assign(pane, acceptedWaitingByTermId.get(pane.id), marks, workPaneMark(pane.id) ? { workTitle: workPaneMark(pane.id).title, workKey: workPaneMark(pane.id).key } : {});
    // 常駐が動いていれば、画面がカードから開けるかを確かめてから置き場を決める。作成の途中のペインは、常駐のままにする。
    if (marks.resident && residentRuntime && !provisionalResidentPanes.has(pane.id)) pane.residentCheckCard = true;
    if (ptyProcess.isTmuxPane) {
      ptyProcess.beginReplay();
      // 履歴の取得待ちの途中でウィンドウを作り直しても、古い取得の完了で新しい復元を終わらせないよう、
      // 今回の復元の目印（replay そのもの）を持たせる。
      ptyProcess.pendingReplay = ptyProcess.replay;
    } else {
      outputReplay.hold(pane.id);
    }
  }
  restoredPaneCount = plan.panes.length;
  return { ...plan, missing: 0 };
}

/**
 * ペインが画面の復元中なら、終わりを待つ Promise（PANE_REPLAY_WAIT_MS で終われば true）。復元中でなければ null。
 *
 * @param {string} id ペイン番号
 * @param {object|undefined} ptyProcess ペインの端末
 */
function whenPaneReplayed(id, ptyProcess) {
  if (!ptyProcess?.replay) return null;
  return waitForPaneReplay(ptyProcess, { timeoutMs: PANE_REPLAY_WAIT_MS, isAlive: () => ptys.get(id) === ptyProcess });
}

/**
 * 保持役を使わないペインの、覚えておいた出力を新しい画面へ流し、以後の出力を画面へ送る状態へ戻す。
 * 流したあとに画面の行列数へ合わせ、AI の画面を描き直させる。
 *
 * @param {string} id ペイン番号
 * @param {object} ptyProcess node-pty のプロセス
 * @param {object} ready 画面が送った { id, cols, rows }
 */
function finishOutputReplay(id, ptyProcess, ready) {
  const history = outputReplay.read(id);
  outputReplay.release(id);
  if (win && !win.isDestroyed()) {
    win.webContents.send('terminal:replay-start', id);
    if (history) win.webContents.send('terminal:data', id, history, null);
  }
  if (Number.isInteger(ready?.cols) && Number.isInteger(ready?.rows) && ready.cols >= 2 && ready.rows >= 2) {
    try { ptyProcess.resize(ready.cols, ready.rows); }
    catch (error) { console.warn(`${LOG_PREFIX} pane resize after reattach failed:`, error.message); }
  }
}

ipcMain.on('terminal:restore-ready', async (event, readyPanes) => {
  // 閉じたウィンドウの画面から遅れて届いた準備完了は、新しい画面の復元に混ぜない（issue #649）。
  if (event.sender !== win?.webContents) return;
  // 履歴の取得を待つ間にウィンドウを閉じたら、この画面から始めた処理は以後どのペインにも触れない。
  // 閉じた時点で復元待ちはウィンドウの closed で終えてあり、作り直した画面の復元はその画面の準備完了が進める。
  const ownsScreen = () => event.sender === win?.webContents;
  // 準備完了が届けた大きさがこの画面の最新なので、それより前に届いた大きさは捨てる。
  // 以後に今の画面から届いた大きさだけが、準備完了の大きさより優先される（issue #691）。
  for (const ready of Array.isArray(readyPanes) ? readyPanes : []) {
    reportedPaneSizes.delete(String(typeof ready === 'object' && ready !== null ? ready.id : ready));
  }
  for (const ready of Array.isArray(readyPanes) ? readyPanes : []) {
    // 前のペインの取得を待つ間に作り直していたら、残りのペインは新しい画面の分として扱わない。
    if (!ownsScreen()) return;
    const id = typeof ready === 'object' && ready !== null ? ready.id : ready;
    const pane = ptys.get(String(id));
    if (pane && !pane.isTmuxPane && outputReplay.isHeld(String(id))) {
      finishOutputReplay(String(id), pane, ready);
      continue;
    }
    if (!pane?.pendingReplay) continue;
    // 取得を待つ間に別の復元へ切り替わったら（ウィンドウの作り直し）、この取得の結果は捨てる。
    const replayToken = pane.pendingReplay;
    const isCurrentReplay = () => ownsScreen() && pane.pendingReplay === replayToken;
    try {
      // 他のペインの取得を待つ間に画面の大きさが変わっていたら、準備完了の古い大きさではなく最新の大きさに合わせる（issue #691）。
      const size = resolveReplaySize(ready, reportedPaneSizes.get(String(id)));
      if (size) {
        // 履歴とカーソルは画面側と同じ行列数になってから採取する。
        tmuxHolder.command(['resize-window', '-t', pane.windowId, '-x', String(size.cols), '-y', String(size.rows)]);
      }
      const { history, screen, modeOutput } = await tmuxHolder.capturePaneWithMode(pane.paneId, MODE_FORMAT);
      if (!isCurrentReplay()) continue;
      let modes = '';
      try { modes = buildInputModeSequence(modeOutput); }
      catch (error) { console.warn(`${LOG_PREFIX} holder mode restore failed:`, error); }
      win.webContents.send('terminal:replay-start', String(id));
      pane.finishReplay(history, modes, screen);
    } catch (error) {
      console.warn(`${LOG_PREFIX} holder pane replay failed:`, error);
      if (isCurrentReplay()) {
        // 履歴も画面も取れなかったときも、取得中に届いた出力は捨てずに流し直す。
        win.webContents.send('terminal:replay-start', String(id));
        pane.finishReplay('', '');
      }
    } finally { if (isCurrentReplay()) pane.pendingReplay = null; }
  }
  try { if (lastPaneLayout) saveHolderLayout(lastPaneLayout); }
  catch (error) { console.warn(`${LOG_PREFIX} holder metadata save failed:`, error); }
});
ipcMain.on('terminal:save-layout', (_event, layout) => {
  lastPaneLayout = withAcceptedWaiting(layout);
  try { saveHolderLayout(lastPaneLayout); } catch (error) { console.warn(`${LOG_PREFIX} holder metadata save failed:`, error); }
});
function hasRecentHolderMetadata(socket) {
  try { return Date.now() - fs.statSync(metadataPath(socket)).mtimeMs < 24 * 60 * 60 * 1000; }
  catch (_) { return false; }
}
// 起動時だけ既存シェルを登録する。新規ペイン作成時の起動コマンドは通さない。
let restoreAttempted = false;
let restoredPaneCount = 0;
ipcMain.handle('terminal:restore', async (event) => {
  // ウィンドウを作り直したときのつなぎ直しは、同じプロセスで動いているペインに戻すだけなので、
  // セットアップ用シェルの起動でも行う（起動時の復元とは分けて、SETUP_SHELL の判定より先に置く）。
  if (reattachLivePanes && event.sender === win?.webContents) {
    reattachLivePanes = false;
    return reattachLiveTerminalPanes();
  }
  if (SETUP_SHELL) return { panes: [], order: [], stashOrder: [], missing: 0 };
  if (restoreAttempted) return { panes: [], order: [], stashOrder: [], missing: 0 };
  restoreAttempted = true;
  if (PANE_HOLDER !== 'tmux' || holderConnection.unavailable) {
    if (PANE_HOLDER !== 'tmux') residentWorkPanes.finishRestoration();
    return { panes: [], order: [], stashOrder: [], missing: 0 };
  }
  let metadata;
  let metadataRejected = false;
  try {
    // ソケットが消えていれば作り直させる。応答を確かめられないサーバーがあれば、接続しない。
    await holderConnection.attach();
    try { metadata = readPaneMetadata(tmuxHolder.socket); }
    catch (error) {
      console.warn(`${LOG_PREFIX} holder metadata unavailable:`, error);
      metadataRejected = true;
      metadata = fallbackHolderMetadata(tmuxHolder.listPanes());
    }
    if (tmuxHolder.reattached && metadata.panes.length === 0) {
      const identities = tmuxHolder.listPanes();
      if (identities.length) {
        metadataRejected = true;
        metadata = fallbackHolderMetadata(identities);
      }
    }
    if (!tmuxHolder.reattached) {
      // サーバーが無い場合は件数を伏せ、古い記録だけなら通知しない。
      const recent = hasRecentHolderMetadata(tmuxHolder.socket);
      residentWorkPanes.finishRestoration();
      return { panes: [], order: [], stashOrder: [], missing: recent && metadata.panes.length ? -1 : 0 };
    }
  } catch (error) {
    console.warn(`${LOG_PREFIX} holder restore failed:`, error);
    if (error.code === 'HOLDER_VERIFICATION_FAILED') blockHolderPaneCreation(error);
    const socket = tmuxHolder?.socket || holderSocketPath();
    if (error.code !== 'HOLDER_VERIFICATION_FAILED') holderFailure(error, socket);
    const missing = hasRecentHolderMetadata(socket) ? -1 : 0;
    return { panes: [], order: [], stashOrder: [], missing, holderWarning: error.code === 'HOLDER_VERIFICATION_FAILED' ? EMBEDDED_OPTIONS?.paneHolderWarning : null };
  }
  const live = new Map(tmuxHolder.listPanes().map(pane => [pane.paneId, pane]));
  const panes = [];
  let holderWarning = false;
  const rejectedPaneIds = new Set();
  const backgroundWorkTargets = [];
  for (const saved of metadata.panes) {
    if (!saved || !/^\d+$/.test(String(saved.termId)) || !/^pane-\d+$/.test(saved.paneId) || !/^%\d+$/.test(saved.tmuxPaneId)) continue;
    const identity = live.get(saved.tmuxPaneId);
    if (!identity || identity.termId !== saved.termId || ptys.has(saved.termId)) continue;
    if (!verifyHolder({ stage: 'restore', tmuxPath: HOLDER_TMUX, socket: tmuxHolder.socket, paneId: identity.paneId })) { holderWarning = true; rejectedPaneIds.add(identity.paneId); blockHolderPaneCreation(Object.assign(new Error('tmux holder verification failed'), { code: 'HOLDER_VERIFICATION_FAILED' })); continue; }
    const pane = tmuxHolder.attachPane(identity);
    pane.beginReplay();
    const id = String(saved.termId);
    // ペインに置いた世代番号とフォルダ名は、画面の記録より後の再起動やエンジン切り替えも反映しているため優先する。
    const agent = resolveHolderPaneAgent(identity, saved);
    registerTerminalProcess(id, pane, process.env.SHELL || '/bin/sh', { hasAgent: agent.hasAgent, generation: agent.generation });
    nextId = Math.max(nextId, Number(id) + 1);
    const normalized = normalizeHolderPane({ ...saved, hasAgent: agent.hasAgent, engine: agent.engine, generation: agent.generation }, identity.paneId);
    const marks = residentMarks(id);
    panes.push({ ...normalized, ...marks, id, cwd: normalized.cwd || os.homedir() });
    if (agent.restoreBackgroundWork) backgroundWorkTargets.push({ id, identity, generation: agent.generation });
  }
  const matchedSavedCount = panes.length;
  const restoredIds = new Set(panes.map(pane => pane.tmuxPaneId));
  const usedPaneIds = new Set(panes.map(pane => pane.paneId));
  // 保存後に増えた生存ペインも作業を失わないよう既定名で末尾へ戻す。
  for (const identity of live.values()) {
    if (restoredIds.has(identity.paneId) || rejectedPaneIds.has(identity.paneId) || !/^\d+$/.test(String(identity.termId))) continue;
    if (!verifyHolder({ stage: 'restore', tmuxPath: HOLDER_TMUX, socket: tmuxHolder.socket, paneId: identity.paneId })) { holderWarning = true; rejectedPaneIds.add(identity.paneId); blockHolderPaneCreation(Object.assign(new Error('tmux holder verification failed'), { code: 'HOLDER_VERIFICATION_FAILED' })); continue; }
    const chosen = chooseUntrackedPaneIdentity(identity.termId, new Set(ptys.keys()), usedPaneIds, nextId);
    const { id, paneId } = chosen;
    nextId = chosen.nextId;
    if (chosen.renumbered) {
      try { tmuxHolder.command(['set-option', '-w', '-t', identity.windowId, '@vk_term_id', id]); }
      catch (error) { console.warn(`${LOG_PREFIX} holder pane renumber failed:`, error); }
    }
    const pane = tmuxHolder.attachPane(identity);
    pane.beginReplay();
    const agent = resolveHolderPaneAgent(identity);
    registerTerminalProcess(id, pane, process.env.SHELL || '/bin/sh', { hasAgent: agent.hasAgent, generation: agent.hasAgent ? agent.generation : 1 });
    usedPaneIds.add(paneId);
    const normalized = normalizeHolderPane({ termId: id, paneId, cwd: os.homedir(), hasAgent: agent.hasAgent, engine: agent.engine, generation: agent.generation }, identity.paneId);
    // 番号を付け直す前の termId で所有権を照合する。確認できたペインは常駐として通常グリッドに出さない。
    const marks = residentMarks(id); // 番号を付け直した場合も、現在の番号（id）で判定する。
    panes.push({ ...normalized, ...marks, id });
    if (agent.restoreBackgroundWork) backgroundWorkTargets.push({ id, identity, generation: agent.generation });
  }
  // 保持役へ保存される外部指定の入力待ちは、抑制を指定したペインのものだけ。
  for (const pane of panes) if (pane.externalWaiting === true) acceptedWaitingByTermId.set(pane.id, { externalWaiting: true, suppressWaiting: true });
  const ids = new Set(panes.map(pane => pane.paneId));
  const restored = { panes, order: (Array.isArray(metadata.order) ? metadata.order : []).filter(id => ids.has(id)), stashOrder: (Array.isArray(metadata.stashOrder) ? metadata.stashOrder : []).filter(id => ids.has(id)), focusedPaneId: ids.has(metadata.focusedPaneId) ? metadata.focusedPaneId : null };
  // 裏の作業の復元を待つ間の入力待ちの指定も保持役へ保存できるよう、最初の await の前に、復元した並びを本体へ登録する。
  lastPaneLayout = restored;
  // 全生存ペインの登録を終えてから復元する。ペインが指す接続情報は守り、旧世代だけを回収する。
  await restoreHolderBackgroundWork(backgroundWorkTargets, [...live.values()].map(identity => ({
    identity, generation: panes.find(pane => pane.tmuxPaneId === identity.paneId)?.generation ?? null,
  })));
  // 待つ間に終了したペインは戻さない。
  const livePanes = panes.filter(({ id }) => ptys.has(id));
  const liveIds = new Set(livePanes.map(pane => pane.paneId));
  const response = { panes: livePanes, order: restored.order.filter(id => liveIds.has(id)), stashOrder: restored.stashOrder.filter(id => liveIds.has(id)), focusedPaneId: liveIds.has(restored.focusedPaneId) ? restored.focusedPaneId : null };
  // 画面側の行列数が決まるまで採取を待つ。採取前のライブ出力は履歴に含める。
  for (const saved of livePanes) { const pane = ptys.get(saved.id); pane.pendingReplay = pane.replay; }
  if (!holderWarning) residentWorkPanes.finishRestoration();
  restoredPaneCount = livePanes.length;
  if (livePanes.length) firstTerminalCreated = true;
  return { ...withAcceptedWaiting(response), missing: metadataRejected && !panes.length ? -1 : missingSavedPaneCount(metadata.panes.length, matchedSavedCount), metadataLost: metadataRejected, holderWarning: holderWarning ? EMBEDDED_OPTIONS?.paneHolderWarning : null };
});
ipcMain.on('terminal:restore-abandon', (event, ids) => {
  if (event.sender !== win?.webContents) return;
  // 描画できなかったペインを管理対象から外す。保持役のシェルは次回起動まで残す。
  const abandonedIds = new Set(Array.isArray(ids) ? ids.map(String) : []);
  // 保持役を使わないペインは画面へ戻せなくても止めず、新しい出力を画面へ送る状態へ戻す。
  for (const [id, pane] of ptys) {
    if (!pane.isTmuxPane && (!Array.isArray(ids) || abandonedIds.has(id))) outputReplay.release(id);
  }
  for (const [id, pane] of ptys) {
    if (!pane.isTmuxPane || !pane.pendingReplay || (Array.isArray(ids) && !abandonedIds.has(id))) continue;
    pane.replay = null;
    pane.pendingReplay = null;
    ptys.delete(id);
    residentPaneWatch.observe();
    residentWorkPanes.reconcile();
    ptyShellExecutables.delete(id); agentGenerations.delete(id); provisionalResidentPanes.release(id); forgetPaneComposition(id);
    agentLifecycles.delete(id); clearPaneBackgroundWork(id, { keepFiles: true });
    conditionalTerminalInput.delete(id); silentWriteRefresher.delete(id);
    reportedScreenSnapshots.delete(id); restartAgentOperations.delete(id);
    launchInputQuiet.delete(id); userInputRevisions.delete(id); acceptedWaitingByTermId.delete(id);
    tmuxHolder?.panes.delete(pane.paneId);
  }
  restoredPaneCount = [...ptys.values()].filter(pane => pane.isTmuxPane).length;
  if (!restoredPaneCount) firstTerminalCreated = false;
});
// ペインを作る入口は whenReady の中で呼ぶ（保持役へつなぐ必要があるときは、サーバーの有無を待ってから作る）。
ipcMain.handle('terminal:create', (_event, cwd, options = {}) => holderConnection.whenReady(() => {
  // renderer が送れるのは識別子と選択（id と value）だけ。作業フォルダと本文は押した時点で main が再取得する。
  if (options && options.addonWidget !== undefined) {
    const request = options.addonWidget;
    const resolved = request && addonWidgets.resolveCard(loadUserConfig(), request.listId, request.cardId);
    if (!resolved) throw new Error('ADDON_INVALID');
    if (!resolved.exists) throw new Error(`ADDON_CWD_MISSING:${resolved.card.openPane.cwd}`);
    if (!addonWidgets.matchesDigest(request, resolved)) throw new Error('ADDON_CHANGED');
    const openPane = addonWidgets.applySelections(resolved.card.openPane, request.selections);
    if (!openPane) throw new Error('ADDON_INVALID');
    return createTerminalPane(openPane.cwd, { engine: options.engine, model: options.model, noClaude: false }, null, null, openPane);
  }
  // 起動試行（issue #657）のペインは、受け付け済みで未作成の attemptId だけを 1 回作る。
  // 時間切れの後に画面側が遅れて作ろうとした場合・同じ attemptId の 2 枚目はここで弾く。
  // 常駐の作成要求の番号を持つ作成は、main が出した要求で、まだ PTY を対応づけていないものだけ受け付ける（時間切れの後の遅れた呼び出しは作らずに拒否）。
  if (options && options.residentRequestId !== undefined && !provisionalResidentPanes.isPending(options.residentRequestId)) {
    throw new Error('Resident pane request is not pending.');
  }
  if (options?.workRequestId !== undefined) {
    const work = workPaneRequests.get(options.workRequestId);
    if (!work) throw new Error('Work pane request expired.');
    workPaneRequests.delete(options.workRequestId);
    if (!work.source.isCurrent() || !workPaneValidation.revalidateWorkPaneDirectory(work.directory)) throw new Error('Work directory changed.');
    return createTerminalPane(work.directory.path, { engine: work.request.engine, model: work.request.model, noClaude: false }, null, null, null, work);
  }
  if (!options || options.launchAttemptId === undefined) {
    const created = createTerminalPane(cwd, options);
    // main が出した常駐の作成要求の番号と一致するときだけ、登録した直後（画面との往復の前）に常駐の印を付ける。
    if (provisionalResidentPanes.claim(options?.residentRequestId, created?.id)) residentPaneStop.track(created.id, ptys.get(String(created.id)));
    return created;
  }
  const ledger = getLaunchAttemptLedger();
  if (!ledger || typeof options.launchAttemptId !== 'string') throw new Error('Launch attempt is not pending.');
  const claim = ledger.claimPane(options.launchAttemptId);
  try {
    return createTerminalPane(cwd, options, null, { ledger, claim });
  } catch (error) {
    ledger.markNotLaunched(claim.attemptId, 'PANE_CREATION_FAILED', claim);
    throw error;
  }
}));

// 新規ペインで起動するシェル。HTTP 受け口（起動試行のシェル確認）とペイン作成で同じ判定を使う。
function resolvePaneShell() {
  let userInfo = null;
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    try {
      userInfo = os.userInfo();
    } catch (_e) {
      // ユーザー情報を取得できなくても、Linux の標準シェル候補へフォールバックする。
    }
  }
  const shell = pickTerminalShell({
    platform: process.platform,
    env: process.env,
    userInfo,
    isExecutableShell: (candidate) => {
      try {
        if (!fs.statSync(candidate).isFile()) return false;
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch (_e) {
        return false;
      }
    },
  });
  return shell;
}

// launchAttempt は terminal:create が claimPane を通したときだけ渡す（{ ledger, claim }。issue #657）。
function createTerminalPane(cwd, options = {}, guide = null, launchAttempt = null, addonOpenPane = null, work = null) {
  if (options.guidePane !== undefined) throw new Error('Guide launch requires dedicated IPC.');
  const guideLaunch = guide && guide.token === GUIDE_LAUNCH;
  // アプリ終了処理（before-quit）が pty の終了を待っている最中・待ち終えたあとは、
  // 新しいペインを作らせない（issue #409 レビュー対応・MEDIUM-2）。ここで作った pty は
  // cleanupPtys() の待ち対象に含まれないまま終了処理に巻き込まれ、#409 と同じ競合に
  // なりうる。詳細・却下した代替案は utils/ptyShutdownGate.js のコメントを参照。
  if (ptyShutdownGate.isPaneCreationBlocked()) {
    throw new Error('App is shutting down; new panes cannot be created.');
  }
  // セットアップ用ペイン（issue #456）。作業フォルダとプロンプトは renderer から受け取らず、
  // 組み込みのオプションで検証済みの setupPane だけを使う。部品が無いのに要求されたら作らない。
  const setupLaunch = options.setupPane === true;
  if (setupLaunch && !SETUP_FEATURE) {
    throw new Error('Setup pane is not available.');
  }
  const setupShellLaunch = SETUP_SHELL && options.setupShell === true && ptys.size === 0 && !setupShellInputUsed;
  if (options.setupShell !== undefined && !setupShellLaunch && !(SETUP_SHELL && setupShellInputUsed && options.setupShell === true)) {
    throw new Error('Setup shell is not available.');
  }
  const shell = resolvePaneShell();
  if (addonOpenPane && !launchAttempts.isSupportedLaunchShell(shell)) throw new Error('ADDON_UNSUPPORTED_SHELL');
  // 起動試行（issue #657）は、HTTP 受け口で claimPane を通したものだけを受け付ける。
  if (options.launchAttemptId !== undefined && !launchAttempt) throw new Error('Launch attempt requires a claimed pane.');
  if (launchAttempt) {
    if (!isValidEngine(options.engine) || options.engine !== 'codex' || options.noClaude === true || options.codexPolicy === undefined) {
      throw new Error('Launch attempt requires a Codex task policy launch.');
    }
    if (!launchAttempts.isSupportedLaunchShell(shell)) throw new Error('Launch attempt requires sh, bash or zsh.');
  }
  if (work && !launchAttempts.isSupportedLaunchShell(shell)) throw new Error('unsupported-shell');
  const id = String(nextId++);
  let resolvedCwd = setupShellLaunch ? (SETUP_SHELL.cwd || process.env.HOME || process.env.USERPROFILE || os.tmpdir()) : guideLaunch ? HELP_FEATURE.cwd : setupLaunch
    ? SETUP_FEATURE.setupPane.cwd
    : (cwd || process.env.HOME || process.env.USERPROFILE || os.tmpdir());
  let cwdUsable = false;
  try {
    cwdUsable = fs.existsSync(resolvedCwd) && fs.statSync(resolvedCwd).isDirectory();
  } catch (_e) {
    cwdUsable = false;
  }
  if (!cwdUsable) {
    // セットアップ・ガイド用ペインは、作業フォルダが消えていてもホームへ切り替えず失敗として返す
    // （別のフォルダで AI を起動して、意図しない場所で作業が始まらないようにするため）。
    if (addonOpenPane) throw new Error(`ADDON_CWD_MISSING:${resolvedCwd}`);
    if (setupLaunch || setupShellLaunch || guideLaunch || launchAttempt || work) throw new Error('Pane directory does not exist.');
    resolvedCwd = process.env.HOME || process.env.USERPROFILE || os.tmpdir();
  }

  // 使い方ガイドは専用セッション中でもエージェント付きで起動する。
  // 通常起動では明示された `options.noClaude` を優先し、未指定なら CLI フラグを継承する。
  const noClaude = resolvePaneNoClaude({ guideLaunch, setupShell: SETUP_SHELL, noClaude: options.noClaude, globalPlainMode });
  if (launchAttempt && noClaude) throw new Error('Launch attempt requires an agent launch.');

  // `options.engine` の再検証（issue #367）。HTTP 受け口（/api/new-pane）でも検証済みだが、
  // ここでも isValidEngine が再検証する（model と同じ二重化構造・#310 の前例）。
  // 未指定・不正値では例外を投げず、従来どおりの 'claude' へ倒す（安全側の既定。
  // buildClaudeLaunchCommand のコメントと同じ考え方）。
  const resolvedEngine = guideLaunch ? guide.engine : !setupLaunch && isValidEngine(options.engine) ? options.engine : 'claude';

  // 起動コマンドは PTY を作る前に確定させる（issue #428）。タスク用ポリシーの専用 CODEX_HOME を
  // 用意できない・起動コマンドを組み立てられないときは、PTY を作らずここで例外にして、
  // 呼び出し元（renderer → HTTP 応答）へ失敗として返す。Codex が起動していないペインを
  // 成功として返さないため。素のシェルで開く（noClaude）場合は AI を起動しないので対象外。
  // 専用 CODEX_HOME を作った後で組み立て・PTY 作成が失敗したら、使われないフォルダを回収する。
  let launchCommand = null;
  let addonPromptFile = null;
  let discardLaunchHome = () => false;
  let activatePaneSend = () => {};
  // タスク用ポリシー（専用 CODEX_HOME）で起動する Codex か。信頼確認の自動応答の判定に使う（issue #448）。
  let taskPolicyLaunch = false;
  // 起動試行の受領判定に使う専用 CODEX_HOME（issue #657）。
  let launchAttemptCodexHome = null;
  if (guideLaunch) {
    launchCommand = buildHelpLaunchCommand(guide.engine, HELP_FEATURE.prompts[guide.engine]);
  } else if (!noClaude && setupLaunch) {
    // セットアップ専用の検証済みプロンプトから起動コマンドを作る。
    launchCommand = buildSetupPaneLaunchCommand(SETUP_FEATURE.setupPane.prompt);
  } else if (!noClaude) {
    const launchResolution = resolveCodexLaunchOptions(resolvedEngine, options, { cwd: resolvedCwd, termId: id, generation: 1 });
    if (!launchResolution.ok) {
      console.error(`${LOG_PREFIX} codex launch refused: ${launchResolution.error}`);
      throw new Error(launchResolution.error);
    }
    discardLaunchHome = launchResolution.discard;
    activatePaneSend = launchResolution.activatePaneSend;
    taskPolicyLaunch = isTaskPolicyCodexLaunch(resolvedEngine, launchResolution.options);
    try {
      const claudeLaunchOptions = resolveClaudeSettingsLaunchOptions(resolvedEngine, noClaude, {
        ...launchResolution.options,
        claudeSettingsPreset: options.claudeSettingsPreset,
      });
      const built = buildEngineAwareLaunchCommand(resolvedEngine, options.model, preparePaneBackgroundWork(id, 1, resolvedEngine, claudeLaunchOptions, shell));
      if (built.modelIgnored) {
        console.warn(`${LOG_PREFIX} model is ignored for engine '${resolvedEngine}'`);
      }
      launchCommand = built.command;
      // 起動試行は、初期指示を本文ファイルから起動引数として一体で渡す（issue #657）。
      if (launchAttempt) {
        launchAttemptCodexHome = launchResolution.options.codexPolicyHome;
        if (typeof launchAttemptCodexHome !== 'string') throw new Error('Launch attempt requires a prepared policy home.');
        launchCommand = `${launchCommand} ${launchAttempts.buildPromptArgument(launchAttempt.claim.promptPath)}`;
      }
      if (work) {
        const promptArgument = addonWidgets.writePromptArgument(work.request.text);
        addonPromptFile = promptArgument.file;
        launchCommand = `${launchCommand} ${promptArgument.argument}`;
      }
      if (addonOpenPane) {
        // 本文は専用ファイルへ書き、既存の安全な引数生成を通す。シェルはファイルのパスだけを解析する。
        const promptArgument = addonWidgets.writePromptArgument(addonOpenPane.initialPrompt);
        addonPromptFile = promptArgument.file;
        launchCommand = `${launchCommand} ${promptArgument.argument}`;
      }
    } catch (error) {
      if (addonPromptFile) addonWidgets.discardPromptArgument(addonPromptFile);
      discardLaunchHome();
      clearPaneBackgroundWork(id);
      if (options.claudeSettingsPreset !== undefined) {
        console.error(`${LOG_PREFIX} Claude settings preset preparation failed:`, error);
        throw new Error(HOOK_UNAVAILABLE);
      }
      throw error;
    }
  }

  let ptyProcess;
  try {
    if (holderPaneCreationBlocked) throw holderPaneCreationBlockedError();
    if (tmuxHolder && !tmuxHolder.active) tmuxHolder = null;
    if (PANE_HOLDER === 'tmux' && !tmuxHolder && holderConnection.mayOpen) {
      try { holderConnection.open(); }
      catch (error) {
        holderFailure(error, holderSocketPath());
        console.warn(`${LOG_PREFIX} tmux holder failed (${error.message}; socket: ${holderSocketPath()}); using node-pty`);
      }
    }
    if (tmuxHolder) {
      try { ptyProcess = tmuxHolder.createPane({ shell, cwd: resolvedCwd, env: buildPtyEnv(work ? require('./utils/residentWorkPaneLaunch').withoutResidentCredentials(process.env) : process.env), termId: id }); }
      catch (error) {
        holderFailure(error, tmuxHolder.socket);
        console.warn(`${LOG_PREFIX} tmux pane failed (${error.message}; socket: ${tmuxHolder.socket}); using node-pty`);
        if (!tmuxHolder.active) tmuxHolder = null;
        else void tmuxHolder.recoverSocket();
      }
    }
    if (!ptyProcess) ptyProcess = pty.spawn(shell, setupShellLaunch && process.platform !== 'win32' ? ['-l'] : [], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: resolvedCwd,
      env: buildPtyEnv(work ? require('./utils/residentWorkPaneLaunch').withoutResidentCredentials(process.env) : process.env),
    });
    if (!ptyProcess) throw new Error('PTY creation failed.');
  } catch (error) {
    if (addonPromptFile) addonWidgets.discardPromptArgument(addonPromptFile);
    discardLaunchHome();
    clearPaneBackgroundWork(id);
    throw holderPaneCreationBlocked ? holderPaneCreationBlockedError() : error;
  }

  activatePaneSend();
  const shellStartup = observePowerShellReady(ptyProcess, shell);
  const shellReady = shellStartup?.ready;
  if (shellReady) shellStartupReadiness.set(ptyProcess, shellReady);

  // ペイン作成（pty spawn）時刻。信頼確認プロンプトへの自動 Enter 送信を許可する
  // 時間窓（TRUST_WINDOW_MS。issue #371）の起点として utils/trustPromptGate.js へ渡す。
  // Date.now()（システム時刻）ではなく performance.now()（単調増加時計）を使う。
  // NTP のステップ補正・手動での時刻変更・VM のサスペンド復帰などでシステム時刻が
  // 巻き戻ると、Date.now() 基準では経過時間が負になり時間窓が開きっぱなしになる
  // 事故があるため（安藤の指摘・MEDIUM）。
  const spawnTime = performance.now();

  // 起動時に通常の初期ペインを作った場合だけ initialCommand を送信する。
  // セットアップ用ペインとセットアップ専用シェルは対象外で、通常ペインでの再試行だけが初期ペインになる。
  const isFirstTerminal = isInitialCommandTarget({ initialPane: options.initialPane, firstTerminalCreated, setupLaunch, setupShellLaunch, guideLaunch });
  if (isFirstTerminal) firstTerminalCreated = true;

  let promptWatcher = null;
  let promptWatcherTimeoutId = null;

  // AI エンジンが入力受付状態になったことを検知するパターン。
  // resolvedEngine で分ける（安藤の指摘 LOW・対応8）: "OpenAI Codex" をエンジン問わず
  // 全ペインへ適用すると、Claude ペインの出力（会話文・ツール結果等）にたまたま
  // "OpenAI Codex" という文字列が含まれただけで ready と誤検知し、initialCommand が
  // 想定より早く送られてしまう。resolvedEngine ごとに別パターンを使うことで、
  // Claude ペインには従来どおり CLAUDE_READY_PATTERN だけを適用する。
  //
  // パターン自体の選択は utils/trustPromptWatcher.js の getReadyPatternForEngine へ
  // 切り出した（issue #392）。POST /api/restart-agent 経由の再起動でも同じ「起動完了検知」
  // 判定を使うため、ここと再起動側の2箇所に同じ選択ロジックを別々に持たないようにする
  // （選択ルールの詳細・安全側の既定はそちらのコメント参照）。
  const READY_PATTERN = getReadyPatternForEngine(resolvedEngine);

  const WATCH_TIMEOUT_MS = 10000;

  // 素のターミナルモードでは claude を起動しないため、信頼確認や initialCommand の監視も不要
  if (!noClaude) {
    const config = isFirstTerminal ? loadUserConfig() : {};
    let sent = false;
    // 非 claude エンジンで initialCommand が設定されている場合、ready を検知できないまま
    // WATCH_TIMEOUT_MS の「警告のみ」タイマー（対応7）が発火すると、盲打ちフォールバックを
    // 行わない設計上 sent は永久に false のまま確定する。initialCommandPending の算出が
    // sent だけを見ていると「もう二度と送られない」ことを表現できず、promptWatcher が
    // 一生止まらなくなる（安藤の指摘・LOW）。警告のみで諦めたことを示すこのフラグを
    // 別に持ち、initialCommandPending の算出に加える。
    let initialCommandGaveUp = false;
    // 起動コマンドを書かないと決まったら中止する。中止は終端で、後の再起動でも initialCommand を送らない。
    let initialCommandAborted = false;
    // 送る前に AI が前景にいるか確かめている間。未送信のまま監視を保ち、重ねて送らない。
    let initialCommandConfirming = false;
    // 確かめた結果などで送らないと決まったら立てる。後の再起動でも送らない。
    let initialCommandDropped = false;
    // 起動完了を待っている AI。再起動で initialCommand を引き継ぐときは、実際に起動したエンジンと起動回へ置き換える。
    let watchedEngine = resolvedEngine;
    let readyPattern = READY_PATTERN;
    let isWatchedLaunchCurrent = () => true;
    // 再起動した起動は、時間切れで初期指示を送らず、送る直前に AI が前景にいることを確かめる。
    let isRestartWatch = false;
    let confirmWatchedForeground = null;
    // 起動コマンドの行を書いてから起動を確かめるまでの間。出力は控えるだけで、何も送らない。
    let observingLaunch = false;
    // 起動コマンドを書くまでは、シェルへ何も送らない（initialCommand・信頼確認への Enter・起動完了の検知を始めない。issue #843）。
    let agentLaunchWritten = false;
    let buffer = '';
    let recentChunks = [];

    // 信頼確認プロンプトへの自動 Enter 送信を許可する条件（ペイン作成からの経過時間が
    // TRUST_WINDOW_MS 以内、かつ ready 検知から READY_GRACE_MS 以内）を判定するゲート
    // （issue #371。utils/trustPromptGate.js）。時刻は呼び出し側（performance.now()）を
    // 都度渡し、内部では時刻を取得しない。時間窓・猶予は e2e から短縮できるよう
    // 環境変数（VK_TERMINALS_TRUST_WINDOW_MS / VK_TERMINALS_READY_GRACE_MS）で
    // 上書き可能にしている（モジュール冒頭の RESOLVED_TRUST_WINDOW_MS 等を参照）。
    const trustGate = createTrustPromptGate({
      spawnTime,
      trustWindowMs: RESOLVED_TRUST_WINDOW_MS,
      readyGraceMs: RESOLVED_READY_GRACE_MS,
      taskPolicyLaunch,
    });

    // 自動応答の窓が閉じ（経過時間超過、または ready 検知から猶予超過）、かつ
    // initialCommand の送信ももう起こらない（送信済み・警告のみで諦めた・送らないと決めた・最初のペイン
    // でない・initialCommand 未設定のいずれか）場合、promptWatcher を無効化して
    // 以降の走査を止める。now は呼び出し側から渡す（未指定時のみ performance.now() を
    // 読む）。promptWatcher 内は既に読んだ now をそのまま渡すことで、1回の呼び出しで
    // 時刻を二重に読まないようにしている（安藤の指摘・LOW）。
    const stopWatchingIfDone = (now = performance.now()) => {
      const initialCommandPending = isFirstTerminal && !!config.initialCommand && !sent && !initialCommandGaveUp && !initialCommandAborted && !initialCommandDropped;
      if (trustGate.shouldStopWatching(now, { initialCommandPending })) {
        if (promptWatcherTimeoutId) {
          clearTimeout(promptWatcherTimeoutId);
          promptWatcherTimeoutId = null;
        }
        promptWatcher = null;
      }
    };

    // 画面の復元中は初期指示を送らない。控えた出力も捨て、後で新しく ready を検知したときに送れるようにする。
    const skipInitialCommand = () => {
      if (!skipsAutoInput(ptyProcess, 'initialCommand', (message) => console.log(`${LOG_PREFIX} ${message}`))) return false;
      buffer = '';
      recentChunks = [];
      return true;
    };

    // 初期指示が未送信で、これから送り始めてよいか。
    const canStartInitialCommand = () => !sent && !initialCommandConfirming && !initialCommandDropped;
    const dropInitialCommand = () => {
      initialCommandDropped = true;
      stopWatchingIfDone();
    };

    const sendInitialCommand = (reason) => {
      if (!canStartInitialCommand() || initialCommandAborted || !config.initialCommand || skipInitialCommand()) return;
      if (!confirmWatchedForeground) {
        writeInitialCommand(reason);
        return;
      }
      initialCommandConfirming = true;
      const isLaunchCurrent = isWatchedLaunchCurrent;
      confirmWatchedForeground().then((foreground) => {
        initialCommandConfirming = false;
        // 確かめている間に次の起動回が始まった・中止された場合は送らない。
        if (foreground && !initialCommandAborted && isWatchedLaunchCurrent === isLaunchCurrent) writeInitialCommand(reason);
        else dropInitialCommand();
      }, () => {
        initialCommandConfirming = false;
        dropInitialCommand();
      });
    };
    const writeInitialCommand = (reason) => {
      // 同じ PTY の、監視を始めたときと同じ起動回にだけ送る。
      if (ptys.get(id) !== ptyProcess || !isWatchedLaunchCurrent()) {
        dropInitialCommand();
        return;
      }
      if (!skipInitialCommand()) {
        // initialCommand 後に過去の表示を根拠として猶予後の例外応答をしない。
        // ready 猶予内の通常応答は、分割された信頼確認画面を処理するため維持する。
        trustGate.disableDelayedRestrictedResponse();
        ptyProcess.write(config.initialCommand + '\r');
        sent = true;
        console.log(`${LOG_PREFIX} initialCommand sent (${reason})`);
      }
      stopWatchingIfDone();
    };

    // タイムアウトによる initialCommand の盲打ちフォールバックは engine が 'claude' の
    // ときだけ行う（issue #367）。Codex 等は READY_PATTERN 検知（OpenAI Codex）でのみ
    // 送信し、起動途中に initialCommand を打ち込んでしまう事故を避ける。
    //
    // ただし claude 以外でも、タイムアウト自体（＝ここまで warn だけ出して盲打ちしない）
    // は残す（安藤の指摘 LOW・対応7）。盲打ちを完全に止めた結果、例えば codex が未
    // インストールで `command not found` になった場合など、initialCommand が永久に
    // 送られないケースで警告ログも一切出ないと、司や利用者が切り分けにくくなる。
    // 従来（claude 専用実装）は必ず warn が残っていたのと同じ可観測性を保つため、
    // 「送信はしない・警告だけ出す」タイマーを engine 問わず設定する。
    const clearInitialCommandTimer = () => {
      if (promptWatcherTimeoutId) {
        clearTimeout(promptWatcherTimeoutId);
        promptWatcherTimeoutId = null;
      }
    };
    const startInitialCommandTimer = () => {
      if (isFirstTerminal && config.initialCommand) {
        if (watchedEngine === 'claude' && !isRestartWatch) {
          promptWatcherTimeoutId = setTimeout(() => {
            if (canStartInitialCommand()) {
              console.warn(`${LOG_PREFIX} Claude ready prompt not detected within ${WATCH_TIMEOUT_MS}ms, sending initialCommand as fallback`);
              sendInitialCommand('timeout fallback');
            }
            stopWatchingIfDone();
          }, WATCH_TIMEOUT_MS);
        } else {
          promptWatcherTimeoutId = setTimeout(() => {
            if (canStartInitialCommand()) {
              console.warn(`${LOG_PREFIX} ready prompt not detected within ${WATCH_TIMEOUT_MS}ms for engine '${watchedEngine}'; initialCommand was not sent (blind fallback is disabled for non-claude engines and restarts)`);
              // 盲打ちを諦めた（＝以後 initialCommand が送られる見込みが無い）ことを記録する。
              initialCommandGaveUp = true;
            }
            stopWatchingIfDone();
          }, WATCH_TIMEOUT_MS);
        }
      }
    };
    // Claude の起動待ちは、起動コマンドを書いた時点から数える（シェルの準備待ちとは別）。
    paneLaunchGates.set(id, {
      // 次の起動回の準備が始まる。前の起動回のタイマーを解除し、起動コマンドを書くまで何も送らない。
      suspend() {
        agentLaunchWritten = false;
        observingLaunch = false;
        clearInitialCommandTimer();
        buffer = '';
        recentChunks = [];
        // 時間切れで監視を外した後の再起動でも、新しい ready を受けられるようにする。
        if (isFirstTerminal && config.initialCommand && canStartInitialCommand() && !initialCommandAborted) promptWatcher = watchPromptOutput;
      },
      observe() {
        observingLaunch = true;
        buffer = '';
        recentChunks = [];
      },
      launchWritten(engine = resolvedEngine, isLaunchCurrent = () => true, { restart = false, confirmForeground = null } = {}) {
        if (agentLaunchWritten || initialCommandAborted) return;
        agentLaunchWritten = true;
        isRestartWatch = restart;
        confirmWatchedForeground = confirmForeground;
        if (engine !== watchedEngine) readyPattern = getReadyPatternForEngine(engine);
        watchedEngine = engine;
        isWatchedLaunchCurrent = isLaunchCurrent;
        initialCommandGaveUp = false;
        startInitialCommandTimer();
        // 起動を確かめる前に ready が出ていれば、ここで送る。
        if (observingLaunch && isFirstTerminal && readyPattern.test(buffer)) {
          clearInitialCommandTimer();
          sendInitialCommand('ready detected');
        }
        observingLaunch = false;
      },
      abort() {
        initialCommandAborted = true;
        clearInitialCommandTimer();
        promptWatcher = null;
      },
    });

    promptWatcher = (data) => {
      if (!agentLaunchWritten) {
        if (observingLaunch) buffer = (buffer + stripAnsiForPattern(data)).slice(-4096);
        return;
      }
      const stripped = stripAnsiForPattern(data);
      buffer = (buffer + stripped).slice(-4096);
      // 画面分割を吸収しつつ、累積バッファ内の古い引用文言は構造照合から外す。
      recentChunks = [...recentChunks, stripped].slice(-3);
      const recentOutput = recentChunks.join('').slice(-1024);

      const now = performance.now();

      // 信頼確認プロンプト → Enter で承認（全ターミナル共通）。ただし自動応答の窓
      // （ペイン作成から TRUST_WINDOW_MS 以内 かつ ready 検知から READY_GRACE_MS 以内）の
      // 内側で、信頼確認の文脈があり、まだ発火していない場合のみ。文脈判定は
      // isTrustPrompt（issue #373）、時間・回数の判定は trustGate（issue #371）へ委譲する。
      if (!work && trustGate.canAutoRespondToPrompt(buffer, now, recentOutput)) {
        trustGate.markTrustHandled();
        buffer = '';
        // 起動が進んでいるので、時間切れで諦めた後でも ready を待ち直す。
        initialCommandGaveUp = false;
        // 画面の復元中は Enter を送らず、時間切れで初期指示を送るタイマーも解除する。
        if (skipsAutoInput(ptyProcess, 'trust prompt Enter', (message) => console.log(`${LOG_PREFIX} ${message}`))) {
          clearInitialCommandTimer();
          stopWatchingIfDone(now);
          return;
        }
        console.log(`${LOG_PREFIX} trust prompt detected, sending Enter (terminal ${id})`);
        if (ptys.has(id) && isWatchedLaunchCurrent()) {
          ptyProcess.write('\r');
        }
        // 信頼承認後はタイムアウトをリセット（initialCommand 待ち継続）。
        // ここも engine が 'claude' のときだけ盲打ちフォールバックを再設定する（issue #367）。
        // claude 以外は対応7と同じ理由で「送信はしない・警告だけ出す」タイマーを設定する。
        if (isFirstTerminal && config.initialCommand && canStartInitialCommand()) {
          clearTimeout(promptWatcherTimeoutId);
          promptWatcherTimeoutId = null;
          if (watchedEngine === 'claude' && !isRestartWatch) {
            promptWatcherTimeoutId = setTimeout(() => {
              if (canStartInitialCommand()) {
                console.warn(`${LOG_PREFIX} Claude ready prompt not detected after trust confirmation, sending initialCommand as fallback`);
                sendInitialCommand('timeout fallback after trust');
              }
              stopWatchingIfDone();
            }, WATCH_TIMEOUT_MS);
          } else {
            promptWatcherTimeoutId = setTimeout(() => {
              if (canStartInitialCommand()) {
                console.warn(`${LOG_PREFIX} ready prompt not detected after trust confirmation for engine '${watchedEngine}'; initialCommand was not sent (blind fallback is disabled for non-claude engines and restarts)`);
                initialCommandGaveUp = true;
              }
              stopWatchingIfDone();
            }, WATCH_TIMEOUT_MS);
          }
        }
        stopWatchingIfDone(now);
        return;
      }

      // AI エンジンの起動完了検知（READY_PATTERN）は全ペインで行う（issue #371）。
      // 信頼確認は起動完了の直前後に出るため、ready を検知したら trustGate 側で
      // READY_GRACE_MS の猶予後に自動 Enter 送信を無効化する。ただし initialCommand の
      // 送信は従来どおり最初のペインのみに限定したまま（ここを崩すと別の回帰になる）。
      // 同一チャンクで READY_PATTERN.test(buffer) を2回評価しないよう、結果を変数へ
      // まとめて使い回す（安藤の指摘・LOW）。
      const ready = readyPattern.test(buffer);
      if (ready) {
        trustGate.markReadyDetected(now);
      }

      // initialCommand 送信（最初のターミナルのみ）
      if (ready && isFirstTerminal && canStartInitialCommand()) {
        // 時間切れの後に届いた ready では、送り終えるか見送るまで監視を保つ。
        initialCommandGaveUp = false;
        clearTimeout(promptWatcherTimeoutId);
        promptWatcherTimeoutId = null;
        sendInitialCommand('ready detected');
      }

      stopWatchingIfDone(now);
    };
    const watchPromptOutput = promptWatcher;

    // restartAgentInTerminal が同じ pty へ来た場合、この監視をまだ武装したまま放置すると、
    // 作成時の watcher と再起動側の responder（utils/trustPromptWatcher.js）が同じ信頼確認
    // プロンプトへ二重に Enter を送りうる（安藤の指摘・MEDIUM-E）。restartAgentInTerminal が
    // 自分の監視を取り付ける直前にこの関数を呼び、作成時の監視の「信頼確認への自動 Enter」
    // だけを無効化できるようにしておく。
    //
    // promptWatcher = null で監視全体を落とすと、信頼確認の自動応答だけでなく ready 検知と
    // それに連動する initialCommand の送信経路まで一緒に止まってしまう（安藤の指摘・LOW-1）。
    // 「最初のペイン」かつ「initialCommand 設定あり」かつ「ペイン作成から短時間で再起動」の
    // 場合、initialCommand が ready 検知経由の送信から WATCH_TIMEOUT_MS 後の盲打ちフォール
    // バックへ降格してしまう（promptWatcherTimeoutId 自体は生き残るため送信は起きるが、
    // 早く送れるはずの経路を失う）。trustGate.markTrustHandled() は自動 Enter 送信だけを
    // 封じ、ready 検知・initialCommand 送信・監視終了判定（shouldStopWatching）はそのまま
    // 生かす。
    paneCreationTrustWatchers.set(id, () => { trustGate.markTrustHandled(); });
  }

  let setupInput = null;
  const initialLaunchToken = registerTerminalProcess(id, ptyProcess, shell, { hasAgent: !noClaude, generation: 1, getPromptWatcher: () => promptWatcher, stopPromptWatcher: () => {
    if (promptWatcherTimeoutId) clearTimeout(promptWatcherTimeoutId);
    promptWatcherTimeoutId = null;
  }, shellStartup: { onInput(data) { shellStartup?.onInput(data); setupInput?.onInput(data); } } });
  if (setupShellLaunch) {
    setupShellInputUsed = true;
    setupInput = createSetupShellInput(SETUP_SHELL.command, (data) => {
      if (ptys.get(id) === ptyProcess) ptyProcess.write(data);
    });
    const outputSubscription = ptyProcess.onData((data) => setupInput.onData(data));
    ptyProcess.onExit(() => { setupInput.dispose(); outputSubscription.dispose(); });
  }
  if (work) {
    work.bind({ pane: id, holder: ptyProcess.paneId || null, holderPid: ptyProcess.pid, holderStart: processStartTime(ptyProcess.pid) });
    workPaneMarks.set(id, { entry: work.entry, pty: ptyProcess });
    // 状態の最初の報告より前に登録して、直後の終了も拾う。
    residentPaneWatch.registerWork(work.source.residentId, id, work.entry.key, true);
  }
  if (!noClaude && resolvedEngine === 'claude' && !backgroundWork.has(id)) backgroundWork.begin(id, 1);
  bindHolderBackgroundWork(id, ptyProcess, agentGenerations.get(id));

  // 起動後に自動で AI エンジンを実行（素のターミナルモード時はスキップ）。
  // 起動コマンドは PTY を作る前に組み立て済み（launchCommand。issue #428）。
  // resolvedEngine が 'claude'（省略時含む）なら従来どおり options.model が指定されて
  // いれば --model を付けて起動する（issue #310）。HTTP 受け口でも検証済みだが、
  // ここでも buildEngineAwareLaunchCommand（内部で buildClaudeLaunchCommand）が
  // 再検証する。未指定・不正値では素の `claude` になり、従来と完全に同一の文字列を
  // 書き込む＝既存の呼び出し元は非影響（issue #367）。
  //
  // Codex でも専用の許可リストで再検証し、正常値だけを --model として渡す。
  let guideLaunchReady = null;
  let guideLaunchSucceeded = () => {};
  let discardFailedLaunch = discardLaunchHome;
  if (guideLaunch) {
    guideLaunchReady = new Promise((resolve, reject) => {
      guideLaunchSucceeded = resolve;
      discardFailedLaunch = () => {
        try { ptyProcess.kill(); } catch (_) {}
        reject(new Error('Guide launch failed.'));
      };
    });
  }
  if (launchCommand !== null) {
    if (ptyProcess.isTmuxPane && (resolvedEngine === 'claude' || resolvedEngine === 'codex')) {
      launchCommand = `env -u TMUX -u TMUX_PANE ${launchCommand}`;
    }
    // 起動試行（issue #657）: ペインを結び付け、書く直前に意図を記録し、書いた後に launchWritten を記録する。
    // 起動直後の終了では起動し直さない（初期指示が二重に渡るため）。書く前に止まったら rejected にする。
    let launchAttemptHooks = {};
    if (launchAttempt) {
      const { ledger, claim } = launchAttempt;
      ledger.bindPane(claim, { termId: id, paneGeneration: agentGenerations.get(id), codexHome: launchAttemptCodexHome });
      const discardBeforeLaunch = discardFailedLaunch;
      discardFailedLaunch = () => {
        ledger.markNotLaunched(claim.attemptId, 'LAUNCH_CANCELLED', claim);
        return discardBeforeLaunch();
      };
      launchAttemptHooks = {
        beforeLaunchWrite: () => ledger.noteLaunchIntent(claim),
        onLaunchWriteFailed: () => ledger.markLaunchWriteFailed(claim),
        onEarlyExit: () => ledger.markEarlyExit(claim),
        onWriteSuccess: () => ledger.markLaunchWritten(claim),
        onShellNotReady: () => {
          // 回収の LAUNCH_CANCELLED より先に、時間切れとして記録する。
          ledger.markNotLaunched(claim.attemptId, 'SHELL_NOT_READY', claim);
        },
      };
    }
    // 待っている間に PTY が消えた・書き込みが例外になった場合は、使われない専用 CODEX_HOME を回収する。
    scheduleLaunchCommand({
      ptys,
      id,
      ptyProcess,
      command: launchCommand,
      prepareCommand: (command, { relaunch, canWrite }) => agentLifecycles.prepare(id, 1, initialLaunchToken, ptyProcess.pid, command, shell, { write: (data) => ptyProcess.write(data, { launch: true }), checkShell: relaunch, canWrite }),
      activateCommand: () => agentLifecycles.activate(id, 1, initialLaunchToken),
      isLaunchCurrent: () => agentLifecycles.isCurrent(id, 1, initialLaunchToken),
      discard: () => {
        discardFailedLaunch();
        if (work) { residentPaneWatch.failWork(work.source.residentId, id); work.entry.phase = 'failed'; residentWorkPanes.persist(); residentWorkPanes.reconcile(); }
      },
      delayMs: 200,
      shellReady,
      onWriteSuccess: guideLaunchSucceeded,
      // Codex だけ、起動直後に終了したら 1 回だけ起動し直し、起動直後の通知入力を抑える（issue #621）。
      onEarlyExit: work ? () => { residentPaneWatch.failWork(work.source.residentId, id); work.entry.phase = 'failed'; residentWorkPanes.persist(); residentWorkPanes.reconcile(); } : null,
      waitForEarlyExit: work || resolvedEngine === 'codex'
        ? () => agentLifecycles.waitForEarlyExit(id, 1, initialLaunchToken, CODEX_EARLY_EXIT_WINDOW_MS)
        : null,
      onLaunchWritten: () => {
        if (resolvedEngine === 'codex') launchInputQuiet.begin(id);
      },
      beginLaunchRun: () => {
        // 合図に未対応のシェルでは入力を押さえず、送信もキー入力もそのまま通す。
        const run = paneLaunchRuns.begin(ptyProcess, paneLaunchGates.get(id), {
          reserve: supportsPromptHook(shell),
          onCancelled: () => notifyLaunchCancelled(id, ptyProcess, { engine: resolvedEngine }),
        });
        // 初期指示と信頼確認への Enter は、この起動が終了していない間だけ書く。
        const isLaunchCurrent = () => agentLifecycles.isCurrent(id, 1, initialLaunchToken) && !agentLifecycles.hasCompleted(id, 1, initialLaunchToken);
        return { ...run, launched: () => run.launched(resolvedEngine, isLaunchCurrent) };
      },
      getUserInputRevision: () => userInputRevisions.get(id),
      waitForReplay: () => whenPaneReplayed(id, ptyProcess),
      waitForSends: () => externalSends.whenDone(id),
      log: (message) => console.error(`${LOG_PREFIX} ${message}`),
      // 起動試行のときだけ上書きする（ガイド用ペインとは同時に使わない）。
      ...launchAttemptHooks,
    });
  }

  // engine（resolvedEngine）も返す（issue #394）。renderer 側がこのペインの
  // terminals[paneId].engine として保持し、追加・分割時に操作元ペインの engine を
  // 新ペインへ引き継ぐための唯一の情報源にする。noClaude が true でも値は返す
  // （AI を起動しなかったペインでも「この engine 指定で作られた」という事実は残るため。
  // 素のシェルのまま分割された場合に inherit すべき値が無くなるのを避ける）。
  const result = { id, cwd: resolvedCwd, engine: resolvedEngine, ...(work ? { workTitle: work.entry.title, workKey: work.entry.key } : {}) };
  return guideLaunchReady ? guideLaunchReady.then(() => result) : result;
}

// 専用経路は引数を受け取らず、登録済みの値だけを使う。
ipcMain.handle('help:check', () => {
  if (!HELP_FEATURE) throw new Error('Help is unavailable.');
  return checkHelpStatus();
});
ipcMain.handle('help:document', async () => {
  if (!HELP_FEATURE || !isHelpDocument(HELP_FEATURE.documentPath)) throw new Error('Help document is unavailable.');
  if (!await internalBrowser?.openHelp()) throw new Error('Help document is unavailable.');
  return true;
});
const openGuideTerminal = createGuideOpener({
  enabled: !!HELP_FEATURE,
  check: checkHelpStatus,
  create: (engine) => holderConnection.whenReady(() => createTerminalPane(null, {}, { token: GUIDE_LAUNCH, engine })),
  isAlive: (id) => ptys.has(id),
});
ipcMain.handle('help:open-guide', () => openGuideTerminal());

// 常駐エージェントの起動で、シェルに残った書きかけを Ctrl+C で消してから、次を書くまで待つ時間。
// SIGINT を受けた端末は入力の待ち行列を捨てるため、続けて書くと起動コマンドが欠ける。
const RESIDENT_CLEAR_INPUT_DELAY_MS = 200;

// 常駐の起動し直しの固定で、下の欄へ預けた入力があることを画面へ知らせる。
function notifyResidentHeldInput(id) {
  try { if (win && !win.isDestroyed()) win.webContents.send('resident-agents:handoff-input-held', id); } catch (error) { console.warn('Resident held input:', error.message); }
}

// renderer から届く端末自身の制御応答では監視を維持し、実際の利用者入力で止める。
function disarmTrustAutomationForUserInput(id, data) {
  if (!containsUserTerminalInput(data)) return;
  const disarmPaneCreationWatcher = paneCreationTrustWatchers.get(id);
  if (disarmPaneCreationWatcher) disarmPaneCreationWatcher();
  const restartTrustResponder = restartTrustResponders.get(id);
  if (restartTrustResponder) restartTrustResponder.markInputSent();
}

ipcMain.on('terminal:input', (event, id, data, kind) => {
  if (!isInternalBrowserSender(event)) return; // 送信元の確認を、隣の処理と揃える。
  const p = ptys.get(id);
  if (p) {
    // 常駐エージェントの起動し直し（#840）: シェルへ届けないように、信頼確認の自動 Enter の解除より前に行き先を決める（預かるだけの入力では解除しない）。
    const restart = residentRuntime?.handoff.restartInput(id, data, { paste: kind === 'paste' });
    if (restart) {
      if (restart.route === 'dock') notifyResidentHeldInput(id);
      if (restart.route === 'pass' && !launchInputQuiet.shouldDrop(id, restart.data)) {
        paneLaunchRuns.noteInput(p, restart.data);
        p.write(restart.data);
        if (isTerminalQueryReplyOnly(restart.data) || isTerminalFocusNotificationOnly(restart.data)) silentWriteRefresher.noteWrite(id);
      }
      return;
    }
    // 端末の自動応答・通知では監視を維持し、実際の入力後だけ過去の表示を根拠とする
    // 信頼関連の自動 Enter を止める。
    disarmTrustAutomationForUserInput(id, data);
    userInputRevisions.note(id, data);
    // 常駐エージェントの引き継ぎ（#731）: 段階 1/2 は入力を取りやめのきっかけとして覚えるだけで止めず、段階 2/2 は利用者の入力を入口で止める（端末の自動応答は通す）。
    if (residentRuntime) {
      const paste = kind === 'paste';
      // 固定中は、画面が貼り付けと識別した入力は形にかかわらず端末へ書かない。そのほかは、決まった形の端末の返事と通知だけを通す。
      const held = residentRuntime.handoff.isHolding(id) && (paste || typeof data !== 'string' || !splitTerminalReports(data));
      if (containsUserTerminalInput(data) || (held && paste)) residentRuntime.handoff.noteUserInput(id, data, { paste: held && paste });
      if (held) {
        // 捨てずに、定義にひも付けて預かり、ペインの下部の欄へ渡す（打った文字・貼り付け・ファイルのドロップが黙って消えないように）。画面が無くても残る。
        // 要点の依頼・相談ルームの配達の間の打鍵も、端末へは戻さず、書く欄へ回す。
        const destination = residentRuntime.handoff.holdInput(id, data, { paste });
        if (destination === 'dock') notifyResidentHeldInput(id);
        return;
      }
    }
    // Codex の起動直後は、端末が自発的に返すフォーカス・マウス通知を流さない（issue #621）。
    if (launchInputQuiet.shouldDrop(id, data)) return;
    // 起動の準備中の入力はそのまま通し、その起動回は起動コマンドを書かない（issue #843）。
    paneLaunchRuns.noteInput(p, data);
    p.write(data);
    // フォーカス通知だけでも画面出力が無ければ識別値が stale のままになる。
    // 通常入力後の出力待ち中は予約できない。マウス通知や通常の入力は予約しない。
    if (isTerminalQueryReplyOnly(data) || isTerminalFocusNotificationOnly(data)) silentWriteRefresher.noteWrite(id);
  }
});

// 画面側はシェルの種類を持たず、この PTY を起動したシェルの情報で引用を決める。
ipcMain.handle('terminal:format-dropped-paths', (_event, id, paths) => (
  buildFileDropText(paths, ptyShellExecutables.get(id))
));

// 準備完了のあとに今の画面から届いたペインごとの行列数。復元の取得を待つ間の大きさの変化を拾うために覚える（issue #691）。
// 準備完了の処理の入口とウィンドウの closed で消し、前の画面の大きさは使わない。
const reportedPaneSizes = new Map();
ipcMain.on('terminal:resize', (event, id, cols, rows) => {
  const p = ptys.get(id);
  if (p) {
    // 閉じた画面など、今のウィンドウ以外から届いた大きさは復元に使わない。
    if (event.sender === win?.webContents) reportedPaneSizes.set(id, { cols, rows });
    // 折り返し位置が変わるため、以前の画面識別値では Enter を許可しない。
    conditionalTerminalInput.markChanged(id);
    silentWriteRefresher.noteWrite(id);
    try { p.resize(Math.max(2, cols), Math.max(2, rows)); } catch (e) {}
  }
});

ipcMain.on('terminal:kill', (event, id) => {
  if (!isInternalBrowserSender(event)) return; // ペインを閉じる要求の送信元を確かめる。
  if (isProtectedResidentPane(id)) { rememberRefusedPaneClose(String(id)); return; }
  killPane(id);
});
// 画面は閉じたのに、本体が常駐の保護で終了を断ったペイン（番号 → 閉じた時点の並びの記録）。画面に正しく戻ったと分かるまで残す。
const refusedPaneCloses = new Map();
// 並びの記録は、画面が保存したもの（termId）と、起動時の復元で作ったもの（id）がある。
function savedPaneOf(id) {
  return lastPaneLayout?.panes?.find(pane => String(pane.termId ?? pane.id) === id);
}
function rememberRefusedPaneClose(id) {
  // 作成の途中の常駐ペインは、作成の失敗の片付けを本体が行うため、戻さない。
  if (!ptys.has(id) || provisionalResidentPanes.has(id)) return;
  refusedPaneCloses.set(id, savedPaneOf(id) || { cwd: os.homedir() });
  restoreRefusedPanes();
}
// 画面に無い（または保護中なのに閉じられる状態で出ている）ペインを戻させる。準備前・変換中などで戻せなくても、定期報告を見て知らせ直す。
// 置き場（常駐か、閉じられない通常の並びか）は、画面がサイドバーのカードを見て決める。
function restoreRefusedPanes(screenStates) {
  if (!refusedPaneCloses.size) return;
  const shown = new Map(Object.values(screenStates || {}).map(state => [String(state?.termId), state]));
  const panes = [];
  for (const [id, saved] of refusedPaneCloses) {
    // 定義が無くなって引き渡すペインは、引き渡しが画面に端末を作る。
    if (!ptys.has(id) || residentPaneHandover.has(id)) { refusedPaneCloses.delete(id); continue; }
    const residentProtected = isProtectedResidentPane(id);
    const screen = shown.get(id);
    if (screen && (!residentProtected || screen.resident === true || screen.residentCloseHeld === true)) { refusedPaneCloses.delete(id); continue; }
    panes.push({ ...saved, ...acceptedWaitingByTermId.get(id), id, residentProtected });
  }
  if (!panes.length || !win || win.isDestroyed()) return;
  try { win.webContents.send('resident-agents:close-refused', panes); } catch (error) { console.warn('Refused close notice:', error.message); }
}
// ペインのプロセスを終了して管理から外す（保護の判定は呼び出し側が行う）。画面へは PTY の終了通知で伝わる。
function killPane(id) {
  const p = ptys.get(id);
  if (p) {
    ptys.delete(id);
    residentPaneWatch.observe();
    residentWorkPanes.reconcile();
    provisionalResidentPanes.release(id);
    forgetPaneComposition(id);
    agentGenerations.delete(id);
    conditionalTerminalInput.delete(id);
    silentWriteRefresher.delete(id);
    reportedScreenSnapshots.delete(id);
    restartAgentOperations.delete(id);
    reportedPaneSizes.delete(id);
    launchInputQuiet.delete(id); userInputRevisions.delete(id); acceptedWaitingByTermId.delete(id);
    // ptyProcess.onExit 側でも同じ後始末をするが、ここで管理している Map と食い違わない
    // よう、削除する Map を揃えておく（安藤の指摘・LOW-F）。
    const restartTrustResponder = restartTrustResponders.get(id);
    if (restartTrustResponder) restartTrustResponder.dispose();
    restartTrustResponders.delete(id);
    paneCreationTrustWatchers.delete(id);
    paneLaunchGates.delete(id);
    // ペインを閉じた直後にアプリを終了しても、この pty の終了が誰にも待たれないまま
    // #409 と同じ競合になることがあった（安藤の指摘・MEDIUM-1）。kill() は
    // terminatePtyAndWait 内で送るので、ここでは exitingPtys に登録して
    // cleanupPtys() が拾えるようにするだけでよい（終了通知が届く・待ちきれず諦める
    // のいずれでも reject はしないため、ここでの catch は不要）。
    const exitPromise = terminatePtyAndWait(p).finally(() => {
      exitingPtys.delete(id);
    });
    exitingPtys.set(id, exitPromise);
  }
}

// renderer が新規ペインを作成し終えたら HTTP レスポンスを返す
ipcMain.on('terminal:new-pane-created', (event, payload = {}) => {
  const { requestId, ...result } = payload;
  if (!requestId) return;
  const resolve = pendingNewPaneCallbacks.get(requestId);
  if (!resolve) return;
  pendingNewPaneCallbacks.delete(requestId);
  resolve(result);
});

ipcMain.on('terminal:close-pane-done', (event, payload = {}) => {
  const { requestId, ...result } = payload;
  if (!requestId) return;
  const resolve = pendingClosePaneCallbacks.get(requestId);
  if (!resolve) return;
  pendingClosePaneCallbacks.delete(requestId);
  resolve(result);
});

// 作成に失敗した常駐ペインの片付け。保持役のペインは消えたことを確かめ、確かめられなければ通常のペインとして画面に出す（見えないまま残さない）。
async function discardResidentPane(id) {
  if (!residentPaneStop.tracks(id)) { killPane(id); return; }
  try { await residentPaneStop.stop(id); }
  catch (error) {
    console.warn('Resident pane cleanup:', error.message);
    if (!error.residentStopAborted) await residentPaneHandover.handOver([id], 'cleanup');
  }
}

// 一覧（ptys）から外れた保持役のペインを、同じペインのまま登録し直す。
// 常駐のトークンを消してから登録する。消せなければ例外にして、呼び出し側が次の周期でやり直す。
async function reattachHeldPane(id, held) {
  const holder = tmuxHolder;
  if (!holder?.active) throw new Error('tmux holder is not connected');
  const options = { signal: residentPaneStop.signal };
  const unchanged = holderConnection.mark();
  // 待つ間に起きた接続の変化・アプリの終了・同じペインの登録や停止を確かめる。登録済みなら true。
  const settled = () => {
    options.signal.throwIfAborted();
    if (!unchanged()) throw new Error('tmux holder connection has changed');
    if (ptys.has(id)) return true;
    if (!residentPaneStop.tracks(id)) throw new Error('held pane has ended');
    if ([...ptys.values()].some(pane => pane.isTmuxPane && pane.paneId === held.paneId && pane.pid === held.pid)) throw new Error('held pane is already registered');
    return false;
  };
  const listing = await holder.listPanesConfirmed(options);
  if (settled()) return;
  const server = held.server;
  if (server && (server.pid !== listing.server.pid || server.startTime !== listing.server.startTime)) throw new Error('tmux holder server has changed');
  const identity = listing.panes.find(pane => pane.paneId === held.paneId && pane.pid === held.pid);
  if (!identity) throw new Error('held pane is not listed');
  if (!verifyHolder({ stage: 'restore', tmuxPath: HOLDER_TMUX, socket: holder.socket, paneId: identity.paneId })) throw new Error('tmux holder verification failed');
  // 待つ間に終了の通知が届いていれば、登録しない（登録したあとには通知が来ない）。
  const closed = () => holder.closedWindows.has(identity.windowId);
  if (closed()) throw new Error('held pane has ended');
  if (identity.residentToken) {
    recordDeferredPane({ residentToken: identity.residentToken, holder, paneId: identity.paneId, pid: identity.pid });
    await holder.run(['set-option', '-w', '-u', '-t', identity.windowId, '@vk_resident_token'], options);
    if (settled()) return;
    if (closed()) throw new Error('held pane has ended');
  }
  const pane = holder.attachPane({ ...identity, residentToken: null });
  const agent = resolveHolderPaneAgent(identity);
  registerTerminalProcess(id, pane, process.env.SHELL || '/bin/sh', { hasAgent: agent.hasAgent, generation: agent.hasAgent ? agent.generation : 1 });
}
// 引き渡し待ちのペインは、トークンを消す前に場所を控える。
function recordDeferredPane(pane) {
  if (pane.residentToken) residentPaneStop.locateDeferred(pane.residentToken, { server: pane.holder?.server, paneId: pane.paneId, pid: pane.pid });
}
// 起動票の持ち主のトークン（引き渡し待ちでは、控えた場所も）に合うペインが、一覧（ptys）に無くても tmux に残っていないかを確かめる。
// 残っていれば控えて番号を返す。消えたと確かめられれば null。確かめられなければ例外。
async function locateResidentPane(entry) {
  const { token, server } = entry;
  const options = { signal: residentPaneStop.signal };
  const unreachable = () => residentError('holder-unreachable', 'The tmux server of the resident pane is not reachable');
  const state = await holderConnection.probe(options);
  if (state === 'unconfirmed') throw unreachable();
  // このあとの照会の間に接続が変われば、結果を使わない。
  const unchanged = holderConnection.mark();
  let responder = null;
  if (state === 'connected') {
    const holder = tmuxHolder;
    const listing = await holder.listPanesConfirmed(options);
    if (!unchanged()) throw unreachable();
    responder = listing.server;
    const identity = listing.panes.find(pane => isDeferredPane(entry, { token: pane.residentToken, server: responder, paneId: pane.paneId, pid: pane.pid }));
    if (identity) {
      residentPaneStop.locateDeferred(token, { server: responder, paneId: identity.paneId, pid: identity.pid });
      const found = residentPaneStop.pending().find(([, owner]) => owner === token)?.[0]
        || (/^\d+$/.test(identity.termId) && !ptys.has(identity.termId) ? identity.termId : String(nextId));
      nextId = Math.max(nextId, Number(found) + 1);
      const held = residentPaneStop.get(found);
      if (held?.paneId !== identity.paneId || held.pid !== identity.pid) residentPaneStop.track(found, holder.attachPane(identity));
      return { termId: found };
    }
    // 接続しているサーバーのほかに、動いているかもしれないサーバーがあるうちは、無いとは判断しない。
    if (await holderConnection.others(responder, options) !== 'absent') throw unreachable();
  }
  // 記録したサーバーが応答元と違うときは、そのサーバーの終了を確かめる。
  if (server && !(responder?.pid === server.pid && responder.startTime === server.startTime)
    && !await serverProcessEnded(server, options)) throw unreachable();
  if (!unchanged()) throw unreachable();
  return null;
}
// 画面が通常のペインとして登録した。ここで引き渡しを終える。
ipcMain.on('resident-agents:demoted-ack', (event, termId) => {
  if (isInternalBrowserSender(event)) residentPaneHandover.acknowledge(termId);
});
// 画面に端末の無いペインを通常のペインとして作るための値。常駐として保護しているペインには返さない。
ipcMain.handle('resident-agents:demoted-pane', (event, termId) => {
  const id = String(termId);
  if (!isInternalBrowserSender(event) || !ptys.has(id) || isProtectedResidentPane(id)) return null;
  // API が受け付けたロックは、作る端末にも渡す。
  const accepted = acceptedWaitingByTermId.get(id);
  return { id, cwd: savedPaneOf(id)?.cwd || os.homedir(), ...(accepted && Object.hasOwn(accepted, 'lock') ? { lock: accepted.lock } : {}) };
});
// 上で作った端末の準備ができた。覚えている画面を流す手順は、起動時の復元と同じ。
ipcMain.on('terminal:adopt-ready', (event, ready) => {
  const pane = ptys.get(String(ready?.id));
  if (!isInternalBrowserSender(event) || !pane) return;
  if (pane.isTmuxPane) { pane.beginReplay(); pane.pendingReplay = pane.replay; }
  else outputReplay.hold(String(ready.id));
  ipcMain.emit('terminal:restore-ready', event, [ready]);
});

/**
 * 指定された cwd で追加ペインを 1 枚作成する。
 * 内部的には renderer の splitPane を呼び出すのと同じ経路（pendingNewPaneCallbacks）を使う。
 * options.noClaude が true の場合、新ペインで claude を自動起動しない。
 */
function createAdditionalPane(cwd, options = {}) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) {
      resolve({ error: 'window not available' });
      return;
    }
    const requestId = String(nextNewPaneRequestId++);
    // 常駐ペインは、main が PTY を登録する時点から保護の対象にする（この要求の番号に対応づける）。終わったとき、結果に応じて印の扱いを決める。
    const resident = options.resident === true;
    if (options.work) workPaneRequests.set(requestId, options.work);
    if (resident) provisionalResidentPanes.issue(requestId);
    // 作成の結果を確かめる。失敗・時間切れ・対応づけた番号との不一致では、対応づけた PTY を終了して印を外し、失敗として返す（画面は終了通知で片付ける）。
    const finish = (result) => {
      workPaneRequests.delete(requestId);
      if (options.work && (result?.error || typeof result?.termId !== 'string' || result.termId !== options.work.entry.pane)) {
        const pane = options.work.entry.pane;
        if (pane) {
          try { residentPaneWatch.unregister(options.work.source.residentId, pane); }
          catch (error) { console.warn('Work pane watch cleanup:', error.message); }
          try { killPane(pane); }
          catch (error) { console.warn('Work pane cleanup:', error.message); }
        }
        return { error: result?.error || 'work pane creation failed' };
      }
      if (!resident) return result;
      const mapped = provisionalResidentPanes.termIdFor(requestId);
      if (result?.error || !mapped || typeof result?.termId !== 'string' || result.termId !== mapped) {
        const failedTermId = provisionalResidentPanes.fail(requestId);
        const failure = { error: result?.error || 'resident pane creation failed' };
        if (!failedTermId) return failure;
        return discardResidentPane(failedTermId).catch(error => console.warn('Resident pane cleanup:', error.message)).then(() => failure);
      }
      provisionalResidentPanes.succeed(requestId);
      return { termId: mapped };
    };
    const timeoutId = setTimeout(() => {
      if (pendingNewPaneCallbacks.has(requestId)) {
        pendingNewPaneCallbacks.delete(requestId);
        resolve(finish({ error: 'timeout waiting for new pane' }));
      }
    }, 15000);
    pendingNewPaneCallbacks.set(requestId, (result) => {
      clearTimeout(timeoutId);
      resolve(finish(result));
    });
    const payload = { requestId, cwd, ...(options.work ? { workRequestId: requestId } : {}) };
    if (typeof options.noClaude === 'boolean') payload.noClaude = options.noClaude;
    // 常駐ペインは作成の瞬間からグリッドへ出さないよう、画面へ最初から伝える。
    if (options.resident === true) payload.resident = true;
    try {
      win.webContents.send('terminal:request-new-pane', payload);
    } catch (_error) {
      clearTimeout(timeoutId);
      pendingNewPaneCallbacks.delete(requestId);
      resolve(finish({ error: 'failed to request new pane' }));
    }
  });
}

// 常駐処理は最初のペインと保持役の復元が終わってから動かす。
let residentRuntime = null;
let residentAdapter = null;
let residentTimer = null;
// 閉鎖・保護解除の拒否などの対象。アダプターの所有、または常駐ペインの判定（保持役の一覧で受け取ったトークンと起動票の名前）をその場で計算する。
// definitionIds を渡すと、定義を読み直さずに、その一覧で判定する。
function isProtectedResidentPane(termId, definitionIds) {
  const id = String(termId);
  if (residentAdapter?.owns(id) === true || provisionalResidentPanes.has(id)) return true;
  const pane = ptys.get(id);
  // トークンの無いペインは、起動票も定義も読まずに通常ペイン。
  return !!pane?.residentToken && require('./utils/residentAgentAdapter').isResidentPane(DATA_DIR, pane, definitionIds === undefined ? currentResidentDefinitionIds() : definitionIds);
}
// 起動票の名前の鍵と突き合わせる ID（今の定義と、未確定の手放しの候補）。定義を読めないとき・回復待ちで一覧を受け付けていない間は null（起動票の名前だけで決める）。
function currentResidentDefinitionIds() {
  const state = residentAgents.read();
  return state.error || residentReconcile.recoveryPending ? null : withUnconfirmedHandOffs(state.agents.map(agent => agent.id));
}
function withUnconfirmedHandOffs(ids) {
  return [...ids, ...(residentRuntime?.unconfirmedHandOffIds() || [])];
}
// ランタイムの通知を画面へ流す。定義の削除が済んだ（ペインの終了・手放しを含む）通知のあとで、手放して残ったペインを知らせる。
function notifyResidentState(state) {
  const { demoted, ...shown } = state;
  if (state.stopped || state.deleted) residentPaneWatch.stop(state.id);
  residentAdapter.notify({ ...shown, watchingPanes: residentPaneWatch.panes(state.id) });
  residentPaneWatch.pump();
  if (state.deleted) void residentPaneHandover.handOver(demoted);
  if (state.termId) announceAdoptedResidentPanes([state.termId]);
}
// 常駐として引き継いだペインを画面へ知らせ、通常の並びから外してカードから開けるようにする。
// 状態にペイン番号が載るものだけを送る。隠すかは、画面がサイドバーのカードを確かめて決める。
// 画面が反映できなくても、定期報告に常駐でないと載る間は、そのたびに知らせ直す。
function announceAdoptedResidentPanes(termIds) {
  if (!residentAdapter || !residentRuntime || !win || win.isDestroyed()) return;
  const owned = termIds.map(String).filter(id => residentAdapter.owns(id) && !residentPaneHandover.has(id));
  if (!owned.length) return;
  const openable = new Set(residentRuntime.states().map(state => String(state.termId)));
  const adopted = owned.filter(id => openable.has(id));
  if (!adopted.length) return;
  try { win.webContents.send('resident-agents:adopted', adopted); } catch (error) { console.warn('Resident adoption notice:', error.message); }
}
// 手放したペイン（常駐のトークンを消したもの）を通常のペインとして画面へ知らせる。画面は常駐の印を外して並べる。
// 常駐の保護は印だけで持ち、API・利用者が付けたロック（lock）には触れない。通知を受けられなくても、トークンが無いので、作り直し・起動し直しでも通常ペインとして出る。
function announceDemotedResidentPanes(termIds, cause) {
  if (!Array.isArray(termIds) || !termIds.length) return;
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send('resident-agents:demoted', termIds, ...(cause ? [cause] : [])); } catch (error) { console.warn('Resident demotion notice:', error.message); }
}
// 定義を正しく読めた状態で、トークンを持つのに、所有も作成の途中でもなく、起動票の鍵がどの定義にも一致しない（または起動票が無い）ペインを手放す。
// ペインは終了しない。定義か起動票のフォルダを読めないときは何もしない。
// definitionIds は確かめた定義の ID の一覧（読めないときは null）。未確定の手放しの候補は手放さない。
function releaseUnownedResidentPanes(definitionIds) {
  if (!definitionIds) return;
  const ids = withUnconfirmedHandOffs(definitionIds);
  const termIds = [...ptys].filter(([id, pane]) => pane?.residentToken && !isProtectedResidentPane(id, ids)).map(([id]) => id);
  const { handOffPanes, isResidentPane } = require('./utils/residentAgentAdapter');
  if (termIds.length) void residentPaneHandover.handOver(residentAdapter ? residentAdapter.handOff(termIds) : handOffPanes(id => ptys.get(id), termIds, undefined, undefined, recordDeferredPane));
  // 前のアプリから引き継いだ控えのうち、どの定義のものでもないもの。ペインと配下の確認を続ける。
  const orphans = residentPaneStop.pending().filter(([id, token]) => !termIds.includes(id) && !residentPaneHandover.has(id)
    && !isProtectedResidentPane(id, ids) && !isResidentPane(DATA_DIR, { residentToken: token }, ids)).map(([id]) => id);
  void residentPaneHandover.handOver(orphans);
}
// 常駐なら、印・ロック・エージェントありを一緒に付ける（復元時もウィンドウの再作成時も同じ判定）。
function residentMarks(termId) {
  return isProtectedResidentPane(termId) ? { hasAgent: true, resident: true } : {};
}
// 常駐エージェントの会話の引き継ぎ（#731）の、外との境界。判断と段階の進行は utils/residentHandoffSteps.js が持ち、ここでは読み書きと入力の実行だけを渡す。
function createResidentHandoffDeps() {
  const { createHandoffFiles } = require('./utils/residentHandoffFiles');
  const { normalizeThresholdPercent } = require('./utils/residentHandoffPolicy');
  const handoffFiles = createHandoffFiles(DATA_DIR);
  const deliverPaneText = require('./utils/paneTextDelivery').createPaneTextDelivery({
    getPty: id => ptys.get(id), requestScreen: requestPaneScreen, getGeneration: id => agentGenerations.get(id),
    getWriteVersion: id => conditionalTerminalInput.getWriteVersion(id), guard: conditionalTerminalInput,
    getRenderGeneration,
  });
  return {
    threshold: () => normalizeThresholdPercent(liveConfig ? liveConfig.residentHandoffThresholdPercent : undefined),
    ...residentAdapter.handoffReaders,
    // 引き継ぎを始めてよいか。会話の記録の判定に加えて、保存先も、会話の記録と同じ条件で確かめられるときだけ。
    canStart: async record => (await residentAdapter.handoffReaders.canStart(record)) === true && handoffFiles.canUse(),
    saveSummary: (id, requestId, text) => handoffFiles.saveSummary(id, requestId, text),
    removeSummaries: (id, keep) => handoffFiles.removeSummaries(id, keep),
    sweepOrphans: ids => handoffFiles.sweepOrphans(ids),
    requestSummary: ({ record, requestId, snapshot, shouldContinue }) => {
      let file;
      try { file = handoffFiles.saveRequest(record.id, requestId); }
      catch (error) { console.warn('Resident summary request:', error.message); return 'not-sent'; }
      return deliverPaneText(record.termId, `次のファイルの依頼に従ってください: ${JSON.stringify(file)}`, snapshot, { shouldContinue });
    },
    removeRequest: (id, requestId) => handoffFiles.removeRequest(id, requestId),
    deliverText: ({ record, text, snapshot, shouldContinue, onSubmitted }) => deliverPaneText(record.termId, text, snapshot, { shouldContinue, onSubmitted }),
    // 変換（IME）の開始・終了。画面の取得より後に始まった変換も、旧 CLI を終了する直前に照合できるよう、開始の回数も数える。
    userInputRevision: id => userInputRevisions.get(String(id)),
    humanInput: {
      mark: id => imeStarts.get(String(id)) || 0,
      changedSince: (id, mark) => (imeStarts.get(String(id)) || 0) !== mark || imeComposing.has(String(id)),
    },
    pending: {
      list: id => handoffFiles.listPending(id),
      add: (id, text) => handoffFiles.addPending(id, text),
      remove: (id, itemId) => handoffFiles.removePending(id, itemId),
      setState: (id, itemId, state) => handoffFiles.setPendingState(id, itemId, state),
    },
  };
}
// 常駐エージェントの引き継ぎ（#731）が見る、端末の変換（IME）の状態。画面から専用の通知で受け取る。
const imeStarts = new Map();
const imeComposing = new Set();
// ペインを外すとき、そのペインの変換の記録（変換中の印と開始の回数）を消す。
function forgetPaneComposition(id) { imeComposing.delete(id); imeStarts.delete(id); }
// 画面（ウィンドウ・描画プロセス）が閉じる・読み込み直される・異常終了すると、変換の終了の通知は届かない。変換中の印を空にし、
// 待っている送信が控えた開始の回数とも食い違うようにして、古い画面の変換の状態で送信が通ったり、断られ続けたりしないようにする。
function resetCompositionState() {
  for (const id of imeComposing) imeStarts.set(id, (imeStarts.get(id) || 0) + 1);
  imeComposing.clear();
}
function startResidents() {
  if (process.platform === 'win32' || SETUP_SHELL || residentRuntime) return;
  if (globalPlainMode) { reconcileResidents({ cleanup: true, announce: true }); return; } // ランタイムが動かない起動も、同じ手放しの経路を通す。
  const { createResidentFiles } = require('./utils/residentAgentFiles');
  const files = createResidentFiles(DATA_DIR);
  residentAdapter = require('./utils/residentAgentAdapter').createResidentAdapter({
    dataDirectory: DATA_DIR, files, getPty: id => ptys.get(id), listPtys: () => [...ptys],
    paneAccess: residentPaneAccess,
    createPane: cwd => createAdditionalPane(cwd, { noClaude: true, resident: true }),
    locatePane: locateResidentPane,
    defer: (token, server) => residentPaneStop.defer(token, server),
    beforeClear: recordDeferredPane,
    pendingStop: token => residentPaneStop.pending().find(([, owner]) => owner === token)?.[0] || null,
    confirmStopped: (id, { beforeSignal, onSignal } = {}) => residentPaneStop.stopRecorded(id, residentChildStopper(id, beforeSignal, onSignal)),
    holdPane: id => residentPaneStop.track(id, ptys.get(id)),
    isPaneHeld: id => residentPaneStop.tracks(id),
    settleCreatedPane: termId => provisionalResidentPanes.release(termId),
    waitForReplay: id => whenPaneReplayed(id, ptys.get(id)),
    getStartupDir: () => normalizeLiveConfig(loadUserConfig()).newPaneStartupDir || os.homedir(),
    restart: async (termId, engine, command, isCurrent, configure, canRestart, afterStop, beforeTerminate, onSignal, { clearInput = false } = {}) => {
      let previous;
      while ((previous = restartAgentOperations.get(termId))) await previous;
      if (!isCurrent()) return false;
      if (!canRestart()) return 'deferred';
      const p = ptys.get(termId);
      if (!p) return false;
      const { slot, release } = claimPaneRestartSlot(termId);
      let staged;
      let launched = false;
      let stopped = false; // 旧 CLI を終了して、起動コマンドを書く段階へ進んだ。
      let exhausted = false; // 旧起動の失敗が上限に達し、起動コマンドを書かなかった。
      let launchAttempted = false; // 起動コマンドを書こうとした。以後は起動した可能性があるため、起動用の資材を残す。
      let guarded = false; // 終了の直前の確認で止めた理由: false=改訂が変わった（取り消し）、'deferred'=画面が変わっただけ（入力枠が空いたら起動し直す）
      try {
        staged = stagePaneBackgroundWork(termId, agentGenerations.get(termId) + 1, engine, { residentStatusline: true }, ptyShellExecutables.get(termId));
        configure(staged.options); // 起動票の候補を書くだけ。持ち主の切り替えは、旧 CLI の終了のあと（afterStop）。
        const result = await restartAgentInTerminal(p, { termId, engine }, { residentCommand: command },
          createPaneAgentLaunch(termId, p, {
            isCurrent,
            // 旧 CLI へ最初の終了シグナルを送る直前に、改訂と画面の識別値を同期で確かめる。通ったときだけ識別値を更新する（先に更新すると比較が必ず外れる）。
            beforeStop: ({ willSignal }) => {
              if (!isCurrent()) { guarded = false; return false; }
              if (!canRestart()) { guarded = 'deferred'; return false; }
              // 本文を書いて Enter を待つ送信があれば、終わってから起動し直す。
              if (externalSends.whenDone(termId)) { guarded = 'deferred'; return false; }
              // 引き継ぎ: 候補の状態を保存できたときだけ終了する（保存に失敗したら、旧 CLI は終了しない）。
              if (beforeTerminate && beforeTerminate({ willSignal }) !== true) { guarded = 'deferred'; return false; }
              conditionalTerminalInput.markChanged(termId);
              return true;
            },
            afterStop: () => {
              if (afterStop?.() === false) { exhausted = true; return false; }
              stopped = true;
              return true;
            },
            onSignal,
            clearInput,
            onLaunchAttempt: () => { launchAttempted = true; },
          }));
        if (result === RESTART_GUARDED) return guarded;
        // 画面の復元が終わらず何も止めなかった。失敗に数えず、次の周期でやり直す。
        if (result === RESTART_OUT_OF_TIME) return 'deferred';
        // false（取り消し）にすると起動の失敗に数えず繰り返すため、失敗として投げる。
        if (result === RESTART_SHELL_NOT_READY) throw new Error('Resident shell was not ready; the agent was not launched');
        if (result === RESTART_MOVE_FAILED || result === RESTART_MOVE_UNCONFIRMED) throw new Error('Resident working directory change was not confirmed');
        if (result === RESTART_SHELL_UNREAD) throw new Error('Resident shell did not read the previous command; reopen the pane if this keeps failing');
        if (exhausted) return 'exhausted';
        if (result === true) {
          launched = true; staged.commit(); bindHolderBackgroundWork(termId, p, agentGenerations.get(termId));
          if (win && !win.isDestroyed()) win.webContents.send('terminal:engine-changed', termId, engine);
        }
        // 終了のあとの false は、書き込みの前の取り消し（書き込みの例外は、そのまま投げる）。
        return (result === false || result === RESTART_INPUT_CANCELLED) && stopped ? 'cancelled' : result === true;
      } finally {
        if (!launched && !launchAttempted) staged?.discard();
        if (restartAgentOperations.get(termId) === slot) restartAgentOperations.delete(termId); release(); }
    },
    stopPane: async (id, { shutdown = false, beforeSignal, onSignal, ownerToken } = {}) => {
      const p = ptys.get(id);
      // 終了の指示を送る直前の確認。一度通ったあとは、残りの終了を続ける。
      let allowed = !beforeSignal;
      const guard = () => allowed || (allowed = beforeSignal() === true);
      // ペインを終了する指示を送るときも、プロセス追跡を止める（配下が無く、ペインだけを終了する場合）。アプリの終了の停止は、最初に止める。
      const stopChildren = residentChildStopper(id, guard, onSignal);
      // 通ったら、呼び出し側は待ちを挟まずペインを終了する指示を送る。
      const paneGuard = () => { if (!guard()) return false; stopChildren.cancelTracking(); onSignal?.(); return true; };
      if (shutdown) stopChildren.cancelTracking();
      // 保持役のペインは、一覧（ptys）に無くても実物を確かめる。アプリの終了の停止は、待ち時間を増やさないため確かめない。
      if (!shutdown && residentPaneStop.tracks(id)) return residentPaneStop.stop(id, stopChildren, { guard: paneGuard, ownerToken });
      if (!p) return;
      if (await stopChildren(p.pid) === 'deferred' || !paneGuard()) return 'deferred';
      await terminatePtyAndWait(p);
    },
    send: (channel, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args); },
    shell: id => ptyShellExecutables.get(id),
    executable: process.execPath,
    restoreLifecycle: async (id, runnerPid) => {
      const p = ptys.get(id);
      const processes = await listProcessTable();
      const runner = processes.get(runnerPid);
      if (p && runner) agentLifecycles.restore(id, agentGenerations.get(id), p.pid, processes, [[runner.pid, runner.lstart]]);
    },
  });
  residentRuntime = require('./utils/residentAgentRuntime').createResidentRuntime({
    files, ...residentAdapter,
    abortStopChecks: () => residentPaneStop.abort(),
    stopMarks: residentPaneStop,
    latestDefinition: latestResidentDefinition,
    log: residentDeliveryLog,
    // 起動し直しで固定中の入力は、2 秒の周期を待たずに戻す。
    restartPollMs: 500,
    // 端末の出力を伴わずに変わる状態は、本体の最新の値で、CLI を終了する直前にも確かめる。
    restartHold: id => (acceptedWaitingByTermId.get(String(id))?.externalWaiting ? 'external'
      : backgroundWork.isRunning(id) ? 'background-work' : null),
    canLaunch: () => !!win && !win.isDestroyed(),
    screen: requestPaneScreen,
    isScreenCurrent: (id, state) => state?.renderGeneration === getRenderGeneration() && state?.screenIdentifierGeneration === agentGenerations.get(id)
      && conditionalTerminalInput.isCurrent(id, { agentGeneration: agentGenerations.get(id), screenIdentifier: state.screenIdentifier }),
    notify: notifyResidentState,
    // 手放しが確定したあと、通常のペインへ戻す。確定に使った一覧を受け取り、読み直さない。
    handOffConfirmed: ids => releaseUnownedResidentPanes(ids),
    handoff: createResidentHandoffDeps(),
  });
  residentAdapter.setRuntime(residentRuntime);
  reconcileResidents({ cleanup: true, announce: true });
  residentTimer = setInterval(() => {
    residentRuntime.tick().catch(error => console.error('Resident tick:', error.message));
    void residentPaneHandover.settle();
    residentPaneWatch.pump();
    processRoomNotifications().catch(error => console.warn('Room notification:', error.message));
    residentRoom.pump().then(() => processRoomNotifications(true)).catch(error => console.error('Resident room:', error.message)); // 待機中になった常駐へ、相談ルームの未読を届ける。
  }, 2000);
}
// 定義の調停。cleanup、または回復待ち（定義を読めなかったあと）のときは、調停（定義の削除によるペインの終了・手放しを含む）のあとに、残ったペインの手放しを行う。
// options.state を渡すと、その読み取りの結果を使う。回復待ちかは、呼び出し元によらずここで決める。
// announce: true（起動時・回復の調停）は、手放しのあとに、受け付けた一覧をサイドバーへ知らせる。
function reconcileResidents(options) {
  const cleanup = options?.cleanup === true;
  const state = options?.state || residentAgents.read();
  // 回復待ちの間の「ファイルが無い」は、戻す途中かもしれないため調停しない（起動時の調停を含む）。読めるファイルが戻ったら、回復の調停が行う。
  if (state.missing && residentReconcile.recoveryPending) return;
  const recovered = residentReconcile.recoveryPending && !state.error;
  const revision = ++residentReconcile.revision;
  // 定義を読めなかった調停は印を付けない（直ったあとの回復の調停が掃除する）。
  if ((cleanup || recovered) && !state.error) residentReconcile.cleanupPending = true;
  let rejected = false;
  const done = () => {
    if (residentRuntime?.isClosed()) return; // アプリの終了が始まっていれば、同期の tmux 呼び出しへ進まず、次の起動の掃除に任せる。
    // 古い一覧で、後の調停が引き継ぐペインを手放さない。掃除が必要という印は、残して後の調停に引き継ぐ。
    if (revision !== residentReconcile.revision || state.error || !residentReconcile.cleanupPending) return;
    // 調停に使った定義の一覧をそのまま渡し、読み直さない（途中で定義が戻っても、引き継いでいないペインは通常のペインにする）。
    try {
      releaseUnownedResidentPanes(state.agents.map(agent => agent.id));
      residentReconcile.cleanupPending = false;
      if (options?.announce === true && !rejected) notifyResidentDefinitionsChanged();
    } catch (error) { console.warn('Resident hand-off:', error.message); }
  };
  if (!residentRuntime) {
    if (!state.error) {
      residentReconcile.agents = state.agents;
      residentReconcile.recoveryPending = false;
    }
    done();
    return;
  }
  const onAccept = agents => {
    residentReconcile.agents = agents;
    residentReconcile.recoveryPending = false; // 回復待ちは、一覧を受け付けた時点でだけ解除する。
  };
  residentRuntime.reconcile(state, { retryId: options?.retryId, removedId: options?.removedId, recovered, onAccept })
    .catch(error => { rejected = true; console.error('Resident reconciliation:', error.message); }).then(done);
}
async function handleResidentCommand(event, action, id) {
  assertResidentDefinitionSender(event);
  if (action === 'states') return process.platform === 'win32'
    ? residentAgents.read().agents.map(agent => ({ id: agent.id, status: 'error', termId: null, reason: 'platform-unsupported', error: 'Windows では常駐エージェントを利用できません。' }))
    : (residentRuntime?.states() || []).map(state => ({ ...state, watchingPanes: residentPaneWatch.panes(state.id) }));
  if (!residentRuntime || typeof id !== 'string') throw new Error('Resident runtime unavailable');
  const result = await residentRuntime[action](id);
  // 停止の失敗がやり直しへ引き継がれたことは、対象の行に付けて返す（例外の独自の項目は、IPC を越えて画面へ届かない）。
  return residentRuntime.states().map(state => ({ ...state, watchingPanes: residentPaneWatch.panes(state.id),
    ...(result?.superseded && state.id === id ? { stopSuperseded: true } : {}) }));
}
ipcMain.handle('resident-agents:stop', (event, id) => handleResidentCommand(event, 'stop', id));
ipcMain.handle('resident-agents:resume', (event, id) => handleResidentCommand(event, 'resume', id));
ipcMain.handle('resident-agents:states', event => handleResidentCommand(event, 'states'));
// 引き継ぎ（#731）の画面からの操作。送信元を確かめ、定義の ID と文だけを受け取る。
ipcMain.handle('resident-agents:handoff-pending-add', (event, id, text) => {
  assertResidentDefinitionSender(event);
  if (!residentRuntime || typeof id !== 'string' || typeof text !== 'string') return { ok: false, reason: 'unavailable' };
  try { return residentRuntime.handoff.addPending(id, text); } catch (error) { console.warn('Resident pending:', error.message); return { ok: false, reason: 'failed' }; }
});
ipcMain.handle('resident-agents:handoff-pending-remove', (event, id, itemId) => {
  assertResidentDefinitionSender(event);
  if (!residentRuntime || typeof id !== 'string' || typeof itemId !== 'string') return false;
  try { residentRuntime.handoff.removePending(id, itemId); return true; } catch (error) { console.warn('Resident pending:', error.message); return false; }
});
ipcMain.handle('resident-agents:handoff-take-held', (event, id) => {
  assertResidentDefinitionSender(event);
  if (!residentRuntime || typeof id !== 'string') return [];
  try { return residentRuntime.handoff.takeHeld(id); } catch (error) { console.warn('Resident held input:', error.message); return []; }
});
// 引き継ぎが済んだあとの「送る」。本体が入力欄の状態と本文を確かめ、貼り付けと Enter の受理を確認できたときだけ ok を返す。
ipcMain.handle('resident-agents:handoff-send-now', async (event, id, text) => {
  assertResidentDefinitionSender(event);
  if (!residentRuntime || typeof id !== 'string' || typeof text !== 'string') return { ok: false, reason: 'unavailable' };
  try { return await residentRuntime.handoff.sendNow(id, text); } catch (error) { console.warn('Resident send:', error.message); return { ok: false, reason: 'unconfirmed' }; }
});
// 端末の変換（IME）の開始・終了の通知。
ipcMain.on('terminal:composition', (event, id, composing) => {
  if (!isInternalBrowserSender(event)) return; // 送信元の確認を、隣の引き継ぎの処理と揃える。
  if (typeof id !== 'string' || !ptys.has(id)) return;
  if (composing === true) { imeStarts.set(id, (imeStarts.get(id) || 0) + 1); imeComposing.add(id); } else imeComposing.delete(id);
  residentRuntime?.handoff.noteComposition(id, composing === true);
});
// 「今すぐやり直す」。始められたか（ok）と、始められなかった理由（reason）を、そのまま画面へ返す。画面が理由の文を出す。
ipcMain.handle('resident-agents:handoff-retry', async (event, id) => {
  assertResidentDefinitionSender(event);
  if (!residentRuntime || typeof id !== 'string') return { ok: false, reason: 'unavailable' };
  try { return await residentRuntime.handoff.retryNow(id); } catch (error) { console.warn('Resident retry:', error.message); return { ok: false, reason: 'failed' }; }
});
ipcMain.handle('resident-agents:handoff-dismiss', (event, id) => {
  assertResidentDefinitionSender(event);
  if (residentRuntime && typeof id === 'string') residentRuntime.handoff.dismiss(id);
  return true;
});
// 相談ルーム（#734）の画面（#735）が使う入口。送信元の確認は、常駐の定義の IPC と同じ関数を通す。人の発言は、発言者を「人」として記録する。
ipcMain.on('resident-room:visible', (event, id) => {
  assertResidentDefinitionSender(event);
  if (id === null || (typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id))) visibleResidentRoom = id;
});
ipcMain.handle('resident-room:preview', (event, request) => {
  assertResidentDefinitionSender(event);
  return residentRoom.preview(request?.threadId, request?.text);
});
function showRoomResidentPane(residentId) {
  const state = residentRuntime?.states().find(s => s.id === residentId);
  if (!state?.termId || !ptys.has(String(state.termId))) return { ok: false, message: '常駐ペインはまだ開けません' };
  win?.webContents.send('terminal:show-resident-response', { termId: String(state.termId) });
  return { ok: true, residentId };
}
ipcMain.handle('resident-room:delivery-wait-pane', async (event, request) => {
  assertResidentDefinitionSender(event);
  const result = await residentRoom.deliveryWaitAction(request || {});
  return result.ok ? showRoomResidentPane(result.residentId) : result;
});
ipcMain.handle('resident-room:response', async (event, request) => {
  assertResidentDefinitionSender(event);
  const result = await residentRoom.responseAction(request || {});
  if (result.ok && request?.action === 'pane') return showRoomResidentPane(result.residentId);
  return result;
});
ipcMain.handle('resident-room:dismiss', (event, request) => {
  assertResidentDefinitionSender(event);
  return residentRoom.dismiss(request || {});
});
ipcMain.handle('resident-room:list', event => {
  assertResidentDefinitionSender(event);
  return residentRoom.list();
});
ipcMain.handle('resident-room:read', (event, threadId) => {
  assertResidentDefinitionSender(event);
  return residentRoom.readFull(threadId);
});
ipcMain.handle('resident-room:attachment-import', (event, request) => {
  assertResidentDefinitionSender(event);
  return residentRoom.importAttachment(request);
});
ipcMain.handle('resident-room:attachment-cancel', (event, id) => {
  assertResidentDefinitionSender(event);
  return residentRoom.cancelAttachment(id);
});
ipcMain.handle('resident-room:attachment-image', (event, request) => {
  assertResidentDefinitionSender(event);
  return residentRoom.attachmentImage(request);
});
ipcMain.handle('resident-room:post', (event, request) => {
  assertResidentDefinitionSender(event);
  const valid = request && typeof request === 'object' && typeof request.text === 'string' && (request.threadId === undefined || request.threadId === null || typeof request.threadId === 'string');
  if (!valid) return { ok: false, reason: 'message-invalid', message: '入力の形が正しくありません。text に文章、threadId にスレッド ID（新しいスレッドなら省略）を指定してください。' };
  return residentRoom.post({ author: { kind: 'human' }, threadId: request.threadId ?? undefined, text: request.text, attachmentIds: request.attachmentIds });
});
// 一時停止・再開・削除は、人だけの操作（常駐向けの道具にはしない）。スレッド ID の検査は相談ルーム側で行う。
ipcMain.handle('resident-room:pause', (event, threadId) => {
  assertResidentDefinitionSender(event);
  return residentRoom.pause(threadId);
});
ipcMain.handle('resident-room:resume', (event, threadId) => {
  assertResidentDefinitionSender(event);
  return residentRoom.resume(threadId);
});
ipcMain.handle('resident-room:delete', async (event, threadId) => {
  assertResidentDefinitionSender(event);
  const result = await residentRoom.remove(threadId);
  if (result.ok) require('./utils/residentRoomNotification').closeRoomNotifications(threadId);
  return result;
});
// 終了・再起動のときは、相談ルームの受け付け済みの保存（ワーカーで行う）と、始めた配達の結果の保存がすべて終わるのを待つ（最長 5 秒）。
// Chrome からの取り込みは中止し、書き換え中のサイトが確定するか元に戻るまで、上限を付けずに待つ（issue #848）。
// 通常の終了（before-quit）・設定や更新後の再起動（restartApplication）・組み込みのホストの終了前の入口（embedded.js の prepareForExit）が、同じ待ち処理を使う。
// 相談ルームの終了手続き（close）は 1 回だけ行い、同じ Promise を共有する。OS が終了の待ちを許さない経路（Windows の OS 終了など）は、保存済みの sending を次の起動で unconfirmed にして扱う。
const RESIDENT_ROOM_DRAIN_LIMIT_MS = 5000;
function drainResidentRoom() {
  return drainForExit({
    limited: () => Promise.all([residentRoom.close(), residentPaneWatch.close()]),
    unlimited: () => internalBrowserData.stopImport(),
    limitMs: RESIDENT_ROOM_DRAIN_LIMIT_MS,
    onError: error => console.error('Resident room close:', error.message),
  });
}
require('./utils/runtimeOptions').setExitPreparer(() => drainResidentRoom().finally(saveStopRecordsBeforeExit));
let residentRoomDrained = false;
let residentRoomDraining = false;
let residentShutdownStarted = false;
app.on('before-quit', (event) => {
  if (!residentShutdownStarted) {
    residentShutdownStarted = true;
    clearInterval(residentTimer);
    residentRuntime?.close();
    residentPaneAccess.close();
  }
  if (residentRoomDrained) return;
  event.preventDefault();
  if (residentRoomDraining) return;
  residentRoomDraining = true;
  drainResidentRoom().finally(() => { residentRoomDrained = true; app.quit(); });
});

// renderer 初期化完了 → config.additionalPanes に従って追加ペインを順次作成
let additionalPanesCreated = false;
ipcMain.on('terminal:renderer-ready', async event => {
  markScreenDocumentReady(event);
  pushMenuUpdate();
  pushWidgetUpdate();
  // 画面を作り直しても、終了を確認できないペインの案内を出し直す。
  if (residentPaneHandover.unconfirmed()) event.sender.send('resident-agents:pane-unconfirmed', residentPaneHandover.unconfirmed());
  // 画面の準備前に送った引き渡しは捨てられるため、常駐が動かない起動でも渡し直す。
  void residentPaneHandover.settle();
  startResidents();
  if (SETUP_SHELL) return;
  if (restoredPaneCount) { additionalPanesCreated = true; return; }
  if (additionalPanesCreated) return; // renderer の ready 通知は起動時だけの追加ペイン生成に使う
  additionalPanesCreated = true;
  const config = loadUserConfig();
  const panes = Array.isArray(config.additionalPanes) ? config.additionalPanes : [];
  for (const pane of panes) {
    if (!pane || typeof pane.cwd !== 'string' || !pane.cwd.trim()) continue;
    // pane.noClaude が指定されていれば優先、未指定なら CLI フラグの値を使う（terminal:create 側で解決）
    const paneOptions = typeof pane.noClaude === 'boolean' ? { noClaude: pane.noClaude } : {};
    const result = await createAdditionalPane(pane.cwd, paneOptions);
    if (result && result.error) {
      console.warn(`${LOG_PREFIX} additionalPane (${pane.cwd}) failed: ${result.error}`);
    }
  }
});

// ─── State reporting from renderer ───────────────────────────────────────────
// データディレクトリを確保
fs.mkdirSync(DATA_DIR, { recursive: true });
cleanupBackgroundWorkSettings(DATA_DIR).catch(error => console.warn(`${LOG_PREFIX} Background work cleanup failed`, error.message));

// 公開 API と状態ファイルで、生存状態・画面識別値・待機抑制の適用をそろえる。
function getPublicPaneStates() {
  const states = publicPaneStates(mergeConditionalScreenIdentifiers(
    mergeAgentLifecycleStates(
      cachedStates,
      (termId) => agentGenerations.get(termId),
      (termId, generation) => agentLifecycles.get(termId, generation)
    ),
    reportedScreenSnapshots,
    conditionalTerminalInput
  ));
  // 画面の報告は古いことがあるため、API が受け付けたロック（解除の null を含む）を重ねる。常駐のペインは、常に閉じられない。
  return Object.fromEntries(Object.entries(states).map(([id, state]) => {
    if (!state) return [id, state];
    if (isProtectedResidentPane(state.termId)) return [id, { ...state, lock: { close: false } }];
    const accepted = acceptedWaitingByTermId.get(String(state.termId));
    return [id, accepted && Object.hasOwn(accepted, 'lock') ? { ...state, lock: accepted.lock } : state];
  }));
}

const writeStateFile = createLatestStateWriter((payload, done) => {
  fs.writeFile(STATE_FILE, payload, 'utf8', done);
});

ipcMain.on('terminal:report-states', (event, states) => {
  // 定期報告への応答で、出力と独立した AI の生存状態を届ける（#789）。
  event.sender.send('terminal:agent-lifecycles', [...ptys.keys()].map(id => {
    const generation = agentGenerations.get(id);
    return { id, generation, state: agentLifecycles.get(id, generation) };
  }));
  residentPaneWatchStates = states;
  // 見守り専用の印は外部 API・状態ファイルへ公開しない。
  states = Object.fromEntries(Object.entries(states || {}).map(([id, value]) => {
    if (!value || typeof value !== 'object') return [id, value];
    const { resizeRedrawOnly, restoreReplayPending, lastWorkOutputAt, lastSubmitInputAt, resident, residentCloseHeld, ...state } = value;
    return [id, state];
  }));
  cachedStates = states;
  residentWorkPanes.reconcile();
  residentPaneWatch.observe();
  residentPaneWatch.pump();
  restoreRefusedPanes(residentPaneWatchStates);
  // 常駐の周期処理が無い起動（--plain など）は、応答の無い引き渡しをここで渡し直す。
  if (!residentTimer) void residentPaneHandover.settle();
  announceAdoptedResidentPanes(Object.values(residentPaneWatchStates || {}).filter(value => value?.resident === false).map(value => value.termId));
  // terminal:data と一緒に renderer へ渡し、lastLines へ反映された識別値だけを保持する。
  // 以後 PTY に入出力があればガード側の revision が進み、古い識別値は照合で拒否される。
  const nextScreenSnapshots = new Map();
  for (const state of Object.values(states || {})) {
    if (!state || typeof state !== 'object' || state.termId === undefined) continue;
    const termId = String(state.termId);
    if (typeof state.screenIdentifier === 'string' && Number.isSafeInteger(state.screenIdentifierGeneration)) {
      nextScreenSnapshots.set(termId, {
        screenIdentifier: state.screenIdentifier,
        agentGeneration: state.screenIdentifierGeneration,
      });
    }
  }
  reportedScreenSnapshots = nextScreenSnapshots;
  // 定期報告と API の更新を同じ公開処理・書き込みキューへ渡す。
  writeStateFile(JSON.stringify({ updatedAt: new Date().toISOString(), terminals: getPublicPaneStates() }, null, 2));
  // Web Push 通知（issue #396）: 入力待ち・マージ待ちへ変わった瞬間を検知して送信する。
  // POST /api/set-status・POST /api/set-title 由来の値も、renderer 側の terminals[paneId] を
  // 経由してこの states に反映されるため（renderer/app.js の VKIpc.on('terminal:set-status'|
  // 'terminal:title', ...)）、ここ 1 か所で両方の経路を拾える。
  handleNotificationTriggers(states);
});

async function isExistingDirectory(value) {
  if (typeof value !== 'string' || !value) return false;
  // PTY への write はキーストロークとして解釈されるため、制御文字はクォートへ渡さない。
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  try {
    return (await fs.promises.stat(value)).isDirectory();
  } catch (_error) {
    return false;
  }
}

async function listProcessesForRestart(signal) {
  // `ps` の引数は macOS / Linux の両方で利用できる共通部分に限定する。lstart（起動時刻）は
  // PID の同一性判定（utils/restartAgent.js 側で使用）に使う。両 OS の ps で共通に使える。
  // shell 経由では起動せず、外部入力がコマンドとして解釈される経路を作らない。
  //
  // LC_ALL=C を明示する（安藤の指摘・MEDIUM-A）: 未指定だと lstart の書式（曜日・月名など）が
  // 呼び出し環境のロケールに左右され、utils/restartAgent.js の isSameProcessStart が
  // Date.parse できない値になりうる。C ロケールなら "Wed Sep 10 18:20:00 2026" 形式に
  // 固定され、両 OS の ps・Date.parse の双方で安定する。
  const { stdout } = await execFileAsync(getPsPath(), ['-A', '-o', 'pid=,ppid=,lstart='], {
    maxBuffer: 1024 * 1024,
    timeout: 2000,
    killSignal: 'SIGKILL',
    env: { ...process.env, LC_ALL: 'C' },
    signal,
  });
  return stdout;
}

// 再開する会話が再開できる場所にあるかを確かめる（AI を止める前の事前確認）。
// Claude Code は設定フォルダの projects 配下と作業フォルダの対応、Codex はタスク用ポリシーの有無で探す場所を決める。
// 戻り値の rollout は、タスク用ポリシー付きの Codex が新しい専用 CODEX_HOME へ複製する元のファイル。
async function locateResumeConversation(request, { isExpired } = {}) {
  if (request.engine === 'claude') {
    return resumeConversation.locateClaudeConversation({
      conversationId: request.resumeConversationId,
      cwd: request.cwd,
      claudeConfigDir: resumeConversation.resolveClaudeConfigDir(),
      isExpired,
    });
  }
  return resumeConversation.locateCodexConversation({
    conversationId: request.resumeConversationId,
    taskPolicy: request.codexPolicy !== undefined,
    personalCodexHome: resolvePersonalCodexHome(),
    listTaskSessionDirs: () => listTaskCodexSessionDirs(DATA_DIR, { isExpired }),
    isExpired,
  });
}

// HTTP と常駐起動が同じ世代・停止・起動の管理を通る。
function createPaneAgentLaunch(termId, ptyProcess, hooks = {}) {
  return {
    cancelPending: () => agentLifecycles.cancelPending(termId, agentGenerations.get(termId)),
    beforeWrite() {
      const generation = agentGenerations.increment(termId);
      const launchToken = agentLifecycles.initialize(termId, generation);
      hooks.beforeWrite?.(generation, launchToken);
      return { generation, launchToken };
    },
    prepareWrite: (launch, command, canWrite) => agentLifecycles.prepare(termId, launch.generation, launch.launchToken, ptyProcess.pid, command, ptyShellExecutables.get(termId), { write: data => { if (ptys.get(termId) === ptyProcess) ptyProcess.write(data, { launch: true }); }, checkShell: true, canWrite }),
    waitForStart: launch => agentLifecycles.waitForStart(termId, launch.generation, launch.launchToken, AGENT_START_CONFIRM_TIMEOUT_MS),
    isForeground: launch => agentLifecycles.isForeground(termId, launch.generation, launch.launchToken),
    hasCompleted: launch => agentLifecycles.hasCompleted(termId, launch.generation, launch.launchToken),
    // 任意。起動コマンドを書く直前に呼ぶ。以後は起動した可能性があるため、呼び出し側は起動用の資材を残す。
    ...(hooks.onLaunchAttempt ? { onLaunchAttempt: hooks.onLaunchAttempt } : {}),
    afterStop: () => hooks.afterStop ? hooks.afterStop() : true,
    // 任意。あると restartAgentInTerminal は、旧 CLI へ最初の終了シグナルを送る直前に呼ぶ（偽なら何も終了せずにやめる）。
    ...(hooks.beforeStop ? { beforeStop: hooks.beforeStop } : {}),
    // 任意。旧 CLI へシグナルを送る直前に呼ぶ。
    ...(hooks.onSignal ? { onSignal: hooks.onSignal } : {}),
    // 任意。あると、起動コマンドなどを書く前に Ctrl+C でシェルの書きかけを消す（常駐エージェントだけが渡す）。
    ...(hooks.clearInput ? { clearInput: true } : {}),
    activate: launch => agentLifecycles.activate(termId, launch.generation, launch.launchToken),
    isCurrent: launch => (!hooks.isCurrent || hooks.isCurrent()) && agentLifecycles.isCurrent(termId, launch.generation, launch.launchToken),
  };
}
function claimPaneRestartSlot(termId) {
  let release;
  const slot = new Promise(resolve => { release = resolve; });
  restartAgentOperations.set(termId, slot);
  return { slot, release };
}

async function restartAgentInTerminal(ptyProcess, request, launchOptions, lifecycleLaunch, { deadline = createDeadline(Infinity), probedShell = null } = {}) {
  // 呼び出し側が AI を止める前に確かめたシェルの名前は、同じ PTY・世代の場合だけ使う。
  const probedName = probedShell?.ptyProcess === ptyProcess && probedShell.generation === agentGenerations.get(request.termId)
    ? probedShell.name : null;
  // 残り時間が足りなければ、何にも触れずに返す。
  if (deadline.remaining() < RESTART_AGENT_MIN_BEFORE_STOP_MS) return RESTART_OUT_OF_TIME;
  // 画面の復元中のペインは、何も止める前に、復元が終わるのを待つ（issue #843）。
  if (ptyProcess.replay) {
    const generation = agentGenerations.get(request.termId);
    const isAlive = () => ptys.get(request.termId) === ptyProcess && agentGenerations.get(request.termId) === generation;
    const timeoutMs = Math.min(PANE_REPLAY_WAIT_MS, deadline.remaining() - RESTART_AGENT_MIN_BEFORE_STOP_MS);
    const replayed = await waitForPaneReplay(ptyProcess, { timeoutMs, isAlive });
    if (!isAlive()) return false;
    if (!replayed || deadline.remaining() < RESTART_AGENT_MIN_BEFORE_STOP_MS) return RESTART_OUT_OF_TIME;
  }
  // stop 用 snapshot の取得中にも、作成時の遅延 launch は進み得る。公開 generation は
  // 停止成功まで進めず、内部 token だけを最初の await より前に同期更新して旧 write を止める。
  // 終了の直前の確認（beforeStop）を渡された呼び出しは、確認が通るまで動いている AI の生死の管理（agentLifecycles）に触れない
  // （止めてやめた場合に、動いている AI の追跡を壊さないため）。通った時点で同じ cancelPending を行う。渡さない呼び出し（HTTP）は従来どおり最初に行う。
  let guardPassed = false;
  // このペインの起動を引き継ぐ。前の起動の監視を解除し、起動コマンドを書き終えるまで入力を起動用に押さえる。
  // 合図に未対応のシェルでは入力を押さえない（起動コマンドをそのまま送る）。
  const reservable = supportsPromptHook(ptyShellExecutables.get(request.termId));
  let run = null;
  let unblockSends = null;
  let watchHandedOff = false;
  const takeOver = () => {
    restartTrustResponders.get(request.termId)?.dispose();
    restartTrustResponders.delete(request.termId);
    lifecycleLaunch.cancelPending();
    run = paneLaunchRuns.begin(ptyProcess, paneLaunchGates.get(request.termId), {
      reserve: reservable,
      onCancelled: () => notifyLaunchCancelled(request.termId, ptyProcess, { resident: Boolean(launchOptions.residentCommand), engine: request.engine }),
    });
  };
  const guard = lifecycleLaunch.beforeStop ? willSignal => {
    if (!lifecycleLaunch.beforeStop({ willSignal })) return false;
    guardPassed = true;
    takeOver();
    return true;
  } : null;
  try {
    if (!guard) {
      // 本文を書いて Enter を待つ送信があれば、新しい送信を断ったうえで終わるのを待ってから起動を予約する。
      if (reservable && externalSends.whenDone(request.termId)) {
        unblockSends = externalSends.block(request.termId);
        let sending;
        while ((sending = externalSends.whenDone(request.termId))) {
          await deadline.race(sending, null);
          if (deadline.remaining() < RESTART_AGENT_MIN_BEFORE_STOP_MS) return RESTART_OUT_OF_TIME;
        }
        if (ptys.get(request.termId) !== ptyProcess) return false;
      }
      takeOver();
    }
    const shellReady = shellStartupReadiness.get(ptyProcess);
    if (shellReady) {
      await deadline.race(shellReady, null);
      if (deadline.remaining() < RESTART_AGENT_MIN_BEFORE_STOP_MS) return RESTART_OUT_OF_TIME;
      if (ptys.get(request.termId) !== ptyProcess) return false;
    }
    // 停止の直前にも残り時間を確かめ、足りなければシグナルを送らない。
    let outOfTime = false;
    const beforeFirstSignal = () => {
      if (deadline.remaining() < RESTART_AGENT_MIN_BEFORE_STOP_MS) { outOfTime = true; return false; }
      return guard ? guard(true) : true;
    };
    const stopped = await stopAgentChildren(ptyProcess.pid, {
      platform: process.platform,
      listProcesses: listProcessesForRestart,
      killProcess: (pid, signal) => { lifecycleLaunch.onSignal?.(); process.kill(pid, signal); },
      beforeFirstSignal,
    });
    if (stopped === STOP_GUARDED) return outOfTime ? RESTART_OUT_OF_TIME : RESTART_GUARDED;
    if (!stopped) return false;
    // 終了の対象が居なかった（確認が呼ばれていない）場合も、起動コマンドを書く前に必ず確認する。
    if (guard && !guardPassed && !guard(false)) return RESTART_GUARDED;

    // 会話の引き継ぎに失敗したら起動コマンドを書かない（新しい会話では起動しない）。AI は停止済みで、世代も進めない。
    // 停止の間に後の起動回が始まっていれば、この起動回は何も書かない。
    if (run && !run.isCurrent()) return false;
    let handedOver = lifecycleLaunch.afterStop();
    if (typeof handedOver?.then === 'function') handedOver = await deadline.race(handedOver, false);
    if (deadline.expired()) return RESTART_EXPIRED_AFTER_STOP;
    if (!handedOver) return RESTART_HANDOVER_FAILED;

    // terminal:create（ペイン作成時）の watcher がまだ武装している間に再起動が入ると、
    // 同じ信頼確認プロンプトへ作成時の watcher とこの responder の両方が Enter を送りうる
    // （安藤の指摘・MEDIUM-E）。自分の監視を取り付ける前に、作成時の watcher の自動 Enter
    // 送信だけを無効化する（ready 検知・initialCommand 送信は止めない。安藤の指摘・LOW-1）。
    // 1度無効化すれば以後の再起動では何もしない（Map からも削除し、二度と再武装しない）。
    const disarmPaneCreationWatcher = paneCreationTrustWatchers.get(request.termId);
    if (disarmPaneCreationWatcher) {
      disarmPaneCreationWatcher();
      paneCreationTrustWatchers.delete(request.termId);
    }

    if (lifecycleLaunch.clearInput) {
      ptyProcess.write('\x03', { launch: true });
      await new Promise(resolve => setTimeout(resolve, RESIDENT_CLEAR_INPUT_DELAY_MS));
      if (ptys.get(request.termId) !== ptyProcess) return false;
    }

    // 会話の再開は、起動オプション（承認・サンドボックス・設定プリセット等）に会話 ID を足して組み立てる。
    const commandOptions = request.resumeConversationId === undefined
      ? launchOptions
      : { ...launchOptions, resumeConversationId: request.resumeConversationId };
    const { command: builtCommand, modelIgnored } = launchOptions.residentCommand
      ? { command: launchOptions.residentCommand, modelIgnored: false }
      : buildEngineAwareLaunchCommand(request.engine, request.model, commandOptions);
    const command = ptyProcess.isTmuxPane ? `env -u TMUX -u TMUX_PANE ${builtCommand}` : builtCommand;
    if (modelIgnored) {
      console.warn(`${LOG_PREFIX} model is ignored for engine '${request.engine}'`);
    }
    const launch = lifecycleLaunch.beforeWrite();
    const canWrite = () => !deadline.expired() && (!run || (run.isCurrent() && !run.hasUserInput()));
    const prepared = await deadline.race(lifecycleLaunch.prepareWrite(launch, command, canWrite), { status: 'not-ready' });
    const isLaunchStillCurrent = () => lifecycleLaunch.isCurrent(launch) && ptys.get(request.termId) === ptyProcess;
    // 入力を押さえない起動回（合図に未対応のシェル）は、入力を数えない。
    const interruptedByUser = () => run?.hasUserInput() === true;
    const cancelByUser = () => { run.cancelledByUser(); return RESTART_INPUT_CANCELLED; };
    if (!isLaunchStillCurrent()) return false;
    if (interruptedByUser()) return cancelByUser();
    if (prepared.status === 'cancelled') return deadline.expired() ? RESTART_SHELL_NOT_READY : false;
    if (prepared.status === 'not-ready') return prepared.reason === 'unread' ? RESTART_SHELL_UNREAD : RESTART_SHELL_NOT_READY;
    const moveRequested = request.cwd !== undefined;
    // 移動の行は、実際に動いているシェルに合わせて作る。正しく作れなければ null。
    // 停止後に名前を調べられなくても、$SHELL 向けの準備の合図が届き、停止前の名前も同じなら、その名前を使う。
    const resolveMoveCommand = (readiness) => {
      const shellExecutable = ptyShellExecutables.get(request.termId);
      const confirmed = readiness === SHELL_READY.OK && probedName === path.basename(shellExecutable) ? probedName : null;
      return buildRestartMoveCommand(request.cwd, prepared.shellName || confirmed, shellExecutable);
    };
    if (prepared.status === 'ready') {
      let cleanupAllowed = false;
      const cleanupPromptHook = () => {
        // 利用者が入力した行や、後の起動回が使うシェルへは書かない。
        if (!cleanupAllowed || !prepared.cleanupCommand || ptys.get(request.termId) !== ptyProcess || interruptedByUser() || !run.isCurrent()) return;
        try { ptyProcess.write(`${prepared.cleanupCommand}\r`, { launch: true }); } catch (_error) {}
      };
      if (interruptedByUser()) return cancelByUser();
      if (deadline.expired()) return RESTART_SHELL_NOT_READY;
      // 入力行に残った文字が準備コマンドにつながると合図が届かないため、先に行を消す。
      // Ctrl+U だけでは bash がカーソルより後を残すので、Ctrl+E で行末へ移してから消す（この順を保つ）。
      ptyProcess.write('\x05\x15', { launch: true });
      ptyProcess.write(`${prepared.setupCommand}\r`, { launch: true });
      prepared.markSetupWritten?.();
      // 利用者の入力があれば、合図を待たずに取りやめる。
      const readiness = await deadline.race(Promise.race([prepared.ready, run.interrupted.then(() => 'user-input')]), SHELL_READY.TIMEOUT);
      prepared.stopWaiting?.();
      if (isLaunchStillCurrent() && interruptedByUser()) return cancelByUser();
      // 後始末は、シェルが準備コマンドを読んだと確かめられた場合だけ書く（issue #843）。
      cleanupAllowed = readiness === SHELL_READY.OK || readiness === SHELL_READY.FAILED;
      if (!isLaunchStillCurrent()) {
        cleanupPromptHook();
        return false;
      }
      if (!cleanupAllowed) return readiness === SHELL_READY.TIMEOUT ? RESTART_SHELL_NOT_READY : false;
      if (readiness === SHELL_READY.FAILED) cleanupPromptHook();
      // 移動は起動と別の行で書き、成功の合図を確かめるまで起動コマンドを書かない。
      // cwd は制御文字を拒否して存在確認済みでも、この write までに名前が変わる可能性がある。
      // 残る通常文字は、実際のシェルに合わせた移動コマンドで一つの引数として扱う。
      if (moveRequested) {
        if (interruptedByUser()) return cancelByUser();
        if (deadline.expired()) return RESTART_SHELL_NOT_READY;
        const moveCommand = resolveMoveCommand(readiness);
        if (moveCommand === null) return RESTART_MOVE_FAILED;
        const move = prepared.prepareMove(moveCommand, { hooked: readiness === SHELL_READY.OK });
        ptyProcess.write(`${move.line}\r`, { launch: true });
        move.markWritten();
        // 移動の結果と、移動後のプロンプト表示は、それぞれシェルの準備の上限まで待つ。どちらも要求の期限を超えない。
        const waitForMove = (signal) => deadline.race(
          createDeadline(DEFAULT_SHELL_READY_TIMEOUT_MS).race(Promise.race([signal, run.interrupted.then(() => 'user-input')]), 'timeout'), 'timeout');
        const moved = await waitForMove(move.result);
        if (isLaunchStillCurrent() && interruptedByUser()) return cancelByUser();
        if (!isLaunchStillCurrent()) return false;
        if (moved !== 'ok') return moved === 'failed' ? RESTART_MOVE_FAILED : RESTART_MOVE_UNCONFIRMED;
        const prompted = await waitForMove(move.promptReady);
        if (isLaunchStillCurrent() && interruptedByUser()) return cancelByUser();
        if (!isLaunchStillCurrent()) return false;
        if (prompted !== 'ok') return RESTART_SHELL_NOT_READY;
      }
      if (readiness === SHELL_READY.OK) await deadline.race(lifecycleLaunch.activate(launch), false);
      if (!isLaunchStillCurrent()) {
        cleanupPromptHook();
        return false;
      }
      if (interruptedByUser()) return cancelByUser();
    }
    // 期限を過ぎて応答したあとに、起動コマンドを書かない。
    if (deadline.expired()) return RESTART_SHELL_NOT_READY;
    // 移動の行・起動コマンドを、利用者が入力した行へつなげない。
    if (interruptedByUser()) return cancelByUser();
    // 初期指示を書く直前にも、この起動が終了していないことを確かめる。
    const isLaunchedCurrent = () => lifecycleLaunch.isCurrent(launch) && !lifecycleLaunch.hasCompleted(launch);
    if (prepared.status === 'ready') run.observe();
    // 合図に未対応のシェル（別のシェルに切り替わっている場合を含む）には、移動と起動を続けて送る。
    else if (moveRequested) {
      const moveCommand = resolveMoveCommand();
      if (moveCommand === null) return RESTART_MOVE_FAILED;
      ptyProcess.write(`${moveCommand}\r`, { launch: true });
    }
    lifecycleLaunch.onLaunchAttempt?.();
    ptyProcess.write(`${prepared.command}\r`, { launch: true });
    if (request.engine === 'codex') launchInputQuiet.begin(request.termId);
    // ペイン作成時の起動を取り消して再起動した場合は、initialCommand の待ちをこの起動へ作り直す。
    // 合図に対応するシェルでは、AI のプロセスを確かめてから監視を有効にする。確かめられなければ中止する。
    watchHandedOff = true;
    run?.release();
    if (prepared.status !== 'ready') {
      run?.launched(request.engine, isLaunchedCurrent, { restart: true });
    } else if (paneLaunchGates.has(request.termId)) {
      const confirming = run;
      lifecycleLaunch.waitForStart(launch).then((started) => {
        if (started && isLaunchStillCurrent()) {
          confirming.launched(request.engine, isLaunchedCurrent, { restart: true, confirmForeground: () => lifecycleLaunch.isForeground(launch) });
        } else confirming.fail();
      });
    }

    // 再起動後の AI にも、ペイン作成時（terminal:create）と同じ信頼確認プロンプト自動応答を
    // 効かせる（issue #392 の追加対応。安藤の指摘・HIGH）。この仕組みが無いと、cwd を
    // 初めて開くディレクトリへ切り替えて再起動した場合に、新しい AI が信頼確認画面で
    // 静止したまま止まりうる。起点時刻（spawnTime）は「ペイン作成時刻」ではなく
    // 「再起動した時刻」を使う。ここを終始 performance.now()（単調増加時計）にする理由は
    // terminal:create の spawnTime と同じ（システム時刻の巻き戻りで時間窓が開きっぱなしに
    // なるのを防ぐため）。
    //
    // 判定ロジック（時間窓・ready 猶予・isTrustPrompt）は utils/trustPromptGate.js を
    // そのまま再利用しており（utils/trustPromptWatcher.js 経由）、ここで作り直していない。
    // 監視は起動コマンドを書けたあとに取り付け、時間窓もここから数える。準備中のシェルの出力は見ない。
    if (!workPaneMark(request.termId)) {
      restartTrustResponders.set(request.termId, attachTrustAutoResponder(ptyProcess, {
        spawnTime: performance.now(),
        engine: request.engine,
        trustWindowMs: RESOLVED_TRUST_WINDOW_MS,
        readyGraceMs: RESOLVED_READY_GRACE_MS,
        taskPolicyLaunch: isTaskPolicyCodexLaunch(request.engine, launchOptions),
        isAlive: () => ptys.get(request.termId) === ptyProcess && isLaunchedCurrent(),
        log: (message) => console.log(`${LOG_PREFIX} ${message} (terminal ${request.termId})`),
      }));
    }

    return true;
  } finally {
    // 起動コマンドを書かずに終わった起動回は、押さえた入力を解放し、初期指示を中止する。
    if (!watchHandedOff) run?.fail();
    unblockSends?.();
  }
}

// ─── HTTP API ────────────────────────────────────────────────────────────────
function startHttpApi() {
  const apiConfig = loadUserConfig();
  const apiHost = normalizeApiHost(apiConfig.apiHost);
  // 「認証を必ず要求する」設定（issue #313）。tailscale serve --bg のように apiHost が
  // 127.0.0.1 のまま外部（tailnet）へ公開されるケースに対応するためのオプトイン。
  // この認証設定は再起動後に反映するため、起動時に一度だけ読む
  // （毎リクエストで config.json を同期読みするのを避ける）。
  const requireAuthAlways = !!apiConfig.apiRequireAuthAlways;
  apiRequireAuthAlwaysRuntime = requireAuthAlways;

  // ブラウザ起点の cross-origin リクエストを弾く CSRF 対策。
  //   Origin ヘッダはブラウザが cross-origin の POST 等で必ず送る。同一オリジンの
  //   モバイルページや、curl 等の非ブラウザクライアント（Origin なし）は素通りさせ、
  //   悪意あるサイトから http://<apiHost>:13847/api/send への CSRF だけを拒否する。
  //   Host ヘッダ（apiHost が 127.0.0.1 でも Tailscale IP でも実際の接続先が入る）と
  //   Origin のホストを突き合わせ、不一致なら拒否。
  const isForbiddenOrigin = (req) => {
    const origin = req.headers.origin;
    if (!origin) return false; // 非ブラウザ or 同一オリジン GET 等 → 許可
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch (_e) {
      return true; // パース不能な Origin は拒否
    }
    return originHost !== req.headers.host;
  };

  // POST リクエスト body を読み取り、UTF-8 文字列にして onBody(body) を呼ぶ。
  //   - chunk は Buffer のまま貯めて最後に一度だけ decode する（日本語がチャンク境界で
  //     割れて文字化け→JSON 破損するのを防ぐ）。
  //   - サイズ制限はバイト数で判定し、超過したら 413 を返して破棄する（onBody は呼ばない）。
  //     onTooLarge を渡した呼び出しは、超過した時点の応答と接続の後始末を自分で行う。
  //   - timeoutMs を渡すと、受信がその時間で終わらないときに onTimeout を呼ぶ（onBody は呼ばない）。
  //   - 受信の完了・サイズ超過・時間切れ・切断は、最初の 1 つだけを扱う。
  const readJsonBody = (req, res, maxBytes, onBody, onTooLarge, { timeoutMs, onTimeout } = {}) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let timer = null;
    const settle = () => {
      if (settled) return false;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('close', settle);
      return true;
    };
    const onData = chunk => {
      if (settled) return;
      size += chunk.length; // chunk は Buffer なので length はバイト数
      if (size > maxBytes) {
        settle();
        chunks.length = 0;
        if (onTooLarge) { onTooLarge(); return; }
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'payload too large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (!settle()) return;
      Promise.resolve(onBody(Buffer.concat(chunks).toString('utf8'))).catch((error) => {
        console.error(`${LOG_PREFIX} HTTP request callback failed:`, error?.message || error);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal server error' }));
        }
      });
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('close', settle);
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (!settle()) return;
        chunks.length = 0;
        onTimeout();
      }, timeoutMs);
    }
  };

  // ─── 起動試行（issue #657。仕様は docs/specification-launch-attempts.md） ───────────────
  const LAUNCH_ATTEMPT_MAX_BODY = 1024 * 1024;
  // 「起動コマンドを書いた」か「失敗が確定した」まで応答を待つ上限。過ぎたら 202 を返す。
  const LAUNCH_ATTEMPT_RESPONSE_WAIT_MS = 10_000;
  const sendLaunchAttemptJson = (res, status, body) => {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  // 処理前の拒否（HTTP エラー）。帳簿には残らないため、同じ attemptId で送り直しても安全。
  const rejectLaunchAttempt = (res, status, code, { attemptId, message, extra } = {}) => {
    sendLaunchAttemptJson(res, status, {
      ...(attemptId ? { attemptId } : {}),
      ...(launchAttemptLedger ? { ledgerId: launchAttemptLedger.ledgerId } : {}),
      phase: launchAttempts.PHASES.REJECTED,
      error: launchAttempts.makeError(code, message),
      ...(extra || {}),
    });
  };
  // 受け付け済みの試行の状態を返す（照会のたびに受領の記録を 1 回だけ確認する）。
  // 起動コマンドを書いた・最終状態なら 200、まだなら 202。帳簿に無ければ 200 で attempt-not-found。
  const sendLaunchAttemptStatus = (res, ledger, attemptId) => {
    const record = ledger.refresh(attemptId, { paneState: launchAttemptPaneState });
    if (!record) {
      sendLaunchAttemptJson(res, 200, ledger.notFoundResponse(attemptId));
      return;
    }
    const settled = ledger.isFinal(attemptId) || ledger.isLaunchWritten(attemptId);
    sendLaunchAttemptJson(res, settled ? 200 : 202, ledger.toResponse(record));
  };
  const readLaunchAttemptBody = (req, res, onBody) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > LAUNCH_ATTEMPT_MAX_BODY) {
        aborted = true;
        rejectLaunchAttempt(res, 413, 'PAYLOAD_TOO_LARGE');
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      Promise.resolve(onBody(Buffer.concat(chunks).toString('utf8'))).catch((error) => {
        console.error(`${LOG_PREFIX} launch attempt request failed:`, error?.message || error);
        // 受け付けた後かどうか分からないため unknown（自動で送り直さない）にする。
        sendLaunchAttemptJson(res, 500, { phase: launchAttempts.PHASES.UNKNOWN, error: launchAttempts.makeError('INTERNAL_ERROR', 'internal server error') });
      });
    });
  };
  const handleLaunchAttemptRequest = (req, res, url) => {
    if (req.method === 'GET' && url.pathname.startsWith('/api/launch-attempts/')) {
      const attemptId = url.pathname.slice('/api/launch-attempts/'.length);
      if (!launchAttempts.isValidAttemptId(attemptId)) { rejectLaunchAttempt(res, 400, 'INVALID_ATTEMPT_ID'); return; }
      const ledger = getLaunchAttemptLedger();
      if (!ledger) { rejectLaunchAttempt(res, 503, 'LEDGER_UNAVAILABLE', { attemptId }); return; }
      sendLaunchAttemptStatus(res, ledger, attemptId);
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/api/launch-attempts') {
      sendLaunchAttemptJson(res, 405, { error: 'method not allowed' });
      return;
    }
    if (isForbiddenOrigin(req)) { rejectLaunchAttempt(res, 403, 'FORBIDDEN_ORIGIN'); return; }
    readLaunchAttemptBody(req, res, async (body) => {
      let parsed;
      try { parsed = JSON.parse(body); } catch (_) { rejectLaunchAttempt(res, 400, 'INVALID_JSON'); return; }
      const validated = launchAttempts.validateLaunchAttemptRequest(parsed, {
        validateCodexLaunchOptions,
        isValidModelForEngine,
        isDirectory: (dir) => { try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; } },
      });
      if (!validated.ok) {
        rejectLaunchAttempt(res, 400, validated.error.code, { attemptId: validated.attemptId, message: validated.error.message });
        return;
      }
      const { request } = validated;
      const { attemptId } = request;
      const ledger = getLaunchAttemptLedger();
      if (!ledger) { rejectLaunchAttempt(res, 503, 'LEDGER_UNAVAILABLE', { attemptId }); return; }
      // 同じ attemptId の送り直しは、ペインを作らず今の状態を返す。本文や起動オプションが違えば 409。
      const respondToExisting = (matched) => {
        if (matched.status === 'existing') { sendLaunchAttemptStatus(res, ledger, attemptId); return true; }
        if (matched.status === 'conflict') { rejectLaunchAttempt(res, 409, 'ATTEMPT_CONFLICT', { attemptId }); return true; }
        if (matched.status === 'expired') { rejectLaunchAttempt(res, 409, 'ATTEMPT_EXPIRED', { attemptId }); return true; }
        return false;
      };
      if (respondToExisting(ledger.match(request))) return;
      const blockedReason = () => {
        if (ptyShutdownGate.isPaneCreationBlocked()) return 'APP_SHUTTING_DOWN';
        if (!win || win.isDestroyed()) return 'WINDOW_UNAVAILABLE';
        return null;
      };
      if (blockedReason()) { rejectLaunchAttempt(res, 503, blockedReason(), { attemptId }); return; }
      if (!launchAttempts.isSupportedLaunchShell(resolvePaneShell())) { rejectLaunchAttempt(res, 400, 'UNSUPPORTED_SHELL', { attemptId }); return; }
      const policyCheck = resolveCodexLaunchOptions('codex', {
        approvalPolicy: request.options.approvalPolicy,
        sandboxMode: request.options.sandboxMode,
        codexPolicy: request.options.codexPolicy,
      }, { dryRun: true, cwd: request.options.cwd });
      if (!policyCheck.ok) { rejectLaunchAttempt(res, 503, 'CODEX_POLICY_UNAVAILABLE', { attemptId, message: policyCheck.error }); return; }
      const gate = await runGitHubReachabilityGate(policyCheck, { check: githubReachabilityCheck, proceed: async () => ({ ok: true }) });
      if (!gate.ok) {
        rejectLaunchAttempt(res, 503, 'GITHUB_UNREACHABLE', { attemptId, extra: gate.githubReachability ? { githubReachability: gate.githubReachability } : {} });
        return;
      }
      // 到達確認を待つ間に、終了処理が始まった・同じ attemptId が受け付け済みになった場合に備えて確かめ直す。
      if (blockedReason()) { rejectLaunchAttempt(res, 503, blockedReason(), { attemptId }); return; }
      // 1〜2. メモリ上の帳簿で照合・登録し、受け付けの記録を保存する（同期処理で、間に await を挟まない）。
      const accepted = ledger.accept(request);
      if (respondToExisting(accepted)) return;
      if (accepted.status === 'full') { rejectLaunchAttempt(res, 503, 'LEDGER_FULL', { attemptId }); return; }
      if (accepted.status !== 'accepted') { rejectLaunchAttempt(res, 503, 'LEDGER_UNAVAILABLE', { attemptId }); return; }
      // 3. ペインを作る（画面側の新規ペイン作成と同じ経路）。作成の失敗は rejected として帳簿に残す。
      const requestId = String(nextNewPaneRequestId++);
      const callbackTimer = setTimeout(() => {
        pendingNewPaneCallbacks.delete(requestId);
        ledger.markNotLaunched(attemptId, 'PANE_CREATION_TIMEOUT');
      }, launchAttempts.PANE_CREATION_TIMEOUT_MS);
      pendingNewPaneCallbacks.set(requestId, (result) => {
        clearTimeout(callbackTimer);
        // terminal:create まで届かずに失敗した（画面側の起動待ちなど）ものは、ここで rejected にする。
        if (result.error) ledger.markNotLaunched(attemptId, 'PANE_CREATION_FAILED');
      });
      const payload = {
        requestId,
        cwd: request.options.cwd,
        noClaude: false,
        engine: 'codex',
        createdByAutomation: true,
        codexPolicy: request.options.codexPolicy,
        launchAttemptId: attemptId,
      };
      if (typeof request.options.approvalPolicy === 'string') payload.approvalPolicy = request.options.approvalPolicy;
      if (typeof request.options.sandboxMode === 'string') payload.sandboxMode = request.options.sandboxMode;
      if (typeof request.options.model === 'string') payload.model = request.options.model;
      if (typeof request.options.stashed === 'boolean') payload.stashed = request.options.stashed;
      try {
        win.webContents.send('terminal:request-new-pane', payload);
      } catch (_error) {
        clearTimeout(callbackTimer);
        pendingNewPaneCallbacks.delete(requestId);
        ledger.markNotLaunched(attemptId, 'PANE_CREATION_FAILED');
      }
      await ledger.waitForLaunchOutcome(attemptId, LAUNCH_ATTEMPT_RESPONSE_WAIT_MS);
      sendLaunchAttemptStatus(res, ledger, attemptId);
    });
  };

  // 相談ルームの入口（issue #825・#826）。トークンは再発行で変わるため、呼ぶたびに読む。
  const roomHttp = require('./utils/residentRoomHttp').createRoomHttp({ room: residentRoom, listDefinitions: listResidentNames, getToken: () => API_TOKEN, isForbiddenOrigin, readJsonBody, notificationRefs: roomPushRefs });

  httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${API_PORT}`);
    const authRequired = shouldRequireAuth({
      actualHost: apiServerRuntimeStatus.actualHost,
      requireAlways: requireAuthAlways,
    });

    // ─── Host 許可リストゲート（issue #322）──────────────────────────────────
    // DNS リバインディングで Origin と Host が攻撃者の名前のまま一致する経路を防ぐ。
    // 認証免除ルートや初回登録経路も含む全リクエストが入口のこの 1 か所を通るよう、
    // トークン登録の分岐と認証ゲートのどちらよりも前で確認する。許可リスト照合は
    // 認証不要な構成でのみ行い、認証必須なら Host の形式だけを検証して認証側で守る。
    if (!isAllowedApiHost({
      hostHeader: req.headers.host,
      apiHost,
      actualHost: apiServerRuntimeStatus.actualHost,
      authRequired,
    })) {
      console.warn(`${LOG_PREFIX} 403 ${req.method} ${url.pathname} from ${req.socket?.remoteAddress || 'unknown'} (forbidden host)`);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden host' }));
      return;
    }

    // GET /?token=<トークン> または GET /index.html?token=<トークン>
    // （issue #313・スマホ初回登録経路）
    //   トークン付きの初回登録用 URL を開いたときだけの特別経路。以下の認証ゲートより
    //   前に分岐する必要がある（このリクエスト自体はまだ Cookie を持っていないため）。
    //   正しいトークンなら Cookie を発行し、トークンを取り除いた `/` へリダイレクトする
    //   （ブックマーク・履歴にトークンが残らないようにするため）。`/index.html` も
    //   同じ経路として扱わないと、そちらで開かれた場合に登録が成立せず、アドレスバーに
    //   トークンが残ったままになってしまう（PR #315 レビュー指摘）。
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('token')) {
      const providedToken = url.searchParams.get('token') || '';
      const registration = evaluateTokenRegistration(providedToken, API_TOKEN);
      if (registration.authorized) {
        res.setHeader('Set-Cookie', buildAuthCookieHeader(API_TOKEN));
        res.writeHead(302, { Location: registration.redirectLocation });
        res.end();
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
      }
      return;
    }

    // /api/resident-room/*（issue #825）— スマホ画面の相談ルーム。認証は共通の認証ゲートではなく中の処理が持ち、
    // パスとメソッドによらず、最初に登録済みの端末かどうかを確かめる（登録が無ければ 403）。
    if (url.pathname.startsWith('/api/resident-room/')) {
      roomHttp(req, res, url);
      return;
    }

    // ─── 認証ゲート（issue #313）───────────────────────────────────────────────
    //   全リクエストを対象に、入口のここ 1 か所だけで認証を確認する。ルートごとに
    //   同じチェックをコピーすると、新しい API を追加した時に入れ忘れる事故が起きる
    //   ため（既存の CSRF 対策 isForbiddenOrigin が実際にそうなっている）、認証は
    //   ここへ集約する。判定は「設定ファイルの値」ではなく「実際に待ち受けに成功した
    //   アドレス」（apiServerRuntimeStatus.actualHost）で行う（issue #313 必須条件）。
    //   isAuthExemptPath に載っている経路（GET /api/health と、ページ本体を構成する
    //   静的ファイル）は免除する。「免除はここだけ」という前提を isAuthExemptPath 側の
    //   1 か所（と対応するテスト）に集約しているため、ここでは分岐を増やさない。
    //   免除されたページ本体はこの後の通常ルーティングでそのまま配信されるが、
    //   データを返す /api/* はここで弾かれない限りすべて認証対象のまま。
    if (!isAuthExemptPath(req.method, url.pathname) && authRequired) {
      if (!isAuthorizedRequest(req, API_TOKEN)) {
        console.warn(`${LOG_PREFIX} 401 ${req.method} ${url.pathname} from ${req.socket?.remoteAddress || 'unknown'}`);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      // 認証成功のたびに Cookie の有効期限を付け直す（ローリング更新・365日）。
      // Cookie 経由（スマホのブラウザ）で通った場合だけ付け直す。Authorization ヘッダ
      // 経由（curl・オーケストレーター等）にまで Set-Cookie を返すと、レスポンスヘッダを
      // ログするツールにトークンが平文で残りうるため、Cookie 認証時に限定する。
      if (shouldRefreshAuthCookie(req, API_TOKEN)) {
        res.setHeader('Set-Cookie', buildAuthCookieHeader(API_TOKEN));
      }
    }

    // 非 loopback は共通認証ゲート、全接続は Origin と起動ごとの epoch で照合する。
    if (req.method === 'POST' && url.pathname === '/api/background-work') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      let body = '';
      req.on('data', chunk => { body += chunk; if (body.length > 65536) req.destroy(); });
      req.on('end', () => {
        let accepted = false;
        try { accepted = backgroundWork.recordHookEvent(JSON.parse(body)); } catch (_) {}
        res.writeHead(accepted ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: accepted }));
      });
      return;
    }

    // 既存の認証規則に従う能力照会（ループバックは認証不要）。子プロセスで検証する。
    if (req.method === 'GET' && url.pathname === '/api/codex-task-capabilities') {
      getProtectedSyncCapabilitiesAsync().then((protectedSync) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // launchAttempts: 起動試行の API（issue #657）の契約の版・受け付けるエージェント・本文の上限・受領判定の方式・帳簿の識別子。
        res.end(JSON.stringify({ capabilities: { protectedSync, launchAttempts: launchAttempts.describeLaunchAttemptCapability(getLaunchAttemptLedger()), restartAgentResume: resumeConversation.describeRestartAgentResumeCapability() } }));
      }).catch(() => {
        // 例外メッセージにはパスが含まれうるため、固定の理由だけを返す。
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ capabilities: { protectedSync: {
          available: false, reason: 'write-restricted execution is not available', targets: PROTECTED_SYNC_TARGETS,
        }, launchAttempts: launchAttempts.describeLaunchAttemptCapability(getLaunchAttemptLedger()), restartAgentResume: resumeConversation.describeRestartAgentResumeCapability() } }));
      });
      return;
    }

    // GET /api/health
    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(buildHealthResponse(INSTANCE_ID)));
      return;
    }

    // GET /  — スマホ等から状態確認・応答するモバイルページ
    //   tailscale serve 等で 127.0.0.1:13847 を tailnet に公開して使う想定。
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      fs.readFile(path.join(RESOURCE_ROOT, 'renderer', 'mobile.html'), (err, data) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'mobile page not found' }));
          return;
        }
        // CSP（issue #324）。mobile.html は HTTP 配信なので、renderer/index.html の
        // <meta> ではなく実際のレスポンスヘッダーで指定できる（本来こちらが正で、
        // <meta> では無視される frame-ancestors もここでは持たせられる）。
        // index.html 側の script-src も 'self' のみで追加許可は無く、この点は
        // 両者で違いは無い（mobile.js 等はこのサーバーが同一オリジンの絶対パスで
        // 配信するため、xterm 実体のような file:// 越しの読み込みが発生しない）。
        // connect-src だけは index.html の 'none' と異なり 'self' にしている:
        // mobile.js が /api/states・/api/widgets・/api/send 等へ同一オリジン fetch する
        // （ポーリング描画・ペイン操作の実体）ため、'none' にすると画面が壊れる。
        // 文字列の組み立ては utils/csp.js の buildMobileCsp() へ切り出し、単体テスト
        // （タイプミス・ディレクティブの脱落）と e2e（実レスポンスヘッダーの検証）の
        // 両方から固定している。
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': buildMobileCsp(),
        });
        res.end(data);
      });
      return;
    }

    // GET /mobile.css・/shared.css・宣言的ウィジェットの共有 UMD・/mobile.js・
    // Service Worker（/sw.js）・Web App Manifest（/manifest.webmanifest）・
    // アイコン（/icons/icon-*.png）— mobile.html は静的ファイルサーバーではないため、
    // これらを明示的に配信する。配信対象・Content-Type・Cache-Control は
    // utils/staticRoutes.js の STATIC_FILES を正とする（安藤のセキュリティレビュー
    // 指摘・LOW-9: 「配信する表」と utils/apiAuth.js の「認証を免除する集合」が別々の
    // 2つのリストになっていると、新しいファイルを追加する際に片方だけ書き足す事故が
    // 起こりうるため、両方がこの1つの表を参照するようにした）。
    if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_FILES, url.pathname)) {
      const entry = STATIC_FILES[url.pathname];
      fs.readFile(resolveStaticFilePath(RESOURCE_ROOT, entry), (err, data) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'static file not found' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': entry.contentType,
          'Cache-Control': entry.cacheControl || 'no-store',
        });
        res.end(data);
      });
      return;
    }

    // GET /api/push-public-key（issue #396）— モバイルページが PushManager.subscribe() の
    // applicationServerKey に渡す VAPID 公開鍵。公開鍵自体は秘密情報ではないが、他の
    // データ系 /api/* と同じく認証必須のままにする（一貫性のため。この 1 か所だけ免除する
    // 理由が無い）。ensurePushReady() が false（VAPID 鍵の用意に失敗した。安藤のセキュリティ
    // レビュー指摘・HIGH-1）の場合は 503 を返し、通知機能だけが使えないことを伝える。
    if (req.method === 'GET' && url.pathname === '/api/push-public-key') {
      if (!ensurePushReady()) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'push notifications unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ publicKey: vapidKeys.publicKey }));
      return;
    }

    // POST /api/push-subscribe  { subscription: { endpoint, keys: { p256dh, auth } } }
    //   — モバイルページが「通知を受け取る」を押し、PushManager.subscribe() で得た購読情報を
    //   登録する（issue #396）。既存の更新系 API と同じ CSRF 対策（isForbiddenOrigin）と
    //   認証（この関数より上のグローバル認証ゲート）を必須にする。
    if (req.method === 'POST' && url.pathname === '/api/push-subscribe') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      // VAPID 鍵が用意できない状態で登録しても送信できないため、先に確認する
      // （安藤のセキュリティレビュー指摘・HIGH-1）。
      if (!ensurePushReady()) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'push notifications unavailable' }));
        return;
      }
      readJsonBody(req, res, 10 * 1024, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch (_e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          return;
        }
        const normalized = normalizeSubscription(parsed && parsed.subscription);
        if (!normalized) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid subscription' }));
          return;
        }
        // ページを開いたときの再確認（refresh）は、本体にある同じ宛先へ世代を付けるだけで、宛先を作らない。
        if (parsed.refresh === true) {
          const next = reconfirmSubscription(pushSubscriptions, normalized,
            isRegisteredDevice(req, API_TOKEN) ? deriveRegistrationGeneration(API_TOKEN) : '');
          if (next !== pushSubscriptions) {
            pushSubscriptions = next;
            savePushSubscriptions(pushSubscriptions);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        // 保存件数の上限（安藤のセキュリティレビュー指摘・MEDIUM-4）。既存 endpoint の
        // 更新（置き換え）は上限に関わらず常に許可する（canAddSubscription 参照）。
        if (!canAddSubscription(pushSubscriptions, normalized.endpoint)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'too many subscriptions' }));
          return;
        }
        // 登録の世代は、ここでは付けない（本文の値は normalizeSubscription が落とす）。
        // 相談ルームの通知の宛先にするのは、ページが上の refresh で確かめた後。
        pushSubscriptions = upsertSubscription(pushSubscriptions, normalized);
        savePushSubscriptions(pushSubscriptions);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    // POST /api/push-unsubscribe  { endpoint: "https://..." }
    //   — モバイルページの「停止」ボタン。指定した endpoint の購読情報を削除する（issue #396）。
    //   存在しない endpoint を指定してもエラーにはしない（既に削除済み・他端末のものでも
    //   冪等に成功扱いにする。呼び出し元は自分の subscription の unsubscribe() 成否だけを見る）。
    if (req.method === 'POST' && url.pathname === '/api/push-unsubscribe') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      readJsonBody(req, res, 10 * 1024, (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch (_e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          return;
        }
        const endpoint = typeof parsed?.endpoint === 'string' ? parsed.endpoint : '';
        if (!endpoint) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'endpoint required' }));
          return;
        }
        pushSubscriptions = removeSubscriptionByEndpoint(pushSubscriptions, endpoint);
        savePushSubscriptions(pushSubscriptions);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    // フックまたは起動帳簿で紐付いた現世代だけを読む。クライアントのパス指定は受け取らない。
    if (req.method === 'GET' && url.pathname === '/api/mobile-chat') {
      const query = parseMobileChatQuery(url.searchParams);
      if (!query) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'invalid query' }));
        return;
      }
      const generation = agentGenerations.get(query.termId);
      const owner = ptys.has(query.termId) && generation != null
        ? backgroundWork.getSession(query.termId, generation) : null;
      const codexOwner = !owner && ptys.has(query.termId) && generation != null
        ? getLaunchAttemptLedger()?.findSessionForPane(query.termId, generation) : null;
      let codexFile = null;
      if (codexOwner) {
        // 帳簿にある専用 CODEX_HOME の sessions の形と実体を確認する。
        const expected = path.join(codexOwner.codexHome, 'sessions');
        try {
          if (await isTaskCodexSessionsDir(DATA_DIR, expected)) codexFile = await findCodexSessionFile(codexOwner.session, [expected]);
        } catch (_e) { codexFile = null; }
      }
      const page = owner ? readMobileChatPage({ ...owner, before: query.before, after: query.after, view: query.view })
        : codexFile ? readMobileChatPage({ session: codexOwner.session, codexFile, before: query.before, after: query.after, view: query.view }) : null;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(page ? { available: true, generation, session: owner ? owner.session : codexOwner.session, ...page } : { available: false }));
      return;
    }

    // GET /api/states
    if (req.method === 'GET' && url.pathname === '/api/states') {
      // usage（issue #69）はモバイルページの既存ポーリングに相乗りで additive に追加する。
      // issue #73 で公式 API（source:'oauth'）主・トランスクリプト（source:'transcript'）従の
      // 統一構造になった。oauth 取得は非同期（main 側 60s TTL キャッシュ済み）のため、
      // ここだけ Promise を待ってからレスポンスする。失敗時は usage: null（後方互換）。
      //
      // codexUsage（issue #218）も同様に additive に追加する。PC 版サイドバーと同じ
      // getCodexUsageUnified() の統一構造を返し、モバイルでも Codex 使用量カードを描画する。
      // usage と並行取得（Promise.all）し、片方が失敗しても他方に影響させない。失敗時は
      // codexUsage: null（後方互換）。showCodexUsage=false のときは main 側で null が返る。
      Promise.all([
        Promise.resolve(getUsageUnified()).catch(() => null),
        Promise.resolve(getCodexUsageUnified()).catch(() => null),
      ]).then(([usage, codexUsage]) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
          updatedAt: new Date().toISOString(),
          terminals: getPublicPaneStates(),
          usage,
          codexUsage,
          version: require('./package.json').version,
          appTitle: APP_TITLE,
        }));
      });
      return;
    }

    // GET /api/transcript-evidence?termId=<ペイン番号>&token=<UUID>&since=<エポックミリ秒>（issue #417）
    //   指示文に埋め込んだ識別子（token）が、そのペインの Claude Code の会話記録に
    //   since 以降のユーザー発話として現れたかを 1 回だけ確認して即答する（待ち合わせはしない）。
    //   応答は 200 { result: "delivered"|"pending"|"unknown", reason? }。会話記録の中身・
    //   ファイルパスは返さず、ログにも出さない。形式不正（since が 24 時間より前・未来を含む）は 400。
    //   存在しない termId は 404 にせず 200 { result: "unknown", reason: "pane-not-found" }（404 は呼び出し側
    //   vk-orchestrator が「この API を持たない古い版」とみなす約束のため）。同じペインの照合中は reason: "busy"。
    //   認証は上の認証ゲートが担う（免除リストには入れない）。GET のため CSRF 対策
    //   （isForbiddenOrigin）は他の GET API と同じく掛けない。
    //   ペインの作業ディレクトリ・エンジンは renderer が terminal:report-states で報告した
    //   最新値（cwd は OSC 7 で追従した実際の作業ディレクトリ）を使う。照合は utils/transcriptEvidence.js。
    if (req.method === 'GET' && url.pathname === '/api/transcript-evidence') {
      buildTranscriptEvidenceResponse({
        searchParams: url.searchParams,
        paneExists: (termId) => ptys.has(termId),
        getPaneState: (termId) => {
          const entry = Object.values(cachedStates || {}).find((s) => s && String(s.termId) === termId);
          return entry ? { cwd: entry.cwd, engine: entry.engine } : undefined;
        },
      }).then(({ status, body }) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      }).catch(() => {
        // 例外メッセージにはパスが含まれうるためログへ出さない。
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ result: 'unknown', reason: 'transcript-unreadable' }));
      });
      return;
    }

    // GET /api/widgets
    //   モバイルページ向けに宣言的ウィジェット（tasks-widget.json）の中継ペイロードを返す。
    //   ステータス遷移・ラベル・確認文言などの語彙は持たず、サニタイズ済みの宣言をそのまま返す。
    if (req.method === 'GET' && url.pathname === '/api/widgets') {
      const config = loadUserConfig();
      const filePath = normalizeTasksWidgetFile(config);
      let payload = widgetPayload;
      if (!payload || filePath !== widgetFilePath) {
        const widget = filePath ? readWidgetFromFile(filePath).widget : null;
        payload = buildWidgetPayload(widget);
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(payload));
      return;
    }

    // POST /api/send  { termId: "1", input: "y" }
    if (req.method === 'POST' && url.pathname === '/api/send') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const MAX_BODY = 10 * 1024; // 10KB
      readJsonBody(req, res, MAX_BODY, (body) => {
        let releaseReservation = () => {}; // 想定外の例外でも、送信の予約を残さない。
        try {
          const parsed = JSON.parse(body);
          const { termId, input } = parsed;
          if (!termId || typeof input !== 'string') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'termId and input required' }));
            return;
          }
          const sendMessage = termId => (residentRuntime?.handoff.reserveSend(String(termId)) || null);
          // 常駐エージェントの引き継ぎ（#731）: 段階 2/2 の間は溜めずに 409 を返す。段階 1/2 の入力は取りやめのきっかけとして覚える。
          // 本文と Enter を 1 つの送信として予約し、終わるまで、引き継ぎの開始・デスクトップの送信が割り込まないようにする。
          // 依頼の貼り付け中は、取りやめを記録したうえで、貼り付けの後始末が済むのを待ってから元の CLI へ渡す（依頼を除けたか確かめられなかったときは渡さない）。
          const refuseInProgress = (message) => {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'resident-handoff-in-progress', message }));
          };
          const refuseLaunching = () => {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'agent-launch-in-progress', message: '送信できませんでした。このペインでは AI を起動しているところです。少し待ってから、もう一度送ってください。' }));
          };
          const IN_PROGRESS_MESSAGE = '常駐エージェントが会話を引き継いでいる間は送れません。済んでからもう一度送ってください。';
          const dispatch = (reservation) => {
            try {
              if (reservation?.reason === 'restarting') {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'resident-restart-in-progress', message: '常駐エージェントを起動し直しています。数秒待ってから、もう一度送ってください。' }));
                return;
              }
              if (reservation && reservation.ok !== true) { refuseInProgress(IN_PROGRESS_MESSAGE); return; }
              // 常駐エージェントの送信（paneSend）と重ならないよう、本文と Enter を書き終えるまでを送信中として覚える。
              // paneSend が送信中の宛先へは、何も書き込まず、待たせずに 409 を返す（呼び出し側が送り直せるよう、予約と引き継ぎの預かりも外す）。
              // 起動を始めようとしているペインは、新しい送信を受け付けない。
              if (externalSends.isBlocked(String(termId))) {
                try { reservation?.release(); } catch (releaseError) { console.warn('Resident send release:', releaseError.message); }
                refuseLaunching();
                return;
              }
              const endExternalSend = externalSends.begin(String(termId));
              if (!endExternalSend) {
                try { reservation?.release(); } catch (releaseError) { console.warn('Resident send release:', releaseError.message); }
                res.writeHead(409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'pane-send-in-progress', message: 'このペインには、常駐エージェントなどからの送信が進行中です。数秒待ってから、もう一度送ってください。' }));
                return;
              }
              releaseReservation = () => { endExternalSend(); try { reservation?.release(); } catch (releaseError) { console.warn('Resident send release:', releaseError.message); } };
              // AI の起動の準備中は、起動コマンドとつながらないように何も書かない（issue #843）。
              if (paneLaunchRuns.isReserved(ptys.get(String(termId)))) { releaseReservation(); refuseLaunching(); return; }
              residentRuntime?.handoff.noteUserInput(String(termId), input);
              const conditionalRequest = validateConditionalEnterRequest(parsed);
              if (conditionalRequest.conditional) {
                if (!conditionalRequest.ok) {
                  releaseReservation();
                  res.writeHead(400, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ error: conditionalRequest.error }));
                  return;
                }
                const result = conditionalTerminalInput.writeEnter(conditionalRequest.request, {
                  getPty: (id) => ptys.get(id),
                  getGeneration: (id) => agentGenerations.get(id),
                });
                releaseReservation();
                if (!result.ok) {
                  const status = result.reason === 'pane-not-found' ? 404 : (result.reason === 'input-failed' ? 500 : 409);
                  res.writeHead(status, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({
                    error: result.reason,
                    ...(result.currentGeneration !== undefined ? { currentGeneration: result.currentGeneration } : {}),
                  }));
                  return;
                }
                userInputRevisions.note(termId, '\r');
                if (win && !win.isDestroyed()) {
                  win.webContents.send('terminal:auto-input', termId);
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, termId: String(termId) }));
                return;
              }
              const p = ptys.get(String(termId));
              if (!p) {
                releaseReservation();
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `terminal ${termId} not found` }));
                return;
              }
              // 認証済みの自動化経路は確認画面より先に入力しうるため、信頼確認の監視を止めない。
              // 「本文 + 末尾 Enter」を 1 リクエストで受け取った場合は、本文と Enter を
              // 別々の write に分割して送る（まとめて送ると Claude Code が末尾 \r を
              // ペーストの改行として吸収し Enter 確定にならないため。SEND_ENTER_SPLIT_DELAY_MS 参照）。
              userInputRevisions.note(termId, input);
              const trailingNewline = input.match(/[\r\n]+$/);
              const hasBodyBeforeNewline = trailingNewline && input.length > trailingNewline[0].length;
              if (hasBodyBeforeNewline) {
                const bodyPart = input.slice(0, input.length - trailingNewline[0].length);
                const sentGeneration = agentGenerations.get(String(termId)); // 本文を書いた時点の CLI の世代。
                p.write(bodyPart);
                // 本文と Enter は 1 つの送信。Enter まで書けたときだけ成功を返す（予約が引き継ぎの開始を止めているため、待つ間に Enter を取りやめない）。
                setTimeout(() => {
                  let enterSent = false;
                  // 待機中にターミナルが閉じられている可能性があるので、同じ端末か再確認する。
                  // 同じ PTY で、CLI の世代も同じときだけ送る（同じ PTY のまま CLI が起動し直された場合に、別の CLI へ Enter を送らない）。
                  // 本文を書いたあとに常駐の AI が終了して起動し直しになったら、Enter を送らない（本文がシェルで実行されるため）。
                  if (ptys.get(String(termId)) === p && agentGenerations.get(String(termId)) === sentGeneration
                    && !paneLaunchRuns.isReserved(p)
                    && residentRuntime?.handoff.isRestarting(String(termId)) !== true) {
                    try { p.write(trailingNewline[0]); enterSent = true; } catch (writeError) { console.warn('Send Enter failed:', writeError.message); }
                  }
                  releaseReservation();
                  if (win && !win.isDestroyed()) win.webContents.send('terminal:auto-input', termId);
                  res.writeHead(enterSent ? 200 : 409, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify(enterSent ? { ok: true, termId } : { error: 'enter-not-sent', message: '本文は送りましたが、Enter を送れませんでした。会話を確かめてください。' }));
                }, SEND_ENTER_SPLIT_DELAY_MS);
                return;
              }
              p.write(input);
              releaseReservation();
              // renderer に通知（バッジ表示用）
              if (win && !win.isDestroyed()) {
                win.webContents.send('terminal:auto-input', termId);
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, termId }));
            } catch (e) {
              releaseReservation();
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid JSON' }));
            }
          };
          const first = sendMessage(termId);
          if (first && first.reason === 'requesting-summary') {
            first.settled.then((status) => {
              if (status === 'unconfirmed') { refuseInProgress('引き継ぎの依頼が入力欄に残っているか確認できないため、送れません。会話の入力欄を確かめてください。'); return; }
              dispatch(sendMessage(termId));
            }).catch(() => { if (!res.headersSent) refuseInProgress(IN_PROGRESS_MESSAGE); });
            return;
          }
          dispatch(first);
        } catch (e) {
          releaseReservation();
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
        }
      });
      return;
    }

    // POST /api/widgets/command  { action, taskId, to, expected }
    //   宣言に載っていたコマンド断片をそのまま受け取り、契約 allowlist で検証してから
    //   id / requestedAt を付与し commands.jsonl へ追記する（サイドバー IPC widgets:command と同経路）。
    if (req.method === 'POST' && url.pathname === '/api/widgets/command') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      readJsonBody(req, res, 10 * 1024, async (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch (_e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          return;
        }
        const result = await submitWidgetCommand(parsed);
        res.writeHead(widgetCommandHttpStatus(result), { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.ok ? result : { ok: false, error: result.error }));
      });
      return;
    }

    // POST /api/set-title  { termId: "1", title: "タスク名", url?: "https://...", prUrl?: "https://...", prMerged?: true, waitingMerge?: true }
    //   — ペイン上部のタスクタイトル行に表示する文字列を設定。
    //   空文字や null を title に指定するとタイトル行を非表示に戻す。
    //   url を指定するとタイトル全体をリンク化（クリックで OS の既定ブラウザで開く）。
    //   url を省略すると URL なし扱い、空文字 "" を渡すと既存 URL をクリアする扱い。
    //   url は http(s): スキームのみ許可・new URL() で parse 可能・2048 文字以内の制約あり。
    //   title と url はペアで都度送る置換セマンティクス（patch ではない）。
    //   prUrl（issue #44）: タイトル右側の独立した [ PR ↗ ] ボタンに紐づける URL。
    //   省略 → PR ボタンなし扱い、空文字 "" → 既存 prUrl をクリア。
    //   バリデーションは url と同一規約（http(s):・2048 文字以内・new URL() parse 可）。
    //   prMerged: PR ボタンをマージ済み表示にする真偽値。厳密な true のみ true、それ以外は false。
    //   waitingMerge（issue #363）: PR ボタンをマージ待ち表示（青）にする真偽値。フィールド名は
    //   送信側（vk-orchestrator#389）の実装に合わせている（`prWaitingMerge` ではない）。
    //   prMerged と同じく厳密な true のみ true、それ以外（false・未指定・文字列 "true" 等）は false。
    //   prMerged と waitingMerge が同時に true で来た場合は prMerged を優先する
    //   （マージ済みが最終状態のため）。未指定が false に倒れることで、Orchestrator 経由でない
    //   ペイン・古い Orchestrator からのリクエストは「PR が出ただけ（灰）」表示になる（後方互換）。
    //   paneNote（issue #536）: ペインのラベルに「見守り中」(watching) / 「完了」(done) を出す。
    //   'watching' / 'done' / null のみ受理し、それ以外・型違いは無視する。項目を送らなかった場合は
    //   現在値を変えない（古い Orchestrator からのリクエストでも壊れない）。null で明示的に消す。
    //   title が変わり、かつ paneNote が送られなかった場合は、別のタスクに移ったとみなして
    //   renderer 側で消す（解決ロジックは renderer/statusPresentation.js の resolvePaneNote）。
    if (req.method === 'POST' && url.pathname === '/api/set-title') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const MAX_BODY = 10 * 1024;
      readJsonBody(req, res, MAX_BODY, (body) => {
        try {
          const parsed = JSON.parse(body);
          const termId = parsed?.termId != null ? String(parsed.termId) : '';
          if (!termId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'termId required' }));
            return;
          }
          if (!ptys.has(termId)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `terminal ${termId} not found` }));
            return;
          }
          const title = typeof parsed?.title === 'string' ? parsed.title : '';

          // url / prUrl の共通バリデーション。
          //   - フィールド未指定（undefined）→ 後方互換のため URL なし扱い（空文字を送る）
          //   - 空文字 "" / null → クリア扱い（renderer 側で対応フィールドをクリア）
          //   - それ以外 → 文字列必須、長さ 2048 以内、new URL() parse 必須、http(s): のみ
          //
          // フィールド名（'url' / 'prUrl'）はエラーメッセージにも反映するため引数で受け取る。
          // 戻り値:
          //   { ok: true, value: string } バリデーション成功（value はそのままレンダラに渡す文字列）
          //   { ok: false, error: string } バリデーション失敗（error は 400 で返すエラーメッセージ）
          //   { ok: true, missing: true } フィールド未指定（このときは value を使わない）
          const validateUrlField = (raw, fieldName) => {
            if (raw === '' || raw == null) {
              return { ok: true, value: '' };
            }
            if (typeof raw !== 'string') {
              return { ok: false, error: `${fieldName} must be a string` };
            }
            if (raw.length > 2048) {
              return { ok: false, error: `${fieldName} too long (max 2048 chars)` };
            }
            let parsedUrl;
            try {
              parsedUrl = new URL(raw);
            } catch (_e) {
              return { ok: false, error: `invalid ${fieldName}` };
            }
            if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
              return { ok: false, error: `${fieldName} must be http(s)` };
            }
            return { ok: true, value: raw };
          };

          let urlValue = '';
          if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'url')) {
            const r = validateUrlField(parsed.url, 'url');
            if (!r.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: r.error }));
              return;
            }
            urlValue = r.value;
          }

          // prUrl（issue #44）: 独立した PR ボタン用 URL。url と同一規約。
          let prUrlValue = '';
          if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'prUrl')) {
            const r = validateUrlField(parsed.prUrl, 'prUrl');
            if (!r.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: r.error }));
              return;
            }
            prUrlValue = r.value;
          }
          const prMergedValue = parseStrictBoolFlag(parsed?.prMerged);
          // waitingMerge（issue #363）: prMerged と同じく厳密な true のみ true。
          // 文字列 "true" や false・未指定はすべて false に倒す（後方互換の担保）。
          const waitingMergeValue = parseStrictBoolFlag(parsed?.waitingMerge);

          // paneNote（issue #536）: 項目が無い・不正値のときは provided: false で現在値を保つ。
          const paneNoteUpdate = parsePaneNoteUpdate(parsed);

          if (win && !win.isDestroyed()) {
            win.webContents.send('terminal:title', termId, title, urlValue, prUrlValue, prMergedValue, waitingMergeValue, paneNoteUpdate);
          } else {
            // ウィンドウを閉じている間の更新は、作り直したウィンドウへ戻す並びの記録へ反映する（issue #649）。
            lastPaneLayout = applyTitleUpdateToLayout(lastPaneLayout, termId, {
              title, url: urlValue, prUrl: prUrlValue, prMerged: prMergedValue, waitingMerge: waitingMergeValue, paneNoteUpdate,
            }, resolvePaneNote);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true, termId, title, url: urlValue, prUrl: prUrlValue, prMerged: prMergedValue, waitingMerge: waitingMergeValue,
            // 受理した場合だけ返す（送られていない・無視した場合は項目を出さない）。
            ...(paneNoteUpdate.provided ? { paneNote: paneNoteUpdate.value } : {}),
          }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
        }
      });
      return;
    }

    // POST /api/set-status  { termId: "1", waiting: true }
    //   — オーケストレーター等の外部権威が、そのペインの入力待ち状態を明示設定する。
    //   waiting: true で外部権威フラグを立て、waiting: false で解除する。
    //   ローカル PTY 検知とは別レイヤーとして renderer 側で OR 合流し、自動入力・再描画では解除しない。
    //   termId は必須、waiting は真偽値のみ許可する（文字列 "true" 等は 400）。
    if (req.method === 'POST' && url.pathname === '/api/set-status') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const MAX_BODY = 10 * 1024;
      readJsonBody(req, res, MAX_BODY, (body) => {
        try {
          const parsed = JSON.parse(body);
          const termId = parsed?.termId != null ? String(parsed.termId) : '';
          if (!termId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'termId required' }));
            return;
          }
          if (!ptys.has(termId)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `terminal ${termId} not found` }));
            return;
          }
          if (typeof parsed?.waiting !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'waiting must be a boolean' }));
            return;
          }
          if (Object.hasOwn(parsed, 'suppressWaiting') && typeof parsed.suppressWaiting !== 'boolean') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'suppressWaiting must be a boolean' }));
            return;
          }
          const waiting = parsed.waiting;
          const patch = { externalWaiting: waiting };
          if (Object.hasOwn(parsed, 'suppressWaiting')) patch.suppressWaiting = parsed.suppressWaiting;
          acceptedWaitingByTermId.set(termId, { ...acceptedWaitingByTermId.get(termId), ...patch });
          // 画面の定期報告を待たず、公開 API と状態ファイルにも指定を反映する。
          for (const state of Object.values(cachedStates)) {
            if (String(state.termId) === termId) Object.assign(state, patch);
          }
          writeStateFile(JSON.stringify({ updatedAt: new Date().toISOString(), terminals: getPublicPaneStates() }, null, 2));
          if (win && !win.isDestroyed()) win.webContents.send('terminal:set-status', termId, waiting, parsed.suppressWaiting);
          // 画面の保存を待たず、作り直したウィンドウへ戻す並びの記録（issue #649）と保持役へ反映する。
          lastPaneLayout = applyPaneStateToLayout(lastPaneLayout, termId, patch);
          try { saveHolderLayout(lastPaneLayout); }
          catch (error) { console.warn(`${LOG_PREFIX} holder metadata save failed:`, error); }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, termId, waiting }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
        }
      });
      return;
    }

    // POST /api/set-lock  { termId: "1", lock: { close: false } }
    //   — オーケストレーター等の外部権威が、そのペインの操作ロック状態を明示設定する。
    //   lock.close === false のときだけ UI から閉じられない状態として扱う。
    //   lock: null または { close: true } は解除相当。将来 stash/move 等を足せる拡張形にする。
    if (req.method === 'POST' && url.pathname === '/api/set-lock') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      // ウィンドウを閉じている間も受け付け、作り直したウィンドウへ戻す並びの記録へ反映する（issue #649）。
      readJsonBody(req, res, 10 * 1024, (body) => {
        try {
          const parsed = JSON.parse(body);
          const rawTermId = parsed?.termId;
          if (!rawTermId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'termId required' }));
            return;
          }
          const termId = String(rawTermId);
          if (!ptys.has(termId)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `terminal ${termId} not found` }));
            return;
          }

          if (isProtectedResidentPane(termId) && parsed?.lock?.close !== false) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'resident pane is protected' }));
            return;
          }
          const rawLock = parsed?.lock;
          let lock = null;
          if (rawLock === null) {
            lock = null;
          } else if (rawLock && typeof rawLock === 'object' && typeof rawLock.close === 'boolean') {
            lock = { close: rawLock.close };
          } else {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'lock must be null or an object with boolean close' }));
            return;
          }

          // 画面の準備前は通知が捨てられるため、受け付けた値を先に控え、復元と画面の保存にも重ねる。
          acceptedWaitingByTermId.set(termId, { ...acceptedWaitingByTermId.get(termId), lock });
          for (const state of Object.values(cachedStates)) {
            if (String(state.termId) === termId) Object.assign(state, { lock });
          }
          writeStateFile(JSON.stringify({ updatedAt: new Date().toISOString(), terminals: getPublicPaneStates() }, null, 2));
          if (win && !win.isDestroyed()) win.webContents.send('terminal:set-lock', termId, lock);
          lastPaneLayout = applyPaneStateToLayout(lastPaneLayout, termId, { lock });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
        }
      });
      return;
    }

    // POST /api/agentroom  { termId: "1", agents?: {"和田":"working", ...}, agent?: "麗美", state?: "consulting" }
    //   — エージェントルーム（issue #58）の稼働状況を更新する。config.json の `agentroom: true` 時のみ表示に反映。
    //   `agents` オブジェクトを渡すとそのペインのルーム状態を丸ごと置換する（置換セマンティクス）。
    //   `agent` + `state` を渡すと該当 1 人だけ更新する（マージセマンティクス）。
    //   state の語彙: 'consulting'（相談中）/ 'working'（作業中）/ 'idle'（待機中）/ 'off'（離席）。
    //   agent は既知（司/和田/安藤/麗美/植草）のみ受理。state は表記ゆれ（日本語・大文字等）を
    //   canonical へ正規化し、いずれにも写像できない値（誤記等）は 400 で reject する。
    //   renderer へは正規化済みの canonical state を送る。
    if (req.method === 'POST' && url.pathname === '/api/agentroom') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const MAX_BODY = 10 * 1024;
      readJsonBody(req, res, MAX_BODY, (body) => {
        try {
          const parsed = JSON.parse(body);
          const termId = parsed?.termId != null ? String(parsed.termId) : '';
          if (!termId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'termId required' }));
            return;
          }
          if (!ptys.has(termId)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `terminal ${termId} not found` }));
            return;
          }

          // agent 名は既知（司/和田/安藤/麗美/植草、前後空白許容）のみ受理。
          // state は canonical（consulting/working/idle/off）へ正規化し、写像できなければ reject。
          // 正規化した値を renderer へ送ることで、未知 state が idle 扱いされて fallback を
          // 不本意に抑制する事故を防ぐ。

          // 1 人だけ更新（agent + state）。replace=false でマージ。
          if (typeof parsed?.agent === 'string') {
            if (!isKnownAgent(parsed.agent)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `unknown agent "${parsed.agent}"` }));
              return;
            }
            const state = canonicalizeState(parsed.state);
            if (!state) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'state must be one of consulting/working/idle/off' }));
              return;
            }
            const agents = { [parsed.agent.trim()]: state };
            if (win && !win.isDestroyed()) {
              win.webContents.send('terminal:agentroom', termId, agents, false);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, termId, agents, replace: false }));
            return;
          }

          // ルーム状態を丸ごと置換（agents オブジェクト）。
          const agentsRaw = parsed?.agents;
          if (agentsRaw == null || typeof agentsRaw !== 'object' || Array.isArray(agentsRaw)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'agents object or agent+state required' }));
            return;
          }
          const agents = {};
          for (const [k, v] of Object.entries(agentsRaw)) {
            if (!isKnownAgent(k)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `unknown agent "${k}"` }));
              return;
            }
            const state = canonicalizeState(v);
            if (!state) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `state for "${k}" must be one of consulting/working/idle/off` }));
              return;
            }
            agents[k.trim()] = state;
          }
          if (win && !win.isDestroyed()) {
            win.webContents.send('terminal:agentroom', termId, agents, true);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, termId, agents, replace: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
        }
      });
      return;
    }

    // POST /api/menu  { source: "vk-orchestrator", title?: "...", items: [...] }
    //   — サイドバーメニューを source 単位で置換する。items: [] は該当 source のクリア。
    if (req.method === 'POST' && url.pathname === '/api/menu') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      const MAX_BODY = 10 * 1024;
      readJsonBody(req, res, MAX_BODY, (body) => {
        try {
          const parsed = JSON.parse(body);
          const r = validateMenuSection(parsed);
          if (!r.ok) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: r.error }));
            return;
          }
          const { source, items } = r.section;
          if (items.length === 0) {
            menuSources.delete(source);
          } else {
            if (!menuSources.has(source) && menuSources.size >= MENU_MAX_SECTIONS) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `too many menu sources (max ${MENU_MAX_SECTIONS})` }));
              return;
            }
            menuSources.set(source, r.section);
          }
          pushMenuUpdate();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, source }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
        }
      });
      return;
    }

    // POST /api/new-pane  { cwd?: "/path/to/dir", noClaude?: boolean, engine?: "claude"|"codex", stashed?: boolean, model?: string, claudeSettingsPreset?: string } — 新規ペインを作成して termId を返す
    //   cwd を指定すればそのディレクトリで開く。未指定なら HOME で開く。
    //   noClaude: true を指定すると、新規ペインで claude を自動起動せず素のシェルとして開く。
    //   engine: 起動する AI エンジン（issue #367）。許可値は "claude" / "codex" のみ
    //     （許可リスト方式）。未指定なら従来どおり claude を起動する＝既存の呼び出し元は
    //     非影響。不正値（未対応の文字列・空文字・文字列以外）は 400 で拒否しペインを作らない。
    //   stashed: true を指定すると、サイドバー格納＋折りたたみ状態で開く。
    //   model を指定すると、そのモデルで選択エンジンを起動する（--model '<model>'）。
    //     許可するのは英数字・`.`・`_`・`-`・`[`・`]` のみ・64 文字以内で、先頭は英数字。
    //     それ以外は 400 で拒否しペインを作らない。未指定なら各エンジンを素のコマンドで起動する。
    //   claudeSettingsPreset は許可済みの Claude Code 設定だけを起動ごとに追加する。
    if (req.method === 'POST' && url.pathname === '/api/new-pane') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      // アプリ終了処理（before-quit）の pty 終了待ち中・待ち終えたあとは新規ペイン作成を
      // 拒否する（安藤の指摘・MEDIUM-2）。terminal:create 側でも同じ判定を行うが、ここで
      // 早期に拒否しておくことで、renderer との往復（最大 15 秒の /api/new-pane タイムアウト）
      // を待たせず 503 を即返せる。判定・却下した代替案は utils/ptyShutdownGate.js を参照。
      if (ptyShutdownGate.isPaneCreationBlocked()) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'app is shutting down' }));
        return;
      }
      if (!win || win.isDestroyed()) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'window not available' }));
        return;
      }
      const MAX_BODY = 10 * 1024;
      readJsonBody(req, res, MAX_BODY, async (body) => {
        let requestedCwd = null;
        let requestedNoClaude;
        let requestedEngine;
        let requestedStashed;
        let requestedUseDefaults;
        let requestedModel;
        let requestedApprovalPolicy;
        let requestedSandboxMode;
        let requestedCodexPolicy;
        let requestedClaudeSettingsPreset;
        if (body.length > 0) {
          try {
            const parsed = JSON.parse(body);
            if (typeof parsed?.cwd === 'string' && parsed.cwd.trim()) {
              requestedCwd = parsed.cwd;
            }
            if (typeof parsed?.noClaude === 'boolean') {
              requestedNoClaude = parsed.noClaude;
            }
            // engine: 起動する AI エンジン（issue #367）。許可リスト方式で、
            // 'claude' / 'codex' 以外（未対応の文字列・空文字・文字列以外）は
            // ペインを作らず 400 で拒否する。将来エンジンを足すときは
            // renderer/claudeModel.js の ALLOWED_ENGINES 配列だけを直せば済む形。
            if (parsed?.engine !== undefined) {
              if (!isValidEngine(parsed.engine)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'invalid engine (allowed: "claude", "codex")' }));
                return;
              }
              requestedEngine = parsed.engine;
            }
            if (typeof parsed?.stashed === 'boolean') {
              requestedStashed = parsed.stashed;
            }
            // useDefaults: true のときだけ、cwd/noClaude 省略時に renderer 側で
            // config 既定値（newPaneStartupDir / !newPaneAutoLaunchClaude）を補う。
            // モバイルの「ペインを追加」ボタン専用のオプトイン。他の呼び出し元
            // （orchestrator 等）は従来どおり passthrough される（issue #217）。
            if (typeof parsed?.useDefaults === 'boolean') {
              requestedUseDefaults = parsed.useDefaults;
            }
            // model: 起動する AI エンジンのモデル名（issue #310 / #374）。値はペインへ書き込む
            // 起動コマンドの一部になるため、許可リストを通らない値はペインを作らずに拒否する。
            // 省略時は従来どおり各エンジンを素のコマンドで起動する。エンジンごとに
            // 意味のある別名の検証関数を選び、許可文字種・長さを通った値だけを IPC へ渡す。
            // terminal:create 側のコマンドビルダーでも同じ検証を行う多層防御は維持する。
            if (parsed?.model !== undefined) {
              const effectiveEngine = requestedEngine || 'claude';
              if (!isValidModelForEngine(effectiveEngine, parsed.model)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'invalid model' }));
                return;
              }
              requestedModel = parsed.model;
            }
            const codexOptions = validateCodexLaunchOptions(requestedEngine || 'claude', parsed);
            if (!codexOptions.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: codexOptions.error }));
              return;
            }
            requestedApprovalPolicy = codexOptions.approvalPolicy;
            requestedSandboxMode = codexOptions.sandboxMode;
            requestedCodexPolicy = codexOptions.codexPolicy;
            const claudePreset = validateClaudeSettingsPresetForEngine(
              requestedEngine || 'claude',
              requestedNoClaude === true || (requestedNoClaude === undefined && globalPlainMode),
              parsed?.claudeSettingsPreset
            );
            if (!claudePreset.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: claudePreset.error }));
              return;
            }
            requestedClaudeSettingsPreset = claudePreset.preset;
            if (requestedClaudeSettingsPreset !== undefined && requestedUseDefaults === true) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'claudeSettingsPreset cannot be used with useDefaults' }));
              return;
            }
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid JSON' }));
            return;
          }
        }
        // プリセットを指定した場合だけ、renderer へ渡す前に実起動と同じ依存値で設定を用意する。
        // ここで用意できなければ、ペインを作らずサービス利用不能として返す。
        if (requestedClaudeSettingsPreset !== undefined) {
          try {
            resolveClaudeSettingsLaunchOptions('claude', false, {
              claudeSettingsPreset: requestedClaudeSettingsPreset,
            });
          } catch (error) {
            console.error(`${LOG_PREFIX} Claude settings preset preflight failed:`, error);
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: HOOK_UNAVAILABLE }));
            return;
          }
        }
        // タスク用ポリシーを固定できないときは、ペインを作らず理由を返して止める
        // （承認方針だけを付けた Codex を個人設定のまま起動しない。issue #428）。
        let policyCheck = null;
        if (requestedCodexPolicy !== undefined) {
          // 操作を拘束するリポジトリは作業フォルダから決めるため、ポリシー付きでは cwd を必須にする。
          if (typeof requestedCwd !== 'string') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'codexPolicy requires cwd' }));
            return;
          }
          policyCheck = resolveCodexLaunchOptions('codex', {
            approvalPolicy: requestedApprovalPolicy,
            sandboxMode: requestedSandboxMode,
            codexPolicy: requestedCodexPolicy,
          }, { dryRun: true, cwd: requestedCwd });
          if (!policyCheck.ok) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: policyCheck.error }));
            return;
          }
        }
        // 到達確認の待機中に終了処理やウィンドウ破棄が始まる可能性があるため、後続処理の直前にも確認する。
        const requestPane = () => {
          if (ptyShutdownGate.isPaneCreationBlocked()) return { ok: false, status: 503, error: 'app is shutting down' };
          if (!win || win.isDestroyed()) return { ok: false, status: 503, error: 'window not available' };
          const requestId = String(nextNewPaneRequestId++);
          const timeoutId = setTimeout(() => {
            if (pendingNewPaneCallbacks.has(requestId)) {
              pendingNewPaneCallbacks.delete(requestId);
              res.writeHead(504, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'timeout waiting for new pane' }));
            }
          }, 15000);
          const resolve = (result) => {
            clearTimeout(timeoutId);
            if (result.error) {
              // IPC が付けた例外の接頭辞を除き、呼び出し元が再試行を判定できる文言に戻す。
              const error = String(result.error).includes(HOOK_UNAVAILABLE) ? HOOK_UNAVAILABLE : result.error;
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error }));
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, termId: result.termId }));
            }
          };
          pendingNewPaneCallbacks.set(requestId, resolve);
          const payload = { requestId, cwd: requestedCwd };
          if (typeof requestedNoClaude === 'boolean') payload.noClaude = requestedNoClaude;
          if (typeof requestedEngine === 'string') payload.engine = requestedEngine;
          if (typeof requestedStashed === 'boolean') payload.stashed = requestedStashed;
          if (requestedUseDefaults === true) payload.useDefaults = true;
          // 外部 API が作る自動処理用ペインと、モバイルの手動追加を区別する。
          if (requestedUseDefaults !== true) payload.createdByAutomation = true;
          if (typeof requestedModel === 'string') payload.model = requestedModel;
          if (typeof requestedApprovalPolicy === 'string') payload.approvalPolicy = requestedApprovalPolicy;
          if (typeof requestedSandboxMode === 'string') payload.sandboxMode = requestedSandboxMode;
          if (requestedCodexPolicy !== undefined) payload.codexPolicy = requestedCodexPolicy;
          if (requestedClaudeSettingsPreset !== undefined) payload.claudeSettingsPreset = requestedClaudeSettingsPreset;
          try {
            win.webContents.send('terminal:request-new-pane', payload);
          } catch (_error) {
            clearTimeout(timeoutId);
            pendingNewPaneCallbacks.delete(requestId);
            return { ok: false, status: 500, error: 'failed to request new pane' };
          }
          return { ok: true };
        };
        const result = await runGitHubReachabilityGate(policyCheck, { check: githubReachabilityCheck, proceed: requestPane });
        if (!result.ok) {
          res.writeHead(result.status, { 'Content-Type': 'application/json' });
          const response = { error: result.error };
          if (result.githubReachability) response.githubReachability = result.githubReachability;
          res.end(JSON.stringify(response));
        }
      });
      return;
    }

    // POST /api/launch-attempts / GET /api/launch-attempts/<attemptId> — 起動試行（issue #657）。
    //   仕様は docs/specification-launch-attempts.md を正とする。既存の /api/new-pane の動作は変えない。
    if (url.pathname === '/api/launch-attempts' || url.pathname.startsWith('/api/launch-attempts/')) {
      handleLaunchAttemptRequest(req, res, url);
      return;
    }

    // POST /api/codex-policy-context  { cwd, engine: "codex", approvalPolicy?, sandboxMode?, codexPolicy } — 確認専用（issue #446）
    //   new-pane / restart-agent と同じ要求の形で、実際の起動と同じ値（書き込める範囲など）だけを返す。
    //   ペインを作らず、AI も止めない。専用 CODEX_HOME も作らない（引き継ぎ先・ポリシー用の親フォルダは作る）。
    //   旧版ではこの経路が無く 404 になる（new-pane に確認専用の指定を足すと旧版では本当に起動してしまうため別の API にした）。
    if (req.method === 'POST' && url.pathname === '/api/codex-policy-context') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      readJsonBody(req, res, 10 * 1024, async (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          return;
        }
        // Codex 以外のエンジン・cwd 無し・codexPolicy 無しは 400。ポリシーを用意できないときは 503。
        if (parsed?.engine !== 'codex') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'engine must be "codex"' }));
          return;
        }
        const validated = validateCodexLaunchOptions('codex', parsed);
        if (!validated.ok || validated.codexPolicy === undefined || typeof parsed.cwd !== 'string' || parsed.cwd.trim() === '') {
          const error = !validated.ok ? validated.error : (validated.codexPolicy === undefined ? 'codexPolicy required' : 'codexPolicy requires cwd');
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error }));
          return;
        }
        const result = await resolveCodexPolicyContext(parsed, createCodexPolicyDeps({
          cwd: parsed.cwd,
          checkGitHubReachability: githubReachabilityCheck,
        }));
        if (!result.ok) {
          res.writeHead(result.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: result.error }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, codexPolicyContext: result.codexPolicyContext }));
      });
      return;
    }

    // POST /api/restart-agent
    //   同じ PTY（ログインシェル）を残したまま、その配下の AI だけを停止確認して起動し直す。
    //   expectedGeneration は別タスクへ入れ替わったペインの誤停止を防ぐ楽観ロックとして使う。
    if (req.method === 'POST' && url.pathname === '/api/restart-agent') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      // 要求の開始からの期限。各段階の待ちは残り時間で打ち切る（issue #843）。
      const deadline = createDeadline(RESTART_AGENT_DEADLINE_MS);
      // AI を止める前の段階で期限が来たら、何も止めていないと返して終える。
      const replyOutOfTime = (extra = {}) => {
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not enough time left to restart; agent was not stopped', stopped: false, ...extra }));
      };
      const EXPIRED = Symbol('expired');
      readJsonBody(req, res, 10 * 1024, async (body) => {
        // ここで捕まえられない例外は未処理の Promise の reject になる。
        // 想定外の分岐も 500 で返せるよう全体を try で囲む。
        try {
          let parsed;
          try {
            parsed = JSON.parse(body);
          } catch (_error) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid JSON' }));
            return;
          }

          const request = validateRestartAgentRequest(parsed, {
            isValidEngine,
            isValidModelForEngine,
            validateCodexLaunchOptions,
            validateClaudeSettingsPresetForEngine,
            isValidConversationId,
          });
          if (!request.ok) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: request.error }));
            return;
          }
          // cwd の実在確認は fs.promises.stat を使う非同期処理のため、同期の
          // validateRestartAgentRequest では行わずここで await する。
          if (request.cwd !== undefined) {
            const exists = await deadline.race(isExistingDirectory(request.cwd), EXPIRED);
            if (exists === EXPIRED) { replyOutOfTime(); return; }
            if (!exists) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid cwd' }));
              return;
            }
          }

          // 存在しないペインや古い世代の要求では、外部通信を始めず従来の 404 / 409 を返す。
          // 到達確認中や直列化待ちの間に状態は変わりうるため、待機後の正式な再確認も残す。
          if (!ptys.has(request.termId)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `terminal ${request.termId} not found` }));
            return;
          }
          // 常駐ペインはこの再起動 API の対象にしない（常駐ペインの保護の判定を揃える）。
          if (isProtectedResidentPane(request.termId)) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'resident pane is protected' }));
            return;
          }
          const generationBeforeReachabilityCheck = agentGenerations.get(request.termId);
          if (request.expectedGeneration !== generationBeforeReachabilityCheck) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'generation mismatch', currentGeneration: generationBeforeReachabilityCheck }));
            return;
          }

          // タスク用ポリシーを固定できないときは、実行中の AI を止める前に理由を返して終える
          // （承認方針だけを付けた Codex を個人設定のまま再起動しない。issue #428）。
          // ここは事前確認だけで専用 CODEX_HOME を作らない。待機・存在確認（404）・世代確認（409）を通る前に
          // 作ると、これらで終わるリクエストの専用フォルダが残るため、本番の準備は確認の後で行う。
          // 同期の Git 実行は期限のタイマーを止めるため、AI を止める前に残しておく時間を除いた残り時間で打ち切る。
          const git = createBoundedSpawnSync(() => deadline.remaining() - RESTART_AGENT_MIN_BEFORE_STOP_MS);
          const policyCheck = resolveCodexLaunchOptions(request.engine, request, { dryRun: true, cwd: request.cwd, spawnSync: git.spawnSync });
          if (git.timedOut()) { replyOutOfTime({ generation: agentGenerations.get(request.termId) }); return; }
          if (!policyCheck.ok) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: policyCheck.error }));
            return;
          }
          // cwd を表せるかは、実際に動いているシェルで判断する。後の直列化の区間は同期のため、先に名前を調べる。
          const probedPty = request.cwd === undefined ? null : ptys.get(request.termId);
          const runningShell = probedPty ? await deadline.race(agentLifecycles.readShellName(probedPty.pid), null) : null;
          // 会話の再開は、AI を止める前に「その会話が再開できる場所にあるか」を確かめ、無ければ止めずに失敗を返す。
          // 直列化の待機ループから operation の登録までは同期で進める必要があるため、非同期の探索はこの前に済ませる。
          let resumeRollout = null;
          if (request.resumeConversationId !== undefined) {
            const located = await deadline.race(locateResumeConversation(request, { isExpired: () => deadline.expired() }), EXPIRED);
            if (located === EXPIRED || deadline.expired()) { replyOutOfTime({ generation: agentGenerations.get(request.termId) }); return; }
            if (!located.ok) {
              res.writeHead(located.status, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: located.error }));
              return;
            }
            resumeRollout = located.rollout || null;
          }
          // 到達確認の打ち切り時間は、AI を止める前に残しておく時間を除いた残り時間を超えない。
          // 時間が残っていなければ確認せず、確認の失敗が戻った時点で期限が切れている場合とあわせて、到達できない失敗と区別する。
          let reachabilityOutOfTime = false;
          const boundedReachabilityCheck = async (options) => {
            const available = Math.floor(deadline.remaining() - RESTART_AGENT_MIN_BEFORE_STOP_MS);
            if (available <= 0) { reachabilityOutOfTime = true; return { ok: false }; }
            const result = await githubReachabilityCheck({ ...options, timeoutMs: Math.min(GITHUB_REACHABILITY_TIMEOUT_MS, available) });
            // タイマーはわずかに早く発火するため、残り 1ms 以下も期限切れとみなす。
            if (!result.ok && deadline.remaining() - RESTART_AGENT_MIN_BEFORE_STOP_MS <= 1) reachabilityOutOfTime = true;
            return result;
          };
          const gate = await runGitHubReachabilityGate(policyCheck, { check: boundedReachabilityCheck, proceed: async () => {
            // 到達確認後にだけ直列化・停止・再起動へ進む。待機中に終了状態が変わった場合も再確認する。
            if (ptyShutdownGate.isPaneCreationBlocked()) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'app is shutting down' }));
              return;
            }
            if (!win || win.isDestroyed()) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'window not available' }));
              return;
            }

            // 同じペインへの並行要求が来た場合、先行処理が終わるたびに Map を読み直して待つ。
            // 1回だけ待つ形だと、同じ先行処理にぶら下がった2件目以降が互いを認識できず、後発が
            // 先発の起動した AI を停止してしまう。while ループは呼び出し側（このスコープ）に
            // 直接置くこと。while ループ自体を別の async 関数へ切り出すと、ループを抜けてから
            // 呼び出し元へ制御が戻るまでに 1 microtask 分の隙間ができ、その隙間で複数の待機者が
            // 同時に「Map が空」と誤認する余地が生まれる（実際に発生することを確認済み）。
            //
            // 待ち行列に積まれた件数が増えるほど、末尾のリクエストは先行するすべての処理の
            // 完了を待つため待ち時間が線形に伸びる。無期限に待たせず、呼び出し元が「詰まった」
            // ことを検知できるよう、待ち行列全体にリクエスト単位の上限（/api/new-pane と同じ
            // 秒数）を設ける。タイムアウトで打ち切った場合、このリクエストは何も停止・起動
            // しておらず世代も進めていないため、そのまま 504 を返して終了してよい。
            const queueDeadline = Date.now() + Math.min(RESTART_AGENT_QUEUE_TIMEOUT_MS, Math.max(0, deadline.remaining() - RESTART_AGENT_MIN_BEFORE_STOP_MS));
            let previousOperation;
            while ((previousOperation = restartAgentOperations.get(request.termId))) {
              const remainingMs = queueDeadline - Date.now();
              if (remainingMs <= 0) {
                res.writeHead(504, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'timeout waiting for previous restart-agent operation' }));
                return;
              }
              // setTimeout 側は「待ち行列全体の残り時間」を測るためだけのタイマーで、
              // 先行処理が先に終わった場合は不要になる。clearTimeout せずに抜けると
              // remainingMs 分（最大 RESTART_AGENT_QUEUE_TIMEOUT_MS）残り続け、待ち行列の
              // 段数だけ積み上がる（安藤の指摘・LOW-B）。タイマー ID を保持し、待機が
              // 終わったら必ず片付ける。utils/trustPromptWatcher.js の safetyTimeoutId と
              // 同じく unref() も付け、このタイマー自体がプロセスの終了を止めないようにする。
              let queueWaitTimeoutId;
              try {
                await Promise.race([
                  previousOperation.catch(() => {}),
                  new Promise((resolve) => {
                    queueWaitTimeoutId = setTimeout(resolve, remainingMs);
                    if (typeof queueWaitTimeoutId.unref === 'function') queueWaitTimeoutId.unref();
                  }),
                ]);
              } finally {
                clearTimeout(queueWaitTimeoutId);
              }
            }

            const ptyProcess = ptys.get(request.termId);
            if (!ptyProcess) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `terminal ${request.termId} not found` }));
              return;
            }
            // 直列化の待ちの間に常駐ペインになっていないかも確かめる（常駐ペインの保護の判定を揃える）。
            if (isProtectedResidentPane(request.termId)) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'resident pane is protected' }));
              return;
            }
            const currentGeneration = agentGenerations.get(request.termId);
            if (request.expectedGeneration !== currentGeneration) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'generation mismatch', currentGeneration }));
              return;
            }

            // 実際のシェルで表せない cwd は、AI を止める前に断る。
            // 名前が分からない場合は、どのシェルでも移動できないパス（相対パス・制御文字）だけをここで断る。
            if (request.cwd !== undefined && buildChangeDirectoryCommand(request.cwd, runningShell || 'sh') === null) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid cwd' }));
              return;
            }

            // 専用 CODEX_HOME は、直列化の待機・存在確認・世代確認を通った後、AI を止める前に用意する。
            // 同期処理だけで operation の登録まで進むので、待機ループとの間に隙間は生じない。
            // 停止に失敗する・PTY が消える・起動コマンドを書けない場合は、使われなかった専用フォルダを回収する。
            const launchResolution = resolveCodexLaunchOptions(request.engine, request, { cwd: request.cwd, termId: request.termId, generation: currentGeneration + 1, spawnSync: git.spawnSync });
            if (git.timedOut()) {
              if (launchResolution.ok) launchResolution.discard();
              replyOutOfTime({ generation: currentGeneration });
              return;
            }
            if (!launchResolution.ok) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: launchResolution.error }));
              return;
            }
            let launchOptions;
            try {
              launchOptions = resolveClaudeSettingsLaunchOptions(request.engine, false, {
                ...launchResolution.options,
                claudeSettingsPreset: request.claudeSettingsPreset,
              });
            } catch (error) {
              launchResolution.discard();
              console.error(`${LOG_PREFIX} Claude settings preset restart preparation failed:`, error);
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: HOOK_UNAVAILABLE }));
              return;
            }
            let stagedBackgroundWork;
            try {
              stagedBackgroundWork = stagePaneBackgroundWork(request.termId, currentGeneration + 1, request.engine, launchOptions, ptyShellExecutables.get(request.termId));
            } catch (error) {
              launchResolution.discard();
              console.error(`${LOG_PREFIX} Claude settings preset restart preparation failed:`, error);
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: HOOK_UNAVAILABLE }));
              return;
            }
            launchOptions = stagedBackgroundWork.options;
            let launchHomeInUse = false;
            // 起動コマンドを書こうとしたか。書こうとした後は、起動した可能性があるため起動用の資材を残す。
            let launchAttempted = false;
            // 会話の複製。期限で打ち切っても裏で続くため、専用 CODEX_HOME は終わってから回収する。
            let pendingCopy = null;
            let startedGeneration = null;
            let startedLaunchToken = null;
            const lifecycleLaunch = createPaneAgentLaunch(request.termId, ptyProcess, {
              beforeWrite: (generation, token) => { startedGeneration = generation; startedLaunchToken = token; },
              afterStop: () => {
                if (resumeRollout === null || launchResolution.options.codexPolicyHome === undefined) return true;
                pendingCopy = resumeConversation.copyRolloutIntoPolicyHome(resumeRollout, launchResolution.options.codexPolicyHome, undefined, { isExpired: () => deadline.expired() })
                  .then(copied => copied.ok);
                return pendingCopy;
              },
              onLaunchAttempt: () => { launchAttempted = true; },
            });
            // 最初の非同期待機より前に旧画面の識別値を無効化し、停止処理中のペインへ
            // 直前の確認結果を使った Enter が割り込まないようにする。
            conditionalTerminalInput.markChanged(request.termId);
            const operation = restartAgentInTerminal(ptyProcess, request, launchOptions, lifecycleLaunch, {
              deadline, probedShell: { ptyProcess: probedPty, generation: request.expectedGeneration, name: runningShell },
            });
            // Map に入れるのは operation 自身ではなく「このハンドラーの完了（finally）で解決する
            // Promise」にする。operation は停止と起動コマンドの書き込みで解決するが、その後に
            // 早期終了待ち（会話の再開時は最大 RESUME_EARLY_EXIT_WINDOW_MS）が続く。解決済みの Promise を
            // Map に残すと、後発の待機ループが Promise.race をマイクロタスクだけで回り続け、
            // イベントループ（タイマー・PTY 入出力）へ制御を返さずメインプロセスが固まる。
            const { slot, release: releaseSlot } = claimPaneRestartSlot(request.termId);
            try {
              const stopped = await operation;
              if (stopped === RESTART_HANDOVER_FAILED) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'conversation could not be handed over' }));
                return;
              }
              if (stopped === RESTART_OUT_OF_TIME) {
                res.writeHead(504, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'not enough time left to restart; agent was not stopped', stopped: false, generation: currentGeneration }));
                return;
              }
              if (stopped === RESTART_INPUT_CANCELLED) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'launch cancelled by user input; agent was not launched', stopped: true, generation: startedGeneration }));
                return;
              }
              const replyNotLaunched = (status, error, extra = {}) => {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error, stopped: true, generation: startedGeneration, ...extra }));
              };
              if (stopped === RESTART_EXPIRED_AFTER_STOP) {
                replyNotLaunched(504, 'deadline exceeded; agent was not launched', { generation: currentGeneration });
                return;
              }
              if (stopped === RESTART_SHELL_UNREAD) {
                replyNotLaunched(500, 'shell did not read the previous command; agent was not launched. reopen the pane if this keeps failing', { reopenRequired: true });
                return;
              }
              if (stopped === RESTART_MOVE_FAILED) {
                replyNotLaunched(500, 'failed to change directory; agent was not launched');
                return;
              }
              if (stopped === RESTART_MOVE_UNCONFIRMED) {
                replyNotLaunched(500, 'could not confirm the directory change; check the pane');
                return;
              }
              if (stopped === RESTART_SHELL_NOT_READY) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'shell was not ready; agent was not launched', stopped: true, generation: startedGeneration }));
                return;
              }
              // 停止中に PTY 自体が終了した場合も成功扱いにはせず、世代を進めない。
              if (!stopped || ptys.get(request.termId) !== ptyProcess) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'failed to stop agent' }));
                return;
              }
              launchHomeInUse = true;
              launchResolution.activatePaneSend();
              stagedBackgroundWork.commit();
              bindHolderBackgroundWork(request.termId, ptyProcess, startedGeneration);
              // renderer 側の terminals[paneId].engine を実体に追従させる（issue #394 の
              // 安藤レビュー指摘・MEDIUM）。restart-agent は同じペインで engine を入れ替えられる
              // 唯一の main→renderer 経路（安藤の確認結果）のため、成功時にだけ通知する。
              // request.engine は validateRestartAgentRequest が既に isValidEngine で検証・
              // 解決済み（省略時は 'claude'）の値なので、そのまま渡してよい。
              if (win && !win.isDestroyed()) {
                win.webContents.send('terminal:engine-changed', request.termId, request.engine);
              } else {
                lastPaneLayout = applyEngineChangeToLayout(lastPaneLayout, request.termId, request.engine);
              }
              // 再開した AI が起動直後に終了していたら、新しい会話へ切り替えず再開失敗として返す。
              // 検知できるのは、起動完了検知（プロンプトフック）が有効で、時間窓の中に終了した場合だけ。
              if (request.resumeConversationId !== undefined
                && await agentLifecycles.waitForEarlyExit(request.termId, startedGeneration, startedLaunchToken, Math.min(RESUME_EARLY_EXIT_WINDOW_MS, deadline.remaining()))) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'resume failed: agent exited right after launch', generation: startedGeneration }));
                return;
              }
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                ok: true,
                termId: request.termId,
                stopped: true,
                generation: startedGeneration,
              }));
            } catch (error) {
              if (startedGeneration !== null && agentLifecycles.isCurrent(request.termId, startedGeneration, startedLaunchToken)) {
                agentLifecycles.initialize(request.termId, startedGeneration);
              }
              console.error(`${LOG_PREFIX} restart-agent failed for terminal ${request.termId}:`, error.message);
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'failed to stop agent' }));
            } finally {
              if (!launchHomeInUse && !launchAttempted) {
                if (pendingCopy) pendingCopy.finally(() => launchResolution.discard());
                else launchResolution.discard();
                stagedBackgroundWork.discard();
              }
              if (restartAgentOperations.get(request.termId) === slot) {
                restartAgentOperations.delete(request.termId);
              }
              releaseSlot();
            }
          } });
          if (gate && !gate.ok && reachabilityOutOfTime) {
            replyOutOfTime({ generation: agentGenerations.get(request.termId) });
          } else if (gate && !gate.ok) {
            res.writeHead(gate.status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: gate.error, githubReachability: gate.githubReachability }));
          }
        } catch (error) {
          console.error(`${LOG_PREFIX} restart-agent unexpected error:`, error?.message || error);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'failed to stop agent' }));
          }
        }
      }, undefined, {
        timeoutMs: deadline.remaining(),
        // 残りの本文は読まないため、応答のあとに接続を閉じる。
        onTimeout: () => { res.setHeader('Connection', 'close'); replyOutOfTime(); },
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/close-pane') {
      if (isForbiddenOrigin(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden origin' }));
        return;
      }
      if (!win || win.isDestroyed()) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'window not available' }));
        return;
      }
      readJsonBody(req, res, 10 * 1024, (body) => {
        let termId;
        try {
          const parsed = JSON.parse(body);
          termId = parsed?.termId;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          return;
        }
        if (!termId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'termId required' }));
          return;
        }
        if (!ptys.has(String(termId))) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'terminal ' + termId + ' not found' }));
          return;
        }
        if (isProtectedResidentPane(termId)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'resident pane is protected' }));
          return;
        }
        const requestId = String(nextClosePaneRequestId++);
        const timeoutId = setTimeout(() => {
          if (pendingClosePaneCallbacks.has(requestId)) {
            pendingClosePaneCallbacks.delete(requestId);
            res.writeHead(504, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'timeout waiting for close pane' }));
          }
        }, 15000);
        const resolve = (result) => {
          clearTimeout(timeoutId);
          if (result.error) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: result.error }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, termId: result.termId }));
          }
        };
        pendingClosePaneCallbacks.set(requestId, resolve);
        win.webContents.send('terminal:request-close-pane', { requestId, termId: String(termId) });
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  // バインド先ホスト。config.json の apiHost で変更可能（既定 127.0.0.1）。
  //   例: Tailscale IP（100.x.x.x）を指定すると tailnet 内からのみ到達可能になり、
  //   スマホ等から http://<apiHost>:13847/ で状態確認・応答できる（LAN/公開には出さない）。
  //   '0.0.0.0' を指定すると LAN を含む全 I/F で待ち受ける（信頼できる NW でのみ推奨）。
  apiServerRuntimeStatus = {
    phase: 'pending',
    startupHost: apiHost,
    actualHost: '',
    errorCode: '',
    fellBack: false,
  };

  let triedFallback = false;
  const listen = (host) => {
    httpServer.listen(API_PORT, host, () => {
      const address = httpServer.address();
      const actualHost = address && typeof address === 'object' ? address.address : host;
      apiServerRuntimeStatus = {
        phase: 'listening',
        startupHost: apiHost,
        actualHost,
        errorCode: '',
        fellBack: triedFallback,
      };
      console.log(`${LOG_PREFIX} API server listening on http://${actualHost}:${API_PORT}`);
    });
  };

  httpServer.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      apiServerRuntimeStatus = {
        phase: 'error',
        startupHost: apiHost,
        actualHost: '',
        errorCode: e.code,
        fellBack: triedFallback,
      };
      console.warn(`${LOG_PREFIX} Port ${API_PORT} in use, API server disabled.`);
    } else if (e.code === 'EADDRNOTAVAIL' && !triedFallback && apiHost !== '127.0.0.1') {
      // apiHost（例: Tailscale IP）が未割り当て（Tailscale 未接続など）の場合は
      // ローカルのみで起動して API を死なせない。
      triedFallback = true;
      console.warn(`${LOG_PREFIX} apiHost ${apiHost} unavailable, falling back to 127.0.0.1.`);
      listen('127.0.0.1');
    } else {
      apiServerRuntimeStatus = {
        phase: 'error',
        startupHost: apiHost,
        actualHost: '',
        errorCode: typeof e.code === 'string' ? e.code : 'UNKNOWN',
        fellBack: triedFallback,
      };
      console.error(`${LOG_PREFIX} API server error:`, e);
    }
  });

  listen(apiHost);
}

ipcMain.handle('internal-browser:find', (event, tabId, operation) => {
  if (!isInternalBrowserSender(event)) return false;
  return internalBrowser?.find(tabId, operation) ?? false;
});

// 番号だけで開かず、記録の不変キーを本体の生存ペインと照合する。
ipcMain.handle('resident-room:show-work-pane', (event, key) => {
  assertResidentDefinitionSender(event);
  const entry = typeof key === 'string' && residentWorkPanes.find(key);
  if (!entry || workPaneMark(entry.pane)?.key !== key || !ptys.has(entry.pane)) return { ok: false, reason: 'pane-closed' };
  win?.webContents.send('terminal:show-work-pane', { termId: entry.pane, key });
  return { ok: true };
});
