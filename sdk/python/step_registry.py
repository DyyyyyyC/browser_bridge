"""Browser Bridge 版本化指令注册表（Step Registry）与 Schema 校验器。

目标：
1. 单一数据源定义指令的类型、输入/输出、schemaVersion、执行端、权限、副作用、重试/取消能力、编辑器控件与文档。
2. 完整保留旧版 v1 流程 JSON（`type` / `selector` / `selectors` / `attrRules`）向后兼容。
3. 对声明了更高 `schemaVersion` 或未知新版本字段的步骤明确报错（绝不静默忽略）。
4. 自动为步骤分配稳定 `stepId`（保留已有值），便于全链路执行诊断追踪。
"""
from __future__ import annotations

import secrets
from typing import Any, Dict, List, Optional, Tuple

REGISTRY_PROTOCOL_VERSION = 2

# 所有步骤通用的元数据与控制字段（不视为未知字段）
COMMON_STEP_FIELDS = frozenset(
    {
        "type",
        "stepId",
        "id",
        "label",
        "disabled",
        "schemaVersion",
        "protocolVersion",
        "browserVar",
        "frameId",
        "frameUrl",
        "frameName",
        "framePath",
        "frameSelector",
        "delayAfterMs",
        "delayBeforeMs",
        "continueOnError",
        "errorHandling",
        "retryCount",
        "retryIntervalSec",
        "allowUnsafeRetry",
        "timeoutMs",
        "postconditions",
        "locatorPolicy",
        "elementId",
        "elementSource",
        "elementVar",
        "parentVar",
        "selector",
        "selectors",
        "attrRules",
        "locator",
    }
)


def _core_command(
    cmd_type: str,
    *,
    category: str,
    title_zh: str,
    title_en: str,
    schema_version: int = 1,
    executor: str = "content",
    inputs: Optional[Dict[str, Any]] = None,
    outputs: Optional[Dict[str, Any]] = None,
    permissions: Optional[List[str]] = None,
    effects: Optional[List[str]] = None,
    safe_retry_by_default: bool = False,
    cancellation: str = "cooperative",
    locator_policy: Optional[str] = None,
    postconditions: Optional[List[str]] = None,
    doc: str = "",
) -> Dict[str, Any]:
    return {
        "protocolVersion": REGISTRY_PROTOCOL_VERSION,
        "type": cmd_type,
        "schemaVersion": schema_version,
        "category": category,
        "title": {"zh-CN": title_zh, "en": title_en},
        "executor": executor,  # content | background | hybrid
        "inputs": inputs or {},
        "outputs": outputs or {},
        "permissions": list(permissions or []),
        "effects": list(effects or []),
        "retry": {"safeByDefault": bool(safe_retry_by_default)},
        "cancellation": cancellation,  # cooperative | immediate | none
        "locatorPolicy": locator_policy,
        "postconditions": list(postconditions or []),
        "doc": doc,
    }


# 阶段 4 首批深度迁移的高频核心指令（click / input / extract / wait_for）+ 全量内建指令目录
STEP_REGISTRY: Dict[str, Dict[str, Any]] = {
    "click": _core_command(
        "click",
        category="interaction",
        title_zh="点击元素",
        title_en="Click Element",
        schema_version=1,
        executor="content",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "目标元素"},
            "clickType": {
                "type": "enum",
                "values": ["single", "double", "right"],
                "default": "single",
                "control": "select",
                "label": "点击方式",
            },
            "modifiers": {"type": "string", "required": False, "control": "text", "label": "组合键"},
            "postcondition": {"type": "enum", "values": ["", "navigation", "element_changed", "download_started", "new_tab"], "default": "", "control": "select", "label": "后置条件"},
        },
        outputs={"navigated": {"type": "boolean"}, "postcondition": {"type": "string"}},
        permissions=["tabs", "scripting"],
        effects=["page_interaction"],
        safe_retry_by_default=False,
        cancellation="cooperative",
        locator_policy="single_action",
        postconditions=["navigation", "element_changed", "download_started"],
        doc="定位唯一目标元素并触发鼠标点击；多候选命中时拒绝点击并返回候选诊断。",
    ),
    "input": _core_command(
        "input",
        category="interaction",
        title_zh="填写输入框",
        title_en="Input Text",
        schema_version=1,
        executor="content",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "输入框元素"},
            "value": {"type": "string", "required": False, "control": "var_input", "label": "输入内容"},
            "inputMode": {
                "type": "enum",
                "values": ["replace", "append"],
                "default": "replace",
                "control": "select",
                "label": "输入模式",
            },
            "typeDelayMs": {"type": "number", "min": 0, "max": 300, "control": "number", "label": "逐字间隔(ms)"},
            "pressEnter": {"type": "boolean", "default": False, "control": "checkbox", "label": "输入后回车"},
            "submitOnEnter": {"type": "boolean", "default": True, "control": "checkbox", "label": "回车提交"},
            "verifyValue": {"type": "boolean", "default": False, "control": "checkbox", "label": "校验输入值"},
        },
        outputs={},
        permissions=["tabs", "scripting"],
        effects=["page_interaction"],
        safe_retry_by_default=False,
        cancellation="cooperative",
        locator_policy="single_action",
        postconditions=["element_changed"],
        doc="向唯一输入框写入文本，兼容 React/Vue 受控组件并支持逐字输入。",
    ),
    "extract": _core_command(
        "extract",
        category="extract",
        title_zh="获取元素信息",
        title_en="Extract Element",
        schema_version=1,
        executor="hybrid",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "提取目标"},
            "name": {"type": "string", "required": True, "control": "text", "label": "保存至变量"},
            "mode": {
                "type": "enum",
                "values": ["text", "attr", "table", "list", "html", "chart", "value", "href", "src"],
                "default": "text",
                "control": "select",
                "label": "提取方式",
            },
            "attr": {"type": "string", "required": False, "control": "text", "label": "属性名"},
            "multiple": {"type": "boolean", "default": False, "control": "checkbox", "label": "提取全部相似项"},
            "strictSingle": {"type": "boolean", "default": False, "control": "checkbox", "label": "单值严格唯一"},
            "trim": {"type": "boolean", "default": True, "control": "checkbox", "label": "去除首尾空白"},
            "absoluteUrl": {"type": "boolean", "default": False, "control": "checkbox", "label": "转为绝对链接"},
        },
        outputs={"value": {"type": "any"}, "diagnostic": {"type": "object"}},
        permissions=["tabs", "scripting"],
        effects=["read_only"],
        safe_retry_by_default=True,
        cancellation="cooperative",
        locator_policy="single_value",
        postconditions=[],
        doc="读取页面元素文本、属性、表格、列表或图表数据并写入流程变量。",
    ),
    "wait_for": _core_command(
        "wait_for",
        category="wait",
        title_zh="等待元素出现",
        title_en="Wait For Element",
        schema_version=1,
        executor="content",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "等待元素"},
            "timeoutMs": {"type": "number", "min": 200, "max": 120000, "default": 10000, "control": "number", "label": "超时(ms)"},
            "onTimeout": {
                "type": "enum",
                "values": ["error", "continue"],
                "default": "error",
                "control": "select",
                "label": "超时策略",
            },
            "resultVar": {"type": "string", "required": False, "control": "text", "label": "结果变量"},
            "waitState": {"type": "enum", "values": ["attached", "visible", "enabled"], "default": "attached", "control": "select", "label": "等待状态"},
        },
        outputs={"result": {"type": "boolean"}, "timedOut": {"type": "boolean"}},
        permissions=["tabs", "scripting"],
        effects=["read_only"],
        safe_retry_by_default=True,
        cancellation="cooperative",
        locator_policy="collection",
        postconditions=["element_present"],
        doc="在统一截止时间与取消令牌约束下轮询等待目标元素出现。",
    ),
    "open_page": _core_command(
        "open_page",
        category="browser",
        title_zh="打开网页",
        title_en="Open Page",
        schema_version=1,
        executor="background",
        inputs={
            "url": {"type": "string", "required": True, "control": "var_input", "label": "网页地址"},
            "outputVar": {"type": "string", "required": False, "control": "text", "label": "网页对象变量"},
            "waitLoad": {"type": "boolean", "default": True, "control": "checkbox", "label": "等待加载完成"},
            "silentMode": {"type": "enum", "values": ["", "background_tab", "minimized_window", "unfocused_window"], "default": "", "control": "select", "label": "打开方式"},
        },
        outputs={"browser": {"type": "WebBrowser"}},
        permissions=["tabs"],
        effects=["navigation"],
        safe_retry_by_default=False,
        cancellation="cooperative",
        locator_policy=None,
        postconditions=["navigation"],
        doc="在新标签页或后台打开目标网址并可选返回网页对象变量。",
    ),
    "select": _core_command(
        "select",
        category="interaction",
        title_zh="设置下拉框",
        title_en="Select Option",
        schema_version=1,
        executor="content",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "下拉框元素"},
            "value": {"type": "string", "required": True, "control": "var_input", "label": "目标选项"},
            "matchMode": {"type": "enum", "values": ["contains", "exact", "value", "index", "text"], "default": "contains", "control": "select", "label": "匹配方式"},
            "optionSelector": {"type": "string", "required": False, "control": "text", "label": "自定义选项选择器"},
            "searchText": {"type": "string", "required": False, "control": "text", "label": "搜索文本"},
            "multi": {"type": "boolean", "default": False, "control": "checkbox", "label": "多选"},
        },
        outputs={},
        permissions=["tabs", "scripting"],
        effects=["page_interaction"],
        safe_retry_by_default=False,
        cancellation="cooperative",
        locator_policy="single_action",
        postconditions=["element_changed"],
        doc="兼容原生 <select> 与 Ant/Element 自定义下拉框的选项选择。",
    ),
    "date": _core_command(
        "date",
        category="interaction",
        title_zh="日期时间选择",
        title_en="Select Date",
        schema_version=1,
        executor="content",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "日期控件"},
            "value": {"type": "string", "required": False, "control": "var_input", "label": "日期时间值"},
            "preset": {"type": "string", "required": False, "control": "var_input", "label": "快捷选项文本"},
            "endValue": {"type": "string", "required": False, "control": "var_input", "label": "区间结束日期"},
        },
        outputs={},
        permissions=["tabs", "scripting"],
        effects=["page_interaction"],
        safe_retry_by_default=False,
        cancellation="cooperative",
        locator_policy="single_action",
        postconditions=["element_changed"],
        doc="向日期/时间选择器写入日期或点击快捷时间项（如昨日、近7天）。",
    ),
    "set_attribute": _core_command(
        "set_attribute",
        category="interaction",
        title_zh="设置元素属性",
        title_en="Set Element Attribute",
        schema_version=1,
        executor="content",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "目标元素"},
            "op": {"type": "enum", "values": ["set", "remove"], "default": "set", "control": "select", "label": "操作方式"},
            "attrName": {"type": "string", "required": True, "control": "text", "label": "属性名"},
            "attrValue": {"type": "string", "required": False, "control": "var_input", "label": "属性值"},
        },
        outputs={},
        permissions=["tabs", "scripting"],
        effects=["page_interaction"],
        safe_retry_by_default=False,
        cancellation="cooperative",
        locator_policy="single_action",
        postconditions=["element_changed"],
        doc="设置或移除指定 DOM 元素的属性（常用于移除 readonly/disabled 限制）。",
    ),
    "get_bounding": _core_command(
        "get_bounding",
        category="extract",
        title_zh="获取元素位置",
        title_en="Get Element Bounding",
        schema_version=1,
        executor="content",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "目标元素"},
            "name": {"type": "string", "required": True, "control": "text", "label": "保存至变量"},
        },
        outputs={"value": {"type": "object"}},
        permissions=["tabs", "scripting"],
        effects=["read_only"],
        safe_retry_by_default=True,
        cancellation="cooperative",
        locator_policy="single_action",
        postconditions=[],
        doc="获取目标元素在视口中的坐标、宽高与可见状态，存入字典变量。",
    ),
    "for_each": _core_command(
        "for_each",
        category="extract",
        title_zh="批量循环采集",
        title_en="Batch Collect Loop",
        schema_version=1,
        executor="hybrid",
        inputs={
            "locator": {"type": "locator", "required": True, "control": "element_picker", "label": "列表项元素"},
            "name": {"type": "string", "required": True, "control": "text", "label": "结果列表变量"},
            "fields": {"type": "array", "required": False, "control": "fields_editor", "label": "提取字段列"},
            "maxItems": {"type": "number", "min": 1, "max": 500, "default": 50, "control": "number", "label": "最大条数"},
            "paginationMode": {"type": "enum", "values": ["none", "click_next", "scroll_bottom"], "default": "none", "control": "select", "label": "翻页方式"},
            "nextSelector": {"type": "string", "required": False, "control": "text", "label": "下一页按钮"},
            "nextSelectors": {"type": "array", "required": False, "control": "text", "label": "下一页选择器列表"},
            "nextElementId": {"type": "string", "required": False, "control": "text", "label": "下一页元素"},
            "nextPageSelector": {"type": "string", "required": False, "control": "text", "label": "下一页按钮兼容字段"},
            "containerSelector": {"type": "string", "required": False, "control": "text", "label": "容器选择器"},
            "containerElementId": {"type": "string", "required": False, "control": "text", "label": "容器元素"},
            "maxPages": {"type": "number", "min": 1, "max": 100, "default": 1, "control": "number", "label": "最大页数"},
            "pageDelayMs": {"type": "number", "min": 0, "max": 30000, "default": 800, "control": "number", "label": "翻页间隔(ms)"},
            "dedupeBy": {"type": "string", "required": False, "control": "text", "label": "去重字段"},
            "stopOnDuplicatePage": {"type": "boolean", "default": True, "control": "checkbox", "label": "重复页自动停止"},
            "waitAfterNextMs": {"type": "number", "min": 0, "max": 30000, "default": 800, "control": "number", "label": "翻页后等待(ms)"},
            "maxEmptyPages": {"type": "number", "min": 1, "max": 10, "default": 1, "control": "number", "label": "连续空页上限"},
            "keepPartialOnError": {"type": "boolean", "default": True, "control": "checkbox", "label": "异常保留已采数据"},
        },
        outputs={"value": {"type": "array"}},
        permissions=["tabs", "scripting"],
        effects=["read_only"],
        safe_retry_by_default=True,
        cancellation="cooperative",
        locator_policy="collection",
        postconditions=[],
        doc="批量提取列表/表格数据，支持翻页、滚动、去重、重复页指纹停止与部分结果保留。",
    ),
    "wait_download": _core_command(
        "wait_download",
        category="browser",
        title_zh="等待文件下载",
        title_en="Wait Download",
        schema_version=1,
        executor="background",
        inputs={
            "name": {"type": "string", "required": False, "control": "text", "label": "保存至变量"},
            "filenameContains": {"type": "string", "required": False, "control": "var_input", "label": "文件名包含"},
            "timeoutMs": {"type": "number", "min": 1000, "max": 300000, "default": 30000, "control": "number", "label": "超时(ms)"},
        },
        outputs={"downloadStarted": {"type": "boolean"}, "downloadCompleted": {"type": "boolean"}},
        permissions=["downloads"],
        effects=["downloads"],
        safe_retry_by_default=False,
        cancellation="cooperative",
        locator_policy=None,
        postconditions=["download_started"],
        doc="等待浏览器下载文件完成并返回路径，需在扩展弹窗中开启「允许下载监控」。",
    ),
}

# 补全其余现有指令的基础元信息，保证全流程注册表完整覆盖
_OTHER_SPECS: List[Tuple[str, str, str, str, str, bool, Optional[str], List[str]]] = [
    # (type, category, zh, en, executor, safe_retry, locator_policy, effects)
    ("attach_page", "browser", "获取已打开网页", "Attach Page", "background", True, None, ["read_only"]),
    ("goto", "browser", "跳转网址", "Go To URL", "background", False, None, ["navigation"]),
    ("go_back", "browser", "网页后退", "Go Back", "background", False, None, ["navigation"]),
    ("go_forward", "browser", "网页前进", "Go Forward", "background", False, None, ["navigation"]),
    ("reload", "browser", "刷新网页", "Reload Page", "background", False, None, ["navigation"]),
    ("switch_tab", "browser", "切换标签页", "Switch Tab", "background", True, None, ["browser_state"]),
    ("close_tab", "browser", "关闭网页", "Close Tab", "background", False, None, ["browser_state"]),
    ("wait_page_load", "wait", "等待网页加载完成", "Wait Page Load", "background", True, None, ["read_only"]),
    ("wait", "wait", "固定等待", "Wait", "background", True, None, ["read_only"]),
    ("wait_hidden", "wait", "等待元素消失", "Wait Hidden", "content", True, "collection", ["read_only"]),
    ("hover", "interaction", "鼠标悬停", "Hover Element", "content", True, "single_action", ["page_interaction"]),
    ("press", "interaction", "键盘按键", "Press Key", "content", False, "single_action", ["page_interaction"]),
    ("set_checkbox", "interaction", "设置复选框", "Set Checkbox", "content", False, "single_action", ["page_interaction"]),
    ("drag_drop", "interaction", "拖拽元素", "Drag & Drop", "content", False, "single_action", ["page_interaction"]),
    ("scroll", "interaction", "滚动页面", "Scroll", "content", True, "single_action", ["page_interaction"]),
    ("get_element", "extract", "获取单个元素对象", "Get Element", "content", True, "single_action", ["read_only"]),
    ("get_elements", "extract", "获取相似元素组", "Get Elements", "content", True, "collection", ["read_only"]),
    ("get_related_element", "extract", "获取关联元素", "Get Related Element", "content", True, "single_action", ["read_only"]),
    ("screenshot", "browser", "网页截图", "Screenshot", "background", True, None, ["read_only"]),
    ("get_cookie", "browser", "获取 Cookie", "Get Cookie", "background", True, None, ["cookies"]),
    ("set_cookie", "browser", "设置 Cookie", "Set Cookie", "background", False, None, ["cookies"]),
    ("listen_network", "browser", "监听网页接口", "Listen Network", "background", False, None, ["page_interaction"]),
    ("handle_dialog", "browser", "处理网页弹窗", "Handle Dialog", "background", False, None, ["page_interaction"]),
    ("eval_js", "advanced", "执行 JS 代码", "Evaluate JS", "background", False, None, ["page_interaction"]),
    ("get_page_info", "browser", "获取页面信息", "Get Page Info", "content", True, None, ["read_only"]),
    ("http_request", "data", "HTTP 请求", "HTTP Request", "background", False, None, ["network"]),
    ("datetime_op", "data", "日期时间处理", "DateTime Op", "background", True, None, ["read_only"]),
    ("set_var", "data", "设置变量", "Set Variable", "background", True, None, ["read_only"]),
    ("text_op", "data", "文本处理", "Text Op", "background", True, None, ["read_only"]),
    ("list_op", "data", "列表处理", "List Op", "background", True, None, ["read_only"]),
    ("dict_op", "data", "字典处理", "Dict Op", "background", True, None, ["read_only"]),
    ("log_msg", "data", "打印日志", "Log Message", "background", True, None, ["read_only"]),
    ("raise_error", "control", "抛出异常", "Raise Error", "background", False, None, ["control_flow"]),
    ("call_flow", "control", "调用子流程", "Call Subflow", "background", False, None, ["control_flow"]),
    ("if_block", "control", "IF 条件判断", "IF", "background", True, None, ["control_flow"]),
    ("else_if_block", "control", "Else IF 条件", "Else IF", "background", True, None, ["control_flow"]),
    ("else_block", "control", "Else 分支", "Else", "background", True, None, ["control_flow"]),
    ("end_if", "control", "End IF", "End IF", "background", True, None, ["control_flow"]),
    ("try_block", "control", "Try 异常捕获", "Try", "background", True, None, ["control_flow"]),
    ("catch_block", "control", "Catch 捕获", "Catch", "background", True, None, ["control_flow"]),
    ("finally_block", "control", "Finally 收尾", "Finally", "background", True, None, ["control_flow"]),
    ("end_try", "control", "End Try", "End Try", "background", True, None, ["control_flow"]),
    ("loop_times", "control", "计次循环", "Loop Times", "background", True, None, ["control_flow"]),
    ("loop_list", "control", "循环列表", "Loop List", "background", True, None, ["control_flow"]),
    ("loop_dict", "control", "循环字典", "Loop Dict", "background", True, None, ["control_flow"]),
    ("loop_while", "control", "条件循环", "Loop While", "background", True, None, ["control_flow"]),
    ("loop_elements", "control", "循环相似元素", "Loop Elements", "background", True, "collection", ["control_flow"]),
    ("break_loop", "control", "退出循环", "Break", "background", True, None, ["control_flow"]),
    ("continue_loop", "control", "继续下次循环", "Continue", "background", True, None, ["control_flow"]),
    ("end_loop", "control", "结束循环", "End Loop", "background", True, None, ["control_flow"]),
]

for _tp, _cat, _zh, _en, _exec, _safe, _pol, _eff in _OTHER_SPECS:
    if _tp not in STEP_REGISTRY:
        STEP_REGISTRY[_tp] = _core_command(
            _tp,
            category=_cat,
            title_zh=_zh,
            title_en=_en,
            schema_version=1,
            executor=_exec,
            safe_retry_by_default=_safe,
            locator_policy=_pol,
            effects=_eff,
        )

# Remaining element and control command schemas. Keeping these definitions in one
# place preserves the legacy command metadata above while making v1 validation strict.
def _fields(**fields: Any) -> Dict[str, Any]:
    return fields

_locator = lambda required=True: {"type": "locator", "required": required}
STEP_REGISTRY["hover"]["inputs"] = _fields(locator=_locator(), waitMenuSelector={"type": "string"})
STEP_REGISTRY["hover"]["retry"]["safeByDefault"] = False
STEP_REGISTRY["press"]["inputs"] = _fields(locator=_locator(False), key={"type": "string", "default": "Enter"}, modifiers={"type": "string"}, submitForm={"type": "boolean", "default": True})
STEP_REGISTRY["set_checkbox"]["inputs"] = _fields(locator=_locator(), checkAction={"type": "enum", "values": ["check", "uncheck", "toggle"], "default": "check"}, verifyState={"type": "boolean", "default": True})
STEP_REGISTRY["drag_drop"]["inputs"] = _fields(locator=_locator(), targetSelector={"type": "string"}, targetSelectors={"type": "array"}, targetElementId={"type": "string"}, targetElementVar={"type": "string"}, offsetX={"type": "number"}, offsetY={"type": "number"}, dragMode={"type": "enum", "values": ["auto", "pointer", "html5"], "default": "auto"})
STEP_REGISTRY["scroll"]["inputs"] = _fields(locator=_locator(False), scrollMode={"type": "enum", "values": ["bottom", "top", "down", "up", "element", "container_bottom", "container_top", "container_down", "container_up"], "default": "bottom"}, y={"type": "number"}, containerSelector={"type": "string"}, containerSelectors={"type": "array"}, containerElementId={"type": "string"}, align={"type": "enum", "values": ["center", "start", "end", "nearest"], "default": "center"})
STEP_REGISTRY["scroll"]["retry"]["safeByDefault"] = False
STEP_REGISTRY["wait_hidden"]["inputs"] = _fields(locator=_locator(), timeoutMs={"type": "number", "min": 200, "max": 120000, "default": 12000}, onTimeout={"type": "enum", "values": ["error", "continue"], "default": "error"}, resultVar={"type": "string"}, waitAppearFirstMs={"type": "number", "min": 0, "max": 30000, "default": 0})
STEP_REGISTRY["get_element"]["inputs"] = _fields(locator=_locator(), name={"type": "string", "required": True}, parentVar={"type": "string"})
_collection_ops = ["element", "text", "value", "href", "html", "attr"]
STEP_REGISTRY["get_elements"]["inputs"] = _fields(locator=_locator(), name={"type": "string", "required": True}, countVar={"type": "string"}, parentVar={"type": "string"}, operation={"type": "enum", "values": _collection_ops, "default": "element"}, attr={"type": "string"}, absoluteUrl={"type": "boolean"}, maxItems={"type": "number", "min": 1, "max": 500, "default": 200}, startIndex={"type": "number"}, endIndex={"type": "number"}, allowEmpty={"type": "boolean", "default": True})
STEP_REGISTRY["get_related_element"]["inputs"] = _fields(locator=_locator(), name={"type": "string", "required": True}, relationKind={"type": "enum", "values": ["parent", "children", "child", "next_sibling", "prev_sibling", "closest", "descendant", "shadow_host"], "default": "parent"}, childIndex={"type": "number", "default": 0}, filterSelector={"type": "string"}, maxItems={"type": "number", "min": 1, "max": 500, "default": 200})
STEP_REGISTRY["loop_elements"]["inputs"] = _fields(locator=_locator(), operation={"type": "enum", "values": _collection_ops, "default": "element"}, attr={"type": "string"}, absoluteUrl={"type": "boolean"}, startIndex={"type": "number"}, endIndex={"type": "number"}, maxItems={"type": "number", "min": 1, "max": 500, "default": 200}, itemVar={"type": "string"}, indexVar={"type": "string"}, collectVar={"type": "string"}, parentVar={"type": "string"}, rebindEachIteration={"type": "boolean", "default": False})
STEP_REGISTRY["screenshot"]["inputs"] = _fields(locator=_locator(False), name={"type": "string"}, captureScope={"type": "enum", "values": ["viewport", "element"], "default": "viewport"}, imageFormat={"type": "enum", "values": ["png", "jpeg"], "default": "png"}, quality={"type": "number", "min": 10, "max": 100, "default": 90}, saveFile={"type": "boolean"}, filename={"type": "string"}, activateBeforeCapture={"type": "boolean"})
STEP_REGISTRY["upload_file"] = _core_command("upload_file", category="interaction", title_zh="上传文件", title_en="Upload File", executor="content", safe_retry_by_default=False, locator_policy="single_action", effects=["page_interaction"], inputs=_fields(locator=_locator(), filePath={"type": "string"}, filePaths={"type": "array"}, fileName={"type": "string"}, fileMime={"type": "string"}, fileBase64={"type": "string"}, files={"type": "array"}, clearBefore={"type": "boolean", "default": True}, name={"type": "string"}))
_condition_fields = _fields(targetType={"type": "enum", "values": ["var", "element"]}, left={"type": "any"}, operator={"type": "string"}, right={"type": "any"}, elementCondition={"type": "enum", "values": ["exists", "not_exists", "visible", "not_visible", "checked", "disabled", "text_contains", "text_equals"]}, containsText={"type": "string"}, extraConditions={"type": "array"}, logic={"type": "enum", "values": ["and", "or"]}, timeoutMs={"type": "number"})
for _name in ("if_block", "else_if_block"):
    STEP_REGISTRY[_name]["inputs"] = dict(_condition_fields)
STEP_REGISTRY["loop_while"]["inputs"] = dict(_condition_fields, maxIterations={"type": "number"}, indexVar={"type": "string"}, collectVar={"type": "string"})


def register_step_definition(definition: Dict[str, Any]) -> Dict[str, Any]:
    """动态注册/扩展单份指令定义，供校验器、编辑器和执行端共享。"""
    cmd_type = str(definition.get("type") or "").strip()
    if not cmd_type:
        raise ValueError("指令定义必须包含非空 type")
    norm = dict(definition)
    norm.setdefault("protocolVersion", REGISTRY_PROTOCOL_VERSION)
    norm.setdefault("schemaVersion", 1)
    norm.setdefault("inputs", {})
    norm.setdefault("outputs", {})
    norm.setdefault("effects", [])
    norm.setdefault("retry", {"safeByDefault": False})
    norm.setdefault("cancellation", "cooperative")
    STEP_REGISTRY[cmd_type] = norm
    return norm


def get_registry_snapshot() -> Dict[str, Any]:
    return {
        "protocolVersion": REGISTRY_PROTOCOL_VERSION,
        "commandCount": len(STEP_REGISTRY),
        "commands": dict(STEP_REGISTRY),
    }


def _has_locator(step: Dict[str, Any]) -> bool:
    if step.get("elementId"):
        return True
    if step.get("elementSource") == "var" and step.get("elementVar"):
        return True
    if step.get("selector") and str(step.get("selector")).strip():
        return True
    sels = step.get("selectors")
    if isinstance(sels, list) and any(str(x or "").strip() for x in sels):
        return True
    loc = step.get("locator")
    if isinstance(loc, dict):
        if loc.get("elementId") or loc.get("selector"):
            return True
        if isinstance(loc.get("selectors"), list) and any(str(x or "").strip() for x in loc["selectors"]):
            return True
        if isinstance(loc.get("attrRules"), dict):
            return True
    attr_rules = step.get("attrRules")
    if isinstance(attr_rules, dict) and isinstance(attr_rules.get("attrs"), list):
        if any(isinstance(a, dict) and a.get("enabled") for a in attr_rules["attrs"]):
            return True
    return False


def adapt_step_for_runtime(step: Dict[str, Any]) -> Dict[str, Any]:
    """旧 JSON 适配器 + v2 locator 展开 + 稳定 stepId 补齐（不破坏已有旧字段）。"""
    out = dict(step)
    if out.get("type") == "js_eval" and "eval_js" in STEP_REGISTRY:
        out["type"] = "eval_js"
    if out.get("type") == "select" and out.get("matchMode") == "text":
        out["matchMode"] = "exact"
    if out.get("type") == "for_each":
        if not out.get("nextSelector") and out.get("nextPageSelector"):
            out["nextSelector"] = out["nextPageSelector"]
        if out.get("pageDelayMs") is None and out.get("waitAfterNextMs") is not None:
            out["pageDelayMs"] = out["waitAfterNextMs"]
    if not str(out.get("stepId") or "").strip():
        out["stepId"] = f"stp_{secrets.token_hex(4)}"
    loc = out.get("locator")
    if isinstance(loc, dict):
        if not out.get("selectors") and isinstance(loc.get("selectors"), list):
            out["selectors"] = list(loc["selectors"])
        elif not out.get("selectors") and not out.get("selector") and loc.get("selector"):
            out["selectors"] = [str(loc["selector"])]
        if not out.get("attrRules") and isinstance(loc.get("attrRules"), dict):
            out["attrRules"] = dict(loc["attrRules"])
        if not out.get("elementId") and loc.get("elementId"):
            out["elementId"] = str(loc["elementId"])
        if not out.get("frameId") and loc.get("frameId") is not None:
            out["frameId"] = loc["frameId"]
        if not out.get("frameUrl") and loc.get("frameUrl"):
            out["frameUrl"] = str(loc["frameUrl"])
        if not out.get("frameName") and loc.get("frameName"):
            out["frameName"] = str(loc["frameName"])
        if not out.get("framePath") and loc.get("framePath"):
            out["framePath"] = str(loc["framePath"])
    return out


def validate_step(step: Dict[str, Any], index: int = 0) -> Dict[str, Any]:
    """校验单个步骤。旧版未声明 schemaVersion 的步骤保持兼容；新 schema 严格报错未知字段/版本。"""
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    if not isinstance(step, dict):
        return {
            "ok": False,
            "errors": [{"index": index, "code": "INVALID_STEP", "message": f"第 {index + 1} 步必须是 JSON 对象"}],
            "warnings": [],
        }

    cmd_type = str(step.get("type") or "").strip()
    if not cmd_type:
        return {
            "ok": False,
            "errors": [{"index": index, "code": "INVALID_STEP", "message": f"第 {index + 1} 步缺少 type 字段"}],
            "warnings": [],
        }

    protocol_raw = step.get("protocolVersion")
    protocol_ver = 1
    if protocol_raw is not None:
        try:
            protocol_ver = int(protocol_raw)
        except (TypeError, ValueError):
            return {"ok": False, "errors": [{"index": index, "code": "INVALID_PROTOCOL_VERSION", "message": "protocolVersion 必须是整数"}], "warnings": []}
        if protocol_ver < 1:
            return {"ok": False, "errors": [{"index": index, "code": "INVALID_PROTOCOL_VERSION", "message": "protocolVersion 必须大于等于 1"}], "warnings": []}
        if protocol_ver > REGISTRY_PROTOCOL_VERSION:
            return {"ok": False, "errors": [{"index": index, "code": "UNSUPPORTED_PROTOCOL_VERSION", "message": f"protocolVersion={protocol_ver} 超出支持范围"}], "warnings": []}

    spec = STEP_REGISTRY.get(cmd_type)
    has_explicit_schema = step.get("schemaVersion") is not None or protocol_ver >= 2

    if spec is None:
        if has_explicit_schema:
            errors.append(
                {
                    "index": index,
                    "code": "UNKNOWN_STEP_TYPE",
                    "message": f"第 {index + 1} 步声明了未注册的指令类型「{cmd_type}」",
                }
            )
            return {"ok": False, "errors": errors, "warnings": warnings}
        warnings.append({"index": index, "code": "UNREGISTERED_LEGACY_STEP", "message": f"第 {index + 1} 步为未注册的旧版指令类型「{cmd_type}」"})
        return {"ok": True, "errors": errors, "warnings": warnings}

    # 版本号校验：不认识的新版本 schema 必须明确报错
    if step.get("schemaVersion") is not None:
        try:
            declared_ver = int(step["schemaVersion"])
        except (TypeError, ValueError):
            errors.append(
                {
                    "index": index,
                    "code": "INVALID_SCHEMA_VERSION",
                    "message": f"第 {index + 1} 步 ({cmd_type}) 的 schemaVersion 无效：{step['schemaVersion']}",
                }
            )
            return {"ok": False, "errors": errors, "warnings": warnings}
        if declared_ver < 1 or declared_ver > int(spec["schemaVersion"]):
            errors.append(
                {
                    "index": index,
                    "code": "UNSUPPORTED_SCHEMA_VERSION",
                    "message": f"第 {index + 1} 步 ({cmd_type}) 的 schemaVersion={declared_ver} 不受当前版本支持（最高支持 v{spec['schemaVersion']}）",
                }
            )
            return {"ok": False, "errors": errors, "warnings": warnings}

    inputs_spec = spec.get("inputs") or {}
    # 对声明了新 schema 或 protocolVersion>=2 的步骤，严禁静默吞掉不认识的字段
    if has_explicit_schema:
        allowed_keys = set(COMMON_STEP_FIELDS) | set(inputs_spec.keys())
        for k in step.keys():
            if str(k).startswith("_"):
                continue
            if k not in allowed_keys:
                errors.append(
                    {
                        "index": index,
                        "code": "UNKNOWN_SCHEMA_FIELD",
                        "field": k,
                        "message": f"第 {index + 1} 步 ({cmd_type}) 包含不认识的字段「{k}」（schemaVersion={step.get('schemaVersion')}）",
                    }
                )

    # 校验输入字段类型、枚举与必填项
    if not step.get("disabled"):
        for field_name, field_schema in inputs_spec.items():
            ftype = field_schema.get("type")
            required = bool(field_schema.get("required"))
            if ftype == "locator":
                if required and not _has_locator(step):
                    errors.append(
                        {
                            "index": index,
                            "code": "MISSING_REQUIRED_INPUT",
                            "field": field_name,
                            "message": f"第 {index + 1} 步「{spec['title']['zh-CN']}」缺少目标元素定位器",
                        }
                    )
                continue
            val = step.get(field_name)
            if required and (val is None or (isinstance(val, str) and not val.strip())):
                errors.append(
                    {
                        "index": index,
                        "code": "MISSING_REQUIRED_INPUT",
                        "field": field_name,
                        "message": f"第 {index + 1} 步「{spec['title']['zh-CN']}」缺少必填字段「{field_name}」",
                    }
                )
                continue
            if val is None or val == "":
                continue
            if ftype == "enum":
                allowed_vals = field_schema.get("values") or []
                if val not in allowed_vals:
                    errors.append(
                        {
                            "index": index,
                            "code": "INVALID_ENUM_VALUE",
                            "field": field_name,
                            "message": f"第 {index + 1} 步 ({cmd_type}) 字段「{field_name}」值 {val!r} 不在允许列表 {allowed_vals} 中",
                        }
                    )
            elif ftype == "number":
                if isinstance(val, bool) or not isinstance(val, (int, float)):
                    # 允许 {{var}} 模板字符串
                    if not (isinstance(val, str) and "{{" in val):
                        errors.append(
                            {
                                "index": index,
                                "code": "INVALID_FIELD_TYPE",
                                "field": field_name,
                                "message": f"第 {index + 1} 步 ({cmd_type}) 字段「{field_name}」必须为数字",
                            }
                        )
                else:
                    if field_schema.get("min") is not None and val < field_schema["min"]:
                        errors.append(
                            {
                                "index": index,
                                "code": "VALUE_OUT_OF_RANGE",
                                "field": field_name,
                                "message": f"第 {index + 1} 步 ({cmd_type}) 字段「{field_name}」小于最小值 {field_schema['min']}",
                            }
                        )
                    if field_schema.get("max") is not None and val > field_schema["max"]:
                        errors.append(
                            {
                                "index": index,
                                "code": "VALUE_OUT_OF_RANGE",
                                "field": field_name,
                                "message": f"第 {index + 1} 步 ({cmd_type}) 字段「{field_name}」大于最大值 {field_schema['max']}",
                            }
                        )
            elif ftype == "boolean" and not isinstance(val, bool):
                errors.append(
                    {
                        "index": index,
                        "code": "INVALID_FIELD_TYPE",
                        "field": field_name,
                        "message": f"第 {index + 1} 步 ({cmd_type}) 字段「{field_name}」必须为布尔值",
                    }
                )
            elif ftype == "string" and not isinstance(val, str):
                if not (isinstance(val, str) and "{{" in val):
                    errors.append(
                        {
                            "index": index,
                            "code": "INVALID_FIELD_TYPE",
                            "field": field_name,
                            "message": f"第 {index + 1} 步 ({cmd_type}) 字段「{field_name}」必须为字符串",
                        }
                    )
            elif ftype == "array" and not isinstance(val, list):
                errors.append(
                    {
                        "index": index,
                        "code": "INVALID_FIELD_TYPE",
                        "field": field_name,
                        "message": f"第 {index + 1} 步 ({cmd_type}) 字段「{field_name}」必须为数组",
                    }
                )

    # 安全重试提示：对默认不安全动作启用重试但未显式 allowUnsafeRetry 时给出警告
    if step.get("errorHandling") == "retry" and not spec.get("retry", {}).get("safeByDefault") and not step.get("allowUnsafeRetry"):
        warnings.append(
            {
                "index": index,
                "code": "UNSAFE_RETRY_GUARDED",
                "message": f"第 {index + 1} 步「{spec['title']['zh-CN']}」含页面副作用，运行时仅允许在定位前失败(NOT_FOUND)重试，避免重复副作用",
            }
        )

    return {"ok": len(errors) == 0, "errors": errors, "warnings": warnings}


def validate_flow_payload(payload: Dict[str, Any], *, strict_save: bool = False) -> Dict[str, Any]:
    """校验整个流程 payload；strict_save=False 时仅对显式新 schema 错误严格阻断，保留旧草稿可保存。"""
    if not isinstance(payload, dict):
        return {
            "ok": False,
            "errors": [{"index": -1, "code": "BAD_PAYLOAD", "message": "payload 必须是 JSON 对象"}],
            "warnings": [],
        }
    steps = payload.get("steps")
    if steps is None:
        return {"ok": True, "errors": [], "warnings": []}
    if not isinstance(steps, list):
        return {
            "ok": False,
            "errors": [{"index": -1, "code": "BAD_PAYLOAD", "message": "payload.steps 必须是数组"}],
            "warnings": [],
        }

    all_errors: List[Dict[str, Any]] = []
    all_warnings: List[Dict[str, Any]] = []
    schema_blocking_codes = {
        "UNKNOWN_STEP_TYPE",
        "INVALID_SCHEMA_VERSION",
        "UNSUPPORTED_SCHEMA_VERSION",
        "UNKNOWN_SCHEMA_FIELD",
        "INVALID_ENUM_VALUE",
        "INVALID_FIELD_TYPE",
        "VALUE_OUT_OF_RANGE",
    }
    for i, st in enumerate(steps):
        res = validate_step(st, index=i)
        all_warnings.extend(res["warnings"])
        for err in res["errors"]:
            if strict_save or err["code"] in schema_blocking_codes:
                all_errors.append(err)
            else:
                all_warnings.append(err)
    return {"ok": len(all_errors) == 0, "errors": all_errors, "warnings": all_warnings}


def normalize_flow_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    """标准化流程步骤（补齐稳定 stepId、展开 v2 locator），保持旧字段兼容。"""
    if not isinstance(payload, dict):
        return payload
    out = dict(payload)
    if isinstance(out.get("steps"), list):
        out["steps"] = [
            adapt_step_for_runtime(st) if isinstance(st, dict) else st
            for st in out["steps"]
        ]
    return out
