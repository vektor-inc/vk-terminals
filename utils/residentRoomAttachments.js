'use strict';
const fs = require('node:fs/promises');
const constants = require('node:fs').constants;
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { inspectImage, imageName, MAX_IMAGE_BYTES } = require('./residentRoomImageHeader');
const { decodeImage } = require('./residentRoomImageDecode');
const { kindOf } = require('./residentRoomCore');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_TOTAL = 512 * 1024 * 1024, MAX_MESSAGE = 20 * 1024 * 1024;
const MAX_REMOVAL_BYTES = 1024 * 1024;
const REMOVAL_SUFFIX = '.removal.json';
const BINDING_NAME = /^([a-f0-9-]{36})-([1-9][0-9]*)\.binding\.json$/;
const fingerprint = message => createHash('sha256').update(JSON.stringify([message.seq, message.at, message.author, message.text])).digest('hex');

/** 発言ファイルとは独立した対応表。本文の読めることを添付の健全性に依存させない。 */
function createRoomAttachments(dataDirectory, { decode = decodeImage, now = Date.now, quota = MAX_TOTAL, warn = console.warn } = {}) {
  const parent = path.join(dataDirectory, 'resident-agents'), directory = path.join(parent, 'room-attachments');
  const drafts = new Map(), publishing = new Set(), bindings = new Set(), warned = new Set();
  // 削除の途中のスレッド。周期の掃除は、その削除の記録に触れない。
  const removing = new Set();
  let chain = Promise.resolve(), decoding = Promise.resolve(), lastSweep = -Infinity;
  const serial = task => { const result = chain.then(task); chain = result.catch(() => {}); return result; };
  // 保存場所の検査。何も作らない。
  async function inspectFolder(dir) {
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (dir !== dataDirectory && (st.mode & 0o077)) || (process.getuid && st.uid !== process.getuid())) throw new Error('添付の保存場所の権限を確認してください。');
  }
  async function folder() {
    for (const dir of [dataDirectory, parent, directory]) {
      await fs.mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      await inspectFolder(dir);
    }
  }
  async function read(name, limit) {
    await folder();
    const fd = await fs.open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.nlink !== 1 || st.size > limit || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) throw new Error('unsafe attachment');
      const bytes = Buffer.alloc(Math.min(st.size + 1, limit + 1));
      let count = 0;
      while (count < bytes.length) { const r = await fd.read(bytes, count, bytes.length - count, null); if (!r.bytesRead) break; count += r.bytesRead; }
      if (count > limit || count !== st.size) throw new Error('attachment changed');
      return bytes.subarray(0, count);
    } finally { await fd.close(); }
  }
  async function json(name, limit = 65536) { return JSON.parse((await read(name, limit)).toString()); }
  async function write(name, bytes) {
    const temporary = path.join(directory, randomUUID() + '.tmp');
    let created = false;
    try {
      const fd = await fs.open(temporary, 'wx', 0o600);
      created = true;
      try { await fd.writeFile(bytes); } finally { await fd.close(); }
      await fs.rename(temporary, path.join(directory, name));
    } finally {
      if (created) await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  const bindingName = (thread, seq) => {
    if (!UUID.test(thread) || !Number.isSafeInteger(seq) || seq < 1) throw new Error('invalid attachment message');
    return `${thread}-${seq}.binding.json`;
  };
  async function usage() {
    let total = 0;
    for (const name of await fs.readdir(directory)) total += (await fs.lstat(path.join(directory, name))).size;
    return total;
  }
  const unlink = name => fs.unlink(path.join(directory, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  // 途中で失敗しても残りを続け、最初の失敗を最後に返す。
  async function attemptAll(items, task) {
    let failure = null;
    for (const item of items) { try { await task(item); } catch (error) { failure ||= error; } }
    if (failure) throw failure;
  }
  async function removeImage(id) {
    await attemptAll(['.png', '.jpeg', '.thumb', '.json'], suffix => unlink(id + suffix));
  }
  // 削除の対象を調べる読み取り。一時的な失敗は「対象でない」と扱えないため投げ、壊れた・無いファイルは飛ばす。
  function skipUnusable(error, name) {
    if (kindOf(error) === 'temporary') throw error;
    warning(name);
  }
  async function descriptors(thread, message, onError) {
    try {
      const name = bindingName(thread, message.seq);
      if (!bindings.has(name)) return [];
      const binding = await json(name);
      if (binding.fingerprint !== fingerprint(message) || !Array.isArray(binding.images) || binding.images.length > 4) return [];
      return binding.images.filter(m => UUID.test(m.id) && typeof m.name === 'string' && ['png', 'jpeg'].includes(m.format)).map(m => ({ ...m, name: imageName(m.name) }));
    } catch { onError?.(); return []; } // 添付の欠損・破損で文章の読み取りを止めない。
  }
  function warning(name) {
    if (!warned.has(name)) { warned.add(name); warn('Room attachment metadata:', name); }
  }
  function validateTransaction(transaction) {
    if (!UUID.test(transaction.thread) || transaction.binding !== bindingName(transaction.thread, transaction.seq) || !/^[a-f0-9]{64}$/.test(transaction.fingerprint) || !Array.isArray(transaction.images) || !transaction.images.length || transaction.images.length > 4 || transaction.images.some(image => !UUID.test(image.id) || image.state !== 'draft')) throw new Error('invalid transaction');
  }
  async function retract(transaction, name) {
    validateTransaction(transaction);
    // 記録は最後に消す。途中で失敗しても次の掃除で撤回をやり直す。
    let binding = null;
    try { binding = await json(transaction.binding); if (binding === null) throw new Error('invalid binding'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (binding !== null && (typeof binding !== 'object' || !/^[a-f0-9]{64}$/.test(binding.fingerprint) || !Array.isArray(binding.images) || binding.images.some(image => !image || !UUID.test(image.id)))) throw new Error('invalid binding');
    // 同じ発言番号が次の投稿に使われても、その対応表と公開の印を戻さない。
    if (binding?.fingerprint === transaction.fingerprint) {
      await fs.unlink(path.join(directory, transaction.binding)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      bindings.delete(transaction.binding);
    }
    const retained = new Set(binding && binding.fingerprint !== transaction.fingerprint ? binding.images.map(image => image.id) : []);
    for (const image of transaction.images) if (!retained.has(image.id)) await write(image.id + '.json', JSON.stringify(image));
    await fs.unlink(path.join(directory, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  // 削除の記録の対象をすべて消す。記録は、残りが無くなってから消す。
  async function erase(record) {
    await attemptAll([...record.images.map(id => ({ id })), ...record.files.map(name => ({ name }))], async ({ id, name }) => {
      if (id) { drafts.delete(id); await removeImage(id); }
      else { await unlink(name); bindings.delete(name); }
    });
    await unlink(record.thread + REMOVAL_SUFFIX);
  }
  // 中断した削除。本文があれば削除は成立していないため記録を捨て、無ければ消し直す。確かめられなければ記録を残す。
  async function resumeRemovals(threadPresence) {
    if (!threadPresence) return;
    for (const name of (await fs.readdir(directory)).filter(n => n.endsWith(REMOVAL_SUFFIX))) {
      const thread = name.slice(0, -REMOVAL_SUFFIX.length);
      if (!UUID.test(thread) || removing.has(thread)) continue;
      try {
        const record = await json(name, MAX_REMOVAL_BYTES);
        if (record.thread !== thread || !Array.isArray(record.images) || record.images.some(id => !UUID.test(id))
          || !Array.isArray(record.files) || record.files.some(file => typeof file !== 'string' || path.basename(file) !== file || !file.endsWith('.json'))) throw new Error('invalid removal');
        const presence = await threadPresence(thread);
        if (presence === 'present') await unlink(name);
        else if (presence === 'missing') await erase(record);
      } catch { warning(name); }
    }
  }
  const LIMIT_MESSAGE = '添付できるのは1発言4枚までです。';
  const QUOTA_MESSAGE = '画像の保存容量が512 MBに達しました。新しい画像は添付できません。';
  // 画像の検査と復号。保存場所には触れず、復号だけを 1 件ずつ行う。
  async function prepare(request) {
    if (!request || !(request.thread === null || (typeof request.thread === 'string' && UUID.test(request.thread)))) throw new Error(LIMIT_MESSAGE);
    const raw = request.bytes;
    if (!(raw instanceof Uint8Array) || raw.byteLength > MAX_IMAGE_BYTES) throw new Error('画像は1枚10 MBまでです。');
    const bytes = Buffer.from(raw);
    const header = inspectImage(bytes);
    const run = decoding.then(() => decode(bytes));
    decoding = run.catch(() => {});
    const decoded = await run;
    const thumbnail = Buffer.from(decoded.thumbnail, 'base64');
    if (!thumbnail.length || thumbnail.length > 2 * 1024 * 1024 || decoded.width !== header.width || decoded.height !== header.height) throw new Error('画像を読み込めませんでした。');
    return { thread: request.thread, name: imageName(request.name), bytes, header, thumbnail };
  }
  // 下書きの確定。枚数と容量は、書き込む直前の状態で確かめる。
  const publish = ({ thread, name, bytes, header, thumbnail }) => serial(async () => {
    await folder();
    const existing = [...drafts.values()].filter(meta => meta.thread === thread);
    if (existing.length >= 4) throw new Error(LIMIT_MESSAGE);
    if (existing.reduce((sum, meta) => sum + meta.size, 0) + bytes.length > MAX_MESSAGE) throw new Error('1発言の画像は合計20 MBまでです。');
    if (await usage() + bytes.length + thumbnail.length + 8192 > quota) throw new Error(QUOTA_MESSAGE);
    const id = randomUUID(), meta = { id, name, size: bytes.length, ...header, at: now(), state: 'draft' };
    try { await write(id + '.' + header.format, bytes); await write(id + '.thumb', thumbnail); await write(id + '.json', JSON.stringify(meta)); }
    catch (error) { await removeImage(id); throw error; }
    drafts.set(id, { ...meta, thread });
    return { ...meta, thumbnail: 'data:image/png;base64,' + thumbnail.toString('base64') };
  });
  return {
    // 所有権を得た相談ルームの ready の後だけ呼ぶ。参照を検査できないときは何も消さない。
    initialize: (messageMatches = null, threadPresence = null) => serial(async () => {
      if (now() - lastSweep < 60000) return;
      lastSweep = now();
      await folder();
      await resumeRemovals(threadPresence);
      const referenced = new Set();
      let names = await fs.readdir(directory);
      for (const name of names.filter(n => n.endsWith('.binding.json'))) bindings.add(name);
      // 壊れた管理ファイルが一つでもあれば、後始末も含めて削除しない。
      for (const name of names.filter(n => n.endsWith('.json') && !n.endsWith(REMOVAL_SUFFIX))) {
        try {
          const value = await json(name);
          if (name.endsWith('.transaction.json')) validateTransaction(value);
          if (UUID.test(name.slice(0, -5)) && (value.id !== name.slice(0, -5) || !['draft', 'published'].includes(value.state) || !Number.isFinite(value.at))) throw new Error('invalid metadata');
          if (name.endsWith('.binding.json') && (!Array.isArray(value.images) || value.images.some(image => !UUID.test(image.id)))) throw new Error('invalid binding');
        } catch { warning(name); return; }
      }
      // 中断した公開は、保存済み発言を照合してから確定または撤回する。
      for (const name of names.filter(n => UUID.test(n.slice(0, -17)) && n.endsWith('.transaction.json'))) {
        try {
          const transaction = await json(name);
          validateTransaction(transaction);
          if (transaction.images.some(image => publishing.has(image.id))) continue;
          if (!messageMatches) return;
          if (await messageMatches(transaction.thread, transaction.seq, transaction.fingerprint)) await fs.unlink(path.join(directory, name));
          else await retract(transaction, name);
        } catch { warning(name); return; }
      }
      names = await fs.readdir(directory);
      let checking = directory;
      try {
        for (const name of names.filter(n => n.endsWith('.binding.json'))) {
          checking = name;
          const binding = await json(name);
          if (!Array.isArray(binding.images)) throw new Error('invalid binding');
          const owner = BINDING_NAME.exec(name);
          for (const image of binding.images) {
            if (!UUID.test(image.id)) throw new Error('invalid image');
            referenced.add(image.id);
            // 所属を持たない公開済みの画像は、対応表から補う。
            if (!owner || !names.includes(image.id + '.json')) continue;
            const meta = await json(image.id + '.json');
            if (meta.state === 'published' && !meta.thread) await write(image.id + '.json', JSON.stringify({ ...meta, thread: owner[1], seq: Number(owner[2]) }));
          }
        }
        const obsolete = [];
        for (const name of names.filter(n => UUID.test(n.slice(0, -5)) && n.endsWith('.json'))) {
          checking = name;
          const id = name.slice(0, -5), meta = await json(name);
          if (!referenced.has(id) && meta.state === 'draft' && Number.isFinite(meta.at) && now() - meta.at > 86400000 && !drafts.has(id)) obsolete.push(id);
        }
        for (const id of obsolete) await removeImage(id);
        // 管理ファイルを書く前の画像と、一時書き込みも猶予後に回収する。
        for (const name of names.filter(n => /^[a-f0-9-]{36}\.(tmp|png|jpeg|thumb)$/.test(n))) {
          const id = name.slice(0, name.lastIndexOf('.'));
          if (drafts.has(id) || publishing.has(id) || referenced.has(id) || names.includes(id + '.json')) continue;
          const st = await fs.lstat(path.join(directory, name));
          if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && !(st.mode & 0o077) && (!process.getuid || st.uid === process.getuid()) && now() - st.mtimeMs > 86400000) await fs.unlink(path.join(directory, name));
        }
      } catch { warning(checking); } // 参照や所有者を確かめられない保存物は残す。
    }),
    prepare,
    publish,
    import: async request => publish(await prepare(request)),
    draftList: () => serial(async () => publishing.size ? null : Promise.all([...drafts.values()].map(async meta => {
      let thumbnail = '';
      try { thumbnail = 'data:image/png;base64,' + (await read(meta.id + '.thumb', 2 * 1024 * 1024)).toString('base64'); }
      catch { warning(meta.id + '.thumb'); }
      return { ...meta, thumbnail };
    }))),
    cancel: id => serial(async () => {
      const meta = drafts.get(id);
      if (!meta) return;
      if (publishing.has(id)) throw new Error('送信中の画像は取り消せません。');
      // 原画像を先に消す。消せなければ、縮小画像と管理情報を残して下書きを保つ。
      await unlink(id + '.' + meta.format);
      drafts.delete(id);
      // 残ったファイルは、猶予後の掃除が回収する。
      try { await removeImage(id); } catch { warning(id); }
    }),
    /**
     * スレッドの添付の削除を準備する。消す対象を確定して記録するだけで、画像・下書き・対応表は変えない。
     * 本文を消せたら commit で消し、消せなければ cancel で記録を捨てる。commit できなかった分は、掃除が記録から消し直す。
     */
    prepareRemoval: thread => serial(async () => {
      if (!UUID.test(thread)) throw new Error('invalid attachment thread');
      await folder();
      const images = new Set([...drafts].filter(([, meta]) => meta.thread === thread).map(([id]) => id));
      const files = new Set();
      const names = await fs.readdir(directory);
      for (const name of names.filter(n => n.endsWith('.transaction.json'))) {
        let transaction;
        // 壊れた記録は、どのスレッドのものか分からないため残す。
        try { transaction = await json(name); validateTransaction(transaction); } catch (error) { skipUnusable(error, name); continue; }
        if (transaction.thread !== thread) continue;
        for (const image of transaction.images) images.add(image.id);
        files.add(transaction.binding).add(name);
      }
      for (const name of names.filter(n => n.startsWith(thread + '-') && n.endsWith('.binding.json'))) {
        const binding = await json(name);
        if (!Array.isArray(binding.images) || binding.images.some(image => !UUID.test(image?.id))) throw new Error('invalid binding');
        for (const image of binding.images) images.add(image.id);
        files.add(name);
      }
      // 対応表に無い公開済みの画像は、管理情報のスレッド ID で見つける。
      for (const name of names.filter(n => UUID.test(n.slice(0, -5)) && n.endsWith('.json'))) {
        try { if ((await json(name)).thread === thread) images.add(name.slice(0, -5)); } catch (error) { skipUnusable(error, name); }
      }
      const record = { thread, images: [...images], files: [...files] };
      const recordName = thread + REMOVAL_SUFFIX;
      const empty = !record.images.length && !record.files.length;
      if (!empty) await write(recordName, JSON.stringify(record));
      removing.add(thread);
      const finish = task => serial(async () => {
        try { if (!empty) await task(); }
        finally { removing.delete(thread); }
      });
      return { commit: () => finish(() => erase(record)), cancel: () => finish(() => unlink(recordName)) };
    }),
    // 対応表を先に公開する。投稿保存が失敗したら表だけ撤回し、再送できる下書きへ戻す。
    bind: (thread, message, ids, draftThread) => serial(async () => {
      if (!Array.isArray(ids) || !ids.length || ids.length > 4 || new Set(ids).size !== ids.length || ids.some(id => !drafts.has(id) || publishing.has(id) || drafts.get(id).thread !== draftThread)) throw new Error('添付を確認できません。もう一度添付してください。');
      if (ids.reduce((sum, id) => sum + drafts.get(id).size, 0) > MAX_MESSAGE) throw new Error('画像は合計20 MBまでです。');
      for (const name of (await fs.readdir(directory)).filter(n => n.endsWith('.transaction.json'))) {
        let previous;
        try { previous = await json(name); validateTransaction(previous); }
        catch { warning(name); continue; }
        if (previous.images.some(image => ids.includes(image.id))) await retract(previous, name);
      }
      const images = ids.map(id => { const { thread: _thread, ...meta } = drafts.get(id); return meta; });
      const transaction = { thread, seq: message.seq, binding: bindingName(thread, message.seq), fingerprint: fingerprint(message), images };
      const transactionName = randomUUID() + '.transaction.json';
      await write(transactionName, JSON.stringify(transaction));
      // 対応表が失われても送信済みの画像を下書きと誤認して掃除しない。
      try {
        for (const image of images) {
          inspectImage(await read(image.id + '.' + image.format, MAX_IMAGE_BYTES));
          await write(image.id + '.json', JSON.stringify({ ...image, state: 'published', thread, seq: message.seq }));
        }
        await write(bindingName(thread, message.seq), JSON.stringify({ fingerprint: fingerprint(message), images }));
        bindings.add(bindingName(thread, message.seq));
      } catch (error) {
        try { await retract(transaction, transactionName); } catch { warning(transactionName); }
        throw error;
      }
      for (const id of ids) publishing.add(id);
      let settled = false;
      return {
        commit: () => serial(async () => {
          if (settled) return; settled = true;
          for (const id of ids) { drafts.delete(id); publishing.delete(id); }
          await fs.unlink(path.join(directory, transactionName)).catch(() => warning(transactionName));
        }),
        rollback: () => serial(async () => {
          if (settled) return;
          try { await retract(transaction, transactionName); }
          finally { settled = true; for (const id of ids) publishing.delete(id); }
        }),
      };
    }),
    // onError は、対応表を読めずに空で返したときに呼ぶ。
    async list(thread, message, onError) { return descriptors(thread, message, onError); },
    /**
     * 指定した発言の対応表の版。対応表は開かず、保存場所の検査と、ファイルの状態だけを見る。
     * 対応表の追加・書き換え・差し替え・削除・権限の変更があると値が変わる。確かめられないときは null。
     */
    async stamp(thread, seqs) {
      try {
        const known = seqs.map(seq => [seq, bindingName(thread, seq)]).filter(([, name]) => bindings.has(name));
        if (!known.length) return '';
        // フォルダの権限の変更は、中のファイルの状態に表れないため、ここで確かめる。
        for (const dir of [dataDirectory, parent, directory]) await inspectFolder(dir);
        const parts = [];
        for (const [seq, name] of known) {
          const st = await fs.lstat(path.join(directory, name), { bigint: true });
          parts.push([seq, st.dev, st.ino, st.mode, st.nlink, st.uid, st.size, st.mtimeNs, st.ctimeNs].join(':'));
        }
        return parts.join(' ');
      } catch { return null; }
    },
    async resident(thread, message) {
      return Promise.all((await descriptors(thread, message)).map(async (meta, index) => {
        try { await read(meta.id + '.' + meta.format, MAX_IMAGE_BYTES); return { number: index + 1, name: meta.name, path: path.join(directory, meta.id + '.' + meta.format) }; }
        catch { return { number: index + 1, name: meta.name, missing: true }; }
      }));
    },
    async image(thread, message, id, full) {
      const meta = (await descriptors(thread, message)).find(m => m.id === id);
      if (!meta) return { ok: false, missing: true };
      try {
        if (!full) inspectImage(await read(id + '.' + meta.format, MAX_IMAGE_BYTES));
        const bytes = await read(id + (full ? '.' + meta.format : '.thumb'), full ? MAX_IMAGE_BYTES : 2 * 1024 * 1024);
        if (full) inspectImage(bytes);
        return { ok: true, data: `data:image/${full ? meta.format : 'png'};base64,${bytes.toString('base64')}` };
      } catch (error) { return { ok: false, missing: error.code === 'ENOENT' }; }
    },
  };
}
module.exports = { createRoomAttachments, fingerprint };
