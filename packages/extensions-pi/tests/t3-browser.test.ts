/**
 * t3code 内置浏览器启动器。
 *
 *   bun tests/t3-browser.test.ts
 *
 * 三件事要钉住：
 *   1. 只有在 t3code 里（有 T3_MCP_URL + bearer）才会去动 PLANNOTATOR_BROWSER；
 *   2. 设进去的必须是一个**可直接 exec** 的包装脚本（plannotator 是 spawn 直跑，不过 shell）；
 *   3. 那个脚本真的会拿 URL 去调 t3code MCP 的 preview_open（用假 MCP 服务器验）。
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "t3-browser-test-"));
const agentDir = join(root, "agent");
mkdirSync(agentDir, { recursive: true });
process.env.PI_AGENT_DIR = agentDir;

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

try {
	const { resetAgentDirCache } = await import("../src/agent-dir.ts");
	resetAgentDirCache();
	const { isInT3code, enableT3BrowserForPlannotator, launcherScriptPath, ensureT3BrowserLauncher } = await import(
		"../src/t3-browser.ts"
	);

	await check("isInT3code：没有 T3_MCP_URL / bearer 就是 false", () => {
		ok("空 env", isInT3code({}) === false);
		ok("只有 URL", isInT3code({ T3_MCP_URL: "http://127.0.0.1:1/mcp" }) === false);
		ok(
			"URL + bearer",
			isInT3code({ T3_MCP_URL: "http://127.0.0.1:1/mcp", T3_MCP_BEARER_TOKEN: "t" }) === true,
		);
	});

	await check("launcherScriptPath 指向同目录的 t3-browser.mjs", () => {
		const script = launcherScriptPath();
		ok("找得到脚本", typeof script === "string" && existsSync(script as string));
		ok("文件名对", (script as string).endsWith("t3-browser.mjs"));
	});

	await check("不在 t3code 里：不动 PLANNOTATOR_BROWSER", () => {
		const env: NodeJS.ProcessEnv = {};
		ok("返回 undefined", enableT3BrowserForPlannotator(env) === undefined);
		ok("没设变量", env.PLANNOTATOR_BROWSER === undefined);
	});

	await check("在 t3code 里：PLANNOTATOR_BROWSER 指向一个可执行包装", () => {
		const env: NodeJS.ProcessEnv = { T3_MCP_URL: "http://127.0.0.1:1/mcp", T3_MCP_BEARER_TOKEN: "t" };
		const wrapper = enableT3BrowserForPlannotator(env);
		ok("返回了路径", typeof wrapper === "string");
		ok("文件在", existsSync(wrapper as string));
		ok("可执行", (statSync(wrapper as string).mode & 0o111) !== 0);
		const body = readFileSync(wrapper as string, "utf8");
		ok("包装里 exec 了当前 node", body.includes(process.execPath));
		ok("包装里带脚本路径", body.includes("t3-browser.mjs"));
		ok("env 也被设上了", env.PLANNOTATOR_BROWSER === wrapper);
	});

	await check("已经有人设了 PLANNOTATOR_BROWSER → 尊重它，不覆盖", () => {
		const env: NodeJS.ProcessEnv = {
			T3_MCP_URL: "http://127.0.0.1:1/mcp",
			T3_MCP_BEARER_TOKEN: "t",
			PLANNOTATOR_BROWSER: "/usr/bin/some-browser",
		};
		ok("原样返回", enableT3BrowserForPlannotator(env) === "/usr/bin/some-browser");
		ok("env 没变", env.PLANNOTATOR_BROWSER === "/usr/bin/some-browser");
	});

	await check("重复调用是幂等的（内容没变就不重写）", () => {
		const a = ensureT3BrowserLauncher();
		const b = ensureT3BrowserLauncher();
		ok("两次同路径", a === b && typeof a === "string");
	});

	await check("真跑脚本：它会对 t3code MCP 调 preview_open（假服务器）", async () => {
		const seen: { method: string; name?: string; args?: unknown }[] = [];
		const server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const msg = JSON.parse(body || "{}");
				seen.push({ method: msg.method, name: msg.params?.name, args: msg.params?.arguments });
				if (msg.method === "initialize") {
					res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
					res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "fake" } } }));
					return;
				}
				if (msg.method === "notifications/initialized") {
					res.writeHead(202).end();
					return;
				}
				if (msg.method === "tools/call") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
					return;
				}
				res.writeHead(404).end();
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;

		const script = launcherScriptPath() as string;
		await new Promise<void>((resolve) => {
			execFile(
				process.execPath,
				[script, "http://localhost:59999"],
				{
					env: {
						...process.env,
						T3_MCP_URL: `http://127.0.0.1:${port}/mcp`,
						T3_MCP_BEARER_TOKEN: "tok",
						T3_MCP_BROWSER_TOOLS: "1",
					},
					timeout: 10000,
				},
				(error) => {
					if (error) console.log(`    (脚本退出：${error.message})`);
					resolve();
				},
			);
		});
		server.close();

		const methods = seen.map((entry) => entry.method);
		ok("先 initialize", methods.includes("initialize"));
		ok("再 notifications/initialized", methods.includes("notifications/initialized"));
		const call = seen.find((entry) => entry.method === "tools/call");
		ok("调了 tools/call", call !== undefined);
		ok("工具是 preview_open", call?.name === "preview_open");
		const args = (call?.args ?? {}) as { url?: string; open?: boolean };
		ok("URL 传对了", args.url === "http://localhost:59999");
		ok("要求显示（open: true）", args.open === true);
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.log(`\n❌ ${failures} 条没过`);
	process.exit(1);
}
console.log(`\n✅ t3code 浏览器启动器全部通过（${checks} 条断言）`);
