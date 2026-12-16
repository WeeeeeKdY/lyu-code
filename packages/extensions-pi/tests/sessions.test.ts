/**
 * 会话发现 / 会话间问答的单测（不启引擎）。
 *
 *   bun tests/sessions.test.ts
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetAgentDirCache } from "../src/agent-dir.ts";
import { askDepth, askSession, buildAskArgs, engineInvocation, MAX_ASK_DEPTH } from "../src/sessions/ask.ts";
import {
	formatMails,
	inboxDir,
	listPending,
	MAX_MAIL_CHARS,
	MAX_PENDING,
	sendMail,
	takePending,
} from "../src/sessions/mailbox.ts";
import { decideAsk } from "../src/sessions/policy.ts";
import {
	findLocalSession,
	listLocalSessions,
	lockedBy,
	readRecentMessages,
	sessionsRoot,
} from "../src/sessions/scan.ts";

let failures = 0;
function check(name: string, fn: () => void): void {
	try {
		fn();
		console.log(`  ✓ ${name}`);
	} catch (err) {
		failures++;
		console.error(`  ✗ ${name}`);
		console.error(`    ${err instanceof Error ? err.message : String(err)}`);
	}
}

const agentRoot = mkdtempSync(join(tmpdir(), "pi-sessions-test-"));
// 必须在造会话文件之前设好：agentDir() 决定 sessionsRoot()，写错了会落到真实的 ~/.lyu/agent
process.env.LYU_CODING_AGENT_DIR = agentRoot;
resetAgentDirCache();

/** 三个文件几乎同时写入，显式给 mtime，让「按最近活动倒序」可断言。 */
function setMtime(path: string, iso: string): void {
	const when = new Date(iso);
	utimesSync(path, when, when);
}
const projA = "/tmp/proj-a";
const projB = "/tmp/proj-b";
const sidA = "01a27aaa-1111-2222-3333-444455556666";
const sidB = "01a27bbb-1111-2222-3333-444455556667";
const sidBig = "01a27ccc-1111-2222-3333-444455556668";

function dirFor(cwd: string): string {
	return join(sessionsRoot(), `--${cwd.replace(/^\//, "").replace(/[/:]/g, "-")}--`);
}

function writeSession(opts: {
	cwd: string;
	id: string;
	file: string;
	name?: string;
	messages?: Array<{ role: string; text: string }>;
	padBytes?: number;
}): string {
	const dir = dirFor(opts.cwd);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, opts.file);
	const lines: string[] = [
		JSON.stringify({
			type: "session",
			version: 3,
			id: opts.id,
			timestamp: "2026-12-17T01:02:03.000Z",
			cwd: opts.cwd,
		}),
	];
	// 首条用户消息前面塞一大块，测试「标题要能按块往后扫」
	if (opts.padBytes) {
		lines.push(JSON.stringify({ type: "custom", id: "pad", data: { blob: "x".repeat(opts.padBytes) } }));
	}
	for (const [index, message] of (opts.messages ?? []).entries()) {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `m${index}`,
				parentId: index === 0 ? null : `m${index - 1}`,
				message: {
					role: message.role,
					content:
						message.role === "assistant"
							? [
									{ type: "thinking", thinking: "想一想" },
									{ type: "text", text: message.text },
									{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
								]
							: [{ type: "text", text: message.text }],
				},
			}),
		);
	}
	if (opts.name) {
		lines.push(JSON.stringify({ type: "session_info", id: "info", parentId: "m0", name: opts.name }));
	}
	writeFileSync(path, `${lines.join("\n")}\n`);
	return path;
}

const fileA = writeSession({
	cwd: projA,
	id: sidA,
	file: `2026-12-17T01-02-03-000Z_${sidA}.jsonl`,
	messages: [
		{ role: "user", text: "第一个问题：trace 怎么设计的" },
		{ role: "assistant", text: "trace 是整包复制" },
		{ role: "user", text: "第二个问题" },
		{ role: "assistant", text: "第二个回答" },
	],
});
const fileB = writeSession({
	cwd: projB,
	id: sidB,
	file: `2026-12-16T01-02-03-000Z_${sidB}.jsonl`,
	name: "改过名字的会话",
	messages: [{ role: "user", text: "B 的第一句" }],
});
const fileBig = writeSession({
	cwd: projA,
	id: sidBig,
	file: `2026-12-15T01-02-03-000Z_${sidBig}.jsonl`,
	padBytes: 80 * 1024,
	messages: [{ role: "user", text: "大文件里也找得到的第一句" }],
});

// 三个文件几乎同时写入 → 显式排先后（A 最新、B 其次、大文件最旧），否则「按最近活动倒序」没法断言
setMtime(fileA, "2026-12-17T01:02:03.000Z");
setMtime(fileB, "2026-12-16T01:02:03.000Z");
setMtime(fileBig, "2026-12-15T01:02:03.000Z");

try {
	check("sessionsRoot 跟着 agentDir 走", () => {
		assert.equal(sessionsRoot(), join(agentRoot, "sessions"));
	});

	check("listLocalSessions 列出全部（按最近活动倒序）", () => {
		const all = listLocalSessions();
		assert.equal(all.length, 3);
		assert.equal(all[0].sessionId, sidA, "最新的是 A");
	});

	check("listLocalSessions 的 cwd 过滤", () => {
		const inA = listLocalSessions({ cwd: projA });
		assert.equal(inA.length, 2);
		assert.ok(inA.every((s) => s.cwd === projA));
	});

	check("标题：没有 session_info 时取第一条用户发言", () => {
		const session = listLocalSessions().find((s) => s.sessionId === sidA);
		assert.equal(session?.title, "第一个问题：trace 怎么设计的");
	});

	check("标题：有 session_info 时用改过的名字", () => {
		const session = findLocalSession(sidB);
		assert.equal(session?.title, "改过名字的会话");
	});

	check("标题：首条消息在 32KB 窗口之外也能扫到", () => {
		const session = findLocalSession(sidBig);
		assert.equal(session?.title, "大文件里也找得到的第一句");
	});

	check("findLocalSession：不存在的 id 返回 null", () => {
		assert.equal(findLocalSession("nope"), null);
	});

	check("lockedBy：活着 / 死了 / 没锁", () => {
		assert.equal(lockedBy(fileA), undefined, "没锁");
		writeFileSync(`${fileA}.lock`, JSON.stringify({ pid: process.pid }));
		assert.equal(lockedBy(fileA), process.pid, "自己的 pid 算活着");
		writeFileSync(`${fileA}.lock`, JSON.stringify({ pid: 999999 }));
		assert.equal(lockedBy(fileA), undefined, "pid 不存在 = 陈旧锁");
		rmSync(`${fileA}.lock`, { force: true });
	});

	check("锁会体现在 summary.lockedBy 上", () => {
		writeFileSync(`${fileB}.lock`, JSON.stringify({ pid: process.pid }));
		const session = findLocalSession(sidB);
		rmSync(`${fileB}.lock`, { force: true });
		assert.equal(session?.lockedBy, process.pid);
	});

	check("readRecentMessages：取最后 n 条，thinking/toolCall 只给占位", () => {
		const lines = readRecentMessages(fileA, 3);
		assert.equal(lines.length, 3);
		assert.deepEqual(
			lines.map((l) => l.role),
			["assistant", "user", "assistant"],
		);
		assert.match(lines[0].text, /^trace 是整包复制/, "正文在前");
		assert.match(lines[0].text, /\[思考\]/);
		assert.match(lines[0].text, /\[调用工具 bash\]/);
	});

	check("readRecentMessages：坏文件不炸，返回空数组", () => {
		assert.deepEqual(readRecentMessages("/tmp/根本不存在的会话.jsonl", 5), []);
	});

	check("askDepth 读环境变量", () => {
		const original = process.env.PI_SESSION_ASK_DEPTH;
		process.env.PI_SESSION_ASK_DEPTH = "2";
		assert.equal(askDepth(), MAX_ASK_DEPTH);
		if (original === undefined) delete process.env.PI_SESSION_ASK_DEPTH;
		else process.env.PI_SESSION_ASK_DEPTH = original;
	});

	check("buildAskArgs：--print --session <文件> --no-extensions，消息在最后", () => {
		const args = buildAskArgs({ sessionFile: "/tmp/x.jsonl", message: "你好" });
		assert.equal(args[0], "--print");
		assert.equal(args[1], "--session");
		assert.equal(args[2], "/tmp/x.jsonl");
		assert.equal(args[3], "--no-extensions");
		assert.equal(args[args.length - 1], "你好", "消息必须是最后一个 argv");
		assert.ok(args.includes("--extension"), "默认带 guard");
	});

	check("engineInvocation：默认用当前引擎入口，可用 PI_SESSION_ASK_BIN 覆盖", () => {
		const original = process.env.PI_SESSION_ASK_BIN;
		delete process.env.PI_SESSION_ASK_BIN;
		const byDefault = engineInvocation(["node", "/x/bin/lux.js"]);
		assert.equal(byDefault.command, process.execPath);
		assert.equal(byDefault.prefixArgs[0], "/x/bin/lux.js");
		const underBun = engineInvocation(["bun", "/x/tests/foo.ts"]);
		assert.equal(underBun.command, "pi", "argv[1] 不是 .js 入口时回退 pi");
		process.env.PI_SESSION_ASK_BIN = "/usr/local/bin/lux";
		const overridden = engineInvocation();
		assert.equal(overridden.command, "/usr/local/bin/lux");
		assert.deepEqual(overridden.prefixArgs, []);
		if (original === undefined) delete process.env.PI_SESSION_ASK_BIN;
		else process.env.PI_SESSION_ASK_BIN = original;
	});
} finally {
	rmSync(agentRoot, { recursive: true, force: true });
	delete process.env.LYU_CODING_AGENT_DIR;
	resetAgentDirCache();
}

// ---------------------------------------------------------------- 准入判定（decideAsk，纯函数）

{
	process.env.LYU_CODING_AGENT_DIR = agentRoot;
	resetAgentDirCache();
	const target = (over: Partial<{ sessionId: string; cwd: string; lockedBy: number }> = {}) => ({
		sessionId: sidA,
		cwd: projA,
		...over,
	});
	const base = { ownCwd: projA, depth: 0, maxDepth: MAX_ASK_DEPTH, crossCwdAllowed: false, pid: process.pid };

	check("decideAsk：同目录、空闲、没嵌套 → 放行", () => {
		assert.deepEqual(decideAsk({ ...base, target: target() }), { ok: true });
	});

	check("decideAsk：问自己 → 拒", () => {
		const d = decideAsk({ ...base, ownSessionId: sidA, target: target() });
		assert.equal("reject" in d, true);
	});

	check("decideAsk：对方被别的进程占着 → 拒；自己的锁不算", () => {
		const busy = decideAsk({ ...base, target: target({ lockedBy: 999999 }) });
		assert.equal("reject" in busy, true);
		assert.match((busy as { reject: string }).reject, /另一个进程/);
		assert.deepEqual(decideAsk({ ...base, target: target({ lockedBy: process.pid }) }), { ok: true });
	});

	check("decideAsk：嵌套到上限 → 拒", () => {
		const d = decideAsk({ ...base, depth: MAX_ASK_DEPTH, target: target() });
		assert.equal("reject" in d, true);
		assert.match((d as { reject: string }).reject, /嵌套/);
	});

	check("decideAsk：跨目录 → 需要确认；显式允许则放行", () => {
		const cross = decideAsk({ ...base, target: target({ cwd: projB }) });
		assert.equal("needsConfirm" in cross, true);
		assert.equal("reject" in cross, false);
		assert.deepEqual(
			decideAsk({ ...base, crossCwdAllowed: true, target: target({ cwd: projB }) }),
			{ ok: true },
		);
	});
}

delete process.env.LYU_CODING_AGENT_DIR;
resetAgentDirCache();

if (failures > 0) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("sessions: all assertions passed");

// ---------------------------------------------------------------- 异步信件（mailbox）

{
	const mailRoot = mkdtempSync(join(tmpdir(), "pi-sessions-mailbox-"));
	process.env.LYU_CODING_AGENT_DIR = mailRoot;
	resetAgentDirCache();
	const target = "01a27dddd-1111-2222-3333-444455556670";

	check("sendMail + listPending：写进去能读出来", () => {
		const sent = sendMail(target, { from: sidA, message: "在吗，帮我看眼那个 trace 的实现" });
		assert.equal(sent.ok, true);
		const pending = listPending(target);
		assert.equal(pending.length, 1);
		assert.equal(pending[0].from, sidA);
		assert.equal(pending[0].hop, 1);
		assert.match(pending[0].message, /trace/);
	});

	check("takePending：取走并挪到 delivered，不再重复投", () => {
		const mails = takePending(target, 5);
		assert.equal(mails.length, 1);
		assert.equal(listPending(target).length, 0, "取走后收件箱应清空");
		const deliveredDir = join(inboxDir(target), "delivered");
		assert.equal(readdirSync(deliveredDir).filter((f) => f.endsWith(".json")).length, 1);
	});

	check("sendMail：空信 / 太长的信都被拒", () => {
		assert.equal(sendMail(target, { from: sidA, message: "   " }).ok, false);
		const long = sendMail(target, { from: sidA, message: "字".repeat(MAX_MAIL_CHARS + 1) });
		assert.equal(long.ok, false);
		assert.match((long as { reason: string }).reason, /太长/);
	});

	check("sendMail：收件箱满了就拒收", () => {
		for (let i = 0; i < MAX_PENDING; i += 1) {
			sendMail(target, { from: sidA, message: `第 ${i} 封`, now: 1_000 + i });
		}
		const full = sendMail(target, { from: sidA, message: "再来一封" });
		assert.equal(full.ok, false);
		assert.match((full as { reason: string }).reason, /上限/);
		takePending(target, MAX_PENDING);
	});

	check("formatMails：带来源、时间、跳数", () => {
		const block = formatMails(
			[
				{ id: "1", from: "01a27aaaa-0000", fromTitle: "老会话", at: Date.now() - 5000, message: "帮我看看", hop: 1 },
			],
			Date.now(),
		);
		assert.match(block, /别的会话发来的消息/);
		assert.match(block, /01a27aaa（老会话）/);
		assert.match(block, /第 1 跳/);
		assert.match(block, /帮我看看/);
		assert.match(block, /send_session_message/, "要告诉模型怎么回信");
		// 空数组 → 空字符串（调用方据此跳过注入）
		assert.equal(formatMails([]), "");
	});

	delete process.env.LYU_CODING_AGENT_DIR;
	resetAgentDirCache();
	rmSync(mailRoot, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 真起进程（stub 二进制，不需要模型）

{
	const stubDir = mkdtempSync(join(tmpdir(), "pi-sessions-stub-"));
	const stub = join(stubDir, "stub-engine.sh");
	const argvLog = join(stubDir, "argv.txt");
	writeFileSync(
		stub,
		`#!/bin/sh\necho "$@" > ${argvLog}\necho "stub 回答：收到"\n`,
		{ mode: 0o700 },
	);

	const original = process.env.PI_SESSION_ASK_BIN;
	process.env.PI_SESSION_ASK_BIN = stub;
	try {
		const result = await askSession({
			sessionFile: "/tmp/whatever.jsonl",
			message: "在吗",
			timeoutMs: 15_000,
		});
		check("askSession：真起进程并把 stdout 当回答", () => {
			assert.equal(result.ok, true, `失败：${result.error ?? ""}`);
			assert.match(result.text, /stub 回答/);
			assert.equal(result.exitCode, 0);
		});
		check("askSession：argv 带上了 --session <文件>，消息在最后", () => {
			const argv = readFileSync(argvLog, "utf-8").trim();
			assert.ok(argv.startsWith("--print --session /tmp/whatever.jsonl --no-extensions"), argv);
			assert.ok(argv.endsWith(" 在吗"), argv);
		});
	} finally {
		if (original === undefined) delete process.env.PI_SESSION_ASK_BIN;
		else process.env.PI_SESSION_ASK_BIN = original;
		rmSync(stubDir, { recursive: true, force: true });
	}
}
