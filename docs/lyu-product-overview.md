# Lyu & Lyu Desktop: an extensible terminal agent product

## In one line

Lyu is our own AI coding agent product: the terminal form `lyu` is a complete interactive coding
agent, the desktop form `Lyu.app` is its graphical shell, and both share one engine, one config,
one set of extensions.

## Positioning

Not "yet another AI chat box", but an **extensible agent runtime**:

- In the terminal, `lyu` works directly — no extra daemon
- The desktop app drives sessions through the same engine, bringing agent capabilities into a GUI
- Extensions are first-class: 7 in-house extensions *are* the product difference, rather than
  plugins bolted onto a core

## Architecture

```
┌─────────────────────┐        ┌──────────────────────┐
│  Lyu.app (desktop)  │        │  lyu (terminal)      │
│  Electron white-label│       │  TUI + interactive   │
└──────────┬──────────┘        └──────────┬───────────┘
           │ spawn / RPC                  │
           └──────────────┬───────────────┘
                          ▼
              ┌───────────────────────┐
              │  engine package       │
              │  lyu-code             │
              │  vendored upstream    │
              │  identity from piConfig│
              └───────────┬───────────┘
                          │ loads the extension package
                          ▼
              ┌───────────────────────┐
              │ lyu-extensions        │
              │ 7 in-house extensions │
              └───────────────────────┘
```

**Key design: engine and extensions are two packages.** The 4 host modules the engine depends on
at runtime must be declared by extensions as `peerDependencies: "*"`, otherwise a duplicate copy
gets installed and bypasses the extension loader (the engine warns about this at startup). One
`package.json` acting as both host and extension is guaranteed to conflict — that is the direct
reason for the split, not tidiness.

## In-house extensions (where the product difference lives)

| Extension | What it solves |
| --- | --- |
| `memory` | Long-term memory across sessions, local embeddings (a 24M model cached in the agent dir), no outbound network |
| `guard` | Pre-flight blocking of dangerous operations + audit log |
| `subagent` | Hands an independent task to a subagent without spending the main context |
| `todo` | Keeps a step plan, updated after each step |
| `stats` | Usage and cost accounting |
| `codegraph` | Code structure index and queries |
| `plannotator-auto` | Automatic code review with human annotations fed back |

**Shared design constraints** (enforced in code, not by good intentions):

- No hook ever interrupts a session — but **a failure must say so**. Degrading is fine, degrading
  silently is not
- No hardcoded `~/.pi` in extensions; always resolve through `agentDir()`
- The config directory follows the product (`~/.lyu/agent`), project directories use `.lyu/`, and
  reads stay compatible with the old `.pi/`

## Identity and config: one easy-to-miss trap

The engine's identity (product name, config directory name, environment variable names) all comes
from the package's `piConfig`:

```json
{ "piConfig": { "name": "lyu", "configDir": ".lyu" } }
```

So `LYU_CODING_AGENT_DIR`, `~/.lyu/agent` and the `lyu` command name are all derived
automatically — the brand name has a single source and nothing else needs syncing.

**The trap, recorded here:** a literal grep not finding something does not mean the engine does not
support it. `LYU_CODING_AGENT_DIR` cannot be found in the dist because it is assembled at runtime
from `${APP_NAME.toUpperCase()}_CODING_AGENT_DIR`. We nearly changed the engine to fix a bug that
did not exist.

## Engine upgrades: vendored + a regression-tested patch layer

We do not fork the engine source; we **pin an upstream release** (a 21M self-contained dist with
the version declared by `vendor.piCLI`) while the product layer is entirely ours. The reason:
upstream fixes cost one version bump, whereas forking means maintaining a 720k-line engine forever.

There are a very few places where upstream hardcodes the product name, and a brand change requires
patching them. Two iron rules for patches:

1. **Never hardcode "Lyu"** — only replace a hardcoded `pi` with something derived from `APP_NAME`.
   With `APP_NAME = "pi"` the result must be byte-identical to upstream; otherwise it is a fork,
   not a rebrand
2. **Abort if a patch does not apply** — zero matches means nothing changed, and what gets installed
   would silently lie, which is worse than not installing at all

After patching, every file gets a `node --check` physical. This is not ceremony: one patch once
injected imports into 27 component files, and one of them already imported a symbol of the same
name — a duplicate declaration and a hard syntax error, in an unreferenced copy inside the package.
Without the check it would never have been found.

## Desktop (Lyu.app)

An Electron white-label build: bundle id `sh.lyu.desktop`, a custom About panel, upstream community
links hidden, and the auto-update channel disabled (otherwise an upstream installer would overwrite it).

Two things you only learn the hard way:

- **Wrong build order gives a white screen**: the desktop `build` does not build the frontend
  bundle, so skipping that step produces an app with an empty window — and electron-builder does
  not complain about a missing `extraResources`, it just silently copies an empty directory
- **Finder launches do not get the shell's PATH**: an Electron app launched from the Dock inherits
  launchd's environment, so a login shell has to be spawned to capture it, otherwise the CLI cannot
  be found

There are currently two connection points between the desktop app and the engine: CLI command
resolution (overridable through an environment variable) and the Workflow tab (pointing at local
`127.0.0.1:18789`, started by the workflow extension when a session begins). Turning these two into
a real integration is the work in progress.

## Migration engineering: moving users from the old build to the new one without loss

One real major engine migration (0.87.1 → 1.5.2), covering:

- **Config migration**: 11 extension toggles, model/provider definitions, global instructions,
  project trust records
- **The easy one to miss**: project trust is **stored per agent directory**. Without seeding the
  trust file not a single extension loads — and **nothing errors** — the user thinks features are
  broken while they are actually being skipped silently
- **Tool name collisions**: with a development copy and the packaged build both loaded, registering
  the same tool twice fails outright; duplicates have to be removed
- **A way back**: the old version is published on npm, so one command reverts; back the old
  directory up in full instead of deleting it before migrating

Verification is always hands-on: `lyu --version`, a real model call returning, every entry in the
TUI's `[Extensions]` list, `pty`-captured raw bytes to confirm the brand string. "It looks fine" is
not accepted.

## Known limits (not hidden)

- Third-party TUI extensions carry upstream branding unless you patch them or drop them
- The version check still points at the upstream release source; to be moved to our own
- The desktop daemon's data directory is still upstream's — white-labelling stops at the UI layer
- The vendored release's LICENSE/NOTICE have to ship with the package (a compliance obligation, not
  an option)
