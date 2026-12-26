/**
 * Browser Bridge 前端指令注册表适配层（从服务端 /bridge/registry 动态同步，离线回退本地核心定义）。
 * 让编辑器、校验器和提示文案共享同一份版本化指令元模型。
 */
import { api } from './state.js';

const FALLBACK_REGISTRY = {
  protocolVersion: 2,
  commands: {
    click: {
      type: 'click',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['navigation', 'element_changed', 'download_started'],
      doc: '定位唯一目标元素并触发鼠标点击；多候选命中时拒绝点击并返回候选诊断。',
    },
    input: {
      type: 'input',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['element_changed'],
      doc: '向唯一输入框写入文本，兼容 React/Vue 受控组件并支持逐字输入。',
    },
    extract: {
      type: 'extract',
      schemaVersion: 1,
      executor: 'hybrid',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'single_value',
      postconditions: [],
      doc: '读取页面元素文本、属性、表格、列表或图表数据并写入流程变量。',
    },
    wait_for: {
      type: 'wait_for',
      schemaVersion: 1,
      executor: 'content',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'collection',
      postconditions: ['element_present'],
      doc: '在统一截止时间与取消令牌约束下轮询等待目标元素出现/可见/可交互。',
    },
    wait_hidden: {
      type: 'wait_hidden',
      schemaVersion: 1,
      executor: 'content',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'collection',
      postconditions: [],
      doc: '等待目标元素从页面移除或变为不可见，支持先短暂等待出现再等消失。',
    },
    select: {
      type: 'select',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['element_changed'],
      doc: '兼容原生 <select> 与 AntD/Element 自定义下拉框选择。',
    },
    date: {
      type: 'date',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['element_changed'],
      doc: '填写日期/区间日期或点击快捷时间预设。',
    },
    hover: {
      type: 'hover',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: [],
      doc: '派发鼠标悬停事件至目标元素中心坐标。',
    },
    press: {
      type: 'press',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['navigation', 'element_changed'],
      doc: '向目标元素或当前页面焦点发送键盘按键。',
    },
    set_checkbox: {
      type: 'set_checkbox',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['element_changed'],
      doc: '设置复选框或开关状态，并在操作后回读确认状态。',
    },
    drag_drop: {
      type: 'drag_drop',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['element_changed'],
      doc: '拖拽源元素至目标元素或指定像素偏移位置。',
    },
    upload_file: {
      type: 'upload_file',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['element_changed'],
      doc: '向文件上传控件安全注入本地或上传的单个/多个文件。',
    },
    scroll: {
      type: 'scroll',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: [],
      doc: '滚动页面窗口、内部滚动容器，或滚动至目标元素可见。',
    },
    set_attribute: {
      type: 'set_attribute',
      schemaVersion: 1,
      executor: 'content',
      effects: ['page_interaction'],
      retry: { safeByDefault: false },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: ['element_changed'],
      doc: '设置或移除元素属性，自动同步常用表单 DOM 属性并拦截危险脚本属性。',
    },
    get_bounding: {
      type: 'get_bounding',
      schemaVersion: 1,
      executor: 'content',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: [],
      doc: '获取元素在视口与文档中的坐标、中心点、宽高与可见状态。',
    },
    for_each: {
      type: 'for_each',
      schemaVersion: 1,
      executor: 'hybrid',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'collection',
      postconditions: [],
      doc: '批量提取列表/卡片多字段数据，支持点击翻页、滚动加载、去重与部分结果保留。',
    },
    get_element: {
      type: 'get_element',
      schemaVersion: 1,
      executor: 'content',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: [],
      doc: '获取单个动态网页元素对象 (WebElement) 供后续步骤复用。',
    },
    get_elements: {
      type: 'get_elements',
      schemaVersion: 1,
      executor: 'content',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'collection',
      postconditions: [],
      doc: '获取相似元素对象列表或批量提取文本/属性，支持起止索引切片。',
    },
    get_related_element: {
      type: 'get_related_element',
      schemaVersion: 1,
      executor: 'content',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'single_action',
      postconditions: [],
      doc: '基于基准元素获取父元素、子元素、兄弟元素、最近祖先或 Shadow 宿主。',
    },
    loop_elements: {
      type: 'loop_elements',
      schemaVersion: 1,
      executor: 'hybrid',
      effects: ['control_flow'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: 'collection',
      postconditions: [],
      doc: '遍历相似元素列表并在循环体中逐项执行操作，支持跨页重绑定。',
    },
    screenshot: {
      type: 'screenshot',
      schemaVersion: 1,
      executor: 'background',
      effects: ['read_only'],
      retry: { safeByDefault: true },
      cancellation: 'cooperative',
      locatorPolicy: null,
      postconditions: [],
      doc: '截取当前可见网页或指定目标元素，支持保存为本地文件。',
    },
  },
};

let registryCache = FALLBACK_REGISTRY;

export async function loadStepRegistry() {
  try {
    const resp = await api('GET', '/bridge/registry');
    if (resp && resp.ok && resp.commands) {
      registryCache = {
        protocolVersion: resp.protocolVersion || 2,
        commands: resp.commands,
      };
    }
  } catch {
    // 离线或未输入 Token 时静默保留本地回退定义
  }
  return registryCache;
}

export function getStepSpec(type) {
  return (registryCache && registryCache.commands && registryCache.commands[type]) || null;
}

export function getAllStepSpecs() {
  return (registryCache && registryCache.commands) || {};
}

export function describeStepCapabilityBadge(type) {
  const spec = getStepSpec(type);
  if (!spec) return '';
  const parts = [];
  if (spec.locatorPolicy) {
    const polMap = {
      single_action: '单元素唯一',
      single_value: '单值读取',
      collection: '集合采集',
    };
    parts.push(polMap[spec.locatorPolicy] || spec.locatorPolicy);
  }
  if (spec.retry && spec.retry.safeByDefault === false) {
    parts.push('非幂等(防盲重试)');
  } else if (spec.retry && spec.retry.safeByDefault === true) {
    parts.push('只读可重试');
  }
  if (spec.executor) {
    parts.push(spec.executor === 'content' ? '页面端' : spec.executor === 'background' ? '扩展端' : '双端协同');
  }
  return parts.join(' · ');
}
