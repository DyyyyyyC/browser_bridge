import {
  $, SVG, api, escapeHtml, getApiToken, getFlowPrimaryUrl, isSafeImageDataUrl, markDirty, modeLabel,
  setupInlineTitle, showConfirm, showToast, stepLabel, store, t, formatFriendlyError,
} from './state.js';
import { getStepCategory, renderStepInspector } from './step_inspector.js';
import { renderRuleList } from './flows.js';

let dragState = null; // { kind: 'palette', stepType } | { kind: 'node', list, index, stepObj }
let activeCommandPopover = null;

function clearDropLines() {
  document.querySelectorAll('.drop-before, .drop-after, .drop-tail, .drop-inside').forEach(el => {
    el.classList.remove('drop-before', 'drop-after', 'drop-tail', 'drop-inside');
  });
  if (!activeCommandPopover) {
    document.querySelectorAll('.step-inserter.active').forEach(el => el.classList.remove('active'));
  }
}

function clearDragIndicators() {
  clearDropLines();
  document.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
}

function isDescendantList(stepObj, targetList) {
  if (!stepObj || typeof stepObj !== 'object') return false;
  for (const k of ['thenSteps', 'elseSteps', 'steps']) {
    const arr = stepObj[k];
    if (arr === targetList) return true;
    if (Array.isArray(arr) && arr.some(child => isDescendantList(child, targetList))) return true;
  }
  return false;
}

function canDropInto(targetList) {
  if (!dragState) return false;
  if (dragState.kind === 'node' && isDescendantList(dragState.stepObj, targetList)) return false;
  return true;
}

function getNearestBrowserVar(steps, beforeIdx) {
  if (!Array.isArray(steps)) return '';
  const limit = Math.min(beforeIdx, steps.length);
  for (let i = limit - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if ((st?.type === 'open_page' || st?.type === 'attach_page') && st.outputVar) {
      return String(st.outputVar).trim();
    }
  }
  return '';
}

const BROWSER_BOUND_TYPES = new Set([
  'goto', 'reload', 'go_back', 'go_forward', 'wait_page_load', 'close_tab', 'get_page_info',
  'click', 'input', 'select', 'set_checkbox', 'date', 'hover', 'drag_drop', 'upload_file', 'press', 'scroll', 'set_attribute', 'get_bounding',
  'extract', 'for_each', 'get_element', 'get_elements', 'get_related_element', 'loop_elements',
  'wait_for', 'wait_hidden', 'eval_js', 'get_cookie', 'set_cookie', 'listen_network', 'screenshot', 'handle_dialog',
]);

function createStepsForInsert(stepType, targetList = null, insertIdx = 0) {
  const autoBrowser = (targetList && BROWSER_BOUND_TYPES.has(stepType))
    ? getNearestBrowserVar(targetList, insertIdx)
    : '';
  const make = (tp) => {
    const obj = defaultStep(tp);
    if (autoBrowser && BROWSER_BOUND_TYPES.has(tp)) obj.browserVar = autoBrowser;
    return obj;
  };
  if (stepType === 'if_block') return [make('if_block'), defaultStep('end_if')];
  if (stepType === 'loop_times' || stepType === 'loop_list' || stepType === 'loop_dict' || stepType === 'loop_elements' || stepType === 'loop_while') {
    return [make(stepType), defaultStep('end_loop')];
  }
  if (stepType === 'try_block') {
    return [defaultStep('try_block'), defaultStep('catch_block'), defaultStep('end_try')];
  }
  return [make(stepType)];
}

const STEP_CLIPBOARD_KEY = 'bb_step_clipboard_v1';

function getBlockFoldKey(step, idx) {
  return (step && step.stepId) ? String(step.stepId) : `idx_${idx}`;
}

function computeBlockRanges(steps) {
  const ranges = new Map();
  const stack = []; // { idx, kind: 'if'|'try'|'loop' }
  const closeTop = (endExclusive) => {
    const top = stack.pop();
    if (top && endExclusive > top.idx + 1) {
      ranges.set(top.idx, { endExclusive, hiddenCount: endExclusive - top.idx - 1 });
    }
  };
  for (let i = 0; i < steps.length; i += 1) {
    const tp = steps[i]?.type;
    if (tp === 'if_block') {
      stack.push({ idx: i, kind: 'if' });
    } else if (tp === 'else_if_block' || tp === 'else_block') {
      if (stack.length && stack[stack.length - 1].kind === 'if') closeTop(i);
      stack.push({ idx: i, kind: 'if' });
    } else if (tp === 'end_if') {
      if (stack.length && stack[stack.length - 1].kind === 'if') closeTop(i);
    } else if (tp === 'try_block') {
      stack.push({ idx: i, kind: 'try' });
    } else if (tp === 'catch_block' || tp === 'finally_block') {
      if (stack.length && stack[stack.length - 1].kind === 'try') closeTop(i);
      stack.push({ idx: i, kind: 'try' });
    } else if (tp === 'end_try') {
      if (stack.length && stack[stack.length - 1].kind === 'try') closeTop(i);
    } else if (tp === 'loop_times' || tp === 'loop_list' || tp === 'loop_dict' || tp === 'loop_elements' || tp === 'loop_while') {
      stack.push({ idx: i, kind: 'loop' });
    } else if (tp === 'end_loop') {
      if (stack.length && stack[stack.length - 1].kind === 'loop') closeTop(i);
    }
  }
  return ranges;
}

function getSelectedStepIndicesSorted() {
  const steps = store.currentRule?.payload?.steps || [];
  const valid = new Set();
  for (const i of (store.selectedStepIndices || [])) {
    if (Number.isInteger(i) && i >= 0 && i < steps.length) valid.add(i);
  }
  if (!valid.size && store.selectedStepIndex >= 0 && store.selectedStepIndex < steps.length) {
    valid.add(store.selectedStepIndex);
  }
  return Array.from(valid).sort((a, b) => a - b);
}

function syncStepSelectionUI() {
  const indices = getSelectedStepIndicesSorted();
  const selSet = new Set(indices);
  const isMulti = indices.length > 1;
  document.querySelectorAll('#steps-container .step-row').forEach(el => {
    const idx = Number(el.dataset.stepIdx);
    el.classList.toggle('selected', idx === store.selectedStepIndex);
    el.classList.toggle('multi-selected', isMulti && selSet.has(idx));
  });
  const batchBar = $('step-batch-bar');
  const countEl = $('step-batch-count');
  if (batchBar) {
    batchBar.hidden = indices.length < 2;
    if (countEl) countEl.textContent = `已选 ${indices.length} 步`;
  }
}

function selectStep(idx, { ctrl = false, shift = false } = {}) {
  const steps = store.currentRule?.payload?.steps || [];
  if (idx < 0 || idx >= steps.length) {
    store.selectedStepIndex = -1;
    store.selectedStepIndices.clear();
  } else if (shift && store.selectedStepIndex >= 0 && store.selectedStepIndex < steps.length) {
    const lo = Math.min(store.selectedStepIndex, idx);
    const hi = Math.max(store.selectedStepIndex, idx);
    store.selectedStepIndices.clear();
    for (let k = lo; k <= hi; k += 1) store.selectedStepIndices.add(k);
  } else if (ctrl) {
    if (store.selectedStepIndices.size === 0 && store.selectedStepIndex >= 0 && store.selectedStepIndex < steps.length) {
      store.selectedStepIndices.add(store.selectedStepIndex);
    }
    if (store.selectedStepIndices.has(idx)) {
      store.selectedStepIndices.delete(idx);
      if (store.selectedStepIndex === idx) {
        const rest = Array.from(store.selectedStepIndices).sort((a, b) => a - b);
        store.selectedStepIndex = rest.length ? rest[rest.length - 1] : -1;
      }
    } else {
      store.selectedStepIndices.add(idx);
      store.selectedStepIndex = idx;
    }
  } else {
    if (store.selectedStepIndex !== idx) {
      store.stepConfigTab = 'general';
    }
    store.selectedStepIndex = idx;
    store.selectedStepIndices.clear();
    store.selectedStepIndices.add(idx);
  }
  syncStepSelectionUI();
  renderActiveStepInspector();
}

function readStepClipboard() {
  try {
    const raw = localStorage.getItem(STEP_CLIPBOARD_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(x => x && typeof x === 'object' && x.type) : [];
  } catch {
    return [];
  }
}

function copySelectedSteps({ silent = false } = {}) {
  const steps = store.currentRule?.payload?.steps || [];
  const indices = getSelectedStepIndicesSorted();
  if (!indices.length) {
    if (!silent) showToast('请先选中要复制的步骤', true);
    return 0;
  }
  const copied = indices.map(i => {
    const c = JSON.parse(JSON.stringify(steps[i]));
    delete c.stepId;
    return c;
  });
  try {
    localStorage.setItem(STEP_CLIPBOARD_KEY, JSON.stringify(copied));
  } catch { /* ignore quota */ }
  if (!silent) showToast(`已复制 ${copied.length} 个步骤（支持跨流程 Ctrl+V 粘贴）`);
  return copied.length;
}

function pasteStepsFromClipboard() {
  const steps = store.currentRule?.payload?.steps;
  if (!Array.isArray(steps)) return;
  const clip = readStepClipboard();
  if (!clip.length) {
    showToast('剪贴板中没有可粘贴的步骤，请先选中步骤按 Ctrl+C 复制', true);
    return;
  }
  pushUndoSnapshot();
  const indices = getSelectedStepIndicesSorted();
  const insertAt = indices.length ? (indices[indices.length - 1] + 1) : steps.length;
  const cloned = clip.map(item => {
    const c = JSON.parse(JSON.stringify(item));
    delete c.stepId;
    return c;
  });
  steps.splice(insertAt, 0, ...cloned);
  store.selectedStepIndices.clear();
  for (let k = 0; k < cloned.length; k += 1) {
    store.selectedStepIndices.add(insertAt + k);
  }
  store.selectedStepIndex = insertAt;
  store.lastRunDiagnostics = null;
  markDirty(true);
  renderStepsEditor();
  showToast(`已粘贴 ${cloned.length} 个步骤`);
}

async function deleteSelectedSteps({ skipConfirm = false } = {}) {
  const steps = store.currentRule?.payload?.steps;
  if (!Array.isArray(steps)) return;
  const indices = getSelectedStepIndicesSorted();
  if (!indices.length) return;
  if (!skipConfirm && indices.length > 1) {
    const ok = await showConfirm({
      title: '批量删除步骤',
      message: `确定删除已选中的 ${indices.length} 个步骤吗？（删除后可按 Ctrl+Z 撤销）`,
      confirmText: '确认删除',
      danger: true,
    });
    if (!ok) return;
  }
  pushUndoSnapshot();
  for (let k = indices.length - 1; k >= 0; k -= 1) {
    steps.splice(indices[k], 1);
  }
  const nextIdx = steps.length ? Math.min(indices[0], steps.length - 1) : -1;
  store.selectedStepIndex = nextIdx;
  store.selectedStepIndices.clear();
  if (nextIdx >= 0) store.selectedStepIndices.add(nextIdx);
  store.lastRunDiagnostics = null;
  markDirty(true);
  renderStepsEditor();
  showToast(`已删除 ${indices.length} 个步骤`);
}

function toggleDisableSelectedSteps() {
  const steps = store.currentRule?.payload?.steps;
  if (!Array.isArray(steps)) return;
  const indices = getSelectedStepIndicesSorted();
  if (!indices.length) return;
  const shouldDisable = indices.some(i => !steps[i].disabled);
  pushUndoSnapshot();
  for (const i of indices) {
    if (shouldDisable) steps[i].disabled = true;
    else delete steps[i].disabled;
  }
  markDirty(true);
  renderStepsEditor();
  showToast(shouldDisable ? `已禁用 ${indices.length} 个步骤` : `已启用 ${indices.length} 个步骤`);
}

function renderActiveStepInspector() {
  renderStepInspector({
    onStepsChanged: () => renderStepsEditor(),
    onSummaryChanged: (idx) => updateStepRowSummary(idx),
    onRunSingle: (idx, stepObj, btnEl) => void runSingleStep(idx, stepObj, btnEl),
    onRunFromHere: (idx, btnEl) => void runFromStep(idx, btnEl),
  });
}

function updateUndoButtons() {
  const uBtn = $('btn-undo');
  const rBtn = $('btn-redo');
  if (uBtn) uBtn.disabled = !store.undoStack.length;
  if (rBtn) rBtn.disabled = !store.redoStack.length;
}

export function pushUndoSnapshot() {
  if (!store.currentRule) return;
  const snap = JSON.stringify({
    steps: store.currentRule.payload?.steps || [],
    flowVars: store.flowVars || [],
    selectedStepIndex: store.selectedStepIndex,
  });
  if (store.undoStack.length && store.undoStack[store.undoStack.length - 1] === snap) return;
  store.undoStack.push(snap);
  if (store.undoStack.length > 50) store.undoStack.shift();
  store.redoStack = [];
  updateUndoButtons();
}

export function undoFlowEdit() {
  if (!store.currentRule || !store.undoStack.length) return;
  const curSnap = JSON.stringify({
    steps: store.currentRule.payload?.steps || [],
    flowVars: store.flowVars || [],
    selectedStepIndex: store.selectedStepIndex,
  });
  store.redoStack.push(curSnap);
  const prev = JSON.parse(store.undoStack.pop());
  store.currentRule.payload.steps = prev.steps || [];
  store.flowVars = prev.flowVars || [];
  store.selectedStepIndex = prev.selectedStepIndex ?? -1;
  store.lastRunDiagnostics = null;
  markDirty(true);
  updateUndoButtons();
  renderFlowVars();
  renderStepsEditor();
  showToast('已撤销上一步编辑');
}

export function redoFlowEdit() {
  if (!store.currentRule || !store.redoStack.length) return;
  const curSnap = JSON.stringify({
    steps: store.currentRule.payload?.steps || [],
    flowVars: store.flowVars || [],
    selectedStepIndex: store.selectedStepIndex,
  });
  store.undoStack.push(curSnap);
  const next = JSON.parse(store.redoStack.pop());
  store.currentRule.payload.steps = next.steps || [];
  store.flowVars = next.flowVars || [];
  store.selectedStepIndex = next.selectedStepIndex ?? -1;
  store.lastRunDiagnostics = null;
  markDirty(true);
  updateUndoButtons();
  renderFlowVars();
  renderStepsEditor();
  showToast('已重做编辑');
}

export function deleteSelectedStep() {
  const steps = store.currentRule?.payload?.steps;
  const idx = store.selectedStepIndex;
  if (!Array.isArray(steps) || idx < 0 || idx >= steps.length) return;
  pushUndoSnapshot();
  steps.splice(idx, 1);
  store.selectedStepIndex = steps.length ? Math.min(idx, steps.length - 1) : -1;
  store.lastRunDiagnostics = null;
  markDirty(true);
  renderStepsEditor();
}

export function duplicateSelectedStep() {
  const steps = store.currentRule?.payload?.steps;
  const idx = store.selectedStepIndex;
  if (!Array.isArray(steps) || idx < 0 || idx >= steps.length) return;
  pushUndoSnapshot();
  steps.splice(idx + 1, 0, JSON.parse(JSON.stringify(steps[idx])));
  store.selectedStepIndex = idx + 1;
  store.lastRunDiagnostics = null;
  markDirty(true);
  renderStepsEditor();
}

export function selectRelativeStep(delta) {
  const steps = store.currentRule?.payload?.steps;
  if (!Array.isArray(steps) || !steps.length) return;
  const cur = store.selectedStepIndex < 0 ? 0 : store.selectedStepIndex;
  const next = Math.max(0, Math.min(steps.length - 1, cur + delta));
  selectStep(next);
  document.querySelector(`.step-row[data-step-idx="${next}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

export function validateFlow(steps) {
  const errors = new Map();
  const warnings = new Map();
  const addErr = (idx, msg) => {
    if (!errors.has(idx)) errors.set(idx, []);
    errors.get(idx).push(msg);
  };
  const addWarn = (idx, msg) => {
    if (!warnings.has(idx)) warnings.set(idx, []);
    warnings.get(idx).push(msg);
  };
  const list = Array.isArray(steps) ? steps : [];
  const stack = [];
  const elIds = new Set((store.elements || []).map(e => e.id));

  for (let i = 0; i < list.length; i += 1) {
    const s = list[i] || {};
    const tp = s.type;
    if (tp === 'if_block') stack.push({ kind: 'if', idx: i, seenElse: false });
    else if (tp === 'else_if_block') {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'if') addErr(i, 'Else IF 缺少配对的 IF');
      else if (top.seenElse) addErr(i, 'Else IF 不能放在 Else 之后');
    } else if (tp === 'else_block') {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'if') addErr(i, 'Else 缺少配对的 IF');
      else if (top.seenElse) addErr(i, '重复的 Else 分支');
      else top.seenElse = true;
    } else if (tp === 'end_if') {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'if') addErr(i, 'End IF 缺少配对的 IF');
      else stack.pop();
    } else if (tp === 'loop_times' || tp === 'loop_list' || tp === 'loop_dict' || tp === 'loop_elements' || tp === 'loop_while') {
      stack.push({ kind: 'loop', idx: i });
    } else if (tp === 'end_loop') {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'loop') addErr(i, '「结束循环」缺少配对的循环开始');
      else stack.pop();
    } else if (tp === 'try_block') {
      stack.push({ kind: 'try', idx: i, seenCatch: false, seenFinally: false });
    } else if (tp === 'catch_block') {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'try') addErr(i, 'Catch 缺少配对的 Try');
      else if (top.seenFinally) addErr(i, 'Catch 不能位于 Finally 之后');
      else if (top.seenCatch) addErr(i, '重复的 Catch 分支');
      else top.seenCatch = true;
    } else if (tp === 'finally_block') {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'try') addErr(i, 'Finally 缺少配对的 Try');
      else if (top.seenFinally) addErr(i, '重复的 Finally 分支');
      else top.seenFinally = true;
    } else if (tp === 'end_try') {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== 'try') addErr(i, 'End Try 缺少配对的 Try');
      else stack.pop();
    } else if (tp === 'break_loop' || tp === 'continue_loop') {
      if (!stack.some(f => f.kind === 'loop')) {
        addErr(i, `${stepLabel(tp)} 必须放在循环体内部`);
      }
    }

    if (s.disabled) continue;
    if ((tp === 'open_page' || tp === 'goto') && !String(s.url || '').trim()) {
      addErr(i, '缺少目标网址 (URL)');
    } else if (tp === 'set_var' && !String(s.name || '').trim()) {
      addErr(i, '缺少变量名称');
    } else if (tp === 'loop_times' && !String(s.count ?? '').trim() && !String(s.stop ?? '').trim()) {
      addErr(i, '缺少循环次数或结束值');
    } else if (tp === 'loop_list' && !String(s.listVar || '').trim()) {
      addErr(i, '缺少要遍历的列表变量');
    } else if (tp === 'loop_dict' && !String(s.dictVar || '').trim()) {
      addErr(i, '缺少要遍历的字典变量');
    } else if (tp === 'call_flow' && !String(s.flowId || '').trim()) {
      addErr(i, '未选择要调用的子流程');
    } else if (tp === 'eval_js' && !String(s.code || '').trim()) {
      addErr(i, '缺少 JS 脚本代码');
    } else if (tp === 'set_cookie') {
      if ((s.cookieMode || 'single') === 'json') {
        const raw = String(s.cookieJson || '').trim();
        if (!raw) {
          addErr(i, '请上传或填写 Cookie JSON 内容');
        } else if (!raw.includes('{{')) {
          try {
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') {
              addErr(i, 'Cookie JSON 必须是数组或键值对象');
            } else if (!Array.isArray(parsed) && !Array.isArray(parsed.cookies)
              && (parsed.raw_cookies_exported === false || typeof parsed.encrypted === 'string')) {
              addErr(i, '检测到加密元数据清单而非明文 Cookie JSON，请上传标准 Cookie 文件');
            }
          } catch {
            addErr(i, 'Cookie JSON 格式无效，请检查语法');
          }
        }
      } else if (!String(s.cookieName || '').trim()) {
        addErr(i, '缺少 Cookie 名称');
      }
    } else if (tp === 'date' && !String(s.value || '').trim() && !String(s.preset || '').trim()) {
      addErr(i, '请填写目标日期或选择快捷预设');
    } else if (tp === 'select' && (s.matchMode || 'contains') !== 'index' && !String(s.value || '').trim()) {
      addErr(i, '请填写要选择的下拉选项');
    } else if (tp === 'set_attribute' && !String(s.attrName || '').trim()) {
      addErr(i, '请填写要操作的属性名');
    } else if (tp === 'upload_file' && !String(s.filePath || '').trim() && !String(s.fileBase64 || '').trim() && !(Array.isArray(s.filePaths) && s.filePaths.length) && !(Array.isArray(s.files) && s.files.length)) {
      addErr(i, '请选择上传文件或填写本地文件路径');
    } else if (tp === 'http_request' && !String(s.url || '').trim()) {
      addErr(i, '缺少 HTTP 请求地址 (URL)');
    } else if (tp === 'extract' && s.mode === 'attr' && !String(s.attr || '').trim()) {
      addErr(i, '自定义属性模式缺少属性名');
    }
    if (['extract', 'for_each', 'get_element', 'get_elements', 'get_related_element', 'get_bounding'].includes(tp) && !String(s.name || '').trim()) {
      addErr(i, '请填写结果保存变量名');
    }
    const mustHaveElement = [
      'click', 'input', 'select', 'set_checkbox', 'date', 'hover', 'drag_drop', 'upload_file',
      'set_attribute', 'get_bounding', 'extract', 'for_each', 'get_element', 'get_elements',
      'get_related_element', 'loop_elements', 'wait_for', 'wait_hidden',
    ].includes(tp)
      || (tp === 'scroll' && (s.scrollMode === 'element' || String(s.scrollMode || '').startsWith('container_')))
      || (tp === 'screenshot' && s.captureScope === 'element')
      || ((tp === 'if_block' || tp === 'else_if_block' || tp === 'loop_while') && s.targetType === 'element');
    if (mustHaveElement) {
      const hasVar = s.elementSource === 'var' && Boolean(String(s.elementVar || '').trim());
      const hasSels = (Array.isArray(s.selectors) && s.selectors.some(x => String(x || '').trim()))
        || Boolean(String(s.selector || '').trim())
        || Boolean(String(s.containerSelector || '').trim())
        || (Array.isArray(s.containerSelectors) && s.containerSelectors.some(x => String(x || '').trim()));
      const hasAttrRules = Boolean(s.attrRules && Array.isArray(s.attrRules.attrs) && s.attrRules.attrs.some(a => a && a.enabled));
      if (!hasVar && !s.elementId && !s.containerElementId && !hasSels && !hasAttrRules) {
        addErr(i, '未绑定目标元素，请从元素库选择或点击捕获');
      }
    }
    if (s.elementSource !== 'var' && s.elementId && !elIds.has(s.elementId)) {
      addWarn(i, '关联的元素已从元素库删除，建议解除关联或重新捕获');
    }
  }
  for (const unclosed of stack) {
    const msg = unclosed.kind === 'if' ? 'IF 缺少闭合的 End IF'
      : (unclosed.kind === 'try' ? 'Try 缺少闭合的 End Try' : '循环缺少闭合的「结束循环」');
    addErr(unclosed.idx, msg);
  }
  let firstErrorIdx = -1;
  let firstErrorMsg = '';
  for (const [k, arr] of errors.entries()) {
    if (firstErrorIdx < 0 || k < firstErrorIdx) {
      firstErrorIdx = k;
      firstErrorMsg = arr[0];
    }
  }
  return { errors, warnings, firstErrorIdx, firstErrorMsg };
}

function commitDrop(targetList, insertIndex) {
  if (!dragState || !canDropInto(targetList)) return;
  const state = dragState;
  dragState = null;
  clearDragIndicators();
  let newSelectedIdx = store.selectedStepIndex;
  let newSelectedSet = null;
  if (state.kind === 'palette') {
    pushUndoSnapshot();
    const added = createStepsForInsert(state.stepType, targetList, insertIndex);
    targetList.splice(insertIndex, 0, ...added);
    newSelectedIdx = insertIndex;
    newSelectedSet = new Set([insertIndex]);
    store.stepConfigTab = 'general';
  } else if (state.kind === 'node') {
    const fromList = state.list;
    const fromIdx = state.index;
    const selIndices = getSelectedStepIndicesSorted();
    const isGroupDrag = fromList === targetList && selIndices.length > 1 && selIndices.includes(fromIdx);
    if (isGroupDrag) {
      const shiftBefore = selIndices.filter(i => i < insertIndex).length;
      const movedItems = selIndices.map(i => fromList[i]).filter(Boolean);
      if (!movedItems.length) return;
      pushUndoSnapshot();
      for (let k = selIndices.length - 1; k >= 0; k -= 1) {
        fromList.splice(selIndices[k], 1);
      }
      const finalIdx = Math.max(0, Math.min(targetList.length, insertIndex - shiftBefore));
      targetList.splice(finalIdx, 0, ...movedItems);
      newSelectedIdx = finalIdx;
      newSelectedSet = new Set();
      for (let k = 0; k < movedItems.length; k += 1) newSelectedSet.add(finalIdx + k);
    } else {
      pushUndoSnapshot();
      const [moved] = fromList.splice(fromIdx, 1);
      if (!moved) return;
      let toIdx = insertIndex;
      if (fromList === targetList && fromIdx < toIdx) toIdx -= 1;
      const finalIdx = Math.max(0, Math.min(targetList.length, toIdx));
      targetList.splice(finalIdx, 0, moved);
      newSelectedIdx = finalIdx;
      newSelectedSet = new Set([finalIdx]);
    }
  }
  store.selectedStepIndex = newSelectedIdx;
  store.selectedStepIndices.clear();
  if (newSelectedSet) {
    for (const i of newSelectedSet) store.selectedStepIndices.add(i);
  } else if (newSelectedIdx >= 0) {
    store.selectedStepIndices.add(newSelectedIdx);
  }
  store.lastRunDiagnostics = null;
  store.lastRunSummary = null;
  markDirty(true);
  renderStepsEditor();
}

export function setOutputDockOpen(open) {
  store.outputDockOpen = Boolean(open);
  const dock = $('output-dock');
  const body = $('output-dock-body');
  const splitter = $('splitter-bottom');
  const btn = $('btn-toggle-output-dock');
  if (dock) dock.classList.toggle('collapsed', !store.outputDockOpen);
  if (body) body.hidden = !store.outputDockOpen;
  if (splitter) splitter.hidden = !store.outputDockOpen;
  if (btn) btn.textContent = store.outputDockOpen ? '收起' : '展开';
}

export function openRule(rule, { skipHash = false } = {}) {
  store.selectedRuleId = rule.id || null;
  store.currentRule = JSON.parse(JSON.stringify(rule));
  store.currentRule.kind = 'replay';
  if (!store.currentRule.payload) store.currentRule.payload = {};
  if (!Array.isArray(store.currentRule.payload.steps)) store.currentRule.payload.steps = [];
  const rawParams = store.currentRule.payload.params;
  const rawParamTypes = store.currentRule.payload.paramTypes || {};
  store.flowVars = (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams))
    ? Object.entries(rawParams).map(([k, v]) => ({
        key: String(k),
        value: typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''),
        type: String(rawParamTypes[k] || 'str'),
      }))
    : [];
  store.lastRunDiagnostics = null;
  store.lastRunSummary = null;
  store.openManualDrawers.clear();
  store.selectedStepIndices.clear();
  store.collapsedBlocks.clear();
  store.undoStack = [];
  store.redoStack = [];
  updateUndoButtons();
  store.selectedStepIndex = store.currentRule.payload.steps.length ? 0 : -1;
  if (store.selectedStepIndex >= 0) store.selectedStepIndices.add(store.selectedStepIndex);
  store.stepConfigTab = 'general';
  markDirty(!rule.id);

  if ($('run-output-panel')) $('run-output-panel').hidden = true;
  if ($('run-output-empty')) $('run-output-empty').hidden = false;
  if ($('output-view-tabs')) $('output-view-tabs').hidden = true;
  if ($('btn-copy-output')) $('btn-copy-output').hidden = true;
  if ($('run-output-title')) $('run-output-title').textContent = '尚未运行';
  setOutputDockOpen(false);

  if (!skipHash) {
    store.navigate('editor', rule.id || 'new');
  }
  renderEditor();
}

export async function leaveEditorWithGuard(nextView = 'flows') {
  if (store.isDirty) {
    const ok = await showConfirm({
      title: '有未保存的修改',
      message: `当前流程「${store.currentRule?.name || '未命名流程'}」有尚未保存的更改，确定放弃修改并返回吗？`,
      confirmText: '放弃修改并返回',
      danger: true,
    });
    if (!ok) return false;
  }
  markDirty(false);
  store.navigate(nextView);
  return true;
}

export function renderRunBanner() {
  const banner = $('run-status-banner');
  if (!banner) return;
  if (!store.lastRunSummary) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  const cls = !store.lastRunSummary.ok ? 'fail' : (store.lastRunSummary.hasWarnings ? 'warn' : 'ok');
  banner.className = `run-banner ${cls}`;
  $('run-banner-badge').textContent = !store.lastRunSummary.ok ? '运行失败' : (store.lastRunSummary.hasWarnings ? '含警告' : '运行成功');
  $('run-banner-text').textContent = store.lastRunSummary.text || '';
  const jumpFail = $('btn-jump-failed');
  if (jumpFail) {
    jumpFail.hidden = !(store.lastRunSummary.failedTopIndex != null && store.lastRunSummary.failedTopIndex >= 0);
  }
}

function updateVarsBadge() {
  const validCount = store.flowVars.filter(v => String(v.key || '').trim()).length;
  const badgeEl = $('vars-count-badge');
  if (badgeEl) badgeEl.textContent = String(validCount);
}

export function renderFlowVars() {
  const box = $('flow-vars-list');
  updateVarsBadge();
  if (!box) return;
  box.innerHTML = '';
  if (!store.flowVars.length) {
    box.innerHTML = '<div class="var-empty">暂无变量。点击右上角「+ 新建」创建（如 keyword = 卫衣），即可在步骤中写 <code>{{keyword}}</code> 引用。</div>';
    return;
  }
  store.flowVars.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'var-card';
    const tokenText = item.key.trim() ? `{{${item.key.trim()}}}` : '';
    const vType = item.type || 'str';
    const isPwd = vType === 'password';
    row.innerHTML = `
      <div class="var-card-top">
        <input class="input mono" style="flex:1;" data-vk="key" value="${escapeHtml(item.key)}" placeholder="变量名，如 keyword" />
        <select class="input sm" style="width:auto;" data-vk="type" title="变量类型">
          <option value="str" ${vType === 'str' ? 'selected' : ''}>文本</option>
          <option value="int" ${vType === 'int' ? 'selected' : ''}>整数</option>
          <option value="float" ${vType === 'float' ? 'selected' : ''}>小数</option>
          <option value="bool" ${vType === 'bool' ? 'selected' : ''}>布尔</option>
          <option value="list" ${vType === 'list' ? 'selected' : ''}>列表</option>
          <option value="dict" ${vType === 'dict' ? 'selected' : ''}>字典</option>
          <option value="password" ${vType === 'password' ? 'selected' : ''}>密码</option>
        </select>
        <button type="button" class="icon-btn" data-vact="copy" ${tokenText ? '' : 'disabled'} title="复制 ${escapeHtml(tokenText || '引用')}">${SVG.copy}</button>
        <button type="button" class="icon-btn danger" data-vact="del" title="删除变量">${SVG.trash}</button>
      </div>
      <input class="input" type="${isPwd ? 'password' : 'text'}" data-vk="value" value="${escapeHtml(item.value)}" placeholder="${isPwd ? '输入密码（日志自动脱敏）' : '默认值，如 example 或 [1,2,3]'}" />
    `;
    const copyBtn = row.querySelector('[data-vact="copy"]');
    row.querySelector('[data-vk="key"]').addEventListener('input', (e) => {
      store.flowVars[idx].key = e.target.value;
      const k = e.target.value.trim();
      copyBtn.disabled = !k;
      copyBtn.title = k ? `复制 {{${k}}}` : '复制引用';
      syncFlowVarsToPayload();
      markDirty(true);
    });
    row.querySelector('[data-vk="type"]').addEventListener('change', (e) => {
      store.flowVars[idx].type = e.target.value || 'str';
      syncFlowVarsToPayload();
      markDirty(true);
      renderFlowVars();
    });
    row.querySelector('[data-vk="value"]').addEventListener('input', (e) => {
      store.flowVars[idx].value = e.target.value;
      syncFlowVarsToPayload();
      markDirty(true);
    });
    copyBtn.addEventListener('click', async () => {
      const k = store.flowVars[idx].key.trim();
      if (!k) return;
      await navigator.clipboard.writeText(`{{${k}}}`);
      showToast(`已复制 {{${k}}}，可直接粘贴到任意步骤`);
    });
    row.querySelector('[data-vact="del"]').addEventListener('click', () => {
      store.flowVars.splice(idx, 1);
      syncFlowVarsToPayload();
      markDirty(true);
      renderFlowVars();
    });
    box.appendChild(row);
  });
}

function syncFlowVarsToPayload() {
  if (!store.currentRule) return;
  const obj = {};
  const types = {};
  for (const item of store.flowVars) {
    const k = String(item.key || '').trim();
    if (!k) continue;
    const tp = item.type || 'str';
    types[k] = tp;
    if (tp === 'int') obj[k] = item.value === '' ? 0 : parseInt(item.value, 10) || 0;
    else if (tp === 'float') obj[k] = item.value === '' ? 0 : parseFloat(item.value) || 0;
    else if (tp === 'bool') obj[k] = String(item.value).trim().toLowerCase() === 'true' || item.value === '1';
    else if (tp === 'list' || tp === 'dict') {
      try { obj[k] = JSON.parse(item.value); } catch { obj[k] = item.value; }
    } else {
      obj[k] = item.value;
    }
  }
  if (Object.keys(obj).length) {
    store.currentRule.payload.params = obj;
    store.currentRule.payload.paramTypes = types;
  } else {
    delete store.currentRule.payload.params;
    delete store.currentRule.payload.paramTypes;
  }
  updateVarsBadge();
}

export function renderEditor() {
  if (!store.currentRule) return;
  const flowName = store.currentRule.name || '未命名流程';
  $('rule-name').value = flowName;
  if ($('rule-name-display')) $('rule-name-display').textContent = flowName;
  $('rule-desc').value = store.currentRule.description || '';
  if ($('rule-group')) $('rule-group').value = store.currentRule.group || '';
  $('rule-silent-mode').value = store.currentRule.payload.silentMode || '';
  if ($('rule-target-client')) {
    $('rule-target-client').value = store.currentRule.payload.targetClientId || '';
  }
  const verLabel = $('editor-version-label');
  if (verLabel) {
    const vNum = Number(store.currentRule.version) || 1;
    verLabel.textContent = store.currentRule.id
      ? `版本 v${vNum}${store.currentRule.hasUnpublishedChanges ? '*' : ''}`
      : '历史版本';
  }

  $('btn-run-rule').textContent = t('web.btn.runReplay');
  markDirty(store.isDirty);
  renderRunBanner();
  renderFlowVars();
  renderStepsEditor();
}

function syncHeaderFields() {
  if (!store.currentRule) return;
  store.currentRule.kind = 'replay';
  store.currentRule.name = $('rule-name').value.trim() || '未命名流程';
  store.currentRule.url = getFlowPrimaryUrl(store.currentRule);
  store.currentRule.description = $('rule-desc').value.trim();
  if ($('rule-group')) store.currentRule.group = $('rule-group').value.trim();
  const sm = $('rule-silent-mode').value;
  if (sm) store.currentRule.payload.silentMode = sm;
  else delete store.currentRule.payload.silentMode;
  const tc = $('rule-target-client')?.value || '';
  if (tc) store.currentRule.payload.targetClientId = tc;
  else delete store.currentRule.payload.targetClientId;
  delete store.currentRule.payload.url;
  delete store.currentRule.payload.attachExisting;
  delete store.currentRule.payload.waitForSelector;
  syncFlowVarsToPayload();
}

function defaultStep(type) {
  if (type === 'open_page') return { type: 'open_page', url: '', outputVar: 'web_page', silentMode: '', waitForLoad: true, timeoutSec: 20, onTimeout: 'error' };
  if (type === 'attach_page') return { type: 'attach_page', matchBy: 'url', matchValue: '', fallbackUrl: '', outputVar: 'web_page' };
  if (type === 'reload') return { type: 'reload', waitForLoad: true, timeoutSec: 20, onTimeout: 'error' };
  if (type === 'go_back') return { type: 'go_back' };
  if (type === 'go_forward') return { type: 'go_forward' };
  if (type === 'wait_page_load') return { type: 'wait_page_load', timeoutSec: 20, onTimeout: 'error' };
  if (type === 'set_checkbox') return { type: 'set_checkbox', selectors: [], checkAction: 'check', verifyState: true };
  if (type === 'set_attribute') return { type: 'set_attribute', selectors: [], op: 'set', attrName: '', attrValue: '' };
  if (type === 'get_bounding') return { type: 'get_bounding', selectors: [], name: '' };
  if (type === 'drag_drop') return { type: 'drag_drop', selectors: [], targetSelector: '', targetElementId: '', offsetX: 120, offsetY: 0, dragMode: 'auto' };
  if (type === 'upload_file') return { type: 'upload_file', selectors: [], filePath: '', fileName: '', fileMime: '', fileBase64: '', clearBefore: true, name: '' };
  if (type === 'screenshot') return { type: 'screenshot', name: '', captureScope: 'viewport', selectors: [], imageFormat: 'png', quality: 90, saveFile: false, filename: '', activateBeforeCapture: true };
  if (type === 'handle_dialog') return { type: 'handle_dialog', dialogAction: 'accept', promptText: '', name: '' };
  if (type === 'wait_download') return { type: 'wait_download', timeoutSec: 30, filenameFilter: '', name: '' };
  if (type === 'get_page_info') return { type: 'get_page_info', infoType: 'url', name: '' };
  if (type === 'wait') return { type: 'wait', waitMode: 'fixed', ms: 1000, minSec: 1, maxSec: 3 };
  if (type === 'wait_for') return { type: 'wait_for', selectors: [], waitState: 'visible', timeoutMs: 8000, onTimeout: 'error', resultVar: '' };
  if (type === 'wait_hidden') return { type: 'wait_hidden', selectors: [], timeoutMs: 12000, waitAppearFirstMs: 0, onTimeout: 'error', resultVar: '' };
  if (type === 'input') return { type: 'input', selectors: [], value: '', inputMode: 'replace', pressEnter: false, submitOnEnter: true, verifyValue: false, typeDelayMs: 0 };
  if (type === 'select') return { type: 'select', selectors: [], value: '', matchMode: 'contains', optionSelector: '', searchText: '' };
  if (type === 'date') return { type: 'date', selectors: [], value: '', endValue: '', preset: '' };
  if (type === 'hover') return { type: 'hover', selectors: [], waitMenuSelector: '', label: '' };
  if (type === 'press') return { type: 'press', key: 'Enter', modifiers: '', submitForm: true, selectors: [] };
  if (type === 'scroll') return { type: 'scroll', scrollMode: 'bottom', y: 600, align: 'center', containerSelector: '' };
  if (type === 'switch_tab') return { type: 'switch_tab', target: 'newest', timeoutMs: 6000, label: '' };
  if (type === 'goto') return { type: 'goto', url: '', waitForLoad: true, timeoutSec: 20, onTimeout: 'error', label: '' };
  if (type === 'close_tab') return { type: 'close_tab', closeMode: 'specified', browserVar: '', label: '' };
  if (type === 'if_block') return { type: 'if_block', targetType: 'var', left: '', operator: 'eq', right: '', elementCondition: 'exists', selectors: [], containsText: '' };
  if (type === 'else_if_block') return { type: 'else_if_block', targetType: 'var', left: '', operator: 'eq', right: '', elementCondition: 'exists', selectors: [], containsText: '' };
  if (type === 'else_block') return { type: 'else_block' };
  if (type === 'end_if') return { type: 'end_if' };
  if (type === 'loop_times') return { type: 'loop_times', count: '3', indexVar: 'loop_index', collectVar: '' };
  if (type === 'loop_list') return { type: 'loop_list', listVar: '', itemVar: 'item', indexVar: 'loop_index', collectVar: '' };
  if (type === 'loop_dict') return { type: 'loop_dict', dictVar: '', keyVar: 'loop_key', valueVar: 'loop_value', indexVar: 'loop_index', collectVar: '' };
  if (type === 'loop_elements') return { type: 'loop_elements', browserVar: '', selectors: [], parentVar: '', operation: 'element', attr: '', absoluteUrl: false, startIndex: 0, endIndex: -1, maxItems: 200, itemVar: 'web_loop_element', indexVar: 'loop_index', collectVar: '', rebindEachIteration: false };
  if (type === 'loop_while') return { type: 'loop_while', targetType: 'var', left: '', operator: 'ne', right: '', elementCondition: 'exists', selectors: [], containsText: '', maxIterations: 20, indexVar: '', collectVar: '' };
  if (type === 'break_loop') return { type: 'break_loop' };
  if (type === 'continue_loop') return { type: 'continue_loop' };
  if (type === 'end_loop') return { type: 'end_loop' };
  if (type === 'set_var') return { type: 'set_var', name: '', valueType: 'text', value: '' };
  if (type === 'text_op') return { type: 'text_op', source: '', op: 'trim', pattern: '', replacement: '', name: '' };
  if (type === 'list_op') return { type: 'list_op', source: '', op: 'length', value: '', index: 0, separator: ',', start: 0, end: '', name: '' };
  if (type === 'dict_op') return { type: 'dict_op', source: '', op: 'get', keyPath: '', value: '', name: '' };
  if (type === 'datetime_op') return { type: 'datetime_op', baseDate: '', offsetValue: 0, offsetUnit: 'days', format: 'YYYY-MM-DD', name: '' };
  if (type === 'http_request') return { type: 'http_request', method: 'GET', url: '', headers: '', body: '', timeoutSec: 15, name: '' };
  if (type === 'log_msg') return { type: 'log_msg', level: 'info', message: '' };
  if (type === 'call_flow') return { type: 'call_flow', flowId: '' };
  if (type === 'raise_error') return { type: 'raise_error', errorCode: '', message: '' };
  if (type === 'eval_js') return { type: 'eval_js', name: '', arg: '', code: '' };
  if (type === 'get_cookie') return { type: 'get_cookie', urlType: 'auto', cookieName: '', name: '', url: '', saveFile: false, filename: '' };
  if (type === 'set_cookie') return { type: 'set_cookie', urlType: 'auto', cookieMode: 'single', cookieName: '', value: '', cookiePath: '/', cookieJson: '', url: '' };
  if (type === 'listen_network') return { type: 'listen_network', netAction: 'start', urlFilter: '', name: '' };
  if (type === 'for_each') {
    return {
      type: 'for_each',
      name: '',
      selectors: [],
      maxItems: 50,
      maxPages: 1,
      paginationMode: 'none',
      nextSelector: '',
      containerSelector: '',
      pageDelayMs: 800,
      dedupeBy: '',
      stopOnDuplicatePage: true,
      maxEmptyPages: 1,
      keepPartialOnError: true,
      fields: [],
    };
  }
  if (type === 'try_block') return { type: 'try_block' };
  if (type === 'catch_block') return { type: 'catch_block', errorVar: '' };
  if (type === 'finally_block') return { type: 'finally_block' };
  if (type === 'end_try') return { type: 'end_try' };
  if (type === 'extract') return { type: 'extract', name: '', selectors: [], mode: 'text' };
  if (type === 'get_element') return { type: 'get_element', name: '', selectors: [], parentVar: '' };
  if (type === 'get_elements') return { type: 'get_elements', name: '', countVar: '', selectors: [], parentVar: '', operation: 'element', attr: '', absoluteUrl: false, maxItems: 200 };
  if (type === 'get_related_element') return { type: 'get_related_element', name: '', relationKind: 'parent', childIndex: 0, selectors: [] };
  return { type: 'click', selectors: [], label: '' };
}

function computeIndentLevels(steps) {
  let depth = 0;
  return steps.map((s) => {
    const tp = s?.type;
    if (tp === 'try_block' || tp === 'if_block' || tp === 'loop_times' || tp === 'loop_list' || tp === 'loop_dict' || tp === 'loop_elements' || tp === 'loop_while') {
      const cur = depth;
      depth += 1;
      return cur;
    }
    if (tp === 'catch_block' || tp === 'finally_block' || tp === 'else_if_block' || tp === 'else_block') {
      return Math.max(0, depth - 1);
    }
    if (tp === 'end_try' || tp === 'end_if' || tp === 'end_loop') {
      depth = Math.max(0, depth - 1);
      return depth;
    }
    return depth;
  });
}

function closeCommandPopover() {
  if (activeCommandPopover) {
    activeCommandPopover.cleanup();
    activeCommandPopover = null;
  }
}

function getCommandCatalog() {
  const groups = [];
  document.querySelectorAll('#command-groups .cmd-group').forEach(grp => {
    const title = grp.querySelector('.cmd-group-title span')?.textContent?.trim() || '指令';
    const items = [];
    grp.querySelectorAll('.cmd-item').forEach(btn => {
      items.push({
        type: btn.dataset.addStep,
        label: btn.textContent.trim(),
        kw: `${btn.textContent || ''} ${btn.dataset.kw || ''}`.toLowerCase(),
      });
    });
    if (items.length) groups.push({ title, items });
  });
  return groups;
}

function openCommandPopover(anchorEl, targetList, insertIndex) {
  closeCommandPopover();
  const inserterRow = anchorEl.closest('.step-inserter');
  if (inserterRow) inserterRow.classList.add('active');

  const pop = document.createElement('div');
  pop.className = 'cmd-popover';
  pop.innerHTML = `
    <div class="cmd-popover-head">
      <input class="input" data-pop-search placeholder="搜索指令，如 点击 / 等待 / try…" />
    </div>
    <div class="cmd-popover-list" data-pop-list></div>
  `;
  document.body.appendChild(pop);

  const rect = anchorEl.getBoundingClientRect();
  const popW = 286;
  const popH = 360;
  let left = rect.left + rect.width / 2 - popW / 2;
  left = Math.max(12, Math.min(window.innerWidth - popW - 12, left));
  let top = rect.bottom + 6;
  if (top + popH > window.innerHeight - 12) top = Math.max(12, rect.top - popH - 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  const searchEl = pop.querySelector('[data-pop-search]');
  const listEl = pop.querySelector('[data-pop-list]');
  const catalog = getCommandCatalog();
  let flatItems = [];
  let activeIdx = 0;

  const insertSelected = (stepType) => {
    closeCommandPopover();
    targetList.splice(insertIndex, 0, ...createStepsForInsert(stepType, targetList, insertIndex));
    store.selectedStepIndex = insertIndex;
    store.stepConfigTab = 'general';
    store.lastRunDiagnostics = null;
    store.lastRunSummary = null;
    markDirty(true);
    renderRunBanner();
    renderStepsEditor();
  };

  const renderList = () => {
    const kw = (searchEl.value || '').trim().toLowerCase();
    listEl.innerHTML = '';
    flatItems = [];
    for (const grp of catalog) {
      const matched = grp.items.filter(it => !kw || it.kw.includes(kw));
      if (!matched.length) continue;
      const catEl = document.createElement('div');
      catEl.className = 'cmd-popover-cat';
      catEl.textContent = grp.title;
      listEl.appendChild(catEl);
      for (const it of matched) {
        const idx = flatItems.length;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cmd-popover-item' + (idx === activeIdx ? ' active' : '');
        btn.innerHTML = `<span>${escapeHtml(it.label)}</span>`;
        btn.addEventListener('mouseenter', () => {
          activeIdx = idx;
          listEl.querySelectorAll('.cmd-popover-item').forEach((el, i) => el.classList.toggle('active', i === activeIdx));
        });
        btn.addEventListener('click', () => insertSelected(it.type));
        listEl.appendChild(btn);
        flatItems.push({ ...it, el: btn });
      }
    }
    if (!flatItems.length) {
      listEl.innerHTML = '<div class="cmd-popover-empty">未找到匹配的指令</div>';
      activeIdx = 0;
    } else if (activeIdx >= flatItems.length) {
      activeIdx = 0;
      flatItems[0].el.classList.add('active');
    }
  };

  searchEl.addEventListener('input', () => { activeIdx = 0; renderList(); });
  searchEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeCommandPopover(); }
    else if (e.key === 'ArrowDown' && flatItems.length) {
      e.preventDefault();
      activeIdx = (activeIdx + 1) % flatItems.length;
      listEl.querySelectorAll('.cmd-popover-item').forEach((el, i) => el.classList.toggle('active', i === activeIdx));
      flatItems[activeIdx].el.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp' && flatItems.length) {
      e.preventDefault();
      activeIdx = (activeIdx - 1 + flatItems.length) % flatItems.length;
      listEl.querySelectorAll('.cmd-popover-item').forEach((el, i) => el.classList.toggle('active', i === activeIdx));
      flatItems[activeIdx].el.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && flatItems.length) {
      e.preventDefault();
      insertSelected(flatItems[activeIdx].type);
    }
  });

  const onOutsideClick = (e) => {
    if (!pop.contains(e.target) && e.target !== anchorEl && !anchorEl.contains(e.target)) closeCommandPopover();
  };
  setTimeout(() => document.addEventListener('mousedown', onOutsideClick), 0);

  activeCommandPopover = {
    cleanup: () => {
      document.removeEventListener('mousedown', onOutsideClick);
      if (inserterRow) inserterRow.classList.remove('active');
      pop.remove();
    },
  };
  renderList();
  searchEl.focus();
}

function createStepInserter(targetList, insertIndex, indent = 0) {
  const row = document.createElement('div');
  row.className = 'step-inserter';
  row.dataset.insertIndex = String(insertIndex);
  if (indent > 0) row.style.marginLeft = `${indent * 26}px`;
  row.innerHTML = '<button type="button" class="step-inserter-btn" title="在此处插入指令">+</button>';
  const btn = row.querySelector('.step-inserter-btn');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openCommandPopover(btn, targetList, insertIndex);
  });
  row.addEventListener('dragover', (e) => {
    if (!canDropInto(targetList)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = dragState.kind === 'palette' ? 'copy' : 'move';
    clearDropLines();
    row.classList.add('active');
  });
  row.addEventListener('dragleave', () => row.classList.remove('active'));
  row.addEventListener('drop', (e) => {
    if (!canDropInto(targetList)) return;
    e.preventDefault();
    e.stopPropagation();
    row.classList.remove('active');
    commitDrop(targetList, insertIndex);
  });
  return row;
}

function getStepSummary(s) {
  if (!s) return '';
  if (s.type === 'open_page') return `${s.url || '未填网址'}${s.outputVar ? ` → ${s.outputVar}` : ''}`;
  if (s.type === 'goto') return `${s.browserVar ? `[${s.browserVar}] ` : ''}${s.url || '未填网址'}`;
  if (s.type === 'attach_page') return `${s.matchValue || s.fallbackUrl || '当前活动页'}${s.outputVar ? ` → ${s.outputVar}` : ''}`;
  if (s.type === 'close_tab') return s.closeMode === 'all' ? '关闭全部网页' : (s.browserVar ? `关闭 [${s.browserVar}]` : '关闭当前网页');
  if (s.type === 'wait') {
    if (s.waitMode === 'random') return `随机 ${Number(s.minSec) || 1}~${Number(s.maxSec) || 3}s`;
    return `${Number(s.ms) || 0}ms`;
  }
  if (s.type === 'wait_page_load') return `超时 ${Number(s.timeoutSec) || 20}s${s.onTimeout === 'stop_load' ? ' · 超时继续' : ''}`;
  if (s.type === 'set_checkbox') return ({ check: '勾选', uncheck: '取消勾选', toggle: '反选' }[s.checkAction || 'check']);
  if (s.type === 'set_attribute') return `${s.op === 'remove' ? '移除' : '设置'}属性 ${s.attrName || '(未设)'}`;
  if (s.type === 'get_bounding') return s.name ? `坐标 → ${s.name}` : '获取元素位置';
  if (s.type === 'drag_drop') {
    const tgtEl = s.targetElementId ? store.elements.find(e => e.id === s.targetElementId) : null;
    const tgtLabel = tgtEl ? `[${tgtEl.name}]` : s.targetSelector;
    return tgtLabel ? `拖至 ${tgtLabel}` : `偏移 (${s.offsetX || 0}, ${s.offsetY || 0})`;
  }
  if (s.type === 'upload_file') {
    const fname = s.fileName || (s.filePath ? s.filePath.split(/[\\/]/).pop() : '') || (Array.isArray(s.files) && s.files.length ? `${s.files.length} 个文件` : '(未选文件)');
    return `上传 ${fname}${s.name ? ` → ${s.name}` : ''}`;
  }
  if (s.type === 'screenshot') return `${s.captureScope === 'element' ? '[元素] ' : ''}${s.name || 'screenshot'}${s.saveFile ? ' (并保存文件)' : ''}`;
  if (s.type === 'handle_dialog') return ({ accept: '自动确认弹窗', dismiss: '自动取消弹窗', read_logs: `读取记录 → ${s.name || 'dialog_logs'}`, restore: '恢复原生弹窗' }[s.dialogAction || 'accept']);
  if (s.type === 'wait_download') return `${s.filenameFilter || '任意文件'} → ${s.name || 'downloaded_file'}`;
  if (s.type === 'get_page_info') return `${s.infoType || 'url'} → ${s.name || ''}`;
  if (s.type === 'press') return `${s.modifiers ? `${s.modifiers.toUpperCase()}+` : ''}${s.key || 'Enter'}`;
  if (s.type === 'scroll') {
    const sm = s.scrollMode || (s.selectors?.length || s.elementId ? 'element' : (s.y != null && s.y !== '' ? 'down' : 'bottom'));
    if (sm === 'top') return '滚动到顶部';
    if (sm === 'bottom') return '滚动到底部';
    if (sm === 'down') return `向下滚动 ${Math.abs(Number(s.y) || 600)}px`;
    if (sm === 'up') return `向上滚动 ${Math.abs(Number(s.y) || 600)}px`;
    if (sm === 'container_bottom') return '容器滚动到底部';
    if (sm === 'container_top') return '容器滚动到顶部';
    if (sm === 'container_down') return `容器向下滚动 ${Math.abs(Number(s.y) || 600)}px`;
    if (sm === 'container_up') return `容器向上滚动 ${Math.abs(Number(s.y) || 600)}px`;
    return '滚动至目标元素';
  }
  const boundEl = s.elementId ? store.elements.find(e => e.id === s.elementId) : null;
  const target = s.elementSource === 'var'
    ? (s.elementVar ? `{{${s.elementVar}}}` : '(未选元素变量)')
    : (boundEl ? `[${boundEl.name}]` : ((Array.isArray(s.selectors) ? s.selectors[0] : s.selector) || ''));
  const bPrefix = s.browserVar ? `[${s.browserVar}] ` : '';
  if (s.type === 'click') {
    const ct = s.clickType === 'double' ? '双击 ' : (s.clickType === 'right' ? '右键 ' : '');
    const mod = s.modifiers ? `${s.modifiers.toUpperCase()}+` : '';
    return `${bPrefix}${ct}${mod}${target || '未选元素'}`.trim();
  }
  if (s.type === 'input') {
    const modeTag = s.inputMode === 'append' ? ' (追加)' : '';
    const enterTag = s.pressEnter ? ' ↵' : '';
    return `${bPrefix}${target ? `${target} ← ` : ''}${s.value || '(空)'}${modeTag}${enterTag}`.trim();
  }
  if (s.type === 'get_element') return `${bPrefix}${target || '未选元素'} → ${s.name || '(未命名)'}`;
  if (s.type === 'get_elements') return `${bPrefix}${target || '未选元素'} → ${s.name || '(未命名)'}${s.countVar ? ` (${s.countVar})` : ''}`;
  if (s.type === 'get_related_element') {
    const rk = { parent: '父元素', children: '全部子元素', child: `第${s.childIndex || 0}个子元素`, next_sibling: '下一兄弟', prev_sibling: '上一兄弟' }[s.relationKind || 'parent'];
    return `${bPrefix}${target || '未选元素'} 的${rk} → ${s.name || '(未命名)'}`;
  }
  if (s.type === 'loop_dict') return `遍历字典 ${s.dictVar || '(未填)'} → {{${s.keyVar || 'k'}}}, {{${s.valueVar || 'v'}}}`;
  if (s.type === 'loop_elements') return `${bPrefix}${target || '未选相似元素'} (${s.operation || 'element'}) → {{${s.itemVar || 'web_loop_element'}}}`;
  if (s.type === 'select') return `${target ? `${target} = ` : ''}${s.value || ''}`.trim();
  if (s.type === 'date') return `${target ? `${target} = ` : ''}${s.preset || s.value || ''}`.trim();
  if (s.type === 'wait_for' || s.type === 'wait_hidden') {
    const sec = Math.max(1, Math.round((Number(s.timeoutMs) || 8000) / 1000));
    return `${target || '未选元素'} · ${sec}s${s.resultVar ? ` → ${s.resultVar}` : ''}`;
  }
  if (s.type === 'extract') return `${target ? `${target} ` : ''}(${modeLabel(s.mode || 'text')}) → ${s.name || 'field'}`;
  if (s.type === 'for_each') return `${target ? `${target} ` : ''}· ${(s.fields || []).length} 字段${Number(s.maxPages) > 1 ? ` · 最多${s.maxPages}页` : ''} → ${s.name || 'items'}`;
  if (s.type === 'loop_times') return `循环 ${s.count ?? 3} 次 · {{${s.indexVar || 'loop_index'}}}`;
  if (s.type === 'loop_list') return `遍历 ${s.listVar || '(未填)'} → {{${s.itemVar || 'item'}}}`;
  if (s.type === 'catch_block') return `错误存入 {{${s.errorVar || 'error_msg'}}}`;
  if (s.type === 'set_var') return `${s.name || 'var'} = ${s.value ?? ''}`;
  if (s.type === 'text_op') return `${s.op || 'trim'}(${s.source || ''}) → ${s.name || 'text_result'}`;
  if (s.type === 'list_op') return `${s.op || 'length'}(${s.source || ''}) → ${s.name || 'list_result'}`;
  if (s.type === 'dict_op') return `${s.op || 'get'}(${s.source || ''}.${s.keyPath || ''}) → ${s.name || 'dict_result'}`;
  if (s.type === 'call_flow') {
    const sub = store.rules.find(r => r.id === s.flowId);
    const ovCnt = s.paramOverrides ? Object.keys(s.paramOverrides).length : 0;
    return `${sub ? sub.name : (s.flowId || '未选择子流程')}${ovCnt ? ` (${ovCnt}项传参)` : ''}`;
  }
  if (s.type === 'log_msg') return `[${(s.level || 'info').toUpperCase()}] ${s.message || ''}`;
  if (s.type === 'raise_error') return s.message || s.errorCode || '抛出异常';
  if (s.type === 'eval_js') return `${s.name || 'js_result'} ← ${(s.code || '').replace(/\s+/g, ' ').slice(0, 36)}`;
  if (s.type === 'get_cookie') {
    return `${s.cookieName || '全部 Cookie'} → ${s.name || 'cookies'}${s.saveFile ? ' · 保存文件' : ''}`;
  }
  if (s.type === 'set_cookie') {
    if ((s.cookieMode || 'single') === 'json') {
      const raw = String(s.cookieJson || '').trim();
      if (!raw) return '批量 JSON (未配置)';
      if (raw.includes('{{')) return `批量 JSON (${raw.slice(0, 28)})`;
      try {
        const parsed = JSON.parse(raw);
        const cnt = Array.isArray(parsed)
          ? parsed.length
          : (parsed && Array.isArray(parsed.cookies)
            ? parsed.cookies.length
            : (parsed && typeof parsed === 'object' ? Object.keys(parsed).length : 0));
        return `批量 JSON (${cnt} 条)`;
      } catch {
        return '批量 JSON (格式有误)';
      }
    }
    return `${s.cookieName || '(未填)'} = ${s.value || ''}`;
  }
  if (s.type === 'listen_network') {
    const act = { start: '开始监听', collect: '获取捕获结果', stop: '停止监听' }[s.netAction || 'start'] || '开始监听';
    return `${act}${s.urlFilter ? ` · ${s.urlFilter}` : ''}${s.netAction === 'collect' ? ` → ${s.name || 'network_logs'}` : ''}`;
  }
  if (s.type === 'if_block' || s.type === 'else_if_block' || s.type === 'loop_while') {
    const extraCnt = Array.isArray(s.extraConditions) ? s.extraConditions.length : 0;
    const extraTag = extraCnt ? ` (+${extraCnt}条)` : '';
    if ((s.targetType || 'var') === 'element') {
      const condLabel = {
        exists: '存在', not_exists: '不存在', visible: '可见', not_visible: '不可见',
        checked: '已勾选', disabled: '已禁用', text_contains: '文本包含', text_equals: '文本等于',
      }[s.elementCondition || 'exists'] || '存在';
      return `元素 ${target || '未选'} ${condLabel}${s.containsText ? `「${s.containsText}」` : ''}${extraTag}`;
    }
    const opLabel = {
      eq: '=', ne: '≠', contains: '包含', not_contains: '不包含',
      starts_with: '开头是', ends_with: '结尾是', gt: '>', gte: '>=', lt: '<', lte: '<=',
      empty: '为空', not_empty: '不为空', is_true: '等于 True', is_false: '等于 False',
    }[s.operator || 'eq'] || '=';
    if (['empty', 'not_empty', 'is_true', 'is_false'].includes(s.operator)) return `${s.left || '(未填)'} ${opLabel}${extraTag}`;
    return `${s.left || '(未填)'} ${opLabel} ${s.right ?? ''}${extraTag}`.trim();
  }
  if (s.type === 'datetime_op') {
    const off = Number(s.offsetValue) || 0;
    const offTxt = off !== 0 ? ` (${off > 0 ? '+' : ''}${off}${s.offsetUnit || 'days'})` : '';
    return `${s.format || 'YYYY-MM-DD'}${offTxt} → ${s.name || 'date_str'}`;
  }
  if (s.type === 'http_request') return `${(s.method || 'GET').toUpperCase()} ${s.url || '未填网址'} → ${s.name || 'http_resp'}`;
  return target;
}

function getStepMetaTags(s) {
  const tags = [];
  if (s.disabled) tags.push('<span class="step-meta-tag warn">已禁用</span>');
  const errMode = s.errorHandling || (s.continueOnError ? 'ignore' : 'stop');
  if (errMode === 'ignore') tags.push('<span class="step-meta-tag muted">忽略异常</span>');
  else if (errMode === 'retry') tags.push(`<span class="step-meta-tag info">重试×${Number(s.retryCount) || 2}</span>`);
  if (Number(s.delayBeforeMs) > 0 || Number(s.delayAfterMs) > 0) {
    tags.push('<span class="step-meta-tag muted">含延迟</span>');
  }
  return tags.join('');
}

function updateStepRowSummary(idx) {
  const steps = store.currentRule?.payload?.steps || [];
  const s = steps[idx];
  const row = document.querySelector(`#steps-container .step-row[data-step-idx="${idx}"]`);
  if (!s || !row) return;
  const sumEl = row.querySelector('.step-summary');
  const sumText = getStepSummary(s);
  if (sumEl) {
    sumEl.textContent = sumText;
    sumEl.title = sumText;
  }
  const noteEl = row.querySelector('.step-row-note');
  const noteText = String(s.label || '').trim();
  if (noteEl) {
    noteEl.textContent = noteText ? `// ${noteText}` : '';
    noteEl.title = noteText;
    noteEl.style.display = noteText ? '' : 'none';
  }
  const tagsEl = row.querySelector('.step-meta-tags');
  if (tagsEl) tagsEl.innerHTML = getStepMetaTags(s);
}

async function runSingleStep(idx, s, btnEl = null) {
  if (btnEl) btnEl.disabled = true;
  try {
    syncHeaderFields();
    if (s.elementSource === 'var' || s.parentVar || s.targetElementVar) {
      showToast('该步骤依赖动态元素变量 (WebElement)，单步试跑无前置句柄，请使用「从此处运行」或运行完整流程', true);
      return;
    }
    const stepCopy = JSON.parse(JSON.stringify(s));
    delete stepCopy.disabled;
    if (stepCopy.elementSource !== 'var' && stepCopy.elementId) {
      const el = store.elements.find(x => x.id === stepCopy.elementId);
      if (el && Array.isArray(el.selectors) && el.selectors.length) {
        stepCopy.selectors = [...el.selectors];
        delete stepCopy.selector;
      }
      if (el && el.attrRules) stepCopy.attrRules = el.attrRules;
      if (el && el.frameUrl) stepCopy.frameUrl = el.frameUrl;
      else delete stepCopy.frameUrl;
      if (el && el.frameName) stepCopy.frameName = el.frameName;
      else delete stepCopy.frameName;
      if (el && el.framePath) stepCopy.framePath = el.framePath;
      else delete stepCopy.framePath;
    }
    const noPageTypes = new Set(['open_page', 'attach_page', 'set_var', 'text_op', 'list_op', 'dict_op', 'datetime_op', 'http_request', 'log_msg', 'raise_error', 'call_flow', 'wait', 'wait_download']);
    const miniSteps = [];
    if (!noPageTypes.has(stepCopy.type)) {
      const linkedEl = stepCopy.elementId ? store.elements.find(x => x.id === stepCopy.elementId) : null;
      const primaryUrl = (linkedEl && linkedEl.url) || getFlowPrimaryUrl(store.currentRule);
      let host = '';
      try { host = primaryUrl ? new URL(primaryUrl).hostname : ''; } catch { /* ignore */ }
      miniSteps.push({
        type: 'attach_page',
        matchBy: host ? 'url' : 'active',
        matchValue: host,
        fallbackUrl: primaryUrl || '',
        ...(stepCopy.browserVar ? { outputVar: stepCopy.browserVar } : {}),
      });
    }
    miniSteps.push(stepCopy);
    const taskBody = {
      action: 'page.replay',
      source: 'debug',
      taskName: `单步试跑 · ${stepLabel(s.type)}`,
      payload: {
        params: store.currentRule?.payload?.params || {},
        silentMode: store.currentRule?.payload?.silentMode || '',
        steps: miniSteps,
      },
      waitSeconds: 60,
    };
    const targetClientId = $('rule-target-client')?.value || '';
    if (targetClientId) taskBody.clientId = targetClientId;
    const res = await api('POST', '/bridge/tasks', taskBody);
    setOutputDockOpen(true);
    const rawLogs = res.data?.stepLog || [];
    const lastEntry = rawLogs[rawLogs.length - 1];
    if (lastEntry) lastEntry.topIndex = idx;
    store.lastRunDiagnostics = {
      values: res.data?.values || {},
      stepLog: lastEntry ? [lastEntry] : [],
    };
    const elapsed = res.meta?.elapsedMs ?? 0;
    if (res.ok) {
      $('run-output-title').textContent = `单步试跑成功（第 ${idx + 1} 步）· 耗时 ${elapsed}ms`;
      renderRunOutput({ ok: true, res, elapsed });
    } else {
      const errDetail = res.error || lastEntry?.error || '单步试跑失败';
      $('run-output-title').textContent = `单步试跑失败（第 ${idx + 1} 步）· ${res.errorCode || 'ERROR'}`;
      renderRunOutput({ ok: false, res, failedTopIdx: idx, errDetail });
    }
    renderStepsEditor();
  } catch (err) {
    setOutputDockOpen(true);
    $('run-output-title').textContent = `单步试跑异常（第 ${idx + 1} 步）`;
    renderRunOutput({ ok: false, requestError: err });
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function runFromStep(startIdx, btnEl = null) {
  if (btnEl) btnEl.disabled = true;
  try {
    syncHeaderFields();
    const allSteps = store.currentRule?.payload?.steps || [];
    if (startIdx < 0 || startIdx >= allSteps.length) return;
    const sliced = JSON.parse(JSON.stringify(allSteps.slice(startIdx)));
    // 校验切片后的控制块是否闭合，避免从循环/IF 中间起跑导致语法错误
    const subCheck = validateFlow(sliced);
    if (subCheck.firstErrorIdx >= 0) {
      showToast(`从第 ${startIdx + 1} 步起跑失败：${subCheck.firstErrorMsg}`, true);
      return;
    }
    const resolveElOnStep = (st) => {
      if (st && st.elementSource !== 'var' && st.elementId) {
        const el = store.elements.find(x => x.id === st.elementId);
        if (el && Array.isArray(el.selectors) && el.selectors.length) {
          st.selectors = [...el.selectors];
          delete st.selector;
        }
        if (el && el.attrRules) st.attrRules = el.attrRules;
        if (el && el.frameUrl) st.frameUrl = el.frameUrl;
        else delete st.frameUrl;
        if (el && el.frameName) st.frameName = el.frameName;
        else delete st.frameName;
        if (el && el.framePath) st.framePath = el.framePath;
        else delete st.framePath;
      }
    };
    sliced.forEach(resolveElOnStep);

    const noPageHead = new Set([
      'try_block', 'catch_block', 'finally_block', 'end_try',
      'if_block', 'else_if_block', 'else_block', 'end_if',
      'loop_times', 'loop_list', 'loop_dict', 'loop_while', 'break_loop', 'continue_loop', 'end_loop',
      'set_var', 'text_op', 'list_op', 'dict_op', 'datetime_op', 'http_request', 'log_msg', 'raise_error', 'call_flow', 'wait', 'wait_download',
    ]);
    const firstAct = sliced.find(st => st && !st.disabled && !noPageHead.has(st.type));
    const stepsToRun = [];
    let prependedAttach = false;
    if (firstAct && !['open_page', 'attach_page'].includes(firstAct.type)) {
      const primaryUrl = getFlowPrimaryUrl(store.currentRule);
      let host = '';
      try { host = primaryUrl ? new URL(primaryUrl).hostname : ''; } catch { /* ignore */ }
      // 若前文有 open_page/attach_page 声明的 outputVar，沿用同一个 browserVar
      let priorBrowserVar = '';
      for (let i = startIdx - 1; i >= 0; i -= 1) {
        const prev = allSteps[i];
        if ((prev?.type === 'open_page' || prev?.type === 'attach_page') && prev.outputVar) {
          priorBrowserVar = prev.outputVar;
          break;
        }
      }
      stepsToRun.push({
        type: 'attach_page',
        matchBy: host ? 'url' : 'active',
        matchValue: host,
        fallbackUrl: primaryUrl || '',
        ...(priorBrowserVar ? { outputVar: priorBrowserVar } : {}),
      });
      prependedAttach = true;
    }
    stepsToRun.push(...sliced);

    const taskBody = {
      action: 'page.replay',
      source: 'debug',
      taskName: `从第 ${startIdx + 1} 步运行 · ${store.currentRule?.name || '未命名流程'}`,
      payload: {
        params: store.currentRule?.payload?.params || {},
        silentMode: store.currentRule?.payload?.silentMode || '',
        steps: stepsToRun,
      },
      waitSeconds: 90,
    };
    const targetClientId = $('rule-target-client')?.value || '';
    if (targetClientId) taskBody.clientId = targetClientId;

    setOutputDockOpen(true);
    $('run-output-title').textContent = `正在从第 ${startIdx + 1} 步运行至末尾…`;
    const res = await api('POST', '/bridge/tasks', taskBody);
    const rawLogs = (res.data?.stepLog || []).filter((_, i) => !(prependedAttach && i === 0));
    rawLogs.forEach(entry => {
      if (entry.topIndex != null) {
        entry.topIndex = Math.max(0, entry.topIndex - (prependedAttach ? 1 : 0)) + startIdx;
      }
    });
    store.lastRunDiagnostics = { values: res.data?.values || {}, stepLog: rawLogs };
    const elapsed = res.meta?.elapsedMs ?? 0;
    if (res.ok) {
      $('run-output-title').textContent = `从第 ${startIdx + 1} 步运行成功 · 耗时 ${elapsed}ms`;
      renderRunOutput({ ok: true, res: { ...res, data: { ...(res.data || {}), stepLog: rawLogs } }, elapsed });
    } else {
      const failedTopIdx = res.data?.failedTopIndex != null
        ? Math.max(0, res.data.failedTopIndex - (prependedAttach ? 1 : 0)) + startIdx
        : startIdx;
      const errDetail = res.error || '从此处运行失败';
      $('run-output-title').textContent = `从第 ${startIdx + 1} 步运行失败 · ${res.errorCode || 'ERROR'}`;
      renderRunOutput({ ok: false, res: { ...res, data: { ...(res.data || {}), stepLog: rawLogs } }, failedTopIdx, errDetail });
    }
    renderStepsEditor();
  } catch (err) {
    setOutputDockOpen(true);
    $('run-output-title').textContent = `从第 ${startIdx + 1} 步运行异常`;
    renderRunOutput({ ok: false, requestError: err });
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

export function renderStepsEditor() {
  closeCommandPopover();
  const steps = store.currentRule?.payload?.steps || [];
  $('step-count').textContent = String(steps.length);
  if (store.selectedStepIndex >= steps.length) {
    store.selectedStepIndex = steps.length ? steps.length - 1 : -1;
  }
  for (const i of Array.from(store.selectedStepIndices)) {
    if (i < 0 || i >= steps.length) store.selectedStepIndices.delete(i);
  }
  if (!store.selectedStepIndices.size && store.selectedStepIndex >= 0) {
    store.selectedStepIndices.add(store.selectedStepIndex);
  }
  const box = $('steps-container');
  if (!box) return;
  box.innerHTML = '';

  const blockRanges = computeBlockRanges(steps);
  const foldAllBtn = $('btn-toggle-fold-all');
  if (foldAllBtn) {
    const hasFoldable = blockRanges.size > 0;
    foldAllBtn.hidden = !hasFoldable;
    if (hasFoldable) {
      let allCollapsed = true;
      for (const [startIdx] of blockRanges.entries()) {
        if (!store.collapsedBlocks.has(getBlockFoldKey(steps[startIdx], startIdx))) {
          allCollapsed = false;
          break;
        }
      }
      foldAllBtn.textContent = allCollapsed ? '全部展开' : '全部折叠';
    }
  }

  if (steps.length) {
    renderStepList(box, steps, blockRanges);
  }

  const tailZone = document.createElement('div');
  tailZone.id = 'tail-drop-zone';
  tailZone.className = 'tail-drop-zone';
  tailZone.innerHTML = steps.length
    ? '<span>+ 拖入指令到此处，或点击搜索添加步骤</span>'
    : '<span>+ 暂无步骤：从左侧拖入指令，或点击此处搜索添加（建议先添加「打开网页」）</span>';
  tailZone.addEventListener('click', () => openCommandPopover(tailZone, steps, steps.length));
  box.appendChild(tailZone);

  syncStepSelectionUI();
  renderActiveStepInspector();
}

function renderStepList(box, steps, blockRanges = new Map()) {
  const indents = computeIndentLevels(steps);
  const hiddenByFold = new Set();
  for (const [startIdx, info] of blockRanges.entries()) {
    const key = getBlockFoldKey(steps[startIdx], startIdx);
    if (store.collapsedBlocks.has(key)) {
      for (let k = startIdx + 1; k < info.endExclusive; k += 1) {
        hiddenByFold.add(k);
      }
    }
  }
  const blockTypes = new Set([
    'try_block', 'catch_block', 'finally_block', 'end_try',
    'if_block', 'else_if_block', 'else_block', 'end_if',
    'loop_times', 'loop_list', 'loop_dict', 'loop_elements', 'loop_while', 'break_loop', 'continue_loop', 'end_loop',
  ]);
  const blockOnlyTypes = new Set([
    'try_block', 'finally_block', 'end_try', 'else_block', 'end_if',
    'break_loop', 'continue_loop', 'end_loop',
  ]);
  const playSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
  const disableSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/></svg>';

  const validation = validateFlow(steps);
  const selSet = new Set(getSelectedStepIndicesSorted());
  const isMulti = selSet.size > 1;
  steps.forEach((s, idx) => {
    if (hiddenByFold.has(idx)) return;
    const indent = indents[idx] || 0;
    const isBlock = blockTypes.has(s.type);
    const isBlockOnly = blockOnlyTypes.has(s.type);
    const isSelected = store.selectedStepIndex === idx;
    const isMultiSelected = isMulti && selSet.has(idx);
    const foldInfo = blockRanges.get(idx);
    const foldKey = getBlockFoldKey(s, idx);
    const isFolded = Boolean(foldInfo && store.collapsedBlocks.has(foldKey));
    const cat = getStepCategory(s.type);
    const canSingleRun = !isBlockOnly && !['catch_block', 'if_block', 'else_if_block', 'loop_times', 'loop_list', 'loop_dict', 'loop_elements', 'loop_while'].includes(s.type);
    const stepErrs = validation.errors.get(idx) || [];
    const stepWarns = validation.warnings.get(idx) || [];

    const row = document.createElement('div');
    row.className = [
      'step-row',
      isBlock ? 'is-block' : '',
      isBlockOnly ? 'is-block-only' : '',
      isSelected ? 'selected' : '',
      isMultiSelected ? 'multi-selected' : '',
      indent > 0 ? 'step-indented' : '',
      s.disabled ? 'step-disabled' : '',
    ].filter(Boolean).join(' ');
    if (indent > 0) row.style.setProperty('--indent', String(indent));
    row.dataset.stepIdx = String(idx);

    const stepLogs = store.lastRunDiagnostics?.stepLog || [];
    const logEntry = stepLogs.find(x => x.topIndex === idx)
      || (stepLogs.every(x => x.topIndex === undefined) ? stepLogs.find(x => x.step === idx + 1) : null);
    let logHtml = '';
    if (logEntry) {
      const isIgnored = Boolean(logEntry.ignored || logEntry.skippedError);
      const isWarn = isIgnored || Boolean(logEntry.warning);
      const isFail = !logEntry.ok && !isIgnored;
      if (isFail) row.classList.add('step-failed');
      else if (isWarn) row.classList.add('step-warn');

      const val = (s.type === 'extract' || s.type === 'for_each')
        ? store.lastRunDiagnostics?.values?.[s.name]
        : undefined;
      if (isFail || isWarn || val !== undefined) {
        let statusLine = '';
        if (isFail) statusLine = `失败：${escapeHtml(logEntry.error || '未知错误')}`;
        else if (isIgnored) statusLine = `已忽略异常：${escapeHtml(logEntry.error || logEntry.skippedError || '')}`;
        else if (logEntry.warning) statusLine = escapeHtml(logEntry.warning);
        const barCls = isFail ? 'miss' : (isWarn ? 'warn' : '');
        const valPreview = (val !== undefined && !isFail)
          ? `${statusLine ? ' · ' : ''}值: ${escapeHtml((typeof val === 'string' ? val : JSON.stringify(val)).slice(0, 120))}`
          : '';
        logHtml = `<div class="step-row-log ${barCls}">${statusLine}${valPreview}</div>`;
      }
    }

    const summaryText = getStepSummary(s);
    const noteText = String(s.label || '').trim();
    const metaTagsHtml = getStepMetaTags(s);
    const diagBadgeHtml = stepErrs.length
      ? `<span class="step-diag-badge err" title="${escapeHtml(stepErrs.join('；'))}">!</span>`
      : (stepWarns.length ? `<span class="step-diag-badge warn" title="${escapeHtml(stepWarns.join('；'))}">!</span>` : '');

    row.innerHTML = `
      <span class="step-line-num">${idx + 1}</span>
      <div class="step-row-main">
        <div class="step-row-note" title="${escapeHtml(noteText)}" style="${noteText ? '' : 'display:none;'}">${noteText ? `// ${escapeHtml(noteText)}` : ''}</div>
        <div class="step-row-line">
          <span class="drag-handle" data-step-grip title="按住拖动排序">${SVG.grip}</span>
          ${foldInfo ? `<button type="button" class="step-fold-btn" data-act="toggle-fold" title="${isFolded ? '展开代码块' : '折叠代码块'}">${isFolded ? '▸' : '▾'}</button>` : ''}
          <span class="step-cat-dot cat-${cat}"></span>
          <span class="${isBlock ? 'block-keyword' : 'step-title'}">${escapeHtml(stepLabel(s.type))}</span>
          ${isFolded ? `<span class="step-fold-badge" data-act="toggle-fold" title="点击展开已折叠的 ${foldInfo.hiddenCount} 个步骤">已折叠 ${foldInfo.hiddenCount} 步</span>` : ''}
          ${diagBadgeHtml}
          <span class="step-summary" title="${escapeHtml(summaryText)}">${escapeHtml(summaryText)}</span>
          <span class="step-meta-tags">${metaTagsHtml}</span>
          <div class="step-toolbar">
            ${canSingleRun ? `<button type="button" class="icon-btn" data-act="run-single" title="单步试跑">${playSvg}</button>` : ''}
            <button type="button" class="icon-btn ${s.disabled ? 'active-warn' : ''}" data-act="toggle-disable" title="${s.disabled ? '启用步骤' : '禁用步骤'}">${disableSvg}</button>
            <button type="button" class="icon-btn" data-act="up" title="上移" ${idx === 0 ? 'disabled' : ''}>${SVG.up}</button>
            <button type="button" class="icon-btn" data-act="down" title="下移" ${idx === steps.length - 1 ? 'disabled' : ''}>${SVG.down}</button>
            <button type="button" class="icon-btn" data-act="clone" title="复制步骤">${SVG.copy}</button>
            <button type="button" class="icon-btn danger" data-act="del" title="删除步骤">${SVG.trash}</button>
          </div>
        </div>
        ${logHtml}
      </div>
    `;

    row.addEventListener('click', (e) => {
      if (e.target.closest('button') || e.target.closest('[data-act="toggle-fold"]')) return;
      selectStep(idx, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey });
    });

    row.querySelectorAll('[data-act="toggle-fold"]').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (store.collapsedBlocks.has(foldKey)) store.collapsedBlocks.delete(foldKey);
        else store.collapsedBlocks.add(foldKey);
        renderStepsEditor();
      });
    });

    row.querySelector('[data-act="run-single"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void runSingleStep(idx, s, e.currentTarget);
    });
    row.querySelector('[data-act="toggle-disable"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      pushUndoSnapshot();
      if (s.disabled) delete s.disabled;
      else s.disabled = true;
      markDirty(true);
      renderStepsEditor();
    });
    row.querySelector('[data-act="up"]').addEventListener('click', (e) => {
      e.stopPropagation();
      pushUndoSnapshot();
      [steps[idx - 1], steps[idx]] = [steps[idx], steps[idx - 1]];
      if (store.selectedStepIndex === idx) store.selectedStepIndex = idx - 1;
      else if (store.selectedStepIndex === idx - 1) store.selectedStepIndex = idx;
      store.lastRunDiagnostics = null;
      markDirty(true);
      renderStepsEditor();
    });
    row.querySelector('[data-act="down"]').addEventListener('click', (e) => {
      e.stopPropagation();
      pushUndoSnapshot();
      [steps[idx + 1], steps[idx]] = [steps[idx], steps[idx + 1]];
      if (store.selectedStepIndex === idx) store.selectedStepIndex = idx + 1;
      else if (store.selectedStepIndex === idx + 1) store.selectedStepIndex = idx;
      store.lastRunDiagnostics = null;
      markDirty(true);
      renderStepsEditor();
    });
    row.querySelector('[data-act="clone"]').addEventListener('click', (e) => {
      e.stopPropagation();
      pushUndoSnapshot();
      steps.splice(idx + 1, 0, JSON.parse(JSON.stringify(s)));
      store.selectedStepIndex = idx + 1;
      store.lastRunDiagnostics = null;
      markDirty(true);
      renderStepsEditor();
    });
    row.querySelector('[data-act="del"]').addEventListener('click', (e) => {
      e.stopPropagation();
      pushUndoSnapshot();
      steps.splice(idx, 1);
      if (store.selectedStepIndex === idx) {
        store.selectedStepIndex = steps.length ? Math.min(idx, steps.length - 1) : -1;
      } else if (store.selectedStepIndex > idx) {
        store.selectedStepIndex -= 1;
      }
      store.lastRunDiagnostics = null;
      markDirty(true);
      renderStepsEditor();
    });

    // 全双向丝滑拖拽
    row.draggable = true;
    let allowRowDrag = true;
    row.addEventListener('pointerdown', (e) => {
      allowRowDrag = !e.target.closest('button');
    });
    row.addEventListener('dragstart', (e) => {
      if (!allowRowDrag) { e.preventDefault(); return; }
      e.stopPropagation();
      dragState = { kind: 'node', list: steps, index: idx, stepObj: s };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', `node:root:${idx}`);
      requestAnimationFrame(() => row.classList.add('dragging'));
    });
    row.addEventListener('dragend', (e) => {
      e.stopPropagation();
      dragState = null;
      clearDragIndicators();
    });
    row.addEventListener('dragover', (e) => {
      if (!canDropInto(steps)) return;
      if (dragState.kind === 'node' && dragState.stepObj === s) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = dragState.kind === 'palette' ? 'copy' : 'move';
      const rect = row.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height / 2;
      clearDropLines();
      row.classList.add(before ? 'drop-before' : 'drop-after');
    });
    row.addEventListener('drop', (e) => {
      if (!canDropInto(steps)) return;
      if (dragState.kind === 'node' && dragState.stepObj === s) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = row.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height / 2;
      commitDrop(steps, idx + (before ? 0 : 1));
    });

    if (idx === 0) box.appendChild(createStepInserter(steps, 0, 0));
    box.appendChild(row);
    if (idx < steps.length - 1) {
      const nextIndent = Math.min(indent, indents[idx + 1] || 0);
      box.appendChild(createStepInserter(steps, idx + 1, nextIndent));
    }
  });
}

function formatReadableValue(val) {
  if (val === null || val === undefined || val === '') return '（空）';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    if (!val.length) return '（空列表）';
    if (val.every(x => typeof x !== 'object' || x === null)) {
      return `共 ${val.length} 项：${val.slice(0, 6).join('，')}${val.length > 6 ? ' …' : ''}`;
    }
    return `共 ${val.length} 行数据\n${JSON.stringify(val.slice(0, 5), null, 2)}${val.length > 5 ? '\n…（更多请展开原始 JSON 查看）' : ''}`;
  }
  return JSON.stringify(val, null, 2);
}

let currentOutputView = 'readable';

function setOutputView(mode = 'readable') {
  currentOutputView = mode === 'json' ? 'json' : 'readable';
  const readableEl = $('run-output-readable');
  const preEl = $('run-output-pre');
  const copyBtn = $('btn-copy-output');
  if (readableEl) readableEl.hidden = currentOutputView !== 'readable';
  if (preEl) preEl.hidden = currentOutputView !== 'json';
  if (copyBtn) copyBtn.hidden = currentOutputView !== 'json';
  document.querySelectorAll('#output-view-tabs [data-out-tab]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.outTab === currentOutputView);
  });
}

function renderRunOutput({ ok, res = null, requestError = null, elapsed = 0, failedTopIdx = null, errDetail = '' }) {
  const readableEl = $('run-output-readable');
  const preEl = $('run-output-pre');
  const shotWrap = $('run-screenshot-wrap');
  const shotImg = $('run-error-screenshot');
  if (!readableEl) return;

  $('run-output-panel').hidden = false;
  if ($('run-output-empty')) $('run-output-empty').hidden = true;
  if ($('output-view-tabs')) $('output-view-tabs').hidden = false;
  if (shotWrap) shotWrap.hidden = true;
  setOutputView('readable');

  const steps = store.currentRule?.payload?.steps || [];
  const stepLogs = res?.data?.stepLog || [];
  const values = res?.data?.values || {};
  const parts = [];

  const formatJsonCompact = (obj) => JSON.stringify(obj, (key, val) => {
    if (typeof val === 'string' && val.startsWith('data:image/') && val.length > 200) {
      const kb = Math.max(1, Math.round(val.length / 1024));
      return `${val.slice(0, 32)}... <已折叠约 ${kb}KB 图片数据，请在「可视化结果」中预览或下载>`;
    }
    return val;
  }, 2);

  if (requestError) {
    parts.push(`
      <div class="out-alert out-alert-fail">
        <div class="out-alert-head">
          <span class="out-badge fail">请求异常</span>
          <span class="out-alert-title">无法完成流程运行</span>
        </div>
        <div class="out-alert-msg">${escapeHtml(requestError.message || String(requestError))}</div>
      </div>
    `);
    if (preEl) preEl.textContent = JSON.stringify({ ok: false, error: requestError.message || String(requestError) }, null, 2);
  } else if (!ok) {
    const stepObj = (failedTopIdx != null && steps[failedTopIdx]) ? steps[failedTopIdx] : null;
    const stepTitle = failedTopIdx != null
      ? `第 ${failedTopIdx + 1} 步${stepObj ? `「${stepLabel(stepObj.type)}」` : ''}执行失败`
      : '流程执行失败';
    const codeTag = res?.errorCode ? `<span class="out-code">${escapeHtml(res.errorCode)}</span>` : '';
    const jumpBtn = failedTopIdx != null
      ? `<button type="button" class="btn sm" data-out-jump="${failedTopIdx}">定位到出错步骤</button>`
      : '';
    parts.push(`
      <div class="out-alert out-alert-fail">
        <div class="out-alert-head">
          <span class="out-badge fail">失败</span>
          <span class="out-alert-title">${escapeHtml(stepTitle)}</span>
          ${codeTag}
          <span style="flex:1;"></span>
          ${jumpBtn}
        </div>
        <div class="out-alert-msg">${escapeHtml(errDetail || '未知错误')}</div>
      </div>
    `);
    if (preEl) preEl.textContent = formatJsonCompact(res);
    if (shotWrap && shotImg && isSafeImageDataUrl(res?.meta?.errorScreenshot)) {
      const safeShot = res.meta.errorScreenshot;
      shotImg.src = safeShot;
      shotImg.onclick = () => window.open(safeShot, '_blank', 'noopener,noreferrer');
      shotWrap.hidden = false;
    }
  } else {
    const hasWarn = stepLogs.some(x => x.ignored || x.skippedError || x.warning);
    parts.push(`
      <div class="out-alert ${hasWarn ? 'out-alert-warn' : 'out-alert-ok'}">
        <div class="out-alert-head">
          <span class="out-badge ${hasWarn ? 'warn' : 'ok'}">${hasWarn ? '含警告' : '成功'}</span>
          <span class="out-alert-title">${hasWarn ? '流程执行完成（部分步骤触发了异常忽略或兜底）' : `流程执行成功 · 共执行 ${stepLogs.length} 步`}</span>
          <span class="out-code">耗时 ${elapsed}ms</span>
        </div>
      </div>
    `);
    if (preEl) preEl.textContent = formatJsonCompact(res.data);
  }

  // 提取结果键值表（支持图片缩略图预览 + 二维/对象数组表格视图与一键导出 CSV）
  const valueEntries = Object.entries(values);
  const imageValuesMap = new Map();
  const tableValuesMap = new Map();
  const extractTabularData = (val) => {
    if (!Array.isArray(val) || !val.length) return null;
    if (Array.isArray(val[0])) {
      const rows = val.map(r => (Array.isArray(r) ? r.map(c => (c == null ? '' : String(c))) : [String(r ?? '')]));
      const headers = rows[0].map((h, i) => h || `列 ${i + 1}`);
      return { headers, rows: rows.slice(1) };
    }
    if (val[0] && typeof val[0] === 'object' && val[0].__type !== 'WebElement' && val[0].__type !== 'WebBrowser') {
      const keySet = new Set();
      val.slice(0, 50).forEach(item => {
        if (item && typeof item === 'object') Object.keys(item).forEach(k => keySet.add(k));
      });
      const headers = Array.from(keySet);
      if (!headers.length) return null;
      const rows = val.map(item => headers.map(h => {
        const cell = item && typeof item === 'object' ? item[h] : '';
        return cell == null ? '' : (typeof cell === 'object' ? JSON.stringify(cell) : String(cell));
      }));
      return { headers, rows };
    }
    return null;
  };
  if (valueEntries.length) {
    const rowsHtml = valueEntries.map(([k, v], vIdx) => {
      if (isSafeImageDataUrl(v)) {
        imageValuesMap.set(vIdx, { name: k, dataUrl: v });
        const kb = Math.max(1, Math.round(v.length * 0.75 / 1024));
        return `
          <div class="out-kv-row out-kv-row-img">
            <div class="out-kv-key" title="${escapeHtml(k)}">${escapeHtml(k)}</div>
            <div class="out-kv-val out-img-cell">
              <img class="out-kv-thumb" src="${escapeHtml(v)}" alt="${escapeHtml(k)}" data-out-img="${vIdx}" title="点击放大查看原图" />
              <div class="out-img-actions">
                <span class="out-img-meta">网页截图 · 约 ${kb} KB</span>
                <div style="display:flex;gap:6px;margin-top:4px;">
                  <button type="button" class="btn sm" data-out-img="${vIdx}">查看大图</button>
                  <a class="btn sm" href="${escapeHtml(v)}" download="${escapeHtml(k)}.png">下载图片</a>
                </div>
              </div>
            </div>
          </div>
        `;
      }
      const tab = extractTabularData(v);
      if (tab && tab.rows.length > 0) {
        tableValuesMap.set(vIdx, { name: k, ...tab });
        const previewRows = tab.rows.slice(0, 6);
        return `
          <div class="out-kv-row out-kv-row-table">
            <div class="out-kv-key" title="${escapeHtml(k)}">${escapeHtml(k)}</div>
            <div class="out-kv-val out-table-wrap">
              <div class="out-table-bar">
                <span class="out-img-meta">数据表 · ${tab.rows.length} 行 × ${tab.headers.length} 列</span>
                <button type="button" class="btn sm" data-out-csv="${vIdx}">导出 CSV</button>
              </div>
              <div class="out-table-scroll">
                <table class="out-mini-table">
                  <thead><tr>${tab.headers.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
                  <tbody>${previewRows.map(r => `<tr>${r.map(c => `<td title="${escapeHtml(c)}">${escapeHtml(c.slice(0, 80))}</td>`).join('')}</tr>`).join('')}</tbody>
                </table>
              </div>
              ${tab.rows.length > 6 ? `<div class="out-img-meta" style="margin-top:4px;">仅预览前 6 行，点击「导出 CSV」下载全部 ${tab.rows.length} 行</div>` : ''}
            </div>
          </div>
        `;
      }
      return `
        <div class="out-kv-row">
          <div class="out-kv-key" title="${escapeHtml(k)}">${escapeHtml(k)}</div>
          <div class="out-kv-val">${escapeHtml(formatReadableValue(v))}</div>
        </div>
      `;
    }).join('');
    parts.push(`
      <div class="out-section">
        <div class="out-section-title">提取结果 (${valueEntries.length})</div>
        <div class="out-kv-list">${rowsHtml}</div>
      </div>
    `);
  }

  // 步骤执行明细
  if (stepLogs.length) {
    const itemsHtml = stepLogs.map((entry, i) => {
      const idx = entry.topIndex != null ? entry.topIndex : i;
      const isIgnored = Boolean(entry.ignored || entry.skippedError);
      const isWarn = isIgnored || Boolean(entry.warning);
      const isFail = !entry.ok && !isIgnored;
      const cls = isFail ? 'fail' : (isWarn ? 'warn' : 'ok');
      const statusText = isFail ? '失败' : (isWarn ? '警告' : '成功');
      const isSub = Boolean(entry.subflow);
      const stepNumLabel = isSub ? '↳' : `#${idx + 1}`;
      const typeName = isSub
        ? `[子流程: ${entry.subflow}] ${entry.type ? stepLabel(entry.type) : '步骤'}`
        : (entry.type ? stepLabel(entry.type) : (steps[idx] ? stepLabel(steps[idx].type) : '步骤'));
      let detailText = '';
      if (isFail) detailText = entry.error || '执行失败';
      else if (isIgnored) detailText = `已忽略异常继续：${entry.error || entry.skippedError || ''}`;
      else if (entry.warning) detailText = entry.warning;
      else if (entry.detail) detailText = entry.detail;
      else if (entry.usedSelector) detailText = `命中 ${entry.usedSelector}`;
      else if (entry.url) detailText = entry.url;
      else if (entry.iterations != null) detailText = `执行 ${entry.iterations} 轮`;
      else detailText = '已完成';

      const metaTags = [];
      if (entry.durationMs != null) metaTags.push(`${entry.durationMs}ms`);
      if (entry.framePath && entry.framePath !== 'top') metaTags.push(entry.framePath);
      if (entry.matchedCount != null) metaTags.push(`命中:${entry.matchedCount}`);
      if (entry.errorCategory) metaTags.push(entry.errorCategory);
      if (entry.postcondition) metaTags.push(`后置:${entry.postcondition}`);
      const metaSuffix = metaTags.length ? ` [${metaTags.join(' · ')}]` : '';
      const fullDetail = `${detailText}${metaSuffix}`;

      return `
        <div class="out-step-row ${cls}" title="${escapeHtml(entry.stepId ? `stepId: ${entry.stepId}\n` : '')}${escapeHtml(fullDetail)}">
          <span class="out-step-num">${stepNumLabel}</span>
          <span class="out-badge ${cls}">${statusText}</span>
          <span class="out-step-type">${escapeHtml(typeName)}</span>
          <span class="out-step-detail" title="${escapeHtml(fullDetail)}">${escapeHtml(fullDetail)}</span>
        </div>
      `;
    }).join('');
    parts.push(`
      <div class="out-section">
        <div class="out-section-title" style="display:flex;align-items:center;justify-content:space-between;">
          <span>步骤执行明细 (${stepLogs.length})</span>
          <button type="button" class="btn sm" data-export-diag>导出诊断 JSON</button>
        </div>
        <div class="out-step-list">${itemsHtml}</div>
      </div>
    `);
  }

  readableEl.innerHTML = parts.join('');
  readableEl.querySelector('[data-export-diag]')?.addEventListener('click', () => {
    const diagPayload = {
      exportedAt: new Date().toISOString(),
      ruleId: store.currentRule?.id || '',
      ruleName: store.currentRule?.name || '',
      taskId: res?.taskId || '',
      state: res?.state || (ok ? 'succeeded' : 'failed'),
      errorCode: res?.errorCode || null,
      error: res?.error || null,
      meta: res?.meta || {},
      stepLog: stepLogs,
      diagnostics: res?.data?.diagnostics || {},
    };
    const blob = new Blob([JSON.stringify(diagPayload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bridge_diag_${store.currentRule?.id || 'run'}_${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出执行诊断 JSON');
  });
  readableEl.querySelectorAll('[data-out-img]').forEach(el => {
    el.addEventListener('click', () => {
      const item = imageValuesMap.get(Number(el.getAttribute('data-out-img')));
      if (!item) return;
      const win = window.open('', '_blank', 'noopener,noreferrer');
      if (win) {
        win.document.title = item.name;
        const img = win.document.createElement('img');
        img.src = item.dataUrl;
        img.style.cssText = 'max-width:100%;height:auto;display:block;margin:16px auto;box-shadow:0 4px 20px rgba(0,0,0,0.18);';
        win.document.body.style.cssText = 'margin:0;background:#0f172a;padding:16px;';
        win.document.body.appendChild(img);
      }
    });
  });
  readableEl.querySelectorAll('[data-out-csv]').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = tableValuesMap.get(Number(btn.getAttribute('data-out-csv')));
      if (!tab) return;
      const escCsv = (v) => {
        const s = String(v ?? '');
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [tab.headers.map(escCsv).join(','), ...tab.rows.map(r => r.map(escCsv).join(','))];
      const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${tab.name || 'data'}_${Date.now()}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      showToast(`已导出 ${tab.rows.length} 行 CSV 数据`);
    });
  });
  readableEl.querySelectorAll('[data-out-jump]').forEach(btn => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-out-jump'));
      selectStep(idx);
      document.querySelector(`.step-row[data-step-idx="${idx}"]`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });
}

async function saveCurrentRule() {
  syncHeaderFields();
  const res = await api('POST', '/bridge/rules', store.currentRule);
  store.currentRule = res.rule;
  store.selectedRuleId = res.rule.id;
  markDirty(false);
  const verLabel = $('editor-version-label');
  if (verLabel) {
    verLabel.textContent = `版本 v${Number(res.rule.version) || 1}${res.rule.hasUnpublishedChanges ? '*' : ''}`;
  }
  // 若从新建变为已保存，静默更新 URL Hash 为正式 ID
  const expectedHash = `#/editor/${encodeURIComponent(res.rule.id)}`;
  if (location.hash !== expectedHash) {
    history.replaceState(null, '', expectedHash);
  }
  await store.refreshAll();
  return res.rule;
}

let runOptionsExternalRule = null;

export function openRunOptionsDialog(targetRule = null) {
  const dlg = $('run-options-dialog');
  if (!dlg) return;
  runOptionsExternalRule = targetRule || null;
  const rule = targetRule || store.currentRule;
  if (!rule) return;
  const sub = $('run-options-sub');
  if (sub) {
    sub.textContent = `为流程「${rule.name || '未命名流程'}」指定运行使用的在线浏览器与静默打开方式。`;
  }
  const clientSel = $('rule-target-client');
  const modeSel = $('rule-silent-mode');
  if (clientSel) {
    clientSel.value = rule.payload?.targetClientId || '';
    clientSel.dispatchEvent(new Event('change'));
  }
  if (modeSel) {
    modeSel.value = rule.payload?.silentMode || '';
    modeSel.dispatchEvent(new Event('change'));
  }
  const autoCloseEl = $('rule-auto-close-tabs');
  if (autoCloseEl) autoCloseEl.checked = Boolean(rule.payload?.autoCloseTabs);
  dlg.showModal();
}

export function initEditorView() {
  $('btn-back-flows')?.addEventListener('click', () => void leaveEditorWithGuard('flows'));

  // 点击顶栏流程名称 / 编辑铅笔 -> 弹出「流程信息」弹窗（同时编辑流程名与说明）
  const flowInfoDlg = $('flow-settings-dialog');
  const openFlowInfoDialog = () => {
    if (!store.currentRule) return;
    $('rule-name').value = store.currentRule.name || '';
    $('rule-desc').value = store.currentRule.description || '';
    if ($('rule-group')) {
      $('rule-group').value = store.currentRule.group || '';
      const dl = $('flow-group-datalist');
      if (dl) {
        const groups = Array.from(new Set((store.rules || []).map(r => (r.group || '').trim()).filter(Boolean)));
        dl.innerHTML = groups.map(g => `<option value="${escapeHtml(g)}"></option>`).join('');
      }
    }
    flowInfoDlg?.showModal();
    requestAnimationFrame(() => $('rule-name')?.focus());
  };
  $('rule-title-box')?.addEventListener('click', openFlowInfoDialog);
  flowInfoDlg?.addEventListener('close', () => {
    if (flowInfoDlg.returnValue !== 'ok' || !store.currentRule) return;
    const nextName = $('rule-name').value.trim() || '未命名流程';
    const nextDesc = $('rule-desc').value.trim();
    const nextGroup = $('rule-group') ? $('rule-group').value.trim() : (store.currentRule.group || '');
    if (nextName !== store.currentRule.name || nextDesc !== (store.currentRule.description || '') || nextGroup !== (store.currentRule.group || '')) {
      store.currentRule.name = nextName;
      store.currentRule.description = nextDesc;
      store.currentRule.group = nextGroup;
      if ($('rule-name-display')) $('rule-name-display').textContent = nextName;
      markDirty(true);
    }
  });

  // 顶栏与流程列表页共用的「执行配置」弹窗
  const runOptionsDlg = $('run-options-dialog');
  $('btn-open-run-options')?.addEventListener('click', () => openRunOptionsDialog(null));
  runOptionsDlg?.addEventListener('close', async () => {
    if (runOptionsDlg.returnValue !== 'ok') {
      runOptionsExternalRule = null;
      return;
    }
    const nextClient = $('rule-target-client')?.value || '';
    const nextSilent = $('rule-silent-mode')?.value || '';
    const nextAutoClose = Boolean($('rule-auto-close-tabs')?.checked);
    if (runOptionsExternalRule) {
      const target = JSON.parse(JSON.stringify(runOptionsExternalRule));
      runOptionsExternalRule = null;
      if (!target.payload) target.payload = {};
      if (nextClient) target.payload.targetClientId = nextClient;
      else delete target.payload.targetClientId;
      if (nextSilent) target.payload.silentMode = nextSilent;
      else delete target.payload.silentMode;
      if (nextAutoClose) target.payload.autoCloseTabs = true;
      else delete target.payload.autoCloseTabs;
      try {
        await api('POST', '/bridge/rules', { ...target, commitMessage: '更新执行配置' });
        showToast(`已更新流程「${target.name}」的执行配置`);
        await store.refreshAll({ forceSyncCurrent: true });
      } catch (err) {
        showToast(`保存执行配置失败：${err.message}`, true);
      }
      return;
    }
    if (!store.currentRule) return;
    const prevClient = store.currentRule.payload.targetClientId || '';
    const prevSilent = store.currentRule.payload.silentMode || '';
    const prevAutoClose = Boolean(store.currentRule.payload.autoCloseTabs);
    if (nextClient) store.currentRule.payload.targetClientId = nextClient;
    else delete store.currentRule.payload.targetClientId;
    if (nextSilent) store.currentRule.payload.silentMode = nextSilent;
    else delete store.currentRule.payload.silentMode;
    if (nextAutoClose) store.currentRule.payload.autoCloseTabs = true;
    else delete store.currentRule.payload.autoCloseTabs;
    if (prevClient !== nextClient || prevSilent !== nextSilent || prevAutoClose !== nextAutoClose) {
      markDirty(true);
    }
  });

  // 顶栏「历史版本」弹窗与一键回滚
  const versionsDlg = $('versions-dialog');
  const openVersionsDialog = async () => {
    if (!store.currentRule?.id) {
      showToast('请先保存流程，保存变更后即可查看和回滚历史版本', true);
      return;
    }
    const listEl = $('versions-list');
    const subEl = $('versions-dialog-sub');
    if (listEl) listEl.innerHTML = '<div class="var-empty">正在加载历史版本…</div>';
    versionsDlg?.showModal();
    try {
      const res = await api('GET', `/bridge/rules/${encodeURIComponent(store.currentRule.id)}/versions`);
      const curVer = Number(res.currentVersion) || Number(store.currentRule.version) || 1;
      const headCid = String(res.headCommitId || store.currentRule.headCommitId || '');
      const hasUnpub = Boolean(res.hasUnpublishedChanges || store.currentRule.hasUnpublishedChanges || store.isDirty);
      const versions = res.versions || [];
      if (subEl) {
        subEl.textContent = `当前版本：v${curVer}${headCid ? ` (#${headCid})` : ''} · 共 ${versions.length} 个已发布版本${hasUnpub ? ' · 有未发版改动' : ' · 已同步最新'}`;
      }
      const pubBtn = $('btn-publish-version');
      if (pubBtn) pubBtn.disabled = false;
      if (!listEl) return;
      if (!versions.length) {
        listEl.innerHTML = '<div class="var-empty">暂无提交记录。保存流程后会自动创建初始提交。</div>';
        return;
      }
      const FIELD_LABELS = {
        url: '网址', urlType: '网址来源', cookieMode: 'Cookie模式', cookieJson: 'Cookie JSON',
        cookieName: 'Cookie名', value: '值', label: '备注', timeoutSec: '加载超时', timeoutMs: '超时',
        onTimeout: '超时处理', waitForLoad: '等待加载', selectors: '定位器', elementId: '目标元素',
        browserVar: '网页对象', outputVar: '输出变量', name: '变量名', disabled: '禁用状态',
        saveFile: '保存文件', filename: '文件名', delayBeforeMs: '前延迟', delayAfterMs: '后延迟',
        errorHandling: '错误处理', code: '脚本代码',
      };

      listEl.innerHTML = versions.map((v, vIdx) => {
        const cid = String(v.commitId || v.versionId || '');
        const vnum = Number(v.version) || 1;
        const isHead = Boolean(v.isHead || (headCid && cid === headCid));
        const dt = v.savedAt ? new Date(v.savedAt).toLocaleString() : '';
        const diff = v.diff || {};
        const diffParts = [];
        if (diff.added) diffParts.push(`<span class="git-diff-stat add">+${diff.added}</span>`);
        if (diff.removed) diffParts.push(`<span class="git-diff-stat del">-${diff.removed}</span>`);
        if (diff.modified) diffParts.push(`<span class="git-diff-stat mod">~${diff.modified}</span>`);
        const branchedFrom = (v.parentVersion && Number(v.parentVersion) !== vnum - 1)
          ? `<span class="git-parent-badge" title="基于旧版本修改产生的新提交">基于 v${Number(v.parentVersion)}</span>`
          : '';
        const stepsPreview = Array.isArray(v.stepsPreview) ? v.stepsPreview : [];
        const hasParent = Boolean(v.parentId || vIdx + 1 < versions.length);
        let liveStepIdx = 0;
        let changedRowCount = 0;
        const previewRows = stepsPreview.map((st) => {
          const status = st.status || (hasParent ? 'same' : 'added');
          const idxLabel = status === 'removed' ? '-' : `${++liveStepIdx}.`;
          const isChanged = status !== 'same';
          if (isChanged) changedRowCount += 1;
          const rowCls = status === 'added'
            ? 'git-step-added'
            : (status === 'modified' ? 'git-step-modified' : (status === 'removed' ? 'git-step-removed' : ''));
          const statusBadge = status === 'added'
            ? '<span class="git-step-status add">+ 新增</span>'
            : (status === 'modified'
              ? '<span class="git-step-status mod">~ 修改</span>'
              : (status === 'removed' ? '<span class="git-step-status del">- 删除</span>' : ''));
          const fieldsHint = Array.isArray(st.changedFields) && st.changedFields.length
            ? `（改了: ${st.changedFields.map(f => FIELD_LABELS[f] || f).join('、')}）`
            : '';
          const smText = `${st.summary || ''}${fieldsHint}`;
          const kw = `${idxLabel} ${stepLabel(st.type)} ${smText} ${status}`.toLowerCase();
          return `<div class="git-step-line ${rowCls}" data-is-diff="${isChanged ? '1' : '0'}" data-kw="${escapeHtml(kw)}"><span class="git-step-idx">${escapeHtml(idxLabel)}</span>${statusBadge}<span class="git-step-tp">${escapeHtml(stepLabel(st.type))}</span><span class="git-step-sm" title="${escapeHtml(smText)}">${escapeHtml(smText)}</span></div>`;
        }).join('');
        const defaultOnlyDiff = hasParent && changedRowCount > 0 && stepsPreview.length > 8;
        const showFilter = stepsPreview.length > 10;
        const showToolbar = (hasParent && changedRowCount > 0) || showFilter;

        return `
          <div class="git-commit-item ${isHead ? 'is-head' : ''}">
            <div class="git-rail">
              <span class="git-node-dot"></span>
              <span class="git-node-line"></span>
            </div>
            <div class="git-commit-card">
              <div class="git-commit-head">
                <div class="git-commit-title-group">
                  <span class="flow-ver-pill ${isHead ? 'head' : ''}">v${vnum}</span>
                  <code class="git-hash">#${escapeHtml(cid)}</code>
                  ${isHead ? '<span class="git-head-badge">HEAD</span>' : ''}
                  ${branchedFrom}
                  <span class="git-commit-msg">${escapeHtml(v.message || '更新流程')}</span>
                </div>
                <div class="git-commit-actions">
                  ${isHead
                    ? '<span class="git-current-tag">当前版本</span>'
                    : `<button type="button" class="btn sm" data-checkout-ver="${escapeHtml(cid)}" data-checkout-num="${vnum}">切换到此版本</button>`
                  }
                </div>
              </div>
              <div class="git-commit-meta">
                <span>${escapeHtml(dt)}</span>
                <span>· ${Number(v.stepCount) || 0} 步</span>
                ${diffParts.length ? `<span class="git-diff-group">${diffParts.join('')}</span>` : ''}
              </div>
              ${stepsPreview.length ? `
                <details class="git-steps-details">
                  <summary>查看此版本步骤 (${Number(v.stepCount) || liveStepIdx}${hasParent && changedRowCount > 0 ? ` · ${changedRowCount} 处变更` : ''})</summary>
                  ${showToolbar ? `
                    <div class="git-steps-toolbar">
                      ${showFilter ? '<input type="search" class="git-steps-filter" placeholder="搜索指令或参数…" />' : ''}
                      ${hasParent && changedRowCount > 0 ? `<label class="git-steps-only-diff"><input type="checkbox" class="git-only-diff-chk" ${defaultOnlyDiff ? 'checked' : ''} /><span>只看本版变更 (${changedRowCount})</span></label>` : ''}
                    </div>
                  ` : ''}
                  <div class="git-steps-list">${previewRows}</div>
                </details>
              ` : ''}
            </div>
          </div>
        `;
      }).join('');

      // 绑定版本步骤长列表的「只看变更」与「搜索过滤」
      listEl.querySelectorAll('.git-steps-details').forEach(det => {
        const filterInp = det.querySelector('.git-steps-filter');
        const diffChk = det.querySelector('.git-only-diff-chk');
        const rows = Array.from(det.querySelectorAll('.git-step-line'));
        const applyFilter = () => {
          const q = (filterInp?.value || '').trim().toLowerCase();
          const onlyDiff = Boolean(diffChk && diffChk.checked);
          for (const r of rows) {
            const matchDiff = !onlyDiff || r.dataset.isDiff === '1';
            const matchQ = !q || (r.dataset.kw || '').includes(q);
            r.style.display = (matchDiff && matchQ) ? '' : 'none';
          }
        };
        if (diffChk) diffChk.addEventListener('change', applyFilter);
        if (filterInp) filterInp.addEventListener('input', applyFilter);
        applyFilter();
      });

      listEl.querySelectorAll('[data-checkout-ver]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const cid = btn.dataset.checkoutVer;
          const vnum = btn.dataset.checkoutNum;
          if (store.isDirty || store.currentRule?.hasUnpublishedChanges) {
            const ok = await showConfirm({
              title: `切换到版本 v${vnum}`,
              message: `当前流程有尚未发布为版本的改动，切换到 v${vnum} (#${cid}) 将覆盖当前工作区内容，是否继续？`,
              confirmText: '覆盖并切换',
              danger: true,
            });
            if (!ok) return;
          }
          btn.disabled = true;
          try {
            const r = await api('POST', `/bridge/rules/${encodeURIComponent(store.currentRule.id)}/versions/${encodeURIComponent(cid)}/checkout`, {});
            versionsDlg?.close();
            await store.refreshAll({ forceSyncCurrent: true });
            if (r.rule) openRule(r.rule, { skipHash: true });
            showToast(`已切换 HEAD 至 v${vnum} (#${cid})`);
          } catch (err) {
            showToast(`切换失败：${err.message}`, true);
          } finally {
            btn.disabled = false;
          }
        });
      });
    } catch (err) {
      if (listEl) listEl.innerHTML = `<div class="var-empty">加载失败：${escapeHtml(err.message)}</div>`;
    }
  };
  $('btn-open-versions')?.addEventListener('click', () => void openVersionsDialog());
  $('btn-publish-version')?.addEventListener('click', async () => {
    if (!store.currentRule?.id) {
      showToast('请先保存流程后再发布版本', true);
      return;
    }
    const pubBtn = $('btn-publish-version');
    const msgInp = $('versions-publish-msg');
    if (pubBtn) pubBtn.disabled = true;
    try {
      if (store.isDirty) {
        await saveCurrentRule();
      }
      const message = (msgInp?.value || '').trim();
      const pub = await api('POST', `/bridge/rules/${encodeURIComponent(store.currentRule.id)}/versions`, { message });
      if (pub.rule) {
        store.currentRule = pub.rule;
        const verLabel = $('editor-version-label');
        if (verLabel) verLabel.textContent = `版本 v${Number(pub.rule.version) || 1}`;
      }
      if (msgInp) msgInp.value = '';
      await store.refreshAll();
      showToast(`已发布新版本 v${Number(pub.version || pub.rule?.version) || 1}`);
      await openVersionsDialog();
    } catch (err) {
      showToast(err.message || '发布版本失败', true);
    } finally {
      if (pubBtn) pubBtn.disabled = false;
    }
  });

  let varsCollapsed = false;
  const setVarsCollapsed = (collapsed) => {
    varsCollapsed = Boolean(collapsed);
    const sec = $('insp-vars-section');
    const body = $('insp-vars-body');
    const sp = $('splitter-insp-vars');
    const btn = $('btn-toggle-vars-section');
    if (sec) sec.classList.toggle('collapsed', varsCollapsed);
    if (body) body.hidden = varsCollapsed;
    if (sp) sp.hidden = varsCollapsed;
    if (btn) btn.textContent = varsCollapsed ? '展开' : '收起';
  };
  $('btn-toggle-vars-section')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setVarsCollapsed(!varsCollapsed);
  });
  $('insp-vars-head')?.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    setVarsCollapsed(!varsCollapsed);
  });

  // 顶部流程名称由点击 #rule-title-box 弹出「流程信息」弹窗统一编辑

  // 底部运行结果抽屉开关 + 结果明细 / 原始 JSON 切换
  const toggleDock = () => setOutputDockOpen(!store.outputDockOpen);
  $('btn-toggle-output-dock')?.addEventListener('click', (e) => { e.stopPropagation(); toggleDock(); });
  $('output-dock-bar')?.addEventListener('click', toggleDock);
  document.querySelectorAll('#output-view-tabs [data-out-tab]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!store.outputDockOpen) setOutputDockOpen(true);
      setOutputView(btn.dataset.outTab);
    });
  });
  $('btn-copy-output')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    await navigator.clipboard.writeText($('run-output-pre').textContent || '');
    showToast('已复制原始 JSON');
  });

  // 代码与导出预览弹窗（Python 调用代码 / 流程 JSON）
  let currentCodeTab = 'python';
  const buildPythonCode = (rule) => {
    const ruleId = rule.id || '<保存后自动生成流程ID>';
    const paramsLiteral = rule.payload?.params && Object.keys(rule.payload.params).length
      ? JSON.stringify(rule.payload.params, null, 0)
      : '{}';
    return [
      'from sdk.python.bridge_server import BridgeClient',
      '',
      'import os',
      `client = BridgeClient(base_url="${location.origin}", api_token=os.environ.get("BRIDGE_API_TOKEN", "<请填入 data/tokens.json 中的 apiToken>"))`,
      `result = client.run_rule(${JSON.stringify(ruleId)}, params=${paramsLiteral})`,
      'print(result["data"]["values"])',
    ].join('\n');
  };
  const renderCodePreview = (tab = currentCodeTab) => {
    currentCodeTab = tab === 'json' ? 'json' : 'python';
    syncHeaderFields();
    document.querySelectorAll('#code-preview-tabs [data-code-tab]').forEach(b => {
      b.classList.toggle('active', b.dataset.codeTab === currentCodeTab);
    });
    const noteEl = $('code-preview-note');
    const preEl = $('code-preview-content');
    const copyBtn = $('btn-copy-preview-code');
    if (currentCodeTab === 'python') {
      const unsaved = !store.currentRule?.id;
      if (noteEl) {
        noteEl.textContent = unsaved
          ? '提示：当前流程尚未保存，保存后会自动填充正式流程 ID。'
          : `通过 Python SDK 远程触发当前流程（ID: ${store.currentRule.id}）`;
      }
      if (preEl) preEl.textContent = buildPythonCode(store.currentRule);
      if (copyBtn) copyBtn.textContent = '复制 Python 代码';
    } else {
      if (noteEl) noteEl.textContent = '当前流程的完整可执行步骤定义（可直接用于导入/备份）。';
      if (preEl) preEl.textContent = JSON.stringify(store.currentRule.payload, null, 2);
      if (copyBtn) copyBtn.textContent = '复制流程 JSON';
    }
  };
  $('btn-open-code-preview')?.addEventListener('click', () => {
    if (!store.currentRule) return;
    renderCodePreview('python');
    $('code-preview-dialog')?.showModal();
  });
  document.querySelectorAll('#code-preview-tabs [data-code-tab]').forEach(btn => {
    btn.addEventListener('click', () => renderCodePreview(btn.dataset.codeTab));
  });
  $('btn-copy-preview-code')?.addEventListener('click', async () => {
    const text = $('code-preview-content')?.textContent || '';
    if (!text) return;
    await navigator.clipboard.writeText(text);
    const btn = $('btn-copy-preview-code');
    const orig = btn.textContent;
    btn.textContent = '已复制 ✓';
    setTimeout(() => { btn.textContent = orig; }, 1400);
  });

  $('btn-undo')?.addEventListener('click', () => undoFlowEdit());
  $('btn-redo')?.addEventListener('click', () => redoFlowEdit());

  $('btn-add-var')?.addEventListener('click', (e) => {
    e.stopPropagation();
    pushUndoSnapshot();
    if (varsCollapsed) setVarsCollapsed(false);
    store.flowVars.push({ key: '', value: '', type: 'str' });
    syncFlowVarsToPayload();
    markDirty(true);
    renderFlowVars();
  });

  $('cmd-search')?.addEventListener('input', (e) => {
    const kw = (e.target.value || '').trim().toLowerCase();
    document.querySelectorAll('.cmd-group').forEach(grp => {
      let anyVisible = false;
      grp.querySelectorAll('.cmd-item').forEach(btn => {
        const hay = `${btn.textContent || ''} ${btn.dataset.kw || ''}`.toLowerCase();
        const show = !kw || hay.includes(kw);
        btn.hidden = !show;
        if (show) anyVisible = true;
      });
      grp.hidden = !anyVisible;
      if (kw && anyVisible) grp.open = true;
    });
  });

  document.querySelectorAll('[data-add-step]').forEach(btn => {
    btn.draggable = true;
    btn.addEventListener('dragstart', (e) => {
      dragState = { kind: 'palette', stepType: btn.dataset.addStep };
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData('text/plain', `palette:${btn.dataset.addStep}`);
      btn.classList.add('dragging');
    });
    btn.addEventListener('dragend', () => {
      dragState = null;
      clearDragIndicators();
    });
    btn.addEventListener('click', () => {
      if (!store.currentRule) return;
      const stepsArr = store.currentRule.payload.steps;
      const insertIdx = stepsArr.length;
      stepsArr.push(...createStepsForInsert(btn.dataset.addStep, stepsArr, insertIdx));
      store.selectedStepIndex = insertIdx;
      store.stepConfigTab = 'general';
      store.lastRunDiagnostics = null;
      store.lastRunSummary = null;
      markDirty(true);
      renderRunBanner();
      renderStepsEditor();
      $('tail-drop-zone')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  });

  const editorWorkspaceEl = $('editor-workspace');
  if (editorWorkspaceEl) {
    editorWorkspaceEl.addEventListener('dragover', (e) => {
      if (!store.currentRule) return;
      const topSteps = store.currentRule.payload?.steps;
      if (!topSteps || !canDropInto(topSteps)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = dragState.kind === 'palette' ? 'copy' : 'move';
      clearDropLines();
      const tail = $('tail-drop-zone');
      if (tail) tail.classList.add('drop-tail');
      else $('steps-container')?.classList.add('drop-tail');
    });
    editorWorkspaceEl.addEventListener('dragleave', (e) => {
      if (!editorWorkspaceEl.contains(e.relatedTarget)) {
        $('tail-drop-zone')?.classList.remove('drop-tail');
        $('steps-container')?.classList.remove('drop-tail');
      }
    });
    editorWorkspaceEl.addEventListener('drop', (e) => {
      if (!store.currentRule) return;
      const topSteps = store.currentRule.payload?.steps;
      if (!topSteps || !canDropInto(topSteps)) return;
      e.preventDefault();
      commitDrop(topSteps, topSteps.length);
    });
  }

  $('btn-save-rule')?.addEventListener('click', async () => {
    try {
      const saved = await saveCurrentRule();
      showToast(`已保存流程「${saved.name}」`);
    } catch (err) {
      showToast(`保存失败：${err.message}`, true);
    }
  });

  $('btn-stop-rule')?.addEventListener('click', async () => {
    const tid = store.activeTaskId;
    if (!tid) return;
    const stopBtn = $('btn-stop-rule');
    if (stopBtn) stopBtn.disabled = true;
    try {
      await api('POST', `/bridge/tasks/${encodeURIComponent(tid)}/cancel`, {});
      showToast('已发送停止请求，正在等待浏览器确认停止…');
    } catch (err) {
      showToast(`停止失败：${err.message}`, true);
    } finally {
      if (stopBtn) stopBtn.disabled = false;
    }
  });

  $('btn-run-rule')?.addEventListener('click', async () => {
    syncHeaderFields();
    const steps = store.currentRule.payload.steps || [];
    if (!steps.length) { showToast('请至少添加 1 个步骤后再运行', true); return; }
    const checkRes = validateFlow(steps);
    if (checkRes.firstErrorIdx >= 0) {
      selectStep(checkRes.firstErrorIdx);
      document.querySelector(`.step-row[data-step-idx="${checkRes.firstErrorIdx}"]`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast(`第 ${checkRes.firstErrorIdx + 1} 步配置有误：${checkRes.firstErrorMsg}`, true);
      return;
    }
    const nonPageHead = new Set([
      'try_block', 'catch_block', 'finally_block', 'end_try',
      'if_block', 'else_if_block', 'else_block', 'end_if',
      'loop_times', 'loop_list', 'loop_dict', 'loop_while', 'break_loop', 'continue_loop', 'end_loop',
      'set_var', 'text_op', 'list_op', 'dict_op', 'datetime_op', 'http_request', 'log_msg', 'raise_error', 'call_flow', 'wait', 'wait_download',
    ]);
    const firstActionStep = steps.find(st => st && !st.disabled && !nonPageHead.has(st.type));
    const isManualCookieFirst = firstActionStep && (firstActionStep.type === 'set_cookie' || firstActionStep.type === 'get_cookie') && (
      firstActionStep.urlType === 'manual'
      || (!firstActionStep.browserVar && (Boolean(String(firstActionStep.url || '').trim()) || (firstActionStep.type === 'set_cookie' && firstActionStep.cookieMode === 'json')))
    );
    if (firstActionStep && !['open_page', 'attach_page'].includes(firstActionStep.type) && !isManualCookieFirst) {
      showToast('网页操作步骤前请先添加「打开网页」或「获取已打开网页」', true);
      return;
    }
    const btn = $('btn-run-rule');
    const stopBtn = $('btn-stop-rule');
    const stepsContainer = $('steps-container');
    const prevSelectedIdx = store.selectedStepIndex;
    btn.disabled = true;
    btn.textContent = '运行中…';
    if (stopBtn) stopBtn.hidden = false;
    selectStep(-1);
    stepsContainer?.classList.add('is-flow-running');
    try {
      const saved = await saveCurrentRule();
      const targetClientId = $('rule-target-client')?.value || '';
      const runBody = { silentMode: saved.payload.silentMode || '', waitSeconds: 0 };
      if (targetClientId) runBody.clientId = targetClientId;
      const highlightRunningStep = (topIdx) => {
        document.querySelectorAll('.step-row.is-running').forEach(el => el.classList.remove('is-running'));
        if (typeof topIdx === 'number' && topIdx >= 0) {
          const target = document.querySelector(`.step-row[data-step-idx="${topIdx}"]`);
          if (target) {
            target.classList.add('is-running');
            target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        }
      };
      const submitted = await api('POST', `/bridge/rules/${encodeURIComponent(saved.id)}/run`, runBody);
      let res = submitted;
      if (submitted.taskId && !submitted.terminal && submitted.status !== 'completed') {
        store.activeTaskId = submitted.taskId;
        while (!res.terminal && res.status !== 'completed') {
          if (res.state === 'cancelling') {
            btn.textContent = '正在停止…';
          } else if (res.progress && typeof res.progress.topIndex === 'number') {
            highlightRunningStep(res.progress.topIndex);
            btn.textContent = `运行中 (第 ${res.progress.topIndex + 1} 步)…`;
          }
          res = await api('GET', `/bridge/tasks/${encodeURIComponent(submitted.taskId)}?wait=0.4`);
        }
      }
      highlightRunningStep(-1);

      setOutputDockOpen(true);
      if (res.ok) {
        store.lastRunDiagnostics = res.data || null;
        const stepLogs = res.data?.stepLog || [];
        const hasWarn = stepLogs.some(x => x.ignored || x.skippedError || x.warning);
        const elapsed = res.meta?.elapsedMs ?? 0;
        store.lastRunSummary = {
          ok: true,
          hasWarnings: hasWarn,
          text: hasWarn
            ? `流程执行完成（耗时 ${elapsed}ms），部分步骤触发了忽略异常或异常兜底`
            : `流程执行成功 · 共执行 ${stepLogs.length} 步，耗时 ${elapsed}ms`,
          failedTopIndex: null,
        };
        $('run-output-title').textContent = `运行成功 · 耗时 ${elapsed}ms`;
        renderRunOutput({ ok: true, res, elapsed });
      } else {
        store.lastRunDiagnostics = res.data || null;
        const stepLogs = res.data?.stepLog || [];
        const failedEntry = [...stepLogs].reverse().find(x => !x.ok && !x.ignored);
        const failedTopIdx = res.data?.failedTopIndex ?? failedEntry?.topIndex ?? null;
        const errDetail = res.error || failedEntry?.error || '未知错误';
        store.lastRunSummary = {
          ok: false,
          hasWarnings: false,
          text: failedTopIdx != null ? `第 ${failedTopIdx + 1} 步执行失败：${errDetail}` : `执行失败：${errDetail}`,
          failedTopIndex: failedTopIdx,
        };
        const isUnknown = res.state === 'unknown' || res.errorCode === 'OUTCOME_UNKNOWN' || res.outcomeKnown === false;
        $('run-output-title').textContent = res.state === 'cancelled' || res.errorCode === 'CANCELLED'
          ? '已安全停止运行'
          : isUnknown
            ? '执行结果未知 (UNKNOWN)'
            : (failedTopIdx != null
                ? `第 ${failedTopIdx + 1} 步运行失败 · ${res.errorCode || 'ERROR'}`
                : `运行失败 · ${res.errorCode || 'ERROR'}`);
        renderRunOutput({ ok: false, res, failedTopIdx, errDetail });
      }
      renderEditor();
      if (!res.ok && store.lastRunSummary?.failedTopIndex != null) {
        selectStep(store.lastRunSummary.failedTopIndex);
        document.querySelector(`.step-row[data-step-idx="${store.lastRunSummary.failedTopIndex}"]`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      void store.refreshAll();
    } catch (err) {
      store.lastRunSummary = {
        ok: false,
        hasWarnings: false,
        text: `执行失败：${err.message}`,
        failedTopIndex: null,
      };
      $('run-output-title').textContent = '运行失败 · 请求异常';
      setOutputDockOpen(true);
      renderRunOutput({ ok: false, requestError: err });
    } finally {
      document.querySelectorAll('.step-row.is-running').forEach(el => el.classList.remove('is-running'));
      stepsContainer?.classList.remove('is-flow-running');
      store.activeTaskId = null;
      if (stopBtn) stopBtn.hidden = true;
      btn.disabled = false;
      btn.textContent = t('web.btn.runReplay');
      if (store.selectedStepIndex < 0 && prevSelectedIdx >= 0) {
        const curSteps = store.currentRule?.payload?.steps || [];
        if (prevSelectedIdx < curSteps.length) selectStep(prevSelectedIdx);
      }
    }
  });

  // 全部折叠 / 全部展开控制块
  $('btn-toggle-fold-all')?.addEventListener('click', () => {
    const steps = store.currentRule?.payload?.steps || [];
    const blockRanges = computeBlockRanges(steps);
    if (!blockRanges.size) return;
    let allCollapsed = true;
    for (const [startIdx] of blockRanges.entries()) {
      if (!store.collapsedBlocks.has(getBlockFoldKey(steps[startIdx], startIdx))) {
        allCollapsed = false;
        break;
      }
    }
    if (allCollapsed) {
      store.collapsedBlocks.clear();
    } else {
      for (const [startIdx] of blockRanges.entries()) {
        store.collapsedBlocks.add(getBlockFoldKey(steps[startIdx], startIdx));
      }
    }
    renderStepsEditor();
  });

  // 批量操作栏事件
  $('btn-batch-copy')?.addEventListener('click', () => copySelectedSteps());
  $('btn-batch-paste')?.addEventListener('click', () => pasteStepsFromClipboard());
  $('btn-batch-toggle-disable')?.addEventListener('click', () => toggleDisableSelectedSteps());
  $('btn-batch-delete')?.addEventListener('click', () => void deleteSelectedSteps());
  $('btn-batch-clear')?.addEventListener('click', () => {
    store.selectedStepIndices.clear();
    if (store.selectedStepIndex >= 0) store.selectedStepIndices.add(store.selectedStepIndex);
    syncStepSelectionUI();
  });

  // 编辑器画布快捷键：Ctrl+C / Ctrl+X / Ctrl+V / Ctrl+A / Delete / Escape
  document.addEventListener('keydown', (e) => {
    if (store.currentView !== 'editor' || !store.currentRule || store.activeTaskId) return;
    if (document.querySelector('dialog[open]')) return;
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) return;

    const mod = e.ctrlKey || e.metaKey;
    const key = String(e.key || '').toLowerCase();
    if (mod && key === 'c') {
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      copySelectedSteps();
    } else if (mod && key === 'x') {
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      if (copySelectedSteps({ silent: true }) > 0) {
        void deleteSelectedSteps({ skipConfirm: true });
      }
    } else if (mod && key === 'v') {
      e.preventDefault();
      pasteStepsFromClipboard();
    } else if (mod && key === 'a') {
      const steps = store.currentRule?.payload?.steps || [];
      if (!steps.length) return;
      e.preventDefault();
      store.selectedStepIndices.clear();
      for (let i = 0; i < steps.length; i += 1) store.selectedStepIndices.add(i);
      if (store.selectedStepIndex < 0) store.selectedStepIndex = 0;
      syncStepSelectionUI();
    } else if (key === 'delete' || key === 'backspace') {
      const indices = getSelectedStepIndicesSorted();
      if (!indices.length) return;
      e.preventDefault();
      void deleteSelectedSteps();
    } else if (key === 'escape') {
      if (store.selectedStepIndices.size > 1) {
        e.preventDefault();
        store.selectedStepIndices.clear();
        if (store.selectedStepIndex >= 0) store.selectedStepIndices.add(store.selectedStepIndex);
        syncStepSelectionUI();
      }
    }
  });
}
