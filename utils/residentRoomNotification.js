'use strict';
// クリックされるまでの自動回収を防ぎ、古い通知で参照が増え続けないようにする。
const activeNotifications = new Set();
const MAX_NOTIFICATIONS = 100;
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
        const release = () => activeNotifications.delete(notice);
        notice.on('click', () => { release(); open(item); });
        notice.on('close', release);
        notice.on('failed', (_event, error) => { release(); warn('Room notification:', error); });
        activeNotifications.add(notice);
        while (activeNotifications.size > MAX_NOTIFICATIONS) {
          const oldest = activeNotifications.values().next().value;
          activeNotifications.delete(oldest);
          try { oldest.close(); } catch (error) { warn('Room notification close:', error.message); }
        }
        try { notice.show(); } catch (error) { release(); throw error; }
      }
    } catch (error) { warn('Room notification:', error.message); }
    try { await push({ title, body: `${body}\nパソコンの相談ルームで返事をしてください`, tag: `room-${item.threadId}-${item.seq}` }); }
    catch (error) { warn('Room push notification:', error.message); }
  }
}
module.exports = { notifyRoomReplies };
