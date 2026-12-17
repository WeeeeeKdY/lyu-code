/**
 * magpie 扩展：把本机 magpie 网关的模型注册成引擎的一个 provider。
 *
 *   bun tests/magpie.test.ts
 *
 * 要钉住三件事：
 *   1. magpie `/v1/models` 那套字段（context_window / pricing 每 token / modalities）映射对；
 *   2. 非聊天模型（输出不是 text）不混进对话模型列表；
 *   3. magpie 没开就不注册 provider（别挂个空壳）。
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";

import magpieExtension, { fetchMagpieModels, toModelConfig } from "../extensions/magpie.ts";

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

/** magpie /v1/models 的真实形状（截了一段）。 */
const SAMPLE = {
	id: "auto/gpt-5.6-luna",
	display_name: "GPT-5.6 Luna",
	owned_by: "claude-2",
	context_window: 922000,
	context_length: 922000,
	max_input_tokens: 922000,
	max_output_tokens: 128000,
	reasoning: true,
	modalities: { input: ["text", "image", "pdf"], output: ["text"] },
	pricing: {
		prompt: "0.0000002",
		completion: "0.0000012",
		input_cache_read: "0.00000002",
		input_cache_write: "0.00000025",
	},
};

try {
	await check("toModelConfig：把 magpie 的一条映射成引擎的模型配置", () => {
		const model = toModelConfig(SAMPLE);
		ok("有结果", model !== undefined);
		const m = model as NonNullable<typeof model>;
		ok("id 保留", m.id === "auto/gpt-5.6-luna");
		ok("name 用 display_name", m.name === "GPT-5.6 Luna");
		ok("reasoning 传下去", m.reasoning === true);
		ok("contextWindow 用 context_window", m.contextWindow === 922000);
		ok("maxTokens 用 max_output_tokens", m.maxTokens === 128000);
	});

	await check("toModelConfig：pricing 是每 token，要换成每百万 token", () => {
		const m = toModelConfig(SAMPLE) as NonNullable<ReturnType<typeof toModelConfig>>;
		ok("input 0.2", Math.abs(m.cost.input - 0.2) < 1e-9);
		ok("output 1.2", Math.abs(m.cost.output - 1.2) < 1e-9);
		ok("cacheRead 0.02", Math.abs(m.cost.cacheRead - 0.02) < 1e-9);
		ok("cacheWrite 0.25", Math.abs(m.cost.cacheWrite - 0.25) < 1e-9);
	});

	await check("toModelConfig：modalities 里有 image 才声明 image 输入", () => {
		const withImage = toModelConfig(SAMPLE) as NonNullable<ReturnType<typeof toModelConfig>>;
		ok("含 image", withImage.input.includes("image"));
		const textOnly = toModelConfig({
			id: "only-text",
			modalities: { input: ["text"], output: ["text"] },
		}) as NonNullable<ReturnType<typeof toModelConfig>>;
		ok("不含 image", !textOnly.input.includes("image"));
	});

	await check("toModelConfig：输出不是 text 的（图片/音频/嵌入）不当聊天模型", () => {
		ok(
			"图片模型被滤掉",
			toModelConfig({ id: "img-1", modalities: { input: ["text"], output: ["image"] } }) === undefined,
		);
		ok(
			"嵌入模型被滤掉",
			toModelConfig({ id: "emb-1", modalities: { input: ["text"], output: ["embedding"] } }) === undefined,
		);
	});

	await check("toModelConfig：没有 id 就丢掉；没有元数据也能用默认值", () => {
		ok("空 id → undefined", toModelConfig({}) === undefined);
		ok("空白 id → undefined", toModelConfig({ id: "   " }) === undefined);
		const bare = toModelConfig({ id: "bare-model" }) as NonNullable<ReturnType<typeof toModelConfig>>;
		ok("默认 contextWindow", bare.contextWindow === 128000);
		ok("默认 maxTokens", bare.maxTokens === 16384);
		ok("默认 cost 全 0", bare.cost.input === 0 && bare.cost.output === 0);
		ok("默认只吃 text", bare.input.length === 1 && bare.input[0] === "text");
		ok("没有 display_name 就用 id 当 name", bare.name === "bare-model");
	});

	await check("fetchMagpieModels：拉假服务器的 /v1/models 并映射", async () => {
		let sawAuth = "";
		const server = createServer((req, res) => {
			sawAuth = String(req.headers.authorization ?? "");
			if (req.url !== "/v1/models") {
				res.writeHead(404).end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [SAMPLE, { id: "img-1", modalities: { output: ["image"] } }] }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;

		const models = await fetchMagpieModels(`http://127.0.0.1:${port}/v1`, "magpie", 5000);
		server.close();

		ok("只留下聊天模型那一条", models.length === 1);
		ok("id 对", models[0]?.id === "auto/gpt-5.6-luna");
		ok("带上了 Bearer key", sawAuth === "Bearer magpie");
	});

	await check("fetchMagpieModels：服务器没有/连不上 → 空列表（不抛）", async () => {
		const models = await fetchMagpieModels("http://127.0.0.1:1/v1", "magpie", 1500);
		ok("空", models.length === 0);
	});

	await check("扩展工厂：magpie 在 → 注册 magpie provider 带模型列表", async () => {
		const server = createServer((req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [SAMPLE] }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;

		process.env.MAGPIE_BASE_URL = `http://127.0.0.1:${port}/v1`;
		const registered: { name: string; config: any }[] = [];
		const pi = { registerProvider: (name: string, config: unknown) => registered.push({ name, config }) };
		await magpieExtension(pi);
		server.close();
		delete process.env.MAGPIE_BASE_URL;

		ok("注册了一次", registered.length === 1);
		ok("provider 叫 magpie", registered[0]?.name === "magpie");
		const config = registered[0]?.config;
		ok("baseUrl 指向 magpie", config?.baseUrl === `http://127.0.0.1:${port}/v1`);
		ok("api 是 openai-completions", config?.api === "openai-completions");
		ok("模型列表进来了", Array.isArray(config?.models) && config.models.length === 1);
		ok("apiKey 写了", String(config?.apiKey ?? "").length > 0);
	});

	await check("扩展工厂：magpie 不在 → 什么都不注册", async () => {
		process.env.MAGPIE_BASE_URL = "http://127.0.0.1:1/v1";
		const registered: unknown[] = [];
		const pi = { registerProvider: (name: string, config: unknown) => registered.push({ name, config }) };
		await magpieExtension(pi);
		delete process.env.MAGPIE_BASE_URL;
		ok("没注册", registered.length === 0);
	});
} finally {
	delete process.env.MAGPIE_BASE_URL;
}

if (failures > 0) {
	console.log(`\n❌ ${failures} 条没过`);
	process.exit(1);
}
console.log(`\n✅ magpie 扩展全部通过（${checks} 条断言）`);
