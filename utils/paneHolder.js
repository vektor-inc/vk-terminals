'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { isTerminalQueryReplyOnly } = require('./terminalUserInput');
const { isValidConversationId } = require('../renderer/claudeModel');

const SERVER_ENV_KEYS = Object.freeze(['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TERMINFO', 'TERMINFO_DIRS']);

function supportsHolderCommands(versionOutput) {
  const match = /^tmux (?:next-)?(\d+)\.(\d+)(?:[a-z]|-rc\d*)?(?:\s|$)/i.exec(versionOutput.trim());
  // send-keys -H は 3.0 から。openbsd-* は OS の版で tmux の機能を保証できないため使わない。
  return Boolean(match && Number(match[1]) >= 3);
}

function serverEnvironment(env) {
  return Object.fromEntries(SERVER_ENV_KEYS.filter(key => typeof env[key] === 'string' && env[key].length).map(key => [key, env[key]]));
}

function isSafeSocketPresent(socket, fsApi = fs, uid = process.getuid?.()) {
  if (Buffer.byteLength(socket) >= 104) throw new Error('tmux socket path exceeds 103 bytes');
  const parent = fsApi.lstatSync(path.dirname(socket));
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700) {
    throw new Error('tmux socket directory is unsafe');
  }
  try {
    const entry = fsApi.lstatSync(socket);
    if (!entry.isSocket() || entry.isSymbolicLink() || entry.uid !== uid || ![0o600, 0o700].includes(entry.mode & 0o777)) {
      throw new Error('tmux socket is unsafe');
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function createHolderSocketPath(env = process.env, home = os.homedir()) {
  const runDir = env.VK_TERMINALS_HOLDER_RUN_DIR || path.join(home, '.vk-terminals', 'run');
  if (!path.isAbsolute(runDir)) throw new Error('tmux run directory must be absolute');
  // 既存の親要素も順に検査し、リンク経由の作成を拒む。
  let current = path.parse(runDir).root;
  for (const part of path.relative(current, runDir).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('tmux run directory contains a link or non-directory');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(current, { mode: 0o700 });
    }
  }
  const socket = path.join(runDir, 'tmux.sock');
  isSafeSocketPresent(socket);
  return socket;
}

function quoteShell(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function createPaneEnvironmentScript(runDir, ptyEnv, shell) {
  const entries = Object.entries({ ...ptyEnv, TERM: 'xterm-256color' });
  const valid = entries.filter(([key, value]) => {
    if (typeof value !== 'string' || value.includes('\0')) throw new Error('invalid pane environment value');
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !['UID', 'EUID', 'PPID', 'SHELLOPTS', 'BASHOPTS', 'BASHPID'].includes(key)) return true;
    console.warn(`tmux pane: skipped unsupported environment name ${JSON.stringify(key)}`);
    return false;
  });
  const script = path.join(runDir, `pane-${process.pid}-${require('node:crypto').randomBytes(8).toString('hex')}.sh`);
  // 実行途中で export が失敗しても値をディスクへ残さない。
  const body = `#!/bin/sh\nrm -f -- ${quoteShell(script)}\n` +
    valid.filter(([key]) => key !== 'SHLVL').map(([key, value]) => `export ${key}=${quoteShell(value)}\n`).join('') +
    (Object.hasOwn(ptyEnv, 'SHLVL') ? `export SHLVL=${quoteShell(ptyEnv.SHLVL)}\n` : 'unset SHLVL\n') +
    `exec ${quoteShell(shell)}\n`;
  fs.writeFileSync(script, body, { flag: 'wx', mode: 0o600 });
  return script;
}

function escapeTmuxArgument(value) {
  return value.endsWith(';') ? `${value.slice(0, -1)}\\;` : value;
}

function encodeKeys(data) {
  return Buffer.from(data, 'utf8').toString('hex').match(/../g) || [];
}

function decodeOutput(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && /^[0-7]{3}$/.test(text.slice(i + 1, i + 4))) {
      bytes.push(parseInt(text.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(text.charCodeAt(i));
    }
  }
  return Buffer.from(bytes);
}

function metadataPath(socket) { return path.join(path.dirname(socket), 'panes.json'); }

function readPaneMetadata(socket) {
  isSafeSocketPresent(socket);
  const file = metadataPath(socket);
  try {
    // NOFOLLOW で開いた同じ fd を検査して読む。検査と読み込みの間の差し替えを防ぐ。
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let data;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('unsafe pane metadata');
      data = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
    if (!data || data.version !== 1 || !Array.isArray(data.panes)) throw new Error('invalid pane metadata');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, panes: [] };
    if (error.code === 'ELOOP') throw new Error('unsafe pane metadata');
    throw error;
  }
}

function writePaneMetadata(socket, data) {
  isSafeSocketPresent(socket);
  const file = metadataPath(socket);
  // 本人専用ディレクトリ内の一時ファイルを原子的に置換する。
  const temporary = `${file}.${process.pid}.${require('node:crypto').randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, panes: data.panes, order: data.order || [], stashOrder: data.stashOrder || [], focusedPaneId: data.focusedPaneId || null }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
}

function touchPaneMetadata(socket) {
  isSafeSocketPresent(socket);
  const fd = fs.openSync(metadataPath(socket), fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) throw new Error('unsafe pane metadata');
    const now = new Date();
    fs.futimesSync(fd, now, now);
  } finally { fs.closeSync(fd); }
}

function stopHolder(socket, tmux = 'tmux', env = process.env) {
  const runDir = env.VK_TERMINALS_HOLDER_RUN_DIR || path.join(env.HOME || os.homedir(), '.vk-terminals', 'run');
  if (!socket || !path.isAbsolute(socket) || socket !== path.join(runDir, 'tmux.sock')) return false;
  try { if (!isSafeSocketPresent(socket)) return false; } catch (_) { return false; }
  execFileSync(tmux, ['-S', socket, 'kill-server'], { env: serverEnvironment(env), timeout: 5000 });
  return true;
}

// 末尾の3項目（@vk_bg_dir・@vk_agent_generation・@vk_resident_token）は空のことがあるため、空白1つ区切りの固定の順序で受ける。
const LIST_PANES_FORMAT = '#{pane_id} #{pane_pid} #{window_id} #{@vk_term_id} #{@vk_bg_dir} #{@vk_agent_generation} #{@vk_resident_token}';
const LIST_PANES_LINE = /^(%\d+) (\d+) (@\d+) (\d+)(?: ([^ ]*)(?: ([^ ]*)(?: ([^ ]*))?)?)?$/;
function parseListedPanes(output) {
  const panes = [];
  for (const line of output.split('\n')) {
    const match = LIST_PANES_LINE.exec(line);
    if (!match) continue;
    const [, paneId, pid, windowId, termId, backgroundWorkDir = '', generation = '', residentToken = ''] = match;
    if ((backgroundWorkDir && !/^background-work-[A-Za-z0-9]+$/.test(backgroundWorkDir)) || (generation && !/^\d{1,15}$/.test(generation))) continue;
    panes.push({ paneId, pid: Number(pid), windowId, termId,
      backgroundWorkDir: backgroundWorkDir || null,
      agentGeneration: generation ? Number(generation) : null,
      residentToken: isValidConversationId(residentToken) ? residentToken : null });
  }
  return panes;
}

function parseServerIdentity(output) {
  const match = /^(\d+) (\d+)$/.exec(String(output).trim());
  return match ? { pid: Number(match[1]), startTime: Number(match[2]) } : null;
}
const SERVER_FORMAT = '#{pid} #{start_time}';
// 各行の先頭にサーバーの識別情報を付けた一覧を、識別情報と本文に分ける。全行が同じサーバーでなければ server は null。
function splitServerRows(output) {
  // 識別情報の欄が空や読めない値でも、本文は落とさない。
  const rows = String(output).split('\n').filter(Boolean).map(line => /^(\S* \S*) (.*)$/.exec(line));
  const server = rows.length && rows.every(row => row && row[1] === rows[0]?.[1]) ? parseServerIdentity(rows[0][1]) : null;
  return { server, body: rows.filter(Boolean).map(row => row[2]).join('\n') };
}
// 同じ pid のプロセスを tmux サーバーより後に起動したものと見なす、起動時刻の差（ps と tmux の丸めを含む）。
const SERVER_START_TOLERANCE_MS = 5000;
/** tmux サーバー（{ pid, startTime }）のプロセスが終了したことを確かめられたときだけ true。 */
async function serverProcessEnded(server, { signal, env = process.env } = {}) {
  if (!Number.isInteger(server?.pid) || server.pid <= 1 || !Number.isInteger(server.startTime)) return false;
  try { process.kill(server.pid, 0); } catch (error) { if (error.code === 'ESRCH') return true; }
  // pid が別のプロセスに使い回されていれば、そのプロセスはサーバーより後に起動している。
  const startedAt = await new Promise(resolve => {
    execFile('ps', ['-o', 'lstart=', '-p', String(server.pid)], { env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 2000, signal },
      (error, stdout) => resolve(error ? NaN : Date.parse(stdout.trim())));
  });
  return startedAt > server.startTime * 1000 + SERVER_START_TOLERANCE_MS;
}

// このアプリが保持役を作るときの引数の並び。tmux サーバーのプロセスは、この引数を保ったまま残る。
const HOLDER_SERVER_ARGUMENTS = / new-session -d -s vk-terminals-\d+ -n holder /;
// ps の lstart の値（C ロケール）。
const PROCESS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;
function parseProcessLines(output) {
  return String(output).split('\n').map(line => PROCESS_LINE.exec(line)).filter(Boolean)
    .map(([, uid, pid, startedAt, command]) => ({ uid: Number(uid), pid: Number(pid), startedAt: Date.parse(startedAt), command }));
}
/**
 * プロセスのコマンドが、このソケットの保持役の tmux サーバーか。
 * 起動時の引数がそのまま見える形と、サーバーが名前を書き換える形（`tmux: server (<ソケット>)`）の両方を受け付ける。
 */
function isHolderServerCommand(command, socket) {
  if (command.trim() === `tmux: server (${socket})`) return true;
  const at = command.indexOf(` -S ${socket} -f `);
  return at > 0 && path.basename(command.slice(0, at)).includes('tmux') && HOLDER_SERVER_ARGUMENTS.test(command.slice(at));
}
// 保存したサーバーの記録（{ pid, startTime, socket }）と同じプロセスか。別のソケットの記録は使わない。
function isRecordedServer(item, record, socket) {
  return !!record && (!record.socket || record.socket === socket) && record.pid === item.pid
    && Math.abs(item.startedAt - record.startTime * 1000) <= SERVER_START_TOLERANCE_MS;
}
// このソケットの保持役のサーバーの候補。持ち主が自分で、コマンドが一致するもの。
function holderCandidates(processes, { socket, uid }) {
  return processes.filter(item => item.uid === uid && item.pid > 1 && Number.isFinite(item.startedAt) && isHolderServerCommand(item.command, socket));
}
/** ソケットを作り直させる相手。このソケットの記録と pid と起動時刻が一致する候補が1つのときだけ返し、ほかは null。 */
function chooseHolderServer(processes, { socket, uid, record = null }) {
  if (record?.socket !== socket) return null;
  const chosen = holderCandidates(processes, { socket, uid }).filter(item => isRecordedServer(item, record, socket));
  return chosen.length === 1 ? chosen[0] : null;
}
/**
 * プロセスの一覧から、このソケットの保持役のサーバーが無いと言えるかを決める。
 * 候補か、記録したサーバーのプロセスが1つでも生きていれば 'unconfirmed'。except（接続しているサーバー）は数えない。
 */
function serverPresence(processes, { socket, uid, record = null, except = null }) {
  const found = [...holderCandidates(processes, { socket, uid }), ...processes.filter(item => isRecordedServer(item, record, socket))];
  return found.some(item => item.pid !== except?.pid) ? 'unconfirmed' : 'absent';
}
const PROCESS_ARGUMENTS = ['-A', '-ww', '-o', 'uid=', '-o', 'pid=', '-o', 'lstart=', '-o', 'command='];
const processListOptions = env => ({ env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 2000, maxBuffer: 16 * 1024 * 1024 });
function runFile(file, args, options) {
  return new Promise((resolve, reject) => execFile(file, args, options, (error, stdout) => (error ? reject(error) : resolve(stdout))));
}
async function listProcessLines(env, signal) {
  return parseProcessLines(await runFile('ps', PROCESS_ARGUMENTS, { ...processListOptions(env), signal }));
}
// tmux を使えない環境（Windows）には、保持役のサーバーは無い。一覧を取れなければ 'unconfirmed'。
async function holderServerPresence(socket, { env = process.env, record = null, except = null, signal, uid = process.getuid?.() } = {}) {
  if (process.platform === 'win32') return 'absent';
  try { return serverPresence(await listProcessLines(env, signal), { socket, uid, record, except }); }
  catch (error) { console.warn('tmux holder processes could not be listed:', error.message); return 'unconfirmed'; }
}
// OS が持っている、そのプロセスが実行しているファイルの識別情報（デバイス番号:inode）。取れなければ null。
// 起動後にファイルが置き換わったり消されたりしても、起動時のファイルの値が返る。
async function executableIdentity(pid, env = process.env) {
  try {
    if (process.platform === 'linux') {
      const { dev, ino } = await fs.promises.stat(`/proc/${pid}/exe`, { bigint: true });
      return `${dev}:${ino}`;
    }
    if (process.platform !== 'darwin') return null;
    // txt の先頭が実行ファイルで、続くのは読み込んだライブラリ。
    const output = await runFile('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-FDi'], { env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 2000 });
    const [, device, inode] = /^D(0x[0-9a-f]+)\ni(\d+)$/m.exec(output) || [];
    return inode ? `${BigInt(device)}:${inode}` : null;
  } catch (_) { return null; }
}
const recoveries = new Map(); // ソケット → 進行中の復旧
async function signalHolderServer(socket, { env, record, uid }) {
  const server = chooseHolderServer(await listProcessLines(env), { socket, uid, record });
  if (!server) return false;
  if (!record.executable || await executableIdentity(server.pid, env) !== record.executable) {
    console.warn('tmux holder server executable could not be confirmed');
    return false;
  }
  // 合図の直前に、同じプロセスのままかを照合し直す。
  const unchanged = (await listProcessLines(env)).some(item => ['pid', 'uid', 'startedAt', 'command'].every(key => item[key] === server[key]));
  if (!unchanged) return false;
  process.kill(server.pid, 'SIGUSR1');
  return true;
}
/**
 * ソケットが無いのに動き続けている保持役のサーバーに、SIGUSR1 でソケットを作り直させる。戻るのは待たない。
 * 照合できない場合は何も送らない。同じソケットの復旧は、同時に1つだけ進める。
 *
 * @returns {Promise<boolean>} 合図を送ったか
 */
function recoverHolderSocket(socket, { env = process.env, record = null, uid = process.getuid?.() } = {}) {
  let running = recoveries.get(socket);
  if (!running) {
    running = signalHolderServer(socket, { env, record, uid })
      .catch(error => { console.warn('tmux holder socket could not be restored:', error.message); return false; })
      .finally(() => recoveries.delete(socket));
    recoveries.set(socket, running);
  }
  return running;
}
// 作り直しの途中は権限が揃っていないことがあるため、安全と確かめられるソケットだけを使える扱いにする。
function isHolderSocketReady(socket) {
  try { return isSafeSocketPresent(socket); } catch (_) { return false; }
}
// 中断のシグナルを受けたら、共有している処理は止めずに、この呼び出しの待ちだけをやめる。
function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

class PaneAdapter {
  constructor(holder, paneId, pid, windowId) {
    this.holder = holder;
    this.paneId = paneId;
    this.windowId = windowId;
    this.pid = Number(pid);
    this.isTmuxPane = true;
    this.residentToken = null; // 常駐ペインの所有者トークン。設定とメモリの値は setResidentToken だけが更新する。
    this.events = new EventEmitter();
    this.decoder = new TextDecoder();
    this.exited = false;
    this.replay = null;
  }
  // 保持役のウィンドウの印とメモリの値を一緒に更新する（以後ペインごとの照会は不要）。設定に失敗したらメモリも変えない。
  // null は消去（手放し）。消去は、tmux への指示が失敗してもメモリの値を先に消し、失敗は呼び出し側へ返す。
  setResidentToken(token) {
    if (token === null) {
      this.residentToken = null;
      this.holder.command(['set-option', '-w', '-u', '-t', this.windowId, '@vk_resident_token']);
      return;
    }
    if (!isValidConversationId(token)) throw new Error('invalid resident token');
    this.holder.command(['set-option', '-w', '-t', this.windowId, '@vk_resident_token', token]);
    this.residentToken = token;
  }
  // immediate は起動の処理が書く行と、画面を見て自動で送る入力の指定。画面の復元中でもその場で送る。
  // 先に保留した入力があれば、それを送ってから送る。
  write(data, { immediate = false } = {}) {
    if (this.exited || isTerminalQueryReplyOnly(data)) return;
    if (this.replay) {
      if (!immediate) { this.replay.inputs.push(data); return; }
      this.sendHeldInput();
    }
    this.sendKeys(data);
  }
  // 復元で保留した入力を順に端末へ送り、送った分を返す。保留からは取り除く。
  sendHeldInput() {
    const held = this.replay?.inputs.splice(0) ?? [];
    for (const data of held) this.sendKeys(data);
    return held;
  }
  sendKeys(data) {
    const keys = encodeKeys(data);
    // 制御クライアントへの入力は順序を保ち、長い入力も main を止めずに送る。
    for (let i = 0; i < keys.length; i += 128) this.holder.queueKeys(['send-keys', '-t', this.paneId, '-H', ...keys.slice(i, i + 128)]);
  }
  resize(cols, rows) {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) throw new Error('invalid pane size');
    if (this.exited) return;
    // 復元の取得中は tmux の大きさを変えない（画面・履歴・モードを同じ大きさの時点で揃えるため）。最後の大きさだけ覚える。
    if (this.replay?.resizeHeld) { this.pendingSize = { cols, rows }; return; }
    this.holder.sendControl(['resize-window', '-t', this.windowId, '-x', String(cols), '-y', String(rows)]);
  }
  // 取得の間だけリサイズを保留する。保留は、その取得が始めた復元に付ける（復元が替われば自然に消える）。
  holdResize(replay) { if (replay && this.replay === replay) replay.resizeHeld = true; }
  // 取得が終わったら（成功・失敗とも）保留した大きさを1回だけ反映する。作り直された復元には触れない。
  releaseResize(replay) {
    if (!replay || this.replay !== replay) return;
    replay.resizeHeld = false;
    this.flushResize();
  }
  flushResize() {
    const size = this.pendingSize;
    this.pendingSize = null;
    if (size && !this.exited) this.resize(size.cols, size.rows);
  }
  kill() {
    if (this.exited) return;
    this.holder.sendControl(['kill-pane', '-t', this.paneId]);
    this.exit();
  }
  onData(callback) { this.events.on('data', callback); return { dispose: () => this.events.off('data', callback) }; }
  // 画面だけへ流す内容（復元した内容と、復元中に保留した出力）の受け取り。
  onScreen(callback) { this.events.on('screen', callback); return { dispose: () => this.events.off('screen', callback) }; }
  onExit(callback) { this.events.on('exit', callback); return { dispose: () => this.events.off('exit', callback) }; }
  // 届いた出力は、復元中でもそのまま onData へ渡す。画面へ送る分の保留は holdScreen で行う。
  output(bytes) {
    this.events.emit('data', this.decoder.decode(bytes, { stream: true }));
  }
  // 復元中は画面へ送る分を保留して true を返す。復元中でなければ何もせず false。
  holdScreen(data) {
    if (!this.replay) return false;
    // 取得中の出力は、取得結果に含まれれば捨てる。履歴の取得が失敗したときだけ、流し直すために残す。
    const queue = this.replay.phase === 'capturing' ? this.replay.captured : this.replay.outputs;
    queue.push(data);
    if (queue.length > 10000) queue.shift();
    return true;
  }
  beginReplay() {
    // 画面の準備前に履歴を流すと出力が失われるため、準備完了か描画放棄まで待つ。
    // 前の復元が終わらないうちに作り直した場合も、保留していた入力は捨てずに引き継ぐ（issue #649）。
    // 出力は新しい復元の履歴の採取に含まれるため引き継がない。
    this.replay = { phase: 'capturing', outputs: [], captured: [], inputs: this.replay?.inputs ?? [] };
  }
  // replay を渡したときは、その復元が今も続いているときだけ進める（作り直した後の新しい復元に触れない）。
  endCapture(replay = this.replay) {
    if (!this.replay || this.replay !== replay) return;
    this.replay.phase = 'buffering';
    // 履歴の取得に成功したので、取得中の出力は履歴に含まれている。
    this.replay.captured = [];
  }
  /**
   * 代替画面（アプリが画面全体を描き替える表示）の復元用の文字列を組み立てる。
   * 履歴の先頭には代替画面の裏にある通常画面の履歴が含まれるため、行数で分けて通常画面へ流し、
   * 代替画面へは改行ではなく行位置を指定して描く（画面側の行数が tmux とずれても行が混ざらない）。
   * 画面の行が取得できなかったときは、従来どおり代替画面へ切り替えてから履歴をそのまま流す。
   *
   * @param {string} history capture-pane -S - の結果（行は \r\n でつなぐ）
   * @param {string|undefined} screen 代替画面の見えている行だけの取得結果（行数の目安にだけ使う）
   * @returns {string} 代替画面への切り替えを含む文字列
   */
  buildAlternateScreenReplay(history, screen) {
    const alternate = '\x1b[?1049h';
    if (typeof screen !== 'string' || screen === '') return alternate + history;
    const historyLines = history.split('\r\n');
    const screenLines = screen.split('\r\n');
    // 履歴の末尾 screenLines.length 行が代替画面の行で、それより前が通常画面の履歴。
    const normalLines = historyLines.slice(0, Math.max(0, historyLines.length - screenLines.length));
    const normal = normalLines.length ? `${normalLines.join('\r\n')}\r\n` : '';
    // 行末の折り返しを止め、幅いっぱいの行で次の行へ送られないようにする。
    // 描く行は、復元の取得を終えた時点の履歴の末尾から取る（行数だけ screen から借りる）。
    const paintedLines = historyLines.slice(normalLines.length);
    // tmux の capture-pane -e は色や装飾を行をまたいで持ち越して出す（行ごとにリセットしない）ため、
    // 行の前後でリセットせず、行位置の指定だけを挟む。最後に1回だけ戻し、続く出力へ装飾を漏らさない。
    const painted = paintedLines.map((line, index) => `\x1b[${index + 1};1H${line}`).join('');
    // xterm は 1049h の時点のペン（次に書く文字の装飾）を保存し、代替画面を抜けると復元する。
    // 通常画面の履歴の末尾の装飾（赤など）が残ったまま切り替えると、抜けた後の通常画面へ漏れるため、
    // 切り替える前にリセットする。ただし代替画面の先頭の行は capture-pane -e の持ち越しで
    // 通常画面の末尾の装飾を前提にしているため、切り替えた後でその装飾をかけ直す。
    // （tmux 側で続いている装飾は取得できないため、末尾のリセットでは消える。）
    const carried = this.activeSgrAtEnd(normal);
    return `${normal}\x1b[0m${alternate}${carried}\x1b[?7l${painted}\x1b[0m\x1b[?7h`;
  }
  /**
   * 文字列の末尾で有効な装飾（SGR）を、かけ直せる SGR の並び（指定ごとに別の SGR）として返す。何も有効でなければ空文字。
   * 最後のリセット（0 や空）より後の指定を順に並べる。38/48/58 の 5;n・2;r;g;b は1つの指定として扱い、
   * その中の 0 をリセットと誤認しない。同じ指定が繰り返されたときは最後の1つだけ残す。
   *
   * @param {string} text 制御シーケンスを含む文字列
   * @returns {string} 例: '\x1b[1m\x1b[31m'
   */
  activeSgrAtEnd(text) {
    // 追加順を保つ Map で持ち、指定ごとの全件走査をやめて処理時間を件数に比例させる。
    const active = new Map();
    for (const match of text.matchAll(/\x1b\[([0-9;:]*)m/g)) {
      const tokens = match[1].split(';');
      for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        if (token === '' || /^0+$/.test(token)) { active.clear(); continue; }
        let entry = token;
        if (/^(38|48|58)$/.test(token)) {
          const length = tokens[index + 1] === '5' ? 3 : tokens[index + 1] === '2' ? 5 : 1;
          entry = tokens.slice(index, index + length).join(';');
          index += length - 1;
        }
        active.delete(entry);
        active.set(entry, entry);
      }
    }
    // xterm.js は1つの SGR から読む値が32個までのため、指定ごとに別の SGR にして出す。
    return Array.from(active.values(), entry => `\x1b[${entry}m`).join('');
  }
  /**
   * 取得した画面を、画面側（xterm.js）へ流して復元を終える。
   * 代替画面のときは、履歴（通常画面の履歴＋代替画面の行）を分け、通常画面の履歴は通常画面へ、
   * 代替画面の行は行位置を指定して描く。
   *
   * @param {string} history capture-pane -S - の結果
   * @param {string} modes 入力モードなどを戻す制御シーケンス
   * @param {string} [screen] 代替画面の見えている行だけの取得結果（取得できなかったときは未指定）
   */
  finishReplay(history, modes, screen) {
    if (!this.replay) return;
    const alternate = '\x1b[?1049h';
    if (modes.includes(alternate)) {
      this.events.emit('screen', this.buildAlternateScreenReplay(history, screen) + modes.replace(alternate, ''));
    } else {
      this.events.emit('screen', history + modes);
    }
    // 履歴を取得できなかったときに残っている、取得中の出力（取得済みの画面に含まれない分）も流し直す。
    for (const data of this.replay.captured ?? []) this.events.emit('screen', data);
    for (const data of this.replay.outputs) this.events.emit('screen', data);
    const inputs = this.replay.inputs;
    this.replay = null;
    this.flushResize();
    for (const data of inputs) this.write(data);
  }
  exit() {
    if (this.exited) return;
    this.exited = true;
    this.events.emit('exit', { exitCode: 0, signal: 0 });
    this.holder.panes.delete(this.paneId);
  }
}

class TmuxHolder {
  constructor({ env = process.env, home = os.homedir(), tmux = 'tmux', config = path.join(__dirname, '..', 'tmux-holder.conf'), verifyAttach = null, record = () => null, presence } = {}) {
    this.env = serverEnvironment(env);
    // 実行ディレクトリを作る前に tmux 不在を確定する。
    try {
      const version = execFileSync(tmux, ['-V'], { env: serverEnvironment(env), encoding: 'utf8', timeout: 5000 });
      if (!supportsHolderCommands(version)) throw new Error(`tmux 3.0 or newer is required (found ${version.trim() || 'unrecognized version'})`);
    }
    catch (error) { if (error.code === 'ENOENT') { error.code = 'TMUX_NOT_FOUND'; } throw error; }
    this.socket = createHolderSocketPath(env, home);
    this.tmux = tmux;
    this.config = config;
    this.record = record; // 保存してある、接続したサーバーの記録。
    this.panes = new Map();
    this.closedWindows = new Set(); // 終了の通知が届いたウィンドウ（番号は使い回されない）。
    this.buffer = '';
    this.keyQueues = new Map();
    this.keyScheduled = false;
    this.controlRequests = [];
    this.controlBlock = null;
    this.initialControlBlock = true;
    this.session = `vk-terminals-${process.pid}`;
    const lock = path.join(path.dirname(this.socket), 'tmux.lock');
    let lockFd;
    let created = false;
    try {
      try { lockFd = fs.openSync(lock, 'wx', 0o600); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = Number(fs.readFileSync(lock, 'utf8').trim());
        if (!Number.isSafeInteger(owner) || owner < 1) throw error;
        try { process.kill(owner, 0); throw error; }
        catch (checkError) { if (checkError.code !== 'ESRCH') throw checkError; }
        fs.unlinkSync(lock);
        lockFd = fs.openSync(lock, 'wx', 0o600);
      }
      fs.writeSync(lockFd, String(process.pid));
      const attach = () => {
        if (!isSafeSocketPresent(this.socket)) return;
        let sessions;
        try { sessions = this.command(['list-sessions', '-F', `${SERVER_FORMAT} #{session_name}`]); } catch (error) {
          const detail = String(error.stderr || error.message || '');
          if (!/no server running|connection refused|error connecting to|failed to connect/i.test(detail)) throw error;
          sessions = null;
        }
        if (sessions === null) fs.unlinkSync(this.socket);
        else {
          const listed = splitServerRows(sessions);
          const holderSession = listed.body.split('\n').find(name => /^vk-terminals-\d+$/.test(name));
          if (!holderSession) throw new Error('tmux holder socket is in use');
          if (verifyAttach && verifyAttach({ stage: 'attach', tmuxPath: tmux, socket: this.socket, paneId: null }) !== true) {
            const error = new Error('tmux holder verification failed');
            error.code = 'HOLDER_VERIFICATION_FAILED';
            throw error;
          }
          this.session = holderSession;
          this.server = listed.server;
          if (this.command(['list-clients', '-t', holderSession, '-F', '#{client_pid}']).trim()) throw new Error('tmux holder socket is in use');
          this.reattached = true;
        }
      };
      attach();
      // 動いているかもしれないサーバーがあるあいだは、同じソケットに新しいサーバーを作らない。
      // presence は、呼び出し側が直前に非同期で調べた結果。無いと確かめたときだけ新しく作る。
      if (!this.reattached && presence !== 'absent') {
        throw Object.assign(new Error('tmux holder server could not be reconnected'), { code: 'HOLDER_UNCONFIRMED' });
      }
      // 残留した 0600 スクリプトを次回起動時に掃除する。
      for (const name of fs.readdirSync(path.dirname(this.socket))) {
        if (/^pane-\d+-[a-f0-9]{16}\.sh$/.test(name)) {
          const file = path.join(path.dirname(this.socket), name);
          const stat = fs.lstatSync(file);
          if (stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.()) fs.unlinkSync(file);
        }
      }
      // 排他中にサーバーと制御クライアントを作る。
      if (!this.reattached) {
        // -P -F は、サーバーの照合に使う引数の並び（-n holder まで）より後に置く。
        let identity;
        try { identity = this.command(['new-session', '-d', '-s', this.session, '-n', 'holder', '-P', '-F', SERVER_FORMAT, 'sleep', '2147483647']); }
        catch (error) {
          error.serverMayRemain = true; // exit-empty off のため、セッションを作れなくてもサーバーは残りうる。
          throw error;
        }
        created = true;
        this.server = parseServerIdentity(identity); // 読めなくても接続は続ける。
      }
      isSafeSocketPresent(this.socket);
      this.control = spawn(tmux, ['-S', this.socket, '-f', config, '-C', 'attach-session', '-t', this.session], { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      if (this.control) this.control.kill();
      if (created) {
        // 終了を指示できなかったサーバーは、残っている扱いにする。
        try {
          if (!isSafeSocketPresent(this.socket)) throw new Error('tmux socket is missing');
          this.command(['kill-server']);
          fs.unlinkSync(this.socket);
        } catch (_) { error.serverMayRemain = true; }
      }
      throw error;
    } finally {
      if (lockFd !== undefined) { fs.closeSync(lockFd); fs.unlinkSync(lock); }
    }
    this.active = true;
    this.control.stdout.setEncoding('latin1');
    this.control.stdout.on('data', data => this.accept(data));
    this.control.stderr.resume();
    this.control.on('error', () => this.controlStopped());
    this.control.on('exit', () => this.controlStopped());
  }
  // 停止の照会と指示を結び付ける tmux サーバーの識別情報。ふだんは接続・一覧・作成の応答から控える。
  // 控えが無いときだけ非同期で照会し、進行中の照会は共有する。取得できないあいだは null で、次の機会に取り直す。
  identifyServer({ signal } = {}) {
    if (this.server) return Promise.resolve(this.server);
    this.identifying ||= this.run(['display-message', '-p', SERVER_FORMAT])
      .then(output => { this.server ||= parseServerIdentity(output); },
        error => { console.warn('tmux holder server could not be identified:', error.message); })
      .then(() => { this.identifying = null; return this.server || null; });
    return abortable(this.identifying, signal);
  }
  /** 次の起動で照合できるよう保存する、接続したサーバーの記録。識別できなければ null。 */
  async serverRecord() {
    const server = await this.identifyServer();
    if (!server) return null;
    const executable = await executableIdentity(server.pid, this.env);
    return { ...server, socket: this.socket, ...(executable ? { executable } : {}) };
  }
  controlStopped() {
    if (!this.active) return;
    this.active = false;
    this.keyQueues.clear();
    this.keyScheduled = false;
    for (const request of this.controlRequests) { clearTimeout(request.timer); request.reject?.(new Error('tmux control client stopped')); }
    this.controlRequests = [];
    this.controlBlock = null;
    for (const pane of [...this.panes.values()]) {
      try { if (isSafeSocketPresent(this.socket)) this.command(['kill-window', '-t', pane.windowId]); }
      catch (_) {}
      pane.exit();
    }
  }
  sendControl(args) {
    if (!this.active || this.control.stdin.destroyed) return;
    this.controlRequests.push({});
    this.control.stdin.write(`${args.map(escapeTmuxArgument).join(' ')}\n`);
  }
  queueKeys(args) {
    if (!this.active) return;
    const paneId = args[2];
    if (!this.keyQueues.has(paneId)) this.keyQueues.set(paneId, []);
    this.keyQueues.get(paneId).push(args);
    this.drainKeys();
  }
  drainKeys() {
    if (this.keyScheduled || !this.active) return;
    this.keyScheduled = true;
    setImmediate(() => {
      this.keyScheduled = false;
      if (!this.active || this.control.stdin.destroyed) return;
      // 1 周につき各ペイン 1 行ずつ送り、大量入力が別ペインを塞がないようにする。
      for (const [id, queue] of this.keyQueues) {
        const args = queue.shift();
        if (!queue.length) this.keyQueues.delete(id);
        if (args) this.controlRequests.push({});
        if (args && !this.control.stdin.write(`${args.map(escapeTmuxArgument).join(' ')}\n`)) {
          this.control.stdin.once('drain', () => this.drainKeys());
          return;
        }
      }
      if (this.keyQueues.size) this.drainKeys();
    });
  }
  /**
   * ソケットが使えれば true。消えていれば、サーバーに作り直させる合図を送る（戻るのは待たず、次の呼び出しが拾う）。
   */
  async recoverSocket({ signal } = {}) {
    if (isHolderSocketReady(this.socket)) return true;
    await abortable(recoverHolderSocket(this.socket, { env: this.env, record: this.record() }), signal);
    return isHolderSocketReady(this.socket);
  }
  command(args) {
    isSafeSocketPresent(this.socket);
    return execFileSync(this.tmux, ['-S', this.socket, '-f', this.config, ...args.map(escapeTmuxArgument)], { env: this.env, encoding: 'utf8', timeout: 5000 });
  }
  // 制御クライアントを通さず、別の tmux を非同期で呼ぶ。制御クライアントが落ちていても届き、応答が遅くても main を止めない。
  run(args, { signal } = {}) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      execFile(this.tmux, ['-S', this.socket, '-f', this.config, ...args.map(escapeTmuxArgument)], { env: this.env, encoding: 'utf8', timeout: 3000, signal },
        (error, stdout, stderr) => (error ? reject(Object.assign(error, { stderr })) : resolve(stdout)));
    });
  }
  // 接続した tmux サーバーのプロセスが終了したことを確かめられたときだけ true。
  async serverEnded({ signal, server = this.server } = {}) {
    return serverProcessEnded(server, { signal, env: this.env });
  }
  /**
   * このペインが tmux に残っているか。残っていれば true、消えたと確かめられれば false、分からなければ例外。
   * ソケットが無い・接続できないだけでは消えたと扱わず、接続したサーバーの終了を確かめる。
   * ペインの照合は、サーバー・ペイン番号・プロセス番号で行う。
   */
  async hasPane({ paneId, pid, server }, { signal } = {}) {
    let failure;
    // 前のアプリから引き継いだ控えは、そのときのサーバー（server）で照合する。
    let expected = server || this.server;
    try {
      if (!await this.recoverSocket({ signal })) throw new Error('tmux holder socket is not restored yet');
      if (!expected && this.active) expected = await this.identifyServer({ signal });
      const identity = `${expected?.pid} ${expected?.startTime}`;
      const output = await this.run(['list-panes', '-a', '-F', '#{pid} #{start_time} #{pane_id} #{pane_pid}'], { signal });
      const lines = output.split('\n').filter(Boolean);
      // サーバーを識別できていないあいだは、同じペインが見えたときだけそのサーバーを控える。消えたとは判断しない。
      if (!expected) {
        const found = lines.find(line => line.endsWith(` ${paneId} ${pid}`));
        this.server = found ? parseServerIdentity(found.split(' ').slice(0, 2).join(' ')) : null;
        if (this.server) return true;
        throw new Error('tmux holder server is not identified');
      }
      if (lines.includes(`${identity} ${paneId} ${pid}`)) return true;
      if (lines.some(line => line.startsWith(`${identity} `))) return false;
      // 一覧が空のときは、応答したサーバーを別に確かめる。
      if (!lines.length && (await this.run(['display-message', '-p', '#{pid} #{start_time}'], { signal })).trim() === identity) return false;
      throw new Error('tmux holder server has changed');
    } catch (error) { failure = error; }
    if (await this.serverEnded({ signal, server: expected })) return false;
    throw failure;
  }
  /**
   * ペインを終了し、消えたことを確かめる。残っている・確かめられないときは例外。
   * beforeSignal（任意）は、ペインが残っていると確かめたあと、終了の指示を送る直前に同期で呼ぶ。true でなければ何も送らず 'deferred' を返す。
   */
  async killPaneConfirmed(pane, { signal, beforeSignal } = {}) {
    if (!await this.hasPane(pane, { signal })) return;
    if (beforeSignal && beforeSignal() !== true) return 'deferred';
    let failure;
    // 停止する対象の照合は、終了の指示と同じ操作の中で行う。
    // 直前に自然終了したペインは失敗するため、成否は下の問い合わせで決める。
    try {
      const server = pane.server || this.server;
      await this.run(['if-shell', '-F', '-t', pane.paneId,
        `#{==:#{pid} #{start_time} #{pane_id} #{pane_pid},${server.pid} ${server.startTime} ${pane.paneId} ${pane.pid}}`,
        `kill-pane -t ${pane.paneId}`], { signal });
    } catch (error) { failure = error; }
    if (await this.hasPane(pane, { signal })) throw new Error(`tmux pane ${pane.paneId} is still running${failure ? `: ${failure.message}` : ''}`);
  }
  createPane({ shell, cwd, env, termId, cols = 80, rows = 24 }) {
    if (!this.active) throw new Error('tmux control client stopped');
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) throw new Error('invalid pane size');
    const script = createPaneEnvironmentScript(path.dirname(this.socket), env, shell);
    let output;
    try {
      output = this.command(['new-window', '-d', '-P', '-F', `#{pane_id} #{pane_pid} #{window_id} ${SERVER_FORMAT}`, '-t', this.session, '-c', cwd.replace(/#/g, '##'), 'env', '-i', '/bin/sh', script]).trim();
    } catch (error) { try { fs.unlinkSync(script); } catch (_) {} throw error; }
    const [id, pid, windowId, ...server] = output.split(' ');
    if (!/^%\d+$/.test(id) || !/^\d+$/.test(pid) || !/^@\d+$/.test(windowId)) {
      try { fs.unlinkSync(script); } catch (_) {}
      throw new Error('tmux returned invalid pane identity');
    }
    if (termId) this.command(['set-option', '-w', '-t', windowId, '@vk_term_id', String(termId)]);
    this.server ||= parseServerIdentity(server.join(' '));
    const pane = new PaneAdapter(this, id, pid, windowId);
    this.panes.set(id, pane);
    pane.resize(cols, rows);
    return pane;
  }
  listPanes() {
    const { server, body } = splitServerRows(this.command(['list-panes', '-a', '-F', `${SERVER_FORMAT} ${LIST_PANES_FORMAT}`]));
    this.server ||= server;
    return parseListedPanes(body);
  }
  /**
   * ペインの一覧と、応答したサーバーの識別情報を、同じ1回の照会で取る。取れないときは例外（空の一覧と区別する）。
   *
   * @returns {Promise<{server: object, panes: object[]}>}
   */
  async listPanesConfirmed({ signal } = {}) {
    if (!await this.recoverSocket({ signal })) throw new Error('tmux holder socket is not restored yet');
    const { server, body } = splitServerRows(await this.run(['list-panes', '-a', '-F', `${SERVER_FORMAT} ${LIST_PANES_FORMAT}`], { signal }));
    if (!server) throw new Error('tmux holder server did not answer the pane list');
    this.server ||= server;
    return { server, panes: parseListedPanes(body) };
  }
  // 秘密でない値（接続情報のフォルダ名と世代番号）だけをペインのウィンドウに置く（issue #587）。
  setBackgroundWorkValues(windowId, { backgroundWorkDir, agentGeneration }) {
    if (!/^@\d+$/.test(windowId)) throw new Error('invalid tmux window');
    if (backgroundWorkDir === null) this.command(['set-option', '-w', '-u', '-t', windowId, '@vk_bg_dir']);
    else if (/^background-work-[A-Za-z0-9]+$/.test(backgroundWorkDir)) this.command(['set-option', '-w', '-t', windowId, '@vk_bg_dir', backgroundWorkDir]);
    else throw new Error('invalid background work directory name');
    if (!Number.isSafeInteger(agentGeneration) || agentGeneration < 0) throw new Error('invalid agent generation');
    this.command(['set-option', '-w', '-t', windowId, '@vk_agent_generation', String(agentGeneration)]);
  }
  attachPane(identity) {
    const pane = new PaneAdapter(this, identity.paneId, identity.pid, identity.windowId);
    pane.residentToken = identity.residentToken ?? null;
    this.panes.set(identity.paneId, pane);
    return pane;
  }
  // endsCapture が false の取得は、完了しても復元の「取得中」を終えない（続く取得の完了で終える）。
  capturePane(paneId, { visibleOnly = false, endsCapture = true } = {}) {
    if (!this.active) return Promise.reject(new Error('tmux control client stopped'));
    if (!this.panes.has(paneId)) return Promise.reject(new Error('pane missing'));
    return new Promise((resolve, reject) => {
      // 取得を始めた時点の復元だけを、取得の完了（%end）で次の段階へ進める（issue #649）。
      const request = { paneId, replay: this.panes.get(paneId).replay ?? null, endsCapture, resolve, reject, lines: [] };
      request.timer = setTimeout(() => {
        request.reject(new Error('tmux capture timed out'));
        request.reject = null;
      }, 5000);
      // visibleOnly は履歴を含めず、今見えている画面の行だけを取る。
      this.sendControl(visibleOnly ? ['capture-pane', '-p', '-e', '-t', paneId] : ['capture-pane', '-p', '-e', '-S', '-', '-t', paneId]);
      Object.assign(this.controlRequests[this.controlRequests.length - 1], request);
    });
  }
  // 1行の結果を返す display-message を、応答の順序（controlRequests）を保って送る。
  requestDisplay(paneId, format) {
    return new Promise((resolve, reject) => {
      const request = { resolve, reject };
      request.timer = setTimeout(() => { request.reject(new Error('tmux display timed out')); request.reject = null; }, 5000);
      this.controlRequests.push(request);
      this.control.stdin.write(`display-message -p -t ${paneId} "${format}"\n`);
    });
  }
  /**
   * 履歴・見えている行・入力モードをまとめて取る。
   * - 取得の間は、そのペインのリサイズを tmux へ送らず保留する（取得が終わったら最後の大きさを1回だけ反映）。
   *   tmux の大きさを変えるのはこのアプリの要求だけなので、画面・履歴・モードは同じ大きさの時点のものになる。
   * - 履歴の取得に失敗（またはタイムアウト）したときは、取得済みの画面を履歴の代わりにする。
   *   両方失敗したときだけ reject する（取得中の出力はペイン側に残り、復元時に流し直される）。
   * - 取得を始めた復元（replay）だけを触る。取得の途中で復元が作り直されたら、新しい復元には何もしない。
   */
  async capturePaneWithMode(paneId, modeFormat) {
    const modeUsable = this.active && /^%\d+$/.test(paneId) && typeof modeFormat === 'string' && /^#\{[\w]+\}(?:[ #{}\w|])*$/u.test(modeFormat);
    if (!modeUsable) {
      return this.capturePane(paneId).then(value => ({ history: value, screen: undefined, modeOutput: '' }));
    }
    const pane = this.panes.get(paneId);
    const replay = pane?.replay ?? null;
    pane?.holdResize(replay);
    try {
      // 応答は送った順に返るので、画面 → 履歴 → モードの順で送る。
      // 画面の取得の終わりでは取得中を終えず、履歴の取得の完了でだけ終える。
      const screenRequest = this.capturePane(paneId, { visibleOnly: true, endsCapture: false }).catch(() => undefined);
      const historyRequest = this.capturePane(paneId).then(value => ({ value }), () => ({ value: undefined }));
      const modeRequest = this.requestDisplay(paneId, modeFormat).catch(() => '');
      const [screen, { value: history }, modeOutput] = await Promise.all([screenRequest, historyRequest, modeRequest]);
      if (history === undefined) {
        if (screen === undefined) throw new Error('tmux capture failed');
        return { history: screen, screen, modeOutput, historyFailed: true };
      }
      return { history, screen, modeOutput };
    } finally {
      pane?.releaseResize(replay);
    }
  }
  accept(chunk) {
    this.buffer += chunk;
    let end;
    while ((end = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, end).replace(/\r$/, '');
      this.buffer = this.buffer.slice(end + 1);
      const begin = /^%begin (\d+ \d+ \d+)$/.exec(line);
      if (begin && !this.controlBlock) {
        this.controlBlock = { marker: begin[1], request: this.initialControlBlock ? null : this.controlRequests[0], lines: [] };
        this.initialControlBlock = false;
        continue;
      }
      if (this.controlBlock) {
        const ending = /^%(end|error) (\d+ \d+ \d+)$/.exec(line);
        if (ending && ending[2] === this.controlBlock.marker) {
          const block = this.controlBlock;
          this.controlBlock = null;
          const request = block.request;
          if (request) this.controlRequests.shift();
          if (request) clearTimeout(request.timer);
          if (request?.paneId) {
            const pane = this.panes.get(request.paneId);
            if (ending[1] === 'error') request.reject?.(new Error('tmux capture failed'));
            else {
              if (request.endsCapture !== false) pane?.endCapture(request.replay);
              // 見えている行の取得に成功したら、それまでの出力は取得結果に含まれる（以後の出力だけを残す）。
              else if (pane?.replay && pane.replay === request.replay) pane.replay.captured = [];
              request.resolve(Buffer.from(block.lines.join('\r\n'), 'latin1').toString('utf8'));
            }
          } else if (request?.resolve) {
            if (ending[1] === 'error') request.reject?.(new Error('tmux control command failed'));
            else request.resolve(Buffer.from(block.lines.join('\r\n'), 'latin1').toString('utf8'));
          }
          continue;
        }
        this.controlBlock.lines.push(line);
        continue;
      }
      const match = /^%output (%\d+) (.*)$/.exec(line);
      if (match) this.panes.get(match[1])?.output(decodeOutput(match[2]));
      const closed = /^%(?:unlinked-)?window-close (@\d+)/.exec(line);
      if (closed) {
        this.closedWindows.add(closed[1]);
        for (const pane of this.panes.values()) if (pane.windowId === closed[1]) pane.exit();
      }
    }
  }
  disconnect() {
    for (const request of this.controlRequests) { clearTimeout(request.timer); request.reject?.(new Error('tmux control client disconnected')); }
    this.controlRequests = [];
    this.active = false;
    this.keyQueues.clear();
    this.keyScheduled = false;
    this.control.kill();
    this.panes.clear();
  }
  close() {
    this.keyQueues.clear();
    this.keyScheduled = false;
    for (const pane of [...this.panes.values()]) pane.exit();
    try { if (isSafeSocketPresent(this.socket)) this.command(['kill-server']); }
    finally {
      this.active = false;
      this.control.kill();
      if (isSafeSocketPresent(this.socket)) fs.unlinkSync(this.socket);
    }
  }
}

module.exports = { chooseHolderServer, serverPresence, parseProcessLines, holderServerPresence, recoverHolderSocket, isHolderSocketReady, executableIdentity, parseListedPanes, LIST_PANES_FORMAT, metadataPath, readPaneMetadata, writePaneMetadata, touchPaneMetadata, stopHolder, serverProcessEnded, SERVER_ENV_KEYS, serverEnvironment, supportsHolderCommands, isSafeSocketPresent, createHolderSocketPath, createPaneEnvironmentScript, encodeKeys, decodeOutput, TmuxHolder };
