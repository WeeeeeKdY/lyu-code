/**
 * Workflow Extension for lyu-code
 *
 * /workflow — 打开本地前端页面，可视化编排多 agent 工作流
 *
 * 架构：
 *   - 命令启动本地 HTTP 服务（默认 18789）+ WebSocket
 *   - serve frontend/dist/ 下的静态文件
 *   - WebSocket 通道让前端和 Pi 通信
 *   - 前端发指令（addNode, connect, run, stop, ...）
 *   - 扩展执行操作，回传状态和结果
 *
 * 用法：
 *   /workflow        — 打开编辑器
 *   /workflow stop   — 关闭服务
 *
 * 人机协同（节点 agent 中途提问）：
 *   浏览器 UI ──ws run:answer──▶ 本服务 ──HTTP 200──▶ 子进程 ask_user 工具
 *        ▲                          │                            │
 *        └──ws run:needInput────────┘        agent 在同一个 session 里继续
 *   - 子进程（guard 扩展）拿 WORKFLOW_ASK_URL 打到 /api/ask，长轮询等回答
 *   - run 状态置 paused（编排暂停，节点仍 running），答完自动回 running
 *   - 超时 / 中止 / 子进程死掉 / 没人看页面 都会收敛，不会留下悬挂请求
 *
 * 环境变量：
 *   WORKFLOW_ASK_TIMEOUT_MS  单个提问的等待上限（默认 10 分钟）
 *   WORKFLOW_NODE_TIMEOUT_MS 单个节点的硬上限（默认 60 分钟）
 *   LYU_WORKFLOW_NO_OPEN=1   不自动打开浏览器（测试/无头）
 *   WORKFLOW_MAX_CONCURRENT  同时跑几个工作流（默认 3，超出的排队）
 *   WORKFLOW_AUTH_TOKEN      开令牌门禁并指定令牌；接口与 WS 都必须带它
 *   WORKFLOW_REQUIRE_TOKEN=1 开令牌门禁，令牌用端口文件里那把（0600，本用户可读）
 *
 * 安全边界：只监听 127.0.0.1；Host 必须是自己（挡 DNS rebinding）；带 Origin 的
 * 请求必须来自编辑器自己的源（挡网页对本机端口的跨站 WS/表单）。这三条默认生效，
 * 足以挡住「随便打开一个网页就被驱动我的 agent」。令牌是额外的、可选的第四层，
 * 用于本机还有别的用户/别的进程的场景——开了之后 Lyu 的固定地址按钮拿不到令牌，
 * 需要改用 /workflow 给出的链接。
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as os from "node:os";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  RUNS_DIR,
  flushAll as flushRunHistory,
  listRuns,
  observeRun,
  readRun,
  startRun,
  type ObservableState,
} from "./run-history.js";

const DEFAULT_PORT = 18789;
/**
 * 端口只有一个来源。
 *
 * 桌面端和隔离测试都要能指定别的端口，而硬编两处必然漂移 —— 所以统一从这里读，
 * 别处只许引用 `port` 变量。
 */
const CONFIGURED_PORT =
  Number(process.env.WORKFLOW_PORT ?? process.env.LYU_WORKFLOW_PORT) || DEFAULT_PORT;

// ─── Workflow 数据模型 ─────────────────────────────────────────────

interface WorkflowNode {
  id: string;
  type: "input" | "agent" | "if" | "for" | "output";
  label: string;
  config: {
    // agent
    systemPrompt?: string;
    model?: string;
    fallbackModels?: string[];   // 兑底模型链：主模型挂了（退出码非 0 / 超时）就按顺序换下一个
    subagentModel?: string;      // 本节点派出去的子代理默认用哪个模型
    allowSubagent?: boolean;     // 给本节点挂 spawn_subagent（默认不给）
    tools?: string[];            // 白名单模式：只允许这些工具
    disabledTools?: string[];    // 黑名单模式：禁用这些工具
    customTools?: CustomTool[];  // 通过 extension 注册的自定义工具
    extensions?: string[];       // 额外加载到本节点子进程的 pi 扩展（路径，支持 ~）
    mcpConfig?: string;          // MCP 配置文件路径（支持 ~）；不给就用 ~/.pi/agent/mcp.json
    maxLoops?: number;
    maxTokens?: number;
    // if: declarative condition; legacy JS expressions are rejected
    condition?: string;
    conditionOperator?: "contains" | "not_contains" | "equals" | "not_equals" | "is_empty" | "is_not_empty";
    conditionValue?: string;
    // for
    loopCount?: number;         // 循环次数（静态）
    loopExpr?: string;          // legacy; no longer executed
    breakCondition?: string;    // legacy; no longer executed
    loopBodyNodeIds?: string[]; // 循环体内节点 ID（子图）
  };
  position: { x: number; y: number };
}

interface CustomTool {
  name: string;
  description: string;
  type: "extension" | "builtin" | "mcp";
  source?: string;  // extension 名 / MCP server 名
  schema?: Record<string, unknown>;  // JSON Schema for parameters
}

interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  label?: string;           // e.g. "true" / "false" for if-node 分支
  sourcePort?: string;     // "out" | "true" | "false" | "body" | "done"
}

interface Workflow {
  id: string;
  name: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  globalMaxLoops: number;
  maxUpstreamLength: number; // 单个上游输出最大字符数，0=不限
  createdAt: number;
  updatedAt: number;
}

/** 节点 agent 抛给用户的问题（展示在浏览器 UI 里等待回答） */
interface PendingAskInfo {
  askId: string;
  nodeId: string;
  nodeLabel: string;
  question: string;
  options: string[];
  iteration?: number;
  askedAt: number;
}

/** /api/ask 上挂起的长轮询请求 */
interface PendingAsk extends PendingAskInfo {
  workflowId: string;
  res: http.ServerResponse;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
}

interface AskAnswer {
  answer?: string;
  cancelled?: boolean;
  timedOut?: boolean;
}

interface RunState {
  status: "idle" | "queued" | "running" | "paused" | "error" | "done";
  currentStep?: string;
  finalOutput?: string;
  error?: string;
  iteration: number;
  pendingAsks?: PendingAskInfo[];
  results: Record<string, {
    status: "pending" | "running" | "done" | "error" | "skipped";
    output?: string;
    error?: string;
    iterations?: number;
    asks?: { question: string; answer: string; timedOut?: boolean }[];
  }>;
}

// ─── 简易 WebSocket (RFC 6455, 最小实现) ──────────────────────────

function wsAcceptKey(key: string): string {
  return crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
}

interface WsClient {
  socket: import("node:stream").Duplex & { destroy: () => void };
  send: (data: string) => void;
}

// ─── 全局状态 ──────────────────────────────────────────────────────

let server: http.Server | null = null;
let port = CONFIGURED_PORT;
let piRef: ExtensionAPI | null = null;

/**
 * 本会话的模型注册表。
 *
 * 编辑器里的模型下拉不能写死：可用模型取决于这台机器上配了什么 provider/凭据。
 * 命令处理器每次运行都拿得到 ctx.modelRegistry，存在这里供 WS / HTTP 接口读。
 * （同样的服务被另一个会话 adopt 时，接口由拥有服务的那个进程答，用它的表。）
 */
let modelRegistryRef: ModelRegistry | null = null;

interface ModelOption {
  /** 传给节点子进程 --model 的形式：provider/id */
  value: string;
  id: string;
  name: string;
  provider: string;
}

/** 当前可用（有凭据）的 chat 模型；一个都没有时退回全表，不让下拉变空。 */
function listModels(): ModelOption[] {
  const registry = modelRegistryRef;
  if (!registry) return [];
  const available = registry.getAvailable();
  const models = available.length ? available : registry.getAll();
  return models
    .filter(m => !m.type || m.type === "chat")
    .map(m => ({ value: `${m.provider}/${m.id}`, id: m.id, name: m.name, provider: String(m.provider) }))
    .sort((a, b) => (a.provider === b.provider ? a.name.localeCompare(b.name) : a.provider.localeCompare(b.provider)));
}

const workflows = new Map<string, Workflow>();
const runStates = new Map<string, RunState>();
const runControllers = new Map<string, AbortController>();

/**
 * 并发上限与等待队列。
 *
 * 每个 workflow 各有自己的 RunState，本来就能并行；但没有上限时「连点五个运行」
 * 会同时拉起一堆 agent 子进程，谁也看不清进度，机器也可能被打满。超过上限的
 * 明确标成 queued 排进队列，等有运行结束时按顺序放行 —— 状态是用户看得见的，
 * 而不是静默丢弃。
 */
const MAX_CONCURRENT_RUNS = Math.max(1, Number(process.env.WORKFLOW_MAX_CONCURRENT ?? 3) || 3);
interface QueuedRun { wf: Workflow; state: RunState; input: string }
const runQueue: QueuedRun[] = [];

/**
 * 已占用的槽位数。
 *
 * 不能用「扫 runStates 里 status 是 running 的个数」来算：launchRun 把状态改成
 * running 之后，自己就会被数进去，于是永远判断成超限，再把同一个任务重新入队，
 * 死循环直到 OOM（真踩过）。槽位必须是显式计数。
 */
let activeRuns = 0;

function activeRunCount(): number {
  return activeRuns;
}

/** 有空位就把队头的放进来。launchRun 会自己加槽位，所以这里不预占。 */
function drainRunQueue(): void {
  while (runQueue.length && activeRuns < MAX_CONCURRENT_RUNS) {
    const job = runQueue.shift()!;
    launchRun(job.wf, job.state, job.input);
  }
}

/**
 * codemode 起的运行（单节点 / 整张图）也要占 workflow 的并发槽位，否则脚本里一个循环
 * 就能拉起十几个节点子进程。满了就等——这里没有页面可排队，等和排队的语义一样。
 */
async function waitForRunSlot(signal?: AbortSignal): Promise<void> {
  while (activeRuns >= MAX_CONCURRENT_RUNS) {
    if (signal?.aborted) throw new Error("已中止：没等到运行槽位");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  activeRuns++;
}

/** 归还槽位，顺手把排队等着的 workflow 放一个出来 */
function releaseRunSlot(): void {
  activeRuns = Math.max(0, activeRuns - 1);
  drainRunQueue();
}

/**
 * codemode 嵌套保护：层数由父进程通过 WORKFLOW_CM_DEPTH 传下去。
 * 节点子进程自己是不加载本扩展的（--no-extensions + 只放行 guard），但节点派的子代理
 * 会加载用户配置里的扩展，所以理论上可以自己套自己。返回当前层数。
 */
function codemodeDepthWithinLimit(): number {
  const depth = Number(process.env.WORKFLOW_CM_DEPTH ?? 0) || 0;
  const maxDepth = Math.max(1, Number(process.env.WORKFLOW_CM_MAX_DEPTH ?? 2) || 2);
  if (depth >= maxDepth) {
    throw new Error(
      `codemode 的 workflow 嵌套已达上限（${maxDepth} 层）：当前会话本身就跑在 workflow 节点里，不要再往下套。` +
        `把活在这层直接做完，或调大 WORKFLOW_CM_MAX_DEPTH。`,
    );
  }
  return depth;
}

/**
 * 这张图这次用多少轮循环预算。
 * 默认是用户在编辑器里配的那个值（存盘时写进图的 globalMaxLoops），参数显式给了才覆盖 ——
 * codemode 不该拿自己的默认值悄悄顶掉用户配的预算。没配就落到编辑器同样的默认 10。
 */
function effectiveMaxLoops(saved: { globalMaxLoops?: number }, override?: unknown): number {
  const clamp = (value: number) => Math.min(Math.max(1, Math.floor(value)), 100);
  const asked = Number(override);
  if (Number.isFinite(asked) && asked > 0) return clamp(asked);
  const configured = Number(saved?.globalMaxLoops);
  if (Number.isFinite(configured) && configured > 0) return clamp(configured);
  return 10;
}

/** 节点输出塞进 structuredContent 前截一下：整图所有节点全量吐给脚本会把上下文撑爆 */
function clipOutput(text: string, max = 4000): string {
  return text.length > max ? `${text.slice(0, max)}… [截断，原文 ${text.length} 字符]` : text;
}
const wsClients: WsClient[] = [];
const registeredCustomTools = new Map<string, CustomTool>();
const savedWorkflowDir = path.join(os.homedir(), ".pi", "agent", "workflows");

// 提问通道：runId -> 本次运行的调用令牌（防止本机其它进程乱答）
const runTokens = new Map<string, string>();
// askId -> 在途的长轮询请求
const pendingAsks = new Map<string, PendingAsk>();

const STREAM_THROTTLE_MS = 200;
const ASK_TIMEOUT_MS = Number(process.env.WORKFLOW_ASK_TIMEOUT_MS) || 10 * 60_000;
// 单个 agent 节点的硬上限；等待用户回答时子进程本身不设超时
const NODE_TIMEOUT_MS = Number(process.env.WORKFLOW_NODE_TIMEOUT_MS) || 60 * 60_000;

function savedPath(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error("无效的工作流 ID");
  return path.join(savedWorkflowDir, `${id}.json`);
}

function listSavedWorkflows() {
  if (!fs.existsSync(savedWorkflowDir)) return [];
  return fs.readdirSync(savedWorkflowDir).filter(name => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/.test(name))
    .map(name => {
      try {
        const wf = JSON.parse(fs.readFileSync(path.join(savedWorkflowDir, name), "utf8")) as Workflow;
        return { id: wf.id, name: wf.name, updatedAt: wf.updatedAt };
      } catch { return null; }
    }).filter((item): item is { id: string; name: string; updatedAt: number } => item !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

// ─── 广播 ──────────────────────────────────────────────────────────

function broadcast(type: string, data: unknown) {
  const msg = JSON.stringify({ type, data });
  for (const c of wsClients) {
    try { c.send(msg); } catch { /* ignore */ }
  }
  // 运行历史：引擎每次状态变化都从这个出口流出去，观察者挂在这里就够了，
  // 不用在每个分支里埋点（以后加新节点类型也不会漏记）。
  if (type === "run:state") {
    const payload = data as { workflowId?: string; state?: ObservableState } | null;
    if (payload?.workflowId && payload.state) observeRun(payload.workflowId, payload.state);
  }
}

// ─── 前端静态文件 ──────────────────────────────────────────────────

const MIME: Record<string, string> = {
  ".html": "text/html", ".js": "application/javascript", ".mjs": "application/javascript",
  ".css": "text/css", ".json": "application/json", ".png": "image/png",
  ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2",
};

function getFrontendDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(thisDir, "..", "frontend", "dist");
}

/** Host 必须是我们自己：挡 DNS rebinding（evil.com 解析到 127.0.0.1 也能过网络层）。 */
function hostPinned(req: http.IncomingMessage): boolean {
  return req.headers.host === `127.0.0.1:${port}`;
}

/**
 * 浏览器发来的请求，Origin 必须是编辑器自己的源——否则任意网页都能对本机端口发
 * WebSocket / 表单 POST（WS 完全不受 CORS 约束，这是最现实的一条攻击面）。
 * curl、子进程、Electron 里的 iframe 都不带或带自己的源，按规则放行/拒绝。
 */
function originTrusted(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function tokenOk(given: unknown): boolean {
  if (!authToken) return true;   // 没开令牌门禁
  if (typeof given !== "string" || given.length !== authToken.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(authToken));
}

/** 节点子进程用的接口，自带每个 run 的令牌，不吃全局门禁令牌。 */
function isNodeEndpoint(urlPath: string): boolean {
  return urlPath === "/api/ask" || urlPath === "/api/progress";
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse) {
  if (!hostPinned(req) || !originTrusted(req)) { res.writeHead(403); res.end(); return; }
  const frontendDir = getFrontendDir();
  const url = new URL(req.url ?? "/", "http://localhost");
  let urlPath = url.pathname;
  // 令牌只管接口：静态壳子（index.html）放开，否则页面自己加载资源时又得带令牌。
  // 读不到内容这件事由「不发 CORS 头」保证，写操作走 WS，WS 同样要令牌。
  const needsToken = urlPath.startsWith("/api/") && !isNodeEndpoint(urlPath);
  if (needsToken && !tokenOk(req.headers["x-workflow-token"] ?? url.searchParams.get("token"))) {
    res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("缺少或错误的令牌：用 /workflow 打开编辑器（链接里带令牌）");
    return;
  }

  // API 路由
  if (urlPath.startsWith("/api/")) {
    handleApi(req, res, urlPath, url);
    return;
  }

  // 静态文件
  if (urlPath === "/") urlPath = "/index.html";
  const filePath = path.resolve(frontendDir, `.${urlPath}`);

  try {
    if (filePath !== frontendDir && !filePath.startsWith(frontendDir + path.sep)) { res.writeHead(403); res.end(); return; }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("not file");
    const ext = path.extname(filePath);
    // 前端 HTML 是每次从磁盘读的，但浏览器会缓存：不给 Cache-Control，改完页面在旧标签里
  // 还是旧 JS，看起来像「改了没生效」。永远别缓存这个壳子。
  res.writeHead(200, {
    "Content-Type": (MIME[ext] || "application/octet-stream") + "; charset=utf-8",
    "Cache-Control": "no-store",
  });
    res.end(fs.readFileSync(filePath));
  } catch {
    // SPA fallback
    try {
      const fallback = path.join(frontendDir, "index.html");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(fs.readFileSync(fallback));
    } catch {
      res.writeHead(404);
      res.end("Not found — put frontend files in frontend/dist/");
    }
  }
}

function handleApi(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string, url: URL) {
  const ok = (d: unknown) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(d)); };

  if (urlPath === "/api/workflows") {
    ok([...workflows.values()].map(w => ({ id: w.id, name: w.name, nodeCount: w.nodes.length, globalMaxLoops: w.globalMaxLoops })));
  } else if (urlPath === "/api/status") {
    ok({ ok: true, workflows: workflows.size, clients: wsClients.length, pendingAsks: pendingAsks.size });
  } else if (urlPath === "/api/models") {
    ok({ models: listModels(), ready: modelRegistryRef !== null });
  } else if (urlPath === "/api/runs") {
    const rawLimit = Number(url.searchParams.get("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 20;
    ok({ runs: listRuns(limit), dir: RUNS_DIR });
  } else if (urlPath.startsWith("/api/runs/")) {
    const run = readRun(decodeURIComponent(urlPath.slice("/api/runs/".length)));
    if (!run) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "no such run" }));
      return;
    }
    ok(run);
  } else if (urlPath === "/api/ask") {
    void handleAsk(req, res, url);
  } else if (urlPath === "/api/progress") {
    void handleProgress(req, res, url);
  } else if (urlPath === "/api/pending" || urlPath === "/api/answer") {
    void handleAskBridge(req, res, urlPath === "/api/answer");
  } else {
    ok({ error: "not found" });
  }
}

// ─── 提问通道（节点 agent <-> 浏览器） ────────────────────────────

function askInfo(ask: PendingAsk): PendingAskInfo {
  const { askId, nodeId, nodeLabel, question, options, iteration, askedAt } = ask;
  return { askId, nodeId, nodeLabel, question, options, iteration, askedAt };
}

function readBody(req: http.IncomingMessage, limit = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** 结束一个在途提问：回写 HTTP、恢复 run 状态、记入节点结果 */
function settleAsk(ask: PendingAsk, answer: AskAnswer) {
  if (ask.settled) return;
  ask.settled = true;
  clearTimeout(ask.timer);
  pendingAsks.delete(ask.askId);

  const state = runStates.get(ask.workflowId);
  if (state) {
    state.pendingAsks = (state.pendingAsks ?? []).filter(a => a.askId !== ask.askId);
    const nodeResult = state.results[ask.nodeId];
    if (nodeResult) {
      nodeResult.asks = [...(nodeResult.asks ?? []), { question: ask.question, answer: answer.answer ?? "", timedOut: answer.timedOut }];
    }
    // 最后一个提问结束后才解除 paused；节点自身的 status 始终保持 running
    if (state.status === "paused" && !state.pendingAsks.length) state.status = "running";
    broadcast("run:state", { workflowId: ask.workflowId, state });
  }

  if (!ask.res.writableEnded) {
    try {
      ask.res.writeHead(200, { "Content-Type": "application/json" });
      ask.res.end(JSON.stringify(answer));
    } catch { /* 客户端已断开，忽略 */ }
  }
}

/** 运行中止 / 服务关闭时，把所有挂起的提问一口气结掉，避免子进程和前端卡死 */
function cancelAsksFor(workflowId: string, answer: AskAnswer = { cancelled: true }) {
  for (const ask of [...pendingAsks.values()]) {
    if (ask.workflowId === workflowId) settleAsk(ask, answer);
  }
}

/**
 * 节点进度缓冲：wfId → nodeId → 最近若干行。
 *
 * 为什么需要它：`lyu --print` 把整段回复攒到最后一次打印，节点 stdout 在跑的过程中
 * 是空的，页面上只能看到整体 RUNNING。真正的过程信号来自节点里的 guard 扩展上报的
 * 工具调用（见 wf-agent-guard 的 registerProgress）。
 */
const progressLines = new Map<string, Map<string, string[]>>();
const MAX_PROGRESS_LINES = 40;

function clearProgress(wfId: string) {
  progressLines.delete(wfId);
}

/** 往节点进度里加一行并推给页面（guard 走 HTTP 上报，服务端自己也用这个记事件）。 */
function pushProgressLine(wfId: string, nodeId: string, nodeLabel: string, line: string) {
  let perRun = progressLines.get(wfId);
  if (!perRun) { perRun = new Map(); progressLines.set(wfId, perRun); }
  const lines = perRun.get(nodeId) ?? [];
  lines.push(`${new Date().toLocaleTimeString("zh-CN", { hour12: false })} ${line}`);
  if (lines.length > MAX_PROGRESS_LINES) lines.splice(0, lines.length - MAX_PROGRESS_LINES);
  perRun.set(nodeId, lines);
  broadcast("run:nodeOutput", { workflowId: wfId, nodeId, nodeLabel, tail: lines.join("\n") });
}

async function handleProgress(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const wfId = url.searchParams.get("wf") ?? "";
  const token = url.searchParams.get("token") ?? "";
  // 进度是锦上添花，鉴权失败直接吞掉，不要给子进程任何错误反馈让它分心。
  if (!wfId || !token || token !== runTokens.get(wfId) || !runStates.has(wfId)) {
    res.writeHead(204).end();
    return;
  }

  let body: { line?: string };
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    res.writeHead(204).end();
    return;
  }
  const line = String(body.line ?? "").slice(0, 400);
  const nodeId = url.searchParams.get("node") ?? "";
  if (!line || !nodeId) {
    res.writeHead(204).end();
    return;
  }

  pushProgressLine(wfId, nodeId, url.searchParams.get("label") ?? nodeId, line);
  res.writeHead(204).end();
}

/**
 * 终端通道的 HTTP 桥：列挂着的提问 / 回答一个提问。
 *
 * 只在本机监听，但额外要求端口文件里的令牌。没有令牌的请求一律 403，
 * 免得任何一个本机进程都能替你回答 agent 的确认。
 */
async function handleAskBridge(req: http.IncomingMessage, res: http.ServerResponse, isAnswer: boolean) {
  const unauthorized = () => {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden" }));
  };
  if (req.headers["x-workflow-token"] !== answerToken) return unauthorized();

  if (!isAnswer) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ asks: [...pendingAsks.values()].map(askInfo) }));
    return;
  }

  let body: { askId?: string; answer?: string };
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "bad body" }));
    return;
  }
  const ask = pendingAsks.get(String(body.askId ?? ""));
  if (!ask) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "no such ask" }));
    return;
  }
  settleAsk(ask, { answer: String(body.answer ?? "") });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleAsk(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const wfId = url.searchParams.get("wf") ?? "";
  const token = url.searchParams.get("token") ?? "";
  if (!wfId || !token || token !== runTokens.get(wfId)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ answer: "提问通道鉴权失败。请基于合理假设继续，并在结论中标注待确认项。" }));
    return;
  }

  const state = runStates.get(wfId);
  if (!state || (state.status !== "running" && state.status !== "paused")) {
    res.writeHead(409, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ cancelled: true, answer: "本次运行已结束，提问已失效。请立即停止。" }));
    return;
  }

  let body: { question?: string; options?: unknown; nodeId?: string; nodeLabel?: string; iteration?: number };
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ answer: "提问内容无法解析。请基于合理假设继续。" }));
    return;
  }

  const question = String(body.question ?? "").trim();
  if (!question) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ answer: "提问内容为空。请基于合理假设继续。" }));
    return;
  }

  // 没人在看页面：不再直接让 agent 自己拿主意（那就等于提问功能只在开着编辑器时存在），
  // 改成把问题推到本会话并挂在 /workflow ask 里，从终端回答。
  if (wsClients.length === 0) {
    process.stderr.write(`[workflow] 无页面连接，提问转终端通道：${question.slice(0, 80)}\n`);
  }

  const ask: PendingAsk = {
    askId: crypto.randomUUID(),
    workflowId: wfId,
    nodeId: String(body.nodeId ?? state.currentStep ?? ""),
    nodeLabel: String(body.nodeLabel ?? body.nodeId ?? "Agent"),
    question: question.slice(0, 4000),
    options: Array.isArray(body.options) ? body.options.map((o) => String(o).slice(0, 200)).slice(0, 12) : [],
    iteration: typeof body.iteration === "number" ? body.iteration : undefined,
    askedAt: Date.now(),
    res,
    timer: setTimeout(() => { /* 被下面覆盖 */ }, 0),
    settled: false,
  };
  ask.timer = setTimeout(() => settleAsk(ask, { timedOut: true }), ASK_TIMEOUT_MS);
  pendingAsks.set(ask.askId, ask);

  // 终端通道的通知：不阻塞、不抢焦点，只是让人知道有事要答。
  if (wsClients.length === 0) {
    try {
      piRef?.sendMessage({
        customType: "workflow",
        display: true,
        content:
          `❓ 节点「${ask.nodeLabel}」需要你确认：\n${ask.question.slice(0, 500)}\n\n` +
          `回复：/workflow answer ${ask.askId} <你的回答>\n` +
          `（${Math.round(ASK_TIMEOUT_MS / 60000)} 分钟内不答则超时，agent 会基于假设继续）`,
      });
    } catch { /* 通知失败不能拖垮提问本身 */ }
  }

  // 整个 run 进入 paused（暂停的是"编排"，节点本身仍在等回答）
  state.status = "paused";
  state.pendingAsks = [...(state.pendingAsks ?? []), askInfo(ask)];
  broadcast("run:needInput", { workflowId: wfId, ...askInfo(ask) });
  broadcast("run:state", { workflowId: wfId, state });

  // 子进程被杀（abort/超时）时 HTTP 连接会断开：及时收敛，别留下悬挂请求
  res.on("close", () => { if (!res.writableEnded) settleAsk(ask, { cancelled: true }); });
}

// ─── WebSocket 消息处理 ────────────────────────────────────────────

function handleWsMessage(raw: string) {
  let msg: { type: string; data?: any; id?: string };
  try { msg = JSON.parse(raw); } catch { return; }

  try {
    switch (msg.type) {
    case "workflow:create": {
      const existing = runStates.get(msg.data?.id);
      if (existing?.status === "running") throw new Error("运行中不可修改工作流");
      const wf: Workflow = {
        id: msg.data?.id ?? crypto.randomUUID(),
        name: msg.data?.name ?? "Untitled Workflow",
        nodes: msg.data?.nodes ?? [],
        edges: msg.data?.edges ?? [],
        globalMaxLoops: msg.data?.globalMaxLoops ?? 10,
        maxUpstreamLength: msg.data?.maxUpstreamLength ?? 8000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      workflows.set(wf.id, wf);
      runStates.set(wf.id, { status: "idle", iteration: 0, results: {} });
      broadcast("workflow:created", wf);
      break;
    }

    case "workflow:update": {
      const wf = workflows.get(msg.data?.id);
      if (runStates.get(msg.data?.id)?.status === "running") throw new Error("运行中不可修改工作流");
      if (wf) { Object.assign(wf, msg.data, { updatedAt: Date.now() }); broadcast("workflow:updated", wf); }
      break;
    }

    case "workflow:delete": {
      cancelAsksFor(msg.data?.id);
      runControllers.get(msg.data?.id)?.abort();
      runControllers.delete(msg.data?.id);
      workflows.delete(msg.data?.id);
      runStates.delete(msg.data?.id);
      broadcast("workflow:deleted", { id: msg.data?.id });
      break;
    }

    case "node:add": {
      const wf = workflows.get(msg.data?.workflowId);
      if (wf) { wf.nodes.push(msg.data.node); wf.updatedAt = Date.now(); broadcast("workflow:updated", wf); }
      break;
    }

    case "node:update": {
      const wf = workflows.get(msg.data?.workflowId);
      if (wf) { const i = wf.nodes.findIndex(n => n.id === msg.data.node.id); if (i >= 0) { wf.nodes[i] = { ...wf.nodes[i], ...msg.data.node }; wf.updatedAt = Date.now(); broadcast("workflow:updated", wf); } }
      break;
    }

    case "node:remove": {
      const wf = workflows.get(msg.data?.workflowId);
      if (wf) {
        wf.nodes = wf.nodes.filter(n => n.id !== msg.data.nodeId);
        wf.edges = wf.edges.filter(e => e.source !== msg.data.nodeId && e.target !== msg.data.nodeId);
        wf.updatedAt = Date.now();
        broadcast("workflow:updated", wf);
      }
      break;
    }

    case "edge:add": {
      const wf = workflows.get(msg.data?.workflowId);
      if (wf) { wf.edges.push(msg.data.edge); wf.updatedAt = Date.now(); broadcast("workflow:updated", wf); }
      break;
    }

    case "edge:remove": {
      const wf = workflows.get(msg.data?.workflowId);
      if (wf) { wf.edges = wf.edges.filter(e => e.id !== msg.data.edgeId); wf.updatedAt = Date.now(); broadcast("workflow:updated", wf); }
      break;
    }

    case "workflow:run": {
      const wfId = msg.data?.workflowId;
      const wf = workflows.get(wfId);
      // 以前这里直接 break：点「运行」没反应，用户只能猜。现在说清楚为什么没跑。
      if (!wf) {
        broadcast("workflow:error", { message: "找不到这个工作流（可能已被删除或尚未保存）" });
        break;
      }
      if (runStates.get(wfId)?.status === "running") {
        broadcast("workflow:error", { message: "这个工作流正在运行，等它结束或先停止" });
        break;
      }
      if (runStates.get(wfId)?.status === "paused") {
        broadcast("workflow:error", { message: "这个工作流正卡在提问上：先在页面上或 /workflow ask 里回答，或停止后再重跑" });
        break;
      }

      validateWorkflow(wf);
      const input = String(msg.data?.input ?? "").trim();
      if (!input) throw new Error("请输入本次运行的用户输入");
      cancelAsksFor(wfId); // 清掉上一次运行残留的悬挂提问
      const state: RunState = { status: "running", iteration: 0, results: {}, pendingAsks: [] };
      for (const n of wf.nodes) state.results[n.id] = { status: "pending" };
      startRun({
        runId: crypto.randomUUID(),
        workflowId: wfId,
        workflowName: wf.name,
        input,
        nodeLabels: Object.fromEntries(wf.nodes.map(n => [n.id, n.label])),
        workflowSnapshot: wf,
      });
      launchRun(wf, state, input);
      break;
    }

    // 续跑/重试：把历史里已成功的节点填回去，从出错节点（或指定节点）往后重算。
    case "workflow:resume": {
      const record = readRun(String(msg.data?.runId ?? ""));
      if (!record) throw new Error("找不到这次运行记录");
      if (runStates.get(record.workflowId)?.status === "running") {
        throw new Error("这个工作流正在运行，先停止再重试");
      }

      // 定义优先用内存里的（用户可能改过），没有就用运行时的快照重建。
      let wf = workflows.get(record.workflowId);
      if (!wf) {
        const snapshot = record.workflowSnapshot as Workflow | undefined;
        if (!snapshot?.nodes || !Array.isArray(snapshot.edges)) {
          throw new Error("运行记录里没有工作流定义，无法重试");
        }
        wf = snapshot;
        workflows.set(wf.id, wf);
        broadcast("workflow:created", wf);
      }
      validateWorkflow(wf);

      const requested = msg.data?.nodeId ? String(msg.data.nodeId) : undefined;
      const startNodeId = requested
        ?? record.currentStep
        ?? Object.keys(record.nodes).find(id => record.nodes[id]?.status === "error")
        ?? Object.keys(record.nodes).find(id => record.nodes[id]?.status !== "done");
      if (!startNodeId || !wf.nodes.some(n => n.id === startNodeId)) {
        throw new Error("不知道该从哪个节点重试");
      }

      const replay = downstreamOf(wf, startNodeId);
      const state: RunState = { status: "running", iteration: 0, results: {}, pendingAsks: [] };
      for (const node of wf.nodes) {
        const saved = record.nodes[node.id];
        const reuse = saved && !replay.has(node.id) && (saved.status === "done" || saved.status === "skipped");
        state.results[node.id] = reuse
          ? {
              status: saved.status === "skipped" ? "skipped" : "done",
              output: saved.output,
              iterations: saved.iterations,
            }
          : { status: "pending" };
      }

      cancelAsksFor(wf.id);
      startRun({
        runId: crypto.randomUUID(),
        workflowId: wf.id,
        workflowName: wf.name,
        input: record.input,
        nodeLabels: Object.fromEntries(wf.nodes.map(n => [n.id, n.label])),
        workflowSnapshot: wf,
        resumedFrom: record.runId,
      });
      launchRun(wf, state, record.input);
      break;
    }

    case "workflow:stop": {
      const wfId = msg.data?.workflowId;
      const state = runStates.get(wfId);
      cancelAsksFor(wfId, { cancelled: true }); // 先把挂着的提问结掉，子进程才会退出
      runControllers.get(wfId)?.abort();
      runControllers.delete(wfId);
      runTokens.delete(wfId);
      const queuedAt = runQueue.findIndex(job => job.wf.id === wfId);
      if (queuedAt >= 0) runQueue.splice(queuedAt, 1);   // 排队中的也要能撤掉
      if (state) { state.status = "idle"; state.pendingAsks = []; broadcast("run:state", { workflowId: wfId, state }); }
      break;
    }

    case "run:answer": {
      const ask = pendingAsks.get(String(msg.data?.askId ?? ""));
      if (!ask) throw new Error("该提问已失效（可能已超时或运行已结束）");
      settleAsk(ask, { answer: String(msg.data?.answer ?? "") });
      break;
    }

    case "workflow:save": {
      const wf = msg.data?.workflow;
      if (runStates.get(wf?.id)?.status === "running") throw new Error("运行中不可保存工作流");
      if (!wf || typeof wf.name !== "string" || !Array.isArray(wf.nodes) || !Array.isArray(wf.edges)) {
        throw new Error("工作流格式无效");
      }
      const id = typeof wf.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(wf.id) ? wf.id : crypto.randomUUID();
      const file = savedPath(id);
      const previous = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as Workflow : undefined;
      const saved: Workflow = {
        id, name: wf.name.slice(0, 120), nodes: wf.nodes, edges: wf.edges,
        // 以前这里写死 1（当时这个字段没人读，无所谓）。现在它真的能提前循死循环，
        // 保存时丢掉用户设的值会让回边第二轮就被提前掉。
        globalMaxLoops: Number.isFinite(Number(wf.globalMaxLoops)) && Number(wf.globalMaxLoops) > 0
          ? Math.min(Math.floor(Number(wf.globalMaxLoops)), 100)
          : 10,
        maxUpstreamLength: wf.maxUpstreamLength ?? 8000,
        createdAt: previous?.createdAt ?? Date.now(), updatedAt: Date.now(),
      };
      validateWorkflow(saved, false);
      fs.mkdirSync(savedWorkflowDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify(saved, null, 2), { mode: 0o600 });
      workflows.set(id, saved);
      runStates.set(id, { status: "idle", iteration: 0, results: {} });
      broadcast("workflow:saved", { workflow: saved, saved: listSavedWorkflows() });
      break;
    }
    case "workflow:list": {
      broadcast("workflow:list", { saved: listSavedWorkflows() });
      break;
    }
    case "workflow:load": {
      if (runStates.get(msg.data?.id)?.status === "running") throw new Error("运行中不可读取工作流");
      const file = savedPath(String(msg.data?.id ?? ""));
      const loaded = JSON.parse(fs.readFileSync(file, "utf8")) as Workflow;
      validateWorkflow(loaded, false);
      workflows.set(loaded.id, loaded);
      runStates.set(loaded.id, { status: "idle", iteration: 0, results: {} });
      broadcast("workflow:loaded", loaded);
      break;
    }
    case "agent:send": {
      if (piRef) {
        piRef.sendUserMessage(msg.data?.message ?? "", { deliverAs: "followUp" });
      }
      break;
    }

    // ─── 模型列表 ────────────────────────────────
    case "model:list": {
      broadcast("model:list", { models: listModels(), ready: modelRegistryRef !== null });
      break;
    }

    // ─── 工具管理 ────────────────────────────────
    case "tool:list": {
      const builtinTools = [
        { name: "read", description: "Read file contents", type: "builtin" },
        { name: "write", description: "Write file contents", type: "builtin" },
        { name: "edit", description: "Edit file with exact text replacement", type: "builtin" },
        { name: "bash", description: "Execute bash commands", type: "builtin" },
        { name: "grep", description: "Search files by pattern", type: "builtin" },
        { name: "glob", description: "Find files by glob pattern", type: "builtin" },
        { name: "web_search", description: "Search the web", type: "builtin" },
      ];
      // 这台机器上真的配了哪些 MCP 服务器就列哪些。以前这里只有一个写死的 "mcp" 标签，
      // 用户配的 notion / blender 之类根本不在列表里 —— 「我们的 MCP 呢」。
      const mcpConfig = defaultMcpConfig();
      const mcpServers = mcpConfig ? readMcpServers(mcpConfig) : null;
      for (const [name, raw] of Object.entries(mcpServers ?? {})) {
        const description = (raw as { description?: unknown } | null)?.description;
        builtinTools.push({
          name,
          description: typeof description === "string" && description
            ? description
            : `MCP 服务器 ${name}（${mcpConfig}）`,
          type: "mcp",
        });
      }
      const customTools = [...registeredCustomTools.values()];
      broadcast("tool:list", { builtin: builtinTools, custom: customTools });
      break;
    }

    case "tool:register": {
      const tool: CustomTool = {
        name: msg.data?.name,
        description: msg.data?.description ?? "",
        type: msg.data?.toolType ?? "extension",
        source: msg.data?.source,
        schema: msg.data?.schema,
      };
      if (tool.name) {
        registeredCustomTools.set(tool.name, tool);
        broadcast("tool:registered", tool);
      }
      break;
    }

    case "tool:unregister": {
      registeredCustomTools.delete(msg.data?.name);
      broadcast("tool:unregistered", { name: msg.data?.name });
      break;
    }
    }
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error);
    broadcast("workflow:error", { message });
  }
}

// ─── Workflow 执行引擎 ─────────────────────────────────────────────

function validateWorkflow(wf: Workflow, requireExecutable = true): void {
  if (!Array.isArray(wf.nodes) || !Array.isArray(wf.edges) || wf.nodes.length > 200 || wf.edges.length > 500) throw new Error("工作流节点或连线数量无效");
  const ids = new Set(wf.nodes.map(n => n.id));
  if (ids.size !== wf.nodes.length) throw new Error("节点 ID 重复");
  if (wf.nodes.filter(n => n.type === "input").length > 1 || wf.nodes.filter(n => n.type === "output").length > 1) throw new Error("Input 和 Output 节点最多各一个");
  if (requireExecutable && (wf.nodes.filter(n => n.type === "input").length !== 1 || wf.nodes.filter(n => n.type === "output").length !== 1)) throw new Error("请添加且仅添加一个 Input 和一个 Output 节点");
  for (const node of wf.nodes) {
    if (!["input", "agent", "if", "for", "output"].includes(node.type)) throw new Error("未知节点类型");
  }
  for (const edge of wf.edges) {
    const src = wf.nodes.find(n => n.id === edge.source);
    const dst = wf.nodes.find(n => n.id === edge.target);
    if (!src || !dst || src.type === "output" || dst.type === "input") throw new Error("存在无效连线");
    if (dst.type === "output" && edge.sourcePort === "body") throw new Error("For body 端口不能直接连接 Output");
    const port = edge.sourcePort || "out";
    if (!(src.type === "if" ? ["true", "false"] : src.type === "for" ? ["body", "done"] : ["out"]).includes(port)) throw new Error("连线端口无效");
  }
  if (!requireExecutable) return; // 草稿允许未连接、未配置的节点；运行前再做完整校验。
  const inputId = wf.nodes.find(n => n.type === "input")!.id;
  // 可达性用 BFS（以前借 topoLayers 顺带算的，但那个函数一遇环就抛）。
  const reachable = new Set([inputId]);
  const bfs = [inputId];
  while (bfs.length > 0) {
    const current = bfs.shift()!;
    for (const edge of wf.edges) {
      if (edge.source !== current || reachable.has(edge.target)) continue;
      reachable.add(edge.target);
      bfs.push(edge.target);
    }
  }
  if (reachable.size !== wf.nodes.length) throw new Error("所有节点必须从 Input 可达；请检查悬空节点");
  for (const node of wf.nodes) {
    if (node.type === "if" && (!node.config.conditionOperator || !["contains", "not_contains", "equals", "not_equals", "is_empty", "is_not_empty"].includes(node.config.conditionOperator))) throw new Error(`If 节点 ${node.label} 请重新选择条件，旧表达式已停用`);
    if (node.type === "for") {
      if (!Number.isInteger(node.config.loopCount) || node.config.loopCount! < 1 || node.config.loopCount! > 100) throw new Error("For 循环次数必须为 1–100");
      if (node.config.loopExpr || node.config.breakCondition) throw new Error("旧版 For 表达式已停用，请改为固定循环次数");
      for (const e of wf.edges.filter(e => e.source === node.id && e.sourcePort === "body")) {
        const body = wf.nodes.find(n => n.id === e.target)!;
        if (body.type !== "agent" || wf.edges.some(next => next.source === body.id) || wf.edges.filter(next => next.target === body.id).length !== 1) throw new Error("For 的 body 目前只支持仅由该 For 连接且无后续连线的 Agent；后续流程请连接 done 端口");
      }
    }
  }
  const outputId = wf.nodes.find(n => n.type === "output")!.id;
  if (!wf.edges.some(e => e.target === outputId)) throw new Error("请连接 Output 节点");
  if (!reachable.has(outputId)) throw new Error("Output 必须从 Input 可达");
}

function activeIncoming(nodeId: string, wf: Workflow, state: RunState): WorkflowEdge[] {
  return wf.edges.filter(e => e.target === nodeId && state.results[e.source]?.status === "done" &&
    (wf.nodes.find(n => n.id === e.source)?.type !== "if" || e.sourcePort === state.results[e.source]?.output) &&
    (wf.nodes.find(n => n.id === e.source)?.type !== "for" || e.sourcePort === "done"));
}

function sourceOutput(edge: WorkflowEdge, wf: Workflow, state: RunState): string {
  const source = wf.nodes.find(n => n.id === edge.source);
  if (source?.type !== "if") return state.results[edge.source]?.output ?? "";
  return activeIncoming(source.id, wf, state).map(parent => sourceOutput(parent, wf, state)).join("\n");
}

/** paused 只是"编排在等用户回答"，不等于停止；只有 idle/error/done 才是真的不跑了 */
function isRunLive(state: RunState): boolean {
  return state.status === "running" || state.status === "paused";
}

/**
 * 从某个节点出发、沿边能到达的所有节点（含自己）。
 * 续跑时要重算的就是这些：上游已经成功的节点沿用上次的输出，不重复花钱。
 */
function downstreamOf(wf: Workflow, nodeId: string): Set<string> {
  const seen = new Set<string>([nodeId]);
  const queue = [nodeId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const edge of wf.edges) {
      if (edge.source !== current || seen.has(edge.target)) continue;
      seen.add(edge.target);
      queue.push(edge.target);
    }
  }
  return seen;
}

/** 起一次运行：登记 state/abort/token，广播首帧，接上错误处理。首次运行与续跑共用。 */
function launchRun(wf: Workflow, state: RunState, input: string): void {
  // 已经到并发上限：排队，别把状态显示成 running 骗人。
  if (activeRuns >= MAX_CONCURRENT_RUNS) {
    state.status = "queued";
    runStates.set(wf.id, state);
    runQueue.push({ wf, state, input });
    broadcast("run:state", { workflowId: wf.id, state });
    process.stderr.write(`[workflow] ${wf.name} 排队中（已有 ${activeRuns} 个在跑）\n`);
    return;
  }

  activeRuns++;
  state.status = "running";
  const controller = new AbortController();
  runStates.set(wf.id, state);
  runControllers.set(wf.id, controller);
  runTokens.set(wf.id, crypto.randomBytes(16).toString("hex"));
  clearProgress(wf.id);   // 新一轮的进度不要接着上一轮的尾巴
  broadcast("run:state", { workflowId: wf.id, state });

  runWorkflow(wf, state, input, controller.signal).catch(err => {
    if (controller.signal.aborted || !isRunLive(state)) return;
    state.status = "error";
    state.error = String(err);
    controller.abort(); // 一个节点失败时终止同层仍在运行的 Agent。
    broadcast("run:state", { workflowId: wf.id, state });
  }).finally(() => {
    if (runControllers.get(wf.id) === controller) runControllers.delete(wf.id);
    runTokens.delete(wf.id);
    clearProgress(wf.id);
    activeRuns = Math.max(0, activeRuns - 1);
    drainRunQueue();   // 腾出位置给排队的
  });
}

/**
 * 执行器：波次（superstep）调度 —— 支持回边。
 *
 * 旧版按拓扑分层跑，一遇环就抛（「请用 For 节点表达循环」）。但 agent 之间本来就要来回
 * （agent1 → agent2 → agent1：后者还需要问前者更多信息），图上成环是最自然的写法。
 *
 * 现在的模型（LangGraph 那种 superstep）：
 *   - 每条边带 epoch：上游每跑完一次 +1；下游记下自己消费到哪个 epoch，只有更新的才触发。
 *   - 每一轮：挑出「上游就绪、且这条边还没被本节点消费过」的节点并发跑；
 *     跑完的节点如果又收到新的上游（回边），重新变回 pending 再跑。
 *   - 全局预算：单个节点最多执行 globalMaxLoops 次，超了直接报错中止。
 *
 * 无环图上与原行为一致：每个节点只跑一次，且等上游都跑完（同 wave 并发）。
 */
async function runWorkflow(wf: Workflow, state: RunState, input: string, signal: AbortSignal, cmDepth?: number): Promise<void> {
  const isForBody = (id: string) => wf.edges.some(e => e.sourcePort === "body" && e.target === id);
  const outputId = wf.nodes.find(n => n.type === "output")!.id;
  const budget = Number.isFinite(wf.globalMaxLoops) && wf.globalMaxLoops > 0 ? wf.globalMaxLoops : 10;

  /** 节点跑完的次数（epoch）；续跑时复用的节点从 1 起算 */
  const epochs = new Map<string, number>();
  /** 下游 → (上游 → 已消费到的 epoch) */
  const consumed = new Map<string, Map<string, number>>();
  /** 节点已经执行过几次（含正在跑的那次） */
  const execCount = new Map<string, number>();

  // 续跑：被复用的 done/skipped 节点当作「已经跑过一轮、其上游也消费过」，
  // 否则会被回边逻辑误判成「有新上游」而重跑。
  for (const node of wf.nodes) {
    const status = state.results[node.id]?.status;
    if (status !== "done" && status !== "skipped") continue;
    epochs.set(node.id, 1);
    const seen = new Map<string, number>();
    for (const edge of wf.edges) if (edge.target === node.id) seen.set(edge.source, 1);
    consumed.set(node.id, seen);
  }

  const isFresh = (nodeId: string): boolean => {
    const seen = consumed.get(nodeId);
    return activeIncoming(nodeId, wf, state).some(
      edge => (epochs.get(edge.source) ?? 0) > (seen?.get(edge.source) ?? 0),
    );
  };

  let wave = 0;
  while (isRunLive(state)) {
    // 回边：已经跑完的节点如果又收到新上游，就重新变回 pending
    for (const node of wf.nodes) {
      const result = state.results[node.id];
      if (!result || result.status !== "done" || isForBody(node.id)) continue;
      if (isFresh(node.id)) result.status = "pending";
    }

    const ready = wf.nodes.filter(node => {
      const result = state.results[node.id];
      if (!result || result.status !== "pending") return false;
      if (isForBody(node.id)) return false; // For 的 body 由 For 节点自己驱动
      if (node.type === "input") return (epochs.get(node.id) ?? 0) === 0;
      return isFresh(node.id);
    });
    if (ready.length === 0) break;

    wave += 1;
    state.iteration = wave;

    await Promise.all(ready.map(async node => {
      // 先记下这次消费到的上游 epoch：同一条边不会重复触发
      const seen = consumed.get(node.id) ?? new Map<string, number>();
      for (const edge of wf.edges) if (edge.target === node.id) seen.set(edge.source, epochs.get(edge.source) ?? 0);
      consumed.set(node.id, seen);

      const execs = (execCount.get(node.id) ?? 0) + 1;
      execCount.set(node.id, execs);
      if (execs > budget) {
        throw new Error(
          `节点「${node.label}」已执行 ${execs} 次，超过全局循环上限 globalMaxLoops=${budget} —— 像是死循环，已中止`,
        );
      }

      const ns = state.results[node.id]!;
      ns.status = "running";
      state.currentStep = node.id;
      broadcast("run:state", { workflowId: wf.id, state });
      if (node.type === "input") ns.output = input;
      else if (node.type === "agent") ns.output = await executeAgentNode(node, collectUpstream(node.id, wf, state), signal, { workflowId: wf.id, iteration: execs, cmDepth });
      else if (node.type === "if") {
        const value = activeIncoming(node.id, wf, state).map(e => sourceOutput(e, wf, state)).join("\n");
        ns.output = evaluateIf(node, value) ? "true" : "false";
        broadcast("run:ifBranch", { workflowId: wf.id, nodeId: node.id, branch: ns.output === "true" });
      } else if (node.type === "for") {
        const bodyEdges = wf.edges.filter(e => e.source === node.id && e.sourcePort === "body");
        for (let i = 0; i < node.config.loopCount!; i++) {
          if (!isRunLive(state)) return;
          await Promise.all(bodyEdges.map(async e => {
            const body = wf.nodes.find(n => n.id === e.target)!;
            const result = state.results[body.id]!;
            result.status = "running";
            broadcast("run:state", { workflowId: wf.id, state });
            result.output = await executeAgentNode(body, `${collectUpstream(node.id, wf, state)}\n\n循环第 ${i + 1}/${node.config.loopCount} 次`, signal, { workflowId: wf.id, iteration: i + 1, cmDepth });
            if (signal.aborted) return;
            result.iterations = (result.iterations ?? 0) + 1;
            result.status = "done";
            broadcast("run:state", { workflowId: wf.id, state });
          }));
        }
        ns.output = bodyEdges.length ? bodyEdges.map(e => `${wf.nodes.find(n => n.id === e.target)!.label}: ${state.results[e.target]?.output ?? ""}`).join("\n") : `looped ${node.config.loopCount} times`;
      } else {
        const upstream = activeIncoming(node.id, wf, state);
        ns.output = upstream.length === 1 ? sourceOutput(upstream[0]!, wf, state) : collectUpstream(node.id, wf, state);
        state.finalOutput = ns.output;
      }
      if (signal.aborted) return;
      ns.iterations = (ns.iterations ?? 0) + 1;
      ns.status = "done";
      epochs.set(node.id, (epochs.get(node.id) ?? 0) + 1);
      broadcast("run:state", { workflowId: wf.id, state });
    }));
  }
  if (!isRunLive(state)) return;
  // 没轮到的节点统一在收尾时标 skipped（老版本是在分层时随手标的）
  for (const node of wf.nodes) {
    if (state.results[node.id]?.status === "pending") state.results[node.id] = { status: "skipped" };
  }
  if (state.results[outputId]?.status !== "done") throw new Error("本次执行未到达 Output 节点；请检查分支连线");
  state.status = "done";
  state.currentStep = undefined;
  broadcast("run:state", { workflowId: wf.id, state });
}

function evaluateIf(node: WorkflowNode, value: string): boolean {
  const expected = node.config.conditionValue ?? "";
  switch (node.config.conditionOperator) {
    case "contains": return value.includes(expected);
    case "not_contains": return !value.includes(expected);
    case "equals": return value === expected;
    case "not_equals": return value !== expected;
    case "is_empty": return value.trim() === "";
    case "is_not_empty": return value.trim() !== "";
    default: throw new Error("未知条件运算符");
  }
}

/** 收集上游输出，JSON 包层带来源标识，截断过长输出 */
function collectUpstream(nodeId: string, wf: Workflow, state: RunState): string {
  const incomingEdges = activeIncoming(nodeId, wf, state);
  if (incomingEdges.length === 0) return "";

  const maxLen = wf.maxUpstreamLength || 0; // 0 = 不限

  const sources = incomingEdges.map(e => {
    const sourceNode = wf.nodes.find(n => n.id === e.source);
    const rawOutput = sourceOutput(e, wf, state);
    const truncated = maxLen > 0 && rawOutput.length > maxLen
      ? rawOutput.slice(0, maxLen) + `\n... [截断: 原文${rawOutput.length}字符, 保留${maxLen}字符]`
      : rawOutput;
    return {
      sourceNodeId: e.source,
      sourceLabel: sourceNode?.label ?? e.source,
      sourcePort: e.sourcePort || "out",
      output: truncated,
    };
  });

  return JSON.stringify(sources, null, 2);
}

/* Legacy executor kept only for compatibility with earlier workflow helpers; the DAG runner uses evaluateIf. */
async function executeNode(node: WorkflowNode, wf: Workflow, state: RunState): Promise<void> {
  const ns = state.results[node.id];
  if (!ns) return;
  const allNodes = wf.nodes;

  // ─── IF 节点 ────────────────────────────────
  if (node.type === "if") {
    ns.status = "running";
    state.currentStep = node.id;
    broadcast("run:state", { workflowId: wf.id, state });

    const upstream = collectUpstream(node.id, wf, state);
    const branch = evaluateIf(node, upstream);
    ns.output = String(branch);
    ns.status = "done";
    broadcast("run:state", { workflowId: wf.id, state });
    broadcast("run:ifBranch", { workflowId: wf.id, nodeId: node.id, branch });

    const portName = branch ? "true" : "false";
    const activeTargets = wf.edges
      .filter(e => e.source === node.id && (e.sourcePort === portName || (!e.sourcePort && e.label === portName)))
      .map(e => e.target);
    for (const n of allNodes) {
      if (activeTargets.includes(n.id)) continue;
      const inActive = wf.edges.some(e => e.source === node.id && e.target === n.id && (e.sourcePort !== portName && (e.sourcePort || e.label) !== portName));
      if (inActive) state.results[n.id] = { status: "done" as const, output: "[skipped]" };
    }
    return;
  }

  // ─── FOR 节点 ───────────────────────────────
  if (node.type === "for") {
    ns.status = "running";
    state.currentStep = node.id;
    broadcast("run:state", { workflowId: wf.id, state });

    const upstream = collectUpstream(node.id, wf, state);
    let count = node.config.loopCount ?? 1;
    if (node.config.loopExpr) throw new Error("旧版动态循环表达式已停用");

    const bodyIds = node.config.loopBodyNodeIds ?? [];
    const bodyNodes = allNodes.filter(n => bodyIds.includes(n.id));
    let broke = false;

    for (let li = 0; li < count; li++) {
      if (state.status !== "running") break;
      if (node.config.breakCondition) throw new Error("旧版循环终止表达式已停用");
      for (const bodyNode of bodyNodes) {
        if (state.status !== "running") break;
        const bns = state.results[bodyNode.id];
        if (!bns) continue;
        bns.status = "running";
        state.currentStep = bodyNode.id;
        broadcast("run:state", { workflowId: wf.id, state });

        const bodyUpstream = collectUpstream(bodyNode.id, wf, state);
        bns.output = await executeAgentNode(bodyNode, bodyUpstream);

        bns.status = "done";
        bns.iterations = (bns.iterations ?? 0) + 1;
        broadcast("run:state", { workflowId: wf.id, state });
      }
    }

    ns.output = `looped ${count} times${broke ? " (break)" : ""}`;
    ns.status = "done";
    ns.iterations = count;
    broadcast("run:state", { workflowId: wf.id, state });
    return;
  }

  // ─── AGENT 节点 ─────────────────────────────
  ns.status = "running";
  state.currentStep = node.id;
  broadcast("run:state", { workflowId: wf.id, state });

  const upstream = collectUpstream(node.id, wf, state);
  try {
    ns.output = await executeAgentNode(node, upstream);
    ns.status = "done";
  } catch (err) {
    ns.output = `Error: ${err}`;
    ns.status = "error";
  }
  ns.iterations = (ns.iterations ?? 0) + 1;
  broadcast("run:state", { workflowId: wf.id, state });
}

// guard 扩展的绝对路径（在 workflow 扩展目录的兄弟目录）
let guardExtPath: string | null = null;

function findGuardExtPath(): string {
  if (guardExtPath) return guardExtPath;
  const distDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.WORKFLOW_AGENT_GUARD,
    // 随包发出去的那份：npm 装的包里没有兄弟目录，prepack 会把
    // wf-agent-guard/src/index.ts 拷成这里的 agent-guard.ts（.js 是旧布局）
    path.join(distDir, "agent-guard.js"),
    path.join(distDir, "agent-guard.ts"),
    path.resolve(distDir, "..", "..", "wf-agent-guard", "dist", "index.js"),
    // 未编译直接加载（引擎支持 .ts 扩展）时走这条：src/ 与 dist/ 都在包根下一层，
    // 所以上面那条对 dist/ 成立、这条对 src/ 成立，两条都留着不需要分支。
    path.resolve(distDir, "..", "..", "wf-agent-guard", "src", "index.ts"),
  ].filter((value): value is string => Boolean(value));
  const candidate = candidates.find(file => fs.existsSync(file));
  if (!candidate) throw new Error("缺少工作流工具守卫扩展；拒绝无隔离执行");
  guardExtPath = candidate;
  return candidate;
}

let subagentExtPath: string | null = null;

/**
 * 找到 subagent 扩展（节点开了 `allowSubagent` 才用到）。
 *
 * 节点默认 `--no-extensions`，想让节点里的 agent 能派子代理，就得像 guard 一样
 * 把扩展路径显式挂上去。路径按「本文件在哪」推，仓库里跑 / 全局安装都找得到。
 */
function findSubagentExtPath(): string {
  if (subagentExtPath) return subagentExtPath;
  const distDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.WORKFLOW_SUBAGENT_EXT,
    // 同仓库：packages/extensions/workflow/{src,dist} → packages/extensions-pi/extensions/
    path.resolve(distDir, "..", "..", "..", "extensions-pi", "extensions", "subagent.ts"),
    path.join(os.homedir(), ".lyu", "agent", "extensions", "subagent.ts"),
    path.join(os.homedir(), ".pi", "agent", "extensions", "subagent.ts"),
  ].filter((value): value is string => Boolean(value));
  const candidate = candidates.find(file => fs.existsSync(file));
  if (!candidate) {
    throw new Error("节点开了 allowSubagent，但找不到 subagent 扩展；用 WORKFLOW_SUBAGENT_EXT 指定路径");
  }
  subagentExtPath = candidate;
  return candidate;
}

/**
 * 节点要试的模型链：主模型 + 兜底链（去空、去重）。
 *
 * 为什么要兜底：一个节点可能跑十几分钟，最后因为「模型限流 / 余额不足」整条流白跑，
 * 代价很大。有兜底链就能自己换一个重跑，不用人守着重新点一次。
 */
function resolveModelChain(node: WorkflowNode): string[] {
  const raw = [node.config.model, ...(node.config.fallbackModels ?? [])];
  const cleaned = raw
    .map(value => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean);
  return [...new Set(cleaned)];
}

/**
 * 节点额外的 pi 扩展。
 *
 * 节点子进程是 `--no-extensions` 起的，好处是结果可复现：不会因为本机恰好装了
 * 什么扩展而改变行为。代价是 codegraph 这类「给 agent 喂上下文」的扩展也进不去，
 * 于是节点里的 agent 看不见代码图。这里开一个显式白名单：只有点名要的扩展会被
 * 加上 `--extension`，其余仍然按 `--no-extensions` 隔离。
 *
 * 来源有两个，节点自己的配置优先，环境变量作为全局默认：
 *   - node.config.extensions
 *   - WORKFLOW_NODE_EXTENSIONS（逗号分隔）
 * 路径写错直接报错，而不是悄悄少加载一个扩展——静默降级会让人以为上下文生效了。
 */
function resolveNodeExtensions(node: WorkflowNode, extra: string[] = []): string[] {
  const fromEnv = (process.env.WORKFLOW_NODE_EXTENSIONS ?? "")
    .split(",")
    .map(entry => entry.trim())
    .filter(Boolean);
  // 开了 allowSubagent 就把 subagent 扩展挂上 —— 节点是 --no-extensions 起的，
  // 不显式挂上就根本看不到 spawn_subagent 这个工具。
  const subagent = node.config.allowSubagent ? [findSubagentExtPath()] : [];
  const requested = [...(node.config.extensions ?? []), ...extra, ...fromEnv, ...subagent];
  const resolved: string[] = [];
  for (const raw of requested) {
    const expanded = raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw;
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(process.cwd(), expanded);
    if (resolved.includes(absolute)) continue;
    if (!fs.existsSync(absolute)) {
      throw new Error(`节点 ${node.label} 要加载的扩展不存在：${raw}`);
    }
    resolved.push(absolute);
  }
  return resolved;
}

/**
 * 找到 MCP 适配器扩展。
 *
 * `--mcp-config` 不是 pi 核心的旗标，而是 `pi-mcp-adapter` 扩展注册的（pi --help 里
 * 列在「Extension CLI Flags」下）。节点默认 `--no-extensions`，所以要让 MCP 工具真的
 * 能用，光传配置文件不够，必须把这个适配器也显式加载进来，否则子进程直接报
 * Unknown option: --mcp-config。
 */
function findMcpAdapterPath(): string | null {
  const candidates = [
    process.env.WORKFLOW_MCP_ADAPTER,
    path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter", "index.ts"),
    path.join(os.homedir(), ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter", "dist", "index.js"),
  ].filter((item): item is string => Boolean(item));
  return candidates.find(candidate => fs.existsSync(candidate)) ?? null;
}

/** 读一个 mcp 配置里的服务器。mcpServers（各家客户端的通用写法）和 servers 两种都认。 */
function readMcpServers(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      mcpServers?: Record<string, unknown>;
      servers?: Record<string, unknown>;
    };
    return parsed.mcpServers ?? parsed.servers ?? {};
  } catch {
    return null;
  }
}

/**
 * 节点子进程能读到的 MCP 配置文件在那里。
 *
 * 以前默认写死 `~/.pi/agent/mcp.json` —— 这台机器上根本没这个文件：
 *   - pi 走 pi-mcp-adapter，它的全局配置叫 `mcp-adapter.json`；
 *   - lyu / lyu 引擎读 `<agentDir>/mcp.json`；
 *   - 还有通用约定 `~/.config/mcp/mcp.json`、`~/.agents/mcp.json`。
 * 写死一个不存在的路径，用户配好的 MCP（notion 之类）在节点里一律「找不到」。
 * 所以按 pi-mcp-adapter 自己的优先级挨个试，谁存在用谁。
 */
function mcpConfigCandidates(): string[] {
  const home = os.homedir();
  const dirs = [
    agentDirPath(),
    path.join(home, ".pi", "agent"),
    path.join(home, ".lyu", "agent"),
    path.join(home, ".lyu", "agent"),
  ];
  const candidates = [
    ...dirs.flatMap(dir => [path.join(dir, "mcp.json"), path.join(dir, "mcp-adapter.json")]),
    path.join(home, ".config", "mcp", "mcp.json"),
    path.join(home, ".agents", "mcp.json"),
    path.join(home, ".agents", "mcp", "mcp.json"),
  ];
  return [...new Set(candidates)];
}

/**
 * 节点默认用哪份 MCP 配置。
 *
 * 先看谁是 pi-mcp-adapter 本体所在的那个 agentDir（子进程里跑的适配器就是它，
 * 配置和适配器同一个目录才说得通），再看本会话的 agentDir，最后才是其它位置。
 */
function defaultMcpConfig(): string | null {
  const adapter = findMcpAdapterPath();
  if (adapter) {
    // …/<agentDir>/npm/node_modules/pi-mcp-adapter/index.ts 往上三层就是 agentDir
    const adapterAgentDir = path.resolve(adapter, "..", "..", "..", "..");
    const own = [
      path.join(adapterAgentDir, "mcp.json"),
      path.join(adapterAgentDir, "mcp-adapter.json"),
    ].find(file => fs.existsSync(file));
    if (own) return own;
  }
  return mcpConfigCandidates().find(file => fs.existsSync(file)) ?? null;
}

/**
 * 节点声明的自定义工具，按类型落到真实的执行通道上。
 *
 * 以前这里直接抛「拒绝以假工具运行」：自定义工具只是前端的一个标签，没有执行器，
 * 让节点带着一个假工具跑等于骗 agent。现在三类各自有真实通道：
 *   - builtin：pi 自带工具，无需注入，只需在白名单里放行；
 *   - extension：由扩展注册，把扩展加载进来就行（路径同节点扩展白名单）；
 *   - mcp：真正的问题在配置，所以校验服务器名确实存在，并把 `--mcp-config` 透传给子进程。
 * 只有确实兑现不了的时候才报错，且报错要告诉人下一步怎么做。
 */
function resolveCustomTools(node: WorkflowNode): { extensions: string[]; mcpConfig?: string; adapter?: string } {
  const tools = node.config.customTools ?? [];
  const extensions: string[] = [];
  const wantedServers: string[] = [];

  for (const tool of tools) {
    if (tool.type === "builtin") continue;
    if (tool.type === "extension") {
      if (!tool.source) throw new Error(`节点 ${node.label} 的工具 ${tool.name} 没填扩展来源`);
      extensions.push(tool.source);
      continue;
    }
    if (tool.type === "mcp") {
      if (!tool.source) throw new Error(`节点 ${node.label} 的工具 ${tool.name} 没填 MCP 服务器名`);
      wantedServers.push(tool.source);
      continue;
    }
    throw new Error(`节点 ${node.label} 的工具 ${tool.name} 类型未知：${String(tool.type)}`);
  }

  if (!wantedServers.length) return { extensions };

  const explicit = node.config.mcpConfig ?? process.env.WORKFLOW_MCP_CONFIG;
  const resolved = explicit
    ? (explicit.startsWith("~") ? path.join(os.homedir(), explicit.slice(1)) : path.resolve(explicit))
    : defaultMcpConfig();
  if (!resolved) {
    throw new Error(
      `节点 ${node.label} 要用 MCP 工具，但没找到任何 MCP 配置（找过：${mcpConfigCandidates().join("、")}）；` +
      `先用 \`pi mcp add ${wantedServers[0]} ...\` 配置，或在节点的「MCP 配置路径」里填一个`,
    );
  }
  const mcpConfig = resolved;

  const servers = readMcpServers(mcpConfig);
  if (!servers) {
    throw new Error(
      `节点 ${node.label} 要用 MCP 工具，但读不到 MCP 配置 ${mcpConfig}（文件不存在或不是合法 JSON）；` +
      `先用 \`pi mcp add ${wantedServers[0]} ...\` 配置，或在节点里填 MCP 配置路径`,
    );
  }

  const missing = wantedServers.filter(name => !(name in servers));
  if (missing.length) {
    const names = Object.keys(servers);
    throw new Error(
      `节点 ${node.label} 的 MCP 服务器不在 ${mcpConfig} 里：${missing.join(", ")}` +
      `（这份配置里的服务器是：${names.length ? names.join(", ") : "空"}）；` +
      `用 \`pi mcp add ${missing[0]} ...\` 添加，或把工具的来源改成上面已有的名字`,
    );
  }

  const adapter = findMcpAdapterPath();
  if (!adapter) {
    throw new Error(
      `节点 ${node.label} 要用 MCP 工具，但找不到 pi-mcp-adapter（--mcp-config 是它注册的）；先 \`pi install npm:pi-mcp-adapter\` 或用 WORKFLOW_MCP_ADAPTER 指定路径`,
    );
  }
  return { extensions, mcpConfig, adapter };
}

/** 用独立子进程执行 agent 节点 */
async function executeAgentNode(
  node: WorkflowNode,
  upstream: string,
  signal?: AbortSignal,
  // cmDepth：codemode 起的节点带的嵌套层数，往下传给子进程（子代理会加载用户配置里的
  // workflow 扩展，不传这个计数器就能自己套自己）
  runCtx?: { workflowId: string; iteration?: number; cmDepth?: number },
): Promise<string> {
  // 构造 prompt
  const toolInfo = buildToolInfo(node, Boolean(runCtx && runTokens.has(runCtx.workflowId)));
  const basePrompt = `${node.config.systemPrompt || "请根据输入完成任务"}\n\n${upstream ? `[上游输入]\n${upstream}` : ""}`;
  const prompt = toolInfo ? `${toolInfo}\n\n${basePrompt}` : basePrompt;

  if (node.config.customTools?.length) {
    // 校验提前做：不能等子进程跑起来才发现工具根本不存在。
    resolveCustomTools(node);
  }

  const cmdName = process.env.LYU_WORKFLOW_AGENT_COMMAND || "lyu";
  // 每个节点是独立的临时会话；仅加载本包的工具守卫。
  // 模型不在这里写死：下面按模型链逐个候选试（见 spawnAttempt）。
  const args: string[] = ["--print", "--no-session", "--no-extensions"];

  // 加载 guard 扩展（实现 per-agent 工具隔离）
  args.push("--extension", findGuardExtPath());

  // 节点点名的扩展（codegraph 之类），仍然受 --no-extensions 约束，只放行这些。
  // 自定义工具里的 extension 类型也走同一条路。
  const customTools = resolveCustomTools(node);
  for (const extensionPath of resolveNodeExtensions(node, customTools.extensions)) {
    args.push("--extension", extensionPath);
    process.stderr.write(`[workflow] ${node.label} +extension ${extensionPath}\n`);
  }

  // MCP：服务器已经在配置里校验过了，这里把适配器和配置文件一起透传到子进程。
  if (customTools.mcpConfig && customTools.adapter) {
    args.push("--extension", customTools.adapter);
    args.push("--mcp-config", customTools.mcpConfig);
    process.stderr.write(`[workflow] ${node.label} mcp-config ${customTools.mcpConfig}\n`);
  }

  // 构造环境变量（传递工具限制给 guard 扩展）
  const envExtra: Record<string, string> = {};
  const whitelist = (node.config.tools as string[] | undefined);
  const blacklist = (node.config.disabledTools as string[] | undefined);
  if (whitelist && whitelist.length > 0) {
    // 白名单模式下，自定义工具也必须被放行，否则声明了也用不了。
    const withCustom = [...whitelist, ...(node.config.customTools ?? []).map(tool => tool.name)];
    envExtra.WORKFLOW_TOOLS_WHITELIST = [...new Set(withCustom)].join(",");
  }
  if (blacklist && blacklist.length > 0) envExtra.WORKFLOW_TOOLS_BLACKLIST = blacklist.join(",");

  // 提问通道：把本次 run 的 /api/ask 地址 + 节点身份传给子进程，
  // guard 扩展据此注册 ask_user 工具（ask_user 总会例外放行，不受白名单影响）
  const runToken = runCtx ? runTokens.get(runCtx.workflowId) : undefined;
  if (runCtx && runToken) {
    envExtra.WORKFLOW_ASK_URL =
      `http://127.0.0.1:${port}/api/ask?wf=${encodeURIComponent(runCtx.workflowId)}&token=${runToken}`;
    envExtra.WORKFLOW_PROGRESS_URL =
      `http://127.0.0.1:${port}/api/progress?wf=${encodeURIComponent(runCtx.workflowId)}&token=${runToken}` +
      `&node=${encodeURIComponent(node.id)}&label=${encodeURIComponent(node.label)}`;
    envExtra.WORKFLOW_NODE_ID = node.id;
    envExtra.WORKFLOW_NODE_LABEL = node.label;
    if (runCtx.iteration !== undefined) envExtra.WORKFLOW_ITERATION = String(runCtx.iteration);
  }
  // 嵌套计数：不管有没有提问通道都要往下传，不然子代理那一层就断链了
  if (runCtx?.cmDepth !== undefined) envExtra.WORKFLOW_CM_DEPTH = String(runCtx.cmDepth + 1);

  // 节点派出的子代理（allowSubagent）默认用什么模型；顺便把「本次节点跑的是哪个命令」
  // 传下去 —— 子代理按 PI_SUBAGENT_BIN → WORKFLOW_AGENT_COMMAND → 品牌推断挑二进制，
  // 不传的话在 lyu / lyu 会话里子代理会去启动上游 pi（另一个引擎、另一份配置）。
  if (node.config.subagentModel) envExtra.WORKFLOW_SUBAGENT_MODEL = node.config.subagentModel;
  envExtra.WORKFLOW_AGENT_COMMAND = cmdName;

  const spawnAttempt = (model: string | undefined): Promise<string> => new Promise<string>((resolve, reject) => {
    const fullArgs = [...args, ...(model ? ["--model", model] : []), prompt];
    // 必须用 spawn + stdin=ignore：execFile 会给子进程一条永不关闭的 stdin 管道，
    // pi --print 在管道上等 EOF，于是永远不退出（假 agent 的 shell 脚本不读 stdin，掩盖了这个 bug）。
    const child = spawn(cmdName, fullArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...envExtra },
    });

    const MAX_OUT = 10 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };

    // 节点可能长时间停在 ask_user 上等人，不能用短超时；这里是硬上限兜底。
    // 提问本身的超时由 ASK_TIMEOUT_MS 控制。
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error(`Agent ${node.label} 超时（${Math.round(NODE_TIMEOUT_MS / 1000)}s）`)));
    }, NODE_TIMEOUT_MS);

    const onAbort = () => { child.kill("SIGKILL"); finish(() => reject(new Error(`Agent ${node.label} 已中止`))); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    // 节点级流式：长节点（上限 60 分钟）在跑的时候，界面上只有整体 IDLE/RUNNING，
    // 分不清是在干活还是卡住了。这里把 stdout 的尾部快照推给页面：推的是「尾部」
    // 而不是增量，丢一帧无害，重连也能立刻看到现状。
    let streamTimer: NodeJS.Timeout | null = null;
    const streamOutput = () => {
      streamTimer = null;
      const workflowId = runCtx?.workflowId;
      if (!workflowId || !stdout) return;
      broadcast("run:nodeOutput", {
        workflowId,
        nodeId: node.id,
        nodeLabel: node.label,
        tail: stdout.slice(-4000),
      });
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUT) stdout += chunk.toString("utf-8");
      if (!streamTimer) streamTimer = setTimeout(streamOutput, STREAM_THROTTLE_MS);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUT) stderr += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      finish(() => reject(new Error(`Agent ${node.label} 无法启动: ${err.message}`)));
    });

    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
      if (code === 0) finish(() => resolve(stdout.trim()));
      else finish(() => reject(new Error(`Agent ${node.label} 执行失败 (exit ${code}): ${(stderr || stdout).trim().slice(0, 1500)}`)));
    });
  });

  // 模型链：主模型挂了（退出码非 0 / 起不来 / 超时）就换兜底的下一个再试一次。
  // 没配 model 时就是一次「用引擎默认模型」的尝试，行为和以前一样。
  const chain = resolveModelChain(node);
  const attempts: Array<string | undefined> = chain.length > 0 ? chain : [undefined];
  let lastError: Error | undefined;
  for (let index = 0; index < attempts.length; index++) {
    const model = attempts[index];
    try {
      return await spawnAttempt(model);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      const next = attempts[index + 1];
      // 被中止（用户喊停）就别再换模型重试了
      if (!next || signal?.aborted) break;
      const note = `模型 ${model ?? "default"} 失败，改用 ${next} 重试：${lastError.message.slice(0, 200)}`;
      process.stderr.write(`[workflow] ${node.label} ${note}\n`);
      if (runCtx) pushProgressLine(runCtx.workflowId, node.id, node.label, note);
    }
  }
  throw lastError ?? new Error(`Agent ${node.label} 执行失败`);
}

/** 根据节点工具配置，构造工具约束提示 */
function buildToolInfo(node: WorkflowNode, askEnabled: boolean): string {
  const parts: string[] = [];

  if (askEnabled) {
    parts.push("[提问] 信息不足、需要在多个方案间取舍或即将做不可逆操作时，必须调用 ask_user 工具向用户提问并等待回答；不要靠猜测继续，也不要把问题当作最终输出。");
  }

  if (node.config.tools && node.config.tools.length > 0) {
    parts.push(`[工具白名单] 你只能使用以下工具: ${node.config.tools.join(", ")}. 禁止使用其他任何工具.`);
  }
  if (node.config.disabledTools && node.config.disabledTools.length > 0) {
    parts.push(`[工具黑名单] 你被禁止使用以下工具: ${node.config.disabledTools.join(", ")}.`);
  }
  if (node.config.customTools && node.config.customTools.length > 0) {
    const toolDescs = node.config.customTools.map(t =>
      `- ${t.name} (${t.type}${t.source ? ` from ${t.source}` : ""}): ${t.description}`
    ).join("\n");
    parts.push(`[自定义工具]\n${toolDescs}`);
  }

  return parts.join("\n\n");
}


// ─── 启停 ──────────────────────────────────────────────────────────

/** 打开浏览器；测试/无头环境下用 LYU_WORKFLOW_NO_OPEN=1 跳过 */
function openBrowser(url: string) {
  if (process.env.LYU_WORKFLOW_NO_OPEN === "1") return;
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try { execSync(`${cmd} "${url}"`, { stdio: "ignore" }); } catch { /* ok */ }
}

function startServer(): Promise<number> {
  // 想开门禁但没显式给令牌时，用端口文件里那把（0600，只有本用户读得到）。
  if (process.env.WORKFLOW_REQUIRE_TOKEN === "1" && !authToken) authToken = answerToken;
  return new Promise((resolve, reject) => {
    server = http.createServer(serveStatic);

    // WebSocket upgrade (简易实现)
    server.on("upgrade", (req, socket, head) => {
      const rawUrl = req.url ?? "";
      const wsUrl = new URL(rawUrl, `http://127.0.0.1:${port}`);
      if (!hostPinned(req) || !originTrusted(req) || wsUrl.pathname !== "/ws" ||
          !tokenOk(wsUrl.searchParams.get("token"))) {
        socket.destroy();
        return;
      }

      const key = req.headers["sec-websocket-key"];
      if (!key) { socket.destroy(); return; }

      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
      );

      const client: WsClient = {
        socket,
        send(data: string) {
          try {
            // 简易：发 text frame (opcode 0x1), 无掩码, 不分片
            const buf = Buffer.from(data, "utf-8");
            const len = buf.length;
            const frames: Buffer[] = [];
            if (len < 126) {
              frames.push(Buffer.from([0x81, len]));
            } else if (len < 65536) {
              const h = Buffer.alloc(4);
              h[0] = 0x81; h[1] = 126; h.writeUInt16BE(len, 2);
              frames.push(h);
            } else {
              const h = Buffer.alloc(10);
              h[0] = 0x81; h[1] = 127;
              h.writeBigUInt64BE(BigInt(len), 2);
              frames.push(h);
            }
            frames.push(buf);
            socket.write(Buffer.concat(frames));
          } catch { /* 客户端已断开，忽略 EPIPE 等 */ }
        },
      };

      wsClients.push(client);

      let buf = Buffer.from(head);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const masked = !!(buf[1]! & 0x80);
          let payloadLen = buf[1]! & 0x7f;
          let offset = 2;
          if (payloadLen === 126) { if (buf.length < 4) return; payloadLen = buf.readUInt16BE(2); offset = 4; }
          else if (payloadLen === 127) { if (buf.length < 10) return; payloadLen = Number(buf.readBigUInt64BE(2)); offset = 10; }
          if (!masked || payloadLen > 1024 * 1024) { socket.destroy(); return; }
          if (buf.length < offset + 4 + payloadLen) return;
          const mask = buf.subarray(offset, offset + 4);
          offset += 4;
          const payload = Buffer.from(buf.subarray(offset, offset + payloadLen).map((b, i) => b ^ mask[i % 4]!));
          buf = buf.subarray(offset + payloadLen);
          if (opcode === 0x1) handleWsMessage(payload.toString("utf-8"));
          else if (opcode === 0x8) { socket.end(); return; }
          else if (opcode === 0x9) {
            const pong = Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
            socket.write(pong);
          }
        }
      });

      socket.on("close", () => {
        const idx = wsClients.indexOf(client);
        if (idx >= 0) wsClients.splice(idx, 1);
      });

      // 吞掉网络错误（ECONNRESET / EPIPE 等），避免未捕获异常崩溃
      socket.on("error", (err: any) => {
        const idx = wsClients.indexOf(client);
        if (idx >= 0) wsClients.splice(idx, 1);
        // 不需要 log，客户端断开是正常行为
      });

      // 发送初始状态
      client.send(JSON.stringify({
        type: "connected",
        data: { workflows: [...workflows.values()], port },
      }));

      // 页面刷新/断线重连：把仍在等待回答的提问补发一次，避免"问题丢了但节点还挂着"
      for (const ask of pendingAsks.values()) {
        client.send(JSON.stringify({
          type: "run:needInput",
          data: { workflowId: ask.workflowId, ...askInfo(ask) },
        }));
      }
    });

    server.on("error", (err: any) => {
      if (err.code === "EADDRINUSE") { port++; server!.listen(port, "127.0.0.1"); }
      else reject(err);
    });

    server.on("listening", () => resolve(port));
    server.listen(port, "127.0.0.1");
  });
}

function stopServer() {
  for (const ask of [...pendingAsks.values()]) settleAsk(ask, { cancelled: true });
  pendingAsks.clear();
  runTokens.clear();
  for (const controller of runControllers.values()) controller.abort();
  runControllers.clear();
  for (const [wfId, state] of runStates) {
    if (state.status === "running" || state.status === "paused") {
      state.status = "idle";
      // 服务关停等于这次运行结束了：先把终态喂给历史，再收尾落盘。
      observeRun(wfId, state);
    }
  }
  flushRunHistory();
  for (const c of wsClients) try { c.socket.destroy(); } catch { /* ok */ }
  wsClients.length = 0;
  server?.close();
  server = null;
  adoptedPort = null;
}

/**
 * 可选的门禁令牌。
 *
 * 默认空：编辑器只监听 127.0.0.1，靠 Host + Origin 校验挡住远程访问和网页跨站。
 * 设了 WORKFLOW_AUTH_TOKEN（或 WORKFLOW_REQUIRE_TOKEN=1 用端口文件里的令牌）之后，
 * 所有页面/接口都要带令牌，用于「本机还有别的用户/别的进程不该操作我的 agent」的场景。
 * 节点用的 /api/ask、/api/progress 例外：它们带的是每个 run 自己的随机令牌。
 */
let authToken = process.env.WORKFLOW_AUTH_TOKEN ?? "";

/**
 * 引擎的配置目录。
 *
 * 引擎按 `${APP_NAME}_CODING_AGENT_DIR` 命名环境变量，`pi` 与 `lyu` 两个产品都认；
 * 都没设时按「文件系统里真实存在的那个」探测，最后才回退旧路径。
 * 与 extensions-pi 的同名实现保持同一优先级 —— 两个包各自独立发布，不能互相 import。
 */
function agentDirPath(): string {
  for (const key of ["LYU_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR", "PI_AGENT_DIR"]) {
    const value = process.env[key];
    if (value) return value.startsWith("~") ? path.join(os.homedir(), value.slice(1)) : value;
  }
  const lyu = path.join(os.homedir(), ".lyu", "agent");
  if (fs.existsSync(lyu)) return lyu;
  return path.join(os.homedir(), ".pi", "agent");
}

// 服务地址落盘，供 Lyu 等外部 UI 读取（纯诊断/便利，写入失败不影响运行）
const PORT_FILE = path.join(agentDirPath(), "workflow-server.json");

/**
 * 跨会话回答提问用的令牌。
 *
 * 工作流服务单例：A 会话起的服务，B 会话会用 adopt 方式连上来。提问挂在 A 的内存里，
 * 所以要能从 B 里回答就得走 HTTP。端口文件已经是 0600、只在本机，令牌写在里面
 * 作为「同一用户」之外的一层区分：其他本机进程拿不到令牌就不能替你作答。
 */
const answerToken = crypto.randomBytes(24).toString("hex");

function writePortFile(actualPort: number) {
  // 隔离运行的实例（测试）是临时的，不该改写这个指针：否则指向一个随时会退出的
  // 端口，别的会话和 Lyu 读到的都是假地址。
  if (process.env.LYU_WORKFLOW_ISOLATED === "1") return;
  try {
    fs.mkdirSync(path.dirname(PORT_FILE), { recursive: true });
    fs.writeFileSync(PORT_FILE, JSON.stringify({
      port: actualPort,
      url: `http://127.0.0.1:${actualPort}`,
      pid: process.pid,
      token: answerToken,
      updatedAt: Date.now(),
    }, null, 2));
    // mode 只在创建时生效；文件已存在时会被忽略，所以要显式收紧到 0600。
    fs.chmodSync(PORT_FILE, 0o600);
  } catch { /* ok */ }
}

function clearPortFile() {
  try { fs.unlinkSync(PORT_FILE); } catch { /* ok */ }
}

interface PortFileInfo {
  port: number;
  url: string;
  pid: number;
  token?: string;
}

function readPortFile(): PortFileInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(PORT_FILE, "utf8")) as PortFileInfo;
    return typeof parsed?.port === "number" ? parsed : null;
  } catch {
    return null;
  }
}

/** 所有挂着的提问：本进程一份，若是别的会话起的服务，再从那边拉一份。 */
async function collectPendingAsks(): Promise<PendingAskInfo[]> {
  const local = [...pendingAsks.values()].map(askInfo);
  const info = readPortFile();
  if (!info?.token || info.pid === process.pid) return local;
  try {
    const res = await fetch(`${info.url}/api/pending`, {
      headers: { "x-workflow-token": info.token },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return local;
    const data = (await res.json()) as { asks?: PendingAskInfo[] };
    return [...local, ...(data.asks ?? [])];
  } catch {
    return local;
  }
}

/** 回答一个提问：本地直接结掉，否则转给拥有服务的那个会话。 */
async function answerAsk(askId: string, answer: string): Promise<boolean> {
  const local = pendingAsks.get(askId);
  if (local) {
    settleAsk(local, { answer });
    return true;
  }
  const info = readPortFile();
  if (!info?.token || info.pid === process.pid) return false;
  try {
    const res = await fetch(`${info.url}/api/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-workflow-token": info.token },
      body: JSON.stringify({ askId, answer }),
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 同一台机器上可能有多个 pi 会话，但编辑器只应该有一个。
 * 已经有服务占着默认端口时直接沿用，不要另起一个各管各的 workflows 表。
 */
async function probeExistingServer(): Promise<number | null> {
  if (process.env.LYU_WORKFLOW_ISOLATED === "1") return null;
  try {
    const res = await fetch(`http://127.0.0.1:${CONFIGURED_PORT}/api/status`, {
      signal: AbortSignal.timeout(700),
    });
    if (!res.ok) return null;
    const body = await res.json() as { ok?: boolean };
    return body?.ok ? CONFIGURED_PORT : null;
  } catch {
    return null;
  }
}

let adoptedPort: number | null = null;

/** 幂等：已启动则直接返回端口，端口被别人占着则沿用别人的 */
async function ensureServer(): Promise<number> {
  if (server) return port;
  if (adoptedPort) return adoptedPort;
  const existing = await probeExistingServer();
  if (existing !== null) {
    adoptedPort = existing;
    port = existing;
    console.error(`[workflow] 复用已有服务 http://127.0.0.1:${existing}`);
    return existing;
  }
  // 这里原来写的是 DEFAULT_PORT，把上面刚算好的配置值重置掉了 —— 于是 WORKFLOW_PORT
  // 永远不生效，而默认端口被占时会默默顺延到下一个，外部 UI 拿到的是个猜不到的地址。
  port = CONFIGURED_PORT;
  const actualPort = await startServer();
  writePortFile(actualPort);
  return actualPort;
}

// ─── 扩展入口 ──────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  piRef = pi;

  // workflow_run_agent —— 让 agent 在 codemode 脚本里按需跑一个 workflow 的 agent 节点。
  // 节点能力全部复用 executeAgentNode（模型 + 兜底链、工具白名单/黑名单、自定义工具、
  // MCP、节点超时、中止），运行也照常记进 workflow 的运行历史。
  // 编排那一层（多节点/回边/循环）不在这里：codemode 脚本用 JS 直接写就是了。
  const AGENT_NODE_PARAMS = Type.Object({
    label: Type.Optional(Type.String({ description: "Node name for logs, e.g. coder / reviewer" })),
    input: Type.String({ description: "Task or upstream input for this node" }),
    systemPrompt: Type.Optional(Type.String({ description: "System prompt / role instructions" })),
    model: Type.Optional(Type.String({ description: "Primary model id (optional)" })),
    fallbackModels: Type.Optional(
      Type.Array(Type.String(), { description: "Fallback model ids tried in order if primary fails" }),
    ),
    tools: Type.Optional(Type.Array(Type.String(), { description: "Tool whitelist for this node" })),
    disabledTools: Type.Optional(Type.Array(Type.String(), { description: "Tool blacklist for this node" })),
    extensions: Type.Optional(
      Type.Array(Type.String(), { description: "Extra pi extension paths to load for this node" }),
    ),
    mcpConfig: Type.Optional(Type.String({ description: "Optional MCP config path" })),
    mcpServers: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "MCP server names (as in the MCP config) this node may use; each becomes a custom tool of type mcp",
      }),
    ),
    allowAsk: Type.Optional(
      Type.Boolean({
        description:
          "Let this node call ask_user (长轮询等人回答，没人答就按超时带假设继续). Blocks the script until answered.",
      }),
    ),
  });

  const AGENT_NODE_OUTPUT = Type.Object({
    output: Type.String({ description: "Final text output from the agent node" }),
    nodeId: Type.String(),
    label: Type.String(),
    model: Type.Optional(Type.String()),
    durationMs: Type.Number(),
  });

  pi.registerTool({
    name: "workflow_run_agent",
    label: "Workflow Run Agent",
    description:
      "Run an isolated workflow agent node with a chosen model, fallbackModels, systemPrompt, and tool restrictions. Ideal for calling in loops or in parallel from codemode.",
    promptSnippet: "Run one workflow agent node in its own subprocess, with its own model, system prompt and tool set",
    promptGuidelines: [
      "Call workflow_run_agent from a codemode script when a subtask needs its own model, system prompt or tool set; treat one call as one workflow node and write the loop / fan-out / branching in JS.",
      "`allowAsk: true` lets the node ask the human mid-run and blocks until they answer or the ask times out, so it needs a human watching — leave it off for unattended loops.",
    ],
    // 只从 codemode 脚本里调（exposure: codemode 的工具不进模型的工具清单，
    // 但会出现在 codemode 的 system prompt 段里，脚本里按名字就能调）
    exposure: "codemode",
    parameters: AGENT_NODE_PARAMS,
    outputSchema: AGENT_NODE_OUTPUT,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const depth = codemodeDepthWithinLimit();

      const node: WorkflowNode = {
        id: `cm-${crypto.randomUUID().slice(0, 8)}`,
        type: "agent",
        label: params.label || "agent",
        position: { x: 0, y: 0 },
        config: {
          systemPrompt: params.systemPrompt,
          model: params.model,
          fallbackModels: params.fallbackModels,
          tools: params.tools,
          disabledTools: params.disabledTools,
          extensions: params.extensions,
          mcpConfig: params.mcpConfig,
          // MCP 只认 customTools 里的 mcp 条目：只给 mcpConfig 的话 resolveCustomTools
          // 直接返回，适配器和 --mcp-config 都不会挂上（编辑器里也是同一个规则）。
          customTools: (params.mcpServers ?? []).map(name => ({
            name,
            description: `MCP server ${name}`,
            type: "mcp" as const,
            source: name,
          })),
        },
      };

      const startedAt = Date.now();
      const modelTag = node.config.model ? ` [${node.config.model}]` : "";
      const statusKey = `workflow-agent-${node.id}`;
      const runId = `cm-${Date.now()}-${node.id}`;
      const allowAsk = params.allowAsk === true;

      const reportProgress = () => {
        const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        const msg = `workflow node "${node.label}"${modelTag} running... (${elapsedSec}s)`;
        ctx?.ui?.setStatus(statusKey, msg);
        onUpdate?.({
          content: [{ type: "text", text: msg }],
          details: { nodeId: node.id, label: node.label, model: node.config.model, elapsedSec },
        });
      };

      await waitForRunSlot(signal);

      // 自己的 controller：调用方中止和 /workflow stop（stopServer 会 abort runControllers）都能收掉它
      const controller = new AbortController();
      const abortFromCaller = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener("abort", abortFromCaller, { once: true });
      runControllers.set(runId, controller);

      // allowAsk 才建这两样：runTokens 在，节点子进程才会拿到 WORKFLOW_ASK_URL/进度地址；
      // runStates 在，/api/ask 才认这次运行（不在就直接 409 判成已结束）。
      if (allowAsk) {
        // 提问通道跑在本进程的 HTTP 服务上，页面/命令都没开时它可能还没起来。
        // 起不来不算失败：节点照样跑，只是 ask_user 会报「通道不可用」自己拿主意。
        try {
          await ensureServer();
        } catch (err) {
          process.stderr.write(
            `[workflow] codemode 节点 ${node.label} 的提问通道没起来：${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
        runTokens.set(runId, crypto.randomBytes(16).toString("hex"));
        runStates.set(runId, { status: "running", iteration: 0, results: { [node.id]: { status: "running" } } });
      }

      reportProgress();
      const timer = setInterval(reportProgress, 1000);

      startRun({
        runId,
        workflowId: runId,
        workflowName: `codemode: ${node.label}`,
        input: params.input,
        nodeLabels: { [node.id]: node.label },
      });
      observeRun(runId, {
        status: "running",
        currentStep: node.id,
        results: { [node.id]: { status: "running" } },
      });

      try {
        const output = await executeAgentNode(node, params.input, controller.signal, {
          workflowId: runId,
          cmDepth: depth,
        });
        const durationMs = Date.now() - startedAt;
        observeRun(runId, {
          status: "done",
          finalOutput: output,
          results: { [node.id]: { status: "done", output } },
        });

        const structuredContent = {
          output,
          nodeId: node.id,
          label: node.label,
          ...(node.config.model ? { model: node.config.model } : {}),
          durationMs,
        };
        return {
          content: [{ type: "text", text: output }],
          details: structuredContent,
          structuredContent,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        observeRun(runId, {
          status: "error",
          currentStep: node.id,
          error: message,
          results: { [node.id]: { status: "error", error: message } },
        });
        throw err;
      } finally {
        clearInterval(timer);
        ctx?.ui?.setStatus(statusKey, undefined);
        // 收尾顺序：先结掉还挂着的提问（子进程已在上面中止），再撤掉这次运行的身份
        cancelAsksFor(runId);
        runControllers.delete(runId);
        runTokens.delete(runId);
        runStates.delete(runId);
        signal?.removeEventListener("abort", abortFromCaller);
        releaseRunSlot(); // 腾出一个槽位，排队的 workflow 该跑了
      }
    },
  });

  // ── workflow_run_graph：把人和编辑器画好、存盘的整张图当成一个可调用单元 ──
  // 编排引擎本来就是独立函数（validateWorkflow + runWorkflow），这里只是换个入口：
  // 按 id 读存盘图 → 跑完整张图 → 把 finalOutput 和各节点结果交回去。
  // 只收存盘图（不接内联 nodes/edges）：节点 id 和端口（out|true|false|body|done）是运行期
  // 才报错的 DSL，让人在编辑器里画、模型只负责挑图调用，比让模型现写一张图稳当得多。
  const GRAPH_PARAMS = Type.Object({
    list: Type.Optional(
      Type.Boolean({
        description: "只列出存盘的工作流（id / 名字 / 节点数 / 循环上限），不跑任何东西；给了它就忽略其余参数",
      }),
    ),
    workflowId: Type.Optional(Type.String({ description: "要跑的存盘工作流 id（先 list: true 看）" })),
    input: Type.Optional(Type.String({ description: "本次运行的输入，喂给 Input 节点" })),
    globalMaxLoops: Type.Optional(
      Type.Number({
        description:
          "覆盖图里配的循环上限（1–100）。不给就用用户在编辑器里配的那个值——codemode 不该悄悄换成自己的默认值",
      }),
    ),
    allowAsk: Type.Optional(
      Type.Boolean({ description: "让图里的节点能调 ask_user（阻塞到有人回答或超时）；无人值守的循环里别开" }),
    ),
  });

  const GRAPH_OUTPUT = Type.Object({
    workflows: Type.Optional(
      Type.Array(
        Type.Object({
          id: Type.String(),
          name: Type.String(),
          nodes: Type.Number(),
          globalMaxLoops: Type.Number({ description: "跑这张图会给它用的循环上限" }),
          updatedAt: Type.Number(),
        }),
      ),
    ),
    finalOutput: Type.Optional(Type.String()),
    runId: Type.Optional(Type.String()),
    globalMaxLoops: Type.Optional(Type.Number({ description: "这次运行实际用的循环上限" })),
    waves: Type.Optional(Type.Number({ description: "superstep 波次数：每推进一轮节点 +1" })),
    durationMs: Type.Optional(Type.Number()),
    nodes: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object({
          label: Type.String(),
          status: Type.String(),
          iterations: Type.Optional(Type.Number()),
          output: Type.Optional(Type.String()),
          error: Type.Optional(Type.String()),
        }),
      ),
    ),
  });

  pi.registerTool({
    name: "workflow_run_graph",
    label: "Workflow Run Graph",
    description:
      "Run a whole saved workflow graph (one drawn and saved in the workflow editor) as a single call and get its final output. Pass list: true first to find the id.",
    promptSnippet: "Run a saved workflow graph end to end, or list the saved graphs",
    promptGuidelines: [
      "Orchestrate in codemode JS by default; reach for workflow_run_graph when the graph already exists (list: true shows the ids) or when you want its per-node run bookkeeping and loop budget.",
      "globalMaxLoops defaults to the value the user configured for that graph; only pass it to change that budget on purpose.",
    ],
    exposure: "codemode",
    parameters: GRAPH_PARAMS,
    outputSchema: GRAPH_OUTPUT,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      // list：把存盘图摊开（id / 名字 / 节点数 / 这次会给它用的循环上限）
      if (params.list === true) {
        const rows = listSavedWorkflows().map(item => {
          let nodes = 0;
          let loops = effectiveMaxLoops({});
          try {
            const saved = JSON.parse(fs.readFileSync(savedPath(item.id), "utf8")) as Workflow;
            nodes = saved.nodes?.length ?? 0;
            loops = effectiveMaxLoops(saved);
          } catch { /* 读不动的图就报 0，至少 id 和名字还在 */ }
          return { id: item.id, name: item.name, nodes, globalMaxLoops: loops, updatedAt: item.updatedAt };
        });
        const text = rows.length
          ? `存盘的工作流：\n` +
            rows.map(r => `- ${r.name} · id=${r.id} · ${r.nodes} 个节点 · globalMaxLoops=${r.globalMaxLoops}`).join("\n")
          : "还没有存盘的工作流：让对方在 /workflow 编辑器里画完点保存";
        const structuredContent = { workflows: rows };
        return { content: [{ type: "text", text }], details: structuredContent, structuredContent };
      }

      const depth = codemodeDepthWithinLimit();
      const workflowId = String(params.workflowId ?? "").trim();
      const input = String(params.input ?? "");
      if (!workflowId) throw new Error("要跑图就给 workflowId；不知道有哪些就先调 list: true");
      if (!input.trim()) throw new Error("要跑图就给 input（会喂给 Input 节点）");

      const file = savedPath(workflowId); // 顺带校验 id 格式
      if (!fs.existsSync(file)) throw new Error(`没有这个存盘工作流：${workflowId}（先 list: true 看现存哪些）`);
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Workflow;

      const startedAt = Date.now();
      const runId = `cmg-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
      const loops = effectiveMaxLoops(saved, params.globalMaxLoops);
      const wf: Workflow = {
        ...saved,
        // 用本次运行的 id：不占用存盘图的身份，同一张图可以同时在编辑器里跑
        id: runId,
        name: `codemode: ${saved.name}`,
        globalMaxLoops: loops,
        maxUpstreamLength: saved.maxUpstreamLength ?? 8000,
        createdAt: saved.createdAt ?? startedAt,
        updatedAt: Date.now(),
      };
      validateWorkflow(wf, true);

      const state: RunState = { status: "running", iteration: 0, results: {}, pendingAsks: [] };
      for (const node of wf.nodes) state.results[node.id] = { status: "pending" };

      const statusKey = `workflow-graph-${runId}`;
      const allowAsk = params.allowAsk === true;

      const reportProgress = () => {
        const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        const current = wf.nodes.find(n => n.id === state.currentStep)?.label;
        const msg = `workflow graph "${saved.name}" running...${current ? ` (${current})` : ""} (${elapsedSec}s)`;
        ctx?.ui?.setStatus(statusKey, msg);
        onUpdate?.({
          content: [{ type: "text", text: msg }],
          details: { runId, workflowName: saved.name, currentNode: current, elapsedSec },
        });
      };

      await waitForRunSlot(signal);

      const controller = new AbortController();
      const abortFromCaller = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener("abort", abortFromCaller, { once: true });
      runControllers.set(runId, controller);

      // 图的 state 本来就要造（runWorkflow 要它），顺手挂进 runStates —— /api/ask 和
      // /workflow ask 认的是它。ask 令牌只在 allowAsk 时发，否则节点子进程拿不到 ask 地址，
      // 也就不会莫名其妙卡在问人上。
      runStates.set(runId, state);
      if (allowAsk) {
        try {
          await ensureServer();
        } catch (err) {
          process.stderr.write(
            `[workflow] codemode 图 ${saved.name} 的提问通道没起来：${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
        runTokens.set(runId, crypto.randomBytes(16).toString("hex"));
      }

      reportProgress();
      const timer = setInterval(reportProgress, 1000);

      startRun({
        runId,
        workflowId: runId,
        workflowName: wf.name,
        input,
        nodeLabels: Object.fromEntries(wf.nodes.map(n => [n.id, n.label])),
        // 有快照才进得了 /workflow resume：续跑时已完成节点的输出直接复用，不重复花钱
        workflowSnapshot: wf,
      });

      try {
        await runWorkflow(wf, state, input, controller.signal, depth);
        const durationMs = Date.now() - startedAt;
        observeRun(runId, state); // 广播已经喂过历史，这里保证终态落盘

        const nodes: Record<string, { label: string; status: string; iterations?: number; output?: string; error?: string }> = {};
        for (const n of wf.nodes) {
          const r = state.results[n.id];
          nodes[n.id] = {
            label: n.label,
            status: r?.status ?? "pending",
            ...(r?.iterations ? { iterations: r.iterations } : {}),
            ...(r?.output !== undefined ? { output: clipOutput(r.output) } : {}),
            ...(r?.error ? { error: r.error } : {}),
          };
        }

        const structuredContent = {
          finalOutput: state.finalOutput ?? "",
          runId,
          globalMaxLoops: loops,
          waves: state.iteration,
          durationMs,
          nodes,
        };
        return {
          content: [{ type: "text", text: state.finalOutput ?? "" }],
          details: structuredContent,
          structuredContent,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        observeRun(runId, { status: "error", currentStep: state.currentStep, error: message, results: state.results });
        throw err;
      } finally {
        clearInterval(timer);
        ctx?.ui?.setStatus(statusKey, undefined);
        cancelAsksFor(runId); // 先结掉还挂着的提问，再撤掉这次运行的身份
        runControllers.delete(runId);
        runTokens.delete(runId);
        runStates.delete(runId);
        signal?.removeEventListener("abort", abortFromCaller);
        releaseRunSlot();
      }
    },
  });

  pi.registerCommand("workflow", {
    description: "Open workflow editor — visually compose multi-agent pipelines",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      // 模型列表要按本机的 provider/凭据动态给（以前前端写死了 4 个）。
      // 测试里的 stub ctx 是 {}，所以只能读不能赌它存在。
      if (ctx?.modelRegistry) modelRegistryRef = ctx.modelRegistry;

      if (args.trim() === "stop") {
        const owned = server !== null;
        stopServer();
        if (owned) clearPortFile();
        pi.sendMessage({ customType: "workflow", content: "Workflow server stopped", display: true });
        return;
      }

      // /workflow ask —— 看当前挂着的提问；/workflow answer <askId> <回答> —— 从终端回答。
      // 提问原本只能从编辑器页面答，关掉页面就等于没有提问能力。
      if (/^ask\b/.test(args.trim()) || args.trim().startsWith("answer")) {
        const trimmed = args.trim();
        if (trimmed.startsWith("answer")) {
          const match = /^answer\s+(\S+)\s+([\s\S]+)$/.exec(trimmed);
          if (!match) {
            pi.sendMessage({ customType: "workflow", content: "用法：/workflow answer <askId> <回答>", display: true });
            return;
          }
          const askId = match[1] ?? "";
          const answer = match[2] ?? "";
          const done = await answerAsk(askId, answer.trim());
          pi.sendMessage({
            customType: "workflow",
            content: done ? `已作答：${askId}` : `没有这条提问（或服务属于另一个会话且不可达）：${askId}`,
            display: true,
          });
          return;
        }

        const asks = await collectPendingAsks();
        const content = !asks.length
          ? "当前没有待回答的提问"
          : [
              `待回答 ${asks.length} 条：`,
              ...asks.map(ask => {
                const age = Math.round((Date.now() - ask.askedAt) / 1000);
                const options = ask.options.length ? `\n     选项: ${ask.options.join(" / ")}` : "";
                return `• [${ask.nodeLabel}] ${ask.question}${options}\n     ${ask.askId}（已等 ${age}s）\n     回答：/workflow answer ${ask.askId} <你的回答>`;
              }),
            ].join("\n");
        pi.sendMessage({ customType: "workflow", content, display: true });
        return;
      }

      // /workflow runs [n] —— 看最近几次运行；/workflow show <runId> —— 看一次运行里每个节点干了什么。
      // 运行历史落在 ~/.pi/agent/workflow-runs/，服务重启也在。
      if (args.trim().startsWith("runs") || args.trim().startsWith("show")) {
        const [sub, rest] = args.trim().split(/\s+/);
        if (sub === "runs") {
          const limit = Number(rest) > 0 ? Math.min(Number(rest), 100) : 10;
          const runs = listRuns(limit);
          const content = !runs.length
            ? `还没有运行历史（${RUNS_DIR}）`
            : runs
                .map(run => {
                  const when = new Date(run.startedAt).toLocaleString("zh-CN");
                  const cost = run.durationMs ? `${(run.durationMs / 1000).toFixed(1)}s` : "进行中";
                  const failed = run.failedNodes.length ? ` 失败节点: ${run.failedNodes.join(", ")}` : "";
                  return `${when}  ${run.status.padEnd(7)} ${cost.padEnd(7)} ${run.workflowName ?? run.workflowId}  ${run.runId}${failed}`;
                })
                .join("\n");
          pi.sendMessage({ customType: "workflow", content, display: true });
          return;
        }
        const run = rest ? readRun(rest) : null;
        if (!run) {
          pi.sendMessage({ customType: "workflow", content: `没有这次运行：${rest ?? "(缺少 runId)"}`, display: true });
          return;
        }
        const lines = [
          `${run.workflowName ?? run.workflowId}  ${run.status}  ${new Date(run.startedAt).toLocaleString("zh-CN")}`,
          `输入: ${run.input.slice(0, 200)}`,
        ];
        for (const [nodeId, node] of Object.entries(run.nodes)) {
          const label = run.nodeLabels[nodeId] ?? nodeId;
          const cost = node.durationMs ? `${(node.durationMs / 1000).toFixed(1)}s` : "-";
          lines.push(`• ${label}: ${node.status} ${cost}${node.error ? ` — ${node.error.slice(0, 120)}` : ""}`);
          if (node.asks?.length) {
            for (const ask of node.asks) lines.push(`    问: ${ask.question.slice(0, 100)} → ${ask.answer.slice(0, 100)}`);
          }
        }
        if (run.finalOutput) lines.push(`输出: ${run.finalOutput.slice(0, 400)}`);
        if (run.error) lines.push(`错误: ${run.error}`);
        pi.sendMessage({ customType: "workflow", content: lines.join("\n"), display: true });
        return;
      }

      const actualPort = await ensureServer();
      const url = `http://127.0.0.1:${actualPort}`;
      openBrowser(authToken ? `${url}/?token=${authToken}` : url);

      pi.sendMessage({
        customType: "workflow",
        content: `Workflow editor: ${url}`,
        display: true,
        details: { url, port: actualPort },
      });
    },
  });

  // 服务默认随会话自动起（不需要用户敲一次 /workflow），而自动起那条路上没有
  // 命令处理器里的 ctx —— 模型注册表只能靠这个钩子拿。不拿的话，从桌面
  // 「Workflow」按钮进去，模型下拉里就只剩 default。
  pi.on("session_start", (_event, ctx) => {
    if (ctx?.modelRegistry) modelRegistryRef = ctx.modelRegistry;
  });

  console.error("[workflow] Extension loaded — /workflow to open editor");

  // 默认在会话启动时就把服务拉起来：Lyu 的「Workflow」按钮是固定地址，
  // 不能依赖用户先手动敲一次 /workflow。LYU_WORKFLOW_AUTOSTART=0 可关。
  if (process.env.LYU_WORKFLOW_AUTOSTART !== "0" && process.env.LYU_WORKFLOW_ISOLATED !== "1") {
    void ensureServer()
      .then(p => console.error(`[workflow] Server ready http://127.0.0.1:${p}`))
      .catch(e => console.error(`[workflow] Autostart failed: ${e?.message ?? e}`));
  }
}
