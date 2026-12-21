/**
 * Lux-desktop（paseo）内置浏览器启动器。
 *
 *   bun tests/paseo-browser.test.ts
 *
 * 四件事要钉住：
 *   1. 只有在 paseo 里（有 PASEO_AGENT_ID）才会去动 PLANNOTATOR_BROWSER；
 *   2. paseo 的 agent MCP 从 pi.getMcpServers() 里找（名字 paseo，或 url 带 /mcp/agents），
 *      找不到时退回 `--mcp-config` 那份临时文件；
 *   3. 设进去的必须是可直接 exec 的包装脚本（plannotator 是 spawn 直跑，不过 shell）；
 *   4. 那个脚本真的会拿 URL 去调 browser_new_tab，并带上 callerAgentId 与凭据头（假 MCP 验）。
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "paseo-browser-test-"));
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
	const {
		isInPaseoDesktop,
		paseoMcpEndpoint,
		mcpServersFromCliConfig,
		launcherScriptPath,
		ensurePaseoBrowserLauncher,
		enablePaseoBrowserForPlannotator,
		openInPaseoDesktop,
	} = await import("../src/paseo-browser.ts");

	const servers = [
		{ name: "agent-device", config: { url: "http://127.0.0.1:1/other" } },
		{
			name: "paseo",
			config: { url: "http://127.0.0.1:6767/mcp/agents", headers: { authorization: "Bearer tok" } },
		},
	];

	await check("isInPaseoDesktop：没有 PASEO_AGENT_ID 就是 false", () => {
		ok("空 env", isInPaseoDesktop({}) === false);
		ok("只有 PASEO_HOME", isInPaseoDesktop({ PASEO_HOME: "/x" }) === false);
		ok("有 PASEO_AGENT_ID", isInPaseoDesktop({ PASEO_AGENT_ID: "a1" }) === true);
	});

	await check("paseoMcpEndpoint：按名字找到 paseo，并补上 callerAgentId", () => {
		const endpoint = paseoMcpEndpoint(servers, { PASEO_AGENT_ID: "a1" });
		ok("找到端点", typeof endpoint?.url === "string");
		ok("url 带 callerAgentId", endpoint?.url === "http://127.0.0.1:6767/mcp/agents?callerAgentId=a1");
		ok("凭据头带上了", endpoint?.headers.authorization === "Bearer tok");
	});

	await check("paseoMcpEndpoint：名字不认识时按 /mcp/agents 兜底", () => {
		const endpoint = paseoMcpEndpoint(
			[{ name: "whatever", config: { url: "http://127.0.0.1:6767/mcp/agents" } }],
			{ PASEO_AGENT_ID: "a1" },
		);
		ok("按 url 找到了", endpoint?.url?.startsWith("http://127.0.0.1:6767/mcp/agents") === true);
	});

	await check("paseoMcpEndpoint：没有 paseo 就返回 undefined", () => {
		ok("只有别的服务器", paseoMcpEndpoint([{ name: "agent-device", config: { url: "http://x" } }], {}) === undefined);
		ok("空列表", paseoMcpEndpoint([], {}) === undefined);
	});

	await check("mcpServersFromCliConfig：从 --mcp-config 文件读（adapter 模式）", () => {
		const file = join(root, "mcp.json");
		writeFileSync(
			file,
			JSON.stringify({
				mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:6767/mcp/agents", headers: { authorization: "Bearer f" } } },
			}),
		);
		const fromFile = mcpServersFromCliConfig(["node", "lux", "--mcp-config", file]);
		ok("读到了 paseo", fromFile.some((server) => server.name === "paseo"));
		ok("没有 flag 时为空", mcpServersFromCliConfig(["node", "lux"]).length === 0);
	});

	await check("launcherScriptPath 指向同目录的 paseo-browser.mjs", () => {
		const script = launcherScriptPath();
		ok("找得到脚本", typeof script === "string" && existsSync(script as string));
		ok("文件名对", (script as string).endsWith("paseo-browser.mjs"));
	});

	await check("不在 paseo 里：不动 PLANNOTATOR_BROWSER", () => {
		const env: NodeJS.ProcessEnv = {};
		ok("返回 undefined", enablePaseoBrowserForPlannotator(servers, env) === undefined);
		ok("没设变量", env.PLANNOTATOR_BROWSER === undefined);
	});

	await check("在 paseo 里：PLANNOTATOR_BROWSER 指向可执行包装，且环境变量备好", () => {
		const env: NodeJS.ProcessEnv = { PASEO_AGENT_ID: "a1" };
		const wrapper = enablePaseoBrowserForPlannotator(servers, env);
		ok("返回了路径", typeof wrapper === "string");
		ok("文件在", existsSync(wrapper as string));
		ok("可执行", (statSync(wrapper as string).mode & 0o111) !== 0);
		const body = readFileSync(wrapper as string, "utf8");
		ok("包装里 exec 了当前 node", body.includes(process.execPath));
		ok("包装里带脚本路径", body.includes("paseo-browser.mjs"));
		ok("env 被设上", env.PLANNOTATOR_BROWSER === wrapper);
		ok("MCP url 放进 env", env.PLANNOTATOR_PASEO_MCP_URL?.includes("/mcp/agents") === true);
		ok("凭据头放进 env", env.PLANNOTATOR_PASEO_MCP_HEADERS?.includes("Bearer tok") === true);
	});

	await check("已经有人设了 PLANNOTATOR_BROWSER → 尊重它，不覆盖", () => {
		const env: NodeJS.ProcessEnv = { PASEO_AGENT_ID: "a1", PLANNOTATOR_BROWSER: "/usr/bin/some-browser" };
		ok("原样返回", enablePaseoBrowserForPlannotator(servers, env) === "/usr/bin/some-browser");
		ok("env 没变", env.PLANNOTATOR_BROWSER === "/usr/bin/some-browser");
	});

	await check("重复调用是幂等的（内容没变就不重写）", () => {
		const a = ensurePaseoBrowserLauncher();
		const b = ensurePaseoBrowserLauncher();
		ok("两次同路径", a === b && typeof a === "string");
	});

	await check("真跑脚本：对 paseo MCP 调 browser_new_tab（假服务器，SSE 应答）", async () => {
		const seen: { method: string; name?: string; args?: unknown; auth?: string; url?: string }[] = [];
		const server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const msg = JSON.parse(body || "{}");
				seen.push({
					method: msg.method,
					name: msg.params?.name,
					args: msg.params?.arguments,
					auth: req.headers.authorization,
					url: req.url,
				});
				if (msg.method === "initialize") {
					res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-1" });
					res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "fake" } } })}\n\n`);
					return;
				}
				if (msg.method === "notifications/initialized") {
					res.writeHead(202).end();
					return;
				}
				if (msg.method === "tools/call") {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(
						`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "Created browser tab" }] } })}\n\n`,
					);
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
				[script, "http://localhost:59999/review"],
				{
					env: {
						...process.env,
						PLANNOTATOR_PASEO_MCP_URL: `http://127.0.0.1:${port}/mcp/agents?callerAgentId=a1`,
						PLANNOTATOR_PASEO_MCP_HEADERS: JSON.stringify({ authorization: "Bearer tok" }),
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
		ok("工具是 browser_new_tab", call?.name === "browser_new_tab");
		const args = (call?.args ?? {}) as { url?: string };
		ok("URL 传对了", args.url === "http://localhost:59999/review");
		ok("带上了凭据头", call?.auth === "Bearer tok");
		ok("带上了 callerAgentId", call?.url?.includes("callerAgentId=a1") === true);
	});
	await check("openInPaseoDesktop：paseo 回 ok:false（browser_timeout）要算失败并重试", async () => {
		let calls = 0;
		const server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const msg = JSON.parse(body || "{}");
				if (msg.method === "initialize") {
					res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-1" });
					res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "fake" } } })}\n\n`);
					return;
				}
				if (msg.method === "notifications/initialized") {
					res.writeHead(202).end();
					return;
				}
				if (msg.method === "tools/call") {
					calls += 1;
					// 第一次：超时（注意：paseo 不设 isError，只给 structuredContent.ok=false）
					const payload =
						calls === 1
							? { structuredContent: { ok: false, error: { code: "browser_timeout", message: "Try browser_new_tab again." } } }
							: { structuredContent: { ok: true, result: { command: "new_tab", browserId: "b1" } } };
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "x" }], ...payload } })}\n\n`);
					return;
				}
				res.writeHead(404).end();
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		const opened = await openInPaseoDesktop(
			"http://127.0.0.1:18791/",
			[{ name: "paseo", config: { url: `http://127.0.0.1:${port}/mcp/agents`, headers: { authorization: "Bearer tok" } } }],
			{ PASEO_AGENT_ID: "a1" } as NodeJS.ProcessEnv,
		);
		server.close();
		ok("重试后成功", opened === true);
		ok("一共调了两次 browser_new_tab", calls === 2);
	});

	await check("openInPaseoDesktop：两次都 ok:false → 返回 false（不能报成功）", async () => {
		let calls = 0;
		const server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const msg = JSON.parse(body || "{}");
				if (msg.method === "initialize") {
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n\n`);
					return;
				}
				if (msg.method === "notifications/initialized") {
					res.writeHead(202).end();
					return;
				}
				if (msg.method === "tools/call") {
					calls += 1;
					res.writeHead(200, { "content-type": "text/event-stream" });
					res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [], structuredContent: { ok: false, error: { code: "browser_timeout" } } } })}\n\n`);
					return;
				}
				res.writeHead(404).end();
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		const opened = await openInPaseoDesktop(
			"http://127.0.0.1:18791/",
			[{ name: "paseo", config: { url: `http://127.0.0.1:${port}/mcp/agents` } }],
			{ PASEO_AGENT_ID: "a1" } as NodeJS.ProcessEnv,
		);
		server.close();
		ok("返回 false", opened === false);
		ok("重试了一次", calls === 2);
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.log(`\n❌ ${failures} 条没过`);
	process.exit(1);
}
console.log(`\n✅ paseo 浏览器启动器全部通过（${checks} 条断言）`);
