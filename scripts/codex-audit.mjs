#!/usr/bin/env node
// Audit bridge, stage transition CLI, transactional reset, and policy-driven state machine guard for My Workflow.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createJsonlAccumulator, killPidTree } from "./lib/codex.mjs";
import {
  commitJobTerminalMeta,
  createJob,
  discardQueuedJob,
  jobsRoot,
  newJobId,
  paths as jobPaths,
  readMeta,
  readMetaUncached,
  readSession,
  resumeSession
} from "./lib/jobs.mjs";
import { buildCatalogFromSnapshot, capturePublicStateSnapshot, ensureMigrated, readStateSnapshotSync } from "./lib/providers.mjs";
import { readWorkflowSettings, resolveEffectiveCodingRoute, resolveEffectiveCodexRoute, resolveRuntimeContext } from "./lib/settings.mjs";
import {
  CANONICAL_SEVERITIES,
  SEVERITY_LINE_RE,
  SEVERITY_SUMMARY_RE,
  createEmptySeverityCounts,
  normalizeSeverity
} from "./lib/severity.mjs";
import {
  MAX_READ_FILE_BYTES,
  MAX_TOOL_CALLS,
  estimateRequiredReadCalls
} from "./lib/http-chat-engine.mjs";
import { buildWinJobSpawnSpec, makeWinJobName } from "./lib/win-job.mjs";
import {
  MAX_REVIEW_ROUNDS,
  attachAuditRunner,
  beginAudit,
  ensurePendingResetRecovered,
  evaluateReviewPhase,
  finishAudit,
  initCodingPhase,
  readState,
  recordCodingSliceResult,
  recordStep,
  resetWorkflowState,
  resolvePreCommitResetDir,
  spawnAndAttachAuditRunner,
  stageMeta,
  validateAuditEligibility
} from "./lib/workflow-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RUNNER_PATH = path.resolve(__dirname, "codex-runner.mjs");

const AUDIT_VALUE_FLAGS = new Set([
  "round",
  "state-dir",
  "file",
  "plan",
  "files",
  "provider"
]);

const STEP_VALUE_FLAGS = new Set(["state-dir", "stage", "note", "slices", "slice", "coding-result", "job-id"]);
const RESET_VALUE_FLAGS = new Set(["state-dir", "note"]);

function resolveRunnerPath() {
  const runnerPath = path.resolve(process.env.MY_WORKFLOW_RUNNER_PATH || DEFAULT_RUNNER_PATH);
  if (!fs.existsSync(runnerPath)) {
    process.stderr.write(`Missing companion runner: ${runnerPath}\n`);
    process.exit(1);
  }
  return runnerPath;
}

function parseFlags(
  tokens,
  allowedValueFlags,
  { allowDryRun = false, allowEmptyNote = false, allowConfirmDisagreements = false } = {}
) {
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith("--")) {
      process.stderr.write(`Unexpected positional argument: ${token}\n`);
      process.exit(1);
    }
    const eqIdx = token.indexOf("=");
    const name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    if (allowDryRun && name === "dry-run") {
      if (eqIdx !== -1) {
        process.stderr.write("Flag --dry-run does not take a value.\n");
        process.exit(1);
      }
      flags["dry-run"] = true;
      continue;
    }
    if (allowConfirmDisagreements && name === "confirm-disagreements") {
      if (eqIdx === -1) {
        flags["confirm-disagreements"] = true;
      } else {
        const rawBool = token.slice(eqIdx + 1).trim().toLowerCase();
        if (rawBool === "true") {
          flags["confirm-disagreements"] = true;
        } else if (rawBool === "false") {
          flags["confirm-disagreements"] = false;
        } else {
          process.stderr.write(`Invalid boolean value for --confirm-disagreements: ${token.slice(eqIdx + 1)}\n`);
          process.exit(1);
        }
      }
      continue;
    }
    if (!allowedValueFlags.has(name)) {
      process.stderr.write(`Unknown flag: --${name}\n`);
      process.exit(1);
    }
    const val = eqIdx === -1 ? tokens[++i] : token.slice(eqIdx + 1);
    if (val === undefined || (val === "" && !(allowEmptyNote && name === "note"))) {
      process.stderr.write(`Missing value for --${name}\n`);
      process.exit(1);
    }
    flags[name] = val;
  }
  return flags;
}

function parseArgs(argv) {
  const [mode, ...rest] = argv;
  const usageText = [
    "Usage:",
    "  codex-audit.mjs step --state-dir <dir> --stage <stage> [--note <text>] [--confirm-disagreements]",
    "  codex-audit.mjs reset --state-dir <dir> [--note <text>]",
    `  codex-audit.mjs <plan|code> --round <1..${MAX_REVIEW_ROUNDS}> --state-dir <dir> [--file <plan.md> | --plan <plan.md>] [--files <csv>] [--provider <id>] [--dry-run]`
  ].join("\n") + "\n";
  if (mode === "--help" || mode === "-h" || mode === "help") {
    process.stdout.write(usageText);
    process.exit(0);
  }
  if (mode === "step") {
    return {
      mode,
      flags: parseFlags(rest, STEP_VALUE_FLAGS, { allowEmptyNote: true, allowConfirmDisagreements: true })
    };
  }
  if (mode === "reset") {
    return { mode, flags: parseFlags(rest, RESET_VALUE_FLAGS, { allowEmptyNote: true }) };
  }
  if (mode !== "plan" && mode !== "code") {
    process.stderr.write(usageText);
    process.exit(1);
  }
  return { mode, flags: parseFlags(rest, AUDIT_VALUE_FLAGS, { allowDryRun: true }) };
}

function git(args, cwd, { allowNonZero = false } = {}) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.error) throw res.error;
  if (res.status !== 0 && !allowNonZero) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${(res.stderr || "").trim()}`);
  }
  return res.status === 0 ? (res.stdout ?? "").trim() : "";
}

function detectGitInfo(cwd) {
  const isGit = git(["rev-parse", "--is-inside-work-tree"], cwd, { allowNonZero: true }) === "true";
  const baselineSha = isGit ? git(["rev-parse", "HEAD"], cwd) || null : null;
  return { isGit, baselineSha };
}

function extractOutsideFenceLines(text) {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let bodyStart = 0;
  let inspectedHeaders = 0;
  while (bodyStart < lines.length && inspectedHeaders < 6) {
    const trimmed = lines[bodyStart].trim();
    if (!trimmed) {
      bodyStart++;
      continue;
    }
    if (/^\[(?:my-workflow|codex(?:\s+\w+)?)\s*\|[^\]]+\]$/i.test(trimmed)) {
      bodyStart++;
      inspectedHeaders++;
      continue;
    }
    break;
  }

  const out = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = bodyStart; i < lines.length; i++) {
    const rawLine = lines[i];
    if (fenceChar) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rawLine);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch && !(fenceMatch[1][0] === "`" && fenceMatch[2].includes("`"))) {
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      continue;
    }
    const trimmed = rawLine.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export function parseVerdict(text) {
  const lines = extractOutsideFenceLines(text);
  if (lines.length === 0) return null;
  const match = lines[lines.length - 1].match(/^`?VERDICT:\s*(PASS|REVISE)`?$/);
  return match ? match[1] : null;
}

export function analyzeReviewOutput(text) {
  const lines = extractOutsideFenceLines(text);
  if (lines.length === 0) {
    return {
      ok: false,
      errorCode: "MISSING_VERDICT",
      errorMessage: "exited 0 without a final VERDICT: PASS or VERDICT: REVISE line",
      rawVerdict: null,
      verdict: null,
      summaryCounts: null,
      lineCounts: createEmptySeverityCounts(),
      counts: createEmptySeverityCounts(),
      blockingCount: 0
    };
  }

  const lastLine = lines[lines.length - 1];
  const verdictMatch = lastLine.match(/^`?VERDICT:\s*(PASS|REVISE)`?$/);
  const rawVerdict = verdictMatch ? verdictMatch[1] : null;
  if (!rawVerdict) {
    return {
      ok: false,
      errorCode: "MISSING_VERDICT",
      errorMessage: "exited 0 without a final VERDICT: PASS or VERDICT: REVISE line",
      rawVerdict: null,
      verdict: null,
      summaryCounts: null,
      lineCounts: createEmptySeverityCounts(),
      counts: createEmptySeverityCounts(),
      blockingCount: 0
    };
  }

  const bodyLines = lines.slice(0, -1);
  const summaryLineIndexes = [];
  for (let i = 0; i < bodyLines.length; i++) {
    if (/^`?SEVERITY_SUMMARY\b/i.test(bodyLines[i])) {
      summaryLineIndexes.push(i);
    }
  }

  if (summaryLineIndexes.length !== 1 || summaryLineIndexes[0] !== bodyLines.length - 1) {
    return {
      ok: false,
      errorCode: "INVALID_SEVERITY_FORMAT",
      errorMessage:
        summaryLineIndexes.length === 0
          ? "missing terminal SEVERITY_SUMMARY: CRITICAL=<n> HIGH=<n> MEDIUM=<n> LOW=<n> line before VERDICT"
          : summaryLineIndexes.length > 1
            ? "duplicated SEVERITY_SUMMARY line"
            : "SEVERITY_SUMMARY line must appear immediately before VERDICT",
      rawVerdict,
      verdict: null,
      summaryCounts: null,
      lineCounts: createEmptySeverityCounts(),
      counts: createEmptySeverityCounts(),
      blockingCount: 0
    };
  }

  const summaryMatch = SEVERITY_SUMMARY_RE.exec(bodyLines[bodyLines.length - 1]);
  if (!summaryMatch) {
    return {
      ok: false,
      errorCode: "INVALID_SEVERITY_FORMAT",
      errorMessage: "malformed SEVERITY_SUMMARY line; expected SEVERITY_SUMMARY: CRITICAL=<n> HIGH=<n> MEDIUM=<n> LOW=<n>",
      rawVerdict,
      verdict: null,
      summaryCounts: null,
      lineCounts: createEmptySeverityCounts(),
      counts: createEmptySeverityCounts(),
      blockingCount: 0
    };
  }

  const summaryCounts = {
    CRITICAL: Number(summaryMatch[1]),
    HIGH: Number(summaryMatch[2]),
    MEDIUM: Number(summaryMatch[3]),
    LOW: Number(summaryMatch[4])
  };
  if (!Object.values(summaryCounts).every((n) => Number.isSafeInteger(n) && n >= 0)) {
    return {
      ok: false,
      errorCode: "INVALID_SEVERITY_FORMAT",
      errorMessage: "SEVERITY_SUMMARY counts must be non-negative safe integers",
      rawVerdict,
      verdict: null,
      summaryCounts: null,
      lineCounts: createEmptySeverityCounts(),
      counts: createEmptySeverityCounts(),
      blockingCount: 0
    };
  }

  const lineCounts = createEmptySeverityCounts();
  for (let i = 0; i < bodyLines.length - 1; i++) {
    const sevMatch = SEVERITY_LINE_RE.exec(bodyLines[i]);
    if (!sevMatch) continue;
    const tier = normalizeSeverity(sevMatch[1]);
    if (tier) lineCounts[tier]++;
  }

  const counts = createEmptySeverityCounts();
  for (const tier of CANONICAL_SEVERITIES) {
    counts[tier] = Math.max(lineCounts[tier], summaryCounts[tier]);
  }
  const blockingCount = counts.CRITICAL + counts.HIGH + counts.MEDIUM;
  const verdict = rawVerdict === "PASS" && blockingCount > 0 ? "REVISE" : rawVerdict;

  return {
    ok: true,
    errorCode: null,
    errorMessage: null,
    rawVerdict,
    verdict,
    summaryCounts,
    lineCounts,
    counts,
    blockingCount
  };
}

const MAX_INLINE_PLAN_BUDGET = 18000;
const SHA1_HEX_RE = /^[0-9a-f]{40}$/i;
const EXPECTED_RESUME_ERROR_RE =
  /^(?:Invalid --parent-job ID\.|Parent job |This session predates |Resume (?:destination|working directory|model|job kind|reviewScope) |No completed recorded session )/;
const RESUME_FAILURE_RE =
  /session.*not found|conversation.*not found|could not resume|no rollout found|unknown session|thread.*not found/i;

function computeSha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function formatInlinePlanSectionFromText(planPath, planText, r1Context, label) {
  const inlineLimit = Math.max(4000, MAX_INLINE_PLAN_BUDGET - (r1Context ? r1Context.length : 0));
  const inlined = planText.length <= inlineLimit;
  return {
    inlined,
    section: inlined
      ? `${label} (${planPath}):\n\n${planText}`
      : `Read the full plan document directly from: ${planPath}`
  };
}

const SEVERITY_OUTPUT_INSTRUCTIONS = [
  "Severity tagging & terminal output contract (strictly required):",
  "- Tag every finding with `- [CRITICAL]`, `- [HIGH]`, `- [MEDIUM]`, or `- [LOW]` (never use P0/P1/P2/P3).",
  "- CRITICAL, HIGH, and MEDIUM are blocking tiers; LOW is non-blocking.",
  "- Canonical 4-tier severity rubric:",
  "  - CRITICAL (blocking): data loss/corruption, credential/secret leak, security/access-control bypass, deadlock/crash breaking core workflows, or direct contradiction of core user requirements.",
  "  - HIGH (blocking): reproducible logic bug on normal paths, broken module/API/storage contract, regression breaking existing behavior, missing validation at an external/IO boundary, or omitted core plan requirement.",
  "  - MEDIUM (blocking): concrete edge-case defect, incomplete error recovery or state synchronization, missing test coverage for a critical invariant, or clear anti-defensive violation (swallowing errors, dead fallback branches) hurting maintainability.",
  "  - LOW (non-blocking): naming/comment/formatting preference, minor duplication, or purely theoretical concerns without a concrete trigger path.",
  "- Anti-inflation rules:",
  "  1. Every CRITICAL / HIGH finding MUST state a concrete trigger path and observable consequence (and exact `file:line` evidence in code reviews); speculative 'what-if' hypotheses belong in LOW or should be omitted.",
  "  2. Round 2+ convergence focus: in Round 2+, verify prior-round fixes and regressions introduced by those fixes. Newly discovered genuine blocking findings (CRITICAL, HIGH, or MEDIUM) backed by a concrete trigger path and observable consequence are still allowed, but do NOT introduce unrelated pre-existing stylistic findings (LOW) or speculative nitpicks to stall convergence.",
  "  3. Reviewer anti-defensive alignment: do NOT request redundant null/type guards or speculative try/catch around trusted internal invariants.",
  "- End your response with these exact two final lines (no trailing commentary after VERDICT):",
  "  `SEVERITY_SUMMARY: CRITICAL=<n> HIGH=<n> MEDIUM=<n> LOW=<n>`",
  "  `VERDICT: PASS` (only if `CRITICAL=0 HIGH=0 MEDIUM=0`) or `VERDICT: REVISE` (whenever `CRITICAL + HIGH + MEDIUM > 0`)."
];

const SEVERITY_RESUME_REMINDER = [
  "Output contract reminder (resumed Round 2+):",
  "- Tag findings `- [CRITICAL]`, `- [HIGH]`, `- [MEDIUM]` (blocking), or `- [LOW]` (non-blocking). Never use P0-P3.",
  "- Focus on prior-round fixes and regressions; new blocking findings need a concrete trigger path, observable consequence, and exact `file:line` in code reviews. Do not add unrelated LOW nitpicks or anti-defensive requests on trusted invariants.",
  "- End with exact final two lines:",
  "  `SEVERITY_SUMMARY: CRITICAL=<n> HIGH=<n> MEDIUM=<n> LOW=<n>`",
  "  `VERDICT: PASS` (only if C=H=M=0) or `VERDICT: REVISE`."
];

function resolvePathPreserveCase(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const missing = [];
    let cur = resolved;
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      missing.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync.native(cur), ...missing);
      } catch {
        // Walk up until an existing ancestor is found.
      }
    }
  }
}

function buildWorkflowArtifactExcludeSpecs(repoTopRaw, stateDir) {
  if (typeof stateDir !== "string" || !stateDir.trim()) return [];
  const realTop = resolvePathPreserveCase(repoTopRaw);
  const realState = resolvePathPreserveCase(stateDir);
  const cmpRel = path.relative(normalizeComparePath(realTop), normalizeComparePath(realState));
  if (cmpRel.startsWith("..") || path.isAbsolute(cmpRel)) return [];
  let rel = "";
  if (cmpRel) {
    const topParts = realTop.replace(/[\\/]+$/, "").split(/[\\/]+/);
    const stateParts = realState.replace(/[\\/]+$/, "").split(/[\\/]+/);
    rel = stateParts.slice(topParts.length).join("/");
  }
  const prefix = rel ? `${rel}/` : "";
  return [
    { glob: false, path: `${prefix}state.json` },
    { glob: true, path: `${prefix}state.json.*.tmp` },
    { glob: false, path: `${prefix}state.lock` },
    { glob: true, path: `${prefix}state.lock.*` },
    { glob: true, path: `${prefix}state.lock.*/**` },
    { glob: true, path: `${prefix}reviews/.tmp-*` },
    { glob: true, path: `${prefix}reviews/plan-round-*.md` },
    { glob: true, path: `${prefix}reviews/plan-round-*.md.bak.*` },
    { glob: true, path: `${prefix}reviews/code-round-*.md` },
    { glob: true, path: `${prefix}reviews/code-round-*.md.bak.*` },
    { glob: true, path: `${prefix}reviews/plan-snapshot-r*.md` },
    { glob: true, path: `${prefix}reviews/plan-snapshot-r*.md.bak.*` }
  ];
}

export function captureWorkspaceTreeSha(cwd, { dryRun = false, stateDir = null } = {}) {
  const noop = () => {};
  const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: 15_000
  });
  if (inside.error || inside.status !== 0 || (inside.stdout || "").trim() !== "true") {
    return { treeSha: null, tempObjectDir: null, cleanup: noop };
  }

  const tmpIndex = path.join(os.tmpdir(), `mw-git-index-${process.pid}-${crypto.randomUUID()}`);
  let tmpObjDir = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (tmpObjDir) {
      fs.rmSync(tmpObjDir, { recursive: true, force: true });
    }
  };

  try {
    const indexPathRes = spawnSync("git", ["rev-parse", "--git-path", "index"], {
      cwd,
      encoding: "utf8",
      shell: false,
      timeout: 15_000
    });
    if (indexPathRes.error || indexPathRes.status !== 0) {
      cleanup();
      return { treeSha: null, tempObjectDir: null, cleanup: noop };
    }
    const rawRealIndex = (indexPathRes.stdout || "").trim();
    const realIndex = path.isAbsolute(rawRealIndex) ? rawRealIndex : path.resolve(cwd, rawRealIndex);

    let artifactExcludeSpecs = [];
    if (typeof stateDir === "string" && stateDir.trim()) {
      const topRes = spawnSync("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        encoding: "utf8",
        shell: false,
        timeout: 15_000
      });
      if (!topRes.error && topRes.status === 0) {
        const repoTopRaw = (topRes.stdout || "").trim();
        artifactExcludeSpecs = buildWorkflowArtifactExcludeSpecs(repoTopRaw, stateDir);
      }
    }

    const gitEnv = {
      ...process.env,
      GIT_INDEX_FILE: tmpIndex,
      GIT_TERMINAL_PROMPT: "0"
    };

    if (dryRun) {
      const objPathRes = spawnSync("git", ["rev-parse", "--git-path", "objects"], {
        cwd,
        encoding: "utf8",
        shell: false,
        timeout: 15_000
      });
      if (objPathRes.error || objPathRes.status !== 0) {
        cleanup();
        return { treeSha: null, tempObjectDir: null, cleanup: noop };
      }
      const rawRealObjects = (objPathRes.stdout || "").trim();
      const realObjects = path.isAbsolute(rawRealObjects) ? rawRealObjects : path.resolve(cwd, rawRealObjects);
      tmpObjDir = path.join(os.tmpdir(), `mw-git-obj-${process.pid}-${crypto.randomUUID()}`);
      fs.mkdirSync(tmpObjDir, { recursive: true });
      gitEnv.GIT_OBJECT_DIRECTORY = tmpObjDir;
      gitEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = [realObjects, process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES]
        .filter(Boolean)
        .join(path.delimiter);
    }

    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tmpIndex);
      // Use a non-zero epoch timestamp (1s) so Git's racy-index check (timestamp.sec != 0 && timestamp <= ce.mtime)
      // always re-hashes same-second, same-size working-tree edits.
      fs.utimesSync(tmpIndex, 1, 1);
    } else {
      const hasHead =
        spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
          cwd,
          encoding: "utf8",
          shell: false,
          timeout: 15_000,
          env: gitEnv
        }).status === 0;
      if (hasHead) {
        const readRes = spawnSync("git", ["read-tree", "HEAD"], {
          cwd,
          encoding: "utf8",
          shell: false,
          timeout: 15_000,
          env: gitEnv
        });
        if (readRes.error || readRes.status !== 0) {
          cleanup();
          return { treeSha: null, tempObjectDir: null, cleanup: noop };
        }
      }
    }

    const addArgs =
      artifactExcludeSpecs.length > 0
        ? [
            "add",
            "-A",
            "--",
            ":(top)",
            ...artifactExcludeSpecs.map((s) => (s.glob ? `:(top,exclude,glob)${s.path}` : `:(top,exclude)${s.path}`))
          ]
        : ["add", "-A"];
    const addRes = spawnSync("git", addArgs, {
      cwd,
      encoding: "utf8",
      shell: false,
      timeout: 15_000,
      env: gitEnv
    });
    if (addRes.error || addRes.status !== 0) {
      cleanup();
      return { treeSha: null, tempObjectDir: null, cleanup: noop };
    }

    if (artifactExcludeSpecs.length > 0) {
      const rmRes = spawnSync(
        "git",
        [
          "rm",
          "-rf",
          "--cached",
          "--ignore-unmatch",
          "--",
          ...artifactExcludeSpecs.map((s) => (s.glob ? `:(top,glob)${s.path}` : `:(top)${s.path}`))
        ],
        {
          cwd,
          encoding: "utf8",
          shell: false,
          timeout: 15_000,
          env: gitEnv
        }
      );
      if (rmRes.error || rmRes.status !== 0) {
        cleanup();
        return { treeSha: null, tempObjectDir: null, cleanup: noop };
      }
    }

    const writeRes = spawnSync("git", ["write-tree"], {
      cwd,
      encoding: "utf8",
      shell: false,
      timeout: 15_000,
      env: gitEnv
    });
    const treeSha = !writeRes.error && writeRes.status === 0 ? (writeRes.stdout || "").trim().toLowerCase() : "";
    if (!SHA1_HEX_RE.test(treeSha)) {
      cleanup();
      return { treeSha: null, tempObjectDir: null, cleanup: noop };
    }

    return {
      treeSha,
      tempObjectDir: dryRun ? tmpObjDir : null,
      cleanup: dryRun ? cleanup : noop
    };
  } catch (err) {
    cleanup();
    if (
      err?.code === "ENOENT" ||
      err?.code === "EACCES" ||
      err?.code === "EPERM" ||
      err?.code === "EBUSY" ||
      err?.code === "EXDEV" ||
      err?.code === "ENOTDIR" ||
      err?.code === "EISDIR"
    ) {
      return { treeSha: null, tempObjectDir: null, cleanup: noop };
    }
    throw err;
  } finally {
    fs.rmSync(tmpIndex, { force: true });
    fs.rmSync(`${tmpIndex}.lock`, { force: true });
  }
}

export function computeTwoTreeChanges(prevTreeSha, currentTreeSha, cwd, { tempObjectDir = null } = {}) {
  if (
    typeof prevTreeSha !== "string" ||
    !SHA1_HEX_RE.test(prevTreeSha) ||
    typeof currentTreeSha !== "string" ||
    !SHA1_HEX_RE.test(currentTreeSha)
  ) {
    return null;
  }

  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0"
  };
  if (tempObjectDir) {
    const objPathRes = spawnSync("git", ["rev-parse", "--git-path", "objects"], {
      cwd,
      encoding: "utf8",
      shell: false,
      timeout: 15_000,
      env: gitEnv
    });
    if (objPathRes.error || objPathRes.status !== 0) return null;
    const rawRealObjects = (objPathRes.stdout || "").trim();
    const realObjects = path.isAbsolute(rawRealObjects) ? rawRealObjects : path.resolve(cwd, rawRealObjects);
    gitEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = [
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
      realObjects,
      tempObjectDir
    ]
      .filter(Boolean)
      .join(path.delimiter);
  }

  for (const sha of [prevTreeSha, currentTreeSha]) {
    const typeRes = spawnSync("git", ["cat-file", "-t", sha], {
      cwd,
      encoding: "utf8",
      shell: false,
      timeout: 15_000,
      env: gitEnv
    });
    if (typeRes.error || typeRes.status !== 0 || (typeRes.stdout || "").trim() !== "tree") {
      return null;
    }
  }

  const diffRes = spawnSync("git", ["diff", "--name-only", "-z", prevTreeSha, currentTreeSha], {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    env: gitEnv
  });
  if (diffRes.error || diffRes.status !== 0) {
    return null;
  }
  const changedFiles = (diffRes.stdout || "").split("\0").filter(Boolean);
  return {
    empty: changedFiles.length === 0,
    changedFiles
  };
}

function computePlanDiff(prevSnapPath, curSnapPath) {
  const res = spawnSync("git", ["diff", "--no-index", "--no-color", "--unified=3", "--", prevSnapPath, curSnapPath], {
    encoding: "utf8",
    shell: false,
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024
  });
  if (res.error) {
    if (
      res.error.code === "ENOBUFS" ||
      res.error.code === "ENOENT" ||
      res.error.code === "EACCES" ||
      res.error.code === "EPERM" ||
      res.error.code === "ETIMEDOUT"
    ) {
      return null;
    }
    throw res.error;
  }
  if (res.status !== 0 && res.status !== 1) return null;
  return res.stdout || "";
}

function isExpectedResumeFallbackError(err) {
  return (
    err?.code === "ENOENT" ||
    err instanceof SyntaxError ||
    (err instanceof Error && !err.code && EXPECTED_RESUME_ERROR_RE.test(err.message))
  );
}

function hasExecutionActivity(logText, stdoutText) {
  const acc = createJsonlAccumulator();
  const combined = `${logText || ""}\n${stdoutText || ""}`;
  for (const line of combined.split(/\r?\n/)) {
    acc.push(line);
  }
  return acc.finish().hasExecutionActivity;
}

const EXPLICIT_UNINSPECTED_RE =
  /\b(?:no workspace files (?:have been|were) inspected|unable to inspect (?:any )?(?:workspace )?files|did not inspect (?:any )?(?:workspace )?files)\b/i;

const METADATA_ONLY_COMMANDS = new Set(["pwd", "ls", "dir", "echo", "printf", "whoami", "which", "where"]);
const EXPLICIT_FILE_READ_COMMANDS = new Set(["cat", "head", "tail", "sed", "nl", "awk", "get-content", "gc"]);
const SEARCH_COMMANDS = new Set(["rg", "grep", "select-string"]);
const GIT_METADATA_FLAGS = new Set([
  "--name-only",
  "--name-status",
  "--stat",
  "--shortstat",
  "--numstat",
  "--summary",
  "--dirstat"
]);
const HEAD_TAIL_VALUE_FLAGS = new Set(["-n", "-c", "--lines", "--bytes"]);
const SED_VALUE_FLAGS = new Set(["-i", "-e", "-f"]);
const AWK_VALUE_FLAGS = new Set(["-F", "-v", "-f"]);
const GET_CONTENT_VALUE_FLAGS = new Set(["-encoding", "-totalcount", "-head", "-tail", "-readcount", "-delimiter"]);
const RG_VALUE_FLAGS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-g",
  "--glob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "-A",
  "-B",
  "-C",
  "-m",
  "--max-count",
  "--max-depth",
  "--iglob",
  "-M",
  "--max-columns",
  "--color"
]);
const GREP_VALUE_FLAGS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-A",
  "-B",
  "-C",
  "-m",
  "--max-count",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--color"
]);
const SELECT_STRING_VALUE_FLAGS = new Set(["-pattern", "-exclude", "-include", "-context", "-encoding"]);
const NODE_PYTHON_COMMANDS = new Set(["node", "python", "python3"]);
const SCRIPT_READ_CALL_RE = /\b(?:readFileSync|readFile|open|Path)\s*\(/;
const SCRIPT_READ_LITERAL_RE = /\b(?:readFileSync|readFile|open|Path)\s*\(\s*(['"])([^'"]+)\1/g;

function normalizeComparePath(p) {
  const resolved = path.resolve(p);
  try {
    const real = fs.realpathSync(resolved);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
}

function isInsideDir(dir, target) {
  if (!dir || !target) return false;
  const rel = path.relative(normalizeComparePath(dir), normalizeComparePath(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isWorkflowArtifactPath(target, stateDir) {
  if (!stateDir || !target) return false;
  const rel = path.relative(normalizeComparePath(stateDir), normalizeComparePath(target));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const posixRel = rel.replace(/\\/g, "/");
  if (
    posixRel === "state.json" ||
    /^state\.json\.[^/]+\.tmp$/.test(posixRel) ||
    posixRel === "plan.md" ||
    posixRel === "plan.md.metadata.json" ||
    posixRel === "archive" ||
    posixRel.startsWith("archive/")
  ) {
    return true;
  }
  if (posixRel === "state.lock" || posixRel.startsWith("state.lock/") || /^state\.lock\.[^/]+(?:\/.*)?$/.test(posixRel)) {
    return true;
  }
  return (
    /^reviews\/\.tmp-[^/]+$/.test(posixRel) ||
    /^reviews\/(?:plan|code)-round-[^/]+\.md(?:\.bak\.[^/]+)?$/.test(posixRel) ||
    /^reviews\/plan-snapshot-r[^/]+\.md(?:\.bak\.[^/]+)?$/.test(posixRel)
  );
}

function isWorkspaceContentPath(rawPath, baseDir, workspaceRoot, stateDir) {
  if (!workspaceRoot || !baseDir || typeof rawPath !== "string" || !rawPath.trim()) return false;
  if (process.platform !== "win32" && /^[a-zA-Z]:[\\/]/.test(rawPath)) return false;
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseDir, rawPath);
  if (!isInsideDir(workspaceRoot, resolved)) return false;
  if (stateDir && isWorkflowArtifactPath(resolved, stateDir)) return false;
  return true;
}

function commandBasename(token) {
  const cleaned = String(token || "").replace(/\\/g, "/");
  return path.posix.basename(cleaned).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}

function tokenizeCommand(segment) {
  const tokens = [];
  let current = "";
  let quote = "";
  let hasToken = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length && (segment[i + 1] === '"' || segment[i + 1] === "\\")) {
        current += segment[++i];
      } else if (ch === quote) {
        quote = "";
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function unwrapShellCommand(rawCommand) {
  const trimmed = String(rawCommand || "").trim();
  const tokens = tokenizeCommand(trimmed);
  if (tokens.length >= 3) {
    const cmd = commandBasename(tokens[0]);
    if ((cmd === "bash" || cmd === "sh" || cmd === "zsh" || cmd === "dash") && /^-[a-z]*c$/i.test(tokens[1])) {
      return tokens[2];
    }
    if (cmd === "powershell" || cmd === "pwsh") {
      const cmdIdx = tokens.findIndex((t, idx) => idx >= 1 && /^-(?:command|c)$/i.test(t));
      if (cmdIdx !== -1 && cmdIdx + 1 < tokens.length) {
        return tokens.slice(cmdIdx + 1).join(" ");
      }
    }
    if (cmd === "cmd" && tokens[1].toLowerCase() === "/c") {
      return tokens.slice(2).join(" ");
    }
  }
  return trimmed;
}

function splitCommandSegments(commandText) {
  const segments = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < commandText.length; i++) {
    const ch = commandText[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < commandText.length && (commandText[i + 1] === '"' || commandText[i + 1] === "\\")) {
        current += ch + commandText[++i];
      } else {
        if (ch === quote) quote = "";
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "|") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      if (ch === "|" && commandText[i + 1] === "|") i++;
      continue;
    }
    if (ch === "&" && commandText[i + 1] === "&") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function collectPositionalTokens(tokens, valueFlags, { lowerFlags = false, pathFlags = null, stopFlag = "--" } = {}) {
  const positionals = [];
  const flaggedPaths = [];
  let sawDoubleDash = false;
  let sawExplicitPattern = false;
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (sawDoubleDash) {
      positionals.push(tok);
      continue;
    }
    if (stopFlag && tok === stopFlag) {
      sawDoubleDash = true;
      continue;
    }
    if (tok.startsWith("-") && tok !== "-") {
      const eqIdx = tok.indexOf("=");
      const rawFlag = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
      const cmpFlag = lowerFlags ? rawFlag.toLowerCase() : rawFlag;
      if (cmpFlag === "-e" || cmpFlag === "--regexp" || cmpFlag === "-f" || cmpFlag === "--file" || cmpFlag === "-pattern") {
        sawExplicitPattern = true;
      }
      if (pathFlags && pathFlags.has(cmpFlag)) {
        const val = eqIdx === -1 ? tokens[++i] : tok.slice(eqIdx + 1);
        if (val) flaggedPaths.push(val);
        continue;
      }
      if (valueFlags.has(cmpFlag)) {
        if (eqIdx === -1) i++;
        continue;
      }
      continue;
    }
    positionals.push(tok);
  }
  return { positionals, flaggedPaths, sawDoubleDash, sawExplicitPattern };
}

function classifyGitSegment(tokens, effectiveCwd, cwd, stateDir) {
  let gitBaseDir = effectiveCwd;
  let externalOverride = false;
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === "-C") {
      const dirVal = tokens[idx + 1];
      if (!dirVal) {
        externalOverride = true;
        break;
      }
      gitBaseDir = path.isAbsolute(dirVal) ? path.resolve(dirVal) : path.resolve(gitBaseDir, dirVal);
      if (!isWorkspaceContentPath(gitBaseDir, cwd, cwd, stateDir)) externalOverride = true;
      idx += 2;
      continue;
    }
    if (tok === "--git-dir" || tok.startsWith("--git-dir=") || tok === "--work-tree" || tok.startsWith("--work-tree=")) {
      const eqIdx = tok.indexOf("=");
      const dirVal = eqIdx === -1 ? tokens[idx + 1] : tok.slice(eqIdx + 1);
      if (!dirVal || !isWorkspaceContentPath(dirVal, gitBaseDir, cwd, stateDir)) {
        externalOverride = true;
      }
      idx += eqIdx === -1 ? 2 : 1;
      continue;
    }
    if (tok === "-c") {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx++;
      continue;
    }
    break;
  }
  const sub = tokens[idx]?.toLowerCase();
  if (sub !== "diff" && sub !== "show") return { kind: "metadata", valid: false, needsDiffEvidence: false };
  if (externalOverride) return { kind: "other", valid: false, needsDiffEvidence: false };

  const args = tokens.slice(idx + 1);
  if (args.some((a) => GIT_METADATA_FLAGS.has(a.split("=")[0]))) {
    return { kind: "metadata", valid: false, needsDiffEvidence: false };
  }

  const dashDashIdx = args.indexOf("--");
  let explicitPaths = [];
  if (dashDashIdx !== -1) {
    explicitPaths = args.slice(dashDashIdx + 1).filter(Boolean);
  } else if (sub === "show") {
    for (const a of args) {
      if (a.startsWith("-")) continue;
      const colonIdx = a.indexOf(":");
      if (colonIdx > 0 && !/^[a-zA-Z]:[\\/]/.test(a)) {
        explicitPaths.push(a.slice(colonIdx + 1));
      } else if (path.isAbsolute(a) || a.startsWith("./") || a.startsWith("../") || a.includes("/") || a.includes("\\")) {
        explicitPaths.push(a);
      }
    }
  } else {
    const noIndex = args.includes("--no-index");
    for (const a of args) {
      if (a.startsWith("-")) continue;
      if (
        noIndex ||
        path.isAbsolute(a) ||
        /^[a-zA-Z]:[\\/]/.test(a) ||
        a.startsWith("./") ||
        a.startsWith("../") ||
        fs.existsSync(path.resolve(gitBaseDir, a))
      ) {
        explicitPaths.push(a);
      }
    }
  }

  if (explicitPaths.length > 0) {
    const hasWorkspacePath = explicitPaths.some((p) => isWorkspaceContentPath(p, gitBaseDir, cwd, stateDir));
    return { kind: "content", valid: hasWorkspacePath, needsDiffEvidence: false };
  }

  return {
    kind: "content",
    valid: Boolean(gitBaseDir && isInsideDir(cwd, gitBaseDir) && !(stateDir && isInsideDir(stateDir, gitBaseDir))),
    needsDiffEvidence: true
  };
}

function classifyInspectionSegment(segment, effectiveCwd, cwd, stateDir) {
  const tokens = tokenizeCommand(segment);
  if (tokens.length === 0) return { kind: "other", valid: false, needsDiffEvidence: false, nextCwd: effectiveCwd };
  const cmd = commandBasename(tokens[0]);

  if ((cmd === "cd" || cmd === "set-location") && tokens[1]) {
    const nextDir = path.isAbsolute(tokens[1]) ? path.resolve(tokens[1]) : path.resolve(effectiveCwd || cwd || ".", tokens[1]);
    return { kind: "metadata", valid: false, needsDiffEvidence: false, nextCwd: nextDir };
  }
  if (METADATA_ONLY_COMMANDS.has(cmd)) {
    return { kind: "metadata", valid: false, needsDiffEvidence: false, nextCwd: effectiveCwd };
  }
  if (cmd === "git") {
    return { ...classifyGitSegment(tokens, effectiveCwd, cwd, stateDir), nextCwd: effectiveCwd };
  }

  if (EXPLICIT_FILE_READ_COMMANDS.has(cmd)) {
    let targetPaths = [];
    if (cmd === "cat" || cmd === "nl") {
      targetPaths = collectPositionalTokens(tokens, new Set()).positionals;
    } else if (cmd === "get-content" || cmd === "gc") {
      const parsed = collectPositionalTokens(tokens, GET_CONTENT_VALUE_FLAGS, {
        lowerFlags: true,
        pathFlags: new Set(["-path", "-literalpath"])
      });
      targetPaths = [...parsed.flaggedPaths, ...parsed.positionals];
    } else if (cmd === "head" || cmd === "tail") {
      targetPaths = collectPositionalTokens(tokens, HEAD_TAIL_VALUE_FLAGS).positionals;
    } else if (cmd === "sed") {
      const hasScriptFlag = tokens.slice(1).some((t) => t === "-e" || t === "-f" || t.startsWith("-e=") || t.startsWith("-f="));
      const pos = collectPositionalTokens(tokens, SED_VALUE_FLAGS).positionals;
      targetPaths = hasScriptFlag ? pos : pos.slice(1);
    } else if (cmd === "awk") {
      const hasScriptFlag = tokens.slice(1).some((t) => t === "-f" || t.startsWith("-f="));
      const pos = collectPositionalTokens(tokens, AWK_VALUE_FLAGS).positionals;
      targetPaths = hasScriptFlag ? pos : pos.slice(1);
    }
    const valid = targetPaths.some((p) => isWorkspaceContentPath(p, effectiveCwd, cwd, stateDir));
    return { kind: "content", valid, needsDiffEvidence: false, nextCwd: effectiveCwd };
  }

  if (NODE_PYTHON_COMMANDS.has(cmd)) {
    const inlineIdx = tokens.findIndex((t, i) => i >= 1 && (t === "-e" || t === "-c"));
    if (inlineIdx !== -1 && inlineIdx + 1 < tokens.length) {
      const script = tokens[inlineIdx + 1];
      if (!SCRIPT_READ_CALL_RE.test(script)) {
        return { kind: "other", valid: false, needsDiffEvidence: false, nextCwd: effectiveCwd };
      }
      const candidates = [];
      let m;
      SCRIPT_READ_LITERAL_RE.lastIndex = 0;
      while ((m = SCRIPT_READ_LITERAL_RE.exec(script)) !== null) {
        candidates.push(m[2]);
      }
      for (const extra of tokens.slice(inlineIdx + 2)) {
        if (!extra.startsWith("-")) candidates.push(extra);
      }
      const valid = candidates.some((p) => isWorkspaceContentPath(p, effectiveCwd, cwd, stateDir));
      return { kind: "content", valid, needsDiffEvidence: false, nextCwd: effectiveCwd };
    }
    const pos = collectPositionalTokens(tokens, new Set()).positionals;
    const valid = pos.some((p) => isWorkspaceContentPath(p, effectiveCwd, cwd, stateDir));
    return { kind: "content", valid, needsDiffEvidence: false, nextCwd: effectiveCwd };
  }

  if (SEARCH_COMMANDS.has(cmd)) {
    if (cmd === "rg" && tokens.slice(1).some((t) => t === "--files")) {
      return { kind: "metadata", valid: false, needsDiffEvidence: false, nextCwd: effectiveCwd };
    }
    const parsed =
      cmd === "rg"
        ? collectPositionalTokens(tokens, RG_VALUE_FLAGS)
        : cmd === "grep"
          ? collectPositionalTokens(tokens, GREP_VALUE_FLAGS)
          : collectPositionalTokens(tokens, SELECT_STRING_VALUE_FLAGS, {
              lowerFlags: true,
              pathFlags: new Set(["-path", "-literalpath"])
            });
    const explicitPaths =
      parsed.flaggedPaths.length > 0
        ? [...parsed.flaggedPaths, ...(parsed.sawExplicitPattern ? parsed.positionals : parsed.positionals.slice(1))]
        : parsed.sawExplicitPattern
          ? parsed.positionals
          : parsed.positionals.slice(1);
    if (explicitPaths.length > 0) {
      const valid = explicitPaths.some((p) => isWorkspaceContentPath(p, effectiveCwd, cwd, stateDir));
      return { kind: "content", valid, needsDiffEvidence: false, nextCwd: effectiveCwd };
    }
    const valid = Boolean(effectiveCwd && isInsideDir(cwd, effectiveCwd) && !(stateDir && isInsideDir(stateDir, effectiveCwd)));
    return { kind: "content", valid, needsDiffEvidence: false, nextCwd: effectiveCwd };
  }

  return { kind: "other", valid: false, needsDiffEvidence: false, nextCwd: effectiveCwd };
}

export function detectUninspectedPlanReview({ jobMeta = null, stagedPlanSnapshotPath = null } = {}) {
  if (!jobMeta || !Array.isArray(jobMeta.workspaceInspection?.fullyReadFiles)) {
    return {
      uninspected: true,
      state: "missing_telemetry",
      reason: "HTTP Chat plan review job missing workspaceInspection.fullyReadFiles telemetry"
    };
  }
  if (!stagedPlanSnapshotPath) {
    return {
      uninspected: true,
      state: "missing_snapshot",
      reason: "staged plan snapshot path is missing for non-inlined plan review"
    };
  }
  let targetReal;
  try {
    targetReal = fs.realpathSync(stagedPlanSnapshotPath);
  } catch {
    return {
      uninspected: true,
      state: "missing_snapshot",
      reason: "staged plan snapshot file is missing or unreadable"
    };
  }
  const cmpTarget = normalizeComparePath(targetReal);
  const matched = jobMeta.workspaceInspection.fullyReadFiles.some(
    (entry) => typeof entry === "string" && entry.trim() && normalizeComparePath(entry) === cmpTarget
  );
  if (!matched) {
    return {
      uninspected: true,
      state: "zero_inspection",
      reason: "HTTP Chat reviewer did not completely read the staged plan snapshot via read_file"
    };
  }
  return { uninspected: false, state: "inspected" };
}

export function detectUninspectedCodeReview({
  output,
  jobMeta = null,
  jobLogPath = null,
  cwd = null,
  stateDir = null,
  requireTelemetry = false
}) {
  const outsideText = extractOutsideFenceLines(output).join("\n");
  if (EXPLICIT_UNINSPECTED_RE.test(outsideText)) {
    return {
      uninspected: true,
      state: "explicit_uninspected",
      reason: "reviewer explicitly reported that no workspace files were inspected"
    };
  }

  if (jobMeta?.engine === "native_http_chat") {
    const ws = jobMeta.workspaceInspection;
    if (!ws || typeof ws.successfulReads !== "number" || typeof ws.failedReads !== "number") {
      if (requireTelemetry) {
        return {
          uninspected: true,
          state: "missing_telemetry",
          reason: "HTTP Chat job missing workspaceInspection telemetry"
        };
      }
      return { uninspected: false, state: "telemetry_absent" };
    }
    if (ws.successfulReads > 0) {
      return { uninspected: false, state: "inspected" };
    }
    if (ws.failedReads > 0) {
      return {
        uninspected: true,
        state: "failed_inspection",
        reason: "all workspace content-read tool calls failed"
      };
    }
    return {
      uninspected: true,
      state: "zero_inspection",
      reason: "HTTP Chat reviewer made zero successful workspace content reads"
    };
  }

  if (jobMeta?.engine === "codex_cli") {
    let rawLog;
    try {
      if (!jobLogPath || !fs.existsSync(jobLogPath)) {
        if (requireTelemetry) {
          return {
            uninspected: true,
            state: "missing_telemetry",
            reason: "Codex CLI job log missing or unreadable"
          };
        }
        return { uninspected: false, state: "telemetry_absent" };
      }
      rawLog = fs.readFileSync(jobLogPath, "utf8");
    } catch {
      if (requireTelemetry) {
        return {
          uninspected: true,
          state: "missing_telemetry",
          reason: "Codex CLI job log missing or unreadable"
        };
      }
      return { uninspected: false, state: "telemetry_absent" };
    }

    let successfulReads = 0;
    let failedReads = 0;
    for (const line of rawLog.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (ev.type !== "item.completed" || !ev.item) continue;
      const item = ev.item;
      if (item.type === "file_read" || item.type === "read_file") {
        const targetPath = item.path || item.file_path || item.file || null;
        if (targetPath && isWorkspaceContentPath(targetPath, cwd, cwd, stateDir)) {
          if (item.error || item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0)) {
            failedReads++;
          } else {
            successfulReads++;
          }
        }
        continue;
      }
      if (item.type === "command_execution" && typeof item.command === "string") {
        const commandText = unwrapShellCommand(item.command);
        const segments = splitCommandSegments(commandText);
        const outputText = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
        let effectiveCwd = cwd ? path.resolve(cwd) : null;
        let sawValidContent = false;
        for (const seg of segments) {
          const info = classifyInspectionSegment(seg, effectiveCwd, cwd, stateDir);
          effectiveCwd = info.nextCwd;
          if (info.kind !== "content" || !info.valid) continue;
          if (item.exit_code === 0) {
            if (!outputText.trim()) continue;
            if (info.needsDiffEvidence && !/(?:^|\n)(?:@@ |diff --git )/.test(outputText)) continue;
            sawValidContent = true;
          } else if (typeof item.exit_code === "number" && item.exit_code !== 0) {
            sawValidContent = true;
          }
        }
        if (sawValidContent) {
          if (item.exit_code === 0) successfulReads++;
          else failedReads++;
        }
      }
    }

    if (successfulReads > 0) {
      return { uninspected: false, state: "inspected" };
    }
    if (failedReads > 0) {
      return {
        uninspected: true,
        state: "failed_inspection",
        reason: "all Codex CLI workspace inspection commands failed"
      };
    }
    return {
      uninspected: true,
      state: "zero_inspection",
      reason: "Codex CLI reviewer performed zero successful workspace content reads"
    };
  }

  if (requireTelemetry) {
    return {
      uninspected: true,
      state: "missing_telemetry",
      reason: "missing runner job telemetry for code review"
    };
  }
  return { uninspected: false, state: "telemetry_absent" };
}

function buildPlanPromptDetails(
  round,
  planFile,
  {
    maxPermitted = MAX_REVIEW_ROUNDS,
    r1Context = null,
    r1ContextMode = "none",
    planText = null,
    planDisplayPath = planFile,
    planDiff = null,
    planSha256 = null
  } = {}
) {
  const isResumed = round >= 2 && r1ContextMode === "resume";
  const severityInstructions = isResumed ? SEVERITY_RESUME_REMINDER : SEVERITY_OUTPUT_INSTRUCTIONS;
  let planSection;
  let planInlined = false;
  let incrementalMode = "full";

  if (isResumed && planDiff !== null) {
    const inlineLimit = Math.max(4000, MAX_INLINE_PLAN_BUDGET - (r1Context ? r1Context.length : 0));
    if (planDiff.length <= inlineLimit) {
      planSection = planDiff.trim()
        ? `Plan document diff since Round ${round - 1} (${planDisplayPath}):\n\n\`\`\`diff\n${planDiff}\n\`\`\``
        : `Plan document is unchanged since Round ${round - 1} (${planDisplayPath}, sha256=${planSha256 || "unknown"}).`;
      planInlined = true;
      incrementalMode = "plan_diff";
    } else {
      const resolvedPlanText = planText ?? fs.readFileSync(planFile, "utf8");
      const full = formatInlinePlanSectionFromText(planDisplayPath, resolvedPlanText, r1Context, "Plan document");
      planSection = full.section;
      planInlined = full.inlined;
    }
  } else {
    const resolvedPlanText = planText ?? fs.readFileSync(planFile, "utf8");
    const full = formatInlinePlanSectionFromText(planDisplayPath, resolvedPlanText, r1Context, "Plan document");
    planSection = full.section;
    planInlined = full.inlined;
  }

  const roundTag = `${round}/${maxPermitted}${round === maxPermitted ? " (Final)" : ""}`;
  const lines =
    round === 1
      ? [
          `[My Workflow - Plan Adversarial Review Round ${roundTag}]`,
          "Perform a strict ADVERSARIAL design review of the plan below.",
          "Challenge:",
          "1. Is the architecture sound, or are there unstated or fragile assumptions?",
          "2. Where could it fail in real execution (races, data/state corruption, rollback, boundary errors)?",
          "3. Is there over-engineering or a simpler, cleaner alternative?",
          "4. Are trusted upstream invariants explicitly stated so implementation avoids defensive clutter?",
          "Cite concrete gaps and actionable changes.",
          ...severityInstructions,
          "",
          planSection
        ]
      : [
          `[My Workflow - Plan Adversarial Review Round ${roundTag}]`,
          `Review the revised plan against your Round ${round - 1} critiques.`,
          "Flag ONLY remaining substantive flaws or newly introduced design risks (no nitpicking).",
          ...severityInstructions,
          "",
          planSection
        ];

  if (r1Context) {
    lines.push("", r1Context);
  }
  return { prompt: lines.join("\n"), planInlined, incrementalMode };
}

export function buildPlanPrompt(round, planFile, opts = {}) {
  return buildPlanPromptDetails(round, planFile, opts).prompt;
}

function buildFullCodeChangeLines(state, planDisplayPath, filesCsv, cwd) {
  const changeLines = [];
  if (state.isGit) {
    const status = git(["status", "--short", "--untracked-files=all"], cwd);
    const statusLines = status ? status.split(/\r?\n/).filter(Boolean) : [];
    const untracked = statusLines
      .filter((line) => line.startsWith("?? "))
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
    const trackedCount = state.baselineSha
      ? (git(["diff", "--name-only", state.baselineSha], cwd) || "")
          .split(/\r?\n/)
          .filter(Boolean).length
      : statusLines.filter((line) => !line.startsWith("?? ")).length;
    const summaryParts = [`baseline=${state.baselineSha || "none"}`];
    if (trackedCount > 0) summaryParts.push(`${trackedCount} tracked changed`);
    if (untracked.length > 0) {
      const shown = untracked.slice(0, 12).join(", ");
      summaryParts.push(
        `${untracked.length} untracked (${shown}${untracked.length > 12 ? ", …" : ""})`
      );
    }
    changeLines.push(`Git repository: yes (${summaryParts.join(", ")})`);
    if (filesCsv) changeLines.push(`Target changed files: ${filesCsv}`);
    changeLines.push(
      state.baselineSha
        ? `Run \`git diff --stat ${state.baselineSha}\` and inspect ALL changes since baseline ${state.baselineSha} (including committed branch merges and uncommitted/untracked files) against the plan at ${planDisplayPath}.`
        : `Run \`git status --short\` and inspect all uncommitted and untracked changes in the workspace against the plan at ${planDisplayPath}.`
    );
  } else {
    changeLines.push("Git repository: no");
    if (filesCsv) changeLines.push(`Target changed files: ${filesCsv}`);
    changeLines.push(`Inspect the workspace files against the plan at ${planDisplayPath}.`);
  }
  return changeLines;
}

function buildCodePromptDetails(
  round,
  planPath,
  state,
  filesCsv,
  cwd,
  {
    maxPermitted = MAX_REVIEW_ROUNDS,
    r1Context = null,
    r1ContextMode = "none",
    engine = "codex_cli",
    planText = null,
    planDisplayPath = planPath,
    planHashMatched = null,
    prevPlanContextComplete = false,
    prevTreeSha = null,
    currentTreeSha = null,
    delta = null,
    prevVerdict = null
  } = {}
) {
  const isResumed = round >= 2 && r1ContextMode === "resume";
  const severityInstructions = isResumed ? SEVERITY_RESUME_REMINDER : SEVERITY_OUTPUT_INSTRUCTIONS;
  const canUseIncremental = isResumed && planHashMatched === true;

  let planSection;
  let planInlined;
  if (canUseIncremental && prevPlanContextComplete === true) {
    planSection = `Finalized plan: ${planDisplayPath}`;
    planInlined = true;
  } else {
    const resolvedPlanText = planText ?? fs.readFileSync(planPath, "utf8");
    const full = formatInlinePlanSectionFromText(planDisplayPath, resolvedPlanText, r1Context, "Finalized plan");
    planSection = full.section;
    planInlined = full.inlined;
  }

  let changeLines;
  let incrementalMode;
  if (!canUseIncremental) {
    incrementalMode = "full";
    changeLines = buildFullCodeChangeLines(state, planDisplayPath, filesCsv, cwd);
    if (isResumed && planHashMatched === false) {
      changeLines.unshift(
        `Note: finalized plan changed or lacked a recorded sha256 since Round ${round - 1}; re-reviewing full scope against the updated plan.`
      );
    }
  } else if (delta === null) {
    incrementalMode = "resume_compact";
    changeLines = buildFullCodeChangeLines(state, planDisplayPath, filesCsv, cwd);
  } else if (!delta.empty) {
    incrementalMode = "code_tree_diff";
    const shown = delta.changedFiles.slice(0, 30);
    const more = delta.changedFiles.length - shown.length;
    changeLines = [
      `Incremental diff since Round ${round - 1}: ${delta.changedFiles.length} file(s) changed between tree ${prevTreeSha} and ${currentTreeSha}.`
    ];
    if (filesCsv) changeLines.push(`Target changed files: ${filesCsv}`);
    changeLines.push(
      `Changed files (showing ${shown.length}/${delta.changedFiles.length}${more > 0 ? "; run diff command for full list" : ""}): ${shown.join(", ")}`
    );
    if (engine === "native_http_chat") {
      changeLines.push(
        `Inspect the incremental changes with \`git_diff({ base_ref: "${prevTreeSha}", head_ref: "${currentTreeSha}" })\`. If truncated, use \`name_only: true\` (with \`offset\`/\`limit\`) and paginate with \`offset_bytes\` / \`file_path\` until all relevant changes are read. Re-read surrounding context as needed.`
      );
    } else {
      changeLines.push(
        `Run \`git diff ${prevTreeSha} ${currentTreeSha}\` to inspect the full incremental diff since Round ${round - 1}, and read surrounding context as needed.`
      );
    }
  } else {
    incrementalMode = "code_empty_delta";
    changeLines = [
      `Incremental diff since Round ${round - 1}: 0 file(s) changed between tree ${prevTreeSha} and ${currentTreeSha}.`
    ];
    if (filesCsv) changeLines.push(`Target changed files: ${filesCsv}`);
    if (prevVerdict === "REVISE") {
      changeLines.push(
        `Do NOT rely on the empty incremental diff. Round ${round - 1} returned REVISE — directly read the source files from your Round ${round - 1} blocking findings to verify whether each issue remains or was resolved.`
      );
    } else {
      const scopeHint = filesCsv
        ? `the target files (${filesCsv})`
        : state.isGit && state.baselineSha
          ? `the core changed files from \`git diff --name-only ${state.baselineSha}\``
          : "the core workspace files";
      changeLines.push(
        `Do NOT rely on the empty incremental diff. Directly read ${scopeHint} from ${cwd} for an independent verification pass.`
      );
    }
  }

  const roundTag = `${round}/${maxPermitted}${round === maxPermitted ? " (Final)" : ""}`;
  const workspaceHint = `You are running inside workspace ${cwd} with read-only shell/file access. Immediately read the target workspace files directly from ${cwd} using your tools — NEVER ask the caller to paste the plan or file contents.`;
  const lines =
    round === 1
      ? [
          `[My Workflow - Code Review Round ${roundTag}]`,
          "Perform a thorough read-only engineering code review against the finalized plan.",
          "Scope: audit functional correctness, plan coverage, external boundary error handling, and overly defensive code (not a vulnerability or pentest report).",
          workspaceHint,
          "Focus on:",
          "1. Logic defects, missed plan requirements, broken external boundary handling, and regressions.",
          "2. Overly defensive code: explicitly flag speculative try/catch blocks, redundant null/type checks on trusted internal invariants, silent fallbacks, dead branches, and unrequested compat shims for removal.",
          "Cite exact `file:line` references for every finding.",
          ...severityInstructions,
          "",
          ...changeLines,
          "",
          planSection
        ]
      : [
          `[My Workflow - Code Review Round ${roundTag}]`,
          `Verify Gemini's Round ${round - 1} fixes and inspect the target workspace files against the finalized plan.`,
          "Scope: audit functional correctness, plan coverage, external boundary error handling, and overly defensive code (not a vulnerability or pentest report).",
          workspaceHint,
          "Check for incomplete fixes, regressions, or newly introduced overly defensive code. Cite exact `file:line` references.",
          ...severityInstructions,
          "",
          ...changeLines,
          "",
          planSection
        ];

  if (r1Context) {
    lines.push("", r1Context);
  }
  return { prompt: lines.join("\n"), planInlined, incrementalMode };
}

export function buildCodePrompt(round, planPath, state, filesCsv, cwd, opts = {}) {
  return buildCodePromptDetails(round, planPath, state, filesCsv, cwd, opts).prompt;
}

function resolveReadOnlyArtifact(filePath, stateDir, preCommitDir) {
  if (fs.existsSync(filePath) || !preCommitDir || !stateDir) return filePath;
  const rel = path.relative(stateDir, filePath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return filePath;
  const candidate = path.join(preCommitDir, rel);
  return fs.existsSync(candidate) ? candidate : filePath;
}

function resolvePromptInputs(mode, flags, stateDir = null, preCommitDir = null) {
  if (mode === "plan") {
    if (!flags.file) {
      process.stderr.write("Missing required flag for plan mode: --file\n");
      process.exit(1);
    }
    const planFile = resolveReadOnlyArtifact(path.resolve(flags.file), stateDir, preCommitDir);
    if (!fs.existsSync(planFile) || !fs.statSync(planFile).isFile()) {
      process.stderr.write(`Plan file not found or not a file: ${planFile}\n`);
      process.exit(1);
    }
    return { kind: "plan", filePath: planFile };
  }
  if (!flags.plan) {
    process.stderr.write("Missing required flag for code mode: --plan\n");
    process.exit(1);
  }
  const planPath = resolveReadOnlyArtifact(path.resolve(flags.plan), stateDir, preCommitDir);
  if (!fs.existsSync(planPath) || !fs.statSync(planPath).isFile()) {
    process.stderr.write(`Plan file not found or not a file: ${planPath}\n`);
    process.exit(1);
  }
  return { kind: "code", filePath: planPath };
}

function buildPromptDetailsForState(mode, round, input, state, filesCsv, cwd, opts) {
  return mode === "plan"
    ? buildPlanPromptDetails(round, input.filePath, opts)
    : buildCodePromptDetails(round, input.filePath, state, filesCsv, cwd, opts);
}

function loadFallbackContinuation({ stateDir, prevReview, mode, prevRound, preCommitDir = null }) {
  const relFile = prevReview?.file || `reviews/${mode}-round-${prevRound}.md`;
  const prevPath = resolveReadOnlyArtifact(path.join(stateDir, relFile), stateDir, preCommitDir);
  if (!fs.existsSync(prevPath)) {
    const err = new Error(`MISSING_R${prevRound}_REVIEW: Round ${prevRound} review artifact not found at ${prevPath}.`);
    err.code = `MISSING_R${prevRound}_REVIEW`;
    throw err;
  }
  const prevText = fs.readFileSync(prevPath, "utf8");
  if (prevText.length <= 6000) {
    return {
      resumeId: null,
      parentJobId: null,
      destinationMatch: false,
      r1ContextMode: "inline",
      r1Context: `Previous Round ${prevRound} Review Context (fresh session):\n\n${prevText}`,
      prevReview
    };
  }
  return {
    resumeId: null,
    parentJobId: null,
    destinationMatch: false,
    r1ContextMode: "file_ref",
    r1Context: `Previous Round ${prevRound} Review exceeded 6000 chars (${prevText.length} chars). Read the Round ${prevRound} review directly from: ${prevPath}`,
    prevReview
  };
}

function resolvePriorContinuation({ stateDir, state, mode, round, route, cwd, preCommitDir = null, ctx = undefined }) {
  const prevRound = round - 1;
  const sessionKey = `${mode}SessionId`;
  const parentJobKey = `${mode}ParentJobId`;
  const prevSessionId = state[sessionKey] || null;
  const prevReview = state.reviews.find((r) => r && r.mode === mode && r.round === prevRound) || null;
  const prevParentJobId = prevReview?.jobId || state[parentJobKey] || null;
  const prevDest = prevReview?.destination || null;
  const resolvedCwd = path.resolve(cwd);
  let destinationMatch =
    Boolean(prevSessionId) &&
    Boolean(prevParentJobId) &&
    Boolean(prevDest) &&
    prevDest.engine === route.engine &&
    prevDest.providerId === route.providerId &&
    (prevDest.baseUrl ?? null) === (route.baseUrl ?? null) &&
    prevDest.model === route.model &&
    Boolean(prevDest.cwd) &&
    path.resolve(prevDest.cwd) === resolvedCwd;

  if (destinationMatch) {
    const resolvedCtx = resolveRuntimeContext(ctx);
    const providerSpec = { id: route.providerId, baseUrl: route.baseUrl ?? null };
    try {
      const resumed = resumeSession(
        { "parent-job": prevParentJobId, resume: prevSessionId },
        providerSpec,
        resolvedCwd,
        { model: route.model, kind: "task", reviewScope: null, ctx: resolvedCtx }
      );
      if (resumed.parentMeta.engine !== undefined && resumed.parentMeta.engine !== route.engine) {
        destinationMatch = false;
      } else if (route.engine === "native_http_chat") {
        const session = readSession(prevParentJobId, resolvedCtx);
        if (
          !session ||
          !Array.isArray(session.messages) ||
          session.providerId !== route.providerId ||
          (session.baseUrl ?? null) !== (route.baseUrl ?? null) ||
          session.model !== route.model ||
          !session.cwd ||
          path.resolve(session.cwd) !== resolvedCwd
        ) {
          destinationMatch = false;
        }
      }
    } catch (err) {
      if (isExpectedResumeFallbackError(err)) {
        destinationMatch = false;
      } else {
        throw err;
      }
    }
  }

  if (destinationMatch) {
    return {
      resumeId: prevSessionId,
      parentJobId: prevParentJobId,
      destinationMatch: true,
      r1ContextMode: "resume",
      r1Context: null,
      prevReview
    };
  }

  return loadFallbackContinuation({ stateDir, prevReview, mode, prevRound, preCommitDir });
}

function resolveIncrementalInputs({
  mode,
  round,
  stateDir,
  preCommitDir = null,
  continuation,
  planText,
  planSha256,
  curPlanSnapPath,
  cwd,
  preSnap,
  dryRun
}) {
  const prevReview = continuation.prevReview || null;
  const isResumed = round >= 2 && continuation.r1ContextMode === "resume";
  const prevReviewTreeSha = mode === "code" ? (prevReview?.reviewTreeSha || null) : null;
  const currentTreeSha = mode === "code" ? (preSnap?.treeSha || null) : null;
  const prevPlanContextComplete = prevReview?.planContextComplete === true;

  if (mode === "plan") {
    let planDiff = null;
    if (isResumed && prevPlanContextComplete && prevReview?.planSnapshotFile) {
      const prevSnapPath = resolveReadOnlyArtifact(
        path.join(stateDir, prevReview.planSnapshotFile),
        stateDir,
        preCommitDir
      );
      if (fs.existsSync(prevSnapPath)) {
        if (dryRun) {
          const tmpCurSnap = path.join(os.tmpdir(), `mw-plan-dry-${process.pid}-${crypto.randomUUID()}.md`);
          try {
            fs.writeFileSync(tmpCurSnap, planText, "utf8");
            planDiff = computePlanDiff(prevSnapPath, tmpCurSnap);
          } finally {
            fs.rmSync(tmpCurSnap, { force: true });
          }
        } else {
          planDiff = computePlanDiff(prevSnapPath, curPlanSnapPath);
        }
      }
    }
    return {
      planDiff,
      planHashMatched: null,
      prevPlanContextComplete,
      prevReviewTreeSha: null,
      currentTreeSha: null,
      delta: null,
      prevVerdict: prevReview?.verdict || null
    };
  }

  const planHashMatched =
    round >= 2 ? Boolean(prevReview?.planSha256 && prevReview.planSha256 === planSha256) : null;
  const delta =
    isResumed && planHashMatched === true
      ? computeTwoTreeChanges(prevReviewTreeSha, currentTreeSha, cwd, { tempObjectDir: preSnap?.tempObjectDir || null })
      : null;

  return {
    planDiff: null,
    planHashMatched,
    prevPlanContextComplete,
    prevReviewTreeSha,
    currentTreeSha,
    delta,
    prevVerdict: prevReview?.verdict || null
  };
}

function buildRunnerArgs(route, resumeId, parentJobId = null) {
  const args = [
    "task",
    "--sandbox",
    "read-only",
    "--provider",
    route.providerId,
    "--model",
    route.runnerModel,
    "--strict-model-alias"
  ];
  if (route.effort !== null) {
    args.push("--effort", route.effort);
  }
  args.push("--expect-effort", route.effort === null ? "none" : route.effort);
  if (resumeId) args.push("--resume", resumeId);
  if (resumeId && parentJobId) args.push("--parent-job", parentJobId);
  return args;
}

function handleGuardError(err) {
  if (err?.code === "HARD_STOP") {
    process.stdout.write(`${err.message}\n`);
    process.exit(2);
  }
  if (
    err?.code === "ORDER_ERROR" ||
    err?.code === "CONCURRENT_ERROR" ||
    err?.code === "INVALID_ROUND" ||
    err?.code === "CODING_GATE_ERROR"
  ) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  throw err;
}

async function runStep(flags) {
  if (!flags["state-dir"]) {
    process.stderr.write("Missing required flag: --state-dir\n");
    process.exit(1);
  }
  if (!flags.stage) {
    process.stderr.write("Missing required flag: --stage\n");
    process.exit(1);
  }
  const stateDir = path.resolve(flags["state-dir"]);
  const ctx = resolveRuntimeContext();
  const snap = await capturePublicStateSnapshot(ctx);
  const workflowSettings = snap.workflowSettings;
  const codexCatalog = buildCatalogFromSnapshot(snap.providers, snap.runtimeSettings);
  const codingRoute = resolveEffectiveCodingRoute({ workflowSettings, codexCatalog, ctx });
  const isSliceResult =
    flags.stage === "swarm_coding" &&
    (flags.slice !== undefined || flags["coding-result"] !== undefined || flags["job-id"] !== undefined);

  let next;
  try {
    if (isSliceResult) {
      if (!flags.slice || !flags["coding-result"]) {
        process.stderr.write("Flags --slice and --coding-result are required together for swarm_coding slice updates.\n");
        process.exit(1);
      }
      const sliceId = flags.slice.trim();
      const result = flags["coding-result"].trim();
      const jobId = flags["job-id"] ? flags["job-id"].trim() : null;
      next = await recordCodingSliceResult(stateDir, {
        sliceId,
        result,
        jobId,
        ctx,
        note: flags.note || ""
      });
    } else if (flags.stage === "swarm_coding") {
      if (!codingRoute.ok) {
        process.stderr.write(`${codingRoute.errorCode}: ${codingRoute.warning}\n`);
        process.exit(1);
      }
      const slices = flags.slices
        ? flags.slices.split(",").map((s) => s.trim()).filter(Boolean)
        : ["default"];
      const routeIdentity =
        codingRoute.kind === "external_provider"
          ? {
              providerId: codingRoute.providerId,
              baseUrl: codingRoute.baseUrl ?? null,
              wireApi: codingRoute.wireApi ?? null,
              engine: codingRoute.engine,
              model: codingRoute.model,
              modelAlias: codingRoute.modelAlias,
              effort: codingRoute.effort
            }
          : null;
      next = await initCodingPhase(stateDir, {
        kind: codingRoute.kind,
        routeIdentity,
        slices,
        note: flags.note || "",
        workflowSettings,
        confirmDisagreements: Boolean(flags["confirm-disagreements"])
      });
    } else {
      next = await recordStep(stateDir, {
        stage: flags.stage,
        note: flags.note || "",
        workflowSettings,
        confirmDisagreements: Boolean(flags["confirm-disagreements"]),
        ctx
      });
    }
  } catch (err) {
    handleGuardError(err);
  }
  const meta = stageMeta(next.activeStage);
  const swarmWorkerModel = workflowSettings.swarm.workerModel;
  const swarmModelParam = codingRoute.swarmModelParam;

  process.stdout.write(
    JSON.stringify({
      ok: true,
      activeStage: next.activeStage,
      stepNumber: meta.stepNumber,
      stageLabel: meta.label,
      note: next.stageNote,
      effectiveSettings: {
        planPolicy: workflowSettings.reviewPolicies.plan,
        codePolicy: workflowSettings.reviewPolicies.code,
        swarmWorkerModel
      },
      swarmModelParam,
      codingRoute,
      codingPhase: next.codingPhase
    }) + "\n"
  );
}

async function runReset(flags) {
  if (!flags["state-dir"]) {
    process.stderr.write("Missing required flag: --state-dir\n");
    process.exit(1);
  }
  const stateDir = path.resolve(flags["state-dir"]);
  let res;
  try {
    res = await resetWorkflowState(stateDir, { note: flags.note || "" });
  } catch (err) {
    handleGuardError(err);
  }
  const meta = stageMeta(res.state.activeStage);
  process.stdout.write(
    JSON.stringify({
      ok: true,
      archiveDir: res.archiveDir,
      activeStage: res.state.activeStage,
      stepNumber: meta.stepNumber,
      stageLabel: meta.label,
      note: res.state.stageNote
    }) + "\n"
  );
}

async function runAudit(mode, flags) {
  const cwd = process.cwd();
  const round = Number(flags.round);
  if (!Number.isInteger(round) || round < 1) {
    process.stderr.write(`Invalid --round: ${flags.round}\n`);
    process.exit(1);
  }
  if (!flags["state-dir"]) {
    process.stderr.write("Missing required flag: --state-dir\n");
    process.exit(1);
  }

  const stateDir = path.resolve(flags["state-dir"]);
  let drySnapshot = null;
  let preCommitDir = null;
  if (flags["dry-run"]) {
    drySnapshot = readState(stateDir);
    preCommitDir = resolvePreCommitResetDir(stateDir, drySnapshot);
  } else {
    await ensurePendingResetRecovered(stateDir);
  }
  const input = resolvePromptInputs(mode, flags, stateDir, preCommitDir);
  const runnerPath = resolveRunnerPath();
  const ctx = resolveRuntimeContext();
  const snap = flags["dry-run"]
    ? readStateSnapshotSync(ctx)
    : await capturePublicStateSnapshot(ctx);
  const workflowSettings = snap.workflowSettings;
  const codexCatalog = buildCatalogFromSnapshot(snap.providers, snap.runtimeSettings);
  const policy = workflowSettings.reviewPolicies[mode];
  const route = resolveEffectiveCodexRoute({
    mode,
    cliProvider: flags.provider || null,
    workflowSettings,
    codexCatalog,
    ctx
  });
  if (!route.ok) {
    process.stderr.write(`${route.errorCode}: ${route.warning}\n`);
    process.exit(1);
  }
  const auditRoute = {
    providerId: route.providerId,
    providerLabel: route.providerLabel,
    baseUrl: route.baseUrl ?? null,
    model: route.model,
    effort: route.effort,
    engine: route.engine
  };

  const gitInfo = detectGitInfo(cwd);

  if (flags["dry-run"]) {
    const snapshot = drySnapshot;
    try {
      validateAuditEligibility(snapshot, {
        mode,
        round,
        policy,
        planPolicy: workflowSettings.reviewPolicies.plan,
        workflowSettings,
        ctx
      });
    } catch (err) {
      handleGuardError(err);
    }
    if (snapshot.isGit === undefined) {
      snapshot.isGit = gitInfo.isGit;
      if (snapshot.baselineSha == null) snapshot.baselineSha = gitInfo.baselineSha;
    }

    const phaseEval = evaluateReviewPhase(snapshot, mode, policy);
    const planText = fs.readFileSync(input.filePath, "utf8");
    const planSha256 = computeSha256Hex(planText);
    const preSnap =
      mode === "code" ? captureWorkspaceTreeSha(cwd, { dryRun: true, stateDir }) : null;
    try {
      const continuation =
        round >= 2
          ? resolvePriorContinuation({ stateDir, state: snapshot, mode, round, route, cwd, preCommitDir, ctx })
          : { resumeId: null, parentJobId: null, destinationMatch: null, r1ContextMode: "none", r1Context: null, prevReview: null };
      const inc = resolveIncrementalInputs({
        mode,
        round,
        stateDir,
        preCommitDir,
        continuation,
        planText,
        planSha256,
        curPlanSnapPath: null,
        cwd,
        preSnap,
        dryRun: true
      });
      const promptDetails = buildPromptDetailsForState(mode, round, input, snapshot, flags.files, cwd, {
        maxPermitted: phaseEval.maxPermitted,
        r1Context: continuation.r1Context,
        r1ContextMode: continuation.r1ContextMode,
        engine: route.engine,
        planText,
        planDisplayPath: input.filePath,
        planDiff: inc.planDiff,
        planSha256,
        planHashMatched: inc.planHashMatched,
        prevPlanContextComplete: inc.prevPlanContextComplete,
        prevTreeSha: inc.prevReviewTreeSha,
        currentTreeSha: inc.currentTreeSha,
        delta: inc.delta,
        prevVerdict: inc.prevVerdict
      });
      const planContextComplete = route.engine === "codex_cli" ? true : promptDetails.planInlined;
      const runnerArgs = buildRunnerArgs(route, continuation.resumeId, continuation.parentJobId);

      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            dryRun: true,
            mode,
            round,
            policy: phaseEval.policy,
            maxPermitted: phaseEval.maxPermitted,
            isGit: snapshot.isGit,
            baselineSha: snapshot.baselineSha,
            route,
            resolvedModel: route.model,
            resumeId: continuation.resumeId,
            parentJobId: continuation.parentJobId,
            destinationMatch: continuation.destinationMatch,
            r1ContextMode: continuation.r1ContextMode,
            incrementalMode: promptDetails.incrementalMode,
            prevReviewTreeSha: inc.prevReviewTreeSha,
            currentTreeSha: inc.currentTreeSha,
            planSha256,
            planInlinedInPrompt: promptDetails.planInlined,
            planContextComplete,
            runnerPath,
            runnerArgs,
            promptLength: promptDetails.prompt.length,
            promptHead: promptDetails.prompt.slice(0, 160),
            prompt: promptDetails.prompt
          },
          null,
          2
        ) + "\n"
      );
      return;
    } finally {
      preSnap?.cleanup();
    }
  }

  const root = jobsRoot(ctx);
  const runId = crypto.randomUUID();
  const auditKey = `${mode}:${round}`;
  const jobId = newJobId("task");
  let activeJobId = jobId;
  let pendingRetryJobId = null;

  // Pre-allocate and register the queued job before publishing the active audit so early cancellation targets it.
  createJob(
    {
      id: jobId,
      status: "queued",
      phase: "queued",
      kind: "task",
      mode: "foreground",
      cwd,
      providerId: auditRoute.providerId,
      providerLabel: auditRoute.providerLabel,
      baseUrl: auditRoute.baseUrl,
      engine: auditRoute.engine,
      model: auditRoute.model,
      effort: auditRoute.effort,
      ownerPid: process.pid,
      summary: `audit ${mode} round ${round}`
    },
    ctx
  );

  let state;
  try {
    state = await beginAudit(stateDir, {
      mode,
      round,
      runId,
      jobId,
      gitInfo,
      conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || null,
      policy,
      route: auditRoute,
      jobsRoot: root,
      ctx
    });
  } catch (err) {
    discardQueuedJob(jobId, ctx);
    handleGuardError(err);
  }

  let exitCode = 1;
  let signal = null;
  let out = "";
  let errText = "";
  let sessionId = null;
  let verdict = null;
  let stagedReviewPath = null;
  let stagedPlanSnapshotPath = null;
  let codePlanTempPath = null;
  let finished = false;

  try {
    const phaseEval = evaluateReviewPhase(state, mode, policy);
    const maxPermitted = phaseEval.maxPermitted;
    const planText = fs.readFileSync(input.filePath, "utf8");
    const planSha256 = computeSha256Hex(planText);

    const reviewsDir = path.join(stateDir, "reviews");
    fs.mkdirSync(reviewsDir, { recursive: true });
    let planDisplayPath;
    if (mode === "plan") {
      stagedPlanSnapshotPath = path.join(reviewsDir, `.tmp-plan-snapshot-r${round}-${runId}.md`);
      fs.writeFileSync(stagedPlanSnapshotPath, planText, "utf8");
      planDisplayPath = stagedPlanSnapshotPath;
    } else {
      codePlanTempPath = path.join(reviewsDir, `.tmp-code-plan-r${round}-${runId}.md`);
      fs.writeFileSync(codePlanTempPath, planText, "utf8");
      planDisplayPath = codePlanTempPath;
    }

    const preSnap =
      mode === "code" ? captureWorkspaceTreeSha(cwd, { dryRun: false, stateDir }) : null;
    const continuation =
      round >= 2
        ? resolvePriorContinuation({ stateDir, state, mode, round, route, cwd, ctx })
        : { resumeId: null, parentJobId: null, destinationMatch: null, r1ContextMode: "none", r1Context: null, prevReview: null };
    const inc = resolveIncrementalInputs({
      mode,
      round,
      stateDir,
      preCommitDir: null,
      continuation,
      planText,
      planSha256,
      curPlanSnapPath: stagedPlanSnapshotPath,
      cwd,
      preSnap,
      dryRun: false
    });
    const promptDetails = buildPromptDetailsForState(mode, round, input, state, flags.files, cwd, {
      maxPermitted,
      r1Context: continuation.r1Context,
      r1ContextMode: continuation.r1ContextMode,
      engine: route.engine,
      planText,
      planDisplayPath,
      planDiff: inc.planDiff,
      planSha256,
      planHashMatched: inc.planHashMatched,
      prevPlanContextComplete: inc.prevPlanContextComplete,
      prevTreeSha: inc.prevReviewTreeSha,
      currentTreeSha: inc.currentTreeSha,
      delta: inc.delta,
      prevVerdict: inc.prevVerdict
    });
    let planContextComplete = route.engine === "codex_cli" ? true : promptDetails.planInlined;

    if (route.engine === "native_http_chat" && !planContextComplete) {
      const planBytes = Buffer.byteLength(planText, "utf8");
      const minRequiredReads = planBytes <= MAX_READ_FILE_BYTES ? estimateRequiredReadCalls(planText) : Infinity;
      if (planBytes > MAX_READ_FILE_BYTES || minRequiredReads > MAX_TOOL_CALLS) {
        const reasonDetail =
          planBytes > MAX_READ_FILE_BYTES
            ? `${planBytes} bytes exceeds the ${MAX_READ_FILE_BYTES}-byte native_http_chat read_file limit`
            : `requires at least ${minRequiredReads} paginated reads, exceeding the ${MAX_TOOL_CALLS} read_file tool-call budget`;
        const outcome = await finishAudit(stateDir, {
          key: auditKey,
          runId,
          mode,
          round,
          exitCode: 1,
          signal: null,
          stagedReviewPath: null,
          stagedPlanSnapshotPath,
          verdict: null,
          sessionId: null,
          jobId,
          jobsRoot: root
        });
        finished = true;
        discardQueuedJob(jobId, ctx);
        process.stderr.write(
          `PLAN_SNAPSHOT_TOO_LARGE: Plan file (${reasonDetail}) for ${mode} review (${outcome.reason}). Split or trim ${input.filePath} before running Codex review.\n`
        );
        return 1;
      }
    }

    const readRoots = [...new Set([stateDir, path.dirname(input.filePath)])];
    const childEnv = {
      ...process.env,
      CODEX_HOME: ctx.codexHome,
      MY_WORKFLOW_STORE_DIR: ctx.storeDir,
      MY_WORKFLOW_SETTINGS_PATH: ctx.workflowSettingsPath,
      MY_WORKFLOW_BRAIN_ROOT: ctx.brainRoot,
      MY_WORKFLOW_READ_ROOTS: JSON.stringify(readRoots)
    };

    const runRunnerAttempt = async (attemptJobId, attemptRunnerArgs) => {
      let receivedSignal = null;
      const stdoutChunks = [];
      const stderrChunks = [];

      const spawnRes = await spawnAndAttachAuditRunner(stateDir, auditKey, runId, {
        jobId: attemptJobId,
        jobsRoot: root,
        spawnFn: () => {
          if (process.platform === "win32") {
            const jobName = makeWinJobName("audit");
            const spec = buildWinJobSpawnSpec({
              jobName,
              command: process.execPath,
              args: [runnerPath, ...attemptRunnerArgs],
              waitCommit: true,
              cwd
            });
            const proc = spawn(spec.cmd, spec.args, {
              cwd,
              env: { ...childEnv, MY_WORKFLOW_WIN_JOB_NAME: jobName },
              stdio: ["pipe", "pipe", "pipe"],
              shell: false,
              windowsHide: true
            });
            proc.stdin.on("error", () => {});
            return {
              child: proc,
              runnerPid: proc.pid ?? null,
              runnerPgid: null,
              runnerWinJobName: jobName,
              abortCommitBarrier: () => {
                try {
                  proc.stdin.end();
                } catch {}
              },
              releaseCommitBarrier: () => {
                try {
                  proc.stdin.end("GO\n");
                } catch {}
              }
            };
          }
          const proc = spawn(process.execPath, [runnerPath, ...attemptRunnerArgs], {
            cwd,
            env: { ...childEnv, MY_WORKFLOW_WAIT_COMMIT: "1" },
            stdio: ["pipe", "pipe", "pipe"],
            shell: false,
            detached: true
          });
          proc.stdin.on("error", () => {});
          return {
            child: proc,
            runnerPid: proc.pid ?? null,
            runnerPgid: proc.pid ?? null,
            runnerWinJobName: null,
            abortCommitBarrier: () => {
              try {
                proc.stdin.end();
              } catch {}
            },
            releaseCommitBarrier: () => {
              try {
                proc.stdin.end("GO\n");
              } catch {}
            }
          };
        }
      });

      if (!spawnRes.spawned) {
        return { spawned: false, code: 130, sig: null, out: "", errText: "", runnerWinJobName: null };
      }

      const child = spawnRes.child;
      const attemptWinJobName = spawnRes.runnerWinJobName || null;

      child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

      const forwardSignal = (sig) => {
        receivedSignal = sig;
        if (child.pid || attemptWinJobName) {
          killPidTree(child.pid ?? null, {
            signal: sig || "SIGTERM",
            processGroup: process.platform !== "win32",
            winJobName: attemptWinJobName
          });
        }
      };
      process.on("SIGINT", forwardSignal);
      process.on("SIGTERM", forwardSignal);

      const completionPromise = new Promise((resolve) => {
        child.once("error", (err) => {
          stderrChunks.push(Buffer.from(`${err.message}\n`, "utf8"));
          resolve({ code: 1, sig: null });
        });
        child.once("close", (code, sig) => {
          resolve({ code, sig: sig || receivedSignal });
        });
      });

      let runnerExited = false;
      completionPromise.then(() => {
        runnerExited = true;
      });

      let childResult;
      try {
        childResult = await completionPromise;
      } finally {
        process.off("SIGINT", forwardSignal);
        process.off("SIGTERM", forwardSignal);
        if (!runnerExited && (child.pid || attemptWinJobName)) {
          killPidTree(child.pid ?? null, {
            signal: "SIGTERM",
            processGroup: process.platform !== "win32",
            winJobName: attemptWinJobName
          });
          await completionPromise;
        }
      }

      return {
        spawned: true,
        code: childResult.code,
        sig: childResult.sig,
        out: Buffer.concat(stdoutChunks).toString("utf8"),
        errText: Buffer.concat(stderrChunks).toString("utf8"),
        runnerWinJobName: attemptWinJobName
      };
    };

    const runnerArgs = [
      ...buildRunnerArgs(route, continuation.resumeId, continuation.parentJobId),
      "--job-id",
      jobId,
      promptDetails.prompt
    ];
    const firstAttempt = await runRunnerAttempt(jobId, runnerArgs);
    if (!firstAttempt.spawned) {
      if (stagedPlanSnapshotPath && fs.existsSync(stagedPlanSnapshotPath)) {
        fs.rmSync(stagedPlanSnapshotPath, { force: true });
      }
      finished = true;
      process.stderr.write(`AUDIT_CANCELLED: Audit ${mode} round ${round} was cancelled before launch.\n`);
      return 130;
    }

    exitCode = firstAttempt.code;
    signal = firstAttempt.sig;
    out = firstAttempt.out;
    errText = firstAttempt.errText;

    if (
      round >= 2 &&
      continuation.r1ContextMode === "resume" &&
      route.engine === "codex_cli" &&
      exitCode !== 0 &&
      exitCode !== 130 &&
      !signal
    ) {
      const firstLogPath = jobPaths(activeJobId, ctx).log;
      const firstLogText = fs.existsSync(firstLogPath) ? fs.readFileSync(firstLogPath, "utf8") : "";
      if (!hasExecutionActivity(firstLogText, out) && RESUME_FAILURE_RE.test(`${errText}\n${firstLogText}`)) {
        const fallbackCont = loadFallbackContinuation({
          stateDir,
          prevReview: continuation.prevReview,
          mode,
          prevRound: round - 1
        });
        const retryPromptDetails = buildPromptDetailsForState(mode, round, input, state, flags.files, cwd, {
          maxPermitted,
          r1Context: fallbackCont.r1Context,
          r1ContextMode: fallbackCont.r1ContextMode,
          engine: route.engine,
          planText,
          planDisplayPath,
          planDiff: null,
          planSha256,
          planHashMatched: false,
          prevPlanContextComplete: false,
          prevTreeSha: null,
          currentTreeSha: inc.currentTreeSha,
          delta: null,
          prevVerdict: inc.prevVerdict
        });
        planContextComplete = true;

        const retryJobId = newJobId("task");
        createJob(
          {
            id: retryJobId,
            status: "queued",
            phase: "queued",
            kind: "task",
            mode: "foreground",
            cwd,
            providerId: auditRoute.providerId,
            providerLabel: auditRoute.providerLabel,
            baseUrl: auditRoute.baseUrl,
            engine: auditRoute.engine,
            model: auditRoute.model,
            effort: auditRoute.effort,
            ownerPid: process.pid,
            summary: `audit ${mode} round ${round} (retry fresh)`
          },
          ctx
        );
        pendingRetryJobId = retryJobId;

        const retryRunnerArgs = [
          ...buildRunnerArgs(route, null, null),
          "--job-id",
          retryJobId,
          retryPromptDetails.prompt
        ];
        const retryAttempt = await runRunnerAttempt(retryJobId, retryRunnerArgs);
        if (!retryAttempt.spawned) {
          discardQueuedJob(retryJobId, ctx);
          pendingRetryJobId = null;
          if (stagedPlanSnapshotPath && fs.existsSync(stagedPlanSnapshotPath)) {
            fs.rmSync(stagedPlanSnapshotPath, { force: true });
          }
          finished = true;
          process.stderr.write(`AUDIT_CANCELLED: Audit ${mode} round ${round} was cancelled before retry.\n`);
          return 130;
        }

        activeJobId = retryJobId;
        pendingRetryJobId = null;
        exitCode = retryAttempt.code;
        signal = retryAttempt.sig;
        out = retryAttempt.out;
        errText = retryAttempt.errText;
      }
    }

    const sessionMatch = out.match(/\bsession=([A-Za-z0-9_-]+)/);
    sessionId = sessionMatch ? sessionMatch[1] : null;
    let severityCounts = null;

    if (exitCode === 0 && !signal) {
      if (mode === "code" && preSnap?.treeSha) {
        const postSnap = captureWorkspaceTreeSha(cwd, { dryRun: false, stateDir });
        if (postSnap.treeSha !== preSnap.treeSha) {
          const outcome = await finishAudit(stateDir, {
            key: auditKey,
            runId,
            mode,
            round,
            exitCode: 1,
            signal: null,
            stagedReviewPath: null,
            stagedPlanSnapshotPath,
            verdict: null,
            sessionId,
            jobId: activeJobId,
            jobsRoot: root
          });
          finished = true;
          process.stderr.write(
            `WORKSPACE_MUTATED_DURING_REVIEW: Audit code round ${round} workspace tree changed (pre=${preSnap.treeSha}, post=${postSnap.treeSha ?? "null"}) (${outcome.reason}).\n`
          );
          if (errText) process.stderr.write(errText);
          return 1;
        }
      }
      if (mode === "plan" && !planContextComplete && route.engine === "native_http_chat") {
        const jobMeta = activeJobId ? readMeta(activeJobId, ctx) : null;
        const inspection = detectUninspectedPlanReview({
          jobMeta,
          stagedPlanSnapshotPath
        });
        if (inspection.uninspected) {
          const outcome = await finishAudit(stateDir, {
            key: auditKey,
            runId,
            mode,
            round,
            exitCode: 1,
            signal: null,
            stagedReviewPath: null,
            stagedPlanSnapshotPath,
            verdict: null,
            sessionId,
            jobId: activeJobId,
            jobsRoot: root
          });
          finished = true;
          if (out) process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
          process.stderr.write(
            `UNINSPECTED_REVIEW: Audit plan round ${round} ${inspection.reason} [${inspection.state}] (${outcome.reason}).\n`
          );
          if (errText) process.stderr.write(errText);
          return 1;
        }
      }
      if (mode === "code") {
        const jobMeta = activeJobId ? readMeta(activeJobId, ctx) : null;
        const jobLogPath = activeJobId ? jobPaths(activeJobId, ctx).log : null;
        const inspection = detectUninspectedCodeReview({
          output: out,
          jobMeta,
          jobLogPath,
          cwd,
          stateDir,
          requireTelemetry: runnerPath === DEFAULT_RUNNER_PATH || process.env.MY_WORKFLOW_REQUIRE_TELEMETRY === "1"
        });
        if (inspection.uninspected) {
          const outcome = await finishAudit(stateDir, {
            key: auditKey,
            runId,
            mode,
            round,
            exitCode: 1,
            signal: null,
            stagedReviewPath: null,
            stagedPlanSnapshotPath,
            verdict: null,
            sessionId,
            jobId: activeJobId,
            jobsRoot: root
          });
          finished = true;
          if (out) process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
          process.stderr.write(
            `UNINSPECTED_REVIEW: Audit code round ${round} ${inspection.reason} [${inspection.state}] (${outcome.reason}).\n`
          );
          if (errText) process.stderr.write(errText);
          return 1;
        }
      }
      const analysis = analyzeReviewOutput(out);
      if (!analysis.ok) {
        const outcome = await finishAudit(stateDir, {
          key: auditKey,
          runId,
          mode,
          round,
          exitCode: 1,
          signal: null,
          stagedReviewPath: null,
          stagedPlanSnapshotPath,
          verdict: null,
          sessionId,
          jobId: activeJobId,
          jobsRoot: root
        });
        finished = true;
        if (out) process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
        process.stderr.write(
          `${analysis.errorCode}: Audit ${mode} round ${round} ${analysis.errorMessage} (${outcome.reason}).\n`
        );
        if (errText) process.stderr.write(errText);
        return 1;
      }
      verdict = analysis.verdict;
      severityCounts = analysis.counts;
    }

    let formattedOut = out;
    if (exitCode === 0 && !signal) {
      const roundKey = mode === "plan" ? "planRound" : "codeRound";
      const activePolicies = {
        ...(state.activePolicies || {}),
        [mode]: round === 1 ? policy : (state.activePolicies?.[mode] || policy)
      };
      const postEval = evaluateReviewPhase(
        {
          ...state,
          activePolicies,
          [roundKey]: round,
          reviews: [
            ...state.reviews.filter((r) => !(r && r.mode === mode && r.round === round)),
            { mode, round, verdict }
          ]
        },
        mode,
        policy
      );
      const { CRITICAL: c, HIGH: h, MEDIUM: m, LOW: l } = severityCounts;
      const escPart =
        postEval.escalation && postEval.escalation !== "NONE" ? ` | escalation=${postEval.escalation}` : "";
      const header = `[my-workflow | mode=${mode} | round=${round}/${postEval.maxPermitted} | policy=${postEval.policy} | verdict=${verdict} | next=${postEval.nextAction} | baseline=${state.baselineSha || "none"} | severity=C${c}/H${h}/M${m}/L${l}${escPart}]`;
      formattedOut = `${header}\n${out}`;

      stagedReviewPath = path.join(reviewsDir, `.tmp-${mode}-round-${round}-${runId}.md`);
      fs.writeFileSync(stagedReviewPath, formattedOut, "utf8");
    }

    const outcome = await finishAudit(stateDir, {
      key: auditKey,
      runId,
      mode,
      round,
      exitCode,
      signal,
      stagedReviewPath,
      stagedPlanSnapshotPath,
      reviewTreeSha: mode === "code" ? (preSnap?.treeSha || null) : null,
      planSha256,
      planContextComplete,
      verdict,
      severityCounts,
      policy,
      sessionId,
      jobId: activeJobId,
      destination: { ...auditRoute, cwd: path.resolve(cwd) },
      jobsRoot: root
    });
    finished = true;
    if (outcome.cleanupWarning) {
      process.stderr.write(`Warning: ${outcome.cleanupWarning}\n`);
    }

    if (!outcome.committed) {
      if (stagedReviewPath && fs.existsSync(stagedReviewPath)) {
        fs.rmSync(stagedReviewPath, { force: true });
      }
      if (stagedPlanSnapshotPath && fs.existsSync(stagedPlanSnapshotPath)) {
        fs.rmSync(stagedPlanSnapshotPath, { force: true });
      }
      const postAuditStatus = readState(stateDir)?.activeAudits?.[auditKey]?.status || null;
      if (
        exitCode === 130 ||
        (outcome.reason === "ALREADY_FINISHED" &&
          (postAuditStatus === "cancelling" || postAuditStatus === "cancelled"))
      ) {
        process.stderr.write(`AUDIT_CANCELLED: Audit ${mode} round ${round} was cancelled.\n`);
        if (errText) process.stderr.write(errText);
        return 130;
      }
      if (outcome.reason !== "STALE_RUN" && formattedOut) {
        process.stdout.write(formattedOut);
      }
      process.stderr.write(`Audit ${mode} round ${round} did not commit (${outcome.reason}).\n`);
      if (errText) process.stderr.write(errText);
      return exitCode && exitCode !== 0 ? exitCode : 1;
    }

    process.stdout.write(formattedOut);
    if (errText) process.stderr.write(errText);
    return 0;
  } finally {
    if (codePlanTempPath && fs.existsSync(codePlanTempPath)) {
      fs.rmSync(codePlanTempPath, { force: true });
    }
    if (pendingRetryJobId) {
      discardQueuedJob(pendingRetryJobId, ctx);
    }
    if (!finished) {
      if (stagedPlanSnapshotPath && fs.existsSync(stagedPlanSnapshotPath)) {
        fs.rmSync(stagedPlanSnapshotPath, { force: true });
      }
      const remainingJob = readMetaUncached(activeJobId, ctx);
      if (remainingJob && remainingJob.status === "queued") {
        await commitJobTerminalMeta(
          activeJobId,
          {
            status: "failed",
            phase: "audit failed before launch",
            exitCode: 1,
            finishedAt: new Date().toISOString()
          },
          ctx
        ).catch(() => {});
      }
      try {
        await finishAudit(stateDir, {
          key: auditKey,
          runId,
          mode,
          round,
          exitCode: 1,
          signal: null,
          stagedReviewPath,
          stagedPlanSnapshotPath,
          verdict,
          sessionId,
          jobId: activeJobId,
          jobsRoot: root
        });
      } catch (cleanupErr) {
        process.stderr.write(`Audit cleanup warning: ${cleanupErr.message}\n`);
      }
    }
  }
}

async function main() {
  const { mode, flags } = parseArgs(process.argv.slice(2));
  if (!flags["dry-run"]) {
    await ensureMigrated(resolveRuntimeContext());
  }
  if (mode === "step") {
    await runStep(flags);
    return;
  }
  if (mode === "reset") {
    await runReset(flags);
    return;
  }
  const auditExitCode = await runAudit(mode, flags);
  if (typeof auditExitCode === "number") {
    process.exit(auditExitCode);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  });
}
