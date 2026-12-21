'use strict';
// デスクトップのカード順序と操作。格納ペインは再描画時の移動の基準にする。
window.VKSidebarReorder = (() => {
  let saved = VKSidebarOrder.read();
  let sidebar;
  function captureViewState() {
    const nav = document.getElementById('sidebar-menu');
    const scrollTop = nav?.scrollTop;
    const key = document.activeElement?.dataset.reorderKey;
    return () => {
      if (key) [...document.querySelectorAll('[data-reorder-key]')].find(node => node.dataset.reorderKey === key)?.focus({ preventScroll: true });
      // カードを外した途中のブラウザ補正値ではなく、再描画前の位置へ戻す。
      if (nav) nav.scrollTop = scrollTop;
    };
  }
  function addControls(section, controls, name) {
    const group = document.createElement('span');
    group.className = 'sidebar-reorder-controls';
    for (const [direction, text, icon] of [[-1, '上', 'up'], [1, '下', 'down']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sidebar-reorder-button';
      button.dataset.reorderKey = JSON.stringify([section.id, direction]);
      button.dataset.direction = direction;
      button.title = `${name}を${text}へ移動`;
      button.setAttribute('aria-label', button.title);
      button.innerHTML = `<svg aria-hidden="true" width="16" height="16"><use href="icons/ui.svg#chevron-${icon}"></use></svg>`;
      button.addEventListener('click', () => {
        if (button.getAttribute('aria-disabled') === 'true') return;
        const { order, visible } = state(section.parentElement);
        saved = VKSidebarOrder.move(order, visible.map(node => node.id), section.id, direction);
        VKSidebarOrder.write(saved);
        refresh();
        button.focus({ preventScroll: true });
        section.querySelector('.sidebar-section-header').scrollIntoView({ block: 'nearest', behavior: 'instant' });
        const status = sidebar.querySelector('.sidebar-reorder-status');
        const position = state(section.parentElement).visible.findIndex(node => node === section) + 1;
        status.textContent = `「${name}」を${text}へ移動しました（${visible.length}件中${position}番目）`;
      });
      group.appendChild(button);
    }
    controls.appendChild(group);
  }
  function state(parent) {
    let nodes;
    if (parent === sidebar) nodes = [...parent.children].filter(node => node.classList.contains('sidebar-usage'));
    else {
      const menu = [...parent.querySelectorAll(':scope > [data-sidebar-menu-item]')].sort((a, b) => Number(a.dataset.sidebarMenuItem) - Number(b.dataset.sidebarMenuItem));
      const fixed = ['sidebar-settings', 'sidebar-help', 'resident-agents', 'task-list'].map(id => document.getElementById(id)).filter(node => node?.parentElement === parent);
      const addons = [...parent.querySelectorAll(':scope > .addon-list')].sort((a, b) => Number(a.dataset.sidebarAddonIndex) - Number(b.dataset.sidebarAddonIndex));
      nodes = [...menu, ...fixed, ...addons, document.getElementById('pane-stash')].filter(Boolean);
    }
    const order = VKSidebarOrder.merge(saved, nodes.map(node => node.id));
    const sorted = nodes.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    return { order, nodes: sorted, visible: sorted.filter(node => !node.hidden && getComputedStyle(node).display !== 'none') };
  }
  function refresh() {
    if (!sidebar?.isConnected) return;
    const active = document.activeElement;
    const nav = sidebar.querySelector('#sidebar-menu');
    const scrollTop = nav.scrollTop;
    for (const parent of [sidebar, nav]) {
      const { nodes, visible } = state(parent);
      // 対象外の境界やアドオンの入れ物を飛ばし、対象同士の順序だけを比較する。
      const targets = new Set(nodes);
      const nextTarget = node => {
        let next = node.nextElementSibling;
        while (next && !targets.has(next)) next = next.nextElementSibling;
        return next;
      };
      // 格納ペイン自体は detach せず、前後の要素だけを必要時に動かす。
      const anchor = nodes.find(node => node.id === 'pane-stash');
      const split = anchor ? nodes.indexOf(anchor) : nodes.length;
      let next = anchor || (parent === sidebar ? parent.querySelector('#sidebar-menu') : null);
      for (let index = split - 1; index >= 0; index--) {
        const node = nodes[index];
        if (nextTarget(node) !== (targets.has(next) ? next : null)) parent.insertBefore(node, next);
        next = node;
      }
      let previous = anchor;
      for (let index = split + 1; index < nodes.length; index++) {
        const node = nodes[index];
        if (nextTarget(previous) !== node) parent.insertBefore(node, previous.nextElementSibling);
        previous = node;
      }
      for (const node of nodes) {
        const index = visible.indexOf(node);
        const group = node.querySelector('.sidebar-reorder-controls');
        if (!group) continue;
        const hidden = parent === sidebar && visible.length < 2;
        if (group.hidden !== hidden) group.hidden = hidden;
        for (const button of group.children) {
          const disabled = index < 0 || (Number(button.dataset.direction) < 0 ? index === 0 : index === visible.length - 1);
          const value = String(disabled);
          if (button.getAttribute('aria-disabled') !== value) button.setAttribute('aria-disabled', value);
        }
      }
    }
    if (active?.isConnected && document.activeElement !== active) active.focus({ preventScroll: true });
    nav.scrollTop = scrollTop;
  }
  function observe(element) {
    sidebar = element;
    const status = document.createElement('div');
    status.className = 'sidebar-reorder-status';
    status.setAttribute('role', 'status');
    sidebar.appendChild(status);
    const observer = new MutationObserver(refresh);
    observer.observe(sidebar, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'style'] });
    queueMicrotask(refresh);
  }
  return { addControls, captureViewState, refresh, observe };
})();
