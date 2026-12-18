/**
 * 扩展包注册（bin/extension-registration.js）单测：不起引擎，只看它往
 * settings.json 里写不写、写去哪、以及遇到"别人的同名扩展"时会不会硬写。
 *
 *   node test/extension-registration.test.mjs
 *
 * 背景（真事故）：`lyu` 以前把 agentDir() 也认 `PI_CODING_AGENT_DIR`/`PI_AGENT_DIR`，
 * 某次 `PI_CODING_AGENT_DIR=~/.pi/agent lyu …` 把 lyu 的扩展包写进了 **pi 的**
 * settings.json → 和 pi 那边的同名扩展工具名冲突 → `pi --mode rpc` exit 1。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentDir, declaredExtensions, ensureRegistered, findConflictingPackage } from "../bin/extension-registration.js";

let failed = 0;
function it(name, fn) {
	try {
		fn();
		console.log(`  ✓ ${name}`);
	} catch (error) {
		failed += 1;
		console.error(`  ✗ ${name}\n      ${error.message}`);
	}
}

const root = mkdtempSync(join(tmpdir(), "lyu-ext-reg-"));
const ourPkg = join(root, "our-pkg");
const otherPkg = join(root, "other-pkg");
const cleanHome = join(root, "home");

function writePkg(dir, extensions) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: dir, pi: { extensions } }), "utf8");
}

writePkg(ourPkg, ["extensions/memory.ts", "extensions/guard.ts", "extensions/sessions.ts"]);
writePkg(otherPkg, ["extensions/memory.ts", "extensions/guard.ts"]);
mkdirSync(cleanHome, { recursive: true });

it("agentDir：只认 LYU_CODING_AGENT_DIR", () => {
	assert.equal(agentDir({ LYU_CODING_AGENT_DIR: "/tmp/lyu-dir" }), "/tmp/lyu-dir");
});

it("agentDir：PI_CODING_AGENT_DIR / PI_AGENT_DIR 不再影响它（以前会）", () => {
	const withPi = agentDir({ PI_CODING_AGENT_DIR: "/tmp/pi-agent", PI_AGENT_DIR: "/tmp/pi-agent2" });
	assert.ok(!withPi.includes("pi-agent"), `不该指向 pi 的目录，实际：${withPi}`);
	assert.ok(withPi.endsWith(join(".lyu", "agent")), `应当退回 ~/.lyu/agent，实际：${withPi}`);
});

it("agentDir：两个都没设 → ~/.lyu/agent", () => {
	assert.ok(agentDir({}).endsWith(join(".lyu", "agent")));
});

it("declaredExtensions：读 package.json 的 pi.extensions，取 basename", () => {
	assert.deepEqual(declaredExtensions(ourPkg).sort(), ["guard.ts", "memory.ts", "sessions.ts"]);
	assert.deepEqual(declaredExtensions(join(root, "nope")), []);
});

it("空目录：会写 settings.json 并把我们加进 packages", () => {
	const dir = join(root, "fresh");
	const result = ensureRegistered(ourPkg, { dir });
	assert.equal(result.ok, true);
	assert.equal(result.changed, true);
	const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.deepEqual(settings.packages, [ourPkg]);
});

it("幂等：已经在 packages 里就什么都不动", () => {
	const dir = join(root, "idem");
	ensureRegistered(ourPkg, { dir });
	const result = ensureRegistered(ourPkg, { dir });
	assert.equal(result.ok, true);
	assert.equal(result.changed, false);
	const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(settings.packages.length, 1);
});

it("相对路径写的同名包也算「已注册」（不重复加）", () => {
	const dir = join(root, "rel");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages: ["../../our-pkg"] }), "utf8");
	// 用一个相对的 entry 指向 ourPkg：从 dir 看是 ../our-pkg 之类，这里直接算好相对路径
	const rel = join(dir, "..", "our-pkg");
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages: [rel] }), "utf8");
	const result = ensureRegistered(ourPkg, { dir });
	assert.equal(result.changed, false);
});

it("别的包已经提供了同名扩展 → 不写，并说清楚跟谁撞", () => {
	const dir = join(root, "conflict");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages: [otherPkg] }), "utf8");
	const result = ensureRegistered(ourPkg, { dir });
	assert.equal(result.ok, false);
	assert.equal(result.reason, "conflict");
	assert.equal(result.conflictWith, otherPkg);
	const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.deepEqual(settings.packages, [otherPkg], "不该把我们的加进去");
});

it("findConflictingPackage：没冲突时返回 undefined", () => {
	const other = join(root, "disjoint-pkg");
	writePkg(other, ["extensions/other.ts"]);
	assert.equal(findConflictingPackage(join(root, "x"), [other], ourPkg), undefined);
});

it("settings.json 不是合法 JSON → 不覆盖，直接报回来", () => {
	const dir = join(root, "badjson");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), "{ not json", "utf8");
	const result = ensureRegistered(ourPkg, { dir });
	assert.equal(result.ok, false);
	assert.equal(result.reason, "bad-json");
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), "{ not json");
});

it("npm: 开头的条目不会被当成冲突（跳过）", () => {
	const dir = join(root, "npm-entry");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages: ["npm:pi-open-tui"] }), "utf8");
	const result = ensureRegistered(ourPkg, { dir });
	assert.equal(result.ok, true);
	assert.equal(result.changed, true);
});

it("环境里只设了 PI_CODING_AGENT_DIR 时，写的是 ~/.lyu/agent 不是 pi 的（用假 HOME）", () => {
	const oldHome = process.env.HOME;
	process.env.HOME = cleanHome;
	try {
		const env = { PI_CODING_AGENT_DIR: join(cleanHome, "pi-agent") };
		const result = ensureRegistered(ourPkg, { env });
		assert.equal(result.ok, true);
		assert.ok(existsSync(join(cleanHome, ".lyu", "agent", "settings.json")), "应写到 ~/.lyu/agent");
		assert.ok(!existsSync(join(cleanHome, "pi-agent", "settings.json")), "不该碰 pi 的目录");
	} finally {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		rmSync(join(cleanHome, ".lyu"), { recursive: true, force: true });
	}
});

rmSync(root, { recursive: true, force: true });

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ 扩展包注册全部通过");
