---
name: codex
description: Single-shot collaboration with OpenAI Codex and configured API providers (ChatGPT OAuth, OpenAI Responses, DeepSeek/OpenRouter/compatible Chat Completions) for deep debugging, code implementation, code review, adversarial design critique, and quota/usage monitoring. Activate whenever the user asks to use Codex, review with Codex, delegate a task to Codex, check Codex quota/usage, or get a second opinion.
---

# Gemini × Codex Collaboration Skill

Use **OpenAI Codex** (or configured HTTP API providers) as a specialized engineering sub-model alongside Gemini for **single-shot delegation, reviews, and quota checks**. All CLI invocations go through the bundled Node runner (`codex-runner.mjs`), while live quota/token monitoring and provider routing live in **`my_workflow_settings`** (Left Sidebar) and **`my_workflow_panel`** (Right Side Pane).

```bash
RUNNER="$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs"
node "$RUNNER" <command> [args…]
```

> **Scope boundary**: This skill is strictly for single-shot Codex delegation, reviews, and quota monitoring. Do **not** launch a multi-agent swarm from this skill — multi-agent coding uses Antigravity's native `/swarm` under `my-workflow`.

## 1. Provider and Model Routing

Pass `--provider <id|alias>` to `task`, `review`, `adversarial-review`, or `setup` to select the destination for that invocation. Omitting it uses the saved default (`chatgpt`, alias `pro`).

Use **`my_workflow_settings`** (`模型与线路` tab) to configure an API destination, credentials, `wireApi` (`responses` -> `codex_cli`, or `chat` -> `native_http_chat`), retry policy, and model catalog. Each row maps a local alias to an upstream model ID with its checked reasoning efforts (`efforts[]`: `low`, `medium`, `high`, `xhigh`, `max`) and default `effort` (or empty `efforts[]` / `null` to omit reasoning parameters). For example, after configuring a provider named `deepseek` with model alias `reason`, run `node "$RUNNER" review --provider deepseek --model reason`. Use **`my_workflow_settings`** (`额度与记录` tab) to inspect quota/token usage or `设为默认` to switch routing for future invocations.

ChatGPT supports the following default models:

| Model | Shorthand | Default Role | Notes |
|---|---|---|---|
| **`gpt-6.3-astra`** | `astra` | Default for `task` | Configured via `my_workflow_settings` (`Task 主力模型`) |
| **`gpt-6.2-sol`** | `sol` | Default for `review` & `adversarial-review` | Configured via `my_workflow_settings` (`Review 审查模型`) |

- **Respect `my_workflow_settings` defaults**: **Do NOT pass `--model` or `--effort`** unless the user explicitly asks for a specific model or effort in their prompt. Omitting them lets `codex-runner.mjs` read the user's live choices (`Task 主力模型`, `Review 审查模型`, `默认思考强度`).
- **Anti-defensive mode**: Enabled by default in the runner (suppresses speculative `try/catch`, redundant internal null guards, dead compat shims, and hedging prose). Pass `--raw` only if the user explicitly wants unmodified defaults.

## 2. Commands & Flags

| User / Orchestrator Intent | Runner Command |
|---|---|
| Check CLI & auth setup | `node "$RUNNER" setup [--provider <id\|alias>] [--json]` |
| View / change default routing | `node "$RUNNER" config [--task-model astra\|sol] [--review-model sol\|astra] [--effort high] [--anti-defensive on\|off]` |
| Read-only code review | `node "$RUNNER" review [--provider <id\|alias>] [--base <ref>] [--scope auto\|uncommitted\|branch] [--raw] [--background]` |
| Adversarial design critique | `node "$RUNNER" adversarial-review [--provider <id\|alias>] [--base <ref>] [--scope auto\|uncommitted\|branch] "<specific risk focus>"` |
| Delegate diagnosis / coding | `node "$RUNNER" task [--provider <id\|alias>] [--write] [--raw] [--background] "<prompt>"` |
| Continue a prior Codex session | `node "$RUNNER" task [--provider <id\|alias>] --resume <session-id> [--parent-job <job-id>] [--write] "<follow-up>"` (or `--resume-last`) |
| Manage jobs | `node "$RUNNER" status [job-id] [--all]` / `result [job-id]` / `cancel [job-id]` |

## 3. User Slash Commands

Users can invoke dedicated Codex entrypoints directly from the `/` menu:

| Slash Command | Purpose |
|---|---|
| `/codex-review` | Read-only git diff review via `codex-runner.mjs review`, returning verbatim stdout. |
| `/codex-adversarial` | Read-only adversarial design review via `codex-runner.mjs adversarial-review`, with optional focus prompt. |
| `/codex-rescue` | Delegate a bounded coding or root-cause task through the `codex-rescue` subagent (`--write`, `--resume`, `--background`, etc.). |

## 4. Execution Best Practices

1. **Foreground vs Background**:
   - Short read-only checks or small diffs → run foreground.
   - Any `--write` task or deep multi-file investigation (typically 1–3 min) → pass `--background`, report the Job ID, or monitor with `status` / `result`.
2. **State Known Invariants Upfront (Anti-Defensive)**:
   - Before calling `task`, shape a tight prompt (see `gpt-5-prompting`): name target files, exact error output, and **internal invariants Codex can trust** so it writes clean, direct code without defensive clutter.
3. **Preserve Output & Session ID**:
   - Every run prints a compact header `[codex task | provider=... | model=... | effort=... | session=<id>]` followed by verbatim output. Keep `session=<id>` if follow-up turns are needed, and present findings faithfully without silently rewriting them.
4. **Quota & Recent Requests UI**:
   - When the user asks about Codex quota (`5h` / `7d`), API token consumption, or recent requests, call **`my_workflow_settings`** (`{ tab: "usage" }`) or **`my_workflow_panel`**.
