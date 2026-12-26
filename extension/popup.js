const $ = (id) => document.getElementById(id);
const i18n = globalThis.BrowserBridgeI18n;
const t = (k, p) => (i18n ? i18n.t(k, p) : k);

let currentConfig = null;
let currentRecording = null;
let currentStatus = null;

function showBanner(text, isError = false) {
  const el = $('banner');
  el.hidden = false;
  el.textContent = text;
  el.className = isError ? 'banner error' : 'banner';
}

function renderStatus(status) {
  currentStatus = status;
  const dot = $('status-dot');
  const txt = $('status-text');
  dot.className = `dot ${status.state || 'disconnected'}`;
  const via = status.transport === 'ws' ? 'WebSocket' : 'HTTP';
  const labels = {
    connected: t('popup.status.connected', { transport: via }),
    connecting: t('popup.status.connecting'),
    paused: t('popup.status.paused'),
    disconnected: t('popup.status.disconnected'),
    error: t('popup.status.error'),
  };
  let line = labels[status.state] || t('popup.status.disconnected');
  if (status.lastError && status.state !== 'connected') {
    line += ` · ${status.lastError}`;
  }
  txt.textContent = line;
  $('task-count').textContent = t('popup.completed', { count: status.tasksCompleted || 0 });
}

function renderDomains(domains) {
  const box = $('domain-list');
  box.innerHTML = '';
  if (!domains.length) {
    box.innerHTML = '<span class="empty">暂无白名单域名</span>';
    return;
  }
  for (const d of domains) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = d;
    const del = document.createElement('button');
    del.textContent = '×';
    del.title = '移除';
    del.addEventListener('click', async () => {
      const next = domains.filter(x => x !== d);
      await savePartial({ allowedDomains: next });
    });
    tag.appendChild(del);
    box.appendChild(tag);
  }
}

function renderRules(rules) {
  $('rule-count').textContent = String(rules.length);
  const box = $('rule-list');
  box.innerHTML = '';
  if (!rules.length) {
    box.innerHTML = '<div class="empty">暂无保存的捕获或录制规则</div>';
    return;
  }
  for (const rule of rules) {
    const item = document.createElement('div');
    item.className = 'rule-item';

    const name = document.createElement('span');
    name.className = 'rule-name';
    name.title = rule.url || '';
    const kindText = i18n ? i18n.kindLabel(rule.kind) : rule.kind;
    const tag = document.createElement('span');
    tag.className = rule.kind === 'replay' ? 'rule-kind-tag replay' : 'rule-kind-tag';
    tag.textContent = kindText;
    const labelSpan = document.createElement('span');
    labelSpan.textContent = rule.name;
    labelSpan.style.overflow = 'hidden';
    labelSpan.style.textOverflow = 'ellipsis';
    name.appendChild(tag);
    name.appendChild(labelSpan);

    const actions = document.createElement('div');
    actions.className = 'rule-actions';

    const runBtn = document.createElement('button');
    runBtn.className = 'btn primary';
    runBtn.textContent = t('popup.btn.run');
    runBtn.addEventListener('click', async () => {
      runBtn.disabled = true;
      runBtn.textContent = '执行中';
      showBanner(`正在后台无感执行「${rule.name}」…`);
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'bridge:runLocalRule', rule });
        const result = resp && resp.result;
        const box = $('run-result-box');
        const pre = $('run-result-pre');
        const title = $('run-result-title');
        box.hidden = false;
        if (result && result.ok) {
          const ms = result.meta?.elapsedMs ?? 0;
          title.textContent = `执行成功 · ${rule.name} (${ms}ms)`;
          pre.textContent = JSON.stringify(result.data, null, 2);
          showBanner(`规则「${rule.name}」执行成功（耗时 ${ms}ms）`);
        } else {
          title.textContent = `执行失败 · ${rule.name}`;
          pre.textContent = JSON.stringify(result || resp, null, 2);
          showBanner(`执行失败：${result?.error || resp?.error || '未知错误'}`, true);
        }
      } finally {
        runBtn.disabled = false;
        runBtn.textContent = '执行';
      }
    });

    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(JSON.stringify(rule.payload, null, 2));
      showBanner(`已复制规则「${rule.name}」的 JSON`);
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'btn';
    delBtn.textContent = '删';
    delBtn.addEventListener('click', async () => {
      delBtn.disabled = true;
      const resp = await chrome.runtime.sendMessage({ type: 'bridge:deleteRule', id: rule.id });
      if (resp && resp.ok) {
        currentConfig.savedRules = resp.savedRules;
        renderRules(resp.savedRules);
        $('run-result-box').hidden = true;
        showBanner(resp.syncedDelete ? `已删除规则「${rule.name}」` : `已从本地移除「${rule.name}」（服务未在线）`);
      } else {
        delBtn.disabled = false;
        showBanner('删除失败', true);
      }
    });

    actions.appendChild(runBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(delBtn);
    item.appendChild(name);
    item.appendChild(actions);
    box.appendChild(item);
  }
}

function renderRecorderButton(rec) {
  const btn = $('btn-recorder');
  if (rec && rec.active) {
    btn.textContent = t('popup.recorder.stop');
    btn.className = 'btn danger';
  } else {
    btn.textContent = t('popup.recorder.start');
    btn.className = 'btn';
  }
}

let currentSiteInfoCache = null;
let currentPairingState = null;

function formatFriendlyPopupError(rawError = '') {
  const msg = String(rawError || '');
  if (/Failed to fetch|NetworkError|ERR_CONNECTION_REFUSED/i.test(msg)) {
    return '无法连接本地服务，请确认已双击运行 start_server.bat 启动本地服务';
  }
  if (/Token 无效|UNAUTHORIZED|401/i.test(msg)) {
    return '连接凭据未配置或已失效，请点击上方「一键连接本地工作台」重新配对';
  }
  if (/DOMAIN_BLOCKED|白名单/i.test(msg)) {
    return '当前网站尚未授权，请点击下方「允许在此网站运行」后再试';
  }
  if (/CAPABILITY_DISABLED/i.test(msg)) {
    return '该操作需要高风险权限，请在下方开启 Cookie 读写或下载监控开关';
  }
  return msg || '操作失败';
}

function renderSecuritySummary(cfg) {
  const badge = $('token-source-badge');
  const sourceLabels = {
    unset: { text: '未配置', bg: '#fef2f2', color: '#991b1b' },
    paired: { text: '已安全配对', bg: '#ecfdf5', color: '#166534' },
    manual: { text: '手动配置', bg: '#ecfdf5', color: '#166534' },
    migrated: { text: '已迁移旧配置', bg: '#eff6ff', color: '#1e40af' },
    migrated_legacy_default: { text: '旧默认凭据(建议更换)', bg: '#fffbeb', color: '#92400e' },
  };
  const info = sourceLabels[cfg?.tokenSource || (cfg?.token ? 'manual' : 'unset')] || sourceLabels.unset;
  if (badge) {
    badge.textContent = info.text;
    badge.style.background = info.bg;
    badge.style.color = info.color;
  }
  const chip = $('pair-status-chip');
  const pairBtn = $('btn-pair');
  if (chip) {
    const connected = currentStatus?.state === 'connected';
    chip.textContent = connected ? '已连接' : (cfg?.token ? info.text : '未配对');
    chip.style.background = connected ? '#ecfdf5' : info.bg;
    chip.style.color = connected ? '#166534' : info.color;
  }
  if (pairBtn && (!currentPairingState || currentPairingState.status !== 'pending')) {
    const connected = currentStatus?.state === 'connected';
    pairBtn.textContent = connected ? '重新配对本地工作台' : '一键连接本地工作台';
    pairBtn.className = connected ? 'btn' : 'btn primary';
  }
  const caps = cfg?.capabilitiesConfig || {};
  if ($('cap-cookies-toggle')) $('cap-cookies-toggle').checked = Boolean(caps.cookies);
  if ($('cap-downloads-toggle')) $('cap-downloads-toggle').checked = Boolean(caps.downloads);
  const sum = $('security-summary');
  if (sum) {
    const siteInfo = cfg?.enableDomainWhitelist
      ? `授权站点 ${(cfg.allowedDomains || []).length} 个`
      : '未启用白名单（所有站点）';
    const enabledCaps = ['页面提取', '页面交互'];
    if (caps.cookies) enabledCaps.push('Cookie');
    if (caps.downloads) enabledCaps.push('下载');
    sum.textContent = `${siteInfo} · 已启用能力：${enabledCaps.join(' / ')}`;
  }
}

async function loadCurrentSite() {
  const statusEl = $('current-site-status');
  const subLabel = $('subdomains-label');
  const subText = $('subdomains-text');
  const subCheck = $('include-subdomains');
  const allowBtn = $('btn-allow-site');
  if (!statusEl) return;
  try {
    const info = await chrome.runtime.sendMessage({ type: 'bridge:getCurrentSiteInfo' });
    currentSiteInfoCache = info;
    if (!info || !info.supported) {
      statusEl.textContent = info?.reason || '当前页面不支持自动化（仅支持普通 HTTP/HTTPS 网页）';
      if (subLabel) subLabel.hidden = true;
      if (allowBtn) allowBtn.hidden = true;
      return;
    }
    if (info.allowed) {
      statusEl.textContent = `当前网站：${info.host}（已允许运行）`;
      if (subLabel) subLabel.hidden = true;
      if (allowBtn) allowBtn.hidden = true;
    } else {
      statusEl.textContent = `当前网站：${info.host}（尚未授权）`;
      if (info.subdomainPattern && subLabel && subText && subCheck) {
        subCheck.checked = false;
        subText.textContent = `同时允许子域名（${info.subdomainPattern}）`;
        subLabel.hidden = false;
      } else if (subLabel) {
        subLabel.hidden = true;
      }
      if (allowBtn) allowBtn.hidden = false;
    }
  } catch {
    statusEl.textContent = '无法读取当前标签页信息';
  }
}

function renderPairingState(ps) {
  currentPairingState = ps || { status: 'idle' };
  const infoBox = $('pairing-info');
  const codeEl = $('pair-code');
  const pairBtn = $('btn-pair');
  if (!infoBox || !codeEl || !pairBtn) return;
  if (currentPairingState.status === 'pending' && currentPairingState.pairCode) {
    infoBox.hidden = false;
    codeEl.textContent = currentPairingState.pairCode;
    pairBtn.hidden = true;
  } else {
    infoBox.hidden = true;
    pairBtn.hidden = false;
    if (currentPairingState.status === 'error' && currentPairingState.error) {
      showBanner(formatFriendlyPopupError(currentPairingState.error), true);
    }
  }
}

function renderWhitelistSection(enabled, domains) {
  $('whitelist-toggle').checked = Boolean(enabled);
  $('whitelist-body').hidden = !enabled;
  $('whitelist-hint').textContent = enabled ? t('popup.whitelist.on') : t('popup.whitelist.off');
  renderDomains(domains || []);
}

async function loadState() {
  const resp = await chrome.runtime.sendMessage({ type: 'bridge:getState' });
  if (!resp || !resp.ok) return;
  currentConfig = resp.config;
  currentRecording = resp.recordingState;

  if (i18n) {
    i18n.setLocale(currentConfig.locale || 'auto');
    i18n.applyDom(document);
  }

  $('enabled-toggle').checked = Boolean(currentConfig.enabled);
  $('server-url').value = currentConfig.serverUrl || '';
  $('token').value = currentConfig.token || '';
  $('instance-name').value = currentConfig.instanceName || '';
  $('silent-mode').value = currentConfig.silentMode || 'background_tab';
  if ($('locale-select')) $('locale-select').value = currentConfig.locale || 'auto';
  if ($('max-concurrency')) $('max-concurrency').value = String(currentConfig.maxConcurrency || 1);
  $('client-id').textContent = `ID: ${resp.clientId}`;

  renderStatus(resp.status);
  renderWhitelistSection(currentConfig.enableDomainWhitelist, currentConfig.allowedDomains || []);
  renderSecuritySummary(currentConfig);
  renderRules(currentConfig.savedRules || []);
  renderRecorderButton(currentRecording);
  await loadCurrentSite();
  try {
    const pResp = await chrome.runtime.sendMessage({ type: 'bridge:getPairingState' });
    if (pResp && pResp.ok) renderPairingState(pResp.pairingState);
  } catch { /* ignore */ }
  if (!currentConfig.token && currentPairingState?.status !== 'pending') {
    showBanner('首次使用请点击上方「一键连接本地工作台」完成安全配对', false);
  }
}

$('btn-allow-site')?.addEventListener('click', async () => {
  const btn = $('btn-allow-site');
  btn.disabled = true;
  try {
    const r = await chrome.runtime.sendMessage({
      type: 'bridge:allowCurrentSite',
      includeSubdomains: Boolean($('include-subdomains')?.checked),
      expectedHost: currentSiteInfoCache?.host || '',
    });
    if (r?.ok) {
      currentConfig.allowedDomains = r.allowedDomains || [];
      renderWhitelistSection(currentConfig.enableDomainWhitelist, currentConfig.allowedDomains);
      renderSecuritySummary(currentConfig);
      await loadCurrentSite();
      showBanner(`已允许在 ${r.host} 运行自动化流程`);
    } else {
      showBanner(r?.error || '授权当前网站失败', true);
    }
  } finally {
    btn.disabled = false;
  }
});

function updateApplyNameBtn() {
  const btn = $('btn-apply-name');
  const inp = $('instance-name');
  if (!btn || !inp) return;
  const val = inp.value.trim();
  const changed = Boolean(currentConfig && val && val !== (currentConfig.instanceName || ''));
  btn.hidden = !(currentStatus?.state === 'connected' && changed);
}

$('instance-name')?.addEventListener('input', updateApplyNameBtn);

$('btn-apply-name')?.addEventListener('click', async () => {
  const inp = $('instance-name');
  const nextName = (inp?.value || '').trim() || 'Daily Browser';
  if (inp) inp.value = nextName;
  await savePartial({ instanceName: nextName });
  updateApplyNameBtn();
  showBanner(`浏览器名称已更新为「${nextName}」`);
});

$('btn-pair')?.addEventListener('click', async () => {
  const btn = $('btn-pair');
  btn.disabled = true;
  try {
    const instanceName = ($('instance-name')?.value || '').trim() || 'Daily Browser';
    const r = await chrome.runtime.sendMessage({ type: 'bridge:startPairing', instanceName });
    if (r?.ok) {
      renderPairingState(r.pairingState);
      showBanner(`配对已发起（验证码 ${r.pairingState.pairCode}），请在打开的工作台页面点击「允许连接」`);
    } else {
      showBanner(formatFriendlyPopupError(r?.error || '发起配对失败'), true);
    }
  } finally {
    btn.disabled = false;
  }
});

$('btn-cancel-pair')?.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'bridge:cancelPairing' });
  renderPairingState({ status: 'idle' });
  showBanner('已取消配对');
});

async function savePartial(patch) {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'bridge:saveConfig', patch });
    if (resp && resp.ok) {
      currentConfig = resp.config;
      renderWhitelistSection(currentConfig.enableDomainWhitelist, currentConfig.allowedDomains || []);
      renderSecuritySummary(currentConfig);
      if (resp.status) renderStatus(resp.status);
    }
    return resp;
  } catch (err) {
    showBanner(`保存失败：${err?.message || err}`, true);
    return { ok: false };
  }
}

$('enabled-toggle').addEventListener('change', async (e) => {
  await savePartial({ enabled: e.target.checked });
  showBanner(e.target.checked ? '已启用桥接连接' : '已暂停桥接连接');
});

$('whitelist-toggle').addEventListener('change', async (e) => {
  await savePartial({ enableDomainWhitelist: e.target.checked });
  showBanner(e.target.checked ? '已开启域名白名单限制' : '已关闭域名白名单限制（允许全部网页）');
});

$('cap-cookies-toggle')?.addEventListener('change', async (e) => {
  await savePartial({ capabilitiesConfig: { cookies: e.target.checked } });
  showBanner(e.target.checked ? '已允许 Cookie 读写能力' : '已关闭 Cookie 读写能力');
});

$('cap-downloads-toggle')?.addEventListener('change', async (e) => {
  await savePartial({ capabilitiesConfig: { downloads: e.target.checked } });
  showBanner(e.target.checked ? '已允许下载监控能力' : '已关闭下载监控能力');
});

$('locale-select').addEventListener('change', async (e) => {
  const loc = e.target.value || 'auto';
  if (i18n) {
    i18n.setLocale(loc);
    i18n.applyDom(document);
  }
  await savePartial({ locale: loc });
  if (currentStatus) renderStatus(currentStatus);
  if (currentConfig) {
    renderWhitelistSection(currentConfig.enableDomainWhitelist, currentConfig.allowedDomains || []);
    renderRules(currentConfig.savedRules || []);
  }
  renderRecorderButton(currentRecording);
});

$('btn-save').addEventListener('click', async () => {
  const btn = $('btn-save');
  btn.disabled = true;
  showBanner(t('popup.saving'));
  try {
    const resp = await savePartial({
      serverUrl: $('server-url').value.trim(),
      token: $('token').value.trim(),
      instanceName: $('instance-name').value.trim() || 'Daily Browser',
      silentMode: $('silent-mode').value,
      locale: $('locale-select') ? $('locale-select').value : 'auto',
      maxConcurrency: Math.max(1, Math.min(5, Number($('max-concurrency')?.value) || 1)),
    });
    const st = resp && resp.status;
    if (st && st.state === 'connected') {
      const via = st.transport === 'ws' ? 'WebSocket' : 'HTTP';
      showBanner(t('popup.saved.connected', { transport: via }));
    } else if (st && st.state === 'paused') {
      showBanner(t('popup.saved.paused'));
    } else {
      showBanner(t('popup.saved.notReady', { reason: st?.lastError || st?.state || '' }), true);
    }
  } finally {
    btn.disabled = false;
  }
});

$('btn-test').addEventListener('click', async () => {
  const resp = await chrome.runtime.sendMessage({
    type: 'bridge:testConnection',
    serverUrl: $('server-url').value.trim(),
    token: $('token').value.trim(),
  });
  if (resp && resp.ok) {
    showBanner(`连接成功（协议 v${resp.health.protocolVersion}，在线插件 ${resp.health.onlineClients} 个）`);
  } else {
    showBanner(formatFriendlyPopupError(resp?.error || '连接失败'), true);
  }
});

$('btn-add-domain').addEventListener('click', async () => {
  const raw = $('domain-input').value.trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
  if (!raw) return;
  const list = Array.from(new Set([...(currentConfig.allowedDomains || []), raw]));
  $('domain-input').value = '';
  await savePartial({ allowedDomains: list });
  showBanner(`已将 ${raw} 加入允许白名单`);
});

$('btn-console').addEventListener('click', async () => {
  const base = ($('server-url').value.trim() || 'http://127.0.0.1:18765').replace(/\/+$/, '');
  try {
    const u = new URL(base);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname.toLowerCase()) || u.protocol !== 'http:') {
      showBanner('出于安全约束，仅允许打开本机 127.0.0.1 / localhost 工作台', true);
      return;
    }
  } catch {
    showBanner('服务地址格式无效', true);
    return;
  }
  await chrome.tabs.create({ url: `${base}/` });
  window.close();
});

$('btn-picker').addEventListener('click', async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'bridge:startPicker' });
    if (resp && resp.ok) {
      window.close();
    } else {
      showBanner(resp?.error || '无法启动捕获器', true);
    }
  } catch (err) {
    showBanner(`无法启动捕获器：${err?.message || err}`, true);
  }
});

$('btn-recorder').addEventListener('click', async () => {
  if (currentRecording && currentRecording.active) {
    const resp = await chrome.runtime.sendMessage({ type: 'bridge:stopRecorder' });
    if (resp && resp.ok) {
      currentRecording = resp.recordingState;
      renderRecorderButton(currentRecording);
      showBanner('已停止录制');
    }
    return;
  }
  const resp = await chrome.runtime.sendMessage({ type: 'bridge:startRecorder' });
  if (resp && resp.ok) {
    window.close();
  } else {
    showBanner(resp?.error || '无法启动录制', true);
  }
});

$('btn-copy-result').addEventListener('click', async () => {
  const text = $('run-result-pre').textContent || '';
  if (!text) return;
  await navigator.clipboard.writeText(text);
  showBanner('已复制执行结果 JSON');
});

void loadState();
// 弹窗打开期间轻量同步连接状态灯与完成计数，不覆盖用户正在编辑的表单
setInterval(async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'bridge:getStatus' });
    if (resp && resp.ok && resp.status) {
      renderStatus(resp.status);
      if (currentConfig) renderSecuritySummary(currentConfig);
      if (resp.recordingState) {
        currentRecording = resp.recordingState;
        renderRecorderButton(currentRecording);
      }
    }
    if (currentPairingState?.status === 'pending') {
      const pResp = await chrome.runtime.sendMessage({ type: 'bridge:getPairingState' });
      if (pResp && pResp.ok && pResp.pairingState) {
        const prev = currentPairingState.status;
        renderPairingState(pResp.pairingState);
        if (prev === 'pending' && pResp.pairingState.status === 'approved') {
          showBanner('配对成功，已自动连接本地工作台！');
          await loadState();
        }
      }
    }
  } catch { /* ignore */ }
}, 2000);
