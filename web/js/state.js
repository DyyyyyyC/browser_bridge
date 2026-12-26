export const $ = (id) => document.getElementById(id);
export const i18n = globalThis.BrowserBridgeI18n;
export const t = (k, p) => (i18n ? i18n.t(k, p) : k);
export const stepLabel = (type) => (i18n ? i18n.stepLabel(type) : type);
export const modeLabel = (mode) => (i18n ? i18n.modeLabel(mode) : mode);

export const SVG = {
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>',
  target: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg>',
  eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
  code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  grip: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>',
};

export const store = {
  rules: [],
  elements: [],
  elementGroups: [],
  clients: [],
  runs: [],
  pendingPairs: [],
  pairedClients: [],
  currentView: 'flows', // 'flows' | 'editor' | 'elements' | 'history'
  selectedRuleId: null,
  currentRule: null,
  selectedElementId: null,
  currentElement: null,
  isDirty: false,
  isElementDirty: false,
  lastRunDiagnostics: null,
  lastRunSummary: null,
  flowVars: [],
  openManualDrawers: new Set(),
  collapsedElGroups: new Set(),
  selectedStepIndex: -1,
  selectedStepIndices: new Set(),
  collapsedBlocks: new Set(),
  stepConfigTab: 'general', // 'general' | 'advanced' | 'error'
  outputDockOpen: false,
  activeTaskId: null,
  undoStack: [],
  redoStack: [],
  // 跨模块回调由 main.js 注入，避免循环依赖
  navigate: () => {},
  refreshAll: async () => {},
  openRule: () => {},
};

export function isSafeImageDataUrl(src) {
  return typeof src === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(src.trim());
}

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function markDirty(dirty = true) {
  store.isDirty = dirty;
  const saveBtn = $('btn-save-rule');
  if (saveBtn) {
    saveBtn.textContent = dirty ? `${t('web.btn.saveRule')} *` : t('web.btn.saveRule');
    saveBtn.classList.toggle('dirty', Boolean(dirty));
  }
}

export function markElementDirty(dirty = true) {
  store.isElementDirty = dirty;
  const saveBtn = $('btn-el-save');
  if (saveBtn) {
    saveBtn.textContent = dirty ? '保存元素 *' : '保存元素';
    saveBtn.classList.toggle('dirty', Boolean(dirty));
  }
  const badge = $('el-dirty-badge');
  if (badge) badge.hidden = !dirty;
}

let toastTimer = null;
export function showToast(msg, isError = false) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = isError ? 'toast error' : 'toast';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3400);
}

export function formatFriendlyError(errorCode, errorMsg = '', data = {}) {
  const raw = String(errorMsg || '');
  if (errorCode === 'DOMAIN_BLOCKED') { const host = raw.match(/[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] || data?.domain || ''; return `网站${host ? ` ${host}` : ''}尚未授权。请打开浏览器右上角 Browser Bridge 插件，点击「允许在此网站运行」。`; }
  if (errorCode === 'CAPABILITY_DISABLED') return '请在浏览器插件的「安全授权与能力权限」中开启 Cookie 读写或下载监控开关。';
  if (errorCode === 'NO_ONLINE_CLIENT') return '当前没有已连接的浏览器插件，请打开浏览器点击插件中的「一键连接本地工作台」。';
  if (errorCode === 'UNAUTHORIZED') return '连接未授权或已过期，请刷新页面重新连接。';
  return raw || errorCode || '未知错误';
}

export function showConfirm({ title = '确认操作', message = '', confirmText = '确认', danger = true } = {}) {
  return new Promise((resolve) => {
    const dlg = $('confirm-dialog');
    if (!dlg) {
      resolve(true);
      return;
    }
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    const okBtn = $('btn-confirm-ok');
    okBtn.textContent = confirmText;
    okBtn.className = danger ? 'btn danger-solid' : 'btn primary';

    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      resolve(dlg.returnValue === 'ok');
    };
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
}

export function getApiToken() {
  return ($('api-token')?.value || localStorage.getItem('bb_api_token') || '').trim();
}

let studioCsrfToken = '';
let studioSessionPromise = null;
export let studioManuallyDisconnected = false;
export async function ensureStudioSession({ reconnect = false } = {}) {
  if (reconnect) studioManuallyDisconnected = false;
  if (studioManuallyDisconnected) throw new Error('工作台会话已断开，请点击重新连接');
  if (studioCsrfToken) return studioCsrfToken;
  if (!studioSessionPromise) {
    studioSessionPromise = fetch('/bridge/studio/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Bridge-Studio-Init': '1' },
    }).then(async r => {
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '无法建立工作台会话');
      if (studioManuallyDisconnected) throw new Error('工作台会话已断开，请点击重新连接');
      studioCsrfToken = d.csrfToken || '';
      return studioCsrfToken;
    }).finally(() => { studioSessionPromise = null; });
  }
  return studioSessionPromise;
}
export async function disconnectStudioSession() {
  studioManuallyDisconnected = true;
  const csrf = studioCsrfToken;
  studioCsrfToken = '';
  if (!csrf) return;
  try {
    await fetch('/bridge/studio/session', {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'X-Bridge-CSRF': csrf },
    });
  } catch { /* ignore */ }
}

export async function api(method, path, body = null) {
  const token = getApiToken();
  if (!token) await ensureStudioSession();
  const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
  if (body !== null) headers['Content-Type'] = 'application/json';
  if (!token && method.toUpperCase() !== 'GET') headers['X-Bridge-CSRF'] = studioCsrfToken;
  let resp = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  if (resp.status === 401 && !token) { studioCsrfToken=''; await ensureStudioSession(); if(method.toUpperCase()!=='GET') headers['X-Bridge-CSRF']=studioCsrfToken; resp=await fetch(path,{method,headers,credentials:'same-origin',body:body!==null?JSON.stringify(body):undefined}); }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    if (resp.status === 401) {
      throw new Error(data.error || '未授权：请点击右上角设置图标填入 data/tokens.json 中的 API Token');
    }
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

export function getFlowPrimaryUrl(rule) {
  if (!rule) return '';
  const steps = rule.payload?.steps || [];
  for (const st of steps) {
    if (!st) continue;
    if (st.type === 'open_page' && st.url) return st.url;
    if (st.type === 'attach_page' && (st.matchValue || st.fallbackUrl)) {
      return /^https?:\/\//i.test(st.matchValue || '') ? st.matchValue : (st.fallbackUrl || st.matchValue);
    }
    if (st.type === 'goto' && st.url) return st.url;
  }
  return rule.url || rule.payload?.url || '';
}

export async function triggerRemotePickElement({ url = '', elementName = '', clientId } = {}) {
  const targetClientId = clientId !== undefined ? String(clientId || '') : ($('rule-target-client')?.value || '');
  const matchedClient = (store.clients || []).find(c => c.clientId === targetClientId);
  const browserTip = matchedClient ? `（${matchedClient.name}）` : '';
  showToast(`已拉起网页元素捕获器${browserTip}，请切到目标网页点选元素并确认…`);
  const body = {
    action: 'page.pick_element',
    payload: { url, elementName },
    timeoutMs: 120000,
    waitSeconds: 120,
  };
  if (targetClientId) body.clientId = targetClientId;
  const res = await api('POST', '/bridge/tasks', body);
  if (!res.ok || !res.data) {
    throw new Error(res.error || '未获取到元素');
  }
  return res.data;
}

export async function triggerRemoteHighlightElement({
  url = '',
  selectors = [],
  attrRules = null,
  frameUrl = '',
  frameName = '',
  clientId,
  persist = false,
  openIfMissing = false,
  waitSeconds = 15,
} = {}) {
  const targetClientId = clientId !== undefined ? String(clientId || '') : ($('rule-target-client')?.value || '');
  const body = {
    action: 'page.highlight_element',
    payload: {
      url,
      selectors,
      persist: Boolean(persist),
      ...(openIfMissing ? { openIfMissing: true } : {}),
      ...(attrRules ? { attrRules } : {}),
      ...(frameUrl ? { frameUrl } : {}),
      ...(frameName ? { frameName } : {}),
    },
    timeoutMs: openIfMissing ? 30000 : 15000,
    waitSeconds,
  };
  if (targetClientId) body.clientId = targetClientId;
  return await api('POST', '/bridge/tasks', body);
}

export async function triggerRemoteClearHighlight({ clientId, tabId = 0 } = {}) {
  const targetClientId = clientId !== undefined ? String(clientId || '') : ($('rule-target-client')?.value || '');
  const body = {
    action: 'page.clear_highlight',
    payload: tabId ? { tabId: Number(tabId) } : {},
    timeoutMs: 6000,
    waitSeconds: 3,
  };
  if (targetClientId) body.clientId = targetClientId;
  try {
    return await api('POST', '/bridge/tasks', body);
  } catch {
    return null;
  }
}

export async function triggerRemoteEditElement({
  url = '',
  name = '',
  selectors = [],
  attrRules = null,
  multiple = false,
  mode = 'text',
  attr = '',
  frameUrl = '',
  frameName = '',
  clientId,
  openIfMissing = false,
} = {}) {
  const targetClientId = clientId !== undefined ? String(clientId || '') : ($('rule-target-client')?.value || '');
  const matchedClient = (store.clients || []).find(c => c.clientId === targetClientId);
  const browserTip = matchedClient ? `（${matchedClient.name}）` : '';
  showToast(`已在目标网页打开可视化节点编辑器${browserTip}，调整后点击「确认保存」…`);
  const body = {
    action: 'page.edit_element',
    payload: {
      url,
      name,
      selectors,
      multiple: Boolean(multiple),
      mode,
      attr,
      ...(openIfMissing ? { openIfMissing: true } : {}),
      ...(attrRules ? { attrRules } : {}),
      ...(frameUrl ? { frameUrl } : {}),
      ...(frameName ? { frameName } : {}),
    },
    timeoutMs: 180000,
    waitSeconds: 180,
  };
  if (targetClientId) body.clientId = targetClientId;
  const res = await api('POST', '/bridge/tasks', body);
  if (!res.ok || !res.data) {
    const err = new Error(res.error || '未完成网页可视化编辑');
    err.errorCode = res.errorCode || '';
    throw err;
  }
  return res.data;
}

export function setupInlineTitle({ displayId, inputId, btnId, fallbackText, onCommit }) {
  const disp = $(displayId);
  const inp = $(inputId);
  const btn = $(btnId);
  if (!disp || !inp || !btn) return;
  const beginEdit = () => {
    disp.hidden = true;
    btn.hidden = true;
    inp.hidden = false;
    inp.focus();
    inp.select();
  };
  const endEdit = () => {
    const val = inp.value.trim() || fallbackText;
    inp.value = val;
    disp.textContent = val;
    inp.hidden = true;
    disp.hidden = false;
    btn.hidden = false;
    if (typeof onCommit === 'function') onCommit(val);
  };
  disp.addEventListener('click', beginEdit);
  btn.addEventListener('click', beginEdit);
  inp.addEventListener('blur', endEdit);
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); inp.value = disp.textContent; inp.blur(); }
  });
}

/**
 * 通用面板拖拽调节器（支持左右宽度 & 上下高度，自动记忆至 localStorage）
 */
export function initSplitter({ splitterId, targetEl, cssVar, storageKey, orientation = 'col', direction = 1, min = 180, max = 460, fallback = 240 }) {
  const bar = $(splitterId);
  const target = typeof targetEl === 'string' ? $(targetEl) : targetEl;
  if (!bar || !target) return;

  const saved = Number(localStorage.getItem(storageKey));
  if (Number.isFinite(saved) && saved >= min && saved <= max) {
    target.style.setProperty(cssVar, `${saved}px`);
  } else {
    target.style.setProperty(cssVar, `${fallback}px`);
  }

  bar.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startPos = orientation === 'col' ? e.clientX : e.clientY;
    const rect = target.getBoundingClientRect();
    const startSize = orientation === 'col' ? rect.width : rect.height;
    bar.classList.add('resizing');
    document.body.classList.add(orientation === 'col' ? 'is-resizing-col' : 'is-resizing-row');

    const onMove = (ev) => {
      const curPos = orientation === 'col' ? ev.clientX : ev.clientY;
      const delta = (curPos - startPos) * direction;
      const next = Math.max(min, Math.min(max, Math.round(startSize + delta)));
      target.style.setProperty(cssVar, `${next}px`);
    };
    const onUp = () => {
      bar.classList.remove('resizing');
      document.body.classList.remove('is-resizing-col', 'is-resizing-row');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      const finalRect = target.getBoundingClientRect();
      const finalSize = Math.round(orientation === 'col' ? finalRect.width : finalRect.height);
      if (finalSize >= min && finalSize <= max) {
        localStorage.setItem(storageKey, String(finalSize));
      }
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}
