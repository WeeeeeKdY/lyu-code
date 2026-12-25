/**
 * 存储层：records.jsonl（明文）+ vectors.f32（Float32 拼接）+ meta.json。
 *
 * 为什么向量不进 jsonl：512 维 float 转 base64 每条要 2.7KB，2000 条就是 5.4MB 的
 * 垃圾字符串。单独一个二进制文件按同序拼接，读一次 mmap 式的整块就行。
 *
 * 为什么不做向量库：实测 2000 条暴力余弦 1ms、10000 条 10ms。这个量级下 faiss /
 * Qdrant / Chroma 全是负担。
 *
 * 有没有缓存：读路径走 `loadStoreCached()`（按文件签名失效），写路径走 `loadStore()`。
 * 见下面「读盘缓存」那一段。
 */

import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	openSync,
	closeSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { agentDir } from "../agent-dir.ts";
import { envStr } from "../env.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MemoryRecord } from "./types.ts";

export const MEMORY_DIR =
	envStr("MEMORY_DIR") ?? join(agentDir(), "memory");
const RECORDS = "records.jsonl";
const VECTORS = "vectors.f32";
const META = "meta.json";
const LOCK = ".lock";

export function memoryPaths(dir = MEMORY_DIR) {
	return {
		dir,
		records: join(dir, RECORDS),
		vectors: join(dir, VECTORS),
		meta: join(dir, META),
		lock: join(dir, LOCK),
	};
}

function ensureDir(dir = MEMORY_DIR): void {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** 极简排他锁：抢不到就返回 false，绝不死等（记忆是加分项，不值得阻塞会话）。 */
function withLock<T>(fn: () => T, dir = MEMORY_DIR): T | undefined {
	ensureDir(dir);
	const p = memoryPaths(dir).lock;
	try {
		closeSync(openSync(p, "wx", 0o600));
	} catch {
		// 陈旧锁（超过 30s）视为可用
		try {
			if (Date.now() - statSync(p).mtimeMs > 30_000) rmSync(p, { force: true });
			else return undefined;
		} catch {
			return undefined;
		}
	}
	try {
		return fn();
	} finally {
		try {
			rmSync(p, { force: true });
		} catch {
			/* ignore */
		}
	}
}

export function contentHash(project: string, kind: string, title: string, text: string): string {
	return createHash("sha256")
		.update(`${project}\u0000${kind}\u0000${title}\u0000${text}`)
		.digest("hex")
		.slice(0, 32);
}

export interface LoadedStore {
	records: MemoryRecord[];
	vectors: Float32Array;
	dim: number;
}

/** meta.json 的内容（都是可选，老库可能只有 dim/count）。 */
export interface StoreMeta {
	dim?: number;
	count?: number;
	archivedCount?: number;
	lastArchiveAt?: number;
	/** 向量是哪台模型编的；空 = 老库（按默认模型算） */
	embedModel?: string;
	reembeddedAt?: number;
	/** 维度不一致时记下新模型的维度（提示需要重建向量） */
	staleDim?: number;
	[key: string]: unknown;
}

/** 读 meta.json（读不到/写坏了返回空对象，别炸）。 */
export function readStoreMeta(dir = MEMORY_DIR): StoreMeta {
	try {
		const path = memoryPaths(dir).meta;
		if (!existsSync(path)) return {};
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as StoreMeta)
			: {};
	} catch {
		return {};
	}
}

/**
 * 合并式写 meta.json（保留其它字段）。
 *
 * 为什么要合并：以前 appendRecord 直接 `JSON.stringify({dim, count})` 覆盖，
 * 把 archivedCount / lastArchiveAt 这些别人写的字段顺手抹了 —— 加了 embedModel
 * 之后这个坑会更显眼（换个模型元数据全丢），所以改成读旧值再合并。
 */
export function patchStoreMeta(patch: Partial<StoreMeta>, dir = MEMORY_DIR): StoreMeta {
	const next = { ...readStoreMeta(dir), ...patch };
	writeAtomicSync(memoryPaths(dir).meta, JSON.stringify(next));
	return next;
}

/** 取代操作行。与记录行共用同一个文件，靠 `op` 字段区分（append-only）。 */
interface SupersedeOp {
	op: "supersede";
	target: string;
	by: string;
	at: number;
	score?: number;
}

/** 把 op 应用到已加载的记录上。目标不存在就静默跳过。 */
function applySupersedeOp(byId: Map<string, MemoryRecord>, op: SupersedeOp): void {
	const target = byId.get(op.target);
	if (!target) return;
	if (target.status === "superseded") return;
	target.status = "superseded";
	target.supersededBy = op.by;
	target.supersededAt = op.at;
}

/** 读全库。向量条数与记录数不一致时按较短的对齐（坏文件不该炸掉整个记忆）。 */
export function loadStore(dir = MEMORY_DIR): LoadedStore {
	const p = memoryPaths(dir);
	if (!existsSync(p.records)) return { records: [], vectors: new Float32Array(0), dim: 0 };

	const records: MemoryRecord[] = [];
	const byId = new Map<string, MemoryRecord>();
	for (const line of readFileSync(p.records, "utf-8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as MemoryRecord & Partial<SupersedeOp>;
			// op 行不是记录，不进 records（否则 records↔vectors 的行序对齐就断了）
			if (parsed && parsed.op === "supersede") {
				applySupersedeOp(byId, parsed as SupersedeOp);
				continue;
			}
			if (parsed && typeof parsed.id === "string") {
				records.push(parsed);
				byId.set(parsed.id, parsed);
			}
		} catch {
			/* 单行坏掉就跳过，不影响其余 */
		}
	}

	let dim = 0;
	let vectors = new Float32Array(0);
	if (existsSync(p.meta)) {
		try {
			const meta = JSON.parse(readFileSync(p.meta, "utf-8")) as { dim?: number };
			if (typeof meta.dim === "number") dim = meta.dim;
		} catch {
			/* ignore */
		}
	}
	if (dim > 0 && existsSync(p.vectors)) {
		const buf = readFileSync(p.vectors);
		const usable = Math.min(buf.length, records.length * dim * 4);
		const aligned = usable - (usable % (dim * 4));
		vectors = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + aligned));
	}
	return { records, vectors, dim };
}

// ─── 读盘缓存 ──────────────────────────────────────────────────────

/**
 * 为什么要有缓存：`loadStore()` 把 records.jsonl 整个读进来逐行 JSON.parse，
 * 再把 vectors.f32 整块 copy 成 Float32Array。实测 136 条 11ms —— 一年后
 * （~1 万条）就是 500ms 起步，而 `before_agent_start` **每轮**都要读一次。
 * 缓存之后这半秒是 0（缓存命中只剩三次 stat）。
 *
 * 什么时候失效：
 *   - 三个文件（records / vectors / meta）的 ino+size+mtime 任何一个变了 →
 *     跨进程写入（另一个会话、CLI）靠这个发现；
 *   - 本进程写完显式 `invalidateStoreCache()` → mtime 在有些文件系统上粒度不够，
 *     而且重写后 size 可能一模一样（一进一出），不能只靠 stat。
 *
 * 附带好处：BM25 索引是按 store 对象缓存（search.ts 的 WeakMap），
 * 返回同一个对象连中文分词都省了。
 *
 * 注意：缓存里的是**活对象**，读路径不许改它（要改请先 loadStore() 拿一份新的）。
 */
interface StoreCacheEntry {
	signature: string;
	store: LoadedStore;
	loadMs: number;
}

const storeCache = new Map<string, StoreCacheEntry>();
let cacheHits = 0;
let cacheMisses = 0;
let lastLoadMs = 0;

/** 三个文件的签名；记录文件不存在就是 "none"。 */
function storeSignature(dir: string): string {
	const p = memoryPaths(dir);
	const part = (file: string): string => {
		try {
			const info = statSync(file);
			return `${info.ino}:${info.size}:${info.mtimeMs}`;
		} catch {
			return "-";
		}
	};
	return `${part(p.records)}|${part(p.vectors)}|${part(p.meta)}`;
}

/** 读全库（带缓存）。缓存命中时是同一个对象 —— 别改它。 */
export function loadStoreCached(dir = MEMORY_DIR): LoadedStore {
	const signature = storeSignature(dir);
	const hit = storeCache.get(dir);
	if (hit && hit.signature === signature) {
		cacheHits += 1;
		return hit.store;
	}
	cacheMisses += 1;
	const started = Date.now();
	const store = loadStore(dir);
	lastLoadMs = Date.now() - started;
	storeCache.set(dir, { signature, store, loadMs: lastLoadMs });
	return store;
}

/** 写完（或归档重写）之后叫一声，下一次读会重新从盘上拿。 */
export function invalidateStoreCache(dir = MEMORY_DIR): void {
	storeCache.delete(dir);
}

export function storeCacheInfo(): { hits: number; misses: number; lastLoadMs: number } {
	return { hits: cacheHits, misses: cacheMisses, lastLoadMs };
}

/** 测试用：清掉缓存和计数。 */
export function resetStoreCache(): void {
	storeCache.clear();
	cacheHits = 0;
	cacheMisses = 0;
	lastLoadMs = 0;
}

export interface AppendOptions {
	/** 被这条新记录取代的旧记录 id（写在记录行之后，作为 op 行） */
	supersedes?: string[];
	supersededAt?: number;
	supersedeScore?: number;
	/** 这条向量是哪台模型编的（写进 meta.json，换模型时靠它对账） */
	embedModel?: string;
}

export interface AppendResult {
	ok: boolean;
	reason?: string;
	record?: MemoryRecord;
	superseded?: string[];
}

/** 生成 supersede op 行（每行一个目标）。 */
function supersedeOpLines(by: string, options: AppendOptions): string {
	const at = options.supersededAt ?? Date.now();
	return (options.supersedes ?? [])
		.map((target) =>
			`${JSON.stringify({
				op: "supersede",
				target,
				by,
				at,
				...(options.supersedeScore === undefined ? {} : { score: Number(options.supersedeScore.toFixed(3)) }),
			})}\n`,
		)
		.join("");
}

/**
 * 追加一条记忆。同 hash 已存在则跳过（claude-mem 的 content hash 去重思路）。
 * 返回 ok:false 时调用方应当静默继续——记忆写失败不该打断会话。
 */
export function appendRecord(
	record: MemoryRecord,
	vector: Float32Array,
	/** 第三参数可以给 options，也可以直接给目录（旧调用/测试这么用） */
	optionsOrDir: AppendOptions | string = {},
	dir = MEMORY_DIR,
): AppendResult {
	const options: AppendOptions = typeof optionsOrDir === "string" ? {} : optionsOrDir;
	const targetDir = typeof optionsOrDir === "string" ? optionsOrDir : dir;
	const supersedes = (options.supersedes ?? []).filter((id) => id && id !== record.id);
	return (
		withLock(() => {
			const p = memoryPaths(targetDir);
			const existing = loadStore(targetDir);
			if (existing.records.some((r) => r.hash === record.hash)) {
				return { ok: false, reason: "duplicate" };
			}

			// 维度不一致 = 用户换了嵌入模型，而向量还没重建。
			//
			// 以前这里是把 vectors.f32 整个覆盖成「只有这一条」、meta 写成 count:1 ——
			// 等于换模型的那一刻就把整个向量库（几百条）抹了，而且 records.jsonl 里
			// 记录还在，只是再也没向量了。现在改成：**记录照写、向量不写**，
			// 把「向量要重建」标在 meta 上，交给 reembed 去整库重算。
			const dim = vector.length;
			if (existing.dim !== 0 && existing.dim !== dim) {
				appendFileSync(p.records, `${JSON.stringify(record)}\n`, { mode: 0o600 });
				if (supersedes.length > 0) {
					appendFileSync(p.records, supersedeOpLines(record.id, { ...options, supersedes }), {
						mode: 0o600,
					});
				}
				patchStoreMeta(
					{
						count: existing.records.length + 1,
						staleDim: dim,
						...(options.embedModel === undefined ? {} : { embedModel: options.embedModel }),
					},
					targetDir,
				);
				invalidateStoreCache(targetDir);
				return {
					ok: true,
					record,
					reason: "dim-mismatch",
					...(supersedes.length > 0 ? { superseded: supersedes } : {}),
				};
			}

			appendFileSync(p.records, `${JSON.stringify(record)}\n`, { mode: 0o600 });
			// 取代行写在记录行之后：加载时单遍应用，目标记录肯定已经读到了
			if (supersedes.length > 0) {
				appendFileSync(p.records, supersedeOpLines(record.id, { ...options, supersedes }), {
					mode: 0o600,
				});
			}
			appendFileSync(p.vectors, Buffer.from(vector.buffer.slice(0)), { mode: 0o600 });
			patchStoreMeta(
				{
					dim,
					count: existing.records.length + 1,
					...(options.embedModel === undefined ? {} : { embedModel: options.embedModel }),
				},
				targetDir,
			);
			// 刚写完：缓存必须作废（size 一进一出可能没变，不能等 stat 发现）
			invalidateStoreCache(targetDir);
			return { ok: true, record, ...(supersedes.length > 0 ? { superseded: supersedes } : {}) };
		}, targetDir) ?? { ok: false, reason: "locked" }
	);
}

/** meta.json 写原子化：先写临时文件再 rename，避免半个 JSON。 */
function writeAtomicSync(path: string, data: string): void {
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, data, { mode: 0o600 });
	renameSync(tmp, path);
}

/** 项目名：cwd 的最后两段，够区分又不至于太长。 */
export function projectKey(cwd: string): string {
	const parts = cwd.split("/").filter(Boolean);
	return parts.slice(-2).join("/") || cwd;
}
