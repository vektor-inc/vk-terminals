'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { listProcessTable, isSameProcessStart } = require('./agentLifecycle');
const { residentError } = require('./residentAgentErrors');
const { randomUUID } = require('node:crypto');
const { agentKey, atomicWrite, createResidentFiles, readPrivateJson } = require('./residentAgentFiles');
const { buildResidentInstructions } = require('./residentAgentInstructions');
const { classifyShell, quoteShellPath } = require('./shellQuoting');
const { locateClaudeConversation, findCodexRollout } = require('./resumeConversation');
const { isValidConversationId } = require('../renderer/claudeModel');
const os = require('node:os');

function launchFile(directory, id, token) {
  if (!isValidConversationId(token)) throw new Error('Invalid resident owner token');
  return path.join(directory, 'resident-agents', `${agentKey(id)}-${token}.launch`);
}
/** 保持役のペインのトークン。保持役のペインでなければ null、照会に失敗したら例外（トークンが無いのとは区別する）。 */
function holderTokenOrThrow(holder, pane) {
  if (!pane?.isTmuxPane || !holder) return null;
  return holder.command(['show-option', '-wqv', '-t', pane.windowId, '@vk_resident_token']).trim();
}
/**
 * 保持役のトークンと、検証済みの起動票を突き合わせる（定義 ID ごと）。アダプターの復元と、main の復元直後の仮の保護で共用する。
 * 起動票が無ければ null、開けない・安全でない起動票は例外。保存されたペイン番号には依存しない。
 */
function matchLaunch(directory, recordId, token) {
  if (!isValidConversationId(token)) return null;
  const file = launchFile(directory, recordId, token);
  let config;
  try { config = readPrivateJson(file); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return config.id === recordId && config.token === token ? { token, file, config } : null;
}
/**
 * 保持役のペインが、定義 ID のどれかの現在の起動票と一致するか。結果は3つに分ける。
 *   { state: 'match', id, token, file, config }: どれか1つの ID で一致した（ほかの ID が確かめられなくても一致を優先する）。
 *   { state: 'none' }: トークンが無い・形式が違う、または全 ID で起動票が無い・内容が違うと確定した。
 *   { state: 'unknown' }: 確かめられない（保持役への照会の失敗、ENOENT 以外の起動票の読み取りの失敗、候補 ID の一覧を読めなかった）。
 * recordIds が0件で一覧も全て読めているなら、保持役へ照会せずに 'none' を返す。complete は、recordIds が全て読めたかどうか。
 */
function matchResidentPane(directory, holder, pane, recordIds, { complete = true } = {}) {
  if (!recordIds.length && complete) return { state: 'none' };
  let token;
  try { token = holderTokenOrThrow(holder, pane); } catch { return { state: 'unknown' }; }
  if (!isValidConversationId(token)) return { state: 'none' };
  let unknown = !complete;
  for (const recordId of recordIds) {
    try {
      const matched = matchLaunch(directory, recordId, token);
      if (matched) return { state: 'match', id: recordId, ...matched };
    } catch { unknown = true; }
  }
  return { state: unknown ? 'unknown' : 'none' };
}
/**
 * 復元したペインへ付ける常駐の印。現在のトークンと検証済みの起動票を照合できたペインだけに付ける。
 * 保存済みのペインも、レイアウトに未記録の生存ペインも同じ照合を通す。保存されたペイン番号・記録の番号には依存しない。
 * recordIds は照合する定義 ID（記録と定義の両方）。
 */
function residentPaneMarks(directory, pane, holder, recordIds = createResidentFiles(directory).list().map(record => record.id)) {
  return matchResidentPane(directory, holder, pane, recordIds).state === 'match' ? { lock: { close: false }, resident: true } : {};
}

/** 本体との境界。所有権の照合を通ったペインだけを回収する。 */
function createResidentAdapter({ dataDirectory, files, getPty, createPane, getStartupDir, restart, stopPane, send, shell, executable, holder, restoreLifecycle, listPtys, listProcesses = listProcessTable }) {
  const owners = new Map();
  const displayedErrors = new Map();
  let runtime;
  function protectPane(id) { send('terminal:set-lock', id, { close: false }); }
  async function restore(record) {
    const candidates = [];
    for (const [id, pane] of listPtys()) {
      const token = holderTokenOrThrow(holder(), pane); // 照会に失敗したら、無いものとして新しく起動せず、復元の失敗として次の周期で再試行する。
      const matched = matchLaunch(dataDirectory, record.id, token);
      if (matched) candidates.push({ id, ...matched });
    }
    if (candidates.length > 1 && record.removing) {
      for (const c of candidates) { owners.set(String(c.id), { token: c.token, file: c.file, id: record.id }); await stop({ termId: String(c.id), token: c.token }); }
      return null;
    }
    if (candidates.length > 1) {
      // 曖昧なときは選ばず、全候補を保護・削除できるよう所有権だけ登録する。
      for (const c of candidates) { owners.set(String(c.id), { token: c.token, file: c.file, id: record.id }); protectPane(c.id); }
      throw residentError('duplicate-panes', 'Multiple resident panes claim this definition');
    }
    if (!candidates.length) return null;
    const candidate = candidates[0];
    record = { ...record, termId: candidate.id, ownerToken: candidate.token };
    const { file, config } = candidate;
    if (!['claude', 'codex'].includes(config.engine)) throw new Error('Invalid resident launch engine');
    owners.set(record.termId, { token: record.ownerToken, file, id: record.id });
    try {
      const result = readPrivateJson(file + '.result');
      if (result.token === record.ownerToken && !result.exited) await restoreLifecycle(record.termId, result.pid);
    } catch (error) {
      console.warn('Resident lifecycle restoration:', error.message);
    }
    protectPane(record.termId);
    let result;
    try { result = readPrivateJson(file + '.result'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (result && result.token !== record.ownerToken) throw new Error('Resident result ownership mismatch');
    const conversationId = result?.conversationId || config.conversationId || config.sessionId || null;
    if (conversationId !== null && !isValidConversationId(conversationId)) throw new Error('Invalid resident conversation');
    return { token: record.ownerToken, termId: record.termId, engine: config.engine, definitionHash: config.definitionHash,
      conversationId: config.engine === 'claude' ? config.conversationId || record.conversationId || conversationId : conversationId, cwd: config.cwd || getPty(record.termId)?.cwd };
  }
  async function launch({ agent, agents, conversationId, cwd: recordedCwd, token, isCurrent, definitionChanged, termId: existingTermId, onPane, canRestart }) {
    const existingCwd = getPty(existingTermId)?.cwd;
    let cwd = existingCwd || (conversationId && recordedCwd) || getStartupDir();
    try { if (!fs.statSync(cwd).isDirectory()) cwd = os.homedir(); } catch { cwd = os.homedir(); }
    cwd = fs.realpathSync(cwd);
    if (conversationId) {
      const found = agent.engine === 'claude'
        ? (await locateClaudeConversation({ conversationId, cwd, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') })).ok
        : await findCodexRollout([path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')], conversationId);
      if (!found) {
        conversationId = null;
        if (!existingCwd) {
          cwd = getStartupDir();
          try { if (!fs.statSync(cwd).isDirectory()) cwd = os.homedir(); } catch { cwd = os.homedir(); }
          cwd = fs.realpathSync(cwd);
        }
      }
    }
    const instructionsFile = files.writeInstructions(agent.id, buildResidentInstructions(agent, agents));
    const file = launchFile(dataDirectory, agent.id, token);
    const sessionId = agent.engine === 'claude' && !conversationId ? randomUUID() : null;
    const config = { cwd, id: agent.id, token, engine: agent.engine, model: agent.model, instructionsFile, conversationId, sessionId, definitionChanged, definitionHash: require('./residentAgentRuntime').definitionHash(agent) };
    atomicWrite(file, JSON.stringify(config));
    if (!isCurrent()) return null;
    const pane = existingTermId && owners.has(existingTermId) && getPty(existingTermId)
      ? { termId: existingTermId } : await createPane(cwd);
    const termId = String(pane?.termId || '');
    if (pane?.error || !/^\d+$/.test(termId)) throw new Error(pane?.error || 'Resident pane creation failed');
    const previousOwner = owners.get(termId);
    if (!previousOwner) {
      owners.set(termId, { token, file, id: agent.id });
    }
    try {
      // 後始末まで失敗しても、新規ペインの所有権を調停側に残す。
      if (!previousOwner) onPane(termId);
      const p = getPty(termId);
      protectPane(termId);
      const kind = classifyShell(shell(termId));
      const paths = [executable, path.join(__dirname, 'residentAgentRunner.js'), file].map(value => quoteShellPath(value, kind));
      if (paths.some(value => !value)) throw new Error('Unsupported resident launch shell');
      const prefix = kind === 'powershell' ? '$env:ELECTRON_RUN_AS_NODE="1"; & ' : 'ELECTRON_RUN_AS_NODE=1 ';
      const restarted = await restart(termId, agent.engine, prefix + paths.join(' '), isCurrent, options => {
        atomicWrite(file, JSON.stringify({ ...config, backgroundWorkSettingsPath: options.backgroundWorkSettingsPath }));
        if (p?.isTmuxPane) holder().command(['set-option', '-w', '-t', p.windowId, '@vk_resident_token', token]);
        owners.set(termId, { token, file, id: agent.id });
        onPane(termId);
      }, canRestart);
      if (restarted === 'deferred') { fs.rmSync(file, { force: true }); return { cancelled: true }; }
      if (!restarted) throw new Error('Resident launch cancelled');
      if (previousOwner) {
        fs.rmSync(previousOwner.file, { force: true }); fs.rmSync(previousOwner.file + '.result', { force: true }); fs.rmSync(previousOwner.file + '.log', { force: true });
      }
      return { termId, conversationId: conversationId || sessionId, cwd };
    } catch (error) {
      // 所有権の移行前なら旧ペインに触れず、次の調停で同じ場所を使う。
      if (!previousOwner && owners.get(termId)?.token === token) {
        await stop({ termId, token }); error.residentPaneReleased = true;
      }
      throw error;
    }
  }
  async function stop(record) {
    const owner = owners.get(record.termId);
    if (!owner || owner.token !== record.token) throw residentError('ownership-mismatch', 'Resident ownership mismatch');
    await stopPane(record.termId);
    owners.delete(record.termId);
    fs.rmSync(owner.file, { force: true }); fs.rmSync(owner.file + '.result', { force: true }); fs.rmSync(owner.file + '.log', { force: true });
  }
  async function alive(record) {
    const owner = owners.get(record.termId);
    if (!owner || owner.token !== record.token) return null;
    if (!getPty(record.termId)) return { exited: true, paneLost: true, reason: 'cli-exited' };
    try {
      const result = readPrivateJson(owner.file + '.result');
      if (result.token !== owner.token) throw new Error('Resident launch ownership mismatch');
      if (result.conversationId && record.engine === 'codex') runtime.rememberConversation(owner.id, owner.token, result.conversationId);
      if (result.exited) {
        return { exited: true, reason: result.reason || 'cli-exited', permanent: ['claude-outdated', 'cli-missing'].includes(result.reason) };
      }
      let processes;
      try { processes = await listProcesses(); } catch { return null; }
      const process = processes.get(result.pid);
      if (!process) return false;
      if (!result.lstart) return null;
      if (!isSameProcessStart(process.lstart, result.lstart)) return false;
      // ランナーは CLI を起動する前から結果ファイルを書くため、ランナーが動いているだけでは CLI の生存とは言えない。
      // CLI（ランナーの子プロセス）が実在するときだけ true を返し、まだ見えないあいだは不明として扱う。
      for (const candidate of processes.values()) if (candidate.ppid === result.pid) return true;
      return null;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const age = Date.now() - fs.statSync(owner.file).mtimeMs;
        if (age > 30000) return { exited: true, reason: 'launcher-timeout' };
        return null;
      }
      throw error;
    }
  }
  return { launch, stop, restore, alive,
    async retainErrorPane(record, onPane = () => {}) {
      const pane = await createPane(record.cwd || getStartupDir());
      const termId = String(pane?.termId || '');
      if (!/^\d+$/.test(termId)) throw new Error('Resident error pane creation failed');
      const token = randomUUID();
      const file = launchFile(dataDirectory, record.id, token);
      // 作成直後から所有権を持ち、書き込みが失敗しても同じペインを回収する。
      owners.set(termId, { token, file, id: record.id });
      try {
        onPane({ token, termId });
        atomicWrite(file, JSON.stringify({ ...record, token }));
        atomicWrite(file + '.result', JSON.stringify({ token, exited: true, reason: record.reason, conversationId: record.conversationId }));
        const p = getPty(termId);
        if (p?.isTmuxPane) holder().command(['set-option', '-w', '-t', p.windowId, '@vk_resident_token', token]);
        protectPane(termId);
        return { token, termId };
      } catch (error) {
        await stop({ termId, token });
        error.residentPaneReleased = true;
        throw error;
      }
    },
    showError(record) {
      const key = record.ownerToken + record.error;
      if (displayedErrors.get(record.termId) === key) return;
      displayedErrors.set(record.termId, key);
      const pane = getPty(record.termId);
      if (pane) {
        const text = '\r\n' + record.error.replace(/[\x00-\x1f\x7f]/g, ' ') + '\r\n';
        // ランナーも終了時に同じ理由を出す。ここではシェル入力には送らない。
        send('terminal:data', record.termId, text);
      }
    },
    rememberSession(termId, conversationId) {
      const owner = owners.get(termId);
      if (!owner || !isValidConversationId(conversationId)) return;
      // 復元時にも起動票の古い ID へ戻らないよう同期する。
      const config = readPrivateJson(owner.file);
      atomicWrite(owner.file, JSON.stringify({ ...config, conversationId }));
      runtime?.rememberConversation(owner.id, owner.token, conversationId);
    },
    setRuntime(value) { runtime = value; },
    owns: id => owners.has(String(id)),
    protect() { for (const id of owners.keys()) protectPane(id); },
    notify(state) { if (state.termId) protectPane(state.termId); send('resident-agents:changed', state); },
  };
}
module.exports = { createResidentAdapter, matchResidentPane, residentPaneMarks };
