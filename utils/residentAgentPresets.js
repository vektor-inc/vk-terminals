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
  });
}
function validateResidentAgentPresets(value, warn = () => {}) {
  // 任意項目の省略時は警告せず、不正な一覧だけ位置と固定の理由を一度伝える。
  if (value === undefined) return null;
  let location = 'residentAgentPresets';
  let reason = 'Expected an object';
  function requireValid(valid, field, description) {
    location = field; reason = description;
    if (!valid) throw new Error('Invalid preset');
  }
  try {
    requireValid(value && typeof value === 'object' && !Array.isArray(value), location, reason);
    for (const [key, max] of [['id', 80], ['buttonLabel', 120], ['groupLabel', 120]]) {
      requireValid(text(value[key], max, false, true) && (key !== 'id' || /^[a-zA-Z0-9_-]+$/.test(value[key])), key, 'Invalid text, length or control character');
    }
    requireValid(safePath(value.knowledgeRoot), 'knowledgeRoot', 'Expected a safe absolute directory path');
    requireValid(Array.isArray(value.agents) && value.agents.length > 0 && value.agents.length <= 32, 'agents', 'Expected 1 to 32 members');
    location = 'knowledgeRoot'; reason = 'Knowledge root is missing, linked, special or unreadable';
    const rootStat = inspect(value.knowledgeRoot, true);
    if (!rootStat) throw new Error('Missing root');
    const knowledgeRoot = fs.realpathSync(value.knowledgeRoot);
    const names = new Set();
    const agents = value.agents.map((agent, index) => {
      const base = `agents[${index}]`;
      requireValid(agent && typeof agent === 'object' && !Array.isArray(agent), base, 'Expected a member object');
      for (const [key, max, multiline, required] of [['name', 120, false, true], ['role', 4000, true, false], ['persona', 16000, true, false]]) {
        requireValid(text(agent[key], max, multiline, required), `${base}.${key}`, 'Invalid text, length or control character');
      }
      requireValid(Array.isArray(agent.knowledge) && agent.knowledge.length <= 32, `${base}.knowledge`, 'Expected at most 32 knowledge entries');
      const name = agent.name.trim().toLowerCase();
      requireValid(!names.has(name), `${base}.name`, 'Duplicate member name');
      names.add(name);
      agent.knowledge.forEach((item, knowledgeIndex) => {
        const field = `${base}.knowledge[${knowledgeIndex}]`;
        requireValid(item && text(item.name, 120) && text(item.when, 4000, true) && typeof item.alwaysRead === 'boolean', field, 'Invalid knowledge fields');
        location = field; reason = 'Knowledge path is linked, outside root, special, unreadable, oversized or not Markdown';
        checkKnowledge(knowledgeRoot, item.path);
      });
      const normalized = normalize({ ...agent, id: `preset-${index}`, engine: 'claude', model: '' });
      requireValid(normalized, base, 'Invalid member');
      return normalized;
    });
    return { id: value.id, buttonLabel: value.buttonLabel, groupLabel: value.groupLabel, knowledgeRoot, rootDevice: rootStat.dev, rootInode: rootStat.ino, agents };
  } catch (error) {
    const knowledgeReasons = ['Unsafe knowledge path', 'Invalid knowledge root', 'Invalid Markdown path', 'Knowledge outside root', 'Knowledge too large', 'Unreadable knowledge', 'Knowledge changed'];
    if (knowledgeReasons.includes(error.message)) reason = error.message;
    // 入力本文・パス・例外のメッセージはログへ渡さない。
    warn(`residentAgentPresets disabled at ${location}: ${reason}`);
    return null;
  }
}
function describePresets(presets) {
  return presets ? { id: presets.id, buttonLabel: presets.buttonLabel, groupLabel: presets.groupLabel, agents: presets.agents.map(({ name }) => ({ name })) } : null;
}
function registerPresets({ presets, id, store, files, reconcile, notify }) {
  if (!presets || id !== presets.id) return { ok: false };
  let missingByAgent;
  try { missingByAgent = revalidate(presets); }
  catch { return { ok: false, error: 'アプリを再起動してから、もう一度お試しください。ボタンが表示されない場合は、「追加」から1人ずつ登録してください。' }; }
  try {
    const result = store.addMany(presets.agents, { beforeWrite(added) {
      // 全員の停止記録が揃うまで定義を公開しない。失敗時も UUID を再利用せず、残った記録を別の登録へ適用しない。
      for (const agent of added) files.save({ version: 1, id: agent.id, engine: agent.engine,
        stopped: true, status: 'stopped', termId: null, conversationId: null, failures: 0,
        error: '', definitionHash: '' });
    } });
    if (result.ok && result.added.length) { reconcile(); notify(); }
    if (!result.ok && result.errorCode === 'save_failed') return { ...result, error: '保存先の空き容量と書き込み権限を確認して、もう一度お試しください。' };
    const missingNames = new Set(presets.agents.filter((_, index) => missingByAgent[index]).map(agent => agent.name.trim().toLowerCase()));
    return { ...result, missing: Boolean(result.ok && result.added.some(agent => missingNames.has(agent.name.trim().toLowerCase()))) };
  } catch { return { ok: false }; }
}
module.exports = { validateResidentAgentPresets, describePresets, registerPresets };
