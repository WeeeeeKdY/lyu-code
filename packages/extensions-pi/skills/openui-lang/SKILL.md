---
name: openui-lang
description: OpenUI Lang 语法速查。调用 render_ui 前必须读它，避免写成 JSON 或 Markdown。
---

# OpenUI Lang：给 `render_ui` 用的界面描述语言

你看不到渲染结果，所以**必须一次写对**。这个文件是这门语言的全部规则。

## 什么时候用

用户要**看**一个东西而不是**读**一段话时：仪表盘、指标对比、表单草稿、流程时间线、数据表、状态面板。
纯文本能说清的事（解释代码、报错原因、操作步骤）**不要**用，直接用 markdown 回答。

## `lang` 参数应该是一段 openui-lang 程序

不是 JSON，不是 Markdown，不是 JSX。每一行形如 `名字 = 表达式`，`root` 是入口。

## Syntax Rules

1. Each statement is on its own line: `identifier = Expression`
2. `root` is the entry point — every program must define `root = Root(...)`
3. Expressions are: strings ("..."), numbers, booleans (true/false), null, arrays ([...]), objects ({...}), or component calls TypeName(arg1, arg2, ...)
4. Use references for readability: define `name = ...` on one line, then use `name` later
5. EVERY variable (except root) MUST be referenced by at least one other variable. Unreferenced variables are silently dropped and will NOT render. Always include defined variables in their parent's children/items array.
6. Arguments are POSITIONAL (order matters, not names). Write `SomeComp([children], "row", "l")` NOT `SomeComp([children], direction: "row", gap: "l")` — colon syntax is NOT supported and silently breaks
7. Optional arguments can be omitted from the end
- Strings use double quotes with backslash escaping

## Component Signatures

Arguments marked with ? are optional. Sub-components can be inline or referenced; prefer references for better streaming.

Stack(children?: any[], gap?: "s" | "m" | "l") — 纵向堆叠子元素；gap 控制间距
Row(children?: any[], gap?: "s" | "m" | "l", align?: "start" | "center" | "end") — 横向排列子元素
Card(title: string, children?: any[], subtitle?: string) — 带标题的卡片容器
Heading(text: string, level?: "1" | "2" | "3") — 标题，level 1-3
Text(text: string, tone?: "default" | "muted") — 正文段落
Stat(label: string, value: string, delta?: string) — 单个指标：标签 + 数值 + 可选变化
Table(columns: string[], rows: string[][]) — 表格：列名数组 + 行数组
Chart(kind: "bar" | "line" | "pie", labels: string[], values: number[]) — 柱状/折线/饼图，labels 与 values 等长
Progress(value: number, label?: string) — 进度条，0-100
Input(label: string, placeholder?: string, value?: string) — 单行输入框
Button(text: string, intent?: "primary" | "secondary" | "danger") — 按钮，intent 决定样式
Select(label: string, options: string[], value?: string) — 下拉选择
Alert(tone: "info" | "success" | "warn" | "error", text: string) — 提示条，tone 决定语义色
Badge(text: string, tone?: "neutral" | "info" | "success" | "warn" | "error") — 状态标签
Timeline(items: {at: string, text: string}[]) — 时间线：每项 {at, text}

## 例子

指标 + 图表：

```
root = Stack([s1, s2, c], "m")
s1 = Stat("本周构建数", "42", "+8")
s2 = Stat("失败率", "2.4%", "-0.6%")
c = Chart("bar", ["周一","周二","周三"], [8, 12, 9])
```

卡片里放表格（children 用引用，别内联）：

```
root = Card("依赖体积", [tbl], "gzip 后")
tbl = Table(["包", "体积"], [["react", "142KB"], ["zod", "58KB"]])
```

并列的区块用 Row 或 Stack 隔开：

```
root = Row([a, b], "m")
a = Alert("warn", "构建耗时 +32%")
b = Badge("待评审", "info")
```

## 常见错误

| 错误 | 后果 |
| --- | --- |
| 写成 `Card(title: "x")` 命名参数 | **静默不生效**，参数是位置的 |
| 定义了变量但没人引用 | **静默丢弃**，必须出现在父节点的 children/items 里 |
| 用 Markdown 包着代码 | 整个 lang 解析失败 |
| 数值位置传了字符串 | 类型不符，节点整块不渲染 |
| 把长段说明塞进 Text | 界面上难读，说明放正文 markdown |

## 校验

工具会解析你给的 lang 并把错误原样返回。**报错就修 lang 重调**，不要改用 markdown 糊过去 —— 用户要的是界面。
