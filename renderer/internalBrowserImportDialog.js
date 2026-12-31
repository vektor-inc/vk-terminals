// Chrome のログイン状態を取り込む画面（issue #848）。選ぶ・確認・結果を 1 つのモーダルで切り替える。
// Cookie の値と鍵はこの画面へ届かない。受け取るのはサイト名と結果の符号だけ。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKInternalBrowserImport = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {

const CAUTIONS = {
  sso: ['共通ログイン', 'ほかのサイトにもログインできる状態になります'],
  mail: ['メール', 'メールを読んだり送ったりできる状態になります'],
  bank: ['銀行・決済', 'お金に関わる操作ができる状態になります'],
};
const RETRY = 'もう一度お試しください。';
const RESTART = 'アプリを再起動してから、もう一度お試しください。';
const KEY_RETRY = '取り込むには「もう一度取り込む」を押し、macOS の確認で「許可」を選んでください。';
// 中止した理由と、次にすること。
const MESSAGES = {
  'chrome-not-found': `Chrome のデータが見つかりません。Chrome をインストールして一度起動してから、${RETRY}`,
  'no-profiles': `Chrome のプロファイルが見つかりません。Chrome を一度起動してから、${RETRY}`,
  'profile-not-found': '選んだプロファイルが見つかりません。プロファイルを選び直してください。',
  unreadable: `Chrome の保存ファイルを読めませんでした。Chrome を終了してから、${RETRY}`,
  unsupported: 'Chrome の保存形式にこのアプリが対応していないため、読み込めません。アプリを最新版に更新してください。',
  'key-denied': `キーチェーンの使用が許可されなかったため、取り込みを中止しました。${KEY_RETRY}`,
  'key-timeout': `macOS の確認に応答がなかったため、取り込みを中止しました。${KEY_RETRY}`,
  'key-missing': 'キーチェーンに Chrome の鍵が見つからないため、取り込みを中止しました。Chrome を一度起動してから、「もう一度取り込む」を押してください。',
  'key-failed': 'キーチェーンから Chrome の鍵を読めなかったため、取り込みを中止しました。キーチェーンのロックを解除してから、「もう一度取り込む」を押してください。',
  'in-use': `別に起動しているアプリが、アプリ内ブラウザの保存データを使っています。そちらを終了してから、${RETRY}`,
  clearing: `ログイン情報の消去がまだ終わっていません。消去が終わってから、${RETRY}`,
  busy: `ほかの取り込みが進んでいます。終わってから、${RETRY}`,
  'sites-changed': 'Chrome のサイトの一覧が変わりました。サイトを選び直してください。',
  cancelled: `取り込みを中止しました。${RETRY}`,
  restart: RESTART,
  storage: RESTART,
  'encryption-unavailable': `Cookie の暗号化を使えないため、取り込みを中止しました。${RESTART}`,
};
// 同じ画面で押し直しても直らない理由（アプリの更新や再起動が要る）。
const NO_RETRY = new Set(['unsupported', 'restart', 'storage', 'encryption-unavailable']);
// macOS の確認の操作が原因の理由。理由の文面に、次に押すボタンを書いている。
const KEY_REASONS = new Set(['key-denied', 'key-timeout']);
const STATUSES = {
  imported: '取り込みました',
  failed: '取り込めませんでした。アプリ内の Cookie は変えていません',
  'no-cookies': '取り込める Cookie がありませんでした。アプリ内の Cookie は変えていません',
  'restore-failed': '取り込めませんでした。アプリ内の Cookie を元に戻せなかった可能性があります。このサイトではログインし直してください',
  // 保存できていなくても再起動の前はログインできて見えるため、再起動してから確かめてもらう。
  'save-unconfirmed': '取り込んだ Cookie の保存を確認できませんでした。アプリを再起動してから開いて、ログイン状態を確かめ、ログインできていなければ、この画面を開き直して取り込んでください',
  'restore-unconfirmed': '取り込めませんでした。元の Cookie の状態が保存されたか確認できませんでした。アプリを再起動してから開いて、ログイン状態を確かめ、ログインできていなければ、この画面を開き直して取り込むか、ログインし直してください',
};
// 再起動が要るときは、再起動より先にできる行動を書かない。
const STATUSES_AFTER_RESTART = {
  'restore-failed': '取り込めませんでした。アプリ内の Cookie を元に戻せなかった可能性があります。このサイトでは、アプリを再起動してからログインし直してください',
};
// 保存を確認できなかった結果。再起動の前に開くとログインできて見えるため、「開く」を押せなくする。
const UNCONFIRMED = ['save-unconfirmed', 'restore-unconfirmed'];
const FALLBACK = 'うまく処理できませんでした。もう一度お試しください。直らない場合は、アプリを再起動してください。';
const messageFor = reason => MESSAGES[reason] || FALLBACK;

/**
 * 画面を開く関数を作る。
 *
 * @param {object} deps
 * @param {Document} deps.document
 * @param {object} deps.focusTraps focusTrap.js のスタック
 * @param {object} deps.escapeLayers escapeLayer.js のスタック
 * @param {Function} deps.invoke main の呼び出し
 * @param {Function} deps.openUrl アプリ内ブラウザで URL を開き、{ result } を返す
 * @param {number} deps.maxTabs タブの数の上限を返す関数
 * @param {Function} deps.canRestoreFocus 閉じた後に元の要素へフォーカスを戻せるか
 * @returns {Function} 画面を開く。開いている間の呼び出しは無視する
 */
function createImportDialog({ document, focusTraps, escapeLayers, invoke, openUrl, maxTabs, canRestoreFocus }) {
  let open = false;

  return function openImportDialog(restoreFocusElement = document.activeElement) {
    if (open) return;
    open = true;

    const element = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    };
    const button = (className, text, onClick) => {
      const node = element('button', className, text);
      node.type = 'button';
      node.addEventListener('click', onClick);
      return node;
    };
    const notice = (label, texts, className = '') => {
      const box = element('div', `chrome-import-notice ${className}`.trim());
      const body = element('div', 'chrome-import-notice-body');
      body.append(...texts.map(text => element('p', '', text)));
      box.append(element('strong', 'chrome-import-notice-label', label), body);
      return box;
    };

    const overlay = element('div', 'confirm-overlay');
    const modal = element('div', 'confirm-modal chrome-import-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'chrome-import-title');
    modal.tabIndex = -1;
    const header = element('div', 'chrome-import-header');
    const title = element('h2', 'chrome-import-title');
    title.id = 'chrome-import-title';
    const closeButton = button('chrome-import-close', '×', () => close());
    closeButton.setAttribute('aria-label', '閉じる');
    header.append(title, closeButton);
    const body = element('div', 'chrome-import-body');
    const footer = element('div', 'confirm-actions chrome-import-actions');
    // 画面の切り替えと状態の変化を読み上げる。中身だけを差し替え、要素は残す。
    const live = element('p', 'chrome-import-live');
    live.setAttribute('role', 'status');
    const announce = text => {
      if (live.textContent !== text) live.textContent = text;
    };
    modal.append(header, body, footer, live);
    overlay.append(modal);
    document.body.append(overlay);

    let running = false;
    let closed = false;
    let unregisterEscapeLayer = () => {};
    let releaseFocusTrap = () => {};
    const close = () => {
      // 取り込んでいる間は閉じない（結果を必ず見せる）。
      if (running || closed) return;
      closed = true;
      unregisterEscapeLayer();
      releaseFocusTrap();
      const active = document.activeElement;
      const shouldRestore = !active || active === document.body || overlay.contains(active);
      overlay.remove();
      open = false;
      if (shouldRestore && canRestoreFocus(restoreFocusElement)) restoreFocusElement.focus();
    };
    const render = (heading, content, actions, focus, message = '') => {
      announce(message);
      title.textContent = heading;
      body.replaceChildren(...content);
      body.scrollTop = 0;
      footer.replaceChildren(...actions);
      // 消した要素にあったフォーカスが外へ出ないようにする。
      if (releaseStarted) (focus || modal).focus();
    };
    // 非同期の読み込みの後は、利用者が別の要素へ移っていなければフォーカスを移す。
    const moveFocus = target => {
      const active = document.activeElement;
      if (!active || active === document.body || active === modal) target.focus();
    };
    let releaseStarted = false;

    // ─── 選ぶ ────────────────────────────────────────────────────────────
    const profileField = element('div', 'chrome-import-field');
    const profileLabel = element('label', 'chrome-import-heading', 'Chrome のプロファイル');
    const profileSelect = element('select', 'chrome-import-select');
    profileSelect.id = 'chrome-import-profile';
    profileLabel.htmlFor = profileSelect.id;
    profileField.append(profileLabel, profileSelect);
    const siteField = element('div', 'chrome-import-field');
    let profiles = [];
    let sites = [];
    let selected = new Set();
    let selectedOnly = false;
    // プロファイルを続けて切り替えたとき、古い応答を捨てる。
    let generation = 0;

    const nextButton = button('chrome-import-primary', '次へ', () => showConfirm());
    const cancelButton = button('confirm-cancel', 'キャンセル', close);

    const showSelect = focus => render('Chrome のログイン状態を取り込む', [profileField, siteField],
      [cancelButton, nextButton], focus || profileSelect);

    // 一覧を読めなかったとき、サイトが無いときの表示。
    const showListProblem = (reason, reload, retried) => {
      // 押したボタンは読み込み中の表示に置き換わるため、先にモーダル本体へフォーカスを移す。
      const retry = reason === 'unsupported' ? null : button('chrome-import-reload', 'もう一度読み込む', () => {
        modal.focus();
        reload(true);
      });
      siteField.replaceChildren(notice('読み込めません', [messageFor(reason)], 'is-warning'), ...(retry ? [retry] : []));
      nextButton.disabled = true;
      announce(`読み込めません。${messageFor(reason)}`);
      if (retried) moveFocus(retry || cancelButton);
    };
    const showLoading = text => {
      siteField.replaceChildren(element('p', 'chrome-import-loading', text));
      announce(text);
    };

    const buildSiteList = maxSites => {
      const heading = element('h3', 'chrome-import-heading', '取り込むサイト');
      const caution = notice('注意', [
        '銀行・メール・共通ログインのサイトは、アプリ内で使うものだけ選んでください。印は代表的なサイトにだけ付きます。',
        '取り込んだログイン状態は、ペインで動く AI エージェントが使える可能性があります。AI に使われて困るサイトは選ばないでください。',
      ], 'is-warning');
      const search = element('input', 'chrome-import-search');
      search.type = 'search';
      search.placeholder = 'サイト名で絞り込む';
      search.setAttribute('aria-label', 'サイト名で絞り込む');
      const status = element('div', 'chrome-import-status');
      const count = element('p', 'chrome-import-count');
      count.setAttribute('aria-live', 'polite');
      const links = element('div', 'chrome-import-links');
      const onlyButton = button('chrome-import-link', '', () => { selectedOnly = !selectedOnly; filter(); });
      const clearButton = button('chrome-import-link', '選択を解除', () => {
        selected.clear();
        selectedOnly = false;
        for (const row of rows) row.checkbox.checked = false;
        filter();
        search.focus();
      });
      links.append(onlyButton, clearButton);
      status.append(count, links);
      const limitText = `1 回に選べるのは ${maxSites} サイトまでです。ほかのサイトは、取り込んだ後にもう一度この画面を開いて、分けて取り込んでください。`;
      const limitNote = element('p', 'chrome-import-max', limitText);
      limitNote.hidden = true;
      const list = element('div', 'chrome-import-list');
      const rows = [];
      const groups = [['アプリ内ブラウザで開いているサイト', true], ['そのほかのサイト（名前順）', false]]
        .map(([label, isOpen]) => {
          const items = sites.filter(item => item.open === isOpen);
          const group = element('div', 'chrome-import-group');
          group.setAttribute('role', 'group');
          group.setAttribute('aria-label', label);
          group.append(element('p', 'chrome-import-group-label', label));
          for (const item of items) {
            const row = element('label', 'chrome-import-site');
            const checkbox = element('input');
            checkbox.type = 'checkbox';
            checkbox.value = item.site;
            checkbox.checked = selected.has(item.site);
            checkbox.addEventListener('change', () => {
              if (checkbox.checked) selected.add(item.site);
              else selected.delete(item.site);
              update();
            });
            const text = element('span', 'chrome-import-site-text');
            text.append(element('span', 'chrome-import-site-name', item.site));
            if (item.inApp) text.append(element('span', 'chrome-import-sub', 'アプリ内に Cookie あり'));
            if (item.caution) text.append(element('span', 'chrome-import-caution', `注意: ${CAUTIONS[item.caution][0]}`));
            row.append(checkbox, text);
            group.append(row);
            rows.push({ node: row, checkbox, site: item.site, group });
          }
          list.append(group);
          return group;
        });
      const empty = element('p', 'chrome-import-empty', '一致するサイトがありません。');
      list.append(empty);

      const update = () => {
        const per = Number.isFinite(maxSites) ? `・1 回に ${maxSites} まで` : '';
        count.textContent = `${selected.size} サイトを選択中（全 ${sites.length} サイト${per}）`;
        onlyButton.textContent = selectedOnly ? 'すべて表示' : '選択中だけ表示';
        onlyButton.disabled = !selectedOnly && selected.size === 0;
        clearButton.disabled = selected.size === 0;
        nextButton.textContent = selected.size ? `次へ（${selected.size} サイト）` : '次へ';
        nextButton.disabled = selected.size === 0;
        // 上限に達したら、選んでいないサイトは選べないようにする。
        const full = selected.size >= maxSites;
        for (const row of rows) row.checkbox.disabled = full && !row.checkbox.checked;
        // 分けて取り込む案内は、上限を超える数のサイトがある場合だけ出す。
        const split = full && sites.length > maxSites;
        if (split !== !limitNote.hidden) announce(split ? limitText : '');
        limitNote.hidden = !split;
      };
      const filter = () => {
        const query = search.value.trim().toLowerCase();
        for (const row of rows) {
          row.node.hidden = !row.site.includes(query) || (selectedOnly && !selected.has(row.site));
        }
        for (const group of groups) group.hidden = !rows.some(row => row.group === group && !row.node.hidden);
        empty.hidden = rows.some(row => !row.node.hidden);
        update();
        if (!empty.hidden) announce(empty.textContent);
        else if (live.textContent === empty.textContent) announce('');
      };
      search.addEventListener('input', filter);
      siteField.replaceChildren(heading, caution, search, status, list, limitNote);
      announce('サイトの一覧を読み込みました。');
      filter();
      return search;
    };

    const loadSites = async retried => {
      const current = ++generation;
      selected = new Set();
      selectedOnly = false;
      sites = [];
      showLoading('サイトの一覧を読み込んでいます…');
      nextButton.textContent = '次へ';
      nextButton.disabled = true;
      let result;
      try { result = await invoke('internal-browser:chrome-sites', profileSelect.value); }
      catch (_) { result = null; }
      if (closed || current !== generation) return;
      if (!result?.ok) {
        // プロファイルが無い場合は、同じプロファイルを読み直さず、一覧から読み直す。
        return showListProblem(result?.reason, result?.reason === 'profile-not-found' ? loadProfiles : loadSites, retried);
      }
      sites = result.sites;
      if (!sites.length) {
        const text = 'このプロファイルには、取り込めるサイトがありません。別のプロファイルを選んでください。';
        siteField.replaceChildren(element('p', 'chrome-import-empty', text));
        announce(text);
        if (retried) moveFocus(profileSelect);
        return;
      }
      const search = buildSiteList(result.maxSites ?? Infinity);
      if (retried) moveFocus(search);
    };
    profileSelect.addEventListener('change', () => loadSites());

    const loadProfiles = async retried => {
      showLoading('プロファイルを読み込んでいます…');
      profileField.hidden = true;
      nextButton.disabled = true;
      let result;
      try { result = await invoke('internal-browser:chrome-profiles'); }
      catch (_) { result = null; }
      if (closed) return;
      if (!result?.ok) return showListProblem(result?.reason, loadProfiles, retried);
      profiles = result.profiles;
      profileSelect.replaceChildren(...profiles.map(({ id, name }) => {
        const option = element('option', '', name);
        option.value = id;
        return option;
      }));
      profileField.hidden = false;
      // 読み直しのボタンが消えるときは、フォーカスをプロファイルの欄へ移す。
      if (!modal.contains(document.activeElement) || document.activeElement === modal) profileSelect.focus();
      await loadSites(retried);
    };

    // ─── 確認 ────────────────────────────────────────────────────────────
    const siteRows = items => {
      const list = element('ul', 'chrome-import-rows');
      list.append(...items);
      return list;
    };
    const showConfirm = problem => {
      const profile = profiles.find(item => item.id === profileSelect.value);
      const chosen = sites.filter(item => selected.has(item.site)).sort((a, b) => (a.site < b.site ? -1 : 1));
      // 表示は OS 標準の確認と同じく、注意の印が付くサイトを先頭にする（取り込む順は名前順のまま）。
      const listed = [...chosen].sort((a, b) => Boolean(b.caution) - Boolean(a.caution));
      const list = siteRows(listed.map(item => {
        const row = element('li', 'chrome-import-row');
        const text = element('div', 'chrome-import-site-text');
        text.append(element('span', 'chrome-import-site-name', item.site));
        if (item.caution) {
          text.append(element('span', 'chrome-import-caution', `注意: ${CAUTIONS[item.caution].join('。')}`));
        }
        if (item.inApp) text.append(element('span', 'chrome-import-sub', 'アプリ内の今のログイン状態は置き換わります'));
        row.append(text);
        return row;
      }));
      // サイトが多くても下の手順が見えるよう、一覧だけをスクロールする。キーボードでも送れるようにする。
      list.classList.add('chrome-import-confirm-list');
      list.tabIndex = 0;
      list.setAttribute('aria-label', '取り込むサイトの一覧');
      const target = element('div', 'chrome-import-field');
      target.append(element('h3', 'chrome-import-heading', `${profile.name} から取り込む ${chosen.length} サイト`), list);
      let guide = null;
      if (problem) guide = notice('中止しました', [messageFor(problem)], 'is-warning');
      // 一覧が古くなった理由では、取り込み直さずに読み直す。
      const reload = { 'sites-changed': loadSites, 'profile-not-found': loadProfiles }[problem];
      const reselect = () => {
        showSelect(modal);
        reload(true);
      };
      const runLabel = problem ? 'もう一度取り込む' : '取り込む';
      const steps = element('ol', 'chrome-import-steps');
      steps.append(element('li', '', 'Mac のログインパスワードを入力します'),
        element('li', '', '「常に許可」ではなく「許可」を押します'));
      const keychain = element('div', 'chrome-import-field');
      keychain.append(element('h3', 'chrome-import-heading', 'このあと macOS の確認が出ます'),
        element('p', '', `「${runLabel}」を押すと内容をもう一度確認し、そのあと macOS の確認が出ます。`),
        element('p', '', 'Chrome の Cookie を読むため、macOS がキーチェーンの「Chrome Safe Storage」を使ってよいか確認します。'),
        steps,
        element('p', 'chrome-import-sub', '入力したパスワードは macOS が受け取り、VK Terminals には渡りません。'));

      const backButton = button('confirm-cancel', '戻る', () => (reload ? reselect() : showSelect(nextButton)));
      const runButton = button('chrome-import-primary', runLabel, async () => {
        running = true;
        backButton.disabled = runButton.disabled = closeButton.disabled = true;
        runButton.textContent = '取り込んでいます…';
        announce('取り込んでいます…');
        // 無効にしたボタンからフォーカスが外れないよう、モーダル本体へ移す。
        modal.focus();
        let result;
        try {
          result = await invoke('internal-browser:chrome-import',
            { profileId: profile.id, sites: chosen.map(item => item.site) });
        } catch (_) { result = null; }
        running = false;
        closeButton.disabled = false;
        if (result?.ok) return showResult(result);
        // main の確認で取りやめたときは、何も知らせずに確認の画面へ戻る。
        showConfirm(result?.reason === 'declined' ? '' : (result?.reason || 'failed'));
      });
      let primary = runButton;
      if (reload) {
        primary = button('chrome-import-primary',
          problem === 'sites-changed' ? 'サイトを選び直す' : 'プロファイルを選び直す', reselect);
      } else if (NO_RETRY.has(problem)) primary = null;
      // 理由の知らせは中止したときだけ出し、手順より先に読めるようにする。
      // 鍵の確認が原因の場合は、理由の文面に次の操作があるため、手順の区画を重ねない。
      const content = [guide, target, primary === runButton && !KEY_REASONS.has(problem) ? keychain : null].filter(Boolean);
      const heading = '取り込む内容の確認';
      render(heading, content, [backButton, primary].filter(Boolean), backButton,
        problem ? `中止しました。${messageFor(problem)}` : heading);
    };

    // ─── 結果 ────────────────────────────────────────────────────────────
    const showResult = ({ results, interrupted, restart }) => {
      const countOf = (...statuses) => results.filter(item => statuses.includes(item.status)).length;
      const imported = countOf('imported');
      const unsaved = countOf(...UNCONFIRMED);
      const rest = results.length - imported - unsaved;
      // Cookie が無いだけのサイトは、取り込み直しても変わらないため、案内の対象にしない。
      // 保存を確認できないサイトは、行に再起動してからの行動を書いているため、含めない。
      const failed = countOf('failed', 'restore-failed');
      // 保存を確認できないサイトが混ざる結果では、そのサイトを除いた案内だと分かるようにする。
      const retryText = (unsaved ? '保存を確認できなかったサイトを除き、' : '') + (restart
        ? '取り込めなかったサイトは、アプリを再起動してから、この画面を開いて取り込むか、アプリ内でログインしてください。'
        : '取り込めなかったサイトは、この画面を開き直して取り込むか、アプリ内でログインしてください。');
      // 取り込んだサイトか Cookie が無いサイトがあれば出す。どちらも無く、保存を確認できないサイトがある
      // 結果では、行の案内と再試行の案内で足りる。
      const showOpenedHint = imported || countOf('no-cookies') || !unsaved;
      const openedHint = (restart ? 'アプリを再起動して開いても' : '開いても')
        + 'ログイン済みにならないサイトは、アプリ内でログインしてください。';
      const summary = [
        imported ? `${imported} サイトを取り込みました。` : '',
        unsaved ? `${unsaved} サイトは保存を確認できませんでした。` : '',
        rest ? `${rest} サイトは取り込めませんでした。` : '',
      ].join('');
      const limit = element('p', 'chrome-import-limit');
      limit.setAttribute('role', 'alert');
      limit.hidden = true;
      const list = siteRows(results.map(item => {
        const row = element('li', 'chrome-import-row');
        const text = element('div', 'chrome-import-site-text');
        const statusText = (restart && STATUSES_AFTER_RESTART[item.status]) || STATUSES[item.status];
        text.append(element('span', 'chrome-import-site-name', item.site),
          element('span', item.status === 'imported' ? 'chrome-import-sub' : 'chrome-import-failed', statusText));
        const openButton = button('confirm-cancel', '開く', async () => {
          let opened;
          try { opened = await openUrl(item.url); }
          catch (_) { opened = null; }
          if (opened && opened.result !== 'limit') return close();
          limit.textContent = opened
            ? `タブは ${maxTabs()} 個まで開けます。この画面を閉じて使わないタブを閉じてから、アプリ内ブラウザで ${item.site} を開いてください。`
            : `開けませんでした。この画面を閉じて、アプリ内ブラウザで ${item.site} を開いてください。`;
          limit.hidden = false;
          limit.scrollIntoView?.({ block: 'nearest' });
        });
        openButton.setAttribute('aria-label', `${item.site} を開く`);
        // 再起動するまでページを読み込めない場合と、保存を確認できない場合は、押せない状態で残す。
        openButton.disabled = Boolean(restart) || UNCONFIRMED.includes(item.status);
        row.append(text, openButton);
        return row;
      }));
      const interruptedText = interrupted ? '途中で問題が起きたため、残りのサイトは取り込んでいません。' : '';
      const summaryBlock = element('div', 'chrome-import-field');
      summaryBlock.append(element('h3', 'chrome-import-heading', summary), list, limit,
        ...(interrupted ? [element('p', 'chrome-import-sub', interruptedText)] : []),
        ...(failed ? [element('p', 'chrome-import-sub', retryText)] : []),
        ...(showOpenedHint ? [element('p', 'chrome-import-sub', openedHint)] : []));
      const logout = notice('補足', [
        'サイトのログアウトを使うと、Chrome もログアウトすることがあります。アプリ内だけログアウトするには、タブの行の「⋯」から「アプリ内ブラウザのログイン情報を消す」を選んでください。',
      ]);
      const done = button('confirm-cancel', '閉じる', close);
      const content = [summaryBlock, logout];
      const restartText = 'アプリ内ブラウザのページを開くには、アプリを再起動してください。';
      if (restart) content.unshift(notice('注意', [restartText], 'is-warning'));
      render('取り込みの結果', content, [done], done,
        `取り込みの結果。${summary}${interruptedText}${restart ? restartText : ''}`);
    };

    overlay.addEventListener('mousedown', event => {
      if (event.target !== overlay) return;
      event.preventDefault();
      close();
    });
    unregisterEscapeLayer = escapeLayers.register(close);
    showSelect();
    releaseFocusTrap = focusTraps.activate(modal, { initialFocus: cancelButton });
    releaseStarted = true;
    loadProfiles();
  };
}

return { createImportDialog };
});
