/**
 * 重复工具调用检测：同一个工具、同一份参数反复调 N 次就拦一下。
 *
 * 防的不是危险操作（那是 guard 的规则管），而是**模型原地打转**：卡住的 agent 会拿
 * 同一个 bash 命令 / 同一次 read 反复试，每轮烧掉上万 token 而毫无进展。
 * CatPaw Managed Agents 有同类配额（单 Agent 最大连续工具调用 20 次就终止），
 * 这里做成**扩展里的一条规则**，不是引擎能力。
 *
 * 语义（按产品要求定的）：
 *   - **默认关**（`guard.json` 不写 `repeatLimit` 或写 0）—— 它是个保险丝，不是默认行为；
 *   - 阈值默认 **10**：同一 `(toolName, 参数)` 在同一进程里累计到 10 次就拦一次，
 *     拦完计数清零（再攒满 10 次才会再拦）；
 *   - **按进程独立计数**：guard 在每个引擎进程（主会话 / 子代理 / workflow 节点）里各加载一份，
 *     天然分开；不通过环境变量传计数，所以子进程不会接着父进程的账。
 */

/** 默认阈值（`guard.json` 里 `repeatLimit` 不写时不用它 —— 默认是关；这是文档/命令里的推荐值）。 */
export const DEFAULT_REPEAT_LIMIT = 10;

/** 稳定序列化：同一个参数对象不同键序 = 同一个 key。 */
export function stableStringify(value: unknown): string {
	if (value === null || value === undefined) return "null";
	const type = typeof value;
	if (type === "string" || type === "number" || type === "boolean") return JSON.stringify(value);
	if (type === "bigint") return JSON.stringify(String(value));
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	if (type === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
	}
	return JSON.stringify(String(value));
}

export interface RepeatVerdict {
	/** 到了阈值，这次应该拦 */
	blocked: boolean;
	/** 这次调用之前，同一个 key 已经出现过几次（不含本次） */
	previous: number;
	/** 实际生效的阈值；0 = 没开 */
	limit: number;
}

export interface RepeatTracker {
	readonly limit: number;
	observe(toolName: string, input: unknown): RepeatVerdict;
	reset(): void;
}

/** 把 `guard.json` 的 `repeatLimit` 归一化：非正数 / NaN → 0（关）。 */
export function normalizeRepeatLimit(value: unknown): number {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return 0;
	return Math.min(Math.floor(n), 1000);
}

/**
 * 建一个本进程内的计数器。
 *
 * 凑到 `limit` 次时 `blocked: true`，同时把这个 key 的计数清掉 —— 模型换思路后再回来，
 * 重新攒满 limit 才会再拦；不这么做的话从第 10 次起每次都会被拦，会变成死墙。
 */
export function createRepeatTracker(limit: number): RepeatTracker {
	const effective = normalizeRepeatLimit(limit);
	const counts = new Map<string, number>();
	return {
		limit: effective,
		observe(toolName: string, input: unknown): RepeatVerdict {
			if (effective === 0) return { blocked: false, previous: 0, limit: 0 };
			const key = `${toolName}\u0000${stableStringify(input)}`;
			const previous = counts.get(key) ?? 0;
			const next = previous + 1;
			if (next >= effective) {
				counts.delete(key);
				return { blocked: true, previous, limit: effective };
			}
			counts.set(key, next);
			return { blocked: false, previous, limit: effective };
		},
		reset() {
			counts.clear();
		},
	};
}
