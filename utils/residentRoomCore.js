'use strict';
// 相談ルーム（#734）の保存の中身（同期）。ファイルの検査・スレッドの読み書き・スレッドごとの要約（索引）の読み書き・再構築を持つ。
// 大きな読み書きがアプリの本体を止めないよう、本体からは utils/residentRoomFiles.js のワーカー（utils/residentRoomWorker.js）経由で呼ぶ。
//   - スレッドごとに 1 ファイル（<データフォルダ>/resident-agents/room-<スレッド ID>.json、本人だけが読める 0600）と、
//     その要約と宛先別の未読を持つ写し（room-<スレッド ID>.index.json）。発言と配達の状態の正は、スレッドのファイル。
//   - スレッドを書いたあとに、そのスレッドの要約だけを書く（更新対象だけを書く）。要約には、スレッドのファイルの指紋（大きさ・更新時刻・inode）を入れ、
//     読み直すときに指紋が合わない・要約が無い・壊れているスレッドだけ、本文から作り直す。要約を書けなくても、スレッドの記録は有効。
//   - 読み直すときに確かめるのは、定義の記録などと同じ、ファイルの形式・持ち主・アクセス権。本文を読む経路と、要約を採用する経路の、どちらでも同じ検査を通す。
//   - 読めない理由は 3 つに分ける: 形式・検査の拒否（kind: corrupt。一覧から外して報告するだけで、上書き・削除しない）、
//     ファイルが無い（kind: missing）、一時的な入出力の失敗（kind: temporary。壊れたものとは扱わず、次の読み込みで直る）。
const Delay = require('./residentRoomDelay');
const NoReply = require('./residentRoomNoReply');
const { replyState } = require('./residentRoomReply');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { atomicWrite } = require('./residentAgentFiles');
const { trustedResidentFolder, readSmallPrivateFile } = require('./residentHandoffFiles');
const { normalizeDeliveryText } = require('./paneSend');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const THREAD_ID = new RegExp(`^${UUID}$`);
const THREAD_FILE = new RegExp(`^room-(${UUID})\\.json$`);
const SIDECAR_FILE = new RegExp(`^room-(${UUID})\\.index\\.json$`);
// 読み込みの上限。書き込みの上限はそれより小さくし、書けても読めないファイルを作らない。
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_WRITE_BYTES = 3 * 1024 * 1024;
const MAX_SIDECAR_BYTES = 256 * 1024;
const MAX_MESSAGES = 1000;
const MAX_TITLE_CHARS = 80;
const MAX_NAME_CHARS = 200;
// 要返事の数え方の版。数え方を変えたら上げて、前の版の要約を本文から作り直す。
const REPLY_WAITS_VERSION = 2;
// 受け付けた発言の配達と停止が、あとで必ず保存できるよう、投稿の受け付けのときに空けておく領域。
// 項目ごとの最終状態（state の長さの差・reason（最大 100 文字）・doneAt）と、スレッド全体の停止の印の分。
const RESERVE_BASE_BYTES = 1024;
// 頼み直し中は取り下げ用の直前の観測票も保持する。
const RESERVE_PER_OPEN_BYTES = 1800;
const DELIVERY_STATES = Object.freeze(['unread', 'sending', 'delivered', 'unconfirmed', 'dropped']);
const MENTION_STATUSES = Object.freeze(['queued', 'self', 'not-found', 'ambiguous', 'stopped', 'thread-stopped', 'limit-reached']);

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isTime = value => Number.isFinite(value) && value > 0;
const isName = value => typeof value === 'string' && value.length >= 1 && value.length <= MAX_NAME_CHARS && !/[\x00-\x1f\x7f]/.test(value);

function fail() { throw new Error('invalid room thread'); }

function normalizeDelivery(item, messageCount) {
  if (!item || typeof item.key !== 'string' || !item.key || item.key.length > 400 || typeof item.to !== 'string' || !item.to || item.to.length > MAX_NAME_CHARS || !['message', 'limit'].includes(item.kind)
    || !DELIVERY_STATES.includes(item.state) || !isTime(item.at) || (item.kind === 'message' && !(Number.isSafeInteger(item.seq) && item.seq >= 1 && item.seq <= messageCount))
    || !(item.reason === undefined || typeof item.reason === 'string') || !(item.doneAt === undefined || isTime(item.doneAt)) || !(item.stop === undefined || isCount(item.stop))) fail();
  // stop: 受け付けた時点の、宛先が停止された回数（常駐の運用記録の stopCount）。配達の直前に、いまの回数と比べる。無いものは 0 として扱う。
  if (item.deliveryWaitAt !== undefined && !isTime(item.deliveryWaitAt)) fail();
  const noReply = NoReply.normalize(item.noReply);
  return { ...(item.deliveryWaitAt ? { deliveryWaitAt: item.deliveryWaitAt } : {}), ...(noReply ? { noReply } : {}), key: item.key, to: item.to, kind: item.kind, ...(item.kind === 'message' ? { seq: item.seq } : {}), state: item.state, at: item.at, ...(item.stop ? { stop: item.stop } : {}),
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
  if (value.createdIssueCount !== undefined && (!isCount(value.createdIssueCount) || value.createdIssueCount > 10)) fail();
  if (typeof value.stopped !== 'boolean' || typeof value.limitReached !== 'boolean' || !isCount(value.countedMessages)) fail();
  if (value.limitReached ? !isCount(value.limitReachedAtRounds) : value.limitReachedAtRounds !== undefined) fail();
  if (value.stopped && !isTime(value.stoppedAt)) fail();
  if (!Array.isArray(value.participants) || !value.participants.every(item => typeof item === 'string' && item && item.length <= MAX_NAME_CHARS)) fail();
  if (!Array.isArray(value.messages) || value.messages.length > MAX_MESSAGES || !Array.isArray(value.deliveries)) fail();
  const messages = value.messages.map((message, index) => {
    if (!message || message.seq !== index + 1 || !isTime(message.at) || typeof message.counted !== 'boolean') fail();
    if (message.awaitUserReply !== undefined && typeof message.awaitUserReply !== 'boolean') fail();
    if (message.replyState !== undefined && !['waiting', 'dismissed', 'ended'].includes(message.replyState)) fail();
    if (message.replySeq !== undefined && (!Number.isSafeInteger(message.replySeq) || message.replySeq < 1 || message.replySeq > value.messages.length)) fail();
    if (message.deliveryDelayNotified !== undefined && typeof message.deliveryDelayNotified !== 'boolean') fail();
    if (message.replyNotified !== undefined && typeof message.replyNotified !== 'boolean') fail();
    const author = message.author;
    if (!author || !['resident', 'human', 'system'].includes(author.kind) || !isName(author.name) || (author.kind === 'resident' && !(typeof author.id === 'string' && author.id && author.id.length <= MAX_NAME_CHARS))) fail();
    // 保存された本文も、投稿のときと同じ検査（制御文字・不可視文字・大きさ）を通す。ファイルを書き換えられても、使えない文字を含む文は届けない。
    const checked = normalizeDeliveryText(message.text, 4000);
    if (!checked.ok || !Array.isArray(message.mentions)) fail();
    const mentions = message.mentions.map(mention => {
      if (!mention || !isName(mention.name) || !MENTION_STATUSES.includes(mention.status) || !(mention.id === undefined || mention.id === null || (typeof mention.id === 'string' && mention.id))) fail();
      return { name: mention.name, ...(mention.id ? { id: mention.id } : {}), status: mention.status };
    });
    return { ...(message.deliveryDelayNotified === true ? { deliveryDelayNotified: true } : {}), seq: message.seq, at: message.at, author: author.kind !== 'resident' ? { kind: author.kind, name: author.name } : { kind: 'resident', id: author.id, name: author.name }, text: checked.text, mentions, counted: message.counted,
      // 送信の識別番号。再起動をまたぐ再送でも、同じ発言を増やさない。
      ...(author.kind === 'human' && THREAD_ID.test(message.requestId || '') ? { requestId: message.requestId } : {}),
      ...(message.awaitUserReply && author.kind === 'resident' ? { awaitUserReply: true, replyState: message.replyState || 'waiting', ...(message.replySeq ? { replySeq: message.replySeq } : {}), replyNotified: message.replyNotified === true } : {}),
      ...(author.kind === 'system' && message.workPane && THREAD_ID.test(message.workPane.key) && /^[1-9][0-9]{0,8}$/.test(message.workPane.pane)
        && typeof message.workPane.purpose === 'string' && message.workPane.purpose.length <= 160
        ? { workPane: { key: message.workPane.key, pane: message.workPane.pane, purpose: message.workPane.purpose } } : {}) };
  });
  const keys = new Set();
  const deliveries = value.deliveries.map(item => {
    const delivery = normalizeDelivery(item, messages.length);
    if (keys.has(delivery.key) || (delivery.noReply && (delivery.kind !== 'message' || messages[delivery.seq - 1].author.kind !== 'human'))) fail();
    keys.add(delivery.key);
    return delivery;
  });
  return { version: 1, id, title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt, stopped: value.stopped, ...(value.stopped ? { stoppedAt: value.stoppedAt } : {}),
    limitReached: value.limitReached, ...(value.limitReached ? { limitReachedAtRounds: value.limitReachedAtRounds } : {}), countedMessages: value.countedMessages,
    createdIssueCount: value.createdIssueCount ?? 0, participants: [...new Set(value.participants)], messages, deliveries };
}


function nameOf(thread, id) {
  for (const message of thread.messages) {
    if (message.author.id === id) return message.author.name;
    const mention = message.mentions.find(item => item.id === id);
    if (mention) return mention.name;
  }
  return id;
}

/**
 * スレッドの要約（索引の 1 件分。本文は含まない）。宛先ごとの未読（宛先と最も古い時刻）と、配達中の項目の有無を持つ（件数で切り詰めない）。
 */
function summarize(thread) {
  const unread = new Map();
  // 宛先ごとの未読が受け付けられた時点の停止回数の最大値（いまの回数で届けられる未読があるかを、本文を読まずに判定する）。
  const stops = new Map();
  let sending = false;
  for (const item of thread.deliveries) {
    if (item.state === 'sending') sending = true;
    if (item.state !== 'unread') continue;
    const known = unread.get(item.to);
    if (known === undefined || item.at < known) unread.set(item.to, item.at);
    stops.set(item.to, Math.max(stops.get(item.to) ?? 0, item.stop ?? 0));
  }
  // 一発言の最古の宛先だけを集計し、宛先が多くても索引を膨らませない。
  const waits = new Map();
  for (const d of thread.deliveries) {
    if (d.kind !== 'message' || !['unread', 'sending'].includes(d.state)) continue;
    const known = waits.get(d.seq);
    if (!known || Delay.start(d) < known.at) waits.set(d.seq, { seq: d.seq, at: Delay.start(d), human: thread.messages[d.seq - 1]?.author.kind === 'human', notified: thread.messages[d.seq - 1]?.deliveryDelayNotified === true });
  }
  const deliveryWaits = [...waits.values()];
  const oldestDeliveryWaitAt = deliveryWaits.length ? Math.min(...deliveryWaits.map(d => d.at)) : null;
  const unnotified = deliveryWaits.filter(d => d.human && !d.notified);
  const oldestDeliveryUnnotifiedAt = unnotified.length ? Math.min(...unnotified.map(d => d.at)) : null;
  return { replyWaitsVersion: REPLY_WAITS_VERSION, oldestDeliveryWaitAt, oldestDeliveryUnnotifiedAt, deliveryWaits, responsePending: thread.deliveries.some(d => d.noReply?.state === 'watching'), noReplyCount: thread.deliveries.filter(NoReply.visible).length, id: thread.id, title: thread.title, createdAt: thread.createdAt, updatedAt: thread.updatedAt, messageCount: thread.messages.length, otherCount: thread.messages.filter(m => m.author.kind !== 'human').length, countedMessages: thread.countedMessages,
    limitReached: thread.limitReached, limitReachedAtRounds: thread.limitReached ? thread.limitReachedAtRounds : null, stopped: thread.stopped,
    participants: thread.participants.map(id => ({ id, name: nameOf(thread, id) })),
    workPanes: thread.messages.filter(m => m.workPane).map(m => m.workPane.key),
    replyWaits: thread.messages.filter(m => replyState(thread, m) === 'waiting').map(m => ({ seq: m.seq, id: m.author.id })),
    replyPending: thread.messages.some(m => m.awaitUserReply && m.replyState !== 'ended'),
    replyOwners: [...new Set(thread.messages.filter(m => m.awaitUserReply && m.replyState !== 'ended').map(m => m.author.id))],
    replyUnnotified: thread.messages.some(m => m.awaitUserReply && !m.replyNotified),
    unread: [...unread].map(([to, at]) => ({ to, at, stop: stops.get(to) })), sending };
}

function normalizeEntry(value) {
  const bad = () => { throw new Error('invalid room index'); };
  if (!value || ![value.oldestDeliveryWaitAt, value.oldestDeliveryUnnotifiedAt].every(at => at === null || isTime(at))) bad();
  if (!value || !Array.isArray(value.deliveryWaits) || value.deliveryWaits.length > MAX_MESSAGES || !value.deliveryWaits.every(d => d && Number.isSafeInteger(d.seq) && d.seq > 0 && d.seq <= value.messageCount && isTime(d.at) && typeof d.human === 'boolean' && typeof d.notified === 'boolean')) bad();
  if (!value || typeof value.responsePending !== 'boolean' || !isCount(value.noReplyCount)) bad();
  if (!value || typeof value !== 'object' || value.version !== 1 || !THREAD_ID.test(value.id) || typeof value.fingerprint !== 'string' || value.fingerprint.length > 100) bad();
  if (typeof value.title !== 'string' || Array.from(value.title).length > MAX_TITLE_CHARS || !isTime(value.createdAt) || !isTime(value.updatedAt)) bad();
  if (!isCount(value.messageCount) || value.messageCount > MAX_MESSAGES || !isCount(value.countedMessages) || typeof value.limitReached !== 'boolean' || typeof value.stopped !== 'boolean' || typeof value.sending !== 'boolean') bad();
  if (value.limitReached ? !isCount(value.limitReachedAtRounds) : value.limitReachedAtRounds !== null) bad();
  if (!Array.isArray(value.participants) || value.participants.length > 1000 || !value.participants.every(item => item && typeof item.id === 'string' && item.id && item.id.length <= MAX_NAME_CHARS && isName(item.name))) bad();
  if (value.replyWaitsVersion !== REPLY_WAITS_VERSION) bad();
  // 利用者以外の発言数を持たない古い索引は、本文から作り直す。
  if (!isCount(value.otherCount) || value.otherCount > value.messageCount) bad();
  // 作業ペインの記録を持たない古い索引は、本文から作り直す。
  if (!Array.isArray(value.workPanes) || value.workPanes.length > MAX_MESSAGES || !value.workPanes.every(key => THREAD_ID.test(key))) bad();
  if (!Array.isArray(value.replyOwners) || !value.replyOwners.every(id => typeof id === 'string' && id.length > 0 && id.length <= MAX_NAME_CHARS)) bad();
  if (!Array.isArray(value.replyWaits) || typeof value.replyPending !== 'boolean' || typeof value.replyUnnotified !== 'boolean' || !value.replyWaits.every(m => m && Number.isSafeInteger(m.seq) && m.seq >= 1 && m.seq <= value.messageCount && typeof m.id === 'string' && m.id.length > 0 && m.id.length <= MAX_NAME_CHARS)) bad();
  if (!Array.isArray(value.unread) || value.unread.length > 1000 || !value.unread.every(item => item && typeof item.to === 'string' && item.to && item.to.length <= MAX_NAME_CHARS && isTime(item.at) && isCount(item.stop))) bad();
  return { summary: { replyWaitsVersion: value.replyWaitsVersion, oldestDeliveryWaitAt: value.oldestDeliveryWaitAt, oldestDeliveryUnnotifiedAt: value.oldestDeliveryUnnotifiedAt, deliveryWaits: value.deliveryWaits.map(({ seq, at, human, notified }) => ({ seq, at, human, notified })), responsePending: value.responsePending, noReplyCount: value.noReplyCount, id: value.id, title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt, messageCount: value.messageCount, otherCount: value.otherCount, countedMessages: value.countedMessages,
    limitReached: value.limitReached, limitReachedAtRounds: value.limitReachedAtRounds, stopped: value.stopped, participants: value.participants.map(item => ({ id: item.id, name: item.name })),
    workPanes: value.workPanes, replyOwners: value.replyOwners, replyWaits: value.replyWaits, replyPending: value.replyPending, replyUnnotified: value.replyUnnotified, unread: value.unread.map(item => ({ to: item.to, at: item.at, stop: item.stop })), sending: value.sending }, fingerprint: value.fingerprint };
}

function writeTemporary(file, text) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(descriptor, text); } catch (error) { fs.closeSync(descriptor); fs.rmSync(temporary, { force: true }); throw error; }
  fs.closeSync(descriptor);
  return temporary;
}

function fingerprintOf(stat) { return `${stat.size}:${stat.mtimeMs}:${stat.ino}`; }

// 要約の参加者の ID。往復の上限に達したスレッドは、参加者でない常駐にも返事が届くため、使わない。
function membersOf(value) {
  if (value.version !== 1 || value.limitReached !== false || !Array.isArray(value.participants) || !value.participants.every(item => typeof item?.id === 'string' && item.id)) return undefined;
  return value.participants.map(item => item.id);
}
/** 読めない理由を 3 つに分ける。ファイルが無い（missing）・一時的な入出力の失敗（temporary）・形式や検査の拒否（corrupt）。 */
function kindOf(error) {
  const code = error && error.code;
  if (code === 'ENOENT') return 'missing';
  if (['ELOOP', 'EISDIR', 'ENOTDIR', 'ENXIO', 'EMLINK', 'EFBIG', 'EOVERFLOW'].includes(code)) return 'corrupt';
  if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) return 'temporary';
  return 'corrupt';
}
const tagged = error => Object.assign(error instanceof Error ? error : new Error(String(error)), { kind: kindOf(error) });

/**
 * スレッドのファイルとして使えるか（通常のファイル・本人所有・他の権限なし・大きさの上限内）。使えなければ例外（kind: corrupt）。
 */
function assertUsableFile(stat) {
  if (!stat.isFile() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid()) || stat.size > MAX_READ_BYTES) throw Object.assign(new Error('unsafe room thread file'), { kind: 'corrupt' });
}

/**
 * @param {string} dataDirectory アプリのデータフォルダ
 */
function createRoomCore(dataDirectory) {
  const folder = () => trustedResidentFolder(dataDirectory);
  const fileOf = id => {
    if (!THREAD_ID.test(id)) throw new Error('invalid room thread id');
    return path.join(folder(), `room-${id}.json`);
  };
  const sidecarOf = id => path.join(folder(), `room-${id}.index.json`);

  function readThread(id) {
    try { return validateThread(JSON.parse(readSmallPrivateFile(fileOf(id), MAX_READ_BYTES)), id); } catch (error) { throw tagged(error); }
  }
  function writeSidecar(summary, fingerprint) {
    try { atomicWrite(sidecarOf(summary.id), JSON.stringify({ version: 1, fingerprint, ...summary }) + '\n'); } catch (error) { console.warn('Resident room index save:', error.message); }
  }

  function loadEntry(id) {
    const file = fileOf(id);
    let stat;
    try { stat = fs.lstatSync(file); assertUsableFile(stat); } catch (error) {
      const kind = error.kind || kindOf(error);
      if (kind !== 'missing' && kind !== 'temporary') console.warn('Resident room thread skipped:', id, error.message);
      return { kind };
    }
    let members;
    try {
      const value = JSON.parse(readSmallPrivateFile(sidecarOf(id), MAX_SIDECAR_BYTES));
      // 集計に使えない版の要約でも、本文と照合できれば、本文を読めないときの参加者の確認に使う。
      if (value?.id === id && value.fingerprint === fingerprintOf(stat)) members = membersOf(value);
      const entry = normalizeEntry(value);
      if (entry.summary.id === id && entry.fingerprint === fingerprintOf(stat)) return { summary: entry.summary };
    } catch (_) { /* 要約が無い・壊れている・古い: 本文から作り直す */ }
    // 本文の検証と、要約の保存を分ける。本文を読めて検証も済んだなら、そのあとの指紋の取得・要約の保存が失敗しても、メモリ用の要約は返す。
    let summary;
    try { summary = summarize(readThread(id)); } catch (error) {
      const kind = error.kind || kindOf(error);
      if (kind !== 'missing' && kind !== 'temporary') console.warn('Resident room thread skipped:', id, error.message);
      return { kind, rebuilt: true, ...(members ? { members } : {}) };
    }
    try { writeSidecar(summary, fingerprintOf(fs.statSync(file))); } catch (error) { console.warn('Resident room index save:', error.message); }
    return { summary, rebuilt: true };
  }

  return {
    /**
     * 一覧と未読の索引を読む。要約が合うスレッドは本文を読まず、指紋が合わない・要約が無い・壊れているスレッドだけ本文から作り直す。
     * 要約を採用する前にも、スレッドのファイルの種類・持ち主・アクセス権・大きさを確かめる。
     * @returns {{threads: object[], corrupt: string[], temporary: string[], rebuilt: number}}
     */
    loadIndex() {
      const directory = folder();
      const names = fs.readdirSync(directory);
      const threads = [];
      const corrupt = [];
      const temporary = [];
      const members = {};
      const present = new Set();
      let rebuilt = 0;
      for (const name of names) {
        const match = THREAD_FILE.exec(name);
        if (!match) continue;
        present.add(match[1]);
        const result = loadEntry(match[1]);
        if (result.rebuilt) rebuilt += 1;
        if (result.summary) threads.push(result.summary);
        else if (result.kind === 'corrupt') corrupt.push(match[1]);
        else if (result.kind === 'temporary') { temporary.push(match[1]); if (result.members) members[match[1]] = result.members; }
      }
      for (const name of names) { // 本文の無いスレッドの要約は、写しにすぎないため片付ける。
        const match = SIDECAR_FILE.exec(name);
        if (match && !present.has(match[1])) { try { fs.rmSync(path.join(directory, name), { force: true }); } catch (_) { /* 次の起動で片付ける */ } }
      }
      return { threads, corrupt, temporary, members, rebuilt };
    },
    /** 1 つのスレッドの要約を読み直す（loadIndex と同じ検査）。 @returns {{summary?: object, kind?: string}} */
    loadOne(id) { folder(); const { summary, kind, members } = loadEntry(id); return { summary, kind, members }; },
    /** 1 つのスレッドの本文を読む。例外には kind（missing・corrupt・temporary）が付く。 */
    read(id) { return readThread(id); },
    /**
     * 保存の準備。スレッドの検査・直列化・大きさの確認・一時ファイル（本文と要約）の書き込みまでを行い、公開（publish）はしない。
     * 大きさが上限を超えるときは code: 'too-large' の例外（何も書かない）。
     * reserve が true（投稿の受け付け）のときは、このスレッドの未読・配達中の項目の最終状態と停止の分を、上限の内側に空けておく。
     * 要約には、公開後のファイルの指紋を入れる（名前の付け替えでは、大きさ・更新時刻・inode は変わらない）。
     * @returns {{summary: object, file: string, sidecarFile: string, temporaryThread: string, temporarySidecar: string|null}} 準備した内容（publish か discard へ渡す）
     */
    prepare(thread, { reserve = false } = {}) {
      const checked = validateThread(thread, thread.id);
      const text = JSON.stringify(checked) + '\n';
      const summary = summarize(checked);
      const openCount = checked.deliveries.reduce((sum, item) => sum + (item.state === 'unread' || item.state === 'sending' ? 1 : 0), 0);
      const limit = reserve ? MAX_WRITE_BYTES - RESERVE_BASE_BYTES - RESERVE_PER_OPEN_BYTES * openCount : MAX_WRITE_BYTES;
      if (Buffer.byteLength(text, 'utf8') > limit) throw Object.assign(new Error('room thread too large'), { code: 'too-large' });
      const file = fileOf(thread.id);
      const sidecarFile = sidecarOf(thread.id);
      const temporaryThread = writeTemporary(file, text);
      let temporarySidecar = null;
      try {
        let fingerprint = 'unknown';
        try { fingerprint = fingerprintOf(fs.statSync(temporaryThread)); } catch (_) { /* 次の読み直しで作り直す */ }
        try { temporarySidecar = writeTemporary(sidecarFile, JSON.stringify({ version: 1, fingerprint, ...summary }) + '\n'); } catch (error) { console.warn('Resident room index save:', error.message); }
      } catch (error) { fs.rmSync(temporaryThread, { force: true }); throw error; }
      return { summary, file, sidecarFile, temporaryThread, temporarySidecar };
    },
    /**
     * 準備した内容を公開する（名前の付け替えだけ。待たない）。確定点は、本文の名前の付け替えの成功ただ 1 か所。
     * それより前の失敗は例外（保存できなかった。呼び出し側が discard する）。それより後の失敗（要約の名前の付け替え・一時ファイルの片付け）は、記録だけ残して、保存できたものとして要約を返す。
     */
    publish(prepared) {
      fs.renameSync(prepared.temporaryThread, prepared.file);
      if (prepared.temporarySidecar) {
        try { fs.renameSync(prepared.temporarySidecar, prepared.sidecarFile); } catch (error) {
          console.warn('Resident room index save:', error.message);
          try { fs.rmSync(prepared.temporarySidecar, { force: true }); } catch (_) { /* 残っても、一覧の対象にならない */ }
        }
      }
      return prepared.summary;
    },
    /** 準備した内容を、公開せずに片付ける（一時ファイルを消す）。 */
    discard(prepared) {
      for (const name of [prepared.temporaryThread, prepared.temporarySidecar]) { if (name) { try { fs.rmSync(name, { force: true }); } catch (_) { /* 残っても、一覧の対象にならない */ } } }
    },
    /** 保存（準備と公開を続けて行う）。 @returns {object} 保存後の要約 */
    save(thread, options = {}) {
      const prepared = this.prepare(thread, options);
      try { return this.publish(prepared); } catch (error) { this.discard(prepared); throw error; }
    },
    /**
     * 1 つのスレッドのファイルを消す。要約と一時ファイルを先に、本文を最後に消すため、途中で失敗しても本文は残り、やり直せる。
     * 無いファイルは消せたものとする。名前は検査済みの ID で始まるものに限り、リンクはリンク自体だけを消す。
     */
    remove(id) {
      const main = fileOf(id);
      const directory = path.dirname(main);
      for (const name of fs.readdirSync(directory)) {
        if (name.startsWith(`room-${id}.`) && name !== path.basename(main)) fs.rmSync(path.join(directory, name), { force: true });
      }
      fs.rmSync(main, { force: true });
    },
    /** スレッドの要約を作る（本文は変えない）。 */
    summarizeThread(thread) { return summarize(thread); },
    /** 置き場を使えるか（作れて、信頼できるか）。 */
    canUse() { try { folder(); return true; } catch (_) { return false; } },
  };
}

module.exports = { createRoomCore, validateThread, summarize, kindOf, THREAD_ID, MAX_MESSAGES, MAX_TITLE_CHARS, MAX_READ_BYTES, MAX_WRITE_BYTES, RESERVE_BASE_BYTES, RESERVE_PER_OPEN_BYTES };
