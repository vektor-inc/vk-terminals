'use strict';
// 起票専用の境界。呼び出し側の値は JSON の標準入力だけに載せ、API の形は本体が決める。
const { spawn } = require('node:child_process');
const os = require('node:os');
const { validate: validateHistory, environment, resolveHistoryExecutable, githubFailure } = require('./residentHistory');
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEYS = ['repo', 'thread', 'title', 'body', 'labels', 'assignees'];
const UNKNOWN = Object.freeze({ ok: false, reason: 'issue-creation-unconfirmed', unconfirmed: true, message: 'issue が作成されたか確認できません。再実行の前に read_github で作成済みかを確かめてください。' });
const ISSUE_DEADLINE_MS = 25000;
const ISSUE_MAX_BODY_BYTES = 128 * 1024;
const THREAD_UNKNOWN = 'issue が作成されたか確認できません。重複を避けるため、まず常駐エージェントに「作成済みか確認して」と伝えてください。';
// 常駐向けの操作案内を、利用者が読むスレッドへ残さない。
const THREAD_FAILURES = Object.freeze({
  'thread-paused': 'スレッドが一時停止されたため、作成を取りやめました。再開してから、もう一度起票を依頼してください。',
  'source-expired': '常駐エージェントの停止・再起動または設定変更により、作成を取りやめました。利用する常駐エージェントが起動していることを確認し、もう一度起票を依頼してください。',
  'issue-not-sent': '常駐エージェントとの接続が切れたか、受付の期限を超えたため、作成を取りやめました。常駐エージェントとの接続を確認し、もう一度起票を依頼してください。',
  'thread-not-found': '指定したスレッドが見つからないため、作成を取りやめました。相談ルームの一覧でスレッドを確認し、もう一度起票を依頼してください。',
  'thread-corrupt': 'このスレッドの記録が壊れていて読めないため、作成を取りやめました。新しいスレッドで相談内容を伝え、もう一度起票を依頼してください。',
  'thread-unavailable': 'このスレッドの記録をいま読めないため、作成を取りやめました。少し待って、もう一度起票を依頼してください。',
});

/** 起票の結果から、スレッドを読む利用者向けの発言を組み立てる。 */
function issueThreadMessage(result) {
  if (result.ok) return `issue を作成しました。${result.url}${result.message ? ' ' + result.message : ''}`;
  if (result.unconfirmed) return THREAD_UNKNOWN;
  return Object.hasOwn(THREAD_FAILURES, result.reason) ? 'issue は作成していません。' + THREAD_FAILURES[result.reason] : result.message;
}
const FORBIDDEN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u2028-\u202e\u2066-\u206f\ufeff]/;
function invalidInput(v) {
  const shape = '入力の形が正しくありません。repo・thread・空でない title と body、配列の labels・assignees を指定してください。issue の新規作成以外は受け付けません。';
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !KEYS.includes(k))) return shape;
  if (!validateHistory('github', { repo: v.repo, action: 'issues' }) || typeof v.thread !== 'string' || !THREAD_ID.test(v.thread)) return shape;
  for (const [key, max] of [['title', 256], ['body', 12000], ['labels', 100], ['assignees', 100]]) {
    const values = ['labels', 'assignees'].includes(key) ? (v[key] === undefined ? [] : v[key]) : [v[key]];
    if (!Array.isArray(values) || (['labels', 'assignees'].includes(key) && values.length > 20)) return shape;
    for (const value of values) {
      if (typeof value !== 'string' || !value.trim()) return shape;
      if (value.length > max) return `${key} の文字数が上限（${max}文字）を超えています。短くしてください。`;
      if (FORBIDDEN.test(value) || (key !== 'body' && /[\r\n\t]/.test(value))) return `${key} に使えない文字が含まれています。制御文字や改行を確認してください。`;
    }
  }
  if (v.assignees?.some(x => !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(x))) return shape;
  return null;
}
function validate(v) {
  return invalidInput(v) ? null : { ...v, labels: [...new Set(v.labels || [])], assignees: [...new Set(v.assignees || [])] };
}
const ISSUE_OPERATION = { keys: KEYS, parse: validate, invalid: '入力の形が正しくありません。repo・thread・title・body を指定してください。', invalidInput };
function creationFailure(e) {
  const reasons = { 403: 'issue を作成する権限がありません。リポジトリへの作成権限を確認してください。', 410: 'このリポジトリでは issue 機能が無効です。設定を確認してください。', 422: '指定した内容に不備があります。タイトル・本文・ラベル・担当者を選び直してください。' };
  return { ok: false, reason: e.reason || 'github-create-failed', message: 'issue は作成していません。' + (reasons[e.status] || '作成の事前確認または通信に失敗しました。リポジトリ・認証・通信状態を確認してください。') };
}
// 同時実行は4件まで。すべての確認が終わるまで待ち、失敗後の処理を残さない。
async function checkTogether(items, check) {
  let index = 0; let failure;
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (index < items.length && !failure) {
      try { await check(items[index++]); } catch (error) { failure = error; }
    }
  }));
  if (failure) throw failure;
}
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
      if (code !== 0) { reject(Object.assign(fail(githubFailure(stderr), /\(HTTP 4\d\d\)/i.test(stderr) || !writing), { status: Number(stderr.match(/\(HTTP (\d{3})\)/i)?.[1]) })); return; }
      try { const output = Buffer.concat(chunks).toString('utf8'); resolve(output.trim() ? JSON.parse(output) : null); } catch { reject(fail('github-response-invalid')); }
    });
    child.stdin.end(writing ? JSON.stringify(payload) : undefined);
  });
}

function createResidentIssueCreation({ room, executable, timeoutMs = 20000 } = {}) {
  async function create(source, input, { deadline = Date.now() + ISSUE_DEADLINE_MS, isConnected = () => true } = {}) {
    const remaining = () => deadline - Date.now();
    const canSend = () => isConnected() && remaining() >= Math.min(timeoutMs, 1000);
    const notSent = () => ({ ok: false, reason: 'issue-not-sent', message: 'issue は作成していません。呼び出し元との接続が切れたか、受付の期限を超えました。接続を確認して、もう一度依頼してください。' });
    const v = validate(input);
    if (!v) return { ok: false, reason: 'message-invalid', message: 'issue は作成していません。' + invalidInput(input) };
    return room.createIssue({ threadId: v.thread, author: { kind: 'resident', id: source.residentId, name: source.name }, isCurrent: source.isCurrent, canSend, notSent, prepare: async () => {
      let sent = false;
      try {
        const gh = resolveHistoryExecutable('gh', executable);
        if (!gh) throw Object.assign(new Error(), { reason: 'gh-unavailable' });
        const prefix = `repos/${v.repo}`;
        const api = endpoint => {
          if (!canSend()) throw Object.assign(new Error(), { reason: 'issue-not-sent' });
          return request(gh, endpoint, undefined, Math.max(1, Math.min(timeoutMs, remaining())));
        };
        // 読み取りと同じ repo 検査・認証範囲。転送された名前へ黙って書かない。
        const repository = await api(prefix);
        if (typeof repository.full_name !== 'string' || repository.full_name.toLowerCase() !== v.repo.toLowerCase()) return { ok: false, reason: 'repository-renamed', message: 'issue は作成していません。リポジトリ名が変わっています。名前を確かめてください。' };
        const missing = [];
        await checkTogether(v.labels, async label => {
          try { const found = await api(`${prefix}/labels/${encodeURIComponent(label)}`); if (found.name !== label) missing.push(label); }
          catch (e) { if (e.reason === 'not-found-or-forbidden') missing.push(label); else throw e; }
        });
        if (missing.length) return { ok: false, reason: 'labels-not-found', message: `issue は作成していません。ラベル「${missing.join('」「')}」が見つかりません。既存のラベルを選び直すよう常駐エージェントに依頼してください。`, labels: missing };
        const unassignable = [];
        await checkTogether(v.assignees, async login => {
          try { await api(`${prefix}/assignees/${encodeURIComponent(login)}`); }
          catch (e) { if (e.reason === 'not-found-or-forbidden') unassignable.push(login); else throw e; }
        });
        if (unassignable.length) return { ok: false, reason: 'assignees-not-assignable', message: `issue は作成していません。担当者「${unassignable.join('」「')}」は割り当てられません。担当者を選び直すよう常駐エージェントに依頼してください。`, assignees: unassignable };
        if (!source.isCurrent()) return { ok: false, reason: 'source-expired', message: 'issue は作成していません。この常駐エージェントの入口が失効しました。人に伝えてください。' };
        return { ok: true, run: async () => {
          if (!canSend()) return notSent();
          try {
            sent = true;
            const issue = await request(gh, `${prefix}/issues`, { title: v.title, body: v.body, labels: v.labels, assignees: v.assignees }, Math.max(1, Math.min(timeoutMs, remaining())));
            if (!Number.isSafeInteger(issue.number) || issue.number < 1 || issue.html_url?.toLowerCase() !== `https://github.com/${v.repo}/issues/${issue.number}`.toLowerCase()) return { ...UNKNOWN };
            const missingLabels = v.labels.filter(label => !issue.labels?.some(item => item.name === label));
            const missingAssignees = v.assignees.filter(login => !issue.assignees?.some(item => item.login?.toLowerCase() === login.toLowerCase()));
            return { ok: true, url: issue.html_url, missingLabels, missingAssignees, ...(missingLabels.length || missingAssignees.length ? { message: 'issue は作成しましたが、指定したラベル・担当者の一部が付いていません。URL で確認してください。' } : {}) };
          } catch (e) {
            if (sent && !e.definite) return { ...UNKNOWN };
            return creationFailure(e);
          }
        } };
      } catch (e) { return e.reason === 'issue-not-sent' ? notSent() : creationFailure(e); }
    } });
  }
  return { create };
}
module.exports = { createResidentIssueCreation, ISSUE_TOOL, ISSUE_OPERATION, validate, invalidInput, UNKNOWN, THREAD_UNKNOWN, issueThreadMessage, ISSUE_DEADLINE_MS, ISSUE_MAX_BODY_BYTES };
