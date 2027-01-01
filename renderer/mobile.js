"use strict";

const { stripAnsi, sanitizeMobilePreviewText, applyCarriageReturns, tail } = window.VKMobilePreview;
const { isSafeHttpUrl } = window.VKUrlSafety;
var statusPresentation = window.VKStatusPresentation;
var prBadge = window.VKPrBadge;

// スクロール位置の保存・復元。
// このページは Cache-Control: no-store で配信され、#list の中身は読み込み後に
// fetch('/api/states') 完了を待って非同期に描画される（poll() → render()）。
// そのためブラウザ標準の自動スクロール復元は #list がまだ空（ドキュメント高さ≒0）の
// 段階で走り、深い位置を復元できず最上部に戻ってしまう。標準復元を切り、自前で
// sessionStorage（タブ単位・再読込で保持・タブを閉じると消える）に scrollY を保存し、
// 初回描画でカードが入った後に一度だけ復元する。
if ("scrollRestoration" in history) { history.scrollRestoration = "manual"; }
var SCROLL_KEY = "vkt.scrollY";
var restoredScroll = false; // 復元は一度きり（毎回の再描画でスクロールを飛ばさない）
var scrollSaveScheduled = false;
// 復元の再試行上限。初回 render() でドキュメント高さが保存位置に届かない場合、
// 次回以降の poll() で再試行する（端末カードの描画完了が遅れるケースの保険）。
// ただし無制限に再試行すると、高さが永久に届かない状況（端末数が減った等）で
// ずっと後にコンテンツが伸びた瞬間 scrollTo が走りユーザーを引き戻す回帰を招く。
// 目的はあくまでリロード直後の復元なので、最初の数回（≒数秒）だけ再試行して諦める。
var SCROLL_RESTORE_MAX_TRIES = 5;
var scrollRestoreTries = 0;

function saveScrollY() {
  // scroll イベントは高頻度に発火するため requestAnimationFrame で 1 フレーム 1 回に間引く。
  if (scrollSaveScheduled) return;
  scrollSaveScheduled = true;
  requestAnimationFrame(function () {
    scrollSaveScheduled = false;
    try { sessionStorage.setItem(SCROLL_KEY, String(window.scrollY)); }
    catch (e) { /* 保存失敗は無視（プライベートモード等） */ }
  });
}
window.addEventListener("scroll", saveScrollY, { passive: true });

function restoreScrollOnce() {
  if (restoredScroll) return;
  var saved;
  try { saved = sessionStorage.getItem(SCROLL_KEY); }
  catch (e) { saved = null; }
  // 復元すべき値が無い／不正なら、これ以上試す意味がないので確定して終了。
  if (saved == null) { restoredScroll = true; return; }
  var y = parseInt(saved, 10);
  if (isNaN(y) || y <= 0) { restoredScroll = true; return; }
  // まだドキュメント高さが保存位置 y に届いていない場合は、復元フラグを立てずに
  // return して次回 poll() で再試行する（カード描画完了が初回に間に合わないケースの保険）。
  var maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  if (maxY < y) {
    // ただし再試行は上限まで。超えたら高さは永久に届かないとみなし諦める
    // （無制限再試行による「後からの引き戻し」回帰を防ぐ）。
    if (++scrollRestoreTries >= SCROLL_RESTORE_MAX_TRIES) restoredScroll = true;
    return;
  }
  // ここまで来たら復元できる。フラグを確定してからレイアウト確定後に復元する
  // （window.scrollTo は最大スクロール量に自動クランプされる）。
  restoredScroll = true;
  requestAnimationFrame(function () { window.scrollTo(0, y); });
}

var errEl = document.getElementById("err");
function showErr(msg) {
  if (!msg) { errEl.style.display = "none"; return; }
  errEl.textContent = msg; errEl.style.display = "block";
}

// 認証切れ（issue #313）。GET /?token=... で発行される Cookie の有効期限切れ、または
// まだ未登録の端末が対象。個別のエラー文言（送信失敗・終了失敗等）ではなく、この
// 画面全体を覆う表示に一本化する（古いターミナル一覧を残すと「まだ繋がっている」と
// 誤解させるため）。自動更新（poll の 2 秒ループ）もここで止め、画面上の再読み込み
// ボタン、またはページのリロードでのみ再開させる。
var authExpired = false;
var authExpiredEl = document.getElementById("auth-expired");
function showAuthExpired() {
  if (authExpired) return; // 既に表示中なら何もしない（多重実行の防止）
  authExpired = true;
  showErr("");
  if (authExpiredEl) authExpiredEl.hidden = false;
  var metaEl = document.getElementById("meta");
  if (metaEl) metaEl.textContent = "";
  // 古いターミナル一覧・タスク一覧・使用量カードを残さない。
  if (list) list.innerHTML = "";
  var emptyEl = document.getElementById("empty");
  if (emptyEl) emptyEl.remove();
  var taskListEl = document.getElementById("task-list");
  if (taskListEl) taskListEl.hidden = true;
  var usageCardEl = document.getElementById("usage-card");
  if (usageCardEl) usageCardEl.hidden = true;
  var codexUsageCardEl = document.getElementById("codex-usage-card");
  if (codexUsageCardEl) codexUsageCardEl.hidden = true;
  var notifyCardEl = document.getElementById("notify-card");
  if (notifyCardEl) notifyCardEl.hidden = true;
  if (addPaneBtn) addPaneBtn.hidden = true;
  if (window.VKMobileRoom) window.VKMobileRoom.stop();
}

// ─── 通知カード（issue #396）───────────────────────────────────────────────
// Web Push（ブラウザが標準で持つ、ページを閉じていても通知を受け取れる仕組み）の登録・
// 停止。表示状態（5状態）の判定は utils/notificationUiState.js（Node/ブラウザ共有の
// 純粋関数）に委ね、ここではブラウザ API とのやり取り・DOM 更新だけを行う。
var notifyUiState = window.VKNotificationUiState;
var notifyCard = document.getElementById("notify-card");
var notifyStateEls = {
  "not-requested": document.getElementById("notify-state-not-requested"),
  "granted-registered": document.getElementById("notify-state-granted-registered"),
  "denied": document.getElementById("notify-state-denied"),
  "insecure": document.getElementById("notify-state-insecure"),
  "unsupported": document.getElementById("notify-state-unsupported")
};
var notifyLiveEl = document.getElementById("notify-live");
// 通知の登録・停止に関する失敗文言（issue #396 植草の UX レビュー・U-3・U-4）。#err /
// showErr() は poll（状態取得、2秒周期）のたびに成功時に呼ばれて消えるため、
// 「登録できる端末が20台に達しています」のような読んで行動してほしい文言が
// 読み終える前に消えてしまう。この要素は poll に連動させず、通知の登録・停止操作の
// 先頭（処理を始める瞬間）と、その操作が成功した表示更新と同時にだけ消す。
// role="alert" は mobile.html 側で最初から静的に付けてある（暗黙で
// aria-live="assertive"）。showErr() / #err 自体はここでは一切変更しない。
// U-4（植草）: hidden による表示・非表示の切り替えはしない。hidden はアクセシビリティ
// ツリーから要素ごと除外するため、切り替え前に本文を代入すると「ツリーから外れている
// 間に本文が書き換わる」状態になり、読み上げソフトが新しい本文の出現を確実に検知できる
// 保証が無い。#notify-live と同じ「常にツリーに置いたまま本文だけを差し替える」方針に
// 揃え、空文字のときは mobile.css の .notify-error:empty で視覚的にだけ畳む。
var notifyErrorEl = document.getElementById("notify-error");
function setNotifyError(msg) {
  if (!notifyErrorEl) return;
  notifyErrorEl.textContent = msg || "";
}
var notifyRequestBtn = document.getElementById("notify-request-btn");
var notifyStopBtn = document.getElementById("notify-stop-btn");
var notifyReloadBtn = document.getElementById("notify-reload-btn");

function isPushSupported() {
  return ("Notification" in window) && ("serviceWorker" in navigator) && ("PushManager" in window);
}

function getNotificationPermission() {
  return ("Notification" in window) ? Notification.permission : undefined;
}

// Service Worker の登録は一度だけ行い、以後は同じ Promise を使い回す
// （通知ボタン連打・複数箇所からの呼び出しで多重登録しないため）。
var swRegistrationPromise = null;
function ensureServiceWorkerRegistration() {
  if (!("serviceWorker" in navigator)) return Promise.resolve(null);
  if (!swRegistrationPromise) {
    swRegistrationPromise = navigator.serviceWorker.register("/sw.js").catch(function () {
      swRegistrationPromise = null;
      return null;
    });
  }
  return swRegistrationPromise;
}

function getExistingPushSubscription() {
  if (!isPushSupported()) return Promise.resolve(null);
  return ensureServiceWorkerRegistration().then(function (reg) {
    return reg ? reg.pushManager.getSubscription() : null;
  }).catch(function () { return null; });
}

// PushManager.subscribe() の applicationServerKey は Uint8Array（バイナリ）を要求するため、
// サーバーから受け取る base64url 文字列の VAPID 公開鍵を変換する。
function urlBase64ToUint8Array(base64String) {
  var padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  var base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  var rawData = window.atob(base64);
  var outputArray = new Uint8Array(rawData.length);
  for (var i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function showNotifyState(state) {
  Object.keys(notifyStateEls).forEach(function (key) {
    var el = notifyStateEls[key];
    if (el) el.hidden = (key !== state);
  });
}

function setNotifyLive(message) {
  if (notifyLiveEl) notifyLiveEl.textContent = message || "";
}

// 現在のブラウザの状態（HTTPS か・対応ブラウザか・許可状態・購読済みか）から表示を切り替える。
// 「停止」を押した直後は Notification.permission が "granted" のまま残る（ブラウザの仕様）ため、
// permission ではなく hasSubscription（購読情報の有無）で granted-registered を判定する
// （utils/notificationUiState.js のコメント参照。これにより停止後は未許可時と同じ
// "通知を受け取る" 表示に戻る）。
function refreshNotifyCard() {
  if (!notifyCard || !notifyUiState) return Promise.resolve(null);
  var isSecureContext = window.isSecureContext !== false;
  var supported = isPushSupported();
  var permission = getNotificationPermission();
  return getExistingPushSubscription().then(function (sub) {
    var state = notifyUiState.determineNotificationUiState({
      isSecureContext: isSecureContext,
      supported: supported,
      permission: permission,
      hasSubscription: !!sub
    });
    showNotifyState(state);
    return state;
  });
}

// ボタンの通常ラベルと処理中ラベル（issue #396 植草の UX レビュー指摘・低優先度）。
// 許可ダイアログの通過〜サーバー登録・解除が完了するまでの通信中、押せなくなるだけでは
// 「いま何が起きているか」が画面上・読み上げソフト上ともに伝わらないため、disabled と
// 同時にラベルも一時的に切り替える。
var NOTIFY_REQUEST_LABEL = "通知を受け取る";
var NOTIFY_REQUEST_LABEL_BUSY = "登録中…";
var NOTIFY_STOP_LABEL = "停止";
var NOTIFY_STOP_LABEL_BUSY = "停止中…";

var pushErrorMessages = window.VKPushErrorMessages;

// 宛先登録に関わる fetch（GET /api/push-public-key・POST /api/push-subscribe）が
// 失敗（!res.ok）を返したときに、利用者へ見せる文言を組み立てる（issue #396 植草の
// UX レビュー再指摘・U-1）。以前は応答本文を読まず「通知の登録に失敗しました:
// HTTP <番号>」とだけ表示しており、「登録できる端末が20台に達している」ことも
// 「サーバー側で通知の準備に失敗している」ことも利用者に伝わらなかった。
// 応答本文が読めない・JSON でない・理由が未知の場合は、従来どおりの HTTP ステータス
// ベースの文言にフォールバックする（司の差し戻し指示: 未知の値は現状どおりでよい）。
async function describePushRequestFailure(res) {
  var reason = null;
  try {
    var json = await res.json();
    if (json && typeof json.error === "string") reason = json.error;
  } catch (e) {
    // 本文が読めない・JSON でない場合はそのまま status ベースの文言にフォールバックする。
  }
  var known = pushErrorMessages && pushErrorMessages.describePushErrorReason(reason);
  return known || ("通知の登録に失敗しました: HTTP " + res.status);
}

async function handleNotifyRequestClick() {
  // 処理の先頭で前回の失敗文言を消す（司の差し戻し指示・U-3）。poll（状態取得）の
  // タイミングには連動させない。
  setNotifyError("");
  if (notifyRequestBtn) {
    notifyRequestBtn.disabled = true;
    notifyRequestBtn.textContent = NOTIFY_REQUEST_LABEL_BUSY;
  }
  try {
    var permission = await Notification.requestPermission();
    if (permission !== "granted") {
      await refreshNotifyCard();
      return;
    }
    var reg = await ensureServiceWorkerRegistration();
    if (!reg) {
      setNotifyError("通知の登録に失敗しました");
      await refreshNotifyCard();
      return;
    }
    var keyRes = await fetch("/api/push-public-key", { cache: "no-store" });
    if (keyRes.status === 401) { showAuthExpired(); return; }
    if (!keyRes.ok) {
      setNotifyError(await describePushRequestFailure(keyRes));
      await refreshNotifyCard();
      return;
    }
    var keyJson = await keyRes.json();
    var subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(keyJson.publicKey)
    });
    var res = await fetch("/api/push-subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: subscription.toJSON() })
    });
    if (res.status === 401) { showAuthExpired(); return false; }
    if (!res.ok) {
      setNotifyError(await describePushRequestFailure(res));
      await refreshNotifyCard();
      return;
    }
    // 成功時の表示更新と同時に消す（司の差し戻し指示・U-3）。
    setNotifyError("");
    setNotifyLive("通知を有効にしました");
    await refreshNotifyCard();
    // 相談ルームの通知の宛先になるのは、この再確認の後。ボタンは待たせない。
    reconfirmPushSubscription();
  } catch (e) {
    setNotifyError("通知の登録に失敗しました: " + (e && e.message ? e.message : e));
    await refreshNotifyCard();
  } finally {
    if (notifyRequestBtn) {
      notifyRequestBtn.disabled = false;
      notifyRequestBtn.textContent = NOTIFY_REQUEST_LABEL;
    }
  }
}

// 有効な Service Worker が、相談ルームの通知の形式に対応していると応答するまで待つ。
// 切り替わったら改めて尋ねる。時間内に応答が無ければ false（次にページを開いたときにやり直す）。
var ROOM_NOTICE_SUPPORT_TIMEOUT = 10000;
function waitForRoomNoticeWorker(registration) {
  return new Promise(function (resolve) {
    var ports = [];
    var done = false;
    var finish = function (supported) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", ask);
      ports.forEach(function (port) { port.close(); });
      resolve(supported);
    };
    var ask = function () {
      var worker = registration.active;
      if (done || !worker) return;
      var channel = new MessageChannel();
      ports.push(channel.port1);
      channel.port1.onmessage = function (event) {
        if (event.data && event.data.type === "vkt-room-notice-supported") finish(true);
      };
      worker.postMessage({ type: "vkt-room-notice-support" }, [channel.port2]);
    };
    var timer = setTimeout(function () { finish(false); }, ROOM_NOTICE_SUPPORT_TIMEOUT);
    // 尋ねている間の切り替わりを逃さないよう、先に待ち受ける。
    navigator.serviceWorker.addEventListener("controllerchange", ask);
    navigator.serviceWorker.ready.then(ask);
    ask();
    // 新しい Service Worker があれば、ここで取り込ませる。
    if (registration.update) registration.update().catch(function () { });
  });
}

// 通知を受け取っている端末でこのページを開いたら、今の宛先をもう一度送り、サーバーに端末の登録を確かめてもらう
// （相談ルームの通知は登録済みの端末だけに届く。ボタンの押し直しは要らない）。失敗は次に開いたときにやり直す。
// サーバーは本体にある宛先を更新するだけで作らないため、「停止」はこの通信を待たない。
function reconfirmPushSubscription() {
  return getExistingPushSubscription().then(function (subscription) {
    if (!subscription) return null;
    return ensureServiceWorkerRegistration().then(waitForRoomNoticeWorker).then(function (supported) {
      if (!supported) return null;
      return fetch("/api/push-subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON(), refresh: true })
      }).then(function (response) {
        // 結果は使わないが、本文は読み切る。読み残すと、通信が終わらないまま残る。
        return response.text();
      });
    });
  }).catch(function () { return null; });
}

// 「停止」の失敗も #notify-error に出す（司の判断: 植草の指摘は登録失敗が対象だが、
// 同じ通知カード内の操作のため表示場所を揃えて一貫性を保つ）。
async function handleNotifyStopClick() {
  // 処理の先頭で前回の失敗文言を消す（登録側と同じ規則）。
  setNotifyError("");
  if (notifyStopBtn) {
    notifyStopBtn.disabled = true;
    notifyStopBtn.textContent = NOTIFY_STOP_LABEL_BUSY;
  }
  try {
    var reg = await ensureServiceWorkerRegistration();
    var subscription = reg ? await reg.pushManager.getSubscription() : null;
    var endpoint = subscription ? subscription.endpoint : "";
    if (subscription) {
      try { await subscription.unsubscribe(); }
      catch (e) { /* ブラウザ側の解除に失敗しても、サーバー側の登録削除は試みる */ }
    }
    if (endpoint) {
      var res = await fetch("/api/push-unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: endpoint })
      });
      if (res.status === 401) { showAuthExpired(); return; }
    }
    // 成功時の表示更新と同時に消す（登録側と同じ規則）。
    setNotifyError("");
    setNotifyLive("通知を停止しました");
    await refreshNotifyCard();
  } catch (e) {
    setNotifyError("通知の停止に失敗しました: " + (e && e.message ? e.message : e));
  } finally {
    if (notifyStopBtn) {
      notifyStopBtn.disabled = false;
      notifyStopBtn.textContent = NOTIFY_STOP_LABEL;
    }
  }
}

if (notifyRequestBtn) notifyRequestBtn.addEventListener("click", handleNotifyRequestClick);
if (notifyStopBtn) notifyStopBtn.addEventListener("click", handleNotifyStopClick);
if (notifyReloadBtn) notifyReloadBtn.addEventListener("click", function () { location.reload(); });

if (notifyCard) {
  refreshNotifyCard();
  reconfirmPushSubscription();
}

// タスクの語彙・遷移・確認文言・色は自前に持たず、GET /api/widgets が返す宣言（tasks-widget.json の
// サニタイズ済みペイロード）を共有レンダラ（/widgetView.js）で描画する。契約ロジックは
// window.VKWidgetContract（/widgetContract.js）にある。ここではその周辺の最小限だけを定義する。
// 反映待ちの1段目（警告）タイムアウト（ms）。この時間内に反映が確認できなくても、まだ
// エラーにはせず「時間がかかっています」表示へ切り替えるだけ（共有レンダラ widgetView.js
// 側の pendingTimeoutMs へ渡す）。エラー扱いにして再試行できるようにするのは2段目
// （pendingErrorTimeoutMs、共有レンダラの既定は5分）に達したとき。
var TASK_PENDING_TIMEOUT_MS = 30000;
// タスクの開始ボタン（issue #622）で、startCommand が消えないまま「開始中…」を元に戻すまでの時間（ms）。
// デスクトップ版の再取得ボタンと同じ待ち時間にそろえる。
var TASK_START_TIMEOUT_MS = 60000;
// コマンド送信失敗時のエラーメッセージ（send() などでも共用）。
var TASK_COMMAND_SEND_ERROR_MESSAGE = "送信に失敗しました（再試行してください）";
// 常駐エージェントが会話を新しい会話へ引き継いでいる間（#731）は、本体が 409 を返して入力を受け付けない。
var RESIDENT_HANDOFF_SEND_ERROR_MESSAGE = "送信できませんでした。会話を新しい会話へ引き継いでいる最中です。しばらくしてからもう一度送ってください";
var RESIDENT_RESTART_SEND_ERROR_MESSAGE = "送信できませんでした。常駐エージェントを起動し直しています。数秒待ってから、もう一度送ってください";
// 本文は届いたが Enter を送れなかったとき（/api/send は本文と Enter を 1 つの送信として扱い、成功にしない）。入力欄の文は残る。
var AGENT_LAUNCH_SEND_ERROR_MESSAGE = "送信できませんでした。このペインでは AI を起動しているところです。少し待ってから、もう一度送ってください";
var ENTER_NOT_SENT_ERROR_MESSAGE = "本文は送りましたが、Enter を送れませんでした。会話を確かめてください。入力した文は残しています";
// dual-write 期間: 新 tasks-widget.json が無く旧 tasks-view.json だけがある場合の後方互換注記。
var WIDGET_LEGACY_NOTICE_TEXT = "orchestrator の更新が必要な可能性があります";

var taskListSection = document.getElementById("task-list");
var taskListCount = document.getElementById("task-list-count");
var taskListGroups = taskListSection ? taskListSection.querySelector(".task-list-groups") : null;
var taskListStale = taskListSection ? taskListSection.querySelector(".task-list-stale") : null;
var taskListFilter = document.getElementById("task-list-assignee-filter");
var taskListLive = document.getElementById("task-list-live");
// GET /api/widgets の中継ペイロード { widget, legacyNotice, commandsConfigured }。
var lastWidgetPayload = null;
var hasSeenFreshWidget = false;

// タスク一覧の折り畳み。HTTP オリジンのモバイルページはデスクトップ版（file:）と
// localStorage が別領域なので、旧来の専用キーをこのページ内だけで使い続ける。
var TASK_LIST_COLLAPSE_KEY = "vkt.taskListCollapsed";
var taskListHead = document.getElementById("task-list-head");
var taskListChevron = taskListHead ? taskListHead.querySelector(".task-list-chevron") : null;
function readTaskListCollapsed() {
  try { return localStorage.getItem(TASK_LIST_COLLAPSE_KEY) === "1"; } catch (e) { return false; }
}
function writeTaskListCollapsed(collapsed) {
  try { localStorage.setItem(TASK_LIST_COLLAPSE_KEY, collapsed ? "1" : "0"); } catch (e) { /* 保存失敗は無視 */ }
}

// 担当者フィルタは PC 版と同じ localStorage キーを使い、端末をまたいで選択を揃える（issue #232）。
//   "self"（自分のみ・デフォルト） / "all"（全員） / "none"（担当なし） / "<login>"（個別担当者）
var TASK_ASSIGNEE_FILTER_KEY = "vkt.taskAssigneeFilter";
var TASK_ASSIGNEE_FILTER_DEFAULT = "self";
var ASSIGNEE_OPTION_FIELD_SEP = "\u001f";
var ASSIGNEE_OPTION_ITEM_SEP = "\u001e";
function readTaskAssigneeFilter() {
  try {
    var value = localStorage.getItem(TASK_ASSIGNEE_FILTER_KEY);
    return (typeof value === "string" && value) ? value : TASK_ASSIGNEE_FILTER_DEFAULT;
  } catch (e) { return TASK_ASSIGNEE_FILTER_DEFAULT; }
}
function writeTaskAssigneeFilter(mode) {
  try { localStorage.setItem(TASK_ASSIGNEE_FILTER_KEY, mode); }
  catch (e) { /* 保存失敗は無視 */ }
}

function syncTaskListCollapse(collapsed) {
  if (taskListSection) taskListSection.classList.toggle("collapsed", collapsed);
  if (taskListHead) taskListHead.setAttribute("aria-expanded", collapsed ? "false" : "true");
  if (taskListChevron) taskListChevron.textContent = collapsed ? "▲" : "▼";
}
if (taskListHead) {
  syncTaskListCollapse(readTaskListCollapsed());
  taskListHead.addEventListener("click", function() {
    var next = !taskListSection.classList.contains("collapsed");
    syncTaskListCollapse(next);
    writeTaskListCollapsed(next);
  });
}
// ─── 宣言的ウィジェット描画（#229 / vk-orchestrator#182）────────────────────
// GET /api/widgets が返す宣言（サニタイズ済みペイロード）だけを、PC 版と共有の
// 描画ロジック（window.VKWidgetView / window.VKWidgetContract）で描画する。
var widgetContract = window.VKWidgetContract;

// http(s) のみ許可する外部リンク判定（描画側の二段構え防御）。
function isSafeExternalUrl(url) {
  return isSafeHttpUrl(url);
}

// モバイルはブラウザなので新規タブで開く（noopener/noreferrer で opener を切る）。
function openExternalUrlSafe(url) {
  if (!isSafeExternalUrl(url)) return;
  try {
    window.open(url, "_blank", "noopener,noreferrer");
  } catch (e) {
    /* 失敗時は何もしない */
  }
}

// 共有描画コントローラ。初回描画時に一度だけ生成する。
//   sendCommand: 宣言のコマンド断片を POST /api/widgets/command へ中継する
//                （id/requestedAt は main が付与）。
//   getFilterMode: モバイルには担当者フィルタ UI が無いため常に 'all'（全件表示）。
//   requestRerender: 反映待ちのタイムアウト等で共有側から再描画を要求する経路。
var widgetViewController = null;

function ensureWidgetViewController() {
  if (widgetViewController) return widgetViewController;
  if (!window.VKWidgetView || !taskListGroups) return null;
  widgetViewController = window.VKWidgetView.createTaskWidgetView({
    doc: document,
    groupsEl: taskListGroups,
    contract: widgetContract,
    isSafeExternalUrl: isSafeExternalUrl,
    openUrl: openExternalUrlSafe,
    sendCommand: async function(command) {
      try {
        var res = await fetch("/api/widgets/command", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(command)
        });
        if (res.status === 401) { showAuthExpired(); return { ok: false, error: "unauthorized" }; }
        var json = await res.json().catch(function() { return {}; });
        if (res.ok && json && json.ok) {
          showErr("");
          return { ok: true };
        }
        showErr(TASK_COMMAND_SEND_ERROR_MESSAGE);
        return { ok: false, error: json && json.error };
      } catch (e) {
        showErr(TASK_COMMAND_SEND_ERROR_MESSAGE);
        return { ok: false, error: e && e.message };
      }
    },
    getFilterMode: function() { return readTaskAssigneeFilter(); },
    requestRerender: function() { renderWidget(); },
    pendingTimeoutMs: TASK_PENDING_TIMEOUT_MS,
    // 開始の確認は既定の window.confirm（見出しと本文だけ）。依頼ファイルが未設定なら開始ボタンを出さない。
    canSendCommands: function() { return !!(lastWidgetPayload && lastWidgetPayload.commandsConfigured); },
    startTimeoutMs: TASK_START_TIMEOUT_MS
  });
  return widgetViewController;
}

// ネイティブ select ピッカーを操作中（select にフォーカスがある）かを判定する。
// poll（2 秒周期）の再描画で DOM を作り直すとピッカーが選択前に閉じてしまうため、
// この間は poll 起因の再描画をスキップする（PC 版 shouldSkipTaskRenderForActiveEdit 相当）。
function isEditingWidgetControl() {
  var active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  if (taskListFilter && active === taskListFilter) return true;
  if (!taskListGroups || !taskListGroups.contains(active)) return false;
  return active.tagName === "SELECT";
}

function updateWidgetFilter(info) {
  if (!taskListFilter) return;

  if (!info || !info.filterEnabled) {
    taskListFilter.hidden = true;
    if (taskListLive && taskListLive.textContent !== "") taskListLive.textContent = "";
    return;
  }

  // 選択肢が変わったときだけ作り直す。poll 中に毎回 replace するとネイティブピッカーが閉じる。
  var options = Array.isArray(info.filterOptions) ? info.filterOptions : [];
  var currentOptions = Array.prototype.map.call(taskListFilter.options, function(opt) {
    return opt.value + ASSIGNEE_OPTION_FIELD_SEP + opt.textContent;
  }).join(ASSIGNEE_OPTION_ITEM_SEP);
  var nextOptions = options.map(function(opt) {
    return opt.value + ASSIGNEE_OPTION_FIELD_SEP + opt.label;
  }).join(ASSIGNEE_OPTION_ITEM_SEP);
  if (currentOptions !== nextOptions) {
    while (taskListFilter.firstChild) taskListFilter.removeChild(taskListFilter.firstChild);
    options.forEach(function(opt) {
      var el = document.createElement("option");
      el.value = opt.value;
      el.textContent = opt.label;
      taskListFilter.appendChild(el);
    });
  }
  taskListFilter.value = info.filterMode;
  taskListFilter.hidden = false;
  if (taskListLive && taskListLive.textContent !== info.visibleItems + "件表示") taskListLive.textContent = info.visibleItems + "件表示";
}

if (taskListFilter) {
  taskListFilter.addEventListener("change", function() {
    writeTaskAssigneeFilter(taskListFilter.value);
    renderWidget();
  });
}

// 一度でも新鮮な widget を見たら以後は表示を維持する（PC 版 computeTaskSectionVisibility と同じ考え方）。
// ブラウザ配信で require できないため最小限を再実装する。stale は widget があるときだけ意味を持つ。
function computeWidgetVisibility(widget, hasSeenFresh) {
  var stale = widgetContract.isWidgetStale(widget, {});
  var hasFresh = !!widget && !stale;
  var nextHasSeenFresh = hasSeenFresh === true || hasFresh;
  return {
    shouldShow: nextHasSeenFresh,
    stale: (!!widget && stale),
    hasSeenFresh: nextHasSeenFresh
  };
}

// GET /api/widgets の中継ペイロード { widget, legacyNotice, commandsConfigured } を描画する。
// widget があれば共有レンダラで描画し、無く legacyNotice のみのときはタスク語彙を復活させず
// 後方互換の注記だけを出す（dual-write 期間）。fromPoll のときはピッカー操作中の再描画を避ける。
function renderWidget(fromPoll) {
  if (!taskListSection || !taskListGroups) return;

  // ネイティブ select ピッカー操作中、または編集パネルで下書き編集中は poll 再描画をスキップする
  // （データは保持し、閉じた後の次回描画で最新化）。保存中・開始中は反映検知のため更新を通す。
  // ピッカー操作中でも、届いた一覧で開始中のタスクが終わるときは書き直す（見送ると「開始中…」が
  // 期限まで残るため）。2 秒ごとの poll で毎回書き直さないよう、終わるときの 1 回だけに絞る。
  var settlesStart = !!(
    widgetViewController
    && lastWidgetPayload
    && widgetViewController.isStartingSettledBy(lastWidgetPayload.widget || null)
  );
  if (
    fromPoll
    && !settlesStart
    && (
      isEditingWidgetControl()
      || (
        widgetViewController
        && widgetViewController.hasOpenEditor()
        && !widgetViewController.hasPending()
        && !widgetViewController.hasStarting()
      )
    )
  ) return;

  var payload = lastWidgetPayload;
  var widget = payload && payload.widget ? payload.widget : null;
  var legacyNotice = !!(payload && payload.legacyNotice);

  var visibility = computeWidgetVisibility(widget, hasSeenFreshWidget);
  hasSeenFreshWidget = visibility.hasSeenFresh;
  var stale = visibility.stale;
  var shouldShow = visibility.shouldShow || legacyNotice;

  taskListSection.hidden = !shouldShow;
  taskListSection.classList.toggle("is-stale", stale);

  // 注記は stale 優先。widget が無く legacyNotice のときだけ後方互換の注記を出す。
  // data-kind で配色を分ける（stale=danger / legacy=助言的な warning）。
  if (taskListStale) {
    if (stale) {
      taskListStale.dataset.kind = "stale";
      taskListStale.textContent = "Orchestrator 停止中";
      taskListStale.hidden = !shouldShow;
    } else if (legacyNotice) {
      taskListStale.dataset.kind = "legacy";
      taskListStale.textContent = WIDGET_LEGACY_NOTICE_TEXT;
      taskListStale.hidden = !shouldShow;
    } else {
      taskListStale.hidden = true;
    }
  }

  if (!shouldShow) {
    while (taskListGroups.firstChild) taskListGroups.removeChild(taskListGroups.firstChild);
    updateWidgetFilter(null);
    if (taskListCount) taskListCount.textContent = "";
    return;
  }

  var controller = ensureWidgetViewController();
  if (!controller) return;
  var info = controller.render(widget, { now: Date.now() });
  updateWidgetFilter(info);
  if (taskListCount) {
    if (info && info.filterEnabled) {
      taskListCount.textContent = info.visibleItems + " / " + info.totalItems + "件";
    } else {
      taskListCount.textContent = info ? info.totalItems + "件" : "";
    }
  }
}

// 送信の成否を返す（true: 受け付けられた）。断られた・通信に失敗したときは false を返し、呼び出し側は入力欄の文を残す。
async function send(termId, input) {
  try {
    var res = await fetch("/api/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ termId: termId, input: input })
    });
    if (res.status === 401) { showAuthExpired(); return; }
    if (!res.ok) {
      var body = await res.json().catch(function(){ return {}; });
      showErr(res.status === 409 && body && body.error === "resident-handoff-in-progress" ? RESIDENT_HANDOFF_SEND_ERROR_MESSAGE
        : res.status === 409 && body && body.error === "resident-restart-in-progress" ? RESIDENT_RESTART_SEND_ERROR_MESSAGE
        : res.status === 409 && body && body.error === "agent-launch-in-progress" ? AGENT_LAUNCH_SEND_ERROR_MESSAGE
        : res.status === 409 && body && body.error === "enter-not-sent" ? ENTER_NOT_SENT_ERROR_MESSAGE : TASK_COMMAND_SEND_ERROR_MESSAGE);
      return false;
    }
    showErr("");
    return true;
  } catch (e) {
    showErr(TASK_COMMAND_SEND_ERROR_MESSAGE);
    return false;
  }
}

// 入力欄の下書きの本文・改訂番号は、欄の部品（カードの描き直しで作り直される）ではなく、ペイン・欄の種類ごとの共有の入れ物に持つ。
// 利用者の入力のたびに改訂番号を 1 つ進める。送信の前に控え、成功したときに変わっていなければ、送った文のまま（変更なし）として空にする。
// 文字列の前方一致で「送った文」を見分けない（選び直して書き換えた文の先頭だけが消えるため）。欄が作り直されても、今の欄へ本文を戻す。
var drafts = {};
function draftStore(key) { return drafts[key] || (drafts[key] = { text: "", revision: 0, field: null }); }
function watchDraft(field, key) {
  var store = draftStore(key);
  store.field = field;
  field.value = store.text;
  field.addEventListener("input", function() { store.revision += 1; store.text = field.value; });
}
function draftRevision(key) { return draftStore(key).revision; }
// 送信に成功したとき、送信のあとに変更が無い（共有の改訂番号が同じ）ときだけ、今の入力欄を空にする。待つ間に足した・書き換えた文は、そのまま残す。
function clearSentDraft(key, revision) {
  var store = draftStore(key);
  if (store.revision !== revision) return;
  store.text = ""; store.revision += 1;
  if (store.field) store.field.value = "";
}

async function closeTerm(termId, label) {
  var nm = (label && label.trim()) ? label : ("Terminal " + termId);
  var background = cards[termId] && cards[termId].backgroundWorkRunning;
  var message = background
    ? '「' + nm + '」\n' + statusPresentation.getCloseConfirmation(cards[termId].statusLabel, true)
    : "「" + nm + "」を終了しますか？\n実行中のプロセス（claude 等）が停止し、元に戻せません。";
  if (!window.confirm(message)) return;
  try {
    var res = await fetch("/api/close-pane", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ termId: termId })
    });
    if (res.status === 401) { showAuthExpired(); return; }
    if (!res.ok) {
      var j = await res.json().catch(function(){ return {}; });
      showErr("終了失敗: " + (j.error || res.status));
    } else {
      showErr("");
    }
  } catch (e) {
    showErr("終了失敗: " + e.message);
  }
}

var list = document.getElementById("list");
var cards = {}; // termId -> { root, pre, name, cwd, dot, badge, head, chevron, orderControls, moveUpBtn, moveDownBtn }

var PANE_ORDER_KEY = "vkt_mobile_pane_order";
var paneOrder = []; // termId の表示順。保存値に無い新規端末は末尾へ追加する。
var visiblePaneOrder = []; // 現在描画対象の termId だけに絞った表示順。
try {
  var savedOrder = localStorage.getItem(PANE_ORDER_KEY);
  if (savedOrder) {
    var parsedOrder = JSON.parse(savedOrder);
    if (Array.isArray(parsedOrder)) {
      var orderSeen = {};
      paneOrder = parsedOrder.reduce(function(next, termId) {
        var id = String(termId);
        if (!orderSeen[id]) {
          orderSeen[id] = true;
          next.push(id);
        }
        return next;
      }, []);
    }
  }
} catch (e) { /* 壊れた JSON でも落とさない */ }

function savePaneOrder() {
  try { localStorage.setItem(PANE_ORDER_KEY, JSON.stringify(paneOrder)); }
  catch (e) { /* 保存失敗は無視（プライベートモード等） */ }
}

function getTermId(paneId, terminal) {
  return String(terminal && terminal.termId != null ? terminal.termId : paneId);
}

function isCloseLocked(terminal) {
  return !!(terminal && terminal.lock && terminal.lock.close === false);
}

function sortTerminalKeysByStatus(keys, terms) {
  // 新規端末を初めて末尾に足すときだけ、利用者に見えているステータス順で安定化する。
  return keys.slice().sort(function(a, b) {
    var ra = statusPresentation.getStatusRank(terms[a].displayStatus || terms[a].status);
    var rb = statusPresentation.getStatusRank(terms[b].displayStatus || terms[b].status);
    if (ra !== rb) return ra - rb;
    return getTermId(a, terms[a]).localeCompare(getTermId(b, terms[b]), undefined, { numeric: true });
  });
}

function syncPaneOrder(terms) {
  var keys = Object.keys(terms);
  var present = {};
  keys.forEach(function(paneId) {
    present[getTermId(paneId, terms[paneId])] = true;
  });

  var used = {};
  var next = [];
  paneOrder.forEach(function(termId) {
    var id = String(termId);
    if (!used[id]) {
      used[id] = true;
      next.push(id);
    }
  });

  var changed = next.length !== paneOrder.length;
  sortTerminalKeysByStatus(keys, terms).forEach(function(paneId) {
    var id = getTermId(paneId, terms[paneId]);
    if (!used[id]) {
      used[id] = true;
      next.push(id);
      changed = true;
    }
  });

  if (!changed) {
    for (var i = 0; i < next.length; i++) {
      if (next[i] !== paneOrder[i]) { changed = true; break; }
    }
  }
  paneOrder = next;
  if (changed) savePaneOrder();
  visiblePaneOrder = paneOrder.filter(function(termId) { return !!present[termId]; });
  return visiblePaneOrder;
}

function applyPaneOrder() {
  var showOrderControls = visiblePaneOrder.length > 1;
  visiblePaneOrder.forEach(function(termId, idx) {
    var c = cards[termId];
    if (!c) return;
    c.root.style.order = String(idx);
    c.orderControls.style.display = showOrderControls ? "" : "none";
    c.moveUpBtn.disabled = idx === 0;
    c.moveDownBtn.disabled = idx === visiblePaneOrder.length - 1;
  });
}

function movePane(termId, delta) {
  var id = String(termId);
  var idx = visiblePaneOrder.indexOf(id);
  if (idx < 0) return;
  var nextIdx = idx + delta;
  if (nextIdx < 0 || nextIdx >= visiblePaneOrder.length) return;
  visiblePaneOrder.splice(idx, 1);
  visiblePaneOrder.splice(nextIdx, 0, id);
  var visible = {};
  visiblePaneOrder.forEach(function(visibleId) { visible[visibleId] = true; });
  var nextVisibleIndex = 0;
  paneOrder = paneOrder.map(function(orderId) {
    if (!visible[orderId]) return orderId;
    return visiblePaneOrder[nextVisibleIndex++];
  });
  savePaneOrder();
  applyPaneOrder();
}

// 折り畳み状態は cards とは独立した plain object で持つ（termId -> bool）。
// 理由: render() 末尾で states から消えた端末は cards[termId].root.remove() され
// cards から消える。端末が一瞬消えて復活すると ensureCard がまっさらな DOM を
// 作り直すため、DOM の classList を状態の真実にすると吹き飛ぶ。collapsed を
// 別管理し、render のカード更新ループで毎回 classList を当て直すことで
// 再描画・復活をまたいで状態を一致させる。
var COLLAPSE_KEY = "vkt.collapsed";
var collapsed = {}; // termId -> bool
var expandedOutput = {}; // termId -> bool

// 非表示中も読書位置を保持し、初めて見せる出力だけ末尾から表示する。
function restoreOutputScroll(node, force) {
  var visible = node.getClientRects().length > 0;
  var wasVisible = node.outputVisible;
  node.outputVisible = visible;
  if (!visible || (wasVisible && !force)) return;
  node.scrollTop = node.outputFollow !== false ? node.scrollHeight : (node.outputTop || 0);
}
// 先頭行だけでなく残る文字列全体を照合し、繰り返し行での誤一致を防ぐ。
function removedOutputHeight(node, next) {
  var old = node.textContent;
  if (!old || !next || next.startsWith(old) || !node.firstChild || !node.getClientRects().length) return 0;
  for (var k = old.indexOf("\n") + 1; k > 0 && k < old.length; k = old.indexOf("\n", k) + 1) {
    if (!next.startsWith(old.slice(k))) continue;
    var range = document.createRange();
    range.setStart(node.firstChild, 0);
    range.setEnd(node.firstChild, 1);
    var startRect = range.getBoundingClientRect();
    range.setStart(node.firstChild, k);
    range.setEnd(node.firstChild, k + 1);
    var remainingRect = range.getBoundingClientRect();
    // 空の矩形では位置を測れないため、読書位置を補正しない。
    if ((!startRect.width && !startRect.height) || (!remainingRect.width && !remainingRect.height)) return 0;
    return remainingRect.top - startRect.top;
  }
  return 0;
}
function updateOutputScroll(node, update, nextText) {
  if (node.getClientRects().length && node.outputInitialized) {
    node.outputFollow = VKMobilePreview.isNearOutputBottom(node.scrollHeight, node.scrollTop, node.clientHeight);
    node.outputTop = node.scrollTop;
  }
  var removedHeight = node.outputFollow === false && typeof nextText === "string"
    ? removedOutputHeight(node, nextText) : 0;
  update();
  node.outputTop = Math.max(0, (node.outputTop || 0) - removedHeight);
  restoreOutputScroll(node, true);
}
function setupOutputScroll(node, label) {
  node.tabIndex = 0;
  node.setAttribute("role", "region");
  node.setAttribute("aria-label", label);
  node.addEventListener("scroll", function() {
    if (!node.getClientRects().length) return;
    node.outputInitialized = true;
    node.outputTop = node.scrollTop;
    node.outputFollow = VKMobilePreview.isNearOutputBottom(node.scrollHeight, node.scrollTop, node.clientHeight);
  }, { passive: true });
}

// 表示文字数と開閉ボタンを、保持中の全文と開閉状態からそろえる。
function syncPreviousOutput(card, termId) {
  var fullText = card.fullText || "";
  var canExpand = VKMobilePreview.tailLines(fullText, 3000) !== fullText;
  if (!canExpand) expandedOutput[termId] = false;
  var expanded = !!expandedOutput[termId];
  var next = VKMobilePreview.tailLines(fullText, expanded ? 16000 : 3000);
  card.showPrevious.hidden = !canExpand;
  card.showPrevious.textContent = expanded ? "前の出力をたたむ" : "前の出力を表示";
  card.showPrevious.setAttribute("aria-expanded", String(expanded));
  card.collapsePrevious.hidden = !expanded;
  card.collapsePrevious.setAttribute("aria-expanded", String(expanded));
  if (next !== card.lastText) {
    updateOutputScroll(card.pre, function() { card.pre.textContent = next; }, next);
    card.lastText = next;
  }
}
try {
  var saved = localStorage.getItem(COLLAPSE_KEY);
  if (saved) {
    var parsed = JSON.parse(saved);
    if (parsed && typeof parsed === "object") collapsed = parsed;
  }
} catch (e) { /* 壊れた JSON でも落とさない */ }

function saveCollapsed() {
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsed)); }
  catch (e) { /* 保存失敗は無視（プライベートモード等） */ }
}

// chevron / aria-expanded を collapsed 状態に同期
function syncCollapseUI(c, termId) {
  var isCollapsed = !!collapsed[termId];
  c.root.classList.toggle("collapsed", isCollapsed);
  c.head.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
  c.chevron.textContent = isCollapsed ? "▲" : "▼";
  restoreOutputScroll(c.pre);
  restoreOutputScroll(c.chat);
}

function toggleCollapse(termId) {
  var c = cards[termId];
  if (!c) return;
  collapsed[termId] = !collapsed[termId];
  syncCollapseUI(c, termId);
  saveCollapsed();
}

function ensureCard(termId) {
  if (cards[termId]) return cards[termId];
  var root = document.createElement("div"); root.className = "card";

  var head = document.createElement("div"); head.className = "card-head";
  var headMain = document.createElement("div"); headMain.className = "card-head-main";
  var headMeta = document.createElement("div"); headMeta.className = "card-head-meta";
  var dot = document.createElement("span"); dot.className = "dot"; dot.dataset.status = "idle";
  var title = document.createElement("a"); title.className = "card-title";
  var name = document.createElement("div"); name.className = "name";
  var cwd = document.createElement("div"); cwd.className = "cwd";
  title.appendChild(name); title.appendChild(cwd);
  var badge = document.createElement("span"); badge.className = "badge"; badge.dataset.status = "idle"; badge.hidden = true;
  badge.setAttribute("role", "status");
  badge.setAttribute("aria-live", "polite");
  // PR リンク（issue #53）。ヘッダ帯に置くことで折り畳んでも残り、PC の「常時表示」方針と整合する。
  // モバイルは通常ブラウザなので実 URL を href に入れた通常リンク（target=_blank）にする。
  // href へのセットは render() 側で isSafeHttpUrl() を通った値だけ行う。
  var prLink = document.createElement("a");
  prLink.className = "pr-link"; // 初期は display:none。.show 付与で表示
  prLink.target = "_blank";
  prLink.rel = "noopener noreferrer";
  prLink.setAttribute("aria-label", "プルリクエストを開く");
  var prLabel = document.createElement("span"); prLabel.textContent = "PR";
  var prIcon = document.createElement("span"); prIcon.className = "pr-icon";
  prIcon.setAttribute("aria-hidden", "true"); prIcon.textContent = "↗";
  prLink.appendChild(prLabel); prLink.appendChild(prIcon);
  var orderControls = document.createElement("span"); orderControls.className = "pane-order-controls";
  var moveUpBtn = document.createElement("button");
  moveUpBtn.type = "button"; moveUpBtn.className = "pane-order-button";
  moveUpBtn.textContent = "↑"; moveUpBtn.setAttribute("aria-label", "1つ上へ移動");
  moveUpBtn.addEventListener("click", function() { movePane(termId, -1); });
  var moveDownBtn = document.createElement("button");
  moveDownBtn.type = "button"; moveDownBtn.className = "pane-order-button";
  moveDownBtn.textContent = "↓"; moveDownBtn.setAttribute("aria-label", "1つ下へ移動");
  moveDownBtn.addEventListener("click", function() { movePane(termId, 1); });
  orderControls.appendChild(moveUpBtn); orderControls.appendChild(moveDownBtn);
  var chevron = document.createElement("span"); chevron.className = "chevron";
  chevron.setAttribute("aria-hidden", "true"); chevron.textContent = "▼";
  headMain.appendChild(dot); headMain.appendChild(title);
  headMeta.appendChild(badge); headMeta.appendChild(prLink); headMeta.appendChild(orderControls); headMeta.appendChild(chevron);
  head.appendChild(headMain); head.appendChild(headMeta);

  // ヘッダ帯全体をタップで開閉トグル。将来ヘッダ内に
  // ボタン/入力/リンクを置いた場合の保険で、それらをタップした時はトグルしない。
  head.setAttribute("role", "button");
  head.setAttribute("tabindex", "0");
  function onHeadToggle(e) {
    if (e.target.closest("button, input, a[href]")) return;
    toggleCollapse(termId);
  }
  head.addEventListener("click", onHeadToggle);
  head.addEventListener("keydown", function(e) {
    if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
      if (e.target.closest("button, input, a[href]")) return;
      e.preventDefault();
      onHeadToggle(e);
    }
  });

  var showPrevious = document.createElement("button");
  showPrevious.type = "button";
  showPrevious.className = "show-previous";
  showPrevious.textContent = "前の出力を表示";
  showPrevious.setAttribute("aria-expanded", "false");
  showPrevious.hidden = true;
  var collapsePrevious = document.createElement("button");
  collapsePrevious.type = "button";
  collapsePrevious.className = "show-previous";
  collapsePrevious.textContent = "前の出力をたたむ";
  collapsePrevious.setAttribute("aria-expanded", "true");
  collapsePrevious.hidden = true;
  function togglePrevious() {
    var card = cards[termId];
    if (!card) return;
    expandedOutput[termId] = !expandedOutput[termId];
    syncPreviousOutput(card, termId);
    // 展開した過去出力の先頭を見せ、直後のポーリングでも末尾へ飛ばさない。
    card.pre.outputFollow = !expandedOutput[termId];
    card.pre.outputTop = 0;
    card.pre.outputInitialized = true;
    restoreOutputScroll(card.pre, true);
    if (!expandedOutput[termId]) {
      card.showPrevious.focus({ preventScroll: true });
      var header = document.querySelector("header");
      var headerBottom = header ? header.getBoundingClientRect().bottom : 0;
      var cardTop = card.root.getBoundingClientRect().top;
      // 枠線の外端を基準にし、スクロール位置の丸め後もヘッダーとの間隔を確保する。
      if (cardTop < headerBottom || cardTop >= window.innerHeight) {
        window.scrollTo(0, Math.floor(window.scrollY + cardTop - (header ? header.offsetHeight : 0) - 8));
      }
    }
  }
  showPrevious.addEventListener("click", togglePrevious);
  collapsePrevious.addEventListener("click", togglePrevious);
  var pre = document.createElement("pre"); pre.className = "lines";
  setupOutputScroll(pre, "端末の出力");
  var mode = document.createElement("div"); mode.className = "chat-mode";
  var chatButton = document.createElement("button"); chatButton.textContent = "チャット";
  var terminalButton = document.createElement("button"); terminalButton.textContent = "端末";
  var chat = document.createElement("div"); chat.className = "chat-messages";
  setupOutputScroll(chat, "チャットの会話");
  var unavailable = document.createElement("div"); unavailable.className = "chat-unavailable";
  unavailable.textContent = "このペインはチャット表示にできません。端末表示に切り替えてください。";
  var switchTerminal = document.createElement("button"); switchTerminal.textContent = "端末表示に切り替える";
  var fullButton = document.createElement("button"); fullButton.textContent = "全画面で読む"; fullButton.className = "chat-full-button";
  var question = document.createElement("div"); question.className = "chat-question";
  chatButton.addEventListener("click", function() { setChatMode(termId, "chat"); });
  terminalButton.addEventListener("click", function() { setChatMode(termId, "terminal"); });
  switchTerminal.addEventListener("click", function() { setChatMode(termId, "terminal"); });
  fullButton.addEventListener("click", function() { openChatFull(termId); });
  unavailable.appendChild(switchTerminal);
  mode.appendChild(chatButton); mode.appendChild(terminalButton);

  var actions = document.createElement("div"); actions.className = "actions";
  // 自由入力
  var sendrow = document.createElement("div"); sendrow.className = "sendrow";
  var inp = document.createElement("input");
  inp.type = "text"; inp.placeholder = "コマンド/テキスト"; inp.autocapitalize = "off";
  inp.autocomplete = "off"; inp.spellcheck = false;
  watchDraft(inp, "card:" + termId);
  var sbtn = document.createElement("button"); sbtn.textContent = "送信";
  var sending = false;
  async function doSend() {
    var v = inp.value;
    if (v === "" || sending) return;
    sending = true;
    var revision = draftRevision("card:" + termId);
    var ok = await send(termId, getChatMode(termId) === "chat" || nlToggle.checked ? v + "\r" : v);
    sending = false;
    if (ok) clearSentDraft("card:" + termId, revision);
  }
  sbtn.addEventListener("click", doSend);
  inp.addEventListener("keydown", function(e) { if (e.key === "Enter") doSend(); });
  sendrow.appendChild(inp); sendrow.appendChild(sbtn);
  var nlLabel = document.createElement("label"); nlLabel.className = "nl-toggle";
  var nlToggle = document.createElement("input"); nlToggle.type = "checkbox"; nlToggle.checked = true;
  nlLabel.appendChild(nlToggle);
  nlLabel.appendChild(document.createTextNode("末尾に改行(↵)を付ける"));

  actions.appendChild(question);
  actions.appendChild(sendrow);
  actions.appendChild(nlLabel);

  // ペイン終了ボタン（issue #100）。破壊的操作なので最下段・独立行・全幅・塗り赤。
  var killRow = document.createElement("div"); killRow.className = "row danger-row";
  var killBtn = document.createElement("button");
  killBtn.className = "k kill"; killBtn.textContent = "✕ ターミナルを終了";
  killBtn.addEventListener("click", function() {
    if (cards[termId] && cards[termId].closeLocked) return;
    closeTerm(termId, name.textContent);
  });
  killRow.appendChild(killBtn);
  actions.appendChild(killRow);

  root.appendChild(head); root.appendChild(mode); root.appendChild(showPrevious); root.appendChild(pre); root.appendChild(collapsePrevious); root.appendChild(chat); root.appendChild(unavailable); root.appendChild(fullButton); root.appendChild(actions);
  list.appendChild(root);

  cards[termId] = { root: root, pre: pre, mode: mode, chatButton: chatButton, terminalButton: terminalButton, chat: chat, unavailable: unavailable, fullButton: fullButton, question: question, inp: inp, showPrevious: showPrevious, collapsePrevious: collapsePrevious, name: name, cwd: cwd, dot: dot, badge: badge,
    title: title,
    prLink: prLink, prIcon: prIcon, head: head, chevron: chevron, orderControls: orderControls, killBtn: killBtn,
    moveUpBtn: moveUpBtn, moveDownBtn: moveDownBtn };
  // 復活時を含め、現在の collapsed 状態を初期反映
  syncCollapseUI(cards[termId], termId);
  return cards[termId];
}

// 使用量カード（issue #69 → #73）。data.usage があれば表示、無ければカードごと隠す。
//   - source === 'oauth'（公式 usage API）: セッション% / 週間% の 2 バー表示。
//     percent は百分率（17 = 17%）、resetAtMs は epoch ms。2 秒ポーリングに相乗りして
//     残り時間表示も自然に追従する。
//   - それ以外（source === 'transcript' フォールバック）: 従来表示のまま。
// 文字列は textContent で入れるので XSS 面も安全。
var usageCard = document.getElementById("usage-card");
var codexUsageCard = document.getElementById("codex-usage-card");
var appVersionFooter = document.getElementById("app-version-footer");
var appTitleHeading = document.querySelector("header h1");

// ヘッダー／タブ／フッターに表示するアプリ名。呼び出し元が env VK_TERMINALS_APP_TITLE を
// 渡すと main が /api/states の appTitle で伝えてくる。未指定時は既定の "VK Terminals"。
var appTitle = "VK Terminals";

function renderAppTitle(title) {
  var t = typeof title === "string" ? title.trim() : "";
  appTitle = t || "VK Terminals";
  if (appTitleHeading) appTitleHeading.textContent = appTitle;
  document.title = appTitle + " - Remote";
}

function renderAppVersion(version) {
  if (!appVersionFooter) return;
  var v = typeof version === "string" ? version.trim() : "";
  if (!v) {
    appVersionFooter.textContent = "";
    appVersionFooter.classList.remove("show");
    return;
  }
  appVersionFooter.textContent = appTitle + " v" + v;
  appVersionFooter.classList.add("show");
}

// 残り時間（ms）→「◯時間◯分後にリセット」
function fmtRemainingJa(ms) {
  if (typeof ms !== "number" || !isFinite(ms) || ms <= 0) return "まもなくリセット";
  var totalMin = Math.floor(ms / 60000);
  var h = Math.floor(totalMin / 60);
  var m = totalMin % 60;
  if (h > 0) return h + "時間" + m + "分後にリセット";
  if (m > 0) return m + "分後にリセット";
  return "まもなくリセット";
}

// epoch ms →「金 18:59 にリセット」（ローカル時刻）
function fmtResetDayTimeJa(ms) {
  var d = new Date(ms);
  var wd = ["日", "月", "火", "水", "木", "金", "土"][d.getDay()];
  var hh = String(d.getHours()).padStart(2, "0");
  var mm = String(d.getMinutes()).padStart(2, "0");
  return wd + " " + hh + ":" + mm + " にリセット";
}

// 期限切れ（Codex のみ・issue #399）区分の案内文。値・進捗バー・リセット行を差し替える。
var USAGE_EXPIRED_VALUE_TEXT = "未確認";
var USAGE_EXPIRED_RESET_TEXT = "次に使うと最新の状態に更新されます";
var USAGE_EXPIRED_VALUETEXT = "未確認（リセット時刻を過ぎたため確認できていません）";

// 公式データ 1 区分（セッション / 週間）の行を更新する。
// mode: "remaining" は残り時間表示、"datetime" はリセット日時表示。
// entry.expired === true （Codex がリセット時刻を過ぎても再取得で確認できない区分）のときは
// 「〇% 使用済み」を出さず、バー幅 0%・ニュートラル色（level-unknown）、リセット行は案内文に
// 差し替える。要素を使い回すため、通常表示に戻ったときに前回の状態（aria-valuetext・title 等）
// が残らないよう明示的に消す。
function renderOauthRow(prefix, entry, mode) {
  var sec = document.getElementById(prefix + "-sec");
  if (!sec) return;
  var pctEl = document.getElementById(prefix + "-pct");
  var fill = document.getElementById(prefix + "-fill");
  var track = document.getElementById(prefix + "-track");
  var resetEl = document.getElementById(prefix + "-reset");

  if (!entry) { sec.hidden = true; return; }

  if (entry.expired === true) {
    sec.hidden = false;
    pctEl.textContent = USAGE_EXPIRED_VALUE_TEXT;
    pctEl.title = USAGE_EXPIRED_VALUE_TEXT;
    fill.style.width = "0%";
    fill.className = "u-fill level-unknown";
    if (track) {
      track.removeAttribute("aria-valuenow");
      track.setAttribute("aria-valuetext", USAGE_EXPIRED_VALUETEXT);
    }
    resetEl.textContent = USAGE_EXPIRED_RESET_TEXT;
    resetEl.title = USAGE_EXPIRED_RESET_TEXT;
    return;
  }

  var pct = entry && typeof entry.percent === "number" && isFinite(entry.percent)
    ? Math.max(0, Math.min(100, entry.percent)) : null;
  if (pct === null) { sec.hidden = true; return; }
  sec.hidden = false;
  pctEl.textContent = Math.round(pct) + "% 使用済み";
  pctEl.removeAttribute("title");
  fill.style.width = pct + "%";
  // 公式% のみ閾値カラー（〜70% 青 / 70〜90% アンバー / 90%〜 赤）
  fill.className = "u-fill" + (pct >= 90 ? " level-crit" : pct >= 70 ? " level-warn" : "");
  // SR 向け progressbar の現在値を更新（role / min / max は HTML 側で静的付与済み）。
  // 期限切れ表示から戻った場合に備え aria-valuetext は明示的に外す。
  if (track) {
    track.setAttribute("aria-valuenow", String(Math.round(pct)));
    track.removeAttribute("aria-valuetext");
  }
  if (entry.resetAtMs && isFinite(entry.resetAtMs)) {
    resetEl.textContent = mode === "remaining"
      ? fmtRemainingJa(entry.resetAtMs - Date.now())
      : fmtResetDayTimeJa(entry.resetAtMs);
  } else {
    resetEl.textContent = "";
  }
  resetEl.removeAttribute("title");
}

function renderUsage(usage) {
  if (!usageCard) return;
  var oauthBox = document.getElementById("usage-oauth");
  var lineRow = document.getElementById("usage-line");
  var barRow = document.getElementById("usage-bar");
  var noteRow = document.getElementById("usage-note");

  // 公式 usage API 取得時: 2 バー表示（フォールバック行は隠す）
  if (usage && usage.source === "oauth" && (usage.session || usage.weekly)) {
    renderOauthRow("uo-session", usage.session, "remaining");
    renderOauthRow("uo-weekly", usage.weekly, "datetime");
    oauthBox.hidden = false;
    lineRow.hidden = true;
    barRow.hidden = true;
    noteRow.hidden = true;
    usageCard.classList.add("show");
    return;
  }

  // フォールバック（トランスクリプト集計）: 従来表示
  oauthBox.hidden = true;
  if (!usage || !usage.mobileText) {
    usageCard.classList.remove("show");
    return;
  }
  lineRow.hidden = false;
  document.getElementById("usage-text").textContent = usage.mobileText;
  // ピーク比（バー）行は utilization がある時だけ表示。無い時は 0% 誤読を避けて行ごと隠す。
  if (usage.barText) {
    document.getElementById("usage-marks").textContent = usage.bar || "";
    document.getElementById("usage-percent").textContent = usage.barText;
    noteRow.textContent = usage.peakNote || "";
    barRow.hidden = false;
    noteRow.hidden = !usage.peakNote;
  } else {
    barRow.hidden = true;
    noteRow.hidden = true;
  }
  usageCard.classList.add("show");
}

// Codex 使用量カード（issue #218）。PC 版サイドバー（renderCodexUsageView）と対称に描画する。
//   - usage が falsy または usage.empty === true のときはカードごと隠す（Codex 未使用ユーザー）。
//   - session / weekly は Claude カードと同じ renderOauthRow を流用（prefix "co-session" / "co-weekly"）。
//   - tokens（{ todayText, weeklyText }）があれば「今日 ◯ / 今週 ◯ トークン」を表示。
//   - stale === true のときは直近値表示中の注記を出す（PC 版と対称）。
// 文字列は textContent で入れるので XSS 面も安全。
function renderCodexUsage(usage) {
  if (!codexUsageCard) return;
  // データ無し・空スナップショットはカードごと非表示にする。
  if (!usage || usage.empty === true) {
    codexUsageCard.classList.remove("show");
    return;
  }

  var oauthBox = document.getElementById("codex-usage-oauth");
  var staleNote = document.getElementById("co-stale-note");
  var tokensBox = document.getElementById("co-tokens");

  // 直近取得値を表示している旨の注記（PC 版 renderCodexUsageView と同文）。
  if (usage.stale === true) {
    staleNote.textContent = "直近に取得した値を表示しています（最新の取得に一時的に失敗しました）";
    staleNote.hidden = false;
  } else {
    staleNote.textContent = "";
    staleNote.hidden = true;
  }

  // セッション% / 週間% の 2 バー（Claude カードと同じ描画関数を流用）。
  if (usage.session || usage.weekly) {
    renderOauthRow("co-session", usage.session, "remaining");
    renderOauthRow("co-weekly", usage.weekly, "datetime");
    oauthBox.hidden = false;
  } else {
    oauthBox.hidden = true;
  }

  // トークン数（今日 / 今週）。PC 版 buildCodexTokenUsageSection の表記に合わせる。
  if (usage.tokens) {
    var today = usage.tokens.todayText ? usage.tokens.todayText : "0";
    var weekly = usage.tokens.weeklyText ? usage.tokens.weeklyText : "0";
    document.getElementById("co-tokens-today").textContent = "今日 " + today;
    document.getElementById("co-tokens-weekly").textContent = "今週 " + weekly + " トークン";
    tokensBox.hidden = false;
  } else {
    tokensBox.hidden = true;
  }

  codexUsageCard.classList.add("show");
}

function render(data) {
  renderAppTitle(data.appTitle);
  renderAppVersion(data.version);
  renderUsage(data.usage);
  renderCodexUsage(data.codexUsage);
  var terms = data.terminals || {};
  var keys = Object.keys(terms);
  var termById = {};
  keys.forEach(function(paneId) {
    termById[getTermId(paneId, terms[paneId])] = terms[paneId];
  });
  var orderedTermIds = syncPaneOrder(terms);

  var seen = {};
  orderedTermIds.forEach(function(termId) {
    var t = termById[termId];
    if (!t) return;
    seen[termId] = true;
    var c = ensureCard(termId);
    var st = t.displayStatus || t.status || "idle";
    // paneNote（issue #536）が効いているときは、文言と色だけを見守り中・完了に差し替える。
    var statusView = statusPresentation.getStatusPresentation(st, t.apiPaneNote);
    c.dot.dataset.status = statusView.visualStatus;
    c.badge.dataset.status = statusView.visualStatus;
    c.statusLabel = statusView.label;
    c.backgroundWorkRunning = t.backgroundWorkRunning === true;
    c.badge.title = t.backgroundWorkRunning ? statusPresentation.BACKGROUND_WORK_REASON : "";
    if (c.badge.textContent !== statusView.label) c.badge.textContent = statusView.label;
    if (c.badge.hidden !== !statusView.label) c.badge.hidden = !statusView.label;
    if (statusView.ariaLabel) {
      if (c.badge.getAttribute("aria-label") !== statusView.ariaLabel) c.badge.setAttribute("aria-label", statusView.ariaLabel);
    } else {
      if (c.badge.hasAttribute("aria-label")) c.badge.removeAttribute("aria-label");
    }
    // displayTitle = apiTitle || taskTitle（main 側 getDisplayTitle と同じ値）。
    // 旧 t.title は存在しないフィールドで常に空だったため、必ず "Terminal N" に
    // フォールバックしていた不具合を修正（issue: モバイル側でタスク名が出ない）。
    var title = t.displayTitle || t.apiTitle || t.taskTitle || "";
    c.name.textContent = title.trim() ? title : ("Terminal " + termId);
    c.pre.setAttribute("aria-label", "端末の出力: " + c.name.textContent);
    c.chat.setAttribute("aria-label", "チャットの会話: " + c.name.textContent);
    c.closeLocked = isCloseLocked(t);
    c.killBtn.classList.toggle("is-locked", c.closeLocked);
    if (c.closeLocked) {
      c.killBtn.textContent = "🔒 保護中（閉じられません）";
      c.killBtn.setAttribute("aria-disabled", "true");
      c.killBtn.setAttribute("aria-label", "このペインは保護されています（閉じられません）");
      c.killBtn.setAttribute("title", "このペインは保護されています（閉じられません）");
    } else {
      c.killBtn.textContent = "✕ ターミナルを終了";
      c.killBtn.removeAttribute("aria-disabled");
      c.killBtn.setAttribute("aria-label", (c.name.textContent || ("Terminal " + termId)) + " を終了する（実行中プロセスを停止）");
      c.killBtn.removeAttribute("title");
    }
    c.cwd.textContent = t.cwdShort || t.cwd || "";
    // タイトルリンクは PC 版と同じく apiUrl（issue / 任意 URL）を使う。
    // PR リンクボタンは apiPrUrl を使い、両者を独立して判定する。
    if (isSafeHttpUrl(t.apiUrl)) {
      c.title.href = t.apiUrl;
      c.title.target = "_blank";
      c.title.rel = "noopener noreferrer";
      c.title.classList.add("is-link");
      c.title.setAttribute("aria-label", c.name.textContent + " のリンクを新しいタブで開く");
    } else {
      c.title.removeAttribute("href");
      c.title.removeAttribute("target");
      c.title.removeAttribute("rel");
      c.title.classList.remove("is-link");
      c.title.removeAttribute("aria-label");
    }
    // PR リンク（issue #53 / #363）。安全な http(s) URL のときだけ href にセットして表示、
    // そうでなければ href を空にして非表示にする。
    // apiWaitingMerge は apiPrMerged と同じ states レポート経路（GET /api/states）で
    // 届くため、PC と同じ 3 状態（open / awaiting-merge / merged）をそのまま表示できる。
    // フィールド名（apiWaitingMerge）は送信側（vk-orchestrator#389）が GET /api/states から
    // 読み戻す名前に合わせている。getPrBadgePresentation の options キー（prWaitingMerge）は
    // 内部限定の名前のため合わせていない。
    if (isSafeHttpUrl(t.apiPrUrl)) {
      var prPresentation = prBadge.getPrBadgePresentation(t.apiPrMerged, { external: false, prWaitingMerge: t.apiWaitingMerge });
      c.prLink.href = t.apiPrUrl;
      c.prLink.title = prPresentation.titleLabel + "\n" + t.apiPrUrl;
      c.prLink.classList.add("show");
      c.prLink.classList.toggle("merged", prPresentation.merged);
      c.prLink.classList.toggle("awaiting-merge", prPresentation.waitingMerge);
      c.prLink.setAttribute("aria-label", prPresentation.ariaLabel);
      c.prIcon.textContent = prPresentation.icon;
    } else {
      var hiddenPrPresentation = prBadge.getPrBadgePresentation(false, { external: false });
      c.prLink.removeAttribute("href");
      c.prLink.removeAttribute("title");
      c.prLink.classList.remove("show");
      c.prLink.classList.remove("merged");
      c.prLink.classList.remove("awaiting-merge");
      c.prLink.setAttribute("aria-label", hiddenPrPresentation.ariaLabel);
      c.prIcon.textContent = hiddenPrPresentation.icon;
    }
    // 罫線・装飾行を除去してから末尾を切り出し、読める直近出力を残す。
    var cleaned = sanitizeMobilePreviewText(stripAnsi(t.lastLines || ""))
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    c.fullText = cleaned;
    syncPreviousOutput(c, termId);
    c.lastLines = cleaned;
    c.waiting = st === "waiting";
    c.status = st;
    renderChatCard(termId);
    // 折り畳み状態を毎回当て直す（再描画・端末の消失→復活をまたいで一致させる）
    syncCollapseUI(c, termId);
  });
  // 消えた端末のカードを削除
  Object.keys(cards).forEach(function(termId) {
    if (!seen[termId]) { if (chatFull?.id === termId) closeChatFull(); cards[termId].root.remove(); delete cards[termId]; }
  });
  // CSS order で並び替え（DOM移動をやめてモバイルでの入力フォーカス消失を防ぐ）
  applyPaneOrder();

  if (keys.length === 0) {
    if (!document.getElementById("empty")) {
      var e = document.createElement("div"); e.className = "empty"; e.id = "empty";
      e.textContent = "稼働中のターミナルがありません";
      list.appendChild(e);
    }
  } else {
    var e = document.getElementById("empty"); if (e) e.remove();
  }

  var d = new Date(data.updatedAt || Date.now());
  var hh = String(d.getHours()).padStart(2, "0");
  var mm = String(d.getMinutes()).padStart(2, "0");
  var ss = String(d.getSeconds()).padStart(2, "0");
  document.getElementById("meta").textContent = keys.length + "台 · " + hh + ":" + mm + ":" + ss;
}

async function poll() {
  try {
    var responses = await Promise.all([
      fetch("/api/states", { cache: "no-store" }),
      fetch("/api/widgets", { cache: "no-store" })
    ]);
    if (responses[0].status === 401 || responses[1].status === 401) {
      showAuthExpired();
      return;
    }
    if (!responses[0].ok) throw new Error("/api/states HTTP " + responses[0].status);
    if (!responses[1].ok) throw new Error("/api/widgets HTTP " + responses[1].status);
    var payloads = await Promise.all([
      responses[0].json(),
      responses[1].json()
    ]);
    var data = payloads[0];
    lastWidgetPayload = payloads[1] || null;
    render(data);
    pollChatCards();
    // fromPoll=true: ネイティブ select ピッカー操作中の再描画を避ける。
    renderWidget(true);
    // 初回描画でカードが #list に入った後に一度だけスクロール位置を復元する。
    // 2 回目以降のポーリング再描画では呼ばない（ユーザーのスクロール操作と競合させない）。
    restoreScrollOnce();
    showErr("");
  } catch (e) {
    document.getElementById("meta").textContent = "接続エラー";
    showErr("状態取得に失敗: " + e.message);
  }
}

// ペイン追加ボタン（issue #217）。
// useDefaults: true を明示して POST /api/new-pane を呼ぶ。この経路だけ renderer 側で
// cwd/noClaude 省略時に config 既定値（newPaneStartupDir / !newPaneAutoLaunchClaude）が
// 補われ、デスクトップの「＋」ボタンと同じ挙動になる（他の API 呼び出し元は非影響）。
var addPaneBtn = document.getElementById("add-pane-btn");
var addPaneIcon = addPaneBtn ? addPaneBtn.querySelector(".add-pane-icon") : null;
var addPaneLabel = addPaneBtn ? addPaneBtn.querySelector(".add-pane-label") : null;
var addPaneInFlight = false;
// main の追加要求は 15 秒で応答するため、それを受け取るまで「追加中…」を維持する。
var ADD_PANE_TIMEOUT_MS = 20000;

function setAddPaneBusy(busy) {
  if (!addPaneBtn) return;
  addPaneInFlight = busy;
  addPaneBtn.disabled = busy;
  // アクセシブル名は aria-label で「ペインを追加」に固定し、in-flight は aria-busy で伝える。
  if (busy) addPaneBtn.setAttribute("aria-busy", "true");
  else addPaneBtn.removeAttribute("aria-busy");
  if (addPaneLabel) addPaneLabel.textContent = busy ? "追加中…" : "ペインを追加";
  if (addPaneIcon) addPaneIcon.hidden = busy;
}

async function requestNewPane() {
  if (addPaneInFlight) return;
  setAddPaneBusy(true);
  // ハング対策のタイムアウト。応答が来なくても必ず解除＋エラー表示する。
  var settled = false;
  var timer = setTimeout(function () {
    if (settled) return;
    settled = true;
    setAddPaneBusy(false);
    showErr("追加失敗: タイムアウト");
  }, ADD_PANE_TIMEOUT_MS);
  try {
    var res = await fetch("/api/new-pane", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ useDefaults: true })
    });
    if (res.status === 401) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setAddPaneBusy(false);
      showAuthExpired();
      return;
    }
    var j = await res.json().catch(function () { return {}; });
    if (settled) return; // タイムアウト後に遅れて届いた応答は無視（多重解除・上書きを防ぐ）
    settled = true;
    clearTimeout(timer);
    if (!res.ok || !j.ok) {
      setAddPaneBusy(false);
      showErr("追加失敗: " + (j.error || res.status));
      return;
    }
    showErr("");
    // 次ポーリング（約2秒）を待たず即再取得して新カードを早く描画する。
    await poll();
    // 新しい termId のカードへスクロール（この時点で描画済みなら）。
    var newId = j.termId != null ? String(j.termId) : "";
    if (newId && cards[newId] && cards[newId].root && typeof cards[newId].root.scrollIntoView === "function") {
      cards[newId].root.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    setAddPaneBusy(false);
  } catch (e) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    setAddPaneBusy(false);
    showErr("追加失敗: " + e.message);
  }
}

if (addPaneBtn) addPaneBtn.addEventListener("click", requestNewPane);

// 認証切れ表示の「再読み込み」ボタン（issue #313）。自動更新は止まっているため、
// 再開する唯一の手段はページのリロード（＝この場でボタンからも行えるようにする）。
var authExpiredReloadBtn = document.getElementById("auth-expired-reload");
if (authExpiredReloadBtn) {
  authExpiredReloadBtn.addEventListener("click", function () { location.reload(); });
}

// 自己再帰 setTimeout で逐次実行を保証（setInterval だと前回 fetch 完了前に
// 次が走り、古い結果が新しい結果を上書きしうるため）。
// authExpired 検知後は再スケジュールしない（=自動更新を止める）。再開はリロードのみ。
(function loop() {
  if (authExpired) return;
  poll().finally(function () {
    if (!authExpired) setTimeout(loop, 2000);
  });
})();


// カード単位の表示設定。ストレージが使えない環境でも既定のチャットへ戻す。
var chatModes = {};
function getChatMode(id) {
  if (chatModes[id]) return chatModes[id];
  try { return localStorage.getItem("vkt_mobile_chat_mode_" + id) || "chat"; } catch (_) { return "chat"; }
}
function setChatMode(id, mode) {
  chatModes[id] = mode;
  try { localStorage.setItem("vkt_mobile_chat_mode_" + id, mode); } catch (_) {}
  renderChatCard(id);
}
var chatFull = null;
function appendChatText(body, value) {
  var lines = value.split("\n");
  var group = [], special = false, fenced = false;
  function flush() {
    if (!group.length) return;
    var node = document.createElement(special ? "pre" : "div");
    node.className = special ? "chat-wide" : "chat-paragraph";
    node.textContent = group.join("\n"); body.appendChild(node); group = [];
  }
  lines.forEach(function(line) {
    var isFence = /^\s*```/.test(line);
    var next = fenced || isFence || /^\s*\|/.test(line);
    if (next !== special) { flush(); special = next; }
    group.push(line);
    if (isFence) fenced = !fenced;
  });
  flush();
}
function chatChoices(value) {
  if (/[↑↓←→]/.test(value)) return [];
  var matches = [...value.matchAll(/(?:^|\n)\s*[❯>›]?\s*([1-9])\.\s+([^\n]+)/g)];
  var choices = matches.map(function(match) { return { number: Number(match[1]), label: match[2] }; });
  return choices.length >= 2 && choices.every(function(choice, index) { return choice.number === index + 1; }) ? choices : [];
}
function makeChatMessage(message) {
  var item = document.createElement("div"); item.className = "chat-message " + message.role;
  if (message.text) { var body = document.createElement("div"); body.className = "chat-text"; appendChatText(body, message.text); item.appendChild(body); }
  if (message.tools && message.tools.length) {
    var detail = document.createElement("details");
    var summary = document.createElement("summary"); summary.textContent = "作業の記録（" + message.tools.length + "件）";
    var tools = document.createElement("div"); tools.textContent = message.tools.join("、");
    detail.appendChild(summary); detail.appendChild(tools); item.appendChild(detail);
  }
  return item;
}
function renderChatQuestion(card, target) {
  target.replaceChildren();
  target.classList.remove("has-choices");
  if (!card.waiting) return;
  var label = document.createElement("strong"); label.textContent = "AI からの質問";
  var fallback = document.createElement("small"); fallback.textContent = "端末の表示";
  var value = document.createElement("div"); value.textContent = (card.lastLines || "").trim().split("\n").slice(-8).join("\n");
  target.appendChild(label); target.appendChild(fallback); target.appendChild(value);
  var choices = chatChoices(value.textContent);
  target.classList.toggle("has-choices", choices.length > 0);
  choices.forEach(function(choice) {
    var button = document.createElement("button"); button.textContent = choice.number + ". " + choice.label;
    button.addEventListener("click", function() { send(card.termId, choice.number + "\r"); });
    target.appendChild(button);
  });
}
function renderChatCard(id) {
  var card = cards[id]; if (!card) return;
  card.termId = id;
  var isChat = getChatMode(id) === "chat";
  card.root.classList.toggle("chat-active", isChat);
  card.chatButton.setAttribute("aria-pressed", String(isChat));
  card.terminalButton.setAttribute("aria-pressed", String(!isChat));
  card.inp.placeholder = isChat ? "返信を入力" : "コマンド/テキスト";
  card.chat.hidden = !isChat || !!card.chatData && !card.chatData.available;
  card.unavailable.hidden = !isChat || !card.chatData || !!card.chatData.available;
  card.unavailable.firstChild.textContent = card.chatError ? "会話記録の取得に失敗しました。" : "このペインはチャット表示にできません。端末表示に切り替えてください。";
  card.fullButton.hidden = !isChat || !card.chatData || !card.chatData.available;
  card.question.hidden = !isChat;
  // 隠れた側も記録し、ポーリング前の再表示でも位置を復元する。
  restoreOutputScroll(card.pre);
  restoreOutputScroll(card.chat);
  if (!isChat) return;
  var renderKey = JSON.stringify([card.chatData?.messages, card.chatData?.available, card.chatError, card.waiting, card.status, card.lastLines]);
  if (card.chatRenderKey === renderKey) return;
  card.chatRenderKey = renderKey;
  updateOutputScroll(card.chat, function() {
    if (!card.chatData) {
      card.chat.textContent = "会話記録を読み込み中…";
      card.chat.classList.add("chat-loading");
      return;
    }
    card.chat.classList.remove("chat-loading");
    if (!card.chatData.available) return;
    var opened = !!card.chat.querySelector("details[open]");
    card.chat.replaceChildren();
    var messages = card.chatData.messages || [];
    if (card.chatData.truncated && !messages.some(function(message) { return message.role === "assistant" && message.text; })) {
      card.chat.textContent = "AI の最後の返答は、長い作業の記録より前にあります。全画面で読めます。";
      if (card.status === "running") {
        var progress = document.createElement("div"); progress.textContent = "作業中…"; progress.setAttribute("role", "status"); progress.className = "chat-progress"; card.chat.appendChild(progress);
      }
      renderChatQuestion(card, card.question); return;
    }
    if (!messages.length) { card.chat.textContent = "まだ会話がありません"; renderChatQuestion(card, card.question); return; }
    var lastAssistant = messages.findLastIndex(function(item) { return item.role === "assistant" && item.text; });
    var lastUser = messages.slice(0, lastAssistant < 0 ? messages.length : lastAssistant).findLastIndex(function(item) { return item.role === "user"; });
    if (lastUser >= 0) card.chat.appendChild(makeChatMessage(messages[lastUser]));
    if (lastAssistant >= 0) card.chat.appendChild(makeChatMessage(messages[lastAssistant]));
    if (!card.waiting && card.status === "running") {
      var progress = document.createElement("div"); progress.textContent = "作業中…"; progress.setAttribute("role", "status"); progress.className = "chat-progress"; card.chat.appendChild(progress);
    }
    if (opened) { var detail = card.chat.querySelector("details"); if (detail) detail.open = true; }
    renderChatQuestion(card, card.question);
  });
}
async function pollChatCards() {
  await Promise.all(Object.keys(cards).map(async function(id) {
    var card = cards[id];
    if (getChatMode(id) !== "chat" || collapsed[id] || card.chatLoading) return;
    card.chatLoading = true;
    try {
      var response = await fetch("/api/mobile-chat?termId=" + encodeURIComponent(id) + "&view=card", { cache: "no-store" });
      if (response.status === 401) { showAuthExpired(); return; }
      if (!response.ok) throw new Error("HTTP " + response.status);
      var data = await response.json();
      if (cards[id] !== card) return;
      var changed = JSON.stringify(data) !== JSON.stringify(card.chatData);
      card.chatData = data; card.chatError = false;
      if (changed) renderChatCard(id);
      if (chatFull?.id === id) updateChatFull(card, data);
    } catch (_) {
      card.chatError = true;
      if (!card.chatData) { card.chatData = { available: false }; renderChatCard(id); }
    } finally { card.chatLoading = false; }
  }));
}
function closeChatFull() {
  if (!chatFull) return;
  var full = chatFull; chatFull = null;
  full.overlay.remove();
  full.card.fullButton.focus({ preventScroll: true });
  document.removeEventListener("keydown", full.onKey);
}
function updateChatFull(card, data) {
  var full = chatFull;
  if (!full || full.card !== card) return;
  if (!data.available) { closeChatFull(); return; }
  if (full.session !== data.session || full.generation !== data.generation) {
    full.session = data.session; full.generation = data.generation; full.pages = []; full.end = null; full.version = null;
    loadChatFullLatest(full); return;
  }
  var questionKey = JSON.stringify([card.waiting, card.lastLines]);
  if (full.questionKey !== questionKey) {
    var atBottom = full.history.scrollHeight - full.history.scrollTop - full.history.clientHeight < 40;
    full.questionKey = questionKey;
    renderChatQuestion(card, full.question);
    if (atBottom) full.history.scrollTop = full.history.scrollHeight;
    full.latest.hidden = full.history.scrollHeight - full.history.scrollTop - full.history.clientHeight < 40;
  }
  if (full.loadingLatest) return;
  if (full.end == null) { loadChatFullLatest(full); return; }
  if (full.version === data.version) return;
  loadChatFullLatest(full, true);
}
async function loadChatFullLatest(full, incremental) {
  if (full.loadingLatest) return;
  full.loadingLatest = true;
  try {
    var response = await fetch("/api/mobile-chat?termId=" + encodeURIComponent(full.id) + (incremental ? "&after=" + full.end : ""), { cache: "no-store" });
    if (response.status === 401) { showAuthExpired(); closeChatFull(); return; }
    if (!response.ok) throw new Error("HTTP " + response.status);
    var page = await response.json();
    if (chatFull !== full || !page.available) return;
    var atBottom = full.history.scrollHeight - full.history.scrollTop - full.history.clientHeight < 40;
    if (incremental) {
      if (page.end < full.end) throw new Error("invalid cursor");
      appendChatFullPage(full, page);
    } else {
      full.pages = [page]; drawChatFull(full);
    }
    full.end = page.end; full.version = page.version;
    full.error.textContent = "";
    if (atBottom) full.history.scrollTop = full.history.scrollHeight;
    if (page.more) await loadMoreChatAfter(full);
  } catch (_) { full.error.textContent = "最新の取得に失敗しました。"; }
  finally { full.loadingLatest = false; }
}
function appendChatFullPage(full, page) {
  // 追記だけを DOM の末尾へ足し、開いた details と選択範囲を保つ。
  var previous = full.pages[0];
  var incoming = page.messages.slice();
  if (previous?.messages.at(-1)?.role === 'assistant' && incoming[0]?.role === 'assistant') {
    var tail = previous.messages.at(-1);
    var next = incoming.shift();
    tail.text = [tail.text, next.text].filter(Boolean).join("\n\n");
    tail.tools.push(...next.tools);
    var oldNode = full.history.lastElementChild;
    var newNode = makeChatMessage(tail);
    var opened = oldNode?.querySelector('details[open]');
    if (opened && newNode.querySelector('details')) newNode.querySelector('details').open = true;
    oldNode?.replaceWith(newNode);
  }
  previous.messages.push(...incoming);
  if (incoming.length && !full.history.children.length) full.history.textContent = "";
  incoming.forEach(function(message) { full.history.appendChild(makeChatMessage(message)); });
}
async function loadMoreChatAfter(full) {
  while (chatFull === full) {
    var atBottom = full.history.scrollHeight - full.history.scrollTop - full.history.clientHeight < 40;
    var response = await fetch("/api/mobile-chat?termId=" + encodeURIComponent(full.id) + "&after=" + full.end, { cache: "no-store" });
    if (response.status === 401) { showAuthExpired(); closeChatFull(); return; }
    if (!response.ok) throw new Error("HTTP " + response.status);
    var page = await response.json();
    if (!page.available || page.end <= full.end) throw new Error("invalid cursor");
    // 続きのページも同じ増分描画経路へ渡す。
    appendChatFullPage(full, page);
    full.end = page.end; full.version = page.version;
    if (atBottom) full.history.scrollTop = full.history.scrollHeight;
    full.error.textContent = "";
    if (!page.more) return;
  }
}
function drawChatFull(full) {
  var oldTop = full.history.scrollTop;
  var anchor = Array.from(full.history.children).find(function(node) { return node.getBoundingClientRect().bottom > full.history.getBoundingClientRect().top; });
  var anchorIndex = anchor ? Array.from(full.history.children).indexOf(anchor) : -1;
  var anchorOffset = anchor ? anchor.getBoundingClientRect().top - full.history.getBoundingClientRect().top : 0;
  var opened = Array.from(full.history.children).map(function(node, index) { return node.querySelector('details[open]') ? index : -1; }).filter(function(index) { return index >= 0; });
  var previousCount = full.history.children.length;
  full.history.replaceChildren();
  full.pages.slice().reverse().forEach(function(page) {
    page.messages.forEach(function(message) { full.history.appendChild(makeChatMessage(message)); });
  });
  if (!full.history.children.length) full.history.textContent = full.pages.at(-1)?.before ? "最近の記録に発言がありません。さらに前を読み込んでください" : "まだ会話がありません";
  full.more.hidden = !full.pages.at(-1)?.before;
  var addedBefore = full.history.children.length - previousCount;
  opened.forEach(function(index) { var detail = full.history.children[index + addedBefore]?.querySelector('details'); if (detail) detail.open = true; });
  var nextAnchor = full.history.children[anchorIndex + addedBefore];
  full.history.scrollTop = nextAnchor ? oldTop + nextAnchor.getBoundingClientRect().top - full.history.getBoundingClientRect().top - anchorOffset : oldTop;
  full.latest.hidden = full.history.scrollHeight - full.history.scrollTop - full.history.clientHeight < 40;
}
async function openChatFull(id) {
  var card = cards[id]; if (!card || !card.chatData?.available) return;
  if (chatFull) closeChatFull();
  var overlay = document.createElement("section"); overlay.className = "chat-full";
  overlay.setAttribute("role", "dialog"); overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "chat-full-title");
  var heading = document.createElement("div"); heading.className = "chat-full-head";
  var title = document.createElement("strong"); title.textContent = card.name.textContent;
  title.id = "chat-full-title";
  var close = document.createElement("button"); close.textContent = "閉じる";
  close.addEventListener("click", closeChatFull);
  heading.appendChild(title); heading.appendChild(close); overlay.appendChild(heading);
  var more = document.createElement("button"); more.className = "chat-more"; more.textContent = "さらに前を読み込む"; overlay.appendChild(more);
  var history = document.createElement("div"); history.className = "chat-history"; overlay.appendChild(history);
  var error = document.createElement("div"); error.className = "chat-full-error"; error.setAttribute("role", "status"); overlay.appendChild(error);
  var latest = document.createElement("button"); latest.className = "chat-latest"; latest.textContent = "最新へ";
  latest.addEventListener("click", function() { history.scrollTop = history.scrollHeight; latest.hidden = true; }); overlay.appendChild(latest);
  var bottom = document.createElement("div"); bottom.className = "chat-full-bottom";
  var question = document.createElement("div"); question.className = "chat-question"; bottom.appendChild(question);
  var sendrow = document.createElement("div"); sendrow.className = "sendrow";
  var input = document.createElement("input"); input.placeholder = "返信を入力";
  watchDraft(input, "full:" + id);
  var button = document.createElement("button"); button.textContent = "送信";
  var submitting = false;
  async function submit() {
    var v = input.value;
    if (!v || submitting) return;
    submitting = true;
    var revision = draftRevision("full:" + id);
    var ok = await send(id, v + "\r");
    submitting = false;
    if (ok) clearSentDraft("full:" + id, revision);
  }
  button.addEventListener("click", submit);
  input.addEventListener("keydown", function(event) { if (event.key === "Enter") submit(); });
  sendrow.appendChild(input); sendrow.appendChild(button); bottom.appendChild(sendrow); overlay.appendChild(bottom);
  var full = { id: id, card: card, overlay: overlay, history: history, more: more, latest: latest, question: question, error: error,
    pages: [], end: null, version: null, session: card.chatData.session, generation: card.chatData.generation,
    onKey: function(event) { if (event.key === "Escape") closeChatFull(); } };
  chatFull = full; document.body.appendChild(overlay); document.addEventListener("keydown", full.onKey);
  close.focus(); renderChatQuestion(card, question); full.questionKey = JSON.stringify([card.waiting, card.lastLines]);
  history.addEventListener("scroll", function() { latest.hidden = history.scrollHeight - history.scrollTop - history.clientHeight < 40; });
  more.addEventListener("click", async function() {
    var before = full.pages.at(-1)?.before; if (!before || more.disabled) return;
    more.disabled = true; error.textContent = "";
    try {
      var response = await fetch("/api/mobile-chat?termId=" + encodeURIComponent(id) + "&before=" + before);
      if (response.status === 401) { showAuthExpired(); closeChatFull(); return; }
      if (!response.ok) throw new Error("HTTP " + response.status);
      var page = await response.json(); if (!page.available || chatFull !== full) return;
      full.pages.push(page); drawChatFull(full);
    } catch (_) { error.textContent = "過去の取得に失敗しました。"; }
    finally { more.disabled = false; }
  });
  await loadChatFullLatest(full);
  history.scrollTop = history.scrollHeight;
}
