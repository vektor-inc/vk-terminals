'use strict';
const fs = require('node:fs/promises');
const constants = require('node:fs').constants;
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { inspectImage, imageName, MAX_IMAGE_BYTES } = require('./residentRoomImageHeader');
const { decodeImage } = require('./residentRoomImageDecode');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_TOTAL = 512 * 1024 * 1024, MAX_MESSAGE = 20 * 1024 * 1024;
const fingerprint = message => createHash('sha256').update(JSON.stringify([message.seq, message.at, message.author, message.text])).digest('hex');

/** 発言ファイルとは独立した対応表。本文の読めることを添付の健全性に依存させない。 */
function createRoomAttachments(dataDirectory, { decode = decodeImage, now = Date.now, quota = MAX_TOTAL } = {}) {
  const parent = path.join(dataDirectory, 'resident-agents'), directory = path.join(parent, 'room-attachments');
  const drafts = new Map(), publishing = new Set(), bindings = new Set();
  let chain = Promise.resolve(), initialized = false, lastSweep = -Infinity;
  const serial = task => { const result = chain.then(task); chain = result.catch(() => {}); return result; };
  async function folder() {
    for (const dir of [dataDirectory, parent, directory]) {
      await fs.mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const st = await fs.lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || (dir !== dataDirectory && (st.mode & 0o077)) || (process.getuid && st.uid !== process.getuid())) throw new Error('添付の保存場所の権限を確認してください。');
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
  async function json(name) { return JSON.parse((await read(name, 65536)).toString()); }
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
  async function removeImage(id) {
    for (const suffix of ['.png', '.jpeg', '.thumb', '.json']) await fs.unlink(path.join(directory, id + suffix)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  async function descriptors(thread, message) {
    try {
      const name = bindingName(thread, message.seq);
      if (!bindings.has(name)) return [];
      const binding = await json(name);
      if (binding.fingerprint !== fingerprint(message) || !Array.isArray(binding.images) || binding.images.length > 4) return [];
      return binding.images.filter(m => UUID.test(m.id) && typeof m.name === 'string' && ['png', 'jpeg'].includes(m.format)).map(m => ({ ...m, name: imageName(m.name) }));
    } catch { return []; } // 添付の欠損・破損で文章の読み取りを止めない。
  }
  return {
    // 所有権を得た相談ルームの ready の後だけ呼ぶ。参照を検査できないときは何も消さない。
    initialize: () => serial(async () => {
      if (initialized && now() - lastSweep < 60000) return;
      lastSweep = now();
      await folder();
      const referenced = new Set();
      const names = await fs.readdir(directory);
      for (const name of names.filter(n => n.endsWith('.binding.json'))) bindings.add(name);
      try {
        for (const name of names.filter(n => n.endsWith('.binding.json'))) {
          const binding = await json(name);
          if (!Array.isArray(binding.images)) return;
          for (const image of binding.images) { if (!UUID.test(image.id)) return; referenced.add(image.id); }
        }
        const obsolete = [];
        for (const name of names.filter(n => UUID.test(n.slice(0, -5)) && n.endsWith('.json'))) {
          const id = name.slice(0, -5), meta = await json(name);
          if (!referenced.has(id) && meta.state === 'draft' && Number.isFinite(meta.at) && now() - meta.at > 86400000 && !drafts.has(id)) obsolete.push(id);
        }
        for (const id of obsolete) await removeImage(id);
        initialized = true;
      } catch { /* 参照や所有者を確かめられない保存物は残す。 */ }
    }),
    import: request => serial(async () => {
      await folder();
      const existing = [...drafts.values()].filter(meta => meta.thread === request?.thread);
      if (!request || !(request.thread === null || (typeof request.thread === 'string' && UUID.test(request.thread))) || existing.length >= 4) throw new Error('添付できるのは1発言4枚までです。');
      const raw = request.bytes;
      if (!(raw instanceof Uint8Array) || raw.byteLength > MAX_IMAGE_BYTES) throw new Error('画像は1枚10 MBまでです。');
      const bytes = Buffer.from(raw);
      const header = inspectImage(bytes);
      const previous = existing.reduce((sum, meta) => sum + meta.size, 0);
      if (previous + bytes.length > MAX_MESSAGE) throw new Error('1発言の画像は合計20 MBまでです。');
      if (await usage() + bytes.length > quota) throw new Error('画像の保存容量が512 MBに達しました。新しい画像は添付できません。');
      const decoded = await decode(bytes);
      const thumbnail = Buffer.from(decoded.thumbnail, 'base64');
      if (!thumbnail.length || thumbnail.length > 2 * 1024 * 1024 || decoded.width !== header.width || decoded.height !== header.height) throw new Error('画像を読み込めませんでした。');
      const id = randomUUID(), meta = { id, name: imageName(request.name), size: bytes.length, ...header, at: now(), state: 'draft' };
      if (await usage() + bytes.length + thumbnail.length + 8192 > quota) throw new Error('画像の保存容量が512 MBに達しました。新しい画像は添付できません。');
      try { await write(id + '.' + header.format, bytes); await write(id + '.thumb', thumbnail); await write(id + '.json', JSON.stringify(meta)); }
      catch (error) { await removeImage(id); throw error; }
      drafts.set(id, { ...meta, thread: request.thread });
      return { ...meta, thumbnail: 'data:image/png;base64,' + thumbnail.toString('base64') };
    }),
    cancel: id => serial(async () => { if (!drafts.has(id)) return; if (publishing.has(id)) throw new Error('送信中の画像は取り消せません。'); await removeImage(id); drafts.delete(id); }),
    // 対応表を先に公開する。投稿保存が失敗したら表だけ撤回し、再送できる下書きへ戻す。
    bind: (thread, message, ids, draftThread) => serial(async () => {
      if (!Array.isArray(ids) || !ids.length || ids.length > 4 || new Set(ids).size !== ids.length || ids.some(id => !drafts.has(id) || publishing.has(id) || drafts.get(id).thread !== draftThread)) throw new Error('添付を確認できません。もう一度添付してください。');
      if (ids.reduce((sum, id) => sum + drafts.get(id).size, 0) > MAX_MESSAGE) throw new Error('画像は合計20 MBまでです。');
      const images = ids.map(id => { const { thread: _thread, ...meta } = drafts.get(id); return meta; });
      // 対応表が失われても送信済みの画像を下書きと誤認して掃除しない。
      try {
        for (const image of images) {
          inspectImage(await read(image.id + '.' + image.format, MAX_IMAGE_BYTES));
          await write(image.id + '.json', JSON.stringify({ ...image, state: 'published' }));
        }
        await write(bindingName(thread, message.seq), JSON.stringify({ fingerprint: fingerprint(message), images }));
        bindings.add(bindingName(thread, message.seq));
      } catch (error) {
        for (const image of images) await write(image.id + '.json', JSON.stringify(image));
        throw error;
      }
      for (const id of ids) publishing.add(id);
      let settled = false;
      return {
        commit() { if (settled) return; settled = true; for (const id of ids) { drafts.delete(id); publishing.delete(id); } },
        rollback: () => serial(async () => { if (settled) return; await fs.unlink(path.join(directory, bindingName(thread, message.seq))); bindings.delete(bindingName(thread, message.seq)); for (const image of images) await write(image.id + '.json', JSON.stringify(image)); settled = true; for (const id of ids) publishing.delete(id); }),
      };
    }),
    async list(thread, message) { return descriptors(thread, message); },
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
