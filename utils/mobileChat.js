'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveClaudeProjectsRoot } = require('./transcriptEvidence');
const ID = /^[a-zA-Z0-9_-]{1,160}$/;
const PROJECT = /^[a-zA-Z0-9_.-]{1,160}$/;
const MAX_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 8 * MAX_BYTES;
const pageCache = new Map();

function parseQuery(params) {
  const termId = params.get('termId');
  const before = params.get('before');
  const view = params.get('view');
  if ([...params.keys()].some(key => !['termId', 'before', 'view'].includes(key)) ||
      !/^[1-9][0-9]{0,8}$/.test(termId || '') ||
      (view !== null && view !== 'card') ||
      (before !== null && (!/^[1-9][0-9]{0,12}$/.test(before) || !Number.isSafeInteger(Number(before))))) return null;
  return { termId, before: before === null ? null : Number(before), view };
}

function visibleText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

function parseLines(lines) {
  const messages = [];
  const seen = new Set();
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch (_) { continue; }
    if (!row || row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly || row.isApiErrorMessage || !['user', 'assistant'].includes(row.type)) continue;
    const message = row.message || {};
    const key = row.uuid || message.id;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    if (row.type === 'user' && (row.toolUseResult !== undefined ||
        (Array.isArray(message.content) && message.content.some(part => part?.type === 'tool_result')))) continue;
    if (row.type === 'user' && message.content === undefined) continue;
    const parts = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(parts)) continue;
    const text = parts.filter(part => part?.type === 'text').map(part => visibleText(part.text))
      .filter(part => part && !/^<[^>]+>/.test(part) && part !== '[Request interrupted by user]').join('\n\n');
    const tools = row.type === 'assistant' ? parts.filter(part => part?.type === 'tool_use').map(part => String(part.name || 'ツール')) : [];
    if (!text && !tools.length) continue;
    const previous = messages.at(-1);
    if (row.type === 'assistant' && previous?.role === 'assistant') {
      previous.text = [previous.text, text].filter(Boolean).join('\n\n');
      previous.tools.push(...tools);
    } else messages.push({ role: row.type, text, tools });
  }
  return messages;
}

function readPage({ session, project, before, view }, options = {}) {
  if (!ID.test(session || '') || !PROJECT.test(project || '') || project === '.' || project === '..') return null;
  const io = options.fs || fs;
  try {
    const root = io.realpathSync(resolveClaudeProjectsRoot(options));
    const filename = path.join(root, project, `${session}.jsonl`);
    if (io.realpathSync(filename) !== filename) return null;
    const fd = io.openSync(filename, 'r');
    try {
      const stat = io.fstatSync(fd);
      if (!stat.isFile()) return null;
      const end = before === null ? stat.size : Math.min(before, stat.size);
      const cacheKey = `${filename}:${stat.size}:${stat.mtimeMs}:${end}:${view || ''}`;
      if (pageCache.has(cacheKey)) return pageCache.get(cacheKey);
      let start = Math.max(0, end - (view === 'card' ? 64 * 1024 : MAX_BYTES));
      let buffer = Buffer.alloc(end - start);
      io.readSync(fd, buffer, 0, buffer.length, start);
      // 長い行だけの窓では読み取り幅を段階的に広げ、上限を越えた行は飛ばす。
      while (start > 0 && buffer.indexOf(0x0a) < 0 && end - start < MAX_SCAN_BYTES) {
        const next = Math.max(0, start - MAX_BYTES);
        const prefix = Buffer.alloc(start - next);
        io.readSync(fd, prefix, 0, prefix.length, next);
        buffer = Buffer.concat([prefix, buffer]);
        start = next;
      }
      let offset = start;
      if (start > 0) {
        const first = buffer.indexOf(0x0a);
        if (first < 0) return { messages: [], before: start };
        offset += first + 1;
        // 読み飛ばした行の開始位置をカーソルにする。次のページで同じ行を再読しない。
        const scanStart = Math.max(0, start - MAX_SCAN_BYTES);
        const preceding = Buffer.alloc(start - scanStart);
        if (preceding.length) io.readSync(fd, preceding, 0, preceding.length, scanStart);
        const previousBreak = preceding.lastIndexOf(0x0a);
        if (previousBreak >= 0) offset = scanStart + previousBreak + 1;
        else if (scanStart === 0) offset = 0;
        else offset = scanStart;
        buffer = buffer.subarray(first + 1);
      }
      if (end === stat.size && buffer.at(-1) !== 0x0a) {
        const last = buffer.lastIndexOf(0x0a);
        buffer = buffer.subarray(0, last + 1);
      }
      const messages = parseLines(buffer.toString('utf8').split('\n').filter(Boolean));
      const page = { messages: view === 'card' ? messages.slice(-4) : messages, before: offset > 0 ? offset : null };
      if (pageCache.size >= 32) pageCache.clear();
      pageCache.set(cacheKey, page);
      return page;
    } finally { io.closeSync(fd); }
  } catch (_) { return null; }
}

module.exports = { parseQuery, parseLines, readPage };
