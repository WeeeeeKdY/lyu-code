/**
 * 在 Lux-desktop（Paseo）里把 plannotator 的审查页开进桌面的内置浏览器。
 *
 * 机制和 t3code 那条一样（见 t3-browser.ts）：plannotator 只认 PLANNOTATOR_BROWSER
 * 这个环境变量，设成一个可执行文件就用它代替系统浏览器。差别只在「去哪儿开」：
 *
 *   t3code        → 它注入的 MCP（T3_MCP_URL / T3_MCP_BEARER_TOKEN）里的 preview_open
 *   Lux-desktop   → paseo daemon 的 agent MCP（…/mcp/agents）里的 browser_new_tab
 *
 * paseo 的地址和凭据不在环境变量里（只有 PASEO_HOME / PASEO_AGENT_ID / PASEO_WORKSPACE_ID
 * / PASEO_CLI），得从 `pi.getMcpServers()` 里取那条 `paseo` 服务器的 url + headers ——
 * 所以这一步要拿得到 pi。取到之后塞进环境变量（PLANNOTATOR_PASEO_MCP_URL /
 * PLANNOTATOR_PASEO_MCP_HEADERS），由 paseo-browser.mjs 去发 JSON-RPC：扩展和 plannotator
 * 子进程共享同一个进程环境，所以子进程读得到。
 *
 * 只有在这个进程真的是 paseo 拉起的（有 PASEO_AGENT_ID）时才动，其它环境一点都不碰。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./agent-dir.ts";
import type { McpServerLike } from "./pi-types.ts";

const WRAPPER_NAME = "plannotator-paseo-browser";
const DEFAULT_MCP_PATH = "/mcp/agents";

/** 这个 pi 进程是不是 Lux-desktop（paseo daemon）拉起的。 */
export function isInPaseoDesktop(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.PASEO_AGENT_ID?.trim());
}

/** 同目录下那个真正干活的脚本（发 JSON-RPC 调 browser_new_tab）。 */
export function launcherScriptPath(): string | undefined {
	try {
		const path = fileURLToPath(new URL("./paseo-browser.mjs", import.meta.url));
		return existsSync(path) ? path : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 从 pi 注册的 MCP 服务器里找出 paseo 那条（agent MCP）。
 *
 * 认名字（`paseo`）优先；退一步认 url 里带 `/mcp/agents` 的 —— 名字将来改了也不至于失联。
 */
export function paseoMcpEndpoint(
	servers: readonly McpServerLike[] | undefined,
	env: NodeJS.ProcessEnv = process.env,
): { url: string; headers: Record<string, string> } | undefined {
	if (!Array.isArray(servers)) return undefined;
	const withUrl = servers.filter((server): server is McpServerLike & { config: { url: string } } =>
		typeof server?.config?.url === "string" && server.config.url.length > 0,
	);
	if (withUrl.length === 0) return undefined;

	const byName = withUrl.find((server) => /^paseo(-|_|$)/i.test(String(server.name ?? "")));
	const byPath = withUrl.find((server) => server.config.url.includes(DEFAULT_MCP_PATH));
	const picked = byName ?? byPath;
	if (!picked) return undefined;

	let url = picked.config.url;
	// 带上 callerAgentId：daemon 据此知道是哪个 agent 在要 tab（决定开在哪个 workspace 里）。
	const agentId = env.PASEO_AGENT_ID?.trim();
	if (agentId && !/[?&]callerAgentId=/.test(url)) {
		url += `${url.includes("?") ? "&" : "?"}callerAgentId=${encodeURIComponent(agentId)}`;
	}

	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(picked.config.headers ?? {})) {
		if (typeof value === "string" && value.length > 0) headers[key] = value;
	}
	return { url, headers };
}

/**
 * 写一个 shell 包装（exec <node> <paseo-browser.mjs> "$@"）并返回它的路径。
 *
 * plannotator 是 `spawn(cmd, [url])` 直接执行、不经过 shell，靠 shebang 找 node；
 * GUI 拉起的进程 PATH 可能很瘦，所以包装里写死 process.execPath。
 */
export function ensurePaseoBrowserLauncher(): string | undefined {
	const script = launcherScriptPath();
	if (!script) return undefined;
	try {
		const dir = join(agentDir(), "bin");
		mkdirSync(dir, { recursive: true });
		const wrapper = join(dir, WRAPPER_NAME);
		const body = `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`;
		const current = existsSync(wrapper) ? readText(wrapper) : undefined;
		if (current !== body) {
			writeFileSync(wrapper, body, "utf8");
			chmodSync(wrapper, 0o755);
		}
		return wrapper;
	} catch {
		return undefined;
	}
}

function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * 从 `--mcp-config <file>` 里读 MCP 服务器（adapter 模式）。
 *
 * paseo 有两条注入路：内建 MCP 走注入扩展里的 `pi.registerMcpServer()`（那些在
 * pi.getMcpServers() 里）；装了 pi-mcp-adapter 时则写一份临时 mcp.json 用
 * `--mcp-config` 传进来 —— 那些不在注册表里，只能自己从 argv 找路径再读。
 */
export function mcpServersFromCliConfig(argv: readonly string[] = process.argv): McpServerLike[] {
	try {
		const flagIndex = argv.findIndex((arg) => arg === "--mcp-config");
		const inline = argv.find((arg) => arg.startsWith("--mcp-config="));
		const file = inline
			? inline.slice("--mcp-config=".length)
			: flagIndex >= 0
				? argv[flagIndex + 1]
				: undefined;
		if (!file) return [];
		const parsed = JSON.parse(readFileSync(file, "utf8")) as {
			mcpServers?: Record<string, unknown>;
			servers?: Record<string, unknown>;
		};
		const servers = parsed.mcpServers ?? parsed.servers ?? {};
		return Object.entries(servers)
			.filter((entry): entry is [string, McpServerLike["config"]] =>
				Boolean(entry[1]) && typeof entry[1] === "object",
			)
			.map(([name, config]) => ({ name, config }));
	} catch {
		return [];
	}
}

/**
 * 在 Lux-desktop 里会话启动时调用：把 PLANNOTATOR_BROWSER 指向我们的启动器，
 * 并把 paseo MCP 的地址/凭据放进环境变量。
 *
 * - 不在 Lux-desktop 里 → 什么都不做
 * - 用户/别处已经设了 PLANNOTATOR_BROWSER（包括 t3code 那条）→ 尊重它，不覆盖
 * 返回最终生效的 PLANNOTATOR_BROWSER 值（没设就是 undefined）。
 */
export function enablePaseoBrowserForPlannotator(
	servers: readonly McpServerLike[] | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	try {
		if (!isInPaseoDesktop(env)) return undefined;
		const existing = env.PLANNOTATOR_BROWSER?.trim();
		if (existing) return existing;

		const endpoint =
			paseoMcpEndpoint(servers, env) ?? paseoMcpEndpoint(mcpServersFromCliConfig(), env);
		if (!endpoint) return undefined;

		const wrapper = ensurePaseoBrowserLauncher();
		if (!wrapper) return undefined;

		env.PLANNOTATOR_PASEO_MCP_URL = endpoint.url;
		env.PLANNOTATOR_PASEO_MCP_HEADERS = JSON.stringify(endpoint.headers);
		env.PLANNOTATOR_BROWSER = wrapper;
		return wrapper;
	} catch {
		return undefined;
	}
}

/**
 * 直接在 Lux-desktop 的内置浏览器里开一个 tab（进程内版，给扩展自己调用）。
 *
 * 和 paseo-browser.mjs 那套一样是打 paseo 的 agent MCP（`browser_new_tab`），
 * 区别只是这里不做 spawn 包装 —— 我们就在 agent 进程里，直接 fetch 即可。
 * 成功 true；不在 paseo 里 / 没有 MCP 端点 / 调用失败都返回 false（调用方退回系统浏览器）。
 */
export async function openInPaseoDesktop(
	url: string,
	servers: readonly McpServerLike[] | undefined,
	env: NodeJS.ProcessEnv = process.env,
	timeoutMs = 8000,
): Promise<boolean> {
	try {
		if (!isInPaseoDesktop(env)) return false;
		const endpoint = paseoMcpEndpoint(servers, env) ?? paseoMcpEndpoint(mcpServersFromCliConfig(), env);
		if (!endpoint) return false;

		const MCP_PROTOCOL = "2025-06-18";
		const headers: Record<string, string> = {
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			"mcp-protocol-version": MCP_PROTOCOL,
			...endpoint.headers,
		};
		const parse = (body: string, contentType: string): unknown => {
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
					/* 下一条 */
				}
			}
			return undefined;
		};
		let sessionId: string | undefined;
		const rpc = async (id: number | undefined, method: string, params?: unknown): Promise<unknown> => {
			const body: Record<string, unknown> = { jsonrpc: "2.0", method };
			if (id !== undefined) body.id = id;
			if (params !== undefined) body.params = params;
			const response = await fetch(endpoint.url, {
				method: "POST",
				headers: sessionId ? { ...headers, "mcp-session-id": sessionId } : headers,
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
			const nextSession = response.headers.get("mcp-session-id");
			if (nextSession) sessionId = nextSession;
			const text = await response.text();
			if (!response.ok) throw new Error(`MCP ${method} ${response.status}: ${text.slice(0, 200)}`);
			return parse(text, response.headers.get("content-type") ?? "");
		};

		/** paseo 的浏览器工具失败时不设 `isError`，而是 `structuredContent.ok === false`。
		 *  超时那个（`browser_timeout`，retryable）就是这种 —— 只盯 isError 会把「没开出来」当成功。 */
		const toolOk = (result: unknown): boolean => {
			const r = (result as { result?: { isError?: boolean; structuredContent?: { ok?: boolean } } } | undefined)
				?.result;
			if (!r) return false;
			if (r.isError === true) return false;
			if (r.structuredContent && r.structuredContent.ok === false) return false;
			return true;
		};

		// 浏览器 host 刚起、还没注册 webview 时第一次常超时（提示就写着 try again）→ 重试一次
		for (let attempt = 1; attempt <= 2; attempt += 1) {
			try {
				const init = (await rpc(1, "initialize", {
					protocolVersion: MCP_PROTOCOL,
					capabilities: {},
					clientInfo: { name: "pi-skills-policy", version: "1.0.0" },
				})) as { error?: { message?: string } } | undefined;
				if (init?.error) return false;
				await rpc(undefined, "notifications/initialized", {}).catch(() => undefined);
				const result = await rpc(2, "tools/call", {
					name: "browser_new_tab",
					arguments: { url },
				});
				if ((result as { error?: unknown } | undefined)?.error) return false;
				if (toolOk(result)) return true;
			} catch {
				/* 这次不行 → 下面重试，最后一次还不行就返回 false */
			}
			if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400));
		}
		return false;
	} catch {
		return false;
	}
}
