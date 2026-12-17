#!/usr/bin/env node
/**
 * plannotator 的浏览器启动器：把 URL 交给 t3code 的内置浏览器。
 *
 * 用法（由 PLANNOTATOR_BROWSER 指向它的包装脚本调用）：
 *   node t3-browser.mjs <url>
 *
 * 为什么走这条路：plannotator 只认 PLANNOTATOR_BROWSER 这个环境变量 —— 把它设成
 * 一个可执行文件，plannotator 就会 `spawn(它, [url], {detached})` 而不再开系统浏览器
 * （见 @plannotator/pi-extension/server/network.ts 的 openBrowser：darwin 上
 * PLANNOTATOR_BROWSER 含 "/" 且不以 .app 结尾时直接跑它）。
 *
 * 在 t3code 的 Pi provider 里，pi 进程带着 T3_MCP_URL / T3_MCP_BEARER_TOKEN
 * （以及开「Agent browser access」时的 T3_MCP_BROWSER_TOOLS=1），那是 t3code
 * 注入给 agent 的 MCP（工具里就有 preview_open）。所以这里直接打那个 MCP 端点。
 *
 * 拿不到 MCP、或调用失败：退回系统浏览器。审查页不能因为宿主的事就打不开。
 */

const url = process.argv[2];
if (!url) {
	process.stderr.write("t3-browser: 用法 node t3-browser.mjs <url>\n");
	process.exit(2);
}

const MCP_URL = process.env.T3_MCP_URL;
const MCP_TOKEN = process.env.T3_MCP_BEARER_TOKEN;
const BROWSER_TOOLS = process.env.T3_MCP_BROWSER_TOOLS;
const PROTOCOL = "2025-06-18";
const TIMEOUT_MS = 8000;

/** 应答可能是 JSON，也可能是 SSE —— 两种都认。 */
function parseBody(body, contentType) {
	if (body.trim().length === 0) return undefined;
	if (!/text\/event-stream/i.test(contentType)) {
		try {
			return JSON.parse(body);
		} catch {
			return undefined;
		}
	}
	for (const line of body.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("data:")) continue;
		const payload = trimmed.slice(5).trim();
		if (!payload) continue;
		try {
			const parsed = JSON.parse(payload);
			if (parsed && typeof parsed === "object") return parsed;
		} catch {
			/* 读下一条 */
		}
	}
	return undefined;
}

/** 对 t3code 的 MCP 端点发一次 JSON-RPC 请求。 */
async function rpc(session, id, method, params) {
	const body = { jsonrpc: "2.0", method };
	if (id !== undefined) body.id = id;
	if (params !== undefined) body.params = params;

	const response = await fetch(MCP_URL, {
		method: "POST",
		headers: {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			authorization: MCP_TOKEN.startsWith("Bearer ") ? MCP_TOKEN : `Bearer ${MCP_TOKEN}`,
			"mcp-protocol-version": PROTOCOL,
			...(session.value ? { "mcp-session-id": session.value } : {}),
		},
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	const nextSession = response.headers.get("mcp-session-id");
	if (nextSession) session.value = nextSession;
	const text = await response.text();
	if (!response.ok) throw new Error(`MCP ${method} ${response.status}: ${text.slice(0, 300)}`);
	return parseBody(text, response.headers.get("content-type") ?? "");
}

/** 调 preview_open，成功返回 true。 */
async function openInT3code(target) {
	const session = { value: undefined };
	const init = await rpc(session, 1, "initialize", {
		protocolVersion: PROTOCOL,
		capabilities: {},
		clientInfo: { name: "plannotator-t3-browser", version: "1.0.0" },
	});
	if (init && init.error) throw new Error(init.error.message ?? "initialize failed");
	await rpc(session, undefined, "notifications/initialized", {});

	const result = await rpc(session, 2, "tools/call", {
		name: "preview_open",
		arguments: { url: target, open: true },
	});
	if (result && result.error) throw new Error(result.error.message ?? "preview_open failed");
	if (result && result.result && result.result.isError === true) {
		throw new Error(`preview_open: ${JSON.stringify(result.result).slice(0, 300)}`);
	}
	return true;
}

/** 退回系统浏览器（plannotator 原本的默认行为）。 */
async function openSystem(target) {
	const { spawn } = await import("node:child_process");
	const platform = process.platform;
	const cmd = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
	const args = platform === "win32" ? ["/c", "start", "", target] : [target];
	await new Promise((resolve) => {
		const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
		child.once("error", () => resolve(undefined));
		child.once("spawn", () => {
			child.unref();
			resolve(undefined);
		});
	});
}

async function main() {
	if (MCP_URL && MCP_TOKEN && BROWSER_TOOLS === "1") {
		try {
			await openInT3code(url);
			return;
		} catch (error) {
			process.stderr.write(
				`t3-browser: t3code 打不开（${error instanceof Error ? error.message : String(error)}），退回系统浏览器\n`,
			);
		}
	} else {
		process.stderr.write(
			`t3-browser: 没有可用的 t3code MCP（T3_MCP_BROWSER_TOOLS=${BROWSER_TOOLS ?? "未设"}），退回系统浏览器\n`,
		);
	}
	await openSystem(url);
}

main().catch((error) => {
	process.stderr.write(`t3-browser: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
