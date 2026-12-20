'use strict';
// 会話の記録（Claude Code の jsonl・Codex の rollout）から、引き継ぎに必要な値だけを読む。
// 記録の本文は信頼できない文字列として扱い、要点の囲みの中身と数値以外は外へ出さない。
const fs = require('node:fs');
const path = require('node:path');
const { isValidConversationId } = require('../renderer/claudeModel');
const trusted = require('./trustedPath');

const TAIL_BYTES = 2 * 1024 * 1024;
// 新しい会話の最初のターンを先頭から読む上限。知識ファイルなどを読み込んで長くなった通常の最初のターンが収まる大きさにする。
const FIRST_TURN_MAX_BYTES = 64 * 1024 * 1024;
// 1 回の周期の確認で読む量。上限までは、続きを次の周期で読む（1 回で重い読み取りをしない）。
const FIRST_TURN_STEP_BYTES = 4 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 24 * 1024;
const BEGIN = id => `<<<VK_HANDOFF_BEGIN ${id}>>>`;
const END = id => `<<<VK_HANDOFF_END ${id}>>>`;

/**
 * 会話の記録を、リンクをたどらずに開く。通常ファイルで、本人の所有で、ほかの利用者が書き込めないものだけ。
 * @returns {{fd: number, stat: fs.Stats}|null} 開けなければ null（開いたときは、呼び出し側が閉じる）
 */
function openTranscript(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) { fs.closeSync(fd); return null; } // 本人の会話の記録だけを読む
    if (trusted.writableByOthers(stat)) { fs.closeSync(fd); return null; } // ほかの利用者が書き込める記録は読まない（所有者と書き込み権限の両方を確かめる）
    return { fd, stat };
  } catch (_) { if (fd !== undefined) try { fs.closeSync(fd); } catch (__) { /* 閉じられなければ捨てる */ } return null; }
}
function readFully(fd, length, offset) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, buffer, read, length - read, offset + read);
    if (!count) break;
    read += count;
  }
  return buffer.subarray(0, read);
}
/**
 * ファイルの末尾（fromStart が真なら先頭）を最大 bytes バイト読む。途中で切れた行は捨てる。
 * @returns {string|null} 読めなければ null
 */
function readRegion(file, bytes, fromStart) {
  const opened = openTranscript(file);
  if (!opened) return null;
  try {
    const { fd, stat } = opened;
    const length = Math.min(stat.size, bytes);
    const offset = fromStart ? 0 : stat.size - length;
    let text = readFully(fd, length, offset).toString('utf8');
    if (stat.size > length) text = fromStart ? text.slice(0, text.lastIndexOf('\n') + 1) : text.slice(text.indexOf('\n') + 1);
    return text;
  } catch (_) { return null; } finally { try { fs.closeSync(opened.fd); } catch (_) { /* 閉じられなければ捨てる */ } }
}
const readTail = (file, bytes = TAIL_BYTES) => readRegion(file, bytes, false);
/** ファイルの先頭を最大 bytes バイト読む（新しい会話の最初のターンを読むため）。 */
const readHead = (file, bytes = TAIL_BYTES) => readRegion(file, bytes, true);

// 記録を探した結果。found: 見つかった / missing: 探し終えて、無かった / unreadable: 探しきれなかった（一時的な読み取りの失敗かもしれない。呼び出し側が期限内に読み直す）。
const FOUND = file => ({ state: 'found', file });
const MISSING = Object.freeze({ state: 'missing', file: null });
const UNREADABLE = Object.freeze({ state: 'unreadable', file: null });
// 存在しない（ENOENT・ENOTDIR）は「無い」。それ以外の失敗（権限・I/O など）は「探せなかった」。
const isAbsent = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
/** 信頼性の検査の結果（trusted / missing / unreadable / untrusted）を、探索の結果へ直す。信頼できる以外のとき（起点）に使う。無ければ記録も無い。信頼できない・調べられなかったときは、探せなかったものとして扱う。 */
const originResult = state => (state === 'missing' ? MISSING : UNREADABLE);
/** フォルダの一覧。{ entries, failed }: 無いフォルダは entries が空で failed が偽、読めなかったフォルダは failed が真。 */
function listDirectory(directory) {
  try { return { entries: fs.readdirSync(directory, { withFileTypes: true }), failed: false }; } catch (error) { return { entries: [], failed: !isAbsent(error) }; }
}

/**
 * Claude Code の会話の記録のパスを探す（<設定フォルダ>/projects/<作業フォルダ名>/<会話 ID>.jsonl）。
 * 設定フォルダから対象までの各フォルダが信頼できないときは探さない（読まない）。見つかったのは確かめた実体のパス。
 * @returns {{state: 'found'|'missing'|'unreadable', file: string|null}}
 */
function locateClaudeTranscript(configDir, conversationId) {
  if (!isValidConversationId(conversationId)) return MISSING;
  const origin = trusted.trustedDirectoryState(configDir, ['projects']);
  if (origin.state !== 'trusted') return originResult(origin.state); // 信頼できないフォルダは探さない。フォルダが無ければ記録も無い。
  const projects = origin.path;
  const listing = listDirectory(projects);
  let failed = listing.failed;
  for (const entry of listing.entries) {
    if (!entry.isDirectory()) continue;
    const folder = trusted.trustedDirectoryState(configDir, ['projects', entry.name]);
    if (folder.state === 'unreadable') failed = true; // 調べられなかった作業フォルダは、探しきれなかったことにする。
    if (folder.state !== 'trusted') continue; // 信頼できない・消えた作業フォルダは、探す対象にしない。
    const file = path.join(folder.path, `${conversationId}.jsonl`);
    try { if (fs.lstatSync(file).isFile()) return FOUND(file); } catch (error) { if (!isAbsent(error)) failed = true; }
  }
  return failed ? UNREADABLE : MISSING;
}

/**
 * Codex の rollout のパスを探す（<sessions>/YYYY/MM/DD/rollout-<日時>-<会話 ID>.jsonl）。新しい日付から探す。
 * sessions から対象までの各フォルダが信頼できないときは読まない。見つかったのは確かめた実体のパス。
 * @returns {{state: 'found'|'missing'|'unreadable', file: string|null}}
 */
function locateCodexRollout(sessionsDir, conversationId) {
  if (!isValidConversationId(conversationId)) return MISSING;
  const origin = trusted.trustedDirectoryState(sessionsDir, []);
  if (origin.state !== 'trusted') return originResult(origin.state);
  const suffix = `-${conversationId}.jsonl`;
  let failed = false;
  // 年・月・日・日の中のどのフォルダも、信頼できると確かめてから一覧を取る。調べられなかったもの（unreadable）は、探しきれなかったことにする（信頼できない・無いものは対象にしない）。
  const list = (segments, test) => {
    const folder = trusted.trustedDirectoryState(sessionsDir, segments);
    if (folder.state === 'unreadable') failed = true;
    if (folder.state !== 'trusted') return { directory: null, names: [] };
    const listing = listDirectory(folder.path);
    if (listing.failed) failed = true;
    return { directory: folder.path, names: listing.entries.filter(entry => test(entry)).map(entry => entry.name).sort().reverse() };
  };
  const isFolder = pattern => entry => entry.isDirectory() && pattern.test(entry.name);
  for (const year of list([], isFolder(/^\d{4}$/)).names) {
    for (const month of list([year], isFolder(/^\d{2}$/)).names) {
      for (const day of list([year, month], isFolder(/^\d{2}$/)).names) {
        const files = list([year, month, day], entry => entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix));
        if (files.names[0]) return FOUND(path.join(files.directory, files.names[0]));
      }
    }
  }
  return failed ? UNREADABLE : MISSING;
}
const claudeTranscriptFile = (configDir, conversationId) => locateClaudeTranscript(configDir, conversationId).file;
const codexRolloutFile = (sessionsDir, conversationId) => locateCodexRollout(sessionsDir, conversationId).file;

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
 * 最初のターンの終わりまでを、行ごとに読み進める状態。必要な値だけを控え、最初のターンが終わった（done）あとの行は読まない。
 * Claude Code: 最初の利用者の発言から、次の利用者の発言の前まで。Codex: 最初の task_started から、同じ turn_id の task_complete まで。
 */
function createFirstTurnScan(engine) {
  return { engine, started: false, done: false, assistants: [], turnId: null, complete: null, invalid: false, offset: 0, carry: Buffer.alloc(0) };
}
const isPromptEntry = entry => entry.type === 'user' && !isToolResultEntry(entry) && entry.isMeta !== true;
function feedFirstTurn(scan, entry) {
  if (scan.done || !entry || typeof entry !== 'object') return;
  if (scan.engine === 'claude') {
    if ((entry.type !== 'assistant' && entry.type !== 'user') || entry.isSidechain === true) return;
    if (isPromptEntry(entry)) { if (scan.started) scan.done = true; else scan.started = true; return; }
    if (!scan.started || entry.type !== 'assistant') return;
    const content = Array.isArray(entry.message?.content) ? entry.message.content : [];
    scan.assistants.push({ id: entry.message?.id, stopReason: entry.message?.stop_reason, toolUse: content.some(block => block?.type === 'tool_use'), texts: textOf(content, 'text') });
    return;
  }
  if (entry.type !== 'event_msg') return;
  const payload = entry.payload;
  if (payload?.type === 'task_started' && !scan.started) {
    scan.started = true;
    // 空でない turn_id が無い開始の記録は、終了の記録と対応づけられない。確定しない側へ倒す。
    if (typeof payload.turn_id === 'string' && payload.turn_id) scan.turnId = payload.turn_id; else { scan.invalid = true; scan.done = true; }
    return;
  }
  if (payload?.type === 'task_complete' && scan.started && scan.turnId && payload.turn_id === scan.turnId) { scan.complete = payload; scan.done = true; }
}
/** 読み進めた範囲の、最初のターンの最終本文。ターンが終わっていない・確定できない記録は null。 */
function firstTurnFinalOf(scan) {
  if (scan.invalid) return null;
  if (scan.engine === 'claude') {
    const last = scan.assistants[scan.assistants.length - 1];
    if (!scan.started || !last || last.stopReason !== 'end_turn') return null;
    const sameMessage = last.id ? scan.assistants.filter(item => item.id === last.id) : [last];
    if (sameMessage.some(item => item.toolUse)) return null;
    const texts = sameMessage.flatMap(item => item.texts);
    return texts.length ? texts.join('\n') : null;
  }
  const complete = scan.complete;
  // 完了の記録にエラーがあるときは、最終応答として扱わない。
  if (!complete || (complete.error !== undefined && complete.error !== null)) return null;
  return typeof complete.last_agent_message === 'string' ? complete.last_agent_message : null;
}
/** 行の区切りで切った文字列を読み進める。書きかけの行は、次の呼び出しへ持ち越す。 */
function feedFirstTurnBytes(scan, bytes) {
  const data = scan.carry.length ? Buffer.concat([scan.carry, bytes]) : bytes;
  let start = 0;
  for (let index = data.indexOf(10, start); index >= 0 && !scan.done; index = data.indexOf(10, start)) {
    const line = data.subarray(start, index).toString('utf8');
    start = index + 1;
    if (!line.startsWith('{')) continue;
    try { feedFirstTurn(scan, JSON.parse(line)); } catch (_) { /* 書きかけの行・壊れた行は読み飛ばす */ }
  }
  scan.carry = scan.done ? Buffer.alloc(0) : Buffer.from(data.subarray(start));
}
/**
 * 記録の先頭から、最初のターンの終わりまで行単位で読み進める（続きは scan に残り、次の呼び出しが続けて読む）。
 * 1 回の呼び出しで読むのは stepBytes まで。最初のターンの終わりで止め、maxBytes まで読んでも終わらなければ 'limit' を返す（黙って失敗にしない）。
 * @returns {{state: 'unreadable'|'limit'|'pending'|'done', final: string|null, atEnd?: boolean}} done: 最初のターンが終わった / pending: ターンが終わっていない（atEnd=true: 記録の終わりまで読んだ＝今ある記録に最初の応答は無い / atEnd=false: 読み途中で、続きを次の周期で読む）
 */
function advanceFirstTurn(file, scan, { stepBytes = FIRST_TURN_STEP_BYTES, maxBytes = FIRST_TURN_MAX_BYTES } = {}) {
  const opened = openTranscript(file);
  if (!opened) return { state: 'unreadable', final: null };
  try {
    const { fd, stat } = opened;
    if (stat.size < scan.offset) Object.assign(scan, createFirstTurnScan(scan.engine)); // 記録が短くなった（作り直された）。最初から読む。
    if (!scan.done) {
      const length = Math.min(stat.size - scan.offset, stepBytes, Math.max(0, maxBytes - scan.offset));
      if (length > 0) {
        const bytes = readFully(fd, length, scan.offset);
        scan.offset += bytes.length;
        feedFirstTurnBytes(scan, bytes);
      }
    }
    if (scan.done) return { state: 'done', final: firstTurnFinalOf(scan) };
    if (scan.offset >= maxBytes) return { state: 'limit', final: null };
    // 記録の終わりまで読んで、ターンの終わり（次の発言）が無い場合も、ここまでの最終本文を返す（Claude Code は最後の assistant の終了を示す値で判定する）。
    const atEnd = scan.offset >= stat.size;
    return { state: 'pending', atEnd, final: atEnd && scan.engine === 'claude' ? firstTurnFinalOf(scan) : null };
  } catch (_) { return { state: 'unreadable', final: null }; } finally { try { fs.closeSync(opened.fd); } catch (_) { /* 閉じられなければ捨てる */ } }
}

/** 新しい会話の最初のターンの最終本文（テキスト全体から）。最初のターンが終わっていない・読み取れないときは null。 */
function firstTurnFinal(engine, text) {
  const scan = createFirstTurnScan(engine);
  feedFirstTurnBytes(scan, Buffer.from(`${String(text || '')}\n`, 'utf8'));
  return firstTurnFinalOf(scan);
}

/**
 * 新しい会話の最初のターンの最終本文の末尾の行が、完了印と完全に一致するか。後続のターン・途中経過・引用・文中の言及では確定しない。
 * 空行を除いた最後の行だけを見る（行の前後の空白は許さない）。
 */
function bodyEndsWithMark(body, mark) {
  if (typeof mark !== 'string' || !mark || typeof body !== 'string') return false;
  const lines = body.replace(/\r/g, '').split('\n').filter(line => line.trim() !== '');
  return lines.length > 0 && lines[lines.length - 1] === mark;
}
function finalAckSeen(engine, text, mark) {
  return bodyEndsWithMark(firstTurnFinal(engine, text), mark);
}

module.exports = {
  TAIL_BYTES, FIRST_TURN_MAX_BYTES, FIRST_TURN_STEP_BYTES, MAX_SUMMARY_BYTES, BEGIN, END,
  openTranscript, readTail, readHead, claudeTranscriptFile, codexRolloutFile, locateClaudeTranscript, locateCodexRollout, assistantTexts, extractSummary, claudeLastTokens, codexLastUsage, firstTurnFinal, finalAckSeen,
  createFirstTurnScan, advanceFirstTurn, bodyEndsWithMark,
};
