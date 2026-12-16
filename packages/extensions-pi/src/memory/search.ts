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
	score: number;
	/** 词汇重叠命中数，0 表示只靠向量进来的 */
	overlap: number;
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
	/** BM25 在最终分里的权重（0 = 关掉 BM25，只按向量排） */
	bm25Weight?: number;
}

export const DEFAULT_PROJECT_BOOST = 0.12;
export const DEFAULT_MIN_SCORE = 0.35;
export const DEFAULT_LIMIT = 5;
export const DEFAULT_BYPASS_LEXICAL = 0.82;
/** BM25 加成权重：和 DEFAULT_PROJECT_BOOST(0.12) 一个量级——能翻近似的排序，翻不动强余弦差。 */
export const DEFAULT_BM25_WEIGHT = 0.15;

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
		bm25Weight = DEFAULT_BM25_WEIGHT,
	} = options;

	const dim = store.dim;
	if (dim === 0 || queryVector.length !== dim) return [];

	const count = Math.min(store.records.length, Math.floor(store.vectors.length / dim));
	// BM25 只在有 queryText 时算：纯向量模式（没给文本）行为与以前一字不差
	const bm25 =
		queryText === undefined || bm25Weight <= 0
			? null
			: normalizeScores(bm25Scores(bm25IndexFor(store), tokenize(queryText)));

	const hits: Hit[] = [];
	for (let i = 0; i < count; i++) {
		const record = store.records[i];
		if (excludeIds?.has(record.id)) continue;
		// 被取代的旧结论默认不参与检索：它是证据，不是答案
		if (!includeSuperseded && record.status === "superseded") continue;

		let vectorScore = cosine(store.vectors, queryVector, i * dim, dim);
		if (project && record.project === project) vectorScore += projectBoost;

		const lexicalScore = bm25 === null ? 0 : (bm25[i] ?? 0);
		// 准入：向量达标，**或** 词法命中够强（BM25 归一化后 ≥ minScore）。
		// 后者是加 BM25 的意义 —— 精确词命中但向量没够上（缩写、标识符、改写）也能捞回来。
		if (vectorScore < minScore && lexicalScore < minScore) continue;

		const overlap = queryText === undefined ? 0 : lexicalOverlap(record, queryText);
		if (requireLexical && overlap === 0 && vectorScore < bypassLexicalAbove) continue;

		hits.push({ record, score: vectorScore + bm25Weight * lexicalScore, overlap });
	}

	hits.sort((a, b) => b.score - a.score);
	return hits.slice(0, limit);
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
