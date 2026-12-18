/**
 * 把 @lyu/extensions 注册进引擎的 `settings.json`（`packages` 里一项），
 * 让引擎启动时能加载到记忆 / 守卫 / 会话这些扩展。
 *
 * 两件防事故的事：
 *
 * 1. **只看 `LYU_CODING_AGENT_DIR`** —— 以前还认 `PI_CODING_AGENT_DIR` / `PI_AGENT_DIR`
 *    （改名前的兼容）。可 `pi` 也认那两个变量：有人把 `PI_CODING_AGENT_DIR` 指向
 *    `~/.pi/agent` 再跑 `lyu`，我们就把 lyu 的扩展包写进了 **pi 的** settings.json，
 *    那边本来就有同名的扩展（`~/my-RTR`）→ 工具名冲突 → `pi --mode rpc` 直接 exit 1
 *    （Orca 报「Pi couldn't start」就是这么来的）。跨产品就别去改别人的配置。
 *
 * 2. **写之前查冲突** —— 目标 settings.json 里如果已经有别的包提供了同名扩展文件
 *    （memory.ts / guard.ts …），就不写，并在 stderr 说清楚是跟谁撞的。
 *    工具名冲突比「扩展没注册」难查得多，宁可不写。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

/** 引擎的 agent 目录：只认我们自己的环境变量，否则 ~/.lyu/agent。 */
export function agentDir(env = process.env) {
	const value = env.LYU_CODING_AGENT_DIR?.trim();
	if (value) return value;
	return join(homedir(), ".lyu", "agent");
}

/** 一个包声明了哪些扩展（`pi.extensions` 的 basename 列表，如 `memory.ts`）。读不到就当没有。 */
export function declaredExtensions(packageRoot) {
	try {
		const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
		const list = pkg?.pi?.extensions ?? pkg?.lyu?.extensions;
		if (!Array.isArray(list)) return [];
		return list.map((entry) => basename(String(entry)));
	} catch {
		return [];
	}
}

/** settings.json 里一条 packages 项 → 包根路径。`npm:` 开头的（装到别处的包）不参与比较。 */
function packageRootOf(entry, dir) {
	const source = typeof entry === "string" ? entry : entry?.source;
	if (typeof source !== "string" || !source.trim()) return undefined;
	if (source.startsWith("npm:")) return undefined;
	return resolve(dir, source);
}

/**
 * 目标 settings.json 里有没有别的包跟我们要注册的撞扩展？
 * 返回 `{ root, shared }`（撞的那个包根 + 重合的扩展文件名），没有则 undefined。
 */
export function findConflictingPackage(dir, packages, ourRoot, ourExtensions = declaredExtensions(ourRoot)) {
	const ours = new Set(ourExtensions);
	if (ours.size === 0) return undefined;
	for (const entry of packages) {
		const root = packageRootOf(entry, dir);
		if (!root || root === ourRoot || !existsSync(root)) continue;
		const shared = declaredExtensions(root).filter((name) => ours.has(name));
		if (shared.length > 0) return { root, shared };
	}
	return undefined;
}

/**
 * 确保 `@lyu/extensions` 在 settings.json 的 `packages` 里。
 * 任何失败都不抛（启动器要照常把控制权交给引擎），但必须在 stderr 说一声。
 *
 * @returns {{ ok: boolean, changed?: boolean, reason?: "bad-json" | "conflict" | "write-failed", conflictWith?: string }}
 */
export function ensureRegistered(packageRoot, options = {}) {
	const dir = options.dir ?? agentDir(options.env ?? process.env);
	const file = join(dir, "settings.json");

	let settings = {};
	if (existsSync(file)) {
		try {
			settings = JSON.parse(readFileSync(file, "utf8"));
		} catch (err) {
			console.error(`[lyu] ${file} 不是合法 JSON，扩展包未注册：${err.message}`);
			return { ok: false, reason: "bad-json" };
		}
	}

	const packages = Array.isArray(settings.packages) ? settings.packages : [];
	const hit = packages.some((entry) => packageRootOf(entry, dir) === packageRoot);
	if (hit) return { ok: true, changed: false };

	// 已经有人（另一个 pi 系引擎）在这个目录里放了同名的扩展 → 不写，写进去两边都废
	const conflict = findConflictingPackage(dir, packages, packageRoot);
	if (conflict) {
		console.error(
			`[lyu] 不注册扩展包：${dir} 里已经有 ${conflict.root} 提供了同名扩展（${conflict.shared.join(", ")}）。` +
				`两个包都加载会工具名冲突，引擎直接起不来。要换用 lyu 的扩展包，先把它从 packages 里去掉。`,
		);
		return { ok: false, reason: "conflict", conflictWith: conflict.root };
	}

	try {
		settings.packages = [...packages, packageRoot];
		mkdirSync(dir, { recursive: true });
		writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
		return { ok: true, changed: true };
	} catch (err) {
		console.error(`[lyu] 无法注册扩展包到 ${file}：${err.message}`);
		return { ok: false, reason: "write-failed" };
	}
}
