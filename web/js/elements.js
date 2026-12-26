import {
  $, api, escapeHtml, isSafeImageDataUrl, showConfirm, showToast, store,
  triggerRemoteClearHighlight, triggerRemoteEditElement, triggerRemoteHighlightElement,
  triggerRemotePickElement,
} from './state.js';

const DEFAULT_GROUP_ID = 'eg_default';

let elFilterType = 'all'; // 'all' | 'single' | 'multiple'
let activeGroupId = '__ALL__';
let editingElement = null;
let groupDialogMode = 'create'; // 'create' | 'rename'
let groupDialogTargetId = '';

// 当前校验会话状态（支持异步轮询、取消校验、关闭自动清除高亮）
let verifySession = {
  seq: 0,
  taskId: '',
  clientId: '',
  tabId: 0,
  highlighted: false,
  running: false,
};

function getAllGroups() {
  const list = Array.isArray(store.elementGroups) ? store.elementGroups : [];
  if (list.length) return list;
  return [{ id: DEFAULT_GROUP_ID, name: '默认分组', isSystem: true, count: (store.elements || []).length }];
}

export function getElementGroupId(el) {
  const raw = String(el?.groupId || '').trim();
  const groups = getAllGroups();
  if (raw && groups.some(g => g.id === raw)) return raw;
  return DEFAULT_GROUP_ID;
}

export function getElementGroupKey(el) {
  const gid = getElementGroupId(el);
  const found = getAllGroups().find(g => g.id === gid);
  return found ? found.name : '默认分组';
}

function getCaptureTargetGroup() {
  const groups = getAllGroups();
  if (activeGroupId && activeGroupId !== '__ALL__') {
    const found = groups.find(g => g.id === activeGroupId);
    if (found) return found;
  }
  return groups.find(g => g.id === DEFAULT_GROUP_ID) || groups[0];
}

function extractDomainFromUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    return new URL(s).hostname || '';
  } catch {
    return '';
  }
}

export function buildGroupedElementOptions(selectedId = '') {
  const groups = getAllGroups();
  const byGroup = new Map();
  for (const g of groups) byGroup.set(g.id, { name: g.name, items: [] });
  for (const el of store.elements || []) {
    const gid = getElementGroupId(el);
    if (!byGroup.has(gid)) byGroup.set(gid, { name: '默认分组', items: [] });
    byGroup.get(gid).items.push(el);
  }
  const html = [];
  for (const { name, items } of byGroup.values()) {
    if (!items.length) continue;
    const opts = items.map(e =>
      `<option value="${escapeHtml(e.id)}" ${selectedId === e.id ? 'selected' : ''}>${escapeHtml(e.name)}</option>`
    ).join('');
    html.push(`<optgroup label="${escapeHtml(name)} (${items.length})">${opts}</optgroup>`);
  }
  return html.join('');
}

export function findElementUsageDetails(elementId) {
  if (!elementId) return [];
  const rules = store.rules || [];
  const ruleMap = new Map(rules.map(r => [r.id, r]));

  const hasRefInSteps = (arr, visitedFlows) => {
    if (!Array.isArray(arr)) return false;
    return arr.some(x => {
      if (!x || typeof x !== 'object') return false;
      if (x.elementId === elementId) return true;
      if (x.condition && typeof x.condition === 'object' && x.condition.elementId === elementId) return true;
      if (x.type === 'call_flow' && x.flowId && !visitedFlows.has(x.flowId)) {
        const sub = ruleMap.get(x.flowId);
        if (sub && hasRefInSteps(sub.payload?.steps, new Set([...visitedFlows, x.flowId]))) {
          return true;
        }
      }
      return hasRefInSteps(x.steps, visitedFlows)
        || hasRefInSteps(x.thenSteps, visitedFlows)
        || hasRefInSteps(x.elseSteps, visitedFlows)
        || hasRefInSteps(x.trySteps, visitedFlows)
        || hasRefInSteps(x.catchSteps, visitedFlows)
        || hasRefInSteps(x.finallySteps, visitedFlows);
    });
  };

  const used = [];
  for (const r of rules) {
    if (hasRefInSteps(r.payload?.steps, new Set([r.id]))) {
      used.push({ id: r.id, name: r.name || r.id, rule: r });
    }
  }
  return used;
}

export function findElementUsage(elementId) {
  return findElementUsageDetails(elementId).map(x => x.name);
}

function requireSelectedOnlineClientId() {
  const cid = ($('el-target-client')?.value || '').trim();
  const onlineList = store.clients || [];
  if (!onlineList.length) {
    showToast('当前没有在线浏览器，请先打开浏览器并确认插件已连接', true);
    return null;
  }
  if (cid && onlineList.some(c => c.clientId === cid)) {
    return cid;
  }
  showToast('请先在右上角选择一台在线浏览器', true);
  return null;
}

function getClientDisplayName(clientId) {
  const c = (store.clients || []).find(x => x.clientId === clientId);
  return c ? c.name : (clientId || '浏览器');
}

function renderGroupBar(allElements) {
  const chipsBox = $('el-group-chips');
  const actionsBox = $('el-group-actions');
  const groups = getAllGroups();
  if (activeGroupId !== '__ALL__' && !groups.some(g => g.id === activeGroupId)) {
    activeGroupId = '__ALL__';
  }

  const counts = new Map();
  for (const el of allElements) {
    const gid = getElementGroupId(el);
    counts.set(gid, (counts.get(gid) || 0) + 1);
  }

  // 动态更新主捕获按钮文案
  const pickBtn = $('btn-pick-new-element');
  if (pickBtn) {
    const target = getCaptureTargetGroup();
    pickBtn.textContent = activeGroupId === '__ALL__'
      ? '+ 捕获新元素'
      : `+ 捕获到「${target.name}」`;
  }

  if (chipsBox) {
    chipsBox.innerHTML = [
      `<button type="button" class="el-group-chip ${activeGroupId === '__ALL__' ? 'active' : ''}" data-pick-group="__ALL__">全部 (${allElements.length})</button>`,
      ...groups.map(g => {
        const cnt = counts.get(g.id) ?? g.count ?? 0;
        return `<button type="button" class="el-group-chip ${activeGroupId === g.id ? 'active' : ''}" data-pick-group="${escapeHtml(g.id)}">${escapeHtml(g.name)} (${cnt})</button>`;
      }),
      '<button type="button" class="el-group-chip is-add" id="btn-new-el-group">+ 新建分组</button>',
    ].join('');

    chipsBox.querySelectorAll('[data-pick-group]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeGroupId = btn.dataset.pickGroup || '__ALL__';
        renderElementList();
      });
    });
    $('btn-new-el-group')?.addEventListener('click', () => openGroupDialog('create'));
  }

  if (actionsBox) {
    const curGroup = groups.find(g => g.id === activeGroupId);
    const isCustomActive = Boolean(curGroup && !curGroup.isSystem && curGroup.id !== DEFAULT_GROUP_ID);
    const defaultCount = counts.get(DEFAULT_GROUP_ID) || 0;
    const parts = [];
    if (isCustomActive) {
      parts.push(`<button type="button" class="btn sm" id="btn-rename-el-group">重命名分组</button>`);
      parts.push(`<button type="button" class="btn sm danger" id="btn-delete-el-group">删除分组</button>`);
    }
    if (defaultCount > 0) {
      parts.push(`<button type="button" class="btn sm" id="btn-auto-group-by-page" title="将「默认分组」中的元素按当时捕获的网页自动建组归类">按网页一键分组</button>`);
    }
    actionsBox.innerHTML = parts.join('');
    $('btn-rename-el-group')?.addEventListener('click', () => {
      if (curGroup) openGroupDialog('rename', curGroup);
    });
    $('btn-delete-el-group')?.addEventListener('click', () => {
      if (curGroup) void handleDeleteGroup(curGroup, counts.get(curGroup.id) || 0);
    });
    $('btn-auto-group-by-page')?.addEventListener('click', (e) => void handleAutoGroupByPage(e.currentTarget));
  }
}

function openGroupDialog(mode, group = null) {
  const dlg = $('el-group-dialog');
  if (!dlg) return;
  groupDialogMode = mode;
  groupDialogTargetId = group ? group.id : '';
  $('el-group-dlg-title').textContent = mode === 'rename' ? '重命名元素分组' : '新建元素分组';
  $('el-group-dlg-sub').textContent = mode === 'rename'
    ? '重命名不会影响已有流程对元素的引用。'
    : '创建业务分组后，在该分组下捕获的新元素会自动归入此分组。';
  const inp = $('el-group-name-input');
  inp.value = group ? group.name : '';
  dlg.showModal();
  requestAnimationFrame(() => { inp.focus(); inp.select(); });
}

async function handleDeleteGroup(group, itemCount) {
  const ok = await showConfirm({
    title: '删除元素分组',
    message: `确认删除分组「${group.name}」吗？${itemCount > 0 ? `\n该分组下的 ${itemCount} 个元素将自动安全移回「默认分组」，不会影响任何流程。` : ''}`,
    confirmText: '确认删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/bridge/element-groups/${encodeURIComponent(group.id)}`);
    if (activeGroupId === group.id) activeGroupId = DEFAULT_GROUP_ID;
    await store.refreshAll({ forceSyncCurrent: true });
    showToast(`已删除分组「${group.name}」${itemCount > 0 ? '，原元素已移回默认分组' : ''}`);
  } catch (err) {
    showToast(`删除分组失败：${err.message}`, true);
  }
}

async function handleAutoGroupByPage(btn) {
  const ok = await showConfirm({
    title: '按网页一键分组',
    message: '将「默认分组」中的元素按照当时捕获的网页名称/域名自动创建或归入同名分组。确定执行吗？',
    confirmText: '开始一键分组',
    danger: false,
  });
  if (!ok) return;
  const oldText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '整理中…'; }
  try {
    const res = await api('POST', '/bridge/element-groups/auto-by-page', { onlyDefault: true });
    await store.refreshAll({ forceSyncCurrent: true });
    showToast(`一键分组完成：新建 ${res.createdGroups || 0} 个分组，归类 ${res.movedCount || 0} 个元素`);
  } catch (err) {
    showToast(`一键分组失败：${err.message}`, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = oldText; }
  }
}

export function renderElementList() {
  const box = $('element-list');
  const countEl = $('el-total-count');
  const all = store.elements || [];
  if (countEl) countEl.textContent = String(all.length);
  renderGroupBar(all);
  if (!box) return;

  const kw = ($('el-search-input')?.value || '').trim().toLowerCase();
  const filtered = all.filter(e => {
    if (activeGroupId !== '__ALL__' && getElementGroupId(e) !== activeGroupId) return false;
    if (elFilterType === 'single' && e.multiple) return false;
    if (elFilterType === 'multiple' && !e.multiple) return false;
    if (!kw) return true;
    return (e.name || '').toLowerCase().includes(kw)
      || (e.pageTitle || '').toLowerCase().includes(kw)
      || (e.domain || '').toLowerCase().includes(kw)
      || (e.sampleText || '').toLowerCase().includes(kw)
      || getElementGroupKey(e).toLowerCase().includes(kw);
  });

  if (!filtered.length) {
    const target = getCaptureTargetGroup();
    const emptyTitle = all.length ? '当前分组或筛选下暂无元素' : '元素库还是空的';
    const emptyDesc = all.length
      ? `可以点击右上角「+ 捕获到「${target.name}」」，或切换其他分组查看`
      : '点击右上角「+ 捕获新元素」，在目标网页上点选按钮、输入框或列表区域即可保存复用。';
    box.innerHTML = `
      <div class="clients-empty-card">
        <strong>${escapeHtml(emptyTitle)}</strong>
        <div>${escapeHtml(emptyDesc)}</div>
      </div>
    `;
    return;
  }

  const showGroupBadge = activeGroupId === '__ALL__';
  const cardsHtml = filtered.map(el => {
    const usage = findElementUsage(el.id);
    const sample = (el.sampleText || '').trim();
    const pageMeta = el.pageTitle || el.domain || '网页元素';
    const sub = sample ? `${sample} · ${pageMeta}` : pageMeta;
    const gName = getElementGroupKey(el);
    const thumbHtml = isSafeImageDataUrl(el.thumbnail)
      ? `<img src="${escapeHtml(el.thumbnail)}" alt="${escapeHtml(el.name)}" />`
      : `<div class="el-asset-stage-empty">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="12" cy="12" r="2.5"/></svg>
          <span>暂无预览图</span>
        </div>`;
    return `
      <div class="el-asset-card" data-el-id="${escapeHtml(el.id)}">
        <div class="el-asset-stage" data-act="edit" title="点击编辑元素">
          ${thumbHtml}
          <span class="el-asset-type ${el.multiple ? 'is-multi' : ''}">${el.multiple ? '相似元素' : '普通元素'}</span>
        </div>
        <div class="el-asset-body" data-act="edit">
          <div class="el-asset-name-row">
            <div class="el-asset-name" title="${escapeHtml(el.name)}">${escapeHtml(el.name)}</div>
            ${showGroupBadge ? `<span class="el-asset-group-tag" title="所属分组：${escapeHtml(gName)}">${escapeHtml(gName)}</span>` : ''}
          </div>
          <div class="el-asset-sample" title="${escapeHtml(sub)}">${escapeHtml(sub)}</div>
          <div class="el-asset-usage ${usage.length ? 'is-used' : ''}">${usage.length ? `被 ${usage.length} 条流程引用` : '暂未被流程使用'}</div>
        </div>
        <div class="el-asset-foot">
          <div class="el-asset-foot-left">
            <button type="button" class="btn sm" data-act="verify">校验</button>
            <button type="button" class="btn sm" data-act="repick">重新捕获</button>
          </div>
          <div class="el-asset-foot-right">
            <button type="button" class="btn sm" data-act="edit">编辑</button>
            <button type="button" class="btn ghost sm el-asset-del" data-act="delete" title="删除元素">×</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  box.innerHTML = `<div class="el-cards-grid">${cardsHtml}</div>`;

  box.querySelectorAll('.el-asset-card').forEach(card => {
    const id = card.dataset.elId;
    const el = all.find(x => x.id === id);
    if (!el) return;
    card.querySelectorAll('[data-act="edit"]').forEach(t => {
      t.addEventListener('click', () => openElementEditDialog(el, { autoVerify: false }));
    });
    card.querySelector('[data-act="verify"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openElementEditDialog(el, { autoVerify: true });
    });
    card.querySelector('[data-act="repick"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void repickElementItem(el, e.currentTarget);
    });
    card.querySelector('[data-act="delete"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void deleteElementById(el.id, el.name);
    });
  });
}

// ============================================================
// 校验会话状态条 + 异步可取消轮询 + 清除高亮
// ============================================================

function setVerifyBanner(kind, title, sub, {
  showVerify = false,
  verifyLabel = '重新校验',
  showOpenVerify = false,
  showCancel = false,
  showClear = false,
} = {}) {
  const banner = $('el-verify-banner');
  if (!banner) return;
  banner.className = `el-verify-banner is-${kind}`;
  $('el-verify-title').textContent = title;
  $('el-verify-sub').textContent = sub;
  const bVer = $('btn-dlg-verify');
  const bOpen = $('btn-dlg-open-verify');
  const bCancel = $('btn-dlg-cancel-verify');
  const bClear = $('btn-dlg-clear-hl');
  if (bVer) { bVer.hidden = !showVerify; bVer.textContent = verifyLabel; }
  if (bOpen) bOpen.hidden = !showOpenVerify;
  if (bCancel) bCancel.hidden = !showCancel;
  if (bClear) bClear.hidden = !showClear;
}

async function clearActiveVerifyHighlight({ silent = false } = {}) {
  const prevClient = verifySession.clientId;
  const prevTab = verifySession.tabId;
  const wasHighlighted = verifySession.highlighted;
  const runningTask = verifySession.running ? verifySession.taskId : '';

  verifySession.seq += 1;
  verifySession.running = false;
  verifySession.taskId = '';
  verifySession.highlighted = false;

  if (runningTask) {
    await api('POST', `/bridge/tasks/${encodeURIComponent(runningTask)}/cancel`, {}).catch(() => {});
  }
  if (wasHighlighted && prevClient) {
    await triggerRemoteClearHighlight({ clientId: prevClient, tabId: prevTab });
    if (!silent) showToast('已清除网页上的高亮框');
  }
}

async function runDialogVerify({ openIfMissing = false } = {}) {
  if (!editingElement) return;
  const clientId = requireSelectedOnlineClientId();
  if (!clientId) {
    setVerifyBanner('fail', '无法校验：没有可用的在线浏览器', '请先打开浏览器并确认右上角选择了在线浏览器', { showVerify: true, verifyLabel: '重试校验' });
    return;
  }

  // 同步弹窗中用户可能刚改过的定位/网址
  const primarySel = ($('el-primary-sel')?.value || '').trim();
  const oldBackups = Array.isArray(editingElement.selectors) ? editingElement.selectors.slice(1) : [];
  const sels = primarySel ? [primarySel, ...oldBackups] : oldBackups;
  const targetUrl = ($('el-url')?.value || editingElement.url || '').trim();
  const targetFrameUrl = ($('el-frame-url')?.value || '').trim();
  const isMultiple = $('el-multiple')?.value === 'true';

  if (!sels.length) {
    setVerifyBanner('fail', '当前元素缺少定位表达式', '请点击下方「重新捕获」重新点选元素', { showVerify: false });
    return;
  }

  // 取消之前正在跑的校验任务
  if (verifySession.running && verifySession.taskId) {
    await api('POST', `/bridge/tasks/${encodeURIComponent(verifySession.taskId)}/cancel`, {}).catch(() => {});
  }

  const seq = verifySession.seq + 1;
  verifySession = { seq, taskId: '', clientId, tabId: 0, highlighted: false, running: true };
  const clientName = getClientDisplayName(clientId);

  setVerifyBanner(
    'running',
    openIfMissing ? '正在打开目标网页并高亮校验…' : '正在目标网页中定位并高亮…',
    `目标浏览器：${clientName}（可随时取消）`,
    { showCancel: true }
  );

  try {
    // 异步提交任务（waitSeconds: 0），立即拿到 taskId 后短轮询，绝不卡死或误报
    const submitted = await triggerRemoteHighlightElement({
      url: targetUrl,
      selectors: sels,
      attrRules: editingElement.attrRules || null,
      frameUrl: targetFrameUrl,
      frameName: editingElement.frameName || '',
      clientId,
      persist: true,
      openIfMissing,
      waitSeconds: 0,
    });
    if (verifySession.seq !== seq) return;
    const taskId = submitted?.taskId || '';
    verifySession.taskId = taskId;

    let task = submitted;
    const pollStart = Date.now();
    const maxPollMs = openIfMissing ? 32000 : 18000;
    while (verifySession.seq === seq && taskId) {
      const st = String(task?.state || task?.status || '').toLowerCase();
      if (['succeeded', 'failed', 'cancelled', 'unknown', 'completed'].includes(st) || task?.ok === true || task?.ok === false) {
        break;
      }
      if (st === 'queued') {
        setVerifyBanner(
          'running',
          '校验排队中（该浏览器正忙）…',
          `目标浏览器：${clientName} · 等待当前任务空闲或点击取消`,
          { showCancel: true }
        );
      }
      if (Date.now() - pollStart > maxPollMs) {
        await api('POST', `/bridge/tasks/${encodeURIComponent(taskId)}/cancel`, {}).catch(() => {});
        verifySession.running = false;
        setVerifyBanner('fail', '校验超时，浏览器未及时响应', `请检查 ${clientName} 是否卡顿或弹窗阻塞`, { showVerify: true, verifyLabel: '重试校验' });
        return;
      }
      task = await api('GET', `/bridge/tasks/${encodeURIComponent(taskId)}?wait=1.5`);
    }
    if (verifySession.seq !== seq) return;
    verifySession.running = false;
    verifySession.taskId = '';

    const tabId = Number(task?.data?.tabId || task?.meta?.tabId || 0);
    if (tabId > 0) verifySession.tabId = tabId;

    if (task && task.ok && task.data) {
      verifySession.highlighted = true;
      const cnt = Number(task.data.matchedCount || 0);
      const hiddenTip = task.data.hiddenCount > 0 ? `（含 ${task.data.hiddenCount} 个隐藏）` : '';
      const pageLabel = task.meta?.title || task.meta?.finalUrl || targetUrl || '目标页面';
      const multiWarn = !isMultiple && cnt > 1;
      setVerifyBanner(
        multiWarn ? 'warn' : 'ok',
        multiWarn
          ? `命中 ${cnt} 个同类元素${hiddenTip}（建议精修收敛或切为相似元素）`
          : `校验通过 · 网页持续高亮 ${cnt} 个元素${hiddenTip}`,
        `${clientName} · ${pageLabel}（关闭弹窗将自动清除高亮）`,
        { showVerify: true, verifyLabel: '重新校验', showClear: true }
      );
    } else {
      const code = task?.errorCode || '';
      const errMsg = task?.error || '当前页面未找到匹配元素';
      if (code === 'TARGET_PAGE_NOT_OPEN') {
        setVerifyBanner(
          'warn',
          '目标网页尚未在该浏览器中打开',
          `${clientName} 未找到对应标签页，可一键打开页面并校验`,
          { showOpenVerify: Boolean(/^https?:\/\//i.test(targetUrl)), showVerify: true, verifyLabel: '重试' }
        );
      } else if (code === 'DOMAIN_BLOCKED') {
        setVerifyBanner(
          'fail',
          '目标网站尚未授权',
          errMsg,
          { showVerify: true, verifyLabel: '授权后重试' }
        );
      } else if (code === 'CANCELLED' || task?.state === 'cancelled') {
        setVerifyBanner('idle', '已取消校验', `目标浏览器：${clientName}`, { showVerify: true, verifyLabel: '立即校验' });
      } else {
        setVerifyBanner(
          'fail',
          `未命中元素${code ? ` (${code})` : ''}`,
          errMsg,
          { showVerify: true, verifyLabel: '重新校验' }
        );
      }
    }
  } catch (err) {
    if (verifySession.seq !== seq) return;
    verifySession.running = false;
    setVerifyBanner('fail', '校验请求失败', err.message || '请确认服务与浏览器插件在线', { showVerify: true, verifyLabel: '重试校验' });
  }
}

async function repickElementItem(el, btn, { fromDialog = false } = {}) {
  const clientId = requireSelectedOnlineClientId();
  if (!clientId) return;
  if (fromDialog) await clearActiveVerifyHighlight({ silent: true });
  const oldText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '捕获中…'; }
  try {
    const picked = await triggerRemotePickElement({
      url: el.url || '',
      elementName: el.name || '',
      clientId,
    });
    const updated = {
      ...JSON.parse(JSON.stringify(el)),
      groupId: getElementGroupId(el),
      selectors: picked.selectors || [],
      attrRules: picked.attrRules || null,
      multiple: Boolean(picked.multiple),
      frameUrl: picked.frameUrl !== undefined ? picked.frameUrl : (el.frameUrl || ''),
      frameName: picked.frameName !== undefined ? picked.frameName : (el.frameName || ''),
      framePath: picked.framePath !== undefined ? picked.framePath : (el.framePath || ''),
      thumbnail: picked.thumbnail || el.thumbnail || '',
      pageTitle: picked.pageTitle || el.pageTitle || '',
      url: picked.url || el.url || '',
      domain: picked.domain || el.domain || '',
      sampleText: picked.sampleText !== undefined ? (picked.sampleText || '') : (el.sampleText || ''),
    };
    const saved = (await api('POST', '/bridge/elements', updated)).element;
    await store.refreshAll({ forceSyncCurrent: true });
    showToast(`元素「${saved.name}」已重新捕获更新，所有引用流程自动生效`);
    if (fromDialog && $('el-edit-dialog')?.open) {
      fillElementEditDialog(saved);
      void runDialogVerify();
    }
  } catch (err) {
    showToast(`重捕未完成：${err.message}`, true);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = oldText; }
  }
}

async function visualEditCurrentElement(btn) {
  if (!editingElement) return;
  const clientId = requireSelectedOnlineClientId();
  if (!clientId) return;
  await clearActiveVerifyHighlight({ silent: true });
  const oldText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '等待网页保存…'; }
  try {
    const primarySel = ($('el-primary-sel')?.value || '').trim();
    const oldBackups = Array.isArray(editingElement.selectors) ? editingElement.selectors.slice(1) : [];
    const curSels = primarySel ? [primarySel, ...oldBackups] : oldBackups;
    const edited = await triggerRemoteEditElement({
      url: ($('el-url')?.value || editingElement.url || '').trim(),
      name: ($('el-name')?.value || editingElement.name || '').trim(),
      selectors: curSels,
      attrRules: editingElement.attrRules || null,
      multiple: $('el-multiple')?.value === 'true',
      mode: editingElement.mode || 'text',
      attr: editingElement.attr || '',
      frameUrl: ($('el-frame-url')?.value || editingElement.frameUrl || '').trim(),
      frameName: editingElement.frameName || '',
      clientId,
      openIfMissing: true,
    });
    const updated = {
      ...JSON.parse(JSON.stringify(editingElement)),
      name: edited.name || $('el-name')?.value.trim() || editingElement.name,
      groupId: $('el-group-select')?.value || getElementGroupId(editingElement),
      selectors: edited.selectors || curSels,
      attrRules: edited.attrRules !== undefined ? edited.attrRules : editingElement.attrRules,
      multiple: Boolean(edited.multiple),
      frameUrl: edited.frameUrl !== undefined ? edited.frameUrl : (editingElement.frameUrl || ''),
      frameName: edited.frameName !== undefined ? edited.frameName : (editingElement.frameName || ''),
      framePath: edited.framePath !== undefined ? edited.framePath : (editingElement.framePath || ''),
      thumbnail: edited.thumbnail || editingElement.thumbnail || '',
      pageTitle: edited.pageTitle || editingElement.pageTitle || '',
      url: edited.url || editingElement.url || '',
      domain: edited.domain || editingElement.domain || '',
      sampleText: edited.sampleText !== undefined ? (edited.sampleText || '') : (editingElement.sampleText || ''),
    };
    const saved = (await api('POST', '/bridge/elements', updated)).element;
    await store.refreshAll({ forceSyncCurrent: true });
    fillElementEditDialog(saved);
    showToast(`已完成网页可视化精修并保存「${saved.name}」`);
    void runDialogVerify();
  } catch (err) {
    if (err.errorCode !== 'CANCELLED') {
      showToast(`可视化编辑未完成：${err.message}`, true);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = oldText; }
  }
}

function fillElementEditDialog(el) {
  editingElement = JSON.parse(JSON.stringify(el));
  $('el-dlg-heading').textContent = '校验与编辑元素';

  const typePill = $('el-dlg-type-pill');
  if (typePill) {
    typePill.textContent = editingElement.multiple ? '相似元素组' : '普通元素';
    typePill.classList.toggle('is-multi', Boolean(editingElement.multiple));
  }

  const thumbBox = $('el-dlg-thumb-box');
  const thumbImg = $('el-dlg-thumb-img');
  if (thumbBox && thumbImg) {
    if (isSafeImageDataUrl(editingElement.thumbnail)) {
      thumbImg.src = editingElement.thumbnail;
      thumbBox.hidden = false;
    } else {
      thumbImg.removeAttribute('src');
      thumbBox.hidden = true;
    }
  }

  $('el-name').value = editingElement.name || '';

  const grpSel = $('el-group-select');
  if (grpSel) {
    const groups = getAllGroups();
    const curGid = getElementGroupId(editingElement);
    grpSel.innerHTML = groups.map(g =>
      `<option value="${escapeHtml(g.id)}" ${g.id === curGid ? 'selected' : ''}>${escapeHtml(g.name)}</option>`
    ).join('');
    grpSel.value = curGid;
    grpSel.dispatchEvent(new Event('change'));
  }

  const urlLink = $('el-url-link');
  if (urlLink) {
    const rawUrl = (editingElement.url || '').trim();
    const titleLabel = editingElement.pageTitle ? `${editingElement.pageTitle} — ` : '';
    if (/^https?:\/\//i.test(rawUrl)) {
      urlLink.href = rawUrl;
      urlLink.textContent = `${titleLabel}${rawUrl}`;
      urlLink.title = rawUrl;
      urlLink.style.pointerEvents = '';
    } else {
      urlLink.removeAttribute('href');
      urlLink.textContent = editingElement.pageTitle || rawUrl || '未记录来源网页';
      urlLink.title = '';
      urlLink.style.pointerEvents = 'none';
    }
  }

  const sampleRow = $('el-dlg-sample-row');
  const sampleText = $('el-sample-text');
  const txt = (editingElement.sampleText || '').trim();
  if (sampleRow && sampleText) {
    if (txt) {
      sampleText.textContent = txt;
      sampleText.title = txt;
      sampleRow.hidden = false;
    } else {
      sampleRow.hidden = true;
    }
  }

  const usageEl = $('el-usage-list');
  if (usageEl) {
    const usage = findElementUsageDetails(editingElement.id);
    if (!usage.length) {
      usageEl.innerHTML = '<span>暂未被任何流程使用，可安全删除</span>';
    } else {
      usageEl.innerHTML = usage.map((item, idx) =>
        `<button type="button" class="el-usage-chip" data-open-usage-idx="${idx}" title="点击跳转编辑流程">${escapeHtml(item.name)}</button>`
      ).join('');
      usageEl.querySelectorAll('[data-open-usage-idx]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const target = usage[Number(btn.dataset.openUsageIdx)];
          if (!target?.rule) return;
          await clearActiveVerifyHighlight({ silent: true });
          $('el-edit-dialog')?.close('cancel');
          if (typeof store.openRule === 'function') store.openRule(target.rule);
        });
      });
    }
  }

  const advCard = $('el-advanced-card');
  if (advCard) advCard.open = false;
  const multiSel = $('el-multiple');
  if (multiSel) {
    multiSel.value = editingElement.multiple ? 'true' : 'false';
    multiSel.dispatchEvent(new Event('change'));
  }
  const sels = Array.isArray(editingElement.selectors) ? editingElement.selectors : [];
  $('el-url').value = editingElement.url || '';
  $('el-primary-sel').value = sels[0] || '';
  $('el-frame-url').value = editingElement.frameUrl || '';
}

function openElementEditDialog(el, { autoVerify = false } = {}) {
  const dlg = $('el-edit-dialog');
  if (!dlg || !el) return;
  fillElementEditDialog(el);
  setVerifyBanner('idle', '尚未校验', '点击右侧「立即校验」在所选浏览器中高亮定位此元素', {
    showVerify: true,
    verifyLabel: '立即校验',
  });
  dlg.showModal();
  if (autoVerify) {
    void runDialogVerify();
  }
}

export async function deleteElementById(elId, elName = '') {
  if (!elId) return;
  const usage = findElementUsage(elId);
  const extra = usage.length ? `\n注意：当前有 ${usage.length} 条流程引用了此元素（${usage.join('、')}）。` : '';
  const ok = await showConfirm({
    title: '删除元素',
    message: `确认删除元素「${elName || elId}」吗？${extra}`,
    confirmText: '确认删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/bridge/elements/${encodeURIComponent(elId)}`);
    store.elements = store.elements.filter(e => e.id !== elId);
    showToast(`已删除元素「${elName || elId}」`);
    await store.refreshAll({ forceSyncCurrent: true });
  } catch (err) {
    showToast(`删除失败：${err.message}`, true);
  }
}

export function initElementsView() {
  $('el-search-input')?.addEventListener('input', renderElementList);

  $('el-type-tabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-el-type]');
    if (!btn) return;
    elFilterType = btn.dataset.elType || 'all';
    document.querySelectorAll('#el-type-tabs .seg-tab').forEach(b => b.classList.toggle('active', b === btn));
    renderElementList();
  });

  $('el-target-client')?.addEventListener('change', (e) => {
    if (e.target?.dataset?.syncing) return;
    const val = (e.target.value || '').trim();
    if (val) localStorage.setItem('bb_el_target_client', val);
  });

  // 分组新建 / 重命名弹窗事件
  $('btn-el-group-cancel')?.addEventListener('click', () => $('el-group-dialog')?.close('cancel'));
  const submitGroupDialog = async () => {
    const inp = $('el-group-name-input');
    const name = (inp?.value || '').trim();
    if (!name) {
      showToast('请输入分组名称', true);
      inp?.focus();
      return;
    }
    const okBtn = $('btn-el-group-ok');
    if (okBtn) okBtn.disabled = true;
    try {
      if (groupDialogMode === 'rename' && groupDialogTargetId) {
        await api('POST', `/bridge/element-groups/${encodeURIComponent(groupDialogTargetId)}/rename`, { name });
        showToast(`分组已重命名为「${name}」`);
      } else {
        const res = await api('POST', '/bridge/element-groups', { name });
        if (res.group?.id) activeGroupId = res.group.id;
        showToast(`已创建分组「${name}」，在此分组下捕获将自动归入`);
      }
      $('el-group-dialog')?.close('ok');
      await store.refreshAll({ forceSyncCurrent: true });
    } catch (err) {
      showToast(`操作失败：${err.message}`, true);
    } finally {
      if (okBtn) okBtn.disabled = false;
    }
  };
  $('btn-el-group-ok')?.addEventListener('click', () => void submitGroupDialog());
  $('el-group-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    void submitGroupDialog();
  });

  // 捕获新元素（自动归入当前选中分组，全部视图下归入默认分组）
  $('btn-pick-new-element')?.addEventListener('click', async () => {
    const clientId = requireSelectedOnlineClientId();
    if (!clientId) return;
    const targetGroup = getCaptureTargetGroup();
    const btn = $('btn-pick-new-element');
    btn.disabled = true;
    try {
      const picked = await triggerRemotePickElement({
        url: '',
        clientId,
      });
      const saved = (await api('POST', '/bridge/elements', {
        name: picked.name || `${picked.pageTitle || picked.domain || '网页'} 元素`,
        groupId: targetGroup.id,
        pageTitle: picked.pageTitle || '',
        url: picked.url || '',
        domain: picked.domain || '',
        selectors: picked.selectors || [],
        attrRules: picked.attrRules || null,
        frameUrl: picked.frameUrl || '',
        frameName: picked.frameName || '',
        framePath: picked.framePath || '',
        thumbnail: picked.thumbnail || '',
        mode: picked.mode || 'text',
        attr: picked.attr || '',
        multiple: Boolean(picked.multiple),
        sampleText: picked.sampleText || '',
      })).element;
      await store.refreshAll({ forceSyncCurrent: true });
      showToast(`已捕获「${saved.name}」并放入「${targetGroup.name}」`);
    } catch (err) {
      showToast(`捕获未完成：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  // 校验与编辑弹窗事件
  const dlg = $('el-edit-dialog');
  const closeEditDialog = async () => {
    await clearActiveVerifyHighlight({ silent: true });
    dlg?.close('cancel');
  };
  $('btn-el-cancel')?.addEventListener('click', () => void closeEditDialog());
  $('btn-el-close-x')?.addEventListener('click', () => void closeEditDialog());
  dlg?.addEventListener('close', () => {
    // 兼容 Esc 键关闭弹窗时自动清理网页高亮
    if (verifySession.highlighted || verifySession.running) {
      void clearActiveVerifyHighlight({ silent: true });
    }
  });

  $('btn-dlg-verify')?.addEventListener('click', () => void runDialogVerify({ openIfMissing: false }));
  $('btn-dlg-open-verify')?.addEventListener('click', () => void runDialogVerify({ openIfMissing: true }));
  $('btn-dlg-cancel-verify')?.addEventListener('click', async () => {
    await clearActiveVerifyHighlight({ silent: true });
    setVerifyBanner('idle', '已取消校验', '点击右侧「立即校验」可重新开始', { showVerify: true, verifyLabel: '立即校验' });
  });
  $('btn-dlg-clear-hl')?.addEventListener('click', async () => {
    await clearActiveVerifyHighlight({ silent: false });
    setVerifyBanner('idle', '已清除网页高亮', '点击右侧「重新校验」可再次定位高亮', { showVerify: true, verifyLabel: '重新校验' });
  });
  $('btn-dlg-visual-edit')?.addEventListener('click', (e) => void visualEditCurrentElement(e.currentTarget));
  $('btn-dlg-repick')?.addEventListener('click', (e) => {
    if (editingElement) void repickElementItem(editingElement, e.currentTarget, { fromDialog: true });
  });

  $('btn-el-save')?.addEventListener('click', async () => {
    if (!editingElement) return;
    const btn = $('btn-el-save');
    const nextUrl = $('el-url').value.trim();
    const primarySel = $('el-primary-sel').value.trim();
    const oldBackups = Array.isArray(editingElement.selectors) ? editingElement.selectors.slice(1) : [];
    const nextSelectors = primarySel ? [primarySel, ...oldBackups] : oldBackups;
    if (!nextSelectors.length) {
      showToast('缺少有效定位表达式，请先重新捕获', true);
      return;
    }
    editingElement.name = $('el-name').value.trim() || '未命名元素';
    editingElement.groupId = $('el-group-select')?.value || DEFAULT_GROUP_ID;
    editingElement.url = nextUrl;
    editingElement.domain = extractDomainFromUrl(nextUrl) || editingElement.domain || '';
    editingElement.multiple = $('el-multiple').value === 'true';
    editingElement.frameUrl = $('el-frame-url').value.trim();
    editingElement.selectors = nextSelectors;

    btn.disabled = true;
    try {
      const saved = (await api('POST', '/bridge/elements', editingElement)).element;
      await clearActiveVerifyHighlight({ silent: true });
      dlg?.close('ok');
      await store.refreshAll({ forceSyncCurrent: true });
      showToast(`已保存元素「${saved.name}」`);
    } catch (err) {
      showToast(`保存失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('btn-el-delete')?.addEventListener('click', async () => {
    if (!editingElement?.id) return;
    const id = editingElement.id;
    const name = editingElement.name;
    await clearActiveVerifyHighlight({ silent: true });
    dlg?.close('cancel');
    await deleteElementById(id, name);
  });
}
