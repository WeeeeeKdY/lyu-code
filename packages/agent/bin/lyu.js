#!/usr/bin/env node
/**
 * lyu 的启动器。
 *
 * 它只干一件事：让本机装着的扩展被引擎认知，然后把控制权交给引擎。
 * 引擎本身在 ../dist（随包发布），身份由 package.json 的 piConfig 决定 ——
 * 所以用户装完之后只有一个 `lyu` 命令，没有 `pi`。
 *
 * 为什么扩展要在启动时注册，而不是把 .ts 拷到 ~/.lyu/agent/extensions/：
 * 拷过去之后扩展就脱离了 node_modules，它 import 的第三方包（比如记忆系统要的
 * @huggingface/transformers）解析不到，会静默失效 —— 实测过，就是这个下场。
 * 注册成「包」之后，依赖从扩展包自己的 node_modules 解析，才是对的。
 *
 * 扩展不在本包里，在 lyu-extensions 里（A-2 拆包）。为什么拆：引擎运行时依赖那 4 个
 * host 模块，而扩展被要求把它们写成 peerDependencies: "*"（否则会装出重复副本、绕过
 * 扩展加载器）。同一个 package.json 既当宿主又当扩展，必然冲突，引擎每次启动都会警告。
 *
 * 任何失败都不拦启动：注册不了也要让人能用，但要在 stderr 说一声，别装作没事。
 */
// 必须在其它 import 之前：先确认 vendored 引擎在，否则后面会甩一串 ERR_MODULE_NOT_FOUND
import "./ensure-dist.js";
import { resolveExtensionsPackage } from "./extensions-package.js";
import { ensureRegistered } from "./extension-registration.js";

const found = resolveExtensionsPackage();
if ("error" in found) {
	console.error(`[lyu] 找不到扩展包 lyu-extensions：${found.error.message}`);
	console.error("[lyu] 引擎照常启动，但记忆/守卫/统计这些扩展不会有。重新 npm install 一次能修好。");
} else {
	ensureRegistered(found.root);
}

await import("../dist/bundle/cli.js");
