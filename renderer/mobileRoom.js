"use strict";

// スマホ画面の相談ルーム（issue #825）。閲覧だけで、返事などの操作は持たない。
// ペインの一覧（mobile.js の poll）とは別の周期で取得し、失敗してもペインの表示には影響しない。
// 画面の段は「トップ → スレッド一覧 → 会話（→ 画像の拡大）」で、ブラウザの履歴に 1 段ずつ積む。
// 発言・題・名前は、すべて textContent で文字のまま表示する。
(function () {
  var Model = window.VKResidentRoomModel;
  var State = window.VKMobileRoomState;
  var card = document.getElementById("room-card");
  var root = document.getElementById("room-view");
  if (!Model || !State || !card || !root) return;

  var READ_KEY = "vkt.mobileRoom.read";
  var INTERVAL = 2000;
  var UNREGISTERED_INTERVAL = 30000;
  var TIMEOUT = 10000;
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
  var back = button("mroom-back", "‹", function () { history.back(); });
  back.setAttribute("aria-label", "戻る");
  var title = el("h2", "mroom-title");
  title.id = "room-view-title";
  head.append(back, title);
  var banner = el("div", "mroom-banner");
  banner.setAttribute("role", "status");
  var scroller = el("div", "mroom-scroll");
  var foot = el("div", "mroom-foot");
  foot.append(el("p", "mroom-foot-warning", "一時停止中です。発言は誰にも届きません。"),
    el("p", "mroom-foot-hint", "再開は、パソコンの相談ルームの「再開する」からできます。"));
  var live = el("div", "mroom-sr-only");
  live.setAttribute("aria-live", "polite");
  var viewer = el("div", "mroom-viewer");
  var viewerClose = button("mroom-button", "閉じる", function () { history.back(); });
  var viewerImage = el("img", "mroom-viewer-image");
  viewer.append(viewerClose, viewerImage);
  viewer.hidden = true;
  root.append(head, banner, scroller, foot, live, viewer);
  foot.hidden = true;

  // ─── 状態 ─────────────────────────────────────────────────────────────────
  var list = null, listAt = 0, listProblem = null, listRequest = 0;
  var talk = null; // 表示中の会話
  var shown = null; // いま描いている段（null はトップ）
  var notice = ""; // 一覧に 1 回だけ出す知らせ
  var pending = null; // 画像の拡大を閉じてから移る先
  var stopped = false, timer = null, running = false;
  var threadRows = new Map();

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

  // ─── 取得 ─────────────────────────────────────────────────────────────────
  // 返す problem は offline（つながらない）・failed（読めない）・unregistered・deleted・owned-elsewhere・auth。
  async function request(path) {
    var controller = new AbortController();
    var timeout = setTimeout(function () { controller.abort(); }, TIMEOUT);
    try {
      var response = await fetch(API + path, { cache: "no-store", signal: controller.signal });
      if (response.status === 401) return { problem: "auth" };
      if (response.status === 403) return { problem: "unregistered" };
      var data = null;
      try { data = await response.json(); } catch (error) { if (controller.signal.aborted) throw error; }
      if (response.status === 404 && data && data.error === "thread-not-found") return { problem: "deleted" };
      if (!response.ok) return { problem: data && data.error === "owned-elsewhere" ? "owned-elsewhere" : "failed" };
      return data ? { data: data } : { problem: "failed" };
    } catch (_) {
      return { problem: "offline" };
    } finally { clearTimeout(timeout); }
  }

  // 登録が無いと分かったら、受け取っていた内容を残さない。
  function forget() {
    list = null;
    if (talk) talk = createTalk(talk.id, null);
    threadRows.clear();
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
      if (result.problem === "unregistered") forget();
    } else {
      var data = result.data;
      listProblem = data.available ? null : (data.reason === "owned-elsewhere" ? "owned-elsewhere" : "failed");
      // 読めなかったときは、直前の一覧を残す。
      if (data.available) { list = data; listAt = Date.now(); }
      else if (!list) list = { hasAgents: data.hasAgents, total: 0, replyTotal: 0, unreadable: 0, threads: [], empty: true };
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
    return { id: id, target: seq, thread: null, messages: new Map(), rev: "", nodes: new Map(), dividers: new Map(),
      openRead: null, opened: false, problem: null, at: 0, busy: false, loadingOlder: false, olderFailed: false };
  }

  function merge(current, page) {
    current.thread = page.thread;
    page.messages.forEach(function (message) { current.messages.set(message.seq, message); });
  }
  function firstSeq(current) { return current.messages.size ? Math.min.apply(null, Array.from(current.messages.keys())) : 0; }

  async function fetchPage(current, query) {
    var result = await request("thread?id=" + encodeURIComponent(current.id) + query);
    if (result.data && !result.data.unchanged && !State.isThreadPage(result.data, current.id)) result = { problem: "failed" };
    return result;
  }

  async function refreshTalk() {
    var current = talk;
    if (!current || current.busy) return;
    current.busy = true;
    try {
      var from = firstSeq(current);
      var result = await fetchPage(current, from ? "&from=" + from + (current.rev ? "&rev=" + current.rev : "") : "");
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
      if (result.data.unchanged) {
        if (wasProblem) renderTalk();
        else markShown(current);
        return;
      }
      var known = current.opened ? new Set(current.messages.keys()) : null;
      current.rev = result.data.rev;
      merge(current, result.data);
      renderTalk();
      if (known) announceNew(result.data.messages.filter(function (m) { return !known.has(m.seq) && m.kind === "resident"; }));
    } finally { current.busy = false; }
  }

  function talkFailed(current, problem) {
    if (problem === "auth") { showAuthExpired(); return; }
    if (problem === "deleted") {
      if (!shown || shown.view === "list") return;
      notice = "このスレッドは削除されています。";
      talk = null;
      // 画像を開いていれば 2 段、会話なら 1 段戻ると一覧になる。
      history.go(shown.view === "image" ? -2 : -1);
      return;
    }
    if (problem === "unregistered") { forget(); current = talk; renderCard(); }
    current.problem = problem;
    renderTalk();
  }

  async function loadOlder() {
    var current = talk;
    if (!current || current.loadingOlder) return;
    current.loadingOlder = true;
    current.olderFailed = false;
    renderTalk();
    var result = await fetchPage(current, "&before=" + firstSeq(current));
    current.loadingOlder = false;
    if (stopped || talk !== current) return;
    if (result.problem === "auth" || result.problem === "deleted" || result.problem === "unregistered") { talkFailed(current, result.problem); return; }
    if (result.problem) current.olderFailed = true;
    else merge(current, result.data);
    renderTalk();
  }

  function announceNew(fresh) {
    if (!fresh.length) return;
    setText(live, fresh.length === 1 ? fresh[0].name + "の発言: " + fresh[0].text.slice(0, 60) : "新しい発言が " + fresh.length + " 件あります");
  }

  async function tick() {
    if (running || stopped) return;
    running = true;
    clearTimeout(timer);
    try {
      await refreshList();
      if (!stopped && shown && shown.view !== "list") await refreshTalk();
    } catch (error) {
      console.error("相談ルームの表示を更新できませんでした:", error);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(tick, listProblem === "unregistered" ? UNREGISTERED_INTERVAL : INTERVAL);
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

  function renderCard() {
    var visible = !!list && (list.hasAgents || list.total > 0 || list.unreadable > 0);
    card.hidden = !visible;
    if (!visible) return;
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
  function showProblem(problem) {
    if (problem === "unregistered") showState(UNREGISTERED, false);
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
    if (!list.total && !list.unreadable) footText = "まだ相談はありません。パソコンの相談ルームで相談を始めると、ここで読めます。";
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
  function createImages(threadId, message) {
    var box = el("div", "mroom-images");
    message.images.forEach(function (image) {
      var open = button("mroom-image", undefined, function () { go({ view: "image", thread: threadId, seq: message.seq, image: image.id, name: image.name }); });
      open.setAttribute("aria-label", "添付画像 " + image.name + " を拡大");
      open.dataset.imageId = image.id;
      var img = el("img", "");
      img.alt = "添付画像 " + image.name;
      img.addEventListener("error", function () { open.replaceChildren(el("span", "", "画像を表示できません")); });
      img.src = imageUrl(threadId, message.seq, image.id, "thumb");
      open.append(img);
      box.append(open);
    });
    return box;
  }

  var REPLY_TEXT = { waiting: "あなたの返事を待っています", answered: "返事済み", dismissed: "返事をしない発言",
    paused: "常駐エージェントは停止中です", ended: "返事の受け付けは終了しました" };

  function createMessage(threadId, message) {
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
    if (message.images.length) node.append(createImages(threadId, message));
    if (message.reply) node.append(el("p", "mroom-note" + (message.reply === "waiting" ? " is-warning" : ""), REPLY_TEXT[message.reply] || ""));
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

  function markShown(current) {
    if (document.visibilityState !== "visible" || talk !== current || !current.thread || !shown || shown.view !== "thread") return;
    markRead(current.id, current.thread.otherCount);
    renderCard();
  }

  function renderTalk() {
    var current = talk;
    if (!current || !shown || shown.view === "list") return;
    var row = list && list.threads.find(function (t) { return t.id === current.id; });
    setText(title, current.thread ? current.thread.title : (row ? row.title : "相談ルーム"));
    if (!current.thread) { foot.hidden = true; showBanner(""); showProblem(current.problem === "offline" ? "failed" : current.problem); return; }
    showBanner(staleText(current.problem, current.at), "error");
    foot.hidden = !current.thread.paused;

    var messages = Array.from(current.messages.values()).sort(function (a, b) { return a.seq - b.seq; });
    if (!current.opened) {
      var marks = loadRead();
      current.openRead = marks ? (marks[current.id] || 0) : null;
      current.openCount = current.thread.otherCount;
    }
    var attached = messageList.parentNode === scroller && current.opened;
    var nearBottom = attached && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
    var anchor = attached && Array.from(messageList.children).find(function (node) {
      return node.dataset.seq && node.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top;
    });
    var anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;

    var unreadSeq = firstUnread(current, messages);
    var nodes = [], previous = null, previousDay = "", limited = false;
    messages.forEach(function (message) {
      var day = new Date(message.at).toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "short" });
      var key = new Date(message.at).toDateString();
      if (key !== previousDay) nodes.push(divider(current, "day" + key, "is-day", day));
      if (message.limit && !limited) { limited = true; nodes.push(divider(current, "limit", "is-day", "常駐同士の会話は終了しました")); }
      if (message.seq === unreadSeq) nodes.push(divider(current, "unread", "is-unread", "ここから新着"));
      var content = JSON.stringify(message);
      var entry = current.nodes.get(message.seq);
      if (!entry || entry.content !== content) {
        var node = createMessage(current.id, message);
        if (entry) {
          var focused = entry.node.contains(document.activeElement);
          entry.node.replaceWith(node);
          if (focused) node.focus({ preventScroll: true });
        }
        entry = { node: node, content: content };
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
    } else if (nearBottom) scroller.scrollTop = scroller.scrollHeight;
    else if (anchor && anchor.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    markShown(current);
  }

  // 開いた直後の位置。通知の発言、新着の先頭、返事を待っている発言、末尾の順。
  function positionOpened(current, messages, unreadSeq) {
    var entry = current.target && current.nodes.get(current.target);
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
  function go(step) { push(step); render(); }

  function setOpen(open) {
    root.hidden = !open;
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
    viewer.hidden = step.view !== "image";
    [head, scroller].forEach(function (node) { node.inert = step.view === "image"; });
    if (step.view === "list") {
      var leaving = talk && talk.id;
      talk = null;
      renderList();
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
    if (step.view === "image") {
      viewerImage.alt = "添付画像 " + step.name;
      viewerImage.src = imageUrl(step.thread, step.seq, step.image, "full");
      viewerClose.focus();
    } else if (from && from.view === "image") {
      viewerImage.removeAttribute("src");
      var thumb = Array.from(scroller.querySelectorAll(".mroom-image")).find(function (node) { return node.dataset.imageId === from.image; });
      if (thumb) thumb.focus({ preventScroll: true });
    } else if (switched && !scroller.contains(document.activeElement)) back.focus({ preventScroll: true });
    if (switched) refreshTalk();
  }

  // 通知から会話へ移る。戻る操作は、会話 → 一覧 → トップの順になるように積む。
  function openTarget(target) {
    if (stopped) return;
    var step = currentStep();
    if (step && step.view === "image") { pending = target; history.back(); return; }
    var next = { view: "thread", thread: target.thread, seq: target.seq };
    if (!step) { push({ view: "list" }); push(next); }
    else if (step.view === "list") push(next);
    else {
      history.replaceState({ vktRoom: next }, "", "/");
      // 同じ会話を開いていれば読み直して、その発言へ合わせる。
      talk = null;
    }
    render();
    tick();
  }

  window.addEventListener("popstate", function () {
    render();
    if (pending) { var target = pending; pending = null; openTarget(target); }
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !root.hidden) history.back();
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && talk) markShown(talk);
  });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", function (event) {
      var data = event.data;
      var target = data && data.type === "vkt-open-room" ? State.target(data.thread, data.seq) : null;
      if (target) openTarget(target);
    });
    if (navigator.serviceWorker.startMessages) navigator.serviceWorker.startMessages();
  }

  window.VKMobileRoom = {
    // 認証切れの画面を出すときに、相談ルームの内容を残さない。
    stop: function () {
      stopped = true;
      clearTimeout(timer);
      list = null;
      talk = null;
      threadRows.clear();
      scroller.replaceChildren();
      viewerImage.removeAttribute("src");
      setOpen(false);
      card.hidden = true;
    }
  };

  // ページを閉じた状態で通知を押すと、移動先が URL に付いて開く。
  var opening = State.targetFromSearch(location.search);
  if (new URLSearchParams(location.search).has("room")) history.replaceState(history.state, "", "/");
  if (opening) openTarget(opening);
  else { render(); tick(); }
})();
