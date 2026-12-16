/**
 * 检索：纯 JS 暴力余弦（无向量库）+ 词汇重叠门。
 *
 * ## 为什么必须有「词汇重叠门」
 *
 * 实测 `bge-small-zh-v1.5`（512 维 q8）在这批中文技术短文本上的余弦分布：
 *
 *   相关问题 top: 0.684 / 0.641 / 0.783 / 0.681 / 0.475
 *   无关问题 top: 0.508 / 0.271 / 0.552 / 0.601 / 0.357
 *   记录之间底噪: 0.42 ~ 0.61
 *
 * 无关的 "react 的 useEffect 依赖数组怎么填" 拿到 0.601，**比相关问题的 0.475 还高**。
 * 也就是说：在这个模型 + 这个语料上，绝对余弦阈值既会漏召回又会误注入，
 * 任何单一阈值都分不开。（这也是 reranker 存在的理由，但 1.1GB 我们不要。）
 *
 * 所以改成分工：
 *   - **向量只负责排序**（相对顺序是对的：相关的 4/5 都排第一）
 *   - **词汇重叠负责准入**（技术记忆里几乎总有字面锚点：端口号、文件名、标识符、
 *     报错文本、专有名词）
 *
 * 代价：纯语义同义改写（"plannotator 什么时候弹" ↔ "送审阈值是 800 字符"）会漏。
 * 但漏掉记忆只是少了个提示，误注入错误记忆会直接把 agent 带歪——不对称，选精确。
 */

import { cosine } from "./embed.ts";
import {
	bm25Scores,
	buildBm25Index,
	CJK,
	normalizeScores,
	tokenize,
	type Bm25Index,
} from "./bm25.ts";
import type { LoadedStore } from "./store.ts";
import type { MemoryRecord } from "./types.ts";

export interface Hit {
	record: MemoryRecord;
	/** 融合后的分（有 queryText 时是 RRF；纯向量模式是余弦+加权） */
	score: number;
	/** 词汇重叠命中数，0 表示只靠向量进来的 */
	overlap: number;
	/** 向量那一路的原始分（余弦 + 同项目加权）；给展示/调试用 */
	vectorScore?: number;
	/** BM25 原始分（未归一） */
	bm25?: number;
}

export interface SearchOptions {
	/** 同项目加分，0 表示不加权 */
	projectBoost?: number;
	/** 低于这个分数直接丢（仅排序后截断用，不是准入条件） */
	minScore?: number;
	limit?: number;
	/** 本次会话已注入过的 id，避免同一轮反复推同一条 */
	excludeIds?: Set<string>;
	/** 默认不返回已被取代的记录；想知道「以前的结论」时打开 */
	includeSuperseded?: boolean;
	project?: string;
	/** 原始查询文本。给了才做词汇门；不给就纯向量（测试/调试用） */
	queryText?: string;
	/** 强制要求词汇重叠，默认 queryText 有值时开启 */
	requireLexical?: boolean;
	/** 余弦高到这个程度可以免词汇门（实测几乎不会触发，留作后路） */
	bypassLexicalAbove?: number;
	/** 是否启用 BM25 那一路（默认开）。关掉就是纯向量，行为与加 BM25 之前一致 */
	useBm25?: boolean;
	/** RRF 常数 K：越大，头部两名的差距越被压平（默认 60，业界惯例） */
	rrfK?: number;
}

export const DEFAULT_PROJECT_BOOST = 0.12;
export const DEFAULT_MIN_SCORE = 0.35;
export const DEFAULT_LIMIT = 5;
export const DEFAULT_BYPASS_LEXICAL = 0.82;
/** RRF 常数 K（倒数排名融合）。60 是原论文/业界默认值。 */
export const DEFAULT_RRF_K = 60;

/**
 * 抽线索词：拉丁标识符（>=3 字符）+ 汉字 bigram（去停用 bigram）。
 *
 * 切词规则住在 `bm25.ts`（那边保留重复，BM25 要 term frequency）；
 * 这里只是丢重复 —— 词汇重叠门只关心「有没有共享到某个词」。
 */
export function tokens(text: string): Set<string> {
	return new Set(tokenize(text));
}

/** BM25 索引：按 store 对象缓存（一次检索里 searchMemory / keywordSearch 会共用）。 */
const indexCache = new WeakMap<LoadedStore, Bm25Index>();

function bm25IndexFor(store: LoadedStore): Bm25Index {
	let index = indexCache.get(store);
	if (!index) {
		index = buildBm25Index(
			store.records.map((record) => `${record.title}\n${record.text}\n${record.files.join(" ")}`),
		);
		indexCache.set(store, index);
	}
	return index;
}

/** 查询与记录共享的线索词个数。 */
export function lexicalOverlap(record: MemoryRecord, queryText: string): number {
	const queryTokens = tokens(queryText);
	if (queryTokens.size === 0) return 0;
	const recordTokens = tokens(`${record.title}\n${record.text}\n${record.files.join(" ")}`);
	let shared = 0;
	for (const token of queryTokens) if (recordTokens.has(token)) shared++;
	return shared;
}

/**
 * 查询里的「硬标识符」：拉丁字母/数字标识（openui、render_ui、TraceRecorder）。
 *
 * 为什么单独抽：中文 bigram 门槛形同虚设 —— 「记忆」这种词几乎每条记录都有，
 * 于是「关于 OpenUI 的记忆」能把讲上下文窗口的无关记录也筛进来。
 * 但一旦查询里有 `render_ui` 这种标识符，要求记录真的提到它，精确度立刻不一样。
 */
export function identifierTokens(query: string): string[] {
	const out: string[] = [];
	for (const token of tokens(query)) {
		if (token.length >= 3 && /^[a-z0-9_.-]+$/i.test(token)) out.push(token.toLowerCase());
	}
	return out;
}

/**
 * 有硬标识符时，只留真的提到它的那些命中。
 *
 * 返回 `weak: true` 表示「查询里有明确标识符，却没有一条记录提到它」——
 * 这大概就是没记过，应该老实说没查到，而不是拿相似度 0.6 的噪声充数。
 */
export function filterByIdentifiers(hits: Hit[], query: string): { hits: Hit[]; weak: boolean } {
	const identifiers = identifierTokens(query);
	if (identifiers.length === 0) return { hits, weak: false };
	const precise = hits.filter((hit) => {
		const haystack = `${hit.record.title}\n${hit.record.text}\n${hit.record.files.join(" ")}`.toLowerCase();
		return identifiers.some((identifier) => haystack.includes(identifier));
	});
	if (precise.length > 0) return { hits: precise, weak: false };
	return { hits, weak: true };
}

export function searchMemory(
	store: LoadedStore,
	queryVector: Float32Array,
	options: SearchOptions = {},
): Hit[] {
	const {
		projectBoost = DEFAULT_PROJECT_BOOST,
		minScore = DEFAULT_MIN_SCORE,
		limit = DEFAULT_LIMIT,
		excludeIds,
		includeSuperseded,
		project,
		queryText,
		requireLexical = queryText !== undefined,
		bypassLexicalAbove = DEFAULT_BYPASS_LEXICAL,
		useBm25 = true,
		rrfK = DEFAULT_RRF_K,
	} = options;

	const dim = store.dim;
	if (dim === 0 || queryVector.length !== dim) return [];

	const count = Math.min(store.records.length, Math.floor(store.vectors.length / dim));
	// BM25 只在有 queryText 时算：纯向量模式（没给文本）行为与以前一字不差
	const bm25Raw = queryText === undefined || !useBm25 ? null : bm25Scores(bm25IndexFor(store), tokenize(queryText));
	const bm25Norm = bm25Raw === null ? null : normalizeScores(bm25Raw);

	interface Candidate {
		record: MemoryRecord;
		vectorScore: number;
		bm25Raw: number;
		overlap: number;
	}

	const candidates: Candidate[] = [];
	for (let i = 0; i < count; i++) {
		const record = store.records[i];
		if (excludeIds?.has(record.id)) continue;
		// 被取代的旧结论默认不参与检索：它是证据，不是答案
		if (!includeSuperseded && record.status === "superseded") continue;

		let vectorScore = cosine(store.vectors, queryVector, i * dim, dim);
		if (project && record.project === project) vectorScore += projectBoost;

		const raw = bm25Raw === null ? 0 : (bm25Raw[i] ?? 0);
		const normalized = bm25Norm === null ? 0 : (bm25Norm[i] ?? 0);
		// 准入：向量达标，**或** 词法命中够强（BM25 归一化后 ≥ minScore）。
		// 后者是加 BM25 的意义 —— 精确词命中但向量没够上（缩写、标识符、改写）也能捞回来。
		if (vectorScore < minScore && normalized < minScore) continue;

		const overlap = queryText === undefined ? 0 : lexicalOverlap(record, queryText);
		if (requireLexical && overlap === 0 && vectorScore < bypassLexicalAbove) continue;

		candidates.push({ record, vectorScore, bm25Raw: raw, overlap });
	}

	// 纯向量模式（没给 queryText 或显式关掉 BM25）：分就是余弦(+加权)，和加 BM25 之前一致
	if (bm25Raw === null) {
		return candidates
			.map((c) => ({ record: c.record, score: c.vectorScore, overlap: c.overlap, vectorScore: c.vectorScore }))
			.sort((a, b) => b.score - a.score)
			.slice(0, limit);
	}

	// ── RRF（倒数排名融合）：两路各自排名，再用 1/(K+rank) 合并 ──
	// 为什么用排名而不是「归一化后加权和」：余弦和 BM25 量纲完全不同（0.35~0.85 vs 0~10），
	// 加权和得靠 min-max 归一化，而归一化会被候选取样的极值带偏；排名是尺度无关的。
	const rankVec = new Map<Candidate, number>();
	[...candidates]
		.sort((a, b) => b.vectorScore - a.vectorScore)
		.forEach((c, index) => rankVec.set(c, index + 1));

	const rankLex = new Map<Candidate, number>();
	candidates
		.filter((c) => c.bm25Raw > 0) // 词上一个都没命中的不进词法榜（否则人人有份）
		.sort((a, b) => b.bm25Raw - a.bm25Raw)
		.forEach((c, index) => rankLex.set(c, index + 1));

	const fused = candidates.map((c) => {
		const lexicalRank = rankLex.get(c);
		return {
			record: c.record,
			overlap: c.overlap,
			vectorScore: c.vectorScore,
			bm25: c.bm25Raw,
			score: 1 / (rrfK + (rankVec.get(c) ?? 1)) + (lexicalRank === undefined ? 0 : 1 / (rrfK + lexicalRank)),
		};
	});

	fused.sort((a, b) => b.score - a.score || b.vectorScore - a.vectorScore);
	return fused.slice(0, limit);
}

/**
 * 没有向量时的兜底：纯词法检索，用 BM25 排序。
 *
 * 以前是「共享词数 / 查询词数」—— 没有 IDF、没有 TF 饱和、没有长度归一，
 * 长记录天然占便宜，「端口」和「的」一样重。BM25 把这三样都补上。
 */
export function keywordSearch(
	store: LoadedStore,
	query: string,
	options: SearchOptions = {},
): Hit[] {
	const { limit = DEFAULT_LIMIT, excludeIds, includeSuperseded } = options;
	const queryTerms = tokenize(query);
	if (queryTerms.length === 0) return [];

	const raw = bm25Scores(bm25IndexFor(store), queryTerms);
	const normalized = normalizeScores(raw);

	const hits: Hit[] = [];
	for (let i = 0; i < store.records.length; i++) {
		const record = store.records[i];
		if (excludeIds?.has(record.id)) continue;
		if (!includeSuperseded && record.status === "superseded") continue;
		if ((raw[i] ?? 0) === 0) continue;
		hits.push({ record, score: normalized[i] ?? 0, overlap: lexicalOverlap(record, query) });
	}
	hits.sort((a, b) => b.score - a.score || b.overlap - a.overlap);
	return hits.slice(0, limit);
}

export { CJK };
