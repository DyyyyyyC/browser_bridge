import {
  $, SVG, api, escapeHtml, getFlowPrimaryUrl, isSafeImageDataUrl, markDirty, modeLabel,
  showToast, stepLabel, store, triggerRemoteHighlightElement, triggerRemotePickElement,
} from './state.js';
import { buildGroupedElementOptions } from './elements.js';
import { describeStepCapabilityBadge, getStepSpec } from './step_registry.js';

const BLOCK_ONLY_TYPES = new Set([
  'try_block', 'finally_block', 'end_try', 'else_block', 'end_if',
  'break_loop', 'continue_loop', 'end_loop',
]);

const NO_ELEMENT_TYPES = new Set([
  'open_page', 'attach_page', 'reload', 'go_back', 'go_forward', 'wait_page_load',
  'get_page_info', 'wait', 'goto', 'switch_tab', 'close_tab',
  'loop_times', 'loop_list', 'loop_dict', 'break_loop', 'continue_loop', 'end_loop',
  'try_block', 'catch_block', 'finally_block', 'end_try', 'else_block', 'end_if',
  'set_var', 'text_op', 'list_op', 'dict_op', 'datetime_op', 'http_request', 'log_msg', 'raise_error', 'call_flow',
  'eval_js', 'get_cookie', 'set_cookie', 'listen_network', 'handle_dialog', 'wait_download',
]);

const BROWSER_BOUND_TYPES = new Set([
  'goto', 'reload', 'go_back', 'go_forward', 'wait_page_load', 'close_tab', 'get_page_info',
  'click', 'input', 'select', 'set_checkbox', 'date', 'hover', 'drag_drop', 'upload_file', 'press', 'scroll', 'set_attribute', 'get_bounding',
  'extract', 'for_each', 'get_element', 'get_elements', 'get_related_element', 'loop_elements',
  'wait_for', 'wait_hidden', 'eval_js', 'get_cookie', 'set_cookie', 'listen_network', 'screenshot', 'handle_dialog',
]);

const VAR_TYPE_LABELS = {
  WebBrowser: '网页对象',
  WebElement: '网页元素',
  'list<WebElement>': '元素列表',
  str: '文本',
  int: '整数',
  float: '小数',
  bool: '布尔',
  list: '列表',
  dict: '字典',
  password: '密码',
  any: '任意',
};

const VAR_QUICK_PROPS = {
  WebBrowser: [
    { suffix: '.url', label: '网址' },
    { suffix: '.title', label: '标题' },
  ],
  WebElement: [
    { suffix: '.text', label: '文本' },
    { suffix: '.href', label: '链接' },
    { suffix: '.value', label: '值' },
  ],
  list: [
    { suffix: '.length', label: '长度' },
    { suffix: '[0]', label: '第1项' },
    { suffix: '[-1]', label: '末项' },
  ],
  'list<WebElement>': [
    { suffix: '.length', label: '个数' },
    { suffix: '[0]', label: '第1个' },
  ],
};

const COMMON_KEYS = [
  { v: 'Enter', l: '回车 (Enter)' },
  { v: 'Tab', l: '制表符 (Tab)' },
  { v: 'Escape', l: '退出 (Escape)' },
  { v: 'Space', l: '空格 (Space)' },
  { v: 'Backspace', l: '退格 (Backspace)' },
  { v: 'Delete', l: '删除 (Delete)' },
  { v: 'ArrowDown', l: '方向下 (ArrowDown)' },
  { v: 'ArrowUp', l: '方向上 (ArrowUp)' },
  { v: 'ArrowLeft', l: '方向左 (ArrowLeft)' },
  { v: 'ArrowRight', l: '方向右 (ArrowRight)' },
  { v: 'PageDown', l: '向下翻页 (PageDown)' },
  { v: 'PageUp', l: '向上翻页 (PageUp)' },
  { v: 'Home', l: '行首 (Home)' },
  { v: 'End', l: '行尾 (End)' },
  { v: 'a', l: '字母 A（常配合 Ctrl 全选）' },
  { v: 'c', l: '字母 C（常配合 Ctrl 复制）' },
  { v: 'v', l: '字母 V（常配合 Ctrl 粘贴）' },
];

export function getStepCategory(type) {
  if (['open_page', 'attach_page', 'goto', 'reload', 'go_back', 'go_forward', 'wait_page_load', 'switch_tab', 'close_tab'].includes(type)) return 'web';
  if (['click', 'input', 'select', 'set_checkbox', 'date', 'hover', 'drag_drop', 'upload_file', 'press', 'scroll', 'set_attribute'].includes(type)) return 'action';
  if (['extract', 'for_each', 'get_element', 'get_elements', 'get_related_element', 'get_page_info', 'get_bounding'].includes(type)) return 'data';
  if (['wait', 'wait_for', 'wait_hidden', 'if_block', 'else_if_block', 'else_block', 'end_if'].includes(type)) return 'cond';
  if (['loop_times', 'loop_list', 'loop_dict', 'loop_elements', 'loop_while', 'break_loop', 'continue_loop', 'end_loop'].includes(type)) return 'loop';
  if (['try_block', 'catch_block', 'finally_block', 'end_try', 'raise_error'].includes(type)) return 'error';
  if (['eval_js', 'get_cookie', 'set_cookie', 'listen_network', 'screenshot', 'handle_dialog', 'wait_download'].includes(type)) return 'adv';
  return 'var';
}

export function stepNeedsBrowser(s) {
  if (!s) return false;
  if (s.type === 'if_block' || s.type === 'else_if_block' || s.type === 'loop_while') {
    return s.targetType === 'element';
  }
  if (s.type === 'close_tab') {
    return (s.closeMode || 'specified') !== 'all';
  }
  if (s.type === 'set_cookie' || s.type === 'get_cookie') {
    return (s.urlType || 'auto') !== 'manual';
  }
  return BROWSER_BOUND_TYPES.has(s.type);
}

export function stepNeedsElement(s) {
  if (!s) return false;
  if (s.type === 'if_block' || s.type === 'else_if_block' || s.type === 'loop_while') {
    return s.targetType === 'element';
  }
  if (s.type === 'screenshot') {
    return s.captureScope === 'element';
  }
  if (s.type === 'scroll') {
    const sm = s.scrollMode || (s.selectors?.length || s.elementId ? 'element' : (s.y != null && s.y !== '' ? 'down' : 'bottom'));
    return sm === 'element' || String(sm).startsWith('container_');
  }
  return !NO_ELEMENT_TYPES.has(s.type);
}

/** 收集当前步骤可用的所有带类型变量（流程变量 + 上文步骤产出变量） */
export function collectAvailableVariables(upToIdx = -1) {
  const groups = [];
  const seen = new Set();
  const varTypeMap = new Map();

  const flowItems = [];
  for (const v of (store.flowVars || [])) {
    const k = String(v.key || '').trim();
    if (k && !seen.has(k)) {
      seen.add(k);
      const tp = v.type || 'str';
      varTypeMap.set(k, tp);
      flowItems.push({
        name: k,
        type: tp,
        hint: tp === 'password' ? '密文' : (v.value ? String(v.value).slice(0, 20) : '流程变量'),
      });
    }
  }
  if (flowItems.length) groups.push({ title: '流程变量', items: flowItems });

  const stepItems = [];
  const steps = store.currentRule?.payload?.steps || [];
  const limit = upToIdx >= 0 ? Math.min(upToIdx, steps.length) : steps.length;
  const pushStepVar = (name, type, hint) => {
    const k = String(name || '').trim();
    if (k && !seen.has(k)) {
      seen.add(k);
      varTypeMap.set(k, type || 'any');
      stepItems.push({ name: k, type: type || 'any', hint });
    }
  };
  for (let i = 0; i < limit; i += 1) {
    const st = steps[i];
    if (!st) continue;
    const tag = `#${i + 1} ${stepLabel(st.type)}`;
    if ((st.type === 'open_page' || st.type === 'attach_page') && st.outputVar) {
      pushStepVar(st.outputVar, 'WebBrowser', tag);
    }
    if (st.type === 'get_element' && st.name) {
      pushStepVar(st.name, 'WebElement', tag);
    }
    if (st.type === 'get_elements') {
      const op = st.operation || 'element';
      if (st.name) pushStepVar(st.name, op === 'element' ? 'list<WebElement>' : 'list', tag);
      if (st.countVar) pushStepVar(st.countVar, 'int', tag);
    }
    if (st.type === 'get_related_element' && st.name) {
      pushStepVar(st.name, st.relationKind === 'children' ? 'list<WebElement>' : 'WebElement', tag);
    }
    if (st.type === 'extract' && st.name) {
      const m = st.mode || 'text';
      pushStepVar(st.name, (m === 'list' || m === 'table') ? 'list' : (m === 'chart' ? 'dict' : 'str'), tag);
    }
    if (st.type === 'for_each' && st.name) pushStepVar(st.name, 'list', tag);
    if (st.type === 'get_page_info' && st.name) pushStepVar(st.name, st.infoType === 'both' ? 'dict' : 'str', tag);
    if (st.type === 'set_var' && st.name) {
      const vt = st.valueType || 'text';
      pushStepVar(st.name, vt === 'number' || vt === 'expr' ? 'float' : (vt === 'json' ? 'any' : 'str'), tag);
    }
    if (st.type === 'text_op' && st.name) pushStepVar(st.name, st.op === 'split' ? 'list' : 'str', tag);
    if (st.type === 'list_op' && st.name) pushStepVar(st.name, st.op === 'length' ? 'int' : (st.op === 'join' ? 'str' : 'list'), tag);
    if (st.type === 'dict_op' && st.name) pushStepVar(st.name, st.op === 'keys' ? 'list' : 'any', tag);
    if (st.type === 'datetime_op' && st.name) pushStepVar(st.name, ['timestamp_s', 'timestamp_ms'].includes(st.format) ? 'int' : 'str', tag);
    if (st.type === 'http_request' && st.name) pushStepVar(st.name, 'dict', tag);
    if (st.type === 'get_bounding' && st.name) pushStepVar(st.name, 'dict', tag);
    if (['eval_js', 'screenshot', 'wait_download'].includes(st.type) && st.name) pushStepVar(st.name, st.type === 'wait_download' ? 'dict' : 'any', tag);
    if (st.type === 'get_cookie' && st.name) pushStepVar(st.name, st.cookieName ? 'str' : 'list', tag);
    if ((st.type === 'listen_network' && st.netAction === 'collect') || (st.type === 'handle_dialog' && st.dialogAction === 'read_logs')) {
      if (st.name) pushStepVar(st.name, 'list', tag);
    }
    if ((st.type === 'wait_for' || st.type === 'wait_hidden') && st.resultVar) {
      pushStepVar(st.resultVar, 'bool', tag);
    }
    if (st.type === 'loop_times' || st.type === 'loop_while') {
      if (st.indexVar) pushStepVar(st.indexVar, 'int', tag);
      if (st.collectVar) pushStepVar(st.collectVar, 'list', tag);
    }
    if (st.type === 'loop_list') {
      const srcKey = String(st.listVar || '').trim().replace(/^\{\{\s*|\s*\}\}$/g, '');
      const srcType = varTypeMap.get(srcKey);
      const inferredItemType = srcType === 'list<WebElement>' ? 'WebElement' : 'any';
      if (st.itemVar) pushStepVar(st.itemVar, inferredItemType, tag);
      if (st.indexVar) pushStepVar(st.indexVar, 'int', tag);
      if (st.collectVar) pushStepVar(st.collectVar, 'list', tag);
    }
    if (st.type === 'loop_dict') {
      if (st.keyVar) pushStepVar(st.keyVar, 'str', tag);
      if (st.valueVar) pushStepVar(st.valueVar, 'any', tag);
      if (st.indexVar) pushStepVar(st.indexVar, 'int', tag);
      if (st.collectVar) pushStepVar(st.collectVar, 'list', tag);
    }
    if (st.type === 'loop_elements') {
      const op = st.operation || 'element';
      if (st.itemVar) pushStepVar(st.itemVar, op === 'element' ? 'WebElement' : 'str', tag);
      if (st.indexVar) pushStepVar(st.indexVar, 'int', tag);
      if (st.collectVar) pushStepVar(st.collectVar, 'list', tag);
    }
    if (st.type === 'catch_block' && st.errorVar) {
      pushStepVar(st.errorVar, 'str', tag);
    }
  }
  if (stepItems.length) groups.push({ title: '步骤产出变量', items: stepItems });

  return groups;
}

function getVarsByTypes(upToIdx, allowedTypes) {
  const groups = collectAvailableVariables(upToIdx);
  const out = [];
  for (const g of groups) {
    for (const it of g.items) {
      if (allowedTypes.includes(it.type)) out.push(it);
    }
  }
  return out;
}

let activeVarPopover = null;
function closeVarPopover() {
  if (activeVarPopover) {
    activeVarPopover.cleanup();
    activeVarPopover = null;
  }
}

function openVarPopover(anchorBtn, targetInput, stepIdx) {
  closeVarPopover();
  const groups = collectAvailableVariables(stepIdx);
  const pop = document.createElement('div');
  pop.className = 'var-picker-popover';
  if (!groups.length) {
    pop.innerHTML = '<div class="var-picker-empty">暂无可用变量，可在下方「流程变量」新建或由前置步骤产出。</div>';
  } else {
    pop.innerHTML = groups.map(g => `
      <div class="var-picker-group">
        <div class="var-picker-group-title">${escapeHtml(g.title)}</div>
        ${g.items.map(it => {
          const typeLabel = VAR_TYPE_LABELS[it.type] || '任意';
          const qProps = VAR_QUICK_PROPS[it.type] || [];
          return `
            <div class="var-picker-entry">
              <button type="button" class="var-picker-item" data-var-token="${escapeHtml(it.name)}">
                <code>{{${escapeHtml(it.name)}}}</code>
                <span class="var-type-pill type-${escapeHtml(it.type)}">${escapeHtml(typeLabel)}</span>
              </button>
              ${qProps.length ? `
                <div class="var-quick-props">
                  ${qProps.map(qp => `<button type="button" class="var-qp-btn" data-var-token="${escapeHtml(it.name + qp.suffix)}" title="插入 {{${escapeHtml(it.name + qp.suffix)}}}">${escapeHtml(qp.label)}</button>`).join('')}
                </div>
              ` : ''}
            </div>
          `;
        }).join('')}
      </div>
    `).join('');
  }
  document.body.appendChild(pop);

  const rect = anchorBtn.getBoundingClientRect();
  const popW = 268;
  let left = rect.right - popW;
  if (left < 10) left = 10;
  let top = rect.bottom + 4;
  if (top + 280 > window.innerHeight - 10) top = Math.max(10, rect.top - 284);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  pop.querySelectorAll('[data-var-token]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const token = `{{${btn.dataset.varToken}}}`;
      if (targetInput) {
        const start = targetInput.selectionStart ?? targetInput.value.length;
        const end = targetInput.selectionEnd ?? targetInput.value.length;
        targetInput.value = targetInput.value.slice(0, start) + token + targetInput.value.slice(end);
        targetInput.focus();
        const pos = start + token.length;
        try { targetInput.setSelectionRange(pos, pos); } catch { /* ignore */ }
        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      closeVarPopover();
    });
  });

  const onOutside = (e) => {
    if (!pop.contains(e.target) && e.target !== anchorBtn && !anchorBtn.contains(e.target)) {
      closeVarPopover();
    }
  };
  setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);
  activeVarPopover = {
    cleanup: () => {
      document.removeEventListener('mousedown', onOutside, true);
      pop.remove();
    },
  };
}

function varInputHtml(attrHtml, val, placeholder = '', extraCls = '') {
  return `
    <div class="var-input-wrap">
      <input class="input ${extraCls}" ${attrHtml} value="${escapeHtml(val)}" placeholder="${escapeHtml(placeholder)}" />
      <button type="button" class="var-insert-btn" data-var-trigger title="插入变量 {{...}}">{x}</button>
    </div>
  `;
}

export function renderStepInspector({ onStepsChanged, onSummaryChanged, onRunSingle, onRunFromHere }) {
  closeVarPopover();
  const host = $('step-config-panel');
  if (!host) return;
  const steps = store.currentRule?.payload?.steps || [];
  const idx = store.selectedStepIndex;
  const s = (idx >= 0 && idx < steps.length) ? steps[idx] : null;

  if (!s) {
    host.innerHTML = `
      <div class="insp-empty-state">
        <div class="insp-empty-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </div>
        <div class="insp-empty-title">未选中步骤</div>
        <div class="insp-empty-desc">在中间画布点击任意步骤，即可在此配置常规参数、高级超时与错误处理。</div>
      </div>
    `;
    return;
  }

  const isBlockOnly = BLOCK_ONLY_TYPES.has(s.type);
  const cat = getStepCategory(s.type);
  const subTab = isBlockOnly ? 'general' : (store.stepConfigTab || 'general');
  const needsBrowser = stepNeedsBrowser(s);
  const needsEl = stepNeedsElement(s);
  const browserVars = getVarsByTypes(idx, ['WebBrowser']);
  const elementVars = getVarsByTypes(idx, ['WebElement', 'any']);
  const boundEl = s.elementId ? store.elements.find(e => e.id === s.elementId) : null;
  const sels = Array.isArray(s.selectors) ? s.selectors : (s.selector ? [s.selector] : []);
  const primarySel = sels[0] || '';
  const backupSels = sels.slice(1);
  const effectiveSel = boundEl ? ((boundEl.selectors || [])[0] || primarySel) : primarySel;
  const drawerKey = `root_${idx}`;
  const showManual = store.openManualDrawers.has(drawerKey);
  const canSingleRun = !isBlockOnly && !['catch_block', 'if_block', 'else_if_block', 'loop_times', 'loop_list', 'loop_dict', 'loop_elements', 'loop_while', 'call_flow'].includes(s.type);

  const playSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>';

  // 0. 网页对象 (WebBrowser) 选择区（显式绑定目标标签页，不再隐式乱跳）
  const browserBoxHtml = needsBrowser ? `
    <div class="field">
      <label>网页对象 (WebBrowser)</label>
      <select class="input" data-k="browserVar">
        <option value="" ${!s.browserVar ? 'selected' : ''}>默认当前活动网页</option>
        ${browserVars.map(bv => `<option value="${escapeHtml(bv.name)}" ${s.browserVar === bv.name ? 'selected' : ''}>${escapeHtml(bv.name)} (${escapeHtml(bv.hint)})</option>`).join('')}
        ${s.browserVar && !browserVars.some(bv => bv.name === s.browserVar) ? `<option value="${escapeHtml(s.browserVar)}" selected>${escapeHtml(s.browserVar)}</option>` : ''}
      </select>
    </div>
  ` : '';

  // 1. 元素绑定区（双模支持：元素库静态元素 OR 动态网页元素变量 WebElement；集合类 loop_elements/for_each 不支持元素变量）
  const supportsElementVar = !['loop_elements', 'for_each'].includes(s.type);
  const elSource = (supportsElementVar && s.elementSource === 'var') ? 'var' : 'library';
  const elementBoxHtml = needsEl ? `
    <div class="insp-section">
      <div class="insp-section-head">
        <span>${s.type === 'scroll' && String(s.scrollMode || '').startsWith('container_') ? '滚动容器元素' : '操作目标元素'}</span>
        ${supportsElementVar ? `
          <div class="el-src-seg">
            <button type="button" class="el-src-btn ${elSource === 'library' ? 'active' : ''}" data-el-src="library">元素库</button>
            <button type="button" class="el-src-btn ${elSource === 'var' ? 'active' : ''}" data-el-src="var">元素变量</button>
          </div>
        ` : ''}
      </div>
      ${elSource === 'var' ? `
        <div class="field">
          <select class="input" data-k="elementVar">
            <option value="">— 选择网页元素变量 (WebElement) —</option>
            ${elementVars.map(ev => `<option value="${escapeHtml(ev.name)}" ${s.elementVar === ev.name ? 'selected' : ''}>{{${escapeHtml(ev.name)}}} (${escapeHtml(VAR_TYPE_LABELS[ev.type] || ev.type)})</option>`).join('')}
            ${s.elementVar && !elementVars.some(ev => ev.name === s.elementVar) ? `<option value="${escapeHtml(s.elementVar)}" selected>{{${escapeHtml(s.elementVar)}}}</option>` : ''}
          </select>
        </div>
      ` : `
        <div style="display:flex;align-items:center;gap:4px;">
          <div style="flex:1;min-width:0;">
            <select class="input" data-k="elementId">
              <option value="">${primarySel ? '— 未命名手动定位 —' : '— 请选择或捕获元素 —'}</option>
              ${buildGroupedElementOptions(s.elementId || '')}
            </select>
          </div>
          <button type="button" class="btn sm" data-act="repick" title="${boundEl ? '重新捕获并更新此元素' : '在网页点选元素并保存'}">
            <span style="width:12px;height:12px;display:inline-flex;">${SVG.target}</span>
            <span>${boundEl ? '重捕' : '捕获'}</span>
          </button>
          <button type="button" class="icon-btn" data-act="verify-el" title="在网页高亮校验" ${effectiveSel ? '' : 'disabled'}>${SVG.eye}</button>
          <button type="button" class="icon-btn" data-act="toggle-manual" title="手动编辑定位表达式">${SVG.code}</button>
        </div>
        ${s.elementId && !boundEl ? `
          <div class="insp-el-missing-warn">
            <span>关联元素已从元素库删除</span>
            <button type="button" class="btn sm" data-act="unlink-missing-el">解除关联</button>
          </div>
        ` : ''}
        ${boundEl && isSafeImageDataUrl(boundEl.thumbnail) ? `
          <div class="insp-el-thumb-box">
            <img src="${escapeHtml(boundEl.thumbnail)}" alt="${escapeHtml(boundEl.name || '')}" />
            <div class="insp-el-thumb-meta">
              <div class="insp-el-thumb-name">${escapeHtml(boundEl.name || '')}</div>
              <div class="insp-el-thumb-sel" title="${escapeHtml(effectiveSel)}">${escapeHtml(effectiveSel)}</div>
            </div>
          </div>
        ` : (effectiveSel ? `
          <div class="el-bind-summary" style="margin-top:4px;">
            <span>${boundEl ? '已绑定' : '定位'}</span>
            <code title="${escapeHtml(effectiveSel)}">${escapeHtml(effectiveSel)}</code>
          </div>
        ` : '')}
        <div class="el-manual-drawer" ${showManual ? '' : 'hidden'} style="margin-top:4px;">
          <div class="el-manual-row">
            <input class="input mono" style="flex:1;" data-k="primarySel" value="${escapeHtml(primarySel)}" placeholder="手动输入 CSS 或 XPath" />
            ${!boundEl && primarySel ? '<button type="button" class="btn sm" data-act="save-el">存为元素</button>' : ''}
          </div>
          ${backupSels.length ? `<textarea class="input mono" rows="2" data-k="backupSels" placeholder="备用定位（每行一条）">${escapeHtml(backupSels.join('\n'))}</textarea>` : ''}
        </div>
      `}
    </div>
  ` : '';

  // 2. 常规参数表单
  let generalHtml = '';
  if (s.type === 'open_page') {
    generalHtml = `
      <div class="field"><label>打开网址 (URL) <span class="req-star">*</span></label>${varInputHtml('data-k="url" data-required="请填写要打开的网址"', s.url || '', 'https://example.com/', 'mono')}</div>
      <div class="field"><label>保存网页对象至 (WebBrowser)</label><input class="input mono" data-k="outputVar" value="${escapeHtml(s.outputVar || '')}" placeholder="例如 web_page（后续步骤与关闭网页可直接引用）" /></div>
      <div class="field"><label>静默打开方式</label>
        <select class="input" data-k="silentMode">
          <option value="" ${!s.silentMode ? 'selected' : ''}>跟随流程/插件默认</option>
          <option value="background_tab" ${s.silentMode === 'background_tab' ? 'selected' : ''}>后台标签页</option>
          <option value="minimized_window" ${s.silentMode === 'minimized_window' ? 'selected' : ''}>最小化独立窗口</option>
          <option value="unfocused_window" ${s.silentMode === 'unfocused_window' ? 'selected' : ''}>不聚焦普通窗口</option>
        </select>
      </div>
      <div class="field-hint">网页加载超时与超时后处理（默认 20 秒）请在「高级」选项卡中设置。</div>`;
  } else if (s.type === 'attach_page') {
    generalHtml = `
      <div class="field"><label>匹配方式</label>
        <select class="input" data-k="matchBy">
          <option value="url" ${(s.matchBy || 'url') === 'url' ? 'selected' : ''}>按网址包含</option>
          <option value="title" ${s.matchBy === 'title' ? 'selected' : ''}>按标题包含</option>
          <option value="active" ${s.matchBy === 'active' ? 'selected' : ''}>当前选中标签页</option>
        </select>
      </div>
      ${s.matchBy !== 'active' ? `<div class="field"><label>匹配关键字 <span class="req-star">*</span></label>${varInputHtml('data-k="matchValue" data-required="请填写网址或标题匹配关键字"', s.matchValue || '', '例如 example.com 或 仪表盘')}</div>` : ''}
      <div class="field"><label>保存网页对象至 (WebBrowser)</label><input class="input mono" data-k="outputVar" value="${escapeHtml(s.outputVar || '')}" placeholder="例如 web_page" /></div>
      <div class="field"><label>未找到时自动打开（可选 URL）</label>${varInputHtml('data-k="fallbackUrl"', s.fallbackUrl || '', 'https://...', 'mono')}</div>`;
  } else if (s.type === 'goto') {
    generalHtml = `<div class="field"><label>跳转目标网址 (URL) <span class="req-star">*</span></label>${varInputHtml('data-k="url" data-required="请填写要跳转的目标网址"', s.url || '', 'https://...', 'mono')}</div>`;
  } else if (s.type === 'reload') {
    generalHtml = '<div class="insp-hint-box">重新加载所选网页对象并等待加载完成。</div>';
  } else if (s.type === 'go_back') {
    generalHtml = '<div class="insp-hint-box">在所选网页对象中返回浏览器历史记录的上一页。</div>';
  } else if (s.type === 'go_forward') {
    generalHtml = '<div class="insp-hint-box">在所选网页对象中前进到浏览器历史记录的下一页。</div>';
  } else if (s.type === 'close_tab') {
    const cm = s.closeMode || 'specified';
    generalHtml = `
      <div class="field"><label>关闭方式</label>
        <select class="input" data-k="closeMode">
          <option value="specified" ${cm === 'specified' ? 'selected' : ''}>关闭指定网页对象</option>
          <option value="all" ${cm === 'all' ? 'selected' : ''}>关闭本次流程打开的全部网页</option>
        </select>
      </div>`;
  } else if (s.type === 'wait_page_load') {
    generalHtml = `
      <div class="field"><label>加载超时时间 (秒)</label><input class="input" type="number" min="1" max="300" data-k="timeoutSec" value="${Number(s.timeoutSec) || 20}" /></div>
      <div class="field"><label>加载超时后执行</label>
        <select class="input" data-k="onTimeout">
          <option value="error" ${(s.onTimeout || 'error') === 'error' ? 'selected' : ''}>触发错误处理</option>
          <option value="stop_load" ${s.onTimeout === 'stop_load' ? 'selected' : ''}>停止网页加载并继续</option>
        </select>
      </div>`;
  } else if (s.type === 'switch_tab') {
    const curTarget = String(s.target !== undefined ? s.target : (s.tabIndex !== undefined ? s.tabIndex : 'newest'));
    generalHtml = `
      <div class="field"><label>目标标签页</label>
        <select class="input" data-k="target">
          <option value="newest" ${curTarget === 'newest' ? 'selected' : ''}>最新打开的标签页</option>
          <option value="main" ${curTarget === 'main' ? 'selected' : ''}>主标签页</option>
          <option value="previous" ${curTarget === 'previous' ? 'selected' : ''}>上一个标签页</option>
          ${/^\d+$/.test(curTarget) ? `<option value="${curTarget}" selected>索引 #${Number(curTarget) + 1}</option>` : ''}
        </select>
      </div>
      <div class="field"><label>等待新页出现超时 (ms)</label><input class="input" type="number" data-k="timeoutMs" value="${Number(s.timeoutMs) || 6000}" /></div>`;
  } else if (s.type === 'click') {
    generalHtml = `
      <div class="insp-grid-2">
        <div class="field"><label>点击方式</label>
          <select class="input" data-k="clickType">
            <option value="single" ${(s.clickType || 'single') === 'single' ? 'selected' : ''}>左键单击</option>
            <option value="double" ${s.clickType === 'double' ? 'selected' : ''}>左键双击</option>
            <option value="right" ${s.clickType === 'right' ? 'selected' : ''}>右键单击</option>
          </select>
        </div>
        <div class="field"><label>辅助按键</label>
          <select class="input" data-k="modifiers">
            <option value="" ${!s.modifiers ? 'selected' : ''}>无</option>
            <option value="ctrl" ${s.modifiers === 'ctrl' ? 'selected' : ''}>Ctrl</option>
            <option value="shift" ${s.modifiers === 'shift' ? 'selected' : ''}>Shift</option>
            <option value="alt" ${s.modifiers === 'alt' ? 'selected' : ''}>Alt</option>
          </select>
        </div>
      </div>`;
  } else if (s.type === 'input') {
    generalHtml = `
      <div class="field"><label>输入内容 <span class="req-star">*</span></label>${varInputHtml('data-k="value" data-required="请填写要输入的内容"', s.value || '', '输入文本或点击右侧 {x} 插入变量')}</div>
      <div class="insp-grid-2">
        <div class="field"><label>输入方式</label>
          <select class="input" data-k="inputMode">
            <option value="replace" ${(s.inputMode || 'replace') === 'replace' ? 'selected' : ''}>覆盖原内容</option>
            <option value="append" ${s.inputMode === 'append' ? 'selected' : ''}>追加到末尾</option>
          </select>
        </div>
        <div class="field"><label>逐字延迟 (ms，0=直接填)</label><input class="input" type="number" min="0" max="300" data-k="typeDelayMs" value="${Number(s.typeDelayMs) || 0}" /></div>
      </div>
      <div class="field-check-row">
        <label class="bb-check"><input type="checkbox" data-chk="pressEnter" ${s.pressEnter ? 'checked' : ''} /><span>输入完成后自动按回车 (Enter)</span></label>
      </div>
      ${s.pressEnter ? `
        <div class="field-check-row">
          <label class="bb-check"><input type="checkbox" data-chk="submitOnEnter" ${s.submitOnEnter !== false ? 'checked' : ''} /><span>回车时允许触发所在表单提交</span></label>
        </div>
      ` : ''}
      <div class="field-check-row">
        <label class="bb-check"><input type="checkbox" data-chk="verifyValue" ${s.verifyValue ? 'checked' : ''} /><span>输入后回读校验值是否生效</span></label>
      </div>`;
  } else if (s.type === 'select') {
    generalHtml = `
      <div class="field"><label>选项内容 / 值 / 索引 <span class="req-star">*</span></label>${varInputHtml('data-k="value" data-required="请填写要选择的下拉选项"', s.value || '', '例如：近7天 / 全部 / 0')}</div>
      <div class="field"><label>匹配方式</label>
        <select class="input" data-k="matchMode">
          <option value="contains" ${(s.matchMode || 'contains') === 'contains' ? 'selected' : ''}>按文本模糊匹配（默认）</option>
          <option value="exact" ${s.matchMode === 'exact' || s.matchMode === 'text' ? 'selected' : ''}>按文本精确等于</option>
          <option value="value" ${s.matchMode === 'value' ? 'selected' : ''}>按选项值 (value)</option>
          <option value="index" ${s.matchMode === 'index' ? 'selected' : ''}>按索引位置（从 0 开始）</option>
        </select>
      </div>
      <div class="field"><label>搜索过滤关键字（可选，用于可搜索下拉框）</label>${varInputHtml('data-k="searchText"', s.searchText || '', '留空则直接展开匹配')}</div>
      <div class="field"><label>自定义下拉选项定位（可选）</label><input class="input mono" data-k="optionSelector" value="${escapeHtml(s.optionSelector || '')}" placeholder=".ant-select-item-option" /></div>`;
  } else if (s.type === 'set_attribute') {
    generalHtml = `
      <div class="field"><label>操作方式</label>
        <select class="input" data-k="op">
          <option value="set" ${(s.op || 'set') === 'set' ? 'selected' : ''}>设置属性 (setAttribute)</option>
          <option value="remove" ${s.op === 'remove' ? 'selected' : ''}>移除属性 (removeAttribute)</option>
        </select>
      </div>
      <div class="field"><label>属性名 <span class="req-star">*</span></label><input class="input mono" data-k="attrName" data-required="请填写属性名" value="${escapeHtml(s.attrName || '')}" placeholder="例如 readonly / disabled / value" /></div>
      ${s.op === 'remove' ? '' : `<div class="field"><label>属性值</label>${varInputHtml('data-k="attrValue"', s.attrValue || '', '留空表示空字符串')}</div>`}`;
  } else if (s.type === 'get_bounding') {
    generalHtml = `
      <div class="field"><label>保存位置字典至变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 btn_rect" /></div>
      <div class="field-hint">返回视口坐标（x/y/width/height/centerX/centerY）、整页文档坐标（pageX/pageY）及 visible/inViewport。</div>`;
  } else if (s.type === 'set_checkbox') {
    generalHtml = `
      <div class="field"><label>复选框/开关操作</label>
        <select class="input" data-k="checkAction">
          <option value="check" ${(s.checkAction || 'check') === 'check' ? 'selected' : ''}>勾选 / 开启</option>
          <option value="uncheck" ${s.checkAction === 'uncheck' ? 'selected' : ''}>取消勾选 / 关闭</option>
          <option value="toggle" ${s.checkAction === 'toggle' ? 'selected' : ''}>反选 / 切换</option>
        </select>
      </div>
      <div class="field-check-row">
        <label class="bb-check"><input type="checkbox" data-chk="verifyState" ${s.verifyState !== false ? 'checked' : ''} /><span>点击后回读校验状态是否生效</span></label>
      </div>`;
  } else if (s.type === 'date') {
    generalHtml = `
      <div class="field"><label>日期 / 开始日期</label>${varInputHtml('data-k="value"', s.value || '', '例如 2026-12-16（范围也可用 ~ 连接）')}</div>
      <div class="field"><label>结束日期（范围选择器可选）</label>${varInputHtml('data-k="endValue"', s.endValue || '', '留空为单日期选择')}</div>
      <div class="field"><label>或快捷时间项（优先点击）</label>${varInputHtml('data-k="preset"', s.preset || '', '例如：昨日 / 近7天 / 实时')}</div>`;
  } else if (s.type === 'hover') {
    generalHtml = `
      <div class="insp-hint-box">将鼠标悬停在目标元素中心坐标上，常用于触发展开悬浮菜单。</div>
      <div class="field" style="margin-top:8px;"><label>悬停后等待菜单出现（可选定位器）</label><input class="input mono" data-k="waitMenuSelector" value="${escapeHtml(s.waitMenuSelector || '')}" placeholder="例如 .dropdown-menu（留空仅悬停）" /></div>`;
  } else if (s.type === 'drag_drop') {
    generalHtml = `
      <div class="field">
        <label>拖拽至目标元素（元素库，可选）</label>
        <div style="display:flex;align-items:center;gap:4px;">
          <div style="flex:1;min-width:0;">
            <select class="input" data-k="targetElementId">
              <option value="">— 不绑定元素库（用下方定位或像素偏移） —</option>
              ${buildGroupedElementOptions(s.targetElementId || '')}
            </select>
          </div>
          <button type="button" class="btn sm" data-act="pick-drag-target" title="在网页点选拖拽目标元素">捕获</button>
        </div>
      </div>
      <div class="field"><label>拖拽至目标定位器（可选）</label><input class="input mono" data-k="targetSelector" value="${escapeHtml(s.targetSelector || '')}" placeholder="留空则按下方偏移像素拖动" /></div>
      <div class="insp-grid-2">
        <div class="field"><label>水平偏移 X (px)</label><input class="input" type="number" data-k="offsetX" value="${Number(s.offsetX) || 0}" /></div>
        <div class="field"><label>垂直偏移 Y (px)</label><input class="input" type="number" data-k="offsetY" value="${Number(s.offsetY) || 0}" /></div>
      </div>
      <div class="field"><label>拖拽事件模式</label>
        <select class="input" data-k="dragMode">
          <option value="auto" ${(s.dragMode || 'auto') === 'auto' ? 'selected' : ''}>自动兼容（鼠标 + HTML5 Drag）</option>
          <option value="pointer" ${s.dragMode === 'pointer' ? 'selected' : ''}>仅指针鼠标（适合滑块/Sortable）</option>
          <option value="html5" ${s.dragMode === 'html5' ? 'selected' : ''}>仅 HTML5 DragEvent</option>
        </select>
      </div>`;
  } else if (s.type === 'upload_file') {
    const hasInlineFile = Boolean(s.fileBase64 || (Array.isArray(s.files) && s.files.length));
    generalHtml = `
      <div class="field">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
          <label style="margin:0;">直接选择要上传的文件（随流程保存）</label>
          <div style="display:flex;gap:6px;">
            <button type="button" class="btn sm" id="insp-upload-pick-btn">选择文件</button>
            ${hasInlineFile ? '<button type="button" class="btn sm ghost" id="insp-upload-clear-btn">清除</button>' : ''}
          </div>
          <input type="file" id="insp-upload-file-input" multiple style="display:none;" />
        </div>
        ${hasInlineFile ? `<div class="insp-hint-box">已内置文件：${escapeHtml(Array.isArray(s.files) && s.files.length ? s.files.map(f => f.name).join('、') : (s.fileName || '已选择文件'))}</div>` : ''}
      </div>
      <div class="field"><label>或填写本机文件路径（服务端安全读取）</label>${varInputHtml('data-k="filePath"', s.filePath || '', '例如 C:\\path\\to\\file.png 或 {{file_path}}', 'mono')}</div>
      <div class="field"><label>保存已上传文件名至变量（可选）</label><input class="input mono" data-k="name" value="${escapeHtml(s.name || '')}" placeholder="例如 uploaded_files" /></div>
      <div class="field-check-row">
        <label class="bb-check"><input type="checkbox" data-chk="clearBefore" ${s.clearBefore !== false ? 'checked' : ''} /><span>上传前清空控件中已选的旧文件</span></label>
      </div>`;
  } else if (s.type === 'press') {
    const curKey = s.key || 'Enter';
    const isKnown = COMMON_KEYS.some(k => k.v === curKey);
    generalHtml = `
      <div class="field"><label>按键</label>
        <select class="input" data-k="key">
          ${COMMON_KEYS.map(k => `<option value="${escapeHtml(k.v)}" ${curKey === k.v ? 'selected' : ''}>${escapeHtml(k.l)}</option>`).join('')}
          ${!isKnown ? `<option value="${escapeHtml(curKey)}" selected>自定义：${escapeHtml(curKey)}</option>` : ''}
        </select>
      </div>
      <div class="field"><label>组合修饰键</label>
        <select class="input" data-k="modifiers">
          <option value="" ${!s.modifiers ? 'selected' : ''}>无（单键）</option>
          <option value="ctrl" ${s.modifiers === 'ctrl' ? 'selected' : ''}>Ctrl + 按键</option>
          <option value="shift" ${s.modifiers === 'shift' ? 'selected' : ''}>Shift + 按键</option>
          <option value="alt" ${s.modifiers === 'alt' ? 'selected' : ''}>Alt + 按键</option>
          <option value="ctrl+shift" ${s.modifiers === 'ctrl+shift' ? 'selected' : ''}>Ctrl + Shift + 按键</option>
        </select>
      </div>
      <div class="field-check-row">
        <label class="bb-check"><input type="checkbox" data-chk="submitForm" ${s.submitForm !== false ? 'checked' : ''} /><span>按 Enter 时允许触发表单提交</span></label>
      </div>
      <div class="insp-hint-box">若未绑定上方目标元素，将直接作用于当前页面焦点。</div>`;
  } else if (s.type === 'scroll') {
    const sm = s.scrollMode || (s.selectors?.length || s.elementId ? 'element' : (s.y != null && s.y !== '' ? 'down' : 'bottom'));
    generalHtml = `
      <div class="field"><label>滚动方式</label>
        <select class="input" data-k="scrollMode">
          <option value="bottom" ${sm === 'bottom' ? 'selected' : ''}>整页滚动到底部</option>
          <option value="top" ${sm === 'top' ? 'selected' : ''}>整页滚动到顶部</option>
          <option value="down" ${sm === 'down' ? 'selected' : ''}>整页向下滚动指定距离</option>
          <option value="up" ${sm === 'up' ? 'selected' : ''}>整页向上滚动指定距离</option>
          <option value="element" ${sm === 'element' ? 'selected' : ''}>滚动至目标元素可见</option>
          <option value="container_bottom" ${sm === 'container_bottom' ? 'selected' : ''}>内部容器滚动到底部</option>
          <option value="container_top" ${sm === 'container_top' ? 'selected' : ''}>内部容器滚动到顶部</option>
          <option value="container_down" ${sm === 'container_down' ? 'selected' : ''}>内部容器向下滚动</option>
          <option value="container_up" ${sm === 'container_up' ? 'selected' : ''}>内部容器向上滚动</option>
        </select>
      </div>
      ${(sm === 'down' || sm === 'up' || sm === 'container_down' || sm === 'container_up') ? `<div class="field"><label>滚动像素距离 (px)</label><input class="input" type="number" min="10" data-k="y" value="${Math.abs(Number(s.y) || 600)}" /></div>` : ''}
      ${sm === 'element' ? `
        <div class="field"><label>目标对齐位置</label>
          <select class="input" data-k="align">
            <option value="center" ${(s.align || 'center') === 'center' ? 'selected' : ''}>视口居中</option>
            <option value="start" ${s.align === 'start' ? 'selected' : ''}>视口顶部</option>
            <option value="end" ${s.align === 'end' ? 'selected' : ''}>视口底部</option>
            <option value="nearest" ${s.align === 'nearest' ? 'selected' : ''}>就近可见</option>
          </select>
        </div>
      ` : ''}`;
  } else if (s.type === 'extract') {
    const md = s.mode || 'text';
    generalHtml = `
      <div class="field"><label>提取结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写保存结果的变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 price" /></div>
      <div class="field"><label>获取内容类型</label>
        <select class="input" data-k="mode">
          <option value="text" ${md === 'text' ? 'selected' : ''}>元素文本 (text)</option>
          <option value="value" ${md === 'value' ? 'selected' : ''}>输入框当前值 (value)</option>
          <option value="href" ${md === 'href' ? 'selected' : ''}>链接地址 (href)</option>
          <option value="src" ${md === 'src' ? 'selected' : ''}>图片地址 (src)</option>
          <option value="attr" ${md === 'attr' ? 'selected' : ''}>自定义属性 (attr)</option>
          <option value="table" ${md === 'table' ? 'selected' : ''}>表格数据 (table)</option>
          <option value="chart" ${md === 'chart' ? 'selected' : ''}>图表数据 (chart)</option>
          <option value="list" ${md === 'list' ? 'selected' : ''}>多元素文本列表 (list)</option>
          <option value="html" ${md === 'html' ? 'selected' : ''}>元素源代码 (HTML)</option>
        </select>
      </div>
      ${md === 'attr' ? `<div class="field"><label>属性名 <span class="req-star">*</span></label><input class="input mono" data-k="attr" data-required="请填写要读取的属性名" value="${escapeHtml(s.attr || '')}" placeholder="例如 data-id / title" /></div>` : ''}
      ${(md === 'href' || md === 'src') ? `
        <div class="field-check-row">
          <label class="bb-check"><input type="checkbox" data-chk="absoluteUrl" ${s.absoluteUrl ? 'checked' : ''} /><span>转为完整绝对地址 (URL)</span></label>
        </div>
      ` : ''}
      ${!['table', 'chart'].includes(md) ? `
        <div class="field-check-row">
          <label class="bb-check"><input type="checkbox" data-chk="trim" ${s.trim !== false ? 'checked' : ''} /><span>自动去除首尾空格</span></label>
        </div>
      ` : ''}
      ${!['list', 'table', 'chart'].includes(md) ? `
        <div class="field-check-row">
          <label class="bb-check"><input type="checkbox" data-chk="strictSingle" ${s.strictSingle ? 'checked' : ''} /><span>严格唯一（命中多个元素时报错而非取第 1 个）</span></label>
        </div>
      ` : ''}
      <div class="field"><label>父元素变量（可选，在其内部相对提取）</label>
        <select class="input" data-k="parentVar">
          <option value="">整个网页</option>
          ${elementVars.map(ev => `<option value="${escapeHtml(ev.name)}" ${s.parentVar === ev.name ? 'selected' : ''}>{{${escapeHtml(ev.name)}}}</option>`).join('')}
        </select>
      </div>`;
  } else if (s.type === 'for_each') {
    const pgMode = s.paginationMode || (s.nextSelector ? 'click_next' : 'none');
    generalHtml = `
      <div class="field"><label>输出列表变量名 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写输出列表变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 orders" /></div>
      <div class="insp-grid-2">
        <div class="field"><label>单页最大条数</label><input class="input" type="number" min="1" max="500" data-k="maxItems" value="${Number(s.maxItems) || 50}" /></div>
        <div class="field"><label>最大采集页数</label><input class="input" type="number" min="1" max="100" data-k="maxPages" value="${Number(s.maxPages) || 1}" /></div>
      </div>
      <div class="insp-grid-2">
        <div class="field"><label>翻页方式</label>
          <select class="input" data-k="paginationMode">
            <option value="none" ${pgMode === 'none' ? 'selected' : ''}>仅采集当前页</option>
            <option value="click_next" ${pgMode === 'click_next' ? 'selected' : ''}>点击「下一页」翻页</option>
            <option value="scroll_bottom" ${pgMode === 'scroll_bottom' ? 'selected' : ''}>滚动到底部加载</option>
          </select>
        </div>
        <div class="field"><label>页间隔 (ms)</label><input class="input" type="number" min="100" max="15000" data-k="pageDelayMs" value="${Number(s.pageDelayMs ?? s.waitAfterNextMs) || 800}" /></div>
      </div>
      ${pgMode === 'click_next' ? `
        <div class="field">
          <label>下一页按钮定位</label>
          <div style="display:flex;gap:6px;">
            <input class="input mono" style="flex:1;" data-k="nextSelector" value="${escapeHtml(s.nextSelector || '')}" placeholder=".ant-pagination-next" />
            <button type="button" class="btn sm" data-act="pick-next" title="在网页点选下一页按钮">捕获</button>
          </div>
        </div>
      ` : ''}
      ${pgMode === 'scroll_bottom' ? `
        <div class="field">
          <label>内部滚动容器定位（可选，留空滚动整页）</label>
          <input class="input mono" data-k="containerSelector" value="${escapeHtml(s.containerSelector || '')}" placeholder="例如 .ant-table-body" />
        </div>
      ` : ''}
      <div class="insp-grid-2">
        <div class="field"><label>去重键字段（可选，填 __row__ 整行去重）</label><input class="input mono" data-k="dedupeBy" value="${escapeHtml(s.dedupeBy || '')}" placeholder="例如 orderId 或 __row__" /></div>
        <div class="field"><label>连续无新增停止页数</label><input class="input" type="number" min="1" max="10" data-k="maxEmptyPages" value="${Number(s.maxEmptyPages) || 1}" /></div>
      </div>
      <div class="field-check-row"><label class="bb-check"><input type="checkbox" data-chk="stopOnDuplicatePage" ${s.stopOnDuplicatePage !== false ? 'checked' : ''} /><span>检测到重复页时自动停止翻页</span></label></div>
      <div class="field-check-row"><label class="bb-check"><input type="checkbox" data-chk="keepPartialOnError" ${s.keepPartialOnError !== false ? 'checked' : ''} /><span>超时或翻页异常时保留已采集的部分结果</span></label></div>
      <div class="insp-foreach-fields" data-fe-host></div>`;
  } else if (s.type === 'get_element') {
    generalHtml = `
      <div class="field"><label>保存元素对象至 (WebElement) <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写保存元素对象的变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 target_el" /></div>
      <div class="field"><label>父元素变量（可选，在其内部相对查找）</label>
        <select class="input" data-k="parentVar">
          <option value="">整个网页</option>
          ${elementVars.map(ev => `<option value="${escapeHtml(ev.name)}" ${s.parentVar === ev.name ? 'selected' : ''}>{{${escapeHtml(ev.name)}}}</option>`).join('')}
        </select>
      </div>`;
  } else if (s.type === 'get_elements') {
    const op = s.operation || 'element';
    generalHtml = `
      <div class="field"><label>元素操作</label>
        <select class="input" data-k="operation">
          <option value="element" ${op === 'element' ? 'selected' : ''}>获取元素对象列表 (WebElement[])</option>
          <option value="text" ${op === 'text' ? 'selected' : ''}>获取元素文本列表</option>
          <option value="value" ${op === 'value' ? 'selected' : ''}>获取输入框值列表</option>
          <option value="href" ${op === 'href' ? 'selected' : ''}>获取链接地址列表 (href)</option>
          <option value="html" ${op === 'html' ? 'selected' : ''}>获取元素源码列表 (HTML)</option>
          <option value="attr" ${op === 'attr' ? 'selected' : ''}>获取自定义属性列表</option>
        </select>
      </div>
      ${op === 'attr' ? `<div class="field"><label>属性名称</label><input class="input mono" data-k="attr" value="${escapeHtml(s.attr || '')}" placeholder="例如 data-id / src" /></div>` : ''}
      ${op === 'href' ? `<div class="field-check-row"><label class="bb-check"><input type="checkbox" data-chk="absoluteUrl" ${s.absoluteUrl ? 'checked' : ''} /><span>转为完整绝对地址 (URL)</span></label></div>` : ''}
      <div class="field"><label>保存结果列表至 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写元素列表变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 btn_list" /></div>
      <div class="insp-grid-2">
        <div class="field"><label>保存元素个数至（可选）</label><input class="input mono" data-k="countVar" value="${escapeHtml(s.countVar || '')}" placeholder="例如 btn_count" /></div>
        <div class="field"><label>最大获取数量</label><input class="input" type="number" min="1" max="500" data-k="maxItems" value="${Number(s.maxItems) || 200}" /></div>
      </div>
      <div class="insp-grid-2">
        <div class="field"><label>起始索引 (0 为首项)</label><input class="input" type="number" data-k="startIndex" value="${s.startIndex ?? 0}" /></div>
        <div class="field"><label>结束索引 (-1 为末项)</label><input class="input" type="number" data-k="endIndex" value="${s.endIndex ?? -1}" /></div>
      </div>
      <div class="field"><label>父元素变量（可选）</label>
        <select class="input" data-k="parentVar">
          <option value="">整个网页</option>
          ${elementVars.map(ev => `<option value="${escapeHtml(ev.name)}" ${s.parentVar === ev.name ? 'selected' : ''}>{{${escapeHtml(ev.name)}}}</option>`).join('')}
        </select>
      </div>
      <div class="field-check-row"><label class="bb-check"><input type="checkbox" data-chk="allowEmpty" ${s.allowEmpty !== false ? 'checked' : ''} /><span>未匹配到任何元素时返回空列表（取消勾选则报错）</span></label></div>`;
  } else if (s.type === 'get_related_element') {
    const rk = s.relationKind || 'parent';
    generalHtml = `
      <div class="field"><label>关联方式</label>
        <select class="input" data-k="relationKind">
          <option value="parent" ${rk === 'parent' ? 'selected' : ''}>父元素 (parent)</option>
          <option value="children" ${rk === 'children' ? 'selected' : ''}>全部子元素列表 (children)</option>
          <option value="child" ${rk === 'child' ? 'selected' : ''}>指定位置子元素 (child)</option>
          <option value="next_sibling" ${rk === 'next_sibling' ? 'selected' : ''}>下一个兄弟元素</option>
          <option value="prev_sibling" ${rk === 'prev_sibling' ? 'selected' : ''}>上一个兄弟元素</option>
          <option value="closest" ${rk === 'closest' ? 'selected' : ''}>向上查找匹配祖先 (closest)</option>
          <option value="descendant" ${rk === 'descendant' ? 'selected' : ''}>向下查找匹配后代 (descendant)</option>
          <option value="shadow_host" ${rk === 'shadow_host' ? 'selected' : ''}>所在 Shadow DOM 宿主</option>
        </select>
      </div>
      ${rk === 'child' ? `<div class="field"><label>子元素索引（0 为第一个，-1 为最后一个）</label><input class="input" type="number" data-k="childIndex" value="${Number(s.childIndex) || 0}" /></div>` : ''}
      ${['closest', 'descendant', 'children', 'child'].includes(rk) ? `<div class="field"><label>筛选选择器${['closest', 'descendant'].includes(rk) ? ' <span class="req-star">*</span>' : '（可选）'}</label><input class="input mono" data-k="filterSelector" value="${escapeHtml(s.filterSelector || '')}" placeholder="例如 tr / .card-item" /></div>` : ''}
      <div class="field"><label>保存关联元素至 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写保存结果的变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 related_el" /></div>`;
  } else if (s.type === 'get_page_info') {
    generalHtml = `
      <div class="field"><label>获取信息类型</label>
        <select class="input" data-k="infoType">
          <option value="url" ${(s.infoType || 'url') === 'url' ? 'selected' : ''}>当前网址 (url)</option>
          <option value="title" ${s.infoType === 'title' ? 'selected' : ''}>网页标题 (title)</option>
          <option value="both" ${s.infoType === 'both' ? 'selected' : ''}>网址 + 标题</option>
        </select>
      </div>
      <div class="field"><label>结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写保存结果的变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 page_url" /></div>`;
  } else if (s.type === 'wait') {
    const wm = s.waitMode || 'fixed';
    generalHtml = `
      <div class="field"><label>等待方式</label>
        <select class="input" data-k="waitMode">
          <option value="fixed" ${wm === 'fixed' ? 'selected' : ''}>固定时长等待</option>
          <option value="random" ${wm === 'random' ? 'selected' : ''}>随机区间等待（防风控）</option>
        </select>
      </div>
      ${wm === 'fixed'
        ? `<div class="field"><label>等待时长 (ms)</label><input class="input" type="number" min="0" max="60000" data-k="ms" value="${s.ms !== '' && s.ms != null ? Number(s.ms) : 1000}" /></div>`
        : `<div class="insp-grid-2">
            <div class="field"><label>最短等待 (秒)</label><input class="input" type="number" step="0.5" min="0.1" max="60" data-k="minSec" value="${Number(s.minSec) || 1}" /></div>
            <div class="field"><label>最长等待 (秒)</label><input class="input" type="number" step="0.5" min="0.1" max="60" data-k="maxSec" value="${Number(s.maxSec) || 3}" /></div>
          </div>`}`;
  } else if (s.type === 'wait_for' || s.type === 'wait_hidden') {
    const timeoutSec = Math.max(1, Math.round((Number(s.timeoutMs) || (s.type === 'wait_hidden' ? 12000 : 8000)) / 1000));
    generalHtml = `
      ${s.type === 'wait_for' ? `
        <div class="field"><label>等待目标状态</label>
          <select class="input" data-k="waitState">
            <option value="visible" ${(s.waitState || 'attached') === 'visible' ? 'selected' : ''}>元素可见（推荐）</option>
            <option value="attached" ${(s.waitState || 'attached') === 'attached' ? 'selected' : ''}>元素存在于 DOM</option>
            <option value="enabled" ${s.waitState === 'enabled' ? 'selected' : ''}>元素可见且可交互</option>
          </select>
        </div>
      ` : `
        <div class="field"><label>先短暂等待出现 (ms，0=直接等消失)</label><input class="input" type="number" min="0" max="30000" step="200" data-k="waitAppearFirstMs" value="${Number(s.waitAppearFirstMs) || 0}" /></div>
      `}
      <div class="insp-grid-2">
        <div class="field"><label>等待超时 (秒)</label><input class="input" type="number" min="1" max="120" data-k="timeoutSecAsMs" value="${timeoutSec}" /></div>
        <div class="field"><label>超时后处理</label>
          <select class="input" data-k="onTimeout">
            <option value="error" ${(s.onTimeout || 'error') === 'error' ? 'selected' : ''}>报错中断</option>
            <option value="continue" ${s.onTimeout === 'continue' ? 'selected' : ''}>继续执行</option>
          </select>
        </div>
      </div>
      <div class="field"><label>结果存入变量（可选，true/false）</label><input class="input mono" data-k="resultVar" value="${escapeHtml(s.resultVar || '')}" placeholder="例如 is_loaded" /></div>`;
  } else if (s.type === 'if_block' || s.type === 'else_if_block' || s.type === 'loop_while') {
    const targetType = s.targetType || 'var';
    const op = s.operator || (s.type === 'loop_while' ? 'ne' : 'eq');
    const hideRight = ['empty', 'not_empty', 'is_true', 'is_false'].includes(op);
    const elCond = s.elementCondition || 'exists';
    const showElText = elCond === 'text_contains' || elCond === 'text_equals';
    generalHtml = `
      <div class="field"><label>判断对象</label>
        <select class="input" data-k="targetType">
          <option value="var" ${targetType === 'var' ? 'selected' : ''}>判断变量 / 值</option>
          <option value="element" ${targetType === 'element' ? 'selected' : ''}>判断网页元素</option>
        </select>
      </div>
      ${targetType === 'var' ? `
        <div class="field"><label>左侧变量或值 <span class="req-star">*</span></label>${varInputHtml('data-k="left" data-required="请填写左侧判断对象"', s.left || '', '例如 {{price}}', 'mono')}</div>
        <div class="field"><label>比较条件</label>
          <select class="input" data-k="operator">
            <option value="eq" ${op === 'eq' ? 'selected' : ''}>等于 (=)</option>
            <option value="ne" ${op === 'ne' ? 'selected' : ''}>不等于 (≠)</option>
            <option value="contains" ${op === 'contains' ? 'selected' : ''}>包含</option>
            <option value="not_contains" ${op === 'not_contains' ? 'selected' : ''}>不包含</option>
            <option value="starts_with" ${op === 'starts_with' ? 'selected' : ''}>开头是</option>
            <option value="ends_with" ${op === 'ends_with' ? 'selected' : ''}>结尾是</option>
            <option value="gt" ${op === 'gt' ? 'selected' : ''}>大于 (&gt;)</option>
            <option value="gte" ${op === 'gte' ? 'selected' : ''}>大于等于 (&gt;=)</option>
            <option value="lt" ${op === 'lt' ? 'selected' : ''}>小于 (&lt;)</option>
            <option value="lte" ${op === 'lte' ? 'selected' : ''}>小于等于 (&lt;=)</option>
            <option value="empty" ${op === 'empty' ? 'selected' : ''}>为空</option>
            <option value="not_empty" ${op === 'not_empty' ? 'selected' : ''}>不为空</option>
            <option value="is_true" ${op === 'is_true' ? 'selected' : ''}>等于 True</option>
            <option value="is_false" ${op === 'is_false' ? 'selected' : ''}>等于 False</option>
          </select>
        </div>
        ${hideRight ? '' : `<div class="field"><label>右侧比较值 <span class="req-star">*</span></label>${varInputHtml('data-k="right" data-required="请填写右侧比较值"', s.right || '', '例如 100 或 成功')}</div>`}
      ` : `
        <div class="field"><label>元素状态条件</label>
          <select class="input" data-k="elementCondition">
            <option value="exists" ${elCond === 'exists' ? 'selected' : ''}>元素存在</option>
            <option value="not_exists" ${elCond === 'not_exists' ? 'selected' : ''}>元素不存在</option>
            <option value="visible" ${elCond === 'visible' ? 'selected' : ''}>元素可见</option>
            <option value="not_visible" ${elCond === 'not_visible' ? 'selected' : ''}>元素不可见</option>
            <option value="checked" ${elCond === 'checked' ? 'selected' : ''}>元素已勾选</option>
            <option value="disabled" ${elCond === 'disabled' ? 'selected' : ''}>元素已禁用</option>
            <option value="text_contains" ${elCond === 'text_contains' ? 'selected' : ''}>元素文本包含</option>
            <option value="text_equals" ${elCond === 'text_equals' ? 'selected' : ''}>元素文本等于</option>
          </select>
        </div>
        ${showElText ? `<div class="field"><label>匹配文本</label>${varInputHtml('data-k="containsText"', s.containsText || '', '例如 提交')}</div>` : ''}
      `}
      ${s.type === 'loop_while' ? `
        <div class="insp-grid-2">
          <div class="field"><label>最大轮次上限</label><input class="input" type="number" min="1" max="200" data-k="maxIterations" value="${Number(s.maxIterations) || 20}" /></div>
          <div class="field"><label>轮次变量名</label><input class="input mono" data-k="indexVar" value="${escapeHtml(s.indexVar || 'loop_index')}" /></div>
        </div>
        <div class="field"><label>汇总结果变量（可选）</label><input class="input mono" data-k="collectVar" value="${escapeHtml(s.collectVar || '')}" placeholder="留空不汇总" /></div>
      ` : ''}
      ${(s.type === 'if_block' || s.type === 'else_if_block') ? `
        <div class="insp-extra-conds">
          <div class="insp-section-head">
            <span>组合条件</span>
            <button type="button" class="btn sm" data-act="add-extra-cond">+ 添加条件</button>
          </div>
          ${(Array.isArray(s.extraConditions) && s.extraConditions.length) ? `
            <div class="field" style="margin-bottom:6px;"><label>多条件关系</label>
              <select class="input" data-k="logic">
                <option value="and" ${(s.logic || 'and') === 'and' ? 'selected' : ''}>满足全部条件 (且 AND)</option>
                <option value="or" ${s.logic === 'or' ? 'selected' : ''}>满足任意条件 (或 OR)</option>
              </select>
            </div>
            ${s.extraConditions.map((ex, exIdx) => `
              <div class="insp-ex-card" data-ex-row="${exIdx}">
                <div class="insp-ex-top">
                  <input class="input mono" style="flex:1;" data-exk="left" value="${escapeHtml(ex.left || '')}" placeholder="变量 {{var}}" />
                  <button type="button" class="icon-btn danger" data-ex-del="${exIdx}" title="删除条件">${SVG.trash}</button>
                </div>
                <div class="insp-grid-2">
                  <select class="input" data-exk="operator">
                    <option value="eq" ${(ex.operator || 'eq') === 'eq' ? 'selected' : ''}>等于</option>
                    <option value="ne" ${ex.operator === 'ne' ? 'selected' : ''}>不等于</option>
                    <option value="contains" ${ex.operator === 'contains' ? 'selected' : ''}>包含</option>
                    <option value="not_contains" ${ex.operator === 'not_contains' ? 'selected' : ''}>不包含</option>
                    <option value="gt" ${ex.operator === 'gt' ? 'selected' : ''}>大于</option>
                    <option value="gte" ${ex.operator === 'gte' ? 'selected' : ''}>大于等于</option>
                    <option value="lt" ${ex.operator === 'lt' ? 'selected' : ''}>小于</option>
                    <option value="lte" ${ex.operator === 'lte' ? 'selected' : ''}>小于等于</option>
                    <option value="empty" ${ex.operator === 'empty' ? 'selected' : ''}>为空</option>
                    <option value="not_empty" ${ex.operator === 'not_empty' ? 'selected' : ''}>不为空</option>
                  </select>
                  <input class="input" data-exk="right" value="${escapeHtml(ex.right || '')}" placeholder="比较值" />
                </div>
              </div>
            `).join('')}
          ` : '<div class="insp-hint-box">可点击「+ 添加条件」组合多个且/或判断。</div>'}
        </div>
      ` : ''}`;
  } else if (s.type === 'loop_times') {
    generalHtml = `
      <div class="field"><label>循环次数（或使用下方范围）</label>${varInputHtml('data-k="count"', String(s.count ?? ''), '例如 5 或 {{total}}', 'mono')}</div>
      <div class="insp-grid-2">
        <div class="field"><label>起始数（可选）</label><input class="input mono" data-k="start" value="${escapeHtml(String(s.start ?? ''))}" placeholder="默认 1" /></div>
        <div class="field"><label>结束数（填此项按范围循环）</label><input class="input mono" data-k="stop" value="${escapeHtml(String(s.stop ?? ''))}" placeholder="例如 10" /></div>
      </div>
      <div class="insp-grid-2">
        <div class="field"><label>递增步长</label><input class="input mono" data-k="step" value="${escapeHtml(String(s.step ?? ''))}" placeholder="默认 1" /></div>
        <div class="field"><label>当前轮次变量</label><input class="input mono" data-k="indexVar" value="${escapeHtml(s.indexVar || '')}" placeholder="例如 loop_index" /></div>
      </div>
      <div class="field"><label>汇总结果变量（可选）</label><input class="input mono" data-k="collectVar" value="${escapeHtml(s.collectVar || '')}" placeholder="例如 pages" /></div>`;
  } else if (s.type === 'loop_elements') {
    const op = s.operation || 'element';
    generalHtml = `
      <div class="field"><label>元素操作</label>
        <select class="input" data-k="operation">
          <option value="element" ${op === 'element' ? 'selected' : ''}>获取元素对象 (WebElement)</option>
          <option value="text" ${op === 'text' ? 'selected' : ''}>获取元素文本内容</option>
          <option value="value" ${op === 'value' ? 'selected' : ''}>获取元素值 (value)</option>
          <option value="href" ${op === 'href' ? 'selected' : ''}>获取元素链接地址 (href)</option>
          <option value="html" ${op === 'html' ? 'selected' : ''}>获取元素源代码 (HTML)</option>
          <option value="attr" ${op === 'attr' ? 'selected' : ''}>获取元素属性</option>
        </select>
      </div>
      ${op === 'attr' ? `<div class="field"><label>属性名称</label><input class="input mono" data-k="attr" value="${escapeHtml(s.attr || '')}" placeholder="例如 data-id / src" /></div>` : ''}
      ${op === 'href' ? `<div class="field-check-row"><label class="bb-check"><input type="checkbox" data-chk="absoluteUrl" ${s.absoluteUrl ? 'checked' : ''} /><span>转为完整绝对地址 (URL)</span></label></div>` : ''}
      <div class="insp-grid-2">
        <div class="field"><label>保存当前循环项至 <span class="req-star">*</span></label><input class="input mono" data-k="itemVar" data-required="请填写当前循环项变量名" value="${escapeHtml(s.itemVar || '')}" placeholder="例如 web_loop_element" /></div>
        <div class="field"><label>保存循环位置至</label><input class="input mono" data-k="indexVar" value="${escapeHtml(s.indexVar || '')}" placeholder="例如 loop_index" /></div>
      </div>
      <div class="insp-grid-2">
        <div class="field"><label>循环开始位置 (0 起)</label><input class="input" type="number" data-k="startIndex" value="${Number(s.startIndex ?? 0)}" /></div>
        <div class="field"><label>循环结束位置 (-1 为末项)</label><input class="input" type="number" data-k="endIndex" value="${Number(s.endIndex ?? -1)}" /></div>
      </div>
      <div class="field"><label>父元素变量（可选，在其内部循环相似元素）</label>
        <select class="input" data-k="parentVar">
          <option value="">整个网页</option>
          ${elementVars.map(ev => `<option value="${escapeHtml(ev.name)}" ${s.parentVar === ev.name ? 'selected' : ''}>{{${escapeHtml(ev.name)}}}</option>`).join('')}
        </select>
      </div>
      ${op === 'element' ? `<div class="field-check-row"><label class="bb-check"><input type="checkbox" data-chk="rebindEachIteration" ${s.rebindEachIteration ? 'checked' : ''} /><span>每轮重新按索引定位（防循环体跳页或刷新导致后续句柄失效）</span></label></div>` : ''}
      <div class="field"><label>汇总结果变量（可选）</label><input class="input mono" data-k="collectVar" value="${escapeHtml(s.collectVar || '')}" placeholder="留空不汇总" /></div>`;
  } else if (s.type === 'loop_dict') {
    generalHtml = `
      <div class="field"><label>字典变量 <span class="req-star">*</span></label>${varInputHtml('data-k="dictVar" data-required="请填写要遍历的字典变量"', s.dictVar || '', '例如 {{cookies}} 或 {{my_dict}}', 'mono')}</div>
      <div class="insp-grid-2">
        <div class="field"><label>键名变量 <span class="req-star">*</span></label><input class="input mono" data-k="keyVar" data-required="请填写键名变量" value="${escapeHtml(s.keyVar || '')}" placeholder="例如 loop_key" /></div>
        <div class="field"><label>键值变量 <span class="req-star">*</span></label><input class="input mono" data-k="valueVar" data-required="请填写键值变量" value="${escapeHtml(s.valueVar || '')}" placeholder="例如 loop_value" /></div>
      </div>
      <div class="field"><label>汇总结果变量（可选）</label><input class="input mono" data-k="collectVar" value="${escapeHtml(s.collectVar || '')}" placeholder="留空不汇总" /></div>`;
  } else if (s.type === 'loop_list') {
    generalHtml = `
      <div class="field"><label>列表变量或逗号分隔文本 <span class="req-star">*</span></label>${varInputHtml('data-k="listVar" data-required="请填写要遍历的列表变量"', s.listVar || '', '例如 {{sku_list}} 或 A,B,C', 'mono')}</div>
      <div class="insp-grid-2">
        <div class="field"><label>当前项变量 <span class="req-star">*</span></label><input class="input mono" data-k="itemVar" data-required="请填写当前项变量名" value="${escapeHtml(s.itemVar || '')}" placeholder="例如 item" /></div>
        <div class="field"><label>当前索引变量</label><input class="input mono" data-k="indexVar" value="${escapeHtml(s.indexVar || '')}" placeholder="例如 loop_index" /></div>
      </div>
      <div class="field"><label>汇总结果变量（可选）</label><input class="input mono" data-k="collectVar" value="${escapeHtml(s.collectVar || '')}" placeholder="留空不汇总" /></div>`;
  } else if (s.type === 'catch_block') {
    generalHtml = `<div class="field"><label>捕获异常信息存入变量</label><input class="input mono" data-k="errorVar" value="${escapeHtml(s.errorVar || '')}" placeholder="例如 error_msg" /></div>`;
  } else if (s.type === 'set_var') {
    generalHtml = `
      <div class="field"><label>变量名 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 total_price" /></div>
      <div class="field"><label>赋值方式</label>
        <select class="input" data-k="valueType">
          <option value="text" ${(s.valueType || 'text') === 'text' ? 'selected' : ''}>文本 / 模板拼接</option>
          <option value="number" ${s.valueType === 'number' ? 'selected' : ''}>数值</option>
          <option value="expr" ${s.valueType === 'expr' ? 'selected' : ''}>数学计算 (+-*/)</option>
          <option value="json" ${s.valueType === 'json' ? 'selected' : ''}>JSON 列表/对象</option>
        </select>
      </div>
      <div class="field"><label>变量值 <span class="req-star">*</span></label>${varInputHtml('data-k="value" data-required="请填写变量值"', String(s.value ?? ''), '例如 {{price}} * 2', 'mono')}</div>`;
  } else if (s.type === 'text_op') {
    const top = s.op || 'trim';
    const needPat = ['replace', 'regex', 'split'].includes(top);
    generalHtml = `
      <div class="field"><label>源文本 <span class="req-star">*</span></label>${varInputHtml('data-k="source" data-required="请填写要处理的源文本"', s.source || '', '例如 {{raw_price}}', 'mono')}</div>
      <div class="field"><label>处理方式</label>
        <select class="input" data-k="op">
          <option value="trim" ${top === 'trim' ? 'selected' : ''}>去除首尾空格</option>
          <option value="replace" ${top === 'replace' ? 'selected' : ''}>文本替换</option>
          <option value="regex" ${top === 'regex' ? 'selected' : ''}>正则提取</option>
          <option value="split" ${top === 'split' ? 'selected' : ''}>分割为列表</option>
          <option value="upper" ${top === 'upper' ? 'selected' : ''}>转为大写</option>
          <option value="lower" ${top === 'lower' ? 'selected' : ''}>转为小写</option>
        </select>
      </div>
      ${needPat ? `<div class="field"><label>${top === 'regex' ? '正则表达式' : (top === 'split' ? '分隔符' : '查找文本')} <span class="req-star">*</span></label><input class="input mono" data-k="pattern" data-required="请填写匹配规则" value="${escapeHtml(s.pattern || '')}" placeholder="${top === 'regex' ? '(\\d+\\.?\\d*)' : ','}" /></div>` : ''}
      ${top === 'replace' ? `<div class="field"><label>替换为</label>${varInputHtml('data-k="replacement"', s.replacement || '', '留空表示删除')}</div>` : ''}
      <div class="field"><label>结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写结果变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 text_result" /></div>`;
  } else if (s.type === 'list_op') {
    const lop = s.op || 'length';
    generalHtml = `
      <div class="field"><label>源列表变量 <span class="req-star">*</span></label>${varInputHtml('data-k="source" data-required="请填写源列表变量"', s.source || '', '{{items}}', 'mono')}</div>
      <div class="field"><label>列表操作</label>
        <select class="input" data-k="op">
          <option value="length" ${lop === 'length' ? 'selected' : ''}>获取长度</option>
          <option value="get" ${lop === 'get' ? 'selected' : ''}>按索引取值</option>
          <option value="append" ${lop === 'append' ? 'selected' : ''}>追加一项</option>
          <option value="join" ${lop === 'join' ? 'selected' : ''}>拼接为文本</option>
          <option value="dedup" ${lop === 'dedup' ? 'selected' : ''}>列表去重</option>
          <option value="slice" ${lop === 'slice' ? 'selected' : ''}>切片截取</option>
        </select>
      </div>
      ${lop === 'get' ? `<div class="field"><label>索引位置（-1 取末项）</label><input class="input" type="number" data-k="index" value="${Number(s.index) || 0}" /></div>` : ''}
      ${lop === 'append' ? `<div class="field"><label>追加值 <span class="req-star">*</span></label>${varInputHtml('data-k="value" data-required="请填写要追加的值"', s.value || '', '输入值或 {{变量}}')}</div>` : ''}
      ${lop === 'join' ? `<div class="field"><label>拼接分隔符</label><input class="input mono" data-k="separator" value="${escapeHtml(s.separator ?? ',')}" /></div>` : ''}
      ${lop === 'slice' ? `<div class="insp-grid-2"><div class="field"><label>起始索引</label><input class="input" type="number" data-k="start" value="${Number(s.start) || 0}" /></div><div class="field"><label>结束索引</label><input class="input" type="number" data-k="end" value="${s.end ?? ''}" placeholder="留空到末尾" /></div></div>` : ''}
      <div class="field"><label>结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写结果变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 list_result" /></div>`;
  } else if (s.type === 'dict_op') {
    const dop = s.op || 'get';
    generalHtml = `
      <div class="field"><label>源字典 / JSON 变量 <span class="req-star">*</span></label>${varInputHtml('data-k="source" data-required="请填写源字典变量"', s.source || '', '{{net_reqs}}', 'mono')}</div>
      <div class="field"><label>字典操作</label>
        <select class="input" data-k="op">
          <option value="get" ${dop === 'get' ? 'selected' : ''}>按键路径取值</option>
          <option value="set" ${dop === 'set' ? 'selected' : ''}>设置键值</option>
          <option value="keys" ${dop === 'keys' ? 'selected' : ''}>获取全部键名</option>
          <option value="delete" ${dop === 'delete' ? 'selected' : ''}>删除键</option>
        </select>
      </div>
      ${dop !== 'keys' ? `<div class="field"><label>键路径（支持点号） <span class="req-star">*</span></label>${varInputHtml('data-k="keyPath" data-required="请填写键路径"', s.keyPath || '', '例如 0.json.data', 'mono')}</div>` : ''}
      ${dop === 'set' ? `<div class="field"><label>新值</label>${varInputHtml('data-k="value"', s.value || '', '输入新值')}</div>` : ''}
      <div class="field"><label>结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写结果变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 dict_result" /></div>`;
  } else if (s.type === 'datetime_op') {
    const unit = s.offsetUnit || 'days';
    const fmt = s.format || 'YYYY-MM-DD';
    generalHtml = `
      <div class="field"><label>基准日期（留空取当前时间）</label>${varInputHtml('data-k="baseDate"', s.baseDate || '', '例如 2026-12-01 或留空')}</div>
      <div class="insp-grid-2">
        <div class="field"><label>偏移量（负数往前算）</label><input class="input" type="number" data-k="offsetValue" value="${Number(s.offsetValue) || 0}" placeholder="如 -7 表示 7 天前" /></div>
        <div class="field"><label>偏移单位</label>
          <select class="input" data-k="offsetUnit">
            <option value="days" ${unit === 'days' ? 'selected' : ''}>天 (days)</option>
            <option value="hours" ${unit === 'hours' ? 'selected' : ''}>小时 (hours)</option>
            <option value="minutes" ${unit === 'minutes' ? 'selected' : ''}>分钟 (minutes)</option>
            <option value="months" ${unit === 'months' ? 'selected' : ''}>月 (months)</option>
          </select>
        </div>
      </div>
      <div class="field"><label>输出格式</label>
        <select class="input" data-k="format">
          <option value="YYYY-MM-DD" ${fmt === 'YYYY-MM-DD' ? 'selected' : ''}>日期 (YYYY-MM-DD)</option>
          <option value="YYYY-MM-DD HH:mm:ss" ${fmt === 'YYYY-MM-DD HH:mm:ss' ? 'selected' : ''}>日期时间 (YYYY-MM-DD HH:mm:ss)</option>
          <option value="YYYY/MM/DD" ${fmt === 'YYYY/MM/DD' ? 'selected' : ''}>斜杠日期 (YYYY/MM/DD)</option>
          <option value="timestamp_s" ${fmt === 'timestamp_s' ? 'selected' : ''}>秒级时间戳</option>
          <option value="timestamp_ms" ${fmt === 'timestamp_ms' ? 'selected' : ''}>毫秒级时间戳</option>
        </select>
      </div>
      <div class="field"><label>结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写结果变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 start_date" /></div>`;
  } else if (s.type === 'http_request') {
    const hm = (s.method || 'GET').toUpperCase();
    generalHtml = `
      <div class="insp-grid-2">
        <div class="field"><label>请求方法</label>
          <select class="input" data-k="method">
            <option value="GET" ${hm === 'GET' ? 'selected' : ''}>GET</option>
            <option value="POST" ${hm === 'POST' ? 'selected' : ''}>POST</option>
            <option value="PUT" ${hm === 'PUT' ? 'selected' : ''}>PUT</option>
            <option value="DELETE" ${hm === 'DELETE' ? 'selected' : ''}>DELETE</option>
          </select>
        </div>
        <div class="field"><label>超时 (秒)</label><input class="input" type="number" min="1" max="60" data-k="timeoutSec" value="${Number(s.timeoutSec) || 15}" /></div>
      </div>
      <div class="field"><label>请求地址 (URL) <span class="req-star">*</span></label>${varInputHtml('data-k="url" data-required="请填写 http/https 请求地址"', s.url || '', 'https://api.example.com/webhook', 'mono')}</div>
      <div class="field"><label>请求头 Headers (JSON，可选)</label><textarea class="input mono" rows="2" data-k="headers" placeholder='{"Authorization":"Bearer xxx"}'>${escapeHtml(s.headers || '')}</textarea></div>
      ${hm !== 'GET' ? `<div class="field"><label>请求体 Body（支持 {{变量}}）</label><textarea class="input mono" rows="4" data-k="body" placeholder='{"msgtype":"text","text":{"content":"{{result}}"}}'>${escapeHtml(s.body || '')}</textarea></div>` : ''}
      <div class="field"><label>响应存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写保存响应的变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 http_resp" /></div>`;
  } else if (s.type === 'call_flow') {
    const otherFlows = store.rules.filter(r => r.id && r.id !== store.currentRule?.id);
    const chosenSub = otherFlows.find(r => r.id === s.flowId);
    const subParamKeys = Object.keys(chosenSub?.payload?.params || {});
    const overrides = (s.paramOverrides && typeof s.paramOverrides === 'object') ? s.paramOverrides : {};
    generalHtml = `
      <div class="field"><label>选择子流程</label>
        <select class="input" data-k="flowId">
          <option value="">— 请选择子流程 —</option>
          ${otherFlows.map(r => `<option value="${escapeHtml(r.id)}" ${s.flowId === r.id ? 'selected' : ''}>${escapeHtml(r.name || r.id)}</option>`).join('')}
        </select>
      </div>
      ${chosenSub && subParamKeys.length ? `
        <div class="insp-section" style="margin-top:8px;">
          <div class="insp-section-head"><span>传入子流程参数（留空则使用默认值）</span></div>
          ${subParamKeys.map(pk => `
            <div class="field">
              <label class="mono">${escapeHtml(pk)} <span style="color:var(--text-muted);font-weight:400;">(默认: ${escapeHtml(String(chosenSub.payload.params[pk] ?? '').slice(0, 20))})</span></label>
              ${varInputHtml(`data-cfp="${escapeHtml(pk)}"`, overrides[pk] ?? '', '覆盖值或 {{变量}}')}
            </div>
          `).join('')}
        </div>
      ` : (chosenSub ? '<div class="insp-hint-box">该子流程未定义独立流程变量，将自动继承主流程变量与全局变量。</div>' : '')}`;
  } else if (s.type === 'log_msg') {
    generalHtml = `
      <div class="field"><label>日志级别</label>
        <select class="input" data-k="level">
          <option value="info" ${(s.level || 'info') === 'info' ? 'selected' : ''}>信息 (INFO)</option>
          <option value="warn" ${s.level === 'warn' ? 'selected' : ''}>警告 (WARN)</option>
          <option value="error" ${s.level === 'error' ? 'selected' : ''}>错误 (ERROR)</option>
        </select>
      </div>
      <div class="field"><label>日志内容 <span class="req-star">*</span></label>${varInputHtml('data-k="message" data-required="请填写要打印的日志内容"', s.message || '', '例如 当前处理第 {{loop_index}} 条')}</div>`;
  } else if (s.type === 'raise_error') {
    generalHtml = `
      <div class="field"><label>错误码（可选）</label><input class="input mono" data-k="errorCode" value="${escapeHtml(s.errorCode || '')}" placeholder="例如 USER_RAISED_ERROR" /></div>
      <div class="field"><label>错误信息 <span class="req-star">*</span></label>${varInputHtml('data-k="message" data-required="请填写异常提示信息"', s.message || '', '例如：页面数据异常，终止当前流程')}</div>`;
  } else if (s.type === 'eval_js') {
    generalHtml = `
      <div class="field"><label>返回值存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写返回值变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 js_result" /></div>
      <div class="field"><label>传入参数 arg（可选）</label>${varInputHtml('data-k="arg"', s.arg || '', '在脚本中通过 arg 访问', 'mono')}</div>
      <div class="field"><label>JavaScript 代码（使用 return 返回，支持 await） <span class="req-star">*</span></label><textarea class="input mono" rows="6" data-k="code" data-required="请填写要执行的 JS 代码" placeholder="例如：return document.title;">${escapeHtml(s.code || '')}</textarea></div>`;
  } else if (s.type === 'get_cookie') {
    const ckUrlType = s.urlType || 'auto';
    generalHtml = `
      <div class="field"><label>目标网址来源</label>
        <select class="input" data-k="urlType">
          <option value="auto" ${ckUrlType === 'auto' ? 'selected' : ''}>从已打开网页获取</option>
          <option value="manual" ${ckUrlType === 'manual' ? 'selected' : ''}>手动指定网址（无需先打开网页）</option>
        </select>
      </div>
      <div class="field"><label>Cookie 名称（留空获取全部完整 Cookie JSON）</label><input class="input mono" data-k="cookieName" value="${escapeHtml(s.cookieName || '')}" placeholder="例如 session_id" /></div>
      <div class="field"><label>${ckUrlType === 'manual' ? '目标网址 (URL) <span class="req-star">*</span>' : '指定网址（留空取当前网页）'}</label>${varInputHtml(ckUrlType === 'manual' ? 'data-k="url" data-required="请填写要读取 Cookie 的目标网址"' : 'data-k="url"', s.url || '', 'https://example.com', 'mono')}</div>
      <div class="insp-grid-2">
        <div class="field"><label>结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写保存结果的变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 cookies" /></div>
        <div class="field"><label>保存到本地文件</label>
          <select class="input" data-k="saveFile">
            <option value="false" ${!s.saveFile ? 'selected' : ''}>否（仅存变量）</option>
            <option value="true" ${s.saveFile ? 'selected' : ''}>是（下载为 JSON 文件）</option>
          </select>
        </div>
      </div>
      ${s.saveFile ? `<div class="field"><label>保存文件名（可选）</label><input class="input mono" data-k="filename" value="${escapeHtml(s.filename || '')}" placeholder="留空自动生成 cookies_域名_时间戳.json" /></div>` : ''}
      <div class="field-hint">获取全部时默认导出完整 Cookie 数组（保留 domain / path / httpOnly / secure / sameSite / 过期时间），可直接通过文件或 {{变量}} 传给「设置 Cookie」还原登录态。</div>`;
  } else if (s.type === 'set_cookie') {
    const ckMode = s.cookieMode || 'single';
    const ckUrlType = s.urlType || 'auto';
    generalHtml = `
      <div class="insp-grid-2">
        <div class="field"><label>目标网址来源</label>
          <select class="input" data-k="urlType">
            <option value="auto" ${ckUrlType === 'auto' ? 'selected' : ''}>从已打开网页获取</option>
            <option value="manual" ${ckUrlType === 'manual' ? 'selected' : ''}>手动指定（无需先打开网页）</option>
          </select>
        </div>
        <div class="field"><label>设置方式</label>
          <select class="input" data-k="cookieMode">
            <option value="single" ${ckMode === 'single' ? 'selected' : ''}>单条 Cookie</option>
            <option value="json" ${ckMode === 'json' ? 'selected' : ''}>批量 JSON（支持上传文件）</option>
          </select>
        </div>
      </div>
      ${ckMode === 'json' ? `
        <div class="field">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
            <label style="margin:0;">Cookie JSON 内容 <span class="req-star">*</span></label>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn sm" id="insp-cookie-upload-btn">上传 JSON 文件</button>
              <button type="button" class="btn sm ghost" id="insp-cookie-format-btn">格式化</button>
              <button type="button" class="btn sm ghost" id="insp-cookie-clear-btn">清空</button>
            </div>
            <input type="file" id="insp-cookie-file-input" accept=".json,application/json,text/plain" style="display:none;" />
          </div>
          <textarea class="input mono" rows="8" data-k="cookieJson" data-required="请上传或填写 Cookie JSON 内容" placeholder='支持 EditThisCookie / Cookie-Editor 导出的数组 [{"name":"sid","value":"...","domain":".example.com"}]，或键值字典 {"sid":"..."}，也支持 {{cookies}} 变量'>${escapeHtml(s.cookieJson || '')}</textarea>
          <div class="field-hint">选择「手动指定」可直接放在流程第 1 步，先注入 Cookie 再「打开网页」，无需先跳登录页。</div>
        </div>
        <div class="field"><label>默认网址（留空取 JSON 内 domain${ckUrlType === 'auto' ? ' 或当前页' : ''}）</label>${varInputHtml('data-k="url"', s.url || '', 'https://...', 'mono')}</div>
      ` : `
        <div class="field"><label>Cookie 名称 <span class="req-star">*</span></label><input class="input mono" data-k="cookieName" data-required="请填写 Cookie 名称" value="${escapeHtml(s.cookieName || '')}" placeholder="例如 token" /></div>
        <div class="field"><label>Cookie 值 <span class="req-star">*</span></label>${varInputHtml('data-k="value" data-required="请填写 Cookie 值"', s.value || '', '输入值或 {{变量}}', 'mono')}</div>
        <div class="insp-grid-2">
          <div class="field"><label>路径 Path</label><input class="input mono" data-k="cookiePath" value="${escapeHtml(s.cookiePath || '/')}" /></div>
          <div class="field"><label>${ckUrlType === 'manual' ? '目标网址 (URL) <span class="req-star">*</span>' : '指定网址（留空取当前页）'}</label>${varInputHtml(ckUrlType === 'manual' ? 'data-k="url" data-required="手动模式下请填写目标网址"' : 'data-k="url"', s.url || '', 'https://...', 'mono')}</div>
        </div>
      `}`;
  } else if (s.type === 'listen_network') {
    const act = s.netAction || 'start';
    generalHtml = `
      <div class="field"><label>监听动作</label>
        <select class="input" data-k="netAction">
          <option value="start" ${act === 'start' ? 'selected' : ''}>开始监听接口</option>
          <option value="collect" ${act === 'collect' ? 'selected' : ''}>获取已捕获响应</option>
          <option value="stop" ${act === 'stop' ? 'selected' : ''}>停止监听并还原</option>
        </select>
      </div>
      ${act !== 'stop' ? `<div class="field"><label>URL 关键字过滤</label><input class="input mono" data-k="urlFilter" value="${escapeHtml(s.urlFilter || '')}" placeholder="例如 /api/items" /></div>` : ''}
      ${act === 'collect' ? `<div class="field"><label>结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写保存结果的变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 network_logs" /></div>` : ''}`;
  } else if (s.type === 'screenshot') {
    const scope = s.captureScope === 'element' ? 'element' : 'viewport';
    generalHtml = `
      <div class="field"><label>截图范围</label>
        <select class="input" data-k="captureScope">
          <option value="viewport" ${scope === 'viewport' ? 'selected' : ''}>当前可见网页区域</option>
          <option value="element" ${scope === 'element' ? 'selected' : ''}>指定目标元素（按元素边界裁剪）</option>
        </select>
      </div>
      <div class="field"><label>截图数据存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写截图变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 screenshot" /></div>
      <div class="insp-grid-2">
        <div class="field"><label>图片格式</label>
          <select class="input" data-k="imageFormat">
            <option value="png" ${(s.imageFormat || 'png') === 'png' ? 'selected' : ''}>PNG</option>
            <option value="jpeg" ${s.imageFormat === 'jpeg' ? 'selected' : ''}>JPEG</option>
          </select>
        </div>
        <div class="field"><label>保存本地文件</label>
          <select class="input" data-k="saveFile">
            <option value="false" ${!s.saveFile ? 'selected' : ''}>否（仅存变量）</option>
            <option value="true" ${s.saveFile ? 'selected' : ''}>是（下载目录）</option>
          </select>
        </div>
      </div>
      ${s.imageFormat === 'jpeg' ? `<div class="field"><label>JPEG 图片质量 (10~100)</label><input class="input" type="number" min="10" max="100" data-k="quality" value="${Number(s.quality) || 90}" /></div>` : ''}
      ${s.saveFile ? `<div class="field"><label>保存文件名（可选）</label><input class="input mono" data-k="filename" value="${escapeHtml(s.filename || '')}" placeholder="留空自动生成 screenshot_时间戳.png" /></div>` : ''}
      <div class="field-check-row">
        <label class="bb-check"><input type="checkbox" data-chk="activateBeforeCapture" ${s.activateBeforeCapture ? 'checked' : ''} /><span>后台模式截屏前自动激活该标签页（防止黑屏或被拦截）</span></label>
      </div>`;
  } else if (s.type === 'handle_dialog') {
    const act = s.dialogAction || 'accept';
    generalHtml = `
      <div class="field"><label>弹窗处理方式</label>
        <select class="input" data-k="dialogAction">
          <option value="accept" ${act === 'accept' ? 'selected' : ''}>预设自动点「确定」</option>
          <option value="dismiss" ${act === 'dismiss' ? 'selected' : ''}>预设自动点「取消」</option>
          <option value="read_logs" ${act === 'read_logs' ? 'selected' : ''}>读取已拦截弹窗内容</option>
          <option value="restore" ${act === 'restore' ? 'selected' : ''}>恢复原生弹窗</option>
        </select>
      </div>
      ${act === 'accept' ? `<div class="field"><label>Prompt 输入文本（可选）</label>${varInputHtml('data-k="promptText"', s.promptText || '', '遇到 prompt 时自动填入')}</div>` : ''}
      ${act === 'read_logs' ? `<div class="field"><label>弹窗记录存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写保存结果的变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 dialog_logs" /></div>` : ''}`;
  } else if (s.type === 'wait_download') {
    generalHtml = `
      <div class="field"><label>文件名包含（可选）</label>${varInputHtml('data-k="filenameFilter"', s.filenameFilter || '', '例如 .xlsx 或 导出')}</div>
      <div class="insp-grid-2">
        <div class="field"><label>等待超时 (秒)</label><input class="input" type="number" min="1" max="180" data-k="timeoutSec" value="${Number(s.timeoutSec) || 30}" /></div>
        <div class="field"><label>结果存入变量 <span class="req-star">*</span></label><input class="input mono" data-k="name" data-required="请填写下载结果变量名" value="${escapeHtml(s.name || '')}" placeholder="例如 downloaded_file" /></div>
      </div>`;
  } else if (isBlockOnly) {
    const descMap = {
      try_block: '异常捕获起始标记：下方缩进步骤出错时自动跳转到 Catch 分支。',
      finally_block: '无论 Try 块是否发生异常，都会执行下方缩进的清理步骤。',
      end_try: '结束异常捕获块。',
      else_block: '当上方 IF / Else IF 条件均不成立时，执行下方缩进步骤。',
      end_if: '结束 IF 条件判断块。',
      break_loop: '立即跳出当前所在的最内层循环。',
      continue_loop: '跳过本轮剩余步骤，直接进入下一轮循环。',
      end_loop: '结束循环块。',
    };
    generalHtml = `<div class="insp-hint-box">${descMap[s.type] || '控制流标记指令，无需额外参数。'}</div>`;
  }

  // 3. 高级配置 Tab（网页加载超时 + 元素等待超时 + Frame 定向过滤 + 执行前/后延迟 + 步骤备注）
  const curElTimeoutSec = Math.max(1, Math.round((Number(s.timeoutMs) || 6000) / 1000));
  const hasPageLoadTimeout = ['open_page', 'goto', 'reload'].includes(s.type);
  const stepSpec = getStepSpec(s.type);
  const capBadge = describeStepCapabilityBadge(s.type);
  const isUnsafeRetryStep = Boolean(stepSpec && stepSpec.retry && stepSpec.retry.safeByDefault === false);
  const advancedHtml = `
    ${hasPageLoadTimeout ? `
      <div class="field-check-row">
        <label class="bb-check"><input type="checkbox" data-chk="waitForLoad" ${s.waitForLoad !== false ? 'checked' : ''} /><span>等待网页加载完成</span></label>
      </div>
      ${s.waitForLoad !== false ? `
        <div class="insp-grid-2">
          <div class="field"><label>网页加载超时 (秒)</label><input class="input" type="number" min="1" max="300" data-k="timeoutSec" value="${Number(s.timeoutSec) || 20}" /></div>
          <div class="field"><label>加载超时后执行</label>
            <select class="input" data-k="onTimeout">
              <option value="error" ${(s.onTimeout || 'error') === 'error' ? 'selected' : ''}>报错中断</option>
              <option value="stop_load" ${s.onTimeout === 'stop_load' ? 'selected' : ''}>停止加载并继续</option>
            </select>
          </div>
        </div>
      ` : ''}
    ` : ''}
    ${needsEl ? `
      ${!['wait_for', 'wait_hidden'].includes(s.type) ? `
        <div class="field">
          <label>等待元素存在超时 (秒)</label>
          <input class="input" type="number" min="1" max="120" data-k="timeoutSecAsMs" value="${curElTimeoutSec}" />
        </div>
      ` : ''}
      <div class="insp-grid-2">
        <div class="field">
          <label>限定 Frame 名称（可选）</label>
          <input class="input mono" data-k="frameName" value="${escapeHtml(s.frameName || '')}" placeholder="例如 contentFrame" />
        </div>
        <div class="field">
          <label>限定 Frame URL 包含（可选）</label>
          <input class="input mono" data-k="frameUrl" value="${escapeHtml(s.frameUrl || '')}" placeholder="例如 /embed/panel" />
        </div>
      </div>
    ` : ''}
    <div class="insp-grid-2">
      <div class="field">
        <label>执行前延迟 (ms)</label>
        <input class="input" type="number" min="0" max="30000" step="100" data-k="delayBeforeMs" value="${Number(s.delayBeforeMs) || 0}" />
      </div>
      <div class="field">
        <label>执行后延迟 (ms)</label>
        <input class="input" type="number" min="0" max="30000" step="100" data-k="delayAfterMs" value="${Number(s.delayAfterMs) || 0}" />
      </div>
    </div>
    <div class="field">
      <label>步骤备注说明（显示在画布行上）</label>
      <textarea class="input" rows="3" data-k="label" placeholder="例如：说明此步骤的业务意图或注意事项（支持换行）">${escapeHtml(s.label || '')}</textarea>
    </div>
    <div class="field-check-row">
      <label class="bb-check"><input type="checkbox" data-chk="disabled" ${s.disabled ? 'checked' : ''} /><span>禁用此步骤（运行时自动跳过）</span></label>
    </div>
  `;

  // 4. 错误处理 Tab（终止 / 忽略并继续 / 自动重试）
  const errMode = s.errorHandling || (s.continueOnError ? 'ignore' : 'stop');
  const errorHtml = `
    <div class="field">
      <label>执行异常时的处理方式</label>
      <select class="input" data-k="errorHandling">
        <option value="stop" ${errMode === 'stop' ? 'selected' : ''}>终止流程并报错（默认）</option>
        <option value="ignore" ${errMode === 'ignore' ? 'selected' : ''}>忽略错误并继续执行</option>
        <option value="retry" ${errMode === 'retry' ? 'selected' : ''}>自动重试后再决定</option>
      </select>
    </div>
    ${errMode === 'retry' ? `
      <div class="insp-grid-2">
        <div class="field"><label>重试次数 (1~5)</label><input class="input" type="number" min="1" max="5" data-k="retryCount" value="${Number(s.retryCount) || 2}" /></div>
        <div class="field"><label>重试间隔 (秒)</label><input class="input" type="number" min="0.5" max="15" step="0.5" data-k="retryIntervalSec" value="${Number(s.retryIntervalSec) || 1}" /></div>
      </div>
      ${isUnsafeRetryStep ? `
        <div class="insp-hint-box" style="background:#fffbeb;border-color:#fde68a;color:#92400e;">安全护栏：该指令含页面副作用，默认仅在定位前失败(NOT_FOUND)时重试；若状态为 UNKNOWN 绝不自动重试。</div>
      ` : ''}
    ` : ''}
    <div class="insp-hint-box">提示：若需在出错时执行自定义补救逻辑，请将步骤放入 <code>Try / Catch / End Try</code> 块中。</div>
  `;

  host.innerHTML = `
    <div class="insp-step-header">
      <div class="insp-step-title-row">
        <span class="step-cat-dot cat-${cat}"></span>
        <span class="insp-step-num">#${idx + 1}</span>
        <span class="insp-step-name">${escapeHtml(stepLabel(s.type))}</span>
        <span style="flex:1;"></span>
        ${canSingleRun ? `<button type="button" class="btn sm" data-insp-act="run-single" title="在当前已打开网页仅试跑此步">${playSvg}<span>试跑</span></button>` : ''}
        ${!isBlockOnly ? `<button type="button" class="btn sm" data-insp-act="run-from-here" title="从第 #${idx + 1} 步一直运行到流程结束（复用已打开网页）">从此处运行</button>` : ''}
      </div>
      ${capBadge ? `<div style="font-size:11px;color:#64748b;margin-top:4px;" title="${escapeHtml(stepSpec?.doc || '')}">${escapeHtml(capBadge)}</div>` : ''}
      ${!isBlockOnly ? `
        <div class="insp-subtabs" role="tablist">
          <button type="button" class="insp-subtab ${subTab === 'general' ? 'active' : ''}" data-step-tab="general">常规</button>
          <button type="button" class="insp-subtab ${subTab === 'advanced' ? 'active' : ''}" data-step-tab="advanced">高级</button>
          <button type="button" class="insp-subtab ${subTab === 'error' ? 'active' : ''}" data-step-tab="error">错误处理${errMode !== 'stop' ? ' •' : ''}</button>
        </div>
      ` : ''}
    </div>
    <div class="insp-step-form">
      ${subTab === 'general' ? `${browserBoxHtml}${elementBoxHtml}${generalHtml}` : (subTab === 'advanced' ? advancedHtml : errorHtml)}
    </div>
  `;

  // 元素来源双模切换（元素库 vs 元素变量 WebElement）
  host.querySelectorAll('[data-el-src]').forEach(btn => {
    btn.addEventListener('click', () => {
      s.elementSource = btn.dataset.elSrc;
      rerenderSelf();
    });
  });

  // 子 Tab 切换
  host.querySelectorAll('[data-step-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      store.stepConfigTab = btn.dataset.stepTab;
      renderStepInspector({ onStepsChanged, onSummaryChanged, onRunSingle, onRunFromHere });
    });
  });

  // 单步试跑 & 从此处运行
  host.querySelector('[data-insp-act="run-single"]')?.addEventListener('click', (e) => {
    onRunSingle?.(idx, s, e.currentTarget);
  });
  host.querySelector('[data-insp-act="run-from-here"]')?.addEventListener('click', (e) => {
    onRunFromHere?.(idx, e.currentTarget);
  });

  // {x} 变量快插按钮
  host.querySelectorAll('[data-var-trigger]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const inputEl = btn.closest('.var-input-wrap')?.querySelector('input');
      openVarPopover(btn, inputEl, idx);
    });
  });

  // 必填项失焦校验（失焦且为空时红框+提示，输入非空后自动清除）
  host.querySelectorAll('[data-required]').forEach(el => {
    const fieldEl = el.closest('.field');
    const wrapEl = el.closest('.var-input-wrap') || el;
    const msg = el.getAttribute('data-required') || '此项为必填项';
    const validate = () => {
      const empty = !String(el.value ?? '').trim();
      wrapEl.classList.toggle('is-invalid', empty);
      if (fieldEl) {
        let errNode = fieldEl.querySelector('.field-error-msg');
        if (empty) {
          if (!errNode) {
            errNode = document.createElement('div');
            errNode.className = 'field-error-msg';
            fieldEl.appendChild(errNode);
          }
          errNode.textContent = msg;
        } else if (errNode) {
          errNode.remove();
        }
      }
    };
    el.addEventListener('blur', validate);
    el.addEventListener('input', () => {
      if (String(el.value ?? '').trim()) validate();
    });
  });

  // 绑定通用输入
  const rerenderSelf = () => {
    markDirty(true);
    onSummaryChanged?.(idx);
    renderStepInspector({ onStepsChanged, onSummaryChanged, onRunSingle, onRunFromHere });
  };

  const bind = (k, transform = v => v, rerender = false) => {
    const el = host.querySelector(`[data-k="${k}"]`);
    if (!el) return;
    el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', e => {
      s[k] = transform(e.target.value);
      markDirty(true);
      if (rerender) rerenderSelf();
      else onSummaryChanged?.(idx);
    });
  };

  bind('url');
  bind('outputVar');
  bind('browserVar');
  bind('elementVar');
  bind('closeMode', v => v, true);
  bind('parentVar');
  bind('countVar');
  bind('relationKind', v => v, true);
  bind('childIndex', v => Number(v) || 0);
  bind('dictVar');
  bind('keyVar');
  bind('valueVar');
  bind('stop');
  bind('step');
  bind('silentMode');
  bind('timeoutSec', v => Math.max(1, Math.min(180, Number(v) || 20)));
  bind('onTimeout');
  bind('matchBy', v => v, true);
  bind('matchValue');
  bind('fallbackUrl');
  bind('target', v => (/^\d+$/.test(v) ? Number(v) : v));
  bind('timeoutMs', v => Number(v) || 6000);
  bind('clickType');
  bind('modifiers');
  bind('value');
  bind('inputMode');
  bind('typeDelayMs', v => Math.max(0, Math.min(300, Number(v) || 0)));
  bind('matchMode');
  bind('searchText');
  bind('optionSelector');
  bind('attrName');
  bind('attrValue');
  bind('checkAction');
  bind('preset');
  bind('endValue');
  bind('waitMenuSelector');
  bind('targetElementId', v => {
    if (v) {
      const picked = store.elements.find(e => e.id === v);
      if (picked?.selectors?.length) s.targetSelector = picked.selectors[0];
    }
    return v;
  }, true);
  bind('targetSelector');
  bind('dragMode');
  bind('offsetX', v => Number(v) || 0);
  bind('offsetY', v => Number(v) || 0);
  bind('filePath');
  bind('key');
  bind('scrollMode', v => {
    if (v !== 'element' && !String(v).startsWith('container_')) {
      s.selectors = [];
      delete s.selector;
      delete s.elementId;
    }
    return v;
  }, true);
  bind('align');
  bind('y', v => (v === '' ? undefined : Number(v)));
  bind('name');
  bind('mode', v => v, true);
  bind('operation', v => v, true);
  bind('startIndex', v => (v === '' ? 0 : Number(v)));
  bind('endIndex', v => (v === '' ? -1 : Number(v)));
  bind('attr');
  bind('filterSelector');
  bind('maxItems', v => Math.max(1, Math.min(500, Number(v) || 50)));
  bind('maxPages', v => Math.max(1, Math.min(100, Number(v) || 1)));
  bind('paginationMode', v => v, true);
  bind('pageDelayMs', v => Math.max(100, Math.min(15000, Number(v) || 800)));
  bind('nextSelector');
  bind('containerSelector');
  bind('dedupeBy');
  bind('maxEmptyPages', v => Math.max(1, Math.min(10, Number(v) || 1)));
  bind('waitAfterNextMs', v => Number(v) || 800);
  bind('waitState');
  bind('waitAppearFirstMs', v => Math.max(0, Math.min(30000, Number(v) || 0)));
  bind('captureScope', v => v, true);
  bind('quality', v => Math.max(10, Math.min(100, Number(v) || 90)));
  bind('frameName');
  bind('frameUrl');
  bind('infoType');
  bind('waitMode', v => v, true);
  bind('ms', v => Math.max(0, Number(v) || 0));
  bind('minSec', v => Math.max(0.1, Number(v) || 1));
  bind('maxSec', v => Math.max(0.1, Number(v) || 3));
  bind('resultVar');
  bind('targetType', v => v, true);
  bind('left');
  bind('operator', v => v, true);
  bind('right');
  bind('elementCondition', v => v, true);
  bind('containsText');
  bind('maxIterations', v => Math.max(1, Math.min(200, Number(v) || 20)));
  bind('indexVar');
  bind('itemVar');
  bind('listVar');
  bind('collectVar');
  bind('logic');
  bind('count');
  bind('errorVar', v => v.trim() || 'error_msg');
  bind('valueType');
  bind('source');
  bind('op', v => v, true);
  bind('pattern');
  bind('replacement');
  bind('index', v => Number(v) || 0);
  bind('separator');
  bind('start', v => (s.type === 'loop_times' ? v : (Number(v) || 0)));
  bind('end', v => (v === '' ? '' : Number(v)));
  bind('baseDate');
  bind('offsetValue', v => Number(v) || 0);
  bind('offsetUnit');
  bind('method', v => v, true);
  bind('headers');
  bind('body');
  bind('keyPath');
  bind('flowId', v => v, true);
  bind('level');
  bind('message');
  bind('errorCode');
  bind('code');
  bind('arg');
  bind('urlType', v => v, true);
  bind('cookieMode', v => v, true);
  bind('cookieName');
  bind('cookiePath');
  bind('cookieJson');

  // 批量 Cookie JSON 文件上传 / 格式化 / 清空
  const ckUploadBtn = host.querySelector('#insp-cookie-upload-btn');
  const ckFileInput = host.querySelector('#insp-cookie-file-input');
  if (ckUploadBtn && ckFileInput) {
    ckUploadBtn.addEventListener('click', () => {
      ckFileInput.value = '';
      ckFileInput.click();
    });
    ckFileInput.addEventListener('change', () => {
      const file = ckFileInput.files && ckFileInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result || '').replace(/^\uFEFF/, '').trim();
        if (!text) {
          showToast('所选 JSON 文件内容为空', 'error');
          return;
        }
        try {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object') {
            showToast('JSON 根节点必须是数组或键值对象', 'error');
            return;
          }
          let normalized = parsed;
          let count = 0;
          if (Array.isArray(parsed)) {
            count = parsed.length;
          } else if (Array.isArray(parsed.cookies)) {
            // 自动提取 { url, cookies: [...], local_storage } / storageState 中的 cookies 数组
            normalized = parsed.cookies;
            count = parsed.cookies.length;
            if (!s.url && typeof parsed.url === 'string' && parsed.url.trim()) {
              s.url = parsed.url.trim();
            }
          } else {
            if (parsed.raw_cookies_exported === false || typeof parsed.encrypted === 'string') {
              showToast('这是加密元数据清单文件，不是明文 Cookie JSON，请导出真实 Cookie 文件', 'error');
              return;
            }
            count = Object.keys(parsed).filter(k => {
              const v = parsed[k];
              return v !== null && typeof v !== 'object' && typeof v !== 'boolean';
            }).length;
          }
          if (!count) {
            showToast('JSON 中没有可导入的 Cookie 项', 'error');
            return;
          }
          s.cookieJson = JSON.stringify(normalized, null, 2);
          markDirty(true);
          onSummaryChanged?.(idx);
          rerenderSelf();
          showToast(`已导入 ${file.name}（共 ${count} 条 Cookie）`, 'success');
        } catch (err) {
          showToast(`JSON 解析失败：${err && err.message ? err.message : '格式无效'}`, 'error');
        }
      };
      reader.onerror = () => showToast('读取文件失败', 'error');
      reader.readAsText(file, 'utf-8');
    });
  }
  const ckFormatBtn = host.querySelector('#insp-cookie-format-btn');
  if (ckFormatBtn) {
    ckFormatBtn.addEventListener('click', () => {
      const raw = String(s.cookieJson || '').trim();
      if (!raw) return;
      if (raw.includes('{{')) {
        showToast('包含变量模板，跳过 JSON 格式化', 'info');
        return;
      }
      try {
        s.cookieJson = JSON.stringify(JSON.parse(raw), null, 2);
        markDirty(true);
        rerenderSelf();
      } catch (err) {
        showToast(`JSON 格式有误：${err && err.message ? err.message : '无法格式化'}`, 'error');
      }
    });
  }
  const ckClearBtn = host.querySelector('#insp-cookie-clear-btn');
  if (ckClearBtn) {
    ckClearBtn.addEventListener('click', () => {
      s.cookieJson = '';
      markDirty(true);
      onSummaryChanged?.(idx);
      rerenderSelf();
    });
  }
  bind('format');
  bind('netAction', v => v, true);
  bind('urlFilter');
  bind('imageFormat', v => v, true);
  bind('saveFile', v => v === 'true', true);
  bind('filename');
  bind('dialogAction', v => v, true);
  bind('promptText');
  bind('filenameFilter');
  bind('delayBeforeMs', v => Math.max(0, Math.min(30000, Number(v) || 0)));
  bind('delayAfterMs', v => Math.max(0, Math.min(30000, Number(v) || 0)));
  bind('label');
  bind('retryCount', v => Math.max(1, Math.min(5, Number(v) || 2)));
  bind('retryIntervalSec', v => Math.max(0.5, Math.min(15, Number(v) || 1)));

  // 秒 -> 毫秒绑定
  const secMsEl = host.querySelector('[data-k="timeoutSecAsMs"]');
  if (secMsEl) {
    secMsEl.addEventListener('input', e => {
      s.timeoutMs = Math.max(1, Math.min(120, Number(e.target.value) || 6)) * 1000;
      markDirty(true);
      onSummaryChanged?.(idx);
    });
  }

  // 错误处理模式联动 continueOnError
  const errEl = host.querySelector('[data-k="errorHandling"]');
  if (errEl) {
    errEl.addEventListener('change', e => {
      const val = e.target.value;
      s.errorHandling = val;
      if (val === 'ignore') s.continueOnError = true;
      else delete s.continueOnError;
      if (val === 'retry') {
        if (!s.retryCount) s.retryCount = 2;
        if (!s.retryIntervalSec) s.retryIntervalSec = 1;
      }
      rerenderSelf();
    });
  }

  // Checkbox 绑定
  host.querySelectorAll('[data-chk]').forEach(chk => {
    const k = chk.dataset.chk;
    chk.addEventListener('change', () => {
      if (k === 'disabled') {
        if (chk.checked) s.disabled = true;
        else delete s.disabled;
        markDirty(true);
        onStepsChanged?.();
      } else if (k === 'waitForLoad') {
        s.waitForLoad = chk.checked;
        rerenderSelf();
      } else if (k === 'pressEnter') {
        s.pressEnter = chk.checked;
        rerenderSelf();
      } else {
        s[k] = chk.checked;
        markDirty(true);
        onSummaryChanged?.(idx);
      }
    });
  });

  // call_flow 子流程参数覆盖
  host.querySelectorAll('[data-cfp]').forEach(inp => {
    const pk = inp.dataset.cfp;
    inp.addEventListener('input', () => {
      if (!s.paramOverrides || typeof s.paramOverrides !== 'object') s.paramOverrides = {};
      if (inp.value === '') delete s.paramOverrides[pk];
      else s.paramOverrides[pk] = inp.value;
      markDirty(true);
      onSummaryChanged?.(idx);
    });
  });

  // IF / Else IF 多条件
  host.querySelector('[data-act="add-extra-cond"]')?.addEventListener('click', () => {
    if (!Array.isArray(s.extraConditions)) s.extraConditions = [];
    s.extraConditions.push({ targetType: 'var', left: '', operator: 'eq', right: '' });
    rerenderSelf();
  });
  host.querySelectorAll('[data-ex-row]').forEach(row => {
    const exIdx = Number(row.dataset.exRow);
    const ex = s.extraConditions?.[exIdx];
    if (!ex) return;
    row.querySelector('[data-exk="left"]')?.addEventListener('input', e => { ex.left = e.target.value; markDirty(true); onSummaryChanged?.(idx); });
    row.querySelector('[data-exk="operator"]')?.addEventListener('change', e => { ex.operator = e.target.value; markDirty(true); onSummaryChanged?.(idx); });
    row.querySelector('[data-exk="right"]')?.addEventListener('input', e => { ex.right = e.target.value; markDirty(true); onSummaryChanged?.(idx); });
    row.querySelector('[data-ex-del]')?.addEventListener('click', () => {
      s.extraConditions.splice(exIdx, 1);
      rerenderSelf();
    });
  });

  // for_each 卡片提取字段
  const feHost = host.querySelector('[data-fe-host]');
  if (feHost && s.type === 'for_each') {
    if (!Array.isArray(s.fields)) s.fields = [];
    const list = s.fields;
    feHost.innerHTML = `
      <div class="insp-section-head" style="margin-top:8px;">
        <span>卡片内提取字段 (${list.length})</span>
        <button type="button" class="btn sm" data-fe-add>+ 添加字段</button>
      </div>
      <div class="insp-fe-list" data-fe-body></div>
    `;
    feHost.querySelector('[data-fe-add]').addEventListener('click', () => {
      list.push({ name: `field_${list.length + 1}`, selector: '', mode: 'text', attr: '' });
      rerenderSelf();
    });
    const feBody = feHost.querySelector('[data-fe-body]');
    if (!list.length) {
      feBody.innerHTML = '<div class="insp-hint-box">暂无字段，点击「+ 添加字段」配置每张卡片的提取项。</div>';
    } else {
      list.forEach((f, fIdx) => {
        const row = document.createElement('div');
        row.className = 'insp-ex-card';
        row.innerHTML = `
          <div class="insp-ex-top">
            <input class="input" style="flex:1;" data-fk="name" value="${escapeHtml(f.name || '')}" placeholder="字段名" />
            <button type="button" class="icon-btn danger" data-fact="del" title="删除字段">${SVG.trash}</button>
          </div>
          <input class="input mono" data-fk="selector" value="${escapeHtml(f.selector || '')}" placeholder="相对定位，如 .title" />
          <div class="insp-grid-2">
            <select class="input" data-fk="mode">
              <option value="text" ${(f.mode || 'text') === 'text' ? 'selected' : ''}>文本</option>
              <option value="attr" ${f.mode === 'attr' ? 'selected' : ''}>属性</option>
              <option value="href" ${f.mode === 'href' ? 'selected' : ''}>链接</option>
              <option value="src" ${f.mode === 'src' ? 'selected' : ''}>图片</option>
              <option value="html" ${f.mode === 'html' ? 'selected' : ''}>HTML</option>
            </select>
            <input class="input" data-fk="attr" value="${escapeHtml(f.attr || '')}" placeholder="属性名" ${f.mode === 'attr' ? '' : 'disabled'} />
          </div>
        `;
        row.querySelector('[data-fk="name"]').addEventListener('input', e => { f.name = e.target.value; markDirty(true); onSummaryChanged?.(idx); });
        row.querySelector('[data-fk="selector"]').addEventListener('input', e => { f.selector = e.target.value; markDirty(true); });
        row.querySelector('[data-fk="mode"]').addEventListener('change', e => { f.mode = e.target.value; rerenderSelf(); });
        row.querySelector('[data-fk="attr"]').addEventListener('input', e => { f.attr = e.target.value; markDirty(true); });
        row.querySelector('[data-fact="del"]').addEventListener('click', () => { list.splice(fIdx, 1); rerenderSelf(); });
        feBody.appendChild(row);
      });
    }
  }

  // upload_file 文件选择 / 清空
  const upPickBtn = host.querySelector('#insp-upload-pick-btn');
  const upFileInput = host.querySelector('#insp-upload-file-input');
  if (upPickBtn && upFileInput) {
    upPickBtn.addEventListener('click', () => {
      upFileInput.value = '';
      upFileInput.click();
    });
    upFileInput.addEventListener('change', async () => {
      const pickedFiles = Array.from(upFileInput.files || []);
      if (!pickedFiles.length) return;
      const totalBytes = pickedFiles.reduce((acc, f) => acc + (f.size || 0), 0);
      if (totalBytes > 20 * 1024 * 1024) {
        showToast('单次内置上传文件总大小不能超过 20MB，大文件请改填本机文件路径', true);
        return;
      }
      try {
        const readAsBase64 = (file) => new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const res = String(reader.result || '');
            const idxComma = res.indexOf(',');
            resolve({
              name: file.name,
              mimeType: file.type || 'application/octet-stream',
              base64: idxComma >= 0 ? res.slice(idxComma + 1) : res,
            });
          };
          reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
          reader.readAsDataURL(file);
        });
        const encoded = await Promise.all(pickedFiles.map(readAsBase64));
        if (encoded.length === 1) {
          s.fileName = encoded[0].name;
          s.fileMime = encoded[0].mimeType;
          s.fileBase64 = encoded[0].base64;
          delete s.files;
        } else {
          s.files = encoded;
          s.fileName = encoded.map(f => f.name).join('、');
          delete s.fileBase64;
          delete s.fileMime;
        }
        markDirty(true);
        onSummaryChanged?.(idx);
        rerenderSelf();
        showToast(`已载入 ${encoded.length} 个上传文件`);
      } catch (err) {
        showToast(`读取上传文件失败：${err.message}`, true);
      }
    });
  }
  host.querySelector('#insp-upload-clear-btn')?.addEventListener('click', () => {
    delete s.files;
    s.fileBase64 = '';
    s.fileName = '';
    s.fileMime = '';
    markDirty(true);
    onSummaryChanged?.(idx);
    rerenderSelf();
  });

  // drag_drop 目标元素捕获
  host.querySelector('[data-act="pick-drag-target"]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const picked = await triggerRemotePickElement({ url: getFlowPrimaryUrl(store.currentRule), elementName: '拖拽目标元素' });
      const sel = (picked.selectors || [])[0] || '';
      if (sel) {
        s.targetSelector = sel;
        delete s.targetElementId;
        rerenderSelf();
        showToast(`已捕获拖拽目标：${sel}`);
      }
    } catch (err) {
      showToast(`捕获未完成：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  // 元素下拉选择 / 捕获 / 高亮 / 手动定位
  const elSelect = host.querySelector('[data-k="elementId"]');
  if (elSelect) {
    elSelect.addEventListener('change', () => {
      const eid = elSelect.value;
      if (eid) {
        const picked = store.elements.find(e => e.id === eid);
        s.elementId = eid;
        if (picked?.selectors?.length) {
          s.selectors = [...picked.selectors];
          delete s.selector;
        }
        if (picked?.attrRules) s.attrRules = JSON.parse(JSON.stringify(picked.attrRules));
        else delete s.attrRules;
        if (picked?.frameUrl) s.frameUrl = picked.frameUrl;
        else delete s.frameUrl;
        if (picked?.frameName) s.frameName = picked.frameName;
        else delete s.frameName;
        if (picked?.framePath) s.framePath = picked.framePath;
        else delete s.framePath;
        if (s.type === 'extract' && picked) {
          if (!s.name || s.name === 'field') s.name = picked.name;
          if (picked.mode) s.mode = picked.mode;
          if (picked.attr) s.attr = picked.attr;
        }
        store.openManualDrawers.delete(drawerKey);
      } else {
        delete s.elementId;
      }
      rerenderSelf();
    });
  }

  host.querySelector('[data-act="unlink-missing-el"]')?.addEventListener('click', () => {
    delete s.elementId;
    rerenderSelf();
    showToast('已解除失效元素关联，保留当前定位表达式');
  });

  host.querySelector('[data-act="repick"]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const linked = s.elementId ? store.elements.find(x => x.id === s.elementId) : null;
      const targetUrl = (linked && linked.url) || getFlowPrimaryUrl(store.currentRule);
      const picked = await triggerRemotePickElement({
        url: targetUrl,
        elementName: (linked && linked.name) || s.name || s.label || `${stepLabel(s.type)}_步骤${idx + 1}`,
      });
      s.selectors = picked.selectors || [];
      delete s.selector;
      if (linked) {
        await api('POST', '/bridge/elements', {
          ...linked,
          selectors: s.selectors,
          attrRules: picked.attrRules || linked.attrRules || null,
          thumbnail: picked.thumbnail || linked.thumbnail || '',
          pageTitle: picked.pageTitle || linked.pageTitle || '',
          url: picked.url || linked.url,
          domain: picked.domain || linked.domain,
          frameUrl: picked.frameUrl ?? linked.frameUrl ?? '',
          frameName: picked.frameName ?? linked.frameName ?? '',
          framePath: picked.framePath ?? linked.framePath ?? '',
          sampleText: picked.sampleText || linked.sampleText,
        });
        if (picked.frameUrl) s.frameUrl = picked.frameUrl; else delete s.frameUrl;
        if (picked.frameName) s.frameName = picked.frameName; else delete s.frameName;
        if (picked.framePath) s.framePath = picked.framePath; else delete s.framePath;
        showToast(`已重捕并更新元素「${linked.name}」`);
      } else {
        const savedEl = (await api('POST', '/bridge/elements', {
          name: picked.name || s.name || s.label || `${store.currentRule.name || '流程'}_步骤${idx + 1}`,
          pageTitle: picked.pageTitle || '',
          url: picked.url || targetUrl,
          domain: picked.domain || '',
          frameUrl: picked.frameUrl || '',
          frameName: picked.frameName || '',
          framePath: picked.framePath || '',
          selectors: s.selectors,
          attrRules: picked.attrRules || null,
          thumbnail: picked.thumbnail || '',
          mode: picked.mode || s.mode || 'text',
          attr: picked.attr || s.attr || '',
          sampleText: picked.sampleText || '',
        })).element;
        s.elementId = savedEl.id;
        if (picked.frameUrl) s.frameUrl = picked.frameUrl; else delete s.frameUrl;
        if (picked.frameName) s.frameName = picked.frameName; else delete s.frameName;
        if (picked.framePath) s.framePath = picked.framePath; else delete s.framePath;
        if (s.type === 'extract' && (!s.name || s.name === 'field')) s.name = savedEl.name;
        showToast(`已捕获并保存元素「${savedEl.name}」`);
      }
      markDirty(true);
      await store.refreshAll();
      onStepsChanged?.();
    } catch (err) {
      showToast(`捕获未完成：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  host.querySelector('[data-act="verify-el"]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const linked = s.elementId ? store.elements.find(x => x.id === s.elementId) : null;
    const targetSels = (linked && linked.selectors?.length) ? linked.selectors : (s.selectors || []);
    if (!targetSels.length) return;
    btn.disabled = true;
    try {
      const res = await triggerRemoteHighlightElement({
        url: (linked && linked.url) || getFlowPrimaryUrl(store.currentRule),
        selectors: targetSels,
        attrRules: (linked && linked.attrRules) || s.attrRules || null,
        frameUrl: (linked && linked.frameUrl) || s.frameUrl || '',
        frameName: (linked && linked.frameName) || s.frameName || '',
      });
      if (res.ok && res.data) showToast(`高亮校验通过：命中 ${res.data.matchedCount} 个（${res.data.usedSelector}）`);
      else showToast(`校验未命中：${res.error || '当前打开页面未找到该元素'}`, true);
    } catch (err) {
      showToast(`校验失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  host.querySelector('[data-act="toggle-manual"]')?.addEventListener('click', () => {
    if (store.openManualDrawers.has(drawerKey)) store.openManualDrawers.delete(drawerKey);
    else store.openManualDrawers.add(drawerKey);
    renderStepInspector({ onStepsChanged, onSummaryChanged, onRunSingle, onRunFromHere });
  });

  host.querySelector('[data-act="save-el"]')?.addEventListener('click', async () => {
    const curSels = Array.isArray(s.selectors) && s.selectors.length ? s.selectors : (s.selector ? [s.selector] : []);
    if (!curSels.length) return;
    try {
      const savedEl = (await api('POST', '/bridge/elements', {
        name: s.name || s.label || `${store.currentRule.name || '流程'}_步骤${idx + 1}`,
        url: getFlowPrimaryUrl(store.currentRule),
        selectors: curSels,
        mode: s.mode || 'text',
        attr: s.attr || '',
      })).element;
      s.elementId = savedEl.id;
      store.openManualDrawers.delete(drawerKey);
      markDirty(true);
      await store.refreshAll();
      onStepsChanged?.();
      showToast(`已保存为元素「${savedEl.name}」并绑定到当前步骤`);
    } catch (err) {
      showToast(`保存元素失败：${err.message}`, true);
    }
  });

  host.querySelector('[data-act="pick-next"]')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const picked = await triggerRemotePickElement({ url: getFlowPrimaryUrl(store.currentRule), elementName: '下一页按钮' });
      const sel = (picked.selectors || [])[0] || '';
      if (sel) {
        s.nextSelector = sel;
        rerenderSelf();
        showToast(`已捕获下一页按钮：${sel}`);
      }
    } catch (err) {
      showToast(`捕获未完成：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  const syncManualSels = () => {
    const p = (host.querySelector('[data-k="primarySel"]')?.value || '').trim();
    const bEl = host.querySelector('[data-k="backupSels"]');
    const backups = bEl ? bEl.value.split('\n').map(x => x.trim()).filter(Boolean) : [];
    s.selectors = p ? [p, ...backups] : backups;
    delete s.selector;
    delete s.elementId;
    markDirty(true);
    onSummaryChanged?.(idx);
  };
  host.querySelector('[data-k="primarySel"]')?.addEventListener('input', syncManualSels);
  host.querySelector('[data-k="backupSels"]')?.addEventListener('input', syncManualSels);
}
