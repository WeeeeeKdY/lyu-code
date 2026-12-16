/**
 * BM25（Okapi）—— 给「词汇检索」一个像样的打分。
 *
 * 之前的关键词兜底是 `overlap / queryTokens.size`，也就是「共享了几个词」：
 *   - **没有 IDF**：「端口」和「的」一样重
 *   - **没有 TF 饱和**：出现 10 次和出现 1 次差不多
 *   - **没有文档长度归一**：长记录天然占便宜
 *
 * BM25 三样都给：idf × tf×(k1+1)/(tf + k1×(1-b+b×dl/avgdl))。
 *
 * 分词规则与 `search.ts` 的 `tokens()` **完全一致**（拉丁标识符 ≥3 字符 + 汉字 bigram，
 * 去停用 bigram）—— 唯一的区别是这里**保留重复**（BM25 要 term frequency），
 * 所以两个函数共用这一份实现：`tokens()` 只是把它塞进 Set。
 *
 * 中文没有空格，拿 bigram 当词元是零依赖的常规做法；对「端口号 / 端口」这类技术词够准。
 * 代价是 bigram 共享面比整词大，IDF 会把「什么」「怎么」这种高频 bigram 自然压下去
 * （停用表再删一层）。
 */

/** 高频疑问词造出来的 bigram，命中它们不算线索。 */
const STOP_BIGRAMS = new Set([
	"什么", "怎么", "怎样", "如何", "哪个", "哪些", "多少", "是否", "是不", "不是",
	"可以", "我们", "你们", "这个", "那个", "这些", "那些", "一下", "帮我", "能不",
	"需要", "应该", "现在", "还是", "或者", "以及", "因为", "所以", "但是", "如果",
	"时候", "地方", "东西", "问题", "一个", "有没", "没有", "知道", "告诉", "看看",
]);

const CJK = /\p{Script=Han}/u;

/**
 * 疑问句式短语：切 bigram 前整段剥掉。
 *
 * 为什么不能只靠 STOP_BIGRAMS：查询「18789 端口是多少」按 bigram 切出来是
 * 18789 / 端口 / 口是 / 是多 —— `是多少` 被拆散成两个垃圾 bigram，
 * 而任何含「…是多少？」的记录都能白捡这两分。实测一条**不含 18789** 的记录
 * 靠这两个 bigram 拿到 bm25=9.64，几乎追平真正命中 18789 的 9.67。
 * 所以这里先按短语剥，再切 bigram。
 */
const QUESTION_PHRASES = [
	"是多少", "是什么", "在哪里", "在哪儿", "有没有", "是不是", "能不能", "可不可以",
	"为什么", "怎么样", "怎么", "什么", "如何", "哪个", "哪些", "多少", "是否",
];

function stripQuestionPhrases(lower: string): string {
	let out = lower;
	for (const phrase of QUESTION_PHRASES) out = out.split(phrase).join(" ");
	return out;
}

/** Okapi BM25 的两个标准参数：k1 控制 TF 饱和速度，b 控制长度归一的强度。 */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

/**
 * 切词，**保留重复**（term frequency）。
 * 与 `search.ts: tokens()` 同一套规则，那边只是 `new Set(tokenize(text))`。
 */
export function tokenize(text: string): string[] {
	const out: string[] = [];
	const lower = stripQuestionPhrases(text.toLowerCase());

	for (const word of lower.match(/[a-z0-9][a-z0-9_.\-/]{2,}/g) ?? []) out.push(word);

	for (const run of lower.match(/\p{Script=Han}+/gu) ?? []) {
		for (let i = 0; i + 1 < run.length; i++) {
			const bigram = run.slice(i, i + 2);
			if (!STOP_BIGRAMS.has(bigram)) out.push(bigram);
		}
	}
	return out;
}

export interface Bm25Index {
	/** 每条文档的 term frequency：term → 出现次数 */
	tf: Map<string, number>[];
	/** term → 出现在多少条文档里（document frequency） */
	df: Map<string, number>;
	/** 每条文档的词元数 */
	len: number[];
	avgdl: number;
	n: number;
}

export function buildBm25Index(docs: string[]): Bm25Index {
	const tf: Map<string, number>[] = [];
	const df = new Map<string, number>();
	const len: number[] = [];

	for (const doc of docs) {
		const terms = tokenize(doc);
		const counts = new Map<string, number>();
		for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
		tf.push(counts);
		len.push(terms.length);
		for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
	}

	const total = len.reduce((sum, value) => sum + value, 0);
	return {
		tf,
		df,
		len,
		avgdl: docs.length > 0 ? total / docs.length : 0,
		n: docs.length,
	};
}

/**
 * IDF（Lucene 那版，恒为正）。
 *
 * 经典写法 `ln((N - n + 0.5)/(n + 0.5))` 在 term 出现在一半以上文档时会变负 ——
 * 小语料（几十条记忆）里很常见，负权重会把「命中」变成惩罚。所以外面套一层 `ln(1 + ...)`。
 */
export function idf(index: Bm25Index, term: string): number {
	const docFreq = index.df.get(term) ?? 0;
	if (docFreq === 0) return 0;
	return Math.log(1 + (index.n - docFreq + 0.5) / (docFreq + 0.5));
}

/** 对每条文档算 BM25 原始分（未归一，0 分表示词上一个都没命中）。 */
export function bm25Scores(index: Bm25Index, query: string[]): number[] {
	const scores = new Array<number>(index.n).fill(0);
	if (index.n === 0 || query.length === 0) return scores;

	const seen = new Map<string, number>();
	for (const term of query) seen.set(term, (seen.get(term) ?? 0) + 1);

	for (const [term, queryFreq] of seen) {
		const weight = idf(index, term);
		if (weight === 0) continue;
		for (let i = 0; i < index.n; i++) {
			const termFreq = index.tf[i].get(term) ?? 0;
			if (termFreq === 0) continue;
			const dl = index.len[i];
			const norm = dl > 0 && index.avgdl > 0 ? dl / index.avgdl : 1;
			const tfPart = (termFreq * (BM25_K1 + 1)) / (termFreq + BM25_K1 * (1 - BM25_B + BM25_B * norm));
			scores[i] += weight * tfPart * queryFreq;
		}
	}
	return scores;
}

/** 归一化到 [0,1]：除以本次候选里的最高分。没有命中时返回全 0。 */
export function normalizeScores(scores: number[]): number[] {
	let max = 0;
	for (const score of scores) if (score > max) max = score;
	if (max === 0) return scores.map(() => 0);
	return scores.map((score) => score / max);
}

export { CJK };
