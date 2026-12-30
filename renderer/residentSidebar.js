// サイドバーの「常駐エージェント」グループ（issue #730）。
// 状態の対応・文言・件数の計算は純粋な関数に分け、DOM の組み立てと更新は createResidentSidebar が持つ。
// 名前・役割・異常の理由は必ず textContent で入れ、HTML として解釈させない。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKResidentSidebar = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // 引き継ぎ（#731）の画面部品。ブラウザでは先に読み込まれた ResidentHandoffView を使う。
  const HandoffView = typeof module === 'object' && module.exports ? require('./residentHandoffView') : window.ResidentHandoffView;

  const WatchLabels = typeof module === 'object' && module.exports ? require('./paneWatchLabels') : window.VKPaneWatchLabels;

  const STATUS = Object.freeze({
    starting: { label: '起動中', tone: 'starting' },
    handoff: { label: '引き継ぎ中', tone: 'handoff' },
    restarting: { label: HandoffView.RESTART_TEXT.badge, tone: 'starting' },
    idle: { label: '待機中', tone: 'idle' },
    busy: { label: '処理中', tone: 'busy' },
    waiting: { label: '入力待ち', tone: 'waiting' },
    stopping: { label: '停止確認中', tone: 'starting' },
    stopped: { label: '停止中', tone: 'stopped' },
    error: { label: '異常', tone: 'error' },
  });

  const TEXT = Object.freeze({
    label: '常駐エージェント（β）',
    empty: '常駐エージェントはまだありません。名前・役割・ペルソナを決めると、相談ルームで話しかけられます。',
    add: '常駐エージェントを追加',
    reload: '再読み込み',
    windows: 'Windows では常駐エージェントを利用できません。',
    plain: 'この起動では、常駐エージェントの起動や停止はできません（--no-claude / --plain で起動中）。前回から動いているものは、この画面には出ませんが、そのまま動き続けます。',
    setupShell: 'このセットアップ用の起動では、常駐エージェントの起動や停止はできません。前回から動いているものは、この画面には出ませんが、そのまま動き続けます。',
    starting: '起動しています…',
    stopping: '停止しています…',
    resuming: '再開しています…',
    stopFailed: '停止できませんでした。もう一度お試しください。',
    stopChanged: '確認している間に状態が変わりました。',
    stopFailedRetrying: '停止できませんでした。自動でやり直します。',
    resumeFailed: '再開できませんでした。もう一度お試しください。',
    loadFailed: '定義を読み込めませんでした。ファイルを確認してください。',
  });

  // 動いていない起動の理由コードから、グループに出す短い説明を返す。
  function inactiveNote(reason) {
    if (reason === 'windows') return TEXT.windows;
    if (reason === 'plain') return TEXT.plain;
    if (reason === 'setup-shell') return TEXT.setupShell;
    return '';
  }

  // ペイン側の既存の判定（入力待ち・処理中・待機中）。動作中のペインについてだけ意味を持つ。
  // pane は { displayStatus, backgroundWorkRunning } で、displayStatus は入力待ち・裏作業を含む表示用の値。
  function paneKey(pane) {
    if (pane.displayStatus === 'waiting') return 'waiting';
    if (pane.displayStatus === 'running' || pane.backgroundWorkRunning === true) return 'busy';
    return 'idle';
  }

  // 本体の状態を優先し、動作中（running）のときだけペイン側の既存の判定で細分する。
  // 動作中でも、ペインが未登録・CLI の生存が未確認（liveConfirmed）のあいだは起動中として扱う。
  // ランナーは CLI の起動前（claude --help の確認中など）から動いているため、ペインが待機して見えても CLI は動いていない。
  // 状態がまだ届いていない定義（追加直後）と、復元が済んでいない常駐（restoring）も起動中として扱う。
  function statusKey(state, pane) {
    if (!state || state.restoring === true) return 'starting';
    if (state.status === 'stopped') return 'stopped';
    if (state.status === 'stopping') return 'stopping';
    if (state.status === 'error') return 'error';
    // 表示の優先順位: 停止確認中・停止中 > 異常 > 復元待ちの起動中 > 引き継ぎ中 > 起動し直し中 > 通常の起動中 > 入力待ち > 処理中 > 待機中。
    if (HandoffView.isHandingOff(state)) return 'handoff';
    if (state.restartHold) return 'restarting';
    if (state.status !== 'running' || !pane || state.liveConfirmed !== true) return 'starting';
    return paneKey(pane);
  }

  // 復元が済んでいない常駐か（状態がまだ届いていない定義を含む）。停止・再開は受け付けず、カードのボタンを押せなくする。
  function isRestoring(state) {
    return !state || state.restoring === true;
  }

  // 停止・再開を受け付けない状態か。ランタイムの setStopped の先頭の拒否（復元待ち・実行記録の破損・所有権の復元失敗）と1対1で揃える。
  // 復元が済んでいない常駐、所有権の復元に失敗している常駐（ownershipPending）、実行記録が壊れている常駐（理由が record-corrupt）が当たる。
  // カードは状態と理由をそのまま出し、ボタンだけを aria-disabled にする（編集と削除はできる）。所有権の復元失敗は、周期の再照合に成功すると自動で押せるようになる。
  function isOperationBlocked(state) {
    return isRestoring(state) || state.ownershipPending === true || state.reason === 'record-corrupt';
  }

  // 停止の確認の文を選ぶための状態。確認は常に出し、文だけを実際のペインの状態（処理中・裏作業・入力待ち）で選ぶ。
  // 生存確認の印が無いだけで処理中を見落とさない（アプリの起動し直しで復元した直後など）。
  // 起動中（starting）でも、ペイン（termId）が画面にあるときは、ペインの実際の状態で選ぶ（停止の失敗のあとの「再開」で CLI をそのまま使うあいだは、生存確認まで starting のままペインが動いている）。
  // 新しいペインで CLI を起動している間は、記録に termId が無い（または画面にペインが無い）ため、これに当たらない。カードの表示（statusKey）は変えない。
  function confirmKey(state, pane) {
    if (state?.status === 'running' && state.restoring !== true && pane) return paneKey(pane);
    if (state?.status === 'starting' && state.restoring !== true && state.termId && pane) return paneKey(pane);
    return statusKey(state, pane);
  }

  // 2行目に出す文言と種類。異常は理由の全文を省略せずに出す。
  function hasConversationId(state) {
    return typeof state?.conversationId === 'string' && state.conversationId !== '';
  }
  function subtitle(key, error, state = null) {
    if (key === 'error') return { kind: 'error', text: typeof error === 'string' ? error : '' };
    if (key === 'starting') return { kind: 'starting', text: TEXT.starting };
    if (key === 'stopping') return { kind: 'starting', text: '停止できたか確認しています。' };
    if (key === 'handoff') return { kind: 'starting', text: HandoffView.subtitleFor(state) };
    return { kind: 'none', text: '' };
  }

  // 停止を押したときの確認文。停止はいつも確認する（待機中・起動中などは短い確認、処理中・入力待ちは影響も添える）。
  // 会話 ID が記録に無いときは、「会話は残り、「再開」で続きから始められます。」を「「再開」でもう一度起動できます。」に置き換える。
  function stopConfirmation(name, key, backgroundWorkRunning, hasConversation = true) {
    const background = backgroundWorkRunning ? '裏で作業が動いています。' : '';
    const after = hasConversation ? '会話は残り、「再開」で続きから始められます。' : '「再開」でもう一度起動できます。';
    if (key === 'busy') {
      return `「${name}」は処理中です。${background}停止すると、実行中の応答が中断されます。${after}停止しますか？`;
    }
    if (key === 'waiting') {
      return `「${name}」は入力待ちです。${background}停止すると、待っている質問に答えられなくなります。${after}停止しますか？`;
    }
    return `「${name}」を停止しますか？${after}`;
  }

  // 停止・再開のどちらを出すか。停止は起動中・動作中、再開は停止確認中・停止中・異常のとき。
  // 起動し直しの固定中は、カードが異常でも停止を出す（帯が案内する停止と再開の手順を行えるように）。
  function toggleAction(key, state = null) {
    if (state?.restartHold && !state.stopped) return 'stop';
    if (key === 'stopping' || key === 'stopped' || key === 'error') return 'resume';
    return 'stop';
  }

  // 折りたたみ中の見出しに出す件数。0 件のものは含めない。
  function summaryCounts(keys) {
    const waiting = keys.filter(key => key === 'waiting').length;
    const error = keys.filter(key => key === 'error').length;
    return [
      ...(waiting ? [{ kind: 'waiting', text: `入力待ち ${waiting}` }] : []),
      ...(error ? [{ kind: 'error', text: `異常 ${error}` }] : []),
    ];
  }

  // 停止が完了した状態か。停止中で、ペインももう無い。停止に失敗したあとの状態（停止中の印は付いても、ペインが残っている）と区別する。
  // 停止の成功の応答も、失敗のあとの周期の確認による完了の通知も、この1つの判定で見る。
  function isStopCompleted(state) {
    return !!state && state.status === 'stopped' && !state.termId;
  }

  // 状態が変わったときに読み上げる文。初回（前の状態が無い）と変化なしは null。
  // 停止の失敗は止まっていないので、「異常で止まりました」とは言わず、理由の文（「停止できませんでした。…」で始まる。ランタイムは停止の失敗に定型の接頭辞を付けない）で伝える。
  // CLI が無い・古い・制限を確かめられない・元の会話の記録が無いため、起動しなかったときは「起動できませんでした」と伝える。
  // AI の終了や引き継ぎを確かめられていないときは「異常が起きました」。「止まりました」は、AI の終了を確かめたときだけ使う。
  // previousReason: 前回の通知の理由。表示キーが同じ error のままでも、起動の失敗などから停止の失敗（stop-failed）へ理由だけが変わったときは1回読み上げる。
  // stop-failed のまま変わらない通知（停止のやり直しの途中の保存・周期の通知）と、ほかの理由どうしの変化は読み上げない。
  function announcement(previousKey, nextKey, name, error, reason, previousReason = '') {
    if (!previousKey) return null;
    if (previousKey === nextKey) {
      return nextKey === 'error' && reason === 'stop-failed' && previousReason !== 'stop-failed' ? `${name}を${error || ''}` : null;
    }
    if (nextKey === 'waiting') return `${name}が入力待ちになりました`;
    if (nextKey === 'error' && reason === 'stop-failed') {
      return `${name}を${error || ''}`;
    }
    if (nextKey === 'error' && ['cli-missing', 'claude-outdated', 'restriction-unconfirmed', 'conversation-missing'].includes(reason)) return `${name}を起動できませんでした。${error || ''}`;
    // ペインの終了や接続を確かめられていない場合は、止まったとは言わない。
    if (nextKey === 'error' && ['pane-unconfirmed', 'ticket-mismatch', 'holder-unreachable', 'restore-failed', 'duplicate-panes', 'ownership-mismatch', 'record-corrupt'].includes(reason)) return `${name}で異常が起きました。${error || ''}`;
    if (nextKey === 'error') return `${name}が異常で止まりました。${error || ''}`;
    return null;
  }

  const ANNOUNCE_GAP_MS = 1000;
  // 複数の文を、区切りが崩れないよう「。」でつなぐ（例: 「Aを再開しました。Bが入力待ちになりました」）。
  function joinAnnouncements(texts) {
    return texts.map((text, index) => index < texts.length - 1 && !text.endsWith('。') ? text + '。' : text).join('');
  }

  // 定義の並び（定義順）と、グループの表示内容が変わったかを判定する鍵。変わったときだけ作り直す。
  function structureKey({ mode, ids, note }) {
    return JSON.stringify([mode, ids, note]);
  }

  /**
   * サイドバーのグループを作る。依存は呼び出し側から受け取る。
   *
   * @param {object} deps 依存。ipc・getPane・getShownPaneId・showPane・focusPane・hideShownPane・confirmStop・
   *   openEditor・createHeader・backgroundReason・document・onAgentState・onDefinitionsLoaded
   * @returns {object} section と、読み込み・更新・状態反映の操作
   */
  function createResidentSidebar(deps) {
    const { hasHeldDraft = () => false, document, ipc, getPane, getShownPaneId, showPane, focusPane, hideShownPane, confirmStop, openEditor, createHeader, backgroundReason, onAgentState = () => {}, onDefinitionsLoaded = () => {}, focusFallback = () => {}, onRoomSync = () => {}, openRoom = () => {} } = deps;
    const view = {
      loaded: false, definitions: [], readError: '', availability: { supported: true, reason: null },
      states: new Map(), operations: new Map(), failures: new Map(), keys: new Map(), reasons: new Map(),
      cards: new Map(), structure: '', loadToken: 0, editorOpener: null,
      // 再開を受け付けたが、まだペインが動いていないカード。動き出してから「再開しました」を読み上げる。
      pendingResume: new Set(),
      // 停止の要求が失敗したカード。停止が完了した通知（isStopCompleted）が届いたら一度だけ「停止しました」を読み上げる。
      // 失敗の表示（failures）とは分けて持つ（自動のやり直しが error になって表示が消えても、そのあとの成功を読み上げられるように）。
      // 外す条件: 定義の削除、次の操作（停止・再開）の開始、停止へ向かわなくなった通知（記録の stopped が false）。
      // 停止の要求は先に stopped: true で保存され、失敗しても（status が running のまま・error になっても）true のまま届くため、status では外さない。
      pendingStop: new Set(),
      // 進行中の定義の読み込みの数と、それが全部終わるのを待つ呼び出し。停止・再開の完了の読み上げは、読み込みが終わるまで待ってから名前を引き直す。
      loadsInFlight: 0, loadWaiters: [], renderFailed: false, focusRequest: null,
      // カードごとの操作の通し番号。新しい操作（停止・再開）が始まったら増やし、待っている間に古くなった完了の読み上げを捨てる。
      operationSeq: new Map(),
      // 状態の変化の読み上げの控え（カードごと）。pane は前回の { termId, label, visible }。
      // 入力待ちは、同じペイン（termId）の同じ入力待ちが続く間は見出し側・カード側のどちらが先でも1回だけ読むため、読んだペインの termId を控える。
      panes: new Map(), waitingSaid: new Map(), handoffSeen: new Map(), restartSeen: new Map(),
    };

    const section = document.createElement('section');
    section.id = 'resident-agents';
    section.className = 'resident-agents sidebar-section-card';
    section.hidden = true;
    section.setAttribute('aria-label', TEXT.label);
    const body = document.createElement('div');
    body.id = 'resident-agents-body';
    body.className = 'resident-agents-body sidebar-section-body';
    const summary = document.createElement('span');
    summary.className = 'resident-agents-summary';
    // 読み上げ領域は、サイドバー（#root の中）ではなく document.body の直下に1つだけ置く。モーダルを開くと #root は inert になり、
    // 中の領域の文が伝わらなくなるため。汎用トーストと同じ data-vk-inert-exempt を付け、focusTrap.js の inert の対象から外す。
    // 見えず、フォーカスもできない（tabindex なし・操作を受けない）。サイドバーを描き直しても、画面を作り直さない限り増やさず、既にあれば使い回す。
    const LIVE_ID = 'resident-agents-live';
    let live = document.getElementById(LIVE_ID);
    if (!live) {
      live = document.createElement('div');
      live.id = LIVE_ID;
      live.className = 'resident-agents-live';
      live.setAttribute('role', 'status');
      live.setAttribute('aria-live', 'polite');
      live.setAttribute('aria-atomic', 'true');
      live.setAttribute('data-vk-inert-exempt', '');
      document.body.appendChild(live);
    }
    const settings = button('btn resident-agents-settings', '', () => {
      view.editorOpener = { part: 'settings' };
      openEditor(null, {});
    });
    settings.append(icon('settings'));
    settings.setAttribute('aria-label', '常駐エージェントの設定を編集');
    settings.title = '常駐エージェントの設定を編集';
    const { header } = createHeader(section, { sectionId: 'resident-agents', labelText: TEXT.label, body, controls: [settings] });
    // 件数で見出しと操作の幅を奪わないよう、DOM 順でも操作の後へ置く。
    header.append(summary);
    section.append(header, body);

    // 読み上げは、同じ領域（aria-atomic）への続けての上書きで一方が漏れないよう、文をためて1回で入れる。
    // 予約中のタイマーがあればそれに相乗りし、反映時に発生順でつなげる（同じ文は1つ。待ち行列の項目は、どの常駐の文か（owners）も持つ）。反映後に届いた文は次の1回で入れる。
    // 直前の読み上げをすぐ消さないよう、前の反映から ANNOUNCE_GAP_MS は次の反映へ進まない。
    // 間隔は performance.now() で計る（パソコンの時計が戻っても、次の文が遅れないようにする）。
    let announceQueue = [];
    let announceTimer = null;
    let announcedAt = -Infinity;
    // owner は、あとで取り下げる（retract）ときに「その常駐の分だけ」を外すための印。同じ文が重なったら、文は1つのまま owner だけが増える。印の無い文は取り下げられない。
    function announce(text, owner = null) {
      if (!text) return;
      const queued = announceQueue.find(item => item.text === text);
      if (queued) { queued.owners.add(owner); return; }
      announceQueue.push({ text, owners: new Set([owner]) });
      if (announceTimer) return;
      announceTimer = setTimeout(() => {
        live.textContent = ''; // 同じ文を続けて読み上げるときも、変化として伝わるよう一度空にする。
        announceTimer = setTimeout(() => {
          announceTimer = null;
          const sentences = joinAnnouncements(announceQueue.map(item => item.text));
          live.textContent = sentences;
          announceQueue = [];
          // 全部取り下げられて何も読まなかったときは、次の文を待たせない。
          if (sentences) announcedAt = performance.now();
        }, 30);
      }, Math.max(0, announcedAt + ANNOUNCE_GAP_MS - performance.now()));
    }

    // まだ読み上げ領域へ入れていない文（キューに残っているもの）のうち、owner の分を取り下げる。ほかの常駐の分が残っていれば文は残す。すでに読み終えた文は取り消さない。
    function retract(text, owner) {
      for (const item of announceQueue) if (item.text === text) item.owners.delete(owner);
      announceQueue = announceQueue.filter(item => item.owners.size > 0);
    }
    // 停止・再開の完了の文は、定義の削除と次の操作の開始で取り下げる。名前が変わっていても外せるよう、文ではなく owner で探す。
    const completionOwner = id => `completion:${id}`;
    function retractCompletion(id) {
      for (const item of [...announceQueue]) retract(item.text, completionOwner(id));
    }
    // 最新の状態が、停止の失敗（異常・stop-failed）の案内を状態の理由の文で出しているか。出しているときは、応答の失敗の文を重ねない。
    const stopFailureShownByState = id => { const state = view.states.get(id); return state?.status === 'error' && state?.reason === 'stop-failed'; };

    const supported = () => view.availability.supported === true;
    const paneOf = state => (state?.termId ? getPane(state.termId) : null);

    function modelOf(agent) {
      const state = view.states.get(agent.id) || null;
      const pane = paneOf(state);
      const key = supported() ? statusKey(state, pane) : 'inactive';
      return { agent, state, pane, key, operationBlocked: supported() && isOperationBlocked(state) };
    }

    // ---- 描画（その場で書き換える） ----
    // 出力のたびに呼ばれうるため、値が変わらない書き込みはしない（読み上げ・再描画を増やさない）。
    const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
    const setAttr = (el, name, value) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value); };
    const setHidden = (el, value) => { if (el.hidden !== value) el.hidden = value; };
    const setFlag = (el, name, on) => { if (on) setAttr(el, name, 'true'); else if (el.hasAttribute(name)) el.removeAttribute(name); };

    function updateCard(entry, model) {
      const { agent, state, pane, key, operationBlocked } = model;
      const operation = view.operations.get(agent.id) || null;
      const failure = view.failures.get(agent.id) || '';
      const shown = !!pane && getShownPaneId() === pane.paneId;
      const li = entry.li;
      setAttr(li, 'data-status', key);
      li.classList.toggle('is-shown', shown);
      li.classList.toggle('is-waiting', key === 'waiting');
      li.classList.toggle('is-error', key === 'error');
      setText(entry.name, agent.name);
      setAttr(entry.name, 'title', agent.name);
      setHidden(entry.status, key === 'inactive');
      if (key !== 'inactive') {
        setText(entry.status, `- ${STATUS[key].label} -`);
        setAttr(entry.status, 'data-tone', STATUS[key].tone);
        setAttr(entry.status, 'title', key === 'busy' && pane?.backgroundWorkRunning ? backgroundReason : '');
      }
      const sub = subtitle(key, state?.error, state);
      setText(entry.sub, sub.text);
      const watchingText = WatchLabels.watchedPanesLabel(state?.watchingPanes || []);
      setText(entry.watching, watchingText);
      setHidden(entry.watching, !watchingText);
      setAttr(entry.sub, 'data-kind', sub.kind);
      setHidden(entry.sub, !sub.text);
      if (sub.text) setAttr(entry.main, 'aria-describedby', entry.sub.id);
      else entry.main.removeAttribute('aria-describedby');
      const openable = !!pane;
      setAttr(entry.main, 'aria-disabled', key === 'inactive' ? 'true' : 'false');
      const paneLabel = key === 'waiting' ? 'ペインを表示して答える' : key === 'error' && openable ? 'ペインを表示して確認' : '';
      setText(entry.paneLabel, paneLabel);
      entry.paneButton.classList.toggle('has-label', !!paneLabel);
      setAttr(entry.paneButton, 'aria-disabled', openable ? 'false' : 'true');
      setAttr(entry.paneButton, 'aria-label', openable ? (paneLabel || `${agent.name}のペインを表示`) : `${agent.name}のペインはまだありません`);
      setAttr(entry.paneButton, 'title', entry.paneButton.getAttribute('aria-label'));
      setFlag(entry.main, 'aria-current', shown);
      setFlag(entry.paneButton, 'aria-current', shown);
      setAttr(entry.main, 'title', key === 'inactive' ? '' : `${agent.name}に相談ルームで話す`);
      setHidden(entry.toggle, key === 'inactive');
      if (key !== 'inactive') {
        const action = toggleAction(key, state);
        const label = action === 'stop' ? '停止' : '再開';
        const text = operation ? (operation === 'stop' ? TEXT.stopping : TEXT.resuming) : label;
        setAttr(entry.toggle, 'data-action', action);
        setText(entry.toggleLabel, text);
        entry.toggleIcon.querySelector('use').setAttribute('href', `icons/ui.svg#${action === 'stop' ? 'resident-pause' : 'resident-play'}`);
        setHidden(entry.toggleIcon, !!operation);
        setAttr(entry.toggle, 'aria-label', operation ? text : `${agent.name}を${label}`);
        // 復元が済むまで（状態が届くまでを含む）は押せない。aria-disabled のためフォーカスは失わない。
        setAttr(entry.toggle, 'aria-disabled', operation || operationBlocked ? 'true' : 'false');
      }
      // 引き継ぎの失敗・止めた知らせは、操作の失敗の文がなければカードの失敗の行に出す（状態は待機中などのまま）。
      const shownFailure = failure || HandoffView.cardFailureText(state);
      setHidden(entry.failure, !shownFailure);
      setText(entry.failure, shownFailure);
    }

    function updateSummary() {
      const keys = view.definitions.map(agent => modelOf(agent).key);
      // 読み取りに失敗している間は、カードを出さないので件数も出さない。
      const counts = supported() && !view.readError ? summaryCounts(keys) : [];
      const signature = counts.map(count => count.text).join('|');
      if (summary.dataset.signature === signature) return;
      summary.dataset.signature = signature;
      summary.replaceChildren(...counts.map(count => {
        const el = document.createElement('span');
        el.className = 'resident-agents-summary-item';
        el.dataset.kind = count.kind;
        el.textContent = count.text;
        return el;
      }));
    }

    // 状態の変化の読み上げは、この1か所で決める（カードの状態 key の変化と、見出しのバッジの表示文の変化）。
    // - カード: 入力待ち・異常になったとき（announcement）。見えていなくても読む。
    // - 見出しの表示文（実行中・完了・見守り中・入力待ち）: 前回と変わり、空でなく、前回も今回も実際に見えているときだけ「○○が△△になりました」。
    //   表示文は見えていなくても毎回控える。表示した瞬間・隠れていたものが見えるようになった瞬間・初回の描画・定義の読み直しでは読まない（前回の控えが無い・見えていなかったため）。
    // - 入力待ちは、同じペイン（termId）の同じ入力待ちが続く間は1回だけ（どちらが先でも）。カードの key も表示文も入力待ちでなくなったとき、またはペインが替わったときに控えを外す。
    // 戻り値は読み上げる文（発生順）。読み上げ領域への入れ方（announce）は呼び出し側。
    // hasCard が false（定義の読み込みに失敗してカードが無い間）は、カード由来の文（入力待ち・異常）を読まない。見出しの表示文は見えていれば読む。
    // 引き継ぎの読み上げ: 開始は表示中のペインだけ、完了は表示中か送信待ちの文があるとき、失敗は常に行う。
    function handoffSentences(agent, state, visible) {
      const value = HandoffView.info(state);
      const next = { phase: value?.phase || null, notice: value?.notice || null };
      const before = view.handoffSeen.get(agent.id);
      view.handoffSeen.set(agent.id, next);
      if (!view.loaded || !before) return [];
      const sentences = [];
      if (next.phase && !before.phase && visible) sentences.push(`${agent.name}が会話の引き継ぎを始めました`);
      if (next.notice === 'done' && before.notice !== 'done' && (visible || (value.pending || []).length)) sentences.push(`${agent.name}が会話を引き継ぎました`);
      if (next.notice === 'failed' && before.notice !== 'failed') sentences.push(`${agent.name}の会話を引き継げませんでした。元の会話はそのまま使えます`);
      if (next.notice === 'halted' && before.notice !== 'halted') sentences.push(`${agent.name}は引き継いだ直後から会話の量が基準を超えているため、自動の引き継ぎを止めました`);
      return sentences;
    }

    // 起動し直しの読み上げ: 開始と「時間がかかっています」は表示中のペインだけ、完了は開始を読んだか預かった文があるとき。失敗は異常の読み上げに任せる。
    function restartSentences(agent, state, visible) {
      const hold = HandoffView.isHandingOff(state) ? null : HandoffView.info(state)?.restart || null;
      const before = view.restartSeen.get(agent.id);
      const next = { active: !!hold, said: !!hold && !!before?.said, slow: !!hold && (!!before?.slow || (!before && hold.stage !== 'restarting')) };
      view.restartSeen.set(agent.id, next);
      if (!view.loaded || !before) return [];
      const sentences = [];
      if (hold) {
        if (!before.active && visible) { sentences.push(`${agent.name}を起動し直しています`); next.said = true; }
        if (hold.stage === 'slow' && !next.slow && visible) { sentences.push(`${agent.name}の起動に時間がかかっています`); next.slow = true; }
      } else if (before.active && state?.status === 'running' && (before.said || (state.pendingTexts || []).length > 0 || hasHeldDraft(agent.id))) {
        sentences.push(`${agent.name}を起動し直しました`);
      }
      return sentences;
    }

    function statusSentences(agent, model, previousKey, previousReason, hasCard = true) {
      const id = agent.id;
      const termId = model.state?.termId ?? null;
      const label = model.pane?.label || '';
      const visible = model.pane?.visible === true;
      const before = view.panes.get(id);
      const sentences = [];
      if (view.waitingSaid.has(id) && view.waitingSaid.get(id) !== termId) view.waitingSaid.delete(id);
      const said = view.waitingSaid.get(id) === termId && termId !== null;
      const markWaiting = () => { if (termId !== null) view.waitingSaid.set(id, termId); };
      const card = view.loaded && hasCard ? announcement(previousKey, model.key, agent.name, model.state?.error, model.state?.reason, previousReason) : null;
      if (card) {
        if (model.key !== 'waiting') sentences.push(card);
        else if (!said) { sentences.push(card); markWaiting(); }
      }
      // 起動し直しの間の見出しの表示の移り変わりは読まない（起動し直しの読み上げに任せる）。
      if (view.loaded && model.key !== 'restarting' && before && before.termId === termId && before.visible && visible && label && label !== before.label) {
        if (label !== '入力待ち') sentences.push(`${agent.name}が${label}になりました`);
        else if (!view.waitingSaid.has(id)) { sentences.push(`${agent.name}が${label}になりました`); markWaiting(); }
      }
      if (model.key !== 'waiting' && label !== '入力待ち') view.waitingSaid.delete(id);
      sentences.push(...handoffSentences(agent, model.state, visible));
      sentences.push(...restartSentences(agent, model.state, visible));
      view.panes.set(id, { termId, label, visible });
      return sentences;
    }

    function syncCards() {
      for (const agent of view.definitions) {
        // カードが無い間（定義の読み込みに失敗して一覧がエラー表示のとき）も、保持している定義ごとに判定と控えの更新を行う。
        // 常駐ペインを表示したままでも、見出しの状態の変化を読み上げ、カードが戻ったときに同じ変化を重ねて読まないため。
        const entry = view.cards.get(agent.id);
        const model = modelOf(agent);
        const previous = view.keys.get(agent.id);
        const previousReason = view.reasons.get(agent.id) || '';
        if (entry) updateCard(entry, model);
        for (const text of statusSentences(agent, model, previous, previousReason, !!entry)) announce(text);
        view.keys.set(agent.id, model.key);
        view.reasons.set(agent.id, model.state?.reason || '');
      }
      updateSummary();
    }

    function activeTarget() {
      const active = document.activeElement;
      // 描き直すのは body の中だけ。見出しの開閉ボタン・設定ボタンにあるフォーカスは動かさない。
      if (!active || !body.contains(active)) return null;
      const card = active.closest?.('.resident-card');
      if (card) return { id: card.dataset.id, part: ['main', 'toggle', 'pane'].find(part => active.classList.contains(`resident-card-${part}`)) };
      return { part: ['add', 'reload'].find(part => active.classList.contains(`resident-agents-${part}`)) };
    }

    // 非同期の待ちの間に、利用者が別の場所へ移った（クリック・フォーカス移動）かを覚える。待ちのあとにフォーカスを戻すかの判断に使う。
    // isInside は「移ったと数えない場所」（戻し先そのもの）か。アプリ自身が戻し先へ動かす分は、利用者が移ったことにしない。
    // inBrowser は「最後の操作がアプリ内ブラウザのページか」。この間も画面側の activeElement は元のままなので、描き直しの復帰はこれで止める。
    function watchUserMove(isInside) {
      let moved = false;
      let inBrowser = false;
      const mark = event => { inBrowser = false; if (!isInside(event.target)) moved = true; };
      document.addEventListener('pointerdown', mark, true);
      document.addEventListener('focusin', mark, true);
      // アプリ内ブラウザのページは別の WebContents のため、上の2つが届かない。main の知らせも「移った」と数える。
      const offBrowserInput = ipc.on?.('internal-browser:user-input', () => { moved = true; inBrowser = true; });
      return {
        moved: () => moved,
        inBrowser: () => inBrowser,
        stop() {
          document.removeEventListener('pointerdown', mark, true);
          document.removeEventListener('focusin', mark, true);
          offBrowserInput?.();
        },
      };
    }

    // focusTarget の戻し先の要素（無ければ null）。
    function targetElement(target) {
      if (target.part === 'settings') return settings;
      return target.id ? view.cards.get(target.id)?.[target.part === 'pane' ? 'paneButton' : target.part] : body.querySelector(`.resident-agents-${target.part}`);
    }

    // 操作できる要素にフォーカスがあるか（body・見えない場所・使えない要素は「無い」と扱う）。
    const hasUsableFocus = () => {
      const active = document.activeElement;
      return !!active && active !== document.body && active.isConnected && !active.disabled && !active.closest('[hidden], [inert]');
    };

    function focusTarget(target) {
      if (!target) return;
      const el = targetElement(target);
      const usable = el && !el.hidden && el.isConnected ? el : null;
      // 相談ルームの入口へ逸れず、編集していた常駐エージェントの操作へ戻す。
      (usable || body.querySelector('button:not([hidden]):not(#resident-room-open)') || section.querySelector('.sidebar-section-toggle'))?.focus();
    }

    function icon(name) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', `icons/ui.svg#${name}`);
      svg.append(use);
      return svg;
    }

    function button(className, text, onClick = null) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = className;
      el.textContent = text;
      if (onClick) el.addEventListener('click', onClick);
      return el;
    }

    function paragraph(className, text) {
      const el = document.createElement('p');
      el.className = className;
      el.textContent = text;
      return el;
    }

    function createCard(agent) {
      const li = document.createElement('li');
      li.className = 'resident-card';
      li.dataset.id = agent.id;
      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'resident-card-main';
      const title = document.createElement('span');
      title.className = 'resident-card-title';
      const name = document.createElement('span');
      name.className = 'resident-card-name';
      const dot = document.createElement('span');
      dot.className = 'resident-card-dot';
      dot.setAttribute('aria-hidden', 'true');
      const status = document.createElement('span');
      status.className = 'resident-card-status';
      title.append(dot, name, status);
      const sub = document.createElement('span');
      sub.className = 'resident-card-sub';
      sub.id = `resident-card-sub-${agent.id}`;
      const watching = document.createElement('span');
      watching.className = 'pane-badge pane-watch-card';
      watching.hidden = true;
      main.append(title);
      const toggle = button('resident-card-toggle resident-card-button', '');
      const toggleIcon = document.createElement('span');
      toggleIcon.className = 'resident-card-toggle-icon';
      toggleIcon.setAttribute('aria-hidden', 'true');
      toggleIcon.append(icon('resident-pause'));
      const toggleLabel = document.createElement('span');
      toggle.append(toggleIcon, toggleLabel);
      const failure = document.createElement('p');
      failure.className = 'resident-card-failure';
      failure.hidden = true;
      const paneButton = button('resident-card-pane resident-card-button', '');
      const paneLabel = document.createElement('span');
      const paneIcon = document.createElement('span'); paneIcon.textContent = '›_'; paneIcon.setAttribute('aria-hidden', 'true');
      paneButton.append(paneIcon, paneLabel);
      paneButton.addEventListener('click', () => {
        const pane = paneOf(view.states.get(agent.id));
        if (!pane) return;
        if (getShownPaneId() === pane.paneId) focusPane(pane.paneId); else showPane(pane.paneId);
      });
      li.append(main, toggle, sub, paneButton, watching, failure);
      main.addEventListener('click', () => onMain(agent.id));
      toggle.addEventListener('click', () => onToggle(agent.id));
      return { li, main, name, status, sub, watching, toggle, toggleIcon, toggleLabel, failure, paneButton, paneLabel };
    }

    function rebuild() {
      const supportedNow = supported();
      const reason = view.availability.reason;
      const windows = reason === 'windows';
      settings.hidden = windows;
      const mode = view.readError ? 'error' : windows ? 'windows' : view.definitions.length ? 'list' : 'empty';
      const note = inactiveNote(reason);
      const key = structureKey({ mode, ids: view.definitions.map(agent => agent.id), note });
      if (key === view.structure) return false;
      const target = activeTarget();
      view.structure = key;
      view.cards.clear();
      const nodes = [];
      if (mode === 'windows') {
        nodes.push(paragraph('resident-agents-note', TEXT.windows));
      } else if (mode === 'error') {
        nodes.push(paragraph('resident-agents-error', view.readError));
        nodes.push(button('resident-agents-reload settings-secondary-button', TEXT.reload, () => load({ focus: { part: 'reload' } })));
      } else {
        if (note && !supportedNow) nodes.push(paragraph('resident-agents-note', note));
        if (mode === 'empty') {
          nodes.push(paragraph('resident-agents-empty', TEXT.empty));
          nodes.push(button('resident-agents-add settings-secondary-button', TEXT.add, () => { view.editorOpener = { part: 'add' }; openEditor(null, { startNew: true }); }));
        } else {
          const list = document.createElement('ul');
          list.className = 'resident-agent-list';
          for (const agent of view.definitions) {
            const entry = createCard(agent);
            view.cards.set(agent.id, entry);
            list.append(entry.li);
          }
          nodes.push(list);
        }
      }
      body.replaceChildren(...nodes);
      // 読み込みの待ちの間に利用者がアプリ内ブラウザへ移っていたら、描き直しでもフォーカスを戻さない（issue #743）。
      // サイドバーや画面の中で移った先は activeElement に出るので、その要素へ戻す。
      if (target && !view.focusRequest?.watch.inBrowser()) focusTarget(target);
      return true;
    }

    function syncRoom() {
      onRoomSync({ body, summary, definitions: view.readError ? [] : view.definitions, availability: view.availability, states: new Map(view.definitions.map(agent => { const model = modelOf(agent); return [agent.id, { ...model.state, roomBlocked: model.operationBlocked, roomOperation: view.operations.get(agent.id), roomFailure: view.failures.get(agent.id), roomPane: !!model.pane }]; })) });
    }

    function render() {
      if (!view.loaded) { section.hidden = true; return; }
      section.hidden = false;
      rebuild();
      syncCards();
      syncRoom();
    }

    // ---- 操作 ----
    function onMain(id) {
      const entry = view.cards.get(id);
      if (!entry || entry.main.getAttribute('aria-disabled') === 'true') return;
      const agent = view.definitions.find(item => item.id === id);
      if (agent) openRoom(agent);
    }

    // 待ち（確認・応答）のあとは、押した時点の定義を使い回さず、毎回 ID から最新の定義を取り直す（名前の変更・削除が待ちの間にあるため）。
    const latestAgent = id => view.definitions.find(item => item.id === id) || null;

    // 停止の完了・再開の完了の読み上げは、必ずこの1つの関数を通す（応答の成功・応答は失敗でも完了していた場合・周期の確認の通知・再開の完了）。
    // 定義の読み込みが進行中なら、その読み込み（あとから始まったものを含む、最後の1つ）が終わるまで待ち、ID から最新の定義を引き直して文を作る。
    // 読み込みが失敗したときは、手元の定義の名前で読み上げる。定義が削除されていれば読み上げない。
    // 待っている間に同じカードの次の操作が始まったら、古い完了は読み上げない。待つのは読み上げだけで、カードの表示・フォーカスは待たない。
    async function announceCompletion(id, suffix) {
      const seq = view.operationSeq.get(id) || 0;
      while (view.loadsInFlight > 0) {
        await new Promise(resolve => view.loadWaiters.push(resolve));
        if ((view.operationSeq.get(id) || 0) !== seq) return;
      }
      const agent = latestAgent(id);
      if (agent) announce(`${agent.name}を${suffix}`, completionOwner(id));
    }

    async function onToggle(id) {
      let entry = view.cards.get(id);
      let agent = latestAgent(id);
      if (!entry || !agent || view.operations.has(id) || entry.toggle.getAttribute('aria-disabled') === 'true') return;
      let model = modelOf(agent);
      if (model.operationBlocked) return;
      let action = toggleAction(model.key, model.state);
      if (action === 'stop') {
        // 確認に使った状態（confirmKey）と裏作業の有無を控える。「停止する」のあとの最新の状態と比べ、影響が重いまま変わっていたら聞き直す。
        let asked = { key: confirmKey(model.state, model.pane), background: model.pane?.backgroundWorkRunning === true };
        let message = stopConfirmation(agent.name, asked.key, asked.background, hasConversationId(model.state));
        // 確認ダイアログは閉じるときにフォーカスを戻さない。戻すのは、聞き直さずに終える全部の出口で1回だけ（この関数）。
        // 戻し先は、押す前にフォーカスがあった要素（停止ボタンに限らない。作り直されて無ければ最新の停止ボタン）。
        // どちらも画面に出ていてフォーカスできなければ（確認の間にサイドバーが閉じたなど）、画面側の共通の行き先へ移す。
        // すでに body 以外にフォーカスがあれば動かさない。聞き直すときは何も戻さず、次の確認がキャンセルへ置く。
        const focusBeforeConfirm = document.activeElement;
        const reachable = element => !!element && element !== document.body && element.isConnected && !element.disabled && !element.closest('[hidden], [inert]') && element.getClientRects().length > 0;
        const settleFocus = () => {
          if (document.activeElement && document.activeElement !== document.body) return;
          const target = [focusBeforeConfirm, view.cards.get(id)?.toggle].find(reachable);
          target?.focus();
          if (!document.activeElement || document.activeElement === document.body) focusFallback(id);
        };
        for (;;) {
          const confirmed = await confirmStop(message);
          // 確認を開いている間に、状態が変わる・カードが作り直される・別の操作が始まることがある。確認後に今の状態を見直す。
          // 停止済み・異常になっていたら、押した操作はもう意味がない（再開に読み替えない）。復元待ちに戻っていたら受け付けない。
          const latest = view.cards.get(id);
          agent = latestAgent(id);
          if (!confirmed) { settleFocus(); return; }
          if (!latest || !agent || view.operations.has(id)) { settleFocus(); return; }
          entry = latest;
          model = modelOf(agent);
          if (model.operationBlocked) { settleFocus(); return; }
          action = toggleAction(model.key, model.state);
          if (action !== 'stop') { settleFocus(); return; }
          // 最新の状態が処理中・入力待ちで、状態（confirmKey）が変わったか、裏作業が新しく始まったときだけ、最新の文で聞き直す。軽くなった場合（処理中から待機中、裏作業が終わっただけなど）と名前だけの変更では聞き直さない。
          const now = { key: confirmKey(model.state, model.pane), background: model.pane?.backgroundWorkRunning === true };
          if (!['busy', 'waiting'].includes(now.key) || (now.key === asked.key && (asked.background || !now.background))) { settleFocus(); break; }
          asked = now;
          message = TEXT.stopChanged + stopConfirmation(agent.name, now.key, now.background, hasConversationId(model.state));
        }
      }
      view.operations.set(id, action);
      view.operationSeq.set(id, (view.operationSeq.get(id) || 0) + 1);
      retractCompletion(id);
      view.failures.delete(id);
      view.pendingResume.delete(id);
      view.pendingStop.delete(id);
      // 動いていない状態からの再開だけを「再開しました」の読み上げ待ちにする（すでに動いているなら何も起きない）。
      const waitsForStart = action === 'resume' && ['stopping', 'stopped', 'error'].includes(model.state?.status);
      updateCard(entry, modelOf(agent));
      syncRoom();
      const hadFocus = document.activeElement === entry.toggle;
      // 応答を待つ間に、利用者が別の場所をクリックする・別の要素へフォーカスを移したかを覚える。
      // 比べる先は、そのときのカードのボタン（待つ間にカードが作り直されても、古いボタンと比べない）。
      const currentToggle = () => view.cards.get(id)?.toggle || entry.toggle;
      const watch = watchUserMove(node => currentToggle().contains(node));
      try {
        const states = await ipc.invoke(`resident-agents:${action}`, id);
        applyStates(states);
        // 応答の一覧に対象の行が無い、または定義が無くなっていれば、待っている間に削除されたもの。成功・失敗の読み上げも失敗の記録もしない（ペインの後始末は削除の通知・手放しの通知が行う）。
        if (Array.isArray(states) && !states.some(state => state?.id === id)) return;
        const named = latestAgent(id);
        if (!named) return;
        const after = view.states.get(id);
        if (action === 'stop') {
          // 定義の保存のあとのやり直しへ引き継がれた停止は、応答では案内しない（このあとの状態の通知が伝える）。
          // まだ止まっていなければ、停止の完了の読み上げ待ちだけを残す（再開されていれば残さない）。
          if (!isStopCompleted(after) && Array.isArray(states) && states.some(state => state?.id === id && state.stopSuperseded === true)) {
            if (after?.stopped !== false) view.pendingStop.add(id);
            return;
          }
          if (!isStopCompleted(after)) throw new Error('not stopped');
          // 表示中のペインをしまう本流は、状態の通知（followShown）。ここは押した時点の termId との一致だけを見る保険で、食い違えばしまわない（誤って別のペインをしまわない）。
          hideShownPane(model.state?.termId);
          announceCompletion(id, '停止しました');
        } else {
          // 応答でも後続の通知でも同じ判定で読み上げる（起動中・CLI の生存が未確認のあいだは待つ）。
          if (waitsForStart) view.pendingResume.add(id);
          settleResumeAnnouncements();
        }
      } catch (error) {
        const named = latestAgent(id);
        if (!named) return; // 待つ間に定義が無くなった。失敗の表示も読み上げもしない。
        if (action === 'stop' && isStopCompleted(view.states.get(id))) {
          // 応答は失敗でも、待つ間に届いた通知で停止が完了していた。失敗にせず、停止の成功として1回だけ読み上げる。
          hideShownPane(model.state?.termId);
          announceCompletion(id, '停止しました');
        } else {
          // 停止の要求が受け付けられていれば（届いている最新の状態で stopped が true）、ランタイムが自動でやり直す。受け付けられていなければ、やり直しは起きないので利用者に促す。
          const accepted = view.states.get(id)?.stopped === true;
          const text = action === 'stop' ? (accepted ? TEXT.stopFailedRetrying : TEXT.stopFailed) : TEXT.resumeFailed;
          if (action === 'stop') view.pendingStop.add(id); // 停止の完了を待つ登録は、案内のしかたによらず残す（あとで停止できたら「停止しました」を1回読む）。
          view.pendingResume.delete(id);
          // 停止の失敗は、最新の状態が異常・stop-failed なら、状態の理由の文だけで案内する（応答の失敗の文は出さず、読み上げない）。
          if (!(action === 'stop' && stopFailureShownByState(id))) { view.failures.set(id, text); announce(text, id); }
        }
      } finally {
        watch.stop();
        view.operations.delete(id);
        syncRoom();
        const latest = view.cards.get(id);
        const named = latestAgent(id);
        if (latest && named) {
          updateCard(latest, modelOf(named));
          // 応答を待つ間に別の要素へ移っていたら、入力中のフォーカスを奪わない。ボタンの作り直しで行き先を失ったときだけ戻す。
          const active = document.activeElement;
          if (hadFocus && !watch.moved() && (!active || active === document.body)) latest.toggle.focus();
        }
      }
    }

    function applyStates(states) {
      if (!Array.isArray(states)) return;
      for (const state of states) setState(state);
    }

    function setState(state) {
      if (!state || typeof state.id !== 'string') return;
      const previous = view.states.get(state.id) || null;
      if (state.deleted === true) {
        view.states.delete(state.id);
        // 待機中の完了の読み上げ（定義の読み込みを待っているもの）を取り消す。
        view.operationSeq.set(state.id, (view.operationSeq.get(state.id) || 0) + 1);
        retractCompletion(state.id);
      } else view.states.set(state.id, state);
      // 状態が変わったら前の失敗表示は消す。停止に失敗したあと、周期の確認で停止が完了した（状態の値は前後とも stopped のまま、ペインだけ無くなる）ときも消す。
      const stopCompleted = state.deleted !== true && !isStopCompleted(previous) && isStopCompleted(state);
      // 先に届いていた応答の失敗の文は、停止の失敗の状態（異常・stop-failed）の理由の文と重なるため、消す前に、まだ読み上げていなければ取り下げる。
      if (state.deleted !== true && stopFailureShownByState(state.id) && [TEXT.stopFailed, TEXT.stopFailedRetrying].includes(view.failures.get(state.id))) {
        retract(view.failures.get(state.id), state.id);
        view.failures.delete(state.id);
      }
      if (previous?.status !== state.status || stopCompleted) view.failures.delete(state.id);
      // 停止の読み上げ待ち: 削除・停止へ向かわなくなった（再開された）なら外し、停止が完了したら一度だけ読み上げて外す。
      if (view.pendingStop.has(state.id)) {
        const agent = view.definitions.find(item => item.id === state.id);
        if (state.deleted === true || state.stopped === false || !agent) view.pendingStop.delete(state.id);
        else if (isStopCompleted(state)) { view.pendingStop.delete(state.id); announceCompletion(state.id, '停止しました'); }
      }
      onAgentState({ id: state.id, name: latestAgent(state.id)?.name || state.id, previous, next: state.deleted === true ? null : state });
      settleResumeAnnouncements();
    }

    // 再開を待つカードを、状態に合わせて続行・読み上げ・終了する。起動中は待ち、CLI の生存を確かめて（liveConfirmed）
    // ペインも動いたら一度だけ読み上げる。止まった・異常・削除なら読み上げずに終える。
    function settleResumeAnnouncements() {
      for (const id of [...view.pendingStop]) if (!view.definitions.some(item => item.id === id)) view.pendingStop.delete(id); // 定義が無くなった（読み直しで消えた）待ちは外す。
      for (const id of [...view.pendingResume]) {
        const state = view.states.get(id);
        const agent = view.definitions.find(item => item.id === id);
        if (!state || !agent || (state.status !== 'starting' && state.status !== 'running')) view.pendingResume.delete(id);
        else if (state.status === 'running' && state.liveConfirmed === true && paneOf(state)) {
          view.pendingResume.delete(id);
          announceCompletion(id, '再開しました');
        }
      }
    }

    // ---- 読み込み ----
    // agents は本体の知らせに付いた定義の一覧（あればファイルを読まない）。idle は開けないペインがあるときの読み直し。
    // onlyIfLost は、戻し先へ先に移してある呼び出し（編集画面を閉じた直後）。読み込みのあとは、失われたときだけ決め直す。
    async function load({ focus = null, agents = null, idle = false, onlyIfLost = false } = {}) {
      // 応答を待つ間に、利用者が別の場所へ移ったら、待ちのあとのフォーカスは奪わない（戻し先へ移る分は数えない）。
      // 戻し先は読み込みをまたいで持ち、後から始まった読み込み（定義の変更の知らせ）に置き換わっても、最後の読み込みが戻す。
      if (focus) {
        view.focusRequest?.watch.stop();
        view.focusRequest = { focus, onlyIfLost, watch: watchUserMove(node => !!targetElement(focus)?.contains(node)) };
      }
      view.loadsInFlight++;
      try {
        await loadAndRender(agents, idle);
      } finally {
        // 全部の読み込みが終わったら、完了の読み上げを待っていた呼び出しを再開する（あとから始まった読み込みがあれば、その終わりまで待たせる）。
        if (--view.loadsInFlight === 0) {
          view.focusRequest?.watch.stop();
          view.focusRequest = null;
          view.loadWaiters.splice(0).forEach(resolve => resolve());
        }
      }
    }

    async function loadAndRender(agents, idle) {
      const token = ++view.loadToken;
      let read = null;
      let availability = { supported: true, reason: null };
      // 状態の取得に失敗したときは null。空の一覧とは区別し、前の状態を残す。
      let states = null;
      // 知らせの一覧は、ファイルを読み直すと本体が調停していない内容に変わりうるので、そのまま使う。
      if (Array.isArray(agents)) read = { agents, error: '' };
      else try { read = await ipc.invoke('resident-agents:read'); } catch (error) { read = { agents: [], error: TEXT.loadFailed }; }
      try { availability = await ipc.invoke('resident-agents:availability'); } catch (error) { availability = { supported: true, reason: null }; }
      try { states = await ipc.invoke('resident-agents:states'); } catch (error) { states = null; }
      if (token !== view.loadToken) return;
      const error = typeof read?.error === 'string' && read.error ? read.error : '';
      const drawn = view.loaded && !view.readError && view.definitions.length > 0;
      // 開けないペインの読み直しで読めなかったときは、描けているカードを残す（消すと、動いているペインを開けなくなる）。
      if (!error || !idle || !drawn) view.readError = error;
      // 読み取りに失敗したときは、定義が「0 件になった」のではなく「読めなかった」。前の一覧を残し、再開の待ちを消さない。
      // （画面はエラー文と「再読み込み」だけにする。）
      if (!error) {
        const fresh = Array.isArray(read?.agents) ? read.agents : [];
        // idle は足りないカードを足すための読み直し。本体が調停していない定義の削除で、描いてあるカードを減らさない。
        view.definitions = idle && drawn
          ? [...view.definitions.map(old => fresh.find(agent => agent.id === old.id) || old), ...fresh.filter(agent => !view.definitions.some(old => old.id === agent.id))]
          : fresh;
      }
      view.availability = availability && typeof availability.supported === 'boolean' ? availability : { supported: true, reason: null };
      if (Array.isArray(states)) {
        const known = new Map();
        for (const state of states) if (state && typeof state.id === 'string') known.set(state.id, state);
        view.states = known;
      }
      for (const id of [...view.keys.keys()]) if (!view.definitions.some(agent => agent.id === id)) { retractCompletion(id); view.keys.delete(id); view.reasons.delete(id); view.panes.delete(id); view.waitingSaid.delete(id); view.restartSeen.delete(id); }
      // 初回の表示や再読み込みは読み上げず、以後の変化だけを読み上げる。
      for (const agent of view.definitions) {
        const model = modelOf(agent);
        view.keys.set(agent.id, model.key);
        view.reasons.set(agent.id, model.state?.reason || '');
        view.panes.set(agent.id, { termId: model.state?.termId ?? null, label: model.pane?.label || '', visible: model.pane?.visible === true });
      }
      view.loaded = true;
      // カードを描き終えるまでは、カードから開けるとみなさない（描画が例外で止まったときも同じ）。
      view.renderFailed = true;
      // 読み込みでは保留を消さない。関係のないカードの再開を待つ読み上げを失うため。状態に合わせて続行・読み上げ・終了する。
      settleResumeAnnouncements();
      render();
      view.renderFailed = false;
      const request = view.focusRequest;
      view.focusRequest = null;
      request?.watch.stop();
      if (request && !request.watch.moved() && !(request.onlyIfLost && hasUsableFocus())) {
        focusTarget(request.focus);
        // 戻し先が使えず（サイドバーが閉じているなど）フォーカスが body のままなら、画面側が決めた行き先へ移す。
        if (!document.activeElement || document.activeElement === document.body) focusFallback();
      }
      // 最新の読み込みが定義を反映した直後に、画面側の名前の表示（ペインの見出しなど）を合わせる。
      onDefinitionsLoaded();
      for (const state of view.states.values()) onAgentState({ id: state.id, name: latestAgent(state.id)?.name || state.id, previous: state, next: state });
    }

    return {
      section,
      showPaneFromRoom(id) { view.cards.get(id)?.paneButton.click(); },
      focusCard(id) { const node = view.cards.get(id)?.main; if (!node || node.closest('[hidden], [inert]')) return false; node.focus(); return document.activeElement === node; },
      resumeFromRoom(id) { const agent = latestAgent(id); const model = agent && modelOf(agent); if (model && toggleAction(model.key, model.state) === 'resume') return onToggle(id); },
      load,
      // 最初の読み込みが進行中（カードの有無がまだ分からない）か。
      isFirstLoadPending() { return !view.loaded && view.loadsInFlight > 0; },
      // 進行中の読み込みが全部終わるまで待つ。読み込みが失敗・例外で終わっても解決する。
      async whenLoadsSettled() { while (view.loadsInFlight > 0) await new Promise(resolve => view.loadWaiters.push(resolve)); },
      // 読み込みが進んでいなければ読み直す（定期報告ごとの知らせで重ねて読まない）。
      reloadIfIdle() { if (!view.loadsInFlight) void load({ idle: true }); },
      canOpenTermId(termId) { return canOpenTerm({ ...view, supported: supported() }, termId); },
      render,
      applyChanged(state) { setState(state); if (view.loaded) render(); },
      // ペイン側の状態・表示中の切り替えを、作り直さずに反映する。
      sync() { if (view.loaded) { syncCards(); settleResumeAnnouncements(); syncRoom(); } },
      agentIdForTermId(termId) {
        for (const [id, state] of view.states) if (state.termId && String(state.termId) === String(termId)) return id;
        return null;
      },
      stateOf(id) { return view.states.get(id) || null; },
      // ペインの見出し・案内の帯が、そのペインの常駐エージェントの状態（引き継ぎの段階など）を引く。
      stateForTermId(termId) { const id = this.agentIdForTermId(termId); return id ? view.states.get(id) || null : null; },
      isOperating(id) { return view.operations.has(id); },
      // 利用者の停止の操作中（応答待ち）か。再開の応答待ちは含まない。
      isStopping(id) { return view.operations.get(id) === 'stop'; },
      definitionForTermId(termId) {
        const id = this.agentIdForTermId(termId);
        return id ? view.definitions.find(agent => agent.id === id) || null : null;
      },
      // 編集画面を閉じたら、読み込みを待たずに押したボタン（使えなければ共通の行き先）へ戻し、定義を読み直す。
      // 閉じた時点で操作できる要素（画面の隅のお知らせなど）にフォーカスが残っていれば、動かさない。
      afterEditorClosed() {
        const focus = view.editorOpener;
        view.editorOpener = null;
        if (!focus || hasUsableFocus()) return load();
        focusTarget(focus);
        if (!hasUsableFocus()) focusFallback();
        return load({ focus, onlyIfLost: true });
      },
      focusMainButton(id) {
        const el = view.cards.get(id)?.main;
        // 折りたたまれた一覧などの見えていないカードは、行き先の候補にしない。
        if (!el || !el.isConnected || el.closest('[hidden], [inert], .sidebar-section-card.collapsed .sidebar-section-body')) return false;
        el.focus();
        return document.activeElement === el;
      },
      announce,
    };
  }

  // 隠したペインをカードから開けるか。一覧が読み込み済みでエラーが無く、状態の番号に対応する定義のカードがあるときだけ。
  function canOpenTerm({ loaded, readError, renderFailed, supported, definitions, states }, termId) {
    if (!loaded || readError || renderFailed || !supported) return false;
    return definitions.some(agent => String(states.get(agent.id)?.termId ?? '') === String(termId));
  }

  return { canOpenTerm, STATUS, TEXT, isStopCompleted, statusKey, confirmKey, isRestoring, isOperationBlocked, subtitle, stopConfirmation, toggleAction, summaryCounts, announcement, joinAnnouncements, inactiveNote, createResidentSidebar };
});
