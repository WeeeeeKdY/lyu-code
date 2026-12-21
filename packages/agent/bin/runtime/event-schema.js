/**
 * 对外事件 schema：把内部标准事件翻成稳定的 `{domain}.{action}` 名字。
 *
 * 为什么要有这一层：以前对外发的就是内部那一串 `type`（`text_delta` /
 * `tool_start` / `turn_done` …）。它们好用，但名字是「实现视角」的，而且跟
 * pi 的 `message_update.assistantMessageEvent.type` 撞词 —— 想接一个外部消费者
 * （看板、审计、索引服务）就得读源码才知道哪个字段在什么时候出现。
 *
 * 所以**不动** `type`（现有消费者照旧），只给它加两个字段：
 *   - `kind`        规范名 `{domain}.{action}`：agent.* / user.* / session.* / span.* / runtime.*
 *   - `processed_at` 这次事件被 runtime 处理的时刻（ISO8601）
 *
 * 领域划分：
 *   agent.message      模型说了什么（text_delta）
 *   agent.thinking     模型想了什么（thinking_delta）
 *   agent.tool_use     开始调工具（tool_start）
 *   agent.tool_result  工具返回（tool_end）
 *   user.tool_confirmation        扩展要用户确认（permission_request）
 *   user.tool_confirmation_result 用户/超时给出的答复（permission_result）
 *   session.status     会话状态变化（见 SESSION_STATUS）
 *   span.start / span.end  一个 turn 的起止（以前只有 end）
 *   runtime.log        stderr 之类的调试信息
 */

/** 规范名。改这里就是改对外契约，别顺手重命名。 */
export function canonicalKind(event) {
	switch (event?.type) {
		case "text_delta":
			return "agent.message";
		case "thinking_delta":
			return "agent.thinking";
		case "tool_start":
			return "agent.tool_use";
		case "tool_end":
			return "agent.tool_result";
		case "permission_request":
			return "user.tool_confirmation";
		case "permission_result":
			return "user.tool_confirmation_result";
		case "turn_start":
			return "span.start";
		case "turn_done":
			return "span.end";
		case "session_status":
			return "session.status";
		case "stderr":
			return "runtime.log";
		default:
			return "runtime.other";
	}
}

/** 给事件盖章：`sessionId` + `kind` + `processed_at`（幂等，重复调用不会叠加）。 */
export function decorateEvent(event, sessionId) {
	return {
		sessionId,
		...event,
		kind: canonicalKind(event),
		processed_at: new Date().toISOString(),
	};
}

/**
 * 会话状态机的取值。
 *
 *   idle       会话在，手上没在跑 turn
 *   running    正在跑一个 turn
 *   completed  引擎进程正常收摊（这个是终态）
 *   failed     引擎挂了 / turn 抛错（不是终态：还能再发一次 prompt）
 */
export const SESSION_STATUS = Object.freeze({
	IDLE: "idle",
	RUNNING: "running",
	COMPLETED: "completed",
	FAILED: "failed",
});

const ALLOWED = {
	idle: ["running", "completed", "failed"],
	running: ["idle", "completed", "failed"],
	completed: [],
	failed: ["running", "completed"],
};

/**
 * 状态转移：不合法的跳变**不生效**（返回原状态）。
 *
 * 为什么不是抛错：这是事件驱动的状态机，事件顺序偶尔会反（比如进程退出事件
 * 比最后一条 turn_done 先到）。抛错会把整条会话搞挂，而一个保守的「不改」就够。
 */
export function nextSessionStatus(current, next) {
	const base = current in ALLOWED ? current : SESSION_STATUS.IDLE;
	return ALLOWED[base].includes(next) ? next : base;
}

/** 状态变化事件。`stop_reason` 只在 turn 结束时给（end_turn / cancelled）。 */
export function sessionStatusEvent(status, detail = {}) {
	const event = { type: "session_status", status };
	if (detail.stopReason) event.stop_reason = detail.stopReason;
	if (detail.reason) event.reason = detail.reason;
	if (detail.error) event.error = detail.error;
	return event;
}
