/**
 * pi 记忆系统扩展。
 *
 * 设计取舍（详见 docs/memory-system-todo.md）：
 *   - 会话结束落一条 + `remember` 显式记 + 纯 embedding 检索注入。
 *   - 不做常驻 observer（claude-mem 每个工具调用跑一遍模型，贵到要开订阅）。
 *   - 不做向量库（2000 条暴力余弦 1ms）。
 *   - 任何环节失败都静默降级，绝不打断会话。
 *
 * 注入用 `message` 而不是改 systemPrompt：systemPrompt 一变，KV 缓存前缀全失效，
 * 每轮多花一次完整 prefill 的钱。往对话尾部追加消息不破坏前缀缓存。
 */

import { Type } from "typebox";
import { archiveStore, maybeArchive } from "../src/memory/archive.ts";
import { captureFromMessages, makeNote } from "../src/memory/capture.ts";
import {
	describeEmbedderProblem,
	embed,
	embedMany,
	isEmbedderDisabled,
	isEmbedderReady,
	modelId,
	readyWithin,
	warmup,
} from "../src/memory/embed.ts";
import { configPath, loadMemoryConfig, writeMemoryConfig } from "../src/memory/config.ts";
import { reembedNeeded, reembedStore } from "../src/memory/reembed.ts";
import { formatHitsForHuman, formatHitsForTool, formatMemoryBlock, BRIEF_LIMIT, BRIEF_MAX_BLOCK_CHARS, BRIEF_MAX_ITEM_CHARS } from "../src/memory/format.ts";
import { keywordSearch, searchMemory, filterByIdentifiers, type Hit } from "../src/memory/search.ts";
import { findSuperseded, supersedeThreshold } from "../src/memory/supersede.ts";
import { appendRecord, loadStoreCached, storeCacheInfo, projectKey } from "../src/memory/store.ts";
import type { MemoryRecord } from "../src/memory/types.ts";
import { touchUsage } from "../src/memory/usage.ts";

/** 会话空闲多久后落盘。太短会把中间态也记下来，太长进程被杀就丢了。 */
const CAPTURE_DEBOUNCE_MS = 20_000;
/** 首轮等嵌入器加载的上限。缓存命中约 250ms。 */
const WAIT_FOR_EMBEDDER_MS = 600;
/** 子代理会带 PI_MEMORY_MODE=off：它们不该重复注入记忆，也不该写记忆。 */
const DISABLED = process.env.PI_MEMORY_MODE === "off";
/** 冷热归档自动跑的开/关（PI_MEMORY_ARCHIVE=0 关掉；手动 /memory archive 仍可用）。 */
const ARCHIVE_ENABLED = process.env.PI_MEMORY_ARCHIVE !== "0";

/**
 * 注入档位。
 *
 *   brief（默认）—— 2 条 / 400 字符，只负责「提醒你有记忆」，深挖交给 recall 工具
 *   full        —— 5 条 / 1600 字符，旧行为（每轮 ~1100–1600 token）
 *   off         —— 不注，完全靠 recall
 *
 * 为什么默认 brief 而不是 off：模型不会去查它不知道自己忘掉的东西。
 * 留一小块的成本是每轮 ~300 token，换的是「用户提到上次时不会现编」。
 */
type InjectMode = "off" | "brief" | "full";

function resolveInjectMode(): InjectMode {
	const raw = (process.env.LYU_MEMORY_INJECT ?? process.env.PI_MEMORY_INJECT ?? "").trim().toLowerCase();
	if (raw === "off" || raw === "0" || raw === "no" || raw === "false") return "off";
	if (raw === "full" || raw === "all") return "full";
	return "brief";
}

const INJECT_MODE: InjectMode = resolveInjectMode();

/** 因为嵌入器不可用而没存下来的条数。用来在 /memory 里说真话。 */
let skippedWrites = 0;
/** 本次进程里被新结论取代的旧记录条数，`/memory` 里显示。 */
let supersededWrites = 0;

interface SessionState {
	sessionId?: string;
	cwd: string;
	project: string;
	/** 本会话已注入的 id，避免同一轮反复推同一条 */
	injected: Set<string>;
	/** 最近一次 agent_end 的完整消息，落盘时用 */
	lastMessages: unknown[];
	lastPrompt: string;
	captureTimer: ReturnType<typeof setTimeout> | undefined;
	captured: boolean;
	/** 本会话是否已经报过「嵌入器坏了」，避免每轮都弹一次 */
	embedderWarned: boolean;
}

function logError(where: string, err: unknown): void {
	// 只在显式调试时出声，正常运行一声不吭
	if (process.env.PI_MEMORY_DEBUG !== "1") return;
	console.error(`[memory] ${where}: ${err instanceof Error ? err.message : String(err)}`);
}

interface PersistOutcome {
	ok: boolean;
	/** 这次写入取代了几条旧结论（0 表示没有冲突） */
	superseded: number;
}

/** 写一条记忆：嵌入 + 找冲突 + 落盘。全程 try/catch，失败就只是「没记住」。 */
async function persist(
	record: MemoryRecord | null,
	explicitSupersedes: string[] = [],
): Promise<PersistOutcome> {
	if (!record) return { ok: false, superseded: 0 };
	if (process.env.PI_MEMORY_MODE === "off") return { ok: false, superseded: 0 };
	try {
		const vector = await embed(`${record.title}\n${record.text}`);
		if (!vector) {
			// 没向量就是没存下来——计数，不要装作记住了
			skippedWrites++;
			return { ok: false, superseded: 0 };
		}
		// 这里只是挑接管候选（真正的去重/写入在 appendRecord 里，那边是锁内全量重读）——
		// 用缓存够用，不然每轮 persist 又把整个 jsonl 读一遍，缓存就白做了。
		const store = loadStoreCached();
		// 显式指定的优先（模型刚用 recall 看到过 id，它比余弦更清楚哪条该被推翻）
		// recall 里显示的是 8 位短 id，模型抄回来的也是短的 —— 必须支持前缀匹配，
		// 否则显式取代会静默全部失效（实测踩过）。
		const active = store.records.filter((r) => r.status !== "superseded");
		const resolveId = (raw: string): string | null => {
			const want = String(raw ?? "").trim();
			if (!want) return null;
			const exact = active.find((r) => r.id === want);
			if (exact) return exact.id;
			const matches = active.filter((r) => r.id.startsWith(want));
			return matches.length === 1 ? matches[0].id : null; // 前缀不唯一就不猜
		};
		const explicit = [
			...new Set(explicitSupersedes.map(resolveId).filter((id): id is string => Boolean(id))),
		];
		// 自动那一路只在没显式指定时才跑，避免两套判断互相打架
		const match = explicit.length > 0 ? { ids: [], bestScore: 0 } : findSuperseded(store, record, vector);
		const supersedes = [...explicit, ...match.ids.filter((id) => !explicit.includes(id))];
		const result = appendRecord(record, vector, {
			supersedes,
			supersededAt: Date.now(),
			// 记下这条向量是哪台模型编的：换模型时靠它对账，决定要不要整库重建
			embedModel: modelId(),
			...(match.ids.length > 0 ? { supersedeScore: match.bestScore } : {}),
		});
		if (result.ok && result.superseded?.length) supersededWrites += result.superseded.length;
		return { ok: result.ok, superseded: result.superseded?.length ?? 0 };
	} catch (err) {
		logError("persist", err);
		return { ok: false, superseded: 0 };
	}
}

export default function memoryExtension(pi: any) {
	const state: SessionState = {
		cwd: process.cwd(),
		project: projectKey(process.cwd()),
		injected: new Set(),
		lastMessages: [],
		lastPrompt: "",
		captureTimer: undefined,
		captured: false,
		embedderWarned: false,
	};

	/**
	 * 嵌入器坏了就吭一声——整个会话只吭一次。
	 *
	 * 这里只能 notify，不能抛：记忆是增强功能，它坏了不能让会话停下来。
	 * 但也不能一声不响：静默降级等于骗人。
	 */
	const warnIfBroken = (ctx: any): void => {
		if (DISABLED || state.embedderWarned) return;
		const reason = describeEmbedderProblem();
		if (!reason) return;
		state.embedderWarned = true;
		try {
			ctx?.ui?.notify?.(`记忆检索不可用：${reason}（本次会话不注入记忆，/memory 看详情）`, "warning");
		} catch {
			// notify 本身失败也不能影响会话
		}
		if (process.env.PI_MEMORY_DEBUG === "1") console.error(`[memory] 嵌入器不可用：${reason}`);
	};

	const flushCapture = async (): Promise<void> => {
		if (DISABLED) return;
		if (state.captured) return;
		state.captured = true;
		if (state.captureTimer) {
			clearTimeout(state.captureTimer);
			state.captureTimer = undefined;
		}
		try {
			if (state.lastMessages.length === 0) return;
			const record = captureFromMessages(state.lastMessages as any[], {
				cwd: state.cwd,
				sessionId: state.sessionId,
				kind: "session",
			});
			await persist(record);
		} catch (err) {
			logError("flushCapture", err);
		}
	};

	pi.on("session_start", async (event: any, ctx: any) => {
		try {
			state.cwd = ctx?.cwd ?? process.cwd();
			state.project = projectKey(state.cwd);
			state.sessionId = ctx?.sessionManager?.getSessionId?.() ?? undefined;
			state.injected.clear();
			state.lastMessages = [];
			state.captured = false;
			state.embedderWarned = false;
			// 后台预热嵌入器，别挡住会话启动
			warmup();
			// 冷热归档：到了日子才跑（7 天一次）
			if (ARCHIVE_ENABLED && !DISABLED) {
				try {
					const archived = maybeArchive();
					if (archived?.changed) {
						console.error(
							`[memory] 冷热归档：${archived.archived} 条 → archive.jsonl（superseded ${archived.superseded} / stale ${archived.stale}` +
								`${archived.capped > 0 ? ` / 超上限 ${archived.capped}` : ""}），活跃剩 ${archived.kept} 条`,
						);
					}
				} catch (err) {
					logError("archive", err);
				}
			}
			// 换了嵌入模型（<agentDir>/memory.json 的 embedModel）→ 旧向量不可比，
			// 得整库重算。后台跑，绝不挡会话启动；跑完再告知用户。
			if (!DISABLED && reembedNeeded()) {
				void (async () => {
					try {
						const config = loadMemoryConfig();
						console.error(
							`[memory] 嵌入模型变了（现在是 ${config.model}）—— 后台重建向量…`,
						);
						const result = await reembedStore();
						console.error(
							result.ok
								? `[memory] 向量重建完成：${result.count} 条，维度 ${result.dim}（${result.model}）`
								: `[memory] 向量没重建成功：${result.error ?? "未知原因"}`,
						);
					} catch (err) {
						logError("reembed", err);
					}
				})();
			}
		} catch (err) {
			logError("session_start", err);
		}
	});

	pi.on("agent_end", async (event: any) => {
		try {
			// event.messages 是当前分支的完整消息，直接覆盖而不是追加（否则会重复累积）
			if (Array.isArray(event?.messages)) state.lastMessages = event.messages;
			state.captured = false;
			if (state.captureTimer) clearTimeout(state.captureTimer);
			state.captureTimer = setTimeout(() => {
				void flushCapture();
			}, CAPTURE_DEBOUNCE_MS);
			// 定时器不该拽着进程不让退
			state.captureTimer?.unref?.();
		} catch (err) {
			logError("agent_end", err);
		}
	});

	// 压缩点也是记忆点：压缩完细节就没了，先落一份
	pi.on("session_compact", async () => {
		try {
			await flushCapture();
		} catch (err) {
			logError("session_compact", err);
		}
	});

	pi.on("session_shutdown", async () => {
		try {
			await flushCapture();
		} catch (err) {
			logError("session_shutdown", err);
		}
	});

	pi.on("before_agent_start", async (event: any, ctx: any) => {
		try {
			const prompt = String(event?.prompt ?? "").trim();
			state.lastPrompt = prompt;
			if (DISABLED || !prompt) return;
			if (INJECT_MODE === "off") return;
			// 嵌入器没准备好就先短等一小会儿（有界，不阻塞），还不行就跳过这一轮
			if (!isEmbedderReady() && !(await readyWithin(WAIT_FOR_EMBEDDER_MS))) {
				warmup();
				warnIfBroken(ctx);
				return;
			}
			const store = loadStoreCached();
			if (store.records.length === 0) return;

			const queryVector = await embed(prompt.slice(0, 2000));
			const brief = INJECT_MODE === "brief";
			const limit = brief ? BRIEF_LIMIT : undefined;
			let hits: Hit[] = [];
			if (queryVector && store.dim === queryVector.length) {
				hits = searchMemory(store, queryVector, {
					project: state.project,
					excludeIds: state.injected,
					queryText: prompt,
					...(limit ? { limit } : {}),
				});
			}
			if (hits.length === 0) {
				// 向量不可用时退化为关键词，至少别装作不认识
				hits = keywordSearch(store, prompt, {
					excludeIds: state.injected,
					limit: brief ? BRIEF_LIMIT : 3,
				});
			}
			// 查询里有明确标识符（openui / render_ui），却没有一条记录提到它
			// ⇒ 大概真没记过。这时宁可不注入，也别拿相似度 0.6 的噪声填上下文。
			const gated = filterByIdentifiers(hits, prompt);
			if (gated.weak) return;
			// 本次会话自己写的记录不要注回来：那些内容就在上文里，注了是纯浪费
			// （测试时尤其明显：能把刚刚那句提问又当「记忆」推到上下文里）。
			hits = gated.hits.filter(
				(hit) => !state.sessionId || hit.record.sessionId !== state.sessionId,
			);
			if (hits.length === 0) return;
			if (hits.length === 0) return;

			const block = formatMemoryBlock(
				hits,
				brief ? { maxBlockChars: BRIEF_MAX_BLOCK_CHARS, maxItemChars: BRIEF_MAX_ITEM_CHARS } : {},
			);
			if (!block) return;
			if (process.env.PI_MEMORY_DEBUG === "1") {
				// 只算长度不算内容：内容可能含敏感词，不该落日志
				console.error(
					`[memory] 注入 ${hits.length} 条 / ${block.length} 字符：${hits.map((h) => h.score.toFixed(2)).join(",")}`,
				);
				console.error(block);
			}
			for (const hit of hits) state.injected.add(hit.record.id);
			// 命中记账：冷热归档据此判「长期未命中」
			touchUsage(hits.map((hit) => hit.record.id));
			return {
				message: {
					customType: "memory-context",
					content: block,
					display: false,
				},
			};
		} catch (err) {
			logError("before_agent_start", err);
			return;
		}
	});

	pi.registerTool({
		name: "remember",
		label: "记住",
		description:
			"把值得跨会话保留的信息写进长期记忆（用户偏好、项目约定、踩过的坑、做出的决定）。只在确实该记住时调用，不要记流水账。",
		promptSnippet: "remember: 写一条跨会话的长期记忆（推翻旧结论时用 supersedes 指名旧 id）",
		parameters: Type.Object({
			text: Type.String({ description: "要记住的内容，写成未来能独立看懂的完整句子" }),
			title: Type.Optional(Type.String({ description: "一行标题，留空则截取正文" })),
			kind: Type.Optional(
				Type.String({ description: "类型：note / decision / pitfall，默认 note" }),
			),
			supersedes: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"要取代的旧记忆 id（recall 结果里的 [xxxxxxxx]）。当这条结论推翻了以前记过的某条时填，旧记录会被标为失效但原文保留。",
				}),
			),
		}),
		async execute(
			_toolCallId: string,
			params: { text: string; title?: string; kind?: string; supersedes?: string[] },
		) {
			const text = String(params?.text ?? "").trim();
			if (!text) {
				return { content: [{ type: "text", text: "没写内容，跳过。" }], isError: true };
			}
			const kind =
				params.kind === "decision" || params.kind === "pitfall" ? params.kind : "note";
			const record = makeNote(text, {
				cwd: state.cwd,
				sessionId: state.sessionId,
				title: params.title,
				kind,
			});
			const outcome = await persist(record, Array.isArray(params.supersedes) ? params.supersedes : []);
			const title = record?.title ?? text.slice(0, 60);
			return {
				content: [
					{
						type: "text",
						text: outcome.ok
							? outcome.superseded > 0
								? `已记住：${title}\n（同时把 ${outcome.superseded} 条被这次推翻的旧记录标为失效，原文仍保留）`
								: `已记住：${title}`
							: "记忆没写成功（嵌入模型不可用或重复内容），不影响当前会话。",
					},
				],
				isError: !outcome.ok,
			};
		},
	});

	pi.registerTool({
		name: "recall",
		label: "回忆",
		description:
			"从长期记忆里检索以前会话的结论、约定、踩过的坑。当用户说「上次/之前/我们讨论过/以前遇到过」，或你要依赖一个过去的决定才能回答时，**先查这里再回答**，不要凭印象编。查不到就说没记过。",
		promptSnippet: "recall: 检索跨会话记忆（用户提到上次/之前、或要依赖历史决定时先查）",
		parameters: Type.Object({
			query: Type.Optional(
				Type.String({ description: "要回忆什么，一句话或几个关键词；留空则用当前用户请求" }),
			),
			limit: Type.Optional(Type.Number({ description: "最多几条，默认 5，上限 10" })),
		}),
		async execute(_toolCallId: string, params: { query?: string; limit?: number }) {
			try {
				const query =
					String(params?.query ?? "").trim() || String(state.lastPrompt ?? "").trim();
				if (!query) {
					return {
						content: [{ type: "text", text: "没说查什么，也没拿到当前请求。" }],
						isError: true,
					};
				}
				const store = loadStoreCached();
				if (store.records.length === 0) {
					return { content: [{ type: "text", text: "记忆库是空的，没有可回忆的东西。" }] };
				}
				const limit = Math.min(Math.max(Math.round(Number(params?.limit ?? 5) || 5), 1), 10);

				if (!isEmbedderReady()) await readyWithin(WAIT_FOR_EMBEDDER_MS);
				const queryVector = isEmbedderReady() ? await embed(query.slice(0, 2000)) : null;

				let hits: Hit[] = [];
				if (queryVector && store.dim === queryVector.length) {
					hits = searchMemory(store, queryVector, {
						project: state.project,
						queryText: query,
						minScore: 0.45,
						limit,
					});
				}
				// 向量不可用或没命中时退回关键词：宁可粗一点，也别空手回去。
				if (hits.length === 0) hits = keywordSearch(store, query, { limit });

				const gated = filterByIdentifiers(hits, query);
				if (gated.hits.length === 0 || gated.weak) {
					return {
						content: [
							{
								type: "text",
								text: `没查到和「${query.slice(0, 60)}」相关的记忆。记忆库里没有真提到这些关键词的记录 —— 当没记过处理，不要凭印象编。`,
							},
						],
						details: { count: 0, query, weak: true },
					};
				}
				hits = gated.hits;
				// 本会话自己的记录不返回：它就在上文里（与注入侧同一个理由）。
				const foreign = hits.filter(
					(hit) => !state.sessionId || hit.record.sessionId !== state.sessionId,
				);
				if (foreign.length > 0) hits = foreign;

				// 已经给模型看过的，就别在下一轮再注入一次。
				for (const hit of hits) state.injected.add(hit.record.id);
				touchUsage(hits.map((hit) => hit.record.id));

				let text = formatHitsForTool(hits, Date.now(), 300);
				// 工具结果也是上下文：太长就截，别让一次 recall 比注入还贵。
				const MAX_RESULT_CHARS = 2400;
				if (text.length > MAX_RESULT_CHARS) {
					text = `${text.slice(0, MAX_RESULT_CHARS)}\n（结果过长已截断，共 ${hits.length} 条；需要更多就用更具体的关键词再查一次）`;
				}

				return {
					content: [{ type: "text", text }],
					details: {
						count: hits.length,
						query,
						chars: text.length,
						ids: hits.map((hit) => hit.record.id.slice(0, 8)),
					},
				};
			} catch (err) {
				logError("recall", err);
				return {
					content: [
						{ type: "text", text: "检索记忆时出错（不影响继续干活，当没记过也行）。" },
					],
					isError: true,
				};
			}
		},
	});

	pi.registerCommand("memory", {
		description: "记忆：/memory [stats|list|search <词>|add <内容>]",
		async handler(args: string, ctx: any) {
			const emit = (text: string): void => {
				const ui = ctx?.ui;
				if (typeof ui?.notify === "function") ui.notify(text);
				else if (typeof ui?.print === "function") ui.print(text);
				else console.log(text);
			};
			try {
				const input = String(args ?? "").trim();
				const [verb, ...rest] = input.split(/\s+/);
				const tail = rest.join(" ").trim();
				const store = loadStoreCached();

				if (!verb || verb === "stats") {
					const ready = isEmbedderReady();
					const cache = storeCacheInfo();
					const embedConfig = loadMemoryConfig();
					const stale = reembedNeeded();
					const problem = describeEmbedderProblem();
					const embedderLine = ready
						? "就绪"
						: problem
							? `不可用 —— ${problem}`
							: "未加载（首次使用会加载）";
					const lines = [
						`记忆库：${store.records.length} 条，维度 ${store.dim || "未建"}`,
						`本项目：${state.project}`,
						`注入档位：${INJECT_MODE}（brief=2 条/400 字符，full=5 条/1600，off=不注）`,
						`冲突替换：${supersedeThreshold() > 0 ? "开" : "关"}（阈值 ${supersedeThreshold()}）${
							supersededWrites > 0 ? ` · 本次已取代 ${supersededWrites} 条` : ""
						}`,
						`嵌入器：${embedderLine}`,
						`嵌入模型：${embedConfig.model}（dtype ${embedConfig.dtype} / pooling ${embedConfig.pooling}）` +
							`${embedConfig.model === "off" ? " —— 只跑关键词检索" : ""}` +
							`${stale ? "  ⚠ 换了模型，向量待重建（/memory reembed）" : ""}`,
						`冷热归档：${ARCHIVE_ENABLED ? "开（7 天一次）" : "关（/memory archive 仍可手动跑）"}`,
						`读盘缓存：命中 ${cache.hits} / 未命中 ${cache.misses}（上次读盘 ${cache.lastLoadMs}ms）`,
					];
					if (skippedWrites > 0) {
						lines.push(`本次会话有 ${skippedWrites} 条没存下来（嵌入失败）`);
					}
					emit(lines.join("\n"));
					return;
				}

				if (verb === "list") {
					const recent = [...store.records]
						.sort((a, b) => b.createdAt - a.createdAt)
						.slice(0, 20);
					if (recent.length === 0) {
						emit("记忆库是空的。");
						return;
					}
					emit(
						recent
							.map(
								(r) =>
									`${new Date(r.createdAt).toISOString().slice(0, 10)}  ${r.kind.padEnd(8)}  ${r.title}`,
							)
							.join("\n"),
					);
					return;
				}

				if (verb === "search") {
					if (!tail) {
						emit("用法：/memory search <关键词>");
						return;
					}
					let hits: Hit[] = [];
					const qv = isEmbedderReady() ? await embed(tail) : null;
					if (qv && store.dim === qv.length) {
						hits = searchMemory(store, qv, { project: state.project, queryText: tail });
					}
					if (hits.length === 0) hits = keywordSearch(store, tail, { limit: 5 });
					emit(formatHitsForHuman(hits));
					return;
				}

				if (verb === "add") {
					if (!tail) {
						emit("用法：/memory add <要记住的内容>");
						return;
					}
					const ok = await persist(makeNote(tail, { cwd: state.cwd, kind: "note" }));
					emit(ok ? "已记住。" : "没写成功（嵌入模型不可用或重复）。");
					return;
				}

				if (verb === "archive") {
					const dryRun = tail === "dry";
					const result = archiveStore(undefined, { dryRun });
					if (result.archived === 0) {
						emit(`没有可归档的记录（${result.kept} 条都还在用）。`);
						return;
					}
					emit(
						[
							`${dryRun ? "（dry run，未落盘）" : "已归档"}：${result.archived} 条 → ${result.archivePath}`,
							`其中 superseded ${result.superseded} 条 / 长期未命中 ${result.stale} 条${
								result.capped > 0 ? ` / 超上限 ${result.capped} 条` : ""
							}`,
							`活跃保留 ${result.kept} 条，向量 ${(result.bytesBefore / 1024).toFixed(0)}KB → ${(result.bytesAfter / 1024).toFixed(0)}KB`,
						].join("\n"),
					);
					return;
				}

				// 换嵌入模型：改配置 + 立刻整库重建向量
				if (verb === "model") {
					const config = loadMemoryConfig();
					if (!tail) {
						emit(
							[
								`当前嵌入模型：${config.model}（dtype ${config.dtype} / pooling ${config.pooling}）`,
								`配置文件：${configPath()}`,
								`改：/memory model <hf-model-id|off>（off = 只跑关键词检索）`,
								`或直接改上面的 JSON：{ "embedModel": "...", "embedDtype": "q8|fp16|fp32", "embedPooling": "cls|mean" }`,
							].join("\n"),
						);
						return;
					}
					const next = tail.trim();
					const previous = config.model;
					writeMemoryConfig({ model: next });
					emit(`已写入配置：embedModel = ${next}（${configPath()}）`);
					if (next === previous) return;
					if (next.toLowerCase() === "off") {
						emit("向量检索已停用，只跑关键词；旧向量文件保留但不参与检索。");
						return;
					}
					emit("后台重建向量中（旧向量与新技术不可比）…");
					const result = await reembedStore();
					emit(
						result.ok
							? `向量已重建：${result.count} 条，维度 ${result.dim}（${result.model}）`
							: `向量没重建成功：${result.error ?? "未知原因"}（检索暂时退化为关键词）`,
					);
					return;
				}

				// 手动重建向量（换模型后没自动跑成、或者想强制重算时用）
				if (verb === "reembed") {
					if (isEmbedderDisabled()) {
						emit("嵌入模型是 off（只跑关键词），没有向量可重建。");
						return;
					}
					emit("重建向量中…");
					const result = await reembedStore();
					emit(
						result.ok
							? `向量已重建：${result.count} 条，维度 ${result.dim}（${result.model}）`
							: `向量没重建成功：${result.error ?? "未知原因"}`,
					);
					return;
				}

				emit("用法：/memory [stats|list|search <词>|add <内容>|archive [dry]|model [id|off]|reembed]");
			} catch (err) {
				logError("command", err);
				emit(`记忆命令出错：${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});
}

export { embedMany };
