---
name: openui-lang
description: OpenUI Lang syntax cheat sheet. Read it before calling render_ui so you do not write JSON or Markdown by mistake.
---

# OpenUI Lang: the UI description language used by `render_ui`

You cannot see the rendered result, so **you have to get it right the first time**. This file is
every rule the language has.

## When to use it

When the user needs to **look at** something rather than **read** a paragraph: dashboards, metric
comparisons, form drafts, process timelines, data tables, status panels.
If plain text says it (explaining code, why something failed, steps to take) **do not** use it —
answer in markdown directly.

## The `lang` argument is one openui-lang program

Not JSON, not Markdown, not JSX. Each line has the form `name = expression`, and `root` is the entry point.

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

Stack(children?: any[], gap?: "s" | "m" | "l") — stacks children vertically; gap controls spacing
Row(children?: any[], gap?: "s" | "m" | "l", align?: "start" | "center" | "end") — lays children out horizontally
Card(title: string, children?: any[], subtitle?: string) — a card container with a title
Heading(text: string, level?: "1" | "2" | "3") — a heading, level 1-3
Text(text: string, tone?: "default" | "muted") — a body paragraph
Stat(label: string, value: string, delta?: string) — one metric: label + value + optional change
Table(columns: string[], rows: string[][]) — a table: column names + rows
Chart(kind: "bar" | "line" | "pie", labels: string[], values: number[]) — bar/line/pie chart; labels and values must have the same length
Progress(value: number, label?: string) — a progress bar, 0-100
Input(label: string, placeholder?: string, value?: string) — a single-line input
Button(text: string, intent?: "primary" | "secondary" | "danger") — a button; intent picks the style
Select(label: string, options: string[], value?: string) — a dropdown
Alert(tone: "info" | "success" | "warn" | "error", text: string) — a notice bar; tone picks the semantic colour
Badge(text: string, tone?: "neutral" | "info" | "success" | "warn" | "error") — a status chip
Timeline(items: {at: string, text: string}[]) — a timeline, each item {at, text}

## Examples

A metric plus a chart:

```
root = Stack([s1, s2, c], "m")
s1 = Stat("Builds this week", "42", "+8")
s2 = Stat("Failure rate", "2.4%", "-0.6%")
c = Chart("bar", ["Mon","Tue","Wed"], [8, 12, 9])
```

A table inside a card (pass children by reference, not inline):

```
root = Card("Bundle size", [tbl], "after gzip")
tbl = Table(["package", "size"], [["react", "142KB"], ["zod", "58KB"]])
```

Side-by-side blocks go in a Row or Stack:

```
root = Row([a, b], "m")
a = Alert("warn", "Build time +32%")
b = Badge("Needs review", "info")
```

## Common mistakes

| Mistake | Consequence |
| --- | --- |
| Writing named arguments like `Card(title: "x")` | **Silently does nothing** — arguments are positional |
| Defining a variable nobody references | **Silently dropped** — it must appear in a parent's children/items |
| Wrapping the code in Markdown | The whole lang fails to parse |
| Passing a string where a number is expected | Type mismatch, the whole node does not render |
| Stuffing a long explanation into Text | Hard to read in the UI; put explanations in the markdown body |

## Validation

The tool parses the lang you give it and returns any error verbatim. **When it errors, fix the
lang and call again** — do not paper over it with markdown; the user asked for a UI.
