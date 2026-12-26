'use strict';
// 相談ルーム（#734）の発言の保存の入口。スレッドごとに 1 ファイル（<データフォルダ>/resident-agents/room-<スレッド ID>.json、本人だけが読める 0600）と、
// そのスレッドの要約と宛先別の未読の写し（room-<スレッド ID>.index.json）、相談ルームの所有権のロックファイル（room-owner.lock）を扱う。
//   - 置き場は、定義の運用記録・起動票・引き継ぎの要点と同じフォルダ。名前が room- で始まるため、定義の記録（<64 桁の鍵>.json）・起動票・要点・預かった文の掃除の対象にならない。
//   - 本文の解析・保存の準備（検査・直列化・一時ファイルの書き込み）・要約の再構築（utils/residentRoomCore.js）は、同時に動かす数を制限したワーカースレッド（utils/residentRoomWorker.js）で行い、結果を非同期で返す。
//     公開（一時ファイルの名前の付け替え）は、準備が終わったあとに本体で、呼び出し側の確認（guard）を通した直後に、待たずに行う。確認が通らなければ、何も公開せず一時ファイルを片付ける。
//     アプリの本体（端末の入出力）は、大きなスレッドの保存や要約の再構築の間も止まらない。ワーカーを作れないとき・無効にしたときは、同じ処理を本体で行う。
//   - 発言と配達の状態の正は、スレッドのファイル。要約は、一覧と周期の配達が本文を読まずに済むようにする写しで、更新したスレッドの分だけを書く。
//   - 所有権: 二重起動（#455）でも、相談ルームの記録を書くのは 1 つの起動だけにする。専用のロックファイルを SQLite の排他トランザクションで握り続ける
//     （待たずに取れる・プロセスが終了すれば OS が自動で放す・子プロセスへ受け継がれない）。取れなかった起動は、相談ルームを使わない。
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { trustedResidentFolder } = require('./residentHandoffFiles');
const core = require('./residentRoomCore');

const LOCK_NAME = 'room-owner.lock';
// ワーカーの数（同時に動かす保存・読み込みの上限）。
const MAX_WORKERS = 2;
const WORKER_FILE = path.join(__dirname, 'residentRoomWorker.js');

/**
 * @param {string} dataDirectory アプリのデータフォルダ
 * @param {{worker?: boolean, workers?: number}} [options] worker を false にすると、ワーカーを使わず本体で処理する
 */
function createRoomFiles(dataDirectory, { worker = true, workers = MAX_WORKERS } = {}) {
  const folder = () => trustedResidentFolder(dataDirectory);
  let ownership = null; // 所有権を握っている SQLite 接続
  const inline = worker ? null : core.createRoomCore(dataDirectory);
  const publisher = inline || core.createRoomCore(dataDirectory); // 名前の付け替え（公開）と一時ファイルの片付けは、待たずに終わる処理のため、本体で行う
  const pool = []; // { worker, busy: job|null }
  const queue = [];
  const pending = new Set();
  let serial = 0;
  let closed = false;

  const failure = ({ message, code, kind }) => Object.assign(new Error(message), { code, kind });

  function settle(slot, message) {
    const job = slot.busy;
    if (!job || job.id !== message.id) return;
    slot.busy = null;
    slot.worker.unref();
    if (message.ok) job.resolve(message.value); else job.reject(failure(message.error));
    pump();
  }
  function lose(slot, error) {
    const job = slot.busy;
    slot.busy = null;
    const index = pool.indexOf(slot);
    if (index >= 0) pool.splice(index, 1);
    if (job) job.reject(Object.assign(error, { kind: 'temporary' }));
    pump();
  }
  function spawn() {
    const thread = new Worker(WORKER_FILE, { workerData: { dataDirectory } });
    const slot = { worker: thread, busy: null };
    thread.on('message', message => settle(slot, message));
    thread.on('error', error => lose(slot, error));
    thread.on('exit', () => lose(slot, new Error('room worker stopped')));
    thread.unref(); // 依頼を処理している間だけ参照する（待機中のワーカーが、プロセスの終了を妨げない）
    pool.push(slot);
    return slot;
  }
  function pump() {
    while (queue.length) {
      let slot = pool.find(item => !item.busy);
      if (!slot && pool.length < workers) {
        try { slot = spawn(); } catch (error) { queue.shift().reject(Object.assign(error, { kind: 'temporary' })); continue; }
      }
      if (!slot) return;
      const job = queue.shift();
      slot.busy = job;
      slot.worker.ref();
      slot.worker.postMessage({ id: job.id, op: job.op, args: job.args });
    }
  }
  function run(op, args) {
    if (inline) return new Promise((resolve, reject) => setImmediate(() => { try { resolve(inline[op](...args)); } catch (error) { reject(error); } }));
    if (closed) return Promise.reject(Object.assign(new Error('room storage closed'), { kind: 'temporary' }));
    const promise = new Promise((resolve, reject) => { queue.push({ id: ++serial, op, args, resolve, reject }); pump(); });
    pending.add(promise);
    const done = () => pending.delete(promise);
    promise.then(done, done);
    return promise;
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
    /** 一覧と未読の索引を読む。置き場を確かめられなければ拒否。@returns {Promise<{threads: object[], corrupt: string[], temporary: string[], rebuilt: number}>} */
    loadIndex() { return run('loadIndex', []); },
    /** 1 つのスレッドの要約を読み直す。 */
    loadOne(id) { return run('loadOne', [id]); },
    /** 1 つのスレッドの本文を読む。拒否されたとき、error.kind は missing・corrupt・temporary のどれか。 */
    read(id) { return run('read', [id]); },
    /**
     * スレッドを保存して、そのスレッドの要約を書く。上限を超えるときは code: 'too-large' で拒否（何も書かない）。保存後の要約を返す。
     * 検査・直列化・一時ファイルの書き込みはワーカーで行い、公開（名前の付け替え）は、準備が終わったあとの本体で、guard を確かめた直後に待たずに行う。
     * guard が true を返さなければ、一時ファイルを片付けて、code: 'guard-rejected' で拒否する（何も公開しない）。
     */
    async save(thread, options) {
      const prepared = await run('prepare', [thread, { reserve: !!(options && options.reserve) }]);
      try {
        if (options && typeof options.guard === 'function' && options.guard() !== true) throw Object.assign(new Error('room save guard rejected'), { code: 'guard-rejected' });
        return publisher.publish(prepared);
      } catch (error) { publisher.discard(prepared); throw error; }
    },
    /** 1 つのスレッドのファイル（本文・要約・書きかけの一時ファイル）を消す。数個の削除だけなので、本体で行う。消せなければ例外。 */
    async remove(id) { publisher.remove(id); },
    /** スレッドの要約を作る（本文は変えない）。大きなスレッドでも本体を止めないよう、ワーカーで行う。 */
    summarize(thread) { return run('summarize', [thread]); },
    /** 置き場を使えるか（作れて、信頼できるか）。 */
    canUse() { try { folder(); return true; } catch (_) { return false; } },
    /** 受け付けた保存と読み込みがすべて終わるのを待ち、ワーカーを止める（アプリの終了時）。 */
    async close() {
      closed = true;
      await Promise.allSettled([...pending]);
      for (const slot of [...pool]) { try { await slot.worker.terminate(); } catch (_) { /* すでに止まっている */ } }
    },
  };
}

module.exports = { createRoomFiles, validateThread: core.validateThread, MAX_TITLE_CHARS: core.MAX_TITLE_CHARS, THREAD_ID: core.THREAD_ID, MAX_MESSAGES: core.MAX_MESSAGES, summarize: core.summarize, RESERVE_BASE_BYTES: core.RESERVE_BASE_BYTES, RESERVE_PER_OPEN_BYTES: core.RESERVE_PER_OPEN_BYTES, MAX_READ_BYTES: core.MAX_READ_BYTES, MAX_WRITE_BYTES: core.MAX_WRITE_BYTES };
