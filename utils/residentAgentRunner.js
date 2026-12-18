'use strict';
// ペインにはこのランナーと 0600 の起動票のパスだけを渡す。
const fs = require('node:fs');
const { listProcessTable } = require('./agentLifecycle');
const { residentMessage } = require('./residentAgentErrors');
const { spawn, execFileSync } = require('node:child_process');
const { atomicWrite, buildResidentArguments, readPrivateJson } = require('./residentAgentFiles');
const { isValidConversationId, isValidModelForEngine } = require('../renderer/claudeModel');

/** 設定を読む代わりに、CLI が解決した既定モデルを空の一時会話から問い合わせる。 */
function resolveCodexDefault(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    let settled = false;
    const finish = (error, model) => {
      if (settled) return;
      settled = true; clearTimeout(timer); child.stdin.destroy(); child.kill();
      error ? reject(error) : resolve(model);
    };
    const timer = setTimeout(() => finish(new Error('Codex default model query timed out')), 15000);
    child.on('error', error => finish(error));
    child.on('exit', () => { if (!settled) finish(new Error('Codex default model query exited')); });
    child.stdin.on('error', error => finish(error));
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

/** CLI の子孫 PID が開く rollout の先頭メタデータだけで会話を照合する。 */
function ownedCodexConversation(pid, execute = execFileSync, read = fs.readSync) {
  try {
    const rows = execute('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 }).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
    const owned = new Set([pid]);
    let added;
    do { added = false; for (const [child, parent] of rows) if (owned.has(parent) && !owned.has(child)) { owned.add(child); added = true; } } while (added);
    const output = execute('lsof', ['-a', '-p', [...owned].join(','), '-Fn'], { encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
    const ids = new Set();
    let unknown = false;
    for (const line of output.split('\n')) {
      const match = line.match(/^n.*\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-.*-([0-9a-f-]{36})\.jsonl$/i);
      if (match && isValidConversationId(match[1])) {
        // 子孫 CLI の rollout も開くため、サブエージェントの会話は候補にしない。
        let fd;
        try {
          fd = fs.openSync(line.slice(1), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          if (!fs.fstatSync(fd).isFile()) throw new Error('not a rollout file');
          // 実際の session_meta は 20KB を超える。改行まで読み、異常な入力には上限を設ける。
          const buffer = Buffer.alloc(1024 * 1024);
          let count = 0;
          let end = -1;
          while (count < buffer.length && end < 0) {
            const size = read(fd, buffer, count, Math.min(8192, buffer.length - count), count);
            if (!size) break;
            end = buffer.indexOf(10, count);
            count += size;
          }
          if (end < 0 || end >= count) throw new Error('incomplete rollout header');
          const header = JSON.parse(buffer.subarray(0, end).toString('utf8'));
          if (header.type !== 'session_meta' || header.payload?.id !== match[1]) throw new Error('invalid rollout header');
          const source = header.payload.source;
          const child = source?.subagent?.thread_spawn;
          if (source === 'cli') ids.add(match[1]);
          // 対話 CLI の実記録で確認した種別だけを除外し、未知の形は曖昧として扱う。
          else if (!(source && Object.keys(source).length === 1
            && source.subagent && Object.keys(source.subagent).length === 1
            && child && typeof child === 'object' && !Array.isArray(child)
            && isValidConversationId(child.parent_thread_id)
            && Number.isSafeInteger(child.depth) && child.depth > 0)) unknown = true;
        } catch { unknown = true; } // 不明な候補があれば現在の ID を保持する。
        finally { if (fd !== undefined) fs.closeSync(fd); }
      }
    }
    return !unknown && ids.size === 1 ? [...ids][0] : null;
  } catch { return null; } // 未特定なら、他ペインの会話を推測しない。
}
async function run(file) {
  const config = readPrivateJson(file);
  const resultFile = file + '.result';
  let lstart;
  try { lstart = (await listProcessTable()).get(process.pid)?.lstart; } catch { /* 生存判定は不明として後でやり直す。 */ }
  const state = { lstart, token: config.token, pid: process.pid, conversationId: config.conversationId || config.sessionId, exited: false, error: '' };
  const save = () => atomicWrite(resultFile, JSON.stringify(state));
  try {
    let supportsSnapshot = false;
    if (config.engine === 'claude') supportsSnapshot = execFileSync('claude', ['--help'], { encoding: 'utf8', timeout: 10000 }).includes('--system-prompt-snapshot');
    const defaultModel = config.engine === 'claude' ? 'default' : config.conversationId && !config.model ? await resolveCodexDefault(process.cwd()) : undefined;
    const args = buildResidentArguments({ ...config, supportsSnapshot, defaultModel });
    if (config.engine === 'codex') args.push('--no-daemon');
    if (config.engine === 'claude' && config.backgroundWorkSettingsPath) args.push('--settings', config.backgroundWorkSettingsPath);
    save();
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.TMUX; delete env.TMUX_PANE;
    const child = spawn(config.engine, args, { stdio: 'inherit', env });
    let timer;
    const poll = () => {
      if (config.engine !== 'codex' || !child.pid) return;
      const id = ownedCodexConversation(child.pid);
      if (id && id !== state.conversationId) { state.conversationId = id; save(); }
      timer = setTimeout(poll, 10000);
    };
    timer = setTimeout(poll, 3000);
    const finish = (reason, detail) => {
      clearTimeout(timer); state.exited = true; state.reason = reason; state.error = residentMessage(reason, config.engine);
      atomicWrite(file + '.log', String(detail) + '\n'); console.error(state.error); save();
    };
    child.on('error', error => finish(error.code === 'ENOENT' ? 'cli-missing' : 'launch-failed', error.message));
    child.on('exit', (code, signal) => finish('cli-exited', `exit=${code}, signal=${signal}`));
  } catch (error) { state.exited = true; state.reason = error.reason || (error.code === 'ENOENT' ? 'cli-missing' : 'launch-failed'); state.error = residentMessage(state.reason, config.engine); save(); atomicWrite(file + '.log', error.message + '\n'); console.error(state.error); }
}
if (require.main === module) run(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { resolveCodexDefault, ownedCodexConversation };
