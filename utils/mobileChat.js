'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveClaudeProjectsRoot } = require('./transcriptEvidence');
const ID = /^[a-zA-Z0-9_-]{1,160}$/;
const PROJECT = /^[a-zA-Z0-9_.-]{1,160}$/;
const MAX_BYTES = 1024 * 1024;

function parseQuery(params) {
  const termId = params.get('termId');
  const before = params.get('before');
  if ([...params.keys()].some(key => !['termId', 'before'].includes(key)) ||
      !/^[1-9][0-9]{0,8}$/.test(termId || '') ||
      (before !== null && (!/^[1-9][0-9]{0,12}$/.test(before) || !Number.isSafeInteger(Number(before))))) return null;
  return { termId, before: before === null ? null : Number(before) };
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
    if (!row || row.isSidechain || row.isMeta || !['user', 'assistant'].includes(row.type)) continue;
    const message = row.message || {};
    const key = row.uuid || message.id;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    if (row.type === 'user' && (row.toolUseResult !== undefined ||
        (Array.isArray(message.content) && message.content.some(part => part?.type === 'tool_result')))) continue;
    if (row.type === 'user' && (message.content === undefined || (typeof message.content === 'string' && /^\s*<command-name>/.test(message.content)))) continue;
    const parts = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(parts)) continue;
    const text = parts.filter(part => part?.type === 'text').map(part => visibleText(part.text))
      .filter(part => part && !/^<(?:command-name|local-command|system-reminder|hook-output|task-notification)[\s>]/.test(part)).join('\n\n');
    const tools = row.type === 'assistant' ? parts.filter(part => part?.type === 'tool_use').map(part => String(part.name || 'ツール')) : [];
    if (text || tools.length) messages.push({ role: row.type, text, tools });
  }
  return messages;
}

function readPage({ session, project, before }, options = {}) {
  if (!ID.test(session || '') || !PROJECT.test(project || '')) return null;
  const io = options.fs || fs;
  const root = resolveClaudeProjectsRoot(options);
  const filename = path.join(root, project, `${session}.jsonl`);
  try {
    // 1 回最大 1 MiB。前ページの開始バイトをカーソルにして古い範囲へ戻る。
    if (io.realpathSync(root) !== root || io.realpathSync(path.dirname(filename)) !== path.dirname(filename) || io.realpathSync(filename) !== filename) return null;
    const stat = io.statSync(filename);
    if (!stat.isFile()) return null;
    const end = before === null ? stat.size : Math.min(before, stat.size);
    const start = Math.max(0, end - MAX_BYTES);
    const fd = io.openSync(filename, 'r');
    let buffer;
    try {
      buffer = Buffer.alloc(end - start);
      io.readSync(fd, buffer, 0, buffer.length, start);
    } finally { io.closeSync(fd); }
    let value = buffer.toString('utf8');
    let offset = start;
    if (start > 0) { const first = value.indexOf('\n'); offset += Buffer.byteLength(value.slice(0, first + 1)); value = value.slice(first + 1); }
    if (end === stat.size && !value.endsWith('\n')) value = value.slice(0, value.lastIndexOf('\n') + 1);
    return { messages: parseLines(value.split('\n').filter(Boolean)), before: offset > 0 ? offset : null };
  } catch (_) { return null; }
}

module.exports = { parseQuery, parseLines, readPage };
