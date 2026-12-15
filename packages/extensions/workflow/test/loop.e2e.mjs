/**
 * 回边（agent 之间来回）回归测试。不需要真实 LLM。
 *
 *   node test/loop.e2e.mjs
 *
 * 图：input → agent2 → if(contains DONE)
 *                     ├─ true  → output
 *                     └─ false → agent1 → agent2   ← 回边
 *
 * 覆盖两条路径：
 *   1. agent2 前两轮要「更多信息」，第三轮说 DONE ⇒ 走 true 出环，且 agent2 跑 3 次、agent1 跑 2 次
 *   2. agent2 永远不说 DONE ⇒ globalMaxLoops 把死循环掐掉，run 进 error
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { createRequire } from "node:module";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(TEST_DIR, "..");
const require = createRequire(path.join(PKG_DIR, "package.json"));
const WebSocket = require("ws");

const FAKE_AGENT = path.join(TEST_DIR, "fake-loop-agent.sh");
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

function makeWorkflow(name, globalMaxLoops) {
  return {
    id: crypto.randomUUID(),
    name,
    nodes: [
      { id: "n-in", type: "input", label: "Input", config: {}, position: { x: 0, y: 0 } },
      { id: "n-a2", type: "agent", label: "agent2", config: { tools: ["read"] }, position: { x: 200, y: 0 } },
      {
        id: "n-if", type: "if", label: "done?",
        config: { conditionOperator: "contains", conditionValue: "DONE" },
        position: { x: 400, y: 0 },
      },
      { id: "n-a1", type: "agent", label: "agent1", config: { tools: ["read"] }, position: { x: 200, y: 120 } },
      { id: "n-out", type: "output", label: "Output", config: {}, position: { x: 600, y: 0 } },
    ],
    edges: [
      { id: "e1", source: "n-in", target: "n-a2", sourcePort: "out" },
      { id: "e2", source: "n-a2", target: "n-if", sourcePort: "out" },
      { id: "e3", source: "n-if", target: "n-out", sourcePort: "true" },
      { id: "e4", source: "n-if", target: "n-a1", sourcePort: "false" },
      { id: "e5", source: "n-a1", target: "n-a2", sourcePort: "out" },   // ← 回边
    ],
    globalMaxLoops,
    maxUpstreamLength: 8000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

const scenarios = [
  {
    name: "1) 回边：agent2 → agent1 → agent2，第 3 轮 DONE 出环",
    mode: "normal",
    globalMaxLoops: 10,
    check(state) {
      const a2 = state.results["n-a2"];
      const a1 = state.results["n-a1"];
      if (state.finalOutput !== "DONE") throw new Error(`finalOutput 应为 DONE，实际 ${JSON.stringify(state.finalOutput)}`);
      if (a2?.iterations !== 3) throw new Error(`agent2 应执行 3 次，实际 ${a2?.iterations}`);
      if (a1?.iterations !== 2) throw new Error(`agent1 应执行 2 次，实际 ${a1?.iterations}`);
    },
  },
  {
    name: "2) 死循环：agent2 永不说 DONE ⇒ globalMaxLoops 掐断",
    mode: "never",
    globalMaxLoops: 3,
    expectError: /globalMaxLoops/,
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
  process.env.WF_LOOP_MODE = current.mode;
  const wf = makeWorkflow(current.name, current.globalMaxLoops);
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
      console.log(`  ✓ finalOutput=${JSON.stringify(state.finalOutput)}  agent2=${state.results["n-a2"].iterations} 次  agent1=${state.results["n-a1"].iterations} 次`);
      next();
    } else if (state.status === "error") {
      if (!current.expectError) throw new Error(state.error);
      if (!current.expectError.test(state.error)) {
        throw new Error(`报错信息不符预期：${state.error}`);
      }
      console.log(`  ✓ 已掐断：${state.error.slice(0, 80)}`);
      next();
    }
  } catch (err) {
    console.error(`  ❌ ${err.message}`);
    process.exit(1);
  }
});

setTimeout(() => { console.error("❌ 测试超时"); process.exit(1); }, 120_000);
