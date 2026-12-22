#!/usr/bin/env node
/**
 * lyu 评测 runner —— 跑一批 case，看「能不能干成活」，顺带记下耗时 / token / 花了多少钱。
 *
 *   node run.mjs                          # 用对话里当前的默认模型，跑全部 case
 *   node run.mjs --model meituan/gemini-4-neon
 *   node run.mjs --only c1-echo,c2-read-file
 *   node run.mjs --clean                  # 用干净的 agent 目录（只有 models.json，不带扩展）
 *   node run.mjs --timeout 120
 *
 * case 是 cases/<id>.json：
 *   {
 *     "id": "c2-read-file",
 *     "prompt": "读 a.txt，只回复里面的数字",
 *     "expect": {
 *       "finalMatches": "^\\s*42\\s*$",        // 最终回复要匹配这个正则
 *       "tools": ["read"],                     // 必须用过的工具（可选）
 *       "file": { "path": "b.txt", "contains": "bar" }   // 跑完后文件里要有（可选）
 *     }
 *   }
 * cases/<id>/workspace/ 存在时，会先拷一份到临时目录再跑（每个 case 都用干净的），
 * 跑完还会核对 expect.file 之类的落盘结果。
 *
 * 指标从 `lyu --mode json` 的事件流里取：最终回复、tool_execution_start 的工具名、
 * message_end 里的 usage（token / cost）、以及墙钟耗时。
 */
import { spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const casesDir = join(here, "cases");

function parseArgs(argv) {
	const out = { model: undefined, only: undefined, clean: false, timeout: 180, label: "default" };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--model") out.model = argv[++i];
		else if (a === "--only") out.only = String(argv[++i]).split(",").map((s) => s.trim()).filter(Boolean);
		else if (a === "--clean") out.clean = true;
		else if (a === "--timeout") out.timeout = Number(argv[++i]) || out.timeout;
		else if (a === "--label") out.label = argv[++i];
	}
	return out;
}

function loadCases() {
	return readdirSync(casesDir)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((f) => JSON.parse(readFileSync(join(casesDir, f), "utf8")));
}

/** 干净的 agent 目录：只有 models.json（模型 provider 还在），不带扩展。 */
function makeCleanAgentDir() {
	const dir = mkdtempSync(join(tmpdir(), "lyu-eval-agent-"));
	const models = join(homedir(), ".lyu", "agent", "models.json");
	if (existsSync(models)) cpSync(models, join(dir, "models.json"));
	return dir;
}

/** 把事件流里的要点抽出来。 */
function summarize(events) {
	let finalText = "";
	let output = 0;
	let input = 0;
	let cost = 0;
	const tools = [];
	for (const ev of events) {
		if (ev.type === "tool_execution_start") tools.push(ev.toolName);
		if (ev.type === "message_end" && ev.message?.role === "assistant") {
			const content = ev.message.content;
			const text = typeof content === "string"
				? content
				: Array.isArray(content)
					? content.filter((b) => b?.type === "text").map((b) => b.text).join("")
					: "";
			if (text.trim()) finalText = text;
			const u = ev.message.usage ?? {};
			input += Number(u.input ?? 0) + Number(u.cacheRead ?? 0) + Number(u.cacheWrite ?? 0);
			output += Number(u.output ?? 0);
			cost += Number(u.cost?.total ?? 0);
		}
	}
	return { finalText: finalText.trim(), tools, usage: { input, output }, cost };
}

function checkExpect(expect, result, workspace) {
	const problems = [];
	if (!expect) return problems;
	if (expect.finalMatches && !new RegExp(expect.finalMatches, "is").test(result.finalText)) {
		problems.push(`最终回复不匹配 /${expect.finalMatches}/：${JSON.stringify(result.finalText.slice(0, 120))}`);
	}
	for (const tool of expect.tools ?? []) {
		if (!result.tools.includes(tool)) problems.push(`没用 ${tool}（用了：${result.tools.join(",") || "无"}）`);
	}
	if (expect.file) {
		const path = join(workspace, expect.file.path);
		if (!existsSync(path)) problems.push(`文件不存在：${expect.file.path}`);
		else {
			const body = readFileSync(path, "utf8");
			if (expect.file.contains && !body.includes(expect.file.contains)) problems.push(`文件里没有 ${JSON.stringify(expect.file.contains)}`);
			if (expect.file.notContains && body.includes(expect.file.notContains)) problems.push(`文件里不该有 ${JSON.stringify(expect.file.notContains)}`);
		}
	}
	return problems;
}

/** eval 的 trace 收到这儿（和日常 ~/.lyu/agent/traces 分开，--clean 时也不会随临时 agent 目录被删）。 */
const evalTracesDir = join(here, "traces");

/** 按 sessionId 在 eval traces 里找 trace.json（日期目录由会话文件名决定，得扫）。 */
function findTraceFile(sessionId) {
	if (!sessionId) return null;
	let days = [];
	try { days = readdirSync(evalTracesDir); } catch { return null; }
	for (const day of days) {
		const f = join(evalTracesDir, day, sessionId, "trace.json");
		if (existsSync(f)) return f;
	}
	return null;
}

function runCase(def, opts, agentDir) {
	return new Promise((resolveRun) => {
		const workspace = mkdtempSync(join(tmpdir(), `lyu-eval-${def.id}-`));
		// 不带 --no-session：有 session 文件才会有 trace（trace-recorder 复制整个会话文件）
		const sessionDir = mkdtempSync(join(tmpdir(), `lyu-eval-session-${def.id}-`));
		const src = join(casesDir, def.id, "workspace");
		if (existsSync(src)) cpSync(src, workspace, { recursive: true });

		const args = ["--mode", "json", "--session-dir", sessionDir, "-p"];
		if (opts.model) args.push("--model", opts.model);
		args.push(def.prompt);

		const env = { ...process.env, LYU_TRACE_DIR: evalTracesDir };
		if (agentDir) env.LYU_CODING_AGENT_DIR = agentDir;

		const startedAt = Date.now();
		const child = spawn("lyu", args, { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
		child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
		const timer = setTimeout(() => {
			timedOut = true;
			try { child.kill("SIGKILL"); } catch {}
		}, (def.timeoutSec ?? opts.timeout) * 1000);

		child.on("close", (code) => {
			clearTimeout(timer);
			const events = [];
			for (const line of stdout.split("\n")) {
				const s = line.trim();
				if (!s.startsWith("{")) continue;
				try { events.push(JSON.parse(s)); } catch {}
			}
			const summary = summarize(events);
			const problems = checkExpect(def.expect, summary, workspace);
			if (timedOut) problems.unshift(`超时（>${def.timeoutSec ?? opts.timeout}s）`);
			if (code !== 0 && !timedOut) problems.unshift(`lyu 退出码 ${code}`);
			const durationMs = Date.now() - startedAt;
			const sessionId = events.find((e) => e.type === "session" && e.id)?.id;
			const traceFile = findTraceFile(sessionId);
			rmSync(workspace, { recursive: true, force: true });
			rmSync(sessionDir, { recursive: true, force: true });
			resolveRun({
				id: def.id,
				passed: problems.length === 0,
				problems,
				durationMs,
				sessionId,
				traceFile,
				...summary,
				stderrTail: stderr.slice(-400),
			});
		});
	});
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	let cases = loadCases();
	if (opts.only) cases = cases.filter((c) => opts.only.includes(c.id));
	if (cases.length === 0) {
		console.error("没有可跑的 case");
		process.exit(1);
	}

	const agentDir = opts.clean ? makeCleanAgentDir() : undefined;
	console.log(`模型: ${opts.model ?? "(默认)"}   用例: ${cases.length}   配置: ${opts.clean ? "干净 agent 目录" : "当前 ~/.lyu/agent"}\n`);

	const results = [];
	for (const def of cases) {
		const r = await runCase(def, opts, agentDir);
		results.push(r);
		const mark = r.passed ? "✓" : "✗";
		console.log(
			`${mark} ${r.id.padEnd(18)} ${String((r.durationMs / 1000).toFixed(1)).padStart(6)}s  ` +
				`in ${String(r.usage.input).padStart(6)}  out ${String(r.usage.output).padStart(5)}  ` +
				`$${r.cost.toFixed(4)}  工具: ${r.tools.join(",") || "-"}` +
				(r.traceFile ? `  trace: ${r.traceFile.replace(evalTracesDir + "/", "")}` : "  (没 trace)"),
		);
		if (!r.passed) for (const p of r.problems) console.log(`    ↳ ${p}`);
	}

	const passed = results.filter((r) => r.passed).length;
	console.log(`\n${passed}/${results.length} 通过`);

	const outDir = join(here, "results");
	mkdirSync(outDir, { recursive: true });
	const file = join(outDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${opts.label}.json`);
	writeFileSync(file, `${JSON.stringify({ model: opts.model ?? "(default)", clean: opts.clean, results }, null, 2)}\n`);
	console.log(`结果已写入 ${file}`);
	if (agentDir) rmSync(agentDir, { recursive: true, force: true });
	process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => {
	console.error(e);
	process.exit(2);
});
