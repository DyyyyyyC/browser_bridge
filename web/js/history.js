import { $, api, escapeHtml, formatFriendlyError, showConfirm, showToast, stepLabel, store, t } from './state.js';

let runFilterStatus = 'all'; // 'all' | 'running' | 'ok' | 'fail'
let runFilterSource = 'all'; // 'all' | 'studio' | 'ai' | 'api' | 'scheduler' | 'debug'
let runSearchQuery = '';
let runPage = 1;
let runPageSize = 20;
const expandedRunIds = new Set();
let activeRunsPollTimer = null;

function isActiveRun(r) {
  if (!r) return false;
  if (r.active) return true;
  const st = String(r.state || '').toLowerCase();
  return st === 'running' || st === 'queued' || st === 'cancelling';
}

function formatDuration(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return '-';
  const n = Number(ms);
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(2)}s`;
}

function formatDateTime(ts) {
  if (!ts) return '-';
  const d = new Date(Number(ts) * 1000);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString();
}

function formatCompactTime(ts) {
  if (!ts) return '-';
  const d = new Date(Number(ts) * 1000);
  if (Number.isNaN(d.getTime())) return '-';
  const pad = (n) => String(n).padStart(2, '0');
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const now = new Date();
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `今天 ${hms}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${hms}`;
  }
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatShortUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const path = u.pathname === '/' ? '' : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return s;
  }
}

export function renderPendingPairBanner() {
  const banner = $('pair-banner');
  if (!banner) return;
  const list = store.pendingPairs || [];
  if (!list.length) {
    banner.hidden = true;
    banner.innerHTML = '';
    return;
  }
  const req = list[0];
  banner.hidden = false;
  banner.innerHTML = `
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px;color:#1e3a8a;">
      <strong>浏览器插件请求连接：</strong>
      <span>${escapeHtml(req.instanceName)}</span>
      <span>核对验证码：</span>
      <code style="font-size:16px;font-weight:700;letter-spacing:3px;background:#fff;border:1px solid #93c5fd;padding:2px 8px;border-radius:6px;color:#0f172a;">${escapeHtml(req.pairCode)}</code>
      ${list.length > 1 ? `<span style="font-size:11px;color:#475569;">（另有 ${list.length - 1} 条待处理）</span>` : ''}
    </div>
    <div style="display:flex;gap:8px;">
      <button type="button" id="btn-approve-pair" class="btn primary">允许连接</button>
      <button type="button" id="btn-reject-pair" class="btn">拒绝</button>
    </div>
  `;
  $('btn-approve-pair')?.addEventListener('click', async () => {
    try {
      await api('POST', '/bridge/pair/approve', { requestId: req.requestId, pairCode: req.pairCode });
      showToast(`已允许「${req.instanceName}」连接`);
      await store.refreshAll();
    } catch (err) {
      showToast(`批准失败：${err.message}`, true);
    }
  });
  $('btn-reject-pair')?.addEventListener('click', async () => {
    try {
      await api('POST', '/bridge/pair/reject', { requestId: req.requestId });
      showToast('已拒绝该连接请求');
      await store.refreshAll();
    } catch (err) {
      showToast(`拒绝失败：${err.message}`, true);
    }
  });
}

function buildUnifiedBrowserList() {
  const onlineList = store.clients || [];
  const pairedActive = (store.pairedClients || []).filter(d => !d.revoked);
  const byClientId = new Map();

  for (const d of pairedActive) {
    const key = d.clientId || d.deviceId;
    const lc = d.launchConfig || null;
    const launchable = d.launchable !== undefined ? Boolean(d.launchable) : Boolean(lc && (lc.executable || lc.shortcutPath));
    const autoLaunchable = d.autoLaunchable !== undefined ? Boolean(d.autoLaunchable) : Boolean(launchable && lc?.autoLaunch !== false);
    byClientId.set(key, {
      key,
      clientId: d.clientId || '',
      deviceId: d.deviceId,
      name: d.name,
      online: false,
      paired: true,
      transport: '',
      version: '',
      inFlight: 0,
      maxConcurrency: 1,
      tokenPrefix: d.tokenPrefix || '',
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      launchConfig: lc,
      detectStatus: d.detectStatus || (launchable ? 'ready' : 'idle'),
      detectError: d.detectError || '',
      launchable,
      autoLaunchable,
    });
  }

  for (const c of onlineList) {
    const key = c.clientId;
    const existing = byClientId.get(key);
    if (existing) {
      existing.online = true;
      existing.name = c.name || existing.name;
      existing.transport = c.transport || 'ws';
      existing.version = c.version || '';
      existing.inFlight = c.inFlight ?? 0;
      existing.maxConcurrency = c.maxConcurrency ?? 1;
      if (c.lastSeen) existing.lastSeenAt = c.lastSeen;
    } else {
      byClientId.set(key, {
        key,
        clientId: c.clientId,
        deviceId: '',
        name: c.name,
        online: true,
        paired: false,
        transport: c.transport || 'ws',
        version: c.version || '',
        inFlight: c.inFlight ?? 0,
        maxConcurrency: c.maxConcurrency ?? 1,
        tokenPrefix: '',
        createdAt: null,
        lastSeenAt: c.lastSeen || null,
        launchConfig: null,
        detectStatus: 'idle',
        detectError: '',
        launchable: false,
        autoLaunchable: false,
      });
    }
  }

  return Array.from(byClientId.values()).sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return (b.lastSeenAt || b.createdAt || 0) - (a.lastSeenAt || a.createdAt || 0);
  });
}

function getExeBasename(exePath) {
  const s = String(exePath || '').trim();
  if (!s) return '';
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s;
}

function summarizeLaunchArgs(lc) {
  const parts = [];
  const args = String(lc?.args || '');
  const dataDirMatch = args.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (dataDirMatch) {
    const rawDir = dataDirMatch[1] || dataDirMatch[2] || dataDirMatch[3] || '';
    const baseDir = getExeBasename(rawDir.replace(/[\\/]+$/, ''));
    if (baseDir) parts.push(`数据目录：${baseDir}`);
  }
  const profMatch = args.match(/--profile-directory=(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (profMatch) {
    const prof = profMatch[1] || profMatch[2] || profMatch[3] || '';
    if (prof) parts.push(`Profile：${prof}`);
  }
  const proxyMatch = args.match(/--proxy-server=(?:"([^"]+)"|'([^']+)'|(\S+))/i);
  if (proxyMatch) {
    const proxy = proxyMatch[1] || proxyMatch[2] || proxyMatch[3] || '';
    if (proxy) parts.push(`代理：${proxy}`);
  }
  if (lc?.shortcutPath) {
    parts.push(`快捷方式：${getExeBasename(lc.shortcutPath)}`);
  }
  return parts.join(' · ');
}

let detectPollTimer = null;
function syncDetectPolling(unified) {
  const hasDetecting = unified.some(item => item.paired && item.detectStatus === 'detecting');
  if (hasDetecting && !detectPollTimer) {
    detectPollTimer = setInterval(() => {
      if (document.hidden) return;
      if (typeof store.refreshClientsOnly === 'function') {
        void store.refreshClientsOnly();
      } else if (typeof store.refreshAll === 'function') {
        void store.refreshAll();
      }
    }, 2000);
  } else if (!hasDetecting && detectPollTimer) {
    clearInterval(detectPollTimer);
    detectPollTimer = null;
  }
}

let launchDialogBound = false;
let currentLaunchDevice = null;
let currentLaunchWorkingDir = '';

function openLaunchConfigDialog(item) {
  const dlg = $('launch-config-dialog');
  if (!dlg || !item?.deviceId) return;
  currentLaunchDevice = item;
  const lc = item.launchConfig || {};
  currentLaunchWorkingDir = lc.workingDirectory || '';
  $('launch-config-title').textContent = `启动配置 · ${item.name || item.clientId}`;
  const sub = $('launch-config-sub');
  if (sub) {
    if (lc.executable && lc.source === 'auto') {
      sub.textContent = '已由本机连接自动捕获启动路径与参数，可直接一键拉起，也可按需微调。';
    } else if (lc.executable) {
      sub.textContent = '当前使用手动保存的启动配置；可继续编辑、重新解析 .lnk，或点击左下角重新探测以恢复自动捕获。';
    } else {
      sub.textContent = '填入桌面快捷方式（.lnk）路径后点「解析快捷方式」，或直接填写浏览器程序路径与启动参数。';
    }
  }
  $('launch-shortcut-path').value = lc.shortcutPath || '';
  $('launch-executable').value = lc.executable || '';
  $('launch-args').value = lc.args || '';
  $('launch-auto-enabled').checked = lc.autoLaunch !== false;
  const redetectBtn = $('btn-redetect-launch-config');
  if (redetectBtn) {
    redetectBtn.disabled = !item.online;
    redetectBtn.title = item.online ? '从当前在线的本机浏览器进程重新捕获启动路径与参数' : '浏览器离线时无法探测，请先打开浏览器连接';
  }

  if (!launchDialogBound) {
    launchDialogBound = true;
    $('btn-cancel-launch-config')?.addEventListener('click', () => dlg.close('cancel'));

    $('btn-resolve-shortcut')?.addEventListener('click', async () => {
      const shortcutPath = $('launch-shortcut-path').value.trim().replace(/^["']|["']$/g, '');
      if (!shortcutPath) {
        showToast('请先输入 .lnk 快捷方式路径', true);
        return;
      }
      const btn = $('btn-resolve-shortcut');
      btn.disabled = true;
      btn.textContent = '解析中...';
      try {
        const res = await api('POST', '/bridge/paired-clients/resolve-shortcut', { shortcutPath });
        $('launch-shortcut-path').value = shortcutPath;
        $('launch-executable').value = res.executable || '';
        $('launch-args').value = res.args || '';
        currentLaunchWorkingDir = res.workingDirectory || '';
        showToast('已解析快捷方式并填入程序路径与启动参数');
      } catch (err) {
        showToast(`解析快捷方式失败：${err.message}`, true);
      } finally {
        btn.disabled = false;
        btn.textContent = '解析快捷方式';
      }
    });

    $('btn-redetect-launch-config')?.addEventListener('click', async () => {
      if (!currentLaunchDevice?.deviceId) return;
      const btn = $('btn-redetect-launch-config');
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '探测中...';
      try {
        const res = await api('POST', `/bridge/paired-clients/${encodeURIComponent(currentLaunchDevice.deviceId)}/redetect`, {});
        const nextLc = res.device?.launchConfig || {};
        $('launch-shortcut-path').value = nextLc.shortcutPath || '';
        $('launch-executable').value = nextLc.executable || '';
        $('launch-args').value = nextLc.args || '';
        $('launch-auto-enabled').checked = nextLc.autoLaunch !== false;
        currentLaunchWorkingDir = nextLc.workingDirectory || '';
        showToast('已重新探测并保存当前浏览器启动配置');
        await store.refreshAll({ forceSyncCurrent: true });
      } catch (err) {
        showToast(`重新探测失败：${err.message}`, true);
      } finally {
        btn.disabled = !currentLaunchDevice?.online;
        btn.textContent = oldText;
      }
    });

    $('btn-save-launch-config')?.addEventListener('click', async () => {
      if (!currentLaunchDevice?.deviceId) return;
      const shortcutPath = $('launch-shortcut-path').value.trim().replace(/^["']|["']$/g, '');
      const executable = $('launch-executable').value.trim().replace(/^["']|["']$/g, '');
      const args = $('launch-args').value.trim();
      const autoLaunch = Boolean($('launch-auto-enabled').checked);
      if (!executable && !shortcutPath) {
        showToast('请填写浏览器程序路径或 .lnk 快捷方式路径', true);
        return;
      }
      const btn = $('btn-save-launch-config');
      btn.disabled = true;
      try {
        await api('POST', `/bridge/paired-clients/${encodeURIComponent(currentLaunchDevice.deviceId)}/launch-config`, {
          shortcutPath,
          executable,
          args,
          workingDirectory: currentLaunchWorkingDir,
          autoLaunch,
        });
        showToast('启动配置已保存');
        dlg.close('ok');
        await store.refreshAll({ forceSyncCurrent: true });
      } catch (err) {
        showToast(`保存失败：${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-clear-launch-config')?.addEventListener('click', async () => {
      if (!currentLaunchDevice?.deviceId) return;
      const btn = $('btn-clear-launch-config');
      btn.disabled = true;
      try {
        await api('POST', `/bridge/paired-clients/${encodeURIComponent(currentLaunchDevice.deviceId)}/launch-config`, {
          clear: true,
        });
        showToast('已清除启动配置');
        dlg.close('ok');
        await store.refreshAll({ forceSyncCurrent: true });
      } catch (err) {
        showToast(`清除失败：${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });
  }

  dlg.showModal();
}

export function renderClients() {
  const unified = buildUnifiedBrowserList();
  syncDetectPolling(unified);

  const targetSel = $('rule-target-client');
  if (targetSel) {
    const prev = targetSel.value;
    const selectable = unified.filter(item => item.online || (item.paired && item.launchable));
    targetSel.innerHTML = `<option value="">${escapeHtml(t('web.client.auto'))}</option>` + selectable.map(c => {
      let suffix;
      if (c.online) suffix = `${c.transport || 'ws'} · ${c.clientId}`;
      else if (c.autoLaunchable) suffix = `离线·自动拉起 · ${c.clientId}`;
      else suffix = `离线·需手动拉起 · ${c.clientId}`;
      return `<option value="${escapeHtml(c.clientId)}">${escapeHtml(c.name)} (${escapeHtml(suffix)})</option>`;
    }).join('');
    if (prev && selectable.some(c => c.clientId === prev)) {
      targetSel.value = prev;
    }
  }

  // 同步元素页顶栏的「捕获 / 校验浏览器」下拉框（明确选中具体在线浏览器，不模糊乱跳）
  const elClientSel = $('el-target-client');
  if (elClientSel) {
    const prev = elClientSel.value;
    const savedPref = localStorage.getItem('bb_el_target_client') || '';
    const onlineOnly = unified.filter(item => item.online);
    if (!onlineOnly.length) {
      elClientSel.innerHTML = '<option value="">暂无在线浏览器</option>';
      elClientSel.value = '';
    } else {
      elClientSel.innerHTML = onlineOnly.map(c =>
        `<option value="${escapeHtml(c.clientId)}">${escapeHtml(c.name)} (${escapeHtml(c.clientId)})</option>`
      ).join('');
      const hasPrev = prev && onlineOnly.some(c => c.clientId === prev);
      const hasSaved = savedPref && onlineOnly.some(c => c.clientId === savedPref);
      if (hasPrev) {
        elClientSel.value = prev;
      } else if (hasSaved) {
        elClientSel.value = savedPref;
      } else {
        // 首次未选过时优先选择常规浏览器（避开配置了独立隔离目录或代理参数的实例）
        const regular = onlineOnly.find(c => {
          const args = String(c.launchConfig?.args || '');
          return !/--proxy-server|--user-data-dir/i.test(args);
        }) || onlineOnly[0];
        elClientSel.value = regular.clientId;
      }
    }
    const elDot = $('el-browser-dot');
    if (elDot) elDot.classList.toggle('is-online', onlineOnly.length > 0);
    elClientSel.dataset.syncing = '1';
    elClientSel.dispatchEvent(new Event('change'));
    delete elClientSel.dataset.syncing;
  }

  const onlineCount = unified.filter(x => x.online).length;
  const pairedCount = unified.filter(x => x.paired).length;

  const summaryEl = $('clients-summary-bar');
  if (summaryEl) {
    summaryEl.innerHTML = `
      <span>共 <strong>${unified.length}</strong> 台浏览器</span>
      <span>·</span>
      <span>在线 <strong style="color:#15803d;">${onlineCount}</strong> 台</span>
      <span>·</span>
      <span>已配对授权 <strong>${pairedCount}</strong> 台</span>
    `;
  }

  const box = $('clients-container');
  if (!box) return;
  if (!unified.length) {
    box.innerHTML = `
      <div class="clients-empty-card">
        <strong>还没有已连接的浏览器插件</strong>
        <div>1. 打开 Edge / Chrome 右上角的 Browser Bridge 插件图标；2. 点击「一键连接本地工作台」；3. 在本页面顶部点击「允许连接」即可完成安全配对。</div>
      </div>
    `;
    return;
  }

  box.innerHTML = unified.map(item => {
    const lc = item.launchConfig;
    const hasLaunch = item.launchable;
    const exeLabel = getExeBasename(lc?.executable || lc?.shortcutPath);
    let barCls = '';
    let launchSummary = '';
    let launchMeta = '';
    if (item.detectStatus === 'detecting') {
      barCls = 'is-detecting';
      launchSummary = '正在自动探测本机浏览器启动路径与参数...';
    } else if (hasLaunch) {
      barCls = 'is-ready';
      launchSummary = `${exeLabel}${lc.source === 'auto' ? '（自动探测）' : '（手动配置）'}${item.autoLaunchable ? ' · 离线自动拉起' : ' · 仅手动拉起'}`;
      launchMeta = summarizeLaunchArgs(lc);
    } else if (item.detectStatus === 'failed') {
      barCls = 'is-failed';
      launchSummary = `自动探测失败${item.detectError ? `：${item.detectError}` : '，可点击「重新探测」或手动配置'}`;
    } else {
      launchSummary = '未配置启动路径（连接后自动探测或手动配置）';
    }
    const launchTitle = hasLaunch ? `${lc.executable || lc.shortcutPath}${lc.args ? ' ' + lc.args : ''}` : '';
    return `
    <div class="client-card ${item.online ? '' : 'is-offline'}">
      <div class="client-card-head">
        <div class="client-title-wrap">
          <span class="status-dot ${item.online ? 'online' : 'offline'}"></span>
          <span class="client-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
        </div>
        <div class="client-badges">
          <span class="client-chip ${item.online ? 'online' : ''}">${item.online ? '在线' : '离线'}</span>
          <span class="client-chip ${item.paired ? 'paired' : ''}">${item.paired ? '已安全配对' : '全局凭据'}</span>
        </div>
      </div>
      <div class="client-meta-grid">
        <div>实例 ID：<code>${escapeHtml(item.clientId || '-')}</code></div>
        <div>${item.online ? `传输通道：${escapeHtml((item.transport || 'ws').toUpperCase())}` : '传输通道：未连接'}</div>
        <div>${item.online ? `运行中 / 并发：${item.inFlight} / ${item.maxConcurrency}` : `配对时间：${escapeHtml(formatDateTime(item.createdAt))}`}</div>
        <div>最近活跃：${escapeHtml(formatDateTime(item.lastSeenAt))}</div>
      </div>
      ${item.paired ? `
      <div class="client-launch-bar ${barCls}" title="${escapeHtml(launchTitle)}">
        <span class="client-launch-text">启动配置：${escapeHtml(launchSummary)}</span>
        ${launchMeta ? `<span class="client-launch-meta">${escapeHtml(launchMeta)}</span>` : ''}
      </div>` : ''}
      <div class="client-card-foot">
        ${(!item.online && item.paired && hasLaunch) ? `<button type="button" class="btn primary sm" data-launch-device="${escapeHtml(item.deviceId)}">拉起浏览器</button>` : ''}
        ${(item.online && item.paired) ? `<button type="button" class="btn sm" data-redetect-device="${escapeHtml(item.deviceId)}">重新探测</button>` : ''}
        ${item.online ? `<button type="button" class="btn sm" data-ping-client="${escapeHtml(item.clientId)}">Ping 检测</button>` : ''}
        ${item.paired ? `<button type="button" class="btn sm" data-config-launch="${escapeHtml(item.deviceId)}">启动配置</button>` : ''}
        ${item.paired ? `<button type="button" class="btn danger sm" data-revoke-device="${escapeHtml(item.deviceId)}">撤销授权</button>` : ''}
      </div>
    </div>
  `;
  }).join('');

  box.querySelectorAll('[data-launch-device]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const devId = btn.dataset.launchDevice;
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '拉起并等待重连...';
      try {
        const res = await api('POST', `/bridge/paired-clients/${encodeURIComponent(devId)}/launch`, {
          waitSeconds: 18,
        });
        if (res.online) {
          showToast(res.alreadyOnline ? '该浏览器已在线' : '浏览器已拉起并成功重连上线');
        } else {
          showToast('已拉起浏览器进程，但尚未收到插件连接，请检查扩展是否已启用', true);
        }
        await store.refreshAll({ forceSyncCurrent: true });
      } catch (err) {
        showToast(`拉起失败：${err.message}`, true);
      } finally {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    });
  });

  box.querySelectorAll('[data-redetect-device]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const devId = btn.dataset.redetectDevice;
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '探测中...';
      try {
        await api('POST', `/bridge/paired-clients/${encodeURIComponent(devId)}/redetect`, {});
        showToast('已重新探测并更新浏览器启动配置');
        await store.refreshAll({ forceSyncCurrent: true });
      } catch (err) {
        showToast(`重新探测失败：${err.message}`, true);
      } finally {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    });
  });

  box.querySelectorAll('[data-config-launch]').forEach(btn => {
    btn.addEventListener('click', () => {
      const devId = btn.dataset.configLaunch;
      const item = unified.find(x => x.deviceId === devId);
      if (item) openLaunchConfigDialog(item);
    });
  });

  box.querySelectorAll('[data-ping-client]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.pingClient;
      btn.disabled = true;
      try {
        const res = await api('POST', '/bridge/tasks', {
          action: 'page.ping',
          payload: {},
          clientId: cid,
          timeoutMs: 8000,
          waitSeconds: 8,
        });
        if (res.ok) showToast(`Ping 成功：耗时 ${res.meta?.elapsedMs ?? 0}ms`);
        else showToast(`Ping 失败：${formatFriendlyError(res.errorCode, res.error, res.data)}`, true);
      } catch (err) {
        showToast(`Ping 失败：${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  box.querySelectorAll('[data-revoke-device]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const devId = btn.dataset.revokeDevice;
      const ok = await showConfirm({
        title: '撤销浏览器授权',
        message: '撤销后该浏览器插件将立即断开连接，且无法再访问本机服务（如需继续使用可重新一键配对）。确定继续吗？',
        confirmText: '确认撤销',
        danger: true,
      });
      if (!ok) return;
      try {
        await api('DELETE', `/bridge/paired-clients/${encodeURIComponent(devId)}`);
        showToast('已撤销该浏览器的连接授权');
        await store.refreshAll();
      } catch (err) {
        showToast(`撤销失败：${err.message}`, true);
      }
    });
  });
}

function getRunSourceKey(r) {
  const src = String(r?.source || '').trim().toLowerCase();
  if (src === 'ai' || src === 'api' || src === 'scheduler' || src === 'debug' || src === 'studio') return src;
  if (r?.ruleId) return 'studio';
  if (r?.action === 'page.ping') return 'debug';
  return 'api';
}

function getRunSourceMeta(r) {
  const src = getRunSourceKey(r);
  if (src === 'ai') return { cls: 'ai', text: 'AI 调用' };
  if (src === 'api') return { cls: 'api', text: '外部 API' };
  if (src === 'scheduler') return { cls: 'api', text: '定时调度' };
  if (src === 'debug') return { cls: 'debug', text: r?.action === 'page.ping' ? '检测' : '调试' };
  return { cls: 'studio', text: '工作台' };
}

function getRunDisplayTitle(r) {
  if (r?.ruleName) return r.ruleName;
  if (r?.action === 'page.replay') return '临时流程';
  if (r?.action === 'page.ping') return '连接检测 (Ping)';
  if (r?.action === 'page.extract') return '临时数据提取';
  return r?.action || '任务';
}

function getRunBadgeMeta(r) {
  const st = String(r.state || '').toLowerCase();
  if (st === 'running') return { cls: 'running', text: '运行中' };
  if (st === 'queued') return { cls: 'queued', text: '排队中' };
  if (st === 'cancelling') return { cls: 'warn', text: '正在停止' };
  if (r.ok) return { cls: 'ok', text: '成功' };
  if (st === 'cancelled') return { cls: 'warn', text: '已取消' };
  if (st === 'unknown') return { cls: 'warn', text: '状态未知' };
  return { cls: 'fail', text: '失败' };
}

function renderStepTimeline(stepLog) {
  if (!Array.isArray(stepLog) || !stepLog.length) return '';
  const rows = stepLog.map((s, idx) => {
    const failed = s.ok === false || Boolean(s.error);
    const label = stepLabel(s.type);
    const dur = s.durationMs != null ? formatDuration(s.durationMs) : '';
    const extra = failed ? (s.error || s.errorCode || '失败') : (s.matchedCount != null ? `命中 ${s.matchedCount} 项` : '');
    return `
      <div class="run-step-row ${failed ? 'is-fail' : ''}">
        <div class="run-step-left">
          <span class="run-step-idx">${idx + 1}</span>
          <strong>${escapeHtml(label)}</strong>
          ${extra ? `<span style="color:${failed ? '#b91c1c' : '#64748b'};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(extra)}</span>` : ''}
        </div>
        <span style="color:#64748b;font-variant-numeric:tabular-nums;flex-shrink:0;">${escapeHtml(dur)}</span>
      </div>
    `;
  }).join('');
  return `
    <div style="margin-top:8px;">
      <div style="font-size:11px;font-weight:600;color:#475569;margin-bottom:4px;">步骤执行明细（共 ${stepLog.length} 步）</div>
      <div class="run-steps-list">${rows}</div>
    </div>
  `;
}

export function renderRuns() {
  const all = store.runs || [];
  const activeList = all.filter(isActiveRun);
  const finished = all.filter(r => !isActiveRun(r));
  const okCount = finished.filter(r => r.ok).length;
  const failCount = finished.length - okCount;
  const rate = finished.length ? `${Math.round((okCount / finished.length) * 100)}%` : '-';

  if ($('runs-count')) $('runs-count').textContent = String(all.length);
  if ($('runs-ok-count')) $('runs-ok-count').textContent = String(okCount);
  if ($('runs-fail-count')) $('runs-fail-count').textContent = String(failCount);
  if ($('runs-rate')) $('runs-rate').textContent = rate;
  const runningTab = $('runs-filter-running-tab');
  if (runningTab) {
    runningTab.textContent = activeList.length ? `运行中 (${activeList.length})` : '运行中';
  }

  // 当运行历史页存在活跃任务时自动每 2 秒刷新一次，任务结束后自动停止轮询
  if (activeList.length > 0 && store.currentView === 'history') {
    if (!activeRunsPollTimer) {
      activeRunsPollTimer = setInterval(() => {
        if (store.currentView !== 'history') {
          clearInterval(activeRunsPollTimer);
          activeRunsPollTimer = null;
          return;
        }
        void store.refreshAll();
      }, 2000);
    }
  } else if (activeRunsPollTimer) {
    clearInterval(activeRunsPollTimer);
    activeRunsPollTimer = null;
  }

  const box = $('runs-container');
  const pager = $('runs-pagination');
  if (!box) return;

  const q = runSearchQuery.trim().toLowerCase();
  const filtered = all.filter(r => {
    const active = isActiveRun(r);
    if (runFilterStatus === 'running' && !active) return false;
    if (runFilterStatus === 'ok' && (active || !r.ok)) return false;
    if (runFilterStatus === 'fail' && (active || r.ok)) return false;
    if (runFilterSource !== 'all' && getRunSourceKey(r) !== runFilterSource) return false;
    if (!q) return true;
    const srcMeta = getRunSourceMeta(r);
    const hay = `${getRunDisplayTitle(r)} ${srcMeta.text} ${r.caller || ''} ${r.action || ''} ${r.url || ''} ${r.error || ''} ${r.errorCode || ''} ${r.meta?.clientName || ''} ${r.meta?.clientId || ''}`.toLowerCase();
    return hay.includes(q);
  });

  if (!filtered.length) {
    box.innerHTML = `<div class="runs-empty-box">${all.length ? '没有匹配当前筛选条件的运行记录' : '暂无执行记录，运行任意自动化流程后将在此展示完整日志'}</div>`;
    if (pager) pager.hidden = true;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / runPageSize));
  if (runPage > totalPages) runPage = totalPages;
  if (runPage < 1) runPage = 1;
  const startIdx = (runPage - 1) * runPageSize;
  const pageItems = filtered.slice(startIdx, startIdx + runPageSize);

  const buildRunDetailHtml = (r, localIdx) => {
    const active = isActiveRun(r);
    const badge = getRunBadgeMeta(r);
    const srcMeta = getRunSourceMeta(r);
    const callerLabel = r.caller ? `${srcMeta.text} · ${r.caller}` : srcMeta.text;
    const browserTag = r.meta?.clientName || r.meta?.clientId || '-';
    const friendlyMsg = (!active && !r.ok) ? formatFriendlyError(r.errorCode, r.error, r.data) : '';
    const stepLog = r.meta?.stepLog || r.data?.stepLog || [];
    const errBanner = (!active && !r.ok)
      ? `<div class="out-alert out-alert-fail" style="margin-top:8px;">
          <div class="out-alert-head">
            <span class="out-badge fail">${escapeHtml(badge.text)}</span>
            <span class="out-alert-title">${escapeHtml(r.errorCode || 'ERROR')}</span>
          </div>
          <div class="out-alert-msg">${escapeHtml(friendlyMsg)}</div>
        </div>`
      : '';
    return `
      <div class="run-meta-grid">
        <div class="run-meta-cell">
          <span class="run-meta-cell-k">执行浏览器</span>
          <span class="run-meta-cell-v" title="${escapeHtml(browserTag)}">${escapeHtml(browserTag)}</span>
        </div>
        <div class="run-meta-cell">
          <span class="run-meta-cell-k">触发来源</span>
          <span class="run-meta-cell-v" title="${escapeHtml(callerLabel)}">${escapeHtml(callerLabel)}</span>
        </div>
        <div class="run-meta-cell">
          <span class="run-meta-cell-k">执行时间</span>
          <span class="run-meta-cell-v">${escapeHtml(formatDateTime(r.createdAt))}</span>
        </div>
        <div class="run-meta-cell">
          <span class="run-meta-cell-k">任务 ID</span>
          <span class="run-meta-cell-v"><code>${escapeHtml(r.taskId || '-')}</code></span>
        </div>
        ${r.url ? `
        <div class="run-meta-cell" style="grid-column: 1 / -1;">
          <span class="run-meta-cell-k">目标页面</span>
          <span class="run-meta-cell-v" title="${escapeHtml(r.url)}">${escapeHtml(r.url)}</span>
        </div>` : ''}
      </div>
      ${errBanner}
      ${renderStepTimeline(stepLog)}
      <div class="run-detail-actions">
        ${active ? '' : `<button type="button" class="btn sm" data-export-run="${localIdx}">导出诊断 JSON</button>`}
      </div>
      <details class="output-raw-details" style="margin-top:6px;">
        <summary>查看原始 JSON（调试用）</summary>
        <pre class="code-box output-dock-pre">${escapeHtml(JSON.stringify(active ? r : (r.ok ? r.data : { errorCode: r.errorCode, error: r.error, data: r.data, meta: r.meta }), null, 2))}</pre>
      </details>
    `;
  };

  const bindDetailExport = (container) => {
    container.querySelectorAll('[data-export-run]').forEach(btn => {
      if (btn.dataset.boundExport) return;
      btn.dataset.boundExport = '1';
      btn.addEventListener('click', () => {
        const r = pageItems[Number(btn.dataset.exportRun)];
        if (!r) return;
        const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `run-${r.taskId || 'diagnostic'}.json`;
        a.click();
        URL.revokeObjectURL(url);
      });
    });
  };

  box.innerHTML = pageItems.map((r, idx) => {
    const active = isActiveRun(r);
    const dtCompact = formatCompactTime(r.createdAt);
    const dtFull = formatDateTime(r.createdAt);
    const dur = formatDuration(r.meta?.elapsedMs);
    const badge = getRunBadgeMeta(r);
    const srcMeta = getRunSourceMeta(r);
    const displayTitle = getRunDisplayTitle(r);
    const callerLabel = r.caller ? `${srcMeta.text} · ${r.caller}` : srcMeta.text;
    const browserTag = r.meta?.clientName || r.meta?.clientId || '';
    const prog = r.progress;
    const stepLog = r.meta?.stepLog || r.data?.stepLog || [];
    let subText = '';
    if (active) {
      subText = prog && prog.stepNo
        ? `正在执行第 ${prog.stepNo} 步 · ${stepLabel(prog.stepType || '')}`
        : (r.state === 'queued' ? '排队等待空闲浏览器…' : (r.state === 'cancelling' ? '正在等待浏览器确认停止…' : '正在执行…'));
    } else if (!r.ok) {
      subText = formatFriendlyError(r.errorCode, r.error, r.data);
    } else {
      const shortUrl = formatShortUrl(r.url);
      const stepTip = stepLog.length ? `共 ${stepLog.length} 步` : '';
      subText = [stepTip, shortUrl].filter(Boolean).join(' · ');
    }
    const runKey = r.taskId || `row_${startIdx + idx}`;
    const isExpanded = expandedRunIds.has(runKey);
    return `
      <details class="run-item ${active ? 'is-active-run' : ''}" data-run-key="${escapeHtml(runKey)}" data-page-idx="${idx}" ${isExpanded ? 'open' : ''}>
        <summary>
          <div class="run-sum-left">
            <span class="out-badge ${badge.cls}">${escapeHtml(badge.text)}</span>
            <div class="run-title-col">
              <div class="run-title-line">
                <span class="run-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</span>
                <span class="run-source-tag ${srcMeta.cls}" title="${escapeHtml(callerLabel)}">${escapeHtml(srcMeta.text)}</span>
                ${browserTag ? `<span class="run-browser-tag" title="执行浏览器：${escapeHtml(browserTag)}">${escapeHtml(browserTag)}</span>` : ''}
              </div>
              ${subText ? `<div class="run-sub ${(!active && !r.ok) ? 'is-fail' : ''}" title="${escapeHtml(subText)}">${escapeHtml(subText)}</div>` : ''}
            </div>
          </div>
          <div class="run-sum-right">
            ${active && r.state !== 'cancelling' ? `<button type="button" class="btn sm danger" data-cancel-run="${escapeHtml(r.taskId || '')}">停止</button>` : ''}
            <span class="run-dur-pill">${escapeHtml(dur)}</span>
            <span title="${escapeHtml(dtFull)}">${escapeHtml(dtCompact)}</span>
            <svg class="run-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
          </div>
        </summary>
        <div class="run-detail-body">${isExpanded ? buildRunDetailHtml(r, idx) : ''}</div>
      </details>
    `;
  }).join('');

  bindDetailExport(box);

  box.querySelectorAll('details.run-item').forEach(det => {
    det.addEventListener('toggle', () => {
      const key = det.dataset.runKey || '';
      const idx = Number(det.dataset.pageIdx);
      if (det.open) {
        if (key) expandedRunIds.add(key);
        const body = det.querySelector('.run-detail-body');
        if (body && !body.innerHTML.trim() && pageItems[idx]) {
          body.innerHTML = buildRunDetailHtml(pageItems[idx], idx);
          bindDetailExport(body);
        }
      } else if (key) {
        expandedRunIds.delete(key);
      }
    });
  });

  box.querySelectorAll('[data-cancel-run]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const tid = btn.dataset.cancelRun;
      if (!tid) return;
      btn.disabled = true;
      btn.textContent = '停止中…';
      try {
        await api('POST', `/bridge/tasks/${encodeURIComponent(tid)}/cancel`, {});
        showToast('已发送停止请求，等待浏览器确认…');
        await store.refreshAll();
      } catch (err) {
        showToast(`停止失败：${err.message}`, true);
        btn.disabled = false;
        btn.textContent = '停止';
      }
    });
  });

  if (pager) {
    const endIdx = Math.min(filtered.length, startIdx + pageItems.length);
    pager.hidden = false;
    pager.innerHTML = `
      <span>显示第 <strong>${startIdx + 1}-${endIdx}</strong> 条，共 <strong>${filtered.length}</strong> 条记录</span>
      <div class="runs-page-controls">
        <select id="runs-page-size-sel" class="input runs-page-size" aria-label="每页条数">
          <option value="20" ${runPageSize === 20 ? 'selected' : ''}>20 条/页</option>
          <option value="50" ${runPageSize === 50 ? 'selected' : ''}>50 条/页</option>
          <option value="100" ${runPageSize === 100 ? 'selected' : ''}>100 条/页</option>
        </select>
        <button type="button" class="btn sm" id="btn-runs-prev" ${runPage <= 1 ? 'disabled' : ''}>上一页</button>
        <span class="runs-page-num">第 ${runPage} / ${totalPages} 页</span>
        <button type="button" class="btn sm" id="btn-runs-next" ${runPage >= totalPages ? 'disabled' : ''}>下一页</button>
      </div>
    `;
    $('runs-page-size-sel')?.addEventListener('change', (e) => {
      runPageSize = Number(e.target.value) || 20;
      runPage = 1;
      renderRuns();
    });
    $('btn-runs-prev')?.addEventListener('click', () => {
      if (runPage > 1) {
        runPage -= 1;
        renderRuns();
      }
    });
    $('btn-runs-next')?.addEventListener('click', () => {
      if (runPage < totalPages) {
        runPage += 1;
        renderRuns();
      }
    });
  }
}

export function initHistoryView() {
  $('runs-filter-tabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-run-filter]');
    if (!btn) return;
    runFilterStatus = btn.dataset.runFilter || 'all';
    runPage = 1;
    document.querySelectorAll('#runs-filter-tabs .seg-tab').forEach(b => {
      b.classList.toggle('active', b === btn);
    });
    renderRuns();
  });

  $('runs-source-filter')?.addEventListener('change', (e) => {
    runFilterSource = e.target.value || 'all';
    runPage = 1;
    renderRuns();
  });

  $('runs-search-input')?.addEventListener('input', (e) => {
    runSearchQuery = e.target.value || '';
    runPage = 1;
    renderRuns();
  });

  $('btn-ping-all')?.addEventListener('click', async () => {
    try {
      const res = await api('POST', '/bridge/tasks', {
        action: 'page.ping',
        payload: {},
        timeoutMs: 8000,
        waitSeconds: 8,
      });
      if (res.ok) showToast(`Ping 成功：耗时 ${res.meta?.elapsedMs ?? 0}ms`);
      else showToast(`Ping 失败：${formatFriendlyError(res.errorCode, res.error, res.data)}`, true);
      await store.refreshAll();
    } catch (err) {
      showToast(`Ping 失败：${err.message}`, true);
    }
  });

  $('btn-clear-runs')?.addEventListener('click', async () => {
    const ok = await showConfirm({
      title: '清空执行记录',
      message: '确认清空所有历史执行记录吗？清空后无法恢复。',
      confirmText: '确认清空',
      danger: true,
    });
    if (!ok) return;
    await api('DELETE', '/bridge/runs');
    await store.refreshAll();
    showToast('已清空执行记录');
  });
}
