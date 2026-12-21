/**
 * 对外事件 schema 单测。
 *
 *   node test/event-schema.test.mjs
 *
 * 这层的价值全在「名字稳定」：`kind` 是对外契约，改它就是破坏兼容。
 * 所以这里把映射表钉死 —— 顺手重命名会被这条测试拦住。
 */

import {
	SESSION_STATUS,
	canonicalKind,
	decorateEvent,
	nextSessionStatus,
	sessionStatusEvent,
} from "../bin/runtime/event-schema.js";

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

const MAP = [
	["text_delta", "agent.message"],
	["thinking_delta", "agent.thinking"],
	["tool_start", "agent.tool_use"],
	["tool_end", "agent.tool_result"],
	["permission_request", "user.tool_confirmation"],
	["permission_result", "user.tool_confirmation_result"],
	["turn_start", "span.start"],
	["turn_done", "span.end"],
	["session_status", "session.status"],
	["stderr", "runtime.log"],
];

check("内部标准事件 → 规范名（钉死映射表）", () => {
	for (const [type, kind] of MAP) {
		const got = canonicalKind({ type });
		if (got !== kind) throw new Error(`${type} 应为 ${kind}，实际 ${got}`);
	}
});

check("不认识的类型落到 runtime.other，不抛错", () => {
	if (canonicalKind({ type: "whatever" }) !== "runtime.other") throw new Error("应该落 runtime.other");
	if (canonicalKind(undefined) !== "runtime.other") throw new Error("undefined 也不能炸");
});

check("decorateEvent 盖上 sessionId / kind / processed_at，且不动原字段", () => {
	const event = decorateEvent({ type: "text_delta", text: "hi" }, "s-1");
	if (event.sessionId !== "s-1") throw new Error("缺 sessionId");
	if (event.kind !== "agent.message") throw new Error(`kind 不对：${event.kind}`);
	if (Number.isNaN(Date.parse(event.processed_at))) throw new Error(`processed_at 不是时间：${event.processed_at}`);
	if (event.type !== "text_delta" || event.text !== "hi") throw new Error("原字段被改了 —— 老消费者会坏");
});

check("状态机：idle → running → idle 是正常来回", () => {
	let status = SESSION_STATUS.IDLE;
	status = nextSessionStatus(status, SESSION_STATUS.RUNNING);
	if (status !== "running") throw new Error(`应 running，实际 ${status}`);
	status = nextSessionStatus(status, SESSION_STATUS.IDLE);
	if (status !== "idle") throw new Error(`应回 idle，实际 ${status}`);
});

check("状态机：completed 是终态，乱跳不生效（但不抛错）", () => {
	const after = nextSessionStatus(SESSION_STATUS.COMPLETED, SESSION_STATUS.RUNNING);
	if (after !== "completed") throw new Error(`completed 不该被改掉，实际 ${after}`);
	// 事件顺序颠倒时也不能炸
	const weird = nextSessionStatus("bogus", SESSION_STATUS.RUNNING);
	if (weird !== "running") throw new Error(`未知当前状态应退回 idle 再转移，实际 ${weird}`);
});

check("状态机：failed 还能再跑一轮（不是终态）", () => {
	const after = nextSessionStatus(SESSION_STATUS.FAILED, SESSION_STATUS.RUNNING);
	if (after !== "running") throw new Error(`failed → running 应允许，实际 ${after}`);
});

check("sessionStatusEvent：把 stop_reason / reason / error 摊平放在顶层", () => {
	const done = sessionStatusEvent("idle", { stopReason: "end_turn" });
	if (done.type !== "session_status") throw new Error("type 应为 session_status");
	if (done.status !== "idle") throw new Error("status 丢了");
	if (done.stop_reason !== "end_turn") throw new Error(`stop_reason 应为 end_turn，实际 ${done.stop_reason}`);
	const created = sessionStatusEvent("idle", { reason: "created" });
	if (created.reason !== "created") throw new Error("reason 丢了");
	if ("stop_reason" in created) throw new Error("没 stopReason 时不该有 stop_reason 字段");
});

if (failed > 0) {
	console.error(`\n${failed} 项失败`);
	process.exit(1);
}
console.log("\n✅ event-schema 全部通过");
