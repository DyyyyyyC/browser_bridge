/* Browser Bridge Studio — 全站统一定制下拉选择框组件
 * 自动增强页面及弹窗内所有 <select class="input">，
 * 保留底层原生 <select> 的 value 与 change 事件，彻底替代 Windows 原生丑陋弹出菜单。
 */

const CHEVRON_SVG = '<svg class="bb-select-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
const CHECK_SVG = '<svg class="bb-select-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

let activeMenu = null; // { selectEl, triggerEl, menuEl, cleanup }
let observerStarted = false;

export function closeAllSelectMenus() {
  if (activeMenu) {
    activeMenu.cleanup();
    activeMenu = null;
  }
}

function getSelectedLabel(selectEl) {
  const opt = selectEl.options[selectEl.selectedIndex];
  if (opt) return opt.textContent.trim();
  return selectEl.options[0]?.textContent?.trim() || '请选择…';
}

function isPlaceholderSelected(selectEl) {
  const opt = selectEl.options[selectEl.selectedIndex];
  if (!opt) return true;
  const txt = (opt.textContent || '').trim();
  return opt.value === '' && (txt.startsWith('—') || txt.startsWith('请选择'));
}

export function syncSelectUI(selectEl) {
  if (!selectEl || !selectEl._bbTrigger) return;
  const trigger = selectEl._bbTrigger;
  const labelEl = trigger.querySelector('.bb-select-label');
  if (labelEl) {
    labelEl.textContent = getSelectedLabel(selectEl);
    labelEl.classList.toggle('is-placeholder', isPlaceholderSelected(selectEl));
  }
  trigger.disabled = Boolean(selectEl.disabled);
  trigger.classList.toggle('is-disabled', Boolean(selectEl.disabled));
  if (selectEl.hidden) trigger.hidden = true;
  else trigger.hidden = false;
}

function buildMenuItems(selectEl, listEl, keyword = '') {
  listEl.innerHTML = '';
  const kw = keyword.trim().toLowerCase();
  let matchedCount = 0;

  const appendOption = (opt) => {
    const label = (opt.textContent || '').trim();
    if (kw && !label.toLowerCase().includes(kw) && !String(opt.value || '').toLowerCase().includes(kw)) {
      return false;
    }
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'bb-select-option';
    if (opt.selected) item.classList.add('selected');
    if (opt.disabled) item.disabled = true;
    item.dataset.value = opt.value;
    item.innerHTML = `<span class="bb-select-opt-text"></span>${opt.selected ? CHECK_SVG : ''}`;
    item.querySelector('.bb-select-opt-text').textContent = label;
    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (opt.disabled) return;
      const changed = selectEl.value !== opt.value;
      selectEl.value = opt.value;
      syncSelectUI(selectEl);
      closeAllSelectMenus();
      if (changed) {
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
      selectEl._bbTrigger?.focus();
    });
    listEl.appendChild(item);
    matchedCount += 1;
    return true;
  };

  for (const child of Array.from(selectEl.children)) {
    if (child.tagName === 'OPTGROUP') {
      const grpOptions = Array.from(child.children).filter(c => c.tagName === 'OPTION');
      const groupWrap = document.createElement('div');
      groupWrap.className = 'bb-select-group';
      const head = document.createElement('div');
      head.className = 'bb-select-group-label';
      head.textContent = child.label || '';
      const groupBody = document.createElement('div');
      let anyInGroup = false;
      for (const opt of grpOptions) {
        if (appendOptionInto(opt, groupBody, selectEl, kw)) {
          anyInGroup = true;
          matchedCount += 1;
        }
      }
      if (anyInGroup) {
        groupWrap.appendChild(head);
        groupWrap.appendChild(groupBody);
        listEl.appendChild(groupWrap);
      }
    } else if (child.tagName === 'OPTION') {
      appendOption(child);
    }
  }

  if (matchedCount === 0) {
    const empty = document.createElement('div');
    empty.className = 'bb-select-empty';
    empty.textContent = '无匹配选项';
    listEl.appendChild(empty);
  }
}

function appendOptionInto(opt, parentEl, selectEl, kw) {
  const label = (opt.textContent || '').trim();
  if (kw && !label.toLowerCase().includes(kw) && !String(opt.value || '').toLowerCase().includes(kw)) {
    return false;
  }
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'bb-select-option';
  if (opt.selected) item.classList.add('selected');
  if (opt.disabled) item.disabled = true;
  item.dataset.value = opt.value;
  item.innerHTML = `<span class="bb-select-opt-text"></span>${opt.selected ? CHECK_SVG : ''}`;
  item.querySelector('.bb-select-opt-text').textContent = label;
  item.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (opt.disabled) return;
    const changed = selectEl.value !== opt.value;
    selectEl.value = opt.value;
    syncSelectUI(selectEl);
    closeAllSelectMenus();
    if (changed) {
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
    selectEl._bbTrigger?.focus();
  });
  parentEl.appendChild(item);
  return true;
}

function openSelectMenu(selectEl, triggerEl) {
  if (activeMenu && activeMenu.selectEl === selectEl) {
    closeAllSelectMenus();
    return;
  }
  closeAllSelectMenus();
  if (selectEl.disabled) return;

  const menu = document.createElement('div');
  menu.className = 'bb-select-menu';
  menu.setAttribute('role', 'listbox');

  const totalOpts = selectEl.options.length;
  let searchInput = null;
  if (totalOpts > 8) {
    const searchWrap = document.createElement('div');
    searchWrap.className = 'bb-select-search-wrap';
    searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'bb-select-search';
    searchInput.placeholder = '搜索选项…';
    searchWrap.appendChild(searchInput);
    menu.appendChild(searchWrap);
  }

  const listEl = document.createElement('div');
  listEl.className = 'bb-select-list';
  menu.appendChild(listEl);

  buildMenuItems(selectEl, listEl, '');
  if (searchInput) {
    searchInput.addEventListener('input', () => buildMenuItems(selectEl, listEl, searchInput.value));
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAllSelectMenus();
        triggerEl.focus();
      }
    });
  }

  // 若原 select 在打开的 <dialog> 中，挂载在 dialog 内避免被 top-layer 遮挡
  const parentDialog = selectEl.closest('dialog[open]');
  const mountHost = parentDialog || document.body;
  mountHost.appendChild(menu);

  const rect = triggerEl.getBoundingClientRect();
  const minW = Math.max(rect.width, 148);
  const maxW = Math.min(window.innerWidth - 20, Math.max(minW, 340));
  menu.style.minWidth = `${minW}px`;
  menu.style.maxWidth = `${maxW}px`;

  // 计算上下弹出方向，避免超出视口
  const spaceBelow = window.innerHeight - rect.bottom - 12;
  const spaceAbove = rect.top - 12;
  const estHeight = Math.min(310, totalOpts * 34 + (searchInput ? 44 : 12));
  const openUp = spaceBelow < Math.min(estHeight, 180) && spaceAbove > spaceBelow;
  let left = rect.left;
  if (left + minW > window.innerWidth - 10) {
    left = Math.max(10, window.innerWidth - minW - 10);
  }
  menu.style.left = `${left}px`;
  if (openUp) {
    menu.style.bottom = `${window.innerHeight - rect.top + 4}px`;
    menu.style.top = 'auto';
    menu.classList.add('open-up');
  } else {
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.bottom = 'auto';
  }

  triggerEl.classList.add('is-open');
  triggerEl.setAttribute('aria-expanded', 'true');

  requestAnimationFrame(() => {
    const selItem = listEl.querySelector('.bb-select-option.selected');
    if (selItem) selItem.scrollIntoView({ block: 'nearest' });
    if (searchInput) searchInput.focus();
  });

  const onOutside = (e) => {
    if (!menu.contains(e.target) && !triggerEl.contains(e.target)) {
      closeAllSelectMenus();
    }
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      closeAllSelectMenus();
      triggerEl.focus();
    }
  };
  const onScrollOrResize = (e) => {
    if (e && e.target && menu.contains(e.target)) return;
    closeAllSelectMenus();
  };

  setTimeout(() => {
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
  }, 0);

  activeMenu = {
    selectEl,
    triggerEl,
    menuEl: menu,
    cleanup: () => {
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
      triggerEl.classList.remove('is-open');
      triggerEl.setAttribute('aria-expanded', 'false');
      menu.remove();
    },
  };
}

export function enhanceSelect(selectEl) {
  if (!selectEl || selectEl.tagName !== 'SELECT' || selectEl.multiple) return;
  if (selectEl.dataset.nativeSelect === 'true') return;
  if (selectEl._bbTrigger) {
    syncSelectUI(selectEl);
    return;
  }

  selectEl.classList.add('bb-native-select-hidden');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'bb-select-trigger';
  if (selectEl.classList.contains('sm')) trigger.classList.add('sm');
  if (selectEl.style.width === 'auto') trigger.classList.add('auto-w');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = `<span class="bb-select-label"></span>${CHEVRON_SVG}`;

  selectEl.insertAdjacentElement('afterend', trigger);
  selectEl._bbTrigger = trigger;
  syncSelectUI(selectEl);

  trigger.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openSelectMenu(selectEl, trigger);
  });
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openSelectMenu(selectEl, trigger);
    }
  });
  selectEl.addEventListener('change', () => syncSelectUI(selectEl));

  // 监听外部通过 JS 动态修改 select.innerHTML / disabled / options
  const optObserver = new MutationObserver(() => syncSelectUI(selectEl));
  optObserver.observe(selectEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden'] });
  selectEl._bbObserver = optObserver;
}

export function enhanceSelects(root = document) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll('select.input, select.top-input').forEach(sel => enhanceSelect(sel));
}

export function initCustomSelectObserver() {
  enhanceSelects(document);
  if (observerStarted) return;
  observerStarted = true;
  const domObs = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'SELECT' && (node.classList.contains('input') || node.classList.contains('top-input'))) {
          enhanceSelect(node);
        } else if (node.querySelectorAll) {
          node.querySelectorAll('select.input, select.top-input').forEach(sel => enhanceSelect(sel));
        }
      }
    }
  });
  domObs.observe(document.body, { childList: true, subtree: true });
}
