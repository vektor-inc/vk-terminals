'use strict';
// 相談ルーム（#734）の発言の保存。スレッドごとに 1 ファイル（<データフォルダ>/resident-agents/room-<スレッド ID>.json、本人だけが読める 0600）。
//   - 置き場は、定義の運用記録・起動票・引き継ぎの要点と同じフォルダ。名前が room- で始まるため、定義の記録（<64 桁の鍵>.json）・起動票・要点・預かった文の掃除の対象にならない。
//   - 書き込みは、排他的に作った一時ファイルを rename で置き換える。読み込みは、リンク・特殊ファイル・他人所有・過大なファイルを拒否する。
//   - 壊れた・読めないファイルは一覧から外して報告するだけで、上書き・削除しない（その ID のスレッドへの投稿も受け付けない）。
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./residentAgentFiles');
const { trustedResidentFolder, readSmallPrivateFile } = require('./residentHandoffFiles');
const { normalizeDeliveryText } = require('./paneSend');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const THREAD_ID = new RegExp(`^${UUID}$`);
const THREAD_FILE = new RegExp(`^room-(${UUID})\\.json$`);
// 読み込みの上限。書き込みの上限はそれより小さくし、書けても読めないファイルを作らない。
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_WRITE_BYTES = 3 * 1024 * 1024;
const MAX_MESSAGES = 1000;
const MAX_TITLE_CHARS = 80;
const MAX_NAME_CHARS = 200;
const DELIVERY_STATES = Object.freeze(['unread', 'sending', 'delivered', 'unconfirmed', 'dropped']);
const MENTION_STATUSES = Object.freeze(['queued', 'self', 'not-found', 'ambiguous', 'stopped', 'thread-stopped', 'limit-reached']);

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isTime = value => Number.isFinite(value) && value > 0;
const isName = value => typeof value === 'string' && value.length >= 1 && value.length <= MAX_NAME_CHARS && !/[\x00-\x1f\x7f]/.test(value);

function fail() { throw new Error('invalid room thread'); }

/**
 * 保存されたスレッドを検査して、決まった形へ整える。形が違えば例外（壊れたファイルとして扱う）。
 * @param {*} value JSON を解析した値
 * @param {string} id ファイル名から決めたスレッド ID（中身の id と一致すること）
 */
function validateThread(value, id) {
  if (!value || typeof value !== 'object' || value.version !== 1 || value.id !== id) fail();
  if (typeof value.title !== 'string' || Array.from(value.title).length > MAX_TITLE_CHARS || !isTime(value.createdAt) || !isTime(value.updatedAt)) fail();
  if (typeof value.stopped !== 'boolean' || typeof value.limitReached !== 'boolean' || !isCount(value.rounds)) fail();
  if (value.stopped && !isTime(value.stoppedAt)) fail();
  if (!Array.isArray(value.participants) || !value.participants.every(item => typeof item === 'string' && item && item.length <= MAX_NAME_CHARS)) fail();
  if (!Array.isArray(value.messages) || value.messages.length > MAX_MESSAGES || !Array.isArray(value.deliveries)) fail();
  const messages = value.messages.map((message, index) => {
    if (!message || message.seq !== index + 1 || !isTime(message.at) || typeof message.counted !== 'boolean') fail();
    const author = message.author;
    if (!author || !['resident', 'human'].includes(author.kind) || !isName(author.name) || (author.kind === 'resident' && !(typeof author.id === 'string' && author.id && author.id.length <= MAX_NAME_CHARS))) fail();
    // 保存された本文も、投稿のときと同じ検査（制御文字・不可視文字・大きさ）を通す。ファイルを書き換えられても、使えない文字を含む文は届けない。
    const checked = normalizeDeliveryText(message.text, 4000);
    if (!checked.ok || !Array.isArray(message.mentions)) fail();
    const mentions = message.mentions.map(mention => {
      if (!mention || !isName(mention.name) || !MENTION_STATUSES.includes(mention.status) || !(mention.id === undefined || mention.id === null || (typeof mention.id === 'string' && mention.id))) fail();
      return { name: mention.name, ...(mention.id ? { id: mention.id } : {}), status: mention.status };
    });
    return { seq: message.seq, at: message.at, author: author.kind === 'human' ? { kind: 'human', name: author.name } : { kind: 'resident', id: author.id, name: author.name }, text: checked.text, mentions, counted: message.counted };
  });
  const keys = new Set();
  const deliveries = value.deliveries.map(item => {
    if (!item || typeof item.key !== 'string' || keys.has(item.key) || typeof item.to !== 'string' || !item.to || !['message', 'limit'].includes(item.kind)
      || !DELIVERY_STATES.includes(item.state) || !isTime(item.at) || (item.kind === 'message' && !(Number.isSafeInteger(item.seq) && item.seq >= 1 && item.seq <= messages.length))
      || !(item.reason === undefined || typeof item.reason === 'string') || !(item.doneAt === undefined || isTime(item.doneAt))) fail();
    keys.add(item.key);
    return { key: item.key, to: item.to, kind: item.kind, ...(item.kind === 'message' ? { seq: item.seq } : {}), state: item.state, at: item.at,
      ...(item.reason ? { reason: item.reason.slice(0, 100) } : {}), ...(item.doneAt ? { doneAt: item.doneAt } : {}) };
  });
  return { version: 1, id, title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt, stopped: value.stopped, ...(value.stopped ? { stoppedAt: value.stoppedAt } : {}),
    limitReached: value.limitReached, rounds: value.rounds, participants: [...new Set(value.participants)], messages, deliveries };
}

/**
 * @param {string} dataDirectory アプリのデータフォルダ
 */
function createRoomFiles(dataDirectory) {
  const fileOf = id => {
    if (!THREAD_ID.test(id)) throw new Error('invalid room thread id');
    return path.join(trustedResidentFolder(dataDirectory), `room-${id}.json`);
  };
  return {
    /**
     * 保存されているスレッドをすべて読む。読めない・壊れたものは corrupt に ID を入れる（上書き・削除はしない）。置き場を確かめられなければ例外。
     * @returns {{threads: object[], corrupt: string[]}}
     */
    list() {
      const directory = trustedResidentFolder(dataDirectory);
      const threads = [];
      const corrupt = [];
      for (const name of fs.readdirSync(directory)) {
        const match = THREAD_FILE.exec(name);
        if (!match) continue;
        try { threads.push(validateThread(JSON.parse(readSmallPrivateFile(path.join(directory, name), MAX_READ_BYTES)), match[1])); }
        catch (error) { corrupt.push(match[1]); console.warn('Resident room thread skipped:', name, error.message); }
      }
      return { threads, corrupt };
    },
    /** スレッドを保存する。大きさが上限を超えるときは code: 'too-large' の例外（何も書かない）。 */
    save(thread) {
      const checked = validateThread(thread, thread.id);
      const text = JSON.stringify(checked) + '\n';
      if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_BYTES) throw Object.assign(new Error('room thread too large'), { code: 'too-large' });
      atomicWrite(fileOf(thread.id), text);
    },
    /** 置き場を使えるか（作れて、信頼できるか）。 */
    canUse() { try { trustedResidentFolder(dataDirectory); return true; } catch (_) { return false; } },
  };
}

module.exports = { createRoomFiles, validateThread, THREAD_ID, MAX_MESSAGES, MAX_TITLE_CHARS, MAX_READ_BYTES, MAX_WRITE_BYTES };
