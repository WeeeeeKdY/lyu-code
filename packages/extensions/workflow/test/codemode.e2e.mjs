/**
 * workflow_run_agent 冒烟测试（不需要真实 LLM）
 *
 *   node test/codemode.e2e.mjs
 *
 * 用 LUX_WORKFLOW_AGENT_COMMAND 指向 test/fake-agent.sh 冒充节点 agent，覆盖：
 *   1. 普通节点：能从 codemode 直接调起来，结构化结果字段齐
 *   2. allowAsk + 没人回答：提问走 /api/ask 长轮询，超时后节点带假设继续
 *   3. allowAsk + 页面回答：run:needInput 广播 → 回答 → 节点拿到答案
 *   4. 嵌套深度上限：WORKFLOW_CM_DEPTH 到了就拒
 * 顺带验证槽位没漏（最后一个普通节点还能跑起来，不卡在并发上限上）。
 *
 * 运行会在 ~/.pi/agent/workflow-runs/ 里留下几条 `codemode: …` 记录；
 * 不想污染真实历史就 `HOME=/tmp/wf-home node test/codemode.e2e.mjs`。
 */
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { createRequire } from "node:module";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(TEST_DIR, "..");
const require = createRequire(path.join(PKG_DIR, "package.json"));
const WebSocket = require("ws");

const FAKE_AGENT = path.join(TEST_DIR, "fake-agent.sh");
fs.chmodSync(FAKE_AGENT, 0o755);

// 品牌前后缀两套都设上：lux / lyu 两份扩展读的变量名不同，这一份测试两处通用。
for (const prefix of ["LUX", "LYU"]) {
  process.env[`${prefix}_WORKFLOW_ISOLATED`] = "1";
  process.env[`${prefix}_WORKFLOW_NO_OPEN`] = "1";
  process.env[`${prefix}_WORKFLOW_AGENT_COMMAND`] = FAKE_AGENT;
}
process.env.WORKFLOW_ASK_TIMEOUT_MS = "1500";
process.env.WORKFLOW_PORT = String(18700 + Math.floor(Math.random() * 200));

const commands = {};
const tools = {};
let port = null;
const stubPi = {
  registerCommand: (name, def) => { commands[name] = def; },
  registerTool: (def) => { tools[def.name] = def; },
  sendMessage: (msg) => { if (msg?.details?.port) port = msg.details.port; },
  sendUserMessage() {},
  on() {},
};

// 裸 node 不认 "./run-history.js" → "./run-history.ts" 的源码映射，所以测编译产物
const ext = (await import(path.join(PKG_DIR, "dist/index.js"))).default;
ext(stubPi);

const tool = tools.workflow_run_agent;
if (!tool) { console.error("❌ 没注册 workflow_run_agent"); process.exit(1); }
if (tool.exposure !== "codemode") { console.error(`❌ exposure 应为 codemode，实为 ${tool.exposure}`); process.exit(1); }

const statuses = [];
const ctx = { ui: { setStatus: (key, text) => statuses.push([key, text]) } };

const scenario = async (name, fn) => {
  process.stdout.write(`\n▶ ${name}\n`);
  try {
    await fn();
  } catch (err) {
    console.error(`  ❌ ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
};

const call = async (params, opts = {}) => {
  const out = await tool.execute(
    "test-call",
    params,
    opts.signal,
    (update) => { opts.onUpdate?.(update); },
    ctx,
  );
  return out.structuredContent ?? {};
};

// 1) 普通节点，不提问
await scenario("1) 普通节点不提问", async () => {
  process.env.WF_TEST_MODE = "plain";
  const res = await call({ input: "跑一下", label: "planner", tools: ["read"] });
  if (!res.output.includes("PLAIN_OUTPUT")) throw new Error(`输出不对：${res.output}`);
  for (const key of ["output", "nodeId", "label", "durationMs"]) {
    if (res[key] === undefined) throw new Error(`structuredContent 缺 ${key}`);
  }
  if (!String(res.nodeId).startsWith("cm-")) throw new Error(`nodeId 前缀不对：${res.nodeId}`);
  if (!(res.durationMs >= 0)) throw new Error(`durationMs 不对：${res.durationMs}`);
  console.log(`  ✓ ${JSON.stringify(res).slice(0, 120)}`);
});

// 2) allowAsk，没人回答 -> 超时兜底（这一步也顺带把 HTTP 服务拉起来）
await scenario("2) allowAsk + 无人回答 -> 超时兜底", async () => {
  process.env.WF_TEST_MODE = "ask";
  const startedAt = Date.now();
  const res = await call({ input: "生成建表脚本", label: "asker", allowAsk: true });
  if (!res.output.includes('"timedOut":true')) throw new Error(`超时路径不对：${res.output}`);
  if (Date.now() - startedAt < 1000) throw new Error("提问没等够超时就返回了");
  console.log(`  ✓ timedOut, 耗时 ${Math.round((Date.now() - startedAt) / 100) / 10}s`);
});

// 3) allowAsk，页面回答 -> 节点拿到答案
await scenario("3) allowAsk + 页面回答", async () => {
  process.env.WF_TEST_MODE = "ask";
  const status = await fetch(`http://127.0.0.1:${process.env.WORKFLOW_PORT}/api/status`).then(r => r.json());
  if (!status?.ok) throw new Error("workflow 服务没起来");

  const ws = new WebSocket(`ws://127.0.0.1:${process.env.WORKFLOW_PORT}/ws`);
  let answered = false;
  const pending = call({ input: "生成建表脚本", label: "asker", allowAsk: true });
  await new Promise((resolve, reject) => {
    ws.on("error", reject);
    ws.on("open", resolve);
  });
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type !== "run:needInput") return;
    if (!msg.data?.askId || !msg.data?.question) { console.error("  ❌ 提问载荷不完整"); process.exit(1); }
    answered = true;
    ws.send(JSON.stringify({ type: "run:answer", data: { askId: msg.data.askId, answer: "Postgres" } }));
  });
  const res = await pending;
  ws.close();
  if (!answered) throw new Error("没收到 run:needInput 广播");
  if (!res.output.includes("Postgres")) throw new Error(`回答没回传：${res.output}`);
  console.log(`  ✓ 回答已回传：${JSON.stringify(res.output).slice(0, 90)}`);
});

// 4) 嵌套深度上限
await scenario("4) 嵌套深度上限", async () => {
  process.env.WF_TEST_MODE = "plain";
  process.env.WORKFLOW_CM_DEPTH = "2";
  let threw = null;
  try {
    await call({ input: "套娃", label: "nested" });
  } catch (err) {
    threw = err;
  }
  delete process.env.WORKFLOW_CM_DEPTH;
  if (!threw) throw new Error("深度到上限了还让它跑");
  if (!String(threw.message).includes("嵌套已达上限")) throw new Error(`报错不对：${threw.message}`);
  console.log(`  ✓ ${threw.message.slice(0, 60)}…`);
});

// 5) 槽位没漏：拒绝过之后还能正常跑
await scenario("5) 槽位没漏（深度拒绝后仍能跑）", async () => {
  process.env.WF_TEST_MODE = "plain";
  const res = await call({ input: "再跑一次", label: "after" });
  if (!res.output.includes("PLAIN_OUTPUT")) throw new Error(`输出不对：${res.output}`);
  console.log("  ✓ 还能跑");
});

// 中途中止（signal）应该收敛，不残留
await scenario("6) 调用方中止 -> 立即收敛", async () => {
  process.env.WF_TEST_MODE = "ask";
  const controller = new AbortController();
  const pending = call({ input: "会中止", label: "abortee", allowAsk: true }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 300);
  let threw = null;
  try { await pending; } catch (err) { threw = err; }
  if (!threw) throw new Error("中止了却没报错");
  console.log(`  ✓ ${String(threw.message).slice(0, 60)}`);
});

// 7) MCP 服务器名真的传到 resolveCustomTools 里（不存在的服务器应该在启动子进程前就报错）
await scenario("7) mcpServers 透传给节点", async () => {
  process.env.WF_TEST_MODE = "plain";
  let threw = null;
  try {
    await call({ input: "用一下 MCP", label: "mcp-user", mcpServers: ["nonexistent-server"] });
  } catch (err) {
    threw = err;
  }
  if (!threw) throw new Error("不存在的 MCP 服务器居然跑起来了");
  if (!/MCP/.test(String(threw.message))) throw new Error(`报错不像 MCP 相关：${threw.message}`);
  console.log(`  ✓ ${String(threw.message).slice(0, 70)}…`);
});

// ── workflow_run_graph（存盘图）──
const graphTool = tools.workflow_run_graph;
if (!graphTool) { console.error("❌ 没注册 workflow_run_graph"); process.exit(1); }

const callGraph = async (params, opts = {}) => {
  const out = await graphTool.execute("test-graph-call", params, opts.signal, opts.onUpdate ?? (() => {}), ctx);
  return out.structuredContent ?? {};
};

// 往 HOME 里真的存一张图：input -> agent -> output，循环上限配成 3
const GRAPH_ID = "11111111-2222-3333-4444-555555555555";
const workflowsDir = path.join(os.homedir(), ".pi", "agent", "workflows");
fs.mkdirSync(workflowsDir, { recursive: true });
fs.writeFileSync(
  path.join(workflowsDir, `${GRAPH_ID}.json`),
  JSON.stringify({
    id: GRAPH_ID,
    name: "smoke graph",
    nodes: [
      { id: "n-in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "n-agent", type: "agent", label: "Planner", config: {}, position: { x: 100, y: 0 } },
      { id: "n-out", type: "output", label: "Output", config: {}, position: { x: 200, y: 0 } },
    ],
    edges: [
      { id: "e1", source: "n-in", target: "n-agent", sourcePort: "out" },
      { id: "e2", source: "n-agent", target: "n-out", sourcePort: "out" },
    ],
    globalMaxLoops: 3, // 用户在编辑器里配的值，codemode 默认就该用这个
    maxUpstreamLength: 8000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }, null, 2),
);

// 8) list：能看到刚存的图，且报的是图里配的循环上限
await scenario("8) list 列出存盘图", async () => {
  const res = await callGraph({ list: true });
  const row = (res.workflows ?? []).find(w => w.id === GRAPH_ID);
  if (!row) throw new Error(`list 里没看到存的图：${JSON.stringify(res).slice(0, 200)}`);
  if (row.nodes !== 3) throw new Error(`节点数不对：${row.nodes}`);
  if (row.globalMaxLoops !== 3) throw new Error(`循环上限应是图里配的 3，实为 ${row.globalMaxLoops}`);
  console.log(`  ✓ ${row.name} · ${row.nodes} 节点 · globalMaxLoops=${row.globalMaxLoops}`);
});

// 9) 跑整张图：默认用用户配的 globalMaxLoops
await scenario("9) 跑存盘图（循环上限用用户配的）", async () => {
  process.env.WF_TEST_MODE = "plain";
  const res = await callGraph({ workflowId: GRAPH_ID, input: "跑一下图" });
  if (!String(res.finalOutput).includes("PLAIN_OUTPUT")) throw new Error(`finalOutput 不对：${res.finalOutput}`);
  if (res.globalMaxLoops !== 3) throw new Error(`没用图里配的循环上限：${res.globalMaxLoops}`);
  if (!(res.waves >= 1)) throw new Error(`waves 不对：${res.waves}`);
  const agent = res.nodes?.["n-agent"];
  if (agent?.status !== "done") throw new Error(`节点状态不对：${JSON.stringify(agent)}`);
  if (!String(agent.output).includes("PLAIN_OUTPUT")) throw new Error("节点输出没回传");
  if (!String(res.runId).startsWith("cmg-")) throw new Error(`runId 前缀不对：${res.runId}`);
  console.log(`  ✓ finalOutput + ${res.waves} 波 · globalMaxLoops=${res.globalMaxLoops}`);
});

// 10) 显式覆盖循环上限
await scenario("10) globalMaxLoops 可覆盖", async () => {
  process.env.WF_TEST_MODE = "plain";
  const res = await callGraph({ workflowId: GRAPH_ID, input: "再跑", globalMaxLoops: 7 });
  if (res.globalMaxLoops !== 7) throw new Error(`覆盖没生效：${res.globalMaxLoops}`);
  console.log(`  ✓ globalMaxLoops=${res.globalMaxLoops}`);
});

// 11) 图的 allowAsk 也能走通（没人答 -> 超时后节点带假设继续）
await scenario("11) 图的 allowAsk 通道", async () => {
  process.env.WF_TEST_MODE = "ask";
  const res = await callGraph({ workflowId: GRAPH_ID, input: "图里节点要提问", allowAsk: true });
  if (!String(res.finalOutput).includes('"timedOut":true')) throw new Error(`超时路径不对：${res.finalOutput}`);
  console.log(`  ✓ ${JSON.stringify(res.finalOutput).slice(0, 80)}`);
});

// 12) 不存在的图 / 缺参数
await scenario("12) 不存在的图报错", async () => {
  let threw = null;
  try {
    await callGraph({ workflowId: "99999999-8888-7777-6666-555555555555", input: "x" });
  } catch (err) {
    threw = err;
  }
  if (!threw) throw new Error("不存在的图居然跑起来了");
  if (!String(threw.message).includes("没有这个存盘工作流")) throw new Error(`报错不对：${threw.message}`);
  let threw2 = null;
  try {
    await callGraph({ input: "x" });
  } catch (err) {
    threw2 = err;
  }
  if (!threw2) throw new Error("没给 workflowId 也跑了");
  console.log("  ✓ 两个都拒了");
});

console.log("\n✅ 全部场景通过");
process.exit(0);
