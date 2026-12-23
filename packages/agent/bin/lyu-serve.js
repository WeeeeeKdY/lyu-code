#!/usr/bin/env node
/**
 * `lyu serve` —— HTTP + SSE 入口，给 Web / Desktop 前端直连。
 *
 * 和 `lyu acp` 共用同一个 SessionRuntime（单写者串行队列 + 标准事件流），
 * 区别只是传输：那边是 stdio JSON-RPC，这边是 REST + SSE。
 *
 * 端点：
 *   GET    /health                  → { ok: true }
 *   GET    /sessions                → { sessions: [{ sessionId, cwd, title, updatedAt }] }
 *                                   （?cwd=<路径> 只看那个目录的）
 *   POST   /sessions                { cwd, model? } → 201 { sessionId }
 *                                   { sessionId } → 200 接管磁盘上的旧会话
 *   GET    /sessions/:id/events     → SSE（text/event-stream），每条事件一行 data
 *                                   （payload 里带 kind = {domain}.{action} 与 processed_at）
 *   GET    /sessions/:id/state      → { status }（idle / running / completed / failed）
 *   POST   /sessions/:id/prompt     { text } → { accepted: true }
 *                                   （加 ?wait=1 则等这个 turn 结束，回 { stopReason }）
 *   POST   /sessions/:id/cancel     → { ok: true }
 *   POST   /sessions/:id/title      { title } → { title }（改名；不在跑的写 session_info 行）
 *   POST   /sessions/:id/permission { requestId, confirmed, always? } → { ok: true }
 *                                   （回答 SSE 里的 permission_request；always=本次会话都允许）
 *   DELETE /sessions/:id            → { ok: true }（停掉会话进程；?history=1 连会话文件一起删）
 *
 * 另外把**同一套 ACP 方法**挂在 `/acp` 上（Streamable HTTP + WebSocket）：
 * 编辑器/客户端连上来就能用 session/list、session/load、session/prompt 这一整套，
 * 而且看到的是**这个服务里（以及磁盘上）的全部会话**，不用自己再起一个子进程。
 *   POST/GET/DELETE /acp            → ACP over Streamable HTTP
 *   ws://host:port/acp              → ACP over WebSocket
 *
 * 环境变量：
 *   LYU_SERVE_PORT   监听端口（默认 8790）
 *   LYU_SERVE_HOST   监听地址（默认 127.0.0.1；要开放出去得自己设）
 *
 * 发现：起来之后往 `<agentDir>/serve.json` 写一份 `{ pid, host, port, url, acpUrl }`
 * —— 客户端（desktop 的 ACP provider 插件、以后的 `lyu attach`）读它就知道本机有没有在跑的
 * serve。pid 还活着才算数（陈旧文件忽略）；退出时删掉，只删自己那份。
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createNodeHttpHandler, createNodeWebSocketUpgradeHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { WebSocketServer } from "ws";
// dist 用**动态** import：静态 import 会在链接阶段就解析，ensure-dist 那句提示来不及跑
const { getAgentDir } = await import("../dist/config.js");
import { createAcpAgent } from "./runtime/acp-agent.js";
import { activeLock, describeLock } from "./runtime/session-lock.js";
import { appendSessionInfo, deleteSession, findSession, listSessions } from "./runtime/session-store.js";
import { SessionRuntime } from "./runtime/session-runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = createRequire(import.meta.url)("../package.json");

function argValue(flag) {
	const index = process.argv.indexOf(flag);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

const port = Number(argValue("--port") ?? process.env.LYU_SERVE_PORT ?? 8790);
const host = argValue("--host") ?? process.env.LYU_SERVE_HOST ?? "127.0.0.1";

/** 去掉 --port/--host 及其值，剩下的原样传给引擎。 */
function engineArgs(argv) {
	const out = [];
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === "--port" || argv[i] === "--host") {
			i += 1;
			continue;
		}
		out.push(argv[i]);
	}
	return out;
}

const runtime = new SessionRuntime({
	entry: process.env.LYU_SERVE_ENGINE || join(here, "lyu.js"),
	baseArgs: engineArgs(process.argv.slice(2)),
});

/**
 * ACP 端点：每个客户端连接一个独立的 acp-agent（各自往自己的连接推通知），
 * 但它们共享同一个 SessionRuntime —— 也就是共享同一批会话进程与单写者队列。
 */
const acpServer = new AcpServer({
	createAgent: () => {
		const { app, attach } = createAcpAgent({ runtime, version: pkg.version });
		return {
			connect(stream) {
				const connection = app.connect(stream);
				attach(connection);
				return connection;
			},
		};
	},
});
const handleAcpHttp = createNodeHttpHandler(acpServer);
const acpWebSockets = new WebSocketServer({ noServer: true });
const handleAcpUpgrade = createNodeWebSocketUpgradeHandler(acpServer, acpWebSockets);

/** sessionId → Set<res>：SSE 订阅者 */
const subscribers = new Map();

runtime.on("event", (event) => {
	const listeners = subscribers.get(event.sessionId);
	if (!listeners) return;
	const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
	for (const res of listeners) {
		try {
			res.write(payload);
		} catch {
			listeners.delete(res);
		}
	}
});

function json(res, status, body) {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(text);
}

async function readBody(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(chunk);
	if (chunks.length === 0) return {};
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		return null;
	}
}

const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
	const parts = url.pathname.split("/").filter(Boolean);

	// ACP over Streamable HTTP（/acp）。WebSocket 走下面的 upgrade。
	if (url.pathname === "/acp" || url.pathname.startsWith("/acp/")) {
		handleAcpHttp(req, res);
		return;
	}

	if (req.method === "GET" && url.pathname === "/health") {
		return json(res, 200, { ok: true });
	}

	// /sessions
	if (parts[0] === "sessions" && parts.length === 1 && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") ?? undefined;
		const sessions = listSessions({ cwd });
		return json(res, 200, {
			sessions: sessions.map((session) => {
				// 在跑的会话带上状态机当前值；不在这个 serve 里跑的没状态可言（null）
				const status = runtime.sessionStatus(session.sessionId);
				return {
					sessionId: session.sessionId,
					cwd: session.cwd,
					title: session.title ?? null,
					updatedAt: session.updatedAt,
					running: status !== null,
					status,
				};
			}),
		});
	}

	if (parts[0] === "sessions" && parts.length === 1 && req.method === "POST") {
		const body = await readBody(req);
		if (body === null) return json(res, 400, { error: "body 不是 JSON" });
		// 给 sessionId = 接管磁盘上的旧会话（对应 ACP 的 session/load）
		if (typeof body.sessionId === "string" && body.sessionId) {
			const found = findSession(body.sessionId);
			if (!found) return json(res, 404, { error: `找不到会话：${body.sessionId}` });
			// 别的进程占着就不许开（引擎没有锁，这一层只能我们挡）
			const holder = activeLock(found.path);
			if (holder && holder.pid !== process.pid) {
				return json(res, 409, { error: `会话正在被另一个进程使用（${describeLock(holder)}）`, pid: holder.pid });
			}
			try {
				const { sessionId } = await runtime.createSession({
					cwd: found.cwd || body.cwd,
					sessionPath: found.path,
				});
				return json(res, 200, { sessionId });
			} catch (error) {
				if (error?.name === "SessionBusyError") {
					return json(res, 409, { error: error.message, pid: error.owner?.pid });
				}
				throw error;
			}
		}
		if (typeof body.cwd !== "string" || !body.cwd) return json(res, 400, { error: "缺 cwd" });
		const { sessionId } = await runtime.createSession({ cwd: body.cwd, model: body.model });
		return json(res, 201, { sessionId });
	}

	if (parts[0] === "sessions" && parts.length === 3) {
		const id = parts[1];
		const action = parts[2];

		if (action === "events" && req.method === "GET") {
			res.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			res.write(": connected\n\n");
			if (!subscribers.has(id)) subscribers.set(id, new Set());
			subscribers.get(id).add(res);
			const keepalive = setInterval(() => res.write(": ping\n\n"), 15_000);
			req.on("close", () => {
				clearInterval(keepalive);
				subscribers.get(id)?.delete(res);
			});
			return;
		}

		if (action === "prompt" && req.method === "POST") {
			const body = await readBody(req);
			if (body === null) return json(res, 400, { error: "body 不是 JSON" });
			if (typeof body.text !== "string") return json(res, 400, { error: "缺 text" });
			const wait = url.searchParams.get("wait") === "1";
			const promise = runtime.prompt(id, body.text);
			if (!wait) {
				promise.catch(() => {});
				return json(res, 202, { accepted: true });
			}
			try {
				return json(res, 200, { stopReason: await promise });
			} catch (error) {
				return json(res, 409, { error: error instanceof Error ? error.message : String(error) });
			}
		}

		if (action === "title" && req.method === "POST") {
			const body = await readBody(req);
			if (body === null) return json(res, 400, { error: "body 不是 JSON" });
			const title = String(body.title ?? "")
				.replace(/\s+/g, " ")
				.trim();
			if (!title) return json(res, 400, { error: "标题不能为空" });
			if (runtime.hasSession(id)) {
				await runtime.setSessionName(id, title);
				return json(res, 200, { title });
			}
			// 不在跑的会话：直接往会话文件追加 session_info
			const stored = appendSessionInfo(id, title);
			if (!stored) return json(res, 404, { error: `找不到会话：${id}` });
			return json(res, 200, { title: stored });
		}

		// 会话状态（idle / running / completed / failed）。SSE 里也有 session.status 事件，
		// 这个端点给「先连上来问一句现在什么状态」的客户端用。
		if (action === "state" && req.method === "GET") {
			const status = runtime.sessionStatus(id);
			if (status === null) return json(res, 404, { error: `这个会话不在本进程里跑：${id}` });
			return json(res, 200, { sessionId: id, status });
		}

		if (action === "cancel" && req.method === "POST") {
			await runtime.cancel(id);
			return json(res, 200, { ok: true });
		}

		if (action === "permission" && req.method === "POST") {
			const body = await readBody(req);
			if (body === null) return json(res, 400, { error: "body 不是 JSON" });
			if (typeof body.requestId !== "string" || !body.requestId) {
				return json(res, 400, { error: "缺 requestId" });
			}
			const handled = runtime.respondPermission(id, body.requestId, body.confirmed === true, {
				always: body.always === true,
			});
			// 已经超时/已经被回答过：409，让调用方知道这一条没生效
			return json(res, handled ? 200 : 409, handled ? { ok: true } : { error: "没有这条待审批" });
		}
	}

	if (parts[0] === "sessions" && parts.length === 2 && req.method === "DELETE") {
		const id = parts[1];
		// ?history=1：连会话文件一起删（不可逆）。不带参数只停进程 —— 会话还在磁盘上，下次还能 list/load。
		if (url.searchParams.get("history") === "1") {
			const found = findSession(id);
			if (!found) return json(res, 404, { error: `找不到会话：${id}` });
			const holder = activeLock(found.path);
			if (holder && holder.pid !== process.pid) {
				return json(res, 409, { error: `会话正在被另一个进程使用（${describeLock(holder)}）`, pid: holder.pid });
			}
			if (runtime.hasSession(id)) await runtime.disposeSessionAndWait(id);
			if (!deleteSession(id)) return json(res, 404, { error: `删不掉会话文件：${id}` });
			return json(res, 200, { ok: true, deleted: true });
		}
		runtime.disposeSession(id);
		return json(res, 200, { ok: true });
	}

	return json(res, 404, { error: "not found" });
});

// ACP over WebSocket：只接 /acp，别的升级请求直接掐掉
server.on("upgrade", (req, socket, head) => {
	const path = (req.url ?? "").split("?")[0];
	if (path !== "/acp" && !path.startsWith("/acp/")) {
		socket.destroy();
		return;
	}
	handleAcpUpgrade(req, socket, head);
});

/** 发现文件：<agentDir>/serve.json —— 别的进程靠它找到这个 serve（和 workflow-server.json 一个路数）。 */
const serveInfoPath = join(getAgentDir(), "serve.json");

function writeServeInfo(actualPort) {
	try {
		mkdirSync(dirname(serveInfoPath), { recursive: true, mode: 0o700 });
		writeFileSync(
			serveInfoPath,
			JSON.stringify({
				pid: process.pid,
				host,
				port: actualPort,
				url: `http://${host}:${actualPort}`,
				acpUrl: `ws://${host}:${actualPort}/acp`,
				startedAt: new Date().toISOString(),
				version: pkg.version,
			}),
			{ mode: 0o600 },
		);
	} catch (error) {
		// 写不出发现文件不该拦着服务跑，但要说一声（否则客户端找不到还以为没起）
		console.error(`[lyu serve] 写 ${serveInfoPath} 失败：${error instanceof Error ? error.message : String(error)}`);
	}
}

function removeServeInfo() {
	try {
		const current = JSON.parse(readFileSync(serveInfoPath, "utf-8"));
		// 只删自己那份：后来的 serve 可能已经接管了这个文件
		if (current?.pid !== process.pid) return;
		rmSync(serveInfoPath, { force: true });
	} catch {
		/* 没文件就算了 */
	}
}

server.listen(port, host, () => {
	const address = server.address();
	const actualPort = typeof address === "object" && address ? address.port : port;
	writeServeInfo(actualPort);
	console.log(
		`[lyu serve] http://${host}:${actualPort}  （REST+SSE，ACP: /acp 与 ws://${host}:${actualPort}/acp）`,
	);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		removeServeInfo();
		process.exit(0);
	});
}
process.on("exit", () => removeServeInfo());
