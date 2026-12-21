/**
 * `lux init` 的扩展选装：清单、解析输入、写进 settings.json。
 *
 * 为什么有它：`@lux/extensions` 里 12 个扩展原本是「随包全装」（`pi.extensions`
 * 声明全量，引擎全加载）。可有些东西对多数人只是负担，或者要外面的东西才成立：
 *   - magpie 要本机跑着 magpie 网关才有模型；
 *   - codegraph 要装了 codegraph 才有图可查；
 *   - plannotator-auto 要装了 plannotator CLI 才能开页面；
 *   - trace-recorder 每个 session 存一份完整 trace，吃磁盘；
 *   - render-ui 要客户端认得 OpenUI 才画得出来。
 * 所以 init 里列一张清单让人勾，结果写进 `<agentDir>/settings.json` 的 `packages`：
 *
 *   { "source": "<扩展包根>", "extensions": ["extensions/guard.ts", …], "skills": [] }
 *
 * 引擎认这个过滤：`extensions` 里列到的才加载（`applyPackageFilter` 的 include 语义，
 * 见 packages/agent 的 package-manager.js）。`ensureRegistered()` 认对象条目的 source，
 * 所以它下次启动看到这条就不会再补一条「全量」的 —— 选择不会被覆盖。
 *
 * 这里不放任何 IO 副作用之外的逻辑；解析/构造都是纯函数，方便单测。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface ExtensionChoice {
	/** 扩展文件名（不含 `.ts`）—— 与 package.json `pi.extensions` 里的 basename 对应。 */
	file: string;
	/** 中文名，列表里显示。 */
	label: string;
	/** 一句话说清它是干什么的 / 什么情况下才值得装。 */
	description: string;
	/** 默认勾上？（推荐项） */
	defaultOn: boolean;
}

/**
 * 选装清单。
 *
 * 默认勾的是「装了就工作、不依赖外部东西」的：守卫、会话、todo、子代理、记忆、统计、
 * skills-policy；不勾的是「要先装别的东西 / 会占盘 / 要有特定客户端」的。
 *
 * 清单必须和 `package.json` 的 `pi.extensions` 一一对应（单测会检查）——
 * 那边加了扩展这里没加，用户就装不到它。
 */
export const EXTENSION_CATALOG: readonly ExtensionChoice[] = [
	{
		file: "guard",
		label: "守卫",
		description: "危险操作门禁 + 审计（rm -rf、写凭据这类操作先问一句）",
		defaultOn: true,
	},
	{
		file: "sessions",
		label: "会话互通",
		description: "列/读/问别的会话（list_sessions、read_session、ask_session）",
		defaultOn: true,
	},
	{
		file: "todo",
		label: "任务清单",
		description: "todo 工具：让 agent 把计划写出来，每轮看到自己的进度",
		defaultOn: true,
	},
	{
		file: "subagent",
		label: "子代理",
		description: "spawn_subagent：把长任务外包给另一个进程，只拿回结论",
		defaultOn: true,
	},
	{
		file: "memory",
		label: "记忆系统",
		description: "跨会话的长期记忆：用户偏好、约定、踩过的坑",
		defaultOn: true,
	},
	{
		file: "stats",
		label: "用量统计",
		description: "成本与 token 用量汇总视图",
		defaultOn: true,
	},
	{
		file: "skills-policy",
		label: "skill 开关",
		description: "按 workspace 禁用某些 skill（/skills 面板；不装会一直全量注入）",
		defaultOn: true,
	},
	{
		file: "codegraph",
		label: "代码图谱",
		description: "自动代码图上下文 —— 需要另装 codegraph 才有图可查",
		defaultOn: false,
	},
	{
		file: "render-ui",
		label: "界面渲染",
		description: "render_ui：让 agent 输出表格/图表（要客户端支持 OpenUI 渲染）",
		defaultOn: false,
	},
	{
		file: "plannotator-auto",
		label: "自动批注",
		description: "回合足够长时自动打开批注页 —— 需要另装 plannotator CLI",
		defaultOn: false,
	},
	{
		file: "trace-recorder",
		label: "Trace 记录",
		description: "每个 session 存一份完整 trace（吃磁盘，排查问题时用）",
		defaultOn: false,
	},
	{
		file: "magpie",
		label: "magpie 网关",
		description: "把本机 magpie 上的模型注册给引擎 —— 需要本机跑着 magpie",
		defaultOn: false,
	},
];

export interface PackageFilterEntry {
	source: string;
	extensions: string[];
	/** 省略 = 按包默认收集；`[]` = 这个包的 skill 一个都不要。 */
	skills?: string[];
}

/** 默认勾选的那些。 */
export function defaultSelection(catalog: readonly ExtensionChoice[] = EXTENSION_CATALOG): string[] {
	return catalog.filter((item) => item.defaultOn).map((item) => item.file);
}

/**
 * 解析用户输入，返回选中的扩展文件名（按清单顺序）。
 *
 *   ""            → 默认项
 *   "all"/"全部"   → 全选
 *   "none"/"无"    → 一个都不要
 *   "1 3 5" / "1,3,5"      → 序号
 *   "memory,guard"         → 名字（也认中文 label）
 *
 * 认不出的 token 直接忽略 —— 挑错一个名字不该让整轮 init 白跑。
 */
export function parseSelection(
	input: string,
	catalog: readonly ExtensionChoice[] = EXTENSION_CATALOG,
): string[] {
	const text = input.trim().toLowerCase();
	if (!text) return defaultSelection(catalog);
	if (text === "all" || text === "全部" || text === "全选") return catalog.map((item) => item.file);
	if (text === "none" || text === "无" || text === "都不要") return [];

	const picked = new Set<string>();
	for (const token of text.split(/[\s,，、]+/).filter(Boolean)) {
		const index = Number(token);
		if (Number.isInteger(index) && index >= 1 && index <= catalog.length) {
			picked.add(catalog[index - 1]!.file);
			continue;
		}
		const match = catalog.find(
			(item) => item.file === token || item.label.toLowerCase() === token,
		);
		if (match) picked.add(match.file);
	}
	return catalog.filter((item) => picked.has(item.file)).map((item) => item.file);
}

/**
 * 构造写进 settings.json `packages` 的那一条。
 *
 * 不选 render-ui 时把 `skills` 置空：那个 skill（openui-lang）只对 render_ui 有意义，
 * 留着就是白占 system prompt。
 */
export function buildPackageEntry(packageRoot: string, selected: readonly string[]): PackageFilterEntry {
	const entry: PackageFilterEntry = {
		source: packageRoot,
		extensions: selected.map((file) => `extensions/${file}.ts`),
	};
	if (!selected.includes("render-ui")) entry.skills = [];
	return entry;
}

/** settings.json 里一条 packages 项 → 它指的包根（相对路径按 settings 所在目录解析）。 */
function packageRootOf(entry: unknown, settingsDir: string): string | undefined {
	const source =
		typeof entry === "string"
			? entry
			: entry && typeof entry === "object" && typeof (entry as { source?: unknown }).source === "string"
				? (entry as { source: string }).source
				: undefined;
	if (!source || !source.trim()) return undefined;
	if (source.startsWith("npm:")) return undefined;
	return resolve(settingsDir, source);
}

/**
 * 把选择写进 `<agentDir>/settings.json` 的 `packages`：
 * 去掉原本我们自己那条（可能是 `ensureRegistered` 写的全量字符串条目），换成带过滤的对象条目。
 *
 * 其它字段 / 其它 package 项一律原样保留；文件坏了就抛（init 会说出来），不覆盖。
 */
export function writeExtensionSelection(
	settingsPath: string,
	packageRoot: string,
	selected: readonly string[],
): { path: string; entry: PackageFilterEntry } {
	const dir = dirname(settingsPath);
	let settings: Record<string, unknown> = {};
	if (existsSync(settingsPath)) {
		const raw = readFileSync(settingsPath, "utf8");
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				settings = parsed as Record<string, unknown>;
			}
		} catch (error) {
			throw new Error(
				`${settingsPath} 不是合法 JSON，先修好它再来（${error instanceof Error ? error.message : String(error)}）。不覆盖你的文件。`,
			);
		}
	}

	const packages = Array.isArray(settings.packages) ? (settings.packages as unknown[]) : [];
	const entry = buildPackageEntry(packageRoot, selected);
	const kept = packages.filter((item) => packageRootOf(item, dir) !== packageRoot);
	settings.packages = [...kept, entry];

	mkdirSync(dir, { recursive: true });
	writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
	return { path: settingsPath, entry };
}

/** `<agentDir>/settings.json`（init 和引擎用的是同一个位置）。 */
export function settingsPathFor(agentDir: string): string {
	return join(agentDir, "settings.json");
}
