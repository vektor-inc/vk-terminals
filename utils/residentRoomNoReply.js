'use strict';
// 配達の観測票だけを保存する。応答本文やファイルパスは保存しない。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const transcript = require('./residentHandoffTranscript');
const { transcriptPromptTexts, isRealUserPromptLine } = require('./transcriptEvidence');
const STATES = ['queued', 'watching', 'missing', 'unknown', 'dismissed', 'resolved'];
function normalize(value) {
  if (value === undefined) return undefined;
  if (value?.previous?.previous) throw new Error('invalid nested response observation');
  if (!value || !/^[a-f0-9]{12}$/.test(value.nonce) || !['claude', 'codex'].includes(value.engine)
    || !(value.conversationId === '' || /^[a-f0-9-]{36}$/.test(value.conversationId)) || typeof value.fileIdentity !== 'string' || value.fileIdentity.length > 100 || typeof value.definitionHash !== 'string' || value.definitionHash.length > 200
    || !STATES.includes(value.state) || !Number.isSafeInteger(value.offset) || value.offset < 0
    || !Number.isSafeInteger(value.attempt) || value.attempt < 1 || value.attempt > 99
    || !Number.isFinite(value.requestedAt) || value.requestedAt <= 0) throw new Error('invalid room response observation');
  return { ...(value.previous ? { previous: normalize(value.previous) } : {}), ...(value.hasText === true ? { hasText: true } : {}), ...Object.fromEntries(['fileIdentity', 'nonce', 'engine', 'conversationId', 'definitionHash', 'state', 'offset', 'attempt', 'requestedAt'].map(key => [key, value[key]])) };
}
const visible = item => ['delivered', 'dropped', 'unconfirmed'].includes(item.state) && item.noReply && ['missing', 'unknown'].includes(item.noReply.state);
const safeText = text => String(text || '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u206f]/g, '').slice(0, 24000);
const texts = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(b => ['text', 'input_text'].includes(b.type)).map(b => b.text || '').join('\n') : '';
function createScan(engine) { return { engine, started: false, final: null, state: 'watching', turnId: null, parent: null, ancestors: new Set(), messageId: null, blocks: [], retrying: false, hasToolUse: false, endTurn: false }; }
function feed(scan, entry, observation, threadId, match) {
  if (scan.state !== 'watching' || entry.isSidechain) return;
  const p = entry.payload;
  if (scan.engine === 'codex' && entry.type === 'event_msg' && p?.type === 'task_started') {
    if (scan.started) { scan.state = 'unknown'; return; }
    scan.turnId = p.turn_id;
  }
  const prompts = scan.engine === 'claude' ? transcriptPromptTexts(entry) : [];
  const input = scan.engine === 'claude' ? (entry.isMeta !== true && isRealUserPromptLine(entry)) || (entry.type === 'attachment' && prompts.length > 0)
    : entry.type === 'response_item' && p?.type === 'message' && p.role === 'user';
  if (input) {
    const text = scan.engine === 'claude' ? prompts.join('\n') : texts(p.content);
    const matches = match ? match(text) : text.includes(`本文 ${observation.nonce}`) && text.includes(threadId);
    if (scan.started) {
      finishScan(scan);
      if (scan.state === 'watching') { scan.state = 'unknown'; scan.final = null; }
      return;
    }
    if (matches) { scan.started = true; scan.parent = entry.uuid; scan.ancestors.add(entry.uuid); }
    return;
  }
  if (!scan.started) return;
  // IDの変更だけでは区切らず、主系列から外れた応答と圧縮だけを境界にする。
  if (scan.engine === 'claude' && scan.endTurn && (
    (entry.type === 'assistant' && (!entry.message?.id ||
      (entry.message.id !== scan.messageId && !scan.ancestors.has(entry.parentUuid))))
    || (entry.type === 'system' && entry.subtype === 'compact_boundary')
    || (entry.type === 'user' && entry.message?.content?.some?.(b => b.type === 'tool_result')
      && entry.parentUuid && !scan.ancestors.has(entry.parentUuid))
  )) { finishScan(scan); return; }
  if (scan.engine === 'claude' && entry.type === 'user' && entry.message?.content?.some?.(b => b.type === 'tool_result')) {
    if (entry.parentUuid && !scan.ancestors.has(entry.parentUuid)) { scan.state = 'unknown'; return; }
    scan.parent = entry.uuid; scan.ancestors.add(entry.uuid); return;
  }
  if (scan.engine === 'claude') {
    if (entry.type === 'system' && entry.subtype === 'api_error') {
      scan.retrying = true; scan.endTurn = false;
    }
    if (entry.type === 'system' && entry.subtype === 'compact_boundary') { scan.state = 'unknown'; return; }
    if (entry.type !== 'assistant') {
      if (entry.isMeta === true || entry.attachment?.type === 'hook_success' || entry.subtype === 'stop_hook_summary') scan.continuationHint = true;
      if (entry.uuid && scan.ancestors.has(entry.parentUuid)) { scan.parent = entry.uuid; scan.ancestors.add(entry.uuid); }
      return;
    }
    if (scan.parent && !scan.ancestors.has(entry.parentUuid) && !(entry.message?.id && entry.message.id === scan.messageId)) { scan.state = 'unknown'; return; }
    const message = entry.message;
    scan.parent = entry.uuid; scan.ancestors.add(entry.uuid);
    if (!message?.id || message.id !== scan.messageId) { scan.blocks = []; scan.hasToolUse = false; scan.endTurn = false; }
    scan.retrying = false; scan.continuationHint = false;
    scan.hasToolUse ||= !!message?.content?.some(b => b.type === 'tool_use');
    scan.messageId = message?.id;
    scan.blocks = [safeText([...scan.blocks.filter(Boolean), ...(message?.content || []).filter(b => b.type === 'text').map(b => b.text)].join('\n'))];
    scan.endTurn ||= message?.stop_reason === 'end_turn';
    if (scan.hasToolUse) scan.endTurn = false;
  } else if (entry.type === 'event_msg') {
    if (p?.type === 'turn_aborted') { scan.state = 'unknown'; scan.final = null; }
    if (p?.type === 'task_complete' && p.turn_id === scan.turnId) {
      scan.state = p.error ? 'unknown' : 'missing';
      scan.final = !p.error && typeof p.last_agent_message === 'string' ? safeText(p.last_agent_message) : null;
    }
  }
}
// 応答の境界、または追記のない末尾で同一応答の全行を確定する。
function finishScan(scan) {
  if (scan.engine === 'claude' && scan.state === 'watching' && scan.endTurn && !scan.hasToolUse) {
    const text = safeText(scan.blocks.join('\n'));
    scan.final = text.trim() ? text : null;
    scan.state = 'missing';
  }
}
function createResponseReader({ claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), codexDir = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions') } = {}) {
  const scans = new Map();
  const locate = o => o.engine === 'claude' ? transcript.locateClaudeTranscript(claudeDir(), o.conversationId) : transcript.locateCodexRollout(codexDir(), o.conversationId);
  function open(o) { const found = locate(o); return found.file ? transcript.openTranscript(found.file) : null; }
  return {
    available(o) {
      const opened = open(o);
      if (!opened) return false;
      try { return o.fileIdentity === `${opened.stat.dev}:${opened.stat.ino}` && opened.stat.size >= o.offset; }
      finally { fs.closeSync(opened.fd); }
    },
    prepare(record, nonce, at, attempt = 1) {
      if (!record) return null;
      if (!record.conversationId) return normalize({ nonce, engine: record.engine || 'claude', conversationId: '', definitionHash: record.definitionHash || '', fileIdentity: '', offset: 0, state: 'watching', attempt, requestedAt: at });
      const opened = open(record);
      if (!opened) return normalize({ nonce, engine: record.engine, conversationId: record.conversationId, definitionHash: record.definitionHash || '', fileIdentity: '', offset: 0, state: 'watching', attempt, requestedAt: at });
      try { return normalize({ nonce, engine: record.engine, conversationId: record.conversationId, definitionHash: record.definitionHash || '', fileIdentity: `${opened.stat.dev}:${opened.stat.ino}`, offset: opened.stat.size, state: 'watching', attempt, requestedAt: at }); }
      finally { fs.closeSync(opened.fd); }
    },
    read(o, threadId, { fresh = false, conversationId = o.conversationId, settled = true, allowProvisional = true, provisionalWaitMs = 0, at = Date.now(), match } = {}) {
      const candidate = { ...o, conversationId };
      const found = locate(candidate);
      if (!found.file) return { state: 'watching', text: null, caughtUp: false };
      const opened = transcript.openTranscript(found.file);
      if (!opened) return { state: 'watching', text: null, caughtUp: false };
      try {
        const key = `${conversationId}:${o.nonce}`;
        let scan = !fresh && scans.get(key);
        if (!scan) { scan = { ...createScan(o.engine), offset: o.offset, carry: Buffer.alloc(0), inode: opened.stat.ino }; if (!fresh) { if (scans.size >= 128) scans.delete(scans.keys().next().value); scans.set(key, scan); } }
        if ((o.fileIdentity && o.fileIdentity !== `${opened.stat.dev}:${opened.stat.ino}`) || scan.inode !== opened.stat.ino || opened.stat.size < scan.offset) return { state: 'unknown', text: null };
        // 末尾での確定だけは仮の区切り。遅い続きも同じ相談の範囲で読み進める。
        if (scan.tailFinished && opened.stat.size > scan.offset) { scan.state = 'watching'; scan.final = null; scan.tailFinished = false; }
        if (scan.state !== 'watching') return { state: scan.state, text: scan.state === 'missing' ? scan.final : null, caughtUp: true, ...(scan.started ? { binding: { conversationId, fileIdentity: `${opened.stat.dev}:${opened.stat.ino}` } } : {}) };
        // 周期ごとは追記分だけを最大 256 KiB 読む。全文の再読は、展開時と起動後の復元だけ。
        const limit = fresh ? 64 * 1024 * 1024 : 256 * 1024;
        const size = Math.min(opened.stat.size - scan.offset, limit);
        const bytes = Buffer.alloc(size); const count = fs.readSync(opened.fd, bytes, 0, size, scan.offset); scan.offset += count;
        if (count > 0 || !settled) scan.lastAppendAt = at;
        const data = Buffer.concat([scan.carry, bytes.subarray(0, count)]);
        let start = 0;
        for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
          try { feed(scan, JSON.parse(data.subarray(start, end).toString('utf8')), o, threadId, match); } catch { scan.state = 'unknown'; }
          start = end + 1;
          if (scan.engine === 'claude' && scan.state !== 'watching') break;
        }
        const claudeScanFinished = scan.engine === 'claude' && scan.state !== 'watching';
        scan.carry = claudeScanFinished ? Buffer.alloc(0) : Buffer.from(data.subarray(start));
        if (!claudeScanFinished && (scan.carry.length > 4 * 1024 * 1024 || scan.offset - o.offset >= 64 * 1024 * 1024)) return { state: 'unknown', text: null };
        // 末尾を読んだ周期には確定せず、次周期の追記と未完行を確認する。
        const caughtUp = claudeScanFinished || (scan.offset >= opened.stat.size && scan.carry.length === 0);
        if (caughtUp && settled && (fresh || (scan.caughtUp && count === 0))
          && ((allowProvisional && at - scan.lastAppendAt >= provisionalWaitMs) || (!scan.continuationHint && scan.blocks.some(text => text.trim())))) {
          finishScan(scan);
          if (!claudeScanFinished && scan.state === 'missing') scan.tailFinished = true;
        }
        // 期限ちょうどに届いた終了候補にも、一度だけ次周期の確認を許す。
        const completionPending = scan.engine === 'claude' && scan.state === 'watching' && caughtUp && scan.endTurn && !scan.completionObserved;
        if (completionPending) scan.completionObserved = true;
        scan.caughtUp = caughtUp;
        return { completionPending, state: scan.state, text: scan.state === 'missing' && scan.final ? safeText(scan.final) : null, caughtUp, retrying: scan.retrying, ...(scan.started ? { binding: { conversationId, fileIdentity: `${opened.stat.dev}:${opened.stat.ino}` } } : {}) };
      // I/O失敗は一時的とし、次回は保存済みの位置から読み直す。本文はログに出さない。
      } catch { scans.delete(`${conversationId}:${o.nonce}`); return { state: 'watching', text: null, caughtUp: false }; } finally { fs.closeSync(opened.fd); }
    },
  };
}
function transition(item, target, { observation, at } = {}) {
  if (observation) item.noReply = { ...observation, attempt: item.noReply?.attempt || 1, ...(item.noReply?.previous ? { previous: item.noReply.previous } : {}) };
  const o = item.noReply;
  if (target === 'retry') {
    const previous = { ...o }; delete previous.previous;
    item.noReply = { ...o, previous, state: 'queued', attempt: o.attempt + 1, requestedAt: at };
    item.state = 'unread'; delete item.doneAt;
    return item;
  }
  if (['watching', 'missing', 'unknown', 'dismissed', 'resolved'].includes(target)) {
    o.state = target;
    if (target === 'resolved') {
      delete o.previous;
      if (item.state === 'unread') { item.state = 'delivered'; item.doneAt = at; }
    }
    return item;
  }
  // 送信結果より先に届いた返事を、未読へ巻き戻して再配達しない。
  if (o?.state === 'resolved' && target === 'unread') target = 'delivered';
  if (o?.attempt === 1 && o.state === 'watching' && target === 'dropped') o.state = 'unknown';
  if (o && !['resolved', 'dismissed'].includes(o.state) && target === 'unconfirmed') o.state = 'unknown';
  if (o && o.attempt > 1 && !['resolved', 'dismissed'].includes(o.state)) {
    if (target === 'unread') o.state = 'queued';
    if (target === 'dropped') {
      if (o.previous) item.noReply = o.previous;
      else o.state = 'unknown';
    }
  }
  item.state = target;
  return item;
}
module.exports = { transition, normalize, visible, createScan, feed, finishScan, createResponseReader, safeText };
