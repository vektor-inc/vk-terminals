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

self.addEventListener("push", function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    // JSON でないペイロードは想定していないが、パース失敗時も通知自体は出す
    // （内容不明の通知を出さずに黙って捨てると「届いたはずが来ない」と誤解されるため）。
    data = {};
  }
  var title = (data && data.title) || "VK Terminals";
  var body = (data && data.body) || "";
  var tag = (data && data.tag) || "vk-terminals";
  var room = roomTarget(data && data.room);
  event.waitUntil(
    self.registration.showNotification(title, {
      body: body,
      tag: tag,
      // 同じ tag の通知は上書きする（issue #396: 同じペインの通知が積み重なって
      // 鳴り続けないようにする）。renotify は既定 false のままにし、上書き時に
      // 再度バイブレーション・音を鳴らさない（連続する状態変化での過剰な通知を避ける）。
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      // 相談ルームの通知は、押したときの移動先（スレッドと発言の番号）を持たせる（issue #825）。
      data: room ? { room: room } : null,
    })
  );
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
function askToOpen(client, room) {
  return new Promise(function (resolve) {
    var channel = new MessageChannel();
    var finish = function (accepted) {
      clearTimeout(timer);
      channel.port1.close();
      resolve(accepted);
    };
    var timer = setTimeout(function () { finish(false); }, 500);
    channel.port1.onmessage = function (event) { finish(!!event.data && event.data.type === "vkt-open-room-accepted"); };
    client.postMessage({ type: "vkt-open-room", thread: room.thread, seq: room.seq }, [channel.port2]);
  });
}

function openRoom(room) {
  var url = "/?room=" + room.thread + "&seq=" + room.seq;
  var openNew = function () { return self.clients.openWindow ? self.clients.openWindow(url) : undefined; };
  return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (clientList) {
    var pages = clientList.filter(function (client) { return "focus" in client && isMobilePage(client); });
    var client = pages.find(function (page) { return page.focused; })
      || pages.find(function (page) { return page.visibilityState === "visible"; })
      || pages[0];
    if (!client) return openNew();
    return askToOpen(client, room).then(function (accepted) {
      if (accepted) return client.focus();
      // 受け取る処理の無いページ（更新前から開いたままのもの等）は、移動先の URL で開き直す。
      if (!client.navigate) return openNew();
      return client.navigate(url).then(function (moved) { return moved ? moved.focus() : openNew(); }, openNew);
    });
  });
}

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var room = roomTarget(event.notification.data && event.notification.data.room);
  if (room) {
    event.waitUntil(openRoom(room));
    return;
  }
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(function (clientList) {
        for (var i = 0; i < clientList.length; i++) {
          var client = clientList[i];
          if ("focus" in client) {
            return client.focus();
          }
        }
        if (self.clients.openWindow) return self.clients.openWindow("/");
        return undefined;
      })
  );
});
