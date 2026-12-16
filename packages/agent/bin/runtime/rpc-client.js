/**
 * 引擎 RPC 客户端：把 `lyu --mode rpc` 子进程包成「发命令 / 收事件」的接口。
 *
 * 协议（引擎 docs/rpc.md）：
 *   stdin  命令   {"id":"req-1","type":"prompt","message":"..."}
 *   stdout 响应   {"id":"req-1","type":"response","command":"prompt","success":true,"data":{...}}
 *   stdout 事件   {"type":"message_update", ...}（没有 command 字段）
 *
 * 两条硬规矩，来自文档：
 *   1. **只按 LF 切记录**。不能用 readline —— 它还会在 U+2028/U+2029 上切，
 *      而这两个字符在 JSON 字符串里是合法的。
 *   2. **stdout 必须一直读**。不读会把引擎卡住（它遵守 stdout 背压）。
 *      stderr 是日志，单独转出来，不参与协议。
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";

/** 只按 \n 切；顺手吃掉 CRLF 里的 \r。 */
function createLineSplitter(onLine) {
	let buffer = "";
	return {
		push(chunk) {
			buffer += chunk;
			for (;;) {
				const index = buffer.indexOf("\n");
				if (index < 0) break;
				let line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line.trim()) onLine(line);
			}
		},
		flush() {
			if (buffer.trim()) onLine(buffer);
			buffer = "";
		},
	};
}

export class RpcClient extends EventEmitter {
	/**
	 * @param {object} options
	 * @param {string} options.entry 引擎入口脚本路径（`bin/lyu.js`）
	 * @param {string[]} [options.args] 附加给引擎的参数（`--model` / `--session` …）
	 * @param {string} [options.cwd]
	 * @param {Record<string,string>} [options.env]
	 */
	constructor({ entry, args = [], cwd, env }) {
		super();
		this.nextId = 1;
		this.pending = new Map();
		this.closed = false;

		this.child = spawn(process.execPath, [entry, "--mode", "rpc", ...args], {
			cwd: cwd ?? process.cwd(),
			env: { ...process.env, ...env },
			stdio: ["pipe", "pipe", "pipe"],
		});

		this.splitter = createLineSplitter((line) => this.#handleRecord(line));

		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk) => this.splitter.push(chunk));
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk) => this.emit("stderr", chunk));

		this.child.on("error", (error) => this.#failAll(error));
		this.child.on("exit", (code, signal) => {
			this.splitter.flush();
			this.closed = true;
			this.#failAll(new Error(`引擎退出（code=${code}${signal ? ` signal=${signal}` : ""}）`));
			this.emit("exit", { code, signal });
		});
	}

	#handleRecord(line) {
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			// 不符合协议的输出不能当事件乱发，但要让人知道
			this.emit("unparsed", line);
			return;
		}

		if (record.type === "response" && record.id !== undefined) {
			const entry = this.pending.get(record.id);
			if (!entry) return; // 已经超时/取消
			this.pending.delete(record.id);
			if (record.success) entry.resolve(record.data);
			else entry.reject(new Error(record.error ?? `命令 ${record.command ?? "?"} 失败`));
			return;
		}

		this.emit("event", record);
	}

	#failAll(error) {
		for (const [, entry] of this.pending) entry.reject(error);
		this.pending.clear();
	}

	/** 发一条命令，等它的 response。 */
	request(type, payload = {}) {
		if (this.closed) return Promise.reject(new Error("引擎已退出"));
		const id = `lyu-${this.nextId++}`;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.child.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`);
		});
	}

	/** 不等响应地发一条命令（用于 abort 这种不需要结果的）。 */
	notify(type, payload = {}) {
		if (this.closed) return;
		this.child.stdin.write(`${JSON.stringify({ type, ...payload })}\n`);
	}

	close() {
		if (this.closed) return;
		this.child.stdin.end();
		this.child.kill("SIGTERM");
	}
}
