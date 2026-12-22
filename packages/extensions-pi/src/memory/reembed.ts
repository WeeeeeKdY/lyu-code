/**
 * 重建向量：用户换了嵌入模型之后，旧向量就不可比了（维度可能都不一样），
 * 必须整库重算一遍。这是「embedding 模型可配置」这条路上唯一的重活。
 *
 * 为什么不能简单「用新模型接着写」：`vectors.f32` 是按 records 行序拼的
 * Float32 数组，mix 两种维度的向量进去，余弦就是垃圾（甚至越界读到别的记录）。
 * 所以要么全换，要么不动 —— 这里选全换，而且**先写临时文件再 rename**：
 * 中途挂了顶多白算一遍，不会留下半截向量库。
 *
 * `embedFn` 可注入：单测不该为了「重建向量」去拉 23MB 模型。
 */

import { renameSync, writeFileSync } from "node:fs";
import {
	MEMORY_DIR,
	invalidateStoreCache,
	loadStore,
	memoryPaths,
	patchStoreMeta,
	readStoreMeta,
} from "./store.ts";
import { loadMemoryConfig } from "./config.ts";

/** 嵌入函数：给一批文本，回同样条数的向量（失败返回 null）。 */
export type EmbedFn = (texts: string[]) => Promise<Float32Array[] | null>;

export interface ReembedOptions {
	/** 覆盖嵌入器（测试用）。默认用 embed.ts 的真实模型 */
	embedFn?: EmbedFn;
	/** 每批条数：太大占内存，太小模型调用次数多（默认 16） */
	batchSize?: number;
	onProgress?: (done: number, total: number) => void;
}

export interface ReembedResult {
	ok: boolean;
	/** 重算了多少条 */
	count: number;
	/** 新维度（0 = 没算成） */
	dim: number;
	/** 用的是哪个模型 */
	model: string;
	error?: string;
}

/** 记录 → 送去嵌入的文本（和 capture/persist 入库时用的是同一种拼法）。 */
function recordText(record: { title: string; text: string }): string {
	return `${record.title}\n${record.text}`;
}

/**
 * 整库重建向量。
 *
 * 注意：`loadStore` 用的是**不带缓存**的那个 —— 这是写路径，必须看盘上的真身。
 */
export async function reembedStore(
	dir = MEMORY_DIR,
	options: ReembedOptions = {},
): Promise<ReembedResult> {
	const model = loadMemoryConfig().model;
	const store = loadStore(dir);
	const records = store.records;
	const paths = memoryPaths(dir);

	if (records.length === 0) {
		// 空库：没什么可重算的，但 meta 要记上「这台模型」（不然下次还会判成要重建）
		patchStoreMeta({ dim: 0, count: 0, embedModel: model, reembeddedAt: Date.now() }, dir);
		invalidateStoreCache(dir);
		return { ok: true, count: 0, dim: 0, model };
	}

	let embedFn = options.embedFn;
	if (!embedFn) {
		const { embedMany } = await import("./embed.ts");
		embedFn = (texts: string[]) => embedMany(texts);
	}

	const batchSize = Math.max(1, Math.floor(options.batchSize ?? 16));
	const vectors: Float32Array[] = [];
	let dim = 0;

	for (let start = 0; start < records.length; start += batchSize) {
		const batch = records.slice(start, start + batchSize);
		const out = await embedFn(batch.map(recordText));
		if (!out || out.length !== batch.length) {
			// 嵌入器不可用（没网 / 没装依赖 / 模型下不来）：整库不动，让上层降级成关键词
			return {
				ok: false,
				count: 0,
				dim: 0,
				model,
				error: "嵌入器不可用，向量未重建（检索暂时退化为关键词）",
			};
		}
		for (const vector of out) {
			if (vector.length === 0) {
				return { ok: false, count: 0, dim: 0, model, error: "嵌入器返回了空向量" };
			}
			if (dim === 0) dim = vector.length;
			if (vector.length !== dim) {
				return {
					ok: false,
					count: 0,
					dim,
					model,
					error: `同一批里的向量维度不一致（${dim} vs ${vector.length}）`,
				};
			}
			vectors.push(vector);
		}
		options.onProgress?.(Math.min(start + batch.length, records.length), records.length);
	}

	// 按行序拼成一整块，先写临时文件再 rename
	const bank = new Float32Array(vectors.length * dim);
	vectors.forEach((vector, index) => bank.set(vector, index * dim));
	const tmp = `${paths.vectors}.tmp-${process.pid}`;
	writeFileSync(tmp, Buffer.from(bank.buffer), { mode: 0o600 });
	renameSync(tmp, paths.vectors);

	patchStoreMeta(
		{
			dim,
			count: records.length,
			embedModel: model,
			reembeddedAt: Date.now(),
			// 维度不一致时挂在 meta 上的标记，重建完就该摘掉
			staleDim: undefined,
		},
		dir,
	);
	invalidateStoreCache(dir);
	return { ok: true, count: records.length, dim, model };
}

/** 盘上的向量是不是过期了（需要重建）。给 session_start / /memory 显示用。 */
export function reembedNeeded(dir = MEMORY_DIR): boolean {
	const store = loadStore(dir);
	if (store.records.length === 0) return false;
	const configured = loadMemoryConfig().model;
	// 用户把模型关了：不是「要重建」，是「不要向量」—— 别自作主张去拉模型
	if (!configured || configured === "off") return false;
	const meta = readStoreMeta(dir);
	// 换过模型（meta 记的模型对不上），或者维度不一致分支留下的 staleDim 标记
	if (meta.embedModel && meta.embedModel !== configured) return true;
	if (typeof meta.staleDim === "number" && meta.staleDim > 0) return true;
	return false;
}
