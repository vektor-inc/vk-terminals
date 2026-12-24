'use strict';
// 配達の観測票だけを保存する。応答本文やファイルパスは保存しない。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const transcript = require('./residentHandoffTranscript');
const STATES = ['queued', 'watching', 'missing', 'unknown', 'dismissed', 'resolved'];
function normalize(value) {
  if (value === undefined) return undefined;
  if (!value || !/^[a-f0-9]{12}$/.test(value.nonce) || !['claude', 'codex'].includes(value.engine)
    || !(value.conversationId === '' || /^[a-f0-9-]{36}$/.test(value.conversationId)) || typeof value.fileIdentity !== 'string' || value.fileIdentity.length > 100 || typeof value.definitionHash !== 'string' || value.definitionHash.length > 200
    || !STATES.includes(value.state) || !Number.isSafeInteger(value.offset) || value.offset < 0
    || !Number.isSafeInteger(value.attempt) || value.attempt < 1 || value.attempt > 99
    || !Number.isFinite(value.requestedAt) || value.requestedAt <= 0) throw new Error('invalid room response observation');
  return { ...(value.hasText === true ? { hasText: true } : {}), ...Object.fromEntries(['fileIdentity', 'nonce', 'engine', 'conversationId', 'definitionHash', 'state', 'offset', 'attempt', 'requestedAt'].map(key => [key, value[key]])) };
}
const visible = item => item.state === 'delivered' && item.noReply && ['missing', 'unknown'].includes(item.noReply.state);
const safeText = text => String(text || '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u206f]/g, '').slice(0, 24000);
const texts = content => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(b => ['text', 'input_text'].includes(b.type)).map(b => b.text || '').join('\n') : '';
function createScan(engine) { return { engine, started: false, final: null, state: 'watching', turnId: null, parent: null }; }
function feed(scan, entry, observation, threadId) {
  if (scan.state !== 'watching' || entry.isSidechain) return;
  const p = entry.payload;
  if (scan.engine === 'codex' && entry.type === 'event_msg' && p?.type === 'task_started') {
    if (scan.started) { scan.state = 'unknown'; return; }
    scan.turnId = p.turn_id;
  }
  const input = scan.engine === 'claude' ? entry.type === 'user' && entry.isMeta !== true && !entry.message?.content?.some?.(b => b.type === 'tool_result')
    : entry.type === 'response_item' && p?.type === 'message' && p.role === 'user';
  if (input) {
    const text = texts(scan.engine === 'claude' ? entry.message?.content : p.content);
    const matches = text.includes(`本文 ${observation.nonce}`) && text.includes(threadId);
    if (scan.started && !matches) { scan.state = 'unknown'; scan.final = null; }
    if (matches) { if (scan.started) return; scan.started = true; scan.parent = entry.uuid; }
    return;
  }
  if (!scan.started) return;
  if (scan.engine === 'claude' && entry.type === 'user' && entry.message?.content?.some?.(b => b.type === 'tool_result')) { scan.parent = entry.uuid; return; }
  if (scan.engine === 'claude') {
    if (entry.type === 'system' && ['compact_boundary', 'api_error'].includes(entry.subtype)) { scan.state = 'unknown'; return; }
    if (entry.type !== 'assistant') {
      if (entry.uuid && entry.parentUuid === scan.parent) scan.parent = entry.uuid;
      return;
    }
    if (scan.parent && entry.parentUuid !== scan.parent) { scan.state = 'unknown'; return; }
    scan.parent = entry.uuid;
    const message = entry.message;
    if (message?.stop_reason === 'end_turn' && !message.content?.some(b => b.type === 'tool_use')) {
      scan.final = safeText(message.content?.filter(b => b.type === 'text').map(b => b.text).join('\n')) || null;
      scan.state = 'missing';
    }
  } else if (entry.type === 'event_msg') {
    if (p?.type === 'turn_aborted') { scan.state = 'unknown'; scan.final = null; }
    if (p?.type === 'task_complete' && p.turn_id === scan.turnId) {
      scan.state = p.error ? 'unknown' : 'missing';
      scan.final = !p.error && typeof p.last_agent_message === 'string' ? safeText(p.last_agent_message) : null;
    }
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
      if (!record.conversationId) return normalize({ nonce, engine: record.engine || 'claude', conversationId: '', definitionHash: record.definitionHash || '', fileIdentity: '', offset: 0, state: 'unknown', attempt, requestedAt: at });
      const opened = open(record);
      if (!opened) return normalize({ nonce, engine: record.engine, conversationId: record.conversationId, definitionHash: record.definitionHash || '', fileIdentity: '', offset: 0, state: 'unknown', attempt, requestedAt: at });
      try { return normalize({ nonce, engine: record.engine, conversationId: record.conversationId, definitionHash: record.definitionHash || '', fileIdentity: `${opened.stat.dev}:${opened.stat.ino}`, offset: opened.stat.size, state: 'watching', attempt, requestedAt: at }); }
      finally { fs.closeSync(opened.fd); }
    },
    read(o, threadId, { fresh = false } = {}) {
      const opened = open(o);
      if (!opened) return { state: 'unknown', text: null };
      try {
        const key = `${o.conversationId}:${o.nonce}`;
        let scan = !fresh && scans.get(key);
        if (!scan) { scan = { ...createScan(o.engine), offset: o.offset, carry: Buffer.alloc(0), inode: opened.stat.ino }; if (!fresh) { if (scans.size >= 128) scans.delete(scans.keys().next().value); scans.set(key, scan); } }
        if (o.fileIdentity !== `${opened.stat.dev}:${opened.stat.ino}` || scan.inode !== opened.stat.ino || opened.stat.size < scan.offset) return { state: 'unknown', text: null };
        if (scan.state !== 'watching') return { state: scan.state, text: scan.state === 'missing' ? scan.final : null };
        // 周期ごとは追記分だけを最大 256 KiB 読む。全文の再読は、展開時と起動後の復元だけ。
        const limit = fresh ? 64 * 1024 * 1024 : 256 * 1024;
        const size = Math.min(opened.stat.size - scan.offset, limit);
        const bytes = Buffer.alloc(size); const count = fs.readSync(opened.fd, bytes, 0, size, scan.offset); scan.offset += count;
        const data = Buffer.concat([scan.carry, bytes.subarray(0, count)]);
        let start = 0;
        for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
          try { feed(scan, JSON.parse(data.subarray(start, end).toString('utf8')), o, threadId); } catch { scan.state = 'unknown'; }
          start = end + 1;
        }
        scan.carry = Buffer.from(data.subarray(start));
        if (scan.carry.length > 4 * 1024 * 1024 || scan.offset - o.offset >= 64 * 1024 * 1024) return { state: 'unknown', text: null };
        return { state: scan.state, text: scan.state === 'missing' && scan.final ? safeText(scan.final) : null };
      } catch { return { state: 'unknown', text: null }; } finally { fs.closeSync(opened.fd); }
    },
  };
}
module.exports = { normalize, visible, createScan, feed, createResponseReader, safeText };
