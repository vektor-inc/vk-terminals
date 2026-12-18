'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');

const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.markdown', '.rst', '.csv', '.json', '.yaml', '.yml', '.toml']);
const MAX_KNOWLEDGE_BYTES = 128 * 1024;
const MAX_KNOWLEDGE_ENTRIES = 1024;
const MAX_KNOWLEDGE_DEPTH = 16;

/** 常時知識を上限内で読む。リンク・特殊ファイルは開かず、未読の場所を残す。 */
function collectKnowledge(root, limits = {}) {
  let remaining = limits.maxBytes ?? MAX_KNOWLEDGE_BYTES;
  let entries = limits.maxEntries ?? MAX_KNOWLEDGE_ENTRIES;
  const initialEntries = entries;
  const maxDepth = limits.maxDepth ?? MAX_KNOWLEDGE_DEPTH;
  const documents = [];
  const unread = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  function visit(file, depth) {
    if (entries-- <= 0 || depth > maxDepth) { unread.push(file); return; }
    let descriptor;
    try {
      const stat = fs.lstatSync(file);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        // readdir 全件の配列を作らず、項目数の上限で探索そのものを止める。
        const dir = fs.opendirSync(file);
        const names = [];
        let overflow = false;
        try {
          let entry;
          while ((entry = dir.readSync())) {
            if (names.length >= entries) { overflow = true; break; }
            names.push(entry.name);
          }
        } finally { dir.closeSync(); }
        if (overflow) { unread.push(file); return; }
        names.sort();
        for (const name of names) visit(path.join(file, name), depth + 1);
        return;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) { unread.push(file); return; }
      if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) { unread.push(file); return; }
      if (stat.size > remaining) { unread.push(file); return; }
      // lstat 後の差し替えでも FIFO やリンクに追従して停止しない。
      descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      const opened = fs.fstatSync(descriptor);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > remaining) { unread.push(file); return; }
      const buffer = Buffer.alloc(Math.min(remaining + 1, opened.size + 1));
      let length = 0;
      while (length < buffer.length) {
        const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > remaining || length > opened.size) { unread.push(file); return; }
      const text = decoder.decode(buffer.subarray(0, length));
      if (text.includes('\0')) { unread.push(file); return; }
      remaining -= length;
      documents.push({ path: file, text });
    } catch { unread.push(file); }
    finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  }
  visit(root, 0);
  return { documents, unread: [...new Set(unread)], entries: initialEntries - Math.max(0, entries), bytes: (limits.maxBytes ?? MAX_KNOWLEDGE_BYTES) - remaining };
}

/** 定義の文章をそのままファイルへ渡すための指示文を作る。 */
function buildResidentInstructions(agent, agents, limits = {}) {
  const sections = [`# 常駐エージェント\n名前: ${agent.name}\n\n## 役割\n${agent.role}\n\n## ペルソナ\n${agent.persona}`,
    '## 知識\n次の「読むべき場面」に当たるときは、記載された場所を読んでから応答すること。'];
  let remaining = limits.maxBytes ?? MAX_KNOWLEDGE_BYTES;
  let remainingEntries = limits.maxEntries ?? MAX_KNOWLEDGE_ENTRIES;
  for (const item of agent.knowledge) {
    sections.push(`名前: ${item.name}\n場所: ${JSON.stringify(item.path)}\n読むべき場面: ${item.when}`);
    if (!item.alwaysRead) continue;
    if (remainingEntries-- <= 0) { sections.push(`最初に読むこと: ${JSON.stringify(item.path)}（知識一覧の上限）`); continue; }
    const collected = collectKnowledge(item.path, { ...limits, maxBytes: remaining, maxEntries: remainingEntries });
    remaining -= collected.bytes;
    remainingEntries = Math.max(0, remainingEntries - collected.entries);
    for (const document of collected.documents) sections.push(`### 常時知識: ${JSON.stringify(document.path)}\n${document.text}`);
    for (const file of collected.unread) sections.push(`最初に読むこと: ${JSON.stringify(file)}（上限超過、未対応形式、または読み込み不可）`);
  }
  sections.push('## ほかの常駐エージェント');
  for (const other of agents) if (other.id !== agent.id) sections.push(`名前: ${other.name}\n役割: ${other.role}`);
  return sections.join('\n\n') + '\n';
}

module.exports = { collectKnowledge, buildResidentInstructions, MAX_KNOWLEDGE_BYTES, MAX_KNOWLEDGE_ENTRIES };
