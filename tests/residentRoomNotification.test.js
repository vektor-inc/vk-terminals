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
    // 返事はスマホ画面からもできるため、パソコンへの案内は付けない。
    assert.equal(pushed[0].body, shown[0].payload.body);
    // スマホ画面が該当の会話へ移るための番号（issue #825）。
    assert.deepEqual(pushed[0].room, { thread: item.threadId, seq: item.seq });
    shown[0].handlers.click(); assert.deepEqual(opened, [item]);
  }
});

test('#785 A5: 通知の参照を上限まで保ち、click・close・failedで解放する', async () => {
  const fs = require('node:fs'), vm = require('node:vm'); const sets = [];
  class TrackedSet extends Set { constructor() { super(); sets.push(this); } }
  const context = { module: { exports: {} }, Set: TrackedSet, console };
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/residentRoomNotification'), 'utf8'), context);
  const shown = [], opened = [], warnings = [];
  class Notice {
    static isSupported() { return true; }
    constructor() { this.handlers = {}; }
    on(event, fn) { this.handlers[event] = fn; }
    show() { shown.push(this); }
    close() { this.handlers.close?.(); }
  }
  let notices = Array.from({ length: 105 }, (_, seq) => ({ threadId: 'a', seq, name: 'ハル', title: '相談', text: '質問' }));
  await context.module.exports.notifyRoomReplies({ room: { async claimNotifications() { return notices; } }, Notification: Notice,
    enabled: () => true, isVisible: () => false, announce() {}, open: item => opened.push(item), push: async () => {}, warn: (...args) => warnings.push(args) });
  const retained = sets[0]; assert.ok(retained, 'モジュール内で参照を保つ'); assert.equal(retained.size, 100);
  assert.equal(retained.has(shown[0]), false); assert.equal(retained.has(shown[104]), true);
  shown[104].handlers.click(); assert.equal(retained.has(shown[104]), false); assert.equal(opened[0].seq, 104);
  shown[103].handlers.close(); assert.equal(retained.has(shown[103]), false);
  shown[102].handlers.failed(null, 'failure'); assert.equal(retained.has(shown[102]), false); assert.equal(warnings.length, 1);
  // 他のテストへ通知を持ち越さない。
  for (const notice of [...retained]) notice.close(); assert.equal(retained.size, 0);
});

test('#817 配達待ちの通知も、一時停止したスレッドの分は出さず、通知済みを戻さない', async () => {
  const { notifyRoomDelays } = require('../utils/residentRoomNotification');
  const spoken = [], released = [];
  const room = { async claimDelayNotifications() { return [{ threadId: 't', seq: 1 }]; }, isPausedSince: () => true, async releaseNotice(item) { released.push(item); } };
  await notifyRoomDelays({ room, announce: text => spoken.push(text), enabled: () => true, isVisible: () => false, push: async () => assert.fail('送らない') });
  assert.deepEqual([spoken, released], [[], []]);
});
