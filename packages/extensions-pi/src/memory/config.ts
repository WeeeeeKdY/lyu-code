/**
 * 记忆嵌入模型的配置（**用户可改**）。
 *
 * 以前模型 id 只有 `LYU_MEMORY_MODEL` 一个环境变量入口 —— 等于只有能在启动
 * 引擎之前设环境变量的人才改得动。现在跟 `guard.json` 一个路数：**改一个
 * JSON 文件就行**，优先级从高到低：
 *
 *   1. 环境变量 `LYU_MEMORY_MODEL` / `LYU_MEMORY_MODEL_DTYPE` / `LYU_MEMORY_MODEL_POOLING`
 *      （临时覆盖、CI/测试用）
 *   2. `<agentDir>/memory.json`（用户直接改这个）
 *   3. 默认：`Xenova/bge-small-zh-v1.5` / `q8` / `cls`
 *
 * `embedModel: "off"` = 不加载模型，只跑关键词（BM25）—— 没网、公司内网禁下载、
 * 或者就是不想多 23MB 时的退路（检索质量会掉，但不会静默装死）。
 *
 * 换模型不是「改个字符串」那么简单：**维度变了，旧向量就不可比了**。
 * 所以 meta.json 里记着上次用的模型（`embedModel`），对不上就重建向量
 * （见 reembed.ts / needsReembed()）。这里只负责解析配置。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentDir } from "../agent-dir.ts";
import { envStr } from "../env.ts";

/** 默认模型：中文检索效果/体积的平衡点（512 维，q8 约 23MB）。 */
export const DEFAULT_EMBED_MODEL = "Xenova/bge-small-zh-v1.5";

export const EMBED_DTYPES = ["q8", "fp32", "fp16"] as const;
export const EMBED_POOLINGS = ["cls", "mean"] as const;

export type EmbedDtype = (typeof EMBED_DTYPES)[number];
export type EmbedPooling = (typeof EMBED_POOLINGS)[number];

export interface MemoryEmbedConfig {
	/** HF 模型 id（transformers.js 能拉的 ONNX feature-extraction 模型）；`off` = 只用关键词检索 */
	model: string;
	/** onnx 精度：q8（默认，最省）/ fp16 / fp32 */
	dtype: EmbedDtype;
	/** 池化：bge 系用 cls；e5 / all-MiniLM 系用 mean */
	pooling: EmbedPooling;
}

/** 配置文件路径：`<agentDir>/memory.json`（跟 guard.json 并排）。 */
export function configPath(dir = agentDir()): string {
	return join(dir, "memory.json");
}

function pickDtype(value: unknown): EmbedDtype | undefined {
	const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
	return (EMBED_DTYPES as readonly string[]).includes(raw) ? (raw as EmbedDtype) : undefined;
}

function pickPooling(value: unknown): EmbedPooling | undefined {
	const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
	return (EMBED_POOLINGS as readonly string[]).includes(raw) ? (raw as EmbedPooling) : undefined;
}

function pickModel(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * 把「盘上的 JSON + 环境变量」归一成一份配置。纯函数，容错优先：
 * 写错的值（拼错的 dtype、空字符串）一律退回默认，不让一个笔误把记忆搞死。
 */
export function normalizeEmbedConfig(
	raw: { embedModel?: unknown; embedDtype?: unknown; embedPooling?: unknown } = {},
	env: Record<string, string | undefined> = process.env,
): MemoryEmbedConfig {
	return {
		model:
			pickModel(envStr("MEMORY_MODEL", env)) ?? pickModel(raw.embedModel) ?? DEFAULT_EMBED_MODEL,
		dtype:
			pickDtype(envStr("MEMORY_MODEL_DTYPE", env)) ?? pickDtype(raw.embedDtype) ?? "q8",
		pooling:
			pickPooling(envStr("MEMORY_MODEL_POOLING", env)) ?? pickPooling(raw.embedPooling) ?? "cls",
	};
}

/** 模型被显式关掉（只跑关键词检索）。 */
export function embedDisabled(config: Pick<MemoryEmbedConfig, "model">): boolean {
	const model = String(config.model ?? "").trim().toLowerCase();
	return model === "off" || model === "none" || model === "0" || model === "false";
}

let cached: MemoryEmbedConfig | null = null;

/** 读配置（结果缓存；改文件后调 reloadMemoryConfig()）。 */
export function loadMemoryConfig(dir = agentDir()): MemoryEmbedConfig {
	if (cached) return cached;
	let raw: Record<string, unknown> = {};
	const path = configPath(dir);
	try {
		if (existsSync(path)) {
			const parsed = JSON.parse(readFileSync(path, "utf-8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				raw = parsed as Record<string, unknown>;
			}
		}
	} catch {
		// 配置写坏了不该让记忆全挂：当没配，用默认值继续
	}
	cached = normalizeEmbedConfig(raw);
	return cached;
}

export function reloadMemoryConfig(): void {
	cached = null;
}

/** 只在测试里用：清掉缓存。 */
export function resetMemoryConfigCache(): void {
	cached = null;
}

/**
 * 回写配置（`/memory model <id>` 用）。只写给出的字段，其余保留盘上原值。
 * 环境变量仍然优先 —— 这里不跟环境变量抢，只改文件。
 */
export function writeMemoryConfig(
	patch: Partial<MemoryEmbedConfig>,
	dir = agentDir(),
): MemoryEmbedConfig {
	const path = configPath(dir);
	let current: Record<string, unknown> = {};
	try {
		if (existsSync(path)) {
			const parsed = JSON.parse(readFileSync(path, "utf-8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				current = parsed as Record<string, unknown>;
			}
		}
	} catch {
		current = {};
	}
	const next = {
		...current,
		...(patch.model !== undefined ? { embedModel: patch.model } : {}),
		...(patch.dtype !== undefined ? { embedDtype: patch.dtype } : {}),
		...(patch.pooling !== undefined ? { embedPooling: patch.pooling } : {}),
	};
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, path);
	reloadMemoryConfig();
	return loadMemoryConfig(dir);
}

/**
 * 盘上的向量是哪台模型编的，跟现在配置的对不对得上。
 *
 * 没有记录（老库）就按「默认模型编的」算 —— 老库确实是默认模型编的，
 * 用户没换模型时不该白重建一次。
 */
export function needsReembed(metaModel: string | undefined, config: MemoryEmbedConfig): boolean {
	if (embedDisabled(config)) return false;
	const previous = pickModel(metaModel) ?? DEFAULT_EMBED_MODEL;
	return previous !== config.model;
}
