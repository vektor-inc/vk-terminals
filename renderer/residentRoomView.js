// 相談ルームの画面。外から渡す IPC と DOM だけに依存する。
(function (root, factory) {
  const api = factory(typeof module === 'object' && module.exports ? require('./residentRoomModel') : root.VKResidentRoomModel);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKResidentRoomView = api;
})(typeof window !== 'undefined' ? window : globalThis, function (M) {
  'use strict';
  const READ_KEY = 'resident-room-read-v1';
  const OWNED = '別に起動している VK Terminals が相談ルームを使っているため、この起動では読むことも書くこともできません。そちらを終了すると、この画面で自動的に使えるようになります（5 秒ごとに確認します）。';
  const NEW = '新しいスレッドを始める';
  // 通知の連続は一つの進行中処理と、その後の一回にまとめる。
  function createRefreshQueue(run, schedule = fn => setTimeout(fn, 80)) {
    let running = false, pending = false, scheduled = false;
    async function drain() {
      scheduled = false;
      if (running) return;
      running = true;
      pending = false;
      try { await run(); } finally {
        running = false;
        if (pending) request();
      }
    }
    function request() {
      pending = true;
      if (!running && !scheduled) { scheduled = true; schedule(drain); }
    }
    return request;
  }
  function create({ document, ipc, storage, onOpen, onHide, confirmDelete, escapeLayers, focusTraps, onResume = () => {}, onShowPane = () => {}, onThreadChange = () => {}, onWorkPanesChange = () => {}, onToggleWide = () => {}, announce = () => {}, setInterval: every = setInterval, clearInterval: cancel = clearInterval, setTimeout: later = setTimeout, clearTimeout: cancelLater = clearTimeout, now = Date.now }) {
    const el = (tag, className = '', text = '') => {
      const node = document.createElement(tag);
      node.className = className;
      node.textContent = text;
      return node;
    };
    const button = (text, action, className = 'settings-secondary-button') => {
      const node = el('button', className, text); node.type = 'button'; node.addEventListener('click', action); return node;
    };
    const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
    // 同じ hidden の再代入でサイドバーの並べ替え監視を起こさない。
    const setHidden = (node, hidden) => { if (node.hidden !== hidden) node.hidden = hidden; };
    const time = at => new Date(at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    let result = null, threads = [], agents = [], supported = false, visible = false, selected = undefined;
    let focusPending = false, explicitNew = false, unreadBoundary = null, unreadDivider = null, reopenPending = false;
    let scrollPosition = 0, followBottom = true, listPosition = 0;
    const threadNodes = new Map(), contentKeys = new WeakMap();
    let pauseRevision = 0;
    let generation = 0, timer = null, read = null, lastUnread = 0, sidebarBody = null, sidebarSummary = null;
    let loadFailed = false, targetSeq = null, hintRevision = 0;
    let hintTimer = null, lastHintAnnouncement = '';
    let current = null, currentId = null, composing = false, options = [], optionIndex = -1, query = null, escaped = false;
    let cardAgent = null, offerRecipient = false, automaticDraft = '', pendingCard = null, guideSeen = false;
    const GUIDE_KEY = 'resident-card-room-guide-v1';
    try { guideSeen = !!storage?.getItem(GUIDE_KEY); } catch (_) { /* 保存を読めない環境ではこの起動の間だけ覚える。 */ }
    let agentStates = new Map();
    const drafts = new Map(), sending = new Set(), failures = new Map(), actionFailures = new Map(), replyFailures = new Map(), responseFailures = new Map(), messageNodes = new Map();
    const imageDrafts = new Map(), imageLoading = new Map(), imageErrors = new Map(), imagePendingCounts = new Map();
    let imageModalOpen = false, imagesRestored = false;
    const draftImages = id => imageDrafts.get(id) || [];
    const hasDraft = id => !!(drafts.get(id) || draftImages(id).length || imageLoading.get(id));
    const firstUnreadBeforePost = new Map();
    // 一時停止の前に配達待ちを表示していて、結果がまだ決まらない分。スレッド ID → [発言番号, 宛先] を JSON にした集合。
    const unsettledWaits = new Map();
    // 一時停止・再開・削除の応答待ちと、そのうち削除中のスレッド。
    const operating = new Set(), deleting = new Set();
    // 削除が成功したスレッド。遅れて届いた応答を反映しない。
    const removed = new Set();
    try { const raw = storage?.getItem(READ_KEY); read = raw ? JSON.parse(raw) : null; } catch (_) { read = {}; } // 保存が禁止・破損でも画面を使えるようにする。
    function persist() { try { storage?.setItem(READ_KEY, JSON.stringify(read)); } catch (_) { /* 保存できない場合もメモリでは既読を保つ。 */ } }
    const section = el('section', 'resident-room'); section.setAttribute('aria-label', '相談ルーム');
    const icon = name => {
      // テストの簡易 DOM には SVG の生成が無いため、空の要素で代える。
      if (!document.createElementNS) return el('span');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'resident-room-icon'); svg.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', `icons/ui.svg#${name}`); svg.append(use);
      return svg;
    };
    const iconButton = (name, label, action) => {
      const node = button('', action, 'resident-room-icon-button');
      node.title = label; node.setAttribute('aria-label', label); node.append(icon(name));
      return node;
    };
    const header = el('header', 'resident-room-header');
    const headingGroup = el('div', 'resident-room-heading');
    const heading = el('h2', 'resident-room-sr-only', '相談ルーム'); heading.tabIndex = -1;
    const titleBlock = el('div', 'resident-room-title-block');
    const titleAnchor = el('div', 'resident-room-anchor');
    const title = el('span', 'resident-room-title-text');
    const titleButton = button('', () => {}, 'resident-room-title'); titleButton.append(title, icon('chevron-down'));
    const titleHeading = el('h3'); titleHeading.append(titleButton);
    const aside = el('nav', 'resident-room-menu resident-room-threads'); aside.setAttribute('aria-label', 'スレッド一覧'); aside.id = 'resident-room-thread-menu';
    const newButton = button(NEW, () => { clearCard(); select(null); }, 'resident-room-new-thread');
    const list = el('div', 'resident-room-thread-list');
    const listNote = el('div', 'resident-room-list-note', '読み込んでいます…'); listNote.setAttribute('role', 'status');
    aside.append(list, listNote, newButton);
    titleAnchor.append(titleHeading, aside);
    const others = el('p', 'resident-room-others resident-room-warning'); others.hidden = true;
    const panesAnchor = el('div', 'resident-room-anchor');
    const panesCount = el('span'), panesWaiting = el('span', 'resident-room-warning');
    const panesButton = button('', () => {}, 'settings-secondary-button resident-room-panes-toggle'); panesButton.append(panesCount, panesWaiting, icon('chevron-down')); panesButton.hidden = true;
    const panesMenu = el('div', 'resident-room-menu resident-room-panes'); panesMenu.id = 'resident-room-pane-menu';
    panesMenu.setAttribute('role', 'group'); panesMenu.setAttribute('aria-label', '作業ペイン');
    panesAnchor.append(panesButton, panesMenu);
    titleBlock.append(titleAnchor, others, panesAnchor);
    headingGroup.append(heading, titleBlock);
    const tools = el('div', 'resident-room-tools');
    const actionsButton = iconButton('ellipsis', 'スレッドの操作', () => {}); actionsButton.hidden = true;
    const actionsPanel = el('div', 'resident-room-menu resident-room-thread-actions'); actionsPanel.id = 'resident-room-action-menu';
    actionsPanel.setAttribute('role', 'group'); actionsPanel.setAttribute('aria-label', 'スレッドの操作');
    const actionItem = (id, title, note, action) => {
      const node = button('', action, 'resident-room-action-item');
      const name = el('strong', '', title), description = el('span', '', note);
      name.id = `resident-room-${id}-name`; description.id = `resident-room-${id}-note`;
      node.setAttribute('aria-labelledby', name.id); node.setAttribute('aria-describedby', description.id);
      node.append(name, description);
      return { node, name, description };
    };
    const pauseItem = actionItem('pause', '一時停止', 'あとで再開できます', () => { actionsMenu.close(true); return changePause(!current?.stopped); });
    const deleteItem = actionItem('delete', 'スレッドを削除', 'やりとりを完全に消します', () => deleteThread());
    deleteItem.node.classList.add('is-danger');
    actionsPanel.append(pauseItem.node, el('hr'), deleteItem.node);
    const wideButton = iconButton('maximize', '会話を広く表示', onToggleWide); wideButton.disabled = true;
    tools.append(actionsButton, actionsPanel, wideButton, iconButton('x', '相談ルームをしまう', onHide));
    header.append(headingGroup, tools);
    const threadMenu = disclosure(titleButton, aside, {
      items: () => [...Array.from(list.children), newButton],
      current: () => list.querySelector('[aria-current="true"]') || newButton,
      onOpen: () => requestRefresh(),
    });
    const paneMenu = disclosure(panesButton, panesMenu, {
      items: () => Array.from(panesMenu.children),
      current: () => panesMenu.querySelector('[aria-current="true"]') || panesMenu.children[0],
    });
    const actionsMenu = disclosure(actionsButton, actionsPanel, {
      items: () => [pauseItem.node, deleteItem.node],
      current: () => pauseItem.node,
    });
    const detail = el('div', 'resident-room-detail');
    const alert = el('p', 'resident-room-error'); alert.setAttribute('role', 'alert'); alert.hidden = true;
    const band = el('div', 'resident-room-band'); band.hidden = true;
    let startNewButton = null;
    const pausedBar = el('div', 'resident-room-paused'); pausedBar.hidden = true;
    const resumeButton = button('再開する', () => changePause(false));
    pausedBar.append(el('p', '', '一時停止中です。発言は誰にも届きません。'), resumeButton);
    resumeButton.addEventListener('blur', () => resumeButton.classList.remove('is-guided'));
    const messages = el('div', 'resident-room-messages'); messages.tabIndex = 0;
    messages.append(el('p', '', '読み込んでいます…'));
    const jump = button('', () => { bottom(); markRead(); }); jump.hidden = true;
    // 宛先の確定前に入力すると、未確定キーの下書きが初回描画で失われる。
    const compose = el('form', 'resident-room-compose'); compose.hidden = true;
    const label = el('label'); label.htmlFor = 'resident-room-input';
    const input = el('textarea'); input.id = 'resident-room-input'; input.rows = 2;
    input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('aria-controls', 'resident-room-options'); input.setAttribute('aria-expanded', 'false');
    const suggestionList = el('div', 'resident-room-options'); suggestionList.id = 'resident-room-options'; suggestionList.setAttribute('role', 'listbox'); suggestionList.hidden = true;
    const hint = el('p', 'resident-room-hint'); hint.id = 'resident-room-hint'; input.setAttribute('aria-describedby', hint.id);
    const actions = el('div', 'resident-room-actions');
    const submit = button('送信', () => post(), 'resident-room-send');
    input.placeholder = `メッセージを入力（${/Mac/.test(globalThis.navigator?.platform || '') ? '⌘' : 'Ctrl'} + Enter で送信）`;
    label.className = 'resident-room-sr-only';
    const recipientRow = el('div', 'resident-room-to');
    const recipientButtons = el('div', 'resident-room-to-buttons'); recipientButtons.setAttribute('role', 'group'); recipientButtons.setAttribute('aria-label', '宛先');
    const recipientLabel = el('span', 'resident-room-hint', '宛先'); recipientLabel.setAttribute('aria-hidden', 'true');
    recipientRow.append(recipientLabel, recipientButtons, hint);
    const imagePicker = el('input'); imagePicker.type = 'file'; imagePicker.accept = 'image/png,image/jpeg'; imagePicker.multiple = true; imagePicker.hidden = true;
    const attach = button('画像を添付', () => imagePicker.click());
    attach.title = 'PNG・JPEGを添付します。ドラッグや画像だけの貼り付けも使えます。1枚10 MB、4枚・合計20 MBまで。';
    const draftGallery = el('div', 'resident-room-draft-images');
    const stoppedImageNote = el('p', 'resident-room-draft');
    const imageAlert = el('p', 'resident-room-error'); imageAlert.setAttribute('role', 'alert'); imageAlert.hidden = true;
    const imageStatus = el('p', 'resident-room-hint'); imageStatus.setAttribute('role', 'status'); imageStatus.hidden = true;
    const dropHint = el('div', 'resident-room-drop-hint'); dropHint.hidden = true;
    dropHint.append(el('strong', '', 'ここで離すと、返事に画像を添付します'), el('span', 'resident-room-hint', 'まだ送信はされません'));
    actions.append(attach, submit);
    compose.addEventListener('submit', event => { event.preventDefault(); post(); });
    const cardStatus = el('div', 'resident-room-card-status'); cardStatus.hidden = true; cardStatus.setAttribute('role', 'status');
    const addRecipient = button('', () => {
      const agent = currentCardAgent();
      if (composing || selected !== null || !agent) return;
      // 案内後に画像を取り消したり読み込みが失敗しても、宛先追加は実行する。
      if (offerRecipient && !M.hasRecipient(input.value, agent.name, agents)) {
        input.value = `@${agent.name} ` + input.value; drafts.set(null, input.value);
        automaticDraft = '';
      }
      // 定義が消えて宛先を認識できなくても、押した案内はここで終了する。
      offerRecipient = false;
      renderCardContext(); updateHint(); input.focus();
    }); addRecipient.hidden = true;
    const notice = el('div', 'resident-room-guide'); notice.hidden = true;
    notice.append(el('p', '', 'カードから相談ルームで話しかけられます。常駐ペインはカードの「ペインを表示」から開けます。'), button('閉じる', () => { notice.hidden = true; focusVisible(); }));
    const recipientGroup = el('div', 'resident-room-recipient');
    const recipientNote = el('p'); recipientNote.id = 'resident-room-recipient-note'; recipientNote.setAttribute('role', 'status'); input.setAttribute('aria-describedby', `${hint.id} ${recipientNote.id}`); recipientGroup.append(recipientNote, addRecipient);
    const context = el('div', 'resident-room-compose-context');
    context.append(cardStatus, recipientGroup);
    const field = el('div', 'resident-room-compose-field');
    field.append(label, suggestionList, input, actions, dropHint);
    compose.replaceChildren(context, recipientRow, draftGallery, field, imageAlert, imageStatus, imagePicker);
    detail.append(alert, band, messages, jump, pausedBar, compose); section.append(header, notice, detail);
    const row = el('div', 'resident-room-row'); row.hidden = true;
    const rowButton = button('相談ルーム', onOpen, 'resident-room-open'); rowButton.id = 'resident-room-open';
    const rowTitle = el('span', 'resident-room-row-title'); const rowName = el('span', 'resident-room-row-name', '相談ルーム');
    const badge = el('span', 'resident-room-unread');
    const replyBadge = el('span', 'resident-room-reply-count');
    const replySummary = el('span', 'resident-room-reply-count');
    rowTitle.append(rowName, replyBadge, badge);
    const subtitle = el('span', 'resident-room-row-sub'); rowButton.replaceChildren(rowTitle, subtitle); row.append(rowButton);
    const summaryBadge = el('span', 'resident-room-unread');
    const delayBadge = el('span', 'resident-room-warning resident-room-delivery-count'), delaySummary = el('span', 'resident-room-warning resident-room-delivery-count');
    rowTitle.append(delayBadge);

    // ボタンで開く一覧。Esc と外側の操作で閉じ、矢印キーで項目を移る。
    function disclosure(trigger, panel, { items, current: currentItem, onOpen = () => {} }) {
      let release = null;
      panel.hidden = true;
      trigger.setAttribute('aria-expanded', 'false'); trigger.setAttribute('aria-controls', panel.id);
      const close = restore => {
        if (panel.hidden) return;
        panel.hidden = true; trigger.setAttribute('aria-expanded', 'false');
        release?.(); release = null;
        if (restore) trigger.focus();
      };
      const open = () => {
        panel.hidden = false; trigger.setAttribute('aria-expanded', 'true');
        release = escapeLayers.register(() => close(true));
        currentItem()?.focus();
        onOpen();
      };
      trigger.addEventListener('click', () => (panel.hidden ? open() : close(false)));
      trigger.addEventListener('keydown', event => { if (event.key === 'ArrowDown' && panel.hidden) { event.preventDefault(); open(); } });
      panel.addEventListener('keydown', event => {
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        const nodes = items(), position = nodes.indexOf(document.activeElement);
        if (!nodes.length) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 : (position + (event.key === 'ArrowDown' ? 1 : -1) + nodes.length) % nodes.length;
        nodes[next].focus();
      });
      const outside = target => !panel.contains(target) && !trigger.contains(target);
      for (const node of [trigger, panel]) node.addEventListener('focusout', event => { if (event.relatedTarget && outside(event.relatedTarget)) close(false); });
      document.addEventListener?.('pointerdown', event => { if (!panel.hidden && outside(event.target)) close(false); }, true);
      // アプリ内ブラウザのページを押した操作は document に届かないため、ウィンドウ側のフォーカスの移動で閉じる。
      document.defaultView?.addEventListener?.('blur', () => close(false));
      return { close };
    }
    async function invoke(channel, value) {
      try { return await ipc.invoke(channel, value); } catch (error) { return { ok: false, message: `読み書きできませんでした。${error.message}` }; }
    }
    // 入力欄が閉じているときの移動先。
    function composeTarget() { return current?.stopped ? resumeButton : M.blocked(current) ? startNewButton : input; }
    function canAttach() {
      return visible && selected !== undefined && !loadFailed && !compose.hidden && !sending.has(selected) && !M.blocked(current) && result?.ok === true && result.draftAttachments !== null;
    }
    // 一時停止中の下書きは再開で元に戻すため、帯へは移さない。
    function renderDraftImages(closed = M.blocked(current) && !current?.stopped) {
      const images = draftImages(selected);
      const key = JSON.stringify([selected, images.map(image => image.id), sending.has(selected)]);
      updateContent(draftGallery, key, () => images.map((image, index) => {
        const card = el('div', 'resident-room-draft-image');
        const preview = el('img'); preview.src = image.thumbnail; preview.alt = ''; preview.width = 120; preview.height = 72;
        const caption = el('span', '', `画像${index + 1}`), name = el('span', 'resident-room-image-name', image.name);
        const remove = button('×', async () => {
          const id = selected;
          remove.disabled = true;
          const response = await invoke('resident-room:attachment-cancel', image.id);
          if (removed.has(id)) return;
          if (!response.ok) { imageErrors.set(id, response.message); remove.disabled = false; }
          else {
            imageDrafts.set(id, draftImages(id).filter(item => item.id !== image.id));
            announce(`画像${index + 1}の添付を取り消しました。残り ${draftImages(id).length} 枚`);
          }
          if (selected !== id) return;
          renderComposer();
          const buttons = draftGallery.querySelectorAll?.('button') || [];
          (buttons[Math.min(index, buttons.length - 1)] || composeTarget()).focus();
        }, 'settings-secondary-button resident-room-image-remove');
        remove.disabled = sending.has(selected);
        remove.setAttribute('aria-label', `画像${index + 1}（${image.name}）の添付を取り消す`);
        card.append(preview, caption, name, remove); return card;
      }));
      draftGallery.hidden = !images.length;
      if (closed && images.length) {
        setText(stoppedImageNote, `添付した画像 ${images.length} 枚（未送信）`);
        if (stoppedImageNote.parentNode !== band) band.insertBefore(stoppedImageNote, startNewButton);
        if (draftGallery.parentNode !== band) band.insertBefore(draftGallery, startNewButton);
      } else {
        stoppedImageNote.remove();
        if (draftGallery.parentNode !== compose) compose.insertBefore(draftGallery, field);
      }
      setText(imageAlert, imageErrors.get(selected) || ''); setHidden(imageAlert, !imageErrors.get(selected));
      setText(imageStatus, imageLoading.get(selected) ? '画像を読み込んでいます…' : ''); setHidden(imageStatus, !imageLoading.get(selected));
    }
    async function importImages(files, origin) {
      if (!canAttach()) return;
      const id = selected;
      // File はイベント中に取得し、スレッドごとの待ち行列で順番を保つ。
      const previous = imageLoading.get(id) || Promise.resolve();
      const accepted = files.slice(0, Math.max(0, 4 - draftImages(id).length - (imagePendingCounts.get(id) || 0)));
      const overflow = accepted.length < files.length;
      imagePendingCounts.set(id, (imagePendingCounts.get(id) || 0) + accepted.length);
      const reads = accepted.map(file => {
        if (file.size > 10 * 1024 * 1024) return Promise.resolve({ name: file.name, error: '10 MBを超えています。縮小してから添付してください。' });
        return file.arrayBuffer().then(bytes => ({ name: file.name, bytes: new Uint8Array(bytes) }), () => ({ name: file.name, error: '読み込めませんでした。もう一度添付してください。' }));
      });
      const task = previous.then(async () => {
        const errors = overflow ? ['添付できるのは4枚までです。上限を超えた画像は添付していません。'] : []; let added = 0;
        for (const read of reads) {
          try {
            const item = await read;
            if (removed.has(id)) continue;
            if (draftImages(id).length >= 4) { errors.push('添付できるのは4枚までです。上限を超えた画像は添付していません。'); continue; }
            if (item.error) { errors.push(`「${item.name}」は${item.error}`); continue; }
            const response = await invoke('resident-room:attachment-import', { thread: id, name: item.name, bytes: item.bytes });
            if (removed.has(id)) continue;
            if (response.ok) { imageDrafts.set(id, [...draftImages(id), response.attachment]); added++; }
            else errors.push(`「${item.name}」: ${response.message || '画像を読み込めませんでした。もう一度添付してください。'}`);
          } finally { imagePendingCounts.set(id, imagePendingCounts.get(id) - 1); }
        }
        if (removed.has(id)) return;
        imageErrors.set(id, [imageErrors.get(id), ...errors].filter(Boolean).join('\n'));
        if (added) announce(`画像を ${added} 枚添付しました。合計 ${draftImages(id).length} 枚`);
      }).finally(() => {
        if (imageLoading.get(id) === task) imageLoading.delete(id);
        if (selected === id) { renderComposer(); (M.blocked(current) ? composeTarget() : origin === 'button' ? attach : input)?.focus(); }
      });
      if (!imageLoading.has(id)) imageErrors.delete(id);
      imageLoading.set(id, task); renderComposer();
      await task;
    }
    imagePicker.addEventListener('change', () => { const files = Array.from(imagePicker.files || []); imagePicker.value = ''; importImages(files, 'button'); });
    input.addEventListener('paste', event => {
      if (event.clipboardData?.getData('text/plain')) return;
      const files = Array.from(event.clipboardData?.files || []);
      if (!files.length || !canAttach()) return;
      event.preventDefault(); importImages(files, 'paste');
    });
    const isFileDrag = event => Array.from(event.dataTransfer?.types || []).includes('Files');
    detail.addEventListener('dragover', event => {
      if (!isFileDrag(event) || !canAttach()) return;
      event.preventDefault(); detail.classList.add('room-drag-over'); dropHint.hidden = false;
    });
    detail.addEventListener('dragleave', event => { if (!detail.contains?.(event.relatedTarget)) { detail.classList.remove('room-drag-over'); dropHint.hidden = true; } });
    detail.addEventListener('drop', event => {
      detail.classList.remove('room-drag-over'); dropHint.hidden = true;
      if (!isFileDrag(event) || !canAttach()) return;
      event.preventDefault();
      importImages(Array.from(event.dataTransfer.files || []), 'drop');
      detail.classList.add('room-drop-done'); later(() => detail.classList.remove('room-drop-done'), 400);
    });
    document.addEventListener?.('dragenter', event => { if (isFileDrag(event) && canAttach()) detail.classList.add('room-drag-ready'); });
    const clearDrag = () => { detail.classList.remove('room-drag-ready', 'room-drag-over'); dropHint.hidden = true; };
    document.addEventListener?.('drop', clearDrag);
    document.addEventListener?.('dragend', clearDrag);
    document.addEventListener?.('dragleave', event => { if (!event.relatedTarget) clearDrag(); });
    function renderMessageImages(entry, message, thread) {
      if (!message.attachments?.length) return;
      if (!entry.images) {
        entry.images = el('div', 'resident-room-sent-images'); entry.imageNodes = new Map();
        entry.article.insertBefore(entry.images, entry.notes);
      }
      message.attachments.forEach((image, index) => {
        let tile = entry.imageNodes.get(image.id);
        if (!tile) {
          tile = button('', () => expandImage(thread, message, index, tile), 'settings-secondary-button resident-room-sent-image');
          tile.setAttribute('aria-label', `画像${index + 1}（${image.name}）を拡大`);
          tile.classList.add('image-unavailable');
          tile.append(el('span', '', `画像${index + 1}（${image.name}）`));
          const card = el('div');
          card.append(tile, el('span', 'resident-room-sent-image-caption', `画像${index + 1}`));
          entry.images.append(card); entry.imageNodes.set(image.id, tile);
        }
        if (tile.imageLoaded || tile.imagePending) return;
        tile.imagePending = true;
        invoke('resident-room:attachment-image', { thread, seq: message.seq, id: image.id }).then(response => {
          tile.imagePending = false;
          if (response.ok) {
            const preview = el('img'); preview.src = response.data; preview.alt = `画像${index + 1}（${image.name}）`; preview.width = 200; preview.height = 128;
            preview.addEventListener('error', () => { tile.imageLoaded = false; tile.classList.add('image-unavailable'); setText(tile, `画像を読み込めません（${image.name}）`); });
            tile.replaceChildren(preview); tile.classList.remove('image-unavailable'); tile.imageLoaded = true;
          } else setText(tile, `${response.missing ? '画像が見つかりません' : '画像を読み込めません'}（${image.name}）`);
        });
      });
    }
    async function expandImage(thread, message, index, origin) {
      if (imageModalOpen) return;
      imageModalOpen = true; reportVisibility();
      const dialog = el('dialog', 'resident-room-image-dialog');
      const name = el('p'), image = el('img'), error = el('p', 'resident-room-error'); error.setAttribute('role', 'alert');
      image.addEventListener('error', () => { image.hidden = true; setText(error, '画像を読み込めません'); });
      const navigation = el('div', 'resident-room-actions');
      let revision = 0;
      const show = async () => {
        const token = ++revision, meta = message.attachments[index];
        setText(name, `画像${index + 1}（${meta.name}） ${index + 1} / ${message.attachments.length}`);
        image.alt = name.textContent; image.hidden = true; setText(error, '');
        const response = await invoke('resident-room:attachment-image', { thread, seq: message.seq, id: meta.id, full: true });
        if (token !== revision) return;
        if (response.ok) { image.src = response.data; image.hidden = false; }
        else setText(error, response.missing ? '画像が見つかりません' : '画像を読み込めません');
      };
      const closeImage = button('閉じる', () => dialog.close());
      navigation.append(button('前の画像', () => { index = (index + message.attachments.length - 1) % message.attachments.length; show(); }), button('次の画像', () => { index = (index + 1) % message.attachments.length; show(); }), closeImage);
      if (message.attachments.length === 1) { navigation.children[0].hidden = true; navigation.children[1].hidden = true; }
      dialog.setAttribute('aria-label', '添付画像の拡大');
      dialog.append(name, image, error, navigation); document.body.append(dialog);
      // 背後のサイドバーが Esc の標準動作を止めないよう、共通の最前面レイヤーで受ける。
      const unregisterEscape = escapeLayers.register(() => dialog.close());
      dialog.addEventListener('close', () => { unregisterEscape(); releaseFocusTrap(); revision++; dialog.remove(); imageModalOpen = false; reportVisibility(); origin.focus(); });
      dialog.showModal();
      // 共通管理に登録し、拡大中はアプリ内ブラウザのページも隠す。
      const releaseFocusTrap = focusTraps.activate(dialog, { initialFocus: closeImage });
      show();
    }
    function syncSidebar() {
      const delayCount = threads.reduce((sum, t) => sum + (t.deliveryWaitCount || 0), 0);
      setText(delayBadge, delayCount ? `配達待ち ${delayCount}` : ''); setHidden(delayBadge, !delayCount);
      setText(delaySummary, delayBadge.textContent); setHidden(delaySummary, !delayCount);
      const replyCount = threads.reduce((sum, t) => sum + (t.replyCount || 0), 0);
      row.classList.toggle('needs-reply', replyCount > 0);
      setText(replyBadge, replyCount ? `要返事 ${replyCount}` : ''); setHidden(replyBadge, !replyCount);
      setText(replySummary, replyBadge.textContent); setHidden(replySummary, !replyCount);
      if (sidebarSummary && replySummary.parentNode !== sidebarSummary) sidebarSummary.append(replySummary);
      const count = M.unreadCount(threads, read || {});
      setHidden(row, !M.roomVisible(supported, agents, result));
      row.classList.toggle('is-shown', visible);
      rowButton.setAttribute('aria-current', visible ? 'true' : 'false');
      rowButton.setAttribute('aria-label', `相談ルーム${replyCount ? `、要返事 ${replyCount} 件` : ''}${count ? `、新着 ${count} 件` : ''}${delayCount ? `、5分を超える配達待ち ${delayCount} 件` : ''}`);
      setText(badge, count ? `新着 ${count > 99 ? '99+' : count}` : ''); setHidden(badge, !count);
      setText(summaryBadge, badge.textContent); setHidden(summaryBadge, !count);
      setText(subtitle, result?.reason === 'room-owned-elsewhere' ? '別の起動が使用中' : threads.length ? `スレッド ${threads.length} 件・最終 ${time(Math.max(...threads.map(thread => thread.updatedAt)))}` : 'まだ相談はありません');
      if (sidebarBody && row.parentNode !== sidebarBody) sidebarBody.prepend(row);
      if (sidebarSummary && summaryBadge.parentNode !== sidebarSummary) sidebarSummary.append(summaryBadge);
      if (sidebarSummary && sidebarSummary.lastChild !== delaySummary) sidebarSummary.append(delaySummary);
      if (!visible && !lastUnread && count) announce('相談ルームに新しい発言があります');
      lastUnread = count;
    }
    // 同じ内容の状態表示は入れ替えず、操作中のフォーカスと開閉を保つ。
    function updateContent(node, key, build) {
      if (contentKeys.get(node) === key) return;
      node.replaceChildren(...build()); contentKeys.set(node, key);
    }
    function atBottom() { return messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 48; }
    function rememberPosition() {
      if (!visible) return;
      if (!aside.getClientRects || aside.getClientRects().length) listPosition = aside.scrollTop;
      if (messages.getClientRects && !messages.getClientRects().length) return;
      scrollPosition = messages.scrollTop; followBottom = atBottom();
    }
    function showGuide() {
      if (!visible || guideSeen || !agents.length || !section.isConnected || section.closest('[hidden], [inert]') || !section.getClientRects().length) return;
      notice.hidden = false; guideSeen = true;
      try { storage?.setItem(GUIDE_KEY, 'seen'); } catch (_) { /* 保存できない場合はこの起動の間だけ覚える。 */ }
    }
    function restorePosition() {
      showGuide();
      aside.scrollTop = listPosition;
      if (followBottom) bottom(); else keepPosition();
    }
    // 非表示の本文は scrollTop が 0 になるため、控えた位置を上書きしない。
    function keepPosition() {
      if (messages.getClientRects && !messages.getClientRects().length) return;
      messages.scrollTop = scrollPosition; scrollPosition = messages.scrollTop;
    }
    function bottom() { messages.scrollTop = messages.scrollHeight; jump.hidden = true; scrollPosition = messages.scrollTop; followBottom = true; }
    // モーダルと全面ブラウザの背後は、寸法が残っていても見ている扱いにしない。
    function isThreadVisible() {
      return visible && !imageModalOpen && !reopenPending && current && currentId === current.id && !loadFailed
        && !section.closest?.('[inert]') && (!messages.getClientRects || messages.getClientRects().length > 0);
    }
    function markRead() {
      if (!isThreadVisible() || !atBottom()) return;
      jump.hidden = true;
      read[current.id] = current.messages.length; firstUnreadBeforePost.delete(current.id); persist(); syncSidebar(); renderList();
    }
    // 位置合わせ自身の scroll は無視し、高さ変更による既読化も防ぐ。
    messages.addEventListener('scroll', () => { if (!reopenPending && messages.scrollTop !== scrollPosition) { rememberPosition(); markRead(); } });
    aside.addEventListener('scroll', rememberPosition);
    function renderList() {
      const activeId = document.activeElement?.dataset?.threadId;
      const focused = threads.some(t => t.id === activeId) ? activeId : null;
      const ids = new Set(threads.map(t => t.id));
      for (const [id, node] of threadNodes) if (!ids.has(id)) { node.remove(); threadNodes.delete(id); }
      threads.forEach((thread, index) => {
        let node = threadNodes.get(thread.id);
        if (!node) {
          node = button('', () => select(thread.id), 'resident-room-thread');
          node.dataset.threadId = thread.id;
          node.append(el('strong'), el('span', 'resident-room-hint'), el('span', 'resident-room-unread'), el('span'), el('span', 'resident-room-reply-count'), el('span', 'resident-room-warning'), el('span', 'resident-room-warning resident-room-delivery-count'));
          threadNodes.set(thread.id, node);
        }
        const active = thread.id === selected ? 'true' : 'false';
        if (node.getAttribute('aria-current') !== active) node.setAttribute('aria-current', active);
        const unread = Math.max(0, thread.messageCount - (read?.[thread.id] || 0));
        [thread.title, `最終 ${time(thread.updatedAt)}${thread.workPaneCount ? `・作業ペイン ${thread.workPaneCount} 件` : ''}`, unread ? `新着 ${unread}` : '', M.threadStatus(thread)].forEach((text, i) => { setText(node.children[i], text); setHidden(node.children[i], !text); });
        setText(node.children[5], thread.noReplyCount ? '返事の投稿なし' : ''); setHidden(node.children[5], !thread.noReplyCount);
        setText(node.children[6], thread.deliveryWaitCount ? `配達待ち ${thread.deliveryWaitCount}` : ''); setHidden(node.children[6], !thread.deliveryWaitCount);
        node.classList.toggle('needs-reply', thread.replyCount > 0);
        setText(node.children[4], thread.replyCount ? `要返事 ${thread.replyCount}` : ''); setHidden(node.children[4], !thread.replyCount);
        if (list.children[index] !== node) {
          // フォーカス中の行自身を移すと blur が起きるため、前にある兄弟を後ろへ回す。
          if (document.activeElement === node && node.parentNode === list) {
            while (list.children[index] !== node) list.append(list.children[index]);
          } else list.insertBefore(node, list.children[index] || null);
        }
      });
      // 一覧を開かなくても、ほかのスレッドの返事待ちに気づけるようにする。
      const otherReplies = threads.reduce((sum, thread) => sum + (thread.id === selected ? 0 : thread.replyCount || 0), 0);
      setText(others, otherReplies ? `ほかのスレッドに要返事 ${otherReplies}` : ''); setHidden(others, !otherReplies);
      const noteKey = JSON.stringify([result?.ok, result?.message, result?.corrupt || [], result?.unavailable || []]);
      updateContent(listNote, noteKey, () => {
        if (result?.ok === false) return [el('p', 'resident-room-error', result.message || '読み込めませんでした。'), button('再読み込み', requestRefresh)];
        const nodes = [];
        if (result?.corrupt?.length) {
          const disclosure = el('details'); disclosure.append(el('summary', '', `読めないスレッド（${result.corrupt.length} 件）`), el('p', '', '記録は消していません。ファイルを確認してください。'));
          for (const id of result.corrupt) disclosure.append(el('p', '', `room-${id}.json`));
          nodes.push(disclosure);
        }
        if (result?.unavailable?.length) nodes.push(el('p', '', 'いま読めないスレッドがあります。少し待つと自動で読み直します。'));
        return nodes;
      });
    }
    function reportVisibility() {
      ipc.send?.('resident-room:visible', isThreadVisible() ? current.id : null);
    }
    const sizeObserver = document.defaultView?.ResizeObserver;
    let observedWidth = 0;
    if (sizeObserver) new sizeObserver(() => {
      // 列幅が変わると本文が折り返し直るため、末尾を読んでいたなら末尾に留まる。
      const width = messages.clientWidth;
      if (width && width !== observedWidth && visible && followBottom && !reopenPending) bottom();
      if (width) observedWidth = width;
      reportVisibility();
    }).observe(detail);
    // inert の付け外しでは ResizeObserver が動かない。祖先だけを対象に報告と既読を更新する。
    const mutationObserver = document.defaultView?.MutationObserver;
    if (mutationObserver) new mutationObserver(records => {
      if (!records.some(record => record.target === section || record.target.contains?.(section))) return;
      reportVisibility();
      markRead();
    }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['inert'] });
    function showFailure(text) { setText(alert, text || ''); alert.hidden = !text; }
    function renderComposer() {
      renderCardContext();
      // 遅れて届いた操作の応答で、読み取り失敗を新規入力へ変えない。
      if (loadFailed) return;
      const closed = M.blocked(current);
      const paused = !!current?.stopped && result?.ok !== false;
      const focusedInput = document.activeElement === input;
      const focusedCompose = focusedInput || !!compose.contains?.(document.activeElement);
      const focusedResume = document.activeElement === resumeButton;
      compose.hidden = selected === undefined || closed || result?.ok === false;
      pausedBar.hidden = !paused;
      resumeButton.setAttribute('aria-disabled', operating.has(selected) ? 'true' : 'false');
      actionsButton.hidden = !current || result?.ok === false;
      if (actionsButton.hidden) actionsMenu.close(false);
      setText(pauseItem.name, current?.stopped ? '再開する' : '一時停止');
      setText(pauseItem.description, current?.stopped ? '発言が届くようになります' : 'あとで再開できます');
      // 一時停止中は、上限の表示より一時停止を優先する。
      const showBand = !paused && (closed || current?.limitReached);
      band.hidden = !showBand;
      updateContent(band, JSON.stringify([current?.id, closed, showBand, current?.limitReachedAtRounds, current?.maxRounds, drafts.get(selected)]), () => {
        startNewButton = null;
        if (!showBand) return [];
        if (!closed) return [el('p', '', '常駐同士の会話は終了しました。要返事のある常駐への返事は届きます。')];
        const nodes = [el('p', '', `常駐同士の会話は終了しました（上限 ${current.limitReachedAtRounds || current.maxRounds} 往復）。続ける場合は、新しいスレッドを始めてください。`)];
        if (drafts.get(selected)) nodes.push(el('p', 'resident-room-draft', `下書き（未送信）: ${drafts.get(selected)}`));
        startNewButton = button(NEW, () => { clearCard(); select(null); });
        nodes.push(startNewButton); return nodes;
      });
      // 入力欄と再開ボタンが入れ替わるときは、フォーカスを残った側へ移す。
      if (paused && focusedCompose) resumeButton.focus();
      else if (closed && focusedInput) startNewButton?.focus();
      else if (!paused && focusedResume) (!compose.hidden ? input : startNewButton || titleButton).focus();
      setText(title, current?.title || NEW);
      messages.setAttribute('aria-label', current ? `スレッド「${current.title}」の発言` : '新しいスレッド');
      setText(label, current ? `「${current.title}」への返事` : NEW);
      const value = drafts.get(selected) || ''; if (!composing && input.value !== value) input.value = value;
      input.readOnly = sending.has(selected); compose.setAttribute('aria-busy', input.readOnly ? 'true' : 'false');
      const loading = !!imageLoading.get(selected);
      attach.disabled = input.readOnly;
      submit.setAttribute('aria-disabled', input.readOnly || loading ? 'true' : 'false'); setText(submit, input.readOnly ? '送信中…' : '送信');
      // 状態が変わった発言に、以前の保存失敗を残さない。
      const replyFailure = replyFailures.get(selected);
      if (replyFailure && current?.messages.find(item => item.seq === replyFailure.seq)?.userReplyState !== replyFailure.state) replyFailures.delete(selected);
      const responseErrors = responseFailures.get(selected);
      if (responseErrors) {
        for (const [key, failure] of responseErrors) {
          const delivery = current?.deliveries.find(d => d.seq === failure.seq && d.to === failure.residentId);
          if (!current?.messages.some(m => m.seq === failure.seq && m.author.kind === 'human') || !delivery || responseFailureKey(delivery) !== failure.state) responseErrors.delete(key);
        }
        if (!responseErrors.size) responseFailures.delete(selected);
      }
      if (!canAttach()) clearDrag();
      renderDraftImages(closed && !paused);
      updateHint(); showFailure([failures.get(selected), actionFailures.get(selected), replyFailures.get(selected)?.message, ...[...(responseFailures.get(selected)?.values() || [])].map(f => f.message)].filter(Boolean).join('\n'));
    }
    // 確認中は読まず、最後に確定した案内だけを入力の静穏後に知らせる。
    function cancelHintAnnouncement() {
      if (hintTimer !== null) cancelLater(hintTimer);
      hintTimer = null;
    }
    function setHint(text, revision) {
      setText(hint, text);
      if (!visible || loadFailed || composing || compose.hidden || !input.value.trim() || text === lastHintAnnouncement) return;
      hintTimer = later(() => {
        hintTimer = null;
        if (revision !== hintRevision || !visible || loadFailed || composing || compose.hidden || text === lastHintAnnouncement) return;
        lastHintAnnouncement = text; announce(text);
      }, 500);
    }
    // ボタンは使い回し、定期更新でフォーカスを失わせない。
    const recipientNodes = new Map();
    function renderRecipients() {
      for (const [id, node] of recipientNodes) if (!agents.some(agent => agent.id === id)) {
        if (document.activeElement === node) input.focus({ preventScroll: true });
        node.remove(); recipientNodes.delete(id);
      }
      agents.forEach((agent, index) => {
        let node = recipientNodes.get(agent.id);
        if (!node) {
          node = button('', event => toggleRecipient(agent.id, event), 'resident-room-to-button');
          // 名前だけを省略しても「（停止中）」が残るように分ける。
          node.nameLabel = el('span', 'resident-room-to-name'); node.stateLabel = el('span', 'resident-room-to-state');
          node.append(node.nameLabel, node.stateLabel);
          recipientNodes.set(agent.id, node);
        }
        const pressed = M.hasRecipient(input.value, agent.name, agents);
        setText(node.nameLabel, `@${agent.name}`); setText(node.stateLabel, stoppedLabel(agent));
        node.title = `@${agent.name}`;
        node.setAttribute('aria-pressed', pressed ? 'true' : 'false');
        node.setAttribute('aria-disabled', (agent.stopped && !pressed) || input.readOnly ? 'true' : 'false');
        if (recipientButtons.children[index] !== node) recipientButtons.insertBefore(node, recipientButtons.children[index] || null);
      });
      // 送り枠の外に隠れた常駐がいても気づけるよう、2人以上なら見出しに人数を添える。
      setText(recipientLabel, agents.length > 1 ? `宛先（全${agents.length}人）` : '宛先');
      setHidden(recipientLabel, !agents.length); setHidden(recipientButtons, !agents.length);
    }
    function toggleRecipient(id, event) {
      const agent = agents.find(item => item.id === id);
      if (!agent || composing || input.readOnly || sending.has(selected)) return;
      if (agent.stopped && !M.hasRecipient(input.value, agent.name, agents)) return;
      const next = M.toggleMention(input.value, agent.name, agents, input.selectionStart ?? input.value.length);
      input.value = next.text; input.setSelectionRange?.(next.caret, next.caret);
      drafts.set(selected, input.value);
      if (selected === null) automaticDraft = '';
      resizeInput(); closeOptions(); renderCardContext(); updateHint();
      // キーボード操作では続けて宛先を選べるよう、ボタンに留まる。
      if (event?.detail) input.focus({ preventScroll: true });
    }
    function resizeInput() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 180) + 'px'; }
    function updateHint() {
      renderRecipients();
      cancelHintAnnouncement();
      const revision = ++hintRevision;
      if (!current?.replyCount && !input.value.includes('@')) {
        setHint(input.value ? 'この発言には @名前 がないため、誰にも届きません。' : agents.length ? '届けたい相手を選んでください。' : '届けたい相手に @名前 を付けてください。', revision);
        return;
      }
      setText(hint, '宛先を確認しています…');
      invoke('resident-room:preview', { threadId: selected, text: input.value }).then(result => {
        if (revision !== hintRevision) return;
        const names = (result.recipients || []).map(a => a.name).join(' と ');
        setHint(!result.ok ? '宛先を確認できません。' : !names ? 'この発言は誰にも届きません。名前や停止状態を確認してください。' : `${names} に届きます。${result.count ? `${result.count} 件が返事済みになります。` : ''}`, revision);
      });
    }
    const workStates = new Map();
    const paneNodes = new Map();
    const WORK_STATES = { busy: '処理中', idle: '待機中', waiting: '入力待ち', closed: '閉じました', failed: '起動に失敗しました' };
    let shownWorkKey = null;
    // 表示中のスレッドから開いた作業ペイン。閉じたものは一覧にも件数にも含めない。
    function renderWorkPanes() {
      const works = new Map();
      for (const message of current?.messages || []) if (message.workPane) works.set(message.workPane.key, message.workPane);
      onWorkPanesChange([...works.keys()]);
      const stateOf = work => workStates.get(work.key) || work.state;
      const opened = [...works.values()].filter(work => stateOf(work) !== 'closed');
      for (const [key, node] of paneNodes) if (!opened.some(work => work.key === key)) {
        if (document.activeElement === node) panesButton.focus();
        node.remove(); paneNodes.delete(key);
      }
      opened.forEach((work, index) => {
        let node = paneNodes.get(work.key);
        if (!node) {
          node = button('', async () => {
            paneMenu.close(true);
            const response = await invoke('resident-room:show-work-pane', work.key);
            if (!response.ok) { workStates.set(work.key, 'closed'); renderWorkPanes(); }
          }, 'resident-room-pane-item');
          node.purposeLabel = el('span', 'resident-room-pane-purpose'); node.stateLabel = el('span', 'resident-room-pane-state');
          node.append(node.purposeLabel, node.stateLabel);
          paneNodes.set(work.key, node);
        }
        const state = stateOf(work);
        setText(node.purposeLabel, work.purpose); setText(node.stateLabel, WORK_STATES[state] || WORK_STATES.busy);
        node.title = `ペイン ${work.pane}「${work.purpose}」`;
        node.dataset.state = state;
        node.setAttribute('aria-current', work.key === shownWorkKey ? 'true' : 'false');
        if (panesMenu.children[index] !== node) panesMenu.insertBefore(node, panesMenu.children[index] || null);
      });
      const waiting = opened.filter(work => stateOf(work) === 'waiting').length;
      setText(panesCount, `作業ペイン ${opened.length} 件`);
      setText(panesWaiting, waiting ? `入力待ち ${waiting}` : ''); setHidden(panesWaiting, !waiting);
      if (!opened.length) paneMenu.close(false);
      setHidden(panesButton, !opened.length);
    }
    function renderWorkPane(entry, work) {
      entry.notes.className = 'resident-room-work-pane';
      const label = WORK_STATES[work.state] || WORK_STATES.busy;
      if (!entry.workSummary) {
        // 固定ラベルを分断せず、長い目的だけを枠内で折り返す。
        entry.workSummary = el('p', 'resident-room-work-summary');
        entry.workStatus = el('span', 'resident-room-work-nowrap');
        entry.workSummary.append(el('span', 'resident-room-work-nowrap', `ペイン ${work.pane}`), el('span', '', `「${work.purpose}」・`), entry.workStatus);
        entry.notes.append(entry.workSummary);
      }
      setText(entry.workStatus, label);
      if (work.state === 'closed' && entry.workButton) {
        if (document.activeElement === entry.workButton) { entry.article.setAttribute('tabindex', '-1'); entry.article.focus(); }
        entry.workButton.remove(); entry.workButton = null;
      } else if (work.state !== 'closed' && !entry.workButton) {
        entry.workButton = button(`ペイン ${work.pane} を表示`, async () => {
          const result = await invoke('resident-room:show-work-pane', work.key);
          if (!result.ok) { work.state = 'closed'; workStates.set(work.key, 'closed'); renderWorkPane(entry, work); renderWorkPanes(); }
        });
        entry.notes.append(entry.workButton);
      }
    }
    function keepReplyFocusVisible(target) {
      if (!target) return;
      // 入力欄の再表示で一覧が縮んでも、外枠を動かさずフォーカス枠まで見せる。
      const frame = messages.getBoundingClientRect(), rect = target.getBoundingClientRect();
      const style = document.defaultView?.getComputedStyle?.(target);
      const outline = Math.max(0, (parseFloat(style?.outlineWidth) || 0) + (parseFloat(style?.outlineOffset) || 0));
      // 画素への丸めで枠が欠けないよう、下へ送る量は切り上げ、上へ戻す量は切り下げる。
      if (rect.bottom + outline > frame.bottom) messages.scrollTop = Math.ceil(messages.scrollTop + rect.bottom + outline - frame.bottom);
      else if (rect.top - outline < frame.top) messages.scrollTop = Math.floor(messages.scrollTop + rect.top - outline - frame.top);
    }
    function renderReply(entry, message, thread) {
      if (!message.awaitUserReply) return;
      entry.article.classList.add('has-reply');
      const state = message.userReplyState;
      const replyName = agents.find(a => a.id === message.author.id)?.name || message.author.name;
      entry.article.classList.toggle('needs-reply', state === 'waiting');
      if (!entry.reply) { entry.reply = el('div', 'resident-room-reply'); entry.article.append(entry.reply); }
      const focusedControl = entry.replyToggle && document.activeElement === entry.replyToggle ? 'toggle'
        : entry.replyWrite && document.activeElement === entry.replyWrite ? 'write' : null;
      updateContent(entry.reply, JSON.stringify([state, replyName, M.blocked(thread), !!thread.stopped]), () => {
        if (!['waiting', 'dismissed'].includes(state)) {
          entry.replyToggle = null; entry.replyWrite = null;
          return [el('p', '', state === 'paused' ? '常駐の再開後に返事を受け付けます' : state === 'answered' ? '返事済み' : '返事の受け付けは終了しました')];
        }
        const status = el('p', '', state === 'waiting' ? 'あなたの返事を待っています' : '返事をしない発言');
        const controls = el('div', 'resident-room-actions');
        const reply = button(`${replyName}に返事を書く`, () => {
          // 一時停止中は入力欄が無いため、再開の操作へ案内する。
          if (current?.stopped) {
            // マウスで押したあとの移動には枠が付かないため、案内先が分かるように枠を付ける。
            resumeButton.classList.add('is-guided'); resumeButton.focus();
            announce('一時停止中です。再開すると返事を書けます。'); return;
          }
          const mention = '@' + replyName;
          if (!M.hasRecipient(input.value, replyName, agents)) input.value = `${mention} ${input.value}`;
          drafts.set(selected, input.value); updateHint(); input.focus({ preventScroll: true });
        });
        const toggle = button(state === 'waiting' ? '返事をしない' : '要返事に戻す', async () => {
          if (entry.replyPending) return;
          entry.replyPending = true;
          // disabled は選択を外すため、再描画後にも引き継ぐ操作ガードで二重送信を防ぐ。
          toggle.setAttribute('aria-disabled', 'true');
          const id = selected, revision = generation;
          replyFailures.delete(id); renderComposer();
          const response = await invoke('resident-room:dismiss', { threadId: id, seq: message.seq, dismissed: state === 'waiting' });
          entry.replyPending = false;
          entry.replyToggle?.removeAttribute('aria-disabled');
          // 別スレッドへ移った応答も元のスレッドにだけ控える。
          if (response.ok) replyFailures.delete(id);
          else if (threads.some(thread => thread.id === id)) replyFailures.set(id, { seq: message.seq, state, message: response.message || '保存できませんでした。もう一度操作してください。' });
          if (selected !== id || generation !== revision || !visible) return;
          if (!response.ok) { renderComposer(); return; }
          const ownsFocus = document.activeElement === entry.replyToggle;
          const activeThread = current;
          const activeMessage = activeThread?.messages.find(item => item.seq === message.seq);
          if (!activeMessage) return;
          const nextState = state === 'waiting' ? 'dismissed' : 'waiting';
          // 応答待ちの再描画ですでに反映された件数は二重に増減しない。
          if (['waiting', 'dismissed'].includes(activeMessage.userReplyState) && activeMessage.userReplyState !== nextState) {
            activeMessage.userReplyState = nextState;
            activeThread.replyCount = Math.max(0, (activeThread.replyCount || 0) + (state === 'waiting' ? -1 : 1));
          }
          for (const item of activeThread.messages) renderReply(messageNodes.get(item.seq), item, activeThread);
          renderComposer();
          const target = entry.replyToggle;
          if (ownsFocus) { keepReplyFocusVisible(target); rememberPosition(); }
          requestRefresh();
        });
        if (entry.replyPending) toggle.setAttribute('aria-disabled', 'true');
        entry.replyToggle = toggle;
        entry.replyWrite = M.blocked(thread) && !thread.stopped ? null : reply;
        if (entry.replyWrite) controls.append(reply);
        controls.append(toggle); return [status, controls];
      });
      // 更新でボタンを作り直しても、利用者が選択中の操作だけフォーカスを引き継ぐ。
      if (focusedControl) {
        const target = (focusedControl === 'toggle' ? entry.replyToggle : entry.replyWrite) || entry.article;
        if (target === entry.article) target.setAttribute('tabindex', '-1');
        if (document.activeElement !== target) target.focus({ preventScroll: true });
      }
    }
    let waitTimer = null;
    let responseReasonId = 0;
    // 保存失敗は、操作した発言・常駐・観測票の状態が続く間だけ残す。
    function responseFailureKey(d) {
      return JSON.stringify([d.state, d.noReply?.nonce, d.noReply?.state, d.noReply?.attempt, d.noReply?.requestedAt]);
    }
    // 処理中と最新の可否を合成し、処理終了で停止中の制約を消さない。
    function syncResponseControls(entry) {
      for (const node of entry.responses.values()) {
        for (const control of node.querySelectorAll('button')) {
          const blocked = entry.responsePending || (control.dataset.responseRetry && !node.responseRetryAllowed);
          if (blocked) control.setAttribute('aria-disabled', 'true');
          else control.removeAttribute('aria-disabled');
        }
      }
    }
    function renderDeliveryWait(entry, message, thread, initial) {
      if (!entry.waits) entry.waits = new Map();
      const checking = new Set(), unsettled = unsettledWaits.get(thread.id);
      for (const key of unsettled || []) {
        const [seq, to] = JSON.parse(key);
        if (seq !== message.seq) continue;
        if (thread.deliveries.some(d => d.kind === 'message' && d.seq === seq && d.to === to && d.state === 'sending')) checking.add(to);
        else unsettled.delete(key);
      }
      const waits = M.deliveryWaits(message, thread.deliveries, now(), new Set([...entry.waits.keys(), ...checking]), checking);
      for (const [id, node] of entry.waits) if (!waits.some(d => d.to === id)) {
        if (node.contains(document.activeElement)) { entry.article.tabIndex = -1; entry.article.focus({ preventScroll: true }); }
        node.remove(); entry.waits.delete(id);
        // 行が消えただけでは配達成功とみなさず、同じ発言・宛先の確定状態を伝える。
        const delivery = thread.deliveries.find(d => d.kind === 'message' && d.seq === message.seq && d.to === id);
        const notice = delivery?.state === 'delivered' ? 'の配達待ちが解消しました。'
          : delivery?.state === 'dropped' ? 'には届きませんでした。'
            : delivery?.state === 'unconfirmed' ? 'に届いたか確認できません。' : null;
        if (!initial && notice) announce(`@${delivery.residentName || node.waitName} ${notice}`);
      }
      if (entry.waitMark) { setText(entry.waitMark, waits.length ? '配達待ち' : ''); setHidden(entry.waitMark, !waits.length); entry.waitMark.classList.toggle('resident-room-warning', waits.some(d => d.highlight)); }
      for (const d of waits) {
        let node = entry.waits.get(d.to);
        if (!node) {
          node = el('div', 'resident-room-delivery-wait resident-room-hint');
          node.label = el('span'); node.reason = el('span'); node.line = el('p');
          node.line.append(node.label, node.reason); node.append(node.line);
          entry.waits.set(d.to, node);
          if (!initial) announce(`${d.label} ${d.text}`);
        } else if (!initial && !node.needsAction && d.action) announce(d.text);
        if (node.waitReason !== d.waitReason) {
          node.failure?.remove(); node.failure = null; node.waitRequest = null;
        }
        node.waitReason = d.waitReason;
        node.waitName = d.residentName || d.to; node.needsAction = d.action;
        const parent = entry.responses?.get(d.to) || entry.article;
        if (node.parentNode !== parent) parent.append(node);
        setText(node.label, d.label + '　'); node.label.classList.toggle('resident-room-warning', d.highlight);
        // 経過時間の無い「配達待ち」は時刻の上に出すため、ここは読み上げにだけ残す。
        node.label.classList.toggle('resident-room-sr-only', d.label === '配達待ち');
        setText(node.reason, d.text);
        if (d.action && !node.openPane) {
          node.openPane = button(`${node.waitName}の常駐ペインを開く`, async () => {
            node.failure?.remove(); node.failure = null;
            const request = {}; node.waitRequest = request;
            const control = node.openPane, revision = generation;
            const result = await invoke('resident-room:delivery-wait-pane', { threadId: thread.id, seq: message.seq, residentId: d.to });
            // 理由の変更・再操作・画面の切り替えを追い越した失敗は表示しない。
            if (node.waitRequest !== request || entry.waits.get(d.to) !== node || node.openPane !== control
              || !node.isConnected || !control?.isConnected || !visible || selected !== thread.id || generation !== revision) return;
            if (!result.ok) {
              // 空の live region を先に置き、同じ失敗も一度だけ読み上げる。
              node.failure = el('p'); node.failure.setAttribute('role', 'alert'); node.append(node.failure);
              setText(node.failure, result.message || '常駐ペインはまだ開けません');
            }
          }); node.append(node.openPane);
        } else if (!d.action && node.openPane) {
          if (document.activeElement === node.openPane) { entry.article.tabIndex = -1; entry.article.focus({ preventScroll: true }); }
          node.openPane.remove(); node.openPane = null;
          node.failure?.remove(); node.failure = null; node.waitRequest = null;
        }
        if (node.openPane) setText(node.openPane, `${node.waitName}の常駐ペインを開く`);
      }
      if (!entry.waitAuto) { entry.waitAuto = el('p', 'resident-room-delivery-auto resident-room-hint'); entry.article.append(entry.waitAuto); }
      if (entry.article.lastChild !== entry.waitAuto) entry.article.append(entry.waitAuto);
      setText(entry.waitAuto, waits.some(d => d.automatic) ? '相手が受け取れる状態になると、自動で届きます。' : '');
      entry.waitAuto.hidden = !waits.some(d => d.automatic);
    }
    function renderNoReply(entry, message, thread) {
      if (message.author.kind !== 'human') return;
      if (!entry.responses) entry.responses = new Map();
      const deliveries = thread.deliveries.filter(d => d.seq === message.seq && d.noReply && (['delivered', 'dropped', 'unconfirmed'].includes(d.state) || (d.noReply.attempt > 1 && ['unread', 'sending'].includes(d.state))) && (['missing', 'unknown', 'queued'].includes(d.noReply.state) || (d.noReply.state === 'watching' && d.noReply.attempt > 1)));
      for (const [id, node] of entry.responses) if (!deliveries.some(d => d.to === id)) {
        if (node.contains(document.activeElement)) { entry.article.tabIndex = -1; entry.article.focus({ preventScroll: true }); }
        node.remove(); entry.responses.delete(id);
      }
      for (const d of deliveries) {
        let node = entry.responses.get(d.to);
        if (!node) { node = el('section', 'resident-room-no-reply'); entry.responses.set(d.to, node); entry.article.append(node); }
        node.responseRetryAllowed = d.retryAllowed;
        const o = d.noReply, pending = ['queued', 'watching'].includes(o.state);
        const key = JSON.stringify([pending ? 'pending' : o, d.canReadResponse && !pending, d.residentName]);
        const focused = node.contains(document.activeElement);
        const wasOpen = node.querySelector('details')?.open === true;
        const priorKey = contentKeys.get(node);
        updateContent(node, key, () => {
          node.classList.toggle('is-pending', pending);
          const content = el('div');
          const text = pending ? `${d.residentName}に、返事の投稿をもう一度頼みました（${time(o.requestedAt)}）。`
            : o.state === 'unknown' ? `${d.residentName}の応答を確認できませんでした`
            : o.attempt > 1 ? `もう一度頼みましたが、返事が投稿されていません（${o.attempt} 回目）。ペインで様子を確かめてください。`
            : `${d.residentName}の応答は終わりましたが、返事が投稿されていません。`;
          content.append(el('p', '', text));
          if (pending) return Array.from(content.childNodes);
          const request = { threadId: thread.id, seq: message.seq, residentId: d.to };
          if (d.canReadResponse) {
            const details = el('details'), summary = el('summary', '', 'ペインでの最後の応答を読む');
            const body = el('pre'); details.append(summary, body); content.append(details);
            let loaded = false;
            details.addEventListener('toggle', async () => {
              if (!details.open || loaded) return;
              loaded = true;
              const result = await invoke('resident-room:response', { ...request, action: 'read' });
              body.textContent = result.text || '最後の応答を取り出せませんでした。';
            });
          }
          const controls = el('div', 'resident-room-actions resident-room-no-reply-actions');
          const act = async action => {
            if (entry.responsePending || (action === 'retry' && !node.responseRetryAllowed)) return;
            entry.responsePending = true;
            syncResponseControls(entry);
            const failureState = responseFailureKey(d);
            const key = `${message.seq}:${d.to}`;
            // 同じ失敗が続いても通知されるよう、要求前に対象のエラーだけを消す。
            responseFailures.get(thread.id)?.delete(key); renderComposer();
            const result = await invoke('resident-room:response', { ...request, action });
            entry.responsePending = false;
            syncResponseControls(entry);
            if (removed.has(thread.id)) return;
            if (result.ok) responseFailures.get(thread.id)?.delete(key);
            else {
              if (!responseFailures.has(thread.id)) responseFailures.set(thread.id, new Map());
              responseFailures.get(thread.id).set(key, { seq: message.seq, residentId: d.to, state: failureState, message: result.message || '操作できませんでした' });
            }
            renderComposer();
            // 再依頼は状態表示、失敗は role=alert に通知を任せて重複を避ける。
            if (result.ok && action !== 'retry' && selected === thread.id && visible) announce(action === 'dismiss' ? '表示を消しました' : 'ペインを表示しました');
            if (result.ok && action !== 'pane' && selected === thread.id && visible) requestRefresh();
          };
          const retry = button('もう一度返事を頼む', () => act('retry')); retry.dataset.responseRetry = 'true';
          const pane = button('ペインを表示', () => act('pane'));
          controls.append(...(o.attempt > 1 ? [pane, retry] : [retry, pane]), button('この表示を消す', () => act('dismiss')));
          const reason = el('p', 'resident-room-no-reply-reason');
          reason.id = `resident-room-retry-reason-${++responseReasonId}`;
          content.append(controls, reason);
          return Array.from(content.childNodes);
        });
        const retry = node.querySelector('[data-response-retry]');
        if (retry) {
          const reason = node.querySelector('.resident-room-no-reply-reason');
          reason.textContent = d.retryReason || '';
          reason.hidden = !!d.retryAllowed;
          if (d.retryAllowed) retry.removeAttribute('aria-describedby');
          else retry.setAttribute('aria-describedby', reason.id);
        }
        syncResponseControls(entry);
        if (priorKey !== key && wasOpen && node.querySelector('details')) node.querySelector('details').open = true;
        if (priorKey !== key && selected === thread.id && visible) announce(pending ? `${d.residentName}に返事の投稿をもう一度頼みました` : o.state === 'unknown' ? `${d.residentName}の応答を確認できませんでした` : `${d.residentName}の返事の投稿がありません`);
        if (focused && !node.contains(document.activeElement)) { entry.article.tabIndex = -1; entry.article.focus({ preventScroll: true }); }
      }
    }
    function createMessage(message) {
      const kind = message.workPane || message.author.kind === 'system' ? 'record' : message.author.kind === 'human' ? 'human' : 'resident';
      const article = el('article', `resident-room-message is-${kind}`); article.dataset.seq = message.seq;
      const meta = el('header'); const at = el('time', '', time(message.at)); at.dateTime = new Date(message.at).toISOString(); at.title = new Date(message.at).toLocaleString('ja-JP');
      // 作業ペインの記録は、1行目（誰が開いたか）だけを文として出す。残りはペインの状態の行が示す。
      const text = message.workPane ? message.text.split('\n')[0] : message.text;
      const body = el('div', 'resident-room-message-text');
      for (const paragraph of M.paragraphs(text)) {
        const node = el('p');
        for (const part of M.splitMentions(paragraph, message.mentions)) node.append(el('span', part.mention ? 'resident-room-mention' : '', part.text));
        body.append(node);
      }
      const notes = el('div', 'resident-room-warning');
      const entry = { article, notes, noteKey: '' };
      if (kind === 'record') {
        meta.append(el('span', '', 'アプリの記録'), at);
        article.append(meta, body, notes);
        return entry;
      }
      if (kind === 'resident') {
        const { initial, tone } = M.avatar(message.author);
        const icon = el('span', 'resident-room-avatar', initial); icon.setAttribute('aria-hidden', 'true'); icon.dataset.tone = tone;
        meta.append(icon);
      }
      meta.append(el('strong', '', kind === 'human' ? '利用者' : message.author.name), el('span', '', kind === 'human' ? '人' : '常駐'));
      const line = el('div', 'resident-room-line');
      const side = el('div', 'resident-room-side');
      entry.waitMark = el('span'); entry.waitMark.hidden = true; entry.waitMark.setAttribute('aria-hidden', 'true');
      side.append(entry.waitMark, at);
      line.append(body, side); article.append(meta, line, notes);
      return entry;
    }
    // 発言のうち、状態が変わると描き直す部分。initial は配達待ちの変化を読み上げない指定。
    function renderMessageState(entry, message, thread, initial) {
      renderMessageImages(entry, message, thread.id);
      renderReply(entry, message, thread);
      renderNoReply(entry, message, thread);
      renderDeliveryWait(entry, message, thread, initial);
      const unrouted = message.author.kind === 'human' && !(message.mentions || []).length;
      const notes = unrouted ? ['宛先がないため、記録だけ残しました。'] : M.deliveryNotes(message, thread.deliveries); const key = notes.join('\n');
      if (key !== entry.noteKey) { entry.notes.replaceChildren(...notes.map(n => el('p', unrouted ? 'resident-room-unrouted' : '', n))); entry.noteKey = key; }
    }
    // 区切りは後から付け外しするため、描画のたびに並び全体から連続を判定し直す。
    function markContinued(thread) {
      const bySeq = new Map(thread.messages.map(message => [String(message.seq), message]));
      let previous = null;
      for (const node of Array.from(messages.children)) {
        const message = node.dataset?.seq === undefined ? null : bySeq.get(String(node.dataset.seq));
        if (message) node.dataset.continued = M.sameSpeaker(previous, message) ? 'true' : 'false';
        previous = message;
      }
    }
    function renderMessages(thread, opening) {
      const near = followBottom;
      const alignUnread = opening || (reopenPending && followBottom);
      const oldCount = current?.id === thread.id ? current.messages.length : 0;
      const readCount = read?.[thread.id] || 0;
      const added = thread.messages.length > oldCount;
      // 開き直しでは既存の本文にも区切りを置き直し、既読の古い区切りは次の新着で外す。
      if (opening || reopenPending || (added && readCount >= oldCount)) {
        unreadDivider?.remove(); unreadDivider = null; unreadBoundary = null;
      }
      if (currentId !== thread.id) { messages.replaceChildren(); contentKeys.delete(messages); messageNodes.clear(); currentId = thread.id; }
      if (opening || reopenPending) {
        unreadBoundary = firstUnreadBeforePost.get(thread.id) ?? (thread.messages.length > readCount ? readCount + 1 : null);
      } else if (added && unreadBoundary === null && (!near || (messages.getClientRects && !messages.getClientRects().length))) {
        unreadBoundary = firstUnreadBeforePost.get(thread.id) ?? (readCount + 1);
      }
      reopenPending = false;
      if (waitTimer !== null) { cancelLater(waitTimer); waitTimer = null; }
      const deadlines = thread.deliveries.filter(d => d.state === 'unread' && d.waitChecked).map(d => M.waitDeadline(d) - now()).filter(ms => ms > 0);
      if (deadlines.length) waitTimer = later(() => { waitTimer = null; if (visible) requestRefresh(); }, Math.min(...deadlines));
      let limited = false, previousDay = '';
      for (const message of thread.messages) {
        const day = new Date(message.at).toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric' });
        let entry = messageNodes.get(message.seq);
        if (!entry) {
          if (day !== previousDay) messages.append(el('div', 'resident-room-divider is-day', day));
          if (!limited && (message.mentions || []).some(m => m.status === 'limit-reached')) messages.append(el('div', 'resident-room-divider', '常駐同士の会話は終了しました'));
          entry = createMessage(message); messages.append(entry.article); messageNodes.set(message.seq, entry);
        }
        if (message.seq === unreadBoundary && !unreadDivider) {
          unreadDivider = el('div', 'resident-room-divider is-unread', 'ここから新着');
          messages.insertBefore(unreadDivider, entry.article);
        }
        if (message.workPane) {
          if (workStates.has(message.workPane.key)) message.workPane.state = workStates.get(message.workPane.key);
          renderWorkPane(entry, message.workPane);
          previousDay = day;
          continue;
        }
        renderMessageState(entry, message, thread, !entry.waitInitialized); entry.waitInitialized = true;
        limited ||= (message.mentions || []).some(m => m.status === 'limit-reached'); previousDay = day;
      }
      current = thread;
      renderWorkPanes();
      markContinued(thread);
      if (opening && targetSeq === null) targetSeq = thread.messages.find(m => m.userReplyState === 'waiting')?.seq || null;
      const position = targetSeq !== null ? 'reply' : alignUnread && unreadDivider ? 'unread' : (opening || near ? 'bottom' : 'preserve');
      const count = thread.messages.length - (read?.[thread.id] || 0);
      jump.hidden = position === 'bottom' || !count;
      setText(jump, `${firstUnreadBeforePost.has(thread.id) ? '送った返事と' : ''}新しい発言 ${count} 件 ↓`);
      if (!opening && thread.messages.length > oldCount) {
        const fresh = thread.messages.slice(oldCount).filter(m => m.author.kind === 'resident');
        if (fresh.length) announce(fresh.length === 1 ? `${fresh[0].author.name}の発言: ${fresh[0].text.slice(0, 60)}` : `新しい発言が ${fresh.length} 件あります`);
      }
      return position;
    }
    // 失敗した選択に前の本文や操作を関連付けず、下書きは元のキーに残す。
    function clearFailedThread() {
      loadFailed = true; hintRevision++; cancelHintAnnouncement();
      ipc.send?.('resident-room:visible', null);
      current = null; currentId = null; messageNodes.clear();
      renderWorkPanes();
      const selectedThread = threads.find(thread => thread.id === selected);
      setText(title, selectedThread?.title || NEW);
      messages.setAttribute('aria-label', selectedThread ? `スレッド「${selectedThread.title}」の発言` : '新しいスレッド');
      setText(label, '');
      compose.hidden = true; pausedBar.hidden = true; actionsButton.hidden = true; actionsMenu.close(false); band.hidden = true; jump.hidden = true;
      band.replaceChildren(); contentKeys.delete(band); closeOptions();
    }
    // 選択・開閉の世代が変わった応答は画面に反映しない。
    async function refresh() {
      workStates.clear();
      const token = generation, paused = pauseRevision;
      const listed = await invoke('resident-room:list');
      if (token !== generation || paused !== pauseRevision) { requestRefresh(); return; }
      const next = !listed.ok ? listed : { ...listed, threads: listed.threads.filter(thread => !removed.has(thread.id)),
        ...(listed.draftAttachments ? { draftAttachments: listed.draftAttachments.filter(image => !removed.has(image.thread)) } : {}) };
      result = next;
      if (next.ok) {
        if (!imagesRestored && next.draftAttachments !== null) {
          for (const image of next.draftAttachments || []) imageDrafts.set(image.thread, [...draftImages(image.thread), image]);
          imagesRestored = true;
        }
        threads = next.threads; read = M.reconcileRead(threads, read);
        for (const id of responseFailures.keys()) if (!threads.some(thread => thread.id === id)) responseFailures.delete(id);
        for (const id of replyFailures.keys()) if (!threads.some(thread => thread.id === id)) replyFailures.delete(id);
        for (const id of firstUnreadBeforePost.keys()) if (!Object.hasOwn(read, id)) firstUnreadBeforePost.delete(id);
        persist();
      }
      syncSidebar();
      if (!visible) return;
      renderList();
      const owned = next.reason === 'room-owned-elsewhere';
      titleBlock.hidden = owned;
      // 題を出せない間は、相談ルームの見出しを画面にも出す。
      heading.className = owned ? '' : 'resident-room-sr-only';
      if (owned) threadMenu.close(false);
      if (!next.ok) {
        clearFailedThread(); showFailure('');
        updateContent(messages, JSON.stringify(['error', next.reason, next.message]), () => [el('p', '', next.reason === 'room-owned-elsewhere' ? OWNED : next.message || '読み込めませんでした。'), button('もう一度確認する', requestRefresh)]);
        if (focusPending) { focusPending = false; messages.querySelector('button')?.focus({ preventScroll: true }); }
        return;
      }
      // 削除中のスレッドは、応答が来るまで表示を切り替えない。
      if (selected && deleting.has(selected)) return;
      if (selected === undefined || (selected === null && !explicitNew && !hasDraft(null)) || (selected && !threads.some(t => t.id === selected))) {
        // 消えた通知先の発言番号を、切り替え先へ持ち越さない。
        const replaced = typeof selected === 'string';
        selected = threads[0]?.id || null; targetSeq = null;
        if (replaced) onThreadChange();
      }
      if (!selected) ipc.send?.('resident-room:visible', null);
      if (selected) {
        const id = selected;
        const response = await invoke('resident-room:read', id);
        if (token !== generation || !visible || selected !== id || removed.has(id)) return;
        if (paused !== pauseRevision) { requestRefresh(); return; }
        if (response.ok) {
          loadFailed = false;
          // 画面外へスクロールした利用者を、選択中のボタンへ引き戻さない。
          const focusedReply = [...messageNodes.values()].find(entry => entry.replyToggle === document.activeElement);
          const frame = messages.getBoundingClientRect(), rect = focusedReply?.replyToggle.getBoundingClientRect();
          const replyWasVisible = messages.clientHeight > 0 && (!messages.getClientRects || messages.getClientRects().length > 0)
            && rect && rect.bottom > frame.top && rect.top < frame.bottom;
          const position = renderMessages(response.thread, currentId !== id); renderComposer();
          reportVisibility();
          // 入力欄・帯・新着ボタンを反映した最終の高さで位置を決め、読む前の既読化を防ぐ。
          if (position === 'reply' || position === 'unread') {
            // 外側の overflow:hidden な祖先を動かさず、発言一覧の中だけで位置を合わせる。
            const anchor = position === 'reply' ? messageNodes.get(targetSeq)?.article : unreadDivider;
            // scrollTop は画面の画素に丸められる。切り上がると区切りや発言の上端が欠けるため、手前の整数に揃える。
            if (anchor) messages.scrollTop = Math.floor(messages.scrollTop + anchor.getBoundingClientRect().top - messages.getBoundingClientRect().top - messages.clientTop);
            if (position === 'reply') targetSeq = null;
            // 短い本文を読み終えた位置なら追従する。非表示の高さ0は末尾とみなさない。
            scrollPosition = messages.scrollTop;
            followBottom = messages.clientHeight > 0 && (!messages.getClientRects || messages.getClientRects().length > 0) && atBottom();
            markRead(); scrollPosition = messages.scrollTop;
          } else if (position === 'bottom') { bottom(); markRead(); }
          // 本文より上の増減はブラウザの補正に任せ、表示中の位置だけ控える。
          else if (!messages.getClientRects || messages.getClientRects().length) {
            if (replyWasVisible) keepReplyFocusVisible(focusedReply.replyToggle);
            scrollPosition = messages.scrollTop;
          }
        }
        else { clearFailedThread(); showFailure(response.message); updateContent(messages, 'read-error', () => [button('もう一度読み込む', requestRefresh)]); }
      } else {
        current = null; currentId = null; messageNodes.clear();
        renderWorkPanes();
        loadFailed = false; renderNew();
        renderComposer();
      }
      renderList();
      if (focusPending) {
        focusPending = false;
        fallbackTarget().focus({ preventScroll: true });
      }
    }
    // 自動宛先の寿命は新規下書きに合わせ、カード情報の解除では消さない。
    function clearCard() { cardAgent = null; }
    // 入力欄を出せないときは題のボタン、それも出せないときは見出しへ移す。
    function fallbackTarget() { return !compose.hidden ? input : !pausedBar.hidden ? resumeButton : titleBlock.hidden ? heading : titleButton; }
    function focusVisible() { fallbackTarget().focus(); }
    // 改名は最新の定義に揃え、削除・読み取り失敗では押したカードを使う。
    function currentCardAgent() { return agents.find(a => a.id === cardAgent?.id) || cardAgent; }
    function stoppedLabel(agent) { return agent.stopped ? agent.stopUnconfirmed ? '（停止未確認）' : '（停止中）' : ''; }
    function renderCardContext() {
      const agent = currentCardAgent();
      const state = agentStates.get(agent?.id);
      const problem = selected === null && agent && ['stopping', 'stopped', 'error'].includes(state?.status);
      const operation = state?.roomOperation;
      const focusedAction = cardStatus.contains(document.activeElement) ? document.activeElement.dataset.roomAction : null;
      // 起動し直しの固定中は、サイドバーのカードと同じく再開を出さない（停止はカードから行う）。
      const restartHeld = !!state?.restartHold && !state.stopped;
      const key = JSON.stringify([selected, agent?.id, agent?.name, state?.status, state?.reason, state?.error, state?.roomBlocked, operation, state?.roomFailure, state?.roomPane, restartHeld]);
      setHidden(cardStatus, !problem);
      updateContent(cardStatus, key, () => {
        if (!problem) return [];
        const check = state.roomPane ? 'ペインで原因を確かめてください。' : '';
        // 停止やペインの終了を確かめられていない異常には、「止まって」を付けない。
        const unconfirmed = ['stop-failed', 'pane-unconfirmed', 'ticket-mismatch', 'holder-unreachable', 'restore-failed', 'duplicate-panes'].includes(state.reason);
        const nodes = [el('p', '', state.status === 'stopping' ? `${agent.name}は停止できたか確認しています。終わるまで待つか、再開してから送ってください。`
          : state.status === 'stopped' ? `${agent.name}は停止中です。再開してから送ってください。`
          : unconfirmed ? `${agent.name}: ${state.error || ''}${check}` : `${agent.name}は異常で止まっています。${state.error || ''}${check}`)];
        // 停止の応答待ちを、再開中と誤って案内しない。
        const resume = button(operation === 'resume' ? '再開しています…' : operation === 'stop' ? '停止しています…' : `${agent.name}を再開`, () => { if (!state.roomBlocked && !operation) onResume(agent.id); });
        resume.dataset.roomAction = 'resume';
        resume.setAttribute('aria-disabled', state.roomBlocked || operation ? 'true' : 'false');
        const controls = el('div', 'resident-room-actions');
        if (state.status === 'error' && state.roomPane) {
          const pane = button('ペインを表示して確認', () => onShowPane(agent.id));
          pane.dataset.roomAction = 'pane'; controls.append(pane);
        }
        if (!restartHeld) controls.append(resume);
        if (controls.children.length) nodes.push(controls);
        if (state.roomFailure) nodes.push(el('p', 'resident-room-error', state.roomFailure));
        return nodes;
      });
      if (focusedAction && !cardStatus.contains(document.activeElement)) (cardStatus.querySelector(`[data-room-action="${focusedAction}"]`) || input).focus();
      // 案内はカード操作でだけ開始し、終了後は入力中に出し直さない。
      const draft = drafts.get(null) || '';
      if (!agent || !hasDraft(null) || M.hasRecipient(draft, agent.name, agents)) offerRecipient = false;
      const add = selected === null && offerRecipient;
      setHidden(addRecipient, !add); setHidden(recipientGroup, !add);
      setText(recipientNote, add ? `書きかけの文を残しています。宛先に ${agent.name} は入っていません。` : '');
      if (agent) setText(addRecipient, `@${agent.name} を宛先に加える`);
    }
    function openAgent(agent) {
      // IME の確定前は選択と文字列の変更を遅らせる。
      if (composing) { pendingCard = agent; return; }
      cardAgent = agent;
      const before = drafts.get(null) || '';
      // 添付済み・読み込み中の画像も、手入力と同じく宛先を自動変更しない。
      const next = draftImages(null).length || imageLoading.get(null)
        ? { text: before, add: !M.hasRecipient(before, agent.name, agents) }
        : M.cardDraft(before, agent.name, automaticDraft, agents);
      offerRecipient = next.add;
      if (next.text !== before) automaticDraft = next.text;
      drafts.set(null, next.text);
      select(null);
    }
    function renderNew() {
      const agent = currentCardAgent();
      const recent = agent ? M.recentThreads(threads, agent.id) : [];
      const focusedRecent = messages.contains(document.activeElement) ? document.activeElement.dataset.threadId : null;
      updateContent(messages, JSON.stringify(['new', agent?.id, agent?.name, recent.map(({ id, title, updatedAt, messageCount, replyCount }) => [id, title, updatedAt, messageCount, replyCount])]), () => {
        const nodes = [el('p', '', '新しいスレッドを始めます。相談してほしい相手を @名前 で指定して書き込んでください')];
        if (recent.length) {
          const group = el('section', 'resident-room-recent');
          const recentHeading = el('h4', '', agent.name);
          recentHeading.append(el('span', 'resident-room-nowrap', 'との続きを開く'));
          group.append(recentHeading);
          for (const thread of recent) {
            const node = button('', () => select(thread.id), 'resident-room-thread'); node.dataset.threadId = thread.id;
            node.append(el('strong', '', thread.title), el('span', 'resident-room-hint', `最終 ${time(thread.updatedAt)}・${thread.messageCount} 件`));
            node.classList.toggle('needs-reply', thread.replyCount > 0);
            if (thread.replyCount) node.append(el('span', 'resident-room-reply-count', `要返事 ${thread.replyCount}`));
            group.append(node);
          }
          nodes.push(group);
        }
        return nodes;
      });
      if (focusedRecent) ([...messages.querySelectorAll('button')].find(n => n.dataset.threadId === focusedRecent) || input).focus();
    }
    const requestRefresh = createRefreshQueue(refresh);
    function select(id) {
      ipc.send?.('resident-room:visible', null);
      // 読み取りに失敗して残った通知の位置は、次の選択へ引き継がない。
      targetSeq = null;
      loadFailed = false; cancelHintAnnouncement(); lastHintAnnouncement = '';
      const previous = selected;
      generation++; hintRevision++; focusPending = true; explicitNew = id === null; selected = id; current = null; showFailure(''); closeOptions();
      // 一覧の中から選んだときは、消える項目の代わりに題のボタンへフォーカスを残す。
      threadMenu.close(aside.contains(document.activeElement)); paneMenu.close(false); actionsMenu.close(false); renderWorkPanes();
      contentKeys.delete(messages);
      if (id === null) renderNew(); else messages.replaceChildren(el('p', '', '読み込んでいます…')); messageNodes.clear(); currentId = null;
      compose.hidden = true; pausedBar.hidden = true; actionsButton.hidden = true; band.hidden = true;
      requestRefresh();
      // 新規は読み取りを待つ必要がない。
      if (id === null && result?.ok) { renderComposer(); focusPending = false; input.focus({ preventScroll: true }); }
      if (previous !== undefined && previous !== id) onThreadChange();
    }
    async function post() {
      const id = selected ?? null, text = input.value, token = generation;
      if ((!text.trim() && !draftImages(id).length) || imageLoading.get(id) || sending.has(id) || M.blocked(current) || !visible) return;
      drafts.set(id, text); sending.add(id); failures.delete(id); renderComposer(); closeOptions();
      const attachmentIds = draftImages(id).map(image => image.id);
      const response = await invoke('resident-room:post', { ...(id ? { threadId: id } : {}), text, ...(attachmentIds.length ? { attachmentIds } : {}) });
      sending.delete(id);
      if (removed.has(response.ok ? response.thread : id)) { requestRefresh(); return; }
      if (response.ok) {
        if (id === null) { clearCard(); automaticDraft = ''; }
        if (drafts.get(id) === text) drafts.delete(id);
        imageDrafts.delete(id); imageErrors.delete(id);
        // 自分の発言だけ既読に足す。先行する他者の新着は残す。
        if (!read) read = {};
        // 既読件数を増やしても、返事より前に残った最初の未読の位置は動かさない。
        const firstUnread = (read[response.thread] || 0) + 1;
        if (response.seq > firstUnread && !firstUnreadBeforePost.has(response.thread)) firstUnreadBeforePost.set(response.thread, firstUnread);
        read[response.thread] = Math.min(response.seq, (read[response.thread] || 0) + 1); persist(); announce('送信しました');
        // 同じ本文を初回表示扱いにすると、残っている未読まで末尾へ送って既読にしてしまう。
        if (visible && generation === token && selected === id) {
          selected = response.thread;
          // 未読が残っていなければ、送った返事が見える末尾へ移す。
          if (!firstUnreadBeforePost.has(response.thread)) followBottom = true;
        }
      } else if (!text.trim() && attachmentIds.length && response.message?.startsWith('画像だけでは')) {
        failures.delete(id); imageErrors.set(id, response.message); if (selected === id) input.focus();
      } else { failures.set(id, response.message || '送信できませんでした。文章と画像は残っています。もう一度送信してください。'); if (!text.trim()) input.focus(); }
      if (visible && generation === token) renderComposer();
      requestRefresh();
    }
    // 読み直しを待たず、成功した一時停止・再開の確定した状態へ、保持している一覧の行と本文を合わせる。
    function applyPause(id, stopped, snapshot) {
      threads = threads.map(thread => thread.id !== id ? thread : snapshot?.summary || { ...thread, stopped }).sort(M.compareThreadRows);
      syncSidebar(); renderList();
      if (selected === null && result?.ok) renderNew();
      if (current?.id !== id) return;
      const saved = new Map((snapshot?.thread.messages || []).map(message => [message.seq, message]));
      // 応答を開けるかは会話ログから分かる値で、操作の応答には無い。同じ配達項目・同じ観測票の分だけ、画面の値を引き継ぐ。
      // まとめて届いた発言は宛先と nonce が同じになるため、配達項目の key（スレッド内で一意）で見分ける。
      const responseKey = d => JSON.stringify([d.key, d.noReply.nonce]);
      const opened = new Map((current.deliveries || []).filter(d => d.noReply).map(d => [responseKey(d), d]));
      const deliveries = snapshot?.thread.deliveries?.map(d => {
        const held = d.noReply && opened.get(responseKey(d));
        return held ? { ...d, canReadResponse: d.noReply.state === 'missing' ? held.canReadResponse : false, noReply: { ...d.noReply, hasText: held.noReply.hasText } } : d;
      });
      // 添付と作業ペインは画面の値を残す。画面にまだ無い発言は、続く読み直しで足す。
      current = { ...current, ...snapshot?.thread, stopped, ...(deliveries ? { deliveries } : {}),
        messages: current.messages.map(held => saved.has(held.seq) ? { ...saved.get(held.seq), attachments: held.attachments, workPane: held.workPane } : held) };
      for (const message of current.messages) {
        if (!message.workPane) renderMessageState(messageNodes.get(message.seq), message, current, !visible);
      }
    }
    async function changePause(pause) {
      const id = selected;
      if (!id || current?.id !== id || !!current.stopped === pause || operating.has(id)) return;
      // 応答が届く前に画面が切り替わっても分かるように、表示中の配達待ちは押した時点で控える。
      const shown = pause ? [...messageNodes].flatMap(([seq, entry]) => [...entry.waits?.keys() || []].map(to => [seq, to])) : [];
      operating.add(id); actionFailures.delete(id); renderComposer();
      const response = await invoke(pause ? 'resident-room:pause' : 'resident-room:resume', id);
      operating.delete(id);
      if (removed.has(id)) return;
      // 一時停止で断られた送信の失敗は、再開したら残さない。
      if (!response.ok) actionFailures.set(id, response.message); else if (!pause) failures.delete(id);
      // 成功より前に始まった一覧・本文の応答は、古い状態のため使わない。
      if (response.ok) {
        // 配達の処理中に一時停止した分は、再開後も結果が決まるまで配達待ちとして示す。
        for (const [seq, to] of shown) {
          if (!response.snapshot?.thread.deliveries?.some(d => d.kind === 'message' && d.seq === seq && d.to === to && d.state === 'sending')) continue;
          if (!unsettledWaits.has(id)) unsettledWaits.set(id, new Set());
          unsettledWaits.get(id).add(JSON.stringify([seq, to]));
        }
        pauseRevision++; applyPause(id, pause, response.snapshot);
      }
      // しまっている間に済んだ操作も、開き直した直後の入力欄へ反映する。
      if (selected === id && current?.id === id) renderComposer();
      if (response.ok) announce(pause ? 'スレッドを一時停止しました' : 'スレッドを再開しました');
      requestRefresh();
    }
    // 削除したスレッドに属する、画面側の控えをすべて忘れる。
    function forgetThread(id) {
      removed.add(id);
      threads = threads.filter(thread => thread.id !== id);
      for (const state of [drafts, failures, actionFailures, replyFailures, responseFailures, imageDrafts, imageErrors, firstUnreadBeforePost, unsettledWaits]) state.delete(id);
      if (read) { delete read[id]; persist(); }
      syncSidebar();
    }
    async function deleteThread() {
      // 確認中に表示が切り替わっても、確認を開いたときのスレッドだけを消す。
      const id = selected, token = generation;
      if (!id || current?.id !== id || operating.has(id)) return;
      actionsMenu.close(true);
      const answer = await confirmDelete();
      if (!answer) { if (visible && token === generation) actionsButton.focus(); return; }
      const order = threads.map(thread => thread.id);
      operating.add(id); deleting.add(id); actionFailures.delete(id);
      const response = await invoke('resident-room:delete', id);
      operating.delete(id); deleting.delete(id);
      if (response.ok) {
        forgetThread(id);
        if (selected === id) {
          // 一覧の次のスレッド、無ければ前のスレッドへ移る。
          const at = order.indexOf(id);
          const next = [...order.slice(at + 1), ...order.slice(0, at).reverse()].find(other => threads.some(thread => thread.id === other)) ?? null;
          // しまっている間に消えた場合も、本文と入力欄の内容を残さない。
          input.value = ''; setText(title, NEW);
          for (const node of [band, draftGallery]) { node.replaceChildren(); contentKeys.delete(node); }
          select(visible ? next : undefined);
        }
        // 新しい相談の「続きを開く」にも、消したスレッドを残さない。
        else if (selected === null && result?.ok) renderNew();
        // 切り替えより後に行を消し、一覧の行にあったフォーカスは切り替え側で題へ戻す。
        renderList();
        announce('スレッドを削除しました');
      } else {
        actionFailures.set(id, response.message || 'スレッドを削除できませんでした。');
        if (visible && selected === id) { renderComposer(); actionsButton.focus(); }
        else announce(actionFailures.get(id));
      }
      requestRefresh();
    }
    function closeOptions() { suggestionList.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); options = []; }
    function highlightOption(keyboard = false) {
      Array.from(suggestionList.children).forEach((node, index) => node.setAttribute('aria-selected', index === optionIndex ? 'true' : 'false'));
      if (optionIndex >= 0) input.setAttribute('aria-activedescendant', `resident-room-option-${optionIndex}`);
      else input.removeAttribute('aria-activedescendant');
      if (keyboard && optionIndex >= 0) suggestionList.children[optionIndex]?.scrollIntoView({ block: 'nearest' });
    }
    function insertOption(index) {
      if (!query || !options[index] || options[index].stopped) return;
      const value = '@' + options[index].name + ' ';
      input.value = input.value.slice(0, query.start) + value + input.value.slice(query.end);
      input.setSelectionRange(query.start + value.length, query.start + value.length);
      drafts.set(selected, input.value);
      if (selected === null) automaticDraft = '';
      renderCardContext(); closeOptions(); updateHint(); input.focus({ preventScroll: true });
    }
    function updateOptions() {
      if (composing || escaped || input.readOnly) return;
      query = M.mentionQuery(input.value, input.selectionStart);
      const wasOpen = !suggestionList.hidden;
      const activeId = options[optionIndex]?.id;
      options = query ? M.candidates(agents, query.query) : [];
      if (!options.length) { closeOptions(); if (wasOpen) announce('候補はありません'); return; }
      optionIndex = options.findIndex(agent => agent.id === activeId && !agent.stopped);
      if (optionIndex < 0) optionIndex = M.nextCandidate(options, -1, 1);
      suggestionList.replaceChildren(...options.map((agent, index) => {
        const node = el('div', '', agent.name + stoppedLabel(agent)); node.id = `resident-room-option-${index}`;
        node.setAttribute('role', 'option'); node.setAttribute('aria-disabled', agent.stopped ? 'true' : 'false');
        node.addEventListener('mousedown', event => event.preventDefault()); node.addEventListener('click', () => insertOption(index));
        node.addEventListener('mouseenter', () => { if (!agent.stopped) { optionIndex = index; highlightOption(); } }); return node;
      }));
      suggestionList.hidden = false; input.setAttribute('aria-expanded', 'true'); highlightOption();
      if (!wasOpen) announce(`候補 ${options.length} 件。上下キーで選び、Enter で入れます`);
    }
    input.addEventListener('input', () => {
      if (selected === null) automaticDraft = '';
      drafts.set(selected, input.value); renderCardContext(); escaped = false; updateHint(); updateOptions();
      resizeInput();
    });
    input.addEventListener('click', () => { escaped = false; updateOptions(); });
    input.addEventListener('compositionstart', () => { composing = true; hintRevision++; cancelHintAnnouncement(); });
    input.addEventListener('compositionend', () => { composing = false; updateHint(); updateOptions(); });
    input.addEventListener('keydown', event => {
      if (composing || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.stopPropagation(); post(); return; }
      if (suggestionList.hidden) return;
      if (['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) {
        event.preventDefault(); event.stopPropagation();
        if (event.key === 'Escape') { escaped = true; closeOptions(); }
        else if (event.key === 'Enter' || event.key === 'Tab') insertOption(optionIndex);
        else { optionIndex = M.nextCandidate(options, optionIndex, event.key === 'ArrowDown' ? 1 : -1); highlightOption(true); }
      }
    });
    input.addEventListener('compositionend', () => {
      if (pendingCard) later(() => {
        if (!pendingCard || composing) return;
        drafts.set(selected, input.value);
        const agent = pendingCard; pendingCard = null; openAgent(agent);
      }, 0);
    });
    ipc.send?.('resident-room:visible', null);
    ipc.on('resident-room:changed', requestRefresh);
    ipc.on('resident-room:reply-announcement', text => announce(text));
    // 状態通知では本文を取り直さず、表示中の作業記録だけを更新する。
    ipc.on('resident-room:work-panes-changed', changes => {
      for (const change of changes || []) workStates.set(change.key, change.state);
      for (const message of current?.messages || []) {
        if (!message.workPane || !workStates.has(message.workPane.key)) continue;
        message.workPane.state = workStates.get(message.workPane.key);
        const entry = messageNodes.get(message.seq);
        if (entry) renderWorkPane(entry, message.workPane);
      }
      renderWorkPanes();
    });
    requestRefresh();
    return {
      openAgent,
      element: section, row, refresh: requestRefresh, restorePosition,
      setWide({ wide, disabled }) {
        const label = wide ? '元の表示に戻す' : '会話を広く表示';
        wideButton.disabled = disabled;
        if (wideButton.getAttribute('aria-label') === label) return;
        wideButton.title = label; wideButton.setAttribute('aria-label', label);
        wideButton.replaceChildren(icon(wide ? 'minimize' : 'maximize'));
      },
      setShownWorkPane(key) {
        if (shownWorkKey === key) return;
        shownWorkKey = key;
        for (const [id, node] of paneNodes) node.setAttribute('aria-current', id === key ? 'true' : 'false');
      },
      syncSidebar({ body, summary, definitions, availability, states }) {
        agentStates = states;
        sidebarBody = body; sidebarSummary = summary; supported = availability.supported === true;
        const recipientKey = () => JSON.stringify(agents.map(({ id, name, stopped, stopUnconfirmed }) => [id, name, stopped, stopUnconfirmed]));
        const previousAgents = recipientKey();
        agents = definitions.map(a => {
          const state = states.get(a.id);
          // stopped は発言を届けないかの判定、stopUnconfirmed は表示の出し分け（停止を求めたが、確かめられていない）。
          return { ...a, stopped: state?.status === 'stopped' || state?.stopped === true, stopUnconfirmed: state?.stopped === true && state.status !== 'stopped' };
        });
        syncSidebar();
        renderCardContext();
        renderRecipients();
        if (previousAgents !== recipientKey()) requestRefresh();
        if (!suggestionList.hidden) updateOptions();
      },
      openMessage({ threadId, seq }) { select(threadId); targetSeq = seq; },
      setVisible(value) {
        if (visible === value) return;
        if (!value) { threadMenu.close(false); paneMenu.close(false); actionsMenu.close(false); notice.hidden = true; rememberPosition(); ipc.send?.('resident-room:visible', null); }
        hintRevision++; cancelHintAnnouncement();
        if (!value && waitTimer !== null) { cancelLater(waitTimer); waitTimer = null; }
        visible = value; focusPending = value; generation++; syncSidebar(); closeOptions();
        if (timer) cancel(timer); timer = null;
        if (value) {
          showGuide();
          reopenPending = true; restorePosition(); timer = every(requestRefresh, 5000); requestRefresh(); }
      },
      focus() { fallbackTarget().focus({ preventScroll: true }); },
      focusRow() { if (row.hidden) return false; rowButton.focus(); return true; },
    };
  }
  return { create, createRefreshQueue };
});
