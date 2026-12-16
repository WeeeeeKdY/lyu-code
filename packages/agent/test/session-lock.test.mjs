/**
 * 会话占用声明（session-lock.js）单测：不启引擎，只测文件层的判定。
 *
 *   node test/session-lock.test.mjs
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	activeLock,
	claimSessionLock,
	isProcessAlive,
	lockPath,
	readLock,
	releaseSessionLock,
} from "../bin/runtime/session-lock.js";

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

const dir = mkdtempSync(join(tmpdir(), "lyu-session-lock-"));
const sessionFile = join(dir, "2026-12-16T00-00-00-000Z_abc.jsonl");
writeFileSync(sessionFile, '{"type":"session","id":"abc"}\n');

try {
	it("没锁时 activeLock 是 null", () => {
		assert.equal(activeLock(sessionFile), null);
		assert.equal(readLock(sessionFile), null);
	});

	it("自己抢到锁 → 写 pid；activeLock 认得出来", () => {
		const claimed = claimSessionLock(sessionFile, { sessionId: "abc" });
		assert.equal(claimed.ok, true);
		assert.equal(existsSync(lockPath(sessionFile)), true);
		const lock = activeLock(sessionFile);
		assert.equal(lock.pid, process.pid);
		assert.equal(lock.sessionId, "abc");
		assert.equal(isProcessAlive(process.pid), true);
	});

	it("同一个进程再抢一次不报错（幂等）", () => {
		assert.equal(claimSessionLock(sessionFile).ok, true);
	});

	it("别的活者进程占着 → 抢不到，返回 owner", () => {
		releaseSessionLock(sessionFile);
		// pid 1 是活的，而且不是我们
		writeFileSync(lockPath(sessionFile), JSON.stringify({ pid: 1, startedAt: "2026-12-16T00:00:00.000Z" }));
		const claimed = claimSessionLock(sessionFile);
		assert.equal(claimed.ok, false);
		assert.equal(claimed.owner.pid, 1);
		assert.equal(readFileSync(lockPath(sessionFile), "utf-8").includes('"pid":1'), true);
	});

	it("allowPids 里列出的持有者（自己起的引擎子进程）也算自己的", () => {
		releaseSessionLock(sessionFile);
		writeFileSync(lockPath(sessionFile), JSON.stringify({ pid: 1 }));
		const denied = claimSessionLock(sessionFile);
		assert.equal(denied.ok, false, "不在 allowPids 里 → 还是被挡");
		const allowed = claimSessionLock(sessionFile, {}, { allowPids: [1] });
		assert.equal(allowed.ok, true, "在自己起的引擎 pid 里 → 放行");
		rmSync(lockPath(sessionFile), { force: true });
	});

	it("持有者的 pid 已经死了 → 陈旧锁，直接接管", () => {
		// 999999 在系统 pid 上限内但几乎不可能存在
		writeFileSync(lockPath(sessionFile), JSON.stringify({ pid: 999999 }));
		assert.equal(activeLock(sessionFile), null);
		const claimed = claimSessionLock(sessionFile);
		assert.equal(claimed.ok, true);
		assert.equal(activeLock(sessionFile).pid, process.pid);
	});

	it("坏锁文件（不是 JSON）当成没锁", () => {
		writeFileSync(lockPath(sessionFile), "not json");
		assert.equal(readLock(sessionFile), null);
		assert.equal(activeLock(sessionFile), null);
		assert.equal(claimSessionLock(sessionFile).ok, true);
	});

	it("释放只删自己那份", () => {
		releaseSessionLock(sessionFile);
		writeFileSync(lockPath(sessionFile), JSON.stringify({ pid: 1 }));
		assert.equal(releaseSessionLock(sessionFile), false, "别人的锁不该被删");
		assert.equal(existsSync(lockPath(sessionFile)), true);
		rmSync(lockPath(sessionFile), { force: true });
	});

	it("没有 sessionFile（临时会话）时不做事", () => {
		assert.equal(claimSessionLock(undefined).ok, true);
		assert.equal(releaseSessionLock(undefined), false);
	});
} finally {
	rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
	console.error(`\n❌ ${failed} 条没过`);
	process.exit(1);
}
console.log("\n✅ session-lock 全部通过");
