#!/usr/bin/env node
/**
 * plannotator 的浏览器启动器：把 URL 交给 Lux-desktop（Paseo）的内置浏览器。
 *
 * 用法（由 PLANNOTATOR_BROWSER 指向它的包装脚本调用）：
 *   node paseo-browser.mjs <url>
 *
 * 为什么走这条路：plannotator 只认 PLANNOTATOR_BROWSER —— 设成一个可执行文件，
 * 它就用 `spawn(它, [url], {detached})` 代替系统浏览器（darwin 上该值含 "/" 且
 * 不以 ".app" 结尾时直接跑）。t3code 那条走的是它注入的 MCP 的 preview_open；
 * Lux-desktop 这边对应的是 paseo daemon 的 agent MCP（`/mcp/agents`），工具是
 * `browser_new_tab` —— 它会把页面开进桌面里那个 workspace 的浏览器面板。
 *
 * 地址与凭据由扩展在 session_start 时从 pi.getMcpServers() 取出来放进环境变量
 * （扩展和 plannotator 子进程共享同一个进程环境，所以这里读得到）：
 *   PLANNOTATOR_PASEO_MCP_URL      例：http://127.0.0.1:6767/mcp/agents?callerAgentId=…
 *   PLANNOTATOR_PASEO_MCP_HEADERS  JSON，例：{"authorization":"Bearer …"}
 *
 * 拿不到、或调用失败：退回系统浏览器。审查页不能因为宿主的事就打不开。
 */

const url = process.argv[2];
if (!url) {
	process.stderr.write("paseo-browser: 用法 node paseo-browser.mjs <url>\n");
	process.exit(2);
}

const MCP_URL = process.env.PLANNOTATOR_PASEO_MCP_URL;
const MCP_HEADERS_RAW = process.env.PLANNOTATOR_PASEO_MCP_HEADERS;
const PROTOCOL = "2025-06-18";
const TIMEOUT_MS = 8000;
/** browser_new_tab 等浏览器 host 注册 webview，实测首次常超时，重试一次。 */
const ATTEMPTS = 2;

function headers() {
	let extra = {};
	if (MCP_HEADERS_RAW) {
		try {
			const parsed = JSON.parse(MCP_HEADERS_RAW);
			if (parsed && typeof parsed === "object") extra = parsed;
		} catch {
			/* 坏 JSON 就当没给，认证会失败，然后退回系统浏览器 */
		}
	}
	return {
		accept: "application/json, text/event-stream",
		"content-type": "application/json",
		"mcp-protocol-version": PROTOCOL,
		...extra,
	};
}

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

/** 对 paseo 的 agent MCP 端点发一次 JSON-RPC 请求。 */
async function rpc(session, id, method, params) {
	const body = { jsonrpc: "2.0", method };
	if (id !== undefined) body.id = id;
	if (params !== undefined) body.params = params;

	const response = await fetch(MCP_URL, {
		method: "POST",
		headers: { ...headers(), ...(session.value ? { "mcp-session-id": session.value } : {}) },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	const nextSession = response.headers.get("mcp-session-id");
	if (nextSession) session.value = nextSession;
	const text = await response.text();
	if (!response.ok) throw new Error(`MCP ${method} ${response.status}: ${text.slice(0, 300)}`);
	return parseBody(text, response.headers.get("content-type") ?? "");
}

/** 调 browser_new_tab，成功返回 true。 */
async function openInDesktop(target) {
	const session = { value: undefined };
	const init = await rpc(session, 1, "initialize", {
		protocolVersion: PROTOCOL,
		capabilities: {},
		clientInfo: { name: "plannotator-paseo-browser", version: "1.0.0" },
	});
	if (init && init.error) throw new Error(init.error.message ?? "initialize failed");
	await rpc(session, undefined, "notifications/initialized", {});

	const result = await rpc(session, 2, "tools/call", {
		name: "browser_new_tab",
		arguments: { url: target },
	});
	if (result && result.error) throw new Error(result.error.message ?? "browser_new_tab failed");
	// 失败时 paseo 不设 isError，而是 structuredContent.ok === false（比如 browser_timeout）——
	// 只看 isError 会把「没开出来」当成功，于是不重试。
	if (result && result.result) {
		if (result.result.isError === true) {
			throw new Error(`browser_new_tab: ${JSON.stringify(result.result).slice(0, 300)}`);
		}
		if (result.result.structuredContent && result.result.structuredContent.ok === false) {
			throw new Error(
				`browser_new_tab: ${result.result.structuredContent.error?.message ?? "ok=false"}`,
			);
		}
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
	if (MCP_URL) {
		for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
			try {
				await openInDesktop(url);
				return;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				process.stderr.write(`paseo-browser: 第 ${attempt} 次打不开（${message}）\n`);
			}
		}
	} else {
		process.stderr.write("paseo-browser: 没有 PLANNOTATOR_PASEO_MCP_URL，退回系统浏览器\n");
	}
	await openSystem(url);
}

main().catch((error) => {
	process.stderr.write(`paseo-browser: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exit(1);
});
