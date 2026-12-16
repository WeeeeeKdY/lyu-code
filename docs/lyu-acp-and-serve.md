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
permission_request              { raw }（扩展 UI 请求透传，权限用）
turn_done                       { stopReason }
```

## `lyu acp`

```bash
lyu acp                      # 引擎参数原样透传
lyu acp --model gpt-6.2-sol
```

ACP 方法：`initialize` / `session/new` / `session/prompt` / `session/cancel`。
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
| `POST /sessions` `{ cwd, model? }` | → `{ sessionId }` |
| `GET /sessions/:id/events` | SSE，`event: <type>` + `data: <标准事件 JSON>` |
| `POST /sessions/:id/prompt` `{ text }` | → `202 { accepted: true }`；加 `?wait=1` 则等 turn 结束回 `{ stopReason }` |
| `POST /sessions/:id/cancel` | 打断当前 turn |
| `DELETE /sessions/:id` | 结束会话、杀掉引擎子进程 |

## 测试

不需要 LLM（假引擎 `test/fake-rpc-engine.mjs` 只说 RPC 协议）：

```bash
cd packages/agent
node test/acp.e2e.mjs      # 用官方 ACP 客户端 SDK 走真协议
node test/serve.e2e.mjs    # HTTP + SSE
```

## 还没做的

- **权限策略**（roadmap #3）：现在 `permission_request` 只透传，ACP 的 `session/request_permission` 还没接。
- **session/load、session/list**：ACP 侧只做了 new / prompt / cancel，历史会话还不能从编辑器里挂上来。
