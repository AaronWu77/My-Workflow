# Changelog

All notable changes to **My Workflow** are documented here.

## [3.3] - 2026-12-25

### Fixed

- **`native_http_chat` Budgets, Pagination, Graceful Wrap-Up & Plan Snapshot Gate (`scripts/lib/http-chat-engine.mjs`, `scripts/codex-audit.mjs`)**: Expanded exploration budgets to `120` tool calls / `60` turns / `8 MiB` context (`128` write tool calls / `60` write turns), upgraded `read_file` pagination to `800` lines / `64 KiB` byte-accurate UTF-8 slicing (rejecting continuation-byte offsets), added graceful read-only wrap-up when budgets or the `90s` deadline reserve are reached, enforced atomic batch preflight checks for write-mode tool calls, and added the fail-closed `detectUninspectedPlanReview` gate for non-inlined plan reviews.

### Changed

- **Hardware Pixel UI Overhaul (`mcp/ui/hardware.css`, `mcp/ui/visual-primitives.js`, `mcp/ui/app.js`, `mcp/ui/styles.css`, `mcp/ui/settings*`, `mcp/build-ui.mjs`)**: Unified Right Sidecar and Settings Control Center with a precision hardware-instrument pixel design language — outer `6px` `.hw-pane` precision chassis framed by 4-corner aiming reticles (`--hw-body-pad: 8px`, `4px` at `<= 420px`) with clipped absolute background canvases and matching initial loading skeleton; strict `<= 6px` `border-radius` hierarchy across `hardware.css`, `styles.css`, and `settings.css` (zero `>= 7px`, `999px`, or `%` radii); shared 5×5 dot-matrix pixel icon system (`PX_ICONS` / `buildPxIcon`, zero smooth-stroke or Unicode action glyphs) paired with tactile `.hw-key` keycaps and 8-step mechanical icon spin (`@keyframes hw-px-spin`, `steps(8, end)`) including explicit `st.syncing` binding on `.picker-refresh-btn` and distinct dialog close/model-removal labels; persistent keyed Canvas 2D 4-row optical LED meter engine (`OPTICAL_LED_PALETTES`, `paintOpticalLedMeter`, `createOpticalMeterManager`) inside fixed-height `.hw-meter-bezel.led-fader-shell` bezels (`24px` / `20px` `.sm`, DPR `>= 2`, critically-damped spring catch-up, in-place `ResizeObserver` repaints, `data-theme`/`data-palette` `MutationObserver`, Forced Colors system colors, mid-animation Reduced Motion snapping, and hidden-tab `beforematch` reveal) replacing legacy SVG dot-matrix meters; inverted solid active tabs (`--hw-primary-bg` / `--hw-primary-fg`) with Forced Colors bottom indicators; `.hw-px-rule` hardware dividers, `7px` square `.hw-led-sq` indicators (dark-only glow), stepped mono tags, 4-option WAI-ARIA review policy radio groups with immutable focus keys, clickable 3-cell Sidecar KPI strip, and the Settings Hardware Config Matrix for appearance controls.
- **README & Previews Updated (`README.md`, `README.zh-CN.md`, `assets/preview-dark.png`, `assets/preview-light.png`)**: Refreshed bilingual README documentation, release badges, and Dark/Light composite UI previews to showcase the `v3.3` hardware pixel chassis, 5×5 pixel icons, Canvas 2D optical LED meters, and expanded HTTP chat runtime.
- **Release bumped to `v3.3`** (`3.3.0` package SemVer across `package.json`, `package-lock.json`, `plugin.json`, `mcp/server.mjs`, `sidecars/workflow_panel/server-core.mjs`, `mcp/ui/app.js`, and `mcp/ui/settings.js`).

## [3.2] - 2026-12-24

### Added

- **Original Dot-Matrix LED Effort Fader (`mcp/ui/settings/slider-engine.js`, `picker.js`, `settings.css`)**: Replaced the legacy dual-skin Prism slider (`Starfield` / `Claude` dither + circular ball thumb) with My Workflow's original 4-row rounded dot-matrix LED fader with 5 canonical vendor accent palettes (`gemini`, `claude`, `openai`, `deepseek`, `custom`, all meeting WCAG AA `>= 4.5:1` contrast), deterministic pixel-dissolve trail, `16×24px` 3-LED vertical hardware fader thumb, zero idle rAF loop, bounded 1-shot layout retry, Canvas 2D `contextlost`/`contextrestored` recovery, and borderless `forced-colors` system-color fallback.

### Fixed

- **Right Sidecar Narrow-Width Topbar Alignment (`mcp/ui/app.js`, `mcp/ui/styles.css`)**: Kept `.topbar-meta-row` strictly single-row (`flex-wrap: nowrap`) across `280px`–`600px+` with uniform `28px` control heights, an `84px` readable floor for `.archive-select`, an independent `.topbar-archive-bar` row for `返回当前轮次`, and unpaired backtick cleanup in `cleanTaskDisplayTitle`.
- **Right Sidecar Capsule Tab Bar Wrapping (`mcp/ui/app.js`, `mcp/ui/styles.css`)**: Prevented `.tabbar` (`成员与模型动态` / `当前计划` / `审核记录`) from wrapping into a 2-row oval balloon in narrow sidecars by switching `.tabbar` to `flex-wrap: nowrap`, adding `.tab-label` ellipsis truncation, and placing the `@container (max-width: 360px)` tab-density override after base `.tab-btn` rules.

### Changed

- **Release bumped to `v3.2`** (`3.2.0` package SemVer across `package.json`, `package-lock.json`, `plugin.json`, `mcp/server.mjs`, `sidecars/workflow_panel/server-core.mjs`, `mcp/ui/app.js`, and `mcp/ui/settings.js`).

## [3.1] - 2026-12-22

### Added

- **Multi-Round Swarm Isolation & Tagged `[done]` Attribution (`scripts/lib/workflow-state.mjs`, `scripts/lib/telemetry.mjs`, `skills/my-workflow/SKILL.md`)**: Added shared `isNativeSwarmCodingKind` and `captureSwarmBoundary` helpers; `resetWorkflowState` continues blocking on any active member including `monitor`, while `initCodingPhase` rejects live non-auxiliary workers across `"inherit"` and `"native_swarm"` and records independent `codingRunId`, `startedAt`, and `swarmBoundary` while preserving `runStartedAt`. Added layered boundary isolation preventing stale pre-upgrade briefs from excluding reused role names, `runId` / `conversationId` parsing on `board.jsonl` with `[run:<codingRunId>]` stripping in `cleanAgentMessage`, positive/negative reused-role `[done]` validation, and native-only startup phase detection (`isStarting`, `startupMilestones`) keeping `visibleBoardEntries` member-filtered and never falsely activating on `"external_provider"`.
- **Authoritative Review Finding Counts (`scripts/lib/telemetry.mjs`)**: Added `roundCount`, `latestSeverityCounts`, `latestFindingsCount` (sum of structured `CRITICAL + HIGH + MEDIUM + LOW`, unaffected by `MAX_VIEWER_BYTES` truncation, falling back to `findings.length` only when `severityCounts` is `null`), and `latestBlockingCount` to `planSummary` and `codeSummary` in `buildDigest`.
- **Two-Digit Release Tag & Display Version Support (`v3.1`)**: Added 2-digit version display (`V3.1`) on the Control Center dot-matrix hero and 2-digit tag/semver parsing (`vX.Y` ↔ `X.Y.0`) across `updater.mjs`, `remote-sync-core.mjs`, and `.github/workflows/release.yml`.

### Changed

- **Control Center Hero & `save-pill` Lifecycle (`mcp/ui/visual-primitives.js`, `mcp/ui/settings*`)**: Removed the boxed dark `.settings-header` frame, visible `"My Workflow 总控中心"` heading, and `.version-pill` in favor of bare `MY WORKFLOW` + compact dot-matrix `V3.1` directly on the dot-matrix canvas (preserving `tablist` `aria-label`). Added persistent zero-shift floating `.save-pill` with smooth `justSaved` (`1800ms`) fade lifecycle, persistent dirty/error states, and disposal-safe async save batch settlement (`dispose()` clears timers, prevents post-dispose renders, and settles pending waiters). Simplified orchestration/provider/usage copy hierarchy and added review-round caps to the 2×2 「当前分工」 overview.
- **Sidecar Information Architecture (`mcp/ui/app.js`, `mcp/ui/styles.css`)**: Added frosted Task Identity Card (`cleanTaskDisplayTitle`), renamed `"6 步工作流"` to `"工作流"` with localized `计划 R/N` / `代码 R/N` badges, removed the `Base <sha>` badge, switched summary tiles (`计划审核` / `并行编码` / `代码审核`) to plain-Chinese final-round `formatVerdictDigest` outputs (keeping full `verdictTrail` in `title`), renamed `"子代理与动态"` to `"成员与模型动态"`, joined `renderSwarmCard` member rows strictly by `memberConvIds` + `swarmRunId` with startup-phase coordinator lines, and promoted model capsules and short `HH:MM` timestamps on agent cards.
- **Release bumped to `v3.1`** (`3.1.0` package SemVer across `package.json`, `package-lock.json`, `plugin.json`, `mcp/server.mjs`, `sidecars/workflow_panel/server-core.mjs`).

## [3.0.0] - 2026-12-22

### Added

- **Oh My Tab-Inspired Full Frontend UI Overhaul (Left Control Center & Right Sidecar)**: 100% original MIT-licensed minimalist UI across both `mcp/dist/settings.html` and `sidecars/workflow_panel/dist/panel.html` with strict Dark/Light theme synchronization, matched surface ladders across 4 palettes (`slate`, `neutral`, `sand`, `mauve`) and 2 materials (`matte`, `liquid-glass`), optional topographic contour background (`topo-contour`), WCAG-compliant contrast (`>= 4.5:1` text, `>= 3.0:1` interactive control borders & LED indicators across all 16 theme/palette/surface states), CSS-driven vendor pixel-mosaic dissolve tails (`--omt-pixel-color`), electronic dot-matrix LED banners (`MY WORKFLOW` in Control Center, live `STEP 1/6`..`STEP 6/6` / `DONE` / `IDLE` / `ARCHIVE` in Sidecar), `prefers-reduced-transparency` / `prefers-reduced-motion` / `forced-colors` support, and zero `.innerHTML` across all `mcp/ui/**/*.js`.
- **Persisted Unified Appearance Settings (`appearance`)**: Added `surfaceMaterial` (`matte` | `liquid-glass`), `backgroundEffect` (`none` | `topo-contour`), and `palette` (`slate` | `neutral` | `sand` | `mauve`) to `data/settings.json` with strict validation, v2.x backward compatibility, unified `enqueuePatch` save queuing in `controller.js`, and live ETag-invalidated sync to the Right Sidecar across live, archive, `no_workflow`, and `no_conversation` snapshots.
- **GitHub Release Auto-Check & One-Click Safe Transactional Updater (`scripts/lib/updater.mjs`, `scripts/lib/git-update-worker.mjs`)**: Added 6h immutable remote-only metadata cache (`update_cache.json`) with read-only fresh local eligibility recomputation, Mode A non-Git tarball updates (strict HTTPS host allowlist, 25 MiB limit, `SHA256SUMS.txt` `timingSafeEqual`, pre-extract `tar -tvzf` and post-extract symlink audits, TOCTOU `validateBeforeSwap`), and Mode B Git fast-forward updates executed inside a single lock-owning child worker (`1→2→3→4→5` including `update-admission.lock`) with canonical remote/commit/version verification, `provider.tx.json` recovery before snapshot, isolated post-merge `<txDir>/git-mod-<uuid>/` module graph loading, dry-migration `expectedPostHashes` pre-persistence, conflict-safe Git/external-state rollback (`GIT_RECOVERY_CONFLICT` preserving conflicting copies under `.my-workflow-tx/recovery-conflicts/<txId>/`), and universal active-job recovery guard.
- **Storage Recycle Manager ("存储回收站", `scripts/lib/storage.mjs`)**: Added strictly read-only `scanStorage()` and `cleanStorage({ dryRun: true })`, execution-time `state.lock`-protected live and pending-reset workflow protection (`collectLiveWorkflowProtectionLocked`), creation-to-archival `meta.runStartedAt` retention, `jobs-retention.lock` serialization across both `passed` and `failed` `recordCodingSliceResult` calls, lock-owned `reconcileLocked()`, explicit `hasJobSelector` exclusion for cache-only / archive-only cleanup, AND intersection of `keepLatestJobs` and `jobsOlderThanDays`, and payload-first `meta.json`-last deletion with retryable lock-failure tracking.
- **14 MCP Tools & Extended Installer CLI**: Added app-only `workflow_app_update` and `workflow_app_storage` MCP tools (`EXPECTED_MCP_TOOL_COUNT` updated from `12` to `14`), `appearance` support on settings save/reset, and `node scripts/install.mjs update` / `storage` CLI subcommands.

### Changed

- **Version bumped to `3.0.0`** across `package.json`, `package-lock.json`, `plugin.json`, `mcp/server.mjs`, `mcp/ui/app.js`, `mcp/ui/settings.js`, `sidecars/workflow_panel/server-core.mjs`, and docs.

## [2.5.1] - 2026-12-21

### Fixed

- **Isolate Transient Sync/Install Transactions Outside `plugins/`**: Moved all transient staging, backup, journal, and lock paths (`.my-workflow.staging`, `.my-workflow.backup`, `.my-workflow.ext-backup`, `.my-workflow.npm-staging`, `.my-workflow.npm-backup`, `.my-workflow.tx.json`, `.my-workflow-sync.lock`, `.my-workflow-data.lock`) out of `<configDir>/plugins/` into a sibling `<configDir>/.my-workflow-tx/` directory on the same filesystem via shared `resolvePluginTxPaths(configDir)`. This keeps `renameSync` atomic while preventing Antigravity's live `plugins/` watcher from scanning temporary staging/backup directories as duplicate ghost `My Workflow` sidebar entries.
- **Process Detection Alignment**: Updated `detectRunningScriptPids` to also match moved/deleted backup CWDs inside `<configDir>/.my-workflow-tx/.my-workflow.backup*`.

## [2.5.0] - 2026-12-21

### Added

- **Multi-Run Isolation & Same-Conversation Archive Replay**: `resetWorkflowState` now verifies prior Swarm members are `killed` before recording an exact `resetBoundary` (`boardSeq`, `memberConvIds`, `subagentConvIds`), isolating stale messages and reusing `plan.md` H1 as the primary `conversationTitle`. Committed archives under `workflow/archive/<archiveId>/` can be replayed via the current-conversation-only `<select class="archive-select">` dropdown with explicit `archiveDir` containment, `"历史只读"` badge, `"返回当前轮次"` button, automatic `"agents"` → `"plan"`/`"reviews"` tab switch, instant stale-snapshot unmount (`viewGen` isolation), and `404` auto-fallback.
- **Sidecar HTTP `304` Negotiation & Upgrade Self-Detection**: All Sidecar responses include `X-My-Workflow-Version: 2.5.0` and `Cache-Control: no-store`. Conditional polling sends `notModified=1` alongside `etag` so unchanged polls return HTTP `304 Not Modified` with an empty body (zero `res.json()` calls; legacy clients remain compatible with `200 { unchanged: true }`). `mcp/build-ui.mjs` injects `__MY_WORKFLOW_VERSION__` from `package.json` so the panel shows a top `.upgrade-banner` with `"立即刷新界面"` whenever the backend version diverges from the loaded UI.
- **Live Codex Audit Progress & `auditRunId`-Bound Cancel (`POST /api/cancel-audit`)**: Exposes authoritative `liveAudit` plus synthesized `kind: "audit"` cards with live `codex.log` activity summaries, a visibility-aware local 1s elapsed timer (`Xs`/`XmYYs`, zero network requests, never busts `304`), and 2-step inline cancel confirmation strictly bound to `auditRunId` (never `window.confirm`, sibling outside `.agent-header`, supports `504` timeout retry as `"重试中止"`).
- **Dual-Layer Locking, Startup Commit Barrier & Cross-Platform Process-Tree Termination**: Added synchronous `acquireLockSync` sharing `job.lock`, pre-allocated `queued` job cancellation tombstones, `GO\n` / EOF exit `130` startup commit barriers across `state.lock` and `job.lock`, POSIX process-group cleanup, Windows Kernel32 named Job Object support (`scripts/lib/win-job.{ps1,mjs}`), and unified exit code `130` across `codex_cli` and `native_http_chat` so cancelled audits never burn rounds.
- **Closed-Loop Remote Sync Bundle Verification**: `verifySidecarBundle(livePluginDir, expectedVersion)` validates `PANEL_VERSION`, the compiled `panel.html` version literal, and `handleSnapshot`, `handleAgentDetail`, and `handleCancelAudit` handlers on the created Sidecar handler factory.
- **R2+ Incremental Diff Focused Review & Resume Deduplication**: Kept `route.effort` unchanged across R1–R5 while adding single-read immutable Plan snapshots (`reviews/plan-snapshot-r<round>.md`, `planSha256`, `planContextComplete`) with inline R2+ Unified Diff and joint `.bak.<runId>` rollback; dual-condition Code R2+ plan-body omission (`planSha256` match + `planContextComplete === true`); tracked-file-inheriting two-tree Code diffs (`captureWorkspaceTreeSha` + `computeTwoTreeChanges` with `--dry-run` `GIT_OBJECT_DIRECTORY` isolation and 3-branch `delta === null` / `code_tree_diff` / `code_empty_delta` handling); strict `postTreeSha === preTreeSha` stability guard (`WORKSPACE_MUTATED_DURING_REVIEW`); Codex CLI zero-activity session-loss auto-retry once with a fresh `retryJobId` via `spawnAndAttachAuditRunner`; and `http-chat-engine.mjs` `git_diff` two-tree (`base_ref` + `head_ref`), `name_only` file-list pagination, `16 MiB` `maxBuffer`, and UTF-8 codepoint-safe byte-offset pagination (`offset_bytes` / `limit_bytes`).
- **Open-Source GitHub Plugin Distribution**: Added zero-dependency transactional cross-platform installer (`scripts/install.mjs` supporting `install`, `status`, `uninstall`, `--config-dir`, `--skip-npm`, `--dry-run`, `--purge`, `--json`), shared generic privacy scanner (`scripts/check-privacy.mjs` with `--git-tracked` and `--dir`), updated `.github/workflows/ci.yml` (dual HTML bundle tracking + sync verification, privacy scan, isolated installer smoke test), new `.github/workflows/release.yml` (version alignment, privacy-checked release archives via `gh release create`), `.github/ISSUE_TEMPLATE/*` and `.github/PULL_REQUEST_TEMPLATE.md`, `package.json` OSS metadata (`install:plugin`, `check:privacy`), and dual-theme architecture diagrams (`assets/architecture-light.svg`, `assets/architecture-dark.svg`).

### Changed

- **Shared Sync/Install Core & Unified Recovery (`scripts/lib/remote-sync-core.mjs`, `scripts/sync-remote.mjs`)**: Extracted `ALLOWLIST_ROOTS`, `collectPluginFiles`, and `buildPluginBundle` with configurable `checkFreshMtime`, enforced strict `readConfigSnapshot` (rejecting blank or malformed existing `config.json`), added explicit 3-state `configAction` (`"preserve" | "enable" | "disable"`), and extended `recoverInterruptedTransaction` across `.my-workflow-sync.lock` to cover both `plugin_swap` and in-place `npm_swap` journals.
- **Version bumped to `2.5.0`** across `package.json`, `package-lock.json`, `plugin.json`, `mcp/server.mjs`, and `sidecars/workflow_panel/server-core.mjs`.
- **Updated documentation** (`README.md`, `README.zh-CN.md`, `CHANGELOG.md`) for `https://github.com/AaronWu77/My-Workflow`, adding CI/Release/MIT/Node badges, dual-theme `<picture>` architecture diagrams, 1-command installer usage, R2+ incremental diff focused review docs, and `v2.5.0` architecture details (`sidecars/workflow_panel/dist/panel.html`, `toolCount: 12`).

## [2.4.0] - 2026-12-20

### Added

- **Conversation-Bound Sidecar Right Panel (`sidecars/workflow_panel/`)**: Migrated the Right Side Pane from an MCP App (`mcp/dist/panel.html`) to a native Antigravity Sidecar (`sidecar.json`, `main.mjs`, `server-core.mjs`, `dist/panel.html`) with `/preload.js`, native `window.sidecar.conversationId` binding, `toggleConversation` / `toggleAuxPane` linkages, and `--background` luminance dark/light theme sync via `MutationObserver`.

### Changed

- **Removed obsolete MCP panel artifacts**: Removed `mcp/dist/panel.html`, the `my_workflow_panel` MCP tool (MCP handshake now exposes `toolCount: 12`), and the unbound `⇄` conversation switcher popover.
- **Updated remote sync**: Added Sidecar bundle deployment and verification in `scripts/lib/remote-sync-core.mjs` and `scripts/sync-remote.mjs`.
- **Version bumped to `2.4.0`**.

## [2.3.0] - 2026-12-19

### Added

- **Dual-Skin 28px Optical Effort Slider & 368px Popover**: Upgraded the Left Control Center model picker (`mcp/ui/settings/picker.js`, `slider-engine.js`, `settings.css`) with automatic `Starfield` and `Claude` dither skins, pure-math 2/3 non-overlapping hysteresis, catch-up motion settling, a custom single-pointer state machine, and `prefers-reduced-motion` compliance.

### Changed

- **Settings card polish & version bump to `2.3.0`**.

## [2.2.0] - 2026-12-20

### Added

- **Antigravity-Grade Popover Model Picker & Cross-Engine 34px Capsule Slider**: Redesigned Step 3, Step 4, and Step 5 popover options into airy single-row items with theme-safe inline accent effort text, neutral selection fill, and a 34px glowing capsule groove reasoning slider (`progress()` with fallback, unified Blink/Gecko `17px` endpoint geometry, starlight specks, detent dots, zero redundant `.picker-slider-ticks` row), sharing `resolveTargetNativeFamilyEffort` for accurate native family effort previews.
- **MIT-Licensed Brand Vector SVG Icons & Pinned Provenance**: Embedded offline inline brand SVGs (`gemini-color.svg`, `claude-color.svg`, `openai.svg`, `deepseek-color.svg`, `openrouter.svg`) from `@lobehub/icons-static-svg@1.107.0` (`lobehub/lobe-icons`, MIT License) plus geometric UI icons constructed purely via `createElementNS` (zero `innerHTML`). Added `THIRD_PARTY_NOTICES.md` with verbatim MIT License text and included it in `scripts/sync-remote.mjs` `ALLOWLIST_ROOTS`.
- **Explicit-Only Right Panel Conversation Binding**: `my_workflow_panel` now returns `bound: true | false` with `focusedConversationId` derived strictly from explicit `args.conversationId`. Paired with an explicit `launchPhase` state machine (`"awaiting_launch" | "ready" | "failed"`), pending-transition isolation, bound-safe recovery, and a discreet polling-safe `⇄` popover switcher shown only when unbound.

### Changed

- **Removed cross-conversation focus bleed (`mcp/server.mjs`)**: Removed mutable server-wide `lastFocusedConversationId` and process-wide `ANTIGRAVITY_CONVERSATION_ID` fallback from `my_workflow_panel` and `workflow_app_refresh`; updated `skills/my-workflow/SKILL.md` (on-demand and Step 1 `intake`) to call `my_workflow_panel({ conversationId: "<Conversation ID>" })`.
- **Removed `<select class="conv-select">` dropdown** from the Right Side Pane top bar.
- **Version bumped to `2.2.0`** across `package.json`, `package-lock.json`, `plugin.json`, `mcp/server.mjs`, `mcp/ui/app.js`, `mcp/ui/settings.js`, and `scripts/lib/codex.mjs`.

## [2.1.0] - 2026-12-20

### Added

- **Unified Popover Model Picker + Native Range Reasoning Slider**: Replaced Step 3, Step 4, and Step 5 model/effort selects with an Antigravity-style `popover="auto"` picker (`mcp/ui/settings/picker.js`) featuring flat meaningful groups, progressive disclosure (`<details class="picker-more">` for `pro`/`flash`/`flash_lite` and custom model IDs), a real labeled `<input type="range">` reasoning slider with clickable step ticks, and commit-before-render drag deferral.
- **Clickable Tab 2 Default Effort Pills**: Enabled effort chips on provider model cards act as live buttons backed by lock-safe targeted `setModelDefaultEffort` (`workflow_app_save_provider` with `setModelEffort: { alias, effort }`), updating only `model.effort` without overwriting concurrent `baseUrl`/sibling-model edits or touching `credentials.json`.
- **Canonical 4-Tier Severity Rubric & Anti-Inflation Rules**: Extended `SEVERITY_OUTPUT_INSTRUCTIONS` in `scripts/codex-audit.mjs` with explicit `CRITICAL`/`HIGH`/`MEDIUM` (blocking) and `LOW` (non-blocking) criteria plus concrete-evidence, Round 2+ convergence-focus, and reviewer anti-defensive rules.
- **Authoritative Workspace-Inspection Telemetry & `UNINSPECTED_REVIEW` Guard**: `scripts/lib/http-chat-engine.mjs` persists `meta.workspaceInspection` strictly for workspace-scoped content reads (`read_file`, non-empty `search_text` with `filesScanned > 0 && hits.length > 0`, and non-empty `git_diff`, excluding `list_dir` and external `extraReadRoots`). `detectUninspectedCodeReview` in `scripts/codex-audit.mjs` validates explicit output refusals, HTTP Chat telemetry, and Codex CLI JSONL logs (with positive workspace-path validation rejecting metadata-only commands and external-only reads) and refuses to commit or burn rounds on uninspected code reviews.
- **Right Panel Convergence Trail**: Displays `.convergence-strip` at the top of the Reviews tab summarizing per-mode `severityCounts` and committed `verdict` independently (preserving `REVISE` with zero counts, historical `severityCounts: null`, and escalation tags).
- **Read-Only `runningMcpPids` Sync Notice & `.gitattributes`**: `scripts/lib/remote-sync-core.mjs` exports `detectRunningMcpPids` (returned on `applySyncBundle` after the handshake child exits), `scripts/sync-remote.mjs` writes a restart warning to stderr while keeping stdout pure JSON, and `.gitattributes` standardizes LF line endings.

### Changed

- **Version bumped to `2.1.0`** across `package.json`, `package-lock.json`, `plugin.json`, `mcp/server.mjs`, `mcp/ui/app.js`, `mcp/ui/settings.js`, and `scripts/lib/codex.mjs`.
- **Catalog-authoritative Tab 2 merge**: Stale `usageSnapshot` model rows no longer overwrite freshly saved provider models.

## [2.0.0] - 2026-12-20

### Breaking Changes & Migration Notes

- **Stop running v1.x processes before upgrading**: `providers.json` now uses schema `version: 2`, which prevents older provider writers from overwriting migrated records. Because older `saveSettings` writers could still touch `<storeDir>/settings.json`, quiesce/stop any running v1.x `my-workflow` MCP server or `codex-runner.mjs` processes before upgrading locally or running `npm run sync:remote`.
- **`+ 变体` cloning removed**: Each upstream model now lives on a single row (`{ alias, id, efforts: string[], effort: string | null }`). `suggestVariantAlias` has been removed from `mcp/ui/settings.js`.
- **Duplicate upstream model IDs rejected on new saves**: `saveProvider` enforces unique `alias` and unique `id` values per provider. During automated v1-to-v2 migration, compatible duplicate-`id` aliases merge conservatively while incompatible pairs (mixing reasoning-enabled and reasoning-disabled rows) abort before modifying any file.
- **Desensitized `scripts/sync-remote.mjs`**: Hardcoded remote targets have been removed. Provide a target via `--target`, `MY_WORKFLOW_SYNC_TARGET`, or gitignored `data/sync.local.json`.
- **Unknown HTTP Chat endpoints default conservatively on migration**: Legacy unknown HTTP models and un-mappable known-endpoint efforts (such as `max` on OpenRouter `openai/gpt-5`) migrate to `efforts: [], effort: null` so previously omitted `reasoning_effort` parameters are not silently injected.

### Added

- **DSH-style per-model multi-select reasoning efforts**: Configure checked `efforts[]` (`low`, `medium`, `high`, `xhigh`, `max`) and a single default `effort` per model row, with one-click auto-recommendation (`自动推荐`) and explicit `"未传推理参数"` support when zero efforts are checked.
- **Shared capability module (`scripts/lib/model-capabilities.mjs`)**: Zero-dependency module shared by backend and frontend (`esbuild`) providing canonical effort normalization, known endpoint mappings (DeepSeek, OpenRouter, Codex CLI), and strict execution-time membership checks (`resolveWireEffortForModel`).
- **Verified Antigravity native model slugs & Orchestrator IDs**:
  - `gemini-helium-{low,medium,high,xhigh}` (auto-migrated from legacy `gemini-4-helium-*`)
  - `gemini-4-hydrogen-{low,medium,high,xhigh}`
  - `gemini-4-neon-{low,medium,high,xhigh}`
  - `gemini-4-carbon-{low,medium,high}`
  - `claude-opus-5-5-{low,medium,high}` and `claude-sonnet-5-5-{low,medium,high}`
  - `gemini-pro-orchestrator` (`Orchestrator (Carbon)`), `gemini-pro-orchestrator-neon` (`Orchestrator (Neon)`), plus fixed tiers `pro`, `flash`, `flash_lite`.
- **Crash-safe transactional migration & remote upgrade**: Canonical lock ordering (`providers.lock` → data guard lock → `settings.lock`), `provider.tx.json` journaling across runtime settings, zero-secret locked snapshot reads, pre-swap validation, rollback restoring both contents and file absence, and a live remote MCP stdio handshake (`version: "2.0.0"`, `toolCount: 14`) before committing.
- **Route-drift protection for nullable effort**: `--expect-effort none` guards coding and review executions when a model omits reasoning parameters.
- **Open-source readiness**: MIT `LICENSE`, `.gitignore` (keeping `mcp/dist/*.html` tracked), bilingual `README.md` / `README.zh-CN.md`, `SECURITY.md`, `CONTRIBUTING.md`, `rules/AGENTS.local.md.example`, and cross-platform GitHub Actions CI (`ubuntu-latest` / `windows-latest`, Node 20 / 24).

### Changed

- **Modularized `mcp/ui/settings.js`**: Split into cohesive ES modules under `mcp/ui/settings/` (`constants`, `format`, `validation`, `controller`, `dialogs`, `render-orchestration`, `render-providers`, `render-usage`) with a thin re-export hub and zero `innerHTML` across `mcp/ui/**/*.js`.
- **Version bumped to `2.0.0`** across `package.json`, `package-lock.json`, `plugin.json`, `mcp/server.mjs`, `mcp/ui/app.js`, `mcp/ui/settings.js`, and `scripts/lib/codex.mjs`.

## [1.x] - Prior Releases

- Introduced the 6-step Gemini × Codex workflow (`codex-audit.mjs`), policy-driven plan/code review convergence (`converge_5` default), dual-engine execution (`codex_cli` for ChatGPT OAuth / OpenAI Responses and `native_http_chat` for DeepSeek / OpenRouter / compatible APIs), Left Control Center (`my_workflow_settings`), Right Live Panel (`my_workflow_panel`), SQLite usage aggregation (`node:sqlite` with `python3` fallback), and `codex-runner.mjs` / `/codex-*` standalone skills.
