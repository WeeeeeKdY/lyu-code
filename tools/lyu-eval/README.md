# lyu-eval —— 评测 lyu 的最小可跑框架

一句话：**给一批「能不能干成活」的小任务（case），让 lyu 跑一遍，看通过率、耗时、token、钱。**
既能评「模型」（换 `--model` 跑同一个 case 集），也能评「配置」（`--clean` 去掉扩展跑一遍对比）。

> 本目录随仓库发布：`<lyu 仓库>/tools/lyu-eval/`（纯 Node，无依赖）。下面的命令都在本目录下跑。

## 做评测的顺序（六步）

| 步 | 做什么 | 我们怎么落 |
|---|---|---|
| 1 | **定口径**：评什么、什么算过 | 「这条命能不能干成」——最终回复/落盘结果能自动判对错 |
| 2 | **定指标** | 通过率（主）、耗时、输出 token、成本、用没用对工具 |
| 3 | **写 case** | `cases/<id>.json` +（可选）`cases/<id>/workspace/` 的干净工作区 |
| 4 | **跑** | `node run.mjs [--model m] [--clean] [--only id1,id2]` |
| 5 | **看结果 + 归因** | 控制台表 + `results/*.json`；不过的看 `problems` |
| 6 | **固化** | 失败/新场景补成新 case；`--model` 扫一圈就是模型对比矩阵；以后可挂 CI |

## case 长什么样

```json
{
  "id": "c2-read-file",
  "prompt": "读 a.txt，只回复里面的数字",
  "expect": {
    "finalMatches": "^\\s*42\\s*$",
    "tools": ["read"],
    "file": { "path": "b.txt", "contains": "bar", "notContains": "foo" }
  }
}
```

- `finalMatches`：**最终回复**要匹配的正则
- `tools`：必须用过的工具（`tool_execution_start` 里出现）
- `file.contains` / `notContains`：跑完后检查工作区里的文件
- 可选 `timeoutSec`（默认 180s）
- `cases/<id>/workspace/` 存在 → 先拷一份到临时目录再跑，每次都是干净的

## 用法

```bash
node run.mjs                                  # 当前默认模型，全部 case
node run.mjs --model meituan/gemini-4-neon
node run.mjs --clean                          # 干净 agent 目录（只有 models.json，不带扩展）
node run.mjs --only c1-echo,c2-read-file
node run.mjs --label gemini                   # 结果文件名里的标签
```

指标从 `lyu --mode json` 的事件流里取：`message_end`（usage: token/cost）+
`tool_execution_start`（工具名）+ 墙钟耗时。`--no-session` 跑，不污染会话列表。

## 已有 case

| id | 干什么 | 判据 |
|---|---|---|
| `c1-echo` | 只回 `ok` | 最终回复 `^ok$` |
| `c2-read-file` | 读 a.txt 报出数字 | 回复 42 + 用了 `read` |
| `c3-bash-count` | 用 bash 数 `.txt` 个数 | 回复 3 + 用了 `bash` |
| `c4-edit` | 把 b.txt 的 foo 改 bar | 回复 done + 文件里已是 bar 且不含 foo |

## 已跑结果（2026-12-18）

| 配置 | 通过 | 耗时 | 备注 |
|---|---|---|---|
| 默认（catpaw-relay/gpt-6.2-sol，带 ~/.lyu/agent 扩展） | **4/4** | 5.9 / 9.4 / 14.2 / 12.5 s | out token 5 / 21 / 49 / 53 |
| `--clean`（同模型，干净 agent 目录） | **4/4** | 9.2 / 14.3 / 13.3 / 12.7 s | 去掉扩展结果一样 |
| `meituan/gemini-4-neon`（2 个 case） | **2/2** | 11.9 / 12.6 s | in 4958 / 7592，out 78 / 122 |

## 坑

- **`catpaw-relay` 那条链上报的 input 是 0**（`usage.input=0`、cacheRead/cacheWrite 也 0），
  所以上表 `in` 列对它没意义；我们给引擎打过「token 兜底估算」补丁，但事件里的原始 usage
  还是 0。换 `meituan/*` 就正常有数字。要看真实的输入量得用估算值或换 provider。
- 带扩展跑时，记忆注入可能带进来一些无关内容（这是真实使用状态，不是 bug）。
- 用例目前偏「工具用得对不对」，还没有难任务（多步、需要读代码、需要 review）。

## Trace：评测的"为什么"

`run.mjs` 不带 `--no-session` 了：每个 case 跑完都有 sessionId + 一条 trace。
eval 的 trace 统一落在 `lyu-eval/traces/`（`LYU_TRACE_DIR` 指过去，和日常 `~/.lyu/agent/traces` 分开），
结果 JSON 里多了 `sessionId` / `traceFile` 两个字段，靠 sessionId 和 trace 对上。

### 看 trace（静态 HTML，无服务器）

```bash
node trace-view.mjs                                  # 读 ~/.lyu/agent/traces → trace-report.html
node trace-view.mjs --root traces --out eval-traces.html    # 只看 eval 的 trace
```

页面：左边 trace 列表，右边时间线（assistant 文本/thinking、tool 调用参数、result 输出，报错标红），
每步带耗时/字符数；顶部两个下拉选 A/B **对齐比较** —— 第一处不一致（kind/tool 不同或一侧报错）高亮。
正式做评测就看这个：A 做对 B 做错，从哪一步开始分叉。
（>3000 entries 的 trace 默认跳过，避免 HTML 太大；用 `--max-entries` 调。）

### 上传（可选，代码已就绪）

trace-recorder 已经支持：设 `LYU_TRACE_ENDPOINT` 就 POST（NDJSON：首行 manifest + 会话原文），
`LYU_TRACE_TOKEN` 走 Bearer；`/trace upload` 手动触发。目前缺一个接收端。

### 动态服务（trace 会涨 → 现读目录）

```bash
node trace-server.mjs                     # 127.0.0.1:4173，根目录 = lyu-eval/traces + ~/.lyu/agent/traces
node trace-server.mjs --port 4173 --token <token>
node trace-server.mjs --allow-tailnet     # 允许 tailscale serve 带过来的 tailnet 身份
```

- `GET /` 页面（前端 fetch；列表每 5s 轮询，新 trace 落盘几秒后就出现）
- `GET /api/traces` 列表（只读 trace.json） · `GET /api/traces/:id` 详情（含 steps/parts）
- `POST /trace` 收上传：NDJSON，首行 manifest（`type:"trace"`）+ 会话原文
  （配 `LYU_TRACE_ENDPOINT=http://127.0.0.1:4173/trace` + `LYU_TRACE_TOKEN=<token>` 就能自动传）
- `GET /api/health`

**鉴权**：直连 loopback 放行；带代理头（tailscale serve / 反代）的请求要 `?token=` 或 `Authorization: Bearer`。
没给 `--token` 时启动会随机生成并打印。

**外网看（不公开、不用买域名）**：

```bash
tailscale serve --bg 4173        # → https://<host>.<tailnet>.ts.net/?token=<token>，只有 tailnet 内设备能开
```
