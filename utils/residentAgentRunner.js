'use strict';
// ペインにはこのランナーと 0600 の起動票のパスだけを渡す。
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { listProcessTable } = require('./agentLifecycle');
const { residentMessage } = require('./residentAgentErrors');
const { spawn, execFileSync } = require('node:child_process');
const { atomicWrite, buildResidentArguments, codexPermissionArguments, readPrivateJson } = require('./residentAgentFiles');
const { isValidConversationId } = require('../renderer/claudeModel');

/** 空の一時会話で、実際の権限と CLI が選ぶモデルを起動前に確かめる。 */
function checkCodexLaunch({ cwd, permissionArguments, permissionProfile, env = process.env }) {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server', ...permissionArguments], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer); child.stdin.destroy();
      // 終了を確かめてから本体へ進み、応答後も残る確認プロセスを作らない。
      const complete = () => error ? reject(error.code === 'ENOENT' ? error : Object.assign(error, { reason: 'restriction-unconfirmed' })) : resolve(result);
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return complete();
      const force = setTimeout(() => child.kill('SIGKILL'), 1000);
      child.once('close', () => { clearTimeout(force); complete(); });
      child.kill();
    };
    const timer = setTimeout(() => finish(new Error('Codex launch check timed out')), 15000);
    child.on('error', error => finish(error));
    child.on('exit', () => { if (!settled) finish(new Error('Codex launch check exited')); });
    child.stdin.on('error', error => finish(error));
    child.stderr.resume();
    child.stdout.on('data', data => {
      buffer += data;
      if (buffer.length > 1024 * 1024) return finish(new Error('Codex launch check response too large'));
      let end;
      while (!settled && (end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { return finish(new Error('Invalid Codex launch check response')); }
        if (!message || typeof message !== 'object' || message.error) return finish(new Error('Codex launch check failed'));
        if (message.id === 1) {
          if (!message.result || typeof message.result !== 'object' || Array.isArray(message.result)) return finish(new Error('Invalid Codex initialization'));
          child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ id: 2, method: 'thread/start', params: { cwd, ephemeral: true } }) + '\n');
        }
        if (message.id === 2) {
          const result = message.result;
          const valid = result?.activePermissionProfile?.id === permissionProfile && result.activePermissionProfile.extends === null &&
            result?.sandbox?.type === 'readOnly' && result?.approvalPolicy === 'never';
          finish(valid ? null : new Error('Codex restrictions unconfirmed'), result);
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
    const distances = new Map([[pid, 0]]);
    let added;
    do { added = false; for (const [child, parent] of rows) if (distances.has(parent) && !distances.has(child)) { distances.set(child, distances.get(parent) + 1); added = true; } } while (added);
    const output = execute('lsof', ['-a', '-p', [...distances.keys()].join(','), '-Fn'], { encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
    // 内側で起動された別 CLI の会話を拾わないよう、最も近い保持プロセスだけに絞る。
    let distance;
    let nearest = Infinity;
    const files = new Map();
    for (const line of output.split('\n')) {
      if (/^p\d+$/.test(line)) { distance = distances.get(Number(line.slice(1))); continue; }
      const match = line.match(/^n.*\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-.*-([0-9a-f-]{36})\.jsonl$/i);
      if (distance === undefined || !match || !isValidConversationId(match[1]) || distance > nearest) continue;
      if (distance < nearest) { files.clear(); nearest = distance; }
      files.set(line.slice(1), match[1]);
    }
    const ids = new Map();
    let unknown = false;
    for (const [file, id] of files) {
      let fd;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!stat.isFile()) throw new Error('not a rollout file');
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
        if (header.type !== 'session_meta' || header.payload?.id !== id) throw new Error('invalid rollout header');
        // 正しい先頭行なら、cli 以外は種別の形によらず除外する。
        if (header.payload.source === 'cli') ids.set(id, stat.mtimeNs);
      } catch { unknown = true; } // 不明な候補があれば現在の ID を保持する。
      finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    if (unknown || !ids.size) return null;
    // /new・/resume 後の書き込みを追う。同時刻なら前の ID を保つ。
    const latest = [...ids.values()].reduce((a, b) => a > b ? a : b);
    const newest = [...ids].filter(([, time]) => time === latest);
    return newest.length === 1 ? newest[0][0] : null;
  } catch { return null; } // 未特定なら、他ペインの会話を推測しない。
}
/**
 * ランナー自身の起動時刻（lstart）を結果ファイルへ載せ続ける。
 * 最初のプロセス表の取得が負荷で失敗すると lstart が空のままになり、CLI が動いても生存を確かめられない。
 * 起動時刻の取得と、結果ファイルへの保存の完了は別に管理する。save() が成功するまで、
 * 取れていなければ取り直し、取れていれば書き込みだけを間隔をあけて再試行し、CLI の終了（stop）で打ち切る。
 * タイマーはランナーの終了を妨げない。
 */
function keepStartTime(state, save, { list = listProcessTable, interval = 1000 } = {}) {
  let timer = null;
  let stopped = false;
  let saved = false;
  const pending = () => !stopped && !state.exited && !saved;
  const schedule = () => {
    if (!pending()) return;
    timer = setTimeout(attempt, interval);
    timer.unref?.();
  };
  async function attempt() {
    timer = null;
    if (!pending()) return;
    try {
      if (!state.lstart) {
        const lstart = (await list()).get(state.pid)?.lstart;
        // 待っている間に終了・別経路での設定があれば、何も書かない。
        if (!pending()) return;
        // state は同じオブジェクトを共有するため、会話 ID の保存と競合して値を失わない。
        if (lstart && !state.lstart) state.lstart = lstart;
      }
      if (state.lstart) { save(); saved = true; return; }
    } catch { /* 取得か保存に失敗した。取得済みの時刻は残し、次の周期でやり直す。 */ }
    schedule();
  }
  return {
    start() {
      // CLI 起動前の保存で lstart が書けていれば、取り直しは要らない。
      if (state.lstart) saved = true;
      schedule();
    },
    stop() { stopped = true; clearTimeout(timer); timer = null; },
  };
}

/**
 * 結果ファイルの保存を、失敗しても例外にせず、成功するまで間隔をあけて再試行する。
 * 保存に失敗しても CLI は動き続けるため、ランナーを落とさない。state は同じオブジェクトなので、再試行は最新の値を書く。
 * CLI の稼働中は成功するまで再試行を続け、上限は CLI の終了後（state.exited）の待機にだけ適用する。終了後は、書き終えるまでランナーを生かす。
 */
function createPersist(save, { interval = 1000, limit = 30, exited = () => false } = {}) {
  let timer = null;
  let failures = 0;
  const persist = () => {
    try { save(); failures = 0; clearTimeout(timer); timer = null; return true; } catch {
      if (!timer && (!exited() || ++failures <= limit)) {
        timer = setTimeout(() => { timer = null; persist(); }, interval);
        if (!exited()) timer.unref?.();
      }
      return false;
    }
  };
  // CLI の終了を書く段階では、書き終えるまでランナーを生かす。
  persist.settleExit = () => { failures = 0; timer?.ref?.(); };
  return persist;
}

async function run(file) {
  const config = readPrivateJson(file);
  const resultFile = file + '.result';
  let lstart;
  try { lstart = (await listProcessTable()).get(process.pid)?.lstart; } catch { /* 生存判定は不明として後でやり直す。 */ }
  const state = { lstart, token: config.token, pid: process.pid, conversationId: config.conversationId || config.sessionId, exited: false, error: '' };
  const save = () => atomicWrite(resultFile, JSON.stringify(state));
  const persist = createPersist(save, { exited: () => state.exited });
  // 取り直しは CLI の起動直後から始める。起動前（claude --help・既定モデルの問い合わせ中）に結果ファイルを書くと、
  // 一時的な子プロセス（codex app-server など）がランナーの子として見え、本体の CLI が無いのに生存と判定される。
  const startTime = keepStartTime(state, save);
  try {
    let supportsSnapshot = false;
    if (config.engine === 'claude') supportsSnapshot = execFileSync('claude', ['--help'], { encoding: 'utf8', timeout: 10000 }).includes('--system-prompt-snapshot');
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.TMUX; delete env.TMUX_PANE;
    const permissionProfile = config.engine === 'codex' ? 'vkt_resident_' + randomUUID().replace(/-/g, '') : undefined;
    const checked = config.engine === 'codex' ? await checkCodexLaunch({ cwd: process.cwd(), env,
      permissionArguments: codexPermissionArguments({ instructionsFile: config.instructionsFile, permissionProfile }), permissionProfile }) : null;
    const defaultModel = config.engine === 'claude' ? 'default' : config.conversationId && !config.model ? checked.model : undefined;
    const args = buildResidentArguments({ ...config, supportsSnapshot, defaultModel, permissionProfile });
    save();
    const child = spawn(config.engine, args, { stdio: 'inherit', env });
    startTime.start();
    let timer;
    const poll = () => {
      if (config.engine !== 'codex' || !child.pid) return;
      const id = ownedCodexConversation(child.pid);
      if (id && id !== state.conversationId) { state.conversationId = id; persist(); }
      timer = setTimeout(poll, 10000);
    };
    timer = setTimeout(poll, 3000);
    const finish = (reason, detail) => {
      clearTimeout(timer); startTime.stop(); state.exited = true; state.reason = reason; state.error = residentMessage(reason, config.engine);
      try { atomicWrite(file + '.log', String(detail) + '\n'); } catch { /* ログが書けなくても結果は書く。 */ }
      console.error(state.error); persist.settleExit(); persist();
    };
    child.on('error', error => finish(error.code === 'ENOENT' ? 'cli-missing' : 'launch-failed', error.message));
    child.on('exit', (code, signal) => finish('cli-exited', `exit=${code}, signal=${signal}`));
  } catch (error) { startTime.stop(); state.exited = true; state.reason = error.reason || (error.code === 'ENOENT' ? 'cli-missing' : 'launch-failed'); state.error = residentMessage(state.reason, config.engine); persist.settleExit(); persist(); try { atomicWrite(file + '.log', error.message + '\n'); } catch { /* ログが書けなくても結果は書く。 */ } console.error(state.error); }
}
if (require.main === module) run(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { checkCodexLaunch, ownedCodexConversation, keepStartTime, createPersist };
