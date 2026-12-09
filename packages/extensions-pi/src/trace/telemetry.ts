/**
 * 一个能真正落盘的 telemetry adapter。
 *
 * 背景：上游的模型层（`@earendil-works/pi-ai`）早就写好了 span 语义 ——
 * `pi.ai.request` / `pi.ai.poll` 两个 span，`pi.ai.block` 等事件，tokens/cost 指标
 * （见 `AI_TELEMETRY_SCHEMA`）。但它默认拿到的是 `NOOP_TELEMETRY_CONTEXT`：
 * 全仓没有一个 `@opentelemetry/*` 依赖，也没有任何 exporter，所以那些 span 一直空转。
 *
 * 这个文件就是补上那一半：实现上游定义的 `TelemetryContext` 接口，
 * 把 span / metric 变成一个纯数据对象交出去（`TraceSink`），由调用方决定写文件还是发网络。
 *
 * 为什么类型只 `import type`：运行时不能依赖 `@earendil-works/pi-telemetry`。
 * 它只是 devDependency（钉在引擎同版本 1.5.2），用来做**类型级**一致性校验 ——
 * 上游接口一变，编译就红，而不是等线上静默丢数据。
 *
 * 现在还没有接到 core 里（那需要改 vendored dist）。接线点只有一处：
 * `createModels({ telemetry })`。接上之后模型 span 就会自动进同一个 trace。
 */

import type {
	AttributeValue,
	SpanAttributes,
	SpanLink,
	SpanOptions,
	SpanStatus,
	StoredMetric,
	StoredSpan,
	TelemetryCarrier,
	TelemetryContext,
	TelemetryMetrics,
	TelemetryPropagation,
	TelemetrySpan,
} from "@earendil-works/pi-telemetry";

/** 一条 span 落地后的形状，与上游 `StoredSpan` 完全一致。 */
export type TraceSpan = StoredSpan;
export type TraceMetric = StoredMetric;

export interface TraceSink {
	onSpan(span: StoredSpan): void;
	onMetrics?(metrics: readonly StoredMetric[]): void;
}

export interface TraceTelemetryOptions {
	/** 一个 session 一个 trace。 */
	traceId: string;
	sink: TraceSink;
	/** 可注入时钟，测试用。返回**带小数毫秒**的墙钟时间。 */
	now?: () => number;
	/** 指标聚合窗口起点，默认取 adapter 创建时间。 */
	windowStartMs?: number;
	/** 生成 span id，默认 16 位 hex。 */
	spanId?: () => string;
}

export interface TraceTelemetry extends TelemetryContext {
	/** 把累计的指标交出去并清零。 */
	flushMetrics(): void;
	readonly traceId: string;
}

/** 判空：`SpanAttributes` 允许 undefined 值，落地前清掉。 */
function compactAttributes(attributes: SpanAttributes | undefined): SpanAttributes {
	if (!attributes) return {};
	const out: Record<string, AttributeValue> = {};
	for (const [key, value] of Object.entries(attributes)) {
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/** 墙钟，带小数毫秒（`performance.now()` 本身是亚毫秒精度）。 */
function defaultNow(): number {
	if (typeof performance !== "undefined" && typeof performance.now === "function") {
		return performance.timeOrigin + performance.now();
	}
	return Date.now();
}

function defaultSpanId(): string {
	const bytes = new Uint8Array(8);
	if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
		crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
	}
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const TRACE_HEADER = "x-lyu-trace-id";
const SPAN_HEADER = "x-lyu-span-id";

/**
 * 记录用上下文。
 *
 * `TelemetryContext` 本身不带 id，但 span 需要 `parentId` / link 需要 `{traceId, spanId}`，
 * 所以自己建的上下文用 WeakMap 记住身份；外来上下文认不出就不伪造 link。
 */
interface ContextIdentity {
	traceId: string;
	spanId?: string;
}

export function createTraceTelemetry(options: TraceTelemetryOptions): TraceTelemetry {
	const { traceId, sink } = options;
	const now = options.now ?? defaultNow;
	const nextSpanId = options.spanId ?? defaultSpanId;
	const windowStartMs = options.windowStartMs ?? now();

	const identities = new WeakMap<object, ContextIdentity>();
	const metrics = createMetricsCollector(() => windowStartMs);

	function startChild(
		parent: ContextIdentity,
		spanOptions: SpanOptions,
		callback: (span: TelemetrySpan) => unknown,
	): Promise<unknown> {
		const spanId = nextSpanId();
		const startedMs = now();
		const attributes = compactAttributes(spanOptions.attributes);
		const events: { name: string; timeMs: number; attributes: SpanAttributes }[] = [];
		const links: { traceId: string; spanId: string; attributes?: SpanAttributes }[] = [];
		let status: SpanStatus = { status: "ok" };

		const settle = (): void => {
			sink.onSpan({
				id: spanId,
				traceId: parent.traceId,
				parentId: parent.spanId,
				name: spanOptions.name,
				startedMs,
				endedMs: now(),
				attributes,
				events,
				links,
				status,
			});
		};

		const context: TelemetryContext = {
			metrics: metrics.api,
			propagation: createPropagation(),
			startSpan<T>(inner: SpanOptions, innerCallback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
				return startChild({ traceId: parent.traceId, spanId }, inner, innerCallback) as Promise<T>;
			},
		};

		const span: TelemetrySpan = {
			...context,
			addEvent(name, eventAttributes) {
				events.push({
					name,
					timeMs: now() - startedMs,
					attributes: compactAttributes(eventAttributes),
				});
			},
			addLink(link) {
				const identity = identities.get(link.context as object);
				// 认不出来的上下文不伪造 link —— 假 id 比没有更糟。
				if (!identity?.spanId) return;
				links.push({
					traceId: identity.traceId,
					spanId: identity.spanId,
					...(link.attributes ? { attributes: compactAttributes(link.attributes) } : {}),
				});
			},
			setAttributes(extra) {
				Object.assign(attributes, compactAttributes(extra));
			},
			setStatus(next) {
				status = next;
			},
		};
		identities.set(span as object, { traceId: parent.traceId, spanId });
		identities.set(context as object, { traceId: parent.traceId, spanId });

		// 显式带进来的 links（SpanOptions.links）在这里补上。
		for (const link of spanOptions.links ?? []) {
			span.addLink(link);
		}

		const fail = (error: unknown): void => {
			status = {
				status: "error",
				error: {
					name: error instanceof Error ? error.name : "Error",
					message: error instanceof Error ? error.message : String(error),
				},
			};
			settle();
		};

		try {
			const result = callback(span);
			if (result && typeof (result as Promise<unknown>).then === "function") {
				return (result as Promise<unknown>).then(
					(value) => {
						settle();
						return value;
					},
					(error: unknown) => {
						fail(error);
						throw error;
					},
				);
			}
			settle();
			return Promise.resolve(result);
		} catch (error) {
			fail(error);
			return Promise.reject(error);
		}
	}

	function createPropagation(): TelemetryPropagation {
		return {
			inject(context) {
				const identity = identities.get(context as object);
				if (!identity) return undefined;
				const carrier: TelemetryCarrier = { [TRACE_HEADER]: identity.traceId };
				if (identity.spanId) carrier[SPAN_HEADER] = identity.spanId;
				return carrier;
			},
			extract(carrier) {
				const upstreamTrace = carrier?.[TRACE_HEADER];
				const upstreamSpan = carrier?.[SPAN_HEADER];
				const parent: ContextIdentity = { traceId: upstreamTrace || traceId, spanId: upstreamSpan };
				const extracted: TelemetryContext = {
					metrics: metrics.api,
					propagation: createPropagation(),
					startSpan<T>(inner: SpanOptions, innerCallback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
						return startChild(parent, inner, innerCallback) as Promise<T>;
					},
				};
				return extracted;
			},
		};
	}

	const root: TraceTelemetry = {
		traceId,
		metrics: metrics.api,
		propagation: createPropagation(),
		startSpan<T>(spanOptions: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
			return startChild({ traceId }, spanOptions, callback) as Promise<T>;
		},
		flushMetrics() {
			const collected = metrics.drain();
			if (collected.length > 0) sink.onMetrics?.(collected);
		},
	};

	return root;
}

/**
 * 指标聚合。
 *
 * 上游 `TelemetryMetrics` 是同步工厂 + 同步记录，落盘是异步的，所以这里先计数，
 * 由调用方在回合结束/会话结束时 `flushMetrics()` 一次性拿走。
 * 聚合键包含全部 attributes —— 同名指标不同属性必须分开算，否则 min/max 没有意义。
 */
function createMetricsCollector(windowStart: () => number): {
	api: TelemetryMetrics;
	drain: () => readonly StoredMetric[];
} {
	interface Bucket {
		name: string;
		kind: StoredMetric["kind"];
		unit?: string;
		attributes: SpanAttributes;
		count: number;
		sum: number;
		min: number;
		max: number;
	}
	const buckets = new Map<string, Bucket>();

	function record(
		kind: StoredMetric["kind"],
		name: string,
		unit: string | undefined,
		value: number,
		attributes: SpanAttributes | undefined,
	): void {
		if (!Number.isFinite(value)) return;
		const compact = compactAttributes(attributes);
		const key = `${kind}|${name}|${unit ?? ""}|${JSON.stringify(compact)}`;
		const existing = buckets.get(key);
		if (existing) {
			existing.count += 1;
			existing.sum += value;
			existing.min = Math.min(existing.min, value);
			existing.max = Math.max(existing.max, value);
			return;
		}
		buckets.set(key, {
			name,
			kind,
			...(unit ? { unit } : {}),
			attributes: compact,
			count: 1,
			sum: value,
			min: value,
			max: value,
		});
	}

	const api: TelemetryMetrics = {
		counter(name, instrumentOptions) {
			return {
				add(value, attributes) {
					record("counter", name, instrumentOptions?.unit, value, attributes);
				},
			};
		},
		upDownCounter(name, instrumentOptions) {
			return {
				add(value, attributes) {
					record("upDownCounter", name, instrumentOptions?.unit, value, attributes);
				},
			};
		},
		histogram(name, instrumentOptions) {
			return {
				record(value, attributes) {
					record("histogram", name, instrumentOptions?.unit, value, attributes);
				},
			};
		},
	};

	return {
		api,
		drain() {
			if (buckets.size === 0) return [];
			const intervalStart = windowStart();
			const out: StoredMetric[] = [];
			for (const bucket of buckets.values()) {
				out.push({
					intervalMs: intervalStart,
					name: bucket.name,
					kind: bucket.kind,
					...(bucket.unit ? { unit: bucket.unit } : {}),
					attributes: bucket.attributes,
					count: bucket.count,
					sum: bucket.sum,
					min: bucket.min,
					max: bucket.max,
				});
			}
			buckets.clear();
			return out;
		},
	};
}
