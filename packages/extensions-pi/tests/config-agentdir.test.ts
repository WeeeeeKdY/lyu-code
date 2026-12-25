/**
 * codegraph / plannotator 的配置目录必须跟着共享解析器走。
 *
 *   bun tests/config-agentdir.test.ts
 *
 * src/config.ts 以前自带一个 agentDir()：只认 `PI_AGENT_DIR`、默认 `~/.pi/agent`。
 * 其它扩展用的是 src/agent-dir.ts（`LYU_CODING_AGENT_DIR` → `PI_CODING_AGENT_DIR`
 * → `PI_AGENT_DIR` → `~/.lyu/agent` → `~/.pi/agent`）。于是在 lyu 里
 * `codegraph.json` / `plannotator.json` 读的是 `~/.pi/agent` 那个目录，用户改了
 * `~/.lyu/agent/codegraph.json` 等于没改。
 *
 * 这里钉住：`LYU_CODING_AGENT_DIR` 指到哪，loadConfig 就读哪。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "config-agentdir-test-"));
const agentDirPath = join(root, "agent");
const project = join(root, "project");
mkdirSync(agentDirPath, { recursive: true });
mkdirSync(project, { recursive: true });

// 必须在第一次调用 agentDir() 之前设（agent-dir.ts 会缓存解析结果）
process.env.LYU_CODING_AGENT_DIR = agentDirPath;
// 配置写一份能一眼认出来的：默认 gate 是 "off"，这里写 "high"
writeFileSync(join(agentDirPath, "codegraph.json"), JSON.stringify({ gate: "high" }));
writeFileSync(join(agentDirPath, "plannotator.json"), JSON.stringify({ enabled: false }));

const { loadConfig, loadPlannotatorConfig } = await import("../src/config.ts");
const { agentDir } = await import("../src/agent-dir.ts");

let checks = 0;
const ok = (label: string, condition: boolean) => {
	assert.ok(condition, label);
	checks += 1;
	console.log(`  ✓ ${label}`);
};

ok("agentDir() 解析到 LYU_CODING_AGENT_DIR", agentDir() === agentDirPath);
ok("loadConfig 从 <agentDir>/codegraph.json 读（老代码读的是 ~/.pi/agent）", loadConfig(project).gate === "high");
ok("loadPlannotatorConfig 也走同一个目录", loadPlannotatorConfig(project).enabled === false);

console.log(`\n✅ config 配置目录：${checks} 条断言通过`);
