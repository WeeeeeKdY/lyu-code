#!/usr/bin/env node
/**
 * 假引擎：只说 RPC 协议（--mode rpc），不调 LLM。
 * 给 `lyu-acp` / `lyu-serve` 的 e2e 用，验证的是传输层翻译，不是模型。
 *
 *   prompt → 回 response，然后流式吐 text_delta ×2 + 一次 tool 调用 + agent_settled
 *   abort  → 回 response，然后 agent_settled{aborted:true}
 */

import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const logFile = process.env.FAKE_RPC_LOG;
function log(entry) {
	if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

function reply(id, command, data) {
	if (id === undefined) return;
	process.stdout.write(
		`${JSON.stringify({ id, type: "response", command, success: true, data: data ?? {} })}\n`,
	);
}

function emit(record) {
	process.stdout.write(`${JSON.stringify(record)}\n`);
}

function streamTurn() {
	// 真引擎在 response 之后才发事件流；这里也放到下一个 tick
	setTimeout(() => {
		emit({ type: "agent_start" });
		emit({ type: "turn_start" });
		emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello " } });
		emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "world" } });
		emit({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "echo hi" } });
		emit({
			type: "tool_execution_end",
			toolCallId: "call_1",
			toolName: "bash",
			result: { content: [{ type: "text", text: "hi" }] },
			isError: false,
			durationMs: 3,
		});
		emit({ type: "turn_end" });
		emit({ type: "agent_settled", aborted: false });
	}, 10);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
	if (!line.trim()) return;
	let record;
	try {
		record = JSON.parse(line);
	} catch {
		return;
	}
	log(record);
	if (record.type === "prompt") {
		reply(record.id, "prompt", { disposition: "started" });
		streamTurn();
		return;
	}
	if (record.type === "abort") {
		reply(record.id, "abort", {});
		setTimeout(() => emit({ type: "agent_settled", aborted: true }), 5);
		return;
	}
	reply(record.id, record.type, {});
});
