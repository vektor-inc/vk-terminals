'use strict';

const { getPsPath } = require('./psPath');

const { quoteShellArgument: quoteForSingleShellArgument } = require('./restartAgent');
const { containsUserTerminalInput } = require('./terminalUserInput');
const { isShellName } = require('./shellQuoting');

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
// ucomm は空白を含みうるため、最後の列に置く。
const PS_ARGS = ['-A', '-o', 'pid=,ppid=,pgid=,tpgid=,stat=,lstart=,ucomm='];
const LSTART_TOLERANCE_MS = 2000;
const DEFAULT_ACQUISITION_TIMEOUT_MS = 750;
// 準備の合図（ready マーカー）を待つ上限（issue #843）。過ぎたら起動コマンドは書かず、起動していない失敗にする。
// VK Orchestrator の受領確認の時間切れ（180 秒）より十分短くする。さらに、restart-agent の応答を VK Orchestrator が
// 打ち切る 30 秒、信頼確認の自動応答の窓と作業ペインの起動の猶予（どちらも 30 秒）より短くするため、延ばすときはこれらも確かめる。
const DEFAULT_SHELL_READY_TIMEOUT_MS = 15_000;
// prepare の ready が解決する値。起動コマンドを書いてよいのは OK と FAILED だけ。
const SHELL_READY = Object.freeze({ OK: 'ok', FAILED: 'failed', TIMEOUT: 'timeout', CANCELLED: 'cancelled' });
// 起動時の設定が別のシェルへ exec すると、$SHELL 向けの準備コマンドでは合図が来ないため、準備の合図を待つ間に
// PTY の PID で動いているプログラム名を確かめる。合図がすぐ届く環境ではプロセスを調べないよう、初回も間隔を空ける。
const SHELL_SWITCH_CHECK_INTERVAL_MS = 2000;
// 一瞬だけ動くラッパーを切り替え先と取り違えないよう、同じ名前を 2 回続けて確かめる。
const SHELL_SWITCH_CONFIRM_MS = 500;
const MARKER_PREFIX = '\x1b]1337;VKAgentLifecycle=';
const READY_MARKER_PREFIX = '\x1b]1337;VKAgentLifecycleReady=';
const MOVE_MARKER_PREFIX = '\x1b]1337;VKAgentLifecycleMove=';
const MARKER_SUFFIX = '\x07';
// ps が連続 20 回失敗したペインだけ止める。即時失敗なら通常約 10 秒、
// 高頻度時は約 2 秒。2 秒のタイムアウトが続く場合は待ち間隔込みで約 42〜50 秒。
// 一時的な負荷では止めず、取得できない状態が続く場合だけ止める。
const PS_FAILURE_LIMIT = 20;

function isSameProcessStart(a, b) {
  const first = Date.parse(a);
  const second = Date.parse(b);
  return Number.isFinite(first) && Number.isFinite(second) && Math.abs(first - second) <= LSTART_TOLERANCE_MS;
}

function parseProcessTable(output) {
  if (typeof output !== 'string') throw new Error('invalid process table');
  const processes = new Map();
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\S+)\s+(.+?)\s*$/);
    if (!match) throw new Error('invalid process table');
    const [, pid, ppid, pgid, tpgid, stat, rest] = match;
    // 起動時刻の年より後ろがプログラム名（ucomm）。名前の列が無い出力は、全体を起動時刻とする。
    const [, lstart, ucomm] = rest.match(/^(.*?\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/) || [null, rest];
    processes.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), tpgid: Number(tpgid), stat, lstart, ...(ucomm ? { ucomm } : {}) });
  }
  if (processes.size === 0) throw new Error('invalid process table');
  return processes;
}

async function listProcessTable() {
  const { stdout } = await execFileAsync(getPsPath(), PS_ARGS, {
    encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024,
    killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C' },
  });
  return parseProcessTable(stdout);
}

// PID で動いているプログラムの名前（ログインシェルの先頭の "-" やパスを含まない）と、
// そのプロセスグループが端末の前景にあるか。
async function readShellProcess(pid) {
  const { stdout } = await execFileAsync(getPsPath(), ['-o', 'pgid=', '-o', 'tpgid=', '-o', 'ucomm=', '-p', String(pid)], {
    encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C' },
  });
  const match = stdout.match(/^\s*(\d+)\s+(-?\d+)\s+(.+?)\s*$/);
  return match ? { name: match[3], foreground: match[1] === match[2] } : null;
}

function isDescendant(processes, pid, ancestorPid, ancestorLstart) {
  const visited = new Set();
  let current = processes.get(pid);
  while (current && !visited.has(current.pid)) {
    if (current.pid === ancestorPid) return isSameProcessStart(current.lstart, ancestorLstart);
    visited.add(current.pid);
    current = processes.get(current.ppid);
  }
  return false;
}

function hasBaselineAncestor(processes, process, shell, baselineIdentities) {
  const visited = new Set();
  let current = process;
  while (current && current.pid !== shell.pid) {
    if (visited.has(current.pid)) return null;
    visited.add(current.pid);
    if (current.pid !== process.pid) {
      const baselineStart = baselineIdentities?.get(current.pid);
      if (baselineStart !== undefined) {
        if (!isSameProcessStart(current.lstart, baselineStart)) return null;
        return true;
      }
    }
    current = processes.get(current.ppid);
  }
  return current?.pid === shell.pid ? false : null;
}

// pid が子孫グループ（AI 本体のグループ以外）の追跡対象かを返す。
function isDescendantMember(trackedGroups, descendantGroupPgids, pid) {
  for (const [pgid, identities] of trackedGroups) {
    if (identities.has(pid)) return descendantGroupPgids.has(pgid);
  }
  return false;
}

function inspectLifecycle(snapshot, processes) {
  const shell = processes.get(snapshot.shellPid);
  if (!shell || !isSameProcessStart(shell.lstart, snapshot.shellLstart)) return { state: null, terminal: true, reason: 'shell-gone-or-replaced' };
  const trackedGroups = new Map([...snapshot.trackedGroups || []].map(([pgid, identities]) => [pgid, new Map(identities)]));
  const descendantGroupPgids = new Set(snapshot.descendantGroupPgids || []);
  const shellDescendants = [...processes.values()].filter((process) => {
    if (process.pid === shell.pid || !isDescendant(processes, process.pid, shell.pid, shell.lstart)) return false;
    const baselineStart = snapshot.baselineIdentities?.get(process.pid);
    return baselineStart === undefined || !isSameProcessStart(process.lstart, baselineStart);
  });
  const knownIdentities = new Map();
  for (const identities of trackedGroups.values()) {
    for (const [pid, lstart] of identities) knownIdentities.set(pid, lstart);
  }
  const aliveKnown = new Map();
  for (const [pid, lstart] of knownIdentities) {
    const process = processes.get(pid);
    if (!process) {
      // 終了した子の PID を追跡し続けると、再利用時に生存中の AI 本体まで失う。
      for (const identities of trackedGroups.values()) identities.delete(pid);
      continue;
    }
    if (!isSameProcessStart(process.lstart, lstart)) {
      // 子孫の PID が再利用されただけなら、その PID を追跡から外すだけにして AI 本体の見張りは続ける。
      if (isDescendantMember(trackedGroups, descendantGroupPgids, pid)) {
        for (const identities of trackedGroups.values()) identities.delete(pid);
        continue;
      }
      return { state: null, terminal: true, reason: 'ai-process-start-time-mismatch' };
    }
    aliveKnown.set(pid, process);
  }

  // identity は PGID や PPID より強い連続性の根拠になる。fresh snapshot 全体で照合し、
  // orphan 化や group 移動後も同じ PID + lstart を追跡し続ける。
  for (const process of aliveKnown.values()) {
    if (!Number.isSafeInteger(process.pgid) || process.pgid <= 0 || process.pgid === shell.pgid) {
      // 子孫のグループ値の異常は、その PID を追跡から外すだけにする。
      if (isDescendantMember(trackedGroups, descendantGroupPgids, process.pid)) {
        for (const identities of trackedGroups.values()) identities.delete(process.pid);
        aliveKnown.delete(process.pid);
        continue;
      }
      return { state: null, trackedGroups, hasAliveGroup: false, terminal: true, reason: 'ai-process-group-invalid' };
    }
    const belongedToPrimaryGroup = [...trackedGroups].some(([pgid, identities]) =>
      !descendantGroupPgids.has(pgid) && identities.has(process.pid));
    for (const identities of trackedGroups.values()) identities.delete(process.pid);
    let identities = trackedGroups.get(process.pgid);
    if (!identities) {
      identities = new Map();
      trackedGroups.set(process.pgid, identities);
      if (!belongedToPrimaryGroup) descendantGroupPgids.add(process.pgid);
    }
    if (belongedToPrimaryGroup) descendantGroupPgids.delete(process.pgid);
    identities.set(process.pid, process.lstart);
  }

  // 新規 member は、既知 identity と同じ group、または既知 identity の子孫である場合だけ追加する。
  // baseline 外という理由だけでは、既存 background job の子を今回世代へ取り込まない。
  const continuousProcesses = [...processes.values()].filter((process) => {
    if (process.pid === shell.pid || process.pgid === shell.pgid) return false;
    if ([...aliveKnown.values()].some((known) => known.pgid === process.pgid)) return true;
    return [...aliveKnown.values()].some((known) =>
      process.pid !== known.pid && isDescendant(processes, process.pid, known.pid, known.lstart));
  });
  for (const process of continuousProcesses) {
    let identities = trackedGroups.get(process.pgid);
    if (!identities) {
      identities = new Map();
      trackedGroups.set(process.pgid, identities);
      descendantGroupPgids.add(process.pgid);
    }
    identities.set(process.pid, process.lstart);
    aliveKnown.set(process.pid, process);
  }

  // 既知が全終了した子孫 group は追跡から外す。残った孤児で生存中の AI 本体の記録を打ち切らず、後継の取得も妨げない。
  for (const pgid of descendantGroupPgids) {
    if (trackedGroups.get(pgid)?.size === 0) {
      trackedGroups.delete(pgid);
      descendantGroupPgids.delete(pgid);
    }
  }

  const candidate = shell.tpgid;
  const trackedGroupStillPresent = [...trackedGroups.keys()].some((pgid) =>
    [...processes.values()].some((process) => process.pgid === pgid));
  const mayAcquireInitial = trackedGroups.size === 0 && !snapshot.completionReceived;
  const mayAcquireSuccessor = trackedGroups.size > 0 && !snapshot.completionReceived &&
    aliveKnown.size === 0 && !trackedGroupStillPresent;
  if ((mayAcquireInitial || mayAcquireSuccessor) && Number.isSafeInteger(candidate) &&
      candidate > 0 && candidate !== shell.pgid && !trackedGroups.has(candidate)) {
    const members = [...processes.values()].filter((process) =>
      process.pgid === candidate && isDescendant(processes, process.pid, shell.pid, shell.lstart));
    const isBaselineGroup = snapshot.baselinePgids?.has(candidate);
    const hasBaselineMember = members.some((process) => {
      const baselineStart = snapshot.baselineIdentities?.get(process.pid);
      return baselineStart !== undefined && isSameProcessStart(process.lstart, baselineStart);
    });
    const hasDirectShellChild = members.some((process) => process.ppid === shell.pid);
    const ancestryIsSafe = members.every((process) =>
      hasBaselineAncestor(processes, process, shell, snapshot.baselineIdentities) === false);
    // 初回は厳格な前景条件を満たす group だけを取得する。後継は、直前の group と identity が
    // 全消失した gap に限り、shell function が次に起動した shell 直下の sibling を受け入れる。
    if (members.length > 0 && (mayAcquireInitial || hasDirectShellChild) && !isBaselineGroup && !hasBaselineMember &&
        (!mayAcquireInitial || ancestryIsSafe)) {
      trackedGroups.set(candidate, new Map(members.map((process) => [process.pid, process.lstart])));
      for (const process of members) aliveKnown.set(process.pid, process);
    }
  }

  for (const [pgid] of [...trackedGroups]) {
    const members = [...processes.values()].filter((process) => process.pgid === pgid);
    if (members.length === 0) continue;
    // 既知 identity が全消失した古い PGID に別プロセスだけが残る場合は再利用等を判別できない。
    if (!members.some((process) => aliveKnown.has(process.pid))) {
      // 防御用: 空になった子孫グループは上の既存の掃除で外れるため通常は通らない。
      // 子孫グループなら追跡から外すだけにし、AI 本体のグループなら従来どおり止める。
      if (descendantGroupPgids.has(pgid)) {
        trackedGroups.delete(pgid);
        descendantGroupPgids.delete(pgid);
        continue;
      }
      return { state: null, terminal: true, reason: 'ai-group-taken-by-unknown-process' };
    }
  }

  if (trackedGroups.size === 0) return { state: null, trackedGroups, descendantGroupPgids, hasAliveGroup: false, terminal: Boolean(snapshot.completionReceived), reason: 'no-tracked-groups' };
  if (aliveKnown.size > 0) return { state: 'running', trackedGroups, descendantGroupPgids, hasAliveGroup: true };
  if (!snapshot.completionReceived) return { state: 'running', trackedGroups, descendantGroupPgids, hasAliveGroup: false };
  // completion 後に由来不明の baseline 外子孫が残る場合は終了も実行中も断定しない。
  if (shellDescendants.length > 0) return { state: null, trackedGroups, descendantGroupPgids, hasAliveGroup: false, terminal: true, reason: 'unknown-descendants-after-completion' };
  return { state: 'exited', trackedGroups, descendantGroupPgids, hasAliveGroup: false, terminal: true };
}


const PROMPT_HOOK_SHELLS = Object.freeze({ bash: 'bash', zsh: 'zsh', fish: 'fish' });

// 準備の合図に対応するシェルか。プロセス一覧に依らず、起動回の入力を押さえる前にも使う。
function supportsPromptHook(shellPath, platform = process.platform) {
  return platform !== 'win32' && typeof shellPath === 'string' && Object.hasOwn(PROMPT_HOOK_SHELLS, pathBasename(shellPath));
}

// `printf %b` で制御文字列を出す、シェルの引数。
const markerArgument = (body) => quoteForSingleShellArgument(`\\033]1337;${body}\\007`);

// zsh の準備コマンドで使う名前。行の編集が始まる前に書く行を、端末の 1 行の上限（約 1,024 バイト）に収めるため短くする。
function zshHookNames(marker) {
  const id = marker.slice(0, 12);
  return { prompt: `vk_p_${id}`, watch: `vk_w_${id}`, fd: `vk_f_${id}`, armed: `vk_a_${id}` };
}

// 準備の hook を掛け直すシェルの文。次のプロンプトは準備完了の合図になり、終了の合図はその次のプロンプトで出る。
function buildPromptHookRearm(marker, shellPath) {
  const armed = `vk_agent_armed_${marker}`;
  const shell = pathBasename(shellPath);
  if (shell === PROMPT_HOOK_SHELLS.zsh) return `unset ${zshHookNames(marker).armed}`;
  if (shell === PROMPT_HOOK_SHELLS.bash) return `${armed}=0`;
  return `set -g ${armed} 0`;
}

function buildPromptHookCommand(marker, shellPath) {
  const name = `vk_agent_prompt_${marker}`;
  const armed = `vk_agent_armed_${marker}`;
  const completion = quoteForSingleShellArgument(`\\033]1337;VKAgentLifecycle=${marker}\\007`);
  const ready = quoteForSingleShellArgument(`\\033]1337;VKAgentLifecycleReady=${marker}:ok\\007`);
  const failed = quoteForSingleShellArgument(`\\033]1337;VKAgentLifecycleReady=${marker}:fail\\007`);
  const shell = pathBasename(shellPath);
  if (shell === PROMPT_HOOK_SHELLS.zsh) {
    // 準備完了の合図は、行の編集が始まってから出す（プロンプトの展開中は、端末が長い行を受け取れない）。
    // すぐ読める fd を zle -F で監視して行の編集の開始を知るため、利用者の zle の widget には触れない。
    // 行の編集が使えないシェルは、precmd の中で合図を出す。終了の合図は、その次の precmd で出す。
    const names = zshHookNames(marker);
    const close = `zle -F $${names.fd}; exec {${names.fd}}<&-; unset ${names.fd}`;
    const closeIfOpen = `(( \${+${names.fd}} )) && { ${close}; }`;
    const watch = `function ${names.watch} { ${closeIfOpen}; printf %b ${ready}; }`;
    const install = `[[ -o zle && ! -o ignorebraces ]] && exec {${names.fd}}</dev/null && zle -F $${names.fd} ${names.watch} && return`;
    const finish = `${closeIfOpen}; precmd_functions=(\${precmd_functions:#${names.prompt}}); unfunction ${names.prompt} ${names.watch}; unset ${names.armed}; printf %b ${completion}`;
    return `${watch}; function ${names.prompt} { if (( \${+${names.armed}} == 0 )); then typeset -g ${names.armed}=1; ${install}; ${names.watch}; return; fi; ${finish}; }; precmd_functions+=( ${names.prompt} )`;
  }
  if (shell === PROMPT_HOOK_SHELLS.bash) {
    const mode = `vk_agent_mode_${marker}`;
    const index = `vk_agent_index_${marker}`;
    const saved = `vk_agent_saved_prompt_${marker}`;
    const wasSet = `vk_agent_prompt_was_set_${marker}`;
    const cleanup = `vk_agent_cleanup_${marker}`;
    return `case \"$(declare -p PROMPT_COMMAND 2>/dev/null)\" in \"declare -a\"*) if [ \"\${BASH_VERSINFO[0]}\" -ge 5 ]; then ${mode}=array; else ${mode}=; printf %b ${failed}; fi;; \"\"|\"declare --\"*) ${mode}=string;; *) ${mode}=; printf %b ${failed};; esac; if [ -n \"\$${mode}\" ]; then ${armed}=0; ${wasSet}=0; ${saved}=; if [ \"\$${mode}\" = string ]; then if declare -p PROMPT_COMMAND >/dev/null 2>&1; then ${wasSet}=1; fi; ${saved}=\${PROMPT_COMMAND-}; fi; ${cleanup}() { if [ \"\$${mode}\" = array ]; then for ${index} in \"\${!PROMPT_COMMAND[@]}\"; do [ \"\${PROMPT_COMMAND[\$${index}]}\" = ${name} ] && unset \"PROMPT_COMMAND[\$${index}]\"; done; elif [ \"\$${wasSet}\" = 1 ]; then PROMPT_COMMAND=\$${saved}; else unset PROMPT_COMMAND; fi; unset ${mode} ${index} ${armed} ${saved} ${wasSet}; unset -f ${name} ${cleanup}; }; ${name}() { if [ \"\$${armed}\" = 0 ]; then ${armed}=1; printf %b ${ready}; return; fi; ${cleanup}; printf %b ${completion}; }; if [ \"\$${mode}\" = array ]; then PROMPT_COMMAND+=( ${name} ); else PROMPT_COMMAND=\"\${PROMPT_COMMAND-}\"$'\\n'${name}; fi; fi`;
  }
  if (shell === PROMPT_HOOK_SHELLS.fish) {
    return `set -g ${armed} 0; function ${name} --on-event fish_prompt; if test \$${armed} -eq 0; set -g ${armed} 1; printf %b ${ready}; else; functions -e ${name}; set -e ${armed}; printf %b ${completion}; end; end`;
  }
  throw new Error('Unsupported prompt hook shell');
}

function pathBasename(filePath) {
  return String(filePath || '').split('/').pop();
}

function createAgentLifecycleStore(options = {}) {
  const platform = options.platform || process.platform;
  const listProcesses = options.listProcesses || listProcessTable;
  const getShellProcess = options.readShellProcess || readShellProcess;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const fastPollIntervalMs = options.pollIntervalMs ?? 100;
  const now = options.now || Date.now;
  // 準備の期限は、壁時計の補正の影響を受けない単調時計で測る。
  const monotonicNow = options.now || (() => performance.now());
  const acquisitionTimeoutMs = options.acquisitionTimeoutMs ?? DEFAULT_ACQUISITION_TIMEOUT_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_SHELL_READY_TIMEOUT_MS;
  const setTimer = options.setTimer || setTimeout;
  const clearTimer = options.clearTimer || clearTimeout;
  // 照会を残り時間で打ち切るタイマー。監視や合図待ちのタイマーとは分けて差し替える。
  const setCutoffTimer = options.setCutoffTimer || setTimeout;
  const clearCutoffTimer = options.clearCutoffTimer || clearTimeout;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const states = new Map();
  // ペインへ書いたが、シェルが読んだと確かめられていない行（準備コマンド・移動の行。issue #843）。
  const unreadLines = new Map();
  // 分割して届いた合図の持ち越し。起動世代が替わっても、後半と突き合わせる。
  const outputBuffers = new Map();
  // ペインごとの、作業フォルダの移動の合図の待ち。
  const moves = new Map();
  const dropMove = (id) => {
    const move = moves.get(id);
    move?.resolve('cancelled');
    move?.resolvePrompt('cancelled');
    moves.delete(id);
  };
  // 書いた行を、読まれた合図（signals のどれか）が届くまで未読として覚える。
  // kind は行の種類（'setup' は準備コマンド、'move' は移動の行）、shell は行を書いた相手のシェル。
  const trackUnreadLine = (id, signals, { kind, shell }) => {
    let resolve;
    const read = new Promise((done) => { resolve = done; });
    unreadLines.set(id, { signals, read, resolve, kind, shell });
  };
  // 切り替え前のシェルへ書いた準備コマンドは合図が来ないため、次の起動で未読として待たない。
  const dropSwitchedSetup = (id, name) => {
    const unread = unreadLines.get(id);
    if (unread?.kind === 'setup' && unread.shell !== name) unreadLines.delete(id);
  };
  const readySignals = (marker) => [`${READY_MARKER_PREFIX}${marker}:ok${MARKER_SUFFIX}`, `${READY_MARKER_PREFIX}${marker}:fail${MARKER_SUFFIX}`];
  let closed = false;
  let pollTimer = null;
  let pollDueAt = 0;
  let polling = false;
  let processReadInFlight = false;
  let readSequence = 0;
  let readQueue = [];
  const startRead = (active) => {
    processReadInFlight = true;
    readSequence += 1;
    let pending;
    try { pending = Promise.resolve(listProcesses()); } catch (error) { pending = Promise.reject(error); }
    const release = (failed, value) => {
      processReadInFlight = false;
      for (const request of active) {
        if (failed) request.reject(value); else request.resolve(value);
      }
      drainReads();
    };
    pending.then((value) => release(false, value), (error) => release(true, error));
    return pending;
  };
  // 実行中に来た要求は次の一回にまとめ、要求より前に始まった表は渡さない。
  const drainReads = () => {
    if (processReadInFlight || readQueue.length === 0) return;
    const requests = readQueue;
    readQueue = [];
    const active = [];
    for (const request of requests) {
      try {
        if (request.select(readSequence + 1)) active.push(request);
        else request.resolve(null);
      } catch (error) { request.reject(error); }
    }
    if (active.length > 0) startRead(active);
  };
  const readProcesses = (select) => {
    if (!processReadInFlight) {
      // 空いているときは取得のPromiseを直接返し、起動キャンセルの完了通知を遅らせない。
      try { return select(readSequence + 1) ? startRead([]) : Promise.resolve(null); }
      catch (error) { return Promise.reject(error); }
    }
    return new Promise((resolve, reject) => { readQueue.push({ select, resolve, reject }); });
  };
  const watchedEntries = () => [...states].filter(([, entry]) => entry.activated && !entry.cancelled);

  const stop = (entry) => {
    entry.cancelled = true;
    settleReady(entry, SHELL_READY.CANCELLED);
    if (entry.acquisitionTimer) clearTimer(entry.acquisitionTimer);
    if (entry.readyTimer) clearTimer(entry.readyTimer);
    entry.acquisitionTimer = null;
    entry.acquisitionDeadline = null;
    entry.readyTimer = null;
    settleExitWaiter(entry, false);
    settleStartWaiter(entry, false);
    schedule();
  };
  // 起動の確認の待ち（waitForStart）を 1 度だけ解決する。
  const settleStartWaiter = (entry, started) => {
    const waiter = entry.startWaiter;
    if (!waiter) return;
    entry.startWaiter = null;
    clearTimer(waiter.timer);
    waiter.resolve(started);
  };
  // 準備の残り時間と、期限切れか。
  const readyRemainingMs = (entry) => Math.max(0, entry.expiresAt - monotonicNow());
  const isReadyExpired = (entry) => monotonicNow() >= entry.expiresAt;
  // 準備の合図の待ちを 1 度だけ解決し、確定した値を返す。期限の後に届いた合図は、時間切れとして扱う。
  const settleReady = (entry, result) => {
    stopShellSwitchCheck(entry);
    const resolve = entry.readyResolve;
    entry.readyResolve = null;
    const arrived = result === SHELL_READY.OK || result === SHELL_READY.FAILED;
    const settled = arrived && isReadyExpired(entry) ? SHELL_READY.TIMEOUT : result;
    if (resolve) resolve(settled);
    return settled;
  };
  // PTY の PID で動いているプログラム。調べられなければ null。
  const findShellProcess = async (pid) => {
    if (platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return null;
    try { return await getShellProcess(pid); } catch (_error) { return null; }
  };
  // promise の結果を ms まで待つ。過ぎた・失敗した場合は null。
  const resolveWithin = (promise, ms) => new Promise((resolve) => {
    const timer = setCutoffTimer(() => resolve(null), ms);
    const finish = (value) => { clearCutoffTimer(timer); resolve(value); };
    promise.then(finish, () => finish(null));
  });
  // 名前が、準備の対象（shellPath）と違うシェルのものか。
  const isSwitchedShell = (name, shellPath) => Boolean(name) && name !== pathBasename(shellPath) && isShellName(name);
  const stopShellSwitchCheck = (entry) => {
    entry.switchCheck = null;
    if (entry.switchTimer) clearTimer(entry.switchTimer);
    entry.switchTimer = null;
  };
  // 準備の合図を待つ間、PTY の PID が別のシェルに替わっていないかを確かめる。替わったシェルが端末の前景にあれば、
  // その名前で onSwitch を 1 回だけ呼ぶ。
  const watchShellSwitch = ({ id, entry, shellPid, shellPath, isCurrent, canWrite, onSwitch }) => {
    const resolve = entry.readyResolve;
    const unread = unreadLines.get(id);
    if (!resolve || !unread) return;
    const check = {};
    entry.switchCheck = check;
    // 待ちが終わった・準備コマンドより後に入力があった場合は、何も書かない。
    const isWaiting = () => entry.switchCheck === check && entry.readyResolve === resolve && isCurrent() &&
      unreadLines.get(id) === unread && !unread.typed && canWrite();
    let seen = null;
    // 準備のタイマーより先に照会が戻っても、期限の後は書かずに時間切れにする。
    const expire = () => {
      settleReady(entry, SHELL_READY.TIMEOUT);
      finishAcquisition(id, entry);
    };
    const inspect = async () => {
      entry.switchTimer = null;
      const found = await resolveWithin(findShellProcess(shellPid), readyRemainingMs(entry));
      if (!isWaiting()) return;
      if (isReadyExpired(entry)) { expire(); return; }
      const name = isSwitchedShell(found?.name, shellPath) ? found.name : null;
      // 起動設定が別のプログラムを前景で動かしている間は書かない。
      if (!name || name !== seen || !found.foreground) {
        seen = name;
        entry.switchTimer = setTimer(inspect, name ? SHELL_SWITCH_CONFIRM_MS : SHELL_SWITCH_CHECK_INTERVAL_MS);
        return;
      }
      log(`shell was switched to ${name} in pane ${id}`);
      onSwitch(name);
    };
    entry.switchTimer = setTimer(inspect, SHELL_SWITCH_CHECK_INTERVAL_MS);
  };
  // 起動直後の終了待ち（waitForEarlyExit）を 1 度だけ解決する。
  const settleExitWaiter = (entry, exited) => {
    const waiter = entry.exitWaiter;
    if (!waiter) return;
    entry.exitWaiter = null;
    clearTimer(waiter.timer);
    waiter.resolve(exited);
  };
  // 全ペインで最も短い間隔を使い、予約済みの長い待ちも短縮する。
  const schedule = () => {
    const watched = closed ? [] : watchedEntries();
    if (watched.length === 0) {
      if (pollTimer) clearTimer(pollTimer);
      pollTimer = null;
      return;
    }
    if (polling) return;
    const fast = watched.some(([, entry]) => entry.fastUntil > now() || entry.exitWaiter || entry.acquisitionDeadline);
    const delay = fast ? fastPollIntervalMs : pollIntervalMs;
    const dueAt = now() + delay;
    if (pollTimer && pollDueAt <= dueAt) return;
    if (pollTimer) clearTimer(pollTimer);
    pollDueAt = dueAt;
    pollTimer = setTimer(poll, delay);
  };
  const poll = async () => {
    pollTimer = null;
    if (closed || polling || watchedEntries().length === 0) return;
    polling = true;
    let targets = [];
    let snapshotSequence;
    // 実際に ps を始める時点の記録・世代・起動回だけに結果を適用する。
    const isCurrent = ({ id, entry, revision, generation, launchToken }) => !closed && !entry.cancelled &&
      entry.activated && states.get(id) === entry && entry.watchRevision === revision &&
      entry.generation === generation && entry.launchToken === launchToken;
    try {
      let processes;
      try {
        processes = await readProcesses((sequence) => {
          snapshotSequence = sequence;
          targets = closed ? [] : watchedEntries().map(([id, entry]) => ({
            id, entry, revision: entry.watchRevision, generation: entry.generation, launchToken: entry.launchToken,
          }));
          return targets.length > 0;
        });
      } catch (_error) {
        for (const target of targets) {
          if (!isCurrent(target)) continue;
          const { id, entry } = target;
          entry.psFailures = (entry.psFailures || 0) + 1;
          if (entry.psFailures >= PS_FAILURE_LIMIT) {
            entry.state = null;
            log(`agent lifecycle watch stopped: pane ${id} reason=ps-failed-consecutively count=${entry.psFailures}`);
            stop(entry);
          }
        }
        return;
      }
      for (const target of targets) {
        if (!isCurrent(target)) continue;
        const { id, entry } = target;
        try {
          applyProcesses(id, entry, processes, snapshotSequence);
        } catch (_error) {
          // 1 ペインの記録の異常で、他のペインの監視まで止めない。
          entry.state = null;
          log(`agent lifecycle watch stopped: pane ${id} reason=inspection-failed`);
          stop(entry);
        }
      }
    } finally {
      polling = false;
      schedule();
    }
  };
  const startAcquisition = (id, entry) => {
    const deadline = { afterSequence: readSequence, observed: false, expired: false };
    entry.acquisitionDeadline = deadline;
    entry.acquisitionTimer = setTimer(() => {
      if (entry.acquisitionDeadline !== deadline || entry.cancelled || closed) return;
      entry.acquisitionTimer = null;
      // 待ち行列や遅い ps に期限を奪われても、期限開始後の表を一度は適用する。
      if (deadline.observed) finishAcquisition(id, entry);
      else { deadline.expired = true; schedule(); }
    }, acquisitionTimeoutMs);
  };
  const applyProcesses = (id, entry, processes, snapshotSequence) => {
    entry.psFailures = 0;
    const result = inspectLifecycle(entry, processes);
    entry.state = result.state;
    if (result.trackedGroups) entry.trackedGroups = result.trackedGroups;
    if (result.descendantGroupPgids) entry.descendantGroupPgids = result.descendantGroupPgids;
    const deadline = entry.acquisitionDeadline;
    if (deadline && snapshotSequence > deadline.afterSequence) deadline.observed = true;
    if (result.hasAliveGroup) {
      if (entry.acquisitionTimer) clearTimer(entry.acquisitionTimer);
      entry.acquisitionTimer = null;
      entry.acquisitionDeadline = null;
    } else if (deadline?.expired && deadline.observed) {
      finishAcquisition(id, entry);
      return;
    } else if (entry.trackedGroups.size > 0 && !entry.completionReceived && !deadline) {
      // group 間の builtin 処理を許容しつつ、後継を確認できない状態は有限時間で null に倒す。
      startAcquisition(id, entry);
    }
    if (result.state === 'running') settleStartWaiter(entry, true);
    if (result.state === 'exited') settleExitWaiter(entry, true);
    if (result.terminal) {
      // 正常な終了（exited）は警告にせず、異常な停止だけを残す。terminal の異常停止は必ず reason を持つ。
      if (result.state !== 'exited') log(`agent lifecycle watch stopped: pane ${id} reason=${result.reason}`);
      stop(entry);
    }
  };
  const finishAcquisition = (id, entry) => {
    log(`agent lifecycle watch stopped: pane ${id} reason=acquisition-timeout-or-hook-failed`);
    entry.state = null;
    stop(entry);
  };
  return {
    initialize(termId, generation) {
      const id = String(termId); const previous = states.get(id); if (previous) stop(previous);
      dropMove(id);
      const launchToken = crypto.randomBytes(24).toString('hex');
      states.set(id, { generation, launchToken, state: null, cancelled: false, psFailures: 0 });
      return launchToken;
    },
    // checkShell は、起動時の設定が終わっているはずの場合（再起動・起動し直し）に、実際のシェルを先に調べる指定。
    // 戻り値の shellName は、分かった場合の実際のシェルの名前（移動の行に使う）。
    // canWrite が偽（期限切れ・起動回の交代・利用者の入力）なら、何も書かない。
    async prepare(termId, generation, launchToken, shellPid, command, shellPath, { write = null, checkShell = false, canWrite = () => true } = {}) {
      const id = String(termId);
      const entry = states.get(id);
      const revision = Symbol('watch');
      const isCurrent = () => states.get(id) === entry && entry?.generation === generation && entry?.launchToken === launchToken && !closed && entry.watchRevision === revision;
      if (!entry || entry.generation !== generation || entry.launchToken !== launchToken || closed) return { status: 'cancelled' };
      entry.watchRevision = revision;
      // 起動直後に終了した AI を同じ世代で起動し直す場合（issue #621）も、追跡を最初からやり直す。
      stop(entry);
      Object.assign(entry, { cancelled: false, psFailures: 0, fastUntil: 0, state: null, shellPid, shellLstart: null, trackedGroups: new Map(), descendantGroupPgids: new Set(), baselinePgids: new Set(), baselineIdentities: new Map(), marker: null, completionReceived: false, startWaiter: null, acquisitionOpen: false, acquisitionTimer: null, readyResolve: null, readyTimer: null, activated: false });
      // この準備の絶対期限。一覧・照会・未読の待ち・準備の合図の待ちは、すべてこの残り時間で打ち切る。
      entry.expiresAt = monotonicNow() + readyTimeoutMs;
      const canReadTable = Number.isSafeInteger(shellPid) && shellPid > 0;
      const readShellTable = () => (canReadTable ? resolveWithin(readProcesses(isCurrent), readyRemainingMs(entry)) : null);
      const hooked = supportsPromptHook(shellPath, platform);
      let shellName = null;
      // 準備コマンドを書く前のプロセス一覧。シェルの名前と、起動前の一覧の両方に使う。undefined は未取得か、古くて取り直すもの。
      let processes;
      if (checkShell && platform !== 'win32') {
        let found;
        // 合図に未対応のシェルは一覧を使わないため、PID 1 つの照会にする（一覧の順番待ちで起動を遅らせない）。
        if (hooked) {
          processes = await readShellTable();
          const row = processes?.get(shellPid);
          found = row?.ucomm ? { name: row.ucomm, foreground: row.pgid === row.tpgid } : null;
        } else {
          found = await resolveWithin(findShellProcess(shellPid), readyRemainingMs(entry));
        }
        // 別のシェルに切り替わっていれば、そのシェルが端末の前景に来てから書く。
        let waited = false;
        for (;;) {
          if (!isCurrent() || !canWrite()) return { status: 'cancelled' };
          const switched = isSwitchedShell(found?.name, shellPath);
          if (switched) dropSwitchedSetup(id, found.name);
          // 結果が期限の後に届いたら、前景でも使わない。
          if (isReadyExpired(entry)) return { status: 'not-ready' };
          if (!switched || found.foreground) break;
          waited = true;
          await new Promise((resolve) => { setTimer(resolve, Math.min(SHELL_SWITCH_CONFIRM_MS, readyRemainingMs(entry))); });
          // 照会に失敗した回は、直前に分かった状態のまま扱う。
          if (!isReadyExpired(entry)) found = await resolveWithin(findShellProcess(shellPid), readyRemainingMs(entry)) || found;
        }
        shellName = found?.name ?? null;
        // 待つ間にプロセスが入れ替わりうる。
        if (waited) processes = undefined;
      }
      // プロンプトフックに未対応のシェルと、別のシェルに切り替わっている場合は、そのまま起動コマンドを送る。
      // 切り替わっている場合は、前の未読の行があっても待たない。
      if (!hooked || isSwitchedShell(shellName, shellPath)) {
        return { status: 'passthrough', command, ...(shellName ? { shellName } : {}) };
      }
      // 前に書いた行が未読のまま書き足すと、端末の未読入力の上限を超えて切れる。読まれるまで待つ。
      const unread = unreadLines.get(id);
      if (unread) {
        let finish;
        const read = new Promise((resolve) => { finish = resolve; });
        entry.readyResolve = finish;
        entry.readyTimer = setTimer(() => settleReady(entry, SHELL_READY.TIMEOUT), readyRemainingMs(entry));
        const settleRead = () => { if (entry.readyResolve === finish) settleReady(entry, SHELL_READY.OK); };
        unread.read.then(settleRead);
        // 未読の行のあとに Ctrl+C が通り、その後の入力が無ければ、入力行は空になっている。短い行を送り、
        // シェルが入力を読めると確かめてからやり直す。それを確認できないうちは、何も書き足さない。
        if (unread.discarded && write && canWrite()) {
          const probe = crypto.randomBytes(24).toString('hex');
          unread.probe = probe;
          write(`printf %b ${markerArgument(`VKAgentLifecycleReady=${probe}:ok`)}\r`);
        }
        const outcome = await read;
        if (!isCurrent() || outcome === SHELL_READY.CANCELLED) return { status: 'cancelled' };
        clearTimer(entry.readyTimer);
        entry.readyTimer = null;
        // 読まれた合図が期限の後に届いた場合は、未読を理由にしない。
        if (outcome !== SHELL_READY.OK) return { status: 'not-ready', ...(unreadLines.get(id) === unread ? { reason: 'unread' } : {}) };
        // 待つ間にプロセスが入れ替わりうる。
        processes = undefined;
      }
      // プロセス一覧を取れないときも、準備の合図は待つ。AI の生死は追跡できないため「不明」になる。
      if (processes === undefined) processes = await readShellTable();
      if (!isCurrent()) return { status: 'cancelled' };
      if (isReadyExpired(entry)) return { status: 'not-ready' };
      const shell = processes?.get(shellPid);
      if (shell) {
        entry.shellLstart = shell.lstart;
        for (const process of processes.values()) {
          entry.baselinePgids.add(process.pgid);
          entry.baselineIdentities.set(process.pid, process.lstart);
        }
      }
      const hookMarker = crypto.randomBytes(24).toString('hex');
      entry.marker = hookMarker;
      const ready = new Promise((resolve) => { entry.readyResolve = resolve; });
      entry.readyTimer = setTimer(() => {
        // stop の「取り消し」より先に、時間切れとして解決する。
        settleReady(entry, SHELL_READY.TIMEOUT);
        finishAcquisition(id, entry);
      }, readyRemainingMs(entry));
      const cleanupCommand = pathBasename(shellPath) === 'bash'
        ? `type vk_agent_cleanup_${hookMarker} >/dev/null 2>&1 && vk_agent_cleanup_${hookMarker}`
        : null;
      const setupCommand = buildPromptHookCommand(hookMarker, shellPath);
      // 別のシェルに切り替わっていたら、準備をやめて起動コマンドへ進ませる。後始末は書かず、AI の生死は「不明」にする。
      const useSwitchedShell = (name) => {
        prepared.shellName = name;
        prepared.cleanupCommand = null;
        dropSwitchedSetup(id, name);
        // 切れた準備コマンドが入力行に残るため、行を消す（Ctrl+U）。
        try { write('\x15'); } catch (_error) {}
        settleReady(entry, SHELL_READY.FAILED);
        finishAcquisition(id, entry);
      };
      // 呼び出し側が準備コマンドを書いた直後に呼ぶ。合図が届くまで、次の行を書かせない。
      // write があれば、起動時の設定が別のシェルへ切り替えた場合に備える。
      const markSetupWritten = () => {
        trackUnreadLine(id, readySignals(hookMarker), { kind: 'setup', shell: pathBasename(shellPath) });
        if (!write || !Number.isSafeInteger(shellPid) || shellPid <= 0) return;
        watchShellSwitch({ id, entry, shellPid, shellPath, isCurrent, canWrite, onSwitch: useSwitchedShell });
      };
      // 移動だけの行と、2 つの待ちを作る。行を書いた直後に markWritten を呼ぶ。
      // result は移動の結果（'ok' / 'failed' / 'cancelled'）、promptReady は移動後に入力を読めるようになったか（'ok' / 'cancelled'）。
      // hooked（準備の hook が設定できた）なら、同じ行で hook を掛け直し、その後のプロンプト表示で promptReady を解決する。
      const prepareMove = (changeDirectoryCommand, { hooked }) => {
        dropMove(id);
        const move = { marker: crypto.randomBytes(24).toString('hex'), succeeded: false, prompt: hooked ? readySignals(hookMarker)[0] : null };
        const result = new Promise((resolve) => { move.resolve = resolve; });
        const promptReady = new Promise((resolve) => { move.resolvePrompt = resolve; });
        if (!hooked) move.resolvePrompt('ok');
        moves.set(id, move);
        const signal = (result) => `printf %b ${markerArgument(`VKAgentLifecycleMove=${move.marker}:${result}`)}`;
        const rearm = hooked ? ` && ${buildPromptHookRearm(hookMarker, shellPath)}` : '';
        const signals = ['ok', 'fail'].map((result) => `${MOVE_MARKER_PREFIX}${move.marker}:${result}${MARKER_SUFFIX}`);
        const markWritten = () => trackUnreadLine(id, signals, { kind: 'move', shell: prepared.shellName || pathBasename(shellPath) });
        return { line: `${changeDirectoryCommand}${rearm} && ${signal('ok')} || ${signal('fail')}`, result, promptReady, markWritten };
      };
      // 呼び出し側が合図を待つのをやめたら呼ぶ。以後は、この起動のための行を書かない。
      const stopWaiting = () => { if (isCurrent()) stopShellSwitchCheck(entry); };
      const prepared = { status: 'ready', command, setupCommand, cleanupCommand, ready, markSetupWritten, prepareMove, stopWaiting, shellName };
      return prepared;
    },
    // ペインのシェルの PID で、実際に動いているプログラムの名前。調べられなければ null。
    readShellName: async (shellPid) => (await findShellProcess(shellPid))?.name ?? null,
    async activate(termId, generation, launchToken) {
      const id = String(termId);
      const entry = states.get(id);
      const revision = Symbol('watch');
      const isCurrent = () => states.get(id) === entry && entry?.generation === generation && entry?.launchToken === launchToken && !closed && entry.watchRevision === revision;
      if (!entry || entry.generation !== generation || entry.launchToken !== launchToken || closed || entry.cancelled) return false;
      entry.watchRevision = revision;
      entry.activated = false;
      if (entry.acquisitionTimer) clearTimer(entry.acquisitionTimer);
      entry.acquisitionTimer = null;
      entry.acquisitionDeadline = null;
      schedule();
      let processes;
      try { processes = await readProcesses(() => isCurrent() && !entry.cancelled); } catch (_error) { return false; }
      if (!isCurrent() || entry.cancelled) return false;
      const shell = processes.get(entry.shellPid);
      if (!shell || !isSameProcessStart(shell.lstart, entry.shellLstart)) return false;
      entry.baselinePgids = new Set();
      entry.baselineIdentities = new Map();
      for (const process of processes.values()) {
        entry.baselinePgids.add(process.pgid);
        entry.baselineIdentities.set(process.pid, process.lstart);
      }
      entry.activated = true;
      entry.fastUntil = now() + 5000;
      entry.acquisitionOpen = true;
      startAcquisition(id, entry);
      schedule();
      return true;
    },
    // 起動コマンドを書いたあと、AI のプロセスを確認できたら true。確認できない・打ち切り・世代違いは false。
    waitForStart(termId, generation, launchToken, timeoutMs) {
      const entry = states.get(String(termId));
      if (!entry || closed || entry.generation !== generation || entry.launchToken !== launchToken || entry.cancelled || !entry.activated) {
        return Promise.resolve(false);
      }
      if (entry.state === 'running') return Promise.resolve(true);
      settleStartWaiter(entry, false);
      return new Promise((resolve) => {
        const waiter = { resolve, timer: null };
        waiter.timer = setTimer(() => {
          if (entry.startWaiter === waiter) entry.startWaiter = null;
          resolve(false);
        }, timeoutMs);
        entry.startWaiter = waiter;
        schedule();
      });
    },
    // 起動直後に AI が終了したかを、timeoutMs まで待って返す（issue #621）。
    // 終了（exited）を確認したら true、時間切れ・追跡の打ち切り・世代違いなら false。
    waitForEarlyExit(termId, generation, launchToken, timeoutMs) {
      const id = String(termId);
      const entry = states.get(id);
      if (!entry || closed || entry.generation !== generation || entry.launchToken !== launchToken || entry.cancelled || !entry.activated) {
        return Promise.resolve(false);
      }
      settleExitWaiter(entry, false);
      return new Promise((resolve) => {
        const waiter = { resolve, timer: null };
        waiter.timer = setTimer(() => {
          if (entry.exitWaiter === waiter) entry.exitWaiter = null;
          resolve(false);
        }, timeoutMs);
        entry.exitWaiter = waiter;
        schedule();
      });
    },
    // アプリの再起動後に、保持役のペインのシェル（#{pane_pid}）から AI 本体の生死の記録を作り直す。
    // 保存した PID と起動時刻が残っていればそれだけを、無ければシェルの前面のプロセスグループを採る。
    // 前回のプロンプトフックの合図は分からないため、完了の合図は受け取り済みとして扱い、
    // 追跡中のプロセスが消えたら次の確認で終了と判断する（後継のグループは取り込まない）。
    restore(termId, generation, shellPid, processes, savedIdentities = []) {
      const id = String(termId);
      const entry = states.get(id);
      if (!entry || entry.generation !== generation || closed || !processes || !Number.isSafeInteger(shellPid)) return false;
      const shell = processes.get(shellPid);
      if (!shell) return false;
      const alive = (process) => process && !/^[ZX]/.test(process.stat) && process.pid !== shell.pid &&
        process.pgid !== shell.pgid && isDescendant(processes, process.pid, shell.pid, shell.lstart);
      let members;
      if (savedIdentities.length > 0) {
        members = savedIdentities.map(([pid, lstart]) => processes.get(pid)).filter((process, index) =>
          alive(process) && isSameProcessStart(process.lstart, savedIdentities[index][1]));
      } else {
        const candidate = shell.tpgid;
        members = Number.isSafeInteger(candidate) && candidate > 0 && candidate !== shell.pgid
          ? [...processes.values()].filter((process) => process.pgid === candidate && alive(process))
          : [];
        if (!members.some((process) => process.ppid === shell.pid)) members = [];
      }
      if (members.length === 0) return false;
      const trackedGroups = new Map();
      for (const process of members) {
        if (!trackedGroups.has(process.pgid)) trackedGroups.set(process.pgid, new Map());
        trackedGroups.get(process.pgid).set(process.pid, process.lstart);
      }
      // シェル直下の AI 本体が確認できるときだけ、他のグループを子孫由来として復元する。
      const primaryPgids = new Set(members.filter((process) => process.ppid === shell.pid).map((process) => process.pgid));
      const descendantGroupPgids = primaryPgids.size > 0
        ? new Set([...trackedGroups.keys()].filter((pgid) => !primaryPgids.has(pgid))) : new Set();
      const baselineIdentities = new Map();
      const baselinePgids = new Set();
      for (const process of processes.values()) {
        if (trackedGroups.has(process.pgid)) continue;
        baselinePgids.add(process.pgid);
        baselineIdentities.set(process.pid, process.lstart);
      }
      stop(entry);
      Object.assign(entry, { cancelled: false, watchRevision: Symbol('watch'), fastUntil: 0, psFailures: 0, shellPid, shellLstart: shell.lstart, trackedGroups, descendantGroupPgids, baselinePgids, baselineIdentities, marker: null, completionReceived: true, acquisitionOpen: false, acquisitionTimer: null, readyResolve: null, readyTimer: null, activated: true, state: 'running' });
      schedule();
      return true;
    },
    // 次の起動で記録を作り直せるよう、追跡中の AI 本体の PID と起動時刻を返す。
    trackedIdentities(termId, generation) {
      const entry = states.get(String(termId));
      if (!entry || entry.generation !== generation || entry.state !== 'running' || !entry.trackedGroups) return [];
      return [...entry.trackedGroups.values()].flatMap((identities) => [...identities]);
    },
    cancelPending(termId, generation) {
      return this.initialize(termId, generation);
    },
    isCurrent(termId, generation, launchToken) {
      const entry = states.get(String(termId));
      return Boolean(entry && !closed && entry.generation === generation && entry.launchToken === launchToken);
    },
    // PTY へ通した入力を知らせる。Ctrl+C は、端末の未読入力（書いた行と入力途中の文字）を捨てる。
    // その後に利用者の入力があれば、入力行が空とは言えないため、短い行を送る許可を取り消す。
    noteInput(termId, data) {
      const unread = unreadLines.get(String(termId));
      if (!unread || typeof data !== 'string') return;
      if (containsUserTerminalInput(data)) unread.typed = true;
      const interruptedAt = data.lastIndexOf('\x03');
      if (interruptedAt >= 0) unread.discarded = true;
      const rest = data.slice(interruptedAt + 1);
      if (rest.length > 0 && containsUserTerminalInput(rest)) unread.discarded = false;
    },
    // 起動した AI が、今も端末の前景で動いているか。確かめられなければ false。
    async isForeground(termId, generation, launchToken) {
      const id = String(termId);
      const entry = states.get(id);
      const revision = entry?.watchRevision;
      // 確かめている間に終了の合図を受け取った場合は、取得済みのプロセス表を使わない。
      const isCurrent = () => !closed && states.get(id) === entry && entry?.generation === generation && entry?.launchToken === launchToken
        && entry.watchRevision === revision && !entry.completionReceived;
      if (!isCurrent() || entry.cancelled || !entry.activated) return false;
      let processes;
      try { processes = await readProcesses(isCurrent); } catch (_error) { return false; }
      if (!isCurrent() || entry.cancelled) return false;
      const shell = processes.get(entry.shellPid);
      if (!shell || !isSameProcessStart(shell.lstart, entry.shellLstart) || shell.tpgid === shell.pgid) return false;
      return [...(entry.trackedGroups.get(shell.tpgid) || [])].some(([pid, lstart]) => {
        const found = processes.get(pid);
        return found?.pgid === shell.tpgid && isSameProcessStart(found.lstart, lstart);
      });
    },
    // この起動の終了の合図を受け取ったか。
    hasCompleted(termId, generation, launchToken) {
      const entry = states.get(String(termId));
      return Boolean(entry && entry.generation === generation && entry.launchToken === launchToken && entry.completionReceived);
    },
    filterOutput(termId, data) {
      if (typeof data !== 'string') return data;
      const id = String(termId);
      const entry = states.get(id);
      const unread = unreadLines.get(id);
      const move = moves.get(id);
      const carried = outputBuffers.get(id) || '';
      outputBuffers.delete(id);
      if (!entry?.marker && !unread && !move) return carried + data;
      const marker = entry?.marker ? `${MARKER_PREFIX}${entry.marker}${MARKER_SUFFIX}` : null;
      const [readyOk, readyFail] = entry?.marker ? readySignals(entry.marker) : [null, null];
      // 取り消し・時間切れのあとに読まれた行の合図も、読まれた確認として受け取る。
      const unreadMarkers = unread ? [...unread.signals, ...(unread.probe ? readySignals(unread.probe) : [])] : [];
      const moveMarkers = move ? ['ok', 'fail'].map((result) => `${MOVE_MARKER_PREFIX}${move.marker}:${result}${MARKER_SUFFIX}`) : [];
      let visible = carried + data;
      // 移動の結果は、下の未読の行の合図を取り除く前に読む。
      if (move) {
        const [moved, failed] = moveMarkers.map((value) => visible.indexOf(value));
        if (failed >= 0 && !move.succeeded && (moved < 0 || failed < moved)) move.resolve('failed');
        if (moved >= 0) { move.succeeded = true; move.resolve('ok'); }
        // 掛け直した hook の合図は、移動の合図より後に届いたものだけを数える。
        if (move.succeeded && move.prompt && visible.indexOf(move.prompt, Math.max(0, moved)) >= 0) move.resolvePrompt('ok');
      }
      if (unreadMarkers.some((value) => visible.includes(value))) {
        unreadLines.delete(id);
        unread.resolve();
        for (const value of unreadMarkers) {
          if (value !== readyOk && value !== readyFail) visible = visible.replaceAll(value, '');
        }
      }
      for (const value of moveMarkers) visible = visible.replaceAll(value, '');
      if (entry.marker && (visible.includes(readyOk) || visible.includes(readyFail))) {
        const ok = visible.includes(readyOk);
        visible = visible.replaceAll(readyOk, '').replaceAll(readyFail, '');
        const settled = settleReady(entry, ok ? SHELL_READY.OK : SHELL_READY.FAILED);
        if (entry.readyTimer) clearTimer(entry.readyTimer);
        entry.readyTimer = null;
        if (!ok || settled === SHELL_READY.TIMEOUT) {
          finishAcquisition(id, entry);
        }
      }
      if (marker && visible.includes(marker)) {
        entry.watchRevision = Symbol('watch');
        entry.completionReceived = true;
        entry.fastUntil = Math.max(entry.fastUntil || 0, now() + 3000);
        if (entry.acquisitionOpen) {
          entry.acquisitionOpen = false;
        }
        if (entry.acquisitionTimer) clearTimer(entry.acquisitionTimer);
        entry.acquisitionTimer = null;
        entry.acquisitionDeadline = null;
        // marker が先着しても、終了判定は必ず次の fresh process snapshot で行う。
        schedule();
        visible = visible.replaceAll(marker, '');
      }
      // PTY は任意の位置でデータを分割するため、正しいマーカーの接頭辞だけを次回へ持ち越す。
      const markers = [marker, readyOk, readyFail, ...unreadMarkers, ...moveMarkers].filter(Boolean);
      for (let length = Math.min(Math.max(...markers.map((value) => value.length)) - 1, visible.length); length > 0; length -= 1) {
        const suffix = visible.slice(-length);
        if (markers.some((value) => value.startsWith(suffix))) {
          outputBuffers.set(id, suffix);
          return visible.slice(0, -length);
        }
      }
      return visible;
    },
    getEntry(termId, generation) { const entry = states.get(String(termId)); return entry?.generation === generation ? entry : null; },
    get(termId, generation) { const entry = states.get(String(termId)); return entry && entry.generation === generation ? entry.state : null; },
    delete(termId) { const id = String(termId); const entry = states.get(id); if (entry) stop(entry); states.delete(id); unreadLines.delete(id); outputBuffers.delete(id); dropMove(id); },
    async close() { closed = true; for (const entry of states.values()) stop(entry); states.clear(); unreadLines.clear(); outputBuffers.clear(); for (const id of [...moves.keys()]) dropMove(id); },
  };
}

function mergeAgentLifecycleStates(states, getGeneration, getLifecycleState) {
  if (!states || typeof states !== 'object' || Array.isArray(states)) return states;
  return Object.fromEntries(Object.entries(states).map(([paneId, state]) => {
    if (!state || typeof state !== 'object' || Array.isArray(state)) return [paneId, state];
    const generation = getGeneration(state.termId);
    return [paneId, { ...state, agentGeneration: generation, agentCommandState: getLifecycleState(state.termId, generation) }];
  }));
}

module.exports = { PS_FAILURE_LIMIT, isSameProcessStart, PS_ARGS, DEFAULT_ACQUISITION_TIMEOUT_MS, DEFAULT_SHELL_READY_TIMEOUT_MS, SHELL_READY, supportsPromptHook, MARKER_PREFIX, READY_MARKER_PREFIX, MARKER_SUFFIX, parseProcessTable, listProcessTable, isDescendant, inspectLifecycle, buildPromptHookCommand, createAgentLifecycleStore, mergeAgentLifecycleStates };
