/**
 * SessionRuntime —— ACP 和 HTTP/SSE 共用的那一层。
 *
 * 一个 session 一条写者链：**同一 session 的 prompt 串行执行**。
 * 为什么必须串行：引擎的会话文件是 append-only 的树，同一时刻两个 prompt 并发写会把
 * 上下文写岔（paseo 那边也是这么约束的：一个持久化 thread 只能有一个写者）。
 * 后面来了就在队列里等，不并发。
 *
 * 对外只发**标准事件**（和 ACP 无关，两个传输层都消费它）：
 *   text_delta        { text }                        kind=agent.message
 *   thinking_delta    { text }                        kind=agent.thinking
 *   tool_start        { id, name, args }              kind=agent.tool_use
 *   tool_end          { id, name, isError, durationMs, output }  kind=agent.tool_result
 *   permission_request{ requestId, title, message }   kind=user.tool_confirmation
 *   permission_result { requestId, confirmed, timedOut }  kind=user.tool_confirmation_result
 *   turn_start        { spanId }                      kind=span.start
 *   turn_done         { stopReason, stop_reason, spanId }  kind=span.end
 *   session_status    { status, stop_reason? }        kind=session.status
 *   stderr            { text }（调试用）              kind=runtime.log
 *
 * 每条事件都额外带 `kind`（对外的 `{domain}.{action}` 规范名，见 event-schema.js）
 * 和 `processed_at`（runtime 处理它的时刻）。`type` 保持原样 —— 老消费者不用改。
 *
 * 会话状态机（session.status 的 status）：idle → running → idle / completed / failed。
 * 以前只有一个内部的 `busy` 布尔，外部根本看不出「这个会话现在是跑着还是闲着」。
 *
 * 权限：引擎在 rpc 模式下 `ctx.hasUI` 为真，guard 的 ask 级操作会调 `ctx.ui.confirm` →
 * 发一条 `extension_ui_request`（method=confirm）然后**等回话**。等不到就永远挂着，
 * 所以这里必须有人回 `extension_ui_response`：传输层调 `respondPermission()`，
 * 超时没人回就按拒绝回（LYU_PERMISSION_TIMEOUT_MS，默认 120s）。
 */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { RpcClient } from "./rpc-client.js";
import { claimSessionLock, releaseSessionLock, SessionBusyError } from "./session-lock.js";
import {
	SESSION_STATUS,
	decorateEvent,
	nextSessionStatus,
	sessionStatusEvent,
} from "./event-schema.js";

/** 审批没人回话就等这么久，然后按拒绝回（别让引擎无限挂着）。 */
const PERMISSION_TIMEOUT_MS = Number(process.env.LYU_PERMISSION_TIMEOUT_MS ?? 120_000);

/** 从 confirm 的标题里取规则 id（`需要确认（write-outside）`）。取不到就是 null。 */
function permissionRule(title) {
	const match = /[（(]([a-z0-9][a-z0-9-]*)[）)]\s*$/.exec(String(title ?? ""));
	return match ? match[1] : null;
}

/** 引擎事件 → 标准事件。不认识的原样丢掉（不过量转发）。 */
function normalizeEngineEvent(record) {
	switch (record.type) {
		case "message_update": {
			const inner = record.assistantMessageEvent;
			if (!inner) return null;
			if (inner.type === "text_delta" && typeof inner.delta === "string") {
				return { type: "text_delta", text: inner.delta };
			}
			if (inner.type === "thinking_delta" && typeof inner.delta === "string") {
				return { type: "thinking_delta", text: inner.delta };
			}
			return null;
		}
		case "tool_execution_start":
			return {
				type: "tool_start",
				id: String(record.toolCallId ?? ""),
				name: String(record.toolName ?? ""),
				args: record.args ?? null,
			};
		case "tool_execution_end":
			return {
				type: "tool_end",
				id: String(record.toolCallId ?? ""),
				name: String(record.toolName ?? ""),
				isError: record.isError === true,
				durationMs: record.durationMs,
				output: record.result ?? null,
			};
		case "extension_ui_request": {
			// 扩展（guard 等）向 UI 要输入。只有 confirm 是「要审批」的。
			const requestId = String(record.id ?? "");
			if (record.method === "confirm") {
				const title = record.title ?? "需要确认";
				return {
					type: "permission_request",
					requestId,
					title,
					message: record.message ?? "",
					// guard 把规则 id 写在标题里（`需要确认（write-outside）`）——
					// 会话级授权靠它对上「同一条规则」
					rule: permissionRule(title),
					raw: record,
				};
			}
			if (record.method === "select" || record.method === "input" || record.method === "editor") {
				// 这几种要回话，但我们这边没法呈现 —— 回 cancelled，别让扩展干等。
				return { type: "ui_unsupported", requestId, method: record.method };
			}
			// notify / setStatus / setWidget / setTitle / set_editor_text：不需要回话，丢掉。
			return null;
		}
		case "agent_settled":
			return { type: "turn_done", stopReason: record.aborted ? "cancelled" : "end_turn" };
		default:
			return null;
	}
}

export class SessionRuntime extends EventEmitter {
	/**
	 * @param {object} options
	 * @param {string} options.entry 引擎入口（`bin/lyu.js`）
	 * @param {string[]} [options.baseArgs] 每个 session 都带的引擎参数
	 */
	constructor({ entry, baseArgs = [] }) {
		super();
		this.entry = entry;
		this.baseArgs = baseArgs;
		/** @type {Map<string, Session>} */
		this.sessions = new Map();
	}

	/** 发一条对外事件：统一盖 `sessionId` / `kind` / `processed_at`。 */
	#emit(session, event) {
		this.emit("event", decorateEvent(event, session.id));
	}

	/**
	 * 会话状态转移 + 发一条 `session.status`。
	 *
	 * 状态没变就不发（`force` 除外，创建时用它打一个初始快照）——
	 * 高频事件里刷重复状态只会逼消费者去写去重代码。
	 */
	#setStatus(session, next, detail = {}) {
		const status = nextSessionStatus(session.status, next);
		if (status === session.status && !detail.force) return status;
		session.status = status;
		this.#emit(session, sessionStatusEvent(status, detail));
		return status;
	}

	/**
	 * 开一个 session（= 起一个 `lyu --mode rpc` 子进程）。
	 *
	 * **幂等对齐**：起完之后问一句 `get_state`，把引擎自己的 sessionId 拿过来当我们的 id。
	 * 为什么：`session/list` 列的是磁盘上会话文件的 id（引擎的），`session/load` 也要按它对上；
	 * 我们自己编一个 UUID 就和磁盘对不上了。引擎没起来/没回 sessionId 时保留临时 id。
	 *
	 * @param {{ cwd: string, model?: string, sessionPath?: string, extraArgs?: string[] }} options
	 *   sessionPath：要接管的旧会话文件（`session/load` 用）
	 */
	async createSession({ cwd, model, sessionPath, extraArgs = [] }) {
		const provisional = randomUUID();
		const args = [
			...this.baseArgs,
			...(sessionPath ? ["--session", sessionPath] : []),
			...(model ? ["--model", model] : []),
			...extraArgs,
		];
		// 告诉引擎：这把会话锁由 runtime 写（serve/acp 的 SessionRuntime 有自己的锁 + 单写者队列），
		// 引擎里的 sessions 扩展看到这个就不再自己写锁/开控制口了
		const client = new RpcClient({
			entry: this.entry,
			args,
			cwd,
			env: { LYU_SESSION_LOCK_OWNER: "runtime" },
		});

		const session = {
			/** 先给临时 id；拿到 get_state 的 sessionId 后会被换掉 */
			id: provisional,
			cwd,
			client,
			/** 单写者链：下一个 prompt 等上一个结束 */
			chain: Promise.resolve(),
			busy: false,
			/** 对外状态机的当前值（idle / running / completed / failed） */
			status: SESSION_STATUS.IDLE,
			/** 当前 turn 的 span id（span.start / span.end 靠它对上） */
			spanId: null,
			/** 同一次 turn 里等待 turn_done 的回调 */
			onSettled: null,
			/** 还没回话的审批：requestId → { timer, rule } */
			pendingPermissions: new Map(),
			/** 本次会话已经放行过的规则 id（allow_always） */
			allowedRules: new Set(),
		};

		client.on("event", (record) => {
			const event = normalizeEngineEvent(record);
			if (!event) return;

			if (event.type === "permission_request") {
				// 这条规则本次会话已经放行过了：不打扰用户，直接回「同意」
				if (event.rule && session.allowedRules.has(event.rule)) {
					if (!client.closed) {
						client.notify("extension_ui_response", { id: event.requestId, confirmed: true });
					}
					this.#emit(session, {
						type: "permission_result",
						requestId: event.requestId,
						confirmed: true,
						timedOut: false,
						auto: true,
						rule: event.rule,
					});
					return;
				}
				// 先登记再发事件：消费者拿到事件就可以立刻回话。
				const timer = setTimeout(() => {
					this.#answerPermission(session, event.requestId, false, true);
				}, PERMISSION_TIMEOUT_MS);
				timer.unref?.();
				session.pendingPermissions.set(event.requestId, { timer, rule: event.rule });
			} else if (event.type === "ui_unsupported") {
				client.notify("extension_ui_response", { id: event.requestId, cancelled: true });
				return;
			}

			if (event.type === "turn_done") {
				const settle = session.onSettled;
				session.onSettled = null;
				session.busy = false;
				// 对外统一成 snake_case（对外契约），camelCase 留着给现有消费者
				event.stop_reason = event.stopReason;
				if (session.spanId) event.spanId = session.spanId;
				settle?.(event.stopReason);
			}
			this.#emit(session, event);
			if (event.type === "turn_done") {
				this.#setStatus(session, SESSION_STATUS.IDLE, { stopReason: event.stopReason });
			}
		});
		client.on("stderr", (text) => this.#emit(session, { type: "stderr", text }));
		client.on("exit", ({ code, signal }) => {
			releaseSessionLock(session.sessionFile);
			for (const { timer } of session.pendingPermissions.values()) clearTimeout(timer);
			session.pendingPermissions.clear();
			const settle = session.onSettled;
			session.onSettled = null;
			settle?.(signal ? "cancelled" : "end_turn");
			this.sessions.delete(session.id);
			const stopReason = signal ? "cancelled" : "end_turn";
			this.#emit(session, {
				type: "turn_done",
				stopReason,
				stop_reason: stopReason,
				...(session.spanId ? { spanId: session.spanId } : {}),
			});
			// 进程收摊：正常退出算 completed，被打死/非 0 算 failed
			this.#setStatus(session, code === 0 ? SESSION_STATUS.COMPLETED : SESSION_STATUS.FAILED, {
				reason: signal ? `signal:${signal}` : `exit:${code}`,
			});
			this.emit("exit", { sessionId: session.id, code, signal });
		});

		this.sessions.set(session.id, session);

		// 把引擎自己的 sessionId 拿过来当我们的 id（与磁盘上的会话、session/list 对得上）
		// 给超时：引擎卡死/起不来时别把 session/new 一起拖死
		try {
			const state = await client.request("get_state", {}, { timeoutMs: 15_000 });
			const engineId = typeof state?.sessionId === "string" ? state.sessionId : "";
			if (engineId && engineId !== session.id) {
				this.sessions.delete(session.id);
				session.id = engineId;
				this.sessions.set(session.id, session);
			}
			session.sessionFile = typeof state?.sessionFile === "string" ? state.sessionFile : undefined;
			session.title = typeof state?.sessionName === "string" ? state.sessionName : undefined;
		} catch {
			// 引擎没回 get_state（假引擎/启动失败）：保留临时 id，不影响后续
		}

		// 会话占用声明：别的进程占着就不许开（引擎没有锁，这一层只能我们挡）
		if (session.sessionFile) {
			const claimed = claimSessionLock(
				session.sessionFile,
				{ sessionId: session.id, cwd },
				{ allowPids: [session.client.child?.pid].filter((pid) => typeof pid === "number") },
			);
			if (!claimed.ok) {
				this.sessions.delete(session.id);
				session.client.close();
				throw new SessionBusyError(session.sessionFile, claimed.owner);
			}
		}

		// 初始快照：订阅者不用等第一个事件就知道「现在是 idle」
		this.#setStatus(session, SESSION_STATUS.IDLE, { reason: "created", force: true });

		return { sessionId: session.id, cwd, sessionFile: session.sessionFile };
	}

	/** 这个会话当前状态（不在本进程里跑的会话返回 null）。 */
	sessionStatus(sessionId) {
		const session = this.sessions.get(sessionId);
		return session ? session.status : null;
	}

	/** 这个会话是不是正在本进程里跑着。 */
	hasSession(sessionId) {
		return this.sessions.has(sessionId);
	}

	/**
	 * 给正在跑的会话改名（引擎的 `set_session_name`，它会写 `session_info` 条目）。
	 * 不在跑的会话要改名 —— 走 session-store 的 appendSessionInfo。
	 */
	async setSessionName(sessionId, title) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		await session.client.request("set_session_name", { name: title });
		return true;
	}

	/**
	 * 这个会话能用的模型 + 当前那个。
	 *
	 * ACP 的 `session/new` 要在返回里带 `models`（`availableModels` / `currentModelId`），
	 * 客户端（桌面端）的模型选择器才有选项 —— 不带就是「Models: 0」。
	 * 引擎两句话就能答：`get_available_models` 给全量、`get_state` 给当前。
	 */
	async models(sessionId) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		const [data, state] = await Promise.all([
			session.client.request("get_available_models", {}, { timeoutMs: 15_000 }),
			// 拿不到当前模型不影响列表 —— 客户端会用第一条当默认
			session.client.request("get_state", {}, { timeoutMs: 15_000 }).catch(() => null),
		]);
		return {
			models: Array.isArray(data?.models) ? data.models : [],
			current: state?.model ?? null,
		};
	}

	/**
	 * 换模型。引擎的 `set_model` 要 provider + modelId 两个参数（不是 "provider/id" 一个）。
	 */
	async setModel(sessionId, provider, modelId) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		const data = await session.client.request("set_model", { provider, modelId }, { timeoutMs: 15_000 });
		return data ?? null;
	}

	/** 读历史消息（`session/load` 重放用）。 */
	async messages(sessionId) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error(`没有这个会话：${sessionId}`);
		const data = await session.client.request("get_messages", {});
		return Array.isArray(data?.messages) ? data.messages : [];
	}

	/**
	 * 发一个 prompt。**排队**：同一 session 串行。
	 * @returns {Promise<string>} stopReason（"end_turn" | "cancelled"）
	 */
	prompt(sessionId, text) {
		const session = this.sessions.get(sessionId);
		if (!session) return Promise.reject(new Error(`没有这个会话：${sessionId}`));

		const run = async () => {
			session.busy = true;
			// 一个 turn 一个 span：以前对外只有 turn_done（＝只有 span.end），
			// 外部消费者没法算这一轮花了多久、也没法和 tool_use/message 对上号。
			session.spanId = randomUUID();
			this.#setStatus(session, SESSION_STATUS.RUNNING);
			this.#emit(session, { type: "turn_start", spanId: session.spanId });
			const settled = new Promise((resolve) => {
				session.onSettled = resolve;
			});
			try {
				await session.client.request("prompt", { message: text });
			} catch (error) {
				session.onSettled = null;
				session.busy = false;
				this.#setStatus(session, SESSION_STATUS.FAILED, {
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
			return settled;
		};

		// 把这一步接到链尾：前面的跑完才轮到它
		const result = session.chain.then(run, run);
		session.chain = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	/** 中止当前 turn（ACP 的 session/cancel）。 */
	async cancel(sessionId) {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		try {
			await session.client.request("abort", {});
		} catch {
			// 引擎已经在收尾时 abort 会失败，忽略——settled 会照常到
		}
	}

	/**
	 * 回答一条审批（两个传输层都调它）。
	 * `always: true` 表示「本次会话都允许」：记住这条规则，之后同规则的请求直接放行。
	 * @returns {boolean} 是否真有一条待审批（重复回答/超时后再答返回 false）
	 */
	respondPermission(sessionId, requestId, confirmed, { always = false } = {}) {
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		const pending = session.pendingPermissions.get(requestId);
		const handled = this.#answerPermission(session, requestId, confirmed === true, false);
		if (handled && confirmed === true && always && pending?.rule) {
			session.allowedRules.add(pending.rule);
		}
		return handled;
	}

	#answerPermission(session, requestId, confirmed, timedOut) {
		const pending = session.pendingPermissions.get(requestId);
		if (!pending) return false;
		clearTimeout(pending.timer);
		session.pendingPermissions.delete(requestId);
		if (!session.client.closed) {
			session.client.notify("extension_ui_response", { id: requestId, confirmed });
		}
		this.#emit(session, {
			type: "permission_result",
			requestId,
			confirmed,
			timedOut,
			...(pending.rule ? { rule: pending.rule } : {}),
		});
		return true;
	}

	disposeSession(sessionId) {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		for (const { timer } of session.pendingPermissions.values()) clearTimeout(timer);
		session.pendingPermissions.clear();
		this.sessions.delete(sessionId);
		releaseSessionLock(session.sessionFile);
		session.client.close();
	}

	/**
	 * 停会话并等引擎进程真的退出。
	 * 删除会话文件前必须等 —— 引擎收到 SIGTERM 还会写几条收尾条目，
	 * 不先删就先删了会被它重新写出一个文件来。
	 */
	async disposeSessionAndWait(sessionId, timeoutMs = 2_000) {
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		const exited = new Promise((resolve) => {
			const timer = setTimeout(resolve, timeoutMs);
			timer.unref?.();
			session.client.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
		this.disposeSession(sessionId);
		await exited;
		return true;
	}

	dispose() {
		for (const id of [...this.sessions.keys()]) this.disposeSession(id);
	}
}
