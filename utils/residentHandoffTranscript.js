'use strict';
// 会話の記録（Claude Code の jsonl・Codex の rollout）から、引き継ぎに必要な値だけを読む。
// 記録の本文は信頼できない文字列として扱い、要点の囲みの中身と数値以外は外へ出さない。
const fs = require('node:fs');
const path = require('node:path');
const { isValidConversationId } = require('../renderer/claudeModel');
const trusted = require('./trustedPath');

const TAIL_BYTES = 2 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 24 * 1024;
const BEGIN = id => `<<<VK_HANDOFF_BEGIN ${id}>>>`;
const END = id => `<<<VK_HANDOFF_END ${id}>>>`;

/**
 * ファイルの末尾を最大 bytes バイト読む。シンボリックリンクと通常ファイル以外は読まない。途中から始まる最初の行は捨てる。
 * @param {string} file
 * @param {number} bytes
 * @returns {string|null} 読めなければ null
 */
function readTail(file, bytes = TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return null; // 本人の会話の記録だけを読む
    const length = Math.min(stat.size, bytes);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const count = fs.readSync(fd, buffer, read, length - read, stat.size - length + read);
      if (!count) break;
      read += count;
    }
    let text = buffer.subarray(0, read).toString('utf8');
    if (stat.size > length) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } catch (_) { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* 閉じられなければ捨てる */ } }
}

/**
 * Claude Code の会話の記録のパスを探す（<設定フォルダ>/projects/<作業フォルダ名>/<会話 ID>.jsonl）。
 * 設定フォルダから対象までの各フォルダが信頼できないときは探さない（読まない）。返すのは確かめた実体のパス。
 * @returns {string|null}
 */
function claudeTranscriptFile(configDir, conversationId) {
  if (!isValidConversationId(conversationId)) return null;
  const projects = trusted.trustedDirectory(configDir, ['projects']);
  if (!projects) return null;
  try {
    for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = trusted.trustedFilePath(configDir, ['projects', entry.name], `${conversationId}.jsonl`);
      try { if (file && fs.lstatSync(file).isFile()) return file; } catch (_) { /* 次の候補へ */ }
    }
  } catch (_) { /* フォルダが無い */ }
  return null;
}

/**
 * Codex の rollout のパスを探す（<sessions>/YYYY/MM/DD/rollout-<日時>-<会話 ID>.jsonl）。新しい日付から探す。
 * sessions から対象までの各フォルダが信頼できないときは読まない。返すのは確かめた実体のパス。
 * @returns {string|null}
 */
function codexRolloutFile(sessionsDir, conversationId) {
  if (!isValidConversationId(conversationId)) return null;
  const base = trusted.trustedDirectory(sessionsDir, []);
  if (!base) return null;
  const suffix = `-${conversationId}.jsonl`;
  const list = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; } };
  const names = (dir, test) => list(dir).filter(entry => test(entry)).map(entry => entry.name).sort().reverse();
  for (const year of names(base, e => e.isDirectory() && /^\d{4}$/.test(e.name))) {
    for (const month of names(path.join(base, year), e => e.isDirectory() && /^\d{2}$/.test(e.name))) {
      for (const day of names(path.join(base, year, month), e => e.isDirectory() && /^\d{2}$/.test(e.name))) {
        const dir = trusted.trustedDirectory(sessionsDir, [year, month, day]);
        if (!dir) continue;
        const found = names(dir, e => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith(suffix))[0];
        if (found) return path.join(dir, found);
      }
    }
  }
  return null;
}

function parseLines(text) {
  const entries = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('{')) continue;
    try { entries.push(JSON.parse(line)); } catch (_) { /* 書きかけの行は読み飛ばす */ }
  }
  return entries;
}

/** 返答の文章（assistant の text）だけを古い順に返す。利用者の発言・ツールの結果は含めない。 */
function assistantTexts(engine, text) {
  const texts = [];
  for (const entry of parseLines(text)) {
    if (engine === 'claude') {
      if (entry?.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue;
      for (const block of entry.message.content) if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    } else if (entry?.type === 'response_item' && entry.payload?.type === 'message' && entry.payload.role === 'assistant' && Array.isArray(entry.payload.content)) {
      for (const block of entry.payload.content) if (block?.type === 'output_text' && typeof block.text === 'string') texts.push(block.text);
    }
  }
  return texts;
}

/**
 * 返答の文章から、依頼ごとの識別子で囲まれた要点を取り出す。新しい返答から探し、欠けていれば見つからなかったものとする。
 * @returns {{ok: true, text: string}|{ok: false, reason: 'missing'|'too-large'}}
 */
function extractSummary(texts, requestId, maxBytes = MAX_SUMMARY_BYTES) {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const text = texts[i];
    const start = text.lastIndexOf(BEGIN(requestId));
    if (start < 0) continue;
    const bodyStart = start + BEGIN(requestId).length;
    const end = text.indexOf(END(requestId), bodyStart);
    if (end < 0) continue;
    const body = text.slice(bodyStart, end).trim();
    if (!body) continue;
    if (Buffer.byteLength(body, 'utf8') > maxBytes) return { ok: false, reason: 'too-large' };
    return { ok: true, text: body };
  }
  return { ok: false, reason: 'missing' };
}

/** Claude Code の記録で、最後の返答の使用量（入力 + キャッシュの作成と読み込み）。取れなければ null。 */
function claudeLastTokens(text) {
  const entries = parseLines(text);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const usage = entries[i]?.type === 'assistant' ? entries[i].message?.usage : null;
    if (!usage) continue;
    const total = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce((sum, key) => sum + (Number.isFinite(usage[key]) ? usage[key] : 0), 0);
    return total > 0 ? total : null;
  }
  return null;
}

/** Codex の rollout で、最後の token_count の直近の使用量とモデルの上限。取れなければ null。 */
function codexLastUsage(text) {
  const entries = parseLines(text);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const payload = entries[i]?.type === 'event_msg' ? entries[i].payload : null;
    if (payload?.type !== 'token_count' || !payload.info) continue;
    const lastTokens = payload.info.last_token_usage?.total_tokens;
    const contextWindow = payload.info.model_context_window;
    if (Number.isFinite(lastTokens) && Number.isFinite(contextWindow)) return { lastTokens, contextWindow };
  }
  return null;
}

/** Claude Code の assistant の 1 件が、最終応答の本文として読めるか（ツール呼び出しを伴わない文章だけを持つか）。 */
function claudeFinalText(entry) {
  const content = entry?.message?.content;
  if (entry?.type !== 'assistant' || !Array.isArray(content) || entry.message?.stop_reason === 'tool_use') return null;
  if (content.some(block => block?.type === 'tool_use')) return null;
  const texts = content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text);
  return texts.length ? texts.join('\n') : null;
}

/**
 * 最終応答の文章を古い順に返す（途中経過の文章・ツール呼び出しの前の文章は含めない）。
 *  Claude Code: ツール呼び出しを伴わない assistant の文章で、次の記録が無い、または利用者の発言（ツールの結果ではない）のもの。
 *  Codex: 1 回の依頼の終了（task_complete）の最後の返答、または final_answer の段階の返答。
 */
function finalResponses(engine, text) {
  const entries = parseLines(text);
  const finals = [];
  if (engine === 'claude') {
    const relevant = entries.filter(entry => entry?.type === 'assistant' || entry?.type === 'user');
    relevant.forEach((entry, index) => {
      const body = claudeFinalText(entry);
      if (body === null) return;
      const next = relevant[index + 1];
      const nextContent = next?.message?.content;
      const nextIsToolResult = Array.isArray(nextContent) && nextContent.some(block => block?.type === 'tool_result');
      if (!next || (next.type === 'user' && !nextIsToolResult)) finals.push(body);
    });
    return finals;
  }
  for (const entry of entries) {
    if (entry?.type === 'event_msg' && entry.payload?.type === 'task_complete' && typeof entry.payload.last_agent_message === 'string') finals.push(entry.payload.last_agent_message);
    else if (entry?.type === 'response_item' && entry.payload?.type === 'message' && entry.payload.role === 'assistant' && entry.payload.phase === 'final_answer' && Array.isArray(entry.payload.content)) {
      const body = entry.payload.content.filter(block => block?.type === 'output_text' && typeof block.text === 'string').map(block => block.text).join('\n');
      if (body) finals.push(body);
    }
  }
  return finals;
}

/**
 * 新しい会話の最終応答の末尾の行が、完了印と完全に一致するか。途中経過・引用・文中の言及では確定しない。
 * 空行を除いた最後の行だけを見る（行の前後の空白は許さない）。
 */
function finalAckSeen(engine, text, mark) {
  if (typeof mark !== 'string' || !mark) return false;
  return finalResponses(engine, text).some(body => {
    const lines = body.replace(/\r/g, '').split('\n').filter(line => line.trim() !== '');
    return lines.length > 0 && lines[lines.length - 1] === mark;
  });
}

module.exports = {
  TAIL_BYTES, MAX_SUMMARY_BYTES, BEGIN, END,
  readTail, claudeTranscriptFile, codexRolloutFile, assistantTexts, extractSummary, claudeLastTokens, codexLastUsage, finalResponses, finalAckSeen,
};
