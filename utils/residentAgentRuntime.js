'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { RESTRICTION_VERSION, isResumableFolder, isStaleResult } = require('./residentAgentFiles');
const { createResidentPaneStop } = require('./residentPaneStop');
const { normalize } = require('./residentAgents');
const { isValidConversationId } = require('../renderer/claudeModel');
const { residentMessage } = require('./residentAgentErrors');
const { createHandoffSteps, screenDeliveryCheck, HANDOFF_KEYS, DELIVERY_REASONS } = require('./residentHandoffSteps');
const { NO_DELIVERY_LOG } = require('./residentDeliveryLog');
const { createPendingTurns } = require('./residentPendingTurn');
const { checkInputAccepted, isInputOrChoiceShown } = require('./residentInputReady');
const restartHolds = require('./residentRestartHold');

// 起動直後の一時的な成功だけでは失敗回数を戻さず、1 分の継続稼働を復旧の目安にする。
const STABLE_RUNNING_MS = 60_000;
const MAX_FAILURES = 3;
const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const definitionHash = agent => sha256({ restrictionVersion: RESTRICTION_VERSION, agent });
// 古い版の起動票が使っていた式。版のない起動票（null）は定義だけ、版のある起動票はその版と定義から作る。
const agedDefinitionHash = (agent, restrictionVersion) => sha256(restrictionVersion === null ? agent : { restrictionVersion, agent });

// エンジンを切り替える前の会話（before）を、記録（record）に 1 件だけ残す（#839）。
// 残っている会話のエンジンが before と違うのは、before のエンジンの起動をまだ確かめていない間なので、上書きしない。
// before に会話が無いときは、同じエンジンの古い控えを消す。
function keepPreviousConversation(record, before) {
  const kept = record.previousConversation;
  if (kept && kept.engine !== before.engine) return;
  if (!before.conversationId) { delete record.previousConversation; return; }
  record.previousConversation = { engine: before.engine, conversationId: before.conversationId, ...(before.cwd ? { cwd: before.cwd } : {}) };
}

/**
 * 常駐状態の調停。launch/stop/restore はペインを操作するアダプターから注入する。
 * stop は配下のプロセスとペインの終了まで待ち、launch は所有権 token をペインに記録する。
 */
/**
 * 旧 AI の終了の段階と、起動に至らなかった理由から、扱いを決める。起動の結果・周期の監視などからの終了・引き継ぎで共通。
 *
 * stage: 'before-signal'（終了の指示をまだ送っていない）/ 'unconfirmed'（送ったが終了を確かめられていない）/ 'confirmed'（終了を確かめた）/ null（終了を待つ旧 AI が無い）。
 * reason: 'cancelled'（取り消し）/ 'screen'（画面が変わった見送り）/ 'gate'（関門の見送り）/ 'stop-failed'（停止処理の失敗）/ 'prepare-failed'（起動の準備の失敗）/
 *   'conversation-pending'（終了後の会話の保存待ち）/ 'launch-failed'（起動の失敗）。
 * entrance: 'switch'（通常の起動し直し）/ 'handoff'（引き継ぎ）/ 'release'（周期の監視などからの終了）。
 *
 * 戻り値:
 *   paneUnconfirmed: 理由を pane-unconfirmed にする。
 *   needsRestart: 画面の入力欄を待たず、次の調停で終了の確認からやり直す（false は今の値を保つ）。
 *   count: 起動の失敗を 1 回と数える。
 *   handoff: 'keep'（失敗にせず引き継ぎを終える）/ 'count'（引き継ぎの失敗）/ 'rollback'（元の会話へ戻す）/ null（引き継ぎではない）。
 */
function decideStop({ stage, reason, entrance }) {
  const action = ({ paneUnconfirmed = false, needsRestart = false, count = false, takeover = 'keep' } = {}) =>
    ({ paneUnconfirmed, needsRestart, count, handoff: entrance === 'handoff' ? takeover : null });
  if (stage === 'unconfirmed') return action({ paneUnconfirmed: true, needsRestart: true, takeover: 'rollback' });
  if (entrance === 'release') return action();
  if (stage === 'before-signal') {
    if (reason === 'launch-failed') return action({ count: true, takeover: 'count' });
    return action({ takeover: ['prepare-failed', 'stop-failed'].includes(reason) ? 'count' : 'keep' });
  }
  if (reason === 'conversation-pending') return action({ takeover: 'count' });
  const stopped = stage === 'confirmed';
  return action({ needsRestart: stopped, count: !['cancelled', 'screen', 'gate'].includes(reason), takeover: stopped ? 'rollback' : 'count' });
}

function createResidentRuntime({ files, launch, stop, restore, screen, alive, abortStopChecks = () => {}, isScreenCurrent = () => false, canLaunch = () => true, now = Date.now, notify = () => {}, showError = () => {}, retainErrorPane, forget = () => [], deferUnlisted = () => {}, handOffConfirmed = () => {}, readLaunchConversation = () => ({ state: 'missing' }), findResumeFolder = async () => undefined, stopForShutdown = stop, handoff: handoffDeps = null, latestDefinition = null, log = NO_DELIVERY_LOG, restartHold, stopMarks = createResidentPaneStop(), restartPollMs = 0 }) {
  const entries = new Map();
  const turns = createPendingTurns({ now });
  let queue = Promise.resolve();
  let closed = false;
  let closing = null;
  let validDefinitions = true;
  let agents = [];
  // 手放しの候補: 回復の一覧に無い常駐（記録だけがある未登録のものを含む）。ID ごとに、候補にした調停の番号（seq）と片付けの段階を持つ。
  // released が false の間は未確定で、記録・起動票・要点・預かった文を残し、定義が戻れば常駐のまま続ける。
  // released は確定済み。確定するのは、停止の要求を引き継ぐ「片付け中の印」（discarding）を記録に保存できた時点（保存できなければ未確定のまま）。
  // 片付けを終えるまで候補に残し、記録は復元元に使わない。stop は停止の要求。handOff は、所有を外して通常のペインへ戻す段階がまだ済んでいない印
  // （protect が true の間は、ペインを常駐として保護し続ける）。
  // released の間に定義が戻っても、登録も起動もしない。片付けが済んでから、stop を引き継いだ空の記録で登録する。
  const candidates = new Map();
  // 回復で手放して片付けを終え、定義の無かった ID と、その停止の状態（stopped・stopCount）。一覧に戻ったと読めたら回復の調停を求め、
  // 停止の状態を引き継いで登録する。控えは登録が済んでから捨てる（登録の前に定義がまた抜けても失わない。メモリだけに持つ）。
  // 保護の判定・未確定の候補の判定・手放しの掃除には使わない。アプリ内で削除した ID は入れない。
  const handedOffStops = new Map();
  // ID ごとの、アプリ内の操作で最後に受け付けた意思（削除した = true、保存し直した・定義が戻って登録した = false）のうち、
  // 運用記録の印（removedInApp）にそろったと確かめていないもの。そろった、または記録が無くなった・置き換わったと確かめたら捨てる。
  // 削除した印のある常駐は、回復の調停で手放しの候補にせず（通常の削除として終える）、停止の状態も控えない。
  const removalMarks = new Map();
  // 印をそろえられない間は周期のたびにやり直すため、同じ ID の同じ内容の警告は1回だけ出す。
  const removalMarkWarnings = new Map();
  const isRemoved = (id, record) => removalMarks.get(id) ?? record?.removedInApp === true;
  // 確定の許可に使う値。latest: 最後に一覧を受け付けた調停の番号。finished: 処理が終わった調停の番号。
  // interrupted: 最後に一覧を受け付けてから、読めない・ファイルが無い・候補の定義が戻った、のいずれかを検知した。
  // awaitingList: 定義ファイルが無いまま、片付け中の候補を抱えて調停した。次に読めた一覧は、候補の ID の有無によらず調停する。
  const handOffGate = { latest: 0, finished: 0, interrupted: false, awaitingList: false };
  // 候補を確定し、片付けを進めてよいか。調停の末尾も tick() も、この判定だけを通す。
  const canConfirm = candidate => !closed && validDefinitions && !handOffGate.interrupted
    && handOffGate.finished === handOffGate.latest && candidate.seq <= handOffGate.finished;
  const unconfirmedHandOffIds = () => [...candidates].filter(([, candidate]) => !candidate.released || candidate.handOff?.protect).map(([id]) => id);
  // 定義が抜けていて、まだ確定していない候補の entry。会話の ID は、定義がある常駐と同じく、保存できるまで手放さない。
  const isHeld = entry => !entry.desired && candidates.get(entry.record.id)?.released === false;
  // 会話を持たない記録。停止の要求と停止の回数は引き継ぐ。
  function blankRecord(id, engine, previous) {
    const stopped = previous?.stopped === true;
    return { version: 1, id, engine, stopped, status: stopped ? 'stopped' : 'starting', termId: null, conversationId: null, failures: 0, error: '', definitionHash: '',
      ...(previous?.stopCount ? { stopCount: previous.stopCount } : {}) };
  }
  function enqueue(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {}); // 呼び出し元へ失敗を返し、後続の停止操作は受け付ける。
    return result;
  }
  // liveConfirmed は「この起動の CLI が生きていることを確かめた」印。画面への通知と states() にだけ載せ、記録（起動票のファイル）には保存しない。
  // 外へ出す口（保存・通知・異常表示・状態の取得・会話の記録）は、定義が無くなった常駐には何も出さない（削除の通知は handOffDeleted だけが出す）。
  function publish(entry) {
    if (!entry.desired) return;
    restartHolds.closeEndedRestartHold(entry, MAX_FAILURES);
    const serialized = JSON.stringify(entry.record);
    const shown = JSON.stringify(view(entry));
    if (entry.published === serialized && entry.publishedView === shown) return;
    if (!entry.corrupt && entry.published !== serialized) files.save(entry.record);
    entry.published = serialized;
    entry.publishedView = shown;
    notify(view(entry));
  }
  // 保存だけを行い、失敗は例外にする（引き継ぎの遷移は、保存に成功してから実行中の値を変える）。通知はしない。record は保存する次の記録（省略時は今の記録）。
  function saveStrict(entry, record = entry.record) {
    if (!entry.desired || entry.corrupt) throw new Error('resident record cannot be saved');
    files.save(record);
    entry.published = JSON.stringify(record);
  }
  // 不要になった起動票の削除（アダプターから受け取る）は、記録がいまの持ち主を指す形で保存できてから実行する。保存できなければ、次の機会に回す。
  const retireLater = entry => task => { (entry.retire ||= []).push(task); };
  function flushRetired(entry) {
    if (!entry.retire?.length) return;
    try { saveStrict(entry); } catch (error) { console.warn('Resident launch ticket is kept until the record is saved:', error.message); return; }
    // 予約のあとに持ち主になった起動票は消さない（最後に保存した持ち主・いまの持ち主・進行中の起動）。
    const keep = new Set([JSON.parse(entry.published).ownerToken, entry.record.ownerToken, entry.token, entry.launchingToken]);
    for (const task of entry.retire.splice(0)) task(keep);
  }
  // 1件の保存の失敗がほかの定義の登録・復元を止めないよう、1件ずつ捕まえる。保存に失敗しても画面への通知は出し、
  // 保存は次の publish（調停・周期の確認）でやり直す（published を更新しないため、差分として残る）。
  function publishSafe(entry) {
    if (!entry.desired) return;
    try { publish(entry); } catch (error) {
      console.error('Resident state could not be saved:', error.message);
      const shown = JSON.stringify(view(entry));
      if (entry.publishedView === shown) return;
      entry.publishedView = shown;
      try { notify(view(entry)); } catch (notifyError) { console.error('Resident state could not be notified:', notifyError.message); }
    }
  }
  // 復元の前の entry は、前回保存された status・termId を「動いている」と見せない（記録そのものは変えない）。
  // restoring は「復元が済んでいない」印。通知と states() にだけ載せ、記録には保存しない。復元が済めば必ず下ろして通知する。
  function showErrorPane(entry) {
    if (entry.desired) showError(entry.record);
  }
  // 停止を求めていて、ペインが消えたことをまだ確かめていない間（番号が残っている間）は、停止中ではなく stopping（停止確認中）として見せる。
  // 記録には保存しない。
  function shownStatus(record, status) {
    return status === 'stopped' && record.termId ? 'stopping' : status;
  }
  // 切り替える前の会話の控えは、画面への通知と states() には出さない。
  function shownRecord(record) {
    const { previousConversation: _kept, codexRefresh: _refresh, countedOwnerToken: _counted, ...shown } = record;
    return shown;
  }
  function view(entry) {
    const confirmed = entry.liveConfirmed === true && !entry.restorePending;
    // ownershipPending は「所有権の復元に失敗していて、停止・再開を受け付けない」印。通知と states() にだけ載せ、記録には保存しない。
    const ownershipPending = !!entry.restoreError;
    // 引き継ぎ（#731）の画面用の値。記録の生の項目（依頼の識別子など）は、画面への通知と states() には出さない。
    const handoffView = { ...(steps ? steps.view(entry) : {}), ...restartHolds.restartView(entry, { now: now(), maxFailures: MAX_FAILURES }) };
    const record = shownRecord(entry.record);
    if (entry.lostPane) return { ...record, ...handoffView, termId: null, liveConfirmed: false, restoring: false, ownershipPending, status: shownStatus(entry.record, entry.record.status) };
    if (!entry.restorePending) return { ...record, ...handoffView, liveConfirmed: confirmed, restoring: false, ownershipPending, status: shownStatus(entry.record, entry.record.status) };
    return { ...record, ...handoffView, termId: null, liveConfirmed: false, restoring: true, ownershipPending,
      status: shownStatus(entry.record, entry.record.stopped ? 'stopped' : entry.record.status === 'error' ? 'error' : 'starting') };
  }
  // 入口（#732）が受け付けた要求を、あとの照合で見分けるための認可の改訂番号（accessEpoch）。「いま許可されているか」ではなく、
  // 「受け付けた時から一度も無効になっていないか」を照合できるよう、許可が途切れうる操作のたびに進める。進める操作:
  // 持ち主のトークンの変更・起動し直しの要求が立つこと（trackAccess の setter）・定義の変更や削除（setDesired）・停止と再開の保存（setStopped）・起動し直しの停止の開始（beforeTerminate）・アダプターが受け付けを止めたこと（advanceAccessEpoch）・定義の読み取りの結果（observeDefinitions: 失敗、定義の内容の変更・欠落）・アプリの終了（close）。
  // 状態が変わっていない保存・再確認では進めない（正当な送信が途中で unconfirmed にならない）。
  function trackAccess(entry) {
    let token = entry.token;
    entry.accessEpoch = 0;
    entry.accessHold = false; // 停止を求められてから、同じ CLI の生存を確かめて接続情報を更新するまで、新しい要求も受け付けない印。
    Object.defineProperty(entry, 'token', { enumerable: true, get: () => token, set: value => { if (value !== token) { token = value; entry.accessEpoch += 1; } } });
    // CLI の終了が分かった（起動し直しの要求が立った）起動は、以後の要求を受け付けない。
    let needsRestart = !!entry.needsRestart;
    Object.defineProperty(entry, 'needsRestart', { enumerable: true, get: () => needsRestart, set: value => { if (value && !needsRestart) entry.accessEpoch += 1; needsRestart = !!value; } });
    return entry;
  }
  function current(entry, revision) {
    return !closed && validDefinitions && entry.desired && !entry.record.stopped && entry.revision === revision;
  }
  // 状態・理由・回数・再起動要求を一緒に更新し、復旧後に異常理由を残さない。
  // engine は理由の文に出すエンジン（既定は記録の engine）。取り消しで記録の engine を元へ戻したあとも、失敗の文は定義の engine を指す。
  function transition(entry, { status = entry.record.status, reason = '', failures = entry.record.failures, needsRestart = entry.needsRestart, engine = entry.record.engine } = {}) {
    Object.assign(entry.record, { status, reason, failures,
      error: reason ? residentMessage(reason, engine) : '' });
    // stop-failed は起動の失敗ではなく、停止のやり直しが続いているため、「自動の起動を止めました」を付けない。
    if (failures >= MAX_FAILURES && reason && !['cli-missing', 'claude-outdated', 'record-corrupt', 'duplicate-panes', 'stop-failed', 'ticket-mismatch', 'pane-unconfirmed', 'holder-unreachable'].includes(reason)) {
      entry.record.error = '3 回続けて起動が止まったため、自動の起動を止めました。' + entry.record.error;
    }
    entry.needsRestart = needsRestart;
    entry.readFailed = false; // 起動結果を読めないことによる異常の印は、状態を移すたびに下ろす（markFailed が立て直す）。
    // 動いていない状態へ移ったら、生存の確認は無効にする。
    if (status !== 'running') entry.liveConfirmed = false;
  }
  // needsRestart（入力枠を待たず、次の調停で起動し直す印）を書く箇所: retry（立てる・既に立っていれば保つ）、tick の生存確認の失敗（立てる）、
  // start の catch（旧 CLI を終了したあとの失敗・取り消しで立てる）。下ろすのは、start の成功（改訂が変わっても起動したペインを使う場合を含む）と、停止の完了（settle・setStopped の停止）だけ。
  // keepStopFailure: 定義の保存（内容を変えた保存・同じ内容での保存）による呼び出し。停止を求められていて、ペインが残り、前回の終了に失敗している
  // （理由が stop-failed）あいだは、停止のやり直しが続いているため状態と理由を保つ（保存で「停止中」に戻さず、次の失敗で同じ案内を繰り返さない）。
  // 「再開」（setStopped(false)）・停止の完了（release の成功）・定義の削除では、この保持を使わず、今までどおり解除される。
  // keepStopFailure の分岐（停止を求められていてペインが残っている間）では、起動し直す印（needsRestart）を計算し直さず、もとの値を保つ（停止の失敗中・停止の終了を待つ間の保存で、あとの「再開」が CLI を起動し直さないため）。
  // keepPane: 「再開」のとき、停止を求められていて、所有しているペインが残っていて、起動し直す印がもともと無い常駐。理由（停止の失敗か、停止の待ちの途中か）によらず、
  // 旧 CLI が生きているかもしれないため、起動し直す印を立てない。先の停止が終わったあと、ペインが消えていれば settle が起動し、残っていれば次の生存確認が決める。
  // next: 定義の保存・読み直しで、このあと採用する定義。
  function retry(entry, { keepStopFailure = false, keepPane = false, next = entry.desired } = {}) {
    entry.restartFailed = false;
    // 上限に達していた起動は数え終えている。回数を戻したあとに手放すときに、数え直さない（「再開」の候補の記録にも、同じ形で残る）。
    if (entry.record.failures >= MAX_FAILURES && entry.record.ownerToken) entry.record.countedOwnerToken = entry.record.ownerToken;
    if (keepPane) {
      transition(entry, { status: 'starting', reason: '', failures: 0, needsRestart: entry.needsRestart });
      return;
    }
    if (keepStopFailure && entry.record.stopped && entry.record.termId) {
      // 停止を求められていてペインが残っている間は、最初の停止の終了を待つ間（理由がまだ stop-failed でない）も、起動し直す印を計算し直さず、もとの値を保つ。
      // 状態と理由は、前回の終了に失敗している（stop-failed）ときだけ保ち、そうでなければ停止中にする。
      const keep = entry.record.reason === 'stop-failed';
      transition(entry, { status: keep ? entry.record.status : 'stopped', reason: keep ? 'stop-failed' : '', failures: 0, needsRestart: entry.needsRestart });
      return;
    }
    // エンジンの切り替えの要求・取り消しでは、起動結果を読めないだけの異常から起動し直さない（CLI の終了は確かめていない）。
    const switching = [entry.desired, next].some(agent => !!agent && agent.engine !== entry.record.engine);
    const unreadOnly = switching && entry.readFailed === true && entry.record.status === 'error';
    const needsRestart = entry.needsRestart || entry.record.stopped || (entry.record.status === 'error' && !unreadOnly) || entry.record.failures >= MAX_FAILURES || !entry.record.termId;
    transition(entry, { status: entry.record.stopped ? 'stopped' : needsRestart ? 'starting' : unreadOnly ? 'running' : entry.record.status, failures: 0, needsRestart });
  }
  // ペインの終了は、ここだけを通す。終了に失敗したとき、定義がもう無ければ、削除の処理は同じペインを終了し直さず手放す（終了のやり直しはしない）。
  // アダプターの中の片付けの終了の失敗（launch・retainErrorPane の catch）は、例外に residentStopFailed の印が付いて届く。
  // 起動の情報を消すのは、終了が済んだあと、会話 ID の保存を確かめられたときだけ。戻り値が false なら何も消していない。
  // termination を渡すと、終了がどの段階まで進んだか（decideStop の stage）を、例外で終わっても呼び出し元が読める。
  async function stopPane(entry, request, termination, beforeSignal = () => passStopGate(entry) === 'ok') {
    const token = request.token;
    // 終了の前に取り直した会話の ID。待つ間に定義が無くなると記録へ反映されないため、終了する起動のトークンと組で控える。
    const onConversation = (conversationId, staleResultId) => { entry.stoppedConversation = { token, conversationId, staleResultId }; };
    // 終了を確かめたあと、会話の保存を待っているペインは、終了の指示を重ねて送らず、保存からやり直す。
    const target = token && entry.endedUnsaved === token ? { ...request, paneEnded: true } : request;
    try {
      const result = await stop(target, { termination, beforeSignal, beforeRelease: () => keepEndedConversation(entry, token), onConversation });
      if (result === false || result === 'deferred') return false;
      keepStoppedConversation(entry, token);
      return true;
    } catch (error) {
      if (error && typeof error === 'object') error.residentStopFailed = true;
      giveUpOnDeletedStop(entry, error);
      throw error;
    }
  }
  // 終了を確かめた起動の会話を、停止の前の控えと、いまの起動結果から選ぶ。控えが無ければ null。
  // 起動結果が取り直しの時点から変わっていれば、そのあと会話が切り替わったため新しい結果を、変わっていなければ控えを使う。
  // 選ぶのはここだけで、終了を確かめたあとに 1 回だけ決める（保存のやり直しでも選び直さない）。
  // staleResultId は起動結果から除外する取り直し前の ID。null は印を消し、undefined は印を変えない。
  function chooseStoppedConversation(entry, token) {
    const taken = entry.stoppedConversation;
    if (!token || taken?.token !== token) return null;
    if (!taken.choice) {
      const { id, engine, termId } = entry.record;
      const current = readLaunchConversation({ id, token, termId, engine, record: entry.record }).resultConversationId;
      const changed = isValidConversationId(current) && current !== taken.staleResultId && current !== taken.conversationId;
      const conversationId = changed ? current : taken.conversationId;
      const stale = taken.staleResultId;
      taken.choice = { conversationId, staleResultId: changed || stale === conversationId ? null : stale };
    }
    return taken.choice;
  }
  // 選んだ会話の ID と、古い起動結果を除外する印を、同じ記録に書く。
  function withConversation(record, token, { conversationId, staleResultId }) {
    const next = { ...record, conversationId };
    if (staleResultId === null) delete next.codexRefresh;
    else if (staleResultId !== undefined) next.codexRefresh = { ownerToken: token, staleResultId };
    return next;
  }
  // 選んだ会話を記録へ反映する（保存の確認は、起動の情報を消す前の keepLaunchedConversation が済ませている）。反映したら true。
  function keepStoppedConversation(entry, token) {
    if (isCandidateLaunch(entry, token)) return false;
    const choice = chooseStoppedConversation(entry, token);
    if (!choice) return false;
    const next = withConversation(entry.record, token, choice);
    Object.assign(entry.record, next);
    if (!next.codexRefresh) delete entry.record.codexRefresh;
    saveHeld(entry);
    return true;
  }
  // 引き継ぎで取りやめた候補・確定していない候補の起動は true。その起動の会話は、元の会話の ID にしない。
  const isCandidateLaunch = (entry, token) => {
    const handoff = entry.record.handoff;
    return steps?.isDiscarded(entry, token) === true || (handoff?.phase === 'switching' && handoff.candidateToken === token && !handoff.rollback);
  };
  // 次の起動し直しが戻る、控えの会話（エンジンの切り替えと、控えを消す前の起動し直し）。戻らなければ null。引き継ぎは控えを使わない。
  function resumedConversation(entry) {
    const { record, desired } = entry;
    const kept = record.previousConversation;
    if (!desired || record.stopped || entry.stopPending || entry.handoffRun || kept?.engine !== desired.engine) return null;
    return desired.engine !== record.engine || kept.conversationId === record.conversationId ? kept : null;
  }
  // 起動の終わり方。持ち主のトークンごとに 1 つだけ控える。起動結果は確定するときに読む。
  // exempt は、起動の失敗に数えない起動（引き継ぎの候補・引き継ぎで扱う終了）。
  // 失敗に数え終えた起動は、記録の countedOwnerToken に持ち主のトークンを残す（失敗回数と同じ保存で書き、アプリを開き直しても数え直さない）。
  function noteEnding(entry, token, exempt = false) {
    if (entry.ending?.token !== token) entry.ending = { token, engine: entry.record.engine, exempt: false, exitReason: null, signaled: false, final: false };
    if (exempt || entry.record.handoff?.candidateToken === token || isCandidateLaunch(entry, token)) entry.ending.exempt = true;
    return entry.ending;
  }
  // 確定するのは、最初の終了の指示を呼ぶ直前（signalEnding）と、指示を送る相手が無いと分かって手放す直前だけ。確定したら変えない。
  function settleEnding(entry) {
    const { record, ending } = entry;
    if (!ending || ending.final || ending.token !== entry.token) return;
    const read = readLaunchConversation({ id: record.id, token: ending.token, termId: record.termId, engine: ending.engine, record });
    ending.exitReason = read.exitReason || null;
    ending.final = true;
  }
  // 最初の終了の指示を呼ぶ直前。引き継ぎのために止める旧 AI は、ここで失敗に数えないと決まる。
  function signalEnding(entry, handoff = false) {
    const ending = noteEnding(entry, entry.token, handoff);
    settleEnding(entry);
    ending.signaled = true;
  }
  // 手放す起動の終わり方を 1 回だけ使う。終了の記録があればその理由で 1 回の失敗、無くて自動で終了の指示を送っていれば（signaled）失敗にしない。
  // いまの定義と違うエンジンの起動は数えない。
  function countEnding(entry, ending) {
    const { token, engine, exempt, final, exitReason, signaled } = ending;
    if (!final || exempt || entry.record.countedOwnerToken === token || !entry.desired || entry.record.stopped || entry.desired.engine !== engine) return;
    const reason = exitReason || (signaled ? null : 'cli-exited');
    if (!reason) return;
    entry.record.countedOwnerToken = token; // 持ち主が元へ戻っても、数え直さない。
    if (['claude-outdated', 'cli-missing'].includes(reason)) entry.record.failures = MAX_FAILURES - 1;
    failed(entry, reason);
  }
  // 控えた終わり方を、確定してから数える。持ち主のトークンと起動結果が有効な間に呼ぶ。
  // release は、確定と計上の間に持ち主を外す処理（外さない呼び出しは省く）。
  function consumeEnding(entry, release = () => {}) {
    settleEnding(entry); // 指示を送らずに手放すことになった起動は、ここで確定する。
    const ending = entry.ending?.token === entry.token ? entry.ending : null;
    release(ending);
    if (ending) countEnding(entry, ending);
  }
  // 起動の会話を、起動結果から読む。一度読めて保存を待つ会話 ID（pendingConversation）があれば、記録の ID の代わりに使う
  // （今回読めた ID → 同じ持ち主・同じエンジンの控え → 記録の ID）。起動結果を読めない回に、前の会話へ戻さないため。
  function readConversation(entry, token) {
    const { record } = entry;
    const held = entry.pendingConversation;
    const pending = held?.token === token && held.engine === record.engine ? held.conversationId : null;
    const read = readLaunchConversation({ id: record.id, token, termId: record.termId, engine: record.engine, record: pending ? { ...record, conversationId: pending } : record });
    return { ...read, pending, conversationId: read.conversationId || pending || record.conversationId };
  }
  // 保存できなかった起動に印を付け、読めた会話 ID を保存できるまで控える。引き継ぎの候補の会話 ID は渡さない。
  function holdUnsaved(entry, token, conversationId) {
    entry.unsavedToken = token;
    if (token && conversationId) entry.pendingConversation = { token, engine: entry.record.engine, conversationId };
  }
  // 旧 AI へ最初の終了の指示を送る直前に通す関門。自動の終了は、ペインが一覧にあってもなくても、すべてここを通す。
  // 同期で判定と保存を終える。resumeFolder は、会話を検索して決まった、控えの会話を開くフォルダ（固定しないときは無い）。呼んだ側は、戻り値を確かめたら、待ちを挟まず指示を送る。
  // 利用者の停止・定義の削除は確かめずに送る。エンジンを切り替えるときは、引き継ぐ会話 ID を読めて、切り替える前の会話を保存できたときだけ送る。
  // 戻る先の会話の控えがあるのに、そのフォルダを使えない間も送らない（前の停止を終えるだけの回は除く）。
  // 終了の指示を始めた印（stopMarks）は、この関門を通ったあとに呼び出し側が保存する。
  // 戻り値: 'ok'（送ってよい）/ 'folder'（控えのフォルダを使えない）/ 'unreadable'（会話 ID を読めない）/ 'unsaved'（保存できない）。'ok' 以外は、次の調停でやり直す。
  function passStopGate(entry, { resumeFolder } = {}) {
    const { record, desired } = entry;
    const switching = !!desired && !record.stopped && desired.engine !== record.engine;
    if (resumeFolder && desired && !record.stopped && !isResumableFolder(resumeFolder)) return 'folder';
    if (!switching) return 'ok';
    const token = entry.token || record.ownerToken;
    const next = { ...record };
    if (token) {
      const read = readConversation(entry, token);
      if (read.state === 'unreadable' && !record.conversationId && !read.pending) {
        entry.unsavedToken = token;
        return 'unreadable';
      }
      // Codex の会話 ID は、次の生存確認の前に起動結果へ書かれていることがある。控える前に取り込む。
      if (read.conversationId && read.conversationId !== record.conversationId && !isCandidateLaunch(entry, token)) {
        next.conversationId = read.conversationId; // 保存できるまで、記録には入れない。
        delete next.codexRefresh;
      }
    }
    keepPreviousConversation(next, { engine: record.engine, conversationId: next.conversationId, cwd: record.cwd });
    try { saveStrict(entry, next); } catch (error) {
      console.error('Resident conversation could not be saved before stop:', error.message);
      holdUnsaved(entry, token, isCandidateLaunch(entry, token) ? null : next.conversationId);
      return 'unsaved';
    }
    delete entry.pendingConversation;
    Object.assign(record, next);
    if (!next.previousConversation) delete record.previousConversation;
    if (!next.codexRefresh) delete record.codexRefresh;
    return 'ok';
  }
  function giveUpOnDeletedStop(entry, error) {
    // アプリの終了で打ち切った停止は、終了専用の停止（close）で扱う。
    if (error?.residentStopFailed === true && !error.residentStopAborted && !entry.desired) entry.ownedOnDelete = false;
  }
  // ペインの解放が確定したとき、番号・トークン・記録の持ち主のトークンを一緒に消す。
  function clearPane(entry) {
    consumeEnding(entry, ending => releaseOwner(entry, ending));
  }
  function releaseOwner(entry, ending) {
    entry.stopPending = false;
    entry.lostPane = false;
    delete entry.unsavedToken;
    delete entry.pendingConversation;
    delete entry.stoppedConversation;
    delete entry.endedUnsaved;
    stopMarks.clearStarted(entry.token || entry.record.ownerToken); // ペインは無い。復元で消失が確定した回は、記録の持ち主の印を消す。
    entry.record.termId = null; entry.token = null; delete entry.record.ownerToken; // 記録の検証は ownerToken の null を認めないため、項目ごと消す。
    delete entry.record.codexRefresh; // 印の持ち主は、もう居ない。
    // 復元で消えたと確かめた起動の起動票と起動結果は、所有を外したあと、記録を保存してから片付ける。
    if (entry.lostCleanup) { retireLater(entry)(entry.lostCleanup); delete entry.lostCleanup; }
    delete entry.record.discardedTokens; // ペインを片付けた。取りやめた候補の CLI も、もう居ない。
  delete entry.record.discardedGone;
    if (ending) entry.ending = null;
  }
  // 会話 ID が、最後に保存に成功した内容にも入っているか（メモリの記録では判定しない）。
  function isConversationSaved(entry, conversationId) {
    try { return hasConversation(JSON.parse(entry.published), { engine: entry.record.engine, conversationId }); } catch { return false; }
  }
  // 保存した記録が、会話の ID（と、指定があれば古い起動結果を除外する印）を持つか。
  function hasConversation(saved, { engine, conversationId, codexRefresh }) {
    return saved.engine === engine && saved.conversationId === conversationId
      && (codexRefresh === undefined || JSON.stringify(saved.codexRefresh || null) === JSON.stringify(codexRefresh));
  }
  // 保存に失敗した回に、残したい内容がディスクの記録にすでにあるかを matches で確かめる。定義が無い・記録が壊れている・記録が無い・読めないときは、無いものとする。
  function isOnDisk(entry, matches) {
    if ((!entry.desired && !isHeld(entry)) || entry.corrupt) return false;
    try {
      const saved = files.read(entry.record.id);
      return !!saved && matches(saved);
    } catch (error) {
      console.warn('Resident record could not be read:', error.message);
      return false;
    }
  }
  // 起動の情報を手放す前に、その起動の最新の会話 ID が保存済みだと確かめる。手放してよければ true。
  // ペインが消えたと確定したら、切り替えの有無・保存できていない印・記録の ID の有無によらず、同じ持ち主の起動結果を読む。
  // false は、保存できないときと、エンジンの切り替えの途中で、記録にも会話 ID が無いまま起動結果を読めないとき。
  // どちらも起動票・起動結果・持ち主のトークンを残し、次の調停でやり直す。停止を求められていれば、読めないことでは待たない。
  // ペインが動いている間の停止は、終了の処理が会話 ID を取り直すため、切り替え中か、保存できていない印（unsavedToken）がある起動だけを確かめる。
  // paneGone は、呼び出し側がペインは無いと確かめているか、このあと終了させるときに true。lost は、呼び出し側がペインは無いと確かめているときだけ true。
  // 停止の前に取り直した会話の ID の控えがあれば、ペインが無くなったあとは chooseStoppedConversation の選択を使う。
  // 定義が抜けた未確定の候補も、同じように、保存できるまで起動の情報を手放さない。
  function keepLaunchedConversation(entry, { paneGone = false, lost = false, token = entry.token || entry.record.ownerToken } = {}) {
    if (lost) settleEnding(entry); // 指示を送る相手は無い。起動の情報を片付ける前に読む。
    const { record, desired } = entry;
    const held = isHeld(entry);
    // 引き継ぎの候補の会話は、確定するまで元の会話の ID にしない。
    if ((!desired && !held) || (held && entry.corrupt) || !token || isCandidateLaunch(entry, token)) return true;
    const switching = !!desired && desired.engine !== record.engine;
    const read = readConversation(entry, token);
    const gone = lost || read.paneGone;
    if (!gone && !switching && entry.unsavedToken !== token) return true;
    const choice = gone ? chooseStoppedConversation(entry, token) : null;
    const conversationId = choice?.conversationId || read.conversationId;
    if (read.state === 'unreadable' && switching && !conversationId) {
      entry.unsavedToken = token;
      return record.stopped || !(paneGone || read.paneGone);
    }
    if (!conversationId) return true;
    const next = choice ? withConversation(record, token, choice) : { ...record, conversationId };
    // 控えから選んだ回は、古い起動結果を除外する印まで保存できていることを確かめる。
    const expected = { engine: record.engine, conversationId,
      ...(choice && choice.staleResultId !== undefined ? { codexRefresh: next.codexRefresh || null } : {}) };
    let saved = false;
    try { saved = hasConversation(JSON.parse(entry.published), expected); } catch { /* まだ一度も保存していない。 */ }
    if (!saved) {
      try {
        if (held) { files.save(next); entry.published = JSON.stringify(next); } else saveStrict(entry, next);
      } catch (error) {
        console.error('Resident conversation could not be saved:', error.message);
        if (!isOnDisk(entry, value => hasConversation(value, expected))) {
          holdUnsaved(entry, token, conversationId);
          return false;
        }
      }
    }
    record.conversationId = conversationId;
    if (next.codexRefresh) record.codexRefresh = next.codexRefresh; else delete record.codexRefresh;
    delete entry.unsavedToken;
    delete entry.pendingConversation;
    return true;
  }
  // 終了を確かめたペインを手放す前の、会話の保存の確認。保存を待つ起動は控え、次の起動の準備でも、終了の指示の前の失敗と分ける。
  function keepEndedConversation(entry, token = entry.token || entry.record.ownerToken) {
    if (keepLaunchedConversation(entry, { paneGone: true, lost: true, token })) return true;
    entry.savePendingToken = token;
    if (isHeld(entry)) entry.endedUnsaved = token; // このペインは終了した。次は保存からやり直す。
    return false;
  }
  // 復元で見つからなかったペインを手放す。手放せない間は、番号と持ち主のトークンを記録に残し（lostPane）、画面にはペインなしとして出す。
  function releaseLostPane(entry) {
    // 復元で消えていた起動は、失敗に数えない（実行中の持ち主のトークンが無いため、終わり方を控えない）。起動できなければ、次の起動で数える。
    if (keepLaunchedConversation(entry, { paneGone: true, lost: true })) { clearPane(entry); return true; }
    entry.lostPane = true;
    transition(entry, { status: entry.record.stopped ? 'stopped' : entry.record.failures >= MAX_FAILURES ? 'error' : 'starting', reason: entry.record.failures >= MAX_FAILURES ? entry.record.reason : '' });
    return false;
  }
  // 戻り値: 手放しを見送ったら false。
  // 終了の指示の前の失敗で見送り、起動の準備なら 'pre-stop-failed' になる回は、deferral.outcome に同じ値を入れる。
  // userStop は、利用者の停止として始めた終了。途中で「再開」を受け付けても変えない。関門と終了を始めた印を通さず、手放す起動を失敗に数えない。
  async function release(entry, deferral = {}, userStop = entry.record.stopped) {
    if (!entry.record.termId) return true;
    entry.heldStopFailure = null; // 引き継いだ停止の失敗は、このやり直しの結果に置き換える。
    // 失敗には、どの停止の要求・どのペインの停止かを残す（isSameStop）。保存で改訂が進んでも、同じ停止が続いているかを判定する。
    const attempt = { stopCount: entry.record.stopCount, termId: entry.record.termId, token: entry.token };
    // 前のアプリから引き継いだ控え（stopPending）は、終了の指示を始めた配下のため、この回の前から終了を確かめられていない。
    const termination = { stage: entry.stopPending ? 'unconfirmed' : null, reason: null, onSignal: () => signalEnding(entry, userStop) };
    if (userStop && entry.token) noteEnding(entry, entry.token, true); // 指示を送らずに手放す回も数えない。
    try {
      // 復元で見つからなかったペインは所有していないため、終了の操作はしない。
      // 所有しているペインは、会話 ID を保存できなくても終了は進め、起動の情報を消すところだけを待つ。
      if (entry.lostPane) { if (!keepLaunchedConversation(entry, { paneGone: true, lost: true })) return false; }
      else {
        // 控えの会話へ戻す場合は、起動と同じ選び方で開くフォルダを決めてから終了する。
        const kept = userStop ? null : resumedConversation(entry);
        const resume = kept ? await findResumeFolder({ engine: kept.engine, conversationId: kept.conversationId, cwd: kept.cwd }) : undefined;
        // 検索の間に戻り先が変わったら送らず、次の調停で選び直す。控えの会話が別の作業フォルダの会話として見つかる間も送らない。利用者の停止・定義の削除は確かめない。
        const gate = () => {
          if (userStop) return true;
          if (entry.keepRunning) return false; // 終了せずに手放す。
          const forced = !entry.desired;
          if (!forced && resumedConversation(entry) !== kept) return false; // 戻り先が変わった回は、見送りを記録せず、次の調停で選び直す。
          if (!forced && resume?.state === 'folder-mismatch') { deferral.outcome = 'pre-stop-failed'; return false; }
          if (passStopGate(entry, { resumeFolder: resume?.folder }) !== 'ok') { deferral.outcome = 'pre-stop-failed'; return false; }
          if (!forced) stopMarks.markStarted(entry.record.termId, entry.token); // このあとすぐ、最初の終了の指示を送る。
          return true;
        };
        if (!await stopPane(entry, { ...entry.record, token: entry.token, preserveConversationId: steps?.isDiscarded(entry, entry.token) === true }, termination, gate)) return false;
      }
    } catch (error) {
      // 利用者の停止は、段階によらず停止の失敗として扱う（markFailed）。監視や引き渡しの確認からの終了だけを、段階で分ける。
      if (!userStop && termination.stage && !error?.residentStopAborted) {
        const action = decideStop({ stage: termination.stage, reason: 'stop-failed', entrance: 'release' });
        if (termination.stage === 'before-signal') { console.warn('Resident stop before signal:', error.message); deferral.outcome = 'pre-stop-failed'; return false; }
        if (action.needsRestart) entry.needsRestart = true;
      }
      if (error && typeof error === 'object') error.residentStop = attempt;
      throw error;
    }
    clearPane(entry);
    // 停止の完了（停止を求められていて、ペインを片付けた）なら、前回の停止の失敗の理由は残さない。
    transition(entry, { status: entry.record.stopped ? 'stopped' : entry.record.failures >= MAX_FAILURES ? 'error' : 'starting', reason: entry.record.stopped ? '' : entry.record.reason });
    entry.runningSince = null;
    saveHeld(entry);
    publishSafe(entry); // ペインはもう片付けた。保存の失敗で呼び出し元の操作を失敗にせず、保存は次の機会にやり直す。
    return true;
  }
  function failed(entry, reason, engine) {
    const failures = Math.min(MAX_FAILURES, entry.record.failures + 1);
    transition(entry, { failures, reason: reason || 'launch-failed', status: failures >= MAX_FAILURES ? 'error' : 'starting', engine });
    publishSafe(entry);
    if (entry.record.status === 'error') showErrorPane(entry);
  }
  // 起動が成功しなかったときは、書き換えた値をすべて元へ戻す（採用するのは、起動が成功してペインを使う場合だけ）:
  //  - engine・conversationId: 起動の前の組へ、組ごと戻す（エンジンを書き換えた起動だけ。同じエンジンなら何も書き換えていない）。改訂が変わらないままの失敗も含む。
  //  - termId・token・ownerToken: アダプターが持ち主を切り替えたときだけ onPane が書く。新しいペインは片付けて外す（clearPane）。既存のペインは、
  //    アダプターが持ち主を戻した印（residentOwnershipRestored）があれば、token・ownerToken を起動の前の値へ戻す。
  //  - definitionHash・runningSince・cwd: 成功のとき（改訂が変わっても起動したペインを使うときを含む）だけ書く。
  //  - status・liveConfirmed: 持ち主を切り替えたときだけ onPane の遷移で starting・未確認になる。生存の確認と調停が決め直す。
  //  - needsRestart・失敗回数・引き継ぎの扱い: 旧 AI の終了の段階と理由から decideStop が決める。
  //  - 失敗の理由の文は、戻した記録の engine ではなく、定義の engine を指す。
  // 引き継ぎの新しい会話の起動（handoffRun: { file, requestId }）は、新しい会話を始め（会話 ID を渡さず、要点のファイルを最初の発言で読ませる）、失敗を起動の失敗の回数に数えない。
  // 戻り値: 'ok'（起動した）/ 'failed'（起動が失敗した）/ 'pre-stop-failed'（終了の指示の前の失敗で、元の CLI はそのまま）/
  //  'cancelled'（終了の直前の確認で外れ、元の CLI はそのまま）/ 'conversation-pending'（旧 CLI の終了を確かめたあと、会話の保存を待つ。
  //  見送りには記録しない。引き継ぎでは返さない）/ 'exhausted'（旧起動の失敗で上限に達した）/
  //  'old-cli-stopped'（旧 CLI の終了を確かめたあとに、起動へ至らなかった。見送りには記録しない。引き継ぎでは返さない）/ undefined（起動しなかった）。
  async function start(entry, replacing = false, screenCurrent = () => true, handoffRun = null) {
    const revision = entry.revision;
    if (!current(entry, revision) || entry.record.failures >= MAX_FAILURES || (entry.record.termId && !replacing)) return;
    if (!canLaunch()) return;
    // 旧ペインが消えていると、起動の途中で起動結果を片付けるため、先に取り込む。
    if (!handoffRun && !keepLaunchedConversation(entry)) {
      return entry.savePendingToken === (entry.token || entry.record.ownerToken) ? 'conversation-pending' : 'pre-stop-failed';
    }
    const agent = entry.desired;
    const before = { engine: entry.record.engine, conversationId: entry.record.conversationId, cwd: entry.record.cwd, token: entry.token, ownerToken: entry.record.ownerToken };
    const switching = !handoffRun && before.engine !== agent.engine;
    // 定義のエンジンが控えのエンジンに戻った起動は、控えの会話を再開する。
    const resume = switching && entry.record.previousConversation?.engine === agent.engine ? entry.record.previousConversation : null;
    let launched = false; // 起動に成功してペインを使うか。使わない起動は、engine・conversationId を元の組へ戻す。
    let reverted = false;
    // エンジンを切り替える起動でも、持ち主を切り替えるまで記録は書き換えない（準備中の保存に、AI の居ない組み合わせを残さない）。
    const conversationId = before.engine === agent.engine ? entry.record.conversationId : resume?.conversationId ?? null;
    const keptResume = !!conversationId && entry.record.previousConversation?.engine === agent.engine
      && entry.record.previousConversation.conversationId === conversationId;
    let replaced = null; // 書き換える直前の engine と conversationId。
    // 旧 AI の終了がどの段階まで進んだか（stage）と、起動に至らなかった理由（reason）。アダプターと、この中の関門が書く。
    // stage が null のままなら、終了を待つ旧 AI が無い起動。
    const termination = { stage: null, reason: null, onSignal: () => signalEnding(entry, !!handoffRun) };
    // この起動が始めた固定と、先行する起動の固定を引き継いだときの、引き継ぐ直前の確認の状態。
    let ownHold = null;
    let inheritedHold = null;
    // 起動へ至らなかった回の戻り値。旧 CLI がそのまま残った回と、終了を確かめた回を分ける。
    const notLaunched = () => (termination.stage === 'confirmed' ? 'old-cli-stopped' : undefined);
    const decide = () => {
      const action = decideStop({ stage: termination.stage, reason: termination.reason, entrance: handoffRun ? 'handoff' : 'switch' });
      if (handoffRun) Object.assign(handoffRun, { action, stage: termination.stage });
      if (action.needsRestart && entry.record.termId && entry.desired && !entry.record.stopped && !closed) entry.needsRestart = true;
      return action;
    };
    const applyEngine = () => {
      if (replaced || entry.record.engine === agent.engine) return;
      replaced = { engine: entry.record.engine, conversationId: entry.record.conversationId };
      entry.record.engine = agent.engine;
      entry.record.conversationId = conversationId;
    };
    const restoreEngine = () => {
      if (launched || !replaced) return;
      Object.assign(entry.record, replaced);
      replaced = null;
      reverted = true;
    };
    const token = randomUUID();
    entry.launchingToken = token;
    const launchedConversation = conversationId;
    // 旧 AI へ最初の終了の指示を送る直前の確認。一覧にあるペイン（beforeTerminate）と、一覧から外れたペイン（beforePaneStop）で同じ順に通す。
    // false なら何も送らない。unlisted は一覧から外れたペインで、道具の保留は行わない。
    // willSignal が false の回（終了の対象が無い）は確認だけを通し、印も道具の保留も残さない。
    // 指示を送る回は、通ったら最後に終了の指示を始めた印を保存する（保存できなければ例外で、何も送らない）。
    const allowStop = ({ resumeFolder, unlisted = false, willSignal = true } = {}) => {
      // 新しいペインでは持ち主がすでにこの起動に切り替わっていて、終了する CLI が無い。
      const stopping = entry.token !== token;
      // 取り消した起動は、旧 AI を終了しない。
      if (!current(entry, revision) || (stopping && entry.token !== before.token)) { termination.reason = 'cancelled'; return false; }
      // スマートフォンなどの送信が本文と Enter を書き終えるまで、終了しない（残りがシェルへ届くため）。
      if (!handoffRun && stopping && willSignal && entry.sendLock) { termination.reason = 'screen'; return false; }
      // 送れないときは終了せず次の周期へ回す（起動の失敗に数えない）。引き継ぎの終了の開始（beforeStop）より前に確かめる。
      if (stopping && passStopGate(entry, { resumeFolder }) !== 'ok') { termination.reason = 'gate'; return false; }
      // 候補が使う定義の指紋も、候補の保存と同じ遷移で残す
      if (handoffRun && handoffRun.beforeStop(token, definitionHash(agent)) !== true) { termination.reason = 'cancelled'; return false; }
      if (stopping && willSignal) stopMarks.markStarted(entry.record.termId, entry.token);
      // 最初の終了の指示の直前（終了する CLI が無ければ、起動コマンドを書く前）から、端末への入力を固定する。
      // 引き継ぎの起動と、元の会話へ戻す途中の起動は、引き継ぎの固定に任せる。
      if (!handoffRun && !entry.record.handoff && (replacing || entry.restartHold)) {
        const edited = entry.record.definitionHash !== '' && entry.record.definitionHash !== definitionHash(agent) && !entry.restrictionChanged;
        const held = entry.restartHold;
        inheritedHold = held ? { hold: held, token: held.token, liveAt: held.liveAt, lostSight: held.lostSight, commandWritten: held.commandWritten } : null;
        beginHold(entry, edited ? 'definition' : 'other');
        if (!held) ownHold = entry.restartHold;
        publishSafe(entry);
      }
      if (!stopping || !willSignal || unlisted) return true; // 終了する CLI が無い・ペインが一覧に無いため、受け付けは止めない。
      entry.stoppingToken = entry.token;
      entry.accessHold = true; // 停止できず同じ CLI が残ったときは、生存を確かめて接続情報を更新してから受け付ける。
      entry.accessEpoch += 1;
      return true;
    };
    // 起動し直しを進めている間は、相談ルームの配達を始めない（終了する CLI や、その後のシェルへ書かない）。
    entry.restarting = replacing && !handoffRun; // 引き継ぎの起動は、記録の handoff で断る。
    try {
      const result = await launch({ termId: replacing ? entry.record.termId : null, definitionChanged: entry.record.definitionHash !== definitionHash(agent), agent, agents: agents.slice(), cwd: resume?.cwd || entry.record.cwd,
        // 控えがある間に新しいペインを作るときは、控えの会話のフォルダで開く（戻したときに、同じペインで再開できる）。
        keepCwd: (handoffRun && before.cwd) || entry.record.previousConversation?.cwd || (switching && before.conversationId ? before.cwd : undefined), pinKeepCwd: !!(handoffRun && before.cwd), conversationId: handoffRun ? null : conversationId, preserveConversation: keptResume,
        resumeCwd: !handoffRun && keptResume ? entry.record.previousConversation.cwd : undefined, retire: retireLater(entry), handoffFile: handoffRun ? handoffRun.file : null, token,
        candidateSessionId: handoffRun ? handoffRun.candidateId : null,
        requireConversation: !handoffRun && entry.record.handoff?.rollback === true,
        // 旧 AI へ最初の終了の指示を送る直前に、1 回だけ呼ばれる（停止で控えた配下の終了と、今の CLI の終了のうち、先に指示を送る側）。終了すると決まったら、この起動の道具の受け付けを止める。
        beforeTerminate: allowStop,
        // 同じペインで旧起動を手放す直前（持ち主の切り替えの前）。手放した起動の失敗で上限に達したら false。
        beforeOwnerSwitch: () => {
          noteEnding(entry, entry.token);
          consumeEnding(entry);
          return entry.record.failures < MAX_FAILURES;
        },
        isCurrent: () => current(entry, revision),
        canRestart: () => {
          if (!current(entry, revision)) { termination.reason = 'cancelled'; return false; }
          if (screenCurrent()) return true;
          termination.reason = 'screen';
          return false;
        },
        // 一覧から外れたペインの終了の直前。
        beforePaneStop: ({ resumeFolder } = {}) => allowStop({ resumeFolder, unlisted: true }),
        termination,
        // 指示を送る相手が無い回も、手放す前に終わり方を控えて確定する。
        beforePaneRelease: () => { noteEnding(entry, entry.token); return keepEndedConversation(entry); },
        // 新しいペインを作る直前。終了する AI が無い起動は終了の指示の直前の関門を通らないため、エンジンが変わる回は、
        // 切り替える前の会話をここで保存する。保存に失敗し、ディスクの記録にも同じ控えが無ければ作らない（記録は元のまま、次の調停でやり直す）。
        beforePaneCreate: () => {
          if (!switching) return true;
          const next = { ...entry.record };
          keepPreviousConversation(next, { engine: entry.record.engine, conversationId: entry.record.conversationId, cwd: before.cwd });
          if (!next.previousConversation) return true;
          try { saveStrict(entry, next); } catch (error) {
            console.error('Resident conversation could not be saved before launch:', error.message);
            const kept = next.previousConversation;
            if (!isOnDisk(entry, saved => ['engine', 'conversationId', 'cwd'].every(key => saved.previousConversation?.[key] === kept[key]))) {
              termination.reason = 'gate';
              return false;
            }
          }
          entry.record.previousConversation = next.previousConversation;
          return true;
        },
        // 戻り値が false なら引き継ぐ会話 ID が変わったため、'exhausted' なら起動の失敗が上限に達したため、この回は起動しない。
        onPaneReleased: (termId, oldToken) => {
          if (entry.record.termId !== termId || entry.token !== oldToken) return true;
          clearPane(entry);
          const exhausted = entry.record.failures >= MAX_FAILURES; // 手放した起動の失敗で上限に達したら、代わりの起動へ進まない。
          if (!entry.record.stopped && !exhausted) transition(entry, { status: 'starting' }); // この回で代わりのペインを作らない場合も、動作中のまま残さない。
          publishSafe(entry);
          // 上限に達した回は、会話 ID が変わった回（次の調停で起動する）と分けて返す。
          return exhausted ? 'exhausted' : entry.record.conversationId === before.conversationId;
        },
        onPane: termId => {
          entry.record.termId = termId; entry.token = token; entry.record.ownerToken = token;
          // 旧 AI の終了の間に取り直した会話 ID を控えに反映する。会話が無ければ、同じエンジンの古い控えを消す。
          if (switching && !replaced) keepPreviousConversation(entry.record, { engine: entry.record.engine, conversationId: entry.record.conversationId, cwd: before.cwd });
          applyEngine();
          entry.accessHold = false; // 持ち主を新しい起動へ切り替えた。
          // 元の会話を開き直す起動票のトークンを保存し、その CLI の生存を確かめるまで復旧を終えない（アプリの再起動をまたいでも判定できる）。
          // 別のエンジンの起動は、元の会話を開き直した起動ではない（会話 ID の一致は、requireConversation が保証する）。
          if (!handoffRun && !switching && entry.record.handoff?.rollback === true) entry.record.handoff.rollbackToken = token;
          transition(entry, { status: 'starting' }); publishSafe(entry);
        } });
      // 旧起動の失敗で上限に達した。持ち主は切り替えず、代わりを起動しない。
      if (result?.exhausted) { entry.needsRestart = true; return 'exhausted'; }
      if (result?.cancelled) {
        // 新しいペインを作ったあとで取りやめた（控えを保存できないなど）ときは、AI が居ないため、次の調停で起動する。
        if (entry.token === token) entry.needsRestart = true;
        termination.reason ||= 'cancelled';
        decide();
        // 終了の指示か、新しいペインの作成を、関門で見送った回（エンジンの切り替えだけで起きる）。
        if (termination.reason === 'gate') return 'pre-stop-failed';
        return handoffRun ? 'cancelled' : notLaunched();
      }
      if (!result || !/^\d+$/.test(result.termId) || (result.conversationId !== null && !isValidConversationId(result.conversationId))) throw new Error('invalid resident launch result');
      // 起動待ちに停止・削除・再編集が届いたら、古い起動を回収する。
      const stillCurrent = current(entry, revision);
      if (!stillCurrent && ((!entry.desired && !entry.keepRunning) || entry.record.stopped || closed)) {
        if (await stopPane(entry, { ...entry.record, termId: result.termId, token })) clearPane(entry);
        return;
      }
      // 起動したペインは、改訂が変わっていても使う（成功と同じ記録）。
      applyEngine();
      launched = true;
      // 起動コマンドを書いた。以後は、この起動の AI が動いたかを確かめて固定を解く。
      if (entry.restartHold) Object.assign(entry.restartHold, { token, commandWritten: true });
      stopMarks.clearStarted(before.token); // 新しい起動を採用した。
      entry.restrictionChanged = false;
      entry.record.termId = result.termId;
      // 引き継ぎの新しい会話の ID は候補として handoff に持つ。確定するまで、元の会話の ID は書き換えない。
      if (!handoffRun && entry.record.conversationId === launchedConversation) entry.record.conversationId = result.conversationId;
      entry.accessHold = false; // 新しく起動した CLI（新しい持ち主のトークン）。
      entry.record.definitionHash = definitionHash(agent);
      // 引き継ぎの候補のフォルダは、確定するまで記録に入れない（元の会話の ID と組のまま保つ）。
      if (result.cwd && !handoffRun) entry.record.cwd = result.cwd;
      entry.token = token;
      entry.record.ownerToken = token;
      delete entry.pendingConversation; // 持ち主が新しい起動に替わった。
      if (entry.record.countedOwnerToken !== token) delete entry.record.countedOwnerToken; // 別の起動を採用した。
      if (entry.record.codexRefresh?.ownerToken !== token) delete entry.record.codexRefresh;
      entry.restored = false;
      entry.runningSince = now();
      entry.needsRestart = false; // 起動に成功した。改訂が変わっていても、起動した CLI は居る（定義の違いは、入力枠を待つ調停が扱う）。
      if (!stillCurrent) return handoffRun ? 'ok' : undefined;
      transition(entry, { status: 'running', needsRestart: false });
      entry.liveConfirmed = false;
      if (!handoffRun) { delete entry.record.discardedTokens; delete entry.record.discardedGone; } // 取りやめた候補の CLI は、この起動で終了した。復旧は、開き直した CLI の生存確認（onLiveConfirmed）が終える。
      publishSafe(entry); // CLI はもう起動している。保存の失敗を起動の失敗として数えず、保存は次の機会にやり直す。
      return 'ok';
    } catch (error) {
      console.warn('Resident launch:', error.message);
      if (error.residentPaneReleased) clearPane(entry);
      else if (error.residentOwnershipRestored === true) { entry.token = before.token; entry.record.ownerToken = before.ownerToken; }
      giveUpOnDeletedStop(entry, error);
      restoreEngine(); // failed() の保存・通知より前に戻す。
      if (error.residentResumeMismatch) return 'pre-stop-failed'; // 何も送らず、失敗に数えず、次の調停で検索し直す。
      // 起動の途中で改訂が変わった（編集・停止・再開・削除）ときは、取り消した古い起動の失敗として数えず、異常にもしない。
      // 残ったペインの後始末の結果（上）だけを反映して正常に戻り、キューに積まれた後続の調停・停止の処理が新しい状態で進める。
      // residentCliStopped は、旧 CLI の終了を確かめたことを示すアダプターの印。
      if (error.residentCliStopped === true) termination.stage = 'confirmed';
      // 段階を書かない失敗（新しいペインの作成など）でも、前のペインの終了を確かめられないものは、終了の未確認として扱う。
      else if (termination.stage === null && error.reason === 'pane-unconfirmed') termination.stage = 'unconfirmed';
      termination.reason ||= termination.stage !== 'before-signal' || error.reason === 'conversation-missing' ? 'launch-failed' : 'prepare-failed';
      // failed() の保存・通知より前に、起動し直しの印まで決める。
      const action = decide();
      if (action.paneUnconfirmed && current(entry, revision)) { transition(entry, { status: 'error', reason: 'pane-unconfirmed' }); publishSafe(entry); }
      if (handoffRun) return action.handoff === 'keep' ? 'pre-stop-failed' : 'failed'; // 引き継ぎの失敗は、起動の失敗の回数に数えない。
      if (action.paneUnconfirmed) return 'failed';
      if (action.count) { if (current(entry, revision)) failed(entry, error.reason, agent.engine); return notLaunched(); }
      // 終了の指示の前に終わった回と、終了後の会話の保存を待つ回は、次の周期でやり直す。見送りに記録するのは前者だけ。
      if (termination.reason === 'conversation-pending') return 'conversation-pending';
      if (termination.stage === 'before-signal') return 'pre-stop-failed';
      return notLaunched();
    } finally {
      // 停止を始めたあとに元の持ち主へ戻った場合も、生存の確認と接続情報の更新を待つ。
      if (entry.stoppingToken && entry.token === entry.stoppingToken) entry.accessHold = true;
      entry.stoppingToken = null;
      entry.restarting = false;
      restoreEngine(); // 失敗以外の戻り（取り消し・回収）も、ここで戻す。
      const released = !launched && await settleUnsentHold(entry, termination, ownHold, inheritedHold);
      if (reverted || released) publishSafe(entry);
      entry.launchingToken = null;
      flushRetired(entry);
    }
  }
  // 固定中の起動の、最新の生存確認の結果を控える。確かめられなかった間は、固定を解かない。
  function noteRestartLiveness(entry, token, live) {
    const hold = entry.restartHold;
    if (!hold || hold.token !== token) return;
    hold.lostSight = live !== true;
    if (hold.lostSight) hold.liveAt = null;
  }
  async function probeAlive(entry, token) {
    try { return await alive({ ...entry.record, token }); } catch (error) { console.warn('Resident restart liveness:', error.message); return null; }
  }
  // 起動に至らず、終了の指示も送っていない回の固定の扱い。固定を解いたら true。
  async function settleUnsentHold(entry, termination, ownHold, inheritedHold) {
    if (termination.stage !== null && termination.stage !== 'before-signal') return false;
    // 先行する起動の固定は解かない。その起動の AI が残っていれば、確認の状態を戻して確かめ続ける。
    if (inheritedHold) {
      const { hold, ...previous } = inheritedHold;
      if (entry.restartHold === hold && previous.token && previous.token === entry.token) Object.assign(hold, previous);
      return false;
    }
    // この回が始めた固定は、元の AI が残っていると確かめられたときだけ解く（起動し直す印がある間は、固定を続ける）。
    if (!ownHold || entry.restartHold !== ownHold || entry.needsRestart || !entry.record.termId) return false;
    const token = entry.token;
    const live = await probeAlive(entry, token);
    if (entry.restartHold !== ownHold || entry.token !== token) return false;
    if (live === true) { entry.restartHold = null; return true; }
    ownHold.token = token; // 確かめられるまで固定を続け、周期の確認で確かめる。
    return false;
  }
  // 復元した CLI の画面の状態を取れなかった周期に、所有トークンと起動の世代を照合し直し、同じ CLI の状態（プロセスの追跡）の復元をやり直す。同じ CLI だと確かめられたときだけ true。
  async function reverify(entry) {
    const token = entry.token;
    const revision = entry.revision;
    const termId = entry.record.termId;
    if (!token || !termId || !entry.desired) return false;
    let restored;
    try { restored = await restore({ ...entry.record }, { verifyOnly: true }); } catch (error) { console.warn('Resident re-verification:', error.message); return false; }
    return !!restored && restored.token === token && String(restored.termId) === String(termId) && !!entry.desired && entry.token === token && entry.revision === revision;
  }
  const steps = handoffDeps ? createHandoffSteps({ deps: { ...handoffDeps, reverify,
    // 手放しの候補の要点は、引き継ぎをやめても確定まで残す。
    removeSummaries: (id, keep) => { if (!candidates.has(id)) handoffDeps.removeSummaries(id, keep); },
    // 確定する候補の起動票のフォルダ。
    candidateFolder: (record, token) => readLaunchConversation({ id: record.id, token, termId: record.termId, engine: record.engine, record }).cwd }, now, screen, isScreenCurrent, publishSafe, saveStrict, current, start, maxFailures: MAX_FAILURES, definitionHash,
    turns, restartHold, deliveryAccess, runsDefinition, mayHaveStarted: token => stopMarks.mayHaveStarted(token),
    isRestarting: entry => restartHolds.isRestartHolding(entry, MAX_FAILURES) }) : null;
  function adopt(entry, restored) {
    if (restored.cleanup) retireLater(entry)(restored.cleanup); // 呼び出し側が、記録を保存してから実行する（flushRetired）。
    entry.restrictionChanged = restored.restrictionChanged === true;
    // 記録には保存しない。同じ起動（持ち主のトークン）の間だけ使う。
    entry.agedDefinition = restored.agedDefinition ? { token: restored.token, ...restored.agedDefinition } : null;
    entry.token = restored.token; entry.record.ownerToken = restored.token;
    if (entry.record.countedOwnerToken !== restored.token) delete entry.record.countedOwnerToken; // 別の起動を採用した。
    if (restored.refreshConsumed || entry.record.codexRefresh?.ownerToken !== restored.token) delete entry.record.codexRefresh;
    entry.restored = true; // アプリの再起動で復元した CLI。画面の状態を取れない周期は、状態の復元をやり直す。
    entry.liveConfirmed = false; // 復元しただけでは未確認。次の生存確認で印を付ける。
    entry.runningSince = now();
    const switching = entry.record.handoff?.phase === 'switching';
    const discarded = steps?.isDiscarded(entry, restored.token) === true; // 停止・編集で取りやめた候補の CLI。その会話の ID は元の会話の ID にしない。
    // 終了を確かめていない配下の控えから引き継いだ。会話の復元とは別に、次の調停で停止の確認を終える。
    entry.stopPending = restored.stopPending === true;
    for (const key of ['termId', 'engine', 'conversationId', 'definitionHash', 'cwd']) {
      if (restored[key] === undefined) continue;
      // 段階 2/2 の復元: 動いているペインが候補なら、その会話 ID は候補として控える。元の会話の ID は書き換えない。
      if (key === 'conversationId' && (switching || discarded)) {
        const handoff = entry.record.handoff;
        if (switching && restored.token === handoff.candidateToken && restored.conversationId && !handoff.candidateId && !discarded) handoff.candidateId = restored.conversationId;
        continue;
      }
      if (key === 'cwd' && (switching || discarded)) continue; // 候補のフォルダも、元の会話の組にしない。
      entry.record[key] = restored[key];
    }
    if (discarded && !entry.record.stopped) entry.needsRestart = true; // 取りやめた候補は使わず、元の会話で起動し直す。
    const relaunch = restored.relaunch === true && !entry.record.stopped; // 切り替えの途中の起動票を使わず、元の起動票で引き継いだ。AI は居ないため起動し直す。
    // 終了の指示を始めたまま終わった旧 AI は、残っていることがある。起動し直すまで、道具の受け付けを保留する。
    const held = stopMarks.isStarted(restored.token);
    // 指示を送ったあとの終了の記録は、自分で終了した記録と区別できないため、手放すときに数えない。
    if (held) { entry.accessHold = true; noteEnding(entry, restored.token, true); }
    if (relaunch || held) entry.needsRestart = true;
    steps?.releaseStaleDiscarded(entry);
    transition(entry, { status: entry.record.stopped ? 'stopped' : entry.record.failures >= MAX_FAILURES ? 'error' : relaunch || held ? 'starting' : 'running', reason: entry.record.failures >= MAX_FAILURES ? entry.record.reason : '' });
  }
  // 復元で所有権を照合したあと、動いている CLI の「起動中」表示を2秒間隔の確認まで待たせないよう、生存確認を1回行う。
  // 調停のキューの外で行い（reconcile は待たない）、遅い確認が後続の定義の登録・停止の受け付けを塞がない。
  // 確かめられたとき（true）だけ印を付け、不明（null）・停止の判定は通常の確認（tick）に任せる。
  // 確認の間に停止・再開・編集・削除・終了が来たら、古い結果は捨てる（要求のたびに revision が進み、起動し直せば token が変わる）。
  async function confirmRestored(entry) {
    if (entry.record.status !== 'running' || !entry.record.termId || entry.record.stopped || entry.needsRestart || !entry.desired) return;
    if (closed) return;
    const token = entry.token;
    const revision = entry.revision;
    let live;
    try { live = await alive({ ...entry.record, token }); } catch { return; }
    if (live !== true || closed || entries.get(entry.record.id) !== entry || !entry.desired
      || entry.token !== token || entry.revision !== revision
      || entry.record.stopped || entry.needsRestart || entry.record.status !== 'running') return;
    entry.liveConfirmed = true;
    publishSafe(entry);
    steps?.onLiveConfirmed(entry); // 再起動で復元した、元の会話を開き直した CLI も、同じ判定で復旧を終える。
  }
  let tickCount = 0; // 監視の周期の通し番号。
  // 切り替えたエンジンの起動を確かめた（入力欄が一度見え、生存を確かめた状態が 60 秒続いた）ら、切り替える前の会話の控えを消す。
  // 定義を別のエンジンへ戻して、起動し直しを待っている間は消さない。生存を確かめた周期にだけ呼ぶ。
  // 画面の取得は応答が遅いことがあるため、調停のキューでは待たない（同じ起動への取得は、同時に 1 件だけ）。
  function releasePreviousConversation(entry) {
    if (!entry.record.previousConversation || entry.desired?.engine !== entry.record.engine) return;
    const token = entry.token;
    if (entry.confirmation?.token !== token) entry.confirmation = { token, liveSince: null, liveTick: null, accepted: false, checking: false };
    const confirmation = entry.confirmation;
    // 直前の周期でも生存を確かめたときだけ持ち越す。確かめられない周期（例外・見送りを含む）があれば、数え直す。
    if (confirmation.liveTick !== tickCount - 1) confirmation.liveSince = now();
    confirmation.liveTick = tickCount;
    if (confirmation.accepted) {
      if (now() - confirmation.liveSince < STABLE_RUNNING_MS) return;
      delete entry.record.previousConversation;
      publishSafe(entry);
      return;
    }
    if (confirmation.checking) return;
    confirmation.checking = true;
    const revision = entry.revision;
    void checkInputAccepted({ screen, termId: entry.record.termId, engine: entry.record.engine }).then(accepted => {
      confirmation.checking = false;
      if (accepted && !closed && entry.revision === revision && entry.token === token && !entry.record.stopped) confirmation.accepted = true;
    });
  }
  const pollRestartHolds = () => Promise.all(closed ? [] : [...entries.values()].filter(entry => entry.restartHold).map(checkRestartHold));
  // 固定がある間だけ動かす周期。restartPollMs を渡さなければ、呼ぶ側が pollRestartHolds を呼ぶ。
  let restartPoll = null;
  function beginHold(entry, cause) {
    restartHolds.beginRestartHold(entry, cause, now());
    if (!restartPollMs || restartPoll || closed) return;
    restartPoll = setInterval(() => {
      if (closed || ![...entries.values()].some(held => held.restartHold)) { clearInterval(restartPoll); restartPoll = null; return; }
      pollRestartHolds().catch(error => console.warn('Resident restart check:', error.message));
    }, restartPollMs);
    restartPoll.unref?.();
  }
  // 固定中の常駐の起動を確かめて、入力を戻す。画面の取得は調停のキューでは待たない。
  function checkRestartHold(entry) {
    const hold = entry.restartHold;
    if (!restartHolds.isRestartHolding(entry, MAX_FAILURES) || !restartHolds.isRestartedAlive(entry)) {
      hold.liveAt = null;
      publishSafe(entry); // 固定の終了と、帯の段階の移り変わりを伝える（変化が無ければ何も送らない）。
      return null;
    }
    hold.liveAt ??= now();
    publishSafe(entry);
    if (now() - hold.since < restartHolds.MIN_HOLD_MS || hold.checking) return null;
    hold.checking = true;
    return releaseRestartHold(entry, hold, now() - hold.liveAt >= restartHolds.SCREEN_FALLBACK_MS)
      .catch(error => console.warn('Resident restart screen:', error.message)).finally(() => { hold.checking = false; });
  }
  // 入力先が新しい AI だと、解除の直前に確かめて固定を解く。withoutScreen は、画面を判定できないまま待つ時間が過ぎた回。
  async function releaseRestartHold(entry, hold, withoutScreen) {
    const { token } = hold;
    const { termId, engine } = entry.record;
    const same = () => !closed && entry.restartHold === hold && hold.token === token
      && restartHolds.isRestartHolding(entry, MAX_FAILURES) && restartHolds.isRestartedAlive(entry);
    let snapshot = null;
    if (!withoutScreen) {
      snapshot = await screen(termId);
      if (!same() || !isInputOrChoiceShown(snapshot, engine)) return;
    }
    const live = await probeAlive(entry, token);
    if (!same()) return;
    noteRestartLiveness(entry, token, live);
    // 画面を根拠にする回は、確かめている間に画面が変わっていれば解かない（次の回で確かめ直す）。
    if (live !== true || (!withoutScreen && !isScreenCurrent(termId, snapshot))) return;
    entry.restartHold = null;
    publishSafe(entry);
  }
  // 所有権の再照合。失敗の例外はログに残すだけで、カードの理由・状態・失敗回数は変えない（最初の失敗で付いた理由を、復元できるまで保つ）。
  // false を返し、呼び出し側はその常駐の監視・起動へ進まない。
  async function recoverOwnership(entry) {
    if (!entry.restoreError) return true;
    let restored;
    try { restored = await restore({ ...entry.record }, { onLost: cleanup => { entry.lostCleanup = cleanup; } }); } catch (error) {
      if (!entry.desired) return false; // 照合の間に定義が無くなったものは、例外も採用せず、手放す調停に任せる。
      console.warn('Resident ownership recovery:', error.message);
      entry.restoreToken = error.matchedToken || entry.restoreToken || null; // 照合できた起動票のトークン（候補かの見分けに使う）
      // 次に利用者ができることが決まっている失敗は、案内を差し替える。
      if (['ticket-mismatch', 'holder-unreachable'].includes(error.reason) && entry.record.reason !== error.reason) { transition(entry, { status: 'error', reason: error.reason }); publishSafe(entry); }
      return false;
    }
    if (!entry.desired) return false; // 照合の間に定義が無くなったものは、結果を採用せず、手放す調停に任せる。
    if (restored) adopt(entry, restored);
    else releaseLostPane(entry);
    entry.restoreError = null;
    entry.restoreToken = null;
    // 別のエンジンで数えた失敗回数は、いまの定義へ持ち越さない（復元に失敗している間の定義の保存では、回数を戻していない）。
    const otherEngine = entry.desired.engine !== entry.record.engine;
    if ((entry.retryAfterRestore || otherEngine) && !entry.record.stopped && !['record-corrupt', 'duplicate-panes'].includes(entry.record.reason)) retry(entry);
    entry.retryAfterRestore = false;
    if (!restored) transition(entry, { status: entry.record.stopped ? 'stopped' : entry.record.failures >= MAX_FAILURES ? 'error' : 'starting', reason: entry.record.failures >= MAX_FAILURES ? entry.record.reason : '' });
    publishSafe(entry); // 所有権の照合は済んでいる。保存の失敗で、あとの停止・再開を失敗にしない。
    flushRetired(entry);
    return true;
  }
  // 定義が無くなった常駐の扱い: 定義が無くなった時点でアダプターが所有しているペインだけを終了する。
  // 所有していない（復元待ち・復元に失敗中など）・終了できなかったペインは、復元も所有権の再照合も終了のやり直しもせず手放し、通常のペインとして残す。
  // 記録・起動票の削除の失敗は通知を止めない（残ったファイルは次の起動の掃除で片付く）。
  // 定義が無くなったとき、そのペインを終了するかは、削除を受けた時点で所有していたか（復元が済み、所有権の復元に失敗していない）で決める。
  function setDesired(entry, next) {
    if (next) entry.keepRunning = false;
    if (!next && entry.desired) entry.ownedOnDelete = !entry.restorePending && !entry.restoreError;
    if (JSON.stringify(next) !== JSON.stringify(entry.desired)) entry.accessEpoch += 1;
    entry.desired = next;
  }
  async function handOffDeleted(entry) {
    const id = entry.record.id;
    const wasCandidate = candidates.has(id);
    if (entry.ownedOnDelete && !entry.keepRunning && entry.record.termId && !entry.lostPane) {
      let aborted = false;
      let ended = false;
      const token = entry.token;
      // 手放しの候補の停止では、起動票を確定まで残す。
      try { ended = await stopPane(entry, { ...entry.record, token, keepLaunch: wasCandidate }); } catch (error) { aborted = !!error.residentStopAborted; console.warn('Resident stop on delete:', error.message); }
      // 停止を待つ間にアプリの終了が始まったら、手放し・記録の削除・通知へ進まず、次の起動の片付けに任せる。終了を試みたペインは、close で止め直さない。
      if (closed) { if (!aborted) entry.ownedOnDelete = false; return; }
      if (entry.desired || wasCandidate || candidates.has(id)) {
        // 終了の指示は済んだ。重ねて送らない。会話の保存を待つ候補は、保存のやり直しが残っている。
        if (ended || entry.endedUnsaved !== token) entry.ownedOnDelete = false;
        if (ended) keepEndedPane(entry, token);
      }
    }
    // 待つ間に定義が戻ったもの・手放しの候補は、ここでは片付けない（候補の片付けは confirmHandOffs）。
    if (entry.desired || wasCandidate || candidates.has(id)) return;
    discardEntry(entry);
  }
  // 終了したペインの番号と持ち主を記録から外す。会話の ID と停止の要求は残し、定義が戻れば続きから扱う。
  function keepEndedPane(entry, token) {
    if (!keepStoppedConversation(entry, token) && !isCandidateLaunch(entry, token)) {
      const { conversationId } = readConversation(entry, token);
      if (conversationId) entry.record.conversationId = conversationId;
    }
    entry.endedToken = token; // このペインは終了した。確定のときに、引き渡すペインとして控えない。
    clearPane(entry);
    saveHeld(entry);
  }
  // 定義が抜けた候補は publish しないため、状態をここで保存する。
  function saveHeld(entry) {
    if (!isHeld(entry) || entry.corrupt) return;
    try { files.save(entry.record); } catch (error) { console.warn('Resident state could not be saved:', error.message); }
  }
  // アプリ内の削除など、手放しの候補でない常駐を手放し、記録・起動票・要点を片付ける。控えられなければ false。
  function discardEntry(entry) {
    const id = entry.record.id;
    // 一覧に無いペインの引き渡しを控えられないうちは、起動票を消さない（次の調停でやり直す）。
    try { deferUnlisted(id, entry.endedToken); } catch (error) { console.warn('Resident hand-off:', error.message); return false; }
    let demoted = [];
    try { demoted = forget(id) || []; } catch (error) { console.warn('Resident hand-off:', error.message); }
    try { files.remove(id); } catch (error) { console.warn('Resident record could not be removed:', error.message); }
    entries.delete(id);
    notifyDeleted(entry, demoted);
    return true;
  }
  function notifyDeleted(entry, demoted) {
    try { notify({ ...shownRecord(entry.record), status: 'stopped', termId: null, deleted: true, demoted }); } catch (error) { console.warn('Resident deletion could not be notified:', error.message); }
  }
  // 候補の確定。停止の要求を「片付け中の印」の付いた記録（会話の参照は持たない）に保存できたら確定する。
  // 保存できなければ、所有を外さず未確定のまま、次の周期でやり直す。
  function commitCandidate(id, candidate, entry) {
    let previous = entry?.record;
    // 記録を読めずに登録した仮の記録は、停止の状態を持たないため、読み直す。読み直せなければ、手放しを止めずに仮の記録で進める。
    if (!previous || entry.corrupt) try { previous = files.read(id) || previous; } catch (error) {
      console.warn('Resident record:', error.message);
      if (!entry) return false;
    }
    const stop = { stopped: previous?.stopped === true, stopCount: previous?.stopCount };
    if (previous) {
      try { files.save({ ...blankRecord(id, previous.engine, stop), discarding: true }); } catch (error) { console.warn('Resident record could not be cleared:', error.message); return false; }
    }
    Object.assign(candidate, { released: true, stop, handOff: { entry, protect: true } });
    entries.delete(id);
    return true;
  }
  // アプリ内の操作の意思を受け付ける。登録している常駐は、次の保存が古い印を書き戻さないように、実行中の記録も合わせる。
  function markRemoval(id, removed) {
    removalMarks.set(id, removed);
    const entry = entries.get(id);
    if (entry && removed) entry.record.removedInApp = true; // 終了を待つ間に記録を保存しても、印を残す。
    else if (entry?.record.removedInApp) {
      delete entry.record.removedInApp;
      entry.published = undefined; // 記録の印を、次の保存で外す。
    }
    saveRemovalMark(id);
  }
  // 運用記録の印を、受け付けた意思にそろえる（再起動をまたいで効かせるため）。読めない・保存できないときも操作は成功のまま、
  // 意思をメモリに持ち続け、片付けのたび・調停のたびにやり直す。
  function saveRemovalMark(id) {
    const removed = removalMarks.get(id);
    try {
      const record = files.read(id);
      if (record && !record.removedInApp === removed) files.save({ ...record, removedInApp: removed });
    } catch (error) {
      if (removalMarkWarnings.get(id) !== error.message) console.warn('Resident deletion mark could not be saved:', error.message);
      removalMarkWarnings.set(id, error.message);
      return;
    }
    removalMarkWarnings.delete(id);
    const candidate = candidates.get(id);
    if (candidate?.released) candidate.stop = { ...candidate.stop, removedInApp: removed }; // 候補が持つ記録の印も合わせる。
    removalMarks.delete(id);
  }
  // 前の起動で片付けが済まなかった記録から、確定済みの候補を作り直す。
  function restoreDiscarding(record, seq) {
    if (!record?.discarding || entries.has(record.id) || candidates.get(record.id)?.released) return;
    candidates.set(record.id, { seq, released: true, stop: record, handOff: { protect: false } });
  }
  // 確定した候補のペインの所有を外し、通常のペインへ戻す。失敗したら false（次の周期でここからやり直す）。
  function handOffCandidate(id, candidate) {
    const { entry } = candidate.handOff;
    let demoted = [];
    try {
      deferUnlisted(id, entry?.endedToken);
      if (entry) demoted = forget(id) || [];
    } catch (error) { console.warn('Resident hand-off:', error.message); return false; }
    delete candidate.handOff;
    if (entry) notifyDeleted(entry, demoted);
    return true;
  }
  // 手放しの候補の確定と片付け。候補の記録・起動票・要点・預かった文を片付けるのは、ここだけ。
  // 印の付いた記録は最後に扱うため、途中で失敗しても、アプリを終了しても、印と停止の要求が残る。
  // 定義が戻っていれば、印の付いた記録を、停止の要求を引き継いだ空の記録へ 1 回の保存で置き換える。戻っていなければ記録を削除する。
  // 調停の順番の最後（ほかの常駐の復元と調停が済んだあと）と、周期の処理で呼ぶ。片付けが済んで、定義が戻っていたものは登録して返す。
  function confirmHandOffs() {
    const released = new Set();
    const returned = [];
    for (const id of [...removalMarks.keys()]) saveRemovalMark(id);
    for (const [id, candidate] of candidates) {
      if (!canConfirm(candidate)) continue;
      if (!candidate.released) {
        const entry = entries.get(id);
        // 利用者が停止を求めた常駐の終了がまだなら、終えてから確定する。
        if (entry && (entry.desired || (entry.ownedOnDelete && !entry.keepRunning && entry.record.termId && !entry.lostPane))) continue;
        if (!commitCandidate(id, candidate, entry)) continue;
      }
      if (candidate.handOff) {
        if (!handOffCandidate(id, candidate)) continue;
        released.add(id);
      }
      const agent = agents.find(item => item.id === id);
      const removed = isRemoved(id, candidate.stop);
      try {
        files.removeLeftovers?.(id);
        // 印を消す・置き換える操作は、片付けの最後の 1 回にする（このあとに失敗しうる片付けを残さない）。
        if (agent) files.save(blankRecord(agent.id, agent.engine, candidate.stop));
        else if (files.removeState) files.removeState(id);
        else files.remove(id);
      } catch (error) {
        console.warn('Resident record could not be removed:', error.message);
        continue;
      }
      candidates.delete(id);
      removalMarks.delete(id); // 記録は無くなったか、印の無い記録に置き換わった。
      removalMarkWarnings.delete(id);
      if (agent) returned.push({ agent, stop: candidate.stop });
      else if (!removed) handedOffStops.set(id, candidate.stop);
    }
    if (released.size) {
      sweepHandoffFiles();
      // 確定に使った一覧を渡し、読み直さない。手放した常駐の ID は、定義が戻っていても含めない。
      try { handOffConfirmed(agents.map(agent => agent.id).filter(id => !released.has(id) && !candidates.get(id)?.released)); } catch (error) { console.warn('Resident hand-off:', error.message); }
    }
    return returned.map(({ agent, stop }) => {
      const entry = trackAccess({ record: blankRecord(agent.id, agent.engine, stop), desired: agent, revision: 0, token: null, runningSince: null, corrupt: '' });
      entries.set(agent.id, entry);
      publishSafe(entry);
      return entry;
    });
  }
  // 片付けを待っている間に定義が戻った常駐の、画面向けの状態。停止・再開は受け付けない（ownershipPending）。
  function cleanupView(agent) {
    const stopped = candidates.get(agent.id).stop?.stopped === true;
    return { id: agent.id, engine: agent.engine, stopped, status: stopped ? 'stopped' : 'starting', termId: null, conversationId: null, failures: 0, reason: '', error: '',
      liveConfirmed: false, restoring: false, ownershipPending: true };
  }
  const cleanupViews = () => agents.filter(agent => candidates.get(agent.id)?.released).map(cleanupView);
  // 定義が無い常駐の要点・預かった文のファイルを、状態ファイルの有無によらず回収する。未確定の候補のものは残す。
  function sweepHandoffFiles() {
    try { handoffDeps?.sweepOrphans?.([...agents.map(agent => agent.id), ...unconfirmedHandOffIds()]); } catch (error) { console.warn('Resident orphan sweep:', error.message); }
  }
  // 定義の無い常駐の記録と起動票を片付ける。失敗したものは、周期の処理でやり直す。
  const orphanRetries = new Set();
  function removeOrphan(id) {
    orphanRetries.delete(id);
    if (agents.some(agent => agent.id === id) || entries.has(id) || candidates.has(id)) return;
    try { deferUnlisted(id); files.remove(id); } catch (error) {
      orphanRetries.add(id);
      console.warn('Resident record could not be removed:', error.message);
    }
  }
  // 調停のあと、引き継ぎが無く取りやめた候補の CLI も居なければ、使われていない要点を片付ける。
  async function settle(entry) {
    try { flushRetired(entry); await settleOnce(entry); } finally {
      // 起動し直しを待つ理由が無くなった（反映した・定義を戻した・定義が無い・停止した・自動の起動を打ち切った）ら、見送りの記録を閉じる。
      // ペインが無いだけでは閉じない（次の調停が起動を試み、見送りが続く）。
      if (!entry.desired || entry.record.stopped || entry.record.failures >= MAX_FAILURES || entry.record.definitionHash === definitionHash(entry.desired)) log.resolved('restart', entry.record.id);
      reportHeldStopFailure(entry);
      if (entry.desired) steps?.cleanupIfIdle(entry);
    }
  }
  // 終了の指示の前の失敗で、定義の反映を見送ったことを記録する。
  function reportPreStopFailure(entry, revision, outcome) {
    if (outcome !== 'pre-stop-failed' || !current(entry, revision) || entry.record.definitionHash === definitionHash(entry.desired)) return;
    log.deferred('restart', entry.record.id, null, 'unknown', 'pre-stop-failed');
  }
  async function settleOnce(entry) {
    if (closed || !validDefinitions) return;
    if (!entry.desired) { await handOffDeleted(entry); return; }
    if (!await recoverOwnership(entry) || closed) return; // 復元できるまで、停止・起動へ進まない。
    if (entry.lostPane) {
      // 会話 ID の回収を終えるまで、停止の完了・起動へ進まない。
      const released = releaseLostPane(entry);
      publishSafe(entry);
      if (!released) return;
    }
    if (entry.stopPending) {
      // 前の停止の確認を終えてから、停止の完了か起動へ進む。
      if (!await release(entry) || closed) return;
    }
    if (steps && !steps.flushPending(entry)) { publishSafe(entry); return; } // 編集・削除の取りやめを保存できるまで、確認も起動し直しも進めない（入力先は固定のまま、次の周期でやり直す）。
    publishSafe(entry);
    if (steps && !entry.record.stopped) {
      const recovered = await steps.recover(entry); // 再起動をまたいだ段階 2/2 は、通常の起動より先に、候補の応答を確かめて確定か元の会話への復旧を決める。
      if (closed || recovered === 'wait') return; // 確かめられない間・保存できない間は、通常の起動へ進めない（入力先は固定のまま、次の周期でやり直す）。
    }
    if (steps && !entry.summaryChecked) { entry.summaryChecked = true; steps.cleanup(entry); } // 起動後の最初の調停で、使われていない要点を片付ける。
    if (entry.record.stopped) {
      await release(entry, {}, true);
      transition(entry, { status: 'stopped', needsRestart: false });
      publishSafe(entry);
      steps?.cleanup(entry);
      return;
    }
    if (entry.needsRestart && entry.record.failures < MAX_FAILURES) {
      const revision = entry.revision;
      reportPreStopFailure(entry, revision, await start(entry, !!entry.record.termId));
      if (!entry.needsRestart) steps?.cleanup(entry);
      return;
    }
    if (entry.record.failures >= MAX_FAILURES) {
      if (!entry.corrupt && !entry.record.termId && retainErrorPane && !entry.errorPaneAttempted && canLaunch()) {
        entry.errorPaneAttempted = true;
        try {
          // 作っている最中に定義が無くなったペインは、状態の変更・保存・通知をせず、番号と token だけを控える。
          // 作成の途中だったペインは所有しているものとして扱い、後続の調停（handOffDeleted）が終了する。
          const take = owned => {
            // 表示だけのペインの起動結果は過去の失敗の写し。失敗には数えない。
            if (entry.desired) { adopt(entry, owned); entry.record.countedOwnerToken = owned.token; publishSafe(entry); return; }
            entry.ownedOnDelete = true; entry.record.termId = owned.termId; entry.token = owned.token;
          };
          const restored = await retainErrorPane({ ...entry.record }, take);
          take(restored);
        } catch (error) {
          if (error.residentPaneReleased) clearPane(entry);
          giveUpOnDeletedStop(entry, error); // 片付けの終了も失敗したペインは、定義が無ければ、終了をやり直さず手放す。
          // 作成の失敗で、カードに出していた起動の失敗の理由を置き換えない。
          throw Object.assign(error, { reason: entry.record.reason || error.reason });
        }
      }
      showErrorPane(entry); return;
    }
    if (entry.record.termId && entry.record.definitionHash !== definitionHash(entry.desired)) {
      const revision = entry.revision;
      // 旧 CLI の移行だけを延期し、定義編集後の復旧を妨げない。
      const defer = (reason, detail) => log.deferred('restart', entry.record.id, null, reason, detail);
      if (entry.sendLock) return defer('busy', 'send-lock');
      if (entry.restrictionChanged && entry.record.handoff) return defer('handoff', 'in-progress');
      if (turns.pending(entry)) return defer('busy', 'turn-pending');
      const stopBlocked = steps?.watchForStop(entry.record.termId); // 画面を取る前に控える。
      const snapshot = await screen(entry.record.termId);
      if (!current(entry, revision)) return;
      if (entry.sendLock) return defer('busy', 'send-lock');
      if (turns.pending(entry)) return defer('busy', 'turn-pending'); // 画面を取る間に文が届いた。
      // 画面の条件は配達と同じ（文章だけの入力待ちは待たない）。書きかけ・処理中・確認待ち・不明時には触れない。
      const check = screenDeliveryCheck(snapshot, now());
      if (check.reason) return defer(check.reason, check.detail);
      if (!isScreenCurrent(entry.record.termId, snapshot)) return defer('unknown', 'screen-changed');
      let blocked = null;
      const outcome = await start(entry, true, () => {
        blocked = entry.sendLock ? { reason: 'busy', detail: 'send-lock' } : turns.pending(entry) ? { reason: 'busy', detail: 'turn-pending' } : stopBlocked?.() || null;
        return !blocked && isScreenCurrent(entry.record.termId, snapshot);
      });
      // 終了の指示の前の失敗、または終了の直前の確認で外れて、元の CLI のまま残った。
      reportPreStopFailure(entry, revision, outcome);
      if (outcome === undefined && current(entry, revision) && entry.record.definitionHash !== definitionHash(entry.desired)) {
        defer(blocked?.reason || 'unknown', blocked?.detail || 'guard-deferred');
      }
      return;
    }
    const revision = entry.revision;
    reportPreStopFailure(entry, revision, await start(entry));
  }
  // 処理の失敗を異常として状態へ反映する（周期の確認・停止の要求で共用）。
  // 処理の間に定義が無くなった・改訂が変わったものは、古い処理の失敗を採用せず（状態を変えず）、あとの調停に任せる。
  // ただし停止の失敗は、同じ停止の要求とペインが続いていれば、改訂が変わっていても採用する（あとの調停がやり直せないことがある）。
  function markFailed(entry, revision, error) {
    if (error?.residentStopAborted || !entry.desired || (entry.revision !== revision && !isSameStop(entry, error?.residentStop))) return;
    // 停止を求められている常駐のペインを終了できなかったときは、起動の失敗ではなく停止の失敗として伝える（次の調停でやり直す）。
    const stopFailed = error?.residentStopFailed === true && entry.record.stopped;
    transition(entry, { status: 'error', reason: entry.corrupt ? 'record-corrupt' : stopFailed ? 'stop-failed' : error.reason || (error.residentPaneUnconfirmed ? 'pane-unconfirmed' : 'launch-failed') });
    entry.readFailed = error.residentUnreadableResult === true;
    publishSafe(entry);
  }
  // release が失敗した停止の要求とペインが、今も続いているか。再開・別の停止の要求・アプリの終了のあとは false。
  function isSameStop(entry, attempt) {
    return !closed && !!attempt && entry.record.stopped && entry.record.stopCount === attempt.stopCount && entry.record.termId === attempt.termId && entry.token === attempt.token;
  }
  // やり直しへ引き継いだ停止の失敗が、やり直し（release）に進めないまま調停が打ち切られたら、状態に出す。
  function reportHeldStopFailure(entry) {
    const error = entry.heldStopFailure;
    if (!error) return;
    entry.heldStopFailure = null;
    if (isSameStop(entry, error.residentStop)) markFailed(entry, entry.revision, error);
  }
  async function isolate(entry, operation) {
    const revision = entry.revision;
    try { await operation(); } catch (error) {
      console.warn('Resident operation:', error.message);
      markFailed(entry, revision, error);
    }
  }
  // retryId: 保存した定義の ID（同じ内容での保存を含む）。異常になっている常駐の失敗回数を戻して再試行するのは、その常駐だけ（ほかの常駐の保存・削除・読み直し・回復では戻さない）。
  // onAccept: 定義を受け付けた時点（戻る前）で、その一覧を渡す。読めない定義・断る定義では呼ばない。
  // recovered: 定義を読めなかったあと、最初に受け付ける一覧（呼び出し元が持つ印）。この一覧に無い常駐は、戻す途中で抜けただけかもしれないため、ペインを終了せず手放す。
  // removedId: アプリ内で削除した定義の ID。recovered でも、そのペインは終了する。
  function reconcile(state, { retryId, removedId, recovered = false, onAccept } = {}) {
    // 壊れた定義は「0 件」と区別し、既存ペインや記録を削除しない。
    validDefinitions = !state.error;
    if (!validDefinitions) { observeDefinitions(state); return enqueue(() => {}); }
    const normalized = state.agents.map(normalize);
    if (normalized.some(agent => !agent) || new Set(normalized.map(agent => agent.id)).size !== normalized.length) {
      validDefinitions = false;
      return Promise.reject(new Error('invalid resident definitions'));
    }
    agents = normalized;
    onAccept?.(agents);
    const desired = new Map(agents.map(agent => [agent.id, agent]));
    const seq = ++handOffGate.latest;
    handOffGate.interrupted = !!state.missing;
    handOffGate.awaitingList = !!state.missing && hasCleanupPending();
    for (const [id, candidate] of candidates) {
      if (!desired.has(id)) continue;
      if (!candidate.released) candidates.delete(id);
      else try { notify(cleanupView(desired.get(id))); } catch (error) { console.warn('Resident state could not be notified:', error.message); }
    }
    if (retryId !== undefined) markRemoval(retryId, false); // アプリ内で保存し直した ID は、前の削除の印を引き継がない。
    if (recovered) {
      // アプリ内で削除した常駐は、終了を待つ間・再起動のあとも候補にせず、通常の削除として終える。
      const hold = (id, record) => { if (!desired.has(id) && !candidates.has(id) && !isRemoved(id, record)) candidates.set(id, { seq, released: false }); };
      for (const [id, entry] of entries) hold(id, entry.record);
      try { for (const record of files.list?.() || []) hold(record.id, record); } catch (error) { console.warn('Resident record list:', error.message); }
    }
    if (removedId !== undefined) {
      handedOffStops.delete(removedId);
      markRemoval(removedId, true);
      // 起動の直後で、片付け中の記録を候補に戻す前の削除は、ここで戻す。所有を外したものは、片付けを続ける。
      try { restoreDiscarding(files.read(removedId), seq); } catch (error) { console.warn('Resident record:', error.message); }
      if (!candidates.get(removedId)?.released) candidates.delete(removedId); // アプリ内の削除は、候補にせず今までどおり扱う。
    }
    for (const entry of entries.values()) {
      const next = desired.get(entry.record.id) || null;
      if (JSON.stringify(next) !== JSON.stringify(entry.desired)) {
        entry.revision++;
        steps?.abortForChange(entry); // 引き継ぎの途中の編集・削除は、引き継ぎをやめて元の会話を保つ。
        if (!entry.corrupt && !entry.restoreError) {
          retry(entry, { keepStopFailure: true, next });
        }
      }
      if (next && entry.record.id === retryId && entry.record.status === 'error' && !entry.corrupt && !entry.restoreError && !['record-corrupt', 'duplicate-panes'].includes(entry.record.reason)) {
        entry.revision++; // 同じ内容での保存でも、再試行より前に始まった処理の古い失敗を採用しない。内容が変わって既に進めていても、改訂は比べるだけなので二重に進めて害は無い。
        retry(entry, { keepStopFailure: true, next });
      }
      // 利用者が停止を求めた常駐は、停止を進める。
      if (!next && entry.desired) entry.keepRunning = recovered && !entry.record.stopped;
      if (entry.record.id === removedId) entry.keepRunning = false;
      // 定義の保存の印。停止を待つ間の保存を、停止の失敗の側で見分ける（同じ内容での保存は、改訂番号が進まないことがある）。
      if (next && (entry.record.id === retryId || JSON.stringify(next) !== JSON.stringify(entry.desired))) entry.saveCount = (entry.saveCount || 0) + 1;
      if (next && (entry.record.removedInApp || removalMarks.get(entry.record.id))) markRemoval(entry.record.id, false);
      setDesired(entry, next);
      // 定義の削除と、起動した定義へ戻す保存は、受け付けた時点で起動し直しを待つ理由が無くなる。調停の順番を待たずに見送りの記録を閉じる
      // （待つ間にまた定義が変わると、新しい見送りが前回の続きとして省かれる）。
      if (!next || entry.record.definitionHash === definitionHash(next)) log.resolved('restart', entry.record.id);
    }
    return enqueue(async () => {
      // 定義を読めず調停できないときは、引き継いだ停止の失敗をここで状態に出す。
      if (closed || !validDefinitions) { for (const entry of entries.values()) reportHeldStopFailure(entry); return; }
      // 復元は遅い（プロセス表の取得を含む）。復元を1件も始める前に、全定義の entry を登録する。
      // 復元が済むまでの entry は restoring として見せ、停止・再開は受け付けない（画面もボタンを押せなくしている）。
      // 前の起動で片付けが済まなかった記録（片付け中の印）は、定義の有無によらず確定済みの候補に戻し、片付けを先に終える。
      let records = [];
      try { records = files.list?.() || []; } catch (error) { console.warn('Resident record list:', error.message); }
      // 削除・保存のときに読めなかった記録は、一覧に出なくても読み直す。
      for (const id of removalMarks.keys()) {
        try { restoreDiscarding(files.read(id), seq); } catch (error) { console.warn('Resident record:', error.message); }
      }
      for (const record of records) restoreDiscarding(record, seq);
      for (const agent of agents) {
        if (entries.has(agent.id) || candidates.get(agent.id)?.released) continue;
        let stored;
        let corrupt = '';
        try { stored = files.read(agent.id); } catch (error) { corrupt = error.message; }
        if (stored?.discarding) { restoreDiscarding(stored, seq); continue; } // 一覧を取れなかったときも、復元元にしない。
        const record = stored || blankRecord(agent.id, agent.engine, handedOffStops.get(agent.id));
        const entry = trackAccess({ record, desired: agent, revision: 0, token: null, runningSince: null, corrupt });
        if (corrupt) { console.warn('Resident record:', corrupt); transition(entry, { status: 'error', reason: 'record-corrupt', failures: MAX_FAILURES }); }
        else {
          if (record.error && !record.reason) transition(entry, { reason: 'launch-failed' });
          // 停止を求められている記録は、前回のプロセスで保存された異常（停止の失敗・起動の失敗・復元の失敗など）を引き継がず、停止中・理由なしから始める。
          // 停止の要求（stopped）とペイン番号は残し、復元のあとの終了が失敗したとき、または復元に失敗したときに、その時点の理由を新たに出す（最初の通知に前回の異常を載せない）。
          if (record.stopped && (record.status === 'error' || record.reason || record.error)) transition(entry, { status: 'stopped', reason: '' });
          // 保持役の復元は番号だけで判断せず、アダプター側で所有権を照合する。復元までは未確認として扱う。
          entry.restorePending = true;
          entry.retryAfterRestore = record.failures >= MAX_FAILURES && !['record-corrupt', 'duplicate-panes'].includes(record.reason);
        }
        entries.set(agent.id, entry);
        // 記録を読めない常駐は仮の記録に印が無いため、登録した意思を控え、読めるようになってから印を外す。
        if (entry.corrupt || entry.record.removedInApp || removalMarks.get(agent.id)) markRemoval(agent.id, false);
        handedOffStops.delete(agent.id); // 停止の状態は、登録した記録が持つ。
        publishSafe(entry);
      }
      stopMarks.settleLegacy([...entries.values()].map(entry => entry.record.handoff?.terminatingToken), [...entries.values()].every(entry => !entry.corrupt));
      // 起動時に、記録はあるが定義が無いもの: ペインには触れず（通常のペインのまま残る）、記録と起動票だけを片付ける。定義を読めないときは、ここへ来ない。
      for (const orphan of records) removeOrphan(orphan.id);
      sweepHandoffFiles();
      // 登録だけ済んで復元していない entry（前回の調停が途中で止まった分を含む）を、まとめて復元する。
      const toConfirm = await restorePendingEntries();
      // 定義が保存直後に変わることもあるため、作成後に最新の一覧を使う。
      for (const entry of entries.values()) {
        if (entry.restorePending && entry.desired) continue; // 復元が済んでいないものは、復元より先に調停しない（次の tick で復元する）。定義が無いものは手放す。
        const next = agents.find(agent => agent.id === entry.record.id) || null;
        if (JSON.stringify(next) !== JSON.stringify(entry.desired)) {
          entry.revision++;
          steps?.abortForChange(entry);
          if (!entry.corrupt && !entry.restoreError) {
            retry(entry, { next });
            entry.retryAfterRestore = false;
          }
        }
        setDesired(entry, next);
        await isolate(entry, () => settle(entry));
      }
      handOffGate.finished = seq;
      for (const entry of confirmHandOffs()) await isolate(entry, () => settle(entry));
      // 全定義の登録と調停が済んでから、待たせない別経路で生存確認する（遅い確認が後続を塞がない）。
      for (const entry of toConfirm) void confirmRestored(entry);
    }).catch(error => { handOffGate.finished = seq; throw error; }); // 途中で失敗した調停も、処理は終わっている。
  }
  // 復元待ちの entry を順に復元する。初回の調停と tick() で共用し、必ずキューの中から呼ぶ。
  // 1件の失敗（復元・保存・通知）がほかの entry を止めない。復元待ちの印は、結果によらず必ず下ろして通知する。
  // 復元の前に届いた編集・削除は record・revision・desired に残っているため、ここでは上書きしない。
  async function restorePendingEntries() {
    const toConfirm = [];
    for (const entry of [...entries.values()]) {
      if (!entry.restorePending) continue;
      if (closed || !validDefinitions) break; // 定義が直るか次の調停で、残りを復元する。
      if (!entry.desired) continue; // 復元待ちの間に定義が無くなったものは、復元せず手放す（調停が引き取る）。印は下ろさず、定義が戻れば次の復元で扱う。
      const record = entry.record;
      let discarded = false; // 復元の間に定義が無くなったら、結果も例外も採用せず捨てる（手放しは調停に任せる）。
      try {
        let restored;
        try { restored = await restore({ ...record }, { onLost: cleanup => { entry.lostCleanup = cleanup; } }); } catch (error) {
          if (!entry.desired) { discarded = true; continue; }
          entry.restoreError = error.message; entry.restoreToken = error.matchedToken || null; transition(entry, { status: 'error', reason: error.reason || 'restore-failed' });
        }
        if (!entry.desired) { discarded = true; continue; }
        if (restored) adopt(entry, restored);
        else if (!entry.restoreError) releaseLostPane(entry); // 復元で見つからなかった。復元の待ちの間、起動はキューの順で進まず（start は調停・tick からだけ、復元待ちの常駐は復元より先に調停しない）、token は記録の ownerToken しか無いため、手放すときは古い ownerToken も一緒に消す。
        if (!entry.restoreError && !record.stopped && !['record-corrupt', 'duplicate-panes'].includes(record.reason)) {
          retry(entry);
          entry.retryAfterRestore = false;
        }
        if (restored && !restored.stopPending && entry.desired) toConfirm.push(entry);
      } catch (error) {
        console.warn('Resident restore:', error.message);
      } finally { if (!discarded) entry.restorePending = false; }
      publishSafe(entry);
      flushRetired(entry);
    }
    return toConfirm;
  }
  // 片付けを終えていない確定済みの候補があるか（前の起動の記録に印が残るものを含む）。
  function hasCleanupPending() {
    if ([...candidates.values()].some(candidate => candidate.released)) return true;
    try { return (files.list?.() || []).some(record => record.discarding); } catch (error) { console.warn('Resident record list:', error.message); return false; }
  }
  // 定義を読む入口のどれかが、読み取りの失敗を検知したとき。受け付け済みの要求は、読めるように戻っても通さない。
  // 定義を読んだ結果を受け取る（保存先のどの入口の読み取りでも同じ）。読み取りの失敗は全常駐の番号を進める。
  // 読めたときは、常駐ごとに前回観測した定義と比べ、内容が変わった・一覧から消えた常駐だけ進める（初めての観測は比べない）。
  // 戻り値が true なら、呼び出し元は回復待ちに戻す（手放しの候補があるうちに、ファイルが無くなった・候補の定義が戻った・回復で手放した定義が戻った）。
  function observeDefinitions(state) {
    const interrupted = handOffGate.interrupted;
    if (state.error) { handOffGate.interrupted = true; for (const entry of entries.values()) entry.accessEpoch += 1; return false; }
    for (const entry of entries.values()) {
      const agent = state.agents.find(item => item.id === entry.record.id);
      const observed = agent ? definitionHash(agent) : null;
      if (entry.observedDefinition !== undefined && entry.observedDefinition !== observed) entry.accessEpoch += 1;
      entry.observedDefinition = observed;
    }
    if (state.missing) { handOffGate.interrupted = true; return candidates.size > 0; }
    if (handOffGate.awaitingList) { handOffGate.interrupted = true; return true; }
    // 片付けを終えたあとに戻った定義は、途中でファイルが無い時間を挟んでいても（interrupted が立ったままでも）、調停を求める。
    // 受け付け済みの一覧にある ID（登録を待っている常駐）は、戻ったと扱い直さない。
    if (state.agents.some(agent => handedOffStops.has(agent.id) && !agents.some(item => item.id === agent.id))) { handOffGate.interrupted = true; return true; }
    // 受け付け済みの一覧にある ID（片付けを待っている常駐）は、戻ったと扱い直さない。
    if (!state.agents.some(agent => candidates.has(agent.id) && !agents.some(item => item.id === agent.id))) return false;
    handOffGate.interrupted = true;
    return !interrupted;
  }
  // 入口の資格情報がいま有効か。許可なら認可の改訂番号を、そうでなければ null を返す。受付時に番号を控え、あとの照合で一致を条件にする。
  // 許可の条件: 最新の定義（latestDefinition。読めない・無いときは不許可）の内容が、起動した CLI の定義と同じ（runsDefinition）・停止の要求が無い・
  // CLI の終了が分かっていない（起動し直しの要求が無い）・停止後の再開で同じ CLI の生存確認と接続情報の更新が済んでいる（ignoreHold で、その更新の判断だけ除く）・取りやめた引き継ぎの候補でない・所有トークンとペインが一致・アプリが終了していない。
  // この資格情報の持ち主の起動について、許可しない状態を見つけたときは、番号を進める（その後に状態が戻っても、受け付け済みの要求は通さない）。
  // options.definition: 呼び出し側が 1 回の読み取りで得た最新の定義（読めないときは undefined、無いときは null）。キーごと渡さなければ latestDefinition で読む。
  // 起動した CLI の定義の内容が、最新の定義と同じか。制限の版だけが古い起動は、起動し直しを待つ間も、当時の式で照合して同じと扱う（#827）。
  // 起動し直しが必要かの判定（settle の definitionHash の比較）には使わない。
  function runsDefinition(entry, latest) {
    if (entry.record.definitionHash === definitionHash(latest)) return true;
    const aged = entry.agedDefinition;
    return !!aged && aged.token === entry.token && entry.record.definitionHash === '' && aged.hash === agedDefinitionHash(latest, aged.restrictionVersion);
  }
  // 許可の判定と配達ログが使う、最新の定義。読めないときは undefined、定義が無いときは null。
  function latestOf(entry, residentId) {
    try { return latestDefinition ? latestDefinition(residentId) : entry.desired; } catch (_) { return undefined; }
  }
  // 起動した CLI の定義から、内容が実際に変わった（削除を含む）と分かるか。配達ログの理由の区別だけに使う（#827）。
  // 読めないときと、起動した定義の識別値が使えず比べられないときは、変わったとは扱わない。
  function definitionChanged(entry, latest) {
    if (latest === undefined) return false;
    if (latest === null) return true;
    const comparable = !!entry.record.definitionHash || (!!entry.agedDefinition && entry.agedDefinition.token === entry.token);
    return comparable && !runsDefinition(entry, latest);
  }
  function paneAccessEpoch({ residentId, ownerToken, termId }, options = {}) {
    const { ignoreHold = false } = options;
    const entry = entries.get(residentId);
    if (!entry) return null;
    const lineage = !!entry.token && entry.token === ownerToken && !!entry.record.termId && String(entry.record.termId) === String(termId);
    const latest = 'definition' in options ? options.definition : latestOf(entry, residentId);
    // 停止を始めた起動は、接続情報の更新の判断（ignoreHold）でも受け付けない。
    const allowed = lineage && entry.stoppingToken !== entry.token && !closed && validDefinitions && !!entry.desired && !entry.record.stopped && !entry.needsRestart && (ignoreHold || !entry.accessHold)
      && !!latest && runsDefinition(entry, latest) && steps?.isDiscarded(entry, entry.token) !== true;
    if (allowed) return entry.accessEpoch;
    if (lineage) entry.accessEpoch += 1;
    return null;
  }
  // 配達の認可の番号と、配達ログが使う分類。判断と記録が食い違わないよう、定義は 1 回だけ読む。
  function deliveryAccess(entry) {
    const definition = latestOf(entry, entry.record.id);
    const epoch = paneAccessEpoch({ residentId: entry.record.id, ownerToken: entry.token, termId: entry.record.termId }, { definition });
    return { epoch, definitionChanged: definitionChanged(entry, definition) };
  }
  function setStopped(id, stopped) { return applyStopped(id, stopped); }

  function applyStopped(id, stopped) {
    const entry = entries.get(id);
    if (!entry || !entry.desired) return Promise.reject(new Error('resident agent not found'));
    // 復元が済んでいない常駐には、停止も再開も受け付けない（記録・revision を変えない）。画面は押せなくしている。
    if (entry.restorePending) return Promise.reject(new Error('resident agent is restoring'));
    if (entry.corrupt) return Promise.reject(new Error(entry.corrupt));
    // 所有権の復元に失敗している間は、保存の前に拒否する（記録・改訂番号を何も変えない）。周期の再照合に成功すれば受け付ける。
    if (entry.restoreError) return Promise.reject(new Error('resident ownership is not restored'));
    if (!stopped && !entry.record.stopped && entry.record.status !== 'error' && entry.record.failures < MAX_FAILURES && entry.record.termId) return enqueue(() => {});
    // 複製した候補に適用し、保存に成功してから entry へ反映する。保存に失敗したら、記録・改訂番号・遷移用の値を何も変えない
    // （失敗を返した要求が、あとの周期の確認で実行されない）。
    const candidate = { record: { ...entry.record }, needsRestart: entry.needsRestart, liveConfirmed: entry.liveConfirmed };
    // 停止を求められている常駐の「再開」: 所有しているペインが残っていて、起動し直す印がもともと無いときは、理由によらず、CLI をそのまま使えるかを次の生存確認に任せる。
    // 破棄する候補（取りやめた引き継ぎの新しい会話）のペインは残さない。元の会話で起動し直す。
    const keepPane = !stopped && entry.record.stopped && !!entry.record.termId && !!entry.token && !entry.needsRestart && steps?.isDiscarded(entry, entry.token) !== true;
    if (!stopped) retry(candidate, { keepPane });
    candidate.record.stopped = stopped;
    // 停止を受け付けた回数。運用記録に永続化する。相談ルームが、停止の前に受け付けた未配達を再開後に届けない判定と、配達の途中で停止と再開が済んだことの判定に使う。
    if (stopped) candidate.record.stopCount = (entry.record.stopCount || 0) + 1;
    steps?.abortForStop(entry, candidate.record, { resume: !stopped }); // 引き継ぎの途中の停止は、引き継ぎをやめて元の会話を保つ（外す候補のトークンも同じ保存で残す）。
    if (!entry.corrupt) {
      try { files.save(candidate.record); } catch (error) {
        console.error('Resident state could not be saved:', error.message);
        return Promise.reject(error);
      }
    }
    entry.revision++;
    entry.restartFailed = false;
    entry.accessEpoch += 1; // 停止・再開のどちらも、それより前に受け付けた入口の要求を無効にする。
    if (stopped) entry.accessHold = true;
    steps?.commitAbort(entry); // 保存に成功してから、実行中の引き継ぎの値を戻す（保存に失敗したときは、確認と期限をそのまま続ける）。
    Object.assign(entry.record, candidate.record);
    for (const key of HANDOFF_KEYS) if (!(key in candidate.record)) delete entry.record[key];
    entry.needsRestart = candidate.needsRestart;
    entry.liveConfirmed = candidate.liveConfirmed;
    entry.published = JSON.stringify(entry.record); // 停止要求はプロセス終了待ちより前に永続化した。通知の失敗は保存の結果と分ける。
    publishSafe(entry);
    // 停止を受け付けて保存できた。この先は settle を通らず終了するため、ここで見送りの記録を閉じる。
    if (stopped) log.resolved('restart', id);
    const revision = entry.revision;
    const saveCount = entry.saveCount;
    const stopCount = entry.record.stopCount;
    return enqueue(async () => {
      if (!entry.desired || !await recoverOwnership(entry)) return; // 保存済みの要求は、復元できたあとの周期で実行される。定義が無くなっていたら、手放す処理に任せる。
      try {
        if (stopped) {
          await release(entry, {}, true);
          transition(entry, { status: 'stopped', needsRestart: false });
          publishSafe(entry);
          steps?.cleanup(entry); // 候補の CLI を終了したあとに、取りやめた依頼の要点を削除する。
        } else await settle(entry);
      } catch (error) {
        // 待ちの途中で定義が無くなったものは、失敗を呼び出し元へ返さない（ペインは手放しの通知で伝わる）。ログは残す。
        if (!entry.desired) { console.warn('Resident operation after deletion:', error.message); return; }
        // 停止の終了を待つ間に定義が保存され、同じ停止の要求が続いていれば、後ろに並んだ保存の調停へ引き継ぎ、結果で返す。
        // 失敗は持っておき、調停がやり直しに進めないまま打ち切られたら、状態に出す（reportHeldStopFailure）。
        if (stopped && entry.saveCount !== saveCount && isSameStop(entry, error.residentStop)) {
          console.warn('Resident stop superseded by a save:', error.message);
          entry.heldStopFailure = error;
          return { superseded: true };
        }
        // 停止の失敗は、周期の確認と同じ形（stop-failed の異常）で、応答を返す前に状態へ反映する。
        // あとから別の停止の要求を受け付けていれば、その要求の停止に任せる。
        if (stopped && entry.record.stopCount === stopCount) markFailed(entry, revision, error);
        throw error;
      }
    });
  }
  // 登録待ちでも停止情報は永続化した記録を使い、登録前後で未読の停止回数が食い違うのを防ぐ。
  // 読めない場合は呼び出し元へ失敗を返し、停止していない・回数 0 と決め付けない。
  // 片付けを終えて記録を削除した常駐は、控えた停止の状態を使う（定義が戻る前後で停止の回数を後戻りさせない）。
  function stopRecord(id) {
    if (typeof id !== 'string') return null;
    return entries.get(id)?.record || (candidates.get(id)?.released ? candidates.get(id).stop : files.read(id) || handedOffStops.get(id) || null);
  }
  return {
    reconcile,
    /**
     * ほかのペインの入口（#732）の資格情報を、いま有効にしてよいか。受付時と、処理の途中（本文の受信後・本文の直前・Enter の直前）で共用する。
     * 現在の定義・所有トークン・ペイン・停止の要求（停止の保存から終了の完了・失敗まで）・アプリの終了を、本体の記録で確かめる。
     */
    isPaneAccessAllowed: (who, options) => paneAccessEpoch(who, options) !== null,
    /**
     * 入口の資格情報がいま有効なら、認可の改訂番号を返す。無効なら null。受付時に控え、処理の途中の照合で一致を条件にする。
     * 許可の条件: 現在の定義と起動時の定義（起動票に対応する定義のハッシュ）が同じ（定義の内容の反映を待つ間は許可しない。制限の版だけが古い起動は許可する）・停止の要求が無い・
     * 停止後の再開で同じ CLI の生存を確かめ終えている・所有トークンとペインが一致・アプリが終了していない。
     */
    paneAccessEpoch,
    /** 定義を読む入口のどれかが読み取った結果（失敗・内容の変更を失効に反映する）。 */
    observeDefinitions,
    /** 手放しの候補のうち、未確定のものの ID。本体は、そのペインを常駐として保護し続ける。 */
    unconfirmedHandOffIds,
    /** 停止後に同じ CLI のまま再開して、生存確認と接続情報の更新が済むのを待っているか（アダプターが、更新するかの判断に使う）。 */
    isAccessHeld: (id, token) => { const entry = entries.get(id); return !!entry && entry.accessHold === true && entry.token === token; },
    /** 受け付けを止めたら認可の改訂番号を進める（定義・ペイン・所有トークンが、いまのものと一致する場合）。 */
    advanceAccessEpoch(id, token, termId) { const entry = entries.get(id); if (entry && entry.token === token && String(entry.record.termId) === String(termId)) entry.accessEpoch += 1; },
    /** 接続情報の更新が済んだ。以後の新しい要求だけを受け付ける。 */
    finishAccessRenewal(id, token) { const entry = entries.get(id); if (entry && entry.token === token) entry.accessHold = false; },
    /** 常駐の改訂番号（停止・編集などで増える）。長い待ちの前後で、同じ状態のままかを確かめるために使う。 */
    revisionOf: id => entries.get(id)?.revision,
    stop: id => setStopped(id, true),
    resume: id => setStopped(id, false),
    states: () => [...[...entries.values()].filter(entry => entry.desired).map(view), ...cleanupViews()],
    tick: () => enqueue(async () => {
      // 固定の確認の周期が動いていないときも戻せるように、ここでも確かめる（画面の取得はこのキューでは待たない）。
      pollRestartHolds().catch(error => console.warn('Resident restart check:', error.message));
      tickCount += 1;
      if (closed || !validDefinitions) return;
      // 調停が途中で止まって残った復元待ちを、監視・調停より先に復元する。
      const toConfirm = await restorePendingEntries();
      for (const id of [...orphanRetries]) removeOrphan(id);
      confirmHandOffs();
      for (const entry of entries.values()) {
        if (closed) return; // アプリの終了が始まったら、次の常駐の監視・調停へ進まない。
        if (entry.restorePending && entry.desired) continue; // 復元を終えられなかったものは、復元より先に監視・調停しない。定義が無いものは手放す。
        await isolate(entry, async () => {
          if (!entry.desired) { await settle(entry); return; } // 定義が無くなったものは、監視も所有権の再照合もせず手放す。
          if (!await recoverOwnership(entry) || closed) return;
          if (entry.stopPending) { await settle(entry); return; }
          if (entry.lostPane) { await settle(entry); return; }
          if (entry.record.termId && !entry.record.stopped && entry.record.failures < MAX_FAILURES && !entry.needsRestart) {
            const token = entry.token;
            let live = null;
            try { live = await alive({ ...entry.record, token }); } catch (error) {
              // エンジンの切り替えを待つ間は、起動結果を読めないことだけでは止めず、生存不明として調停へ進む。終了してよいかは、画面の確認と終了の直前の判定が決める。
              noteRestartLiveness(entry, token, null);
              if (!(error.residentUnreadableResult === true && entry.desired && entry.desired.engine !== entry.record.engine)) throw error;
              if (!entry.record.conversationId) entry.unsavedToken = token;
              console.warn('Resident liveness check:', error.message);
            }
            if (closed || !entry.desired || entry.record.stopped || entry.token !== token) return; // 確認の間に定義が無くなったら、結果を採用せず、手放す調停に任せる。
            noteRestartLiveness(entry, token, live);
            if (live === false || live?.exited === true) {
              // 引き継ぎの新しい会話が終了したときは、起動の失敗に数えず、元の会話へ戻す。
              const handoffConsumed = steps ? steps.onLiveFailed(entry) : false;
              if (handoffConsumed === 'deferred') return; // 元の会話へ戻す記録を保存できない。保留を続け、次の周期でやり直す。
              // AI が自分で終了した。自動で起動し直す間も、端末への入力を固定する。
              if (!handoffConsumed && !entry.record.handoff) beginHold(entry, 'exit');
              const ending = live?.paneLost ? noteEnding(entry, token, !!handoffConsumed) : null;
              const revision = entry.revision;
              const deferral = {};
              if (ending && !await release(entry, deferral)) { reportPreStopFailure(entry, revision, deferral.outcome); return; }
              if (!entry.desired) return;
              // 終了した起動のエンジン（記録の engine）がいまの定義と違うときは、失敗回数・異常の表示に使わず、最新の定義で起動する。
              if (entry.desired.engine !== entry.record.engine) {
                transition(entry, { status: 'starting', needsRestart: true });
                publishSafe(entry);
              } else {
                // 一覧から外れた起動の失敗は、ペインを手放すとき（clearPane）に数え終えている。
                const counted = !!ending || entry.record.countedOwnerToken === token;
                if (!counted) {
                  noteEnding(entry, token, !!handoffConsumed);
                  if (!handoffConsumed) entry.record.countedOwnerToken = token; // 下の失敗回数と同じ保存で残す。
                }
                transition(entry, { needsRestart: true, reason: counted ? entry.record.reason : '', failures: !counted && live?.permanent && !handoffConsumed ? MAX_FAILURES - 1 : entry.record.failures });
                if (handoffConsumed || counted) publishSafe(entry); else failed(entry, live?.reason || 'cli-exited');
              }
            } else if (live === true) {
              entry.ending = null; // 一覧に戻って動いていた。次に外れたときに、終わり方を読み直す。
              delete entry.record.countedOwnerToken; // 動いているため、次の終了は改めて数える。
              transition(entry, { status: 'running', failures: entry.runningSince !== null && now() - entry.runningSince >= STABLE_RUNNING_MS ? 0 : entry.record.failures });
              entry.liveConfirmed = true;
              publishSafe(entry);
              steps?.onLiveConfirmed(entry); // 元の会話を開き直した CLI が生きていれば、復旧を終える。
              releasePreviousConversation(entry);
            }
          }
          if (entry.record.termId && !entry.record.stopped && entry.record.failures >= MAX_FAILURES) {
            // 起動の失敗が上限に達したペインでも、CLI の生存を確かめる（回数と異常の表示は変えず、起動し直さない）。
            // 確かめた結果は、接続情報の保留の解除と受け付けの判断に使われる。固定した入力先は、CLI が終了したと確かめるまで保つ。
            const token = entry.token;
            let live = null;
            try { live = await alive({ ...entry.record, token }); } catch (error) { console.warn('Resident liveness check:', error.message); }
            if (closed || !entry.desired || entry.record.stopped || entry.token !== token) return;
            if ((live === false || live?.exited === true) && steps?.isPinned(entry)) steps.confirmCliGone(entry);
          }
          if (steps && await steps.step(entry)) return; // 引き継ぎが進んだ回は、通常の調停へ進まない。
          await settle(entry);
        });
      }
      for (const entry of toConfirm) void confirmRestored(entry);
    }),
    // staleResultId は、停止の前の取り直しのときだけ渡す（その時の起動結果にあった会話 ID。無ければ null）。
    rememberConversation(id, token, conversationId, { staleResultId } = {}) {
      const entry = entries.get(id);
      if (!entry || !entry.desired || entry.token !== token || !isValidConversationId(conversationId)) return false;
      if (steps?.isDiscarded(entry, token)) return false; // 引き継ぎを取りやめた・戻している最中の新しい会話の ID は、元の会話の ID にしない。
      const handoff = entry.record.handoff;
      if (handoff?.phase === 'switching' && handoff.candidateToken === token && !handoff.rollback) { // 候補の会話 ID。確定するまで元の会話の ID は変えない。
        if (handoff.candidateId !== conversationId) { handoff.candidateId = conversationId; publishSafe(entry); }
        return true;
      }
      if (staleResultId === undefined && isStaleResult(entry.record, token, conversationId)) return true; // 取り直しより前の起動結果。
      // 停止を見送ったあとに届いた会話の ID は、停止の前の控えより優先する。起動結果から受け取った ID は、控えと同じでも控えを捨てる
      // （残すと、前の会話へ戻したあとの停止で控えが選ばれる）。停止の前の取り直しは、自分が作った控え（同じ ID）を残す。
      if (staleResultId === undefined || entry.stoppedConversation?.conversationId !== conversationId) delete entry.stoppedConversation;
      if (staleResultId === undefined || staleResultId === conversationId) delete entry.record.codexRefresh;
      else entry.record.codexRefresh = { ownerToken: token, staleResultId };
      entry.record.conversationId = conversationId;
      if (entry.pendingConversation?.token === token) entry.pendingConversation.conversationId = conversationId; // 控えより新しい ID が届いた。
      publishSafe(entry); // 会話 ID と印は、同じ 1 回の保存で書く。
      if (staleResultId !== undefined && !isConversationSaved(entry, conversationId)) entry.unsavedToken = token;
      return true;
    },
    // アプリの終了。新しい起動・復元・監視は止める。そのうえで、すでに受け付けた削除のうち、まだ終了を試みていない・所有しているペイン（ownedOnDelete と termId があるもの）の終了だけを、
    // まとめて同時に始め、全部の結果を待って完了する（失敗はログだけ）。終了の停止は、アダプターの終了専用の停止（所有の照合とペインの停止だけ。会話 ID の取り直し・起動票の削除はしない）を使う。起動票・記録の削除、トークンの消去、画面への通知はしない（次の起動の片付けが、記録はあるが定義の無いものとして引き取る）。
    // 定義が残っている常駐は、ここでは止めない（保持役のペインは裏で動き続ける。保持役を使わない起動では、ペインはアプリの終了処理 cleanupPtys が通常のペインと同じく終了し、次の起動で記録の会話 ID から起動し直す）。定義の読み込みに失敗しているとき（validDefinitions が false）は、何も終了しない。
    // 引き継ぎ（#731）の入口。端末への入力の入口・画面からの操作から呼ぶ。引き継ぎを使わない構成では何もしない。
    // いま届けてよいか（#733 見回り・#734 相談ルーム向け）。定義 ID で引き、だめなら理由を返す。待ち行列は持たない。
    /** 停止を受け付けた回数（運用記録に永続化した値。相談ルームが、受け付けより前の停止と、配達の間の停止と再開を見分ける）。 */
    stopRevision(id) { return stopRecord(id)?.stopCount || 0; },
    isStopped(id) { return stopRecord(id)?.stopped === true; },
    // 停止を求めたが、停止できたことを確かめられていない。画面の表示の出し分けだけに使う。
    isStopUnconfirmed(id) {
      const record = stopRecord(id);
      if (record?.stopped !== true) return false;
      const entry = entries.get(id);
      return entry ? view(entry).status !== 'stopped' : !!record.termId;
    },
    // options.onDetail: 見送った条件の内部コード（記録用。結果には載せない）。
    async canDeliver(id, options = {}) {
      const entry = typeof id === 'string' ? entries.get(id) : null;
      if (!entry || !entry.desired || !steps) { options.onDetail?.('unregistered'); return { ok: false, reason: 'not-found', message: DELIVERY_REASONS['not-found'] }; }
      return steps.canDeliver(entry, options);
    },
    // 相談ルーム（#734）の新着を、常駐のペインへ届ける。待機中でなければ何も書かず理由を返す。届いたか確認できないとき（unconfirmed）は、呼ぶ側が自動で送り直さない。
    async deliverRoom(id, text, options = {}) {
      const entry = typeof id === 'string' ? entries.get(id) : null;
      if (!entry || !entry.desired || !steps) { options.onDetail?.('unregistered'); return { status: 'not-sent', reason: 'not-found' }; }
      return steps.deliverRoomText(entry, text, options.shouldContinue, options.maxChars, options.onSubmitted, options.onDetail);
    },
    /** 起動し直しで固定中の常駐を確かめる。固定が無ければ何もしない。 */
    pollRestartHolds,
    handoff: {
      // 定義が無くなったあとも、そのペインの CLI を終了するか所有権を手放すまで（entries から外れるまで）、入力先の判定の対象に残す。
      byTermId: termId => [...entries.values()].find(entry => entry.record.termId === String(termId) && !entry.lostPane),
      /** 起動し直しで端末への入力を固定しているか。 */
      isRestarting(termId) { const entry = this.byTermId(termId); return !!entry && restartHolds.isRestartHolding(entry, MAX_FAILURES); },
      /**
       * 起動し直しの固定中の端末への入力の扱い。固定していないときは null。引き継ぎの固定が残る間も、この扱いを先に使う。
       * route が 'pass' のときは、data を端末へ書く。
       * @returns {{route: 'pass'|'drop'|'dock'|'overflow', data?: string}|null}
       */
      restartInput(termId, data, options) {
        const entry = this.byTermId(termId);
        if (!entry || !steps || !restartHolds.isRestartHolding(entry, MAX_FAILURES)) return null;
        const result = restartHolds.restartInputRoute(entry, data, options);
        return result.route === 'hold' ? { route: steps.holdInput(entry, data, options) } : result;
      },
      noteUserInput(termId, data, options) { const entry = this.byTermId(termId); if (entry && steps) steps.noteUserInput(entry, data, options); },
      isHolding(termId) { const entry = this.byTermId(termId); return !!(entry && steps && steps.isHolding(entry)); },
      noteComposition(termId, composing) { const entry = this.byTermId(termId); if (entry && steps) steps.noteComposition(entry, composing === true); },
      holdInput(termId, data, options) { const entry = this.byTermId(termId); return entry && steps ? steps.holdInput(entry, data, options) : null; },
      reserveSend(termId) { const entry = this.byTermId(termId); return entry && steps ? steps.reserveSend(entry) : null; },
      takeHeld(id) { const entry = entries.get(id); return entry && steps ? steps.takeHeld(entry) : []; }, // 定義が無くなったあとも、終了するまでに預かった文字は取り出せる。
      sendNow(id, text) { const entry = entries.get(id); return entry?.desired && steps ? steps.sendNow(entry, text) : Promise.resolve({ ok: false, reason: 'unavailable' }); },
      addPending(id, text) { const entry = entries.get(id); return entry?.desired && steps ? steps.addPending(entry, text) : { ok: false, reason: 'not-found' }; },
      removePending(id, itemId) { const entry = entries.get(id); if (entry?.desired && steps) steps.removePending(entry, itemId); },
      retryNow(id) { const entry = entries.get(id); return entry?.desired && steps ? steps.retryNow(entry) : Promise.resolve({ ok: false, reason: 'unavailable' }); },
      dismiss(id) { const entry = entries.get(id); if (entry?.desired && steps) steps.dismissNotice(entry); },
    },
    isClosed: () => closed,
    close() {
      closed = true;
      abortStopChecks(); // 先にキューへ入った停止の確認を待たない。
      if (!closing) closing = enqueue(async () => {
        if (!validDefinitions) return;
        const pending = [...entries.values()].filter(entry => !entry.desired && entry.ownedOnDelete && !entry.keepRunning && entry.record.termId && !entry.lostPane && entry.endedUnsaved !== entry.token);
        await Promise.all(pending.map(async entry => {
          try { await stopForShutdown({ ...entry.record, token: entry.token }); } catch (error) { console.warn('Resident stop on close:', error.message); }
        }));
      });
      return closing;
    },
  };
}
module.exports = { createResidentRuntime, definitionHash, STABLE_RUNNING_MS, MAX_FAILURES, decideStop };
