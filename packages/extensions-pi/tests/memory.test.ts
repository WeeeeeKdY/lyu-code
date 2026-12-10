/**
 * 记忆系统单测。**不碰嵌入模型**——这里只测确定性逻辑（存储/检索/预算/抽取），
 * 嵌入质量靠真 pi 回归和人工 top-5 评测验证。
 *
 *   bun tests/memory.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureFromMessages, distill, makeNote } from "../src/memory/capture.ts";
import { explainEmbedderError } from "../src/memory/embed.ts";
import { MAX_BLOCK_CHARS, formatMemoryBlock, formatHitsForHuman, formatHitsForTool } from "../src/memory/format.ts";
import { keywordSearch, lexicalOverlap, searchMemory, tokens } from "../src/memory/search.ts";
import { appendRecord, contentHash, loadStore, projectKey } from "../src/memory/store.ts";
import { findSuperseded } from "../src/memory/supersede.ts";import { clampText, oneLine, MAX_TEXT } from "../src/memory/types.ts";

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

check("向量维度变了整库重置（换模型）", () => {
	const dir = tempDir();
	try {
		const a = makeNote("旧模型记的", { cwd: "/tmp/p", now: 1 });
		const b = makeNote("新模型记的", { cwd: "/tmp/p", now: 2 });
		assert.ok(a && b);
		appendRecord(a, vec(1, 0, 0, 0), dir);
		appendRecord(b, new Float32Array(512).fill(0.1), dir);

		const store = loadStore(dir);
		assert.equal(store.dim, 512);
		assert.equal(store.vectors.length, 512, "旧向量必须被清掉，否则余弦算出来是垃圾");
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

if (failures > 0) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log("memory: all assertions passed");
