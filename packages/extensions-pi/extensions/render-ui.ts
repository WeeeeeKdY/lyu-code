/**
 * render_ui：让 agent 把「界面」当一等输出，而不只是文本。
 *
 * 模型的回复仍然是 markdown —— 只有明确适合用界面表达时（仪表盘、指标对比、
 * 表格、表单草稿、时间线），它才调这个工具，把一段 OpenUI Lang 程序交给前端渲染。
 *
 * 三条设计取舍：
 *  1. **语法不进 system prompt**。那有 800+ token，每轮都要付。这里只放一句话的
 *     promptSnippet + 指引模型去读 `openui-lang` skill（skill 只在模型真的要用时才加载）。
 *  2. **校验必须硬失败**。OpenUI 对命名参数、孤立变量是静默丢弃的，不在这里拦住，
 *     用户看到的就是一个半空的界面，而且没人知道为什么。
 *  3. **lang 原文回传给前端**。工具结果里的 details 会随 timeline 一路进到 app，
 *     桌面端据此自动打开渲染面板；模型侧只看到一句短摘要，不浪费上下文。
 */

import { Type } from "typebox";
import { validateOpenUi } from "../src/openui/validate.ts";

interface RenderUiDetails {
	openui: {
		lang: string;
		title?: string;
		rootType?: string;
		statementCount: number;
	};
}

export default function renderUiExtension(pi: any) {
	pi.registerTool({
		name: "render_ui",
		label: "界面渲染",
		description: [
			"把一段 OpenUI Lang 程序渲染成真实界面（图表、表格、表单、指标卡、时间线）。",
			"lang 必须是 openui-lang 代码，不是 JSON / Markdown / JSX。",
			"写之前先读 openui-lang skill —— 参数是位置的，写错不报错、节点会静默消失。",
			"只在用户需要「看」而不是「读」时用；解释代码、报错原因、操作步骤用普通 markdown 回答。",
		].join(" "),
		promptSnippet: "render_ui: 把 OpenUI Lang 渲染成界面（图表/表格/表单）",
		promptGuidelines: [
			"需要给用户看图表、指标对比、表格、表单草稿或时间线时，先读 openui-lang skill 再调 render_ui；纯文本能说清的不用。",
		],
		parameters: Type.Object({
			lang: Type.String({
				description: "OpenUI Lang 程序，形如 `root = Card(\"标题\", [t])` 多行文本",
			}),
			title: Type.Optional(Type.String({ description: "面板标题，一句话" })),
		}),

		async execute(
			_toolCallId: string,
			params: { lang?: string; title?: string },
		): Promise<{ content: { type: "text"; text: string }[]; details: RenderUiDetails; isError?: boolean }> {
			const lang = String(params?.lang ?? "");
			const title = typeof params?.title === "string" ? params.title : undefined;
			const validation = validateOpenUi(lang);

			if (!validation.ok) {
				const lines = validation.issues.map((issue) => `- [${issue.code}] ${issue.message}`);
				return {
					content: [
						{
							type: "text",
							text: [
								"lang 校验失败，界面没有渲染：",
								...lines,
								"",
								"改 lang 后重新调用（不要改用 markdown 描述界面）。语法见 openui-lang skill。",
							].join("\n"),
						},
					],
					details: { openui: { lang, title, statementCount: 0 } },
					isError: true,
				};
			}

			const rootType = validation.rootType ?? "未知";
			return {
				content: [
					{
						type: "text",
						text: `已渲染：${title ? `「${title}」` : rootType}（${validation.statementCount} 个节点）。用户已能看到这个界面，不需要再复述它的内容。`,
					},
				],
				details: {
					openui: { lang, title, rootType, statementCount: validation.statementCount },
				},
			};
		},
	});
}
