#!/usr/bin/env node
/**
 * trace 查看器：把 `~/.lyu/agent/traces/**` 生成**一个 HTML 文件**，双击就能看。
 *
 *   node trace-view.mjs                     # 读 ~/.lyu/agent/traces，写 trace-report.html
 *   node trace-view.mjs --root <dir> --out <file> --limit 30 --max-chars 2000
 *
 * 页面里：
 *   - 左边：trace 列表（时间 / 模型 / cwd / 步数 / 工具调用 / 耗时），点一个看详情
 *   - 右边：时间线 —— assistant（文本 + 工具调用参数）、tool、result（输出，报错标红），
 *           每步带耗时 / 字符数；每一步可以展开看内容
 *   - 顶部：两个下拉选 A/B 对比 —— 按步对齐，第一处不一致（kind/tool 不同、或一侧报错）
 *           高亮出来。就是「同一道题，A 做对 B 做错，看第一步分叉」。
 *
 * 只做静态文件（无服务器、无依赖）。数据整包内嵌在 HTML 里，所以能直接发给别人看。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clip, indexEntries, renderParts, loadTrace, findTraceFiles, safeReaddir, isDir } from "./trace-store.mjs";
import { renderUi } from "./trace-ui.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
	const out = {
		root: join(homedir(), ".lyu", "agent", "traces"),
		out: join(here, "trace-report.html"),
		limit: 30,
		maxChars: 2000,
		maxEntries: 3000,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--root") out.root = argv[++i];
		else if (a === "--out") out.out = argv[++i];
		else if (a === "--limit") out.limit = Number(argv[++i]) || out.limit;
		else if (a === "--max-chars") out.maxChars = Number(argv[++i]) || out.maxChars;
		else if (a === "--max-entries") out.maxEntries = Number(argv[++i]) || out.maxEntries;
	}
	return out;
}


function main() {
	const opts = parseArgs(process.argv.slice(2));
	const files = findTraceFiles(opts.root);
	const traces = [];
	const skipped = [];
	for (const f of files) {
		let t;
		try { t = JSON.parse(readFileSync(f, "utf8")); } catch { continue; }
		if ((t.entries ?? 0) > opts.maxEntries) { skipped.push({ id: t.traceId ?? t.sessionId, entries: t.entries, file: f }); continue; }
		try { traces.push(loadTrace(f, opts.maxChars)); } catch { /* 跳过坏的 */ }
	}
	traces.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
	const shown = traces.slice(0, opts.limit);

	const html = renderUi({ mode: "static", data: { traces: shown, skipped, total: traces.length, root: opts.root } });
	writeFileSync(opts.out, html);
	console.log(`traces: ${files.length} 个，进报告 ${shown.length} 个，跳过 ${skipped.length} 个（太大）`);
	console.log(`已写入 ${opts.out}`);
}


main();
