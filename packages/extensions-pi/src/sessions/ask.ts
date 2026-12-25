/**
 * `ask_session` 的执行器：问另一个会话一句话，等它答完，把结论拿回来。
 *
 * 形态就是 `spawn_subagent` 的反向 —— 那里是「起一个全新会话干活」，
 * 这里是「**续写别人的会话**问一句」：
 *
 *   lux --print --session <对方的会话文件> --no-extensions "<message>"
 *
 * 约束（和 subagent 一套思路，坑也一样）：
 *   - prompt 走 argv，不走 stdin（execFile 传 stdin 死等过）
 *   - 必须带 `--session <文件>`：要的是对方的上下文，不是新会话
 *   - 不能并发写同一个会话 —— 调用方（extensions/sessions.ts）会先查 `.lock`
 *   - 硬超时 + 嵌套层数上限（PI_SESSION_ASK_DEPTH），否则 A 问 B、B 问 A 会转圈到爆
 *   - 子进程关扩展（只带 guard），免得记忆注入/门禁/批注在别人会话里乱跑
 */

import { spawn } from "node:child_process";
import { defaultExtensions } from "../subagent/run.ts";
import { envStr } from "../env.ts";

export interface AskSessionOptions {
	/** 对方会话的 jsonl 文件路径 */
	sessionFile: string;
	message: string;
	cwd?: string;
	timeoutMs?: number;
	model?: string;
}

export interface AskSessionResult {
	ok: boolean;
	text: string;
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	error?: string;
}

export const MAX_ASK_DEPTH = 2;
export const DEFAULT_ASK_TIMEOUT_MS = 5 * 60_000;

export function askDepth(): number {
	const value = Number(process.env.PI_SESSION_ASK_DEPTH ?? "0");
	return Number.isFinite(value) ? value : 0;
}

/**
 * 用「当前这个引擎入口」起子进程：同一个引擎、同一个 node。
 * 环境变量 `LYU_SESSION_ASK_BIN` 可覆盖（装成全局命令时指向 lux / pi）。
 */
export function engineInvocation(argv: string[] = process.argv): { command: string; prefixArgs: string[] } {
	const override = envStr("SESSION_ASK_BIN");
	if (override) return { command: override, prefixArgs: [] };
	const entry = argv[1];
	// 只有「真引擎入口」（bin/lux.js 这类 .js/.mjs/.cjs）才拿 node 跑；
	// 开发态被 bun 跑测试时 argv[1] 是 .ts 脚本，不能当引擎入口
	if (entry && /\.(c|m)?js$/.test(entry)) return { command: process.execPath, prefixArgs: [entry] };
	return { command: "pi", prefixArgs: [] };
}

/** 组装参数（不含 command / prefixArgs）。单抽出来是为了能单测、不真起进程。 */
export function buildAskArgs(options: AskSessionOptions): string[] {
	const args = ["--print", "--session", options.sessionFile, "--no-extensions"];
	if (options.model) args.push("--model", options.model);
	for (const extension of defaultExtensions()) args.push("--extension", extension);
	args.push(options.message);
	return args;
}

export async function askSession(options: AskSessionOptions): Promise<AskSessionResult> {
	const started = Date.now();
	if (askDepth() >= MAX_ASK_DEPTH) {
		return {
			ok: false,
			text: "",
			exitCode: null,
			timedOut: false,
			durationMs: 0,
			error: `会话间问答嵌套已到上限 ${MAX_ASK_DEPTH} 层，拒绝继续。请在本会话里直接做。`,
		};
	}

	const timeoutMs = options.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
	const { command, prefixArgs } = engineInvocation();
	const args = [...prefixArgs, ...buildAskArgs(options)];

	return await new Promise<AskSessionResult>((resolve) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: {
				...process.env,
				PI_SESSION_ASK_DEPTH: String(askDepth() + 1),
				// 子进程里不重复注入记忆、不弹批注页
				LYU_MEMORY_MODE: "off",
				LUX_MEMORY_MODE: "off",
				PI_ANNOTATE_DISABLE: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let timedOut = false;

		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		timer.unref?.();

		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});

		child.on("error", (err) => {
			clearTimeout(timer);
			resolve({
				ok: false,
				text: "",
				exitCode: null,
				timedOut,
				durationMs: Date.now() - started,
				error: err.message,
			});
		});

		child.on("close", (code) => {
			clearTimeout(timer);
			const text = stdout.trim();
			resolve({
				ok: code === 0 && !timedOut && text.length > 0,
				text,
				exitCode: code,
				timedOut,
				durationMs: Date.now() - started,
				error: timedOut
					? `超时 ${timeoutMs}ms，已杀掉子进程`
					: code !== 0
						? `退出码 ${code}${stderr ? `：${stderr.trim().slice(0, 300)}` : ""}`
						: undefined,
			});
		});
	});
}
