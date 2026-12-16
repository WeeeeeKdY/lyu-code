/**
 * 冷热归档：把「已经失效」或「长期没被命中」的记录挪到 `archive.jsonl`。
 *
 * 为什么：检索是暴力余弦（2000 条 1ms，10000 条 10ms），但被 supersede 的旧记录
 * 和一年没碰过的记录仍然占着向量表 —— 它们既让 BM25 的 idf 失真，也让候选池
 * 越来越吵。归档之后活跃集只留还在用的，`archive.jsonl` 里的原文仍然可查
 * （「以前是怎么定的」本身是证据）。
 *
 * 判定（两条，都可调）：
 *   - superseded 且 supersededAt 超过 supersededDays 天 → 归档
 *   - active 且 createdAt 超过 minAgeDays 天、且 usage 里没有近期命中
 *     （lastHitAt 早于 staleDays 天，或者从来没命中过）→ 归档
 *
 * 归档要**重写** records.jsonl / vectors.f32 / meta.json，因为它们必须行序对齐。
 * 先写临时文件再 rename，中途挂了也不会留下半截。
 */

import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_DIR, loadStore, memoryPaths } from "./store.ts";
import { pruneUsage } from "./usage.ts";

const DAY = 24 * 60 * 60 * 1000;

export interface ArchiveOptions {
	/** superseded 之后多久归档（天） */
	supersededDays?: number;
	/** 多久没被命中算冷（天） */
	staleDays?: number;
	/** 活跃记录多老之后才允许被归档（天） */
	minAgeDays?: number;
	now?: number;
	/** 只算不落盘 */
	dryRun?: boolean;
}

export interface ArchiveResult {
	archived: number;
	kept: number;
	/** 归档原因计数 */
	superseded: number;
	stale: number;
	/** 归档前后的活跃记录数（bytes 是 vectors.f32 的字节数） */
	bytesBefore: number;
	bytesAfter: number;
	archivePath: string;
	/** dryRun，或者确实发生了归档 */
	changed: boolean;
	/** 每次运行都写进 meta.json 的时间戳（用于节流） */
	at: number;
}

export interface ArchiveSettings {
	supersededDays: number;
	staleDays: number;
	minAgeDays: number;
}

const DEFAULTS: ArchiveSettings = { supersededDays: 14, staleDays: 60, minAgeDays: 30 };

export function archiveSettings(options: ArchiveOptions = {}): ArchiveSettings {
	return {
		supersededDays: options.supersededDays ?? DEFAULTS.supersededDays,
		staleDays: options.staleDays ?? DEFAULTS.staleDays,
		minAgeDays: options.minAgeDays ?? DEFAULTS.minAgeDays,
	};
}

function writeAtomic(path: string, data: string | Buffer): void {
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, data, { mode: 0o600 });
	renameSync(tmp, path);
}

function readMeta(dir: string): Record<string, unknown> {
	try {
		const path = memoryPaths(dir).meta;
		if (!existsSync(path)) return {};
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** 归档（默认按 14 / 60 / 30 天）。没有可归档的就不动文件。 */
export function archiveStore(dir = MEMORY_DIR, options: ArchiveOptions = {}): ArchiveResult {
	const now = options.now ?? Date.now();
	const settings = archiveSettings(options);
	const store = loadStore(dir);
	const usage = loadUsageSafe(dir);
	const paths = memoryPaths(dir);
	const archivePath = join(dir, "archive.jsonl");

	const keepIdx: number[] = [];
	const dropIdx: number[] = [];
	const reasons: string[] = [];

	for (let i = 0; i < store.records.length; i += 1) {
		const record = store.records[i]!;
		const reason = archiveReason(record, usage, now, settings);
		if (reason) {
			dropIdx.push(i);
			reasons.push(reason);
		} else {
			keepIdx.push(i);
		}
	}

	const bytesBefore = existsSync(paths.vectors) ? store.vectors.byteLength : 0;
	const result: ArchiveResult = {
		archived: dropIdx.length,
		kept: keepIdx.length,
		superseded: reasons.filter((r) => r === "superseded").length,
		stale: reasons.filter((r) => r === "stale").length,
		bytesBefore,
		bytesAfter: bytesBefore,
		archivePath,
		changed: false,
		at: now,
	};

	if (dropIdx.length === 0) {
		if (!options.dryRun) writeMeta(dir, store, result);
		return result;
	}
	if (options.dryRun) return result;

	// 先追加归档文件再动活跃文件：中途挂了顶多重复一行归档，不会丢记录
	const lines = dropIdx
		.map((i, k) => `${JSON.stringify({ ...store.records[i], archivedAt: now, archiveReason: reasons[k] })}\n`)
		.join("");
	appendFileSync(archivePath, lines, { mode: 0o600 });

	writeAtomic(paths.records, keepIdx.map((i) => `${JSON.stringify(store.records[i])}\n`).join(""));

	const dim = store.dim;
	if (dim > 0) {
		const kept = new Float32Array(keepIdx.length * dim);
		keepIdx.forEach((src, dst) => {
			kept.set(store.vectors.subarray(src * dim, src * dim + dim), dst * dim);
		});
		writeAtomic(paths.vectors, Buffer.from(kept.buffer));
		result.bytesAfter = kept.byteLength;
	}

	pruneUsage(
		dropIdx.map((i) => store.records[i]!.id),
		dir,
	);
	writeMeta(dir, store, result);
	result.changed = true;
	return result;
}

function loadUsageSafe(dir: string) {
	try {
		return JSON.parse(readFileSync(join(dir, "usage.json"), "utf-8")) as Record<
			string,
			{ lastHitAt?: number }
		>;
	} catch {
		return {};
	}
}

/** 该不该归档（返回原因；不该归档返回 null）。 */
function archiveReason(
	record: { status?: string; supersededAt?: number; createdAt: number },
	usage: Record<string, { lastHitAt?: number }>,
	now: number,
	settings: ArchiveSettings,
): "superseded" | "stale" | null {
	if (record.status === "superseded") {
		const since = record.supersededAt ?? record.createdAt;
		return now - since > settings.supersededDays * DAY ? "superseded" : null;
	}
	// 太新的不碰（刚记下来还没机会被用）
	if (now - record.createdAt <= settings.minAgeDays * DAY) return null;
	const lastHitAt = usage[record.id]?.lastHitAt ?? 0;
	return now - lastHitAt > settings.staleDays * DAY ? "stale" : null;
}

function writeMeta(dir: string, store: { dim: number }, result: ArchiveResult): void {
	const meta = readMeta(dir);
	writeAtomic(
		memoryPaths(dir).meta,
		JSON.stringify({
			...meta,
			dim: meta.dim ?? store.dim,
			count: result.kept,
			archivedCount: result.archived,
			lastArchiveAt: result.at,
		}),
	);
}

export interface MaybeArchiveOptions extends ArchiveOptions {
	/** 两次自动归档至少隔多少天 */
	everyDays?: number;
}

/**
 * 到期才归档（扩展在 session_start 里调）。返回 null 表示这次不用动。
 */
export function maybeArchive(dir = MEMORY_DIR, options: MaybeArchiveOptions = {}): ArchiveResult | null {
	const now = options.now ?? Date.now();
	const everyDays = options.everyDays ?? 7;
	const meta = readMeta(dir);
	const last = typeof meta.lastArchiveAt === "number" ? meta.lastArchiveAt : 0;
	if (last > 0 && now - last < everyDays * DAY) return null;
	if (meta.count === 0) return null;
	return archiveStore(dir, { ...options, now });
}
