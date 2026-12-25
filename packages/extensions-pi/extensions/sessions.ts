/**
 * 会话发现 + 会话间对话。
 *
 * 引擎里的 agent 是看不见别的会话的（每个会话一个 jsonl，互不相通）。这里开三个口子：
 *
 *   list_sessions   本机会话清单（id / cwd / 标题 / 最近活动 / 有没有在跑）
 *   read_session    读另一个会话最近几条对话
 *   ask_session     同步问另一个会话一句话（续写它的上下文），把回答拿回来
 *
 * 几个约束（都是有理由的）：
 *   - **不自动注入**：会话清单不进上下文，模型要用才调（省 token；也避免「别人的会话」污染当前对话）
 *   - **被占用的会话不能问**：对方正在另一个进程里跑（有活着的 `.lock`）就拒 —— 引擎没有锁，两个写者会把上下文写岔
 *   - **默认只允许同 cwd**：跨目录要人点头（`ctx.ui.confirm` → ACP/HTTP 会弹审批），
 *     或显式设 `LYU_SESSION_ASK_CROSS_CWD=1`
 *   - **嵌套层数上限**：A 问 B、B 问 A 会转圈，`PI_SESSION_ASK_DEPTH` 到 2 就停
 */

import { resolve } from "node:path";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createServer } from "node:http";
import { Type } from "typebox";
import { askDepth, askSession, MAX_ASK_DEPTH } from "../src/sessions/ask.ts";
import { envStr } from "../src/env.ts";
import { formatMails, sendMail, takePending } from "../src/sessions/mailbox.ts";
import { decideAsk } from "../src/sessions/policy.ts";
import { findLocalSession, listLocalSessions, readRecentMessages, type SessionSummary } from "../src/sessions/scan.ts";

const SHORT_ID = 8;

function shortId(id: string): string {
	return id.slice(0, SHORT_ID);
}

/** 支持 8 位短 id 前缀：exact 找不到就按前缀匹配（不唯一就不猜）。 */
function resolveSession(idOrPrefix: string): { session?: SessionSummary; problem?: string } {
	const query = idOrPrefix.trim();
	if (!query) return { problem: "没给 session_id。" };
	const exact = findLocalSession(query);
	if (exact) return { session: exact };
	if (query.length < 6) return { problem: `找不到会话 ${query}（短 id 至少给 6 位）。` };
	const matches = listLocalSessions().filter((s) => s.sessionId.startsWith(query));
	if (matches.length === 1) return { session: matches[0] };
	if (matches.length === 0) return { problem: `找不到会话 ${query}。` };
	return { problem: `短 id ${query} 匹配到 ${matches.length} 个会话，给长一点。` };
}

function describe(session: SessionSummary, ownCwd: string): string {
	const live = session.lockedBy ? `运行中(pid ${session.lockedBy})` : "空闲";
	const same = resolve(session.cwd || "") === resolve(ownCwd) ? "" : "  [跨目录]";
	const title = session.title ? `  ${session.title}` : "";
	return `${shortId(session.sessionId)}  ${session.updatedAt.slice(0, 16).replace("T", " ")}  ${live.padEnd(8)}  ${session.cwd}${same}${title}`;
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}


/** 传输层（lyu serve / lyu acp）起的引擎：会话的锁归它写，扩展不碰。 */
function runtimeOwnsLock(): boolean {
	return (
		process.env.LYU_SESSION_LOCK_OWNER === "runtime" || process.env.LYU_SESSION_LOCK_OWNER === "runtime"
	);
}

function lockFilePath(sessionFile: string): string {
	return `${sessionFile}.lock`;
}

/** 锁里活着的持有者 pid；没有/陈旧/坏文件 → null。 */
function readLiveLockPid(sessionFile: string): number | null {
	try {
		const parsed = JSON.parse(readFileSync(lockFilePath(sessionFile), "utf-8")) as { pid?: unknown };
		const pid = typeof parsed?.pid === "number" ? parsed.pid : null;
		if (pid === null) return null;
		try {
			process.kill(pid, 0);
			return pid;
		} catch (error) {
			return (error as NodeJS.ErrnoException)?.code === "EPERM" ? pid : null;
		}
	} catch {
		return null;
	}
}

/**
 * 引擎自己持有会话时写锁（带控制口端口）：别的进程就能看出「这个会话有人在写」，
 * 并且知道往哪个端口发消息能立刻进来。
 */
function claimEngineLock(sessionFile: string, sessionId: string, controlPort: number | null): void {
	try {
		const holder = readLiveLockPid(sessionFile);
		if (holder !== null && holder !== process.pid) return; // 别人的锁，不抢
		// 新会话第一次落消息才建目录 —— 不先建，写锁会 ENOENT（被 catch 吞掉，锁就没了）
		mkdirSync(dirname(lockFilePath(sessionFile)), { recursive: true, mode: 0o700 });
		writeFileSync(
			lockFilePath(sessionFile),
			JSON.stringify({
				pid: process.pid,
				sessionId,
				startedAt: new Date().toISOString(),
				source: "engine",
				...(controlPort !== null ? { controlPort } : {}),
			}),
			{ mode: 0o600 },
		);
	} catch {
		/* 锁是保护不是准入，写不进去也照跑 */
	}
}

function releaseEngineLock(sessionFile: string): void {
	try {
		const parsed = JSON.parse(readFileSync(lockFilePath(sessionFile), "utf-8")) as { pid?: unknown };
		if (parsed?.pid !== process.pid) return; // 只删自己那份
		rmSync(lockFilePath(sessionFile), { force: true });
	} catch {
		/* 没文件就算了 */
	}
}

/** 只监听 127.0.0.1 的临时端口：POST /message {text} → 交给回调，立刻进这个会话。 */
function startControlServer(onMessage: (text: string) => void): Promise<{ port: number; close: () => void } | null> {
	return new Promise((resolve) => {
		try {
			const server = createServer((req, res) => {
				if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== "/message") {
					res.writeHead(404).end();
					return;
				}
				let body = "";
				req.on("data", (chunk) => {
					body += String(chunk);
				});
				req.on("end", () => {
					try {
						const parsed = JSON.parse(body || "{}") as { text?: unknown };
						const text = String(parsed?.text ?? "").trim();
						if (!text) {
							res.writeHead(400).end();
							return;
						}
						onMessage(text);
						res.writeHead(202, { "content-type": "application/json" });
						res.end(JSON.stringify({ ok: true }));
					} catch {
						res.writeHead(400).end();
					}
				});
			});
			server.on("error", () => resolve(null));
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				const port = typeof address === "object" && address ? address.port : 0;
				if (!port) {
					resolve(null);
					return;
				}
				resolve({ port, close: () => server.close() });
			});
		} catch {
			resolve(null);
		}
	});
}

export default function sessionsExtension(pi: any) {
	/** 本会话 id / 会话文件（session_start 拿到）与「收到过第几跳的信」（防 A↔B 转圈） */
	const state: { sessionId?: string; sessionFile?: string; hop: number } = { hop: 0 };
	let controlServer: { port: number; close: () => void } | null = null;

	pi.on("session_start", async (_event: any, ctx: any) => {
		try {
			state.sessionId = ctx?.sessionManager?.getSessionId?.();
			state.sessionFile = ctx?.sessionManager?.getSessionFile?.() ?? undefined;
			state.hop = 0;
		} catch {
			/* 拿不到就靠 ctx.sessionManager 现取 */
		}
		try {
			// 传输层起的引擎由它自己写锁（它还要拿这把锁挡第二个写者）—— 扩展别插手
			if (state.sessionFile && state.sessionId && !runtimeOwnsLock()) {
				controlServer = await startControlServer((text) => {
					// 立刻进来：空闲时起一轮，正在跑就插队（steer）
					try {
						pi.sendUserMessage?.(text);
					} catch {
						pi.sendUserMessage?.(text, { deliverAs: "steer" });
					}
				});
				claimEngineLock(state.sessionFile, state.sessionId, controlServer?.port ?? null);
			}
		} catch {
			/* 锁/控制口失败不该影响会话 */
		}
	});

	pi.on("session_shutdown", async () => {
		try {
			controlServer?.close();
			controlServer = null;
			if (state.sessionFile && !runtimeOwnsLock()) releaseEngineLock(state.sessionFile);
		} catch {
			/* ignore */
		}
	});

	// 异步信件：对方醒着的那一轮，把收件箱里的信交给它
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		// 告诉模型会话原文在哪：上下文压缩后只剩摘要，但细节还在会话文件里。
		// 让它用 rg / jq 去查，而不是全盘丢掉；也别整份 read（可能几十 MB）。
		try {
			const sessionFile = ctx?.sessionManager?.getSessionFile?.();
			const options = event?.systemPromptOptions;
			if (sessionFile && options) {
				const hint =
					`\n\n[session transcript] This session's raw transcript (including details dropped by compaction) is at ` +
					`${sessionFile} — one JSON record per line. When you need an earlier detail, search it with rg / jq ` +
					`instead of reading it whole (it can be tens of MB).`;
				options.appendSystemPrompt = `${options.appendSystemPrompt ?? ""}${hint}`;
			}
		} catch {
			/* 提示失败不该影响这一轮 */
		}
		try {
			const ownId = ctx?.sessionManager?.getSessionId?.() ?? state.sessionId;
			if (!ownId) return;
			state.sessionId = ownId;
			const mails = takePending(ownId, 5);
			if (mails.length === 0) return;
			for (const mail of mails) state.hop = Math.max(state.hop, mail.hop);
			const block = formatMails(mails);
			if (!block) return;
			return {
				message: {
					customType: "session-mail",
					content: block,
					display: true,
				},
			};
		} catch {
			/* 邮递失败不要打断这一轮 */
		}
	});

	pi.registerTool({
		name: "list_sessions",
		label: "列本机会话",
		description:
			"列出这台机器上的其他会话（session id / 工作目录 / 标题 / 最近活动时间 / 是否正在运行）。当用户提到「另一个会话」「上次那个窗口」「别的项目里的会话」，或你想确认有没有别的会话在做这件事时用。只看清单不会读内容 —— 要内容用 read_session。",
		promptSnippet: "list_sessions: 列出本机其他会话（用户提到别的会话/窗口时用）",
		parameters: Type.Object({
			cwd: Type.Optional(Type.String({ description: "只看这个目录的会话" })),
			limit: Type.Optional(Type.Number({ description: "最多几条，默认 15，上限 50" })),
			live_only: Type.Optional(Type.Boolean({ description: "只看正在运行的会话" })),
		}),
		async execute(
			_toolCallId: string,
			params: { cwd?: string; limit?: number; live_only?: boolean },
			_signal?: unknown,
			_onUpdate?: unknown,
			ctx?: any,
		) {
			try {
				const ownCwd = String(ctx?.cwd ?? process.cwd());
				const limit = Math.min(Math.max(Math.round(Number(params?.limit ?? 15) || 15), 1), 50);
				let sessions = listLocalSessions({ cwd: params?.cwd, limit: 0 });
				if (params?.live_only) sessions = sessions.filter((s) => s.lockedBy !== undefined);
				const ownId = ctx?.sessionManager?.getSessionId?.();
				if (ownId) sessions = sessions.filter((s) => s.sessionId !== ownId);
				const total = sessions.length;
				sessions = sessions.slice(0, limit);

				if (total === 0) {
					return {
						content: [{ type: "text", text: "没有找到别的会话。" }],
						details: { count: 0 },
					};
				}
				const lines = [
					`本机 ${total} 个其他会话${total > sessions.length ? `（只列最近 ${sessions.length} 个）` : ""}：`,
					...sessions.map((s) => describe(s, ownCwd)),
					"",
					"要看某个会话的内容用 read_session；要问它一句用 ask_session。",
				];
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						count: total,
						sessions: sessions.map((s) => ({
							sessionId: s.sessionId,
							cwd: s.cwd,
							title: s.title ?? null,
							updatedAt: s.updatedAt,
							live: s.lockedBy !== undefined,
						})),
					},
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `列会话出错：${error instanceof Error ? error.message : String(error)}` }],
					isError: true,
				};
			}
		},
	});

	pi.registerTool({
		name: "read_session",
		label: "读另一个会话",
		description:
			"读另一个会话最近的对话（user / assistant 的文字）。用来看「那边聊到哪了」。需要 session_id（先从 list_sessions 拿）。只读，不改对方任何状态。",
		promptSnippet: "read_session: 读另一个会话最近几条对话",
		parameters: Type.Object({
			session_id: Type.String({ description: "会话 id（list_sessions 给的，短 id 也行）" }),
			limit: Type.Optional(Type.Number({ description: "看最后几条，默认 6，上限 20" })),
		}),
		async execute(_toolCallId: string, params: { session_id: string; limit?: number }) {
			try {
				const { session, problem } = resolveSession(String(params?.session_id ?? ""));
				if (!session) {
					return { content: [{ type: "text", text: problem ?? "找不到会话。" }], isError: true };
				}
				const limit = Math.min(Math.max(Math.round(Number(params?.limit ?? 6) || 6), 1), 20);
				const lines = readRecentMessages(session.path, limit);
				const header = [
					`会话 ${shortId(session.sessionId)}`,
					session.title ? `标题：${session.title}` : "",
					`目录：${session.cwd}`,
					`最近活动：${session.updatedAt.slice(0, 19).replace("T", " ")}`,
					session.lockedBy ? `状态：运行中（pid ${session.lockedBy}）` : "状态：空闲",
				]
					.filter(Boolean);
				const body = lines.length
					? lines.map((line) => `${line.role === "user" ? "用户" : "助手"}：${clip(line.text, 600)}`)
					: ["（没有可读的对话内容）"];
				return {
					content: [{ type: "text", text: [...header, "", ...body].join("\n") }],
					details: { sessionId: session.sessionId, count: lines.length },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `读会话出错：${error instanceof Error ? error.message : String(error)}` }],
					isError: true,
				};
			}
		},
	});

	pi.registerTool({
		name: "ask_session",
		label: "问另一个会话",
		description:
			"把一句话发给另一个会话（续写它的上下文，它看得见自己之前聊过什么），等它答完把回答拿回来。同步、会阻塞几十秒。适合：这件事另一个会话更清楚（它做过、它有余上下文），而你不该把它的历史整个读进来。对方的会话正在运行时不能问（会拒）。",
		promptSnippet: "ask_session: 同步问另一个会话一句话并拿回回答",
		parameters: Type.Object({
			session_id: Type.String({ description: "对方的会话 id（list_sessions 给的，短 id 也行）" }),
			message: Type.String({ description: "要问的话。对方看不到当前会话，背景要写清" }),
			timeout_seconds: Type.Optional(
				Type.Number({ description: "最多等多久，默认 300 秒，上限 900" }),
			),
		}),
		async execute(
			_toolCallId: string,
			params: { session_id: string; message: string; timeout_seconds?: number },
			_signal?: unknown,
			_onUpdate?: unknown,
			ctx?: any,
		) {
			try {
				const message = String(params?.message ?? "").trim();
				if (!message) {
					return { content: [{ type: "text", text: "没给要问的话。" }], isError: true };
				}
				const ownId = ctx?.sessionManager?.getSessionId?.();
				const { session, problem } = resolveSession(String(params?.session_id ?? ""));
				if (!session) {
					return { content: [{ type: "text", text: problem ?? "找不到会话。" }], isError: true };
				}
				if (ownId && session.sessionId === ownId) {
					return { content: [{ type: "text", text: "那就是本会话自己 —— 直接想/直接做就行。" }], isError: true };
				}

				const ownCwd = String(ctx?.cwd ?? process.cwd());
				const decision = decideAsk({
					ownSessionId: ownId,
					ownCwd,
					target: session,
					depth: askDepth(),
					maxDepth: MAX_ASK_DEPTH,
					crossCwdAllowed: envStr("SESSION_ASK_CROSS_CWD") === "1",
					pid: process.pid,
				});
				if ("reject" in decision) {
					return { content: [{ type: "text", text: decision.reject }], isError: true };
				}
				if ("needsConfirm" in decision) {
					// 跨目录：要人点头（ACP / HTTP 下这会走审批通道，标题带规则 id 好做「本次会话都允许」）
					const canAsk = ctx?.hasUI && typeof ctx.ui?.confirm === "function";
					if (!canAsk) {
						return {
							content: [
								{
									type: "text",
									text: `${decision.needsConfirm} 默认只允许同目录 —— 要么让用户把 LYU_SESSION_ASK_CROSS_CWD=1（或 PI_SESSION_ASK_CROSS_CWD=1）打开，要么让用户自己问。`,
								},
							],
							isError: true,
						};
					}
					const approved = await ctx.ui.confirm(
						"需要确认（ask-session-cross-cwd）",
						`${decision.needsConfirm}\n\n${clip(message, 300)}`,
					);
					if (!approved) {
						return { content: [{ type: "text", text: "用户拒绝跨目录提问。" }], isError: true };
					}
				}

				const seconds = Math.min(Math.max(Number(params?.timeout_seconds) || 300, 10), 900);
				const result = await askSession({
					sessionFile: session.path,
					message,
					cwd: session.cwd || ownCwd,
					timeoutMs: seconds * 1000,
				});

				const header = [
					`会话 ${shortId(session.sessionId)} ${result.ok ? "已回答" : "没有答上"}`,
					`耗时 ${(result.durationMs / 1000).toFixed(1)}s`,
					result.error ? `错误：${result.error}` : "",
				]
					.filter(Boolean)
					.join(" · ");

				return {
					content: [
						{ type: "text", text: `${header}\n\n${clip(result.text || "（没有输出）", 4000)}` },
					],
					isError: !result.ok,
					details: { sessionId: session.sessionId, durationMs: result.durationMs, ok: result.ok },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `问会话出错：${error instanceof Error ? error.message : String(error)}` }],
					isError: true,
				};
			}
		},
	});

	pi.registerTool({
		name: "send_session_message",
		label: "给另一个会话留言",
		description:
			"把一条消息放进另一个会话的收件箱（**异步**，不等回复）。对方下次醒着（用户给它发消息、或它跑下一轮）时会看到这条消息。要立刻拿到回答就用 ask_session；只是通知/交办就用这个。",
		promptSnippet: "send_session_message: 给另一个会话留言（异步，不等回复）",
		parameters: Type.Object({
			session_id: Type.String({ description: "对方会话 id（list_sessions 给的，短 id 也行）" }),
			message: Type.String({ description: "要留的话；对方看不到当前会话，背景要写清" }),
		}),
		async execute(
			_toolCallId: string,
			params: { session_id: string; message: string },
			_signal?: unknown,
			_onUpdate?: unknown,
			ctx?: any,
		) {
			try {
				const message = String(params?.message ?? "").trim();
				if (!message) {
					return { content: [{ type: "text", text: "没给要留的话。" }], isError: true };
				}
				const ownId = ctx?.sessionManager?.getSessionId?.() ?? state.sessionId;
				const { session, problem } = resolveSession(String(params?.session_id ?? ""));
				if (!session) {
					return { content: [{ type: "text", text: problem ?? "找不到会话。" }], isError: true };
				}
				if (ownId && session.sessionId === ownId) {
					return { content: [{ type: "text", text: "那就是本会话自己 —— 不用留言。" }], isError: true };
				}

				const hop = state.hop + 1;
				if (hop > MAX_ASK_DEPTH) {
					return {
						content: [
							{
								type: "text",
								text: `消息已经转手 ${state.hop} 次（上限 ${MAX_ASK_DEPTH}），再传下去会转圈。请在本会话里直接处理。`,
							},
						],
						isError: true,
					};
				}

				const ownCwd = String(ctx?.cwd ?? process.cwd());
				if (resolve(session.cwd || "") !== resolve(ownCwd) && envStr("SESSION_ASK_CROSS_CWD") !== "1") {
					const canAsk = ctx?.hasUI && typeof ctx.ui?.confirm === "function";
					if (!canAsk) {
						return {
							content: [
								{
									type: "text",
									text: `会话 ${shortId(session.sessionId)} 在另一个目录（${session.cwd}），当前目录是 ${ownCwd}。默认只允许同目录 —— 要么让用户把 LYU_SESSION_ASK_CROSS_CWD=1（或 PI_SESSION_ASK_CROSS_CWD=1）打开，要么让用户自己说。`,
								},
							],
							isError: true,
						};
					}
					const approved = await ctx.ui.confirm(
						"需要确认（send-session-cross-cwd）",
						`要跨目录给会话 ${shortId(session.sessionId)}（${session.cwd}）留言吗？\n\n${clip(message, 300)}`,
					);
					if (!approved) {
						return { content: [{ type: "text", text: "用户拒绝跨目录留言。" }], isError: true };
					}
				}

				const sent = sendMail(session.sessionId, {
					from: ownId ?? "unknown",
					message,
					hop,
				});
				if (!sent.ok) {
					return { content: [{ type: "text", text: `没发出去：${sent.reason}` }], isError: true };
				}
				return {
					content: [
						{
							type: "text",
							text: `已放进会话 ${shortId(session.sessionId)} 的收件箱（异步）。它下次醒着时会看到 —— 现在没有回答。要立刻问就用 ask_session。`,
						},
					],
					details: { sessionId: session.sessionId, mailId: sent.id, hop },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `留言出错：${error instanceof Error ? error.message : String(error)}` }],
					isError: true,
				};
			}
		},
	});

	pi.registerCommand("sessions", {
		description: "列本机会话：/sessions",
		async handler(_args: string, ctx: any) {
			const emit = (text: string): void => {
				const ui = ctx?.ui;
				if (typeof ui?.notify === "function") ui.notify(text);
				else if (typeof ui?.print === "function") ui.print(text);
				else console.log(text);
			};
			try {
				const ownCwd = String(ctx?.cwd ?? process.cwd());
				const ownId = ctx?.sessionManager?.getSessionId?.();
				const sessions = listLocalSessions().filter((s) => s.sessionId !== ownId);
				if (sessions.length === 0) {
					emit("没有找到别的会话。");
					return;
				}
				emit(
					[`本机 ${sessions.length} 个其他会话：`, ...sessions.slice(0, 20).map((s) => describe(s, ownCwd))].join(
						"\n",
					),
				);
			} catch (error) {
				emit(`列会话出错：${error instanceof Error ? error.message : String(error)}`);
			}
		},
	});
}
