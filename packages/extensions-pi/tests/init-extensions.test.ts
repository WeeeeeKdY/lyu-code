/**
 * lux init 的扩展选装。
 *
 *   bun tests/init-extensions.test.ts
 *
 * 四件事要钉住：
 *   1. 清单和 package.json 的 `pi.extensions` 一致 —— 那边加了扩展这里没加，用户就选不到它；
 *   2. 输入解析：回车=默认 / all / none / 序号 / 名字；
 *   3. 写进 settings.json 的过滤条目形状：extensions 是 `extensions/<file>.ts`；
 *      不选 render-ui 时不带那本 openui-lang skill；
 *   4. 写盘：替换掉原有的全量条目（ensureRegistered 写的字符串），别的 package 项与字段保留；
 *      坏 JSON 抛错且不覆盖。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";

const root = mkdtempSync(join(tmpdir(), "init-extensions-test-"));
const pkgRoot = "/opt/fake/lux-code/packages/extensions-pi";

let checks = 0;
const ok = (label: string, condition: boolean) => {
	assert.ok(condition, label);
	checks += 1;
};
let failures = 0;
const check = async (label: string, fn: () => unknown | Promise<unknown>) => {
	try {
		await fn();
		console.log(`  ✓ ${label}`);
	} catch (error) {
		failures += 1;
		console.log(`  ✗ ${label}`);
		console.log(`    ${error instanceof Error ? error.message : String(error)}`);
	}
};

try {
	const init = await import("../src/init-extensions.ts");

	await check("清单和 package.json 的 pi.extensions 一一对应", () => {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
			pi?: { extensions?: string[] };
		};
		const declared = (pkg.pi?.extensions ?? []).map((p) => basename(p).replace(/\.ts$/, "")).sort();
		const listed = init.EXTENSION_CATALOG.map((e: { file: string }) => e.file).sort();
		ok("数量一致", declared.length === listed.length);
		ok(
			`内容一致（declared=${declared.join(",")} / listed=${listed.join(",")}）`,
			JSON.stringify(declared) === JSON.stringify(listed),
		);
	});

	await check("parseSelection：回车 = 默认推荐", () => {
		const picked = init.parseSelection("");
		ok("非空", picked.length > 0);
		ok("默认包含 memory 与 guard", picked.includes("memory") && picked.includes("guard"));
		ok("默认不含 magpie", !picked.includes("magpie"));
		ok("和 defaultSelection 一致", JSON.stringify(picked) === JSON.stringify(init.defaultSelection()));
	});

	await check("parseSelection：all / none", () => {
		ok("all 全选", init.parseSelection("all").length === init.EXTENSION_CATALOG.length);
		ok("none 为空", init.parseSelection("none").length === 0);
	});

	await check("parseSelection：序号与名字", () => {
		ok("1,3 → 前两个", JSON.stringify(init.parseSelection("1,3")) === JSON.stringify([
			init.EXTENSION_CATALOG[0].file,
			init.EXTENSION_CATALOG[2].file,
		]));
		ok("1 3（空格）也行", init.parseSelection("1 3").length === 2);
		ok("名字可以", JSON.stringify(init.parseSelection("memory,guard")) === JSON.stringify(["guard", "memory"]));
		ok("中文 label 也认", init.parseSelection("记忆系统").includes("memory"));
		ok("认不出的 token 忽略", init.parseSelection("memory,没有任何这个东西").join(",") === "memory");
	});

	await check("buildPackageEntry：形状 + 不选 render-ui 就不带 skill", () => {
		const without = init.buildPackageEntry(pkgRoot, ["guard", "memory"]);
		ok("source 是包根", without.source === pkgRoot);
		ok(
			"extensions 是相对包根的 ts 路径",
			JSON.stringify(without.extensions) === JSON.stringify(["extensions/guard.ts", "extensions/memory.ts"]),
		);
		ok("skills 置空", JSON.stringify(without.skills) === JSON.stringify([]));

		const withRender = init.buildPackageEntry(pkgRoot, ["render-ui", "guard"]);
		ok("选了 render-ui → 不带 skills 字段（按包默认收）", withRender.skills === undefined);
	});

	await check("writeExtensionSelection：新文件 + 替换旧的字符串条目 + 保留其它字段", () => {
		const settingsPath = join(root, "agent", "settings.json");
		const first = init.writeExtensionSelection(settingsPath, pkgRoot, ["guard", "memory"]);
		ok("返回路径", first.path === settingsPath);
		const written = JSON.parse(readFileSync(settingsPath, "utf8"));
		ok("packages 一条", written.packages.length === 1);
		ok("是对象条目", typeof written.packages[0] === "object" && written.packages[0].source === pkgRoot);

		// 再写一次：把上一个对象条目换掉，不叠加
		init.writeExtensionSelection(settingsPath, pkgRoot, ["guard"]);
		const again = JSON.parse(readFileSync(settingsPath, "utf8"));
		ok("还是一条（没叠加）", again.packages.length === 1);
		ok(
			"换成新的选择了",
			JSON.stringify(again.packages[0].extensions) === JSON.stringify(["extensions/guard.ts"]),
		);

		// 模拟 ensureRegistered 写过的「全量字符串条目」+ 别的包 + 别的字段
		writeFileSync(
			settingsPath,
			JSON.stringify(
				{
					theme: "lux-synthwave",
					packages: [pkgRoot, "/some/other/package", { source: "/another", extensions: ["+x.js"] }],
				},
				null,
				2,
			),
		);
		init.writeExtensionSelection(settingsPath, pkgRoot, ["guard", "memory"]);
		const merged = JSON.parse(readFileSync(settingsPath, "utf8"));
		ok("theme 还在", merged.theme === "lux-synthwave");
		ok("别的 package 项还在", merged.packages.length === 3);
		ok("我们的字符串条目被换成对象", !merged.packages.some((p: unknown) => p === pkgRoot));
		ok(
			"我们的对象条目在最后",
			merged.packages[2].source === pkgRoot && merged.packages[2].extensions.length === 2,
		);
	});

	await check("writeExtensionSelection：相对 source 也能认（不会被当成另一项）", () => {
		const dir = join(root, "rel");
		mkdirSync(dir, { recursive: true });
		const settingsPath = join(dir, "settings.json");
		const rel = relative(dir, pkgRoot);
		writeFileSync(settingsPath, JSON.stringify({ packages: [rel] }, null, 2));
		init.writeExtensionSelection(settingsPath, pkgRoot, ["guard"]);
		const merged = JSON.parse(readFileSync(settingsPath, "utf8"));
		ok("相对条目被识别并替换", merged.packages.length === 1 && merged.packages[0].source === pkgRoot);
	});

	await check("writeExtensionSelection：坏 JSON 抛错且不覆盖", () => {
		const settingsPath = join(root, "bad", "settings.json");
		// 建目录
		init.writeExtensionSelection(settingsPath, pkgRoot, ["guard"]);
		writeFileSync(settingsPath, "{ 坏掉的内容");
		let threw = false;
		try {
			init.writeExtensionSelection(settingsPath, pkgRoot, ["memory"]);
		} catch {
			threw = true;
		}
		ok("抛错", threw === true);
		ok("文件没被覆盖", readFileSync(settingsPath, "utf8") === "{ 坏掉的内容");
	});
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failures > 0) {
	console.log(`\n❌ ${failures} 条没过`);
	process.exit(1);
}
console.log(`\n✅ init-extensions 全部通过（${checks} 条断言）`);
