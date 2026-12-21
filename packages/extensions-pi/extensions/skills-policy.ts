/**
 * skills-policy —— 按 workspace / 全局 开关 skill（可视化面板）。
 *
 * 做什么：
 *   - `before_agent_start` 里读两层策略（`<cwd>/.lux/skills.json` 与
 *     `<agentDir>/skills.json` 的 `disabled[]` 取并集），把命中的从
 *     `event.systemPromptOptions.skills` 里剔掉（引擎会用改后的数组重新渲染
 *     `<skills>` 段）—— 被禁的 skill 不再进 system prompt，省的就是那 16k token。
 *   - `/skills` 打开一个小面板（本地 127.0.0.1 上的网页）：按来源分组列出所有
 *     skill，勾掉即在当前作用域（本 workspace / 全局）禁用，自动保存到策略文件。
 *   - `/skills list` 在终端打一行摘要；`/skills off <name…>` / `on <name…>`
 *     不开页面也能改；加 `-g` / `--global` 就改全局那份。
 *
 * 为什么是网页而不是 `ctx.ui.custom`：自定义 TUI 组件在 RPC/ACP 下不可用
 * （Lux-desktop 走 RPC，`custom` 会被回 cancelled）。网页在终端和桌面都能用。
 * 在 Lux-desktop 里用 paseo MCP 的 `browser_new_tab` 开进内置浏览器
 * （见 src/paseo-browser.ts），其它环境退回系统浏览器。
 *
 * 安全边界：只监听 127.0.0.1；Host 必须是自己（挡 DNS rebinding）；带 Origin 的
 * 请求必须来自本页面（挡别的网页对本机端口的跨站表单）。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openInPaseoDesktop } from "../src/paseo-browser.ts";
import {
	brandDir,
	estimateSkillChars,
	filterSkills,
	existingPolicyPath,
	globalPolicyPath,
	matchesDisabled,
	readEffectivePolicy,
	readGlobalPolicy,
	readPolicy,
	writeGlobalPolicy,
	writePolicy,
	type PolicyScope,
	type SkillLike,
} from "../src/skills-policy.ts";
import { editSkillsInTui } from "../src/skills-policy-tui.ts";

const DEFAULT_PORT = Number(process.env.SKILLS_POLICY_PORT) || 18791;
/** 一次「回个 ok」里 skill 段占的大头，估算用：字符 / 3.6 ≈ token（中英混排）。 */
const CHARS_PER_TOKEN = 3.6;

interface SkillRow {
	name: string;
	description: string;
	filePath: string;
	/** user / project / temporary */
	scope: string;
	/** auto / local / cli / 包路径 */
	source: string;
	/** top-level / package */
	origin: string;
	/** 策略文件里被禁（workspace + 全局并集，实际生效） */
	disabled: boolean;
	/** 仅本 workspace 禁的 */
	disabledWorkspace: boolean;
	/** 仅全局禁的 */
	disabledGlobal: boolean;
	/** frontmatter `disable-model-invocation: true`（全局关，UI 里不可改） */
	globallyDisabled: boolean;
	/** 命中它的那几条 pattern（并集） */
	matchedBy: string[];
	matchedByWorkspace: string[];
	matchedByGlobal: string[];
	/** 这一条在 system prompt 里大约占多少字符 */
	chars: number;
}

function html(): string {
	try {
		return readFileSync(fileURLToPath(new URL("./skills-policy.html", import.meta.url)), "utf8");
	} catch {
		return "<!doctype html><meta charset=utf-8><body style='font:14px system-ui;padding:24px'>skills-policy: 找不到 skills-policy.html</body>";
	}
}

function openSystem(url: string): void {
	try {
		const platform = process.platform;
		const cmd = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
		const args = platform === "win32" ? ["/c", "start", "", url] : [url];
		const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
		child.once("error", () => undefined);
		child.once("spawn", () => child.unref());
	} catch {
		/* 开不开得出浏览器不该影响命令本身 */
	}
}

export default function skillsPolicyExtension(pi: any): void {
	/** 上一次 before_agent_start 拿到的全量 skill（含被禁的 —— 面板要能显示它们）。 */
	let skills: SkillLike[] = [];
	let cwd = process.cwd();
	let server: Server | null = null;
	let port = 0;

	const readBody = (req: IncomingMessage, limit = 512 * 1024): Promise<string> =>
		new Promise((resolve, reject) => {
			let size = 0;
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > limit) {
					reject(new Error("请求体过大"));
					req.destroy();
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", reject);
		});

	const hostOk = (req: IncomingMessage): boolean => {
		const host = req.headers.host ?? "";
		return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
	};
	const originOk = (req: IncomingMessage): boolean => {
		const origin = req.headers.origin;
		if (!origin) return true;
		return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
	};

	const buildState = () => {
		const policy = readEffectivePolicy(cwd);
		const rows: SkillRow[] = skills.map((skill) => {
			const matchedByWorkspace = policy.workspace.filter((pattern) => matchesDisabled([pattern], skill.name));
			const matchedByGlobal = policy.global.filter((pattern) => matchesDisabled([pattern], skill.name));
			const matchedBy = [...new Set([...matchedByGlobal, ...matchedByWorkspace])];
			return {
				name: skill.name,
				description: skill.description ?? "",
				filePath: skill.filePath ?? "",
				scope: skill.sourceInfo?.scope ?? "user",
				source: skill.sourceInfo?.source ?? "",
				origin: skill.sourceInfo?.origin ?? "top-level",
				disabled: matchedBy.length > 0,
				disabledWorkspace: matchedByWorkspace.length > 0,
				disabledGlobal: matchedByGlobal.length > 0,
				globallyDisabled: Boolean(skill.disableModelInvocation),
				matchedBy,
				matchedByWorkspace,
				matchedByGlobal,
				chars: estimateSkillChars(skill),
			};
		});
		rows.sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));
		const disabledChars = rows
			.filter((row) => row.disabled && !row.globallyDisabled)
			.reduce((sum, row) => sum + row.chars, 0);
		const visible = rows.filter((row) => !row.disabled && !row.globallyDisabled).length;
		const workspacePolicy = readPolicy(cwd);
		const globalPolicy = readGlobalPolicy();
		return {
			cwd,
			brand: brandDir(),
			policyPath: existingPolicyPath(cwd),
			globalPolicyPath: globalPolicyPath(),
			updatedAt: workspacePolicy.updatedAt ?? null,
			globalUpdatedAt: globalPolicy.updatedAt ?? null,
			patterns: policy.disabled,
			patternsWorkspace: policy.workspace,
			patternsGlobal: policy.global,
			rows,
			summary: {
				total: rows.length,
				visible,
				disabledByPolicy: rows.filter((row) => row.disabled).length,
				disabledByWorkspace: rows.filter((row) => row.disabledWorkspace).length,
				disabledByGlobal: rows.filter((row) => row.disabledGlobal).length,
				globallyDisabled: rows.filter((row) => row.globallyDisabled).length,
				disabledChars,
				estimatedSavedTokens: Math.round(disabledChars / CHARS_PER_TOKEN),
			},
		};
	};

	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		if (!hostOk(req) || !originOk(req)) {
			res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
			res.end("forbidden");
			return;
		}
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const json = (status: number, payload: unknown) => {
			res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
			res.end(JSON.stringify(payload));
		};

		if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
			res.end(html());
			return;
		}
		if (req.method === "GET" && url.pathname === "/api/state") {
			json(200, buildState());
			return;
		}
		if (req.method === "POST" && url.pathname === "/api/policy") {
			try {
				const body = JSON.parse((await readBody(req)) || "{}") as { disabled?: unknown; scope?: unknown };
				if (!Array.isArray(body.disabled)) {
					json(400, { error: "disabled 必须是字符串数组" });
					return;
				}
				const disabled = body.disabled.filter((item): item is string => typeof item === "string");
				const scope: PolicyScope = body.scope === "global" ? "global" : "workspace";
				const file = scope === "global" ? writeGlobalPolicy(disabled) : writePolicy(cwd, disabled);
				json(200, { ...buildState(), writtenTo: file, scope });
			} catch (error) {
				json(400, { error: error instanceof Error ? error.message : String(error) });
			}
			return;
		}
		json(404, { error: "not found" });
	};

	const ensureServer = async (): Promise<{ port: number; url: string }> => {
		if (server && port > 0) return { port, url: `http://127.0.0.1:${port}/` };
		const bind = (candidate: number): Promise<{ srv: Server; bound: number }> =>
			new Promise((resolve, reject) => {
				const s = createServer((req, res) => void handle(req, res));
				s.once("error", reject);
				s.listen(candidate, "127.0.0.1", () =>
					resolve({ srv: s, bound: (s.address() as { port: number }).port }),
				);
			});
		let started: { srv: Server; bound: number };
		try {
			started = await bind(DEFAULT_PORT);
		} catch {
			// 默认端口被占（比如另一个会话已经起过了）→ 换一个临时端口；
			// 面板就在这次会话里用，URL 会打印给用户。
			started = await bind(0);
		}
		server = started.srv;
		port = started.bound;
		return { port, url: `http://127.0.0.1:${port}/` };
	};

	pi.on("before_agent_start", (event: any) => {
		try {
			const options = event?.systemPromptOptions;
			if (!options || !Array.isArray(options.skills)) return;
			if (typeof options.cwd === "string" && options.cwd) cwd = options.cwd;
			skills = [...options.skills];
			const { disabled } = readEffectivePolicy(cwd);
			if (disabled.length > 0) options.skills = filterSkills(options.skills, disabled);
		} catch {
			/* 过滤失败就让引擎按原样渲染，不能让这一轮起不来 */
		}
	});

	pi.registerCommand?.("skills", {
		description: "按 workspace 开关 skill（禁用后不进 system prompt）；打开可视化面板",
		handler: async (args: string, ctx: any) => {
			const text = (args ?? "").trim();
			const say = (content: string) => pi.sendMessage?.({ customType: "skills-policy", content, display: true });

			// 会话刚开始、还没跑过 before_agent_start 时 skills 还是空的 —— 向命令上下文要一份
			// 当前的全量（未过滤）options，面板/命令才有东西可列。
			try {
				const options = ctx?.getSystemPromptOptions?.();
				if (Array.isArray(options?.skills) && options.skills.length > 0) {
					skills = [...options.skills];
					if (typeof options.cwd === "string" && options.cwd) cwd = options.cwd;
				}
			} catch {
				/* 拿不到就用上一次的 */
			}

			if (text.startsWith("list")) {
				const state = buildState();
				const disabled = state.rows.filter((row) => row.disabled);
				say(
					[
						`workspace: ${state.cwd}`,
						`本 workspace 策略: ${state.policyPath}  （禁用 ${state.summary.disabledByWorkspace} 个）`,
						`全局策略:        ${state.globalPolicyPath}  （禁用 ${state.summary.disabledByGlobal} 个）`,
						`skill ${state.summary.total} 个：可见 ${state.summary.visible}、策略禁用 ${state.summary.disabledByPolicy}（两层并集）、全局关闭 ${state.summary.globallyDisabled}`,
						state.summary.estimatedSavedTokens > 0
							? `禁掉的这些大约省 ~${state.summary.estimatedSavedTokens} token / 轮`
							: "还没有禁掉任何 skill",
						...(disabled.length
							? [
									"",
									"已禁用：",
									...disabled.map(
										(row) =>
											`  - ${row.name}  (${row.matchedBy.join(", ")}${row.disabledGlobal ? " · 全局" : " · workspace"})`,
									),
								]
							: []),
						"",
						"用法：/skills                    打开面板（可切全局 / 本 workspace）",
						"      /skills off <name…>       本 workspace 禁用",
						"      /skills off -g <name…>    全局禁用（所有 workspace）",
						"      /skills on  <name…> [-g]  取消禁用",
					].join("\n"),
				);
				return;
			}

			if (text.startsWith("off ") || text.startsWith("on ")) {
				const tokens = text.split(/\s+/);
				const verb = tokens[0]!;
				// -g / --global 写在哪儿都行（动词后、名字后）
				const isGlobal = tokens.some((token) => token === "-g" || token === "--global");
				const names = tokens.slice(1).filter((token) => token !== "-g" && token !== "--global");
				const current = (isGlobal ? readGlobalPolicy() : readPolicy(cwd)).disabled;
				let next = [...current];
				if (verb === "off") {
					for (const name of names) if (name && !next.includes(name)) next.push(name);
				} else {
					const remaining: string[] = [];
					for (const pattern of next) {
						const removes = names.some((name) => matchesDisabled([name], pattern) || pattern === name);
						if (!removes) remaining.push(pattern);
					}
					next = remaining;
				}
				const file = isGlobal ? writeGlobalPolicy(next) : writePolicy(cwd, next);
				say(
					`${verb === "off" ? "已禁用" : "已启用"}（${isGlobal ? "全局" : "本 workspace"}）：${names.join(", ") || "(没给名字)"}\n策略文件: ${file}\n（下一轮开始生效）`,
				);
				return;
			}

			// 终端里：直接用 TUI 多选清单（ctx.ui.custom）——比开浏览器快。
			if (ctx?.mode === "tui") {
				try {
					const state = buildState();
					const result = await editSkillsInTui(ctx, state.rows, {
						workspace: state.patternsWorkspace,
						global: state.patternsGlobal,
					});
					if (result === undefined) {
						say("已取消（策略未改）");
						return;
					}
					const file =
						result.scope === "global"
							? writeGlobalPolicy(result.disabled)
							: writePolicy(cwd, result.disabled);
					const after = buildState();
					say(
						`已保存（${result.scope === "global" ? "全局" : "本 workspace"}）→ ${file}\n` +
							`禁用 ${after.summary.disabledByPolicy} 个（全局 ${after.summary.disabledByGlobal} / 本 workspace ${after.summary.disabledByWorkspace}），可见 ${after.summary.visible} 个` +
							(after.summary.estimatedSavedTokens > 0
								? `，大约省 ~${after.summary.estimatedSavedTokens} token / 轮`
								: "") +
							"\n（下一轮生效）",
					);
				} catch (error) {
					say(`TUI 面板起不来：${error instanceof Error ? error.message : String(error)}`);
				}
				return;
			}

			try {
				const { url } = await ensureServer();
				let where = "none";
				// 测试 / 无头环境：只把地址打出来，不开浏览器
				if (process.env.SKILLS_POLICY_NO_OPEN !== "1") {
					if (ctx?.mode !== "tui") {
						const opened = await openInPaseoDesktop(url, pi.getMcpServers?.());
						if (opened) where = "desktop";
						else {
							openSystem(url);
							where = "system";
						}
					} else {
						openSystem(url);
						where = "system";
					}
				}
				say(
					where === "desktop"
						? `skills 面板已在 Lux-desktop 内置浏览器打开：${url}`
						: where === "system"
							? `skills 面板：${url}（已在系统浏览器打开）`
							: `skills 面板：${url}`,
				);
			} catch (error) {
				say(`skills 面板起不来：${error instanceof Error ? error.message : String(error)}`);
			}
		},
	});

	pi.on?.("session_shutdown", () => {
		try {
			server?.close();
		} catch {
			/* 关服务失败无所谓 */
		}
		server = null;
		port = 0;
	});
}
