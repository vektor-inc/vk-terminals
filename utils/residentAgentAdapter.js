'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { agentKey, atomicWrite, createResidentFiles } = require('./residentAgentFiles');
const { readPrivateJson } = require('./residentAgentRunner');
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
function createResidentAdapter({ dataDirectory, files, getPty, createPane, getStartupDir, restart, stopPane, send, shell, executable, holder }) {
  const owners = new Map();
  let runtime;
  function protectPane(id) { send('terminal:set-lock', id, { close: false }); }
  async function restore(record) {
    if (!record.termId || !record.ownerToken) return null;
    const pane = getPty(record.termId);
    if (!pane || holderToken(holder(), pane) !== record.ownerToken) return null;
    const file = launchFile(dataDirectory, record.id, record.ownerToken);
    const config = readPrivateJson(file);
    if (config.token !== record.ownerToken || config.id !== record.id) return null;
    owners.set(record.termId, { token: record.ownerToken, file, id: record.id });
    protectPane(record.termId);
    return { token: record.ownerToken };
  }
  async function launch({ agent, agents, conversationId, token, isCurrent, definitionChanged }) {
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
    atomicWrite(file, JSON.stringify({ id: agent.id, token, engine: agent.engine, model: agent.model, instructionsFile, conversationId, sessionId, definitionChanged }));
    if (!isCurrent()) return null;
    const pane = await createPane(cwd);
    const termId = String(pane?.termId || '');
    if (pane?.error || !/^\d+$/.test(termId)) throw new Error(pane?.error || 'Resident pane creation failed');
    owners.set(termId, { token, file, id: agent.id });
    try {
      const p = getPty(termId);
      if (p?.isTmuxPane) holder().command(['set-option', '-w', '-t', p.windowId, '@vk_resident_token', token]);
      protectPane(termId);
      const kind = classifyShell(shell(termId));
      const paths = [executable, path.join(__dirname, 'residentAgentRunner.js'), file].map(value => quoteShellPath(value, kind));
      if (paths.some(value => !value)) throw new Error('Unsupported resident launch shell');
      const prefix = kind === 'powershell' ? '$env:ELECTRON_RUN_AS_NODE="1"; & ' : 'ELECTRON_RUN_AS_NODE=1 ';
      if (!await restart(termId, agent.engine, prefix + paths.join(' '), isCurrent)) throw new Error('Resident launch cancelled');
      return { termId, conversationId: conversationId || sessionId };
    } catch (error) { await stop({ termId, token }); throw error; }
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
        if (result.error?.includes('Claude Code を更新')) throw new Error(result.error);
        return false;
      }
      try {
        const command = execFileSync('ps', ['-p', String(result.pid), '-o', 'args='], { encoding: 'utf8', timeout: 2000 });
        if (!command.includes(owner.file)) return false;
      } catch { return false; }
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const age = Date.now() - fs.statSync(owner.file).mtimeMs;
        if (age > 30000) throw new Error('Resident launcher did not start');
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
