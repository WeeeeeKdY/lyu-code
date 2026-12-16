/**
 * 注入块的渲染与预算。
 *
 * 教训来自 claude-mem：注入块必须自己量长度，不能假设「写出去就到了」。它们的
 * hook stdout 超 10000 字符就被整块落盘只剩 2KB 预览，而 hook 仍然报成功。
 * 我们这里按字符硬裁，且**整条丢、绝不切一半**，保证块永远是良构的。
 */

import type { Hit } from "./search.ts";

/**
 * 注入块上限（字符）。
 *
 * 注意：**引擎的 `estimateTokens` 是按 chars/4 算的，对中文会低估 3–4 倍**。
 * 实测一个 1598 字符的块（汉字占 44%）真分词器是 1133 token，而引擎只记 400。
 * 所以这里的注释按真实量级写，别再按 chars/4 想。
 */
export const MAX_BLOCK_CHARS = 1600;
/** 单条记忆最多占多少字符，超了就截断正文（标题永远保留）。 */
export const MAX_ITEM_CHARS = 320;

/**
 * brief 档：注入只负责「提醒你有记忆」，不负责把内容搬全。
 * 2 条 / 400 字符（中文实测 ≈ 300–400 token），深挖交给 `recall` 工具。
 */
export const BRIEF_MAX_BLOCK_CHARS = 400;
export const BRIEF_MAX_ITEM_CHARS = 200;
export const BRIEF_LIMIT = 2;

export interface FormatOptions {
	maxBlockChars?: number;
	maxItemChars?: number;
}

function relTime(ts: number, now = Date.now()): string {
	const days = Math.floor((now - ts) / 86_400_000);
	if (days <= 0) return "今天";
	if (days === 1) return "昨天";
	if (days < 30) return `${days}天前`;
	if (days < 365) return `${Math.floor(days / 30)}个月前`;
	return `${Math.floor(days / 365)}年前`;
}

function renderItem(hit: Hit, maxItemChars: number, now: number): string {
	const { record } = hit;
	const head = `- [${relTime(record.createdAt, now)}·${record.kind}] ${record.title}`;
	const body = record.text.trim();
	if (!body) return head;
	const bullet = `${head}\n  ${body.replace(/\n+/g, " ")}`;
	if (bullet.length <= maxItemChars) return bullet;
	return `${head}\n  ${body.replace(/\n+/g, " ").slice(0, Math.max(0, maxItemChars - head.length - 4))}…`;
}

/**
 * 渲染注入块。放不下就一条条丢最旧的（hits 已按相关度排序，从尾部丢）。
 * 返回空串表示「不值得注入」。
 */
export function formatMemoryBlock(
	hits: Hit[],
	options: FormatOptions = {},
	now = Date.now(),
): string {
	const maxBlockChars = options.maxBlockChars ?? MAX_BLOCK_CHARS;
	const maxItemChars = options.maxItemChars ?? MAX_ITEM_CHARS;
	if (hits.length === 0) return "";

	const header = "## 记忆（来自以往会话，仅供参考）";
	// 按条数平分预算：否则 5 条各自吃满 maxItemChars 就装不进 maxBlockChars，
	// 最后只能丢掉一条——宁可每条短一点，也别少记一条。
	const perItem = Math.max(
		80,
		Math.min(maxItemChars, Math.floor((maxBlockChars - header.length - hits.length) / hits.length)),
	);
	let items = hits.map((h) => renderItem(h, perItem, now));
	while (items.length > 0) {
		const block = `${header}\n${items.join("\n")}`;
		if (block.length <= maxBlockChars) return block;
		items = items.slice(0, -1);
	}
	return "";
}

/**
 * 给 `recall` 工具用的渲染。
 *
 * 与注入块的区别：注入要省字节，这里要把**内容**说清楚 —— 模型拿着它就要能直接判断
 * 「这条是不是我要的那次」。所以带 id、时间、类型、相关度，正文放到 400 字符。
 */
/**
 * 相关度怎么写：两路（向量 / BM25）有原始分就都报出来。
 *
 * 因为 RRF 的融合分是 1/(60+rank) 量级的，全是 0.016~0.033，单看它没有信息量；
 * 真正有意义的是「向量多少、词上命中多少」。
 */
function describeScore(hit: Hit): string {
	// 没有两路原始分（老调用 / 手搓的 Hit）就按原来的写法打分
	if (hit.vectorScore === undefined) return hit.score.toFixed(3);
	const lexical = hit.bm25 && hit.bm25 > 0 ? ` · bm25 ${hit.bm25.toFixed(2)}` : "";
	return `${hit.score.toFixed(3)}（vec ${hit.vectorScore.toFixed(2)}${lexical}）`;
}

export function formatHitsForTool(hits: Hit[], now = Date.now(), bodyChars = 400): string {
	if (hits.length === 0) return "";
	const lines: string[] = [];
	for (const hit of hits) {
		const { record } = hit;
		const when = new Date(record.createdAt).toISOString().slice(0, 10);
		lines.push(
			`- [${record.id.slice(0, 8)}] ${when}（${relTime(record.createdAt, now)}）· ${record.kind} · 相关度 ${describeScore(hit)}`,
			`  ${record.title}`,
		);
		const body = record.text.replace(/\n+/g, " ").trim();
		if (body) lines.push(`  ${body.length > bodyChars ? `${body.slice(0, bodyChars)}…` : body}`);
		// 证据只在 recall 里展开：注入块要省字节，查证要看得见原文
		if (record.evidence) {
			const evidence = record.evidence.replace(/\n+/g, " ").trim();
			if (evidence && evidence !== body) {
				const clipped = evidence.length > 240 ? `${evidence.slice(0, 240)}…` : evidence;
				lines.push(`  证据（原文摘录）：${clipped}`);
			}
		}
		if (record.files.length > 0) lines.push(`  涉及文件：${record.files.slice(0, 4).join("  ")}`);
	}
	return lines.join("\n");
}

/** 给 `/memory search` 的人读渲染。 */
export function formatHitsForHuman(hits: Hit[], now = Date.now()): string {
	if (hits.length === 0) return "没有命中。";
	const lines: string[] = [];
	for (const hit of hits) {
		lines.push(`${describeScore(hit)}  ${relTime(hit.record.createdAt, now)}·${hit.record.kind}  ${hit.record.title}`);
		if (hit.record.files.length > 0) lines.push(`        ${hit.record.files.slice(0, 4).join("  ")}`);
	}
	return lines.join("\n");
}
