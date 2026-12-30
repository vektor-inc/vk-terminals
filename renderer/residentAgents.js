(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKResidentAgents = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  function create({ ipc, focusTraps, escapeLayers, createSingleOpenGuard, models, onClosed = () => {} }) {
    const guard = createSingleOpenGuard();
    return function openResidentAgents(id, { startNew = false, returnFocus = null, fallbackFocus = null } = {}) {
      return guard.protect(async ({ release, setFailureCleanup }) => {
        const state = await ipc.invoke('resident-agents:read');
        let agents = state.agents;
        const templates = state.templates || [];
        let draft = null;
        let baseline = '';
        let customModel = false;
        let baselineCustomModel = false;
        let busy = false;
        let confirming = false;
        const overlay = document.createElement('div');
        overlay.className = 'settings-overlay resident-overlay';
        overlay.innerHTML = '<div class="settings-modal resident-modal" role="dialog" aria-modal="true" aria-labelledby="resident-title" tabindex="-1"><header><h2 id="resident-title">常駐エージェント（β）の定義</h2><button type="button" class="resident-close settings-secondary-button">閉じる</button></header><div class="resident-layout"><nav aria-label="常駐エージェントの一覧"><button type="button" class="resident-add settings-secondary-button">追加</button><div class="resident-list"></div></nav><div class="resident-editor"></div></div><p class="settings-msg" role="status"></p></div>';
        document.body.append(overlay);
        const modal = overlay.firstElementChild;
        const list = modal.querySelector('.resident-list');
        const editor = modal.querySelector('.resident-editor');
        const status = modal.querySelector('[role="status"]');
        let unescape = () => {};
        let untrap = () => {};
        const cleanup = () => { unescape(); untrap(); overlay.remove(); release();
          // 画面を消した時点で、ほかの操作できる要素（画面の隅のお知らせなど）にフォーカスが残っていれば、どこへも移さない。
          const active = document.activeElement;
          const kept = !!active && active !== document.body && active.isConnected && !active.closest('[hidden], [inert]');
          onClosed();
          if (kept) return;
          // 戻し先を渡した入口では、閉じたあとに押したボタンへ戻す（囲い込みの解除と画面の削除のあと）。
          // 開いている間に作り直されるボタンは、閉じる時点のものを返す関数で渡す。
          // ボタンが画面に残っていない・フォーカスが入らないときは、入口が指定した行き先へ移す。
          const target = typeof returnFocus === 'function' ? returnFocus() : returnFocus;
          if (target?.isConnected && target.getClientRects().length > 0) target.focus();
          if (!target || document.activeElement !== target) fallbackFocus?.();
        };
        setFailureCleanup(cleanup);
        const dirty = () => draft && (JSON.stringify(draft) !== baseline || customModel !== baselineCustomModel);
        const message = (text, error = false) => { status.textContent = text; status.classList.toggle('ok', Boolean(text) && !error); status.classList.toggle('err', Boolean(text) && error); };
        // 確認も共通の重なり順・フォーカス管理を使い、Esc は最前面だけを閉じる。
        function confirm(title, body, choices, { configure = null, initialKey = choices[0][0], className = '' } = {}) {
          if (confirming) return Promise.resolve('cancel');
          const opener = document.activeElement;
          confirming = true;
          return new Promise(resolve => {
            const cover = document.createElement('div');
            cover.className = `confirm-overlay resident-confirm ${className}`.trim();
            cover.innerHTML = '<div class="confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="resident-confirm-title" aria-describedby="resident-confirm-body"><h2 class="confirm-title" id="resident-confirm-title"></h2><p class="confirm-message" id="resident-confirm-body"></p><div class="confirm-actions"></div></div>';
            cover.querySelector('h2').textContent = title;
            // 段落の余白を個別に指定し、名前も HTML として解釈せず表示する。
            const messageBody = cover.querySelector('p');
            if (Array.isArray(body)) {
              for (const paragraph of body) {
                const span = document.createElement('span');
                span.textContent = paragraph.text;
                if (paragraph.className) span.className = paragraph.className;
                messageBody.append(span);
              }
            } else messageBody.textContent = body;
            const buttons = choices.map(([key, label]) => {
              const button = document.createElement('button');
              button.type = 'button'; button.textContent = label;
              button.className = key === 'delete' || key === 'discard' ? 'confirm-close-pane' : 'confirm-cancel';
              button.onclick = () => close(key);
              cover.querySelector('.confirm-actions').append(button);
              return button;
            });
            if (configure) configure(messageBody, buttons, close);
            document.body.append(cover);
            const undoEscape = escapeLayers.register(() => close('cancel'));
            const undoTrap = focusTraps.activate(cover.firstElementChild, { initialFocus: buttons[choices.findIndex(([key]) => key === initialKey)] });
            function close(key) {
              undoEscape(); undoTrap(); cover.remove(); confirming = false;
              // 確認を閉じたら、背後の操作元へ戻してフォーカスの消失を防ぐ。
              if (opener?.isConnected && modal.contains(opener)) opener.focus();
              resolve(key);
            }
          });
        }
        function renderList() {
          // 一覧を作り直しても、操作していた定義のボタンへ戻す。
          const focusedId = list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
          list.replaceChildren();
          const rows = agents.slice();
          if (draft && !rows.some(a => a.id === draft.id)) rows.push(draft);
          if (!rows.length) {
            const empty = document.createElement('p');
            empty.className = 'resident-empty';
            empty.textContent = '常駐エージェントはまだありません。「追加」からテンプレートを選ぶか、ゼロから作成できます。';
            list.append(empty);
          }
          for (const agent of rows) {
            const current = draft?.id === agent.id;
            const value = current ? draft : agent;
            const button = document.createElement('button');
            button.type = 'button'; button.dataset.id = agent.id;
            button.className = 'settings-secondary-button';
            button.setAttribute('aria-current', String(current));
            button.textContent = `${value.name || '（名前未入力）'}${current && dirty() ? ' ・未保存' : ''}`;
            if (current && dirty()) button.setAttribute('aria-label', `${value.name || '名前未入力'}、未保存の変更あり`);
            const detail = document.createElement('small');
            detail.textContent = `${value.engine === 'codex' ? 'Codex' : 'Claude Code'}・${value.model || 'エンジンの既定'}`;
            button.append(detail);
            button.onclick = () => { if (!current) transition(() => {
              select(agent);
              // 保存中の一覧再描画で操作元が消えても、移動先へ確実に着地する。
              list.querySelector('[aria-current="true"]').focus();
            }); };
            list.append(button);
          }
          if (focusedId) Array.from(list.querySelectorAll('button')).find(button => button.dataset.id === focusedId)?.focus();
        }
        function clearErrors(root = editor) {
          root.querySelectorAll('.settings-error, .resident-warning').forEach(el => el.remove());
          root.querySelectorAll('[aria-invalid]').forEach(el => {
            el.removeAttribute('aria-invalid');
            if (el.dataset.help) el.setAttribute('aria-describedby', el.dataset.help);
            else el.removeAttribute('aria-describedby');
          });
        }
        function fieldError(input, text, warning = false) {
          const error = document.createElement('p');
          error.id = `${input.id}-error`;
          error.className = warning ? 'resident-warning' : 'settings-error';
          error.setAttribute('role', warning ? 'status' : 'alert');
          error.textContent = warning ? `⚠ 警告：${text}` : text;
          input.setAttribute('aria-invalid', 'true');
          input.setAttribute('aria-describedby', `${input.dataset.help || ''} ${error.id}`.trim());
          input.after(error);
        }
        let focusBeforeBusy;
        function setBusy(value) {
          if (value) focusBeforeBusy = document.activeElement;
          busy = value;
          modal.setAttribute('aria-busy', String(value));
          modal.querySelectorAll('input, select, textarea, button').forEach(input => { input.disabled = value; });
          if (!value) {
            modal.querySelector('.resident-add').disabled = Boolean(state.error);
            const target = focusBeforeBusy?.isConnected && modal.contains(focusBeforeBusy) ? focusBeforeBusy : list.querySelector('[aria-current="true"]') || modal.querySelector('.resident-add');
            target.focus();
          }
        }
        async function save() {
          if (!draft || busy || state.error) return false;
          clearErrors();
          const name = draft.name.trim();
          let invalid = null;
          const fail = (key, text) => { const input = editor.querySelector(`#${key}`); fieldError(input, text); invalid ||= input; };
          if (!name) fail('resident-name', '名前を入力してください。');
          else if (agents.some(a => a.id !== draft.id && a.name.trim().toLowerCase() === name.toLowerCase())) fail('resident-name', `『${name}』はすでに使われています。別の名前にしてください。`);
          if (customModel && !draft.model.trim()) fail('resident-model-custom', 'モデル名を入力するか、「エンジンの既定」を選んでください。');
          else if (draft.model && !models.isValidModelForEngine(draft.engine, draft.model)) fail(customModel ? 'resident-model-custom' : 'resident-model', 'モデル名の形式を確認してください。');
          draft.knowledge.forEach((k, index) => { if (!/^(\/|[A-Za-z]:[\\/])/.test(k.path)) fail(`knowledge-${index}-path`, 'ファイルまたはフォルダの絶対パスを入力してください。'); });
          if (invalid) { message('入力に不備があります。メッセージが出ている項目を直してください。', true); invalid.focus(); return false; }
          setBusy(true);
          try {
            const result = await ipc.invoke('resident-agents:save', draft);
            if (!result.ok) { message(result.error, true); if (result.field) fieldError(editor.querySelector('#resident-name'), result.error); return false; }
            draft = result.agent;
            const index = agents.findIndex(a => a.id === draft.id);
            if (index < 0) agents.push(structuredClone(draft)); else agents[index] = structuredClone(draft);
            baseline = JSON.stringify(draft);
            baselineCustomModel = customModel;
            renderList();
            result.missing.forEach((missing, i) => { if (missing) fieldError(editor.querySelector(`#knowledge-${i}-path`), 'この場所は現在見つかりません。保存はしましたが、起動時に読めない場合があります。', true); });
            message('保存しました。'); return true;
          } catch { message('保存できませんでした。もう一度お試しください。', true); return false; }
          finally { setBusy(false); }
        }
        async function transition(action, closing = false, skipDirty = false) {
          if (busy || confirming) return;
          if (dirty() && !skipDirty) {
            const suffix = closing ? '閉じる' : '移動';
            const choice = await confirm('未保存の変更があります', '変更を保存しますか？', [['cancel', 'キャンセル'], ['discard', `破棄して${suffix}`], ['save', `保存して${suffix}`]]);
            if (choice === 'cancel' || (choice === 'save' && !await save())) return;
          }
          action();
        }
        // 入力値を HTML に埋め込まず、関連ラベルと説明を各欄へ結び付ける。
        function field(parent, key, label, value, update, help = '', type = 'input') {
          const wrap = document.createElement('div'); wrap.className = 'resident-field';
          const caption = document.createElement('label'); caption.htmlFor = key; caption.textContent = label;
          const input = document.createElement(type); input.id = key;
          if (type === 'input') input.type = 'text';
          if (type === 'select') input.innerHTML = '<option value="claude">Claude Code（既定）</option><option value="codex">Codex</option>';
          input.value = value;
          input.oninput = () => { update(input.value); renderList(); };
          wrap.append(caption, input);
          if (help) { const p = document.createElement('p'); p.className = 'settings-help'; p.id = `${key}-help`; p.textContent = help; input.dataset.help = p.id; input.setAttribute('aria-describedby', p.id); wrap.append(p); }
          parent.append(wrap); return input;
        }
        function button(parent, text, action) { const el = document.createElement('button'); el.type = 'button'; el.className = 'settings-secondary-button'; el.textContent = text; el.onclick = action; parent.append(el); return el; }
        function group(parent, title) { const el = document.createElement('fieldset'); const legend = document.createElement('legend'); legend.textContent = title; el.append(legend); parent.append(el); return el; }
        function renderForm() {
          editor.replaceChildren();
          if (!draft) return;
          const basic = group(editor, '基本');
          field(basic, 'resident-name', '名前（必須）', draft.name, v => draft.name = v, '他の常駐エージェントと同じ名前は使えません。相談ルームでこの名前を使って呼び出します。').required = true;
          field(basic, 'resident-engine', 'エンジン', draft.engine, v => {
            draft.engine = v; draft.model = ''; customModel = false;
            clearErrors(modelSelect.parentElement); clearErrors(customInput.parentElement); refreshModel();
          }, '', 'select');
          const modelSelect = field(basic, 'resident-model', 'モデル', '', () => {}, '候補から選びます。モデル名を直接指定する場合は「その他」を選んでください。', 'select');
          const customInput = field(basic, 'resident-model-custom', 'モデル名', draft.model, v => draft.model = v);
          function refreshModel() {
            const options = draft.engine === 'codex'
              ? (state.codexModels || ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol']).map(value => [value, value])
              : [['haiku', 'Haiku（軽量・高速）'], ['sonnet', 'Sonnet（バランス）'], ['opus', 'Opus（高性能・消費大）'], ['fable', 'Fable（最高性能・消費最大）']];
            modelSelect.replaceChildren();
            for (const [value, label] of [['', 'エンジンの既定'], ...options, ['__custom__', 'その他（モデル名を入力）']]) {
              const option = document.createElement('option'); option.value = value; option.textContent = label; modelSelect.append(option);
            }
            customModel = customModel || Boolean(draft.model && !options.some(([value]) => value === draft.model));
            modelSelect.value = customModel ? '__custom__' : draft.model;
            customInput.value = draft.model;
            customInput.parentElement.hidden = !customModel;
            customInput.parentElement.style.display = customModel ? '' : 'none';
          }
          modelSelect.oninput = () => {
            // 未修正の名前や知識の検証結果は残す。
            clearErrors(modelSelect.parentElement); clearErrors(customInput.parentElement);
            customModel = modelSelect.value === '__custom__';
            draft.model = customModel ? '' : modelSelect.value;
            customInput.value = ''; customInput.parentElement.hidden = !customModel;
            customInput.parentElement.style.display = customModel ? '' : 'none'; renderList();
          };
          refreshModel();
          field(basic, 'resident-role', '役割', draft.role, v => draft.role = v, '何を担当する常駐エージェントかを書きます。', 'textarea');
          field(basic, 'resident-persona', 'ペルソナ', draft.persona, v => draft.persona = v, '口調や性格を書きます。', 'textarea');
          const knowledge = group(editor, '知識'); knowledge.className = 'resident-knowledge';
          const description = document.createElement('p'); description.textContent = '判断の土台にするファイルやフォルダを登録します。スキルコマンドとは別のものです。'; knowledge.append(description);
          if (!draft.knowledge.length) { const empty = document.createElement('p'); empty.textContent = '知識はまだ登録していません。'; knowledge.append(empty); }
          // 保存で draft が置き換わるため、入力時に現在の知識を参照する。
          draft.knowledge.forEach((item, i) => {
            const section = group(knowledge, `知識 ${i + 1}`);
            field(section, `knowledge-${i}-name`, '知識の名前', item.name, v => draft.knowledge[i].name = v);
            field(section, `knowledge-${i}-path`, '場所', item.path, v => draft.knowledge[i].path = v, 'ファイルまたはフォルダの絶対パスを入力します。');
            field(section, `knowledge-${i}-when`, '読むべき場面', item.when, v => draft.knowledge[i].when = v, '', 'textarea');
            const mode = group(section, '読み込み方'); mode.className = 'resident-reading-mode';
            [false, true].forEach(always => {
              const input = document.createElement('input'); input.type = 'radio'; input.name = `knowledge-mode-${i}`; input.id = `knowledge-mode-${i}-${always}`; input.checked = item.alwaysRead === always;
              input.onchange = () => { draft.knowledge[i].alwaysRead = always; renderList(); };
              const label = document.createElement('label'); label.htmlFor = input.id; label.textContent = always ? '常に読み込む' : '必要な場面で読む（既定）';
              const option = document.createElement('div'); option.className = 'resident-reading-option'; option.append(input, label); mode.append(option);
            });
            button(section, 'この知識を削除', () => { draft.knowledge.splice(i, 1); renderForm(); renderList(); ((i > 0 && editor.querySelector(`#knowledge-${i - 1}-name`)) || editor.querySelector('.resident-knowledge-add')).focus(); }).setAttribute('aria-label', `知識 ${i + 1} を削除`);
          });
          button(knowledge, '知識を追加', () => { draft.knowledge.push({ name: '', path: '', when: '', alwaysRead: false }); renderForm(); renderList(); editor.querySelector(`#knowledge-${draft.knowledge.length - 1}-name`).focus(); }).classList.add('resident-knowledge-add');
          const actions = document.createElement('div'); actions.className = 'confirm-actions'; editor.append(actions);
          button(actions, '保存', save).classList.add('settings-save');
          button(actions, '複製', () => transition(() => {
            // 破棄した編集内容を複製しないよう、保存済みの定義を使う。
            const source = agents.find(a => a.id === draft.id);
            if (!source) {
              select(agents[0]);
              message('保存していない定義を破棄したため、複製しませんでした。');
              (list.querySelector('[aria-current="true"]') || modal.querySelector('.resident-add')).focus();
              return;
            }
            const copy = structuredClone(source); copy.id = crypto.randomUUID();
            const base = `${copy.name.trim()} のコピー`; let name = base; let n = 2;
            while (agents.some(a => a.name.trim().toLowerCase() === name.toLowerCase())) name = `${base} ${n++}`;
            copy.name = name; select(copy, true); editor.querySelector('#resident-name').select(); message(`『${name}』を作成しました。名前を確認して保存してください。`);
          }));
          button(actions, '削除', async () => {
            if (busy || confirming) return;
            const choice = await confirm(`『${draft.name || '名前未入力'}』を削除しますか？`, '役割・ペルソナ・知識の登録がすべて消え、元に戻せません。', [['cancel', 'キャンセル'], ['delete', '削除する']]);
            if (choice !== 'delete') return;
            setBusy(true);
            try {
              const index = agents.findIndex(a => a.id === draft.id);
              const result = await ipc.invoke('resident-agents:remove', draft.id);
              if (!result.ok) { message(result.error, true); return; }
              const deletedName = draft.name;
              agents = agents.filter(a => a.id !== draft.id); select(agents[Math.max(0, Math.min(index, agents.length - 1))]);
              message(`『${deletedName}』を削除しました。`);
              (list.querySelector('[aria-current="true"]') || modal.querySelector('.resident-add')).focus();
            } catch { message('削除できませんでした。', true); } finally { setBusy(false); }
          }).classList.add('settings-content-apitoken-btn-danger');
        }
        function select(agent, fresh = false) { message(''); customModel = false; draft = agent ? structuredClone(agent) : null; baseline = fresh ? '' : JSON.stringify(draft); renderForm(); baselineCustomModel = customModel; renderList(); }
        const addButton = modal.querySelector('.resident-add');
        addButton.onclick = () => {
          const blank = draft && !agents.some(a => a.id === draft.id) && !draft.name && !draft.role && !draft.persona && !draft.model && !customModel && draft.engine === 'claude' && !draft.knowledge.length;
          return transition(async () => {
            const choice = await confirm('常駐エージェントを追加', '追加方法を選んでください。', [['templates', 'テンプレートから選ぶ'], ['blank', 'ゼロから作る'], ['cancel', 'キャンセル']], { initialKey: 'cancel', className: 'resident-choice' });
            if (choice === 'blank') {
              select({ id: crypto.randomUUID(), engine: 'claude', model: '', name: '', role: '', persona: '', knowledge: [] }, true);
              editor.querySelector('#resident-name').focus();
            } else if (choice === 'templates') await addTemplates();
          }, false, blank);
        };
        async function addTemplates() {
          setBusy(true);
          let latest;
          try {
            latest = await ipc.invoke('resident-agents:read');
            if (latest.error) { state.error = latest.error; message(`追加できませんでした。${latest.error} ファイルを確認して画面を開き直してください。`, true); return; }
          } catch { message('一覧を読み込めませんでした。画面を開き直してください。', true); return; }
          finally { setBusy(false); }
          const existing = new Set(latest.agents.map(a => a.name.trim().toLowerCase()));
          const selected = new Set(templates.filter(t => !existing.has(t.name.trim().toLowerCase())).map(t => t.id));
          const guidance = '停止した状態で登録します。使うにはこの画面を閉じ、サイドバーの「常駐エージェント（β）」で「再開」を押してください。';
          const choice = await confirm('テンプレートから選ぶ', guidance, [['cancel', 'キャンセル'], ['add', '追加する']], { configure: (body, buttons) => {
            // 案内だけをダイアログの説明にするため、選択肢は本文の外へ置く。
            const members = group(body.parentElement, '追加するメンバー'); members.className = 'resident-template-group';
            body.after(members);
            for (const template of templates) {
              const row = document.createElement('label'); row.className = 'resident-template-option';
              const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = template.id;
              checkbox.disabled = existing.has(template.name.trim().toLowerCase()); checkbox.checked = !checkbox.disabled;
              const text = document.createElement('span');
              const name = document.createElement('span'); name.id = `resident-template-name-${template.id}`; name.textContent = template.name;
              const detail = document.createElement('small'); detail.id = `resident-template-${template.id}`;
              detail.textContent = template.summary + (checkbox.disabled ? '（同じ名前が登録済みのため追加できません）' : '');
              // 行全体を label にしたまま、要約が名前にも読まれないようにする。
              checkbox.setAttribute('aria-labelledby', name.id);
              checkbox.setAttribute('aria-describedby', detail.id);
              checkbox.onchange = () => { if (checkbox.checked) selected.add(template.id); else selected.delete(template.id); update(); };
              text.append(name, detail); row.append(checkbox, text); members.append(row);
            }
            const reason = document.createElement('p'); reason.className = 'resident-template-reason'; reason.setAttribute('role', 'status');
            members.after(reason);
            function update() {
              buttons[1].disabled = !selected.size;
              reason.textContent = selected.size ? '' : (templates.every(t => existing.has(t.name.trim().toLowerCase())) ? '全員が登録済みです。' : '1人以上選んでください。');
            }
            update();
          } });
          if (choice !== 'add' || !selected.size) return;
          setBusy(true);
          try {
            const result = await ipc.invoke('resident-agents:register-templates', [...selected]);
            if (!result.ok) { message(`追加できませんでした。${result.error || '画面を開き直して、もう一度お試しください。'}`, true); return; }
            agents = result.agents;
            select(result.added[0] || agents.find(a => a.id === draft?.id) || agents[0]);
            message(`${result.added.length}人追加しました。停止した状態で登録しています。この画面を閉じ、サイドバーの「常駐エージェント（β）」で「再開」を押してください。` + (result.skipped?.length ? `同名のため追加しませんでした：${result.skipped.join('、')}` : ''));
            focusBeforeBusy = list.querySelector('[aria-current="true"]') || addButton;
          } catch { message('追加できませんでした。保存先を確認して、もう一度お試しください。', true); }
          finally { setBusy(false); }
        }
        const close = () => transition(cleanup, true);
        modal.querySelector('.resident-close').onclick = close;
        unescape = escapeLayers.register(close);
        untrap = focusTraps.activate(modal, { initialFocus: modal });
        const initial = agents.find(a => a.id === id) || agents[0];
        if (initial) select(initial);
        // 定義が1件も無いときだけ、サイドバーの追加入口から方法を選ぶ。
        else { select(undefined); if (startNew && !state.error) { addButton.focus(); addButton.onclick(); } }
        if (state.error) { message(state.error, true); modal.querySelector('.resident-add').disabled = true; }
      });
    };
  }
  return { create };
});
