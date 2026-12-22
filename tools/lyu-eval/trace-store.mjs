/**
 * trace 的读取层：把 `traces/<date>/<sessionId>/{trace.json,session.jsonl}`
 * 读成「时间线」用的结构。trace-view.mjs（静态报告）和 trace-server.mjs（动态服务）共用。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const clip = (s, n) => (typeof s === "string" && s.length > n ? `${s.slice(0, n)}…(${s.length} chars)` : (s ?? ""));

/** 从 session.jsonl 建 entryId → entry 索引。 */
function indexEntries(raw) {
	const byId = new Map();
	const messages = [];
	for (const line of raw.split("\n")) {
		const t = line.trim();
		if (!t.startsWith("{")) continue;
		let e;
		try { e = JSON.parse(t); } catch { continue; }
		if (e.id) byId.set(e.id, e);
		if (e.type === "message") messages.push(e);
	}
	return { byId, messages };
}

/** 从 message 里抠出要渲染的东西：文本 / 工具调用 / 工具结果。 */
function renderParts(message) {
	const parts = [];
	const content = message?.content;
	if (typeof content === "string") return [{ kind: "text", text: content }];
	if (!Array.isArray(content)) return parts;
	for (const b of content) {
		if (!b || typeof b !== "object") continue;
		if (b.type === "text") parts.push({ kind: "text", text: b.text ?? "" });
		else if (b.type === "thinking") parts.push({ kind: "thinking", text: b.thinking ?? b.text ?? "" });
		else if (b.type === "toolCall") parts.push({ kind: "toolCall", name: b.name, args: b.arguments, callId: b.id });
		else parts.push({ kind: String(b.type ?? "?"), text: JSON.stringify(b).slice(0, 2000) });
	}
	return parts;
}

function loadTrace(traceFile, maxChars) {
	const trace = JSON.parse(readFileSync(traceFile, "utf8"));
	const dir = dirname(traceFile);
	const sessionFile = join(dir, "session.jsonl");
	let byId = new Map();
	if (existsSync(sessionFile)) byId = indexEntries(readFileSync(sessionFile, "utf8")).byId;

	const baseAt = trace.steps?.[0]?.at ?? Date.parse(trace.startedAt ?? "") ?? 0;
	const steps = (trace.steps ?? []).map((s, index) => {
		const entry = s.entryId ? byId.get(s.entryId) : undefined;
		const msg = entry?.type === "message" ? entry.message : undefined;
		const out = {
			i: index,
			kind: s.kind,
			at: s.at,
			offsetMs: s.at ? s.at - baseAt : undefined,
			durationMs: s.durationMs,
			tool: s.tool,
			callId: s.callId,
			isError: s.isError,
			stopReason: s.stopReason,
			chars: s.chars,
			parts: [],
		};
		if (s.kind === "assistant" && msg) {
			out.parts = renderParts(msg);
			out.model = msg.model;
			out.usage = msg.usage ?? undefined;
		} else if (s.kind === "result" && msg) {
			out.parts = renderParts(msg);
		} else if (s.kind === "tool") {
			// 工具调用参数在 assistant 的 toolCall block 里 —— 按 callId 去同 entry 里找
			const callBlock = (renderParts(msg).find((p) => p.kind === "toolCall" && (!s.callId || p.callId === s.callId)));
			if (callBlock) out.parts = [{ ...callBlock, args: clip(JSON.stringify(callBlock.args, null, 2), maxChars) }];
		}
		// 截断
		for (const p of out.parts) {
			if (p.text) p.text = clip(p.text, maxChars);
			if (p.args && typeof p.args !== "string") p.args = clip(JSON.stringify(p.args, null, 2), maxChars);
		}
		return out;
	});

	return {
		id: trace.traceId ?? trace.sessionId,
		sessionId: trace.sessionId,
		cwd: trace.cwd,
		model: trace.model,
		provider: trace.provider,
		startedAt: trace.startedAt,
		updatedAt: trace.updatedAt,
		entries: trace.entries,
		toolCalls: trace.toolCalls,
		toolErrors: trace.toolErrors,
		usage: trace.usage,
		wallMs: trace.wallMs,
		modelMs: trace.modelMs,
		toolMs: trace.toolMs,
		byTool: trace.byTool ?? {},
		steps,
	};
}

function findTraceFiles(root) {
	const out = [];
	for (const day of safeReaddir(root)) {
		const dayDir = join(root, day);
		if (!isDir(dayDir)) continue;
		for (const id of safeReaddir(dayDir)) {
			const f = join(dayDir, id, "trace.json");
			if (existsSync(f)) out.push(f);
		}
	}
	return out;
}

const safeReaddir = (d) => { try { return readdirSync(d); } catch { return []; } };
const isDir = (d) => { try { return readdirSync(d) !== undefined; } catch { return false; } };

export { clip, indexEntries, renderParts, loadTrace, findTraceFiles, safeReaddir, isDir };
