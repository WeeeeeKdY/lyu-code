/**
 * 在 t3code 里把 plannotator 的审查页开进 t3code 的内置浏览器。
 *
 * 机制：plannotator（CLI 与 @plannotator/pi-extension）只认 PLANNOTATOR_BROWSER ——
 * 把它设成一个可执行文件，它就用 `spawn(它, [url], {detached})` 代替系统浏览器
 * （darwin 上该值含 "/" 且不以 ".app" 结尾时直接跑；见 pi-extension/server/network.ts）。
 *
 * t3code 的 Pi provider 给 pi 进程注入了它自己的 MCP：T3_MCP_URL / T3_MCP_BEARER_TOKEN
 * （开「Agent browser access」时还有 T3_MCP_BROWSER_TOOLS=1），那个 MCP 上有 preview_open
 * 这类浏览器工具。所以：
 *
 *   PLANNOTATOR_BROWSER = <wrapper>  →  stdout 拿到 url  →  wrapper 调 MCP preview_open
 *                                                          → 失败退回系统浏览器
 *
 * 只有在这个 pi 进程真的跑在 t3code 里（有 T3_MCP_URL）时才设，其它环境一点都不动。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "./agent-dir.ts";

const WRAPPER_NAME = "plannotator-t3-browser";

/** 这个 pi 进程是不是 t3code 起的：它注入的 MCP 地址与 bearer 就是标志。 */
export function isInT3code(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.T3_MCP_URL && env.T3_MCP_BEARER_TOKEN);
}

/** 同目录下那个真正干活的脚本（调 t3code MCP 的 preview_open）。 */
export function launcherScriptPath(): string | undefined {
	try {
		const path = fileURLToPath(new URL("./t3-browser.mjs", import.meta.url));
		return existsSync(path) ? path : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 写一个 shell 包装（exec <node> <t3-browser.mjs> "$@"）并返回它的路径。
 *
 * 为什么不直接把 .mjs 交给 PLANNOTATOR_BROWSER：plannotator 是 `spawn(cmd, [url])`
 * 直接执行，不经过 shell，靠 shebang 找 `node`。t3code 拉起的 pi 进程 PATH 可能很瘦
 * （GUI 环境），所以包装里写死当前的 node 绝对路径（process.execPath），别依赖 PATH。
 */
export function ensureT3BrowserLauncher(): string | undefined {
	const script = launcherScriptPath();
	if (!script) return undefined;
	try {
		const dir = join(agentDir(), "bin");
		mkdirSync(dir, { recursive: true });
		const wrapper = join(dir, WRAPPER_NAME);
		const body = `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`;
		const current = existsSync(wrapper) ? readText(wrapper) : undefined;
		// 内容没变就别写：session_start 每轮会话都会走到这里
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
		// 只在判断「要不要重写」时用，读不到就当没写过
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * 在 t3code 里会话启动时调用：把 PLANNOTATOR_BROWSER 指向我们的启动器。
 *
 * - 不在 t3code 里 → 什么都不做（保持系统浏览器，原行为）
 * - 用户/别处已经设了 PLANNOTATOR_BROWSER → 尊重它，不覆盖
 * 返回最终生效的值（没设就是 undefined）。
 */
export function enableT3BrowserForPlannotator(env: NodeJS.ProcessEnv = process.env): string | undefined {
	try {
		if (!isInT3code(env)) return undefined;
		const existing = env.PLANNOTATOR_BROWSER?.trim();
		if (existing) return existing;
		const wrapper = ensureT3BrowserLauncher();
		if (!wrapper) return undefined;
		env.PLANNOTATOR_BROWSER = wrapper;
		return wrapper;
	} catch {
		return undefined;
	}
}
