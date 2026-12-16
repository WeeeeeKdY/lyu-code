/**
 * ACP over HTTP / WebSocket（`lyu serve` 的 /acp 端点）的 e2e。
 *
 *   node test/acp-serve.e2e.mjs
 *
 * 验的是：不用起 `lyu acp` 子进程，连到常驻的 `lyu serve` 也能走完整套 ACP
 * （initialize → session/new → session/prompt → session/update）。
 */

import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";

const here = path.dirname(fileURLToPath(import.meta.url));
const serveBin = path.join(here, "..", "bin", "lyu-serve.js");
const fakeEngine = path.join(here, "fake-rpc-engine.mjs");

let failed = 0;
function check(name, fn) {
	try {
		fn();
		console.log(`  ✓ ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`  ✗ ${name}\n      ${error.message}`);
	}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const port = 19000 + (process.pid % 2000);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	// 临时 agent 目录：别把 serve.json 写进真实的 ~/.lyu/agent
	env: {
		...process.env,
		LYU_SERVE_ENGINE: fakeEngine,
		LYU_CODING_AGENT_DIR: mkdtempSync(path.join(tmpdir(), "lyu-acp-serve-")),
	},
	stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (chunk) => process.stdout.write(chunk));
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

async function waitForHealth() {
	for (let i = 0; i < 100; i += 1) {
		try {
			if ((await fetch(`${base}/health`)).ok) return;
		} catch {
			/* 还没起来 */
		}
		await sleep(50);
	}
	throw new Error("lyu-serve 没起来");
}

/** 拿一条 ACP 连接，走 initialize → session/new → session/prompt。 */
async function runAcp(stream, label) {
	const app = client({ name: `acp-serve-e2e-${label}` });
	const updates = [];
	app.onNotification(methods.client.session.update, ({ params }) => updates.push(params.update));
	let init;
	let sessionId;
	let stopReason;
	await app.connectWith(stream, async (ctx) => {
		init = await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
		const session = await ctx.request(methods.agent.session.new, { cwd: here, mcpServers: [] });
		sessionId = session.sessionId;
		const result = await ctx.request(methods.agent.session.prompt, {
			sessionId,
			prompt: [{ type: "text", text: "hi" }],
		});
		stopReason = result.stopReason;
	});
	return { init, sessionId, stopReason, updates };
}

try {
	await waitForHealth();

	// ── ACP over WebSocket ────────────────────────────────────────
	console.log("ACP over WebSocket（ws://…/acp）");
	{
		const stream = createWebSocketStream(`ws://127.0.0.1:${port}/acp`, { WebSocket });
		const r = await runAcp(stream, "ws");
		check("initialize 拿到了协议版本与能力", () => {
			if (r.init?.protocolVersion !== PROTOCOL_VERSION) throw new Error(`protocolVersion=${r.init?.protocolVersion}`);
			if (r.init?.agentCapabilities?.loadSession !== true) throw new Error("缺 loadSession");
		});
		check("session/new + session/prompt 跑完（stopReason=end_turn）", () => {
			if (!r.sessionId) throw new Error("没拿到 sessionId");
			if (r.stopReason !== "end_turn") throw new Error(`stopReason=${r.stopReason}`);
		});
		check("session/update 推到了（文本 + 工具）", () => {
			const text = r.updates
				.filter((u) => u.sessionUpdate === "agent_message_chunk")
				.map((u) => u.content?.text ?? "")
				.join("");
			if (text !== "Hello world") throw new Error(`文本=${JSON.stringify(text)}`);
			if (!r.updates.some((u) => u.sessionUpdate === "tool_call")) throw new Error("没收到 tool_call");
		});
	}

	// ── ACP over Streamable HTTP ──────────────────────────────────
	console.log("\nACP over Streamable HTTP（/acp）");
	{
		const stream = createHttpStream(`${base}/acp`);
		const r = await runAcp(stream, "http");
		check("initialize + session/new + prompt 都通了", () => {
			if (r.init?.protocolVersion !== PROTOCOL_VERSION) throw new Error("initialize 没回");
			if (!r.sessionId) throw new Error("没拿到 sessionId");
			if (r.stopReason !== "end_turn") throw new Error(`stopReason=${r.stopReason}`);
		});
		check("session/update 推到了", () => {
			const text = r.updates
				.filter((u) => u.sessionUpdate === "agent_message_chunk")
				.map((u) => u.content?.text ?? "")
				.join("");
			if (text !== "Hello world") throw new Error(`文本=${JSON.stringify(text)}`);
		});
	}

	// ── 别的 upgrade 路径要被掐掉 ─────────────────────────────────
	console.log("\n非 /acp 的 WebSocket 升级");
	{
		const rejected = await new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}/not-acp`);
			ws.on("open", () => resolve(false));
			ws.on("error", () => resolve(true));
			setTimeout(() => resolve(true), 2000);
		});
		check("ws://…/not-acp 被拒绝（只接 /acp）", () => {
			if (!rejected) throw new Error("居然连上了");
		});
	}
} catch (error) {
	failed += 1;
	console.error(`\n❌ ${error?.message ?? error}`);
} finally {
	child.kill();
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ ACP over HTTP/WS 全部通过");
