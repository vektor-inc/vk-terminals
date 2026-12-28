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
    const reasons = { stopped: '停止の指示を出したため届いていません', 'not-found': '存在しない名前のため届いていません', ambiguous: '同じ名前の常駐が複数あり、宛先を決められないため届いていません', self: '自分自身のため届けません', 'thread-stopped': 'スレッドを一時停止していたため届いていません', 'limit-reached': message.author?.kind === 'human' ? '常駐同士の会話が終了し、要返事もないため届いていません' : '常駐同士の会話が終了したため届いていません' };
    const droppedReasons = { 'recipient-stopped': '停止の指示を出したため届いていません', 'recipient-removed': '削除されたため届いていません', 'thread-stopped': 'スレッドを一時停止したため届いていません', 'invalid-text': '本文を届けられない形式のため届いていません' };
    return (message.mentions || []).flatMap(m => {
      const delivery = deliveries.find(d => d.kind === 'message' && d.seq === message.seq && d.to === m.id);
      const reason = delivery?.state === 'unconfirmed' ? '届いたか確認できませんでした'
        : delivery?.state === 'dropped' ? (Object.hasOwn(droppedReasons, delivery.reason) ? droppedReasons[delivery.reason] : '届いていません') : reasons[m.status];
      return reason ? [`@${m.name} は${reason}`] : [];
    });
  }
  // checking は、一時停止と再開をまたいで結果を確認中の宛先。届いたかはまだ分からないため、確認中とだけ伝え、自動配達や操作は案内しない。
  function deliveryWaits(message, deliveries, now = Date.now(), previous = new Set(), checking = new Set()) {
    return deliveries.filter(d => d.kind === 'message' && d.seq === message.seq && d.waitChecked && d.waitReason !== 'stopped'
      && ((d.state === 'unread' && Delay.elapsed(d, now) >= Delay.GRACE) || (d.state === 'sending' && previous.has(d.to))))
      .map(d => {
        const unsettled = d.state === 'sending' && checking.has(d.to);
        const waitReason = unsettled ? null : d.waitReason;
        const name = d.residentName || message.mentions?.find(m => m.id === d.to)?.name || d.to;
        return { ...d, waitReason, label: Delay.label(d, now), text: unsettled ? `@${name} への配達結果を確認中です。` : Delay.text(name, waitReason),
          automatic: !unsettled && Delay.automatic(waitReason), action: !unsettled && message.author.kind === 'human' && Delay.actionable(waitReason, Delay.long(d, now)), highlight: Delay.long(d, now) || ['waiting', 'error'].includes(waitReason) };
      });
  }
  // 一時停止は上限到達より優先して示す。
  const threadStatus = thread => thread?.stopped ? '一時停止中' : thread?.limitReached ? '上限到達' : '';
  // 人向けのスレッドの並び順（要返事を優先し、同じ区分では更新の新しい順）。本体の一覧と画面で共有する。
  const compareThreadRows = (a, b) => Number(b.replyCount > 0) - Number(a.replyCount > 0) || b.updatedAt - a.updatedAt;
  // カードからは新規の下書きだけを更新する。手入力と自動挿入を区別する。
  function hasRecipient(text, name, agents = [{ name }]) {
    return splitMentions(text, agents).some(part => part.mention && part.text.toLowerCase() === `@${name}`.toLowerCase());
  }
  function cardDraft(text, name, automatic, agents) {
    const mention = `@${name} `;
    const present = hasRecipient(text, name, agents);
    return { text: !text || text === automatic ? mention : text, add: !!text && text !== automatic && !present };
  }
  const SPACE = /[ \t\u3000]/;
  // 宛先ボタン用。判定は本体の読み取りと同じ splitMentions に揃え、前方一致する別の名前には触れない。
  function toggleMention(text, name, agents, caret = text.length) {
    const target = `@${name}`.toLowerCase();
    const ranges = value => {
      let at = 0;
      return splitMentions(value, agents).map(part => ({ ...part, start: at, end: (at += part.text.length) }));
    };
    const find = value => ranges(value).filter(part => part.mention && part.text.toLowerCase() === target).pop();
    if (find(text)) {
      for (let found = find(text); found; found = find(text)) {
        let { start, end } = found;
        const before = ranges(text).filter(part => part.mention && part.end <= start).pop();
        // 別の名前につながらないよう足した改行は、宛先と一緒に外す。
        if (text[end] === '\n' && SPACE.test(text[start - 1] || '') && SPACE.test(text[end + 1] || '')
          && splitMentions(text.slice(start, end) + text.slice(end + 1), agents)[0].text.toLowerCase() !== target) { start--; end++; }
        // 足した半角空白の側を外し、本文にある全角空白やタブを残す。
        else if (text[start - 1] === ' ' && SPACE.test(text[end] || '')) start--;
        else if (SPACE.test(text[end] || '')) end++;
        else if (text[end] === '\n' && (!start || text[start - 1] === '\n')) end++;
        else if (SPACE.test(text[start - 1] || '')) start--;
        text = text.slice(0, start) + text.slice(end);
        if (caret > start) caret = Math.max(start, caret - (end - start));
        // 外した結果、直前の宛先が空白を含む別の名前につながる場合は改行で区切る。
        if (before && ranges(text).find(part => part.start === before.start)?.text !== before.text) {
          text = text.slice(0, before.end) + '\n' + text.slice(before.end);
          if (caret > before.end) caret++;
        }
      }
      if (!text.trim()) text = '';
      return { text, caret: Math.min(caret, text.length) };
    }
    // 先頭に並ぶ宛先の後ろへ足し、選んだ順に並べる。
    let insertAt = 0;
    for (const part of ranges(text)) {
      if (part.mention && (!text[part.end] || /\s/.test(text[part.end]))) insertAt = part.end;
      else if (part.mention || [...part.text].some(char => !SPACE.test(char))) break;
    }
    const head = text.slice(0, insertAt), tail = text.slice(insertAt);
    const build = separator => {
      // 改行は、続く文が空白で始まっていても必ず入れる。
      const needed = separator === '\n' || !tail || (!SPACE.test(tail[0]) && tail[0] !== '\n');
      const added = insertAt ? ` @${name}${needed ? separator : ''}` : `@${name}${separator}`;
      return { text: head + added + tail, caret: caret >= insertAt ? caret + added.length : caret };
    };
    const next = build(' ');
    // 空白を含む別の名前につながる場合は、改行で区切る。
    return hasRecipient(next.text, name, agents) ? next : build('\n');
  }
  // 空行を段落の境目にする。段落内の改行はそのまま残す。
  const paragraphs = text => String(text).replace(/\r\n?/g, '\n').split(/\n(?:[^\S\n]*\n)+/)
    .map(part => part.replace(/^\n+|\n+$/g, '')).filter(part => part.trim());
  // 直前の発言と同じ人なら名前とアイコンを省く。アプリの記録は連続に含めない。
  function sameSpeaker(previous, message) {
    if (!previous || !message || previous.workPane || message.workPane) return false;
    const kind = message.author.kind;
    if (kind === 'system' || previous.author.kind !== kind) return false;
    if (new Date(previous.at).toDateString() !== new Date(message.at).toDateString()) return false;
    return kind === 'human' || (previous.author.id || previous.author.name) === (message.author.id || message.author.name);
  }
  const AVATAR_TONES = 8;
  function avatar(author) {
    let hash = 0;
    for (const char of String(author.id || author.name || '')) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    return { initial: Array.from(String(author.name || '').trim())[0] || '?', tone: hash % AVATAR_TONES };
  }
  function recentThreads(threads, id) {
    return threads.filter(t => t.participants?.some(p => p.id === id))
      .sort(compareThreadRows).slice(0, 3);
  }
  return { toggleMention, paragraphs, sameSpeaker, avatar, hasRecipient, cardDraft, recentThreads, compareThreadRows, waitDeadline: d => Delay.start(d) + Delay.GRACE, deliveryWaits, blocked, roomVisible, reconcileRead, unreadCount, mentionQuery, candidates, nextCandidate, splitMentions, deliveryNotes, threadStatus };
});
