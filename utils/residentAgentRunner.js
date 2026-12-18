'use strict';
// ペインにはこのランナーと 0600 の起動票のパスだけを渡す。
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { atomicWrite, buildResidentArguments } = require('./residentAgentFiles');
const { isValidConversationId, isValidModelForEngine } = require('../renderer/claudeModel');

function readPrivateJson(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 65536 || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) throw new Error('unsafe resident launch file');
    const buffer = Buffer.alloc(65537);
    const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (count > 65536) throw new Error('Resident launch file too large');
    return JSON.parse(buffer.subarray(0, count).toString('utf8'));
  } finally { fs.closeSync(fd); }
}

/** 設定を読む代わりに、CLI が解決した既定モデルを空の一時会話から問い合わせる。 */
function resolveCodexDefault(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    const finish = (error, model) => { clearTimeout(timer); child.kill(); error ? reject(error) : resolve(model); };
    const timer = setTimeout(() => finish(new Error('Codex default model query timed out')), 15000);
    child.on('error', error => finish(error));
    child.stdout.on('data', data => {
      buffer += data;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ id: 2, method: 'thread/start', params: { cwd, ephemeral: true } }) + '\n');
        }
        if (message.id === 2) {
          const model = message.result?.model;
          finish(isValidModelForEngine('codex', model) ? null : new Error('Codex default model unresolved'), model);
        }
      }
    });
    child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'vk_resident', version: '1.0' } } }) + '\n');
  });
}

/** 開いている rollout のファイル名だけを、その CLI の子孫 PID に限定して読む。 */
function ownedCodexConversation(pid) {
  try {
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 }).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
    const owned = new Set([pid]);
    let added;
    do { added = false; for (const [child, parent] of rows) if (owned.has(parent) && !owned.has(child)) { owned.add(child); added = true; } } while (added);
    const output = execFileSync('lsof', ['-a', '-p', [...owned].join(','), '-Fn'], { encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
    const ids = new Set();
    for (const line of output.split('\n')) {
      const match = line.match(/^n.*\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-.*-([0-9a-f-]{36})\.jsonl$/i);
      if (match && isValidConversationId(match[1])) ids.add(match[1]);
    }
    return ids.size === 1 ? [...ids][0] : null;
  } catch { return null; } // 未特定なら、他ペインの会話を推測しない。
}
async function run(file) {
  const config = readPrivateJson(file);
  const resultFile = file + '.result';
  const state = { token: config.token, pid: process.pid, conversationId: config.conversationId || config.sessionId, exited: false, error: '' };
  const save = () => atomicWrite(resultFile, JSON.stringify(state));
  try {
    let supportsSnapshot = false;
    if (config.engine === 'claude') supportsSnapshot = execFileSync('claude', ['--help'], { encoding: 'utf8', timeout: 10000 }).includes('--system-prompt-snapshot');
    const defaultModel = config.engine === 'claude' ? 'default' : config.conversationId && !config.model ? await resolveCodexDefault(process.cwd()) : undefined;
    const args = buildResidentArguments({ ...config, supportsSnapshot, defaultModel });
    if (config.engine === 'codex') args.push('--no-daemon');
    save();
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.TMUX; delete env.TMUX_PANE;
    const child = spawn(config.engine, args, { stdio: 'inherit', env });
    const timer = setInterval(() => {
      if (config.engine !== 'codex' || state.conversationId || !child.pid) return;
      const id = ownedCodexConversation(child.pid);
      if (id) { state.conversationId = id; save(); }
    }, 1000);
    const finish = (error) => { clearInterval(timer); state.exited = true; state.error = error; save(); };
    child.on('error', error => finish(error.message));
    child.on('exit', (code, signal) => finish(`Resident CLI exited (${signal || code})`));
  } catch (error) { state.exited = true; state.error = error.message; save(); console.error(error.message); }
}
if (require.main === module) run(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { readPrivateJson, resolveCodexDefault, ownedCodexConversation };
