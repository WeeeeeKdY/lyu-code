/**
 * telemetry adapter 的运行时自检 —— 类型对不等于行为对。
 *
 * 跑法：node scripts/check-trace-telemetry.ts
 *
 * 覆盖的语义（这些错了 trace 就没法用）：
 *   1. 父子 span 关系：子 span 的 parentId 必须是父 span 的 id
 *   2. 事件时间是**相对 span 起点**的偏移，不是墙钟
 *   3. 抛错时 span 仍然要落地，且 status 是 error（不然失败请求在 trace 里消失）
 *   4. 指标按 attributes 分组聚合，min/max/sum/count 正确
 *   5. propagation 能注入/还原，父 span 链不丢
 *   6. 认不出来的上下文不伪造 link
 */

import assert from "node:assert/strict";
import { createTraceTelemetry, type TraceSpan } from "../src/trace/telemetry.ts";

const spans: TraceSpan[] = [];
let clock = 1_000_000;
const now = (): number => clock;
const advance = (ms: number): void => {
	clock += ms;
};

const telemetry = createTraceTelemetry({
	traceId: "trace-abc",
	sink: { onSpan: (span) => spans.push(span) },
	now,
	windowStartMs: 0,
});

// ── 1 + 2：父子关系与事件相对时间 ────────────────────────────────────────────
await telemetry.startSpan({ name: "parent", attributes: { a: 1 } }, async (parent) => {
	advance(10);
	parent.addEvent("first_chunk");
	advance(5);
	parent.addEvent("block", { type: "text", chars: 7, index: 0 });

	await parent.startSpan({ name: "child" }, (child) => {
		advance(3);
		child.setAttributes({ done: true });
	});
	advance(2);
});

const parentSpan = spans.find((span) => span.name === "parent");
const childSpan = spans.find((span) => span.name === "child");
assert.ok(parentSpan, "父 span 没落地");
assert.ok(childSpan, "子 span 没落地");
assert.equal(childSpan.parentId, parentSpan.id, "父子关系丢了");
assert.equal(childSpan.traceId, "trace-abc", "子 span 跑到了别的 trace");
assert.equal(parentSpan.parentId, undefined, "根 span 不该有 parentId");
assert.equal(parentSpan.endedMs - parentSpan.startedMs, 20, "父 span 时长不对（10+5+3+2）");
assert.equal(childSpan.endedMs - childSpan.startedMs, 3, "子 span 时长不对");
assert.deepEqual(
	parentSpan.events.map((event) => event.timeMs),
	[10, 15],
	"事件时间必须是相对 span 起点的偏移",
);
assert.deepEqual(parentSpan.attributes, { a: 1 }, "span 属性被改动了");
assert.deepEqual(childSpan.attributes, { done: true }, "子 span 属性没记上");
assert.equal(parentSpan.status.status, "ok", "正常 span 的 status 应该是 ok");

// ── 3：抛错也要落地，且 status=error ────────────────────────────────────────
await assert.rejects(
	telemetry.startSpan({ name: "boom" }, () => {
		advance(1);
		throw new Error("provider exploded");
	}),
	/provider exploded/,
);
const failedSpan = spans.find((span) => span.name === "boom");
assert.ok(failedSpan, "抛错的 span 必须也落地，否则失败请求在 trace 里消失");
assert.equal(failedSpan.status.status, "error");
assert.equal(failedSpan.status.status === "error" && failedSpan.status.error?.message, "provider exploded");

// ── 4：指标聚合 ────────────────────────────────────────────────────────────
const metrics: unknown[] = [];
const metricsTelemetry = createTraceTelemetry({
	traceId: "trace-metrics",
	sink: { onSpan: () => {}, onMetrics: (all) => metrics.push(...all) },
	now,
	windowStartMs: 42,
});
metricsTelemetry.metrics?.counter("pi.ai.tokens", { unit: "token" }).add(10, { kind: "input" });
metricsTelemetry.metrics?.counter("pi.ai.tokens", { unit: "token" }).add(30, { kind: "input" });
metricsTelemetry.metrics?.counter("pi.ai.tokens", { unit: "token" }).add(7, { kind: "output" });
metricsTelemetry.flushMetrics();
// 再 flush 一次必须什么都不再发：drain 之后要清零，否则重复上报。
metricsTelemetry.flushMetrics();

assert.equal(metrics.length, 2, "同名指标不同 attributes 必须分开聚合，且重复 flush 不该重复上报");
const inputBucket = metrics.find(
	(m) => (m as { attributes: Record<string, unknown> }).attributes.kind === "input",
) as { count: number; sum: number; min: number; max: number; intervalMs: number; unit?: string };
assert.equal(inputBucket.count, 2, "input 桶应该累计 2 次");
assert.equal(inputBucket.sum, 40, "input 求和不对");
assert.equal(inputBucket.min, 10, "input 最小值不对");
assert.equal(inputBucket.max, 30, "input 最大值不对");
assert.equal(inputBucket.intervalMs, 42, "聚合窗口起点没带上");
assert.equal(inputBucket.unit, "token", "单位丢了");

// ── 5：propagation 往返 ────────────────────────────────────────────────────
let carrierKeys: string[] = [];
await telemetry.startSpan({ name: "root-for-carry" }, async (span) => {
	const carrier = telemetry.propagation?.inject(span);
	assert.ok(carrier, "inject 没给 carrier");
	carrierKeys = Object.keys(carrier);
	const extracted = telemetry.propagation?.extract(carrier);
	assert.ok(extracted, "extract 没还原上下文");
	await extracted.startSpan({ name: "after-propagate" }, (inner) => inner.setStatus({ status: "ok" }));
});
const propagated = spans.find((span) => span.name === "after-propagate");
const rootForCarry = spans.find((span) => span.name === "root-for-carry");
assert.ok(propagated && rootForCarry, "propagation 之后的 span 没落地");
assert.equal(propagated.parentId, rootForCarry.id, "跨上下文之后父子链断了");
assert.equal(propagated.traceId, "trace-abc", "跨上下文之后 traceId 变了");
assert.deepEqual(carrierKeys.sort(), ["x-lyu-span-id", "x-lyu-trace-id"], "carrier 头不对");

// ── 6：外来上下文不伪造 link ──────────────────────────────────────────────────
await telemetry.startSpan({ name: "linker" }, (span) => {
	span.addLink({ context: { startSpan: async () => undefined } as never });
	span.addLink({ context: span, attributes: { reason: "retry" } });
});
const linkerSpan = spans.find((span) => span.name === "linker");
assert.ok(linkerSpan, "linker span 没落地");
assert.equal(linkerSpan.links.length, 1, "只应该保留能认出来的那条 link");
assert.equal(linkerSpan.links[0].spanId, linkerSpan.id, "link 指向错了 span");
assert.deepEqual(linkerSpan.links[0].attributes, { reason: "retry" }, "link 属性丢了");

console.log(`PASS  共 ${spans.length} 个 span 落地，${metrics.length} 个指标桶`);
for (const span of spans) {
	console.log(`  span ${span.name} (${(span.endedMs - span.startedMs).toFixed(1)}ms, ${span.status.status})`);
}
