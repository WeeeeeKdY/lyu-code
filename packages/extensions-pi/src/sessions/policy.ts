/**
 * `ask_session` 的准入判定（纯函数，好测；扩展只负责搬 UI）。
 *
 * 四条闸，顺序有讲究：
 *   1. 不能问自己 —— 直接想/直接做就行
 *   2. 对方正在另一个进程里跑（有活着的 `.lock`）→ 拒。引擎没有锁，两个写者会把上下文写岔
 *   3. 嵌套到上限 → 拒。A 问 B、B 问 A 会转圈
 *   4. 跨工作目录 → 需要人点头（调用方去弹确认），或者显式 `LYU_SESSION_ASK_CROSS_CWD=1`
 */

import { resolve } from "node:path";
import type { SessionSummary } from "./scan.ts";

export type AskDecision =
	| { ok: true }
	| { ok: false; reject: string }
	| { ok: false; needsConfirm: string };

export interface AskPolicyInput {
	/** 本会话 id（拿不到就传 undefined，跳过「问自己」判定） */
	ownSessionId?: string;
	ownCwd: string;
	target: Pick<SessionSummary, "sessionId" | "cwd" | "lockedBy">;
	/** 当前嵌套层数 */
	depth: number;
	maxDepth: number;
	/** 是否显式允许跨目录（LYU_SESSION_ASK_CROSS_CWD=1） */
	crossCwdAllowed: boolean;
	/** 当前进程 pid（自己的锁不算占用） */
	pid: number;
}

const short = (id: string): string => id.slice(0, 8);

export function decideAsk(input: AskPolicyInput): AskDecision {
	const { target } = input;
	if (input.ownSessionId && target.sessionId === input.ownSessionId) {
		return { ok: false, reject: "那就是本会话自己 —— 直接想/直接做就行。" };
	}
	if (target.lockedBy !== undefined && target.lockedBy !== input.pid) {
		return {
			ok: false,
			reject: `会话 ${short(target.sessionId)} 正在另一个进程里跑（pid ${target.lockedBy}），不能同时写。等它空了再问，或者用 read_session 看看它聊到哪了。`,
		};
	}
	if (input.depth >= input.maxDepth) {
		return {
			ok: false,
			reject: `会话间问答已经嵌套 ${input.depth} 层（上限 ${input.maxDepth}），再问下去会转圈。请在本会话里直接处理。`,
		};
	}
	if (!input.crossCwdAllowed && resolve(target.cwd || "") !== resolve(input.ownCwd)) {
		return {
			ok: false,
			needsConfirm: `会话 ${short(target.sessionId)} 在另一个目录（${target.cwd}），当前目录是 ${input.ownCwd}。`,
		};
	}
	return { ok: true };
}
