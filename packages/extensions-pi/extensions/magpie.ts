/**
 * magpie provider —— 把本机 magpie 网关上的模型直接注册给引擎。
 *
 * 为什么做成扩展而不是往 models.json 里抄 82 条：magpie 的模型表是活的（换源、加
 * 路由组、改价格都随时变），手抄必然过期；而引擎只认 models.json 里显式列出的模型
 * （不会去 GET /v1/models 自动发现）。扩展可以在**启动时**拉一次 —— 引擎的 async
 * 扩展工厂就是为这个准备的（docs/extensions.md#async-factory-functions），拉到的
 * 列表在正常启动和 `lux --list-models` 都可见。
 *
 * 地址默认 `http://127.0.0.1:3425/v1`（magpie 的本地网关，key 随便写它不校验），
 * 可用 MAGPIE_BASE_URL / MAGPIE_API_KEY 覆盖。magpie 没开的时候**不注册**这个
 * provider —— 挂一个空列表的 provider 只会在模型选择器里多一条没用的东西。
 */

/** magpie `GET /v1/models` 的一条。字段可能缺，都当可选处理。 */
interface MagpieModel {
	id?: unknown;
	display_name?: unknown;
	owned_by?: unknown;
	context_window?: unknown;
	context_length?: unknown;
	max_output_tokens?: unknown;
	max_input_tokens?: unknown;
	reasoning?: unknown;
	reasoning_levels?: unknown;
	modalities?: { input?: unknown; output?: unknown };
	pricing?: {
		prompt?: unknown;
		completion?: unknown;
		input_cache_read?: unknown;
		input_cache_write?: unknown;
	};
}

const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";
const DEFAULT_API_KEY = "magpie";
/** 本地网关；给 2s 就够，magpie 没开时不能把引擎启动拖住。 */
const FETCH_TIMEOUT_MS = 2_000;

const num = (value: unknown): number | undefined => {
	const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
	return Number.isFinite(n) ? n : undefined;
};

/** 每 token 的美元价 → 引擎要的「每百万 token」。magpie 的 pricing 是每 token。 */
const perMillion = (value: unknown): number => (num(value) ?? 0) * 1_000_000;

const includes = (list: unknown, name: string): boolean =>
	Array.isArray(list) && list.some((item) => String(item).toLowerCase() === name);

/** 把 magpie 的一条映射成引擎的 ProviderChatModelConfig；不够格（没 id / 非文本输出）返回 undefined。 */
export function toModelConfig(raw: MagpieModel) {
	const id = typeof raw?.id === "string" ? raw.id.trim() : "";
	if (!id) return undefined;
	// 图片/视频/音频/嵌入这些不是聊天模型，塞进对话模型列表只会让人选错
	if (raw.modalities?.output !== undefined && !includes(raw.modalities.output, "text")) return undefined;

	const contextWindow = num(raw.context_window) ?? num(raw.context_length) ?? num(raw.max_input_tokens) ?? 128_000;
	const maxTokens = num(raw.max_output_tokens) ?? 16_384;
	const reasoning = raw.reasoning === true;
	return {
		id,
		name: typeof raw.display_name === "string" && raw.display_name ? raw.display_name : id,
		reasoning,
		input: includes(raw.modalities?.input, "image") ? (["text", "image"] as ("text" | "image")[]) : (["text"] as ("text" | "image")[]),
		cost: {
			input: perMillion(raw.pricing?.prompt),
			output: perMillion(raw.pricing?.completion),
			cacheRead: perMillion(raw.pricing?.input_cache_read),
			cacheWrite: perMillion(raw.pricing?.input_cache_write),
		},
		contextWindow,
		maxTokens,
	};
}

/** 拉一次 magpie 的模型表；失败一律返回空（调用方据此不注册 provider）。 */
export async function fetchMagpieModels(
	baseUrl: string,
	apiKey: string,
	timeoutMs = FETCH_TIMEOUT_MS,
): Promise<ReturnType<typeof toModelConfig>[]> {
	try {
		const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
			headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) return [];
		const payload = (await response.json()) as { data?: unknown };
		const list = Array.isArray(payload?.data) ? (payload.data as MagpieModel[]) : [];
		return list.map(toModelConfig).filter((model): model is NonNullable<typeof model> => model !== undefined);
	} catch {
		return [];
	}
}

export default async function magpieExtension(pi: any): Promise<void> {
	const baseUrl = (process.env.MAGPIE_BASE_URL ?? DEFAULT_BASE_URL).trim();
	const apiKey = (process.env.MAGPIE_API_KEY ?? DEFAULT_API_KEY).trim();
	const models = await fetchMagpieModels(baseUrl, apiKey);
	// magpie 没开（或它不认这个地址）：什么都不注册，别留个空壳 provider
	if (models.length === 0) return;
	pi.registerProvider("magpie", {
		name: "magpie",
		baseUrl,
		api: "openai-completions",
		apiKey,
		models,
	});
}
