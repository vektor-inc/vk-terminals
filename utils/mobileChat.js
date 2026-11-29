'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { openCanonicalFile, readdirCanonical } = require('./codexSessionFs');
const { resolveClaudeProjectsRoot } = require('./transcriptEvidence');
const ID = /^[a-zA-Z0-9_-]{1,160}$/;
const PROJECT = /^[a-zA-Z0-9_.-]{1,160}$/;
const MAX_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 8 * MAX_BYTES;
const pageCache = new Map();

function parseQuery(params) {
  const termId = params.get('termId');
  const before = params.get('before');
  const after = params.get('after');
  const view = params.get('view');
  if ([...params.keys()].some(key => !['termId', 'before', 'after', 'view'].includes(key)) ||
      !/^[1-9][0-9]{0,8}$/.test(termId || '') ||
      (view !== null && view !== 'card') ||
      (before !== null && (!/^[1-9][0-9]{0,12}$/.test(before) || !Number.isSafeInteger(Number(before)))) ||
      (after !== null && (!/^(0|[1-9][0-9]{0,12})$/.test(after) || !Number.isSafeInteger(Number(after)))) ||
      (after !== null && (before !== null || view !== null))) return null;
  return { termId, before: before === null ? null : Number(before), after: after === null ? null : Number(after), view };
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
      .filter(part => part && (row.type !== 'user' || (!/^<[^>]+>/.test(part) && !part.startsWith('[Request interrupted by user')))).join('\n\n');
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

// Codex は response_item だけを採用し、event_msg の複写を数えない。
function parseCodexLines(lines) {
  const messages = [];
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch (_) { continue; }
    if (row?.type !== 'response_item') continue;
    const item = row.payload;
    if (item?.type === 'message' && ['user', 'assistant'].includes(item.role)) {
      const partType = item.role === 'user' ? 'input_text' : 'output_text';
      const text = (Array.isArray(item.content) ? item.content : [])
        .filter(part => part?.type === partType && typeof part.text === 'string')
        .map(part => part.text.trim()).filter(Boolean).join('\n\n');
      // 起動時に Codex が付ける文脈は利用者の入力ではない。
      if (!text || (item.role === 'user' && /^(# AGENTS\.md instructions|<environment_context>|<permissions instructions>|<developer_instructions>|# Global Codex Instructions)/.test(text))) continue;
      const previous = messages.at(-1);
      if (item.role === 'assistant' && previous?.role === 'assistant') previous.text = [previous.text, text].filter(Boolean).join('\n\n');
      else messages.push({ role: item.role, text, tools: [] });
    } else if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(item?.type)) {
      const name = typeof item.name === 'string' && item.name ? item.name : 'ツール';
      const previous = messages.at(-1);
      if (previous?.role === 'assistant') previous.tools.push(name);
      else messages.push({ role: 'assistant', text: '', tools: [name] });
    }
  }
  return messages;
}

// 許可された sessions 配下だけを深さ制限付きで探し、先頭の session_meta.id で照合する。
async function findCodexSessionFile(sessionId, directories) {
  if (!/^[a-zA-Z0-9-]{1,160}$/.test(sessionId || '')) return null;
  let visited = 0;
  for (const root of directories) {
    const queue = [{ dir: root, depth: 0 }];
    while (queue.length && visited < 5000) {
      const { dir, depth } = queue.shift();
      for (const entry of await readdirCanonical(dir)) {
        if (++visited >= 5000) break;
        const filename = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < 5) queue.push({ dir: filename, depth: depth + 1 });
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const opened = await openCanonicalFile(filename);
        if (!opened) continue;
        try {
          const buffer = Buffer.alloc(Math.min(opened.stat.size, 64 * 1024));
          const { bytesRead } = await opened.fh.read(buffer, 0, buffer.length, 0);
          const first = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0];
          try {
            const meta = JSON.parse(first);
            if (meta.type === 'session_meta' && meta.payload?.id === sessionId) return { filename, root };
          } catch (_) { /* 書きかけ・未知の形式 */ }
        } finally { await opened.fh.close(); }
      }
    }
  }
  return null;
}

function readPage({ session, project, before = null, after = null, view, codexFile = null }, options = {}) {
  if (!codexFile && (!ID.test(session || '') || !PROJECT.test(project || '') || project === '.' || project === '..')) return null;
  const io = options.fs || fs;
  try {
    const root = codexFile ? codexFile.root : io.realpathSync(resolveClaudeProjectsRoot(options));
    const filename = codexFile ? codexFile.filename : path.join(root, project, `${session}.jsonl`);
    if (codexFile && (!filename.startsWith(root + path.sep) || !io.realpathSync(root) || io.realpathSync(root) !== root)) return null;
    if (io.realpathSync(filename) !== filename) return null;
    const fd = io.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = io.fstatSync(fd);
      if (!stat.isFile()) return null;
      if (codexFile) {
        const pathStat = io.lstatSync(filename);
        if (pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) return null;
      }
      if (after !== null && (!Number.isSafeInteger(after) || after < 0 || after > stat.size)) return null;
      const end = before === null ? stat.size : Math.min(before, stat.size);
      const version = `${stat.size}:${stat.mtimeMs}`;
      const cacheKey = `${filename}:${version}:${end}:${after}:${view || ''}`;
      if (after === null && pageCache.has(cacheKey)) return pageCache.get(cacheKey);
      let start = after === null ? Math.max(0, end - (view === 'card' ? 64 * 1024 : MAX_BYTES)) : after;
      let readEnd = after === null ? end : Math.min(end, start + MAX_BYTES);
      let buffer = Buffer.alloc(readEnd - start);
      io.readSync(fd, buffer, 0, buffer.length, start);
      if (after === null) {
        // 1 MiB 超の行は窓を広げる。末尾だけが改行でも行の途中として扱う。
        while (start > 0 && buffer.subarray(0, -1).indexOf(0x0a) < 0 && end - start < MAX_SCAN_BYTES) {
          const next = Math.max(0, start - MAX_BYTES);
          const prefix = Buffer.alloc(start - next);
          io.readSync(fd, prefix, 0, prefix.length, next);
          buffer = Buffer.concat([prefix, buffer]);
          start = next;
        }
      } else if (readEnd < end) {
        // 行の途中では返さず、最大 8 MiB まで次の改行を探す。
        while (buffer.lastIndexOf(0x0a) < 0 && readEnd < end && readEnd - start < MAX_SCAN_BYTES) {
          const next = Math.min(end, readEnd + MAX_BYTES);
          const suffix = Buffer.alloc(next - readEnd);
          io.readSync(fd, suffix, 0, suffix.length, readEnd);
          buffer = Buffer.concat([buffer, suffix]);
          readEnd = next;
        }
      }
      let offset = start;
      if (after === null && start > 0) {
        const first = buffer.indexOf(0x0a);
        if (first < 0) return { messages: [], before: start, end, version, truncated: true, more: false };
        offset = start + first + 1;
        if (offset >= end) return { messages: [], before: start, end, version, truncated: true, more: false };
        buffer = buffer.subarray(first + 1);
      }
      if (after !== null && start > 0) {
        const preceding = Buffer.alloc(1);
        io.readSync(fd, preceding, 0, 1, start - 1);
        if (preceding[0] !== 0x0a) {
          const first = buffer.indexOf(0x0a);
          if (first < 0) return { messages: [], before: null, end: readEnd, version, more: readEnd < end };
          offset = start + first + 1;
          buffer = buffer.subarray(first + 1);
        }
      }
      if (after !== null) {
        const last = buffer.lastIndexOf(0x0a);
        if (last < 0 && readEnd < end && readEnd - start >= MAX_SCAN_BYTES) {
          return { messages: [], before: null, end: readEnd, version, more: true };
        }
        buffer = buffer.subarray(0, last + 1);
      } else if (end === stat.size) {
        const last = buffer.lastIndexOf(0x0a);
        buffer = buffer.subarray(0, last + 1);
      }
      const completeEnd = offset + buffer.length;
      const parser = codexFile ? parseCodexLines : parseLines;
      let messages = parser(buffer.toString('utf8').split('\n').filter(Boolean));
      if (view === 'card') {
        // ツール行の後ろから直近の利用者と AI 本文の組を探す。
        while (start > 0 && end - start < MAX_BYTES &&
          !(messages.some(message => message.role === 'user') && messages.some(message => message.role === 'assistant' && message.text))) {
          const next = Math.max(0, start - 64 * 1024);
          const expanded = Buffer.alloc(end - next);
          io.readSync(fd, expanded, 0, expanded.length, next);
          start = next;
          const first = start > 0 ? expanded.indexOf(0x0a) + 1 : 0;
          const last = expanded.lastIndexOf(0x0a);
          messages = parser(expanded.subarray(first, last + 1).toString('utf8').split('\n').filter(Boolean));
        }
        const ai = messages.findLastIndex(message => message.role === 'assistant' && message.text);
        const user = messages.slice(0, ai < 0 ? messages.length : ai).findLastIndex(message => message.role === 'user');
        messages = [user >= 0 ? messages[user] : null, ai >= 0 ? messages[ai] : null].filter(Boolean);
      }
      const page = { messages, before: after === null && offset > 0 ? offset : null, end: completeEnd, version,
        truncated: after === null && (view === 'card' ? start > 0 : offset > 0) && (view === 'card'
          ? !messages.some(message => message.role === 'assistant' && message.text)
          : !messages.some(message => message.text)),
        more: after !== null && readEnd < end };
      if (after === null) {
        if (pageCache.size >= 32) pageCache.clear();
        pageCache.set(cacheKey, page);
      }
      return page;
    } finally { io.closeSync(fd); }
  } catch (_) { return null; }
}

module.exports = { parseQuery, parseLines, parseCodexLines, findCodexSessionFile, readPage };
