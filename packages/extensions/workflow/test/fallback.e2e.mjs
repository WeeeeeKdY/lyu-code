/**
 * 兜底模型链 / 子代理开关回归测试。不需要真实 LLM。
 *
 *   node test/fallback.e2e.mjs
 *
 * 覆盖：
 *   1. 主模型失败（bad-model 非 0 退出）⇒ 自动换 fallbackModels 里的下一个重跑，run 仍然 done
 *   2. 全链都失败 ⇒ run 进 error（不能假装成功）
 *   3. allowSubagent ⇒ 子进程参数里带上 subagent.ts，且 WORKFLOW_SUBAGENT_MODEL 传到了子进程
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { createRequire } from "node:module";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(TEST_DIR, "..");
const require = createRequire(path.join(PKG_DIR, "package.json"));
const WebSocket = require("ws");

const FAKE_AGENT = path.join(TEST_DIR, "fake-fallback-agent.sh");
fs.chmodSync(FAKE_AGENT, 0o755);

process.env.LYU_WORKFLOW_NO_OPEN = "1";
process.env.LYU_WORKFLOW_ISOLATED = "1";
process.env.LYU_WORKFLOW_AGENT_COMMAND = FAKE_AGENT;

const commands = {};
let port = null;
const stubPi = {
  registerCommand: (name, def) => { commands[name] = def; },
  sendMessage: (msg) => { if (msg?.details?.port) port = msg.details.port; },
  sendUserMessage() {},
  registerTool() {},
  on() {},
};

const ext = (await import(path.join(PKG_DIR, "dist/index.js"))).default;
ext(stubPi);
await commands.workflow.handler("", {});

for (let i = 0; i < 200 && !port; i++) await new Promise(r => setTimeout(r, 50));
if (!port) throw new Error("workflow 服务未启动");

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
const send = (type, data) => ws.send(JSON.stringify({ type, data }));

function makeWorkflow(name, agentConfig) {
  return {
    id: crypto.randomUUID(),
    name,
    nodes: [
      { id: "n-in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "n-agent", type: "agent", label: "Planner", config: { tools: ["read"], ...agentConfig }, position: { x: 200, y: 0 } },
      { id: "n-out", type: "output", label: "Output", config: {}, position: { x: 400, y: 0 } },
    ],
    edges: [
      { id: "e1", source: "n-in", target: "n-agent", sourcePort: "out" },
      { id: "e2", source: "n-agent", target: "n-out", sourcePort: "out" },
    ],
    globalMaxLoops: 3,
    maxUpstreamLength: 8000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

const scenarios = [
  {
    name: "1) 主模型失败 ⇒ 换兜底模型重跑成功",
    agentConfig: { model: "bad-model", fallbackModels: ["good-model"] },
    check(state) {
      const out = String(state.finalOutput ?? "");
      if (!out.includes("OK model=good-model")) throw new Error(`应换到 good-model，实际输出：${JSON.stringify(out)}`);
    },
  },
  {
    name: "2) 兜底链全失败 ⇒ run 报错，不假装成功",
    agentConfig: { model: "bad-model", fallbackModels: ["bad-model-2"] },
    expectError: /执行失败/,
  },
  {
    name: "3) allowSubagent ⇒ 挂上 subagent 扩展，子代理模型透传给子进程",
    agentConfig: { model: "good-model", allowSubagent: true, subagentModel: "small-model" },
    check(state) {
      const out = String(state.finalOutput ?? "");
      if (!out.includes("subagentExt=yes")) throw new Error(`子进程没加载 subagent 扩展：${JSON.stringify(out)}`);
      if (!out.includes("subagentModel=small-model")) throw new Error(`WORKFLOW_SUBAGENT_MODEL 没传下去：${JSON.stringify(out)}`);
      if (!out.includes("agentCmd=")) throw new Error(`WORKFLOW_AGENT_COMMAND 没传下去：${JSON.stringify(out)}`);
    },
  },
];

let index = -1;
let current = null;

function next() {
  index++;
  current = scenarios[index];
  if (!current) {
    console.log("\n✅ 全部场景通过");
    ws.close();
    process.exit(0);
  }
  const wf = makeWorkflow(current.name, current.agentConfig);
  console.log(`\n▶ ${current.name}`);
  send("workflow:create", wf);
  send("workflow:run", { workflowId: wf.id, input: "开始" });
}

ws.on("open", next);

ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type !== "run:state") return;
  const state = msg.data.state;
  try {
    if (state.status === "done") {
      if (current.expectError) throw new Error("预期报错，但这次跑成功了");
      current.check(state);
      console.log(`  ✓ ${String(state.finalOutput).slice(0, 120)}`);
      next();
    } else if (state.status === "error") {
      if (!current.expectError) throw new Error(state.error);
      if (!current.expectError.test(state.error)) throw new Error(`报错信息不符预期：${state.error}`);
      console.log(`  ✓ 已失败：${state.error.slice(0, 90)}`);
      next();
    }
  } catch (err) {
    console.error(`  ❌ ${err.message}`);
    process.exit(1);
  }
});

setTimeout(() => { console.error("❌ 测试超时"); process.exit(1); }, 120_000);
