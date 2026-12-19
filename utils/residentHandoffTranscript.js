'use strict';
// 会話の記録（Claude Code の jsonl・Codex の rollout）から、引き継ぎに必要な値だけを読む。
// 記録の本文は信頼できない文字列として扱い、要点の囲みの中身と数値以外は外へ出さない。
const fs = require('node:fs');
const path = require('node:path');
const { isValidConversationId } = require('../renderer/claudeModel');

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

/** file の実体が、root の実体の下にあるか（途中のリンクで外へ出ていないか）。root 自体のリンクは認める（設定フォルダを別の場所へ置く構成のため）。 */
function resolvesInside(root, file) {
  try {
    const base = fs.realpathSync(root);
    const real = fs.realpathSync(file);
    return real.startsWith(base + path.sep);
  } catch (_) { return false; }
}

/**
 * Claude Code の会話の記録のパスを探す（<設定フォルダ>/projects/<作業フォルダ名>/<会話 ID>.jsonl）。
 * @returns {string|null}
 */
function claudeTranscriptFile(configDir, conversationId) {
  if (!isValidConversationId(conversationId)) return null;
  const projects = path.join(configDir, 'projects');
  try {
    for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(projects, entry.name, `${conversationId}.jsonl`);
      try { if (fs.lstatSync(file).isFile() && resolvesInside(configDir, file)) return file; } catch (_) { /* 次の候補へ */ }
    }
  } catch (_) { /* フォルダが無い */ }
  return null;
}

/**
 * Codex の rollout のパスを探す（<sessions>/YYYY/MM/DD/rollout-<日時>-<会話 ID>.jsonl）。新しい日付から探す。
 * @returns {string|null}
 */
function codexRolloutFile(sessionsDir, conversationId) {
  if (!isValidConversationId(conversationId)) return null;
  const suffix = `-${conversationId}.jsonl`;
  const list = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; } };
  const names = (dir, test) => list(dir).filter(entry => test(entry)).map(entry => entry.name).sort().reverse();
  for (const year of names(sessionsDir, e => e.isDirectory() && /^\d{4}$/.test(e.name))) {
    for (const month of names(path.join(sessionsDir, year), e => e.isDirectory() && /^\d{2}$/.test(e.name))) {
      for (const day of names(path.join(sessionsDir, year, month), e => e.isDirectory() && /^\d{2}$/.test(e.name))) {
        const dir = path.join(sessionsDir, year, month, day);
        const found = names(dir, e => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith(suffix))[0];
        if (found && resolvesInside(sessionsDir, path.join(dir, found))) return path.join(dir, found);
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

/** 返答の文章のどれかに、完了印が含まれるか（新しい会話が要点を読み終えたかの確認に使う。ツール呼び出し・思考だけの記録は文章を持たないため数えない）。 */
function containsAck(engine, text, mark) {
  return typeof mark === 'string' && mark.length > 0 && assistantTexts(engine, text).some(value => value.includes(mark));
}

module.exports = {
  TAIL_BYTES, MAX_SUMMARY_BYTES, BEGIN, END,
  readTail, claudeTranscriptFile, codexRolloutFile, assistantTexts, extractSummary, claudeLastTokens, codexLastUsage, containsAck,
};
