/**
 * `lyu-serve` 的 e2e：HTTP + SSE，引擎换成假引擎（不调 LLM）。
 *
 *   node test/serve.e2e.mjs
 */

import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serveBin = path.join(here, "..", "bin", "lyu-serve.js");
const fakeEngine = path.join(here, "fake-rpc-engine.mjs");

const port = 18000 + (process.pid % 2000);
const base = `http://127.0.0.1:${port}`;

const child = spawn(process.execPath, [serveBin, "--port", String(port)], {
	env: { ...process.env, LYU_SERVE_ENGINE: fakeEngine },
	stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (chunk) => process.stdout.write(chunk));
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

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

async function waitForHealth() {
	for (let i = 0; i < 100; i += 1) {
		try {
			const res = await fetch(`${base}/health`);
			if (res.ok) return;
		} catch {
			/* 还没起来 */
		}
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error("lyu-serve 没起来");
}

try {
	await waitForHealth();
	const health = await (await fetch(`${base}/health`)).json();
	check("/health", () => {
		if (health.ok !== true) throw new Error(JSON.stringify(health));
	});

	const created = await (
		await fetch(`${base}/sessions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd: here }),
		})
	).json();
	check("POST /sessions 返回 sessionId", () => {
		if (!created.sessionId) throw new Error(JSON.stringify(created));
	});

	// 开 SSE，收事件
	const sseRes = await fetch(`${base}/sessions/${created.sessionId}/events`);
	check("SSE 响应头是 text/event-stream", () => {
		if (!String(sseRes.headers.get("content-type") ?? "").includes("text/event-stream")) {
			throw new Error(`content-type=${sseRes.headers.get("content-type")}`);
		}
	});

	const reader = sseRes.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const events = [];
	const pump = (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let index;
			while ((index = buffer.indexOf("\n\n")) >= 0) {
				const block = buffer.slice(0, index);
				buffer = buffer.slice(index + 2);
				const data = block
					.split("\n")
					.filter((line) => line.startsWith("data: "))
					.map((line) => line.slice(6))
					.join("");
				if (data) events.push(JSON.parse(data));
			}
		}
	})();

	const promptRes = await fetch(`${base}/sessions/${created.sessionId}/prompt`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: "hi" }),
	});
	check("POST /prompt 返回 202 accepted", () => {
		if (promptRes.status !== 202) throw new Error(`status=${promptRes.status}`);
	});

	// 等 turn_done
	for (let i = 0; i < 200 && !events.some((e) => e.type === "turn_done"); i += 1) {
		await new Promise((r) => setTimeout(r, 25));
	}

	check("SSE 收到 text_delta 两条", () => {
		const text = events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
		if (text !== "Hello world") throw new Error(`拼出来是 ${JSON.stringify(text)}`);
	});

	check("SSE 收到 tool_start / tool_end / turn_done", () => {
		for (const type of ["tool_start", "tool_end", "turn_done"]) {
			if (!events.some((e) => e.type === type)) throw new Error(`没收到 ${type}`);
		}
		const end = events.find((e) => e.type === "tool_end");
		if (end.name !== "bash" || end.isError !== false) throw new Error(JSON.stringify(end));
	});

	// ?wait=1：等这个 turn 结束再回
	const waited = await fetch(`${base}/sessions/${created.sessionId}/prompt?wait=1`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: "again" }),
	});
	const waitedBody = await waited.json();
	check("POST /prompt?wait=1 等 turn 结束并回 stopReason", () => {
		if (waitedBody.stopReason !== "end_turn") throw new Error(JSON.stringify(waitedBody));
	});

	let del = await fetch(`${base}/sessions/${created.sessionId}`, { method: "DELETE" });
	check("DELETE /sessions/:id", () => {
		if (del.status !== 200) throw new Error(`status=${del.status}`);
	});

	await reader.cancel().catch(() => {});
	await pump.catch(() => {});
	console.log("\n✅ lyu-serve 全部通过");
	child.kill();
	process.exit(0);
} catch (error) {
	console.error(`\n❌ ${error?.message ?? error}`);
	child.kill();
	process.exit(1);
}
