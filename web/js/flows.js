import {
  $, SVG, api, escapeHtml, getFlowPrimaryUrl, markDirty, showConfirm, showToast, stepLabel, store,
} from './state.js';

function getLatestRunForRule(ruleId) {
  if (!ruleId || !Array.isArray(store.runs)) return null;
  return store.runs.find(run => run.ruleId === ruleId) || null;
}

function formatCompactTime(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return String(iso);
  }
}

let activeFlowGroup = '__ALL__';

export function renderRuleList() {
  const q = ($('search-input')?.value || '').trim().toLowerCase();
  const groupCounts = new Map();
  let ungroupedCount = 0;
  for (const r of store.rules) {
    const g = (r.group || '').trim();
    if (g) groupCounts.set(g, (groupCounts.get(g) || 0) + 1);
    else ungroupedCount += 1;
  }
  if (activeFlowGroup !== '__ALL__' && activeFlowGroup !== '__UNGROUPED__' && !groupCounts.has(activeFlowGroup)) {
    activeFlowGroup = '__ALL__';
  }

  const filtered = store.rules.filter(r => {
    const g = (r.group || '').trim();
    if (activeFlowGroup === '__UNGROUPED__' && g) return false;
    if (activeFlowGroup !== '__ALL__' && activeFlowGroup !== '__UNGROUPED__' && g !== activeFlowGroup) return false;
    if (!q) return true;
    const u = getFlowPrimaryUrl(r).toLowerCase();
    return (r.name || '').toLowerCase().includes(q)
      || (r.id || '').toLowerCase().includes(q)
      || g.toLowerCase().includes(q)
      || u.includes(q)
      || (r.description || '').toLowerCase().includes(q);
  });

  const box = $('rule-list');
  if (!box) return;
  const hasGroups = groupCounts.size > 0;
  const groupBarHtml = hasGroups ? `
    <div class="flow-group-bar" id="flow-group-bar">
      <button type="button" class="flow-group-chip ${activeFlowGroup === '__ALL__' ? 'active' : ''}" data-fgroup="__ALL__">全部 (${store.rules.length})</button>
      ${Array.from(groupCounts.entries()).map(([g, cnt]) =>
        `<button type="button" class="flow-group-chip ${activeFlowGroup === g ? 'active' : ''}" data-fgroup="${escapeHtml(g)}">${escapeHtml(g)} (${cnt})</button>`
      ).join('')}
      ${ungroupedCount > 0 ? `<button type="button" class="flow-group-chip ${activeFlowGroup === '__UNGROUPED__' ? 'active' : ''}" data-fgroup="__UNGROUPED__">未分组 (${ungroupedCount})</button>` : ''}
    </div>
  ` : '';

  if (!filtered.length) {
    box.innerHTML = `
      ${groupBarHtml}
      <div class="empty-state" style="margin:40px auto;">
        <div class="empty-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 10h8"/><path d="M8 14h5"/></svg>
        </div>
        <h2>${store.rules.length ? '没有匹配的流程' : '还没有自动化流程'}</h2>
        <p>${store.rules.length ? '换个关键字或切换分组试试。' : '点击上方「+ 新建流程」开始可视化编排，或在浏览器中使用插件录制。'}</p>
      </div>`;
    box.querySelectorAll('[data-fgroup]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeFlowGroup = btn.getAttribute('data-fgroup') || '__ALL__';
        renderRuleList();
      });
    });
    return;
  }

  const playSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
  const slidersSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>';

  box.innerHTML = `
    ${groupBarHtml}
    <div class="flows-table">
      <div class="flows-table-head">
        <div>流程名称与说明</div>
        <div>规模与最近运行</div>
        <div>更新时间</div>
        <div style="text-align:right;">操作</div>
      </div>
      <div class="flows-table-body" id="flows-table-body"></div>
    </div>
  `;

  box.querySelectorAll('[data-fgroup]').forEach(btn => {
    btn.addEventListener('click', () => {
      activeFlowGroup = btn.getAttribute('data-fgroup') || '__ALL__';
      renderRuleList();
    });
  });

  const tbody = box.querySelector('#flows-table-body');
  for (const r of filtered) {
    const row = document.createElement('div');
    row.className = 'flow-list-row';
    const steps = Array.isArray(r.payload?.steps) ? r.payload.steps : [];
    const stepCount = steps.length;
    const varNames = Object.keys(r.payload?.params || {});
    const updated = formatCompactTime(r.updatedAt);
    const latestRun = getLatestRunForRule(r.id);

    let runStatusHtml = '<span class="flow-run-pill idle">尚未运行</span>';
    if (latestRun) {
      const ok = Boolean(latestRun.ok);
      const rawMs = latestRun.meta?.elapsedMs ?? latestRun.elapsedMs;
      const ms = rawMs != null ? ` · ${(Number(rawMs) / 1000).toFixed(1)}s` : '';
      runStatusHtml = `<span class="flow-run-pill ${ok ? 'ok' : 'fail'}">${ok ? '最近成功' : '最近失败'}${ms}</span>`;
    }

    const ver = Number(r.version) || 1;
    const descText = r.description || '暂无备注说明';
    row.innerHTML = `
      <div class="flow-col-main">
        <div class="flow-row-title-line">
          <span class="flow-row-title" title="${escapeHtml(r.name || '')}">${escapeHtml(r.name)}</span>
          ${r.group ? `<span class="flow-group-tag">${escapeHtml(r.group)}</span>` : ''}
          <span class="flow-ver-pill" title="当前版本">v${ver}</span>
          <span class="flow-row-id" data-copy-id="${escapeHtml(r.id || '')}" title="流程 ID（供 API / Python SDK 调用，点击复制）：${escapeHtml(r.id || '')}">${escapeHtml(r.id || '')}</span>
        </div>
        <div class="flow-row-desc" title="${escapeHtml(descText)}">${escapeHtml(descText)}</div>
      </div>
      <div class="flow-col-meta">
        <div class="flow-meta-counts">${stepCount} 步 · ${varNames.length} 变量</div>
        <div>${runStatusHtml}</div>
      </div>
      <div class="flow-col-time">${escapeHtml(updated)}</div>
      <div class="flow-col-actions">
        <button type="button" class="btn sm" data-home-act="run-opts" title="编辑执行浏览器与静默打开方式">${slidersSvg}<span>执行配置</span></button>
        <button type="button" class="btn sm run-ghost" data-home-act="run" title="立即运行此流程">${playSvg}<span>运行</span></button>
        <button type="button" class="btn sm" data-home-act="edit">编辑</button>
        <button type="button" class="icon-btn" data-home-act="dup" title="复制流程副本">${SVG.copy}</button>
        <button type="button" class="icon-btn danger" data-home-act="del" title="删除流程">${SVG.trash}</button>
      </div>
    `;

    row.querySelector('[data-copy-id]')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = e.currentTarget.getAttribute('data-copy-id') || '';
      if (!id) return;
      try {
        await navigator.clipboard.writeText(id);
        showToast(`已复制流程 ID：${id}`);
      } catch {
        showToast(`流程 ID：${id}`);
      }
    });
    row.querySelector('[data-home-act="run-opts"]').addEventListener('click', (e) => {
      e.stopPropagation();
      store.openRunOptions?.(r);
    });
    row.querySelector('[data-home-act="edit"]').addEventListener('click', (e) => {
      e.stopPropagation();
      store.openRule(r);
    });
    row.querySelector('[data-home-act="run"]').addEventListener('click', async (e) => {
      e.stopPropagation();
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        showToast(`正在运行流程「${r.name}」…`);
        const runBody = { silentMode: r.payload?.silentMode || '' };
        if (r.payload?.targetClientId) runBody.clientId = r.payload.targetClientId;
        const res = await api('POST', `/bridge/rules/${encodeURIComponent(r.id)}/run`, runBody);
        if (res.ok) {
          showToast(`流程「${r.name}」运行成功（耗时 ${res.meta?.elapsedMs ?? 0}ms）`);
        } else {
          showToast(`流程「${r.name}」运行失败：${res.error || res.errorCode || '未知错误'}`, true);
        }
        await store.refreshAll();
      } catch (err) {
        showToast(`运行失败：${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });
    row.querySelector('[data-home-act="dup"]').addEventListener('click', async (e) => {
      e.stopPropagation();
      await duplicateRule(r);
    });
    row.querySelector('[data-home-act="del"]').addEventListener('click', (e) => {
      e.stopPropagation();
      void deleteRuleById(r.id, r.name);
    });
    tbody.appendChild(row);
  }
}

export async function duplicateRule(rule) {
  try {
    const cloned = JSON.parse(JSON.stringify(rule));
    delete cloned.id;
    delete cloned.createdAt;
    delete cloned.updatedAt;
    cloned.name = `${rule.name || '流程'} (副本)`;
    const res = await api('POST', '/bridge/rules', cloned);
    showToast(`已复制流程副本「${res.rule.name}」`);
    await store.refreshAll();
  } catch (err) {
    showToast(`复制失败：${err.message}`, true);
  }
}

export async function deleteRuleById(ruleId, ruleName) {
  const ok = await showConfirm({
    title: '删除自动化流程',
    message: `确认删除流程「${ruleName}」吗？删除后无法恢复。`,
    confirmText: '确认删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api('DELETE', `/bridge/rules/${encodeURIComponent(ruleId)}`);
    store.rules = store.rules.filter(r => r.id !== ruleId);
    if (store.selectedRuleId === ruleId || (store.currentRule && store.currentRule.id === ruleId)) {
      store.selectedRuleId = null;
      store.currentRule = null;
      store.lastRunDiagnostics = null;
      store.lastRunSummary = null;
      markDirty(false);
      if (store.currentView === 'editor') store.navigate('flows');
    }
    showToast(`已删除流程「${ruleName}」`);
    await store.refreshAll({ forceSyncCurrent: true });
  } catch (err) {
    showToast(`删除失败：${err.message}`, true);
  }
}

export function initFlowsView() {
  $('search-input')?.addEventListener('input', renderRuleList);

  $('btn-new-flow')?.addEventListener('click', () => {
    store.openRule({
      id: '',
      name: '新建自动化流程',
      kind: 'replay',
      url: '',
      description: '',
      payload: {
        waitMs: 300,
        steps: [],
      },
    });
  });

  $('btn-export-all')?.addEventListener('click', () => {
    if (!store.rules.length) {
      showToast('当前没有可导出的流程', true);
      return;
    }
    const blob = new Blob([JSON.stringify(store.rules, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    a.href = url;
    a.download = `browser-bridge-flows-${d}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${store.rules.length} 条流程`);
  });

  $('btn-import')?.addEventListener('click', () => {
    $('import-name').value = '';
    $('import-json').value = '';
    $('import-dialog').showModal();
  });

  $('btn-confirm-import')?.addEventListener('click', async (e) => {
    e.preventDefault();
    try {
      const raw = JSON.parse($('import-json').value.trim());
      if (Array.isArray(raw)) {
        let count = 0;
        let lastSaved = null;
        for (const item of raw) {
          if (!item || typeof item !== 'object') continue;
          const payload = item.payload || item;
          const rule = {
            name: item.name || `导入流程 #${count + 1}`,
            kind: 'replay',
            description: item.description || '',
            payload,
          };
          lastSaved = (await api('POST', '/bridge/rules', rule)).rule;
          count += 1;
        }
        $('import-dialog').close();
        await store.refreshAll();
        if (lastSaved) store.openRule(lastSaved);
        showToast(`已批量导入 ${count} 条流程`);
        return;
      }
      const payload = raw.payload || raw;
      const rule = {
        name: $('import-name').value.trim() || raw.name || '导入的流程',
        kind: 'replay',
        description: raw.description || '',
        payload,
      };
      const res = await api('POST', '/bridge/rules', rule);
      $('import-dialog').close();
      await store.refreshAll();
      store.openRule(res.rule);
      showToast(`已导入流程「${res.rule.name}」`);
    } catch (err) {
      showToast(`导入失败：${err.message}`, true);
    }
  });
}
