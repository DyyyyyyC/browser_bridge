/* Browser Bridge Content Script (按需注入、幂等防重复注册)
 * 包含：
 * 1. 多候选抗改版选择器引擎（支持 open Shadow DOM）
 * 2. page.extract / page.replay 执行引擎
 * 3. 可视化元素捕获器（Picker，Shadow DOM 样式隔离）
 * 4. 跨页操作录制器（Recorder，Shadow DOM 样式隔离）
 */
(() => {
  if (window.__BROWSER_BRIDGE_LOADED__) return;
  window.__BROWSER_BRIDGE_LOADED__ = true;

  const HOST_ID = '__browser_bridge_ui_host__';
  const IS_TOP_FRAME = window === window.top;
  const DOC_GEN = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const cancelledTaskIds = new Set();

  function computeFramePath() {
    if (IS_TOP_FRAME) return 'top';
    const parts = [];
    let cur = window;
    let depth = 0;
    while (cur && cur !== window.top && depth < 6) {
      depth += 1;
      try {
        const fe = cur.frameElement;
        if (!fe) break;
        const idPart = fe.id ? `#${fe.id}` : '';
        const namePart = !idPart && fe.getAttribute('name') ? `[name="${fe.getAttribute('name')}"]` : '';
        parts.unshift(`iframe${idPart || namePart}`);
        cur = cur.parent;
      } catch {
        // 跨域父级无法访问 frameElement，改用当前 origin+pathname 标识
        parts.unshift(`cross-origin(${location.origin}${location.pathname})`);
        break;
      }
    }
    return ['top', ...parts].join(' > ');
  }

  function getFrameMeta() {
    return {
      url: String(location.href || ''),
      origin: String(location.origin || ''),
      isTop: IS_TOP_FRAME,
      framePath: computeFramePath(),
      frameName: String(window.name || ''),
      docGen: DOC_GEN,
    };
  }

  window.__BB_FRAME_META__ = getFrameMeta();
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
    chrome.runtime.sendMessage({ type: 'bridge:frameHello', ...window.__BB_FRAME_META__ }).catch(() => {});
  }

  function isTaskCancelled(taskId) {
    return Boolean(taskId && cancelledTaskIds.has(String(taskId)));
  }

  const i18n = globalThis.BrowserBridgeI18n || null;
  const FALLBACK_STEPS = {
    click: '点击', input: '输入', press: '按键', wait: '等待', wait_for: '等元素',
    scroll: '滚动', switch_tab: '切标签页', goto: '跳转', close_tab: '关子页', extract: '提取',
  };
  const FALLBACK_MODES = { text: '文本', attr: '属性', table: '表格', list: '列表', html: 'HTML' };
  const t = (key, params) => (i18n ? i18n.t(key, params) : key);
  const stepLabel = (type) => (i18n ? i18n.stepLabel(type) : (FALLBACK_STEPS[type] || type));
  const modeLabel = (mode) => (i18n ? i18n.modeLabel(mode) : (FALLBACK_MODES[mode] || mode || '文本'));

  if (i18n && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(['bridgeConfig']).then(res => {
      if (res && res.bridgeConfig && res.bridgeConfig.locale) {
        i18n.setLocale(res.bridgeConfig.locale);
      }
    }).catch(() => {});
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.bridgeConfig && changes.bridgeConfig.newValue) {
          i18n.setLocale(changes.bridgeConfig.newValue.locale || 'auto');
          if (recorderPanelOpen) renderRecorderPanel();
        }
      });
    }
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isOwnUiNode(el) {
    if (!el) return false;
    let cur = el;
    while (cur) {
      if (cur.id === HOST_ID) return true;
      cur = cur.parentNode || cur.host;
    }
    return false;
  }

  function isOwnUiEvent(e) {
    if (!e) return false;
    if (isOwnUiNode(e.target)) return true;
    if (typeof e.composedPath === 'function') {
      for (const n of e.composedPath()) {
        if (n && n.id === HOST_ID) return true;
      }
    }
    return false;
  }

  function escHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ============================================================
  // DOM 查询（支持 CSS、open Shadow DOM 与原生 XPath）
  // ============================================================

  function isXPathSelector(selector) {
    const s = String(selector || '').trim();
    return s.startsWith('xpath=') || s.startsWith('//') || s.startsWith('/') || s.startsWith('(');
  }

  function collectAccessibleDocs(rootDoc = document, depth = 0, out = []) {
    if (!rootDoc || depth > 3) return out;
    out.push(rootDoc);
    try {
      const frames = rootDoc.querySelectorAll('iframe, frame');
      for (const f of frames) {
        if (isOwnUiNode(f)) continue;
        try {
          const doc = f.contentDocument;
          if (doc && doc.documentElement) {
            collectAccessibleDocs(doc, depth + 1, out);
          }
        } catch { /* cross-origin iframe */ }
      }
    } catch { /* ignore */ }
    return out;
  }

  function queryByXPath(rawSelector, root = document, { frameScoped = false } = {}) {
    let expr = String(rawSelector || '').trim().replace(/^xpath=/i, '').trim();
    if (!expr) return [];
    const isScoped = Boolean(root && root !== document && root.nodeType === 1);
    if (isScoped) {
      if (expr.startsWith('//') || expr.startsWith('/')) {
        expr = '.' + expr;
      } else if (expr.startsWith('(')) {
        expr = expr.replace(/^\(\s*(\/\/?)/, '(. $1').replace(/^\(\.\s+/, '(.');
      }
      expr = expr.replace(/\|\s*(\/\/?)/g, '|.$1');
    }
    const docs = root === document
      ? (frameScoped ? [document] : collectAccessibleDocs(document))
      : [root];
    const results = [];
    for (const d of docs) {
      try {
        const evalDoc = d.ownerDocument || d;
        const snap = evalDoc.evaluate(
          expr,
          d,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null
        );
        for (let i = 0; i < snap.snapshotLength; i += 1) {
          const node = snap.snapshotItem(i);
          if (node && node.nodeType === 1 && !isOwnUiNode(node)) {
            if (isScoped && !root.contains(node)) continue;
            results.push(node);
          }
        }
        if (results.length > 0) return results;
      } catch { /* ignore */ }
    }
    return results;
  }

  function collectShadowRoots(root = document, depth = 0) {
    if (depth > 8) return [];
    const roots = [];
    const evalDoc = root.ownerDocument || root;
    const walker = evalDoc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      if (node.id !== HOST_ID && node.shadowRoot) {
        roots.push(node.shadowRoot);
        const nested = collectShadowRoots(node.shadowRoot, depth + 1);
        for (const sr of nested) roots.push(sr);
      }
      node = walker.nextNode();
    }
    return roots;
  }

  function queryAllDeep(selector, root = document, { deepShadow = false, frameScoped = false } = {}) {
    const raw = String(selector || '').trim();
    if (!raw) return [];
    if (isXPathSelector(raw)) {
      return queryByXPath(raw, root, { frameScoped });
    }
    const docs = root === document
      ? (frameScoped ? [document] : collectAccessibleDocs(document))
      : [root];
    const results = [];
    const seen = new Set();
    for (const d of docs) {
      try {
        for (const el of d.querySelectorAll(raw)) {
          if (!isOwnUiNode(el) && !seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        }
      } catch { /* ignore */ }
      if (results.length > 0 && !deepShadow) {
        return results;
      }
      for (const sr of collectShadowRoots(d)) {
        try {
          for (const el of sr.querySelectorAll(raw)) {
            if (!seen.has(el)) {
              seen.add(el);
              results.push(el);
            }
          }
        } catch { /* ignore */ }
      }
      if (results.length > 0 && !deepShadow) {
        return results;
      }
    }
    return results;
  }

  // 可视化属性规则匹配引擎（支持 精确 / 包含 / 数值比较 / 通配符* / 正则，穿透同源 iframe 与 Shadow DOM）
  function matchAttrOp(actual, expected, op = 'eq') {
    const a = String(actual ?? '').trim();
    const b = String(expected ?? '').trim();
    if (op === 'token') return a.split(/\s+/).includes(b);
    if (op === 'contains') return a.includes(b);
    if (op === 'not_contains') return !a.includes(b);
    if (op === 'neq') return a !== b;
    if (op === 'starts_with') return a.startsWith(b);
    if (op === 'ends_with') return a.endsWith(b);
    if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      const na = Number(a);
      const nb = Number(b);
      if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
      if (op === 'gt') return na > nb;
      if (op === 'gte') return na >= nb;
      if (op === 'lt') return na < nb;
      return na <= nb;
    }
    if (op === 'wildcard') {
      const escaped = b.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      try { return new RegExp(`^${escaped}$`, 'is').test(a); } catch { return false; }
    }
    if (op === 'regex') {
      try { return new RegExp(b, 'i').test(a); } catch { return false; }
    }
    return a === b;
  }

  function findByAttrRules(attrRules, { frameScoped = false, root = document } = {}) {
    if (!attrRules || typeof attrRules !== 'object') return [];
    const enabledAttrs = Array.isArray(attrRules.attrs)
      ? attrRules.attrs.filter(a => a && a.enabled && a.name)
      : [];
    const tag = String(attrRules.tag || '*').trim().toLowerCase() || '*';
    if (!enabledAttrs.length) return [];

    const docs = root === document
      ? (frameScoped ? [document] : collectAccessibleDocs(document))
      : [root];
    const out = [];
    const seen = new Set();
    const checkNode = (el) => {
      if (isOwnUiNode(el) || seen.has(el)) return;
      for (const rule of enabledAttrs) {
        let actual = '';
        if (rule.name === 'text') {
          actual = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        } else if (rule.name === 'class') {
          actual = typeof el.className === 'string' ? el.className.trim() : (el.getAttribute('class') || '');
        } else {
          actual = el.getAttribute(rule.name) || '';
        }
        if (!matchAttrOp(actual, rule.value, rule.op || 'eq')) return;
      }
      seen.add(el);
      out.push(el);
    };

    for (const d of docs) {
      try {
        for (const el of d.querySelectorAll(tag)) checkNode(el);
      } catch { /* ignore */ }
      for (const sr of collectShadowRoots(d)) {
        try {
          for (const el of sr.querySelectorAll(tag)) checkNode(el);
        } catch { /* ignore */ }
      }
    }
    return out;
  }

  function extractAttrRules(el) {
    if (!el || el.nodeType !== 1) return null;
    const tag = el.tagName.toLowerCase();
    const attrs = [];
    const addAttr = (name, value, op = 'eq', enabled = true) => {
      const v = String(value || '').trim();
      if (!v) return;
      attrs.push({ name, value: v.slice(0, 160), op, enabled });
    };
    const idVal = el.getAttribute('id');
    if (idVal && !isLikelyRandomId(idVal)) addAttr('id', idVal, 'eq', true);
    for (const attrName of ['data-testid', 'data-test', 'data-qa', 'data-cy', 'data-name', 'data-key', 'data-action', 'name', 'aria-label', 'placeholder', 'title']) {
      const v = el.getAttribute(attrName);
      if (v && isStableSemanticValue(v)) addAttr(attrName, v, 'eq', true);
    }
    for (const lowSpecAttr of ['role', 'type']) {
      const v = el.getAttribute(lowSpecAttr);
      if (v) addAttr(lowSpecAttr, v, 'eq', false);
    }
    const cls = typeof el.className === 'string' ? el.className.trim() : '';
    if (cls) {
      const stableCls = getStableClassList(el);
      if (stableCls.length) {
        addAttr('class', stableCls[0], 'token', attrs.filter(a => a.enabled).length === 0);
      } else {
        const info = cls.split(/\s+/).map(extractStableClassPrefix).find(c => c && c.partial);
        if (info) addAttr('class', info.prefix, 'contains', attrs.filter(a => a.enabled).length === 0);
      }
    }
    const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt && txt.length <= 40 && !isDynamicText(txt)) {
      addAttr('text', txt, 'eq', attrs.filter(a => a.enabled).length === 0);
    }
    if (tag === 'a' && el.getAttribute('href')) {
      addAttr('href', el.getAttribute('href'), 'contains', false);
    }
    return { tag, attrs };
  }

  function summarizeCandidateNodes(elements, limit = 3) {
    return (elements || []).slice(0, limit).map(el => ({
      tag: el.tagName ? el.tagName.toLowerCase() : '',
      id: el.id || '',
      cls: typeof el.className === 'string' ? el.className.trim().slice(0, 60) : '',
      text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    }));
  }

  function findByCandidates(selectors, attrRules = null, { frameScoped = false } = {}) {
    // 优先使用用户选定/校验的 CSS/XPath 候选选择器，避免低区分度属性规则静默点错元素
    const list = Array.isArray(selectors) ? selectors : (selectors ? [selectors] : []);
    const candidates = [];
    for (const sel of list) {
      const s = String(sel || '').trim();
      if (!s) continue;
      const matches = queryAllDeep(s, document, { frameScoped });
      candidates.push({
        selector: s,
        matchedCount: matches.length,
        samples: summarizeCandidateNodes(matches, 3),
      });
      if (matches.length > 0) {
        return {
          elements: matches,
          usedSelector: s,
          matchedCount: matches.length,
          candidates,
          framePath: computeFramePath(),
          docGen: DOC_GEN,
        };
      }
    }
    // 选择器全部未命中（或未配置选择器）时，回退到可视化属性规则自愈定位
    const enabledRules = attrRules && Array.isArray(attrRules.attrs)
      ? attrRules.attrs.filter(a => a && a.enabled && a.name)
      : [];
    if (enabledRules.length) {
      const byAttr = findByAttrRules(attrRules, { frameScoped });
      const desc = `${attrRules.tag || '*'}[${enabledRules.map(a => `${a.name} ${a.op} "${a.value}"`).join(', ')}]`;
      candidates.push({
        selector: `attr:${desc}`,
        matchedCount: byAttr.length,
        samples: summarizeCandidateNodes(byAttr, 3),
      });
      if (byAttr.length > 0) {
        return {
          elements: byAttr,
          usedSelector: `attr:${desc}`,
          matchedCount: byAttr.length,
          candidates,
          framePath: computeFramePath(),
          docGen: DOC_GEN,
        };
      }
    }
    return {
      elements: [],
      usedSelector: '',
      matchedCount: 0,
      candidates,
      framePath: computeFramePath(),
      docGen: DOC_GEN,
    };
  }

  // ============================================================
  // 抗改版多候选选择器生成器
  // ============================================================

  function cssEscape(str) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(str);
    }
    return String(str).replace(/([^\w-])/g, '\\$1');
  }

  function isStableSemanticValue(val) {
    return Boolean(val && String(val).trim() && String(val).length <= 160);
  }

  function isLikelyRandomId(val) {
    if (!val || val.length > 64) return true;
    const s = String(val).trim();
    if (/^\d+$/.test(s)) return true;
    if (/^[0-9a-f]{8,}$/i.test(s)) return true;
    if (/\d{4,}/.test(s)) return true;
    // UUID
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
    // React 18+ useId (:r0:, :r1a:, :R2kq:)
    if (/^:r[0-9a-z]+:$/i.test(s)) return true;
    // 常见组件库自动生成的递增/随机 ID（AntD rc_* / Element Plus el-id-* / MUI / Radix / HeadlessUI / Semi / Arco）
    if (/^(?:rc[-_](?:select|tabs|menu|dialog|dropdown|tree|cascader|upload|picker|table)|el-id-|el-popper-|mui-|radix-|headlessui-|arco-|semi-|layui-|ember\d+|react-select-|downshift-|uid[-_]|uuid[-_])/i.test(s)) {
      return true;
    }
    // Styled / Emotion / Svelte / Vue scoped 哈希
    if (/^(?:css|sc|jsx|styled|svelte|data-v)-[A-Za-z0-9_-]{4,}$/i.test(s)) return true;
    // 末尾带递增数字索引的动态列表项 ID（如 row-12 / item_3 / panel-0 / tab-2）
    if (/(?:^|[-_])(?:row|item|node|cell|col|tab|panel|modal|dialog|option|menu|list|card)[-_]?\d+$/i.test(s)) return true;
    return false;
  }

  function isVolatileClass(cls) {
    if (!cls || cls.length < 2) return true;
    const c = String(cls).trim();
    if (/^(?:css|sc|jsx|styled|svelte)-[A-Za-z0-9_-]{4,}$/i.test(c)) return true;
    // 易变交互状态类（前缀或后缀）
    if (/^(?:is-|has-|active$|selected$|hover$|focus$|focused$|open$|opened$|closed$|checked$|disabled$|loading$|current$|visible$|hidden$|show$|hide$|entering$|leaving$|ng-|v-)/i.test(c)) {
      return true;
    }
    if (/(?:[-_]|--)(?:active|selected|hover|focus|focused|focus-visible|open|opened|closed|checked|disabled|loading|current|expanded|collapsed|entering|leaving|visible|hidden|first|last|odd|even)$/i.test(c)) {
      return true;
    }
    // 原子工具类（Tailwind / UnoCSS / Bootstrap 布局间距类）
    if (/^(?:flex|inline-flex|block|inline-block|inline|grid|inline-grid|hidden|relative|absolute|fixed|sticky|static|container|row|clearfix|truncate|overflow-\S+|pointer-events-\S+|cursor-\S+|select-\S+|items-\S+|justify-\S+|self-\S+|content-\S+|place-\S+|flex-\S+|grid-\S+|col-\S+|gap-\S+|space-[xy]-\S+|w-\S+|h-\S+|min-[wh]-\S+|max-[wh]-\S+|size-\S+|p[trblxy]?-\S+|m[trblxy]?-\S+|inset-\S+|top-\S+|bottom-\S+|left-\S+|right-\S+|z-\S+|text-(?:xs|sm|base|lg|xl|\d+xl|left|center|right|justify|white|black|gray|slate|zinc|neutral|stone|red|orange|amber|yellow|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\S+)?|font-(?:thin|light|normal|medium|semibold|bold|extrabold|mono|sans|serif)|leading-\S+|tracking-\S+|bg-\S+|border(?:-\S+)?|rounded(?:-\S+)?|shadow(?:-\S+)?|opacity-\S+|transition(?:-\S+)?|duration-\S+|ease-\S+|scale-\S+|translate-\S+|rotate-\S+|hover:\S+|focus:\S+|dark:\S+|sm:\S+|md:\S+|lg:\S+|xl:\S+)$/.test(c)) {
      return true;
    }
    return false;
  }

  const COMMON_BEM_WORDS = new Set([
    'active', 'disabled', 'selected', 'open', 'closed', 'checked', 'hover', 'focus',
    'error', 'success', 'warning', 'info', 'primary', 'secondary', 'default', 'danger',
    'small', 'medium', 'large', 'mini', 'item', 'list', 'header', 'body', 'footer',
    'title', 'content', 'label', 'value', 'icon', 'text', 'btn', 'button', 'input',
    'wrap', 'wrapper', 'inner', 'outer', 'left', 'right', 'top', 'bottom', 'center',
    'first', 'last', 'row', 'col', 'cell', 'table', 'panel', 'card', 'box', 'container',
    'modal', 'popup', 'menu', 'nav', 'tab', 'tabs', 'link', 'bar', 'group', 'line',
    'fixed', 'hidden', 'visible', 'empty', 'loading', 'dark', 'light', 'main', 'sub',
  ]);

  function looksLikeHashSegment(seg) {
    if (!seg || seg.length < 4) return false;
    const lower = seg.toLowerCase();
    if (COMMON_BEM_WORDS.has(lower)) return false;
    // 以 _ 或 - 结尾的短码（如 UmiJS base64 哈希 BCma_、a9K2-）
    if (/[_-]$/.test(seg) && seg.length >= 4 && seg.length <= 12) return true;
    // 纯十六进制哈希（>= 5 位）
    if (seg.length >= 5 && /^[0-9a-f]+$/i.test(seg) && /[0-9]/.test(seg)) return true;
    if (seg.length >= 6 && /^[0-9a-f]+$/i.test(seg)) return true;
    // 包含数字且含字母（如 BHerXaZ2、a1b2c3、1dbjc4n）
    if (/[0-9]/.test(seg) && /[A-Za-z]/.test(seg) && seg.length >= 4) return true;
    // 含大小写混合的短随机串（如 BCma、BHerXaZ、bdfBwQ，排除常见全小写单词）
    const transitions = (seg.match(/[a-z][A-Z]|[A-Z][a-z]/g) || []).length;
    if (seg.length >= 4 && seg.length <= 10 && /[A-Z]/.test(seg) && /[a-z]/.test(seg)) {
      // 若包含连续大写或多次切换，大概率是 base64 哈希（如 BCma、XaZ）
      if (/[A-Z]{2,}/.test(seg) || transitions >= 2) return true;
    }
    // 纯大写或纯小写超长无语义串
    if (seg.length >= 6 && /^[A-Z0-9]+$/.test(seg) && /[0-9]/.test(seg)) return true;
    return false;
  }

  function isDynamicText(text) {
    if (!text) return true;
    // 含日期（2026-12-14 / 2026/12/14）或时间（13:38:17）
    if (/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/.test(text)) return true;
    if (/\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(text)) return true;
    // 纯数字、金额或百分比
    if (/^[¥$€£+\-.,%\s\d]+$/.test(text)) return true;
    if (/[¥$€£]\s*\d/.test(text)) return true;
    return false;
  }

  function extractStableClassPrefix(cls) {
    if (!cls || cls.length < 3 || isVolatileClass(cls)) return null;
    // 跳过 styled-components / emotion / tailwind 任意值随机类
    if (/^(?:css|sc|jsx|styled)-[A-Za-z0-9_-]{4,}$/.test(cls)) return null;

    // 0. 三下划线 ___（UmiJS / AntD Pro / CSS Modules Webpack [local]___[hash:base64:5]，如 inputString___BCma_）
    const m3under = cls.match(/^([A-Za-z][A-Za-z0-9_-]{1,}___)([A-Za-z0-9_-]{4,})$/);
    if (m3under) {
      return { prefix: m3under[1], partial: true };
    }

    // 1. 两段 -- 接哈希：Price--priceText--1a2b3c
    const m2dash = cls.match(/^([A-Za-z][A-Za-z0-9_-]{1,}--[A-Za-z][A-Za-z0-9_-]{1,}--)([A-Za-z0-9_-]{4,})$/);
    if (m2dash && looksLikeHashSegment(m2dash[2])) {
      return { prefix: m2dash[1], partial: true };
    }

    // 2. 一段 -- 接哈希：tabTitle--BHerXaZ2（淘宝/天猫 CSS Modules 高频模式）
    const m1dash = cls.match(/^([A-Za-z][A-Za-z0-9_-]{2,}--)([A-Za-z0-9_-]{4,})$/);
    if (m1dash && looksLikeHashSegment(m1dash[2])) {
      return { prefix: m1dash[1], partial: true };
    }

    // 3. 双下划线 __ 接哈希：Title_root__x9k2p
    const m2under = cls.match(/^([A-Za-z][A-Za-z0-9_-]{2,}__)([A-Za-z0-9_-]{4,})$/);
    if (m2under && looksLikeHashSegment(m2under[2])) {
      return { prefix: m2under[1], partial: true };
    }

    // 4. 单下划线 _ 接哈希：tabTitle_a1B2c3
    const m1under = cls.match(/^([A-Za-z][A-Za-z0-9-]{2,}_)([A-Za-z0-9]{4,})$/);
    if (m1under && looksLikeHashSegment(m1under[2])) {
      return { prefix: m1under[1], partial: true };
    }

    // 5. 普通语义类（自身不能像随机哈希）
    if (/^[a-zA-Z][a-zA-Z0-9_-]{2,32}$/.test(cls) && !looksLikeHashSegment(cls)) {
      return { prefix: cls, partial: false };
    }
    return null;
  }

  function escapeXPathLiteral(str) {
    const s = String(str);
    if (!s.includes('"')) return `"${s}"`;
    if (!s.includes("'")) return `'${s}'`;
    const parts = s.split('"').map(p => `"${p}"`);
    return `concat(${parts.join(', \'"\', ')})`;
  }

  const VOLATILE_DATA_ATTR_RE = /^data-(?:v-|radix-|headlessui-|popper-|floating-|reactid$|reactroot$|state$|open$|closed$|active$|selected$|checked$|disabled$|focus$|focused$|hover$|pressed$|expanded$|collapsed$|highlighted$|orientation$|side$|align$|index$|row-key$|node-key$|uid$|id$)/i;

  function getStableDataAttrs(node) {
    const out = [];
    if (!node || !node.attributes) return out;
    const priorityNames = new Set(['data-testid', 'data-qa', 'data-cy', 'data-name', 'data-key', 'data-action']);
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name;
      if (!name || !name.startsWith('data-') || priorityNames.has(name)) continue;
      if (VOLATILE_DATA_ATTR_RE.test(name)) continue;
      const val = String(attr.value || '').trim();
      if (!val || val.length > 60 || val.includes('"') || val.includes("'")) continue;
      if (isLikelyRandomId(val)) continue;
      out.push({ name, value: val });
      if (out.length >= 3) break;
    }
    return out;
  }

  function findNearestStableAncestorId(el) {
    let cur = el.parentElement;
    let depth = 0;
    while (cur && depth < 10) {
      if (cur.id && !isLikelyRandomId(cur.id)) {
        return cur.id;
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return '';
  }

  function findSemanticAncestors(el, maxDepth = 10) {
    const out = [];
    const seen = new Set();
    const push = (css, xpath) => {
      const key = `${css}||${xpath}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ css, xpath });
      }
    };
    let cur = el.parentElement;
    let depth = 0;
    const landmarkRoles = new Set(['navigation', 'main', 'dialog', 'banner', 'complementary', 'tablist', 'menu', 'toolbar', 'search']);
    const landmarkTags = new Set(['nav', 'aside', 'header', 'main', 'footer', 'dialog', 'form']);
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < maxDepth) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && !isLikelyRandomId(cur.id)) {
        push(`#${cssEscape(cur.id)}`, `//*[@id=${escapeXPathLiteral(cur.id)}]`);
      } else {
        for (const attr of ['data-testid', 'data-qa', 'data-cy', 'aria-label', 'name']) {
          const val = cur.getAttribute(attr);
          if (val && val.length <= 60 && !val.includes('"') && isStableSemanticValue(val)) {
            push(`${tag}[${attr}="${val}"]`, `//${tag}[@${attr}=${escapeXPathLiteral(val)}]`);
            break;
          }
        }
        const role = (cur.getAttribute('role') || '').trim();
        if (role && landmarkRoles.has(role)) {
          push(`${tag}[role="${role}"]`, `//${tag}[@role=${escapeXPathLiteral(role)}]`);
        } else if (tag === 'a') {
          const href = (cur.getAttribute('href') || '').trim();
          if (href && href.length <= 80 && href !== '#' && !href.startsWith('javascript:') && !href.includes('"')) {
            push(`a[href="${href}"]`, `//a[@href=${escapeXPathLiteral(href)}]`);
          }
        } else if (landmarkTags.has(tag)) {
          push(tag, `//${tag}`);
        }
      }
      if (out.length >= 4) break;
      cur = cur.parentElement;
      depth += 1;
    }
    return out;
  }

  function buildStructuralPath(el) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 14) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && !isLikelyRandomId(cur.id)) {
        parts.unshift(`#${cssEscape(cur.id)}`);
        break;
      }
      // 优先使用祖先上的高稳定语义属性作为锚点，减少对脆弱 nth-of-type 的依赖
      let anchored = false;
      for (const attr of ['data-testid', 'data-qa', 'data-cy', 'name', 'aria-label']) {
        const val = cur.getAttribute(attr);
        if (val && val.length <= 60 && !val.includes('"') && isStableSemanticValue(val)) {
          parts.unshift(`${tag}[${attr}="${val}"]`);
          anchored = true;
          break;
        }
      }
      if (anchored && depth > 0) {
        const probe = parts.join(' > ');
        if (queryAllDeep(probe).length === 1) break;
      }
      const parent = cur.parentElement;
      if (!parent || cur === document.body) {
        if (!anchored) parts.unshift(tag);
        break;
      }
      if (!anchored) {
        const stableCls = Array.from(cur.classList || [])
          .map(c => extractStableClassPrefix(c))
          .find(info => info && !info.partial);
        const sameTagSiblings = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
        if (stableCls) {
          const sameClsSiblings = sameTagSiblings.filter(c => c.classList?.contains(stableCls.prefix));
          if (sameClsSiblings.length === 1) {
            parts.unshift(`${tag}.${cssEscape(stableCls.prefix)}`);
          } else {
            const idx = sameTagSiblings.indexOf(cur) + 1;
            parts.unshift(`${tag}:nth-of-type(${idx})`);
          }
        } else if (sameTagSiblings.length > 1) {
          const idx = sameTagSiblings.indexOf(cur) + 1;
          parts.unshift(`${tag}:nth-of-type(${idx})`);
        } else {
          parts.unshift(tag);
        }
      }
      cur = parent;
      depth += 1;
      if (depth >= 6 && queryAllDeep(parts.join(' > ')).length === 1) break;
    }
    return parts.join(' > ');
  }

  function buildStructuralXPath(el) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 16) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && !isLikelyRandomId(cur.id)) {
        parts.unshift(`//*[@id=${escapeXPathLiteral(cur.id)}]`);
        return parts.join('/');
      }
      const parent = cur.parentElement;
      if (!parent || cur === document.body) {
        parts.unshift(`/${tag}`);
        return parts.join('/');
      }
      const sameTagSiblings = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
      const idx = sameTagSiblings.indexOf(cur) + 1;
      parts.unshift(sameTagSiblings.length > 1 ? `${tag}[${idx}]` : tag);
      cur = parent;
      depth += 1;
      if (depth >= 8 && queryAllDeep('//' + parts.join('/')).length === 1) break;
    }
    return '//' + parts.join('/');
  }

  function buildCandidateSelectors(el) {
    const scored = [];
    const seen = new Set();
    const add = (sel, priority) => {
      if (!sel || seen.has(sel)) return;
      seen.add(sel);
      try {
        const matches = queryAllDeep(sel);
        if (matches.includes(el)) {
          scored.push({ sel, priority, count: matches.length, matches });
        }
      } catch { /* invalid selector */ }
    };

    const tag = el.tagName.toLowerCase();
    const ancestorId = findNearestStableAncestorId(el);
    const ancestorCss = ancestorId ? `#${cssEscape(ancestorId)} ` : '';
    const ancestorXPath = ancestorId ? `//*[@id=${escapeXPathLiteral(ancestorId)}]` : '';
    const semanticAncestors = findSemanticAncestors(el, 10);
    const extraDataAttrs = getStableDataAttrs(el);

    // 1. 稳定 ID
    if (el.id && !isLikelyRandomId(el.id)) {
      add(`#${cssEscape(el.id)}`, 10);
    }

    // 2. 语义属性（含额外稳定 data-* 属性）
    for (const attr of ['data-testid', 'data-qa', 'data-cy', 'data-name', 'data-key', 'data-action', 'name', 'aria-label', 'placeholder', 'title']) {
      const val = el.getAttribute(attr);
      if (val && val.length <= 80 && !val.includes('"') && isStableSemanticValue(val)) {
        add(`${tag}[${attr}="${val}"]`, 15);
        if (ancestorCss) add(`${ancestorCss}${tag}[${attr}="${val}"]`, 17);
        for (const anc of semanticAncestors) {
          add(`${anc.css} ${tag}[${attr}="${val}"]`, 18);
        }
      }
    }
    for (const { name, value } of extraDataAttrs) {
      add(`${tag}[${name}="${value}"]`, 22);
      for (const anc of semanticAncestors) {
        add(`${anc.css} ${tag}[${name}="${value}"]`, 23);
      }
    }

    // 2.5 锚点定位 XPath（对无 ID 的输入框/下拉框，借旁边不变的静态标签文字精准锁定）
    if (['input', 'textarea', 'select', 'button'].includes(tag) || el.getAttribute('role') === 'combobox') {
      const ownerDoc = el.ownerDocument || document;
      // for 关联不依赖 DOM 距离，也不会跨表单沿 following 轴游走。
      if (el.id) {
        for (const label of ownerDoc.querySelectorAll(`label[for="${cssEscape(el.id)}"]`)) {
          const text = (label.innerText || label.textContent || '').replace(/\s+/g, ' ').trim();
          if (text && text.length <= 24 && !isDynamicText(text)) {
            add(`//${tag}[@id=//label[normalize-space(.)=${escapeXPathLiteral(text)}]/@for]`, 16);
          }
        }
      }
      const wrappingLabel = el.closest?.('label');
      if (wrappingLabel) {
        const text = (wrappingLabel.innerText || wrappingLabel.textContent || '').replace(/\s+/g, ' ').trim();
        if (text && text.length <= 24 && !isDynamicText(text)) add(`//label[normalize-space(.)=${escapeXPathLiteral(text)}]//${tag}`, 17);
      }
      const findAnchorNode = (targetEl) => {
        if (targetEl.id) {
          const lbl = ownerDoc.querySelector(`label[for="${cssEscape(targetEl.id)}"]`);
          if (lbl) {
            const tx = (lbl.innerText || lbl.textContent || '').replace(/\s+/g, ' ').trim();
            if (tx && tx.length <= 16 && !isDynamicText(tx)) return { node: lbl, text: tx };
          }
        }
        const prev = targetEl.previousElementSibling;
        if (prev) {
          const tx = (prev.innerText || prev.textContent || '').replace(/\s+/g, ' ').trim();
          if (tx && tx.length >= 1 && tx.length <= 16 && !isDynamicText(tx)) return { node: prev, text: tx };
        }
        const formItem = targetEl.closest?.('.ant-form-item, .el-form-item, .arco-form-item, tr, label, .field, .form-group') || targetEl.parentElement;
        if (formItem) {
          const labelNode = formItem.querySelector('label, th, .ant-form-item-label, .el-form-item__label, span');
          if (labelNode && labelNode !== targetEl && !labelNode.contains(targetEl)) {
            const tx = (labelNode.innerText || labelNode.textContent || '').replace(/\s+/g, ' ').trim();
            if (tx && tx.length >= 1 && tx.length <= 16 && !isDynamicText(tx)) return { node: labelNode, text: tx };
          }
        }
        return null;
      };
      const anchor = findAnchorNode(el);
      if (anchor && anchor.node) {
        const aTag = anchor.node.tagName.toLowerCase();
        const lit = escapeXPathLiteral(anchor.text);
        const localContainer = el.closest?.('.ant-form-item, .el-form-item, .arco-form-item, tr, .field, .form-group');
        if (localContainer && localContainer.contains(anchor.node)) {
          const containerTag = localContainer.tagName.toLowerCase();
          const cls = ['ant-form-item', 'el-form-item', 'arco-form-item', 'field', 'form-group']
            .find(c => localContainer.classList.contains(c));
          const predicate = cls ? `[contains(concat(' ', normalize-space(@class), ' '), ${escapeXPathLiteral(' ' + cls + ' ')})]` : '';
          add(`//${aTag}[normalize-space(.)=${lit}]/ancestor::${containerTag}${predicate}[1]//${tag}`, 18);
        }
      }
    }

    // 3. 文本锚点 XPath（对 Tab/按钮/固定标题最抗改版；叶子节点优先加 not(*) 避免误命中多层嵌套同类包装元素）
    const rawText = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (rawText && rawText.length >= 1 && rawText.length <= 24 && el.children.length <= 1 && !isDynamicText(rawText)) {
      const lit = escapeXPathLiteral(rawText);
      const isLeaf = el.children.length === 0;
      const leafPred = isLeaf ? `not(*) and normalize-space(.)=${lit}` : `normalize-space(.)=${lit}`;
      // 3a. 自身稳定 data-* + 文本组合（例如带稳定标记属性的导航或按钮文本）
      for (const { name, value } of extraDataAttrs) {
        add(`//${tag}[@${name}=${escapeXPathLiteral(value)} and normalize-space(.)=${lit}]`, 17);
      }
      // 3b. 语义祖先 + 叶子文本收敛
      if (ancestorXPath) {
        add(`${ancestorXPath}//${tag}[${leafPred}]`, 18);
      }
      for (const anc of semanticAncestors) {
        add(`${anc.xpath}//${tag}[${leafPred}]`, 18);
      }
      // 3c. 纯叶子文本 / 普通文本
      if (isLeaf) {
        add(`//${tag}[${leafPred}]`, 19);
      }
      add(`//${tag}[normalize-space(.)=${lit}]`, 20);
    }

    // 4. 稳定类名前缀（已剥离哈希后缀，如 tabTitle--BHerXaZ2 -> span[class*="tabTitle--"]）
    const classList = Array.from(el.classList || []);
    for (const cls of classList) {
      const info = extractStableClassPrefix(cls);
      if (!info) continue;
      if (info.partial) {
        if (ancestorCss) add(`${ancestorCss}${tag}[class*="${info.prefix}"]`, 25);
        add(`${tag}[class*="${info.prefix}"]`, 28);
        add(`${ancestorXPath || ''}//${tag}[contains(@class, ${escapeXPathLiteral(info.prefix)})]`, 32);
      } else {
        if (ancestorCss) add(`${ancestorCss}${tag}.${cssEscape(info.prefix)}`, 24);
        add(`${tag}.${cssEscape(info.prefix)}`, 27);
      }
    }

    // 4.5 若无任何无下标的唯一语义/文本候选，对最优语义 XPath 附加末尾下标收敛（如 (//span[not(*) and normalize-space(.)="新聊天"])[2]）
    const hasUniqueSemantic = scored.some(x => x.count === 1 && !hasSelectorIndex(x.sel) && x.priority <= 30);
    if (!hasUniqueSemantic) {
      const bestMultiXPath = scored
        .filter(x => x.count > 1 && isXPathSelector(x.sel) && x.priority <= 25)
        .sort((a, b) => a.count - b.count || a.priority - b.priority)[0];
      if (bestMultiXPath && Array.isArray(bestMultiXPath.matches)) {
        const pos = bestMultiXPath.matches.indexOf(el) + 1;
        if (pos >= 1) {
          add(`(${bestMultiXPath.sel})[${pos}]`, 46);
        }
      }
    }

    // 5. 结构路径 CSS 与 XPath 兜底
    add(buildStructuralPath(el), 50);
    add(buildStructuralXPath(el), 55);

    // 排序：单元素模式下唯一命中永远优先于多命中，其次按抗改版稳定度与优先级
    scored.sort((a, b) => selectorStabilityScore(a.sel, el) - selectorStabilityScore(b.sel, el)
      || a.count - b.count || a.priority - b.priority);

    // 确保最终候选中同时保留最优 CSS 和至少一条 XPath（便于用户选用）
    const picked = scored.slice(0, 6).map(x => x.sel);
    const hasXPath = picked.some(isXPathSelector);
    if (!hasXPath) {
      const firstXPath = scored.find(x => isXPathSelector(x.sel));
      if (firstXPath) {
        if (picked.length >= 6) picked[5] = firstXPath.sel;
        else picked.push(firstXPath.sel);
      }
    }
    return picked.sort((a, b) => selectorStabilityScore(a, el) - selectorStabilityScore(b, el));
  }

  function hasSelectorIndex(sel) {
    return /:nth-(?:child|of-type)\(|\[\s*\d+\s*\]/.test(sel);
  }

  function selectorStabilityScore(sel, targetEl = null) {
    const hits = queryAllDeep(sel);
    const count = hits.length;
    if (!count || (targetEl && !hits.includes(targetEl))) return 500;
    const unique = count === 1;
    const semantic = /(?:^#|\[[@]?(?:id|data-[\w-]+|name|aria-label|placeholder|title)\s*=|normalize-space\(\.\)\s*=)/.test(sel);
    const scoped = /\s+[^\s]+\[|\/\/.*\/\/|ancestor::/.test(sel);
    const indexed = hasSelectorIndex(sel);

    let base = 60;
    if (indexed) {
      base = semantic ? 75 : 85;
    } else if (semantic) {
      base = scoped ? 20 : 10;
    } else if (/class\*|contains\(@class/.test(sel)) {
      base = 35;
    } else if (/class~=|\.[\w-]+/.test(sel)) {
      base = 25;
    } else {
      base = 45;
    }
    // 单元素模式：唯一命中永远在 0..99 区间，多命中惩罚到 200+，绝不把多命中排到唯一命中前面
    return unique ? base : (200 + base);
  }

  function describeSelectorOption(sel) {
    const count = queryAllDeep(sel).length;
    let label = 'CSS 选择器';
    if (isXPathSelector(sel)) {
      if (sel.includes('/following::')) label = '锚点 XPath（抗改版）';
      else if (sel.includes('normalize-space')) label = '文本 XPath';
      else if (sel.includes('contains(@class')) label = '抗哈希 XPath';
      else label = '结构 XPath';
    } else if (/^#[^\s>]+$/.test(sel)) {
      label = 'ID 定位';
    } else if (sel.includes('[class*=')) {
      label = '抗哈希 CSS';
    } else if (/\[(data-|name=|aria-label=|placeholder=)/.test(sel)) {
      label = '属性 CSS';
    } else if (sel.includes(' > ')) {
      label = '结构 CSS';
    }
    const shortSel = sel.length > 42 ? sel.slice(0, 42) + '…' : sel;
    const score = selectorStabilityScore(sel);
    let reason = '按稳定度排序';
    if (count > 1) reason = '命中多个（需收敛）';
    else if (hasSelectorIndex(sel)) reason = '唯一命中（含下标）';
    else if (score <= 20) reason = '推荐：唯一语义定位';
    else if (count === 1) reason = '唯一命中';
    return `${label} · ${reason} (命中${count}) · ${shortSel}`;
  }

  // ============================================================
  // 数据提取引擎
  // ============================================================

  function extractTableData(el) {
    if (!el) return [];
    // 1. 若选中了 AntD/Element/Arco 表格容器或内部某部分，自动合并分离的表头与表体
    const frameworkRoot = el.matches?.('.ant-table, .el-table, .arco-table, .semi-table')
      ? el
      : el.closest?.('.ant-table, .el-table, .arco-table, .semi-table');
    const searchRoot = frameworkRoot && el.tagName !== 'TABLE' ? frameworkRoot : el;

    const trList = Array.from(searchRoot.querySelectorAll('tr')).filter(tr => {
      if (tr.getAttribute('aria-hidden') === 'true') return false;
      if (tr.classList && (tr.classList.contains('ant-table-measure-row') || tr.classList.contains('ant-table-placeholder'))) return false;
      // 跳过 Element UI / AntD 固定列克隆层，避免行重复
      if (tr.closest('.el-table__fixed, .el-table__fixed-right, .el-table__fixed-left, .ant-table-fixed-left, .ant-table-fixed-right')) return false;
      // 若 searchRoot 本身是 <table>，跳过嵌套子表格内的 <tr>
      if (searchRoot.tagName === 'TABLE' && tr.closest('table') !== searchRoot) return false;
      return true;
    });
    if (trList.length > 0) {
      const rows = trList.map(r =>
        Array.from(r.querySelectorAll(':scope > th, :scope > td')).map(cell => (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim())
      ).filter(r => r.some(Boolean));
      if (rows.length > 0) return rows;
    }

    // 2. ARIA 表格 / Div 表格（role="table" / role="grid" / role="treegrid"）
    const ariaRows = Array.from(el.querySelectorAll('[role="row"]')).filter(r => r.getAttribute('aria-hidden') !== 'true');
    if (ariaRows.length > 0) {
      const rows = ariaRows.map(r =>
        Array.from(r.querySelectorAll('[role="columnheader"], [role="rowheader"], [role="cell"], [role="gridcell"]'))
          .map(cell => (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim())
      ).filter(r => r.some(Boolean));
      if (rows.length > 0) return rows;
    }

    // 3. 定义列表 <dl> (dt + dd)
    const dts = Array.from(el.querySelectorAll('dt'));
    const dds = Array.from(el.querySelectorAll('dd'));
    if (dts.length > 0 && dts.length === dds.length) {
      return dts.map((dt, idx) => [
        (dt.innerText || dt.textContent || '').replace(/\s+/g, ' ').trim(),
        (dds[idx].innerText || dds[idx].textContent || '').replace(/\s+/g, ' ').trim(),
      ]).filter(r => r.some(Boolean));
    }

    // 4. 通用 Div 多列列表兜底（子元素至少 2 个且每个子元素含 >=2 个子块）
    const children = Array.from(el.children || []).filter(c => c.nodeType === 1);
    if (children.length >= 2) {
      const divRows = children.map(row =>
        Array.from(row.children || []).map(cell => (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim())
      ).filter(r => r.length >= 2 && r.some(Boolean));
      if (divRows.length >= 2) return divRows;
    }
    return [];
  }

  function extractChartFallback(el) {
    if (!el) return { library: 'unknown', labels: [], series: [] };
    const svg = el.tagName.toLowerCase() === 'svg' ? el : el.querySelector('svg');
    if (svg) {
      const texts = Array.from(svg.querySelectorAll('text'))
        .map(n => (n.textContent || '').trim())
        .filter(Boolean);
      return {
        library: 'svg',
        texts,
        note: 'SVG 图表文本提取（后台执行时会自动尝试读取 ECharts/Chart.js/Highcharts 原始数据）',
      };
    }
    const canvas = el.tagName.toLowerCase() === 'canvas' ? el : el.querySelector('canvas');
    if (canvas) {
      return {
        library: 'canvas',
        width: canvas.width,
        height: canvas.height,
        echartsInstanceId: el.getAttribute('_echarts_instance_') || canvas.closest?.('[_echarts_instance_]')?.getAttribute('_echarts_instance_') || null,
        note: 'Canvas 图表：后台执行时将通过主世界引擎读取 ECharts / Chart.js 原始 series 数据',
      };
    }
    return { library: 'unknown', text: (el.innerText || '').trim().slice(0, 500) };
  }

  function extractSingleElement(el, mode, attr, trim = true, absoluteUrl = false) {
    if (!el) return '';
    const norm = (s) => (trim !== false ? String(s ?? '').trim() : String(s ?? ''));
    const resolveAbsUrl = (raw) => {
      const s = norm(raw);
      if (!s || !absoluteUrl) return s;
      try { return new URL(s, location.href).href; } catch { return s; }
    };
    if (mode === 'html') {
      return norm(el.innerHTML || '');
    }
    if (mode === 'value') {
      const v = (el.value !== undefined && el.value !== null) ? el.value : (el.innerText || el.textContent || '');
      return norm(v);
    }
    if (mode === 'href') {
      const rawHref = el.getAttribute ? el.getAttribute('href') : null;
      if (absoluteUrl) return resolveAbsUrl(rawHref || el.href || '');
      return norm(rawHref !== null ? rawHref : (el.href || ''));
    }
    if (mode === 'src') {
      const rawSrc = el.getAttribute ? el.getAttribute('src') : null;
      if (absoluteUrl) return resolveAbsUrl(el.currentSrc || rawSrc || el.src || '');
      return norm(rawSrc !== null ? rawSrc : (el.currentSrc || el.src || ''));
    }
    if (mode === 'attr') {
      const attrName = String(attr || 'href').trim();
      if (attrName === 'src' && absoluteUrl && el.currentSrc) return norm(el.currentSrc);
      const rawAttr = el.getAttribute ? (el.getAttribute(attrName) || '') : '';
      return (absoluteUrl && (attrName === 'href' || attrName === 'src')) ? resolveAbsUrl(rawAttr) : norm(rawAttr);
    }
    if (mode === 'table') {
      return extractTableData(el);
    }
    if (mode === 'chart') {
      return extractChartFallback(el);
    }
    return norm(el.innerText || el.textContent || '');
  }

  function extractField(field, { frameScoped = false } = {}) {
    const selectors = Array.isArray(field.selectors) && field.selectors.length
      ? field.selectors
      : (field.selector ? [field.selector] : []);
    const mode = field.mode || 'text';
    const attr = field.attr || '';
    const trim = field.trim !== false;
    const absoluteUrl = Boolean(field.absoluteUrl);
    const multiple = Boolean(field.multiple) || mode === 'list';
    const policy = field.locatorPolicy || (multiple ? 'collection' : 'single_value');

    const hit = findByCandidates(selectors, field.attrRules || null, { frameScoped });
    if (!hit.elements.length) {
      return {
        value: multiple ? [] : (mode === 'table' ? [] : ''),
        diagnostic: {
          locatorPolicy: policy,
          matchedCount: 0,
          usedSelector: '',
          candidates: hit.candidates || [],
          framePath: hit.framePath,
        },
      };
    }

    if (mode === 'list' || multiple) {
      const effMode = mode === 'list' ? 'text' : mode;
      const values = hit.elements.map(el => extractSingleElement(el, effMode, attr, trim, absoluteUrl)).filter(v => v !== '');
      return {
        value: values,
        diagnostic: {
          locatorPolicy: 'collection',
          matchedCount: hit.matchedCount,
          usedSelector: hit.usedSelector,
          candidates: hit.candidates || [],
          framePath: hit.framePath,
        },
      };
    }

    if (hit.elements.length > 1 && (field.strictSingle || policy === 'single_value_strict')) {
      return {
        ok: false,
        errorCode: 'MULTIPLE_ELEMENTS',
        errorCategory: 'locator',
        error: `单值读取字段「${field.name || ''}」匹配到 ${hit.elements.length} 个候选元素（要求唯一命中 1 个）`,
        value: '',
        diagnostic: {
          locatorPolicy: policy,
          matchedCount: hit.matchedCount,
          usedSelector: hit.usedSelector,
          candidates: hit.candidates || [],
          rejectReason: 'AMBIGUOUS_SINGLE_VALUE',
          framePath: hit.framePath,
        },
      };
    }

    return {
      value: extractSingleElement(hit.elements[0], mode, attr, trim, absoluteUrl),
      diagnostic: {
        locatorPolicy: policy,
        matchedCount: hit.matchedCount,
        usedSelector: hit.usedSelector,
        candidates: hit.candidates || [],
        ...(hit.elements.length > 1 ? { warning: `单值读取匹配到 ${hit.elements.length} 个候选，已取第 1 个` } : {}),
        framePath: hit.framePath,
      },
    };
  }

  async function waitForSelectorDeep(selectors, timeoutMs, attrRules = null, { frameScoped = false, taskId = '', deadlineAt = 0 } = {}) {
    const now = Date.now();
    const localDeadline = now + Math.max(200, timeoutMs);
    const deadline = deadlineAt > 0 ? Math.min(localDeadline, deadlineAt) : localDeadline;
    let lastHit = { elements: [], usedSelector: '', matchedCount: 0, candidates: [], framePath: computeFramePath(), docGen: DOC_GEN };
    while (true) {
      if (isTaskCancelled(taskId)) {
        return { ...lastHit, cancelled: true };
      }
      const hit = findByCandidates(selectors, attrRules, { frameScoped });
      lastHit = hit;
      if (hit.elements.length > 0) return hit;
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      await sleep(Math.min(180, rem));
    }
    return lastHit;
  }

  async function runExtract(payload, timeoutMs, { frameScoped = false, taskId = '', deadlineAt = 0 } = {}) {
    const effDeadline = deadlineAt > 0 ? deadlineAt : (Date.now() + Math.max(1000, timeoutMs));
    const waitFor = payload.waitForSelector || payload.waitForSelectors;
    if (waitFor) {
      const selectors = Array.isArray(waitFor) ? waitFor : [waitFor];
      const hit = await waitForSelectorDeep(selectors, Math.min(timeoutMs - 500, 15000), null, { frameScoped, taskId, deadlineAt: effDeadline });
      if (hit.cancelled) {
        return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
      }
      if (!hit.elements.length) {
        return {
          ok: false,
          errorCode: 'TIMEOUT',
          errorCategory: 'timeout',
          error: `等待目标元素超时: ${selectors.join(', ')}`,
          candidates: hit.candidates || [],
        };
      }
    }
    const waitMs = Math.max(0, Math.min(30000, Number(payload.waitMs) || 0));
    if (waitMs > 0) {
      const rem = Math.max(0, effDeadline - Date.now());
      await sleep(Math.min(waitMs, rem));
      if (isTaskCancelled(taskId)) {
        return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
      }
    }

    const fields = Array.isArray(payload.fields) ? payload.fields : [];
    const values = {};
    const diagnostics = {};
    for (const field of fields) {
      if (isTaskCancelled(taskId)) {
        return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
      }
      const name = String(field.name || '').trim();
      if (!name) continue;
      const res = extractField(field, { frameScoped });
      if (res.ok === false) {
        return res;
      }
      values[name] = res.value;
      diagnostics[name] = res.diagnostic;
    }
    return { ok: true, data: { values, diagnostics } };
  }

  // ============================================================
  // 操作回放引擎（兼容 React/Vue 受控输入框）
  // ============================================================

  function isNodeVisible(node) {
    if (!node || !node.isConnected) return false;
    if (typeof node.checkVisibility === 'function') {
      try {
        if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      } catch { /* ignore */ }
    }
    let cur = node;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 16) {
      const style = window.getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      cur = cur.parentElement;
      depth += 1;
    }
    const r = node.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  function isNodeDisabled(node) {
    if (!node) return true;
    return Boolean(
      node.disabled
      || node.getAttribute?.('aria-disabled') === 'true'
      || node.classList?.contains('ant-pagination-disabled')
      || node.classList?.contains('is-disabled')
      || node.classList?.contains('disabled')
    );
  }

  function isNodeChecked(el) {
    if (!el) return false;
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      return Boolean(el.checked);
    }
    const ariaChecked = el.getAttribute?.('aria-checked');
    if (ariaChecked === 'true') return true;
    if (ariaChecked === 'false') return false;
    const dataState = el.getAttribute?.('data-state');
    if (dataState === 'checked') return true;
    if (dataState === 'unchecked') return false;
    const ariaPressed = el.getAttribute?.('aria-pressed');
    if (ariaPressed === 'true') return true;
    if (ariaPressed === 'false') return false;
    const inputEl = el.querySelector?.('input[type="checkbox"], input[type="radio"]');
    if (inputEl && typeof inputEl.checked === 'boolean') return Boolean(inputEl.checked);
    return Boolean(
      el.classList?.contains('ant-checkbox-checked')
      || el.classList?.contains('ant-switch-checked')
      || el.classList?.contains('el-switch-checked')
      || el.classList?.contains('is-checked')
      || el.classList?.contains('checked')
    );
  }

  function findEditableTarget(el) {
    if (!el || el.nodeType !== 1) return null;
    const nonTextInputTypes = new Set(['hidden', 'checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image']);
    const isDirectEditable = (n) => {
      if (!n || n.nodeType !== 1) return false;
      if (n.isContentEditable) return true;
      if (n.tagName === 'TEXTAREA') return true;
      if (n.tagName === 'INPUT' && !nonTextInputTypes.has(String(n.type || 'text').toLowerCase())) return true;
      return false;
    };
    if (isDirectEditable(el)) return el;
    const inner = Array.from(el.querySelectorAll('input, textarea, [contenteditable]')).filter(n => isDirectEditable(n) && isNodeVisible(n));
    if (inner.length === 1) return inner[0];
    const anyInner = Array.from(el.querySelectorAll('input, textarea, [contenteditable]')).filter(isDirectEditable);
    if (anyInner.length === 1) return anyInner[0];
    return null;
  }

  function findFileInputTarget(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file') return el;
    return el.querySelector?.('input[type="file"]') || null;
  }

  function safeClick(el, extraOpts = {}) {
    if (!el) return { defaultPrevented: false };
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const opts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy, ...extraOpts };
    let defaultPrevented = false;
    const onClickTrack = (e) => { if (e.defaultPrevented) defaultPrevented = true; };
    el.addEventListener('click', onClickTrack, { once: true });
    try {
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, isPrimary: true }));
      }
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerup', { ...opts, pointerId: 1, isPrimary: true }));
      }
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      if (typeof el.click === 'function' && !extraOpts.ctrlKey && !extraOpts.shiftKey && !extraOpts.altKey && !extraOpts.metaKey) {
        el.click();
      } else {
        const clickEv = new MouseEvent('click', opts);
        el.dispatchEvent(clickEv);
        if (clickEv.defaultPrevented) defaultPrevented = true;
      }
    } finally {
      el.removeEventListener('click', onClickTrack);
    }
    return { defaultPrevented };
  }

  function setNativeInputValue(el, value) {
    const strVal = String(value ?? '');
    if (el && el.isContentEditable) {
      el.textContent = strVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    const proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : (el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype);
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && typeof descriptor.set === 'function') {
      descriptor.set.call(el, strVal);
    } else {
      el.value = strVal;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function dispatchKeyPress(el, keyName, modifiers = '', { submitForm = true } = {}) {
    const rawKey = String(keyName || 'Enter');
    const key = rawKey === 'Space' ? ' ' : rawKey;
    const codeMap = {
      Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace',
      Delete: 'Delete', Space: 'Space', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
      ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', PageUp: 'PageUp',
      PageDown: 'PageDown', Home: 'Home', End: 'End',
    };
    const keyCodeMap = {
      Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, Space: 32,
      ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
      PageUp: 33, PageDown: 34, Home: 36, End: 35,
    };
    const code = codeMap[rawKey] || (rawKey.length === 1 ? `Key${rawKey.toUpperCase()}` : rawKey);
    const keyCode = keyCodeMap[rawKey] || (rawKey.length === 1 ? rawKey.toUpperCase().charCodeAt(0) : 0);
    const mod = String(modifiers || '').toLowerCase();
    const target = el || document.activeElement || document.body;
    if (target && typeof target.focus === 'function') {
      try { target.focus(); } catch { /* ignore */ }
    }
    const opts = {
      key, code, keyCode, which: keyCode, bubbles: true, cancelable: true,
      ctrlKey: mod.includes('ctrl'),
      shiftKey: mod.includes('shift'),
      altKey: mod.includes('alt'),
      metaKey: mod.includes('meta'),
    };
    const downNotCanceled = target.dispatchEvent(new KeyboardEvent('keydown', opts));
    target.dispatchEvent(new KeyboardEvent('keypress', opts));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (submitForm && rawKey === 'Enter' && !mod && downNotCanceled && target && target.form) {
      try {
        if (typeof target.form.requestSubmit === 'function') {
          target.form.requestSubmit();
        } else {
          target.form.submit();
        }
      } catch { /* ignore */ }
    }
  }

  // ============================================================
  // 动态网页元素句柄表 (WebElement) —— 动态元素对象模型
  // ============================================================
  const elementHandleMap = new Map();
  let elementHandleSeq = 0;

  function registerElementHandle(el, usedSelector = '') {
    if (!el || el.nodeType !== 1) return null;
    elementHandleSeq += 1;
    const handleId = `el_${Date.now().toString(36)}_${elementHandleSeq}`;
    elementHandleMap.set(handleId, el);
    if (elementHandleMap.size > 1000) {
      // 优先清理已脱离 DOM 的失效句柄，避免大循环冲掉外层 parentVar 句柄
      for (const [k, node] of elementHandleMap.entries()) {
        if (!node || !node.isConnected) elementHandleMap.delete(k);
        if (elementHandleMap.size <= 800) break;
      }
      while (elementHandleMap.size > 1000) {
        const oldestKey = elementHandleMap.keys().next().value;
        elementHandleMap.delete(oldestKey);
      }
    }
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const href = el.href || (typeof el.getAttribute === 'function' ? (el.getAttribute('href') || '') : '');
    const src = el.currentSrc || el.src || (typeof el.getAttribute === 'function' ? (el.getAttribute('src') || '') : '');
    const val = (el.value !== undefined && el.value !== null) ? String(el.value) : '';
    return {
      __type: 'WebElement',
      handleId,
      tag: (el.tagName || '').toLowerCase(),
      text,
      href,
      src,
      value: val,
      selector: usedSelector || '',
    };
  }

  function resolveElementHandle(handleOrId) {
    const id = typeof handleOrId === 'string'
      ? handleOrId
      : (handleOrId && typeof handleOrId === 'object' ? handleOrId.handleId : '');
    if (!id) return null;
    const el = elementHandleMap.get(id) || null;
    if (!el || !el.isConnected) return null;
    return el;
  }

  async function runReplayStep(step, stepIndex, timeoutMs, { frameScoped = false, taskId = '', deadlineAt = 0 } = {}) {
    const type = step && step.type;
    const effDeadline = deadlineAt > 0 ? deadlineAt : (Date.now() + Math.max(500, timeoutMs));
    const remMs = () => Math.max(0, effDeadline - Date.now());
    const selectors = Array.isArray(step.selectors) && step.selectors.length
      ? step.selectors
      : (step.selector ? [step.selector] : []);
    const attrRules = step.attrRules || null;
    const handleId = step._resolvedElementHandle || '';
    const parentHandleId = step._resolvedParentHandle || '';
    const findInRoot = (sels, rootNode) => {
      if (!rootNode) return findByCandidates(sels, attrRules, { frameScoped });
      const candidates = [];
      for (const rawSel of sels) {
        const sel = String(rawSel || '').trim();
        if (!sel) continue;
        const found = queryAllDeep(sel, rootNode, { frameScoped });
        candidates.push({ selector: sel, matchedCount: found.length, samples: summarizeCandidateNodes(found, 3) });
        if (found.length) return { elements: found, usedSelector: sel, matchedCount: found.length, candidates, framePath: computeFramePath(), docGen: DOC_GEN };
      }
      const enabledRules = attrRules && Array.isArray(attrRules.attrs)
        ? attrRules.attrs.filter(a => a && a.enabled && a.name)
        : [];
      if (enabledRules.length) {
        const byAttr = findByAttrRules(attrRules, { frameScoped, root: rootNode });
        const desc = `${attrRules.tag || '*'}[${enabledRules.map(a => `${a.name} ${a.op} "${a.value}"`).join(', ')}]`;
        candidates.push({ selector: `attr:${desc}`, matchedCount: byAttr.length, samples: summarizeCandidateNodes(byAttr, 3) });
        if (byAttr.length) return { elements: byAttr, usedSelector: `attr:${desc}`, matchedCount: byAttr.length, candidates, framePath: computeFramePath(), docGen: DOC_GEN };
      }
      return { elements: [], usedSelector: '', matchedCount: 0, candidates, framePath: computeFramePath(), docGen: DOC_GEN };
    };
    const filterByWaitState = (elements, waitState) => {
      if (!Array.isArray(elements) || !elements.length) return [];
      if (waitState === 'visible') return elements.filter(isNodeVisible);
      if (waitState === 'enabled') return elements.filter(el => isNodeVisible(el) && !isNodeDisabled(el));
      return elements;
    };
    const waitEl = async (ms, { waitState = 'attached' } = {}) => {
      if (isTaskCancelled(taskId)) {
        return { elements: [], usedSelector: '', matchedCount: 0, cancelled: true, candidates: [] };
      }
      const deadline = Math.min(effDeadline, Date.now() + Math.max(200, Math.min(timeoutMs, ms)));
      if (handleId) {
        const node = resolveElementHandle(handleId);
        if (!node) {
          return { elements: [], usedSelector: '', matchedCount: 0, staleHandle: true, candidates: [], framePath: computeFramePath(), docGen: DOC_GEN };
        }
        if (waitState === 'attached') {
          return { elements: [node], usedSelector: `WebElement(${handleId})`, matchedCount: 1, candidates: [], framePath: computeFramePath(), docGen: DOC_GEN };
        }
        while (true) {
          if (isTaskCancelled(taskId)) return { elements: [], usedSelector: '', matchedCount: 0, cancelled: true, candidates: [] };
          if (!node.isConnected) return { elements: [], usedSelector: '', matchedCount: 0, staleHandle: true, candidates: [] };
          const filtered = filterByWaitState([node], waitState);
          if (filtered.length) return { elements: filtered, usedSelector: `WebElement(${handleId})`, matchedCount: 1, candidates: [], framePath: computeFramePath(), docGen: DOC_GEN };
          const r = deadline - Date.now();
          if (r <= 0) return { elements: [], usedSelector: `WebElement(${handleId})`, matchedCount: 0, stateNotMet: waitState, candidates: [], framePath: computeFramePath(), docGen: DOC_GEN };
          await sleep(Math.min(160, r));
        }
      }
      if (parentHandleId) {
        const parentNode = resolveElementHandle(parentHandleId);
        if (!parentNode) {
          return { elements: [], usedSelector: '', matchedCount: 0, staleHandle: true, staleParent: true, candidates: [], framePath: computeFramePath(), docGen: DOC_GEN };
        }
        let lastHit = { elements: [], usedSelector: '', matchedCount: 0, candidates: [] };
        while (true) {
          if (isTaskCancelled(taskId)) return { ...lastHit, cancelled: true };
          if (!parentNode.isConnected) return { elements: [], usedSelector: '', matchedCount: 0, staleHandle: true, staleParent: true, candidates: [] };
          const hit = findInRoot(selectors, parentNode);
          const filtered = filterByWaitState(hit.elements, waitState);
          lastHit = { ...hit, elements: filtered, matchedCount: filtered.length };
          if (filtered.length) return lastHit;
          const r = deadline - Date.now();
          if (r <= 0) break;
          await sleep(Math.min(160, r));
        }
        return lastHit;
      }
      if (waitState === 'attached') {
        return waitForSelectorDeep(selectors, Math.min(timeoutMs, ms), attrRules, { frameScoped, taskId, deadlineAt: effDeadline });
      }
      let lastHit = { elements: [], usedSelector: '', matchedCount: 0, candidates: [], framePath: computeFramePath(), docGen: DOC_GEN };
      while (true) {
        if (isTaskCancelled(taskId)) return { ...lastHit, cancelled: true };
        const hit = findByCandidates(selectors, attrRules, { frameScoped });
        const filtered = filterByWaitState(hit.elements, waitState);
        lastHit = { ...hit, elements: filtered, matchedCount: filtered.length, ...(hit.elements.length && !filtered.length ? { stateNotMet: waitState } : {}) };
        if (filtered.length) return lastHit;
        const r = deadline - Date.now();
        if (r <= 0) break;
        await sleep(Math.min(180, r));
      }
      return lastHit;
    };
    const num = stepIndex + 1;
    // 单元素动作 Locator 策略 (single_action)：0 命中报 NOT_FOUND（句柄失效报 STALE_ELEMENT），>1 命中报 MULTIPLE_ELEMENTS 并附候选与命中数，绝不静默误点
    const checkUniqueHit = (hit, actionLabel) => {
      if (hit && hit.cancelled) {
        return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
      }
      if (hit && hit.staleHandle) {
        return {
          ok: false,
          errorCode: 'STALE_ELEMENT',
          errorCategory: 'locator',
          locatorPolicy: 'single_action',
          matchedCount: 0,
          rejectReason: hit.staleParent ? 'STALE_PARENT_HANDLE' : 'STALE_ELEMENT_HANDLE',
          framePath: computeFramePath(),
          error: hit.staleParent
            ? `第 ${num} 步引用的父元素变量已失效（节点已脱离页面或页面已刷新）`
            : `第 ${num} 步引用的动态元素对象已失效（节点已脱离页面或页面已刷新）`,
        };
      }
      if (!hit || !hit.elements || !hit.elements.length) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorCategory: 'locator',
          locatorPolicy: 'single_action',
          matchedCount: 0,
          candidates: (hit && hit.candidates) || [],
          rejectReason: 'NO_MATCH',
          framePath: computeFramePath(),
          error: `第 ${num} 步未找到${actionLabel}: ${selectors.join(', ') || handleId}`,
        };
      }
      if (!handleId && hit.elements.length > 1) {
        return {
          ok: false,
          errorCode: 'MULTIPLE_ELEMENTS',
          errorCategory: 'locator',
          locatorPolicy: 'single_action',
          matchedCount: hit.elements.length,
          usedSelector: hit.usedSelector || '',
          candidates: hit.candidates || [],
          rejectReason: 'AMBIGUOUS_MULTIPLE_MATCHES',
          framePath: computeFramePath(),
          error: `第 ${num} 步「${actionLabel}」匹配到 ${hit.elements.length} 个元素（要求唯一命中 1 个），请编辑元素定位使其唯一，或改用「循环相似元素」逐个操作`,
        };
      }
      return null;
    };

    if (type === 'wait') {
      const ms = Math.max(0, Math.min(30000, Number(step.ms) || 500));
      const waitEnd = Math.min(effDeadline, Date.now() + Math.min(ms, timeoutMs));
      while (Date.now() < waitEnd) {
        if (isTaskCancelled(taskId)) {
          return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
        }
        await sleep(Math.min(120, Math.max(0, waitEnd - Date.now())));
      }
      return { ok: true };
    }

    if (type === 'wait_for') {
      const waitState = ['attached', 'visible', 'enabled'].includes(step.waitState) ? step.waitState : 'attached';
      const hit = await waitEl(Number(step.timeoutMs) || 10000, { waitState });
      if (hit.cancelled) {
        return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
      }
      if (hit.staleHandle) {
        return { ok: false, errorCode: 'STALE_ELEMENT', errorCategory: 'locator', error: `第 ${num} 步等待的动态元素对象已失效` };
      }
      if (!hit.elements.length) {
        if (step.onTimeout === 'continue') {
          return { ok: true, timedOut: true, result: false, usedSelector: '', matchedCount: 0, candidates: hit.candidates || [] };
        }
        const stateLabel = waitState === 'visible' ? '可见' : (waitState === 'enabled' ? '可交互' : '出现');
        return {
          ok: false,
          errorCode: 'TIMEOUT',
          errorCategory: 'timeout',
          matchedCount: 0,
          candidates: hit.candidates || [],
          error: `第 ${num} 步等待元素${stateLabel}超时: ${selectors.join(', ') || handleId}`,
        };
      }
      return { ok: true, timedOut: false, result: true, usedSelector: hit.usedSelector, matchedCount: hit.matchedCount };
    }

    if (type === 'wait_hidden') {
      const deadline = Math.min(effDeadline, Date.now() + Math.min(timeoutMs, Number(step.timeoutMs) || 15000));
      const queryNodesNow = () => {
        if (handleId) {
          const n = resolveElementHandle(handleId);
          return n ? [n] : [];
        }
        if (parentHandleId) {
          const p = resolveElementHandle(parentHandleId);
          if (!p) return [];
          return findInRoot(selectors, p).elements;
        }
        return findByCandidates(selectors, attrRules, { frameScoped }).elements;
      };
      const appearFirstMs = Math.max(0, Math.min(30000, Number(step.waitAppearFirstMs) || 0));
      if (appearFirstMs > 0) {
        const appearDeadline = Math.min(deadline, Date.now() + appearFirstMs);
        while (Date.now() < appearDeadline) {
          if (isTaskCancelled(taskId)) {
            return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
          }
          if (queryNodesNow().some(isNodeVisible)) break;
          await sleep(Math.min(120, Math.max(0, appearDeadline - Date.now())));
        }
      }
      while (true) {
        if (isTaskCancelled(taskId)) {
          return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
        }
        if (!queryNodesNow().some(isNodeVisible)) {
          return { ok: true, timedOut: false, result: true, usedSelector: selectors[0] || (handleId ? `WebElement(${handleId})` : '') };
        }
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        await sleep(Math.min(180, rem));
      }
      if (step.onTimeout === 'continue') {
        return { ok: true, timedOut: true, result: false, usedSelector: selectors[0] || '' };
      }
      return { ok: false, errorCode: 'TIMEOUT', errorCategory: 'timeout', error: `第 ${num} 步等待元素消失超时: ${selectors.join(', ') || handleId}` };
    }

    if (type === 'for_each') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      if (hit.cancelled) {
        return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
      }
      if (hit.staleHandle) {
        return { ok: false, errorCode: 'STALE_ELEMENT', errorCategory: 'locator', error: `第 ${num} 步批量抓取引用的父元素或元素句柄已失效` };
      }
      const name = String(step.name || `items_${num}`).trim();
      const maxItems = Math.max(1, Math.min(500, Number(step.maxItems) || 100));
      const subFields = Array.isArray(step.fields) ? step.fields : [];
      if (!hit.elements.length) {
        return { ok: true, name, value: [], diagnostic: { matchedCount: 0, usedSelector: '' } };
      }
      const rows = hit.elements.slice(0, maxItems).map(card => {
        if (!subFields.length) {
          return (card.innerText || card.textContent || '').replace(/\s+/g, ' ').trim();
        }
        const obj = {};
        for (const sf of subFields) {
          const fname = String(sf.name || '').trim();
          if (!fname) continue;
          const sfSels = Array.isArray(sf.selectors) && sf.selectors.length
            ? sf.selectors
            : (sf.selector ? [sf.selector] : []);
          let foundEl = null;
          for (const rawS of sfSels) {
            const s = String(rawS || '').trim();
            if (!s) continue;
            const list = queryAllDeep(s, card, { frameScoped });
            if (list.length) {
              foundEl = list[0];
              break;
            }
          }
          obj[fname] = foundEl ? extractSingleElement(foundEl, sf.mode || 'text', sf.attr || '', sf.trim !== false, Boolean(sf.absoluteUrl)) : '';
        }
        return obj;
      });
      return {
        ok: true,
        name,
        value: rows,
        diagnostic: { matchedCount: hit.matchedCount, usedSelector: hit.usedSelector },
      };
    }

    if (type === 'scroll') {
      const mode = step.scrollMode || '';
      const docMaxHeight = Math.max(
        document.body ? document.body.scrollHeight : 0,
        document.documentElement ? document.documentElement.scrollHeight : 0
      );
      if (mode === 'top') {
        window.scrollTo(0, 0);
      } else if (mode === 'bottom') {
        window.scrollTo(0, docMaxHeight);
      } else if (mode === 'down') {
        window.scrollBy(0, Math.abs(Number(step.y) || 600));
      } else if (mode === 'up') {
        window.scrollBy(0, -Math.abs(Number(step.y) || 600));
      } else if (mode.startsWith('container_')) {
        const cSels = Array.isArray(step.containerSelectors) && step.containerSelectors.length
          ? step.containerSelectors
          : (step.containerSelector ? [step.containerSelector] : selectors);
        let containerEl = null;
        if (handleId && !step.containerSelector && !(step.containerSelectors && step.containerSelectors.length)) {
          containerEl = resolveElementHandle(handleId);
          if (!containerEl) return { ok: false, errorCode: 'STALE_ELEMENT', errorCategory: 'locator', error: `第 ${num} 步滚动容器句柄已失效` };
        } else {
          const cHit = await waitForSelectorDeep(cSels, Math.min(timeoutMs, Number(step.timeoutMs) || 6000), attrRules, { frameScoped, taskId, deadlineAt: effDeadline });
          const uniqErr = checkUniqueHit(cHit, '滚动容器元素');
          if (uniqErr) return uniqErr;
          containerEl = cHit.elements[0];
        }
        // 若选中的是容器内部子元素而非实际滚动层，自动向上查找最近的溢出滚动容器
        let scroller = containerEl;
        while (scroller && scroller !== document.body && scroller !== document.documentElement) {
          const st = window.getComputedStyle(scroller);
          if ((st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflow === 'auto' || st.overflow === 'scroll') && scroller.scrollHeight > scroller.clientHeight) {
            break;
          }
          if (scroller === containerEl && scroller.scrollHeight > scroller.clientHeight + 2) break;
          scroller = scroller.parentElement;
        }
        const targetScroller = (scroller && scroller.scrollHeight > scroller.clientHeight) ? scroller : containerEl;
        const delta = Math.abs(Number(step.y) || 600);
        if (mode === 'container_top') targetScroller.scrollTop = 0;
        else if (mode === 'container_bottom') targetScroller.scrollTop = targetScroller.scrollHeight;
        else if (mode === 'container_down') targetScroller.scrollTop += delta;
        else if (mode === 'container_up') targetScroller.scrollTop = Math.max(0, targetScroller.scrollTop - delta);
      } else if (mode === 'element' || (!mode && (handleId || selectors.length))) {
        const hit = await waitEl(Number(step.timeoutMs) || 6000);
        const uniqErr = checkUniqueHit(hit, '滚动目标元素');
        if (uniqErr) return uniqErr;
        const block = ['start', 'center', 'end', 'nearest'].includes(step.align) ? step.align : 'center';
        hit.elements[0].scrollIntoView({ behavior: 'instant', block });
      } else {
        window.scrollTo(0, Number(step.y) || docMaxHeight);
      }
      await sleep(220);
      return { ok: true };
    }

    if (type === 'click') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '点击目标');
      if (uniqErr) return uniqErr;
      const el = hit.elements[0];
      if (!isNodeVisible(el)) {
        return { ok: false, errorCode: 'NOT_INTERACTABLE', errorCategory: 'locator', error: `第 ${num} 步点击目标当前不可见（display:none / 隐藏或尺寸为 0）` };
      }
      if (isNodeDisabled(el)) {
        return { ok: false, errorCode: 'NOT_INTERACTABLE', errorCategory: 'locator', error: `第 ${num} 步点击目标当前处于禁用 (disabled) 状态` };
      }
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const clickType = step.clickType || 'single';
      const mod = String(step.modifiers || '').toLowerCase();
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const mouseOpts = {
        bubbles: true, cancelable: true, view: window,
        clientX: cx, clientY: cy,
        ctrlKey: mod.includes('ctrl'),
        shiftKey: mod.includes('shift'),
        altKey: mod.includes('alt'),
        metaKey: mod.includes('meta'),
      };
      const anchor = el.tagName === 'A' ? el : (el.closest ? el.closest('a[href]') : null);
      const candidateNewTabUrl = (clickType === 'single' && anchor && anchor.target === '_blank' && anchor.href && /^https?:\/\//i.test(anchor.href))
        ? anchor.href
        : '';
      let defaultPrevented = false;
      if (clickType === 'right') {
        el.dispatchEvent(new MouseEvent('mousedown', { ...mouseOpts, button: 2, buttons: 2 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, button: 2, buttons: 0 }));
        el.dispatchEvent(new MouseEvent('contextmenu', { ...mouseOpts, button: 2 }));
      } else if (clickType === 'double') {
        el.dispatchEvent(new MouseEvent('mousedown', { ...mouseOpts, detail: 1, button: 0 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, detail: 1, button: 0 }));
        el.dispatchEvent(new MouseEvent('click', { ...mouseOpts, detail: 1, button: 0 }));
        el.dispatchEvent(new MouseEvent('mousedown', { ...mouseOpts, detail: 2, button: 0 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, detail: 2, button: 0 }));
        el.dispatchEvent(new MouseEvent('click', { ...mouseOpts, detail: 2, button: 0 }));
        el.dispatchEvent(new MouseEvent('dblclick', { ...mouseOpts, detail: 2, button: 0 }));
      } else if (mod) {
        const resClick = safeClick(el, mouseOpts);
        defaultPrevented = Boolean(resClick && resClick.defaultPrevented);
      } else {
        const resClick = safeClick(el);
        defaultPrevented = Boolean(resClick && resClick.defaultPrevented);
      }
      const openInNewTabUrl = (candidateNewTabUrl && !defaultPrevented) ? candidateNewTabUrl : '';
      await sleep(220);
      return { ok: true, usedSelector: hit.usedSelector, ...(openInNewTabUrl ? { openInNewTabUrl } : {}) };
    }

    if (type === 'input') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '输入框');
      if (uniqErr) return uniqErr;
      const el = hit.elements[0];
      const target = findEditableTarget(el);
      if (!target) {
        return {
          ok: false,
          errorCode: 'NOT_EDITABLE',
          errorCategory: 'locator',
          error: `第 ${num} 步命中的 <${(el.tagName || '').toLowerCase()}> 不是可编辑输入框，且内部未找到唯一输入框元素`,
        };
      }
      if (isNodeDisabled(target) || target.readOnly) {
        return {
          ok: false,
          errorCode: 'NOT_INTERACTABLE',
          errorCategory: 'locator',
          error: `第 ${num} 步目标输入框处于禁用 (disabled) 或只读 (readonly) 状态`,
        };
      }
      target.scrollIntoView({ behavior: 'instant', block: 'center' });
      target.focus();
      const rawVal = String(step.value ?? '');
      const isAppend = step.inputMode === 'append';
      const baseVal = isAppend
        ? (target.isContentEditable ? String(target.textContent || '') : String(target.value ?? ''))
        : '';
      const expectedVal = baseVal + rawVal;
      const typeDelay = Math.max(0, Math.min(300, Number(step.typeDelayMs) || 0));
      if (typeDelay > 0 && rawVal.length > 0) {
        let cur = baseVal;
        if (!isAppend) setNativeInputValue(target, '');
        for (const ch of rawVal) {
          if (isTaskCancelled(taskId)) {
            return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
          }
          if (remMs() <= 0) {
            return { ok: false, errorCode: 'TIMEOUT', errorCategory: 'timeout', error: `第 ${num} 步逐字输入超时` };
          }
          cur += ch;
          target.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
          setNativeInputValue(target, cur);
          target.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
          await sleep(Math.min(typeDelay, Math.max(0, remMs())));
        }
      } else {
        setNativeInputValue(target, expectedVal);
      }
      if (step.verifyValue) {
        await sleep(60);
        const actualVal = target.isContentEditable ? String(target.textContent || '') : String(target.value ?? '');
        if (actualVal !== expectedVal) {
          return {
            ok: false,
            errorCode: 'POSTCONDITION_FAILED',
            errorCategory: 'postcondition',
            error: `第 ${num} 步输入值回读校验失败（期望「${expectedVal.slice(0, 40)}」，实际「${actualVal.slice(0, 40)}」）`,
          };
        }
      }
      if (step.pressEnter) {
        await sleep(80);
        dispatchKeyPress(target, 'Enter', '', { submitForm: step.submitOnEnter !== false });
      }
      await sleep(160);
      return { ok: true, usedSelector: hit.usedSelector };
    }

    if (type === 'hover') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '悬停目标');
      if (uniqErr) return uniqErr;
      const el = hit.elements[0];
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const opts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
      if (typeof PointerEvent === 'function') {
        el.dispatchEvent(new PointerEvent('pointerover', { ...opts, pointerId: 1, isPrimary: true }));
        el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false, pointerId: 1, isPrimary: true }));
        el.dispatchEvent(new PointerEvent('pointermove', { ...opts, pointerId: 1, isPrimary: true }));
      }
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
      el.dispatchEvent(new MouseEvent('mousemove', opts));
      if (step.waitMenuSelector) {
        const mHit = await waitForSelectorDeep([String(step.waitMenuSelector)], Math.min(3000, Math.max(300, remMs())), null, { frameScoped, taskId, deadlineAt: effDeadline });
        if (mHit.cancelled) return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
        if (!mHit.elements.some(isNodeVisible)) {
          return { ok: false, errorCode: 'POSTCONDITION_FAILED', errorCategory: 'postcondition', error: `第 ${num} 步悬停后未检测到目标菜单出现: ${step.waitMenuSelector}` };
        }
      } else {
        await sleep(240);
      }
      return { ok: true, usedSelector: hit.usedSelector };
    }

    if (type === 'select') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '下拉选择目标');
      if (uniqErr) return uniqErr;
      const el = hit.elements[0];
      const matchMode = step.matchMode === 'text' ? 'exact' : (step.matchMode || 'contains'); // contains | exact | value | index
      const want = String(step.value ?? step.optionText ?? '').trim();
      if (!want && matchMode !== 'index') {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步下拉选择缺少选项值 (value)` };
      }
      // 1. 原生 <select>
      if (el.tagName === 'SELECT') {
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
        const opts = Array.from(el.options || []);
        let matched = null;
        if (matchMode === 'index') {
          const idx = Number(want);
          matched = (Number.isInteger(idx) && idx >= 0 && idx < opts.length) ? opts[idx] : null;
        } else if (matchMode === 'value') {
          matched = opts.find(o => o.value === want) || null;
        } else if (matchMode === 'exact') {
          matched = opts.find(o => (o.textContent || '').trim() === want) || null;
        } else {
          matched = opts.find(o => o.value === want || (o.textContent || '').trim() === want)
            || opts.find(o => (o.textContent || '').trim().includes(want))
            || null;
        }
        if (!matched) {
          return { ok: false, errorCode: 'NOT_FOUND', error: `第 ${num} 步下拉框未找到选项: ${want}` };
        }
        if (matched.disabled) {
          return { ok: false, errorCode: 'NOT_INTERACTABLE', error: `第 ${num} 步下拉选项「${want}」处于禁用状态` };
        }
        setNativeInputValue(el, matched.value);
        await sleep(160);
        return { ok: true, usedSelector: hit.usedSelector };
      }
      // 2. 自定义下拉框（AntD / Element / Arco / Semi / ARIA combobox）：优先匹配展开后新出现的弹层选项
      const optionSel = step.optionSelector
        || '[role="option"], .ant-select-item-option, .el-select-dropdown__item, .arco-select-option, .semi-select-option, li[class*="option"]';
      const beforeVisibleOpts = new Set(queryAllDeep(optionSel, document, { frameScoped }).filter(isNodeVisible));
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      safeClick(el);
      await sleep(260);
      const searchText = String(step.searchText || '').trim();
      if (searchText) {
        const searchInp = findEditableTarget(el) || document.activeElement;
        if (searchInp && findEditableTarget(searchInp)) {
          setNativeInputValue(searchInp, searchText);
          await sleep(240);
        }
      }
      const optDeadline = Math.min(effDeadline, Date.now() + Math.min(timeoutMs, 5000));
      let pickedOpt = null;
      const ariaCtrlId = el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '';
      const pickFromList = (list) => {
        if (!list.length) return null;
        if (matchMode === 'index') {
          const idx = Number(want);
          return (Number.isInteger(idx) && idx >= 0 && idx < list.length) ? list[idx] : null;
        }
        if (matchMode === 'value') {
          return list.find(n => (n.getAttribute('data-value') || n.getAttribute('value') || n.dataset?.value || '') === want)
            || list.find(n => (n.innerText || n.textContent || '').trim() === want) || null;
        }
        if (matchMode === 'exact') {
          return list.find(n => (n.innerText || n.textContent || '').trim() === want) || null;
        }
        return list.find(n => (n.innerText || n.textContent || '').trim() === want)
          || list.find(n => (n.innerText || n.textContent || '').trim().includes(want)) || null;
      };
      while (Date.now() < optDeadline) {
        if (isTaskCancelled(taskId)) {
          return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
        }
        const scopedMenu = ariaCtrlId ? document.getElementById(ariaCtrlId) : null;
        if (scopedMenu) {
          const scopedOpts = queryAllDeep(optionSel, scopedMenu, { frameScoped }).filter(isNodeVisible);
          pickedOpt = pickFromList(scopedOpts);
        }
        if (!pickedOpt) {
          const allVis = queryAllDeep(optionSel, document, { frameScoped }).filter(isNodeVisible);
          const newlyShown = allVis.filter(n => !beforeVisibleOpts.has(n));
          pickedOpt = pickFromList(newlyShown.length ? newlyShown : allVis);
        }
        if (pickedOpt) break;
        await sleep(Math.min(160, Math.max(0, optDeadline - Date.now())));
      }
      if (!pickedOpt) {
        return { ok: false, errorCode: 'NOT_FOUND', error: `第 ${num} 步未在下拉菜单中找到选项: ${want}` };
      }
      if (isNodeDisabled(pickedOpt)) {
        return { ok: false, errorCode: 'NOT_INTERACTABLE', error: `第 ${num} 步下拉选项「${want}」处于禁用状态` };
      }
      pickedOpt.scrollIntoView({ behavior: 'instant', block: 'center' });
      safeClick(pickedOpt);
      await sleep(220);
      return { ok: true, usedSelector: hit.usedSelector };
    }

    if (type === 'date') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '日期/时间选择器');
      if (uniqErr) return uniqErr;
      const el = hit.elements[0];
      const want = String(step.value ?? '').trim();
      const endVal = String(step.endValue ?? '').trim();
      const preset = String(step.preset ?? '').trim();
      if (!want && !preset) {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步日期选择未填写目标日期或快捷预设` };
      }
      el.scrollIntoView({ behavior: 'instant', block: 'center' });

      // 若指定快捷时间预设（如「近7天」「昨日」「实时」），记录点击前可见项，优先点选展开后新出现的快捷项
      if (preset) {
        const lit = escapeXPathLiteral(preset);
        const presetXpath = `//*[self::button or self::li or self::span or self::div or self::a][normalize-space(.)=${lit}]`;
        const beforePresetVis = new Set(queryAllDeep(presetXpath, document, { frameScoped }).filter(n => isNodeVisible(n) && !isOwnUiNode(n)));
        safeClick(el);
        await sleep(280);
        const presetHit = await waitForSelectorDeep([presetXpath], Math.min(4000, Math.max(400, remMs())), null, { frameScoped, taskId, deadlineAt: effDeadline });
        if (presetHit.cancelled) return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
        const visList = presetHit.elements.filter(n => isNodeVisible(n) && !isOwnUiNode(n));
        const visibleItem = visList.find(n => !beforePresetVis.has(n)) || visList[0] || null;
        if (!visibleItem) {
          return { ok: false, errorCode: 'NOT_FOUND', error: `第 ${num} 步未找到时间快捷项: ${preset}` };
        }
        safeClick(visibleItem);
        await sleep(240);
        return { ok: true, usedSelector: hit.usedSelector };
      }

      // 原生 <input> 或内部包含单/双 input 的日期/范围组件
      const inputs = el.tagName === 'INPUT' ? [el] : Array.from(el.querySelectorAll('input'));
      const rangeParts = endVal
        ? [want, endVal]
        : (want.includes('~') ? want.split('~').map(s => s.trim()).filter(Boolean) : []);
      if (inputs.length >= 2 && rangeParts.length >= 2) {
        for (let idx = 0; idx < 2; idx += 1) {
          const inp = inputs[idx];
          safeClick(inp);
          await sleep(100);
          const wasReadonly = inp.hasAttribute('readonly');
          if (wasReadonly) inp.removeAttribute('readonly');
          inp.focus();
          setNativeInputValue(inp, rangeParts[idx]);
          dispatchKeyPress(inp, 'Enter', '', { submitForm: false });
          if (wasReadonly) inp.setAttribute('readonly', '');
          await sleep(140);
        }
        return { ok: true, usedSelector: hit.usedSelector };
      }
      const inputEl = inputs[0] || null;
      if (inputEl) {
        safeClick(el);
        await sleep(140);
        const wasReadonly = inputEl.hasAttribute('readonly');
        if (wasReadonly) inputEl.removeAttribute('readonly');
        inputEl.focus();
        setNativeInputValue(inputEl, want);
        dispatchKeyPress(inputEl, 'Enter', '', { submitForm: false });
        if (wasReadonly) inputEl.setAttribute('readonly', '');
        await sleep(200);
        return { ok: true, usedSelector: hit.usedSelector };
      }

      // 纯自定义容器且未找到 input：展开面板后优先按新出现的日历单元格点选
      const lit = escapeXPathLiteral(want);
      const cellXpath = `//*[self::td or self::button or self::li or self::span or self::div][normalize-space(.)=${lit}]`;
      const beforeCellVis = new Set(queryAllDeep(cellXpath, document, { frameScoped }).filter(n => isNodeVisible(n) && !isOwnUiNode(n)));
      safeClick(el);
      await sleep(260);
      if (want) {
        const cellHit = await waitForSelectorDeep([cellXpath], Math.min(2500, Math.max(400, remMs())), null, { frameScoped, taskId, deadlineAt: effDeadline });
        if (cellHit.cancelled) return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
        const visList = cellHit.elements.filter(n => isNodeVisible(n) && !isOwnUiNode(n));
        const visCell = visList.find(n => !beforeCellVis.has(n)) || visList[0] || null;
        if (visCell) {
          safeClick(visCell);
          await sleep(220);
          return { ok: true, usedSelector: hit.usedSelector };
        }
      }
      return { ok: false, errorCode: 'NOT_FOUND', error: `第 ${num} 步日期组件内未找到输入框或可点选的日期项「${want}」` };
    }

    if (type === 'press') {
      let target = document.activeElement || document.body;
      let usedSelector = '';
      if (handleId || selectors.length) {
        const hit = await waitEl(Number(step.timeoutMs) || 6000);
        const uniqErr = checkUniqueHit(hit, '按键目标');
        if (uniqErr) return uniqErr;
        target = hit.elements[0];
        usedSelector = hit.usedSelector;
      }
      dispatchKeyPress(target, step.key || 'Enter', step.modifiers || '', { submitForm: step.submitForm !== false });
      await sleep(180);
      return { ok: true, usedSelector, detail: `向 <${(target?.tagName || 'body').toLowerCase()}> 发送按键 ${step.modifiers ? `${step.modifiers}+` : ''}${step.key || 'Enter'}` };
    }

    if (type === 'set_attribute') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '目标元素');
      if (uniqErr) return uniqErr;
      const el = hit.elements[0];
      const attrName = String(step.attrName || '').trim();
      if (!attrName) {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步 set_attribute 缺少属性名 (attrName)` };
      }
      if (/^on[a-z]+$/i.test(attrName)) {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步禁止修改事件处理器属性「${attrName}」` };
      }
      const op = String(step.op || 'set').trim();
      const lowerAttr = attrName.toLowerCase();
      if (op === 'remove') {
        el.removeAttribute(attrName);
        if (lowerAttr === 'disabled' && 'disabled' in el) el.disabled = false;
        else if (lowerAttr === 'readonly' && 'readOnly' in el) el.readOnly = false;
        else if (lowerAttr === 'checked' && 'checked' in el) el.checked = false;
      } else {
        const attrVal = String(step.attrValue ?? '');
        if ((lowerAttr === 'href' || lowerAttr === 'src' || lowerAttr === 'formaction') && /^\s*javascript:/i.test(attrVal)) {
          return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步禁止写入 javascript: 协议属性值` };
        }
        if (lowerAttr === 'disabled' && 'disabled' in el) {
          const boolVal = !['false', '0', ''].includes(attrVal.trim().toLowerCase());
          el.disabled = boolVal;
          if (!boolVal) el.removeAttribute(attrName);
          else el.setAttribute(attrName, attrVal);
        } else if (lowerAttr === 'readonly' && 'readOnly' in el) {
          const boolVal = !['false', '0', ''].includes(attrVal.trim().toLowerCase());
          el.readOnly = boolVal;
          if (!boolVal) el.removeAttribute(attrName);
          else el.setAttribute(attrName, attrVal);
        } else if (lowerAttr === 'checked' && 'checked' in el) {
          const boolVal = !['false', '0', ''].includes(attrVal.trim().toLowerCase());
          el.checked = boolVal;
          if (!boolVal) el.removeAttribute(attrName);
          else el.setAttribute(attrName, attrVal);
        } else if (lowerAttr === 'value' && ('value' in el || el.isContentEditable)) {
          el.setAttribute(attrName, attrVal);
          setNativeInputValue(el, attrVal);
        } else {
          el.setAttribute(attrName, attrVal);
        }
      }
      return { ok: true, usedSelector: hit.usedSelector, detail: `${op === 'remove' ? '已移除' : '已设置'}属性 ${attrName}` };
    }

    if (type === 'get_bounding') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '目标元素');
      if (uniqErr) return uniqErr;
      const el = hit.elements[0];
      const r = el.getBoundingClientRect();
      const visible = isNodeVisible(el);
      const inViewport = visible && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
      const scrollX = window.scrollX || window.pageXOffset || 0;
      const scrollY = window.scrollY || window.pageYOffset || 0;
      return {
        ok: true,
        usedSelector: hit.usedSelector,
        value: {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
          top: Math.round(r.top),
          left: Math.round(r.left),
          right: Math.round(r.right),
          bottom: Math.round(r.bottom),
          centerX: Math.round(r.left + r.width / 2),
          centerY: Math.round(r.top + r.height / 2),
          pageX: Math.round(r.left + scrollX),
          pageY: Math.round(r.top + scrollY),
          dpr: Number(window.devicePixelRatio || 1),
          visible,
          inViewport,
        },
        detail: `视口位置 (${Math.round(r.x)}, ${Math.round(r.y)}) ${Math.round(r.width)}×${Math.round(r.height)}`,
      };
    }

    if (type === 'set_checkbox') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '复选框元素');
      if (uniqErr) return uniqErr;
      const el = hit.elements[0];
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const action = step.checkAction || 'check'; // check | uncheck | toggle
      const inputEl = (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio'))
        ? el
        : el.querySelector('input[type="checkbox"], input[type="radio"]');
      if (inputEl && inputEl.type === 'radio' && action === 'uncheck') {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步单选框 (radio) 不支持取消勾选操作，请改选同组其他单选项` };
      }
      const isCheckedNow = isNodeChecked(el);
      const wantChecked = action === 'toggle' ? !isCheckedNow : (action === 'check');
      if (wantChecked !== isCheckedNow) {
        const clickTarget = (inputEl && isNodeVisible(inputEl)) ? inputEl : el;
        safeClick(clickTarget);
        await sleep(160);
        if (step.verifyState !== false) {
          const afterChecked = isNodeChecked(el);
          if (afterChecked !== wantChecked) {
            return {
              ok: false,
              errorCode: 'POSTCONDITION_FAILED',
              errorCategory: 'postcondition',
              error: `第 ${num} 步复选框状态校验失败（期望${wantChecked ? '已勾选' : '未勾选'}，实际仍为${afterChecked ? '已勾选' : '未勾选'}）`,
            };
          }
        }
      }
      return { ok: true, usedSelector: hit.usedSelector };
    }

    if (type === 'drag_drop') {
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '待拖拽元素');
      if (uniqErr) return uniqErr;
      const srcEl = hit.elements[0];
      srcEl.scrollIntoView({ behavior: 'instant', block: 'center' });
      let targetEl = null;
      const targetSels = Array.isArray(step.targetSelectors) && step.targetSelectors.length
        ? step.targetSelectors
        : (String(step.targetSelector || '').trim() ? [String(step.targetSelector).trim()] : []);
      if (step._resolvedTargetHandle) {
        targetEl = resolveElementHandle(step._resolvedTargetHandle);
        if (!targetEl) {
          return { ok: false, errorCode: 'STALE_ELEMENT', errorCategory: 'locator', error: `第 ${num} 步拖拽目标元素变量已失效` };
        }
      } else if (targetSels.length) {
        const thit = await waitForSelectorDeep(targetSels, Math.min(4000, Math.max(400, remMs())), step.targetAttrRules || null, { frameScoped, taskId, deadlineAt: effDeadline });
        const tErr = checkUniqueHit(thit, '拖拽目标元素');
        if (tErr) return tErr;
        targetEl = thit.elements[0];
      }
      const srcRectBefore = srcEl.getBoundingClientRect();
      let startX = srcRectBefore.left + srcRectBefore.width / 2;
      let startY = srcRectBefore.top + srcRectBefore.height / 2;
      let endX = startX + (Number(step.offsetX) || 0);
      let endY = startY + (Number(step.offsetY) || 0);
      if (targetEl) {
        const trInitial = targetEl.getBoundingClientRect();
        const targetInView = trInitial.top >= 0 && trInitial.bottom <= window.innerHeight && trInitial.left >= 0 && trInitial.right <= window.innerWidth;
        if (!targetInView) {
          targetEl.scrollIntoView({ behavior: 'instant', block: 'nearest' });
          const srAfter = srcEl.getBoundingClientRect();
          if (srAfter.top >= 0 && srAfter.bottom <= window.innerHeight) {
            startX = srAfter.left + srAfter.width / 2;
            startY = srAfter.top + srAfter.height / 2;
          }
        }
        const tr = targetEl.getBoundingClientRect();
        endX = tr.left + tr.width / 2;
        endY = tr.top + tr.height / 2;
      }

      const fireMouse = (el, evType, x, y, buttons = 1) => {
        el.dispatchEvent(new MouseEvent(evType, { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, buttons }));
        if (typeof PointerEvent === 'function' && evType.startsWith('mouse')) {
          const pType = evType.replace('mouse', 'pointer');
          el.dispatchEvent(new PointerEvent(pType, { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, buttons, pointerId: 1, isPrimary: true }));
        }
      };
      const dragMode = step.dragMode || 'auto'; // auto | pointer | html5
      const dt = typeof DataTransfer === 'function' ? new DataTransfer() : null;
      if (dragMode !== 'html5') {
        fireMouse(srcEl, 'mousedown', startX, startY, 1);
      }
      if (dragMode !== 'pointer') {
        try {
          srcEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, clientX: startX, clientY: startY, dataTransfer: dt }));
        } catch { /* ignore */ }
      }
      const stepsCount = 8;
      for (let k = 1; k <= stepsCount; k += 1) {
        if (isTaskCancelled(taskId)) {
          return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
        }
        const cx = startX + ((endX - startX) * k) / stepsCount;
        const cy = startY + ((endY - startY) * k) / stepsCount;
        const overEl = document.elementFromPoint(cx, cy) || targetEl || document;
        if (dragMode !== 'html5') {
          fireMouse(overEl, 'mousemove', cx, cy, 1);
          fireMouse(document, 'mousemove', cx, cy, 1);
        }
        if (dragMode !== 'pointer' && overEl && overEl.nodeType === 1) {
          try {
            overEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, dataTransfer: dt }));
          } catch { /* ignore */ }
        }
        await sleep(22);
      }
      const dropEl = targetEl || document.elementFromPoint(endX, endY) || srcEl;
      if (dragMode !== 'pointer') {
        try {
          dropEl.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, clientX: endX, clientY: endY, dataTransfer: dt }));
          dropEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: endX, clientY: endY, dataTransfer: dt }));
          dropEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: endX, clientY: endY, dataTransfer: dt }));
          srcEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, clientX: endX, clientY: endY, dataTransfer: dt }));
        } catch { /* ignore */ }
      }
      if (dragMode !== 'html5') {
        fireMouse(dropEl, 'mouseup', endX, endY, 0);
      }
      await sleep(180);
      return { ok: true, usedSelector: hit.usedSelector };
    }

    if (type === 'upload_file') {
      if (step._uploadError) {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步上传文件配置无效：${step._uploadError}` };
      }
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '文件上传控件');
      if (uniqErr) return uniqErr;
      const fileInput = findFileInputTarget(hit.elements[0]);
      if (!fileInput) {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步目标元素不是 <input type="file">，且内部未找到文件上传输入框` };
      }
      if (fileInput.disabled) {
        return { ok: false, errorCode: 'NOT_INTERACTABLE', error: `第 ${num} 步文件上传控件处于禁用状态` };
      }
      const rawFiles = Array.isArray(step._resolvedFiles) && step._resolvedFiles.length
        ? step._resolvedFiles
        : (Array.isArray(step.files) && step.files.length
          ? step.files
          : (step.fileBase64 ? [{ name: step.fileName || 'upload.bin', mimeType: step.fileMime || 'application/octet-stream', base64: step.fileBase64 }] : []));
      if (!rawFiles.length) {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步上传文件未提供任何文件内容或本地文件路径` };
      }
      if (typeof DataTransfer !== 'function') {
        return { ok: false, errorCode: 'EXECUTION_ERROR', error: '当前页面环境不支持 DataTransfer 文件注入' };
      }
      const dt = new DataTransfer();
      if (step.clearBefore === false && fileInput.files && fileInput.files.length) {
        for (const existing of Array.from(fileInput.files)) dt.items.add(existing);
      }
      const uploadedNames = [];
      for (const item of rawFiles) {
        const b64 = String(item.base64 || '').replace(/^data:[^;]+;base64,/, '');
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let bi = 0; bi < bin.length; bi += 1) bytes[bi] = bin.charCodeAt(bi);
        const fname = String(item.name || 'upload.bin').trim() || 'upload.bin';
        const mime = String(item.mimeType || 'application/octet-stream').trim() || 'application/octet-stream';
        dt.items.add(new File([bytes], fname, { type: mime }));
        uploadedNames.push(fname);
      }
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(160);
      const actualCount = fileInput.files ? fileInput.files.length : 0;
      if (actualCount === 0) {
        return { ok: false, errorCode: 'POSTCONDITION_FAILED', errorCategory: 'postcondition', error: `第 ${num} 步文件注入后控件 files 仍为空` };
      }
      return {
        ok: true,
        name: String(step.name || '').trim(),
        value: uploadedNames,
        count: actualCount,
        usedSelector: hit.usedSelector,
        detail: `已注入 ${actualCount} 个文件：${uploadedNames.join(', ')}`,
      };
    }

    if (type === 'extract') {
      const name = String(step.name || `step_${num}`).trim();
      const mode = step.mode || 'text';
      const attr = step.attr || '';
      const trim = step.trim !== false;
      const absoluteUrl = Boolean(step.absoluteUrl);
      const multiple = Boolean(step.multiple) || mode === 'list';
      const policy = step.locatorPolicy || (multiple ? 'collection' : 'single_value');

      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      if (hit.cancelled) {
        return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
      }
      if (hit.staleHandle) {
        return {
          ok: false,
          errorCode: 'STALE_ELEMENT',
          errorCategory: 'locator',
          error: hit.staleParent
            ? `第 ${num} 步提取引用的父元素变量已失效`
            : `第 ${num} 步引用的动态元素对象已失效（可能页面已刷新）`,
        };
      }
      if (!hit.elements.length) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorCategory: 'locator',
          locatorPolicy: policy,
          matchedCount: 0,
          candidates: hit.candidates || [],
          rejectReason: 'NO_MATCH',
          framePath: hit.framePath || computeFramePath(),
          error: `第 ${num} 步提取字段「${name}」未匹配到任何页面元素: ${selectors.join(', ') || handleId}`,
        };
      }
      if (multiple) {
        const effMode = mode === 'list' ? 'text' : mode;
        const values = hit.elements.map(el => extractSingleElement(el, effMode, attr, trim, absoluteUrl)).filter(v => v !== '');
        return {
          ok: true,
          name,
          value: values,
          diagnostic: {
            locatorPolicy: 'collection',
            matchedCount: hit.matchedCount,
            usedSelector: hit.usedSelector,
            candidates: hit.candidates || [],
            framePath: hit.framePath || computeFramePath(),
          },
        };
      }
      if (!handleId && hit.elements.length > 1 && (step.strictSingle || policy === 'single_value_strict')) {
        return {
          ok: false,
          errorCode: 'MULTIPLE_ELEMENTS',
          errorCategory: 'locator',
          locatorPolicy: policy,
          matchedCount: hit.matchedCount,
          usedSelector: hit.usedSelector || '',
          candidates: hit.candidates || [],
          rejectReason: 'AMBIGUOUS_SINGLE_VALUE',
          framePath: hit.framePath || computeFramePath(),
          error: `第 ${num} 步单值提取「${name}」匹配到 ${hit.elements.length} 个元素（已开启严格唯一模式）`,
        };
      }
      const val = extractSingleElement(hit.elements[0], mode, attr, trim, absoluteUrl);
      return {
        ok: true,
        name,
        value: val,
        diagnostic: {
          locatorPolicy: policy,
          matchedCount: hit.matchedCount,
          usedSelector: hit.usedSelector,
          candidates: hit.candidates || [],
          ...(hit.elements.length > 1 ? { warning: `单值读取匹配到 ${hit.elements.length} 个候选，已取第 1 个` } : {}),
          framePath: hit.framePath || computeFramePath(),
        },
      };
    }

    // 获取单个动态元素对象 (WebElement)
    if (type === 'get_element') {
      const name = String(step.name || `el_${num}`).trim();
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '单个元素对象');
      if (uniqErr) return uniqErr;
      const handleObj = registerElementHandle(hit.elements[0], hit.usedSelector);
      return {
        ok: true,
        name,
        value: handleObj,
        usedSelector: hit.usedSelector,
        diagnostic: { matchedCount: hit.matchedCount, usedSelector: hit.usedSelector },
      };
    }

    // 获取相似元素列表（先按起止索引切片，再应用 maxItems 上限）
    if (type === 'get_elements') {
      const name = String(step.name || `els_${num}`).trim();
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      if (hit.cancelled) {
        return { ok: false, outcome: 'cancelled', errorCode: 'CANCELLED', errorCategory: 'cancellation', error: '任务已被用户手动停止' };
      }
      if (hit.staleHandle) {
        return { ok: false, errorCode: 'STALE_ELEMENT', errorCategory: 'locator', error: `第 ${num} 步获取相似元素引用的父元素已失效` };
      }
      const maxItems = Math.max(1, Math.min(500, Number(step.maxItems) || 200));
      let matched = Array.isArray(hit.elements) ? hit.elements.slice() : [];
      const totalMatched = matched.length;
      if (totalMatched === 0 && step.allowEmpty === false) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorCategory: 'locator',
          matchedCount: 0,
          candidates: hit.candidates || [],
          error: `第 ${num} 步获取相似元素「${name}」未匹配到任何元素`,
        };
      }
      let resolvedStartIdx = 0;
      if (totalMatched > 0 && (step.startIndex !== undefined || step.endIndex !== undefined)) {
        const rawStart = Number(step.startIndex);
        const rawEnd = Number(step.endIndex);
        const startIdx = (Number.isFinite(rawStart) && step.startIndex !== '' && step.startIndex !== null)
          ? (rawStart < 0 ? Math.max(0, totalMatched + rawStart) : Math.min(totalMatched, rawStart))
          : 0;
        resolvedStartIdx = startIdx;
        const endIdxInclusive = (Number.isFinite(rawEnd) && step.endIndex !== '' && step.endIndex !== null)
          ? (rawEnd < 0 ? totalMatched + rawEnd : rawEnd)
          : totalMatched - 1;
        if (endIdxInclusive < startIdx) matched = [];
        else matched = matched.slice(startIdx, Math.min(totalMatched, endIdxInclusive + 1));
      }
      matched = matched.slice(0, maxItems);
      const op = step.operation || 'element'; // element | text | value | href | html | attr
      let list;
      if (op === 'element') {
        list = matched.map(el => registerElementHandle(el, hit.usedSelector)).filter(Boolean);
      } else {
        list = matched.map(el => extractSingleElement(el, op, step.attr || '', true, Boolean(step.absoluteUrl)));
      }
      return {
        ok: true,
        name,
        value: list,
        count: list.length,
        resolvedStartIndex: resolvedStartIdx,
        totalMatched,
        usedSelector: hit.usedSelector,
        diagnostic: { matchedCount: hit.matchedCount, usedSelector: hit.usedSelector },
      };
    }

    // 获取关联元素（父元素 / 子元素 / 相邻兄弟 / 最近匹配祖先 / 后代 / Shadow 宿主）
    if (type === 'get_related_element') {
      const name = String(step.name || `rel_${num}`).trim();
      const allowedKinds = new Set(['parent', 'children', 'child', 'next_sibling', 'prev_sibling', 'closest', 'descendant', 'shadow_host']);
      const kind = step.relationKind || 'parent';
      if (!allowedKinds.has(kind)) {
        return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步不支持的关联方式: ${kind}` };
      }
      const hit = await waitEl(Number(step.timeoutMs) || 6000);
      const uniqErr = checkUniqueHit(hit, '基准元素');
      if (uniqErr) return uniqErr;
      const baseEl = hit.elements[0];
      const filterSel = String(step.filterSelector || '').trim();
      if (kind === 'children') {
        const maxItems = Math.max(1, Math.min(500, Number(step.maxItems) || 200));
        let kids = Array.from(baseEl.children || []);
        if (filterSel) {
          kids = kids.filter(c => { try { return c.matches(filterSel); } catch { return false; } });
        }
        const handles = kids.slice(0, maxItems).map(c => registerElementHandle(c, `${hit.usedSelector} > child`)).filter(Boolean);
        return { ok: true, name, value: handles, usedSelector: hit.usedSelector };
      }
      let targetEl = null;
      if (kind === 'parent') {
        targetEl = baseEl.parentElement || null;
      } else if (kind === 'shadow_host') {
        const root = typeof baseEl.getRootNode === 'function' ? baseEl.getRootNode() : null;
        targetEl = (root && root.host && root.host.nodeType === 1) ? root.host : null;
      } else if (kind === 'closest') {
        if (!filterSel) {
          return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步 closest 模式缺少祖先匹配选择器 (filterSelector)` };
        }
        try {
          targetEl = baseEl.parentElement ? baseEl.parentElement.closest(filterSel) : null;
        } catch {
          return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步无效的祖先选择器: ${filterSel}` };
        }
      } else if (kind === 'descendant') {
        if (!filterSel) {
          return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步 descendant 模式缺少后代匹配选择器 (filterSelector)` };
        }
        const found = queryAllDeep(filterSel, baseEl, { frameScoped });
        targetEl = found[0] || null;
      } else if (kind === 'child') {
        const rawIdx = step.childIndex;
        const parsedIdx = (rawIdx === undefined || rawIdx === null || rawIdx === '') ? 0 : Number(rawIdx);
        if (!Number.isInteger(parsedIdx)) {
          return { ok: false, errorCode: 'BAD_STEP', error: `第 ${num} 步子元素索引必须为整数: ${rawIdx}` };
        }
        let kids = Array.from(baseEl.children || []);
        if (filterSel) {
          kids = kids.filter(c => { try { return c.matches(filterSel); } catch { return false; } });
        }
        targetEl = parsedIdx < 0 ? kids[kids.length + parsedIdx] : kids[parsedIdx];
      } else if (kind === 'next_sibling') {
        targetEl = baseEl.nextElementSibling || null;
      } else if (kind === 'prev_sibling') {
        targetEl = baseEl.previousElementSibling || null;
      }
      if (!targetEl) {
        return { ok: false, errorCode: 'NOT_FOUND', error: `第 ${num} 步未找到关联元素 (${kind})` };
      }
      const handleObj = registerElementHandle(targetEl, `${hit.usedSelector}:${kind}`);
      return { ok: true, name, value: handleObj, usedSelector: hit.usedSelector };
    }

    return { ok: false, errorCode: 'UNSUPPORTED_STEP', error: `第 ${num} 步类型不支持: ${type}` };
  }

  async function runReplay(payload, timeoutMs) {
    const started = Date.now();
    const initialWait = Math.max(0, Math.min(20000, Number(payload.waitMs) || 0));
    if (initialWait > 0) await sleep(initialWait);

    const steps = Array.isArray(payload.steps) ? payload.steps : [];
    const values = {};
    const diagnostics = {};
    const stepLog = [];

    for (let i = 0; i < steps.length; i += 1) {
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) {
        return { ok: false, errorCode: 'TIMEOUT', error: `回放到第 ${i + 1} 步时超时` };
      }
      const step = steps[i] || {};
      const res = await runReplayStep(step, i, remaining);
      if (!res.ok) return res;
      if (step.type === 'extract') {
        values[res.name] = res.value;
        diagnostics[res.name] = res.diagnostic;
        stepLog.push({ step: i + 1, type: step.type, name: res.name, ok: true, ...(res.diagnostic || {}) });
      } else {
        stepLog.push({ step: i + 1, type: step.type, ok: true, usedSelector: res.usedSelector || undefined });
      }
    }

    return { ok: true, data: { values, diagnostics, stepsExecuted: stepLog.length, stepLog } };
  }

  // ============================================================
  // Shadow DOM 浮层基础设施（样式完全隔离）
  // ============================================================

  let uiShadow = null;

  function ensureUiHost() {
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
      document.documentElement.appendChild(host);
      uiShadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = `
        * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        .bb-highlight {
          position: fixed; pointer-events: none; border: 2px solid #2563eb;
          background: rgba(37, 99, 235, 0.12); border-radius: 3px; z-index: 1;
          transition: all 40ms ease-out;
        }
        .bb-verify-box {
          position: fixed; pointer-events: none;
          border: 2px solid #16a34a;
          background: rgba(22, 163, 74, 0.14);
          border-radius: 4px; z-index: 2;
          box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.75) inset, 0 2px 10px rgba(22, 163, 74, 0.22);
          transition: left 60ms ease-out, top 60ms ease-out, width 60ms ease-out, height 60ms ease-out;
        }
        .bb-verify-box.multi {
          border-color: #2563eb;
          background: rgba(37, 99, 235, 0.12);
          box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.75) inset, 0 2px 10px rgba(37, 99, 235, 0.2);
        }
        .bb-node-focus-box {
          position: fixed; pointer-events: none; z-index: 2;
          border: 2px dashed #f59e0b;
          background: rgba(245, 158, 11, 0.08);
          border-radius: 4px;
        }
        .bb-node-focus-box .bb-verify-tag { background: #d97706; }
        .bb-verify-box.pulse {
          animation: bb-verify-pulse 0.55s ease-out 2;
        }
        @keyframes bb-verify-pulse {
          0% { box-shadow: 0 0 0 0 rgba(22, 163, 74, 0.55); }
          70% { box-shadow: 0 0 0 9px rgba(22, 163, 74, 0); }
          100% { box-shadow: 0 0 0 0 rgba(22, 163, 74, 0); }
        }
        .bb-verify-box.multi.pulse {
          animation: bb-verify-pulse-blue 0.55s ease-out 2;
        }
        @keyframes bb-verify-pulse-blue {
          0% { box-shadow: 0 0 0 0 rgba(37, 99, 235, 0.55); }
          70% { box-shadow: 0 0 0 9px rgba(37, 99, 235, 0); }
          100% { box-shadow: 0 0 0 0 rgba(37, 99, 235, 0); }
        }
        .bb-verify-tag {
          position: absolute; top: -20px; left: -2px; background: #16a34a; color: #fff;
          font-size: 10px; font-weight: 600; line-height: 16px; padding: 1px 6px;
          border-radius: 4px 4px 4px 0; white-space: nowrap;
          box-shadow: 0 2px 6px rgba(15, 23, 42, 0.22);
        }
        .bb-verify-box.multi .bb-verify-tag { background: #2563eb; }
        .bb-verify-box.node-focus .bb-verify-tag { background: #d97706; }
        .bb-verify-tag.inside {
          top: 2px; left: 2px; border-radius: 3px;
        }
        .bb-verify-toast {
          position: fixed; bottom: 22px; left: 50%; transform: translateX(-50%);
          pointer-events: none; z-index: 6;
          background: rgba(15, 23, 42, 0.92); color: #f8fafc;
          border: 1px solid #334155; border-radius: 999px;
          padding: 7px 16px; font-size: 12px; font-weight: 500;
          box-shadow: 0 10px 26px rgba(15, 23, 42, 0.28);
          display: flex; align-items: center; gap: 7px;
        }
        .bb-verify-toast.ok { border-color: #16a34a; }
        .bb-verify-toast.multi { border-color: #2563eb; }
        .bb-verify-toast.miss { border-color: #dc2626; }
        .bb-tooltip {
          position: fixed; pointer-events: none; background: #0f172a; color: #f8fafc;
          font-size: 11px; padding: 3px 7px; border-radius: 4px; max-width: 320px;
          white-space: nowrap; overflow: hidden; text-overflow: ellipsis; z-index: 2;
        }
        .bb-picker-banner {
          position: fixed; top: 14px; left: 50%; transform: translate(-50%, 0);
          pointer-events: none; display: flex; align-items: center; gap: 8px;
          background: rgba(15, 23, 42, 0.92); color: #f8fafc; border: 1px solid #334155;
          border-radius: 999px; padding: 8px 16px; font-size: 12px; font-weight: 500;
          box-shadow: 0 10px 28px rgba(15, 23, 42, 0.28); z-index: 5; max-width: 90vw;
          will-change: transform;
          transition: transform 0.28s cubic-bezier(0.22, 1, 0.36, 1);
        }
        .bb-picker-banner.at-bottom {
          transform: translate(-50%, calc(100vh - 68px));
        }
        .bb-picker-banner .bb-banner-dot {
          width: 8px; height: 8px; border-radius: 50%; background: #38bdf8;
          box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.25); flex-shrink: 0;
        }
        .bb-panel {
          position: fixed; top: 16px; right: 16px; width: 356px; max-height: 86vh;
          overflow: auto; pointer-events: auto; background: #ffffff; color: #0f172a;
          border: 1px solid #cbd5e1; border-radius: 12px;
          box-shadow: 0 18px 46px rgba(15, 23, 42, 0.24); padding: 0; font-size: 12px; z-index: 3;
        }
        .bb-panel.bb-editor-modal {
          width: min(840px, 92vw);
          height: min(640px, 88vh);
          min-width: 560px;
          min-height: 440px;
          max-width: 96vw;
          max-height: 94vh;
          top: 24px;
          right: 24px;
          display: flex;
          flex-direction: column;
          overflow: hidden;
        }
        .bb-panel.bb-editor-modal.maximized {
          left: 2vw !important;
          top: 3vh !important;
          right: auto !important;
          width: 96vw !important;
          height: 94vh !important;
        }
        .bb-panel.bb-editor-modal .bb-body {
          flex: 1;
          min-height: 0;
          display: flex;
          flex-direction: column;
          overflow-y: auto;
        }
        .bb-panel.bb-editor-modal #bb-pane-visual {
          flex: 1;
          min-height: 200px;
          display: flex;
          flex-direction: column;
        }
        .bb-resize-e {
          position: absolute; top: 0; right: 0; width: 6px; height: 100%;
          cursor: ew-resize; z-index: 8;
        }
        .bb-resize-s {
          position: absolute; left: 0; bottom: 0; width: 100%; height: 6px;
          cursor: ns-resize; z-index: 8;
        }
        .bb-resize-handle {
          position: absolute; right: 0; bottom: 0; width: 16px; height: 16px;
          cursor: nwse-resize; z-index: 9;
          background: linear-gradient(135deg, transparent 50%, #94a3b8 50%, #94a3b8 62%, transparent 62%, transparent 74%, #94a3b8 74%, #94a3b8 86%, transparent 86%);
          border-bottom-right-radius: 10px;
          opacity: 0.7;
        }
        .bb-resize-handle:hover { opacity: 1; }
        .bb-head {
          display: flex; align-items: center; justify-content: space-between; gap: 10px;
          padding: 10px 14px; background: #f8fafc; border-bottom: 1px solid #e2e8f0;
          cursor: grab; user-select: none; flex-shrink: 0;
        }
        .bb-head:active { cursor: grabbing; }
        .bb-head-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .bb-body { padding: 12px 14px; }
        .bb-top-grid {
          display: grid; grid-template-columns: 1fr auto; gap: 10px; align-items: end;
          margin-bottom: 10px; flex-shrink: 0;
        }
        .bb-seg-inline {
          display: inline-flex; padding: 2px; background: #e2e8f0; border-radius: 7px; gap: 2px;
        }
        .bb-seg-inline .bb-seg-btn { padding: 4px 10px; font-size: 11.5px; }
        .bb-tabs-row {
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          border-bottom: 1px solid #e2e8f0; margin-bottom: 10px; flex-shrink: 0;
        }
        .bb-tabs {
          display: flex; align-items: center; gap: 4px;
        }
        .bb-tab {
          border: none; background: transparent; color: #64748b; padding: 6px 10px;
          font-size: 12px; font-weight: 500; cursor: pointer; border-bottom: 2px solid transparent;
          margin-bottom: -1px;
        }
        .bb-tab.active { color: #2563eb; border-bottom-color: #2563eb; font-weight: 600; }
        .bb-yd-split {
          display: flex; flex: 1; min-height: 200px; gap: 0;
          border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden;
          background: #ffffff;
        }
        .bb-yd-tree {
          width: 240px; min-width: 150px; max-width: 60%; flex-shrink: 0;
          background: #f8fafc; overflow-y: auto; padding: 6px; display: flex; flex-direction: column;
        }
        .bb-yd-splitter {
          width: 6px; flex-shrink: 0; cursor: col-resize; background: #e2e8f0;
          position: relative; transition: background 0.12s ease;
        }
        .bb-yd-splitter:hover, .bb-yd-splitter.dragging { background: #60a5fa; }
        .bb-yd-splitter::after {
          content: ''; position: absolute; left: 2px; top: 50%; transform: translateY(-50%);
          width: 2px; height: 26px; border-radius: 2px; background: #94a3b8;
        }
        .bb-yd-splitter:hover::after, .bb-yd-splitter.dragging::after { background: #ffffff; }
        .bb-yd-tree-head, .bb-yd-attrs-head {
          display: flex; align-items: center; justify-content: space-between; gap: 6px;
          font-size: 11px; font-weight: 600; color: #475569; padding: 4px 6px 6px;
          border-bottom: 1px solid #e2e8f0; margin-bottom: 5px; flex-shrink: 0;
        }
        .bb-yd-node {
          display: flex; align-items: center; gap: 5px; padding: 5px 6px;
          border-radius: 6px; cursor: pointer; font-size: 11.5px; color: #334155;
          margin-bottom: 2px; border: 1px solid transparent;
        }
        .bb-yd-node:hover { background: #e2e8f0; }
        .bb-yd-node.selected { background: #eff6ff; border-color: #93c5fd; color: #1d4ed8; font-weight: 600; }
        .bb-yd-node.disabled { opacity: 0.55; }
        .bb-yd-node input[type="checkbox"], .bb-yd-attr-table input[type="checkbox"] {
          width: 14px; height: 14px; cursor: pointer; flex-shrink: 0; margin: 0;
        }
        .bb-yd-node-tag {
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0;
        }
        .bb-yd-node-badge {
          font-size: 9.5px; font-weight: 600; padding: 1px 4px; border-radius: 3px;
          background: #dbeafe; color: #1d4ed8; flex-shrink: 0;
        }
        .bb-yd-node-cnt {
          font-size: 9.5px; font-weight: 600; padding: 1px 4px; border-radius: 3px;
          background: #dcfce7; color: #15803d; flex-shrink: 0;
        }
        .bb-yd-attrs {
          flex: 1; min-width: 260px; overflow: auto; padding: 6px 10px;
          display: flex; flex-direction: column;
        }
        .bb-yd-attr-table {
          width: 100%; min-width: 420px; border-collapse: collapse; font-size: 11.5px; table-layout: fixed;
        }
        .bb-yd-attr-table th {
          text-align: left; color: #64748b; font-weight: 600; font-size: 10.5px;
          padding: 5px 5px; border-bottom: 1px solid #e2e8f0; background: #f8fafc;
          position: sticky; top: 0; z-index: 1;
        }
        .bb-yd-attr-table td {
          padding: 4px 5px; border-bottom: 1px solid #f1f5f9; vertical-align: middle;
        }
        .bb-yd-attr-table tr.is-enabled { background: #eff6ff; }
        .bb-yd-attr-name {
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #0f172a; font-weight: 500;
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .bb-sample-item.clickable { cursor: pointer; border-radius: 4px; padding: 3px 4px; }
        .bb-sample-item.clickable:hover { background: #e0f2fe; }
        .bb-yd-mini-sel, .bb-yd-mini-inp {
          border: 1px solid #cbd5e1; border-radius: 5px; padding: 3px 5px;
          font-size: 11px; background: #fff; color: #0f172a; outline: none; width: 100%;
        }
        .bb-yd-mini-inp { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
        .bb-yd-mini-sel:focus, .bb-yd-mini-inp:focus { border-color: #2563eb; }
        .bb-yd-mini-del {
          border: none; background: transparent; color: #94a3b8; cursor: pointer;
          font-size: 14px; line-height: 1; padding: 2px 4px; border-radius: 4px;
        }
        .bb-yd-mini-del:hover { background: #fee2e2; color: #dc2626; }
        .bb-sel-bar {
          margin-top: 8px; padding: 6px 9px; border-radius: 7px;
          background: #f8fafc; border: 1px solid #e2e8f0;
          display: flex; align-items: center; gap: 8px; font-size: 11px;
        }
        .bb-sel-bar code {
          flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #0f172a;
        }
        .bb-sel-badge {
          font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 4px;
          background: #e2e8f0; color: #475569; flex-shrink: 0;
        }
        .bb-sel-badge.xpath { background: #fef3c7; color: #92400e; }
        .bb-sel-badge.css { background: #dbeafe; color: #1d4ed8; }
        .bb-sel-badge.attr { background: #ede9fe; color: #6d28d9; }
        .bb-extract-bar {
          display: grid; grid-template-columns: 1fr 1fr auto; gap: 8px; align-items: end;
          margin-top: 8px; padding: 8px 9px; border-radius: 7px;
          background: #f8fafc; border: 1px solid #e2e8f0;
        }
        .bb-extract-bar .bb-label { margin-bottom: 3px; }
        .bb-extract-bar .bb-select, .bb-extract-bar .bb-input { padding: 4px 7px; font-size: 11.5px; }
        .bb-title { font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 6px; color: #0f172a; }
        .bb-dot { width: 8px; height: 8px; border-radius: 50%; background: #2563eb; }
        .bb-dot.rec { background: #dc2626; }
        .bb-seg {
          display: grid; grid-template-columns: 1fr 1fr; gap: 4px;
          padding: 3px; background: #f1f5f9; border-radius: 8px; margin-bottom: 10px;
        }
        .bb-seg-btn {
          border: none; background: transparent; color: #475569; border-radius: 6px;
          padding: 5px 8px; font-size: 12px; font-weight: 500; cursor: pointer;
          transition: all 0.14s ease;
        }
        .bb-seg-btn.active {
          background: #ffffff; color: #1d4ed8; font-weight: 600;
          box-shadow: 0 1px 3px rgba(15, 23, 42, 0.1);
        }
        .bb-status-bar {
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          padding: 6px 9px; border-radius: 7px; margin-bottom: 10px; font-size: 11.5px;
          border: 1px solid #e2e8f0; background: #f8fafc;
        }
        .bb-status-bar.ok { background: #f0fdf4; border-color: #bbf7d0; color: #15803d; }
        .bb-status-bar.multi { background: #eff6ff; border-color: #bfdbfe; color: #1d4ed8; }
        .bb-status-bar.miss { background: #fef2f2; border-color: #fecaca; color: #b91c1c; }
        .bb-status-text { font-weight: 600; }
        .bb-row { margin-bottom: 9px; }
        .bb-label { display: block; color: #475569; margin-bottom: 4px; font-size: 11px; font-weight: 500; }
        .bb-input, .bb-select {
          width: 100%; border: 1px solid #cbd5e1; border-radius: 7px; padding: 6px 8px;
          font-size: 12px; background: #fff; color: #0f172a; outline: none;
        }
        .bb-input:focus, .bb-select:focus { border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.12); }
        .bb-preview {
          background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 7px; padding: 7px 9px;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
          max-height: 92px; overflow: auto; white-space: pre-wrap; word-break: break-all; color: #334155;
        }
        .bb-sample-item {
          display: flex; gap: 6px; padding: 2px 0; border-bottom: 1px dashed #e2e8f0;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }
        .bb-sample-item:last-child { border-bottom: none; }
        .bb-sample-idx { color: #2563eb; font-weight: 600; flex-shrink: 0; }
        .bb-sample-txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #1e293b; }
        .bb-adv {
          margin-top: 8px; border: 1px solid #e2e8f0; border-radius: 7px; background: #f8fafc;
        }
        .bb-adv summary {
          padding: 6px 9px; font-size: 11px; font-weight: 500; color: #475569;
          cursor: pointer; user-select: none;
        }
        .bb-adv-body { padding: 8px 9px; border-top: 1px solid #e2e8f0; background: #fff; border-radius: 0 0 7px 7px; }
        .bb-btns {
          display: flex; align-items: center; justify-content: flex-end; gap: 6px;
          margin-top: 12px; padding-top: 10px; border-top: 1px solid #f1f5f9;
        }
        .bb-btn {
          border: 1px solid #cbd5e1; background: #fff; color: #334155; border-radius: 7px;
          padding: 6px 10px; font-size: 12px; font-weight: 500; cursor: pointer;
        }
        .bb-btn:hover { background: #f1f5f9; color: #0f172a; }
        .bb-btn.sm { padding: 3px 8px; font-size: 11px; }
        .bb-btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
        .bb-btn.primary:hover { background: #1d4ed8; }
        .bb-btn.danger { background: #dc2626; border-color: #dc2626; color: #fff; }
        .bb-list { border-top: 1px solid #e2e8f0; margin-top: 10px; padding-top: 8px; }
        .bb-item {
          display: flex; align-items: center; justify-content: space-between; gap: 6px;
          padding: 5px 6px; border: 1px solid #e2e8f0; border-radius: 6px; margin-bottom: 5px;
          background: #f8fafc;
        }
        .bb-item-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
        .bb-hint { color: #64748b; font-size: 11px; margin-top: 4px; }
      `;
      uiShadow.appendChild(style);
    } else if (!uiShadow) {
      uiShadow = host.shadowRoot;
    }
    return uiShadow;
  }

  function clearUiHost() {
    const host = document.getElementById(HOST_ID);
    if (host) host.remove();
    uiShadow = null;
  }

  let verifyTimer = null;
  let verifyToastTimer = null;
  let verifyOverlayItems = []; // [{ el, box, tag }]
  let verifySyncBound = false;

  function isElementInViewport(rect) {
    return rect.top >= 12 && rect.bottom <= (window.innerHeight - 12)
      && rect.left >= 0 && rect.right <= window.innerWidth;
  }

  function syncVerifyBoxPositions() {
    if (!verifyOverlayItems.length) return;
    for (const item of verifyOverlayItems) {
      if (!item.el || !item.el.isConnected) {
        item.box.style.display = 'none';
        continue;
      }
      const rect = item.el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) {
        item.box.style.display = 'none';
        continue;
      }
      item.box.style.display = 'block';
      item.box.style.left = `${Math.round(rect.left)}px`;
      item.box.style.top = `${Math.round(rect.top)}px`;
      item.box.style.width = `${Math.max(4, Math.round(rect.width))}px`;
      item.box.style.height = `${Math.max(4, Math.round(rect.height))}px`;
      if (item.tag) {
        item.tag.classList.toggle('inside', rect.top < 24);
      }
    }
  }

  function bindVerifySync() {
    if (verifySyncBound) return;
    verifySyncBound = true;
    window.addEventListener('scroll', syncVerifyBoxPositions, true);
    window.addEventListener('resize', syncVerifyBoxPositions);
  }

  function unbindVerifySync() {
    if (!verifySyncBound) return;
    verifySyncBound = false;
    window.removeEventListener('scroll', syncVerifyBoxPositions, true);
    window.removeEventListener('resize', syncVerifyBoxPositions);
  }

  function clearVerifyBoxes() {
    if (verifyTimer) {
      clearTimeout(verifyTimer);
      verifyTimer = null;
    }
    if (verifyToastTimer) {
      clearTimeout(verifyToastTimer);
      verifyToastTimer = null;
    }
    verifyOverlayItems = [];
    unbindVerifySync();
    if (uiShadow) {
      uiShadow.querySelectorAll('.bb-verify-box, .bb-node-focus-box, .bb-verify-toast').forEach(n => n.remove());
    }
  }

  function showVerifyToast(text, kind = 'ok', durationMs = 2600) {
    const shadow = ensureUiHost();
    shadow.querySelectorAll('.bb-verify-toast').forEach(n => n.remove());
    if (verifyToastTimer) {
      clearTimeout(verifyToastTimer);
      verifyToastTimer = null;
    }
    const toast = document.createElement('div');
    toast.className = `bb-verify-toast ${kind}`;
    const dotColor = kind === 'miss' ? '#f87171' : (kind === 'multi' ? '#60a5fa' : '#4ade80');
    toast.innerHTML = `<span style="width:8px;height:8px;border-radius:50%;background:${dotColor};flex-shrink:0;"></span><span>${escHtml(text)}</span>`;
    shadow.appendChild(toast);
    if (durationMs > 0) {
      verifyToastTimer = setTimeout(() => {
        toast.remove();
        verifyToastTimer = null;
      }, durationMs);
    }
  }

  function highlightNodeFocus(domNode, label = '') {
    if (!domNode || !domNode.isConnected || typeof domNode.getBoundingClientRect !== 'function') return;
    const shadow = ensureUiHost();
    shadow.querySelectorAll('.bb-node-focus-box').forEach(n => n.remove());
    const rect = domNode.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return;
    const box = document.createElement('div');
    box.className = 'bb-node-focus-box';
    box.style.left = `${Math.round(rect.left)}px`;
    box.style.top = `${Math.round(rect.top)}px`;
    box.style.width = `${Math.max(4, Math.round(rect.width))}px`;
    box.style.height = `${Math.max(4, Math.round(rect.height))}px`;
    if (label) {
      const tag = document.createElement('span');
      tag.className = 'bb-verify-tag' + (rect.top < 24 ? ' inside' : '');
      tag.textContent = label;
      box.appendChild(tag);
    }
    shadow.appendChild(box);
  }

  function highlightMatches(selectors, attrRules = null, opts = {}) {
    const { persist = false, scroll = true, pulse = true, showToast = false } = opts;
    clearVerifyBoxes();
    const shadow = ensureUiHost();
    const hit = findByCandidates(selectors, attrRules);
    if (!hit.elements.length) {
      if (showToast) showVerifyToast('校验未命中：当前页面未找到匹配元素', 'miss');
      return { ...hit, visibleCount: 0, hiddenCount: 0 };
    }

    const isVis = (node) => {
      if (!node || !node.isConnected) return false;
      const r = node.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    };
    const firstVis = hit.elements.find(isVis) || hit.elements[0];
    if (scroll && firstVis && typeof firstVis.scrollIntoView === 'function') {
      const r0 = firstVis.getBoundingClientRect();
      if (!isElementInViewport(r0)) {
        try {
          firstVis.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        } catch {
          firstVis.scrollIntoView();
        }
      }
    }

    const visibleEls = hit.elements.filter(isVis);
    const hiddenCount = hit.elements.length - visibleEls.length;
    const isMulti = hit.elements.length > 1;

    visibleEls.slice(0, 30).forEach((el, idx) => {
      const rect = el.getBoundingClientRect();
      const box = document.createElement('div');
      box.className = `bb-verify-box${isMulti ? ' multi' : ''}${pulse ? ' pulse' : ''}`;
      box.style.left = `${Math.round(rect.left)}px`;
      box.style.top = `${Math.round(rect.top)}px`;
      box.style.width = `${Math.max(4, Math.round(rect.width))}px`;
      box.style.height = `${Math.max(4, Math.round(rect.height))}px`;
      const tag = document.createElement('span');
      tag.className = 'bb-verify-tag' + (rect.top < 24 ? ' inside' : '');
      tag.textContent = isMulti ? `#${idx + 1}` : '已命中 #1';
      box.appendChild(tag);
      shadow.appendChild(box);
      verifyOverlayItems.push({ el, box, tag });
    });

    if (verifyOverlayItems.length) {
      bindVerifySync();
    }

    // 若主动校验时编辑面板遮挡了首个命中元素，短暂透视弹窗便于用户确认位置
    if (pulse && visibleEls.length) {
      const panel = shadow.querySelector('.bb-picker-panel');
      if (panel) {
        const pr = panel.getBoundingClientRect();
        const er = visibleEls[0].getBoundingClientRect();
        const overlap = !(er.right < pr.left || er.left > pr.right || er.bottom < pr.top || er.top > pr.bottom);
        if (overlap) {
          panel.style.transition = 'opacity 0.2s ease';
          panel.style.opacity = '0.28';
          setTimeout(() => {
            if (panel.isConnected) panel.style.opacity = '1';
          }, 1100);
        }
      }
    }

    if (showToast) {
      const hiddenTip = hiddenCount > 0 ? `（含 ${hiddenCount} 个隐藏）` : '';
      showVerifyToast(
        isMulti
          ? `校验通过：匹配 ${hit.matchedCount} 个相似元素${hiddenTip}`
          : `校验通过：唯一命中 1 个元素${hiddenTip}`,
        isMulti ? 'multi' : 'ok'
      );
    }

    if (!persist) {
      verifyTimer = setTimeout(clearVerifyBoxes, 3800);
    }
    return { ...hit, visibleCount: visibleEls.length, hiddenCount };
  }

  // ============================================================
  // 可视化元素捕获器（Picker）
  // ============================================================

  let pickerActive = false;
  let pickerSessionId = '';        // 跨标签页全局捕获会话 ID
  let pickerCallback = null;       // 单元素捕获回调（录制插步骤 / 重捕 / 控制台远程捕获）
  let pickerCancelCallback = null; // 取消捕获回调
  let pickerDefaultName = '';
  let pickedFields = [];
  let currentLockedEl = null;
  let currentLockedSelector = '';
  let initialPickedEl = null;
  let secondSimilarEl = null;      // 相似元素两点泛化的第 2 个参考元素
  let secondSimilarSelector = '';
  let pickingSecondSimilar = false;
  let pickerCaptureKind = 'single'; // 'single' | 'similar'
  let editingFieldIndex = -1;
  let pickerRuleName = '';
  let cachedElements = [];         // 从后端元素库同步的可复用元素列表

  function getStableClassList(node) {
    if (!node || typeof node.className !== 'string') return [];
    return node.className.trim().split(/\s+/).filter(c => {
      const info = extractStableClassPrefix(c);
      return info && !info.partial;
    });
  }

  let pickerNavChildStack = [];

  function snapshotElementSelector(node) {
    if (!node?.isConnected) return '';
    const selector = buildStructuralPath(node);
    const hits = queryAllDeep(selector);
    if (hits.length === 1 && hits[0] === node) return selector;
    // 语义锚点或深度截断可能不唯一，退回完整的结构路径。
    const parts = [];
    for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
      parts.unshift(`${cur.tagName.toLowerCase()}:nth-of-type(${getNthOfTypeIndex(cur)})`);
    }
    return parts.join(' > ');
  }

  function resolveLiveElement(node, fallbackSelector) {
    if (node && node.isConnected) return node;
    if (!fallbackSelector) return null;
    try {
      return queryAllDeep(fallbackSelector).find(n => n.isConnected) || null;
    } catch {
      return null;
    }
  }

  function rebindLiveElement() {
    const live = resolveLiveElement(currentLockedEl, currentLockedSelector);
    if (!live) return false;
    currentLockedEl = live;
    if (secondSimilarEl) {
      // 保留失效的手动样本，让兼容性检查给出重新捕获提示。
      secondSimilarEl = resolveLiveElement(secondSimilarEl, secondSimilarSelector) || secondSimilarEl;
    }
    return true;
  }

  function getAncestorChain(el) {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      chain.unshift(cur);
      cur = cur.parentElement;
    }
    return chain;
  }

  function getNthOfTypeIndex(node) {
    if (!node || !node.parentElement) return 1;
    let idx = 1;
    let sib = node.previousElementSibling;
    while (sib) {
      if (sib.tagName === node.tagName) idx += 1;
      sib = sib.previousElementSibling;
    }
    return idx;
  }

  function checkSimilarPairCompatibility(el1, el2) {
    const result = { ok: true, reason: '', hint: '' };
    const reject = (reason, hint = '') => ({ ...result, ok: false, reason, hint });
    if (!el1 || !el2 || el1.nodeType !== 1 || el2.nodeType !== 1) {
      return reject('请选择有效的页面元素');
    }
    if (!el1.isConnected || !el2.isConnected) {
      return reject('页面内容已动态刷新，原元素节点已失效，请重新捕获');
    }
    if (el1 === el2) return reject('不能重复选择同一个元素，请选择另一个同类元素');
    if (el1.contains(el2) || el2.contains(el1)) {
      return reject('所选元素存在父子包含关系，不是同一层级的相似元素');
    }
    const sharedClass = (a, b) => getStableClassList(a).some(c => getStableClassList(b).includes(c));
    if (el1.tagName !== el2.tagName) {
      return reject('所选元素与第 1 个元素不是同一类型（<' + el1.tagName.toLowerCase()
        + '> 与 <' + el2.tagName.toLowerCase() + '>），无法生成相似元素',
        '请选择同类型元素，或点击「↑ 上一层」选中共同外层容器');
    }
    const c1 = getAncestorChain(el1), c2 = getAncestorChain(el2);
    let lcaIdx = -1;
    while (lcaIdx + 1 < Math.min(c1.length, c2.length)
      && c1[lcaIdx + 1] === c2[lcaIdx + 1]) lcaIdx += 1;
    if (lcaIdx < 0) {
      return reject('所选两个元素不在同一文档树中，无法生成相似元素');
    }
    const lca = c1[lcaIdx] || document.documentElement;
    const rejectControlTypes = (a, b) => reject(
      '所选两个元素所在控件类型不同（<' + a.tagName.toLowerCase()
        + '> 与 <' + b.tagName.toLowerCase() + '>），不是同一类型相似元素组',
      '请选择同类型元素，或点击「↑ 上一层」选中共同外层容器');
    const item1 = c1[lcaIdx + 1], item2 = c2[lcaIdx + 1];
    if (item1 && item2 && item1.tagName !== item2.tagName) {
      return rejectControlTypes(item1, item2);
    }
    // 只比较各重复项内最近的交互控件，允许同类型卡片有可选的普通包装层。
    const controlAncestor = chain => chain.slice(lcaIdx + 1, -1).reverse().find(node =>
      /^(BUTTON|A|INPUT|SELECT|TEXTAREA|SUMMARY)$/.test(node.tagName));
    const control1 = controlAncestor(c1), control2 = controlAncestor(c2);
    if (control1 && control2 && control1.tagName !== control2.tagName) {
      return rejectControlTypes(control1, control2);
    }
    const sharedSemantic = getStableDataAttrs(el1).some(a => el2.getAttribute(a.name) === a.value)
      || Boolean(el1.getAttribute('role') && isStableSemanticValue(el1.getAttribute('role'))
        && el1.getAttribute('role') === el2.getAttribute('role'));
    if ((lca === document.body || lca === document.documentElement)
      && !sharedClass(el1, el2) && !sharedSemantic && Math.abs(c1.length - c2.length) > 3) {
      return reject('所选两个元素不在同一列表区域且结构差异过大，不是同一类型',
        '请在同一列表/菜单组内选择同类元素');
    }
    return result;
  }

  // 相似元素两点泛化算法（求 LCA 最近公共祖先 + 去除重复项索引 + 取交集稳定 class）
  function buildSimilarSelectors(el1, el2 = null) {
    if (!el1 || el1.nodeType !== 1) return [];
    const secondEl = el2 || findAutoSimilarPair(el1);
    if (!secondEl || !checkSimilarPairCompatibility(el1, secondEl).ok) return [];
    const tree = buildNodeTreeFromElement(el1, { similarMode: true, secondEl });
    const selector = compileNodeTreeToSelector(tree).selector;
    const hits = queryAllDeep(selector);
    return hits.length >= 2 && hits.includes(el1) && hits.includes(secondEl) ? [selector] : [];
  }

  function makePanelDraggable(panel, handleEl) {
    if (!panel || !handleEl) return;
    handleEl.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      const rect = panel.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const origLeft = rect.left;
      const origTop = rect.top;
      panel.style.right = 'auto';
      panel.style.left = `${origLeft}px`;
      panel.style.top = `${origTop}px`;
      const onMove = (ev) => {
        const nextL = Math.max(8, Math.min(window.innerWidth - 100, origLeft + (ev.clientX - startX)));
        const nextT = Math.max(8, Math.min(window.innerHeight - 60, origTop + (ev.clientY - startY)));
        panel.style.left = `${nextL}px`;
        panel.style.top = `${nextT}px`;
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
      };
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
    });
  }

  function stopPicker({ notifyCancel = false } = {}) {
    if (!pickerActive) return;
    pickerActive = false;
    currentLockedEl = null;
    currentLockedSelector = '';
    initialPickedEl = null;
    secondSimilarEl = null;
    secondSimilarSelector = '';
    pickingSecondSimilar = false;
    pickerCaptureKind = 'single';
    editingFieldIndex = -1;
    clearVerifyBoxes();
    document.removeEventListener('mousemove', onPickerMove, true);
    document.removeEventListener('click', onPickerClick, true);
    document.removeEventListener('keydown', onPickerKeydown, true);
    const cb = pickerCallback;
    const cancelCb = pickerCancelCallback;
    const endedSessionId = pickerSessionId;
    pickerSessionId = '';
    pickerCallback = null;
    pickerCancelCallback = null;
    pickerDefaultName = '';
    if (!cb && !recorderActive && !recorderPanelOpen) {
      clearUiHost();
    } else {
      const shadow = ensureUiHost();
      shadow.querySelectorAll('.bb-highlight, .bb-tooltip, .bb-picker-panel, .bb-picker-banner').forEach(n => n.remove());
    }
    if (notifyCancel) {
      if (typeof cancelCb === 'function') {
        cancelCb();
      } else if (endedSessionId) {
        chrome.runtime.sendMessage({
          type: 'bridge:pickerDone',
          sessionId: endedSessionId,
          ok: false,
          errorCode: 'CANCELLED',
          error: '用户取消了元素捕获',
        }).catch(() => {});
      }
    }
  }

  function showPickerBanner(customMessage = '') {
    const shadow = ensureUiHost();
    shadow.querySelectorAll('.bb-picker-banner').forEach(n => n.remove());
    const banner = document.createElement('div');
    banner.className = 'bb-picker-banner';
    const targetHint = pickerDefaultName ? `「${pickerDefaultName}」` : '';
    const text = customMessage || `元素捕获中${targetHint}：点击目标元素锁定 · 可切换标签页 · 按 ESC 取消`;
    banner.innerHTML = `
      <span class="bb-banner-dot"></span>
      <span>${escHtml(text)}</span>
    `;
    shadow.appendChild(banner);
  }

  function hidePickerBanner() {
    if (uiShadow) {
      uiShadow.querySelectorAll('.bb-picker-banner').forEach(n => n.remove());
    }
  }

  function getEventTargetEl(e) {
    const raw = (typeof e.composedPath === 'function' ? e.composedPath()[0] : null) || e.target;
    return raw && raw.nodeType === 1 ? raw : (raw && raw.parentElement ? raw.parentElement : e.target);
  }

  function onPickerMove(e) {
    if (!pickerActive || (currentLockedEl && !pickingSecondSimilar)) return;
    if (isOwnUiEvent(e)) return;
    // 顶部捕获提示悬浮条智能避让：鼠标靠近顶部时自动滑到底部，靠近底部时滑回顶部，绝不遮挡捕获目标
    const shadow = ensureUiHost();
    const banner = shadow.querySelector('.bb-picker-banner');
    if (banner) {
      const atBottom = banner.classList.contains('at-bottom');
      if (!atBottom && e.clientY < 92) {
        banner.classList.add('at-bottom');
      } else if (atBottom && e.clientY > window.innerHeight - 92) {
        banner.classList.remove('at-bottom');
      }
    }
    const el = getEventTargetEl(e);
    if (!el || typeof el.getBoundingClientRect !== 'function') return;
    const rect = el.getBoundingClientRect();
    let box = shadow.querySelector('.bb-highlight');
    let tip = shadow.querySelector('.bb-tooltip');
    if (!box) {
      box = document.createElement('div');
      box.className = 'bb-highlight';
      shadow.appendChild(box);
    }
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'bb-tooltip';
      shadow.appendChild(tip);
    }
    box.style.left = `${rect.left}px`;
    box.style.top = `${rect.top}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;
    const sample = (el.innerText || el.getAttribute('alt') || '').trim().slice(0, 40);
    tip.textContent = `<${el.tagName.toLowerCase()}> ${sample}`;
    tip.style.left = `${Math.max(4, Math.min(window.innerWidth - 320, rect.left))}px`;
    const tipTop = rect.top < 30 ? Math.min(window.innerHeight - 28, rect.bottom + 6) : Math.max(4, rect.top - 24);
    tip.style.top = `${tipTop}px`;
  }

  function onPickerKeydown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (pickingSecondSimilar && currentLockedEl) {
        pickingSecondSimilar = false;
        hidePickerBanner();
        const cands = pickerCaptureKind === 'similar'
          ? buildSimilarSelectors(currentLockedEl, secondSimilarEl)
          : buildCandidateSelectors(currentLockedEl);
        renderPickerPanel(currentLockedEl, cands.length ? cands : buildCandidateSelectors(currentLockedEl));
      } else {
        stopPicker({ notifyCancel: true });
      }
    }
  }

  function clearPickerHoverBox() {
    if (uiShadow) {
      uiShadow.querySelectorAll('.bb-highlight, .bb-tooltip').forEach(n => n.remove());
    }
  }

  function onPickerClick(e) {
    if (!pickerActive || isOwnUiEvent(e)) return;
    if (pickingSecondSimilar && currentLockedEl) {
      e.preventDefault();
      e.stopPropagation();
      if (!rebindLiveElement()) {
        showVerifyToast('页面内容已动态刷新，原元素已移除，请重新捕获', 'miss', 3600);
        return;
      }
      const picked2 = getEventTargetEl(e);
      const compat = checkSimilarPairCompatibility(currentLockedEl, picked2);
      pickingSecondSimilar = false;
      pickerCaptureKind = 'similar';
      hidePickerBanner();
      clearPickerHoverBox();
      if (!compat.ok) {
        const cands = buildSimilarSelectors(currentLockedEl, secondSimilarEl);
        renderPickerPanel(currentLockedEl, cands.length ? cands : buildCandidateSelectors(currentLockedEl));
        const status = uiShadow?.querySelector('#bb-status-bar');
        if (status) {
          status.className = 'bb-status-bar miss';
          const info = status.querySelector('#bb-match-info') || status;
          info.textContent = compat.reason + (compat.hint ? '；' + compat.hint : '');
        }
        showVerifyToast(compat.reason, 'miss', 3600);
        return;
      }
      secondSimilarEl = picked2;
      secondSimilarSelector = snapshotElementSelector(picked2);
      const simCands = buildSimilarSelectors(currentLockedEl, secondSimilarEl);
      const fallbackCands = buildCandidateSelectors(currentLockedEl);
      renderPickerPanel(currentLockedEl, simCands.length ? simCands : fallbackCands);
      if (!simCands.length) {
        showVerifyToast('所选两个元素结构不兼容，生成的节点树未能覆盖双样本或匹配数不足 2，请选择同一列表内的同类元素', 'miss', 3600);
      }
      return;
    }
    // 已锁定元素处于编辑/管理态时，点击页面其他区域绝不重选，避免冲掉正在编辑的表单
    if (currentLockedEl) return;
    e.preventDefault();
    e.stopPropagation();
    currentLockedEl = getEventTargetEl(e);
    currentLockedSelector = snapshotElementSelector(currentLockedEl);
    initialPickedEl = currentLockedEl;
    pickerNavChildStack = [];
    secondSimilarEl = null;
    secondSimilarSelector = '';
    pickerCaptureKind = 'single';
    hidePickerBanner();
    clearPickerHoverBox();
    if (pickerSessionId) {
      chrome.runtime.sendMessage({ type: 'bridge:pickerLocked', sessionId: pickerSessionId, locked: true }).catch(() => {});
    }
    const candidates = buildCandidateSelectors(currentLockedEl);
    renderPickerPanel(currentLockedEl, candidates);
  }

  function findAutoSimilarPair(el1) {
    if (!el1 || el1.nodeType !== 1) return null;
    const commonScore = (a, b) => {
      let score = getStableClassList(a).filter(c => getStableClassList(b).includes(c)).length * 6;
      for (const name of ['role', 'data-testid', 'type']) {
        const value = a.getAttribute(name);
        if (value && isStableSemanticValue(value) && value === b.getAttribute(name)) score += 8;
      }
      for (const attr of getStableDataAttrs(a)) {
        if (b.getAttribute(attr.name) === attr.value) score += 6;
      }
      return score;
    };
    let best = null, bestScore = -Infinity;
    for (let cur = el1, depth = 0; cur && cur.parentElement && cur !== document.body;
      cur = cur.parentElement, depth += 1) {
      const parent = cur.parentElement;
      const explicit = /^(UL|OL)$/.test(parent.tagName) && cur.tagName === 'LI'
        || /^(TBODY|THEAD|TFOOT)$/.test(parent.tagName) && cur.tagName === 'TR'
        || parent.getAttribute('role') === 'list' && cur.getAttribute('role') === 'listitem'
        || parent.getAttribute('role') === 'rowgroup' && cur.getAttribute('role') === 'row';
      const path = getAncestorChain(el1).slice(getAncestorChain(cur).length);
      for (const sib of Array.from(parent.children)) {
        if (sib === cur || isOwnUiNode(sib)) continue;
        if (sib.tagName !== cur.tagName) continue;
        const containerScore = commonScore(cur, sib);
        const candidates = [];
        const visit = n => {
          if (isOwnUiNode(n)) return;
          if (n.tagName === el1.tagName
            && checkSimilarPairCompatibility(el1, n).ok) candidates.push(n);
          for (const child of Array.from(n.children || [])) visit(child);
        };
        visit(sib);
        for (const probe of candidates) {
          const probePath = getAncestorChain(probe).slice(getAncestorChain(sib).length);
          const sharedDepth = Math.min(path.length, probePath.length);
          let pathSum = 0;
          for (let k = 1; k <= sharedDepth; k += 1) {
            const a = path[path.length - k], b = probePath[probePath.length - k];
            if (a.tagName === b.tagName) pathSum += 3;
            if (getNthOfTypeIndex(a) === getNthOfTypeIndex(b)) pathSum += 4;
            pathSum += Math.min(12, commonScore(a, b));
          }
          const avgPathScore = sharedDepth > 0 ? (pathSum / sharedDepth) : 0;
          const score = (explicit ? 140 : containerScore > 0 ? 60 : 0)
            + Math.min(24, containerScore)
            + Math.min(24, commonScore(el1, probe) * 2)
            + avgPathScore
            - depth * 12
            - Math.abs(path.length - probePath.length) * 6;
          if (score > bestScore) { best = probe; bestScore = score; }
        }
      }
    }
    return best;
  }

  // Align item paths by their common subsequence; optional wrappers stay disabled.
  function buildSimilarNodeTree(el1, secondEl) {
    if (!checkSimilarPairCompatibility(el1, secondEl).ok) return [];
    const c1 = getAncestorChain(el1), c2 = getAncestorChain(secondEl);
    let lcaIdx = -1;
    while (lcaIdx + 1 < Math.min(c1.length, c2.length)
      && c1[lcaIdx + 1] === c2[lcaIdx + 1]) lcaIdx += 1;
    if (lcaIdx < 0 || lcaIdx + 1 >= Math.min(c1.length, c2.length)) return [];
    const pairs = new Map();
    for (let i = 0; i <= lcaIdx + 1; i += 1) pairs.set(i, c2[i]);
    const start = lcaIdx + 2;
    const compatible = (a, b) => a.tagName === b.tagName;
    const dp = Array.from({ length: c1.length + 1 }, () => Array(c2.length + 1).fill(0));
    // Reserve targets so a wrapper of the same tag cannot consume the second target.
    for (let i = c1.length - 2; i >= start; i -= 1) {
      for (let j = c2.length - 2; j >= start; j -= 1) {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1],
          compatible(c1[i], c2[j]) ? 1 + dp[i + 1][j + 1] : 0);
      }
    }
    for (let i = start, j = start; i < c1.length - 1 && j < c2.length - 1;) {
      if (compatible(c1[i], c2[j]) && dp[i][j] === 1 + dp[i + 1][j + 1]) {
        pairs.set(i++, c2[j++]);
      } else if (dp[i + 1][j] >= dp[i][j + 1]) i += 1;
      else j += 1;
    }
    pairs.set(c1.length - 1, secondEl);
    const tree = c1.map((node, i) => buildNodeTreeEntry(node, {
      isTarget: i === c1.length - 1, pair: pairs.get(i), similarMode: true, secondEl,
    }));
    const semantic = a => a.name === 'class' || a.name === 'role'
      || a.name.startsWith('data-');
    tree.forEach((node, i) => {
      node.enabled = i === tree.length - 1;
      node.attrs.forEach(a => {
        if (i <= lcaIdx) a.auto = a.auto && (semantic(a) || ['id', 'aria-label'].includes(a.name));
        else if (i === lcaIdx + 1) a.auto = a.auto && (semantic(a)
          || node.isTarget && a.name === 'text' && /^(button|a)$/.test(node.tag));
        else a.auto = a.auto && (semantic(a) || ['type', 'index'].includes(a.name)
          || a.name === 'text' && /^(button|a)$/.test(node.tag));
      });
    });
    const hits = () => {
      const compiled = compileNodeTreeToSelector(tree);
      return findByCandidates([compiled.selector], compiled.attrRules).elements;
    };
    const positive = found => found.length >= 2 && found.includes(el1) && found.includes(secondEl);
    const covers = positive;
    let current = hits();
    const attempt = (node, attr, anchor = false) => {
      if (attr && !attr.auto) return;
      const enabled = node.enabled;
      node.enabled = true;
      if (attr) attr.enabled = true;
      const next = hits();
      // Permit monotone intermediate refinements while exclusions still need more constraints.
      if (positive(next) && (next.length < current.length || anchor || covers(next) && !covers(current))) current = next;
      else { node.enabled = enabled; if (attr) attr.enabled = false; }
    };
    // 容器层（0..lcaIdx）：锚定语义容器，属性仅保留真正缩窄范围的约束（贪心裁剪）
    for (let i = 0; i <= lcaIdx; i += 1) {
      const node = tree[i];
      if (/^(nav|aside|main|table|tbody|ul|ol)$/.test(node.tag) || i === lcaIdx) attempt(node, null, true);
      for (const attr of node.attrs.filter(a => a.auto)) {
        const seedLca = i === lcaIdx && !node.attrs.some(a => a.enabled);
        attempt(node, attr, seedLca);
      }
    }
    // 重复项层与项内子路径：贪心裁剪属性，避免把 group / text-start / 中间包装 span 全部冗余勾选
    for (let i = lcaIdx + 1; i < tree.length; i += 1) {
      if (!pairs.has(i)) continue;
      const node = tree[i];
      if (i === lcaIdx + 1) attempt(node, null, true);
      for (const attr of node.attrs.filter(a => a.auto && a.name !== 'index')) {
        if (node.isTarget && covers(current) && node.attrs.some(a => a.enabled)) break;
        const seedFirst = (i === lcaIdx + 1 || node.isTarget) && !node.attrs.some(a => a.enabled);
        attempt(node, attr, seedFirst);
      }
    }
    // 若容器层语义属性仍无法阻止相似结果泄漏到 lca 容器外部（如单页存在多张同结构 .el-table），允许在容器祖先层（0..lcaIdx，绝不动重复项层）启用 index 锁死当前容器
    const lcaNode = c1[lcaIdx];
    const hasContainerLeak = found => lcaNode && found.some(n => !lcaNode.contains(n));
    if (hasContainerLeak(current)) {
      for (let i = lcaIdx; i >= 0; i -= 1) {
        if (!hasContainerLeak(current)) break;
        const node = tree[i];
        const idxAttr = node.attrs.find(a => a.name === 'index');
        if (!idxAttr || idxAttr.enabled) continue;
        const before = current.length;
        const wasEnabled = node.enabled;
        node.enabled = true;
        idxAttr.enabled = true;
        let next = hits();
        if (positive(next) && next.length < before) {
          current = next;
          continue;
        }
        // 单独 :nth-of-type(1) 被外层同类吞掉时，联合该容器节点的稳定类名一起锁定（如 div[class~="example"]:nth-of-type(1)）
        node.enabled = wasEnabled;
        idxAttr.enabled = false;
        const sem = node.attrs.find(a => a.auto !== false && !a.enabled && a.name !== 'index' && a.name !== 'text');
        if (sem) {
          node.enabled = true;
          sem.enabled = true;
          idxAttr.enabled = true;
          next = hits();
          if (positive(next) && next.length < before) current = next;
          else { node.enabled = wasEnabled; sem.enabled = false; idxAttr.enabled = false; }
        }
      }
    }
    // A shared position identifies an item-internal slot, never the repeated item.
    for (let i = tree.length - 1; i >= lcaIdx + 2; i -= 1) {
      if (!pairs.has(i)) continue;
      const index = tree[i].attrs.find(a => a.name === 'index' && a.auto);
      const ambiguousSlot = [c1[lcaIdx + 1], c2[lcaIdx + 1]].some(item =>
        current.filter(n => getAncestorChain(n).includes(item)).length > 1);
      if (index && (ambiguousSlot || !covers(current))) attempt(tree[i], index);
    }
    tree.converged = covers(current);
    return tree;
  }

  function buildNodeTreeEntry(node, { isTarget = false, pair = null, similarMode = false, secondEl = null } = {}) {
    const tag = similarMode && pair && pair.tagName !== node.tagName ? '*' : node.tagName.toLowerCase();
    const attrs = [];
    const add = (name, value, op = 'eq', auto = true) => {
      if (value == null || value === '') return;
      value = String(value);
      if (attrs.some(a => a.name === name && a.value === value && a.op === op)) return;
      if (auto && similarMode && secondEl) {
        if (!pair) auto = false;
        else {
          const actual = name === 'text' ? (pair.innerText || pair.textContent || '').replace(/\s+/g, ' ').trim()
            : name === 'index' ? String(getNthOfTypeIndex(pair)) : pair.getAttribute(name) || '';
          if (!matchAttrOp(actual, value, op)) auto = false;
        }
      }
      attrs.push({ name, value, op, enabled: false, auto });
    };
    const id = node.getAttribute('id');
    if (id) add('id', id, 'eq', !isLikelyRandomId(id));
    for (const name of ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label', 'placeholder', 'title', 'role', 'type', 'href']) {
      const value = node.getAttribute(name);
      if (!value) continue;
      const autoOk = isStableSemanticValue(value) && !(name === 'href' && (value.length > 120 || /^(?:#|javascript:)/i.test(value)));
      add(name, value.slice(0, 160), 'eq', autoOk);
    }
    for (const attr of getStableDataAttrs(node)) add(attr.name, attr.value, 'eq', true);
    const stableClasses = getStableClassList(node);
    for (const cls of stableClasses) add('class', cls, 'token', true);
    const rawClass = typeof node.className === 'string' ? node.className.trim() : '';
    for (const cls of rawClass ? rawClass.split(/\s+/) : []) {
      const info = extractStableClassPrefix(cls);
      if (info && info.partial) add('class', info.prefix, 'contains', true);
    }
    // 保留原始 class（即使全是原子类或哈希类，也让用户在属性表里可见并可手动编辑/勾选）
    if (rawClass && !attrs.some(a => a.name === 'class')) {
      add('class', rawClass.slice(0, 160), 'contains', false);
    }
    // 补充节点上所有其他真实 HTML 属性（如 src、alt、target、tabindex、aria-*、其余 data-*），默认不参与自动收敛但用户随时可见可勾选
    if (node.attributes) {
      for (const a of Array.from(node.attributes)) {
        const an = a.name;
        if (!an || an === 'style' || an === 'class' || an === 'id') continue;
        const av = String(a.value ?? '').trim();
        if (!av || av.length > 200) continue;
        if (!attrs.some(x => x.name === an)) add(an, av, 'eq', false);
      }
    }
    const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
    if (text && text.length <= 80) {
      const autoText = isTarget && text.length <= 24 && !isDynamicText(text) && (node.children || []).length <= 1;
      add('text', text, 'eq', autoText);
    }
    const siblings = node.parentElement ? Array.from(node.parentElement.children).filter(n => n.tagName === node.tagName && !isOwnUiNode(n)) : [node];
    add('index', String(getNthOfTypeIndex(node)), 'eq', siblings.length > 1);
    return {
      tag, attrs, enabled: isTarget, isTarget, _el: node,
      isLeaf: (node.children || []).length === 0 && (!similarMode || !pair || (pair.children || []).length === 0),
      label: id && !isLikelyRandomId(id) ? `${tag}#${id}` : (stableClasses[0] ? `${tag}.${stableClasses[0]}` : tag),
    };
  }

  // 可视化节点树编辑器：构建 DOM 层级节点树与属性规则（与单元素/相似元素两点 LCA 完全对齐）
  function buildNodeTreeFromElement(el, opts = {}) {
    if (!el || el.nodeType !== 1) return [];
    const similarMode = typeof opts === 'boolean' ? opts : Boolean(opts.similarMode);
    const secondEl = opts.secondEl || (similarMode ? findAutoSimilarPair(el) : null);
    if (similarMode && secondEl) return buildSimilarNodeTree(el, secondEl);
    const chain = [];
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur === document.documentElement || (cur === document.body && cur !== el)) break;
      chain.unshift(cur);
    }
    let rawChain = opts._extend ? chain : chain.slice(-10);
    if (!opts._extend) {
      for (let i = rawChain.length - 1; i >= 0; i -= 1) {
        const id = rawChain[i].getAttribute('id');
        if (id && !isLikelyRandomId(id)) { rawChain = rawChain.slice(i); break; }
      }
    }
    const pairs = [];
    for (let cur = secondEl; cur && cur.nodeType === 1; cur = cur.parentElement) pairs.unshift(cur);
    const tree = rawChain.map((node, idx) => buildNodeTreeEntry(node, {
      isTarget: idx === rawChain.length - 1,
      pair: pairs[pairs.length - rawChain.length + idx] || null,
      similarMode,
      secondEl,
    }));
    if (!tree.length) return tree;
    const hits = () => {
      const compiled = compileNodeTreeToSelector(tree);
      return findByCandidates([compiled.selector], compiled.attrRules).elements;
    };
    const covers = found => found.includes(el) && (!similarMode || (found.length >= 2 && (!secondEl || found.includes(secondEl))));
    let current = hits();
    const done = () => covers(current) && (similarMode || current.length === 1);
    const attempt = (node, attr) => {
      if (attr && (attr.enabled || attr.auto === false)) return;
      const wasEnabled = node.enabled;
      node.enabled = true;
      if (attr) attr.enabled = true;
      const next = hits();
      // Seed a locator even when the bare tag happens to be unique today.
      const seed = node === tree[tree.length - 1] && attr && attr.name !== 'index'
        && !node.attrs.some(a => a !== attr && a.enabled) && current.length === (similarMode ? 2 : 1);
      if (covers(next) && (next.length < current.length || seed)) current = next;
      else { node.enabled = wasEnabled; if (attr) attr.enabled = false; }
    };
    const target = tree[tree.length - 1];
    const textUI = /^(button|a|span|label|li|h[1-6]|th|td|p|option)$/.test(target.tag)
      || (target.tag === 'div' && target.isLeaf);
    const order = ['id', 'data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label', 'placeholder',
      ...(textUI ? ['text'] : []), 'title', 'href', 'text', 'type', 'role', 'data-*', 'class'];
    for (const name of order) {
      for (const attr of target.attrs.filter(a => a.auto !== false && (name === 'data-*' ? a.name.startsWith('data-') : a.name === name))) {
        if (!similarMode && done() && target.attrs.some(a => a.enabled)) break;
        attempt(target, attr);
      }
    }
    for (const node of [...tree.slice(0, -1)].reverse()) {
      if (!similarMode && done()) break;
      if (/^(nav|aside|header|main|footer|dialog|form)$/.test(node.tag)) attempt(node, null);
      for (const attr of node.attrs.filter(a => a.auto !== false && a.name !== 'index' && a.name !== 'text')) {
        if (!similarMode && done()) break;
        attempt(node, attr);
      }
    }
    if (!done() && !opts._extend && rawChain.length < chain.length) {
      return buildNodeTreeFromElement(el, { similarMode, secondEl, _extend: true });
    }
    for (const node of [...tree].reverse()) {
      if (done()) break;
      const index = node.attrs.find(a => a.name === 'index' && a.auto !== false);
      if (index) {
        const before = current.length;
        attempt(node, index);
        // 若单独启用 div:nth-of-type(1) 被外层同类 div:nth-of-type(1) 吞掉而未缩窄命中数，联合该节点的稳定语义属性/类名一起收敛（如 div[class~="quote"]:nth-of-type(1)）
        if (!done() && current.length === before && !index.enabled) {
          const sem = node.attrs.find(a => a.auto !== false && !a.enabled && a.name !== 'index' && a.name !== 'text');
          if (sem) {
            const wasEnabled = node.enabled;
            node.enabled = true;
            sem.enabled = true;
            index.enabled = true;
            const next = hits();
            if (covers(next) && next.length < current.length) current = next;
            else { node.enabled = wasEnabled; sem.enabled = false; index.enabled = false; }
          }
        }
      }
    }
    // 终极兜底：若后代组合下仍有外层重复容器导致未唯一，从顶部依次启用路径节点的 index 直到唯一命中
    if (!done()) {
      for (const node of tree) {
        if (done()) break;
        const wasEnabled = node.enabled;
        const idxAttr = node.attrs.find(a => a.name === 'index');
        const wasIdx = idxAttr ? idxAttr.enabled : false;
        node.enabled = true;
        if (idxAttr) idxAttr.enabled = true;
        const next = hits();
        if (covers(next) && next.length <= current.length) current = next;
        else { node.enabled = wasEnabled; if (idxAttr) idxAttr.enabled = wasIdx; }
      }
    }
    return tree;
  }

  function buildAttrRulesFromNodeTree(nodes) {
    const active = (nodes || []).filter(n => n && n.enabled);
    if (!active.length) return null;
    const target = active[active.length - 1];
    const attrs = (target.attrs || [])
      .filter(a => a && a.name && a.name !== 'index')
      .map(a => ({ name: a.name, op: a.op || 'eq', value: String(a.value || ''), enabled: Boolean(a.enabled) }));
    return { tag: target.tag || '*', attrs };
  }

  function compileNodeTreeToSelector(nodes) {
    const active = (nodes || []).filter(n => n && n.enabled);
    if (!active.length) return { selector: '', attrRules: null, mode: 'css' };

    // 若启用了正则（XPath 1.0 不支持正则），交由 attrRules 引擎执行
    const hasRegex = active.some(n => (n.attrs || []).some(a => a.enabled && a.op === 'regex' && a.value));
    if (hasRegex) {
      const target = active[active.length - 1];
      const attrRules = buildAttrRulesFromNodeTree(nodes);
      return {
        selector: '',
        attrRules,
        mode: 'attr',
        display: `${target.tag || '*'}[${(attrRules?.attrs || []).filter(a => a.enabled).map(a => `${a.name} ${a.op} "${a.value}"`).join(', ')}]`,
      };
    }

    const needsXPath = active.some(n => (n.attrs || []).some(a =>
      a.enabled && a.value && (
        a.name === 'text'
        || a.op === 'wildcard'
        || a.op === 'neq'
        || a.op === 'not_contains'
        || (a.name === 'index' && a.op && a.op !== 'eq')
      )
    ));
    if (!needsXPath) {
      const segs = active.map(n => {
        let s = n.tag || '*';
        let nthSuffix = '';
        for (const a of (n.attrs || [])) {
          if (!a.enabled || !a.value) continue;
          if (a.name === 'id' && a.op === 'eq') {
            s += `#${CSS.escape(a.value)}`;
          } else if (a.name === 'class' && a.op === 'token') {
            s += `[class~=${JSON.stringify(a.value)}]`;
          } else if (a.name === 'class' && a.op === 'contains') {
            s += `[class*=${JSON.stringify(a.value)}]`;
          } else if (a.name === 'index') {
            const parsedIdx = parseInt(String(a.value).trim(), 10);
            if (Number.isFinite(parsedIdx) && parsedIdx >= 1) {
              nthSuffix = `:nth-of-type(${parsedIdx})`;
            }
          } else if (a.op === 'contains') {
            s += `[${a.name}*=${JSON.stringify(a.value)}]`;
          } else if (a.op === 'starts_with' || a.op === 'ends_with') {
            s += `[${a.name}${a.op === 'starts_with' ? '^' : '$'}=${JSON.stringify(a.value)}]`;
          } else {
            s += `[${a.name}=${JSON.stringify(a.value)}]`;
          }
        }
        return s + nthSuffix;
      });
      const sel = segs.join(' ');
      return { selector: sel, attrRules: null, mode: 'css', display: sel };
    }

    // 编译为 XPath 1.0（支持 text、contains、wildcard 分段匹配、index 数值比较）
    const xpSegs = active.map(n => {
      const preds = [];
      let idxPred = '';
      for (const a of (n.attrs || [])) {
        if (!a.enabled || !a.value) continue;
        if (a.name === 'index') {
          const parsedIdx = parseInt(String(a.value).trim(), 10);
          if (!Number.isFinite(parsedIdx) || parsedIdx < 1) continue;
          const idxOpMap = { eq: '=', neq: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' };
          const xpOp = idxOpMap[a.op] || '=';
          idxPred = `[count(preceding-sibling::${n.tag || '*'})${xpOp}${parsedIdx - 1}]`;
          continue;
        }
        const lhs = a.name === 'text' ? 'normalize-space(.)' : `@${a.name}`;
        if (a.op === 'token') {
          preds.push(`contains(concat(' ', normalize-space(${lhs}), ' '), ${escapeXPathLiteral(' ' + a.value + ' ')})`);
        } else if (a.op === 'contains') {
          preds.push(`contains(${lhs}, ${escapeXPathLiteral(a.value)})`);
        } else if (a.op === 'not_contains') {
          preds.push(`not(contains(${lhs}, ${escapeXPathLiteral(a.value)}))`);
        } else if (a.op === 'neq') {
          preds.push(`${lhs}!=${escapeXPathLiteral(a.value)}`);
        } else if (a.op === 'starts_with') {
          preds.push(`starts-with(${lhs}, ${escapeXPathLiteral(a.value)})`);
        } else if (a.op === 'ends_with') {
          preds.push(`substring(${lhs}, string-length(${lhs}) - string-length(${escapeXPathLiteral(a.value)}) + 1)=${escapeXPathLiteral(a.value)}`);
        } else if (a.op === 'wildcard') {
          const parts = String(a.value).split('*').filter(Boolean);
          if (!parts.length) continue;
          if (!String(a.value).startsWith('*')) {
            preds.push(`starts-with(${lhs}, ${escapeXPathLiteral(parts[0])})`);
            for (let pi = 1; pi < parts.length; pi += 1) {
              preds.push(`contains(${lhs}, ${escapeXPathLiteral(parts[pi])})`);
            }
          } else {
            for (const p of parts) {
              preds.push(`contains(${lhs}, ${escapeXPathLiteral(p)})`);
            }
          }
        } else {
          if (a.name === 'text' && a.op === 'eq' && (n.isLeaf ?? (n._el?.children?.length === 0))) preds.push('not(*)');
          preds.push(`${lhs}=${escapeXPathLiteral(a.value)}`);
        }
      }
      return `${n.tag || '*'}${preds.length ? `[${preds.join(' and ')}]` : ''}${idxPred}`;
    });
    const xp = '//' + xpSegs.join('//');
    return { selector: xp, attrRules: null, mode: 'xpath', display: xp };
  }

  function validatePickerHit(elements, target, second, similar) {
    if (!elements.length) return { ok: false, message: '校验失败：页面未匹配到元素' };
    if (target && !elements.includes(target)) return { ok: false, message: '校验失败：命中了其他元素，未命中目标节点' };
    if (similar && second && !elements.includes(second)) return { ok: false, message: '校验失败：未覆盖第 2 个相似样本' };
    if (!similar && elements.length > 1) return { ok: false, message: '匹配多个元素，请收敛定位或切到相似元素模式' };
    if (similar && elements.length < 2) return { ok: false, message: '校验失败：相似元素至少需要匹配 2 个元素' };
    return {
      ok: true,
      message: similar
        ? `校验通过：匹配 ${elements.length} 个相似元素`
        : (target ? '校验通过：唯一命中目标节点' : '校验通过：唯一命中 1 个元素'),
    };
  }

  function renderPickerPanel(el, candidates, presetField = null, draftName = null) {
    if (el && el === currentLockedEl && el.isConnected) {
      currentLockedSelector = snapshotElementSelector(el);
    }
    const shadow = ensureUiHost();
    clearPickerHoverBox();
    let panel = shadow.querySelector('.bb-picker-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.className = 'bb-panel bb-picker-panel bb-editor-modal';
      shadow.appendChild(panel);
    } else {
      panel.classList.add('bb-editor-modal');
    }

    const detectDefaultMode = (node) => {
      if (!node) return 'text';
      const tag = node.tagName.toUpperCase();
      if (tag === 'TABLE' || node.matches?.('.ant-table, .el-table, .arco-table, [role="table"], [role="grid"]')) return 'table';
      if (tag === 'CANVAS' || tag === 'SVG' || node.hasAttribute?.('_echarts_instance_') || node.querySelector?.('canvas, [_echarts_instance_]')) return 'chart';
      if (tag === 'IMG') return 'attr';
      return 'text';
    };
    const defaultName = draftName ?? (presetField ? presetField.name : (pickerDefaultName || `element_${pickedFields.length + 1}`));
    const defaultMode = presetField ? (presetField.mode || 'text') : detectDefaultMode(el);
    const defaultAttr = presetField
      ? (presetField.attr || '')
      : (el && el.tagName === 'IMG' ? 'src' : (el && el.tagName === 'A' ? 'href' : ''));
    const defaultMultiple = Boolean(presetField && presetField.multiple) || pickerCaptureKind === 'similar';
    let selList = presetField
      ? (Array.isArray(presetField.selectors) && presetField.selectors.length
          ? [...presetField.selectors]
          : (presetField.selector ? [presetField.selector] : []))
      : [...(candidates || [])];
    const isEditing = editingFieldIndex >= 0;
    const isSimilar = pickerCaptureKind === 'similar';
    const escAttr = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

    const nodeTree = el ? buildNodeTreeFromElement(el, { similarMode: isSimilar, secondEl: secondSimilarEl }) : [];
    let similarSampleEl = isSimilar ? (secondSimilarEl || findAutoSimilarPair(el)) : null;
    let compiledState = nodeTree.length ? compileNodeTreeToSelector(nodeTree) : { selector: '', attrRules: null, mode: 'css', display: '' };

    if (!presetField && !isSimilar) {
      selList.sort((a, b) => selectorStabilityScore(a, el) - selectorStabilityScore(b, el));
    }
    const primarySel = el ? compiledState.selector : (selList[0] || '');
    if (el) selList = [primarySel, ...selList.filter(s => s !== primarySel)];
    let customExpression = !el;
    let manualAttrEdited = false;
    let activeNodeIdx = nodeTree.length ? nodeTree.length - 1 : -1;
    let activeEditTab = el && nodeTree.length ? 'visual' : 'code';
    let activeAttrRulesOverride = compiledState.mode === 'attr' ? compiledState.attrRules : null;

    const buildPresetOptions = (list) => list.map((s, i) => `<option value="${i}">${escAttr(el && i === 0 ? '当前节点树生成' : describeSelectorOption(s))}</option>`).join('');

    panel.innerHTML = `
      <div class="bb-head" id="bb-panel-drag">
        <div class="bb-title">
          <span class="bb-dot"></span>
          <span>${isEditing ? `编辑元素 #${editingFieldIndex + 1}` : '元素编辑器'}</span>
          ${el && !isEditing ? `
            <div class="bb-seg-inline" role="tablist">
              <button type="button" class="bb-seg-btn ${!isSimilar ? 'active' : ''}" id="bb-kind-single">单元素</button>
              <button type="button" class="bb-seg-btn ${isSimilar ? 'active' : ''}" id="bb-kind-similar">相似元素</button>
            </div>
          ` : ''}
        </div>
        <div class="bb-head-right">
          ${el && !isSimilar ? `
            <button type="button" class="bb-btn sm" id="bb-nav-parent" title="切换到父级元素" ${(!el.parentElement || el.parentElement === document.documentElement) ? 'disabled' : ''}>↑ 上一层</button>
            <button type="button" class="bb-btn sm" id="bb-nav-child" title="切换到子级元素" ${(!pickerNavChildStack.length && !Array.from(el.children || []).some(c => !isOwnUiNode(c))) ? 'disabled' : ''}>↓ 下一层</button>
            ${initialPickedEl && el !== initialPickedEl ? '<button type="button" class="bb-btn sm" id="bb-nav-initial">回到最初</button>' : ''}
          ` : ''}
          ${el && isSimilar ? '<button type="button" class="bb-btn sm" id="bb-pick-second">+ 点选第 2 个同类</button>' : ''}
          <button class="bb-btn sm" id="bb-toggle-maximize" type="button" title="放大 / 还原窗口">⛶ 放大</button>
          <button class="bb-btn sm" id="bb-close" type="button">关闭</button>
        </div>
      </div>
      <div class="bb-resize-e" id="bb-resize-e" title="向右拖拽调整宽度"></div>
      <div class="bb-resize-s" id="bb-resize-s" title="向下拖拽调整高度"></div>
      <div class="bb-resize-handle" id="bb-resize-se" title="拖拽缩放窗口大小"></div>
      <div class="bb-body">
        <div id="bb-child-choices" style="display:none;max-height:160px;overflow:auto;"></div>
        <div class="bb-top-grid">
          <div>
            <label class="bb-label">元素名称</label>
            <input class="bb-input" id="bb-name" value="${escAttr(defaultName)}" placeholder="给元素起个好记的名字" />
          </div>
          <div class="bb-status-bar ok" id="bb-status-bar" style="margin-bottom:0;">
            <span class="bb-status-text" id="bb-match-info">检测命中中…</span>
          </div>
        </div>

        <div class="bb-tabs-row">
          <div class="bb-tabs">
            ${nodeTree.length ? `<button type="button" class="bb-tab ${activeEditTab === 'visual' ? 'active' : ''}" data-bb-tab="visual">可视化节点与属性</button>` : ''}
            <button type="button" class="bb-tab ${activeEditTab === 'code' ? 'active' : ''}" data-bb-tab="code">CSS / XPath 表达式</button>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            ${el && nodeTree.length ? '<button type="button" class="bb-btn sm" id="bb-auto-fix" title="按当前锁定元素自动重新收敛到唯一节点树">智能收敛</button>' : ''}
            ${nodeTree.length ? '<button type="button" class="bb-btn sm" id="bb-sync-from-tree" title="按左侧节点树重新生成定位">按节点重新生成</button>' : ''}
          </div>
        </div>

        <div id="bb-pane-visual" style="display:${activeEditTab === 'visual' ? 'flex' : 'none'}">
          <div class="bb-yd-split" id="bb-yd-split">
            <div class="bb-yd-tree" id="bb-yd-tree">
              <div class="bb-yd-tree-head">
                <span id="bb-yd-tree-title">元素层级 (${nodeTree.length})</span>
                <button type="button" class="bb-btn sm" id="bb-expand-ancestors" style="padding:1px 6px;font-size:10px;display:none;" title="向上展开更多父级节点">↑ 展开父级</button>
              </div>
              <div id="bb-yd-tree-list"></div>
            </div>
            <div class="bb-yd-splitter" id="bb-yd-splitter" title="左右拖拽调整节点与属性栏宽度"></div>
            <div class="bb-yd-attrs">
              <div class="bb-yd-attrs-head">
                <span id="bb-yd-attrs-title">节点属性</span>
                <button type="button" class="bb-btn sm" id="bb-yd-add-attr" style="padding:2px 6px;font-size:10.5px;">+ 添加属性</button>
              </div>
              <div id="bb-yd-attrs-body"></div>
            </div>
          </div>
        </div>

        <div id="bb-pane-code" style="display:${activeEditTab === 'code' ? 'block' : 'none'}">
          <div class="bb-row" id="bb-preset-wrap" style="display:${selList.length > 1 ? 'block' : 'none'}">
            <label class="bb-label">推荐定位方式</label>
            <select class="bb-select" id="bb-sel-preset">${buildPresetOptions(selList)}</select>
          </div>
          <div class="bb-row" style="margin-bottom:4px;">
            <label class="bb-label">选择器表达式（支持 CSS 或 XPath）</label>
            <input class="bb-input" id="bb-selector" value="${escAttr(primarySel)}" style="font-family:monospace;font-size:11px;" />
          </div>
        </div>

        <div class="bb-sel-bar">
          <span class="bb-sel-badge css" id="bb-sel-kind-badge">CSS</span>
          <code id="bb-sel-summary" title="${escAttr(primarySel)}">${escAttr(primarySel)}</code>
          <button type="button" class="bb-btn sm" id="bb-copy-sel" style="padding:2px 7px;">复制</button>
        </div>

        <div class="bb-row" style="margin-top:8px;margin-bottom:0;">
          <label class="bb-label">元素参考内容（捕获为纯元素对象，后续流程按需取值或操作）</label>
          <div class="bb-preview" id="bb-preview"></div>
        </div>

        <div class="bb-btns">
          <button class="bb-btn" id="bb-repick" type="button" style="margin-right:auto;">${isEditing ? '取消编辑' : '重新捕获'}</button>
          <button class="bb-btn" id="bb-verify" type="button">校验元素</button>
          <button class="bb-btn primary" id="bb-add" type="button">${pickerCallback ? '确认保存' : (isEditing ? '更新元素' : '保存元素')}</button>
        </div>
        <div class="bb-list" id="bb-field-list" style="display:${pickerCallback ? 'none' : 'block'}"></div>
      </div>
    `;

    makePanelDraggable(panel, panel.querySelector('#bb-panel-drag'));
    // 阻断弹窗内的点击/输入事件冒泡到宿主网页，防止目标页面全局监听误拦截复选框与下拉框
    panel.addEventListener('click', (e) => e.stopPropagation());
    panel.addEventListener('mousedown', (e) => e.stopPropagation());

    // 窗口放大/还原与自由缩放（右边缘、下边缘、右下角）
    const maxBtn = panel.querySelector('#bb-toggle-maximize');
    maxBtn?.addEventListener('click', () => {
      const isMax = panel.classList.toggle('maximized');
      maxBtn.textContent = isMax ? '❐ 还原' : '⛶ 放大';
    });
    const bindResize = (handleEl, mode) => {
      if (!handleEl) return;
      handleEl.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        panel.classList.remove('maximized');
        if (maxBtn) maxBtn.textContent = '⛶ 放大';
        const rect = panel.getBoundingClientRect();
        panel.style.right = 'auto';
        panel.style.left = `${rect.left}px`;
        panel.style.top = `${rect.top}px`;
        const startX = e.clientX;
        const startY = e.clientY;
        const startW = rect.width;
        const startH = rect.height;
        const onMove = (ev) => {
          if (mode === 'e' || mode === 'se') {
            const nextW = Math.max(560, Math.min(window.innerWidth - rect.left - 8, startW + (ev.clientX - startX)));
            panel.style.width = `${Math.round(nextW)}px`;
          }
          if (mode === 's' || mode === 'se') {
            const nextH = Math.max(440, Math.min(window.innerHeight - rect.top - 8, startH + (ev.clientY - startY)));
            panel.style.height = `${Math.round(nextH)}px`;
          }
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove, true);
          window.removeEventListener('pointerup', onUp, true);
        };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
      });
    };
    bindResize(panel.querySelector('#bb-resize-e'), 'e');
    bindResize(panel.querySelector('#bb-resize-s'), 's');
    bindResize(panel.querySelector('#bb-resize-se'), 'se');

    // 左右分栏拖拽分隔条（节点树 / 属性表宽度自由调节）
    const splitterEl = panel.querySelector('#bb-yd-splitter');
    const treePaneEl = panel.querySelector('#bb-yd-tree');
    const splitWrapEl = panel.querySelector('#bb-yd-split');
    if (splitterEl && treePaneEl && splitWrapEl) {
      splitterEl.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        splitterEl.classList.add('dragging');
        const startX = e.clientX;
        const startW = treePaneEl.getBoundingClientRect().width;
        const onMove = (ev) => {
          const maxW = Math.max(180, splitWrapEl.getBoundingClientRect().width - 280);
          const nextW = Math.max(150, Math.min(maxW, startW + (ev.clientX - startX)));
          treePaneEl.style.width = `${Math.round(nextW)}px`;
        };
        const onUp = () => {
          splitterEl.classList.remove('dragging');
          window.removeEventListener('pointermove', onMove, true);
          window.removeEventListener('pointerup', onUp, true);
        };
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
      });
    }

    // 页面定时重绘时就地重绑活节点引用，绝不整窗重绘冲掉用户刚勾选的节点/属性
    const ensureLivePanelElement = () => {
      if (!el) return true;
      if (!rebindLiveElement()) {
        clearVerifyBoxes();
        const message = '页面内容已动态刷新，原元素已移除，请重新捕获';
        const status = panel.querySelector('#bb-status-bar');
        if (status) status.className = 'bb-status-bar miss';
        const info = panel.querySelector('#bb-match-info');
        if (info) info.textContent = message;
        showVerifyToast(message, 'miss', 3600);
        return false;
      }
      if (el !== currentLockedEl) {
        el = currentLockedEl;
        // 同步更新 nodeTree 中各层的 _el 引用，保留用户的所有勾选状态与属性值
        const freshChain = getAncestorChain(el);
        for (let offset = 0; offset < nodeTree.length; offset += 1) {
          const nd = nodeTree[nodeTree.length - 1 - offset];
          const freshNode = freshChain[freshChain.length - 1 - offset];
          if (nd && freshNode && (nd.tag === '*' || nd.tag === freshNode.tagName.toLowerCase())) {
            nd._el = freshNode;
          }
        }
      }
      if (isSimilar) {
        if (secondSimilarEl && secondSimilarEl.isConnected) {
          similarSampleEl = secondSimilarEl;
        } else if (!similarSampleEl || !similarSampleEl.isConnected) {
          similarSampleEl = findAutoSimilarPair(el);
        }
      }
      return true;
    };

    const getEffectiveValidationTargets = () => {
      if (customExpression || !nodeTree.length) {
        return { target: null, second: null, emptyTree: false };
      }
      const activeNodes = nodeTree.filter(n => n && n.enabled);
      if (!activeNodes.length) {
        return { target: null, second: null, emptyTree: true };
      }
      if (manualAttrEdited) {
        // 用户手动修改了属性值或比较操作符（如 index=2 / index>1），按新定位结果校验，不强绑原点击节点
        return { target: null, second: null, emptyTree: false };
      }
      const lastActive = activeNodes[activeNodes.length - 1];
      if (lastActive.isTarget) {
        return { target: el || null, second: similarSampleEl || null, emptyTree: false };
      }
      // 用户主动取消了最底层目标节点，转而定位上级节点时，以当前最后一个已勾选节点为有效目标
      const parentTarget = (lastActive._el && lastActive._el.isConnected) ? lastActive._el : null;
      return { target: parentTarget, second: null, emptyTree: false };
    };

    const navigateTo = (node) => {
      if (!node || !node.isConnected) return;
      const name = panel.querySelector('#bb-name').value;
      clearVerifyBoxes();
      currentLockedEl = node;
      currentLockedSelector = snapshotElementSelector(node);
      secondSimilarEl = null;
      secondSimilarSelector = '';
      renderPickerPanel(node, buildCandidateSelectors(node), null, name);
    };
    panel.querySelector('#bb-nav-initial')?.addEventListener('click', () => {
      pickerNavChildStack = [];
      navigateTo(initialPickedEl);
    });

    panel.querySelector('#bb-nav-parent')?.addEventListener('click', () => {
      if (!ensureLivePanelElement()) return;
      if (!el || !el.parentElement || el.parentElement === document.documentElement) return;
      const parentEl = el.parentElement;
      pickerNavChildStack.push(el);
      navigateTo(parentEl);
    });

    panel.querySelector('#bb-nav-child')?.addEventListener('click', () => {
      if (!ensureLivePanelElement()) return;
      if (!el) return;
      let nextChild = null;
      while (pickerNavChildStack.length) {
        const cand = pickerNavChildStack.pop();
        if (cand && cand.isConnected && cand.parentElement === el) {
          nextChild = cand;
          break;
        }
      }
      if (!nextChild) {
        const children = Array.from(el.children || []).filter(c => !isOwnUiNode(c));
        if (children.length > 1) {
          const choices = panel.querySelector('#bb-child-choices');
          choices.replaceChildren();
          choices.style.display = 'block';
          for (const child of children) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'bb-btn sm';
            button.style.cssText = 'display:block;width:100%;text-align:left;margin-bottom:3px';
            const rawCls = typeof child.className === 'string' ? child.className : '';
            const text = String(child.innerText || child.textContent || rawCls || '').replace(/\s+/g, ' ').trim().slice(0, 40);
            button.textContent = `<${child.tagName.toLowerCase()}> ${text}`;
            button.addEventListener('mouseenter', () => highlightNodeFocus(child));
            button.addEventListener('mouseleave', () => clearVerifyBoxes());
            button.addEventListener('click', () => navigateTo(child));
            choices.appendChild(button);
          }
          return;
        }
        nextChild = children[0] || null;
      }
      if (!nextChild) return;
      navigateTo(nextChild);
    });

    const nameEl = panel.querySelector('#bb-name');
    const presetEl = panel.querySelector('#bb-sel-preset');
    const selEl = panel.querySelector('#bb-selector');
    const selSummaryEl = panel.querySelector('#bb-sel-summary');
    const selKindBadge = panel.querySelector('#bb-sel-kind-badge');
    const statusBar = panel.querySelector('#bb-status-bar');
    const infoEl = panel.querySelector('#bb-match-info');
    const previewEl = panel.querySelector('#bb-preview');

    const getCurrentSelectors = () => {
      if (activeAttrRulesOverride) return [];
      const s = selEl.value.trim();
      return s ? [s] : [];
    };

    const getSelectorsWithFallback = () => {
      if (!customExpression) return getCurrentSelectors();
      const primary = selEl.value.trim();
      const out = primary ? [primary] : [];
      for (const cand of selList) {
        if (cand && !out.includes(cand)) {
          out.push(cand);
          if (out.length >= 3) break;
        }
      }
      return out;
    };

    const updateSelBadge = (selText) => {
      if (!selKindBadge) return;
      if (activeAttrRulesOverride) {
        selKindBadge.textContent = '属性规则';
        selKindBadge.className = 'bb-sel-badge attr';
      } else if (isXPathSelector(selText)) {
        selKindBadge.textContent = 'XPath';
        selKindBadge.className = 'bb-sel-badge xpath';
      } else {
        selKindBadge.textContent = 'CSS';
        selKindBadge.className = 'bb-sel-badge css';
      }
    };

    const formatNodeSample = (node) => {
      if (!node || node.nodeType !== 1) return '';
      const tag = node.tagName.toLowerCase();
      const txt = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const v = String(node.value || node.getAttribute('placeholder') || '').trim();
        return v ? `<${tag}> ${v}` : `<${tag}>`;
      }
      if (tag === 'img') {
        const alt = (node.getAttribute('alt') || '').trim();
        const src = (node.getAttribute('src') || '').trim();
        return `<img> ${alt || src.slice(0, 60)}`;
      }
      if (tag === 'a') {
        const href = (node.getAttribute('href') || '').trim();
        return txt ? `${txt}${href ? ` (${href.slice(0, 48)})` : ''}` : `<a> ${href.slice(0, 60)}`;
      }
      return txt || `<${tag}>`;
    };

    const refreshPreview = ({ autoHighlight = true, scroll = false, pulse = false, showToast = false } = {}) => {
      if (!ensureLivePanelElement()) return;
      const sels = getCurrentSelectors();
      const displaySel = activeAttrRulesOverride
        ? (compiledState.display || 'attr-rules')
        : (sels[0] || '(空)');
      if (selSummaryEl) {
        selSummaryEl.textContent = displaySel;
        selSummaryEl.title = displaySel;
      }
      updateSelBadge(displaySel);

      const hit = autoHighlight
        ? highlightMatches(sels, activeAttrRulesOverride, { persist: true, scroll, pulse, showToast: false })
        : findByCandidates(sels, activeAttrRulesOverride);
      const count = hit.matchedCount || 0;
      const hiddenNote = (hit.hiddenCount && hit.hiddenCount > 0) ? `（含 ${hit.hiddenCount} 个不可见）` : '';

      const { target: effTarget, second: effSecond, emptyTree } = getEffectiveValidationTargets();
      const validation = emptyTree
        ? { ok: false, message: '请至少勾选左侧一个节点' }
        : validatePickerHit(hit.elements, effTarget, effSecond, isSimilar);
      if (!emptyTree && isSimilar && el && effTarget === el && !secondSimilarEl
        && (!similarSampleEl || !checkSimilarPairCompatibility(el, similarSampleEl).ok || !validation.ok)) {
        validation.ok = false;
        validation.message = '未自动找到同类型相似元素，请点击「+ 点选第 2 个同类」手动指定，或切回单元素模式';
      } else if (!emptyTree && isSimilar && el && effTarget === el && secondSimilarEl) {
        const compat = checkSimilarPairCompatibility(el, secondSimilarEl);
        if (!compat.ok) {
          validation.ok = false;
          validation.message = compat.reason + (compat.hint ? '；' + compat.hint : '');
        } else if (!validation.ok) {
          validation.message = '所选两个元素结构不兼容，生成的节点树未能覆盖双样本或匹配数不足 2，请选择同一列表内的同类元素';
        }
      }
      statusBar.className = `bb-status-bar ${validation.ok ? (isSimilar ? 'multi' : 'ok') : 'miss'}`;
      infoEl.textContent = validation.message + hiddenNote;
      if (showToast) showVerifyToast(validation.message, validation.ok ? (isSimilar ? 'multi' : 'ok') : 'miss');

      if (count > 1) {
        const samples = hit.elements.slice(0, 6).map((node, i) => {
          const txt = formatNodeSample(node).slice(0, 72);
          return `<div class="bb-sample-item clickable" data-sample-idx="${i}" title="点击定位并高亮该命中元素"><span class="bb-sample-idx">#${i + 1}</span><span class="bb-sample-txt">${escHtml(txt)}</span></div>`;
        }).join('');
        previewEl.innerHTML = samples + (count > 6 ? `<div style="color:#64748b;font-size:10px;padding-top:3px;">… 等共 ${count} 项</div>` : '');
        previewEl.querySelectorAll('[data-sample-idx]').forEach(row => {
          const idx = Number(row.dataset.sampleIdx);
          const node = hit.elements[idx];
          if (!node) return;
          row.addEventListener('mouseenter', () => highlightNodeFocus(node, `命中 #${idx + 1}`));
          row.addEventListener('mouseleave', () => {
            if (uiShadow) uiShadow.querySelectorAll('.bb-node-focus-box').forEach(n => n.remove());
          });
          row.addEventListener('click', () => {
            try { node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' }); } catch {}
            highlightNodeFocus(node, `命中 #${idx + 1}`);
          });
        });
      } else if (count === 1) {
        previewEl.textContent = formatNodeSample(hit.elements[0]).slice(0, 300);
      } else {
        previewEl.textContent = '（当前定位未匹配到页面元素，请调整勾选属性或表达式）';
      }
      return hit;
    };

    const syncTreeToSelector = () => {
      customExpression = false;
      compiledState = compileNodeTreeToSelector(nodeTree);
      selEl.value = compiledState.selector || '';
      selList[0] = compiledState.selector || '';
      if (presetEl) { presetEl.innerHTML = buildPresetOptions(selList); presetEl.value = '0'; }
      if (compiledState.mode === 'attr') {
        activeAttrRulesOverride = compiledState.attrRules;
      } else {
        activeAttrRulesOverride = null;
      }
      refreshPreview({ autoHighlight: true, scroll: false, pulse: false });
    };

    const renderNodeTree = () => {
      const treeBox = panel.querySelector('#bb-yd-tree-list');
      const attrsBody = panel.querySelector('#bb-yd-attrs-body');
      const attrsTitle = panel.querySelector('#bb-yd-attrs-title');
      const treeTitle = panel.querySelector('#bb-yd-tree-title');
      const expandBtn = panel.querySelector('#bb-expand-ancestors');
      const treePane = panel.querySelector('#bb-yd-tree');
      const attrsPane = panel.querySelector('.bb-yd-attrs');
      if (!treeBox || !attrsBody) return;
      const savedTreeScroll = treePane ? treePane.scrollTop : 0;
      const savedAttrsScroll = attrsPane ? attrsPane.scrollTop : 0;
      if (treeTitle) treeTitle.textContent = `元素层级 (${nodeTree.length})`;
      if (expandBtn) {
        const topEl = nodeTree[0]?._el;
        const canExpand = Boolean(topEl && topEl.parentElement && topEl.parentElement !== document.documentElement && topEl.parentElement !== document.body);
        expandBtn.style.display = canExpand ? 'inline-block' : 'none';
      }

      treeBox.innerHTML = nodeTree.map((nd, idx) => {
        const activeAttrCount = nd.enabled ? (nd.attrs || []).filter(a => a.enabled).length : 0;
        return `
        <div class="bb-yd-node ${idx === activeNodeIdx ? 'selected' : ''} ${nd.enabled ? '' : 'disabled'}" data-node-idx="${idx}" style="padding-left:${6 + idx * 8}px;">
          <input type="checkbox" data-node-toggle="${idx}" ${nd.enabled ? 'checked' : ''} />
          <span class="bb-yd-node-tag" title="${escAttr(nd.label)}">${escHtml(nd.label)}</span>
          ${activeAttrCount > 0 ? `<span class="bb-yd-node-cnt" title="已启用 ${activeAttrCount} 个属性">${activeAttrCount}项</span>` : ''}
          ${nd.isTarget ? '<span class="bb-yd-node-badge">目标</span>' : ''}
        </div>
      `;
      }).join('');

      treeBox.querySelectorAll('[data-node-idx]').forEach(row => {
        row.addEventListener('mouseenter', () => {
          const nd = nodeTree[Number(row.dataset.nodeIdx)];
          if (nd && nd._el && nd._el.isConnected) highlightNodeFocus(nd._el, `<${nd.tag}>`);
        });
        row.addEventListener('mouseleave', () => {
          if (uiShadow) uiShadow.querySelectorAll('.bb-node-focus-box').forEach(n => n.remove());
        });
        row.addEventListener('click', (ev) => {
          if (ev.target.tagName === 'INPUT') return;
          activeNodeIdx = Number(row.dataset.nodeIdx);
          renderNodeTree();
          const nd = nodeTree[activeNodeIdx];
          if (nd && nd._el && !nd.isTarget) {
            highlightNodeFocus(nd._el, `<${nd.tag}>`);
          } else if (uiShadow) {
            uiShadow.querySelectorAll('.bb-node-focus-box').forEach(n => n.remove());
          }
        });
      });
      treeBox.querySelectorAll('[data-node-toggle]').forEach(cb => {
        cb.addEventListener('change', (ev) => {
          const i = Number(cb.dataset.nodeToggle);
          nodeTree[i].enabled = ev.target.checked;
          activeNodeIdx = i;
          renderNodeTree();
          syncTreeToSelector();
        });
      });

      const curNode = nodeTree[activeNodeIdx];
      if (!curNode) {
        attrsBody.innerHTML = '<div class="bb-hint">请在左侧选择一个节点</div>';
        return;
      }
      if (attrsTitle) attrsTitle.textContent = `节点属性 · <${curNode.tag}> (${curNode.attrs.length})${curNode.enabled ? '' : ' · 未启用'}`;
      if (!curNode.attrs.length) {
        attrsBody.innerHTML = '<div class="bb-hint">该节点暂无属性，点击右上角「+ 添加属性」手动配置</div>';
        return;
      }
      attrsBody.innerHTML = `
        <table class="bb-yd-attr-table" style="${curNode.enabled ? '' : 'opacity:0.65;'}">
          <thead>
            <tr>
              <th style="width:28px;">选</th>
              <th style="width:148px;">属性名</th>
              <th style="width:86px;">匹配方式</th>
              <th>属性值</th>
              <th style="width:24px;"></th>
            </tr>
          </thead>
          <tbody>
            ${curNode.attrs.map((a, aIdx) => `
              <tr class="${curNode.enabled && a.enabled ? 'is-enabled' : ''}">
                <td><input type="checkbox" data-attr-en="${aIdx}" ${a.enabled ? 'checked' : ''} /></td>
                <td class="bb-yd-attr-name">
                  ${a._custom
                    ? `<input class="bb-yd-mini-inp" data-attr-name="${aIdx}" value="${escAttr(a.name)}" placeholder="属性名" />`
                    : `<span title="${escAttr(a.name)}">${escHtml(a.name)}</span>`}
                </td>
                <td>
                  ${a.name === 'index' ? `
                    <select class="bb-yd-mini-sel" data-attr-op="${aIdx}">
                      <option value="eq" ${a.op === 'eq' ? 'selected' : ''}>等于</option>
                      <option value="neq" ${a.op === 'neq' ? 'selected' : ''}>不等于</option>
                      <option value="gt" ${a.op === 'gt' ? 'selected' : ''}>大于</option>
                      <option value="gte" ${a.op === 'gte' ? 'selected' : ''}>大于等于</option>
                      <option value="lt" ${a.op === 'lt' ? 'selected' : ''}>小于</option>
                      <option value="lte" ${a.op === 'lte' ? 'selected' : ''}>小于等于</option>
                    </select>
                  ` : `
                    <select class="bb-yd-mini-sel" data-attr-op="${aIdx}">
                      <option value="eq" ${a.op === 'eq' ? 'selected' : ''}>等于</option>
                      <option value="neq" ${a.op === 'neq' ? 'selected' : ''}>不等于</option>
                      <option value="contains" ${a.op === 'contains' ? 'selected' : ''}>包含</option>
                      <option value="not_contains" ${a.op === 'not_contains' ? 'selected' : ''}>不包含</option>
                      <option value="starts_with" ${a.op === 'starts_with' ? 'selected' : ''}>开头是</option>
                      <option value="ends_with" ${a.op === 'ends_with' ? 'selected' : ''}>结尾是</option>
                      <option value="token" ${a.op === 'token' ? 'selected' : ''}>完整类名</option>
                      <option value="wildcard" ${a.op === 'wildcard' ? 'selected' : ''}>通配符</option>
                      <option value="regex" ${a.op === 'regex' ? 'selected' : ''}>正则</option>
                    </select>
                  `}
                </td>
                <td><input class="bb-yd-mini-inp" ${a.name === 'index' ? 'type="number" min="1" step="1"' : ''} data-attr-val="${aIdx}" value="${escAttr(a.value)}" title="${escAttr(a.value)}" /></td>
                <td>${a._custom ? `<button type="button" class="bb-yd-mini-del" data-attr-del="${aIdx}" title="删除属性">×</button>` : ''}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
      attrsBody.querySelectorAll('[data-attr-en]').forEach(cb => {
        cb.addEventListener('change', (ev) => {
          const checked = Boolean(ev.target.checked);
          curNode.attrs[Number(cb.dataset.attrEn)].enabled = checked;
          if (checked && !curNode.enabled) {
            curNode.enabled = true;
          }
          renderNodeTree();
          syncTreeToSelector();
        });
      });
      if (treePane) treePane.scrollTop = savedTreeScroll;
      if (attrsPane) attrsPane.scrollTop = savedAttrsScroll;
      attrsBody.querySelectorAll('[data-attr-name]').forEach(inp => {
        inp.addEventListener('input', (ev) => {
          curNode.attrs[Number(inp.dataset.attrName)].name = ev.target.value.trim();
          manualAttrEdited = true;
          syncTreeToSelector();
        });
      });
      attrsBody.querySelectorAll('[data-attr-op]').forEach(sel => {
        sel.addEventListener('change', (ev) => {
          const idx = Number(sel.dataset.attrOp);
          const attr = curNode.attrs[idx];
          attr.op = ev.target.value;
          manualAttrEdited = true;
          if (!attr.enabled) {
            attr.enabled = true;
            curNode.enabled = true;
            renderNodeTree();
          }
          syncTreeToSelector();
        });
      });
      attrsBody.querySelectorAll('[data-attr-val]').forEach(inp => {
        inp.addEventListener('input', (ev) => {
          const idx = Number(inp.dataset.attrVal);
          const attr = curNode.attrs[idx];
          attr.value = ev.target.value;
          manualAttrEdited = true;
          if (!attr.enabled && String(attr.value).trim() !== '') {
            attr.enabled = true;
            curNode.enabled = true;
            const rowCb = attrsBody.querySelector(`[data-attr-en="${idx}"]`);
            if (rowCb) rowCb.checked = true;
            const rowTr = inp.closest('tr');
            if (rowTr) rowTr.classList.add('is-enabled');
            const nodeCb = treeBox.querySelector(`[data-node-toggle="${activeNodeIdx}"]`);
            if (nodeCb) nodeCb.checked = true;
            const nodeRow = treeBox.querySelector(`[data-node-idx="${activeNodeIdx}"]`);
            if (nodeRow) nodeRow.classList.remove('disabled');
          }
          syncTreeToSelector();
        });
      });
      attrsBody.querySelectorAll('[data-attr-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          curNode.attrs.splice(Number(btn.dataset.attrDel), 1);
          renderNodeTree();
          syncTreeToSelector();
        });
      });
    };

    if (nodeTree.length) renderNodeTree();

    panel.querySelector('#bb-yd-add-attr')?.addEventListener('click', () => {
      const curNode = nodeTree[activeNodeIdx];
      if (!curNode) return;
      curNode.attrs.push({ name: 'text', op: 'contains', value: '', enabled: true, _custom: true });
      curNode.enabled = true;
      renderNodeTree();
      syncTreeToSelector();
    });

    panel.querySelector('#bb-expand-ancestors')?.addEventListener('click', () => {
      const topEl = nodeTree[0]?._el;
      if (!topEl) return;
      let cur = topEl.parentElement;
      let added = 0;
      while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && added < 5) {
        nodeTree.unshift(buildNodeTreeEntry(cur, { isTarget: false, similarMode: isSimilar, secondEl: secondSimilarEl }));
        activeNodeIdx += 1;
        cur = cur.parentElement;
        added += 1;
      }
      if (added > 0) renderNodeTree();
    });

    panel.querySelector('#bb-auto-fix')?.addEventListener('click', () => {
      if (!ensureLivePanelElement()) return;
      if (!el) return;
      manualAttrEdited = false;
      const fresh = buildNodeTreeFromElement(el, { similarMode: isSimilar, secondEl: similarSampleEl });
      nodeTree.splice(0, nodeTree.length, ...fresh);
      activeNodeIdx = nodeTree.length ? nodeTree.length - 1 : -1;
      renderNodeTree();
      syncTreeToSelector();
      showVerifyToast('已自动收敛到最优节点树定位', 'ok', 1800);
    });

    panel.querySelector('#bb-sync-from-tree')?.addEventListener('click', () => {
      if (!nodeTree.length) return;
      syncTreeToSelector();
      showVerifyToast('已按左侧节点树重新生成定位', 'ok', 1600);
    });

    panel.querySelector('#bb-copy-sel')?.addEventListener('click', async () => {
      const text = selSummaryEl ? selSummaryEl.textContent : '';
      if (!text || text === '(空)') return;
      try {
        await navigator.clipboard.writeText(text);
        const btn = panel.querySelector('#bb-copy-sel');
        if (btn) {
          btn.textContent = '已复制';
          setTimeout(() => { if (btn.isConnected) btn.textContent = '复制'; }, 1200);
        }
      } catch { /* ignore */ }
    });

    panel.querySelectorAll('[data-bb-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeEditTab = btn.dataset.bbTab;
        if (!customExpression) syncTreeToSelector();
        panel.querySelectorAll('[data-bb-tab]').forEach(b => b.classList.toggle('active', b === btn));
        const pv = panel.querySelector('#bb-pane-visual');
        const pc = panel.querySelector('#bb-pane-code');
        if (pv) pv.style.display = activeEditTab === 'visual' ? 'flex' : 'none';
        if (pc) pc.style.display = activeEditTab === 'code' ? 'block' : 'none';
      });
    });

    panel.querySelector('#bb-kind-single')?.addEventListener('click', () => {
      if (!ensureLivePanelElement()) return;
      if (!el || pickerCaptureKind === 'single') return;
      pickerCaptureKind = 'single';
      secondSimilarEl = null;
      secondSimilarSelector = '';
      const singleCands = buildCandidateSelectors(el);
      renderPickerPanel(el, singleCands);
    });
    panel.querySelector('#bb-kind-similar')?.addEventListener('click', () => {
      if (!ensureLivePanelElement()) return;
      if (!el || pickerCaptureKind === 'similar') return;
      pickerCaptureKind = 'similar';
      const simCands = buildSimilarSelectors(el, secondSimilarEl);
      const fallback = buildCandidateSelectors(el);
      renderPickerPanel(el, simCands.length ? simCands : fallback);
    });
    panel.querySelector('#bb-pick-second')?.addEventListener('click', () => {
      if (!ensureLivePanelElement()) return;
      if (!el) return;
      pickingSecondSimilar = true;
      clearVerifyBoxes();
      panel.remove();
      showPickerBanner('请点击页面上第 2 个同类元素，系统将自动泛化相似元素定位（按 ESC 返回）');
    });

    if (presetEl) {
      presetEl.addEventListener('change', () => {
        if (el && Number(presetEl.value) === 0) { syncTreeToSelector(); return; }
        customExpression = true;
        activeAttrRulesOverride = null;
        const picked = selList[Number(presetEl.value)] || '';
        selEl.value = picked;
        refreshPreview({ autoHighlight: true, scroll: false, pulse: true });
      });
    }
    selEl.addEventListener('input', () => {
      customExpression = true;
      activeAttrRulesOverride = null;
      refreshPreview({ autoHighlight: true, scroll: false, pulse: false });
    });

    // 打开面板即在页面上持续精准标出命中元素（无错位、不闪烁）
    refreshPreview({ autoHighlight: Boolean(primarySel || activeAttrRulesOverride), scroll: false, pulse: false });

    panel.querySelector('#bb-close').addEventListener('click', () => { clearVerifyBoxes(); stopPicker({ notifyCancel: true }); });
    panel.querySelector('#bb-verify').addEventListener('click', () => {
      if (!ensureLivePanelElement()) return;
      refreshPreview({ autoHighlight: true, scroll: true, pulse: true, showToast: true });
    });
    panel.querySelector('#bb-repick').addEventListener('click', () => {
      clearVerifyBoxes();
      if (isEditing) {
        editingFieldIndex = -1;
        currentLockedEl = document.body;
        renderPickerPanel(null, [], null);
      } else {
        // 显式点击「重新捕获」才解除锁定，允许悬停点选新元素（并恢复跨标签页跟随）
        currentLockedEl = null;
        currentLockedSelector = '';
        secondSimilarEl = null;
        secondSimilarSelector = '';
        clearPickerHoverBox();
        panel.remove();
        showPickerBanner();
        if (pickerSessionId) {
          chrome.runtime.sendMessage({ type: 'bridge:pickerLocked', sessionId: pickerSessionId, locked: false }).catch(() => {});
        }
      }
    });

    panel.querySelector('#bb-add').addEventListener('click', async () => {
      ensureLivePanelElement();
      const sels = getSelectorsWithFallback();
      const treeAttrRules = nodeTree.length ? buildAttrRulesFromNodeTree(nodeTree) : null;
      if (!sels.length && !(treeAttrRules && treeAttrRules.attrs.some(a => a.enabled))) {
        statusBar.className = 'bb-status-bar miss';
        infoEl.textContent = '请先选定元素或输入有效选择器';
        return;
      }
      const sampleText = (previewEl.textContent || '').trim().slice(0, 120);
      const curHit = findByCandidates(getCurrentSelectors(), activeAttrRulesOverride);
      const { target: effTarget, second: effSecond, emptyTree } = getEffectiveValidationTargets();
      const validation = emptyTree
        ? { ok: false, message: '请至少勾选左侧一个节点' }
        : validatePickerHit(curHit.elements, effTarget, effSecond, isSimilar);
      if (!validation.ok) {
        statusBar.className = 'bb-status-bar miss';
        infoEl.textContent = validation.message;
        return;
      }
      const isMultipleObj = isSimilar;
      const fieldObj = {
        name: nameEl.value.trim() || `element_${pickedFields.length + 1}`,
        selectors: sels,
        mode: defaultMode || 'text',
        ...(isMultipleObj ? { multiple: true } : {}),
      };

      const pageTitle = (document.title || '').trim().slice(0, 120);
      const lockedNode = curHit.elements[0]
        || ((el && el.isConnected && el !== document.body) ? el : null);
      // 优先保留用户在可视化节点树里编辑过的 attrRules，避免覆盖用户心血
      const attrRules = treeAttrRules || (lockedNode ? extractAttrRules(lockedNode) : null);
      let rect = null;
      if (lockedNode && typeof lockedNode.getBoundingClientRect === 'function') {
        const r = lockedNode.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          rect = {
            x: Math.max(0, Math.round(r.left)),
            y: Math.max(0, Math.round(r.top)),
            width: Math.round(r.width),
            height: Math.round(r.height),
            dpr: window.devicePixelRatio || 1,
          };
        }
      }
      if (pickerCallback) {
        const cb = pickerCallback;
        stopPicker({ notifyCancel: false });
        cb({ ...fieldObj, url: location.href, domain: location.hostname, pageTitle, sampleText, attrRules, rect });
        return;
      }

      // 统一保存到后端独立元素库（编辑时覆盖同一 elementId）
      const existingId = (editingFieldIndex >= 0 && editingFieldIndex < pickedFields.length)
        ? (pickedFields[editingFieldIndex].elementId || '')
        : '';
      const resp = await chrome.runtime.sendMessage({
        type: 'bridge:saveElement',
        element: {
          id: existingId,
          name: fieldObj.name,
          url: location.href,
          domain: location.hostname,
          pageTitle,
          selectors: sels,
          attrRules,
          mode: fieldObj.mode,
          attr: fieldObj.attr || '',
          multiple: Boolean(fieldObj.multiple),
          sampleText,
        },
      });
      if (resp && resp.ok && resp.element && resp.element.id) {
        fieldObj.elementId = resp.element.id;
      }

      if (editingFieldIndex >= 0 && editingFieldIndex < pickedFields.length) {
        pickedFields[editingFieldIndex] = fieldObj;
        editingFieldIndex = -1;
      } else {
        pickedFields.push(fieldObj);
      }
      // 保存后保持锁定态在面板管理列表，点「重新捕获」再进入选元素状态，避免误触
      currentLockedEl = document.body;
      clearVerifyBoxes();
      renderPickerPanel(null, [], null);
      const msgEl = panel.querySelector('#bb-save-msg');
      if (msgEl) {
        msgEl.textContent = resp && resp.ok
          ? `已保存元素「${fieldObj.name}」（工作台「元素」页可直接查看复用）`
          : `已记录到本次列表（本地服务未在线，暂未同步）`;
      }
    });

    if (!pickerCallback) {
      renderPickedFieldList(panel);
    }
  }

  function renderPickedFieldList(panel) {
    const box = panel.querySelector('#bb-field-list');
    if (!box) return;
    if (!pickedFields.length) {
      box.innerHTML = '<div class="bb-hint">点击页面元素并点「保存元素」，即可在工作台「元素」页与任意流程中复用。</div>';
      return;
    }
    const itemsHtml = pickedFields.map((f, idx) => `
      <div class="bb-item">
        <span class="bb-item-text" title="${escHtml((f.selectors || []).join(' | '))}"><strong>${escHtml(f.name)}</strong> (${escHtml(modeLabel(f.mode))}) · ${escHtml(f.selectors[0] || '')}</span>
        <button class="bb-btn" data-pverify="${idx}" style="padding:2px 5px;font-size:11px;">${escHtml(t('picker.short.verify'))}</button>
        <button class="bb-btn" data-pedit="${idx}" style="padding:2px 5px;font-size:11px;">${escHtml(t('picker.short.edit'))}</button>
        <button class="bb-btn" data-pup="${idx}" style="padding:2px 5px;font-size:11px;" ${idx === 0 ? 'disabled' : ''}>↑</button>
        <button class="bb-btn" data-pdown="${idx}" style="padding:2px 5px;font-size:11px;" ${idx === pickedFields.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="bb-btn" data-del="${idx}" style="padding:2px 5px;font-size:11px;">${escHtml(t('picker.short.del'))}</button>
      </div>
    `).join('');
    box.innerHTML = `
      <div class="bb-label">本次已入库元素 (${pickedFields.length})</div>
      ${itemsHtml}
      <div class="bb-row" style="margin-top:6px;">
        <label class="bb-label">可选：用以上元素一键生成数据采集流程</label>
        <input class="bb-input" id="bb-rule-name" value="${escHtml(pickerRuleName || `${location.hostname} 数据采集`)}" />
      </div>
      <div class="bb-btns">
        <button class="bb-btn" id="bb-test-all">试提取全部</button>
        <button class="bb-btn primary" id="bb-save-rule">生成采集流程</button>
        <button class="bb-btn" id="bb-copy-json">复制 JSON</button>
      </div>
      <div class="bb-hint" id="bb-save-msg"></div>
      <div class="bb-preview" id="bb-test-output" style="display:none;margin-top:6px;"></div>
    `;
    const ruleNameEl = box.querySelector('#bb-rule-name');
    ruleNameEl.addEventListener('input', () => { pickerRuleName = ruleNameEl.value; });

    box.querySelectorAll('[data-pverify]').forEach(btn => {
      btn.addEventListener('click', () => {
        const f = pickedFields[Number(btn.getAttribute('data-pverify'))];
        const hit = highlightMatches(f.selectors || []);
        const res = extractField(f);
        const msgEl = box.querySelector('#bb-save-msg');
        const outEl = box.querySelector('#bb-test-output');
        msgEl.textContent = hit.elements.length
          ? `字段「${f.name}」命中 ${hit.matchedCount} 个（${hit.usedSelector}）`
          : `字段「${f.name}」在当前页面未命中`;
        outEl.style.display = 'block';
        outEl.textContent = typeof res.value === 'string' ? res.value : JSON.stringify(res.value, null, 2);
      });
    });
    box.querySelectorAll('[data-pedit]').forEach(btn => {
      btn.addEventListener('click', () => {
        editingFieldIndex = Number(btn.getAttribute('data-pedit'));
        currentLockedEl = document.body;
        renderPickerPanel(null, [], pickedFields[editingFieldIndex]);
      });
    });
    box.querySelectorAll('[data-pup]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = Number(btn.getAttribute('data-pup'));
        if (i > 0) {
          [pickedFields[i - 1], pickedFields[i]] = [pickedFields[i], pickedFields[i - 1]];
          renderPickedFieldList(panel);
        }
      });
    });
    box.querySelectorAll('[data-pdown]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = Number(btn.getAttribute('data-pdown'));
        if (i < pickedFields.length - 1) {
          [pickedFields[i + 1], pickedFields[i]] = [pickedFields[i], pickedFields[i + 1]];
          renderPickedFieldList(panel);
        }
      });
    });
    box.querySelectorAll('[data-del]').forEach(btn => {
      btn.addEventListener('click', () => {
        pickedFields.splice(Number(btn.getAttribute('data-del')), 1);
        renderPickedFieldList(panel);
      });
    });
    box.querySelector('#bb-test-all').addEventListener('click', async () => {
      const outEl = box.querySelector('#bb-test-output');
      const msgEl = box.querySelector('#bb-save-msg');
      const res = await runExtract({ fields: pickedFields, waitMs: 0 }, 10000);
      outEl.style.display = 'block';
      outEl.textContent = JSON.stringify(res.ok ? res.data : res, null, 2);
      msgEl.textContent = res.ok ? '全部字段试提取完成（见下方预览）' : `校验失败：${res.error || ''}`;
    });
    box.querySelector('#bb-copy-json').addEventListener('click', async () => {
      const payload = {
        url: location.href,
        waitForSelector: pickedFields[0]?.selectors?.[0] || '',
        waitMs: 1000,
        fields: pickedFields,
      };
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      box.querySelector('#bb-save-msg').textContent = '已复制到剪贴板，可直接传给 BridgeClient.extract()';
    });
    box.querySelector('#bb-save-rule').addEventListener('click', async () => {
      const ruleName = (ruleNameEl.value || '').trim() || `${location.hostname} (${pickedFields.length}项)`;
      const steps = [
        { type: 'open_page', url: location.href },
        ...pickedFields.map(f => ({
          type: 'extract',
          name: f.name,
          mode: f.mode || 'text',
          ...(f.attr ? { attr: f.attr } : {}),
          ...(f.multiple ? { multiple: true } : {}),
          ...(f.elementId ? { elementId: f.elementId } : {}),
          selectors: f.selectors || [],
        })),
      ];
      const rule = {
        id: 'flow_' + Date.now(),
        kind: 'replay',
        name: ruleName,
        url: location.href,
        createdAt: new Date().toISOString(),
        payload: {
          waitMs: 500,
          steps,
        },
      };
      const resp = await chrome.runtime.sendMessage({ type: 'bridge:saveRule', rule });
      box.querySelector('#bb-save-msg').textContent = resp && resp.syncedToServer
        ? '已生成自动化流程并同步到工作台（http://127.0.0.1:18765/）'
        : '已保存到插件本地（待本地服务在线后可同步至工作台）';
    });
  }

  function startPicker(onPicked = null, { onCancel = null, defaultName = '', sessionId = '' } = {}) {
    if (pickerActive) {
      stopPicker({ notifyCancel: false });
    }
    pickerSessionId = sessionId || '';
    pickerCallback = onPicked;
    pickerCancelCallback = onCancel;
    pickerDefaultName = defaultName;
    pickerActive = true;
    currentLockedEl = null;
    currentLockedSelector = '';
    secondSimilarEl = null;
    secondSimilarSelector = '';
    ensureUiHost();
    showPickerBanner();
    document.addEventListener('mousemove', onPickerMove, true);
    document.addEventListener('click', onPickerClick, true);
    document.addEventListener('keydown', onPickerKeydown, true);
  }

  function startEditExistingElement(elementObj, onSaved = null, { onCancel = null } = {}) {
    if (pickerActive) {
      stopPicker({ notifyCancel: false });
    }
    pickerSessionId = '';
    pickerCallback = onSaved;
    pickerCancelCallback = onCancel;
    pickerDefaultName = (elementObj && elementObj.name) || '';
    pickerActive = true;
    pickerCaptureKind = elementObj && elementObj.multiple ? 'similar' : 'single';
    const sels = Array.isArray(elementObj?.selectors) ? elementObj.selectors : [];
    const hit = findByCandidates(sels, elementObj?.attrRules || null);
    const locked = hit.elements && hit.elements.length ? hit.elements[0] : null;
    const second = (pickerCaptureKind === 'similar' && hit.elements && hit.elements.length >= 2) ? hit.elements[1] : null;
    currentLockedEl = locked || document.body;
    currentLockedSelector = hit.usedSelector || sels[0] || '';
    secondSimilarEl = second;
    secondSimilarSelector = second ? (buildCandidateSelectors(second)[0] || '') : '';
    ensureUiHost();
    document.addEventListener('mousemove', onPickerMove, true);
    document.addEventListener('click', onPickerClick, true);
    document.addEventListener('keydown', onPickerKeydown, true);
    const candidates = locked ? buildCandidateSelectors(locked) : sels;
    renderPickerPanel(locked, candidates, elementObj || null, elementObj?.name || '');
  }

  // ============================================================
  // 跨页操作录制器（Recorder）
  // ============================================================

  let recorderActive = false;
  let recorderPanelOpen = false;
  let replayingNow = false;
  let recordedSteps = [];
  let recordStartUrl = '';
  let inputDebounceTimer = null;
  let pendingInputTarget = null;
  let editingStepIndex = -1;
  let recorderRuleName = '';

  function commitInputStep(el) {
    if (!el) return;
    if (el.tagName === 'INPUT' && el.type === 'password') return;
    if (!('value' in el) && !el.isContentEditable) return;
    const val = el.isContentEditable ? String(el.textContent ?? '') : String(el.value ?? '');
    const candidates = buildCandidateSelectors(el);
    const sels = candidates.slice(0, 3);
    const step = { type: 'input', selectors: sels, value: val };
    const last = recordedSteps[recordedSteps.length - 1];
    if (last && last.type === 'input' && last.selectors[0] === sels[0]) {
      recordedSteps[recordedSteps.length - 1] = step;
      chrome.runtime.sendMessage({ type: 'bridge:recorderUpdateSteps', steps: recordedSteps }).catch(() => {});
      renderRecorderPanel();
    } else {
      pushRecordedStep(step);
    }
  }

  function flushPendingInput() {
    if (inputDebounceTimer) {
      clearTimeout(inputDebounceTimer);
      inputDebounceTimer = null;
    }
    if (pendingInputTarget) {
      const target = pendingInputTarget;
      pendingInputTarget = null;
      commitInputStep(target);
    }
  }

  function onRecorderClick(e) {
    if (!recorderActive || replayingNow || pickerActive || isOwnUiEvent(e)) return;
    // 忽略脚本/回放合成的不可信点击（仅录制真实用户点击）
    if (e.isTrusted === false) return;
    // 先立即刷出未提交的输入步骤，避免点了下一步才延迟显示上一步
    flushPendingInput();
    const rawTarget = getEventTargetEl(e);
    if (!rawTarget || typeof rawTarget.closest !== 'function') return;
    const el = rawTarget.closest('a, button, input, select, textarea, [role="button"], [role="tab"]') || rawTarget;
    // 复选框由 change 事件录为 set_checkbox，避免重复录 click
    if (el.tagName === 'INPUT' && el.type === 'checkbox') return;
    const candidates = buildCandidateSelectors(el);
    const step = {
      type: 'click',
      selectors: candidates.slice(0, 3),
      label: (el.innerText || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 30),
    };
    pushRecordedStep(step);
  }

  function onRecorderInput(e) {
    if (!recorderActive || replayingNow || pickerActive || isOwnUiEvent(e)) return;
    if (e.isTrusted === false) return;
    const el = getEventTargetEl(e);
    if (!el) return;
    if (el.tagName === 'INPUT' && ['password', 'checkbox', 'radio', 'file', 'range', 'button', 'submit'].includes(el.type)) return;
    if (!('value' in el) && !el.isContentEditable) return;
    if (pendingInputTarget && pendingInputTarget !== el) {
      flushPendingInput();
    }
    pendingInputTarget = el;
    clearTimeout(inputDebounceTimer);
    inputDebounceTimer = setTimeout(() => {
      inputDebounceTimer = null;
      const target = pendingInputTarget;
      pendingInputTarget = null;
      commitInputStep(target);
    }, 200);
  }

  function onRecorderChange(e) {
    if (!recorderActive || replayingNow || pickerActive || isOwnUiEvent(e)) return;
    if (e.isTrusted === false) return;
    const el = getEventTargetEl(e);
    if (!el) return;
    if (el.tagName === 'SELECT') {
      flushPendingInput();
      const candidates = buildCandidateSelectors(el);
      const selOpt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      pushRecordedStep({
        type: 'select',
        selectors: candidates.slice(0, 3),
        value: selOpt ? (selOpt.textContent || selOpt.value || '').trim() : String(el.value || ''),
        matchMode: 'contains',
        label: `选择 ${(selOpt ? selOpt.textContent : el.value || '').trim().slice(0, 20)}`,
      });
      return;
    }
    if (el.tagName === 'INPUT' && el.type === 'checkbox') {
      flushPendingInput();
      const candidates = buildCandidateSelectors(el);
      pushRecordedStep({
        type: 'set_checkbox',
        selectors: candidates.slice(0, 3),
        checkAction: el.checked ? 'check' : 'uncheck',
        label: `${el.checked ? '勾选' : '取消勾选'}复选框`,
      });
    }
  }

  function onRecorderKeydown(e) {
    if (!recorderActive || replayingNow || pickerActive || isOwnUiEvent(e)) return;
    if (e.isTrusted === false) return;
    if (e.key !== 'Enter') return;
    const el = e.target;
    if (el && el.tagName === 'TEXTAREA') return; // 多行文本框换行不视作提交
    flushPendingInput();
    const candidates = el && el.nodeType === 1 ? buildCandidateSelectors(el) : [];
    pushRecordedStep({
      type: 'press',
      key: 'Enter',
      selectors: candidates.slice(0, 3),
      label: '按 Enter 提交',
    });
  }

  function pushRecordedStep(step) {
    recordedSteps.push(step);
    chrome.runtime.sendMessage({ type: 'bridge:recorderAddStep', step }).catch(() => {});
    renderRecorderPanel();
  }

  function formatStepSummary(s) {
    if (s.type === 'switch_tab') {
      const target = s.target !== undefined ? s.target : s.tabIndex;
      return s.label || (target === 'newest' ? t('rec.summary.newest') : (target === 'main' ? t('rec.summary.main') : t('rec.summary.tabN', { num: Number(target) + 1 || target })));
    }
    if (s.type === 'goto') return s.url || s.label || '';
    if (s.type === 'close_tab') return s.label || t('rec.summary.closeTab');
    if (s.type === 'press') return `${s.key || 'Enter'} ${s.label || ''}`.trim();
    if (s.type === 'scroll') return s.y !== undefined ? t('rec.summary.scrollY', { y: s.y }) : ((s.selectors && s.selectors[0]) || t('rec.summary.scrollBottom'));
    return s.name || s.label || s.value || (s.ms ? s.ms + 'ms' : '') || (s.selectors && s.selectors[0]) || '';
  }

  function renderRecorderPanel() {
    const shadow = ensureUiHost();
    let panel = shadow.querySelector('.bb-recorder-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.className = 'bb-panel bb-recorder-panel';
      panel.style.bottom = '16px';
      panel.style.top = 'auto';
      shadow.appendChild(panel);
    }
    const listHtml = recordedSteps.map((s, idx) => {
      const hasSel = Array.isArray(s.selectors) && s.selectors.length > 0;
      const summary = formatStepSummary(s);
      return `
      <div class="bb-item">
        <span class="bb-item-text" title="${escHtml((s.selectors || []).join(' | ') || s.url || '')}">${idx + 1}. <strong>${escHtml(stepLabel(s.type))}</strong> ${escHtml(summary)}</span>
        ${hasSel ? `<button class="bb-btn" data-rverify="${idx}" style="padding:2px 5px;font-size:11px;">${escHtml(t('picker.short.verify'))}</button>` : ''}
        <button class="bb-btn" data-redit="${idx}" style="padding:2px 5px;font-size:11px;">${escHtml(t('picker.short.edit'))}</button>
        <button class="bb-btn" data-rup="${idx}" style="padding:2px 5px;font-size:11px;" ${idx === 0 ? 'disabled' : ''}>↑</button>
        <button class="bb-btn" data-rdown="${idx}" style="padding:2px 5px;font-size:11px;" ${idx === recordedSteps.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="bb-btn" data-rdel="${idx}" style="padding:2px 5px;font-size:11px;">${escHtml(t('picker.short.del'))}</button>
      </div>
    `;
    }).join('');

    let stepEditorHtml = '';
    if (editingStepIndex >= 0 && editingStepIndex < recordedSteps.length) {
      const es = recordedSteps[editingStepIndex];
      const esSel = (Array.isArray(es.selectors) ? es.selectors[0] : es.selector) || '';
      let fieldsHtml = '';
      if (es.type === 'wait') {
        fieldsHtml = `<div class="bb-row"><label class="bb-label">等待毫秒数 (ms)</label><input class="bb-input" id="bb-se-ms" type="number" value="${Number(es.ms) || 1000}" /></div>`;
      } else if (es.type === 'goto') {
        fieldsHtml = `<div class="bb-row"><label class="bb-label">目标网址 (URL)</label><input class="bb-input" id="bb-se-url" value="${escHtml(es.url || '')}" /></div>`;
      } else if (es.type === 'switch_tab') {
        const curTarget = String(es.target !== undefined ? es.target : (es.tabIndex !== undefined ? es.tabIndex : 'newest'));
        fieldsHtml = `
          <div class="bb-row">
            <label class="bb-label">目标标签页</label>
            <select class="bb-select" id="bb-se-target">
              <option value="newest" ${curTarget === 'newest' ? 'selected' : ''}>最新打开的标签页 (newest)</option>
              <option value="main" ${curTarget === 'main' ? 'selected' : ''}>主标签页 (main)</option>
              <option value="previous" ${curTarget === 'previous' ? 'selected' : ''}>上一个标签页 (previous)</option>
              ${/^\d+$/.test(curTarget) ? `<option value="${curTarget}" selected>索引 #${Number(curTarget) + 1} (${curTarget})</option>` : ''}
            </select>
          </div>`;
      } else if (es.type === 'close_tab') {
        fieldsHtml = `<div class="bb-hint">关闭当前子标签页并自动切回上一个标签页。</div>`;
      } else if (es.type === 'scroll') {
        fieldsHtml = `
          <div class="bb-row"><label class="bb-label">滚动像素 y（留空滚到底部）</label><input class="bb-input" id="bb-se-y" type="number" value="${es.y ?? ''}" /></div>
          <div class="bb-row"><label class="bb-label">或滚动到元素（可选 CSS / XPath）</label><input class="bb-input" id="bb-se-sel" value="${escHtml(esSel)}" style="font-family:monospace;font-size:11px;" /></div>`;
      } else {
        const libOptions = cachedElements.map(el =>
          `<option value="${escHtml(el.id)}" ${es.elementId === el.id ? 'selected' : ''}>${escHtml(el.name)} (${escHtml(el.domain || '')})</option>`
        ).join('');
        fieldsHtml = `
          ${es.type === 'input' ? `<div class="bb-row"><label class="bb-label">输入内容</label><input class="bb-input" id="bb-se-val" value="${escHtml(es.value || '')}" /></div>` : ''}
          ${es.type === 'press' ? `<div class="bb-row"><label class="bb-label">按键名</label><input class="bb-input" id="bb-se-key" value="${escHtml(es.key || 'Enter')}" /></div>` : ''}
          ${es.type === 'wait_for' ? `<div class="bb-row"><label class="bb-label">等待超时 (ms)</label><input class="bb-input" id="bb-se-timeout" type="number" value="${Number(es.timeoutMs) || 8000}" /></div>` : ''}
          ${es.type === 'extract' ? `<div class="bb-row"><label class="bb-label">字段名</label><input class="bb-input" id="bb-se-name" value="${escHtml(es.name || '')}" /></div>` : ''}
          <div class="bb-row">
            <label class="bb-label">选择已有元素（或点下方重新捕获）</label>
            <select class="bb-select" id="bb-se-el">
              <option value="">— 手动定位 —</option>
              ${libOptions}
            </select>
          </div>
          <div class="bb-row">
            <label class="bb-label">主选择器（支持 CSS 或 XPath）</label>
            <div style="display:flex;gap:4px;">
              <input class="bb-input" id="bb-se-sel" value="${escHtml(esSel)}" style="font-family:monospace;font-size:11px;flex:1;" />
              <button class="bb-btn" id="bb-se-repick" type="button" style="white-space:nowrap;">重捕</button>
            </div>
          </div>`;
      }
      stepEditorHtml = `
        <div class="bb-list" style="background:#f8fafc;padding:8px;border-radius:6px;border:1px solid #cbd5e1;">
          <div class="bb-label">${escHtml(t('rec.edit.title', { num: editingStepIndex + 1, label: stepLabel(es.type) }))}</div>
          ${fieldsHtml}
          <div class="bb-btns">
            <button class="bb-btn primary" id="bb-se-save">${escHtml(t('rec.edit.save'))}</button>
            <button class="bb-btn" id="bb-se-cancel">${escHtml(t('rec.edit.cancel'))}</button>
          </div>
        </div>
      `;
    }

    const hasCrossPageSteps = recordedSteps.some(s => ['switch_tab', 'goto', 'close_tab'].includes(s.type));

    panel.innerHTML = `
      <div class="bb-head">
        <div class="bb-title">
          <span class="bb-dot ${recorderActive ? 'rec' : ''}" style="${recorderActive ? '' : 'background:#94a3b8;'}"></span>
          ${recorderActive ? `正在录制 (${recordedSteps.length} 步)` : `已停止录制 (${recordedSteps.length} 步)`}
        </div>
        <div style="display:flex;gap:4px;">
          <button class="bb-btn ${recorderActive ? 'danger' : 'primary'}" id="bb-rec-toggle">${recorderActive ? '停止录制' : '继续录制'}</button>
          <button class="bb-btn" id="bb-rec-close" title="关闭录制浮层">×</button>
        </div>
      </div>
      <div class="bb-row">
        <input class="bb-input" id="bb-rec-name" value="${escHtml(recorderRuleName || `录制 ${location.hostname}`)}" placeholder="规则名称" />
      </div>
      <div id="bb-rec-list" style="max-height:170px;overflow:auto;">${listHtml || '<div class="bb-hint">直接操作即可自动录点击/输入/回车/切换标签页（密码框不录）</div>'}</div>
      ${stepEditorHtml}
      <div class="bb-btns">
        <button class="bb-btn primary" id="bb-rec-extract">+ 捕获提取</button>
        <button class="bb-btn" id="bb-rec-waitfor">+ 等元素</button>
        <button class="bb-btn" id="bb-rec-wait">+ 等1秒</button>
        <button class="bb-btn" id="bb-rec-scroll">+ 滚到底</button>
      </div>
      <div class="bb-btns">
        <button class="bb-btn" id="bb-rec-run">${hasCrossPageSteps ? '后台跨页试跑' : '当前页试跑'}</button>
        <button class="bb-btn primary" id="bb-rec-save">保存到工作台</button>
        <button class="bb-btn" id="bb-rec-copy">复制 JSON</button>
      </div>
      <div class="bb-hint" id="bb-rec-msg"></div>
      <div class="bb-preview" id="bb-rec-output" style="display:none;margin-top:6px;"></div>
    `;

    const recNameEl = panel.querySelector('#bb-rec-name');
    recNameEl.addEventListener('input', () => { recorderRuleName = recNameEl.value; });
    const recListEl = panel.querySelector('#bb-rec-list');
    if (recListEl) recListEl.scrollTop = recListEl.scrollHeight;

    const syncSteps = () => {
      chrome.runtime.sendMessage({ type: 'bridge:recorderUpdateSteps', steps: recordedSteps }).catch(() => {});
      renderRecorderPanel();
    };

    panel.querySelectorAll('[data-rverify]').forEach(btn => {
      btn.addEventListener('click', () => {
        const s = recordedSteps[Number(btn.getAttribute('data-rverify'))];
        const hit = highlightMatches(s.selectors || []);
        panel.querySelector('#bb-rec-msg').textContent = hit.elements.length
          ? `步骤目标校验通过：命中 ${hit.matchedCount} 个（${hit.usedSelector}）`
          : '当前页面未命中该步骤选择器';
      });
    });

    panel.querySelectorAll('[data-redit]').forEach(btn => {
      btn.addEventListener('click', () => {
        editingStepIndex = Number(btn.getAttribute('data-redit'));
        renderRecorderPanel();
      });
    });

    panel.querySelectorAll('[data-rup]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = Number(btn.getAttribute('data-rup'));
        if (i > 0) {
          [recordedSteps[i - 1], recordedSteps[i]] = [recordedSteps[i], recordedSteps[i - 1]];
          editingStepIndex = -1;
          syncSteps();
        }
      });
    });

    panel.querySelectorAll('[data-rdown]').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = Number(btn.getAttribute('data-rdown'));
        if (i < recordedSteps.length - 1) {
          [recordedSteps[i + 1], recordedSteps[i]] = [recordedSteps[i], recordedSteps[i + 1]];
          editingStepIndex = -1;
          syncSteps();
        }
      });
    });

    panel.querySelectorAll('[data-rdel]').forEach(btn => {
      btn.addEventListener('click', () => {
        recordedSteps.splice(Number(btn.getAttribute('data-rdel')), 1);
        editingStepIndex = -1;
        syncSteps();
      });
    });

    const saveStepBtn = panel.querySelector('#bb-se-save');
    if (saveStepBtn) {
      const seElSelect = panel.querySelector('#bb-se-el');
      const seSelInput = panel.querySelector('#bb-se-sel');
      if (seElSelect && seSelInput) {
        seElSelect.addEventListener('change', () => {
          const picked = cachedElements.find(x => x.id === seElSelect.value);
          if (picked && Array.isArray(picked.selectors) && picked.selectors[0]) {
            seSelInput.value = picked.selectors[0];
          }
        });
      }
      const seRepickBtn = panel.querySelector('#bb-se-repick');
      if (seRepickBtn) {
        seRepickBtn.addEventListener('click', () => {
          const idxNow = editingStepIndex;
          startPicker((fieldObj) => {
            if (idxNow >= 0 && idxNow < recordedSteps.length) {
              recordedSteps[idxNow].selectors = fieldObj.selectors || [];
              delete recordedSteps[idxNow].elementId;
              syncSteps();
            }
          });
        });
      }
      saveStepBtn.addEventListener('click', () => {
        const es = recordedSteps[editingStepIndex];
        if (es.type === 'wait') {
          es.ms = Number(panel.querySelector('#bb-se-ms').value) || 1000;
        } else if (es.type === 'goto') {
          es.url = (panel.querySelector('#bb-se-url').value || '').trim();
        } else if (es.type === 'switch_tab') {
          const tv = panel.querySelector('#bb-se-target').value;
          es.target = /^\d+$/.test(tv) ? Number(tv) : tv;
        } else if (es.type === 'scroll') {
          const yRaw = panel.querySelector('#bb-se-y').value.trim();
          if (yRaw === '') delete es.y;
          else es.y = Number(yRaw);
          const selRaw = panel.querySelector('#bb-se-sel').value.trim();
          es.selectors = selRaw ? [selRaw] : [];
        } else if (es.type !== 'close_tab') {
          const valEl = panel.querySelector('#bb-se-val');
          if (valEl) es.value = valEl.value;
          const keyEl = panel.querySelector('#bb-se-key');
          if (keyEl) es.key = keyEl.value.trim() || 'Enter';
          const timeoutEl = panel.querySelector('#bb-se-timeout');
          if (timeoutEl) es.timeoutMs = Number(timeoutEl.value) || 8000;
          const nameEl = panel.querySelector('#bb-se-name');
          if (nameEl) es.name = nameEl.value.trim() || es.name;
          if (seElSelect && seElSelect.value) {
            es.elementId = seElSelect.value;
            const picked = cachedElements.find(x => x.id === seElSelect.value);
            if (picked && Array.isArray(picked.selectors) && picked.selectors.length) {
              es.selectors = [...picked.selectors];
            }
          } else {
            delete es.elementId;
          }
          const selsEl = panel.querySelector('#bb-se-sel');
          if (selsEl && !es.elementId) {
            const v = selsEl.value.trim();
            const rest = Array.isArray(es.selectors) ? es.selectors.slice(1).filter(x => x !== v) : [];
            es.selectors = v ? [v, ...rest.slice(0, 2)] : [];
          }
        }
        editingStepIndex = -1;
        syncSteps();
      });
      panel.querySelector('#bb-se-cancel').addEventListener('click', () => {
        editingStepIndex = -1;
        renderRecorderPanel();
      });
    }

    panel.querySelector('#bb-rec-wait').addEventListener('click', () => {
      pushRecordedStep({ type: 'wait', ms: 1000 });
    });

    panel.querySelector('#bb-rec-scroll').addEventListener('click', () => {
      pushRecordedStep({ type: 'scroll', label: '滚动到底部' });
    });

    panel.querySelector('#bb-rec-waitfor').addEventListener('click', () => {
      startPicker((fieldObj) => {
        pushRecordedStep({
          type: 'wait_for',
          selectors: fieldObj.selectors || [],
          timeoutMs: 10000,
          label: `等待 ${fieldObj.name || '元素'}`,
        });
      });
    });

    panel.querySelector('#bb-rec-extract').addEventListener('click', () => {
      startPicker((fieldObj) => {
        pushRecordedStep({
          type: 'extract',
          name: fieldObj.name || 'field_1',
          mode: fieldObj.mode || 'text',
          ...(fieldObj.attr ? { attr: fieldObj.attr } : {}),
          ...(fieldObj.multiple ? { multiple: true } : {}),
          selectors: Array.isArray(fieldObj.selectors) ? fieldObj.selectors : (fieldObj.selector ? [fieldObj.selector] : []),
          ...(fieldObj.attrRules ? { attrRules: fieldObj.attrRules } : {}),
          label: `提取 ${fieldObj.name || '元素'}`,
        });
      });
    });

    panel.querySelector('#bb-rec-run').addEventListener('click', async () => {
      const msgEl = panel.querySelector('#bb-rec-msg');
      const outEl = panel.querySelector('#bb-rec-output');
      flushPendingInput();
      if (!recordedSteps.length) {
        msgEl.textContent = '暂无步骤可试跑，请先在页面操作或添加提取步骤';
        return;
      }
      replayingNow = true;
      const wasActive = recorderActive;
      recorderActive = false;
      const stepsSnapshot = JSON.parse(JSON.stringify(recordedSteps));
      if (wasActive) {
        chrome.runtime.sendMessage({ type: 'bridge:setRecorderActive', active: false }).catch(() => {});
      }
      try {
        let res;
        if (hasCrossPageSteps) {
          msgEl.textContent = '检测到跨页/多标签页步骤，正在后台静默打开起始页完整试跑…';
          const bgResp = await chrome.runtime.sendMessage({
            type: 'bridge:runLocalRule',
            rule: {
              kind: 'replay',
              payload: {
                url: recordStartUrl || location.href,
                waitMs: 800,
                steps: stepsSnapshot,
              },
            },
          });
          res = (bgResp && bgResp.result) || { ok: false, error: (bgResp && bgResp.error) || '后台试跑失败' };
        } else {
          msgEl.textContent = '正在当前页按序回放录制步骤（已自动屏蔽录制防止重复）…';
          res = await runReplay({ steps: stepsSnapshot, waitMs: 200 }, 30000);
        }
        outEl.style.display = 'block';
        outEl.textContent = JSON.stringify(res.ok ? res.data : res, null, 2);
        msgEl.textContent = res.ok
          ? `试跑成功：已执行 ${res.data.stepsExecuted} 步（未产生重复录制）`
          : `试跑失败：${res.error || '未知错误'}`;
      } finally {
        await sleep(300);
        replayingNow = false;
        recorderActive = false;
        const toggleBtn = panel.querySelector('#bb-rec-toggle');
        if (toggleBtn) {
          toggleBtn.textContent = '继续录制';
          toggleBtn.className = 'bb-btn primary';
        }
        const titleEl = panel.querySelector('.bb-title');
        if (titleEl) {
          titleEl.innerHTML = `<span class="bb-dot" style="background:#94a3b8;"></span>已停止录制 (${recordedSteps.length} 步)`;
        }
      }
    });

    panel.querySelector('#bb-rec-copy').addEventListener('click', async () => {
      const payload = {
        url: recordStartUrl || location.href,
        waitMs: 1000,
        steps: recordedSteps,
      };
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      panel.querySelector('#bb-rec-msg').textContent = '已复制回放 JSON，可直接传给 BridgeClient.replay()';
    });

    panel.querySelector('#bb-rec-save').addEventListener('click', async () => {
      const rName = (recNameEl.value || '').trim() || `录制 ${location.hostname} (${recordedSteps.length}步)`;
      const startUrl = recordStartUrl || location.href;
      const stepsToSave = recordedSteps.length && ['open_page', 'attach_page'].includes(recordedSteps[0].type)
        ? recordedSteps
        : [{ type: 'open_page', url: startUrl }, ...recordedSteps];
      const rule = {
        id: 'flow_' + Date.now(),
        kind: 'replay',
        name: rName,
        url: startUrl,
        createdAt: new Date().toISOString(),
        payload: {
          waitMs: 500,
          steps: stepsToSave,
        },
      };
      const resp = await chrome.runtime.sendMessage({ type: 'bridge:saveRule', rule });
      panel.querySelector('#bb-rec-msg').textContent = resp && resp.syncedToServer
        ? '已保存并同步到可视化工作台（http://127.0.0.1:18765/）'
        : '已保存到插件本地（待本地服务在线后可同步至工作台）';
    });

    panel.querySelector('#bb-rec-toggle').addEventListener('click', () => {
      flushPendingInput();
      recorderActive = !recorderActive;
      chrome.runtime.sendMessage({ type: 'bridge:setRecorderActive', active: recorderActive }).catch(() => {});
      renderRecorderPanel();
    });

    panel.querySelector('#bb-rec-close').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'bridge:stopRecorder' }).catch(() => {});
      stopRecorder();
    });
  }

  function startRecorder(recState) {
    recorderActive = recState && typeof recState.active === 'boolean' ? recState.active : true;
    recorderPanelOpen = true;
    recordedSteps = Array.isArray(recState?.steps) ? [...recState.steps] : [];
    recordStartUrl = recState?.startUrl || location.href;
    window.removeEventListener('click', onRecorderClick, true);
    window.removeEventListener('input', onRecorderInput, true);
    window.removeEventListener('change', onRecorderChange, true);
    window.removeEventListener('keydown', onRecorderKeydown, true);
    window.addEventListener('click', onRecorderClick, true);
    window.addEventListener('input', onRecorderInput, true);
    window.addEventListener('change', onRecorderChange, true);
    window.addEventListener('keydown', onRecorderKeydown, true);
    renderRecorderPanel();
    // 异步拉取后端独立元素库，供录制步骤编辑时直接选用已有元素
    chrome.runtime.sendMessage({ type: 'bridge:listElements' }).then(resp => {
      if (resp && resp.ok && Array.isArray(resp.elements)) {
        cachedElements = resp.elements;
        if (editingStepIndex >= 0 && recorderPanelOpen) renderRecorderPanel();
      }
    }).catch(() => {});
  }

  function stopRecorder() {
    flushPendingInput();
    recorderActive = false;
    recorderPanelOpen = false;
    clearVerifyBoxes();
    window.removeEventListener('click', onRecorderClick, true);
    window.removeEventListener('input', onRecorderInput, true);
    window.removeEventListener('change', onRecorderChange, true);
    window.removeEventListener('keydown', onRecorderKeydown, true);
    if (!pickerActive) {
      clearUiHost();
    } else if (uiShadow) {
      uiShadow.querySelectorAll('.bb-recorder-panel').forEach(n => n.remove());
    }
  }

  // ============================================================
  // 监听来自 background.js 的指令（支持按 frameId 定向执行 + 旧顶层兼容路径）
  // ============================================================

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message && message.type;
    if (type === 'bridge:cancelTask') {
      if (message.taskId) {
        cancelledTaskIds.add(String(message.taskId));
        if (cancelledTaskIds.size > 100) {
          const first = cancelledTaskIds.values().next().value;
          cancelledTaskIds.delete(first);
        }
      }
      sendResponse({ ok: true, docGen: DOC_GEN });
      return false;
    }

    const frameScoped = Boolean(message && message.frameScoped);
    // 定向 Frame 消息：所有 frame 均可响应（由 background 按 chrome.tabs.sendMessage(tabId, msg, { frameId }) 精准投递，绝不广播）
    if (type === 'bridge:probeLocator') {
      const sels = Array.isArray(message.selectors) ? message.selectors : (message.selector ? [message.selector] : []);
      const hit = findByCandidates(sels, message.attrRules || null, { frameScoped: true });
      sendResponse({
        ok: true,
        matchedCount: hit.matchedCount,
        usedSelector: hit.usedSelector,
        candidates: hit.candidates || [],
        samples: summarizeCandidateNodes(hit.elements, 3),
        framePath: hit.framePath,
        docGen: DOC_GEN,
        url: String(location.href || ''),
        isTop: IS_TOP_FRAME,
      });
      return false;
    }

    // 未声明 frameScoped 的旧路径消息（含 Picker/Recorder 顶层 UI）仅在顶层文档响应，防止主子 Frame 重复执行
    if (!frameScoped && !IS_TOP_FRAME) {
      return false;
    }

    const execOpts = {
      frameScoped,
      taskId: String(message.taskId || ''),
      deadlineAt: Number(message.deadlineAt) || 0,
    };

    if (type === 'bridge:runExtract') {
      runExtract(message.payload || {}, Number(message.timeoutMs) || 30000, execOpts)
        .then(sendResponse)
        .catch(err => sendResponse({ ok: false, errorCode: 'EXECUTION_ERROR', error: String(err) }));
      return true;
    }
    if (type === 'bridge:runReplay') {
      runReplay(message.payload || {}, Number(message.timeoutMs) || 30000)
        .then(sendResponse)
        .catch(err => sendResponse({ ok: false, errorCode: 'EXECUTION_ERROR', error: String(err) }));
      return true;
    }
    if (type === 'bridge:runReplayStep') {
      runReplayStep(message.step || {}, Number(message.stepIndex) || 0, Number(message.timeoutMs) || 15000, execOpts)
        .then(res => sendResponse({ ...res, framePath: res?.framePath || computeFramePath(), docGen: DOC_GEN }))
        .catch(err => sendResponse({ ok: false, errorCode: 'EXECUTION_ERROR', error: String(err), framePath: computeFramePath(), docGen: DOC_GEN }));
      return true;
    }
    if (type === 'bridge:checkCondition') {
      let el = null;
      let usedSelector = '';
      let matchedCount = 0;
      let stale = false;
      if (message.elementHandleId) {
        el = resolveElementHandle(message.elementHandleId);
        if (el) {
          usedSelector = `WebElement(${message.elementHandleId})`;
          matchedCount = 1;
        } else {
          stale = true;
        }
      } else {
        const sels = Array.isArray(message.selectors) ? message.selectors : (message.selector ? [message.selector] : []);
        const hit = findByCandidates(sels, message.attrRules || null, { frameScoped });
        el = hit.elements[0] || null;
        usedSelector = hit.usedSelector || '';
        matchedCount = hit.elements.length;
      }
      const text = el ? (el.innerText || el.textContent || '').trim() : '';
      const visible = Boolean(el && isNodeVisible(el));
      const checked = el ? isNodeChecked(el) : false;
      const disabled = el ? isNodeDisabled(el) : true;
      const containsText = String(message.containsText || '').trim();
      const matched = Boolean(el) && (!containsText || text.includes(containsText));
      sendResponse({
        ok: true,
        exists: Boolean(el),
        visible,
        checked,
        matched,
        disabled,
        stale,
        matchedCount,
        text: text.slice(0, 4000),
        usedSelector,
      });
      return false;
    }
    if (type === 'bridge:openPicker') {
      startPicker(null, { sessionId: message.sessionId || '' });
      sendResponse({ ok: true });
      return false;
    }
    if (type === 'bridge:startPickerSession') {
      const sid = String(message.sessionId || '');
      if (message.mode === 'single') {
        startPicker(
          (elementObj) => {
            chrome.runtime.sendMessage({
              type: 'bridge:pickerDone',
              sessionId: sid,
              ok: true,
              element: elementObj,
            }).catch(() => {});
          },
          {
            sessionId: sid,
            onCancel: () => {
              chrome.runtime.sendMessage({
                type: 'bridge:pickerDone',
                sessionId: sid,
                ok: false,
                errorCode: 'CANCELLED',
                error: '用户取消了元素捕获',
              }).catch(() => {});
            },
            defaultName: message.elementName || '',
          }
        );
      } else {
        startPicker(null, { sessionId: sid, defaultName: message.elementName || '' });
      }
      sendResponse({ ok: true });
      return false;
    }
    if (type === 'bridge:stopPickerSilent') {
      stopPicker({ notifyCancel: false });
      sendResponse({ ok: true });
      return false;
    }
    if (type === 'bridge:pickSingleElement') {
      startPicker(
        (elementObj) => {
          sendResponse({ ok: true, element: elementObj });
        },
        {
          onCancel: () => {
            sendResponse({ ok: false, errorCode: 'CANCELLED', error: '用户取消了元素捕获' });
          },
          defaultName: message.elementName || '',
        }
      );
      return true;
    }
    if (type === 'bridge:highlightElement') {
      const sels = Array.isArray(message.selectors) ? message.selectors : [];
      const persist = message.persist !== undefined ? Boolean(message.persist) : false;
      const hit = highlightMatches(sels, message.attrRules || null, { persist, scroll: true, pulse: true, showToast: true });
      const sampleText = hit.elements[0] ? (hit.elements[0].innerText || hit.elements[0].textContent || '').trim().slice(0, 120) : '';
      sendResponse({
        ok: hit.elements.length > 0,
        matchedCount: hit.matchedCount,
        visibleCount: hit.visibleCount || 0,
        hiddenCount: hit.hiddenCount || 0,
        usedSelector: hit.usedSelector,
        sampleText,
      });
      return false;
    }
    if (type === 'bridge:clearHighlight') {
      clearVerifyBoxes();
      clearPickerHoverBox();
      sendResponse({ ok: true });
      return false;
    }
    if (type === 'bridge:editElement') {
      startEditExistingElement(
        message.element || {},
        (elementObj) => {
          sendResponse({ ok: true, element: elementObj });
        },
        {
          onCancel: () => {
            sendResponse({ ok: false, errorCode: 'CANCELLED', error: '已取消网页可视化编辑' });
          },
        }
      );
      return true;
    }
    if (type === 'bridge:resumeRecorder') {
      startRecorder(message.recordingState);
      sendResponse({ ok: true });
      return false;
    }
    if (type === 'bridge:syncRecorder') {
      const st = message.recordingState;
      if (!st || (!st.panelOpen && !st.active)) {
        stopRecorder();
      } else {
        startRecorder(st);
      }
      sendResponse({ ok: true });
      return false;
    }
    if (type === 'bridge:closeRecorder') {
      stopRecorder();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
