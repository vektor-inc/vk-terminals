'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { privateDirectory, atomicWrite, readPrivateJson } = require('./residentAgentFiles');
const { validateWorkPaneRequest, workPaneRequestFingerprint } = require('./residentWorkPaneRequest');

/** 予約を起動前に保存し、最近の依頼の重複を防ぐ。 */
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
function createResidentWorkPanes({ files, authorize, create, record = async () => ({ ok: false }), alive, restorationComplete = true, paneState = () => ({}), notify = () => {} }) {
  let entries;
  let unavailable = false;
  try { entries = files.load(); } catch { entries = []; unavailable = true; }
  const pending = new Map();
  const currentKeys = new Set();
  for (const entry of entries) if (entry.phase === 'reserved') {
    entry.phase = 'uncertain'; entry.result = { ok: false, reason: 'launch-unconfirmed', message: '起動したか確認できません。同じ ID で開き直しません。ペイン一覧を確認してください。' };
  }
  const save = () => files.save(entries);
  const published = new Map();
  function state(key) {
    const entry = entries.find(e => e.key === key);
    return entryState(entry);
  }
  function entryState(entry) {
    if (!entry || !alive(entry)) return 'closed';
    if (entry.phase === 'failed') return 'failed';
    const pane = paneState(entry) || {};
    if (pane.displayStatus === 'waiting') return 'waiting';
    return pane.displayStatus === 'running' || pane.backgroundWorkRunning === true ? 'busy' : 'idle';
  }
  function publish() {
    const changes = [];
    const keys = new Set(entries.map(entry => entry.key));
    for (const entry of entries) {
      if (!restorationComplete && !currentKeys.has(entry.key)) continue;
      const next = entryState(entry);
      if (published.get(entry.key) !== next) { published.set(entry.key, next); changes.push({ key: entry.key, state: next }); }
    }
    for (const key of published.keys()) if (!keys.has(key)) { published.delete(key); changes.push({ key, state: 'closed' }); }
    if (changes.length) notify(changes);
  }
  function reconcile() {
    if (unavailable) return;
    let changed = false;
    // 起動時は全保持ペインの照合が終わるまで、不在と断定しない。
    for (const entry of entries) {
      if (!restorationComplete && !currentKeys.has(entry.key)) continue;
      if (pending.has(entry.key) || alive(entry)) continue;
      if (entry.phase === 'open') { entry.phase = 'closed'; changed = true; }
      if (entry.phase === 'uncertain' && !entry.slotReleased) { entry.slotReleased = true; changed = true; }
    }
    if (changed) { try { save(); } catch { unavailable = true; } }
    publish();
  }
  function open(source, input) {
    const request = validateWorkPaneRequest(input);
    if (!request) return Promise.resolve({ ok: false, reason: 'message-invalid', message: '引数を確認し、cwd・engine・text・purpose・requestId と省略可能な model だけで依頼してください。' });
    if (unavailable) return Promise.resolve({ ok: false, reason: 'ledger-unavailable', message: '依頼の台帳を読み書きできません。利用者にアプリの再起動と保存先の権限の確認を依頼してください。復旧するまで開きません。' });
    const fingerprint = workPaneRequestFingerprint(request);
    const previous = entries.find(e => e.owner === source.residentId && e.requestId === request.requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return Promise.resolve({ ok: false, reason: 'request-id-conflict', message: '同じ ID が別の依頼に使われています。再実行は元の引数を、新しい依頼は新しい ID を使ってください。' });
      return pending.get(previous.key) || Promise.resolve(previous.result || { ok: false, reason: 'launch-unconfirmed', message: '起動したか確認できません。同じ ID では開き直しません。利用者にペイン一覧の確認を依頼してください。' });
    }
    reconcile();
    if (unavailable) return Promise.resolve({ ok: false, reason: 'ledger-unavailable', message: '台帳を保存できません。利用者に保存先の権限の確認を依頼してください。' });
    const held = entries.filter(e => (['reserved', 'open'].includes(e.phase) || (e.phase === 'uncertain' && !e.slotReleased) || alive(e)));
    if (held.length >= 6 || held.filter(e => e.owner === source.residentId).length >= 2) return Promise.resolve({ ok: false, reason: 'work-pane-limit', message: '作業ペインは常駐ごとに2つ、全体で6つまでです。閉じてから依頼してください。' });
    // 終了した最近1000件は再実行に備える。生存中・復元待ち・処理中の記録は整理しない。
    const finished = restorationComplete ? entries.filter(e => !pending.has(e.key) && !alive(e)
      && (['closed', 'failed'].includes(e.phase) || (e.phase === 'uncertain' && e.slotReleased))) : [];
    const obsolete = new Set(finished.slice(0, Math.max(0, finished.length - 1000)));
    for (const entry of obsolete) currentKeys.delete(entry.key);
    entries = entries.filter(e => !obsolete.has(e));
    if (entries.length >= 2000) return Promise.resolve({ ok: false, reason: 'request-history-full', message: '復元待ちの依頼が多数あります。利用者にアプリの復元とペイン一覧の確認を依頼してください。' });
    const permitted = authorize(request.cwd);
    if (!permitted.ok) return Promise.resolve(permitted);
    const entry = { owner: source.residentId, requestId: request.requestId, fingerprint, key: randomUUID(), phase: 'reserved', title: `${require('./residentPaneAccess').sanitizeTitle(source.name)}の依頼：${request.purpose}`, purpose: request.purpose };
    entries.push(entry);
    currentKeys.add(entry.key);
    try { save(); } catch { entries.pop(); currentKeys.delete(entry.key); return Promise.resolve({ ok: false, reason: 'ledger-unavailable', message: '依頼の台帳を読み書きできません。利用者にアプリの再起動と保存先の権限の確認を依頼してください。復旧するまで開きません。' }); }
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
        entry.result = { ok: false, reason: entry.pane ? 'launch-unconfirmed' : 'launch-failed', message: entry.pane ? '起動したか確認できません。同じ ID では開き直しません。利用者にペイン一覧の確認を依頼してください。' : '作業ペインを起動できませんでした。利用者にエンジンの設定とフォルダの確認を依頼してください。' };
        try { save(); } catch { unavailable = true; }
        return entry.result;
      } finally { pending.delete(entry.key); reconcile(); }
    })();
    pending.set(entry.key, task);
    return task;
  }
  return { open, reconcile, state, finishRestoration() { restorationComplete = true; reconcile(); }, persist: save, find: key => entries.find(e => e.key === key), entries: () => entries };
}
module.exports = { createWorkPaneFiles, createResidentWorkPanes };
