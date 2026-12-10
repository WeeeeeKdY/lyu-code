/**
 * 从会话消息里确定性抽取一条记忆 —— 不调模型。
 *
 * 为什么不调模型：成本。claude-mem 每个工具调用跑一遍 observer，重到它自己要开
 * 订阅收费。我们一个会话最多落一条，且优先从会话已有的结构里拿：
 *   - 标题：第一条用户消息（他到底想干什么）
 *   - 正文：最后一条有内容的 assistant 文本（通常是结论）
 *   - 文件：所有工具调用里出现的路径
 *
 * 需要更好的摘要时再挂模型（`complete()` 已验证扩展可用），但默认不开。
 */

import { clampText, oneLine, MAX_EVIDENCE, MAX_TEXT, type MemoryKind } from "./types.ts";
import { contentHash, projectKey } from "./store.ts";
import type { MemoryRecord } from "./types.ts";

/** 只认我们关心的字段，避免把 pi 的完整消息类型搬进来。 */
interface LooseMessage {
	role?: string;
	content?: unknown;
}

interface LoosePart {
	type?: string;
	text?: string;
	thinking?: string;
	name?: string;
	input?: Record<string, unknown>;
}

function partsOf(message: LooseMessage): LoosePart[] {
	const content = message.content;
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (Array.isArray(content)) return content.filter((p): p is LoosePart => typeof p === "object" && p !== null);
	return [];
}

function textOf(message: LooseMessage): string {
	return partsOf(message)
		.filter((p) => p.type === "text" && typeof p.text === "string")
		.map((p) => p.text as string)
		.join("\n")
		.trim();
}

const PATH_KEYS = ["path", "file_path", "filePath", "pattern", "target", "file"];

function filesOf(messages: LooseMessage[]): string[] {
	const seen = new Set<string>();
	for (const message of messages) {
		for (const part of partsOf(message)) {
			if (part.type !== "toolCall" || !part.input) continue;
			for (const key of PATH_KEYS) {
				const value = part.input[key];
				if (typeof value === "string" && value.includes("/")) seen.add(value);
			}
		}
	}
	return [...seen].slice(0, 20);
}

export interface CaptureOptions {
	cwd: string;
	sessionId?: string;
	kind?: MemoryKind;
	now?: number;
}

/**
 * 提炼：把一段回答压成一条「事实」。
 *
 * 启发式，不调模型（成本理由见文件头）。做的事就是——拿开头的结论性句子：
 *   - 丢掉代码块、标题行、分隔线、表格、引用
 *   - 去掉列表符号
 *   - 第一段就够（后面通常是展开和例子）
 *   - 超过上限时优先断在句号/分号处，而不是随便切
 *
 * 为什么重要：整段回答直接入库会把「例子、表格、代码」也算进相似度，
 * 实测会让检索把不相关的会话拽进来。
 */
export function distill(raw: string, max = MAX_TEXT): string {
	const lines = raw.split("\n").map((line) => line.trim());
	const kept: string[] = [];
	let inFence = false;
	for (const line of lines) {
		if (line.startsWith("```")) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		if (!line) {
			// 第一段结束就停：后面是展开/例子，不是结论
			if (kept.length > 0) break;
			continue;
		}
		if (/^#{1,6}\s/.test(line)) continue;
		if (/^[-=_*]{3,}$/.test(line)) continue;
		if (line.startsWith("|") || line.startsWith(">")) continue;
		kept.push(line.replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, ""));
		if (kept.join(" ").length >= max) break;
	}

	let fact = kept.join(" ").replace(/\s+/g, " ").trim();
	if (!fact) fact = raw.replace(/\s+/g, " ").trim();
	if (!fact) return "";
	if (fact.length <= max) return fact;

	const head = fact.slice(0, max);
	const cut = Math.max(
		head.lastIndexOf("。"),
		head.lastIndexOf("；"),
		head.lastIndexOf("！"),
		head.lastIndexOf("？"),
	);
	return cut >= Math.floor(max * 0.5) ? head.slice(0, cut + 1) : `${head.trimEnd()}…`;
}

/**
 * 从一段消息里抽记忆。抽不出有用东西时返回 null（空会话不入库）。
 */
export function captureFromMessages(
	messages: LooseMessage[],
	options: CaptureOptions,
): MemoryRecord | null {
	const userTexts: string[] = [];
	let lastAssistant = "";
	for (const message of messages) {
		if (message.role === "user") {
			const text = textOf(message);
			if (text) userTexts.push(text);
		} else if (message.role === "assistant") {
			const text = textOf(message);
			if (text) lastAssistant = text;
		}
	}
	if (userTexts.length === 0) return null;

	const title = oneLine(userTexts[0]);
	const body = clampText(lastAssistant || userTexts[userTexts.length - 1]);
	if (!title || !body) return null;

	const files = filesOf(messages);
	// 低价值会话不入库：一轮问一句、回一句「OK」的会话记下来只会污染检索。
	// 但碰过文件的会话即使回答很短也值得留（它就是「改了这个仓库」的凭证）。
	const MIN_ASSISTANT_CHARS = 40;
	if (files.length === 0 && lastAssistant.length < MIN_ASSISTANT_CHARS) return null;

	const project = projectKey(options.cwd);
	const kind = options.kind ?? "session";
	const createdAt = options.now ?? Date.now();
	// text 只放事实（参与向量索引），整段回答放 evidence（只在 recall 里展开）
	const evidence = clampText(lastAssistant, MAX_EVIDENCE);
	const fact = distill(lastAssistant, MAX_TEXT) || clampText(lastAssistant, MAX_TEXT);
	return {
		id: `m-${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		project,
		kind,
		title,
		text: fact,
		...(evidence && evidence !== fact ? { evidence } : {}),
		files,
		createdAt,
		sessionId: options.sessionId,
		hash: contentHash(project, kind, title, fact),
	};
}

/** 显式记一条（`remember` 工具 / `/memory add`）。 */
export function makeNote(
	text: string,
	options: CaptureOptions & { title?: string },
): MemoryRecord | null {
	const raw = text.trim();
	if (!raw) return null;
	const project = projectKey(options.cwd);
	const title = oneLine(options.title ?? text);
	const kind = options.kind ?? "note";
	const createdAt = options.now ?? Date.now();
	// 显式记的内容本身就是事实，不再提炼；但超长时原文另存一份证据
	const body = clampText(raw, MAX_TEXT);
	const evidence = clampText(raw, MAX_EVIDENCE);
	return {
		id: `m-${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
		project,
		kind,
		title,
		text: body,
		...(evidence && evidence !== body ? { evidence } : {}),
		files: [],
		createdAt,
		sessionId: options.sessionId,
		hash: contentHash(project, kind, title, body),
	};
}
