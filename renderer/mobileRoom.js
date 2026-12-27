"use strict";

// スマホ画面の相談ルーム（issue #825・#826）。閲覧と、今あるスレッドへの返事。返事の入力欄は mobileRoomCompose.js。
// ペインの一覧（mobile.js の poll）とは別の周期で取得し、失敗してもペインの表示には影響しない。
// 画面の段は「トップ → スレッド一覧 → 会話（→ 画像の拡大）」で、ブラウザの履歴に 1 段ずつ積む。
// 発言・題・名前は、すべて textContent で文字のまま表示する。
(function () {
  var Model = window.VKResidentRoomModel;
  var State = window.VKMobileRoomState;
  var Compose = window.VKMobileRoomCompose;
  var card = document.getElementById("room-card");
  var root = document.getElementById("room-view");
  // ペインの通知が後から押されたら、まだ開いていない移動先は開かない。URL に残した移動先も消す。
  // 認証切れで止まった後や、始めなかったページでも受け取れるように、下の判定より先に登録する。
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", function (event) {
      if (!event.data || event.data.type !== "vkt-cancel-room") return;
      pending = null;
      if (new URLSearchParams(location.search).has("room")) history.replaceState(history.state, "", "/");
    });
    if (navigator.serviceWorker.startMessages) navigator.serviceWorker.startMessages();
  }
  // 認証切れが先に確定していたら（mobile.js の取得が先に 401 になった場合）、何も始めない。
  // 始めると、認証切れの画面の手前に相談ルームが開き、「再読み込み」を覆う。URL の移動先は残す。
  if (!Model || !State || !Compose || !card || !root || window.authExpired) return;

  var READ_KEY = "vkt.mobileRoom.read";
  var INTERVAL = 2000;
  var UNREGISTERED_INTERVAL = 30000;
  var TIMEOUT = 10000;
  var MOVE_TIMEOUT = 1000; // 戻る移動を出した後、popstate を待つ時間
  var SHOW_WAIT = 1500; // 前面に出た後、通知の移動先を待って既読を進めない時間
  var API = "/api/resident-room/";

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(className, text, onClick) {
    var node = el("button", className, text);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
  // 子要素を、並びが違うところだけ入れ替える（動かさない要素はフォーカスと読み込み済みの画像を保つ）。
  function setChildren(parent, nodes) {
    nodes.forEach(function (node, index) {
      if (parent.childNodes[index] !== node) parent.insertBefore(node, parent.childNodes[index] || null);
    });
    while (parent.childNodes.length > nodes.length) parent.lastChild.remove();
  }
  function clock(at) { return new Date(at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" }); }

  // ─── 画面の骨組み ──────────────────────────────────────────────────────────
  var head = el("div", "mroom-head");
  var back = button("mroom-back", "‹", function () { goBack(); });
  back.setAttribute("aria-label", "戻る");
  var title = el("h2", "mroom-title");
  title.id = "room-view-title";
  head.append(back, title);
  var banner = el("div", "mroom-banner");
  banner.setAttribute("role", "status");
  var scroller = el("div", "mroom-scroll");
  var foot = el("div", "mroom-foot");
  var pausedNotes = [el("p", "mroom-foot-warning", "一時停止中です。発言は誰にも届きません。"),
    el("p", "mroom-foot-hint", "再開は、パソコンの相談ルームの「再開する」からできます。")];
  var NO_AGENTS = "返事を届けられる常駐エージェントがいません。";
  // 入力欄を出せない理由ごとの表示。draft は、書きかけがあるときだけ足す文。
  var BLOCKED = {
    paused: { notes: pausedNotes, draft: "書いた文は残っています。再開すると表示されます。" },
    limit: { notes: [el("p", "mroom-foot-warning", "常駐同士の会話は終了しました。"),
      el("p", "mroom-foot-hint", "続ける場合は、パソコンの相談ルームで新しい相談を始めてください。")],
      draft: "書いた文は残っています。返事を待つ発言があるときに表示されます。" },
    "no-agents": { notes: [el("p", "mroom-foot-hint", NO_AGENTS)], draft: "書いた文は残っています。常駐エージェントを追加すると表示されます。" },
    "all-stopped": { notes: [el("p", "mroom-foot-hint", NO_AGENTS),
      el("p", "mroom-foot-hint", "常駐エージェントはすべて停止中です。再開は、パソコンの VK Terminals からできます。")],
      draft: "書いた文は残っています。常駐エージェントを再開すると表示されます。" }
  };
  var draftNote = el("p", "mroom-foot-hint");
  var live = el("div", "mroom-sr-only");
  live.setAttribute("aria-live", "polite");
  var viewer = el("div", "mroom-viewer");
  var viewerClose = button("mroom-button", "閉じる", function () { goBack(); });
  var viewerImage = el("img", "mroom-viewer-image");
  var viewerState = el("div", "mroom-viewer-state");
  var viewerText = el("p", "");
  viewerText.setAttribute("role", "status");
  var viewerRetry = button("mroom-button", "もう一度読み込む", function () {
    var src = viewerImage.getAttribute("src");
    viewerImage.removeAttribute("src");
    loadViewerImage(src);
    viewerClose.focus();
  });
  viewerState.append(viewerText, viewerRetry);
  viewerImage.addEventListener("load", function () { if (viewerImage.hasAttribute("src")) showViewerState("loaded"); });
  viewerImage.addEventListener("error", function () { if (viewerImage.hasAttribute("src")) showViewerState("failed"); });
  viewer.append(viewerClose, viewerState, viewerImage);
  viewer.hidden = true;
  root.append(head, banner, scroller, foot, live, viewer);
  foot.hidden = true;

  // ─── 状態 ─────────────────────────────────────────────────────────────────
  var list = null, listAt = 0, listProblem = null, listRequest = 0;
  // 403 を受けた後、一覧の取得で登録をまだ確かめられていない。登録の有無はこれだけで判断し、
  // 直近の結果（listProblem・talk.problem）は使わない（後の通信エラーなどで上書きされるため）。
  // 真の間は、カードを出さず、会話を取りに行かず、一覧と会話には登録の案内を出す。
  var unregistered = false;
  var talk = null; // 表示中の会話
  var shown = null; // いま描いている段（null はトップ）
  var listTop = 0; // 一覧の段に入ったときに戻すスクロール位置
  var notice = ""; // 一覧に 1 回だけ出す知らせ
  var pending = null; // 戻る移動で段に着いてから開く、通知の移動先
  var moveTimer = null; // 戻る移動を出して popstate を待つ間（画面の操作を受けない間）は、null でない
  var gone = null; // 削除済みと分かり、離れようとしている会話の ID
  var stopped = false, timer = null, running = false;
  var showWait = null; // 前面に出た直後の、既読を進めない間は、null でない
  var operated = false; // 直近の履歴の移動より後に、利用者の操作を受けた
  var backGuard = null; // 操作を受けるまでの間、端末の「戻る」を受け取る CloseWatcher
  var threadRows = new Map();
  var composers = new Map(); // スレッドごとの返事の入力欄
  var replyOps = new Map(); // 「返事をしない」「要返事に戻す」の送信中と失敗。スレッド ID と発言番号ごと
  var revealSeq = 0; // キーボードが開いても末尾を見せる、返事先の発言
  var viewportHeight = 0; // 直前に合わせた、見えている範囲の高さ
  var spoken = null; // 同じ処理の中で読み上げ領域に流した文
  var footRendering = false;
  var screenNumber = 0; // 会話の画面が替わる（移る・開き直す）たびに増える
  // 返事の送信を始めてから、その返事を表示し終えるまでの位置の扱い。スレッド ID ごと。
  // 送れなかった・表示し終えたら消し、同じ会話の次の送信で作り直す。
  //   move: 返事を読み込んだら 1 回だけ末尾へ動かす。利用者が位置を選んだら捨て、戻さない。
  //   held: 利用者が位置を選んだので、末尾に付いていかない。利用者が末尾まで戻したら解く。
  //   clamped: 表示域が広がって、ブラウザが末尾へ寄せた。利用者が戻したとは扱わない。
  var follows = new Map();

  // ─── 既読（端末ごと）────────────────────────────────────────────────────
  // 保存できない環境では、このページを開いている間だけ覚える。
  var readMemory = null;
  var readBeforeBaseline = {};
  function loadRead() {
    var saved = null;
    try { saved = State.parseRead(localStorage.getItem(READ_KEY)); } catch (_) { /* 保存領域を使えない */ }
    if (!saved) return readMemory;
    Object.keys(readMemory || {}).forEach(function (id) { saved[id] = Math.max(saved[id] || 0, readMemory[id]); });
    return saved;
  }
  function saveRead(marks) {
    readMemory = marks;
    try { localStorage.setItem(READ_KEY, JSON.stringify(marks)); } catch (_) { /* 保存に失敗しても画面は動く */ }
  }
  function markRead(id, count) {
    var marks = loadRead();
    // 初回の基準を受け取る前は、基準に後から重ねる。先に保存すると、ほかの全スレッドが新着になる。
    if (!marks) { readBeforeBaseline[id] = Math.max(readBeforeBaseline[id] || 0, count); return; }
    if ((marks[id] || 0) >= count) return;
    marks[id] = count;
    saveRead(marks);
  }

  // ─── 拡大画像 ─────────────────────────────────────────────────────────────
  function showViewerState(state) {
    viewerImage.hidden = state !== "loaded";
    viewerState.hidden = state === "loaded" || state === "";
    setText(viewerText, state === "loading" ? "読み込んでいます…" : (state === "failed" ? "画像を読み込めませんでした。" : ""));
    viewerRetry.hidden = state !== "failed";
  }
  function loadViewerImage(src) {
    showViewerState("loading");
    viewerImage.src = src;
  }
  function closeViewerImage() {
    viewerImage.removeAttribute("src");
    viewerImage.alt = "";
    showViewerState("");
  }

  // ─── 取得 ─────────────────────────────────────────────────────────────────
  // 中身を使わない応答も、本文は読み切る。読み残すと、ブラウザではその通信が終わらないまま残る。
  async function drain(response) {
    try { await response.text(); } catch (_) { /* 読めなくても、状態コードでの判定は変えない */ }
  }
  // 返す problem は offline（つながらない）・failed（読めない）・unregistered・deleted・owned-elsewhere・auth。
  // body を渡すと POST する。本体が断った応答には、状態コード（status）と理由の語（code）も付ける。
  async function request(path, body) {
    var controller = new AbortController();
    var timeout = setTimeout(function () { controller.abort(); }, TIMEOUT);
    var drained; // 結果を返した後も続く、本文の読み切り
    try {
      var init = { cache: "no-store", signal: controller.signal };
      if (body) Object.assign(init, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      var response = await fetch(API + path, init);
      // 401 と読み取りの 403 は本文を使わないため、本文を待たずに結果を返す。
      if (response.status === 401 || (response.status === 403 && !body)) {
        // 読み取りの 403 は、一覧・会話・過去の分のどれで分かっても、同じ後始末をする。
        if (response.status === 403 && !stopped) revoke();
        drained = drain(response);
        return { problem: response.status === 401 ? "auth" : "unregistered" };
      }
      var data = null;
      try { data = await response.json(); } catch (error) { if (controller.signal.aborted) throw error; }
      // 書き込みの 403 は、登録が無い場合だけ後始末をする。送信元の検査などの拒否では、書いた文を残す。
      if (response.status === 403 && data && data.error === "not-registered") {
        if (!stopped) revoke();
        return { problem: "unregistered" };
      }
      if (response.status === 404 && data && data.error === "thread-not-found") return { problem: "deleted", status: 404, code: data.error };
      if (!response.ok) return { problem: data && data.error === "owned-elsewhere" ? "owned-elsewhere" : "failed", status: response.status, code: data && data.error };
      return data ? { data: data } : { problem: "failed" };
    } catch (_) {
      return { problem: "offline" };
    } finally {
      // 打ち切りのタイマーは、本文の読み切りが終わるまで有効にしておく。
      Promise.resolve(drained).then(function () { clearTimeout(timeout); });
    }
  }

  // 受け取った内容を、記憶と画面の両方から消す。待っている応答も使わない。
  function wipe() {
    listRequest += 1;
    list = null;
    listTop = 0;
    notice = "";
    threadRows.clear();
    closeViewerImage();
    viewer.hidden = true;
    composers.forEach(function (composer) { composer.dispose(); });
    composers.clear();
    follows.clear();
    replyOps.clear();
    foot.replaceChildren();
    [scroller, listNode, messageList].forEach(function (node) { node.replaceChildren(); });
    [listFoot, live].forEach(function (node) { setText(node, ""); });
    setText(title, "相談ルーム");
    showBanner("");
    foot.hidden = true;
    renderBadges(cardBadges, []);
    setText(cardText, "");
    card.hidden = true;
  }
  // 登録が無いと分かったら内容を消し、開いていた画面に登録の案内を出す。
  function revoke() {
    wipe();
    unregistered = true;
    // 移動先は受け取った内容ではないため、まだ移動していなければ引き継ぐ（通知の移動待ちの pending も残す）。
    if (talk) talk = createTalk(talk.id, talk.target);
    [head, scroller, foot].forEach(function (node) { node.inert = false; });
    if (!shown) return;
    if (shown.view === "list") { renderList(); return; }
    renderTalk();
    if (shown.view === "image") goBack();
  }

  async function refreshList() {
    var number = ++listRequest;
    var needsMarks = !loadRead();
    var result = await request("threads" + (needsMarks ? "?marks=1" : ""));
    if (stopped || number !== listRequest) return;
    if (result.problem === "auth") { showAuthExpired(); return; }
    if (result.data && !State.isThreadList(result.data)) result = { problem: "failed" };
    if (result.problem) {
      listProblem = result.problem;
    } else {
      var data = result.data;
      unregistered = false;
      listProblem = data.available ? null : (data.reason === "owned-elsewhere" ? "owned-elsewhere" : "failed");
      // 読めなかったときは、直前の一覧を残す。
      if (data.available) { list = data; listAt = Date.now(); }
      // 見せる記録が無ければ（仮の一覧・空の一覧）、常駐の有無を最新の応答に合わせて作り直す。
      else if (!list || (!list.total && !list.unreadable)) list = { hasAgents: data.hasAgents, total: 0, replyTotal: 0, unreadable: 0, threads: [], empty: true };
      if (data.available && needsMarks && data.marks && typeof data.marks === "object") {
        var marks = State.parseRead(JSON.stringify(data.marks)) || {};
        Object.keys(readBeforeBaseline).forEach(function (id) { marks[id] = Math.max(marks[id] || 0, readBeforeBaseline[id]); });
        readBeforeBaseline = {};
        saveRead(marks);
      }
    }
    renderCard();
    if (shown && shown.view === "list") renderList();
  }

  function createTalk(id, seq) {
    return { id: id, target: seq, thread: null, agents: null, messages: new Map(), rev: "", nodes: new Map(), dividers: new Map(),
      openRead: null, opened: false, problem: null, at: 0, busy: false, loadingOlder: false, olderFailed: false };
  }

  // 最新の取得と差分の取得の反映。スレッドの状態と rev は、ここでだけ更新する。
  function merge(current, page) {
    current.thread = page.thread;
    current.agents = page.agents;
    current.rev = page.rev;
    current.previewRev = page.previewRev;
    page.messages.forEach(function (message) { current.messages.set(message.seq, message); });
  }
  function firstSeq(current) { return current.messages.size ? Math.min.apply(null, Array.from(current.messages.keys())) : 0; }

  function shownFollow() { return (talk && follows.get(talk.id)) || null; }
  // 利用者が会話を動かした、または画面を離れる操作をした。
  function takePosition() {
    var follow = shownFollow();
    if (!follow) return;
    follow.move = false;
    follow.held = true;
  }
  // 末尾に付いていくのを止めているか。高さを変える前と、位置が動いたときに調べる。
  function holdsPosition() {
    var follow = shownFollow();
    if (!follow) return false;
    if (messageList.parentNode !== scroller) return follow.held; // 読み込み前の空の会話は、末尾と扱わない
    if (!State.atEnd(scroller)) follow.clamped = false;
    else if (!follow.clamped) follow.held = false;
    return follow.held;
  }
  // 付いていかずに高さを変えた後、末尾に来ていたら、ブラウザが寄せた分。
  function noteClamp() {
    var follow = shownFollow();
    if (follow && follow.held && State.atEnd(scroller)) follow.clamped = true;
  }
  // 送った返事を読み込んでいれば、予約が残っている場合だけ末尾へ動かし、この送信の扱いを終える。
  function applySendMove() {
    var follow = shownFollow();
    if (!follow || !follow.seq) return;
    if (talk.messages.has(follow.seq)) {
      follows.delete(talk.id);
      if (!follow.move) return;
      scroller.scrollTop = scroller.scrollHeight;
      markShown(talk);
    } else if (follow.seq < firstSeq(talk)) follows.delete(talk.id); // 再送で返った、読み込んだ範囲より前の発言
  }

  // 形を確かめてから返す。確かめられない応答は読み込み失敗として扱い、表示は変えない。
  async function fetchPage(current, query, sentRev) {
    var result = await request("thread?id=" + encodeURIComponent(current.id) + query + (sentRev ? "&rev=" + sentRev : ""));
    if (!result.data) return result;
    var kind = State.judgeThreadResponse(result.data, current.id, sentRev);
    if (kind === "invalid") return { problem: "failed" };
    return { data: result.data, unchanged: kind === "unchanged" };
  }

  async function refreshTalk() {
    var current = talk;
    if (!current || current.busy || unregistered) return;
    current.busy = true;
    try {
      var from = firstSeq(current);
      var result = await fetchPage(current, from ? "&from=" + from : "", from ? current.rev : "");
      // 会話を切り替えたあとに届いた応答は捨てる。
      if (stopped || talk !== current) return;
      // 通知の発言が最新の分より前にあれば、その少し前からを読む。
      if (!result.problem && !from && current.target && result.data.messages.length && result.data.messages[0].seq > current.target) {
        var around = await fetchPage(current, "&from=" + Math.max(1, current.target - 3));
        if (stopped || talk !== current) return;
        result = around;
      }
      if (result.problem) { talkFailed(current, result.problem); return; }
      var wasProblem = current.problem;
      current.problem = null;
      current.at = Date.now();
      if (result.unchanged) {
        if (wasProblem) { renderTalk(); retryThumbnails(); }
        else markShown(current);
        recheckRecipients(current);
        return;
      }
      var known = current.opened ? new Set(current.messages.keys()) : null;
      merge(current, result.data);
      renderTalk();
      recheckRecipients(current);
      applySendMove();
      if (wasProblem) retryThumbnails();
      if (known) announceNew(result.data.messages.filter(function (m) { return !known.has(m.seq) && m.kind === "resident"; }));
    } finally {
      current.busy = false;
      // 取得の途中で書き込みがあったら、その後の内容を取り直す。
      if (current.again) { current.again = false; if (talk === current && !stopped) refreshTalk(); }
    }
  }
  // 入力欄を出しているときだけ、失敗した宛先の確認をやり直す。
  function recheckRecipients(current) {
    var composer = composers.get(current.id);
    if (composer && composer.node.parentNode === foot) composer.refresh();
  }
  // 返事などを送った後の読み直し。
  function reload(id) {
    var current = talk;
    if (!current || current.id !== id || stopped) return;
    if (current.busy) current.again = true;
    else refreshTalk();
  }

  function talkFailed(current, problem) {
    if (problem === "auth") { showAuthExpired(); return; }
    if (problem === "deleted") {
      if (!shown || shown.view === "list") return;
      notice = "このスレッドは削除されています。";
      talk = null;
      if (composers.has(current.id)) composers.get(current.id).dispose();
      composers.delete(current.id);
      follows.delete(current.id);
      // 一覧に着くまで 1 段ずつ戻る（移動の途中なら、着いてから arrive が続ける）。
      gone = current.id;
      goBack();
      return;
    }
    current.problem = problem;
    renderTalk();
  }

  async function loadOlder() {
    var current = talk;
    if (!current || current.loadingOlder || unregistered) return;
    takePosition(); // 過去の分を読む操作
    current.loadingOlder = true;
    current.olderFailed = false;
    renderTalk();
    var result = await fetchPage(current, "&before=" + firstSeq(current));
    current.loadingOlder = false;
    if (stopped || talk !== current) return;
    if (result.problem === "auth" || result.problem === "deleted") { talkFailed(current, result.problem); return; }
    if (result.problem) current.olderFailed = true;
    else State.mergeOlder(current.messages, result.data.messages);
    renderTalk(current.olderFailed);
  }

  // 読み上げ領域に流す。同じ処理の中で続けて流す文は、前の文を消さずに続ける。空文字は消すだけ。
  function say(text) {
    if (!text) { spoken = null; setText(live, ""); return; }
    if (!spoken) {
      spoken = [];
      Promise.resolve().then(function () { spoken = null; });
    }
    spoken.push(text);
    setText(live, spoken.join(" "));
  }
  function announceNew(fresh) {
    if (!fresh.length) return;
    say(fresh.length === 1 ? fresh[0].name + "の発言: " + fresh[0].text.slice(0, 60) : "新しい発言が " + fresh.length + " 件あります");
  }

  async function tick() {
    if (running || stopped) return;
    running = true;
    clearTimeout(timer);
    try {
      await refreshList();
      // 登録が無いと分かっている間は、会話を取りに行かない。
      if (!stopped && shown && shown.view !== "list") await refreshTalk();
    } catch (error) {
      console.error("相談ルームの表示を更新できませんでした:", error);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(tick, unregistered ? UNREGISTERED_INTERVAL : INTERVAL);
    }
  }

  // ─── 入口のカード ─────────────────────────────────────────────────────────
  var cardBody = el("span", "mroom-card-body");
  var cardBadges = el("span", "mroom-badges");
  var cardText = el("span", "mroom-card-text");
  cardBody.append(el("span", "mroom-card-title", "相談ルーム"), cardText, cardBadges);
  var chevron = el("span", "mroom-card-chevron", "›");
  chevron.setAttribute("aria-hidden", "true");
  card.append(cardBody, chevron);
  card.addEventListener("click", function () { go({ view: "list" }); });

  function badge(tone, text) { return el("span", "mroom-badge is-" + tone, text); }
  function renderBadges(target, badges) {
    var key = JSON.stringify(badges);
    if (target.dataset.key === key) return;
    target.dataset.key = key;
    target.replaceChildren.apply(target, badges.map(function (b) { return badge(b[0], b[1]); }));
    target.hidden = !badges.length;
  }

  // 入口カードに何を出すかは、ここだけで決める（登録・持っている一覧・直近の結果）。認証切れは stop が隠す。
  function renderCard() {
    if (unregistered) { card.hidden = true; return; }
    // 中身を受け取れていない（一覧なし・仮の一覧）まま応答を待つ間は、表示を変えない
    // （最初の応答の前は隠れたまま。「もう一度読み込む」の直後は直前のまま）。
    if ((!list || list.empty) && !listProblem) return;
    // 一覧を一度も受け取れていなくても、失敗はカードで知らせる（押すと一覧から読み直せる）。
    var failed = !list && (listProblem === "failed" || listProblem === "offline");
    var visible = failed || (!!list && (list.hasAgents || list.total > 0 || list.unreadable > 0));
    card.hidden = !visible;
    if (!visible) return;
    if (failed) {
      setText(cardText, "読み込めませんでした");
      cardText.hidden = false;
      renderBadges(cardBadges, []);
      card.classList.remove("needs-reply");
      return;
    }
    var read = loadRead();
    var unread = list.threads.reduce(function (sum, t) { return sum + State.unreadOf(t, read); }, 0);
    var badges = [];
    if (list.replyTotal) badges.push(["reply", "要返事 " + list.replyTotal]);
    if (unread) badges.push(["new", "新着 " + unread]);
    var text = list.empty ? (listProblem === "owned-elsewhere" ? "別の VK Terminals が使用中です" : "読み込めませんでした")
      : (!list.total && !list.unreadable ? "まだ相談はありません" : "");
    setText(cardText, text);
    cardText.hidden = !text;
    renderBadges(cardBadges, badges);
    card.classList.toggle("needs-reply", list.replyTotal > 0);
  }

  // ─── 共通の表示 ───────────────────────────────────────────────────────────
  var UNREGISTERED = "この端末は登録されていないため、相談ルームを表示できません。パソコンの VK Terminals の設定パネルにある初回登録用の URL を、この端末で開いてください。";
  var OWNED = "パソコンで別に起動している VK Terminals が相談ルームを使っています。そちらを終了すると、自動で表示されます。";

  var stateBox = el("div", "mroom-state");
  var stateText = el("p", "");
  var retry = button("mroom-button", "もう一度読み込む", function () {
    if (talk) talk.problem = null;
    listProblem = null;
    render();
    tick();
  });
  stateBox.append(stateText, retry);
  function showState(message, canRetry) {
    setText(stateText, message);
    retry.hidden = !canRetry;
    setChildren(scroller, [stateBox]);
  }
  // 内容が無いときの一覧と会話の表示。登録が無い間は、直近の結果より登録の案内を優先する。
  function showProblem(problem) {
    if (unregistered) showState(UNREGISTERED, false);
    else if (problem === "owned-elsewhere") showState(OWNED, false);
    else if (problem) showState("相談ルームを読み込めませんでした。", true);
    else showState("読み込んでいます…", false);
  }
  // 受け取った内容を残したまま、取得できていないことを知らせる。
  function staleText(problem, at) {
    if (problem === "offline") return "パソコンとつながっていません。" + clock(at) + " 時点の表示です。自動でつなぎ直します。";
    if (problem === "owned-elsewhere") return OWNED;
    return problem ? "相談ルームを読み込めませんでした。" + clock(at) + " 時点の表示です。" : "";
  }
  function showBanner(text, tone) {
    setText(banner, text);
    banner.className = "mroom-banner" + (tone ? " is-" + tone : "");
    banner.hidden = !text;
  }

  // ─── スレッド一覧 ─────────────────────────────────────────────────────────
  var listNode = el("ul", "mroom-list");
  var listFoot = el("p", "mroom-list-foot");

  function renderList() {
    setText(title, "相談ルーム");
    foot.hidden = true;
    var stale = list && !list.empty;
    if (!stale) { showBanner(notice, "info"); showProblem(listProblem); return; }
    var problem = staleText(listProblem, listAt);
    showBanner(problem || notice, problem ? "error" : "info");
    var read = loadRead();
    var seen = new Set();
    var items = list.threads.map(function (thread) {
      seen.add(thread.id);
      var row = threadRows.get(thread.id);
      if (!row) {
        var item = el("li", "");
        var open = button("mroom-thread", undefined, function () { go({ view: "thread", thread: thread.id }); });
        open.dataset.threadId = thread.id;
        row = { item: item, open: open, title: el("span", "mroom-thread-title"), time: el("span", "mroom-thread-time"), badges: el("span", "mroom-badges") };
        open.append(row.title, row.time, row.badges);
        item.append(open);
        threadRows.set(thread.id, row);
      }
      setText(row.title, thread.title);
      setText(row.time, "最終 " + State.listTime(thread.updatedAt, Date.now()));
      var badges = [];
      var unread = State.unreadOf(thread, read);
      if (thread.replyCount) badges.push(["reply", "要返事 " + thread.replyCount]);
      if (unread) badges.push(["new", "新着 " + unread]);
      if (thread.deliveryWaitCount) badges.push(["plain", "配達待ち " + thread.deliveryWaitCount]);
      if (thread.noReplyCount) badges.push(["plain", "返事の投稿なし"]);
      if (thread.paused) badges.push(["plain", "一時停止中"]);
      else if (thread.limitReached) badges.push(["plain", "上限到達"]);
      renderBadges(row.badges, badges);
      row.open.classList.toggle("needs-reply", thread.replyCount > 0);
      return row.item;
    });
    threadRows.forEach(function (_, id) { if (!seen.has(id)) threadRows.delete(id); });
    var footText = "";
    if (!list.total && !list.unreadable) footText = "まだ相談はありません。パソコンの相談ルームで相談を始めると、ここで読んだり返事をしたりできます。";
    else {
      if (list.total > list.threads.length) footText = "ほかの " + (list.total - list.threads.length) + " 件のスレッドは、パソコンの相談ルームで読めます。";
      else footText = "新しい相談は、パソコンの相談ルームから始められます。";
      if (list.unreadable) footText = "読み込めないスレッドが " + list.unreadable + " 件あります。" + footText;
    }
    setText(listFoot, footText);
    setChildren(listNode, items);
    setChildren(scroller, items.length ? [listNode, listFoot] : [listFoot]);
  }

  // ─── 会話 ─────────────────────────────────────────────────────────────────
  var messageList = el("div", "mroom-messages");
  var older = button("mroom-button mroom-older", "さらに前を読み込む", loadOlder);
  var olderError = el("p", "mroom-older-error", "過去の発言を読み込めませんでした。もう一度試してください。");
  olderError.setAttribute("role", "status");

  function appendText(parent, message) {
    var mentions = message.mentions.map(function (name) { return { name: name }; });
    Model.paragraphs(message.text).forEach(function (paragraph) {
      var p = el("p", "");
      Model.splitMentions(paragraph, mentions).forEach(function (part) {
        p.append(part.mention ? el("span", "mroom-mention", part.text) : document.createTextNode(part.text));
      });
      parent.append(p);
    });
  }

  function imageUrl(threadId, seq, id, size) {
    return API + "image?thread=" + encodeURIComponent(threadId) + "&seq=" + seq + "&id=" + encodeURIComponent(id) + "&size=" + size;
  }
  // 読めなかった画像は文に置き換える。src は作り直すときのために控える。
  function fillThumbnail(open) {
    var img = el("img", "");
    img.alt = "添付画像 " + open.dataset.imageName;
    img.addEventListener("error", function () {
      open.classList.add("is-failed");
      var note = el("span", "");
      note.append(document.createTextNode("画像を"), el("span", "mroom-image-failed-tail", "表示できません"));
      open.replaceChildren(note);
    });
    img.src = open.dataset.src;
    open.classList.remove("is-failed");
    open.replaceChildren(img);
  }
  function retryThumbnails() {
    messageList.querySelectorAll(".mroom-image.is-failed").forEach(fillThumbnail);
  }
  function createImages(threadId, message) {
    var box = el("div", "mroom-images");
    message.images.forEach(function (image) {
      var open = button("mroom-image", undefined, function () { go({ view: "image", thread: threadId, seq: message.seq, image: image.id, name: image.name }); });
      open.setAttribute("aria-label", "添付画像 " + image.name + " を拡大");
      open.dataset.imageId = image.id;
      open.dataset.imageName = image.name;
      open.dataset.src = imageUrl(threadId, message.seq, image.id, "thumb");
      fillThumbnail(open);
      box.append(open);
    });
    return box;
  }

  var REPLY_TEXT = { answered: "返事済み", paused: "常駐エージェントは停止中です", ended: "返事の受け付けは終了しました" };

  // ─── 返事の入力欄と操作 ───────────────────────────────────────────────────
  function canWrite(current) {
    return !State.blockedReason(current.thread, current.agents);
  }
  function composerFor(id) {
    var composer = composers.get(id);
    if (!composer) {
      // 送信や宛先の確認は、別の会話へ移った後に終わることがある。共有の表示と読み上げは、表示中の会話の分だけを扱う。
      var isShown = function () { return !!talk && talk.id === id; };
      // 読み上げは、会話の画面を表示している間だけ（画像の拡大中は流さない）。
      var canAnnounce = function () { return isShown() && !!shown && shown.view === "thread"; };
      composer = Compose.create({ threadId: id, request: request, onAuth: function () { showAuthExpired(); },
        layout: function (change) { if (isShown()) keepBottom(change); else change(); },
        announce: function (text) { if (canAnnounce()) say(text); },
        onSend: function () {
          var follow = { screenNumber: screenNumber, seq: 0, move: true, held: false, clamped: false };
          follows.set(id, follow);
          return follow;
        },
        onSent: function (ticket, seq) {
          // 返事先は、送った画面のままなら、発言の取得を待たずに解除する（表示範囲が縮んでも質問へ戻さない）。
          if (ticket.screenNumber === screenNumber) revealSeq = 0;
          // 理由の表示中に送り終えた場合は、「書いた文は残っています」を消す。
          if (isShown() && draftNote.parentNode === foot) renderTalk();
          if (ticket === follows.get(id)) { ticket.seq = seq; applySendMove(); }
          reload(id);
          tick();
        },
        onNotSent: function (ticket) { if (ticket === follows.get(id)) follows.delete(id); reload(id); },
        // 表示中でなければ、次に開いたときの取得で削除が分かる。
        onDeleted: function () { if (isShown()) talkFailed(talk, "deleted"); tick(); } });
      composers.set(id, composer);
    }
    return composer;
  }
  function renderFoot(current) {
    var reason = State.blockedReason(current.thread, current.agents);
    var composer = reason ? null : composerFor(current.id);
    var nodes = composer ? [composer.node] : BLOCKED[reason].notes;
    var written = reason && composers.get(current.id);
    if (written && written.input.value) {
      setText(draftNote, BLOCKED[reason].draft);
      nodes = nodes.concat(draftNote);
    }
    setChildren(foot, nodes);
    foot.hidden = false;
    // 表示中に入力欄と理由が入れ替わったら、読み上げる（開いた直後は読み上げない）。
    // 画像の拡大中の入れ替わりは、会話に戻ったときに読み上げる。
    if (shown.view !== "image") {
      var state = reason || "";
      if (current.footState !== undefined && current.footState !== state) say(reason ? nodes.map(function (node) { return node.textContent; }).join("") : "");
      current.footState = state;
    }
    if (composer) composer.update({ agents: current.agents, replyCount: current.thread.replyCount, offline: current.problem === "offline", previewRev: current.previewRev });
  }
  // 高さが変わる書き換えは、末尾を見ていたら末尾を見せ続ける。
  function keepBottom(change) {
    if (footRendering) { change(); return; } // 描き直しの中では、renderTalk がまとめて決める
    var held = holdsPosition();
    var attached = !held && !foot.hidden && messageList.parentNode === scroller && State.atBottom(scroller);
    change();
    if (attached) scroller.scrollTop = scroller.scrollHeight;
    else if (held) noteClamp();
  }

  async function toggleDismiss(threadId, message) {
    var key = threadId + ":" + message.seq;
    if (replyOps.get(key)?.state === "pending") return;
    var dismissed = message.reply === "waiting";
    replyOps.set(key, { state: "pending" });
    renderTalk();
    var result = await request("dismiss", { thread: threadId, seq: message.seq, dismissed: dismissed });
    if (stopped) return;
    if (result.problem === "auth") { showAuthExpired(); return; }
    if (result.problem === "unregistered") return;
    if (result.data && result.data.ok === true) replyOps.delete(key);
    // 本体が断った（4xx）場合のほかは、保存できたかが分からない。
    else replyOps.set(key, { state: "failed", dismissed: dismissed, unsure: !(result.status >= 400 && result.status < 500) });
    if (talk && talk.id === threadId) renderTalk();
    reload(threadId);
    tick();
  }

  // 「返事をしない」「要返事に戻す」の表示する状態（送信中・失敗・無し）。
  function replyOperation(threadId, message) {
    var key = threadId + ":" + message.seq;
    var operation = replyOps.get(key);
    if (!operation) return "";
    // 応答が届かなくても、発言が要求どおりになっていれば保存できている。
    if (operation.unsure && message.reply === (operation.dismissed ? "dismissed" : "waiting")) { replyOps.delete(key); return ""; }
    return operation.state;
  }

  function appendReply(node, threadId, message, options) {
    if (message.reply !== "waiting" && message.reply !== "dismissed") {
      node.append(el("p", "mroom-note", REPLY_TEXT[message.reply] || ""));
      return;
    }
    var waiting = message.reply === "waiting";
    node.append(el("p", "mroom-note" + (waiting ? " is-warning is-request" : ""), waiting ? "あなたの返事を待っています" : "返事をしない発言"));
    var actions = el("div", "mroom-replies");
    if (options.canWrite) {
      var write = button("mroom-button", message.replyName + "に返事を書く", function () {
        var composer = composers.get(threadId);
        if (!composer) return;
        revealSeq = message.seq;
        composer.writeTo(message.replyName);
      });
      write.dataset.action = "write";
      actions.append(write);
    }
    var toggle = button("mroom-button", waiting ? "返事をしない" : "要返事に戻す", function () { toggleDismiss(threadId, message); });
    toggle.dataset.action = "toggle";
    toggle.setAttribute("aria-disabled", String(options.operation === "pending"));
    actions.append(toggle);
    node.append(actions);
    if (options.operation === "failed") {
      var error = el("p", "mroom-note is-error", "保存できませんでした。もう一度操作してください。");
      error.setAttribute("role", "alert");
      node.append(error);
    }
  }

  // keptImages は、描き直す前の添付の要素。同じ画像ならそのまま使い、取り直さない。
  function createMessage(threadId, message, keptImages, options) {
    var node = el("div", "mroom-message is-" + message.kind);
    node.dataset.seq = String(message.seq);
    node.tabIndex = -1;
    var at = el("time", "mroom-time", clock(message.at));
    at.dateTime = new Date(message.at).toISOString();
    var bubble = el("div", "mroom-bubble");
    appendText(bubble, message);
    if (message.kind === "system") {
      node.append(bubble, at);
      return node;
    }
    var meta = el("div", "mroom-meta");
    if (message.kind === "resident") {
      var avatar = el("span", "mroom-avatar", Array.from(message.name.trim())[0] || "?");
      avatar.setAttribute("aria-hidden", "true");
      avatar.dataset.tone = String(message.tone);
      meta.append(avatar);
    }
    meta.append(el("strong", "", message.name), el("span", "", message.kind === "human" ? "人" : "常駐"));
    var line = el("div", "mroom-line");
    line.append(bubble, at);
    node.append(meta, line);
    if (message.images.length) node.append(keptImages || createImages(threadId, message));
    if (message.reply) appendReply(node, threadId, message, options);
    message.notes.forEach(function (text) { node.append(el("p", "mroom-note", text)); });
    message.waits.forEach(function (wait) { node.append(el("p", "mroom-note" + (wait.highlight ? " is-warning" : ""), wait.text)); });
    if (message.waits.some(function (wait) { return wait.automatic; })) node.append(el("p", "mroom-note", "相手が受け取れる状態になると、自動で届きます。"));
    message.noReply.forEach(function (text) { node.append(el("p", "mroom-note is-warning", text)); });
    node.classList.toggle("needs-reply", message.reply === "waiting");
    return node;
  }

  function divider(current, key, className, text) {
    var node = current.dividers.get(key);
    if (!node) { node = el("div", "mroom-divider " + className, text); current.dividers.set(key, node); }
    return node;
  }

  // 開いた時点の既読より後の、利用者以外の最初の発言。
  function firstUnread(current, messages) {
    if (current.openRead === null || current.openRead >= current.openCount) return null;
    var others = messages.filter(function (m) { return m.kind !== "human"; });
    var count = current.thread.otherCount - others.length;
    for (var i = 0; i < others.length; i++) if (++count > current.openRead) return others[i].seq;
    return null;
  }

  // 既読を進めるのは、会話が前面にあり、末尾まで見えているときだけ（スクロールの要らない短い会話はそのまま既読）。
  // 前面に出た直後と、通知の移動先へ向かっている間は、今の会話の既読を進めない。
  function endShowWait() {
    clearTimeout(showWait);
    showWait = null;
  }
  function markShown(current) {
    if (showWait !== null || pending) return;
    if (document.visibilityState !== "visible" || talk !== current || !current.thread || !shown || shown.view !== "thread") return;
    if (messageList.parentNode !== scroller || !State.atBottom(scroller)) return;
    markRead(current.id, current.thread.otherCount);
    renderCard();
  }

  // olderJustFailed は、過去の分の読み込みが終わった直後の描き直しで、それが失敗だったことを表す。
  function renderTalk(olderJustFailed) {
    var current = talk;
    if (!current || !shown || shown.view === "list") return;
    // 末尾やボタンが見えていたかは、題・帯・一時停止の案内で表示域の高さが変わる前に調べる。
    // 後で調べると、帯が出たときに末尾への追従が外れ、帯が消えたときに末尾へ飛ぶ。
    var attached = messageList.parentNode === scroller && current.opened;
    var olderShown = older.parentNode === scroller && older.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top;
    // 末尾に付いていく条件は、既読の条件と同じにする。ただし過去の分の読み込み中と失敗の表示中は、
    // ボタンが見えていれば付いていかない（ボタンが画面の外へ出るため）。
    // 送信中・返事の表示前に利用者が位置を選んでいれば、末尾の近くでも付いていかない。
    var held = attached && holdsPosition();
    var nearBottom = attached && !held && State.atBottom(scroller) && !(olderShown && (current.loadingOlder || current.olderFailed));
    var row = list && list.threads.find(function (t) { return t.id === current.id; });
    setText(title, current.thread ? current.thread.title : (row ? row.title : "相談ルーム"));
    if (!current.thread) { foot.hidden = true; showBanner(""); showProblem(current.problem === "offline" ? "failed" : current.problem); return; }
    showBanner(staleText(current.problem, current.at), "error");
    footRendering = true; // 末尾を保つかどうかは、この描き直し全体で決める
    renderFoot(current);
    footRendering = false;

    var messages = Array.from(current.messages.values()).sort(function (a, b) { return a.seq - b.seq; });
    if (!current.opened) {
      var marks = loadRead();
      current.openRead = marks ? (marks[current.id] || 0) : null;
      current.openCount = current.thread.otherCount;
    }
    // 基準の発言は、帯などの更新の後に調べる。前に調べると、帯の高さ分のずれを戻して、
    // 見えていた過去の分のボタンが見出しの下へ隠れる。
    var anchor = attached && Array.from(messageList.children).find(function (node) {
      return node.dataset.seq && node.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top;
    });
    var anchorSeq = anchor ? Number(anchor.dataset.seq) : 0;
    var anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;

    var unreadSeq = firstUnread(current, messages);
    var nodes = [], previous = null, previousDay = "", limited = false;
    messages.forEach(function (message) {
      var day = new Date(message.at).toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "short" });
      var key = new Date(message.at).toDateString();
      if (key !== previousDay) nodes.push(divider(current, "day" + key, "is-day", day));
      if (message.limit && !limited) { limited = true; nodes.push(divider(current, "limit", "is-day", "常駐同士の会話は終了しました")); }
      if (message.seq === unreadSeq) nodes.push(divider(current, "unread", "is-unread", "ここから新着"));
      var options = message.reply ? { canWrite: canWrite(current), operation: replyOperation(current.id, message) } : null;
      var content = JSON.stringify([message, options]);
      var entry = current.nodes.get(message.seq);
      if (!entry || entry.content !== content) {
        var focused = !!entry && entry.node.contains(document.activeElement);
        var action = focused ? document.activeElement.dataset.action : "";
        var images = JSON.stringify(message.images.map(function (image) { return [image.id, image.name]; }));
        var node = createMessage(current.id, message, entry && entry.images === images ? entry.node.querySelector(".mroom-images") : null, options);
        if (entry) {
          entry.node.replaceWith(node);
          if (focused) (node.querySelector('[data-action="' + action + '"]') || node).focus({ preventScroll: true });
        }
        entry = { node: node, content: content, images: images };
        current.nodes.set(message.seq, entry);
      }
      entry.node.classList.toggle("is-continued", Model.sameSpeaker(previous, { at: message.at, author: { kind: message.kind, name: message.name } }));
      nodes.push(entry.node);
      previous = { at: message.at, author: { kind: message.kind, name: message.name } };
      previousDay = key;
    });

    var more = firstSeq(current) > 1;
    var olderFocused = document.activeElement === older;
    older.disabled = false;
    older.setAttribute("aria-disabled", String(current.loadingOlder));
    setText(older, current.loadingOlder ? "読み込み中…" : "さらに前を読み込む");
    setChildren(messageList, nodes);
    var parts = [];
    if (more) parts.push(older);
    if (current.olderFailed) parts.push(olderError);
    parts.push(messageList);
    setChildren(scroller, parts);
    // 最初の発言まで読み終えたら、ボタンにあったフォーカスを先頭の発言へ移す。
    if (olderFocused && !more && messages.length) current.nodes.get(messages[0].seq).node.focus({ preventScroll: true });

    if (!current.opened) {
      current.opened = true;
      positionOpened(current, messages, unreadSeq);
    } else if (olderJustFailed && olderShown) {
      // 失敗の文が増えた分の位置の補正で、押し直すボタンが隠れないように先頭へ戻す。
      scroller.scrollTop = 0;
    } else if (nearBottom && !olderJustFailed) {
      // 失敗の直後は末尾の近くでも付いていかず、次の枝で読んでいる発言の位置を保つ。
      scroller.scrollTop = scroller.scrollHeight;
    } else if (anchor) {
      // 基準の発言も描き直しで要素が替わるため、番号で今の要素を取り直して、ずれを戻す。
      var kept = current.nodes.get(anchorSeq);
      if (kept && kept.node.isConnected) scroller.scrollTop += kept.node.getBoundingClientRect().top - anchorTop;
    }
    if (held) noteClamp();
    markShown(current);
  }

  // 開いた直後の位置。通知の発言、新着の先頭、返事を待っている発言、末尾の順。
  function positionOpened(current, messages, unreadSeq) {
    var entry = current.target && current.nodes.get(current.target);
    current.target = null; // 移動は 1 回だけ。読んでいた会話を作り直しても、引き戻さない
    if (entry) { showTarget(entry.node); return; }
    if (unreadSeq) { current.dividers.get("unread").scrollIntoView({ block: "start" }); return; }
    var waiting = messages.find(function (m) { return m.reply === "waiting"; });
    if (waiting) { current.nodes.get(waiting.seq).node.scrollIntoView({ block: "center" }); return; }
    scroller.scrollTop = scroller.scrollHeight;
  }
  function showTarget(node) {
    node.scrollIntoView({ block: node.offsetHeight > scroller.clientHeight ? "start" : "center" });
    scroller.querySelectorAll(".is-target").forEach(function (other) { other.classList.remove("is-target"); });
    node.classList.add("is-target");
    node.focus({ preventScroll: true });
  }

  // ─── 段の移動（履歴）──────────────────────────────────────────────────────
  function currentStep() { return (history.state && history.state.vktRoom) || null; }
  function push(step) { history.pushState({ vktRoom: step }, "", "/"); }
  // 画面の操作で段を進める。戻る移動の途中の操作は、移る前の画面に向けたものなので受けない。
  // 受けた操作は、待っている通知の移動先より新しい。
  function go(step) {
    if (moveTimer !== null) return;
    pending = null;
    push(step);
    render();
  }

  // 戻る移動は、ここからだけ 1 段ずつ出す。移動の途中に重ねて呼ばれた分は出さない
  // （同じ画面への連打は 1 段にし、通知と削除の続きは、着いた段を見て arrive が決める）。
  // popstate が来ないときは、画面の操作の受け付けを再開するだけにする。
  function goBack() {
    if (moveTimer !== null || stopped) return;
    takePosition(); // 離れる画面の位置を、戻り着くまでに届いた送信の結果で動かさない
    moveTimer = setTimeout(function () { moveTimer = null; }, MOVE_TIMEOUT);
    history.back();
  }
  // 段に着いたら描き、続きを決める。通知の移動先を最優先し、無ければ削除済みの会話から離れる。
  function arrive() {
    clearTimeout(moveTimer);
    moveTimer = null;
    render();
    if (moveTimer !== null) return; // 描画が次の戻る移動を出した（画像を開けない段）
    if (pending) {
      var target = pending;
      pending = null;
      openTarget(target);
      return;
    }
    var step = currentStep();
    if (gone && step && step.thread === gone) goBack();
    else gone = null;
  }

  // Chromium は、利用者の操作なしに積んだ履歴を、端末の「戻る」でまとめて飛ばす。その間は「戻る」を
  // CloseWatcher で受け、飛ばされない history.back() で 1 段ずつ戻る。
  // 一度操作していても、端末の「戻る」で履歴を移動すると、次の操作まで同じ扱いになる。
  // そのため navigator.userActivation ではなく、直近の履歴の移動より後の操作で判断する。
  function syncBackGuard() {
    var needed = !stopped && !!shown && !operated && typeof window.CloseWatcher === "function";
    if (!needed) {
      if (backGuard) backGuard.destroy();
      backGuard = null;
      return;
    }
    if (backGuard) return;
    backGuard = new window.CloseWatcher();
    backGuard.onclose = function () {
      backGuard = null; // 閉じたものは使えないため、戻った後の render で作り直す
      goBack();
    };
  }

  // キーボードが開いたら、見えている範囲に画面を合わせる（入力欄と会話が隠れないようにする）。拡大中は合わせない。
  var viewport = window.visualViewport;
  function fitViewport() {
    if (!viewport || root.hidden) return;
    var zoomed = viewport.scale > 1.01;
    var shrunk = viewport.height < viewportHeight;
    viewportHeight = viewport.height;
    keepBottom(function () {
      root.style.top = zoomed ? "" : viewport.offsetTop + "px";
      root.style.height = zoomed ? "" : viewport.height + "px";
    });
    // 返事を書くために範囲が縮むときは、質問の吹き出しの末尾が見える位置にする。
    var composer = talk && composers.get(talk.id);
    var target = shrunk && revealSeq && composer && document.activeElement === composer.input && talk.nodes.get(revealSeq);
    var bubble = target && target.node.querySelector(".mroom-bubble");
    if (bubble) bubble.scrollIntoView({ block: "end" });
  }
  // いま会話の表示域に見えている、返事待ちの質問（複数なら下のもの）。無ければ 0。
  function visibleQuestion() {
    if (!talk || messageList.parentNode !== scroller) return 0;
    var area = scroller.getBoundingClientRect();
    var found = 0;
    messageList.querySelectorAll(".mroom-message.needs-reply").forEach(function (node) {
      var rect = node.querySelector(".mroom-bubble").getBoundingClientRect();
      if (rect.bottom > area.top && rect.top < area.bottom) found = Number(node.dataset.seq);
    });
    return found;
  }
  if (viewport) {
    viewport.addEventListener("resize", fitViewport);
    viewport.addEventListener("scroll", fitViewport);
  }
  // 入力欄を直接押した場合は、キーボードで範囲が縮む前に、見えていた質問を覚える。
  foot.addEventListener("focusin", function (event) {
    if (!revealSeq && event.target.classList.contains("mroom-input")) revealSeq = visibleQuestion();
  });
  foot.addEventListener("focusout", function () { revealSeq = 0; });
  // 利用者が会話を自分で動かした後は、位置を戻さない。
  ["pointerdown", "touchmove", "wheel"].forEach(function (type) {
    scroller.addEventListener(type, function () { revealSeq = 0; }, { passive: true });
  });

  // 利用者が会話を動かしたら、送った返事に合わせた移動をやめる。プログラムで位置を動かしても、これらは起きない。
  var SCROLL_KEYS = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "];
  ["touchmove", "wheel"].forEach(function (type) { scroller.addEventListener(type, takePosition, { passive: true }); });
  // 会話の中を押すだけでは動かないため、スクロールバー（会話の枠そのもの）を押した場合に限る。
  scroller.addEventListener("pointerdown", function (event) { if (event.target === scroller) takePosition(); });
  // Tab で会話の中へ移ると、移った先まで会話が動く。キーを放す前に送信の応答が届くことがあるため、keyup は待たない。
  var tabbing = false;
  document.addEventListener("keydown", function (event) { if (event.key === "Tab") tabbing = true; });
  document.addEventListener("keyup", function (event) { if (event.key === "Tab") tabbing = false; });
  scroller.addEventListener("focusin", function () { if (tabbing) takePosition(); });
  document.addEventListener("keydown", function (event) {
    if (!SCROLL_KEYS.includes(event.key) || foot.contains(event.target)) return;
    // ボタンの上の Space は、そのボタンを押すだけで、会話は動かない。
    if (event.key === " " && event.target.closest && event.target.closest("button")) return;
    takePosition();
  });

  function setOpen(open) {
    root.hidden = !open;
    if (open) fitViewport();
    document.body.classList.toggle("mroom-open", open);
    Array.from(document.body.children).forEach(function (node) {
      if (node !== root && node.id !== "auth-expired") node.inert = open;
    });
  }

  function render() {
    if (stopped) return;
    var step = currentStep();
    var from = shown;
    shown = step;
    // 一覧と会話は同じ要素をスクロールするため、一覧の位置は中身を差し替える前に控える。
    // トップから開く一覧は、先頭から表示する。
    if (!step) listTop = 0;
    else if (from && from.view === "list" && step.view !== "list") listTop = scroller.scrollTop;
    syncBackGuard();
    // 同じ会話の同じ段を描き直すとき以外は、画面が替わる。
    if (!talk || !from || !step || step.thread !== talk.id || step.view !== from.view) {
      screenNumber += 1;
      takePosition();
    }
    // 別の会話や一覧へ移ったら、前の会話の読み上げと返事先を持ち越さない。画像を拡大するときも、読み上げは消す。
    var leftTalk = !talk || !step || step.thread !== talk.id;
    if (leftTalk) revealSeq = 0;
    if (leftTalk || step.view === "image") say("");
    if (!step) {
      talk = null;
      notice = "";
      setOpen(false);
      renderCard();
      if (from) (card.hidden ? document.body : card).focus({ preventScroll: true });
      return;
    }
    // ペインの全画面チャットは、相談ルームの下に残さない。
    if (!from && typeof closeChatFull === "function") closeChatFull();
    setOpen(true);
    var leavingGone = !!gone && step.thread === gone;
    var viewing = step.view === "image" && !unregistered && !leavingGone;
    viewer.hidden = !viewing;
    [head, scroller, foot].forEach(function (node) { node.inert = viewing; });
    // 削除済みの会話の段は通り過ぎるだけで、取り直さない。
    if (leavingGone) { closeViewerImage(); return; }
    if (step.view === "list") {
      var leaving = talk && talk.id;
      talk = null;
      renderList();
      // 一覧を表示したままの描き直しでは、位置を動かさない。
      if (!from || from.view !== "list") scroller.scrollTop = listTop;
      var row = leaving && threadRows.get(leaving);
      (row && row.open.isConnected ? row.open : back).focus({ preventScroll: true });
      return;
    }
    var switched = !talk || talk.id !== step.thread;
    if (switched) {
      talk = createTalk(step.thread, step.seq || null);
      notice = "";
      setChildren(scroller, []);
    }
    renderTalk();
    if (viewing) {
      viewerImage.alt = "添付画像 " + step.name;
      loadViewerImage(imageUrl(step.thread, step.seq, step.image, "full"));
      viewerClose.focus();
    } else if (step.view === "image") {
      goBack();
    } else if (from && from.view === "image") {
      closeViewerImage();
      var thumb = Array.from(scroller.querySelectorAll(".mroom-image")).find(function (node) { return node.dataset.imageId === from.image; });
      (thumb || back).focus({ preventScroll: true });
    } else if (switched && !scroller.contains(document.activeElement)) back.focus({ preventScroll: true });
    if (switched) refreshTalk();
  }

  // 通知から会話（target.list は一覧）へ移る。戻る操作は、会話 → 一覧 → トップの順になるように積む。
  // 先に戻る必要があるときは、移動先を控えて、段に着いてから開く。後の通知が先の通知に勝つ。
  function openTarget(target) {
    if (stopped) return;
    takePosition(); // 通知で開く位置を、送信の結果で動かさない
    var step = currentStep();
    var mustGoBack = !!step && (step.view === "image" || (!!target.list && step.view === "thread"));
    if (moveTimer !== null || mustGoBack) {
      pending = target;
      goBack();
      return;
    }
    pending = null;
    gone = null;
    // 移動先が決まったので、前面に出た直後の待ちを終える（開いた会話は、すぐ既読にできる）。
    endShowWait();
    if (target.list) {
      if (!step) push({ view: "list" });
    } else {
      var next = { view: "thread", thread: target.thread, seq: target.seq };
      if (!step) { push({ view: "list" }); push(next); }
      else if (step.view === "list") push(next);
      else {
        history.replaceState({ vktRoom: next }, "", "/");
        // 同じ会話を開いていれば読み直して、その発言へ合わせる。
        talk = null;
      }
    }
    render();
    tick();
  }
  // 移動先を URL にする（形は sw.js と同じ。State.targetFromSearch で読み戻せる）。
  function targetUrl(target) { return target.list ? "/?room=list" : "/?room=" + target.thread + "&seq=" + target.seq; }

  // 古い発言から末尾までスクロールしたら、既読を進める。
  scroller.addEventListener("scroll", function () {
    holdsPosition(); // 利用者が末尾まで戻したら、付いていくのを再開する
    if (talk) markShown(talk);
  }, { passive: true });
  window.addEventListener("popstate", function () {
    if (stopped) { history.replaceState(history.state, "", pending ? targetUrl(pending) : "/"); return; }
    operated = false;
    arrive();
  });
  // クリックは、タップとキーボードでのボタン操作で起きる。スクロールだけでは起きない。
  document.addEventListener("click", function () {
    operated = true;
    syncBackGuard();
    // 画面の操作は、通知を押さずに戻ったことを示すので、待ちを終えて既読を進める（この操作で画面が移る前に進める）。
    if (showWait === null) return;
    endShowWait();
    if (talk) markShown(talk);
  }, true);
  document.addEventListener("keydown", function (event) {
    // CloseWatcher があるときの Escape は、そちらの close で戻る（ここでも戻ると 2 段になる）。
    // 日本語変換の取り消しの Escape では戻らない。
    if (event.key === "Escape" && !event.isComposing && !root.hidden && !backGuard) goBack();
  });
  // 通知を押して戻った場合は、前面に出た直後に移動先が届く。少し待ってから、表示中の会話の既読を進める。
  document.addEventListener("visibilitychange", function () {
    endShowWait();
    if (document.visibilityState !== "visible") return;
    showWait = setTimeout(function () {
      showWait = null;
      if (talk) markShown(talk);
    }, SHOW_WAIT);
  });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", function (event) {
      var data = event.data;
      if (!data || stopped || data.type !== "vkt-open-room") return;
      var target = data.list === true ? { list: true } : State.target(data.thread, data.seq);
      if (!target) return;
      // 受け取ったらすぐ返事をする。いつ移るかは、このページだけが決める。
      // 返事が無いと、Service Worker はこのページを移動先の URL で開き直す。
      var port = event.ports && event.ports[0];
      if (port) port.postMessage({ type: "vkt-open-room-accepted" });
      openTarget(target);
    });
  }

  window.VKMobileRoom = {
    // 認証切れの画面を出すときに、相談ルームの内容を残さない。
    stop: function () {
      stopped = true;
      clearTimeout(timer);
      syncBackGuard();
      talk = null;
      // 受け取って、まだ開いていない移動先は URL に残し、「再読み込み」の後に開く。
      // pending は持ったままにし、出し済みの戻る移動が後から届いたら、着いた段の URL に書き直す。
      if (pending) history.replaceState(history.state, "", targetUrl(pending));
      gone = null;
      clearTimeout(moveTimer);
      moveTimer = null;
      wipe();
      setOpen(false);
    }
  };

  // ページを閉じた状態で通知を押すと、移動先が URL に付いて開く。
  var opening = State.targetFromSearch(location.search);
  if (new URLSearchParams(location.search).has("room")) history.replaceState(history.state, "", "/");
  if (opening) openTarget(opening);
  else { render(); tick(); }
})();
