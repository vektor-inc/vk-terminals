'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { normalize } = require('./residentAgents');
const { isValidConversationId } = require('../renderer/claudeModel');
const { residentMessage } = require('./residentAgentErrors');
const { targetReason } = require('./paneSend');

// 起動直後の一時的な成功だけでは失敗回数を戻さず、1 分の継続稼働を復旧の目安にする。
const STABLE_RUNNING_MS = 60_000;
const MAX_FAILURES = 3;
const definitionHash = agent => createHash('sha256').update(JSON.stringify(agent)).digest('hex');

/**
 * 常駐状態の調停。launch/stop/restore はペインを操作するアダプターから注入する。
 * stop は配下のプロセスとペインの終了まで待ち、launch は所有権 token をペインに記録する。
 */
function createResidentRuntime({ files, launch, stop, restore, screen, alive, isScreenCurrent = () => false, canLaunch = () => true, now = Date.now, notify = () => {}, showError = () => {}, retainErrorPane }) {
  const entries = new Map();
  let queue = Promise.resolve();
  let closed = false;
  let validDefinitions = true;
  let agents = [];
  function enqueue(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {}); // 呼び出し元へ失敗を返し、後続の停止操作は受け付ける。
    return result;
  }
  function publish(entry) {
    const serialized = JSON.stringify(entry.record);
    if (entry.published === serialized) return;
    if (!entry.corrupt) files.save(entry.record);
    entry.published = serialized;
    notify({ ...entry.record });
  }
  function current(entry, revision) {
    return !closed && validDefinitions && entry.desired && !entry.record.stopped && entry.revision === revision;
  }
  async function release(entry) {
    if (!entry.record.termId) return;
    await stop({ ...entry.record, token: entry.token });
    entry.record.termId = null;
    entry.record.status = entry.record.stopped ? 'stopped' : entry.record.failures >= MAX_FAILURES ? 'error' : 'starting';
    entry.runningSince = null;
    entry.token = null;
    publish(entry);
  }
  function failed(entry, reason) {
    entry.record.failures = Math.min(MAX_FAILURES, entry.record.failures + 1);
    entry.record.reason = reason || 'launch-failed';
    entry.record.error = residentMessage(entry.record.reason, entry.record.engine);
    if (entry.record.failures >= MAX_FAILURES && !['cli-missing', 'claude-outdated'].includes(reason)) {
      entry.record.error = '3 回続けて起動が止まったため、自動の起動を止めました。' + entry.record.error;
    }
    entry.record.status = entry.record.failures >= MAX_FAILURES ? 'error' : 'starting';
    publish(entry);
    if (entry.record.status === 'error') showError(entry.record);
  }
  async function start(entry, replacing = false, screenCurrent = () => true) {
    const revision = entry.revision;
    if (!current(entry, revision) || entry.record.failures >= MAX_FAILURES || (entry.record.termId && !replacing)) return;
    if (!canLaunch()) return;
    const agent = entry.desired;
    if (entry.record.engine !== agent.engine) entry.record.conversationId = null;
    entry.record.engine = agent.engine;
    const token = randomUUID();
    const previousConversation = entry.record.conversationId;
    try {
      const result = await launch({ termId: replacing ? entry.record.termId : null, definitionChanged: entry.record.definitionHash !== definitionHash(agent), agent, agents: agents.slice(), cwd: entry.record.cwd, conversationId: entry.record.conversationId, token,
        isCurrent: () => current(entry, revision),
        canRestart: () => current(entry, revision) && screenCurrent(),
        onPane: termId => {
          entry.record.termId = termId; entry.token = token; entry.record.ownerToken = token;
          entry.record.status = 'starting'; publish(entry);
        } });
      if (result?.cancelled) return;
      if (!result || !/^\d+$/.test(result.termId) || (result.conversationId !== null && !isValidConversationId(result.conversationId))) throw new Error('invalid resident launch result');
      // 起動待ちに停止・削除・再編集が届いたら、古い起動を回収する。
      if (!current(entry, revision)) {
        if (!entry.desired || entry.record.stopped || closed) {
          await stop({ ...entry.record, termId: result.termId, token });
          entry.record.termId = null; entry.token = null;
        } else {
          entry.record.termId = result.termId; entry.token = token; entry.record.ownerToken = token;
          entry.record.definitionHash = definitionHash(agent);
        }
        return;
      }
      entry.record.termId = result.termId;
      if (entry.record.conversationId === previousConversation) entry.record.conversationId = result.conversationId;
      entry.record.definitionHash = definitionHash(agent);
      entry.record.error = ''; entry.record.reason = '';
      if (result.cwd) entry.record.cwd = result.cwd;
      entry.record.status = 'running';
      entry.token = token;
      entry.record.ownerToken = token;
      entry.runningSince = now();
      publish(entry);
    } catch (error) {
      console.warn('Resident launch:', error.message);
      if (error.residentPaneReleased) { entry.record.termId = null; entry.token = null; }
      if (current(entry, revision)) failed(entry, error.reason);
      else throw error;
    }
  }
  function adopt(entry, restored) {
    entry.token = restored.token; entry.record.ownerToken = restored.token;
    entry.runningSince = now();
    for (const key of ['termId', 'engine', 'conversationId', 'definitionHash', 'cwd']) {
      if (restored[key] !== undefined) entry.record[key] = restored[key];
    }
    entry.record.status = entry.record.stopped ? 'stopped' : entry.record.failures >= MAX_FAILURES ? 'error' : 'running';
  }
  async function recoverOwnership(entry) {
    if (!entry.restoreError) return;
    const restored = await restore({ ...entry.record, removing: !entry.desired });
    if (restored) adopt(entry, restored);
    else { entry.record.termId = null; entry.token = null; }
    entry.restoreError = null;
  }
  async function settle(entry) {
    if (closed || !validDefinitions) return;
    await recoverOwnership(entry);
    if (!entry.desired) {
      await release(entry);
      files.remove(entry.record.id);
      entries.delete(entry.record.id);
      notify({ ...entry.record, status: 'stopped', termId: null, deleted: true });
      return;
    }
    if (entry.record.stopped) {
      await release(entry);
      entry.record.status = 'stopped';
      publish(entry);
      return;
    }
    if (entry.needsRestart && entry.record.failures < MAX_FAILURES) {
      await start(entry, !!entry.record.termId);
      if (entry.record.status === 'running') entry.needsRestart = false;
      return;
    }
    if (entry.record.failures >= MAX_FAILURES) {
      if (!entry.record.termId && retainErrorPane) {
        const restored = await retainErrorPane({ ...entry.record });
        adopt(entry, restored); publish(entry);
      }
      showError(entry.record); return;
    }
    if (entry.record.termId && entry.record.definitionHash !== definitionHash(entry.desired)) {
      const revision = entry.revision;
      const snapshot = await screen(entry.record.termId);
      // 既存の入力枠・状態判定を再利用し、書きかけや不明時には触れない。
      if (!current(entry, revision) || targetReason(snapshot, now()) !== null
        || !isScreenCurrent(entry.record.termId, snapshot)) return;
      await start(entry, true, () => isScreenCurrent(entry.record.termId, snapshot));
      return;
    }
    await start(entry);
  }
  async function isolate(entry, operation) {
    try { await operation(); } catch (error) {
      console.warn('Resident operation:', error.message);
      entry.record.status = 'error'; entry.record.reason = error.reason || 'launch-failed'; entry.record.error = residentMessage(entry.record.reason, entry.record.engine);
      try { publish(entry); } catch (saveError) { console.error('Resident state could not be saved:', saveError.message); }
    }
  }
  function reconcile(state) {
    // 壊れた定義は「0 件」と区別し、既存ペインや記録を削除しない。
    validDefinitions = !state.error;
    if (!validDefinitions) return enqueue(() => {});
    const normalized = state.agents.map(normalize);
    if (normalized.some(agent => !agent) || new Set(normalized.map(agent => agent.id)).size !== normalized.length) {
      validDefinitions = false;
      return Promise.reject(new Error('invalid resident definitions'));
    }
    agents = normalized;
    const desired = new Map(agents.map(agent => [agent.id, agent]));
    for (const entry of entries.values()) {
      const next = desired.get(entry.record.id) || null;
      if (JSON.stringify(next) !== JSON.stringify(entry.desired)) {
        entry.revision++;
        if (!entry.corrupt && !entry.restoreError) {
          entry.record.failures = 0; entry.record.error = ''; entry.record.reason = '';
          if (entry.record.status === 'error') entry.needsRestart = true;
        }
      }
      entry.desired = next;
    }
    return enqueue(async () => {
      if (closed || !validDefinitions) return;
      for (const orphan of files.list?.() || []) {
        if (!agents.some(agent => agent.id === orphan.id) && !entries.has(orphan.id)) {
          const entry = { record: orphan, desired: null, revision: 0, token: null, runningSince: null };
          entries.set(orphan.id, entry);
          if (orphan.termId) {
            let restored;
            try { restored = await restore(orphan); } catch (error) { entry.restoreError = error.message; orphan.reason = error.reason || 'restore-failed'; orphan.error = residentMessage(orphan.reason, orphan.engine); orphan.status = 'error'; }
            if (restored) adopt(entry, restored); else if (!entry.restoreError) orphan.termId = null;
          }
        }
      }
      for (const agent of agents) {
        if (entries.has(agent.id)) continue;
        let stored;
        let corrupt = '';
        try { stored = files.read(agent.id); } catch (error) { corrupt = error.message; }
        const record = stored || { version: 1, id: agent.id, engine: agent.engine, stopped: false,
          status: 'starting', termId: null, conversationId: null, failures: 0, error: '', definitionHash: '' };
        const entry = { record, desired: agent, revision: 0, token: null, runningSince: null, corrupt };
        if (corrupt) { console.warn('Resident record:', corrupt); record.status = 'error'; record.reason = 'record-corrupt'; record.error = residentMessage(record.reason, record.engine); record.failures = MAX_FAILURES; }
        else if (record.error && !record.reason) { record.reason = 'launch-failed'; record.error = residentMessage(record.reason, record.engine); }
        entries.set(agent.id, entry);
        publish(entry);
        // 保持役の復元は番号だけで判断せず、アダプター側で所有権を照合する。
        if (!corrupt) {
          let restored;
          try { restored = await restore({ ...record }); } catch (error) { entry.restoreError = error.message; record.reason = error.reason || 'restore-failed'; record.error = residentMessage(record.reason, record.engine); record.status = 'error'; }
          if (restored) adopt(entry, restored);
          else if (!entry.restoreError) record.termId = null;
          if (!entry.restoreError && (record.definitionHash !== definitionHash(agent) || ['cli-missing', 'claude-outdated'].includes(record.reason))) {
            if (record.failures >= MAX_FAILURES) entry.needsRestart = true;
            record.failures = 0; record.error = ''; record.reason = '';
          }
        }
      }
      // 定義が保存直後に変わることもあるため、作成後に最新の一覧を使う。
      for (const entry of entries.values()) {
        const next = agents.find(agent => agent.id === entry.record.id) || null;
        if (JSON.stringify(next) !== JSON.stringify(entry.desired)) {
          entry.revision++;
          if (!entry.corrupt && !entry.restoreError) {
            entry.record.failures = 0; entry.record.error = ''; entry.record.reason = '';
            if (entry.record.status === 'error') entry.needsRestart = true;
          }
        }
        entry.desired = next;
        await isolate(entry, () => settle(entry));
      }
    });
  }
  function setStopped(id, stopped) {
    const entry = entries.get(id);
    if (!entry || !entry.desired) return Promise.reject(new Error('resident agent not found'));
    if (entry.corrupt) return Promise.reject(new Error(entry.corrupt));
    entry.revision++;
    entry.record.stopped = stopped;
    if (!stopped) { entry.needsRestart = true; entry.record.reason = ''; entry.record.failures = 0; entry.record.error = ''; entry.record.status = entry.record.termId ? 'running' : 'starting'; }
    publish(entry); // 停止要求はプロセス終了待ちより前に永続化する。
    return enqueue(async () => {
      await recoverOwnership(entry);
      if (stopped) {
        await release(entry);
        entry.record.status = 'stopped';
        publish(entry);
      } else await settle(entry);
    });
  }
  return {
    reconcile,
    stop: id => setStopped(id, true),
    resume: id => setStopped(id, false),
    states: () => [...entries.values()].map(entry => ({ ...entry.record })),
    tick: () => enqueue(async () => {
      if (closed || !validDefinitions) return;
      for (const entry of entries.values()) {
        await isolate(entry, async () => {
          await recoverOwnership(entry);
          if (entry.record.termId && !entry.record.stopped && entry.record.failures < MAX_FAILURES && !entry.needsRestart) {
            const token = entry.token;
            const live = await alive({ ...entry.record, token });
            if (closed || entry.record.stopped || entry.token !== token) return;
            if (live === false || live?.exited === true) {
              if (live?.paneLost) await release(entry);
              entry.needsRestart = true;
              if (live?.permanent) entry.record.failures = MAX_FAILURES - 1;
              failed(entry, live?.reason || 'cli-exited');
            } else if (live === true && entry.runningSince !== null && now() - entry.runningSince >= STABLE_RUNNING_MS && entry.record.failures) {
              entry.record.failures = 0;
              publish(entry);
            }
          }
          await settle(entry);
        });
      }
    }),
    rememberConversation(id, token, conversationId) {
      const entry = entries.get(id);
      if (!entry || entry.token !== token || !isValidConversationId(conversationId)) return false;
      entry.record.conversationId = conversationId;
      publish(entry);
      return true;
    },
    close() { closed = true; return queue; },
  };
}
module.exports = { createResidentRuntime, definitionHash, STABLE_RUNNING_MS, MAX_FAILURES };
