/**
 * 记忆记录的结构。
 *
 * 借了 claude-mem 的 observation 思路（结构化字段而非自由文本），但砍到够用：
 * 它们有 8 个字段，我们只留 6 个——标题、正文、涉及文件、类型、时间、项目。
 */

export type MemoryKind = "session" | "note" | "decision" | "pitfall";

export interface MemoryRecord {
	/** 稳定 id，形如 m-<base36 时间>-<6 位随机> */
	id: string;
	/** 捕获时的 cwd，用于同项目加权 */
	project: string;
	kind: MemoryKind;
	/** 一行标题，检索结果里展示的就是它 */
	title: string;
	/** 提炼后的事实（新记录）。老记录这里存的是整段回答——没有 evidence 字段的就是老格式。 */
	text: string;
	/** 涉及的文件（相对或绝对路径） */
	files: string[];
	createdAt: number;
	/** 来源会话 id，可选 */
	sessionId?: string;
	/** 内容哈希，用于去重 */
	hash: string;
	/**
	 * 原始证据（整段回答，截断）。不参与向量索引、不进注入块，
	 * 只在 `recall` 里展开——避免把长文本当成事实去参与相似度。
	 */
	evidence?: string;
	/** 缺省视为 active（兼容老记录） */
	status?: MemoryStatus;
	/** 被哪条记录取代 */
	supersededBy?: string;
	supersededAt?: number;
}

/**
 * 记忆的生命周期状态。
 *
 * `superseded` 不是删除：旧记录原文保留，只是不再参与检索，
 * 因为「以前是怎么定的」本身也是有用的证据（想知道为什么改，就查旧记录）。
 */
export type MemoryStatus = "active" | "superseded";

export const MAX_TITLE = 200;
/** 提炼后的事实上限。超过这个长度就不叫「事实」了。 */
export const MAX_TEXT = 320;
/** 原始证据保留多少（只用于查证，不参与检索） */
export const MAX_EVIDENCE = 2000;
export const MAX_FILES = 20;

/** 把任意字符串压成单行并截断。 */
export function oneLine(text: string, max = MAX_TITLE): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function clampText(text: string, max = MAX_TEXT): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}
