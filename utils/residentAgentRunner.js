'use strict';
// ペインにはこのランナーと 0600 の起動票のパスだけを渡す。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { listProcessTable } = require('./agentLifecycle');
const { residentMessage } = require('./residentAgentErrors');
const { spawn, execFileSync } = require('node:child_process');
const { atomicWrite, buildResidentArguments, codexPermissionArguments, isResumableFolder, readPrivateJson } = require('./residentAgentFiles');
const { isValidConversationId } = require('../renderer/claudeModel');

/**
 * CLI の実行ファイルは PATH の絶対パスのフォルダから探す。env の PATH を絶対パスの要素だけにして、
 * name の実行できるファイルの絶対パスを返す。見つからなければ code が ENOENT の例外。
 */
function resolveCommand(name, env, platform = process.platform) {
  const windows = platform === 'win32';
  const key = (windows && Object.keys(env).find(item => item.toUpperCase() === 'PATH')) || 'PATH';
  const folders = String(env[key] || '').split(path.delimiter).filter(folder => path.isAbsolute(folder));
  env[key] = folders.join(path.delimiter);
  for (const folder of folders) {
    // フォルダは OS と同じ規則で解決してから CLI の名前をつなぐ。解決できないフォルダは飛ばす。CLI 自体のリンクはそのまま使う。
    let resolved;
    try { resolved = fs.realpathSync.native(folder); } catch { continue; }
    // Windows では、拡張子の無い名前の起動と同じく .com と .exe を探す。
    for (const extension of windows ? ['.com', '.exe'] : ['']) {
      const file = path.join(resolved, name + extension);
      try {
        if (!fs.statSync(file).isFile()) continue;
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch { /* このフォルダには無い。 */ }
    }
  }
  throw Object.assign(new Error(`${name} was not found in PATH`), { code: 'ENOENT' });
}

/** 空の一時会話で、実際の権限と CLI が選ぶモデルを起動前に確かめる。 */
function checkCodexLaunch({ command = 'codex', cwd, permissionArguments, permissionProfile, env = process.env, timeout = 15000, grace = 3000, cleanupTimeout = 9000,
  list = listProcessTable, kill = process.kill.bind(process) }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['app-server', ...permissionArguments], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    let settled = false;
    let interrupted;
    const handlers = new Map();
    const finish = async (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      child.stdout.removeAllListeners('data'); child.stdout.resume(); buffer = '';
      let completed = false;
      let deadline;
      const complete = () => {
        if (completed) return;
        completed = true; clearTimeout(deadline);
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        child.unref();
        for (const [signal, handler] of handlers) process.removeListener(signal, handler);
        // 確認中の中断は、後始末を済ませてから元のシグナルで終了する。
        if (interrupted) { process.kill(process.pid, interrupted); return; }
        if (error) reject(error.code === 'ENOENT' ? error : Object.assign(error, { reason: 'restriction-unconfirmed' }));
        else resolve(result);
      };
      deadline = setTimeout(() => {
        // プロセス表の取得障害でも出力の close を無期限には待たない。
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        error ||= new Error('Codex launch check cleanup timed out');
        complete();
      }, cleanupTimeout);
      if (!child.pid) return complete();
      const known = new Map();
      const terminated = new Set();
      const collect = async () => {
        let table;
        // 一時的な取得障害だけを取り直す。猶予と最終期限は再試行で延長しない。
        while (!completed) {
          try { table = await list(); break; }
          catch { await new Promise(done => setTimeout(done, 20)); }
        }
        if (completed) return [];
        const root = table.get(child.pid);
        if (!known.size && root) known.set(root.pid, root);
        const alive = new Map([...known].filter(([pid, row]) => {
          const current = table.get(pid);
          // 起動時刻は許容差なしで照合し、PID の再利用時は送信しない。
          return current && current.lstart === row.lstart && current.pgid === row.pgid;
        }));
        // 終了の直前に生まれて親から切り離された子孫も、確認専用のグループで拾う。
        const identity = known.get(child.pid);
        const ownsGroup = !root || (identity?.lstart === root.lstart && identity?.pgid === root.pgid);
        if (ownsGroup) for (const row of table.values()) {
          if (row.pgid === child.pid && !known.has(row.pid)) { alive.set(row.pid, row); known.set(row.pid, row); }
        }
        let size;
        do {
          size = alive.size;
          for (const row of table.values()) if (alive.has(row.ppid) && !alive.has(row.pid) && !known.has(row.pid)) {
            alive.set(row.pid, row); known.set(row.pid, row);
          }
        } while (size !== alive.size);
        return [...alive.values()].filter(row => !row.stat.startsWith('Z'));
      };
      try {
        // 包みが先に終了して親子関係が切れる前に、子孫を控える。
        await collect();
        if (completed) return;
        child.stdin.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        const until = Date.now() + grace;
        while (!completed) {
          const alive = await collect();
          if (completed) return;
          if (!alive.length && (child.exitCode !== null || child.signalCode !== null)) return complete();
          if (child.exitCode !== null || child.signalCode !== null) {
            // 親が終了した後は自身では回収できないため、残った子孫にも通常終了を依頼する。
            for (const row of [...alive].reverse()) if (row.pid !== child.pid && !terminated.has(row.pid)) {
              terminated.add(row.pid);
              try { kill(row.pid, 'SIGTERM'); } catch { /* 終了済み */ }
            }
          }
          if (Date.now() >= until) {
            // 直前の表で同一性を確かめた子孫から終わらせる。
            for (const row of alive.reverse()) { try { kill(row.pid, 'SIGKILL'); } catch { /* 終了済み */ } }
          }
          await new Promise(done => setTimeout(done, 20));
        }
      } catch (cleanupError) {
        // 取得後の処理の例外は取り直さず、最終期限で元のエラーを返す。
        error ||= cleanupError;
      }
    };
    for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) {
      const handler = () => { interrupted ||= signal; finish(new Error('Codex launch check interrupted')); };
      handlers.set(signal, handler); process.on(signal, handler);
    }
    const timer = setTimeout(() => finish(new Error('Codex launch check timed out')), timeout);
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
        try { message = JSON.parse(line); } catch { continue; }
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
  const requireResumeFolder = folder => {
    if (!isResumableFolder(folder)) throw Object.assign(new Error('Resident resume folder is unavailable'), { reason: 'launch-failed' });
  };
  // 起動の失敗の理由。控えのフォルダの問題は、CLI が見つからない失敗にせず、再試行できる失敗にする。
  const failureReason = error => {
    if (config.resumeFolder && !isResumableFolder(config.resumeFolder)) return 'launch-failed';
    return error.reason || (error.code === 'ENOENT' ? 'cli-missing' : 'launch-failed');
  };
  try {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.TMUX; delete env.TMUX_PANE;
    // 控えの会話へ戻す起動は、シェルの現在地ではなく、起動票のフォルダで確かめて開く。
    const cwd = config.resumeFolder || process.cwd();
    if (config.resumeFolder) {
      requireResumeFolder(cwd);
      env.PWD = cwd;
    }
    // 事前確認と本体の起動は、ここで 1 回だけ決めた同じ実行ファイルを使う。
    const command = resolveCommand(config.engine, env);
    let supportsSnapshot = false;
    if (config.engine === 'claude') supportsSnapshot = execFileSync(command, ['--help'], { encoding: 'utf8', timeout: 10000, cwd, env }).includes('--system-prompt-snapshot');
    const permissionProfile = config.engine === 'codex' ? 'vkt_resident_' + randomUUID().replace(/-/g, '') : undefined;
    const checked = config.engine === 'codex' ? await checkCodexLaunch({ command, cwd, env,
      permissionArguments: codexPermissionArguments({ instructionsFile: config.instructionsFile, permissionProfile }), permissionProfile }) : null;
    const defaultModel = config.engine === 'claude' ? 'default' : config.conversationId && !config.model ? checked.model : undefined;
    const args = buildResidentArguments({ ...config, supportsSnapshot, defaultModel, permissionProfile });
    save();
    // 起動前の確認を待つ間に、フォルダの実体が変わっていないかを確かめ直す。
    if (config.resumeFolder) requireResumeFolder(cwd);
    const child = spawn(command, args, { stdio: 'inherit', env, cwd });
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
    child.on('error', error => finish(failureReason(error), error.message));
    child.on('exit', (code, signal) => finish('cli-exited', `exit=${code}, signal=${signal}`));
  } catch (error) { startTime.stop(); state.exited = true; state.reason = failureReason(error); state.error = residentMessage(state.reason, config.engine); persist.settleExit(); persist(); try { atomicWrite(file + '.log', error.message + '\n'); } catch { /* ログが書けなくても結果は書く。 */ } console.error(state.error); }
}
if (require.main === module) run(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { resolveCommand, checkCodexLaunch, ownedCodexConversation, keepStartTime, createPersist };
