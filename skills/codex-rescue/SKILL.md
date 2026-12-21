---
name: codex-rescue
description: Delegate a coding, debugging, or root-cause investigation task to Codex through the `codex-rescue` subagent and return its output verbatim.
disable-model-invocation: true
---

# Codex Rescue Delegation (`/codex-rescue`)

Hand a bounded coding, debugging, refactoring, or root-cause investigation task to OpenAI Codex (or a configured API provider) through the **`codex-rescue`** subagent.

## Core Constraints

- **Always delegate via `invoke_subagent`**: Call `invoke_subagent` with `TypeName: "codex-rescue"`. Do **not** solve the task inline first.
- **Single-shot subagent only**: Do **not** start a multi-agent swarm from this skill.
- **Verbatim output**: Return the `codex-rescue` subagent's output verbatim (including its `[codex task | ... | session=<id>]` header and body) with no paraphrasing or extra commentary.

## Routing Flags

Parse these execution controls from the user's arguments, strip them from the task prose, and forward them explicitly to the `codex-rescue` subagent:

| Flag | Forwarding Behavior |
|---|---|
| `--provider <id\|alias>` | Forward to select ChatGPT or a configured API provider (must match original provider when resuming) |
| `--write` | Enable `workspace-write` sandbox for file edits; omit for read-only diagnosis/investigation (default read-only unless edits are clearly requested) |
| `--model <alias\|id>` | Forward **only if explicitly requested** by the user; otherwise omit so `my_workflow_settings`'s `Task 主力模型` setting applies |
| `--effort low\|medium\|high\|xhigh\|max` | Forward **only if explicitly requested** by the user; otherwise omit so `my_workflow_settings`'s `默认思考强度` setting applies |
| `--resume <session-id>` | Continue a specific recorded Codex session ID |
| `--resume-last` | Continue the most recent recorded Codex task session in this workspace (mutually exclusive with `--resume <id>`) |
| `--raw` | Disable default anti-defensive `developer_instructions` (only if explicitly requested) |
| `--background` | Run detached and return a Job ID immediately (prefer for long multi-step edits) |

## Execution

1. Tighten the remaining task text only for clarity (concrete file paths, verbatim error output, verification goal, and trusted upstream invariants so Codex avoids defensive clutter — do not invent speculative requirements).
2. Invoke `invoke_subagent` with `TypeName: "codex-rescue"`, specifying the exact control flags above and the task prompt.
3. Return the subagent's output **verbatim**.
4. Follow-up guidance:
   - If `--background` was used, tell the user to monitor progress in **`my_workflow_panel`** / **`my_workflow_settings`** (`额度与记录`) or check via:
     - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" status <job-id>`
     - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" result <job-id>`
   - If the provider CLI or credentials are missing/unauthenticated, tell the user to configure them in **`my_workflow_settings`** (`模型与线路`) or run:
     - `node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" setup`
