# Lyu engine port — handoff

> Purpose: the previous agent ran out of context; this file is the single source of truth.
> A new session **reads this file first**, does not re-investigate, and starts at "next steps".

## Goal

Turn `lyu` from a thin shell (`main()` delegating, depending on pi 0.87.1) into **a real product
with its own engine**:

- The engine (pi 1.5.2 official dist) ships with the package, under the identity lyu: after
  installing there is only a `lyu` command, no `pi`
- Our 7 extensions are installed **as a package with dependencies** — copying the `.ts` files alone
  does not work (dependencies cannot be resolved from there, and it fails silently; measured)
- Config directory `~/.lyu/agent`, project directory `.lyu/`

## Done (all verified hands-on)

| Item | How | Evidence |
|---|---|---|
| Engine vendor | `packages/agent/scripts/vendor.mjs` pulls the dist into the package (21M) according to `vendor.piCLI: 1.5.2` in `package.json` | `dist/.vendor-version` = 1.5.2 |
| Identity change | `piConfig: {name: "lyu", configDir: ".lyu"}`, `bin` exposes only `lyu` | `--version` → `0.2.0`; under a fake HOME only `.lyu` is created, `.pi` never appears |
| Extension registration | `bin/lyu.js` writes this package into `packages` in `<agentDir>/settings.json` at startup | all 7 extensions load (visible in the TUI's `[Extensions]`) |
| Extension dependencies | Because it is registered as a "package", dependencies resolve from its own `node_modules` | the memory system can download the 24M model into `~/.lyu/agent/memory/models/` |
| Global install | `npm i -g --prefix /tmp/x .` | `bin/` contains only `lyu`, no `pi` |
| A-3 move init | `packages/agent/src/init.ts`, `piDir → lyuDir` (it already wrote to `.lyu`), `lyu-init` added to `bin` | running in a temp directory creates only `.lyu` |
| A-4 delete the shell | `git rm -r -f packages/cli` + remove the directory, no external references anywhere | `packages/` has only `agent` / `extensions` |
| A-1 long-line copy | A `REBRAND` table in `vendor.mjs` replaces `"Pi can explain its own features..."` | 2 js files hit; 1 left in a `.js.map` (never rendered) |
| item 2 memory failures must speak | `src/memory/embed.ts` gains `explainEmbedderError()` / `describeEmbedderProblem()`; `extensions/memory.ts` reports once per session + `/memory` shows the reason + counts skipped writes | 6 unit assertions; a real session prints `[memory] embedder unavailable: no local model cache…` |
| item 1 banner (`Pi v0.2.0`) | `PATCHES` in `vendor.mjs` changes `piWordmark()` from a hardcoded `P`+`i` to a value derived from `APP_NAME` | pty run: the Apple Terminal branch prints `Lyu v0.2.0`, iTerm takes the logo branch + `v0.2.0`; bare `Pi v` hits 0 |
| A-2 package split (kills the `peerDependencies` warning) | New `packages/extensions-pi` (`lyu-extensions`) takes `extensions/` + `src/`; host modules go through `peerDependencies: "*"`; agent keeps only the engine and depends on it; `lyu-init` becomes `bin/lyu-init.js` (jiti compiles the `.ts`) | pty run: the `[Extension issues]` block is gone, all 7 are still in `[Extensions]`; under a **real `node_modules` layout** (the package copied into `node_modules/lyu-extensions`, not symlinked) the extensions still load; `lyu-init` works in the same layout; `npm pack --dry-run` shows both packages carry `extensions/`+`src/` / `bin/`; after the move the memory extension still downloads the 24M model into a temp HOME (= `@huggingface/transformers` resolves from the new package location) |

| README fully rewritten | Root `README.md` replaced with the new product's: install (from source), connecting a model (`/login` / env / `models.json`), the two config directory tables, tools/extensions/commands/env, the two-package architecture and patch discipline, further reading, known limits | every .md link checked one by one with `-f`; every bin/tool/env name checked against the code (not from memory); the check that produced a false alarm while a global `pi` was installed was fixed |
| `lyu-init` rewritten (it was fake) | No longer writes `.lyu/config.yaml`; instead merges into `<agent-dir>/models.json` + creates `AGENTS.md`; the extension list is read from the extension package's `package.json`; new `lyuAgentDir()` that does not fall back to `~/.pi` | pty wizard run (ollama preset) → writes `~/.lyu/agent/models.json`; under the same HOME, `lyu --list-models` shows `gpt-4o 128K 16.4K` = the metadata I wrote, proving the engine really read it; an unparsable `models.json` aborts instead of being overwritten |
| Old sub-packages and root `package.json` cleanup | `git rm` 11 old sub-packages (38 files) + the orphaned `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json`; root `package.json` reduced to a shell forwarding to `packages/agent` | `npm run lyu -- --version` → `0.2.0`; no references to `packages/extensions/` remain in `src/`; `/tmp/verify-lyu.sh` all six steps green |

### What the banner really was (so the next person does not blind-grep it)

That line is not `APP_NAME`, nor is it assembled as `Pi v${VERSION}`, so `grep 'Pi v'` will never
find it:

- It comes from `piWordmark()` in `pi-logo.ts`: `foregroundAnsi(CORAL)` + `P` + `RESET` +
  `foregroundAnsi(YELLOW)` + `i`
- **The two letters are literal strings**, with ANSI in between, so no "Pi v" search can ever match
- Only macOS Apple Terminal (`TERM_PROGRAM=Apple_Terminal`) takes that text fallback; every other
  terminal gets a half-cell pixel logo that contains no text brand
- The terminal title / `--version` go through `APP_NAME` / `APP_TITLE` and were therefore always
  correct — two inconsistent sources were the root cause

The fix (shipped): the `PATCHES` table in `vendor.mjs` replaces the function body with something
derived from `APP_NAME`. With `APP_NAME = "pi"` the result is byte-identical to upstream (`P`+`i`),
with `"lyu"` it is `Lyu`. **No brand name is hardcoded.**

### Four traps from the package split (read before changing package structure again)

1. **npm installs peer dependencies into the local tree by itself.** `peerDependencies: "*"` is
   required by the engine, but the source tree has no parent `node_modules` to satisfy it, so
   `npm install` pulls the latest pi (measured: 1.6.1, not the vendored 1.5.2) with its whole
   dependency tree (141 packages, 400M more) into `packages/extensions-pi/node_modules`.
   `--omit=peer` is not enough (it leaves the peer's subtree); `npm prune` puts them right back.
   **Fix**: `packages/extensions-pi/.npmrc` with `legacy-peer-deps=true` → leaves only the
   transformers closure of 54 packages, 0 extraneous.
2. **Node refuses to strip types from `.ts` under `node_modules`**
   (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). So `bin` cannot point at `src/init.ts` directly:
   it is `bin/lyu-init.js`, compiled through the jiti the engine already ships. Extensions themselves
   are unaffected — the engine's extension loader already runs on jiti.
3. **The split does not create double instances.** In `getAliases()` in
   `core/extensions/loader.ts` the engine uses jiti aliases to point the 4 host modules and
   `typebox` at **its own** instances, so the copies inside the extension package never get loaded.
   That is what `peerDependencies: "*"` means, and what the warning was about.
4. **`file:` dependencies must be replaced with a version before publishing.** Right now
   `packages/agent/package.json` says `"lyu-extensions": "file:../extensions-pi"` (locally
   reproducible and verifiable); the moment it is really published to npm that spec goes out as-is
   and installing on a user's machine will fail. It has to become `"0.2.0"`, and
   `lyu-extensions` has to be published first.

## Not done yet

### 0. Trace (state and implementation in `docs/lyu-trace.md`)

- **Tier 1 done**: `packages/extensions-pi/extensions/trace-recorder.ts` — one trace per session,
  on disk it is a **byte-for-byte copy** of the session file plus a manifest index; `/trace` shows
  the summary; upload only when `LYU_TRACE_ENDPOINT` is set (NDJSON, manifest on the first line).
  Verified on a real machine (copy and original share sha1, 1 upload, command works in the TUI).
- **Tier 2 prerequisite done**: `src/trace/telemetry.ts` implements upstream `TelemetryContext`
  (span/metrics/propagation), type-checked with `tsc --noEmit` against
  `@earendil-works/pi-telemetry@1.5.2` plus `scripts/check-trace-telemetry.ts` for semantic
  self-checks.
- **One step left (a core change, needs separate evaluation)**: pass the adapter into
  `createModels({ telemetry })`; only then are model spans actually produced.

### 1. B — outbound sanitising (the requirement is **inverted**, do not get it wrong)

The user's requirement: **show control blocks and reasoning by default**, with a switch for people
to turn them off. Not hidden by default.

- What gets stripped/shown: control blocks such as `<analysis>`, `<thinking>`, `<summary>`, plus
  reasoning-channel residue
- Default: shown (transparency first, in line with "state must not lie")
- Switch: an environment variable to turn it off (e.g. `LYU_SANITIZE=0` or `LYU_SHOW_REASONING=1`,
  naming still open)
- **Precondition**: read the message-related hooks in
  `packages/coding-agent/src/core/extensions/types.ts` first and confirm which one can modify
  assistant message content. `tool_call` is known to be able to edit `event.input` in place; the
  writable fields on the message side are **unconfirmed**. Writing without confirming produces a
  fake extension — installed, but stripping not a single character.

### 2. The version check tells users to run `lyu update` — which installs upstream pi back

The TUI pops up at the bottom:

```
Update Available
New version 1.6.1 is available. Run lyu update
```

Why that is dangerous, already established:

- The version comes from `https://pi.dev/api/latest-version`, which returns
  `{"ok":true,"version":"1.6.1","packageName":"@earendil-works/pi-coding-agent"}` — that is
  **upstream pi's release**
- Comparing it against our `0.2.0` compares two unrelated version numbers, so **every start
  necessarily nags you to update**
- `lyu update` uses `latestRelease.packageName ?? PACKAGE_NAME`, i.e.
  `npm i -g @earendil-works/pi-coding-agent@1.6.1` — which installs upstream pi globally, brings
  the `pi` command back, blows the identity story on the spot, and may fight the vendored engine

Either turn the version check off (`PI_OFFLINE` is only an environment variable; users cannot be
expected to set it) or make it honour our own release source. **That is a decision that needs the
user's nod** — do not pick it yourself.

### 3. `lyu --help` still has upstream wording

`lyu update [source|self|pi]`, and "pi" in some strings — all inside the vendored dist; they affect
wording, not behaviour. To change them, go through the `PATCHES` table in `vendor.mjs` (the same
mechanism as the banner), never edit the dist by hand.

## Two cases of "written but does nothing" fixed this round

### `lyu-init` was fake

The old `src/init.ts` wrote `custom_provider:` + `lyu.providers:` into `.lyu/config.yaml`, but the
vendored 1.5.2 **does not read yaml config anywhere** (
`grep -rho "[A-Za-z0-9_.-]*\.yaml" dist | sort -u` finds only the two used by frontmatter).
The engine only knows `<agent-dir>/{settings,models,auth,mcp}.json`. So you could run the wizard and
then edit the yaml it produced and not one thing would change — the same kind of illusion as
"installed but strips nothing".

It also listed the old 11 `@lyu/extension-*` entries and symlinked them into `.lyu/extensions/`
pointing at `packages/extensions/*/dist`, which the new engine references not at all.

Now it works like this: pick a preset → **merge-write** `<agent-dir>/models.json` (`$schema` +
`providers.<name>.{baseUrl,api,apiKey,models}`, with `apiKey` written as a `$ENV_NAME` reference
rather than plaintext) + create `AGENTS.md`. The extension list is read from the extension package's
own `package.json` `pi.extensions`, not hardcoded.
Criterion measured: after the wizard, in the same `HOME`, `lyu --list-models | grep gpt-4o` shows
that entry and carries the `128K/16.4K` metadata I wrote — that is the evidence the engine really
read it (`cat`ing the file is not).

Two details worth recording:

- **An unparsable `models.json` must abort, never be overwritten.** It may contain a single stray
  comma, and rewriting swallows the whole configuration.
- `agentDir()` falls back to `~/.pi/agent` when `~/.lyu/agent` does not exist — right for
  extensions (follow the product the user is running), wrong for the install wizard (it would write
  into pi's directory, and the engine would then look in `~/.lyu/agent` and find nothing).
  Hence the new `lyuAgentDir()`: env → `~/.lyu/agent`, **no** fallback to pi.

### Old sub-packages and the root `package.json`

- Deleted 11 old sub-packages under `packages/extensions/` (`git rm`, 38 tracked files) plus the
  orphaned `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json` (neither new package has a
  tsconfig and nobody runs pnpm any more)
- Root `package.json` rewritten: `0.2.0` / `private` / description changed to the new product's /
  `scripts` reduced to four shells forwarding to `packages/agent`: `lyu`, `init`, `vendor`, `setup`
- Re-verified after deleting: `npm run lyu -- --version` → `0.2.0`; `/tmp/verify-lyu.sh` all six
  steps green (real API works, the 24M model downloads into a temp HOME, globally only lyu/lyu-init,
  under HOME only `.lyu`)

## Constraints (do not violate)

- **Do not commit, do not push** (the user has not said yes). Note `my-RTR` still has a pile of
  untracked files that must not be dragged in
- The git identity must be `WeeeeeKdY <242365433+WeeeeeKdY@users.noreply.github.com>`, **not**
  `liuyuan90`
- Do not uninstall the global `pi`; both the `my-pi` and `lyu-code` repos are maintained
- Project directories use `.lyu/`, and reads stay compatible with the old `.pi/`
- Extension code must not hardcode `~/.pi`; go through `agentDir()` in `src/agent-dir.ts`
- No hook ever interrupts a session; but **a failure must say so** — silent degradation is not
  allowed
- Verification must be hands-on, not inferred
- **Before using grep to decide "does the engine support X", check that the name is not assembled
  from `APP_NAME`.** Example: `grep LYU_CODING_AGENT_DIR dist` finds nothing, and we nearly "fixed"
  a bug that did not exist; the truth is
  `ENV_AGENT_DIR = `${APP_NAME.toUpperCase()}_CODING_AGENT_DIR``, the engine **does** honour it, and
  setting it was measured to work. A literal grep miss ≠ unsupported; measure it or read
  `sourcesContent`.

## Environment notes

- Layout: `packages/agent` = the engine package (`lyu-code`, with the vendored dist and
  `bin/lyu.js`), `packages/extensions-pi` = the extension package (`lyu-extensions`). Each package
  installs its own dependencies (`packages/agent/node_modules` is npm's flat layout, not pnpm; the
  root `node_modules` is empty)
- Network: `github.com:443` is unreachable, `api.github.com` and `registry.npmjs.org` work → fetch
  sources with `gh api repos/<o>/<r>/tarball/<tag>`
- Local pi source repo `/Users/liuyuan/LangChainPractice/pi`: branch `snapshot/v1.5.2` @ `2be548bd`
  (full 1.5.2), `main` @ `20b78eaf` (v0.79.0) kept for a future merge
- macOS has no `timeout`; use `perl -e 'alarm N; exec @ARGV'`. `sed` does not know `\b`; use
  `perl -pi -e`
- Verification script: `bash /tmp/verify-lyu.sh` (absolute paths + a temp HOME, never touches
  `~/.pi`). Step 3 checks two things: a `[memory]` line = the embedder is broken and speaking; no
  such line but a 24M model cache in the temp HOME = the embedder is fine (it should stay quiet).
  Only if neither is there did the extension fail to load
- `packages/agent/.lyu/extensions/` is an empty directory left from running `lyu-init` tests with
  cwd inside the package; harmless
- Capturing the TUI banner: `python3 /tmp/capture-long.py [Apple_Terminal|iTerm.app]`. Better than
  `capture-banner.py`: it prints **every** line after stripping ANSI (so you can see `[Extensions]`
  and any warnings directly), and additionally reports how many `<name> vX.Y.Z` matches and how
  often a bare `Pi v` matched. It also goes through a pty, and without a pty nothing is captured
- Capturing the TUI banner: `python3 /tmp/capture-banner.py [Apple_Terminal|iTerm.app]`. Starts the
  TUI on a pty, captures raw bytes, strips ANSI, then looks for `<name> vX.Y.Z`. In a pipe the TUI
  never enters interactive mode, so **without a pty nothing is captured**. It wipes and recreates
  `/tmp/lyu-banner-home` and `/tmp/lyu-banner-proj`, and writes the raw bytes to
  `/tmp/banner-raw.bin`

## Engine upgrade: 1.5.2 → 1.10.0

`vendor.piCLI` is now 1.10.0; the five `@earendil-works/*` dependencies are aligned to 1.10.0, and
`@earendil-works/pi-schema: 1.10.0` was added (1.10.0's `core/mcp-config-schema.js` imports it
directly). The `extensions-pi` devDep `@earendil-works/pi-telemetry` is aligned to 1.10.0 as well.

Two changes in the patch table (`scripts/vendor.mjs`):

- **Removed `install-telemetry-removed`**: upstream deleted `reportInstallTelemetry` itself in
  1.7.0, and `report-install` can no longer be found in the dist.
- **`cjk-token-estimate`'s two find strings updated**: 1.7.0 added an `excludeFromContext` early
  return in the `bashExecution` branch (in core it is
  `if (message.excludeFromContext) return 0;`, in the bundle
  `return message.excludeFromContext?0:(…)`), so the find pattern has to include it and the
  replace has to keep that early return.

brand-check baseline (measured after the upgrade, identical in both repos): `pi.dev 62→83`,
`earendil-works 219→226`, `PI_ 387→415`, everything else unchanged. The new `pi.dev` occurrences
are mostly the model catalog (`radius.pi.dev` 36→55) and the remote catalog provider new in 1.10.0 —
the latter only goes online when the SDK explicitly passes `allowModelNetwork: true`, and every CLI
path passes false; `PI_OFFLINE` disables all startup network requests. NOTICE.md is synced (the
install-telemetry row deleted, counts updated, the remote-catalog note added).
