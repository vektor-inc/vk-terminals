'use strict';

// 組み込み用の入口（embedded.js の start(options)）から渡される起動オプションの
// 検証と、main.js が使う各種の解決（表示名・資源の置き場所・更新方針・設定の置き場所）。
// Electron に依存しない純粋な関数だけを置き、tests/runtimeOptions.test.js で検証する。

const fs = require('fs');
const path = require('path');

const DEFAULT_APP_TITLE = 'VK Terminals';
const APP_TITLE_ENV_KEY = 'VK_TERMINALS_APP_TITLE';
const SETTINGS_DESCRIPTOR_ENV_KEY = 'VK_TERMINALS_SETTINGS';

// embedded.js の start() が main.js を require する直前に 1 度だけ書き込む。
// electron . で起動した場合は null のまま（従来どおりの挙動）。
let storedEmbeddedOptions = null;

// セットアップ用ペインの最初のプロンプト（スキル名）として受け付ける形。claude '<prompt>' の
// 引数としてシェルへ渡るため、この形以外（空白・引用符・記号）は一切通さない。
const SETUP_PROMPT_PATTERN = /^\/[a-z0-9-]+$/;

/** セットアップ用ペインの最初のプロンプトとして安全な形か。 */
function isSetupPrompt(value) {
  return typeof value === 'string' && SETUP_PROMPT_PATTERN.test(value);
}

/** 実在するフォルダの絶対パスか。 */
function isExistingAbsoluteDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return false;
  try {
    return fs.statSync(value).isDirectory();
  } catch (_e) {
    return false;
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * 組み込み用の入口に渡されたオプションを検証して正規化する。
 * 不明なキーは捨てる。型が違うものは黙って無視せず例外にする（呼び出し側の設定ミスを早く知らせるため）。
 * @param {object} [raw] { appTitle, resourceRoot, selfUpdate, settingsDescriptorPath, singleInstance, getSetupStatus, setupPane, setupShell, help, getHelpStatus, internalBrowserCookieEncryption }
 * @returns {{ appTitle: string|null, resourceRoot: string|null, selfUpdate: boolean|null, settingsDescriptorPath: string|null, singleInstance: boolean, internalBrowserCookieEncryption: boolean, help: object|null, getHelpStatus: Function|null, getSetupStatus: Function|null, setupPane: { cwd: string, prompt: string }|null, setupShell: { command: string, cwd: string|null }|null }}
 */
function normalizeEmbeddedOptions(raw) {
  const options = raw == null ? {} : raw;
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('embedded options must be an object');
  }

  if (options.appTitle != null && nonEmptyString(options.appTitle) === null) {
    throw new TypeError('embedded options: appTitle must be a non-empty string');
  }
  if (options.resourceRoot != null) {
    const root = nonEmptyString(options.resourceRoot);
    if (root === null || !path.isAbsolute(root)) {
      throw new TypeError('embedded options: resourceRoot must be an absolute path');
    }
  }
  if (options.settingsDescriptorPath != null) {
    const p = nonEmptyString(options.settingsDescriptorPath);
    if (p === null || !path.isAbsolute(p)) {
      throw new TypeError('embedded options: settingsDescriptorPath must be an absolute path');
    }
  }
  for (const key of ['selfUpdate', 'singleInstance']) {
    if (options[key] != null && typeof options[key] !== 'boolean') {
      throw new TypeError(`embedded options: ${key} must be a boolean`);
    }
  }
  // null も型違いとして扱う（指定の誤りで、保存し直しが実行されないまま起動しないように）。
  if (options.internalBrowserCookieEncryption !== undefined && typeof options.internalBrowserCookieEncryption !== 'boolean') {
    throw new TypeError('embedded options: internalBrowserCookieEncryption must be a boolean');
  }
  // 保存し直しは、同じ保存領域を 1 つのプロセスだけが使う状態で行う。
  if (options.internalBrowserCookieEncryption === true && options.singleInstance === false) {
    throw new TypeError('embedded options: internalBrowserCookieEncryption requires singleInstance');
  }
  if (options.paneHolder != null && options.paneHolder !== 'tmux') {
    throw new TypeError('embedded options: paneHolder must be tmux');
  }
  for (const name of ['tmuxPath', 'verifyPaneHolder', 'paneHolderWarning', 'paneHolderFallback', 'onPaneHolderError', 'tmuxEnv']) {
    if (options[name] != null && options.paneHolder !== 'tmux') throw new TypeError(`embedded options: ${name} requires paneHolder tmux`);
  }
  if (options.tmuxPath != null) {
    if (options.paneHolder !== 'tmux') throw new TypeError('embedded options: tmuxPath requires paneHolder tmux');
    if (typeof options.tmuxPath !== 'string' || !path.isAbsolute(options.tmuxPath)) throw new TypeError('embedded options: tmuxPath must be an absolute path');
    try {
      const stat = fs.lstatSync(options.tmuxPath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular file');
      fs.accessSync(options.tmuxPath, fs.constants.X_OK);
    } catch (_) { throw new TypeError('embedded options: tmuxPath must be an executable regular file'); }
  }
  if (options.verifyPaneHolder != null && typeof options.verifyPaneHolder !== 'function') throw new TypeError('embedded options: verifyPaneHolder must be a function');
  if (options.paneHolderWarning != null && (typeof options.paneHolderWarning !== 'string' || !options.paneHolderWarning.trim())) throw new TypeError('embedded options: paneHolderWarning must be a non-empty string');
  if (options.paneHolderFallback != null && !['node-pty', 'error'].includes(options.paneHolderFallback)) throw new TypeError('embedded options: paneHolderFallback must be node-pty or error');
  if (options.onPaneHolderError != null && typeof options.onPaneHolderError !== 'function') throw new TypeError('embedded options: onPaneHolderError must be a function');
  const tmuxEnv = options.tmuxEnv || {};
  if (typeof tmuxEnv !== 'object' || Array.isArray(tmuxEnv)) throw new TypeError('embedded options: tmuxEnv must be an object');
  for (const [key, value] of Object.entries(tmuxEnv)) {
    if (!['TERMINFO', 'TERMINFO_DIRS'].includes(key) || typeof value !== 'string' || /[\0\r\n]/.test(value)) throw new TypeError('embedded options: invalid tmuxEnv');
  }

  // セットアップ状況の一覧（issue #456）。確認する関数とセットアップ用ペインの指定は必ず対で渡す
  // （片方だけだと「一覧は出るが始められない」「始められるが状況が見えない」状態になるため）。
  if (options.getSetupStatus != null && typeof options.getSetupStatus !== 'function') {
    throw new TypeError('embedded options: getSetupStatus must be a function');
  }
  let setupPane = null;
  if (options.setupPane != null) {
    const pane = options.setupPane;
    if (typeof pane !== 'object' || Array.isArray(pane)) {
      throw new TypeError('embedded options: setupPane must be an object');
    }
    if (!isExistingAbsoluteDirectory(pane.cwd)) {
      throw new TypeError('embedded options: setupPane.cwd must be an existing absolute directory');
    }
    if (!isSetupPrompt(pane.prompt)) {
      throw new TypeError('embedded options: setupPane.prompt must match /^\\/[a-z0-9-]+$/');
    }
    setupPane = { cwd: pane.cwd, prompt: pane.prompt };
  }
  if ((options.getSetupStatus != null) !== (setupPane !== null)) {
    throw new TypeError('embedded options: getSetupStatus and setupPane must be given together');
  }
  let setupShell = null;
  if (options.setupShell !== undefined) {
    const shell = options.setupShell;
    if (!shell || typeof shell !== 'object' || Array.isArray(shell)) throw new TypeError('embedded options: setupShell must be an object');
    if (typeof shell.command !== 'string' || !shell.command.trim() || shell.command.length > 1000 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(shell.command)) {
      throw new TypeError('embedded options: setupShell.command must be a non-empty single-line command of at most 1000 characters');
    }
    if (shell.cwd !== undefined && !isExistingAbsoluteDirectory(shell.cwd)) throw new TypeError('embedded options: setupShell.cwd must be an existing absolute directory');
    setupShell = { command: shell.command, cwd: shell.cwd || null };
  }

  const { normalizeHelpFeature } = require('./helpFeature');
  const help = normalizeHelpFeature(options.help, options.getHelpStatus);
  return {
    help,
    getHelpStatus: help ? options.getHelpStatus : null,
    appTitle: nonEmptyString(options.appTitle),
    resourceRoot: nonEmptyString(options.resourceRoot),
    // null は「未指定」。未指定のときの既定は shouldSelfUpdate() が決める。
    selfUpdate: typeof options.selfUpdate === 'boolean' ? options.selfUpdate : null,
    settingsDescriptorPath: nonEmptyString(options.settingsDescriptorPath),
    // 組み込み用の入口から起動したときは既定で二重起動を防ぐ。
    singleInstance: options.singleInstance !== false,
    internalBrowserCookieEncryption: options.internalBrowserCookieEncryption === true,
    getSetupStatus: options.getSetupStatus != null ? options.getSetupStatus : null,
    setupPane,
    setupShell,
    paneHolder: options.paneHolder || null,
    tmuxPath: options.tmuxPath || null,
    verifyPaneHolder: options.verifyPaneHolder || null,
    paneHolderWarning: options.paneHolderWarning || '前回のペインを確認できなかったため、表示していません。ペインは裏で動いたままです。',
    paneHolderFallback: options.paneHolderFallback || 'node-pty',
    onPaneHolderError: options.onPaneHolderError || null,
    tmuxEnv: { ...tmuxEnv },
  };
}

function resolvePaneHolder({ argv = [], embedded = null, warn = () => {} } = {}) {
  const arg = argv.find(value => value.startsWith('--pane-holder='));
  if (argv.includes('--pane-holder')) warn('Invalid pane holder: --pane-holder requires =tmux');
  if (arg && arg !== '--pane-holder=tmux') warn(`Invalid pane holder: ${arg}`);
  return (embedded?.paneHolder === 'tmux' || arg === '--pane-holder=tmux') ? 'tmux' : null;
}

function setEmbeddedOptions(raw) {
  storedEmbeddedOptions = normalizeEmbeddedOptions(raw);
  return storedEmbeddedOptions;
}

function getEmbeddedOptions() {
  return storedEmbeddedOptions;
}

// 終了の直前に待つ処理（相談ルームの保存と配達の結果の保存）。main.js が登録し、組み込みのホスト（embedded.js の prepareForExit）が呼ぶ。
let exitPreparer = null;
function setExitPreparer(preparer) {
  if (typeof preparer !== 'function') throw new TypeError('exit preparer must be a function');
  exitPreparer = preparer;
}
/** 終了の直前の待ち処理を行う。登録が無ければ（VK Terminals が起動していなければ）すぐに終わる。例外は返さない。 */
async function prepareForExit() {
  if (!exitPreparer) return;
  try { await exitPreparer(); } catch (_) { /* 終了を止めない */ }
}

/** テスト用。保存済みのオプションを消す。 */
function resetEmbeddedOptions() {
  storedEmbeddedOptions = null;
}

/** ウィンドウタイトル・ヘッダーの表示名。組み込みの指定 > 環境変数 > 既定。 */
function resolveAppTitle({ embedded = null, env = {} } = {}) {
  return (embedded && embedded.appTitle)
    || nonEmptyString(env[APP_TITLE_ENV_KEY])
    || DEFAULT_APP_TITLE;
}

/** renderer・アイコン・スプライト・設定スキーマ等の置き場所。未指定ならリポジトリ直下（main.js のあるフォルダ）。 */
function resolveResourceRoot({ embedded = null, defaultRoot } = {}) {
  return (embedded && embedded.resourceRoot) || defaultRoot;
}

/** アプリにまとめられて動いているか（読み取り専用の置き場所で動いている前提）。 */
function isBundledRun({ isPackaged = false, embedded = null } = {}) {
  return isPackaged === true || embedded !== null;
}

/**
 * git fetch / pull による自己更新を行うか。
 * パッケージ化されている場合は、組み込み側が selfUpdate: true と言っても行わない
 * （読み取り専用のアプリ内で git pull を走らせて署名を壊さないため）。
 */
function shouldSelfUpdate({ isPackaged = false, embedded = null } = {}) {
  if (isPackaged === true) return false;
  if (embedded && embedded.selfUpdate !== null) return embedded.selfUpdate;
  // 組み込み用の入口から更新方針を明示されなかった場合も、アプリの一部として動くので更新しない。
  if (embedded) return false;
  return true;
}

/** 二重起動を検知して知らせるか。electron . （開発・zip 版）は従来どおり検知しない。 */
function shouldGuardAlreadyRunning({ isPackaged = false, embedded = null } = {}) {
  if (embedded) return embedded.singleInstance;
  return isPackaged === true;
}

/**
 * セットアップ状況の一覧を出すための部品。組み込みのオプションに無ければ null
 * （electron . ・zip 版。null のとき main.js は IPC も画面の要素も作らない）。
 * @returns {{ getSetupStatus: Function, setupPane: { cwd: string, prompt: string } }|null}
 */
function resolveSetupFeature({ embedded = null } = {}) {
  if (!embedded || typeof embedded.getSetupStatus !== 'function' || !embedded.setupPane) return null;
  return { getSetupStatus: embedded.getSetupStatus, setupPane: embedded.setupPane };
}

/** 設定ディスクリプタのパス。組み込みの指定 > 環境変数。無ければ null。 */
function resolveSettingsDescriptorPath({ embedded = null, env = {} } = {}) {
  return (embedded && embedded.settingsDescriptorPath)
    || nonEmptyString(env[SETTINGS_DESCRIPTOR_ENV_KEY])
    || null;
}

/**
 * config.json の探索候補（優先順）。loadUserConfig と API トークンの保存先解決が共有する。
 * アプリにまとめられた起動では、同梱の資源側 config.json（配布物の一部）を設定として読まない。
 */
function listUserConfigCandidatePaths({ dataDir, resourceRoot, homeDir, bundled }) {
  const candidates = [path.join(dataDir, 'config.json')];
  if (!bundled) candidates.push(path.join(resourceRoot, 'config.json'));
  candidates.push(path.join(homeDir, '.claude', 'terminals-config.json')); // 後方互換
  return candidates;
}

/**
 * VK Terminals 自身の config.json の保存先。
 * 既存の候補があればそれを使う。無いときの新規作成先は、資源の置き場所が読み取り専用なら
 * 書き込める dataDir 側にする（ASAR 内・署名済みアプリ内へは書けないため）。
 */
function pickOwnConfigTargetPath({ existsSync, dataDir, resourceRoot, resourceRootWritable }) {
  const dataDirConfig = path.join(dataDir, 'config.json');
  const resourceRootConfig = path.join(resourceRoot, 'config.json');
  if (existsSync(dataDirConfig)) return dataDirConfig;
  // 読み取り専用の置き場所にある config.json は読むだけで、保存先にはしない。
  if (resourceRootWritable && existsSync(resourceRootConfig)) return resourceRootConfig;
  return resourceRootWritable ? resourceRootConfig : dataDirConfig;
}

module.exports = {
  DEFAULT_APP_TITLE,
  SETUP_PROMPT_PATTERN,
  isSetupPrompt,
  resolveSetupFeature,
  APP_TITLE_ENV_KEY,
  SETTINGS_DESCRIPTOR_ENV_KEY,
  normalizeEmbeddedOptions,
  resolvePaneHolder,
  setEmbeddedOptions,
  getEmbeddedOptions,
  setExitPreparer,
  prepareForExit,
  resetEmbeddedOptions,
  resolveAppTitle,
  resolveResourceRoot,
  isBundledRun,
  shouldSelfUpdate,
  shouldGuardAlreadyRunning,
  resolveSettingsDescriptorPath,
  pickOwnConfigTargetPath,
  listUserConfigCandidatePaths,
};
