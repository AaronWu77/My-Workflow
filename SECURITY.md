# Security Policy

## Zero-Secret Public Boundary

My Workflow enforces a strict separation between public configuration/UI state and sensitive credentials:

- **Credential store isolation**: API keys and bearer secrets live exclusively in `<storeDir>/credentials.json` with restrictive file permissions (`0600`).
- **Zero-secret snapshots**: Public catalog readers and MCP UI snapshot endpoints (`my_workflow_settings`, `my_workflow_panel`) never load `credentials.json`.
- **Migration safety**: Legacy v1-to-v2 state migrations never read or rewrite `credentials.json`.
- **Secret redaction**: Runner previews, logs, and error outputs redact known active secrets before surfacing them to the UI or caller.

## Local-Only Data & Exclusion Hygiene

The following paths contain host-local state, credentials, or personal environment details and are excluded from both Git (`.gitignore`) and remote sync (`scripts/sync-remote.mjs`):

- `data/` (including `data/settings.json` and `data/sync.local.json`)
- `rules/*.local.md` (host-local rules; only `rules/AGENTS.local.md.example` is tracked)

External-state rollback backups created during remote upgrades are stored outside the plugin directory with `0600` file permissions and removed once the upgrade commits.

## Reporting a Vulnerability

If you discover a security issue (secret exposure, unsafe file permissions, command injection, or unintended sync behavior):

1. **Do not** open a public issue containing credentials, tokens, hostnames, or exploit payloads.
2. Report the issue privately through the repository's private security advisory channel (or contact the maintainers directly if advisories are not enabled on your fork).
3. Include affected version, reproduction steps, and impact summary.
4. Maintainers will acknowledge the report, evaluate impact, and coordinate a fix before public disclosure.
