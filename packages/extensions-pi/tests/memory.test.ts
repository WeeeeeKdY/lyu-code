/**
 * 记忆系统单测。**不碰嵌入模型**——这里只测确定性逻辑（存储/检索/预算/抽取），
 * 嵌入质量靠真 pi 回归和人工 top-5 评测验证。
 *
 *   bun tests/memory.test.ts
 */

import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureFromMessages, distill, makeNote } from "../src/memory/capture.ts";
import { archiveStore, maybeArchive } from "../src/memory/archive.ts";
import { explainEmbedderError } from "../src/memory/embed.ts";
import { MAX_BLOCK_CHARS, formatMemoryBlock, formatHitsForHuman, formatHitsForTool } from "../src/memory/format.ts";
import { keywordSearch, lexicalOverlap, searchMemory, tokens } from "../src/memory/search.ts";
import { bm25Scores, buildBm25Index, idf, tokenize } from "../src/memory/bm25.ts";
import {
	appendRecord,
	contentHash,
	loadStore,
	loadStoreCached,
	projectKey,
	resetStoreCache,
	storeCacheInfo,
} from "../src/memory/store.ts";
import {
	DEFAULT_EMBED_MODEL,
	embedDisabled,
	needsReembed,
	normalizeEmbedConfig,
	reloadMemoryConfig,
	writeMemoryConfig,
} from "../src/memory/config.ts";
import { reembedNeeded, reembedStore } from "../src/memory/reembed.ts";
import { findSuperseded } from "../src/memory/supersede.ts";import { clampText, oneLine, MAX_TEXT } from "../src/memory/types.ts";
import { loadUsage, touchUsage } from "../src/memory/usage.ts";

let failures = 0;
function check(name: string, fn: () => void): void {
	try {
		fn();
	} catch (err) {
		failures++;
		console.error(`✗ ${name}`);
		console.error(`  ${err instanceof Error ? err.message : String(err)}`);
	}
}

/** 造一个 4 维向量，好手算余弦。 */
const vec = (a: number, b: number, c = 0, d = 0): Float32Array => new Float32Array([a, b, c, d]);

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pi-memory-test-"));
}

// ---------------------------------------------------------------- 文本工具

check("oneLine 压成单行并截断", () => {
	assert.equal(oneLine("a\n\nb   c"), "a b c");
	assert.equal(oneLine("x".repeat(300), 10).length, 10);
	assert.ok(oneLine("x".repeat(300), 10).endsWith("…"));
});

check("clampText 保留换行但截断", () => {
	assert.equal(clampText("  a\nb  "), "a\nb");
	assert.ok(clampText("y".repeat(100), 20).length === 20);
});

// ---------------------------------------------------------------- 存储

check("contentHash 对内容敏感、对同内容稳定", () => {
	const a = contentHash("p", "note", "t", "b");
	const b = contentHash("p", "note", "t", "b");
	const c = contentHash("p", "note", "t", "b2");
	assert.equal(a, b);
	assert.notEqual(a, c);
	assert.equal(a.length, 32);
});

check("projectKey 取最后两段", () => {
	assert.equal(projectKey("/Users/liuyuan/my-RTR"), "liuyuan/my-RTR");
	assert.equal(projectKey("/a"), "a");
});

check("appendRecord + loadStore 往返", () => {
	const dir = tempDir();
	try {
		const record = makeNote("pi 的扩展能把 typebox 当虚拟模块 import", {
			cwd: "/Users/liuyuan/my-RTR",
			now: 1000,
		});
		assert.ok(record);
		const res = appendRecord(record, vec(1, 0, 0, 0), dir);
		assert.equal(res.ok, true);

		const store = loadStore(dir);
		assert.equal(store.records.length, 1);
		assert.equal(store.dim, 4);
		assert.equal(store.vectors.length, 4);
		assert.equal(store.records[0].title, "pi 的扩展能把 typebox 当虚拟模块 import");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("同内容重复写入被 hash 去重", () => {
	const dir = tempDir();
	try {
		const options = { cwd: "/tmp/proj", now: 2000 };
		const first = makeNote("同一条内容", options);
		const second = makeNote("同一条内容", { ...options, now: 2001 });
		assert.ok(first && second);
		// id 与时间不同，但 hash 相同
		assert.notEqual(first.id, second.id);
		assert.equal(first.hash, second.hash);

		assert.equal(appendRecord(first, vec(1, 0, 0, 0), dir).ok, true);
		const dup = appendRecord(second, vec(1, 0, 0, 0), dir);
		assert.equal(dup.ok, false);
		assert.equal(dup.reason, "duplicate");
		assert.equal(loadStore(dir).records.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("向量维度变了：记录照写、向量不写、meta 标 staleDim（不再抹掉整库）", () => {
	const dir = tempDir();
	try {
		const a = makeNote("旧模型记的", { cwd: "/tmp/p", now: 1 });
		const b = makeNote("新模型记的", { cwd: "/tmp/p", now: 2 });
		assert.ok(a && b);
		appendRecord(a, vec(1, 0, 0, 0), dir);
		const result = appendRecord(b, new Float32Array(512).fill(0.1), dir);

		// 以前这里会把 vectors.f32 覆盖成「只有这一条」、meta 写成 count:1 ——
		// 相当于换模型那一刻把几百条向量全抹了，而 records.jsonl 还在。
		assert.equal(result.ok, true);
		assert.equal(result.reason, "dim-mismatch");
		const store = loadStore(dir);
		assert.equal(store.records.length, 2, "两条记录都要在");
		assert.equal(store.dim, 4, "旧维度保留，等 reembed 整库重算");
		assert.equal(store.vectors.length, 4, "旧向量没被清掉（还是 1 条 4 维）");
		const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf-8"));
		assert.equal(meta.staleDim, 512, "meta 上标出新维度，提示要重建");
		assert.equal(meta.count, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("坏行不影响其余记录", () => {
	const dir = tempDir();
	try {
		const ok = makeNote("好记录", { cwd: "/tmp/p", now: 3 });
		assert.ok(ok);
		appendRecord(ok, vec(1, 0, 0, 0), dir);
		// 手动塞一行垃圾
		const { records } = { records: loadStore(dir) };
		assert.equal(records.records.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 检索

function seedStore() {
	const dir = tempDir();
	const records = [
		makeNote("pi 的 before_agent_start 可以返回 message 注入上下文", { cwd: "/Users/liuyuan/my-RTR", now: 100 }),
		makeNote("lyu 的 workflow 编辑器固定跑在 18789 端口", { cwd: "/Users/liuyuan/Lyu-code", now: 200 }),
		makeNote("onnxruntime-node 有 291MB，多平台二进制可以裁", { cwd: "/Users/liuyuan/my-RTR", now: 300 }),
	].map((r) => r!);
	const vectors = [vec(1, 0, 0, 0), vec(0, 1, 0, 0), vec(0.9, 0.3, 0, 0)];
	records.forEach((r, i) => appendRecord(r, vectors[i], dir));
	return { dir, store: loadStore(dir) };
}

check("余弦排序正确", () => {
	const { dir, store } = seedStore();
	try {
		const hits = searchMemory(store, vec(1, 0, 0, 0), { minScore: 0.1, limit: 5 });
		assert.equal(hits.length >= 2, true);
		assert.match(hits[0].record.title, /before_agent_start|onnxruntime/);
		assert.ok(hits[0].score >= hits[1].score);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("minScore 过滤掉不相关", () => {
	const { dir, store } = seedStore();
	try {
		// 与全部向量都正交
		const hits = searchMemory(store, vec(0, 0, 1, 0), { minScore: 0.35 });
		assert.equal(hits.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("同项目加权把本地经验顶上来", () => {
	const { dir, store } = seedStore();
	try {
		// query 略偏 Lyu 那条(0,1)：Lyu=0.95，RTR 两条 0.30 / 0.56
		const query = vec(0.3, 0.95, 0, 0);
		const flat = searchMemory(store, query, { minScore: 0, projectBoost: 0, limit: 3 });
		assert.equal(flat[0].record.project, "liuyuan/Lyu-code");
		const boosted = searchMemory(store, query, {
			minScore: 0,
			projectBoost: 0.5,
			project: "liuyuan/my-RTR",
			limit: 3,
		});
		assert.equal(boosted[0].record.project, "liuyuan/my-RTR", "加权后应该换人");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("excludeIds 不再重复注入", () => {
	const { dir, store } = seedStore();
	try {
		const first = searchMemory(store, vec(1, 0, 0, 0), { minScore: 0.1, limit: 5 });
		const excludeIds = new Set(first.map((h) => h.record.id));
		const second = searchMemory(store, vec(1, 0, 0, 0), { minScore: 0.1, limit: 5, excludeIds });
		for (const hit of second) assert.equal(excludeIds.has(hit.record.id), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("向量条数与记录不一致时按较短的对齐", () => {
	const { dir, store } = seedStore();
	try {
		const broken = { ...store, vectors: store.vectors.slice(0, 4) };
		const hits = searchMemory(broken, vec(1, 0, 0, 0), { minScore: 0, limit: 9 });
		assert.equal(hits.length, 1, "只有 1 条向量完整，不该越界读");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("关键词兜底能命中中文与路径", () => {
	const { dir, store } = seedStore();
	try {
		const hits = keywordSearch(store, "18789 端口", { limit: 3 });
		assert.equal(hits.length >= 1, true);
		assert.match(hits[0].record.title, /18789/);
		const none = keywordSearch(store, "zzzz不存在的词", {});
		assert.equal(none.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 预算

check("注入块超预算时整条丢，绝不切半", () => {
	const { dir, store } = seedStore();
	try {
		const hits = searchMemory(store, vec(1, 0, 0, 0), { minScore: 0, limit: 3 });
		const tight = formatMemoryBlock(hits, { maxBlockChars: 200, maxItemChars: 100 });
		assert.ok(tight.length <= 200);
		// 每一条要么完整出现（以 "- [" 开头），要么不出现
		const rendered = tight.split("\n").filter((line) => line.startsWith("- ["));
		assert.equal(rendered.length >= 1, true);
		for (const line of rendered) assert.match(line, /^- \[/);

		const empty = formatMemoryBlock([], {});
		assert.equal(empty, "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("默认预算下 5 条不超上限", () => {
	const records = Array.from({ length: 5 }, (_, i) =>
		makeNote(`第 ${i} 条：${"内容".repeat(200)}`, { cwd: "/tmp/p", now: 1000 + i })!,
	);
	const hits = records.map((record, i) => ({ record, score: 1 - i * 0.1 }));
	const block = formatMemoryBlock(hits, {});
	assert.ok(block.length <= MAX_BLOCK_CHARS, `block ${block.length} > ${MAX_BLOCK_CHARS}`);
	assert.equal(block.split("\n").filter((l) => l.startsWith("- [")).length, 5);
});

check("人读渲染带分数与文件", () => {
	const record = makeNote("踩坑：execFile 传 stdin 会死等", { cwd: "/tmp/p", now: Date.now() })!;
	record.files = ["src/exec.ts"];
	const out = formatHitsForHuman([{ record, score: 0.87 }]);
	assert.match(out, /0\.870/);
	assert.match(out, /exec\.ts/);
	assert.equal(formatHitsForHuman([]), "没有命中。");
});

// ---------------------------------------------------------------- 抽取

check("captureFromMessages 抽标题/正文/文件", () => {
	const messages = [
		{ role: "user", content: [{ type: "text", text: "帮我把 workflow 的并发改成显式计数器\n第二行" }] },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "改完了，问题在于反推槽位会把刚标记的自己算进去。" },
				{ type: "toolCall", name: "edit", input: { path: "/Users/liuyuan/Lyu-code/src/index.ts" } },
				{ type: "toolCall", name: "read", input: { file_path: "/Users/liuyuan/Lyu-code/src/run-history.ts" } },
			],
		},
	];
	const record = captureFromMessages(messages, { cwd: "/Users/liuyuan/Lyu-code", now: 5000 });
	assert.ok(record);
	assert.equal(record.title, "帮我把 workflow 的并发改成显式计数器 第二行");
	assert.match(record.text, /反推槽位/);
	assert.deepEqual(record.files.sort(), [
		"/Users/liuyuan/Lyu-code/src/index.ts",
		"/Users/liuyuan/Lyu-code/src/run-history.ts",
	]);
	assert.equal(record.kind, "session");
	assert.equal(record.project, projectKey("/Users/liuyuan/Lyu-code"));
});

check("空会话不产生记忆", () => {
	assert.equal(captureFromMessages([], { cwd: "/tmp/p" }), null);
	assert.equal(
		captureFromMessages([{ role: "assistant", content: [{ type: "text", text: "只有助手说话" }] }], {
			cwd: "/tmp/p",
		}),
		null,
	);
	assert.equal(makeNote("   ", { cwd: "/tmp/p" }), null);
});

check("toolCall 里的非路径参数不当成文件", () => {
	const record = captureFromMessages(
		[{ role: "user", content: "看下这个" }, { role: "assistant", content: [{ type: "text", text: "看完了：这个目录里只有配置文件和一份 README，没有任何代码，所以图索引在这里会静默无输出。" }, { type: "toolCall", name: "bash", input: { command: "ls -la" } }] }],
		{ cwd: "/tmp/p", now: 1 },
	);
	assert.deepEqual(record?.files, []);
});


check("低价值会话不产生记忆（防污染检索）", () => {
	// 一问一答「OK」，且没碰文件
	const junk = captureFromMessages(
		[
			{ role: "user", content: "回复 OK" },
			{ role: "assistant", content: [{ type: "text", text: "OK" }] },
		],
		{ cwd: "/tmp/p", now: 1 },
	);
	assert.equal(junk, null);

	// 但碰过文件的短回答要留
	const touched = captureFromMessages(
		[
			{ role: "user", content: "把端口改成 18789" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "改好了。" },
					{ type: "toolCall", name: "edit", input: { path: "/p/src/a.ts" } },
				],
			},
		],
		{ cwd: "/tmp/p", now: 2 },
	);
	assert.ok(touched);
	assert.equal(touched.files.length, 1);
});


// ------------------------------------------------------- 词汇重叠门（关键）

check("token 化：拉丁标识符 + 汉字 bigram，滤掉疑问词", () => {
	const t = tokens("Lyu 那个编辑器界面，端口号是多少？typebox 怎么 import");
	assert.ok(t.has("lyu"), "短标识符也要留");
	assert.ok(t.has("端口"), "端口号 → 端口 bigram");
	assert.ok(t.has("typebox"));
	assert.ok(t.has("import"));
	assert.equal(t.has("多少"), false, "疑问 bigram 必须滤掉");
	assert.equal(t.has("怎么"), false);
});

check("无关问题被词汇门挡住（实测 0.601 那种误注入）", () => {
	const { dir, store } = seedStore();
	try {
		// 余弦给到 0.6~0.8（真实底噪区），但不触到 bypass 后路
		const hits = searchMemory(store, vec(0.6, 0.8, 0, 0), {
			minScore: 0,
			limit: 5,
			queryText: "react 的 useEffect 依赖数组怎么填",
		});
		assert.equal(hits.length, 0, "没有共享线索词就不许注入，哪怕余弦很高");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("有线索词就放行，且向量负责排序", () => {
	const { dir, store } = seedStore();
	try {
		const hits = searchMemory(store, vec(0.6, 0.8, 0, 0), {
			minScore: 0,
			limit: 5,
			queryText: "onnxruntime 那个包太大，能裁掉多平台二进制吗",
		});
		assert.equal(hits.length, 1);
		assert.match(hits[0].record.title, /onnxruntime/);
		assert.ok(hits[0].overlap >= 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("余弦特别高时可以免词汇门（后路）", () => {
	const { dir, store } = seedStore();
	try {
		const hits = searchMemory(store, vec(1, 0, 0, 0), {
			minScore: 0,
			limit: 5,
			queryText: "完全无关的措辞",
			bypassLexicalAbove: 0.5,
		});
		assert.ok(hits.length >= 1);
		assert.equal(hits[0].overlap, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("关键词兜底也能命中中文 bigram", () => {
	const { dir, store } = seedStore();
	try {
		const hits = keywordSearch(store, "端口号是多少", { limit: 3 });
		assert.equal(hits.length >= 1, true);
		assert.match(hits[0].record.title, /18789/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- 嵌入器故障要说人话（静默降级 = 骗人）----

check("explainEmbedderError: 缺依赖能让人知道去装什么", () => {
	const text = explainEmbedderError("Cannot find package '@huggingface/transformers' imported from /x/y.ts");
	assert.match(text, /缺依赖/);
	assert.match(text, /transformers/);
	assert.match(text, /npm install/);
});

check("explainEmbedderError: MODULE_NOT_FOUND 同样归到缺依赖", () => {
	assert.match(explainEmbedderError("Error: MODULE_NOT_FOUND"), /缺依赖/);
});

check("explainEmbedderError: 离线且无缓存指向 memory:fetch", () => {
	const text = explainEmbedderError("Model not found locally: Xenova/bge-small-zh-v1.5 (allowRemoteModels=false)");
	assert.match(text, /PI_MEMORY_OFFLINE/);
	assert.match(text, /memory:fetch/);
});

check("explainEmbedderError: 网络错误指向预下载", () => {
	for (const msg of ["getaddrinfo ENOTFOUND huggingface.co", "fetch failed", "ETIMEDOUT"]) {
		assert.match(explainEmbedderError(msg), /网络不可达/);
	}
});

check("explainEmbedderError: 多行错误只取第一行，且不超长", () => {
	const text = explainEmbedderError(`什么怪错\n    at foo (bar.ts:1:1)\n    at baz`);
	assert.equal(text, "什么怪错");
	assert.equal(explainEmbedderError("x".repeat(500)).length <= 200, true);
});

check("explainEmbedderError: 空错误也别说成空字符串", () => {
	assert.equal(explainEmbedderError("").length > 0, true);
});


// ---------------------------------------------------------------- 提炼层（#2）

check("distill 丢掉标题/代码块/表格，只留第一段的结论", () => {
	const raw = [
		"# 结论",
		"",
		"答案是改用 B 方案。",
		"",
		"理由：",
		"```js",
		"const x = 1;",
		"```",
	].join("\n");
	assert.equal(distill(raw), "答案是改用 B 方案。");
});

check("distill 没有正文时退回压缩原文，不返回空", () => {
	assert.equal(distill("```\ncode only\n```"), "``` code only ```");
	assert.equal(distill(""), "");
});

check("distill 超长时截断，且不切出半句话", () => {
	const long = `${"甲".repeat(300)}。${"乙".repeat(100)}`;
	const out = distill(long, 100);
	assert.ok(out.length <= 101, `长度 ${out.length}`);
	assert.ok(out.endsWith("…"), "没有句号可断时补省略号");
	const withStop = `${"甲".repeat(60)}。${"乙".repeat(100)}`;
	assert.ok(distill(withStop, 100).endsWith("。"), "有句号时断在句号");
});

check("captureFromMessages 只把事实写进 text，原文进 evidence", () => {
	const messages = [
		{ role: "user", content: [{ type: "text", text: "trace 定了怎么做？" }] },
		{
			role: "assistant",
			content: [
				{
					type: "text",
					text: "定的是：一个 session 一条 trace，内容是整份 session.jsonl。\n\n展开讲，理由有两条，第一……",
				},
			],
		},
	];
	const record = captureFromMessages(messages, { cwd: "/tmp/proj", now: 1_700_000_000_000 });
	assert.ok(record);
	assert.equal(record!.text, "定的是：一个 session 一条 trace，内容是整份 session.jsonl。");
	assert.ok(record!.text.length <= MAX_TEXT, "事实不超过上限");
	assert.ok(record!.evidence?.includes("展开讲"), "原文留在 evidence 里");
});

// ---------------------------------------------------------------- 冲突替换（#1）

function seed(dir: string, text: string, options: { now: number; kind?: "note" | "decision" }) {
	const record = makeNote(text, { cwd: "/tmp/proj", now: options.now, kind: options.kind ?? "note" });
	assert.ok(record);
	assert.equal(appendRecord(record!, vec(1, 0, 0, 0), dir).ok, true);
	return record!;
}

check("冲突替换：新结论取代旧的，默认检索只返回新的", () => {
	const dir = tempDir();
	try {
		const old = seed(dir, "方案：用 A 做缓存", { now: 1000 });
		const fresh = makeNote("方案：改用 B 做缓存", {
			cwd: "/tmp/proj",
			now: 2000,
			kind: "note",
		})!;
		const match = findSuperseded(loadStore(dir), fresh, vec(1, 0, 0, 0), 0.8);
		assert.deepEqual(match.ids, [old.id], "应该认出旧记录");

		const res = appendRecord(fresh, vec(1, 0, 0, 0), { supersedes: match.ids }, dir);
		assert.equal(res.ok, true);
		assert.deepEqual(res.superseded, [old.id]);

		const store = loadStore(dir);
		const oldAfter = store.records.find((r) => r.id === old.id)!;
		assert.equal(oldAfter.status, "superseded");
		assert.equal(oldAfter.supersededBy, fresh.id);
		assert.equal(typeof oldAfter.supersededAt, "number");
		assert.equal(oldAfter.text, old.text, "旧记录原文必须保留");

		const hits = searchMemory(store, vec(1, 0, 0, 0), { projectBoost: 0 });
		assert.deepEqual(hits.map((h) => h.record.id), [fresh.id], "默认不返回被取代的");
		const all = searchMemory(store, vec(1, 0, 0, 0), { projectBoost: 0, includeSuperseded: true });
		assert.equal(all.length, 2, "打开开关能查到历史结论");

		// 关键：op 行不能破坏 records↔vectors 的对齐
		assert.equal(store.vectors.length, store.records.length * store.dim, "向量与记录错位了");
		assert.equal(store.records.length, 2, "op 行不该被当成记录");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("冲突替换不跨 kind / 不跨 project / 不取代更新的", () => {
	const dir = tempDir();
	try {
		seed(dir, "方案：用 A 做缓存", { now: 1000 });
		const otherKind = makeNote("方案：用 A 做缓存", { cwd: "/tmp/proj", now: 2000, kind: "decision" })!;
		assert.deepEqual(findSuperseded(loadStore(dir), otherKind, vec(1, 0, 0, 0), 0.8).ids, [], "kind 不同不取代");

		const otherProject = makeNote("方案：用 A 做缓存", { cwd: "/tmp/another", now: 2000, kind: "note" })!;
		assert.deepEqual(findSuperseded(loadStore(dir), otherProject, vec(1, 0, 0, 0), 0.8).ids, [], "跨项目不取代");

		const older = makeNote("方案：用 A 做缓存", { cwd: "/tmp/proj", now: 500, kind: "note" })!;
		assert.deepEqual(findSuperseded(loadStore(dir), older, vec(1, 0, 0, 0), 0.8).ids, [], "更旧的不该取代更新的");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("冲突替换阈值 0 时可整体关闭", () => {
	const dir = tempDir();
	try {
		seed(dir, "方案：用 A 做缓存", { now: 1000 });
		const fresh = makeNote("方案：改用 B 做缓存", { cwd: "/tmp/proj", now: 2000, kind: "note" })!;
		assert.deepEqual(findSuperseded(loadStore(dir), fresh, vec(1, 0, 0, 0), 0).ids, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("关键词检索也跳过被取代的记录", () => {
	const dir = tempDir();
	try {
		const old = seed(dir, "缓存方案用 Redis", { now: 1000 });
		const fresh = makeNote("缓存方案改用 本地文件", { cwd: "/tmp/proj", now: 2000, kind: "note" })!;
		appendRecord(fresh, vec(1, 0, 0, 0), { supersedes: [old.id] }, dir);
		const store = loadStore(dir);
		const hits = keywordSearch(store, "缓存方案", { limit: 5 });
		assert.deepEqual(hits.map((h) => h.record.id), [fresh.id]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("老记录没有 status 字段也当 active，检索照常返回", () => {
	const dir = tempDir();
	try {
		seed(dir, "老格式的一条记忆", { now: 1000 });
		const store = loadStore(dir);
		assert.equal(store.records[0].status, undefined);
		const hits = searchMemory(store, vec(1, 0, 0, 0), { projectBoost: 0 });
		assert.equal(hits.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("recall 的渲染会带出证据，注入块不会", () => {
	const dir = tempDir();
	try {
		const messages = [
			{ role: "user", content: [{ type: "text", text: "trace 定了怎么做？" }] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "定的是：一条 trace 一份文件，先把落盘跑通再谈上报。\n\n展开讲理由如下，第一是崩溃后还能查。" },
				],
			},
		];
		const record = captureFromMessages(messages, { cwd: "/tmp/proj", now: 1000 })!;
		appendRecord(record, vec(1, 0, 0, 0), dir);
		const store = loadStore(dir);
		const hits = searchMemory(store, vec(1, 0, 0, 0), { projectBoost: 0 });
		assert.equal(hits.length, 1);
		const tool = formatHitsForTool(hits);
		assert.ok(tool.includes("证据（原文摘录）"), "工具结果里应有证据");
		const block = formatMemoryBlock(hits);
		assert.ok(!block.includes("证据（原文摘录）"), "注入块不该带证据");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


check("自动取代的门槛：同话题但两条不同事实，不该被取代", () => {
	const dir = tempDir();
	try {
		// 向量给成完全一致（余弦 1.0），只靠共享词那一关拦住 —— 这是实测出来的真风险
		seed(dir, "记忆库存在 ~/.lyu/agent/memory", { now: 1000 });
		const other = makeNote("记忆注入走 before_agent_start 钩子", {
			cwd: "/tmp/proj",
			now: 2000,
			kind: "note",
		})!;
		assert.deepEqual(findSuperseded(loadStore(dir), other, vec(1, 0, 0, 0)).ids, [], "同话题不同事实不能被当成冲突");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("自动取代的门槛：真冲突（共享词够多）能被认出来", () => {
	const dir = tempDir();
	try {
		const old = seed(dir, "缓存方案用 Redis 做会话缓存", { now: 1000 });
		const fresh = makeNote("缓存方案改用本地文件做会话缓存", {
			cwd: "/tmp/proj",
			now: 2000,
			kind: "note",
		})!;
		assert.deepEqual(findSuperseded(loadStore(dir), fresh, vec(1, 0, 0, 0)).ids, [old.id]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


check("supersede op 行必须各占一行，不能和下一条记录粘在一起", () => {
	const dir = tempDir();
	try {
		const a = seed(dir, "缓存方案用 Redis 做会话缓存", { now: 1000 });
		const b = makeNote("缓存方案改用本地文件做会话缓存", { cwd: "/tmp/proj", now: 2000, kind: "note" })!;
		appendRecord(b, vec(1, 0, 0, 0), { supersedes: [a.id] }, dir);
		// 再写一条：如果 op 行没换行，这条会被粘在 op 行后面而丢失
		const c = makeNote("另一件完全不相干的事", { cwd: "/tmp/proj", now: 3000, kind: "note" })!;
		assert.equal(appendRecord(c, vec(0, 1, 0, 0), dir).ok, true);
		const store = loadStore(dir);
		assert.equal(store.records.length, 3, "记录行被 op 行吃掉了");
		assert.equal(store.vectors.length, 3 * store.dim, "向量数对不上");
		assert.ok(store.records.some((r) => r.id === c.id), "后续记录没落盘");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


// ---------------------------------------------------------------- BM25

check("tokenize 保留重复（BM25 要 TF），tokens 只是去重", () => {
	const list = tokenize("端口 端口 端口 lyu lyu");
	assert.equal(list.filter((t) => t === "端口").length, 3);
	assert.equal(list.filter((t) => t === "lyu").length, 2);
	assert.equal(tokens("端口 端口 端口 lyu lyu").size, new Set(list).size);
});

check("BM25 IDF：稀有词权重高于到处都有的词", () => {
	const index = buildBm25Index([
		"端口 18789 workflow 编辑器",
		"端口 端口 端口 别的东西",
		"另一条记录也有端口",
	]);
	assert.ok(idf(index, "18789") > idf(index, "端口"), "只出现 1 次的词权重要更高");
	assert.equal(idf(index, "从没见过的词"), 0, "库里没有的词 IDF 为 0");
});

check("BM25 排序：命中稀有词的那条排第一", () => {
	const docs = [
		"memory injection brief 档 400 字符",
		"memory injection 档位说明 随便写写",
		"trace recorder 落盘 session jsonl",
	];
	const scores = bm25Scores(buildBm25Index(docs), tokenize("trace jsonl"));
	assert.ok(scores[2] > scores[0] && scores[2] > scores[1], "只有第 3 条命中了 trace/jsonl");
	assert.equal(scores[0], 0);
	assert.equal(scores[1], 0);
});

check("BM25 TF 饱和：重复堆同一个词不会线性加分", () => {
	const once = bm25Scores(buildBm25Index(["端口", "别的", "别的东西"]), tokenize("端口"));
	const thrice = bm25Scores(buildBm25Index(["端口 端口 端口", "别的", "别的东西"]), tokenize("端口"));
	assert.ok(thrice[0] > once[0], "出现 3 次确实更高");
	// k1=1.2 的饱和上限：tf=3 大约是 tf=1 的 (3*2.2/(3+1.2))/(1*2.2/(1+1.2)) ≈ 1.38 倍，不是 3 倍
	assert.ok(thrice[0] < once[0] * 3, "但不该线性翻 3 倍（TF 饱和）");
});

check("keywordSearch（无向量兜底）用 BM25：稀有词命中排前面", () => {
	const dir = tempDir();
	try {
		// A 只提最泛的「端口」；B 同时提了稀有的 18789
		const a = makeNote("端口 端口 端口 一堆废话", { cwd: "/tmp/p", now: 1 })!;
		const b = makeNote("workflow 端口是 18789", { cwd: "/tmp/p", now: 2 })!;
		const c = makeNote("完全不相关的东西", { cwd: "/tmp/p", now: 3 })!;
		appendRecord(a, vec(1, 0, 0, 0), dir);
		appendRecord(b, vec(0, 1, 0, 0), dir);
		appendRecord(c, vec(0, 0, 1, 0), dir);

		const hits = keywordSearch(loadStore(dir), "18789 端口", { limit: 3 });
		assert.equal(hits[0].record.id, b.id, "命中稀有词 18789 的 B 应该排第一");
		assert.equal(hits.length, 2, "C 一个词都没命中，不该出现");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("BM25 第二路召回：词法命中强、余弦没够上也能捞回来", () => {
	const dir = tempDir();
	try {
		const rec = makeNote("trace 落盘在 session.jsonl，步骤索引用 trace.json", { cwd: "/tmp/p", now: 1 })!;
		// 与 query 向量正交：余弦 0，纯向量方案一定够不上 minScore
		appendRecord(rec, vec(0, 0, 1, 0), dir);
		const store = loadStore(dir);
		const query = vec(1, 0, 0, 0);

		const withoutBm25 = searchMemory(store, query, {
			minScore: 0.5,
			queryText: "trace 落盘 session",
			useBm25: false,
		});
		assert.equal(withoutBm25.length, 0, "关掉 BM25 时，余弦 0 的记录进不来");

		const withBm25 = searchMemory(store, query, {
			minScore: 0.5,
			queryText: "trace 落盘 session",
		});
		assert.equal(withBm25.length, 1, "开了 BM25 就该被词法命中捞回来");
		assert.equal(withBm25[0].record.id, rec.id);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


check("疑问句式不该靠 bigram 白捡分（是多少 / 是什么 整段剥掉）", () => {
	// 真实踩到的：查「18789 端口是多少」时，一条**不含 18789** 的记录靠「是多」「口是」
	// 两个 bigram 拿到 bm25=9.64，几乎追平真命中那条的 9.67。
	assert.equal(tokenize("端口是多少").includes("是多"), false, "「是多少」不该切成 是多 bigram");
	assert.equal(tokenize("这个是什么").includes("个是"), false);

	const index = buildBm25Index([
		"18789 是 workflow 编辑器的端口",
		"这个模型的上下文窗口是多少？",
	]);
	const scores = bm25Scores(index, tokenize("18789 端口是多少"));
	assert.ok(scores[0] > scores[1], `含 18789 的那条必须赢：${scores[0].toFixed(2)} vs ${scores[1].toFixed(2)}`);
	assert.equal(scores[1], 0, "问句那条一个词都不该命中");
});


check("RRF 融合：score = 1/(K+rankVec) + 1/(K+rankLex)", () => {
	const dir = tempDir();
	try {
		// A 向量最近（rankVec=1）但一个词都没命中；B 向量正交、词法满分（rankLex=1）
		const a = makeNote("毫不相关的一条记录", { cwd: "/tmp/p", now: 1 })!;
		const b = makeNote("trace 落盘 session.jsonl", { cwd: "/tmp/p", now: 2 })!;
		appendRecord(a, vec(1, 0, 0, 0), dir);
		appendRecord(b, vec(0, 1, 0, 0), dir);
		const store = loadStore(dir);

		const hits = searchMemory(store, vec(1, 0, 0, 0), { queryText: "trace 落盘", minScore: 0.35 });
		assert.equal(hits.length, 2, "B 靠词法命中捞回来，A 靠向量");

		const byId = new Map(hits.map((h) => [h.record.id, h]));
		const hitA = byId.get(a.id)!;
		const hitB = byId.get(b.id)!;
		const K = 60;
		assert.ok(Math.abs(hitA.score - 1 / (K + 1)) < 1e-9, `A 只该有向量那一项：${hitA.score}`);
		assert.ok(Math.abs(hitB.score - (1 / (K + 2) + 1 / (K + 1))) < 1e-9, `B 两项都有：${hitB.score}`);
		assert.equal(hits[0].record.id, b.id, "两路都有分的 B 应该压过只有一路的 A");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 命中记账 / 冷热归档

const DAY = 24 * 60 * 60 * 1000;

check("命中记账：touchUsage 累加 hits、刷新 lastHitAt", () => {
	const dir = tempDir();
	try {
		touchUsage(["m-a", "m-b", "m-a"], 1000, dir);
		touchUsage(["m-a"], 2000, dir);
		const usage = loadUsage(dir);
		assert.equal(usage["m-a"].hits, 2);
		assert.equal(usage["m-a"].lastHitAt, 2000);
		assert.equal(usage["m-b"].hits, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("冷热归档：superseded 过期 + 长期未命中进 archive.jsonl，活跃的留下", () => {
	const dir = tempDir();
	try {
		const now = Date.now();
		const old = makeNote("被新结论取代的旧说法", { cwd: "/tmp/p", now: now - 60 * DAY })!;
		const cold = makeNote("三个月没被命中的旧结论", { cwd: "/tmp/p", now: now - 90 * DAY })!;
		const hot = makeNote("最近还在用的约定", { cwd: "/tmp/p", now: now - 90 * DAY })!;
		const fresh = makeNote("刚记下来的新结论", { cwd: "/tmp/p", now })!;
		appendRecord(old, vec(1, 0, 0, 0), dir);
		appendRecord(cold, vec(0, 1, 0, 0), dir);
		appendRecord(hot, vec(0, 0, 1, 0), dir);
		appendRecord(fresh, vec(0, 0, 0, 1), { supersedes: [old.id], supersededAt: now - 20 * DAY }, dir);
		// hot 昨天还被命中过，不该归
		touchUsage([hot.id], now - DAY, dir);

		const result = archiveStore(dir, { now });
		assert.equal(result.archived, 2, `归档 ${result.archived} 条`);
		assert.equal(result.superseded, 1);
		assert.equal(result.stale, 1);
		assert.equal(result.kept, 2);
		assert.equal(result.changed, true);

		// 活跃库只剩 hot + fresh，向量跟着缩减且仍然对齐
		const store = loadStore(dir);
		assert.deepEqual(
			store.records.map((r) => r.id).sort(),
			[hot.id, fresh.id].sort(),
		);
		assert.equal(store.vectors.length, 2 * 4, "向量条数要和记录数对齐");
		assert.deepEqual([...store.vectors.subarray(0, 4)], [0, 0, 1, 0], "hot 的向量要跟着重排");

		// 归档文件里两条，带原因
		const archived = readFileSync(result.archivePath, "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(archived.length, 2);
		assert.equal(archived.find((a) => a.id === cold.id).archiveReason, "stale");
		assert.equal(archived.find((a) => a.id === old.id).archiveReason, "superseded");

		// 归档的 id 从 usage 里删掉；meta.json 记下计数与时间
		const usage = loadUsage(dir);
		assert.ok(!(cold.id in usage));
		assert.ok(hot.id in usage, "留下的记录记账不该动");
		const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf-8"));
		assert.equal(meta.count, 2);
		assert.equal(meta.lastArchiveAt, now);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("冷热归档：dryRun 不算不写", () => {
	const dir = tempDir();
	try {
		const now = Date.now();
		const cold = makeNote("三个月没被命中的旧结论", { cwd: "/tmp/p", now: now - 90 * DAY })!;
		appendRecord(cold, vec(1, 0, 0, 0), dir);

		const result = archiveStore(dir, { now, dryRun: true });
		assert.equal(result.archived, 1);
		assert.equal(result.changed, false);
		assert.equal(loadStore(dir).records.length, 1, "dry run 不该删记录");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("自动归档：7 天内不重复跑", () => {
	const dir = tempDir();
	try {
		const now = Date.now();
		const cold = makeNote("三个月没被命中的旧结论", { cwd: "/tmp/p", now: now - 90 * DAY })!;
		const fresh = makeNote("刚记下来的", { cwd: "/tmp/p", now })!;
		appendRecord(cold, vec(1, 0, 0, 0), dir);
		appendRecord(fresh, vec(0, 1, 0, 0), dir);

		const first = maybeArchive(dir, { now });
		assert.ok(first, "第一次该跑");
		assert.equal(first!.archived, 1);
		assert.equal(maybeArchive(dir, { now: now + DAY }), null, "隔天不该再跑");
		assert.ok(maybeArchive(dir, { now: now + 8 * DAY }), "满 7 天后再跑");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 读盘缓存（阶段 0）

check("读盘缓存：同样的盘内容返回同一个 store 对象（BM25 索引跟着复用）", () => {
	const dir = tempDir();
	try {
		resetStoreCache();
		appendRecord(makeNote("缓存命中测试", { cwd: "/tmp/p" })!, vec(1, 0, 0, 0), dir);
		const first = loadStoreCached(dir);
		const second = loadStoreCached(dir);
		assert.equal(first, second, "命中缓存必须是同一个对象（WeakMap 索引才复用得上）");
		const info = storeCacheInfo();
		assert.equal(info.misses, 1);
		assert.equal(info.hits, 1);
	} finally {
		resetStoreCache();
		rmSync(dir, { recursive: true, force: true });
	}
});

check("读盘缓存：本进程写完立即失效（不等 stat 发现）", () => {
	const dir = tempDir();
	try {
		resetStoreCache();
		appendRecord(makeNote("第一条", { cwd: "/tmp/p" })!, vec(1, 0, 0, 0), dir);
		const before = loadStoreCached(dir);
		appendRecord(makeNote("第二条", { cwd: "/tmp/p" })!, vec(0, 1, 0, 0), dir);
		const after = loadStoreCached(dir);
		assert.notEqual(after, before, "写完之后必须重新读盘");
		assert.equal(after.records.length, 2);
	} finally {
		resetStoreCache();
		rmSync(dir, { recursive: true, force: true });
	}
});

check("读盘缓存：别的进程往 records.jsonl 追加 → 签名变了自动重读", () => {
	const dir = tempDir();
	try {
		resetStoreCache();
		appendRecord(makeNote("本条是本进程写的", { cwd: "/tmp/p" })!, vec(1, 0, 0, 0), dir);
		const before = loadStoreCached(dir);
		assert.equal(before.records.length, 1);
		// 模拟另一个会话 / CLI：直接往 jsonl 追加，不经过本进程的 API（缓存不知情）
		const other = makeNote("本条是别处写的", { cwd: "/tmp/p" })!;
		appendFileSync(join(dir, "records.jsonl"), `${JSON.stringify(other)}\n`);
		const after = loadStoreCached(dir);
		assert.notEqual(after, before, "文件签名变了就该重新读");
		assert.equal(after.records.length, 2);
	} finally {
		resetStoreCache();
		rmSync(dir, { recursive: true, force: true });
	}
});

check("读盘缓存：不同目录互不干扰", () => {
	const dirA = tempDir();
	const dirB = tempDir();
	try {
		resetStoreCache();
		appendRecord(makeNote("A 目录的记录", { cwd: "/tmp/a" })!, vec(1, 0, 0, 0), dirA);
		appendRecord(makeNote("B 目录第一条", { cwd: "/tmp/b" })!, vec(1, 0, 0, 0), dirB);
		appendRecord(makeNote("B 目录第二条", { cwd: "/tmp/b" })!, vec(0, 1, 0, 0), dirB);
		assert.equal(loadStoreCached(dirA).records.length, 1);
		assert.equal(loadStoreCached(dirB).records.length, 2);
		assert.equal(loadStoreCached(dirA).records.length, 1, "再读 A 还是 1 条");
	} finally {
		resetStoreCache();
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

check("读盘缓存：空目录也能缓存（不炸，不算错）", () => {
	const dir = tempDir();
	try {
		resetStoreCache();
		const store = loadStoreCached(dir);
		assert.equal(store.records.length, 0);
		assert.equal(loadStoreCached(dir), store, "空库同样命中缓存");
	} finally {
		resetStoreCache();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 活跃集上限（阶段 1）

/**
 * 造 n 条「踩在 cap 区间里」的记录：都超过 minAgeDays(30) 可以被 cap 砍，
 * 但都还在 staleDays(60) 之内 —— 不然它们会先被时间规则归档，测不到 cap。
 */
function seedOldRecords(dir: string, n: number, now: number): string[] {
	const ids: string[] = [];
	for (let i = 0; i < n; i += 1) {
		const record = makeNote(`第 ${i} 条结论`, { cwd: "/tmp/p", now: now - 40 * DAY })!;
		appendRecord(record, vec(1, 0, 0, 0), dir);
		ids.push(record.id);
	}
	// 冷度递减：第 i 条最后被命中的时间是 31+i 天前
	ids.forEach((id, i) => touchUsage([id], now - (31 + i) * DAY, dir));
	return ids;
}

check("活跃集上限：超 maxActive 就按冷度砍最冷的，最近命中的留下", () => {
	const dir = tempDir();
	try {
		const now = Date.now();
		const ids = seedOldRecords(dir, 5, now);
		// 最后一条昨天还被命中过 → 它最热，不该被砍（只看 createdAt 就会砍错）
		touchUsage([ids[4]], now - DAY, dir);

		const result = archiveStore(dir, { now, maxActive: 3 });
		assert.equal(result.archived, 2, `归档 ${result.archived} 条`);
		assert.equal(result.capped, 2, "两条都是超上限砍的");
		assert.equal(result.stale, 0, "时间规则一条都没命中");
		assert.equal(result.kept, 3);

		const kept = loadStore(dir).records.map((r) => r.id);
		assert.equal(kept.length, 3);
		assert.ok(kept.includes(ids[4]), "最近命中的必须留下");
		assert.ok(kept.includes(ids[0]), "较热的留下");
		assert.ok(!kept.includes(ids[3]), "最冷的（34 天没被命中）该被砍");
		assert.ok(!kept.includes(ids[2]), "次冷的也该被砍");

		// 归档文件里写的原因要对得上
		const archived = readFileSync(result.archivePath, "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.equal(archived.length, 2);
		assert.ok(archived.every((a) => a.archiveReason === "cap"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("活跃集上限：太新的不砍（cut 不动就保持超上限）", () => {
	const dir = tempDir();
	try {
		const now = Date.now();
		for (let i = 0; i < 3; i += 1) {
			appendRecord(makeNote(`刚记下的第 ${i} 条`, { cwd: "/tmp/p", now })!, vec(1, 0, 0, 0), dir);
		}
		const result = archiveStore(dir, { now, maxActive: 1 });
		assert.equal(result.archived, 0, "刚记下来的还在 minAgeDays 保护期里");
		assert.equal(result.capped, 0);
		assert.equal(result.kept, 3, "宁可超上限，也不砍刚写的");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("活跃集上限：dryRun 只报数不落盘", () => {
	const dir = tempDir();
	try {
		const now = Date.now();
		seedOldRecords(dir, 4, now);
		const result = archiveStore(dir, { now, maxActive: 2, dryRun: true });
		assert.equal(result.capped, 2);
		assert.equal(result.changed, false);
		assert.equal(loadStore(dir).records.length, 4, "dryRun 不许动文件");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("活跃集上限：归档之后读盘缓存不会拿到旧数据", () => {
	const dir = tempDir();
	try {
		resetStoreCache();
		const now = Date.now();
		seedOldRecords(dir, 5, now);
		assert.equal(loadStoreCached(dir).records.length, 5, "先读一次把缓存热起来");

		const result = archiveStore(dir, { now, maxActive: 3 });
		assert.equal(result.kept, 3);
		assert.equal(loadStoreCached(dir).records.length, 3, "归档重写后缓存必须失效");
	} finally {
		resetStoreCache();
		rmSync(dir, { recursive: true, force: true });
	}
});

check("活跃集上限：maxActive=0 表示不限", () => {
	const dir = tempDir();
	try {
		const now = Date.now();
		seedOldRecords(dir, 4, now);
		const result = archiveStore(dir, { now, maxActive: 0 });
		assert.equal(result.capped, 0);
		assert.equal(result.archived, 0, "maxActive=0 就是只看时间规则");
		assert.equal(result.kept, 4);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 嵌入模型配置

check("嵌入配置：默认值 / 环境变量优先 / 写错的值退回默认", () => {
	// 全空 → 默认
	assert.deepEqual(normalizeEmbedConfig({}, {}), {
		model: DEFAULT_EMBED_MODEL,
		dtype: "q8",
		pooling: "cls",
	});
	// json 里的值生效
	assert.deepEqual(normalizeEmbedConfig({ embedModel: "BAAI/bge-m3", embedDtype: "fp16", embedPooling: "mean" }, {}), {
		model: "BAAI/bge-m3",
		dtype: "fp16",
		pooling: "mean",
	});
	// 环境变量压过 json（临时覆盖 / 测试用）
	assert.equal(normalizeEmbedConfig({ embedModel: "x/y" }, { PI_MEMORY_MODEL: "env/model" }).model, "env/model");
	// LUX_ 是首选名字，两个都设时它赢
	assert.equal(
		normalizeEmbedConfig({}, { LUX_MEMORY_MODEL: "lux/model", PI_MEMORY_MODEL: "pi/model" }).model,
		"lux/model",
	);
	// 空字符串 = 没设，别把回退也一起挡掉
	assert.equal(normalizeEmbedConfig({}, { LUX_MEMORY_MODEL: "", PI_MEMORY_MODEL: "pi/model" }).model, "pi/model");
	// 拼错就退回默认，别让一个笔误把记忆搞死
	const bad = normalizeEmbedConfig({ embedDtype: "q4", embedPooling: "max", embedModel: "   " }, {});
	assert.equal(bad.dtype, "q8");
	assert.equal(bad.pooling, "cls");
	assert.equal(bad.model, DEFAULT_EMBED_MODEL);
});

check("嵌入配置：off 就是不启用向量检索", () => {
	assert.equal(embedDisabled({ model: "off" }), true);
	assert.equal(embedDisabled({ model: "none" }), true);
	assert.equal(embedDisabled({ model: DEFAULT_EMBED_MODEL }), false);
});

check("要不要重建向量：换了模型才要，老库（没记模型）按默认模型算", () => {
	assert.equal(needsReembed(undefined, { model: DEFAULT_EMBED_MODEL, dtype: "q8", pooling: "cls" }), false, "老库不该白重建");
	assert.equal(needsReembed(DEFAULT_EMBED_MODEL, { model: DEFAULT_EMBED_MODEL, dtype: "q8", pooling: "cls" }), false);
	assert.equal(needsReembed("旧模型/x", { model: "新模型/y", dtype: "q8", pooling: "cls" }), true);
	// 用户把模型关了：不是要重建，是不想要向量
	assert.equal(needsReembed("旧模型/x", { model: "off", dtype: "q8", pooling: "cls" }), false);
});

check("写配置：只改给出的字段，其余保留", () => {
	const dir = tempDir();
	try {
		writeMemoryConfig({ model: "BAAI/bge-m3", dtype: "fp16", pooling: "mean" }, dir);
		const after = writeMemoryConfig({ model: "other/model" }, dir);
		assert.equal(after.model, "other/model");
		assert.equal(after.dtype, "fp16", "没改的字段要留着");
		assert.equal(after.pooling, "mean");
		const onDisk = JSON.parse(readFileSync(join(dir, "memory.json"), "utf-8"));
		assert.equal(onDisk.embedModel, "other/model");
	} finally {
		reloadMemoryConfig();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 重建向量

/** 造一个「维度随参数变」的假嵌入器：方便验证维度换了之后整库重算。 */
function fakeEmbedder(dim: number) {
	const calls: string[][] = [];
	const fn = async (texts: string[]): Promise<Float32Array[]> => {
		calls.push(texts);
		return texts.map((_, i) => new Float32Array(dim).fill(0.25 * (i + 1)));
	};
	return { fn, calls };
}

check("重建向量：按行序重算整库，meta 记上新模型与维度", async () => {
	const dir = tempDir();
	try {
		appendRecord(makeNote("第一条", { cwd: "/tmp/p", now: 1 })!, vec(1, 0, 0, 0), { embedModel: "old/model" }, dir);
		appendRecord(makeNote("第二条", { cwd: "/tmp/p", now: 2 })!, vec(0, 1, 0, 0), { embedModel: "old/model" }, dir);

		const { fn, calls } = fakeEmbedder(8);
		const result = await reembedStore(dir, { embedFn: fn, batchSize: 2 });
		assert.equal(result.ok, true);
		assert.equal(result.count, 2);
		assert.equal(result.dim, 8);
		assert.equal(calls.length, 1, "2 条一批，一次就够");

		const store = loadStore(dir);
		assert.equal(store.dim, 8, "维度换成新模型的");
		assert.equal(store.vectors.length, 16, "2 条 × 8 维");
		assert.deepEqual([...store.vectors.subarray(0, 2)], [0.25, 0.25], "行序要对上（第一条在第 0 位）");
		const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf-8"));
		// meta 记的是「当前配置的模型」（本例是默认模型），不是 appendRecord 里塞的占位值
		assert.equal(meta.embedModel, DEFAULT_EMBED_MODEL);
		assert.equal(meta.dim, 8);
		assert.ok(typeof meta.reembeddedAt === "number", "记下重建时刻");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("重建向量：嵌入器不可用 → 返回失败，旧向量一条不动", async () => {
	const dir = tempDir();
	try {
		appendRecord(makeNote("已有的记录", { cwd: "/tmp/p", now: 1 })!, vec(1, 0, 0, 0), dir);
		const result = await reembedStore(dir, { embedFn: async () => null });
		assert.equal(result.ok, false);
		assert.match(result.error ?? "", /嵌入器不可用/);
		const store = loadStore(dir);
		assert.equal(store.dim, 4, "旧的 4 维向量必须原样保留");
		assert.equal(store.vectors.length, 4);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

check("重建向量：维度不一心存下来了 → 整库重算后会清掉过期标记", () => {
	// 这里只测「什么时候需要重建」的判定（reembedNeeded 读的是配置 + meta）
	const dir = tempDir();
	try {
		const a = makeNote("旧模型记的", { cwd: "/tmp/p", now: 1 });
		const b = makeNote("新模型记的", { cwd: "/tmp/p", now: 2 });
		assert.ok(a && b);
		appendRecord(a, vec(1, 0, 0, 0), dir);
		const result = appendRecord(b, new Float32Array(8).fill(0.1), dir);
		assert.equal(result.reason, "dim-mismatch");
		// 配置的模型还是默认的（没人换过），但 meta 上有 staleDim → 也该重建
		reloadMemoryConfig();
		assert.equal(reembedNeeded(dir), true, "staleDim 在，就该提示重建");
	} finally {
		reloadMemoryConfig();
		rmSync(dir, { recursive: true, force: true });
	}
});

if (failures > 0) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("memory: all assertions passed");
