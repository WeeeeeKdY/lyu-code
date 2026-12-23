/**
 * 确认 vendored 引擎（`dist/`）在不在。不在就**说人话**然后退出，别让人看一堆
 * `ERR_MODULE_NOT_FOUND` 堆栈。
 *
 * 为什么会有缺失的情况：`dist/` 不入库（约 22M，靠 `npm run vendor` 从上游 pi 发行版
 * 生成、再打品牌补丁）。所以：
 *   - `npm install -g lyu-code` 从 npm 装：dist 在 tarball 里，一定有；
 *   - 源码树 `npm install`：`prepare` 会跑 vendor.mjs，也会有；
 *   - 但「clone 完直接 `npm install -g .` / `npm link`」——软链装法不打包、不跑 prepare，
 *     于是 dist 是空的，第一次跑 `lyu --version` 就炸在上面那个堆栈里（真实踩过）。
 *
 * 这个模块必须在其它 import **之前**被引入：ESM 按 import 声明的顺序求值，所以
 * `import "./ensure-dist.js";` 写在第一行就能赶在 `../dist/config.js` 之前拦下来。
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url))); // packages/agent
const entry = join(root, "dist", "bundle", "cli.js");

if (!existsSync(entry)) {
	console.error("[lyu] 找不到 vendored 引擎：dist/bundle/cli.js 不存在");
	console.error("[lyu] dist 不入库（约 22M），它由 `npm run vendor` 从上游 pi 发行版生成并打补丁。");
	console.error(`[lyu] 修法（在 ${root} 里跑一次）：`);
	console.error("[lyu]     npm install      # 推荐：装的顺便 prepare → vendor");
	console.error("[lyu]     npm run vendor   # 只补 dist（需要能访问 npm registry）");
	console.error("[lyu] 之后 `npm install -g .`（或 `npm link`）就能用了。");
	process.exit(1);
}
