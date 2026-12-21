/**
 * skills-policy：按 workspace 禁用 skill。
 *
 *   bun tests/skills-policy.test.ts
 *
 * 四件事要钉住：
 *   1. 匹配规则：精确名字 + 简单 glob（大小写不敏感），不误伤别的名字；
 *   2. 策略文件读写：`<cwd>/<brand>/skills.json`，坏的/缺的文件当空策略；
 *   3. `before_agent_start` 真的把被禁的从 `systemPromptOptions.skills` 里剔掉；
 *   4. HTTP 面板：`/skills` 起服务 → `/api/state` 能看到全量（含被禁的），
 *      `POST /api/policy` 落盘并立刻反映到 state。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "skills-policy-test-"));
const agentHome = join(root, ".lux");
const agentDir = join(agentHome, "agent");
mkdirSync(agentDir, { recursive: true });
process.env.PI_AGENT_DIR = agentDir;
process.env.SKILLS_POLICY_NO_OPEN = "1";
process.env.SKILLS_POLICY_PORT = "0"; // 测试用临时端口

let checks = 0;
const ok = (label: string, condition: boolean) => {
	assert.ok(condition, label);
	checks += 1;
};
let failures = 0;
const check = async (label: string, fn: () => unknown | Promise<unknown>) => {
	try {
		await fn();
		console.log(`  ✓ ${label}`);
	} catch (error) {
		failures += 1;
		console.log(`  ✗ ${label}`);
		console.log(`    ${error instanceof Error ? error.message : String(error)}`);
	}
};

const skill = (name: string, extra: Record<string, unknown> = {}) => ({
	name,
	description: `${name} 的描述`,
	filePath: `/skills/${name}/SKILL.md`,
	baseDir: `/skills/${name}`,
	disableModelInvocation: false,
	sourceInfo: { source: "auto", scope: "user", origin: "top-level" },
	...extra,
});

try {
	const { resetAgentDirCache } = await import("../src/agent-dir.ts");
	resetAgentDirCache();
	const policies = await import("../src/skills-policy.ts");

	await check("brandDir 从 agentDir 推出品牌目录（.lux）", () => {
		ok("是 .lux", policies.brandDir() === ".lux");
	});

	await check("matchesDisabled：精确名字", () => {
		ok("命中", policies.matchesDisabled(["figma"], "figma") === true);
		ok("大小写不敏感", policies.matchesDisabled(["Figma"], "figma") === true);
		ok("不误伤前缀", policies.matchesDisabled(["fig"], "figma") === false);
		ok("空列表不命中", policies.matchesDisabled([], "figma") === false);
		ok("空 pattern 不命中", policies.matchesDisabled(["", "  "], "figma") === false);
	});

	await check("matchesDisabled：简单 glob（* / ?）", () => {
		ok("video-* 命中 video-editing", policies.matchesDisabled(["video-*"], "video-editing") === true);
		ok("video-* 不命中 film", policies.matchesDisabled(["video-*"], "film") === false);
		ok("? 单字符", policies.matchesDisabled(["a?c"], "abc") === true);
		ok("? 不匹配多个", policies.matchesDisabled(["a?c"], "abbc") === false);
		ok(". 被转义（不是正则通配）", policies.matchesDisabled(["a.c"], "abc") === false);
	});

	await check("filterSkills 剔除被禁的，保持顺序", () => {
		const list = [skill("alpha"), skill("video-editing"), skill("figma")];
		const kept = policies.filterSkills(list, ["video-*", "figma"]);
		ok("剩 alpha", kept.map((s) => s.name).join(",") === "alpha");
		ok("空禁用列表原样返回", policies.filterSkills(list, []).length === 3);
	});

	await check("策略读写：<cwd>/.lux/skills.json", () => {
		const cwd = join(root, "proj-a");
		mkdirSync(cwd, { recursive: true });
		ok("缺文件 → 空策略", policies.readPolicy(cwd).disabled.length === 0);
		const file = policies.writePolicy(cwd, ["video-*", "figma", "figma", "  "]);
		ok("落在 .lux 下", file === join(cwd, ".lux", "skills.json"));
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		ok("写进去了且去重", JSON.stringify(parsed.disabled) === JSON.stringify(["video-*", "figma"]));
		ok("读回来一致", JSON.stringify(policies.readPolicy(cwd).disabled) === JSON.stringify(["video-*", "figma"]));
		writeFileSync(file, "{ 坏的 json");
		ok("坏文件当空策略", policies.readPolicy(cwd).disabled.length === 0);
	});

	await check("existingPolicyPath：优先品牌目录，其次其它品牌里已存在的", () => {
		const cwd = join(root, "proj-b");
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "skills.json"), JSON.stringify({ version: 1, disabled: ["x"] }));
		ok("读到 .pi 的那份", policies.existingPolicyPath(cwd) === join(cwd, ".pi", "skills.json"));
		ok("readPolicy 也读它", policies.readPolicy(cwd).disabled[0] === "x");
	});

	await check("扩展：before_agent_start 把被禁的从 skills 里剔掉", async () => {
		const { default: ext } = await import("../extensions/skills-policy.ts");
		const handlers: Record<string, Function> = {};
		const commands: Record<string, { handler: Function }> = {};
		const messages: string[] = [];
		const fakePi = {
			on: (event: string, handler: Function) => {
				handlers[event] = handler;
			},
			registerCommand: (name: string, def: { handler: Function }) => {
				commands[name] = def;
			},
			sendMessage: (msg: { content?: string }) => {
				if (msg?.content) messages.push(msg.content);
			},
			getMcpServers: () => [],
		};
		ext(fakePi);
		ok("注册了 /skills 命令", typeof commands.skills?.handler === "function");
		ok("挂了 before_agent_start", typeof handlers.before_agent_start === "function");

		const cwd = join(root, "proj-c");
		mkdirSync(cwd, { recursive: true });
		policies.writePolicy(cwd, ["video-*"]);

		const options = {
			cwd,
			skills: [skill("alpha"), skill("video-editing"), skill("figma")],
		};
		handlers.before_agent_start({ systemPromptOptions: options });
		ok(
			"video-editing 被剔掉，其它保留",
			options.skills.map((s) => s.name).join(",") === "alpha,figma",
		);

		await check("HTTP 面板：/skills 起服务，/api/state 与 /api/policy 正常", async () => {
			await commands.skills.handler("", { mode: "rpc" });
			const said = messages.join("\n");
			const match = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(said);
			ok("消息里有地址", match !== null);
			const base = `http://127.0.0.1:${match![1]}`;

			const html = await fetch(`${base}/`).then((r) => r.text());
			ok("首页是 HTML", html.includes("skills · 开关"));

			const state = (await fetch(`${base}/api/state`).then((r) => r.json())) as {
				rows: { name: string; disabled: boolean; matchedBy: string[] }[];
				summary: { total: number; disabledByPolicy: number; visible: number };
				policyPath: string;
			};
			ok("列出全部 3 个 skill", state.rows.length === 3);
			ok("video-editing 标了 disabled 且写了命中 pattern",
				state.rows.find((r) => r.name === "video-editing")?.disabled === true &&
					state.rows.find((r) => r.name === "video-editing")?.matchedBy.includes("video-*") === true);
			ok("summary 对", state.summary.disabledByPolicy === 1 && state.summary.visible === 2);

			const res = await fetch(`${base}/api/policy`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ disabled: ["video-*", "figma"] }),
			});
			ok("POST /api/policy 200", res.ok === true);
			const after = JSON.parse(readFileSync(join(cwd, ".lux", "skills.json"), "utf8"));
			ok("落盘了", JSON.stringify(after.disabled) === JSON.stringify(["video-*", "figma"]));
			const next = (await fetch(`${base}/api/state`).then((r) => r.json())) as typeof state;
			ok("新状态里 figma 也禁了", next.summary.disabledByPolicy === 2 && next.summary.visible === 1);

			// 越权：Host 不是自己 → 403
			const bad = await fetch(`${base}/api/state`, { headers: { host: "evil.example" } }).catch(() => null);
			ok("Host 不对被拒（或连接失败）", bad === null || bad.status === 403);

			handlers.session_shutdown?.();
		});
	});

	await check("全局策略：<agentDir>/skills.json + 与 workspace 取并集（去重）", () => {
		const cwd = join(root, "proj-g");
		mkdirSync(cwd, { recursive: true });
		ok("全局路径在 agentDir 下", policies.globalPolicyPath() === join(agentDir, "skills.json"));
		ok("初始为空", policies.readGlobalPolicy().disabled.length === 0);

		policies.writeGlobalPolicy(["video-*", "figma"]);
		ok(
			"写读一致",
			JSON.stringify(policies.readGlobalPolicy().disabled) === JSON.stringify(["video-*", "figma"]),
		);
		policies.writePolicy(cwd, ["guard"]);
		const eff = policies.readEffectivePolicy(cwd);
		ok("并集：全局的在前", JSON.stringify(eff.disabled) === JSON.stringify(["video-*", "figma", "guard"]));
		ok(
			"两层各自分得清",
			JSON.stringify(eff.workspace) === JSON.stringify(["guard"]) &&
				JSON.stringify(eff.global) === JSON.stringify(["video-*", "figma"]),
		);

		policies.writePolicy(cwd, ["figma"]);
		ok(
			"两层都写了同一个 pattern 时只算一次",
			JSON.stringify(policies.readEffectivePolicy(cwd).disabled) === JSON.stringify(["video-*", "figma"]),
		);

		// 收拾干净，别影响后面的用例
		policies.writeGlobalPolicy([]);
		policies.writePolicy(cwd, []);
	});

	await check("HTTP /api/policy 支持 scope=global（写到全局文件）", async () => {
		const cwd = join(root, "proj-http-global");
		mkdirSync(cwd, { recursive: true });
		const handlers2: Record<string, Function> = {};
		const commands2: Record<string, { handler: Function }> = {};
		const messages2: string[] = [];
		const ext2 = (await import("../extensions/skills-policy.ts")).default;
		ext2({
			on: (event: string, handler: Function) => {
				handlers2[event] = handler;
			},
			registerCommand: (name: string, def: { handler: Function }) => {
				commands2[name] = def;
			},
			sendMessage: (msg: { content?: string }) => {
				if (msg?.content) messages2.push(msg.content);
			},
			getMcpServers: () => [],
		});
		handlers2.before_agent_start({
			systemPromptOptions: { cwd, skills: [skill("alpha"), skill("figma")] },
		});
		await commands2.skills.handler("", { mode: "rpc" });
		const match = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(messages2.join("\n"));
		ok("起了服务", match !== null);
		const base = `http://127.0.0.1:${match![1]}`;

		const res = await fetch(`${base}/api/policy`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ disabled: ["figma"], scope: "global" }),
		});
		ok("POST 200", res.ok === true);
		ok(
			"写到了全局文件",
			JSON.stringify(JSON.parse(readFileSync(join(agentDir, "skills.json"), "utf8")).disabled) ===
				JSON.stringify(["figma"]),
		);
		ok("workspace 文件没被碰（不存在）", existsSync(join(cwd, ".lux", "skills.json")) === false);

		const state = (await fetch(`${base}/api/state`).then((r) => r.json())) as {
			patternsGlobal: string[];
			patternsWorkspace: string[];
			summary: { disabledByGlobal: number; disabledByWorkspace: number };
			rows: { name: string; disabledGlobal: boolean; disabledWorkspace: boolean }[];
		};
		ok("state 带 patternsGlobal", JSON.stringify(state.patternsGlobal) === JSON.stringify(["figma"]));
		ok("state 的 workspace 是空", JSON.stringify(state.patternsWorkspace) === JSON.stringify([]));
		ok(
			"figma 标成 disabledGlobal",
			state.rows.find((r) => r.name === "figma")?.disabledGlobal === true &&
				state.rows.find((r) => r.name === "alpha")?.disabledGlobal === false,
		);
		ok("summary 分开计数", state.summary.disabledByGlobal === 1 && state.summary.disabledByWorkspace === 0);

		// 全局也参与 before_agent_start 的过滤
		const options = { cwd, skills: [skill("alpha"), skill("figma")] };
		handlers2.before_agent_start({ systemPromptOptions: options });
		ok("figma 被全局策略过滤掉", options.skills.map((s) => s.name).join(",") === "alpha");

		// 清掉全局策略
		policies.writeGlobalPolicy([]);
		handlers2.session_shutdown?.();
	});

	await check("TUI 组件：空格切换、g 切作用域、glob 命中时拒绝启用、Enter 返回 {scope, disabled}", async () => {
		const { editSkillsInTui, visibleWidth, truncateVisible } = await import("../src/skills-policy-tui.ts");

		ok("宽度：中文算 2 列", visibleWidth("ab中文") === 6);
		ok(
			"截断带省略号且不超宽",
			visibleWidth(truncateVisible("abcdefghij", 5)) <= 5 && truncateVisible("abcdefghij", 5).endsWith("…"),
		);

		const rows = [
			{
				name: "alpha",
				description: "a",
				scope: "user",
				disabled: false,
				disabledWorkspace: false,
				disabledGlobal: false,
				globallyDisabled: false,
				matchedBy: [],
				chars: 100,
			},
			{
				name: "video-editing",
				description: "v",
				scope: "user",
				disabled: true,
				disabledWorkspace: true,
				disabledGlobal: false,
				globallyDisabled: false,
				matchedBy: ["video-*"],
				chars: 200,
			},
			{
				name: "figma",
				description: "f",
				scope: "user",
				disabled: false,
				disabledWorkspace: false,
				disabledGlobal: false,
				globallyDisabled: false,
				matchedBy: [],
				chars: 150,
			},
		];
		const KEY: Record<string, string> = {
			"\u001b[A": "tui.select.up",
			"\u001b[B": "tui.select.down",
			"\r": "tui.select.confirm",
			"\u001b": "tui.select.cancel",
		};
		const theme = { fg: (_color: string, text: string) => text };
		const tui = { requestRender() {} };
		const keybindings = { matches: (data: string, action: string) => KEY[data] === action };

		let rendered = "";
		const makeCtx = (keys: string[]) => ({
			mode: "tui",
			ui: {
				custom: (factory: any) =>
					new Promise((resolve) => {
						const comp = factory(tui, theme, keybindings, resolve);
						rendered = comp.render(80).join("\n");
						for (const key of keys) comp.handleInput(key);
					}),
			},
		});

		// 光标在 alpha → 空格禁用；↓ 到 video-editing（被 glob 命中）按空格应被拒；↓ 到 figma → 禁用；Enter
		const res = await editSkillsInTui(
			makeCtx([" ", "\u001b[B", " ", "\u001b[B", " ", "\r"]) as any,
			rows,
			{ workspace: ["video-*"], global: [] },
		);
		ok("在 workspace 作用域", res?.scope === "workspace");
		ok("alpha 被加入禁用", res?.disabled.includes("alpha") === true);
		ok("原来的 video-* 保留", res?.disabled.includes("video-*") === true);
		ok("figma 被禁用", res?.disabled.includes("figma") === true);

		// 按 g 切到全局，再空格禁用 alpha → 返回 scope=global
		const resGlobal = await editSkillsInTui(
			makeCtx(["g", " ", "\r"]) as any,
			rows,
			{ workspace: [], global: [] },
		);
		ok("g 切到 global", resGlobal?.scope === "global");
		ok("全局里禁了 alpha", resGlobal?.disabled.includes("alpha") === true);
		ok("全局里没有 workspace 的 pattern", resGlobal?.disabled.includes("video-*") === false);

		const cancelled = await editSkillsInTui(makeCtx(["\u001b"]) as any, rows, {
			workspace: ["video-*"],
			global: [],
		});
		ok("Esc 返回 undefined（不修改）", cancelled === undefined);

		ok("渲染出 key hint", /Enter 保存/.test(rendered));
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.log(`\n❌ ${failures} 条没过`);
	process.exit(1);
}
console.log(`\n✅ skills-policy 全部通过（${checks} 条断言）`);
