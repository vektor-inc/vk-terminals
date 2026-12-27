'use strict';
// 常駐へ送った文のターンが終わったかを、会話の記録から確かめる（#827）。
// 相談ルームの返事の見張り（residentRoomNoReply）は返事の本文を拾う読み取りで、続きがありうる応答も読み終える。
// こちらは CLI を終了してよいかの判断に使うため、完了の行を読めた場合だけ完了にし、ほかはすべて待つ。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const transcript = require('./residentHandoffTranscript');
const { transcriptPromptTexts, isRealUserPromptLine } = require('./transcriptEvidence');

const STEP_BYTES = 256 * 1024; // 1 回の確認で読む量
const LINE_MAX_BYTES = 4 * 1024 * 1024;
// 会話の記録と送った文の照合。貼り付けで変わりうる空白と改行は無視する。
const squish = value => String(value).replace(/\s+/g, '');
const codexText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(block => ['text', 'input_text'].includes(block.type)).map(block => block.text || '').join('\n') : '';

// Claude Code: 送った入力から続く系列に turn_duration が現れ、そのあとに応答や自動の入力が続いていなければ完了。
// 終了の行（end_turn）だけでは、フックによる続きがありうるため、完了にしない。
function feedClaude(scan, entry) {
  if (entry.isSidechain) return;
  const queued = entry.type === 'attachment' && entry.attachment?.type === 'queued_command';
  const input = (entry.type === 'user' && entry.isMeta !== true && isRealUserPromptLine(entry)) || (queued && transcriptPromptTexts(entry).length > 0);
  if (!scan.chain) {
    if (input && transcriptPromptTexts(entry).some(scan.matches) && entry.uuid) scan.chain = new Set([entry.uuid]);
    return;
  }
  if (entry.type === 'system' && entry.subtype === 'compact_boundary') { scan.stuck = true; return; }
  if (input) { if (scan.done) scan.closed = true; else scan.stuck = true; return; } // 次の入力。完了の前なら、中断などで完了を確かめられない。
  if (!entry.uuid || !scan.chain.has(entry.parentUuid)) return;
  scan.chain.add(entry.uuid);
  if (entry.type === 'system' && entry.subtype === 'turn_duration') { scan.done = scan.ended; return; }
  if (entry.type === 'system' && entry.subtype === 'api_error') { scan.ended = false; scan.done = false; return; }
  if (entry.type === 'assistant') { scan.ended = entry.message?.stop_reason === 'end_turn'; scan.done = false; return; }
  // ツールの結果・フックなどの自動の続き。そのあとの終了の行と完了の行を、改めて待つ。
  if (entry.type === 'user' || queued) { scan.ended = false; scan.done = false; }
}

// Codex: 送った入力を受け付けたターン（直前の task_started）の turn_id と、同じ turn_id の task_complete で完了。
function feedCodex(scan, entry) {
  const p = entry.payload;
  if (entry.type === 'event_msg' && p?.type === 'task_started') {
    if (!scan.turnId) scan.current = p.turn_id;
    else if (p.turn_id !== scan.turnId) scan.stuck = true;
  } else if (entry.type === 'event_msg' && (p?.type === 'task_complete' || p?.type === 'turn_aborted')) {
    if (!scan.turnId) scan.current = null;
    else if (p.type === 'turn_aborted') scan.stuck = true;
    else if (p.turn_id === scan.turnId) { if (p.error) scan.stuck = true; else { scan.done = true; scan.closed = true; } }
  } else if (!scan.turnId && scan.current && entry.type === 'response_item' && p?.type === 'message' && p.role === 'user' && scan.matches(codexText(p.content))) {
    // 開始の行が Enter より前のターン（実行中のターンへの差し込み）は、どのターンか分からないため結び付けない。
    scan.turnId = scan.current;
  }
}

/**
 * @param {number} [options.stepBytes] 1 回の確認で読む量
 * @returns {(record: object, text: string, nonce?: string) => ((record?: object) => boolean)|null} Enter を書いたときに呼ぶ。nonce は、送信元が本文の区切りに入れた識別子。
 *   返した関数は、完了を確かめたら true。その linked() は、送った文の入力を記録で見つけていれば true。
 */
function createTurnObserver({ claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  codexDir = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'), stepBytes = STEP_BYTES } = {}) {
  const locate = (engine, id) => engine === 'codex' ? transcript.locateCodexRollout(codexDir(), id) : transcript.locateClaudeTranscript(claudeDir(), id);
  const identityOf = stat => `${stat.dev}:${stat.ino}`;
  // Enter を書いた時点の末尾。それより前の行は、送った文と同じでも読まない。分からなければ null。
  function startOf(engine, id) {
    const found = locate(engine, id);
    if (found.state === 'missing') return { offset: 0, identity: '', skipping: false }; // 新しい会話で、記録がまだ無い。
    const opened = found.file && transcript.openTranscript(found.file);
    if (!opened) return null;
    try {
      const { fd, stat } = opened;
      const last = Buffer.alloc(1);
      const partial = stat.size > 0 && fs.readSync(fd, last, 0, 1, stat.size - 1) === 1 && last[0] !== 10;
      return { offset: stat.size, identity: identityOf(stat), skipping: partial };
    } finally { fs.closeSync(opened.fd); }
  }
  return (record, text, nonce) => {
    const engine = record.engine === 'codex' ? 'codex' : 'claude';
    // 送信元が識別子を渡した文は、その区切りを含む入力と照合する。ほかの文は、全体の一致で照合する。
    const sent = squish(text);
    const matches = input => nonce ? input.includes(`本文 ${nonce}`) : squish(input) === sent;
    // 会話 ID が分からないまま送ると、前の会話の同じ文と区別できないため、識別子がある文だけを先頭から読む。
    const start = record.conversationId ? startOf(engine, record.conversationId) : nonce ? { offset: 0, identity: '', skipping: false } : null;
    if (!start) return null;
    const scan = { matches, chain: null, turnId: null, current: null, ended: false, done: false, closed: false, stuck: false, carry: Buffer.alloc(0), ...start };
    let conversationId = record.conversationId;
    const feed = engine === 'codex' ? feedCodex : feedClaude;
    const completed = (latest = record) => {
      if (scan.stuck) return false;
      conversationId = conversationId || latest.conversationId;
      if (!conversationId) return false;
      const found = locate(engine, conversationId);
      const opened = found.file && transcript.openTranscript(found.file);
      if (!opened) return false;
      try {
        const { fd, stat } = opened;
        // 記録が置き換わった・短くなった場合は、続きを確かめられない。
        if ((scan.identity && scan.identity !== identityOf(stat)) || stat.size < scan.offset) { scan.stuck = true; return false; }
        scan.identity = identityOf(stat);
        const bytes = Buffer.alloc(Math.min(stat.size - scan.offset, stepBytes));
        const count = fs.readSync(fd, bytes, 0, bytes.length, scan.offset);
        scan.offset += count;
        const data = Buffer.concat([scan.carry, bytes.subarray(0, count)]);
        let from = 0;
        for (let end = data.indexOf(10); end >= 0 && !scan.stuck && !scan.closed; end = data.indexOf(10, from)) {
          if (scan.skipping) scan.skipping = false;
          else { try { feed(scan, JSON.parse(data.subarray(from, end).toString('utf8'))); } catch { scan.stuck = true; } }
          from = end + 1;
        }
        scan.carry = Buffer.from(data.subarray(from));
        if (scan.carry.length > LINE_MAX_BYTES) scan.stuck = true;
        if (scan.stuck) return false;
        return scan.done && (scan.closed || (scan.offset >= stat.size && scan.carry.length === 0));
      } finally { fs.closeSync(opened.fd); }
    };
    completed.linked = () => !!(scan.chain || scan.turnId);
    return completed;
  };
}

module.exports = { createTurnObserver, squish };
