# `lyu acp` / `lyu serve`

> This document lives in the repo-level `docs/`: `packages/agent/docs/` is a vendor directory and
> `scripts/vendor.mjs` rewrites it wholesale every time. — Two transports, one Runtime

The engine only has `--mode text|json|rpc`. These two commands are **thin transports wrapped around
RPC mode**, not a new agent:

```
                ┌── stdio JSON-RPC (ACP v1) ──▶ lyu acp    for editors that speak ACP, e.g. Zed
SessionRuntime ─┤
(single-writer   └── HTTP + SSE ───────────────▶ lyu serve  for direct connections from web/desktop clients
 queue + standard
 event stream)
```

## Layers

| File | What it does |
|---|---|
| `bin/runtime/rpc-client.js` | Spawns the `lyu --mode rpc` child process, sends commands and receives responses/events as JSONL |
| `bin/runtime/session-runtime.js` | **One serial queue per session** (no concurrent writes to the same session) + event normalisation |
| `bin/runtime/acp-agent.js` | Standard events → ACP `session/update`; ACP requests → RPC calls |
| `bin/lyu-acp.js` | stdio entry point (`@agentclientprotocol/sdk`'s `agent()` + `ndJsonStream`) |
| `bin/lyu-serve.js` | HTTP + SSE entry point |

**Why a single-writer queue is mandatory**: the session file is an append-only tree; two prompts
writing at the same time would fork the context. A later prompt queues until the previous
`agent_settled`.

**Standard events** (shared by both transports, independent of ACP):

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

**Every event carries two more fields** (`bin/runtime/event-schema.js`):

| Field | Meaning |
|---|---|
| `kind` | The canonical public name `{domain}.{action}` (table below). `type` is unchanged so existing consumers need no edits |
| `processed_at` | When the runtime processed this event (ISO8601) |

| Internal `type` | Canonical `kind` |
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

**Session state machine** (the `status` of `session_status`): previously there was only an internal
`busy` boolean, so from the outside you could not tell whether a session was running or idle. Now
there are four values:

```
idle  ──prompt──▶  running  ──turn ends──▶  idle (with stop_reason)
  │                   │
  │                   └── error ──▶ failed (can still take another prompt)
  └── engine process exits ──▶ completed (terminal) / failed (non-zero exit, killed by signal)
```

Illegal transitions (e.g. events arriving out of order) **do not take effect** but do not throw —
a conservative "do nothing" beats taking the session down.

## `lyu acp`

```bash
lyu acp                      # engine arguments are passed through as-is
lyu acp --model gpt-6.2-sol
```

ACP methods: `initialize` / `session/new` / `session/list` / `session/load` / `session/resume` /
`session/set_title` / `session/delete` / `session/prompt` / `session/cancel` /
`session/set_config_option` / `session/set_model`.

`initialize` advertises `loadSession: true` and
`sessionCapabilities: { list, resume, title, delete }`. Event mapping:

| Engine event | ACP `session/update` |
|---|---|
| `message_update{text_delta}` | `agent_message_chunk` |
| `message_update{thinking_delta}` | `agent_thought_chunk` |
| `tool_execution_start` | `tool_call` (`kind` mapped by tool name: read/ls→read, edit/write→edit, grep/find→search, bash→execute) |
| `tool_execution_end` | `tool_call_update` (`completed` / `failed`) |

## `lyu serve`

```bash
lyu serve --port 8790 --host 127.0.0.1     # defaults: 8790 / 127.0.0.1
```

| Endpoint | Description |
|---|---|
| `GET /health` | `{ ok: true }` |
| `GET /sessions` | → `{ sessions: [{ sessionId, cwd, title, updatedAt, running, status }] }` (`?cwd=` limits to that directory; sessions not running in this process report `running=false` / `status=null`) |
| `POST /sessions` `{ cwd, model? }` | → `201 { sessionId }`; passing `{ sessionId }` takes over an existing session on disk → `200` |
| `POST /sessions/:id/title` `{ title }` | Rename → `{ title }` (for a session that is not running, appends a `session_info` line) |
| `GET /sessions/:id/events` | SSE, `event: <type>` + `data: <standard event JSON>` (the payload carries `kind` and `processed_at`) |
| `GET /sessions/:id/state` | → `{ sessionId, status }` (so a client that just connected can ask "what state is it in" without reading the SSE history) |
| `POST /sessions/:id/prompt` `{ text }` | → `202 { accepted: true }`; add `?wait=1` to wait for the turn to end and get `{ stopReason }` |
| `POST /sessions/:id/cancel` | Interrupt the current turn |
| `POST /sessions/:id/permission` `{ requestId, confirmed }` | Answers a `permission_request` from the SSE stream; already answered or timed out → `409` |
| `DELETE /sessions/:id` | Stops the session and kills the engine child process (**leaves files on disk alone**); add `?history=1` to delete the session file too (irreversible) |
| `POST/GET/DELETE /acp` | **ACP over Streamable HTTP** (the same `session/*` methods) |
| `ws://host:port/acp` | **ACP over WebSocket** (same) |

### Approvals (ask-level operations from guard)

In `--mode rpc` the engine has `ctx.hasUI` true, so pi-guard's ask-level operations call
`ctx.ui.confirm` — which sends `extension_ui_request{method:"confirm"}` and then **waits for an
answer**. Without an answer it hangs, so the transport must reply with `extension_ui_response`:

```
engine extension_ui_request(confirm)
  └─ SessionRuntime normalises it into permission_request{requestId,title,message}
       ├─ lyu acp  → ACP session/request_permission (allow_once / allow_always / reject_once)
       └─ lyu serve → an SSE permission_request event + POST /sessions/:id/permission
             the result always returns to SessionRuntime.respondPermission() → extension_ui_response
```

- **Session-level approval (`allow_always`)**: guard writes the rule id into the confirm title
  (`需要确认（write-outside）`), and `session-runtime` extracts the rule from the title. When the
  user picks "allow for this session", the rule is recorded in `session.allowedRules` and later
  requests for the same rule **no longer bother the user** — they are approved directly and a
  `permission_result{auto:true, rule}` is emitted. On the HTTP side:
  `POST /sessions/:id/permission` with `{ requestId, confirmed: true, always: true }`.
  It only lives for this session (a new session starts over); for a permanent exemption add the
  rule to `allow` in `guard.json`.
- Nobody answers: after `LYU_PERMISSION_TIMEOUT_MS` (default 120s) it replies **deny** and emits
  `permission_result{timedOut:true}`.
- Client does not support it / disconnects: deny (permission decisions are always fail-closed).
- `select` / `input` / `editor` UI requests cannot be presented by us → reply `cancelled`
  immediately rather than leaving the extension hanging.
- `notify` / `setStatus` / `setWidget` need no answer and are dropped.

The scope of writes is decided by guard (with `PI_GUARD_WRITE_SCOPE=cwd` only the session directory
plus `guard.json`'s `allowWrite` is allowed; otherwise it only asks when writing sensitive
credential files). The default is `any`: under headless, "ask before writing anywhere" would mean
nothing can be done at all.

## Historical sessions: `session/list` + `session/load`

The engine has no "list sessions" RPC command — a session is just a jsonl on disk:

```
<agentDir>/sessions/<mangled cwd>/<ISO time>_<sessionId>.jsonl
```
(the first line is a header giving `id` / `cwd` / `timestamp`; a `session_info` entry is the name the
user changed in the TUI)

- `bin/runtime/session-store.js` reads only **the head and the tail**: the header from the head, the
  `session_info` from the tail; without a name it uses the first user message as the title (**scanning
  block by block up to 512KB** — the first message may be preceded by a very long entry, and a fixed
  32KB head window would cut that line in half, leaving unparsable JSON and therefore no title; this
  was found by measurement).
- `session/load` → find the file → start the engine with `--session <file>` → `get_messages` for the
  history → replay one by one via `connection.client.notify(session/update, ...)` (user / agent text /
  thinking / tool_call / tool_call_update). Only "what was done" is replayed; system / bashExecution /
  custom are skipped (a hard mapping would make the client render out of order).
- Our sessionId **is the engine's sessionId**: after `createSession()` starts the engine it first asks
  `get_state` for `sessionId` / `sessionFile` / `sessionName` (15s timeout), and only falls back to a
  temporary UUID if that fails. Otherwise the ids listed by `session/list` would not match the ids
  passed to `session/load`.
- Note: the engine **only writes the jsonl once the first message lands** — a session that has just
  been `session/new`-ed and has not said anything yet does not appear in `list`.

The other three session-management methods (all implemented):

| Method | What it does | Where it lands |
|---|---|---|
| `session/resume` | Takes over an old session **without replaying history** (a `load` lite for clients that want to continue without the replay) | The same `--session <file>`, minus the replay loop |
| `session/set_title` | Rename (`{sessionId, title}`, returns the **normalised** title that was stored; an empty title returns `-32602`, an unknown session `-32002`) | A running session goes through the engine RPC `set_session_name`; a session **not** running gets a `session_info` entry appended to the session file (with `id`/`parentId`), visible in `session/list` immediately |
| `session/delete` | Deletes the session file (irreversible) | For a running session, `disposeSessionAndWait()` first and `unlink` after the engine exits — otherwise the engine's shutdown writes the file right back |

Two traps: in `methods.agent.session` it is `setTitle` (camelCase, not `set_title`); and
`session/delete` returns `-32002` server-side for a session that does not exist, but the ACP client
SDK treats that **as success** ("deleting a session that was never there leaves the same state"), so
the client side does not throw.

## Models: you must provide both `models` and `configOptions`

The response of `session/new` (and `load` / `resume`) carries both:

| Shape | Who reads it |
|---|---|
| `models: { currentModelId, availableModels: [{ modelId, name }] }` | The ACP spec's model state; paseo's `acp-agent.ts` reads it with `deriveModelDefinitionsFromACP` |
| The `select` with `category: "model"` in `configOptions` | **`@getpaseo/plugin/server/acp` reads only this** (`connection.ts: toProviderCatalog` ignores `response.models`) |

Both are required: with only `models`, the desktop's "Lyu (serve)" provider shows **Models: 0**
forever (this was measured), because that path derives from
`selectOptions(modelOption(options))` inside `configOptions`. Model ids are encoded as
`provider/model-id` externally (the engine's `set_model` wants provider and modelId separately) and
split again on the way back.

Both ways of switching models are wired:

| Method | Description |
|---|---|
| `session/set_config_option` (`{sessionId, configId: "model", value}`) | The stable route; plugin/desktop model pickers use this one; returns the new `configOptions` |
| `session/set_model` (`{sessionId, modelId}`) | ACP's unstable method (this engine's SDK has no constant for it, so it is registered by string with a pass-through parser) |

Both land on the engine RPC `set_model`; on failure `availableModels` is left as-is (no pretending
the switch succeeded).

## One `lyu serve`, two protocols: ACP over HTTP / WebSocket

Besides REST + SSE, `lyu serve` mounts **the full ACP** on `/acp` (using the SDK's `AcpServer` +
`createNodeHttpHandler` / `createNodeWebSocketUpgradeHandler`).

Why that matters: ACP was originally "one `lyu acp` child process per client". Once it is mounted on
`lyu serve`, an editor connects to **one long-running service** — a single `session/list` shows every
session on disk (across directories), and `session/load` picks one up without spawning a process.

- Each client connection gets its own acp-agent (pushing notifications to its own connection), but
  they **share one `SessionRuntime`** — i.e. the same set of session processes and the same
  single-writer queue
- The `runtime.on("event")` listener is removed when a connection closes (otherwise listeners pile up
  with each connection)
- WebSocket upgrade requests outside `/acp` get `socket.destroy()` immediately
- Dependency: `ws` was added (the server-side WebSocket implementation; the ACP SDK only ships the
  client half)

```js
// Client wiring example (client streams shipped with the SDK)
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
```

## Session ownership (the single-writer declaration)

The engine's session-manager **has no lock** — the same jsonl can be appended to by two processes at
once and the context tree interleaves. So the transport adds its own guard: whoever opens a session
writes a `<session file>.lock` next to it (`{pid, startedAt, sessionId, cwd}`) and removes it on
close (`bin/runtime/session-lock.js`).

- Before opening, look for a **live** holder (`process.kill(pid, 0)`): if there is one → refuse; if
  the holder is dead → treat it as a stale lock and take over (a lock left by a crashed engine needs
  no manual cleanup)
- ACP: `session/load` / `session/resume` → `-32000` (with `pid` in `data`); `session/delete` is
  refused the same way
- HTTP: `POST /sessions { sessionId }` and `DELETE /sessions/:id?history=1` → `409`
- Failing to take the lock does not block use (the lock is protection, not admission)
- Limits: this only holds **between processes that go through our transport**. Opening the same
  session directly in the `lyu` TUI is unconstrained (the engine itself has no lock)

## Tests

No LLM needed (the fake engine `test/fake-rpc-engine.mjs` only speaks the RPC protocol):

```bash
cd packages/agent
node test/token-estimate.test.mjs   # the two patches from roadmap #2
node test/acp.e2e.mjs               # the official ACP client SDK over the real protocol (4 approval scenarios)
node test/serve.e2e.mjs             # HTTP + SSE (approvals, GET /sessions, 404, 409 ownership)
node test/acp-serve.e2e.mjs         # ACP over HTTP + WebSocket (initialize/prompt over /acp)
node test/session-lock.test.mjs     # session ownership declarations (claim / stale lock / only deletes its own)
node test/session-load.e2e.mjs      # session/list/load/resume/set_title/delete (title from a large file, refusal on ownership)
```

## Not done yet

- Sandboxing: guard is **rule matching** (dangerous commands + sensitive files + an optional write
  scope), not an OS-level sandbox.
