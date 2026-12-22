'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { normalize } = require('./residentAgents');
const { collectKnowledge, MAX_KNOWLEDGE_BYTES } = require('./residentAgentInstructions');

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
function text(value, max, multiline = false, required = false) {
  return typeof value === 'string' && value.length <= max && (!required || value.trim()) &&
    !CONTROL.test(multiline ? value.replace(/[\n\r\t]/g, '') : value);
}
function safePath(value) {
  return text(value, 4096, false, true) && path.isAbsolute(value) && !value.split(/[\\/]/).includes('..');
}
// 途中のフォルダも調べ、リンクや通常ファイル以外を辿らない。
function inspect(file, directory = false) {
  const parts = path.resolve(file).slice(path.parse(file).root.length).split(path.sep);
  let current = path.parse(file).root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (stat.isSymbolicLink() || ((i < parts.length - 1 || directory) ? !stat.isDirectory() : !stat.isFile())) throw new Error('Unsafe knowledge path');
    if (i === parts.length - 1) return stat;
  }
  throw new Error('Invalid knowledge root');
}
function checkKnowledge(root, file) {
  if (!safePath(file) || !['.md', '.markdown'].includes(path.extname(file).toLowerCase())) throw new Error('Invalid Markdown path');
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) throw new Error('Knowledge outside root');
  const stat = inspect(file);
  if (!stat) return true;
  if (stat.size > MAX_KNOWLEDGE_BYTES) throw new Error('Knowledge too large');
  // 既存の上限付き読み込みで、リンク差し替え・特殊ファイル・不正な文字も拒否する。
  const result = collectKnowledge(file);
  if (result.unread.length || result.documents.length !== 1) throw new Error('Unreadable knowledge');
  if (fs.realpathSync(file) !== path.resolve(file)) throw new Error('Knowledge changed');
  return false;
}
function revalidate(presets) {
  const stat = inspect(presets.knowledgeRoot, true);
  if (!stat || stat.dev !== presets.rootDevice || stat.ino !== presets.rootInode) throw new Error('Knowledge root changed');
  return presets.agents.map(agent => {
    // some の短絡評価で後続の検証を省かない。
    const missing = agent.knowledge.map(k => checkKnowledge(presets.knowledgeRoot, k.path));
    return missing.some(Boolean);
  }).some(Boolean);
}
function validateResidentAgentPresets(value) {
  try {
    if (!value || !text(value.id, 80, false, true) || !/^[a-zA-Z0-9_-]+$/.test(value.id) ||
        !text(value.buttonLabel, 120, false, true) || !text(value.groupLabel, 120, false, true) || !safePath(value.knowledgeRoot) ||
        !Array.isArray(value.agents) || !value.agents.length || value.agents.length > 32) return null;
    const rootStat = inspect(value.knowledgeRoot, true);
    if (!rootStat) return null;
    const knowledgeRoot = fs.realpathSync(value.knowledgeRoot);
    const names = new Set();
    const agents = value.agents.map((agent, index) => {
      if (!agent || !text(agent.name, 120, false, true) || !text(agent.role, 4000, true) || !text(agent.persona, 16000, true) ||
          !Array.isArray(agent.knowledge) || agent.knowledge.length > 32) throw new Error('Invalid member');
      const name = agent.name.trim().toLowerCase();
      if (names.has(name)) throw new Error('Duplicate member');
      names.add(name);
      for (const item of agent.knowledge) {
        if (!item || !text(item.name, 120) || !text(item.when, 4000, true) || typeof item.alwaysRead !== 'boolean') throw new Error('Invalid knowledge');
        checkKnowledge(knowledgeRoot, item.path);
      }
      const normalized = normalize({ ...agent, id: `preset-${index}`, engine: 'claude', model: '' });
      if (!normalized) throw new Error('Invalid member');
      return normalized;
    });
    return { id: value.id, buttonLabel: value.buttonLabel, groupLabel: value.groupLabel, knowledgeRoot, rootDevice: rootStat.dev, rootInode: rootStat.ino, agents };
  } catch { return null; }
}
function describePresets(presets) {
  return presets ? { id: presets.id, buttonLabel: presets.buttonLabel, groupLabel: presets.groupLabel, agents: presets.agents.map(({ name }) => ({ name })) } : null;
}
function registerPresets({ presets, id, store, files, reconcile, notify }) {
  try {
    if (!presets || id !== presets.id) throw new Error('Invalid preset ID');
    const missing = revalidate(presets);
    const result = store.addMany(presets.agents, { beforeWrite(added) {
      // 全員の停止記録が揃うまで定義を公開しない。失敗時も UUID を再利用せず、残った記録を別の登録へ適用しない。
      for (const agent of added) files.save({ version: 1, id: agent.id, engine: agent.engine,
        stopped: true, status: 'stopped', termId: null, conversationId: null, failures: 0,
        error: '', definitionHash: '' });
    } });
    if (result.ok && result.added.length) { reconcile(); notify(); }
    return { ...result, missing };
  } catch { return { ok: false, error: '定義または知識の場所を確認してください。' }; }
}
module.exports = { validateResidentAgentPresets, describePresets, registerPresets };
