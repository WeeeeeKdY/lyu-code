/**
 * 环境变量读取：`LUX_<NAME>` → `LYU_<NAME>` → `PI_<NAME>`。
 *
 * 同一套扩展挂在两个产品下：lux（`LUX_`）、lyu（`LYU_`）和上游 pi（`PI_`），三个前缀
 * 都得认。上游那边只有 `PI_` 名字，所以 `PI_` 必须一直支持；lux 里希望统一用 `LUX_`
 * （跟 `LUX_TRACE_*` / `LUX_MEMORY_INJECT` / `LUX_CODING_AGENT_DIR` 一致）。
 * 优先级从品牌到兼容：两个都设时 `LUX_` 赢。
 *
 * 空字符串按「没设」处理（`LUX_X=""` 不会把 `PI_X` 也一起挡掉）。
 */

export type EnvLike = Record<string, string | undefined>;

const PREFIXES = ["LUX_", "LYU_", "PI_"] as const;

export function envStr(name: string, env: EnvLike = process.env): string | undefined {
	for (const prefix of PREFIXES) {
		const value = env[`${prefix}${name}`];
		if (value !== undefined && value !== "") return value;
	}
	return undefined;
}

/** 布尔/开关类：`1` / `true` 算开。 */
export function envFlag(name: string, env: EnvLike = process.env): boolean {
	const value = envStr(name, env)?.trim().toLowerCase();
	return value === "1" || value === "true";
}

/** 数字类；没设或不是数字都返回 `undefined`，由调用方决定默认值。 */
export function envNum(name: string, env: EnvLike = process.env): number | undefined {
	const value = envStr(name, env);
	if (value === undefined) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}
