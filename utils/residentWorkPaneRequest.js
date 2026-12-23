'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isValidEngine, isValidModelForEngine } = require('../renderer/claudeModel');
const { validateMessage } = require('./paneSend');

const { expandHomePath } = require('./openPathPolicy');

const KEYS = new Set(['cwd', 'engine', 'model', 'text', 'purpose', 'requestId']);
const REQUIRED = ['cwd', 'engine', 'text', 'purpose', 'requestId'];
const SINGLE_LINE = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u206f\ufeff]/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 許可する六つの引数だけを検査し、本文は既存の送信と同じ上限で受け付ける。 */
function validateWorkPaneRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !KEYS.has(key))
    || REQUIRED.some(key => !Object.hasOwn(value, key))) return null;
  const message = typeof value.text === 'string' ? validateMessage(Buffer.from(value.text, 'utf8')) : 'message-invalid';
  if (typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd) || SINGLE_LINE.test(value.cwd)
    || !isValidEngine(value.engine)
    || (value.model !== undefined && !isValidModelForEngine(value.engine, value.model))
    || typeof message === 'string'
    || typeof value.purpose !== 'string' || !value.purpose.trim() || Array.from(value.purpose).length > 80 || SINGLE_LINE.test(value.purpose)
    || typeof value.requestId !== 'string' || !ID.test(value.requestId)) return null;
  // 引数の順序や省略したモデルの表現が指紋を変えないよう、形を一つにそろえる。
  return { cwd: value.cwd, engine: value.engine, ...(value.model === undefined ? {} : { model: value.model }),
    text: message.text, purpose: value.purpose, requestId: value.requestId };
}

/** 設定全体を返さず、登録された検索先だけを上限付きで読む。読めない登録は使わない。 */
function readWorkspaceSearchPaths(file = path.join(os.homedir(), '.vk-agents', 'config.json')) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 1024 * 1024) return [];
    const buffer = Buffer.alloc(1024 * 1024 + 1);
    const count = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
    if (count > 1024 * 1024) return [];
    const paths = JSON.parse(buffer.subarray(0, count).toString('utf8'))?.workspace?.search_paths;
    return Array.isArray(paths) && paths.every(item => typeof item === 'string') ? paths.map(item => expandHomePath(item, os.homedir())) : [];
  } catch { return []; } // 設定の内容や解析エラーは、応答・ログへ出さない。
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function realDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || SINGLE_LINE.test(value)) return null;
  try {
    const real = fs.realpathSync(value);
    const stat = fs.statSync(real);
    return stat.isDirectory() ? { path: real, dev: stat.dev, ino: stat.ino } : null;
  } catch { return null; } // 無い・読めない登録は許可範囲に含めない。
}

/** パスの区切りで包含を判定する。これは起動時の実体固定の代わりにはならない。 */
function resolveWorkPaneDirectory(cwd, { searchPaths = [], newPaneStartupDir } = {}) {
  const roots = [...(Array.isArray(searchPaths) ? searchPaths : []), newPaneStartupDir].map(value => realDirectory(expandHomePath(value, os.homedir()))).filter(Boolean);
  if (!roots.length) return { ok: false, reason: 'no-registered-directory', message: '~/.vk-agents/config.json の workspace.search_paths または「新規ペインを開く時の初期ディレクトリ」を登録してください。' };
  const directory = realDirectory(cwd);
  if (!directory) return { ok: false, reason: 'directory-unavailable', message: '作業フォルダが存在することと読み取り権限を確認し、ディレクトリの絶対パスで依頼してください。' };
  const allowed = roots.some(root => {
    const relative = path.relative(root.path, directory.path);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
  return allowed ? { ok: true, directory } : { ok: false, reason: 'directory-not-registered', message: '登録済みフォルダ内の実体パスを指定してください。必要なら利用者に ~/.vk-agents/config.json の workspace.search_paths または「新規ペインを開く時の初期ディレクトリ」への登録を依頼してください。' };
}

/** 本文を保存せず、同じ ID に異なる依頼が使われたかを判定する。 */
function workPaneRequestFingerprint(request) {
  const checked = validateWorkPaneRequest(request);
  if (!checked) throw new Error('invalid work pane request');
  return createHash('sha256').update(JSON.stringify(checked)).digest('hex');
}

/** 作成の直前にも実体と device/inode を照合する。 */
function revalidateWorkPaneDirectory(directory) {
  const current = realDirectory(directory.path);
  return !!current && current.path === directory.path && current.dev === directory.dev && current.ino === directory.ino;
}

module.exports = { revalidateWorkPaneDirectory, validateWorkPaneRequest, readWorkspaceSearchPaths, resolveWorkPaneDirectory, workPaneRequestFingerprint };
