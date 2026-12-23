#!/usr/bin/env node
/**
 * 把引擎包（lyu-code）发到 npm。
 *
 * 为什么不能直接 `npm publish`：`package.json` 里扩展包是
 * `"lyu-extensions": "file:../extensions-pi"` —— 源码树里这么做是故意的（改扩展不用
 * 反复 npm install），但 npm 会把 `file:` 原样写进 tarball，别人装上就解析不到。
 *
 * 所以发布前**临时**把这条改成版本号，发完改回来：
 *
 *   node scripts/publish.mjs --dry-run     # 看会发什么、改了什么
 *   node scripts/publish.mjs               # 真发
 *   node scripts/publish.mjs --otp 123456  # 带 2FA
 *
 * 顺序很重要：**先发扩展包，再发引擎**。引擎锁的是扩展包的精确版本（0.2.0 对 0.2.0），
 * 两边是一起发布的；扩展包没发就发引擎，别人装完会 404。
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(HERE, ".."); // packages/agent
const EXT_DIR = resolve(PKG_DIR, "..", "extensions-pi");
const EXT_NAME = "lyu-extensions";

const args = process.argv.slice(2);
const flag = (name, def) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};
const has = (name) => args.includes(`--${name}`);

const dryRun = has("dry-run");
const otp = flag("otp");
const tag = flag("tag", "latest");
const npm = process.env.NPM ?? "npm";

const pkgPath = join(PKG_DIR, "package.json");
const original = readFileSync(pkgPath, "utf8");
const pkg = JSON.parse(original);
const extPkg = JSON.parse(readFileSync(join(EXT_DIR, "package.json"), "utf8"));

if (pkg.name !== "lyu-code") {
	console.error(`[publish] packages/agent 的 name 应该是 lyu-code，实际是 ${pkg.name}`);
	process.exit(1);
}
if (extPkg.name !== EXT_NAME) {
	console.error(`[publish] 扩展包 name 应该是 ${EXT_NAME}，实际是 ${extPkg.name}`);
	process.exit(1);
}

const extVersion = extPkg.version;
const range = flag("ext-range", extVersion); // 默认锁精确版本：引擎与扩展是一起发的
if (!dryRun && !has("skip-ext-check")) {
	// 扩展包没发 → 别人装引擎会 404，提前查一句比事后查便宜
	try {
		const published = execFileSync(npm, ["view", `${EXT_NAME}@${extVersion}`, "version"], {
			stdio: ["ignore", "pipe", "ignore"],
		})
			.toString()
			.trim();
		if (published !== extVersion) {
			console.error(`[publish] npm 上 ${EXT_NAME} 没有 ${extVersion}（拿到 ${published || "空"}）。先发扩展包。`);
			process.exit(1);
		}
	} catch {
		console.error(`[publish] npm 上查不到 ${EXT_NAME}@${extVersion}。先发扩展包：`);
		console.error(`          cd packages/extensions-pi && npm publish`);
		process.exit(1);
	}
}

// dist 是 vendored 的引擎（不入库，靠 prepack 的 vendor.mjs 生成）。没有它发出去是个空壳
if (!existsSync(join(PKG_DIR, "dist", "bundle", "cli.js"))) {
	console.error("[publish] 没有 dist/bundle/cli.js —— 先跑 npm run vendor");
	process.exit(1);
}

// 临时把 file: 依赖换成版本号
const deps = { ...(pkg.dependencies ?? {}) };
if (typeof deps[EXT_NAME] !== "string" || !deps[EXT_NAME].startsWith("file:")) {
	console.error(`[publish] ${EXT_NAME} 的依赖不是 file: 开头（现在是 ${deps[EXT_NAME]}）—— 这个脚本假设源码树是 file:`);
	process.exit(1);
}
deps[EXT_NAME] = range;
writeFileSync(pkgPath, `${JSON.stringify({ ...pkg, dependencies: deps }, null, "\t")}\n`);
console.log(`[publish] ${EXT_NAME}: ${pkg.dependencies[EXT_NAME]} → ${range}`);

let code = 0;
try {
	const publishArgs = ["publish", "--tag", tag];
	if (dryRun) publishArgs.push("--dry-run");
	if (otp) publishArgs.push("--otp", otp);
	// prepack 会跑 scripts/vendor.mjs（有 .vendor-version 戳就跳过，不打网络）
	execFileSync(npm, publishArgs, { cwd: PKG_DIR, stdio: "inherit" });
} catch (error) {
	code = typeof error?.status === "number" ? error.status : 1;
} finally {
	// 一定要改回来：源码树里必须还是 file:，否则本地改扩展要反复 npm install
	writeFileSync(pkgPath, original);
	console.log(`[publish] 已还原 package.json 的 ${EXT_NAME} 依赖`);
}
process.exit(code);
