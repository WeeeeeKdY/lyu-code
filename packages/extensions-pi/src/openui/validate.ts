/**
 * OpenUI Lang 校验。
 *
 * 为什么要在工具里校验：OpenUI 对「参数写成命名形式」「定义了变量但没人引用」
 * 这类错误**不报错，直接静默丢弃**。模型看不到渲染结果，如果不在这里拦住，
 * 用户看到的就是一个半空的界面，而且没人知道为什么。
 *
 * 校验面来自 `createStreamingParser` 的 meta：
 *  - errors      —— 解析/类型/未知组件错误
 *  - unresolved  —— 引用了没定义的变量
 *  - orphaned    —— 定义了但没被任何节点引用（会被静默丢弃）
 *  - incomplete  —— 流没结束（对我们等于「没写完」）
 */

import { readFileSync } from "node:fs";
import { createStreamingParser } from "@openuidev/lang-core";

const LIBRARY_SCHEMA = JSON.parse(
	readFileSync(new URL("./library.json", import.meta.url), "utf8"),
) as Parameters<typeof createStreamingParser>[0];

export interface OpenUiIssue {
	code: string;
	message: string;
}

export interface OpenUiValidation {
	ok: boolean;
	/** 根节点的组件名，例如 Card */
	rootType?: string;
	/** 语句数（root 加上各层子节点） */
	statementCount: number;
	issues: OpenUiIssue[];
}

export function validateOpenUi(lang: string): OpenUiValidation {
	const text = lang.trim();
	if (text.length === 0) {
		return {
			ok: false,
			statementCount: 0,
			issues: [{ code: "empty", message: "lang 是空的。至少要有一行 `root = ...`。" }],
		};
	}

	const result = createStreamingParser(LIBRARY_SCHEMA, "root").set(text, true);
	const meta = result.meta ?? {};
	const issues: OpenUiIssue[] = [];

	for (const error of meta.errors ?? []) {
		issues.push({ code: String(error.code ?? "parse-error"), message: error.message });
	}

	const unresolved = meta.unresolved ?? [];
	if (unresolved.length > 0) {
		issues.push({
			code: "unresolved",
			message: `引用了没有定义的变量：${unresolved.join(", ")}。每个被引用的名字都要有一行 \`名字 = ...\`。`,
		});
	}

	// orphaned 不会报错，只会让节点凭空消失，必须主动拦。
	const orphaned = meta.orphaned ?? [];
	if (orphaned.length > 0) {
		issues.push({
			code: "orphaned",
			message: `这些变量定义了但没被任何父节点引用，会被静默丢弃：${orphaned.join(", ")}。要把它们放进父节点的 children/items 里。`,
		});
	}

	if (!result.root && issues.length === 0) {
		issues.push({
			code: meta.incomplete ? "incomplete" : "no-root",
			message: meta.incomplete
				? "lang 看起来没写完：找不到 root 节点。"
				: "没有 root 节点。每个程序都必须有 `root = 组件(...)`。",
		});
	}

	return {
		ok: issues.length === 0,
		rootType: result.root?.typeName,
		statementCount: Number(meta.statementCount ?? 0),
		issues,
	};
}
