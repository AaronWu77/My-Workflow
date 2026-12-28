<div align="center">

<img src="./assets/logo.svg" alt="My Workflow" width="76" height="76" />

# My Workflow

**A structured Gemini × Codex engineering workflow and multi-model runtime plugin for Google Antigravity.**

Clarify before coding · Multi-round adversarial plan & code reviews · Native `/swarm` coding · Live Dark & Light panels

**English** · [简体中文](./README.zh-CN.md)

[![CI](https://github.com/AaronWu77/My-Workflow/actions/workflows/ci.yml/badge.svg)](https://github.com/AaronWu77/My-Workflow/actions/workflows/ci.yml)
[![Release](https://img.shields.io/badge/release-v3.3-4f46e5.svg)](https://github.com/AaronWu77/My-Workflow/releases/tag/v3.3)
[![License: MIT](https://img.shields.io/badge/license-MIT-10b981.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-0284c7.svg)](https://nodejs.org/)

[Features](#features) · [UI Preview](#ui-preview) · [Installation](#installation) · [Quick Start](#quick-start) · [Architecture](#architecture) · [Acknowledgements](#acknowledgements)

<sub>Independent community plugin. Not affiliated with or endorsed by Google, OpenAI, or DeepSeek.</sub>

</div>

---

## UI Preview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/preview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./assets/preview-light.png">
  <img alt="My Workflow — Control Center and Live Sidecar Panel" src="./assets/preview-light.png" width="100%">
</picture>

<p align="center">
  <sub>Left: <strong>Control Center</strong> (workflow orchestration, providers, quota, storage &amp; updates) · Right: <strong>Live Sidecar Panel</strong> (conversation-bound progress, Swarm members &amp; reviews)</sub>
</p>

## Features

### 6-Step Gemini × Codex Engineering Workflow

Every coding request follows a predictable, review-gated pipeline instead of jumping straight into blind edits:

1. **Intake** — Gather minimal read-only context before making assumptions.
2. **Clarify & Plan** — Align on requirements, edge cases, and acceptance criteria, then draft `plan.md`.
3. **Adversarial Plan Review** — Run policy-driven Codex plan reviews (up to 5 rounds by default; passes early once `CRITICAL`, `HIGH`, and `MEDIUM` issues are resolved).
4. **Parallel Implementation** — Build via Antigravity's native `/swarm` or a configured external coding model.
5. **Code Review & Refinement** — Iterate through Codex code reviews paired with Gemini fixes and test verification.
6. **Plain-Language Summary** — Deliver concise outcomes, verification results, and next steps without jargon walls.

### Multi-Provider & Per-Model Reasoning Control

- **Flexible Backends** — Supports ChatGPT OAuth (via Codex CLI), OpenAI Responses API, and OpenAI-compatible HTTP Chat APIs (DeepSeek, OpenRouter, custom relays).
- **Per-Model Reasoning Efforts** — Configure each model's supported reasoning levels (`low`, `medium`, `high`, `xhigh`, `max`) and default effort on a single row, or leave reasoning unset for models that do not accept reasoning parameters.
- **Stage-Level Routing** — Assign different models and efforts independently to **Plan Review**, **Swarm Coding**, and **Code Review** (supports Antigravity native Gemini & Claude models as well as configured external providers).

### Fast, Token-Efficient Multi-Round Reviews

- **Full Depth, Less Noise** — Keeps full reasoning effort across rounds R1–R5 without stepping down quality, while reusing prior review sessions and sending focused incremental diffs on follow-up rounds.
- **High-Budget HTTP Chat Runtime (`native_http_chat`)** — Supports `120` read-only tool calls (`128` in write mode), `60` turns, `8 MiB` context, UTF-8 byte-safe `read_file` pagination (`800` lines / `64 KiB`), fail-closed full plan inspection gating, and graceful read-only wrap-up when budgets or deadlines approach.
- **Anti-Defensive Coding Contract** — Encourages clean, fail-fast code that validates real external/IO boundaries instead of wrapping internal logic in speculative `try/catch` blocks or silent fallbacks.

### Two Synchronized Hardware-Instrument Dark & Light Panels

- **Unified Hardware Pixel Design** — Both panels share an outer `6px` precision chassis framed by 4-corner aiming reticles, a strict `<= 6px` radius hierarchy, 5×5 dot-matrix pixel icons with tactile keycap buttons and 8-step mechanical refresh rotation, high-contrast inverted solid active tabs, and persistent **Canvas 2D 4-row optical LED meters** with radial head glow and critically-damped spring animation.
- **Left Control Center** — Configure review round policies, model routing, API providers, 4-tier Canvas 2D 5h/7d quota meters & request history, themes (4 neutral palettes, Matte & Liquid Glass surfaces, optional contour backdrop) in a compact Hardware Config Matrix, a **Storage Recycle Manager** with 3 live occupancy meters, and safe one-click GitHub Release updates.
- **Right Sidecar Live Panel** — Automatically binds to the active Antigravity conversation, showing live 6-step Canvas 2D progress, a **clickable 3-cell KPI strip** (`Plan` · `Swarm` · `Code` jumping directly to target tabs), Swarm member activity & model assignments, plain-language review summaries, same-conversation archive replay, and safe inline audit cancellation.

> Both compiled UI bundles are committed to the repository so the plugin works immediately after install.

## Prerequisites

- **Node.js `>= 20`**
- **Google Antigravity** (Desktop App, IDE, or `agy` CLI)
- **At least one review backend**: OpenAI Codex CLI (ChatGPT OAuth or OpenAI API key) and/or an OpenAI-compatible API key (such as DeepSeek or OpenRouter)

## Installation

### Option 1: One-Command Installer (Recommended)

Clone the repository anywhere and run the cross-platform installer. It installs dependencies cleanly, preserves local data and host-specific rules, registers the plugin in Antigravity, and verifies both UI bundles and the MCP server.

**macOS / Linux:**

```bash
git clone https://github.com/AaronWu77/My-Workflow.git
cd My-Workflow
node scripts/install.mjs
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/AaronWu77/My-Workflow.git
cd My-Workflow
node scripts/install.mjs
```

### Option 2: Direct Clone into Antigravity Plugins

```bash
git clone https://github.com/AaronWu77/My-Workflow.git ~/.gemini/config/plugins/my-workflow
cd ~/.gemini/config/plugins/my-workflow
npm ci
```

After installing, **restart Antigravity** so the Control Center, Right Sidecar panel, and MCP tools load.

## Quick Start

1. **Configure your models** — Click **My Workflow** in the Antigravity left sidebar to open the Control Center, verify your ChatGPT OAuth or API provider, and choose your preferred models for Plan Review, Coding, and Code Review.
2. **Start a task naturally** — Ask Antigravity to build a feature, fix a bug, or refactor a module. My Workflow automatically guides the agent through clarification, `plan.md`, Codex plan review, `/swarm` coding, Codex code review, and final reporting.
3. **Watch progress live** — Open the **My Workflow** right sidecar pane in any conversation to monitor the 6-step pipeline, Swarm workers, plans, and review rounds in real time.
4. **Skip for trivial edits** — Include *"skip workflow"* in your prompt whenever you want a quick one-off change without running the full pipeline.

### Included Skills & Subagents

| Component | Type | Purpose |
| :--- | :--- | :--- |
| `my-workflow` | Skill | Auto-triggered 6-step Gemini × Codex engineering workflow |
| `codex` | Skill | Single-shot collaboration with Codex or configured API providers |
| `codex-review` | Skill | Standalone read-only code review against your working tree or diff |
| `codex-adversarial` | Skill | Adversarial design or architecture critique |
| `codex-rescue` | Skill & Subagent | Independent root-cause diagnosis or delegated implementation |
| `codex-reviewer` | Subagent | Dedicated read-only reviewer powering multi-round plan & code audits |

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/architecture-light.svg">
  <img alt="My Workflow Architecture" src="./assets/architecture-light.svg" width="100%">
</picture>

## Advanced & Maintainer Guide

<details>
<summary><strong>Installer &amp; Maintenance CLI Commands</strong></summary>

```bash
node scripts/install.mjs status                      # Read-only health check
node scripts/install.mjs --config-dir /custom/path   # Override ~/.gemini/config
node scripts/install.mjs --dry-run --json            # Preview install plan as JSON
node scripts/install.mjs update --check --json       # Check latest GitHub Release
node scripts/install.mjs update                      # Safe transactional update
node scripts/install.mjs storage --json              # Inspect jobs, archives & cache usage
node scripts/install.mjs storage --clean --clear-caches --dry-run --json
node scripts/install.mjs uninstall                   # Disable plugin in Antigravity config
node scripts/install.mjs uninstall --purge           # Disable and remove installed plugin files
```

</details>

<details>
<summary><strong>Supported Antigravity Native Models</strong></summary>

- **Gemini Helium**: `gemini-helium-{low,medium,high,xhigh}`
- **Gemini Hydrogen**: `gemini-4-hydrogen-{low,medium,high,xhigh}`
- **Gemini Neon**: `gemini-4-neon-{low,medium,high,xhigh}`
- **Gemini Carbon**: `gemini-4-carbon-{low,medium,high}`
- **Claude 5.5**: `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`
- **Orchestrator & Fixed Tiers**: `gemini-pro-orchestrator`, `gemini-pro-orchestrator-neon`, `pro`, `flash`, `flash_lite`

</details>

<details>
<summary><strong>Optional: SSH Remote Sync &amp; Host-Local Rules</strong></summary>

Sync verified local changes to another Antigravity host over SSH (`data/` and `rules/*.local.md` are never copied):

1. CLI flag: `npm run sync:remote -- --target user@192.0.2.10`
2. Environment variable: `MY_WORKFLOW_SYNC_TARGET=user@192.0.2.10`
3. Local gitignored file `data/sync.local.json`:

```json
{
  "target": "user@192.0.2.10"
}
```

Override the remote config path with `--remote-config-dir` or `MY_WORKFLOW_REMOTE_CONFIG_DIR` (defaults to `~/.gemini/config`).

To add machine-specific rules, copy [`rules/AGENTS.local.md.example`](./rules/AGENTS.local.md.example) to `rules/AGENTS.local.md` (gitignored and excluded from remote sync).

</details>

<details>
<summary><strong>Development, Testing &amp; Upgrading from v1.x / v2.x</strong></summary>

Rebuild UI bundles after editing anything under `mcp/ui/`, `mcp/build-ui.mjs`, or `scripts/lib/model-capabilities.mjs`:

```bash
npm run build:ui
npm test
npm run check:privacy
```

**Upgrading from v1.x / v2.x / v3.x to v3.3:**
- If upgrading from `v1.x`, stop any running `v1.x` `my-workflow` MCP or runner processes before upgrading.
- On first launch after upgrading, existing `providers.json` and `settings.json` are migrated automatically without modifying `credentials.json`.
- Restart Antigravity after upgrading so the `v3.3` MCP server and Sidecar load cleanly. See [CHANGELOG.md](./CHANGELOG.md) for full release notes.

</details>

## Acknowledgements

We gratefully acknowledge the open-source projects whose ideas, architecture, design language, and assets inspired **My Workflow** (all UI and workflow runtime code in this repository is independently written under MIT unless noted in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)):

- **[vacuityv/codex-plugin-antigravity](https://github.com/vacuityv/codex-plugin-antigravity)** *(MIT)* — Upstream Antigravity Codex runner, skills, and subagent integration architecture that evolved into My Workflow's built-in Codex runtime.
- **[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)** — Original inspiration for integrating OpenAI Codex CLI into agentic coding hosts for read-only reviews and delegated tasks.
- **[trynewthin/oh-my-tab](https://github.com/trynewthin/oh-my-tab)** — Visual design inspiration for the minimalist Dark/Light surface hierarchy, neutral palettes, Matte & Liquid Glass materials, dot-matrix LED headers, and subtle topographic contour backdrop.
- **[RMvdesi/obsidian-prism](https://github.com/RMvdesi/obsidian-prism)** — Interaction inspiration for earlier popover and capsule selector ergonomics (the current reasoning-effort control is My Workflow's original dot-matrix LED fader).
- **[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)** — Interaction inspiration for configuring multiple reasoning effort levels per model on a single row.
- **[lobehub/lobe-icons](https://github.com/lobehub/lobe-icons)** *(`@lobehub/icons-static-svg@1.107.0`, MIT)* — Offline vendor brand SVG icons (`gemini`, `claude`, `openai`, `deepseek`, `openrouter`).

## Documentation & License

- [CHANGELOG.md](./CHANGELOG.md) — Release history and migration notes
- [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) — Embedded third-party MIT notices & upstream attributions
- [SECURITY.md](./SECURITY.md) — Zero-secret design, permissions, and vulnerability reporting
- [CONTRIBUTING.md](./CONTRIBUTING.md) — Development workflow, coding conventions, and privacy checks
- [LICENSE](./LICENSE) — Released under the **MIT License**
