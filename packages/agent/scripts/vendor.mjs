#!/usr/bin/env node
/**
 * 把 pi 引擎的 dist 拉进本包。
 *
 * 为什么要有这一步：我们要的是「装完 lyu 就是完整引擎」，不是壳。
 * 上游发布的 dist 是自包含的 bundle，把它放进我们自己的包里、配上我们自己的
 * package.json（name/bin/piConfig），引擎的身份、配置目录、命令名就全是 lyu 的，
 * 而且一行上游源码都不用改 —— 上游升级只要改 package.json 里的 vendor.piCLI。
 *
 * 用法：
 *   node scripts/vendor.mjs          # 已是指定版本就跳过
 *   node scripts/vendor.mjs --force  # 强制重取
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.vendor?.piCLI;

if (!version) {
	console.error("[vendor] package.json 里缺 vendor.piCLI，不知道该取哪个版本");
	process.exit(1);
}

const stampPath = join(root, "dist", ".vendor-version");
const forced = process.argv.includes("--force");
if (!forced && existsSync(stampPath) && readFileSync(stampPath, "utf8").trim() === version) {
	console.log(`[vendor] dist 已是 ${version}，跳过`);
	process.exit(0);
}

/**
 * dist 补丁表。
 *
 * 为什么要有补丁：引擎的身份（名字、配置目录、命令名）全部来自本包 package.json 的
 * piConfig，只有少数几处上游把 "pi" 直接写死在代码里。我们改这些地方，而不是改上游
 * 源码 —— 补丁点少、看得见、升级时对不上会立刻报错。
 *
 * 补丁分两类，判据不同，别混着用：
 *
 *   kind: "brand" —— 换品牌。铁律是「绝不硬编成 Lyu」：只许把写死的 pi 换成从
 *     APP_NAME 派生，APP_NAME = "pi" 时结果必须与上游逐字节等价。做不到等价的，
 *     不属于这一类。
 *
 *   kind: "policy" —— 换行为：发布源、遥测、外链。这一类天生做不到与上游等价
 *     （上游就是要往 pi.dev 报，我们就是要不报），所以判据换成：
 *       1) 每条都带环境变量出口，用户能改回去（LYU_*_URL）；
 *       2) 必须在 NOTICE.md 里列出来，写清改了什么、为什么；
 *       3) 必须有 expect 计数，命中数不对就中止 —— 上游多一处或少一处都要当场发现。
 *
 * 两类共同的铁律：补丁打不上就中止。命中 0 等于没打，装上去的东西会静默说谎 ——
 * 那比装不上更糟。命中数少于预期更糟：那意味着同一个常量的另一份副本没被改到。
 */

/**
 * 生成"把 APP_NAME 首字母大写"的 dist 源码片段。
 *
 * 为什么要在补丁里拼这段代码：APP_NAME 是 "lyu"（小写，命令行名要小写），
 * 所以品牌名出现在句首时必须自己大写 —— 否则横幅下面会印出「lyu can explain…」。
 * 字标处上游本来就是 charAt(0).toUpperCase()，这里保持一致。
 */
const CAP_NAME = "${APP_NAME.charAt(0).toUpperCase()}${APP_NAME.slice(1)}";

/** 把一句自我介绍里的两处品牌名换成大写品牌名。 */
const capitalizeBrand = (sentence) => `\`${sentence.replaceAll("Pi", CAP_NAME)}\``;

const PATCHES = [
	{
		id: "header-wordmark",
		why: "TUI 横幅的字标（Apple Terminal 走文字兜底时显示的那行 `Pi v0.2.0`）上游把 P 和 i 写死了",
		patches: [
			{
				// 真正跑的那份：dist/bundle 里压缩过的 chunk
				only: "bundle/chunks/",
				find:
					"function piWordmark(){let mode=theme.getColorMode();" +
					"return`${foregroundAnsi(CORAL,mode)}P${RESET}${foregroundAnsi(YELLOW,mode)}i${RESET}`}",
				replace:
					"function piWordmark(){let mode=theme.getColorMode(),name=APP_NAME||\"pi\";" +
					"return`${foregroundAnsi(CORAL,mode)}${name.charAt(0).toUpperCase()}${RESET}" +
					"${foregroundAnsi(YELLOW,mode)}${name.slice(1)}${RESET}`}",
				required: true,
			},
			{
				// 同一个模块未压缩的副本。当前 bundle 不引用它，但不能在包里留一份会说谎的代码。
				// 必须钉在单个文件上：同样的 import 行每个 component 都有一份，放开就会注到 27 个文件里。
				only: "modes/interactive/components/pi-logo.js",
				find: 'import { theme } from "../theme/theme.js";',
				replace: 'import { theme } from "../theme/theme.js";\nimport { APP_NAME } from "../../../config.js";',
			},
			{
				only: "modes/interactive/components/pi-logo.js",
				find: '    return `${foregroundAnsi(CORAL, mode)}P${RESET}${foregroundAnsi(YELLOW, mode)}i${RESET}`;',
				replace:
					'    const name = APP_NAME || "pi";\n' +
					"    return `${foregroundAnsi(CORAL, mode)}${name.charAt(0).toUpperCase()}${RESET}" +
					"${foregroundAnsi(YELLOW, mode)}${name.slice(1)}${RESET}`;",
			},
		],
	},
	{
		id: "header-logo",
		why:
			"TUI 横幅的**大方块 logo**（非 Apple Terminal 走的那条：Linux / iTerm / VS Code 终端…）" +
			"是上游手绘的 π 艺术字，写死在 piLogoLines() 里，没法从 APP_NAME 派生 —— " +
			"结果 lyu 在 Linux 上启动还顶着 pi 的商标。这里让 supportsPiLogo() 恒为 false，" +
			"统一走已经按 APP_NAME 打好的字标（Lyu）",
		patches: [
			{
				only: "bundle/chunks/",
				find: "function supportsPiLogo(){return!isAppleTerminalSession()}",
				replace: "function supportsPiLogo(){return false}",
				required: true,
			},
			{
				only: "modes/interactive/components/pi-logo.js",
				find: "export function supportsPiLogo() {\n    return !isAppleTerminalSession();\n}",
				replace: "export function supportsPiLogo() {\n    return false;\n}",
			},
		],
	},
	{
		id: "header-hint-copy",
		kind: "brand",
		why: "横幅下面那句自我介绍里点了两次 Pi。两份副本的引号形态不同：未压缩版是模板串，bundle 里是双引号字面量 —— 所以必须连引号一起换成模板串，否则 ${APP_NAME} 不会被求值，界面上会原样出现七个字符",
		patches: [
			{
				only: "modes/interactive/interactive-mode.js",
				find: "`Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.`",
				replace: capitalizeBrand("Pi can explain its own features and look up its docs. Ask it how to use or extend Pi."),
				required: true,
				expect: 1,
			},
			{
				only: "bundle/chunks/",
				find: '"Pi can explain its own features and look up its docs. Ask it how to use or extend Pi."',
				replace: capitalizeBrand("Pi can explain its own features and look up its docs. Ask it how to use or extend Pi."),
				required: true,
				expect: 1,
			},
		],
	},
	{
		id: "release-channel",
		kind: "policy",
		why: "版本检查 / lyu update 的发布源。上游指 pi.dev，跟着跑会把上游 pi 装回来；改成我们自己的 npm 包 —— 装不装得上由我们的发布决定，不再是上游的发布决定",
		patches: [
			{
				find: '"https://pi.dev/api/latest-version"',
				replace: '(process.env.LYU_LATEST_VERSION_URL || "https://registry.npmjs.org/lyu-code/latest")',
				required: true,
				expect: 2,
			},
		],
	},
	{
		id: "changelog-url",
		kind: "policy",
		why: "「有新版本」提示里的 Changelog 链接指向 pi.dev（我们发了版，那里不会有我们的更新日志）",
		patches: [
			{
				find: '"https://pi.dev/changelog"',
				replace: '(process.env.LYU_CHANGELOG_URL || "https://github.com/WeeeeeKdY/lyu-code/releases")',
				required: true,
				expect: 2,
			},
		],
	},
	{
		id: "installer-command-hint",
		kind: "policy",
		why: "「你这个 npm 装法不受支持，改用官方安装脚本」的提示，给的命令是 curl https://pi.dev/install.sh | sh —— 用户照着做就把上游 pi 装回来了。这是全表里唯一一条会诱导用户装错东西的补丁",
		patches: [
			{
				only: "package-manager-cli.js",
				find:
					'process.platform === "win32"\n                            ? \'powershell -c "irm https://pi.dev/install.ps1 | iex"\'\n' +
					'                            : "curl -fsSL https://pi.dev/install.sh | sh"',
				replace: '"https://github.com/WeeeeeKdY/lyu-code#install"',
				required: true,
				expect: 1,
			},
			{
				only: "bundle/chunks/",
				find:
					'process.platform==="win32"?\'powershell -c "irm https://pi.dev/install.ps1 | iex"\'' +
					':"curl -fsSL https://pi.dev/install.sh | sh"',
				replace: '"https://github.com/WeeeeeKdY/lyu-code#install"',
				required: true,
				expect: 1,
			},
		],
	},
	{
		id: "download-hint-url",
		kind: "policy",
		why: "装不上更新时给的『去这里下载』指向上游 pi 的 releases —— 照做就把 pi 装回来了",
		patches: [
			{
				// config.js 里本来就在模板串里，直接插值即可
				only: "config.js",
				find: "`Download from: https://github.com/earendil-works/pi/releases/latest`",
				replace: "`Download from: ${process.env.LYU_DOWNLOAD_URL || \"https://github.com/WeeeeeKdY/lyu-code/releases/latest\"}`",
				required: true,
				expect: 1,
			},
			{
				// bundle 里是双引号字面量，必须连引号一起换成模板串，否则插值不会求值
				only: "bundle/chunks/",
				find: '"Download from: https://github.com/earendil-works/pi/releases/latest"',
				replace: "`Download from: ${process.env.LYU_DOWNLOAD_URL || \"https://github.com/WeeeeeKdY/lyu-code/releases/latest\"}`",
				required: true,
				expect: 1,
			},
		],
	},
	{
		id: "usage-zero-input-untrusted",
		kind: "policy",
		why: "本地 relay（catpaw-anthropic-relay 之类）回的 usage 里 input/cacheRead/cacheWrite 全是 0、只有 output 非 0。上游 calculateContextTokens 走 totalTokens||input+output+… 得到 output 那几百 → 仍 > 0，于是被当成有效 usage 采信：上下文被算成几百 token，shouldCompact 永不触发。这里要求 prompt 侧（input+cacheRead+cacheWrite）> 0 才算有效 usage；prompt 侧为 0 就当没有 usage，退回按消息内容估算。LYU_TOKEN_FALLBACK=0 可退回上游行为",
		patches: [
			{
				only: "core/compaction/compaction.js",
				find: "calculateContextTokens(assistantMsg.usage) > 0) {",
				replace: 'calculateContextTokens(assistantMsg.usage) > 0 && (process.env.LYU_TOKEN_FALLBACK === "0" || (assistantMsg.usage.input || 0) + (assistantMsg.usage.cacheRead || 0) + (assistantMsg.usage.cacheWrite || 0) > 0)) {',
				required: true,
				expect: 1,
			},
			{
				only: "bundle/chunks/",
				find: "calculateContextTokens(assistantMsg.usage)>0)return assistantMsg.usage",
				replace: 'calculateContextTokens(assistantMsg.usage)>0&&(process.env.LYU_TOKEN_FALLBACK==="0"||assistantMsg.usage.input+(assistantMsg.usage.cacheRead||0)+(assistantMsg.usage.cacheWrite||0)>0))return assistantMsg.usage',
				required: true,
				expect: 1,
			},
		],
	},
	{
		id: "cjk-token-estimate",
		kind: "policy",
		why: "本地估算（没有可信 usage 时的兜底）上游一律 chars/4，那是英文经验值：中文/日文/韩文约 1 token/字，直接除 4 把上下文低估 3–4 倍 —— 兜底估出的数偏小，压缩还是不触发。这里把 estimateTokens 换成 CJK 加权版：CJK 记 4 个字符权重、其余记 1，最后统一 /4（汉字≈1 token，英文仍是 4 字符≈1 token）。与上游的差别只在非 ASCII 文本上。LYU_TOKEN_FALLBACK=0 退回 chars/4",
		patches: [
			{
				only: "core/compaction/compaction.js",
				find: `function estimateTokens(message) {
    let chars = 0;
    switch (message.role) {
        case "system": {
            const system = message;
            chars = estimateTextAndImageContentChars(system.content);
            if (system.sections) {
                for (const section of Object.values(system.sections)) {
                    if (section)
                        chars += section.length;
                }
            }
            if (system.toolsAdded)
                chars += JSON.stringify(system.toolsAdded).length;
            return Math.ceil(chars / 4);
        }
        case "user": {
            chars = estimateTextAndImageContentChars(message.content);
            return Math.ceil(chars / 4);
        }
        case "assistant": {
            const assistant = message;
            for (const block of assistant.content) {
                if (block.type === "text") {
                    chars += block.text.length;
                }
                else if (block.type === "thinking") {
                    chars += block.thinking.length;
                }
                else if (block.type === "toolCall") {
                    chars += block.name.length + JSON.stringify(block.arguments).length;
                }
            }
            return Math.ceil(chars / 4);
        }
        case "custom":
        case "toolResult": {
            chars = estimateTextAndImageContentChars(message.content);
            return Math.ceil(chars / 4);
        }
        case "bashExecution": {
            // !! output is excluded from the LLM context (see convertToLlm)
            if (message.excludeFromContext)
                return 0;
            chars = message.command.length + message.output.length;
            return Math.ceil(chars / 4);
        }
        case "branchSummary":
        case "compactionSummary": {
            chars = message.summary.length;
            return Math.ceil(chars / 4);
        }
    }
    return 0;
}`,
				replace: `function estimateTokens(message) {
    // [lyu] CJK 加权字符计数。上游一律 chars/4（英文经验值）—— 中文/日文/韩文约 1 token/字，
    // 直接除 4 会把上下文低估 3–4 倍。本地 relay 回的 usage 是 0 时全靠这个估算决定要不要压缩，
    // 低估就等于永不压缩，直到 API 报 context 超长。
    // 权重：CJK 记 4，其余记 1，最后统一 /4 —— 汉字≈1 token，英文 4 字符≈1 token。
    const lyuWeight = (text) => {
        if (!text)
            return 0;
        if (process.env.LYU_TOKEN_FALLBACK === "0")
            return text.length;
        let weight = 0;
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code < 0x2e80) {
                weight += 1;
            }
            else {
                weight += 4;
                if (code >= 0xd800 && code <= 0xdbff)
                    i++;
            }
        }
        return weight;
    };
    const lyuContentWeight = (content) => {
        if (typeof content === "string")
            return lyuWeight(content);
        let weight = 0;
        for (const block of content) {
            if (block.type === "text" && block.text)
                weight += lyuWeight(block.text);
            else if (block.type === "image")
                weight += ESTIMATED_IMAGE_CHARS;
        }
        return weight;
    };
    let chars = 0;
    switch (message.role) {
        case "system": {
            const system = message;
            chars = lyuContentWeight(system.content);
            if (system.sections) {
                for (const section of Object.values(system.sections)) {
                    if (section)
                        chars += lyuWeight(section);
                }
            }
            if (system.toolsAdded)
                chars += lyuWeight(JSON.stringify(system.toolsAdded));
            return Math.ceil(chars / 4);
        }
        case "user":
            return Math.ceil(lyuContentWeight(message.content) / 4);
        case "assistant": {
            const assistant = message;
            for (const block of assistant.content) {
                if (block.type === "text")
                    chars += lyuWeight(block.text);
                else if (block.type === "thinking")
                    chars += lyuWeight(block.thinking);
                else if (block.type === "toolCall")
                    chars += lyuWeight(block.name) + lyuWeight(JSON.stringify(block.arguments));
            }
            return Math.ceil(chars / 4);
        }
        case "custom":
        case "toolResult":
            return Math.ceil(lyuContentWeight(message.content) / 4);
        case "bashExecution":
            if (message.excludeFromContext)
                return 0;
            return Math.ceil((lyuWeight(message.command) + lyuWeight(message.output)) / 4);
        case "branchSummary":
        case "compactionSummary":
            return Math.ceil(lyuWeight(message.summary) / 4);
    }
    return 0;
}`,
				required: true,
				expect: 1,
			},
			{
				only: "bundle/chunks/",
				find: `function estimateTokens(message){let chars=0;switch(message.role){case"system":{let system=message;if(chars=estimateTextAndImageContentChars(system.content),system.sections)for(let section of Object.values(system.sections))section&&(chars+=section.length);return system.toolsAdded&&(chars+=JSON.stringify(system.toolsAdded).length),Math.ceil(chars/4)}case"user":return chars=estimateTextAndImageContentChars(message.content),Math.ceil(chars/4);case"assistant":{let assistant=message;for(let block of assistant.content)block.type==="text"?chars+=block.text.length:block.type==="thinking"?chars+=block.thinking.length:block.type==="toolCall"&&(chars+=block.name.length+JSON.stringify(block.arguments).length);return Math.ceil(chars/4)}case"custom":case"toolResult":return chars=estimateTextAndImageContentChars(message.content),Math.ceil(chars/4);case"bashExecution":return message.excludeFromContext?0:(chars=message.command.length+message.output.length,Math.ceil(chars/4));case"branchSummary":case"compactionSummary":return chars=message.summary.length,Math.ceil(chars/4)}return 0}`,
				replace: `function estimateTokens(message) {
    // [lyu] CJK 加权字符计数。上游一律 chars/4（英文经验值）—— 中文/日文/韩文约 1 token/字，
    // 直接除 4 会把上下文低估 3–4 倍。本地 relay 回的 usage 是 0 时全靠这个估算决定要不要压缩，
    // 低估就等于永不压缩，直到 API 报 context 超长。
    // 权重：CJK 记 4，其余记 1，最后统一 /4 —— 汉字≈1 token，英文 4 字符≈1 token。
    const lyuWeight = (text) => {
        if (!text)
            return 0;
        if (process.env.LYU_TOKEN_FALLBACK === "0")
            return text.length;
        let weight = 0;
        for (let i = 0; i < text.length; i++) {
            const code = text.charCodeAt(i);
            if (code < 0x2e80) {
                weight += 1;
            }
            else {
                weight += 4;
                if (code >= 0xd800 && code <= 0xdbff)
                    i++;
            }
        }
        return weight;
    };
    const lyuContentWeight = (content) => {
        if (typeof content === "string")
            return lyuWeight(content);
        let weight = 0;
        for (const block of content) {
            if (block.type === "text" && block.text)
                weight += lyuWeight(block.text);
            else if (block.type === "image")
                weight += ESTIMATED_IMAGE_CHARS;
        }
        return weight;
    };
    let chars = 0;
    switch (message.role) {
        case "system": {
            const system = message;
            chars = lyuContentWeight(system.content);
            if (system.sections) {
                for (const section of Object.values(system.sections)) {
                    if (section)
                        chars += lyuWeight(section);
                }
            }
            if (system.toolsAdded)
                chars += lyuWeight(JSON.stringify(system.toolsAdded));
            return Math.ceil(chars / 4);
        }
        case "user":
            return Math.ceil(lyuContentWeight(message.content) / 4);
        case "assistant": {
            const assistant = message;
            for (const block of assistant.content) {
                if (block.type === "text")
                    chars += lyuWeight(block.text);
                else if (block.type === "thinking")
                    chars += lyuWeight(block.thinking);
                else if (block.type === "toolCall")
                    chars += lyuWeight(block.name) + lyuWeight(JSON.stringify(block.arguments));
            }
            return Math.ceil(chars / 4);
        }
        case "custom":
        case "toolResult":
            return Math.ceil(lyuContentWeight(message.content) / 4);
        case "bashExecution":
            if (message.excludeFromContext)
                return 0;
            return Math.ceil((lyuWeight(message.command) + lyuWeight(message.output)) / 4);
        case "branchSummary":
        case "compactionSummary":
            return Math.ceil(lyuWeight(message.summary) / 4);
    }
    return 0;
}`,
				required: true,
				expect: 1,
			},
		],
	},

];

/** 把补丁表打到 dist 上。先全量核对命中数，全绿了才落盘 —— 不许写出半打补丁的树。 */
function applyPatches(distDir) {
	const files = readdirSync(distDir, { recursive: true }).filter((f) => typeof f === "string" && f.endsWith(".js"));

	const edits = new Map(); // file → 打完补丁的文本
	const hits = new Map(); // patch → 命中数

	for (const rel of files) {
		const file = join(distDir, rel);
		let text = readFileSync(file, "utf8");
		let touched = false;
		for (const entry of PATCHES) {
			for (const patch of entry.patches) {
				if (patch.only && !rel.includes(patch.only)) continue;
				const found = text.split(patch.find).length - 1;
				if (found === 0) continue;
				text = text.split(patch.find).join(patch.replace);
				hits.set(patch, (hits.get(patch) ?? 0) + found);
				touched = true;
				console.log(`[vendor] 补丁 ${entry.id} → ${rel} ×${found}`);
			}
		}
		if (touched) edits.set(file, text);
	}

	const all = PATCHES.flatMap((entry) => entry.patches.map((patch) => ({ entry, patch })));
	const fatal = all.filter(({ patch }) => patch.required && !hits.has(patch));
	if (fatal.length > 0) {
		for (const { entry } of fatal) {
			console.error(`[vendor] 补丁 ${entry.id} 没命中：${entry.why}`);
		}
		console.error("[vendor] 上游可能改了这段代码。去 dist 里找到原文，更新 scripts/vendor.mjs 的 PATCHES 再重来。");
		console.error("[vendor] 中止：带着没打上的补丁发出去，等于装了个会说谎的引擎。");
		process.exit(1);
	}

	// 命中数必须与 expect 一致。少了意味着同一常量的另一份副本没被改到 ——
	// 引擎照跑，但有一部分行为还指着上游，这种"半个补丁"最难查，所以直接拦下。
	const miscount = all.filter(({ patch }) => patch.expect !== undefined && (hits.get(patch) ?? 0) !== patch.expect);
	if (miscount.length > 0) {
		for (const { entry, patch } of miscount) {
			console.error(`[vendor] 补丁 ${entry.id} 命中 ${hits.get(patch) ?? 0} 次，预期 ${patch.expect} 次：${entry.why}`);
		}
		console.error("[vendor] 中止：全改或全不改，不许只改一半。");
		process.exit(1);
	}

	// 非必需的补丁（包里未被引用的副本）漏了不拦发布，但要说一声，别让人以为打上了。
	for (const { entry, patch } of all) {
		if (!hits.has(patch)) console.warn(`[vendor] 警告：补丁 ${entry.id} 有一处没命中（${entry.why}），那份副本可能已经不在了`);
	}

	for (const [file, text] of edits) writeFileSync(file, text);

	// 补丁是字符串替换，能拼出语法错的代码（已经栽过一次：往 27 个文件里注了重复的 import）。
	// 落盘后逐个过一遍语法，错了就中止，别等用户启动时才发现。
	for (const file of edits.keys()) {
		try {
			execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
		} catch (err) {
			console.error(`[vendor] 补丁把 ${file} 改出了语法错误：\n${err.stderr?.toString() ?? err.message}`);
			console.error("[vendor] 中止：装出去的东西必须是能跑的。");
			process.exit(1);
		}
	}
}

const tmp = mkdtempSync(join(tmpdir(), "lyu-vendor-"));
try {
	const spec = `@earendil-works/pi-coding-agent@${version}`;
	console.log(`[vendor] 取 ${spec}`);
	execFileSync("npm", ["pack", spec, "--pack-destination", tmp, "--silent"], { stdio: "inherit" });

	const tgz = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
	if (!tgz) {
		console.error("[vendor] npm pack 没产出 tgz");
		process.exit(1);
	}
	execFileSync("tar", ["xzf", join(tmp, tgz), "-C", tmp], { stdio: "inherit" });

	const src = join(tmp, "package");
	const srcDist = join(src, "dist");
	if (!existsSync(srcDist)) {
		console.error("[vendor] 包内没有 dist/，上游结构变了，需要看代码");
		process.exit(1);
	}

	rmSync(join(root, "dist"), { recursive: true, force: true });
	cpSync(srcDist, join(root, "dist"), { recursive: true });

	// 用户可见文案换成我们自己的名字：只换整句，绝不碰标识符
	applyPatches(join(root, "dist"));

	// 引擎运行时会读 docs/ 和 schemas/（getDocsPath / getExamplesPath）
	for (const extra of ["docs", "schemas"]) {
		const from = join(src, extra);
		if (existsSync(from)) {
			rmSync(join(root, extra), { recursive: true, force: true });
			cpSync(from, join(root, extra), { recursive: true });
		}
	}

	writeFileSync(stampPath, `${version}\n`);

	// 品牌自检：把"还剩多少不是我们的"变成一个可测数字，而不是靠 grep 猜。
	execFileSync(process.execPath, [join(root, "scripts", "brand-check.mjs")], { stdio: "inherit" });

	console.log(`[vendor] 完成 → dist/ (${version})`);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
