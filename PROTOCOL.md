# Browser Bridge 开放通信协议规范（v1）

本协议定义了 **本地常驻桥接服务（Bridge Server）**、**浏览器扩展（Extension Client）** 与 **外部调用程序（API Caller）** 之间的语言无关通信规范。任何语言（Python / Node.js / Go / Java）均可按本规范直接对接。

---

## 1. 安全与传输约束

1. **仅限本机回环**：服务默认绑定 `127.0.0.1`；所有 HTTP / WebSocket 请求均校验 `Host` 请求头必须属于 `127.0.0.1`、`localhost` 或 `[::1]`，防止 DNS Rebinding 攻击。
2. **双 Token 角色隔离**：
   - `extensionToken`：供浏览器扩展连接、领取任务、回传结果使用。
   - `apiToken`：供本地业务程序提交任务、查询状态使用（未单独指定时可与 `extensionToken` 不同，建议生产环境分开配置）。
3. **鉴权方式**：
   - HTTP 请求通过请求头 `Authorization: Bearer <token>` 传递。
   - WebSocket 连接因浏览器 `WebSocket` API 不支持自定义 Header，通过 Query 参数 `?token=<extensionToken>&clientId=<id>&name=<name>` 传递（仅限本机回环）。
4. **体积限制**：单次任务提交与结果回传默认上限 `5 MiB`（`5 * 1024 * 1024` 字节），超出返回 HTTP `413`。
5. **协议版本**：所有握手、心跳和任务消息均携带 `protocolVersion: 1`。

---

## 2. 扩展侧接口（Extension ↔ Server）

### 2.1 WebSocket 长连接（推荐，抗 MV3 休眠）

- 地址：`ws://127.0.0.1:<port>/bridge/ws?token=<extensionToken>&clientId=<id>&name=<name>&version=<ver>`
- 心跳：扩展每 **20 秒** 发送 `{"type": "ping", "protocolVersion": 1}`，服务端立即回复 `{"type": "pong", "protocolVersion": 1, "ts": ...}`。
- 服务端下发任务：
  ```json
  {
    "type": "task",
    "protocolVersion": 1,
    "task": {
      "taskId": "tsk_xxx",
      "action": "page.extract",
      "payload": { "...": "..." },
      "timeoutMs": 45000
    }
  }
  ```
- 扩展回传结果：
  ```json
  {
    "type": "result",
    "protocolVersion": 1,
    "taskId": "tsk_xxx",
    "ok": true,
    "data": { "...": "..." },
    "error": null,
    "errorCode": null,
    "meta": {
      "finalUrl": "https://example.com/item",
      "title": "Example",
      "elapsedMs": 2340,
      "clientId": "ext_abc"
    }
  }
  ```

### 2.2 HTTP 长轮询（降级通道）

当环境无法建立 WebSocket 时，扩展自动回退到 HTTP 长轮询：

- **健康检查**：`GET /bridge/health`（携带 `extensionToken` 或 `apiToken`）
  ```json
  {
    "ok": true,
    "protocolVersion": 1,
    "onlineClients": 1
  }
  ```
- **领取任务**：`POST /bridge/poll`（Bearer `extensionToken`）
  - 请求体：
    ```json
    {
      "protocolVersion": 1,
      "clientId": "ext_abc",
      "name": "Daily Edge",
      "version": "1.0.0",
      "capabilities": ["page.ping", "page.extract", "page.replay"],
      "waitSeconds": 20
    }
    ```
  - 响应体：`{ "protocolVersion": 1, "task": { ... } | null }`
- **回传结果**：`POST /bridge/result`（Bearer `extensionToken`）
  - 请求体同 2.1 的 `result` 对象。

---

## 3. 调用方接口（Caller Program ↔ Server）

所有接口要求 `Authorization: Bearer <apiToken>`。

### 3.1 查看在线浏览器插件

`GET /bridge/clients`

```json
{
  "protocolVersion": 1,
  "clients": [
    {
      "clientId": "ext_abc",
      "name": "Daily Edge",
      "version": "1.0.0",
      "transport": "ws",
      "capabilities": ["page.ping", "page.extract", "page.replay"],
      "lastSeen": 1796780000.12
    }
  ]
}
```

### 3.2 提交任务

`POST /bridge/tasks`

- 请求体：
  ```json
  {
    "action": "page.extract",
    "payload": { "...": "..." },
    "timeoutMs": 45000,
    "clientId": null,
    "waitSeconds": 45
  }
  ```
  - `waitSeconds > 0` 时，服务端同步等待任务完成并直接返回结果；`waitSeconds = 0` 时立即返回 `202 Accepted` 和 `taskId`，随后轮询 `GET /bridge/tasks/<taskId>?wait=25`。
  - 若当前无在线插件，立即返回 HTTP `503`：
    ```json
    {
      "ok": false,
      "errorCode": "NO_CLIENT",
      "error": "没有在线的浏览器插件实例，请确认浏览器已打开且插件处于启用状态"
    }
    ```

### 3.3 查询/等待任务结果

`GET /bridge/tasks/<taskId>?wait=25`

- 任务进行中：`{ "taskId": "...", "status": "queued" | "running" }`
- 任务已完成：
  ```json
  {
    "taskId": "tsk_xxx",
    "status": "completed",
    "ok": true,
    "data": { "...": "..." },
    "error": null,
    "errorCode": null,
    "meta": { "...": "..." }
  }
  ```

---

## 4. 内置 Action 规范

### 4.1 `page.ping`
- `payload`: `{}`
- `data`: `{ "pong": true, "version": "1.0.0", "silentMode": "background_tab", "allowedDomains": [...] }`

### 4.2 `page.extract`
后台无感打开指定 URL，等待元素/渲染完成后按规则提取结构化字段，然后关闭临时标签页。

- `payload`:
  ```json
  {
    "url": "https://example.com/product/123",
    "waitForSelector": "h1",
    "waitMs": 1500,
    "silentMode": "background_tab",
    "fields": [
      {
        "name": "title",
        "selectors": ["h1", "[class*=\"ItemTitle\"]"],
        "mode": "text",
        "attr": "",
        "multiple": false
      }
    ]
  }
  ```
  - 字段支持 `selector`（单个）或 `selectors`（按优先级依次尝试的候选列表）。
  - 选择器同时支持 **CSS** 与 **XPath**（以 `//`、`/`、`(` 或 `xpath=` 开头即自动按 XPath 执行，例如 `//*[@id="titleTabs"]//span[normalize-space(.)="商品参数"]`）。
  - `mode` 支持：`text`、`html`、`attr`（配合 `attr` 字段名）、`table`（二维数组）、`list`（文本数组）。
- `data`:
  ```json
  {
    "values": { "title": "Example Title" },
    "diagnostics": {
      "title": { "matchedCount": 1, "usedSelector": "h1" }
    }
  }
  ```

### 4.3 `page.replay`
后台无感打开指定 URL，按序执行录制步骤并收集所有 `extract` 步骤结果，然后关闭临时标签页。**不会自动重试，避免重复点击。**

- `payload`:
  ```json
  {
    "url": "https://example.com/search",
    "waitMs": 1000,
    "steps": [
      { "type": "wait_for", "selectors": ["input[name='q']"], "timeoutMs": 8000 },
      { "type": "input", "selectors": ["input[name='q']"], "value": "jacket" },
      { "type": "click", "selectors": ["button[type='submit']"] },
      { "type": "wait", "ms": 1500 },
      { "type": "extract", "name": "firstResult", "selectors": [".result-title"], "mode": "text" }
    ]
  }
  ```
  - 支持的步骤类型：
    - 页面交互：`click`、`input`、`press`（如 `key: "Enter"`）、`scroll`、`wait`、`wait_for`、`extract`。
    - 跨页与多标签页：`goto`（当前标签页跳转 `url`）、`switch_tab`（`target: "newest" | "main" | "previous" | <tabIndex>`）、`close_tab`（关闭当前子标签页并切回上一页）。
  - 由扩展 `background.js` 逐条调度执行，支持同标签页整页跳转及点击弹出新标签页后的无缝跟进，任务结束后自动清理全部派生子标签页。

---

## 5. 标准错误码

| `errorCode` | 含义 |
| --- | --- |
| `NO_CLIENT` | 当前没有在线的浏览器扩展实例 |
| `TIMEOUT` | 任务执行或等待超时 |
| `DOMAIN_BLOCKED` | 目标 URL 不在扩展配置的允许域名白名单中 |
| `INVALID_URL` | 仅支持 `http://` 和 `https://` 协议 |
| `UNSUPPORTED_ACTION` | 扩展不支持该 `action` |
| `EXECUTION_ERROR` | 页面加载、注入或步骤执行失败 |


---

## 6. 工作台资源接口与任务取消协议（v1 扩展）

所有业务管理接口均需携带 `Authorization: Bearer <apiToken>`，且仅允许本机回环 Host：

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/bridge/rules` | 获取全部流程列表 |
| `GET` | `/bridge/rules/<id>` | 获取单个流程详情 |
| `POST` | `/bridge/rules` | 新建或更新流程（自动生成历史版本快照） |
| `DELETE` | `/bridge/rules/<id>` | 删除流程及其版本历史 |
| `GET` | `/bridge/rules/<id>/versions` | 获取流程历史版本列表 |
| `POST` | `/bridge/rules/<id>/versions/<vid>/restore` | 回滚流程到指定历史版本 |
| `POST` | `/bridge/rules/<id>/run` | 执行流程（支持 `params`、`url`、`silentMode`、`attachExisting`、`waitSeconds`、`clientId`） |
| `GET` | `/bridge/elements` | 获取全部元素库列表 |
| `GET` | `/bridge/elements/<id>` | 获取单个元素详情 |
| `POST` | `/bridge/elements` | 新建或更新元素 |
| `DELETE` | `/bridge/elements/<id>` | 删除元素 |
| `GET` | `/bridge/runs` | 获取最近执行历史（同步与异步任务均自动持久化） |
| `DELETE` | `/bridge/runs` | 清空执行历史 |
| `POST` | `/bridge/tasks/<id>/cancel` | 立即中止排队中或运行中的任务，并通过 WS 下发 `{"type":"cancel","taskId":"..."}` |

### 6.1 扩展交互 Action
- `page.pick_element`：唤起网页可视化元素捕获器，返回选定元素的选择器、`attrRules` 与缩略图。
- `page.highlight_element`：在目标页面高亮并校验选择器命中数量。

### 6.2 新增错误码
- `CANCELLED`：任务被用户或服务端手动停止。
- `CLIENT_DISCONNECTED`：任务执行期间浏览器扩展断开连接。
- `FORBIDDEN_ORIGIN`：WebSocket 握手 `Origin` 非扩展或本机回环地址。
- `INVALID_FLOW`：流程静态结构非法（如未闭合的 `IF`/`Loop`/`Try` 块）。
