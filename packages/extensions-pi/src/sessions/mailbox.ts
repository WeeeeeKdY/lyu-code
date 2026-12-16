/**
 * 会话间的「异步信件」：`<agentDir>/mailbox/<sessionId>/*.json`。
 *
 * 为什么还要这个（已经有 `ask_session` 同步问答了）：
 *   - 同步问答会**阻塞**，对方可能正在忙/需要很久；只想「通知一下」时不该等
 *   - 对方可以晚点才看到 —— 下一次它醒着（用户给它发消息）时，`before_agent_start`
 *     把信取出来注入上下文
 *
 * 没有守护进程、没有网络：就是两边共用一个目录（同一台机器）。
 * 投递过一次的信会被移到 `delivered/`，不会重复注入。
 *
 * 限制：每封信 ≤ 4000 字符；单个收件箱待投 ≤ 50 封（满了拒收，不 silently 丢）。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { agentDir } from "../agent-dir.ts";

export const MAX_MAIL_CHARS = 4000;
export const MAX_PENDING = 50;

export interface MailMessage {
	id: string;
	/** 发件会话 id */
	from: string;
	/** 发件会话标题（好看一点） */
	fromTitle?: string;
	/** 投递时间（ms） */
	at: number;
	message: string;
	/** 第几跳（防 A↔B 转圈） */
	hop: number;
}

export function mailboxRoot(): string {
	return join(agentDir(), "mailbox");
}

export function inboxDir(sessionId: string): string {
	return join(mailboxRoot(), sessionId);
}

function deliveredDir(sessionId: string): string {
	return join(inboxDir(sessionId), "delivered");
}

function readMail(path: string): MailMessage | null {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as MailMessage;
		if (!parsed || typeof parsed.message !== "string") return null;
		return {
			id: String(parsed.id ?? ""),
			from: String(parsed.from ?? ""),
			fromTitle: typeof parsed.fromTitle === "string" ? parsed.fromTitle : undefined,
			at: Number(parsed.at) || 0,
			message: parsed.message,
			hop: Number(parsed.hop) || 1,
		};
	} catch {
		return null;
	}
}

export interface SendMailOptions {
	from: string;
	fromTitle?: string;
	message: string;
	hop?: number;
	now?: number;
}

export type SendMailResult =
	| { ok: true; id: string; path: string }
	| { ok: false; reason: string };

/** 往某个会话的收件箱放一封信。 */
export function sendMail(targetSessionId: string, options: SendMailOptions): SendMailResult {
	const message = String(options.message ?? "").trim();
	if (!targetSessionId) return { ok: false, reason: "没给收件会话。" };
	if (!message) return { ok: false, reason: "信是空的。" };
	if (message.length > MAX_MAIL_CHARS) {
		return { ok: false, reason: `信太长了（${message.length} 字符，上限 ${MAX_MAIL_CHARS}）。` };
	}

	const dir = inboxDir(targetSessionId);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch (error) {
		return { ok: false, reason: `建不了收件箱：${error instanceof Error ? error.message : String(error)}` };
	}

	const pending = listPending(targetSessionId);
	if (pending.length >= MAX_PENDING) {
		return { ok: false, reason: `对方收件箱已有 ${pending.length} 封待投（上限 ${MAX_PENDING}），等它看完再发。` };
	}

	const id = randomUUID();
	const mail: MailMessage = {
		id,
		from: options.from,
		...(options.fromTitle ? { fromTitle: options.fromTitle } : {}),
		at: options.now ?? Date.now(),
		message,
		hop: options.hop ?? 1,
	};
	// 文件名按时间排 + id，方便 listPending 直接按名字排序
	const path = join(dir, `${String(mail.at).padStart(14, "0")}-${id}.json`);
	try {
		writeFileSync(path, JSON.stringify(mail), { mode: 0o600 });
	} catch (error) {
		return { ok: false, reason: `写信失败：${error instanceof Error ? error.message : String(error)}` };
	}
	return { ok: true, id, path };
}

/** 收件箱里还没投的信（按时间正序）。 */
export function listPending(sessionId: string): MailMessage[] {
	const dir = inboxDir(sessionId);
	if (!existsSync(dir)) return [];
	const out: MailMessage[] = [];
	for (const file of readdirSync(dir).sort()) {
		if (!file.endsWith(".json")) continue;
		const mail = readMail(join(dir, file));
		if (mail) out.push(mail);
	}
	return out;
}

/**
 * 取信并标记已投（挪到 `delivered/`）。
 * @returns 这次投的最新 `limit` 封（太多就分几次）
 */
export function takePending(sessionId: string, limit = 5): MailMessage[] {
	const dir = inboxDir(sessionId);
	if (!existsSync(dir)) return [];
	const files = readdirSync(dir)
		.filter((file) => file.endsWith(".json"))
		.sort()
		.slice(0, Math.max(1, limit));
	if (files.length === 0) return [];

	try {
		mkdirSync(deliveredDir(sessionId), { recursive: true, mode: 0o700 });
	} catch {
		/* 挪不动就不挪，下面照常返回内容 */
	}

	const out: MailMessage[] = [];
	for (const file of files) {
		const path = join(dir, file);
		const mail = readMail(path);
		if (mail) out.push(mail);
		try {
			renameSync(path, join(deliveredDir(sessionId), file));
		} catch {
			/* 挪不动的话下次可能重复投；记下来不拦 */
		}
	}
	return out;
}

/** 把若干封信拼成给模型看的一段文本。 */
export function formatMails(mails: MailMessage[], now = Date.now()): string {
	if (mails.length === 0) return "";
	const lines = [
		`【别的会话发来的消息】共 ${mails.length} 封。它们来自本机其他会话，不是用户打的字；`,
		"要回信就用 send_session_message（对方会话 id 在下面），要立刻问清就用 ask_session。",
		"",
	];
	for (const mail of mails) {
		const when = mail.at ? new Date(mail.at).toISOString().slice(0, 16).replace("T", " ") : "?";
		const from = mail.fromTitle ? `${mail.from.slice(0, 8)}（${mail.fromTitle}）` : mail.from.slice(0, 8);
		const age = mail.at ? Math.max(0, Math.round((now - mail.at) / 1000)) : 0;
		lines.push(
			`--- 来自会话 ${from} · ${when}（${age}s 前，第 ${mail.hop} 跳）`,
			mail.message,
			"",
		);
	}
	return lines.join("\n").trim();
}
