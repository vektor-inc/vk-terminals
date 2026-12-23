'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { privateDirectory, atomicWrite, readPrivateJson } = require('./residentAgentFiles');
const { validateWorkPaneRequest, workPaneRequestFingerprint } = require('./residentWorkPaneRequest');

/** 予約を起動前に保存する。履歴が満杯なら拒否し、古い ID の再実行で二重に開かない。 */
function createWorkPaneFiles(dataDirectory) {
  const directory = path.join(dataDirectory, 'resident-agents');
  const file = path.join(directory, 'work-panes.json');
  return {
    load() {
      privateDirectory(directory);
      try {
        const value = readPrivateJson(file, 4 * 1024 * 1024);
        if (value.version !== 1 || !Array.isArray(value.entries) || value.entries.length > 2000
          || value.entries.some(e => !e || typeof e.owner !== 'string' || typeof e.requestId !== 'string' || !/^[a-f0-9]{64}$/.test(e.fingerprint) || typeof e.key !== 'string'
            || !['reserved', 'open', 'closed', 'failed', 'uncertain'].includes(e.phase))) throw new Error('invalid work pane ledger');
        return value.entries;
      } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    },
    save(entries) { privateDirectory(directory); atomicWrite(file, JSON.stringify({ version: 1, entries })); },
  };
}

/** 本体の同期区間で枠を予約し、同じ依頼の並行呼び出しは同じ Promise へ合流させる。 */
function createResidentWorkPanes({ files, authorize, create, record = async () => ({ ok: false }), alive }) {
  let entries;
  let unavailable = false;
  try { entries = files.load(); } catch { entries = []; unavailable = true; }
  const pending = new Map();
  for (const entry of entries) if (entry.phase === 'reserved') {
    entry.phase = 'uncertain'; entry.result = { ok: false, reason: 'launch-unconfirmed', message: '起動したか確認できません。同じ ID で開き直しません。ペイン一覧を確認してください。' };
  }
  const save = () => files.save(entries);
  function reconcile() {
    if (unavailable) return;
    let changed = false;
    for (const entry of entries) if (entry.phase === 'open' && !alive(entry)) { entry.phase = 'closed'; changed = true; }
    if (changed) { try { save(); } catch { unavailable = true; } }
  }
  function open(source, input) {
    const request = validateWorkPaneRequest(input);
    if (!request) return Promise.resolve({ ok: false, reason: 'message-invalid' });
    if (unavailable) return Promise.resolve({ ok: false, reason: 'ledger-unavailable' });
    const fingerprint = workPaneRequestFingerprint(request);
    const previous = entries.find(e => e.owner === source.residentId && e.requestId === request.requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return Promise.resolve({ ok: false, reason: 'request-id-conflict' });
      return pending.get(previous.key) || Promise.resolve(previous.result || { ok: false, reason: 'launch-unconfirmed' });
    }
    reconcile();
    const held = entries.filter(e => ['reserved', 'open', 'uncertain'].includes(e.phase));
    if (held.length >= 6 || held.filter(e => e.owner === source.residentId).length >= 2) return Promise.resolve({ ok: false, reason: 'work-pane-limit', message: '作業ペインは常駐ごとに2つ、全体で6つまでです。閉じてから依頼してください。' });
    if (entries.length >= 2000) return Promise.resolve({ ok: false, reason: 'request-history-full', message: '依頼の保存件数が上限に達しました。利用者に伝えてください。' });
    const permitted = authorize(request.cwd);
    if (!permitted.ok) return Promise.resolve(permitted);
    const entry = { owner: source.residentId, requestId: request.requestId, fingerprint, key: randomUUID(), phase: 'reserved', title: `${require('./residentPaneAccess').sanitizeTitle(source.name)}の依頼：${request.purpose}`, purpose: request.purpose };
    entries.push(entry);
    try { save(); } catch { entries.pop(); return Promise.resolve({ ok: false, reason: 'ledger-unavailable' }); }
    const task = (async () => {
      try {
        // create は、登録と見守りを起動コマンドの送信より先に行う。
        const created = await create(source, request, permitted.directory, entry, pane => { Object.assign(entry, pane); save(); });
        if (!created?.ok) { entry.phase = 'failed'; entry.result = created || { ok: false, reason: 'launch-failed' }; }
        else {
          if (entry.phase !== 'failed') entry.phase = 'open';
          entry.result = { ok: true, pane: entry.pane, workKey: entry.key };
          try { const logged = await record(source, entry); if (logged.ok) entry.result.thread = logged.thread; else entry.result.recordWarning = '相談ルームに記録できませんでした。'; }
          catch { entry.result.recordWarning = '相談ルームに記録できませんでした。'; }
        }
        save();
        return entry.result;
      } catch {
        // ペイン作成後の例外は失敗と断定しない。再実行で開き直さない。
        entry.phase = entry.pane ? 'uncertain' : 'failed';
        entry.result = { ok: false, reason: entry.pane ? 'launch-unconfirmed' : 'launch-failed' };
        try { save(); } catch { unavailable = true; }
        return entry.result;
      } finally { pending.delete(entry.key); }
    })();
    pending.set(entry.key, task);
    return task;
  }
  return { open, reconcile, persist: save, find: key => entries.find(e => e.key === key), entries: () => entries };
}
module.exports = { createWorkPaneFiles, createResidentWorkPanes };
