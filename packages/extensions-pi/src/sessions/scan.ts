/**
 * 本机会话盘点：给 `list_sessions` / `read_session` / `ask_session` 三个工具用。
 *
 * 引擎本身没有「列会话」的 RPC，会话就是磁盘上的 jsonl：
 *   <agentDir>/sessions/<cwd 变形>/<ISO 时间>_<sessionId>.jsonl
 * 头一行是 header（`{type:"session", id, cwd, timestamp}`），后面是条目。
 *
 * 这里只读头尾两段：头拿 header + 第一句用户发言（当标题），尾找 `session_info`
 * （用户改过的名字）。整文件读会在大会话上很慢。
 *
 * 「谁在跑」看 `<会话文件>.lock`（传输层写的，`bin/runtime/session-lock.js`）：
 * 有 lock 且 pid 还活着 = 这个会话正在另一个进程里跑。
 */

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { agentDir } from "../agent-dir.ts";

const HEAD_BYTES = 32 * 1024;
const TAIL_BYTES = 64 * 1024;
const MAX_TITLE = 120;

export interface SessionSummary {
	sessionId: string;
	cwd: string;
	path: string;
	title?: string;
	updatedAt: string;
	mtimeMs: number;
	/** 有活着的 .lock 持有者时是它的 pid */
	lockedBy?: number;
}

export function sessionsRoot(): string {
	return join(agentDir(), "sessions");
}

/** pid 还活着吗。EPERM 也算活着。 */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

/** 这个会话文件有没有活着的占用者（没有就是 undefined）。 */
export function lockedBy(sessionFile: string): number | undefined {
	const path = `${sessionFile}.lock`;
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSyncText(path)) as { pid?: number };
		if (typeof parsed?.pid === "number" && isProcessAlive(parsed.pid)) return parsed.pid;
	} catch {
		/* 坏锁文件当没有 */
	}
	return undefined;
}

function readFileSyncText(path: string): string {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(64 * 1024);
		const bytes = readSync(fd, buf, 0, buf.length, 0);
		return buf.subarray(0, bytes).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/** 读一段字节。返回实际读到的字节数（多字节被切开时字符数 != 字节数，偏移要用它）。 */
function readSlice(
	path: string,
	start: number,
	length: number,
	size: number,
): { text: string; bytes: number } {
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

function parseLines(text: string): any[] {
	const out: any[] = [];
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

/** 第一条用户发言的文本（没改过名字时当标题）。 */
function firstUserText(text: string): string {
	for (const entry of parseLines(text)) {
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (!message || message.role !== "user") continue;
		const content = message.content;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			const joined = content
				.map((block: any) => (block?.type === "text" ? String(block.text ?? "") : ""))
				.join(" ")
				.trim();
			if (joined) return joined;
		}
	}
	return "";
}

function sessionName(text: string): string {
	let name = "";
	for (const entry of parseLines(text)) {
		if (entry?.type === "session_info" && typeof entry.name === "string") name = entry.name.trim();
	}
	return name;
}

function oneLine(text: string): string {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > MAX_TITLE ? `${flat.slice(0, MAX_TITLE - 1)}…` : flat;
}

/** 按块往后扫，直到找到第一条用户发言（首条消息前可能有很长一条，固定头窗口会截断它）。 */
function scanFirstUserText(path: string, size: number): string {
	const CHUNK = 64 * 1024;
	const LIMIT = 512 * 1024;
	let offset = 0;
	let carry = "";
	while (offset < size && offset < LIMIT) {
		const { text: chunk, bytes } = readSlice(path, offset, CHUNK, size);
		if (bytes === 0) break;
		offset += bytes;
		const lines = (carry + chunk).split("\n");
		carry = lines.pop() ?? "";
		const found = firstUserText(lines.join("\n"));
		if (found) return found;
	}
	return firstUserText(carry);
}

export function readSessionSummary(path: string): SessionSummary | null {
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
		name = sessionName(readSlice(path, Math.max(0, size - TAIL_BYTES), TAIL_BYTES, size).text);
	}
	const pid = lockedBy(path);
	return {
		sessionId: header.id,
		cwd: typeof header.cwd === "string" ? header.cwd : "",
		path,
		title: oneLine(name || scanFirstUserText(path, size)) || undefined,
		updatedAt: new Date(mtimeMs).toISOString(),
		mtimeMs,
		...(pid === undefined ? {} : { lockedBy: pid }),
	};
}

/** 列本机会话（按最后活动时间倒序）。`cwd` 给了只列那个目录的。 */
export function listLocalSessions(options: { cwd?: string; limit?: number } = {}): SessionSummary[] {
	const root = sessionsRoot();
	if (!existsSync(root)) return [];
	const wantCwd = options.cwd ? resolve(options.cwd) : undefined;
	const out: SessionSummary[] = [];
	for (const dir of readdirSync(root, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const dirPath = join(root, dir.name);
		for (const file of readdirSync(dirPath)) {
			if (!file.endsWith(".jsonl")) continue;
			const summary = readSessionSummary(join(dirPath, file));
			if (!summary) continue;
			if (wantCwd && resolve(summary.cwd) !== wantCwd) continue;
			out.push(summary);
		}
	}
	out.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return options.limit && options.limit > 0 ? out.slice(0, options.limit) : out;
}

/** 按 sessionId 找会话（先按文件名，再退回头扫）。 */
export function findLocalSession(sessionId: string): SessionSummary | null {
	if (!sessionId) return null;
	const root = sessionsRoot();
	if (!existsSync(root)) return null;
	const suffix = `_${sessionId}.jsonl`;
	for (const dir of readdirSync(root, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const dirPath = join(root, dir.name);
		for (const file of readdirSync(dirPath)) {
			if (!file.endsWith(".jsonl")) continue;
			const path = join(dirPath, file);
			if (!file.endsWith(suffix)) continue;
			const summary = readSessionSummary(path);
			if (summary) return summary;
		}
	}
	return null;
}

export interface TranscriptLine {
	role: "user" | "assistant" | "other";
	text: string;
}

/** 一条消息里能看的文本（assistant 的 thinking / toolCall 只给个占位，不铺全文）。 */
function messageText(message: any): string {
	const content = message?.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	const marks: string[] = [];
	for (const block of content) {
		if (block?.type === "text" && block.text) texts.push(String(block.text).trim());
		else if (block?.type === "toolCall") marks.push(`[调用工具 ${block.name ?? "?"}]`);
		else if (block?.type === "thinking") marks.push("[思考]");
	}
	// 正文在前、标记附后：读起来先看到说了什么，再看它做了哪些动作
	return [...texts, ...marks].filter(Boolean).join("\n").trim();
}

/** 读一个会话最后 n 条对话（user / assistant）。 */
export function readRecentMessages(path: string, limit = 6): TranscriptLine[] {
	let size = 0;
	try {
		size = statSync(path).size;
	} catch {
		return [];
	}
	// 从尾部往前多读一点再截：一条消息可能很长
	const window = Math.min(size, 512 * 1024);
	const tail = readSlice(path, size - window, window, size).text;
	const lines = parseLines(tail);
	const out: TranscriptLine[] = [];
	for (const entry of lines) {
		if (entry?.type !== "message") continue;
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = messageText(entry.message);
		if (!text) continue;
		out.push({ role, text });
	}
	return out.slice(-limit);
}
