'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { listProcessTable, isSameProcessStart } = require('./agentLifecycle');
const { residentError } = require('./residentAgentErrors');
const { randomUUID } = require('node:crypto');
const { RESTRICTION_VERSION, agentKey, atomicWrite, privateDirectory, readPrivateJson, isEnterableFolder, selectConversationId } = require('./residentAgentFiles');
const { buildResidentInstructions } = require('./residentAgentInstructions');
const { classifyShell, quoteShellPath } = require('./shellQuoting');
const { locateClaudeConversation, findCodexRollout } = require('./resumeConversation');
const { isValidConversationId } = require('../renderer/claudeModel');
const os = require('node:os');
const { createHandoffReaders } = require('./residentHandoffReaders');

function launchFile(directory, id, token) {
  if (!isValidConversationId(token)) throw new Error('Invalid resident owner token');
  return path.join(directory, 'resident-agents', `${agentKey(id)}-${token}.launch`);
}
// 起動票と起動結果の有効な形。書き手は、このアダプター（起動・異常表示用のペイン・会話と tmux の識別情報の控え）とランナー。
// 復元と片付けの判断に使う項目を確かめる。そのほかの項目と、使うときに不正な値を捨てる項目（restrictionVersion・definitionHash・contextFile）は確かめない。
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const isOptional = (value, valid) => value === undefined || valid(value);
const isConversationValue = value => value === undefined || value === null || isValidConversationId(value);
const isProcessId = value => Number.isInteger(value) && value > 0;
const isText = value => typeof value === 'string';
/** 起動票を確かめて返す。定義 ID とトークンの食い違いは理由 ticket-mismatch、項目の不正はそのほかの例外。 */
function validateTicket(config, { id, token }) {
  if (!isObject(config) || config.id !== id || config.token !== token) throw residentError('ticket-mismatch', 'Resident launch ticket does not match its pane');
  if (!['claude', 'codex'].includes(config.engine)) throw new Error('Invalid resident launch engine');
  // 省略（切り替えの途中ではない）と不正な値を区別する。
  if (!isOptional(config.previousToken, value => isValidConversationId(value) && value !== token)) throw new Error('Invalid previous resident owner');
  // resumeFolder は、控えの会話へ戻す起動で CLI を開くフォルダ。ほかの起動と、前の版の起動票には無い。
  if (![config.cwd, config.resumeFolder].every(folder => isOptional(folder, value => isText(value) && path.isAbsolute(value)))) throw new Error('Invalid resident launch folder');
  if (!isConversationValue(config.conversationId) || !isConversationValue(config.sessionId)) throw new Error('Invalid resident conversation');
  if (!isOptional(config.paneAccess, isObject)) throw new Error('Invalid resident pane access');
  if (!isOptional(config.holderServer, value => isObject(value) && isProcessId(value.pid) && Number.isFinite(value.startTime))) throw new Error('Invalid resident holder server');
  return config;
}
/** 起動結果を確かめて返す。稼働中（exited が false）は PID が必要。異常表示用のペインの結果（exited が true）は PID を持たない。 */
function validateResult(result, token) {
  if (!isObject(result)) throw new Error('Invalid resident result');
  if (result.token !== token) throw new Error('Resident result ownership mismatch');
  if (typeof result.exited !== 'boolean') throw new Error('Invalid resident result state');
  if (result.exited ? !isOptional(result.pid, isProcessId) : !isProcessId(result.pid)) throw new Error('Invalid resident result process');
  if (!isConversationValue(result.conversationId)) throw new Error('Invalid resident conversation');
  if (![result.lstart, result.reason, result.error].every(value => isOptional(value, isText))) throw new Error('Invalid resident result detail');
  return result;
}
/**
 * 起動結果を読むのは、この関数だけ。戻り値の state は次の 3 つ。
 *  - valid: value に検証済みの起動結果。
 *  - missing: ファイルが無く、この起動では一度も見えていない。
 *  - unreadable: 読めない（内容が JSON でない・検証に失敗・I/O エラー）か、一度見えたファイルが無い。error に理由、内容が不正なときは invalid が true。
 * ファイルが見えたことは、起動ごと（ファイル名にトークンを含む）に seen へ記録する。開けた時点（解析・検証の前）で記録するため、直後にファイルが無くなっても残る。
 */
function inspectLaunchResult(file, token, seen) {
  let parsed = false;
  try {
    const content = readPrivateJson(file + '.result', undefined, () => seen.add(file));
    parsed = true;
    const value = validateResult(content, token);
    return { state: 'valid', value };
  } catch (error) {
    if (error.code === 'ENOENT') return { state: seen.has(file) ? 'unreadable' : 'missing', error };
    // 開けなかったときは、ファイルがあると確かめられた場合だけ、見えたと記録する。
    if (!seen.has(file)) try { fs.lstatSync(file + '.result'); seen.add(file); } catch { /* 見えたと確かめられないものは、観測に数えない。 */ }
    // 開けない失敗と区別して、内容の解析か検証の失敗を invalid にする。
    return { state: 'unreadable', error, invalid: parsed || error instanceof SyntaxError };
  }
}

/**
 * 保持役のトークンと、検証済みの起動票を突き合わせる（定義 ID ごと）。アダプターの復元で、所有権を引き継ぐときに使う。
 * 起動票が無ければ null。開けない・安全でない起動票は例外。読めない形・中身の ID やトークンが食い違う起動票は、理由 ticket-mismatch の例外
 * （null にすると、引き継ぐペインが無いと扱われて二重に起動する）。保存されたペイン番号には依存しない。
 */
function matchLaunch(directory, recordId, token) {
  if (!isValidConversationId(token)) return null;
  const file = launchFile(directory, recordId, token);
  let config;
  try { config = readPrivateJson(file); } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw residentError('ticket-mismatch', error.message);
    throw error;
  }
  return { token, file, config: validateTicket(config, { id: recordId, token }) };
}
const TICKET_NAME = /^([a-f0-9]{64})-([0-9a-f-]+)\.launch$/;
/** resident-agents フォルダの起動票の名前から、トークン → 定義の鍵（agentKey）を作る。フォルダを読めなければ null。 */
function ticketKeys(directory) {
  let names;
  try { names = fs.readdirSync(path.join(directory, 'resident-agents')); } catch { return null; }
  const keys = new Map();
  for (const name of names) {
    const match = TICKET_NAME.exec(name);
    if (match && isValidConversationId(match[2])) keys.set(match[2], match[1]);
  }
  return keys;
}
/**
 * 常駐ペインか。有効な形式の residentToken を持ち、resident-agents フォルダに `<鍵>-<そのトークン>.launch` の名前の起動票があり、
 * その鍵が今の定義（definitionIds）のどれかに一致する。起動票の中身・運用記録は見ない。
 * 定義を読めないとき（definitionIds が null）は、起動票の名前だけで決める。フォルダを読めないときは、トークンを持つペインを常駐とする
 * （トークンは常駐のペインにしか付かない）。トークンが無いペインは、ファイルも見ずに通常ペイン。
 * アダプターが所有しているペインの扱い（常駐のまま）は呼び出し側が決める。鍵の一致の条件は、手放す前（起動直後の復元の表示など）に必要な分。
 */
function isResidentPane(directory, pane, definitionIds = null) {
  const token = pane?.residentToken;
  if (!isValidConversationId(token)) return false;
  const keys = ticketKeys(directory);
  if (keys === null) return true;
  const key = keys.get(token);
  if (!key) return false;
  return definitionIds === null || definitionIds.some(id => agentKey(id) === key);
}
/**
 * ペインを常駐から手放す: 常駐のトークンを消す（ペインの値と tmux の `@vk_resident_token`）。トークンの無いペインは通常のペインとして扱われ、
 * 復元の照合にも一致しない。tmux 側の消去に失敗しても、アプリ内では手放したものとして扱い、警告だけ残す。
 * 動いているペインの番号の一覧を返す（終了して無いペインは含めない。一覧に無くても isHeld が真のペインは含める）。onEach は手放す前の後始末（所有の解除など）。
 * beforeClear はトークンを消す直前に呼び、例外ならトークンを残す。
 */
function handOffPanes(getPty, termIds, onEach = () => {}, isHeld = () => false, beforeClear = () => {}) {
  const running = [];
  for (const termId of termIds) {
    const id = String(termId);
    onEach(id);
    const pane = getPty(id);
    if (!pane) { if (isHeld(id)) running.push(id); continue; }
    try { if (typeof pane.setResidentToken === 'function') { beforeClear(pane); pane.setResidentToken(null); } }
    catch (error) { console.warn('Resident token could not be cleared:', error.message); }
    running.push(id);
  }
  return running;
}
// 起動票へ書く・起動票から読む statusline のファイルの場所。アプリのデータフォルダの実体の下にある、context.json だけを認める。
// 文字列の包含だけでなく、置き場のフォルダの実体（リンクをたどった先）がデータフォルダの実体の下にあり、本人所有であることまで確かめる。
function safeContextFile(dataDirectory, value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value) || path.basename(value) !== 'context.json') return null;
  const resolved = path.resolve(value);
  if (!resolved.startsWith(path.resolve(dataDirectory) + path.sep)) return null;
  try {
    const directory = path.dirname(resolved);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) return null;
    if (!fs.realpathSync(directory).startsWith(fs.realpathSync(dataDirectory) + path.sep)) return null;
  } catch (_) { return null; }
  return resolved;
}
function removeQuietly(...files) {
  for (const file of files) {
    try { fs.rmSync(file, { force: true }); } catch (error) { console.warn('Resident file could not be removed:', error.message); }
  }
}

// 停止の前の会話 ID の取り直しに使う既定の探し方。ランナーの周期の確認と同じ照合（ownedCodexConversation）を、1回だけ短い時間の上限で行う。
// 同期の呼び出し（ps・lsof）が本体を止める時間を抑えるため、外部コマンドの待ちを1秒に制限する。
function ownedCodexConversationQuickly(pid) {
  const { execFileSync } = require('node:child_process');
  const { ownedCodexConversation } = require('./residentAgentRunner');
  return ownedCodexConversation(pid, (command, args, options) => execFileSync(command, args, { ...options, timeout: 1000 }));
}
// 取り直しの上限の時間。上限までに終わらなければ null（取り直せなかった）を返す。例外も null にする。
function withinLimit(operation, ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    Promise.resolve().then(operation).then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(null); });
  });
}

// 制限の版だけが古い起動票の、定義の識別値。起動し直しを待つ間、定義の内容が同じかを当時の式で照合するために使う（#827）。
// 版が現行・現行より新しい・不正な形、識別値が不正な起動票は null（照合に使わない）。版のない起動票は restrictionVersion: null。
function agedDefinitionOf({ restrictionVersion, definitionHash }) {
  const older = restrictionVersion === undefined
    || (Number.isInteger(restrictionVersion) && restrictionVersion >= 1 && restrictionVersion < RESTRICTION_VERSION);
  if (!older || typeof definitionHash !== 'string' || !/^[0-9a-f]{64}$/.test(definitionHash)) return null;
  return { restrictionVersion: restrictionVersion ?? null, hash: definitionHash };
}

/** 本体との境界。所有権の照合を通ったペインだけを回収する。 */
// 終了の指示（プロセスへのシグナル・tmux の kill-pane・ペインの終了）を呼ぶ直前に、段階を進める。
function markSignaled(termination) {
  if (!termination.signaled) termination.onSignal?.();
  termination.signaled = true;
  if (termination.stage === 'before-signal') termination.stage = 'unconfirmed';
}

function createResidentAdapter({ dataDirectory, files, getPty, createPane, getStartupDir, restart, stopPane, send, shell, executable, restoreLifecycle, listPtys, paneAccess = null, listProcesses = listProcessTable, settleCreatedPane = () => {}, waitForReplay = () => null, holdPane = () => {}, isPaneHeld = () => false, locatePane = async () => null, pendingStop = () => null, confirmStopped = async () => {}, defer = () => {}, beforeClear = () => {}, findConversation = ownedCodexConversationQuickly, conversationLookupMs = 3000 }) {
  const owners = new Map();
  const displayedErrors = new Map();
  let runtime;
  // 所有者の登録は、ここだけで行う。未確認の印（unverified）は、確認済みの所有者を置き換えない。
  // 登録したペインは、本体に停止を確かめる対象として控えてもらう。
  const own = (termId, owner) => {
    const current = owners.get(String(termId));
    if (owner.unverified && current && !current.unverified) return;
    owners.set(String(termId), owner);
    holdPane(String(termId));
  };
  const creationError = (pane, fallback) => new Error(pane?.error || fallback);
  // ほかのペインの入口（#732）の資格情報。起動票（<鍵>-<トークン>.launch）と同じ持ち主のトークンに結び付け、起動票と同じ名前の .access ファイルへ書く。
  // 起動票が消える（停止・起動し直し・定義の削除）ときに一緒に消し、持ち主が変われば本体側でも失効する。
  // 入口の仕組み（paneAccess）が渡されている環境では、接続情報を書けたかどうかに関係なく、起動票・CLI の引数・指示文に入口を付ける。書けなかったときは未発行（accessPending）と記録し、reissuePendingAccess が後から書く。
  const accessFileOf = file => file + '.access';
  const issueAccess = (agentId, token, file) => {
    if (!paneAccess || paneAccess.available?.() !== true) return false;
    try { privateDirectory(path.dirname(file)); paneAccess.issue({ residentId: agentId, ownerToken: token, file: accessFileOf(file) }); return true; } catch (error) { console.warn('Resident pane access:', error.message); return false; }
  };
  // 起動結果のファイルが一度でも見えた起動。どの経路で読んでも、ここへ記録する（アプリを開き直すと消える）。
  const seenResults = new Set();
  const readResult = ({ file, token }) => inspectLaunchResult(file, token, seenResults);
  // 受け付けを止める。受け付けていた（live が true の）起動では、止めたときに 1 回だけ認可の改訂番号を進める。
  const suspendAccess = (owner, termId) => {
    if (owner.live === true) runtime?.advanceAccessEpoch?.(owner.id, owner.token, termId);
    owner.live = false;
  };
  // 入口の資格情報の再発行。起動のとき書けなかったとき・復元のとき（accessPending）と、停止のあと同じ CLI のまま再開したとき（ランタイムが保留中）に、
  // 復元・周期の確認のどちらも、この 1 つの関数で行う（復元は、生存を確かめる前に発行しない）。同じ CLI・同じ持ち主と確かめられたあとで発行し、成功するまでやり直す（CLI は起動し直さない）。
  // 長い待ち（プロセス表の取得）の前に控えた所有者・ペイン・ランタイムの改訂が待ったあとも同じで、現行の定義で許可される状態のときだけ発行する。
  const reissuePendingAccess = (owner, termId, before) => {
    const held = runtime?.isAccessHeld?.(owner.id, owner.token) === true;
    if (owner.accessPending !== true && !held) return;
    if (owners.get(termId) !== owner || !getPty(termId) || getPty(termId) !== before.pty) return;
    if (runtime?.revisionOf?.(owner.id) !== before.revision) return;
    if (runtime?.isPaneAccessAllowed?.({ residentId: owner.id, ownerToken: owner.token, termId }, { ignoreHold: true }) === false) return;
    if (issueAccess(owner.id, owner.token, owner.file)) { delete owner.accessPending; owner.live = true; runtime?.finishAccessRenewal?.(owner.id, owner.token); }
  };
  // 入口の資格情報を失効させる（メモリ上の失効と、アクセスファイルの削除）。起動票を残す場合も、ここを通す。
  const revokeLaunchAccess = (file, token) => {
    try { paneAccess?.revoke(token); } catch (error) { console.warn('Resident pane access revoke:', error.message); }
    removeQuietly(accessFileOf(file));
  };
  // 起動票とその付属ファイル（結果・ログ）を消し、資格情報を失効させる。
  const removeLaunchFiles = (file, token) => {
    revokeLaunchAccess(file, token);
    removeQuietly(file, file + '.result', file + '.log');
    seenResults.delete(file);
  };
  // 片付けてよい起動は、起動票と起動結果（あれば）の両方を確かめられたものだけ。確かめられないものは残す。
  const isRemovable = ticket => readResult(ticket).state !== 'unreadable';
  // previousToken で指している、片付けてよい起動票（切り替えの途中で残った新しい起動票）。keep のトークンは除く。
  function linkedTickets(agentId, previousToken, keep = []) {
    let names;
    try { names = fs.readdirSync(path.join(dataDirectory, 'resident-agents')); }
    catch (error) { console.warn('Resident launch tickets:', error.message); return []; }
    const linked = [];
    for (const name of names) {
      const [, key, token] = TICKET_NAME.exec(name) || [];
      if (key !== agentKey(agentId) || token === previousToken || keep.includes(token)) continue;
      try {
        const matched = matchLaunch(dataDirectory, agentId, token);
        if (matched?.config.previousToken === previousToken && isRemovable(matched)) linked.push(matched);
      } catch (error) { console.warn('Resident launch ticket:', error.message); }
    }
    return linked;
  }
  // 結び付いた起動票だけを消す。同じ常駐のほかの起動票は、一覧に無いペインの手がかりのため残す。
  const removeLinkedTickets = (agentId, previousToken, keep) => {
    for (const { file, token } of linkedTickets(agentId, previousToken, keep)) removeLaunchFiles(file, token);
  };
  // あとで実行する片付け。消す起動票は、予約する時点の一覧に固定し、実行するときに探し直さない。keep のトークンは消さない。
  const removalOf = tickets => (keep = new Set()) => {
    for (const { file, token } of tickets) if (!keep.has(token)) removeLaunchFiles(file, token);
  };
  // 復元は「検証」と「反映」の 2 段で進める。
  //  検証（planRestore・verifyTicket）: 起動票と起動結果を読み、使う起動票と片付ける起動票を決めて、値にする。何も変えない。
  //    起動結果や起動票を読めない・不正なときは例外で保留する（「無い」と扱わない）。
  //  反映（applyRestore）: 検証した値だけを使い、tmux の持ち主・アダプターの所有者・起動票を変える。起動票と起動結果は読み直さない。
  //    そのあと、呼び出し側が、採用した記録を保存してから、不要になった起動票を片付ける（cleanup）。
  // 保留のときに登録するのは、定義の削除で通常のペインへ戻すための、未確認の印（unverified）だけ。
  // 起動票の状態。開けない・形や持ち主が食い違うものは unreadable。
  function ticketState(recordId, token) {
    try {
      const matched = matchLaunch(dataDirectory, recordId, token);
      return matched ? { state: 'valid', matched } : { state: 'missing' };
    } catch (error) { return { state: 'unreadable', error }; }
  }
  // 引き継ぎに使う起動票と起動結果を確かめ、反映の段へ渡す値にする。使えなければ例外。
  function verifyTicket(ticket) {
    const { config } = ticket;
    const result = readResult(ticket);
    if (result.state === 'unreadable') throw result.error;
    return { ...ticket, result: result.value || null };
  }
  // ペインが指す起動票が、切り替えの途中の新しい起動票（previousToken あり）のときに、使う方を決める。
  //  - 起動結果がある: 新しい AI の起動まで進んでいた。新しい方を使う。
  //  - 起動結果が無い: 起動していない。元の起動票でペインと会話を引き継ぎ、持ち主を元へ戻して起動し直す。
  // 新旧の起動票と起動結果のどれかを読めない・不正なときは、どちらにも決めない。
  function planRestore(record, candidate) {
    const verified = verifyTicket(candidate);
    const { previousToken } = verified.config;
    if (previousToken === undefined) return { selected: verified };
    const original = matchLaunch(dataDirectory, record.id, previousToken);
    if (verified.result) {
      const superseded = linkedTickets(record.id, previousToken, [verified.token]);
      if (original && isRemovable(original)) superseded.push(original);
      return { selected: verified, superseded };
    }
    if (!original) return { selected: verified };
    return { selected: verifyTicket({ id: verified.id, ...original }), replaced: verified, superseded: linkedTickets(record.id, previousToken) };
  }
  // 検証した値を反映する。復元の入口（初回・再試行・再照合）は、すべてここを通る。
  async function applyRestore(record, { selected, replaced = null, superseded = [] }) {
    const { id: termId, token, file, config, result } = selected;
    let returned = true;
    if (replaced) {
      try { const pane = getPty(termId); if (pane?.isTmuxPane) pane.setResidentToken(token); }
      catch (error) { returned = false; console.warn('Resident token could not be restored:', error.message); }
      // 持ち主を戻せないときは新旧の起動票を残し、新しい起動の資格情報だけを失効させる。
      if (!returned) revokeLaunchAccess(replaced.file, replaced.token);
    }
    // 同じペイン・同じ定義・同じトークン・同じ起動票で、すでに持ち主として記録している CLI の再照合は、持ち主の記録と接続情報の発行の状態をそのまま保つ。
    // 持ち主の記録は launch と applyRestore が作るもの（contextFile の項目を持つ）だけを引き継ぎ、曖昧な候補の登録や異常表示用のペインの記録は引き継がない。
    const previous = owners.get(termId);
    const sameOwner = !!previous && Object.hasOwn(previous, 'contextFile') && previous.id === record.id && previous.token === token && previous.file === file;
    if (sameOwner) previous.contextFile = safeContextFile(dataDirectory, config.contextFile);
    else {
      own(termId, { token, file, id: record.id, contextFile: safeContextFile(dataDirectory, config.contextFile) });
      // アプリを起動し直しても、動き続ける CLI の入口が使えるまま。ポートと資格情報は変わるため、CLI の引数にあるアクセスファイルを新しい値で書き直す（CLI 側は呼び出しのたびに読み直す）。
      // 復元では発行しない。未発行として記録し、生存監視（alive）が、同じ CLI・同じ持ち主を確かめたうえで発行する（CLI は起動し直さない）。
      if (config.paneAccess) owners.get(termId).accessPending = true;
    }
    rememberHolder(file, config, getPty(termId));
    // 記録の会話 ID は、記録と起動票のエンジンが同じときだけ使う（切り替えの途中の記録は、別のエンジンの会話 ID を持つ）。
    // Codex では、引き継ぎの候補・取りやめた候補の起動に、記録の会話（元の会話）を使わない。
    const candidate = config.engine === 'codex' && ((record.handoff?.phase === 'switching' && record.handoff.candidateToken === token && !record.handoff.rollback)
      || record.discardedTokens?.includes(token) === true);
    // 記録と起動票のエンジンが違うときは、取り直した会話 ID が切り替える前の会話の控えに移っていることがある（印の持ち主が、この起動票の場合）。
    const kept = record.previousConversation;
    const keptId = kept?.engine === config.engine && record.codexRefresh?.ownerToken === token ? kept.conversationId : null;
    const recorded = candidate ? null : record.engine && record.engine !== config.engine ? keptId : record.conversationId;
    const conversationId = selectConversationId({ engine: config.engine, token, record: { ...record, conversationId: recorded }, ticket: config, result });
    // 起動結果が更新されていれば、取り直した会話 ID の印は使い終わっている。
    const mark = record.codexRefresh;
    const refreshConsumed = mark?.ownerToken === token && !!result?.conversationId && result.conversationId !== mark.staleResultId;
    const restored = { token, termId, engine: config.engine, restrictionChanged: config.restrictionVersion !== RESTRICTION_VERSION, definitionHash: config.restrictionVersion === RESTRICTION_VERSION ? config.definitionHash : '', agedDefinition: agedDefinitionOf(config),
      conversationId, cwd: config.cwd || getPty(termId)?.cwd, ...(refreshConsumed ? { refreshConsumed } : {}),
      ...(replaced ? { relaunch: true } : {}),
      ...(superseded.length && returned ? { cleanup: removalOf(superseded) } : {}) };
    try {
      if (result && !result.exited) await restoreLifecycle(termId, result.pid);
    } catch (error) {
      console.warn('Resident lifecycle restoration:', error.message);
    }
    return restored;
  }
  // 終了を確かめていない配下の控えは、起動票より先に調べる。控えがあり、起動票から引き継げないときは、停止の確認だけを引き継ぐ。
  // 不要になった起動票があるときは、結果の cleanup で返す。結果を採用する呼び出し側が、採用した記録を保存できてから実行する。
  // verifyOnly は、記録の持ち主のままのペインについて、プロセスの追跡の復元だけを行う（持ち主の変更・起動票の削除はしない）。
  // 復元で null（ペインは無い）を返すときは、照会して無いと確かめた起動の片付けを onLost に渡す。実行は呼び出し側が、所有を外して記録を保存してから。
  async function restore(record, { verifyOnly = false, onLost } = {}) {
    const token = record.ownerToken;
    const held = !verifyOnly && isValidConversationId(token) ? pendingStop(token) : null;
    if (!held) return restoreOwned(record, verifyOnly, onLost);
    if (getPty(held)) {
      try {
        const restored = await restoreOwned(record, verifyOnly);
        if (restored) return restored;
      } catch (error) {
        if (error.reason === 'duplicate-panes') throw error;
        console.warn('Resident restore:', error.message);
      }
    }
    own(held, { token, file: launchFile(dataDirectory, record.id, token), id: record.id, unverified: true });
    return { token, termId: held, stopPending: true };
  }
  async function restoreOwned(record, verifyOnly, onLost) {
    const candidates = [];
    const unverified = []; // 起動票の名前は合うのに、中身を確かめられないペイン。
    for (const [id, pane] of listPtys()) {
      const token = pane?.residentToken; // 保持役の一覧で受け取った値（照会しない）。起動票の中身（ID・トークン）は照合する。
      try {
        const matched = matchLaunch(dataDirectory, record.id, token);
        if (matched) candidates.push({ id, ...matched });
      } catch (error) { unverified.push({ id, token, file: launchFile(dataDirectory, record.id, token), unverified: true, error }); }
    }
    const claimed = [...candidates, ...unverified];
    if (verifyOnly) {
      if (claimed.length !== 1 || candidates.length !== 1 || candidates[0].token !== record.ownerToken) return null;
      return applyRestore(record, { selected: verifyTicket(candidates[0]) });
    }
    if (claimed.length > 1) {
      // 曖昧なときは選ばず、全候補を保護・削除できるよう所有権だけ登録する。
      for (const c of claimed) own(c.id, { token: c.token, file: c.file, id: record.id, unverified: true });
      throw residentError('duplicate-panes', 'Multiple resident panes claim this definition');
    }
    if (unverified.length) {
      const [{ id, token, file, error }] = unverified;
      // 定義を削除したときに通常のペインへ戻せるよう、所有権だけ登録する。
      own(id, { token, file, id: record.id, unverified: true });
      throw Object.assign(residentError(error.reason || 'restore-failed', error.message), { matchedToken: token });
    }
    if (!candidates.length) return restoreUnlisted(record, onLost);
    const candidate = candidates[0];
    try {
      return await applyRestore(record, planRestore(record, candidate));
    } catch (error) {
      const { token, file } = candidate;
      // 照合を保留したペインも、定義を削除したときに通常のペインへ戻せるよう、所有権は登録する。
      own(candidate.id, { token, file, id: record.id, unverified: true });
      // 起動票とペインのトークンが照合できたあとの失敗。呼び出し側が、そのペインが引き継ぎの候補かを見分けられるよう、照合できたトークンを添える。
      if (error && typeof error === 'object') error.matchedToken = token;
      throw error;
    }
  }
  // この常駐の起動票の名前にあるトークン。フォルダがまだ無ければ空。読めないときは例外。
  function ticketTokens(agentId) {
    let names;
    try { names = fs.readdirSync(path.join(dataDirectory, 'resident-agents')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw residentError('restore-failed', error.message); }
    return names.map(name => TICKET_NAME.exec(name)).filter(match => match?.[1] === agentKey(agentId)).map(match => match[2]);
  }
  // ペインの一覧（ptys）に無いときの結果。消えたと確かめられれば null、確かめられなければ例外（起動を保留する）。
  // 調べるトークンは、記録・起動票の名前・起動票の previousToken から集め、起動票を読めるかに関係なく、すべて tmux を確かめる。
  async function restoreUnlisted(record, onLost = () => {}) {
    const handoff = record.handoff || {};
    const tokens = new Set([record.ownerToken, handoff.candidateToken, handoff.terminatingToken, handoff.rollbackToken,
      ...(record.discardedTokens || []), ...ticketTokens(record.id)].filter(isValidConversationId));
    const lost = []; // 照会して無いと確かめた起動のうち、片付けてよいもの。読めない起動票・起動結果は残す。
    let unreadable = null; // 起動票の失敗。調べるトークンを揃えられたと言えない。起動結果の読み取りの失敗は、ここに含めない。
    // 一覧から外れたまま tmux に残っているペインは、定義を削除したときに通常のペインへ戻せるよう、所有権だけ登録する。
    for (const token of tokens) { // 起動票の previousToken は、走査の途中で足す。
      const ticket = ticketState(record.id, token);
      const config = ticket.matched?.config;
      if (ticket.state === 'unreadable') {
        console.warn('Resident launch ticket:', ticket.error.message);
        unreadable ||= ticket.error;
      } else if (isValidConversationId(config?.previousToken)) {
        tokens.add(config.previousToken);
      }
      const found = await locatePane({ token, server: config?.holderServer });
      if (!found) {
        if (ticket.matched && isRemovable(ticket.matched)) lost.push(ticket.matched);
        continue;
      }
      own(found.termId, { token, file: launchFile(dataDirectory, record.id, token), id: record.id, unverified: true });
      throw Object.assign(residentError('restore-failed', 'The resident pane is not listed'), { matchedToken: token });
    }
    // ここまで来れば、調べたトークンのペインはすべて無い。起動結果を読めるかは見ない（会話 ID の回収は、呼び出し側がペインを手放す前に行う）。
    // 切り替えの途中（トークンが 2 つ以上）で読めない起動票があると、調べていないトークンが無いと言えないため保留する。
    if (unreadable && tokens.size > 1) throw residentError(unreadable.reason || 'restore-failed', unreadable.message);
    if (lost.length) onLost(removalOf(lost));
    return null;
  }
  // そのペインがある tmux サーバーの識別情報を起動票へ控える。次の起動で、照会できないサーバーを見分ける。
  function rememberHolder(file, config, pane) {
    const server = pane?.isTmuxPane ? pane.holder?.server : null;
    if (!server || (config.holderServer?.pid === server.pid && config.holderServer.startTime === server.startTime)) return;
    try { atomicWrite(file, JSON.stringify({ ...config, holderServer: server })); }
    catch (error) { console.warn('Resident holder record:', error.message); }
  }
  // 会話の記録を探す。'found' / 'unreadable'（一時的に読めず、有無を判断できない）/ 'folder-mismatch'（別の作業フォルダの会話として見つかった）/ 'missing'（検索を終えて、どこにも無い）。
  // cwd は、開くことになるフォルダの実パス（解決できなければ記録した表記）。CLI は実パスで会話を分けるため、ほかの表記にだけ一致する会話は folder-mismatch。
  async function searchConversation(engine, conversationId, cwd) {
    let unreadable = false;
    const onUnreadable = () => { unreadable = true; };
    const claude = engine === 'claude'
      ? await locateClaudeConversation({ conversationId, cwd, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), onUnreadable })
      : null;
    if (claude?.status === 409) return 'folder-mismatch';
    const found = claude
      ? claude.ok
      : await findCodexRollout([path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')], conversationId, onUnreadable);
    return found ? 'found' : unreadable ? 'unreadable' : 'missing';
  }
  // 解決できないフォルダは、そのまま返す（使えるかは、呼び出し側が確かめる）。
  const realFolder = folder => { try { return fs.realpathSync(folder); } catch { return folder; } };
  // 控えの会話へ戻す起動し直しが固定するフォルダ。新しい会話になる場合と、控えにフォルダが無い場合は undefined。
  // 起動（launch）と同じ選び方。周期の監視が、終了の指示の前に使う。
  // 控えの会話へ戻すときの検索。監視（終了の前）と起動の準備が、同じ結果を使う。
  async function findResumeFolder({ engine, conversationId, cwd }) {
    if (!cwd) return undefined;
    const folder = realFolder(cwd);
    const state = await searchConversation(engine, conversationId, folder);
    return { state, folder: state === 'missing' ? undefined : folder };
  }
  async function launch({ agent, agents, conversationId, cwd: recordedCwd, token, isCurrent, definitionChanged, termId: existingTermId, onPane, canRestart, handoffFile = null, candidateSessionId = null, requireConversation = false, preserveConversation = false, resumeCwd, termination = { stage: null, reason: null }, beforeTerminate, beforeOwnerSwitch = () => true, beforePaneStop, beforePaneRelease = () => true, onPaneReleased = () => {}, beforePaneCreate = () => true, keepCwd, pinKeepCwd = false, retire = task => task() }) {
    // 所有しているペインの起動し直しは、ペインが一覧にあるかによらず、旧 AI の終了を待つ起動。
    if (existingTermId && owners.has(existingTermId)) termination.stage = 'before-signal';
    const onSignal = () => markSignaled(termination);
    const existingCwd = getPty(existingTermId)?.cwd;
    const listedAtStart = !!getPty(existingTermId);
    let cwd = existingCwd || (conversationId && recordedCwd) || keepCwd || getStartupDir();
    const usableFolder = folder => {
      try { if (!fs.statSync(folder).isDirectory()) folder = os.homedir(); } catch { folder = os.homedir(); }
      return fs.realpathSync(folder);
    };
    let resumeFolder; // CLI を固定して開くフォルダ。控えの会話を再開すると決まったときだけ入れる。
    // 新しい会話で作るペインのフォルダ。控えのフォルダ、開始フォルダ、ホームのうち、実際に入れる最初のもの。
    const newPaneFolder = () => fs.realpathSync([keepCwd, getStartupDir()].find(folder => folder && isEnterableFolder(folder)) || os.homedir());
    cwd = resumeCwd ? realFolder(resumeCwd) : usableFolder(cwd);
    if (conversationId) {
      const found = await searchConversation(agent.engine, conversationId, cwd);
      // 控えの会話が別の作業フォルダの会話として見つかる間は、終了の指示も新しい会話の起動もせず、控えを保って待つ。
      if (resumeCwd && found === 'folder-mismatch') throw Object.assign(new Error('Resident conversation belongs to a different folder'), { residentResumeMismatch: true });
      // 元の会話へ戻す起動（引き継ぎの取りやめ）は、元の会話の記録が無いとき、黙って新しい会話にせず、失敗として伝える。
      if (found !== 'found' && requireConversation) throw residentError('conversation-missing', 'Original resident conversation could not be found');
      // 切り替える前の会話は、一時的に読めないだけなら ID を渡して開き直す（新しい会話にしない）。
      if (found !== 'found' && !(preserveConversation && found === 'unreadable')) {
        conversationId = null;
      }
    }
    // 新しい会話は控えのフォルダへ固定しない。ペインを使うならそのフォルダ、作るなら新しいペインの条件で選ぶ。
    if (!conversationId) cwd = existingCwd ? usableFolder(existingCwd) : newPaneFolder();
    // 控えの会話へ戻す起動は、確かめた控えのフォルダだけで開く。確かめられなければ起動せず、控えを保ってやり直す。
    if (resumeCwd && conversationId) {
      if (!isEnterableFolder(cwd)) throw new Error('Resident resume folder is unavailable');
      resumeFolder = cwd;
    }
    // 引き継ぎの候補は、使い回すペインのシェルの現在地によらず、元の会話と同じフォルダで開く。入れないときは、上の選び方のまま。
    if (pinKeepCwd && keepCwd && isEnterableFolder(keepCwd)) cwd = resumeFolder = realFolder(keepCwd);
    const file = launchFile(dataDirectory, agent.id, token);
    const hasPaneAccess = !!paneAccess; // 接続情報を書けたかどうかに関係なく、入口の設定を付ける。
    const accessPending = hasPaneAccess && !issueAccess(agent.id, token, file);
    let instructionsFile; let sessionId; let config;
    try {
      instructionsFile = files.writeInstructions(agent.id, buildResidentInstructions(agent, agents, {}, { paneAccess: hasPaneAccess }));
      sessionId = agent.engine === 'claude' && !conversationId ? (isValidConversationId(candidateSessionId) ? candidateSessionId : randomUUID()) : null;
      config = { restrictionVersion: RESTRICTION_VERSION, cwd, resumeFolder, id: agent.id, token, engine: agent.engine, model: agent.model, instructionsFile, conversationId, sessionId, handoffFile: typeof handoffFile === 'string' && handoffFile ? handoffFile : undefined,
        paneAccess: hasPaneAccess ? { command: executable, script: path.join(__dirname, 'residentPaneMcp.js'), accessFile: accessFileOf(file) } : undefined, definitionChanged, definitionHash: require('./residentAgentRuntime').definitionHash(agent) };
      atomicWrite(file, JSON.stringify(config));
    } catch (error) {
      removeLaunchFiles(file, token); // 起動票を書けなかったときに、入口の資格情報だけを残さない。
      throw error;
    }
    // 候補の起動票（上で書いた file）は、採用した場合と、後続の片付けが参照している場合（持ち主が候補のトークンのまま残った場合）を除いて消す。
    // 改訂の変更・候補を書いた直後の取り消し・ペインの作成の失敗・起動の失敗のどれでも、ここを通る。
    let adopted = false; let keepCandidate = false; let retired = false; let paneId = ''; let contextFile = null;
    const attempt = async () => {
      if (!isCurrent()) return null;
      // 所有していたペインが一覧から外れていたら、消えたことを確かめてから次のペインを作る。
      if (existingTermId && owners.has(existingTermId) && !getPty(existingTermId)) {
        const oldToken = owners.get(existingTermId).token;
        let released;
        try { released = await stopOwnedPane({ termId: existingTermId, token: oldToken }, { termination, beforeSignal: beforePaneStop && (() => beforePaneStop({ resumeFolder })), beforeRelease: beforePaneRelease }); }
        catch (error) {
          termination.reason = 'stop-failed';
          throw Object.assign(error, { reason: 'pane-unconfirmed' });
        }
        // 終了の指示を見送った回は、旧 CLI に触れていない。
        if (released === 'deferred') return { cancelled: true };
        // 会話 ID の回収を終えるまでは、消えたペインの起動票と起動結果を片付けない。
        if (released === false) {
          termination.reason = 'conversation-pending';
          // residentNotSignaled は、この戻り方を launch の呼び出し側が見分ける印（ランタイムは reason を見る）。
          throw Object.assign(new Error('Resident conversation is unconfirmed'), { residentNotSignaled: true });
        }
        // 代わりのペインの作成に失敗しても、消えたペインは記録に残さない。
        const outcome = onPaneReleased(existingTermId, oldToken);
        if (outcome === 'exhausted') return { exhausted: true };
        // 起動の準備の間に消えた場合、フォルダは消える前のペインで選んでいる。今回は作らず、次の調停がペインの無い状態から選び直す。
        // 手放すときに引き継ぐ会話 ID が変わった場合も同じ。
        if (listedAtStart || outcome === false) return { cancelled: true };
      }
      const reused = existingTermId && owners.has(existingTermId) && getPty(existingTermId);
      // 新しいペインは、呼び出し側が確かめてから作る。作らない回は、起動コマンドも書かない。
      if (!reused && !beforePaneCreate()) return { cancelled: true };
      const pane = reused ? { termId: existingTermId } : await createPane(cwd);
      const termId = String(pane?.termId || '');
      paneId = termId;
      let previousOwner;
      try {
        if (pane?.error || !/^\d+$/.test(termId)) throw creationError(pane, 'Resident pane creation failed');
        previousOwner = owners.get(termId);
        if (!previousOwner) own(termId, { token, file, id: agent.id, contextFile: null, accessPending });
      } finally { settleCreatedPane(termId); } // 作成の途中の保護の印は、所有者になったとき・作成に失敗したときに外す。
      let cliStopped = false; // 既存の AI を終了したか。終了のあとに起動へ至らなかった失敗には、residentCliStopped の印を付ける。
      let switched = false; // 既存のペインの持ち主（所有・ペインのトークン・ランタイムの記録）を新しい起動票へ切り替えたか。
      let gatePassed = false; // 終了の直前の確認が通った。指示を送ったかは termination.stage で見る。
      let prepared = false; // 起動の準備（本体の設定の用意と起動票の書き込み）を終えた。このあとの restart の例外は、旧 AI の終了の処理のもの。
      // 同じペインでの旧 AI の終了は、前の停止で控えた配下の終了と、今の AI の終了を合わせて 1 回と扱う。
      // 旧 AI へ最初の終了の指示を送る直前に、どちらの側から呼ばれても同じ確認を同じ順で通し、通ったあとは通し直さない。
      // willSignal が false なら、終了の対象が無く、起動の前の確認だけを行う。
      const beforeStop = ({ willSignal = true } = {}) => {
        if (gatePassed) return true;
        if (!isCurrent() || !canRestart()) return false;
        if (beforeTerminate && beforeTerminate({ resumeFolder, willSignal }) !== true) return false;
        gatePassed = true;
        return true;
      };
      try {
        // 後始末まで失敗しても、新規ペインの所有権を調停側に残す。
        if (!previousOwner) onPane(termId);
        const p = getPty(termId);
        const kind = classifyShell(shell(termId));
        const paths = [executable, path.join(__dirname, 'residentAgentRunner.js'), file].map(value => quoteShellPath(value, kind));
        if (paths.some(value => !value)) throw new Error('Unsupported resident launch shell');
        const prefix = kind === 'powershell' ? '$env:ELECTRON_RUN_AS_NODE="1"; & ' : 'ELECTRON_RUN_AS_NODE=1 ';
        // 起動し直しの順序: (1) 起動票の候補を書く（持ち主には触れない） (2) 旧 CLI へ最初の終了シグナルを送る直前に、改訂・画面などを確かめる（beforeStop）
        // (3) 旧 CLI の終了のあと、起動コマンドを書く前に、持ち主を新しい起動票へ切り替える（afterStop） (4) 起動に成功しなければ、持ち主をすべて元へ戻す（下の catch）。
        // 同じペインで起動し直す前に、停止で控えた配下の終了を確かめる。ここで指示を送ったら、このあとの取り消し・失敗は、今の AI へ指示を送ったあとと同じになり、
        // 画面の条件はもう確かめない。終了を確かめた印（cliStopped）は、今の AI の側の確認まで済んでから立てる（afterStop）。
        let recordedStop;
        if (reused) {
          // 画面の復元中は書き込みが保留される。控えた配下も含めて何も止める前に、終わるのを待つ。終わらなければ次の周期でやり直す。
          const replaying = waitForReplay(termId);
          if (replaying && !(await replaying)) return { cancelled: true };
          try { recordedStop = await confirmStopped(termId, { beforeSignal: beforeStop, onSignal }); }
          catch (error) { termination.reason = 'stop-failed'; throw Object.assign(error, { reason: 'pane-unconfirmed' }); }
        }
        const stoppedRecorded = gatePassed; // 控えた配下へ終了の指示を送った。
        // 控えた配下への指示を見送った回は、今の AI の終了へ進まない。結果は、今の AI の終了の直前に見送った場合と同じ形にする。
        const restartOld = () => restart(termId, agent.engine, prefix + paths.join(' '), isCurrent, options => {
          contextFile = safeContextFile(dataDirectory, options.residentContextFile);
          // 持ち主を元へ戻せないまま終わっても次の起動で元のペインを引き継げるよう、元の持ち主を控える。
          atomicWrite(file, JSON.stringify({ ...config, previousToken: previousOwner?.token, backgroundWorkSettingsPath: options.backgroundWorkSettingsPath, contextFile: contextFile || undefined, holderServer: p?.isTmuxPane ? p.holder?.server || undefined : undefined }));
          const candidateOwner = owners.get(termId);
          if (candidateOwner && candidateOwner.token === token) candidateOwner.contextFile = contextFile;
          prepared = true;
        }, () => gatePassed || canRestart(), () => {
          if (termination.stage) termination.stage = 'confirmed';
          cliStopped = true;
          if (previousOwner && beforeOwnerSwitch() !== true) return false;
          switched = true;
          if (p?.isTmuxPane) p.setResidentToken(token);
          own(termId, { token, file, id: agent.id, contextFile, accessPending });
          onPane(termId);
          return true;
          // 使い回すシェルには書きかけが残りうるため、起動コマンドの前に消す（作ったばかりのシェルには送らない）。
        }, beforeStop, onSignal, { clearInput: !!reused });
        let restarted;
        if (recordedStop === 'deferred') restarted = isCurrent() ? 'deferred' : false;
        else {
          try { restarted = await restartOld(); }
          catch (error) { if (prepared && termination.stage === 'before-signal') termination.reason = 'stop-failed'; throw error; }
        }
        // 指示を送ったあとは見送りにせず、下の起動できなかった失敗として扱う。
        if (restarted === 'deferred' && stoppedRecorded) restarted = false;
        if (restarted === 'deferred') return { cancelled: true };
        // 旧起動の失敗で上限に達した。起動コマンドは書いていない。
        if (restarted === 'exhausted') return { exhausted: true };
        // 'cancelled': 旧 AI の終了のあとに、起動を取り消した（起動の失敗に数えない）。
        if (restarted === 'cancelled') termination.reason = 'cancelled';
        if (!restarted || restarted === 'cancelled') {
          // 指示を送る前に false で終わった停止（時間切れ・起点の喪失など）は、取り消しと区別する。
          if (termination.stage === 'before-signal') termination.reason ||= isCurrent() ? 'stop-failed' : 'cancelled';
          throw new Error('Resident launch cancelled');
        }
        if (previousOwner) {
          revokeLaunchAccess(previousOwner.file, previousOwner.token);
          // 旧起動票は、記録が新しい持ち主を指してから消す。
          retire(removalOf([...linkedTickets(agent.id, previousOwner.token, [token]), previousOwner]));
        }
        adopted = true; // 起動に成功した。候補の起動票が正式な起動票になる。
        return { termId, conversationId: conversationId || sessionId, cwd };
      } catch (error) {
        if (!previousOwner && owners.get(termId)?.token === token) {
          // 新しいペイン: 終了して片付ける。
          await discardOwnedPane({ termId, token }, error);
        } else if (previousOwner) {
          // 既存のペイン: 持ち主を切り替えたあとなら元へ戻し、旧起動票は残したまま（アプリを終了しても、旧起動票から元の会話を引き継ぐ）。
          // 切り替える前の失敗は、旧ペインに触れず、次の調停で同じ場所を使う。
          if (switched) {
            owners.delete(termId);
            own(termId, previousOwner);
            try {
              const p = getPty(termId);
              if (!p) keepCandidate = true;
              else if (p.isTmuxPane) p.setResidentToken(previousOwner.token);
            } catch (restoreError) { keepCandidate = true; console.warn('Resident token could not be restored:', restoreError.message); }
            // 候補の起動票を残す場合も含め、新しい起動の資格情報は、ここで失効させる。
            revokeLaunchAccess(file, token);
            // 持ち主を戻せないときは、新旧の起動票を両方残し、次の起動で元のペインを引き継ぐ。
            // 戻せたときも、候補の起動票は、記録が元の持ち主を指してから消す。
            if (!keepCandidate) {
              retired = true;
              retire(removalOf([...linkedTickets(agent.id, previousOwner.token, [token]), { file, token }]));
            }
            if (error && typeof error === 'object') error.residentOwnershipRestored = true;
          }
        }
        // 指示を送ったあと終了を確かめられなかった失敗。
        if (termination.stage === 'unconfirmed' && error && typeof error === 'object') error.reason = 'pane-unconfirmed';
        if (cliStopped && error && typeof error === 'object') error.residentCliStopped = true;
        throw error;
      }
    };
    try { return await attempt(); } finally {
      if (!adopted && !keepCandidate && !retired && !(paneId && owners.get(paneId)?.token === token)) removeLaunchFiles(file, token);
    }
  }
  // Codex の会話 ID は、ランナーが10秒おきに、ランタイムへは2秒おきに反映される。/new・/resume で切り替えた直後に停止すると、前の会話の ID のまま起動票と結果ファイルを消し、
  // 「再開」で前の会話が開くため、ペインを終了する前に、そのペインの最新の会話 ID を1回取り直して記録へ反映する（Claude の会話 ID は通知で届くため対象外）。
  // 会話を調べる前に、記録したプロセスと同じかを確かめる（alive と同じ照合: プロセス表と、結果ファイルの lstart）。一致したときだけ、ランナーの子プロセスから求める。
  // 求められなければ（照合に通らない・表が取れない・時間切れを含む）、結果ファイルの ID は使わず、今の記録のまま停止を続ける（結果ファイルの ID は alive が反映する）。
  // 失敗・遅れで停止は止めず、失敗にもしない。取り直した ID は、起動結果にあった古い ID の印と一緒に記録へ書き、古い結果ファイルの ID で戻らないようにする。
  async function refreshCodexConversation(record, owner, onConversation = () => {}) {
    if (record.engine !== 'codex' || !runtime) return;
    try {
      let result = null;
      const read = readResult(owner);
      if (read.state === 'valid') result = read.value; // 結果ファイルが無い・読めないときは取り直せない。
      if (!result || result.exited || !Number.isInteger(result.pid) || !result.lstart) return;
      const id = await withinLimit(async () => {
        const process = (await listProcesses()).get(result.pid);
        if (!process || !isSameProcessStart(process.lstart, result.lstart)) return null;
        return findConversation(result.pid);
      }, conversationLookupMs);
      if (!isValidConversationId(id)) return;
      if (owners.get(record.termId) !== owner) return; // 待つ間に所有が外れた・変わった。
      onConversation(id, result.conversationId ?? null);
      // 定義が無くなっている・持ち主が変わっていれば、ランタイムが反映しない（停止の呼び出し元は、上で受け取った ID を控える）。
      runtime.rememberConversation(owner.id, owner.token, id, { staleResultId: result.conversationId ?? null });
    } catch (error) {
      console.warn('Resident conversation refresh:', error.message);
    }
  }
  // 所有の照合。一致しなければ停止しない。ふだんの停止と終了時の停止で共用する。
  function ownerOf(record) {
    const owner = owners.get(record.termId);
    if (!owner || owner.token !== record.token) throw residentError('ownership-mismatch', 'Resident ownership mismatch');
    return owner;
  }
  // アプリの終了時の停止: 所有の照合とペインの停止だけ。会話 ID の取り直し（同期の ps・lsof）も、起動票・結果・ログの削除もしない（次の起動の片付けが引き取る）。
  async function stopForShutdown(record) {
    ownerOf(record);
    await stopPane(record.termId, { shutdown: true });
  }
  // beforeSignal は、最初の終了の指示を送る直前に呼ぶ（会話 ID の取り直しのあと）。true でなければ何も終了せず 'deferred' を返す。
  // beforeRelease は、ペインの終了が済んでから、起動の情報（起動票・起動結果・所有）を消す直前に待ちを挟まず呼ぶ。
  // true でなければ何も消さず false を返す（呼び出し側が、次の調停でやり直す）。
  // termination を渡すと、終了の段階を書く。
  async function stop(record, { beforeSignal, beforeRelease = () => true, termination, onConversation } = {}) {
    const owner = ownerOf(record);
    // 引き継ぎを取りやめて停止するときは、動いている新しい会話の ID を取り直さない（元の会話の ID を上書きしない）。通常の停止では取り直す。
    // paneEnded は、終了を確かめたあと、会話の保存を待っていたペイン。終了の指示は送らず、起動の情報を消すところから進める。
    if (record.paneEnded !== true) {
      if (record.preserveConversationId !== true) await refreshCodexConversation(record, owner, onConversation);
      if (termination) termination.stage ||= 'before-signal';
      if (await stopPane(record.termId, { ownerToken: owner.token, beforeSignal, ...(termination ? { onSignal: () => markSignaled(termination) } : {}) }) === 'deferred') return 'deferred';
    }
    if (termination) termination.stage = 'confirmed';
    if (beforeRelease() !== true) return false;
    owners.delete(record.termId);
    // ペインは終了した。起動票などの削除の失敗で停止を失敗にしない（残っても対応するペインが無く、起動票だけでは常駐として扱われない。定義の削除で片付ける）。
    // 手放しの候補の停止。起動票は確定のときに記録と一緒に消し、入口の資格情報はここで失効させる。
    if (record.keepLaunch === true) { revokeLaunchAccess(owner.file, owner.token); return true; }
    removeLinkedTickets(owner.id, owner.token); // ペインが無くなったので、結び付いた起動票も手がかりにならない。
    removeLaunchFiles(owner.file, owner.token);
    return true;
  }
  // アダプターの中の片付けの終了。失敗したら、例外に residentStopFailed の印を付ける（ランタイムが、定義の削除のあとに終了をやり直さず手放すかの判断に使う）。
  async function stopOwnedPane(record, options) {
    try { return await stop(record, options); } catch (error) {
      if (error && typeof error === 'object') error.residentStopFailed = true;
      throw error;
    }
  }
  // 起動・作成に失敗した新しいペインの片付け。片付けを確かめられなくても、呼び出し側へは元の失敗を返す。
  async function discardOwnedPane(record, cause) {
    try { await stopOwnedPane(record); } catch (error) {
      console.warn('Resident pane cleanup:', error.message);
      cause.residentStopFailed = true;
      cause.residentStopAborted = error.residentStopAborted === true; // アプリの終了で打ち切った片付けは、終了専用の停止が扱う。
      return;
    }
    cause.residentPaneReleased = true;
  }
  // ペインを手放す（所有を外し、トークンを消す）。ペインそのものは終了しない。動いているペインの番号を返す。
  function handOff(termIds) {
    return handOffPanes(getPty, termIds, id => { try { paneAccess?.revoke(owners.get(id)?.token); } catch { /* 失効の失敗でも手放しは続ける。持ち主が外れれば、本体側でも失効する。 */ } owners.delete(id); displayedErrors.delete(id); }, isPaneHeld, beforeClear);
  }
  // 一覧に無いペインの起動票があれば、起動票が消える前に、通常のペインへ戻す相手として控える。控えられなければ例外。
  // endedToken は、終了を確かめたペインのトークン（控えない）。
  function deferUnlisted(id, endedToken) {
    const listed = new Set([...listPtys()].map(([, pane]) => pane?.residentToken));
    const folder = path.join(dataDirectory, 'resident-agents');
    let names;
    try { names = fs.readdirSync(folder); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const name of names) {
      const [, key, token] = TICKET_NAME.exec(name) || [];
      if (key !== agentKey(id) || listed.has(token) || token === endedToken) continue;
      let server = null;
      try { server = readPrivateJson(path.join(folder, name))?.holderServer || null; }
      catch (error) { console.warn('Resident launch ticket:', error.message); }
      defer(token, server);
    }
  }
  // 定義が無くなった常駐の、アダプターが所有しているペインを手放す。
  function forget(id) {
    return handOff([...owners].filter(([, owner]) => owner.id === id).map(([termId]) => termId));
  }
  // 生存を確かめ、結果を持ち主の印（live。paneOf が受け付けの判断に使う）に残す。
  // 印は、接続情報を再発行した起動では最後の確認が true の間だけ true。そのほかの起動では、終了が確定するまで付けない。
  // 同じ起動の生存確認は順番に行う（前の確認が終わってから次を始める）。順番が来たときに持ち主が変わっていれば、確認しない。
  async function alive(record) {
    const owner = owners.get(record.termId);
    if (!owner || owner.token !== record.token) return null;
    const turn = Promise.resolve(owner.checking).then(async () => {
      if (owners.get(record.termId) !== owner) return null;
      let live;
      try { return (live = await checkAlive(record, owner)); } finally {
        if (live === true) { if (owner.live !== undefined) owner.live = true; }
        else if (owner.live !== undefined || live === false || live?.exited === true) suspendAccess(owner, record.termId);
      }
    });
    owner.checking = turn.catch(() => {});
    return turn;
  }
  async function checkAlive(record, owner) {
    if (!getPty(record.termId)) return { exited: true, paneLost: true, reason: 'cli-exited' };
    const before = { pty: getPty(record.termId), revision: runtime?.revisionOf?.(owner.id) };
    const read = readResult(owner);
    if (read.state !== 'valid') {
      // 一度見えた起動結果が見つからないのは、不明として次の確認へ回す。起動の時間切れは、初回の起動結果を待つ間だけ。
      if (read.error.code === 'ENOENT') {
        if (read.state === 'missing' && Date.now() - fs.statSync(owner.file).mtimeMs > 30000) return { exited: true, reason: 'launcher-timeout' };
        return null;
      }
      // 読み取り・検証の失敗は、CLI の終了とは区別できるように印を付ける。
      throw Object.assign(read.error, { residentUnreadableResult: true });
    }
    const result = read.value;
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
    // 終了していない子プロセスがあるときだけ true を返し、無いあいだは不明として扱う。
    if ([...processes.values()].some(child => child.ppid === result.pid && !child.stat?.startsWith('Z'))) {
      // 再発行の直前に起動結果を読み直し、同じ起動がまだ終了していないときだけ進める。読めなければ、次の周期で確かめる。
      const latest = readResult(owner);
      if (latest.state !== 'valid' || latest.value.exited || latest.value.pid !== result.pid || latest.value.lstart !== result.lstart) return null;
      reissuePendingAccess(owner, record.termId, before);
      return true;
    }
    return null;
  }
  // 引き継ぎ（#731）の読み取り。所有を照合したペインの statusline のファイルと、会話の記録だけを読む。
  const readers = createHandoffReaders();
  const ownedContextFile = record => { const owner = owners.get(record.termId); return owner && owner.token === (record.token || record.ownerToken) ? owner.contextFile || null : null; };
  // 起動結果の状態と、その起動の最新の会話 ID。paneGone は、そのペインが一覧に無いとき true。
  function readLaunchConversation({ id, token, termId, engine, record }) {
    const paneGone = !getPty(termId);
    if (!isValidConversationId(token)) return { state: 'missing', paneGone };
    const file = launchFile(dataDirectory, id, token);
    const read = readResult({ file, token });
    if (read.state === 'unreadable') console.warn('Resident launch conversation:', read.error.message);
    // ランナーが終了を記録していれば、その理由。
    const exitReason = read.value?.exited ? read.value.reason || 'cli-exited' : null;
    let ticket = null;
    try { ticket = matchLaunch(dataDirectory, id, token)?.config || null; } catch (error) { console.warn('Resident launch ticket:', error.message); }
    // 記録と違うエンジンの起動の ID は、記録の会話にしない。
    if (ticket && engine && ticket.engine !== engine) return { state: read.state, exitReason, paneGone };
    const conversationId = selectConversationId({ engine: ticket?.engine || engine, token, record, ticket, result: read.value || null });
    // resultConversationId は、選ぶ前の起動結果にある ID（停止の前の控えと比べる）。
    return { state: read.state, conversationId, exitReason, paneGone, cwd: ticket?.cwd, resultConversationId: read.value?.conversationId ?? null };
  }
  return { launch, stop, stopForShutdown, restore, alive, forget, deferUnlisted, handOff, readLaunchConversation, findResumeFolder,
    handoffReaders: {
      measure: async record => readers.measure(record, ownedContextFile(record)),
      canStart: async record => readers.canStart(record),
      readSummary: async ({ record, requestId }) => readers.readSummary(record, requestId),
      completionSeen: async ({ record, requestId }) => readers.completionSeen(record, requestId),
    },
    async retainErrorPane(record, onPane = () => {}) {
      const pane = await createPane(record.cwd || getStartupDir());
      const termId = String(pane?.termId || '');
      let token; let file;
      try {
        if (!/^\d+$/.test(termId)) throw creationError(pane, 'Resident error pane creation failed');
        token = randomUUID();
        file = launchFile(dataDirectory, record.id, token);
        // 作成直後から所有権を持ち、書き込みが失敗しても同じペインを回収する。
        own(termId, { token, file, id: record.id });
      } finally { settleCreatedPane(termId); }
      try {
        onPane({ token, termId });
        atomicWrite(file, JSON.stringify({ ...record, token }));
        atomicWrite(file + '.result', JSON.stringify({ token, exited: true, reason: record.reason, conversationId: record.conversationId }));
        const p = getPty(termId);
        if (p?.isTmuxPane) p.setResidentToken(token);
        return { token, termId };
      } catch (error) {
        await discardOwnedPane({ termId, token }, error);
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
      if (!owner || owner.unverified || !isValidConversationId(conversationId)) return;
      // 復元時にも起動票の古い ID へ戻らないよう同期する。
      const config = readPrivateJson(owner.file);
      atomicWrite(owner.file, JSON.stringify({ ...config, conversationId }));
      runtime?.rememberConversation(owner.id, owner.token, conversationId);
    },
    setRuntime(value) { runtime = value; },
    owns: id => owners.has(String(id)),
    // 入口の資格情報から、いまの常駐ペインを引く。持ち主のトークンが今の起動のものと一致するときだけ（停止・起動し直し・定義の削除・会話の切り替えのあとは null）。
    paneOf({ residentId, ownerToken }) {
      for (const [termId, owner] of owners) {
        if (owner.unverified || owner.id !== residentId || owner.token !== ownerToken || !getPty(termId)) continue;
        // ランナーが CLI の終了を記録した起動は、ペインと持ち主のトークンが残っていても使えない。
        // 読めた内容が不正な起動は、受け付けない。まだ書かれていない・開けないときは、次の行からの判定に任せる。
        const read = readResult(owner);
        const result = read.value || null; const invalid = read.invalid === true;
        // 生存確認の印がある起動は、最後の確認が true の間だけ受け付ける。起動結果を確かめられないか、終了の記録があれば受け付けを止め、次の生存確認が true になれば戻す。
        if (owner.live !== undefined) {
          if (!result || result.exited) suspendAccess(owner, termId);
          if (!owner.live) return null;
        } else if (invalid || result?.exited) return null;
        return termId;
      }
      return null;
    },
    notify(state) { send('resident-agents:changed', state); },
  };
}
module.exports = { createResidentAdapter, isResidentPane, handOffPanes, validateTicket, validateResult };
