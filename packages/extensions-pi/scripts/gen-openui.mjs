/**
 * 生成 OpenUI 的两份产物，源头是下面这一张组件表：
 *
 *   1. src/openui/library.json   —— 给 `render_ui` 工具做校验用的 JSON Schema
 *   2. skills/openui-lang/SKILL.md —— 给模型看的语法速查（渐进式披露，不进 system prompt）
 *
 * 为什么要生成而不是手写：组件签名一旦和渲染端对不上，模型写出的 lang 就会
 * 静默渲染失败（OpenUI 对多余/错误参数不报错，直接丢）。签名必须机器生成。
 *
 * 开发期依赖（不在包运行时依赖里）：
 *   npm i -D @openuidev/lang-core zod
 * 然后：
 *   node scripts/gen-openui.mjs
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLibrary, defineComponent, generateSystemPrompt } from "@openuidev/lang-core";
import { z } from "zod/v4";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");

/** 组件的渲染实现在渲染端（paseo app），这里只声明签名与校验用的 schema。 */
const Noop = () => null;
const S = z.string();

/**
 * 组件表：顺序即文档顺序。
 *
 * 约定：
 *  - 参数一律位置化，children/items 放在能表达层级的位置
 *  - 所有面向人的文案（label / value / text）都是 string，数字只给真正的数值
 *  - 枚举值保持短小，模型更容易写对
 */
const COMPONENTS = [
  // 布局
  ["Stack", "纵向堆叠子元素；gap 控制间距", { children: z.array(z.any()).optional(), gap: z.enum(["s", "m", "l"]).optional() }],
  ["Row", "横向排列子元素", { children: z.array(z.any()).optional(), gap: z.enum(["s", "m", "l"]).optional(), align: z.enum(["start", "center", "end"]).optional() }],
  // 容器
  ["Card", "带标题的卡片容器", { title: S, children: z.array(z.any()).optional(), subtitle: S.optional() }],
  // 文本
  ["Heading", "标题，level 1-3", { text: S, level: z.enum(["1", "2", "3"]).optional() }],
  ["Text", "正文段落", { text: S, tone: z.enum(["default", "muted"]).optional() }],
  // 数据
  ["Stat", "单个指标：标签 + 数值 + 可选变化", { label: S, value: S, delta: S.optional() }],
  ["Table", "表格：列名数组 + 行数组", { columns: z.array(S), rows: z.array(z.array(S)) }],
  ["Chart", "柱状/折线/饼图，labels 与 values 等长", { kind: z.enum(["bar", "line", "pie"]), labels: z.array(S), values: z.array(z.number()) }],
  ["Progress", "进度条，0-100", { value: z.number(), label: S.optional() }],
  // 表单
  ["Input", "单行输入框", { label: S, placeholder: S.optional(), value: S.optional() }],
  ["Button", "按钮，intent 决定样式", { text: S, intent: z.enum(["primary", "secondary", "danger"]).optional() }],
  ["Select", "下拉选择", { label: S, options: z.array(S), value: S.optional() }],
  // 反馈
  ["Alert", "提示条，tone 决定语义色", { tone: z.enum(["info", "success", "warn", "error"]), text: S }],
  ["Badge", "状态标签", { text: S, tone: z.enum(["neutral", "info", "success", "warn", "error"]).optional() }],
  // 列表
  ["Timeline", "时间线：每项 {at, text}", { items: z.array(z.object({ at: S, text: S })) }],
];

const lib = createLibrary({
  components: COMPONENTS.map(([name, description, shape]) =>
    defineComponent({ name, description, props: z.object(shape), component: Noop }),
  ),
});

// ── 产物 1：JSON Schema（运行时校验用） ───────────────────────────────────────
const schema = lib.toJSONSchema();
const schemaOut = join(pkgRoot, "src/openui/library.json");
mkdirSync(dirname(schemaOut), { recursive: true });
writeFileSync(schemaOut, `${JSON.stringify(schema, null, 2)}\n`);

// ── 产物 2：SKILL.md（模型看的语法手册） ────────────────────────────────────
// 从 generateSystemPrompt 的输出里只取「语法规则 + 组件签名」两段：
// 它自带的开场白写的是「你整个回复都必须是 openui-lang」，那对我们不成立——
// 我们的主 agent 正常用 markdown 回答，只在调用 render_ui 时才写 lang。
const prompt = generateSystemPrompt({ library: lib.toSpec() });
const sliceBetween = (from, to) => {
  const start = prompt.indexOf(from);
  const end = prompt.indexOf(to);
  if (start < 0 || end < 0) throw new Error(`生成提示词里找不到分节：${from} / ${to}`);
  return prompt.slice(start, end).trim();
};
const rules = sliceBetween("## Syntax Rules", "## Component Signatures");
const signatures = sliceBetween("## Component Signatures", "## Hoisting & Streaming");

const skill = `---
name: openui-lang
description: OpenUI Lang 语法速查。调用 render_ui 前必须读它，避免写成 JSON 或 Markdown。
---

# OpenUI Lang：给 \`render_ui\` 用的界面描述语言

你看不到渲染结果，所以**必须一次写对**。这个文件是这门语言的全部规则。

## 什么时候用

用户要**看**一个东西而不是**读**一段话时：仪表盘、指标对比、表单草稿、流程时间线、数据表、状态面板。
纯文本能说清的事（解释代码、报错原因、操作步骤）**不要**用，直接用 markdown 回答。

## \`lang\` 参数应该是一段 openui-lang 程序

不是 JSON，不是 Markdown，不是 JSX。每一行形如 \`名字 = 表达式\`，\`root\` 是入口。

${rules}

${signatures}

## 例子

指标 + 图表：

\`\`\`
root = Stack([s1, s2, c], "m")
s1 = Stat("本周构建数", "42", "+8")
s2 = Stat("失败率", "2.4%", "-0.6%")
c = Chart("bar", ["周一","周二","周三"], [8, 12, 9])
\`\`\`

卡片里放表格（children 用引用，别内联）：

\`\`\`
root = Card("依赖体积", [tbl], "gzip 后")
tbl = Table(["包", "体积"], [["react", "142KB"], ["zod", "58KB"]])
\`\`\`

并列的区块用 Row 或 Stack 隔开：

\`\`\`
root = Row([a, b], "m")
a = Alert("warn", "构建耗时 +32%")
b = Badge("待评审", "info")
\`\`\`

## 常见错误

| 错误 | 后果 |
| --- | --- |
| 写成 \`Card(title: "x")\` 命名参数 | **静默不生效**，参数是位置的 |
| 定义了变量但没人引用 | **静默丢弃**，必须出现在父节点的 children/items 里 |
| 用 Markdown 包着代码 | 整个 lang 解析失败 |
| 数值位置传了字符串 | 类型不符，节点整块不渲染 |
| 把长段说明塞进 Text | 界面上难读，说明放正文 markdown |

## 校验

工具会解析你给的 lang 并把错误原样返回。**报错就修 lang 重调**，不要改用 markdown 糊过去 —— 用户要的是界面。
`;
const skillOut = join(pkgRoot, "skills/openui-lang/SKILL.md");
mkdirSync(dirname(skillOut), { recursive: true });
writeFileSync(skillOut, skill);

console.log(`组件 ${COMPONENTS.length} 个`);
console.log(`schema  ${schemaOut}  ${JSON.stringify(schema).length} 字符`);
console.log(`skill   ${skillOut}  ${skill.length} 字符 ≈ ${Math.round(skill.length / 4)} token`);
