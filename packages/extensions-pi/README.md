# lyu-extensions — Lyu 随包扩展

引擎本身（vendored pi）只提供 agent loop 和工具协议；**产品能力都在这里**：门禁、长期记忆、
跨会话协作、子代理、成本统计、Skill 开关、Trace、OpenUI 渲染……

这个包以「扩展包」的身份被引擎加载（`package.json` 的 `pi.extensions` 就是加载清单），
依赖从本包解析 —— 所以**装完 `lyu` 就有，不用再装任何东西**。

```
extensions/   引擎加载的扩展入口（每个 .ts 一个扩展）
src/          扩展的实现（可单测的纯逻辑都放这儿）
skills/       随包 skill（openui-lang）
tests/        单测：bun tests/<name>.test.ts（不装引擎也能跑）
```

这 12 个扩展随包安装、默认全加载。要关掉其中几个，把它们从
`~/.lyu/agent/settings.json` 里 `packages` 那条的 `extensions` 数组里去掉即可
（`source` 是包根，`extensions` 就是加载清单）。

---

## 扩展清单

| 扩展 | 做什么 | 命令 / 工具 | 配置 |
|---|---|---|---|
| `guard` | 危险操作门禁 + 审计 + 写作用域 + 重复调用检测 | `/guard [status\|audit]` | `guard.json`、`LYU_GUARD_*` |
| `memory` | 本地长期记忆（向量 + BM25 混合检索），跨会话注入 | `/memory [stats\|list\|search\|add\|archive\|model\|reembed]`、`remember`、`recall` | `memory.json`、`LYU_MEMORY_*` |
| `sessions` | 跨会话协作：列会话、读历史、互相发信 | `/sessions`、`list_sessions`、`read_session`、`ask_session`、`send_session_message` | `LYU_SESSION_ASK_*` |
| `subagent` | 把独立任务外包给另一个引擎进程，只回收结论 | `/subagent <任务>`、`spawn_subagent` | `LYU_SUBAGENT_BIN`、`PI_SUBAGENT_DEPTH` |
| `skills-policy` | 按 workspace / 全局开关 skill（可视化面板） | `/skills [list\|off\|on] [-g]` | `<cwd>/.lyu/skills.json`、`<agentDir>/skills.json`、`SKILLS_POLICY_PORT` |
| `stats` | 成本与用量统计（会话 + 当日合计 + 日预算提醒） | `/stats` | `stats.json`、`LYU_DAILY_BUDGET` |
| `todo` | 让 agent 把计划写出来，每轮看得到自己的进度 | `todo` | — |
| `trace-recorder` | 一个 session 一条 trace（会话原文 + manifest），可上传 | `/trace [upload]` | `LYU_TRACE_ENDPOINT`、`LYU_TRACE_TOKEN` |
| `render-ui` | 把「界面」当一等输出：OpenUI Lang → 前端渲染 | `render_ui` | — |
| `plannotator-auto` | 把本轮方案自动推给批注 UI（不用人输命令） | — | `LYU_PLANNOTATOR_*` |
| `codegraph` | 自动喂代码图上下文（替代 Claude Code 的 hook 脚本） | — | `LYU_CODEGRAPH_*` |
| `magpie` | 把本机 magpie 网关上的模型注册给引擎（模型表是活的，手抄会过期） | `magpie` | `MAGPIE_API_KEY`、`MAGPIE_BASE_URL` |

表里的环境变量以 `LYU_` 前缀为准（`LUX_` / `PI_` 前缀的同名变量也认，优先级 `LUX_` > `LYU_` > `PI_`）。

---

## guard：门禁

`LYU_GUARD_MODE` 四档：`off` / `audit`（只记不拦）/ `ask`（默认，要人确认）/ `strict`（直接拒）。
审计日志落在 `<agentDir>/guard-audit.jsonl`（`LYU_GUARD_AUDIT=0` 关掉）。

写作用域：`LYU_GUARD_WRITE_SCOPE=cwd` 时，写文件只能落在会话目录 + `allowWrite` 白名单里。

`<agentDir>/guard.json`：

```json
{
  "allow": ["rm-destructive"],
  "allowWrite": ["~/scratch"],
  "repeatLimit": 10
}
```

| 键 | 含义 |
|---|---|
| `allow` | 豁免的规则 id（`/guard audit` 里能看到每条被拦的原因 id） |
| `allowWrite` | 永远放行的写目录 |
| `repeatLimit` | **重复工具调用检测**的阈值，默认关（不写 = 关）；同一 `(工具 + 参数)` 在本进程累计到阈值就拦一次，拦完清零。按进程计数：主会话 / 子代理 / workflow 节点各有一份 |

其它：`LYU_GUARD_FAIL=closed` 门禁自身出错时改为拒（默认放行）；`LYU_GUARD_MODE=off` 时不拦，
但 `repeatLimit` 那根保险丝仍然生效。

---

## memory：长期记忆

零外部数据库、零 observer LLM 调用。存储是三个文件（`<agentDir>/memory/`）：
`records.jsonl`（明文记录）+ `vectors.f32`（向量，按记录行序拼接）+ `meta.json`。
检索 = 向量余弦 + 纯 JS BM25（中文 bigram）经 RRF 融合；注入走对话尾部的 `message`
（不动 systemPrompt，保住 KV prefix cache）。

### 嵌入模型可配置（`<agentDir>/memory.json`）

```json
{
  "embedModel": "Xenova/bge-small-zh-v1.5",
  "embedDtype": "q8",
  "embedPooling": "cls"
}
```

| 键 | 默认 | 说明 |
|---|---|---|
| `embedModel` | `Xenova/bge-small-zh-v1.5` | 任何 transformers.js 能拉的 ONNX `feature-extraction` 模型；`"off"` = 不加载模型，只跑关键词检索 |
| `embedDtype` | `q8` | `q8` / `fp16` / `fp32`（精度换体积） |
| `embedPooling` | `cls` | `cls`（bge 系）或 `mean`（e5 / all-MiniLM 系）——配错语义会退化 |

也认环境变量（优先级高于文件）：`LYU_MEMORY_MODEL` / `LYU_MEMORY_MODEL_DTYPE` / `LYU_MEMORY_MODEL_POOLING`。
写错的值会退回默认（一个笔误不该把记忆搞死）。

**换模型要重建向量**：维度都可能变，旧向量不可比。所以 `meta.json` 记着上次用的模型，
对不上就在 `session_start` 后台整库重算（不挡会话）；也可以手动：

```
/memory model BAAI/bge-m3      # 写配置 + 立刻重建
/memory model off              # 关掉向量检索，只用关键词
/memory reembed                # 强制重建
/memory stats                  # 看当前模型 / 维度 / 是否待重建
```

### 其它旋钮

| 变量 | 默认 | 说明 |
|---|---|---|
| `LYU_MEMORY_MODE=off` | — | 整个记忆扩展关掉（子代理会带这个） |
| `LYU_MEMORY_INJECT`（或 `LYU_MEMORY_INJECT`） | `brief` | 注入档位：`brief`（2 条/400 字符）/ `full`（5 条/1600）/ `off` |
| `LYU_MEMORY_ARCHIVE=0` | 开 | 关掉 7 天一次的自动冷热归档（`/memory archive` 仍可手动跑） |
| `LYU_MEMORY_OFFLINE=1` | — | 禁联网下载模型（先 `npm run memory:fetch` 预下载） |
| `LYU_MEMORY_MODEL_DIR` | `<memory>/models` | 模型缓存目录 |
| `LYU_MEMORY_DIR` | `<agentDir>/memory` | 记忆库目录（测试/多库用） |
| `LYU_MEMORY_SUPERSEDE` / `LYU_MEMORY_SUPERSEDE` | 开 | 新结论取代旧结论的余弦阈值，`0` = 关 |
| `LYU_MEMORY_DEBUG=1` | — | 调试日志 |

归档：`superseded` 超过 14 天、或 60 天没被命中的记录挪到 `archive.jsonl`；活跃集另有
上限 `maxActive`（默认 2000，超了按「冷度」砍最冷的）。归档只追加、不进检索 ——
原文还在，`rg` 能搜。

---

## sessions：跨会话

引擎里每个会话是独立 jsonl，互相看不见。这个扩展开了四个口子：
`list_sessions`（清单）/ `read_session`（读对方最近对话）/ `ask_session`（问对方一句话，同步等回答）/
`send_session_message`（异步投信箱，对方下一轮醒着时收到）。匹配用 → ACP / REST `/messages` 的回信口。

会话级单写者锁（`<session>.jsonl.lock`）由传输层写：`LYU_SESSION_LOCK_OWNER=runtime` 时
扩展不抢锁。递归问话最多 `MAX_ASK_DEPTH`（2）层；`PI_SESSION_ASK_DEPTH` 是扩展传给子进程的当前层数，不是配置项。

---

## skills-policy：开关 skill

禁止的 skill 从两层取并集：`<cwd>/.lyu/skills.json`（项目）与 `<agentDir>/skills.json`（全局），
在 `before_agent_start` 里从 `systemPromptOptions.skills` 过滤掉。

```
/skills                          # 面板（TUI 走多选清单；RPC/desktop 走网页 127.0.0.1:18791）
/skills list
/skills off <name> [-g]          # -g 写全局
/skills on  <name> [-g]
```

网页面板端口 `SKILLS_POLICY_PORT`（默认 18791），`SKILLS_POLICY_NO_OPEN=1` 不自动开浏览器。

---

## trace-recorder：Trace

一个 session 一条，落在 `<agentDir>/traces/<YYYY-MM-DD>/<sessionId>/`：
`session.jsonl`（会话文件原样副本）+ `trace.json`（manifest + 步骤索引：`usage`/`modelMs`/
`toolMs`/`wallMs`/`byTool`/`steps[]`）。查看用 `tools/lyu-eval/trace-server.mjs`（见根 README）。

设了 `LYU_TRACE_ENDPOINT`（+ `LYU_TRACE_TOKEN`）就会自动上传；不设只落本地。`/trace upload` 手动补发。

---

## 其它扩展

- **`stats`**：`message_end` 累加 token 与花费，状态栏显示；`/stats` 看本次会话 + 当日合计
  （按天落盘 `<agentDir>/stats.json`）；`LYU_DAILY_BUDGET`（美元）超了提醒一次，只提醒不熔断。
- **`subagent`**：`spawn_subagent` 把独立任务丢给另一个引擎进程，`--no-session` + 只带 guard，
  最多嵌套 `MAX_DEPTH`（2）层；`PI_SUBAGENT_DEPTH` 是扩展传给子进程的当前层数，不是配置项。子进程用 `LYU_SUBAGENT_BIN` → `WORKFLOW_AGENT_COMMAND`
  → 品牌推断（lyu / lyu / pi）挑二进制。
- **`todo`**：扁平 schema 的 `todo` 工具（顶层 union 会被严格的 OpenAI 兼容网关 400 拒掉整个会话）。
- **`render-ui`**：`render_ui` 工具把一段 OpenUI Lang 程序交给前端渲染（仪表盘、表格、表单草稿、时间线）。
- **`plannotator-auto`**：本轮方案自动推向批注 UI；`LYU_PLANNOTATOR_AUTO_DISABLED=1` 关。
- **`codegraph`**：把代码图当上下文自动喂进去；`LYU_CODEGRAPH_DISABLED=1` 关。
- **`magpie`**：启动时拉一次 magpie 网关的模型表注册成 provider（`MAGPIE_API_KEY` / `MAGPIE_BASE_URL`）。

---

## 开发

```bash
cd packages/extensions-pi

bun tests/guard.test.ts          # 单个测试
for f in tests/*.test.ts; do bun "$f"; done   # 全部（不碰引擎、不拉模型）

# 类型检查（显式文件列表）
node_modules/.bin/tsc --noEmit --strict --target ES2022 --module NodeNext \
  --moduleResolution NodeNext --allowImportingTsExtensions --skipLibCheck --types node \
  extensions/memory.ts src/memory/*.ts tests/memory.test.ts
```

约定：

- **纯逻辑放 `src/`，扩展入口（`extensions/*.ts`）只做接线** —— 这样单测不用起引擎。
- 注释写「**为什么**」（踩过的坑、取舍），不是复述代码。
- 任何环节失败都要**静默降级**并留下能照着做的提示，绝不打断会话。
- 涉及新文件/新行为的改动，配一条测试。
