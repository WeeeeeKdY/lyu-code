/**
 * sessions 扩展本体测试（假 pi 注册，不启引擎）。
 *
 * 这一份只在装了 typebox 的地方跑（engine host 提供 typebox，
 * extensions-pi 的 node_modules 里有）—— 所以不放进 tests/sessions.test.ts。
 *
 *   bun tests/sessions-extension.test.ts
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAgentDirCache } from "../src/agent-dir.ts";
import sessionsExtension from "../extensions/sessions.ts";

let failed = 0;
function check(name: string, fn: () => void): void {
	try {
		fn();
		console.log(`  ✓ ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
	}
}

const ENV_KEY = "LYU_CODING_AGENT_DIR";
const agentRoot = mkdtempSync(join(tmpdir(), "lyu-sessions-ext-"));
const projA = "/tmp/proj-a";
const projB = "/tmp/proj-b";
const sidA = "01a27aaa-1111-2222-3333-444455556666";
const sidB = "01a27bbb-1111-2222-3333-444455556667";
const sidC = "01a27ccc-1111-2222-3333-444455556668";

function writeSession(cwd: string, id: string, text: string): string {
	const dir = join(agentRoot, "sessions", `--${cwd.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `2026-12-17T01-02-03-000Z_${id}.jsonl`);
	writeFileSync(
		path,
		[
			JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-17T01:02:03.000Z", cwd }),
			JSON.stringify({ type: "message", id: "m0", parentId: null, message: { role: "user", content: [{ type: "text", text }] } }),
		].join("\n") + "\n",
	);
	return path;
}

const originalEnv = process.env[ENV_KEY];
process.env[ENV_KEY] = agentRoot;
resetAgentDirCache();
const fileA = writeSession(projA, sidA, "A 的第一句");
writeSession(projB, sidB, "B 的第一句");
writeSession(projA, sidC, "C 的第一句");

const tools = new Map<string, any>();
const commands = new Map<string, any>();
const hooks = new Map<string, any>();
sessionsExtension({
	// 引擎调用扩展工具的真实签名是 (toolCallId, params, signal, onUpdate, ctx) ——
	// 测试里沿用 (id, params, ctx) 的简写，这里转换一次，顺带钉住参数顺序。
	registerTool: (def: any) =>
		tools.set(def.name, {
			...def,
			execute: (id: string, params: any, c: any) => def.execute(id, params, undefined, undefined, c),
		}),
	registerCommand: (name: string, def: any) => commands.set(name, def),
	on: (event: string, handler: any) => hooks.set(event, handler),
});

try {
	check("注册了四个工具 + /sessions 命令", () => {
		assert.deepEqual([...tools.keys()].sort(), [
			"ask_session",
			"list_sessions",
			"read_session",
			"send_session_message",
		]);
		assert.equal(commands.has("sessions"), true);
	});

	check("挂了 session_start / before_agent_start 两个 hook", () => {
		assert.equal(typeof hooks.get("session_start"), "function");
		assert.equal(typeof hooks.get("before_agent_start"), "function");
	});

	const ctx = { cwd: projA, hasUI: false };

	const listed = await tools.get("list_sessions").execute("t1", {}, ctx);
	check("list_sessions 列出其他会话并标出跨目录", () => {
		assert.match(listed.content[0].text, /本机 3 个其他会话/);
		assert.ok(listed.content[0].text.includes("跨目录"));
	});

	const read = await tools.get("read_session").execute("t2", { session_id: sidA.slice(0, 8) }, ctx);
	check("read_session 支持短 id", () => {
		assert.equal(read.isError, undefined);
		assert.equal(read.details.sessionId, sidA);
		assert.match(read.content[0].text, /A 的第一句/);
	});

	const selfAsk = await tools.get("ask_session").execute(
		"t3",
		{ session_id: sidA, message: "在吗" },
		{ ...ctx, sessionManager: { getSessionId: () => sidA } },
	);
	check("ask_session 拒绝问自己", () => {
		assert.equal(selfAsk.isError, true);
	});

	const crossAsk = await tools.get("ask_session").execute("t4", { session_id: sidB, message: "在吗" }, ctx);
	check("ask_session 跨 cwd 且无 UI → 拒绝", () => {
		assert.equal(crossAsk.isError, true);
		assert.match(crossAsk.content[0].text, /另一个目录/);
	});

	// 用 pid 1 模拟「另一个活着的进程占着」（自己的 pid 不算占用）
	writeFileSync(`${fileA}.lock`, JSON.stringify({ pid: 1 }));
	const busyAsk = await tools.get("ask_session").execute("t5", { session_id: sidA, message: "在吗" }, ctx);
	rmSync(`${fileA}.lock`, { force: true });
	check("ask_session 对方被占用 → 拒绝", () => {
		assert.equal(busyAsk.isError, true);
		assert.match(busyAsk.content[0].text, /正在另一个进程里跑/);
	});

	let confirmTitle = "";
	const deniedCross = await tools.get("ask_session").execute(
		"t6",
		{ session_id: sidB, message: "在吗" },
		{
			cwd: projA,
			hasUI: true,
			ui: {
				confirm: async (title: string) => {
					confirmTitle = title;
					return false;
				},
			},
		},
	);
	check("跨 cwd 有 UI：确认标题带规则 id，用户拒了就不问", () => {
		assert.equal(deniedCross.isError, true);
		assert.match(deniedCross.content[0].text, /用户拒绝跨目录提问/);
		assert.match(confirmTitle, /ask-session-cross-cwd/);
	});

	// ---- 异步信件：before_agent_start 取信注入 / send_session_message 投信 ----

	const selfCtx = { cwd: projA, hasUI: false, sessionManager: { getSessionId: () => sidA } };
	await hooks.get("session_start")({}, selfCtx);

	const sent = await tools.get("send_session_message").execute("m1", { session_id: sidC, message: "那边忙吗" }, selfCtx);
	check("send_session_message 投进对方收件箱", () => {
		assert.equal(sent.isError, undefined);
		assert.match(sent.content[0].text, /收件箱/);
	});

	const injected = await hooks.get("before_agent_start")({}, selfCtx);
	check("before_agent_start：自己的收件箱是空的就不注入", () => {
		assert.equal(injected, undefined, "A 的收件箱是空的");
	});

	const injectedB = await hooks.get("before_agent_start")({}, { ...selfCtx, sessionManager: { getSessionId: () => sidC } });
	check("C 醒着时收到信，注入成 session-mail 消息", () => {
		assert.equal(injectedB?.message?.customType, "session-mail");
		assert.match(injectedB.message.content, /那边忙吗/);
		assert.match(injectedB.message.content, /别的会话发来的消息/);
	});

	const injectedAgain = await hooks.get("before_agent_start")({}, { ...selfCtx, sessionManager: { getSessionId: () => sidC } });
	check("同一封信不会重复注入（已挪到 delivered）", () => {
		assert.equal(injectedAgain, undefined);
	});

	// ---- system prompt：告诉模型会话原文在哪（压缩掉的细节能查回来） ----

	const hintEvent: any = { systemPromptOptions: { appendSystemPrompt: "BASE" } };
	await hooks.get("before_agent_start")(hintEvent, {
		...selfCtx,
		sessionManager: { getSessionId: () => sidA, getSessionFile: () => fileA },
	});
	check("before_agent_start：把会话文件路径 + rg/jq 提示追到 appendSystemPrompt", () => {
		const prompt = String(hintEvent.systemPromptOptions.appendSystemPrompt);
		assert.ok(prompt.startsWith("BASE"), "原有的 appendSystemPrompt 要留着");
		assert.ok(prompt.includes(fileA), `要带上会话文件路径：${prompt}`);
		assert.match(prompt, /rg/, "要告诉它用 rg/jq 查");
		assert.match(prompt, /compaction/, "要说清那是被压缩掉的细节");
	});

	const noFileEvent: any = { systemPromptOptions: { appendSystemPrompt: "BASE" } };
	await hooks.get("before_agent_start")(noFileEvent, {
		...selfCtx,
		// --no-session 的进程没会话文件：不许瞎编一个路径
		sessionManager: { getSessionId: () => sidA, getSessionFile: () => undefined },
	});
	check("没有会话文件（--no-session）时不加这条提示", () => {
		assert.equal(noFileEvent.systemPromptOptions.appendSystemPrompt, "BASE");
	});

	const selfMail = await tools.get("send_session_message").execute("m2", { session_id: sidA, message: "自言自语" }, selfCtx);
	check("send_session_message 拒绝给自己留言", () => {
		assert.equal(selfMail.isError, true);
	});

	process.env.PI_SESSION_ASK_DEPTH = "2";
	const tooDeep = await tools.get("ask_session").execute("t7", { session_id: sidA, message: "在吗" }, ctx);
	delete process.env.PI_SESSION_ASK_DEPTH;
	check("ask_session 嵌套到上限 → 拒绝", () => {
		assert.equal(tooDeep.isError, true);
		assert.match(tooDeep.content[0].text, /嵌套/);
	});
} finally {
	if (originalEnv === undefined) delete process.env[ENV_KEY];
	else process.env[ENV_KEY] = originalEnv;
	resetAgentDirCache();
	rmSync(agentRoot, { recursive: true, force: true });
}


// ---------------------------------------------- 引擎自持会话：写锁（带 controlPort）+ 控制口

{
	const projDir = join(agentRoot, "sessions", "proj");
	const sessionFile = join(projDir, `2026-12-18T00-00-00-000Z_${sidA}.jsonl`);
	mkdirSync(projDir, { recursive: true });
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: sidA, timestamp: "2026-12-18T00:00:00.000Z", cwd: projA })}\n`,
	);
	const sent: Array<[string, unknown]> = [];
	const hooks2 = new Map<string, any>();
	sessionsExtension({
		registerTool: () => {},
		registerCommand: () => {},
		on: (event: string, handler: any) => hooks2.set(event, handler),
		sendUserMessage: (text: string, options?: unknown) => sent.push([text, options]),
	});
	const ctx = {
		cwd: projA,
		hasUI: false,
		sessionManager: { getSessionId: () => sidA, getSessionFile: () => sessionFile },
	};

	await hooks2.get("session_start")({}, ctx);
	const lockPath = `${sessionFile}.lock`;
	const lock = JSON.parse(readFileSync(lockPath, "utf-8")) as { pid: number; controlPort?: number };
	check("session_start 写了锁，且锁里带 controlPort", () => {
		assert.equal(lock.pid, process.pid);
		assert.equal(typeof lock.controlPort, "number");
		assert.ok((lock.controlPort ?? 0) > 0);
	});

	const response = await fetch(`http://127.0.0.1:${lock.controlPort}/message`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: "立刻进这个会话" }),
	});
	check("POST /message 立刻交到 sendUserMessage", () => {
		assert.equal(response.status, 202);
		assert.equal(sent.length, 1);
		assert.equal(sent[0][0], "立刻进这个会话");
	});

	const bad = await fetch(`http://127.0.0.1:${lock.controlPort}/message`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: "   " }),
	});
	check("空消息 400，且不会再交一遍", () => {
		assert.equal(bad.status, 400);
		assert.equal(sent.length, 1);
	});

	await hooks2.get("session_shutdown")({});
	check("session_shutdown 删掉自己那把锁", () => {
		assert.equal(existsSync(lockPath), false);
	});

	// 传输层（serve/acp）起的引擎：runtime 自己写锁，扩展不插手
	const hooks3 = new Map<string, any>();
	sessionsExtension({
		registerTool: () => {},
		registerCommand: () => {},
		on: (event: string, handler: any) => hooks3.set(event, handler),
		sendUserMessage: () => {},
	});
	process.env.LYU_SESSION_LOCK_OWNER = "runtime";
	await hooks3.get("session_start")({}, ctx);
	delete process.env.LYU_SESSION_LOCK_OWNER;
	check("runtime 持有时扩展不写锁（不跟 serve 抢）", () => {
		assert.equal(existsSync(lockPath), false);
	});
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ sessions 扩展全部通过");
