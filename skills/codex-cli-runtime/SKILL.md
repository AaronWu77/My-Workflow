---
name: codex-cli-runtime
description: Internal contract for invoking `codex-runner.mjs` (dual-engine routing across `codex_cli` and `native_http_chat`, multi-provider model and effort routing, anti-defensive contract, session resume, and job tracking).
disable-slash-command: true
---

# Codex CLI Runtime Contract

All CLI calls go through one cross-platform Node entrypoint:

```bash
node "$HOME/.gemini/config/plugins/my-workflow/scripts/codex-runner.mjs" <command> [args…]
```

## Commands

| Command | Purpose | Supported Flags |
|---|---|---|
| `provider list`, `provider set-key <id>`, `provider set-default <id>` | Inspect destinations, read an API key from stdin, or select the default | IDs and provider aliases are accepted |
| `setup [--json]` | Verify engine readiness (`codex` CLI / HTTP API), auth, and active defaults | `--json`, `--provider <id\|alias>` |
| `config` | Read or update persistent plugin defaults | `--task-model astra\|sol`, `--review-model sol\|astra`, `--effort low\|medium\|high\|xhigh\|max`, `--anti-defensive on\|off` |
| `review` | Read-only git diff review (default `gpt-6.2-sol`) | `--provider <id\|alias>`, `--base <ref>`, `--scope auto\|uncommitted\|branch`, `--model`, `--effort`, `--raw`, `--background` |
| `adversarial-review` | Design-challenging review (default `gpt-6.2-sol`) | Same as `review`; trailing text = focus |
| `task` | Coding or root-cause task (default `gpt-6.3-astra`) | `--provider <id\|alias>`, `--write`, `--sandbox`, `--model`, `--effort`, `--resume <session-id>`, `--parent-job <job-id>`, `--resume-last`, `--raw`, `--background` |
| `status [job-id] [--all]` | Inspect foreground & background job history | `--all` |
| `result [job-id]` | Fetch final output of a completed job | Defaults to newest finished |
| `cancel [job-id]` | Terminate an active background job | Defaults to newest active |

## Invariants

- `--provider` selects the destination. The registry in `${CODEX_HOME:-~/.codex}/antigravity-plugin/providers.json` supplies the default and routes each provider exhaustively to `codex_cli` (`chatgpt_oauth` or `api_key` + `wireApi: "responses"`) or `native_http_chat` (`api_key` + `wireApi: "chat"`).
- Use **`my_workflow_settings`** (`模型与线路`) to create providers and discover/test models. Credentials live in `${CODEX_HOME:-~/.codex}/antigravity-plugin/credentials.json` (`0o600`).
- Resume (`--resume <session-id>`, `--parent-job <job-id>`, or `--resume-last`) checks exact equality of `providerId`, `baseUrl`, `model`, `cwd`, and compatible `kind` / `reviewScope`, failing fast on mismatch.
- **Unified Job Tracking**: Both foreground and background invocations are recorded under `${CODEX_HOME:-~/.codex}/antigravity-plugin/jobs/` (`0o600`) with `engine`, `providerId`, `providerLabel`, `baseUrl`, `model`, `effort`, elapsed time, token counts, and `sessionId`.
- **Anti-Defensive Default**: Unless `--raw` is passed (or turned off in `config`), the runner injects `developer_instructions` enforcing fail-fast internal invariants, surgical edits without dead shims, and concise non-hedging prose.
