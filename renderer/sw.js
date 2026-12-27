"use strict";

// モバイルページ（renderer/mobile.html）用の Service Worker（issue #396）。
// ページを閉じていても Web Push の通知を受け取り、タップされたらモバイルページに
// フォーカスする。main.js が GET /sw.js でこのファイルをそのまま配信する
// （ルート直下で配信するため、既定のスコープが '/' になり Service-Worker-Allowed
// ヘッダーは不要）。
//
// このファイルは Service Worker 専用のグローバルスコープで実行されるため、
// mobile.js とは実行コンテキストが別（DOM に触れない・window が無い）。
// ロジックをできるだけ薄く保ち、通知の中身の組み立て（タイトル・本文・tag）は
// すべて本体側で行う。ペインの通知は、main.js 側
// （utils/notificationTrigger.js の buildNotificationPayload）が組み立てた
// ペイロードをそのまま表示する（issue の指示どおり、通知にはペイン名と種別以外の
// 情報を含めない設計を Service Worker 側でも壊さないため）。
// 相談ルームの通知は、ペイロードには参照 ID だけが入り、表示の直前に本体から
// 内容を受け取る（受け取れなければ固定の文を表示する）。

self.addEventListener("install", function () {
  // 即座に有効化する（既存タブへの介入は controllerchange 相当の影響が無いため待たない）。
  self.skipWaiting();
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

// 相談ルームの移動先は、形を確かめた値だけを使う。移動先の URL はここで組み立て、受け取った文字列は URL にしない。
function roomTarget(value) {
  if (!value || typeof value.thread !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.thread)) return null;
  if (!Number.isSafeInteger(value.seq) || value.seq < 1 || value.seq >= 1000000) return null;
  return { thread: value.thread, seq: value.seq };
}

// 相談ルームの通知は、Push には参照 ID だけが入る。内容は本体へ問い合わせ、返ったときだけ表示する（issue #825）。
var ROOM_NOTICE_TIMEOUT = 4000;

var isFilled = function (value) { return typeof value === "string" && value !== ""; };

// 本体の応答のうち、表示に使える形だけを受け付ける。それ以外は null。
function roomNotice(value) {
  if (!value || !isFilled(value.title) || typeof value.body !== "string" || !isFilled(value.tag)) return null;
  var room = roomTarget(value.room);
  return room ? { title: value.title, body: value.body, tag: value.tag, room: room } : null;
}

function fetchRoomNotice(ref) {
  if (typeof ref !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(ref)) return Promise.resolve(null);
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, ROOM_NOTICE_TIMEOUT);
  return fetch("/api/resident-room/notification?ref=" + ref, { credentials: "same-origin", cache: "no-store", signal: controller.signal })
    // 使わない応答も本文は読み切る。読み残すと、通信が終わらないまま残る。
    .then(function (response) { return response.ok ? response.json() : response.text().then(function () { return null; }); })
    .then(roomNotice)
    .catch(function () { return null; })
    .finally(function () { clearTimeout(timer); });
}

function show(title, body, tag, data) {
  return self.registration.showNotification(title, {
    body: body,
    tag: tag,
    // 同じ tag の通知は上書きする（issue #396: 同じペインの通知が積み重なって
    // 鳴り続けないようにする）。renotify は既定 false のままにし、上書き時に
    // 再度バイブレーション・音を鳴らさない（連続する状態変化での過剰な通知を避ける）。
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    // 相談ルームの通知は、押したときの移動先を持たせる（issue #825）。
    data: data,
  });
}

// Push を受けたら、内容を取れなくても必ず通知を 1 つ表示する（表示しないと、購読が外れる端末がある）。
function showRoomNotice(ref) {
  return fetchRoomNotice(ref).then(function (notice) {
    if (notice) return show(notice.title, notice.body, notice.tag, { room: notice.room });
    return show("相談ルームに新しい知らせがあります", "パソコンとつないで、スマホ画面で読んでください", "room-unavailable-" + (typeof ref === "string" ? ref.slice(0, 32) : ""), { roomList: true });
  });
}

// ページは、この応答を受け取ってから相談ルームの通知の宛先を本体へ登録する（issue #825）。
self.addEventListener("message", function (event) {
  if (!event.data || event.data.type !== "vkt-room-notice-support") return;
  if (event.ports && event.ports[0]) event.ports[0].postMessage({ type: "vkt-room-notice-supported" });
});

self.addEventListener("push", function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    // JSON でないペイロードは想定していないが、パース失敗時も通知自体は出す
    // （内容不明の通知を出さずに黙って捨てると「届いたはずが来ない」と誤解されるため）。
    data = {};
  }
  if (data && data.kind === "room") {
    event.waitUntil(showRoomNotice(data.ref));
    return;
  }
  // タグが room- で始まる通知は、受け取った題・本文を使わず、固定の文にする。
  // 相談ルームの内容は、本体へ問い合わせて返ったものだけを表示する。
  if (data && typeof data.tag === "string" && data.tag.indexOf("room-") === 0) {
    event.waitUntil(showRoomNotice(null));
    return;
  }
  var title = (data && data.title) || "VK Terminals";
  var body = (data && data.body) || "";
  var tag = (data && data.tag) || "vk-terminals";
  event.waitUntil(show(title, body, tag, null));
});

// 相談ルームの移動先を受け取れるのは、スマホ画面（/ と /index.html）だけ。
function isMobilePage(client) {
  try {
    var url = new URL(client.url);
    return url.origin === self.location.origin && (url.pathname === "/" || url.pathname === "/index.html");
  } catch (e) {
    return false;
  }
}

// 開いているページへ移動先を渡す。返り値は、受理の返事を待つ関数で、返事が無ければ false。
// 渡すのと待つのを分けるのは、裏で止まっているページが、前面に出るまで返事をできないため。待つ時間は、呼んだときから数える。
// 先に届いた返事は、そのまま使う。待つ関数は、返事の口を閉じるため、必ず呼ぶ。
function sendTarget(client, message) {
  var channel = new MessageChannel();
  var reply = new Promise(function (resolve) {
    channel.port1.onmessage = function (event) { resolve(!!event.data && event.data.type === "vkt-open-room-accepted"); };
  });
  client.postMessage(message, [channel.port2]);
  return function () {
    var timer;
    var timeout = new Promise(function (resolve) { timer = setTimeout(function () { resolve(false); }, 500); });
    return Promise.race([reply, timeout]).then(function (accepted) {
      clearTimeout(timer);
      channel.port1.close();
      return accepted;
    });
  };
}

// 通知を押した順番。後から押した通知があれば、前の通知の処理はそこでやめる。
// Service Worker が止まると番号は消えるが、処理の途中の通知がある間は止まらない（waitUntil）。
var lastClick = 0;

function windowClients() { return self.clients.matchAll({ type: "window", includeUncontrolled: true }); }

// URL を開いている途中のもの（openWindow() と navigate()）。room は相談ルームの URL、navigating は開いているページを
// navigate() で開き直している途中。done は、開き終えた画面（開けなければ null）。
var opening = null;

function track(url, going, navigating) {
  var current = { room: url !== "/", navigating: !!navigating };
  var finish = function (page) {
    if (opening === current) opening = null;
    return page;
  };
  current.done = going.then(finish, function () { return finish(null); });
  opening = current;
  return current.done;
}

// 新しい画面を開く。開いている途中なら、もう 1 枚は開かず、開き終えた画面を reuse へ渡す。
function openPage(url, isLatest, reuse) {
  if (!isLatest() || !self.clients.openWindow) return undefined;
  if (opening) {
    return opening.done.then(function (page) {
      if (!isLatest()) return undefined;
      return page ? reuse(page) : openPage(url, isLatest, reuse);
    });
  }
  return track(url, self.clients.openWindow(url));
}

// room が null なら、相談ルームの一覧を開く。isLatest は、後から押した通知が無い間だけ true。
// 通知 1 回の操作で許される focus() / openWindow() は 1 回なので、開いているページがあれば前面へ出し、
// 移動先は focus() の完了を待たずに渡す。待つと、その間に前の会話が既読になる。
function openRoom(room, isLatest) {
  var url = room ? "/?room=" + room.thread + "&seq=" + room.seq : "/?room=list";
  var message = room ? { type: "vkt-open-room", thread: room.thread, seq: room.seq } : { type: "vkt-open-room", list: true };
  var openNew = function () { return openPage(url, isLatest, function (page) { return answer(page, sendTarget(page, message)); }); };
  // 移動先の URL で開き直す。
  var reopen = function (client) {
    if (!client.navigate) return openNew();
    var going = client.navigate(url);
    track(url, going, true);
    return going.catch(openNew);
  };
  // 返事をしないページ（更新前から開いたままのもの、止まっているもの）は、開き直す。
  var answer = function (client, wait) {
    return wait().then(function (accepted) {
      return accepted || !isLatest() ? undefined : reopen(client);
    });
  };
  return windowClients().then(function (clientList) {
    if (!isLatest()) return undefined;
    var pages = clientList.filter(function (client) { return "focus" in client && isMobilePage(client); });
    var client = pages.find(function (page) { return page.focused; })
      || pages.find(function (page) { return page.visibilityState === "visible"; })
      || pages[0];
    if (!client) return openNew();
    // 開き直している途中は、移る前のページに渡しても失われるので、渡さずに、移動先の URL で開き直す。
    var wait = opening && opening.navigating ? null : sendTarget(client, message);
    return client.focus().then(function () {
      if (wait) return answer(client, wait);
      return isLatest() ? reopen(client) : undefined;
    }, function () { // 前面に出せなかったときは、新しく開く。
      if (wait) wait();
      return openNew();
    });
  });
}

// 相談ルーム以外の通知は、開いているページを前面に出し、無ければ新しく開く。
// 先に押した相談ルームの通知の移動先を、ページがまだ開いていなければ、取り消す。
function openPanes(isLatest) {
  return windowClients().then(function (clientList) {
    if (!isLatest()) return undefined;
    var cancel = function (page) { page.postMessage({ type: "vkt-cancel-room" }); };
    clientList.filter(isMobilePage).forEach(cancel);
    var front = clientList.find(function (client) { return "focus" in client; });
    var openTop = function () { return front ? undefined : openPage("/", isLatest, cancel); };
    if (!opening || !opening.room) return front ? front.focus() : openTop();
    // 相談ルームの URL で開いている途中のページには、取り消しが届かないので、開き終えた後に「/」へ開き直す。
    var done = opening.done;
    var focused = front && front.focus().catch(function () {});
    return Promise.all([focused, done.then(function (page) {
      if (!isLatest()) return undefined;
      if (!page) return openTop();
      if (!page.navigate) return undefined;
      var going = page.navigate("/");
      track("/", going, true);
      return going.catch(function () {}); // 開き直せないページは、そのままにする。
    })]);
  });
}

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var data = event.notification.data;
  var room = roomTarget(data && data.room);
  var click = ++lastClick;
  var isLatest = function () { return click === lastClick; };
  event.waitUntil(room || (data && data.roomList === true) ? openRoom(room, isLatest) : openPanes(isLatest));
});
