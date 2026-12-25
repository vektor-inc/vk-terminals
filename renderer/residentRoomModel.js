// 相談ルームの表示計算。保存・配達は本体の IPC に任せる。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKResidentRoomModel = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';
  const Delay = typeof module === 'object' && module.exports ? require('../utils/residentRoomDelay') : globalThis.VKResidentRoomDelay;
  const blocked = thread => !!(thread?.stopped || (thread?.limitReached && !thread?.replyCount));
  function roomVisible(supported, definitions, result) {
    return supported && (definitions.length > 0 || ['threads', 'corrupt', 'unavailable'].some(key => result?.[key]?.length > 0));
  }
  // 保存値の無い初回だけ現在件数を基準にし、以後に生まれたスレッドは全件を新着にする。
  function reconcileRead(threads, saved) {
    const first = saved === null;
    const values = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    return Object.fromEntries(threads.map(thread => {
      const count = Number.isSafeInteger(values[thread.id]) && values[thread.id] >= 0 ? values[thread.id] : 0;
      return [thread.id, first ? thread.messageCount : Math.min(count, thread.messageCount)];
    }));
  }
  const unreadCount = (threads, read) => threads.reduce((sum, t) => sum + Math.max(0, t.messageCount - (read[t.id] || 0)), 0);
  function mentionQuery(text, caret) {
    const before = text.slice(0, caret);
    const start = before.lastIndexOf('@');
    if (start < 0 || (start && /[A-Za-z0-9_.+%-]/.test(before[start - 1])) || before.slice(start).includes('\n')) return null;
    return { start, end: caret, query: before.slice(start + 1) };
  }
  const candidates = (agents, query) => agents.filter(a => a.name.toLowerCase().startsWith(query.toLowerCase()));
  function nextCandidate(items, index, direction) {
    for (let step = 1; step <= items.length; step++) {
      const next = (index + direction * step + items.length) % items.length;
      if (!items[next].stopped) return next;
    }
    return -1;
  }
  function splitMentions(text, mentions = []) {
    const names = [...new Set(mentions.map(m => '@' + m.name))].sort((a, b) => b.length - a.length);
    const parts = [];
    let plain = '';
    for (let i = 0; i < text.length;) {
      const name = names.find(n => text.slice(i, i + n.length).toLowerCase() === n.toLowerCase()
        && (!i || !/[A-Za-z0-9_.+%-]/.test(text[i - 1]))
        && !(/[A-Za-z0-9_]$/.test(n) && /[A-Za-z0-9_]/.test(text[i + n.length] || '')));
      if (name) {
        if (plain) parts.push({ text: plain, mention: false });
        plain = '';
        parts.push({ text: text.slice(i, i + name.length), mention: true });
        i += name.length;
      } else plain += text[i++];
    }
    if (plain) parts.push({ text: plain, mention: false });
    return parts;
  }
  function deliveryNotes(message, deliveries = []) {
    const reasons = { stopped: '停止中のため届いていません', 'not-found': '存在しない名前のため届いていません', ambiguous: '同じ名前の常駐が複数あり、宛先を決められないため届いていません', self: '自分自身のため届けません', 'limit-reached': message.author?.kind === 'human' ? '常駐同士の会話が終了し、要返事もないため届いていません' : '常駐同士の会話が終了したため届いていません' };
    const droppedReasons = { 'recipient-stopped': '停止されたため届いていません', 'recipient-removed': '削除されたため届いていません', 'thread-stopped': 'スレッドが止められたため届いていません', 'invalid-text': '本文を届けられない形式のため届いていません' };
    return (message.mentions || []).flatMap(m => {
      const delivery = deliveries.find(d => d.kind === 'message' && d.seq === message.seq && d.to === m.id);
      const reason = delivery?.state === 'unconfirmed' ? '届いたか確認できませんでした'
        : delivery?.state === 'dropped' ? (Object.hasOwn(droppedReasons, delivery.reason) ? droppedReasons[delivery.reason] : '届いていません') : reasons[m.status];
      return reason ? [`@${m.name} は${reason}`] : [];
    });
  }
  function deliveryWaits(message, deliveries, now = Date.now(), previous = new Set()) {
    return deliveries.filter(d => d.kind === 'message' && d.seq === message.seq && d.waitChecked && d.waitReason !== 'stopped'
      && ((d.state === 'unread' && Delay.elapsed(d, now) >= Delay.GRACE) || (d.state === 'sending' && previous.has(d.to))))
      .map(d => ({ ...d, label: Delay.label(d, now), text: Delay.text(d.residentName || message.mentions?.find(m => m.id === d.to)?.name || d.to, d.waitReason),
        automatic: Delay.automatic(d.waitReason), action: message.author.kind === 'human' && Delay.actionable(d.waitReason, Delay.long(d, now)), highlight: Delay.long(d, now) || ['waiting', 'error'].includes(d.waitReason) }));
  }
  // 停止済みのスレッドだけを記録専用にする。上限後も要返事には返信できる。
  const recordOnly = message => (message.mentions || []).some(m => m.status === 'thread-stopped');
  const threadStatus = thread => thread?.stopped ? '停止済み' : thread?.limitReached ? '上限到達' : '';
  // カードからは新規の下書きだけを更新する。手入力と自動挿入を区別する。
  function hasRecipient(text, name, agents = [{ name }]) {
    return splitMentions(text, agents).some(part => part.mention && part.text.toLowerCase() === `@${name}`.toLowerCase());
  }
  function cardDraft(text, name, automatic, agents) {
    const mention = `@${name} `;
    const present = hasRecipient(text, name, agents);
    return { text: !text || text === automatic ? mention : text, add: !!text && text !== automatic && !present };
  }
  function recentThreads(threads, id) {
    return threads.filter(t => t.participants?.some(p => p.id === id))
      .sort((a, b) => Number(b.replyCount > 0) - Number(a.replyCount > 0) || b.updatedAt - a.updatedAt).slice(0, 3);
  }
  return { hasRecipient, cardDraft, recentThreads, waitDeadline: d => Delay.start(d) + Delay.GRACE, deliveryWaits, blocked, roomVisible, reconcileRead, unreadCount, mentionQuery, candidates, nextCandidate, splitMentions, deliveryNotes, recordOnly, threadStatus };
});
