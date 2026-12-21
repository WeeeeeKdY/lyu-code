/**
 * skills-policy 的终端界面：`ctx.ui.custom()` 里的一个多选清单。
 *
 * 什么时候用：`ctx.mode === "tui"`（终端里 `lux` / `pi`）。Lux-desktop 走 RPC，
 * 那条路开的是网页面板（见 extensions/skills-policy.ts）。
 *
 * 两个作用域（按 `g` 切）：
 *   - 本 workspace：`<cwd>/<brand>/skills.json`
 *   - 全局：`<agentDir>/skills.json`（所有 workspace 都生效）
 *
 * 按键：
 *   ↑/↓        移动
 *   空格       勾选/取消（当前作用域）
 *   g          切换作用域（本 workspace ↔ 全局）
 *   字母       过滤（按 name / description 子串）
 *   Backspace  删过滤字
 *   Enter      保存并关闭
 *   Esc        有过滤字先清过滤；否则取消（不保存）
 *
 * 宽度：自己算可见宽度（ANSI 之外的字符，CJK / emoji 按 2 列），不 import
 * `@earendil-works/pi-tui` —— 那个包由引擎映射，本包 node_modules 里没有，
 * 静态 import 会让整个扩展在 tsc / 非 Pi 环境下解析失败。
 */

/** 从行里剥掉 ANSI 转义（只用于量宽度）。 */
const ANSI_RE = /\u001b\[[0-9;]*m/g;

function isWide(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) || // 韩文字母
		(cp >= 0x2e80 && cp <= 0x303e) || // CJK 部首、标点
		(cp >= 0x3041 && cp <= 0x33ff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) || // CJK 统一表意
		(cp >= 0xa000 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) || // 韩文音节
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) || // 全角
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) || // emoji
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

export function visibleWidth(text: string): number {
	const plain = text.replace(ANSI_RE, "");
	let width = 0;
	for (const ch of plain) width += isWide(ch.codePointAt(0) ?? 0) ? 2 : 1;
	return width;
}

/** 按可见宽度截断（超了用 … 收尾），不加样式。 */
export function truncateVisible(text: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	if (width === 1) return "…";
	let out = "";
	let used = 0;
	for (const ch of text) {
		const w = isWide(ch.codePointAt(0) ?? 0) ? 2 : 1;
		if (used + w > width - 1) break;
		out += ch;
		used += w;
	}
	return `${out}…`;
}

export type TuiPolicyScope = "workspace" | "global";

export interface TuiSkillRow {
	name: string;
	description: string;
	scope: string;
	disabled: boolean;
	disabledWorkspace: boolean;
	disabledGlobal: boolean;
	globallyDisabled: boolean;
	matchedBy: string[];
	chars: number;
}

/** 主题只需要 fg；用结构类型，免得依赖 pi 的类型。 */
export interface ThemeLike {
	fg(color: string, text: string): string;
}

export interface TuiContext {
	mode?: string;
	cwd?: string;
	ui?: {
		custom?: <T>(
			factory: (
				tui: { requestRender(): void },
				theme: ThemeLike,
				keybindings: { matches(data: string, action: string): boolean },
				done: (result: T) => void,
			) => { render(width: number): string[]; handleInput?(data: string): void; invalidate?(): void },
			options?: { blocked?: { kind: string; message: string } },
		) => Promise<T>;
		notify?: (message: string, level?: string) => void;
	};
}

const PAGE = 14;

/** 一个作用域里的 pattern 列表是否命中这个 skill 名（精确或 `*`/`?` glob）。 */
function patternMatches(pattern: string, name: string): boolean {
	const p = pattern.trim().toLowerCase();
	const n = name.trim().toLowerCase();
	if (!p || !n) return false;
	if (!/[*?]/.test(p)) return p === n;
	const regex = new RegExp(
		`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
	);
	return regex.test(n);
}

export interface TuiEditResult {
	scope: TuiPolicyScope;
	disabled: string[];
}

/**
 * 在终端里编辑禁用清单（可切本 workspace / 全局）。
 *
 * 返回 `{ scope, disabled }`：用户在哪个作用域里按的 Enter、那层的 pattern 列表；
 * 用户取消返回 undefined（不写盘）。
 */
export async function editSkillsInTui(
	ctx: TuiContext,
	rows: readonly TuiSkillRow[],
	patterns: { workspace: readonly string[]; global: readonly string[] },
): Promise<TuiEditResult | undefined> {
	if (typeof ctx.ui?.custom !== "function") return undefined;

	return ctx.ui.custom<TuiEditResult | undefined>(
		(tui, theme, keybindings, done) => {
			/** 工作副本：用户按空格改这两份，Enter 才写盘（写用户最后所在的那个作用域）。 */
			let workspace = [...patterns.workspace];
			let global = [...patterns.global];
			let scope: TuiPolicyScope = "workspace";
			let filter = "";
			let cursor = 0;
			let top = 0;
			let hint = "";
			let cachedWidth: number | undefined;
			let cachedLines: string[] | undefined;

			const invalidate = () => {
				cachedWidth = undefined;
				cachedLines = undefined;
			};

			/** 当前作用域正在编辑的 pattern 列表（可写）。 */
			const current = (): string[] => (scope === "global" ? global : workspace);
			const setCurrent = (next: string[]) => {
				if (scope === "global") global = next;
				else workspace = next;
			};
			const scopeLabel = () => (scope === "global" ? "全局（所有 workspace）" : "本 workspace");

			const filtered = (): TuiSkillRow[] => {
				const q = filter.trim().toLowerCase();
				if (!q) return [...rows];
				return rows.filter(
					(row) =>
						row.name.toLowerCase().includes(q) || row.description.toLowerCase().includes(q),
				);
			};

			const disabledInScope = (row: TuiSkillRow): boolean =>
				current().some((pattern) => patternMatches(pattern, row.name));

			const toggle = (row: TuiSkillRow): void => {
				if (row.globallyDisabled) {
					hint = `${row.name} 由 frontmatter disable-model-invocation 全局关闭，这里改不了`;
					return;
				}
				const list = current();
				if (disabledInScope(row)) {
					// 启用：去掉精确名字；如果还被 glob 命中，提示改策略文件
					const globMatched = list.filter(
						(pattern) => /[*?]/.test(pattern) && patternMatches(pattern, row.name),
					);
					if (globMatched.length > 0) {
						hint = `仍被 pattern 命中：${globMatched.join(", ")}（请改策略文件）`;
						return;
					}
					setCurrent(list.filter((item) => item.trim().toLowerCase() !== row.name.toLowerCase()));
				} else {
					setCurrent([...list, row.name]);
				}
				hint = "";
			};

			return {
				invalidate,
				render(width: number): string[] {
					if (cachedLines && cachedWidth === width) return cachedLines;
					cachedWidth = width;
					const list = filtered();
					if (cursor >= list.length) cursor = Math.max(0, list.length - 1);
					if (cursor < top) top = cursor;
					if (cursor >= top + PAGE) top = cursor - PAGE + 1;
					if (top > Math.max(0, list.length - PAGE)) top = Math.max(0, list.length - PAGE);

					const workspaceCount = rows.filter((row) => workspace.some((p) => patternMatches(p, row.name))).length;
					const globalCount = rows.filter((row) => global.some((p) => patternMatches(p, row.name))).length;
					const lines: string[] = [];
					lines.push(
						truncateVisible(
							`作用域：${scopeLabel()} —— 禁用 ${scope === "global" ? globalCount : workspaceCount} 个` +
								`（全局 ${globalCount} / 本 workspace ${workspaceCount}）` +
								`${filter ? `　过滤「${filter}」→ ${list.length}` : ""}`,
							width,
						),
					);
					lines.push(
						theme.fg(
							"dim",
							truncateVisible("↑↓ 移动　空格 勾选　g 切作用域（全局/本 workspace）　字母 过滤　Enter 保存　Esc 取消", width),
						),
					);
					lines.push("");

					const visible = list.slice(top, top + PAGE);
					if (visible.length === 0) {
						lines.push(theme.fg("dim", truncateVisible(filter ? "没有匹配的 skill" : "没有 skill", width)));
					}
					visible.forEach((row, index) => {
						const absoluteIndex = top + index;
						const isCursor = absoluteIndex === cursor;
						const offHere = disabledInScope(row);
						const offOther = scope === "global" ? row.disabledWorkspace : row.disabledGlobal;
						const box = row.globallyDisabled ? "–" : offHere ? "✗" : "✓";
						const marker = `${isCursor ? "›" : " "} ${box} `;
						const suffix = row.globallyDisabled
							? " [全局关闭]"
							: offHere
								? scope === "global"
									? " [全局禁用]"
									: " [禁用]"
								: offOther
									? scope === "global"
										? " [本 workspace 禁用]"
										: " [全局禁用]"
									: "";
						const text = truncateVisible(`${marker}${row.name}${suffix}  ${row.description}`, width);
						lines.push(
							isCursor ? theme.fg("accent", text) : offHere || row.globallyDisabled ? theme.fg("dim", text) : text,
						);
					});
					if (list.length > PAGE) {
						lines.push(
							theme.fg(
								"dim",
								truncateVisible(`${top + 1}–${Math.min(top + PAGE, list.length)} / ${list.length}`, width),
							),
						);
					}
					lines.push("");
					lines.push(
						theme.fg(
							hint ? "warning" : "dim",
							truncateVisible(hint || "Enter 保存到策略文件（下一轮生效）", width),
						),
					);
					cachedLines = lines;
					return lines;
				},
				handleInput(data: string): void {
					const list = filtered();
					if (keybindings.matches(data, "tui.select.up")) {
						cursor = (cursor - 1 + Math.max(1, list.length)) % Math.max(1, list.length);
					} else if (keybindings.matches(data, "tui.select.down")) {
						cursor = (cursor + 1) % Math.max(1, list.length);
					} else if (keybindings.matches(data, "tui.select.confirm")) {
						done({ scope, disabled: [...current()] });
						return;
					} else if (keybindings.matches(data, "tui.select.cancel")) {
						if (filter) {
							filter = "";
							cursor = 0;
							hint = "";
						} else {
							done(undefined);
							return;
						}
					} else if (data === "g") {
						scope = scope === "global" ? "workspace" : "global";
						hint = "";
					} else if (data === " ") {
						const row = list[cursor];
						if (!row) return;
						toggle(row);
					} else if (data === "\u007f" || data === "\b") {
						if (filter) {
							filter = filter.slice(0, -1);
							cursor = 0;
							hint = "";
						}
					} else if (data.length === 1 && /[a-zA-Z0-9_.*-]/.test(data)) {
						filter += data;
						cursor = 0;
						hint = "";
					} else {
						return;
					}
					invalidate();
					tui.requestRender();
				},
			};
		},
		{ blocked: { kind: "question", message: "选择要禁用的 skill（g 切全局/本 workspace）" } },
	);
}
