/**
 * ACP 传输层（`lyu acp`）：把 SessionRuntime 的标准事件流，翻译成 ACP 的
 * `session/update` 通知；把 ACP 的请求翻译成对引擎的 RPC 调用。
 *
 * 这一层只做「协议翻译」，不做调度 —— 调度（单写者队列）在 session-runtime.js 里。
 * HTTP/SSE 那条传输（bin/lyu-serve.js）消费的是同一套事件。
 *
 * ACP 的形态（@agentclientprotocol/sdk v1）：
 *   initialize         → 返回 capabilities（loadSession / sessionCapabilities.list）
 *   session/new        → { sessionId, models } —— models 是模型选择器的唯一来源
 *   session/set_model  → 切模型（unstable ACP 方法；引擎 set_model 要 provider + modelId）
 *   session/list       → 列磁盘上的历史会话（session-store.js）
 *   session/load       → 接管旧会话并重放历史（session/update）
 *   session/resume     → 接管旧会话但不重放历史
 *   session/set_title  → 改名（活跃会话走引擎 RPC，不在跑的写 session_info 行）
 *   session/delete     → 删会话文件（不可逆）
 *   session/prompt     → 跑一个 turn，期间用 session/update 流式推事件，最后回 stopReason
 *   session/cancel     → 通知，打断当前 turn
 *   session/request_permission ← 反向：引擎要审批（guard 的 ctx.ui.confirm）时问客户端
 */

import { agent, methods, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { appendSessionInfo, deleteSession, findSession, listSessions } from "./session-store.js";
import { activeLock, describeLock, SessionBusyError } from "./session-lock.js";

/** 会话被另一个进程占着时给客户端看的错误（-32000 服务器错误，data 里带 pid）。 */
function busyError(sessionId, owner) {
	return new RequestError(-32000, `会话正在被另一个进程使用（${describeLock(owner)}）`, {
		sessionId,
		...(owner?.pid ? { pid: owner.pid } : {}),
	});
}

/** 引擎里常用的工具名 → ACP 的 tool kind（影响客户端的图标/UI）。 */
function toolKind(name) {
	switch (name) {
		case "read":
		case "ls":
			return "read";
		case "edit":
		case "write":
			return "edit";
		case "grep":
		case "find":
		case "codegraph":
			return "search";
		case "bash":
			return "execute";
		default:
			return "other";
	}
}

/** 引擎事件 → ACP 的 `session/update` 载荷。返回 null 表示这条不发。 */
export function toAcpUpdate(event) {
	switch (event.type) {
		case "text_delta":
			return { sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.text } };
		case "thinking_delta":
			return { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: event.text } };
		case "tool_start":
			return {
				sessionUpdate: "tool_call",
				toolCallId: event.id || `tool-${Date.now()}`,
				title: event.name || "tool",
				kind: toolKind(event.name),
				status: "in_progress",
				rawInput: event.args ?? undefined,
			};
		case "tool_end":
			return {
				sessionUpdate: "tool_call_update",
				toolCallId: event.id || `tool-${Date.now()}`,
				status: event.isError ? "failed" : "completed",
				rawOutput: event.output ?? undefined,
			};
		default:
			return null;
	}
}

/**
 * 历史消息 → ACP 的 `session/update` 载荷（`session/load` 重放用）。
 *
 * 只重放「做过什么」：用户说了什么、助手答了什么/想了什么、调了哪些工具、工具结果。
 * 其他角色（system / bashExecution / custom / compactionSummary）跳过 ——
 * 那些不是对话的一部分，硬映射反而会让客户端的渲染错位。
 */
export function toReplayUpdates(messages) {
	const updates = [];
	for (const message of messages ?? []) {
		if (!message || typeof message !== "object") continue;
		if (message.role === "user") {
			const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
			for (const block of Array.isArray(blocks) ? blocks : []) {
				if (block?.type === "text" && block.text) {
					updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: block.text } });
				}
			}
			continue;
		}
		if (message.role === "assistant") {
			for (const block of Array.isArray(message.content) ? message.content : []) {
				if (block?.type === "text" && block.text) {
					updates.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: block.text } });
				} else if (block?.type === "thinking" && block.thinking) {
					updates.push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: block.thinking } });
				} else if (block?.type === "toolCall") {
					updates.push({
						sessionUpdate: "tool_call",
						toolCallId: block.id,
						title: block.name || "tool",
						kind: toolKind(block.name),
						status: "in_progress",
						rawInput: block.arguments ?? undefined,
					});
				}
			}
			continue;
		}
		if (message.role === "toolResult") {
			const text = Array.isArray(message.content)
				? message.content
						.map((block) => (block?.type === "text" ? String(block.text ?? "") : ""))
						.join("")
				: String(message.content ?? "");
			updates.push({
				sessionUpdate: "tool_call_update",
				toolCallId: message.toolCallId,
				status: message.isError ? "failed" : "completed",
				rawOutput: text,
			});
		}
	}
	return updates;
}

/**
 * @param {object} options
 * @param {import("./session-runtime.js").SessionRuntime} options.runtime
 * @param {string} [options.version]
 */
export function createAcpAgent({ runtime, version }) {
	const app = agent({ name: "Lyu", version });
	/** connect() 之后才有：用来反向通知客户端。 */
	let connection = null;

	app.onRequest(methods.agent.initialize, () => {
		return {
			protocolVersion: PROTOCOL_VERSION,
			agentCapabilities: {
				// 暂时不支持把图片/音频塞进 prompt，也不吃 embedded context
				promptCapabilities: { image: false, audio: false, embeddedContext: false },
				// session/load 由顶层 loadSession 开关；其余会话管理能力在 sessionCapabilities 里
				loadSession: true,
				sessionCapabilities: { list: {}, resume: {}, title: {}, delete: {} },
			},
			authMethods: [],
		};
	});

	/**
	 * ACP 的模型 id 是一个字符串，引擎的模型是 (provider, id) 一对。
	 * 所以对外一律用 `provider/id` 编码，回来再拆开（引擎的 set_model 要两个参数）。
	 */
	function encodeModelId(model) {
		return `${model.provider}/${model.id}`;
	}

	function decodeModelId(modelId) {
		const raw = String(modelId ?? "");
		const slash = raw.indexOf("/");
		if (slash <= 0 || slash === raw.length - 1) return null;
		return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
	}

	/**
	 * 会话的模型状态：同时给两种 ACP 形状。
	 *
	 * - `models`（SessionModelState）—— 规范里的模型状态，paseo 的 acp-agent 读它；
	 * - `configOptions` 里 category="model" 的 select —— **插件的 ACP provider 只读这个**
	 *   （@getpaseo/plugin/server/acp 的 connection.ts: toProviderCatalog 只看 configOptions，
	 *   不看 response.models）—— 不给它，桌面的「Lyu (serve)」provider 就永远是 Models: 0。
	 *
	 * 拿不到模型就不返回 —— 宁可没列表，也不要一个写错的默认。
	 */
	async function modelState(sessionId) {
		try {
			const { models, current } = await runtime.models(sessionId);
			if (!models.length) return undefined;
			const options = models.map((model) => ({
				value: encodeModelId(model),
				name: model.name ?? model.id,
				...(model.contextWindow ? { description: `${Math.round(model.contextWindow / 1000)}K context` } : {}),
			}));
			const currentId = current?.provider && current?.id ? encodeModelId(current) : options[0].value;
			return {
				models: {
					currentModelId: currentId,
					availableModels: options.map((option) => ({
						modelId: option.value,
						name: option.name,
						...(option.description ? { description: option.description } : {}),
					})),
				},
				configOptions: [
					{
						id: "model",
						name: "Model",
						description: "本会话用哪个模型",
						category: "model",
						type: "select",
						currentValue: currentId,
						options,
					},
				],
			};
		} catch {
			return undefined;
		}
	}

	/** 把 modelState 捣成 session/new、load、resume 返回里那几个字段。 */
	function modelFields(state) {
		return state ? { models: state.models, configOptions: state.configOptions } : {};
	}

	app.onRequest(methods.agent.session.new, async ({ params }) => {
		const { sessionId } = await runtime.createSession({ cwd: params.cwd });
		const state = await modelState(sessionId);
		return { sessionId, ...modelFields(state) };
	});

	app.onRequest(methods.agent.session.list, ({ params }) => {
		const sessions = listSessions({ cwd: params?.cwd ?? undefined });
		return {
			sessions: sessions.map((session) => ({
				sessionId: session.sessionId,
				cwd: session.cwd,
				title: session.title ?? null,
				updatedAt: session.updatedAt,
			})),
		};
	});

	/**
	 * 把磁盘上的旧会话接上来（load 与 resume 共用的前半段）。
	 * 找文件 → 带 `--session <文件>` 起引擎 → 拿引擎的 sessionId。
	 */
	async function attachExistingSession(sessionId, cwd) {
		const found = findSession(sessionId);
		if (!found) throw RequestError.sessionNotFound(sessionId);
		// 这个会话已经在这个进程里跑着了（比如别的连接 load 过）：直接复用。
		// 再 createSession 一次会在同一个 runtime 里起第二个引擎子进程写同一份文件。
		if (runtime.hasSession(sessionId)) return { found, sessionId };
		// 引擎没有锁：已经在别处跑着的会话不能再开一个写者
		const holder = activeLock(found.path);
		if (holder && holder.pid !== process.pid) throw busyError(sessionId, holder);
		try {
			const created = await runtime.createSession({ cwd: found.cwd || cwd, sessionPath: found.path });
			return { found, sessionId: created.sessionId };
		} catch (error) {
			if (error instanceof SessionBusyError) throw busyError(sessionId, error.owner);
			throw error;
		}
	}

	app.onRequest(methods.agent.session.load, async ({ params }) => {
		const { sessionId } = await attachExistingSession(params.sessionId, params.cwd);
		// 重放历史：按 ACP 约定用 session/update 把对话给客户端铺一遍
		const messages = await runtime.messages(sessionId);
		for (const update of toReplayUpdates(messages)) {
			if (!connection) break;
			await connection.client.notify(methods.client.session.update, { sessionId, update }).catch(() => {});
		}
		const models = await modelState(sessionId);
		return modelFields(models);
	});

	// resume：接管旧会话但不重放历史（给「能续上、但不想重放」的客户端）
	app.onRequest(methods.agent.session.resume, async ({ params }) => {
		const { sessionId } = await attachExistingSession(params.sessionId, params.cwd);
		const models = await modelState(sessionId);
		return modelFields(models);
	});

	/**
	 * 切模型（稳定 ACP 路线：configOptions 里的 select）。
	 * 插件 ACP provider 的模型选择器走的就是这条：session/set_config_option。
	 */
	app.onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
		const configId = String(params.configId ?? "");
		if (configId !== "model") throw RequestError.invalidParams(undefined, `不认识的配置项：${configId}`);
		const sessionId = String(params.sessionId ?? "");
		const decoded = decodeModelId(params.value);
		if (!decoded) throw RequestError.invalidParams(undefined, "model 形如 provider/model-id");
		const state = await (async () => {
			await runtime.setModel(sessionId, decoded.provider, decoded.modelId);
			return modelState(sessionId);
		})();
		return { configOptions: state?.configOptions ?? [] };
	});

	// 切模型。ACP 的 `session/set_model` 还是 unstable 方法（本引擎的 SDK 没有它的常量），
	// 所以按字符串注册，并给它一个透传的 params parser。
	app.onRequest("session/set_model", (value) => value ?? {}, async ({ params }) => {
		const sessionId = String(params.sessionId ?? "");
		if (!sessionId) throw RequestError.invalidParams(undefined, "sessionId 不能为空");
		const decoded = decodeModelId(params.modelId);
		if (!decoded) throw RequestError.invalidParams(undefined, "modelId 形如 provider/model-id");
		try {
			await runtime.setModel(sessionId, decoded.provider, decoded.modelId);
		} catch (error) {
			throw new RequestError(-32000, error instanceof Error ? error.message : String(error));
		}
		return {};
	});

	app.onRequest(methods.agent.session.setTitle, async ({ params }) => {
		const title = String(params.title ?? "")
			.replace(/\s+/g, " ")
			.trim();
		if (!title) throw RequestError.invalidParams(undefined, "标题不能为空");

		let stored;
		if (runtime.hasSession(params.sessionId)) {
			// 正在跑：引擎的 RPC（它会写 session_info 条目）
			await runtime.setSessionName(params.sessionId, title);
			stored = title;
		} else {
			// 不在跑：直接往会话文件追加 session_info
			stored = appendSessionInfo(params.sessionId, title);
			if (!stored) throw RequestError.sessionNotFound(params.sessionId);
		}

		// 告诉客户端「存下的标题是这个」（客户端应当显示服务端存的值，而不是它自己发的）
		if (connection) {
			void connection.client
				.notify(methods.client.session.update, {
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "session_info_update",
						title: stored,
						updatedAt: new Date().toISOString(),
					},
				})
				.catch(() => {});
		}
		return { title: stored };
	});

	app.onRequest(methods.agent.session.delete, async ({ params }) => {
		const found = findSession(params.sessionId);
		if (!found) throw RequestError.sessionNotFound(params.sessionId);
		// 别的进程正在用这个会话：不能删
		const holder = activeLock(found.path);
		if (holder && holder.pid !== process.pid) throw busyError(params.sessionId, holder);
		// 正在跑就先停掉并等进程退出，否则它收尾时还会把文件写回来
		if (runtime.hasSession(params.sessionId)) await runtime.disposeSessionAndWait(params.sessionId);
		if (!deleteSession(params.sessionId)) throw RequestError.sessionNotFound(params.sessionId);
		return {};
	});

	app.onRequest(methods.agent.session.prompt, async ({ params }) => {
		const text = (params.prompt ?? [])
			.map((block) => (block.type === "text" ? block.text : ""))
			.filter(Boolean)
			.join("\n");
		const stopReason = await runtime.prompt(params.sessionId, text);
		return { stopReason };
	});

	app.onNotification(methods.agent.session.cancel, ({ params }) => {
		void runtime.cancel(params.sessionId);
	});

	// 标准事件 → session/update 通知；审批请求另走 session/request_permission
	const onRuntimeEvent = (event) => {
		if (event.type === "permission_request") {
			void askClientPermission(event);
			return;
		}
		const update = toAcpUpdate(event);
		if (!update || !connection) return;
		connection.client
			.notify(methods.client.session.update, { sessionId: event.sessionId, update })
			.catch(() => {
				// 客户端断开时通知会失败，不影响会话本身
			});
	};
	runtime.on("event", onRuntimeEvent);

	const PERMISSION_OPTIONS = [
		{ optionId: "allow", name: "允许", kind: "allow_once" },
		{ optionId: "allow_always", name: "本次会话都允许", kind: "allow_always" },
		{ optionId: "deny", name: "拒绝", kind: "reject_once" },
	];

	/** 问客户端要不要放行；客户端不支持/断开 → 拒绝（权限问题一律 fail-closed）。 */
	async function askClientPermission(event) {
		if (!connection) {
			runtime.respondPermission(event.sessionId, event.requestId, false);
			return;
		}
		try {
			const result = await connection.client.request(methods.client.session.requestPermission, {
				sessionId: event.sessionId,
				toolCall: {
					toolCallId: event.requestId,
					title: event.title,
					rawInput: { message: event.message },
				},
				options: PERMISSION_OPTIONS,
			});
			const selected = result?.outcome?.outcome === "selected" ? result.outcome.optionId : undefined;
			runtime.respondPermission(event.sessionId, event.requestId, selected === "allow" || selected === "allow_always", {
				always: selected === "allow_always",
			});
		} catch {
			runtime.respondPermission(event.sessionId, event.requestId, false);
		}
	}

	return {
		app,
		attach(connection_) {
			connection = connection_;
			// 连接断了就把监听器拆了：AcpServer（HTTP/WS）下一个进程会开很多连接，
			// 不拆就每个连接留一个 handler，还往死连接推通知。
			try {
				connection_?.closed?.then?.(() => {
					runtime.off("event", onRuntimeEvent);
					if (connection === connection_) connection = null;
				});
			} catch {
				/* closed 不是 promise 就算了 */
			}
		},
	};
}
