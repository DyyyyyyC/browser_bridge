# Browser Bridge

独立、零依赖、可开源（MIT）的**本地浏览器桥接扩展与 Python SDK**。

通过标准 Manifest V3 扩展连接你的日常 Edge / Chrome 浏览器，让本地程序在**不开启 9222 远程调试端口、不弹浏览器“允许”确认框**的前提下，安全、无感地提取网页结构化数据、可视化捕获抗改版选择器，以及录制与回放常规交互步骤。

---

## 核心特性

- **无感后台操作**：支持三种静默模式——后台标签页（默认，`active: false` 不切页不抢焦点）、最小化独立窗口、不聚焦普通窗口（用于依赖可见性的懒加载页面）；执行完毕自动关闭临时标签页。
- **抗 MV3 休眠与自动重连**：优先采用本机 WebSocket + 20 秒心跳保活，自动降级 HTTP 长轮询，配合 `chrome.alarms` 定时恢复；重启浏览器或重启后端均可自动连回。
- **可视化元素捕获（Picker）**：在网页上直接鼠标点选元素，自动避开随机哈希 class 生成多候选抗改版选择器，实时预览提取值并导出 JSON。
- **跨页操作录制（Recorder）**：录制点击、输入与数据提取步骤，支持页面跳转后自动恢复录制，一键导出 `page.replay` 规则。
- **单一常驻服务 + 零依赖 Python SDK**：纯 Python 标准库实现，支持多子进程并发通过客户端 SDK 提交任务，无需抢占端口。

---

## 快速开始

### 1. 启动常驻桥接服务

在 `browser_bridge` 目录下运行（Windows 也可直接双击 `start_server.bat`，首次启动若未传入 Token 会在 `data/tokens.json` 自动生成随机高熵 Token）：

```powershell
python sdk/python/bridge_server.py --host 127.0.0.1 --port 18765
```

如需手动指定 Token，可通过环境变量 `BRIDGE_EXTENSION_TOKEN` / `BRIDGE_API_TOKEN` 或启动参数覆盖（两者须不同）：

```powershell
python sdk/python/bridge_server.py --host 127.0.0.1 --port 18765 --extension-token "<your-extension-token>" --api-token "<your-api-token>"
```

### 2. 在 Edge / Chrome 安装扩展（仅需一次）

1. 打开 `edge://extensions/`（Chrome 为 `chrome://extensions/`）。
2. 开启 **「开发人员模式」**。
3. 点击 **「加载解压缩的扩展」**，选中 `browser_bridge/extension` 文件夹。
4. 点击浏览器右上角的 **Browser Bridge** 插件图标：
   - 确认服务地址为 `http://127.0.0.1:18765`
   - 填入 `extensionToken`（从 `data/tokens.json` 复制，或使用控制台一键配对码；也可通过环境变量 `BRIDGE_EXTENSION_TOKEN` / `BRIDGE_API_TOKEN` 覆盖）
   - 如需限制可操作站点，可在 **「允许域名白名单」** 中开启白名单开关并添加域名（默认关闭以方便本地开发调试）
   - 点击 **「保存并重连」**，看到状态灯变绿（`已连接`）即可。
   - 打开可视化工作台：`http://127.0.0.1:18765/`。

> **免弹窗说明**：本扩展在 `manifest.json` 中一次性声明了网页访问权限，本地加载安装后增删白名单域名不会弹出浏览器原生授权窗。如未来需要提交 Chrome Web Store / Edge Add-ons 商店审核，建议将 `host_permissions` 收窄为具体站点或改为 `optional_host_permissions`。

### 3. 用 Python SDK 无感抓取网页

```python
from sdk.python.bridge_server import BridgeClient

client = BridgeClient(base_url="http://127.0.0.1:18765", api_token="<your-api-token>")

res = client.extract(
    url="https://example.com/",
    fields=[
        {"name": "heading", "selectors": ["h1"], "mode": "text"},
        {"name": "links", "selectors": ["a"], "mode": "attr", "attr": "href", "multiple": True},
    ],
    wait_for_selector="h1",
    wait_ms=800,
)
print(res["data"]["values"])
```

### 4. 调用已编排流程与取消任务

```python
from sdk.python.bridge_server import BridgeClient

client = BridgeClient(base_url="http://127.0.0.1:18765", api_token="<your-api-token>")
res = client.run_rule("你的流程名称或ID", params={"keyword": "example"})
print(res["data"]["values"])
```

---

## 已知边界与安全说明

1. **本机 Token 信任模型**：任何持有 `apiToken` 的本机程序，均可通过扩展借用当前浏览器会话访问**白名单内的站点**。请妥善保管 Token，只将必要域名加入白名单，且不要向非本机网络暴露服务端口。
2. **非可信事件限制**：内容脚本派发的点击和输入事件在浏览器中 `isTrusted = false`。适合展开 Tab、筛选、翻页等常规交互，不承诺通过站点的可信用户校验，也不包含任何绕过验证码、滑块或反爬风控的功能。
3. **后台标签页懒加载**：极少数强依赖 `IntersectionObserver` 或窗口可见性的页面，在后台标签页模式下可能无法触发懒加载；可在任务参数中将 `silentMode` 指定为 `unfocused_window` 兜底。
4. **跨域 iframe**：一期支持主文档及 `open` Shadow DOM，暂不支持跨域 iframe 内部元素捕获与操作。

---

## 通信协议

完整通信协议详见 [PROTOCOL.md](./PROTOCOL.md)。
