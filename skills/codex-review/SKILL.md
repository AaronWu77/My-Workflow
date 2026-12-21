---
name: codex-review
description: Run a read-only Codex code review of local git changes and return Codex's output verbatim.
disable-model-invocation: true
---

# Codex Read-Only Code Review (`/codex-review`)

Run a read-only OpenAI Codex (or configured API provider) code review of the current git repository changes and return stdout verbatim.

## Core Constraints

- **Strictly read-only**: Do **not** edit files, apply patches, or offer/attempt to fix findings.
- **Single-shot only**: Do **not** start a multi-agent swarm from this skill.
- **Verbatim output**: Return the runner's stdout verbatim — do not paraphrase, summarize, soften, or add extra commentary.

## Supported Flags

Forward the user's arguments directly to `codex-runner.mjs review`:

| Flag | Purpose |
|---|---|
| `--provider <id\|alias>` | Select ChatGPT or a configured API provider (omitting uses the saved default) |
| `--base <ref>` | Review branch diff against `<ref>` (e.g. `--base main`) |
| `--scope auto\|uncommitted\|branch` | Select diff scope (`auto` reviews uncommitted changes unless `--base` is set) |
| `--model <alias\|id>` | Override review model (ChatGPT default: `gpt-6.2-sol` / `sol`) |
| `--effort low\|medium\|high\|xhigh\|max` | Override reasoning effort (default: **`high`**; never downgrade to `low` unless explicitly requested) |
| `--raw` | Disable default anti-defensive `developer_instructions` |
| `--background` | Detach the review and return a Job ID immediately (default is foreground) |

## Execution

Run via `run_command` in the active workspace:

```bash
node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" review <user-flags>
```

- Pass the user's flags through unchanged (omit `<user-flags>` if none were provided).
- Return the command stdout verbatim (including its `[codex review | ...]` header and body).
- If `--background` was passed, tell the user to monitor progress in **`my_workflow_panel`** / **`my_workflow_settings`** (`额度与记录`) or check via:
  - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" status <job-id>`
  - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" result <job-id>`
- If the provider CLI or credentials are missing/unauthenticated, tell the user to configure them in **`my_workflow_settings`** (`模型与线路`) or run:
  - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" setup`
