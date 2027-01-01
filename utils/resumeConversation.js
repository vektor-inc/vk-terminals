'use strict';
// 会話の再開（POST /api/restart-agent の resumeConversationId。issue #713）で、AI を止める前に
// 「その会話が再開できる場所にあるか」を確かめる処理と、Codex のタスク用ポリシー付き再開で
// 前の世代の会話ファイルを新しい専用 CODEX_HOME へ引き継ぐ処理。
//
// 設計の要点（崩さないこと）:
//   - 会話 ID は呼び出し側で UUID 形式に検証済みの値だけを受け取る。ここでもファイル名の組み立てに使うため、
//     形式を再確認して、パス区切りやワイルドカードが入る余地を残さない。
//   - 会話ファイルの探索は固定の形（Claude: projects/<作業フォルダ名>/<ID>.jsonl、Codex: sessions/YYYY/MM/DD/rollout-*-<ID>.jsonl）
//     だけを見る。シンボリックリンクは辿らない（Dirent / lstat で実体のファイルだけを対象にする）。会話の中身は読まない。
//   - Codex のタスク用ポリシー付き再開は、タスク専用 CODEX_HOME の sessions だけを探す（個人の会話は引き継がない）。
//     ポリシー無しの再開は、個人の CODEX_HOME の sessions だけを探す（再開先の CODEX_HOME と探す場所をそろえる）。
//   - 見つからなかったとき・作業フォルダが違うときは、新しい会話へ黙って切り替えず、理由つきで失敗を返す。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { MEMBER_HOME_NAME } = require('./codexTaskPolicy');
// 会話 ID の形式の正は起動コマンドを組み立てる側（renderer/claudeModel.js）に 1 つだけ持つ。
const { CONVERSATION_ID_PATTERN } = require('../renderer/claudeModel');

const SESSIONS_DIR_NAME = 'sessions';
// Claude Code が作業フォルダ名から作るフォルダ名の長さの上限（これを超えると末尾にハッシュが付く）。
const CLAUDE_PROJECT_DIR_NAME_MAX = 200;

/**
 * Claude Code が会話を置くフォルダ名（~/.claude/projects 直下）を、作業フォルダのパスから作る。
 * 英数字以外をすべて `-` に置き換える形で、`/Users/me/.app` は `-Users-me--app` になる。
 * @param {string} cwd 作業フォルダの絶対パス
 * @returns {string}
 */
function encodeClaudeProjectDirName(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * フォルダ名が、作業フォルダから作ったフォルダ名と同じものを指すか。
 * 上限を超える長い名前は、Claude Code が末尾にハッシュを付けるため、上限までの前方一致で見る。
 * @param {string} entryName ~/.claude/projects 直下のフォルダ名
 * @param {string} encoded encodeClaudeProjectDirName の結果
 * @returns {boolean}
 */
function isSameClaudeProjectDirName(entryName, encoded) {
  if (entryName === encoded) return true;
  return encoded.length > CLAUDE_PROJECT_DIR_NAME_MAX
    && entryName.startsWith(`${encoded.slice(0, CLAUDE_PROJECT_DIR_NAME_MAX)}-`);
}

/**
 * パスが実体のファイル（シンボリックリンクではない）か。
 * @param {string} filePath
 * @returns {Promise<boolean>}
 */
// 「無い」以外の理由で読めなかったことを知らせる。会話が無いのか、一時的に読めないのかを呼び出し側が区別するために使う。
function reportUnreadable(error, onUnreadable) {
  if (onUnreadable && !['ENOENT', 'ENOTDIR'].includes(error.code)) onUnreadable(error);
}

// リンクの先は読まない。先に通常のファイルが有るか、確かめられないときだけ知らせる（切れたリンクと、ファイルでないものは、無いものとする）。
async function reportLinkedFile(filePath, onUnreadable) {
  if (!onUnreadable) return;
  try {
    if ((await fs.promises.stat(filePath)).isFile()) onUnreadable();
  } catch (error) {
    reportUnreadable(error, onUnreadable);
  }
}

async function isRegularFile(filePath, onUnreadable) {
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) await reportLinkedFile(filePath, onUnreadable);
    return st.isFile() && !st.isSymbolicLink();
  } catch (error) {
    reportUnreadable(error, onUnreadable);
    return false;
  }
}

/**
 * Claude Code の会話が再開できる場所にあるかを確かめる。
 * `claude --resume` は作業フォルダに対応するフォルダの会話しか見ないため、cwd が分かるときは
 * そのフォルダにあることを要求し、別の作業フォルダにだけある場合は黙ってコピーせず失敗にする。
 * cwd を省略した再起動は今のペインの作業フォルダが分からないため、どこかのフォルダにあることだけを確かめる。
 * @param {{ conversationId: string, cwd?: string, claudeConfigDir: string }} params
 * @returns {Promise<{ ok: true } | { ok: false, status: number, error: string }>}
 */
async function locateClaudeConversation({ conversationId, cwd, claudeConfigDir, onUnreadable, isExpired = () => false }) {
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) return { ok: false, status: 400, error: 'invalid resumeConversationId' };
  const projectsDir = path.join(claudeConfigDir, 'projects');
  let entries;
  try {
    entries = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    reportUnreadable(error, onUnreadable);
    return { ok: false, status: 404, error: 'conversation not found' };
  }
  // cwd は指定どおりの名前と、シンボリックリンクを解決した実パスの両方で照らす（Claude Code が起動時に使うのはどちらかのため）。
  const candidates = new Set();
  if (cwd !== undefined) {
    candidates.add(encodeClaudeProjectDirName(cwd));
    try { candidates.add(encodeClaudeProjectDirName(await fs.promises.realpath(cwd))); } catch (_error) { /* cwd の実在確認は呼び出し側で済んでいる */ }
  }
  const isCandidate = (name) => [...candidates].some((encoded) => isSameClaudeProjectDirName(name, encoded));
  // 作業フォルダに対応する置き場を確かめられなかったか。別の置き場の分は、下の folder-mismatch の判定に使わない。
  let candidateUnreadable = false;
  const reporterFor = (name) => onUnreadable && ((error) => {
    if (isCandidate(name)) candidateUnreadable = true;
    onUnreadable(error);
  });
  // リンクの作業フォルダは会話の置き場にしない。この会話のファイルが先にあるものだけを知らせる。
  for (const entry of entries.filter((item) => item.isSymbolicLink())) {
    if (isExpired()) break;
    await reportLinkedFile(path.join(projectsDir, entry.name, `${conversationId}.jsonl`), reporterFor(entry.name));
  }
  const projectDirNames = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const holders = [];
  for (const name of projectDirNames) {
    if (isExpired()) break;
    if (await isRegularFile(path.join(projectsDir, name, `${conversationId}.jsonl`), reporterFor(name))) holders.push(name);
  }
  if (holders.length === 0) return { ok: false, status: 404, error: 'conversation not found' };
  if (cwd === undefined) return { ok: true };

  if (!holders.some(isCandidate)) {
    // 作業フォルダの置き場を確かめられない間は、別の置き場にしか無いと決めない。
    if (candidateUnreadable) return { ok: false, status: 404, error: 'conversation not found' };
    return { ok: false, status: 409, error: 'conversation belongs to a different working directory' };
  }
  return { ok: true };
}

/**
 * Codex の sessions フォルダ群から、会話 ID の rollout ファイルを探す（sessions/YYYY/MM/DD/rollout-<日時>-<ID>.jsonl）。
 * @param {string[]} sessionsDirs 探す sessions フォルダ（実パス）
 * @param {string} conversationId
 * @returns {Promise<{ sessionsDir: string, relativeDir: string[], fileName: string, filePath: string } | null>}
 */
async function findCodexRollout(sessionsDirs, conversationId, onUnreadable, { isExpired = () => false } = {}) {
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) return null;
  const fileNamePattern = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${conversationId}\\.jsonl$`);
  // リンクのフォルダは探さない。先にこの会話のファイル名があるかだけを確かめて知らせる。levels は下に残る月・日の階層の数。
  const probeLinkedDir = async (dir, levels) => {
    try {
      for (const name of await fs.promises.readdir(dir)) {
        if (levels && /^\d{2}$/.test(name)) await probeLinkedDir(path.join(dir, name), levels - 1);
        else if (!levels && fileNamePattern.test(name)) await reportLinkedFile(path.join(dir, name), onUnreadable);
      }
    } catch (error) {
      reportUnreadable(error, onUnreadable);
    }
  };
  // levels が null ならファイルを、数ならフォルダを列挙する。
  // 呼び出し側の期限を過ぎたら、残りのフォルダは読まない。
  const listNames = async (dir, test, levels = null) => {
    if (isExpired()) return [];
    const wantDirectory = levels !== null;
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of onUnreadable ? entries.filter((item) => item.isSymbolicLink() && test.test(item.name)) : []) {
        if (wantDirectory) await probeLinkedDir(path.join(dir, entry.name), levels);
        else await reportLinkedFile(path.join(dir, entry.name), onUnreadable);
      }
      return entries
        .filter((entry) => (wantDirectory ? entry.isDirectory() : entry.isFile()) && test.test(entry.name))
        .map((entry) => entry.name)
        .sort()
        .reverse();
    } catch (error) {
      reportUnreadable(error, onUnreadable);
      return [];
    }
  };
  for (const sessionsDir of sessionsDirs) {
    // 新しい日付から探す（再開する会話は直近のことが多い）。
    for (const year of await listNames(sessionsDir, /^\d{4}$/, 2)) {
      for (const month of await listNames(path.join(sessionsDir, year), /^\d{2}$/, 1)) {
        for (const day of await listNames(path.join(sessionsDir, year, month), /^\d{2}$/, 0)) {
          const dayDir = path.join(sessionsDir, year, month, day);
          const [fileName] = await listNames(dayDir, fileNamePattern);
          if (fileName) return { sessionsDir, relativeDir: [year, month, day], fileName, filePath: path.join(dayDir, fileName) };
        }
      }
    }
  }
  return null;
}

/**
 * Codex の会話が再開できる場所にあるかを確かめる。
 * @param {{ conversationId: string, taskPolicy: boolean, personalCodexHome: string, listTaskSessionDirs: () => Promise<string[]> }} params
 *   taskPolicy が true のときはタスク専用 CODEX_HOME の sessions（member 用を除く）だけ、false のときは個人の CODEX_HOME の sessions だけを探す。
 * @returns {Promise<{ ok: true, rollout: object } | { ok: false, status: number, error: string }>}
 */
async function locateCodexConversation({ conversationId, taskPolicy, personalCodexHome, listTaskSessionDirs, isExpired = () => false }) {
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) return { ok: false, status: 400, error: 'invalid resumeConversationId' };
  let dirs;
  if (taskPolicy) {
    try {
      dirs = (await listTaskSessionDirs()).filter((dir) => path.basename(path.dirname(dir)) !== MEMBER_HOME_NAME);
    } catch (_error) {
      dirs = [];
    }
  } else {
    dirs = [path.join(personalCodexHome, SESSIONS_DIR_NAME)];
  }
  const rollout = await findCodexRollout(dirs, conversationId, undefined, { isExpired });
  if (!rollout) return { ok: false, status: 404, error: 'conversation not found' };
  return { ok: true, rollout };
}

/**
 * 見つけた rollout を、新しい専用 CODEX_HOME の sessions へ複製する。
 * 呼ぶのは旧世代の AI を止めた後（書き込みが終わってから）にする。
 * 移動・リンクにはしない: 元の世代の会話を残し、専用 CODEX_HOME 同士の分離を保つため。
 * 元ファイルは開く時点でリンクを辿らず、開いた記述子が実体のファイルであることを確かめて、その記述子から読む。
 * 複製先は検証済みの年月日・ファイル名だけで組み立て、新規作成（既にあるファイルは上書きしない）・モード 0o600 で開く。
 * 読み書きは非同期で行い、要求の期限のタイマーを止めない（issue #843）。
 * @param {{ sessionsDir: string, filePath: string, relativeDir: string[], fileName: string }} rollout findCodexRollout の結果
 * @param {string} policyHome 新しい専用 CODEX_HOME（main.js が今作ったフォルダ）
 * @param {object} [fsImpl] テスト用
 * @param {{ isExpired?: () => boolean }} [options] true を返したら中断し、途中の複製を消す
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
async function copyRolloutIntoPolicyHome(rollout, policyHome, fsImpl = fs, { isExpired = () => false } = {}) {
  const failure = { ok: false, error: 'conversation could not be handed over' };
  let source = null;
  let targetHandle = null;
  let target = null;
  try {
    // 元ファイルの置き場が、探索で見つけた sessions/YYYY/MM/DD の実パスと一致することを確かめる。
    const expectedDir = path.join(rollout.sessionsDir, ...rollout.relativeDir);
    if (await fsImpl.promises.realpath(path.dirname(rollout.filePath)) !== expectedDir) return failure;
    const homeStat = await fsImpl.promises.lstat(policyHome);
    if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) return failure;

    source = await fsImpl.promises.open(rollout.filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!(await source.stat()).isFile()) return failure;

    const targetDir = path.join(policyHome, SESSIONS_DIR_NAME, ...rollout.relativeDir);
    await fsImpl.promises.mkdir(targetDir, { recursive: true, mode: 0o700 });
    const targetPath = path.join(targetDir, rollout.fileName);
    targetHandle = await fsImpl.promises.open(
      targetPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    target = targetPath;
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      if (isExpired()) throw new Error('expired');
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      let written = 0;
      while (written < bytesRead) written += (await targetHandle.write(buffer, written, bytesRead - written)).bytesWritten;
    }
    return { ok: true };
  } catch (_error) {
    // 途中まで書いた複製は残さない（複製先は今回新規に作ったファイルだけ）。
    if (target !== null) {
      try { await fsImpl.promises.unlink(target); } catch (_unlinkError) { /* 専用フォルダごと回収される */ }
    }
    return failure;
  } finally {
    if (source !== null) { try { await source.close(); } catch (_error) { /* 閉じられなくても結果は変わらない */ } }
    if (targetHandle !== null) { try { await targetHandle.close(); } catch (_error) { /* 同上 */ } }
  }
}

/**
 * Claude Code の設定フォルダ（CLAUDE_CONFIG_DIR、無ければ ~/.claude）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function resolveClaudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/**
 * 能力応答（GET /api/codex-task-capabilities）の capabilities.restartAgentResume。
 * 呼び出し側（VK Orchestrator）がこの機能の有無と使い方を判定するための値で、キーが無ければ未対応として扱う。
 * @returns {{ available: true, requestField: string, engines: string[], modelRequired: true, idFormat: string }}
 */
function describeRestartAgentResumeCapability() {
  return {
    available: true,
    requestField: 'resumeConversationId',
    engines: ['claude', 'codex'],
    modelRequired: true,
    idFormat: 'uuid',
  };
}

module.exports = {
  describeRestartAgentResumeCapability,
  encodeClaudeProjectDirName,
  isSameClaudeProjectDirName,
  locateClaudeConversation,
  findCodexRollout,
  locateCodexConversation,
  copyRolloutIntoPolicyHome,
  resolveClaudeConfigDir,
};
