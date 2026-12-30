'use strict';
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { isValidModelForEngine } = require('../renderer/claudeModel');

// 保存可能な項目だけを取り出し、未知の形を境界で拒否する。
function normalize(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { id, engine, model, name, role, persona, knowledge } = value;
  if (![id, model, name, role, persona].every(v => typeof v === 'string') || !id ||
      !['claude', 'codex'].includes(engine) || !Array.isArray(knowledge)) return null;
  if (model && !isValidModelForEngine(engine, model)) return null;
  const items = [];
  for (const item of knowledge) {
    if (!item || !['name', 'path', 'when'].every(k => typeof item[k] === 'string') || typeof item.alwaysRead !== 'boolean') return null;
    if (!path.isAbsolute(item.path)) return null;
    items.push({ name: item.name, path: item.path, when: item.when, alwaysRead: item.alwaysRead });
  }
  return { id, engine, model, name: name.trim(), role, persona, knowledge: items };
}
function nameError(agent, agents) {
  const name = agent.name.trim();
  if (!name) return '名前を入力してください。';
  if (agents.some(a => a.id !== agent.id && a.name.trim().toLowerCase() === name.toLowerCase())) return `『${name}』はすでに使われています。別の名前にしてください。`;
  return '';
}
function copyName(name, agents) {
  const base = `${name.trim()} のコピー`;
  let candidate = base;
  let index = 2;
  while (nameError({ id: '', name: candidate }, agents)) candidate = `${base} ${index++}`;
  return candidate;
}
// 画面の一覧が持つ定義の控えを古いままにしないための知らせ。読めた定義が前回読めたときから変わったか、読めない状態から読めたときに知らせる。
// 読めなくなったことは知らせない（画面がエラー表示に変わり、動いているペインをカードから開けなくなるため）。
// 同じ処理の中で重なった知らせは1回にまとめ、読み取りを含む処理が終わってから送る。
function createDefinitionsNotice(send) {
  let seen; // 最後に読めた定義
  let failed = false; // 直前の読み取りがエラーか
  let pending = false;
  let requested = false;
  function schedule() {
    if (pending) return;
    pending = true;
    setImmediate(() => {
      const wanted = requested || !failed; // 送る前に読めなくなった読み取りの知らせは送らない。読めたら改めて知らせる。
      pending = false;
      requested = false;
      if (wanted) send();
    });
  }
  // 保存・削除の知らせ。読み取りの結果によらず送る。
  function request() {
    requested = true;
    schedule();
  }
  function observe(state) {
    if (state.error) { failed = true; return; }
    const current = JSON.stringify(state.agents);
    const changed = failed || (seen !== undefined && current !== seen);
    seen = current;
    failed = false;
    if (changed) schedule();
  }
  return { observe, request };
}
function createStore(directory, { onRead = () => {} } = {}) {
  const file = path.join(directory, 'resident-agents.json');
  // 読み取りの結果は、必ず onRead にも渡す（読み取りの失敗を、どの入口で見つけても同じ処理へ渡すため）。
  function read() {
    const state = readFile();
    try { onRead(state); } catch (_) { /* 通知の失敗で、読み取りを失敗にしない */ }
    return state;
  }
  function readFile() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || data.version !== 1 || !Array.isArray(data.agents)) throw new Error('invalid resident agents');
      const agents = [];
      for (const value of data.agents) {
        const agent = normalize(value);
        if (!agent || nameError(agent, agents) || agents.some(a => a.id === agent.id)) throw new Error('invalid resident agent');
        agents.push(agent);
      }
      return { agents, error: '' };
    } catch (error) {
      return { agents: [], error: error.code === 'ENOENT' ? '' : '定義を読み込めませんでした。ファイルを確認してください。' };
    }
  }
  function write(agents) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, agents }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  function mutate(value, remove = false) {
    const state = read();
    if (state.error) return { ok: false, error: state.error };
    try {
      if (remove) {
        write(state.agents.filter(a => a.id !== value));
        return { ok: true };
      }
      const agent = normalize(value);
      const error = agent && nameError(agent, state.agents);
      if (!agent || error) return { ok: false, error: error || '入力の形式を確認してください。', field: error ? 'name' : null };
      const agents = state.agents.slice();
      const index = agents.findIndex(a => a.id === agent.id);
      if (index < 0) agents.push(agent); else agents[index] = agent;
      write(agents);
      const missing = agent.knowledge.map(k => {
        try { const stat = fs.statSync(k.path); return !stat.isFile() && !stat.isDirectory(); }
        catch { return true; }
      });
      return { ok: true, agent, missing };
    } catch { return { ok: false, error: '保存できませんでした。保存先を確認してください。' }; }
  }
  // 最新の一覧で重複を除き、全件を一度の原子的置換で追加する。
  function addMany(values, { beforeWrite = () => {} } = {}) {
    const state = read();
    if (state.error) return { ok: false, error: state.error, errorCode: 'read_failed' };
    try {
      const agents = state.agents.slice();
      const added = [];
      for (const value of values) {
        const agent = normalize({ ...value, id: randomUUID() });
        if (!agent || !agent.name) throw new Error('Invalid member');
        if (agents.some(a => a.name.trim().toLowerCase() === agent.name.toLowerCase())) continue;
        agents.push(agent); added.push(agent);
      }
      if (added.length) {
        beforeWrite(added);
        write(agents);
      }
      return { ok: true, agents, added };
    } catch { return { ok: false, error: '保存できませんでした。保存先を確認してください。', errorCode: 'save_failed' }; }
  }
  return { read, save: value => mutate(value), remove: id => mutate(id, true), addMany };
}
module.exports = { normalize, nameError, copyName, createStore, createDefinitionsNotice };
