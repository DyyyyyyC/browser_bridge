/* Browser Bridge MV3 Service Worker
 * - 首选 WebSocket + 20s 心跳连接本地常驻服务，异常时自动降级 HTTP 长轮询
 * - chrome.alarms 每 30s 检查重连，抵抗 MV3 空闲休眠
 * - 支持 background_tab / minimized_window / unfocused_window 三种静默执行模式
 * - 孤儿标签页记录于 chrome.storage.session，重启后自动清理
 * - 跨页录制状态由 background 持久化，页面跳转后自动重注 content.js
 */

const PROTOCOL_VERSION = 1;
const EXTENSION_VERSION = chrome.runtime.getManifest().version || '1.0.0';
const CAPABILITIES = ['page.ping', 'page.extract', 'page.replay', 'page.pick_element', 'page.highlight_element', 'page.clear_highlight', 'page.edit_element'];
const KEEPALIVE_ALARM = 'bridge-keepalive';

const DEFAULT_CONFIG = {
  configVersion: 2,
  serverUrl: 'http://127.0.0.1:18765',
  token: '',
  tokenSource: 'unset', // unset | manual | migrated | migrated_legacy_default
  enabled: true,
  instanceName: 'Daily Browser',
  silentMode: 'background_tab', // background_tab | minimized_window | unfocused_window
  locale: 'auto',               // auto | zh-CN | en
  maxConcurrency: 1,
  enableDomainWhitelist: true,
  allowedDomains: ['127.0.0.1', 'localhost'],
  capabilitiesConfig: {
    cookies: false,
    downloads: false,
  },
  savedRules: [],
  pendingOfflineRules: [],
};

let ws = null;
let wsHeartbeatTimer = null;
let wsLastPongAt = 0;
let pollAbortController = null;
let pollingActive = false;
let wsFailures = 0;
let reconnectTimer = null;
let inFlightCount = 0;
const runningTasks = new Map(); // taskId -> AbortController

let runtimeStatus = {
  state: 'disconnected', // connected | connecting | paused | disconnected | error
  transport: 'none',     // ws | http | none
  lastError: '',
  lastConnectedAt: 0,
  tasksCompleted: 0,
};
let pairingState = { status: 'idle', requestId: '', pairCode: '', expiresAt: '', error: '' };
let pairingTimer = null;
let pairingSeq = 0;
let pairingAbortController = null;

async function currentSiteInfo() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  let u; try { u = new URL(tab?.url || ''); } catch { return { supported:false, reason:'当前页面地址不可用' }; }
  if (!['http:','https:'].includes(u.protocol)) return { supported:false, reason:'仅支持普通 HTTP/HTTPS 网页' };
  const host=u.hostname.toLowerCase().replace(/\.$/,'').replace(/^\[|\]$/g,'');
  const ip=/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)||host.includes(':');
  const parts = host.split('.');
  const publicSuffixes = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'com.hk', 'com.tw', 'co.jp', 'com.au', 'net.au', 'org.au', 'com.sg', 'com.br']);
  const hasPublicSuffix = publicSuffixes.has(parts.slice(-2).join('.'));
  const base = hasPublicSuffix ? (parts.length >= 3 ? parts.slice(-3).join('.') : '') : (parts.length > 2 ? parts.slice(1).join('.') : (parts.length === 2 ? host : ''));
  const suffix = base ? `*.${base}` : '';
  const {config}=await getConfig(); return {supported:true,host,subdomainPattern:!ip&&host!=='localhost'?suffix:'',allowed:isDomainAllowed(u.href,config).ok,url:u.href};
}

function generateClientId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return 'ext_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function getConfig() {
  const stored = await chrome.storage.local.get(['bridgeConfig', 'clientId']);
  let clientId = stored.clientId;
  if (!clientId) {
    clientId = generateClientId();
    await chrome.storage.local.set({ clientId });
  }
  const rawStored = stored.bridgeConfig && typeof stored.bridgeConfig === 'object' ? stored.bridgeConfig : null;
  let config;
  if (!rawStored) {
    // 全新安装：启用安全默认值（空 Token、默认开启本机白名单、关闭 Cookie/下载敏感能力）
    config = {
      ...DEFAULT_CONFIG,
      allowedDomains: [...DEFAULT_CONFIG.allowedDomains],
      capabilitiesConfig: { ...DEFAULT_CONFIG.capabilitiesConfig },
      savedRules: [],
      pendingOfflineRules: [],
    };
  } else {
    // 兼容迁移旧版显式配置
    config = {
      ...DEFAULT_CONFIG,
      ...rawStored,
      capabilitiesConfig: {
        ...DEFAULT_CONFIG.capabilitiesConfig,
        ...(rawStored.capabilitiesConfig && typeof rawStored.capabilitiesConfig === 'object' ? rawStored.capabilitiesConfig : {}),
      },
    };
    if (!rawStored.configVersion) {
      if (typeof rawStored.enableDomainWhitelist === 'boolean') {
        config.enableDomainWhitelist = rawStored.enableDomainWhitelist;
      }
      if (rawStored.token === 'dev-ext-token') {
        config.tokenSource = 'migrated_legacy_default';
      } else if (rawStored.token) {
        config.tokenSource = 'migrated';
      } else {
        config.tokenSource = 'unset';
      }
      config.configVersion = 2;
      await chrome.storage.local.set({ bridgeConfig: config });
    }
  }
  if (!Array.isArray(config.allowedDomains)) config.allowedDomains = ['127.0.0.1', 'localhost'];
  if (!Array.isArray(config.savedRules)) config.savedRules = [];
  if (!Array.isArray(config.pendingOfflineRules)) config.pendingOfflineRules = [];
  if (typeof config.enableDomainWhitelist !== 'boolean') {
    config.enableDomainWhitelist = true;
  }
  if (!config.token) {
    config.tokenSource = 'unset';
  } else if (!config.tokenSource || config.tokenSource === 'unset') {
    config.tokenSource = 'manual';
  }
  return { config, clientId };
}

async function saveConfig(partial) {
  const { config } = await getConfig();
  const next = {
    ...config,
    ...partial,
    configVersion: 2,
    capabilitiesConfig: {
      ...(config.capabilitiesConfig || DEFAULT_CONFIG.capabilitiesConfig),
      ...(partial && partial.capabilitiesConfig && typeof partial.capabilitiesConfig === 'object' ? partial.capabilitiesConfig : {}),
    },
  };
  if (typeof next.serverUrl === 'string') {
    next.serverUrl = next.serverUrl.trim().replace(/\/+$/, '');
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'token')) {
    const trimmed = String(partial.token || '').trim();
    next.token = trimmed;
    next.tokenSource = trimmed ? (partial.tokenSource || 'manual') : 'unset';
  }
  next.maxConcurrency = Math.max(1, Math.min(5, Number(next.maxConcurrency) || 1));
  await chrome.storage.local.set({ bridgeConfig: next });
  return next;
}

function validateServerUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || /[\s@]/.test(s)) {
    return { ok: false, error: '服务地址格式无效（禁止包含空格或 userinfo）' };
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: '服务地址格式无效' };
  }
  if (u.username || u.password) {
    return { ok: false, error: '服务地址不允许携带 userinfo 凭据' };
  }
  if (u.protocol !== 'http:') {
    return { ok: false, error: '本地桥接服务仅支持 http://127.0.0.1 或 http://localhost' };
  }
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return { ok: false, error: '出于安全约束，仅允许连接 127.0.0.1 或 localhost' };
  }
  if (u.port) {
    const p = Number(u.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      return { ok: false, error: '服务端口无效' };
    }
  }
  return { ok: true, url: u };
}

function isDomainAllowed(targetUrl, config) {
  const raw = String(targetUrl || '').trim();
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, code: 'INVALID_URL', error: '目标 URL 格式无效' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_URL', error: '仅支持 http:// 与 https:// 网页地址' };
  }
  if (u.username || u.password) {
    return { ok: false, code: 'INVALID_URL', error: '出于安全约束，目标 URL 不允许包含 userinfo' };
  }
  if (!config.enableDomainWhitelist) {
    return { ok: true, url: u };
  }
  const host = u.hostname.toLowerCase();
  const matched = (config.allowedDomains || []).some(rawRule => {
    const rule = String(rawRule || '').trim().toLowerCase().replace(/^\*\./, '');
    if (!rule) return false;
    return host === rule || host.endsWith('.' + rule);
  });
  if (!matched) {
    return {
      ok: false,
      code: 'DOMAIN_BLOCKED',
      error: `域名 ${host} 未在插件允许白名单中，请在插件弹窗中添加后再试`,
    };
  }
  return { ok: true, url: u };
}

function setStatus(patch) {
  runtimeStatus = { ...runtimeStatus, ...patch };
  updateBadge();
}

function updateBadge() {
  const map = {
    connected: { text: 'ON', color: '#16a34a' },
    connecting: { text: '...', color: '#d97706' },
    paused: { text: 'OFF', color: '#6b7280' },
    disconnected: { text: '', color: '#6b7280' },
    error: { text: 'ERR', color: '#dc2626' },
  };
  const info = map[runtimeStatus.state] || map.disconnected;
  chrome.action.setBadgeText({ text: info.text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: info.color }).catch(() => {});
}

// ============================================================
// 孤儿标签页 / 窗口追踪与自动清理
// ============================================================

async function trackResource(kind, id) {
  if (!id) return;
  const data = await chrome.storage.session.get(['managedTabs', 'managedWindows']);
  const key = kind === 'window' ? 'managedWindows' : 'managedTabs';
  const list = Array.isArray(data[key]) ? data[key] : [];
  if (!list.includes(id)) {
    list.push(id);
    await chrome.storage.session.set({ [key]: list });
  }
}

async function untrackResource(kind, id) {
  if (!id) return;
  const data = await chrome.storage.session.get(['managedTabs', 'managedWindows']);
  const key = kind === 'window' ? 'managedWindows' : 'managedTabs';
  const list = Array.isArray(data[key]) ? data[key].filter(x => x !== id) : [];
  await chrome.storage.session.set({ [key]: list });
}

async function cleanupOrphanResources() {
  if (inFlightCount > 0) return;
  const data = await chrome.storage.session.get(['managedTabs', 'managedWindows']);
  const tabs = Array.isArray(data.managedTabs) ? data.managedTabs : [];
  const windows = Array.isArray(data.managedWindows) ? data.managedWindows : [];
  for (const tid of tabs) {
    try { await chrome.tabs.remove(tid); } catch { /* already closed */ }
  }
  for (const wid of windows) {
    try { await chrome.windows.remove(wid); } catch { /* already closed */ }
  }
  if (tabs.length || windows.length) {
    await chrome.storage.session.set({ managedTabs: [], managedWindows: [] });
  }
}

// ============================================================
// 连接管理：WebSocket 优先 + 20s 心跳 + HTTP 长轮询降级
// ============================================================

function stopConnections() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (wsHeartbeatTimer) {
    clearInterval(wsHeartbeatTimer);
    wsHeartbeatTimer = null;
  }
  if (ws) {
    try { ws.close(1000, 'reconnect'); } catch { /* ignore */ }
    ws = null;
  }
  if (pollAbortController) {
    try { pollAbortController.abort(); } catch { /* ignore */ }
    pollAbortController = null;
  }
  pollingActive = false;
}

function scheduleReconnect(delayMs = 4000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void ensureConnected();
  }, delayMs);
}

async function ensureConnected() {
  const { config, clientId } = await getConfig();
  if (!config.enabled) {
    stopConnections();
    setStatus({ state: 'paused', transport: 'none', lastError: '' });
    return;
  }
  const check = validateServerUrl(config.serverUrl);
  if (!check.ok) {
    stopConnections();
    setStatus({ state: 'error', transport: 'none', lastError: check.error });
    return;
  }
  if (!String(config.token || '').trim()) {
    stopConnections();
    setStatus({ state: 'error', transport: 'none', lastError: '请先配置 Extension Token（见 data/tokens.json）' });
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (pollingActive) {
    return;
  }
  if (wsFailures >= 3) {
    void startHttpPolling(config, clientId);
  } else {
    connectWebSocket(config, clientId);
  }
}

function connectWebSocket(config, clientId) {
  stopConnections();
  setStatus({ state: 'connecting', transport: 'ws', lastError: '' });
  const wsBase = config.serverUrl.replace(/^http:/i, 'ws:');
  // 不再将 Token 暴露在 WebSocket URL query 中，改由首帧 auth 消息发送凭据
  const qs = new URLSearchParams({
    clientId,
    name: config.instanceName || 'Daily Browser',
    version: EXTENSION_VERSION,
    maxConcurrency: String(config.maxConcurrency || 1),
  });
  let socket;
  try {
    socket = new WebSocket(`${wsBase}/bridge/ws?${qs.toString()}`);
  } catch (err) {
    wsFailures += 1;
    setStatus({ state: 'error', transport: 'none', lastError: 'WebSocket 创建失败' });
    scheduleReconnect(3000);
    return;
  }
  ws = socket;
  let authFailed = false;

  socket.onopen = () => {
    if (ws !== socket) return;
    wsLastPongAt = Date.now();
    try {
      socket.send(JSON.stringify({
        type: 'auth',
        protocolVersion: PROTOCOL_VERSION,
        token: config.token || '',
        clientId,
        name: config.instanceName,
        version: EXTENSION_VERSION,
        capabilities: CAPABILITIES,
        maxConcurrency: config.maxConcurrency,
      }));
    } catch { /* ignore */ }
    wsHeartbeatTimer = setInterval(() => {
      if (ws === socket && socket.readyState === WebSocket.OPEN) {
        if (wsLastPongAt && Date.now() - wsLastPongAt > 55000) {
          try { socket.close(4000, 'pong timeout'); } catch { /* ignore */ }
          return;
        }
        try {
          socket.send(JSON.stringify({
            type: 'ping',
            protocolVersion: PROTOCOL_VERSION,
            name: config.instanceName,
            version: EXTENSION_VERSION,
            capabilities: CAPABILITIES,
            maxConcurrency: config.maxConcurrency,
          }));
        } catch { /* ignore */ }
      }
    }, 20000);
  };

  socket.onmessage = (event) => {
    wsLastPongAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg && msg.type === 'welcome') {
      wsFailures = 0;
      setStatus({
        state: 'connected',
        transport: 'ws',
        lastError: '',
        lastConnectedAt: Date.now(),
      });
    } else if (msg && msg.type === 'error' && msg.errorCode === 'UNAUTHORIZED') {
      authFailed = true;
      setStatus({
        state: 'error',
        transport: 'none',
        lastError: '扩展 Token 无效或已被撤销，请点击上方「一键连接本地工作台」或核对 data/tokens.json 中的 extensionToken',
      });
    } else if (msg && msg.type === 'task' && msg.task) {
      void executeAndReportTask(msg.task, 'ws');
    } else if (msg && msg.type === 'cancel' && msg.taskId) {
      const tid = String(msg.taskId);
      const ctrl = runningTasks.get(tid);
      if (ctrl) {
        try { ctrl.abort(); } catch { /* ignore */ }
      } else {
        // 任务在本地已结束或尚未启动：直接发送 cancel_ack 释放服务端槽位
        void sendCancelAck(tid, 'ws', true);
      }
    }
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    wsFailures += 1;
  };

  socket.onclose = (ev) => {
    if (ws !== socket) return;
    ws = null;
    if (wsHeartbeatTimer) {
      clearInterval(wsHeartbeatTimer);
      wsHeartbeatTimer = null;
    }
    if (authFailed || ev?.code === 4001) {
      if (runtimeStatus.state !== 'error') {
        setStatus({
          state: 'error',
          transport: 'none',
          lastError: '扩展 Token 无效或已被撤销，请点击上方「一键连接本地工作台」或核对 data/tokens.json 中的 extensionToken',
        });
      }
      return;
    }
    if (runtimeStatus.state !== 'paused') {
      setStatus({
        state: 'disconnected',
        transport: 'none',
        lastError: wsFailures >= 3 ? 'WebSocket 不可用，切换 HTTP 长轮询重试' : '连接已断开，等待自动重连',
      });
      scheduleReconnect(wsFailures >= 3 ? 1500 : 4000);
    }
  };
}

async function startHttpPolling(config, clientId) {
  stopConnections();
  pollingActive = true;
  const pollingStartedAt = Date.now();
  setStatus({ state: 'connecting', transport: 'http', lastError: '' });

  while (pollingActive) {
    // 每 60s 尝试切回 WebSocket（无在途任务时）
    if (Date.now() - pollingStartedAt >= 60000 && inFlightCount === 0) {
      pollingActive = false;
      wsFailures = 0;
      scheduleReconnect(500);
      return;
    }
    const latest = await getConfig();
    if (!latest.config.enabled) {
      pollingActive = false;
      setStatus({ state: 'paused', transport: 'none', lastError: '' });
      return;
    }
    const controller = new AbortController();
    pollAbortController = controller;
    try {
      const resp = await fetch(`${latest.config.serverUrl}/bridge/poll`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${latest.config.token || ''}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          clientId,
          name: latest.config.instanceName,
          version: EXTENSION_VERSION,
          capabilities: CAPABILITIES,
          maxConcurrency: latest.config.maxConcurrency,
          waitSeconds: 20,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        setStatus({
          state: 'error',
          transport: 'http',
          lastError: `HTTP ${resp.status}${text ? ': ' + text.slice(0, 120) : ''}`,
        });
        await sleep(4000);
        continue;
      }
      const data = await resp.json();
      setStatus({
        state: 'connected',
        transport: 'http',
        lastError: '',
        lastConnectedAt: Date.now(),
      });
      if (data && Array.isArray(data.cancelTaskIds)) {
        for (const cancelTid of data.cancelTaskIds) {
          const ctrl = runningTasks.get(String(cancelTid));
          if (ctrl) {
            try { ctrl.abort(); } catch { /* ignore */ }
          } else {
            // 若该任务在本地已清理完毕，立即补发 cancel_ack 释放服务端槽位
            void sendCancelAck(String(cancelTid), 'http', true);
          }
        }
      }
      if (data && data.task) {
        void executeAndReportTask(data.task, 'http');
      }
    } catch (err) {
      if (!pollingActive) return;
      setStatus({
        state: 'disconnected',
        transport: 'http',
        lastError: err && err.name === 'AbortError' ? '' : '无法连接本地桥接服务，等待重连',
      });
      await sleep(4000);
    }
  }
}

async function sendCancelAck(taskId, preferredTransport, cleanedUp = true, reason = '') {
  if (!taskId) return;
  const { config, clientId } = await getConfig();
  const envelope = {
    type: 'cancel_ack',
    protocolVersion: PROTOCOL_VERSION,
    clientId,
    taskId,
    cleanedUp: Boolean(cleanedUp),
    reason: String(reason || ''),
  };
  if (preferredTransport === 'ws' && ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(envelope));
      return;
    } catch { /* fallback to HTTP */ }
  }
  try {
    await fetch(`${config.serverUrl}/bridge/cancel-ack`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.token || ''}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(envelope),
    });
  } catch { /* ignore */ }
}

async function sendTaskResult(resultPayload, preferredTransport) {
  const { config, clientId } = await getConfig();
  const envelope = {
    type: 'result',
    protocolVersion: PROTOCOL_VERSION,
    clientId,
    ...resultPayload,
  };
  if (preferredTransport === 'ws' && ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(envelope));
      return;
    } catch { /* fallback to HTTP POST /bridge/result */ }
  }
  const backoffs = [0, 400, 1200];
  let lastErr = null;
  for (let i = 0; i < backoffs.length; i += 1) {
    if (backoffs[i] > 0) await sleep(backoffs[i]);
    try {
      const resp = await fetch(`${config.serverUrl}/bridge/result`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${config.token || ''}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(envelope),
      });
      if (resp.ok || resp.status < 500) return;
      lastErr = new Error(`HTTP ${resp.status}`);
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
}

// ============================================================
// 无感任务执行器
// ============================================================

function sleep(ms, signal = null) {
  return new Promise(resolve => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForTabComplete(tabId, timeoutMs = 25000, abortSignal = null) {
  return new Promise((resolve, reject) => {
    if (abortSignal && abortSignal.aborted) {
      reject(new Error('任务已取消'));
      return;
    }
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(pollTimer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      fn(arg);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error('页面加载超时'));
    }, Math.max(200, Number(timeoutMs) || 25000));
    const onAbort = () => finish(reject, new Error('任务已取消'));
    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') {
        finish(resolve);
      }
    };
    const onRemoved = (removedId) => {
      if (removedId === tabId) {
        finish(reject, new Error('临时标签页在加载完成前被关闭'));
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

    const checkOnce = () => {
      chrome.tabs.get(tabId).then(tab => {
        if (tab && tab.status === 'complete') {
          finish(resolve);
        }
      }).catch(() => {});
    };
    checkOnce();
    // 兜底轻量轮询，防止后台/about:blank 标签页错过 onUpdated complete 事件
    const pollTimer = setInterval(checkOnce, 400);
  });
}

// ============================================================
// Frame 注册表与按 tab/frame 定向路由（主子 Frame 去重 + 跨域白名单校验）
// ============================================================

const frameRegistry = new Map(); // tabId -> Map<frameId, FrameInfo>

function recordFrameHello(tabId, frameId, meta) {
  if (!tabId || frameId === undefined || frameId === null) return;
  let tabMap = frameRegistry.get(tabId);
  if (!tabMap) {
    tabMap = new Map();
    frameRegistry.set(tabId, tabMap);
  }
  tabMap.set(frameId, {
    frameId,
    url: String(meta?.url || ''),
    origin: String(meta?.origin || ''),
    isTop: Boolean(meta?.isTop || frameId === 0),
    framePath: String(meta?.framePath || (frameId === 0 ? 'top' : `frame:${frameId}`)),
    frameName: String(meta?.frameName || ''),
    docGen: String(meta?.docGen || ''),
    lastSeen: Date.now(),
  });
}

chrome.tabs.onRemoved.addListener((removedTabId) => {
  frameRegistry.delete(removedTabId);
});

function classifyErrorCategory(errorCode) {
  const code = String(errorCode || '').toUpperCase();
  if (code === 'NOT_FOUND' || code === 'MULTIPLE_ELEMENTS' || code === 'STALE_ELEMENT') return 'locator';
  if (code === 'TIMEOUT') return 'timeout';
  if (code === 'CANCELLED') return 'cancellation';
  if (code === 'OUTCOME_UNKNOWN' || code === 'CANCEL_UNCONFIRMED') return 'unknown';
  if (code === 'DOMAIN_BLOCKED' || code === 'CAPABILITY_DISABLED' || code === 'PERMISSION_DENIED') return 'security';
  if (code === 'INVALID_STEP' || code === 'INVALID_FLOW' || code === 'INVALID_URL' || code === 'SCHEMA_ERROR') return 'validation';
  if (code === 'CLIENT_DISCONNECTED' || code === 'NO_TARGET_TAB') return 'transport';
  return 'runtime';
}

function isFrameUrlAuthorized(frameUrl, config, bypassDomainCheck) {
  const raw = String(frameUrl || '').trim();
  if (!raw || raw === 'about:blank' || raw === 'about:srcdoc') {
    // about:blank / about:srcdoc 继承已授权宿主标签页权限
    return { ok: true, inherited: true };
  }
  if (bypassDomainCheck) {
    return { ok: /^https?:\/\//i.test(raw) };
  }
  return isDomainAllowed(raw, config);
}

function withAbortTimeout(promise, timeoutMs = 8000, abortSignal = null, timeoutMsg = '操作超时') {
  return new Promise((resolve, reject) => {
    if (abortSignal && abortSignal.aborted) {
      reject(new Error('任务已取消'));
      return;
    }
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      fn(arg);
    };
    const timer = setTimeout(() => done(reject, new Error(timeoutMsg)), Math.max(300, Number(timeoutMs) || 8000));
    const onAbort = () => done(reject, new Error('任务已取消'));
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(v => done(resolve, v), e => done(reject, e));
  });
}

async function waitForTabUrlCommitted(tabId, maxWaitMs = 1800, abortSignal = null) {
  const endAt = Date.now() + Math.max(100, maxWaitMs);
  while (Date.now() < endAt) {
    if (abortSignal && abortSignal.aborted) throw new Error('任务已取消');
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return null;
    if (t.url && t.url.length > 0) return t;
    await sleep(Math.min(100, Math.max(0, endAt - Date.now())), abortSignal);
  }
  return await chrome.tabs.get(tabId).catch(() => null);
}

async function discoverTabFrames(tabId, config, bypassDomainCheck = false, abortSignal = null) {
  let results = [];
  try {
    results = await withAbortTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        injectImmediately: true,
        func: () => ({ url: String(location.href || ''), origin: String(location.origin || ''), isTop: window === window.top, frameName: String(window.name || ''), docGen: window.__BB_FRAME_META__?.docGen || '' }),
      }),
      6000,
      abortSignal,
      '探测页面 Frame 超时'
    );
  } catch (err) {
    if (abortSignal && abortSignal.aborted) throw err;
    results = [{ frameId: 0, result: { url: '', origin: '', isTop: true, framePath: 'top', frameName: '', docGen: '' } }];
  }

  const authorized = [];
  const blocked = [];
  const tabMap = new Map();
  for (const r of results || []) {
    const fid = Number(r.frameId || 0);
    const meta = r.result || {};
    const info = {
      frameId: fid,
      url: String(meta.url || ''),
      origin: String(meta.origin || ''),
      isTop: Boolean(meta.isTop || fid === 0),
      framePath: String(meta.framePath || (fid === 0 ? 'top' : `frame:${fid}`)),
      frameName: String(meta.frameName || ''),
      docGen: String(meta.docGen || ''),
      lastSeen: Date.now(),
    };
    tabMap.set(fid, info);
    const check = isFrameUrlAuthorized(info.url, config, bypassDomainCheck);
    if (check.ok) {
      authorized.push(info);
    } else {
      blocked.push({ frameId: fid, url: info.url, reason: check.error || 'DOMAIN_BLOCKED' });
    }
  }
  frameRegistry.set(tabId, tabMap);
  // 保证顶层 frameId=0 排在首位，其余按 frameId 升序
  authorized.sort((a, b) => a.frameId - b.frameId);
  if (authorized.length) {
    await withAbortTimeout(
      chrome.scripting.executeScript({
        target: { tabId, frameIds: authorized.map(fr => fr.frameId) },
        injectImmediately: true,
        files: ['i18n.js', 'content.js'],
      }),
      6000,
      abortSignal,
      '向授权 Frame 注入脚本超时'
    ).catch((err) => {
      if (abortSignal && abortSignal.aborted) throw err;
    });
  }
  return { authorized, blocked };
}

const SINGLE_ACTION_STEP_TYPES = new Set([
  'click', 'input', 'hover', 'select', 'date', 'press', 'set_checkbox',
  'drag_drop', 'set_attribute', 'get_bounding', 'upload_file', 'get_element', 'get_related_element',
]);

async function resolveFrameForStep(tabId, step, config, bypassDomainCheck, deadlineAt, abortSignal) {
  // 1. 若引用了带 frameId 的动态 WebElement/parent 句柄或步骤显式指定了 frameId，二次校验授权与 docGen
  const explicitFrame = typeof step._resolvedFrameId === 'number'
    ? step._resolvedFrameId
    : (step.frameId !== undefined && step.frameId !== null && step.frameId !== '' ? Number(step.frameId) : null);
  if (explicitFrame !== null && Number.isInteger(explicitFrame) && explicitFrame >= 0) {
    const current = await discoverTabFrames(tabId, config, bypassDomainCheck, abortSignal);
    const hit = current.authorized.find(fr => fr.frameId === explicitFrame);
    if (!hit) return { ok: false, errorCode: current.blocked.some(fr => fr.frameId === explicitFrame) ? 'DOMAIN_BLOCKED' : 'NOT_FOUND', errorCategory: 'security', error: '目标 Frame 当前不可用或未在白名单中' };
    if (step._resolvedDocGen && hit.docGen && String(step._resolvedDocGen) !== hit.docGen) return { ok: false, errorCode: 'STALE_ELEMENT', errorCategory: 'locator', error: '页面已重载，元素句柄已失效' };
    return { ok: true, frameId: explicitFrame, framePath: step._resolvedFramePath || hit.framePath, docGen: hit.docGen || '', frameScoped: true };
  }

  const isNonElementScroll = step.type === 'scroll' && step.scrollMode && step.scrollMode !== 'element' && !String(step.scrollMode).startsWith('container_');
  const sels = isNonElementScroll
    ? []
    : (step.type === 'scroll' && String(step.scrollMode || '').startsWith('container_') && (Array.isArray(step.containerSelectors) && step.containerSelectors.length ? step.containerSelectors : (step.containerSelector ? [step.containerSelector] : null)))
      || (Array.isArray(step.selectors) && step.selectors.length ? step.selectors : (step.selector ? [step.selector] : []));
  const hasLocator = !isNonElementScroll && Boolean(sels.length || (step.attrRules && Array.isArray(step.attrRules.attrs) && step.attrRules.attrs.some(a => a && a.enabled)));

  const fUrl = String(step.frameUrl || '').trim().toLowerCase();
  const fName = String(step.frameName || '').trim().toLowerCase();
  const fPath = String(step.framePath || '').trim().toLowerCase();
  const hasFrameFilter = Boolean(fUrl || fName || fPath);
  const probeLimit = Math.min(deadlineAt, Date.now() + Math.max(800, Math.min(Number(step.timeoutMs) || 6000, 15000)));

  let discovered = await discoverTabFrames(tabId, config, bypassDomainCheck, abortSignal);
  let authorized = discovered.authorized;
  let blocked = discovered.blocked;
  if (!authorized.length) {
    return { ok: false, errorCode: 'DOMAIN_BLOCKED', errorCategory: 'security', error: '目标标签页所有 Frame 均未在允许白名单中' };
  }

  const filterPool = (list) => {
    if (!hasFrameFilter) return list;
    return list.filter(fr => {
      if (fUrl && !fr.url.toLowerCase().includes(fUrl)) return false;
      if (fName && fr.frameName.toLowerCase() !== fName) return false;
      if (fPath && !fr.framePath.toLowerCase().includes(fPath)) return false;
      return true;
    });
  };

  // 3. 若步骤显式按 frameUrl / frameName / framePath 过滤目标 Frame，支持等待懒加载 iframe 出现
  let pool = filterPool(authorized);
  while (hasFrameFilter && !pool.length) {
    if (abortSignal && abortSignal.aborted) {
      return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '流程已被用户手动停止' };
    }
    const remWaitFrame = probeLimit - Date.now();
    if (remWaitFrame <= 0) {
      return {
        ok: false,
        errorCode: 'FRAME_NOT_FOUND',
        errorCategory: 'locator',
        error: `未找到匹配的 Frame（frameUrl=${step.frameUrl || ''}, frameName=${step.frameName || ''}, framePath=${step.framePath || ''}）`,
      };
    }
    await sleep(Math.min(240, remWaitFrame), abortSignal);
    discovered = await discoverTabFrames(tabId, config, bypassDomainCheck, abortSignal);
    authorized = discovered.authorized;
    blocked = discovered.blocked;
    pool = filterPool(authorized);
  }
  if (hasFrameFilter && pool.length === 1) {
    return { ok: true, frameId: pool[0].frameId, framePath: pool[0].framePath, docGen: pool[0].docGen || '', frameScoped: true };
  }

  // 4. 仅顶层单 Frame 或无需定位器的步骤（如 wait / scroll top）直接发往顶层 Frame 0
  if (pool.length === 1 || !hasLocator) {
    return { ok: true, frameId: pool[0].frameId, framePath: pool[0].framePath, docGen: pool[0].docGen || '', frameScoped: true };
  }

  // 5. 多 Frame 场景：逐 Frame 精准探测（frameScoped: true 彻底消除主子 Frame 重复计数）
  const isSingleAction = SINGLE_ACTION_STEP_TYPES.has(step.type) || (step.type === 'scroll' && hasLocator);
  let lastAllCandidates = [];

  while (true) {
    if (abortSignal && abortSignal.aborted) {
      return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '流程已被用户手动停止' };
    }
    const probeResults = await Promise.all(
      pool.map(async (fr) => {
        try {
          const resp = await withAbortTimeout(
            chrome.tabs.sendMessage(
              tabId,
              {
                type: 'bridge:probeLocator',
                selectors: sels,
                attrRules: step.attrRules || null,
                frameScoped: true,
              },
              { frameId: fr.frameId }
            ),
            Math.min(4000, Math.max(500, probeLimit - Date.now())),
            abortSignal,
            'Frame 探测超时'
          );
          return { frame: fr, resp };
        } catch (err) {
          if (abortSignal && abortSignal.aborted) throw err;
          return { frame: fr, resp: null };
        }
      })
    );

    const matchedFrames = [];
    const allCandidates = [];
    let totalMatches = 0;
    for (const item of probeResults) {
      const r = item.resp;
      if (!r || !r.ok) continue;
      const cnt = Number(r.matchedCount || 0);
      if (Array.isArray(r.candidates)) {
        for (const c of r.candidates) {
          allCandidates.push({
            ...c,
            frameId: item.frame.frameId,
            framePath: r.framePath || item.frame.framePath,
          });
        }
      }
      if (cnt > 0) {
        totalMatches += cnt;
        matchedFrames.push({
          frameId: item.frame.frameId,
          framePath: r.framePath || item.frame.framePath,
          docGen: r.docGen || item.frame.docGen,
          matchedCount: cnt,
          usedSelector: r.usedSelector || '',
          samples: r.samples || [],
        });
      }
    }
    lastAllCandidates = allCandidates;

    if (matchedFrames.length > 0) {
      if (isSingleAction && totalMatches > 1) {
        return {
          ok: false,
          errorCode: 'MULTIPLE_ELEMENTS',
          errorCategory: 'locator',
          locatorPolicy: 'single_action',
          matchedCount: totalMatches,
          candidates: allCandidates,
          rejectReason: matchedFrames.length > 1 ? 'AMBIGUOUS_ACROSS_FRAMES' : 'AMBIGUOUS_MULTIPLE_MATCHES',
          error: matchedFrames.length > 1
            ? `跨 ${matchedFrames.length} 个 Frame 共匹配到 ${totalMatches} 个候选元素（要求唯一命中 1 个），请指定 frameName/frameUrl 或细化选择器`
            : `匹配到 ${totalMatches} 个元素（要求唯一命中 1 个），请编辑元素定位使其唯一`,
        };
      }
      const chosen = matchedFrames[0];
      return {
        ok: true,
        frameId: chosen.frameId,
        framePath: chosen.framePath,
        docGen: chosen.docGen,
        frameScoped: true,
      };
    }

    // wait_hidden 若未配置 waitAppearFirstMs，所有 Frame 均不可见时直接交由首帧返回；配置了则持续探测直至元素出现或超时
    const rem = probeLimit - Date.now();
    if (rem <= 0 || (step.type === 'wait_hidden' && !(Number(step.waitAppearFirstMs) > 0))) break;
    await sleep(Math.min(200, rem), abortSignal);
  }

  // 若全部授权 Frame 都未命中，wait_for/wait_hidden/check_condition 仍交给首帧处理 onTimeout/not_exists 语义
  if (step.type === 'wait_for' || step.type === 'wait_hidden' || step.type === '__check_condition') {
    return { ok: true, frameId: pool[0].frameId, framePath: pool[0].framePath, docGen: pool[0].docGen || '', frameScoped: true };
  }
  const blockedHint = blocked.length ? `（另有 ${blocked.length} 个未在白名单中的跨域 iframe 已跳过）` : '';
  return {
    ok: false,
    errorCode: 'NOT_FOUND',
    errorCategory: 'locator',
    locatorPolicy: isSingleAction ? 'single_action' : 'collection',
    matchedCount: 0,
    candidates: lastAllCandidates,
    rejectReason: 'NO_MATCH',
    error: `未在任何已授权 Frame 中找到目标元素: ${sels.join(', ')}${blockedHint}`,
  };
}

async function openSilentTab(url, mode) {
  if (mode === 'minimized_window') {
    const win = await chrome.windows.create({
      url,
      focused: false,
      state: 'minimized',
    });
    const tab = (win.tabs && win.tabs[0]) || null;
    if (!tab || !tab.id) throw new Error('未能创建最小化窗口标签页');
    await trackResource('window', win.id);
    await trackResource('tab', tab.id);
    return { tabId: tab.id, windowId: win.id };
  }
  if (mode === 'unfocused_window') {
    const win = await chrome.windows.create({
      url,
      focused: false,
      width: 1280,
      height: 900,
    });
    const tab = (win.tabs && win.tabs[0]) || null;
    if (!tab || !tab.id) throw new Error('未能创建后台窗口标签页');
    await trackResource('window', win.id);
    await trackResource('tab', tab.id);
    return { tabId: tab.id, windowId: win.id };
  }
  // 默认：后台静默标签页（不切换当前页、不抢焦点）
  const tab = await chrome.tabs.create({ url, active: false });
  if (!tab || !tab.id) throw new Error('未能创建后台标签页');
  await trackResource('tab', tab.id);
  return { tabId: tab.id, windowId: null };
}

async function closeSilentTab(handle) {
  if (!handle) return;
  if (handle.windowId) {
    try { await chrome.windows.remove(handle.windowId); } catch { /* ignore */ }
    await untrackResource('window', handle.windowId);
  } else if (handle.tabId) {
    try { await chrome.tabs.remove(handle.tabId); } catch { /* ignore */ }
  }
  if (handle.tabId) {
    await untrackResource('tab', handle.tabId);
  }
}

async function ensureContentInjected(tabId, { timeoutMs = 8000, abortSignal = null } = {}) {
  // 对新建 about:blank 弹窗等待极短时间（最多 400ms）让 document.write 完成，并使用 injectImmediately: true 防止 Chromium 等待 document_idle 永不返回
  await waitForTabUrlCommitted(tabId, Math.min(400, timeoutMs), abortSignal).catch(() => {});
  try {
    await withAbortTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        injectImmediately: true,
        files: ['i18n.js', 'content.js'],
      }),
      timeoutMs,
      abortSignal,
      '向页面注入脚本超时'
    );
  } catch (err) {
    if (abortSignal && abortSignal.aborted) throw err;
    await withAbortTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        injectImmediately: true,
        files: ['i18n.js', 'content.js'],
      }),
      Math.min(5000, timeoutMs),
      abortSignal,
      '向顶层页面注入脚本超时'
    );
  }
}

// 在页面主世界（MAIN）中直接提取 ECharts / Chart.js / Highcharts / SVG 原始图表数据（支持指定 frameId）
async function extractChartInMainWorld(tabId, selectors, frameId = 0) {
  const selList = Array.isArray(selectors) ? selectors : (selectors ? [selectors] : []);
  if (!selList.length) return { ok: false, data: null, usedSelector: '', matchedCount: 0 };
  try {
    const target = Number.isInteger(frameId) && frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };
    const results = await chrome.scripting.executeScript({
      target,
      world: 'MAIN',
      args: [selList],
      func: (candidates) => {
        const findEl = (sel) => {
          const s = String(sel || '').trim();
          if (!s) return [];
          if (s.startsWith('xpath=') || s.startsWith('//') || s.startsWith('/') || s.startsWith('(')) {
            const expr = s.replace(/^xpath=/i, '').trim();
            const out = [];
            try {
              const snap = document.evaluate(expr, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
              for (let i = 0; i < snap.snapshotLength; i += 1) {
                const n = snap.snapshotItem(i);
                if (n && n.nodeType === 1) out.push(n);
              }
            } catch {}
            return out;
          }
          try { return Array.from(document.querySelectorAll(s)); } catch { return []; }
        };

        let el = null;
        let usedSelector = '';
        let matchedCount = 0;
        for (const s of candidates) {
          const hits = findEl(s);
          if (hits.length) {
            el = hits[0];
            usedSelector = s;
            matchedCount = hits.length;
            break;
          }
        }
        if (!el) return { ok: false, data: null, usedSelector: '', matchedCount: 0 };

        const safeClone = (val) => {
          try { return JSON.parse(JSON.stringify(val)); } catch { return null; }
        };

        // 1. ECharts（支持直接命中容器或内部 canvas）
        const ecContainer = el.hasAttribute('_echarts_instance_')
          ? el
          : (el.closest?.('[_echarts_instance_]') || el.querySelector?.('[_echarts_instance_]') || el);
        let ecInst = null;
        if (window.echarts && typeof window.echarts.getInstanceByDom === 'function') {
          try { ecInst = window.echarts.getInstanceByDom(ecContainer); } catch {}
        }
        if (!ecInst && ecContainer && ecContainer.__echarts_instance__) {
          ecInst = ecContainer.__echarts_instance__;
        }
        if (ecInst && typeof ecInst.getOption === 'function') {
          try {
            const opt = ecInst.getOption() || {};
            const xAxisArr = Array.isArray(opt.xAxis) ? opt.xAxis : (opt.xAxis ? [opt.xAxis] : []);
            const yAxisArr = Array.isArray(opt.yAxis) ? opt.yAxis : (opt.yAxis ? [opt.yAxis] : []);
            const seriesArr = Array.isArray(opt.series) ? opt.series : [];
            const titleArr = Array.isArray(opt.title) ? opt.title : (opt.title ? [opt.title] : []);
            return {
              ok: true,
              usedSelector,
              matchedCount,
              data: {
                library: 'echarts',
                title: titleArr.map(t => t && t.text).filter(Boolean).join(' / '),
                xAxis: safeClone(xAxisArr.map(ax => ax && ax.data).filter(Boolean)),
                yAxis: safeClone(yAxisArr.map(ax => ax && ax.data).filter(Boolean)),
                series: safeClone(seriesArr.map(s => ({
                  name: s.name || '',
                  type: s.type || '',
                  data: s.data || [],
                }))),
              },
            };
          } catch {}
        }

        // 2. Chart.js
        const canvas = el.tagName === 'CANVAS' ? el : el.querySelector?.('canvas');
        if (canvas && window.Chart && typeof window.Chart.getChart === 'function') {
          try {
            const ch = window.Chart.getChart(canvas);
            if (ch && ch.data) {
              return {
                ok: true,
                usedSelector,
                matchedCount,
                data: {
                  library: 'chartjs',
                  labels: safeClone(ch.data.labels || []),
                  datasets: safeClone((ch.data.datasets || []).map(ds => ({
                    label: ds.label || '',
                    type: ds.type || ch.config?.type || '',
                    data: ds.data || [],
                  }))),
                },
              };
            }
          } catch {}
        }

        // 3. Highcharts
        if (window.Highcharts && Array.isArray(window.Highcharts.charts)) {
          const hc = window.Highcharts.charts.find(c => c && c.renderTo && (c.renderTo === el || c.renderTo.contains(el) || el.contains(c.renderTo)));
          if (hc) {
            return {
              ok: true,
              usedSelector,
              matchedCount,
              data: {
                library: 'highcharts',
                title: hc.title?.textStr || '',
                categories: safeClone((hc.xAxis || []).map(a => a.categories).filter(Boolean)),
                series: safeClone((hc.series || []).map(s => ({
                  name: s.name || '',
                  type: s.type || '',
                  data: (s.data || []).map(pt => ({ name: pt.name, x: pt.x, y: pt.y })),
                }))),
              },
            };
          }
        }

        // 4. SVG 图表兜底
        const svg = el.tagName.toLowerCase() === 'svg' ? el : el.querySelector?.('svg');
        if (svg) {
          const texts = Array.from(svg.querySelectorAll('text')).map(n => (n.textContent || '').trim()).filter(Boolean);
          return { ok: true, usedSelector, matchedCount, data: { library: 'svg', texts } };
        }

        return { ok: true, usedSelector, matchedCount, data: { library: 'unknown', text: (el.innerText || '').trim().slice(0, 500) } };
      },
    });
    return (results && results[0] && results[0].result) || { ok: false, data: null, usedSelector: '', matchedCount: 0 };
  } catch (err) {
    return { ok: false, data: null, usedSelector: '', matchedCount: 0, error: String(err) };
  }
}

async function runReplayAcrossTabs(payload, initialHandle, config, safeTimeout, bypassDomainCheck, started, clientId, abortSignal = null, taskId = '') {
  const hasTotalLimit = Number(safeTimeout) > 0;
  const getRemaining = () => (hasTotalLimit ? (safeTimeout - (Date.now() - started)) : Number.POSITIVE_INFINITY);
  const capByTotal = (ms) => {
    const rem = getRemaining();
    return Number.isFinite(rem) ? Math.min(ms, Math.max(0, rem)) : ms;
  };
  const getStepDeadline = (ms) => Date.now() + Math.max(500, capByTotal(ms));
  const deadlineAt = hasTotalLimit ? (started + safeTimeout) : (Date.now() + 86400000);

  // 统一网页加载超时策略（timeoutSec + onTimeout: 'error' | 'stop_load'，严格区分取消信号）
  const waitPageLoadWithPolicy = async (tabId, { timeoutSec = 20, onTimeout = 'error', actionLabel = '网页加载' } = {}) => {
    const safeSec = Math.max(1, Math.min(300, Number(timeoutSec) || 20));
    const limitMs = capByTotal(safeSec * 1000);
    if (limitMs <= 0) {
      return { ok: false, errorCode: 'TIMEOUT', error: `${actionLabel}前任务总超时（超过 ${safeTimeout}ms）` };
    }
    try {
      await waitForTabComplete(tabId, limitMs, abortSignal);
      return { ok: true, warning: '' };
    } catch (err) {
      if (abortSignal && abortSignal.aborted) {
        return { ok: false, cancelled: true, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
      }
      if (hasTotalLimit && getRemaining() <= 0) {
        return { ok: false, errorCode: 'TIMEOUT', error: `${actionLabel}时任务总超时（超过 ${safeTimeout}ms）` };
      }
      if (onTimeout === 'stop_load') {
        try {
          await chrome.scripting.executeScript({
            target: { tabId },
            func: () => { try { window.stop(); } catch { /* ignore */ } },
          });
          return { ok: true, warning: `${actionLabel}超过 ${safeSec}s，已停止加载并继续` };
        } catch (stopErr) {
          return { ok: true, warning: `${actionLabel}超过 ${safeSec}s（尝试停止加载未生效：${stopErr && stopErr.message ? stopErr.message : String(stopErr)}），继续执行` };
        }
      }
      return { ok: false, errorCode: 'TIMEOUT', error: `${actionLabel}超时（超过 ${safeSec} 秒）` };
    }
  };
  const taskTabs = initialHandle && initialHandle.tabId ? [initialHandle.tabId] : [];
  const createdChildTabIds = new Set();
  const createdChildWindowIds = new Set();
  let activeIndex = taskTabs.length ? 0 : -1;
  const browserHandles = new Map(); // varName -> tabId (WebBrowser 网页对象句柄池)

  const onTaskAbortNotifyFrames = () => {
    if (!taskId) return;
    for (const tid of taskTabs) {
      const fMap = frameRegistry.get(tid);
      if (fMap && fMap.size) {
        for (const fid of fMap.keys()) {
          chrome.tabs.sendMessage(tid, { type: 'bridge:cancelTask', taskId }, { frameId: fid }).catch(() => {});
        }
      } else {
        chrome.tabs.sendMessage(tid, { type: 'bridge:cancelTask', taskId }).catch(() => {});
      }
    }
  };
  if (abortSignal) {
    abortSignal.addEventListener('abort', onTaskAbortNotifyFrames, { once: true });
  }

  let lastInteractionAt = 0;
  const onChildTabCreated = (tab) => {
    if (!tab || !tab.id) return;
    const fromKnownOpener = Boolean(tab.openerTabId && taskTabs.includes(tab.openerTabId));
    // 后台标签页触发 window.open('about:blank') 时，Chromium 可能将 openerTabId 指向当前前台标签页而非后台源标签页
    const urlStr = String(tab.pendingUrl || tab.url || '');
    const isRecentPopup = (Date.now() - lastInteractionAt < 4000)
      && (!urlStr || urlStr === 'about:blank' || urlStr === 'about:srcdoc' || /^https?:\/\//i.test(urlStr));
    if (fromKnownOpener || isRecentPopup) {
      if (!taskTabs.includes(tab.id)) {
        taskTabs.push(tab.id);
        createdChildTabIds.add(tab.id);
        void trackResource('tab', tab.id);
      }
    }
  };

  const onManagedTabRemoved = (removedTabId) => {
    const idx = taskTabs.indexOf(removedTabId);
    if (idx >= 0) {
      taskTabs.splice(idx, 1);
      if (activeIndex >= taskTabs.length) {
        activeIndex = taskTabs.length - 1;
      } else if (idx < activeIndex) {
        activeIndex = Math.max(0, activeIndex - 1);
      }
    }
    createdChildTabIds.delete(removedTabId);
    for (const [bName, tid] of [...browserHandles.entries()]) {
      if (tid === removedTabId) {
        browserHandles.delete(bName);
      }
    }
  };

  chrome.tabs.onCreated.addListener(onChildTabCreated);
  chrome.tabs.onRemoved.addListener(onManagedTabRemoved);

  const checkUrlAllowed = (rawUrl) => {
    if (bypassDomainCheck) {
      try {
        const u = new URL(rawUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return { ok: false, code: 'INVALID_URL', error: '仅支持 http:// 与 https:// 网页地址' };
        }
        return { ok: true, url: u };
      } catch {
        return { ok: false, code: 'INVALID_URL', error: '目标 URL 格式无效' };
      }
    }
    return isDomainAllowed(rawUrl, config);
  };

  const resolveVarExpr = (rawExpr, vars) => {
    const expr = String(rawExpr || '').trim();
    if (!expr) return { found: false, value: undefined };
    if (Object.prototype.hasOwnProperty.call(vars, expr)) {
      return { found: true, value: vars[expr] };
    }
    // 支持 var.prop / var[0] / var[-1] / list.length / str.trim 等快捷属性访问
    const tokens = [];
    const re = /^([A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5]*)|\.([A-Za-z_][A-Za-z0-9_]*)|\[(-?\d+)\]/g;
    let matchedLen = 0;
    let m;
    while ((m = re.exec(expr)) !== null) {
      if (m.index !== matchedLen) break;
      matchedLen = re.lastIndex;
      if (m[1] !== undefined) tokens.push({ kind: 'root', key: m[1] });
      else if (m[2] !== undefined) tokens.push({ kind: 'prop', key: m[2] });
      else if (m[3] !== undefined) tokens.push({ kind: 'idx', idx: Number(m[3]) });
    }
    if (matchedLen !== expr.length || !tokens.length || tokens[0].kind !== 'root') {
      return { found: false, value: undefined };
    }
    const rootKey = tokens[0].key;
    if (!Object.prototype.hasOwnProperty.call(vars, rootKey)) {
      return { found: false, value: undefined };
    }
    let cur = vars[rootKey];
    for (let tIdx = 1; tIdx < tokens.length; tIdx += 1) {
      const tk = tokens[tIdx];
      if (cur === null || cur === undefined) return { found: true, value: '' };
      if (tk.kind === 'idx') {
        if (Array.isArray(cur) || typeof cur === 'string') {
          const i = tk.idx < 0 ? cur.length + tk.idx : tk.idx;
          cur = cur[i];
        } else {
          return { found: true, value: '' };
        }
      } else {
        const prop = tk.key;
        if (prop === 'length' && (Array.isArray(cur) || typeof cur === 'string')) {
          cur = cur.length;
        } else if (prop === 'trim' && typeof cur === 'string') {
          cur = cur.trim();
        } else if (typeof cur === 'object' && prop in cur) {
          cur = cur[prop];
        } else {
          return { found: true, value: '' };
        }
      }
    }
    return { found: true, value: cur };
  };

  const renderTemplate = (val, vars) => {
    if (typeof val !== 'string' || !val.includes('{{')) return val;
    return val.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (match, key) => {
      const r = resolveVarExpr(key, vars);
      if (r.found && r.value !== undefined && r.value !== null) {
        return typeof r.value === 'object' ? JSON.stringify(r.value) : String(r.value);
      }
      return match;
    });
  };

  const SKIP_TEMPLATE_KEYS = new Set([
    'type', 'id', 'elementId', '_topIndex', '_catchTopIndex', '_finallyTopIndex', '_endTopIndex',
    '_elseTopIndex', '_phase', 'loopKind', 'steps', 'trySteps', 'catchSteps', 'finallySteps',
    'branches', 'elseSteps', 'bodySteps', 'rawStep', '_resolvedFiles', 'files', 'fileBase64',
  ]);
  const resolveStepVars = (rawStep, vars) => {
    if (!rawStep || typeof rawStep !== 'object') return rawStep;
    const out = {};
    for (const [k, v] of Object.entries(rawStep)) {
      if (SKIP_TEMPLATE_KEYS.has(k)) {
        out[k] = v;
      } else if (k === 'attrRules' && v && typeof v === 'object') {
        out[k] = {
          ...v,
          ...(Array.isArray(v.attrs) ? {
            attrs: v.attrs.map(a => (a && typeof a === 'object' ? {
              ...a,
              ...(typeof a.value === 'string' ? { value: renderTemplate(a.value, vars) } : {}),
            } : a)),
          } : {}),
        };
      } else if (k === 'fields' && Array.isArray(v)) {
        out[k] = v.map(f => (f && typeof f === 'object' ? {
          ...f,
          ...(typeof f.selector === 'string' ? { selector: renderTemplate(f.selector, vars) } : {}),
          ...(Array.isArray(f.selectors) ? { selectors: f.selectors.map(s => (typeof s === 'string' ? renderTemplate(s, vars) : s)) } : {}),
          ...(typeof f.attr === 'string' ? { attr: renderTemplate(f.attr, vars) } : {}),
        } : f));
      } else if (typeof v === 'string') {
        out[k] = renderTemplate(v, vars);
      } else if (Array.isArray(v)) {
        out[k] = v.map(item => (typeof item === 'string' ? renderTemplate(item, vars) : item));
      } else if (v && typeof v === 'object' && k === 'paramOverrides') {
        const sub = {};
        for (const [pk, pv] of Object.entries(v)) {
          sub[pk] = typeof pv === 'string' ? renderTemplate(pv, vars) : pv;
        }
        out[k] = sub;
      } else {
        out[k] = v;
      }
    }
    return out;
  };

  try {
    const initialWait = Math.max(0, Math.min(20000, Number(payload.waitMs) || 0));
    if (initialWait > 0) await sleep(initialWait);

    const rawSteps = Array.isArray(payload.steps) ? payload.steps : [];
    const values = {};
    const diagnostics = {};
    const stepLog = [];
    const globalUpdates = {};
    const consumedDownloadIds = new Set();
    const ctxVars = { ...(payload.params && typeof payload.params === 'object' ? payload.params : {}) };
    const passwordValues = [];
    if (payload.paramTypes && typeof payload.paramTypes === 'object') {
      for (const [pk, pt] of Object.entries(payload.paramTypes)) {
        if (pt === 'password' && ctxVars[pk]) passwordValues.push(String(ctxVars[pk]));
      }
    }
    const maskSensitive = (str) => {
      if (typeof str !== 'string' || !passwordValues.length) return str;
      let s = str;
      for (const pw of passwordValues) {
        if (pw) s = s.split(pw).join('******');
      }
      return s;
    };
    const sanitizeForOutput = (val, seen = new WeakSet()) => {
      if (!passwordValues.length) return val;
      if (typeof val === 'string') return maskSensitive(val);
      if (!val || typeof val !== 'object') return val;
      if (seen.has(val)) return val;
      seen.add(val);
      if (Array.isArray(val)) return val.map(x => sanitizeForOutput(x, seen));
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = sanitizeForOutput(v, seen);
      }
      return out;
    };
    const updateBrowserVarMeta = (tabId, url, title) => {
      for (const [bName, tid] of browserHandles.entries()) {
        if (tid === tabId && ctxVars[bName] && ctxVars[bName].__type === 'WebBrowser') {
          if (url !== undefined) ctxVars[bName].url = url;
          if (title !== undefined) ctxVars[bName].title = title;
        }
      }
    };
    const resolveTargetTabId = (stepObj) => {
      // 若引用了带 tabId 的动态 WebElement 或父元素变量，优先路由到该句柄所在标签页（避免编辑器默认填入的 browserVar 覆盖）
      if (stepObj?.elementSource === 'var' && stepObj?.elementVar) {
        const ev = ctxVars[String(stepObj.elementVar).trim()];
        if (ev && typeof ev === 'object' && ev.__type === 'WebElement' && ev.tabId) {
          return { ok: true, tabId: ev.tabId, fromVar: stepObj.elementVar };
        }
      }
      if (stepObj?.parentVar) {
        const pv = ctxVars[String(stepObj.parentVar).trim()];
        if (pv && typeof pv === 'object' && pv.__type === 'WebElement' && pv.tabId) {
          return { ok: true, tabId: pv.tabId, fromVar: stepObj.parentVar };
        }
      }
      const bVar = String(stepObj?.browserVar || '').trim();
      if (bVar) {
        if (browserHandles.has(bVar)) {
          return { ok: true, tabId: browserHandles.get(bVar), fromVar: bVar };
        }
        const v = ctxVars[bVar];
        if (v && typeof v === 'object' && v.__type === 'WebBrowser' && v.tabId) {
          return { ok: true, tabId: v.tabId, fromVar: bVar };
        }
        return { ok: false, errorCode: 'NO_TARGET_TAB', error: `未找到网页对象变量「${bVar}」（可能尚未打开或已关闭）` };
      }
      if (activeIndex >= 0 && taskTabs[activeIndex]) {
        return { ok: true, tabId: taskTabs[activeIndex], fromVar: '' };
      }
      return { ok: false, errorCode: 'NO_TARGET_TAB', error: '尚未打开或获取任何网页，请先添加「打开网页」或「获取已打开网页」步骤' };
    };

    // 将扁平的 Try/Catch/Finally/End Try 与 IF/Else IF/Else/End IF 标记编译为结构化执行树（支持任意嵌套，保留真实 _topIndex）
    const compileFlatControlBlocks = (list) => {
      const root = [];
      const stack = [];
      const pushNode = (node) => {
        if (!stack.length) {
          root.push(node);
          return;
        }
        const top = stack[stack.length - 1];
        if (top.type === '__compiled_try') {
          if (top._phase === 'catch') top.catchSteps.push(node);
          else if (top._phase === 'finally') top.finallySteps.push(node);
          else top.trySteps.push(node);
        } else if (top.type === '__compiled_if') {
          if (top._phase === 'else') top.elseSteps.push(node);
          else top.branches[top.branches.length - 1].steps.push(node);
        } else if (top.type === '__compiled_loop') {
          top.bodySteps.push(node);
        }
      };

      for (let idx = 0; idx < list.length; idx += 1) {
        const raw = list[idx] || {};
        if (raw.type === 'try_block') {
          const frame = {
            type: '__compiled_try',
            _topIndex: idx,
            _catchTopIndex: null,
            _finallyTopIndex: null,
            _endTopIndex: null,
            errorVar: 'error_msg',
            trySteps: [],
            catchSteps: [],
            finallySteps: [],
            _phase: 'try',
          };
          pushNode(frame);
          stack.push(frame);
        } else if (raw.type === 'catch_block') {
          const top = stack[stack.length - 1];
          if (!top || top.type !== '__compiled_try') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步 Catch 缺少配对的 Try`, failedTopIndex: idx };
          }
          top._phase = 'catch';
          top._catchTopIndex = idx;
          top.errorVar = String(raw.errorVar || 'error_msg').trim() || 'error_msg';
        } else if (raw.type === 'finally_block') {
          const top = stack[stack.length - 1];
          if (!top || top.type !== '__compiled_try') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步 Finally 缺少配对的 Try`, failedTopIndex: idx };
          }
          top._phase = 'finally';
          top._finallyTopIndex = idx;
        } else if (raw.type === 'end_try') {
          const top = stack[stack.length - 1];
          if (!top || top.type !== '__compiled_try') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步 End Try 缺少配对的 Try`, failedTopIndex: idx };
          }
          stack.pop();
          top._endTopIndex = idx;
        } else if (raw.type === 'if_block') {
          const frame = {
            type: '__compiled_if',
            _topIndex: idx,
            _elseTopIndex: null,
            _endTopIndex: null,
            branches: [{ condStep: { ...raw, _topIndex: idx }, topIndex: idx, steps: [] }],
            elseSteps: [],
            _phase: 'if',
          };
          pushNode(frame);
          stack.push(frame);
        } else if (raw.type === 'else_if_block') {
          const top = stack[stack.length - 1];
          if (!top || top.type !== '__compiled_if') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步 Else IF 缺少配对的 IF`, failedTopIndex: idx };
          }
          if (top._phase === 'else') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步 Else IF 不能放在 Else 之后`, failedTopIndex: idx };
          }
          top.branches.push({ condStep: { ...raw, _topIndex: idx }, topIndex: idx, steps: [] });
        } else if (raw.type === 'else_block') {
          const top = stack[stack.length - 1];
          if (!top || top.type !== '__compiled_if') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步 Else 缺少配对的 IF`, failedTopIndex: idx };
          }
          if (top._phase === 'else') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步重复出现了 Else 分支`, failedTopIndex: idx };
          }
          top._phase = 'else';
          top._elseTopIndex = idx;
        } else if (raw.type === 'end_if') {
          const top = stack[stack.length - 1];
          if (!top || top.type !== '__compiled_if') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步 End IF 缺少配对的 IF`, failedTopIndex: idx };
          }
          stack.pop();
          top._endTopIndex = idx;
        } else if (raw.type === 'loop_times' || raw.type === 'loop_list' || raw.type === 'loop_dict' || raw.type === 'loop_elements' || raw.type === 'loop_while') {
          const frame = {
            type: '__compiled_loop',
            loopKind: raw.type,
            rawStep: { ...raw, _topIndex: idx },
            _topIndex: idx,
            _endTopIndex: null,
            bodySteps: [],
          };
          pushNode(frame);
          stack.push(frame);
        } else if (raw.type === 'end_loop') {
          const top = stack[stack.length - 1];
          if (!top || top.type !== '__compiled_loop') {
            return { ok: false, errorCode: 'INVALID_FLOW', error: `第 ${idx + 1} 步「结束循环」缺少配对的循环开始指令`, failedTopIndex: idx };
          }
          stack.pop();
          top._endTopIndex = idx;
        } else {
          pushNode({ ...raw, _topIndex: idx });
        }
      }
      if (stack.length > 0) {
        const unclosed = stack[stack.length - 1];
        const blockLabel = unclosed.type === '__compiled_try'
          ? 'Try（缺少 End Try）'
          : (unclosed.type === '__compiled_if' ? 'IF（缺少 End IF）' : '循环（缺少「结束循环」）');
        return {
          ok: false,
          errorCode: 'INVALID_FLOW',
          error: `第 ${unclosed._topIndex + 1} 步 ${blockLabel} 未闭合`,
          failedTopIndex: unclosed._topIndex,
        };
      }
      return { ok: true, steps: root };
    };

    const compiled = compileFlatControlBlocks(rawSteps);
    if (!compiled.ok) {
      stepLog.push({ step: 1, topIndex: compiled.failedTopIndex, type: rawSteps[compiled.failedTopIndex]?.type || 'unknown', ok: false, error: compiled.error });
      return {
        ok: false,
        errorCode: compiled.errorCode,
        error: compiled.error,
        data: { values, diagnostics, stepsExecuted: 0, stepLog, failedStep: 1, failedTopIndex: compiled.failedTopIndex },
      };
    }
    const steps = compiled.steps;

    const evalSingleCondition = async (rawCond) => {
      const c = resolveStepVars(rawCond || {}, ctxVars);
      const targetType = c.targetType || 'var';
      if (targetType === 'element') {
        const tabRes = resolveTargetTabId(c);
        if (!tabRes.ok) {
          return { error: tabRes.error, errorCode: tabRes.errorCode };
        }
        const tabId = tabRes.tabId;
        const sels = Array.isArray(c.selectors) ? c.selectors : (c.selector ? [c.selector] : []);
        const elCond = c.elementCondition || 'exists';
        let elementHandleId = '';
        const condStep = {
          ...c,
          type: '__check_condition',
          selectors: sels,
          timeoutMs: Math.min(Number(c.timeoutMs) || 1500, 15000),
        };
        if (c.elementSource === 'var' && c.elementVar) {
          const ev = ctxVars[String(c.elementVar).trim()];
          if (!ev || typeof ev !== 'object' || !ev.handleId) {
            return { error: `条件判断引用的网页元素变量「${c.elementVar}」无效或未找到`, errorCode: 'STALE_ELEMENT' };
          }
          elementHandleId = ev.handleId;
          if (typeof ev.frameId === 'number') {
            condStep._resolvedFrameId = ev.frameId;
            condStep._resolvedFramePath = ev.framePath || `frame:${ev.frameId}`;
          }
          if (ev.docGen) condStep._resolvedDocGen = ev.docGen;
        }
        const condDeadline = Math.min(deadlineAt, Date.now() + Math.max(800, Number(condStep.timeoutMs) || 1500));
        const frameRoute = await resolveFrameForStep(tabId, condStep, config, bypassDomainCheck, condDeadline, abortSignal);
        if (!frameRoute.ok) {
          if (frameRoute.errorCode === 'STALE_ELEMENT') {
            return { error: frameRoute.error || '条件判断引用的元素句柄已失效', errorCode: 'STALE_ELEMENT' };
          }
          if (elCond === 'not_exists' || elCond === 'not_visible') {
            return { matched: true, summary: elCond === 'not_exists' ? '元素不存在（满足条件）' : '元素不可见' };
          }
          if (frameRoute.errorCode === 'DOMAIN_BLOCKED' || frameRoute.errorCode === 'CANCELLED') {
            return { error: frameRoute.error, errorCode: frameRoute.errorCode };
          }
          return { matched: false, summary: frameRoute.error || '元素未找到' };
        }
        const condRes = await withAbortTimeout(
          chrome.tabs.sendMessage(
            tabId,
            {
              type: 'bridge:checkCondition',
              selectors: sels,
              attrRules: c.attrRules || null,
              elementHandleId: elementHandleId || undefined,
              containsText: elCond === 'text_contains' ? (c.containsText || '') : '',
              frameScoped: Boolean(frameRoute.frameScoped),
            },
            { frameId: frameRoute.frameId }
          ),
          Math.min(5000, Math.max(1000, condDeadline - Date.now() + 1000)),
          abortSignal,
          '元素条件探测超时'
        );
        if (condRes && condRes.stale) {
          return { error: `条件判断引用的动态元素变量「${c.elementVar || ''}」已失效`, errorCode: 'STALE_ELEMENT' };
        }
        const exists = Boolean(condRes && condRes.exists);
        const visible = Boolean(condRes && condRes.visible);
        const checked = Boolean(condRes && condRes.checked);
        const disabled = Boolean(condRes && condRes.disabled);
        const elText = String(condRes?.text || '').trim();
        const expectText = String(c.containsText || '');
        let matched = false;
        let summary = '';
        if (elCond === 'not_exists') {
          matched = !exists;
          summary = exists ? '元素存在（不满足不存在条件）' : '元素不存在（满足条件）';
        } else if (elCond === 'visible') {
          matched = exists && visible;
          summary = matched ? '元素可见' : (exists ? '元素存在但不可见' : '元素未找到');
        } else if (elCond === 'not_visible') {
          matched = !exists || !visible;
          summary = matched ? '元素不可见' : '元素当前可见';
        } else if (elCond === 'checked') {
          matched = exists && checked;
          summary = exists ? (checked ? '元素已勾选' : '元素未勾选') : '元素未找到';
        } else if (elCond === 'disabled') {
          matched = exists && disabled;
          summary = exists ? (disabled ? '元素已禁用' : '元素可用未禁用') : '元素未找到';
        } else if (elCond === 'text_contains') {
          matched = exists && elText.includes(expectText);
          summary = exists ? `元素文本「${elText.slice(0, 40)}」${matched ? '包含' : '不包含'}「${expectText}」` : '元素未找到';
        } else if (elCond === 'text_equals') {
          matched = exists && elText === expectText;
          summary = exists ? `元素文本「${elText.slice(0, 40)}」${matched ? '等于' : '不等于'}「${expectText}」` : '元素未找到';
        } else {
          matched = exists;
          summary = exists ? `元素存在（命中 ${condRes?.usedSelector || sels[0] || ''}，共 ${condRes?.matchedCount || 1} 个）` : '元素不存在';
        }
        return { matched, summary, usedSelector: condRes?.usedSelector || undefined, matchedCount: condRes?.matchedCount || 0 };
      }

      const rawLeft = String(rawCond?.left ?? '').trim();
      let leftVal = String(c.left ?? '');
      if (rawLeft && !rawLeft.includes('{{') && Object.prototype.hasOwnProperty.call(ctxVars, rawLeft)) {
        const v = ctxVars[rawLeft];
        leftVal = typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
      }
      const rightVal = String(c.right ?? '');
      const op = c.operator || 'eq';
      const toNum = (s) => {
        const cleaned = String(s).replace(/[,，\s￥$%]/g, '');
        if (cleaned === '') return NaN;
        return Number(cleaned);
      };
      let matched = false;
      const opLabelMap = {
        eq: '等于', ne: '不等于', contains: '包含', not_contains: '不包含',
        starts_with: '开头是', ends_with: '结尾是',
        gt: '>', gte: '>=', lt: '<', lte: '<=',
        empty: '为空', not_empty: '不为空',
        is_true: '等于 True', is_false: '等于 False',
      };
      if (op === 'eq') matched = leftVal === rightVal;
      else if (op === 'ne') matched = leftVal !== rightVal;
      else if (op === 'contains') matched = leftVal.includes(rightVal);
      else if (op === 'not_contains') matched = !leftVal.includes(rightVal);
      else if (op === 'starts_with') matched = leftVal.startsWith(rightVal);
      else if (op === 'ends_with') matched = leftVal.endsWith(rightVal);
      else if (op === 'empty') matched = leftVal.trim() === '' || leftVal === '[]' || leftVal === '{}';
      else if (op === 'not_empty') matched = !(leftVal.trim() === '' || leftVal === '[]' || leftVal === '{}');
      else if (op === 'is_true') matched = leftVal.trim().toLowerCase() === 'true' || leftVal.trim() === '1';
      else if (op === 'is_false') matched = leftVal.trim().toLowerCase() === 'false' || leftVal.trim() === '0' || leftVal.trim() === '';
      else if (['gt', 'gte', 'lt', 'lte'].includes(op)) {
        const ln = toNum(leftVal);
        const rn = toNum(rightVal);
        if (!Number.isNaN(ln) && !Number.isNaN(rn)) {
          if (op === 'gt') matched = ln > rn;
          else if (op === 'gte') matched = ln >= rn;
          else if (op === 'lt') matched = ln < rn;
          else if (op === 'lte') matched = ln <= rn;
        }
      }
      const opText = opLabelMap[op] || op;
      const exprText = (op === 'empty' || op === 'not_empty' || op === 'is_true' || op === 'is_false')
        ? `「${leftVal.slice(0, 40)}」${opText}`
        : `「${leftVal.slice(0, 40)}」${opText}「${rightVal.slice(0, 40)}」`;
      return { matched, summary: `${matched ? '成立' : '不成立'}：${exprText}` };
    };

    const evalCondition = async (rawCond) => {
      const primary = await evalSingleCondition(rawCond);
      if (primary.error) return primary;
      const extras = Array.isArray(rawCond?.extraConditions) ? rawCond.extraConditions : [];
      if (!extras.length) return primary;
      const logic = rawCond.logic === 'or' ? 'or' : 'and';
      const summaries = [primary.summary];
      let combined = primary.matched;
      for (const ex of extras) {
        const er = await evalSingleCondition({ targetType: ex?.targetType || 'var', ...ex });
        if (er.error) return er;
        summaries.push(er.summary);
        combined = logic === 'or' ? (combined || er.matched) : (combined && er.matched);
      }
      return {
        matched: combined,
        summary: `${combined ? '多条件成立' : '多条件不成立'}（${logic === 'or' ? '任意' : '全部'}）：${summaries.join('；')}`,
        usedSelector: primary.usedSelector,
      };
    };

    const safeEvalArithmetic = (expr) => {
      const cleaned = String(expr || '').replace(/[,，\s]/g, '');
      if (!cleaned || !/^[0-9+\-*/().]+$/.test(cleaned)) {
        throw new Error(`数学表达式包含不支持的字符：${expr}`);
      }
      // 使用纯 JS 递归下降解析器（安全无 eval/Function，兼容 MV3 CSP）
      let pos = 0;
      const peek = () => cleaned[pos];
      const parseExpr = () => {
        let val = parseTerm();
        while (peek() === '+' || peek() === '-') {
          const op = cleaned[pos++];
          const rhs = parseTerm();
          val = op === '+' ? val + rhs : val - rhs;
        }
        return val;
      };
      const parseTerm = () => {
        let val = parseFactor();
        while (peek() === '*' || peek() === '/') {
          const op = cleaned[pos++];
          const rhs = parseFactor();
          if (op === '/' && rhs === 0) throw new Error('除数不能为 0');
          val = op === '*' ? val * rhs : val / rhs;
        }
        return val;
      };
      const parseFactor = () => {
        if (peek() === '+') { pos++; return parseFactor(); }
        if (peek() === '-') { pos++; return -parseFactor(); }
        if (peek() === '(') {
          pos++;
          const val = parseExpr();
          if (cleaned[pos++] !== ')') throw new Error('括号未闭合');
          return val;
        }
        const start = pos;
        while (pos < cleaned.length && /[0-9.]/.test(cleaned[pos])) pos++;
        if (start === pos) throw new Error(`无效数字位置 ${pos}`);
        const num = Number(cleaned.slice(start, pos));
        if (!Number.isFinite(num)) throw new Error(`无效数值：${cleaned.slice(start, pos)}`);
        return num;
      };
      const result = parseExpr();
      if (pos !== cleaned.length) throw new Error(`表达式解析未完成：${expr}`);
      return Math.round(result * 1e10) / 1e10;
    };

    const executeStepList = async (stepList, targetValues, targetDiags, depth = 0, subflowName = null) => {
      if (depth > 8) {
        return { ok: false, errorCode: 'EXECUTION_ERROR', error: '嵌套判断/循环层级超过上限 (8层)' };
      }
      const logStartIdx = stepLog.length;
      const tagSubflowLogs = () => {
        if (!subflowName) return;
        for (let k = logStartIdx; k < stepLog.length; k += 1) {
          if (!stepLog[k].subflow) {
            stepLog[k].subflow = subflowName;
            delete stepLog[k].topIndex;
          }
        }
      };
      try {
      for (let i = 0; i < stepList.length; i += 1) {
        if (abortSignal && abortSignal.aborted) {
          return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
        }
        const remaining = getRemaining();
        if (hasTotalLimit && remaining <= 0) {
          return { ok: false, errorCode: 'TIMEOUT', error: `回放到第 ${stepLog.length + 1} 步时超时` };
        }

        const rawStep = stepList[i] || {};
        if (rawStep.disabled || rawStep.rawStep?.disabled) {
          const dispType = rawStep.loopKind || (rawStep.type === '__compiled_if' ? 'if_block' : (rawStep.type === '__compiled_try' ? 'try_block' : rawStep.type));
          const dispTopIdx = rawStep._topIndex !== undefined ? rawStep._topIndex : (depth === 0 ? i : undefined);
          stepLog.push({ step: stepLog.length + 1, topIndex: dispTopIdx, type: dispType, ok: true, detail: '已禁用，跳过执行' });
          continue;
        }
        const step = resolveStepVars(rawStep, ctxVars);
        const type = step.type;
        let currentTabId = taskTabs[activeIndex];
        const stepNo = stepLog.length + 1;
        const topIndex = subflowName
          ? undefined
          : (step._topIndex !== undefined ? step._topIndex : (depth === 0 ? i : undefined));
        if (taskId && topIndex !== undefined && ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({
              type: 'step_progress',
              taskId,
              topIndex,
              stepNo,
              stepType: type,
            }));
          } catch { /* ignore progress send errors */ }
        }

        const failStep = (errorCode, errorMsg) => {
          const safeMsg = maskSensitive(String(errorMsg || ''));
          const isIgnore = step.continueOnError || step.errorHandling === 'ignore';
          if (isIgnore) {
            stepLog.push({
              step: stepNo,
              topIndex,
              type,
              ok: false,
              ignored: true,
              errorCode,
              error: safeMsg,
              skippedError: safeMsg,
            });
            const sig = new Error(safeMsg);
            sig.__bbIgnored = true;
            throw sig;
          }
          stepLog.push({
            step: stepNo,
            topIndex,
            type,
            ok: false,
            errorCode,
            error: safeMsg,
          });
          return { ok: false, errorCode, error: safeMsg, failedStep: stepNo, failedTopIndex: topIndex };
        };

        try {
        const delayBeforeMs = Math.max(0, Math.min(30000, Number(step.delayBeforeMs) || 0));
        if (delayBeforeMs > 0 && !String(type || '').startsWith('__compiled_')) {
          await sleep(capByTotal(delayBeforeMs), abortSignal);
        }
        const runAfterDelay = async () => {
          const delayAfterMs = Math.max(0, Math.min(30000, Number(step.delayAfterMs) || 0));
          if (delayAfterMs > 0) {
            const remNow = getRemaining();
            if (!hasTotalLimit || remNow > 0) await sleep(capByTotal(delayAfterMs), abortSignal);
          }
        };

        if (type === 'wait') {
          let ms = Math.max(0, Math.min(60000, Number(step.ms) || 500));
          let detail = '';
          if (step.waitMode === 'random') {
            const minMs = Math.max(0, Math.round((Number(step.minSec) || 1) * 1000));
            const maxMs = Math.max(minMs, Math.round((Number(step.maxSec) || 3) * 1000));
            ms = Math.min(60000, minMs + Math.floor(Math.random() * (maxMs - minMs + 1)));
            detail = `随机等待 ${ms}ms (${(minMs / 1000).toFixed(1)}s~${(maxMs / 1000).toFixed(1)}s)`;
          }
          await sleep(Math.min(ms, remaining), abortSignal);
          if (abortSignal && abortSignal.aborted) {
            return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
          }
          stepLog.push({ step: stepNo, topIndex, type, ok: true, ...(detail ? { detail } : {}) });
          await runAfterDelay();
          continue;
        }

        // 打开网页（作为流程步骤按需打开新网页）
        if (type === 'open_page') {
          const check = checkUrlAllowed(step.url || '');
          if (!check.ok) {
            const fr = failStep(check.code, `第 ${stepNo} 步打开网页被拦截: ${check.error}`);
            if (!fr.ok) return fr;
            continue;
          }
          const mode = step.silentMode || payload.silentMode || config.silentMode || 'background_tab';
          const h = await openSilentTab(check.url.href, mode);
          taskTabs.push(h.tabId);
          createdChildTabIds.add(h.tabId);
          if (h.windowId) createdChildWindowIds.add(h.windowId);
          activeIndex = taskTabs.length - 1;
          const shouldWaitLoad = step.waitForLoad !== false;
          const openTimeoutSec = Math.max(1, Math.min(300, Number(step.timeoutSec) || 20));
          let loadWarn = '';
          if (shouldWaitLoad) {
            const loadRes = await waitPageLoadWithPolicy(h.tabId, {
              timeoutSec: openTimeoutSec,
              onTimeout: step.onTimeout || 'error',
              actionLabel: `第 ${stepNo} 步打开网页加载`,
            });
            if (!loadRes.ok) {
              if (loadRes.cancelled) return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: loadRes.error };
              const fr = failStep(loadRes.errorCode || 'TIMEOUT', loadRes.error);
              if (!fr.ok) return fr;
              continue;
            }
            loadWarn = loadRes.warning || '';
          }
          const openedTab = await chrome.tabs.get(h.tabId);
          const finalCheck = checkUrlAllowed(openedTab.url || check.url.href);
          if (!finalCheck.ok) {
            const fr = failStep('DOMAIN_BLOCKED', `第 ${stepNo} 步跳转至未授权域名: ${openedTab.url || ''}`);
            if (!fr.ok) return fr;
            continue;
          }
          const outPageVar = String(step.outputVar || '').trim();
          if (outPageVar) {
            browserHandles.set(outPageVar, h.tabId);
            ctxVars[outPageVar] = { __type: 'WebBrowser', tabId: h.tabId, url: openedTab.url || '', title: openedTab.title || '' };
          }
          stepLog.push({
            step: stepNo,
            topIndex,
            type,
            url: openedTab.url,
            tabIndex: activeIndex,
            ok: true,
            ...(outPageVar ? { detail: `已打开并绑定网页对象 {{${outPageVar}}}` } : {}),
            ...(loadWarn ? { warning: loadWarn } : {}),
          });
          await runAfterDelay();
          continue;
        }

        // 获取已打开网页（附着到已打开的匹配标签页，结束不关闭）
        if (type === 'attach_page') {
          const matchBy = step.matchBy || 'url'; // url | title | active
          const matchValue = renderTemplate(String(step.matchValue || step.url || ''), ctxVars).trim();
          const allTabs = await chrome.tabs.query({});
          const candidates = allTabs.filter(t => t.id && isRecordableUrl(t.url, config.serverUrl));
          let matched = null;
          if (matchBy === 'active') {
            matched = candidates.find(t => t.active) || candidates[0] || null;
          } else if (matchBy === 'title' && matchValue) {
            matched = candidates.find(t => (t.title || '').includes(matchValue)) || null;
          } else if (matchValue) {
            matched = candidates.find(t => (t.url || '').includes(matchValue)) || null;
          } else {
            matched = candidates.find(t => t.active) || candidates[0] || null;
          }
          if (!matched && step.fallbackUrl) {
            const fbUrl = renderTemplate(String(step.fallbackUrl), ctxVars).trim();
            const fbCheck = checkUrlAllowed(fbUrl);
            if (!fbCheck.ok) {
              return failStep(fbCheck.code, `第 ${stepNo} 步兜底打开网页被拦截: ${fbCheck.error}`);
            }
            const mode = step.silentMode || payload.silentMode || config.silentMode || 'background_tab';
            const h = await openSilentTab(fbCheck.url.href, mode);
            taskTabs.push(h.tabId);
            createdChildTabIds.add(h.tabId);
            if (h.windowId) createdChildWindowIds.add(h.windowId);
            activeIndex = taskTabs.length - 1;
            await waitForTabComplete(h.tabId, Math.min(remaining, 25000), abortSignal);
            const openedTab = await chrome.tabs.get(h.tabId);
            const outPageVar = String(step.outputVar || '').trim();
            if (outPageVar) {
              browserHandles.set(outPageVar, h.tabId);
              ctxVars[outPageVar] = { __type: 'WebBrowser', tabId: h.tabId, url: openedTab.url || '', title: openedTab.title || '' };
            }
            stepLog.push({ step: stepNo, topIndex, type, url: openedTab.url, fallbackOpened: true, ok: true, ...(outPageVar ? { detail: `兜底打开并绑定网页对象 {{${outPageVar}}}` } : {}) });
            continue;
          }
          if (!matched) {
            return failStep('NO_TARGET_TAB', `第 ${stepNo} 步未找到匹配的已打开网页 (${matchBy}: ${matchValue})`);
          }
          const matchedCheck = checkUrlAllowed(matched.url || '');
          if (!matchedCheck.ok) {
            return failStep(matchedCheck.code, `第 ${stepNo} 步获取已打开网页被拦截: ${matchedCheck.error}`);
          }
          const existingIdx = taskTabs.indexOf(matched.id);
          if (existingIdx >= 0) {
            activeIndex = existingIdx;
          } else {
            taskTabs.push(matched.id);
            activeIndex = taskTabs.length - 1;
          }
          const outPageVar = String(step.outputVar || '').trim();
          if (outPageVar) {
            browserHandles.set(outPageVar, matched.id);
            ctxVars[outPageVar] = { __type: 'WebBrowser', tabId: matched.id, url: matched.url || '', title: matched.title || '' };
          }
          stepLog.push({ step: stepNo, topIndex, type, url: matched.url, title: matched.title, ok: true, ...(outPageVar ? { detail: `已获取并绑定网页对象 {{${outPageVar}}}` } : {}) });
          continue;
        }

        // 数据处理、日志与循环控制（不依赖打开的网页）
        if (type === 'set_var') {
          const varName = String(step.name || '').trim();
          if (!varName) return failStep('INVALID_STEP', `第 ${stepNo} 步「设置变量」未填写变量名`);
          const vType = step.valueType || 'text';
          let finalVal = step.value ?? '';
          try {
            if (vType === 'number') {
              const cleaned = String(finalVal).replace(/[,，\s￥$%]/g, '');
              const num = Number(cleaned);
              if (cleaned === '' || Number.isNaN(num)) throw new Error(`无法转为数值：${finalVal}`);
              finalVal = num;
            } else if (vType === 'expr') {
              finalVal = safeEvalArithmetic(finalVal);
            } else if (vType === 'json') {
              finalVal = JSON.parse(String(finalVal));
            } else {
              finalVal = String(finalVal);
            }
          } catch (err) {
            return failStep('EXECUTION_ERROR', `第 ${stepNo} 步设置变量「${varName}」失败：${err.message || err}`);
          }
          ctxVars[varName] = finalVal;
          targetValues[varName] = finalVal;
          if (step.isGlobal) globalUpdates[varName] = finalVal;
          const preview = typeof finalVal === 'object' ? JSON.stringify(finalVal).slice(0, 60) : String(finalVal).slice(0, 60);
          stepLog.push({ step: stepNo, topIndex, type, name: varName, ok: true, detail: `${step.isGlobal ? '[全局] ' : ''}${varName} = ${preview}` });
          continue;
        }

        if (type === 'text_op') {
          const varName = String(step.name || '').trim() || 'text_result';
          const src = String(step.source ?? '');
          const op = step.op || 'trim';
          const pat = String(step.pattern ?? '');
          const rep = String(step.replacement ?? '');
          let outVal = src;
          try {
            if (op === 'trim') outVal = src.trim();
            else if (op === 'replace') outVal = pat ? src.split(pat).join(rep) : src;
            else if (op === 'regex') {
              if (!pat) throw new Error('请填写正则表达式');
              const m = src.match(new RegExp(pat));
              outVal = m ? (m[1] !== undefined ? m[1] : m[0]) : '';
            } else if (op === 'split') {
              const sep = pat || ',';
              outVal = src.split(sep).map(x => x.trim()).filter(Boolean);
            } else if (op === 'upper') outVal = src.toUpperCase();
            else if (op === 'lower') outVal = src.toLowerCase();
          } catch (err) {
            return failStep('EXECUTION_ERROR', `第 ${stepNo} 步文本处理失败：${err.message || err}`);
          }
          ctxVars[varName] = outVal;
          targetValues[varName] = outVal;
          const preview = Array.isArray(outVal) ? `列表(${outVal.length}项)` : String(outVal).slice(0, 60);
          stepLog.push({ step: stepNo, topIndex, type, name: varName, ok: true, detail: `${varName} = ${preview}` });
          continue;
        }

        if (type === 'log_msg') {
          const level = step.level || 'info';
          const msg = String(step.message ?? '');
          const entry = { step: stepNo, topIndex, type, ok: true, logLevel: level, detail: `[${level.toUpperCase()}] ${msg}` };
          if (level === 'warn') entry.warning = msg;
          stepLog.push(entry);
          continue;
        }

        // 列表操作（追加、长度、按索引取值、拼接、去重、切片）
        if (type === 'list_op') {
          const varName = String(step.name || '').trim() || 'list_result';
          const rawSrcKey = String(rawStep.source || '').trim().replace(/^\{\{\s*|\s*\}\}$/g, '');
          let arr = [];
          if (rawSrcKey && Array.isArray(ctxVars[rawSrcKey])) {
            arr = [...ctxVars[rawSrcKey]];
          } else {
            const sStr = String(step.source ?? '').trim();
            if (sStr.startsWith('[')) {
              try {
                const parsed = JSON.parse(sStr);
                if (Array.isArray(parsed)) arr = parsed;
              } catch { /* fallback */ }
            } else if (sStr) {
              arr = sStr.split(/[\n,，]+/).map(x => x.trim()).filter(Boolean);
            }
          }
          const op = step.op || 'length';
          let outVal;
          if (op === 'append') {
            arr.push(step.value ?? '');
            outVal = arr;
          } else if (op === 'length') {
            outVal = arr.length;
          } else if (op === 'get') {
            const idxNum = Number(step.index) || 0;
            const realIdx = idxNum < 0 ? arr.length + idxNum : idxNum;
            outVal = (realIdx >= 0 && realIdx < arr.length) ? arr[realIdx] : '';
          } else if (op === 'join') {
            outVal = arr.map(x => (typeof x === 'object' ? JSON.stringify(x) : String(x ?? ''))).join(String(step.separator ?? ','));
          } else if (op === 'dedup') {
            const seen = new Set();
            outVal = arr.filter(x => {
              const k = typeof x === 'object' ? JSON.stringify(x) : String(x);
              if (seen.has(k)) return false;
              seen.add(k);
              return true;
            });
          } else if (op === 'slice') {
            const st = Number(step.start) || 0;
            const en = (step.end !== '' && step.end !== undefined && step.end !== null) ? Number(step.end) : undefined;
            outVal = arr.slice(st, en);
          } else {
            outVal = arr;
          }
          ctxVars[varName] = outVal;
          targetValues[varName] = outVal;
          const preview = typeof outVal === 'object' ? JSON.stringify(outVal).slice(0, 60) : String(outVal).slice(0, 60);
          stepLog.push({ step: stepNo, topIndex, type, name: varName, ok: true, detail: `${varName} = ${preview}` });
          continue;
        }

        // 字典/JSON 对象操作（支持点路径如 0.json.data.title）
        if (type === 'dict_op') {
          const varName = String(step.name || '').trim() || 'dict_result';
          const rawSrcKey = String(rawStep.source || '').trim().replace(/^\{\{\s*|\s*\}\}$/g, '');
          let obj = {};
          if (rawSrcKey && ctxVars[rawSrcKey] && typeof ctxVars[rawSrcKey] === 'object') {
            obj = JSON.parse(JSON.stringify(ctxVars[rawSrcKey]));
          } else {
            const sStr = String(step.source ?? '').trim();
            if (sStr.startsWith('{') || sStr.startsWith('[')) {
              try { obj = JSON.parse(sStr); } catch { obj = {}; }
            }
          }
          const op = step.op || 'get';
          const pathParts = String(step.keyPath || '').split('.').map(x => x.trim()).filter(Boolean);
          let outVal;
          if (op === 'get') {
            let cur = obj;
            for (const p of pathParts) {
              if (cur == null || typeof cur !== 'object') { cur = undefined; break; }
              cur = cur[p];
            }
            outVal = cur === undefined ? '' : cur;
          } else if (op === 'set') {
            if (pathParts.length) {
              let cur = obj;
              for (let k = 0; k < pathParts.length - 1; k += 1) {
                const p = pathParts[k];
                if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
                cur = cur[p];
              }
              cur[pathParts[pathParts.length - 1]] = step.value ?? '';
            }
            outVal = obj;
          } else if (op === 'delete') {
            if (pathParts.length) {
              let cur = obj;
              for (let k = 0; k < pathParts.length - 1; k += 1) {
                if (!cur || typeof cur !== 'object') { cur = null; break; }
                cur = cur[pathParts[k]];
              }
              if (cur && typeof cur === 'object') delete cur[pathParts[pathParts.length - 1]];
            }
            outVal = obj;
          } else if (op === 'keys') {
            outVal = (obj && typeof obj === 'object') ? Object.keys(obj) : [];
          } else {
            outVal = obj;
          }
          ctxVars[varName] = outVal;
          targetValues[varName] = outVal;
          const preview = typeof outVal === 'object' ? JSON.stringify(outVal).slice(0, 60) : String(outVal).slice(0, 60);
          stepLog.push({ step: stepNo, topIndex, type, name: varName, ok: true, detail: `${varName} = ${preview}` });
          continue;
        }

        // 日期时间计算与格式化（支持获取当前时间、按天/小时/分钟加减偏移、格式化与时间戳）
        if (type === 'datetime_op') {
          const varName = String(step.name || 'date_str').trim() || 'date_str';
          const baseRaw = String(step.baseDate || '').trim();
          let dt = baseRaw ? new Date(baseRaw) : new Date();
          if (Number.isNaN(dt.getTime())) dt = new Date();
          const offsetVal = Number(step.offsetValue) || 0;
          const unit = step.offsetUnit || 'days';
          if (offsetVal !== 0) {
            if (unit === 'days') dt.setDate(dt.getDate() + offsetVal);
            else if (unit === 'hours') dt.setHours(dt.getHours() + offsetVal);
            else if (unit === 'minutes') dt.setMinutes(dt.getMinutes() + offsetVal);
            else if (unit === 'months') dt.setMonth(dt.getMonth() + offsetVal);
          }
          const pad2 = (n) => String(n).padStart(2, '0');
          const fmt = step.format || 'YYYY-MM-DD';
          let outVal;
          if (fmt === 'timestamp_s') outVal = Math.floor(dt.getTime() / 1000);
          else if (fmt === 'timestamp_ms') outVal = dt.getTime();
          else {
            outVal = fmt
              .replace(/YYYY/g, String(dt.getFullYear()))
              .replace(/MM/g, pad2(dt.getMonth() + 1))
              .replace(/DD/g, pad2(dt.getDate()))
              .replace(/HH/g, pad2(dt.getHours()))
              .replace(/mm/g, pad2(dt.getMinutes()))
              .replace(/ss/g, pad2(dt.getSeconds()));
          }
          ctxVars[varName] = outVal;
          targetValues[varName] = outVal;
          stepLog.push({ step: stepNo, topIndex, type, name: varName, ok: true, detail: `${varName} = ${outVal}` });
          await runAfterDelay();
          continue;
        }

        // 发送 HTTP 请求（支持 Webhook 推送 / 企微钉钉飞书通知 / 后端接口联动）
        if (type === 'http_request') {
          const urlStr = String(step.url || '').trim();
          if (!/^https?:\/\//i.test(urlStr)) {
            return failStep('INVALID_URL', `第 ${stepNo} 步 HTTP 请求缺少有效 http/https 地址`);
          }
          const varName = String(step.name || 'http_resp').trim() || 'http_resp';
          const method = String(step.method || 'GET').toUpperCase();
          const headers = {};
          const rawHeaders = String(step.headers || '').trim();
          if (rawHeaders) {
            try {
              const parsedH = JSON.parse(rawHeaders);
              if (parsedH && typeof parsedH === 'object') {
                for (const [hk, hv] of Object.entries(parsedH)) headers[hk] = String(hv ?? '');
              }
            } catch {
              return failStep('INVALID_STEP', `第 ${stepNo} 步 HTTP 请求头不是合法 JSON`);
            }
          }
          let reqBody;
          if (!['GET', 'HEAD'].includes(method)) {
            const rawBody = String(step.body ?? '').trim();
            if (rawBody) {
              reqBody = rawBody;
              if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type') && (rawBody.startsWith('{') || rawBody.startsWith('['))) {
                headers['Content-Type'] = 'application/json';
              }
            }
          }
          const reqTimeout = Math.max(1000, Math.min(60000, (Number(step.timeoutSec) || 15) * 1000));
          const reqCtrl = new AbortController();
          const reqTimer = setTimeout(() => reqCtrl.abort(), reqTimeout);
          try {
            const resp = await fetch(urlStr, { method, headers, body: reqBody, signal: reqCtrl.signal });
            clearTimeout(reqTimer);
            const rawText = (await resp.text()).slice(0, 100000);
            let parsedJson = null;
            try { parsedJson = JSON.parse(rawText); } catch { /* not json */ }
            const outObj = {
              status: resp.status,
              ok: resp.ok,
              data: parsedJson !== null ? parsedJson : rawText,
              text: rawText,
            };
            ctxVars[varName] = outObj;
            targetValues[varName] = outObj;
            stepLog.push({ step: stepNo, topIndex, type, name: varName, ok: true, detail: `${method} ${resp.status} → ${varName}` });
          } catch (err) {
            clearTimeout(reqTimer);
            return failStep('HTTP_ERROR', `第 ${stepNo} 步 HTTP 请求失败：${err && err.message ? err.message : String(err)}`);
          }
          await runAfterDelay();
          continue;
        }

        // 调用子流程（后端已预解析 _resolvedSteps 与 _resolvedParams）
        if (type === 'call_flow') {
          if (rawStep._resolveError) {
            return failStep('INVALID_FLOW', `第 ${stepNo} 步调用子流程失败：${rawStep._resolveError}`);
          }
          const subRawSteps = Array.isArray(rawStep._resolvedSteps) ? rawStep._resolvedSteps : [];
          if (!subRawSteps.length) {
            return failStep('INVALID_FLOW', `第 ${stepNo} 步调用的子流程为空或未选择子流程`);
          }
          const subCompiled = compileFlatControlBlocks(subRawSteps);
          if (!subCompiled.ok) {
            return failStep(subCompiled.errorCode || 'INVALID_FLOW', `子流程「${rawStep._resolvedFlowName || rawStep.flowId}」语法错误：${subCompiled.error}`);
          }
          // 合并子流程默认参数（仅填充当前尚未存在的变量）
          const subDefaults = rawStep._resolvedParams && typeof rawStep._resolvedParams === 'object' ? rawStep._resolvedParams : {};
          for (const [pk, pv] of Object.entries(subDefaults)) {
            if (!Object.prototype.hasOwnProperty.call(ctxVars, pk)) {
              ctxVars[pk] = pv;
            }
          }
          // 应用调用子流程时显式传入的覆盖参数（支持 {{变量}} 模板渲染）
          const overrides = rawStep.paramOverrides && typeof rawStep.paramOverrides === 'object' ? rawStep.paramOverrides : {};
          let overrideCount = 0;
          for (const [okKey, okVal] of Object.entries(overrides)) {
            const k = String(okKey || '').trim();
            if (k && okVal !== '' && okVal !== undefined && okVal !== null) {
              ctxVars[k] = typeof okVal === 'string' ? renderTemplate(okVal, ctxVars) : okVal;
              overrideCount += 1;
            }
          }
          const subName = rawStep._resolvedFlowName || rawStep.flowId;
          const subRes = await executeStepList(subCompiled.steps, targetValues, targetDiags, depth + 1, subName);
          if (!subRes.ok) {
            const fr = failStep(subRes.errorCode || 'EXECUTION_ERROR', `子流程「${subName}」执行失败：${subRes.error}`);
            if (!fr.ok) return fr;
            continue;
          }
          stepLog.push({ step: stepLog.length + 1, topIndex, type, ok: true, detail: `已执行子流程「${subName}」${overrideCount ? `（传参 ${overrideCount} 项）` : ''}` });
          await runAfterDelay();
          continue;
        }

        if (type === 'raise_error') {
          const code = String(step.errorCode || 'USER_RAISED_ERROR').trim() || 'USER_RAISED_ERROR';
          const msg = String(step.message || '流程主动抛出异常').trim() || '流程主动抛出异常';
          return failStep(code, msg);
        }

        if (type === 'break_loop') {
          stepLog.push({ step: stepNo, topIndex, type, ok: true, detail: '触发退出循环 (Break)' });
          return { ok: true, control: 'break' };
        }

        if (type === 'continue_loop') {
          stepLog.push({ step: stepNo, topIndex, type, ok: true, detail: '触发跳过本轮 (Continue)' });
          return { ok: true, control: 'continue' };
        }

        // 其余网页步骤前，解析目标网页对象 (WebBrowser) 或活动标签页
        // wait_download、switch_tab、close_tab(all) 以及 manual 模式的 set_cookie / get_cookie 不依赖已打开网页
        const isManualCookieStep = (type === 'set_cookie' || type === 'get_cookie') && (
          step.urlType === 'manual'
          || (!step.browserVar && !taskTabs.length && (Boolean(String(step.url || '').trim()) || (type === 'set_cookie' && step.cookieMode === 'json')))
        );
        if (
          type !== '__compiled_try'
          && type !== '__compiled_if'
          && type !== '__compiled_loop'
          && type !== 'wait_download'
          && type !== 'switch_tab'
          && !(type === 'close_tab' && step.closeMode === 'all')
          && !isManualCookieStep
        ) {
          const tabRes = resolveTargetTabId(step);
          if (!tabRes.ok) {
            const fr = failStep(tabRes.errorCode, `第 ${stepNo} 步 (${type})：${tabRes.error}`);
            if (!fr.ok) return fr;
            continue;
          }
          currentTabId = tabRes.tabId;
        }

        if (type === 'reload') {
          const reloadTimeoutSec = Math.max(1, Math.min(300, Number(step.timeoutSec) || 20));
          const shouldWaitLoad = step.waitForLoad !== false;
          await chrome.tabs.reload(currentTabId);
          let loadWarn = '';
          if (shouldWaitLoad) {
            const loadRes = await waitPageLoadWithPolicy(currentTabId, {
              timeoutSec: reloadTimeoutSec,
              onTimeout: step.onTimeout || 'error',
              actionLabel: `第 ${stepNo} 步刷新网页加载`,
            });
            if (!loadRes.ok) {
              if (loadRes.cancelled) return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: loadRes.error };
              const fr = failStep(loadRes.errorCode || 'TIMEOUT', loadRes.error);
              if (!fr.ok) return fr;
              continue;
            }
            loadWarn = loadRes.warning || '';
          }
          const afterTab = await chrome.tabs.get(currentTabId).catch(() => null);
          if (afterTab) updateBrowserVarMeta(currentTabId, afterTab.url, afterTab.title);
          stepLog.push({ step: stepNo, topIndex, type, ok: true, ...(loadWarn ? { warning: loadWarn } : {}) });
          await runAfterDelay();
          continue;
        }

        if (type === 'go_back' || type === 'go_forward') {
          const beforeTab = await chrome.tabs.get(currentTabId).catch(() => null);
          const beforeUrl = beforeTab?.url || '';
          let triggered = false;
          const navFn = type === 'go_back'
            ? () => chrome.tabs.goBack(currentTabId)
            : () => chrome.tabs.goForward(currentTabId);
          try {
            await navFn();
            triggered = true;
          } catch {
            await chrome.scripting.executeScript({
              target: { tabId: currentTabId },
              args: [type === 'go_back'],
              func: (isBack) => { if (isBack) history.back(); else history.forward(); },
            }).catch(() => {});
          }
          // 若无历史记录，1.5s 内未发生 loading 或 URL 变化即提前结束，避免死等 15 秒
          const quickDeadline = Date.now() + 1500;
          const navDeadline = Date.now() + Math.min(remaining, 15000);
          let sawLoading = false;
          while (Date.now() < navDeadline) {
            if (abortSignal && abortSignal.aborted) {
              return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
            }
            await sleep(120, abortSignal);
            const cur = await chrome.tabs.get(currentTabId).catch(() => null);
            if (!cur) break;
            if (cur.status === 'loading') sawLoading = true;
            if (cur.status === 'complete' && (!beforeUrl || cur.url !== beforeUrl)) break;
            if (!sawLoading && Date.now() > quickDeadline && !triggered) break;
            if (!sawLoading && Date.now() > quickDeadline && cur.status === 'complete') break;
          }
          const afterTab = await chrome.tabs.get(currentTabId).catch(() => null);
          if (afterTab) updateBrowserVarMeta(currentTabId, afterTab.url, afterTab.title);
          stepLog.push({ step: stepNo, topIndex, type, url: afterTab?.url || '', ok: true });
          await runAfterDelay();
          continue;
        }

        // 网页截图（支持可见视口 viewport 与指定元素 element 裁剪，返回 Base64 Data URL，可选自动保存文件）
        if (type === 'screenshot') {
          const varName = String(step.name || 'screenshot').trim() || 'screenshot';
          const fmt = step.imageFormat === 'jpeg' ? 'jpeg' : 'png';
          const quality = Math.max(10, Math.min(100, Number(step.quality) || 90));
          const captureScope = step.captureScope === 'element' ? 'element' : 'viewport';
          try {
            let tabInfo = await chrome.tabs.get(currentTabId);
            if (!tabInfo.active) {
              if (step.activateBeforeCapture) {
                await chrome.tabs.update(currentTabId, { active: true });
                if (tabInfo.windowId) {
                  await chrome.windows.update(tabInfo.windowId, { focused: true }).catch(() => {});
                }
                await sleep(160, abortSignal);
                tabInfo = await chrome.tabs.get(currentTabId);
              } else {
                return failStep('SCREENSHOT_ERROR', `第 ${stepNo} 步网页截图失败：目标标签页处于后台静默状态（为避免误截前台隐私网页已拦截，请开启「截屏前激活标签页」或使用前台模式运行）`);
              }
            }
            let cropRect = null;
            if (captureScope === 'element') {
              const shotStep = { ...step, type: 'get_bounding' };
              if (shotStep.elementSource === 'var' && shotStep.elementVar) {
                const ev = ctxVars[String(shotStep.elementVar).trim()];
                if (!ev || typeof ev !== 'object' || !ev.handleId) {
                  return failStep('STALE_ELEMENT', `第 ${stepNo} 步元素截图引用的网页元素变量「${shotStep.elementVar}」无效或未找到`);
                }
                shotStep._resolvedElementHandle = ev.handleId;
                if (typeof ev.frameId === 'number') shotStep._resolvedFrameId = ev.frameId;
                if (ev.docGen) shotStep._resolvedDocGen = ev.docGen;
              }
              const frameRoute = await resolveFrameForStep(currentTabId, shotStep, config, bypassDomainCheck, deadlineAt, abortSignal);
              if (!frameRoute.ok) return failStep(frameRoute.errorCode || 'NOT_FOUND', frameRoute.error || '未找到要截图的目标元素');
              if (frameRoute.frameId !== 0) {
                return failStep('SCREENSHOT_ERROR', `第 ${stepNo} 步元素截图暂仅支持顶层页面元素（当前元素位于子 Frame ${frameRoute.framePath || frameRoute.frameId}）`);
              }
              await withAbortTimeout(
                chrome.tabs.sendMessage(
                  currentTabId,
                  { type: 'bridge:runReplayStep', step: { ...shotStep, type: 'scroll', scrollMode: 'element', align: 'center' }, stepIndex: stepNo - 1, timeoutMs: 5000, frameScoped: true, taskId, deadlineAt },
                  { frameId: 0 }
                ),
                6000,
                abortSignal,
                '滚动至截图元素超时'
              ).catch(() => {});
              const rectResp = await withAbortTimeout(
                chrome.tabs.sendMessage(
                  currentTabId,
                  { type: 'bridge:runReplayStep', step: shotStep, stepIndex: stepNo - 1, timeoutMs: 6000, frameScoped: true, taskId, deadlineAt },
                  { frameId: 0 }
                ),
                7000,
                abortSignal,
                '获取截图元素坐标超时'
              );
              if (!rectResp || !rectResp.ok || !rectResp.value) {
                return failStep((rectResp && rectResp.errorCode) || 'NOT_FOUND', (rectResp && rectResp.error) || '未获取到截图元素坐标');
              }
              if (!rectResp.value.visible || rectResp.value.width <= 0 || rectResp.value.height <= 0) {
                return failStep('NOT_INTERACTABLE', `第 ${stepNo} 步元素截图目标不可见或宽高为 0`);
              }
              cropRect = rectResp.value;
            }
            let dataUrl = await chrome.tabs.captureVisibleTab(tabInfo.windowId, { format: fmt, quality });
            if (cropRect && typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function') {
              const respImg = await fetch(dataUrl);
              const blob = await respImg.blob();
              const bitmap = await createImageBitmap(blob);
              const dpr = Number(cropRect.dpr) || 1;
              const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(cropRect.left * dpr)));
              const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(cropRect.top * dpr)));
              const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(cropRect.width * dpr)));
              const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(cropRect.height * dpr)));
              const canvas = new OffscreenCanvas(sw, sh);
              const ctx = canvas.getContext('2d');
              ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
              bitmap.close();
              const outBlob = await canvas.convertToBlob({ type: fmt === 'jpeg' ? 'image/jpeg' : 'image/png', quality: quality / 100 });
              const arrBuf = await outBlob.arrayBuffer();
              const bytes = new Uint8Array(arrBuf);
              let bin = '';
              for (let bi = 0; bi < bytes.length; bi += 8192) {
                bin += String.fromCharCode(...bytes.subarray(bi, bi + 8192));
              }
              dataUrl = `data:${fmt === 'jpeg' ? 'image/jpeg' : 'image/png'};base64,${btoa(bin)}`;
            }
            ctxVars[varName] = dataUrl;
            targetValues[varName] = dataUrl;
            let saveWarn = '';
            if (step.saveFile && chrome.downloads) {
              const fname = String(step.filename || `screenshot_${Date.now()}.${fmt}`).replace(/[<>:"/\\|?*]/g, '_');
              try {
                await chrome.downloads.download({ url: dataUrl, filename: fname, saveAs: false });
              } catch (dlErr) {
                saveWarn = `（保存本地文件失败：${dlErr && dlErr.message ? dlErr.message : String(dlErr)}）`;
              }
            }
            stepLog.push({
              step: stepNo,
              topIndex,
              type,
              name: varName,
              ok: true,
              detail: `${captureScope === 'element' ? '元素截图' : '网页截图'}成功 (${Math.round(dataUrl.length / 1024)} KB) → ${varName}${saveWarn}`,
              ...(saveWarn ? { warning: saveWarn } : {}),
            });
          } catch (err) {
            if (err && err.__bbIgnored) throw err;
            return failStep('SCREENSHOT_ERROR', `第 ${stepNo} 步网页截图失败（窗口最小化或未激活时无法截屏）：${err && err.message ? err.message : String(err)}`);
          }
          await runAfterDelay();
          continue;
        }

        // 处理网页原生弹窗（无感接管 window.alert / confirm / prompt，防止卡死）
        if (type === 'handle_dialog') {
          const dlgAction = step.dialogAction || 'accept'; // accept | dismiss | read_logs | restore
          const hasPromptText = step.promptText !== undefined && step.promptText !== null;
          const promptText = String(step.promptText ?? '');
          const varName = String(step.name || 'dialog_logs').trim() || 'dialog_logs';
          try {
            const results = await chrome.scripting.executeScript({
              target: { tabId: currentTabId },
              world: 'MAIN',
              args: [dlgAction, promptText, hasPromptText],
              func: (action, pText, hasText) => {
                if (action === 'restore') {
                  const st = window.__bbDlgHook;
                  if (st) {
                    if (st.origAlert) window.alert = st.origAlert;
                    if (st.origConfirm) window.confirm = st.origConfirm;
                    if (st.origPrompt) window.prompt = st.origPrompt;
                    delete window.__bbDlgHook;
                  }
                  return { ok: true, logs: [] };
                }
                if (action === 'read_logs') {
                  return { ok: true, hooked: Boolean(window.__bbDlgHook), logs: window.__bbDlgHook ? [...window.__bbDlgHook.logs] : [] };
                }
                if (!window.__bbDlgHook) {
                  const st = {
                    accept: action !== 'dismiss',
                    promptText: pText,
                    hasPromptText: hasText,
                    logs: [],
                    origAlert: window.alert,
                    origConfirm: window.confirm,
                    origPrompt: window.prompt,
                  };
                  window.alert = function (msg) {
                    st.logs.push({ type: 'alert', message: String(msg ?? ''), ts: Date.now() });
                  };
                  window.confirm = function (msg) {
                    st.logs.push({ type: 'confirm', message: String(msg ?? ''), result: st.accept, ts: Date.now() });
                    return st.accept;
                  };
                  window.prompt = function (msg, defVal) {
                    const out = st.accept ? (st.hasPromptText ? st.promptText : String(defVal ?? '')) : null;
                    st.logs.push({ type: 'prompt', message: String(msg ?? ''), result: out, ts: Date.now() });
                    return out;
                  };
                  window.__bbDlgHook = st;
                } else {
                  window.__bbDlgHook.accept = action !== 'dismiss';
                  window.__bbDlgHook.promptText = pText;
                  window.__bbDlgHook.hasPromptText = hasText;
                }
                return { ok: true, logs: [...window.__bbDlgHook.logs] };
              },
            });
            const r = results && results[0] && results[0].result;
            if (!r || !r.ok) return failStep('DIALOG_ERROR', `第 ${stepNo} 步处理网页弹窗失败`);
            if (dlgAction === 'read_logs') {
              ctxVars[varName] = r.logs || [];
              targetValues[varName] = r.logs || [];
              const warn = r.hooked === false ? '当前页面未开启弹窗接管（或页面已刷新导致 Hook 失效）' : '';
              stepLog.push({
                step: stepNo,
                topIndex,
                type,
                name: varName,
                ok: true,
                detail: `读取到 ${(r.logs || []).length} 条弹窗记录 → ${varName}`,
                ...(warn ? { warning: warn } : {}),
              });
            } else if (dlgAction === 'restore') {
              stepLog.push({ step: stepNo, topIndex, type, ok: true, detail: '已恢复原生网页弹窗' });
            } else {
              stepLog.push({ step: stepNo, topIndex, type, ok: true, detail: `已预设自动${dlgAction === 'dismiss' ? '取消' : '确认'}网页弹窗` });
            }
          } catch (err) {
            if (err && err.__bbIgnored) throw err;
            return failStep('DIALOG_ERROR', `第 ${stepNo} 步处理网页弹窗异常：${err && err.message ? err.message : String(err)}`);
          }
          await runAfterDelay();
          continue;
        }

        // 等待文件下载完成并返回本地路径
        if (type === 'wait_download') {
          if (!config.capabilitiesConfig || !config.capabilitiesConfig.downloads) {
            return failStep('CAPABILITY_DISABLED', '下载监控能力默认已关闭，请在插件弹窗「安全与能力」中开启后再试');
          }
          if (!chrome.downloads) {
            return failStep('PERMISSION_DENIED', '扩展缺少 downloads 权限，请在 edge://extensions/ 刷新插件');
          }
          const timeoutSec = Math.max(1, Math.min(180, Number(step.timeoutSec) || 30));
          const fnameFilter = String(step.filenameFilter || '').trim().toLowerCase();
          const varName = String(step.name || 'downloaded_file').trim() || 'downloaded_file';
          const waitStart = Date.now() - 8000; // 允许捕获刚刚触发的下载
          const deadline = Math.min(deadlineAt, Date.now() + Math.min(remaining, timeoutSec * 1000));
          let foundItem = null;
          let startedItem = null;
          while (Date.now() < deadline) {
            if (abortSignal && abortSignal.aborted) {
              return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
            }
            const list = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 15 });
            for (const it of list) {
              if (consumedDownloadIds.has(it.id)) continue;
              const stMs = it.startTime ? Date.parse(it.startTime) : 0;
              if (stMs < waitStart) continue;
              const hay = `${it.filename || ''} ${it.finalUrl || ''} ${it.url || ''}`.toLowerCase();
              if (fnameFilter && !hay.includes(fnameFilter)) continue;
              if (it.state === 'in_progress') {
                startedItem = it;
              }
              if (it.state === 'complete') {
                foundItem = it;
                break;
              }
              if (it.state === 'interrupted') {
                consumedDownloadIds.add(it.id);
                return failStep('DOWNLOAD_ERROR', `文件下载中断（已开始但未完成）：${it.error || it.filename || ''}`);
              }
            }
            if (foundItem) break;
            await sleep(Math.min(300, Math.max(0, deadline - Date.now())), abortSignal);
          }
          if (!foundItem) {
            const partialMsg = startedItem
              ? `下载已开始（${startedItem.filename || startedItem.url}，状态 in_progress），但在 ${timeoutSec} 秒内未完成`
              : `第 ${stepNo} 步未检测到文件下载开始（超过 ${timeoutSec} 秒）`;
            return failStep('TIMEOUT', partialMsg);
          }
          consumedDownloadIds.add(foundItem.id);
          const info = {
            id: foundItem.id,
            filename: foundItem.filename || '',
            url: foundItem.finalUrl || foundItem.url || '',
            fileSize: foundItem.fileSize || 0,
            mime: foundItem.mime || '',
            state: foundItem.state,
            downloadStarted: true,
            downloadCompleted: foundItem.state === 'complete',
          };
          ctxVars[varName] = info;
          targetValues[varName] = info;
          stepLog.push({
            step: stepNo,
            stepId: step.stepId || undefined,
            topIndex,
            type,
            name: varName,
            ok: true,
            postcondition: 'download_completed',
            detail: `下载已完成：${info.filename} (${info.fileSize} bytes)`,
          });
          await runAfterDelay();
          continue;
        }

        // 等待网页加载完成（支持超时时间与超时后动作）
        if (type === 'wait_page_load') {
          const timeoutSec = Math.max(1, Math.min(300, Number(step.timeoutSec) || 20));
          const onTimeout = step.onTimeout || 'error'; // error | stop_load
          const loadRes = await waitPageLoadWithPolicy(currentTabId, {
            timeoutSec,
            onTimeout,
            actionLabel: `第 ${stepNo} 步等待网页加载`,
          });
          if (!loadRes.ok) {
            if (loadRes.cancelled) return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: loadRes.error };
            const fr = failStep(loadRes.errorCode || 'TIMEOUT', loadRes.error);
            if (!fr.ok) return fr;
            continue;
          }
          const curTab = await chrome.tabs.get(currentTabId).catch(() => null);
          stepLog.push({
            step: stepNo,
            topIndex,
            type,
            ok: true,
            detail: `网页加载完成 (${curTab?.url || ''})`,
            ...(loadRes.warning ? { warning: loadRes.warning } : {}),
          });
          continue;
        }

        if (type === 'get_page_info') {
          const infoTab = await chrome.tabs.get(currentTabId);
          const field = step.infoType || 'url'; // url | title | both
          const name = String(step.name || `page_${field}`).trim();
          const val = field === 'title'
            ? (infoTab.title || '')
            : (field === 'both' ? { url: infoTab.url || '', title: infoTab.title || '' } : (infoTab.url || ''));
          targetValues[name] = val;
          ctxVars[name] = val;
          stepLog.push({ step: stepNo, topIndex, type, name, ok: true });
          continue;
        }

        // 执行自定义 JS 脚本（在目标网页 MAIN 世界运行，支持传入 arg 与 async return）
        if (type === 'eval_js') {
          const code = String(step.code || '').trim();
          if (!code) return failStep('INVALID_STEP', `第 ${stepNo} 步「执行 JS 脚本」未填写脚本代码`);
          const varName = String(step.name || 'js_result').trim() || 'js_result';
          const argVal = step.arg ?? '';
          try {
            const results = await chrome.scripting.executeScript({
              target: { tabId: currentTabId },
              world: 'MAIN',
              args: [code, argVal],
              func: async (jsSource, arg) => {
                try {
                  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
                  const fn = new AsyncFn('arg', jsSource);
                  const ret = await fn(arg);
                  return { ok: true, value: ret === undefined ? null : ret };
                } catch (err) {
                  return { ok: false, error: err && err.message ? err.message : String(err) };
                }
              },
            });
            const r = results && results[0] && results[0].result;
            if (!r || !r.ok) {
              return failStep('JS_ERROR', `第 ${stepNo} 步执行 JS 失败：${(r && r.error) || '无返回或被页面 CSP 限制'}`);
            }
            ctxVars[varName] = r.value;
            targetValues[varName] = r.value;
            const preview = typeof r.value === 'object' ? JSON.stringify(r.value).slice(0, 60) : String(r.value ?? '').slice(0, 60);
            stepLog.push({ step: stepNo, topIndex, type, name: varName, ok: true, detail: `${varName} = ${preview}` });
          } catch (err) {
            if (err && err.__bbIgnored) throw err;
            return failStep('JS_ERROR', `第 ${stepNo} 步执行 JS 异常：${err && err.message ? err.message : String(err)}`);
          }
          continue;
        }

        // 获取 Cookie（默认导出完整 Cookie 数组，支持直接保存为 .json 文件）
        if (type === 'get_cookie') {
          if (!config.capabilitiesConfig || !config.capabilitiesConfig.cookies) {
            return failStep('CAPABILITY_DISABLED', 'Cookie 读写能力默认已关闭，请在插件弹窗「安全与能力」中开启后再试');
          }
          const tabObj = (currentTabId && step.urlType !== 'manual')
            ? await chrome.tabs.get(currentTabId).catch(() => null)
            : null;
          const targetUrl = String(step.urlType === 'manual' ? (step.url || '') : (step.url || tabObj?.url || '')).trim();
          const ckCheck = checkUrlAllowed(targetUrl);
          if (!ckCheck.ok) {
            return failStep(ckCheck.code, `第 ${stepNo} 步获取 Cookie 被拦截: ${ckCheck.error}`);
          }
          const varName = String(step.name || 'cookies').trim() || 'cookies';
          const cookieName = String(step.cookieName || '').trim();
          let tabStoreId = '';
          if (currentTabId && step.urlType !== 'manual') {
            try {
              const stores = await chrome.cookies.getAllCookieStores();
              const matchedStore = Array.isArray(stores)
                ? stores.find(st => Array.isArray(st.tabIds) && st.tabIds.includes(currentTabId))
                : null;
              if (matchedStore && matchedStore.id) tabStoreId = matchedStore.id;
            } catch { /* ignore */ }
          }
          try {
            const queryOpts = { url: targetUrl };
            if (tabStoreId) queryOpts.storeId = tabStoreId;
            const list = await chrome.cookies.getAll(queryOpts);
            let outVal;
            if (cookieName) {
              const found = list.find(c => c.name === cookieName);
              outVal = found ? found.value : '';
            } else {
              outVal = list.map(c => {
                const entry = {
                  name: c.name,
                  value: c.value,
                  domain: c.domain,
                  path: c.path || '/',
                  secure: Boolean(c.secure),
                  httpOnly: Boolean(c.httpOnly),
                  sameSite: c.sameSite || 'unspecified',
                  hostOnly: Boolean(c.hostOnly),
                  session: Boolean(c.session),
                };
                if (!c.session && Number.isFinite(Number(c.expirationDate)) && Number(c.expirationDate) > 0) {
                  entry.expirationDate = Number(c.expirationDate);
                }
                return entry;
              });
            }
            ctxVars[varName] = outVal;
            targetValues[varName] = outVal;

            let saveNote = '';
            let saveWarn = '';
            if (step.saveFile && chrome.downloads) {
              let hostSlug = 'site';
              try {
                hostSlug = new URL(targetUrl).hostname || 'site';
              } catch { /* ignore */ }
              let rawName = String(step.filename || `cookies_${hostSlug}_${Date.now()}.json`).trim();
              if (!/\.json$/i.test(rawName)) rawName += '.json';
              const safeName = rawName.replace(/[<>:"/\\|?*]/g, '_');
              const fileContent = cookieName
                ? JSON.stringify({ [cookieName]: outVal }, null, 2)
                : JSON.stringify(outVal, null, 2);
              const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(fileContent)}`;
              try {
                await chrome.downloads.download({ url: dataUrl, filename: safeName, saveAs: false });
                saveNote = `，已保存文件 ${safeName}`;
              } catch (dlErr) {
                saveWarn = `（保存本地文件失败：${dlErr && dlErr.message ? dlErr.message : String(dlErr)}）`;
              }
            }
            stepLog.push({
              step: stepNo,
              topIndex,
              type,
              name: varName,
              ok: true,
              detail: (cookieName
                ? `读取 Cookie「${cookieName}」(${outVal ? '已获取' : '为空'})`
                : `读取到 ${list.length} 条 Cookie → ${varName}`) + saveNote + saveWarn,
              ...(saveWarn ? { warning: saveWarn } : {}),
            });
          } catch (err) {
            return failStep('COOKIE_ERROR', `第 ${stepNo} 步获取 Cookie 失败：${err && err.message ? err.message : String(err)}`);
          }
          continue;
        }

        // 监听网页接口（无感拦截 Fetch / XHR 响应，无需 CDP 授权弹窗）
        if (type === 'listen_network') {
          const netAction = step.netAction || 'start'; // start | collect | stop
          const urlFilter = String(step.urlFilter || '').trim();
          const varName = String(step.name || 'network_logs').trim() || 'network_logs';
          try {
            const results = await chrome.scripting.executeScript({
              target: { tabId: currentTabId },
              world: 'MAIN',
              args: [netAction, urlFilter],
              func: (action, filter) => {
                const MAX_RECORDS = 50;
                const MAX_BODY = 40000;
                if (action === 'start') {
                  if (!window.__bbNetHook) {
                    const origFetch = window.fetch;
                    const origOpen = XMLHttpRequest.prototype.open;
                    const origSend = XMLHttpRequest.prototype.send;
                    const state = { active: true, filter: filter || '', records: [], origFetch, origOpen, origSend };
                    const shouldKeep = (u) => !state.filter || String(u || '').includes(state.filter);
                    const pushRec = (rec) => {
                      if (!state.active || !shouldKeep(rec.url)) return;
                      state.records.push(rec);
                      if (state.records.length > MAX_RECORDS) state.records.shift();
                    };
                    window.fetch = async function (...args) {
                      const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
                      const method = (args[1] && args[1].method) || (args[0] && args[0].method) || 'GET';
                      const resp = await origFetch.apply(this, args);
                      if (state.active && shouldKeep(reqUrl)) {
                        const ct = (resp.headers && resp.headers.get('content-type')) || '';
                        // 跳过 SSE 流式响应，且异步非阻塞消费 clone，绝不阻塞目标网页的 fetch 返回
                        if (!/text\/event-stream/i.test(ct)) {
                          try {
                            const cloned = resp.clone();
                            cloned.text().then((rawTxt) => {
                              const text = String(rawTxt || '').slice(0, MAX_BODY);
                              let jsonVal = null;
                              try { jsonVal = JSON.parse(text); } catch { /* not json */ }
                              pushRec({ url: reqUrl, method: String(method).toUpperCase(), status: resp.status, body: text, json: jsonVal, ts: Date.now() });
                            }).catch(() => {});
                          } catch { /* ignore clone err */ }
                        }
                      }
                      return resp;
                    };
                    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
                      this.__bbNetMeta = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
                      return origOpen.apply(this, [method, url, ...rest]);
                    };
                    XMLHttpRequest.prototype.send = function (...args) {
                      this.addEventListener('load', () => {
                        const meta = this.__bbNetMeta || {};
                        if (!state.active || !shouldKeep(meta.url)) return;
                        try {
                          let text = '';
                          let jsonVal = null;
                          if (!this.responseType || this.responseType === 'text') {
                            text = typeof this.responseText === 'string' ? this.responseText.slice(0, MAX_BODY) : '';
                            try { jsonVal = JSON.parse(text); } catch { /* not json */ }
                          } else if (this.responseType === 'json') {
                            jsonVal = this.response;
                            try { text = JSON.stringify(this.response).slice(0, MAX_BODY); } catch { text = ''; }
                          } else {
                            text = `[${this.responseType}]`;
                          }
                          pushRec({ url: meta.url, method: meta.method, status: this.status, body: text, json: jsonVal, ts: Date.now() });
                        } catch { /* ignore */ }
                      });
                      return origSend.apply(this, args);
                    };
                    window.__bbNetHook = state;
                  } else {
                    window.__bbNetHook.active = true;
                    window.__bbNetHook.filter = filter || '';
                    window.__bbNetHook.records = [];
                  }
                  return { ok: true, count: 0 };
                }
                if (action === 'collect') {
                  const st = window.__bbNetHook;
                  const all = st ? [...st.records] : [];
                  const filtered = filter ? all.filter(r => String(r.url || '').includes(filter)) : all;
                  return { ok: true, hooked: Boolean(st), records: filtered, count: filtered.length };
                }
                if (action === 'stop') {
                  const st = window.__bbNetHook;
                  if (st) {
                    st.active = false;
                    if (st.origFetch) window.fetch = st.origFetch;
                    if (st.origOpen) XMLHttpRequest.prototype.open = st.origOpen;
                    if (st.origSend) XMLHttpRequest.prototype.send = st.origSend;
                    delete window.__bbNetHook;
                  }
                  return { ok: true, count: 0 };
                }
                return { ok: false, error: `未知监听动作：${action}` };
              },
            });
            const r = results && results[0] && results[0].result;
            if (!r || !r.ok) {
              return failStep('NETWORK_HOOK_ERROR', `第 ${stepNo} 步接口监听失败：${(r && r.error) || '注入失败'}`);
            }
            if (netAction === 'collect') {
              const recs = r.records || [];
              ctxVars[varName] = recs;
              targetValues[varName] = recs;
              const warn = r.hooked === false ? '当前页面未开启接口监听（或页面刷新后 Hook 失效）' : '';
              stepLog.push({
                step: stepNo,
                topIndex,
                type,
                name: varName,
                ok: true,
                detail: `捕获到 ${recs.length} 条接口响应 → ${varName}`,
                ...(warn ? { warning: warn } : {}),
              });
            } else if (netAction === 'start') {
              stepLog.push({ step: stepNo, topIndex, type, ok: true, detail: `已开启网页接口监听${urlFilter ? `（过滤：${urlFilter}）` : '（全部接口）'}` });
            } else {
              stepLog.push({ step: stepNo, topIndex, type, ok: true, detail: '已停止网页接口监听并还原' });
            }
          } catch (err) {
            if (err && err.__bbIgnored) throw err;
            return failStep('NETWORK_HOOK_ERROR', `第 ${stepNo} 步接口监听异常：${err && err.message ? err.message : String(err)}`);
          }
          continue;
        }

        // 设置 Cookie（支持单条与批量 JSON）
        if (type === 'set_cookie') {
          if (!config.capabilitiesConfig || !config.capabilitiesConfig.cookies) {
            return failStep('CAPABILITY_DISABLED', 'Cookie 读写能力默认已关闭，请在插件弹窗「安全与能力」中开启后再试');
          }
          const tabObj = (currentTabId && step.urlType !== 'manual')
            ? await chrome.tabs.get(currentTabId).catch(() => null)
            : null;
          const fallbackUrl = String(step.urlType === 'manual' ? (step.url || '') : (step.url || tabObj?.url || '')).trim();
          const ckMode = String(step.cookieMode || 'single').trim();
          let tabStoreId = '';
          if (currentTabId && step.urlType !== 'manual') {
            try {
              const stores = await chrome.cookies.getAllCookieStores();
              const matchedStore = Array.isArray(stores)
                ? stores.find(st => Array.isArray(st.tabIds) && st.tabIds.includes(currentTabId))
                : null;
              if (matchedStore && matchedStore.id) tabStoreId = matchedStore.id;
            } catch { /* ignore */ }
          }

          if (ckMode === 'json') {
            const rawJson = step.cookieJson;
            let parsed;
            if (rawJson && typeof rawJson === 'object') {
              parsed = rawJson;
            } else {
              const text = String(rawJson || '').trim();
              if (!text) return failStep('INVALID_STEP', `第 ${stepNo} 步「设置 Cookie」未提供 JSON 内容`);
              try {
                parsed = JSON.parse(text);
              } catch (err) {
                return failStep('INVALID_STEP', `第 ${stepNo} 步「设置 Cookie」JSON 解析失败：${err && err.message ? err.message : String(err)}`);
              }
            }
            if (!parsed || typeof parsed !== 'object') {
              return failStep('INVALID_STEP', `第 ${stepNo} 步「设置 Cookie」JSON 必须是数组或键值对象`);
            }
            let entries;
            let jsonFallbackUrl = fallbackUrl;
            if (Array.isArray(parsed)) {
              entries = parsed;
            } else if (Array.isArray(parsed.cookies)) {
              // 兼容 Playwright storageState / { url, cookies: [...], local_storage } 包装格式
              entries = parsed.cookies;
              if (!jsonFallbackUrl && typeof parsed.url === 'string' && parsed.url.trim()) {
                jsonFallbackUrl = parsed.url.trim();
              }
            } else {
              if (parsed.raw_cookies_exported === false || typeof parsed.encrypted === 'string') {
                return failStep('INVALID_STEP', `第 ${stepNo} 步「设置 Cookie」检测到加密元数据清单而非明文 Cookie JSON，请先导出标准 Cookie JSON`);
              }
              entries = Object.entries(parsed)
                .filter(([, v]) => v !== null && typeof v !== 'object' && typeof v !== 'boolean')
                .map(([k, v]) => ({ name: k, value: v }));
            }
            if (!entries.length) {
              return failStep('INVALID_STEP', `第 ${stepNo} 步「设置 Cookie」JSON 中没有可设置的 Cookie 条目`);
            }

            let baseProto = 'https:';
            try {
              if (jsonFallbackUrl) baseProto = new URL(jsonFallbackUrl).protocol || 'https:';
            } catch { /* ignore */ }

            const normalizeSameSite = (rawVal) => {
              const s = String(rawVal || '').trim().toLowerCase();
              if (s === 'no_restriction' || s === 'none') return 'no_restriction';
              if (s === 'lax') return 'lax';
              if (s === 'strict') return 'strict';
              return 'unspecified';
            };

            let successCount = 0;
            const errors = [];
            for (const item of entries) {
              if (!item || typeof item !== 'object') continue;
              const name = String(item.name || '').trim();
              if (!name) continue;
              const path = String(item.path || step.cookiePath || '/').trim() || '/';
              const rawDomain = String(item.domain || '').trim();
              let itemUrl = String(item.url || '').trim();
              if (!itemUrl) {
                if (rawDomain) {
                  const host = rawDomain.replace(/^\.+/, '');
                  const proto = item.secure ? 'https:' : baseProto;
                  itemUrl = `${proto}//${host}${path.startsWith('/') ? path : '/' + path}`;
                } else {
                  itemUrl = jsonFallbackUrl;
                }
              }
              if (!itemUrl) {
                errors.push(`${name}: 缺少目标网址`);
                continue;
              }
              const ckCheck = checkUrlAllowed(itemUrl);
              if (!ckCheck.ok) {
                return failStep(ckCheck.code, `第 ${stepNo} 步设置 Cookie「${name}」被拦截: ${ckCheck.error}`);
              }
              const sameSite = normalizeSameSite(item.sameSite);
              const isHostPrefix = name.startsWith('__Host-');
              const isSecure = Boolean(item.secure) || sameSite === 'no_restriction' || isHostPrefix || name.startsWith('__Secure-');
              const details = {
                url: itemUrl,
                name,
                value: String(item.value ?? ''),
                path: isHostPrefix ? '/' : path,
                secure: isSecure,
                httpOnly: Boolean(item.httpOnly),
                sameSite,
              };
              if (tabStoreId) details.storeId = tabStoreId;
              // 带前导点的 domain（如 .example.com）是跨子域 Cookie；不带前导点则按 host-only 写入（不传 domain，由 url 绑定主机）
              const isDomainCookie = rawDomain.startsWith('.') || item.hostOnly === false;
              if (rawDomain && isDomainCookie && !item.hostOnly && !isHostPrefix) {
                details.domain = rawDomain;
              }
              const expRaw = item.expirationDate !== undefined ? item.expirationDate : item.expires;
              const expNum = Number(expRaw);
              if (!item.session && !item.sessionCookie && expRaw !== null && expRaw !== '' && Number.isFinite(expNum) && expNum > 0) {
                details.expirationDate = expNum;
              }
              try {
                await chrome.cookies.set(details);
                successCount += 1;
              } catch (err) {
                errors.push(`${name}: ${err && err.message ? err.message : String(err)}`);
              }
            }
            if (successCount === 0) {
              return failStep('COOKIE_ERROR', `第 ${stepNo} 步批量设置 Cookie 失败：${errors.slice(0, 3).join('；') || '无有效条目'}`);
            }
            stepLog.push({
              step: stepNo,
              topIndex,
              type,
              ok: true,
              detail: errors.length
                ? `已批量设置 ${successCount} 条 Cookie（${errors.length} 条失败：${errors.slice(0, 2).join('；')}）`
                : `已批量设置 ${successCount} 条 Cookie`,
            });
            continue;
          }

          const ckCheck = checkUrlAllowed(fallbackUrl);
          if (!ckCheck.ok) {
            return failStep(ckCheck.code, `第 ${stepNo} 步设置 Cookie 被拦截: ${ckCheck.error}`);
          }
          const cookieName = String(step.cookieName || '').trim();
          if (!cookieName) return failStep('INVALID_STEP', `第 ${stepNo} 步「设置 Cookie」未填写 Cookie 名称`);
          try {
            const singleDetails = {
              url: fallbackUrl,
              name: cookieName,
              value: String(step.value ?? ''),
              path: String(step.cookiePath || '/').trim() || '/',
            };
            if (tabStoreId) singleDetails.storeId = tabStoreId;
            await chrome.cookies.set(singleDetails);
            stepLog.push({ step: stepNo, topIndex, type, ok: true, detail: `已设置 Cookie「${cookieName}」` });
          } catch (err) {
            return failStep('COOKIE_ERROR', `第 ${stepNo} 步设置 Cookie 失败：${err && err.message ? err.message : String(err)}`);
          }
          continue;
        }

        if (type === 'goto') {
          const check = checkUrlAllowed(step.url || '');
          if (!check.ok) {
            return failStep(check.code, `第 ${stepNo} 步跳转被拦截: ${check.error}`);
          }
          const gotoTimeoutSec = Math.max(1, Math.min(300, Number(step.timeoutSec) || 20));
          const shouldWaitLoad = step.waitForLoad !== false;
          const onTimeout = step.onTimeout || 'error';
          const beforeTab = await chrome.tabs.get(currentTabId).catch(() => null);
          const beforeUrl = beforeTab?.url || '';
          const navStart = Date.now();
          const totalGotoBudgetMs = capByTotal(gotoTimeoutSec * 1000);
          const gotoDeadline = navStart + totalGotoBudgetMs;

          let pushed = false;
          if (beforeUrl.startsWith('http://') || beforeUrl.startsWith('https://')) {
            try {
              await chrome.scripting.executeScript({
                target: { tabId: currentTabId },
                args: [check.url.href],
                func: (targetHref) => { window.location.assign(targetHref); },
              });
              pushed = true;
            } catch { /* fallback to tabs.update */ }
          }
          if (!pushed) {
            await chrome.tabs.update(currentTabId, { url: check.url.href });
          }

          let loadWarn = '';
          if (shouldWaitLoad) {
            const sameTargetUrl = beforeUrl && beforeUrl === check.url.href;
            const quickDeadline = navStart + 1800;
            let sawLoading = false;
            let completed = false;
            while (Date.now() < gotoDeadline) {
              if (abortSignal && abortSignal.aborted) {
                return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              await sleep(120, abortSignal);
              const cur = await chrome.tabs.get(currentTabId).catch(() => null);
              if (!cur) break;
              if (cur.status === 'loading') sawLoading = true;
              if (cur.status === 'complete' && cur.url && (cur.url !== beforeUrl || (sameTargetUrl && sawLoading))) {
                completed = true;
                break;
              }
              if (sameTargetUrl && !sawLoading && Date.now() > quickDeadline) {
                completed = true;
                break;
              }
            }
            if (!completed) {
              const remGotoSec = Math.max(0.2, (gotoDeadline - Date.now()) / 1000);
              if (Date.now() >= gotoDeadline) {
                if (onTimeout === 'stop_load') {
                  await chrome.scripting.executeScript({
                    target: { tabId: currentTabId },
                    func: () => { try { window.stop(); } catch { /* ignore */ } },
                  }).catch(() => {});
                  loadWarn = `第 ${stepNo} 步跳转加载超过 ${gotoTimeoutSec}s，已停止加载并继续`;
                } else {
                  const fr = failStep('TIMEOUT', `第 ${stepNo} 步跳转网页加载超时（超过 ${gotoTimeoutSec} 秒）`);
                  if (!fr.ok) return fr;
                  continue;
                }
              } else {
                const loadRes = await waitPageLoadWithPolicy(currentTabId, {
                  timeoutSec: remGotoSec,
                  onTimeout,
                  actionLabel: `第 ${stepNo} 步跳转网页加载`,
                });
                if (!loadRes.ok) {
                  if (loadRes.cancelled) return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: loadRes.error };
                  const fr = failStep(loadRes.errorCode || 'TIMEOUT', loadRes.error);
                  if (!fr.ok) return fr;
                  continue;
                }
                loadWarn = loadRes.warning || '';
              }
            }
          }
          const afterTab = await chrome.tabs.get(currentTabId);
          updateBrowserVarMeta(currentTabId, afterTab.url, afterTab.title);
          const finalCheck = checkUrlAllowed(afterTab.url || check.url.href);
          if (!finalCheck.ok) {
            return failStep('DOMAIN_BLOCKED', `第 ${stepNo} 步跳转至未授权域名: ${afterTab.url || ''}`);
          }
          stepLog.push({ step: stepNo, topIndex, type, url: afterTab.url, ok: true, ...(loadWarn ? { warning: loadWarn } : {}) });
          await runAfterDelay();
          continue;
        }

        if (type === 'switch_tab') {
          const target = step.target !== undefined ? step.target : (step.tabIndex !== undefined ? step.tabIndex : 'newest');
          const waitLimit = Math.min(remaining, Math.max(500, Number(step.timeoutMs) || 6000));
          const waitDeadline = Date.now() + waitLimit;
          const startTabCount = taskTabs.length;
          let switchWarn = '';

          if (target === 'newest' && taskTabs.length <= Math.max(1, activeIndex + 1)) {
            while (Date.now() < waitDeadline && taskTabs.length <= startTabCount) {
              if (abortSignal && abortSignal.aborted) {
                return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              await sleep(150, abortSignal);
            }
            if (taskTabs.length <= startTabCount && activeIndex === taskTabs.length - 1) {
              switchWarn = '未检测到新打开的子标签页，保留在当前标签页';
            }
          } else if (typeof target === 'number' && taskTabs.length <= target) {
            while (Date.now() < waitDeadline && taskTabs.length <= target) {
              if (abortSignal && abortSignal.aborted) {
                return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              await sleep(150, abortSignal);
            }
          }

          let nextIdx = activeIndex;
          if (target === 'newest') nextIdx = taskTabs.length - 1;
          else if (target === 'previous') nextIdx = Math.max(0, activeIndex - 1);
          else if (target === 'main') nextIdx = 0;
          else if (typeof target === 'number' && Number.isFinite(target)) nextIdx = target;
          else if (typeof step.tabIndex === 'number' && Number.isFinite(step.tabIndex)) nextIdx = step.tabIndex;

          if (nextIdx < 0 || nextIdx >= taskTabs.length) {
            return failStep('EXECUTION_ERROR', `第 ${stepNo} 步切换标签页失败：目标索引 ${nextIdx} 超出范围（当前共 ${taskTabs.length} 个标签页）`);
          }

          activeIndex = nextIdx;
          currentTabId = taskTabs[activeIndex];
          await waitForTabComplete(currentTabId, Math.min(remaining, 25000), abortSignal);
          let targetTab = (await waitForTabUrlCommitted(currentTabId, 400, abortSignal))
            || (await chrome.tabs.get(currentTabId));
          // Chromium 对后台 window.open('about:blank') 弹窗可能延迟提交初始文档（url===''），短时唤醒该标签以完成提交
          if (targetTab && !targetTab.url && createdChildTabIds.has(currentTabId)) {
            await chrome.tabs.update(currentTabId, { active: true }).catch(() => {});
            targetTab = (await waitForTabUrlCommitted(currentTabId, 1500, abortSignal))
              || (await chrome.tabs.get(currentTabId));
          }
          const targetTabUrl = String(targetTab.url || '');
          const isAuthorizedBlankPopup = (targetTabUrl === 'about:blank' || targetTabUrl === 'about:srcdoc' || !targetTabUrl)
            && createdChildTabIds.has(currentTabId);
          if (!isAuthorizedBlankPopup) {
            const finalCheck = checkUrlAllowed(targetTabUrl);
            if (!finalCheck.ok) {
              return failStep('DOMAIN_BLOCKED', `第 ${stepNo} 步目标标签页域名未授权: ${targetTabUrl}`);
            }
          }
          stepLog.push({
            step: stepNo,
            topIndex,
            type,
            tabIndex: activeIndex,
            url: targetTab.url,
            ok: true,
            ...(switchWarn ? { warning: switchWarn } : {}),
          });
          await runAfterDelay();
          continue;
        }

        if (type === 'close_tab') {
          const closeMode = step.closeMode || 'specified'; // specified | all
          if (closeMode === 'all') {
            let closedCount = 0;
            for (const tid of [...createdChildTabIds]) {
              try { await chrome.tabs.remove(tid); closedCount += 1; } catch { /* ignore */ }
              await untrackResource('tab', tid);
              createdChildTabIds.delete(tid);
              const pos = taskTabs.indexOf(tid);
              if (pos >= 0) taskTabs.splice(pos, 1);
            }
            for (const [bName, tid] of [...browserHandles.entries()]) {
              if (!taskTabs.includes(tid)) {
                browserHandles.delete(bName);
                delete ctxVars[bName];
              }
            }
            activeIndex = taskTabs.length ? taskTabs.length - 1 : -1;
            stepLog.push({ step: stepNo, topIndex, type, ok: true, detail: `已关闭任务打开的全部网页（共 ${closedCount} 个）` });
            await runAfterDelay();
            continue;
          }
          const bVar = String(step.browserVar || '').trim();
          const targetCloseId = bVar ? currentTabId : (taskTabs.length > 0 ? taskTabs[activeIndex] : null);
          if (targetCloseId) {
            const idxInList = taskTabs.indexOf(targetCloseId);
            if (idxInList >= 0) taskTabs.splice(idxInList, 1);
            createdChildTabIds.delete(targetCloseId);
            try { await chrome.tabs.remove(targetCloseId); } catch { /* ignore */ }
            await untrackResource('tab', targetCloseId);
            for (const [bn, tid] of [...browserHandles.entries()]) {
              if (tid === targetCloseId) {
                browserHandles.delete(bn);
                delete ctxVars[bn];
              }
            }
            activeIndex = taskTabs.length ? Math.max(0, Math.min(activeIndex, taskTabs.length - 1)) : -1;
          }
          stepLog.push({ step: stepNo, topIndex, type, tabIndex: activeIndex, ok: true, ...(bVar ? { detail: `已关闭指定网页对象 {{${bVar}}}` } : {}) });
          await runAfterDelay();
          continue;
        }

        // 条件分支（扁平风格：IF / Else IF / Else / End IF，支持判断变量与判断网页元素）
        if (type === '__compiled_if') {
          let executedBranch = false;
          for (const br of (step.branches || [])) {
            const evalRes = await evalCondition(br.condStep);
            if (evalRes.error) {
              stepLog.push({ step: stepLog.length + 1, topIndex: br.topIndex, type: br.condStep.type, ok: false, errorCode: evalRes.errorCode, error: evalRes.error });
              return { ok: false, errorCode: evalRes.errorCode || 'EXECUTION_ERROR', error: evalRes.error, failedStep: stepLog.length, failedTopIndex: br.topIndex };
            }
            stepLog.push({
              step: stepLog.length + 1,
              topIndex: br.topIndex,
              type: br.condStep.type,
              ok: true,
              detail: evalRes.summary,
              usedSelector: evalRes.usedSelector,
            });
            if (evalRes.matched) {
              executedBranch = true;
              if (br.steps.length) {
                const subRes = await executeStepList(br.steps, targetValues, targetDiags, depth + 1, subflowName);
                if (!subRes.ok || subRes.control) return subRes;
              }
              break;
            }
          }
          if (!executedBranch && Array.isArray(step.elseSteps) && step.elseSteps.length) {
            stepLog.push({ step: stepLog.length + 1, topIndex: step._elseTopIndex, type: 'else_block', ok: true, detail: '前面条件均不成立，进入 Else 分支' });
            const elseRes = await executeStepList(step.elseSteps, targetValues, targetDiags, depth + 1, subflowName);
            if (!elseRes.ok || elseRes.control) return elseRes;
          }
          continue;
        }

        // 扁平循环块（For 次数循环 / ForEach 列表循环 / While 条件循环，支持 Break / Continue）
        if (type === '__compiled_loop') {
          const kind = step.loopKind;
          const rawCfg = resolveStepVars(step.rawStep || {}, ctxVars);
          const bodySteps = Array.isArray(step.bodySteps) ? step.bodySteps : [];
          const indexVar = String(rawCfg.indexVar || 'loop_index').trim() || 'loop_index';
          const collectVar = String(rawCfg.collectVar || '').trim();
          const collected = [];
          let iterationsDone = 0;

          if (kind === 'loop_times') {
            const hasRange = rawCfg.stop !== undefined && rawCfg.stop !== '' && rawCfg.stop !== null;
            const hasStart = rawCfg.start !== undefined && rawCfg.start !== '' && rawCfg.start !== null;
            const hasStep = rawCfg.step !== undefined && rawCfg.step !== '' && rawCfg.step !== null;
            const startNum = hasRange ? (hasStart && Number.isFinite(Number(rawCfg.start)) ? Number(rawCfg.start) : 1) : 1;
            const stopNum = hasRange ? Number(rawCfg.stop) : Math.max(0, Number(rawCfg.count) || 0);
            const stepNum = hasRange ? (hasStep && Number.isFinite(Number(rawCfg.step)) ? Number(rawCfg.step) : 1) : 1;
            const safeStep = stepNum === 0 ? 1 : stepNum;
            let guard = 0;
            for (let cur = startNum; (safeStep > 0 ? cur <= stopNum : cur >= stopNum) && guard < 500; cur += safeStep, guard += 1) {
              if (abortSignal && abortSignal.aborted) {
                return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              if (hasTotalLimit && getRemaining() <= 0) {
                return failStep('TIMEOUT', `For 循环在第 ${guard + 1} 轮时超时`);
              }
              ctxVars[indexVar] = cur;
              const iterValues = collectVar ? {} : targetValues;
              const iterDiags = collectVar ? {} : targetDiags;
              const subRes = await executeStepList(bodySteps, iterValues, iterDiags, depth + 1, subflowName);
              if (!subRes.ok) return subRes;
              iterationsDone += 1;
              if (collectVar && Object.keys(iterValues).length > 0) collected.push(iterValues);
              if (subRes.control === 'break') break;
              if (subRes.control === 'continue') continue;
            }
          } else if (kind === 'loop_dict') {
            const rawDictKey = String(step.rawStep?.dictVar || '').trim();
            const directKey = rawDictKey.replace(/^\{\{\s*|\s*\}\}$/g, '');
            let dictObj = null;
            if (directKey && ctxVars[directKey] && typeof ctxVars[directKey] === 'object' && !Array.isArray(ctxVars[directKey])) {
              dictObj = ctxVars[directKey];
            } else {
              try {
                const parsed = JSON.parse(String(rawCfg.dictVar || '{}'));
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) dictObj = parsed;
              } catch { /* ignore */ }
            }
            const entries = dictObj ? Object.entries(dictObj) : [];
            const keyVar = String(rawCfg.keyVar || 'loop_key').trim() || 'loop_key';
            const valueVar = String(rawCfg.valueVar || 'loop_value').trim() || 'loop_value';
            for (let iter = 0; iter < Math.min(entries.length, 500); iter += 1) {
              if (abortSignal && abortSignal.aborted) {
                return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              if (hasTotalLimit && getRemaining() <= 0) {
                return failStep('TIMEOUT', `ForEach 字典循环在第 ${iter + 1} 项时超时`);
              }
              ctxVars[indexVar] = iter + 1;
              ctxVars[keyVar] = entries[iter][0];
              ctxVars[valueVar] = entries[iter][1];
              const iterValues = collectVar ? {} : targetValues;
              const iterDiags = collectVar ? {} : targetDiags;
              const subRes = await executeStepList(bodySteps, iterValues, iterDiags, depth + 1, subflowName);
              if (!subRes.ok) return subRes;
              iterationsDone += 1;
              if (collectVar && Object.keys(iterValues).length > 0) collected.push(iterValues);
              if (subRes.control === 'break') break;
              if (subRes.control === 'continue') continue;
            }
          } else if (kind === 'loop_list') {
            const rawListKey = String(step.rawStep?.listVar || '').trim();
            let items = [];
            const directKey = rawListKey.replace(/^\{\{\s*|\s*\}\}$/g, '');
            if (directKey && Array.isArray(ctxVars[directKey])) {
              items = ctxVars[directKey];
            } else {
              const resolvedStr = String(rawCfg.listVar || '').trim();
              if (resolvedStr.startsWith('[')) {
                try {
                  const parsed = JSON.parse(resolvedStr);
                  if (Array.isArray(parsed)) items = parsed;
                } catch { /* fallback split */ }
              }
              if (!items.length && resolvedStr) {
                items = resolvedStr.split(/[\n,，]+/).map(x => x.trim()).filter(Boolean);
              }
            }
            const itemVar = String(rawCfg.itemVar || 'item').trim() || 'item';
            for (let iter = 0; iter < Math.min(items.length, 500); iter += 1) {
              if (abortSignal && abortSignal.aborted) {
                return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              if (hasTotalLimit && getRemaining() <= 0) {
                return failStep('TIMEOUT', `ForEach 列表循环在第 ${iter + 1} 项时超时`);
              }
              ctxVars[indexVar] = iter + 1;
              ctxVars[itemVar] = items[iter];
              const iterValues = collectVar ? {} : targetValues;
              const iterDiags = collectVar ? {} : targetDiags;
              const subRes = await executeStepList(bodySteps, iterValues, iterDiags, depth + 1, subflowName);
              if (!subRes.ok) return subRes;
              iterationsDone += 1;
              if (collectVar && Object.keys(iterValues).length > 0) collected.push(iterValues);
              if (subRes.control === 'break') break;
              if (subRes.control === 'continue') continue;
            }
          } else if (kind === 'loop_elements') {
            // 循环相似元素(web)：通过统一 Frame 路由匹配相似元素列表，按起止索引切片后逐项循环执行子步骤
            const tabRes = resolveTargetTabId(rawCfg);
            if (!tabRes.ok) return failStep(tabRes.errorCode, tabRes.error);
            const loopTabId = tabRes.tabId;
            const tabBeforeLoop = await chrome.tabs.get(loopTabId);
            if (tabBeforeLoop.status !== 'complete') {
              await waitForTabComplete(loopTabId, Math.min(remaining, 20000), abortSignal);
            }
            const fetchStep = {
              ...rawCfg,
              type: 'get_elements',
              operation: rawCfg.operation || 'element',
            };
            if (fetchStep.parentVar) {
              const pv = ctxVars[String(fetchStep.parentVar).trim()];
              if (!pv || typeof pv !== 'object' || !pv.handleId) {
                return failStep('STALE_ELEMENT', `第 ${stepNo} 步循环相似元素引用的父元素变量「${fetchStep.parentVar}」无效或未找到`);
              }
              fetchStep._resolvedParentHandle = pv.handleId;
              if (typeof pv.frameId === 'number') {
                fetchStep._resolvedFrameId = pv.frameId;
                fetchStep._resolvedFramePath = pv.framePath || `frame:${pv.frameId}`;
              }
              if (pv.docGen) fetchStep._resolvedDocGen = pv.docGen;
            }
            const fetchLoopItems = async () => {
              const loopFrame = await resolveFrameForStep(loopTabId, fetchStep, config, bypassDomainCheck, deadlineAt, abortSignal);
              if (!loopFrame.ok) return { ok: false, errorCode: loopFrame.errorCode || 'NOT_FOUND', error: loopFrame.error };
              const resp = await withAbortTimeout(
                chrome.tabs.sendMessage(
                  loopTabId,
                  {
                    type: 'bridge:runReplayStep',
                    step: fetchStep,
                    stepIndex: stepNo - 1,
                    timeoutMs: capByTotal(Math.max(2000, Number(rawCfg.timeoutMs) || 20000)),
                    frameScoped: Boolean(loopFrame.frameScoped),
                    taskId,
                    deadlineAt,
                  },
                  { frameId: loopFrame.frameId }
                ),
                capByTotal(Math.max(3000, (Number(rawCfg.timeoutMs) || 20000) + 1500)),
                abortSignal,
                '循环相似元素获取超时'
              );
              if (!resp || !resp.ok) {
                return { ok: false, errorCode: (resp && resp.errorCode) || 'NOT_FOUND', error: (resp && resp.error) || `第 ${stepNo} 步循环相似元素未匹配到元素` };
              }
              const attachFrameMeta = (item) => (
                item && typeof item === 'object' && item.__type === 'WebElement'
                  ? { ...item, tabId: loopTabId, frameId: loopFrame.frameId, framePath: resp.framePath || loopFrame.framePath, docGen: resp.docGen || loopFrame.docGen || '' }
                  : item
              );
              return {
                ok: true,
                items: Array.isArray(resp.value) ? resp.value.map(attachFrameMeta) : [],
                resolvedStartIndex: Number.isFinite(Number(resp.resolvedStartIndex)) ? Number(resp.resolvedStartIndex) : Math.max(0, Number(rawCfg.startIndex) || 0),
              };
            };
            const initialFetch = await fetchLoopItems();
            if (!initialFetch.ok) {
              return failStep(initialFetch.errorCode, initialFetch.error);
            }
            let items = initialFetch.items;
            const totalCount = Math.min(items.length, 500);
            const itemVar = String(rawCfg.itemVar || 'web_loop_element').trim() || 'web_loop_element';
            const startOffset = initialFetch.resolvedStartIndex;
            const rebindEach = Boolean(rawCfg.rebindEachIteration) && (fetchStep.operation === 'element');
            for (let iter = 0; iter < totalCount; iter += 1) {
              if (abortSignal && abortSignal.aborted) {
                return { ok: false, errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              if (hasTotalLimit && getRemaining() <= 0) {
                return failStep('TIMEOUT', `循环相似元素在第 ${iter + 1} 项时超时`);
              }
              let curItem = items[iter];
              if (rebindEach && iter > 0) {
                const refetched = await fetchLoopItems();
                if (!refetched.ok) return failStep(refetched.errorCode, refetched.error);
                if (iter >= refetched.items.length) break;
                items = refetched.items;
                curItem = items[iter];
              }
              ctxVars[indexVar] = startOffset + iter;
              ctxVars[itemVar] = curItem;
              const iterValues = collectVar ? {} : targetValues;
              const iterDiags = collectVar ? {} : targetDiags;
              const subRes = await executeStepList(bodySteps, iterValues, iterDiags, depth + 1, subflowName);
              if (!subRes.ok) return subRes;
              iterationsDone += 1;
              if (collectVar && Object.keys(iterValues).length > 0) collected.push(iterValues);
              if (subRes.control === 'break') break;
              if (subRes.control === 'continue') continue;
            }
          } else if (kind === 'loop_while') {
            const maxIter = Math.max(1, Math.min(200, Number(rawCfg.maxIterations) || 20));
            for (let iter = 0; iter < maxIter; iter += 1) {
              if (hasTotalLimit && getRemaining() <= 0) {
                return failStep('TIMEOUT', `While 条件循环在第 ${iter + 1} 轮时超时`);
              }
              const condRes = await evalCondition(step.rawStep);
              if (condRes.error) {
                stepLog.push({ step: stepLog.length + 1, topIndex: step._topIndex, type: kind, ok: false, errorCode: condRes.errorCode, error: condRes.error });
                return { ok: false, errorCode: condRes.errorCode || 'EXECUTION_ERROR', error: condRes.error, failedStep: stepLog.length, failedTopIndex: step._topIndex };
              }
              if (!condRes.matched) break;
              ctxVars[indexVar] = iter + 1;
              const iterValues = collectVar ? {} : targetValues;
              const iterDiags = collectVar ? {} : targetDiags;
              const subRes = await executeStepList(bodySteps, iterValues, iterDiags, depth + 1, subflowName);
              if (!subRes.ok) return subRes;
              iterationsDone += 1;
              if (collectVar && Object.keys(iterValues).length > 0) collected.push(iterValues);
              if (subRes.control === 'break') break;
              if (subRes.control === 'continue') continue;
            }
          }

          if (collectVar) {
            targetValues[collectVar] = collected;
            ctxVars[collectVar] = collected;
          }
          stepLog.push({
            step: stepLog.length + 1,
            topIndex: step._topIndex,
            type: kind,
            ok: true,
            iterations: iterationsDone,
            detail: `循环完成，共执行 ${iterationsDone} 轮${collectVar ? `（汇总至 ${collectVar}）` : ''}`,
          });
          continue;
        }

        // 扁平化 Try / Catch / Finally 执行块
        if (type === '__compiled_try') {
          const trySteps = Array.isArray(step.trySteps) ? step.trySteps : [];
          const catchSteps = Array.isArray(step.catchSteps) ? step.catchSteps : [];
          const finallySteps = Array.isArray(step.finallySteps) ? step.finallySteps : [];
          const errVarName = String(step.errorVar || 'error_msg').trim() || 'error_msg';
          let blockFailRes = null;
          let pendingControl = null;

          stepLog.push({ step: stepNo, topIndex: step._topIndex, type: 'try_block', ok: true });
          const tryRes = await executeStepList(trySteps, targetValues, targetDiags, depth + 1, subflowName);
          if (tryRes.ok && tryRes.control) pendingControl = tryRes.control;

          if (!tryRes.ok) {
            // 用户手动停止任务时绝不可被 Catch 吞掉
            if (tryRes.errorCode === 'CANCELLED') {
              return tryRes;
            }
            const hasCatch = step._catchTopIndex != null || catchSteps.length > 0;
            if (!hasCatch) {
              // 仅有 Try/Finally 无 Catch 时，不可吞掉异常，执行完 Finally 后重新抛出
              blockFailRes = tryRes;
            } else {
              // 将 Try 内触发异常的那条日志转为「已被 Catch 捕获」警告，不显示为未捕获致命中断
              const lastLog = stepLog[stepLog.length - 1];
              if (lastLog && !lastLog.ok) {
                lastLog.ignored = true;
                lastLog.warning = `异常已被 Catch 捕获：${lastLog.error || ''}`;
              }
              const errText = tryRes.error || '执行异常';
              ctxVars.__lastError = errText;
              ctxVars[errVarName] = errText;
              targetValues[errVarName] = errText;
              if (step._catchTopIndex != null) {
                stepLog.push({
                  step: stepLog.length + 1,
                  topIndex: step._catchTopIndex,
                  type: 'catch_block',
                  ok: true,
                  warning: `已捕获异常并存入 {{${errVarName}}}：${errText}`,
                });
              }
              if (catchSteps.length) {
                const catchRes = await executeStepList(catchSteps, targetValues, targetDiags, depth + 1, subflowName);
                if (!catchRes.ok) {
                  blockFailRes = catchRes;
                } else if (catchRes.control) {
                  pendingControl = catchRes.control;
                }
              }
            }
          }

          if (step._finallyTopIndex != null) {
            stepLog.push({ step: stepLog.length + 1, topIndex: step._finallyTopIndex, type: 'finally_block', ok: true });
          }
          if (finallySteps.length) {
            const finRes = await executeStepList(finallySteps, targetValues, targetDiags, depth + 1, subflowName);
            if (!finRes.ok && !blockFailRes) {
              blockFailRes = finRes;
            } else if (finRes.ok && finRes.control) {
              pendingControl = finRes.control;
            }
          }
          if (step._endTopIndex != null && !blockFailRes) {
            stepLog.push({ step: stepLog.length + 1, topIndex: step._endTopIndex, type: 'end_try', ok: true });
          }
          if (blockFailRes) return blockFailRes;
          if (pendingControl) return { ok: true, control: pendingControl };
          continue;
        }

        // 页面内交互/提取步骤：先等页面就绪，后续由 discoverTabFrames 按白名单仅向获准 Frame 注入 content.js
        const stepStartedAt = Date.now();
        const tabBefore = await chrome.tabs.get(currentTabId);
        if (tabBefore.status !== 'complete') {
          await waitForTabComplete(currentTabId, Math.min(remaining, 20000), abortSignal);
        }

        // for_each 批量采集增强：支持翻页点击 / 滚动加载 / 去重 / 重复页停止 / 连续无新增停止 / 保留部分结果 / 容器滚动 / parentVar
        const rawNextSel = step.nextSelector || step.nextPageSelector || '';
        const nextSels = Array.isArray(step.nextSelectors) && step.nextSelectors.length
          ? step.nextSelectors
          : (Array.isArray(rawNextSel) ? rawNextSel : (rawNextSel ? [rawNextSel] : []));
        const paginationMode = step.paginationMode || (nextSels.length ? 'click_next' : 'none');
        const isMultiPageForEach = type === 'for_each' && (
          (Number(step.maxPages) > 1 && (paginationMode === 'scroll_bottom' || nextSels.length > 0))
          || Boolean(step.dedupeBy)
        );
        if (isMultiPageForEach) {
          const name = String(step.name || `step_${stepNo}`).trim();
          const maxPages = Math.max(1, Math.min(100, Number(step.maxPages) || 1));
          const pageDelayMs = Math.max(100, Math.min(15000, Number(step.pageDelayMs ?? step.waitAfterNextMs) || 800));
          // 无限滚动模式默认按整行去重，避免重复输出已采 DOM 节点
          const dedupeBy = String(step.dedupeBy || (paginationMode === 'scroll_bottom' ? '__row__' : '')).trim();
          const stopOnDuplicatePage = step.stopOnDuplicatePage !== false;
          const maxEmptyPages = Math.max(1, Math.min(10, Number(step.maxEmptyPages) || 1));
          const keepPartialOnError = step.keepPartialOnError !== false;
          const forEachStep = { ...step };
          if (forEachStep.parentVar) {
            const pv = ctxVars[String(forEachStep.parentVar).trim()];
            if (!pv || typeof pv !== 'object' || !pv.handleId) {
              return failStep('STALE_ELEMENT', `第 ${stepNo} 步批量采集引用的父元素变量「${forEachStep.parentVar}」无效或未找到`);
            }
            forEachStep._resolvedParentHandle = pv.handleId;
            if (typeof pv.frameId === 'number') forEachStep._resolvedFrameId = pv.frameId;
            if (pv.docGen) forEachStep._resolvedDocGen = pv.docGen;
          }
          const seenKeys = new Set();
          const seenPageFingerprints = new Set();
          const merged = [];
          let pagesDone = 0;
          let duplicatesSkipped = 0;
          let emptyStreak = 0;
          let stopReason = 'max_pages_reached';
          let partial = false;
          let lastDiag = {};
          let forEachFrameId = null;
          const initialFrame = await resolveFrameForStep(currentTabId, forEachStep, config, bypassDomainCheck, deadlineAt, abortSignal);
          if (!initialFrame.ok) return failStep(initialFrame.errorCode || 'NOT_FOUND', initialFrame.error || '无法定位采集 Frame');
          forEachFrameId = initialFrame.frameId;
          const fingerprint = (value) => {
            const raw = JSON.stringify(value);
            let hash = 1469598103934665603n;
            for (let i = 0; i < raw.length; i += 1) {
              hash ^= BigInt(raw.charCodeAt(i));
              hash = BigInt.asUintN(64, hash * 1099511628211n);
            }
            return hash.toString(16);
          };

          const rowKey = (row) => {
            if (!dedupeBy) return '';
            if (dedupeBy === '__row__') return JSON.stringify(row);
            if (row && typeof row === 'object' && Object.prototype.hasOwnProperty.call(row, dedupeBy)) {
              return String(row[dedupeBy] ?? '');
            }
            return JSON.stringify(row);
          };

          for (let pg = 0; pg < maxPages; pg += 1) {
            if (abortSignal && abortSignal.aborted) {
              if (keepPartialOnError && merged.length > 0) {
                targetValues[name] = merged;
                ctxVars[name] = merged;
              }
              return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
            }
            const pgRem = deadlineAt - Date.now();
            if (pgRem <= 0) {
              if (keepPartialOnError && merged.length > 0) {
                partial = true;
                stopReason = 'timeout_partial_saved';
                break;
              }
              return failStep('TIMEOUT', `多页批量抓取「${name}」在第 ${pg + 1} 页时超时`);
            }
            const pgResp = await withAbortTimeout(
              chrome.tabs.sendMessage(
                currentTabId,
                {
                  type: 'bridge:runReplayStep',
                  step: forEachStep,
                  frameScoped: true,
                  stepIndex: stepNo - 1,
                  timeoutMs: Math.max(1500, pgRem),
                  taskId,
                  deadlineAt,
                },
                { frameId: forEachFrameId }
              ),
              Math.max(2500, pgRem + 1000),
              abortSignal,
              `多页采集第 ${pg + 1} 页响应超时`
            );
            if (!pgResp || !pgResp.ok) {
              if (pgResp && pgResp.errorCode === 'CANCELLED') {
                return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              if (keepPartialOnError && merged.length > 0) {
                partial = true;
                stopReason = `page_${pg + 1}_error:${(pgResp && pgResp.errorCode) || 'EXECUTION_ERROR'}`;
                break;
              }
              return failStep((pgResp && pgResp.errorCode) || 'EXECUTION_ERROR', (pgResp && pgResp.error) || `第 ${pg + 1} 页抓取失败`);
            }
            const pageItems = Array.isArray(pgResp.value) ? pgResp.value : [];
            if (pg === 0 && pageItems.length === 0 && (pgResp.diagnostic?.matchedCount || 0) === 0) {
              return failStep('NOT_FOUND', `第 ${stepNo} 步批量抓取「${name}」首页未匹配到任何列表元素`);
            }

            const pageFp = pageItems.length ? fingerprint(pageItems) : '';
            if (pg > 0 && stopOnDuplicatePage && pageFp && seenPageFingerprints.has(pageFp)) {
              stopReason = 'duplicate_page_detected';
              break;
            }
            if (pageFp) seenPageFingerprints.add(pageFp);

            let addedThisPage = 0;
            for (const row of pageItems) {
              if (dedupeBy) {
                const k = rowKey(row);
                if (seenKeys.has(k)) {
                  duplicatesSkipped += 1;
                  continue;
                }
                seenKeys.add(k);
              }
              merged.push(row);
              addedThisPage += 1;
            }
            lastDiag = pgResp.diagnostic || {};
            pagesDone += 1;

            if (pg > 0 && addedThisPage === 0) {
              emptyStreak += 1;
              if (emptyStreak >= maxEmptyPages) {
                stopReason = 'no_new_items';
                break;
              }
            } else {
              emptyStreak = 0;
            }

            if (pg + 1 < maxPages) {
              if (paginationMode === 'scroll_bottom') {
                const hasContainer = Boolean(step.containerSelector || (Array.isArray(step.containerSelectors) && step.containerSelectors.length));
                const scrollStep = hasContainer
                  ? { type: 'scroll', scrollMode: 'container_bottom', containerSelector: step.containerSelector, containerSelectors: step.containerSelectors }
                  : { type: 'scroll', scrollMode: 'bottom' };
                await withAbortTimeout(
                  chrome.tabs.sendMessage(
                    currentTabId,
                    {
                      type: 'bridge:runReplayStep',
                      step: scrollStep,
                      frameScoped: true,
                      stepIndex: pg,
                      timeoutMs: 4000,
                      taskId,
                      deadlineAt,
                    },
                    { frameId: forEachFrameId }
                  ),
                  5000,
                  abortSignal,
                  '滚动翻页超时'
                ).catch(() => {});
                await sleep(Math.min(pageDelayMs, Math.max(0, deadlineAt - Date.now())), abortSignal);
              } else if (paginationMode === 'click_next' && nextSels.length) {
                const nextCheck = await withAbortTimeout(
                  chrome.tabs.sendMessage(
                    currentTabId,
                    {
                      type: 'bridge:checkCondition',
                      selectors: nextSels,
                      frameScoped: true,
                    },
                    { frameId: forEachFrameId }
                  ),
                  4000,
                  abortSignal,
                  '检测下一页按钮超时'
                ).catch(() => null);
                if (!nextCheck || !nextCheck.exists || nextCheck.disabled) {
                  stopReason = 'next_button_disabled_or_missing';
                  break;
                }
                let clickResp = null;
                let clickNavigated = false;
                try {
                  clickResp = await withAbortTimeout(
                    chrome.tabs.sendMessage(
                      currentTabId,
                      {
                        type: 'bridge:runReplayStep',
                        step: { type: 'click', selectors: nextSels },
                        frameScoped: true,
                        stepIndex: pg,
                        timeoutMs: Math.min(6000, Math.max(1000, deadlineAt - Date.now())),
                        taskId,
                        deadlineAt,
                      },
                      { frameId: forEachFrameId }
                    ),
                    Math.min(7500, Math.max(2000, deadlineAt - Date.now())),
                    abortSignal,
                    '点击下一页超时'
                  );
                } catch {
                  clickNavigated = true;
                  await sleep(150, abortSignal);
                  await waitForTabComplete(currentTabId, Math.min(20000, Math.max(1000, deadlineAt - Date.now())), abortSignal).catch(() => {});
                }
                if (!clickNavigated && clickResp && !clickResp.ok) {
                  if (keepPartialOnError && merged.length > 0) {
                    partial = true;
                    stopReason = `next_click_failed:${clickResp.errorCode || 'EXECUTION_ERROR'}`;
                    break;
                  }
                  return failStep(clickResp.errorCode || 'EXECUTION_ERROR', clickResp.error || `第 ${pg + 1} 页点击下一页失败`);
                }
                await sleep(Math.min(pageDelayMs, Math.max(0, deadlineAt - Date.now())), abortSignal);
                const tabAfter = await chrome.tabs.get(currentTabId).catch(() => null);
                if (tabAfter && tabAfter.status === 'loading') {
                  await waitForTabComplete(currentTabId, Math.min(20000, Math.max(1000, deadlineAt - Date.now())), abortSignal).catch(() => {});
                }
                const refreshed = await resolveFrameForStep(currentTabId, forEachStep, config, bypassDomainCheck, deadlineAt, abortSignal);
                if (!refreshed.ok) {
                  if (keepPartialOnError && merged.length > 0) {
                    partial = true;
                    stopReason = `frame_lost:${refreshed.errorCode || 'NOT_FOUND'}`;
                    break;
                  }
                  return failStep(refreshed.errorCode || 'NOT_FOUND', refreshed.error || '翻页后 Frame 不可用');
                }
                forEachFrameId = refreshed.frameId;
              } else {
                stopReason = 'single_page_done';
                break;
              }
            }
          }
          targetValues[name] = merged;
          ctxVars[name] = merged;
          targetDiags[name] = {
            ...lastDiag,
            locatorPolicy: 'collection',
            pages: pagesDone,
            totalItems: merged.length,
            duplicatesSkipped,
            stopReason,
            partial,
          };
          stepLog.push({
            step: stepNo,
            stepId: step.stepId || undefined,
            topIndex,
            type,
            name,
            ok: true,
            durationMs: Date.now() - stepStartedAt,
            locatorPolicy: 'collection',
            matchedCount: merged.length,
            ...(partial ? { warning: `部分采集已保留（停止原因: ${stopReason}）` } : {}),
            detail: `共抓取 ${pagesDone} 页，保留 ${merged.length} 条记录${duplicatesSkipped ? `（去重 ${duplicatesSkipped} 条）` : ''} [${stopReason}] → ${name}`,
          });
          await runAfterDelay();
          continue;
        }

        // extract 且 mode === 'chart' 先经由 resolveFrameForStep 定位目标 Frame 并等待出现，再在对应 Frame 的 MAIN world 深度提取
        if (type === 'extract' && step.mode === 'chart') {
          const name = String(step.name || `step_${stepNo}`).trim();
          const sels = Array.isArray(step.selectors) && step.selectors.length ? step.selectors : (step.selector ? [step.selector] : []);
          const chartFrame = await resolveFrameForStep(currentTabId, step, config, bypassDomainCheck, deadlineAt, abortSignal);
          if (!chartFrame.ok) {
            const fr = failStep(chartFrame.errorCode || 'NOT_FOUND', chartFrame.error || `第 ${stepNo} 步图表提取未命中元素`);
            if (!fr.ok) return fr;
            continue;
          }
          const chartRes = await extractChartInMainWorld(currentTabId, sels, chartFrame.frameId);
          if (!chartRes || !chartRes.ok) {
            const errMsg = (chartRes && chartRes.error) || `第 ${stepNo} 步图表提取未命中元素`;
            const fr = failStep('NOT_FOUND', errMsg);
            if (!fr.ok) return fr;
            continue;
          }
          targetValues[name] = chartRes.data;
          ctxVars[name] = chartRes.data;
          targetDiags[name] = { matchedCount: chartRes.matchedCount || 0, usedSelector: chartRes.usedSelector || '', frameId: chartFrame.frameId, framePath: chartFrame.framePath };
          stepLog.push({ step: stepNo, stepId: step.stepId || undefined, topIndex, type, name, ok: true, durationMs: Date.now() - stepStartedAt, ...targetDiags[name] });
          await runAfterDelay();
          continue;
        }

        // 注入动态 WebElement 句柄、父元素句柄与 drag_drop 目标元素句柄（缺失/失效立即报错，绝不静默退化整页查找）
        const stepForContent = { ...step };
        if (stepForContent.elementSource === 'var' && stepForContent.elementVar) {
          const ev = ctxVars[String(stepForContent.elementVar).trim()];
          if (!ev || typeof ev !== 'object' || !ev.handleId) {
            const fr = failStep('STALE_ELEMENT', `第 ${stepNo} 步引用的网页元素变量「${stepForContent.elementVar}」无效或未找到`);
            if (!fr.ok) return fr;
            continue;
          }
          stepForContent._resolvedElementHandle = ev.handleId;
          if (typeof ev.frameId === 'number') {
            stepForContent._resolvedFrameId = ev.frameId;
            stepForContent._resolvedFramePath = ev.framePath || `frame:${ev.frameId}`;
          }
          if (ev.docGen) {
            stepForContent._resolvedDocGen = ev.docGen;
          }
        }
        if (stepForContent.parentVar) {
          const pv = ctxVars[String(stepForContent.parentVar).trim()];
          if (!pv || typeof pv !== 'object' || !pv.handleId) {
            const fr = failStep('STALE_ELEMENT', `第 ${stepNo} 步引用的父元素变量「${stepForContent.parentVar}」无效或未找到（已拦截，防止退化为全页查找）`);
            if (!fr.ok) return fr;
            continue;
          }
          stepForContent._resolvedParentHandle = pv.handleId;
          if (typeof pv.frameId === 'number' && stepForContent._resolvedFrameId === undefined) {
            stepForContent._resolvedFrameId = pv.frameId;
            stepForContent._resolvedFramePath = pv.framePath || `frame:${pv.frameId}`;
          }
          if (pv.docGen && !stepForContent._resolvedDocGen) {
            stepForContent._resolvedDocGen = pv.docGen;
          }
        }
        if (type === 'drag_drop' && stepForContent.targetElementVar) {
          const tv = ctxVars[String(stepForContent.targetElementVar).trim()];
          if (!tv || typeof tv !== 'object' || !tv.handleId) {
            const fr = failStep('STALE_ELEMENT', `第 ${stepNo} 步拖拽目标元素变量「${stepForContent.targetElementVar}」无效或未找到`);
            if (!fr.ok) return fr;
            continue;
          }
          stepForContent._resolvedTargetHandle = tv.handleId;
        }

        const SAFE_RETRY_ACTIONS = new Set([
          'wait', 'wait_for', 'wait_hidden', 'extract', 'get_element', 'get_elements',
          'get_related_element', 'get_bounding', 'for_each', 'screenshot', 'get_cookie',
        ]);
        const maxRetries = step.errorHandling === 'retry'
          ? Math.max(0, Math.min(5, Number(step.retryCount) || 1))
          : 0;
        const retryIntervalMs = Math.max(200, Math.min(15000, Math.round((Number(step.retryIntervalSec) || 1) * 1000)));
        let stepResp = null;
        let resolvedFrameId = 0;
        let resolvedFramePath = 'top';
        let navigatedDuringStep = false;
        let verifiedPostcondition = '';
        let retryUsed = 0;
        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          if (abortSignal && abortSignal.aborted) {
            return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
          }
          const stepOwnBudgetMs = Math.max(2000, Number(step.timeoutMs) || 20000);
          const attemptRem = capByTotal(stepOwnBudgetMs + 5000);
          if (hasTotalLimit && getRemaining() <= 0) {
            return { ok: false, errorCode: 'TIMEOUT', error: `第 ${stepNo} 步前任务总超时（超过 ${safeTimeout}ms）` };
          }
          const attemptDeadlineAt = Date.now() + attemptRem;
          navigatedDuringStep = false;
          verifiedPostcondition = '';

          // 阶段 3：按 tab/frame 定向路由与跨 Frame 去重决策
          const frameRoute = await resolveFrameForStep(
            currentTabId,
            stepForContent,
            config,
            bypassDomainCheck,
            attemptDeadlineAt,
            abortSignal
          );
          if (!frameRoute.ok) {
            stepResp = frameRoute;
          } else {
            resolvedFrameId = frameRoute.frameId;
            resolvedFramePath = frameRoute.framePath || (resolvedFrameId === 0 ? 'top' : `frame:${resolvedFrameId}`);

            // 在可能引起页面跳转/卸载的动作前采样前置快照，以便断联时做严格后置条件验证（含 input+pressEnter 表单提交）
            const trackPostcondition = (type === 'click' || type === 'press' || (type === 'input' && Boolean(step.pressEnter)));
            let beforeUrl = '';
            let beforeTabsCount = taskTabs.length;
            let sawTabLoading = false;
            let sawUrlChanged = false;
            let sawDownloadCreated = false;
            const onNavUpdated = (updatedId, info) => {
              if (updatedId !== currentTabId) return;
              if (info.status === 'loading') sawTabLoading = true;
              if (info.url && beforeUrl && info.url !== beforeUrl) sawUrlChanged = true;
            };
            const onDownloadCreated = () => { sawDownloadCreated = true; };
            if (trackPostcondition) {
              lastInteractionAt = Date.now();
              const bt = await chrome.tabs.get(currentTabId).catch(() => null);
              beforeUrl = bt?.url || '';
              chrome.tabs.onUpdated.addListener(onNavUpdated);
              if (chrome.downloads && chrome.downloads.onCreated) {
                try { chrome.downloads.onCreated.addListener(onDownloadCreated); } catch { /* ignore */ }
              }
            }
            try {
              const sendBudget = Math.max(1500, attemptRem);
              stepResp = await withAbortTimeout(
                chrome.tabs.sendMessage(
                  currentTabId,
                  {
                    type: 'bridge:runReplayStep',
                    step: stepForContent,
                    stepIndex: stepNo - 1,
                    timeoutMs: sendBudget,
                    frameScoped: Boolean(frameRoute.frameScoped),
                    taskId,
                    deadlineAt: attemptDeadlineAt,
                  },
                  { frameId: resolvedFrameId }
                ),
                sendBudget + 1500,
                abortSignal,
                `第 ${stepNo} 步页面响应超时`
              );
            } catch (err) {
              if (abortSignal && abortSignal.aborted) {
                return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
              }
              const msg = err instanceof Error ? err.message : String(err);
              if (trackPostcondition && /message (port|channel) closed|Receiving end does not exist|back\/forward cache/i.test(msg)) {
                await sleep(Math.min(350, Math.max(0, deadlineAt - Date.now())), abortSignal);
                const midTab = await chrome.tabs.get(currentTabId).catch(() => null);
                if (midTab && (midTab.status === 'loading' || sawTabLoading)) {
                  await waitForTabComplete(currentTabId, Math.min(Math.max(1000, deadlineAt - Date.now()), 25000), abortSignal).catch(() => {});
                }
                const afterTab = await chrome.tabs.get(currentTabId).catch(() => null);
                const afterUrl = afterTab?.url || '';
                if (sawUrlChanged || (beforeUrl && afterUrl && afterUrl !== beforeUrl)) {
                  navigatedDuringStep = true;
                  verifiedPostcondition = `navigation:${afterUrl}`;
                  stepResp = { ok: true, navigated: true, postcondition: verifiedPostcondition };
                } else if (sawTabLoading && afterTab && afterTab.status === 'complete') {
                  navigatedDuringStep = true;
                  verifiedPostcondition = 'page_reloaded';
                  stepResp = { ok: true, navigated: true, postcondition: verifiedPostcondition };
                } else if (taskTabs.length > beforeTabsCount) {
                  navigatedDuringStep = true;
                  verifiedPostcondition = 'popup_or_new_tab_opened';
                  stepResp = { ok: true, navigated: true, postcondition: verifiedPostcondition };
                } else if (sawDownloadCreated) {
                  verifiedPostcondition = 'download_started';
                  stepResp = { ok: true, navigated: false, postcondition: verifiedPostcondition };
                } else {
                  stepResp = {
                    ok: false,
                    outcome: 'unknown',
                    errorCode: 'OUTCOME_UNKNOWN',
                    errorCategory: 'unknown',
                    error: `第 ${stepNo} 步动作执行后通信中断，且未检测到导航/新标签/下载等完成证据（结果未知，未自动重试以避免重复操作）`,
                  };
                }
              } else {
                stepResp = { ok: false, errorCode: 'EXECUTION_ERROR', errorCategory: 'runtime', error: `第 ${stepNo} 步执行异常: ${msg}` };
              }
            } finally {
              if (trackPostcondition) {
                chrome.tabs.onUpdated.removeListener(onNavUpdated);
                if (chrome.downloads && chrome.downloads.onCreated) {
                  try { chrome.downloads.onCreated.removeListener(onDownloadCreated); } catch { /* ignore */ }
                }
              }
            }
          }
          const isExtractMiss = (type === 'extract') && stepResp && stepResp.ok && Number((stepResp.diagnostic || {}).matchedCount || 0) === 0;
          if (stepResp && stepResp.ok && !isExtractMiss) break;
          const errCode = stepResp && stepResp.errorCode;
          const isTerminalNoRetry = (stepResp && stepResp.outcome === 'unknown')
            || errCode === 'OUTCOME_UNKNOWN'
            || errCode === 'CANCELLED'
            || errCode === 'MULTIPLE_ELEMENTS'
            || errCode === 'CAPABILITY_DISABLED'
            || errCode === 'DOMAIN_BLOCKED';
          const canRetryThis = !isTerminalNoRetry && (
            SAFE_RETRY_ACTIONS.has(type)
            || errCode === 'NOT_FOUND'
            || Boolean(step.allowUnsafeRetry)
          );
          if (!canRetryThis) break;
          if (attempt < maxRetries) {
            retryUsed = attempt + 1;
            const sleepCap = Math.min(retryIntervalMs, Math.max(0, deadlineAt - Date.now()));
            if (sleepCap <= 0) break;
            await sleep(sleepCap, abortSignal);
            if (abortSignal && abortSignal.aborted) {
              return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', error: '流程已被用户手动停止' };
            }
            await ensureContentInjected(currentTabId).catch(() => {});
          }
        }

        const stepDurationMs = Date.now() - stepStartedAt;
        if (!stepResp || !stepResp.ok) {
          const errMsg = (stepResp && stepResp.error) || `第 ${stepNo} 步执行失败`;
          const errCode = (stepResp && stepResp.errorCode) || 'EXECUTION_ERROR';
          const errCat = (stepResp && stepResp.errorCategory) || classifyErrorCategory(errCode);
          if (stepResp && stepResp.outcome === 'unknown') {
            stepLog.push({
              step: stepNo,
              stepId: step.stepId || undefined,
              topIndex,
              type,
              ok: false,
              durationMs: stepDurationMs,
              frameId: resolvedFrameId,
              framePath: resolvedFramePath,
              outcome: 'unknown',
              errorCode: errCode,
              errorCategory: 'unknown',
              error: errMsg,
            });
            return {
              ok: false,
              outcome: 'unknown',
              errorCode: errCode,
              errorCategory: 'unknown',
              error: errMsg,
              failedStep: stepNo,
              failedTopIndex: topIndex,
            };
          }
          // 在失败日志中也保留候选命中数、拒绝原因与错误类别以便快速定位
          if (stepResp && (stepResp.candidates || stepResp.rejectReason || stepResp.matchedCount !== undefined)) {
            stepLog.push({
              step: stepNo,
              stepId: step.stepId || undefined,
              topIndex,
              type,
              ok: false,
              durationMs: stepDurationMs,
              frameId: resolvedFrameId,
              framePath: stepResp.framePath || resolvedFramePath,
              locatorPolicy: stepResp.locatorPolicy || undefined,
              matchedCount: stepResp.matchedCount,
              candidates: stepResp.candidates || undefined,
              rejectReason: stepResp.rejectReason || undefined,
              errorCode: errCode,
              errorCategory: errCat,
              error: errMsg,
            });
            if (step.errorHandling === 'ignore') {
              stepLog[stepLog.length - 1].ignored = true;
              continue;
            }
            return {
              ok: false,
              errorCode: errCode,
              errorCategory: errCat,
              error: errMsg,
              failedStep: stepNo,
              failedTopIndex: topIndex,
              candidates: stepResp.candidates || undefined,
              matchedCount: stepResp.matchedCount,
            };
          }
          const fr = failStep(errCode, errMsg);
          if (!fr.ok) return fr;
          continue;
        }

        if (type === 'get_bounding') {
          const name = String(step.name || `rect_${stepNo}`).trim();
          ctxVars[name] = stepResp.value;
          targetValues[name] = stepResp.value;
          stepLog.push({
            step: stepNo,
            stepId: step.stepId || undefined,
            topIndex,
            type,
            name,
            ok: true,
            durationMs: stepDurationMs,
            frameId: resolvedFrameId,
            framePath: stepResp.framePath || resolvedFramePath,
            detail: `${stepResp.detail || '已获取元素位置'} → {{${name}}}`,
          });
        } else if (type === 'get_element' || type === 'get_elements' || type === 'get_related_element') {
          const name = String(step.name || `el_${stepNo}`).trim();
          const attachFrameMeta = (item) => (
            item && typeof item === 'object' && item.__type === 'WebElement'
              ? { ...item, tabId: currentTabId, frameId: resolvedFrameId, framePath: stepResp.framePath || resolvedFramePath, docGen: stepResp.docGen || '' }
              : item
          );
          const outVal = Array.isArray(stepResp.value) ? stepResp.value.map(attachFrameMeta) : attachFrameMeta(stepResp.value);
          ctxVars[name] = outVal;
          targetValues[name] = outVal;
          let detail = Array.isArray(outVal)
            ? `获取到 ${outVal.length} 个元素对象 → {{${name}}}`
            : `已获取元素对象 <${outVal?.tag || 'el'}> → {{${name}}}`;
          if (type === 'get_elements' && step.countVar) {
            const cv = String(step.countVar).trim();
            if (cv) {
              ctxVars[cv] = Array.isArray(outVal) ? outVal.length : 0;
              targetValues[cv] = ctxVars[cv];
              detail += `，个数 → {{${cv}}}`;
            }
          }
          stepLog.push({
            step: stepNo,
            stepId: step.stepId || undefined,
            topIndex,
            type,
            name,
            ok: true,
            durationMs: stepDurationMs,
            frameId: resolvedFrameId,
            framePath: stepResp.framePath || resolvedFramePath,
            locatorPolicy: type === 'get_elements' ? 'collection' : 'single_action',
            matchedCount: Array.isArray(outVal) ? outVal.length : 1,
            detail,
            usedSelector: stepResp.usedSelector || undefined,
          });
        } else if (type === 'extract' || type === 'for_each') {
          const name = String(step.name || `step_${stepNo}`).trim();
          const diag = stepResp.diagnostic || {};
          const matchedCount = Number(diag.matchedCount || 0);
          targetDiags[name] = { ...diag, frameId: resolvedFrameId, framePath: stepResp.framePath || resolvedFramePath };
          if (matchedCount === 0) {
            const missMsg = `提取字段「${name}」未匹配到任何页面元素`;
            const fr = failStep('NOT_FOUND', missMsg);
            if (!fr.ok) return fr;
            continue;
          }
          targetValues[name] = stepResp.value;
          ctxVars[name] = stepResp.value;
          stepLog.push({
            step: stepNo,
            stepId: step.stepId || undefined,
            topIndex,
            type,
            name,
            ok: true,
            durationMs: stepDurationMs,
            frameId: resolvedFrameId,
            framePath: stepResp.framePath || resolvedFramePath,
            ...(retryUsed ? { warning: `重试第 ${retryUsed} 次成功` } : {}),
            ...diag,
          });
        } else if (type === 'upload_file') {
          const name = String(step.name || '').trim();
          if (name) {
            ctxVars[name] = stepResp.value;
            targetValues[name] = stepResp.value;
          }
          stepLog.push({
            step: stepNo,
            stepId: step.stepId || undefined,
            topIndex,
            type,
            ...(name ? { name } : {}),
            ok: true,
            durationMs: stepDurationMs,
            frameId: resolvedFrameId,
            framePath: stepResp.framePath || resolvedFramePath,
            usedSelector: stepResp.usedSelector || undefined,
            detail: stepResp.detail || `上传 ${stepResp.count || 0} 个文件`,
          });
        } else {
          // 若 wait_for / wait_hidden 配置了结果变量，将布尔结果存入变量
          let extraDetail = '';
          if ((type === 'wait_for' || type === 'wait_hidden') && stepResp.result !== undefined) {
            const rv = String(step.resultVar || '').trim();
            if (rv) {
              ctxVars[rv] = Boolean(stepResp.result);
              targetValues[rv] = Boolean(stepResp.result);
              extraDetail = `${stepResp.result ? '等待成功' : '等待超时已继续'} → {{${rv}}} = ${stepResp.result}`;
            } else if (stepResp.timedOut) {
              extraDetail = '等待超时，已按配置继续执行';
            }
          }
          // 若点击了 <a target="_blank"> 但在后台标签页被浏览器弹窗拦截未自动生成子标签页，则由扩展静默补开
          if (type === 'click' && stepResp.openInNewTabUrl) {
            const beforeCount = taskTabs.length;
            await sleep(250, abortSignal);
            if (taskTabs.length === beforeCount) {
              const checkNew = checkUrlAllowed(stepResp.openInNewTabUrl);
              if (checkNew.ok) {
                const h = await openSilentTab(checkNew.url.href, 'background_tab');
                if (!taskTabs.includes(h.tabId)) {
                  taskTabs.push(h.tabId);
                  createdChildTabIds.add(h.tabId);
                }
              }
            }
          }
          stepLog.push({
            step: stepNo,
            stepId: step.stepId || undefined,
            topIndex,
            type,
            ok: true,
            durationMs: stepDurationMs,
            frameId: resolvedFrameId,
            framePath: stepResp.framePath || resolvedFramePath,
            locatorPolicy: SINGLE_ACTION_STEP_TYPES.has(type) ? 'single_action' : undefined,
            matchedCount: stepResp.matchedCount !== undefined ? stepResp.matchedCount : (SINGLE_ACTION_STEP_TYPES.has(type) ? 1 : undefined),
            postcondition: verifiedPostcondition || stepResp.postcondition || undefined,
            usedSelector: stepResp.usedSelector || undefined,
            navigated: navigatedDuringStep || undefined,
            ...(extraDetail ? { detail: extraDetail } : {}),
            ...(retryUsed ? { warning: `重试第 ${retryUsed} 次成功` } : {}),
          });
        }

        if ((type === 'click' || type === 'press') && !navigatedDuringStep) {
          await sleep(120);
          const tabAfter = await chrome.tabs.get(currentTabId).catch(() => null);
          if (tabAfter && tabAfter.status === 'loading') {
            await waitForTabComplete(currentTabId, Math.min(remaining, 25000), abortSignal);
          }
          const tabUpdated = await chrome.tabs.get(currentTabId).catch(() => null);
          if (tabUpdated) updateBrowserVarMeta(currentTabId, tabUpdated.url, tabUpdated.title);
        } else if (navigatedDuringStep) {
          const tabUpdated = await chrome.tabs.get(currentTabId).catch(() => null);
          if (tabUpdated) updateBrowserVarMeta(currentTabId, tabUpdated.url, tabUpdated.title);
        }
        await runAfterDelay();
        } catch (stepErr) {
          if (stepErr && stepErr.__bbIgnored) {
            continue;
          }
          const msg = stepErr && stepErr.message ? stepErr.message : String(stepErr);
          const fr = failStep('EXECUTION_ERROR', `第 ${stepNo} 步执行异常：${msg}`);
          if (fr && !fr.ok) return fr;
        }
      }
      return { ok: true };
      } finally {
        tagSubflowLogs();
      }
    };

    const execRes = await executeStepList(steps, values, diagnostics, 0);
    const safeValues = sanitizeForOutput(values);
    const safeStepLog = sanitizeForOutput(stepLog);
    if (!execRes.ok) {
      return {
        ...execRes,
        error: maskSensitive(execRes.error || ''),
        data: {
          values: safeValues,
          diagnostics,
          stepsExecuted: safeStepLog.length,
          stepLog: safeStepLog,
          failedStep: execRes.failedStep,
          failedTopIndex: execRes.failedTopIndex,
        },
      };
    }

    const finalTab = (activeIndex >= 0 && taskTabs[activeIndex])
      ? await chrome.tabs.get(taskTabs[activeIndex]).catch(() => null)
      : null;
    return {
      ok: true,
      data: {
        values: safeValues,
        diagnostics,
        stepsExecuted: safeStepLog.length,
        stepLog: safeStepLog,
        ...(Object.keys(globalUpdates).length ? { globalUpdates } : {}),
      },
      finalTab,
    };
  } finally {
    if (abortSignal) abortSignal.removeEventListener('abort', onTaskAbortNotifyFrames);
    chrome.tabs.onCreated.removeListener(onChildTabCreated);
    chrome.tabs.onRemoved.removeListener(onManagedTabRemoved);
    const shouldAutoClose = Boolean(payload && payload.autoCloseTabs === true);
    for (const childId of createdChildTabIds) {
      if (shouldAutoClose) {
        try { await chrome.tabs.remove(childId); } catch { /* ignore */ }
      }
      await untrackResource('tab', childId);
    }
    for (const wid of createdChildWindowIds) {
      if (shouldAutoClose) {
        try { await chrome.windows.remove(wid); } catch { /* ignore */ }
      }
      await untrackResource('window', wid);
    }
  }
}

async function runTaskLocally(action, payload, timeoutMs = 0, { bypassDomainCheck = false, abortSignal = null, taskId = '' } = {}) {
  const started = Date.now();
  const rawTimeout = Number(timeoutMs);
  const safeTimeout = (Number.isFinite(rawTimeout) && rawTimeout > 0)
    ? Math.max(1000, Math.min(86400000, rawTimeout))
    : 0;
  inFlightCount += 1;
  let handle = null;
  try {
    const { config, clientId } = await getConfig();

    if (action === 'page.ping') {
      return {
        ok: true,
        data: {
          pong: true,
          version: EXTENSION_VERSION,
          silentMode: config.silentMode,
          enableDomainWhitelist: Boolean(config.enableDomainWhitelist),
          allowedDomains: config.allowedDomains,
        },
        error: null,
        errorCode: null,
        meta: { elapsedMs: Date.now() - started, clientId },
      };
    }

    if (action === 'page.clear_highlight') {
      const targetTabId = Number(payload.tabId || 0);
      const tabIds = [];
      if (targetTabId > 0) {
        tabIds.push(targetTabId);
      } else {
        const allTabs = await chrome.tabs.query({});
        for (const t of allTabs) {
          if (t.id && isRecordableUrl(t.url, config.serverUrl)) tabIds.push(t.id);
        }
      }
      for (const tid of tabIds) {
        const knownMap = frameRegistry.get(tid);
        const fids = knownMap && knownMap.size ? Array.from(knownMap.keys()) : [0];
        if (!fids.includes(0)) fids.unshift(0);
        for (const fid of fids) {
          await chrome.tabs.sendMessage(tid, { type: 'bridge:clearHighlight' }, { frameId: fid }).catch(() => {});
        }
      }
      return {
        ok: true,
        data: { clearedTabs: tabIds.length },
        error: null,
        errorCode: null,
        meta: { elapsedMs: Date.now() - started, clientId },
      };
    }

    if (action === 'page.pick_element' || action === 'page.highlight_element' || action === 'page.edit_element') {
      const allTabs = await chrome.tabs.query({});
      const targetUrl = String(payload.url || '').trim();
      const wantTabId = Number(payload.tabId || 0);
      const openIfMissing = Boolean(payload.openIfMissing);
      let targetOrigin = '';
      let targetPath = '';
      let targetNoHash = '';
      try {
        if (targetUrl) {
          const u = new URL(targetUrl);
          targetOrigin = u.origin;
          targetPath = u.pathname;
          targetNoHash = `${u.origin}${u.pathname}${u.search}`;
        }
      } catch { /* ignore */ }

      const normalTabs = allTabs.filter(t => t.id && isRecordableUrl(t.url, config.serverUrl));
      let pickedTab = null;
      if (wantTabId > 0) {
        pickedTab = normalTabs.find(t => t.id === wantTabId) || null;
      }
      if (!pickedTab && targetUrl) {
        pickedTab = normalTabs.find(t => t.url === targetUrl)
          || normalTabs.find(t => {
            try {
              const u = new URL(t.url);
              return `${u.origin}${u.pathname}${u.search}` === targetNoHash;
            } catch { return false; }
          })
          || normalTabs.find(t => {
            try {
              const u = new URL(t.url);
              return u.origin === targetOrigin && u.pathname === targetPath;
            } catch { return false; }
          })
          || normalTabs.find(t => {
            try {
              return t.active && new URL(t.url).origin === targetOrigin;
            } catch { return false; }
          })
          || normalTabs.find(t => {
            try {
              return new URL(t.url).origin === targetOrigin;
            } catch { return false; }
          });
      }

      const isVerifyOrEdit = action === 'page.highlight_element' || action === 'page.edit_element';
      if (!pickedTab && targetUrl && /^https?:\/\//i.test(targetUrl) && (openIfMissing || !isVerifyOrEdit)) {
        pickedTab = await chrome.tabs.create({ url: targetUrl, active: true });
        await waitForTabComplete(pickedTab.id, 25000);
        pickedTab = await chrome.tabs.get(pickedTab.id);
      }
      if (!pickedTab && isVerifyOrEdit && targetUrl && !openIfMissing) {
        return {
          ok: false,
          data: { targetUrl },
          errorCode: 'TARGET_PAGE_NOT_OPEN',
          error: `目标网页尚未在当前浏览器中打开（${targetOrigin || targetUrl}）`,
          meta: { elapsedMs: Date.now() - started, clientId },
        };
      }
      if (!pickedTab) {
        pickedTab = normalTabs.find(t => t.active) || normalTabs[0] || null;
      }
      if (!pickedTab || !pickedTab.id) {
        return {
          ok: false,
          data: null,
          errorCode: 'NO_TARGET_TAB',
          error: '未找到可操作的网页标签页，请先在浏览器打开目标网页后再试',
          meta: { elapsedMs: Date.now() - started, clientId },
        };
      }
      try {
        await chrome.tabs.update(pickedTab.id, { active: true });
        if (pickedTab.windowId) {
          await chrome.windows.update(pickedTab.windowId, { focused: true }).catch(() => {});
        }
      } catch { /* ignore */ }

      const prepareAuthorizedFrames = async () => {
        const { authorized, blocked } = await discoverTabFrames(pickedTab.id, config);
        if (!authorized.length && blocked.length) {
          return {
            ok: false,
            errorCode: 'DOMAIN_BLOCKED',
            error: `网站尚未授权（${blocked[0].url || pickedTab.url || ''}），请打开浏览器插件点击「允许在此网站运行」`,
            frames: [],
          };
        }
        let candidateFrames = Array.isArray(authorized) ? [...authorized] : [];
        if (!candidateFrames.length) {
          try {
            await chrome.scripting.executeScript({
              target: { tabId: pickedTab.id, frameIds: [0] },
              injectImmediately: true,
              files: ['i18n.js', 'content.js'],
            });
            candidateFrames = [{ frameId: 0, url: pickedTab.url || '', frameName: '', framePath: 'top' }];
          } catch (injErr) {
            return {
              ok: false,
              errorCode: 'CONTENT_SCRIPT_UNAVAILABLE',
              error: `当前页面无法注入校验脚本（可能是浏览器内置页或受限页面）：${String(injErr?.message || injErr)}`,
              frames: [],
            };
          }
        }
        return { ok: true, frames: candidateFrames };
      };

      const sortFramesByHint = (frames) => {
        const wantFrameUrl = String(payload.frameUrl || '').trim();
        const wantFrameName = String(payload.frameName || '').trim();
        if (!wantFrameUrl && !wantFrameName) return frames;
        const matched = frames.filter(f => {
          if (wantFrameName && f.frameName !== wantFrameName) return false;
          if (wantFrameUrl && !(f.url || '').includes(wantFrameUrl)) return false;
          return true;
        });
        const rest = frames.filter(f => !matched.includes(f));
        const subOnly = matched.filter(f => f.frameId > 0);
        const preferred = subOnly.length ? [...subOnly, ...matched.filter(f => f.frameId === 0)] : matched;
        return [...preferred, ...rest];
      };

      if (action === 'page.highlight_element') {
        const sels = Array.isArray(payload.selectors) ? payload.selectors : (payload.selector ? [payload.selector] : []);
        const prep = await prepareAuthorizedFrames();
        if (!prep.ok) {
          return {
            ok: false,
            data: { tabId: pickedTab.id },
            errorCode: prep.errorCode,
            error: prep.error,
            meta: { finalUrl: pickedTab.url || '', title: pickedTab.title || '', elapsedMs: Date.now() - started, clientId },
          };
        }
        // 先广播清除该标签页所有 frame 的旧高亮，杜绝跨 iframe 残留
        for (const f of prep.frames) {
          await chrome.tabs.sendMessage(pickedTab.id, { type: 'bridge:clearHighlight' }, { frameId: f.frameId }).catch(() => {});
        }
        const orderedFrames = sortFramesByHint(prep.frames);
        let hlResp = null;
        let matchedFrame = orderedFrames[0];
        let lastSendErr = '';
        for (const f of orderedFrames) {
          try {
            const resp = await chrome.tabs.sendMessage(
              pickedTab.id,
              {
                type: 'bridge:highlightElement',
                selectors: sels,
                attrRules: payload.attrRules || null,
                persist: payload.persist !== undefined ? Boolean(payload.persist) : true,
                frameScoped: true,
              },
              { frameId: f.frameId }
            );
            if (resp && resp.ok) {
              hlResp = {
                ...resp,
                tabId: pickedTab.id,
                frameId: f.frameId,
                frameUrl: f.frameId > 0 ? (f.url || '') : '',
                frameName: f.frameId > 0 ? (f.frameName || '') : '',
                framePath: f.framePath || (f.frameId === 0 ? 'top' : `frame:${f.frameId}`),
              };
              matchedFrame = f;
              break;
            }
            if (!hlResp && resp) hlResp = { ...resp, tabId: pickedTab.id };
          } catch (sendErr) {
            lastSendErr = String(sendErr?.message || sendErr || '');
          }
        }
        if (!hlResp && lastSendErr) {
          return {
            ok: false,
            data: { tabId: pickedTab.id },
            errorCode: 'CONTENT_SCRIPT_UNAVAILABLE',
            error: `未能与目标页面建立脚本通信，请刷新目标网页后重试（${lastSendErr}）`,
            meta: { finalUrl: pickedTab.url || '', title: pickedTab.title || '', elapsedMs: Date.now() - started, clientId },
          };
        }
        return {
          ok: Boolean(hlResp && hlResp.ok),
          data: hlResp || { tabId: pickedTab.id, matchedCount: 0 },
          error: hlResp && !hlResp.ok ? (hlResp.error || '当前页面未匹配到该元素') : (hlResp ? null : '当前页面未匹配到该元素'),
          errorCode: hlResp && hlResp.ok ? null : 'NOT_FOUND',
          meta: {
            tabId: pickedTab.id,
            finalUrl: pickedTab.url || '',
            title: pickedTab.title || '',
            frameId: matchedFrame?.frameId ?? 0,
            elapsedMs: Date.now() - started,
            clientId,
          },
        };
      }

      if (action === 'page.edit_element') {
        const prep = await prepareAuthorizedFrames();
        if (!prep.ok) {
          return {
            ok: false,
            data: null,
            errorCode: prep.errorCode,
            error: prep.error,
            meta: { finalUrl: pickedTab.url || '', title: pickedTab.title || '', elapsedMs: Date.now() - started, clientId },
          };
        }
        for (const f of prep.frames) {
          await chrome.tabs.sendMessage(pickedTab.id, { type: 'bridge:clearHighlight' }, { frameId: f.frameId }).catch(() => {});
        }
        const orderedFrames = sortFramesByHint(prep.frames);
        const editFrame = orderedFrames[0];
        let editResp = null;
        try {
          editResp = await chrome.tabs.sendMessage(
            pickedTab.id,
            {
              type: 'bridge:editElement',
              element: {
                name: payload.name || '',
                selectors: Array.isArray(payload.selectors) ? payload.selectors : [],
                attrRules: payload.attrRules || null,
                multiple: Boolean(payload.multiple),
                mode: payload.mode || 'text',
                attr: payload.attr || '',
              },
            },
            { frameId: editFrame.frameId }
          );
        } catch (err) {
          return {
            ok: false,
            data: null,
            errorCode: 'CONTENT_SCRIPT_UNAVAILABLE',
            error: `无法在目标网页打开可视化编辑器，请刷新网页后重试（${String(err?.message || err)}）`,
            meta: { tabId: pickedTab.id, finalUrl: pickedTab.url || '', title: pickedTab.title || '', elapsedMs: Date.now() - started, clientId },
          };
        }
        if (editResp && editResp.ok && editResp.element && editResp.element.rect && pickedTab.id) {
          try {
            await sleep(120);
            const fullShot = await chrome.tabs.captureVisibleTab(pickedTab.windowId, { format: 'jpeg', quality: 80 });
            const rect = editResp.element.rect;
            const cropped = await chrome.scripting.executeScript({
              target: { tabId: pickedTab.id },
              args: [fullShot, rect],
              func: (dataUrl, r) => new Promise((resolve) => {
                const img = new Image();
                img.onload = () => {
                  try {
                    const dpr = Number(r.dpr) || 1;
                    const pad = Math.round(14 * dpr);
                    const sx = Math.max(0, Math.round(r.x * dpr) - pad);
                    const sy = Math.max(0, Math.round(r.y * dpr) - pad);
                    const sw = Math.min(img.width - sx, Math.max(24, Math.round(r.width * dpr) + pad * 2));
                    const sh = Math.min(img.height - sy, Math.max(24, Math.round(r.height * dpr) + pad * 2));
                    const maxW = 280;
                    const scale = sw > maxW ? (maxW / sw) : 1;
                    const cw = Math.max(24, Math.round(sw * scale));
                    const ch = Math.max(24, Math.round(sh * scale));
                    const canvas = document.createElement('canvas');
                    canvas.width = cw;
                    canvas.height = ch;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, cw, ch);
                    resolve(canvas.toDataURL('image/jpeg', 0.78));
                  } catch { resolve(''); }
                };
                img.onerror = () => resolve('');
                img.src = dataUrl;
              }),
            });
            const thumb = cropped?.[0]?.result || '';
            if (thumb) editResp.element.thumbnail = thumb;
          } catch { /* ignore thumbnail capture error */ }
        }
        const outEl = editResp && editResp.element ? {
          ...editResp.element,
          frameUrl: editFrame.frameId > 0 ? (editFrame.url || '') : '',
          frameName: editFrame.frameId > 0 ? (editFrame.frameName || '') : '',
          framePath: editFrame.framePath || (editFrame.frameId === 0 ? 'top' : `frame:${editFrame.frameId}`),
        } : null;
        return {
          ok: Boolean(editResp && editResp.ok && outEl),
          data: outEl,
          error: editResp && !editResp.ok ? (editResp.error || '已取消网页可视化编辑') : null,
          errorCode: editResp && !editResp.ok ? (editResp.errorCode || 'CANCELLED') : null,
          meta: {
            tabId: pickedTab.id,
            finalUrl: pickedTab.url || '',
            title: pickedTab.title || '',
            frameId: editFrame.frameId,
            elapsedMs: Date.now() - started,
            clientId,
          },
        };
      }

      // page.pick_element：启动跨标签页跟随捕获会话，用户可自由切换任意标签页点选元素并自动裁剪缩略图
      const pickResp = await startGlobalPickerSession({
        mode: 'single',
        initialTabId: pickedTab.id,
        elementName: payload.elementName || '',
        prompt: payload.prompt || '',
        configServerUrl: config.serverUrl || '',
        timeoutMs: Math.max(30000, Math.min(300000, Number(timeoutMs) || 120000)),
      });
      const actualTab = (pickResp && pickResp.tab) || pickedTab;
      if (pickResp && pickResp.ok && pickResp.element && pickResp.element.rect && actualTab && actualTab.id) {
        try {
          await sleep(120);
          const fullShot = await chrome.tabs.captureVisibleTab(actualTab.windowId, { format: 'jpeg', quality: 80 });
          const rect = pickResp.element.rect;
          const cropped = await chrome.scripting.executeScript({
            target: { tabId: actualTab.id },
            args: [fullShot, rect],
            func: (dataUrl, r) => new Promise((resolve) => {
              const img = new Image();
              img.onload = () => {
                try {
                  const dpr = Number(r.dpr) || 1;
                  const pad = Math.round(14 * dpr);
                  const sx = Math.max(0, Math.round(r.x * dpr) - pad);
                  const sy = Math.max(0, Math.round(r.y * dpr) - pad);
                  const sw = Math.min(img.width - sx, Math.max(24, Math.round(r.width * dpr) + pad * 2));
                  const sh = Math.min(img.height - sy, Math.max(24, Math.round(r.height * dpr) + pad * 2));
                  const maxW = 280;
                  const scale = sw > maxW ? (maxW / sw) : 1;
                  const cw = Math.max(24, Math.round(sw * scale));
                  const ch = Math.max(24, Math.round(sh * scale));
                  const canvas = document.createElement('canvas');
                  canvas.width = cw;
                  canvas.height = ch;
                  const ctx = canvas.getContext('2d');
                  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, cw, ch);
                  resolve(canvas.toDataURL('image/jpeg', 0.78));
                } catch {
                  resolve('');
                }
              };
              img.onerror = () => resolve('');
              img.src = dataUrl;
            }),
          });
          const thumb = cropped && cropped[0] && cropped[0].result;
          if (thumb && typeof thumb === 'string' && thumb.startsWith('data:image/')) {
            pickResp.element.thumbnail = thumb;
          }
        } catch { /* 缩略图非必须，失败静默忽略 */ }
        delete pickResp.element.rect;
      }
      return {
        ok: Boolean(pickResp && pickResp.ok),
        data: pickResp && pickResp.ok ? pickResp.element : null,
        error: pickResp && !pickResp.ok ? (pickResp.error || '已取消捕获元素') : null,
        errorCode: pickResp && !pickResp.ok ? (pickResp.errorCode || 'CANCELLED') : null,
        meta: { finalUrl: actualTab?.url || '', title: actualTab?.title || '', elapsedMs: Date.now() - started, clientId },
      };
    }

    if (action !== 'page.extract' && action !== 'page.replay') {
      return {
        ok: false,
        data: null,
        errorCode: 'UNSUPPORTED_ACTION',
        error: `不支持的任务类型: ${action}`,
        meta: { elapsedMs: Date.now() - started, clientId },
      };
    }

    const stepsArr = Array.isArray(payload.steps) ? payload.steps : [];
    const NON_PAGE_HEAD_STEPS = new Set([
      'try_block', 'catch_block', 'finally_block', 'end_try',
      'if_block', 'else_if_block', 'else_block', 'end_if',
      'loop_times', 'loop_list', 'loop_dict', 'loop_while', 'break_loop', 'continue_loop', 'end_loop',
      'set_var', 'text_op', 'list_op', 'dict_op', 'datetime_op', 'http_request', 'log_msg', 'raise_error', 'call_flow', 'wait', 'wait_download',
    ]);
    const firstActionStep = stepsArr.find(st => st && !st.disabled && !NON_PAGE_HEAD_STEPS.has(st.type)) || {};
    const hasExplicitPayloadUrl = Boolean(String(payload.url || '').trim());
    const startsWithPageStep = action === 'page.replay' && (
      firstActionStep.type === 'open_page'
      || firstActionStep.type === 'attach_page'
      || ((firstActionStep.type === 'set_cookie' || firstActionStep.type === 'get_cookie') && (
        firstActionStep.urlType === 'manual'
        || (!firstActionStep.browserVar && (Boolean(String(firstActionStep.url || '').trim()) || (firstActionStep.type === 'set_cookie' && firstActionStep.cookieMode === 'json')))
      ))
      || (!firstActionStep.type && !hasExplicitPayloadUrl)
    );
    const silentMode = payload.silentMode || config.silentMode || 'background_tab';
    let loadedTab = null;

    if (!startsWithPageStep) {
      const domainCheck = bypassDomainCheck
        ? (() => {
            try {
              const u = new URL(payload.url);
              if (u.protocol !== 'http:' && u.protocol !== 'https:') {
                return { ok: false, code: 'INVALID_URL', error: '仅支持 http:// 与 https:// 网页地址' };
              }
              return { ok: true, url: u };
            } catch {
              return { ok: false, code: 'INVALID_URL', error: '目标 URL 格式无效（请在流程第 1 步添加「打开网页」或填写初始网址）' };
            }
          })()
        : isDomainAllowed(payload.url, config);

      if (!domainCheck.ok) {
        return {
          ok: false,
          data: null,
          errorCode: domainCheck.code,
          error: domainCheck.error,
          meta: { elapsedMs: Date.now() - started, clientId },
        };
      }

      if (payload.attachExisting) {
        const allTabs = await chrome.tabs.query({});
        const targetHref = domainCheck.url.href;
        const targetOrigin = domainCheck.url.origin;
        const matchedTab = allTabs.find(t => t.id && t.url === targetHref)
          || allTabs.find(t => { try { return t.id && new URL(t.url).origin === targetOrigin; } catch { return false; } });
        if (matchedTab && matchedTab.id) {
          handle = { tabId: matchedTab.id, windowId: null, attached: true };
        }
      }
      if (!handle) {
        handle = await openSilentTab(domainCheck.url.href, silentMode);
        await waitForTabComplete(handle.tabId, safeTimeout > 0 ? Math.min(safeTimeout, 30000) : 30000, abortSignal);
      }

      loadedTab = await chrome.tabs.get(handle.tabId);
      if (!bypassDomainCheck) {
        const finalCheck = isDomainAllowed(loadedTab.url || payload.url, config);
        if (!finalCheck.ok) {
          return {
            ok: false,
            data: null,
            errorCode: 'DOMAIN_BLOCKED',
            error: `页面跳转至未授权域名: ${loadedTab.url || ''}`,
            meta: {
              finalUrl: loadedTab.url || '',
              title: loadedTab.title || '',
              elapsedMs: Date.now() - started,
              clientId,
            },
          };
        }
      }
    }

    let response;
    let latestTab = loadedTab;
    if (action === 'page.replay') {
      response = await runReplayAcrossTabs(payload, handle, config, safeTimeout, bypassDomainCheck, started, clientId, abortSignal, taskId);
      if (response.finalTab) latestTab = response.finalTab;
    } else {
      await ensureContentInjected(handle.tabId);
      response = await chrome.tabs.sendMessage(
        handle.tabId,
        {
          type: 'bridge:runExtract',
          payload,
          timeoutMs: safeTimeout > 0 ? Math.max(2000, safeTimeout - (Date.now() - started)) : 30000,
          taskId,
          deadlineAt: safeTimeout > 0 ? (started + safeTimeout) : (Date.now() + 30000),
        },
        { frameId: 0 }
      );
      // 对 mode === 'chart' 字段通过主世界（MAIN）读取 ECharts/Chart.js/Highcharts 原始 series 数据
      if (response && response.ok && response.data && Array.isArray(payload.fields)) {
        for (const f of payload.fields) {
          if (f && f.mode === 'chart' && f.name) {
            const sels = Array.isArray(f.selectors) && f.selectors.length ? f.selectors : (f.selector ? [f.selector] : []);
            const chartRes = await extractChartInMainWorld(handle.tabId, sels);
            if (chartRes && chartRes.ok) {
              response.data.values[f.name] = chartRes.data;
              response.data.diagnostics[f.name] = {
                matchedCount: chartRes.matchedCount || 0,
                usedSelector: chartRes.usedSelector || '',
              };
            }
          }
        }
      }
      latestTab = await chrome.tabs.get(handle.tabId).catch(() => loadedTab);
    }

    let errorScreenshot = null;
    if (!response || !response.ok) {
      try {
        const failTab = latestTab || loadedTab;
        if (failTab && failTab.active && failTab.windowId) {
          errorScreenshot = await chrome.tabs.captureVisibleTab(failTab.windowId, { format: 'jpeg', quality: 60 });
        }
      } catch { /* 后台不可见标签页无法截屏，静默跳过 */ }
    }

    return {
      ok: Boolean(response && response.ok),
      outcome: response && response.outcome ? response.outcome : undefined,
      data: response ? response.data : null,
      error: response && !response.ok ? (response.error || '页面执行失败') : null,
      errorCode: response && !response.ok ? (response.errorCode || 'EXECUTION_ERROR') : null,
      meta: {
        finalUrl: latestTab ? latestTab.url : (loadedTab ? loadedTab.url : ''),
        title: latestTab ? latestTab.title : (loadedTab ? loadedTab.title : ''),
        silentMode: handle && handle.attached ? 'attach_existing' : silentMode,
        elapsedMs: Date.now() - started,
        clientId,
        errorScreenshot: errorScreenshot || undefined,
      },
    };
  } catch (err) {
    if (abortSignal && abortSignal.aborted) {
      return {
        ok: false,
        outcome: 'cancelled',
        data: null,
        errorCode: 'CANCELLED',
        error: '任务已被用户手动停止',
        meta: { elapsedMs: Date.now() - started },
      };
    }
    return {
      ok: false,
      data: null,
      errorCode: 'EXECUTION_ERROR',
      error: err instanceof Error ? err.message : String(err),
      meta: { elapsedMs: Date.now() - started },
    };
  } finally {
    if (handle && !handle.attached) {
      if (action !== 'page.replay' || (payload && payload.autoCloseTabs === true)) {
        await closeSilentTab(handle);
      } else {
        if (handle.tabId) await untrackResource('tab', handle.tabId);
        if (handle.windowId) await untrackResource('window', handle.windowId);
      }
    }
    inFlightCount = Math.max(0, inFlightCount - 1);
  }
}

async function executeAndReportTask(task, transport) {
  const tid = String(task.taskId || '');
  const ctrl = new AbortController();
  if (tid) runningTasks.set(tid, ctrl);
  let heartbeatTimer = null;
  if (tid) {
    const sendHb = async () => {
      if (ctrl.signal.aborted) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'task_heartbeat', taskId: tid }));
          return;
        } catch { /* fallback */ }
      }
      if (transport === 'http') {
        try {
          const { config, clientId } = await getConfig();
          const base = String(config.serverUrl || '').replace(/\/+$/, '');
          if (base) {
            await fetch(`${base}/bridge/heartbeat`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Bridge-Token': config.token || '',
                'X-Bridge-Client-Id': clientId || '',
              },
              body: JSON.stringify({ taskId: tid, clientId }),
            }).catch(() => {});
          }
        } catch { /* ignore */ }
      }
    };
    heartbeatTimer = setInterval(sendHb, 10000);
  }
  try {
    const result = await runTaskLocally(task.action, task.payload || {}, task.timeoutMs, { abortSignal: ctrl.signal, taskId: tid });
    // 资源清理已由 runTaskLocally finally 完成；若本次因取消退出，发送 cancel_ack 释放服务端并发名额
    if (ctrl.signal.aborted && (!result.ok) && (result.errorCode === 'CANCELLED' || result.outcome === 'cancelled')) {
      await sendCancelAck(tid, transport, true, result.error || '任务已安全取消').catch(() => {});
    } else {
      await sendTaskResult({ taskId: task.taskId, ...result }, transport).catch(() => {});
    }
    if (result.ok) {
      setStatus({ tasksCompleted: runtimeStatus.tasksCompleted + 1 });
    }
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (tid) runningTasks.delete(tid);
  }
}

// ============================================================
// 跨页 / 多标签页录制状态维护
// ============================================================

async function getRecordingState() {
  const data = await chrome.storage.session.get(['recordingState']);
  const raw = data.recordingState || { active: false, panelOpen: false, tabId: null, tabIds: [], startUrl: '', steps: [] };
  if (!Array.isArray(raw.tabIds)) {
    raw.tabIds = raw.tabId ? [raw.tabId] : [];
  }
  return raw;
}

async function setRecordingState(state) {
  await chrome.storage.session.set({ recordingState: state });
  return state;
}

function isRecordableUrl(url, serverUrl) {
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return false;
  if (serverUrl && url.startsWith(serverUrl)) return false;
  return true;
}

async function syncRecorderToTabs(rec, { injectTabId = null, excludeTabId = null } = {}) {
  const targets = new Set(rec.tabIds || []);
  if (injectTabId) targets.add(injectTabId);
  for (const tid of targets) {
    if (tid === excludeTabId) continue;
    try {
      if (tid === injectTabId) {
        await ensureContentInjected(tid);
      }
      await chrome.tabs.sendMessage(tid, {
        type: 'bridge:syncRecorder',
        recordingState: rec,
      });
    } catch { /* 标签页可能已关闭或尚未注入 */ }
  }
}

// 1. 录制期间点击链接/脚本弹出新标签页时，自动接管录制并追加 switch_tab
chrome.tabs.onCreated.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  const rec = await getRecordingState();
  if (!rec.active) return;
  const trackedIds = Array.isArray(rec.tabIds) ? rec.tabIds : [];
  if (!tab.openerTabId || !trackedIds.includes(tab.openerTabId)) return;

  const nextTabIds = trackedIds.includes(tab.id) ? trackedIds : [...trackedIds, tab.id];
  const newIdx = nextTabIds.indexOf(tab.id);
  const steps = [...(rec.steps || [])];
  const last = steps[steps.length - 1];
  if (!(last && last.type === 'switch_tab' && last.tabIndex === newIdx)) {
    steps.push({
      type: 'switch_tab',
      target: 'newest',
      tabIndex: newIdx,
      label: `切到新标签页 #${newIdx + 1}`,
    });
  }
  const next = await setRecordingState({
    ...rec,
    tabId: tab.id,
    tabIds: nextTabIds,
    steps,
  });
  await syncRecorderToTabs(next);
});

// 2. 录制期间用户主动切换标签页时，自动跟进录制浮层并记录切页步骤
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const rec = await getRecordingState();
  if (!rec.active || !tabId || tabId === rec.tabId) return;
  const { config } = await getConfig();
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab || !isRecordableUrl(tab.url, config.serverUrl)) return;

  const trackedIds = Array.isArray(rec.tabIds) ? [...rec.tabIds] : [];
  const steps = [...(rec.steps || [])];
  const existingIdx = trackedIds.indexOf(tabId);

  if (existingIdx >= 0) {
    // 切回之前已参与录制的标签页
    const last = steps[steps.length - 1];
    if (!(last && last.type === 'switch_tab' && last.tabIndex === existingIdx)) {
      steps.push({
        type: 'switch_tab',
        target: existingIdx === 0 ? 'main' : existingIdx,
        tabIndex: existingIdx,
        label: existingIdx === 0 ? '切回主标签页' : `切回标签页 #${existingIdx + 1}`,
      });
    }
  } else {
    // 切到原本就打开的外部网页标签页：记为 goto 以确保无感回放可复现
    trackedIds.push(tabId);
    const last = steps[steps.length - 1];
    if (!(last && last.type === 'goto' && last.url === tab.url)) {
      steps.push({
        type: 'goto',
        url: tab.url,
        label: `切换到 ${(tab.title || tab.url).slice(0, 24)}`,
      });
    }
  }

  const next = await setRecordingState({
    ...rec,
    tabId,
    tabIds: trackedIds,
    steps,
  });
  if (tab.status === 'complete') {
    await syncRecorderToTabs(next, { injectTabId: tabId });
  } else {
    await syncRecorderToTabs(next);
  }
});

// 3. 录制标签页内发生整页跳转或新标签页加载完成后，自动重注录制浮层
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  const rec = await getRecordingState();
  if (!rec.panelOpen && !rec.active) return;
  const trackedIds = Array.isArray(rec.tabIds) ? rec.tabIds : [];
  if (!trackedIds.includes(tabId) && rec.tabId !== tabId) return;
  const { config } = await getConfig();
  if (!tab || !isRecordableUrl(tab.url, config.serverUrl)) return;
  try {
    await ensureContentInjected(tabId);
    await chrome.tabs.sendMessage(tabId, {
      type: 'bridge:resumeRecorder',
      recordingState: rec,
    });
  } catch { /* ignore */ }
});

// 4. 录制中的标签页被关闭时，自动维护 tabIds 并在仍有剩余页时记 close_tab
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const rec = await getRecordingState();
  const trackedIds = Array.isArray(rec.tabIds) ? rec.tabIds : [];
  if (!trackedIds.includes(tabId) && rec.tabId !== tabId) return;

  const remaining = trackedIds.filter(id => id !== tabId);
  if (!remaining.length) {
    await setRecordingState({ ...rec, active: false, panelOpen: false, tabId: null, tabIds: [] });
    return;
  }
  const steps = [...(rec.steps || [])];
  if (rec.active) {
    steps.push({ type: 'close_tab', label: '关闭子标签页' });
  }
  const nextTabId = remaining[remaining.length - 1];
  const next = await setRecordingState({
    ...rec,
    tabId: nextTabId,
    tabIds: remaining,
    steps,
  });
  await syncRecorderToTabs(next);
});

// ============================================================
// 全局跨标签页元素捕获会话（切换标签页 / 切换窗口 / 页面刷新自动跟随）
// ============================================================

let activePickerSession = null;

async function clearPickerOnTab(tabId) {
  if (!tabId) return;
  try {
    const frames = frameRegistry.get(tabId);
    if (frames && frames.size) {
      for (const fid of frames.keys()) {
        chrome.tabs.sendMessage(tabId, { type: 'bridge:stopPickerSilent' }, { frameId: fid }).catch(() => {});
      }
    }
    await chrome.tabs.sendMessage(tabId, { type: 'bridge:stopPickerSilent' });
  } catch { /* tab may be closed or non-injectable */ }
}

async function attachPickerToTab(tabId) {
  const sess = activePickerSession;
  if (!sess || !tabId) return false;
  // 若用户已在某标签页锁定了元素并在弹窗编辑，则完全保留该页编辑状态，不再重新注入覆盖
  if (sess.lockedTabId) return false;

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return false;
  }
  if (!tab || !isRecordableUrl(tab.url, sess.configServerUrl)) {
    // 切到控制台或系统页时，先把旧页的捕获条清理掉，等切到业务网页再自动弹出
    if (sess.activeTabId && sess.activeTabId !== tabId && !sess.lockedTabId) {
      const prevId = sess.activeTabId;
      sess.activeTabId = null;
      await clearPickerOnTab(prevId);
    }
    return false;
  }

  const prevTabId = sess.activeTabId;
  if (prevTabId && prevTabId !== tabId) {
    await clearPickerOnTab(prevTabId);
  }

  // 再次确认会话在异步期间未被关闭或替换
  if (activePickerSession !== sess) return false;

  try {
    const { config } = await getConfig();
    const { authorized } = await discoverTabFrames(tabId, config);
    const frameIds = (Array.isArray(authorized) && authorized.length) ? authorized.map(f => f.frameId) : [0];
    for (const fid of frameIds) {
      chrome.tabs.sendMessage(
        tabId,
        {
          type: 'bridge:startPickerSession',
          sessionId: sess.id,
          mode: sess.mode,
          elementName: sess.elementName || '',
          prompt: sess.prompt || '',
        },
        { frameId: fid }
      ).catch(() => {});
    }
    if (activePickerSession === sess) {
      sess.activeTabId = tabId;
    }
    return true;
  } catch {
    return false;
  }
}

function finishPickerSession(sessionId, result, senderTab = null) {
  const sess = activePickerSession;
  if (!sess || (sessionId && sess.id !== sessionId)) return;
  activePickerSession = null;
  if (sess.timer) {
    clearTimeout(sess.timer);
    sess.timer = null;
  }
  if (sess.activeTabId && (!senderTab || sess.activeTabId !== senderTab.id)) {
    void clearPickerOnTab(sess.activeTabId);
  }
  if (typeof sess.resolve === 'function') {
    sess.resolve({ ...(result || {}), tab: senderTab || null });
  }
}

async function startGlobalPickerSession({ mode = 'single', initialTabId = null, elementName = '', prompt = '', configServerUrl = '', timeoutMs = 120000 } = {}) {
  // 结束旧的未完成捕获会话
  if (activePickerSession) {
    const prev = activePickerSession;
    activePickerSession = null;
    if (prev.timer) clearTimeout(prev.timer);
    if (prev.activeTabId) await clearPickerOnTab(prev.activeTabId);
    if (typeof prev.resolve === 'function') {
      prev.resolve({ ok: false, errorCode: 'CANCELLED', error: '已启动新的元素捕获会话' });
    }
  }

  const sessionId = `pick_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  if (mode !== 'single') {
    activePickerSession = {
      id: sessionId,
      mode: 'standalone',
      activeTabId: null,
      lockedTabId: null,
      elementName,
      prompt,
      configServerUrl,
      resolve: null,
      timer: null,
    };
    if (initialTabId) {
      await attachPickerToTab(initialTabId);
    }
    return { ok: true, sessionId };
  }

  return new Promise((resolve) => {
    const sess = {
      id: sessionId,
      mode: 'single',
      activeTabId: null,
      lockedTabId: null,
      elementName,
      prompt,
      configServerUrl,
      resolve,
      timer: null,
    };
    if (timeoutMs > 0) {
      sess.timer = setTimeout(() => {
        if (activePickerSession === sess) {
          finishPickerSession(sessionId, { ok: false, errorCode: 'TIMEOUT', error: '元素捕获超时，已自动退出' });
        }
      }, timeoutMs);
    }
    activePickerSession = sess;
    if (initialTabId) {
      void attachPickerToTab(initialTabId);
    }
  });
}

// 切标签页、切窗口、页面加载完成、关闭标签页时自动跟随元素捕获会话
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (activePickerSession && tabId) {
    void attachPickerToTab(tabId);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (activePickerSession && tab && tab.active && !activePickerSession.lockedTabId) {
    void attachPickerToTab(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (!activePickerSession) return;
  if (activePickerSession.lockedTabId === tabId) {
    finishPickerSession(activePickerSession.id, { ok: false, errorCode: 'CANCELLED', error: '元素编辑所在标签页已关闭' });
  } else if (activePickerSession.activeTabId === tabId) {
    activePickerSession.activeTabId = null;
  }
});

if (chrome.windows && chrome.windows.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener(async (windowId) => {
    if (!activePickerSession || windowId === chrome.windows.WINDOW_ID_NONE) return;
    try {
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      if (tab && tab.id) {
        await attachPickerToTab(tab.id);
      }
    } catch { /* ignore */ }
  });
}

// ============================================================
// Popup / Content Script 消息接口
// ============================================================

async function pushRuleToServer(config, rule) {
  const check = validateServerUrl(config.serverUrl);
  if (!check.ok) return false;
  try {
    const resp = await fetch(`${config.serverUrl}/bridge/rules`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.token || ''}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(rule),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function deleteRuleFromServer(config, id) {
  const check = validateServerUrl(config.serverUrl);
  if (!check.ok) return false;
  try {
    const resp = await fetch(`${config.serverUrl}/bridge/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${config.token || ''}` },
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function syncRulesWithServer(config) {
  const check = validateServerUrl(config.serverUrl);
  if (!check.ok) return config.savedRules || [];
  try {
    // 仅补推「后端离线期间在插件新建」的待同步规则，绝不复活后端已删除的规则
    const pending = Array.isArray(config.pendingOfflineRules) ? config.pendingOfflineRules : [];
    const stillPending = [];
    for (const r of pending) {
      const ok = await pushRuleToServer(config, r);
      if (!ok) stillPending.push(r);
    }

    const resp = await fetch(`${config.serverUrl}/bridge/rules`, {
      headers: { 'Authorization': `Bearer ${config.token || ''}` },
    });
    if (!resp.ok) return config.savedRules || [];
    const body = await resp.json();
    const remote = Array.isArray(body.rules) ? body.rules : [];
    // 在线时以后端为唯一权威数据源，覆盖本地缓存，彻底避免已删规则复活
    const merged = [...stillPending, ...remote].slice(0, 100);
    await saveConfig({ savedRules: merged, pendingOfflineRules: stillPending });
    return merged;
  } catch {
    return config.savedRules || [];
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    const type = message && message.type;

    if (type === 'bridge:frameHello') {
      if (sender && sender.tab && sender.tab.id !== undefined) {
        recordFrameHello(sender.tab.id, sender.frameId ?? 0, message);
      }
      sendResponse({ ok: true, frameId: sender?.frameId ?? 0 });
      return;
    }

    if (type === 'bridge:getState') {
      const { config, clientId } = await getConfig();
      const syncedRules = await syncRulesWithServer(config);
      config.savedRules = syncedRules;
      const recordingState = await getRecordingState();
      sendResponse({ ok: true, config, clientId, status: runtimeStatus, recordingState });
      return;
    }

    const isTrustedExtensionSender = (s) => {
      if (!s || s.id !== chrome.runtime.id) return false;
      if (!s.tab) return true;
      const u = String(s.url || '');
      return u.startsWith(`chrome-extension://${chrome.runtime.id}/`);
    };

    if (type === 'bridge:getCurrentSiteInfo') {
      if (!isTrustedExtensionSender(sender)) { sendResponse({ ok: false, error: '网页脚本不能调用此功能' }); return; }
      sendResponse(await currentSiteInfo()); return;
    }
    if (type === 'bridge:allowCurrentSite') {
      if (!isTrustedExtensionSender(sender)) { sendResponse({ ok: false, error: '网页脚本不能调用此功能' }); return; }
      const info=await currentSiteInfo(); if(!info.supported){sendResponse({ok:false,error:info.reason});return;}
      if(message.expectedHost && message.expectedHost!==info.host){sendResponse({ok:false,error:'当前网页已变化，请重新确认'});return;}
      const {config}=await getConfig(); const entry=message.includeSubdomains&&info.subdomainPattern?info.subdomainPattern:info.host;
      await saveConfig({allowedDomains:Array.from(new Set([...(config.allowedDomains||[]),entry]))});
      sendResponse({ok:true,host:info.host,allowedDomains:(await getConfig()).config.allowedDomains});return;
    }
    if (type === 'bridge:startPairing') {
      if (!isTrustedExtensionSender(sender)) { sendResponse({ ok: false, error: '网页脚本不能调用此功能' }); return; }
      const seq = ++pairingSeq;
      pairingAbortController?.abort();
      const controller = new AbortController();
      pairingAbortController = controller;
      if (pairingTimer) { clearInterval(pairingTimer); pairingTimer = null; }
      pairingState = { status: 'idle', requestId: '', pairCode: '', expiresAt: 0, error: '' };
      const { config, clientId } = await getConfig();
      if (seq !== pairingSeq) { sendResponse({ ok: false }); return; }
      const pendingInstanceName = String(message.instanceName || '').trim() || config.instanceName || 'Daily Browser';
      const baseUrl = String(config.serverUrl || '').trim().replace(/\/+$/, '');
      const check = validateServerUrl(baseUrl);
      if (!check.ok) { sendResponse({ ok: false, error: check.error }); return; }
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      const secret = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      try {
        const resp = await fetch(`${baseUrl}/bridge/pair/request`, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId,
            instanceName: pendingInstanceName,
            challengeSecret: secret,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (seq !== pairingSeq) { sendResponse({ ok: false }); return; }
        if (!resp.ok || !data.requestId) {
          throw new Error(data.error || '无法向本地服务发起配对，请确认服务已启动');
        }
        pairingState = {
          status: 'pending',
          requestId: data.requestId,
          pairCode: data.pairCode,
          expiresAt: Number(data.expiresAt) || (Date.now() / 1000 + 300),
          error: '',
          challengeSecret: secret,
          pendingInstanceName,
        };
        await chrome.tabs.create({ url: `${baseUrl}/#/clients` });
        if (seq !== pairingSeq) { sendResponse({ ok: false }); return; }
        if (pairingTimer) clearInterval(pairingTimer);
        pairingTimer = setInterval(async () => {
          try {
            if (seq !== pairingSeq) return;
            if (!pairingState.requestId || pairingState.status !== 'pending') {
              clearInterval(pairingTimer);
              pairingTimer = null;
              return;
            }
            if ((Date.now() / 1000) > Number(pairingState.expiresAt || 0)) {
              clearInterval(pairingTimer);
              pairingTimer = null;
              pairingState = { status: 'error', requestId: '', pairCode: '', expiresAt: 0, error: '配对请求已过期，请重新点击一键连接' };
              return;
            }
            const r = await fetch(`${baseUrl}/bridge/pair/claim`, {
              method: 'POST',
              signal: controller.signal,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                requestId: pairingState.requestId,
                challengeSecret: pairingState.challengeSecret,
              }),
            });
            const d = await r.json().catch(() => ({}));
            if (seq !== pairingSeq || pairingState.status !== 'pending') return;
            if (r.ok && d.status === 'approved' && d.token) {
              clearInterval(pairingTimer);
              pairingTimer = null;
              const approvedName = pairingState.pendingInstanceName || config.instanceName || 'Daily Browser';
              pairingState.status = 'approved';
              pairingState.challengeSecret = '';
              await saveConfig({
                token: d.token,
                tokenSource: 'paired',
                pairedDeviceId: d.deviceId || '',
                instanceName: approvedName,
                enabled: true,
              });
              if (seq !== pairingSeq) return;
              wsFailures = 0;
              stopConnections();
              await ensureConnected();
              if (seq !== pairingSeq) return;
              pairingState = { status: 'approved', requestId: '', pairCode: '', expiresAt: 0, error: '' };
              return;
            }
            if (r.status === 403 || r.status === 410 || d.status === 'rejected') {
              clearInterval(pairingTimer);
              pairingTimer = null;
              pairingState = {
                status: 'error',
                requestId: '',
                pairCode: '',
                expiresAt: 0,
                error: d.error || '配对已被拒绝或已失效，请重新发起',
              };
            }
          } catch (e) {
            if (seq !== pairingSeq || pairingState.status !== 'pending') return;
            pairingState.error = e?.message || '轮询配对状态失败';
          }
        }, 1500);
        sendResponse({
          ok: true,
          pairingState: {
            status: pairingState.status,
            requestId: pairingState.requestId,
            pairCode: pairingState.pairCode,
            expiresAt: pairingState.expiresAt,
            error: '',
          },
        });
        return;
      } catch (e) {
        if (seq !== pairingSeq) { sendResponse({ ok: false }); return; }
        pairingState = { status: 'error', requestId: '', pairCode: '', expiresAt: 0, error: e?.message || '配对请求失败' };
        sendResponse({ ok: false, error: pairingState.error });
        return;
      }
    }
    if (type === 'bridge:getPairingState') {
      if (!isTrustedExtensionSender(sender)) { sendResponse({ ok: false }); return; }
      const { challengeSecret, ...safe } = pairingState;
      sendResponse({ ok: true, pairingState: safe });
      return;
    }
    if (type === 'bridge:cancelPairing') {
      if (!isTrustedExtensionSender(sender)) { sendResponse({ ok: false }); return; }
      ++pairingSeq;
      pairingAbortController?.abort();
      pairingAbortController = null;
      if (pairingTimer) { clearInterval(pairingTimer); pairingTimer = null; }
      pairingState = { status: 'idle', requestId: '', pairCode: '', expiresAt: 0, error: '' };
      sendResponse({ ok: true });
      return;
    }

    if (type === 'bridge:getStatus') {
      const recordingState = await getRecordingState();
      sendResponse({ ok: true, status: runtimeStatus, recordingState });
      return;
    }

    if (type === 'bridge:saveConfig') {
      const next = await saveConfig(message.patch || {});
      wsFailures = 0;
      stopConnections();
      await ensureConnected();
      // 等待连接状态脱离 connecting（最多 3 秒），让弹窗立即拿到真实重连结果
      const deadline = Date.now() + 3000;
      while (runtimeStatus.state === 'connecting' && Date.now() < deadline) {
        await sleep(80);
      }
      sendResponse({ ok: true, config: next, status: runtimeStatus });
      return;
    }

    if (type === 'bridge:testConnection') {
      const { config } = await getConfig();
      const serverUrl = (message.serverUrl || config.serverUrl || '').trim().replace(/\/+$/, '');
      const token = message.token !== undefined ? message.token : config.token;
      const check = validateServerUrl(serverUrl);
      if (!check.ok) {
        sendResponse({ ok: false, error: check.error });
        return;
      }
      try {
        const resp = await fetch(`${serverUrl}/bridge/health`, {
          headers: { 'Authorization': `Bearer ${token || ''}` },
        });
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          sendResponse({ ok: false, error: body.error || `HTTP ${resp.status}` });
          return;
        }
        sendResponse({ ok: true, health: body });
      } catch (err) {
        sendResponse({ ok: false, error: '无法连接本地服务，请确认 bridge_server.py 已启动' });
      }
      return;
    }

    if (type === 'bridge:startPicker') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || (!tab.url.startsWith('http://') && !tab.url.startsWith('https://'))) {
        sendResponse({ ok: false, error: '当前标签页不是普通网页，无法捕获元素' });
        return;
      }
      const { config } = await getConfig();
      await startGlobalPickerSession({
        mode: 'standalone',
        initialTabId: tab.id,
        configServerUrl: config.serverUrl || '',
      });
      sendResponse({ ok: true });
      return;
    }

    if (type === 'bridge:pickerLocked') {
      if (activePickerSession && activePickerSession.id === message.sessionId) {
        activePickerSession.lockedTabId = message.locked ? (sender?.tab?.id || activePickerSession.activeTabId) : null;
      }
      sendResponse({ ok: true });
      return;
    }

    if (type === 'bridge:pickerDone') {
      const pickedEl = message.element && typeof message.element === 'object' ? { ...message.element } : null;
      const fid = sender?.frameId ?? 0;
      if (pickedEl && fid > 0) {
        const reg = sender?.tab?.id ? frameRegistry.get(sender.tab.id)?.get(fid) : null;
        pickedEl.frameUrl = pickedEl.frameUrl || sender?.url || reg?.url || '';
        pickedEl.frameName = pickedEl.frameName || reg?.frameName || '';
        pickedEl.framePath = pickedEl.framePath || reg?.framePath || `frame:${fid}`;
      }
      if (sender?.tab?.id) {
        void clearPickerOnTab(sender.tab.id);
      }
      finishPickerSession(
        message.sessionId || '',
        {
          ok: Boolean(message.ok),
          element: pickedEl,
          error: message.error || '',
          errorCode: message.errorCode || '',
        },
        sender?.tab || null
      );
      sendResponse({ ok: true });
      return;
    }

    if (type === 'bridge:startRecorder') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || (!tab.url.startsWith('http://') && !tab.url.startsWith('https://'))) {
        sendResponse({ ok: false, error: '当前标签页不是普通网页，无法录制' });
        return;
      }
      const rec = await setRecordingState({
        active: true,
        panelOpen: true,
        tabId: tab.id,
        tabIds: [tab.id],
        startUrl: tab.url,
        steps: [],
      });
      await ensureContentInjected(tab.id);
      await chrome.tabs.sendMessage(tab.id, { type: 'bridge:resumeRecorder', recordingState: rec });
      sendResponse({ ok: true, recordingState: rec });
      return;
    }

    if (type === 'bridge:setRecorderActive') {
      const rec = await getRecordingState();
      const next = await setRecordingState({ ...rec, active: Boolean(message.active) });
      await syncRecorderToTabs(next, { excludeTabId: sender?.tab?.id || null });
      sendResponse({ ok: true, recordingState: next });
      return;
    }

    if (type === 'bridge:stopRecorder') {
      const rec = await getRecordingState();
      const tracked = Array.isArray(rec.tabIds) ? rec.tabIds : (rec.tabId ? [rec.tabId] : []);
      const next = await setRecordingState({ ...rec, active: false, panelOpen: false, tabId: null, tabIds: [] });
      for (const tid of tracked) {
        chrome.tabs.sendMessage(tid, { type: 'bridge:closeRecorder' }).catch(() => {});
      }
      sendResponse({ ok: true, recordingState: next });
      return;
    }

    if (type === 'bridge:recorderAddStep') {
      const rec = await getRecordingState();
      if (rec.active) {
        const steps = [...(rec.steps || []), message.step];
        const next = await setRecordingState({ ...rec, steps });
        await syncRecorderToTabs(next, { excludeTabId: sender?.tab?.id || null });
        sendResponse({ ok: true, recordingState: next });
        return;
      }
      sendResponse({ ok: false });
      return;
    }

    if (type === 'bridge:recorderUpdateSteps') {
      const rec = await getRecordingState();
      const next = await setRecordingState({ ...rec, steps: Array.isArray(message.steps) ? message.steps : [] });
      await syncRecorderToTabs(next, { excludeTabId: sender?.tab?.id || null });
      sendResponse({ ok: true, recordingState: next });
      return;
    }

    if (type === 'bridge:listElements') {
      const { config } = await getConfig();
      const check = validateServerUrl(config.serverUrl);
      if (!check.ok) {
        sendResponse({ ok: false, elements: [] });
        return;
      }
      try {
        const resp = await fetch(`${config.serverUrl}/bridge/elements`, {
          headers: { 'Authorization': `Bearer ${config.token || ''}` },
        });
        const body = await resp.json().catch(() => ({}));
        sendResponse({ ok: resp.ok, elements: Array.isArray(body.elements) ? body.elements : [] });
      } catch {
        sendResponse({ ok: false, elements: [] });
      }
      return;
    }

    if (type === 'bridge:saveElement') {
      const { config } = await getConfig();
      const check = validateServerUrl(config.serverUrl);
      if (!check.ok) {
        sendResponse({ ok: false, error: check.error });
        return;
      }
      try {
        const resp = await fetch(`${config.serverUrl}/bridge/elements`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${config.token || ''}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(message.element || {}),
        });
        const body = await resp.json().catch(() => ({}));
        sendResponse({ ok: resp.ok, element: body.element || null, error: body.error || '' });
      } catch {
        sendResponse({ ok: false, error: '无法连接本地服务保存元素' });
      }
      return;
    }

    if (type === 'bridge:saveRule') {
      const { config } = await getConfig();
      const rule = message.rule;
      const syncedToServer = await pushRuleToServer(config, rule);
      const rules = (config.savedRules || []).filter(r => r.id !== rule.id);
      rules.unshift(rule);
      const pending = (config.pendingOfflineRules || []).filter(r => r.id !== rule.id);
      if (!syncedToServer) {
        pending.unshift(rule);
      }
      const next = await saveConfig({
        savedRules: rules.slice(0, 100),
        pendingOfflineRules: pending.slice(0, 50),
      });
      sendResponse({ ok: true, savedRules: next.savedRules, syncedToServer });
      return;
    }

    if (type === 'bridge:deleteRule') {
      const { config } = await getConfig();
      const syncedDelete = await deleteRuleFromServer(config, message.id);
      const rules = (config.savedRules || []).filter(r => r.id !== message.id);
      const pending = (config.pendingOfflineRules || []).filter(r => r.id !== message.id);
      const next = await saveConfig({ savedRules: rules, pendingOfflineRules: pending });
      sendResponse({ ok: true, savedRules: next.savedRules, syncedDelete });
      return;
    }

    if (type === 'bridge:runLocalRule') {
      const rule = message.rule;
      if (!rule || !rule.payload) {
        sendResponse({ ok: false, error: '无效的规则' });
        return;
      }
      const action = rule.kind === 'replay' ? 'page.replay' : 'page.extract';
      // 用户在弹窗主动点击本地试跑，允许直接执行当前规则目标 URL
      const result = await runTaskLocally(action, rule.payload, 0, { bypassDomainCheck: true });
      sendResponse({ ok: true, result });
      return;
    }

    sendResponse({ ok: false, error: '未知消息类型' });
  })().catch(err => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
  return true;
});

// ============================================================
// 生命周期与定时保活
// ============================================================

async function init() {
  await cleanupOrphanResources();
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  await ensureConnected();
}

chrome.runtime.onInstalled.addListener(() => { void init(); });
chrome.runtime.onStartup.addListener(() => { void init(); });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    void ensureConnected();
  }
});

// Service Worker 每次被唤醒时确保连接与告警存在
void init();
