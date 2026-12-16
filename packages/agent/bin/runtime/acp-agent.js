/**
 * ACP 传输层（`lyu acp`）：把 SessionRuntime 的标准事件流，翻译成 ACP 的
 * `session/update` 通知；把 ACP 的请求翻译成对引擎的 RPC 调用。
 *
 * 这一层只做「协议翻译」，不做调度 —— 调度（单写者队列）在 session-runtime.js 里。
 * HTTP/SSE 那条传输（bin/lyu-serve.js）消费的是同一套事件。
 *
 * ACP 的形态（@agentclientprotocol/sdk v1）：
 *   initialize         → 返回 capabilities
 *   session/new        → { sessionId }
 *   session/prompt     → 跑一个 turn，期间用 session/update 流式推事件，最后回 stopReason
 *   session/cancel     → 通知，打断当前 turn
 *   session/request_permission ← 反向：引擎要审批（guard 的 ctx.ui.confirm）时问客户端
 */

import { agent, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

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
			},
			authMethods: [],
		};
	});

	app.onRequest(methods.agent.session.new, ({ params }) => {
		const { sessionId } = runtime.createSession({ cwd: params.cwd });
		return { sessionId };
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
			runtime.respondPermission(event.sessionId, event.requestId, selected === "allow");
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
