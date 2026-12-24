# Trace: where it stands and what shipped

> Target shape: **one trace per session**, whose content is that session's complete transcript
> (every tool call included).

## 0. First, what already existed

Every layer was checked in the code and in real session files. The conclusion: **there is no
ready-made trace, but almost all the raw material is there**.

| Layer | What it has | Wired up? |
| --- | --- | --- |
| Model layer (`pi-ai` + `pi-telemetry`) | Full span semantics: `pi.ai.request` / `pi.ai.poll`, events `pi.ai.first_chunk` / `pi.ai.block`, metrics `pi.ai.request.duration` / `pi.ai.first_chunk.duration` / `pi.ai.tokens` / `pi.ai.cost` | **No.** The default is `NOOP_TELEMETRY_CONTEXT`; there is no `@opentelemetry/*` dependency anywhere in the repo and no exporter at all |
| Extension layer | Rich events: `agent_start/end/settled`, `turn_start/end`, `tool_call`/`tool_result`, `message_*`, `before_provider_request`/`after_provider_response`, `session_*`; `ToolCallEvent` is strongly typed per tool and carries `parentToolCallId`; the write hook is `pi.appendEntry(customType, data)` | Available, unused by trace |
| Session file | Assistant messages carry `durationMs` / `usage` (tokens + cost) / `model` / `provider` / `responseId` / `stopReason`; tool results carry `toolCallId` / `durationMs` / `isError`; every entry has `id` + `parentId` | **Already trace-shaped**, nobody consumes it |
| `PI_TELEMETRY` | 8 lines only: `isInstallTelemetryEnabled`. That is **install telemetry**, unrelated to execution tracing | — |
| `/share` | The only existing "upload a session": POST to `https://radius.pi.dev/v1/artifacts` (title hardcoded to `Pi session`), and it uploads the system prompt and tool schemas too. Requires `/login radius` for credentials, otherwise it falls back to a GitHub gist | Points upstream, **should not be reused** |

So "a trace is just uploading session.jsonl" **holds in shape**: every step in the session file
already carries duration, tokens, cost, tool id and parent/child links. What is missing is only
"pick it out and send it".

## 1. Tier 1: the trace-recorder extension (implemented)

`packages/extensions-pi/extensions/trace-recorder.ts`, loaded with `lyu-extensions`, no core changes.

**Approach: copy the whole thing, do not distil.**
The session file is copied verbatim and a manifest index is generated alongside it. There is no
"rewrite into spans" step, because distilling loses information (tool arguments, tool output,
context injections) — and the whole value of a trace is being able to replay it completely.

**On-disk layout**

```
<agentDir>/traces/<session start date>/<sessionId>/
  session.jsonl   byte-for-byte copy of the engine session file (all tool calls included)
  trace.json      manifest + step index
```

> The date is taken from **the start time in the session file name**, not "today". Otherwise a
> conversation continued past midnight scatters one session across several date directories and
> looks like two traces.

**Manifest contents**: `traceId/sessionId/cwd/provider/model/startedAt/updatedAt`,
`entries/assistantMessages/toolCalls/toolResults/toolErrors`,
`usage{input,output,cacheRead,cacheWrite,cost}`, `modelMs/toolMs/wallMs`,
`skills[]` (recognised from `read .../skills/<name>/SKILL.md`),
`byTool{count,errors,ms}`, `steps[]` (causal order: assistant → its tool → result).

**When it runs**: `agent_settled` (end of each turn, so a crash loses at most the last turn) +
`session_shutdown` (fallback on exit). If the source file's `size:mtime` has not changed the whole
thing is skipped, so a long session does not get copied on every turn.

**Upload**: only when `LYU_TRACE_ENDPOINT` is set; local-only by default. The body is **NDJSON
throughout**: the first line is the manifest (`{"type":"trace",…}`), everything after it is the
session file appended line by line — the server gets both the index and a byte-identical record.
Nothing is re-sent when the content fingerprint has not changed.

| Environment variable | Effect |
|---|---|
| `LYU_TRACE` / `PI_TRACE` | `0/false/no/off` turns the whole recorder off |
| `LYU_TRACE_DIR` / `PI_TRACE_DIR` | Overrides the root directory |
| `LYU_TRACE_ENDPOINT` / `PI_TRACE_ENDPOINT` | Enables upload (HTTP POST) |
| `LYU_TRACE_TOKEN` / `PI_TRACE_TOKEN` | Sends `Authorization: Bearer` with the upload |

**Commands**: `/trace` shows this session's summary, `/trace path` shows the directory only,
`/trace upload` uploads now.

**Failure policy**: never interrupts the session; but each class of failure **is reported once**
(`ui.notify` warning) instead of silently degrading.

## 2. Prerequisite for tier 2: a telemetry adapter that can write to disk (implemented, not wired)

`packages/extensions-pi/src/trace/telemetry.ts`: `createTraceTelemetry()` implements the upstream
`@earendil-works/pi-telemetry` `TelemetryContext`.

- spans: parent/child relations, attributes, events (time offset relative to the span start),
  links, `ok`/`error` status; throwing still records the span (otherwise failed requests vanish
  from the trace)
- metrics: counter / upDownCounter / histogram, aggregated per attribute bucket as
  `count/sum/min/max`; `flushMetrics()` drains and resets them
- propagation: `x-lyu-trace-id` / `x-lyu-span-id` inject and restore, so parent links survive
  across contexts
- an unrecognised context **does not get a fabricated link** (a fake id is worse than none)

**Type-level conformance**: `@earendil-works/pi-telemetry` is a devDependency, **pinned to 1.10.0**
(same version as the engine — if it drifts the check means nothing). `test/telemetry.conformance.ts`
+ `tsconfig.json` use `tsc --noEmit` to prove it really satisfies the upstream interface — upstream
changing the interface turns this red.

**Runtime semantic self-check**: `node scripts/check-trace-telemetry.ts`, 6 checks (parent/child
relations, event relative time, throwing still recorded, metric aggregation, propagation round
trip, no fabricated link).

**The one step still missing (a single line)**: pass the adapter into
`createModels({ telemetry })`. That touches the vendored dist, i.e. a core change, so under the
patch discipline it has to be evaluated separately. Once wired, model spans land in the same trace.

> Note: in a single-process trace the model spans and the session file **overlap** (`durationMs` +
> `usage` are already in the file). The real gain of tier 2 is **cross-process propagation,
> sampling, and reporting to a platform**.

## 3. Verification (all actually run, not inferred)

| Check | Result |
|---|---|
| A real turn in a sandbox (`LYU_CODING_AGENT_DIR` isolated) | Produces `traces/<date>/<sessionId>/{session.jsonl,trace.json}`; the copy and the original have the **same sha1** |
| Numbers self-consistent | 2 bash calls → `toolCalls:2 toolResults:2`, step order assistant→tool→result, `modelMs(35950) ≤ wallMs(36122)` |
| Upload | The local sink received 1 POST, `content-type: application/x-ndjson`, correct `x-lyu-trace-id` and `authorization`; first body line is the manifest, the rest is byte-identical to the session file |
| Deduplication | The two write moments produce **1** upload |
| `/trace` command | Ran a turn in the real TUI and typed `/trace`: prints trace id / path / turns / per-tool detail / tokens / cost |
| Adapter | `tsc --noEmit` passes; a negative control (deliberately wrong type) errors; all 6 semantic checks pass |

## 4. Known limits (not hidden)

1. **No model spans yet**: the adapter is ready but not wired, so `spans.jsonl` does not exist.
2. **A subagent is its own trace**: each subagent has its own session file and therefore its own
   trace; the cross-trace parent link currently only shows up in the parent session's tool-call
   arguments, with no formal linkage. "One task, one tree" needs a correlation id.
3. **Missing `durationMs`**: some providers/tools report no duration, so the manifest leaves it
   empty instead of subtracting timestamps (timestamps are write time, not execution time).
4. **`cost` is often 0**: when an internal relay reports no pricing,
   `cost.totalFromProvider=false` and the manifest shows `$0` while the tokens are trustworthy;
   `/trace` says so explicitly rather than pretending the turn was free.
5. **No retry queue for uploads**: a failure warns once, the local copy always stays, and
   `/trace upload` can resend later.
