'use strict';
// 引き継ぎで、会話の量・要点・新しい会話の最初の応答を、statusline のファイルと会話の記録から読む（読み取りだけ。認証ファイルは読まない）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const policy = require('./residentHandoffPolicy');
const transcript = require('./residentHandoffTranscript');
const trusted = require('./trustedPath');

const STATUSLINE_MAX_BYTES = 4096;

/**
 * statusline が書いた会話の量のファイルを読む。通常ファイル・本人所有・0600 のものだけ。
 * @param {string|null} file
 * @param {string|null} conversationId 今の会話の ID（ファイルの会話と食い違えば、前の会話の値として使わない）
 * @returns {number|null} 使用率（%）。読めない・まだ無い・別の会話なら null
 */
function readStatuslinePercent(file, conversationId) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  let fd;
  try {
    // 専用フォルダとその親が信頼できる実体であることを確かめ、確かめた実体のパスで開く。
    const directory = path.dirname(file);
    const verified = trusted.trustedFilePath(path.dirname(directory), [path.basename(directory)], path.basename(file));
    if (!verified) return null;
    fd = fs.openSync(verified, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > STATUSLINE_MAX_BYTES || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) return null;
    const buffer = Buffer.alloc(stat.size);
    fs.readSync(fd, buffer, 0, buffer.length, 0);
    const value = JSON.parse(buffer.toString('utf8'));
    if (value.sessionId && conversationId && value.sessionId !== conversationId) return null;
    return Number.isFinite(value.percent) ? value.percent : null;
  } catch (_) { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* 閉じられなければ捨てる */ } }
}

function createHandoffReaders({ firstTurnStepBytes = transcript.FIRST_TURN_STEP_BYTES, firstTurnMaxBytes = transcript.FIRST_TURN_MAX_BYTES, claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  codexSessionsDir = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions') } = {}) {
  // 記録を探す。{ state: 'found'|'missing'|'unreadable', file }。会話 ID が未定・エンジンが未知なら missing。
  const locate = record => (record.engine === 'claude'
    ? transcript.locateClaudeTranscript(claudeConfigDir(), record.conversationId)
    : record.engine === 'codex' ? transcript.locateCodexRollout(codexSessionsDir(), record.conversationId) : { state: 'missing', file: null });
  // 新しい会話の最初のターンを、先頭から読み進めている状態（記録のパスごと）。1 回の周期で読む量を抑え、続きを次の周期で読むために持つ。
  const firstTurnScans = new Map();
  const tail = (record, bytes) => { const { file } = locate(record); return file ? transcript.readTail(file, bytes) : null; };
  return {
    /**
     * 引き継ぎを始めてよいか（唯一の判定）。次の 2 つを満たすときだけ真。
     * (1) いまの会話の記録が、実際の読み取りと同じ条件（openTranscript）で開ける。
     * (2) このアプリの umask が、グループやほかの利用者の書き込みを許す値ではない（新しい日付のフォルダを CLI が作っても、読み取りの検査を通る）。
     * 探しきれなかった（unreadable）ときも偽にするが、始めない構成と決めつけず、呼び出し側が次の周期で見直す。
     */
    canStart(record) {
      if (!trusted.createsPrivateFolders()) return false;
      const { state, file } = locate(record);
      if (state !== 'found') return false;
      const opened = transcript.openTranscript(file);
      if (!opened) return false;
      try { fs.closeSync(opened.fd); } catch (_) { /* 閉じられなければ捨てる */ }
      return true;
    },
    /** 会話の量（%）。Claude Code は statusline の使用率を優先し、無ければ会話の記録から。取れない回は null。 */
    measure(record, contextFile) {
      if (record.engine === 'claude') {
        const statusPercent = readStatuslinePercent(contextFile, record.conversationId);
        if (statusPercent !== null) return policy.claudePercent({ statusPercent });
        const text = tail(record, 512 * 1024);
        return text === null ? null : policy.claudePercent({ transcriptTokens: transcript.claudeLastTokens(text) });
      }
      const text = tail(record, 512 * 1024);
      const usage = text === null ? null : transcript.codexLastUsage(text);
      return usage ? policy.codexPercent(usage) : null;
    },
    /** 元の会話の記録から、この依頼の要点を取り出す。 */
    readSummary(record, requestId) {
      const text = tail(record, transcript.TAIL_BYTES);
      if (text === null) return { ok: false, reason: 'unreadable' };
      return transcript.extractSummary(transcript.assistantTexts(record.engine, text), requestId);
    },
    /**
     * 新しい会話（record.conversationId）の最初のターンの最終応答の末尾に、この依頼の完了印があるか。
     * 記録は候補の会話のものだけを、先頭から行単位で読み進める（1 回の呼び出しで読む量は抑え、続きは次の周期で読む）。
     * @returns {'ack'|'no-ack'|'reading'|'unanswered'|'unreadable'|'limit'} ack: 印がある / no-ack: 最初のターンが終わり、印が無い・完了にエラーがある / reading: 読み途中（記録の終わりまで読めていない。続きを次の周期で読む） /
     *   unanswered: 記録を探し終えて無い・記録の終わりまで読んでも最初のターンが終わっていない・会話 ID が未定（今ある記録に応答は無い） / unreadable: 記録を探しきれない・読めない（一時的かもしれない） / limit: 最初のターンが読み取りの上限まで読んでも終わらない（確かめられない。呼び出し側が明示的に扱う）
     */
    completionSeen(record, requestId) {
      if (!record.conversationId) return 'unanswered';
      const found = locate(record);
      if (found.state === 'unreadable') return 'unreadable'; // 探しきれなかった（列挙の失敗など）。無いとは言えないため、期限内に読み直す。
      if (found.state === 'missing') return 'unanswered'; // 探し終えて無い。新しい会話がまだ記録を書き始めていない。
      const file = found.file;
      let scan = firstTurnScans.get(file);
      if (!scan || scan.engine !== record.engine) {
        if (firstTurnScans.size >= 16) firstTurnScans.delete(firstTurnScans.keys().next().value);
        scan = transcript.createFirstTurnScan(record.engine);
        firstTurnScans.set(file, scan);
      }
      const result = transcript.advanceFirstTurn(file, scan, { stepBytes: firstTurnStepBytes, maxBytes: firstTurnMaxBytes });
      if (result.state === 'unreadable') return 'unreadable';
      if (result.state === 'limit') { firstTurnScans.delete(file); return 'limit'; }
      const seen = transcript.bodyEndsWithMark(result.final, policy.ackMark(requestId));
      if (seen) { firstTurnScans.delete(file); return 'ack'; }
      return result.state === 'done' ? 'no-ack' : (result.atEnd ? 'unanswered' : 'reading');
    },
  };
}

module.exports = { createHandoffReaders, readStatuslinePercent };
