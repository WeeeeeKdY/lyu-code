/**
 * 命中记账：哪些记录被注入/被 recall 过、什么时候。
 *
 * 为什么要单独记：`records.jsonl` 是 append-only 的事实库，往里塞「上次被用到是
 * 什么时候」会把事实和运行期统计混在一起（而且每次注入都要重写整个文件）。
 * 冷热归档只关心「多久没用过」，所以放一个小 side file：`usage.json`。
 *
 * 一切失败静默 —— 记忆是加分项，记账写不进去不该影响会话。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_DIR } from "./store.ts";

export interface UsageEntry {
	/** 最后一次被注入 / recall 的时间（ms） */
	lastHitAt: number;
	/** 被命中过几次 */
	hits: number;
}

export type UsageMap = Record<string, UsageEntry>;

export function usagePath(dir = MEMORY_DIR): string {
	return join(dir, "usage.json");
}

export function loadUsage(dir = MEMORY_DIR): UsageMap {
	const path = usagePath(dir);
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as UsageMap;
		if (!parsed || typeof parsed !== "object") return {};
		const out: UsageMap = {};
		for (const [id, entry] of Object.entries(parsed)) {
			if (entry && typeof entry === "object" && typeof entry.lastHitAt === "number") {
				out[id] = { lastHitAt: entry.lastHitAt, hits: Number(entry.hits) || 0 };
			}
		}
		return out;
	} catch {
		return {};
	}
}

function saveUsage(usage: UsageMap, dir = MEMORY_DIR): void {
	try {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = usagePath(dir);
		const tmp = `${path}.tmp-${process.pid}`;
		writeFileSync(tmp, JSON.stringify(usage), { mode: 0o600 });
		renameSync(tmp, path);
	} catch {
		/* 记账失败不影响会话 */
	}
}

/** 记一次命中（注入或 recall 命中的那些 id）。 */
export function touchUsage(ids: string[], now = Date.now(), dir = MEMORY_DIR): void {
	const unique = [...new Set(ids.filter((id) => typeof id === "string" && id))];
	if (unique.length === 0) return;
	try {
		const usage = loadUsage(dir);
		for (const id of unique) {
			const entry = usage[id];
			usage[id] = { lastHitAt: now, hits: (entry?.hits ?? 0) + 1 };
		}
		saveUsage(usage, dir);
	} catch {
		/* ignore */
	}
}

/** 删掉已归档 id 的记账（避免 usage.json 比记忆库还大）。 */
export function pruneUsage(ids: string[], dir = MEMORY_DIR): void {
	if (ids.length === 0) return;
	try {
		const usage = loadUsage(dir);
		let changed = false;
		for (const id of ids) {
			if (id in usage) {
				delete usage[id];
				changed = true;
			}
		}
		if (changed) saveUsage(usage, dir);
	} catch {
		/* ignore */
	}
}
