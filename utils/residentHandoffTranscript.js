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
 * ファイルの末尾（fromStart が真なら先頭）を最大 bytes バイト読む。シンボリックリンクと通常ファイル以外は読まない。
 * 本人の所有で、ほかの利用者が書き込めない記録だけを読む。途中で切れた行は捨てる。
 * @returns {string|null} 読めなければ null
 */
function readRegion(file, bytes, fromStart) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return null; // 本人の会話の記録だけを読む
    if (process.platform !== 'win32' && (stat.mode & 0o022)) return null; // ほかの利用者が書き込める記録は読まない（所有者と書き込み権限の両方を確かめる）
    const length = Math.min(stat.size, bytes);
    const offset = fromStart ? 0 : stat.size - length;
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const count = fs.readSync(fd, buffer, read, length - read, offset + read);
      if (!count) break;
      read += count;
    }
    let text = buffer.subarray(0, read).toString('utf8');
    if (stat.size > length) text = fromStart ? text.slice(0, text.lastIndexOf('\n') + 1) : text.slice(text.indexOf('\n') + 1);
    return text;
  } catch (_) { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* 閉じられなければ捨てる */ } }
}
const readTail = (file, bytes = TAIL_BYTES) => readRegion(file, bytes, false);
/** ファイルの先頭を最大 bytes バイト読む（新しい会話の最初のターンを読むため）。 */
const readHead = (file, bytes = TAIL_BYTES) => readRegion(file, bytes, true);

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

const textOf = (content, type) => (Array.isArray(content) ? content.filter(block => block?.type === type && typeof block.text === 'string').map(block => block.text) : []);
const isToolResultEntry = entry => Array.isArray(entry?.message?.content) && entry.message.content.some(block => block?.type === 'tool_result');

/**
 * Claude Code: 最初のターン（最初の利用者の発言から、次の利用者の発言の前まで）の最終本文。
 * ターンの終了を示す値（最後の assistant の stop_reason が end_turn）があり、ツール呼び出しを伴わないときだけ返す。値が無い版・書きかけは null（確定しない側）。
 */
function claudeFirstTurnFinal(entries) {
  const relevant = entries.filter(entry => (entry?.type === 'assistant' || entry?.type === 'user') && entry.isSidechain !== true);
  const isPrompt = entry => entry.type === 'user' && !isToolResultEntry(entry) && entry.isMeta !== true;
  const start = relevant.findIndex(isPrompt);
  if (start < 0) return null;
  let end = relevant.length;
  for (let i = start + 1; i < relevant.length; i += 1) if (isPrompt(relevant[i])) { end = i; break; }
  const assistants = relevant.slice(start + 1, end).filter(entry => entry.type === 'assistant');
  const last = assistants[assistants.length - 1];
  if (!last || last.message?.stop_reason !== 'end_turn') return null;
  const id = last.message?.id;
  const sameMessage = id ? assistants.filter(entry => entry.message?.id === id) : [last];
  if (sameMessage.some(entry => Array.isArray(entry.message?.content) && entry.message.content.some(block => block?.type === 'tool_use'))) return null;
  const texts = sameMessage.flatMap(entry => textOf(entry.message?.content, 'text'));
  return texts.length ? texts.join('\n') : null;
}

/**
 * Codex: 最初のターン（最初の task_started）の終了（同じ turn_id の task_complete）の最後の返答。開始・終了の記録が無い版は null。
 */
function codexFirstTurnFinal(entries) {
  const started = entries.find(entry => entry?.type === 'event_msg' && entry.payload?.type === 'task_started');
  if (!started) return null;
  const turnId = started.payload.turn_id;
  const complete = entries.slice(entries.indexOf(started) + 1).find(entry => entry?.type === 'event_msg' && entry.payload?.type === 'task_complete'
    && (turnId === undefined || entry.payload.turn_id === turnId));
  return complete && typeof complete.payload.last_agent_message === 'string' ? complete.payload.last_agent_message : null;
}

/** 新しい会話の最初のターンの最終本文。最初のターンが終わっていない・読み取れないときは null。 */
function firstTurnFinal(engine, text) {
  const entries = parseLines(text);
  return engine === 'claude' ? claudeFirstTurnFinal(entries) : codexFirstTurnFinal(entries);
}

/**
 * 新しい会話の最初のターンの最終本文の末尾の行が、完了印と完全に一致するか。後続のターン・途中経過・引用・文中の言及では確定しない。
 * 空行を除いた最後の行だけを見る（行の前後の空白は許さない）。
 */
function finalAckSeen(engine, text, mark) {
  if (typeof mark !== 'string' || !mark) return false;
  const body = firstTurnFinal(engine, text);
  if (body === null) return false;
  const lines = body.replace(/\r/g, '').split('\n').filter(line => line.trim() !== '');
  return lines.length > 0 && lines[lines.length - 1] === mark;
}

module.exports = {
  TAIL_BYTES, MAX_SUMMARY_BYTES, BEGIN, END,
  readTail, readHead, claudeTranscriptFile, codexRolloutFile, assistantTexts, extractSummary, claudeLastTokens, codexLastUsage, firstTurnFinal, finalAckSeen,
};
