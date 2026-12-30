'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isValidConversationId, isValidModelForEngine } = require('../renderer/claudeModel');
const RESTRICTION_VERSION = 2;
const { SERVER_NAME, TOOLS } = require('./residentPaneMcp');

function agentKey(id) {
  if (typeof id !== 'string' || !id) throw new Error('invalid resident id');
  return createHash('sha256').update(id).digest('hex');
}

// 利用者の ID をパスに使わず、実体の専用ディレクトリだけに記録する。
function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('unsafe resident directory');
  fs.chmodSync(directory, 0o700);
}

function atomicWrite(file, text) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    try { fs.writeFileSync(descriptor, text); } finally { fs.closeSync(descriptor); }
    fs.renameSync(temporary, file);
  } finally {
    if (created) fs.rmSync(temporary, { force: true });
  }
}

// onOpen は、ファイルを開けた直後（中身の確認・解析の前）に呼ぶ。
function readPrivateJson(file, maxBytes = 65536, onOpen = () => {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    onOpen();
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid())) throw new Error('unsafe resident launch file');
    const buffer = Buffer.alloc(maxBytes + 1);
    const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (count > maxBytes) throw new Error('Resident launch file too large');
    return JSON.parse(buffer.subarray(0, count).toString('utf8'));
  } finally { fs.closeSync(fd); }
}

// 引き継ぎ（#731）の任意項目。不正な値は異常にせず、その項目だけ捨てる。
function sanitizeHandoff(value) {
  const out = {};
  const handoff = value.handoff;
  if (handoff && typeof handoff === 'object' && ['summarizing', 'switching'].includes(handoff.phase) && isValidConversationId(handoff.requestId)
    && (handoff.previousConversationId === null || isValidConversationId(handoff.previousConversationId)) && Number.isFinite(handoff.startedAt)) {
    out.handoff = { phase: handoff.phase, requestId: handoff.requestId, previousConversationId: handoff.previousConversationId, startedAt: handoff.startedAt };
    // 段階 2/2 の復旧に使う項目: 候補の起動票のトークン・候補の会話 ID・元の会話へ戻している途中の印。旧 CLI を終了する前に保存する。
    if (handoff.phase === 'switching') {
      if (isValidConversationId(handoff.candidateToken)) out.handoff.candidateToken = handoff.candidateToken;
      if (isValidConversationId(handoff.candidateId)) out.handoff.candidateId = handoff.candidateId;
      if (isValidConversationId(handoff.terminatingToken)) out.handoff.terminatingToken = handoff.terminatingToken; // 終了を始めた旧 CLI の起動票のトークン（終了したか分からない間、入力先を固定する根拠）。
      if (typeof handoff.candidateDefinitionHash === 'string' && /^[a-f0-9]{64}$/.test(handoff.candidateDefinitionHash)) out.handoff.candidateDefinitionHash = handoff.candidateDefinitionHash; // 候補が使う定義の指紋（復元時に、いまの定義と照合する）。
      if (handoff.rollback === true) out.handoff.rollback = true;
      if (isValidConversationId(handoff.rollbackToken)) out.handoff.rollbackToken = handoff.rollbackToken; // 元の会話を開き直した起動票のトークン。その CLI の生存を確かめて復旧を終える。
    }
  }
  if (Number.isSafeInteger(value.handoffFailures) && value.handoffFailures > 0 && value.handoffFailures <= 3) out.handoffFailures = value.handoffFailures;
  if (Number.isFinite(value.handoffRetryAt) && value.handoffRetryAt > 0) out.handoffRetryAt = value.handoffRetryAt;
  if (['done', 'cancelled', 'failed', 'halted'].includes(value.handoffNotice)) out.handoffNotice = value.handoffNotice;
  // 要点の依頼が入力欄に残っているか未確認の印。案内の表示とは別に、貼り付けの直前から、受理か除去を確かめるまで保つ（CLI の世代はトークンで見分ける）。
  const pending = value.handoffRequestPending;
  if (pending && typeof pending === 'object' && isValidConversationId(pending.requestId)) {
    out.handoffRequestPending = { requestId: pending.requestId, ...(isValidConversationId(pending.token) ? { token: pending.token } : {}), ...(Number.isFinite(pending.at) && pending.at > 0 ? { at: pending.at } : {}) };
  }
  if (Number.isFinite(value.handoffNoticeAt) && value.handoffNoticeAt > 0) out.handoffNoticeAt = value.handoffNoticeAt;
  if (value.handoffHalted === true) out.handoffHalted = true;
  // 引き継いだ直後の測定待ち・止めた理由は、対象の会話 ID にひも付ける（アプリの再起動をまたいでも、別の会話には効かせない）。
  if (value.handoffGuardId !== undefined && isValidConversationId(value.handoffGuardId)) out.handoffGuardId = value.handoffGuardId;
  if (value.handoffHaltedId !== undefined && isValidConversationId(value.handoffHaltedId)) out.handoffHaltedId = value.handoffHaltedId;
  // 引き継ぎを取りやめたあとも、停止・編集で外す候補の会話の起動票のトークン。候補の CLI が終了するまで保つ（再起動をまたいでも、その会話の ID を元の会話の ID にしない）。
  if (Array.isArray(value.discardedTokens)) {
    const tokens = [...new Set(value.discardedTokens.filter(token => isValidConversationId(token)))].slice(-4);
    if (tokens.length) { out.discardedTokens = tokens; if (value.discardedGone === true) out.discardedGone = true; }
  }
  if (value.handoffSummaryId !== undefined && isValidConversationId(value.handoffSummaryId)) out.handoffSummaryId = value.handoffSummaryId;
  return out;
}

// 切り替える前の会話（#839）の任意項目。形が不正なら、記録全体は使い、この項目だけを捨てる。
function sanitizePreviousConversation(value) {
  const kept = value.previousConversation;
  if (!kept || typeof kept !== 'object' || !['claude', 'codex'].includes(kept.engine) || !isValidConversationId(kept.conversationId)
    || (kept.cwd !== undefined && !isSafePath(kept.cwd))) return {};
  return { previousConversation: { engine: kept.engine, conversationId: kept.conversationId, ...(kept.cwd ? { cwd: kept.cwd } : {}) } };
}

// Codex の停止の前に取り直した会話 ID の印。起動結果が staleResultId のままの間は、記録の会話 ID を使う（起動の持ち主のトークンと組）。
// 形が不正なら、記録全体は使い、この項目だけを捨てる。
function sanitizeCodexRefresh(value) {
  const mark = value.codexRefresh;
  if (!mark || typeof mark !== 'object' || !isValidConversationId(mark.ownerToken)
    || !(mark.staleResultId === null || isValidConversationId(mark.staleResultId))) return {};
  return { codexRefresh: { ownerToken: mark.ownerToken, staleResultId: mark.staleResultId } };
}

// 起動結果の会話 ID が、取り直しより前の値のままか。
function isStaleResult(record, token, resultId) {
  const mark = record?.codexRefresh;
  return !!mark && mark.ownerToken === token && (resultId ?? null) === mark.staleResultId;
}

/**
 * 起動の最新の会話 ID を選ぶ。復元・生存確認・消えたペインの回収・停止のすべてで、この関数の規則を使う。
 * record は記録の会話をその起動に使えないときは null、ticket は起動票、result は起動結果（読めないときは null）。
 *  - Claude: 起動票の ID（通知で更新する）→ 記録の ID → 起動結果。
 *  - Codex: 起動結果（取り直しより前の値のままなら使わない）→ 記録の ID。
 */
function selectConversationId({ engine, token, record, ticket, result }) {
  const launched = ticket?.conversationId || ticket?.sessionId || null;
  if (engine === 'claude') return ticket?.conversationId || record?.conversationId || result?.conversationId || launched;
  const observed = result && !isStaleResult(record, token, result.conversationId) ? result.conversationId : null;
  return observed || record?.conversationId || launched;
}

function validateRecord(value, id) {
  if (!value || value.version !== 1 || value.id !== id || !['claude', 'codex'].includes(value.engine)
    || typeof value.stopped !== 'boolean' || !['starting', 'running', 'stopped', 'error'].includes(value.status)
    || !(value.termId === null || (typeof value.termId === 'string' && /^\d+$/.test(value.termId)))
    || !(value.conversationId === null || isValidConversationId(value.conversationId))
    || !Number.isSafeInteger(value.failures) || value.failures < 0 || value.failures > 3
    || (value.ownerToken !== undefined && !isValidConversationId(value.ownerToken))
    || (value.cwd !== undefined && (typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd) || /[\x00-\x1f\x7f]/.test(value.cwd)))
    || (value.reason !== undefined && typeof value.reason !== 'string')
    || typeof value.error !== 'string' || typeof value.definitionHash !== 'string') throw new Error('invalid resident record');
  return { version: 1, id, engine: value.engine, stopped: value.stopped, status: value.status,
    termId: value.termId, conversationId: value.conversationId, failures: value.failures,
    ...(value.cwd ? { cwd: value.cwd } : {}), ...(value.reason ? { reason: value.reason } : {}),
    error: value.error, definitionHash: value.definitionHash, ...(value.ownerToken ? { ownerToken: value.ownerToken } : {}), ...(isValidConversationId(value.countedOwnerToken) ? { countedOwnerToken: value.countedOwnerToken } : {}), ...(Number.isSafeInteger(value.stopCount) && value.stopCount > 0 ? { stopCount: value.stopCount } : {}), ...sanitizePreviousConversation(value), ...sanitizeCodexRefresh(value),
    ...sanitizeHandoff(value), ...(value.discarding === true ? { discarding: true, ...(value.removedInApp === true ? { removedInApp: true } : {}) } : {}) };
}

/** 常駐状態と起動指示を、定義ファイルとは別に保存する。 */
function createResidentFiles(dataDirectory) {
  const directory = path.join(dataDirectory, 'resident-agents');
  function files(id) {
    privateDirectory(directory);
    const key = agentKey(id);
    return { state: path.join(directory, `${key}.json`), instructions: path.join(directory, `${key}.md`), pending: path.join(directory, `${key}.pending`) };
  }
  const removeLaunchNames = id => {
    const prefix = agentKey(id) + '-';
    for (const name of fs.readdirSync(directory)) {
      if (name.startsWith(prefix) && /^[a-f0-9-]+(?:\.launch(?:\.result|\.log|\.access)?|\.handoff)$/.test(name)) fs.rmSync(path.join(directory, name), { force: true });
    }
  };
  return {
    list() {
      privateDirectory(directory);
      const records = [];
      for (const name of fs.readdirSync(directory)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        try {
          const value = readPrivateJson(path.join(directory, name));
          if (agentKey(value.id) + '.json' === name) records.push(this.read(value.id));
        } catch (error) { console.warn('Resident record skipped:', name, error.message); }
      }
      return records;
    },
    read(id) {
      const file = files(id).state;
      let descriptor;
      try {
        descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.size > 65536
          || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) throw new Error('unsafe resident record');
        // 読み込み中にファイルが成長してもメモリ使用量を制限する。
        const buffer = Buffer.alloc(65537);
        let length = 0;
        while (length < buffer.length) {
          const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
          if (!count) break;
          length += count;
        }
        if (length > 65536) throw new Error('resident record too large');
        return validateRecord(JSON.parse(buffer.subarray(0, length).toString('utf8')), id);
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
      }
    },
    save(value) { atomicWrite(files(value.id).state, JSON.stringify(validateRecord(value, value.id)) + '\n'); },
    writeInstructions(id, text) {
      const file = files(id).instructions;
      atomicWrite(file, text);
      return file;
    },
    remove(id) {
      const paths = files(id);
      for (const file of Object.values(paths)) fs.rmSync(file, { force: true });
      removeLaunchNames(id);
    },
    // 運用記録だけを消す。片付けの印を消す操作を、失敗しうる操作の最後の 1 つにするために使う。
    removeState(id) { fs.rmSync(files(id).state, { force: true }); },
    // 運用記録を残して、預かった文・起動票・指示ファイル・要点を消す。確定した手放しの片付けで、印の付いた記録を最後に扱うために使う。
    removeLeftovers(id) {
      const paths = files(id);
      fs.rmSync(paths.pending, { force: true });
      removeLaunchNames(id);
      fs.rmSync(paths.instructions, { force: true });
    },
  };
}

// 常駐エージェントへ渡す、ほかのペインの入口（#732）の設定。起動引数だけで渡し、利用者の ~/.claude・~/.codex の設定ファイルは書き換えない。
// 許可するのは入口のツールだけ（Claude Code は --allowedTools、Codex はそのツールの approval_mode）。組み込みツールの制限は buildResidentArguments が必ず付ける。
// 可変長の引数（--allowedTools・--mcp-config）が後ろの位置引数（最初の発言）を飲み込まないよう、Claude Code では必ず `=` の形で 1 つの値として渡す。
function isSafePath(value) { return typeof value === 'string' && path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value); }
function paneAccessArguments(engine, paneAccess) {
  if (!paneAccess || ![paneAccess.command, paneAccess.script, paneAccess.accessFile].every(isSafePath)) throw new Error('invalid resident pane access');
  const server = { command: paneAccess.command, args: [paneAccess.script, paneAccess.accessFile], env: { ELECTRON_RUN_AS_NODE: '1' } };
  if (engine === 'claude') {
    return [`--mcp-config=${JSON.stringify({ mcpServers: { [SERVER_NAME]: server } })}`, `--allowedTools=${TOOLS.map(tool => `mcp__${SERVER_NAME}__${tool.name}`).join(',')}`];
  }
  const key = `mcp_servers.${SERVER_NAME}`;
  const args = ['-c', `${key}.command=${JSON.stringify(server.command)}`, '-c', `${key}.args=${JSON.stringify(server.args)}`, '-c', `${key}.env={ELECTRON_RUN_AS_NODE=${JSON.stringify('1')}}`];
  for (const tool of TOOLS) args.push('-c', `${key}.tools.${tool.name}.approval_mode="approve"`);
  return args;
}

/** Codex の起動前確認と本体に渡す権限設定を作る。 */
function codexPermissionArguments({ instructionsFile, permissionProfile }) {
  if (typeof permissionProfile !== 'string' || permissionProfile.length !== 45 || !/^vkt_resident_[a-f0-9]{32}$/.test(permissionProfile)) throw new Error('invalid resident permission profile');
  if (typeof instructionsFile !== 'string' || !path.isAbsolute(instructionsFile) || /[\x00-\x1f\x7f]/.test(instructionsFile)) throw new Error('invalid instructions path');
  const deniedPath = path.join(path.dirname(instructionsFile), '.codex-resident-denied');
  return ['-c', `default_permissions=${JSON.stringify(permissionProfile)}`, '-c',
    `permissions={${permissionProfile}={filesystem={":root"="read",${JSON.stringify(deniedPath)}="deny"},network={enabled=false}}}`,
    '-c', 'approval_policy="never"'];
}

/** シェル文字列へ内容を埋め込まず、spawn に渡す引数配列を作る。 */
function buildResidentArguments({ engine, model, instructionsFile, conversationId = null,
  sessionId, defaultModel, definitionChanged = false, supportsSnapshot = false, paneAccess = null,
  backgroundWorkSettingsPath = null, handoffFile = null, permissionProfile }) {
  if (!['claude', 'codex'].includes(engine) || typeof model !== 'string' || (model && !isValidModelForEngine(engine, model))) throw new Error('invalid resident engine/model');
  if (conversationId !== null && !isValidConversationId(conversationId)) throw new Error('invalid resident conversation');
  let selectedModel = model;
  // モデル省略の resume は以前のモデルを引き継ぐため、解決済みの既定値を明示する。
  if (conversationId && !selectedModel) {
    selectedModel = defaultModel;
    if (!isValidModelForEngine(engine, selectedModel)) throw new Error('resident default model unresolved');
  }
  const args = selectedModel ? ['--model', selectedModel] : [];
  if (engine === 'claude') {
    if (!supportsSnapshot) throw Object.assign(new Error('Claude Code を最新版に更新してから、アプリを起動し直してください。'), { reason: 'claude-outdated' });
    if (typeof instructionsFile !== 'string' || !path.isAbsolute(instructionsFile) || /[\x00-\x1f\x7f]/.test(instructionsFile)) throw new Error('invalid instructions path');
    // 許可設定では復活できないよう、組み込みツール自体を除く。MCP の遅延検索と質問は残す。
    args.push('--tools=Read,Glob,Grep,WebFetch,WebSearch,AskUserQuestion,ToolSearch');
    args.push('--system-prompt-snapshot', 'off', '--append-system-prompt-file', instructionsFile);
    if (paneAccess) args.push(...paneAccessArguments(engine, paneAccess));
    if (conversationId) args.push('--resume', conversationId);
    else {
      if (!isValidConversationId(sessionId)) throw new Error('invalid resident session');
      args.push('--session-id', sessionId);
    }
  } else {
    if (typeof instructionsFile !== 'string' || !path.isAbsolute(instructionsFile) || /[\x00-\x1f\x7f]/.test(instructionsFile)) throw new Error('invalid instructions path');
    const directive = `Your role definition is in ${JSON.stringify(instructionsFile)}. Read it before the first response, after compaction, and when notified of an update. Follow its latest contents; they supersede any older role definition in conversation history.`;
    args.push('-c', `developer_instructions=${JSON.stringify(directive)}`);
    if (paneAccess) args.push(...paneAccessArguments(engine, paneAccess));
    if (conversationId) {
      args.unshift('resume', conversationId);
    }
  }
  // resume の位置引数より後でも効く CLI オプションを最後に固定する。
  if (engine === 'codex') {
    args.push(...codexPermissionArguments({ instructionsFile, permissionProfile }));
  }
  if (engine === 'codex') args.push('--ask-for-approval', 'never',
    '-c', 'agents.enabled=false', '--disable', 'multi_agent', '--disable', 'multi_agent_v2');
  if (engine === 'codex') args.push('--no-daemon');
  if (engine === 'claude') {
    if (backgroundWorkSettingsPath && !isSafePath(backgroundWorkSettingsPath)) throw new Error('invalid resident settings path');
    // SessionStart による会話追跡と statusline を含む、アプリが準備した設定を渡す。
    if (backgroundWorkSettingsPath) args.push('--settings', backgroundWorkSettingsPath);
  }
  if (engine === 'codex' && conversationId && definitionChanged) args.push('The role definition file has been updated. Read it again now and follow its latest contents.');
  if (handoffFile !== null) {
    if (!isSafePath(handoffFile) || !handoffFile.endsWith('.handoff')) throw new Error('invalid handoff file');
    args.push(require('./residentHandoffPolicy').firstMessageText(handoffFile));
  }
  return args;
}

/** フォルダがあり、そこで CLI を起動できる（入れる）か。 */
function isEnterableFolder(folder) {
  try {
    if (!fs.statSync(folder).isDirectory()) return false;
    fs.accessSync(folder, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

/** 検索で決めた実パスが、いまも同じ実体を指し、そこで CLI を起動できるか。 */
function isResumableFolder(folder) {
  try { return isEnterableFolder(folder) && fs.realpathSync(folder) === folder; } catch { return false; }
}

module.exports = { isResumableFolder, isEnterableFolder, codexPermissionArguments, RESTRICTION_VERSION, agentKey, createResidentFiles, buildResidentArguments, atomicWrite, privateDirectory, readPrivateJson, validateRecord, isStaleResult, selectConversationId };
