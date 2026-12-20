'use strict';
// 相談ルーム（#734）の発言の保存。スレッドごとに 1 ファイル（<データフォルダ>/resident-agents/room-<スレッド ID>.json、本人だけが読める 0600）と、
// 一覧と未読の索引（room-index.json）、相談ルームの所有権のロックファイル（room-owner.lock）。
//   - 置き場は、定義の運用記録・起動票・引き継ぎの要点と同じフォルダ。名前が room- で始まるため、定義の記録（<64 桁の鍵>.json）・起動票・要点・預かった文の掃除の対象にならない。
//   - スレッドの書き込みは、排他的に作った一時ファイルを rename で置き換える。読み込みは、リンク・特殊ファイル・他人所有・過大なファイルを拒否する。
//   - 発言と配達の状態の正は、スレッドのファイル。索引は、一覧に出す要約と、宛先ごとの未読の項目だけを持つ写しで、一覧と周期の配達が本文を読まずに済むようにする。
//     スレッドを保存したあとに索引を書く。索引には各ファイルの指紋（大きさ・更新時刻・inode）を入れ、読み直すときに指紋が合わないスレッドだけ本文から作り直す。
//     索引が無い・壊れているときは、すべてのスレッドの本文から作り直す。索引の保存に失敗しても、スレッドの記録は有効（次の保存か、読み直しで直る）。
//   - 読み直すときに確かめるのは、定義の記録などと同じ、ファイルの形式・持ち主・アクセス権。
//   - 壊れた・読めないファイルは一覧から外して報告するだけで、上書き・削除しない（その ID のスレッドへの投稿も受け付けない）。
//   - 所有権: 二重起動（#455）でも、相談ルームの記録を書くのは 1 つの起動だけにする。専用のロックファイルを SQLite の排他トランザクションで握り続ける
//     （待たずに取れる・プロセスが終了すれば OS が自動で放す・子プロセスへ受け継がれない）。取れなかった起動は、相談ルームを使わない。
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./residentAgentFiles');
const { trustedResidentFolder, readSmallPrivateFile } = require('./residentHandoffFiles');
const { normalizeDeliveryText } = require('./paneSend');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const THREAD_ID = new RegExp(`^${UUID}$`);
const THREAD_FILE = new RegExp(`^room-(${UUID})\\.json$`);
const INDEX_NAME = 'room-index.json';
const LOCK_NAME = 'room-owner.lock';
// 読み込みの上限。書き込みの上限はそれより小さくし、書けても読めないファイルを作らない。
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_WRITE_BYTES = 3 * 1024 * 1024;
const MAX_INDEX_READ_BYTES = 16 * 1024 * 1024;
const MAX_INDEX_WRITE_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGES = 1000;
const MAX_TITLE_CHARS = 80;
const MAX_NAME_CHARS = 200;
// 索引に載せる、スレッドごとの未読・配達中の項目の数。超えたら openMore を立て、残りはスレッドを開いたときに見つける。
const MAX_INDEX_OPEN = 50;
// 受け付けた発言の配達と停止が、あとで必ず保存できるよう、投稿の受け付けのときに空けておく領域。
// 項目ごとの最終状態（state の長さの差・reason（最大 100 文字）・doneAt）と、スレッド全体の停止の印の分。
const RESERVE_BASE_BYTES = 1024;
const RESERVE_PER_OPEN_BYTES = 160;
const DELIVERY_STATES = Object.freeze(['unread', 'sending', 'delivered', 'unconfirmed', 'dropped']);
const MENTION_STATUSES = Object.freeze(['queued', 'self', 'not-found', 'ambiguous', 'stopped', 'thread-stopped', 'limit-reached']);

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isTime = value => Number.isFinite(value) && value > 0;
const isName = value => typeof value === 'string' && value.length >= 1 && value.length <= MAX_NAME_CHARS && !/[\x00-\x1f\x7f]/.test(value);

function fail() { throw new Error('invalid room thread'); }

function normalizeDelivery(item, messageCount) {
  if (!item || typeof item.key !== 'string' || !item.key || item.key.length > 400 || typeof item.to !== 'string' || !item.to || item.to.length > MAX_NAME_CHARS || !['message', 'limit'].includes(item.kind)
    || !DELIVERY_STATES.includes(item.state) || !isTime(item.at) || (item.kind === 'message' && !(Number.isSafeInteger(item.seq) && item.seq >= 1 && item.seq <= messageCount))
    || !(item.reason === undefined || typeof item.reason === 'string') || !(item.doneAt === undefined || isTime(item.doneAt))) fail();
  return { key: item.key, to: item.to, kind: item.kind, ...(item.kind === 'message' ? { seq: item.seq } : {}), state: item.state, at: item.at,
    ...(item.reason ? { reason: item.reason.slice(0, 100) } : {}), ...(item.doneAt ? { doneAt: item.doneAt } : {}) };
}

/**
 * 保存されたスレッドを検査して、決まった形へ整える。形が違えば例外（壊れたファイルとして扱う）。
 * @param {*} value JSON を解析した値
 * @param {string} id ファイル名から決めたスレッド ID（中身の id と一致すること）
 */
function validateThread(value, id) {
  if (!value || typeof value !== 'object' || value.version !== 1 || value.id !== id) fail();
  if (typeof value.title !== 'string' || Array.from(value.title).length > MAX_TITLE_CHARS || !isTime(value.createdAt) || !isTime(value.updatedAt)) fail();
  if (typeof value.stopped !== 'boolean' || typeof value.limitReached !== 'boolean' || !isCount(value.countedMessages)) fail();
  if (value.limitReached ? !isCount(value.limitReachedAtRounds) : value.limitReachedAtRounds !== undefined) fail();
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
    const delivery = normalizeDelivery(item, messages.length);
    if (keys.has(delivery.key)) fail();
    keys.add(delivery.key);
    return delivery;
  });
  return { version: 1, id, title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt, stopped: value.stopped, ...(value.stopped ? { stoppedAt: value.stoppedAt } : {}),
    limitReached: value.limitReached, ...(value.limitReached ? { limitReachedAtRounds: value.limitReachedAtRounds } : {}), countedMessages: value.countedMessages,
    participants: [...new Set(value.participants)], messages, deliveries };
}

function nameOf(thread, id) {
  for (const message of thread.messages) {
    if (message.author.id === id) return message.author.name;
    const mention = message.mentions.find(item => item.id === id);
    if (mention) return mention.name;
  }
  return id;
}

/** スレッドの要約と、宛先別の未読・配達中の項目（索引の 1 件分）。本文は含まない。 */
function summarize(thread) {
  const open = thread.deliveries.filter(item => item.state === 'unread' || item.state === 'sending');
  return { id: thread.id, title: thread.title, createdAt: thread.createdAt, updatedAt: thread.updatedAt, messageCount: thread.messages.length, countedMessages: thread.countedMessages,
    limitReached: thread.limitReached, limitReachedAtRounds: thread.limitReached ? thread.limitReachedAtRounds : null, stopped: thread.stopped,
    participants: thread.participants.map(id => ({ id, name: nameOf(thread, id) })),
    open: open.slice(0, MAX_INDEX_OPEN).map(item => ({ key: item.key, to: item.to, kind: item.kind, ...(item.kind === 'message' ? { seq: item.seq } : {}), state: item.state, at: item.at })),
    openMore: open.length > MAX_INDEX_OPEN };
}

function normalizeEntry(value) {
  const bad = () => { throw new Error('invalid room index'); };
  if (!value || typeof value !== 'object' || !THREAD_ID.test(value.id) || typeof value.fingerprint !== 'string' || value.fingerprint.length > 100) bad();
  if (typeof value.title !== 'string' || Array.from(value.title).length > MAX_TITLE_CHARS || !isTime(value.createdAt) || !isTime(value.updatedAt)) bad();
  if (!isCount(value.messageCount) || value.messageCount > MAX_MESSAGES || !isCount(value.countedMessages) || typeof value.limitReached !== 'boolean' || typeof value.stopped !== 'boolean' || typeof value.openMore !== 'boolean') bad();
  if (value.limitReached ? !isCount(value.limitReachedAtRounds) : value.limitReachedAtRounds !== null) bad();
  if (!Array.isArray(value.participants) || value.participants.length > 1000 || !value.participants.every(item => item && typeof item.id === 'string' && item.id && item.id.length <= MAX_NAME_CHARS && isName(item.name))) bad();
  if (!Array.isArray(value.open) || value.open.length > MAX_INDEX_OPEN) bad();
  let open;
  try { open = value.open.map(item => { const delivery = normalizeDelivery(item, MAX_MESSAGES); if (delivery.state !== 'unread' && delivery.state !== 'sending') fail(); return delivery; }); } catch (_) { bad(); }
  return { id: value.id, fingerprint: value.fingerprint, title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt, messageCount: value.messageCount, countedMessages: value.countedMessages,
    limitReached: value.limitReached, limitReachedAtRounds: value.limitReachedAtRounds, stopped: value.stopped, participants: value.participants.map(item => ({ id: item.id, name: item.name })),
    open: open.map(({ reason, doneAt, ...item }) => item), openMore: value.openMore };
}

function fingerprintOf(stat) { return `${stat.size}:${stat.mtimeMs}:${stat.ino}`; }

/**
 * @param {string} dataDirectory アプリのデータフォルダ
 */
function createRoomFiles(dataDirectory) {
  const folder = () => trustedResidentFolder(dataDirectory);
  const fileOf = id => {
    if (!THREAD_ID.test(id)) throw new Error('invalid room thread id');
    return path.join(folder(), `room-${id}.json`);
  };
  let ownership = null;
  // 索引の写し。save のたびに、ここを更新して書き出す。
  let entries = new Map();
  let corruptEntries = new Map();

  function readThreadFile(file, id) {
    return validateThread(JSON.parse(readSmallPrivateFile(file, MAX_READ_BYTES)), id);
  }

  function writeIndex() {
    const text = JSON.stringify({ version: 1, threads: [...entries.values()], corrupt: [...corruptEntries].map(([id, fingerprint]) => ({ id, fingerprint })) }) + '\n';
    if (Buffer.byteLength(text, 'utf8') > MAX_INDEX_WRITE_BYTES) throw new Error('room index too large');
    atomicWrite(path.join(folder(), INDEX_NAME), text);
  }

  function readIndex(directory) {
    try {
      const value = JSON.parse(readSmallPrivateFile(path.join(directory, INDEX_NAME), MAX_INDEX_READ_BYTES));
      if (!value || value.version !== 1 || !Array.isArray(value.threads) || !Array.isArray(value.corrupt)) return null;
      const threads = new Map();
      for (const item of value.threads) { const entry = normalizeEntry(item); threads.set(entry.id, entry); }
      const corrupt = new Map();
      for (const item of value.corrupt) { if (!item || !THREAD_ID.test(item.id) || typeof item.fingerprint !== 'string') return null; corrupt.set(item.id, item.fingerprint); }
      return { threads, corrupt };
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Resident room index will be rebuilt:', error.message);
      return null;
    }
  }

  return {
    /**
     * 相談ルームの所有権を取る（起動ごとに 1 回。取れたあとは、プロセスが終わるまで握り続ける）。
     * @returns {{ok: true}|{ok: false, reason: 'owned-elsewhere'|'unavailable'}}
     */
    acquireOwnership() {
      if (ownership) return { ok: true };
      let db = null;
      try {
        const file = path.join(folder(), LOCK_NAME);
        const descriptor = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
        try {
          const stat = fs.fstatSync(descriptor);
          if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) return { ok: false, reason: 'unavailable' };
        } finally { fs.closeSync(descriptor); }
        const { DatabaseSync } = require('node:sqlite');
        db = new DatabaseSync(file, { timeout: 0 });
        db.exec('PRAGMA busy_timeout = 0');
        db.exec('PRAGMA journal_mode = MEMORY'); // 退避用のファイルを作らない
        db.exec('BEGIN EXCLUSIVE');
        ownership = db;
        return { ok: true };
      } catch (error) {
        try { db?.close(); } catch (_) { /* 取れなかった接続を閉じる */ }
        if (error && (error.errcode === 5 || error.errcode === 6 || /database is locked/i.test(String(error.message)))) return { ok: false, reason: 'owned-elsewhere' };
        console.warn('Resident room ownership:', error?.message);
        return { ok: false, reason: 'unavailable' };
      }
    },
    /** 所有権を手放す（アプリの通常の動作では呼ばない。終了まで握り続ける。テストの後片付け用）。 */
    releaseOwnership() {
      const db = ownership;
      ownership = null;
      try { db?.close(); } catch (_) { /* すでに閉じている */ }
    },
    /**
     * 一覧と未読の索引を読む。指紋が合わないスレッド・索引に無いスレッドだけ本文から作り直し、索引が使えなければすべて作り直す。
     * 置き場を確かめられなければ例外。
     * @returns {{threads: object[], corrupt: string[], rebuilt: number}} threads は要約と未読の項目（本文は含まない）
     */
    loadIndex() {
      const directory = folder();
      const stored = readIndex(directory);
      const previous = stored ? stored.threads : new Map();
      const previousCorrupt = stored ? stored.corrupt : new Map();
      const next = new Map();
      const corrupt = new Map();
      let rebuilt = 0;
      for (const name of fs.readdirSync(directory)) {
        const match = THREAD_FILE.exec(name);
        if (!match) continue;
        const id = match[1];
        const file = path.join(directory, name);
        let stat;
        try { stat = fs.lstatSync(file); } catch (_) { continue; }
        const fingerprint = fingerprintOf(stat);
        const known = previous.get(id);
        if (known && known.fingerprint === fingerprint) { next.set(id, known); continue; }
        if (previousCorrupt.get(id) === fingerprint) { corrupt.set(id, fingerprint); continue; }
        rebuilt += 1;
        try {
          const thread = readThreadFile(file, id);
          next.set(id, { ...summarize(thread), fingerprint: fingerprintOf(fs.statSync(file)) });
        } catch (error) { corrupt.set(id, fingerprint); console.warn('Resident room thread skipped:', name, error.message); }
      }
      const changed = !stored || rebuilt > 0 || next.size !== previous.size || corrupt.size !== previousCorrupt.size;
      entries = next;
      corruptEntries = corrupt;
      if (changed) { try { writeIndex(); } catch (error) { console.warn('Resident room index save:', error.message); } }
      return { threads: [...entries.values()].map(({ fingerprint, ...summary }) => summary), corrupt: [...corruptEntries.keys()], rebuilt };
    },
    /** 1 つのスレッドの本文を読む。無ければ code: 'ENOENT'、壊れていれば code: 'corrupt' の例外。 */
    read(id) {
      try { return readThreadFile(fileOf(id), id); } catch (error) {
        if (error.code === 'ENOENT') throw error;
        corruptEntries.set(id, 'unknown');
        throw Object.assign(new Error(error.message), { code: 'corrupt' });
      }
    },
    /**
     * スレッドを保存して、索引の要約を更新する。大きさが上限を超えるときは code: 'too-large' の例外（何も書かない）。
     * reserve が true（投稿の受け付け）のときは、このスレッドの未読・配達中の項目の最終状態と停止の分を、上限の内側に空けておく。
     * @returns {object} 保存後の要約（索引の 1 件分。本文は含まない）
     */
    save(thread, { reserve = false } = {}) {
      const checked = validateThread(thread, thread.id);
      const text = JSON.stringify(checked) + '\n';
      const summary = summarize(checked);
      const openCount = checked.deliveries.reduce((sum, item) => sum + (item.state === 'unread' || item.state === 'sending' ? 1 : 0), 0);
      const limit = reserve ? MAX_WRITE_BYTES - RESERVE_BASE_BYTES - RESERVE_PER_OPEN_BYTES * openCount : MAX_WRITE_BYTES;
      if (Buffer.byteLength(text, 'utf8') > limit) throw Object.assign(new Error('room thread too large'), { code: 'too-large' });
      const file = fileOf(thread.id);
      atomicWrite(file, text);
      let fingerprint = 'unknown';
      try { fingerprint = fingerprintOf(fs.statSync(file)); } catch (_) { /* 次の読み直しで作り直す */ }
      entries.set(thread.id, { ...summary, fingerprint });
      corruptEntries.delete(thread.id);
      try { writeIndex(); } catch (error) { console.warn('Resident room index save:', error.message); }
      return summary;
    },
    /** 置き場を使えるか（作れて、信頼できるか）。 */
    canUse() { try { folder(); return true; } catch (_) { return false; } },
  };
}

module.exports = { createRoomFiles, validateThread, summarize, THREAD_ID, MAX_MESSAGES, MAX_TITLE_CHARS, MAX_READ_BYTES, MAX_WRITE_BYTES, MAX_INDEX_OPEN, RESERVE_BASE_BYTES, RESERVE_PER_OPEN_BYTES };
