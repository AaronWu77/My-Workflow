# Contributing to My Workflow

Thanks for contributing! My Workflow is built around a concise, high-trust Gemini × Codex engineering loop.

## Local Development

```bash
npm ci
npm run build:ui
npm test
```

- `npm ci` installs exact locked dependencies (Node 20 and Node 24 are both tested in CI).
- `npm run build:ui` bundles `mcp/ui/*` into `mcp/dist/panel.html` and `mcp/dist/settings.html`.
- `npm test` runs the panel, frontend, sync, and runtime test suites via Node's built-in test runner.

## Keep Built UI Bundles Committed

`mcp/dist/panel.html` and `mcp/dist/settings.html` are intentionally tracked in Git so users can install and run the plugin without running a build step. Whenever you edit anything under `mcp/ui/`, `mcp/build-ui.mjs`, or `scripts/lib/model-capabilities.mjs`, run `npm run build:ui` and commit the updated HTML bundles. CI enforces `git diff --exit-code mcp/dist`.

## Engineering Rules

- **Anti-defensive coding**: Trust internal types, module invariants, and confirmed caller contracts; fail fast when internal invariants break.
- **Boundary-only validation**: Validate strictly at external/IO boundaries (`providers.json`, `settings.json`, MCP Zod schemas, CLI flags, HTTP responses). Avoid speculative `try/catch` wrappers, redundant internal null guards, dead fallbacks, and unrequested compatibility shims.
- **No `innerHTML`**: Build DOM nodes safely via `el(...)` in `mcp/ui/**/*.js`.
- **Canonical lock order**: Any multi-file writer must acquire locks in strict order: `providers.lock` → data guard lock → `settings.lock`.
- **Plain language**: Keep docs, comments, error messages, and PR summaries concise and direct.

## Privacy Hygiene Before Committing

Never commit personal IP addresses, hostnames, usernames, home directory paths, or API secrets.

- Use RFC 5737 documentation addresses (for example `user@192.0.2.10`) in docs, examples, and tests.
- Keep `data/` and `rules/*.local.md` untracked.
- Edit `rules/AGENTS.local.md.example` only with generic, non-personal templates.
- CI scans tracked files for leaked personal identifiers on every push and pull request.
