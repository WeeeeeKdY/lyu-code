# `lyu acp` / `lyu serve`

> 这份文档放在仓级 `docs/`：`packages/agent/docs/` 是 vendor 目录，`scripts/vendor.mjs` 每次都会整目录重写它。 —— 两个传输层，一套 Runtime

引擎只有 `--mode text|json|rpc`。这两个命令是**包在 RPC 模式外面的薄传输层**，不是新的 agent：

```
                ┌── stdio JSON-RPC (ACP v1) ──▶ lyu acp    给 Zed 等支持 ACP 的编辑器
SessionRuntime ─┤
(单写者队列 +   └── HTTP + SSE ───────────────▶ lyu serve  给 Web / Desktop 多端直连
 标准事件流)
```

## 分层

| 文件 | 干什么 |
|---|---|
| `bin/runtime/rpc-client.js` | 起 `lyu --mode rpc` 子进程，JSONL 发命令 / 收响应与事件 |
| `bin/runtime/session-runtime.js` | **一个 session 一条串行队列**（同一 session 不并发写）+ 事件归一化 |
| `bin/runtime/acp-agent.js` | 标准事件 → ACP `session/update`；ACP 请求 → RPC 调用 |
| `bin/lyu-acp.js` | stdio 入口（`@agentclientprotocol/sdk` 的 `agent()` + `ndJsonStream`） |
| `bin/lyu-serve.js` | HTTP + SSE 入口 |

**为什么必须有单写者队列**：会话文件是 append-only 的树，同一时刻两个 prompt 并发写会把上下文写岔。
后到的 prompt 排队等前一个 `agent_settled`。

**标准事件**（两个传输层共用，与 ACP 无关）：

```
text_delta / thinking_delta     { text }
tool_start                      { id, name, args }
tool_end                        { id, name, isError, durationMs, output }
permission_request              { requestId, title, message, rule }
permission_result               { requestId, confirmed, timedOut, rule? }
turn_start                      { spanId }
turn_done                       { stopReason, stop_reason, spanId }
session_status                  { status, stop_reason?, reason?, error? }
stderr                          { text }
```

**每条事件都带两个字段**（`bin/runtime/event-schema.js`）：

| 字段 | 含义 |
|---|---|
| `kind` | 对外的规范名 `{domain}.{action}`（见下表）。`type` 保持原样，老消费者不用改 |
| `processed_at` | 这次事件被 runtime 处理的时刻（ISO8601） |

| 内部 `type` | 规范名 `kind` |
|---|---|
| `text_delta` | `agent.message` |
| `thinking_delta` | `agent.thinking` |
| `tool_start` | `agent.tool_use` |
| `tool_end` | `agent.tool_result` |
| `permission_request` | `user.tool_confirmation` |
| `permission_result` | `user.tool_confirmation_result` |
| `turn_start` | `span.start` |
| `turn_done` | `span.end` |
| `session_status` | `session.status` |
| `stderr` | `runtime.log` |

**会话状态机**（`session_status` 的 `status`）：以前只有一个内部的 `busy` 布尔，外部看不出
一个会话是跑着还是闲着。现在有四个取值：

```
idle  ──prompt──▶  running  ──turn 结束──▶  idle（带 stop_reason）
  │                   │
  │                   └── 出错 ──▶ failed（还能再发 prompt）
  └── 引擎进程退出 ──▶ completed（终态）/ failed（非 0 退出、被信号杀）
```

不合法的跳变（比如事件顺序颠倒）**不生效**但不抛错 —— 一个保守的「不改」比把会话搞挂好。

## `lyu acp`

```bash
lyu acp                      # 引擎参数原样透传
lyu acp --model gpt-6.2-sol
```

ACP 方法：`initialize` / `session/new` / `session/list` / `session/load` / `session/resume` /
`session/set_title` / `session/delete` / `session/prompt` / `session/cancel` /
`session/set_config_option` / `session/set_model`。

`initialize` 声明 `loadSession: true` 与 `sessionCapabilities: { list, resume, title, delete }`。
事件映射：

| 引擎事件 | ACP `session/update` |
|---|---|
| `message_update{text_delta}` | `agent_message_chunk` |
| `message_update{thinking_delta}` | `agent_thought_chunk` |
| `tool_execution_start` | `tool_call`（`kind` 按工具名映射：read/ls→read、edit/write→edit、grep/find→search、bash→execute） |
| `tool_execution_end` | `tool_call_update`（`completed` / `failed`） |

## `lyu serve`

```bash
lyu serve --port 8790 --host 127.0.0.1     # 默认 8790 / 127.0.0.1
```

| 端点 | 说明 |
|---|---|
| `GET /health` | `{ ok: true }` |
| `GET /sessions` | → `{ sessions: [{ sessionId, cwd, title, updatedAt, running, status }] }`（`?cwd=` 只看那个目录；不在本进程里跑的 `running=false` / `status=null`） |
| `POST /sessions` `{ cwd, model? }` | → `201 { sessionId }`；给 `{ sessionId }` 则接管磁盘上的旧会话 → `200` |
| `POST /sessions/:id/title` `{ title }` | 改名 → `{ title }`（不在跑的会话写 `session_info` 行） |
| `GET /sessions/:id/events` | SSE，`event: <type>` + `data: <标准事件 JSON>`（payload 里带 `kind` 与 `processed_at`） |
| `GET /sessions/:id/state` | → `{ sessionId, status }`（不给「先连上来问一句现在什么状态」的客户端读 SSE 史） |
| `POST /sessions/:id/prompt` `{ text }` | → `202 { accepted: true }`；加 `?wait=1` 则等 turn 结束回 `{ stopReason }` |
| `POST /sessions/:id/cancel` | 打断当前 turn |
| `POST /sessions/:id/permission` `{ requestId, confirmed }` | 回答 SSE 里的 `permission_request`；已经答过/超时 → `409` |
| `DELETE /sessions/:id` | 停会话、杀引擎子进程（**不动磁盘文件**）；加 `?history=1` 连会话文件一起删（不可逆） |
| `POST/GET/DELETE /acp` | **ACP over Streamable HTTP**（同一套 `session/*` 方法） |
| `ws://host:port/acp` | **ACP over WebSocket**（同上） |

### 审批（guard 的 ask 级操作）

引擎在 `--mode rpc` 下 `ctx.hasUI` 为真，所以 pi-guard 的 ask 级操作会调 `ctx.ui.confirm`
—— 它发一条 `extension_ui_request{method:"confirm"}` 然后**等回话**。等不到就一直挂着，
所以传输层必须回 `extension_ui_response`：

```
引擎 extension_ui_request(confirm)
  └─ SessionRuntime 归一化成 permission_request{requestId,title,message}
       ├─ lyu acp  → ACP session/request_permission（allow_once / allow_always / reject_once）
       └─ lyu serve → SSE 的 permission_request 事件 + POST /sessions/:id/permission
             结果统一回到 SessionRuntime.respondPermission() → extension_ui_response
```

- **会话级授权（`allow_always`）**：guard 把规则 id 写进 confirm 的标题（`需要确认（write-outside）`），
  `session-runtime` 从标题里把 rule 抠出来。用户选「本次会话都允许」后，这条规则记在 `session.allowedRules`，
  之后同规则的请求**不再打扰用户**，直接回同意并补一条 `permission_result{auto:true, rule}`。
  HTTP 那边：`POST /sessions/:id/permission` 带 `{ requestId, confirmed: true, always: true }`。
  只活在这个 session 里（换会话重来）；想永久豁免写 `guard.json` 的 `allow` 列表。
- 没人回：`LYU_PERMISSION_TIMEOUT_MS`（默认 120s）后按**拒绝**回，并补一条 `permission_result{timedOut:true}`。
- 客户端不支持/断开：按拒绝（权限问题一律 fail-closed）。
- `select` / `input` / `editor` 这几类 UI 请求我们没法呈现 → 直接回 `cancelled`，不让扩展干等。
- `notify` / `setStatus` / `setWidget` 这类不需要回话的，丢掉。

写操作的范围由 guard 决定（`PI_GUARD_WRITE_SCOPE=cwd` 时只放行会话目录 + `guard.json` 的 `allowWrite`；
否则只在写凭据类敏感文件时问）。默认 `any`：headless 下「写哪儿都要问」等于什么都做不了。

## 历史会话：`session/list` + `session/load`

引擎没有「列出会话」的 RPC 命令 —— 会话就是磁盘上的 jsonl：

```
<agentDir>/sessions/<cwd 变形>/<ISO 时间>_<sessionId>.jsonl
```
（首行 header 给 `id` / `cwd` / `timestamp`；`session_info` 条目是用户在 TUI 里改过的名字）

- `bin/runtime/session-store.js` 只读**头尾**两段：头拿 header，尾找 `session_info`；
  没有名字就用第一条用户发言当标题（**按块往后扫**，最多 512KB —— 首条消息前面可能有很长一条，
  固定 32KB 头窗口会把那一行截断，JSON 解不开就没标题了，这是实测踩到的）。
- `session/load` → 找到文件 → 起引擎时带 `--session <文件>` → `get_messages` 取历史 →
  逐条 `connection.client.notify(session/update, ...)` 重放（user / agent 文本 / thinking / tool_call / tool_call_update）。
  只重放「做过什么」，system / bashExecution / custom 跳过（硬映射会让客户端渲染错位）。
- 我们的 sessionId **就是引擎的 sessionId**：`createSession()` 起完引擎先问一句 `get_state`
  拿 `sessionId` / `sessionFile` / `sessionName`（15s 超时），拿不到才用临时 UUID。
  不这样做的话 `session/list` 列出来的 id 和 `session/load` 传入的 id 对不上。
- 注意：引擎是**第一次落消息才写 jsonl** —— 刚 `session/new` 完还没说话的会话不会出现在 `list` 里。

其它三个会话管理方法（都已实现）：

| 方法 | 做什么 | 落点 |
|---|---|---|
| `session/resume` | 接管旧会话**但不重放历史**（`load` 的减配版：给「能续上、但不想重放」的客户端） | 同一个 `--session <文件>`，少一个重放循环 |
| `session/set_title` | 改名（`{sessionId, title}`，返回**归一化后**存下的标题；空标题回 `-32602`，不存在回 `-32002`） | 在跑的会话走引擎 RPC `set_session_name`；**不在跑的**往会话文件追加一条 `session_info`（带 `id`/`parentId`），`session/list` 立刻看得到 |
| `session/delete` | 删会话文件（不可逆） | 在跑的会话先 `disposeSessionAndWait()` 等引擎退出再 `unlink` —— 不等的话引擎收尾还会把文件写回来 |

两个坑：`methods.agent.session` 里是 `setTitle`（camelCase，不是 `set_title`）；
`session/delete` 服务端对不存在的会话回 `-32002`，但 ACP 客户端 SDK 把它**当成功**处理
（「删一个本来就不存在的会话，结果状态一样」），所以客户端侧不会再抛。

## 模型：`models` + `configOptions` 两种形状都得给

`session/new`（以及 `load` / `resume`）的返回里同时带两样：

| 形状 | 谁读它 |
|---|---|
| `models: { currentModelId, availableModels: [{ modelId, name }] }` | ACP 规范的模型状态；paseo 的 `acp-agent.ts` 用 `deriveModelDefinitionsFromACP` 读它 |
| `configOptions` 里 `category: "model"` 的 `select` | **`@getpaseo/plugin/server/acp` 只读这个**（`connection.ts: toProviderCatalog` 不看 `response.models`） |

两样都要给：只给 `models`，桌面端「Lyu (serve)」那个 provider 会一直显示 **Models: 0**
（实测就是这个坑），因为插件那条路是从 `configOptions` 里 `selectOptions(modelOption(options))`
推的。模型 id 对外统一用 `provider/model-id` 编码（引擎的 `set_model` 要 provider + modelId 两个参数），
回来再拆开。

切模型两条路都接：

| 方法 | 说明 |
|---|---|
| `session/set_config_option`（`{sessionId, configId: "model", value}`） | 稳定路线，插件/桌面端模型选择器走这条；回新的 `configOptions` |
| `session/set_model`（`{sessionId, modelId}`） | ACP 的 unstable 方法（本引擎 SDK 没它的常量，按字符串注册 + 透传 parser） |

两条都落到引擎 RPC `set_model`，失败时 `availableModels` 原样保留（不假装切成功）。

## 一个 `lyu serve`，两种协议：ACP over HTTP / WebSocket

`lyu serve` 除了 REST + SSE，还在 `/acp` 上挂了**完整的 ACP**（用 SDK 的
`AcpServer` + `createNodeHttpHandler` / `createNodeWebSocketUpgradeHandler`）。

意义：ACP 本来是「每个客户端各起一个 `lyu acp` 子进程」。挂到 `lyu serve` 上之后，
编辑器连的是**一个常驻服务** —— 一次 `session/list` 看到的就是磁盘上的全部会话（跨目录），
随口 `session/load` 接上，不用自己起进程。

- 每个客户端连接一个独立的 acp-agent（各自往自己的连接推通知），但**共享同一个
  `SessionRuntime`** —— 也就是同一批会话进程 + 单写者队列
- 连接断开时把 `runtime.on("event")` 的监听器拆掉（不然多连接会越堆越多）
- 非 `/acp` 的 WebSocket 升级请求直接 `socket.destroy()`
- 依赖：多了 `ws`（服务端 WebSocket 实现；ACP SDK 只带客户端那半边）

```js
// 客户端连线示例（SDK 自带客户端流）
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
```

## 会话占用（单写者声明）

引擎的 session-manager **没有锁** —— 同一份 jsonl 可以被两个进程同时追加写（上下文树会交错）。
所以传输层自己挡一层：谁打开会话，谁在旁边写一个 `<会话文件>.lock`（`{pid, startedAt, sessionId, cwd}`），
关闭时删掉（`bin/runtime/session-lock.js`）。

- 打开前看有没有**活着的**持有者（`process.kill(pid, 0)`）：有 → 拒绝；
  持有者进程已死 → 视为陈旧锁，直接接管（引擎崩溃留下的锁不用手动清）
- ACP：`session/load` / `session/resume` → `-32000`（data 带 `pid`）；`session/delete` 同样拒
- HTTP：`POST /sessions { sessionId }` 与 `DELETE /sessions/:id?history=1` → `409`
- 写锁失败不阻断使用（锁是保护，不是准入）
- 边界：只在**走我们传输层的进程之间**有效。直接 `lyu` TUI 打开同一个会话不受约束（引擎自身无锁）

## 测试

不需要 LLM（假引擎 `test/fake-rpc-engine.mjs` 只说 RPC 协议）：

```bash
cd packages/agent
node test/token-estimate.test.mjs   # roadmap #2 的两条补丁
node test/acp.e2e.mjs               # 用官方 ACP 客户端 SDK 走真协议（含审批 4 个场景）
node test/serve.e2e.mjs             # HTTP + SSE（含审批、GET /sessions、404、409 占用）
node test/acp-serve.e2e.mjs         # ACP over HTTP + WebSocket（连 /acp 走完 initialize/prompt）
node test/session-lock.test.mjs     # 会话占用声明（claim / 陈旧锁 / 只删自己那份）
node test/session-load.e2e.mjs      # session/list/load/resume/set_title/delete（含大文件标题、占用拒载）
```

## 还没做的

- 沙箱：guard 是**规则匹配**（危险命令 + 敏感文件 + 可选写作用域），不是 OS 级沙箱。
