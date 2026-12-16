# Trace：现状盘点与落地

> 目标形态：**一个 session 一条 trace**，内容就是这条 session 的完整会话记录（含全部工具调用）。

## 0. 先说清楚「原来有什么」

逐条查过代码和真实会话文件，结论是：**没有开箱即用的 trace，但原料几乎齐了**。

| 层 | 有什么 | 有没有接上 |
|---|---|---|
| 模型层（`pi-ai` + `pi-telemetry`） | 完整的 span 语义：`pi.ai.request` / `pi.ai.poll`、事件 `pi.ai.first_chunk` / `pi.ai.block`、指标 `pi.ai.request.duration` / `pi.ai.first_chunk.duration` / `pi.ai.tokens` / `pi.ai.cost` | **没接**。默认 `NOOP_TELEMETRY_CONTEXT`，全仓没有 `@opentelemetry/*` 依赖，没有任何 exporter |
| 扩展层 | 事件很全：`agent_start/end/settled`、`turn_start/end`、`tool_call`/`tool_result`、`message_*`、`before_provider_request`/`after_provider_response`、`session_*`；`ToolCallEvent` 按工具强类型，带 `parentToolCallId`；写出去的口子是 `pi.appendEntry(customType, data)` | 可用，未被用于 trace |
| 会话文件 | assistant 消息带 `durationMs` / `usage`（token+成本）/ `model` / `provider` / `responseId` / `stopReason`；工具结果带 `toolCallId` / `durationMs` / `isError`；每条 entry 有 `id` + `parentId` | **已经是 trace 形状**，没人消费 |
| `PI_TELEMETRY` | 只有 8 行：`isInstallTelemetryEnabled`，是**安装遥测**，与执行追踪无关 | —— |
| `/share` | 唯一现成的「会话上传」：POST 到 `https://radius.pi.dev/v1/artifacts`（title 写死 `Pi session`），上传内容包括 system prompt 与工具 schema。需要 `/login radius` 才有凭据，否则退 GitHub gist | 指向上游，**不该复用** |

所以「trace 就是把 session.jsonl 上报一下」这句话**形状上成立**：会话文件里每一步都自带耗时、token、成本、工具 id 与父子关系。缺的只是「选出来 + 送出去」。

## 1. 档 1：trace-recorder 扩展（已实现）

`packages/extensions-pi/extensions/trace-recorder.ts`，随 `@lyu/extensions` 一起加载，不动 core。

**做法：整包复制，不提炼。**
会话文件原样复制一份，另生成一份 manifest 索引。不做「改写成 span」，因为提炼会丢东西（工具参数、工具输出、上下文注入），而 trace 的价值恰恰在能完整回放。

**落盘布局**

```
<agentDir>/traces/<会话启动日期>/<sessionId>/
  session.jsonl   引擎会话文件的逐字节副本（含全部工具调用）
  trace.json      manifest + 步骤索引
```

> 日期取**会话文件名里的启动时间**，不是「今天」。否则跨天续聊会把同一个 session 散到多个日期目录，看起来像两条 trace。

**manifest 内容**：`traceId/sessionId/cwd/provider/model/startedAt/updatedAt`、`entries/assistantMessages/toolCalls/toolResults/toolErrors`、`usage{input,output,cacheRead,cacheWrite,cost}`、`modelMs/toolMs/wallMs`、`skills[]`（从 `read .../skills/<name>/SKILL.md` 认出来）、`byTool{次数,错误,耗时}`、`steps[]`（因果序：assistant → 它的 tool → result）。

**触发时机**：`agent_settled`（每回合结束，崩溃最多丢最后一回合）+ `session_shutdown`（退出兜底）。源文件 `size:mtime` 没变就整个跳过，避免长会话每回合整包复制。

**上传**：只有设了 `LYU_TRACE_ENDPOINT` 才发，默认只落本地。上传体是**一路 NDJSON**：第一行 manifest（`{"type":"trace",…}`），其后是会话原文逐行追加 —— 服务端既拿索引，也拿逐字节一致的原始记录。内容指纹没变不重复传。

| 环境变量 | 作用 |
|---|---|
| `LYU_TRACE` / `PI_TRACE` | `0/false/no/off` 关闭整个记录器 |
| `LYU_TRACE_DIR` / `PI_TRACE_DIR` | 覆盖落盘根目录 |
| `LYU_TRACE_ENDPOINT` / `PI_TRACE_ENDPOINT` | 开上传（HTTP POST） |
| `LYU_TRACE_TOKEN` / `PI_TRACE_TOKEN` | 上传带 `Authorization: Bearer` |

**命令**：`/trace` 看本次会话摘要，`/trace path` 只看目录，`/trace upload` 立即上传。

**失败策略**：一律不打断会话；但每类失败**只提醒一次**（`ui.notify` 警告），不静默降级。

## 2. 档 2 前置：能落盘的 telemetry adapter（已实现，未接线）

`packages/extensions-pi/src/trace/telemetry.ts`：`createTraceTelemetry()` 实现了上游 `@earendil-works/pi-telemetry` 的 `TelemetryContext`。

- span：父子关系、属性、事件（相对 span 起点的时间偏移）、links、`ok`/`error` 状态；抛错也会落地（否则失败请求在 trace 里消失）
- metrics：counter / upDownCounter / histogram，按 attributes 分桶聚合 `count/sum/min/max`，`flushMetrics()` 取走并清零
- propagation：`x-lyu-trace-id` / `x-lyu-span-id` 注入与还原，跨上下文父子链不断
- 认不出来的上下文**不伪造 link**（假 id 比没有更糟）

**类型级一致性**：`@earendil-works/pi-telemetry` 只是 devDependency，**钉死 1.10.0**（与引擎同版本，漂了校验就失去意义）。`test/telemetry.conformance.ts` + `tsconfig.json` 用 `tsc --noEmit` 证明它真的满足上游接口 —— 上游改接口这里就红。

**运行时语义自检**：`node scripts/check-trace-telemetry.ts`，6 项（父子关系、事件相对时间、抛错落地、指标聚合、propagation 往返、不伪造 link）。

**还差的那一步（只有一行）**：把 adapter 传进 `createModels({ telemetry })`。这需要改 vendored dist，属于 core 改动，按补丁纪律要单独评估。接上之后模型 span 会进同一个 trace。

> 说明：单机 trace 里模型 span 与会话文件是**重叠**的（`durationMs` + `usage` 已经在文件里）。档 2 真正的增量是**跨进程传播、采样、上报到平台**。

## 3. 验证（都是真跑，不是推断）

| 验证 | 结果 |
|---|---|
| 沙盒真回合（`LYU_CODING_AGENT_DIR` 隔离） | 产出 `traces/<date>/<sessionId>/{session.jsonl,trace.json}`；副本与原文件 **sha1 一致** |
| 数字自洽 | 2 次 bash → `toolCalls:2 toolResults:2`，步骤顺序 assistant→tool→result，`modelMs(35950) ≤ wallMs(36122)` |
| 上传 | 本地 sink 收到 1 次 POST，`content-type: application/x-ndjson`，`x-lyu-trace-id` 正确，`authorization` 正确；上传体首行 manifest，其余与会话原文逐字节一致 |
| 去重 | 两个落盘时机只产生 **1 次**上传 |
| `/trace` 命令 | 真实 TUI 里跑一回合后敲 `/trace`，正确打印 trace id / 路径 / 轮数 / 工具明细 / token / 成本 |
| adapter | `tsc --noEmit` 通过；负控（故意写错类型）报错；6 项语义自检通过 |

## 4. 已知限制（不藏）

1. **模型 span 还没有**：adapter 就绪但没接线，`spans.jsonl` 目前不存在。
2. **子代理是独立 trace**：每个子代理有自己的会话文件，因此各成一条 trace；跨 trace 的父子关系目前只体现在父会话的工具调用参数里，没有正式 linkage。要做「一个任务一条树」需要额外带 corr id。
3. **`durationMs` 缺失的单位**：有的 provider/工具不报耗时，manifest 就留空而不是用时间戳硬减（时间戳是落盘时刻，不等于执行时长）。
4. **`cost` 常常是 0**：内部 relay 不报价格时 `cost.totalFromProvider=false`，manifest 会是 `$0` 但 token 可信；`/trace` 里对此有明确提示，不会假装免费。
5. **上传没有重试队列**：失败只警告一次，本地副本始终在，可以事后用 `/trace upload` 重发。
