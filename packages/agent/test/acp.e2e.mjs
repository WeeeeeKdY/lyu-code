/**
 * `lyu-acp` 的 e2e：用官方 ACP 客户端 SDK 走真协议，引擎换成假引擎（不调 LLM）。
 *
 *   node test/acp.e2e.mjs
 *
 * 验的是传输层的翻译：
 *   initialize → session/new → session/prompt → session/update 事件流 → stopReason
 *   审批：引擎发 extension_ui_request(confirm) → ACP session/request_permission → 回话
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

/**
 * 起一个 lyu-acp 子进程，走完 initialize → session/new → session/prompt。
 * @param {object} options
 * @param {Record<string,string>} [options.env] 额外环境变量（FAKE_RPC_CONFIRM 等）
 * @param {(params: any) => any} [options.permission] 收到 session/request_permission 时怎么回
 */
async function runSession({ env = {}, permission, afterNew } = {}) {
	const logFile = path.join(tmpdir(), `lyu-acp-e2e-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
	const child = spawn(process.execPath, [acpBin], {
		env: { ...process.env, LYU_ACP_ENGINE: fakeEngine, FAKE_RPC_LOG: logFile, ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	child.stderr.on("data", (chunk) => process.stderr.write(chunk));

	const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
	const app = client({ name: "lyu-acp-e2e" });
	const updates = [];
	const permissionRequests = [];
	app.onNotification(methods.client.session.update, ({ params }) => updates.push(params.update));
	if (permission) {
		app.onRequest(methods.client.session.requestPermission, ({ params }) => {
			permissionRequests.push(params);
			return permission(params);
		});
	}

	let init;
	let sessionId;
	let stopReason;
	let session;
	let setModelResult;
	try {
		await app.connectWith(stream, async (ctx) => {
			init = await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
			session = await ctx.request(methods.agent.session.new, { cwd: here, mcpServers: [] });
			sessionId = session.sessionId;
			if (afterNew) {
				setModelResult = await afterNew(ctx, sessionId, session);
			}
			const result = await ctx.request(methods.agent.session.prompt, {
				sessionId,
				prompt: [{ type: "text", text: "hi" }],
			});
			stopReason = result.stopReason;
		});
	} finally {
		child.kill();
	}

	let engineLog = "";
	try {
		engineLog = readFileSync(logFile, "utf8");
	} catch {
		/* 没写日志也不该炸 */
	}
	rmSync(logFile, { force: true });

	return { init, sessionId, session, setModelResult, stopReason, updates, permissionRequests, engineLog };
}

// ── 1. 普通一个 turn ─────────────────────────────────────────────
console.log("场景 1：普通 turn");
{
	const r = await runSession();
	check("initialize 返回协议版本与能力", () => {
		if (r.init?.protocolVersion !== PROTOCOL_VERSION) throw new Error(`protocolVersion=${r.init?.protocolVersion}`);
		if (!r.init?.agentCapabilities) throw new Error("缺 agentCapabilities");
	});
	check("session/new 返回 sessionId", () => {
		if (!r.sessionId) throw new Error("没有 sessionId");
	});
	check("session/prompt 结束时回了 stopReason", () => {
		if (r.stopReason !== "end_turn") throw new Error(`stopReason=${r.stopReason}`);
	});
	check("文本流：两条 agent_message_chunk 拼成 Hello world", () => {
		const text = r.updates
			.filter((u) => u.sessionUpdate === "agent_message_chunk")
			.map((u) => u.content?.text ?? "")
			.join("");
		if (text !== "Hello world") throw new Error(`拼出来是 ${JSON.stringify(text)}`);
	});
	check("工具调用：tool_call + tool_call_update 带状态", () => {
		const start = r.updates.find((u) => u.sessionUpdate === "tool_call");
		const end = r.updates.find((u) => u.sessionUpdate === "tool_call_update");
		if (!start) throw new Error("没收到 tool_call");
		if (!end) throw new Error("没收到 tool_call_update");
		if (start.toolCallId !== "call_1") throw new Error(`toolCallId=${start.toolCallId}`);
		if (end.status !== "completed") throw new Error(`status=${end.status}`);
		if (start.kind !== "execute") throw new Error(`bash 的 kind 应为 execute，实际 ${start.kind}`);
	});
	check("prompt 文本原样传到引擎（RPC prompt.message）", () => {
		const lines = r.engineLog.trim().split("\n").map((l) => JSON.parse(l));
		const prompt = lines.find((l) => l.type === "prompt");
		if (!prompt) throw new Error("引擎没收到 prompt 命令");
		if (prompt.message !== "hi") throw new Error(`message=${JSON.stringify(prompt.message)}`);
	});
}

// ── 2. 审批：客户端允许 ──────────────────────────────────────────
console.log("\n场景 2：引擎要审批，客户端回「允许」");
{
	const r = await runSession({
		env: { FAKE_RPC_CONFIRM: "1" },
		permission: () => ({ outcome: { outcome: "selected", optionId: "allow" } }),
	});
	check("收到了 session/request_permission（带标题与两个选项）", () => {
		if (r.permissionRequests.length !== 1) throw new Error(`收到 ${r.permissionRequests.length} 条`);
		const params = r.permissionRequests[0];
		if (params.toolCall?.title !== "需要确认") throw new Error(`title=${params.toolCall?.title}`);
		const kinds = params.options.map((o) => o.kind).join(",");
		if (kinds !== "allow_once,allow_always,reject_once") throw new Error(`options=${kinds}`);
	});
	check("允许后 turn 继续跑完：有文本、有工具、stopReason 正常", () => {
		if (r.stopReason !== "end_turn") throw new Error(`stopReason=${r.stopReason}`);
		const text = r.updates
			.filter((u) => u.sessionUpdate === "agent_message_chunk")
			.map((u) => u.content?.text ?? "")
			.join("");
		if (text !== "Hello world") throw new Error(`文本是 ${JSON.stringify(text)}`);
		if (!r.updates.some((u) => u.sessionUpdate === "tool_call")) throw new Error("工具没跑");
	});
	check("回给引擎的是 confirmed=true", () => {
		const lines = r.engineLog.trim().split("\n").map((l) => JSON.parse(l));
		const answer = lines.find((l) => l.type === "extension_ui_response");
		if (!answer) throw new Error("引擎没收到 extension_ui_response");
		if (answer.confirmed !== true) throw new Error(`confirmed=${answer.confirmed}`);
		const seen = lines.find((l) => l.type === "__fake_confirm");
		if (seen?.confirmed !== true) throw new Error(`假引擎看到 confirmed=${seen?.confirmed}`);
	});
}

// ── 3. 审批：客户端拒绝 ──────────────────────────────────────────
console.log("\n场景 3：引擎要审批，客户端回「拒绝」");
{
	const r = await runSession({
		env: { FAKE_RPC_CONFIRM: "1" },
		permission: () => ({ outcome: { outcome: "selected", optionId: "deny" } }),
	});
	check("拒绝后没跑工具，turn 正常结束（不是挂住）", () => {
		if (r.stopReason !== "end_turn") throw new Error(`stopReason=${r.stopReason}`);
		if (r.updates.some((u) => u.sessionUpdate === "tool_call")) throw new Error("被拒了还跑工具");
	});
	check("回给引擎的是 confirmed=false", () => {
		const lines = r.engineLog.trim().split("\n").map((l) => JSON.parse(l));
		const seen = lines.find((l) => l.type === "__fake_confirm");
		if (seen?.confirmed !== false) throw new Error(`假引擎看到 confirmed=${seen?.confirmed}`);
	});
}

// ── 4. 客户端不接审批（方法不支持）──────────────────────────────
console.log("\n场景 4：客户端不实现 session/request_permission");
{
	const r = await runSession({ env: { FAKE_RPC_CONFIRM: "1" } });
	check("没人接的时候按拒绝回，不让引擎挂着", () => {
		const lines = r.engineLog.trim().split("\n").map((l) => JSON.parse(l));
		const seen = lines.find((l) => l.type === "__fake_confirm");
		if (seen?.confirmed !== false) throw new Error(`假引擎看到 confirmed=${seen?.confirmed}`);
		if (r.stopReason !== "end_turn") throw new Error(`stopReason=${r.stopReason}`);
	});
}

// ── 5. 会话级授权：同一条规则连着要两次，第一次就「本次会话都允许」──
console.log("\n场景 5：同一条规则连着问两次，第一次就选「本次会话都允许」");
{
	const r = await runSession({
		env: { FAKE_RPC_CONFIRM: "2" },
		permission: () => ({ outcome: { outcome: "selected", optionId: "allow_always" } }),
	});
	check("只问了客户端一次（第二条自动放行）", () => {
		if (r.permissionRequests.length !== 1) throw new Error(`问了 ${r.permissionRequests.length} 次`);
	});
	check("标题里的规则 id 带过去了", () => {
		const title = r.permissionRequests[0]?.toolCall?.title;
		if (title !== "需要确认（write-outside）") throw new Error(`title=${title}`);
	});
	check("两次都拿到了 confirmed=true", () => {
		const lines = r.engineLog.trim().split("\n").map((l) => JSON.parse(l));
		const answers = lines.filter((l) => l.type === "__fake_confirm");
		if (answers.length !== 2) throw new Error(`假引擎只看到 ${answers.length} 次`);
		if (answers.some((a) => a.confirmed !== true)) throw new Error(JSON.stringify(answers));
	});
}

// ── 6. 模型：session/new 带清单，session/set_model 能切 ──────────
console.log("\n场景 6：模型清单 + 切换");
{
	const r = await runSession({
		afterNew: async (ctx, sessionId) =>
			ctx.request("session/set_model", { sessionId, modelId: "other/beta-2" }),
	});

	check("session/new 返回了 models", () => {
		if (!r.session?.models) throw new Error(`session=${JSON.stringify(r.session)}`);
	});
	check("availableModels 两条，modelId 是 provider/id 编码", () => {
		const ids = (r.session.models.availableModels ?? []).map((m) => m.modelId);
		if (ids.join(",") !== "fake/alpha-1,other/beta-2") throw new Error(ids.join(","));
	});
	check("currentModelId 是引擎 get_state 里那个", () => {
		if (r.session.models.currentModelId !== "fake/alpha-1") {
			throw new Error(String(r.session.models.currentModelId));
		}
	});
	check("availableModels 带得可读名字", () => {
		const first = r.session.models.availableModels[0];
		if (first.name !== "Fake Alpha 1") throw new Error(String(first.name));
	});
	check("session/set_model 成功了（没抛）", () => {
		if (r.setModelResult === undefined) throw new Error("没有返回");
	});
	check("引擎收到的 set_model 带 provider + modelId 两个字段", () => {
		const lines = r.engineLog.trim().split("\n").map((l) => JSON.parse(l));
		const call = lines.find((l) => l.type === "set_model");
		if (!call) throw new Error("假引擎没收到 set_model");
		if (call.provider !== "other" || call.modelId !== "beta-2") throw new Error(JSON.stringify(call));
	});
	check("切完模型 turn 照旧跑完", () => {
		if (r.stopReason !== "end_turn") throw new Error(String(r.stopReason));
	});
	check("configOptions 里有一个 category=model 的 select", () => {
		const options = r.session?.configOptions ?? [];
		const model = options.find((option) => option.category === "model");
		if (!model) throw new Error(JSON.stringify(options).slice(0, 200));
		if (model.type !== "select") throw new Error("type=" + model.type);
		const values = (model.options ?? []).map((option) => option.value);
		if (values.join(",") !== "fake/alpha-1,other/beta-2") throw new Error(values.join(","));
		if (model.currentValue !== "fake/alpha-1") throw new Error(String(model.currentValue));
	});
}

// ── 7. session/set_config_option：插件的 ACP provider 走的是这条 ───
console.log("\n场景 7：session/set_config_option 切模型");
{
	const r = await runSession({
		afterNew: async (ctx, sessionId) =>
			ctx.request(methods.agent.session.setConfigOption, {
				sessionId,
				configId: "model",
				value: "other/beta-2",
			}),
	});

	check("响应里回了 configOptions", () => {
		const options = r.setModelResult?.configOptions ?? [];
		if (!Array.isArray(options) || options.length === 0) {
			throw new Error(JSON.stringify(r.setModelResult).slice(0, 200));
		}
	});
	check("currentValue 已经变成切的那个", () => {
		const model = (r.setModelResult.configOptions ?? []).find((option) => option.category === "model");
		if (model?.currentValue !== "other/beta-2") throw new Error(String(model?.currentValue));
	});
	check("引擎真收到了 set_model（provider=other, modelId=beta-2）", () => {
		const lines = r.engineLog.trim().split("\n").map((l) => JSON.parse(l));
		const call = lines.find((l) => l.type === "set_model");
		if (!call || call.provider !== "other" || call.modelId !== "beta-2") {
			throw new Error(JSON.stringify(call));
		}
	});
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ lyu-acp 全部通过");
