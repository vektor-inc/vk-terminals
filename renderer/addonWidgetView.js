'use strict';

// デスクトップ専用の追加リスト。タスク一覧の共有レンダラには追加しない。
(function (root) {
  function createAddonWidgetView(deps) {
    const seenFresh = new Set();
    let entries = [];
    let busy = false;
    const focusKey = (listId, cardId, kind) => JSON.stringify([listId, cardId, kind]);
    const element = (tag, className, text) => {
      const node = document.createElement(tag);
      node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const focusTarget = (key) => [...(window.VKSidebarReorder ? deps.container.parentElement : deps.container).querySelectorAll('[data-focus-key]')].find((node) => node.dataset.focusKey === key);

    async function openPane(listId, cardId, key) {
      if (busy) return;
      busy = true;
      let launched = false;
      try {
        const engineOptions = deps.engineOptions();
        // 確認前の値を main に問い合わせる。確定時の再検査も main で行う。
        const preview = await deps.preview(listId, cardId);
        if (!preview.ok) { deps.error(preview); return; }
        const confirmed = await deps.confirm(preview, engineOptions.engine, key);
        if (!confirmed) return;
        // 選択欄があるカードの確定は、選んだ id と value の配列が返る。
        const result = await deps.launch(listId, cardId, preview.digest, engineOptions, Array.isArray(confirmed) ? confirmed : undefined);
        // null は addPane が失敗を通知済み。ほかの失敗値だけここで通知する。
        if (result === null) return;
        if (!result) deps.error({ error: 'invalid' });
        else launched = true;
      } catch (error) {
        deps.error({ error: String(error?.message || '') });
      } finally {
        busy = false;
        if (!launched) focusTarget(key)?.focus();
      }
    }

    function render() {
      const restoreFocus = window.VKSidebarReorder?.captureFocus();
      const active = document.activeElement?.dataset?.focusKey;
      const fragment = document.createDocumentFragment();
      for (const { id, widget } of entries) {
        const stale = deps.isStale(widget);
        if (!stale) seenFresh.add(id);
        if (!seenFresh.has(id)) continue;
        const section = element('section', 'sidebar-section-card addon-list');
        section.id = `addon-widget-${id}`;
        section.dataset.sidebarAddonIndex = entries.findIndex(entry => entry.id === id);
        section.classList.toggle('is-stale', stale);
        const body = element('div', 'sidebar-section-body addon-list-body');
        body.id = `${section.id}-body`;
        const labelId = `${section.id}-label`;
        section.setAttribute('aria-labelledby', labelId);
        const header = deps.header(section, { sectionId: section.id, labelText: widget.title, labelId, body }).header;
        header.querySelector('.sidebar-section-toggle').dataset.focusKey = focusKey(id, 'toggle');
        section.appendChild(header);
        const notice = element('div', 'task-list-stale addon-list-stale');
        notice.setAttribute('role', 'status');
        notice.dataset.kind = 'legacy';
        notice.hidden = !stale;
        if (stale) {
          // 更新日時の括弧書きをひとかたまりにし、狭いサイドバーで語の途中を改行させない。
          notice.append('最新の情報を取得できていません');
          const updatedAt = element('span', 'addon-list-stale-updated-at', `（最終更新 ${new Date(widget.updatedAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}）`);
          notice.appendChild(updatedAt);
        }
        body.appendChild(notice);
        if (widget.cards.length) {
          const list = element('ul', 'task-list-items');
          for (const card of widget.cards) {
            const item = element('li', 'task-item');
            let title = element('div', 'task-item-title', card.title);
            title.title = card.title;
            if (card.url && deps.isSafeUrl(card.url)) {
              const link = element('a', 'task-item-title task-item-title-link');
              link.href = '#';
              link.dataset.focusKey = focusKey(id, card.id, 'link');
              link.setAttribute('role', 'link');
              link.draggable = false;
              link.title = `${card.title}\n${card.url}`;
              link.setAttribute('aria-label', `${card.title}（開き先を選ぶ）`);
              const linkText = element('span', 'task-item-title-text', card.title);
              const mark = element('span', 'widget-link-icon', '⁠↗');
              mark.setAttribute('aria-hidden', 'true');
              linkText.appendChild(mark);
              link.appendChild(linkText);
              link.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); if (deps.isSafeUrl(card.url)) deps.openUrl(card.url, event, link); });
              title = link;
            }
            item.appendChild(title);
            if (card.openPane) {
              const head = element('div', 'task-item-head');
              const actions = element('span', 'task-item-actions');
              const button = element('button', 'task-item-start addon-item-open-pane');
              button.type = 'button';
              button.title = card.openPane.label;
              button.setAttribute('aria-label', card.openPane.ariaLabel);
              button.dataset.focusKey = focusKey(id, card.id, 'openPane');
              const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
              icon.setAttribute('class', 'task-item-icon');
              icon.setAttribute('aria-hidden', 'true');
              const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
              use.setAttribute('href', 'icons/ui.svg#plus');
              icon.appendChild(use);
              button.appendChild(icon);
              button.appendChild(element('span', 'task-item-start-label', card.openPane.label));
              button.addEventListener('click', () => openPane(id, card.id, button.dataset.focusKey));
              actions.appendChild(button);
              head.appendChild(actions);
              item.appendChild(head);
            }
            list.appendChild(item);
          }
          body.appendChild(list);
        } else if (!stale) body.appendChild(element('div', 'task-list-empty', widget.emptyText));
        section.appendChild(body);
        fragment.appendChild(section);
      }
      try {
        if (window.VKSidebarReorder) {
          const nav = deps.container.parentElement;
          nav.querySelectorAll(':scope > .addon-list').forEach(node => node.remove());
          nav.appendChild(fragment);
          window.VKSidebarReorder.refresh();
        } else deps.container.replaceChildren(fragment);
        if (active) focusTarget(active)?.focus({ preventScroll: true });
      } finally {
        restoreFocus?.();
      }
    }

    return {
      update(next) { entries = Array.isArray(next) ? next : []; render(); },
      tick() {
        if (entries.some(({ id, widget }) => {
          const section = document.getElementById(`addon-widget-${id}`);
          return section && section.classList.contains('is-stale') !== deps.isStale(widget);
        })) render();
      },
      restore(key) { focusTarget(key)?.focus(); },
    };
  }
  root.createAddonWidgetView = createAddonWidgetView;
})(window);
