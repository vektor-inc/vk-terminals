'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { notifyRoomReplies } = require('../utils/residentRoomNotification');
for (const mode of ['visible', 'disabled', 'notify']) test(`要返事の通知: ${mode} でも通知済みを獲得し、再送しない`, async () => {
  const shown = [], pushed = [], spoken = [], opened = [];
  const item = { threadId: 't', seq: 3, name: 'ハル', title: '相談', text: '質問です' };
  let claimed = false;
  class Notice {
    static isSupported() { return true; }
    constructor(payload) { this.payload = payload; this.handlers = {}; }
    on(event, action) { this.handlers[event] = action; }
    show() { shown.push(this); }
  }
  const deps = { room: { async claimNotifications() { if (claimed) return []; claimed = true; return [item]; } }, Notification: Notice,
    enabled: () => mode !== 'disabled', isVisible: () => mode === 'visible', announce: text => spoken.push(text), open: value => opened.push(value), push: async value => pushed.push(value) };
  await notifyRoomReplies(deps); await notifyRoomReplies(deps);
  assert.deepEqual(spoken, ['ハルがあなたの返事を待っています']);
  assert.equal(shown.length, mode === 'notify' ? 1 : 0); assert.equal(pushed.length, shown.length);
  if (mode === 'notify') {
    assert.equal(shown[0].payload.title, spoken[0]); assert.equal(shown[0].payload.body, '相談\n質問です');
    assert.ok(pushed[0].body.endsWith('パソコンの相談ルームで返事をしてください'));
    shown[0].handlers.click(); assert.deepEqual(opened, [item]);
  }
});
