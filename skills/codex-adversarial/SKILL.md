---
name: codex-adversarial
description: Run a read-only adversarial Codex review that challenges the implementation approach, assumptions, and design tradeoffs, returning output verbatim.
disable-model-invocation: true
---

# Codex Adversarial Design Review (`/codex-adversarial`)

Run a read-only **adversarial** OpenAI Codex (or configured API provider) review that challenges the chosen design and approach — not just a stricter pass for minor defects — and return stdout verbatim.

## Core Constraints

- **Strictly read-only**: Do **not** edit files, apply patches, or offer/attempt to fix findings.
- **Single-shot only**: Do **not** start a multi-agent swarm from this skill.
- **Preserve adversarial framing**: Keep the challenge focused on whether the approach is sound, what assumptions are unstated or fragile, where the design could fail under real-world conditions (auth, data loss, rollback, races, reliability, scale), and what simpler or safer alternatives exist.
- **Verbatim output**: Return the runner's stdout verbatim — do not weaken the framing, summarize, add commentary, or act on the findings.

## Supported Flags & Focus Text

Forward the user's flags and any trailing focus text directly to `codex-runner.mjs adversarial-review`:

| Flag / Argument | Purpose |
|---|---|
| `--provider <id\|alias>` | Select ChatGPT or a configured API provider (omitting uses the saved default) |
| `--base <ref>` | Review branch diff against `<ref>` (e.g. `--base main`) |
| `--scope auto\|uncommitted\|branch` | Select diff scope (`auto` reviews uncommitted changes unless `--base` is set) |
| `--model <alias\|id>` | Override review model (ChatGPT default: `gpt-6.2-sol` / `sol`) |
| `--effort low\|medium\|high\|xhigh\|max` | Override reasoning effort (default: **`high`**; never downgrade to `low` unless explicitly requested) |
| `--raw` | Disable default anti-defensive `developer_instructions` |
| `--background` | Detach the review and return a Job ID immediately (default is foreground) |
| `[focus ...]` | Optional trailing text passed as extra adversarial challenge focus |

## Execution

Run via `run_command` in the active workspace:

```bash
node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" adversarial-review <user-flags> [focus ...]
```

- Pass the user's flags and trailing focus text through unchanged (quote multi-word focus text cleanly when needed).
- Return the command stdout verbatim (including its `[codex adversarial-review | ...]` header and body).
- If `--background` was passed, tell the user to monitor progress in **`my_workflow_panel`** / **`my_workflow_settings`** (`额度与记录`) or check via:
  - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" status <job-id>`
  - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" result <job-id>`
- If the provider CLI or credentials are missing/unauthenticated, tell the user to configure them in **`my_workflow_settings`** (`模型与线路`) or run:
  - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" setup`
