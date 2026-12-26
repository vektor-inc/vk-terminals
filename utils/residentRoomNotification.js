'use strict';
// クリックされるまでの自動回収を防ぎ、古い通知で参照が増え続けないようにする。
const activeNotifications = new Set();
const noticeThreads = new WeakMap();
const MAX_NOTIFICATIONS = 100;
// 通知済みの保存を先に終え、再起動・並行イベントでの二重送信を防ぐ。
async function notifyRoomNotifications({ room, Notification, enabled, isVisible, announce, open, push, warn = console.warn, delay = false }) {
  const notices = await (delay ? room.claimDelayNotifications() : room.claimNotifications());
  for (const item of notices) {
    if (room.isDeleted?.(item.threadId)) continue;
    // 前の通知の送信を待つ間に一時停止したスレッドは出さない。以下は次の送信まで待ちが無い。
    if (room.isPausedSince?.(item)) {
      if (!delay) await room.releaseNotice(item);
      continue;
    }
    const title = delay ? '相談ルームの発言が5分を超えても届いていません' : `${item.name}があなたの返事を待っています`;
    announce(title);
    if (!enabled() || isVisible(item.threadId)) continue;
    const body = delay ? delayBody(item) : `${item.title}\n${Array.from(item.text).slice(0, 120).join('')}`;
    try {
      if (Notification.isSupported()) {
        const notice = new Notification({ title, body });
        const release = () => activeNotifications.delete(notice);
        notice.on('click', () => { release(); open(item); });
        notice.on('close', release);
        notice.on('failed', (_event, error) => { release(); warn('Room notification:', error); });
        noticeThreads.set(notice, item.threadId);
        activeNotifications.add(notice);
        while (activeNotifications.size > MAX_NOTIFICATIONS) {
          const oldest = activeNotifications.values().next().value;
          activeNotifications.delete(oldest);
          try { oldest.close(); } catch (error) { warn('Room notification close:', error.message); }
        }
        try { notice.show(); } catch (error) { release(); throw error; }
      }
    } catch (error) { warn('Room notification:', error.message); }
    try { await push({ title, body: delay ? body : `${body}\nパソコンの相談ルームで返事をしてください`, tag: `${delay ? 'room-delay' : 'room'}-${item.threadId}-${item.seq}`, room: { thread: item.threadId, seq: item.seq } }); }
    catch (error) { warn('Room push notification:', error.message); }
  }
}
function delayBody(item) {
  const Delay = require('./residentRoomDelay');
  const targets = [...item.targets].sort((a, b) => Number(Delay.actionable(b.reason, true)) - Number(Delay.actionable(a.reason, true)));
  const first = targets[0];
  if (targets.length > 1) return `「${item.title}」で @${first.name} ほか${targets.length - 1}人にまだ届いていません。相談ルームで確認してください。`;
  const descriptions = {
    busy: 'は処理中です。受け取れる状態になると自動で届きます。',
    waiting: 'は入力待ちです。常駐ペインで確認してください。',
    'input-not-empty': 'の入力欄に書きかけの文字があります。常駐ペインで確認してください。',
    handoff: 'は準備中です。受け取れる状態になると自動で届きます。',
    starting: 'は準備中です。受け取れる状態になると自動で届きます。',
    'not-found': 'は準備中です。受け取れる状態になると自動で届きます。',
    error: 'は異常で停止しています。常駐ペインで確認してください。',
    unknown: 'の状態を確認できません。常駐ペインで確認してください。',
  };
  return `「${item.title}」の @${first.name} ${descriptions[Delay.reasonOf(first.reason)] || 'にはまだ届いていません。受け取れる状態になると自動で届きます。'}`;
}
/** 削除したスレッドの、表示中の OS 通知を閉じる。 */
function closeRoomNotifications(threadId, warn = console.warn) {
  for (const notice of activeNotifications) {
    if (noticeThreads.get(notice) !== threadId) continue;
    activeNotifications.delete(notice);
    try { notice.close(); } catch (error) { warn('Room notification close:', error.message); }
  }
}
const notifyRoomReplies = options => notifyRoomNotifications(options);
const notifyRoomDelays = options => notifyRoomNotifications({ ...options, delay: true });
module.exports = { closeRoomNotifications, notifyRoomReplies, notifyRoomDelays, delayBody };
