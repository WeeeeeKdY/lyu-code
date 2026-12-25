# Lyu

<p align="center">
  <strong>中文</strong> | <a href="README.en.md">English</a>
</p>

> **自带引擎、支持标准协议接入、具备长期记忆与可视化工作流的 Coding Agent。**
> 装完只有一个 `lyu` 命令，配置独立在 `~/.lyu/agent` 与 `.lyu/`，不碰上游 `~/.pi`。

```
Lyu = pi 1.10.0 引擎（vendored）+ 12 个随包扩展 + Workflow 编排 + ACP / serve 传输层
```

## 为什么不是薄壳

早先的版本只做一件事：`import { main } from "pi"`，然后 `main(argv)`。这样有三个问题，
每一个都会让「这是另一个产品」这句话不成立：

- 用户还得先装全局 `pi`，装哪个版本由用户决定 —— 我们说的「基于 1.10.0」是假的
- 上游一改 API，壳就碎；上游一升级，行为就变
- 我们的扩展要单独 `npm install`，还要手工链到 `~/.pi/agent/extensions/`

现在把 dist 直接 vendor 进包（`scripts/vendor.mjs` 按补丁表打品牌与修复补丁）、把扩展做成包的依赖、
把传输层（`lyu acp` / `lyu serve`）写进包，这三件事一起消失。

---

## 核心特性

- **独立 Vendored 引擎**：内置完整 `pi 1.10.0` 官方引擎与全套随包扩展，版本锁定、零外部全局依赖。
- **统一协议适配层（`lyu acp` + `lyu serve`）**：
  - 支持 **ACP（Agent Client Protocol）**（stdio JSON-RPC & HTTP/WebSocket `/acp`），可直接接入 Zed 及任意支持 ACP 的第三方 UI / IDE；
  - 支持 **`lyu serve`** 常驻服务模式（配合 `serve.json` 自动发现），支持 `session/list`、`load`、`resume`、`set_title`、`delete` 与异步信件。
- **跨 Session 协作与并发安全**：内置 `list_sessions` / `read_session` / `ask_session` 跨会话联动工具，配合**会话级单写者锁**，杜绝多端并发写冲突。
- **本地混合 RAG 长期记忆**：零外部数据库、零 Observer LLM 费用；基于 `records.jsonl + vectors.f32`、本地 ONNX 模型（默认 `bge-small-zh-v1.5`，**嵌入模型/精度/池化可配置**：改 `<agentDir>/memory.json` 即可，换模型自动重建向量）+ 纯 JS **BM25 + RRF** 双路混合检索，支持结论取代（`supersede`）、**冷热归档 + 活跃集上限**（`maxActive` 兜底，默认 2000 条）与**读盘缓存**（按文件签名失效），并以尾插 `message` 注入保护 KV Prefix Cache。
- **可视化 Workflow 编排引擎**：支持模板化多节点流水线、**Agent 之间回边协商**（带 `globalMaxLoops` 死循环熔断）、并发限流排队、节点实时状态透出与轻量人工介入（HITL）。
- **权限与安全沙箱**：内置审批桥（可穿透到 ACP / HTTP 客户端）、写作用域白名单与会话级授权 `allow_always`。
- **工程可靠性加固**：支持流式 OpenUI 渲染（`render_ui`）、Session Trace 追踪，以及 **Token 兜底估算器**（防止第三方 Relay 返回 `0 usage` 导致自动压缩静默失效）。

---

## 整体架构

```text
                    ┌── TUI ───────────────▶ lyu (交互终端)
                    ├── stdio JSON-RPC ────▶ lyu acp (Zed / ACP 客户端)
                    └── HTTP / SSE / WS ───▶ lyu serve (/acp + serve.json)
                                   │
                                   ▼
                 ┌──────────────────────────────────┐
                 │  Lyu Engine (Vendored pi 1.10.0) │
                 │  Agent Loop · 单写者锁 · Trace   │
                 └─────────────────┬────────────────┘
                                   │
        ┌──────────────┬───────────┴──────────┬──────────────┐
        ▼              ▼                      ▼              ▼
  Memory 系统     Workflow 引擎          权限沙箱 & 审批   跨 Session 协作
 (BM25+向量RRF    (支持回边+并发队列      (白名单 + 审批桥   (list/read/ask
  +冷热归档)       +globalMaxLoops)       +allow_always)    _session)
```

### 目录结构

```
lyu-code/
├── packages/
│   ├── agent/                  # 引擎包：lyu-code
│   │   ├── bin/lyu.js          # 启动器：注册扩展包 → 交给 dist/bundle/cli.js
│   │   ├── bin/lyu-acp.js      # ACP 传输层（stdio JSON-RPC，以及 /acp）
│   │   ├── bin/lyu-serve.js    # HTTP / SSE 常驻服务（+ ACP over HTTP/WS）
│   │   ├── bin/lyu-init.js     # lyu-init：交互向导（models.json + 选装扩展 + AGENTS.md）
│   │   ├── bin/runtime/        # SessionRuntime（单写者队列 + 标准事件流）、会话锁与存储
│   │   ├── dist/               # vendored 的 pi 1.10.0 dist（约 22M，随包发布）
│   │   ├── scripts/vendor.mjs  # 拉 dist + 按补丁表打补丁（品牌、修复）
│   │   └── docs/               # 引擎文档（随包发）
│   ├── extensions-pi/          # 扩展包：lyu-extensions（12 个扩展 + src + tests）
│   └── extensions/
│       ├── workflow/           # 可视化 Workflow 编排（服务 + 手写单文件前端）
│       └── wf-agent-guard/     # workflow 节点子进程里的工具守卫
├── tools/lyu-eval/             # trace 查看 / 对比 + 评测脚本（零依赖）
├── docs/                       # 传输层与设计文档
├── install.sh
└── package.json                # 入口壳：scripts 转发到 packages/agent
```

没有 workspace、也没有根 `node_modules`：两个包各自 `npm install` 互不干涉（原因见下）。
根 `package.json` 只转发 `npm run lyu` / `init` / `vendor` / `setup`。

### 为什么是两个包

引擎运行时依赖 `@earendil-works/pi-agent-core`、`pi-ai`、`pi-tui`、`typebox`，而扩展侧被要求把这几个
写成 `peerDependencies: "*"`（引擎的扩展加载器看到 `dependencies` 里有它们会警告：装出重复副本会绕过
加载器、产生两份运行时模块）。一个 `package.json` 同时扮这两个角色必然冲突，所以拆开。

拆开不会造成双实例：引擎在扩展加载器里用 jiti alias 把那 4 个包和 `typebox` 全部指向自己的实例，
扩展包里就算有副本也轮不到加载。

### 品牌只有一个来源

`piConfig.name` 是 `"lyu"`，命令名、终端标题、横幅、配置目录全从它派生。`bin` 里没有 `pi`，
装完也不会有 `pi` 命令。横幅那行不是 `APP_NAME` 拼的（上游写死了 `P`+`i`），所以 `vendor.mjs`
用补丁表把它改成从 `APP_NAME` 派生：

- `APP_NAME = "pi"` 时结果与上游逐字节一致，`"lyu"` 时是 `Lyu` —— **没有硬编品牌名**
- 补丁命中 0 次就**中止**，不静默放过；打完对每个改过的文件跑 `node --check`
- 每个补丁带 `only:` 限定目标文件（不限定的话，注 import 会命中几十个文件，其中本来就
  import 了 `APP_NAME` 的会直接变重复声明）

---

## 快速开始

### 1. 安装（源码安装）

```bash
git clone https://github.com/WeeeeeKdY/lyu-code.git
cd lyu-code/packages/agent

npm install
npm install -g .        # 或 npm link
```

> `dist/`（vendored 的 pi 引擎，约 22M）**不入库**，是 `npm run vendor` 从上游发行版
> 生成 + 打品牌补丁的；上面的 `npm install` 会通过 `prepare` 顺带跑一遍。
> 如果你是 clone 完**直接** `npm install -g .`（软链装法不跑 prepare），会缺 dist ——
> 那时跑一次 `npm run vendor` 就行（缺 dist 时命令行也会这么提示）。

验证安装：

```bash
lyu --version
```

### 2. 配置模型

最简单的方式是运行交互式向导：接一个模型端点写 `models.json`，**选装扩展**（记忆 / 守卫 / 统计 / skill 开关…）写进 `settings.json`，再建 `AGENTS.md`：

```bash
lyu-init
```

扩展默认只勾「装了就工作」的 7 个；magpie / codegraph / render-ui / plannotator-auto / trace-recorder 要另装东西才成立，默认不选。想改随时重跑 `lyu-init`，或直接改 `~/.lyu/agent/settings.json` 里那条 `packages`（`extensions` 数组就是加载清单）。

或通过环境变量 / TUI 内 `/login` 登录：

```bash
OPENAI_API_KEY=sk-... lyu
ANTHROPIC_API_KEY=... lyu
```

如需接入 Ollama / vLLM / 任意 OpenAI 或 Anthropic 兼容端点，直接编辑 `~/.lyu/agent/models.json`（`apiKey` 支持 `$VAR` / `${VAR}` 插值与 `!command` 动态执行）：

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [{ "id": "qwen2.5-coder:7b" }]
    }
  }
}
```

---

## 常用命令

### 终端交互与脚本模式
```bash
lyu                          # 启动交互 TUI
lyu "看看这个项目的架构"       # 带初始 prompt 启动 TUI
lyu -p "只回答 ok"            # Headless 模式（跑完即退，适合脚本调用）
lyu -c                       # 继续当前目录最近的会话
lyu -r                       # 选择历史会话继续
lyu --list-models            # 查看可用模型列表
lyu --model sonnet           # 指定模型（支持模糊匹配、provider/id、:thinking 后缀）
```

### 协议适配与服务模式
```bash
lyu acp                      # 以 ACP (stdio JSON-RPC) 模式运行，供 Zed 等客户端接入
lyu serve                    # 启动本地 HTTP / SSE / WebSocket (/acp) 常驻服务
```

---

## 随包扩展

引擎只提供 agent loop 与工具协议；**产品能力都在随包扩展里**（`packages/extensions-pi/`，装完就有）：

| 扩展 | 做什么 | 命令 / 工具 |
|---|---|---|
| `guard` | 危险操作门禁 + 审计 + 写作用域 + 重复调用检测 | `/guard` |
| `memory` | 本地长期记忆：向量 + BM25 混合检索，跨会话注入 | `/memory`、`remember`、`recall` |
| `sessions` | 跨会话协作：列会话 / 读历史 / 互发消息 | `/sessions`、`list_sessions`、`read_session`、`ask_session`、`send_session_message` |
| `subagent` | 把独立任务外包给另一个引擎进程，只回收结论 | `/subagent`、`spawn_subagent` |
| `skills-policy` | 按项目 / 全局开关 skill（可视面板） | `/skills` |
| `stats` | 成本与用量统计 + 日预算提醒 | `/stats` |
| `todo` | 让 agent 把计划写出来，每轮看得到进度 | `todo` |
| `trace-recorder` | 一个 session 一条 trace，可上传 | `/trace` |
| `render-ui` | 把「界面」当一等输出（OpenUI Lang → 前端渲染） | `render_ui` |
| `plannotator-auto` | 本轮方案自动推给批注 UI | — |
| `codegraph` | 自动喂代码图上下文 | — |
| `magpie` | 把本机 magpie 网关上的模型注册给引擎 | `magpie` |

每个扩展的命令、配置文件和环境变量（`guard.json` / `memory.json` / `skills.json` …）见
**[`packages/extensions-pi/README.md`](packages/extensions-pi/README.md)**。

### Workflow 编排（`packages/extensions/workflow/`）

```bash
# 在会话里
/workflow                    # 打开可视化编排器（默认 http://127.0.0.1:18789）
```

- 画布上把 **Input / Agent / If / For / Output** 连成流水线；支持**回边**（agent 之间来回协商，
  `globalMaxLoops` 兜死循环）、并发队列与节点级实时输出
- 每个 Agent 节点是一个**独立子进程**（`--print --no-session --no-extensions`，只带工具守卫
  `wf-agent-guard`），结果可复现
- 节点可配：`model` / **`fallbackModels`（主模型失败按序换下一个重跑）** / `systemPrompt` /
  `tools`（白名单）/ `disabledTools`（黑名单）/ `extensions` / `mcpConfig` /
  `allowSubagent` + `subagentModel`
- 人工介入（HITL）：节点里的 `ask_user` 工具把问题抛回页面（`/api/ask`），人答完继续跑
- 端口：`LYU_WORKFLOW_PORT`（或 `WORKFLOW_PORT`），服务发现写在 `<agentDir>/workflow-server.json`；
  模型下拉走 `/api/models`（按本机凭据动态给）

---

## Trace 与评测

每跑完一个会话都会留一条 **trace** 在 `<agentDir>/traces/<YYYY-MM-DD>/<sessionId>/`：

| 文件 | 内容 |
|---|---|
| `session.jsonl` | 会话文件原样副本（含工具参数与输出） |
| `trace.json` | manifest + 步骤索引：`usage`、`modelMs`/`toolMs`/`wallMs`、`byTool`、`steps[]`（`kind`/`at`/`durationMs`/`tool`/`isError`/`stopReason`/`chars`） |

### 查看：本地 trace 服务（`tools/lyu-eval/`，无依赖）

```bash
node tools/lyu-eval/trace-server.mjs --port 4173 --token <token>
```

- 浏览器开 `http://127.0.0.1:4173/?token=<token>`（token 带一次会记进 localStorage，之后不用再贴）
- 页面：左侧 trace 列表（5 秒轮询，新 trace 落盘即出现在列表里）+ 右侧时间线（assistant / tool / result，每步耗时与字符数，可展开）
- 顶部「对比 A/B」：两条 trace 按步对齐，第一处分叉（kind/tool 不同或一侧报错）标红
- 接口：`GET /api/traces`、`GET /api/traces/:id`、`POST /trace`（上传）、`GET /api/health`
- 鉴权：直连 loopback 免 token；经反代 / `tailscale serve` 过来的请求要 `?token=` 或 `Authorization: Bearer`（`--allow-tailnet` 可认 Tailscale 身份）

外网访问（私有，不用买域名）：

```bash
tailscale serve --bg 4173        # → https://<host>.<tailnet>.ts.net/?token=<token>
```

自动上传（可选）：

```bash
export LYU_TRACE_ENDPOINT=http://127.0.0.1:4173/trace
export LYU_TRACE_TOKEN=<token>
```

会话里 `/trace upload` 可手动补发；不设 endpoint 就只落本地。

### 静态报告与评测

```bash
node tools/lyu-eval/trace-view.mjs --root ~/.lyu/agent/traces --out trace-report.html
node tools/lyu-eval/run.mjs                              # 跑 cases/*.json（--model 对比模型）
```

细节见 `tools/lyu-eval/README.md`。

---

## 配置目录结构

### 用户级（`~/.lyu/agent`，可通过 `LYU_CODING_AGENT_DIR` 覆盖）

| 文件 / 目录 | 说明 |
|---|---|
| `settings.json` | 偏好设置、资源路径与随包扩展注册 |
| `models.json` | 自定义 Provider、兼容端点与模型覆盖 |
| `auth.json` | `/login` 生成的 OAuth 登录凭据 |
| `mcp.json` | 全局 MCP Server 配置 |
| `keybindings.json` | 终端快捷键自定义 |
| `AGENTS.md` | 跨项目生效的全局指令 |
| `memory/` | 本地长期记忆库（`records.jsonl`、`vectors.f32`、`archive.jsonl`、`meta.json`） |
| `memory.json` | **记忆嵌入模型配置**（`embedModel` / `embedDtype` / `embedPooling`；`"off"` = 只跑关键词） |
| `guard.json` | 门禁配置（`allow` 豁免规则、`allowWrite` 写白名单、`repeatLimit` 重复调用检测阈值） |
| `skills.json` | 全局禁用的 skill（`disabled[]`；与 `<cwd>/.lyu/skills.json` 取并集） |
| `stats.json` | 成本用量统计（按天落盘，`/stats` 读它） |
| `traces/` | Session trace（`<日期>/<sessionId>/{session.jsonl,trace.json}`） |
| `guard-audit.jsonl` | 门禁审计日志 |
| `workflow-server.json` | Workflow 服务的端口/地址指针 |
| `serve.json` | `lyu serve` 运行时写入的服务发现指针 |
| `extensions/` `skills/` `prompts/` `themes/` | 用户级扩展、技能、提示模板与主题 |

### 项目级（`<工作目录>/.lyu`，首次加载需信任或加 `--approve`）

| 文件 / 目录 | 说明 |
|---|---|
| `settings.json` / `mcp.json` | 项目级设置与 MCP Server |
| `SYSTEM.md` / `APPEND_SYSTEM.md` | 替换或追加 System Prompt |
| `extensions/` `skills/` `prompts/` `themes/` | 项目级自定义资源 |

> 项目根目录的 `AGENTS.md` / `CLAUDE.md` 也会自动加载（可用 `--no-context-files` 关闭）。

---

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `LYU_CODING_AGENT_DIR` | `~/.lyu/agent` | 配置目录（`PI_CODING_AGENT_DIR` 也认） |
| `LYU_GUARD_MODE` | `ask` | 门禁模式：`off` / `audit` / `ask` / `strict` |
| `LYU_GUARD_FAIL` | 放行 | `closed` = 门禁自身出错时改为拒 |
| `LYU_GUARD_WRITE_SCOPE` | `any` | `cwd` = 写只允许落在会话目录 + `allowWrite` |
| `LYU_MEMORY_MODE` | — | `off` 关掉整个记忆扩展（子代理会带） |
| `LYU_MEMORY_INJECT` | `brief` | 注入档位 `brief` / `full` / `off` |
| `LYU_MEMORY_MODEL` | `Xenova/bge-small-zh-v1.5` | 嵌入模型（覆盖 `memory.json`） |
| `LYU_MEMORY_MODEL_DTYPE` / `_POOLING` | `q8` / `cls` | onnx 精度 / 池化方式 |
| `LYU_MEMORY_ARCHIVE` | 开 | `0` = 关掉自动冷热归档 |
| `LYU_MEMORY_OFFLINE` | — | `1` = 禁联网下载模型 |
| `LYU_TRACE_ENDPOINT` / `LYU_TRACE_TOKEN` | — | 设了就把 trace 自动上传到 trace 服务 |
| `LYU_WORKFLOW_PORT` | `18789` | Workflow 服务端口 |
| `LYU_DAILY_BUDGET` | — | 当日花费（美元）超了提醒一次（只提醒，不熔断） |
| `LYU_SERVE_PORT` / `LYU_SERVE_HOST` | `8790` / `127.0.0.1` | `lyu serve` 监听地址 |

表里的变量以 `LYU_` 前缀为准（`LUX_` / `PI_` 前缀的同名变量也认——这些扩展同时以 `pi-*` 包
发到 npm 给上游 pi 用），多个都设时优先级 `LUX_` > `LYU_` > `PI_`。

（扩展相关的完整清单见 [`packages/extensions-pi/README.md`](packages/extensions-pi/README.md)；
引擎层的见 `packages/agent/docs/environment-variables.md`。）

---

## 开发与测试

```bash
# 引擎层（vendored pi + acp / serve 传输层）
cd packages/agent && npm test

# 随包扩展（单测，不碰引擎、不拉模型）
cd packages/extensions-pi && for f in tests/*.test.ts; do bun "$f"; done

# Workflow 编排（e2e，假 agent，不需要真模型）
cd packages/extensions/workflow && npx tsc -p tsconfig.json && npm test
```

- `packages/agent` 的引擎是 **vendored**（`scripts/vendor.mjs` 按补丁表从上游发行版生成
  `dist/`）—— **不要直接改 `packages/agent/dist`**，会被 vendor 覆盖；要改就加补丁条目。
- 改完跑一次 `npm run brand-check`（检查有没有漏掉的品牌替换）。
- 前后端改动要分别编译：`extensions/workflow` 的 `frontend/dist/index.html` 是手写单文件，
  `src/` 用 `tsc -p tsconfig.json` 编到 `dist/`。

---

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/lyu-acp-and-serve.md`](docs/lyu-acp-and-serve.md) | ACP / `lyu serve` 传输层、事件 schema 与会话状态机 |
| [`packages/extensions-pi/README.md`](packages/extensions-pi/README.md) | 12 个随包扩展的命令、配置、环境变量 |
| [`packages/agent/docs/`](packages/agent/docs/) | 引擎本身（vendored pi）的文档 |
| [`tools/lyu-eval/README.md`](tools/lyu-eval/README.md) | trace 服务与评测工具 |
| [`docs/lyu-product-overview.md`](docs/lyu-product-overview.md) | 产品总览与设计取舍 |
| [`docs/lyu-migration-handoff.md`](docs/lyu-migration-handoff.md) | 迁移交接说明（改引擎补丁前先看） |

引擎的完整文档随包发布在 `packages/agent/docs/`：

- [配置总览](packages/agent/docs/configuration.md) · [设置项](packages/agent/docs/settings.md) · [模型与兼容端点](packages/agent/docs/models.md)
- [扩展怎么写的](packages/agent/docs/extensions.md) · [slash 命令](packages/agent/docs/slash-commands.md) · [技能](packages/agent/docs/skills.md)
- [MCP](packages/agent/docs/mcp.md) · [会话](packages/agent/docs/sessions.md) · [压缩](packages/agent/docs/compaction.md)
- [安全与项目信任](packages/agent/docs/security.md) · [环境变量](packages/agent/docs/environment-variables.md) · [容器化隔离](packages/agent/docs/containerization.md)

改引擎补丁之前，先看 [`docs/lyu-migration-handoff.md`](docs/lyu-migration-handoff.md)：
里面记了哪些地方不能动、哪些坑已经踩过。

---

## 已知限制

诚实的清单，都是还没收尾的地方：

- **npm 上还没发**。`packages/agent` 依赖 `lyu-extensions` 用的是 `file:../extensions-pi`
  （本地可复现、可验证）。真要发，得先发扩展包、再把这里换成版本号，否则用户装上就解析不到。
- **引擎里还有上游措辞**：`lyu --help` 的 `update [source|self|pi]`、部分文案里的 "pi"。
  只影响文字，不影响行为。
- **`PI_ANNOTATE_DISABLE` 没人读**：`src/subagent/run.ts`、`src/sessions/ask.ts` 会往子进程塞它，
  但本仓没有任何地方消费；真正关自动批注的是 `PI_PLANNOTATOR_AUTO_DISABLED`。

---

## License

MIT
