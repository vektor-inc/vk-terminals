'use strict';
// 入力待ちの既存イベントをデスクトップにも流す。プッシュ通知と同じ本文を使う。
const { buildNotificationPayload } = require('./notificationTrigger');
function notifyResidentWaiting(event, { isResident, Notification, warn = console.warn }) {
  if (event.kind !== 'waiting' || !isResident(event.termId) || !Notification?.isSupported()) return;
  try {
    const { title, body } = buildNotificationPayload(event);
    const notice = new Notification({ title, body });
    notice.on('failed', (_event, error) => warn('Resident waiting notification:', error));
    notice.show();
  } catch (error) { warn('Resident waiting notification:', error.message); }
}
module.exports = { notifyResidentWaiting };
