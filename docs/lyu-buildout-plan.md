# Lyu productisation plan (lyu + lyu-desktop)

> Baseline: 2026-11-27. Steps 1, 2, 3.1, 3.2, 3.3 are done and verified hands-on; what is left is
> the release decision and step 4 (outbound sanitising).
> This document is the execution checklist for all follow-up work, and every step carries a
> **verifiable criterion** ("it looks fine" is not accepted).

## 0. Background: three engines used to be running on this machine at once

The root of all the confusion, nailed down first:

| Command | Source | Engine version | Config dir | State |
| --- | --- | --- | --- | --- |
| `lyu` (old) | global npm `lyu-code@0.1.4` | bundled pi 0.87.1 | `~/.pi/agent` | errored on every start |
| `pi` | global npm `@earendil-works/pi-coding-agent@1.5.2` | 1.5.2 | `~/.pi/agent` | fine (the desktop app used it) |
| `lyu` (new) | this repo's `packages/agent`, vendored engine | 1.5.2 | `~/.lyu/agent` | installed this round, verified |

The old `lyu`'s `pi.registerToolRenderer is not a function` was not a broken new extension — it was
**a new extension running on an old engine**: `pi-open-tui` declares `peer >=1.5.0`, while the
runtime it sat in was 0.87.1, where that API does not exist at all.

## 1. Engine switch — done ✅

### What was done

1. Moved the old `0.1.4` directory to `/tmp/lyu-0.1.4-backup/lyu-code` (**moved, not deleted**)
2. Removed two symlinks in nvm that pointed at the old `dist/index.js`
3. `npm i -g /Users/liuyuan/LangChainPractice/Lyu-code/packages/agent`
4. Migrated the config to `~/.lyu/agent`:
   - `settings.json`: 11 extensions + scalars for model/provider/theme/powerline/skills
   - `models.json` / `models-store.json`: provider and model definitions
   - `AGENTS.md`: global instructions
   - `trust.json`: project trust (**without seeding it no extension loads, and nothing errors**)
   - symlinked the `npm` directory to `~/.pi/agent/npm` so `npm:`-prefixed extensions need no reinstall

### Three things that bit during the migration

**a. `npm:` extensions resolve against the agent directory.** Copying them verbatim into
`~/.lyu/agent/settings.json` makes them look in `~/.lyu/agent/npm/node_modules`, where there is
nothing. The fix was to symlink and share one `npm/`.

**b. Tool name collision between the `my-RTR` development copy and the packaged build.**
`~/.pi`'s config registered `~/my-RTR` (our own development copy of the extensions) — the same 7
files as `lyu-extensions` — so `remember` / `spawn_subagent` / `todo` were registered twice and
failed outright. The fix: drop the development copy from the new config and let the packaged build
take over.

**c. Third-party TUI extensions paint the "Pi" brand right back.** `pi-open-tui`'s title box
hardcodes `Pi`, `pi-beautiful-tui`'s `i18n.ts` says `有问题尽管问 Pi`, `pi-powerline-footer/welcome.ts`
says `Welcome back!` + ` pi agent `. **None of these is a missing patch in our engine** — proven by
an isolation experiment (same cwd, only HOME swapped). The first migration round left `pi-open-tui`
out and migrated the rest.

### Criteria (all verified hands-on)

```
lyu --version                     → 0.2.0
which lyu                         → ~/.nvm/.../bin/lyu → .../lyu-code/bin/lyu.js
lyu -p "reply with the single word ok" → ok (three providers registered, real model call works)
[Extensions]                       → @plannotator/pi-extension, codegraph.ts, guard.ts,
                                     memory.ts, pi-beautiful-tui, pi-catdesk-provider,
                                     pi-catpaw-relay-provider, pi-extension, pi-mcp-adapter,
                                     pi-meituan-provider, pi-powerline-footer,
                                     pi-wechat-assistant, plan-execute, plannotator-auto.ts,
                                     stats.ts, subagent.ts, todo.ts   ← no Failed to load
TUI header                         → Lyu v0.2.0
TUI long line                      → "Lyu can explain its own features and look up its docs."
```

**Rollback**: `npm i -g lyu-code@0.1.4` (that version is published on npm, one command back to the
start).

`~/.pi` was not touched by a single byte the whole time — the desktop app and old sessions still
rely on it.

## 2. Reconnecting two broken links

Current state: the desktop app spawns the literal string `pi`; the Workflow tab is 12 lines of
constants pointing at `127.0.0.1:18789`, while its backend extension had been deleted by mistake
(right now it only lives in the memory of a leftover process).

1. **Restore the workflow extension** — put the 8 files from git `ae52067` back in place, run `tsc`
   Blocking issue: its build runs `npm --prefix ../wf-agent-guard run build` for `agent-guard.js`,
   and that package was 0.87.1 and is gone. Options: fold the guard logic into this package ＞
   restore and upgrade wf-agent-guard ＞ skip the guard for now.
   Criterion: `http://127.0.0.1:18789` opens, and the port comes from the extension itself starting
   rather than from a leftover process
2. **Change the desktop app's command to `lyu`** — 3 places `?? "pi"` → `?? "lyu"`, keep the
   `PI_COMMAND` override, and pass `LYU_CODING_AGENT_DIR` explicitly.
   The desktop app already has `login-shell-env.ts` (so a launch from Finder/Dock still gets the
   login shell's PATH), so being on PATH is enough to find `lyu`
3. **One source of truth for the port** — 18789 is hardcoded in both the extension and the desktop
   app; converge it to one place
4. **Rebuild Lyu.app** — `build:web` → `build` → install. Skipping `build:web` gives a white screen,
   and electron-builder does not complain about a missing `extraResources` — it silently copies an
   empty directory.
   Criterion: launched from the Dock, the new session's process tree shows the `lyu` executable,
   reading `~/.lyu/agent`, and the Workflow tab opens

## 3. Making lyu genuinely our own product

### 3.1 Route choice (open)

- **A: keep vendoring the dist + a patch layer** (currently 4 patches, abort on zero matches +
  `node --check` physicals). Cheap upgrades, few and visible patch points.
- **B: fork the source** (upstream: 4300 files / 720k lines of TS / 54M). Total control, but from
  that moment we maintain a 700k-line engine and hand-carry every upstream fix.

A is recommended: the dist is a self-contained bundle, the 4 patches already work and are
regression-tested, and B's long-term cost differs by an order of magnitude.

### 3.2 Brand and behaviour cleanup (ordered by risk)

| Item | Current state | Disposition |
| --- | --- | --- |
| Install telemetry | Reported the version to `pi.dev/api/report-install` at startup | ✅ Removed (not "default off" — default off can still be switched on with `PI_TELEMETRY=1`) |
| Version check / `lyu update` | Decided "an update is due" by upstream's `packageName` and so installed upstream pi back | ✅ Release source points at npm's `lyu-code` (overridable via `LYU_LATEST_VERSION_URL`). Verified with a fake source returning 9.9.9: it reported `lyu-code@9.9.9` |
| Changelog / download hints | Linked to `pi.dev/changelog` and upstream releases | ✅ Point at this repo (`LYU_CHANGELOG_URL` / `LYU_DOWNLOAD_URL`) |
| Install-script hint | On "npm installs are not supported" it suggested `curl -fsSL https://pi.dev/install.sh \| sh` | ✅ Points at this repo's install instructions — the only row in the table that could lead a user to install the wrong thing |
| Session sharing | `pi.dev/session/` | Kept (we have no viewer; disabling it would ship a broken feature), noted in NOTICE |
| `radius.pi.dev` | 36 places, an upstream-hosted LLM gateway | Kept, noted in NOTICE as an upstream service |
| `pi.dev/oauth`, theme schema, single-file self-update source | 2 places each | Kept and noted; the last one is unreachable in our distribution shape |
| **LICENSE / NOTICE** | **The vendored MIT dist shipped without a copyright notice** | ✅ Added `LICENSE` + `NOTICE.md` (upstream project, version, copyright holder, full MIT text, what we changed, what is still an upstream service) |

### 3.3 Brand self-check — done ✅

`scripts/brand-check.mjs`, run automatically at the end of vendor:

- **Must be zero**: outbound addresses we replaced — any occurrence fails the run (meaning a patch
  was missed)
- **Counted against a baseline**: the counts of `pi.dev` / `earendil-works` / `pi-coding-agent` /
  `pi-mono` / `PI_` are compared with `brand-baseline.json`; any drift fails and prints the
  distribution

It has already earned its keep: after adding the installer patch the count dropped from 66 to 62
and the script said on the spot "our patch took effect, you may `--update`"; and if upstream adds
another outbound call some day, the count rises and fails immediately. This way "how much of this is
not ours" is a number, not a feeling.

## 4. Outbound sanitising (the requirement is inverted — do not get it wrong)

**Show control blocks and reasoning by default**, with a switch for people to turn them off —
transparency first, in line with "state must not lie".

Target: control blocks such as `<analysis>` / `<thinking>` / `<summary>`, plus reasoning-channel
residue.

**Precondition**: first confirm which message-side hook in 1.5.2 can modify assistant content. If
that cannot be confirmed, do not write it — otherwise what ships is a fake extension that is
installed but strips nothing.

## 5. Wrap-up

Commit and push the `lyu-code` and `lyu-desktop` repos; sync README / this handoff / REBRAND.md.

## 6. Release — done ✅

`lyu-code@0.2.0` is published to npm, with `latest` moved from `0.1.4` to `0.2.0`.

The published artifact is verified by installing and running it, not by reading logs:

```
npm i -g --prefix /tmp/lyupub lyu-code@0.2.0
lyu --version                        → 0.2.0
LICENSE / NOTICE.md                  → both in the package
grep release-source patch / install hint patch → 2 files hit each
lyu update (real network)            → lyu is already up to date (v0.2.0)
```

**npm 11 publishes asynchronously — that is a trap.** The `PUT` returns `202 Accepted`, npm prints
`+ lyu-code@0.2.0` and exits 0, yet the registry cannot find it at all at that moment — the tarball
is a 404, the version list still ends at 0.1.4, and the metadata's modified stamp is stuck in
September. The real criterion is
`https://registry.npmjs.org/lyu-code/-/lyu-code-0.2.0.tgz` returning 200, which took **14 minutes**
when measured. Another reliable signal: publishing again and getting
`You cannot publish over the previously published versions: 0.2.0` means the server already
accepted that version (it is in the async queue) and you only need to wait.

## Known limits (written down, not hidden)

- Third-party TUI extensions (beautiful-tui / powerline-footer / open-tui) carry "Pi" branding.
  They are not in our repo; the fix is patching someone else's package or not using them. The first
  round left `pi-open-tui` out
- `lyu update` consults our own release source. `lyu-code@0.2.0` is published and `latest` moved
  from 0.1.4 to 0.2.0, so its current output `already up to date (v0.2.0)` is a real comparison, not
  a fallback string
- The desktop data directory is still `~/.paseo` (daemon side); `PASEO_*` environment variables and
  the `paseo://` protocol prefix are still there (the protocol also accepts `lyu://`)
- The desktop app connects to "a daemon that is already running": if that daemon is old (e.g. the
  server inside the global `@getpaseo/cli`), desktop engine changes will not take effect
