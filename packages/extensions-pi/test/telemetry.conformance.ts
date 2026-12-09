/**
 * 类型级一致性校验：证明 `createTraceTelemetry` 真的实现了上游的 `TelemetryContext`。
 *
 * 这个文件不参与运行，只被 `tsc --noEmit` 检查。
 * 上游 `@earendil-works/pi-telemetry` 是 devDependency，钉死在引擎同版本（1.5.2）——
 * 接口一变这里就红，而不是等线上静默丢 span。
 */

import type {
	SpanAttributes,
	StoredSpan,
	TelemetryContext,
	TelemetrySpan,
} from "@earendil-works/pi-telemetry";
import { createTraceTelemetry, type TraceSink } from "../src/trace/telemetry.ts";

const sink: TraceSink = {
	onSpan(span) {
		// 反向验证：我们交出去的东西必须正好是上游的 StoredSpan。
		const exact: StoredSpan = span;
		void exact.traceId;
	},
	onMetrics(metrics) {
		void metrics;
	},
};

/** 1) 工厂产物可以直接当 TelemetryContext 用（也就是能传给 createModels）。 */
export const asContext: TelemetryContext = createTraceTelemetry({ traceId: "trace-1", sink });

/** 2) startSpan 的返回值与 span 方法必须匹配上游签名。 */
export async function exercise(): Promise<void> {
	const context: TelemetryContext = asContext;

	// metrics / propagation 是可选能力，实现方给了就应当可用。
	context.metrics?.counter("pi.ai.tokens", { unit: "token" }).add(1, { kind: "input" });
	context.metrics?.histogram("pi.ai.request.duration", { unit: "ms", boundaries: [10, 100] }).record(5);
	context.metrics?.upDownCounter("x").add(-1);

	const carrier = context.propagation?.inject(context);
	const parent = context.propagation?.extract(carrier);
	if (parent) {
		await parent.startSpan({ name: "child" }, (span: TelemetrySpan) => span.setStatus({ status: "ok" }));
	}

	const attributes: SpanAttributes = { "usage.input": 1, stop: "stop" };

	await context.startSpan({ name: "pi.ai.request", attributes }, async (span) => {
		span.addEvent("pi.ai.first_chunk");
		span.addEvent("pi.ai.block", { type: "text", index: 0, chars: 12 });
		span.setAttributes({ "cost.total": 0 });
		span.setStatus({ status: "error", error: { name: "provider_error", message: "boom" } });
		span.addLink({ context: span, attributes: { reason: "retry" } });

		// 子 span 走 span 自己的 startSpan，父子关系由 adapter 维护。
		await span.startSpan({ name: "pi.ai.block" }, (child) => child.setStatus({ status: "ok" }));
	});
}
