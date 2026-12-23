'use strict';
// 引き継ぎの要点（<鍵>-<依頼 ID>.handoff）と、利用者が引き継ぎ中に預けた文（<鍵>.pending）の保存。
// どちらも本人だけが読める 0600 のファイルで、サイズに上限を設ける。中身はシェルの文字列・CLI の引数・画面の HTML へ生で入れない。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { agentKey, atomicWrite, privateDirectory } = require('./residentAgentFiles');
const { isValidConversationId } = require('../renderer/claudeModel');
const { MAX_SUMMARY_BYTES } = require('./residentHandoffTranscript');
const { summaryFooter, summaryRequestText } = require('./residentHandoffPolicy');
const { normalizeDeliveryText } = require('./paneSend');
const trusted = require('./trustedPath');

const MAX_PENDING_TEXT_CHARS = 4000;
const MAX_PENDING_ITEMS = 10;
// 預かる文の保存の上限。4,000 文字が 1 文字 4 バイト（UTF-8 の補助平面）でも 10 件が収まる大きさにし、書き込みの前の確認と読み込みの上限を同じ値にする。
// 1 件の最大 = 4,000 × 4 バイト + 項目の枠（id・時刻・状態）≒ 16.2 KB。10 件で約 162 KB なので、192 KiB を上限にする。
const MAX_PENDING_FILE_BYTES = 192 * 1024;
const PENDING_STATES = Object.freeze(['queued', 'sending', 'unknown']);
// 要点のファイルは、要点の本文の上限に、完了印の案内の行を足した大きさまで読む。
const SUMMARY_FILE_EXTRA_BYTES = 2048;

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
const RESIDENT_SEGMENTS = ['resident-agents'];
/**
 * 常駐エージェントの記録の置き場（<データフォルダ>/resident-agents）を、会話の記録と同じ条件（trustedDirectoryState）で確かめ、得られた実体のパスを返す。
 * 無ければ作り、作ったあとで確かめ直す。確かめられなければ例外。要点・預かった文・相談ルーム（#734）の保存が共用する。
 * @param {string} dataDirectory アプリのデータフォルダ
 * @returns {string}
 */
function trustedResidentFolder(dataDirectory) {
  let checked = trusted.trustedDirectoryState(dataDirectory, RESIDENT_SEGMENTS);
  if (checked.state === 'missing') {
    privateDirectory(path.join(dataDirectory, ...RESIDENT_SEGMENTS));
    checked = trusted.trustedDirectoryState(dataDirectory, RESIDENT_SEGMENTS);
  }
  if (checked.state !== 'trusted' || !checked.path) throw new Error('untrusted resident directory');
  privateDirectory(checked.path);
  return checked.path;
}

function createHandoffFiles(dataDirectory) {
  // 保存先は、保存・読み取り・削除・回収・CLI への受け渡しのすべてで、確かめた実体のパスを使う。確かめられなければ例外。
  const trustedFolder = () => trustedResidentFolder(dataDirectory);
  const summaryFile = (id, requestId) => {
    if (!isValidConversationId(requestId)) throw new Error('invalid handoff request id');
    return path.join(trustedFolder(), `${agentKey(id)}-${requestId}.handoff`);
  };
  const pendingFile = id => path.join(trustedFolder(), `${agentKey(id)}.pending`);
  function readPendingFile(id) {
    let value;
    try { value = JSON.parse(readSmallPrivateFile(pendingFile(id), MAX_PENDING_FILE_BYTES)); } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    if (!value || value.version !== 1 || !Array.isArray(value.items)) throw new Error('invalid pending file');
    // 読み込みでも、登録のときと同じ本文の検査を通す（ファイルを書き換えられても、制御文字を含む文は届けない）。
    return value.items.filter(item => item && isValidConversationId(item.id) && typeof item.text === 'string' && Number.isFinite(item.at) && normalizeDeliveryText(item.text, MAX_PENDING_TEXT_CHARS).ok)
      .slice(0, MAX_PENDING_ITEMS)
      .map(item => ({ id: item.id, text: normalizeDeliveryText(item.text, MAX_PENDING_TEXT_CHARS).text, at: item.at, state: PENDING_STATES.includes(item.state) ? item.state : 'queued' }));
  }
  // 書き込みの前に、読み込みと同じ上限を超えないことを確かめる（書けても読めないファイルを作らない）。
  function writePendingFile(id, items) {
    const file = pendingFile(id);
    if (!items.length) { fs.rmSync(file, { force: true }); return; }
    const serialized = JSON.stringify({ version: 1, items });
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PENDING_FILE_BYTES) throw Object.assign(new Error('pending file too large'), { code: 'pending-too-large' });
    atomicWrite(file, serialized);
  }
  return {
    summaryFile,
    // 要約の依頼も要点と同じ保存方式を使い、常駐には読み取りだけを頼む。
    saveRequest(id, requestId) {
      const file = summaryFile(id, requestId) + '.request';
      atomicWrite(file, summaryRequestText(requestId));
      return file;
    },
    /** 引き継ぎの保存先を使えるか（引き継ぎを始める前の判定に使う。確かめられなければ偽）。 */
    canUse() { try { trustedFolder(); return true; } catch (_) { return false; } },
    /** 要点を保存し、保存したファイルの絶対パスを返す。上限を超える要点・空の要点は保存しない。 */
    saveSummary(id, requestId, text) {
      if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > MAX_SUMMARY_BYTES) throw new Error('invalid handoff summary');
      const file = summaryFile(id, requestId);
      // 要点の末尾に、依頼ごとの完了印の案内を付ける。完了印はこのファイルを読まないと分からないため、返答に印があれば、要点を読んだ証拠になる。
      atomicWrite(file, `${text.trim()}\n${summaryFooter(requestId)}\n`);
      return file;
    },
    removeRequest(id, requestId) { fs.rmSync(summaryFile(id, requestId) + '.request', { force: true }); },
    /** 要点を読む。読めない・安全でない・上限超過は例外。 */
    readSummary(id, requestId) { return readSmallPrivateFile(summaryFile(id, requestId), MAX_SUMMARY_BYTES + SUMMARY_FILE_EXTRA_BYTES); },
    /** 指定した依頼 ID（keep。1 つか配列）のほかの要点を消す。keep が無ければこの定義の要点をすべて消す。 */
    removeSummaries(id, keep = null) {
      const prefix = `${agentKey(id)}-`;
      const kept = new Set((Array.isArray(keep) ? keep : [keep]).filter(Boolean).flatMap(value => [`${prefix}${value}.handoff`, `${prefix}${value}.handoff.request`]));
      let directory;
      let names = [];
      try { directory = trustedFolder(); names = fs.readdirSync(directory); } catch (_) { return; }
      for (const name of names) {
        if (!name.startsWith(prefix) || !(/\.handoff(?:\.request)?$/.test(name)) || kept.has(name)) continue;
        try { fs.rmSync(path.join(directory, name), { force: true }); } catch (error) { console.warn('Resident handoff file could not be removed:', error.message); }
      }
    },
    /**
     * 定義が無い常駐の、要点・預かった文のファイルを回収する。状態ファイルの有無に依存せず、名前が自分の形式で、通常ファイル・本人所有のものだけを消す。
     * @param {string[]} definitionIds 今ある定義の ID
     * @returns {number} 消した数
     */
    sweepOrphans(definitionIds) {
      const keys = new Set(definitionIds.map(agentKey));
      let directory;
      let names = [];
      try { directory = trustedFolder(); names = fs.readdirSync(directory); } catch (_) { return 0; }
      let removed = 0;
      for (const name of names) {
        const match = /^([a-f0-9]{64})(?:-[0-9a-f-]+\.handoff(?:\.request)?|\.pending)$/.exec(name);
        if (!match || keys.has(match[1])) continue;
        const file = path.join(directory, name);
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) continue;
          fs.rmSync(file, { force: true });
          removed += 1;
        } catch (error) { console.warn('Resident orphan file could not be removed:', error.message); }
      }
      return removed;
    },
    /** 預かっている文。読めないファイルは例外。 */
    listPending: readPendingFile,
    /** 文を預かる。空・上限超過・制御文字を含む文は { ok: false, reason }。 */
    addPending(id, text, now = Date.now()) {
      const checked = normalizeDeliveryText(text, MAX_PENDING_TEXT_CHARS);
      if (!checked.ok) return { ok: false, reason: 'invalid' };
      const items = readPendingFile(id);
      if (items.length >= MAX_PENDING_ITEMS) return { ok: false, reason: 'full' };
      const item = { id: randomUUID(), text: checked.text, at: now, state: 'queued' };
      try { writePendingFile(id, [...items, item]); } catch (error) {
        if (error.code === 'pending-too-large') return { ok: false, reason: 'full' };
        throw error;
      }
      return { ok: true, item };
    },
    /** 預かった文の送信の状態を書く（'sending' は Enter を書く前、'unknown' は受理を確認できなかったとき）。項目が無ければ false。 */
    setPendingState(id, itemId, state) {
      if (!PENDING_STATES.includes(state)) throw new Error('invalid pending state');
      const items = readPendingFile(id);
      if (!items.some(item => item.id === itemId)) return false;
      writePendingFile(id, items.map(item => (item.id === itemId ? { ...item, state } : item)));
      return true;
    },
    /** 預かった文を取り消す。 */
    removePending(id, itemId) {
      const items = readPendingFile(id);
      writePendingFile(id, items.filter(item => item.id !== itemId));
    },
  };
}

module.exports = { createHandoffFiles, trustedResidentFolder, readSmallPrivateFile, MAX_PENDING_TEXT_CHARS, MAX_PENDING_ITEMS, MAX_PENDING_FILE_BYTES };
