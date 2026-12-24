# NOTICE — third-party code and what we changed

This package (`lyu-code`) contains third-party code. This file spells out whose code it is and
what we changed. It is not optional: MIT requires the copyright notice to travel with any
distribution, and the change record is what lets downstream judge the trust boundary.

## 1. Upstream code contained here

`dist/`, `docs/` and `schemas/` come from the published artifacts of these npm packages:

| Project | Version | License | Copyright |
| --- | --- | --- | --- |
| `@earendil-works/pi-coding-agent` | 1.10.0 | MIT | Copyright (c) 2026 Earendil Inc. |

How it is fetched is in `scripts/vendor.mjs`: `npm pack`, unpack, copy `dist/` `docs/` `schemas/`
in as-is, then apply a small number of edits from a patch table (see below). **We do not fork the
upstream source tree**, nor do we maintain an engine implementation of our own; upstream fixes
arrive by bumping `vendor.piCLI` in `package.json`.

The upstream package's MIT license, in full:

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

## 2. What we did to it

Every patch is defined in `PATCHES` in `scripts/vendor.mjs` and can be checked one by one. Two kinds:

### 2.1 Brand only (`kind: "brand"`)

These only replace hardcoded `pi` with a value derived from `APP_NAME`. With `piConfig.name` set
back to `"pi"` the result is byte-identical to upstream — i.e. this kind changes no behaviour.

- `header-wordmark` — the TUI banner wordmark: upstream hardcodes the two letters `P` and `i`
- `header-hint-copy` — the self-introduction line under the banner

### 2.2 Behaviour (`kind: "policy"`)

These **deliberately do not aim for upstream equivalence**, because the original behaviour points
at upstream's own infrastructure. Each has an environment-variable escape hatch and is declared
here explicitly:

| Change | Upstream behaviour | Now | Can it be restored? |
| --- | --- | --- | --- |
| Release source | Asks `pi.dev/api/latest-version` for the latest version | Asks npm for `lyu-code` | `LYU_LATEST_VERSION_URL` |
| Changelog link | The "new version available" hint links to `pi.dev/changelog` | Links to this repo's releases | `LYU_CHANGELOG_URL` |
| Download hint | When an update cannot be installed, points at upstream `pi`'s releases | Points at this repo's releases | `LYU_DOWNLOAD_URL` |
| Install-script hint | Suggests `curl -fsSL https://pi.dev/install.sh \| sh` | Points at this repo's install instructions | not supported |
| Token fallback estimate (usage) | Trusts a usage record as soon as `calculateContextTokens(usage) > 0` | Treats a usage with a zero prompt side (`input`+`cacheRead`+`cacheWrite`) as untrustworthy and falls back to estimating from message content | `LYU_TOKEN_FALLBACK=0` |
| Token fallback estimate (chars→tokens) | Always `chars / 4` (an English rule of thumb) | CJK characters weigh 4, everything else 1, then `/ 4` uniformly (≈1 token per Han character, still ≈4 characters per token in English) | `LYU_TOKEN_FALLBACK=0` |

**Install telemetry**: at 1.5.2 we carried an `install-telemetry-removed` patch (made
`reportInstallTelemetry` return immediately so nothing was reported to
`pi.dev/api/report-install`). **Upstream itself deleted `reportInstallTelemetry` in 1.7.0**
(`report-install` can no longer be found in the 1.10.0 dist), so that patch was deleted in full —
behaviour is unchanged (nothing is reported either way), the code just no longer needs touching.

Where the two token patches come from: some local relays (e.g. `catpaw-anthropic-relay`) return
`input_tokens: 0` with only `output_tokens` non-zero. Upstream's `calculateContextTokens` goes
through `totalTokens || input + output + …`, which yields the few hundred `output` tokens — still
> 0 — so the usage is trusted, the context is computed as a few hundred tokens, and
`shouldCompact` never fires. And its fallback estimate is `chars / 4`, which underestimates Chinese
by 3–4×, so that does not trigger compaction either. Both patches are needed together: first stop
trusting that usage, then measure the fallback in Chinese terms.

The practical effect of the release-source change: `lyu update` will no longer `npm i -g` upstream
`pi` back in. And because `lyu-code` has a different package name than upstream, upstream's
"uninstall the old package, then install the new one" branch is not taken either; when the version
at the release source is not newer than the current one it prints already up to date, and does not
downgrade.

## 3. Upstream services we still point at (known, unchanged)

These point at upstream-hosted services. They only fire when the user actively uses them, or are
unreachable in our distribution shape. They are listed here so nobody is misled — including where
the 83 `pi.dev` occurrences in `scripts/brand-baseline.json` went:

- The `/share` session viewer page defaults to `https://pi.dev/session/` (4 places, overridable
  with `PI_SHARE_VIEWER_URL`). We have no viewer of our own, so keeping the default is better than
  shipping a broken feature.
- Model gateway `radius.pi.dev` (55 places) — an upstream-hosted relay, part of provider config.
- OAuth client metadata `https://pi.dev/oauth` (2 places) — the client metadata URL in the login flow.
- JSON Schema URLs for theme files / MCP config `pi.dev/schemas/theme.schema.json` (2 places) and
  `pi.dev/schemas/mcp.schema.json` (1 place, only in a comment) — editor validation hints only.
- The bun single-file build's self-update source `pi.dev/api/installer/releases` (2 places) — only
  reached when a `managed-install.json` marker exists, and our distribution shape (npm global
  install) never creates one, so it is an unreachable branch.
- The remote model catalog `https://pi.dev` (new in 1.10.0, `core/remote-catalog-provider.js`) —
  the catalog is fetched from pi.dev and refreshed every 4 hours. But every `ModelRuntime.create`
  in the CLI passes `allowModelNetwork: false`, so **it does not go online** (only the SDK goes
  online when it opts in); `PI_OFFLINE` also disables all startup network requests (version check +
  catalog refresh).
- Some error and migration messages link to the upstream repo's docs and issues — that is where the
  relevant behaviour is defined.

## 4. Third-party programs that are not in this package

`gitnexus` and `codebase-memory-mcp` are installed globally from npm by `install.sh` separately.
They are independent programs, not distributed with this package, and each follows its own license.
