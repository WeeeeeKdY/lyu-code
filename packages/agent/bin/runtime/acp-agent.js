/**
 * ACP 传输层（`lyu acp`）：把 SessionRuntime 的标准事件流，翻译成 ACP 的
 * `session/update` 通知；把 ACP 的请求翻译成对引擎的 RPC 调用。
 *
 * 这一层只做「协议翻译」，不做调度 —— 调度（单写者队列）在 session-runtime.js 里。
 * HTTP/SSE 那条传输（bin/lyu-serve.js）消费的是同一套事件。
 *
 * ACP 的形态（@agentclientprotocol/sdk v1）：
 *   initialize         → 返回 capabilities（loadSession / sessionCapabilities.list）
 *   session/new        → { sessionId }
 *   session/list       → 列磁盘上的历史会话（session-store.js）
 *   session/load       → 接管旧会话并重放历史（session/update）
 *   session/prompt     → 跑一个 turn，期间用 session/update 流式推事件，最后回 stopReason
 *   session/cancel     → 通知，打断当前 turn
 *   session/request_permission ← 反向：引擎要审批（guard 的 ctx.ui.confirm）时问客户端
 */

import { agent, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { findSession, listSessions } from "./session-store.js";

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
				// session/load 由顶层 loadSession 开关；list 在 sessionCapabilities 里
				loadSession: true,
				sessionCapabilities: { list: {} },
			},
			authMethods: [],
		};
	});

	app.onRequest(methods.agent.session.new, async ({ params }) => {
		const { sessionId } = await runtime.createSession({ cwd: params.cwd });
		return { sessionId };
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

	app.onRequest(methods.agent.session.load, async ({ params }) => {
		const found = findSession(params.sessionId);
		if (!found) {
			throw new Error(`找不到会话：${params.sessionId}`);
		}
		const { sessionId } = await runtime.createSession({ cwd: found.cwd || params.cwd, sessionPath: found.path });
		// 重放历史：按 ACP 约定用 session/update 把对话给客户端铺一遍
		const messages = await runtime.messages(sessionId);
		for (const update of toReplayUpdates(messages)) {
			if (!connection) break;
			await connection.client.notify(methods.client.session.update, { sessionId, update }).catch(() => {});
		}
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
	runtime.on("event", (event) => {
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
	});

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
		},
	};
}
