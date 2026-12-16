/**
 * ACP 的 `session/list` + `session/load` 的 e2e：
 * 在临时 agentDir 里造一个会话文件，用真 ACP 客户端走一遍 list → load → 重放历史。
 *
 *   node test/session-load.e2e.mjs
 */

import path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Readable, Writable } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const acpBin = path.join(here, "..", "bin", "lyu-acp.js");
const fakeEngine = path.join(here, "fake-rpc-engine.mjs");

const SESSION_ID = "01a25a23-a157-71d8-ba4a-1851be4bda30";
const PROJECT_CWD = mkdtempSync(path.join(tmpdir(), "lyu-session-load-proj-"));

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

// ── 造一个会话文件：<agentDir>/sessions/<cwd 变形>/<ts>_<id>.jsonl ──
const agentDir = mkdtempSync(path.join(tmpdir(), "lyu-agentdir-"));
const sessionDir = path.join(agentDir, "sessions", `--${PROJECT_CWD.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
mkdirSync(sessionDir, { recursive: true });
const sessionFile = path.join(sessionDir, `2026-12-10T01-02-03-000Z_${SESSION_ID}.jsonl`);
writeFileSync(
	sessionFile,
	[
		JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: "2026-12-10T01:02:03.000Z", cwd: PROJECT_CWD }),
		JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-10T01:02:04.000Z", message: { role: "user", content: [{ type: "text", text: "第一句用户发言" }] } }),
		JSON.stringify({ type: "session_info", id: "e2", parentId: "e1", timestamp: "2026-12-10T01:02:05.000Z", name: "我的旧会话" }),
	].join("\n") + "\n",
);

// 第二份：首条用户消息前面塞一大块（超过读头窗口），标题不能因此丢掉
const BIG_SESSION_ID = "01a25a23-bbbb-71d8-ba4a-1851be4bda31";
const bigFile = path.join(sessionDir, `2026-12-11T01-02-03-000Z_${BIG_SESSION_ID}.jsonl`);
writeFileSync(
	bigFile,
	[
		JSON.stringify({ type: "session", version: 3, id: BIG_SESSION_ID, timestamp: "2026-12-11T01:02:03.000Z", cwd: PROJECT_CWD }),
		JSON.stringify({ type: "custom", id: "b1", parentId: null, customType: "big", data: { blob: "x".repeat(80 * 1024) } }),
		JSON.stringify({ type: "message", id: "b2", parentId: "b1", message: { role: "user", content: [{ type: "text", text: "大文件里也找得到的第一句" }] } }),
	].join("\n") + "\n",
);

const logFile = path.join(tmpdir(), `lyu-session-load-${process.pid}.log`);
rmSync(logFile, { force: true });

const child = spawn(process.execPath, [acpBin], {
	env: {
		...process.env,
		LYU_ACP_ENGINE: fakeEngine,
		LYU_CODING_AGENT_DIR: agentDir,
		FAKE_RPC_SESSION_ID: SESSION_ID,
		FAKE_RPC_HISTORY: "1",
		FAKE_RPC_LOG: logFile,
	},
	stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
const app = client({ name: "lyu-session-load-e2e" });
const updates = [];
app.onNotification(methods.client.session.update, ({ params }) => updates.push(params));

try {
	await app.connectWith(stream, async (ctx) => {
		const init = await ctx.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION });
		check("initialize 声明了 loadSession 与 sessionCapabilities.list", () => {
			if (init.agentCapabilities?.loadSession !== true) throw new Error("loadSession 不是 true");
			if (!init.agentCapabilities?.sessionCapabilities?.list) throw new Error("缺 sessionCapabilities.list");
		});

		check("initialize 声明了 resume / title / delete", () => {
			const caps = init.agentCapabilities?.sessionCapabilities ?? {};
			for (const key of ["resume", "title", "delete"]) {
				if (!caps[key]) throw new Error(`缺 sessionCapabilities.${key}`);
			}
		});

		const listed = await ctx.request(methods.agent.session.list, { cwd: PROJECT_CWD });
		check("session/list 按 cwd 列出会话（标题取 session_info 的名字）", () => {
			if (listed.sessions.length !== 2) throw new Error(`列了 ${listed.sessions.length} 条`);
			const s = listed.sessions.find((item) => item.sessionId === SESSION_ID);
			if (!s) throw new Error("没列出目标会话");
			if (s.cwd !== PROJECT_CWD) throw new Error(`cwd=${s.cwd}`);
			if (s.title !== "我的旧会话") throw new Error(`title=${s.title}`);
			if (!s.updatedAt) throw new Error("缺 updatedAt");
		});

		check("session/list 的标题能从大文件里扫出首条用户发言", () => {
			const big = listed.sessions.find((item) => item.sessionId === BIG_SESSION_ID);
			if (!big) throw new Error("没列出大文件那个会话");
			if (big.title !== "大文件里也找得到的第一句") throw new Error(`title=${big.title}`);
		});

		const other = await ctx.request(methods.agent.session.list, { cwd: "/tmp/别的目录" });
		check("session/list 的 cwd 过滤生效", () => {
			if (other.sessions.length !== 0) throw new Error(`列了 ${other.sessions.length} 条`);
		});

		// 占用声明：别的活进程占着就不许 load（引擎没有锁，这一层只能我们挡）
		writeFileSync(`${bigFile}.lock`, JSON.stringify({ pid: 1, startedAt: "2026-12-16T00:00:00.000Z" }));
		let busyError = null;
		try {
			await ctx.request(methods.agent.session.load, {
				sessionId: BIG_SESSION_ID,
				cwd: PROJECT_CWD,
				mcpServers: [],
			});
		} catch (error) {
			busyError = error;
		}
		check("会话被别的进程占着 → session/load 报错（带 pid）", () => {
			if (!busyError) throw new Error("居然让 load 了");
			if (!String(busyError.message).includes("另一个进程")) throw new Error(`message=${busyError.message}`);
		});

		let deleteBusyError = null;
		try {
			await ctx.request(methods.agent.session.delete, { sessionId: BIG_SESSION_ID });
		} catch (error) {
			deleteBusyError = error;
		}
		check("会话被别的进程占着 → session/delete 也拒", () => {
			if (!deleteBusyError) throw new Error("居然让删了");
		});
		check("被占着的时候文件还在", () => {
			if (!existsSync(bigFile)) throw new Error("文件没了");
		});

		// 放掉锁，接着往下走
		rmSync(`${bigFile}.lock`, { force: true });

		// 改名：会话不在跑 → 往会话文件追加 session_info 行
		const renamed = await ctx.request(methods.agent.session.setTitle, {
			sessionId: BIG_SESSION_ID,
			title: "  改过的名字  ",
		});
		check("session/set_title（不在跑）存下归一化后的标题", () => {
			if (renamed.title !== "改过的名字") throw new Error(`title=${JSON.stringify(renamed.title)}`);
		});
		const listedAfterRename = await ctx.request(methods.agent.session.list, { cwd: PROJECT_CWD });
		check("改名后 session/list 立刻看得到", () => {
			const s = listedAfterRename.sessions.find((x) => x.sessionId === BIG_SESSION_ID);
			if (s?.title !== "改过的名字") throw new Error(`title=${s?.title}`);
		});
		check("文件里多了一条 session_info 条目（带 id 与 parentId）", () => {
			const entries = readFileSync(bigFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const info = entries.filter((e) => e.type === "session_info").pop();
			if (info?.name !== "改过的名字") throw new Error(JSON.stringify(info));
			if (!info.id) throw new Error("session_info 没有 id");
			if (!info.parentId) throw new Error("session_info 没有 parentId");
		});

		let emptyTitleError = null;
		try {
			await ctx.request(methods.agent.session.setTitle, { sessionId: BIG_SESSION_ID, title: "   " });
		} catch (error) {
			emptyTitleError = error;
		}
		check("空标题 → 报错（-32602）", () => {
			if (!emptyTitleError) throw new Error("没报错");
			if (emptyTitleError.code !== undefined && emptyTitleError.code !== -32602) {
				throw new Error(`code=${emptyTitleError.code} ${emptyTitleError.message}`);
			}
		});

		let unknownTitleError = null;
		try {
			await ctx.request(methods.agent.session.setTitle, { sessionId: "没这个会话", title: "x" });
		} catch (error) {
			unknownTitleError = error;
		}
		check("给不存在的会话改名 → 报错", () => {
			if (!unknownTitleError) throw new Error("没报错");
		});

		updates.length = 0;
		await ctx.request(methods.agent.session.load, {
			sessionId: SESSION_ID,
			cwd: PROJECT_CWD,
			mcpServers: [],
		});

		check("session/load 重放了用户发言", () => {
			const text = updates
				.filter((u) => u.update.sessionUpdate === "user_message_chunk")
				.map((u) => u.update.content?.text ?? "")
				.join("");
			if (text !== "上次问的问题") throw new Error(`user 文本=${JSON.stringify(text)}`);
		});

		check("session/load 重放了助手文本与思考", () => {
			const text = updates
				.filter((u) => u.update.sessionUpdate === "agent_message_chunk")
				.map((u) => u.update.content?.text ?? "")
				.join("");
			if (text !== "上次的答案") throw new Error(`assistant 文本=${JSON.stringify(text)}`);
			if (!updates.some((u) => u.update.sessionUpdate === "agent_thought_chunk")) throw new Error("没重放 thinking");
		});

		check("session/load 重放了工具调用与结果", () => {
			const call = updates.find((u) => u.update.sessionUpdate === "tool_call");
			const result = updates.find((u) => u.update.sessionUpdate === "tool_call_update");
			if (!call) throw new Error("没重放 tool_call");
			if (call.update.toolCallId !== "call_9") throw new Error(`toolCallId=${call.update.toolCallId}`);
			if (call.update.kind !== "read") throw new Error(`kind=${call.update.kind}`);
			if (!result) throw new Error("没重放 tool_call_update");
			if (result.update.status !== "completed") throw new Error(`status=${result.update.status}`);
		});

		check("重放不包含 system 消息", () => {
			const serialized = JSON.stringify(updates);
			if (serialized.includes("系统提示词")) throw new Error("system 内容被重放了");
		});

		check("重放用的 sessionId 是引擎那一侧的 id", () => {
			if (!updates.every((u) => u.sessionId === SESSION_ID)) throw new Error("sessionId 对不上");
		});

		// 同一个会话再 load 一次：应该复用已经在跑的引擎，而不是起第二个写者
		const countEngines = () =>
			readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.filter((line) => JSON.parse(line).type === "__fake_argv").length;
		const enginesBefore = countEngines();
		updates.length = 0;
		await ctx.request(methods.agent.session.load, {
			sessionId: SESSION_ID,
			cwd: PROJECT_CWD,
			mcpServers: [],
		});
		check("重复 session/load 复用已加载的会话（不起第二个引擎）", () => {
			if (countEngines() !== enginesBefore) {
				throw new Error(`引擎数 ${enginesBefore} → ${countEngines()}`);
			}
		});

		// resume：接管旧会话但不重放历史
		updates.length = 0;
		await ctx.request(methods.agent.session.resume, {
			sessionId: BIG_SESSION_ID,
			cwd: PROJECT_CWD,
			mcpServers: [],
		});
		check("session/resume 不重放历史", () => {
			const replayed = updates.filter((u) =>
				["user_message_chunk", "agent_message_chunk", "tool_call"].includes(u.update.sessionUpdate),
			);
			if (replayed.length !== 0) throw new Error(`重放了 ${replayed.length} 条`);
		});

		// 改名：会话在跑 → 走引擎的 set_session_name
		const activeRename = await ctx.request(methods.agent.session.setTitle, {
			sessionId: BIG_SESSION_ID,
			title: "活跃会话改名",
		});
		check("session/set_title（在跑）走引擎 RPC set_session_name", () => {
			if (activeRename.title !== "活跃会话改名") throw new Error(`title=${activeRename.title}`);
			const log = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const cmd = log.filter((l) => l.type === "set_session_name").pop();
			if (!cmd) throw new Error("引擎没收到 set_session_name");
			if (cmd.name !== "活跃会话改名") throw new Error(`name=${cmd.name}`);
		});

		// delete：在跑的会话要先停引擎再删文件
		await ctx.request(methods.agent.session.delete, { sessionId: BIG_SESSION_ID });
		check("session/delete 删掉了文件", () => {
			if (existsSync(bigFile)) throw new Error("文件还在");
		});
		const listedAfterDelete = await ctx.request(methods.agent.session.list, { cwd: PROJECT_CWD });
		check("删掉的会话不在 session/list 里了", () => {
			if (listedAfterDelete.sessions.some((x) => x.sessionId === BIG_SESSION_ID)) {
				throw new Error("还在 list 里");
			}
		});

		// 服务端会回 -32002（session not found），但 ACP 客户端 SDK 对 session/delete 的
		// -32002 按成功处理（「删一个本来就不存在的会话，结果状态一样」），所以这里不该炸。
		let deleteMissingError = null;
		try {
			await ctx.request(methods.agent.session.delete, { sessionId: BIG_SESSION_ID });
		} catch (error) {
			deleteMissingError = error;
		}
		check("重复删同一个会话：客户端按成功处理（SDK 把 -32002 当成功）", () => {
			if (deleteMissingError) throw new Error(`居然报错了：${deleteMissingError.message}`);
		});

		// 锁：load 过来的会话被我们这个进程（lyu-acp 子进程）占着；delete 之后放掉
		check("load 之后会话被写上了锁（pid = lyu-acp 子进程）", () => {
			const lock = JSON.parse(readFileSync(`${sessionFile}.lock`, "utf-8"));
			if (lock.pid !== child.pid) throw new Error(`lock.pid=${lock.pid} 应为 ${child.pid}`);
		});
		check("delete 之后锁被放掉", () => {
			if (existsSync(`${bigFile}.lock`)) throw new Error("锁文件还在");
		});
	});

	const log = readFileSync(logFile, "utf8");
	const argvEntry = log.trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.type === "__fake_argv");
	check("引擎是带 --session <会话文件> 起的", () => {
		const argv = argvEntry?.argv ?? [];
		const index = argv.indexOf("--session");
		if (index < 0) throw new Error(`argv=${JSON.stringify(argv)}`);
		if (argv[index + 1] !== sessionFile) throw new Error(`--session 后面是 ${argv[index + 1]}`);
	});
} catch (error) {
	failed += 1;
	console.error(`\n❌ ${error?.message ?? error}`);
} finally {
	child.kill();
	rmSync(logFile, { force: true });
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(PROJECT_CWD, { recursive: true, force: true });
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ session/list + session/load 全部通过");
