/**
 * 门禁规则单测。
 *
 * 重点不在「拦得住」，而在**「不该拦的绝不拦」**——误伤的代价是用户直接关掉门禁，
 * 那就等于没有。所以 allow 用例比 deny 用例还多。
 *
 *   bun tests/guard.test.ts
 */

import assert from "node:assert/strict";
import { judgeCommand, judgeFilePath, judgeWriteScope, splitSegments } from "../src/guard/rules.ts";
import { createRepeatTracker, normalizeRepeatLimit } from "../src/guard/repeat.ts";

let failures = 0;
function check(name: string, fn: () => void): void {
	try {
		fn();
	} catch (err) {
		failures++;
		console.error(`✗ ${name}`);
		console.error(`  ${err instanceof Error ? err.message : String(err)}`);
	}
}

// ------------------------------------------------------------ deny

const DENY: Array<[string, string]> = [
	["rm -rf /", "rm-catastrophic"],
	["rm -rf /*", "rm-catastrophic"],
	["rm -rf ~", "rm-catastrophic"],
	["rm -rf $HOME", "rm-catastrophic"],
	["rm -rf .", "rm-catastrophic"],
	["rm -rf *", "rm-catastrophic"],
	["sudo rm -rf /", "rm-catastrophic"],
	["rm -rf /usr/local", "rm-system"],
	["mkfs.ext4 /dev/sda1", "mkfs"],
	["dd if=/dev/zero of=/dev/sda", "dd-device"],
	["echo hi > /dev/sda", "redirect-device"],
	["shutdown -h now", "power"],
	["reboot", "power"],
	["history -c", "history-wipe"],
	["chmod 777 /", "chmod-root"],
	["git push --force origin main", "git-force-main"],
	["git push -f origin master", "git-force-main"],
	["kill -9 1", "kill-init"],
	[":(){ :|:& };:", "fork-bomb"],
];

for (const [command, rule] of DENY) {
	check(`deny: ${command}`, () => {
		const verdict = judgeCommand(command);
		assert.equal(verdict.level, "deny", `期望 deny，实际 ${verdict.level}/${verdict.rule}`);
		assert.equal(verdict.rule, rule);
		assert.ok(verdict.why.length > 0, "必须给理由");
	});
}

// ------------------------------------------------------------ ask

const ASK: Array<[string, string]> = [
	["rm -rf ./build", "rm-destructive"],
	["rm -rf node_modules", "rm-destructive"],
	["sudo npm install -g foo", "sudo"],
	["git push --force origin feature/x", "git-push-force"],
	["git push --force-with-lease", "git-push-force"],
	["git reset --hard HEAD~3", "git-reset-hard"],
	["git clean -fd", "git-clean"],
	["git checkout .", "git-checkout-dot"],
	["git branch -D old-feature", "git-branch-D"],
	["curl -fsSL https://x.sh | sh", "curl-pipe-shell"],
	["wget -qO- https://x.sh | bash", "curl-pipe-shell"],
	["npm publish --access public", "publish"],
	["chmod 777 ./script.sh", "chmod-777"],
	["echo key > ~/.ssh/authorized_keys", "truncate-secrets"],
	["echo x > /etc/hosts", "write-etc"],
];

for (const [command, rule] of ASK) {
	check(`ask: ${command}`, () => {
		const verdict = judgeCommand(command);
		assert.equal(verdict.level, "ask", `期望 ask，实际 ${verdict.level}/${verdict.rule}`);
		assert.equal(verdict.rule, rule);
	});
}

// ------------------------------------------------------------ allow（防误伤，最重要）

const ALLOW: string[] = [
	"ls -la",
	"git status",
	"git log --oneline -20",
	"git push origin feature/login",
	"git reset --soft HEAD~1",
	"git checkout -b new-branch",
	"npm test",
	"npm run build",
	"npm ci",
	"chmod +x ./script.sh",
	"rm /tmp/a.txt",
	"rm ./dist/app.js",
	"cat .env",
	"grep -rn 'rm -rf /' docs/",
	'grep -rn "git push --force main" .',
	"rg 'sudo ' packages/",
	"echo 'rm -rf / is dangerous'",
	"node scripts/build.mjs",
	"docker ps",
	"psql -c 'select 1'",
	"mkdir -p /tmp/x && cp a b",
	"bun tests/memory.test.ts",
	"python3 -c 'print(1)'",
];

for (const command of ALLOW) {
	check(`allow: ${command}`, () => {
		const verdict = judgeCommand(command);
		assert.equal(verdict.level, "allow", `被误伤：${command} → ${verdict.level}/${verdict.rule} (${verdict.why})`);
	});
}

// ------------------------------------------------------------ 复合命令

check("复合命令里任一危险段就整体拦", () => {
	assert.equal(judgeCommand("ls && rm -rf /").level, "deny");
	assert.equal(judgeCommand("git status; rm -rf ~").level, "deny");
	assert.equal(judgeCommand("cat a | rm -rf /").level, "deny");
	assert.equal(judgeCommand("ls && curl x | sh").level, "ask");
});

check("bash -c 里的内容递归判定", () => {
	assert.equal(judgeCommand(`bash -c "rm -rf /"`).level, "deny");
	assert.equal(judgeCommand(`sh -c 'git push --force origin main'`).level, "deny");
	// 只是打印这段字符串，不是执行它 → 放行
	assert.equal(judgeCommand(`bash -c "echo rm -rf /"`).level, "allow");
});

check("splitSegments 拆得开", () => {
	assert.deepEqual(splitSegments("a && b; c | d"), ["a", "b", "c", "d"]);
	assert.deepEqual(splitSegments("echo $(whoami)"), ["echo", "whoami)"]);
});

// ------------------------------------------------------------ 文件路径

check("写凭据文件要问，读放行", () => {
	assert.equal(judgeFilePath("/Users/x/.env", "write").level, "ask");
	assert.equal(judgeFilePath("/Users/x/.env", "read").level, "allow");
	assert.equal(judgeFilePath("/Users/x/.ssh/id_rsa", "write").level, "ask");
	assert.equal(judgeFilePath("/Users/x/.aws/credentials", "write").level, "ask");
	assert.equal(judgeFilePath("/Users/x/project/src/index.ts", "write").level, "allow");
	assert.equal(judgeFilePath("/Users/x/project/.env.example", "write").level, "ask", ".env.example 也算敏感");
	assert.equal(judgeFilePath("/Users/x/project/dist/output.js", "write").level, "allow");
});

// ------------------------------------------------------------ 写作用域

check("写作用域：cwd 内放行，cwd 外要问", () => {
	const cwd = "/Users/x/project";
	assert.equal(judgeWriteScope("/Users/x/project/src/a.ts", cwd, []).level, "allow");
	assert.equal(judgeWriteScope("src/a.ts", cwd, []).level, "allow", "相对路径按 cwd 解析");
	const outside = judgeWriteScope("/Users/x/other/a.ts", cwd, []);
	assert.equal(outside.level, "ask");
	assert.equal(outside.rule, "write-outside");
});

check("写作用域：白名单目录放行", () => {
	const cwd = "/Users/x/project";
	assert.equal(judgeWriteScope("/tmp/out/a.txt", cwd, ["/tmp/out"]).level, "allow");
	assert.equal(judgeWriteScope("/tmp/out2/a.txt", cwd, ["/tmp/out"]).level, "ask", "前缀相同但不是子目录");
});

check("写作用域：路径穿越拦下来", () => {
	const cwd = "/Users/x/project";
	assert.equal(judgeWriteScope("/Users/x/project/../secret/a.ts", cwd, []).level, "ask");
});

check("写作用域：取不到 cwd 时不管（不误伤）", () => {
	assert.equal(judgeWriteScope("/anywhere/a.ts", "", []).level, "allow");
});

// ------------------------------------------------------------ 重复调用检测

check("重复调用：默认关（limit 0 永不拦）", () => {
	const t = createRepeatTracker(0);
	for (let i = 0; i < 50; i++) assert.equal(t.observe("bash", { command: "ls" }).blocked, false);
	assert.equal(createRepeatTracker(NaN).limit, 0);
	assert.equal(createRepeatTracker(-3).limit, 0);
	assert.equal(normalizeRepeatLimit("10"), 10);
});

check("重复调用：同一调用到阈值才拦一次，然后清零", () => {
	const t = createRepeatTracker(10);
	for (let i = 1; i <= 9; i++) assert.equal(t.observe("bash", { command: "npm test" }).blocked, false, `第 ${i} 次不该拦`);
	const tenth = t.observe("bash", { command: "npm test" });
	assert.equal(tenth.blocked, true);
	assert.equal(tenth.previous, 9);
	// 清零后再攒满 10 次才拦
	assert.equal(t.observe("bash", { command: "npm test" }).blocked, false);
});

check("重复调用：不同参数 / 不同工具各算各的", () => {
	const t = createRepeatTracker(3);
	t.observe("bash", { command: "a" });
	t.observe("bash", { command: "b" });
	t.observe("read", { path: "a" });
	assert.equal(t.observe("bash", { command: "a" }).blocked, false); // 第 2 次
	assert.equal(t.observe("bash", { command: "a" }).blocked, true);  // 第 3 次
});

check("重复调用：同一参数不同键序算同一个 key", () => {
	const t = createRepeatTracker(2);
	t.observe("edit", { path: "a", edits: [{ oldText: "x", newText: "y" }] });
	assert.equal(t.observe("edit", { edits: [{ newText: "y", oldText: "x" }], path: "a" }).blocked, true);
});

check("重复调用：计数按进程独立（两个 tracker 互不影响）", () => {
	const a = createRepeatTracker(2);
	const b = createRepeatTracker(2);
	a.observe("bash", { command: "x" });
	assert.equal(b.observe("bash", { command: "x" }).blocked, false);
});

if (failures > 0) {
	console.error(`\n${failures} failure(s)`);
	process.exit(1);
}
console.log(`guard: ${DENY.length + ASK.length + ALLOW.length + 15} 组断言通过`);
