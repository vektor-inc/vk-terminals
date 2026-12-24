'use strict';
// 起票専用の境界。呼び出し側の値は JSON の標準入力だけに載せ、API の形は本体が決める。
const { spawn } = require('node:child_process');
const os = require('node:os');
const { validate: validateHistory, environment, resolveHistoryExecutable, githubFailure, guidance } = require('./residentHistory');
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEYS = ['repo', 'thread', 'title', 'body', 'labels', 'assignees'];
const UNKNOWN = Object.freeze({ ok: false, reason: 'issue-creation-unconfirmed', unconfirmed: true, message: 'issue が作成されたか確認できません。再実行の前に read_github で作成済みかを確かめてください。' });
const text = (v, max) => typeof v === 'string' && v.trim() && v.length <= max && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(v);
function validate(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !KEYS.includes(k))) return null;
  if (!validateHistory('github', { repo: v.repo, action: 'issues' }) || typeof v.thread !== 'string' || !THREAD_ID.test(v.thread) || !text(v.title, 256) || /[\r\n\t]/.test(v.title) || !text(v.body, 12000)) return null;
  for (const key of ['labels', 'assignees']) if (v[key] !== undefined && (!Array.isArray(v[key]) || v[key].length > 20 || !v[key].every(x => text(x, 100) && !/[\r\n\t]/.test(x)))) return null;
  if (v.assignees?.some(x => !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(x))) return null;
  return { ...v, labels: [...new Set(v.labels || [])], assignees: [...new Set(v.assignees || [])] };
}
const ISSUE_OPERATION = { keys: KEYS, parse: validate, invalid: 'repo・thread・空でない title と body を指定してください。labels と assignees は省略できます。issue の新規作成以外は受け付けません。' };
const ISSUE_TOOL = { name: 'create_issue', operation: 'createissue', mutating: true, lost: UNKNOWN,
  description: '参加中の相談ルームの thread から GitHub issue を1件新規作成し、URL を同じスレッドへ記録する。1スレッド10件まで。既存ラベルと割り当て可能な担当者だけ指定できる。作成前に read_github で重複を検索する。不明な結果は再送せず read_github で確かめる。編集・クローズ・コメント・PR 操作はできない。',
  inputSchema: { type: 'object', properties: { repo: { type: 'string' }, thread: { type: 'string', pattern: THREAD_ID.source }, title: { type: 'string', maxLength: 256 }, body: { type: 'string', maxLength: 12000 }, labels: { type: 'array', items: { type: 'string' }, maxItems: 20 }, assignees: { type: 'array', items: { type: 'string' }, maxItems: 20 } }, required: ['repo', 'thread', 'title', 'body'], additionalProperties: false } };

/** 固定 API のみ実行する。送信後の中断は時間制限だけで、呼び出し元の寿命とは切り離す。 */
function request(gh, endpoint, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const writing = payload !== undefined;
    let child; let stderr = ''; const chunks = []; let size = 0; let timedOut = false; let unavailable = false;
    const fail = (reason, definite = !writing) => Object.assign(new Error(reason), { reason, definite });
    try { child = spawn(gh, ['api', '--hostname', 'github.com', '--method', writing ? 'POST' : 'GET', '-H', 'Accept: application/vnd.github+json', endpoint, ...(writing ? ['--input', '-'] : [])], { cwd: os.tmpdir(), env: environment(true), shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { reject(fail('gh-unavailable', true)); return; }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', chunk => { size += chunk.length; if (size > 2 * 1024 * 1024) { timedOut = true; child.kill('SIGKILL'); } else chunks.push(chunk); });
    child.stderr.on('data', chunk => { if (stderr.length < 8192) stderr += chunk.toString('utf8').slice(0, 8192 - stderr.length); });
    child.on('error', () => { unavailable = true; });
    child.stdin.on('error', () => {}); // 切断は終了時に不明な結果として判定する。
    child.once('close', code => {
      clearTimeout(timer);
      if (unavailable) { reject(fail('gh-unavailable', true)); return; }
      if (timedOut) { reject(fail('timeout')); return; }
      if (code !== 0) { reject(fail(githubFailure(stderr), /\(HTTP 4\d\d\)/i.test(stderr) || !writing)); return; }
      try { const output = Buffer.concat(chunks).toString('utf8'); resolve(output.trim() ? JSON.parse(output) : null); } catch { reject(fail('github-response-invalid')); }
    });
    child.stdin.end(writing ? JSON.stringify(payload) : undefined);
  });
}

function createResidentIssueCreation({ room, executable, timeoutMs = 20000 } = {}) {
  async function create(source, input) {
    const v = validate(input);
    if (!v) return { ok: false, reason: 'message-invalid', message: ISSUE_OPERATION.invalid };
    return room.createIssue({ threadId: v.thread, author: { kind: 'resident', id: source.residentId, name: source.name }, isCurrent: source.isCurrent, run: async () => {
      let sent = false;
      try {
        const gh = resolveHistoryExecutable('gh', executable);
        if (!gh) throw Object.assign(new Error(), { reason: 'gh-unavailable' });
        const prefix = `repos/${v.repo}`;
        const api = endpoint => request(gh, endpoint, undefined, timeoutMs);
        // 読み取りと同じ repo 検査・認証範囲。転送された名前へ黙って書かない。
        const repository = await api(prefix);
        if (typeof repository.full_name !== 'string' || repository.full_name.toLowerCase() !== v.repo.toLowerCase()) return { ok: false, reason: 'repository-renamed', message: 'リポジトリ名が変わっています。repo を確かめてください。' };
        const missing = [];
        for (const label of v.labels) {
          try { const found = await api(`${prefix}/labels/${encodeURIComponent(label)}`); if (found.name !== label) missing.push(label); }
          catch (e) { if (e.reason === 'not-found-or-forbidden') missing.push(label); else throw e; }
        }
        if (missing.length) return { ok: false, reason: 'labels-not-found', message: '指定したラベルがありません。', labels: missing };
        const unassignable = [];
        for (const login of v.assignees) {
          try { await api(`${prefix}/assignees/${encodeURIComponent(login)}`); }
          catch (e) { if (e.reason === 'not-found-or-forbidden') unassignable.push(login); else throw e; }
        }
        if (unassignable.length) return { ok: false, reason: 'assignees-not-assignable', message: '指定した担当者は割り当てられません。', assignees: unassignable };
        if (!source.isCurrent()) return { ok: false, reason: 'source-expired', message: 'この常駐エージェントの入口が失効しました。' };
        sent = true;
        const issue = await request(gh, `${prefix}/issues`, { title: v.title, body: v.body, labels: v.labels, assignees: v.assignees }, timeoutMs);
        if (!Number.isSafeInteger(issue.number) || issue.number < 1 || issue.html_url?.toLowerCase() !== `https://github.com/${v.repo}/issues/${issue.number}`.toLowerCase()) return { ...UNKNOWN };
        const missingLabels = v.labels.filter(label => !issue.labels?.some(item => item.name === label));
        const missingAssignees = v.assignees.filter(login => !issue.assignees?.some(item => item.login?.toLowerCase() === login.toLowerCase()));
        return { ok: true, url: issue.html_url, missingLabels, missingAssignees, ...(missingLabels.length || missingAssignees.length ? { message: 'issue は作成しましたが、指定したラベル・担当者の一部が付いていません。URL で確認してください。' } : {}) };
      } catch (e) {
        if (sent && !e.definite) return { ...UNKNOWN };
        return { ok: false, reason: e.reason || 'github-create-failed', message: guidance(e.reason, 'github', 'issues') };
      }
    } });
  }
  return { create };
}
module.exports = { createResidentIssueCreation, ISSUE_TOOL, ISSUE_OPERATION, validate, UNKNOWN };
