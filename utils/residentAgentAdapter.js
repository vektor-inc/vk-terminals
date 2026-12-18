'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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
function holderToken(holder, pane) {
  if (!pane?.isTmuxPane || !holder) return null;
  try { return holder.command(['show-option', '-wqv', '-t', pane.windowId, '@vk_resident_token']).trim(); }
  catch { return null; }
}
function isResidentPane(directory, id, pane, holder) {
  return createResidentFiles(directory).list().some(record => record.termId === String(id) && record.ownerToken
    && holderToken(holder, pane) === record.ownerToken);
}

/** 本体との境界。所有権の照合を通ったペインだけを回収する。 */
function createResidentAdapter({ dataDirectory, files, getPty, createPane, getStartupDir, restart, stopPane, send, shell, executable, holder, restoreLifecycle, listPtys }) {
  const owners = new Map();
  let runtime;
  function protectPane(id) { send('terminal:set-lock', id, { close: false }); }
  async function restore(record) {
    const candidates = [];
    for (const [id, pane] of listPtys()) {
      const token = holderToken(holder(), pane);
      if (!isValidConversationId(token)) continue;
      const file = launchFile(dataDirectory, record.id, token);
      let config;
      try { config = readPrivateJson(file); } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (config.id === record.id && config.token === token) candidates.push({ id, token, file, config });
    }
    if (candidates.length > 1) throw new Error('Multiple resident panes claim this definition');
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
      if (error.code !== 'ENOENT') throw error;
    }
    protectPane(record.termId);
    let result;
    try { result = readPrivateJson(file + '.result'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (result && result.token !== record.ownerToken) throw new Error('Resident result ownership mismatch');
    const conversationId = result?.conversationId || config.conversationId || config.sessionId || null;
    if (conversationId !== null && !isValidConversationId(conversationId)) throw new Error('Invalid resident conversation');
    return { token: record.ownerToken, termId: record.termId, engine: config.engine, definitionHash: config.definitionHash,
      conversationId };
  }
  async function launch({ agent, agents, conversationId, token, isCurrent, definitionChanged, termId: existingTermId, onPane, canRestart }) {
    const cwd = getStartupDir();
    if (conversationId) {
      const found = agent.engine === 'claude'
        ? (await locateClaudeConversation({ conversationId, cwd, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') })).ok
        : await findCodexRollout([path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')], conversationId);
      if (!found) conversationId = null;
    }
    const instructionsFile = files.writeInstructions(agent.id, buildResidentInstructions(agent, agents));
    const file = launchFile(dataDirectory, agent.id, token);
    const sessionId = agent.engine === 'claude' && !conversationId ? randomUUID() : null;
    const config = { id: agent.id, token, engine: agent.engine, model: agent.model, instructionsFile, conversationId, sessionId, definitionChanged, definitionHash: require('./residentAgentRuntime').definitionHash(agent) };
    atomicWrite(file, JSON.stringify(config));
    if (!isCurrent()) return null;
    const pane = existingTermId && owners.has(existingTermId) && getPty(existingTermId)
      ? { termId: existingTermId } : await createPane(cwd);
    const termId = String(pane?.termId || '');
    if (pane?.error || !/^\d+$/.test(termId)) throw new Error(pane?.error || 'Resident pane creation failed');
    const previousOwner = owners.get(termId);
    if (!previousOwner) owners.set(termId, { token, file, id: agent.id });
    try {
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
        fs.rmSync(previousOwner.file, { force: true }); fs.rmSync(previousOwner.file + '.result', { force: true });
      }
      return { termId, conversationId: conversationId || sessionId };
    } catch (error) { await stop({ termId, token }); error.residentPaneReleased = true; throw error; }
  }
  async function stop(record) {
    const owner = owners.get(record.termId);
    if (!owner || owner.token !== record.token) return;
    await stopPane(record.termId);
    owners.delete(record.termId);
    fs.rmSync(owner.file, { force: true }); fs.rmSync(owner.file + '.result', { force: true });
  }
  async function alive(record) {
    const owner = owners.get(record.termId);
    if (!owner || owner.token !== record.token || !getPty(record.termId)) return false;
    try {
      const result = readPrivateJson(owner.file + '.result');
      if (result.token !== owner.token) throw new Error('Resident launch ownership mismatch');
      if (result.conversationId) runtime.rememberConversation(owner.id, owner.token, result.conversationId);
      if (result.exited) {
        return { exited: true, error: result.error, permanent: result.error?.includes('Claude Code を更新') };
      }
      try {
        const command = execFileSync('ps', ['-p', String(result.pid), '-o', 'args='], { encoding: 'utf8', timeout: 2000 });
        if (!command.includes(owner.file)) return false;
      } catch { return false; }
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const age = Date.now() - fs.statSync(owner.file).mtimeMs;
        if (age > 30000) return { exited: true, error: 'Resident launcher did not start' };
        return null;
      }
      throw error;
    }
  }
  return { launch, stop, restore, alive,
    setRuntime(value) { runtime = value; },
    owns: id => owners.has(String(id)),
    protect() { for (const id of owners.keys()) protectPane(id); },
    notify(state) { if (state.termId) protectPane(state.termId); send('resident-agents:changed', state); },
  };
}
module.exports = { createResidentAdapter, isResidentPane };
