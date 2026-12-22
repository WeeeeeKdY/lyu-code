#!/usr/bin/env node
/**
 * trace 动态服务：**每次请求现读 traces 目录** —— 新 trace 落盘，页面几秒后就看到，
 * 不用重新生成 HTML。
 *
 *   node trace-server.mjs                              # 127.0.0.1:4173
 *   node trace-server.mjs --port 4173 --token abc123
 *   node trace-server.mjs --root ~/IdeaProjects/lyu-eval/traces --root ~/.lyu/agent/traces
 *   node trace-server.mjs --allow-tailnet              # 允许 tailscale serve 过来的 tailnet 身份
 *
 * 接口：
 *   GET  /                  页面（前端 fetch 数据；时间线 + A/B 对齐对比，每 5s 轮询列表）
 *   GET  /api/traces        列表（只读 trace.json，便宜）
 *   GET  /api/traces/:id    详情（trace.json + session.jsonl → steps/parts）
 *   POST /trace             上传 trace：NDJSON，首行 manifest（type:"trace"）+ 后面是会话原文
 *   GET  /api/health        健康检查
 *
 * 鉴权（默认就要）：直连 loopback（没有 x-forwarded-for / tailscale-user-login 头）直接放行；
 * 其它一律要 token（`?token=` 或 `Authorization: Bearer`）。`--allow-tailnet` 时，
 * tailscale serve 带过来的 `Tailscale-User-Login` 头也认（说明是你 tailnet 的人）。
 * 没给 --token 时启动随机生成一个并打印出来。
 *
 * 外网看：`tailscale serve --bg 4173` → https://<host>.<tailnet>.ts.net/?token=...
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTrace } from "./trace-store.mjs";
import { renderUi } from "./trace-ui.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
	const out = {
		port: 4173,
		host: "127.0.0.1",
		roots: [join(here, "traces"), join(homedir(), ".lyu", "agent", "traces")],
		uploadRoot: join(here, "traces"),
		token: process.env.LYU_TRACE_TOKEN ?? "",
		allowTailnet: false,
		maxChars: 2000,
		maxEntries: 3000,
	};
	const roots = [];
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--port") out.port = Number(argv[++i]) || out.port;
		else if (a === "--host") out.host = argv[++i];
		else if (a === "--root") roots.push(argv[++i]);
		else if (a === "--upload-root") out.uploadRoot = argv[++i];
		else if (a === "--token") out.token = argv[++i];
		else if (a === "--allow-tailnet") out.allowTailnet = true;
		else if (a === "--max-chars") out.maxChars = Number(argv[++i]) || out.maxChars;
		else if (a === "--max-entries") out.maxEntries = Number(argv[++i]) || out.maxEntries;
	}
	if (roots.length) { out.roots = roots; out.uploadRoot = roots[0]; }
	return out;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.token) opts.token = randomBytes(12).toString("hex");

const isLoopback = (addr) => addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";

/** 直连 loopback = 本机自己敲的；带代理头（tailscale serve 会加）就不算直连。 */
function isDirectLoopback(req) {
	if (!isLoopback(req.socket.remoteAddress ?? "")) return false;
	if (req.headers["x-forwarded-for"]) return false;
	if (req.headers["tailscale-user-login"]) return false;
	return true;
}

function hasToken(url, req) {
	const fromQuery = url.searchParams.get("token");
	if (fromQuery && fromQuery === opts.token) return true;
	const auth = String(req.headers.authorization ?? "");
	if (auth.startsWith("Bearer ") && auth.slice(7).trim() === opts.token) return true;
	return false;
}

function authorized(url, req) {
	if (isDirectLoopback(req)) return true;
	if (hasToken(url, req)) return true;
	if (opts.allowTailnet && req.headers["tailscale-user-login"]) return true;
	return false;
}

/** 扫所有 root 的 trace.json，读出 manifest（不读 session.jsonl —— 列表要便宜）。 */
function listTraces() {
	const out = [];
	const seen = new Set();
	for (const root of opts.roots) {
		let days = [];
		try { days = readdirSync(root).sort().reverse(); } catch { continue; }
		for (const day of days) {
			let ids = [];
			try { ids = readdirSync(join(root, day)); } catch { continue; }
			for (const id of ids) {
				const f = join(root, day, id, "trace.json");
				if (!existsSync(f)) continue;
				let t;
				try { t = JSON.parse(readFileSync(f, "utf8")); } catch { continue; }
				const traceId = t.traceId ?? t.sessionId ?? id;
				if (seen.has(traceId)) continue;
				seen.add(traceId);
				out.push({
					id: traceId,
					sessionId: t.sessionId,
					model: t.model,
					provider: t.provider,
					cwd: t.cwd,
					startedAt: t.startedAt,
					updatedAt: t.updatedAt,
					entries: t.entries,
					toolCalls: t.toolCalls,
					toolErrors: t.toolErrors,
					usage: t.usage,
					wallMs: t.wallMs,
					skipped: (t.entries ?? 0) > opts.maxEntries,
					file: f,
				});
			}
		}
	}
	out.sort((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")));
	return out;
}

function findTrace(id) {
	if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
	for (const root of opts.roots) {
		let days = [];
		try { days = readdirSync(root); } catch { continue; }
		for (const day of days) {
			const f = join(root, day, id, "trace.json");
			if (existsSync(f)) return f;
		}
	}
	return null;
}

/** 收上传：NDJSON，首行 manifest（type:"trace"），后面是会话原文。 */
function handleUpload(body) {
	const lines = body.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length === 0) return { status: 400, json: { error: "empty body" } };
	let manifest;
	try { manifest = JSON.parse(lines[0]); } catch { return { status: 400, json: { error: "first line is not JSON" } }; }
	if (manifest?.type !== "trace" || !manifest?.sessionId) {
		return { status: 400, json: { error: "first line must be a trace manifest with a sessionId" } };
	}
	const id = String(manifest.sessionId);
	if (!/^[A-Za-z0-9._-]+$/.test(id)) return { status: 400, json: { error: "bad sessionId" } };

	const fromFile = String(manifest.sessionFile ?? "").split("/").pop()?.match(/^(\d{4}-\d{2}-\d{2})T/)?.[1];
	const day = fromFile ?? String(manifest.startedAt ?? "").slice(0, 10) ?? new Date().toISOString().slice(0, 10);
	const dir = join(opts.uploadRoot, day, id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "trace.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	writeFileSync(join(dir, "session.jsonl"), `${lines.slice(1).join("\n")}\n`);
	return { status: 201, json: { ok: true, id, dir } };
}

function send(res, status, body, type = "application/json; charset=utf-8") {
	res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
	res.end(body);
}

const server = createServer((req, res) => {
	const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
	const path = url.pathname;

	if (path === "/favicon.ico") { res.writeHead(204); res.end(); return; }
	if (path === "/api/health") return send(res, 200, JSON.stringify({ ok: true, roots: opts.roots, traces: listTraces().length }));
	// 页面外壳不带数据：不过鉴权，页面自己会要 token（否则 401 是一段 JSON，浏览器里看着就是黑屏）
	if (path === "/") {
		return send(res, 200, renderUi({ mode: "dynamic", token: hasToken(url, req) ? opts.token : "" }), "text/html; charset=utf-8");
	}

	if (!authorized(url, req)) {
		return send(res, 401, JSON.stringify({ error: "unauthorized: 需要 ?token= 或 Authorization: Bearer" }));
	}

	if (path === "/api/traces") {
		const list = listTraces().map(({ file, ...rest }) => rest);
		return send(res, 200, JSON.stringify({ traces: list }));
	}

	const m = /^\/api\/traces\/([A-Za-z0-9._-]+)$/.exec(path);
	if (m) {
		const f = findTrace(m[1]);
		if (!f) return send(res, 404, JSON.stringify({ error: "no such trace" }));
		try {
			return send(res, 200, JSON.stringify(loadTrace(f, opts.maxChars)));
		} catch (error) {
			return send(res, 500, JSON.stringify({ error: String(error?.message ?? error) }));
		}
	}

	if (path === "/trace" && req.method === "POST") {
		let body = "";
		req.on("data", (c) => { body += c.toString("utf8"); if (body.length > 64 * 1024 * 1024) req.destroy(); });
		req.on("end", () => {
			const r = handleUpload(body);
			send(res, r.status, JSON.stringify(r.json));
		});
		return;
	}

	return send(res, 404, JSON.stringify({ error: "not found" }));
});


server.listen(opts.port, opts.host, () => {
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : opts.port;
	console.log(`trace 服务已启动: http://${opts.host}:${port}/`);
	console.log(`  根目录: ${opts.roots.join(", ")}`);
	if (opts.token) console.log(`  token: ${opts.token}    外网/非 loopback 访问要带 ?token=<token>`);
	console.log(`  上传: LYU_TRACE_ENDPOINT=http://${opts.host}:${port}/trace  LYU_TRACE_TOKEN=${opts.token}`);
	console.log(`  外网(私有): tailscale serve --bg ${port}   → https://<host>.<tailnet>.ts.net/?token=<token>`);
});
