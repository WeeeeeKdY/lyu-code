/**
 * 按 workspace 禁用 skill：策略文件 + 匹配 + 过滤。
 *
 * 为什么需要它：引擎的 `formatSkillsForPrompt()` 会把**所有**加载到的 skill 的
 * 名字 + 描述 + 绝对路径写进 system prompt（实测本机 110 个 ≈ 16.5k token，占
 * 一次「回个 ok」的 22k 里 3/4）。引擎原生只有两个开关：
 *   - `disable-model-invocation`（skill 自己的 frontmatter，全局生效）
 *   - settings 里的 `skills` 覆盖模式（只管**项目级**资源 —— user 级的
 *     `~/.agents/skills` 只看全局 settings，见 package-manager.js 的
 *     `addAutoDiscoveredResources`）
 * 所以「在 A 项目里隐藏某几个用户级 skill」引擎做不到，只能由扩展在
 * `before_agent_start` 里改 `systemPromptOptions.skills`（引擎会把改后的数组
 * 重新渲染成 `<skills>` 段，见 system-prompt.d.ts 的 NormalizedBuildSystemPromptOptions）。
 *
 * 策略文件放在项目的引擎配置目录里（lux → `.lux/`，pi → `.pi/`，lyu → `.lyu/`），
 * 和项目级 skills/settings 并排，可以进 git：
 *
 *   <cwd>/.lux/skills.json      本 workspace（只管这个目录）
 *   ~/.lux/agent/skills.json    全局（所有 workspace 都生效，就是 <agentDir>/skills.json）
 *
 *   { "version": 1, "disabled": ["video-editing", "figma", "video-*"], "updatedAt": "…" }
 *
 * 两层取并集生效（同一个 skill 两层都写了也只算一次）。只认名字（精确）和简单 glob
 * （`*`、`?`）—— 够用且不可能误伤。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { agentDir } from "./agent-dir.ts";

export const POLICY_FILE = "skills.json";
export const POLICY_VERSION = 1;

/** 引擎的品牌配置目录名：lux → `.lux`，pi → `.pi`，lyu → `.lyu`。 */
const KNOWN_BRANDS = [".lux", ".pi", ".lyu"];

export interface SkillsPolicy {
	version: number;
	/** 本 workspace 里禁用的 skill：名字（精确）或简单 glob。 */
	disabled: string[];
	updatedAt?: string;
}

export interface SkillLike {
	name: string;
	description?: string;
	filePath?: string;
	disableModelInvocation?: boolean;
	sourceInfo?: {
		source?: string;
		scope?: string;
		origin?: string;
		baseDir?: string;
	};
}

/**
 * 当前引擎的品牌目录名 —— 从 agentDir 推（`~/.lux/agent` → `.lux`）。
 *
 * 推不出来（比如 `LUX_CODING_AGENT_DIR` 指到了奇怪的地方）就退回 `.lux`：
 * 写错位置比写不出来好查 —— UI 上会显示实际使用的文件路径。
 */
export function brandDir(): string {
	try {
		const candidate = `.${basename(dirname(agentDir()))}`;
		return KNOWN_BRANDS.includes(candidate) ? candidate : ".lux";
	} catch {
		return ".lux";
	}
}

/** 写策略用的路径（`<cwd>/<brand>/skills.json`）。 */
export function policyPath(cwd: string, brand: string = brandDir()): string {
	return join(cwd, brand, POLICY_FILE);
}

/** 读策略：品牌目录里第一个存在的文件；都没有就用品牌目录的默认路径。 */
export function existingPolicyPath(cwd: string, brand: string = brandDir()): string {
	const candidates = [brand, ...KNOWN_BRANDS.filter((item) => item !== brand)];
	for (const dir of candidates) {
		const file = join(cwd, dir, POLICY_FILE);
		if (existsSync(file)) return file;
	}
	return policyPath(cwd, brand);
}

function normalizeDisabled(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const pattern = item.trim();
		if (!pattern || seen.has(pattern)) continue;
		seen.add(pattern);
		out.push(pattern);
	}
	return out;
}

export type PolicyScope = "workspace" | "global";

/** 全局策略文件：`<agentDir>/skills.json`（所有 workspace 都生效）。 */
export function globalPolicyPath(): string {
	return join(agentDir(), POLICY_FILE);
}

/** 读任意一份策略文件；缺 / 坏都当空。 */
function readPolicyFile(file: string): SkillsPolicy {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as {
			version?: unknown;
			disabled?: unknown;
			updatedAt?: unknown;
		};
		return {
			version: typeof parsed?.version === "number" ? parsed.version : POLICY_VERSION,
			disabled: normalizeDisabled(parsed?.disabled),
			...(typeof parsed?.updatedAt === "string" ? { updatedAt: parsed.updatedAt } : {}),
		};
	} catch {
		return { version: POLICY_VERSION, disabled: [] };
	}
}

/** 写任意一份策略文件。 */
function writePolicyFile(file: string, disabled: readonly string[]): string {
	const policy: SkillsPolicy = {
		version: POLICY_VERSION,
		disabled: normalizeDisabled(disabled),
		updatedAt: new Date().toISOString(),
	};
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(policy, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	return file;
}

/** 读本 workspace 的策略文件（`<cwd>/<brand>/skills.json`）。 */
export function readPolicy(cwd: string, brand: string = brandDir()): SkillsPolicy {
	return readPolicyFile(existingPolicyPath(cwd, brand));
}

/** 写本 workspace 的策略文件，返回实际写入的路径。 */
export function writePolicy(cwd: string, disabled: readonly string[], brand: string = brandDir()): string {
	return writePolicyFile(policyPath(cwd, brand), disabled);
}

/** 读全局策略（`<agentDir>/skills.json`）。 */
export function readGlobalPolicy(): SkillsPolicy {
	return readPolicyFile(globalPolicyPath());
}

/** 写全局策略，返回实际写入的路径。 */
export function writeGlobalPolicy(disabled: readonly string[]): string {
	return writePolicyFile(globalPolicyPath(), disabled);
}

/** 两层策略合并后的结果：`disabled` 就是 `before_agent_start` 里实际用的那份。 */
export interface EffectivePolicy {
	workspace: string[];
	global: string[];
	/** 并集，全局的在前（去重）。 */
	disabled: string[];
}

export function readEffectivePolicy(cwd: string, brand: string = brandDir()): EffectivePolicy {
	const workspace = readPolicy(cwd, brand).disabled;
	const global = readGlobalPolicy().disabled;
	const disabled: string[] = [];
	for (const pattern of [...global, ...workspace]) {
		if (!disabled.includes(pattern)) disabled.push(pattern);
	}
	return { workspace, global, disabled };
}

/**
 * name 是否命中禁用列表。
 *
 * 只支持两种写法：精确名字，和带 `*` / `?` 的简单 glob（大小写不敏感）。
 * 不用 minimatch 之类的依赖 —— 这里只匹配一个 skill 名，没人会写 `{a,b}`、`**` 那种。
 */
export function matchesDisabled(patterns: readonly string[], name: string): boolean {
	const target = name.trim().toLowerCase();
	if (!target) return false;
	for (const raw of patterns) {
		const pattern = raw.trim().toLowerCase();
		if (!pattern) continue;
		if (!/[*?]/.test(pattern)) {
			if (pattern === target) return true;
			continue;
		}
		const regex = new RegExp(
			`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
		);
		if (regex.test(target)) return true;
	}
	return false;
}

/** 过滤掉被禁用的 skill（`disable-model-invocation` 的由引擎自己过滤，这里不管）。 */
export function filterSkills<T extends { name: string }>(skills: readonly T[], disabled: readonly string[]): T[] {
	if (disabled.length === 0) return [...skills];
	return skills.filter((skill) => !matchesDisabled(disabled, skill.name));
}

/**
 * 估一下禁掉这些 skill 能省多少（字符）：就是 `formatSkillsForPrompt()` 里每条
 * `<skill>` 块的长度 —— name + description + location + 固定标签。
 * 界面上只是给个数量级，别当精确值用。
 */
export function estimateSkillChars(skill: SkillLike): number {
	const desc = skill.description ?? "";
	const location = skill.filePath ?? "";
	return desc.length + location.length + skill.name.length + 62;
}
