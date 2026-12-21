/**
 * 子代理启动参数单测。
 *
 * 重点盯 `piBinary()`：它以前就是 `PI_SUBAGENT_BIN ?? "pi"` —— 在 lyu / lyu 会话里
 * 这会去启动**上游 pi**（另一个引擎、另一份 agent dir，甚至可能没装）。
 *
 *   bun tests/subagent.test.ts
 */

import assert from "node:assert/strict";
import { buildArgs, brandFromRuntime, envDefaultModel, piBinary } from "../src/subagent/run.ts";

let failures = 0;
function check(name: string, fn: () => void): void {
	try {
		fn();
	} catch (err) {
		failures++;
		console.error(`✗ ${name}`);
		console.error(`  ${err instanceof Error ? err.message : String(err)}`);
	}
}

check("品牌推断：lyu 的入口脚本 / agent dir → lyu", () => {
	assert.equal(brandFromRuntime({}, "/Users/x/Lyu-code/packages/agent/bin/lyu.js"), "lyu");
	assert.equal(brandFromRuntime({ PI_CODING_AGENT_DIR: "/Users/x/.lyu/agent" }, ""), "lyu");
});

check("品牌推断：lyu → lyu（别被 lyu 抢了）", () => {
	assert.equal(brandFromRuntime({}, "/Users/x/Lyu-code/packages/agent/bin/lyu.js"), "lyu");
	assert.equal(brandFromRuntime({ PI_CODING_AGENT_DIR: "/Users/x/.lyu/agent" }, ""), "lyu");
});

check("品牌推断：上游 pi 认不出来 → pi", () => {
	assert.equal(brandFromRuntime({}, "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"), "pi");
	assert.equal(brandFromRuntime({}, ""), "pi");
	// 用户名里带 liuyuan 不该被当成 lyu
	assert.equal(brandFromRuntime({ PI_CODING_AGENT_DIR: "/Users/liuyuan/.pi/agent" }, ""), "pi");
});

check("piBinary：显式覆盖 > workflow 透传 > 品牌推断", () => {
	assert.equal(piBinary({ PI_SUBAGENT_BIN: "/opt/my-pi", WORKFLOW_AGENT_COMMAND: "lyu" }), "/opt/my-pi");
	assert.equal(piBinary({ WORKFLOW_AGENT_COMMAND: "lyu" }), "lyu");
	assert.equal(piBinary({}), brandFromRuntime({}, process.argv[1] ?? ""));
});

check("子代理默认模型：WORKFLOW_SUBAGENT_MODEL 生效，工具调用里传的 model 优先", () => {
	assert.equal(envDefaultModel({ WORKFLOW_SUBAGENT_MODEL: "  deepseek-v3  " }), "deepseek-v3");
	assert.equal(envDefaultModel({}), undefined);

	const fromEnv = (() => {
		process.env.WORKFLOW_SUBAGENT_MODEL = "deepseek-v3";
		try {
			return buildArgs({ prompt: "hi" });
		} finally {
			delete process.env.WORKFLOW_SUBAGENT_MODEL;
		}
	})();
	assert.ok(fromEnv.includes("--model"), "env 里有默认模型时要带上 --model");
	assert.equal(fromEnv[fromEnv.indexOf("--model") + 1], "deepseek-v3");

	const explicit = buildArgs({ prompt: "hi", model: "claude-sonnet-4-5" });
	assert.equal(explicit[explicit.indexOf("--model") + 1], "claude-sonnet-4-5");
	assert.equal(explicit[explicit.length - 1], "hi", "prompt 永远在最后");
});

if (failures > 0) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("subagent: 5 组断言通过");
