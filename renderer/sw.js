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
// すべて main.js 側（utils/notificationTrigger.js の buildNotificationPayload）が
// 済ませたペイロードをそのまま表示するだけにする（issue の指示どおり、通知には
// ペイン名と種別以外の情報を含めない設計を Service Worker 側でも壊さないため）。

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
    .then(function (response) { return response.ok ? response.json() : null; })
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

// 開いているページへ移動先を渡し、受理の返事を待つ。返事が無ければ false。
// 通知を押した操作が有効なうちに別の手段（openWindow）へ移れるよう、待つ時間は短くする。
function askToOpen(client, message) {
  return new Promise(function (resolve) {
    var channel = new MessageChannel();
    var finish = function (accepted) {
      clearTimeout(timer);
      channel.port1.close();
      resolve(accepted);
    };
    var timer = setTimeout(function () { finish(false); }, 500);
    channel.port1.onmessage = function (event) { finish(!!event.data && event.data.type === "vkt-open-room-accepted"); };
    client.postMessage(message, [channel.port2]);
  });
}

// 通知を押した順番。後から押した通知があれば、前の通知の処理はそこでやめる。
// Service Worker が止まると番号は消えるが、処理の途中の通知がある間は止まらない（waitUntil）。
var lastClick = 0;

function windowClients() { return self.clients.matchAll({ type: "window", includeUncontrolled: true }); }

// 開いている途中の画面。開き終える前に次の通知を押しても、もう 1 枚は開かない。
var opening = null;

// 新しい画面を開く。開いている途中なら、開き終えた画面（開けなければ null）を reuse へ渡す。
function openPage(url, isLatest, reuse) {
  if (!isLatest() || !self.clients.openWindow) return undefined;
  if (opening) {
    return opening.then(function (page) {
      if (!isLatest()) return undefined;
      return page ? reuse(page) : openPage(url, isLatest, reuse);
    });
  }
  var current = opening = self.clients.openWindow(url)
    .catch(function () { return null; })
    .finally(function () { if (opening === current) opening = null; });
  return current;
}

// room が null なら、相談ルームの一覧を開く。isLatest は、後から押した通知が無い間だけ true。
// 通知 1 回の操作で許される focus() / openWindow() は 1 回なので、開いているページがあれば先に前面へ出し、
// 移動先はその後で渡す。
function openRoom(room, isLatest) {
  var url = room ? "/?room=" + room.thread + "&seq=" + room.seq : "/?room=list";
  var message = room ? { type: "vkt-open-room", thread: room.thread, seq: room.seq } : { type: "vkt-open-room", list: true };
  var openNew = function () { return openPage(url, isLatest, hand); };
  var hand = function (client) {
    return askToOpen(client, message).then(function (accepted) {
      if (accepted || !isLatest()) return undefined;
      // 返事をしないページ（更新前から開いたままのもの、止まっているもの）は、移動先の URL で開き直す。
      if (!client.navigate) return openNew();
      return client.navigate(url).catch(openNew);
    });
  };
  return windowClients().then(function (clientList) {
    if (!isLatest()) return undefined;
    var pages = clientList.filter(function (client) { return "focus" in client && isMobilePage(client); });
    var client = pages.find(function (page) { return page.focused; })
      || pages.find(function (page) { return page.visibilityState === "visible"; })
      || pages[0];
    if (!client) return openNew();
    return client.focus().then(function () {
      return isLatest() ? hand(client) : undefined;
    }, openNew); // 前面に出せなかったときは、新しく開く。
  });
}

// 相談ルーム以外の通知は、開いているページを前面に出し、無ければ新しく開く。
// 先に押した相談ルームの通知の移動先を、ページがまだ開いていなければ、取り消す。
function openPanes(isLatest) {
  return windowClients().then(function (clientList) {
    if (!isLatest()) return undefined;
    clientList.filter(isMobilePage).forEach(function (page) { page.postMessage({ type: "vkt-cancel-room" }); });
    for (var i = 0; i < clientList.length; i++) {
      var client = clientList[i];
      if ("focus" in client) {
        return client.focus();
      }
    }
    return openPage("/", isLatest, function (page) { page.postMessage({ type: "vkt-cancel-room" }); });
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
