'use strict';
// スマホ画面の相談ルーム（issue #825・#826）の HTTP の入口。
//   GET /api/resident-room/threads  スレッドの一覧（要返事を先に、新しい順で 30 件と総数）
//   GET /api/resident-room/thread   会話（番号を指定して 30 件ずつさかのぼる）
//   GET /api/resident-room/image    添付画像（スレッド・発言・画像の番号を照合する）
//   GET /api/resident-room/notification  Push の参照 ID に対応する通知の内容
//   POST /api/resident-room/preview  返事を送る前に、届く相手を確かめる
//   POST /api/resident-room/post     今あるスレッドへの返事（発言者は利用者に固定。識別番号で二重送信を防ぐ）
//   POST /api/resident-room/dismiss  「返事をしない」「要返事に戻す」
// どれも登録済みの端末（初回登録の Cookie）からだけ使える。POST は Origin と受信の大きさも確かめる。応答は、内部の記録から削るのではなく、返す項目を 1 つずつ組み立てる。
// 失敗の応答は固定の短い語だけを返し、パスや例外の文は出さない。
const { createHash } = require('node:crypto');
const { isRegisteredDevice, deriveRegistrationGeneration } = require('./apiAuth');
const { REF_ID } = require('./residentRoomPushRefs');
const { THREAD_ID, MAX_MESSAGES } = require('./residentRoomFiles');
const NoReply = require('./residentRoomNoReply');
const Model = require('../renderer/residentRoomModel');

const hash = text => createHash('sha1').update(text).digest('hex');
const PREFIX = '/api/resident-room/';
const MAX_LIST = 30;
const MAX_PAGE = 50;
const DEFAULT_PAGE = 30;
const MAX_BODY = 32 * 1024;
// 上限を超えた後に、読み捨てて受け取る量と時間の上限。
const DRAIN_BYTES = 1024 * 1024;
const DRAIN_MS = 2000;
const NUMBER = /^[1-9][0-9]{0,5}$/;
const IMAGE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
// 本体が作るデータ URL のうち、そのまま返してよい種類。
const IMAGE_DATA = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]*={0,2})$/;
const SECURITY_HEADERS = Object.freeze({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

/**
 * 受信の上限を超えた要求を断る。先に 413 を送り、残りの本文は貯めずに読み捨ててから接続を閉じる。
 * 送った直後に接続を破棄すると、送信中の画面に 413 が届かないことがある。読み捨てには量と時間の上限を付ける。
 */
function rejectTooLarge(req, res) {
  const body = JSON.stringify({ error: 'payload too large' });
  res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), Connection: 'close', ...SECURITY_HEADERS });
  res.write(body);
  let drained = 0, timer = null;
  const finish = () => {
    clearTimeout(timer);
    if (!res.writableEnded) res.end(); // Connection: close のため、送り終えると接続が閉じる
  };
  timer = setTimeout(finish, DRAIN_MS);
  req.on('data', chunk => {
    drained += chunk.length;
    if (drained > DRAIN_BYTES) finish();
  });
  req.on('end', finish);
  res.on('close', () => clearTimeout(timer));
}

/** 指定した名前のパラメータだけを、重複なしで受け付ける。それ以外があれば null。 */
function readQuery(params, allowed) {
  const query = {};
  for (const [key, value] of params) {
    if (!allowed.includes(key) || Object.hasOwn(query, key)) return null;
    query[key] = value;
  }
  return query;
}

/** 省略は null、範囲内の整数はその数、それ以外は undefined（不正）。 */
function readNumber(value, max) {
  if (value === undefined) return null;
  return NUMBER.test(value) && Number(value) <= max ? Number(value) : undefined;
}

/** 本文の JSON が、指定した項目だけを持つオブジェクトなら返す。それ以外は null。 */
function readFields(text, fields) {
  let value;
  try { value = JSON.parse(text); } catch (_) { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every(name => Object.hasOwn(value, name)) ? value : null;
}
const isThreadId = value => typeof value === 'string' && THREAD_ID.test(value);

function threadRow(item) {
  return { id: item.id, title: item.title, updatedAt: item.updatedAt, otherCount: item.otherCount, replyCount: item.replyCount,
    deliveryWaitCount: item.deliveryWaitCount, noReplyCount: item.noReplyCount, paused: item.stopped === true, limitReached: item.limitReached === true };
}

// 返事の投稿が無いときの文。パソコンの画面と同じ条件で出す。
function noReplyNotes(message, deliveries) {
  if (message.author.kind !== 'human') return [];
  return deliveries.filter(d => d.kind === 'message' && d.seq === message.seq && d.noReply && NoReply.visible(d)).map(d => {
    const name = d.residentName, o = d.noReply;
    if (['queued', 'watching'].includes(o.state)) return `${name}に、返事の投稿をもう一度頼みました。`;
    // 本体が頼んでいる最中でなければ、利用者が次にすることを添える。
    const next = 'パソコンの相談ルームで確認してください。';
    if (o.state === 'unknown') return `${name}の応答を確認できませんでした。${next}`;
    if (o.attempt > 1) return `もう一度頼みましたが、返事が投稿されていません（${o.attempt} 回目）。${next}`;
    return `${name}の応答は終わりましたが、返事が投稿されていません。${next}`;
  });
}

function messageView(message, thread, now, definitions) {
  const kind = ['human', 'resident'].includes(message.author.kind) ? message.author.kind : 'system';
  const mentions = message.mentions || [];
  const unrouted = kind === 'human' && !mentions.length;
  return {
    seq: message.seq,
    at: message.at,
    kind,
    name: kind === 'human' ? '利用者' : String(message.author.name || ''),
    tone: kind === 'resident' ? Model.avatar(message.author).tone : 0,
    text: String(message.text),
    mentions: mentions.map(m => String(m.name)),
    reply: message.awaitUserReply ? message.userReplyState : null,
    // 返事の宛先に足す名前。名前を変えた常駐には、今の名前を使う。
    replyName: message.awaitUserReply ? String(definitions?.find(a => a.id === message.author.id)?.name || message.author.name) : null,
    limit: mentions.some(m => m.status === 'limit-reached'),
    notes: unrouted ? ['宛先がないため、記録だけ残しました。'] : Model.deliveryNotes(message, thread.deliveries),
    waits: Model.deliveryWaits(message, thread.deliveries, now).map(d => ({ text: `${d.label}: ${d.text}`, automatic: d.automatic === true, highlight: d.highlight === true })),
    noReply: noReplyNotes(message, thread.deliveries),
    images: (message.attachments || []).map(image => ({ id: image.id, name: String(image.name) })),
  };
}

/**
 * @param {object} deps
 * @param {{list: Function, readWindow: Function, attachmentImage: Function, recipientChoices: Function, preview: Function, post: Function, dismiss: Function}} deps.room 相談ルーム（utils/residentRoom.js）
 * @param {() => ({agents: object[]}|null)} deps.listDefinitions 定義されている常駐エージェント
 * @param {() => string} deps.getToken 現在有効なアクセストークン
 * @param {{get: Function}} [deps.notificationRefs] 通知の内容（utils/residentRoomPushRefs.js）
 * @param {(req: object) => boolean} [deps.isForbiddenOrigin] 別のサイトからの要求か（main.js のほかの POST と共通）
 * @param {(req: object, res: object, maxBytes: number, onBody: Function, onTooLarge: Function) => void} [deps.readJsonBody] 本文の受信（main.js のほかの POST と共通）
 */
function createRoomHttp({ room, listDefinitions, getToken, notificationRefs, isForbiddenOrigin, readJsonBody, now = Date.now, warn = console.warn }) {
  const registered = req => isRegisteredDevice(req, getToken());
  const refuse = res => sendJson(res, 403, { error: 'not-registered' });
  // 読み取りを待つ間にトークンが再発行されたら、内容も失敗の理由も返さない。
  function reply(req, res, body, status = 200) {
    if (!registered(req)) refuse(res);
    else sendJson(res, status, body);
  }
  const unavailableReason = reason => (reason === 'room-owned-elsewhere' ? 'owned-elsewhere' : 'unavailable');

  async function threads(req, res, url) {
    const query = readQuery(url.searchParams, ['marks']);
    if (!query || (query.marks !== undefined && query.marks !== '1')) return sendJson(res, 400, { error: 'invalid-query' });
    const hasAgents = (listDefinitions()?.agents.length || 0) > 0;
    const result = await room.list('mobile');
    if (!result.ok) return reply(req, res, { available: false, reason: unavailableReason(result.reason), hasAgents });
    const all = [...result.threads].sort(Model.compareThreadRows);
    return reply(req, res, {
      available: true,
      hasAgents,
      total: all.length,
      replyTotal: all.reduce((sum, item) => sum + item.replyCount, 0),
      unreadable: result.corrupt.length + result.unavailable.length,
      threads: all.slice(0, MAX_LIST).map(threadRow),
      // 端末の既読の初期値にする。初回だけ求められる。
      ...(query.marks ? { marks: Object.fromEntries(all.map(item => [item.id, item.otherCount])) } : {}),
    });
  }

  async function thread(req, res, url) {
    const query = readQuery(url.searchParams, ['id', 'before', 'from', 'limit', 'rev']);
    const before = query && readNumber(query.before, MAX_MESSAGES + 1);
    const from = query && readNumber(query.from, MAX_MESSAGES + 1);
    const limit = query && readNumber(query.limit, MAX_PAGE);
    if (!query || !THREAD_ID.test(query.id || '') || before === undefined || from === undefined || limit === undefined
      || (from !== null && (before !== null || limit !== null)) || (query.rev !== undefined && !/^[a-f0-9]{40}$/.test(query.rev))) {
      return sendJson(res, 400, { error: 'invalid-query' });
    }
    const at = now();
    // 宛先の候補は本文の版に含まれないため、応答の版には合わせて含める。
    const agents = room.recipientChoices();
    const revOf = stamp => hash(`${stamp}${JSON.stringify(agents)}`);
    const result = await room.readWindow(query.id, { before, from, limit: limit ?? DEFAULT_PAGE, at,
      isUnchanged: stamp => query.rev === revOf(stamp) });
    if (!result.ok) {
      if (result.reason === 'thread-not-found') return reply(req, res, { error: 'thread-not-found' }, 404);
      return reply(req, res, { error: unavailableReason(result.reason) }, 503);
    }
    // 版が同じなら、本文を組み立てずに返す。
    if (result.unchanged) return reply(req, res, { unchanged: true, rev: query.rev });
    // 定義は同期でファイルを読むため、発言ごとに取り直さない。
    const definitions = listDefinitions()?.agents;
    const body = {
      thread: { id: result.thread.id, title: result.thread.title, paused: result.thread.stopped === true, limitReached: result.thread.limitReached === true,
        messageCount: result.messageCount, otherCount: result.otherCount, replyCount: result.thread.replyCount || 0 },
      agents,
      messages: result.thread.messages.map(message => messageView(message, result.thread, at, definitions)),
      // 宛先の確認の応答が、この会話の状態に対するものかを画面が見分ける版。
      previewRev: hash(result.recipientState),
    };
    // 版が無いとき（添付を確かめられなかったとき）は、組み立てた本文で比べる。
    const rev = revOf(result.stamp ?? JSON.stringify(body));
    return reply(req, res, query.rev === rev ? { unchanged: true, rev } : { ...body, rev });
  }

  async function image(req, res, url) {
    const query = readQuery(url.searchParams, ['thread', 'seq', 'id', 'size']);
    const seq = query && readNumber(query.seq, MAX_MESSAGES);
    if (!query || !THREAD_ID.test(query.thread || '') || !seq || !IMAGE_ID.test(query.id || '') || !['thumb', 'full'].includes(query.size)) {
      return sendJson(res, 400, { error: 'invalid-query' });
    }
    const result = await room.attachmentImage({ thread: query.thread, seq, id: query.id, full: query.size === 'full' });
    const data = result.ok && IMAGE_DATA.exec(result.data);
    if (!data) return reply(req, res, { error: 'image-not-found' }, 404);
    if (!registered(req)) return refuse(res);
    const bytes = Buffer.from(data[2], 'base64');
    res.writeHead(200, { 'Content-Type': data[1], 'Content-Length': bytes.length, 'Content-Security-Policy': "default-src 'none'; sandbox", ...SECURITY_HEADERS });
    res.end(bytes);
  }

  // 通知の内容。参照の期限と登録の世代が合うときだけ返す（登録の Cookie は入口で確かめている）。
  async function notification(req, res, url) {
    const query = readQuery(url.searchParams, ['ref']);
    if (!query || !REF_ID.test(query.ref || '')) return sendJson(res, 400, { error: 'invalid-query' });
    const payload = notificationRefs?.get(query.ref, deriveRegistrationGeneration(getToken()));
    if (!payload) return reply(req, res, { error: 'notification-not-found' }, 404);
    const { title, body, tag, room: target } = payload;
    return reply(req, res, { title, body, tag, room: { thread: target.thread, seq: target.seq } });
  }

  // 書き込みの失敗。画面は理由の短い語だけを受け取る。
  function refused(req, res, result) {
    const reason = result.reason || 'refused';
    return reply(req, res, { error: reason }, reason === 'thread-not-found' ? 404 : 409);
  }

  async function preview(req, res, { thread: id, text }) {
    if (!isThreadId(id) || typeof text !== 'string') return sendJson(res, 400, { error: 'invalid-request' });
    const result = await room.preview(id, text);
    if (!result.ok) return refused(req, res, result);
    return reply(req, res, { recipients: result.recipients.map(item => String(item.name)), count: result.count, previewRev: hash(result.recipientState) });
  }

  async function post(req, res, { thread: id, text, requestId }) {
    // スレッドを必ず指定させ、新しいスレッドは作らせない。
    if (!isThreadId(id) || typeof text !== 'string' || !isThreadId(requestId)) return sendJson(res, 400, { error: 'invalid-request' });
    const result = await room.post({ author: { kind: 'human' }, threadId: id, text, requestId, isCurrent: () => registered(req) });
    if (!result.ok) return refused(req, res, result);
    return reply(req, res, { ok: true, seq: result.seq });
  }

  async function dismiss(req, res, { thread: id, seq, dismissed }) {
    if (!isThreadId(id) || !Number.isSafeInteger(seq) || seq < 1 || seq > MAX_MESSAGES || typeof dismissed !== 'boolean') {
      return sendJson(res, 400, { error: 'invalid-request' });
    }
    const result = await room.dismiss({ threadId: id, seq, dismissed }, { isCurrent: () => registered(req) });
    if (!result.ok) return refused(req, res, result);
    return reply(req, res, { ok: true });
  }

  const routes = new Map([['threads', threads], ['thread', thread], ['image', image], ['notification', notification]]);
  const writeRoutes = new Map([
    ['preview', { fields: ['thread', 'text'], run: preview }],
    ['post', { fields: ['thread', 'text', 'requestId'], run: post }],
    ['dismiss', { fields: ['thread', 'seq', 'dismissed'], run: dismiss }],
  ]);

  function fail(res, error, word) {
    warn('Resident room HTTP:', error?.message);
    if (!res.headersSent) sendJson(res, 500, { error: word });
  }

  function write(req, res, route) {
    if (isForbiddenOrigin(req)) return sendJson(res, 403, { error: 'forbidden-origin' });
    readJsonBody(req, res, MAX_BODY, async text => {
      try {
        // 本文を受け取る間にトークンが再発行されたら、何もしない。
        if (!registered(req)) return refuse(res);
        const fields = readFields(text, route.fields);
        if (!fields) return sendJson(res, 400, { error: 'invalid-request' });
        await route.run(req, res, fields);
      } catch (error) { fail(res, error, 'write-failed'); }
    }, () => rejectTooLarge(req, res));
  }

  return async function handle(req, res, url) {
    try {
      // 登録を確かめる前に、記録を読まない。
      if (!registered(req)) return refuse(res);
      const name = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : '';
      const route = routes.get(name), writeRoute = writeRoutes.get(name);
      if (!route && !writeRoute) return sendJson(res, 404, { error: 'not found' });
      if (req.method !== (writeRoute ? 'POST' : 'GET')) return sendJson(res, 405, { error: 'method not allowed' });
      return writeRoute ? write(req, res, writeRoute) : await route(req, res, url);
    } catch (error) { fail(res, error, 'read-failed'); }
  };
}

module.exports = { createRoomHttp, rejectTooLarge };
