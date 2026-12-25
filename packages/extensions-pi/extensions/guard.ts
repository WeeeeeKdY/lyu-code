/**
 * pi-guard：危险操作门禁 + 审计。
 *
 * 四种模式（`LYU_GUARD_MODE`）：
 *   - `off`     什么都不做
 *   - `audit`   只记审计日志，不拦（观察期用，先看你平时到底跑什么）
 *   - `ask`     交互模式下弹确认，headless（`--print`、workflow 节点）直接拒绝（默认）
 *   - `strict`  ask 级也直接拒绝，只有 allow 放行
 *
 * **失败一律放行**（fail-open），因为「永不打断会话」优先：门禁自身出 bug
 * 不应该让用户连正常命令都跑不了。要反过来设 `LYU_GUARD_FAIL=closed`。
 *
 * 写操作作用域（可选）：`LYU_GUARD_WRITE_SCOPE=cwd` 时，写文件落在会话目录（cwd）
 * 与 `guard.json` 的 `allowWrite` 白名单之外就要问。默认不启用 —— headless 下
 * 「写哪儿都要问」等于什么都做不了。
 *
 * 重复调用检测（可选，默认关）：`guard.json` 里写 `{"repeatLimit": 10}` 才开。
 * 同一个（工具 + 参数）在本进程累计到阈值就拦一次（防模型原地打转），拦完清零；
 * **按进程计数** —— 主会话 / 子代理 / workflow 节点各自一份，不通过环境变量共享。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "../src/agent-dir.ts";
import {
	judgeCommand,
	judgeFilePath,
	judgeWriteScope,
	type Verdict,
} from "../src/guard/rules.ts";
import {
	createRepeatTracker,
	normalizeRepeatLimit,
	DEFAULT_REPEAT_LIMIT,
} from "../src/guard/repeat.ts";
import { envStr } from "../src/env.ts";

type Mode = "off" | "audit" | "ask" | "strict";

const MODE = (envStr("GUARD_MODE") ?? "ask") as Mode;
const FAIL_CLOSED = envStr("GUARD_FAIL") === "closed";
const AUDIT_PATH = join(agentDir(), "guard-audit.jsonl");
/** any（默认，上游行为）| cwd（把写收进会话目录 + 白名单） */
const WRITE_SCOPE = envStr("GUARD_WRITE_SCOPE") === "cwd" ? "cwd" : "any";

interface GuardConfig {
	/** 豁免的规则 id */
	allow: Set<string>;
	/** 永远放行的写目录（`judgeWriteScope` 用，`~/` 展开） */
	allowWrite: string[];
	/** 重复调用检测的阈值；0 = 关（默认） */
	repeatLimit: number;
}

/** 用户豁免：`~/.pi/agent/guard.json` 里的 `{ "allow": [...], "allowWrite": [...], "repeatLimit": 10 }` */
function loadConfig(): GuardConfig {
	const path = join(agentDir(), "guard.json");
	if (!existsSync(path)) return { allow: new Set(), allowWrite: [], repeatLimit: 0 };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
			allow?: string[];
			allowWrite?: string[];
			repeatLimit?: unknown;
		};
		return {
			allow: new Set(Array.isArray(parsed.allow) ? parsed.allow : []),
			allowWrite: Array.isArray(parsed.allowWrite)
				? parsed.allowWrite.filter((dir) => typeof dir === "string" && dir)
				: [],
			repeatLimit: normalizeRepeatLimit(parsed.repeatLimit),
		};
	} catch {
		return { allow: new Set(), allowWrite: [], repeatLimit: 0 };
	}
}

function audit(entry: Record<string, unknown>): void {
	if (envStr("GUARD_AUDIT") === "0") return;
	try {
		mkdirSync(agentDir(), { recursive: true });
		appendFileSync(
			AUDIT_PATH,
			`${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`,
			{ mode: 0o600 },
		);
	} catch {
		/* 审计失败不该影响执行 */
	}
}

function preview(value: unknown, max = 400): string {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

export default function guardExtension(pi: any) {
	const config = loadConfig();
	const allowlist = config.allow;
	// 重复调用检测：默认关（repeatLimit=0）；按进程计数，guard 在每个引擎进程里各加载一份，
	// 子代理 / workflow 节点天然各有自己的账（不看环境变量，不继承父进程的计数）。
	const repeat = createRepeatTracker(config.repeatLimit);

	pi.on("tool_call", async (event: any, ctx: any) => {
		// 重复调用检测独立于门禁模式：它防的是在原地打转，不是危险操作。
		// 所以放在 `MODE === "off"` 之前，哪怕把门禁关了、只开这根保险丝也生效。
		try {
			const toolName = String(event?.toolName ?? "");
			const input = event?.input ?? {};
			const verdict = repeat.observe(toolName, input);
			if (verdict.blocked) {
				const summary = preview(toolName === "bash" ? input.command : input, 200);
				audit({
					tool: toolName,
					input: summary,
					level: "ask",
					rule: "repeat-call",
					decision: "blocked",
					count: verdict.previous + 1,
					limit: verdict.limit,
					cwd: ctx?.cwd,
				});
				return {
					block: true,
					reason: [
						`同一个 ${toolName} 调用（参数完全相同）已经重复 ${verdict.previous + 1} 次（repeatLimit=${verdict.limit}）—— 像是原地打转，已拦下这一次。`,
						`调用内容：${summary}`,
						`不要原样再试：换个做法（改参数、换工具、先查清原因）。若是用户要求你重复这个操作，跟他说一声为什么卡住。`,
					].join("\n"),
				};
			}
		} catch {
			/* 计数器自己出错不该拦住这一轮 */
		}

		if (MODE === "off") return;
		try {
			const toolName = String(event?.toolName ?? "");
			const input = event?.input ?? {};

			let verdict: Verdict = { level: "allow", rule: "none", why: "" };
			if (toolName === "bash") {
				const command = typeof input.command === "string" ? input.command : "";
				verdict = judgeCommand(command);
			} else if (toolName === "write" || toolName === "edit") {
				const path = typeof input.path === "string" ? input.path : "";
				verdict = judgeFilePath(path, "write");
				// 把写收进会话目录时，先过作用域；敏感文件已在上面判成 ask 的保持不动
				if (verdict.level === "allow" && WRITE_SCOPE === "cwd") {
					verdict = judgeWriteScope(path, String(ctx?.cwd ?? ""), config.allowWrite);
				}
			} else {
				return;
			}

			if (verdict.level === "allow" || allowlist.has(verdict.rule)) return;

			const summary =
				toolName === "bash" ? preview(input.command) : preview(input.path, 160);

			if (MODE === "audit") {
				audit({
					tool: toolName,
					input: summary,
					level: verdict.level,
					rule: verdict.rule,
					decision: "audit-only",
					cwd: ctx?.cwd,
				});
				return;
			}

			const denyNow =
				verdict.level === "deny" || MODE === "strict" || !ctx?.hasUI;

			if (denyNow) {
				audit({
					tool: toolName,
					input: summary,
					level: verdict.level,
					rule: verdict.rule,
					decision: "blocked",
					cwd: ctx?.cwd,
				});
				ctx?.ui?.notify?.(`pi-guard 已拦截：${verdict.why}`, "warning");
				return {
					block: true,
					reason: [
						`pi-guard 拒绝执行（规则 ${verdict.rule}）：${verdict.why}`,
						`命令：${summary}`,
						`如果确实需要，让用户自己做，或把 "${verdict.rule}" 加进 guard.json 的 allow 列表。`,
						`不要试图绕过这条规则（改写法、换工具、拆成多条）——那属于明知故犯。`,
					].join("\n"),
				};
			}

			// 交互模式：问用户。规则 id 写在标题里：传输层（ACP / HTTP）靠它做
			// 「本次会话都允许」（allow_always），不然下次同一规则又得再问一遍。
			const approved = await ctx.ui.confirm(
				`需要确认（${verdict.rule}）`,
				`${verdict.why}\n\n${summary}`,
			);
			audit({
				tool: toolName,
				input: summary,
				level: verdict.level,
				rule: verdict.rule,
				decision: approved ? "approved" : "rejected-by-user",
				cwd: ctx?.cwd,
			});
			if (!approved) {
				return {
					block: true,
					reason: `用户拒绝执行：${verdict.why}。换个不需要这一步的做法，或问用户想怎么办。`,
				};
			}
			return;
		} catch (err) {
			// 门禁自己出错：默认放行，但记下来
			audit({ error: err instanceof Error ? err.message : String(err), decision: "fail-open" });
			if (FAIL_CLOSED) {
				return { block: true, reason: "pi-guard 内部错误（fail-closed 模式），已阻止执行。" };
			}
			return;
		}
	});

	pi.registerCommand("guard", {
		description: "门禁：/guard [status|audit [n]]",
		async handler(args: string, ctx: any) {
			const emit = (text: string): void => {
				const ui = ctx?.ui;
				if (typeof ui?.notify === "function") ui.notify(text);
				else if (typeof ui?.print === "function") ui.print(text);
				else console.log(text);
			};
			const [, verb, ...rest] = String(args ?? "").trim().split(/\s+/);
			if (verb === "audit") {
				const limit = Number(rest[0]) > 0 ? Number(rest[0]) : 15;
				try {
					const lines = readFileSync(AUDIT_PATH, "utf-8").trim().split("\n").slice(-limit);
					emit(lines.join("\n") || "还没有审计记录。");
				} catch {
					emit("还没有审计记录。");
				}
				return;
			}
			emit(
				[
					`模式：${MODE}${FAIL_CLOSED ? "（fail-closed）" : "（fail-open）"}`,
					`写作用域：${WRITE_SCOPE}${WRITE_SCOPE === "cwd" ? `（白名单：${config.allowWrite.join(", ") || "无"}）` : ""}`,
					`豁免规则：${allowlist.size > 0 ? [...allowlist].join(", ") : "无"}`,
					`重复调用检测：${config.repeatLimit > 0 ? `开（阈值 ${config.repeatLimit}，按进程计数）` : `关（guard.json 里 repeatLimit 写 ${DEFAULT_REPEAT_LIMIT} 开启）`}`,
					`审计：${AUDIT_PATH}`,
					`改模式：LYU_GUARD_MODE（或 PI_GUARD_MODE）=off|audit|ask|strict；写作用域：LYU_GUARD_WRITE_SCOPE（或 PI_GUARD_WRITE_SCOPE）=cwd`,
				].join("\n"),
			);
		},
	});
}
