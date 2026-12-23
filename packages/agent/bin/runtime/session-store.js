/**
 * 会话文件盘点：给 ACP 的 `session/list`（和 `lyu serve` 的 `GET /sessions`）用。
 *
 * 引擎没有「列出会话」的 RPC 命令 —— 会话就是磁盘上的 jsonl：
 *
 *   <agentDir>/sessions/<cwd 变形>/<ISO 时间>_<sessionId>.jsonl
 *
 * 第一行是 header（`{type:"session", id, cwd, timestamp}`），后面是条目。
 * 这里只读头尾两段：头拿 header + 第一句用户发言（当标题），尾找 `session_info`
 * （用户改过的名字）。整文件读会在大会话上很慢，没必要。
 */

import { appendFileSync, closeSync, existsSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
// 同上：动态 import，让 ensure-dist 的提示先跑（静态 import 在链接阶段就炸）
const { getAgentDir } = await import("../../dist/config.js");

const HEAD_BYTES = 32 * 1024;
const TAIL_BYTES = 64 * 1024;
const MAX_TITLE = 120;

/** 会话根目录（与引擎的 getAgentDir 同一个来源，尊重 LYU_CODING_AGENT_DIR）。 */
export function sessionsRoot() {
	return join(getAgentDir(), "sessions");
}

/** 读一段字节。返回实际读到的字节数（多字节被切开时，字符数 != 字节数）。 */
function readSlice(path, start, length, size) {
	const fd = openSync(path, "r");
	try {
		const want = Math.max(0, Math.min(length, size - start));
		if (want === 0) return { text: "", bytes: 0 };
		const buf = Buffer.alloc(want);
		const bytes = readSync(fd, buf, 0, want, start);
		return { text: buf.subarray(0, bytes).toString("utf8"), bytes };
	} finally {
		closeSync(fd);
	}
}

function parseLines(text) {
	const out = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			out.push(JSON.parse(trimmed));
		} catch {
			/* 截断处会有半行，跳过 */
		}
	}
	return out;
}

/** 第一条用户发言的文本（当没改过名字时的标题）。 */
function firstUserText(text) {
	for (const entry of parseLines(text)) {
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (!message || message.role !== "user") continue;
		const content = message.content;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			const text = content
				.map((block) => (block?.type === "text" ? String(block.text ?? "") : ""))
				.join(" ")
				.trim();
			if (text) return text;
		}
	}
	return "";
}

const TEXT_CHUNK = 64 * 1024;
const TEXT_SCAN_LIMIT = 512 * 1024;

/**
 * 按块往后扫，直到找到第一条用户发言。
 * 为什么要分块：首条用户消息前面可能有很长的一条（大 tool 结果/压缩摘要），固定的
 * 头部窗口会把那一行**截断**，JSON 解不开当没找到——实测就是这样丢标题的。
 */
function scanFirstUserText(path, size) {
	let offset = 0;
	let carry = "";
	while (offset < size && offset < TEXT_SCAN_LIMIT) {
		const { text: chunk, bytes } = readSlice(path, offset, TEXT_CHUNK, size);
		if (bytes === 0) break;
		offset += bytes;
		const lines = (carry + chunk).split("\n");
		carry = lines.pop() ?? "";
		const found = firstUserText(lines.join("\n"));
		if (found) return found;
	}
	return firstUserText(carry);
}

/** 最新的 `session_info` 名字（用户在 TUI 里改过的标题）。 */
function sessionName(tailText) {
	let name = "";
	for (const entry of parseLines(tailText)) {
		if (entry?.type === "session_info" && typeof entry.name === "string") {
			name = entry.name.trim();
		}
	}
	return name;
}

function oneLine(text) {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > MAX_TITLE ? `${flat.slice(0, MAX_TITLE - 1)}…` : flat;
}

/** 读一个会话文件的元信息（头 + 尾），坏文件返回 null。 */
export function readSessionMeta(path) {
	let size = 0;
	let mtimeMs = 0;
	try {
		const stat = statSync(path);
		size = stat.size;
		mtimeMs = stat.mtimeMs;
	} catch {
		return null;
	}
	const head = readSlice(path, 0, HEAD_BYTES, size).text;
	const header = parseLines(head)[0];
	if (!header || header.type !== "session" || typeof header.id !== "string") return null;

	let name = sessionName(head);
	if (!name && size > HEAD_BYTES) {
		const tail = readSlice(path, Math.max(0, size - TAIL_BYTES), TAIL_BYTES, size).text;
		// 尾段第一行可能是截断的，parseLines 自己会跳过
		name = sessionName(tail);
	}

	return {
		sessionId: header.id,
		cwd: typeof header.cwd === "string" ? header.cwd : "",
		path,
		createdAt: typeof header.timestamp === "string" ? header.timestamp : undefined,
		updatedAt: new Date(mtimeMs).toISOString(),
		mtimeMs,
		title: oneLine(name || scanFirstUserText(path, size)) || undefined,
	};
}

/** 列出会话（按最后活动时间倒序）。`cwd` 给了就只列那个目录的。 */
export function listSessions({ cwd, limit } = {}) {
	const root = sessionsRoot();
	if (!existsSync(root)) return [];
	const wantCwd = cwd ? resolve(cwd) : undefined;
	const out = [];
	for (const dir of readdirSync(root, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const dirPath = join(root, dir.name);
		for (const file of readdirSync(dirPath)) {
			if (!file.endsWith(".jsonl")) continue;
			const meta = readSessionMeta(join(dirPath, file));
			if (!meta) continue;
			if (wantCwd && resolve(meta.cwd) !== wantCwd) continue;
			out.push(meta);
		}
	}
	out.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return typeof limit === "number" && limit > 0 ? out.slice(0, limit) : out;
}

/** 按 sessionId 找会话文件。文件名里带 id（`<时间>_<id>.jsonl`），先按名字找，再退回头扫。 */
export function findSession(sessionId) {
	if (typeof sessionId !== "string" || !sessionId) return null;
	const root = sessionsRoot();
	if (!existsSync(root)) return null;
	const suffix = `_${sessionId}.jsonl`;
	for (const dir of readdirSync(root, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const dirPath = join(root, dir.name);
		for (const file of readdirSync(dirPath)) {
			if (!file.endsWith(".jsonl")) continue;
			const path = join(dirPath, file);
			if (!file.endsWith(suffix)) {
				// 文件名对不上也要确认一下：老会话/自定义 id 的命名可能不一样
				const meta = readSessionMeta(path);
				if (meta?.sessionId === sessionId) return meta;
				continue;
			}
			const meta = readSessionMeta(path);
			if (meta) return meta;
		}
	}
	return null;
}

/** 会话文件里最后一条带 id 的条目（新追加入口的 parentId）。 */
function lastEntryId(path, size) {
	const tail = readSlice(path, Math.max(0, size - TAIL_BYTES), TAIL_BYTES, size).text;
	const lines = tail.split("\n");
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const trimmed = lines[i].trim();
		if (!trimmed) continue;
		try {
			const entry = JSON.parse(trimmed);
			if (entry && typeof entry.id === "string") return entry.id;
		} catch {
			/* 半行（被 Tail 截断）或无 id，继续往前找 */
		}
	}
	return null;
}

/**
 * 给会话改名：往会话文件追加一条 `session_info` 条目（引擎的 `set_session_name` 就是这么写的）。
 * 活跃会话由引擎的 RPC 写；这里管的是**不在跑**的会话（`session/set_title` 允许改任何一条）。
 * @returns {string | null} 存下的标题（归一化后），文件不存在返回 null
 */
export function appendSessionInfo(sessionId, title) {
	const found = findSession(sessionId);
	if (!found) return null;
	const name = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
	if (!name) return null;

	let size = 0;
	try {
		size = statSync(found.path).size;
	} catch {
		return null;
	}
	const parentId = lastEntryId(found.path, size);
	// 文件末尾可能没换行（写一半被杀），补一个
	const needsNewline = size > 0 && readSlice(found.path, size - 1, 1, size).text !== "\n";
	const entry = {
		type: "session_info",
		id: randomUUID().slice(0, 8),
		...(parentId ? { parentId } : {}),
		timestamp: new Date().toISOString(),
		name,
	};
	appendFileSync(found.path, `${needsNewline ? "\n" : ""}${JSON.stringify(entry)}\n`, { mode: 0o600 });
	return name;
}

/** 删会话文件（`session/delete`）。返回是否真的删了。 */
export function deleteSession(sessionId) {
	const found = findSession(sessionId);
	if (!found) return false;
	try {
		rmSync(found.path, { force: true });
	} catch {
		return false;
	}
	// 目录空了就一并收掉，不留空壳
	try {
		const dir = join(found.path, "..");
		if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
	} catch {
		/* 收不掉也无所谓 */
	}
	return true;
}
