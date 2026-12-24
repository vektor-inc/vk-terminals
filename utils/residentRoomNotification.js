'use strict';
// 通知済みの保存を先に終え、再起動・並行イベントでの二重送信を防ぐ。
async function notifyRoomReplies({ room, Notification, enabled, isVisible, announce, open, push, warn = console.warn }) {
  const notices = await room.claimNotifications();
  for (const item of notices) {
    const title = `${item.name}があなたの返事を待っています`;
    announce(title);
    if (!enabled() || isVisible(item.threadId)) continue;
    const body = `${item.title}\n${Array.from(item.text).slice(0, 120).join('')}`;
    try {
      if (Notification.isSupported()) {
        const notice = new Notification({ title, body });
        notice.on('click', () => open(item));
        notice.on('failed', (_event, error) => warn('Room notification:', error));
        notice.show();
      }
    } catch (error) { warn('Room notification:', error.message); }
    try { await push({ title, body: `${body}\nパソコンの相談ルームで返事をしてください`, tag: `room-${item.threadId}-${item.seq}` }); }
    catch (error) { warn('Room push notification:', error.message); }
  }
}
module.exports = { notifyRoomReplies };
