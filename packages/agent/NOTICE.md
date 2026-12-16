# NOTICE — 第三方代码与改动声明

本包（`lyu-code`）内含第三方代码。这份文件把「用了谁的、改了什么」写清楚，
不是可选项：MIT 要求随分发保留版权声明，而改动记录是为了让下游能判断信任边界。

## 1. 内含的上游代码

`dist/`、`docs/`、`schemas/` 来自以下 npm 包的发布产物：

| 项目 | 版本 | 许可证 | 版权 |
| --- | --- | --- | --- |
| `@earendil-works/pi-coding-agent` | 1.10.0 | MIT | Copyright (c) 2026 Earendil Inc. |

取件方式见 `scripts/vendor.mjs`：`npm pack` 后解包，把 `dist/` `docs/` `schemas/`
原样拷入，然后按补丁表改少数几处（见下节）。**我们不分叉上游源码树**，
也不另行维护引擎实现；上游的修复靠更换 `package.json` 里的 `vendor.piCLI` 版本获得。

上游包的 MIT 许可证全文：

```
MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 2. 我们对它做了什么

补丁全部定义在 `scripts/vendor.mjs` 的 `PATCHES` 里，可逐条对照。分两类：

### 2.1 换品牌（`kind: "brand"`）

只把写死的 `pi` 换成从 `APP_NAME` 派生的值。把 `piConfig.name` 设回 `"pi"` 时，
这些补丁的结果与上游逐字节等价 —— 也就是说这一类没有改变任何行为。

- `header-wordmark` —— TUI 横幅字标：上游把 `P` 和 `i` 两个字母写死在函数里
- `header-hint-copy` —— 横幅下那句自我介绍

### 2.2 换行为（`kind: "policy"`）

这一类**有意不追求与上游等价**，因为原行为指向的是上游自己的基础设施。
每条都留了环境变量出口，也都在这里显式声明：

| 改动 | 上游原本的行为 | 现在 | 可否改回 |
| --- | --- | --- | --- |
| 发布源 | 向 `pi.dev/api/latest-version` 查最新版 | 向 npm 上的 `lyu-code` 查 | `LYU_LATEST_VERSION_URL` |
| 更新日志链接 | 「有新版本」提示链到 `pi.dev/changelog` | 链到本仓 releases | `LYU_CHANGELOG_URL` |
| 下载提示 | 装不上更新时指向上游 `pi` 的 releases | 指向本仓 releases | `LYU_DOWNLOAD_URL` |
| 安装脚本提示 | 提示里给的是 `curl -fsSL https://pi.dev/install.sh \| sh` | 指向本仓的安装说明 | 不支持 |
| token 兜底估算（usage） | 只要 `calculateContextTokens(usage) > 0` 就采信这条 usage | prompt 侧（`input`+`cacheRead`+`cacheWrite`）为 0 的 usage 视为不可信，退回按消息内容估算 | `LYU_TOKEN_FALLBACK=0` |
| token 兜底估算（字符→token） | 一律 `chars / 4`（英文经验值） | CJK 记 4 个字符权重、其余记 1，再统一 `/ 4`（汉字≈1 token，英文仍是 4 字符≈1 token） | `LYU_TOKEN_FALLBACK=0` |

**安装遥测**：1.5.2 时我们有一条 `install-telemetry-removed` 补丁（把 `reportInstallTelemetry`
改成立即返回，不再往 `pi.dev/api/report-install` 报记录）。**1.7.0 上游自己把 `reportInstallTelemetry`
删了**（1.10.0 的 dist 里 `report-install` 已搜不到），所以那条补丁整条删除 —— 行为没变（都不再上报），
只是不再需要动代码。

两条 token 补丁的来由：部分本地 relay（如 `catpaw-anthropic-relay`）回的 `input_tokens` 是 0、只有 `output_tokens` 非 0。上游 `calculateContextTokens` 走 `totalTokens || input + output + …`，算出的是 `output` 那几百，仍然 > 0 —— 于是被当成有效 usage 采信，上下文被算成几百 token，`shouldCompact` 永不触发。而它退回去的兜底估算又是 `chars / 4`，中文按这个口径会低估 3–4 倍，同样压不出来。两条合起来才成立：先不信那条 usage，再把兜底估算换算成中文口径。

改发布源的实际效果：`lyu update` 不会再 `npm i -g` 把上游 `pi` 装回来。
`lyu-code` 与上游包名不同，因此上游那套「先卸旧包再装新包」的分支也不会被触发；
当发布源里的版本不高于当前版本时，它打印的是 already up to date，不会降级。

## 3. 仍然是上游的服务（已知、未改）

以下能力指向上游托管的服务。它们只在用户主动使用时触发，或者在我们这种装法下根本走不到。
这里列出来是为了不制造误解 —— 包括 `scripts/brand-baseline.json` 里那 83 处 `pi.dev` 的去向：

- `/share` 会话分享的查看页默认 `https://pi.dev/session/`（4 处，可用 `PI_SHARE_VIEWER_URL` 覆盖）。
  我们没有自己的查看器，所以保留默认值而不是把功能做成坏的。
- 模型网关 `radius.pi.dev`（55 处）—— 上游托管的中转服务，属于 provider 配置的一部分。
- OAuth 客户端元数据 `https://pi.dev/oauth`（2 处）—— 登录流程里的 client metadata 地址。
- 主题文件 / MCP 配置的 JSON Schema 地址 `pi.dev/schemas/theme.schema.json`（2 处）、
  `pi.dev/schemas/mcp.schema.json`（1 处，只在注释里）—— 只是给编辑器的校验提示。
- bun 单文件版的自更新源 `pi.dev/api/installer/releases`（2 处）—— 只有存在 `managed-install.json`
  标记时才会用到，而我们的分发形态（npm 全局安装）从不会创建它，属于走不到的分支。
- 远端模型目录 `https://pi.dev`（1.10.0 新增 `core/remote-catalog-provider.js`）—— 模型目录从 pi.dev
  拉、4 小时刷新。但 CLI 里所有 `ModelRuntime.create` 都传 `allowModelNetwork: false`，**不会联网**
  （只有 SDK 显式开才走）；另外 `PI_OFFLINE` 能关掉启动时的全部网络请求（版本检查 + 目录刷新）。
- 部分报错与迁移提示里链到上游仓库的文档和 issue —— 那里确实是相关行为的定义处。

## 4. 不在本包内的第三方程序

`gitnexus`、`codebase-memory-mcp` 由 `install.sh` 单独从 npm 全局安装，
是独立程序，不随本包分发，各自遵循其自身许可证。
