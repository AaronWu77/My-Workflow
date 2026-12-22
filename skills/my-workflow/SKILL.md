---
name: my-workflow
description: Enforces the 6-step Gemini × Codex engineering workflow across all projects (clarify requirements, Plan v1, policy-driven Codex plan review up to 5 rounds with converge_5 default, native /swarm coding, up to 5-round Codex code review with Gemini fixes, anti-defensive coding, and plain-language reporting).
---

# My Workflow — 6-Step Gemini × Codex Execution Protocol

This skill **explicitly instructs and authorizes** you to call the native Antigravity `swarm` tool (`title`, `add`, `status`, `model`, `kill`, `post_message`, `read_board`, `swarm_wait`) during Step 4. **Never** use `/codex-swarm`, and **never** pass `--write` to Codex during Step 3 / Step 5 reviews (Step 4 external coding routes explicitly authorize `--write` via `codingRoute.runnerArgs`).

Keep `<Artifact Directory Path>/workflow/state.json` and `<Artifact Directory Path>/workflow/plan.md` as the single source of truth for the current conversation.

*(Plan Mode compatibility: This workflow runs best with Antigravity's Plan Mode toggle OFF so the Gemini main model drives all 6 steps. If Plan Mode is currently ON, finish Step 1–2a clarification first, then exit Plan Mode with instructions to run Steps 2b–6 starting from writing `plan.md`.)*

---

## Live Progress Tracking, Reset & Sidecar Panel (`codex-audit.mjs` & `my_workflow_panel`)

Update the authoritative workflow stage at each transition so the **My Workflow** live Sidecar Right Side Pane reflects current progress:

```text
node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-audit.mjs" step --state-dir "<Artifact Directory Path>/workflow" --stage <stage> [--note "<short note>"] [--confirm-disagreements]
```

*(Note: Double-quoted `"$HOME/..."` expands on both Windows PowerShell and POSIX shells; if `<PLUGIN_ROOT>` — two directories above this `SKILL.md` — differs from `$HOME/.gemini/config/plugins/my-workflow`, run `node "<PLUGIN_ROOT>/scripts/codex-audit.mjs"`, and on Windows PowerShell 5.1 never use `&&` or `||`.)*

To archive the current workflow (`state.json`, `plan.md`, `reviews/`) into `archive/` and start a clean new run in the same conversation:

```text
node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-audit.mjs" reset --state-dir "<Artifact Directory Path>/workflow" [--note "<reason>"]
```

Canonical 26 stages across the 6 pipeline steps:
- **Step 1 (需求接收)**: `intake`
- **Step 2 (澄清与初版计划)**: `clarify`, `plan_v1`
- **Step 3 (计划审核)**: `plan_codex_r1`, `plan_v2`..`plan_v5`, `plan_codex_r2`..`plan_codex_r5`, `plan_final`
- **Step 4 (Swarm 编码)**: `swarm_coding`
- **Step 5 (代码审核与精修)**: `code_gemini_init`, `code_codex_r1`, `code_gemini_fix1`..`code_gemini_fix4`, `code_codex_r2`..`code_codex_r5`, `code_gemini_final`
- **Step 6 (完成汇报)**: `done`

(`codex-audit.mjs plan` and `codex-audit.mjs code` automatically lock `state.json`, freeze the phase policy on Round 1, publish reviews into `reviews/`, validate canonical 4-tier `CRITICAL/HIGH/MEDIUM/LOW` severity + `SEVERITY_SUMMARY:` fail-closed, and emit `[my-workflow | mode=... | round=... | policy=... | verdict=... | next=FINALIZE_NOW|RUN_ROUND_<n> | baseline=... | severity=C../H../M../L..[ | escalation=...]]` headers.)

When the user asks to view workflow progress, active subagents, Swarm workers, current plan, or Codex review records, emit the native Sidecar panel link **`[My Workflow](sidecar://my-workflow/workflow_panel/)`** (per `ui-plugin-navigation`) so the user can open the conversation-bound Right Side Pane in one click. You may optionally call **`my_workflow_panel({ conversationId: "<Conversation ID>" })`** as a text-only workflow status lookup tool (it returns text + `structuredContent` summary without mounting an `aux_pane`). Global policies and model preferences are configured in **`my_workflow_settings`** (Left Sidebar).

---

## Step 1 & Step 2: Clarify Requirements & Draft Plan v1

1. Mark stage `intake` (then `clarify`) via `codex-audit.mjs step`, and surface the conversation-bound Sidecar panel link `[My Workflow](sidecar://my-workflow/workflow_panel/)` (optionally call `my_workflow_panel({ conversationId: "<Conversation ID>" })` for a text-only status check).
2. Inspect only the necessary codebase context read-only.
3. **Clarify before planning**: Ask concise, concrete questions (`ask_question` or plain text) to lock down:
   - Ambiguous requirements and out-of-scope boundaries;
   - Exact acceptance/verification criteria;
   - **Trusted upstream invariants** (guarantees provided by callers, schemas, or auth/config layers so implementation stays clean and free of defensive bloat).
   - **`ask_question` Anti-Drop Rule**: When clarifying via `ask_question`, invoke it directly with `<=3` short lines of context — NEVER precede `ask_question` with a long multi-section prose dump.
4. Wait for the user's answers before drafting the plan.
5. Write **Plan v1** to `<Artifact Directory Path>/workflow/plan.md` and mark `plan_v1`, listing:
   - Target files and concrete changes;
   - Trusted upstream invariants;
   - Non-overlapping file slices for Step 4 `/swarm` workers;
   - Verification commands.

---

## Step 3: Codex Adversarial Plan Review (Policy-Driven, Default `converge_5`, Max 5 Rounds)

Supported policies (4 selectable in UI): `converge_5` (default, 5轮智能收敛), `converge_3` (3轮智能收敛), `pass_early` (2轮智能收敛), `quick_1` (1轮快速模式). Legacy `strict_2` (2轮强制跑满（旧）) is automatically normalized to `pass_early` in global settings while remaining readable on historical runs. Blocking tiers: `CRITICAL`, `HIGH`, `MEDIUM` (`LOW` is non-blocking).

1. **Codex Plan Review Round `r` (starting at `r = 1`)**:
   Call `invoke_subagent` with `TypeName: "codex-reviewer"` to run:
   ```text
   node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-audit.mjs" plan --round <r> --state-dir "<Artifact Directory Path>/workflow" --file "<Artifact Directory Path>/workflow/plan.md"
   ```
2. Check `next=` and `escalation=` in the `[my-workflow | ...]` header:
   - If `next=RUN_ROUND_<r+1>`: mark `plan_v<r+1>`, **Gemini revises `plan.md`** (addressing blocking `CRITICAL/HIGH/MEDIUM` critiques, or documenting why a critique is rejected), then invoke Round `r + 1`.
   - If `next=FINALIZE_NOW`:
     - If `escalation=CONFIRM_WITH_USER`: **STOP and ask the user** to review the unresolved disagreements/blocking findings before coding. Only after user confirmation, finalize with:
       ```text
       node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-audit.mjs" step --state-dir "<Artifact Directory Path>/workflow" --stage plan_final --confirm-disagreements
       ```
       (`codex-audit.mjs step --stage plan_final` and `code` audit reject advancement with `PLAN_ESCALATION_CONFIRM_REQUIRED` unless `--confirm-disagreements` is confirmed.)
     - Otherwise (`escalation` absent / `NONE`): fix any minor `LOW` notes if needed, mark `plan_final`, and proceed to Step 4.
3. **Never exceed the policy cap** (max 5 rounds under `converge_5`). (`codex-audit.mjs` enforces `HARD_STOP` if you exceed the policy cap or call another round after `PASS` early-exit.)

---

## Step 4: Dual-Engine Code Implementation (Native `/swarm` or Configured External Coding Route)

1. Mark stage `swarm_coding` via `codex-audit.mjs step --stage swarm_coding [--slices <slice1,slice2>]` and inspect `codingRoute` (plus `swarmModelParam`) in the JSON stdout. If `!codingRoute.ok`, the command fails fast before mutating `state.json` — stop and fix the route in Control Center.
2. Dispatch strictly on `codingRoute.kind`:
   - **`inherit` or `native_swarm`**: Use native Antigravity `/swarm`:
     - Name the swarm with `swarm{action:"title", title:"<short task title>"}`.
     - If `swarmModelParam` is non-null, pass `model: swarmModelParam` when calling `swarm{action:"add", ...}`; if `null` (`inherit`), omit `model`.
     - **Git repo with >=2 parallel writer workers**: pass `workspace: "share"` and instruct each writer to commit its finished work on its shared branch.
     - **Single writer worker OR non-Git workspace**: pass `workspace: "inherit"`.
     - If `swarm_pane` / `swarm_monitor` are in your skill list for multi-worker runs, write `.system_generated/swarm/plan.json` and add `monitor`; end the spawn turn with `open_board` on its own line while waiting for workers.
     - **Land shared workspaces BEFORE `kill`**: Merge/land every `workspace: "share"` branch into the working tree and verify no merge conflicts remain before calling `swarm{action:"kill", name}`.
   - **`external_provider`** (`codex_cli` or `native_http_chat`): Execute each slice via `codex-runner.mjs` using `codingRoute.runnerArgs` **verbatim** plus mandatory `--files <csv> --slice <id> --run-started-at <codingPhase.runStartedAt>` (Step 4 external coding routes explicitly authorize `--write` via `codingRoute.runnerArgs`):
     - **Git repos**: bind each external writer to its own `git worktree add -b mw-code-<slice>-<id> <worktreePath> <baselineSha>`. After exit `0`, run `codex-runner.mjs integrate-git --job-id <jobId> --baseline <baselineSha> --worktree <worktreePath> --repo <repoDir> --files <csv> --slice <id> --run-started-at <codingPhase.runStartedAt>` (which validates the union of committed branch delta and working-tree/untracked delta against `allowedFiles`, commits verified changes, merges `--no-ff`, and writes `integrationReceipt` to `meta.json`). Only after `integrate-git` succeeds and `git status` is clean, remove the worktree and temp branch.
     - **Non-Git workspaces**: run external writers strictly sequentially (`codex-runner.mjs` isolates BOTH `codex_cli` and `native_http_chat` inside `<jobDir>/staging/`, checks ownership + live SHA-256 preconditions under a serialized workspace integration lock, journals immutable first backups into `<jobDir>/backups/manifest.json`, and writes `integrationReceipt` to `meta.json`).
     - **Mandatory Multi-Slice Persisted Gate**: record every slice result via:
       ```text
       node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-audit.mjs" step --state-dir "<Artifact Directory Path>/workflow" --stage swarm_coding --slice <id> --coding-result <passed|failed> --job-id <jobId>
       ```
       (`recordStep` and `validateAuditEligibility` block advancing to Step 5/6 with `CODING_GATE_ERROR` until every slice in `codingPhase.slices` has `status === "passed"` with a matching `integrationReceipt`.)
3. **Mandatory Self-Contained Worker Brief** (Swarm workers do NOT inherit plugin rules or MCPs):
   Every worker's `brief` MUST state:
   - Exact owned files/directories and files it must NOT touch;
   - Its Final Plan slice + **Trusted Upstream Invariants**;
   - **Anti-Defensive Coding Rules**: fail fast on broken internal invariants; validate only at real external/IO boundaries; no speculative `try/catch`, no redundant internal null/type checks, no dead fallback branches, no unrequested backwards-compatibility shims;
   - Exact verification/test commands and reporting format: when `codex-audit.mjs step --stage swarm_coding` returns `codingPhase.codingRunId`, instruct workers to report completion as `@coordinator [done] [run:<codingRunId>] <changed files and check output>` (otherwise `@coordinator [done] <changed files and check output>`).

---

## Step 5: Code Review & Fix Loop (Policy-Driven, Default `converge_5`, Max 5 Rounds)

Once all Swarm changes are landed in the workspace and finished writers are cleaned up, run this sequence without exceeding the policy cap (max 5 rounds under `converge_5`):

1. **5.1 Gemini Main Model Initial Review** (`--stage code_gemini_init`):
   Inspect the full diff/changed files and run tests/build. Clean up obvious bugs, integration issues, and any defensive bloat introduced by Swarm workers.
2. **5.2 Codex Subagent Review Round `r` (starting at `r = 1`)**:
   Call `invoke_subagent` with `TypeName: "codex-reviewer"` to run:
   ```text
   node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-audit.mjs" code --round <r> --state-dir "<Artifact Directory Path>/workflow" --plan "<Artifact Directory Path>/workflow/plan.md"
   ```
3. Check `next=` and `escalation=` in the `[my-workflow | ...]` header:
   - If `next=RUN_ROUND_<r+1>`:
     - Mark `code_gemini_fix<r>` (for `r = 1..4`): apply surgical fixes for valid blocking findings (`CRITICAL`/`HIGH`/`MEDIUM`) without adding defensive clutter, then invoke Codex Round `r + 1`.
   - If `next=FINALIZE_NOW`:
     - Proceed to **5.3 Gemini Main Model Final Fix + Self-Review (`--stage code_gemini_final`)**: apply final fixes (if any), run final tests/checks, and perform your own final audit covering:
       - All user requirements and Final Plan items are satisfied;
       - Verification checks genuinely passed after the final edit;
       - Zero overly defensive code, dead branches, or redundant guards remain.
     - If `escalation=GEMINI_FINALIZE_AND_DISCLOSE`: `codex-audit.mjs step --stage done` requires `code_gemini_final` to be recorded first, and you MUST explicitly disclose any remaining unresolved findings in Step 6.
     - **STOP Codex reviews immediately** — never exceed the policy cap. (`codex-audit.mjs step --stage done` enforces the active code policy and escalation gate before closing.)

---

## Step 6: Plain-Language Final Report ("说人话")

Mark stage `done` via `codex-audit.mjs step`, then report completion to the user in clear, everyday language covering:
1. **这次做成了什么**：用大白话直白说明实现的结果；
2. **核心改了哪些文件**：附上可点击的 `file://` 链接；
3. **多轮审核抓出并修掉了什么真问题**：概括关键修正（如有 `GEMINI_FINALIZE_AND_DISCLOSE` 触发，必须明确披露尚未完全收敛的遗留项）；
4. **实际验证结果**：只报你亲手跑过且真实通过的检查，并确认代码已清理冗余防御逻辑。
