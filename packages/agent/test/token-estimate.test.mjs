/**
 * roadmap #2 的两条补丁（都在 scripts/vendor.mjs 的 PATCHES 里）：
 *
 *   usage-zero-input-untrusted —— prompt 侧为 0 的 usage（本地 relay 的形态）不再被采信
 *   cjk-token-estimate        —— 兜底估算从 chars/4 换成 CJK 加权
 *
 * 直接打 dist 里落盘后的代码，不是打补丁前的原文。
 *
 *   node test/token-estimate.test.mjs
 */

import assert from "node:assert/strict";
import { estimateContextTokens, estimateTokens, shouldCompact } from "../dist/core/compaction/compaction.js";

let failed = 0;
function it(name, fn) {
	try {
		fn();
		console.log(`  ✓ ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`  ✗ ${name}\n      ${error.message}`);
	}
}

function user(text) {
	return { role: "user", content: text };
}
/** 本地 relay 的形态：input/cache 全 0，只有 output 有数。 */
function relayAssistant(text, output) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, totalTokens: output },
	};
}
function normalAssistant(text, input, output) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: "stop",
		usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output },
	};
}

it("英文：仍是 chars/4（与上游一致）", () => {
	assert.equal(estimateTokens(user("a".repeat(400))), 100);
});

it("中文：约 1 token/字（上游是 0.25）", () => {
	const tokens = estimateTokens(user("字".repeat(400)));
	assert.equal(tokens, 400);
});

it("中英混排：英文 4 字符 1 token、汉字 1 字符 1 token", () => {
	assert.equal(estimateTokens(user(`${"a".repeat(200)}${"字".repeat(200)}`)), 250);
});

it("LYU_TOKEN_FALLBACK=0 退回上游 chars/4", () => {
	const previous = process.env.LYU_TOKEN_FALLBACK;
	process.env.LYU_TOKEN_FALLBACK = "0";
	try {
		assert.equal(estimateTokens(user("字".repeat(400))), 100);
	} finally {
		process.env.LYU_TOKEN_FALLBACK = previous;
	}
});

it("prompt 侧为 0 的 usage 不被采信：退回按内容估算", () => {
	const messages = [user("字".repeat(4000)), relayAssistant("好", 407)];
	const result = estimateContextTokens(messages);
	assert.equal(result.lastUsageIndex, null);
	assert.ok(result.tokens >= 4000, `应按 4000+ 估算，实际 ${result.tokens}`);
});

it("正常的 usage（input>0）仍然采信", () => {
	const messages = [user("字".repeat(4000)), normalAssistant("好", 12000, 500)];
	const result = estimateContextTokens(messages);
	assert.equal(result.lastUsageIndex, 1);
	assert.equal(result.tokens, 12500);
});

it("该压缩的时候真的会压缩（上游 chars/4 会漏掉）", () => {
	const settings = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
	const contextWindow = 200_000;
	// 30 万汉字：真实约 30 万 token，早该压缩；chars/4 只算 7.5 万，永远不压
	const messages = [user("字".repeat(300_000))];
	const tokens = estimateContextTokens(messages).tokens;
	assert.equal(tokens, 300_000);
	assert.equal(shouldCompact(tokens, contextWindow, settings), true);
	assert.equal(shouldCompact(Math.ceil(300_000 / 4), contextWindow, settings), false);
});

it("图片仍按 ESTIMATED_IMAGE_CHARS 计（4800 字符 → 1200 token）", () => {
	const message = { role: "user", content: [{ type: "image", data: "x" }] };
	assert.equal(estimateTokens(message), 1200);
});

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ token 兜底估算全部通过");
