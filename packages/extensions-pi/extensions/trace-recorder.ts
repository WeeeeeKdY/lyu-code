/**
 * Trace 记录器：**一个 session 一条 trace**，内容是这条 session 的完整会话文件。
 *
 * 为什么整包复制而不是「提炼成 span」：
 * 会话文件里每一步本来就带了 trace 需要的东西 —— assistant 消息有 `durationMs` /
 * `usage`（token + 成本）/ `model` / `responseId` / `stopReason`，工具结果有
 * `toolCallId` / `durationMs` / `isError`，每条 entry 还有 `id` + `parentId`。
 * 提炼成 span 反而会丢信息（工具参数、工具输出、上下文注入）。
 * 所以这里：**原文件逐字节复制**，另外生成一份 `trace.json` 索引，让消费方不用自己解析。
 *
 * 落盘位置：`<agentDir>/traces/<YYYY-MM-DD>/<sessionId>/`
 *   session.jsonl   引擎会话文件的完整副本（含全部工具调用）
 *   trace.json      manifest + 步骤索引
 *   spans.jsonl     留给模型层 span（见 src/trace/telemetry.ts，尚未接进 core）
 *
 * 上传：只有设了 `LYU_TRACE_ENDPOINT` 才发（默认只落本地）。
 * 上传体是一路 NDJSON：第一行是 `{"type":"trace"}` 的 manifest，其后是会话原文逐行追加，
 * 所以服务端既能拿到索引，也能拿到逐字节一致的原始记录。
 *
 * 失败一律不打断会话，但**每类失败只提醒一次** —— 静默降级等于没有。
 */

import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { agentDir } from "../src/agent-dir.ts";

interface TraceUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

interface TraceStep {
	kind: "assistant" | "tool" | "result";
	/** 该步骤在会话文件里的 entry id。 */
	entryId: string;
	/** 墙钟毫秒。 */
	at: number;
	durationMs?: number;
	tool?: string;
	callId?: string;
	isError?: boolean;
	stopReason?: string;
	chars?: number;
}

interface TraceManifest {
	type: "trace";
	traceId: string;
	sessionId: string;
	cwd: string;
	sessionFile: string;
	provider?: string;
	model?: string;
	startedAt?: string;
	updatedAt: string;
	entries: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	toolErrors: number;
	usage: TraceUsage;
	modelMs: number;
	toolMs: number;
	wallMs?: number;
	/** 读过的 skill 文件（从 read 工具调用里认出来）。 */
	skills: string[];
	byTool: Record<string, { calls: number; errors: number; ms: number }>;
	steps: TraceStep[];
}

const TRACE_ROOT_ENV = ["LYU_TRACE_DIR", "PI_TRACE_DIR"];
const ENDPOINT_ENV = ["LYU_TRACE_ENDPOINT", "PI_TRACE_ENDPOINT"];
const TOKEN_ENV = ["LYU_TRACE_TOKEN", "PI_TRACE_TOKEN"];
const DISABLE_ENV = ["LYU_TRACE", "PI_TRACE"];

function firstEnv(keys: string[]): string | undefined {
	for (const key of keys) {
		const value = process.env[key];
		if (value && value.trim()) return value.trim();
	}
	return undefined;
}

function isDisabled(): boolean {
	const flag = firstEnv(DISABLE_ENV);
	if (flag === undefined) return false;
	return ["0", "false", "no", "off"].includes(flag.toLowerCase());
}

function traceRoot(): string {
	const override = firstEnv(TRACE_ROOT_ENV);
	return override ?? join(agentDir(), "traces");
}

/**
 * trace 目录的日期，取**会话文件名里的启动时间**（`<ISO>_<id>.jsonl`）。
 *
 * 不能用「今天」：跨天续聊时同一个 session 会被写到不同日期目录里，
 * 同一个 sessionId 就散成好几份，看起来像两条 trace。
 */
function sessionDay(sessionFile: string): string {
	const match = basename(sessionFile).match(/^(\d{4}-\d{2}-\d{2})T/);
	if (match) return match[1];
	return new Date().toISOString().slice(0, 10);
}

/** 从会话条目里认出「读了哪个 skill」：引擎的 skill 正文是通过 read 工具读进来的。 */
function skillFromRead(args: any): string | null {
	const path = typeof args?.path === "string" ? args.path : undefined;
	if (!path) return null;
	const match = path.match(/skills\/([^/]+)\/SKILL\.md$/);
	return match ? match[1] : null;
}

/** 参数/输出的大小：字符串取长度，对象取 JSON 序列化长度。 */
function sizeOf(value: unknown): number {
	if (value === null || value === undefined) return 0;
	if (typeof value === "string") return value.length;
	try {
		return JSON.stringify(value).length;
	} catch {
		return 0;
	}
}

function textLength(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const block of content) {
		if (typeof block === "string") total += block.length;
		else if (block && typeof block === "object" && typeof (block as any).text === "string") {
			total += (block as any).text.length;
		}
	}
	return total;
}

/**
 * 从会话条目算出 manifest。
 *
 * 只用会话文件里已有的字段，不猜：`durationMs` 缺失就当没有，不拿时间戳硬减
 * （时间戳是 entry 落盘时间，不等于执行时长）。
 */
function buildManifest(sessionId: string, cwd: string, sessionFile: string, raw: string): TraceManifest {
	const lines = raw.split("\n").filter((line) => line.trim().length > 0);
	const usage: TraceUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	const steps: TraceStep[] = [];
	const skills = new Set<string>();
	const byTool: Record<string, { calls: number; errors: number; ms: number }> = {};

	let provider: string | undefined;
	let model: string | undefined;
	let startedAt: string | undefined;
	let assistantMessages = 0;
	let toolCalls = 0;
	let toolResults = 0;
	let toolErrors = 0;
	let modelMs = 0;
	let toolMs = 0;

	for (const line of lines) {
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // 会话文件正在被追写，最后一行可能是半截
		}

		if (entry?.type === "session") {
			startedAt = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
			continue;
		}

		const message = entry?.message;
		if (!message || typeof message !== "object") continue;
		const at = Number.isFinite(Date.parse(entry.timestamp)) ? Date.parse(entry.timestamp) : 0;

		if (message.role === "assistant") {
			assistantMessages += 1;
			if (typeof message.provider === "string") provider = message.provider;
			if (typeof message.model === "string") model = message.model;
			const messageUsage = message.usage;
			if (messageUsage && typeof messageUsage === "object") {
				usage.input += Number(messageUsage.input ?? 0);
				usage.output += Number(messageUsage.output ?? 0);
				usage.cacheRead += Number(messageUsage.cacheRead ?? 0);
				usage.cacheWrite += Number(messageUsage.cacheWrite ?? 0);
				usage.cost += Number(messageUsage.cost?.total ?? 0);
			}
			const durationMs = Number(message.durationMs ?? 0);
			if (Number.isFinite(durationMs) && durationMs > 0) modelMs += durationMs;

			steps.push({
				kind: "assistant",
				entryId: String(entry.id ?? ""),
				at,
				durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : undefined,
				stopReason: typeof message.stopReason === "string" ? message.stopReason : undefined,
				chars: textLength(message.content),
			});

			// 工具调用写在发起它的那条 assistant 之后：读 trace 时顺序才是因果顺序。
			for (const block of message.content ?? []) {
				if (!block || block.type !== "toolCall") continue;
				toolCalls += 1;
				const name = String(block.name ?? "unknown");
				const bucket = (byTool[name] ??= { calls: 0, errors: 0, ms: 0 });
				bucket.calls += 1;
				const skill = name === "read" ? skillFromRead(block.arguments) : null;
				if (skill) skills.add(skill);
				steps.push({
					kind: "tool",
					entryId: String(entry.id ?? ""),
					at,
					tool: name,
					callId: typeof block.id === "string" ? block.id : undefined,
					chars: sizeOf(block.arguments),
				});
			}
			continue;
		}

		if (message.role === "toolResult") {
			toolResults += 1;
			const name = String(message.toolName ?? "unknown");
			const bucket = (byTool[name] ??= { calls: 0, errors: 0, ms: 0 });
			const durationMs = Number(message.durationMs ?? 0);
			const isError = message.isError === true;
			if (isError) {
				toolErrors += 1;
				bucket.errors += 1;
			}
			if (Number.isFinite(durationMs) && durationMs > 0) {
				toolMs += durationMs;
				bucket.ms += durationMs;
			}
			steps.push({
				kind: "result",
				entryId: String(entry.id ?? ""),
				at,
				tool: name,
				callId: typeof message.toolCallId === "string" ? message.toolCallId : undefined,
				isError,
				durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : undefined,
				chars: textLength(message.content),
			});
		}
	}

	// 墙钟：entry 的 timestamp 是**落盘时刻**（约等于该步结束），
	// 所以起点不能直接用第一条 entry 的时间，必须减掉它自己的耗时，
	// 否则会算出「模型耗时 > 墙钟」这种自相矛盾的数。
	let firstStart = 0;
	let lastEnd = 0;
	for (const step of steps) {
		if (step.at <= 0) continue;
		const start = step.kind === "assistant" ? step.at - (step.durationMs ?? 0) : step.at;
		if (firstStart === 0 || start < firstStart) firstStart = start;
		if (step.at > lastEnd) lastEnd = step.at;
	}

	return {
		type: "trace",
		traceId: sessionId,
		sessionId,
		cwd,
		sessionFile,
		...(provider ? { provider } : {}),
		...(model ? { model } : {}),
		...(startedAt ? { startedAt } : {}),
		updatedAt: new Date().toISOString(),
		entries: lines.length,
		assistantMessages,
		toolCalls,
		toolResults,
		toolErrors,
		usage,
		modelMs: Math.round(modelMs),
		toolMs: Math.round(toolMs),
		...(firstStart > 0 && lastEnd >= firstStart ? { wallMs: lastEnd - firstStart } : {}),
		skills: [...skills].sort(),
		byTool,
		steps,
	};
}

export default function traceRecorder(pi: any) {
	if (isDisabled()) {
		return;
	}

	const warned = new Set<string>();
	/** 上一次上传内容的指纹：内容没变就不重复传（两个落盘时机都会各触发一次）。 */
	let uploadedDigest: string | null = null;
	/** 上一次成功落盘时的源文件指纹（size:mtime）：没变就整个跳过。 */
	let lastFlushKey: string | null = null;

	const warnOnce = (key: string, message: string, ctx: any): void => {
		if (warned.has(key)) return;
		warned.add(key);
		try {
			ctx?.ui?.notify?.(message, "warning");
		} catch {
			/* UI 不可用时至少留在 stderr */
			console.warn(message);
		}
	};

	function sessionIdentity(ctx: any): { sessionId: string; cwd: string; sessionFile: string } | null {
		const manager = ctx?.sessionManager;
		if (!manager) return null;
		const id = typeof manager.getSessionId === "function" ? manager.getSessionId() : null;
		const file = typeof manager.getSessionFile === "function" ? manager.getSessionFile() : null;
		if (!id || !file) return null;
		const cwd = typeof manager.getCwd === "function" ? manager.getCwd() : process.cwd();
		return { sessionId: String(id), cwd: String(cwd), sessionFile: String(file) };
	}

	/** 上传：一路 NDJSON，首行 manifest，其后是会话原文。 */
	async function upload(endpoint: string, manifest: TraceManifest, raw: string, ctx: any): Promise<void> {
		const digest = createHash("sha256").update(raw).digest("hex");
		if (digest === uploadedDigest) return;
		const token = firstEnv(TOKEN_ENV);
		try {
			const response = await fetch(endpoint, {
				method: "POST",
				headers: {
					"content-type": "application/x-ndjson",
					"x-lyu-trace-id": manifest.traceId,
					"x-lyu-session-id": manifest.sessionId,
					...(token ? { authorization: `Bearer ${token}` } : {}),
				},
				body: `${JSON.stringify(manifest)}\n${raw}`,
			});
			if (!response.ok) {
				warnOnce("upload-status", `trace 上传失败：HTTP ${response.status}（记录仍在本地）`, ctx);
			} else {
				uploadedDigest = digest;
				warned.delete("upload-status");
			}
		} catch (error) {
			warnOnce(
				"upload-network",
				`trace 上传失败：${error instanceof Error ? error.message : String(error)}（记录仍在本地）`,
				ctx,
			);
		}
	}

	async function flush(ctx: any, reason: string): Promise<TraceManifest | null> {
		const identity = sessionIdentity(ctx);
		if (!identity) return null;
		try {
			// 会话文件可能还没落盘（首个回合极早期），这时跳过而不是报错。
			const info = await stat(identity.sessionFile).catch(() => null);
			if (!info || info.size === 0) return null;

			// 源文件没变就不重来一遍：长会话里每回合整包复制是纯浪费，
			// 而且会盖掉上次已经算好的 manifest。
			const flushKey = `${info.size}:${info.mtimeMs}`;
			if (flushKey === lastFlushKey && reason !== "on_demand") return null;

			const dir = join(traceRoot(), sessionDay(identity.sessionFile), identity.sessionId);
			await mkdir(dir, { recursive: true });

			// 整包复制：这是「一条 trace 包含整个 session」的实现。
			const target = join(dir, "session.jsonl");
			await copyFile(identity.sessionFile, target);

			const raw = await readFile(target, "utf-8");
			const manifest = buildManifest(identity.sessionId, identity.cwd, identity.sessionFile, raw);
			const manifestWithReason = { ...manifest, flushedBy: reason };
			await writeFile(join(dir, "trace.json"), `${JSON.stringify(manifestWithReason, null, 2)}\n`, {
				mode: 0o600,
			});

			lastFlushKey = flushKey;

			const endpoint = firstEnv(ENDPOINT_ENV);
			if (endpoint) {
				await upload(endpoint, manifestWithReason, raw, ctx);
			}
			return manifest;
		} catch (error) {
			warnOnce(
				"flush",
				`trace 落盘失败：${error instanceof Error ? error.message : String(error)}`,
				ctx,
			);
			return null;
		}
	}

	// 会话一开始就把落盘指纹清零：新会话可能复用同一个上下文对象。
	pi.on("session_start", async () => {
		lastFlushKey = null;
		uploadedDigest = null;
	});

	// 回合结束落一次：崩溃最多丢最后一个回合，但不会丢整条 trace。
	pi.on("agent_settled", async (_event: any, ctx: any) => {
		await flush(ctx, "agent_settled");
	});

	// 正常退出再落一次，保证尾巴。
	pi.on("session_shutdown", async (_event: any, ctx: any) => {
		await flush(ctx, "session_shutdown");
	});

	pi.registerCommand("trace", {
		description: "Trace：/trace 看本次会话，/trace upload 立即上传，/trace path 只看路径",
		async handler(args: string, ctx: any) {
			const emit = (text: string): void => {
				const ui = ctx?.ui;
				if (typeof ui?.notify === "function") ui.notify(text);
				else if (typeof ui?.print === "function") ui.print(text);
				else console.log(text);
			};

			const sub = String(args ?? "").trim();
			const identity = sessionIdentity(ctx);
			const root = traceRoot();

			if (sub === "upload") {
				const endpoint = firstEnv(ENDPOINT_ENV);
				if (!endpoint) {
					emit("没有配置上传地址。设 LYU_TRACE_ENDPOINT 后再试（目前只落本地）。");
					return;
				}
				const manifest = await flush(ctx, "manual");
				emit(manifest ? `已上传 trace（${manifest.entries} 条 entry）。` : "这次没拿到会话文件，先跑一个回合。");
				return;
			}

			if (!identity) {
				emit(`trace 目录：${root}\n（当前上下文拿不到会话信息）`);
				return;
			}

			const dir = join(root, sessionDay(identity.sessionFile), identity.sessionId);
			const manifestPath = join(dir, "trace.json");
			if (sub === "path") {
				emit(dir);
				return;
			}

			let manifest: TraceManifest | null = null;
			try {
				manifest = JSON.parse(await readFile(manifestPath, "utf-8")) as TraceManifest;
			} catch {
				manifest = await flush(ctx, "on_demand");
			}
			if (!manifest) {
				emit(`trace 目录：${root}\n还没有落盘记录 —— 先跑一个回合，或者会话文件还没生成。`);
				return;
			}

			const toolLines = Object.entries(manifest.byTool)
				.sort((a, b) => b[1].calls - a[1].calls)
				.map(([name, stats]) => `  ${name}: ${stats.calls} 次${stats.errors > 0 ? `（${stats.errors} 错）` : ""}${stats.ms > 0 ? ` · ${stats.ms}ms` : ""}`);
			const costText =
				manifest.usage.cost > 0
					? `$${manifest.usage.cost.toFixed(4)}`
					: manifest.usage.input + manifest.usage.output > 0
						? "$0（模型未配价格，token 数可信）"
						: "$0";
			emit(
				[
					`trace ${manifest.sessionId}`,
					`  ${dir}`,
					`  ${manifest.entries} 条 entry · ${manifest.assistantMessages} 轮 · ${manifest.toolCalls} 次工具调用（${manifest.toolErrors} 错）`,
					`  模型 ${manifest.modelMs}ms · 工具 ${manifest.toolMs}ms · 墙钟 ${manifest.wallMs ?? "-"}ms`,
					`  token in ${manifest.usage.input} / out ${manifest.usage.output} / cache r${manifest.usage.cacheRead} w${manifest.usage.cacheWrite} · ${costText}`,
					manifest.skills.length > 0 ? `  读过的 skill：${manifest.skills.join(", ")}` : "  读过的 skill：无",
					toolLines.length > 0 ? "  工具明细：" : "  工具明细：无",
					...toolLines,
				].join("\n"),
			);
		},
	});
}
