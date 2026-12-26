import {
  $, api, ensureStudioSession, disconnectStudioSession, studioManuallyDisconnected, i18n, initSplitter, markDirty, markElementDirty, showConfirm, showToast, store, t,
} from './state.js';
import { initFlowsView, renderRuleList } from './flows.js';
import {
  deleteSelectedStep, duplicateSelectedStep, initEditorView, leaveEditorWithGuard,
  openRule, openRunOptionsDialog, redoFlowEdit, renderEditor, selectRelativeStep, undoFlowEdit,
} from './editor.js';
import { initElementsView, renderElementList } from './elements.js';
import { initHistoryView, renderClients, renderPendingPairBanner, renderRuns } from './history.js';
import { initCustomSelectObserver } from './select_ui.js';
import { loadStepRegistry } from './step_registry.js';

// ============================================================
// URL Hash 路由（支持浏览器前进/后退与 F5 刷新停留在当前页）
// ============================================================

function applyViewVisibility(view) {
  const changed = store.currentView !== view;
  store.currentView = view;
  const inEditor = view === 'editor';
  $('main-topbar').hidden = inEditor;
  const views = {
    flows: $('view-flows'),
    editor: $('view-editor'),
    elements: $('view-elements'),
    history: $('view-history'),
    clients: $('view-clients'),
  };
  for (const [k, el] of Object.entries(views)) {
    if (!el) continue;
    const show = k === view;
    el.hidden = !show;
    if (show && changed) {
      el.classList.remove('view-entering');
      void el.offsetWidth;
      el.classList.add('view-entering');
    }
  }
  document.querySelectorAll('.tab').forEach(b => {
    b.classList.toggle('active', b.dataset.view === view);
  });
}

function navigate(view, param = '') {
  const targetHash = view === 'editor'
    ? `#/editor/${encodeURIComponent(param || 'new')}`
    : `#/${view}`;
  if (location.hash !== targetHash) {
    location.hash = targetHash;
  } else {
    handleHashRoute();
  }
}

function parseHash() {
  const raw = (location.hash || '#/flows').replace(/^#\/?/, '');
  const [route, ...rest] = raw.split('/');
  const param = rest.length ? decodeURIComponent(rest.join('/')) : '';
  if (['flows', 'editor', 'elements', 'history', 'clients'].includes(route)) {
    return { view: route, param };
  }
  return { view: 'flows', param: '' };
}

function handleHashRoute() {
  const { view, param } = parseHash();
  if (view === 'editor') {
    if (param && param !== 'new') {
      const found = store.rules.find(r => r.id === param);
      if (found) {
        if (!store.currentRule || store.currentRule.id !== found.id) {
          openRule(found, { skipHash: true });
        }
        applyViewVisibility('editor');
        return;
      }
      // 数据尚未加载完前保持在 editor 等待 refreshAll 同步；加载完后若无此流程则回到 flows
      if (store.rules.length > 0) {
        navigate('flows');
        return;
      }
    }
    if (!store.currentRule) {
      // 直接访问 #/editor/new
      openRule({
        id: '',
        name: '新建自动化流程',
        kind: 'replay',
        url: 'https://example.com/',
        description: '',
        payload: {
          waitMs: 300,
          steps: [
            { type: 'open_page', url: 'https://example.com/' },
            { type: 'extract', name: 'firstText', selectors: ['p'], mode: 'text' },
          ],
        },
      }, { skipHash: true });
    }
    applyViewVisibility('editor');
    return;
  }
  applyViewVisibility(view);
}

// ============================================================
// 全局数据同步
// ============================================================

let lastSigRules = '';
let lastSigElements = '';
let lastSigClients = '';
let lastSigRuns = '';

function updateOnlinePills(count) {
  const pillText = `在线浏览器: ${count}`;
  const pill = $('online-pill');
  if (pill) {
    pill.textContent = pillText;
    pill.className = count > 0 ? 'pill online' : 'pill offline';
  }
  const edPill = $('editor-online-pill');
  if (edPill) {
    edPill.textContent = pillText;
    edPill.className = count > 0 ? 'pill-light online' : 'pill-light offline';
  }
}

function buildClientsSignature() {
  return JSON.stringify([
    (store.clients || []).map(c => [c.clientId, c.name, c.transport, c.inFlight]),
    (store.pairedClients || []).map(d => [
      d.deviceId,
      d.name,
      d.revoked,
      d.lastSeenAt,
      d.detectStatus || '',
      d.detectError || '',
      Boolean(d.launchable),
      Boolean(d.autoLaunchable),
      d.launchConfig?.executable || '',
      d.launchConfig?.args || '',
      d.launchConfig?.shortcutPath || '',
      d.launchConfig?.workingDirectory || '',
      d.launchConfig?.source || '',
      d.launchConfig?.autoLaunch ?? null,
      d.launchConfig?.updatedAt || 0,
    ]),
  ]);
}

async function refreshClientsOnly() {
  try {
    const [clientsRes, pairRes, pairedRes] = await Promise.all([
      api('GET', '/bridge/clients'),
      api('GET', '/bridge/pair/pending').catch(() => ({ requests: [] })),
      api('GET', '/bridge/paired-clients').catch(() => ({ devices: store.pairedClients || [] })),
    ]);
    store.clients = clientsRes.clients || [];
    store.pendingPairs = pairRes.requests || [];
    if (Array.isArray(pairedRes.devices)) {
      store.pairedClients = pairedRes.devices;
    }
    updateOnlinePills(store.clients.length);
    renderPendingPairBanner();
    const sigClients = buildClientsSignature();
    if (sigClients !== lastSigClients) {
      lastSigClients = sigClients;
      renderClients();
    }
  } catch { /* ignore background poll error */ }
}

async function refreshAll({ forceSyncCurrent = false } = {}) {
  try {
    const [rulesRes, elementsRes, groupsRes, clientsRes, runsRes, pairRes, pairedRes] = await Promise.all([
      api('GET', '/bridge/rules'),
      api('GET', '/bridge/elements'),
      api('GET', '/bridge/element-groups').catch(() => ({ groups: [] })),
      api('GET', '/bridge/clients'),
      api('GET', '/bridge/runs'),
      api('GET', '/bridge/pair/pending').catch(() => ({ requests: [] })),
      api('GET', '/bridge/paired-clients').catch(() => ({ devices: [] })),
    ]);
    store.rules = rulesRes.rules || [];
    store.elements = elementsRes.elements || [];
    store.elementGroups = groupsRes.groups || [];
    store.clients = clientsRes.clients || [];
    store.runs = runsRes.runs || [];
    store.pendingPairs = pairRes.requests || [];
    store.pairedClients = pairedRes.devices || [];

    updateOnlinePills(store.clients.length);
    renderPendingPairBanner();

    // 若通过 F5 刷新直接进入 #/editor/<id>，数据加载完毕后自动还原该流程
    const { view, param } = parseHash();
    if (view === 'editor' && param && param !== 'new') {
      const found = store.rules.find(r => r.id === param);
      if (!found) {
        store.selectedRuleId = null;
        store.currentRule = null;
        markDirty(false);
        navigate('flows');
      } else if (!store.currentRule || store.currentRule.id !== found.id || (forceSyncCurrent && !store.isDirty) || (!store.isDirty && found.updatedAt !== store.currentRule.updatedAt)) {
        openRule(found, { skipHash: true });
        applyViewVisibility('editor');
      }
    }

    const sigRules = JSON.stringify(store.rules.map(r => [r.id, r.name, r.updatedAt, r.version, (r.payload?.steps || []).length])) + '|' + (store.runs[0]?.taskId || '');
    const sigElements = JSON.stringify([
      store.elementGroups.map(g => [g.id, g.name, g.count, g.sort]),
      store.elements.map(e => [
        e.id,
        e.groupId || 'eg_default',
        e.name,
        e.pageTitle || '',
        e.domain || '',
        e.frameUrl || '',
        e.sampleText || '',
        Boolean(e.multiple),
        e.updatedAt,
        (e.selectors || [])[0] || '',
        (e.selectors || []).length,
        (e.attrRules?.attrs || []).length,
      ]),
    ]);
    const sigClients = buildClientsSignature();
    const sigRuns = JSON.stringify(store.runs.map(r => [r.taskId, r.ok, r.finishedAt]));

    if (forceSyncCurrent || sigRules !== lastSigRules) {
      lastSigRules = sigRules;
      renderRuleList();
    }
    if (forceSyncCurrent || sigElements !== lastSigElements) {
      lastSigElements = sigElements;
      renderElementList();
    }
    if (forceSyncCurrent || sigClients !== lastSigClients) {
      lastSigClients = sigClients;
      renderClients();
    }
    if (forceSyncCurrent || sigRuns !== lastSigRuns) {
      lastSigRuns = sigRuns;
      renderRuns();
    }
  } catch (err) {
    showToast(`加载失败：${err.message}`, true);
  }
}

// 注入跨模块共享方法
store.navigate = navigate;
store.refreshAll = refreshAll;
store.refreshClientsOnly = refreshClientsOnly;
store.openRule = openRule;
store.openRunOptions = openRunOptionsDialog;

// ============================================================
// 初始化配置、导航、分隔条与各功能模块
// ============================================================

const langSelect = $('lang-select');
if (langSelect && i18n) {
  const savedLocale = localStorage.getItem('bb_locale') || 'auto';
  langSelect.value = savedLocale;
  i18n.setLocale(savedLocale);
  i18n.applyDom(document);
  langSelect.addEventListener('change', () => {
    const loc = langSelect.value || 'auto';
    localStorage.setItem('bb_locale', loc);
    i18n.setLocale(loc);
    i18n.applyDom(document);
    document.title = t('web.title');
    renderRuleList();
    if (store.currentView === 'editor') renderEditor();
    renderElementList();
    renderClients();
  });
}

const tokenInput = $('api-token');
if (tokenInput) {
  tokenInput.value = localStorage.getItem('bb_api_token') || '';
  tokenInput.addEventListener('change', () => {
    localStorage.setItem('bb_api_token', tokenInput.value.trim());
    void loadStepRegistry();
    void refreshAll();
  });
}
if (!tokenInput || !tokenInput.value.trim()) void ensureStudioSession().catch(err => showToast(err.message || '工作台连接失败', true));
$('btn-studio-reconnect')?.addEventListener('click', async () => { try { await ensureStudioSession({ reconnect: true }); await refreshAll({forceSyncCurrent:true}); showToast('工作台会话已连接'); } catch(e) { showToast(e.message,true); } });
$('btn-studio-disconnect')?.addEventListener('click', async () => { await disconnectStudioSession(); showToast('工作台会话已断开'); });
void loadStepRegistry();

async function navigateWithGuard(targetView) {
  if (store.currentView === targetView) return;
  if (store.currentView === 'editor' && store.isDirty) {
    await leaveEditorWithGuard(targetView);
    return;
  }
  navigate(targetView);
}

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => void navigateWithGuard(btn.dataset.view));
});
const showOnlineClientsToast = () => {
  const list = store.clients || [];
  if (!list.length) {
    showToast('当前没有在线浏览器插件，请检查浏览器扩展是否已连接', true);
    return;
  }
  const summary = list.map(c => `${c.name} (${c.clientId})`).join('、');
  showToast(`在线浏览器 (${list.length})：${summary}`);
};
$('online-pill')?.addEventListener('click', showOnlineClientsToast);
$('editor-online-pill')?.addEventListener('click', showOnlineClientsToast);
$('btn-refresh')?.addEventListener('click', () => void refreshAll({ forceSyncCurrent: true }));
$('btn-sys-config')?.addEventListener('click', () => $('sys-config-dialog')?.showModal());

// 初始化 4 条自由拖拽分隔条（自动记忆宽度与高度）
initSplitter({
  splitterId: 'splitter-left',
  targetEl: 'pane-commands',
  cssVar: '--left-w',
  storageKey: 'bb_split_left_w',
  orientation: 'col',
  direction: 1,
  min: 168,
  max: 400,
  fallback: 224,
});
initSplitter({
  splitterId: 'splitter-right',
  targetEl: 'pane-vars',
  cssVar: '--right-w',
  storageKey: 'bb_split_right_w',
  orientation: 'col',
  direction: -1,
  min: 280,
  max: 560,
  fallback: 348,
});
initSplitter({
  splitterId: 'splitter-insp-vars',
  targetEl: 'insp-vars-section',
  cssVar: '--insp-vars-h',
  storageKey: 'bb_split_insp_vars_h',
  orientation: 'row',
  direction: -1,
  min: 110,
  max: 420,
  fallback: 200,
});
initSplitter({
  splitterId: 'splitter-bottom',
  targetEl: 'output-dock',
  cssVar: '--output-h',
  storageKey: 'bb_split_bottom_h',
  orientation: 'row',
  direction: -1,
  min: 120,
  max: 520,
  fallback: 220,
});

initFlowsView();
initEditorView();
initElementsView();
initHistoryView();
initCustomSelectObserver();

document.addEventListener('keydown', (e) => {
  const tag = (e.target?.tagName || '').toUpperCase();
  const isEditingInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();

  if (mod && k === 's') {
    e.preventDefault();
    if (store.currentView === 'editor' && store.currentRule) {
      $('btn-save-rule')?.click();
    }
    return;
  }
  if (store.currentView !== 'editor' || !store.currentRule) return;
  if (document.querySelector('dialog[open]')) return;

  if (e.key === 'F5') {
    e.preventDefault();
    $('btn-run-rule')?.click();
    return;
  }
  if (isEditingInput) return;

  if (mod && k === 'z' && !e.shiftKey) {
    e.preventDefault();
    undoFlowEdit();
  } else if ((mod && k === 'y') || (mod && k === 'z' && e.shiftKey)) {
    e.preventDefault();
    redoFlowEdit();
  } else if (mod && k === 'd') {
    e.preventDefault();
    duplicateSelectedStep();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    selectRelativeStep(-1);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    selectRelativeStep(1);
  }
});

window.addEventListener('beforeunload', (e) => {
  if (store.isDirty || (store.isElementDirty && store.currentElement)) {
    e.preventDefault();
    e.returnValue = '';
  }
});

window.addEventListener('hashchange', handleHashRoute);
if (!location.hash) {
  history.replaceState(null, '', '#/flows');
}
handleHashRoute();

void refreshAll({ forceSyncCurrent: true });
setInterval(() => {
  if (document.hidden || studioManuallyDisconnected) return;
  if (store.currentView === 'editor') {
    void refreshClientsOnly();
  } else if (!store.isDirty && !store.isElementDirty) {
    void refreshAll();
  }
}, 10000);
