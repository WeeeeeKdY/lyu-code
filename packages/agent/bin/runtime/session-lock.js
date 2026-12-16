/**
 * 会话占用声明（单写者）：会话文件旁边的 `<会话文件>.lock`。
 *
 * 为什么需要：引擎的 session-manager 没有锁，同一份 jsonl 可以被两个进程同时追加写 ——
 * 上下文树会交错紊乱，而且两边都觉得自己是权威。我们的传输层（`lyu acp` / `lyu serve`）
 * 一个进程里可以挂很多会话，跨进程就更没约束了：客户端把已经在别处跑着的会话再
 * `session/load` 一次，就会变成两个写者。
 *
 * 做法：谁打开会话谁在旁边写一个 lock（pid + 时间），关闭时删掉。
 *   - 打开前先看有没有**活着的**持有者（`process.kill(pid, 0)` 判定）→ 有就拒绝
 *   - 持有者进程已经死了 → 视为陈旧锁，直接接管
 *   - 写锁失败不阻断使用（锁是保护，不是准入）
 *
 * 边界：这只在「走我们传输层」的进程之间有效。直接 `lyu` TUI 打开同一个会话文件
 * 不受约束（引擎自己没有锁）；引擎进程崩溃留下的锁也会因为 pid 死了被下次接管。
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export function lockPath(sessionFile) {
	return `${sessionFile}.lock`;
}

/** pid 还活着吗。EPERM 也算活着（进程存在，只是不归我们管）。 */
export function isProcessAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

/** 读锁文件（不做存活判断）。 */
export function readLock(sessionFile) {
	const path = lockPath(sessionFile);
	if (!existsSync(path)) return null;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		if (!parsed || typeof parsed.pid !== "number") return null;
		return parsed;
	} catch {
		return null;
	}
}

/** 有活着的持有者就返回它（陈旧锁返回 null）。 */
export function activeLock(sessionFile) {
	const lock = readLock(sessionFile);
	if (!lock) return null;
	return isProcessAlive(lock.pid) ? lock : null;
}

/**
 * 抢占会话。
 * @returns {{ ok: true } | { ok: false, owner: object }}
 */
export function claimSessionLock(sessionFile, meta = {}, { allowPids = [] } = {}) {
	if (!sessionFile) return { ok: true }; // 临时会话（--no-session）没文件
	const holder = activeLock(sessionFile);
	// 锁的持有者是自己起的引擎子进程（引擎里的 sessions 扩展也写锁）→ 也算自己的，
	// 不然后升级时旧 serve 起的引擎会被自己的锁挡住（session/new 报 Internal error）
	if (holder && holder.pid !== process.pid && !allowPids.includes(holder.pid)) {
		return { ok: false, owner: holder };
	}
	try {
		writeFileSync(
			lockPath(sessionFile),
			JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), ...meta }),
			{ mode: 0o600 },
		);
		return { ok: true };
	} catch {
		// 写不进去（目录不存在/只读）：锁是保护不是准入，别拦着用
		return { ok: true };
	}
}

/** 释放（只删自己那份）。 */
export function releaseSessionLock(sessionFile) {
	if (!sessionFile) return false;
	const lock = readLock(sessionFile);
	if (!lock || lock.pid !== process.pid) return false;
	try {
		rmSync(lockPath(sessionFile), { force: true });
		return true;
	} catch {
		return false;
	}
}

/** 占用描述（给人/给错误信息用）。 */
export function describeLock(lock) {
	if (!lock) return "无人占用";
	const since = lock.startedAt ? `，自 ${lock.startedAt}` : "";
	return `被 pid ${lock.pid} 占用${since}`;
}

/** 会话被别的进程占着。调用方（ACP / HTTP）应该把它翻译成自己的错误。 */
export class SessionBusyError extends Error {
	constructor(sessionFile, owner) {
		super(`会话正在被另一个进程使用（${describeLock(owner)}）：${sessionFile}`);
		this.name = "SessionBusyError";
		this.sessionFile = sessionFile;
		this.owner = owner;
	}
}
