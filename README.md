# My Workflow

**English** | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/AaronWu77/My-Workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/AaronWu77/My-Workflow/actions/workflows/ci.yml)
[![Release](https://img.shields.io/badge/release-v3.1-4f46e5.svg)](https://github.com/AaronWu77/My-Workflow/releases/tag/v3.1)
[![License: MIT](https://img.shields.io/badge/license-MIT-10b981.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-0284c7.svg)](https://nodejs.org/)

All-in-one **Gemini × Codex** workflow and multi-model runtime plugin for Antigravity, licensed under [MIT](./LICENSE).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/architecture-light.svg">
  <img alt="My Workflow Architecture" src="./assets/architecture-light.svg" width="100%">
</picture>

## What It Includes

### 6-Step Gemini × Codex Workflow

1. **Intake**: Mark workflow start and gather read-only context.
2. **Clarify & Plan v1**: Confirm requirements, scope, acceptance criteria, and trusted upstream invariants before writing `plan.md`.
3. **Plan Review (`converge_5` default)**: Policy-driven adversarial Codex plan review (up to 5 rounds, blocking `CRITICAL`/`HIGH`/`MEDIUM`).
4. **Dual-Engine Implementation**: Code via Antigravity native `/swarm` or a configured external coding route (`codex_cli` / `native_http_chat`).
5. **Code Review & Fixes**: Up to 5 rounds of Codex code review with Gemini fixes and verification.
6. **Plain-Language Report**: Deliver concise results, verification outcomes, and next steps.

### DSH-Style Per-Model Reasoning Efforts

Each provider model lives on a single row (`{ alias, id, efforts, effort }`):

- Check any subset of `low`, `medium`, `high`, `xhigh`, `max` (or click **自动推荐** for known endpoints).
- Choose one default `effort` from the checked list — or leave zero boxes checked (`efforts: [], effort: null`) to omit reasoning parameters entirely (`未传推理参数`).
- Replaces the legacy v1.x `+ 变体` cloning workflow.

### Verified Antigravity Native Model Slugs

- **Gemini Helium**: `gemini-helium-{low,medium,high,xhigh}` (auto-migrated from `gemini-4-helium-*`)
- **Gemini Hydrogen**: `gemini-4-hydrogen-{low,medium,high,xhigh}`
- **Gemini Neon**: `gemini-4-neon-{low,medium,high,xhigh}`
- **Gemini Carbon**: `gemini-4-carbon-{low,medium,high}`
- **Claude 5.5**: `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`
- **Orchestrator & Fixed Tiers**: `gemini-pro-orchestrator` (`Orchestrator (Carbon)`), `gemini-pro-orchestrator-neon` (`Orchestrator (Neon)`), `pro`, `flash`, `flash_lite`

### Multi-Provider Execution

- **`chatgpt_oauth`**: Codex CLI authenticated via ChatGPT OAuth (default `gpt-6.3-astra` / `gpt-6.2-sol`).
- **`responses`**: OpenAI Responses API routed through Codex CLI (`wireApi: "responses"`).
- **`chat`**: Native HTTP Chat Completions (`wireApi: "chat"`) for DeepSeek, OpenRouter, and OpenAI-compatible relays.

### R2+ Incremental Diff Focused Review & Resume Deduplication

Starting in `v2.5.0`, multi-round Plan and Code reviews keep identical reasoning depth (`route.effort` is **never stepped down** across R1–R5) while eliminating redundant context:

- **Immutable Plan Snapshots & Inline Unified Diff**: Each review reads `plan.md` once into an immutable snapshot (`reviews/plan-snapshot-r<round>.md`), computes `planSha256`, and atomically commits it alongside the review. R2+ resumed Plan reviews inline a focused `git diff --no-index --unified=3` against the previous round's snapshot.
- **Dual-Condition Plan Context Reuse (`planSha256` + `planContextComplete`)**: Code R2+ omits the plan body only when both `planSha256` matches **and** the prior round recorded `planContextComplete === true`. If the finalized plan changed, it forces a full plan and full-scope review; if the prior round fell back to a file reference, it re-inlines the plan while still keeping the two-tree code diff.
- **Two-Tree Code Incremental Diff & Stability Guard**: `captureWorkspaceTreeSha` snapshots the workspace via a temp index seeded from the real Git index (inheriting tracked files, including gitignored-but-tracked files) and isolates `GIT_OBJECT_DIRECTORY` during `--dry-run`. Code R2+ explicitly handles `delta === null` (Git and non-Git full fallback), non-empty `code_tree_diff`, and empty `code_empty_delta` (direct source inspection so `UNINSPECTED_REVIEW` is never falsely triggered). Non-dry-run audits verify `postTreeSha === preTreeSha` before commit and fail with `WORKSPACE_MUTATED_DURING_REVIEW` without burning rounds on mutation or capture failure.
- **Strict Resume Eligibility & Pre-Execution Auto-Retry**: Resumed runs verify `engine`, `resumeSession`, and HTTP session integrity before continuing. If a Codex CLI R2+ resumed run fails before any execution activity due to a missing/unrecoverable session, it allocates a fresh `retryJobId`, atomically hands off via `spawnAndAttachAuditRunner`, and retries once with full context.
- **UTF-8 Byte-Paginated HTTP Chat Diffs**: `http-chat-engine.mjs` `git_diff` supports two-tree comparison (`base_ref` + `head_ref`), `name_only` file-list pagination, `16 MiB` `maxBuffer`, and UTF-8 codepoint-safe byte-offset pagination (`offset_bytes` / `limit_bytes`) so arbitrarily large files or single-line bundles can be inspected completely without truncation.

### Built-In UI Panels

- **Left Control Center (`my_workflow_settings`)**: Oh My Tab-inspired minimalist Dark/Light UI (100% original MIT code, zero `.innerHTML`) with smooth rounded frosted floating panels, bare dot-matrix `MY WORKFLOW` + `V3.1` hero header, floating zero-shift `.save-pill` status, 4 palettes (`slate`, `neutral`, `sand`, `mauve`), 2 surfaces (`matte` / `liquid-glass`), optional topographic contour backdrop (`topo-contour`), vendor pixel-mosaic dissolve tails, 368px Popover model picker with dual-skin 28px optical effort sliders (`Starfield` and `Claude` dither skins with smooth catch-up motion and `prefers-reduced-motion` support), offline MIT brand SVG icons ([THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)), clickable provider default-effort pills, quota/token usage (`5h`/`7d` windows & recent requests), **Storage Recycle Manager (`存储回收站`)**, and **GitHub Release Safe Transactional Updater**.
- **Right Sidecar Live Panel (`sidecars/workflow_panel/`)**: Native conversation-bound Antigravity Sidecar (`window.sidecar.conversationId` + `/preload.js` luminance theme sync) synced to the exact same Oh My Tab Dark/Light palette/surface/backdrop appearance settings via `/api/snapshot`, with frosted rounded floating cards, streamlined `"工作流"` progress card (no `Base <sha>` badge), plain-Chinese final-round review summaries backed by authoritative structured severity counts, a live dot-matrix stage banner (`STEP 1/6`..`STEP 6/6`, `DONE`, `IDLE`, `ARCHIVE`), multi-round Swarm isolation with `[run:<codingRunId>]` tagged `[done]` verification and native-only startup detection (`成员与模型动态` tab), same-conversation read-only archive replay (`历史只读` badge + `"返回当前轮次"`), HTTP `304 Not Modified` polling, `X-My-Workflow-Version` upgrade self-detection banner (`立即刷新界面`), and live Codex audit progress with pixel-mosaic dissolve tail, local 1s timer, and `auditRunId`-bound 2-step inline cancel (`POST /api/cancel-audit`, never burns rounds).

Both compiled UI bundles (`sidecars/workflow_panel/dist/panel.html`, `mcp/dist/settings.html`) are committed so the plugin runs immediately after install.

## Installation

### Option 1: 1-Command Cross-Platform Installer (Recommended)

Clone the repository anywhere and run the zero-dependency transactional installer (`Node.js >= 20`):

```bash
git clone https://github.com/AaronWu77/My-Workflow.git
cd My-Workflow
node scripts/install.mjs
```

`scripts/install.mjs` (also available as `npm run install:plugin`) acquires the unified `.my-workflow-sync.lock`, recovers any interrupted `plugin_swap` / `npm_swap` transaction, runs staged `npm ci`, preserves local `data/` and `rules/*.local.*`, leaves sibling plugins untouched, validates both compiled UI bundles plus a live MCP stdio handshake, and strictly rejects blank or malformed `config.json` files.

Common subcommands and flags:

```bash
node scripts/install.mjs status                      # Read-only health check
node scripts/install.mjs --config-dir /custom/path   # Override ~/.gemini/config
node scripts/install.mjs --skip-npm                  # Skip npm ci (keeps plugin disabled if deps are missing)
node scripts/install.mjs --dry-run --json            # Preview install plan as JSON
node scripts/install.mjs update --check --json       # Check latest GitHub Release & local eligibility
node scripts/install.mjs update --config-dir /path   # Safe transactional update (tarball or Git ff-only)
node scripts/install.mjs storage --json              # Read-only disk usage scan (jobs, archives, caches)
node scripts/install.mjs storage --clean --clear-caches --dry-run --json
node scripts/install.mjs uninstall                   # Disable plugin in config.json (recovers pending tx first)
node scripts/install.mjs uninstall --purge           # Disable plugin and remove installed plugin files
```

### Option 2: Direct Clone into Antigravity Plugins Directory

```bash
git clone https://github.com/AaronWu77/My-Workflow.git ~/.gemini/config/plugins/my-workflow
cd ~/.gemini/config/plugins/my-workflow
npm ci
```

Running `node scripts/install.mjs` from inside the plugins directory performs an in-place staged `npm_swap` update with automatic rollback on failure.

### Development & Verification

If you modify anything under `mcp/ui/`, `mcp/build-ui.mjs`, or `scripts/lib/model-capabilities.mjs`, rebuild the UI bundles:

```bash
npm run build:ui
```

Run the test suite and generic privacy scanner:

```bash
npm test
npm run check:privacy
```

## Upgrading from v1.x / v2.x to v3.1

> **Important**: Before upgrading from v1.x locally or remotely, **stop/quiesce any running v1.x `my-workflow` MCP server and `codex-runner.mjs` processes**. While `providers.json` schema `version: 2` blocks older provider writers, older `saveSettings` writers could still race on `<storeDir>/settings.json` during migration.

On first launch after upgrade (or during remote sync / transactional `update`), the plugin migrates legacy `providers.json`, `settings.json` (adding default `appearance` settings for v2.x files), and runtime `settings.json` without touching `credentials.json`. Restart Antigravity MCP after upgrading so the `3.1.0` server (`toolCount: 14`, including `workflow_app_update` and `workflow_app_storage`) and Sidecar load. When an already-open Right Sidecar panel detects a newer backend version via `X-My-Workflow-Version`, it shows a top upgrade banner with **立即刷新界面**. `npm run sync:remote` also verifies the deployed Sidecar bundle (`sidecarCheck.ok === true`) and reports any detected running MCP PIDs on `stderr` while keeping `stdout` pure JSON. See [CHANGELOG.md](./CHANGELOG.md) for release notes and breaking changes.

## Remote Sync Setup (Optional)

To sync verified plugin changes to another machine over SSH, specify a target in order of precedence:

1. CLI flag: `npm run sync:remote -- --target user@192.0.2.10`
2. Environment variable: `MY_WORKFLOW_SYNC_TARGET=user@192.0.2.10`
3. Local gitignored file `data/sync.local.json`:

```json
{
  "target": "user@192.0.2.10"
}
```

Optionally override the remote config directory with `--remote-config-dir` or `MY_WORKFLOW_REMOTE_CONFIG_DIR` (defaults to `~/.gemini/config`). Local `data/` and `rules/*.local.md` are never copied to the remote host.

## Host-Local Rules (Optional)

Copy [`rules/AGENTS.local.md.example`](./rules/AGENTS.local.md.example) to `rules/AGENTS.local.md` (gitignored and excluded from remote sync) to add host-specific rules such as running `npm run sync:remote` after local verification passes.

## Acknowledgements & Open-Source Inspiration

We gratefully acknowledge the following open-source projects whose ideas, architecture, design language, and assets inspired **My Workflow** (all UI and workflow runtime code in this repository is independently written under MIT unless noted in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)):

- **[vacuityv/codex-plugin-antigravity](https://github.com/vacuityv/codex-plugin-antigravity)** *(MIT)* — Upstream Antigravity Codex runner, slash commands, skills, and subagent integration architecture that evolved into My Workflow's built-in Codex runtime.
- **[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)** — Original inspiration for integrating OpenAI Codex CLI into agentic coding hosts for read-only reviews and delegated tasks.
- **[trynewthin/oh-my-tab](https://github.com/trynewthin/oh-my-tab)** — Visual design inspiration for the minimalist Dark/Light surface hierarchy, 4 matched neutral palettes, Matte / Liquid Glass materials, electronic dot-matrix LED headers, and subtle topographic contour backdrop.
- **[RMvdesi/obsidian-prism](https://github.com/RMvdesi/obsidian-prism)** — Interaction and visual inspiration for the optical reasoning-effort sliders (`Starfield` / `Claude` dither skins) and capsule selector ergonomics.
- **[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)** — Interaction inspiration for per-model multi-select reasoning effort configuration.
- **[lobehub/lobe-icons](https://github.com/lobehub/lobe-icons)** *(`@lobehub/icons-static-svg@1.107.0`, MIT)* — Offline vendor brand SVG icons (`gemini`, `claude`, `openai`, `deepseek`, `openrouter`).

## Documentation

- [CHANGELOG.md](./CHANGELOG.md) — Release notes and v1.x / v2.x → v3.1 migration guide
- [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) — Embedded third-party MIT notices & upstream project attributions
- [SECURITY.md](./SECURITY.md) — Zero-secret design, permissions, and vulnerability reporting
- [CONTRIBUTING.md](./CONTRIBUTING.md) — Development workflow, anti-defensive rules, and privacy hygiene
- [LICENSE](./LICENSE) — MIT License
