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

function createHandoffReaders({ claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  codexSessionsDir = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions') } = {}) {
  const transcriptFile = record => (record.engine === 'claude'
    ? transcript.claudeTranscriptFile(claudeConfigDir(), record.conversationId)
    : record.engine === 'codex' ? transcript.codexRolloutFile(codexSessionsDir(), record.conversationId) : null);
  const tail = (record, bytes) => { const file = transcriptFile(record); return file ? transcript.readTail(file, bytes) : null; };
  return {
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
     * 新しい会話（record.conversationId）の返答に、この依頼の完了印があるか。会話 ID が未定・記録が無いときは null。
     * 記録は候補の会話のものだけを読む（元の会話の記録は、会話 ID が違うため読まない）。
     */
    completionSeen(record, requestId) {
      if (!record.conversationId) return null;
      const file = transcriptFile(record);
      const text = file ? transcript.readHead(file, transcript.TAIL_BYTES) : null; // 最初のターンは記録の先頭から読む
      return text === null ? null : transcript.finalAckSeen(record.engine, text, policy.ackMark(requestId));
    },
  };
}

module.exports = { createHandoffReaders, readStatuslinePercent };
