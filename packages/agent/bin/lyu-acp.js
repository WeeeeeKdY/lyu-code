#!/usr/bin/env node
/**
 * `lyu acp` —— 给支持 Agent Client Protocol 的编辑器（Zed 等）用的 stdio 入口。
 *
 * 传输：stdin/stdout 上的 NDJSON JSON-RPC（ACP v1），用官方 SDK 的
 * `agent()` + `ndJsonStream()`；调度在 SessionRuntime（和 `lyu serve` 共用）。
 *
 * 额外参数会原样转给引擎：
 *   lyu acp --model gpt-6.2-sol
 */

import { Readable, Writable } from "node:stream";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { SessionRuntime } from "./runtime/session-runtime.js";
import { createAcpAgent } from "./runtime/acp-agent.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = createRequire(import.meta.url)("../package.json");

const runtime = new SessionRuntime({
	entry: process.env.LYU_ACP_ENGINE || join(here, "lyu.js"),
	baseArgs: process.argv.slice(2),
});

const { app, attach } = createAcpAgent({ runtime, version: pkg.version });
const stream = ndJsonStream(
	Writable.toWeb(process.stdout),
	Readable.toWeb(process.stdin),
);

const connection = app.connect(stream);
attach(connection);

connection.closed.then(() => runtime.dispose());
