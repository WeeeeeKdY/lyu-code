/**
 * `lyu-acp` 的 e2e：用官方 ACP 客户端 SDK 走真协议，引擎换成假引擎（不调 LLM）。
 *
 *   node test/acp.e2e.mjs
 *
 * 验的是传输层的翻译：
 *   initialize → session/new → session/prompt → 收到 session/update 事件流 → stopReason
 */

import path from "node:path";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Readable, Writable } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const acpBin = path.join(here, "..", "bin", "lyu-acp.js");
const fakeEngine = path.join(here, "fake-rpc-engine.mjs");
const logFile = path.join(tmpdir(), `lyu-acp-e2e-${process.pid}.log`);
rmSync(logFile, { force: true });

const child = spawn(process.execPath, [acpBin], {
	env: { ...process.env, LYU_ACP_ENGINE: fakeEngine, FAKE_RPC_LOG: logFile },
	stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
const app = client({ name: "lyu-acp-e2e" });

/** @type {any[]} */
const updates = [];
app.onNotification(methods.client.session.update, ({ params }) => updates.push(params.update));

function check(name, fn) {
	try {
		fn();
		console.log(`  ✓ ${name}`);
	} catch (error) {
		console.error(`  ✗ ${name}\n    ${error.message}`);
		child.kill();
		process.exit(1);
	}
}

try {
	await app.connectWith(stream, async (ctx) => {
		const init = await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
		check("initialize 返回协议版本与能力", () => {
			if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error(`protocolVersion=${init.protocolVersion}`);
			if (!init.agentCapabilities) throw new Error("缺 agentCapabilities");
		});

		const session = await ctx.request(methods.agent.session.new, { cwd: here, mcpServers: [] });
		check("session/new 返回 sessionId", () => {
			if (!session.sessionId) throw new Error("没有 sessionId");
		});

		const result = await ctx.request(methods.agent.session.prompt, {
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "hi" }],
		});

		check("session/prompt 结束时回了 stopReason", () => {
			if (result.stopReason !== "end_turn") throw new Error(`stopReason=${result.stopReason}`);
		});

		check("文本流：两条 agent_message_chunk 拼成 Hello world", () => {
			const text = updates
				.filter((u) => u.sessionUpdate === "agent_message_chunk")
				.map((u) => u.content?.text ?? "")
				.join("");
			if (text !== "Hello world") throw new Error(`拼出来是 ${JSON.stringify(text)}`);
		});

		check("工具调用：tool_call + tool_call_update 带状态", () => {
			const start = updates.find((u) => u.sessionUpdate === "tool_call");
			const end = updates.find((u) => u.sessionUpdate === "tool_call_update");
			if (!start) throw new Error("没收到 tool_call");
			if (!end) throw new Error("没收到 tool_call_update");
			if (start.toolCallId !== "call_1") throw new Error(`toolCallId=${start.toolCallId}`);
			if (end.status !== "completed") throw new Error(`status=${end.status}`);
			if (start.kind !== "execute") throw new Error(`bash 的 kind 应为 execute，实际 ${start.kind}`);
		});

		check("prompt 文本原样传到引擎（RPC prompt.message）", () => {
			const lines = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const prompt = lines.find((l) => l.type === "prompt");
			if (!prompt) throw new Error("引擎没收到 prompt 命令");
			if (prompt.message !== "hi") throw new Error(`message=${JSON.stringify(prompt.message)}`);
		});
	});
	console.log("\n✅ lyu-acp 全部通过");
} catch (error) {
	console.error(`\n❌ ${error?.message ?? error}`);
	child.kill();
	process.exit(1);
} finally {
	child.kill();
	rmSync(logFile, { force: true });
}
