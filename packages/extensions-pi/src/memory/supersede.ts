/**
 * 冲突替换：新结论取代旧结论。
 *
 * 为什么需要：记忆最常见的坏法不是「没记住」，是**旧结论骗人** ——
 * 「一次评测一条 trace」被后来的「一个 session 一条 trace」覆盖之后，
 * 两条都还在库里，检索出来模型会拿旧的那条当「上次定的」。
 *
 * 做法刻意保守（错杀比漏杀更难查）：
 *   - 只在**同 project + 同 kind** 里找
 *   - 只取代**更早**的记录（时间倒灌不算冲突）
 *   - **同时**要求余弦 ≥ 0.70 且词汇重叠 ≥ 2
 *   - 最多取代 3 条，且不删除 —— 旧记录标 `superseded`，原文保留
 *
 * 阈值是量出来的，不是拍的（bge-small-zh 实测）：
 *
 *   | 场景 | 余弦 | 共享词 |
 *   |---|---|---|
 *   | 结论被推翻（一次评测一条 → 一个 session 一条） | 0.755 | 2 |
 *   | 结论被推翻（缓存用 Redis → 改用本地文件） | 0.771 | 1 |
 *   | 结论被推翻（注入 2 条 → 5 条） | 0.765 | 4 |
 *   | 不同话题 | 0.431 | 0 |
 *   | **同话题但两条不同事实** | **0.718** | **1** |
 *
 * 看最后一行的教训：**纯相似度根本分不开「结论被推翻」和「同话题的另一个事实」**。
 * 所以自动取代只留高置信的一档（词汇重叠 ≥ 2），其余交给显式 `supersedes` 参数
 * —— 模型刚用 recall 看到过 id，它自己指名要取代哪条，比余弦猜得准。
 *
 * 为什么不放进 store.ts：`embed.ts` 已经 import 了 `store.ts`（为了 MEMORY_DIR），
 * 反向 import 会成环。所以这里做单向依赖：supersede → embed + store。
 */

import { cosine } from "./embed.ts";
import { lexicalOverlap } from "./search.ts";
import type { LoadedStore } from "./store.ts";
import type { MemoryRecord } from "./types.ts";

/** 余弦下限。实测冲突对在 0.75 附近，不同话题 0.43。 */
export const DEFAULT_SUPERSEDE_SIMILARITY = 0.7;
/**
 * 共享词下限。这是**把关的那一道**：同话题的两个不同事实能到 0.718，但共享词通常只有 1。
 * 要求 ≥2 才能把「换了个结论」和「同话题的另一个事实」分开。
 */
export const DEFAULT_SUPERSEDE_MIN_OVERLAP = 2;
/** 一次最多取代几条，避免一条新记录把一串旧记录全带走。 */
const MAX_SUPERSEDE = 3;

/** 读阈值。`0` / `off` 表示关闭冲突替换。 */
export function supersedeThreshold(): number {
	const raw = (process.env.LYU_MEMORY_SUPERSEDE ?? process.env.PI_MEMORY_SUPERSEDE ?? "")
		.trim()
		.toLowerCase();
	if (!raw) return DEFAULT_SUPERSEDE_SIMILARITY;
	if (raw === "off" || raw === "false" || raw === "no") return 0;
	const value = Number(raw);
	if (!Number.isFinite(value)) return DEFAULT_SUPERSEDE_SIMILARITY;
	if (value <= 0) return 0;
	return Math.min(value, 1);
}

export interface SupersedeMatch {
	/** 要被取代的旧记录 id（按相似度降序） */
	ids: string[];
	/** 最高相似度，便于调用方记录/调试 */
	bestScore: number;
}

/**
 * 找出应被 `candidate` 取代的旧记录。
 *
 * `vector` 必须是 candidate 自己的向量，且与 `store` 的维度一致；
 * 维度不一致（换过嵌入模型）时直接返回空 —— 不同模型的向量不可比。
 */
export function findSuperseded(
	store: LoadedStore,
	candidate: MemoryRecord,
	vector: Float32Array,
	threshold = supersedeThreshold(),
	minOverlap = DEFAULT_SUPERSEDE_MIN_OVERLAP,
): SupersedeMatch {
	if (threshold <= 0 || store.dim === 0 || vector.length !== store.dim) {
		return { ids: [], bestScore: 0 };
	}
	const dim = store.dim;
	const count = Math.min(store.records.length, Math.floor(store.vectors.length / dim));
	const scored: { id: string; score: number }[] = [];

	for (let i = 0; i < count; i++) {
		const record = store.records[i];
		if (!record || record.id === candidate.id) continue;
		// 已经失效的不重复标记：supersededBy 保留第一次取代它的那条
		if (record.status === "superseded") continue;
		if (record.project !== candidate.project) continue;
		if (record.kind !== candidate.kind) continue;
		// 只取代更早的；同一毫秒也放过（可能是并发写入，不该互相覆盖）
		if (record.createdAt >= candidate.createdAt) continue;

		const score = cosine(store.vectors, vector, i * dim, dim);
		if (score < threshold) continue;
		// 相似度不够就用共享词把关：同话题的另一个事实过不了这一关
		const overlap = lexicalOverlap(record, `${candidate.title} ${candidate.text}`);
		if (overlap < minOverlap) continue;
		scored.push({ id: record.id, score });
	}

	if (scored.length === 0) return { ids: [], bestScore: 0 };
	scored.sort((a, b) => b.score - a.score);
	return {
		ids: scored.slice(0, MAX_SUPERSEDE).map((entry) => entry.id),
		bestScore: scored[0].score,
	};
}
