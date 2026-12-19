'use strict';
// 引き継ぎの要点（<鍵>-<依頼 ID>.handoff）と、利用者が引き継ぎ中に預けた文（<鍵>.pending）の保存。
// どちらも本人だけが読める 0600 のファイルで、サイズに上限を設ける。中身はシェルの文字列・CLI の引数・画面の HTML へ生で入れない。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { agentKey, atomicWrite, privateDirectory } = require('./residentAgentFiles');
const { isValidConversationId } = require('../renderer/claudeModel');
const { MAX_SUMMARY_BYTES } = require('./residentHandoffTranscript');

const MAX_PENDING_TEXT_CHARS = 4000;
const MAX_PENDING_ITEMS = 10;
const MAX_PENDING_FILE_BYTES = 64 * 1024;
const FORBIDDEN_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u2028-\u202e\u2066-\u206f\ufeff]/;

function readSmallPrivateFile(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('unsafe resident handoff file');
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < buffer.length) {
      const count = fs.readSync(fd, buffer, read, buffer.length - read, read);
      if (!count) break;
      read += count;
    }
    return buffer.subarray(0, read).toString('utf8');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/**
 * @param {string} dataDirectory アプリのデータフォルダ（resident-agents はこの下）
 */
function createHandoffFiles(dataDirectory) {
  const directory = path.join(dataDirectory, 'resident-agents');
  const summaryFile = (id, requestId) => {
    if (!isValidConversationId(requestId)) throw new Error('invalid handoff request id');
    privateDirectory(directory);
    return path.join(directory, `${agentKey(id)}-${requestId}.handoff`);
  };
  const pendingFile = id => { privateDirectory(directory); return path.join(directory, `${agentKey(id)}.pending`); };
  function readPendingFile(id) {
    let value;
    try { value = JSON.parse(readSmallPrivateFile(pendingFile(id), MAX_PENDING_FILE_BYTES)); } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    if (!value || value.version !== 1 || !Array.isArray(value.items)) throw new Error('invalid pending file');
    return value.items.filter(item => item && isValidConversationId(item.id) && typeof item.text === 'string' && Number.isFinite(item.at)).slice(0, MAX_PENDING_ITEMS)
      .map(item => ({ id: item.id, text: item.text, at: item.at }));
  }
  function writePendingFile(id, items) {
    const file = pendingFile(id);
    if (!items.length) { fs.rmSync(file, { force: true }); return; }
    atomicWrite(file, JSON.stringify({ version: 1, items }));
  }
  return {
    summaryFile,
    /** 要点を保存し、保存したファイルの絶対パスを返す。上限を超える要点・空の要点は保存しない。 */
    saveSummary(id, requestId, text) {
      if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > MAX_SUMMARY_BYTES) throw new Error('invalid handoff summary');
      const file = summaryFile(id, requestId);
      atomicWrite(file, text);
      return file;
    },
    /** 要点を読む。読めない・安全でない・上限超過は例外。 */
    readSummary(id, requestId) { return readSmallPrivateFile(summaryFile(id, requestId), MAX_SUMMARY_BYTES); },
    /** 指定した依頼 ID（keep）のほかの要点を消す。keep が無ければこの定義の要点をすべて消す。 */
    removeSummaries(id, keep = null) {
      const prefix = `${agentKey(id)}-`;
      let names = [];
      try { names = fs.readdirSync(directory); } catch (_) { return; }
      for (const name of names) {
        if (!name.startsWith(prefix) || !name.endsWith('.handoff')) continue;
        if (keep && name === `${prefix}${keep}.handoff`) continue;
        try { fs.rmSync(path.join(directory, name), { force: true }); } catch (error) { console.warn('Resident handoff file could not be removed:', error.message); }
      }
    },
    /** 預かっている文。読めないファイルは例外。 */
    listPending: readPendingFile,
    /** 文を預かる。空・上限超過・制御文字を含む文は { ok: false, reason }。 */
    addPending(id, text, now = Date.now()) {
      if (typeof text !== 'string') return { ok: false, reason: 'invalid' };
      const normalized = text.replace(/\r\n?/g, '\n');
      if (!normalized.trim() || [...normalized].length > MAX_PENDING_TEXT_CHARS || FORBIDDEN_TEXT.test(normalized.replace(/\n/g, ''))) return { ok: false, reason: 'invalid' };
      const items = readPendingFile(id);
      if (items.length >= MAX_PENDING_ITEMS) return { ok: false, reason: 'full' };
      const item = { id: randomUUID(), text: normalized, at: now };
      writePendingFile(id, [...items, item]);
      return { ok: true, item };
    },
    /** 預かった文を取り消す。 */
    removePending(id, itemId) {
      const items = readPendingFile(id);
      writePendingFile(id, items.filter(item => item.id !== itemId));
    },
  };
}

module.exports = { createHandoffFiles, MAX_PENDING_TEXT_CHARS, MAX_PENDING_ITEMS };
